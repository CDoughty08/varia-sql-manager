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
        Events = events ?? throw new ArgumentNullException(nameof(events));
        Logging = logging;
        VariableDispenser = new VariableDispenser(variables);
    }

    public Variables Variables { get; }
    public Connections Connections { get; }
    public IDTSComponentEvents Events { get; }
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
