using System.Collections;
using System.Data;
using System.Data.Common;
using System.Data.SqlTypes;
using System.Threading.Channels;
using Microsoft.Data.SqlClient;
using Varia.Ssis.Core;
using Varia.Ssis.Core.DataFlow;
using Varia.Ssis.Engine.ControlFlow;
using Varia.Ssis.Engine.DataFlow.Sources;

namespace Varia.Ssis.Engine.DataFlow.Destinations;

public sealed record ResolvedBulkCopyConfig(
    string DestinationTableName,
    bool IsFastLoad,
    SqlBulkCopyOptions Options,
    int BatchSize,
    int BulkCopyTimeout,
    IReadOnlyList<(string SourceColumn, string DestinationColumn, int InputOrdinal)> ColumnMappings,
    PipelineErrorDisposition ErrorDisposition,
    IReadOnlyList<(string ColumnName, SortOrder Order)>? ColumnOrderHints = null);

/// <summary>
/// Zero-copy <see cref="IDataReader"/> adapter over a columnar <see cref="PipelineBatch"/> so
/// <see cref="SqlBulkCopy.WriteToServerAsync(IDataReader, CancellationToken)"/> streams directly
/// from typed columnar arrays without intermediate <see cref="DataTable"/> allocation.
/// </summary>
internal sealed class PipelineBatchDataReader : IDataReader
{
    private readonly PipelineBatch _batch;
    private readonly IReadOnlyList<(string SourceColumn, string DestinationColumn, int InputOrdinal)> _mappings;
    private int _rowIndex = -1;
    private volatile bool _closed;

    public PipelineBatchDataReader(
        PipelineBatch batch,
        IReadOnlyList<(string SourceColumn, string DestinationColumn, int InputOrdinal)> mappings)
    {
        _batch = batch;
        _mappings = mappings;
    }

    public int FieldCount => _mappings.Count;
    public int Depth => 0;
    public bool IsClosed => _closed;
    public int RecordsAffected => _batch.RowCount;

    public bool Read()
    {
        if (_closed) return false;
        return ++_rowIndex < _batch.RowCount;
    }

    public bool NextResult() => false;
    public void Close() => _closed = true;
    public void Dispose() => _closed = true;

    public string GetName(int i) => _mappings[i].SourceColumn;

    public int GetOrdinal(string name)
    {
        for (var i = 0; i < _mappings.Count; i++)
        {
            if (_mappings[i].SourceColumn.Equals(name, StringComparison.OrdinalIgnoreCase))
            {
                return i;
            }
        }
        throw new IndexOutOfRangeException($"Column '{name}' not found in PipelineBatchDataReader.");
    }

    public Type GetFieldType(int i)
    {
        var ord = _mappings[i].InputOrdinal;
        return ord >= 0 && ord < _batch.Schema.Count
            ? PipelineTypeConverter.ToClrType(_batch.Schema[ord].DataType)
            : typeof(object);
    }

    public string GetDataTypeName(int i) => GetFieldType(i).Name;

    public bool IsDBNull(int i)
    {
        var ord = _mappings[i].InputOrdinal;
        return ord < 0 || ord >= _batch.Columns.Length || _batch.Columns[ord].IsNull(_rowIndex);
    }

    public object GetValue(int i)
    {
        var ord = _mappings[i].InputOrdinal;
        if (ord < 0 || ord >= _batch.Columns.Length || _batch.Columns[ord].IsNull(_rowIndex))
        {
            return DBNull.Value;
        }
        var v = _batch.Columns[ord].GetValueAsObject(_rowIndex);
        return v ?? DBNull.Value;
    }

    public object this[int i] => GetValue(i);
    public object this[string name] => GetValue(GetOrdinal(name));

    public int GetValues(object[] values)
    {
        var count = Math.Min(values.Length, FieldCount);
        for (var i = 0; i < count; i++) values[i] = GetValue(i);
        return count;
    }

    public bool GetBoolean(int i) => Convert.ToBoolean(GetValue(i));
    public byte GetByte(int i) => Convert.ToByte(GetValue(i));
    public short GetInt16(int i) => Convert.ToInt16(GetValue(i));
    public int GetInt32(int i) => Convert.ToInt32(GetValue(i));
    public long GetInt64(int i) => Convert.ToInt64(GetValue(i));
    public float GetFloat(int i) => Convert.ToSingle(GetValue(i));
    public double GetDouble(int i) => Convert.ToDouble(GetValue(i));
    public decimal GetDecimal(int i)
    {
        var v = GetValue(i);
        return v is SqlDecimal sd ? (decimal)sd : Convert.ToDecimal(v);
    }
    public DateTime GetDateTime(int i) => (DateTime)GetValue(i);
    public Guid GetGuid(int i) => (Guid)GetValue(i);
    public string GetString(int i) => Convert.ToString(GetValue(i)) ?? string.Empty;
    public char GetChar(int i) => Convert.ToChar(GetValue(i));

    public long GetBytes(int i, long fieldOffset, byte[]? buffer, int bufferoffset, int length)
    {
        var bytes = GetValue(i) as byte[];
        if (bytes is null) return 0;
        if (buffer is null) return bytes.Length;
        var avail = Math.Max(0, Math.Min(length, bytes.Length - (int)fieldOffset));
        Buffer.BlockCopy(bytes, (int)fieldOffset, buffer, bufferoffset, avail);
        return avail;
    }

    public long GetChars(int i, long fieldoffset, char[]? buffer, int bufferoffset, int length)
    {
        var str = GetString(i);
        if (buffer is null) return str.Length;
        var avail = Math.Max(0, Math.Min(length, str.Length - (int)fieldoffset));
        str.CopyTo((int)fieldoffset, buffer, bufferoffset, avail);
        return avail;
    }

    public IDataReader GetData(int i) => throw new NotSupportedException();
    public DataTable? GetSchemaTable() => null;
}

/// <summary>
/// Streaming multi-batch <see cref="DbDataReader"/> over a <see cref="ChannelReader{PipelineBatch}"/> so
/// <see cref="SqlBulkCopy.WriteToServerAsync(DbDataReader, CancellationToken)"/> loads all incoming pipeline
/// batches through a SINGLE bulk-copy stream and transaction honoring <c>FastLoadMaxInsertCommitSize</c> atomicity.
/// </summary>
internal sealed class StreamingPipelineDataReader : DbDataReader
{
    private static readonly Task<bool> TrueTask = Task.FromResult(true);
    private static readonly Task<bool> FalseTask = Task.FromResult(false);

    private readonly ChannelReader<PipelineBatch> _channelReader;
    private readonly PipelineSchema _schema;
    private readonly IReadOnlyList<(string SourceColumn, string DestinationColumn, int InputOrdinal)> _mappings;
    private readonly int[] _inputOrdinals;
    private readonly OleDbDestinationColumn[]? _targets;
    private readonly CancellationToken _cancellationToken;
    private PipelineBatch? _currentBatch;
    private PipelineColumnBuffer[]? _currentCols;
    private int _currentRowCount;
    private int _rowIndex = -1;
    private long _totalRowsRead;
    private volatile bool _closed;

    public StreamingPipelineDataReader(
        ChannelReader<PipelineBatch> channelReader,
        PipelineSchema schema,
        IReadOnlyList<(string SourceColumn, string DestinationColumn, int InputOrdinal)> mappings,
        CancellationToken cancellationToken = default,
        OleDbDestinationColumn[]? targets = null)
    {
        _channelReader = channelReader;
        _targets = targets;
        _schema = schema;
        _mappings = mappings;
        _cancellationToken = cancellationToken;
        _inputOrdinals = new int[mappings.Count];
        for (var i = 0; i < mappings.Count; i++)
        {
            _inputOrdinals[i] = mappings[i].InputOrdinal;
        }
    }

    public long TotalRowsRead => _totalRowsRead;
    public override int FieldCount => _inputOrdinals.Length;
    public override int Depth => 0;
    public override bool IsClosed => _closed;
    public override int RecordsAffected => -1;
    public override bool HasRows => true;

    public override bool Read()
    {
        _cancellationToken.ThrowIfCancellationRequested();
        if (_closed) return false;
        if (++_rowIndex < _currentRowCount)
        {
            _totalRowsRead++;
            return true;
        }
        return AdvanceToNextBatchSync();
    }

    private bool AdvanceToNextBatchSync()
    {
        _currentBatch = null;
        _currentCols = null;
        _currentRowCount = 0;
        _rowIndex = -1;

        while (true)
        {
            _cancellationToken.ThrowIfCancellationRequested();
            while (_channelReader.TryRead(out var next))
            {
                _cancellationToken.ThrowIfCancellationRequested();
                if (next.RowCount > 0)
                {
                    _currentBatch = next;
                    _currentCols = next.Columns;
                    _currentRowCount = next.RowCount;
                    _rowIndex = 0;
                    _totalRowsRead++;
                    return true;
                }
            }

            var waitTask = _channelReader.WaitToReadAsync(_cancellationToken);
            var hasMore = waitTask.IsCompletedSuccessfully
                ? waitTask.Result
                : waitTask.AsTask().GetAwaiter().GetResult();
            if (!hasMore) return false;
        }
    }

    public override Task<bool> ReadAsync(CancellationToken cancellationToken)
    {
        if (_cancellationToken.IsCancellationRequested) return Task.FromCanceled<bool>(_cancellationToken);
        if (cancellationToken.IsCancellationRequested) return Task.FromCanceled<bool>(cancellationToken);
        if (_closed) return FalseTask;
        if (++_rowIndex < _currentRowCount)
        {
            _totalRowsRead++;
            return TrueTask;
        }
        return AdvanceToNextBatchAsync(cancellationToken);
    }

    private async Task<bool> AdvanceToNextBatchAsync(CancellationToken cancellationToken)
    {
        _currentBatch = null;
        _currentCols = null;
        _currentRowCount = 0;
        _rowIndex = -1;

        using var linked = _cancellationToken.CanBeCanceled && cancellationToken.CanBeCanceled && _cancellationToken != cancellationToken
            ? CancellationTokenSource.CreateLinkedTokenSource(_cancellationToken, cancellationToken)
            : null;
        var effectiveCt = linked?.Token ?? (cancellationToken.CanBeCanceled ? cancellationToken : _cancellationToken);

        while (true)
        {
            effectiveCt.ThrowIfCancellationRequested();
            if (!await _channelReader.WaitToReadAsync(effectiveCt).ConfigureAwait(false))
            {
                return false;
            }

            while (_channelReader.TryRead(out var next))
            {
                effectiveCt.ThrowIfCancellationRequested();
                if (next.RowCount > 0)
                {
                    _currentBatch = next;
                    _currentCols = next.Columns;
                    _currentRowCount = next.RowCount;
                    _rowIndex = 0;
                    _totalRowsRead++;
                    return true;
                }
            }
        }
    }

    public override bool NextResult() => false;
    public override void Close() => _closed = true;

    protected override void Dispose(bool disposing)
    {
        _closed = true;
        base.Dispose(disposing);
    }

    public override string GetName(int ordinal) => _mappings[ordinal].SourceColumn;

    public override int GetOrdinal(string name)
    {
        for (var i = 0; i < _mappings.Count; i++)
        {
            if (_mappings[i].SourceColumn.Equals(name, StringComparison.OrdinalIgnoreCase))
            {
                return i;
            }
        }
        throw new IndexOutOfRangeException($"Column '{name}' not found in StreamingPipelineDataReader.");
    }

    public override Type GetFieldType(int ordinal)
    {
        var ord = _mappings[ordinal].InputOrdinal;
        if (ord < 0 || ord >= _schema.Count) return typeof(object);
        var source = _schema[ord].DataType;
        return _targets is null ? PipelineTypeConverter.ToClrType(source) : _targets[ordinal].FieldType(source);
    }

    public override string GetDataTypeName(int ordinal) => GetFieldType(ordinal).Name;

    public override bool IsDBNull(int ordinal)
    {
        var cols = _currentCols;
        var ord = _inputOrdinals[ordinal];
        return cols is null || (uint)ord >= (uint)cols.Length || cols[ord].IsNull(_rowIndex);
    }

    public override object GetValue(int ordinal)
    {
        var cols = _currentCols;
        var ord = _inputOrdinals[ordinal];
        if (cols is null || (uint)ord >= (uint)cols.Length)
        {
            return DBNull.Value;
        }
        var value = cols[ord].GetValueAsObject(_rowIndex);
        if (_targets is not null) return _targets[ordinal].ConvertValue(_schema[ord].DataType, value);
        return value ?? DBNull.Value;
    }

    public override object this[int ordinal] => GetValue(ordinal);
    public override object this[string name] => GetValue(GetOrdinal(name));

    public override int GetValues(object[] values)
    {
        var count = Math.Min(values.Length, FieldCount);
        for (var i = 0; i < count; i++) values[i] = GetValue(i);
        return count;
    }

    public override bool GetBoolean(int ordinal) => Convert.ToBoolean(GetValue(ordinal));
    public override byte GetByte(int ordinal) => Convert.ToByte(GetValue(ordinal));
    public override short GetInt16(int ordinal) => Convert.ToInt16(GetValue(ordinal));
    public override int GetInt32(int ordinal) => Convert.ToInt32(GetValue(ordinal));
    public override long GetInt64(int ordinal) => Convert.ToInt64(GetValue(ordinal));
    public override float GetFloat(int ordinal) => Convert.ToSingle(GetValue(ordinal));
    public override double GetDouble(int ordinal) => Convert.ToDouble(GetValue(ordinal));
    public override decimal GetDecimal(int ordinal)
    {
        var v = GetValue(ordinal);
        return v is SqlDecimal sd ? (decimal)sd : Convert.ToDecimal(v);
    }
    public override DateTime GetDateTime(int ordinal) => (DateTime)GetValue(ordinal);
    public override Guid GetGuid(int ordinal) => (Guid)GetValue(ordinal);
    public override string GetString(int ordinal) => Convert.ToString(GetValue(ordinal)) ?? string.Empty;
    public override char GetChar(int ordinal) => Convert.ToChar(GetValue(ordinal));

    public override long GetBytes(int ordinal, long dataOffset, byte[]? buffer, int bufferOffset, int length)
    {
        var raw = GetValue(ordinal);
        if (raw is null || raw == DBNull.Value) return 0;
        if (raw is not byte[] bytes)
        {
            throw new InvalidCastException($"Cannot read column ordinal {ordinal} ({raw.GetType().Name}) as byte[].");
        }
        if (buffer is null) return bytes.Length;
        if (dataOffset < 0 || dataOffset >= bytes.Length || length <= 0) return 0;
        var avail = (int)Math.Min(length, bytes.Length - dataOffset);
        Buffer.BlockCopy(bytes, (int)dataOffset, buffer, bufferOffset, avail);
        return avail;
    }

    public override long GetChars(int ordinal, long dataOffset, char[]? buffer, int bufferOffset, int length)
    {
        var str = GetString(ordinal);
        if (buffer is null) return str.Length;
        if (dataOffset < 0 || dataOffset >= str.Length || length <= 0) return 0;
        var avail = (int)Math.Min(length, str.Length - dataOffset);
        str.CopyTo((int)dataOffset, buffer, bufferOffset, avail);
        return avail;
    }

    public override IEnumerator GetEnumerator() => new DbEnumerator(this);
    public override DataTable? GetSchemaTable() => null;
}

/// <summary>
/// Cross-platform OLE DB Destination operator:
/// - Translates SQL Server OLE DB connections to <see cref="Microsoft.Data.SqlClient"/>
/// - Uses <see cref="SqlBulkCopy"/> for FastLoad (<c>AccessMode</c> 3 or 4), mapping full
///   <see cref="SqlBulkCopyOptions"/> (<c>TableLock</c>, <c>KeepIdentity</c>, <c>KeepNulls</c>,
///   <c>CheckConstraints</c>, <c>FireTriggers</c>), <c>BatchSize</c>, and explicit named <c>ColumnMappings</c>
/// - Automatically falls back to batched parameterized <c>INSERT</c> when row-level error redirect
///   (<c>RD_RedirectRow</c>) is configured, routing failed rows to the error output with
///   <c>ErrorCode</c> and <c>ErrorColumn</c>.
/// </summary>
public sealed class OleDbDestinationOperator : IPipelineOperator
{
    public static ResolvedBulkCopyConfig BuildBulkCopyConfig(
        PipelineOperatorContext context,
        PipelineSchema inputSchema)
    {
        var accessMode = context.GetIntProperty("AccessMode", 3);
        var isFastLoad = accessMode is 3 or 4;

        string tableName;
        if (accessMode is 1 or 4)
        {
            var varName = context.GetProperty("OpenRowsetVariable")
                ?? throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"OLE DB Destination '{context.Component.Name}' is missing OpenRowsetVariable.");
            tableName = context.TaskContext.RuntimeState.GetVariableValue(context.TaskContext.Scope, varName)?.ToString() ?? string.Empty;
        }
        else
        {
            tableName = context.GetProperty("OpenRowset")
                ?? context.GetProperty("TableOrViewName")
                ?? context.GetProperty("TableName")
                ?? string.Empty;
        }

        if (string.IsNullOrWhiteSpace(tableName))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.DataFlowFailed,
                $"OLE DB Destination '{context.Component.Name}' is missing destination table name (OpenRowset).");
        }

        var options = SqlBulkCopyOptions.Default;
        if (context.GetBoolProperty("FastLoadKeepIdentity", false))
        {
            options |= SqlBulkCopyOptions.KeepIdentity;
        }
        if (context.GetBoolProperty("FastLoadKeepNulls", false))
        {
            options |= SqlBulkCopyOptions.KeepNulls;
        }

        var fastLoadOptsRaw = context.GetProperty("FastLoadOptions") ?? string.Empty;
        var (parsedOpts, orderHints) = ParseFastLoadOptions(fastLoadOptsRaw);
        options |= parsedOpts;

        var commitSize = context.GetIntProperty("FastLoadMaxInsertCommitSize", 0);
        // P1-54: In SSIS, FastLoadMaxInsertCommitSize == 0 or Int32.MaxValue means commit the entire
        // FastLoad as a single atomic batch (SqlBulkCopy.BatchSize = 0 inside a single transaction).
        var batchSize = commitSize > 0 && commitSize < int.MaxValue ? commitSize : 0;
        var timeout = context.GetIntProperty("CommandTimeout", 0);

        var primaryInputDef = context.Component.Inputs.FirstOrDefault();
        var errDisp = PipelineTypeConverter.ParseDisposition(primaryInputDef?.ErrorRowDisposition);

        var mappings = BuildExplicitColumnMappings(primaryInputDef, inputSchema);
        var resolvedOrderHints = ResolveOrderHintsCasing(orderHints, mappings);
        var quotedTable = SqlIdentifierQuoter.QuoteMultipartTable(tableName, useDoubleQuotes: false);

        return new ResolvedBulkCopyConfig(
            DestinationTableName: quotedTable,
            IsFastLoad: isFastLoad,
            Options: options,
            BatchSize: batchSize,
            BulkCopyTimeout: timeout,
            ColumnMappings: mappings,
            ErrorDisposition: errDisp,
            ColumnOrderHints: resolvedOrderHints);
    }

    /// <summary>
    /// Parses SSIS OLE DB Destination <c>FastLoadOptions</c> (e.g. <c>TABLOCK,CHECK_CONSTRAINTS,ORDER([Id] ASC, CreatedAt DESC)</c>)
    /// into <see cref="SqlBulkCopyOptions"/> and <see cref="SqlBulkCopy.ColumnOrderHints"/> without splitting commas inside <c>ORDER(...)</c>.
    /// </summary>
    internal static (SqlBulkCopyOptions Options, List<(string ColumnName, SortOrder Order)> OrderHints) ParseFastLoadOptions(string raw)
    {
        var options = SqlBulkCopyOptions.Default;
        var hints = new List<(string ColumnName, SortOrder Order)>();
        if (string.IsNullOrWhiteSpace(raw)) return (options, hints);

        var parsedOrderClause = false;
        foreach (var token in SplitTopLevelCommaTokens(raw))
        {
            var trimmed = token.Trim();
            if (trimmed.Length == 0) continue;

            if (trimmed.Equals("TABLOCK", StringComparison.OrdinalIgnoreCase))
            {
                options |= SqlBulkCopyOptions.TableLock;
            }
            else if (trimmed.Equals("CHECK_CONSTRAINTS", StringComparison.OrdinalIgnoreCase))
            {
                options |= SqlBulkCopyOptions.CheckConstraints;
            }
            else if (trimmed.Equals("FIRE_TRIGGERS", StringComparison.OrdinalIgnoreCase))
            {
                options |= SqlBulkCopyOptions.FireTriggers;
            }
            else if (trimmed.Equals("KEEP_IDENTITY", StringComparison.OrdinalIgnoreCase))
            {
                options |= SqlBulkCopyOptions.KeepIdentity;
            }
            else if (trimmed.Equals("KEEP_NULLS", StringComparison.OrdinalIgnoreCase))
            {
                options |= SqlBulkCopyOptions.KeepNulls;
            }
            else if (!parsedOrderClause && TryExtractOrderClause(trimmed, out var inner))
            {
                parsedOrderClause = true;
                foreach (var entry in SplitTopLevelCommaTokens(inner))
                {
                    // Preserve only the longest contiguous valid prefix of ORDER(...) columns.
                    if (!TryParseOrderHintEntry(entry, out var colName, out var sortOrder))
                    {
                        break;
                    }
                    // Deduplicate after mapping, since ID and id may be two different sort keys.
                    hints.Add((colName, sortOrder));
                }
            }
        }

        return (options, hints);
    }

    internal static IReadOnlyList<(string ColumnName, SortOrder Order)> ResolveOrderHintsCasing(
        List<(string ColumnName, SortOrder Order)> hints,
        List<(string SourceColumn, string DestinationColumn, int InputOrdinal)> mappings)
    {
        if (hints.Count == 0) return [];
        var exact = new Dictionary<string, string>(mappings.Count, StringComparer.Ordinal);
        for (var i = 0; i < mappings.Count; i++)
        {
            var rawDest = mappings[i].DestinationColumn;
            var normalized = UnbracketColumnName(rawDest);
            exact.TryAdd(rawDest, normalized);
            exact.TryAdd(normalized, normalized);
        }
        var folded = exact.ToLookup(pair => pair.Key, pair => pair.Value, StringComparer.OrdinalIgnoreCase);
        var seen = new HashSet<string>(StringComparer.Ordinal);

        // Only emit the longest contiguous mapped prefix of ColumnOrderHints: skipping a leading/interior unmapped
        // column (e.g., an excluded IDENTITY column) would claim the stream is sorted by trailing columns alone.
        var resolved = new List<(string ColumnName, SortOrder Order)>(hints.Count);
        for (var i = 0; i < hints.Count; i++)
        {
            var (col, ord) = hints[i];
            if (col.Length == 0 || col.Length > 128 || HasControlChar(col)) break;
            if (!exact.TryGetValue(col, out var mapped))
            {
                var candidates = folded[col];
                if (candidates.Count() != 1) break;
                mapped = candidates.Single();
            }
            if (seen.Add(mapped)) resolved.Add((mapped, ord));
        }
        return resolved;
    }

    private static bool HasControlChar(string s)
    {
        for (var i = 0; i < s.Length; i++)
        {
            if (char.IsControl(s[i])) return true;
        }
        return false;
    }

    private static string UnbracketColumnName(string name)
    {
        var s = name.Trim();
        if (s.Length >= 2 && s[0] == '[' && s[^1] == ']')
        {
            return s[1..^1].Replace("]]", "]", StringComparison.Ordinal);
        }
        if (s.Length >= 2 && s[0] == '"' && s[^1] == '"')
        {
            return s[1..^1].Replace("\"\"", "\"", StringComparison.Ordinal);
        }
        return s;
    }

    private static List<string> SplitTopLevelCommaTokens(string text)
    {
        var result = new List<string>();
        var depth = 0;
        var inBrackets = false;
        var inQuotes = false;
        var start = 0;

        for (var i = 0; i < text.Length; i++)
        {
            var ch = text[i];
            if (inBrackets)
            {
                if (ch == ']')
                {
                    if (i + 1 < text.Length && text[i + 1] == ']') { i++; continue; }
                    inBrackets = false;
                }
                continue;
            }
            if (inQuotes)
            {
                if (ch == '"')
                {
                    if (i + 1 < text.Length && text[i + 1] == '"') { i++; continue; }
                    inQuotes = false;
                }
                continue;
            }

            switch (ch)
            {
                case '[': inBrackets = true; break;
                case '"': inQuotes = true; break;
                case '(': depth++; break;
                case ')': if (depth > 0) depth--; break;
                case ',' when depth == 0:
                    result.Add(text[start..i]);
                    start = i + 1;
                    break;
            }
        }

        // If an earlier token had an unclosed bracket/quote/paren, fall back to splitting the trailing remainder on commas
        // so valid flags like TABLOCK or CHECK_CONSTRAINTS after a malformed token are never silently dropped.
        if (inBrackets || inQuotes || depth > 0)
        {
            var tail = text[start..];
            foreach (var part in tail.Split(',', StringSplitOptions.RemoveEmptyEntries))
            {
                result.Add(part);
            }
            return result;
        }

        if (start <= text.Length)
        {
            result.Add(text[start..]);
        }
        return result;
    }

    private static bool TryExtractOrderClause(string token, out string inner)
    {
        inner = string.Empty;
        if (!token.StartsWith("ORDER", StringComparison.OrdinalIgnoreCase)) return false;
        var pos = 5;
        while (pos < token.Length && char.IsWhiteSpace(token[pos])) pos++;
        if (pos >= token.Length || token[pos] != '(') return false;

        // Walk to matching closing ')' respecting bracketed/quoted identifiers; reject trailing junk or unmatched parens.
        var depth = 0;
        var inBrackets = false;
        var inQuotes = false;
        var closePos = -1;
        for (var i = pos; i < token.Length; i++)
        {
            var ch = token[i];
            if (inBrackets)
            {
                if (ch == ']')
                {
                    if (i + 1 < token.Length && token[i + 1] == ']') { i++; continue; }
                    inBrackets = false;
                }
                continue;
            }
            if (inQuotes)
            {
                if (ch == '"')
                {
                    if (i + 1 < token.Length && token[i + 1] == '"') { i++; continue; }
                    inQuotes = false;
                }
                continue;
            }
            if (ch == '[') inBrackets = true;
            else if (ch == '"') inQuotes = true;
            else if (ch == '(') depth++;
            else if (ch == ')')
            {
                depth--;
                if (depth == 0) { closePos = i; break; }
            }
        }

        if (closePos < 0 || closePos != token.Length - 1) return false;
        inner = token[(pos + 1)..closePos];
        return true;
    }

    private static bool TryParseOrderHintEntry(string rawEntry, out string columnName, out SortOrder sortOrder)
    {
        columnName = string.Empty;
        sortOrder = SortOrder.Ascending;

        var s = rawEntry.AsSpan().Trim();
        if (s.IsEmpty) return false;

        int pos;
        if (s[0] == '[')
        {
            var sb = new System.Text.StringBuilder(s.Length);
            pos = 1;
            var closed = false;
            while (pos < s.Length)
            {
                if (s[pos] == ']')
                {
                    if (pos + 1 < s.Length && s[pos + 1] == ']') { sb.Append(']'); pos += 2; continue; }
                    pos++;
                    closed = true;
                    break;
                }
                sb.Append(s[pos++]);
            }
            if (!closed || sb.Length == 0) return false;
            columnName = sb.ToString();
        }
        else if (s[0] == '"')
        {
            var sb = new System.Text.StringBuilder(s.Length);
            pos = 1;
            var closed = false;
            while (pos < s.Length)
            {
                if (s[pos] == '"')
                {
                    if (pos + 1 < s.Length && s[pos + 1] == '"') { sb.Append('"'); pos += 2; continue; }
                    pos++;
                    closed = true;
                    break;
                }
                sb.Append(s[pos++]);
            }
            if (!closed || sb.Length == 0) return false;
            columnName = sb.ToString();
        }
        else
        {
            pos = 0;
            while (pos < s.Length && !char.IsWhiteSpace(s[pos])) pos++;
            if (pos == 0) return false;
            columnName = s[..pos].ToString();
        }

        var rest = s[pos..].Trim();
        if (rest.IsEmpty || rest.Equals("ASC", StringComparison.OrdinalIgnoreCase))
        {
            sortOrder = SortOrder.Ascending;
            return true;
        }
        if (rest.Equals("DESC", StringComparison.OrdinalIgnoreCase))
        {
            sortOrder = SortOrder.Descending;
            return true;
        }

        return false;
    }

    // Read metadata in mapping order, including renamed columns and destinations with no cached external types.
    // The schema-only command uses the same session as bulk copy (including local temporary tables).
    internal static async Task<OleDbDestinationColumn[]> ReadTargetColumnsAsync(
        SqlConnection connection, ResolvedBulkCopyConfig config, CancellationToken token)
    {
        if (config.ColumnMappings.Count == 0) return [];
        var columns = config.ColumnMappings.Select(mapping => SqlIdentifierQuoter.QuoteSingle(mapping.DestinationColumn));
        await using var command = connection.CreateCommand();
        command.CommandTimeout = config.BulkCopyTimeout >= 0 ? config.BulkCopyTimeout : 30;
        command.CommandText = $"SELECT TOP (0) {string.Join(", ", columns)} FROM {SqlIdentifierQuoter.QuoteMultipartTable(config.DestinationTableName)};";
        await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SchemaOnly, token).ConfigureAwait(false);
        var metadata = reader.GetSchemaTable();
        if (metadata is null || metadata.Rows.Count != config.ColumnMappings.Count)
            throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed,
                "Could not read the mapped OLE DB destination column types. Refresh the destination metadata.");
        return metadata.Rows.Cast<DataRow>().Select(OleDbDestinationColumn.FromSchema).ToArray();
    }

    internal static List<(string SourceColumn, string DestinationColumn, int InputOrdinal)> BuildExplicitColumnMappings(
        DtsxComponentInput? inputDef,
        PipelineSchema inputSchema)
    {
        var mappings = new List<(string SourceColumn, string DestinationColumn, int InputOrdinal)>();

        if (inputDef is not null && inputDef.InputColumns.Count > 0)
        {
            var extById = new ExternalColumnIndex(inputDef.ExternalMetadataColumns);

            foreach (var ic in inputDef.InputColumns)
            {
                // Check even stale inputs before the fallback that maps every source column by name.
                DtsxPipelineColumn? target = null;
                if (!string.IsNullOrWhiteSpace(ic.ExternalMetadataColumnId))
                {
                    target = extById.Resolve(ic.ExternalMetadataColumnId, out var ambiguous);
                    if (ambiguous)
                        throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed,
                            $"OLE DB Destination has an ambiguous column mapping for '{ic.CachedName ?? ic.Name}'. Check Column Mappings before running again.");
                }

                if (!inputSchema.TryResolveOrdinal(ic.LineageId, ic.CachedName ?? ic.Name, out var inOrd))
                {
                    continue;
                }

                var srcCol = inputSchema[inOrd].Name;
                var destCol = target?.Name ?? (!string.IsNullOrWhiteSpace(ic.Name) ? ic.Name : srcCol);

                if (!string.IsNullOrWhiteSpace(destCol))
                {
                    mappings.Add((srcCol, destCol, inOrd));
                }
            }
        }

        if (mappings.Count == 0)
        {
            for (var i = 0; i < inputSchema.Count; i++)
            {
                mappings.Add((inputSchema[i].Name, inputSchema[i].Name, i));
            }
        }

        return mappings;
    }

    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        if (input is null) return 0;

        var errorOut = context.GetErrorOutput();
        var config = BuildBulkCopyConfig(context, input.Schema);
        var useRowLevelErrorHandling = (config.ErrorDisposition == PipelineErrorDisposition.RedirectRow && errorOut is not null)
            || config.ErrorDisposition == PipelineErrorDisposition.IgnoreFailure;
        var useBulkCopy = config.IsFastLoad && !useRowLevelErrorHandling;

        var resolvedConn = context.ResolveComponentConnection("OleDbConnection");
        var bulkOverride = context.TaskContext.RuntimeState.Options.SqlBulkCopyOverride;

        if (useBulkCopy && bulkOverride is not null)
        {
            long totalOverrideRows = 0;
            var namedMappings = config.ColumnMappings.Select(m => (m.SourceColumn, m.DestinationColumn)).ToList();
            await foreach (var batch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                if (batch.RowCount == 0) continue;
                var req = new SqlBulkCopyRequest(
                    resolvedConn,
                    config.DestinationTableName,
                    config.Options,
                    config.BatchSize,
                    config.BulkCopyTimeout,
                    namedMappings,
                    batch,
                    config.ColumnOrderHints);
                totalOverrideRows += await bulkOverride(req, cancellationToken).ConfigureAwait(false);
            }
            return totalOverrideRows;
        }

        var (conn, isRetained, _) = await context.OpenDbConnectionAsync("OleDbConnection", cancellationToken).ConfigureAwait(false);
        try
        {
            long totalRows = 0;
            var errSchema = errorOut?.Schema ?? input.Schema.WithErrorOutputColumns();
            var errColMap = errorOut is not null ? PipelineBatch.BuildColumnMap(input.Schema, errSchema) : null;
            PipelineBatch? errorBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(context.ComputeBatchCapacity(errSchema), 2_048)) : null;

            var targets = conn is SqlConnection connection
                ? await ReadTargetColumnsAsync(connection, config, cancellationToken).ConfigureAwait(false)
                : null;
            if (useBulkCopy && conn is SqlConnection sqlConn)
            {
                // P1-54 + P3: Stream ALL pipeline batches through ONE SqlBulkCopy.WriteToServerAsync
                // with EnableStreaming=true and cached completed-task in-batch reads (preserving thread-safe
                // TDS ATTENTION cancellation and atomicity).
                await using var streamingReader = new StreamingPipelineDataReader(input.Reader, input.Schema, config.ColumnMappings, cancellationToken, targets);
                var bulkTimeout = config.BulkCopyTimeout >= 0 ? config.BulkCopyTimeout : 30;
                if (config.BatchSize <= 0)
                {
                    await using var tx = (SqlTransaction)await sqlConn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
                    var atomicOpts = config.Options & ~SqlBulkCopyOptions.UseInternalTransaction;
                    using var bulkCopy = new SqlBulkCopy(sqlConn, atomicOpts, tx)
                    {
                        DestinationTableName = config.DestinationTableName,
                        BatchSize = 0,
                        BulkCopyTimeout = bulkTimeout,
                        EnableStreaming = true,
                    };
                    for (var i = 0; i < config.ColumnMappings.Count; i++)
                    {
                        bulkCopy.ColumnMappings.Add(i, config.ColumnMappings[i].DestinationColumn);
                    }
                    if (config.ColumnOrderHints is { Count: > 0 })
                    {
                        foreach (var (colName, sortOrder) in config.ColumnOrderHints)
                        {
                            bulkCopy.ColumnOrderHints.Add(colName, sortOrder);
                        }
                    }

                    await WriteBulkCopyAsync(bulkCopy, streamingReader, cancellationToken).ConfigureAwait(false);
                    await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
                }
                else
                {
                    var batchedOpts = config.Options | SqlBulkCopyOptions.UseInternalTransaction;
                    using var bulkCopy = new SqlBulkCopy(sqlConn, batchedOpts, externalTransaction: null)
                    {
                        DestinationTableName = config.DestinationTableName,
                        BatchSize = config.BatchSize,
                        BulkCopyTimeout = bulkTimeout,
                        EnableStreaming = true,
                    };
                    for (var i = 0; i < config.ColumnMappings.Count; i++)
                    {
                        bulkCopy.ColumnMappings.Add(i, config.ColumnMappings[i].DestinationColumn);
                    }
                    if (config.ColumnOrderHints is { Count: > 0 })
                    {
                        foreach (var (colName, sortOrder) in config.ColumnOrderHints)
                        {
                            bulkCopy.ColumnOrderHints.Add(colName, sortOrder);
                        }
                    }

                    await WriteBulkCopyAsync(bulkCopy, streamingReader, cancellationToken).ConfigureAwait(false);
                }
                totalRows = streamingReader.TotalRowsRead;
            }
            else
            {
                await foreach (var batch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (batch.RowCount == 0) continue;

                    var (inserted, nextErrBatch) = await InsertBatchParameterizedAsync(
                        conn,
                        config.DestinationTableName,
                        config.ColumnMappings,
                        batch,
                        config.ErrorDisposition,
                        errorOut,
                        errorBatch,
                        errColMap,
                        context.Component.Name,
                        usePositionalQuestionMark: false,
                        commandTimeout: config.BulkCopyTimeout,
                        cancellationToken, targets).ConfigureAwait(false);
                    totalRows += inserted;
                    errorBatch = nextErrBatch;
                }
            }

            if (errorOut is not null && errorBatch is not null && errorBatch.RowCount > 0)
            {
                errorBatch.EndOfRowset = true;
                await errorOut.WriteBatchAsync(errorBatch, cancellationToken).ConfigureAwait(false);
            }

            return totalRows;
        }
        finally
        {
            if (!isRetained)
            {
                await conn.DisposeAsync().ConfigureAwait(false);
            }
        }
    }

    /// <summary>
    /// Executes <see cref="SqlBulkCopy.WriteToServerAsync(DbDataReader, CancellationToken)"/> with thread-safe
    /// TDS ATTENTION cancellation and zero cross-thread <see cref="SqlConnection"/> races; in-batch rows stay
    /// synchronous via <see cref="StreamingPipelineDataReader"/>'s cached completed <see cref="Task{TResult}"/>.
    /// </summary>
    internal static async Task WriteBulkCopyAsync(
        SqlBulkCopy bulkCopy,
        StreamingPipelineDataReader streamingReader,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            await bulkCopy.WriteToServerAsync(streamingReader, cancellationToken).ConfigureAwait(false);
        }
        catch when (cancellationToken.IsCancellationRequested)
        {
            throw new OperationCanceledException(cancellationToken);
        }
        cancellationToken.ThrowIfCancellationRequested();
    }

    internal static async Task<(long Inserted, PipelineBatch? ErrorBatch)> InsertBatchParameterizedAsync(
        DbConnection conn,
        string destinationTableName,
        IReadOnlyList<(string SourceColumn, string DestinationColumn, int InputOrdinal)> mappings,
        PipelineBatch batch,
        PipelineErrorDisposition errorDisposition,
        PipelineChannel? errorOut,
        PipelineBatch? errorBatch,
        int[]? errColMap,
        string componentName,
        bool usePositionalQuestionMark,
        int commandTimeout,
        CancellationToken cancellationToken,
        OleDbDestinationColumn[]? targets = null)
    {
        var quotedTable = SqlIdentifierQuoter.QuoteMultipartTable(destinationTableName, useDoubleQuotes: usePositionalQuestionMark);
        var colList = string.Join(", ", mappings.Select(m => targets is not null
            ? SqlIdentifierQuoter.QuoteSingle(m.DestinationColumn)
            : SqlIdentifierQuoter.QuoteColumn(m.DestinationColumn, useDoubleQuotes: usePositionalQuestionMark)));

        // M-10: When row-level error redirect/ignore is off, batch rows inside a single transaction and use
        // multi-row VALUES chunks (staying under SQL Server's 2,100 parameter / 1,000 row-constructor limits)
        // to avoid row-by-row round-trip & autocommit overhead.
        var useRowLevelErrorHandling = (errorDisposition == PipelineErrorDisposition.RedirectRow && errorOut is not null)
            || errorDisposition == PipelineErrorDisposition.IgnoreFailure;
        if (!useRowLevelErrorHandling && mappings.Count > 0 && batch.RowCount > 0)
        {
            DbTransaction? tx = null;
            try
            {
                if (conn.State == ConnectionState.Open)
                {
                    try { tx = await conn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false); }
                    catch (NotSupportedException) { tx = null; }
                    catch (InvalidOperationException) { tx = null; }
                }

                long batchInserted = 0;
                if (!usePositionalQuestionMark)
                {
                    var maxRowsPerCmd = Math.Clamp(2_000 / mappings.Count, 1, 500);
                    var offset = 0;
                    while (offset < batch.RowCount)
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        var chunkRows = Math.Min(maxRowsPerCmd, batch.RowCount - offset);
                        await using var chunkCmd = conn.CreateCommand();
                        if (tx is not null) chunkCmd.Transaction = tx;
                        if (commandTimeout >= 0) chunkCmd.CommandTimeout = commandTimeout;

                        var sb = new System.Text.StringBuilder(128 + chunkRows * mappings.Count * 8);
                        sb.Append("INSERT INTO ").Append(quotedTable).Append(" (").Append(colList).Append(") VALUES ");
                        var pIdx = 0;
                        for (var r = 0; r < chunkRows; r++)
                        {
                            if (r > 0) sb.Append(", ");
                            sb.Append('(');
                            var row = offset + r;
                            for (var c = 0; c < mappings.Count; c++)
                            {
                                if (c > 0) sb.Append(", ");
                                var pName = $"@p{pIdx++}";
                                sb.Append(pName);

                                var p = chunkCmd.CreateParameter();
                                p.ParameterName = pName;
                                var ord = mappings[c].InputOrdinal;
                                if (targets is not null && ord >= 0 && ord < batch.Columns.Length)
                                {
                                    targets[c].Bind((SqlParameter)p, batch.Schema[ord].DataType, batch.Columns[ord].GetValueAsObject(row));
                                    chunkCmd.Parameters.Add(p);
                                    continue;
                                }
                                if (ord >= 0 && ord < batch.Schema.Count)
                                {
                                    ConfigureParameterType(p, batch.Schema[ord].DataType);
                                }
                                if (ord < 0 || ord >= batch.Columns.Length || batch.Columns[ord].IsNull(row))
                                {
                                    p.Value = DBNull.Value;
                                }
                                else
                                {
                                    BindParameterValue(p, batch.Columns[ord].GetValueAsObject(row));
                                }
                                chunkCmd.Parameters.Add(p);
                            }
                            sb.Append(')');
                        }

                        chunkCmd.CommandText = sb.ToString();
                        await chunkCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
                        batchInserted += chunkRows;
                        offset += chunkRows;
                    }
                }
                else
                {
                    var positionalPlaceholders = string.Join(", ", mappings.Select(_ => "?"));
                    await using var odbcCmd = conn.CreateCommand();
                    if (tx is not null) odbcCmd.Transaction = tx;
                    odbcCmd.CommandText = $"INSERT INTO {quotedTable} ({colList}) VALUES ({positionalPlaceholders})";
                    if (commandTimeout >= 0) odbcCmd.CommandTimeout = commandTimeout;

                    var odbcParams = new DbParameter[mappings.Count];
                    for (var i = 0; i < mappings.Count; i++)
                    {
                        var p = odbcCmd.CreateParameter();
                        p.ParameterName = $"p{i}";
                        var ord = mappings[i].InputOrdinal;
                        if (ord >= 0 && ord < batch.Schema.Count)
                        {
                            ConfigureParameterType(p, batch.Schema[ord].DataType);
                        }
                        odbcCmd.Parameters.Add(p);
                        odbcParams[i] = p;
                    }

                    for (var r = 0; r < batch.RowCount; r++)
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        for (var i = 0; i < mappings.Count; i++)
                        {
                            var ord = mappings[i].InputOrdinal;
                            if (ord < 0 || ord >= batch.Columns.Length || batch.Columns[ord].IsNull(r))
                            {
                                odbcParams[i].Value = DBNull.Value;
                            }
                            else
                            {
                                BindParameterValue(odbcParams[i], batch.Columns[ord].GetValueAsObject(r));
                            }
                        }
                        await odbcCmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
                        batchInserted++;
                    }
                }

                if (tx is not null)
                {
                    await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
                }
                return (batchInserted, errorBatch);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                if (tx is not null)
                {
                    try { await tx.RollbackAsync(CancellationToken.None).ConfigureAwait(false); } catch { }
                }
                ErrorDispositionEngine.Evaluate(
                    errorDisposition,
                    isTruncation: false,
                    ErrorDispositionEngine.DestinationInsertErrorCode,
                    errorColumnLineageId: 0,
                    componentName,
                    ex.Message,
                    hasErrorOutput: errorOut is not null);
                return (0, errorBatch);
            }
            finally
            {
                if (tx is not null)
                {
                    await tx.DisposeAsync().ConfigureAwait(false);
                }
            }
        }

        var paramPlaceholders = usePositionalQuestionMark
            ? string.Join(", ", mappings.Select(_ => "?"))
            : string.Join(", ", mappings.Select((_, idx) => $"@p{idx}"));
        var sql = $"INSERT INTO {quotedTable} ({colList}) VALUES ({paramPlaceholders})";

        long inserted = 0;
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        // P1-54: Honor CommandTimeout == 0 (infinite timeout in SSIS / ADO.NET).
        if (commandTimeout >= 0) cmd.CommandTimeout = commandTimeout;

        var parameters = new DbParameter[mappings.Count];
        for (var i = 0; i < mappings.Count; i++)
        {
            var p = cmd.CreateParameter();
            p.ParameterName = usePositionalQuestionMark ? $"p{i}" : $"@p{i}";
            var ord = mappings[i].InputOrdinal;
            if (ord >= 0 && ord < batch.Schema.Count)
            {
                ConfigureParameterType(p, batch.Schema[ord].DataType);
            }
            cmd.Parameters.Add(p);
            parameters[i] = p;
        }

        for (var r = 0; r < batch.RowCount; r++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                for (var i = 0; i < mappings.Count; i++)
                {
                    var ord = mappings[i].InputOrdinal;
                    if (targets is not null && ord >= 0 && ord < batch.Columns.Length)
                    {
                        targets[i].Bind((SqlParameter)parameters[i], batch.Schema[ord].DataType, batch.Columns[ord].GetValueAsObject(r));
                    }
                    else if (ord < 0 || ord >= batch.Columns.Length || batch.Columns[ord].IsNull(r))
                    {
                        parameters[i].Value = DBNull.Value;
                    }
                    else
                    {
                        BindParameterValue(parameters[i], batch.Columns[ord].GetValueAsObject(r));
                    }
                }
                await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
                inserted++;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                var decision = ErrorDispositionEngine.Evaluate(
                    errorDisposition,
                    isTruncation: false,
                    ErrorDispositionEngine.DestinationInsertErrorCode,
                    errorColumnLineageId: 0,
                    componentName,
                    ex.Message,
                    hasErrorOutput: errorOut is not null);

                if (decision.Action == ErrorRowAction.RedirectToError && errorOut is not null && errorBatch is not null && errColMap is not null)
                {
                    ErrorDispositionEngine.AppendErrorRow(errorBatch, batch, r, errColMap, decision.ErrorCode, decision.ErrorColumn);
                    if (errorBatch.IsFull)
                    {
                        await errorOut.WriteBatchAsync(errorBatch, cancellationToken).ConfigureAwait(false);
                        errorBatch = new PipelineBatch(errorBatch.Schema, errorBatch.Capacity);
                    }
                }
            }
        }

        return (inserted, errorBatch);
    }

    internal static void ConfigureParameterType(DbParameter p, Core.Expressions.SsisDataType dataType)
    {
        if (p is SqlParameter sqlParam && dataType.IsDecimalLike)
        {
            sqlParam.SqlDbType = SqlDbType.Decimal;
            sqlParam.Precision = (byte)Math.Clamp(
                dataType.Kind == Core.Expressions.SsisDataTypeKind.Cy ? 19
                : dataType.Kind == Core.Expressions.SsisDataTypeKind.Decimal ? 29
                : (dataType.Precision ?? 38),
                1,
                38);
            sqlParam.Scale = (byte)Math.Clamp(
                dataType.Kind == Core.Expressions.SsisDataTypeKind.Cy ? 4 : (dataType.Scale ?? 0),
                0,
                sqlParam.Precision);
            return;
        }
        p.DbType = PipelineTypeConverter.ToDbType(dataType);
    }

    internal static void BindParameterValue(DbParameter p, object? val)
    {
        if (val is null || val == DBNull.Value)
        {
            p.Value = DBNull.Value;
            return;
        }
        if (val is SqlDecimal sd)
        {
            if (p is SqlParameter sqlParam)
            {
                sqlParam.SqlDbType = SqlDbType.Decimal;
                sqlParam.Precision = sd.Precision;
                sqlParam.Scale = sd.Scale;
                sqlParam.Value = sd;
                return;
            }
            try { p.Value = (decimal)sd; } catch (OverflowException) { p.Value = sd; }
            return;
        }
        p.Value = val;
    }
}
