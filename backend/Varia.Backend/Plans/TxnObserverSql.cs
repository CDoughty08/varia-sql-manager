using System.Collections.Generic;
using Varia.Backend.Live;

namespace Varia.Backend.Plans;

/// <summary>Out-of-band SQL Server transaction observer DMV batches and session action statements.</summary>
internal static class TxnObserverSql
{
    internal const string StateNone = "none";
    internal const string StateOpen = "open";
    internal const string StateUncommittable = "uncommittable";
    internal const string StateUnknown = "unknown";

    internal const string XactCommittable = "committable";
    internal const string XactUncommittable = "uncommittable";
    internal const string XactNone = "none";
    internal const string XactUnknown = "unknown";

    internal const string XactProbeSql = "SELECT @@TRANCOUNT, XACT_STATE();";
    internal const string CommitOneSql = "COMMIT TRANSACTION; SELECT @@TRANCOUNT, XACT_STATE();";
    internal const string CommitAllSql = "WHILE @@TRANCOUNT > 0 COMMIT TRANSACTION; SELECT @@TRANCOUNT, XACT_STATE();";
    internal const string RollbackSql = "ROLLBACK TRANSACTION; SELECT @@TRANCOUNT, XACT_STATE();";

    private static string Build(string scope) => LiveSql.UncommittedPrologue + $"""
        IF ISNULL({scope},0)<>1 SELECT CAST(0 AS int);
        ELSE BEGIN
        SELECT CAST(1 AS int);
        SELECT TOP (1)
            CONVERT(int, s.open_transaction_count) AS open_transaction_count,
            DATEDIFF_BIG(millisecond, at.transaction_begin_time, SYSDATETIME()) AS tran_elapsed_ms
        FROM sys.dm_exec_sessions s
        INNER JOIN sys.dm_exec_connections c ON c.session_id = s.session_id
        LEFT JOIN sys.dm_tran_session_transactions st ON st.session_id = s.session_id AND st.is_user_transaction = 1
        LEFT JOIN sys.dm_tran_active_transactions at ON at.transaction_id = st.transaction_id
        WHERE s.session_id = @spid AND ISNULL(c.parent_connection_id, c.connection_id) = @client
        ORDER BY at.transaction_begin_time ASC;
        END;
        """;

    internal static readonly string Database = Build(LivePlanSql.DatabaseScope);
    internal static readonly string Performance = Build(LivePlanSql.PerformanceScope);
    internal static readonly string Server = Build(LivePlanSql.ServerScope);

    internal static readonly IReadOnlyList<string> All = [Database, Performance, Server];

    internal static string For(int? engineEdition, int? major) =>
        engineEdition == 5 ? Database : major is >= 16 ? Performance : Server;

    /// <summary>Applies the shared live-SQL lint plus observer-specific SPID and connection_id invariants.</summary>
    internal static List<string> Lint(string text)
    {
        var problems = new List<string>();
        if (!text.Contains("@spid", System.StringComparison.Ordinal) ||
            !text.Contains("@client", System.StringComparison.Ordinal))
            problems.Add("Observer query must filter by both @spid and @client.");
        problems.AddRange(LiveSql.Lint(text.Replace(LivePlanSql.DatabaseScope, LivePlanSql.ServerScope, System.StringComparison.Ordinal)));
        return problems;
    }
}
