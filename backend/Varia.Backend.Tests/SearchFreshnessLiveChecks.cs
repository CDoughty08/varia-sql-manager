using System.Security.Cryptography;
using Microsoft.Data.SqlClient;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>Live SQL Server freshness checks (scratch only; docs/object-search.md, Freshness): DDL run through a query tab marks its
/// database stale and a script that only reads marks nothing; the next check verifies it by its fingerprint and reads again only
/// what changed, so the next search finds the new object; a check of an unchanged database keeps its read; a fingerprint that fails
/// keeps the held read and its mark.</summary>
internal static class SearchFreshnessLiveChecks
{
    public static async Task RunAsync(Action<bool, string> check, SqlService service, string connectionId, Func<string, string, Task<SqlRun>> sql, string scratch, Func<string, ConnectOptions> live)
    {
        var database = scratch + "_fr";
        string Bracket(string name) => "[" + name.Replace("]", "]]") + "]";
        var marker = "varia_fresh_" + Guid.NewGuid().ToString("N")[..8];
        async Task Run(string text, string name)
        {
            var run = await sql(text, database);
            check(run.Error is null, "the freshness checks " + name + ": " + run.Error);
        }
        var made = await sql("CREATE DATABASE " + Bracket(database) + ";", "master");
        check(made.Error is null, "the freshness checks create their database: " + made.Error);
        var storeRoot = Directory.CreateTempSubdirectory("varia-index-fresh-live-").FullName;
        var outcomes = new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.Ordinal);
        try
        {
            await Run("CREATE TABLE dbo." + marker + "_first (id int PRIMARY KEY); CREATE TABLE dbo.Other (id int);", "create tables");
            // A saving store: its reads keep the fingerprint a check verifies them by.
            service.Search.Store.Configure(new("encrypted", Path.Combine(storeRoot, IndexStoreLimits.FolderName), IndexStoreLimits.DefaultDiskMiB, Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))));
            await service.Search.Store.Idle();
            service.Search.CheckOutcome = (name, outcome) => { if (name == database) outcomes[name] = outcome; };
            service.Search.Forget(connectionId);
            var built = await service.Search.IndexAsync(new(connectionId, Guid.NewGuid().ToString()), CancellationToken.None);
            check(built.Status is { State: "ready", Stale: null, ReadAt.Length: 20, CheckedAt.Length: 20 }, "a full build says when it read and checked the index, and that nothing may have changed");
            List<string> Names(string text) =>
                [.. service.Search.Search(new(connectionId, Guid.NewGuid().ToString(), text, false, false, false, "names", Database: database), CancellationToken.None).Hits.Select(hit => hit.Object.Kind + ":" + hit.Label)];
            async Task<ObjectIndexStatus> Check(string? only = null)
            {
                outcomes.Clear();
                return (await service.Search.IndexAsync(new(connectionId, Guid.NewGuid().ToString(), Stale: true, Database: only), CancellationToken.None)).Status;
            }

            var rows = await sql("SELECT COUNT(*) FROM dbo.Other; UPDATE dbo.Other SET id = id;", database);
            check(rows.Error is null && rows.IndexStale is null && !service.Search.SqlStaleOf(connectionId).Contains(database), "a query tab's script that only reads and writes rows marks nothing");

            var mark = service.Search.IndexStatus(new(connectionId)).Status.StaleMark ?? 0;
            var ddlRun = await sql("CREATE TABLE dbo." + marker + "_added (id int); EXEC sp_rename N'dbo.Other', N'" + marker + "_renamed';", database);
            check(ddlRun.Error is null && ddlRun.IndexStale > mark, "a query tab's DDL result names its new stale mark, so the window asks the check at once (" + ddlRun.IndexStale + " after " + mark + ")");
            var marked = service.Search.Search(new(connectionId, Guid.NewGuid().ToString(), marker, In: "names", Database: database), CancellationToken.None);
            check(service.Search.SqlStaleOf(connectionId).Contains(database) && marked.Index.StaleMark > mark && marked.Index.Stale >= 1 && marked.Hits.Count == 1,
                "DDL from a query tab marks its database stale, and a search says so while it answers from what is held");

            var status = await Check();
            check(outcomes.GetValueOrDefault(database) == "reread" && !service.Search.SqlStaleOf(connectionId).Contains(database) && status is { Stale: null, Checking: null, State: "ready" },
                "the next check verifies the database by its fingerprint and reads again only what changed (" + outcomes.GetValueOrDefault(database) + ")");
            check(Names(marker + "_added").Contains("table:dbo." + marker + "_added") && Names(marker + "_renamed").Contains("table:dbo." + marker + "_renamed")
                && Names("Other").All(hit => hit != "table:dbo.Other"), "the next search finds the new and renamed tables, and not the old name");

            await Check(database);
            check(outcomes.GetValueOrDefault(database) == "kept", "Refresh's check of an unchanged database keeps its read (" + outcomes.GetValueOrDefault(database) + ")");

            // A selective re-read carries its check's number, taken before its fingerprint and listing: a drop recorded after the
            // listing (another connection of the principal saw the database go, D17) is newer, so the re-read's save never
            // brings the database back to the saved index.
            var scope = service.Search.Held(connectionId).Sink?.Scope;
            check(scope is not null && service.Search.Store.Find(scope, IndexUnitKind.Database, database) is not null, "the freshness checks' database is saved before the drop");
            await Run("CREATE TABLE dbo." + marker + "_raced (id int);", "create a table");
            service.Search.AfterListing = name =>
            {
                if (name == database) service.Search.Store.Drop(scope!, IndexUnitKind.Database, database, null);
                return Task.CompletedTask;
            };
            try { await Check(); }
            finally { service.Search.AfterListing = null; }
            await service.Search.Store.Idle();
            check(outcomes.GetValueOrDefault(database) == "reread" && Names(marker + "_raced").Count == 1 && service.Search.Store.Find(scope!, IndexUnitKind.Database, database) is null,
                "a check's selective re-read never saves over a drop recorded after its listing: it carries the number it took before its fingerprint ("
                + outcomes.GetValueOrDefault(database) + ")");

            service.Search.ReloadFingerprint = (_, _) => "SELECT 1/0;";
            try
            {
                await Run("CREATE TABLE dbo." + marker + "_late (id int);", "create a table");
                await Check();
                check(outcomes.GetValueOrDefault(database) == "failed" && service.Search.SqlStaleOf(connectionId).Contains(database) && Names(marker + "_first").Count == 1,
                    "a fingerprint that fails keeps the held read searchable and its mark (" + outcomes.GetValueOrDefault(database) + ")");
            }
            finally { service.Search.ReloadFingerprint = ObjectSearchSql.Fingerprint; }
            await Check();
            check(outcomes.GetValueOrDefault(database) == "reread" && Names(marker + "_late").Count == 1, "the check after it reads the change (" + outcomes.GetValueOrDefault(database) + ")");

            // K20: a listing that drops a rebuild's predecessor the moment it is pinned (the database's read, at a check, at the
            // re-read it asks and at a full build's read) leaves its share held back for the rebuild: nothing is forced past the
            // limit, every pin is given back, and the read that follows holds the change.
            var index = service.Search.Held(connectionId);
            var pinnedReads = new List<DatabaseIndex>();
            // The server's own objects and Agent's are pinned the same way by a full build's reads of them.
            var (server, agent) = (index.Server, index.Agent);
            var others = new List<DatabaseIndex>();
            index.Pinned = read =>
            {
                if (read is not null && (ReferenceEquals(read, server) || ReferenceEquals(read, agent))) others.Add(read);
                if (read is null || read.Key != database || ReferenceEquals(read, agent)) return;
                pinnedReads.Add(read);
                index.KeepWhere(other => !ReferenceEquals(other, read), gone: false);
            };
            var forcedBefore = service.Search.Budget.CreditForced;
            try
            {
                await Run("CREATE TABLE dbo." + marker + "_pinned (id int);", "create a table");
                await Check();
                await service.Search.IndexAsync(new(connectionId, Guid.NewGuid().ToString()), CancellationToken.None);
            }
            finally { index.Pinned = null; }
            check(pinnedReads.Count >= 2 && pinnedReads.All(read => read.Pins == 0) && service.Search.Budget.CreditForced == forcedBefore && Names(marker + "_pinned").Count == 1,
                "a check and a full build whose database read a listing dropped as it was pinned force nothing, give every pin back, and hold the change ("
                + pinnedReads.Count + " pinned, " + (service.Search.Budget.CreditForced - forcedBefore) + " bytes forced)");
            check(server is not null && others.Any(read => ReferenceEquals(read, server)) && (agent is null || others.Any(read => ReferenceEquals(read, agent))) && others.All(read => read.Pins == 0),
                "a full build pins the server's own objects and Agent's it reads again, and gives each pin back (agent " + (agent is null ? "not held" : "held") + ")");

            // DDL still open in another session: the check's fingerprint waits on it, gives up within its budget, and keeps the read and
            // the mark (as a deployment's open transaction would).
            await using (var open = new SqlConnection(new SqlConnectionStringBuilder(ConnectionSettings.Build(live(database)).ConnectionString) { Pooling = false }.ConnectionString))
            {
                await open.OpenAsync();
                await using var transaction = (SqlTransaction)await open.BeginTransactionAsync();
                await using (var ddl = open.CreateCommand())
                {
                    ddl.Transaction = transaction;
                    ddl.CommandText = "CREATE TABLE dbo." + marker + "_open (id int);";
                    await ddl.ExecuteNonQueryAsync();
                }
                service.Search.MarkSqlStale(connectionId, database);
                service.Search.FingerprintBudget = TimeSpan.FromSeconds(2);
                var waited = System.Diagnostics.Stopwatch.StartNew();
                try { await Check(); }
                finally { service.Search.FingerprintBudget = TimeSpan.FromSeconds(15); }
                check(outcomes.GetValueOrDefault(database) == "failed" && waited.Elapsed >= TimeSpan.FromSeconds(1.5) && service.Search.SqlStaleOf(connectionId).Contains(database),
                    "a check under DDL still open waits on it, gives up within the fingerprint's budget, and keeps the mark (" + outcomes.GetValueOrDefault(database) + ", " + waited.ElapsedMilliseconds + " ms)");
                await transaction.RollbackAsync();
            }
            await Check();
            check(outcomes.GetValueOrDefault(database) == "kept" && !service.Search.SqlStaleOf(connectionId).Contains(database), "once it rolls back, the next check keeps the read (" + outcomes.GetValueOrDefault(database) + ")");

            // A database created from a query tab: its mark is master's, and the check lists the new database and reads it whole.
            var created = database + "_new";
            var made2 = await sql("CREATE DATABASE " + Bracket(created) + ";", "master");
            check(made2.Error is null && service.Search.SqlStaleOf(connectionId).Contains(ObjectSearchService.ServerScope),
                "the freshness checks create a second database, which marks the server's own objects so the check lists again: " + made2.Error);
            try
            {
                await sql("CREATE TABLE dbo." + marker + "_elsewhere (id int);", created);
                var watch = System.Diagnostics.Stopwatch.StartNew();
                var answered = await service.Search.IndexAsync(new(connectionId, Guid.NewGuid().ToString(), Stale: true), CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(90));
                check(answered.Status is { Checking: null, State: "ready" } && service.Search.Search(new(connectionId, Guid.NewGuid().ToString(), marker + "_elsewhere", In: "names", Database: created), CancellationToken.None).Hits.Count == 1,
                    "a check after a database is created reads the new one whole and answers (" + watch.ElapsedMilliseconds + " ms, " + answered.Status.State + ")");

                // DDL in another database from this tab: by a three-part name, and after an intermediate USE spelled in another case.
                int Found(string text) => service.Search.Search(new(connectionId, Guid.NewGuid().ToString(), text, In: "names", Database: created), CancellationToken.None).Hits.Count;
                var cross = await sql("CREATE TABLE " + Bracket(created) + ".dbo." + marker + "_cross (id int);", database);
                check(cross.Error is null && service.Search.SqlStaleOf(connectionId).Contains(created), "DDL that names another database by three parts marks it: " + cross.Error);
                await Check();
                check(Found(marker + "_cross") == 1 && !service.Search.SqlStaleOf(connectionId).Contains(database), "the next check reads the other database's new table, and spends the start database's mark");
                // Spelled in another case only where the server's names compare without case (its collation), as most do.
                var collation = await sql("SELECT CONVERT(nvarchar(128), SERVERPROPERTY('Collation'));", "master");
                check(collation.Error is null && collation.Sets is [[[string, ..], ..], ..], "the freshness checks read the server's collation: " + collation.Error);
                var insensitive = collation.Sets is [[[string name, ..], ..], ..] && name.Contains("_CI", StringComparison.OrdinalIgnoreCase);
                var spelled = insensitive ? created.ToUpperInvariant() : created;
                check(!insensitive || spelled != created, "the scratch name has letters a case change alters");
                var used = await sql("USE " + Bracket(spelled) + "; CREATE TABLE dbo." + marker + "_used (id int); USE " + Bracket(database) + ";", database);
                var stale = service.Search.SqlStaleOf(connectionId);
                check(used.Error is null && stale.Contains(created) && !stale.Contains(database),
                    "DDL after an intermediate USE marks that database by its listed name, matched without case, and not the one the script began and ended in: " + used.Error);
                await Check();
                check(Found(marker + "_used") == 1, "the next check reads the table created after the USE");
                await Check(insensitive ? database.ToUpperInvariant() : database);
                check(outcomes.GetValueOrDefault(database) == "kept", "Refresh of a database spelled in another case checks the listed database (" + outcomes.GetValueOrDefault(database) + ")");

                // A RESTORE whose database is a variable (not run here): which database it changed is not in the text, so all are marked.
                var restore = await sql("DECLARE @d sysname = N'" + created.Replace("'", "''") + "'; IF 1 = 0 RESTORE DATABASE @d FROM DISK = N'nul';", database);
                var everywhere = service.Search.SqlStaleOf(connectionId);
                check(restore.Error is null && everywhere.Contains(database) && everywhere.Contains(created) && everywhere.Contains(ObjectSearchService.ServerScope),
                    "RESTORE DATABASE @name from a query tab marks every database and the server's own objects: " + restore.Error);
                await Check();
            }
            finally
            {
                SqlConnection.ClearAllPools();
                await sql("IF DB_ID(N'" + created.Replace("'", "''") + "') IS NOT NULL BEGIN ALTER DATABASE " + Bracket(created) + " SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE " + Bracket(created) + "; END", "master");
            }

            // K17's capture hook (VARIA_TEST_FINGERPRINT_FAILS, which the explorer smoke's live slice sets): a build whose every fingerprint fails
            // holds each database it reads as not verified, and the status counts them all; with the fingerprint back, the next
            // build verifies them again.
            service.Search.ReloadFingerprint = ObjectSearchService.TestFingerprint(hooks: true, "1") ?? ObjectSearchSql.Fingerprint;
            var failing = await service.Search.IndexAsync(new(connectionId, Guid.NewGuid().ToString()), CancellationToken.None);
            check(ObjectSearchService.TestFingerprint(hooks: true, "1") is not null && failing.Status is { State: "ready", Unverified: { } unverified, Indexed: > 0 } && unverified == failing.Status.Indexed
                && service.Search.IndexOf(connectionId)?.Get(database) is { Sync.IsEmpty: true },
                "the capture hook's failing fingerprint leaves every database a build reads not verified (" + failing.Status.Unverified + " of " + failing.Status.Indexed + ")");
            service.Search.ReloadFingerprint = ObjectSearchSql.Fingerprint;
            // Only this suite's database is asked of: DDL other sessions run elsewhere on the server meanwhile leaves theirs unverified.
            await service.Search.IndexAsync(new(connectionId, Guid.NewGuid().ToString()), CancellationToken.None);
            check(service.Search.IndexOf(connectionId)?.Get(database) is { Sync.IsEmpty: false }, "with the fingerprint back, the next build verifies the database again");

            // be-search-index-1 (live): AUTO_CLOSE and SINGLE_USER are excluded from bulk listing and reported as skipped,
            // RESTRICTED_USER stays indexed, and manual single-database Refresh still indexes an AUTO_CLOSE database.
            var optDb = database + "_opt";
            var madeOpt = await sql("CREATE DATABASE " + Bracket(optDb) + ";", "master");
            check(madeOpt.Error is null, "the freshness checks create a database for AUTO_CLOSE / SINGLE_USER / RESTRICTED_USER checks: " + madeOpt.Error);
            try
            {
                await sql("CREATE TABLE dbo." + marker + "_opt (id int);", optDb);
                var setRestricted = await sql("ALTER DATABASE " + Bracket(optDb) + " SET RESTRICTED_USER WITH ROLLBACK IMMEDIATE;", "master");
                check(setRestricted.Error is null, "sets database to RESTRICTED_USER: " + setRestricted.Error);
                var restrictedBuild = await service.Search.IndexAsync(new(connectionId, Guid.NewGuid().ToString()), CancellationToken.None);
                check(service.Search.IndexOf(connectionId)?.Get(optDb) is not null
                    && !restrictedBuild.Status.Skipped.Any(s => s.Database == optDb),
                    "bulk build still indexes a RESTRICTED_USER database accessible to the DBA");

                var setAutoClose = await sql("ALTER DATABASE " + Bracket(optDb) + " SET MULTI_USER WITH ROLLBACK IMMEDIATE; ALTER DATABASE " + Bracket(optDb) + " SET AUTO_CLOSE ON;", "master");
                check(setAutoClose.Error is null, "enables AUTO_CLOSE on scratch database: " + setAutoClose.Error);
                var autoCloseBuild = await service.Search.IndexAsync(new(connectionId, Guid.NewGuid().ToString()), CancellationToken.None);
                check(service.Search.IndexOf(connectionId)?.Get(optDb) is null
                    && autoCloseBuild.Status.Skipped.Any(s => s.Database == optDb && s.Code == ObjectSearchService.AutoCloseSkipCode),
                    "bulk build excludes AUTO_CLOSE database and reports it skipped as AUTO_CLOSE");

                var manualRefresh = await service.Search.IndexAsync(new(connectionId, Guid.NewGuid().ToString(), Stale: true, Database: optDb), CancellationToken.None);
                var refreshHeld = service.Search.IndexOf(connectionId)?.Get(optDb) is not null;
                var refreshSkip = manualRefresh.Status.Skipped.FirstOrDefault(s => s.Database == optDb);
                var refreshHits = service.Search.Search(new(connectionId, Guid.NewGuid().ToString(), marker + "_opt", In: "names", Database: optDb), CancellationToken.None).Hits.Count;
                check(refreshHeld && refreshSkip is null && refreshHits == 1,
                    "manual per-database Refresh still indexes an AUTO_CLOSE database and clears its skip (held=" + refreshHeld + ", hits=" + refreshHits
                    + ", state=" + manualRefresh.Status.State + ", skip=" + refreshSkip?.Code + " " + refreshSkip?.Message + ")");

                // Any session's use of a closed AUTO_CLOSE database (Object Explorer's own listing, say) opens it, and it is RECOVERING
                // meanwhile: a listing taken then still names it, or a refresh would drop it as gone, with no skip to say so. Only
                // listings that began and ended while it was RECOVERING count.
                var unpooled = new SqlConnectionStringBuilder(ConnectionSettings.Build(live("master")).ConnectionString) { Pooling = false }.ConnectionString;
                var (recovering, listedThen) = (0, 0);
                using (var stop = new CancellationTokenSource())
                {
                    var waking = Task.Run(async () =>
                    {
                        await using var waker = new SqlConnection(unpooled);
                        await waker.OpenAsync();
                        await using var wake = waker.CreateCommand();
                        wake.CommandText = "SELECT HAS_DBACCESS(@db); WAITFOR DELAY '00:00:00.020';";
                        wake.Parameters.AddWithValue("@db", optDb);
                        while (!stop.IsCancellationRequested) await wake.ExecuteNonQueryAsync();
                    });
                    try
                    {
                        await using var lister = new SqlConnection(unpooled);
                        await lister.OpenAsync();
                        await using var list = lister.CreateCommand();
                        const string state = "SELECT d.state FROM sys.databases AS d WHERE d.name = @db;\n";
                        list.CommandText = ObjectSearchSql.Prologue + state + ObjectSearchSql.ExcludedDatabases + "\n" + state;
                        list.Parameters.AddWithValue("@db", optDb);
                        var watch = System.Diagnostics.Stopwatch.StartNew();
                        while (recovering < 5 && !waking.IsCompleted && watch.Elapsed < TimeSpan.FromSeconds(60))
                        {
                            await using var listing = await list.ExecuteReaderAsync();
                            var before = await listing.ReadAsync() ? listing.GetByte(0) : -1;
                            await listing.NextResultAsync();
                            var named = false;
                            while (await listing.ReadAsync()) named |= listing.GetString(0) == optDb;
                            await listing.NextResultAsync();
                            var after = await listing.ReadAsync() ? listing.GetByte(0) : -1;
                            if (before != 2 || after != 2) continue;
                            recovering++;
                            if (named) listedThen++;
                        }
                    }
                    finally
                    {
                        stop.Cancel();
                        await waking;
                    }
                }
                check(recovering == 5 && listedThen == recovering,
                    "an AUTO_CLOSE database another session's use is opening is still listed, so a refresh never drops it as gone (" + listedThen + " of " + recovering + " listings)");

                var setSingleUser = await sql("ALTER DATABASE " + Bracket(optDb) + " SET AUTO_CLOSE OFF; ALTER DATABASE " + Bracket(optDb) + " SET SINGLE_USER WITH ROLLBACK IMMEDIATE;", "master");
                check(setSingleUser.Error is null, "sets scratch database to SINGLE_USER: " + setSingleUser.Error);
                var singleUserBuild = await service.Search.IndexAsync(new(connectionId, Guid.NewGuid().ToString()), CancellationToken.None);
                check(service.Search.IndexOf(connectionId)?.Get(optDb) is null
                    && singleUserBuild.Status.Skipped.Any(s => s.Database == optDb && s.Code == ObjectSearchService.SingleUserSkipCode),
                    "bulk build excludes SINGLE_USER database and reports it skipped as SINGLE_USER");
            }
            finally
            {
                SqlConnection.ClearAllPools();
                await sql("IF DB_ID(N'" + optDb.Replace("'", "''") + "') IS NOT NULL BEGIN ALTER DATABASE " + Bracket(optDb) + " SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE " + Bracket(optDb) + "; END", "master");
            }
        }
        finally
        {
            service.Search.CheckOutcome = null;
            service.Search.ReloadFingerprint = ObjectSearchSql.Fingerprint;
            service.Search.Forget(connectionId);
            service.Search.Store.Configure(new("disabled", Path.Combine(storeRoot, IndexStoreLimits.FolderName), IndexStoreLimits.DefaultDiskMiB));
            await service.Search.Store.Idle();
            try { Directory.Delete(storeRoot, recursive: true); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
            SqlConnection.ClearAllPools();
            await sql("IF DB_ID(N'" + database.Replace("'", "''") + "') IS NOT NULL BEGIN ALTER DATABASE " + Bracket(database) + " SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE " + Bracket(database) + "; END", "master");
        }
    }
}
