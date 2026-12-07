namespace Varia.Ssis.ScriptSdk;

/// <summary>
/// Execution outcome returned by a <see cref="VariaScriptTask"/>.
/// </summary>
public enum ScriptTaskResult : int
{
    /// <summary>Task completed successfully (maps to SSIS <c>DTSExecResult.Success</c>).</summary>
    Success = 0,
    /// <summary>Task failed (maps to SSIS <c>DTSExecResult.Failure</c>).</summary>
    Failure = 1,
}

/// <summary>
/// Scoped SSIS variable bag exposed to Tier B Script Tasks and Script Components.
/// </summary>
public interface ISsisVariableBag
{
    /// <summary>Gets or sets a variable value by name (enforcing read-only bindings on writes).</summary>
    object? this[string name] { get; set; }

    /// <summary>Returns <see langword="true"/> if the named variable is present in the bag.</summary>
    bool Contains(string name);

    /// <summary>Returns <see langword="true"/> if the named variable is read-only.</summary>
    bool IsReadOnly(string name);

    /// <summary>Reads a strongly-typed variable value.</summary>
    T? Get<T>(string name);

    /// <summary>Updates a read-write variable value.</summary>
    void Set(string name, object? value);

    /// <summary>Snapshot of all variable names and current values.</summary>
    IReadOnlyDictionary<string, object?> Values { get; }

    /// <summary>Snapshot of variables modified during execution (synchronized back to <c>Dts.Variables</c>).</summary>
    IReadOnlyDictionary<string, object?> ModifiedValues { get; }
}

/// <summary>
/// Default in-memory implementation of <see cref="ISsisVariableBag"/> with read-only enforcement and dirty tracking.
/// </summary>
public sealed class SsisVariableBag : ISsisVariableBag
{
    private readonly Dictionary<string, object?> _values = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> _readOnly = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, object?> _modified = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Creates an empty variable bag.</summary>
    public SsisVariableBag()
    {
    }

    /// <summary>Creates a variable bag seeded with initial values and read-only names.</summary>
    public SsisVariableBag(
        IEnumerable<KeyValuePair<string, object?>>? initialValues,
        IEnumerable<string>? readOnlyNames = null)
    {
        if (initialValues is not null)
        {
            foreach (var pair in initialValues)
            {
                _values[pair.Key] = pair.Value;
            }
        }
        if (readOnlyNames is not null)
        {
            foreach (var name in readOnlyNames)
            {
                _readOnly.Add(name);
            }
        }
    }

    /// <inheritdoc />
    public object? this[string name]
    {
        get
        {
            if (!_values.TryGetValue(name, out var value))
            {
                throw new KeyNotFoundException($"SSIS variable '{name}' is not bound to this script.");
            }
            return value;
        }
        set => Set(name, value);
    }

    /// <inheritdoc />
    public bool Contains(string name) => _values.ContainsKey(name);

    /// <inheritdoc />
    public bool IsReadOnly(string name) => _readOnly.Contains(name);

    /// <inheritdoc />
    public T? Get<T>(string name)
    {
        var raw = this[name];
        if (raw is null || raw == DBNull.Value)
        {
            return default;
        }
        if (raw is T direct)
        {
            return direct;
        }

        var targetType = Nullable.GetUnderlyingType(typeof(T)) ?? typeof(T);
        if (targetType == typeof(Guid))
        {
            var g = raw is Guid gv ? gv : Guid.Parse(raw.ToString()!);
            return (T)(object)g;
        }
        if (targetType.IsEnum)
        {
            var e = raw is string s
                ? Enum.Parse(targetType, s, ignoreCase: true)
                : Enum.ToObject(targetType, Convert.ChangeType(raw, Enum.GetUnderlyingType(targetType), System.Globalization.CultureInfo.InvariantCulture));
            return (T)e;
        }
        if (targetType == typeof(DateTimeOffset))
        {
            var dto = raw is DateTimeOffset dv ? dv
                : raw is DateTime dt ? new DateTimeOffset(dt)
                : DateTimeOffset.Parse(raw.ToString()!, System.Globalization.CultureInfo.InvariantCulture);
            return (T)(object)dto;
        }
        if (targetType == typeof(TimeSpan))
        {
            var ts = raw is TimeSpan tv ? tv : TimeSpan.Parse(raw.ToString()!, System.Globalization.CultureInfo.InvariantCulture);
            return (T)(object)ts;
        }
        return (T)Convert.ChangeType(raw, targetType, System.Globalization.CultureInfo.InvariantCulture);
    }

    /// <inheritdoc />
    public void Set(string name, object? value)
    {
        if (_readOnly.Contains(name))
        {
            throw new InvalidOperationException($"SSIS variable '{name}' is read-only and cannot be modified.");
        }
        _values[name] = value;
        _modified[name] = value;
    }

    /// <inheritdoc />
    public IReadOnlyDictionary<string, object?> Values => _values;

    /// <inheritdoc />
    public IReadOnlyDictionary<string, object?> ModifiedValues => _modified;
}

/// <summary>
/// Event record emitted by a Tier B script and forwarded back to SSIS <c>Dts.Events</c> / <c>ComponentMetaData</c>.
/// </summary>
/// <param name="Severity">Event severity: <c>information</c>, <c>warning</c>, or <c>error</c>.</param>
/// <param name="Code">Numeric SSIS event code.</param>
/// <param name="SubComponent">Sub-component or task source label.</param>
/// <param name="Description">Human-readable event message.</param>
public sealed record SsisEventRecord(
    string Severity,
    int Code,
    string SubComponent,
    string Description);

/// <summary>
/// Event sink exposed to Tier B scripts to report information, warning, and error events to the SSIS host.
/// </summary>
public interface ISsisEventSink
{
    /// <summary>Fires an informational event back to the SSIS runtime.</summary>
    void FireInformation(int informationCode, string subComponent, string description);

    /// <summary>Fires a warning event back to the SSIS runtime.</summary>
    void FireWarning(int warningCode, string subComponent, string description);

    /// <summary>Fires an error event back to the SSIS runtime.</summary>
    void FireError(int errorCode, string subComponent, string description);
}

/// <summary>
/// In-memory buffering implementation of <see cref="ISsisEventSink"/>.
/// </summary>
public sealed class BufferedSsisEventSink : ISsisEventSink
{
    private readonly List<SsisEventRecord> _events = [];

    /// <summary>Captured event records.</summary>
    public IReadOnlyList<SsisEventRecord> Events => _events;

    /// <summary>Returns all currently buffered events and clears the internal buffer so events are not re-emitted.</summary>
    public IReadOnlyList<SsisEventRecord> DrainEvents()
    {
        if (_events.Count == 0)
        {
            return Array.Empty<SsisEventRecord>();
        }
        var snapshot = _events.ToArray();
        _events.Clear();
        return snapshot;
    }

    /// <summary>Clears all buffered events.</summary>
    public void Clear() => _events.Clear();

    /// <inheritdoc />
    public void FireInformation(int informationCode, string subComponent, string description) =>
        _events.Add(new SsisEventRecord("information", informationCode, subComponent, description));

    /// <inheritdoc />
    public void FireWarning(int warningCode, string subComponent, string description) =>
        _events.Add(new SsisEventRecord("warning", warningCode, subComponent, description));

    /// <inheritdoc />
    public void FireError(int errorCode, string subComponent, string description) =>
        _events.Add(new SsisEventRecord("error", errorCode, subComponent, description));
}

/// <summary>
/// Connection metadata descriptor forwarded to a Tier B script.
/// </summary>
/// <param name="Name">Connection manager name.</param>
/// <param name="ConnectionString">Resolved connection string (never logged).</param>
/// <param name="CreationName">SSIS provider creation name (e.g. <c>OLEDB</c>, <c>ADO.NET</c>, <c>FLATFILE</c>).</param>
public sealed record SsisConnectionDescriptor(
    string Name,
    string ConnectionString,
    string CreationName = "");

/// <summary>
/// Execution context passed to <see cref="VariaScriptTask.Execute"/>.
/// </summary>
public sealed class SsisTaskContext
{
    /// <summary>Creates a new Script Task execution context.</summary>
    public SsisTaskContext(
        string taskName,
        ISsisVariableBag variables,
        ISsisEventSink events,
        IReadOnlyDictionary<string, SsisConnectionDescriptor>? connections = null,
        CancellationToken cancellationToken = default)
    {
        TaskName = taskName;
        Variables = variables;
        Events = events;
        Connections = connections ?? new Dictionary<string, SsisConnectionDescriptor>(StringComparer.OrdinalIgnoreCase);
        CancellationToken = cancellationToken;
    }

    /// <summary>Name of the executing SSIS Script Task.</summary>
    public string TaskName { get; }

    /// <summary>Bound SSIS ReadOnly and ReadWrite variables.</summary>
    public ISsisVariableBag Variables { get; }

    /// <summary>Event sink forwarding messages back to <c>Dts.Events</c>.</summary>
    public ISsisEventSink Events { get; }

    /// <summary>Bound connection managers available to the task.</summary>
    public IReadOnlyDictionary<string, SsisConnectionDescriptor> Connections { get; }

    /// <summary>Cancellation token signaled when the SSIS host cancels or shuts down.</summary>
    public CancellationToken CancellationToken { get; }
}

/// <summary>
/// Execution context passed to Tier B Data Flow Script Components (<see cref="VariaTransformComponent{TRow}"/>,
/// <see cref="VariaSourceComponent{TRow}"/>, and <see cref="VariaDestinationComponent{TRow}"/>).
/// </summary>
public sealed class SsisComponentContext
{
    /// <summary>Creates a new Script Component execution context.</summary>
    public SsisComponentContext(
        string componentName,
        ISsisVariableBag variables,
        ISsisEventSink events,
        IReadOnlyList<SsisColumnSchema> inputColumns,
        IReadOnlyList<SsisColumnSchema> outputColumns,
        IReadOnlyDictionary<string, SsisConnectionDescriptor>? connections = null,
        int batchSize = SsisBatchCodec.DefaultBatchSize,
        CancellationToken cancellationToken = default)
    {
        ComponentName = componentName;
        Variables = variables;
        Events = events;
        InputColumns = inputColumns;
        OutputColumns = outputColumns;
        Connections = connections ?? new Dictionary<string, SsisConnectionDescriptor>(StringComparer.OrdinalIgnoreCase);
        BatchSize = Math.Clamp(batchSize, 1, SsisBatchCodec.MaxRowsPerBatch);
        CancellationToken = cancellationToken;
    }

    /// <summary>Name of the executing SSIS Script Component.</summary>
    public string ComponentName { get; }

    /// <summary>Bound SSIS ReadOnly and ReadWrite variables.</summary>
    public ISsisVariableBag Variables { get; }

    /// <summary>Event sink forwarding messages back to <c>ComponentMetaData</c>.</summary>
    public ISsisEventSink Events { get; }

    /// <summary>Input buffer column schema.</summary>
    public IReadOnlyList<SsisColumnSchema> InputColumns { get; }

    /// <summary>Output buffer column schema.</summary>
    public IReadOnlyList<SsisColumnSchema> OutputColumns { get; }

    /// <summary>Bound connection managers available to the component.</summary>
    public IReadOnlyDictionary<string, SsisConnectionDescriptor> Connections { get; }

    /// <summary>Configured batch size (default 10,000 rows per IPC batch).</summary>
    public int BatchSize { get; }

    /// <summary>Cancellation token signaled when the SSIS host cancels or shuts down.</summary>
    public CancellationToken CancellationToken { get; }
}

/// <summary>
/// Base class for Tier B (modern .NET) SSIS Control Flow Script Tasks executed out-of-process over a secured Named Pipe.
/// </summary>
public abstract class VariaScriptTask
{
    /// <summary>Executes the Script Task synchronously.</summary>
    public abstract ScriptTaskResult Execute(SsisTaskContext context);

    /// <summary>
    /// Executes the Script Task asynchronously (defaults to invoking <see cref="Execute"/>).
    /// Override to use <c>async</c>/<c>await</c> directly inside Tier B Script Tasks.
    /// </summary>
    public virtual Task<ScriptTaskResult> ExecuteAsync(SsisTaskContext context) =>
        Task.FromResult(Execute(context));
}

/// <summary>
/// Base class for Tier B (modern .NET) SSIS Data Flow Transformation Script Components.
/// Supports both synchronous in-place row mutation (with <see cref="SsisRow.DirectRow(int)"/> error outputs)
/// and asynchronous row emission via <see cref="VariaOutputBuffer{TRow}.AddRow"/>.
/// </summary>
/// <typeparam name="TRow">Row type derived from <see cref="SsisRow"/>.</typeparam>
public abstract class VariaTransformComponent<TRow> where TRow : SsisRow, new()
{
    /// <summary>Called once before the first row batch arrives.</summary>
    public virtual void PreExecute(SsisComponentContext context)
    {
    }

    /// <summary>
    /// Processes a single input row. For synchronous transforms, mutate <paramref name="row"/> in place or call
    /// <see cref="SsisRow.DirectRow(int)"/> / <see cref="SsisRow.DirectRowToError(int, int, int)"/>.
    /// For asynchronous transforms, emit output rows using <paramref name="outputBuffer"/>.<c>AddRow()</c>.
    /// </summary>
    public virtual void ProcessInputRow(TRow row, VariaOutputBuffer<TRow>? outputBuffer)
    {
    }

    /// <summary>
    /// Processes a full 10,000-row batch (defaults to iterating <paramref name="rows"/> and invoking <see cref="ProcessInputRow"/>).
    /// Override for high-throughput vectorized or bulk-lookup batch processing.
    /// </summary>
    public virtual void ProcessBatch(IReadOnlyList<TRow> rows, VariaOutputBuffer<TRow>? outputBuffer, SsisComponentContext context)
    {
        for (var i = 0; i < rows.Count; i++)
        {
            context.CancellationToken.ThrowIfCancellationRequested();
            ProcessInputRow(rows[i], outputBuffer);
        }
    }

    /// <summary>Called once after the final row batch has been processed.</summary>
    public virtual void PostExecute(SsisComponentContext context)
    {
    }
}

/// <summary>
/// Base class for Tier B (modern .NET) SSIS Data Flow Source Script Components that generate rows into
/// <see cref="VariaOutputBuffer{TRow}"/> in 10,000-row IPC batches.
/// </summary>
/// <typeparam name="TRow">Row type derived from <see cref="SsisRow"/>.</typeparam>
public abstract class VariaSourceComponent<TRow> where TRow : SsisRow, new()
{
    /// <summary>Called once before <see cref="CreateNewOutputRows"/>.</summary>
    public virtual void PreExecute(SsisComponentContext context)
    {
    }

    /// <summary>Populates <paramref name="outputBuffer"/> by calling <see cref="VariaOutputBuffer{TRow}.AddRow"/>.</summary>
    public abstract void CreateNewOutputRows(VariaOutputBuffer<TRow> outputBuffer, SsisComponentContext context);

    /// <summary>Called once after all output rows have been emitted.</summary>
    public virtual void PostExecute(SsisComponentContext context)
    {
    }
}

/// <summary>
/// Base class for Tier B (modern .NET) SSIS Data Flow Destination Script Components that consume rows in 10,000-row batches.
/// </summary>
/// <typeparam name="TRow">Row type derived from <see cref="SsisRow"/>.</typeparam>
public abstract class VariaDestinationComponent<TRow> where TRow : SsisRow, new()
{
    /// <summary>Called once before the first input batch arrives.</summary>
    public virtual void PreExecute(SsisComponentContext context)
    {
    }

    /// <summary>Consumes a single input row.</summary>
    public abstract void ProcessInputRow(TRow row, SsisComponentContext context);

    /// <summary>
    /// Consumes a full 10,000-row batch (defaults to invoking <see cref="ProcessInputRow"/> per row).
    /// Override for bulk inserts or batched API writes.
    /// </summary>
    public virtual void ProcessBatch(IReadOnlyList<TRow> rows, SsisComponentContext context)
    {
        for (var i = 0; i < rows.Count; i++)
        {
            context.CancellationToken.ThrowIfCancellationRequested();
            ProcessInputRow(rows[i], context);
        }
    }

    /// <summary>Called once after all input rows have been consumed.</summary>
    public virtual void PostExecute(SsisComponentContext context)
    {
    }
}
