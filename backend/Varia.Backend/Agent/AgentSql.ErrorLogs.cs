using System.Data;

namespace Varia.Backend.Agent;

/// <summary>SQL Server and SQL Server Agent error logs in the Log File Viewer (AG-5b, QOL-15, docs/sql-server-agent.md):
/// the lists (<see cref="ErrorLogs"/>, <see cref="ServerErrorLogs"/>) and one log's rows (<see cref="ErrorLog"/>,
/// <see cref="ErrorLogMi"/>, <see cref="ServerErrorLog"/>, <see cref="ServerErrorLogMi"/>), all run by <see cref="AgentReader"/>
/// under <see cref="LintRead"/>, and Recycle's writes: one call of msdb.dbo.sp_cycle_agent_errorlog or master.dbo.sp_cycle_errorlog,
/// each taking no argument and checked by <see cref="LintRecycle"/> / <see cref="LintServerRecycle"/>.</summary>
internal static partial class AgentSql
{
    /// <summary>One Agent error log on Managed Instance, whose sp_readmierrorlog takes no sort argument: oldest first, so a capped read keeps the
    /// oldest rows (the viewer says so). Not run here: no Managed Instance was at hand (docs/sql-server-agent.md).</summary>
    public static readonly AgentStatement ErrorLogMi = new("errorLogMi", "EXEC master.dbo.sp_readmierrorlog @log, 2, @search1, @search2;", ["LogDate", "ErrorLevel", "Text"],
        [new("@log", SqlDbType.Int), new("@search1", SqlDbType.NVarChar, SearchChars), new("@search2", SqlDbType.NVarChar, SearchChars)], "logRows");

    /// <summary>The SQL Server error logs: 0 is the current one (log type 1).</summary>
    public static readonly AgentStatement ServerErrorLogs = new("serverErrorLogs", "EXEC master.dbo.xp_enumerrorlogs 1;", ["Archive #", "Date", "Log File Size (Byte)"], [], "listRows");

    /// <summary>One SQL Server error log, newest first, filtered by up to two search texts (NULL for none).</summary>
    public static readonly AgentStatement ServerErrorLog = new("serverErrorLog", "EXEC master.dbo.xp_readerrorlog @log, 1, @search1, @search2, NULL, NULL, N'desc';", ["LogDate", "ProcessInfo", "Text"],
        [new("@log", SqlDbType.Int), new("@search1", SqlDbType.NVarChar, SearchChars), new("@search2", SqlDbType.NVarChar, SearchChars)], "logRows");

    /// <summary>One SQL Server error log on Managed Instance (sp_readmierrorlog log type 1, oldest first).</summary>
    public static readonly AgentStatement ServerErrorLogMi = new("serverErrorLogMi", "EXEC master.dbo.sp_readmierrorlog @log, 1, @search1, @search2;", ["LogDate", "ProcessInfo", "Text"],
        [new("@log", SqlDbType.Int), new("@search1", SqlDbType.NVarChar, SearchChars), new("@search2", SqlDbType.NVarChar, SearchChars)], "logRows");

    /// <summary>Recycle: close the current Agent error log and start a new one. sp_cycle_agent_errorlog notifies SQL Server Agent, which renames the
    /// logs itself; msdb raises 22022 when Agent is not running and 229 below sysadmin. The return-code check is the shape every Agent write ends with.</summary>
    public const string Recycle = "DECLARE @rc int;\nEXEC @rc = msdb.dbo.sp_cycle_agent_errorlog;" + Check;

    /// <summary>Recycle SQL Server error log: close the current SQL Server error log and start a new one (box SQL Server only, sysadmin).
    /// Kept outside msdb-only writeProcedures and checked strictly by <see cref="LintServerRecycle"/>.</summary>
    public const string ServerRecycle = "DECLARE @rc int;\nEXEC @rc = master.dbo.sp_cycle_errorlog;" + Check;

    /// <summary>Problems with Agent Recycle's batch; empty when it passes: exactly <see cref="Recycle"/>, and the catalogue lists sp_cycle_agent_errorlog as a
    /// write with no arguments.</summary>
    public static List<string> LintRecycle(string text, AgentCatalog? catalog = null)
    {
        catalog ??= AgentCatalog.Current;
        var problems = new List<string>();
        if (text.Contains("xp_servicecontrol", StringComparison.OrdinalIgnoreCase)) problems.Add("uses xp_servicecontrol");
        if (text != Recycle) problems.Add("is not Recycle's one guarded call of sp_cycle_agent_errorlog");
        if (!catalog.WriteArguments.TryGetValue("sp_cycle_agent_errorlog", out var allowed)) problems.Add("EXECs sp_cycle_agent_errorlog, which the catalogue does not list as a write");
        else if (allowed.Count > 0) problems.Add("the catalogue lists arguments for sp_cycle_agent_errorlog, which Recycle never passes");
        return problems;
    }

    /// <summary>Problems with SQL Server Recycle's batch; empty when it passes: exactly <see cref="ServerRecycle"/>.</summary>
    public static List<string> LintServerRecycle(string text)
    {
        var problems = new List<string>();
        if (text.Contains("xp_servicecontrol", StringComparison.OrdinalIgnoreCase)) problems.Add("uses xp_servicecontrol");
        if (text != ServerRecycle) problems.Add("is not ServerRecycle's one guarded call of master.dbo.sp_cycle_errorlog");
        return problems;
    }

    /// <summary>Both Recycle batches under their lints.</summary>
    public static IEnumerable<(string Name, List<string> Problems)> LintRecycleWrites()
    {
        yield return ("recycle error log", LintRecycle(Recycle));
        yield return ("recycle server error log", LintServerRecycle(ServerRecycle));
    }
}
