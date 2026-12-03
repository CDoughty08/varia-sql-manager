using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>Live checks of the hardened fingerprint (scratch only; docs/object-search.md, Saved index): whole reads of a database with heaps, graph, ledger and temporal tables, Query Store, an encrypted
/// module, a plan guide and a DDL trigger, and of master and msdb, are saved verified; DDL a read saw and that was then rolled back
/// leaves the read unverified, whole or selective; ownership, schema owners and the diagram-support property are changes; a
/// re-read widens to referencing and history tables; a nested role granted and revoked to a low-privilege login reads the database
/// whole, on sessions that sign in again; containment is part of the identity; the shared system objects' key is stable.</summary>
internal static class SearchHardeningLiveChecks
{
    public static async Task RunAsync(Action<bool, string> check, SqlService service, string connectionId, Func<string, string, Task<SqlRun>> sql, string scratch,
        Func<string, ConnectOptions> live, JsonSerializerOptions json)
    {
        var database = scratch + "_hd";
        string Bracket(string name) => "[" + name.Replace("]", "]]") + "]";
        string Quote(string text) => "N'" + text.Replace("'", "''") + "'";
        var marker = "varia_harden_" + Guid.NewGuid().ToString("N")[..8];
        // Named as the sweep drops a run's own logins (_l and a tag), as its database is (_hd), so a crashed run leaves neither.
        var login = scratch + "_lhd";
        var password = ScratchDatabase.Throwaway();
        async Task Run(string text, string name)
        {
            var run = await sql(text, database);
            check(run.Error is null, "the hardening checks " + name + ": " + run.Error);
        }
        var storeRoot = Directory.CreateTempSubdirectory("varia-index-harden-live-").FullName;
        var storeFolder = Path.Combine(storeRoot, IndexStoreLimits.FolderName);
        var outcomes = new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.Ordinal);
        var checks = new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.Ordinal);
        var unverified = new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.Ordinal);
        string? low = null;
        async Task<T> Call<T>(string method, object args) => (T)await service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, json), json);
        var made = await sql("CREATE DATABASE " + Bracket(database) + ";", "master");
        check(made.Error is null, "the hardening checks create their database: " + made.Error);
        try
        {
            // Marked as the sweep wants it, so a crashed run's database is dropped by the next run's sweep.
            var marked = await sql("EXEC sys.sp_addextendedproperty @name = N'" + ScratchDatabase.JobMarker + "', @value = 1;", database);
            check(marked.Error is null, "the hardening checks mark their database as scratch: " + marked.Error);
            var major = int.Parse((await sql("SELECT CONVERT(int, SERVERPROPERTY('ProductMajorVersion'));", "master")).Scalar ?? "0", System.Globalization.CultureInfo.InvariantCulture);
            await Run("CREATE SCHEMA hd;", "create their schema");
            await Run("CREATE SCHEMA hd2;", "create a second schema");
            await Run("CREATE TABLE hd.Heap (id int, note nvarchar(20) CONSTRAINT df_heap DEFAULT (N'x'), CONSTRAINT ck_heap CHECK (id > 0)); ALTER TABLE hd.Heap ADD twice AS (id * 2);",
                "create a heap with a computed column and constraints");
            await Run("CREATE TABLE hd.Parent (id int CONSTRAINT pk_parent PRIMARY KEY); CREATE TABLE hd.Child (id int, pid int CONSTRAINT fk_child REFERENCES hd.Parent (id));", "create a foreign key");
            await Run("CREATE TABLE hd.Prices (id int CONSTRAINT pk_prices PRIMARY KEY, rate int, vf datetime2 GENERATED ALWAYS AS ROW START, vt datetime2 GENERATED ALWAYS AS ROW END,"
                + " PERIOD FOR SYSTEM_TIME (vf, vt)) WITH (SYSTEM_VERSIONING = ON (HISTORY_TABLE = hd.Prices_History));", "create a temporal table");
            if (major >= 14) await Run("CREATE TABLE hd.Person (id int) AS NODE; CREATE TABLE hd.Knows AS EDGE;", "create graph tables");
            if (major >= 16) await Run("CREATE TABLE hd.Ledgered (id int CONSTRAINT pk_ledgered PRIMARY KEY, v int) WITH (SYSTEM_VERSIONING = ON, LEDGER = ON);", "create a ledger table");
            await Run("ALTER DATABASE CURRENT SET QUERY_STORE = ON;", "turn Query Store on");
            await Run("CREATE PROCEDURE hd.usp_a AS SELECT N'" + marker + "_a' AS v;", "create a procedure");
            await Run("CREATE PROCEDURE hd2.usp_b AS SELECT 1 AS v;", "create a procedure its schema owns");
            await Run("CREATE PROCEDURE hd.usp_text AS SELECT N'" + marker + "_text', N'" + new string('x', 6000) + "' AS v;", "create a long procedure");
            await Run("CREATE PROCEDURE hd.usp_hidden WITH ENCRYPTION AS SELECT 1 AS v;", "create an encrypted procedure");
            await Run("CREATE TRIGGER tr_hd ON DATABASE FOR CREATE_SYNONYM AS DECLARE @v nvarchar(64) = N'" + marker + "_ddl';", "create a database DDL trigger");
            await Run("EXEC sp_create_plan_guide @name = N'pg_" + marker + "', @stmt = N'SELECT id FROM hd.Heap WHERE id > 1', @type = N'SQL', @module_or_batch = NULL, @params = NULL, @hints = N'OPTION (MAXDOP 1)';",
                "create a plan guide");
            await Run("CREATE USER hd_owner WITHOUT LOGIN;", "create a user to own objects");

            service.Search.Store.Configure(new("encrypted", storeFolder, IndexStoreLimits.DefaultDiskMiB, Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))));
            await service.Search.Store.Idle();
            service.Search.ReloadOutcome = (name, outcome) => outcomes[name] = outcome;
            service.Search.CheckOutcome = (name, outcome) => checks[name] = outcome;
            service.Search.VerifyOutcome = (name, why) => unverified[name] = why;
            async Task<ObjectIndexResult> Session(string id)
            {
                outcomes.Clear();
                unverified.Clear();
                service.Search.Forget(id);
                var result = await service.Search.IndexAsync(new(id, Guid.NewGuid().ToString()), CancellationToken.None);
                await service.Search.Store.Idle();
                return result;
            }
            async Task<ObjectIndexStatus> Refresh(string id)
            {
                checks.Clear();
                unverified.Clear();
                var result = await service.Search.IndexAsync(new(id, Guid.NewGuid().ToString(), Stale: true, Database: database), CancellationToken.None);
                await service.Search.Store.Idle();
                return result.Status;
            }
            List<string> Names(string id, string text) =>
                [.. service.Search.Search(new(id, Guid.NewGuid().ToString(), text, false, false, false, "all", Database: database), CancellationToken.None).Hits.Select(hit => hit.Object.Kind + ":" + hit.Label)];
            var scope = service.Search.ScopeOf(connectionId, ((IObjectSearchHost)service).Profile(connectionId))!;
            SqlSync? Saved(IndexStoreScope at, string name) => service.Search.Store.Find(at, IndexUnitKind.Database, name) is { } unit ? SqlSync.From(unit.Sync) : null;
            async Task<int> Objects(string tables)
            {
                var ids = "(" + string.Join(", ", tables.Split(',').Select(table => "OBJECT_ID(" + Quote(table.Trim()) + ")")) + ")";
                var count = await sql("SELECT COUNT(*) FROM sys.objects WHERE object_id IN " + ids + " OR parent_object_id IN " + ids + ";", database);
                return int.Parse(count.Scalar ?? "-1", System.Globalization.CultureInfo.InvariantCulture);
            }
            int Reread() => outcomes.GetValueOrDefault(database)?.Split(':') is ["reread", var ids, _] ? int.Parse(ids, System.Globalization.CultureInfo.InvariantCulture) : -1;

            // Whole reads verified on every shape the batch reads, and on master and msdb.
            await Session(connectionId);
            check(!unverified.ContainsKey(database) && !unverified.ContainsKey("master") && !unverified.ContainsKey("msdb")
                && Saved(scope, database) is { PartsLeftOut: false } && Saved(scope, "master") is not null && Saved(scope, "msdb") is not null,
                "whole reads of a database with heaps" + (major >= 14 ? ", graph" : "") + (major >= 16 ? ", ledger" : "") + " and temporal tables, Query Store, an encrypted module, a plan guide and a DDL trigger,"
                + " and of master and msdb, pass the post-read check and are saved verified (" + string.Join(", ", unverified.Select(pair => (pair.Key == database ? "scratch" : pair.Key) + ": " + pair.Value)) + ")");
            await Session(connectionId);
            check(outcomes.GetValueOrDefault(database) == "unchanged" && outcomes.GetValueOrDefault("master") == "unchanged" && outcomes.GetValueOrDefault("msdb") == "unchanged",
                "and the next session holds each of them from its file (" + outcomes.GetValueOrDefault(database) + ", " + outcomes.GetValueOrDefault("master") + ", " + outcomes.GetValueOrDefault("msdb") + ")");
            var resource = service.Search.IndexOf(connectionId)?.Resource?.Key;
            await Session(connectionId);
            check(resource is not null && service.Search.IndexOf(connectionId)?.Resource?.Key == resource,
                "the shared system objects' key (their summed hashes) is the same from one session to the next");

            // Selective: a long text re-read is verified with its length.
            await Run("ALTER PROCEDURE hd.usp_text AS SELECT N'" + marker + "_longer', N'" + new string('y', 9000) + "' AS v;", "alter the long procedure");
            await Session(connectionId);
            check(Reread() == 1 && !unverified.ContainsKey(database) && Saved(scope, database) is not null && Names(connectionId, marker + "_longer") is ["procedure:hd.usp_text"],
                "a selective re-read of an off-row definition passes its check, lengths summed (" + outcomes.GetValueOrDefault(database) + ")");

            // DDL a read saw, then rolled back before its check, leaves the read unverified, selective or whole.
            SqlConnection? open = null;
            void Uncommitted(string text)
            {
                service.Search.BeforeRead = async name =>
                {
                    if (name != database) return;
                    service.Search.BeforeRead = null;
                    open = new SqlConnection(new SqlConnectionStringBuilder(ConnectionSettings.Build(live(database)).ConnectionString) { Pooling = false }.ConnectionString);
                    await open.OpenAsync();
                    await using var command = new SqlCommand("BEGIN TRANSACTION; EXEC (" + Quote(text) + ");", open);
                    await command.ExecuteNonQueryAsync();
                };
                service.Search.AfterRead = async name =>
                {
                    if (name != database || open is null) return;
                    service.Search.AfterRead = null;
                    await using (var command = new SqlCommand("IF @@TRANCOUNT > 0 ROLLBACK;", open)) await command.ExecuteNonQueryAsync();
                    await open.DisposeAsync();
                    open = null;
                };
            }
            void Committed()
            {
                service.Search.BeforeRead = null;
                service.Search.AfterRead = null;
                open?.Dispose();
                open = null;
            }
            // A module's definition under open DDL is locked against the read (it waits, then reads the database whole); a table's
            // catalog rows are not, so the read sees an uncommitted change to them.
            await Run("ALTER TABLE hd.Child ADD c1 int;", "alter a table");
            Uncommitted("ALTER TABLE hd.Child ADD " + marker + "_ghost int;");
            try { await Session(connectionId); }
            finally { Committed(); }
            check(Reread() == 2 && unverified.GetValueOrDefault(database) == "objects" && service.Search.Store.Find(scope, IndexUnitKind.Database, database) is { Sync.Length: 0 },
                "a selective re-read that saw a column added and rolled back before its check is saved unverified: its objects' hashes are not the committed ones ("
                + outcomes.GetValueOrDefault(database) + ", " + unverified.GetValueOrDefault(database) + ")");
            await Session(connectionId);
            check(outcomes.GetValueOrDefault(database) == "unverifiable" && Names(connectionId, marker + "_ghost").Count == 0 && Names(connectionId, "c1").Contains("column:hd.Child.c1"),
                "and the next session reads it whole, as committed (" + outcomes.GetValueOrDefault(database) + ")");
            service.Search.Forget(connectionId);
            await service.Search.Store.ClearAsync();
            await service.Search.Store.Idle();
            Uncommitted("CREATE TABLE hd." + marker + "_ghost (id int);");
            try { await Session(connectionId); }
            finally { Committed(); }
            check(unverified.GetValueOrDefault(database) == "objects" && Saved(scope, database) is null,
                "a whole read that saw a table created and rolled back is saved unverified (" + unverified.GetValueOrDefault(database) + ")");
            service.Search.Forget(connectionId);
            await service.Search.Store.ClearAsync();
            await service.Search.Store.Idle();
            Uncommitted("CREATE TYPE hd." + marker + "_tt AS TABLE (id int, note nvarchar(20));");
            try { await Session(connectionId); }
            finally { Committed(); }
            check(unverified.GetValueOrDefault(database) == "counts" && Saved(scope, database) is null,
                "a whole read that saw a table type (no hashed object, but its columns read) created and rolled back fails on its counts (" + unverified.GetValueOrDefault(database) + ")");
            await Session(connectionId);
            await Session(connectionId);
            check(outcomes.GetValueOrDefault(database) == "unchanged", "and is read whole and saved verified after it (" + outcomes.GetValueOrDefault(database) + ")");

            // Ownership and the diagram-support property: each a change to the object, read again with its children.
            await Run("ALTER AUTHORIZATION ON OBJECT::hd.usp_a TO hd_owner;", "change a procedure's owner");
            await Session(connectionId);
            check(Reread() == 1, "a procedure whose owner changed is read again (" + outcomes.GetValueOrDefault(database) + ")");
            await Run("ALTER AUTHORIZATION ON SCHEMA::hd2 TO hd_owner;", "change a schema's owner");
            await Session(connectionId);
            check(Reread() == 1, "a schema whose owner changed reads again the object it owns through the schema (" + outcomes.GetValueOrDefault(database) + ")");
            await Run("EXEC sys.sp_addextendedproperty @name = N'microsoft_database_tools_support', @value = 1, @level0type = N'SCHEMA', @level0name = N'hd', @level1type = N'TABLE', @level1name = N'Heap';",
                "mark a table as diagram support");
            await Session(connectionId);
            var heap = await Objects("hd.Heap");
            check(Reread() == heap && heap >= 3, "a table given the diagram-support property is read again with its children (" + outcomes.GetValueOrDefault(database) + ", " + heap + " objects)");

            // A re-read table brings the tables whose foreign keys reference it, and a current table its history table.
            await Run("ALTER TABLE hd.Parent ADD x int;", "alter a referenced table");
            await Session(connectionId);
            var keyed = await Objects("hd.Parent, hd.Child");
            check(Reread() == keyed && keyed == 4, "a referenced table is read again with the table whose foreign key references it (" + outcomes.GetValueOrDefault(database) + ", " + keyed + " objects)");
            await Run("EXEC sp_rename N'hd.Prices', N'Rates';", "rename a temporal table");
            await Session(connectionId);
            var versioned = await Objects("hd.Rates, hd.Prices_History");
            check(Reread() == versioned && Names(connectionId, "Prices_History").Count > 0,
                "a current table read again brings its history table (" + outcomes.GetValueOrDefault(database) + ", " + versioned + " objects)");

            await using (var pooled = ((IObjectSearchHost)service).Connection(connectionId, null))
                check(new SqlConnectionStringBuilder(pooled.ConnectionString).LoadBalanceTimeout == 900, "the index's pooled sessions are closed when they come back past 15 minutes");

            // Permissions: a low-privilege login granted a nested role, then losing it (a SQL login, so only where the server takes them).
            var integratedOnly = await sql("SELECT CONVERT(int, SERVERPROPERTY('IsIntegratedSecurityOnly'));", "master");
            if (integratedOnly.Scalar == "0") await PermissionSteps();
            else Console.WriteLine("SKIP the hardening checks' permission steps: this server takes Windows authentication only.");
            async Task PermissionSteps()
            {
            var created = await sql("CREATE LOGIN " + Bracket(login) + " WITH PASSWORD = " + Quote(password) + ", CHECK_POLICY = OFF;", "master");
            check(created.Error is null, "the hardening checks create a login: " + created.Error);
            await Run("CREATE USER " + Bracket(login) + " FOR LOGIN " + Bracket(login) + "; CREATE ROLE r_inner; CREATE ROLE r_outer; ALTER ROLE r_outer ADD MEMBER " + Bracket(login) + ";"
                + " GRANT VIEW DEFINITION ON SCHEMA::hd TO r_inner;", "create a user in nested roles");
            low = (await Call<ConnectionInfo>("connections.connect", live("master") with { Authentication = "sql", Username = login, Password = password })).Id;
            var lowScope = service.Search.ScopeOf(low, ((IObjectSearchHost)service).Profile(low))!;
            await Session(low);
            check(Names(low, marker + "_longer").Count == 0 && Saved(lowScope, database) is not null, "a login without VIEW DEFINITION does not see the schema's procedures");
            await Run("ALTER ROLE r_inner ADD MEMBER r_outer;", "nest the role");
            var refreshClears = service.SearchPoolClears;
            var granted = await Refresh(low);
            check(service.SearchPoolClears == refreshClears + 1, "an explicit refresh clears the index's pools once, its check's permissions change no more ("
                + (service.SearchPoolClears - refreshClears) + ")");
            check(checks.GetValueOrDefault(database) == "permissions" && Names(low, marker + "_longer") is ["procedure:hd.usp_text"] && Saved(lowScope, database) is not null,
                "an explicit refresh sees a nested role granted as a permissions change, and reads the database whole with what the login now sees ("
                + checks.GetValueOrDefault(database) + "; " + string.Join(",", granted.Skipped.Select(skip => skip.Code)) + ")");
            await Run("ALTER ROLE r_inner DROP MEMBER r_outer;", "take the nested role away");
            // The next session's reload enters the database again, which reads the login's roles as they are: the permissions digest
            // (its user token) changes, so it reads the database whole.
            var permissions = service.Search.SqlReloads.Permissions;
            var clears = service.SearchPoolClears;
            await Session(low);
            check(service.SearchPoolClears == clears + 1,
                "a session's build clears the index's pools once before it reads, and a reload that finds the permissions changed clears no more ("
                + (service.SearchPoolClears - clears) + ")");
            check(service.Search.SqlReloads.Permissions > permissions && outcomes.GetValueOrDefault(database) == "permissions" && Names(low, marker + "_longer").Count == 0,
                "a session after the role was taken away reads the database whole, without what it no longer sees (" + outcomes.GetValueOrDefault(database) + ")");
            await Session(low);
            check(outcomes.GetValueOrDefault(database) == "unchanged", "and is then held from its file (" + outcomes.GetValueOrDefault(database) + ")");
            // A check of what was marked stale (no explicit refresh, so nothing is cleared first): the permissions digest changes with
            // the role granted since, so the check reads the database whole with what the login now sees.
            await Run("ALTER ROLE r_inner ADD MEMBER r_outer;", "nest the role again");
            checks.Clear();
            service.Search.MarkSqlStale(low, database);
            clears = service.SearchPoolClears;
            await service.Search.IndexAsync(new(low, Guid.NewGuid().ToString(), Stale: true), CancellationToken.None);
            await service.Search.Store.Idle();
            check(checks.GetValueOrDefault(database) == "permissions" && Names(low, marker + "_longer") is ["procedure:hd.usp_text"] && service.SearchPoolClears == clears + 1,
                "a marked database's check that finds the login's permissions changed clears the index's pools once and reads it whole, with what the login now sees ("
                + checks.GetValueOrDefault(database) + ", " + (service.SearchPoolClears - clears) + " clears)");
            // A grant to the user itself (no role changes): the permissions digest's grants change, read whole both ways.
            await Run("GRANT VIEW DEFINITION ON SCHEMA::hd2 TO " + Bracket(login) + ";", "grant the user a schema directly");
            await Session(low);
            var direct = outcomes.GetValueOrDefault(database);
            var shown = Names(low, "usp_b");
            await Run("REVOKE VIEW DEFINITION ON SCHEMA::hd2 FROM " + Bracket(login) + ";", "revoke the direct grant");
            await Session(low);
            check(direct == "permissions" && shown is ["procedure:hd2.usp_b"] && outcomes.GetValueOrDefault(database) == "permissions" && Names(low, "usp_b").Count == 0,
                "a grant made to the user directly, and its revoke, are each read whole at the next session (" + direct + ", " + outcomes.GetValueOrDefault(database) + ")");
            }

            // Containment is the database's identity (it fixes the catalog collation).
            var contained = await sql("SELECT CONVERT(int, value_in_use) FROM sys.configurations WHERE name = N'contained database authentication';", "master");
            if (contained.Scalar == "1")
            {
                SqlConnection.ClearAllPools();
                var partial = await sql("ALTER DATABASE " + Bracket(database) + " SET SINGLE_USER WITH ROLLBACK IMMEDIATE; ALTER DATABASE " + Bracket(database) + " SET CONTAINMENT = PARTIAL;"
                    + " ALTER DATABASE " + Bracket(database) + " SET MULTI_USER;", "master");
                check(partial.Error is null, "the hardening checks make the database partially contained: " + partial.Error);
                await Session(connectionId);
                check(outcomes.GetValueOrDefault(database) == "identity", "a database made partially contained is another database: read whole (" + outcomes.GetValueOrDefault(database) + ")");
            }
            else Console.WriteLine("SKIP the containment reload check: contained database authentication is off on this server.");
        }
        finally
        {
            service.Search.ReloadOutcome = null;
            service.Search.CheckOutcome = null;
            service.Search.VerifyOutcome = null;
            service.Search.BeforeRead = null;
            service.Search.AfterRead = null;
            try
            {
                if (low is not null) await Call<object>("connections.disconnect", new ConnectionArgs(low));
                service.Search.Store.Configure(new("disabled", storeFolder, IndexStoreLimits.DefaultDiskMiB));
                await service.Search.Store.Idle();
            }
            finally
            {
                try { Directory.Delete(storeRoot, recursive: true); }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
                SqlConnection.ClearAllPools();
            }
            await sql("IF DB_ID(" + Quote(database) + ") IS NOT NULL BEGIN ALTER DATABASE " + Bracket(database) + " SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE " + Bracket(database) + "; END", "master");
            await sql("IF EXISTS (SELECT 1 FROM sys.server_principals WHERE name = " + Quote(login) + ") DROP LOGIN " + Bracket(login) + ";", "master");
        }
    }
}
