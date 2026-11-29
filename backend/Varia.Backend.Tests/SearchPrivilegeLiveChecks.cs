using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>Live checks of the object index for a low-privilege login (scratch only, and only where the server takes SQL logins;
/// docs/object-search.md, Saved index): a user whose only read is db_datareader, reached through two nested roles, with no VIEW
/// DEFINITION and SELECT denied on one schema. Its whole read holds exactly what sys.objects shows the login (tables, keys, a view
/// and a synonym, never the procedure, function, sequence, table type or the denied schema's table) with no definition it may not
/// read, passes the post-read check, and is then held from its file; DDL on what the login cannot see re-reads nothing, DDL on what
/// it can see re-reads only that; breaking the role chain, a database-wide DENY VIEW DEFINITION and a VIEW DEFINITION grant are each
/// a permissions change read whole. These run on every version the live suites reach (docs/testing.md, Version matrix).</summary>
internal static class SearchPrivilegeLiveChecks
{
    /// <summary>The fixture's objects, each as the index labels it, and whether db_datareader alone lets the login see it.</summary>
    private static readonly (string Name, string Hit, bool Visible)[] Fixture =
    [
        ("lo.Customers", "table:lo.Customers", true),
        ("lo.Orders", "table:lo.Orders", true),
        ("lo.v_orders", "view:lo.v_orders", true),
        ("lo.syn_orders", "synonym:lo.syn_orders", true),
        ("lo.usp_hidden", "procedure:lo.usp_hidden", false),
        ("lo.fn_scalar", "function:lo.fn_scalar", false),
        ("lo.seq_a", "sequence:lo.seq_a", false),
        ("dn.Secret", "table:dn.Secret", false),
    ];

    public static async Task RunAsync(Action<bool, string> check, SqlService service, string connectionId, Func<string, string, Task<SqlRun>> sql, string scratch,
        Func<string, ConnectOptions> live, JsonSerializerOptions json)
    {
        var integratedOnly = await sql("SELECT CONVERT(int, SERVERPROPERTY('IsIntegratedSecurityOnly'));", "master");
        if (integratedOnly.Scalar != "0")
        {
            Console.WriteLine("SKIP the low-privilege index checks: this server takes Windows authentication only.");
            return;
        }
        var database = scratch + "_lo";
        // Named as the sweep drops a run's own logins (_l and a tag), as its database is (_lo), so a crashed run leaves neither.
        var login = scratch + "_llo";
        var password = ScratchDatabase.Throwaway();
        var marker = "varia_lowpriv_" + Guid.NewGuid().ToString("N")[..8];
        string Bracket(string name) => "[" + name.Replace("]", "]]") + "]";
        string Quote(string text) => "N'" + text.Replace("'", "''") + "'";
        async Task Run(string text, string name)
        {
            var run = await sql(text, database);
            check(run.Error is null, "the low-privilege index checks " + name + ": " + run.Error);
        }
        var storeRoot = Directory.CreateTempSubdirectory("varia-index-lowpriv-live-").FullName;
        var storeFolder = Path.Combine(storeRoot, IndexStoreLimits.FolderName);
        var outcomes = new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.Ordinal);
        var checks = new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.Ordinal);
        var unverified = new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.Ordinal);
        string? low = null;
        var loginMade = false;
        async Task<T> Call<T>(string method, object args) => (T)await service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, json), json);
        var made = await sql("CREATE DATABASE " + Bracket(database) + ";", "master");
        check(made.Error is null, "the low-privilege index checks create their database: " + made.Error);
        try
        {
            var marked = await sql("EXEC sys.sp_addextendedproperty @name = N'" + ScratchDatabase.JobMarker + "', @value = 1;", database);
            check(marked.Error is null, "the low-privilege index checks mark their database as scratch: " + marked.Error);
            await Run("CREATE SCHEMA lo;", "create their schema");
            await Run("CREATE SCHEMA dn;", "create the denied schema");
            await Run("CREATE TABLE lo.Customers (id int CONSTRAINT pk_lo_customers PRIMARY KEY, name nvarchar(40));"
                + " CREATE TABLE lo.Orders (id int CONSTRAINT pk_lo_orders PRIMARY KEY, cid int CONSTRAINT fk_lo_orders REFERENCES lo.Customers (id),"
                + " amount money CONSTRAINT ck_lo_amount CHECK (amount >= 0)); CREATE INDEX ix_lo_amount ON lo.Orders (amount); CREATE TABLE dn.Secret (id int);",
                "create tables with keys, a constraint and an index");
            await Run("CREATE VIEW lo.v_orders AS SELECT id, amount, N'" + marker + "_view' AS m FROM lo.Orders;", "create a view");
            await Run("CREATE PROCEDURE lo.usp_hidden AS SELECT N'" + marker + "_proc' AS v;", "create a procedure");
            await Run("CREATE FUNCTION lo.fn_scalar() RETURNS int AS BEGIN RETURN 1; END;", "create a function");
            await Run("CREATE SYNONYM lo.syn_orders FOR lo.Orders; CREATE SEQUENCE lo.seq_a; CREATE TYPE lo.tt_lo AS TABLE (id int);", "create a synonym, a sequence and a table type");
            var created = await sql("CREATE LOGIN " + Bracket(login) + " WITH PASSWORD = " + Quote(password) + ", CHECK_POLICY = OFF;", "master");
            loginMade = created.Error is null;
            check(loginMade, "the low-privilege index checks create a login: " + created.Error);
            // The user reaches db_datareader only through two nested roles, and is denied one schema; nothing grants VIEW DEFINITION.
            await Run("CREATE USER " + Bracket(login) + " FOR LOGIN " + Bracket(login) + "; CREATE ROLE r_reader; CREATE ROLE r_mid;"
                + " ALTER ROLE db_datareader ADD MEMBER r_reader; ALTER ROLE r_reader ADD MEMBER r_mid; ALTER ROLE r_mid ADD MEMBER " + Bracket(login) + ";"
                + " DENY SELECT ON SCHEMA::dn TO r_mid;", "create a user in nested roles below db_datareader");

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
            List<string> Names(string id, string text) =>
                [.. service.Search.Search(new(id, Guid.NewGuid().ToString(), text, false, false, false, "all", Database: database), CancellationToken.None).Hits.Select(hit => hit.Object.Kind + ":" + hit.Label)];
            string Outcome(string name) => outcomes.GetValueOrDefault(name) ?? "none";
            int Reread() => Outcome(database).Split(':') is ["reread", var ids, _] ? int.Parse(ids, System.Globalization.CultureInfo.InvariantCulture) : -1;
            SqlSync? Saved(IndexStoreScope at, string name) => service.Search.Store.Find(at, IndexUnitKind.Database, name) is { } unit ? SqlSync.From(unit.Sync) : null;

            // What the server itself shows the login, through its own connection: the index must hold exactly that of the fixture.
            var lowOptions = live(database) with { Authentication = "sql", Username = login, Password = password };
            async Task<HashSet<string>> Shown()
            {
                await using var connection = new SqlConnection(new SqlConnectionStringBuilder(ConnectionSettings.Build(lowOptions).ConnectionString) { Pooling = false }.ConnectionString);
                await connection.OpenAsync();
                await using var command = new SqlCommand("SELECT s.name + N'.' + o.name FROM sys.objects AS o JOIN sys.schemas AS s ON s.schema_id = o.schema_id WHERE o.is_ms_shipped = 0;", connection);
                await using var reader = await command.ExecuteReaderAsync();
                var shown = new HashSet<string>(StringComparer.Ordinal);
                while (await reader.ReadAsync()) shown.Add(reader.GetString(0));
                return shown;
            }
            // A table and the objects it parents (keys, constraints, triggers), as the login sees them: what a selective re-read of it takes.
            async Task<int> Family(string table)
            {
                await using var connection = new SqlConnection(new SqlConnectionStringBuilder(ConnectionSettings.Build(lowOptions).ConnectionString) { Pooling = false }.ConnectionString);
                await connection.OpenAsync();
                await using var command = new SqlCommand("SELECT COUNT(*) FROM sys.objects WHERE object_id = OBJECT_ID(@t) OR parent_object_id = OBJECT_ID(@t);", connection);
                command.Parameters.AddWithValue("@t", table);
                return Convert.ToInt32(await command.ExecuteScalarAsync(), System.Globalization.CultureInfo.InvariantCulture);
            }
            string Mismatch(string id, HashSet<string> shown) => string.Join(", ", Fixture
                .Where(item => shown.Contains(item.Name) != Names(id, item.Name.Split('.')[1]).Contains(item.Hit))
                .Select(item => item.Name + (shown.Contains(item.Name) ? " shown, not indexed" : " indexed, not shown")));

            low = (await Call<ConnectionInfo>("connections.connect", live("master") with { Authentication = "sql", Username = login, Password = password })).Id;
            var lowScope = service.Search.ScopeOf(low, ((IObjectSearchHost)service).Profile(low))!;

            // The whole read: what sys.objects shows, no definition the login may not read, verified and saved.
            var first = await Session(low);
            var skipped = first.Status.Skipped.Where(skip => skip.Database == database || skip.Database is "master" or "msdb").Select(skip => skip.Code + (skip.Agent == true ? " (Agent)" : "")).ToList();
            check(skipped.Count == 0, "a db_datareader login's build skips nothing in its database, master or msdb (" + string.Join(", ", skipped) + ")");
            var shown = await Shown();
            check(Mismatch(low, shown) is "", "the index holds exactly the objects sys.objects shows the login (" + Mismatch(low, shown) + ")");
            check(Fixture.All(item => shown.Contains(item.Name) == item.Visible),
                "db_datareader through nested roles shows tables, a view and a synonym, but no procedure, function, sequence or denied schema's table ("
                + string.Join(", ", shown.Where(name => Fixture.Any(item => item.Name == name)).Order(StringComparer.Ordinal)) + ")");
            check(Names(low, "amount").Contains("column:lo.Orders.amount") && Names(low, "ix_lo_amount").Any(hit => hit.EndsWith("ix_lo_amount", StringComparison.Ordinal))
                && Names(low, "fk_lo_orders").Any(hit => hit.EndsWith("fk_lo_orders", StringComparison.Ordinal)) && Names(low, "tt_lo").Count == 0,
                "a readable table's columns, index and foreign key are indexed, a table type is not (" + string.Join(", ", Names(low, "amount").Concat(Names(low, "ix_lo_amount"))) + ")");
            check(Names(low, marker).Count == 0, "no definition the login may not VIEW DEFINITION is indexed: the view's and the procedure's text are not searchable (" + string.Join(", ", Names(low, marker)) + ")");
            check(!unverified.ContainsKey(database) && !unverified.ContainsKey("master") && !unverified.ContainsKey("msdb")
                && Saved(lowScope, database) is { PartsLeftOut: false } && Saved(lowScope, "master") is not null && Saved(lowScope, "msdb") is not null,
                "the low-privilege reads of its database, master and msdb pass the post-read check and are saved verified ("
                + string.Join(", ", unverified.Select(pair => (pair.Key == database ? "scratch" : pair.Key) + ": " + pair.Value)) + ")");

            // The administrator's index of the same database holds what the login may not see: the fixture is not merely empty.
            await Session(connectionId);
            check(Names(connectionId, marker + "_proc") is ["procedure:lo.usp_hidden"] && Names(connectionId, marker + "_view") is ["view:lo.v_orders"]
                && Names(connectionId, "tt_lo").Any(hit => hit.StartsWith("tableType:", StringComparison.Ordinal)),
                "an administrator's index of the same database holds the procedure, both definitions and the table type (" + string.Join(", ", Names(connectionId, "tt_lo")) + ")");

            await Session(low);
            check(Outcome(database) == "unchanged" && Outcome("master") == "unchanged" && Outcome("msdb") == "unchanged",
                "the login's next session holds its database, master and msdb from their files: its fingerprint is stable without VIEW DEFINITION ("
                + Outcome(database) + ", " + Outcome("master") + ", " + Outcome("msdb") + ")");

            // DDL the login cannot see changes nothing it reads; DDL it can see re-reads only that.
            await Run("ALTER PROCEDURE lo.usp_hidden AS SELECT N'" + marker + "_proc2' AS v;", "alter a procedure");
            await Run("CREATE PROCEDURE lo.usp_more AS SELECT 2 AS v;", "add a procedure");
            await Session(low);
            check(Outcome(database) == "unchanged", "procedures the login cannot see, altered and added, leave its read unchanged (" + Outcome(database) + ")");
            await Run("ALTER TABLE lo.Orders ADD " + marker + "_col int;", "add a column to a readable table");
            await Session(low);
            var family = await Family("lo.Orders");
            check(Reread() == family && family >= 4 && Names(low, marker + "_col") is [var column] && column == "column:lo.Orders." + marker + "_col" && !unverified.ContainsKey(database) && Saved(lowScope, database) is not null,
                "a column added to a readable table is read again selectively, it and the objects it parents only, verified and saved (" + Outcome(database) + ", " + family + " objects)");
            await Run("ALTER VIEW lo.v_orders AS SELECT id, N'" + marker + "_view2' AS m FROM lo.Orders;", "alter the view");
            await Session(low);
            check(Reread() == 1 && Names(low, marker + "_view").Count == 0 && Names(low, "v_orders") is ["view:lo.v_orders"],
                "an altered view is read again on its own, its new definition still not indexed for the login (" + Outcome(database) + "; " + string.Join(", ", Names(low, marker + "_view")) + "; "
                + string.Join(", ", Names(low, "v_orders")) + ")");

            // The role chain broken in the middle: a permissions change, read whole, and the tables are gone with it; then restored.
            await Run("ALTER ROLE r_reader DROP MEMBER r_mid;", "break the nested role chain");
            await Session(low);
            shown = await Shown();
            check(Outcome(database) == "permissions" && !shown.Contains("lo.Orders") && Mismatch(low, shown) is "" && Saved(lowScope, database) is not null && !unverified.ContainsKey(database) && Names(low, marker).Count == 0,
                "breaking the nested role chain is a permissions change, read whole without the tables it no longer reads (" + Outcome(database) + "; " + Mismatch(low, shown) + ")");
            await Run("ALTER ROLE r_reader ADD MEMBER r_mid;", "restore the nested role chain");
            await Session(low);
            shown = await Shown();
            check(Outcome(database) == "permissions" && shown.Contains("lo.Orders") && Mismatch(low, shown) is "" && !unverified.ContainsKey(database) && Names(low, marker + "_view").Count == 0 && Names(low, marker + "_proc").Count == 0,
                "restoring it is another, read whole with the tables back (" + Outcome(database) + "; " + Mismatch(low, shown) + ")");

            // DENY VIEW DEFINITION on the whole database hides even the tables the login may read.
            await Run("DENY VIEW DEFINITION TO r_mid;", "deny VIEW DEFINITION database-wide");
            await Session(low);
            shown = await Shown();
            check(Outcome(database) == "permissions" && Mismatch(low, shown) is "" && !unverified.ContainsKey(database) && !Fixture.Any(item => shown.Contains(item.Name))
                && !Names(low, "Orders").Concat(Names(low, "amount")).Any(hit => hit.Contains(":lo.", StringComparison.Ordinal)),
                "a database-wide DENY VIEW DEFINITION is a permissions change that hides every fixture object, readable tables and their columns included, from sys.objects and the index (" + string.Join(", ", Names(low, "Orders").Concat(Names(low, "amount")).Where(hit => hit.Contains(":lo.", StringComparison.Ordinal))) + "; "
                + Outcome(database) + "; " + shown.Count(name => Fixture.Any(item => item.Name == name)) + " fixture objects shown; " + Mismatch(low, shown) + ")");
            await Run("REVOKE VIEW DEFINITION FROM r_mid;", "revoke the deny");
            await Session(low);
            shown = await Shown();
            check(Outcome(database) == "permissions" && Mismatch(low, shown) is "" && Fixture.All(item => shown.Contains(item.Name) == item.Visible) && !unverified.ContainsKey(database)
                && Names(low, marker + "_view").Count == 0 && Names(low, marker + "_proc").Count == 0,
                "revoking the deny is read whole again, verified, with what the login sees again and still without definitions (" + Outcome(database) + "; " + Mismatch(low, shown) + ")");

            // VIEW DEFINITION granted on the view (an explicit refresh, as Object Explorer's Refresh sends): its text becomes searchable.
            await Run("GRANT VIEW DEFINITION ON OBJECT::lo.v_orders TO r_mid;", "grant VIEW DEFINITION on the view");
            checks.Clear();
            unverified.Clear();
            await service.Search.IndexAsync(new(low, Guid.NewGuid().ToString(), Stale: true, Database: database), CancellationToken.None);
            await service.Search.Store.Idle();
            check(checks.GetValueOrDefault(database) == "permissions" && Names(low, marker + "_view2") is ["view:lo.v_orders"] && Names(low, marker + "_proc").Count == 0 && !unverified.ContainsKey(database),
                "an explicit refresh sees VIEW DEFINITION granted on the view and indexes its definition, still not the procedure's (" + checks.GetValueOrDefault(database) + ")");
        }
        finally
        {
            service.Search.ReloadOutcome = null;
            service.Search.CheckOutcome = null;
            service.Search.VerifyOutcome = null;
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
                // Dropped even when a step above threw, so a failed cleanup leaves no database or login for the 6-hour sweep.
                await DropAsync();
            }
        }
        async Task DropAsync()
        {
            await sql("IF DB_ID(" + Quote(database) + ") IS NOT NULL BEGIN ALTER DATABASE " + Bracket(database) + " SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE " + Bracket(database) + "; END", "master");
            if (loginMade) await sql("IF EXISTS (SELECT 1 FROM sys.server_principals WHERE name = " + Quote(login) + ") DROP LOGIN " + Bracket(login) + ";", "master");
        }
    }
}
