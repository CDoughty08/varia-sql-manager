using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;

namespace Varia.Backend.Activity;

/// <summary>XXE-hardened, strictly bounded parser for SQL Server deadlock XML (<c>.xdl</c>, <c>&lt;deadlock&gt;</c>,
/// <c>&lt;deadlock-list&gt;</c>, and <c>system_health</c> <c>xml_deadlock_report</c> XE payloads).
/// Always sets <see cref="DtdProcessing.Prohibit"/> and <c>XmlResolver = null</c>; enforces element/depth/size/range
/// bounds matching <c>src/shared/deadlocks/schema.ts</c>; never logs SQL or object names.</summary>
internal static partial class DeadlockXmlParser
{
    public const int MaxXmlChars = 4_194_304;
    public const int MaxDepth = 128;
    public const int MaxElements = 20_000;
    public const int MaxProcesses = 256;
    public const int MaxResources = 512;
    public const int MaxEdges = 2_048;
    public const int MaxFrames = 64;
    public const int MaxInputBufferChars = 32_768;
    public const int MaxFrameTextChars = 8_192;
    public const int MaxTextFieldChars = 512;
    public const int MaxIdChars = 256;
    public const int MaxNotices = 32;
    public const long MaxSafeJsInteger = 9_007_199_254_740_991L;

    [GeneratedRegex(@"<!\s*(?:DOCTYPE|ENTITY)\b", RegexOptions.IgnoreCase)]
    private static partial Regex DtdPattern();

    [GeneratedRegex(@"<deadlock(?:-list)?(?=[\s/>])", RegexOptions.IgnoreCase)]
    private static partial Regex DeadlockTagPattern();

    [GeneratedRegex(@"\bname\s*=\s*(?:""xml_deadlock_report""|'xml_deadlock_report')", RegexOptions.IgnoreCase)]
    private static partial Regex DeadlockEventNameAttr();

    private static XmlReaderSettings CreateSafeSettings(long maxChars = MaxXmlChars) => new()
    {
        DtdProcessing = DtdProcessing.Prohibit,
        XmlResolver = null,
        MaxCharactersInDocument = maxChars,
        MaxCharactersFromEntities = 1024,
        IgnoreComments = true,
        IgnoreProcessingInstructions = true,
        IgnoreWhitespace = false
    };

    internal static string? Bound(string? value, int max = MaxTextFieldChars)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var trimmed = value.Trim();
        return trimmed.Length <= max ? trimmed : trimmed[..(max - 1)] + "…";
    }

    private static int? ParseIntInRange(string? value, int min, int max) =>
        int.TryParse(value?.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)
        && parsed >= min && parsed <= max
            ? parsed
            : null;

    private static long? ParseLongInRange(string? value, long min, long max) =>
        long.TryParse(value?.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)
        && parsed >= min && parsed <= max
            ? parsed
            : null;

    private static void GuardNode(XmlReader reader, ref int elements, int maxElements = MaxElements)
    {
        if (reader.NodeType == XmlNodeType.Element && ++elements > maxElements)
            throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the element limit.");
        if (reader.Depth > MaxDepth)
            throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the nesting depth limit.");
    }

    /// <summary>Extracts the active rollover .xel file path from system_health's event_file target_data XML.</summary>
    public static string? ExtractEventFilePath(string? targetDataXml)
    {
        if (string.IsNullOrWhiteSpace(targetDataXml) || targetDataXml.Length > 65_536 || DtdPattern().IsMatch(targetDataXml))
            return null;
        try
        {
            using var sr = new StringReader(targetDataXml);
            using var reader = XmlReader.Create(sr, CreateSafeSettings(65_536));
            var elements = 0;
            while (reader.Read())
            {
                if (reader.Depth > 16) return null;
                if (reader.NodeType != XmlNodeType.Element) continue;
                if (++elements > 256) return null;
                if (string.Equals(reader.LocalName, "File", StringComparison.OrdinalIgnoreCase))
                {
                    var name = reader.GetAttribute("name")?.Trim();
                    if (!string.IsNullOrEmpty(name) && name.Length <= 1024 && !name.Contains('*') && !name.Contains('?'))
                        return name;
                }
            }
        }
        catch (XmlException)
        {
            return null;
        }
        return null;
    }

    /// <summary>Salvages complete <c>&lt;event name="xml_deadlock_report"&gt;...&lt;/event&gt;</c> blocks in linear
    /// O(N) time (zero regex backtracking) from raw <c>ring_buffer</c> text after invalid-XML / error 9400 truncation,
    /// returning at most <paramref name="maxEvents"/> newest-first.</summary>
    public static List<(string TimestampUtc, string DeadlockXml)> SalvageRingBufferEvents(string? rawRingText, int maxEvents)
    {
        var results = new List<(string TimestampUtc, string DeadlockXml)>();
        if (string.IsNullOrWhiteSpace(rawRingText) || maxEvents <= 0) return results;
        if (rawRingText.Length > MaxXmlChars) return results;
        if (DtdPattern().IsMatch(rawRingText)) return results;

        var chunks = ScanCompleteDeadlockEvents(rawRingText);
        for (var i = chunks.Count - 1; i >= 0 && results.Count < maxEvents; i--)
        {
            var chunk = chunks[i];
            if (chunk.Length > MaxXmlChars || DtdPattern().IsMatch(chunk)) continue;
            if (ExtractDeadlockFromEventXml(chunk) is { } extracted)
                results.Add(extracted);
        }
        return results;
    }

    /// <summary>Finds the next opening <c>&lt;event</c> tag (followed strictly by whitespace or <c>&gt;</c>,
    /// ignoring element names like <c>&lt;event_data&gt;</c> or <c>&lt;event_log&gt;</c>).</summary>
    private static int FindNextEventOpen(string xml, int from)
    {
        const string openTag = "<event";
        var pos = from;
        while (pos < xml.Length)
        {
            var idx = xml.IndexOf(openTag, pos, StringComparison.OrdinalIgnoreCase);
            if (idx < 0) return -1;
            var after = idx + openTag.Length;
            if (after >= xml.Length) return -1;
            var nextChar = xml[after];
            if (char.IsWhiteSpace(nextChar) || nextChar == '>') return idx;
            pos = after;
        }
        return -1;
    }

    /// <summary>Strictly O(N) scanner for complete <c>&lt;event name="xml_deadlock_report"&gt;...&lt;/event&gt;</c>
    /// blocks without backtracking regexes. Searches for <c>&lt;/event&gt;</c> only inside the disjoint slice
    /// between the current opening tag and the next <c>&lt;event</c> opening tag.</summary>
    private static List<string> ScanCompleteDeadlockEvents(string xml)
    {
        var chunks = new List<string>();
        var pos = 0;
        const string openTag = "<event";
        const string closeTag = "</event>";

        while (pos < xml.Length)
        {
            var start = FindNextEventOpen(xml, pos);
            if (start < 0) break;

            // Scan to the end of the opening <event ...> tag, respecting quoted attribute values.
            var gt = FindOpeningTagEnd(xml, start + openTag.Length);
            if (gt < 0) break;

            var header = xml.AsSpan(start, gt - start + 1);
            if (!DeadlockEventNameAttr().IsMatch(header))
            {
                pos = gt + 1;
                continue;
            }

            // Locate next <event first so </event> search is restricted to the disjoint slice [gt+1 .. nextOpen).
            var nextOpen = FindNextEventOpen(xml, gt + 1);
            var sliceStart = gt + 1;
            var sliceEnd = nextOpen >= 0 ? nextOpen : xml.Length;
            var relEnd = xml.AsSpan(sliceStart, sliceEnd - sliceStart).IndexOf(closeTag, StringComparison.OrdinalIgnoreCase);
            if (relEnd < 0)
            {
                if (nextOpen < 0) break;
                pos = nextOpen;
                continue;
            }

            var blockEnd = sliceStart + relEnd + closeTag.Length;
            chunks.Add(xml[start..blockEnd]);
            pos = blockEnd;
        }

        return chunks;
    }

    private static int FindOpeningTagEnd(string xml, int start)
    {
        char quote = '\0';
        for (var i = start; i < xml.Length; i++)
        {
            var c = xml[i];
            if (quote != '\0')
            {
                if (c == quote) quote = '\0';
            }
            else if (c is '"' or '\'')
            {
                quote = c;
            }
            else if (c == '>')
            {
                return i;
            }
        }
        return -1;
    }

    /// <summary>Extracts (timestampUtc, deadlockXml) from a single XE <c>xml_deadlock_report</c> event payload.
    /// Reads strictly from <c>&lt;data name="xml_report"&gt;</c> (skipping <c>&lt;action&gt;</c> and unrelated
    /// <c>&lt;data&gt;</c> subtrees) and accumulates full text across split Text/CDATA chunks.</summary>
    public static (string TimestampUtc, string DeadlockXml)? ExtractDeadlockFromEventXml(string? eventXml)
    {
        if (string.IsNullOrWhiteSpace(eventXml) || eventXml.Length > MaxXmlChars || DtdPattern().IsMatch(eventXml))
            return null;
        string timestamp = "";
        (int Line, int Column)? reportStart = null;
        try
        {
            using var sr = new StringReader(eventXml);
            using var reader = XmlReader.Create(sr, CreateSafeSettings(MaxXmlChars));
            var location = (IXmlLineInfo)reader;
            var elements = 0;
            while (reader.Read())
            {
                if (reader.Depth > MaxDepth) return null;
                if (reader.NodeType != XmlNodeType.Element) continue;
                if (++elements > MaxElements) return null;

                var local = reader.LocalName;
                if (string.Equals(local, "event", StringComparison.OrdinalIgnoreCase) && string.IsNullOrEmpty(timestamp))
                {
                    timestamp = Bound(reader.GetAttribute("timestamp"), 64) ?? "";
                }
                else if (string.Equals(local, "action", StringComparison.OrdinalIgnoreCase))
                {
                    SkipSubtree(reader, ref elements);
                }
                else if (string.Equals(local, "data", StringComparison.OrdinalIgnoreCase))
                {
                    var dataName = reader.GetAttribute("name");
                    if (!string.IsNullOrEmpty(dataName)
                        && !string.Equals(dataName, "xml_report", StringComparison.OrdinalIgnoreCase))
                    {
                        SkipSubtree(reader, ref elements);
                    }
                }
                else if (string.Equals(local, "deadlock-list", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(local, "deadlock", StringComparison.OrdinalIgnoreCase))
                {
                    reportStart = (location.LineNumber, location.LinePosition);
                    var inner = reader.ReadOuterXml();
                    if (!string.IsNullOrWhiteSpace(inner) && inner.Length <= MaxXmlChars)
                        return (timestamp, inner);
                }
                else if (string.Equals(local, "value", StringComparison.OrdinalIgnoreCase))
                {
                    if (reader.IsEmptyElement) continue;
                    reportStart = (location.LineNumber, location.LinePosition);
                    var valueDepth = reader.Depth;
                    var textBuilder = new StringBuilder();
                    var exceededTextCap = false;
                    while (reader.Read())
                    {
                        if (reader.Depth > MaxDepth) return null;
                        if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == valueDepth) break;
                        if (reader.NodeType == XmlNodeType.Element)
                        {
                            if (++elements > MaxElements) return null;
                            if (string.Equals(reader.LocalName, "deadlock", StringComparison.OrdinalIgnoreCase)
                                || string.Equals(reader.LocalName, "deadlock-list", StringComparison.OrdinalIgnoreCase))
                            {
                                reportStart = (location.LineNumber, location.LinePosition);
                                var inner = reader.ReadOuterXml();
                                if (!string.IsNullOrWhiteSpace(inner) && inner.Length <= MaxXmlChars)
                                    return (timestamp, inner);
                            }
                        }
                        else if (!exceededTextCap && reader.NodeType is XmlNodeType.Text or XmlNodeType.CDATA or XmlNodeType.Whitespace or XmlNodeType.SignificantWhitespace)
                        {
                            if (textBuilder.Length + reader.Value.Length > MaxXmlChars)
                            {
                                exceededTextCap = true;
                            }
                            else
                            {
                                textBuilder.Append(reader.Value);
                            }
                        }
                    }

                    reportStart = null;
                    if (!exceededTextCap && textBuilder.Length > 0)
                    {
                        var text = textBuilder.ToString().Trim();
                        if (text.StartsWith('<')
                            && text.Length <= MaxXmlChars
                            && !DtdPattern().IsMatch(text)
                            && DeadlockTagPattern().IsMatch(text))
                        {
                            return (timestamp, text);
                        }
                    }
                }
            }
        }
        catch (XmlException) when (reportStart.HasValue)
        {
            var (line, column) = reportStart.Value;
            return RawReport(eventXml, line, column) is { } raw ? (timestamp, raw) : null;
        }
        catch (Exception ex) when (ex is XmlException or RequestException)
        {
            return null;
        }
        return null;
    }

    // Start at the graph or enclosing value that the strict reader selected, never an unrelated
    // XE action. A malformed root attribute can fail before XmlReader reports the graph element.
    private static string? RawReport(string source, int line, int column)
    {
        var start = 0;
        for (var current = 1; current < line; current++)
        {
            var next = source.AsSpan(start).IndexOfAny('\r', '\n');
            if (next < 0) return null;
            start += next + 1;
            if (source[start - 1] == '\r' && start < source.Length && source[start] == '\n') start++;
        }
        start += column - 2; // The reader points at the name, just after '<'.
        if (start < 0 || start >= source.Length || source[start] != '<') return null;
        if (source.AsSpan(start).StartsWith("<value", StringComparison.OrdinalIgnoreCase))
        {
            var end = FindOpeningTagEnd(source, start);
            if (end < 0) return null;
            start = end + 1;
            while (start < source.Length && char.IsWhiteSpace(source[start])) start++;
        }
        var tag = DeadlockTagPattern().Match(source, start);
        if (!tag.Success || tag.Index != start) return null;
        var closing = source.AsSpan(start).StartsWith("<deadlock-list", StringComparison.OrdinalIgnoreCase) ? "</deadlock-list>" : "</deadlock>";
        // An identifier, comment or SQL input buffer can itself contain a closing tag.
        for (var at = start; at >= 0 && at < source.Length;)
        {
            var rest = source.AsSpan(at);
            if (rest.StartsWith(closing, StringComparison.OrdinalIgnoreCase)) return source[start..(at + closing.Length)];
            if (rest.StartsWith("</value>", StringComparison.OrdinalIgnoreCase)) return source[start..at].TrimEnd();
            if (rest.StartsWith("</data>", StringComparison.OrdinalIgnoreCase) || rest.StartsWith("<action", StringComparison.OrdinalIgnoreCase)) return null;
            var terminator = MarkupTerminator(rest);
            var end = terminator is null ? FindOpeningTagEnd(source, at) : source.IndexOf(terminator, at + 2, StringComparison.Ordinal);
            if (end < 0) return null;
            if (at == start && source[end - 1] == '/') return source[start..(end + 1)];
            at = source.IndexOf('<', end + (terminator?.Length ?? 1));
        }
        return null;
    }

    private static string? MarkupTerminator(ReadOnlySpan<char> text) =>
        text.StartsWith("<![CDATA[") ? "]]>" : text.StartsWith("<!--") ? "-->" : text.StartsWith("<?") ? "?>" : null;

    // Only server reports get this recovery. DTD, depth, size and element limit errors still propagate.
    // Keep the original payload on failure so Open XML shows what the server actually sent.
    internal static DeadlockGraphDto? ParseReport(string xml, out string displayXml)
    {
        displayXml = xml;
        try
        {
            return ParseGraphCore(xml, report: true);
        }
        catch (XmlException)
        {
            if (EscapeAttributes(xml) is not { } repaired) return null;
            try
            {
                var graph = ParseGraphCore(repaired, report: true);
                displayXml = repaired;
                return graph;
            }
            catch (XmlException)
            {
                return null;
            }
        }
    }

    [GeneratedRegex(@"\A&(?:amp|quot|apos|lt|gt|#[0-9]+|#x[0-9A-Fa-f]+);")]
    private static partial Regex XmlReference();

    private static string? EscapeAttributes(string xml)
    {
        var output = new StringBuilder();
        var copied = 0;
        var inTag = false;
        var quote = '\0';
        for (var i = 0; i < xml.Length; i++)
        {
            var c = xml[i];
            if (!inTag)
            {
                if (c != '<') continue;
                var terminator = MarkupTerminator(xml.AsSpan(i));
                if (terminator is not null)
                {
                    var end = xml.IndexOf(terminator, i + 2, StringComparison.Ordinal);
                    if (end < 0) return null;
                    i = end + terminator.Length - 1;
                }
                else inTag = true;
            }
            else if (quote == '\0')
            {
                if (c is '"' or '\'') quote = c;
                else if (c == '>') inTag = false;
            }
            else if (c == quote) quote = '\0';
            else if (c == '<' || (c == '&' && !XmlReference().IsMatch(xml.AsSpan(i))))
            {
                var escaped = c == '<' ? "&lt;" : "&amp;";
                if (output.Length + xml.Length - copied + escaped.Length - 1 > MaxXmlChars) return null;
                output.Append(xml, copied, i - copied).Append(escaped);
                copied = i + 1;
            }
        }
        return copied == 0 ? null : output.Append(xml, copied, xml.Length - copied).ToString();
    }

    /// <summary>Parses deadlock XML into a structured, bounded <see cref="DeadlockGraphDto"/>. Prohibits DTD/XXE.</summary>
    public static DeadlockGraphDto ParseGraph(string xml) => ParseGraphCore(xml, report: false);

    private static DeadlockGraphDto ParseGraphCore(string xml, bool report)
    {
        if (string.IsNullOrWhiteSpace(xml))
            throw new RequestException("INVALID_PARAMS", "The deadlock XML is empty.");
        if (xml.Length > MaxXmlChars)
            throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the 4 MiB character limit.");
        if (DtdPattern().IsMatch(xml))
            throw new RequestException("INVALID_PARAMS", "XML DOCTYPE and entity declarations are prohibited in deadlock graphs.");

        // If wrapped in an XE <event> envelope, unwrap once (never recursively).
        if (xml.TrimStart().StartsWith("<event", StringComparison.OrdinalIgnoreCase))
        {
            var unwrapped = ExtractDeadlockFromEventXml(xml);
            if (unwrapped is not null) xml = unwrapped.Value.DeadlockXml;
        }

        var victimSet = new HashSet<string>(StringComparer.Ordinal);
        var victimIds = new List<string>();
        var processes = new List<DeadlockProcessDto>();
        var resources = new List<DeadlockResourceDto>();
        var edges = new List<DeadlockEdgeDto>();
        var notices = new List<string>();
        var truncated = false;

        void AddNotice(string message)
        {
            truncated = true;
            if (notices.Count < MaxNotices && !notices.Contains(message)) notices.Add(message);
        }

        void AddInfoNotice(string message)
        {
            if (notices.Count < MaxNotices && !notices.Contains(message)) notices.Add(message);
        }

        try
        {
            using var sr = new StringReader(xml);
            using var reader = XmlReader.Create(sr, CreateSafeSettings(MaxXmlChars));
            var elements = 0;
            var foundDeadlock = false;
            var inDeadlockList = false;
            var deadlockCount = 0;

            var hasNode = reader.Read();
            while (hasNode)
            {
                GuardNode(reader, ref elements);
                if (reader.NodeType == XmlNodeType.Element)
                {
                    if (!foundDeadlock && string.Equals(reader.LocalName, "deadlock-list", StringComparison.OrdinalIgnoreCase))
                    {
                        inDeadlockList = true;
                    }
                    else if (string.Equals(reader.LocalName, "deadlock", StringComparison.OrdinalIgnoreCase))
                    {
                        deadlockCount++;
                        if (!foundDeadlock)
                        {
                            foundDeadlock = true;
                            var legacyVictim = Bound(reader.GetAttribute("victim"), MaxIdChars);
                            if (legacyVictim is not null && victimSet.Add(legacyVictim)) victimIds.Add(legacyVictim);
                            ParseDeadlockElement(reader, ref elements, victimSet, victimIds, processes, resources, edges, AddNotice);
                            if (!inDeadlockList) break;
                        }
                        else
                        {
                            // Count extra sibling <deadlock> graphs inside <deadlock-list> without parsing them.
                            reader.Skip();
                            hasNode = !reader.EOF;
                            continue;
                        }
                    }
                }
                hasNode = reader.Read();
            }

            if (!foundDeadlock)
                throw new RequestException("INVALID_PARAMS", "XML does not contain a <deadlock> element.");
            if (deadlockCount > 1)
                AddInfoNotice($"This file contains {deadlockCount} deadlocks; showing the first.");
        }
        catch (XmlException) when (!report)
        {
            throw new RequestException("INVALID_PARAMS", "The deadlock XML is malformed or contains prohibited declarations.");
        }

        // Reconcile isVictim flag in case <victim-list> appeared after <process-list>.
        for (var i = 0; i < processes.Count; i++)
        {
            var isVictim = victimSet.Contains(processes[i].Id);
            if (processes[i].IsVictim != isVictim)
                processes[i] = processes[i] with { IsVictim = isVictim };
        }

        return new DeadlockGraphDto(victimIds, processes, resources, edges, notices, truncated ? true : null);
    }

    private static void ParseDeadlockElement(
        XmlReader reader,
        ref int elements,
        HashSet<string> victimSet,
        List<string> victimIds,
        List<DeadlockProcessDto> processes,
        List<DeadlockResourceDto> resources,
        List<DeadlockEdgeDto> edges,
        Action<string> addNotice)
    {
        if (reader.IsEmptyElement) return;
        var rootDepth = reader.Depth;
        while (reader.Read())
        {
            GuardNode(reader, ref elements);
            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == rootDepth) break;
            if (reader.NodeType != XmlNodeType.Element) continue;

            var name = reader.LocalName;
            if (string.Equals(name, "victim-list", StringComparison.OrdinalIgnoreCase))
            {
                ReadVictimList(reader, ref elements, victimSet, victimIds);
            }
            else if (string.Equals(name, "process-list", StringComparison.OrdinalIgnoreCase))
            {
                ReadProcessList(reader, ref elements, victimSet, processes, addNotice);
            }
            else if (string.Equals(name, "resource-list", StringComparison.OrdinalIgnoreCase))
            {
                ReadResourceList(reader, ref elements, resources, edges, addNotice);
            }
        }
    }

    private static void ReadVictimList(XmlReader reader, ref int elements, HashSet<string> victimSet, List<string> victimIds)
    {
        if (reader.IsEmptyElement) return;
        var depth = reader.Depth;
        while (reader.Read())
        {
            GuardNode(reader, ref elements);
            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == depth) break;
            if (reader.NodeType != XmlNodeType.Element) continue;
            if (string.Equals(reader.LocalName, "victimProcess", StringComparison.OrdinalIgnoreCase))
            {
                var id = Bound(reader.GetAttribute("id"), MaxIdChars);
                if (id is not null && victimIds.Count < MaxProcesses && victimSet.Add(id))
                    victimIds.Add(id);
            }
        }
    }

    private static void ReadProcessList(
        XmlReader reader,
        ref int elements,
        HashSet<string> victimSet,
        List<DeadlockProcessDto> processes,
        Action<string> addNotice)
    {
        if (reader.IsEmptyElement) return;
        var listDepth = reader.Depth;
        while (reader.Read())
        {
            GuardNode(reader, ref elements);
            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == listDepth) break;
            if (reader.NodeType != XmlNodeType.Element) continue;
            if (!string.Equals(reader.LocalName, "process", StringComparison.OrdinalIgnoreCase)) continue;
            if (processes.Count >= MaxProcesses)
            {
                addNotice($"Process list capped at {MaxProcesses} processes.");
                SkipSubtree(reader, ref elements);
                continue;
            }

            var attrs = ReadAttributes(reader);
            var id = Bound(GetAttr(attrs, "id"), MaxIdChars) ?? $"process-{processes.Count + 1}";
            var frames = new List<DeadlockFrameDto>();
            string? inputBuffer = null;

            if (!reader.IsEmptyElement)
            {
                var procDepth = reader.Depth;
                while (reader.Read())
                {
                    GuardNode(reader, ref elements);
                    if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == procDepth) break;
                    if (reader.NodeType != XmlNodeType.Element) continue;
                    if (string.Equals(reader.LocalName, "executionStack", StringComparison.OrdinalIgnoreCase) && !reader.IsEmptyElement)
                    {
                        var stackDepth = reader.Depth;
                        while (reader.Read())
                        {
                            GuardNode(reader, ref elements);
                            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == stackDepth) break;
                            if (reader.NodeType != XmlNodeType.Element) continue;
                            if (!string.Equals(reader.LocalName, "frame", StringComparison.OrdinalIgnoreCase)) continue;
                            if (frames.Count >= MaxFrames)
                            {
                                addNotice($"Execution stack capped at {MaxFrames} frames for {id}.");
                                SkipSubtree(reader, ref elements);
                                continue;
                            }
                            var fAttrs = ReadAttributes(reader);
                            var fText = reader.IsEmptyElement ? null : Bound(ReadElementText(reader, ref elements, MaxFrameTextChars), MaxFrameTextChars);
                            frames.Add(new DeadlockFrameDto(
                                ProcName: Bound(GetAttr(fAttrs, "procname")),
                                Line: ParseIntInRange(GetAttr(fAttrs, "line"), 0, int.MaxValue),
                                StmtStart: ParseIntInRange(GetAttr(fAttrs, "stmtstart"), -1, int.MaxValue),
                                StmtEnd: ParseIntInRange(GetAttr(fAttrs, "stmtend"), -1, int.MaxValue),
                                SqlHandle: Bound(GetAttr(fAttrs, "sqlhandle")),
                                Text: fText));
                        }
                    }
                    else if (string.Equals(reader.LocalName, "inputbuf", StringComparison.OrdinalIgnoreCase) && !reader.IsEmptyElement)
                    {
                        inputBuffer = Bound(ReadElementText(reader, ref elements, MaxInputBufferChars), MaxInputBufferChars);
                    }
                }
            }

            processes.Add(new DeadlockProcessDto(
                Id: id,
                IsVictim: victimSet.Contains(id),
                Frames: frames,
                Spid: ParseIntInRange(GetAttr(attrs, "spid"), -32_768, 32_767),
                Ecid: ParseIntInRange(GetAttr(attrs, "ecid"), 0, int.MaxValue),
                TaskPriority: ParseIntInRange(GetAttr(attrs, "taskpriority"), -1000, 1000),
                LogUsed: ParseLongInRange(GetAttr(attrs, "logused"), 0, MaxSafeJsInteger),
                WaitResource: Bound(GetAttr(attrs, "waitresource")),
                WaitTimeMs: ParseLongInRange(GetAttr(attrs, "waittime"), 0, MaxSafeJsInteger),
                OwnerId: Bound(GetAttr(attrs, "ownerId")),
                TransactionName: Bound(GetAttr(attrs, "transactionname")),
                LastTranStarted: Bound(GetAttr(attrs, "lasttranstarted")),
                Xdes: Bound(GetAttr(attrs, "XDES")),
                LockMode: Bound(GetAttr(attrs, "lockMode")),
                Status: Bound(GetAttr(attrs, "status")),
                Priority: ParseIntInRange(GetAttr(attrs, "priority"), -1000, 1000),
                TranCount: ParseIntInRange(GetAttr(attrs, "trancount"), 0, int.MaxValue),
                ClientApp: Bound(GetAttr(attrs, "clientapp")),
                HostName: Bound(GetAttr(attrs, "hostname")),
                HostPid: ParseIntInRange(GetAttr(attrs, "hostpid"), int.MinValue, int.MaxValue),
                LoginName: Bound(GetAttr(attrs, "loginname")),
                IsolationLevel: Bound(GetAttr(attrs, "isolationlevel")),
                CurrentDb: ParseIntInRange(GetAttr(attrs, "currentdb"), 0, int.MaxValue),
                CurrentDbName: Bound(GetAttr(attrs, "currentdbname")),
                LastBatchStarted: Bound(GetAttr(attrs, "lastbatchstarted")),
                LastBatchCompleted: Bound(GetAttr(attrs, "lastbatchcompleted")),
                InputBuffer: inputBuffer));
        }
    }

    private static void ReadResourceList(
        XmlReader reader,
        ref int elements,
        List<DeadlockResourceDto> resources,
        List<DeadlockEdgeDto> edges,
        Action<string> addNotice)
    {
        if (reader.IsEmptyElement) return;
        var listDepth = reader.Depth;
        while (reader.Read())
        {
            GuardNode(reader, ref elements);
            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == listDepth) break;
            if (reader.NodeType != XmlNodeType.Element) continue;
            if (reader.Depth != listDepth + 1) continue;
            if (resources.Count >= MaxResources)
            {
                addNotice($"Resource list capped at {MaxResources} resources.");
                SkipSubtree(reader, ref elements);
                continue;
            }

            var rawKind = Bound(reader.LocalName, 128) ?? "resource";
            var kind = ClassifyResourceKind(rawKind);
            var attrs = ReadAttributes(reader);
            var resId = $"res-{resources.Count}";
            var (displayName, detail) = BuildResourceDisplay(kind, rawKind, attrs);

            resources.Add(new DeadlockResourceDto(
                Id: resId,
                Kind: kind,
                RawKind: rawKind,
                DisplayName: displayName,
                Detail: detail,
                ObjectName: Bound(GetAttr(attrs, "objectname")),
                IndexName: Bound(GetAttr(attrs, "indexname")),
                DbId: ParseIntInRange(GetAttr(attrs, "dbid"), 0, int.MaxValue),
                HobtId: Bound(GetAttr(attrs, "hobtid"), 64),
                AssociatedObjectId: Bound(GetAttr(attrs, "associatedObjectId"), 64),
                FileId: Bound(GetAttr(attrs, "fileid"), 32),
                PageId: Bound(GetAttr(attrs, "pageid"), 32),
                Subresource: Bound(GetAttr(attrs, "subresource"), 128),
                LockPartition: Bound(GetAttr(attrs, "lockPartition"), 64),
                Mode: Bound(GetAttr(attrs, "mode"), 32)));

            if (!reader.IsEmptyElement)
            {
                var resDepth = reader.Depth;
                var resMode = Bound(GetAttr(attrs, "mode"), 32);
                while (reader.Read())
                {
                    GuardNode(reader, ref elements);
                    if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == resDepth) break;
                    if (reader.NodeType != XmlNodeType.Element) continue;

                    var edgeKind = string.Equals(reader.LocalName, "owner", StringComparison.OrdinalIgnoreCase) ? "owner"
                        : string.Equals(reader.LocalName, "waiter", StringComparison.OrdinalIgnoreCase) ? "waiter"
                        : null;
                    if (edgeKind is null) continue;

                    var eAttrs = ReadAttributes(reader);
                    var procId = Bound(GetAttr(eAttrs, "id"), MaxIdChars);
                    if (procId is null) continue;
                    if (edges.Count >= MaxEdges)
                    {
                        addNotice($"Lock edge list capped at {MaxEdges} edges.");
                        continue;
                    }
                    edges.Add(new DeadlockEdgeDto(
                        Id: $"edge-{edges.Count}",
                        Kind: edgeKind,
                        ProcessId: procId,
                        ResourceId: resId,
                        Mode: Bound(GetAttr(eAttrs, "mode"), 32) ?? (edgeKind == "owner" ? resMode ?? "?" : "?"),
                        RequestType: Bound(GetAttr(eAttrs, "requestType"), 32)));
                }
            }
        }
    }

    /// <summary>Reads bounded text/CDATA inside the current non-empty element and stops ON its EndElement
    /// so the caller's outer <c>while (reader.Read())</c> loop never skips a closing parent tag.</summary>
    private static string ReadElementText(XmlReader reader, ref int elements, int maxChars)
    {
        if (reader.IsEmptyElement) return "";
        var depth = reader.Depth;
        var sb = new StringBuilder();
        var cap = maxChars + 1;
        while (reader.Read())
        {
            GuardNode(reader, ref elements);
            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == depth) break;
            if (sb.Length < cap && reader.NodeType is XmlNodeType.Text or XmlNodeType.CDATA or XmlNodeType.Whitespace or XmlNodeType.SignificantWhitespace)
            {
                var remaining = cap - sb.Length;
                var val = reader.Value;
                if (val.Length <= remaining) sb.Append(val);
                else sb.Append(val, 0, remaining);
            }
        }
        return sb.ToString();
    }

    /// <summary>Consumes the current element's subtree while enforcing element/depth caps, stopping ON its EndElement.</summary>
    private static void SkipSubtree(XmlReader reader, ref int elements)
    {
        if (reader.IsEmptyElement) return;
        var depth = reader.Depth;
        while (reader.Read())
        {
            GuardNode(reader, ref elements);
            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == depth) break;
        }
    }

    private static Dictionary<string, string> ReadAttributes(XmlReader reader)
    {
        var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (!reader.MoveToFirstAttribute()) return dict;
        do
        {
            dict.TryAdd(reader.LocalName, reader.Value);
        } while (reader.MoveToNextAttribute());
        reader.MoveToElement();
        return dict;
    }

    private static string? GetAttr(Dictionary<string, string> attrs, string name) =>
        attrs.TryGetValue(name, out var value) ? value : null;

    private static string ClassifyResourceKind(string rawKind) => rawKind.ToLowerInvariant() switch
    {
        "keylock" => "keylock",
        "pagelock" => "pagelock",
        "objectlock" => "objectlock",
        "hoblock" or "hobtlock" => "hoblock",
        "ridlock" => "ridlock",
        "exchangeevent" or "exchangelock" => "exchangelock",
        "metadatalock" => "metadatalock",
        "applicationlock" => "applicationlock",
        "threadpool" => "threadpool",
        _ => "other"
    };

    private static string ResourceKindLabel(string kind, string rawKind) => kind switch
    {
        "keylock" => "Key Lock",
        "pagelock" => "Page Lock",
        "objectlock" => "Object Lock",
        "hoblock" => "HoBT Lock",
        "ridlock" => "RID Lock",
        "exchangelock" => "Exchange",
        "metadatalock" => "Metadata Lock",
        "applicationlock" => "App Lock",
        "threadpool" => "Threadpool",
        _ => string.IsNullOrEmpty(rawKind) ? "Lock Resource" : rawKind
    };

    private static (string DisplayName, string? Detail) BuildResourceDisplay(string kind, string rawKind, Dictionary<string, string> attrs)
    {
        var objectName = Bound(GetAttr(attrs, "objectname"));
        var indexName = Bound(GetAttr(attrs, "indexname"));
        var hobtId = Bound(GetAttr(attrs, "hobtid"), 64);
        var fileId = Bound(GetAttr(attrs, "fileid"), 32);
        var pageId = Bound(GetAttr(attrs, "pageid"), 32);
        var subresource = Bound(GetAttr(attrs, "subresource"), 128);
        var dbId = Bound(GetAttr(attrs, "dbid"), 32);
        var nodeId = Bound(GetAttr(attrs, "nodeId"), 64);

        var display = objectName ?? "";
        if (!string.IsNullOrEmpty(display) && !string.IsNullOrEmpty(indexName)) display = $"{display} ({indexName})";
        else if (string.IsNullOrEmpty(display) && !string.IsNullOrEmpty(indexName)) display = indexName;
        else if (string.IsNullOrEmpty(display) && kind == "exchangelock") display = nodeId is not null ? $"Exchange Node {nodeId}" : "Parallel Exchange";
        else if (string.IsNullOrEmpty(display) && fileId is not null && pageId is not null) display = $"Page {fileId}:{pageId}";
        else if (string.IsNullOrEmpty(display) && hobtId is not null) display = $"HoBT {hobtId}";
        else if (string.IsNullOrEmpty(display) && subresource is not null) display = subresource;
        else if (string.IsNullOrEmpty(display)) display = ResourceKindLabel(kind, rawKind);

        var parts = new List<string> { ResourceKindLabel(kind, rawKind) };
        if (fileId is not null && pageId is not null) parts.Add($"Page {fileId}:{pageId}");
        else if (hobtId is not null) parts.Add($"HoBT {hobtId}");
        if (subresource is not null) parts.Add(subresource);
        if (dbId is not null) parts.Add($"DB {dbId}");
        return (Bound(display) ?? "Resource", Bound(string.Join(" · ", parts)));
    }

    public static string SummarizeGraph(DeadlockGraphDto graph)
    {
        var victims = graph.Processes.Where(p => p.IsVictim).ToList();
        var survivors = graph.Processes.Where(p => !p.IsVictim).ToList();
        static string SpidOf(DeadlockProcessDto p) => p.Spid is { } spid ? $"SPID {spid}" : p.Id;
        var head = victims.Count > 0
            ? $"{string.Join(", ", victims.Select(SpidOf))} (victim)" + (survivors.Count > 0 ? $" vs {string.Join(", ", survivors.Take(3).Select(SpidOf))}" : "")
            : graph.Processes.Count > 0 ? string.Join(" vs ", graph.Processes.Take(4).Select(SpidOf)) : "Deadlock";
        var first = graph.Resources.FirstOrDefault();
        return Bound(first is not null ? $"{head} · {first.DisplayName}" : head) ?? "Deadlock";
    }
}
