using System.Diagnostics;
using System.Security.Cryptography;
using Microsoft.Data.SqlClient;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>Live SQL Server reload checks (scratch only; docs/object-search.md, Saved index): each "new session" drops the
/// connection's index and builds again on the same store. A database unchanged since its file was saved is held from the file and
/// read no further, its file not written again; a rename, and then an altered view and procedure, a new table, a dropped
/// procedure and a column added, are each read again alone; a database dropped and created again under its name is read whole;
/// auto-created statistics are never indexed; a fingerprint that fails or takes too long falls back to a whole read.</summary>
internal static class SearchReloadLiveChecks
{
    public static async Task RunAsync(Action<bool, string> check, SqlService service, string connectionId, Func<string, string, Task<SqlRun>> sql, string scratch)
    {
        var database = scratch + "_rl";
        string Bracket(string name) => "[" + name.Replace("]", "]]") + "]";
        var marker = "varia_reload_" + Guid.NewGuid().ToString("N")[..8];
        async Task Run(string text, string name)
        {
            var run = await sql(text, database);
            check(run.Error is null, "the reload checks " + name + ": " + run.Error);
        }
        var made = await sql("CREATE DATABASE " + Bracket(database) + ";", "master");
        check(made.Error is null, "the reload checks create their database: " + made.Error);
        var storeRoot = Directory.CreateTempSubdirectory("varia-index-reload-live-").FullName;
        var storeFolder = Path.Combine(storeRoot, IndexStoreLimits.FolderName);
        var outcomes = new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.Ordinal);
        var forcedAtStart = service.Search.Budget.CreditForced;
        try
        {
            await Run("CREATE SCHEMA rl;", "create their schema");
            await Run("CREATE TABLE rl.Orders (id int PRIMARY KEY, amount int, note int); CREATE TABLE rl.Old_Name (id int);"
                + " INSERT rl.Orders VALUES (1, 2, 3), (2, 3, 4); DECLARE @n int; SELECT @n = COUNT(*) FROM rl.Orders WHERE amount = 2;", "create tables and an auto-created statistic");
            await Run("CREATE VIEW rl.vw_orders AS SELECT id AS c, N'" + marker + "_one' AS v FROM rl.Orders;", "create a view");
            await Run("CREATE PROCEDURE rl.usp_keep AS SELECT N'" + marker + "_keep' AS v;", "create a procedure");
            await Run("CREATE PROCEDURE rl.usp_gone AS SELECT 2;", "create a procedure to drop");
            await Run("CREATE TRIGGER tr_rl ON DATABASE FOR CREATE_SYNONYM AS DECLARE @v nvarchar(64) = N'" + marker + "_ddl';", "create a database DDL trigger");
            var auto = await sql("SELECT COUNT(*) FROM sys.stats WHERE object_id = OBJECT_ID(N'rl.Orders') AND auto_created = 1;", database);
            check(auto.Error is null && int.TryParse(auto.Scalar, out var autos) && autos >= 1, "the server created an auto statistic on the scratch table (" + auto.Scalar + ")");

            service.Search.Store.Configure(new("encrypted", storeFolder, IndexStoreLimits.DefaultDiskMiB, Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))));
            await service.Search.Store.Idle();
            service.Search.ReloadOutcome = (name, outcome) => { if (name == database) outcomes[name] = outcome; };
            async Task<ObjectIndexResult> Session()
            {
                outcomes.Clear();
                service.Search.Forget(connectionId);
                var result = await service.Search.IndexAsync(new(connectionId, Guid.NewGuid().ToString()), CancellationToken.None);
                await service.Search.Store.Idle();
                return result;
            }
            async Task<List<string>> Names(string text) =>
                [.. service.Search.Search(new(connectionId, Guid.NewGuid().ToString(), text, false, false, false, "all", Database: database), CancellationToken.None).Hits.Select(hit => hit.Object.Kind + ":" + hit.Label)];
            async Task<List<string>> SearchWithColdAsync(string text)
            {
                var initial = service.Search.Search(new(connectionId, Guid.NewGuid().ToString(), text, false, false, false, "all", Database: database, Surface: "tab:rl"), CancellationToken.None);
                var hits = initial.Hits.Select(hit => hit.Object.Kind + ":" + hit.Label).ToList();
                var cold = initial.Cold;
                while (cold is { Done: false })
                {
                    var more = await service.Search.SearchMoreAsync(new(connectionId, cold.SearchId), CancellationToken.None);
                    foreach (var hit in more.Hits) hits.Add(hit.Object.Kind + ":" + hit.Label);
                    if (more.Done) break;
                }
                if (cold is not null) service.Search.SearchClose(new(connectionId, cold.SearchId));
                return hits;
            }
            var scope = service.Search.ScopeOf(connectionId, ((IObjectSearchHost)service).Profile(connectionId))!;
            // The unit's generation and sealed header: the same while it is not saved again.
            byte[] FileBytes() => service.Search.Store.Find(scope, IndexUnitKind.Database, database) is { } unit ? IndexStoreFolder.Row(storeFolder, unit.Name) : [];

            service.Search.Forget(connectionId);
            await service.Search.Store.Idle();
            var usedAtStart = service.Search.Budget.Used;
            var first = await Session();
            var savedUnit = service.Search.Store.Find(scope, IndexUnitKind.Database, database);
            check(first.Status.State == "ready" && savedUnit is not null && SqlSync.From(savedUnit.Sync) is { Definitions: true, Children: true } && !outcomes.ContainsKey(database),
                "a first session reads the database whole and saves it with its fingerprint");
            check(!(await Names("_WA_Sys_")).Any(hit => hit.Contains(":rl.", StringComparison.Ordinal)) && (await Names("PK__Orders")).Count > 0, "auto-created statistics are not indexed; the primary key's are");

            // An unchanged database: held from the file, nothing read again, the file not written again.
            var before = FileBytes();
            var counts = service.Search.SqlReloads;
            var watch = Stopwatch.StartNew();
            await Session();
            var unchangedMs = watch.ElapsedMilliseconds;
            var after = service.Search.SqlReloads;
            check(outcomes.GetValueOrDefault(database) == "unchanged" && after.Unchanged > counts.Unchanged && before.Length > 0 && before.AsSpan().SequenceEqual(FileBytes())
                && service.Search.IndexOf(connectionId)?.Get(database) is { SaveWhenHeld: false } held && held.Sync.Span.SequenceEqual(savedUnit!.Sync)
                && held.IsHot(IndexLedgerTier.Names) && !held.IsHot(IndexLedgerTier.Definitions) && !held.IsHot(IndexLedgerTier.Listing),
                "an unchanged database is held from its file (Names hot, Definitions/Listing cold), read no further and not saved again (" + outcomes.GetValueOrDefault(database) + ", " + unchangedMs + " ms for the session)");
            check(await Names("usp_keep") is ["procedure:rl.usp_keep"] && await SearchWithColdAsync(marker + "_keep") is ["procedure:rl.usp_keep"],
                "and what it holds is searchable (object name hot, cold definition via cold search)");

            // A rename alone (its date changes too, but the row's checksum is what tells it apart either way).
            await Run("EXEC sp_rename N'rl.Old_Name', N'New_Name';", "rename a table");
            await Session();
            check(outcomes.GetValueOrDefault(database) is { } renamed && renamed.StartsWith("reread:1:", StringComparison.Ordinal)
                && (await Names("New_Name")).Contains("table:rl.New_Name") && !(await Names("Old_Name")).Any(hit => hit.StartsWith("table:rl.", StringComparison.Ordinal)),
                "a renamed table is read again alone and found by its new name (" + outcomes.GetValueOrDefault(database) + ")");
            check((await Names(marker + "_ddl")).Count == 1, "a database DDL trigger (not in sys.objects, so in no listing) keeps its definition through a selective re-read");

            // An altered view and procedure, a new table, a dropped procedure and a column added: only those are read again.
            await Run("ALTER VIEW rl.vw_orders AS SELECT id AS c, N'" + marker + "_two' AS v FROM rl.Orders;", "alter the view");
            await Run("DROP PROCEDURE rl.usp_gone; CREATE TABLE rl.Added (id int); ALTER TABLE rl.Orders ADD " + marker + "_col int;", "drop, create and alter");
            await Run("ALTER PROCEDURE rl.usp_keep AS SELECT N'" + marker + "_kept' AS v;", "alter the procedure");
            await Session();
            var outcome = outcomes.GetValueOrDefault(database) ?? "";
            var parts = outcome.Split(':');
            check(parts is ["reread", var ids, _] && int.TryParse(ids, out var reread) && reread is >= 5 and <= 12,
                "a database with a few changes reads only those objects again (" + outcome + ")");
            var two = await Names(marker + "_two");
            var kept = await Names(marker + "_kept");
            check(two is ["view:rl.vw_orders"] && (await Names(marker + "_one")).Count == 0 && kept is ["procedure:rl.usp_keep"] && (await Names(marker + "_keep")).Count == 0,
                "an altered view's and procedure's definitions are the new ones (" + string.Join(", ", two.Concat(kept)) + ")");
            check((await Names("Added")).Contains("table:rl.Added") && (await Names("usp_gone")).Count == 0 && (await Names(marker + "_col")).Any(name => name.StartsWith("column:rl.Orders.", StringComparison.Ordinal)),
                "a new table is found, a dropped procedure is gone, and an added column is under its table");
            // The merged read was saved in place, and the next session finds it unchanged.
            await Session();
            check(outcomes.GetValueOrDefault(database) == "unchanged" && await SearchWithColdAsync(marker + "_two") is ["view:rl.vw_orders"],
                "the read merged from a selective re-read was saved, and a session after it finds it unchanged (" + outcomes.GetValueOrDefault(database) + ")");

            // A statistic created on a table changes no date, but the table's row checksum.
            await Run("CREATE STATISTICS st_" + marker + " ON rl.Orders (note);", "create a statistic");
            await Session();
            check(outcomes.GetValueOrDefault(database) is { } stats && stats.StartsWith("reread:", StringComparison.Ordinal) && (await Names("st_" + marker)).Count == 1,
                "a statistic created on a table is read again with it (" + outcomes.GetValueOrDefault(database) + ")");

            // A listing and selective read past their deadline: the database is read whole, within its budget.
            await Run("CREATE TABLE rl.Late (id int);", "create a table");
            service.Search.SelectiveBudget = TimeSpan.Zero;
            try { await Session(); }
            finally { service.Search.SelectiveBudget = null; }
            check(outcomes.GetValueOrDefault(database) == "failed" && (await Names("Late")).Contains("table:rl.Late"),
                "a selective read past its deadline reads the database whole (" + outcomes.GetValueOrDefault(database) + ")");

            // A fingerprint that fails, or takes longer than its budget: the database is read whole, as a value.
            service.Search.ReloadFingerprint = (_, _) => "SELECT 1/0;";
            var failed = service.Search.SqlReloads.Failed;
            await Session();
            check(outcomes.GetValueOrDefault(database) == "failed" && service.Search.SqlReloads.Failed > failed && await Names(marker + "_kept") is ["procedure:rl.usp_keep"],
                "a fingerprint that fails is counted and the database read whole");
            // The whole read's own fingerprint failed too: the read was kept and saved with nothing to compare, so the next build
            // reads it whole again, now saving a fingerprint.
            check(service.Search.Store.Find(scope, IndexUnitKind.Database, database) is { Sync.Length: 0 }, "a whole read whose fingerprint failed is saved with no fingerprint");
            service.Search.ReloadFingerprint = ObjectSearchSql.Fingerprint;
            await Session();
            check(outcomes.GetValueOrDefault(database) == "unverifiable" && service.Search.Store.Find(scope, IndexUnitKind.Database, database) is { } refreshed && SqlSync.From(refreshed.Sync) is not null,
                "a file with no fingerprint is read whole, and saved with one (" + outcomes.GetValueOrDefault(database) + ")");
            service.Search.ReloadFingerprint = (render, server) => "WAITFOR DELAY '00:00:10';\n" + ObjectSearchSql.Fingerprint(render, server);
            service.Search.FingerprintBudget = TimeSpan.FromMilliseconds(300);
            watch.Restart();
            await Session();
            check(outcomes.GetValueOrDefault(database) == "failed" && watch.Elapsed < TimeSpan.FromSeconds(60) && await Names(marker + "_kept") is ["procedure:rl.usp_keep"],
                "a fingerprint past its budget is counted and the database read whole (" + watch.ElapsedMilliseconds + " ms)");
            service.Search.ReloadFingerprint = ObjectSearchSql.Fingerprint;
            service.Search.FingerprintBudget = TimeSpan.FromSeconds(15);
            await Session();

            // Saved with its definitions left out for memory: an unchanged fingerprint does not keep it so once there is room.
            service.Search.Forget(connectionId);
            await service.Search.Store.ClearAsync();
            await service.Search.Store.Idle();
            var reserve = service.Search.Limits.NamesReserveBytes;
            service.Search.Limits.NamesReserveBytes = service.Search.Budget.Limit;
            try { await Session(); }
            finally { service.Search.Limits.NamesReserveBytes = reserve; }
            check((await Names(marker + "_kept")).Count == 0 && service.Search.Store.Find(scope, IndexUnitKind.Database, database) is not null,
                "a read with no room for definitions is saved without them");
            await Session();
            check(outcomes.GetValueOrDefault(database) == "whole" && await Names(marker + "_kept") is ["procedure:rl.usp_keep"],
                "an unchanged database saved without its definitions is read whole once there is room for them (" + outcomes.GetValueOrDefault(database) + ")");
            await Session();
            check(outcomes.GetValueOrDefault(database) == "unchanged", "and is then held from its file (" + outcomes.GetValueOrDefault(database) + ")");

            // DDL that lands after a read and before the fingerprint that verifies it (as a deployment's, committed or still open, may):
            // the read is held with nothing to compare, and the next build reads the database whole.
            await Run("CREATE TABLE rl.Before (id int);", "create a table");
            var unverified = service.Search.SqlUnverified;
            service.Search.AfterRead = async name =>
            {
                if (name != database) return;
                service.Search.AfterRead = null;
                await Run("CREATE TABLE rl.Midway (id int);", "create a table between a read and its check");
            };
            try { await Session(); }
            finally { service.Search.AfterRead = null; }
            check(outcomes.GetValueOrDefault(database) is { } between && between.StartsWith("reread:", StringComparison.Ordinal) && service.Search.SqlUnverified > unverified
                && service.Search.Store.Find(scope, IndexUnitKind.Database, database) is { Sync.Length: 0 },
                "a read the database changed under before its check is saved with nothing to compare (" + outcomes.GetValueOrDefault(database) + ")");
            await Session();
            check(outcomes.GetValueOrDefault(database) == "unverifiable" && (await Names("Midway")).Contains("table:rl.Midway"),
                "and the next build reads it whole (" + outcomes.GetValueOrDefault(database) + ")");

            // A table type dropped and created again under its name (as a deployment changes one) keeps its user_type_id, but is another type.
            await Run("CREATE TYPE rl.tt_rows AS TABLE (" + marker + "_old int);", "create a table type");
            await Session();
            await Session();
            check(outcomes.GetValueOrDefault(database) == "unchanged", "a database with a table type is held from its file (" + outcomes.GetValueOrDefault(database) + ")");
            await Run("DROP TYPE rl.tt_rows; CREATE TYPE rl.tt_rows AS TABLE (" + marker + "_new nvarchar(20));", "create the table type again with another column");
            await Session();
            check(outcomes.GetValueOrDefault(database) != "unchanged" && (await Names(marker + "_new")).Count == 1 && (await Names(marker + "_old")).Count == 0,
                "a table type created again with other columns is not held as unchanged (" + outcomes.GetValueOrDefault(database) + ")");

            // Two types trading names: an exclusive-or checksum would cancel out, a sum does not.
            await Run("CREATE TYPE rl.ty_a FROM int; CREATE TYPE rl.ty_b FROM int;", "create two alias types");
            await Session();
            await Session();
            check(outcomes.GetValueOrDefault(database) == "unchanged", "a database with two alias types is held from its file (" + outcomes.GetValueOrDefault(database) + ")");
            await Run("EXEC sp_rename N'rl.ty_a', N'ty_swap', N'USERDATATYPE'; EXEC sp_rename N'rl.ty_b', N'ty_a', N'USERDATATYPE'; EXEC sp_rename N'rl.ty_swap', N'ty_b', N'USERDATATYPE';",
                "swap the two types' names");
            await Session();
            check(outcomes.GetValueOrDefault(database) != "unchanged", "two types that swap names are not held as unchanged (" + outcomes.GetValueOrDefault(database) + ")");

            // The database's budget running out during the check after a read: the read is held (unverified), not a timeout.
            await Run("CREATE TABLE rl.Slow (id int);", "create a table");
            var budget = service.Search.Limits.DatabaseBudget;
            service.Search.Limits.DatabaseBudget = TimeSpan.FromSeconds(2);
            service.Search.AfterRead = name =>
            {
                if (name == database) service.Search.ReloadFingerprint = (render, server) => "WAITFOR DELAY '00:00:04';\n" + ObjectSearchSql.Fingerprint(render, server);
                return Task.CompletedTask;
            };
            ObjectIndexResult slow;
            try { slow = await Session(); }
            finally
            {
                service.Search.AfterRead = null;
                service.Search.ReloadFingerprint = ObjectSearchSql.Fingerprint;
                service.Search.Limits.DatabaseBudget = budget;
            }
            check(outcomes.GetValueOrDefault(database) is { } late && late.StartsWith("reread:", StringComparison.Ordinal) && !slow.Status.Skipped.Any(skip => skip.Database == database)
                && (await Names("Slow")).Contains("table:rl.Slow"),
                "a read whose check runs past the database's budget is held, not reported as a timeout (" + string.Join(", ", slow.Status.Skipped.Where(skip => skip.Database == database).Select(skip => skip.Code)) + ")");

            // Dropped and created again under the same name: another database, read whole.
            SqlConnection.ClearAllPools();
            var dropped = await sql("ALTER DATABASE " + Bracket(database) + " SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE " + Bracket(database) + "; CREATE DATABASE " + Bracket(database) + ";", "master");
            check(dropped.Error is null, "the reload checks drop their database and create it again: " + dropped.Error);
            await Run("CREATE PROCEDURE dbo.usp_reborn AS SELECT N'" + marker + "_reborn' AS v;", "create a procedure in the new database");
            await Session();
            check(outcomes.GetValueOrDefault(database) == "identity" && await Names(marker + "_reborn") is ["procedure:dbo.usp_reborn"] && (await Names(marker + "_kept")).Count == 0 && !(await Names("Added")).Contains("table:rl.Added"),
                "a database dropped and created again under its name is another database: read whole, nothing of the old one kept");

            // K20: no reload above took credit from a read that was never held, or from a predecessor dropped unpinned.
            check(service.Search.Budget.CreditForced == forcedAtStart, "the reloads, re-reads and whole reads above force no credit past the limit ("
                + (service.Search.Budget.CreditForced - forcedAtStart) + " bytes)");
            // And each reload's adopted charge was spent, given back or let go exactly once: forgetting the connection leaves the
            // budget where it stood before the first session.
            service.Search.Forget(connectionId);
            await service.Search.Store.Idle();
            check(service.Search.Budget.Used == usedAtStart, "the reloads above leave nothing charged once the connection is forgotten ("
                + (service.Search.Budget.Used - usedAtStart) + " bytes)");

            // How long the fingerprint takes on each database the login can open, the largest (by objects) last.
            var timings = new List<(string Database, long Objects, double Ms)>();
            var render = ObjectSearchService.IndexRender(((IObjectSearchHost)service).Profile(connectionId));
            foreach (var name in (await sql("SELECT d.name FROM sys.databases AS d WHERE d.state = 0 AND d.database_id <> 2 AND HAS_DBACCESS(d.name) = 1;", "master")).Sets[0].Select(row => row[0]!))
            {
                var count = await sql("SELECT COUNT_BIG(*) FROM sys.objects;", name);
                var timed = Stopwatch.StartNew();
                var run = await sql(ObjectSearchSql.Prologue + ObjectSearchSql.Fingerprint(render, serverScope: true), name);
                timed.Stop();
                if (run.Error is null && long.TryParse(count.Scalar, out var objects)) timings.Add((name.StartsWith("VariaScratch", StringComparison.Ordinal) ? "scratch" : name, objects, timed.Elapsed.TotalMilliseconds));
            }
            var largest = timings.OrderBy(timing => timing.Objects).LastOrDefault();
            Console.WriteLine("Fingerprint times: " + string.Join(", ", timings.OrderByDescending(timing => timing.Objects).Take(5).Select(timing => timing.Database + " " + timing.Objects + " objects " + timing.Ms.ToString("0", System.Globalization.CultureInfo.InvariantCulture) + " ms")));
            check(timings.Count > 0 && largest.Ms < 30_000, "the fingerprint runs on every database the login can open (largest: " + largest.Objects + " objects, " + largest.Ms.ToString("0", System.Globalization.CultureInfo.InvariantCulture) + " ms)");
        }
        finally
        {
            service.Search.ReloadOutcome = null;
            service.Search.ReloadFingerprint = ObjectSearchSql.Fingerprint;
            service.Search.FingerprintBudget = TimeSpan.FromSeconds(15);
            service.Search.SelectiveBudget = null;
            service.Search.AfterRead = null;
            service.Search.Limits.DatabaseBudget = TimeSpan.FromSeconds(120);
            service.Search.Store.Configure(new("disabled", storeFolder, IndexStoreLimits.DefaultDiskMiB));
            await service.Search.Store.Idle();
            try { Directory.Delete(storeRoot, recursive: true); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
            SqlConnection.ClearAllPools();
            await sql("IF DB_ID(N'" + database.Replace("'", "''") + "') IS NOT NULL BEGIN ALTER DATABASE " + Bracket(database) + " SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE " + Bracket(database) + "; END", "master");
        }
    }
}
