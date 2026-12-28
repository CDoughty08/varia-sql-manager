using System.Text;

namespace Varia.Backend;

/// <summary>Info is Varia's own lines (row counts and notes); Print is what the script printed (PRINT, RAISERROR with severity 10
/// or less), which opens the Messages strip under the results; Server is SQL Server's other informational messages (warnings
/// such as 8153, SET STATISTICS output, DBCC) and the note that a stopped BigQuery job may still run or be billed, shown without opening it; Error is shown in red.</summary>
internal enum MessageKind { Info, Server, Print, Error }

/// <summary>The Messages tab of one query, in order: PRINT and informational output, row counts, and SQL errors, cancellation
/// and timeout as error entries.</summary>
/// <param name="stored">Told about each entry as it is stored (for query events).</param>
internal sealed class QueryMessages(Action<MessageEntry>? stored = null)
{
    public const string Info = "info";
    public const string Server = "server";
    public const string Print = "print";
    public const string Error = "error";
    public const int MaxMessages = 20_000;
    /// <summary>Maximum entries carried by one streaming messages EVENT frame (limits.messages.eventCount in protocol.ts).</summary>
    public const int MaxEventMessages = 1_000;
    /// <summary>Error entries kept after the caps are reached (limits.messages.lateErrors in src/shared/ipc/wire/protocol.ts),
    /// each cut at the error text cap: the error that stopped a script, or its cancellation or timeout, must still be in
    /// Messages after a flood of PRINT output or row counts.</summary>
    public const int MaxLateErrors = 20;
    public const int MaxCharacters = 4_000_000;
    public const int MaxEntryCharacters = 1_000_000;
    /// <summary>Estimated MessagePack wire byte budget across stored entries (limits.messages.bytes in protocol.ts).
    /// Keeps messages + late errors well within the 16 MiB RESPONSE frame alongside up to 8 MiB of result descriptors.</summary>
    public const int MaxWireBytes = 4 * 1024 * 1024;
    private const int EntryOverheadBytes = 64;
    private const int MaxLateCharacters = 16_384;
    private readonly List<MessageEntry> messages = [];
    private int characters, wireBytes, lateErrors;
    /// <summary>Where the truncation note goes: after the last entry stored within the stream caps (-1 until stream caps stop storage).</summary>
    private int truncatedAt = -1;
    private bool streamStopped;
    public bool Truncated { get; private set; }

    /// <summary>Conservative upper-bound MessagePack byte size for one entry, covering map keys, kind, line, dialect and UTF-8 text/targetKey.</summary>
    public static int EstimateWireBytes(MessageEntry entry) =>
        EntryOverheadBytes
        + Encoding.UTF8.GetByteCount(entry.Text)
        + (string.IsNullOrEmpty(entry.TargetKey) ? 0 : Encoding.UTF8.GetByteCount(entry.TargetKey))
        + (string.IsNullOrEmpty(entry.Dialect) ? 0 : Encoding.UTF8.GetByteCount(entry.Dialect));

    public const int MaxLineMapSegments = 256;
    public const int MaxLineNumber = 1_000_000;

    /// <summary>Validates a bounded compact line-map array sent over IPC (max 256 segments, positive 1-based bounds, strictly monotonic non-overlapping effective ranges).</summary>
    public static void ValidateLineMap(IReadOnlyList<LineMapSegment>? lineMap)
    {
        if (lineMap is null) return;
        if (lineMap.Count > MaxLineMapSegments)
            throw new RequestException("INVALID_PARAMS", $"Line map cannot exceed {MaxLineMapSegments} segments.");
        long prevEnd = 0;
        for (var i = 0; i < lineMap.Count; i++)
        {
            var seg = lineMap[i];
            if (seg.EffectiveStartLine is < 1 or > MaxLineNumber
                || seg.SourceStartLine is < 1 or > MaxLineNumber
                || seg.LineCount is < 1 or > MaxLineNumber
                || (seg.SourceStartColumn is { } col && col is < 1 or > MaxLineNumber))
                throw new RequestException("INVALID_PARAMS", "Line map segment bounds are out of range.");
            var effEnd = (long)seg.EffectiveStartLine + seg.LineCount - 1;
            var srcEnd = (long)seg.SourceStartLine + seg.LineCount - 1;
            if (effEnd > MaxLineNumber || srcEnd > MaxLineNumber)
                throw new RequestException("INVALID_PARAMS", "Line map segment end line exceeds maximum.");
            if (i > 0 && seg.EffectiveStartLine <= prevEnd)
                throw new RequestException("INVALID_PARAMS", "Line map segments must be strictly ascending and non-overlapping.");
            prevEnd = effEnd;
        }
    }

    /// <summary>Maps a 1-based line inside synthesized effective SQL back to its 1-based source editor line.</summary>
    public static int? TranslateLine(IReadOnlyList<LineMapSegment>? lineMap, int effectiveLine) =>
        TranslatePosition(lineMap, effectiveLine, 1)?.Line;

    /// <summary>Maps a 1-based (line, column) inside synthesized effective SQL back to its 1-based source editor position,
    /// applying each segment's first-line <see cref="LineMapSegment.SourceStartColumn"/> offset (falling back to
    /// <paramref name="fallbackFirstLineStartColumn"/> only when line 1's segment omits <c>SourceStartColumn</c>).</summary>
    public static (int Line, int Column)? TranslatePosition(
        IReadOnlyList<LineMapSegment>? lineMap,
        int effectiveLine,
        int effectiveColumn,
        int fallbackFirstLineStartColumn = 1)
    {
        if (lineMap is null || lineMap.Count == 0 || effectiveLine < 1 || effectiveColumn < 1) return null;
        LineMapSegment? nearestBefore = null;
        for (var i = 0; i < lineMap.Count; i++)
        {
            var seg = lineMap[i];
            if (seg.EffectiveStartLine < 1 || seg.SourceStartLine < 1 || seg.LineCount < 1) continue;
            var segEnd = (long)seg.EffectiveStartLine + seg.LineCount - 1;
            if (effectiveLine >= seg.EffectiveStartLine && effectiveLine <= segEnd)
            {
                var mappedLine = (long)seg.SourceStartLine + (effectiveLine - seg.EffectiveStartLine);
                long mappedCol = effectiveColumn;
                if (effectiveLine == seg.EffectiveStartLine)
                {
                    var segStartCol = seg.SourceStartColumn ?? (effectiveLine == 1 ? fallbackFirstLineStartColumn : 1);
                    if (segStartCol > 1) mappedCol = (long)segStartCol + effectiveColumn - 1;
                }
                return mappedLine is > 0 and <= int.MaxValue && mappedCol is > 0 and <= int.MaxValue
                    ? ((int)mappedLine, (int)mappedCol)
                    : null;
            }
            if (segEnd < effectiveLine && (nearestBefore is null || seg.EffectiveStartLine > nearestBefore.EffectiveStartLine))
                nearestBefore = seg;
        }
        if (nearestBefore is not null)
        {
            var clamped = (long)nearestBefore.SourceStartLine + nearestBefore.LineCount - 1;
            return clamped is > 0 and <= int.MaxValue ? ((int)clamped, effectiveColumn) : null;
        }
        return lineMap[0].SourceStartLine is > 0 ? (lineMap[0].SourceStartLine, effectiveColumn) : null;
    }

    /// <summary>A script location only exists for a line in a submitted batch, not inside a stored procedure.</summary>
    public static int? ScriptLine(int startLine, int batchStartLine, int errorLine, string? procedure = null, IReadOnlyList<LineMapSegment>? lineMap = null)
    {
        if (!string.IsNullOrEmpty(procedure) || startLine < 1 || batchStartLine < 1 || errorLine < 1) return null;
        if (lineMap is { Count: > 0 })
        {
            var effectiveLine = (long)batchStartLine + errorLine - 1;
            if (effectiveLine is < 1 or > int.MaxValue) return null;
            return TranslateLine(lineMap, (int)effectiveLine);
        }
        var line = (long)startLine + batchStartLine + errorLine - 2;
        return line is > 0 and <= int.MaxValue ? (int)line : null;
    }

    public void Add(string text, MessageKind kind = MessageKind.Info, int? line = null, string? targetKey = null, string? dialect = null)
    {
        lock (messages)
        {
            var overhead = EntryOverheadBytes
                + (string.IsNullOrEmpty(targetKey) ? 0 : Encoding.UTF8.GetByteCount(targetKey))
                + (string.IsNullOrEmpty(dialect) ? 0 : Encoding.UTF8.GetByteCount(dialect));
            var noRoom = streamStopped
                || messages.Count - lateErrors >= MaxMessages
                || characters >= MaxCharacters
                || wireBytes + overhead > MaxWireBytes
                || (text.Length > 0 && wireBytes + overhead >= MaxWireBytes);
            if (noRoom)
            {
                StopStream();
                StoreLateErrorIfEligible(text, kind, line, targetKey, dialect);
                return;
            }
            var remainingChars = Math.Min(MaxEntryCharacters, MaxCharacters - characters);
            var remainingBytes = MaxWireBytes - wireBytes - overhead;
            var kept = TruncateSafe(text, remainingChars, remainingBytes);
            if (text.Length > 0 && kept.Length == 0)
            {
                StopStream();
                StoreLateErrorIfEligible(text, kind, line, targetKey, dialect);
                return;
            }
            var cut = kept.Length < text.Length;
            var keptBytes = Encoding.UTF8.GetByteCount(kept);
            characters += kept.Length;
            wireBytes += overhead + keptBytes;
            Store(kept, kind, line, targetKey, dialect);
            if (cut)
            {
                Truncated = true;
                // Only freeze the stream when an overall budget filled; a single-entry clip still leaves room for later batches.
                if (characters >= MaxCharacters || wireBytes + EntryOverheadBytes >= MaxWireBytes) StopStream();
            }
        }
    }

    public List<MessageEntry> Snapshot()
    {
        lock (messages)
        {
            var result = new List<MessageEntry>(messages);
            if (Truncated)
            {
                var at = truncatedAt >= 0 ? truncatedAt : result.Count;
                result.Insert(at, new("Messages were truncated by the display limit; later statistics or PRINT output may be omitted.", Info));
            }
            return result;
        }
    }

    private void StopStream()
    {
        Truncated = true;
        if (streamStopped) return;
        streamStopped = true;
        truncatedAt = messages.Count;
    }

    private void StoreLateErrorIfEligible(string text, MessageKind kind, int? line, string? targetKey, string? dialect)
    {
        if (kind != MessageKind.Error || lateErrors >= MaxLateErrors) return;
        lateErrors++;
        Store(TruncateSafe(text, MaxLateCharacters, MaxLateCharacters * 3), kind, line, targetKey, dialect);
    }

    /// <summary>Cuts <paramref name="text"/> within both UTF-16 char and UTF-8 byte budgets without splitting a surrogate pair.</summary>
    internal static string TruncateSafe(string text, int maxChars, int maxUtf8Bytes)
    {
        if (maxChars <= 0 || maxUtf8Bytes <= 0 || text.Length == 0) return "";
        var len = Math.Min(text.Length, maxChars);
        if (len < text.Length && char.IsHighSurrogate(text[len - 1])) len--;
        if (len == 0) return "";
        if (Encoding.UTF8.GetByteCount(text.AsSpan(0, len)) <= maxUtf8Bytes)
            return len == text.Length ? text : text[..len];
        int low = 0, high = len;
        while (low < high)
        {
            var mid = low + ((high - low + 1) >> 1);
            var probe = mid < text.Length && char.IsHighSurrogate(text[mid - 1]) ? mid - 1 : mid;
            if (probe == low)
            {
                // mid landed on a high surrogate right after low; check the whole pair (mid + 1) if in range.
                var pair = mid + 1;
                if (pair <= high && Encoding.UTF8.GetByteCount(text.AsSpan(0, pair)) <= maxUtf8Bytes) low = pair;
                else break;
            }
            else if (Encoding.UTF8.GetByteCount(text.AsSpan(0, probe)) <= maxUtf8Bytes) low = probe;
            else high = probe - 1;
        }
        return low == 0 ? "" : text[..low];
    }

    private void Store(string text, MessageKind kind, int? line, string? targetKey, string? dialect)
    {
        var entry = new MessageEntry(text, kind switch { MessageKind.Error => Error, MessageKind.Server => Server, MessageKind.Print => Print, _ => Info },
            kind == MessageKind.Error && line is > 0 ? line : null, string.IsNullOrEmpty(targetKey) ? null : targetKey, string.IsNullOrEmpty(dialect) ? null : dialect);
        messages.Add(entry);
        stored?.Invoke(entry);
    }
}
