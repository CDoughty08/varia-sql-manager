using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Data.SqlClient;
using Varia.Backend.Actions;
using Varia.Backend.Explorer;
using Varia.Backend.Protocol;

namespace Varia.Backend.Tests;

/// <summary>Offline Object Explorer checks: the embedded catalogue, every rendered statement against the lint, label
/// goldens, the module-header parser, error classification, cursors, ref validation, filters, and the service's
/// static path, gates and cancellation with a fake host.</summary>
internal static class ExplorerChecks
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
        UnmappedMemberHandling = System.Text.Json.Serialization.JsonUnmappedMemberHandling.Disallow
    };

    public static async Task RunAsync(Action<bool, string> check)
    {
        Catalog(check);
        Sql(check);
        Labels(check);
        Header(check);
        Errors(check);
        Cursors(check);
        Ordering(check);
        Refs(check);
        Identity(check);
        Filters(check);
        await SweepAsync(check);
        await ServiceAsync(check);
    }

    /// <summary>The stale-scratch sweep against a fake server: what it drops, and what it leaves.</summary>
    private static async Task SweepAsync(Action<bool, string> check)
    {
        const string prefix = "VariaScratch_20200101000000_";
        // name, state (0 = ONLINE), older than 6 h, HAS_DBACCESS; the marker each online database reports (null: the query fails).
        var databases = new (string Name, string State, string Stale, string Access, string? Marker)[]
        {
            (prefix + "0000000a", "0", "1", "0", "1"), (prefix + "0000000b", "0", "1", "1", "1"), (prefix + "0000000c", "0", "1", "1", "0"),
            (prefix + "0000000d", "0", "1", "1", null), (prefix + "0000000e_off", "6", "1", "0", null), (prefix + "0000000f", "0", "0", "1", "1"),
            (prefix + "00000010_rs", "1", "1", "0", null), ("VariaScratch_other", "6", "1", "0", null)
        };
        // Stale backups of gone databases: database, device, the server's backup folder, version.
        const string folder = "/var/opt/mssql/data/";
        var backups = new string?[][]
        {
            [prefix + "00000011_rs", folder + prefix + "00000011_rs.bak", folder, "16"], [prefix + "00000012_act", "NUL", @"C:\Backup", "16"],
            [prefix + "00000013_rs", "/home/someone/" + prefix + "00000013_rs.bak", folder, "14"], [prefix + "00000014_rs", folder + prefix + "00000014_rs.bak", folder, "14"],
            ["VariaScratch_other", folder + "VariaScratch_other.bak", folder, "16"]
        };
        var markers = new List<string>();
        var dropped = new List<string>();
        var drops = new List<string>();
        var deleted = new List<string>();
        var forgotten = new List<string>();
        Task<SqlRun> Run(string sql, string database)
        {
            static SqlRun Rows(params string?[][] rows) => new("completed", null, [[.. rows]]);
            if (sql.StartsWith("SELECT d.name", StringComparison.Ordinal)) return Task.FromResult(Rows([.. databases.Select(item => new string?[] { item.Name, item.State, item.Stale, item.Access })]));
            if (sql == ScratchDatabase.StaleBackupsSql) return Task.FromResult(Rows(backups));
            if (sql.StartsWith("EXEC master.sys.xp_delete_file", StringComparison.Ordinal)) deleted.Add(sql);
            if (sql.StartsWith("EXEC msdb.dbo.sp_delete_database_backuphistory", StringComparison.Ordinal)) forgotten.Add(sql);
            if (sql.Contains("varia.scratch", StringComparison.Ordinal))
            {
                var item = databases.Single(item => sql.Contains("N'" + item.Name + "'", StringComparison.Ordinal));
                markers.Add(item.Name);
                return Task.FromResult(item.Marker is null ? new SqlRun("failed", "The server principal is not able to access the database.", []) : Rows([item.Marker]));
            }
            if (sql.Contains("DROP DATABASE", StringComparison.Ordinal))
            {
                dropped.Add(databases.Single(item => sql.Contains("DROP DATABASE [" + item.Name + "]", StringComparison.Ordinal)).Name);
                drops.Add(sql);
            }
            return Task.FromResult(Rows());
        }
        await ScratchDatabase.SweepAsync(Run, _ => { });
        check(dropped.SequenceEqual([prefix + "0000000b", prefix + "0000000e_off", prefix + "00000010_rs"]) && markers.SequenceEqual([prefix + "0000000b", prefix + "0000000c", prefix + "0000000d"])
            && !drops[0].Contains("SET ONLINE", StringComparison.Ordinal) && drops[1].Contains("SET ONLINE", StringComparison.Ordinal) && !drops[2].Contains("SET ONLINE", StringComparison.Ordinal),
            "the stale-scratch sweep drops only marked online databases and ones not online, bringing only an offline one online first (a restoring one cannot be); an online one whose marker cannot be read is left alone: dropped "
            + string.Join(", ", dropped) + "; marker read for " + string.Join(", ", markers));
        check(deleted.SequenceEqual(["EXEC master.sys.xp_delete_files N'" + folder + prefix + "00000011_rs.bak';", "EXEC master.sys.xp_delete_file 0, N'" + folder + prefix + "00000014_rs.bak';"])
            && forgotten.SequenceEqual(new[] { "00000011_rs", "00000012_act", "00000013_rs", "00000014_rs" }.Select(suffix => "EXEC msdb.dbo.sp_delete_database_backuphistory @database_name = N'" + prefix + suffix + "';")),
            "the sweep deletes a gone scratch database's Linux backup file only where the checks write it (named after it in the backup folder; xp_delete_files from 2019, xp_delete_file before), "
            + "never NUL, another path or another name's, and forgets the backup history of every gone scratch database: deleted " + string.Join(" ", deleted));
    }

    private static void Catalog(Action<bool, string> check)
    {
        var catalog = ExplorerCatalog.Current;
        check(catalog.FolderIds.Count == 92 && catalog.Kinds.Count() == 75 && catalog.Kinds.Count(kind => kind.BigQuery) == 9 && catalog.CloudEditions.SetEquals([5, 6, 9, 11, 12]), "the embedded Object Explorer catalogue loads");
        var lists = SqlListings(catalog).Select(listing => listing.Query).ToHashSet();
        var queries = ExplorerQueries.All.Keys.Append("historyTable").Concat(AgentListings.ReaderLists).Concat(QueryStoreListings.Lists).Concat(Varia.Backend.BigQuery.BigQueryService.Lists).ToHashSet();
        check(queries.SetEquals(catalog.Queries) && lists.All(list => ExplorerQueries.All.ContainsKey(list) || AgentListings.ReaderLists.Contains(list) || QueryStoreListings.Lists.Contains(list) || Varia.Backend.BigQuery.BigQueryService.Lists.Contains(list))
            && ExplorerQueries.All.Keys.Concat(Varia.Backend.BigQuery.BigQueryService.Lists).All(lists.Contains),
            "every catalogue query is implemented and every implemented query is listed by a folder or a kind");
        check(catalog.Kinds.Any(kind => kind.HistoryLookup.Count > 0), "the history row's query is referenced through historyLookup");
        foreach (var cloud in new[] { false, true })
            for (var band = ExplorerCatalog.MinBand; band <= ExplorerCatalog.MaxBand; band++)
            {
                var profile = new ExplorerProfile(band, cloud);
                var served = catalog.FolderIds.Where(id => catalog.Served(id, profile)).ToList();
                check(served.All(id => catalog.Folder(id)!.Parent is not { } parent || served.Contains(parent)), "a served folder's parent is served (band " + band + (cloud ? ", cloud)" : ")"));
            }
        string Names(IEnumerable<string> ids) => string.Join(",", ids);
        check(catalog.Profile(12, 5, 16) == new ExplorerProfile(16, true) && catalog.Profile(12, 5) == new ExplorerProfile(12, true) && catalog.Profile(15, 9, 14) == new ExplorerProfile(15, true)
            && catalog.Profile(12, 3) == new ExplorerProfile(12, false) && catalog.Profile(16, 3, 13) == new ExplorerProfile(16, false) && catalog.Profile(17, 3, 16) == new ExplorerProfile(17, false)
            && catalog.Profile(12, 8, 16) == new ExplorerProfile(16, false, ManagedInstance: true) && catalog.Profile(16, 8, 16) == new ExplorerProfile(16, false, ManagedInstance: true)
            && new ServerProfile(12, "12.0.2000.8", 5, "sa", false, false, true, 16).Explorer(catalog) == new ExplorerProfile(16, true),
            "a server's band is its version's, raised to that of the catalog columns it has (Azure SQL Database and Managed Instance report 12)");
        var box12 = new ExplorerProfile(12, false);
        check(Names(catalog.StaticFolders("server", null, box12)) == "databases,serverSecurity,serverObjects,management"
            && Names(catalog.StaticFolders("server", null, new ExplorerProfile(13, false))) == "databases,serverSecurity,serverObjects,management,integrationServicesCatalogs"
            && Names(catalog.StaticFolders("server", null, new ExplorerProfile(16, true))) == "databases,integrationServicesCatalogs",
            "the server's folders, the SSIS Catalog's from SQL Server 2016; cloud editions browse only Databases and the SSIS Catalog");
        check(Names(catalog.Subfolders("tables", box12)) == "systemTables,fileTables" && Names(catalog.Subfolders("tables", new ExplorerProfile(14, false))) == "systemTables,fileTables,externalTables,graphTables"
            && Names(catalog.Subfolders("tables", new ExplorerProfile(16, false))) == "systemTables,fileTables,externalTables,graphTables,droppedLedgerTables",
            "Tables' subfolders follow the version band");
        check(!catalog.StaticFolders("database", null, box12).Contains("externalResources") && catalog.StaticFolders("database", null, new ExplorerProfile(13, false)).Contains("externalResources"),
            "External Resources appears from SQL Server 2016");
        check(Names(catalog.StaticFolders("table", "history", box12)) == "columns,indexes,statistics" && Names(catalog.StaticFolders("function", "inline", box12)) == "columns,parameters"
            && Names(catalog.StaticFolders("function", "scalar", box12)) == "parameters" && catalog.HasChildren("table", "systemVersioned", new ExplorerProfile(13, false)),
            "object folder sets follow the subtype");
        check(catalog.FolderOwnerKinds("columns").SequenceEqual(["table", "view", "function", "tableType"]) && catalog.FolderOwnerKinds("logins").SequenceEqual(["server"]),
            "folder owners come from the kinds' folder sets");
        var box16 = new ExplorerProfile(16, false);
        check(Names(catalog.GroupedDatabaseFolders(box16)) == "externalResources,programmability,queryStore,storage,databaseSecurity" && Names(catalog.SchemaGroupFolders(box16)) == "tables,views,synonyms,programmability"
            && Names(catalog.Subfolders("programmability", "schema", false, box16)) == "storedProcedures,functions,types,rules,defaults,sequences"
            && Names(catalog.Subfolders("programmability", "database", true, box16)) == "databaseTriggers,assemblies,planGuides"
            && Names(catalog.Subfolders("programmability", "database", false, box16)) == Names(catalog.Subfolders("programmability", box16))
            && Names(catalog.Subfolders("tables", "schema", false, box12)) == "systemTables,fileTables"
            && catalog.FolderOwnerKinds("tables").SequenceEqual(["database", "schema"]) && catalog.FolderOwnerKinds("databaseTriggers").SequenceEqual(["database"])
            && catalog.FolderOwnerKinds("securityPolicies").SequenceEqual(["database"]) && catalog.SchemaGroups.List == "schemaGroups" && catalog.SchemaGroups.Rows.SequenceEqual(["schema"])
            && catalog.FilterFor(catalog.Folder("tables")!, "schema").SequenceEqual(["name", "owner", "created"]) && catalog.FilterFor(catalog.Folder("tables")!, "database").Count == 4
            && !catalog.HasChildren("schema", null, box16),
            "Group by Schema: a grouped database keeps its database-scoped folders, a schema row has the schema-scoped ones (Programmability split between them), and a schema's folders offer no Schema filter");
        AgentCatalogChecks(catalog, check);
    }

    /// <summary>SQL Server Agent's node: served only where Agent runs, its children merged with the Job Activity Monitor singleton
    /// in SSMS order and gated by platform, each Agent role's share of them, and its error values.</summary>
    private static void AgentCatalogChecks(ExplorerCatalog catalog, Action<bool, string> check)
    {
        string Children(string kind, ExplorerProfile profile, AgentListings.Role role = AgentListings.Role.Sysadmin) =>
            string.Join(",", catalog.Children(kind, null, profile).Where(child => kind != "agent" || AgentListings.Reads(role, child)).Select(child => child.Folder ?? child.Singleton));
        var windows = new ServerProfile(17, null, 3, null, false, false, false, 17).Explorer(catalog);
        var linux = new ServerProfile(17, null, 3, null, false, false, false, 17, Linux: true).Explorer(catalog);
        var managed = new ServerProfile(12, null, 8, null, false, false, false, 16).Explorer(catalog);
        var express = new ServerProfile(17, null, 4, null, false, false, false, 17).Explorer(catalog);
        var azure = new ServerProfile(12, null, 5, null, false, false, false, 16).Explorer(catalog);
        check(windows.Agent == "windows" && linux.Agent == "linux" && managed.Agent == "managedInstance" && express.Agent is null && azure.Agent is null,
            "a server's Agent platform comes from the Agent catalogue (none on Express or the cloud editions)");
        check(Children("server", windows) == "databases,serverSecurity,serverObjects,management,integrationServicesCatalogs,agent" && Children("server", managed).EndsWith(",agent", StringComparison.Ordinal)
            && Children("server", express).Contains("management") && !Children("server", express).Contains("agent")
            && !Children("server", azure).Contains("management") && !Children("server", azure).Contains("agent")
            && catalog.HasChildren("agent", null, windows) && !catalog.HasChildren("agentJobActivity", null, windows),
            "the server lists Management on box/Express/MI (never Azure SQL DB) and the SQL Server Agent node after its folders only where Agent runs; Job Activity Monitor is a leaf");
        check(Children("agent", windows) == "agentJobs,agentJobActivity,agentAlerts,agentOperators,agentProxies,agentErrorLogs"
            && Children("agent", linux) == "agentJobs,agentJobActivity,agentOperators,agentProxies,agentErrorLogs"
            && Children("agent", managed) == "agentJobs,agentJobActivity,agentOperators,agentErrorLogs",
            "the Agent node's children follow SSMS's order and the platform gates (no alerts on Linux, no alerts or proxies on Managed Instance)");
        check(Children("agent", windows, AgentListings.Role.Operator) == "agentJobs,agentJobActivity,agentAlerts,agentOperators"
            && Children("agent", windows, AgentListings.Role.Reader) == "agentJobs,agentJobActivity" && Children("agent", windows, AgentListings.Role.User) == "agentJobs,agentJobActivity"
            && Children("agent", windows, AgentListings.Role.None) == "",
            "each Agent role sees its folders: sysadmin all, Operator jobs, alerts and operators, Reader and User jobs, no role nothing");
        check(string.Join(",", catalog.Subfolders("agentProxies", windows)) == "agentUnassignedProxies" && catalog.Folder("agentUnassignedProxies")!.AfterRows
            && !catalog.Served("agentUnassignedProxies", managed) && catalog.KindServed("agentJob", windows) && !catalog.KindServed("agentJob", express)
            && !catalog.KindServed("agentAlert", linux) && catalog.KindServed("login", express),
            "Unassigned Proxies follows the subsystem rows where proxies exist, and Agent kinds are refused where Agent does not run");
        check(ExplorerErrors.Classify(15281, 16, ErrorPhase.Statement) == "AGENT_DISABLED" && ExplorerErrors.Create("AGENT_DISABLED", "SQL Server Agent", null) is { Retryable: true } disabled
            && disabled.Message.Contains("sp_configure", StringComparison.Ordinal) && disabled.Message.Contains("mssql-conf", StringComparison.Ordinal)
            && ExplorerErrors.Create("PERMISSION_DENIED", "Jobs", null).Message == "You do not have permission to view Jobs."
            && AgentListings.NoRole is { Code: "PERMISSION_DENIED" } none && none.Message.Contains("SQLAgentUserRole", StringComparison.Ordinal)
            && AgentListings.Disabled.Code == "AGENT_DISABLED",
            "Agent XPs off (15281) is AGENT_DISABLED naming both ways to turn it on; the Agent node's no-role refusal has its own sentence and Create's permission text is unchanged");
        var context = new RowContext(catalog, windows, null, new ObjectRefDto("agent"));
        check(AgentListings.ErrorLog(context, 0, new DateTime(2026, 11, 18, 14, 20, 0)) is { Label: "Current - 2026-11-18 14:20", HasChildren: false } current && current.Ref.Object!.Name == "0"
            && AgentListings.ErrorLog(context, 3, null).Label == "Archive #3",
            "error logs are keyed by archive number and labelled Current or Archive #n with their date");
        // xp_enumerrorlogs sends its Date as text ("11/22/2026  21:44"): the label formats it as the Log File Viewer's Select logs does.
        check(AgentListings.ErrorLog(context, 0, "11/22/2026  21:44").Label == "Current - 2026-11-22 21:44"
            && AgentListings.ErrorLog(context, 2, "1/5/2026 9:03").Label == "Archive #2 - 2026-01-05 09:03"
            && AgentListings.ErrorLog(context, 1, "not a date").Label == "Archive #1"
            && ActionService.ErrorLogDate("11/22/2026  21:44") == "2026-11-22T21:44:00",
            "Error Logs labels parse xp_enumerrorlogs's text date through the Log File Viewer's formatter (ActionService.ErrorLogTime)");
    }

    /// <summary>Every node that lists rows: a folder with a query (its filters, gate and owner kinds), or a kind that lists rows
    /// after its static folders (no filters, its own kind as the owner). SQL Server's only: BigQuery's lists are REST listers
    /// (BigQueryExplorerChecks).</summary>
    private static IEnumerable<(string Node, string Query, IReadOnlyList<string> Filter, int? Since, IReadOnlyList<string> Owners)> Listings(ExplorerCatalog catalog) => SqlListings(catalog)
        .Where(listing => !Varia.Backend.BigQuery.BigQueryService.Lists.Contains(listing.Query));

    private static IEnumerable<(string Node, string Query, IReadOnlyList<string> Filter, int? Since, IReadOnlyList<string> Owners)> SqlListings(ExplorerCatalog catalog) =>
        catalog.FolderIds.Select(id => catalog.Folder(id)!).Where(folder => folder.List is not null)
            .Select(folder => (folder.Id, folder.List!, folder.Filter, folder.Since, catalog.FolderOwnerKinds(folder.Id)))
            .Concat(catalog.Kinds.Where(kind => kind.List is not null).Select(kind => (kind.Kind, kind.List!, (IReadOnlyList<string>)[], (int?)null, (IReadOnlyList<string>)[kind.Kind])))
            .Append(("database (grouped by schema)", catalog.SchemaGroups.List, (IReadOnlyList<string>)[], (int?)null, (IReadOnlyList<string>)["database"]));

    /// <summary>Renders every listed query for bands 12-17, both probe flags, every filter shape of its node and parent kind,
    /// and lints each rendering.</summary>
    internal static (int Renders, List<string> Problems) LintListings(ExplorerCatalog catalog, IReadOnlyDictionary<string, ExplorerQuery> queries)
    {
        var renders = 0;
        var problems = new List<string>();
        foreach (var listing in Listings(catalog))
        {
            // The Agent error logs list through AgentReader (AgentChecks lints them); Query Store views are static in QueryStoreListings.
            if (AgentListings.ReaderLists.Contains(listing.Query) || QueryStoreListings.Lists.Contains(listing.Query)) continue;
            var query = queries[listing.Query];
            string?[] parents = query.ChildFolder ? [.. listing.Owners] : [null];
            var shapes = new List<FilterShape> { default };
            foreach (var property in listing.Filter)
                foreach (var op in property == "created" ? new[] { "equals", "lessThan", "lessOrEqual", "greaterThan", "greaterOrEqual", "between", "notBetween" } : ["contains", "equals", "notContains"])
                    shapes.Add(property switch { "name" => new(Name: op), "schema" => new(Schema: op), "owner" => new(Owner: op), "category" => new(Category: op), _ => new(Created: op) });
            if (listing.Filter.Count > 1) shapes.Add(new(listing.Filter.Contains("name") ? "contains" : null, listing.Filter.Contains("schema") ? "equals" : null,
                listing.Filter.Contains("owner") ? "notContains" : null, listing.Filter.Contains("created") ? "between" : null, listing.Filter.Contains("category") ? "equals" : null));
            for (var band = ExplorerCatalog.MinBand; band <= ExplorerCatalog.MaxBand; band++)
            {
                if ((listing.Since ?? 0) > band) continue;
                foreach (var vector in new[] { false, true })
                    foreach (var parent in parents)
                        foreach (var shape in shapes)
                        {
                            var render = new SqlRender(band, vector, shape, parent);
                            string text;
                            try { text = query.Render(render); }
                            catch (Exception error) { problems.Add(listing.Node + " band " + band + ": " + error.Message); continue; }
                            renders++;
                            problems.AddRange(CatalogSql.Lint(text, render, list: true, query.ChecksAccess).Select(problem => listing.Node + " band " + band + " " + parent + " " + shape + ": " + problem));
                        }
            }
        }
        return (renders, problems);
    }

    private static void Sql(Action<bool, string> check)
    {
        var (renders, problems) = LintListings(ExplorerCatalog.Current, ExplorerQueries.All);
        for (var band = ExplorerCatalog.MinBand; band <= ExplorerCatalog.MaxBand; band++)
        {
            problems.AddRange(CatalogSql.Lint(ExplorerQueries.HistoryTable(new SqlRender(band)), new SqlRender(band), list: false, mayCheckAccess: false).Select(problem => "historyTable " + band + ": " + problem));
            renders++;
        }
        foreach (var band in new[] { 12, 13, 14, 15, 16, 17 })
            problems.AddRange(CatalogSql.Lint(ExplorerQueries.DatabaseState(new SqlRender(band)), new SqlRender(band), list: false, mayCheckAccess: true));
        problems.AddRange(CatalogSql.Lint(AgentListings.Access, new SqlRender(17), list: false, mayCheckAccess: false, AgentListings.AccessLiterals).Select(problem => "agent access: " + problem));
        check(CatalogSql.Text("owner", "notContains", "@fowner") == "owner IS NULL OR owner NOT LIKE N'%' + @fowner + N'%' ESCAPE N'\\'"
            && ExplorerQueries.All["tables"].Render(new SqlRender(16, Filter: new(Owner: "notContains"))).Contains("IS NULL OR ", StringComparison.Ordinal),
            "M3: Explorer notContains text filter preserves NULL values (such as NULL owners)");
        check(renders > 5000 && problems.Count == 0, "every query renders for bands 12-17, both probe flags, every filter shape and parent kind, and passes the lint ("
            + renders + " renders" + (problems.Count > 0 ? "; first problem: " + problems[0] : ")"));
        // The wrapper names @db only through QUOTENAME, and the prologue fixes the isolation level and lock timeout.
        var wrapper = CatalogSql.Prologue + CatalogSql.ModuleCall;
        check(wrapper.Contains("QUOTENAME(@db) + N'.sys.sp_executesql'") && wrapper.Split("@db").Length == 2 && CatalogSql.Lint(wrapper.Replace("@db", "@x"), new SqlRender(12), false, false).Count == 0
            && CatalogSql.Prologue.Contains("READ UNCOMMITTED") && CatalogSql.Prologue.Contains("LOCK_TIMEOUT 5000") && CatalogSql.Prologue.Contains("DEADLOCK_PRIORITY LOW"),
            "the scope wrapper passes the database name only through QUOTENAME");
        // The lint itself catches what it exists for.
        var lint = CatalogSql.Lint("SELECT OBJECT_NAME(o.object_id), t.temporal_type, 'x' FROM sys.objects AS o WHERE HAS_DBACCESS(o.name) = 1", new SqlRender(12), true, false);
        check(lint.Count == 5, "the SQL lint rejects metadata built-ins, gated columns below their band, literals, access checks and unpaged lists: " + string.Join("; ", lint));
        var columns = ExplorerQueries.All["columns"].Render(new SqlRender(12, false, default, "table"));
        check(!columns.Contains("is_hidden") && !columns.Contains("graph_type") && columns.Contains("CONVERT(bit, 0) = 1 AND CONVERT(int, NULL) IS NOT NULL"),
            "gated columns keep their predicates with the fallback substituted");
        check(!ExplorerQueries.All["constraints"].Render(new SqlRender(14, ParentKind: "table")).Contains("sys.edge_constraints")
            && ExplorerQueries.All["constraints"].Render(new SqlRender(15, ParentKind: "table")).Contains("sys.edge_constraints"), "the edge-constraint arm appears from SQL Server 2019");

        // D4a: the Logins listing reads the policy flags from sys.sql_logins (catalog views only) and keeps Disabled and Connect
        // denied apart, in the words logins.ts gives them.
        var logins = ExplorerQueries.All["logins"].Render(new SqlRender(16));
        var rules = Varia.Backend.Actions.ActionsCatalog.Current.Logins;
        check(logins.Contains("FROM sys.server_principals AS p LEFT JOIN sys.sql_logins AS l ON l.principal_id = p.principal_id", StringComparison.Ordinal)
            && logins.Contains("p.principal_id, p.type, l.is_policy_checked, l.is_expiration_checked", StringComparison.Ordinal) && !logins.Contains("LOGINPROPERTY", StringComparison.OrdinalIgnoreCase)
            && rules.StatusOf(false, false) is null && rules.StatusOf(true, false) == "disabled" && rules.StatusOf(false, true) == "noAccess" && rules.StatusOf(true, true) == "disabled",
            "the Logins listing joins sys.sql_logins for the policy flags, and a login denied permission to connect is noAccess, not disabled");
        check(rules.Detail("S ", false, false, true, true) == "SQL Server authentication · Password policy enforced · Password expiration enforced"
            && rules.Detail("G", true, true, false, false) == "Windows group · Disabled · Permission to connect denied" && rules.Detail("U", false, false, false, false) == "Windows user"
            && rules.Detail("C", false, true, false, false) == "Mapped to certificate · Permission to connect denied" && rules.Detail("K", true, false, false, false) == "Mapped to asymmetric key · Disabled"
            && rules.Detail("E", false, false, false, false) == "Microsoft Entra user or application" && rules.Detail("X", false, false, false, false) == "Microsoft Entra group"
            && rules.Detail("R", false, false, false, false) == "",
            "a login's detail names its kind, then Disabled and Permission to connect denied (both when both apply) and its password policy, in logins.ts's words");
    }

    private static void Labels(Action<bool, string> check)
    {
        var types = new (SqlTypeInfo Type, string Text)[]
        {
            (new("int", 4, 10, 0), "int"), (new("bigint", 8, 19, 0), "bigint"), (new("smallint", 2, 5, 0), "smallint"), (new("tinyint", 1, 3, 0), "tinyint"), (new("bit", 1, 1, 0), "bit"),
            (new("money", 8, 19, 4), "money"), (new("smallmoney", 4, 10, 4), "smallmoney"), (new("real", 4, 24, 0), "real"), (new("float", 8, 53, 0), "float"),
            (new("datetime", 8, 23, 3), "datetime"), (new("smalldatetime", 4, 16, 0), "smalldatetime"), (new("date", 3, 10, 0), "date"), (new("uniqueidentifier", 16), "uniqueidentifier"),
            (new("text", 16), "text"), (new("ntext", 16), "ntext"), (new("image", 16), "image"), (new("sql_variant", 8016), "sql_variant"), (new("timestamp", 8), "timestamp"),
            (new("sysname", 256), "sysname"), (new("xml", -1), "xml"), (new("hierarchyid", 892, IsAssembly: true), "hierarchyid"), (new("geography", -1, IsAssembly: true), "geography"),
            (new("geometry", -1, IsAssembly: true), "geometry"), (new("char", 10), "char(10)"), (new("varchar", 50), "varchar(50)"), (new("varchar", -1), "varchar(max)"),
            (new("nchar", 20), "nchar(10)"), (new("nvarchar", 100), "nvarchar(50)"), (new("nvarchar", 256), "nvarchar(128)"), (new("nvarchar", -1), "nvarchar(max)"),
            (new("binary", 16), "binary(16)"), (new("varbinary", -1), "varbinary(max)"), (new("decimal", 5, 8, 2), "decimal(8,2)"), (new("numeric", 9, 18, 0), "numeric(18,0)"),
            (new("datetime2", 8, 27, 7), "datetime2(7)"), (new("datetime2", 7, 23, 3), "datetime2(3)"), (new("time", 4, 12, 3), "time(3)"), (new("time", 3, 8, 0), "time(0)"),
            (new("datetimeoffset", 10, 34, 7), "datetimeoffset(7)"), (new("Name", 100, IsUserDefined: true, BaseName: "nvarchar"), "Name(nvarchar(50))"),
            (new("Amount", 9, 10, 2, IsUserDefined: true, BaseName: "decimal"), "Amount(decimal(10,2))"), (new("xml", -1, XmlDocument: true, XmlSchema: "dbo", XmlCollection: "Coll"), "XML(DOCUMENT dbo.Coll)"),
            (new("xml", -1, XmlSchema: "dbo", XmlCollection: "Coll"), "XML(CONTENT dbo.Coll)"), (new("Point", 20, IsUserDefined: true, IsAssembly: true), "Point"),
            (new("OrderLines", -1, IsUserDefined: true, IsTableType: true, TypeSchema: "Sales"), "Sales.OrderLines"), (new("vector", 20, VectorDimensions: 3), "vector(3)"),
            (new("vector", 20), "vector"), (new("json", -1), "json")
        };
        var wrong = types.Where(item => ExplorerLabels.TypeText(item.Type) != item.Text).Select(item => item.Text + " != " + ExplorerLabels.TypeText(item.Type)).ToList();
        check(types.Length >= 40 && wrong.Count == 0, "SSMS type text for " + types.Length + " column types: " + string.Join("; ", wrong));
        check(ExplorerLabels.ColumnSublabel(true, false, false, "int", false) == "(PK, int, not null)" && ExplorerLabels.ColumnSublabel(false, true, false, "int", true) == "(FK, int, null)"
            && ExplorerLabels.ColumnSublabel(true, true, false, "int", false) == "(PK, FK, int, not null)" && ExplorerLabels.ColumnSublabel(false, false, true, "money", true) == "(Computed, money, null)"
            && ExplorerLabels.ColumnSublabel(false, false, false, "Name(nvarchar(50))", false) == "(Name(nvarchar(50)), not null)", "column sublabels join PK, FK, Computed, the type and nullability");
        check(ExplorerLabels.IndexSublabel(1, true, false, null) == "(Clustered)" && ExplorerLabels.IndexSublabel(2, true, false, null) == "(Unique, Non-Clustered)"
            && ExplorerLabels.IndexSublabel(2, false, false, null) == "(Non-Unique, Non-Clustered)" && ExplorerLabels.IndexSublabel(3, false, true, null) == "(Primary XML)"
            && ExplorerLabels.IndexSublabel(3, false, false, null) == "(Secondary XML)" && ExplorerLabels.IndexSublabel(4, false, false, null) == "(Spatial)"
            && ExplorerLabels.IndexSublabel(5, false, false, null) == "(Clustered Columnstore)" && ExplorerLabels.IndexSublabel(6, false, false, null) == "(Non-Clustered Columnstore)"
            && ExplorerLabels.IndexSublabel(7, false, false, null) == "(Non-Clustered Hash)" && ExplorerLabels.IndexSublabel(9, false, false, "JSON") == "(Json)"
            && ExplorerLabels.IndexSublabel(8, false, false, "VECTOR_INDEX") == "(Vector Index)" && ExplorerLabels.IndexSubtype(5) == "clusteredColumnstore" && ExplorerLabels.IndexSubtype(9) == "other",
            "index sublabels for types 1-7, XML primary and secondary, and unknown types");
        var states = Enumerable.Range(0, 11).Where(state => state is not (8 or 9)).Select(state => ExplorerLabels.Database(state, 0, false, false, true)).ToList();
        check(string.Join("|", states.Select(item => item.Sublabel)) == "|(Restoring…)|(In Recovery)|(Recovery Pending)|(Suspect)|(Emergency)|(Offline)|(Copying)|(Offline)"
            && states[0] == (null, null, true) && states[5].HasChildren && states[5].Status is null && states.Where((_, index) => index is not (0 or 5)).All(item => item.Status == "unavailable" && !item.HasChildren),
            "database states: their text, unavailable status, and which expand");
        check(ExplorerLabels.Database(0, 0, true, false, true) == ("(Read-Only)", "readOnly", true) && ExplorerLabels.Database(0, 1, true, true, true) == ("(Standby / Read-Only, Single User)", "readOnly", true)
            && ExplorerLabels.Database(6, 2, true, false, true) == ("(Offline, Read-Only, Restricted User)", "unavailable", false) && ExplorerLabels.Database(0, 0, false, false, false) == (null, "noAccess", true)
            && ExplorerLabels.Database(6, 0, false, false, false) == ("(Offline)", "unavailable", false),
            "database sublabels combine state, read-only and user access in one pair of parentheses; no access is its own status and still expands, to explain why");
        check(ExplorerLabels.ParameterSublabel("int", false, false, false) == "(int, Input, No default)" && ExplorerLabels.ParameterSublabel("int", true, false, true) == "(int, Input/Output, Default)"
            && ExplorerLabels.ParameterSublabel("Sales.OrderLines", false, true, false) == "(Sales.OrderLines, Input, ReadOnly, No default)" && ExplorerLabels.ParameterSublabel("int", false, false, null) == "(int, Input)",
            "parameter sublabels: direction, ReadOnly, and the default token");
        check(ExplorerLabels.ReturnLabel("P", null) == "Returns integer" && ExplorerLabels.ReturnLabel("FN", "decimal(10,2)") == "Returns decimal(10,2)" && ExplorerLabels.ReturnLabel("IF", null) == "Returns Table"
            && ExplorerLabels.ReturnLabel("TF", null) == "Returns Table", "return rows of procedures, scalar and table-valued functions");
        check(ExplorerLabels.TableSublabel(2, 0, false) == "(System-Versioned)" && ExplorerLabels.TableSublabel(0, 2, false) == "(Updatable Ledger)" && ExplorerLabels.TableSublabel(0, 3, false) == "(Append-Only Ledger)"
            && ExplorerLabels.TableSublabel(0, 3, true) is null && ExplorerLabels.TableSublabel(1, 0, false) is null, "table sublabels for temporal and ledger tables; dropped ledger tables have none");
        check(ExplorerLabels.TableSubtype(2, 0, false, false, false, false, false, false) == "systemVersioned" && ExplorerLabels.TableSubtype(1, 0, false, false, false, false, false, false) == "history"
            && ExplorerLabels.TableSubtype(0, 2, false, false, false, false, false, false) == "updatableLedger" && ExplorerLabels.TableSubtype(0, 1, false, false, false, false, false, false) == "ledgerHistory"
            && ExplorerLabels.TableSubtype(0, 3, false, false, false, false, true, false) == "droppedLedger" && ExplorerLabels.TableSubtype(0, 0, true, false, false, false, false, false) == "graphNode"
            && ExplorerLabels.TableSubtype(0, 0, false, true, false, false, false, false) == "graphEdge" && ExplorerLabels.TableSubtype(0, 0, false, false, true, false, false, false) == "fileTable"
            && ExplorerLabels.TableSubtype(0, 0, false, false, false, true, false, false) == "external" && ExplorerLabels.TableSubtype(0, 0, false, false, false, false, false, true) == "system"
            && ExplorerLabels.TableSubtype(0, 0, false, false, false, false, false, false) is null, "table subtypes from the catalog flags");
        check(ExplorerLabels.Clip(new string('x', 400), ExplorerLabels.MaxLabel).Length == 300 && ExplorerLabels.Created(new DateTime(2026, 10, 9, 8, 7, 6)) == "2026-10-09T08:07:06",
            "labels are clipped to their limits and creation dates use one format");
    }

    private static void Header(Action<bool, string> check)
    {
        string Show(IReadOnlySet<string>? set) => set is null ? "null" : string.Join(",", set.Order(StringComparer.Ordinal));
        var cases = new (string? Definition, string Expected)[]
        {
            ("CREATE PROCEDURE dbo.p @a int = 1, @b nvarchar(10), @c int OUTPUT AS SELECT 1", "@a"),
            ("/* @x int = 1 */ CREATE PROC p -- @y = 2\n @a varchar(10) = 'x = 1, @z = 3', @b int AS SELECT 1", "@a"),
            ("/* a /* nested @n = 1 */ still */ CREATE PROC p @a int = 1 AS", "@a"),
            ("CREATE PROCEDURE [dbo].[my ]] proc] @a int = NULL, @b int AS", "@a"),
            ("CREATE PROCEDURE \"dbo\".\"p\" @a int, @b int AS", ""),
            ("CREATE PROC p @c CURSOR VARYING OUTPUT, @t dbo.TT READONLY, @o int = 5 OUT AS", "@o"),
            ("CREATE OR ALTER PROCEDURE p @a int = -1, @b money = $1.50, @c float = 1.5e-3 AS", "@a,@b,@c"),
            ("CREATE PROCEDURE p;2 @a int = 1 AS", "@a"),
            ("ALTER PROC p @a int=1 WITH RECOMPILE AS", "@a"),
            ("CREATE FUNCTION dbo.f (@a int = 1, @b decimal(10, 2)) RETURNS int AS BEGIN RETURN 1 END", "@a"),
            ("CREATE FUNCTION dbo.f() RETURNS TABLE AS RETURN SELECT 1 AS x", ""),
            ("CREATE PROC p @x xml(CONTENT dbo.c) = NULL, @n nvarchar(max) = N'it''s' AS", "@n,@x"),
            ("CREATE PROCEDURE p @a int NOT NULL = 1 WITH NATIVE_COMPILATION, SCHEMABINDING AS BEGIN ATOMIC WITH (TRANSACTION ISOLATION LEVEL = SNAPSHOT, LANGUAGE = N'English') END", "@a"),
            ("create procedure p @A int = 0x1F for replication as", "@A"),
            ("SELECT 1", "null"), (null, "null"), ("CREATE PROC p /* unterminated", "null"), ("CREATE PROC p @a int = AS", "null"), ("CREATE VIEW v AS SELECT 1", "null")
        };
        var wrong = cases.Where(item => Show(ModuleHeader.ParameterDefaults(item.Definition)) != item.Expected)
            .Select(item => (item.Definition ?? "null") + " => " + Show(ModuleHeader.ParameterDefaults(item.Definition))).ToList();
        check(wrong.Count == 0, "module headers: defaults found past strings, comments, quoted names, OUTPUT, READONLY, VARYING, CREATE OR ALTER and ;n; surprises give null: " + string.Join(" | ", wrong));
        var many = "CREATE PROC p " + string.Join(", ", Enumerable.Range(0, 2101).Select(i => "@p" + i + " int")) + " AS";
        check(ModuleHeader.ParameterDefaults(many) is null, "more than 2,100 parameters is a surprise");
        // Each default as written, for Peek's Parameters list: a sign kept with its number, a string with its quotes.
        var texts = ModuleHeader.ParameterDefaultTexts("CREATE OR ALTER PROCEDURE p @a int = -1, @b money = $1.50, @n nvarchar(max) = N'it''s', @x xml(CONTENT dbo.c) = NULL, @o int = 5 OUT, @c int AS");
        check(texts is not null && texts.Count == 5 && texts["@a"] == "-1" && texts["@b"] == "$1.50" && texts["@n"] == "N'it''s'" && texts["@x"] == "NULL" && texts["@o"] == "5"
            && !texts.ContainsKey("@c") && ModuleHeader.ParameterDefaultTexts("SELECT 1") is null,
            "module headers give each declared parameter's default text as written: " + (texts is null ? "null" : string.Join(" | ", texts.Select(pair => pair.Key + "=" + pair.Value))));
        const string caseDistinct = "CREATE PROC p @x int = 1, @X int, @y int = 2, @Y int = 3 AS SELECT 1";
        var optional = ModuleHeader.ParameterDefaults(caseDistinct);
        var values = ModuleHeader.ParameterDefaultTexts(caseDistinct);
        check(optional is not null && optional.SetEquals(["@x", "@y", "@Y"]) && !optional.Contains("@X")
            && values is not null && !values.ContainsKey("@X") && values["@y"] == "2" && values["@Y"] == "3",
            "case-distinct catalog parameters keep independent optional flags and default values");
        // A Turkish server collation tells @i and @I apart (I lowers to ı), so they must not merge as .NET's case folding would.
        const string turkish = "CREATE PROC p @i int = 1, @I int AS SELECT 1";
        var turkishOptional = ModuleHeader.ParameterDefaults(turkish);
        var turkishValues = ModuleHeader.ParameterDefaultTexts(turkish);
        check(turkishOptional is not null && turkishOptional.SetEquals(["@i"]) && !turkishOptional.Contains("@I")
            && turkishValues is not null && turkishValues.Count == 1 && turkishValues["@i"] == "1",
            "a Turkish server's @i and @I keep separate defaults");
        // A "quoted" default (a string under QUOTED_IDENTIFIER OFF) keeps the others, and a native module's NOT NULL is passed over.
        var quoted = ModuleHeader.ParameterDefaultTexts("CREATE PROCEDURE p @s varchar(10) = \"abc\", @n int NOT NULL = 1, @b nvarchar(5) = [x] AS");
        check(quoted is not null && quoted["@s"] == "\"abc\"" && quoted["@n"] == "1" && quoted["@b"] == "[x]",
            "a quoted default is read as written, and does not lose its module's other defaults: " + (quoted is null ? "null" : string.Join(" | ", quoted.Select(pair => pair.Key + "=" + pair.Value))));
    }

    private static void Errors(Action<bool, string> check)
    {
        var expected = new (int Number, byte Class, ErrorPhase Phase, string Code)[]
        {
            (229, 14, ErrorPhase.Statement, "PERMISSION_DENIED"), (230, 14, ErrorPhase.Statement, "PERMISSION_DENIED"), (262, 14, ErrorPhase.Statement, "PERMISSION_DENIED"),
            (297, 16, ErrorPhase.Statement, "PERMISSION_DENIED"), (300, 14, ErrorPhase.Statement, "PERMISSION_DENIED"), (916, 14, ErrorPhase.Scope, "NO_DB_ACCESS"),
            (4060, 11, ErrorPhase.Statement, "NO_DB_ACCESS"), (922, 14, ErrorPhase.Scope, "DATABASE_UNAVAILABLE"), (924, 14, ErrorPhase.Scope, "DATABASE_UNAVAILABLE"),
            (926, 14, ErrorPhase.Scope, "DATABASE_UNAVAILABLE"), (927, 14, ErrorPhase.Scope, "DATABASE_UNAVAILABLE"), (942, 14, ErrorPhase.Scope, "DATABASE_UNAVAILABLE"),
            (945, 14, ErrorPhase.Scope, "DATABASE_UNAVAILABLE"), (952, 16, ErrorPhase.Scope, "DATABASE_UNAVAILABLE"), (976, 14, ErrorPhase.Scope, "DATABASE_UNAVAILABLE"),
            (978, 14, ErrorPhase.Scope, "DATABASE_UNAVAILABLE"), (911, 16, ErrorPhase.Scope, "NOT_FOUND"), (2812, 16, ErrorPhase.Scope, "NOT_FOUND"), (2812, 16, ErrorPhase.Statement, "SQL_ERROR"),
            (1222, 16, ErrorPhase.Statement, "BLOCKED"), (1205, 13, ErrorPhase.Statement, "BLOCKED"), (-2, 11, ErrorPhase.Statement, "TIMEOUT"), (-1, 20, ErrorPhase.Statement, "CONNECTION_LOST"),
            (2, 20, ErrorPhase.Statement, "CONNECTION_LOST"), (53, 20, ErrorPhase.Statement, "CONNECTION_LOST"), (64, 20, ErrorPhase.Statement, "CONNECTION_LOST"),
            (121, 20, ErrorPhase.Statement, "CONNECTION_LOST"), (233, 20, ErrorPhase.Statement, "CONNECTION_LOST"), (10053, 20, ErrorPhase.Statement, "CONNECTION_LOST"),
            (10054, 20, ErrorPhase.Statement, "CONNECTION_LOST"), (10060, 20, ErrorPhase.Statement, "CONNECTION_LOST"), (596, 21, ErrorPhase.Statement, "CONNECTION_LOST"),
            (208, 16, ErrorPhase.Statement, "SQL_ERROR")
        };
        var wrong = expected.Where(item => ExplorerErrors.Classify(item.Number, item.Class, item.Phase) != item.Code).Select(item => item.Number + " " + item.Phase).ToList();
        check(wrong.Count == 0, "SQL error numbers map to Object Explorer codes by phase: " + string.Join(", ", wrong));
        var notFound = ExplorerErrors.Create("NOT_FOUND", "dbo.Orders", "Sales");
        var denied = ExplorerErrors.Create("PERMISSION_DENIED", "dbo.Orders", "Sales", 229);
        var level = PeekSql.Level("table", new SqlRender(16), null, usedBy: true);
        var dependencies = ExplorerErrors.DependencyRead(denied, "dbo.Orders", level);
        check(dependencies is { Code: "PERMISSION_DENIED", Retryable: true }
            && dependencies.Message.Contains("dependencies for dbo.Orders", StringComparison.Ordinal)
            && dependencies.Message.Contains("SELECT on sys.sql_expression_dependencies", StringComparison.Ordinal)
            && dependencies.Message.Contains("VIEW DEFINITION on the database", StringComparison.Ordinal)
            && denied.Message == "You do not have permission to view dbo.Orders."
            && ExplorerErrors.DependencyRead(notFound, "dbo.Orders", level) == notFound,
            "A dependency permission failure names the catalog rights without changing ordinary denials or missing objects");
        var synonym = PeekSql.Level("synonym", new SqlRender(16), null, usedBy: false);
        check(!ExplorerErrors.DependencyRead(denied, "dbo.Synonym", synonym).Message.Contains("sys.sql_expression_dependencies", StringComparison.Ordinal),
            "A listing that does not read the expression catalog does not request access to it");
        var sql = ExplorerErrors.Create("SQL_ERROR", "Tables", "Sales", 50000, new string('x', 600));
        var unavailable = ExplorerErrors.Create("DATABASE_UNAVAILABLE", "Tables", "Sales", 942, "Database 'Sales' cannot be opened because it is offline.");
        check(notFound is { Retryable: false, Action: "refreshParent", Message: "dbo.Orders no longer exists." } && sql.Message.StartsWith("Msg 50000: xxx") && sql.Message.Length == 512 && sql.Retryable
            && unavailable.Message == "Database Sales is not available (Database 'Sales' cannot be opened because it is offline.)." && !ExplorerErrors.Create("NO_DB_ACCESS", "Tables", "Sales").Retryable,
            "error values carry a bounded message, retryability and the refresh-parent action");
    }

    private static void Cursors(Action<bool, string> check)
    {
        var names = new[] { "a", "]", "x\u0001y", "emoji 🐟", new string('n', 128), "lone \ud800 surrogate", "Ünïcødé表", "50%_off" };
        var roundTrips = names.All(name => ExplorerCursor.Parse(ExplorerCursor.Encode("tables", new(name, names[^1], null)), "tables", Keyset.SchemaName) == new CursorKey(name, names[^1], null)
            && ExplorerCursor.Parse(ExplorerCursor.Encode("logins", new(name, null, null)), "logins", Keyset.Name) == new CursorKey(name, null, null));
        var longest = ExplorerCursor.Encode("tableValuedFunctions", new(new string('￿', 128), new string('￿', 128), null));
        check(roundTrips && ExplorerCursor.Parse(ExplorerCursor.Encode("columns", new(null, null, 0)), "columns", Keyset.Ordinal) == new CursorKey(null, null, 0)
            && ExplorerCursor.Parse(ExplorerCursor.Encode("columns", new(null, null, int.MaxValue)), "columns", Keyset.Ordinal).Kn == int.MaxValue && longest.Length < 720,
            "cursors round-trip any sysname exactly, and the longest stays under 720 characters");
        bool Rejected(string cursor, string query, Keyset keyset)
        {
            try { ExplorerCursor.Parse(cursor, query, keyset); return false; }
            catch (RequestException error) { return error.Code == "INVALID_PARAMS"; }
        }
        var valid = ExplorerCursor.Encode("tables", new("dbo", "Orders", null));
        var payload = valid["v1.tables.".Length..];
        string Raw(params byte[] bytes) => "v1.columns." + Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        var ids = new long[] { 0, 1, 2147483648, long.MaxValue };
        string Id(params byte[] bytes) => "v1.ssisPackages." + Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        // Tag 4, a bare bigint id, is retired: every list pages by name, so no keyset takes it and nothing encodes it.
        var id = Id(4, 7, 0, 0, 0, 0, 0, 0, 0);
        bool Unencodable(CursorKey key)
        {
            try { ExplorerCursor.Encode("ssisPackages", key); return false; }
            catch (InvalidOperationException) { return true; }
        }
        check(Enum.GetValues<Keyset>().All(keyset => Rejected(id, "ssisPackages", keyset)) && Unencodable(new(null, null, null, 7)),
            "a bare id cursor (the retired tag 4) fits no keyset, and an id key without a name cannot be encoded");
        // Keyset.NameId: an SSIS package's name (nvarchar(260), longer than a sysname key) and its package_id.
        var packageNames = new[] { "a", "Daily.dtsx", new string('\uffff', 260), "lone \ud800 surrogate.dtsx", "Ünïcødé表.dtsx" };
        var longestPackage = ExplorerCursor.Encode("ssisPackages", new(new string('\uffff', 260), null, null, long.MaxValue));
        check(packageNames.All(name => ids.All(key => ExplorerCursor.Parse(ExplorerCursor.Encode("ssisPackages", new(name, null, null, key)), "ssisPackages", Keyset.NameId) == new CursorKey(name, null, null, key)))
            && longestPackage.Length == "v1.ssisPackages.".Length + 708 && longestPackage.Length <= ExplorerCursor.MaxLength,
            "name-and-id cursors round-trip any package name up to 260 characters with any id, the longest in 724 characters");
        string NameId(int length, int units, long key)
        {
            var bytes = new List<byte> { 5, (byte)length, (byte)(length >> 8) };
            for (var i = 0; i < units; i++) bytes.AddRange([65, 0]);
            var buffer = new byte[8];
            System.Buffers.Binary.BinaryPrimitives.WriteInt64LittleEndian(buffer, key);
            bytes.AddRange(buffer);
            return Id([.. bytes]);
        }
        var named = ExplorerCursor.Encode("ssisPackages", new("Daily.dtsx", null, null, 7));
        check(!Rejected(NameId(3, 3, 7), "ssisPackages", Keyset.NameId) && Rejected(NameId(0, 0, 7), "ssisPackages", Keyset.NameId) && Rejected(NameId(261, 261, 7), "ssisPackages", Keyset.NameId)
            && Rejected(NameId(3, 2, 7), "ssisPackages", Keyset.NameId) && Rejected(NameId(3, 4, 7), "ssisPackages", Keyset.NameId) && Rejected(NameId(3, 3, -1), "ssisPackages", Keyset.NameId)
            && Rejected(named, "ssisPackages", Keyset.Ordinal) && Rejected(named, "ssisPackages", Keyset.Name) && Rejected(named, "ssisPackages", Keyset.SchemaName)
            && Rejected(ExplorerCursor.Encode("ssisPackages", new("Daily.dtsx", null, null)), "ssisPackages", Keyset.NameId),
            "empty, overlong, short, long, negative-id and other-keyset name-and-id cursors are rejected, and no other keyset's cursor fits it");
        check(Rejected(valid, "views", Keyset.SchemaName) && Rejected(valid, "tables", Keyset.Name) && Rejected("v2.tables." + payload, "tables", Keyset.SchemaName)
            && Rejected("v1.tables." + payload[..^2] + "+/", "tables", Keyset.SchemaName) && Rejected("v1.tables." + new string('A', 1601), "tables", Keyset.SchemaName)
            && Rejected("v1.tables.", "tables", Keyset.SchemaName) && Rejected("v1.tables." + payload + "AAAA", "tables", Keyset.SchemaName)
            && Rejected(Raw(3, 0xff, 0xff, 0xff, 0xff), "columns", Keyset.Ordinal) && Rejected(Raw(3, 1, 0, 0), "columns", Keyset.Ordinal)
            && Rejected(Raw(1, 129), "columns", Keyset.Name) && Rejected(Raw(1, 0), "columns", Keyset.Name) && Rejected(Raw(1, 2, 65, 0), "columns", Keyset.Name),
            "tampered, oversized, wrong-query, wrong-shape, non-base64url and out-of-range cursors are rejected");
    }

    /// <summary>Every listing's order: rows by name (schema, then name) as SSMS lists them, in the order its keyset pages by,
    /// except the lists SSMS keeps in the object's own order. The ORDER BY and the keyset predicate name the same keys.</summary>
    private static void Ordering(Action<bool, string> check)
    {
        var problems = new List<string>();
        // Columns and Parameters keep the object's order (column_id, parameter_id), as SSMS does.
        string[] objectOrder = ["columns", "parameters"];
        foreach (var (id, query) in ExplorerQueries.All)
        {
            var text = query.Render(new SqlRender(16, ParentKind: query.ChildFolder ? "table" : null));
            var keys = string.Join(", ", query.Keys);
            var predicate = query.Keyset switch
            {
                Keyset.Name => "(@k1 IS NULL OR " + query.Keys[0] + " > @k1)",
                Keyset.SchemaName => "(@k1 IS NULL OR " + query.Keys[0] + " > @k1 OR (" + query.Keys[0] + " = @k1 AND " + query.Keys[1] + " > @k2))",
                Keyset.NameId => "(@kb IS NULL OR " + query.Keys[0] + " > @k1 OR (" + query.Keys[0] + " = @k1 AND " + query.Keys[1] + " > @kb))",
                _ => query.Keys[0] + " > ISNULL(@kn, 0)"
            };
            var ordered = query.Candidates is null
                ? text.Contains(predicate, StringComparison.Ordinal) && text.EndsWith(" ORDER BY " + keys + ";", StringComparison.Ordinal)
                : text.Contains("(@k1 IS NULL OR s.name > @k1 OR (s.name = @k1 AND o.name > @k2))", StringComparison.Ordinal) && text.Contains(" ORDER BY s.name, o.name)", StringComparison.Ordinal)
                    && text.EndsWith(" ORDER BY k.k1, k.k2;", StringComparison.Ordinal) && keys == "s.name, t.name";
            if (!ordered) problems.Add(id + " does not order by its keyset (" + keys + ")");
            var byObject = query.Keyset == Keyset.Ordinal;
            if (byObject != objectOrder.Contains(id)) problems.Add(id + (byObject ? " keeps an ordinal order" : " does not keep the object's order"));
            // Rows by name: the first key is the name the row shows (a schema-scoped row's schema, then its name), unless the
            // listing sorts by label (Proxies' subsystems).
            var nameKey = query.Keys[0].EndsWith(".name", StringComparison.Ordinal) && (query.Keyset != Keyset.SchemaName || query.Keys[0] == "s.name" || id == "agentJobs");
            if (!byObject && !nameKey && !query.LabelOrder) problems.Add(id + " is not ordered by name: " + keys);
        }
        check(problems.Count == 0, "every listing orders by name, (schema, name) or label, the way its keyset pages, but Columns and Parameters (the object's order): " + string.Join("; ", problems));

        var packages = ExplorerQueries.All["ssisPackages"];
        var packageText = packages.Render(new SqlRender(16));
        check(packages.Keyset == Keyset.NameId && packages.Keys.SequenceEqual(["pk.name", "pk.package_id"])
            && packageText.Contains("WHERE pk.project_id = @owner_id AND (@kb IS NULL OR pk.name > @k1 OR (pk.name = @k1 AND pk.package_id > @kb)) ORDER BY pk.name, pk.package_id;", StringComparison.Ordinal),
            "an SSIS project's Packages list by name, then package_id, and page by both: " + packageText);
        var subsystems = ExplorerQueries.All["agentProxySubsystems"];
        var labels = Varia.Backend.Agent.AgentCatalog.Current.SubsystemLabels.Where(pair => pair.Key != "TSQL")
            .Select(pair => new ExplorerNode(new NodeRefDto("object", new ObjectRefDto("agentProxySubsystem", Name: pair.Key)), pair.Value, "folder", true))
            .OrderBy(node => node.Ref.Object!.Name, StringComparer.OrdinalIgnoreCase).ToList();
        var sorted = ExplorerQuery.ByLabel(labels).Select(node => node.Label).ToList();
        check(subsystems.LabelOrder && ExplorerQueries.All.Values.Count(query => query.LabelOrder) == 1
            && sorted.SequenceEqual(["Operating system (CmdExec)", "PowerShell", "Replication Distributor", "Replication Merge", "Replication Queue Reader", "Replication Snapshot",
                "Replication Transaction-Log Reader", "SQL Server Analysis Services Command", "SQL Server Analysis Services Query", "SQL Server Integration Services Package"])
            && ExplorerQuery.ByLabel([.. new[] { "b", "B", "a", "A" }.Select(label => labels[0] with { Label = label })]).Select(node => node.Label).SequenceEqual(["A", "a", "B", "b"]),
            "Proxies list their subsystems by SSMS's step-type labels, case-insensitively, not by subsystem key: " + string.Join(", ", sorted));
    }

    private static ExplorerChildrenArgs Args(NodeRefDto node, string? subtype = null, string? cursor = null, int? pageSize = null, ExplorerFilterDto? filter = null, string? requestId = null) =>
        new(Guid.NewGuid().ToString(), requestId ?? Guid.NewGuid().ToString(), node, subtype, cursor, pageSize, filter);
    private static NodeRefDto Object(ObjectRefDto value) => new("object", value);
    private static NodeRefDto Folder(ObjectRefDto owner, string folder) => new("folder", Owner: owner, Folder: folder);

    private static void Refs(Action<bool, string> check)
    {
        var catalog = ExplorerCatalog.Current;
        bool Valid(ExplorerChildrenArgs args)
        {
            try { ExplorerRefs.Validate(args, catalog); return true; }
            catch (RequestException error) when (error.Code == "INVALID_PARAMS") { return false; }
        }
        var table = new ObjectRefDto("table", "Sales", "dbo", "Orders");
        var minimal = new[]
        {
            new ObjectRefDto("server"), new ObjectRefDto("login", Name: "sa"), new ObjectRefDto("database", Name: "Sales"), new ObjectRefDto("user", "Sales", Name: "dbo"), table,
            new ObjectRefDto("column", "Sales", Name: "Id", Parent: new ParentRefDto("table", "dbo", "Orders")), new ObjectRefDto("returnValue", "Sales", Parent: new ParentRefDto("procedure", "dbo", "p"))
        };
        check(minimal.All(item => Valid(Args(Object(item)))) && Valid(Args(Folder(table, "columns"))) && Valid(Args(Folder(new ObjectRefDto("database", Name: " "), "tables")))
            && Valid(Args(Folder(new ObjectRefDto("server"), "logins"), pageSize: 2000, filter: new(Name: new("contains", "x"), Created: new("between", "1753-01-01", "9999-12-31")))),
            "each scope's minimal ref is accepted, names are used verbatim (a space is a name)");
        var invalid = new (string Name, ExplorerChildrenArgs Args)[]
        {
            ("server with a name", Args(Object(new ObjectRefDto("server", Name: "x")))),
            ("database without a name", Args(Object(new ObjectRefDto("database")))),
            ("table without a schema", Args(Object(table with { Schema = null }))),
            ("table with a parent", Args(Object(table with { Parent = new("table", "dbo", "x") }))),
            ("column with a schema", Args(Object(new ObjectRefDto("column", "Sales", "dbo", "Id", new ParentRefDto("table", "dbo", "Orders"))))),
            ("column below a procedure", Args(Object(new ObjectRefDto("column", "Sales", Name: "Id", Parent: new ParentRefDto("procedure", "dbo", "p"))))),
            ("returnValue with a name", Args(Object(new ObjectRefDto("returnValue", "Sales", Name: "x", Parent: new ParentRefDto("procedure", "dbo", "p"))))),
            ("129 characters", Args(Object(table with { Name = new string('x', 129) }))),
            ("an empty name", Args(Object(table with { Name = "" }))),
            ("NUL", Args(Object(table with { Schema = "a\0b" }))),
            ("unknown kind", Args(Object(new ObjectRefDto("folder")))),
            ("unknown node type", Args(new NodeRefDto("other", table))),
            ("object and owner", Args(new NodeRefDto("object", table, table))),
            ("unknown folder", Args(Folder(table, "endpoints"))),
            ("folder below the wrong owner", Args(Folder(table, "logins"))),
            ("parameters below a table", Args(Folder(table, "parameters"))),
            ("subtype on a folder", Args(Folder(table, "columns"), subtype: "history")),
            ("subtype of another kind", Args(Object(table), subtype: "inline")),
            ("page size 0", Args(Folder(table, "columns"), pageSize: 0)),
            ("page size 2001", Args(Folder(table, "columns"), pageSize: 2001)),
            ("cursor of another folder", Args(Folder(table, "columns"), cursor: ExplorerCursor.Encode("keys", new("a", null, null)))),
            ("cursor on an object", Args(Object(table), cursor: ExplorerCursor.Encode("tables", new("a", "b", null)))),
            ("filter not allowed", Args(Folder(new ObjectRefDto("server"), "logins"), filter: new(Schema: new("equals", "dbo")))),
            ("filter on a static folder", Args(Folder(new ObjectRefDto("database", Name: "Sales"), "programmability"), filter: new(Name: new("equals", "x")))),
            ("empty filter", Args(Folder(new ObjectRefDto("server"), "logins"), filter: new())),
            ("unknown operator", Args(Folder(new ObjectRefDto("server"), "logins"), filter: new(Name: new("startsWith", "x")))),
            ("empty filter value", Args(Folder(new ObjectRefDto("server"), "logins"), filter: new(Name: new("equals", "")))),
            ("between without value2", Args(Folder(new ObjectRefDto("server"), "logins"), filter: new(Created: new("between", "2020-01-01")))),
            ("value2 on equals", Args(Folder(new ObjectRefDto("server"), "logins"), filter: new(Created: new("equals", "2020-01-01", "2020-01-02")))),
            ("value2 before value", Args(Folder(new ObjectRefDto("server"), "logins"), filter: new(Created: new("between", "2020-01-02", "2020-01-01")))),
            ("date before 1753", Args(Folder(new ObjectRefDto("server"), "logins"), filter: new(Created: new("equals", "1752-12-31")))),
            ("date format", Args(Folder(new ObjectRefDto("server"), "logins"), filter: new(Created: new("equals", "2020-1-1")))),
            ("impossible date", Args(Folder(new ObjectRefDto("server"), "logins"), filter: new(Created: new("equals", "2021-02-29")))),
            ("connection id", Args(Object(table)) with { ConnectionId = "x" }),
            ("request id", Args(Object(table)) with { RequestId = "x" })
        };
        var sales = new ObjectRefDto("database", Name: "Sales");
        var dbo = new ObjectRefDto("schema", "Sales", Name: "dbo");
        invalid =
        [
            .. invalid,
            ("groupBySchema false", Args(Object(sales)) with { GroupBySchema = false }),
            ("groupBySchema on the server", Args(Object(new ObjectRefDto("server"))) with { GroupBySchema = true }),
            ("groupBySchema on a schema", Args(Object(dbo)) with { GroupBySchema = true }),
            ("groupBySchema below a schema", Args(Folder(dbo, "tables")) with { GroupBySchema = true }),
            ("groupBySchema below a table", Args(Folder(table, "columns")) with { GroupBySchema = true }),
            ("database triggers below a schema", Args(Folder(dbo, "databaseTriggers"))),
            ("security policies below a schema", Args(Folder(dbo, "securityPolicies"))),
            ("a schema filter below a schema", Args(Folder(dbo, "tables"), filter: new(Schema: new("equals", "dbo")))),
            ("a database's own cursor while grouped", Args(Object(sales), cursor: ExplorerCursor.Encode("tables", new("a", "b", null))) with { GroupBySchema = true }),
            ("a schema groups cursor while not grouped", Args(Object(sales), cursor: ExplorerCursor.Encode("schemaGroups", new("a", null, null))))
        ];
        var accepted = invalid.Where(item => Valid(item.Args)).Select(item => item.Name).ToList();
        check(accepted.Count == 0, "invalid refs, folders, subtypes, cursors, page sizes, filters and Group by Schema flags are rejected: " + string.Join(", ", accepted));
        var grouped = ExplorerRefs.Validate(Args(Object(sales), cursor: ExplorerCursor.Encode("schemaGroups", new("a", null, null))) with { GroupBySchema = true }, catalog);
        var below = ExplorerRefs.Validate(Args(Folder(dbo, "tables"), filter: new(Name: new("contains", "Ord"))), catalog);
        var plain = ExplorerRefs.Validate(Args(Folder(dbo, "systemStoredProcedures")), catalog);
        var programmabilityGrouped = ExplorerRefs.Validate(Args(Folder(sales, "programmability")) with { GroupBySchema = true }, catalog);
        var values = ExplorerService.Parameters(below, null, true);
        check(grouped is { Grouped: true, List: "schemaGroups", Database: "Sales" } && below is { Grouped: false, List: "tables", Database: "Sales" }
            && below.Filter == new ExplorerFilterDto(Name: new("contains", "Ord"), Schema: new("equals", "dbo")) && plain.Filter == new ExplorerFilterDto(Schema: new("equals", "dbo"))
            && FilterShape.From(below.Filter) == new FilterShape("contains", "equals") && values.Schema == "dbo" && values.Name == "Ord" && programmabilityGrouped.Grouped
            && Valid(Args(Folder(sales, "tables")) with { GroupBySchema = true }) && Valid(Args(Object(dbo))),
            "a grouped database lists schemaGroups, and a folder below a schema row lists that schema's objects through an equals filter on it, besides the user's (verbatim, never escaped)");
        var request = ExplorerRefs.Validate(Args(Folder(new ObjectRefDto("database", Name: "Sales"), "graphTables")), catalog);
        bool Served(ExplorerProfile profile)
        {
            try { ExplorerRefs.CheckServed(request, catalog, profile); return true; }
            catch (RequestException) { return false; }
        }
        check(!Served(new(13, false)) && Served(new(14, false)) && Served(new(16, true)) && request.Database == "Sales", "folders are checked against the server's version band");
        var cloudSecurity = ExplorerRefs.Validate(Args(Folder(new ObjectRefDto("server"), "logins")), catalog);
        try { ExplorerRefs.CheckServed(cloudSecurity, catalog, new(16, true)); check(false, "a box-only folder is refused on a cloud edition"); }
        catch (RequestException error) { check(error.Code == "INVALID_PARAMS", "a box-only folder is refused on a cloud edition"); }
    }

    /// <summary>The embedded catalogue with changes, for the mechanisms no shipped kind uses yet (the SSIS kinds arrive in S1b).</summary>
    internal static ExplorerCatalog Variant(Action<JsonObject> change)
    {
        using var stream = typeof(ExplorerCatalog).Assembly.GetManifestResourceStream("Varia.Backend.Explorer.explorer-catalog.json")!;
        var json = JsonNode.Parse(stream)!.AsObject();
        change(json);
        return ExplorerCatalog.Parse(new MemoryStream(Encoding.UTF8.GetBytes(json.ToJsonString())));
    }

    internal static void SetKind(JsonObject catalog, string kind, params (string Field, JsonNode? Value)[] fields)
    {
        var item = catalog["kinds"]!.AsArray().Single(entry => (string?)entry!["kind"] == kind)!.AsObject();
        foreach (var (field, value) in fields) item[field] = value;
    }

    /// <summary>A listing paged by name and a bigint id past int's range: every object of the database (names repeat across
    /// schemas, so the id breaks ties), labelled by its id.</summary>
    internal static readonly ExplorerQuery Ids = new()
    {
        Id = "testIds", Scope = QueryScope.Database, Keyset = Keyset.NameId, From = _ => "sys.all_objects AS o", Keys = ["o.name", "CONVERT(bigint, o.object_id) + 4294967296"], Select = _ => "o.name",
        Map = row => ExplorerQueries.Node(row.Context, new ObjectRefDto("schema", row.Context.Database, Name: row.S(0)), row.KeyId(1).ToString(CultureInfo.InvariantCulture))
    };

    /// <summary>One row whose label is the owner parameters the listing received: @object_name, @object_schema, @ssis_folder
    /// and @ssis_project, joined by '|' with '-' for NULL.</summary>
    internal static ExplorerQuery Echo(QueryScope scope) => new()
    {
        Id = "testEcho" + scope, Scope = scope, Keyset = Keyset.Ordinal, From = _ => "(SELECT 1 AS id) AS e", Keys = ["e.id"],
        Select = _ => "@object_name, @object_schema, @ssis_folder, @ssis_project",
        Map = row => ExplorerQueries.Node(row.Context, new ObjectRefDto("credential", Name: "echo"), string.Join("|", Enumerable.Range(0, 4).Select(index => row.S(index) ?? "-")))
    };

    /// <summary>SSIS identity (S1a): ref fields and scopes, per-kind name bounds, kinds that list rows after their folders,
    /// and the bigint keyset, checked through catalogue variants before any shipped kind uses them.</summary>
    private static void Identity(Action<bool, string> check)
    {
        var catalog = ExplorerCatalog.Current;
        bool Valid(ExplorerCatalog with, ObjectRefDto value)
        {
            try { ExplorerRefs.Object(value, with); return true; }
            catch (RequestException error) when (error.Code == "INVALID_PARAMS") { return false; }
        }
        ObjectRefDto Minimal(ExplorerCatalog with, CatalogKind kind)
        {
            var required = with.Scopes[kind.Scope].Required;
            return new(kind.Kind, required.Contains("database") ? "db" : null, required.Contains("schema") ? "s" : null, required.Contains("name") ? "n" : null,
                required.Contains("parent") ? new ParentRefDto(kind.Parents[0], "s", "p") : null, required.Contains("ssisFolder") ? "f" : null, required.Contains("ssisProject") ? "p" : null);
        }
        // SQL Server's kinds; BigQuery's keep to BqNames' rules (BigQueryExplorerChecks).
        var kinds = catalog.Kinds.Where(kind => !kind.BigQuery).ToList();
        // Only an SSIS package's name may pass sysname (nvarchar(260)), and only the SSIS catalog and an Agent proxy subsystem row
        // list rows directly below themselves.
        check(kinds.All(kind => kind.MaxName == (kind.Kind == "ssisPackage" ? 260 : 128) && (kind.List is null) == (kind.Kind is not ("ssisCatalog" or "agentProxySubsystem")) && kind.Rows.Count == (kind.List is null ? 0 : 1))
            && catalog.KindOf("ssisCatalog") is { List: "ssisFolders", Rows: ["ssisFolder"], Folders.Count: 0 } && catalog.Scopes.Count == 15
            && catalog.Scopes["ssisProjectObject"].Required.SequenceEqual(["ssisFolder", "ssisProject", "name"]),
            "the embedded catalogue has the SSIS scopes; every kind keeps sysname's bound but packages (260), and only the SSIS catalog and proxy subsystem rows list rows of their own");
        var wrong = kinds.Where(kind => !Valid(catalog, Minimal(catalog, kind))
            || !kind.Scope.StartsWith("ssis", StringComparison.Ordinal) && (Valid(catalog, Minimal(catalog, kind) with { SsisFolder = "f" }) || Valid(catalog, Minimal(catalog, kind) with { SsisProject = "p" }))
            || Minimal(catalog, kind).Name is not null && (!Valid(catalog, Minimal(catalog, kind) with { Name = new string('x', kind.MaxName) })
                || Valid(catalog, Minimal(catalog, kind) with { Name = new string('x', kind.MaxName + 1) })))
            .Select(kind => kind.Kind).ToList();
        check(wrong.Count == 0, "every kind outside the SSIS scopes refuses SSIS fields, and every kind refuses names past its bound: " + string.Join(", ", wrong));

        var ssis = Variant(json =>
        {
            SetKind(json, "server", ("scope", "ssisCatalog"));
            SetKind(json, "credential", ("scope", "ssisFolder"));
            SetKind(json, "user", ("scope", "ssisFolderObject"));
            SetKind(json, "rule", ("scope", "ssisProjectObject"), ("maxName", 260));
        });
        var scoped = new[] { "server", "credential", "user", "rule" }.Select(ssis.KindOf).ToList();
        var problems = new List<string>();
        foreach (var kind in scoped)
        {
            var scope = ssis.Scopes[kind.Scope];
            var exact = Minimal(ssis, kind);
            if (!Valid(ssis, exact)) problems.Add(kind.Scope + " minimal");
            ObjectRefDto Without(string field) => field switch
            {
                "name" => exact with { Name = null }, "ssisFolder" => exact with { SsisFolder = null }, "ssisProject" => exact with { SsisProject = null }, _ => exact with { Database = null }
            };
            ObjectRefDto With(string field) => field switch
            {
                "database" => exact with { Database = "db" }, "schema" => exact with { Schema = "s" }, "parent" => exact with { Parent = new("table", "s", "p") },
                "ssisFolder" => exact with { SsisFolder = "f" }, "ssisProject" => exact with { SsisProject = "p" },
                "project" => exact with { Project = "varia-alpha" }, "dataset" => exact with { Dataset = "sales" }, "table" => exact with { Table = "orders" }, _ => exact with { Name = "n" }
            };
            problems.AddRange(scope.Required.Where(field => Valid(ssis, Without(field))).Select(field => kind.Scope + " without " + field));
            problems.AddRange(scope.Forbidden.Where(field => Valid(ssis, With(field))).Select(field => kind.Scope + " with " + field));
        }
        var package = Minimal(ssis, ssis.KindOf("rule"));
        check(problems.Count == 0 && Valid(ssis, package with { Name = new string('x', 260) }) && !Valid(ssis, package with { Name = new string('x', 261) })
            && !Valid(ssis, package with { SsisFolder = new string('f', 129) }) && !Valid(ssis, package with { SsisProject = "a\0b" }) && !Valid(ssis, package with { SsisFolder = "" })
            && Valid(ssis, package with { SsisFolder = new string('f', 128), SsisProject = new string('p', 128) }) && !Valid(ssis, package with { SsisProject = new string('p', 129) })
            && !Valid(ssis, package with { SsisProject = "" }) && !Valid(ssis, package with { SsisFolder = "a\0b" })
            && Valid(ssis, Minimal(ssis, ssis.KindOf("user")) with { Name = new string('x', 128) }) && !Valid(ssis, Minimal(ssis, ssis.KindOf("user")) with { Name = new string('x', 129) }),
            "SSIS scopes require and forbid their fields, folder and project names are sysnames, and a kind's own name bound (260) applies to it alone: " + string.Join(", ", problems));
        bool Refused(string kind, params (string Field, JsonNode? Value)[] fields)
        {
            try { Variant(json => SetKind(json, kind, fields)); return false; }
            catch (InvalidOperationException) { return true; }
        }
        check(Refused("synonym", ("maxName", 127)) && Refused("synonym", ("maxName", 261)) && !Refused("synonym", ("maxName", 260)) && !Refused("table", ("maxName", 128)),
            "a catalogue whose kind declares a name bound outside 128-260 does not load");
        check(!Refused("bqColumn", ("maxName", ExplorerRefs.MaxName)) && Refused("bqColumn", ("maxName", ExplorerRefs.MaxName + 1)) && Refused("synonym", ("maxName", 1024)),
            "a BigQuery kind may declare a name bound up to a field path's; a SQL Server kind may not");
        // Folders, history rows and listings bind their owner's name as a sysname, which would cut a longer one.
        check(Refused("table", ("maxName", 129)) && Refused("synonym", ("maxName", 260), ("folders", new JsonArray("columns")))
            && Refused("synonym", ("maxName", 260), ("list", "logins"), ("rows", new JsonArray("login")))
            && Refused("synonym", ("maxName", 260), ("historyLookup", new JsonArray("history")))
            && Refused("synonym", ("maxName", 260), ("subtypeFolders", new JsonObject { ["history"] = new JsonArray("columns") }))
            && !Refused("synonym", ("list", "logins"), ("rows", new JsonArray("login"))),
            "a catalogue whose kind has names past 128 code units and owns folders, a history row or rows does not load");

        // A kind may list rows after its static folders: the cursor names that query, and the node can expand.
        var listing = Variant(json =>
        {
            SetKind(json, "server", ("list", "logins"), ("rows", new JsonArray("login")));
            SetKind(json, "login", ("list", "credentials"), ("rows", new JsonArray("credential")));
        });
        bool Accepted(ExplorerCatalog with, ExplorerChildrenArgs args)
        {
            try { return ExplorerRefs.Validate(args, with).List is not null; }
            catch (RequestException error) when (error.Code == "INVALID_PARAMS") { return false; }
        }
        var server = new ObjectRefDto("server");
        check(Accepted(listing, Args(Object(server), cursor: ExplorerCursor.Encode("logins", new("sa", null, null)))) && Accepted(listing, Args(Object(server)))
            && !Accepted(listing, Args(Object(server), cursor: ExplorerCursor.Encode("credentials", new("c", null, null))))
            && !Accepted(catalog, Args(Object(server), cursor: ExplorerCursor.Encode("logins", new("sa", null, null)))) && !Accepted(catalog, Args(Object(server)))
            && ExplorerRefs.Validate(Args(Folder(server, "logins")), listing).List == "logins" && !Accepted(listing, Args(Object(server), filter: new(Name: new("equals", "sa"))))
            && ExplorerRefs.Validate(Args(Folder(server, "serverSecurity")), listing).List is null
            && !Accepted(listing, Args(Folder(server, "serverSecurity"), cursor: ExplorerCursor.Encode("logins", new("sa", null, null)))),
            "an object whose kind lists rows takes cursors of that query only; a folder's cursor names the folder's own query, never its owner's; filters stay a folder's");

        // Listings read their owner from its own fields: an object node's rows and a folder's alike, SSIS folder and project too.
        var owned = Variant(json => SetKind(json, "credential", ("scope", "ssisProjectObject"), ("list", "credentials"), ("rows", new JsonArray("credential"))));
        var daily = new ObjectRefDto("credential", Name: "Daily", SsisFolder: "Finance", SsisProject: "Loads");
        var own = ExplorerService.Parameters(ExplorerRefs.Validate(Args(Object(daily)), owned), null, true);
        var orders = new ObjectRefDto("table", "db", "Sales", "Orders");
        var columns = ExplorerService.Parameters(ExplorerRefs.Validate(Args(Folder(orders, "columns")), catalog), null, true);
        var state = ExplorerService.Parameters(ExplorerRefs.Validate(Args(Object(new ObjectRefDto("database", Name: "AppData"))), catalog), null, false, "Other");
        check(own is { ObjectName: "Daily", ObjectSchema: null, SsisFolder: "Finance", SsisProject: "Loads" } && columns is { ObjectName: "Orders", ObjectSchema: "Sales", SsisFolder: null, SsisProject: null }
            && state.ObjectName == "Other", "listings take @object_name, @object_schema, @ssis_folder and @ssis_project from their owner's matching fields");
        static object? Bound(SqlParameter[] bound, string name) => bound.Single(parameter => parameter.ParameterName == name).Value;
        var bound = ExplorerService.Bind(own with { Key = new CursorKey("k", "l", 3, 9) });
        check(bound.Select(parameter => parameter.ParameterName).SequenceEqual(CatalogSql.Declarations.Split(", ").Select(item => item.Split(' ')[0]))
            && Bound(bound, "@ssis_folder") is "Finance" && Bound(bound, "@ssis_project") is "Loads" && Bound(bound, "@object_name") is "Daily" && Bound(bound, "@object_schema") == DBNull.Value
            && Bound(bound, "@k1") is "k" && Bound(bound, "@k2") is "l" && Bound(bound, "@kn") is 3 && Bound(bound, "@kb") is 9L && Bound(bound, "@first") is true,
            "the bound parameters follow the declarations, each carrying its own value");
        static bool Cut(ExplorerService.Values values)
        {
            try { ExplorerService.Bind(values); return false; }
            catch (InvalidOperationException) { return true; }
        }
        check(Cut(own with { ObjectName = new string('x', 129) }) && Cut(own with { SsisProject = new string('p', 129) }) && !Cut(own with { ObjectName = new string('x', 128) })
            && !Cut(own with { Key = new CursorKey(new string('k', 260), null, null, 1) }) && Cut(own with { Key = new CursorKey(new string('k', 261), null, null, 1) })
            && CatalogSql.Declarations.Contains("@k1 nvarchar(260),", StringComparison.Ordinal),
            "a value longer than its parameter's declaration is refused rather than cut by SqlClient");
        var box = new ExplorerProfile(16, false);
        check(listing.HasChildren("login", null, box) && !catalog.HasChildren("login", null, box), "a kind that lists rows of its own can expand without static folders");

        // The name-and-bigint keyset renders a TOP (@take) listing that passes the lint, and the scope wrapper passes every declared parameter.
        var lint = Enumerable.Range(ExplorerCatalog.MinBand, ExplorerCatalog.MaxBand - ExplorerCatalog.MinBand + 1).SelectMany(band => CatalogSql.Lint(Ids.Render(new SqlRender(band)), new SqlRender(band), true, false)).ToList();
        check(lint.Count == 0 && Ids.Render(new SqlRender(16)).EndsWith("WHERE (@kb IS NULL OR o.name > @k1 OR (o.name = @k1 AND CONVERT(bigint, o.object_id) + 4294967296 > @kb)) ORDER BY o.name, CONVERT(bigint, o.object_id) + 4294967296;", StringComparison.Ordinal),
            "a Keyset.NameId listing pages by @k1 and @kb and passes the lint: " + string.Join("; ", lint));
        // The lint renders queries that only a kind lists, as it does a folder's.
        var bad = new ExplorerQuery
        {
            Id = "testBad", Scope = QueryScope.Database, From = _ => "sys.objects AS o", Keys = ["o.name"], Select = _ => "OBJECT_NAME(o.object_id)",
            Map = row => ExplorerQueries.Node(row.Context, new ObjectRefDto("schema", row.Context.Database, Name: row.Key(0)), row.Key(0))
        };
        var withBad = ExplorerQueries.All.Append(new(bad.Id, bad)).ToDictionary(StringComparer.Ordinal);
        var (_, kindProblems) = LintListings(Variant(json => SetKind(json, "database", ("list", bad.Id), ("rows", new JsonArray("schema")))), withBad);
        var (baseRenders, _) = LintListings(catalog, ExplorerQueries.All);
        var (kindRenders, goodProblems) = LintListings(Variant(json => SetKind(json, "database", ("list", "schemas"), ("rows", new JsonArray("schema")))), ExplorerQueries.All);
        check(kindProblems.Any(problem => problem.StartsWith("database band ", StringComparison.Ordinal)) && goodProblems.Count == 0 && kindRenders > baseRenders,
            "the SQL lint renders and checks the queries kinds list: " + kindProblems.Count + " problems in a kind's bad query");
        var declared = CatalogSql.Declarations.Split(", ").Select(item => item.Split(' ')[0]).ToList();
        check(declared.Count == 18 && declared.Contains("@offset") && declared.Contains("@fcategory") && declared.Contains("@ssis_catalog") && declared.Contains("@ssis_folder") && declared.Contains("@ssis_project") && declared.Contains("@kb")
            && declared.All(name => CatalogSql.ModuleCall.Contains(name + " = " + name, StringComparison.Ordinal)) && CatalogSql.ModuleCall.Split(" = @").Length - 1 == declared.Count,
            "the scope wrapper passes exactly the declared parameters, the SSIS folder, project, bigint key and Peek's text offset among them");
    }

    private static void Filters(Action<bool, string> check)
    {
        check(CatalogSql.EscapeLike("50%_off") == "50\\%\\_off" && CatalogSql.EscapeLike("[x]") == "\\[x]" && CatalogSql.EscapeLike("a\\b") == "a\\\\b" && CatalogSql.EscapeLike("plain") == "plain",
            "LIKE operands escape %, _, [ and the escape character");
        check(CatalogSql.Text("t.name", "contains", "@fname") == "t.name LIKE N'%' + @fname + N'%' ESCAPE N'\\'" && CatalogSql.Text("t.name", "notContains", "@fname") == "t.name IS NULL OR t.name NOT LIKE N'%' + @fname + N'%' ESCAPE N'\\'"
            && CatalogSql.Text("own.name", "equals", "@fowner") == "own.name = @fowner", "text filter fragments");
        var dateOps = new[] { "equals", "lessThan", "lessOrEqual", "greaterThan", "greaterOrEqual", "between", "notBetween" };
        check(string.Join(" | ", dateOps.Select(op => CatalogSql.Date("c", op))) == "CONVERT(date, c) = @d1 | CONVERT(date, c) < @d1 | CONVERT(date, c) <= @d1 | CONVERT(date, c) > @d1 | "
            + "CONVERT(date, c) >= @d1 | CONVERT(date, c) BETWEEN @d1 AND @d2 | CONVERT(date, c) NOT BETWEEN @d1 AND @d2" && dateOps.All(op => !CatalogSql.Date("c", op).Contains("DATEADD", StringComparison.Ordinal)),
            "date filter fragments compare the date part, so 9999-12-31 never overflows");
        var text = ExplorerQueries.All["tables"].Render(new SqlRender(16, false, new FilterShape("contains", "equals", "notContains", "between")));
        check(text.Contains(" AND (t.name LIKE N'%' + @fname + N'%' ESCAPE N'\\') AND (s.name = @fschema) AND (own.name IS NULL OR own.name NOT LIKE N'%' + @fowner + N'%' ESCAPE N'\\') AND (CONVERT(date, t.create_date) BETWEEN @d1 AND @d2)")
            && text.Contains("WHERE o.type = 'U' AND o.is_ms_shipped = 0 AND (@k1 IS NULL OR s.name > @k1 OR (s.name = @k1 AND o.name > @k2)) AND (o.name LIKE N'%' + @fname + N'%' ESCAPE N'\\') AND (s.name = @fschema) "
                + "AND (own.name IS NULL OR own.name NOT LIKE N'%' + @fowner + N'%' ESCAPE N'\\') AND (CONVERT(date, o.create_date) BETWEEN @d1 AND @d2) ORDER BY s.name, o.name)")
            && text.Split("LEFT JOIN sys.database_principals AS own").Length == 4, "filters combine with AND, and the count and Tables' candidate keys join the owner only when filtering by it");
        var tables = ExplorerQueries.All["tables"].Render(new SqlRender(16));
        var candidates = tables[tables.IndexOf("WITH k AS (", StringComparison.Ordinal)..tables.IndexOf(")\nSELECT k.k1", StringComparison.Ordinal)];
        check(candidates.StartsWith("WITH k AS (SELECT TOP (@take) s.name AS k1, o.name AS k2, o.object_id AS id, s.principal_id AS sp FROM sys.objects AS o JOIN sys.schemas AS s ON s.schema_id = o.schema_id WHERE o.type = 'U' AND o.is_ms_shipped = 0 ", StringComparison.Ordinal)
            && !candidates.Contains("sys.tables", StringComparison.Ordinal) && !candidates.Contains("own", StringComparison.Ordinal)
            && tables.Contains(", CONVERT(bit, CASE WHEN t.is_ms_shipped = 0 AND ep.major_id IS NULL AND t.is_filetable = 0 ", StringComparison.Ordinal)
            && tables.EndsWith(" THEN 1 ELSE 0 END) FROM k JOIN sys.tables AS t ON t.object_id = k.id LEFT JOIN sys.extended_properties AS ep ON ep.class = 1 AND ep.major_id = t.object_id AND ep.minor_id = 0 "
                + "AND ep.name = N'microsoft_database_tools_support' LEFT JOIN sys.database_principals AS own ON own.principal_id = COALESCE(t.principal_id, k.sp) ORDER BY k.k1, k.k2;", StringComparison.Ordinal)
            && ExplorerQueries.All.Values.Count(query => query.Candidates is not null) == 1,
            "Tables pages by candidate keys from sys.objects (excluding is_ms_shipped), then reads sys.tables and its predicate for those rows only");
        check(ExplorerRefs.Date("2024-02-29") == new DateTime(2024, 2, 29) && ExplorerRefs.Date("1753-01-01") is not null && ExplorerRefs.Date("9999-12-31") is not null && ExplorerRefs.Date("2023-02-29") is null,
            "filter dates parse within datetime's range");
        var node = new ExplorerNode(new NodeRefDto("object", new ObjectRefDto("column", new string('d', 128), Name: new string('c', 128), Parent: new ParentRefDto("table", new string('s', 128), new string('t', 128)))),
            new string('c', 128), "symbol-field", false, "(nvarchar(128), not null)");
        check(ExplorerService.Estimate(node) * 2000 > new ExplorerOptions().SizeCut, "a page of 2,000 rows with 128-character names passes the size cut, so it is split");
        var database = new ExplorerNode(new NodeRefDto("object", new ObjectRefDto("database", Name: new string('d', 128))), new string('d', 128), "database", true) { Database = new(6, 2, true, true) };
        var databaseBytes = JsonBridge.Encode(database, Json).Length;
        check(JsonBridge.Encode(database with { Database = null }, Json).Length + ExplorerService.DatabaseEstimate >= databaseBytes && ExplorerService.Estimate(database) >= databaseBytes,
            "a database row's runtime state counts toward the size cut at least as much as it adds to the page");
        var login = new ExplorerNode(new NodeRefDto("object", new ObjectRefDto("login", Name: new string('l', 128))), new string('l', 128), "login", false) { ConnectDenied = true };
        check(JsonBridge.Encode(login with { ConnectDenied = null }, Json).Length + ExplorerService.ConnectDeniedEstimate >= JsonBridge.Encode(login, Json).Length
                && ExplorerService.Estimate(login) - ExplorerService.Estimate(login with { ConnectDenied = null }) == ExplorerService.ConnectDeniedEstimate,
            "a login's connectDenied counts toward the size cut at least as much as it adds to the page");
        var jobsQuery = ExplorerQueries.All["agentJobs"];
        var jobs = jobsQuery.Render(new SqlRender(16, false, new FilterShape(null, null, null, null, Category: "equals")));
        var jobsUnfiltered = jobsQuery.Render(new SqlRender(16));
        var jobCursor = ExplorerCursor.Encode("agentJobs", new CursorKey("Nightly ETL", "11111111-2222-3333-4444-555555555555", null));
        var parsedJobCursor = ExplorerCursor.Parse(jobCursor, "agentJobs", jobsQuery.Keyset);
        check(jobs.Contains("AND (cat.name = @fcategory)", StringComparison.Ordinal) && !jobsUnfiltered.Contains("@fcategory", StringComparison.Ordinal)
            && CatalogSql.Declarations.Contains("@fcategory nvarchar(400)", StringComparison.Ordinal)
            && jobsQuery.Keyset == Keyset.SchemaName && jobsQuery.Keys.SequenceEqual(["j.name", "CONVERT(nvarchar(36), j.job_id)"])
            && jobsUnfiltered.Contains("j.name = @k1 AND CONVERT(nvarchar(36), j.job_id) > @k2", StringComparison.Ordinal)
            && jobsUnfiltered.Contains("ORDER BY j.name, CONVERT(nvarchar(36), j.job_id);", StringComparison.Ordinal)
            && parsedJobCursor == new CursorKey("Nightly ETL", "11111111-2222-3333-4444-555555555555", null),
            "the Jobs folder filters by category as a parameter and uses (j.name, CONVERT(nvarchar(36), j.job_id)) keyset tie-breaking with round-tripping cursors");
        CandidatePagingAndCancelChecks(check).GetAwaiter().GetResult();
    }

    private sealed class FakeBatchReader(IReadOnlyList<(string Schema, string Name, bool Listed, long Bytes)> rows, Action onCancel) : ExplorerService.IPageBatchReader
    {
        private int at = -1;
        public Task<bool> ReadAsync(CancellationToken token) => Task.FromResult(++at < rows.Count);
        public bool Listed => rows[at].Listed;
        public CursorKey Key => new(rows[at].Schema, rows[at].Name, null);
        public ExplorerNode Map() => new(new NodeRefDto("object", new ObjectRefDto("table", "App", rows[at].Schema, rows[at].Name)), rows[at].Schema + "." + rows[at].Name, "table", true);
        public void Cancel() => onCancel();
    }

    private static async Task CandidatePagingAndCancelChecks(Action<bool, string> check)
    {
        static async Task<(ExplorerService.PagedReadResult Result, int Batches, int Cancels)> RunAsync(
            IReadOnlyList<(string Schema, string Name, bool Listed, long Bytes)> dataset, int pageSize, long sizeCut, bool hasCandidates, CursorKey? startAfter = null)
        {
            var batches = 0;
            var cancels = 0;
            var result = await ExplorerService.ReadPagedAsync(pageSize, sizeCut, hasCandidates, (nextKey, take, _) =>
            {
                batches++;
                var key = nextKey ?? startAfter;
                var slice = dataset.Where(row => key is null
                    || string.CompareOrdinal(row.Schema, key.Value.K1) > 0
                    || (string.CompareOrdinal(row.Schema, key.Value.K1) == 0 && string.CompareOrdinal(row.Name, key.Value.K2) > 0))
                    .Take(take).ToList();
                return Task.FromResult<ExplorerService.IPageBatchReader>(new FakeBatchReader(slice, () => cancels++));
            }, node => dataset.First(r => r.Schema == node.Ref.Object!.Schema && r.Name == node.Ref.Object!.Name).Bytes, CancellationToken.None);
            return (result, batches, cancels);
        }

        // M10: 10 unlisted type='U' objects (e.g. graph/history) before 3 listed tables with PageSize=5 must NOT return an empty page or phantom cursor.
        var unlistedFirst = Enumerable.Range(1, 10).Select(i => ("dbo", $"G_{i:D2}", false, 100L))
            .Concat(Enumerable.Range(1, 3).Select(i => ("dbo", $"T_{i:D2}", true, 100L))).ToList();
        var (r1, b1, c1) = await RunAsync(unlistedFirst, pageSize: 5, sizeCut: 100_000, hasCandidates: true);
        check(!r1.More && r1.Nodes.Select(n => n.Ref.Object!.Name).SequenceEqual(["T_01", "T_02", "T_03"]) && b1 == 2 && c1 == 0,
            $"M10: leading unlisted candidates advance batches and return all listed tables without empty page or phantom cursor (nodes={r1.Nodes.Count}, more={r1.More}, batches={b1})");

        // M10: 5 listed tables followed by 10 unlisted tables and EOF must NOT emit a phantom cursor.
        var unlistedTail = Enumerable.Range(1, 5).Select(i => ("dbo", $"A_{i:D2}", true, 100L))
            .Concat(Enumerable.Range(1, 10).Select(i => ("dbo", $"Z_{i:D2}", false, 100L))).ToList();
        var (r2, b2, c2) = await RunAsync(unlistedTail, pageSize: 5, sizeCut: 100_000, hasCandidates: true);
        check(!r2.More && r2.Nodes.Count == 5 && b2 >= 2 && c2 == 0,
            $"M10: trailing unlisted candidates after a full page never emit a phantom cursor (nodes={r2.Nodes.Count}, more={r2.More}, batches={b2})");

        // M10: 5 listed, 10 unlisted, 2 listed -> Page 1 emits 5 listed + cursor at last unlisted row; Page 2 resumes directly at the 6th listed row.
        var sandwich = Enumerable.Range(1, 5).Select(i => ("dbo", $"A_{i:D2}", true, 100L))
            .Concat(Enumerable.Range(1, 10).Select(i => ("dbo", $"M_{i:D2}", false, 100L)))
            .Concat(Enumerable.Range(1, 2).Select(i => ("dbo", $"Z_{i:D2}", true, 100L))).ToList();
        var (p1, _, _) = await RunAsync(sandwich, pageSize: 5, sizeCut: 100_000, hasCandidates: true);
        var (p2, b2p, _) = await RunAsync(sandwich, pageSize: 5, sizeCut: 100_000, hasCandidates: true, startAfter: p1.Last);
        check(p1.More && p1.Nodes.Count == 5 && p1.Last == new CursorKey("dbo", "M_10", null)
            && !p2.More && p2.Nodes.Select(n => n.Ref.Object!.Name).SequenceEqual(["Z_01", "Z_02"]) && b2p == 1,
            $"M10: cursor skips intervening unlisted rows cleanly across pages (last={p1.Last.K2}, p2={p2.Nodes.Count}, p2More={p2.More})");

        // M10: all unlisted candidates -> empty page with NO cursor.
        var allUnlisted = Enumerable.Range(1, 12).Select(i => ("dbo", $"H_{i:D2}", false, 100L)).ToList();
        var (r4, _, _) = await RunAsync(allUnlisted, pageSize: 5, sizeCut: 100_000, hasCandidates: true);
        check(!r4.More && r4.Nodes.Count == 0, "M10: folder with only unlisted type='U' objects returns empty page with no cursor");

        // P9b: normal TOP (PageSize + 1) paging reads the final (PageSize + 1)-th row and NEVER calls Cancel(); SizeCut early break DOES call Cancel().
        var normal = Enumerable.Range(1, 10).Select(i => ("dbo", $"N_{i:D2}", true, 100L)).ToList();
        var (nPage, _, nCancel) = await RunAsync(normal, pageSize: 5, sizeCut: 100_000, hasCandidates: false);
        var (sPage, _, sCancel) = await RunAsync(normal, pageSize: 5, sizeCut: 150, hasCandidates: false);
        check(nPage.More && nPage.Nodes.Count == 5 && nCancel == 0
            && sPage.More && sPage.Nodes.Count == 2 && sCancel == 1,
            $"P9b: normal (PageSize + 1) break never calls Cancel (nCancel={nCancel}); SizeCut early break calls Cancel once (sCancel={sCancel}, sNodes={sPage.Nodes.Count})");
    }

    /// <summary>A host whose connections never reach a server; <see cref="Hold"/> blocks connection requests until released.</summary>
    internal sealed class FakeHost(int major = 16, int edition = 3, int catalogBand = ExplorerCatalog.MinBand) : IExplorerHost
    {
        public SemaphoreSlim? Hold { get; set; }
        public int Connections;
        public ServerProfile Profile(string connectionId) => new(major, major + ".0.1.1", edition, "sa", false, true, false, catalogBand);
        public SqlConnection Connection(string connectionId, string? database)
        {
            Interlocked.Increment(ref Connections);
            Hold?.Wait();
            return new SqlConnection("Data Source=" + Unreachable.Source + ";Connect Timeout=1;Pooling=false;Encrypt=false");
        }
        /// <summary>Replaces the open, as SqlService's does for a Kerberos token failure.</summary>
        public Func<SqlConnection, CancellationToken, Task>? Opening { get; set; }
        public Task OpenAsync(SqlConnection connection, CancellationToken token) => Opening?.Invoke(connection, token) ?? connection.OpenAsync(token);
        public int SsisConnections;
        public SqlConnection SsisConnection(string connectionId)
        {
            Interlocked.Increment(ref SsisConnections);
            return Connection(connectionId, SsisCatalog);
        }
        public string SsisCatalog => "SSISDB";
    }

    private static async Task ServiceAsync(Action<bool, string> check)
    {
        using (var sql = new SqlService())
        {
            async Task<string> Code(string body)
            {
                try { await sql.DispatchAsync("explorer.children", JsonDocument.Parse(body).RootElement, Json); return "ok"; }
                catch (RequestException error) { return error.Code; }
                catch (JsonException) { return "JSON"; }
            }
            var ids = "\"connectionId\":\"" + Guid.NewGuid() + "\",\"requestId\":\"" + Guid.NewGuid() + "\"";
            var codes = new[]
            {
                await Code("{" + ids + ",\"node\":{\"type\":\"object\",\"object\":{\"kind\":\"table\"}}}"),
                await Code("{" + ids + ",\"node\":{\"type\":\"folder\",\"owner\":{\"kind\":\"server\"},\"folder\":\"logins\"},\"cursor\":\"v1.logins.AQ\"}"),
                await Code("{" + ids + ",\"node\":{\"type\":\"object\",\"object\":{\"kind\":\"server\"}}}"),
                await Code("{" + ids + ",\"node\":{\"type\":\"object\",\"object\":{\"kind\":\"server\",\"extra\":1}}}")
            };
            check(sql.LaneOf("explorer.children") == RequestLane.Explorer && sql.Methods.Contains("explorer.children") && codes.SequenceEqual(["INVALID_PARAMS", "INVALID_PARAMS", "NOT_CONNECTED", "JSON"]),
                "explorer.children runs on the explorer lane and checks refs and cursors before the connection: " + string.Join(", ", codes));
        }
        var host = new FakeHost();
        using var service = new ExplorerService(host);
        var server = new ObjectRefDto("server");
        var root = await service.ChildrenAsync(Args(Object(server)), CancellationToken.None);
        check(root.Nodes.Select(node => node.Label).SequenceEqual(["Databases", "Security", "Server Objects", "Management", "Integration Services Catalogs", "SQL Server Agent"]) && root.Total == 6 && root.Error is null
            && host.Connections == 0 && root.Nodes.Take(5).All(node => node is { Icon: "folder", HasChildren: true, Ref: { Type: "folder", Owner.Kind: "server" } })
            && root.Nodes[5] is { Icon: "agent", HasChildren: true, Ref: { Type: "object", Object: { Kind: "agent", Name: null, Database: null } } },
            "the server's folders and its SQL Server Agent node (a singleton named by kind alone) come from the catalogue without SQL");
        // The Agent node reads Agent XPs and the login's role first (one batch, a value here), and Agent refs are refused where
        // Agent does not run.
        var agentHost = new FakeHost();
        using (var agentService = new ExplorerService(agentHost))
        {
            var agentNode = await agentService.ChildrenAsync(Args(Object(new ObjectRefDto("agent"))), CancellationToken.None);
            check(agentNode is { Nodes.Count: 0, Error: { Code: "CONNECTION_LOST" or "SQL_ERROR" or "TIMEOUT" } } && agentHost.Connections == 1,
                "listing the Agent node runs its access step first, on one connection, and lists nothing when it fails: " + agentNode.Error?.Code);
        }
        // Error Logs: past the explorer budget a TIMEOUT value, whether the open or xp_enumerrorlogs is slow (both run on the
        // budget's token: a read that fails after it expired is a timeout, not the failure); with no list (Linux), Current alone.
        foreach (var (where, logsHost, reader) in new (string, FakeHost, Varia.Backend.Agent.AgentReader?)[]
        {
            ("the open", new FakeHost { Opening = (_, token) => Task.Delay(TimeSpan.FromSeconds(5), token) }, null),
            ("xp_enumerrorlogs", new FakeHost { Opening = (_, _) => Task.CompletedTask },
                new Varia.Backend.Agent.AgentReader { TestRunUntil = async (_, token) =>
                {
                    try { await Task.Delay(TimeSpan.FromSeconds(5), token); } catch (OperationCanceledException) { }
                    throw ConnectionFailureChecks.Sql(1222, 1, 16, "server", "Lock request time out period exceeded.");
                } })
        })
        {
            using var slow = new ExplorerService(logsHost, new ExplorerOptions { Budget = TimeSpan.FromMilliseconds(200), AgentReader = reader });
            var logsWatch = System.Diagnostics.Stopwatch.StartNew();
            var logs = await slow.ChildrenAsync(Args(Folder(new ObjectRefDto("agent"), "agentErrorLogs")), CancellationToken.None);
            check(logs is { Nodes.Count: 0, Error: { Code: "TIMEOUT", Retryable: true } } && logsWatch.ElapsedMilliseconds < 4000,
                "Error Logs with " + where + " past the explorer budget answers a retryable TIMEOUT value: " + logs.Error?.Code + " in " + logsWatch.ElapsedMilliseconds + " ms");
        }
        // An unexpected xp_enumerrorlogs shape (the reader's BACKEND_ERROR) is a SQL_ERROR value: Object Explorer declares no BACKEND_ERROR.
        var shapeless = new Varia.Backend.Agent.AgentReader { TestRun = (_, _, _) => throw new Varia.Backend.Agent.AgentShapeException("BACKEND_ERROR", "xp_enumerrorlogs returned no column named Archive #.") };
        using (var shapeLogs = new ExplorerService(new FakeHost { Opening = (_, _) => Task.CompletedTask }, new ExplorerOptions { AgentReader = shapeless }))
        {
            var logs = await shapeLogs.ChildrenAsync(Args(Folder(new ObjectRefDto("agent"), "agentErrorLogs")), CancellationToken.None);
            check(logs is { Nodes.Count: 0, Error: { Code: "SQL_ERROR", Message: "xp_enumerrorlogs returned no column named Archive #." } },
                "Error Logs answers an unexpected xp_enumerrorlogs shape as a SQL_ERROR value with the reader's message: " + logs.Error?.Code + " " + logs.Error?.Message);
        }
        // explorer.agentService's permission guards follow SQL Server 2022's split, as agent.profile reads it.
        var below = Varia.Backend.Live.LiveSql.AgentServiceAt(15);
        var split = Varia.Backend.Live.LiveSql.AgentServiceAt(17);
        check(below.Contains("N'VIEW SERVER STATE'", StringComparison.Ordinal) && !below.Contains("PERFORMANCE STATE", StringComparison.Ordinal)
            && !split.Contains("N'VIEW SERVER STATE'", StringComparison.Ordinal)
            && split.Contains("IF ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW SERVER SECURITY STATE'), 0) = 1 OR ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW SERVER PERFORMANCE STATE'), 0) = 1\n", StringComparison.Ordinal)
            && split.Contains("IF @state IS NULL AND ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW SERVER PERFORMANCE STATE'), 0) = 1\n", StringComparison.Ordinal),
            "explorer.agentService reads the Agent service DMV under VIEW SERVER STATE below SQL Server 2022 and under VIEW SERVER SECURITY or PERFORMANCE STATE from it, and counts Agent's sessions only where the login sees them");
        // AG-10: the probe says whether the server is a failover cluster instance (no permission needed), last, so agent.jobs.service's
        // readers (ordinals 0-2) are unchanged and the Agent node's Start, Stop and Restart grey before the backend refuses them.
        check(split.EndsWith(", CONVERT(int, SERVERPROPERTY('IsClustered')) AS is_clustered;", StringComparison.Ordinal)
            && Varia.Backend.Live.LiveCatalog.Current.Probes["explorer.agentService"].Status.SequenceEqual(["agentXps", "serviceState", "startupType", "clustered"]),
            "explorer.agentService reports clustered from SERVERPROPERTY('IsClustered') as its last status value");
        var listless = new FakeHost { Opening = (_, _) => Task.CompletedTask };
        var unlisted = new Varia.Backend.Agent.AgentReader { TestRun = (_, _, _) => throw new Varia.Backend.Agent.AgentShapeException("NOT_SUPPORTED", "no list") };
        using (var linuxLogs = new ExplorerService(listless, new ExplorerOptions { AgentReader = unlisted }))
        {
            var logs = await linuxLogs.ChildrenAsync(Args(Folder(new ObjectRefDto("agent"), "agentErrorLogs")), CancellationToken.None);
            check(logs is { Error: null, Total: 1, Nodes: [{ Label: "Current", Ref.Object: { Kind: "agentErrorLog", Name: "0" } }] },
                "Error Logs lists Current alone where xp_enumerrorlogs returns no list: " + string.Join(", ", logs.Nodes.Select(node => node.Label)) + " " + logs.Error?.Message);
        }
        using (var express = new ExplorerService(new FakeHost(16, 4)))
        {
            check(!(await express.ChildrenAsync(Args(Object(server)), CancellationToken.None)).Nodes.Any(node => node.Ref.Object?.Kind == "agent"), "Express lists no SQL Server Agent node");
            foreach (var agentArgs in new[] { Args(Object(new ObjectRefDto("agent"))), Args(Folder(new ObjectRefDto("agent"), "agentJobs")), Args(Object(new ObjectRefDto("agentProxySubsystem", Name: "CmdExec"))) })
                try { await express.ChildrenAsync(agentArgs, CancellationToken.None); check(false, "an Agent ref is refused on Express"); }
                catch (RequestException error) { check(error.Code == "INVALID_PARAMS", "an Agent ref is refused where Agent does not run (Express)"); }
        }
        var database = new ObjectRefDto("database", Name: "Sales");
        var programmability = await service.ChildrenAsync(Args(Folder(database, "programmability")), CancellationToken.None);
        check(programmability.Nodes.Select(node => node.Ref.Folder).SequenceEqual(["storedProcedures", "functions", "databaseTriggers", "assemblies", "types", "rules", "defaults", "planGuides", "sequences"])
            && programmability.Nodes.All(node => node.Ref.Owner == database) && host.Connections == 0, "static subfolders keep their owner and need no connection");
        // Group by Schema: a grouped database checks its state before it lists anything (which fails here, as a value); a schema
        // row and the grouped Programmability folders are static; a schema's Tables serves its subfolders, then queries.
        var groupingHost = new FakeHost();
        using var grouping = new ExplorerService(groupingHost);
        var groupedDatabase = await grouping.ChildrenAsync(Args(Object(database)) with { GroupBySchema = true }, CancellationToken.None);
        var dboRow = new ObjectRefDto("schema", "Sales", Name: "dbo");
        var schemaRow = await grouping.ChildrenAsync(Args(Object(dboRow)), CancellationToken.None);
        var schemaProgrammability = await grouping.ChildrenAsync(Args(Folder(dboRow, "programmability")), CancellationToken.None);
        var databaseProgrammability = await grouping.ChildrenAsync(Args(Folder(database, "programmability")) with { GroupBySchema = true }, CancellationToken.None);
        var schemaTables = await grouping.ChildrenAsync(Args(Folder(dboRow, "tables")), CancellationToken.None);
        check(groupedDatabase.Error is not null && groupedDatabase.Nodes.Count == 0
            && schemaRow.Nodes.Select(node => node.Label).SequenceEqual(["Tables", "Views", "Synonyms", "Programmability"]) && schemaRow.Nodes.All(node => node.Ref.Owner == dboRow)
            && schemaProgrammability.Nodes.Select(node => node.Ref.Folder).SequenceEqual(["storedProcedures", "functions", "types", "rules", "defaults", "sequences"])
            && databaseProgrammability.Nodes.Select(node => node.Ref.Folder).SequenceEqual(["databaseTriggers", "assemblies", "planGuides"])
            && schemaTables.Nodes.Select(node => node.Ref.Folder).SequenceEqual(["systemTables", "fileTables", "externalTables", "graphTables", "droppedLedgerTables"]) && schemaTables.Error is not null
            && groupingHost.Connections == 2,
            "Group by Schema's static path: a schema row's folders and the grouped Programmability folders need no SQL; a grouped database (its state check) and a schema's Tables query the server");
        var table = new ObjectRefDto("table", "Sales", "dbo", "Orders");
        var folders = await service.ChildrenAsync(Args(Object(table), subtype: "history"), CancellationToken.None);
        check(folders.Nodes.Select(node => node.Label).SequenceEqual(["Columns", "Indexes", "Statistics"]) && host.Connections == 0, "a history table's folder set");
        var watch = Stopwatch.StartNew();
        var many = await Task.WhenAll(Enumerable.Range(0, 64).Select(_ => service.ChildrenAsync(Args(Folder(database, "programmability")), CancellationToken.None)));
        // Only a hang fails the bound: a starved CI runner can take seconds over 64 cheap requests.
        check(many.All(page => page.Nodes.Count == 9) && watch.ElapsedMilliseconds < 15_000 && host.Connections == 0, "64 concurrent static expansions take no slot (" + watch.ElapsedMilliseconds + " ms)");
        var json = JsonSerializer.Serialize(root, Json);
        check(json.Contains("\"ref\":{\"type\":\"folder\",\"owner\":{\"kind\":\"server\"},\"folder\":\"databases\"}") && !json.Contains("null"), "nodes serialize without null members");
        var cloud = new ExplorerService(new FakeHost(16, 5));
        check((await cloud.ChildrenAsync(Args(Object(server)), CancellationToken.None)).Nodes.Select(node => node.Label).SequenceEqual(["Databases", "Integration Services Catalogs"]), "cloud editions show only Databases and the SSIS Catalog (the Azure-SSIS IR's)");
        try { await cloud.ChildrenAsync(Args(Folder(server, "logins")), CancellationToken.None); check(false, "a box-only folder is refused on a cloud edition"); }
        catch (RequestException error) { check(error.Code == "INVALID_PARAMS", "the service checks folders against the server's profile"); }
        // Azure SQL Database reports version 12 but has every catalog column up to the ledger ones.
        var azure = new ExplorerService(new FakeHost(12, 5, 16));
        var azureTables = (await azure.ChildrenAsync(Args(Folder(database, "tables")), CancellationToken.None)).Nodes.Select(node => node.Ref.Folder).ToList();
        var azureDatabase = (await azure.ChildrenAsync(Args(Folder(database, "databaseSecurity")), CancellationToken.None)).Nodes.Select(node => node.Ref.Folder).ToList();
        check(azureTables.SequenceEqual(["systemTables", "fileTables", "externalTables", "graphTables", "droppedLedgerTables"]) && azureDatabase.Contains("alwaysEncryptedKeys")
            && azureDatabase.Contains("securityPolicies"), "a cloud edition reporting version 12 serves the folders its catalog columns allow: " + string.Join(",", azureTables));
        // Managed Instance (EngineEdition 8) reports version 12 too, and is browsed like SQL Server.
        var instance = new ExplorerService(new FakeHost(12, 8, 16));
        var instanceServer = (await instance.ChildrenAsync(Args(Object(server)), CancellationToken.None)).Nodes.Select(node => node.Ref.Folder ?? node.Ref.Object?.Kind).ToList();
        var instanceTables = (await instance.ChildrenAsync(Args(Folder(database, "tables")), CancellationToken.None)).Nodes.Select(node => node.Ref.Folder).ToList();
        var instanceDatabase = ExplorerCatalog.Current.StaticFolders("database", null, new FakeHost(12, 8, 16).Profile("x").Explorer(ExplorerCatalog.Current));
        var instanceSecurity = (await instance.ChildrenAsync(Args(Folder(database, "databaseSecurity")), CancellationToken.None)).Nodes.Select(node => node.Ref.Folder).ToList();
        check(instanceServer.SequenceEqual(["databases", "serverSecurity", "serverObjects", "management", "integrationServicesCatalogs", "agent"]) && instanceTables.SequenceEqual(["systemTables", "fileTables", "externalTables", "graphTables", "droppedLedgerTables"])
            && instanceDatabase.Contains("externalResources") && instanceSecurity.Contains("alwaysEncryptedKeys") && instanceSecurity.Contains("securityPolicies"),
            "Managed Instance reporting version 12 serves the server folders and the folders its catalog columns allow: " + string.Join(",", instanceTables));

        // A kind that lists rows (S1b's SSIS catalog) serves its static folders, then reads its query; later pages read rows only.
        var listing = new FakeHost();
        using (var lists = new ExplorerService(listing, catalog: Variant(json => SetKind(json, "server", ("list", "logins"), ("rows", new JsonArray("login"))))))
        {
            var page = await lists.ChildrenAsync(Args(Object(server)), CancellationToken.None);
            var next = await lists.ChildrenAsync(Args(Object(server), cursor: ExplorerCursor.Encode("logins", new("sa", null, null))), CancellationToken.None);
            check(page.Nodes.Select(node => node.Ref.Folder ?? node.Ref.Object?.Kind).SequenceEqual(["databases", "serverSecurity", "serverObjects", "management", "integrationServicesCatalogs", "agent"]) && page.Error is { Retryable: true } && next.Nodes.Count == 0
                && next.Error is not null && listing.Connections == 2, "an object kind that lists rows serves its folders first, then runs its query; a cursor page runs the query alone");
        }

        // A request cancelled before it runs takes no slot and opens nothing.
        using (var cancelled = new CancellationTokenSource())
        {
            cancelled.Cancel();
            var before = host.Connections;
            try { await service.ChildrenAsync(Args(Folder(server, "logins")), cancelled.Token); check(false, "a cancelled request runs"); }
            catch (OperationCanceledException) { check(host.Connections == before && service.RunningCount == 0, "a request cancelled before it runs takes no slot and is unregistered"); }
        }
        // A failed open is a value on the node, never an exception.
        var unreachable = await service.ChildrenAsync(Args(Folder(server, "logins")), CancellationToken.None);
        check(unreachable.Error is { Retryable: true } && unreachable.Nodes.Count == 0, "a connection failure becomes the node's error value: " + unreachable.Error?.Code);
        using (var expired = new ExplorerService(new FakeHost { Opening = ConnectionFailureChecks.ExpiredTicket }))
        {
            var refused = await expired.ChildrenAsync(Args(Folder(server, "logins")), CancellationToken.None);
            check(refused.Error is { Code: "AUTH_KERBEROS", Retryable: true, Action: null } && refused.Error.Message == ConnectionFailures.Messages.Expired && refused.Nodes.Count == 0 && expired.RunningCount == 0,
                "a pool connection whose Kerberos ticket expired becomes the node's retryable error value with the kinit advice");
        }

        // Duplicates, the per-connection gate, and disconnect.
        var gated = new FakeHost { Hold = new SemaphoreSlim(0) };
        using var limited = new ExplorerService(gated, new ExplorerOptions { PerConnection = 1, MaxRegistered = 3 });
        var connection = Guid.NewGuid().ToString();
        var requestId = Guid.NewGuid().ToString();
        // The fake host blocks inside the gates on the caller's thread, so each held request starts on its own.
        var first = Task.Run(() => limited.ChildrenAsync(Args(Folder(server, "logins"), requestId: requestId) with { ConnectionId = connection }, CancellationToken.None));
        SpinWait.SpinUntil(() => gated.Connections == 1, 15_000);
        try { await limited.ChildrenAsync(Args(Folder(server, "logins"), requestId: requestId) with { ConnectionId = connection }, CancellationToken.None); check(false, "a duplicate request runs"); }
        catch (RequestException error) { check(error.Code == "DUPLICATE_REQUEST", "a running requestId cannot be sent again"); }
        var waiting = Task.Run(() => limited.ChildrenAsync(Args(Folder(server, "credentials")) with { ConnectionId = connection }, CancellationToken.None));
        var other = Task.Run(() => limited.ChildrenAsync(Args(Folder(server, "audits")) with { ConnectionId = Guid.NewGuid().ToString() }, CancellationToken.None));
        SpinWait.SpinUntil(() => gated.Connections == 2 && limited.RunningCount == 3, 15_000);
        check(gated.Connections == 2 && !waiting.IsCompleted, "the per-connection gate holds a connection's next statement, not another connection's");
        try { await limited.ChildrenAsync(Args(Folder(server, "logins")), CancellationToken.None); check(false, "more registered requests than allowed"); }
        catch (RequestException error) { check(error.Code == "BUSY", "registered requests are bounded"); }
        limited.Forget(connection);
        try { await waiting; check(false, "a forgotten connection's waiting request ran"); }
        catch (RequestException error) { check(error.Code == "CANCELLED", "disconnect cancels the connection's waiting requests"); }
        gated.Hold.Release(2);
        try { await first; check(false, "a forgotten connection's running request completed"); }
        catch (RequestException error) { check(error.Code == "CANCELLED", "disconnect cancels the connection's running requests"); }
        check((await other).Error is not null && limited.RunningCount == 0, "another connection's request is unaffected, and every request unregisters when it ends");

        // Peek has a slot of its own per connection: it runs while tree reads hold every shared slot, and its budget starts only
        // once it has its slot, so a peek queued behind another is not timed out by the wait.
        var held = new FakeHost { Hold = new SemaphoreSlim(0) };
        using var lanes = new ExplorerService(held, new ExplorerOptions { PerConnection = 1, Total = 1, PeekBudget = TimeSpan.FromMilliseconds(200) });
        var busy = Guid.NewGuid().ToString();
        var orders = new ObjectRefDto("table", "Sales", "dbo", "Orders");
        var tree = Task.Run(() => lanes.ChildrenAsync(Args(Folder(server, "logins")) with { ConnectionId = busy }, CancellationToken.None));
        SpinWait.SpinUntil(() => held.Connections == 1, 15_000);
        var peekA = Task.Run(() => lanes.PeekAsync(new PeekArgs(busy, Guid.NewGuid().ToString(), orders), CancellationToken.None));
        SpinWait.SpinUntil(() => held.Connections == 2, 15_000);
        check(held.Connections == 2, "a peek runs while tree reads hold every shared slot");
        var peekB = Task.Run(() => lanes.PeekAsync(new PeekArgs(busy, Guid.NewGuid().ToString(), orders), CancellationToken.None));
        // Counted from peekB's registration, not its Task.Run (which a starved runner can start late), and longer than the
        // budget: a budget counted from the request would have timed the queued peek out by now.
        SpinWait.SpinUntil(() => lanes.RunningCount == 3, 15_000);
        await Task.Delay(300);
        check(held.Connections == 2 && !peekB.IsCompleted, "a second peek waits for the connection's peek slot, without its budget running");
        held.Hold.Release(10);
        await tree;
        await peekA;
        var queued = await peekB;
        check(held.Connections == 3, "the queued peek runs once the slot is free instead of timing out in the queue: " + queued.Error?.Code);

        // OpenAsync runs outside the global gate with a bounded connect timeout: a dead server hanging in OpenAsync holds
        // zero global execution slots, times out at ConnectTimeout (well before Budget), and never blocks healthy servers.
        var openEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var openHost = new FakeHost
        {
            Opening = async (_, ct) =>
            {
                openEntered.TrySetResult();
                await Task.Delay(Timeout.InfiniteTimeSpan, ct);
            }
        };
        using var openBounded = new ExplorerService(openHost, new ExplorerOptions { PerConnection = 1, Total = 1, MaxTotal = 1, Budget = TimeSpan.FromSeconds(10), ConnectTimeout = TimeSpan.FromMilliseconds(150) });
        var deadConn = Guid.NewGuid().ToString();
        var deadOpen = Task.Run(() => openBounded.ChildrenAsync(Args(Folder(server, "logins")) with { ConnectionId = deadConn }, CancellationToken.None));
        await openEntered.Task.WaitAsync(TimeSpan.FromSeconds(15));
        var busyDuringOpen = openBounded.GlobalBusy;
        var deadResult = await deadOpen.WaitAsync(TimeSpan.FromSeconds(15));
        check(busyDuringOpen == 0 && deadResult.Error is { Code: "TIMEOUT", Retryable: true } && openBounded.GlobalBusy == 0,
            "OpenAsync holds no global gate slot and returns TIMEOUT at ConnectTimeout: busy=" + busyDuringOpen + ", error=" + deadResult.Error?.Code);

        // Fair-share execution gate: two stalled connections holding all Total slots inside statement execution cannot starve
        // a third healthy connection (which gets 1 guaranteed fairness slot immediately, capped at 1 while total >= Total, and
        // bounded overall at MaxTotal = 2 * Total).
        var stallA = new SemaphoreSlim(0);
        var stallB = new SemaphoreSlim(0);
        var holdHealthy = new SemaphoreSlim(0);
        var healthyEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var deadInExec = 0;
        var fairHost = new FakeHost { Opening = (_, _) => Task.CompletedTask };
        var dead1 = Guid.NewGuid().ToString();
        var dead2 = Guid.NewGuid().ToString();
        var healthy = Guid.NewGuid().ToString();
        var healthy2 = Guid.NewGuid().ToString();
        var healthy3 = Guid.NewGuid().ToString();
        // Identify each caller by folder statement so dead1/dead2 stall while healthy can be controlled deterministically.
        using var fair = new ExplorerService(fairHost, new ExplorerOptions
        {
            PerConnection = 2,
            Total = 4,
            MaxTotal = 6,
            TestStatementFailure = async (_, stmt, ct) =>
            {
                if (stmt.Contains("sys.server_principals", StringComparison.Ordinal))
                {
                    Interlocked.Increment(ref deadInExec);
                    await stallA.WaitAsync(ct);
                }
                else if (stmt.Contains("sys.credentials", StringComparison.Ordinal))
                {
                    Interlocked.Increment(ref deadInExec);
                    await stallB.WaitAsync(ct);
                }
                else if (stmt.Contains("sys.server_audits", StringComparison.Ordinal))
                {
                    healthyEntered.TrySetResult();
                    await holdHealthy.WaitAsync(ct);
                }
                return ConnectionFailureChecks.Sql(229, 5, 14, "server", "Permission denied.");
            }
        });
        var stalledTasks = new[]
        {
            Task.Run(() => fair.ChildrenAsync(Args(Folder(server, "logins")) with { ConnectionId = dead1 }, CancellationToken.None)),
            Task.Run(() => fair.ChildrenAsync(Args(Folder(server, "logins")) with { ConnectionId = dead1 }, CancellationToken.None)),
            Task.Run(() => fair.ChildrenAsync(Args(Folder(server, "credentials")) with { ConnectionId = dead2 }, CancellationToken.None)),
            Task.Run(() => fair.ChildrenAsync(Args(Folder(server, "credentials")) with { ConnectionId = dead2 }, CancellationToken.None))
        };
        SpinWait.SpinUntil(() => Volatile.Read(ref deadInExec) == 4 && fair.GlobalBusy == 4, 15_000);
        // Healthy server gets its guaranteed 1st slot immediately even though Total (4) is completely full.
        var h1 = Task.Run(() => fair.ChildrenAsync(Args(Folder(server, "audits")) with { ConnectionId = healthy }, CancellationToken.None));
        await healthyEntered.Task.WaitAsync(TimeSpan.FromSeconds(15));
        var busyWithOneHealthy = fair.GlobalBusy;
        // A 2nd concurrent load on the same healthy server waits while Total is full (only running == 0 may overflow).
        var h2 = Task.Run(() => fair.ChildrenAsync(Args(Folder(server, "backupDevices")) with { ConnectionId = healthy }, CancellationToken.None));
        SpinWait.SpinUntil(() => fair.RunningCount == 6, 15_000);
        // Another idle healthy server takes the last overflow slot (MaxTotal = 6) and completes immediately.
        var otherHealthy = await fair.ChildrenAsync(Args(Folder(server, "backupDevices")) with { ConnectionId = healthy2 }, CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(15));
        // Release h1 so h2 immediately takes healthy's guaranteed slot and completes.
        var h2StillWaiting = !h2.IsCompleted;
        holdHealthy.Release();
        var h1Res = await h1.WaitAsync(TimeSpan.FromSeconds(15));
        var h2Res = await h2.WaitAsync(TimeSpan.FromSeconds(15));
        var thirdHealthy = await fair.ChildrenAsync(Args(Folder(server, "backupDevices")) with { ConnectionId = healthy3 }, CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(15));

        // Cancelling a waiter queued while MaxTotal is full leaks no slot and leaves GlobalBusy exact for subsequent waiters.
        var holdCancelFillA = new SemaphoreSlim(0);
        var holdCancelFillB = new SemaphoreSlim(0);
        var cancelFillEntered = 0;
        var cancelHost = new FakeHost { Opening = (_, _) => Task.CompletedTask };
        using var cancelGate = new ExplorerService(cancelHost, new ExplorerOptions
        {
            PerConnection = 1,
            Total = 1,
            MaxTotal = 2,
            TestStatementFailure = async (_, stmt, ct) =>
            {
                if (stmt.Contains("sys.server_principals", StringComparison.Ordinal))
                {
                    Interlocked.Increment(ref cancelFillEntered);
                    await holdCancelFillA.WaitAsync(ct);
                }
                else if (stmt.Contains("sys.credentials", StringComparison.Ordinal))
                {
                    Interlocked.Increment(ref cancelFillEntered);
                    await holdCancelFillB.WaitAsync(ct);
                }
                return ConnectionFailureChecks.Sql(229, 5, 14, "server", "Permission denied.");
            }
        });
        var fill1 = Task.Run(() => cancelGate.ChildrenAsync(Args(Folder(server, "logins")) with { ConnectionId = Guid.NewGuid().ToString() }, CancellationToken.None));
        var fill2 = Task.Run(() => cancelGate.ChildrenAsync(Args(Folder(server, "credentials")) with { ConnectionId = Guid.NewGuid().ToString() }, CancellationToken.None));
        SpinWait.SpinUntil(() => Volatile.Read(ref cancelFillEntered) == 2 && cancelGate.GlobalBusy == 2, 15_000);
        using var cancelWaiterCts = new CancellationTokenSource();
        var cancelledWaiter = Task.Run(() => cancelGate.ChildrenAsync(Args(Folder(server, "backupDevices")) with { ConnectionId = Guid.NewGuid().ToString() }, cancelWaiterCts.Token));
        SpinWait.SpinUntil(() => cancelGate.GlobalWaiters == 1, 15_000);
        cancelWaiterCts.Cancel();
        var cancelledThrew = false;
        try { await cancelledWaiter.WaitAsync(TimeSpan.FromSeconds(15)); }
        catch (OperationCanceledException) { cancelledThrew = true; }
        var busyAfterCancel = cancelGate.GlobalBusy;
        var waitersAfterCancel = cancelGate.GlobalWaiters;
        var nextWaiter = Task.Run(() => cancelGate.ChildrenAsync(Args(Folder(server, "backupDevices")) with { ConnectionId = Guid.NewGuid().ToString() }, CancellationToken.None));
        SpinWait.SpinUntil(() => cancelGate.GlobalWaiters == 1, 15_000);
        holdCancelFillB.Release();
        var nextRes = await nextWaiter.WaitAsync(TimeSpan.FromSeconds(15));
        holdCancelFillA.Release();
        await Task.WhenAll(fill1, fill2).WaitAsync(TimeSpan.FromSeconds(15));

        stallA.Release(2);
        stallB.Release(2);
        await Task.WhenAll(stalledTasks).WaitAsync(TimeSpan.FromSeconds(15));
        check(busyWithOneHealthy == 5 && h2StillWaiting && otherHealthy.Error?.Code == "PERMISSION_DENIED" && h1Res.Error?.Code == "PERMISSION_DENIED"
            && h2Res.Error?.Code == "PERMISSION_DENIED" && thirdHealthy.Error?.Code == "PERMISSION_DENIED" && fair.GlobalBusy == 0
            && cancelledThrew && busyAfterCancel == 2 && waitersAfterCancel == 0 && nextRes.Error?.Code == "PERMISSION_DENIED" && cancelGate.GlobalBusy == 0,
            "fair global gate admits an idle healthy connection while dead servers fill Total, limits it to 1 overflow slot at a time, handles waiter cancellation without leaking slots, and releases cleanly: busy=" + busyWithOneHealthy + ", h2Waited=" + h2StillWaiting + ", busyAfterCancel=" + busyAfterCancel + ", waitersAfterCancel=" + waitersAfterCancel);
    }
}
