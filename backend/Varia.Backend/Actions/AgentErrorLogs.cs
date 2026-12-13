using System.Diagnostics;
using System.Globalization;
using Varia.Backend.Agent;

namespace Varia.Backend.Actions;

/// <summary>SQL Server and SQL Server Agent error logs in the Log File Viewer (AG-5b, QOL-15, docs/sql-server-agent.md).
/// agent.errorLogs lists them (xp_enumerrorlogs 2 for Agent, 1 for SQL Server, sysadmin) for the viewer's sources; where the
/// server answers with no list (SQL Server on Linux) the current log is listed alone. Recycle is actions.execute's
/// recycleAgentErrorLog (target agent, sp_cycle_agent_errorlog) or recycleServerErrorLog (target server, master.dbo.sp_cycle_errorlog),
/// no catalogue action (no row verb or Script), gated strictly to SQL Server box (Managed Instance manages its logs itself and
/// Azure SQL Database is refused).</summary>
internal sealed partial class ActionService
{
    internal const string RecycleErrorLogAction = "recycleAgentErrorLog";
    internal const string RecycleServerErrorLogAction = "recycleServerErrorLog";
    internal const string RecycleStep = "Recycle the SQL Server Agent error log";
    internal const string RecycleServerStep = "Recycle the SQL Server error log";

    /// <summary>Re-validates recycleAgentErrorLogRequestSchema / recycleServerErrorLogRequestSchema (src/shared/agent/error-log.ts). Null for any other action.</summary>
    private ObjectRefDto? ValidateAgentErrorLog(ActionArgs args, bool script)
    {
        if (args.Action is not (RecycleErrorLogAction or RecycleServerErrorLogAction)) return null;
        if (script) throw Invalid(args.Action + " has no script.");
        var expectedTarget = args.Action == RecycleServerErrorLogAction ? new ObjectRefDto("server") : new ObjectRefDto("agent");
        if (args.Target != expectedTarget) throw Invalid("target.");
        if (args != new ActionArgs(args.Action, args.ConnectionId, args.RequestId, args.Target)) throw Invalid(args.Action + " takes no other arguments.");
        return args.Target;
    }

    private Task<ActionExecuteResult> ExecuteRecycleErrorLogAsync(ActionArgs args, CancellationToken token)
    {
        var watch = Stopwatch.StartNew();
        var isServer = args.Action == RecycleServerErrorLogAction;
        var engine = host.Profile(args.ConnectionId).Explorer(explorer).ServerEngine;
        if (engine != "box")
        {
            var miMessage = isServer ? RecycleServerManagedInstanceMessage : RecycleManagedInstanceMessage;
            return Task.FromResult(new ActionExecuteResult([], [], 0, Error("NOT_SUPPORTED", engine == "managedInstance" ? miMessage : EngineMessage(engine))));
        }
        return RunAsync(args.ConnectionId, args.RequestId, null, read: false, null, token,
            async (connection, profile, band, job) =>
            {
                var messages = CollectMessages(connection);
                var step = new RunStep(isServer ? RecycleServerStep : RecycleStep, async context =>
                {
                    try
                    {
                        await using var command = connection.CreateCommand();
                        command.CommandText = isServer ? AgentSql.ServerRecycle : AgentSql.Recycle;
                        command.CommandTimeout = 0;
                        await ReadAllAsync(command, context.Token);
                    }
                    catch (Microsoft.Data.SqlClient.SqlException error) when (!isServer && !context.Token.IsCancellationRequested && FirstNumber(error) is 15281 or 22022)
                    {
                        throw new StepRefusedException(Error("AGENT_STOPPED", AgentStoppedMessage));
                    }
                });
                var (steps, failure, _) = await RunStepsAsync(connection, [step], null, job, CleanupBudget(args.Action));
                return new ActionExecuteResult(steps, messages.Collected(), watch.ElapsedMilliseconds, failure);
            },
            error => new ActionExecuteResult([], [], watch.ElapsedMilliseconds, error));
    }

    internal const string RecycleManagedInstanceMessage = "Azure SQL Managed Instance manages SQL Server Agent's error log itself: Recycle is not offered there.";
    internal const string RecycleServerManagedInstanceMessage = "Azure SQL Managed Instance manages the SQL Server error log itself: Recycle is not offered there.";

    // --- agent.errorLogs -----------------------------------------------------------------------------------------------------

    public Task<AgentErrorLogsResult> ErrorLogsAsync(AgentErrorLogsArgs args, CancellationToken token)
    {
        Ids(args.ConnectionId, args.RequestId);
        if (args.Source is not (null or "agent" or "server")) throw Invalid("source.");
        var server = args.Source == "server";
        var watch = Stopwatch.StartNew();
        var engine = host.Profile(args.ConnectionId).Explorer(explorer).ServerEngine;
        if (engine is not ("box" or "managedInstance")) return Task.FromResult(new AgentErrorLogsResult([], false, 0, Error("NOT_SUPPORTED", EngineMessage(engine))));
        return RunAsync(args.ConnectionId, args.RequestId, null, read: true, Options.DescribeBudget, token,
            async (connection, profile, band, job) => await ReadErrorLogsAsync(new AgentReader(), connection, job, server) with { ElapsedMs = watch.ElapsedMilliseconds },
            error => new AgentErrorLogsResult([], false, watch.ElapsedMilliseconds, error), "Listing the error logs");
    }

    /// <summary>xp_enumerrorlogs's Date as server time: text such as "11/22/2026  21:44" (what SQL Server sends), or a datetime; anything else is none.</summary>
    internal static string? ErrorLogDate(object? value) => ErrorLogTime(value)?.ToString("yyyy-MM-dd'T'HH:mm:ss", CultureInfo.InvariantCulture);

    /// <summary>The one parse of xp_enumerrorlogs's Date, shared by the Log File Viewer's list (<see cref="ErrorLogDate"/>) and Object Explorer's
    /// Error Logs labels (<see cref="Varia.Backend.Explorer.AgentListings.ErrorLog"/>), so both show the same time.</summary>
    internal static DateTime? ErrorLogTime(object? value)
    {
        if (value is DateTime date) return date;
        if (value is not string text) return null;
        var spaced = string.Join(' ', text.Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));
        return DateTime.TryParseExact(spaced, ["MM/dd/yyyy HH:mm", "M/d/yyyy H:mm", "MM/dd/yyyy HH:mm:ss", "M/d/yyyy H:mm:ss"], CultureInfo.InvariantCulture, DateTimeStyles.None, out var parsed)
            ? parsed : null;
    }

    /// <summary>The logs in archive order, Current (0) first. No list at all (SQL Server on Linux) is Current alone with Archives false.</summary>
    internal async Task<AgentErrorLogsResult> ReadErrorLogsAsync(AgentReader reader, Microsoft.Data.SqlClient.SqlConnection? connection, CancellationToken token, bool server = false)
    {
        var statement = server ? AgentSql.ServerErrorLogs : AgentSql.ErrorLogs;
        var (results, errors) = await reader.ReadAsync(connection, null, [statement], (_, _) => null, token);
        if (errors is [{ Code: "NOT_SUPPORTED" }]) return new([new(0)], false, 0);
        if (!results.TryGetValue(statement.Id, out var logs)) return new([], false, 0, HistoryReadError(server ? ServerLogReader.NormalizeError(errors[0]) : errors[0]));
        var listed = logs.Rows.Select(row => new AgentErrorLogDto(Convert.ToInt32(logs.Value(row, "Archive #"), CultureInfo.InvariantCulture),
                ErrorLogDate(logs.Value(row, "Date")),
                logs.Value(row, "Log File Size (Byte)") is { } size and not DBNull ? Convert.ToInt64(size, CultureInfo.InvariantCulture) : null))
            .Where(log => log.Archive is >= 0 and <= AgentErrorLogArgs.MaxArchive).OrderBy(log => log.Archive).ToList();
        if (!listed.Any(log => log.Archive == 0)) listed.Insert(0, new(0));
        return new(listed, true, 0);
    }
}
