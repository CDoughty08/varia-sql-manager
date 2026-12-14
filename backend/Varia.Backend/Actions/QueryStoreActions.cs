using System.Data;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.QueryStore;
using Varia.Backend.Scripting;

namespace Varia.Backend.Actions;

/// <summary>Query Store plan writes routed strictly through ActionService (actions.script and actions.execute, QOL-18):
/// sp_query_store_force_plan, sp_query_store_unforce_plan, and sp_query_store_remove_plan.
/// Always runs on a database-scoped unpooled connection (never cross-DB USE), supporting SQL Server 2016+, Azure SQL DB,
/// and Azure SQL Managed Instance.</summary>
internal sealed partial class ActionService
{
    internal const string QueryStoreForcePlanAction = "queryStoreForcePlan";
    internal const string QueryStoreUnforcePlanAction = "queryStoreUnforcePlan";
    internal const string QueryStoreRemovePlanAction = "queryStoreRemovePlan";

    internal const string QueryStorePreflightSql =
        "SELECT CONVERT(bit, CASE WHEN d.is_read_only = 1 OR d.is_in_standby = 1 OR d.source_database_id IS NOT NULL THEN 1 ELSE 0 END) AS is_read_only "
        + "FROM sys.databases AS d WHERE d.database_id = DB_ID();";

    internal const string QueryStoreStateCheckSql =
        "SELECT TOP (1) o.actual_state, o.readonly_reason FROM sys.database_query_store_options AS o;";

    internal const string QueryStoreForcePlanSql = "EXEC sys.sp_query_store_force_plan @query_id = @query_id, @plan_id = @plan_id;";
    internal const string QueryStoreUnforcePlanSql = "EXEC sys.sp_query_store_unforce_plan @query_id = @query_id, @plan_id = @plan_id;";
    internal const string QueryStoreRemovePlanSql = "EXEC sys.sp_query_store_remove_plan @plan_id = @plan_id;";

    internal static bool IsQueryStoreAction(string action) =>
        action is QueryStoreForcePlanAction or QueryStoreUnforcePlanAction or QueryStoreRemovePlanAction;

    /// <summary>Re-validates queryStorePlanActionRequestSchema (src/shared/query-store/schema.ts). Null for any other action.</summary>
    private ObjectRefDto? ValidateQueryStorePlanAction(ActionArgs args)
    {
        if (!IsQueryStoreAction(args.Action)) return null;
        if (args.Target is not { Kind: "database", Database: null, Schema: null, Parent: null, SsisFolder: null, SsisProject: null } target
            || !ExplorerRefs.Ident(target.Name))
            throw Invalid("target.");
        if (args.QueryId is not > 0 || args.PlanId is not > 0) throw Invalid("queryId and planId must be positive integers.");
        if (args != new ActionArgs(args.Action, args.ConnectionId, args.RequestId, args.Target, QueryId: args.QueryId, PlanId: args.PlanId))
            throw Invalid(args.Action + " takes only target, queryId, and planId.");
        return target;
    }

    internal static string BuildQueryStorePlanScript(string action, string database, long queryId, long planId)
    {
        var sb = new StringBuilder();
        var cleanDb = database.Replace("\r", " ").Replace("\n", " ").Replace("\u0085", " ").Replace("\u2028", " ").Replace("\u2029", " ");
        var title = action switch
        {
            QueryStoreForcePlanAction => $"Force Query Store plan {planId} for query {queryId}",
            QueryStoreUnforcePlanAction => $"Unforce Query Store plan {planId} for query {queryId}",
            QueryStoreRemovePlanAction => $"Remove Query Store plan {planId} for query {queryId}",
            _ => throw new InvalidOperationException("Unknown Query Store action.")
        };
        sb.Append("-- ").Append(title).Append(" in database ").Append(cleanDb).Append('\n');
        sb.Append("-- Run on a connection scoped to database ").Append(cleanDb).Append(" (no USE statement for Azure SQL compatibility).\n");
        var qid = queryId.ToString(CultureInfo.InvariantCulture);
        var pid = planId.ToString(CultureInfo.InvariantCulture);
        switch (action)
        {
            case QueryStoreForcePlanAction:
                sb.Append("EXEC sys.sp_query_store_force_plan @query_id = ").Append(qid).Append(", @plan_id = ").Append(pid).Append(";\n");
                break;
            case QueryStoreUnforcePlanAction:
                sb.Append("EXEC sys.sp_query_store_unforce_plan @query_id = ").Append(qid).Append(", @plan_id = ").Append(pid).Append(";\n");
                break;
            case QueryStoreRemovePlanAction:
                sb.Append("EXEC sys.sp_query_store_remove_plan @plan_id = ").Append(pid).Append(";\n");
                break;
        }
        return sb.ToString();
    }

    internal static string QueryStoreStepTitle(string action, long queryId, long planId) => action switch
    {
        QueryStoreForcePlanAction => $"Force plan {planId} for query {queryId}",
        QueryStoreUnforcePlanAction => $"Unforce plan {planId} for query {queryId}",
        QueryStoreRemovePlanAction => $"Remove plan {planId} from Query Store",
        _ => throw new InvalidOperationException("Unknown Query Store action.")
    };

    internal static string QueryStoreProcedureSql(string action) => action switch
    {
        QueryStoreForcePlanAction => QueryStoreForcePlanSql,
        QueryStoreUnforcePlanAction => QueryStoreUnforcePlanSql,
        QueryStoreRemovePlanAction => QueryStoreRemovePlanSql,
        _ => throw new InvalidOperationException("Unknown Query Store action.")
    };

    private Task<ActionScriptResult> ScriptQueryStorePlanAsync(ActionArgs args, ObjectRefDto target)
    {
        var profile = host.Profile(args.ConnectionId);
        var exp = profile.Explorer(explorer);
        if (!QueryStoreSql.SupportsQueryStore(profile.Major, profile.EngineEdition, exp.Band))
        {
            return Task.FromResult(new ActionScriptResult(null, target.Name!, [],
                Error("NOT_SUPPORTED", "Query Store requires SQL Server 2016 or later, Azure SQL Database, or Azure SQL Managed Instance.")));
        }
        var script = BuildQueryStorePlanScript(args.Action, target.Name!, args.QueryId!.Value, args.PlanId!.Value);
        return Task.FromResult(new ActionScriptResult(script, target.Name!, []));
    }

    internal static ActionError? QueryStoreWriteRefusal(ActionsCatalog catalog, string database, bool isReadOnly, int? actualState, int readonlyReason)
    {
        var display = ScriptingErrors.Display(database);
        if (isReadOnly)
            return ActionErrors.Create(catalog, "NOT_SUPPORTED", $"Database {display} is read-only or a snapshot and cannot modify Query Store plans.");
        if ((readonlyReason & 8) != 0)
            return ActionErrors.Create(catalog, "NOT_SUPPORTED", $"Database {display} is on a secondary replica and cannot modify Query Store plans.");
        if (actualState is { } modeValue && modeValue != 2)
        {
            var mode = modeValue switch
            {
                0 => "Off",
                1 => "Read Only",
                3 => "Error",
                _ => null
            };
            var detail = mode is not null
                ? $"Query Store in database {display} is in {mode} mode; Read Write mode is required."
                : $"Query Store in database {display} is not in Read Write mode; Read Write mode is required.";
            return ActionErrors.Create(catalog, "NOT_SUPPORTED", detail);
        }
        return null;
    }

    private Task<ActionExecuteResult> RunQueryStorePlanAsync(ActionArgs args, ObjectRefDto target, CancellationToken token)
    {
        var watch = Stopwatch.StartNew();
        var profile = host.Profile(args.ConnectionId);
        var exp = profile.Explorer(explorer);
        if (!QueryStoreSql.SupportsQueryStore(profile.Major, profile.EngineEdition, exp.Band))
        {
            return Task.FromResult(new ActionExecuteResult([], [], 0,
                Error("NOT_SUPPORTED", "Query Store requires SQL Server 2016 or later, Azure SQL Database, or Azure SQL Managed Instance.")));
        }

        var database = target.Name!;
        var queryId = args.QueryId!.Value;
        var planId = args.PlanId!.Value;
        var stepTitle = QueryStoreStepTitle(args.Action, queryId, planId);

        return RunAsync(args.ConnectionId, args.RequestId, null, read: false, null, token,
            async (connection, _, _, job) =>
            {
                var messages = CollectMessages(connection);
                // Preflight: verify database is writable (no DATABASEPROPERTYEX or HAS_PERMS_BY_NAME; ALTER is enforced by SQL Server 229/297).
                await using (var check = connection.CreateCommand())
                {
                    check.CommandTimeout = 0;
                    check.CommandText = QueryStorePreflightSql;
                    await using var reader = await check.ExecuteReaderAsync(job);
                    if (!await reader.ReadAsync(job))
                    {
                        return new ActionExecuteResult([], messages.Collected(), watch.ElapsedMilliseconds,
                            Error("NOT_FOUND", $"Database {ScriptingErrors.Display(database)} was not found."));
                    }
                    var isReadOnly = !reader.IsDBNull(0) && reader.GetBoolean(0);
                    if (QueryStoreWriteRefusal(catalog, database, isReadOnly, actualState: null, readonlyReason: 0) is { } readOnlyRefusal)
                    {
                        return new ActionExecuteResult([], messages.Collected(), watch.ElapsedMilliseconds, readOnlyRefusal);
                    }
                }

                // Check Query Store actual_state and secondary-replica readonly_reason bit 8 when readable so ALTER-only logins
                // without VIEW DATABASE STATE are not blocked by SQL error 297.
                int? actualState = null;
                int readonlyReason = 0;
                try
                {
                    await using var stateCmd = connection.CreateCommand();
                    stateCmd.CommandTimeout = 0;
                    stateCmd.CommandText = QueryStoreStateCheckSql;
                    await using var stateReader = await stateCmd.ExecuteReaderAsync(job);
                    if (await stateReader.ReadAsync(job))
                    {
                        if (!stateReader.IsDBNull(0))
                            actualState = Convert.ToInt32(stateReader.GetValue(0), CultureInfo.InvariantCulture);
                        if (!stateReader.IsDBNull(1))
                            readonlyReason = Convert.ToInt32(stateReader.GetValue(1), CultureInfo.InvariantCulture);
                    }
                }
                catch (SqlException ex) when (!job.IsCancellationRequested && ex.Number is 229 or 297 or 300)
                {
                    actualState = null;
                }

                if (QueryStoreWriteRefusal(catalog, database, isReadOnly: false, actualState, readonlyReason) is { } stateRefusal)
                {
                    return new ActionExecuteResult([], messages.Collected(), watch.ElapsedMilliseconds, stateRefusal);
                }

                var step = new RunStep(stepTitle, async context =>
                {
                    await using var cmd = connection.CreateCommand();
                    cmd.CommandTimeout = 0;
                    cmd.CommandText = QueryStoreProcedureSql(args.Action);
                    if (args.Action != QueryStoreRemovePlanAction)
                        cmd.Parameters.Add(new SqlParameter("@query_id", SqlDbType.BigInt) { Value = queryId });
                    cmd.Parameters.Add(new SqlParameter("@plan_id", SqlDbType.BigInt) { Value = planId });
                    await ReadAllAsync(cmd, context.Token);
                });

                var (steps, failure, _) = await RunStepsAsync(connection, [step], null, job, CleanupBudget(args.Action));
                return new ActionExecuteResult(steps, messages.Collected(), watch.ElapsedMilliseconds, failure);
            },
            error => new ActionExecuteResult([], [], watch.ElapsedMilliseconds, error),
            database: database);
    }
}
