namespace Varia.Ssis.Core;

/// <summary>Control Flow and semantic comparisons use the same names for SSIS executable types.</summary>
public static class SsisExecutableKinds
{
    public static string Classify(string creationName, string? executableType)
    {
        var raw = $"{creationName} {executableType}".ToLowerInvariant();
        if (raw.Contains("pipeline", StringComparison.Ordinal) || raw.Contains("dataflow", StringComparison.Ordinal)) return "DataFlow";
        if (raw.Contains("executesqltask", StringComparison.Ordinal) || raw.Contains("sqlserver.dts.tasks.executesql", StringComparison.Ordinal)) return "ExecuteSql";
        if (raw.Contains("scripttask", StringComparison.Ordinal)) return "ScriptTask";
        if (raw.Contains("stock:sequence", StringComparison.Ordinal) || raw.Contains(".sequence", StringComparison.Ordinal)) return "Sequence";
        if (raw.Contains("stock:forloop", StringComparison.Ordinal) || raw.Contains(".forloop", StringComparison.Ordinal)) return "ForLoop";
        if (raw.Contains("stock:foreachloop", StringComparison.Ordinal) || raw.Contains(".foreachloop", StringComparison.Ordinal)) return "ForEachLoop";
        if (raw.Contains("filesystemtask", StringComparison.Ordinal)) return "FileSystem";
        if (raw.Contains("ftptask", StringComparison.Ordinal)) return "Ftp";
        if (raw.Contains("executepackagetask", StringComparison.Ordinal)) return "ExecutePackage";
        if (raw.Contains("executeprocesstask", StringComparison.Ordinal) || IsExecuteProcess(creationName) || IsExecuteProcess(executableType)) return "ExecuteProcess";
        if (raw.Contains("sendmailtask", StringComparison.Ordinal)) return "SendMail";
        if (raw.Contains("webservicetask", StringComparison.Ordinal)) return "WebService";
        if (raw.Contains("expressiontask", StringComparison.Ordinal)) return "ExpressionTask";
        return "Other";
    }

    private static bool IsExecuteProcess(string? name)
    {
        var type = name?.Split(',', 2)[0].Trim();
        return string.Equals(type, "Microsoft.ExecuteProcess", StringComparison.OrdinalIgnoreCase)
            || string.Equals(type, "Microsoft.SqlServer.Dts.Tasks.ExecuteProcess.ExecuteProcess", StringComparison.OrdinalIgnoreCase);
    }
}
