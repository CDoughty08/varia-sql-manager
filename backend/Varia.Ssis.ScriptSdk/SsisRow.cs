namespace Varia.Ssis.ScriptSdk;

/// <summary>
/// Represents a single row inside a batched SSIS Data Flow buffer, supporting indexed/named column access,
/// NULL tracking, in-place mutation, and <see cref="DirectRow(int)"/> / error-output routing.
/// </summary>
public class SsisRow
{
    private IReadOnlyList<SsisColumnSchema> _schema = [];
    private Dictionary<string, int> _nameMap = new(StringComparer.OrdinalIgnoreCase);
    private object?[] _values = [];
    private bool[] _nulls = [];

    /// <summary>Creates an unbound row instance (bound by <see cref="Bind"/> when attached to a schema).</summary>
    public SsisRow()
    {
    }

    /// <summary>Creates a row bound to <paramref name="schema"/> with all columns initialized to NULL.</summary>
    public SsisRow(IReadOnlyList<SsisColumnSchema> schema)
    {
        Bind(schema, BuildNameMap(schema));
    }

    /// <summary>Column schema describing this row.</summary>
    public IReadOnlyList<SsisColumnSchema> Schema => _schema;

    /// <summary>Number of columns in this row.</summary>
    public int ColumnCount => _schema.Count;

    /// <summary>
    /// Target output identifier set by <see cref="DirectRow(int)"/> (0 = default primary output, &gt;0 = directed output, &lt;0 = error output).
    /// </summary>
    public int DirectedOutputId { get; private set; }

    /// <summary>Error code attached via <see cref="DirectRowToError(int, int, int)"/>.</summary>
    public int ErrorCode { get; private set; }

    /// <summary>Error column LineageID/ordinal attached via <see cref="DirectRowToError(int, int, int)"/>.</summary>
    public int ErrorColumn { get; private set; }

    /// <summary>Binds this row instance to a shared schema and column-name lookup table.</summary>
    public void Bind(IReadOnlyList<SsisColumnSchema> schema, Dictionary<string, int>? nameMap = null)
    {
        ArgumentNullException.ThrowIfNull(schema);
        _schema = schema;
        _nameMap = nameMap ?? BuildNameMap(schema);
        _values = new object?[schema.Count];
        _nulls = new bool[schema.Count];
        Array.Fill(_nulls, true);
        DirectedOutputId = 0;
        ErrorCode = 0;
        ErrorColumn = 0;
    }

    internal static Dictionary<string, int> BuildNameMap(IReadOnlyList<SsisColumnSchema> schema)
    {
        var map = new Dictionary<string, int>(schema.Count, StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < schema.Count; i++)
        {
            map[schema[i].Name] = i;
        }
        return map;
    }

    /// <summary>Gets or sets a column value by zero-based ordinal (<see langword="null"/> sets the column to SQL NULL).</summary>
    public object? this[int index]
    {
        get
        {
            ValidateIndex(index);
            return _nulls[index] ? null : _values[index];
        }
        set
        {
            ValidateIndex(index);
            if (value is null || value is DBNull)
            {
                _nulls[index] = true;
                _values[index] = null;
            }
            else
            {
                _nulls[index] = false;
                _values[index] = value;
            }
        }
    }

    /// <summary>Gets or sets a column value by logical column name (case-insensitive).</summary>
    public object? this[string columnName]
    {
        get => this[GetOrdinal(columnName)];
        set => this[GetOrdinal(columnName)] = value;
    }

    /// <summary>Resolves a column's zero-based ordinal from its logical name.</summary>
    public int GetOrdinal(string columnName)
    {
        ArgumentException.ThrowIfNullOrEmpty(columnName);
        if (_nameMap.TryGetValue(columnName, out var index))
        {
            return index;
        }
        throw new KeyNotFoundException($"Column '{columnName}' does not exist in this SSIS row schema.");
    }

    /// <summary>Returns <see langword="true"/> when the column at <paramref name="index"/> is SQL NULL.</summary>
    public bool IsNull(int index)
    {
        ValidateIndex(index);
        return _nulls[index];
    }

    /// <summary>Returns <see langword="true"/> when the named column is SQL NULL.</summary>
    public bool IsNull(string columnName) => IsNull(GetOrdinal(columnName));

    /// <summary>Marks the column at <paramref name="index"/> as SQL NULL.</summary>
    public void SetNull(int index)
    {
        ValidateIndex(index);
        _nulls[index] = true;
        _values[index] = null;
    }

    /// <summary>Marks the named column as SQL NULL.</summary>
    public void SetNull(string columnName) => SetNull(GetOrdinal(columnName));

    /// <summary>Reads a strongly-typed column value by ordinal, returning <c>default</c> when NULL.</summary>
    public T? GetValue<T>(int index)
    {
        var raw = this[index];
        return raw is null ? default : (T)raw;
    }

    /// <summary>Reads a strongly-typed column value by name, returning <c>default</c> when NULL.</summary>
    public T? GetValue<T>(string columnName) => GetValue<T>(GetOrdinal(columnName));

    /// <summary>Reads a non-null <see cref="int"/> column value.</summary>
    public int GetInt32(string columnName) => Convert.ToInt32(this[columnName]);

    /// <summary>Reads a non-null <see cref="long"/> column value.</summary>
    public long GetInt64(string columnName) => Convert.ToInt64(this[columnName]);

    /// <summary>Reads a non-null <see cref="decimal"/> column value.</summary>
    public decimal GetDecimal(string columnName) => Convert.ToDecimal(this[columnName]);

    /// <summary>Reads a <see cref="string"/> column value (or <see langword="null"/> if SQL NULL).</summary>
    public string? GetString(string columnName) => this[columnName] as string;

    /// <summary>Reads a <see cref="bool"/> column value.</summary>
    public bool GetBoolean(string columnName) => Convert.ToBoolean(this[columnName]);

    /// <summary>Reads a <see cref="DateTime"/> column value.</summary>
    public DateTime GetDateTime(string columnName) => (DateTime)this[columnName]!;

    /// <summary>Reads a <see cref="DateTimeOffset"/> column value.</summary>
    public DateTimeOffset GetDateTimeOffset(string columnName) => (DateTimeOffset)this[columnName]!;

    /// <summary>Reads a <see cref="Guid"/> column value.</summary>
    public Guid GetGuid(string columnName) => (Guid)this[columnName]!;

    /// <summary>Reads a <c>byte[]</c> column value (or <see langword="null"/> if SQL NULL).</summary>
    public byte[]? GetBytes(string columnName) => this[columnName] as byte[];

    /// <summary>
    /// Directs this synchronous row to a specific SSIS output ID (e.g. a synchronous conditional branch or error output).
    /// </summary>
    public void DirectRow(int outputId)
    {
        DirectedOutputId = outputId;
    }

    /// <summary>
    /// Directs this row to an SSIS error output with the given <paramref name="errorCode"/> and <paramref name="errorColumn"/>.
    /// </summary>
    public void DirectRowToError(int errorCode, int errorColumn = 0, int errorOutputId = -1)
    {
        DirectedOutputId = errorOutputId == 0 ? -1 : errorOutputId;
        ErrorCode = errorCode;
        ErrorColumn = errorColumn;
    }

    internal void SetRoutingRaw(int directedOutputId, int errorCode, int errorColumn)
    {
        DirectedOutputId = directedOutputId;
        ErrorCode = errorCode;
        ErrorColumn = errorColumn;
    }

    private void ValidateIndex(int index)
    {
        if ((uint)index >= (uint)_schema.Count)
        {
            throw new ArgumentOutOfRangeException(nameof(index), $"Column index {index} is out of range (count: {_schema.Count}).");
        }
    }
}

/// <summary>
/// Asynchronous / source output buffer used by <see cref="VariaSourceComponent{TRow}"/> and
/// asynchronous <see cref="VariaTransformComponent{TRow}"/> scripts to emit rows via <see cref="AddRow"/>.
/// </summary>
/// <typeparam name="TRow">Row type derived from <see cref="SsisRow"/>.</typeparam>
public sealed class VariaOutputBuffer<TRow> where TRow : SsisRow, new()
{
    private readonly IReadOnlyList<SsisColumnSchema> _schema;
    private readonly Dictionary<string, int> _nameMap;
    private readonly List<TRow> _rows = [];
    private readonly int _maxRowsPerBatch;
    private readonly Action<IReadOnlyList<TRow>>? _flushBatch;

    /// <summary>Creates an output buffer bound to <paramref name="schema"/>.</summary>
    /// <param name="schema">Output buffer column schema.</param>
    /// <param name="outputId">SSIS output identifier (0 for default output).</param>
    /// <param name="maxRowsPerBatch">Batch flush threshold (default 10,000 rows).</param>
    /// <param name="flushBatch">Optional streaming callback invoked whenever a batch reaches <paramref name="maxRowsPerBatch"/>.</param>
    public VariaOutputBuffer(
        IReadOnlyList<SsisColumnSchema> schema,
        int outputId = 0,
        int maxRowsPerBatch = SsisBatchCodec.DefaultBatchSize,
        Action<IReadOnlyList<TRow>>? flushBatch = null)
    {
        ArgumentNullException.ThrowIfNull(schema);
        _schema = schema;
        _nameMap = SsisRow.BuildNameMap(schema);
        OutputId = outputId;
        _maxRowsPerBatch = Math.Clamp(maxRowsPerBatch, 1, SsisBatchCodec.MaxRowsPerBatch);
        _flushBatch = flushBatch;
    }

    /// <summary>SSIS output identifier associated with this buffer.</summary>
    public int OutputId { get; }

    /// <summary>Column schema for emitted rows.</summary>
    public IReadOnlyList<SsisColumnSchema> Schema => _schema;

    /// <summary>Rows currently buffered (not yet flushed).</summary>
    public IReadOnlyList<TRow> Rows => _rows;

    /// <summary>Number of rows currently buffered.</summary>
    public int Count => _rows.Count;

    /// <summary>Total rows added across all flushes.</summary>
    public long TotalRowsAdded { get; private set; }

    /// <summary>Whether <see cref="SetEndOfRowset"/> has been called.</summary>
    public bool EndOfRowset { get; private set; }

    /// <summary>
    /// Allocates and appends a new row to this output buffer, returning the row for population.
    /// Automatically flushes when a streaming flush callback is attached and the 10,000-row batch boundary is reached.
    /// </summary>
    public TRow AddRow()
    {
        if (EndOfRowset)
        {
            throw new InvalidOperationException("Cannot call AddRow() after SetEndOfRowset() has been called.");
        }
        if (_flushBatch is not null && _rows.Count >= _maxRowsPerBatch)
        {
            Flush();
        }
        var row = new TRow();
        row.Bind(_schema, _nameMap);
        if (OutputId != 0)
        {
            row.DirectRow(OutputId);
        }
        _rows.Add(row);
        TotalRowsAdded++;
        return row;
    }

    /// <summary>Flushes any buffered rows to the attached streaming callback and clears the local buffer.</summary>
    public void Flush()
    {
        if (_rows.Count == 0 || _flushBatch is null) return;
        _flushBatch(_rows);
        _rows.Clear();
    }

    /// <summary>Marks the output buffer as complete and flushes any remaining buffered rows.</summary>
    public void SetEndOfRowset()
    {
        Flush();
        EndOfRowset = true;
    }
}

/// <summary>
/// A decoded batch of SSIS pipeline rows alongside its column schema and end-of-rowset marker.
/// </summary>
public sealed record SsisRowBatch(
    IReadOnlyList<SsisColumnSchema> Schema,
    IReadOnlyList<SsisRow> Rows,
    bool EndOfRowset = false);
