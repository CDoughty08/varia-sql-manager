using System.Collections;
using System.Xml;

namespace Microsoft.SqlServer.Dts.Runtime;

public enum DTSExecResult
{
    Success = 0,
    Failure = 1,
    Completion = 2,
    Canceled = 3,
}

public enum DTSProductLevel
{
    None = 0,
    Limited = 1,
    Standard = 2,
    Enterprise = 3,
    All = 4,
}

public enum DTSProtectionLevel
{
    DontSaveSensitive = 0,
    EncryptSensitiveWithUserKey = 1,
    EncryptSensitiveWithPassword = 2,
    EncryptAllWithPassword = 3,
    EncryptAllWithUserKey = 4,
    ServerStorage = 5,
}

public sealed class DtsRuntimeException : Exception
{
    public int ErrorCode { get; }

    public DtsRuntimeException()
    {
    }

    public DtsRuntimeException(string message)
        : base(message)
    {
    }

    public DtsRuntimeException(string message, int errorCode)
        : base(message)
    {
        ErrorCode = errorCode;
    }

    public DtsRuntimeException(string message, Exception? innerException)
        : base(message, innerException)
    {
    }
}

[AttributeUsage(AttributeTargets.Class, AllowMultiple = false, Inherited = false)]
public sealed class DtsTaskAttribute : Attribute
{
    public string DisplayName { get; set; } = string.Empty;
    public string Description { get; set; } = string.Empty;
    public string TaskType { get; set; } = string.Empty;
    public string UITypeName { get; set; } = string.Empty;
    public string IconResource { get; set; } = string.Empty;
    public DTSProductLevel RequiredProductLevel { get; set; } = DTSProductLevel.None;
    public string TaskContact { get; set; } = string.Empty;
}

public interface IDTSInfoEvents
{
    void FireError(string source, int errorCode, string? subComponent, string description, string? helpFile, int helpContext, string? idofInterfaceWithError);
    void FireWarning(int warningCode, string? subComponent, string description, string? helpFile, int helpContext);
    void FireInformation(int informationCode, string? subComponent, string description, string? helpFile, int helpContext, ref bool fireAgain);
    void FireProgress(string progressDescription, int percentComplete, int progressCountLow, int progressCountHigh, string? subComponent, ref bool fireAgain);
}

public interface IDTSComponentEvents : IDTSInfoEvents
{
    void FireCustomEvent(string eventName, string eventText, ref object[]? arguments, string? subComponent, ref bool fireAgain);
    bool FireQueryCancel();
}

public interface IDTSLogging
{
    bool Enabled { get; }
    void Log(string eventName, string computerName, string operatorName, string sourceName, string sourceGuid, string executionGuid, string messageText, DateTime startTime, DateTime endTime, int dataCode, ref byte[]? dataBytes);
}

public interface IDTSComponentPersist
{
    void LoadFromXML(XmlElement node, IDTSInfoEvents? infoEvents);
    void SaveToXML(XmlDocument doc, IDTSInfoEvents? infoEvents);
}

public sealed class Variable : Wrapper.IDTSVariable100
{
    private object? _value;
    private readonly Action<Variable>? _onChanged;

    public Variable(
        string name,
        string @namespace = "User",
        object? value = null,
        bool readOnly = false,
        string? description = null,
        Action<Variable>? onChanged = null)
    {
        Name = name ?? throw new ArgumentNullException(nameof(name));
        Namespace = string.IsNullOrWhiteSpace(@namespace) ? "User" : @namespace;
        _value = value;
        ReadOnly = readOnly;
        Description = description ?? string.Empty;
        _onChanged = onChanged;
    }

    public string Name { get; }
    public string Namespace { get; }
    public string QualifiedName => $"{Namespace}::{Name}";
    public bool ReadOnly { get; }
    public string Description { get; set; }
    public bool EvaluateAsExpression { get; set; }
    public string Expression { get; set; } = string.Empty;
    public bool RaiseChangedEvent { get; set; }

    public TypeCode DataType => _value is null ? TypeCode.Object : Type.GetTypeCode(_value.GetType());

    public object? Value
    {
        get => _value;
        set
        {
            if (ReadOnly)
            {
                throw new DtsRuntimeException($"Variable '{QualifiedName}' is read-only.");
            }
            _value = value;
            _onChanged?.Invoke(this);
        }
    }
}

public sealed class Variables : IEnumerable<Variable>, Wrapper.IDTSVariables100
{
    private readonly List<Variable> _items = [];
    private readonly Dictionary<string, Variable> _byQualified = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, Variable> _byShortName = new(StringComparer.OrdinalIgnoreCase);

    public Variables()
    {
    }

    public Variables(IEnumerable<Variable> variables)
    {
        ArgumentNullException.ThrowIfNull(variables);
        foreach (var v in variables)
        {
            Add(v);
        }
    }

    public int Count => _items.Count;

    public bool Locked { get; private set; }

    public void Add(Variable variable)
    {
        ArgumentNullException.ThrowIfNull(variable);
        if (_byQualified.ContainsKey(variable.QualifiedName))
        {
            var idx = _items.FindIndex(v => v.QualifiedName.Equals(variable.QualifiedName, StringComparison.OrdinalIgnoreCase));
            if (idx >= 0) _items[idx] = variable;
        }
        else
        {
            _items.Add(variable);
        }
        _byQualified[variable.QualifiedName] = variable;
        _byShortName[variable.Name] = variable;
    }

    public Variable Add(string name, bool readOnly, string @namespace, object? val)
    {
        var variable = new Variable(name, @namespace, val, readOnly);
        Add(variable);
        return variable;
    }

    public bool Contains(object index) => TryResolve(index, out _);

    public Variable this[object index]
    {
        get
        {
            if (TryResolve(index, out var variable))
            {
                return variable!;
            }
            throw new DtsRuntimeException($"Variable '{index}' was not found in the Variables collection.");
        }
    }

    Wrapper.IDTSVariable100 Wrapper.IDTSVariables100.this[object index] => this[index];

    public void Unlock()
    {
        Locked = false;
    }

    internal void MarkLocked()
    {
        Locked = true;
    }

    public IEnumerator<Variable> GetEnumerator() => _items.GetEnumerator();
    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();

    private bool TryResolve(object index, out Variable? variable)
    {
        variable = null;
        if (index is int i)
        {
            if (i >= 0 && i < _items.Count)
            {
                variable = _items[i];
                return true;
            }
            return false;
        }

        if (index is string key && !string.IsNullOrWhiteSpace(key))
        {
            var trimmed = key.Trim();
            if (_byQualified.TryGetValue(trimmed, out variable)) return true;
            if (_byShortName.TryGetValue(trimmed, out variable)) return true;
            if (!trimmed.Contains("::", StringComparison.Ordinal)
                && _byQualified.TryGetValue($"User::{trimmed}", out variable))
            {
                return true;
            }
        }
        return false;
    }
}

public sealed class VariableDispenser : Wrapper.IDTSVariableDispenser100
{
    private readonly Variables _backing;
    private readonly List<(string Name, bool ReadOnly)> _pendingLocks = [];

    public VariableDispenser(Variables backing)
    {
        _backing = backing ?? throw new ArgumentNullException(nameof(backing));
    }

    public bool Contains(object index) => _backing.Contains(index);

    public void LockForRead(string variable)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(variable);
        _pendingLocks.Add((variable, true));
    }

    public void LockForWrite(string variable)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(variable);
        _pendingLocks.Add((variable, false));
    }

    public void LockOneForRead(string variable, ref Variables? variables)
    {
        LockForRead(variable);
        GetVariables(ref variables);
    }

    public void LockOneForWrite(string variable, ref Variables? variables)
    {
        LockForWrite(variable);
        GetVariables(ref variables);
    }

    public void GetVariables(ref Variables? variables)
    {
        var locked = new Variables();
        locked.MarkLocked();
        try
        {
            foreach (var (name, readOnly) in _pendingLocks)
            {
                var v = _backing[name];
                if (!readOnly && v.ReadOnly)
                {
                    throw new DtsRuntimeException($"Variable '{v.QualifiedName}' is read-only and cannot be locked for write.");
                }
                if (readOnly && !v.ReadOnly)
                {
                    locked.Add(new Variable(
                        name: v.Name,
                        @namespace: v.Namespace,
                        value: v.Value,
                        readOnly: true,
                        description: v.Description));
                }
                else
                {
                    locked.Add(v);
                }
            }
            variables = locked;
        }
        finally
        {
            _pendingLocks.Clear();
        }
    }

    void Wrapper.IDTSVariableDispenser100.LockOneForRead(string variable, ref Wrapper.IDTSVariables100? variables)
    {
        Variables? v = null;
        LockOneForRead(variable, ref v);
        variables = v;
    }

    void Wrapper.IDTSVariableDispenser100.LockOneForWrite(string variable, ref Wrapper.IDTSVariables100? variables)
    {
        Variables? v = null;
        LockOneForWrite(variable, ref v);
        variables = v;
    }

    void Wrapper.IDTSVariableDispenser100.GetVariables(ref Wrapper.IDTSVariables100? variables)
    {
        Variables? v = null;
        GetVariables(ref v);
        variables = v;
    }
}

public sealed class ConnectionManager : Wrapper.IDTSConnectionManager100
{
    private readonly Func<object?, object?>? _acquireHandler;
    private readonly Action<object?>? _releaseHandler;

    public ConnectionManager(
        string id,
        string name,
        string creationName,
        string connectionString,
        string? description = null,
        Func<object?, object?>? acquireHandler = null,
        Action<object?>? releaseHandler = null)
    {
        ID = id ?? string.Empty;
        Name = name ?? string.Empty;
        CreationName = creationName ?? string.Empty;
        ConnectionString = connectionString ?? string.Empty;
        Description = description ?? string.Empty;
        _acquireHandler = acquireHandler;
        _releaseHandler = releaseHandler;
    }

    public string ID { get; }
    public string Name { get; set; }
    public string CreationName { get; }
    public string ConnectionString { get; set; }
    public string Description { get; set; }
    public bool RetainSameConnection { get; set; }

    public object? AcquireConnection(object? txn) =>
        _acquireHandler is not null ? _acquireHandler(txn) : ConnectionString;

    public void ReleaseConnection(object? connection) =>
        _releaseHandler?.Invoke(connection);
}

public sealed class Connections : IEnumerable<ConnectionManager>, Wrapper.IDTSConnections100
{
    private readonly List<ConnectionManager> _items = [];
    private readonly Dictionary<string, ConnectionManager> _byName = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, ConnectionManager> _byId = new(StringComparer.OrdinalIgnoreCase);

    public Connections()
    {
    }

    public Connections(IEnumerable<ConnectionManager> items)
    {
        ArgumentNullException.ThrowIfNull(items);
        foreach (var cm in items)
        {
            Add(cm);
        }
    }

    public int Count => _items.Count;

    public void Add(ConnectionManager connection)
    {
        ArgumentNullException.ThrowIfNull(connection);
        _items.Add(connection);
        if (!string.IsNullOrWhiteSpace(connection.Name))
        {
            _byName[connection.Name] = connection;
        }
        if (!string.IsNullOrWhiteSpace(connection.ID))
        {
            _byId[connection.ID] = connection;
            _byId[connection.ID.Trim('{', '}')] = connection;
        }
    }

    public bool Contains(object index) => TryResolve(index, out _);

    public ConnectionManager this[object index]
    {
        get
        {
            if (TryResolve(index, out var cm))
            {
                return cm!;
            }
            throw new DtsRuntimeException($"ConnectionManager '{index}' was not found.");
        }
    }

    Wrapper.IDTSConnectionManager100 Wrapper.IDTSConnections100.this[object index] => this[index];

    public IEnumerator<ConnectionManager> GetEnumerator() => _items.GetEnumerator();
    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();

    private bool TryResolve(object index, out ConnectionManager? cm)
    {
        cm = null;
        if (index is int i)
        {
            if (i >= 0 && i < _items.Count)
            {
                cm = _items[i];
                return true;
            }
            return false;
        }
        if (index is string key && !string.IsNullOrWhiteSpace(key))
        {
            var trimmed = key.Trim();
            if (_byName.TryGetValue(trimmed, out cm)) return true;
            if (_byId.TryGetValue(trimmed, out cm)) return true;
            if (_byId.TryGetValue(trimmed.Trim('{', '}'), out cm)) return true;
        }
        return false;
    }
}

public abstract class Task
{
    public virtual void InitializeTask(
        Connections connections,
        VariableDispenser variableDispenser,
        IDTSInfoEvents? events,
        IDTSLogging? log,
        object? eventInfos,
        object? logEntryInfos,
        object? refTracker)
    {
    }

    public virtual DTSExecResult Validate(
        Connections connections,
        VariableDispenser variableDispenser,
        IDTSComponentEvents? componentEvents,
        IDTSLogging? log) => DTSExecResult.Success;

    public virtual DTSExecResult Execute(
        Connections connections,
        VariableDispenser variableDispenser,
        IDTSComponentEvents? componentEvents,
        IDTSLogging? log,
        object? transaction) => DTSExecResult.Success;

    public virtual void ResumeExecution()
    {
    }

    public virtual void SuspendExecution()
    {
    }
}
