using Microsoft.SqlServer.Dts.Runtime;

namespace Microsoft.SqlServer.Dts.Tasks.ScriptTask;

public enum ScriptResults
{
    Success = DTSExecResult.Success,
    Failure = DTSExecResult.Failure,
    Completion = DTSExecResult.Completion,
    Canceled = DTSExecResult.Canceled,
}

[AttributeUsage(AttributeTargets.Class, AllowMultiple = false, Inherited = false)]
public sealed class SSISScriptTaskEntryPointAttribute : Attribute
{
}

/// <summary>ScriptTask.dll exposes a concrete wrapper, not the runtime's IDTSComponentEvents interface.
/// The getter return type and each call signature must match the compiled script's member references.</summary>
public sealed class EventsObjectWrapper
{
    private readonly ScriptObjectModel _script;
    private readonly IDTSComponentEvents _events;

    internal EventsObjectWrapper(ScriptObjectModel script, IDTSComponentEvents events)
    {
        _script = script;
        _events = events;
    }

    public void FireInformation(int informationCode, string? subComponent, string description, string? helpFile,
        int helpContext, ref bool fireAgain) =>
        _events.FireInformation(informationCode, subComponent, description, helpFile, helpContext, ref fireAgain);

    public void FireWarning(int warningCode, string? subComponent, string description, string? helpFile, int helpContext) =>
        _events.FireWarning(warningCode, subComponent, description, helpFile, helpContext);

    public bool FireError(int errorCode, string? subComponent, string description, string? helpFile, int helpContext)
    {
        _script.DtsErrorsOccurred = true;
        _events.FireError("ScriptTask", errorCode, subComponent, description, helpFile, helpContext, null);
        return !_events.FireQueryCancel();
    }
}

public sealed class ScriptObjectModel
{
    public ScriptObjectModel(
        Variables variables,
        Connections connections,
        IDTSComponentEvents events,
        IDTSLogging? logging = null)
    {
        Variables = variables ?? throw new ArgumentNullException(nameof(variables));
        Connections = connections ?? throw new ArgumentNullException(nameof(connections));
        Events = new EventsObjectWrapper(this, events ?? throw new ArgumentNullException(nameof(events)));
        Logging = logging;
        VariableDispenser = new VariableDispenser(variables);
    }

    public Variables Variables { get; }
    public Connections Connections { get; }
    public EventsObjectWrapper Events { get; }
    public IDTSLogging? Logging { get; }
    public VariableDispenser VariableDispenser { get; }
    public int TaskResult { get; set; } = (int)ScriptResults.Success;
    public object? ExecutionValue { get; set; }
    public bool DtsErrorsOccurred { get; set; }

    public void Log(string message, int dataCode, byte[]? dataBytes)
    {
        var bytes = dataBytes;
        Logging?.Log(
            eventName: "ScriptTaskLogEntry",
            computerName: Environment.MachineName,
            operatorName: Environment.UserName,
            sourceName: "ScriptTask",
            sourceGuid: string.Empty,
            executionGuid: string.Empty,
            messageText: message,
            startTime: DateTime.UtcNow,
            endTime: DateTime.UtcNow,
            dataCode: dataCode,
            dataBytes: ref bytes);
    }
}

public abstract class VSTARTScriptObjectModelBase
{
    public ScriptObjectModel Dts { get; set; } = null!;
}
