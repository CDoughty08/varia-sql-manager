using System.Diagnostics;
using Microsoft.Data.Sqlite;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// The saved index's SQLite engine (T-1a; docs/object-search.md, Saved index) on temporary folders: the native library, the
/// constant SQL and its lint with <c>EXPLAIN QUERY PLAN</c> on the partial index, the schema, every connection's pragmas, file
/// numbering and link checks, the store lock and its retry over a restart, the writer queue and <c>BEGIN IMMEDIATE</c>, the
/// counter's reserved ranges, reader pools and slices, checkpoints, damage at open, and the shutdown order. Waits are on
/// conditions, never fixed sleeps.
/// </summary>
internal static class IndexDbChecks
{
    public static async Task RunAsync(Action<bool, string> check)
    {
        Native(check);
        Lint(check);
        await Schema(check);
        await Pragmas(check);
        Numbering(check);
        await Locks(check);
        await Writer(check);
        await Counter(check);
        await Readers(check);
        await Checkpoints(check);
        await Damage(check);
        await Replacing(check);
        await Shutdown(check);
        await ServiceShutdown(check);
        LegacyCleanup(check);
    }

    // ---- Helpers ----

    private sealed class Folder : IDisposable
    {
        public Folder()
        {
            Root = Directory.CreateTempSubdirectory("varia-index-db-").FullName;
            Path = System.IO.Path.Combine(Root, IndexStoreLimits.FolderName);
            Directory.CreateDirectory(Path);
        }

        public string Root { get; }
        public string Path { get; }
        public string File(string name) => System.IO.Path.Combine(Path, name);
        public string[] Files => [.. Directory.GetFiles(Path).Select(System.IO.Path.GetFileName).OfType<string>().Order(StringComparer.Ordinal)];

        public void Dispose()
        {
            SqliteConnection.ClearAllPools();
            try { Directory.Delete(Root, recursive: true); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        }
    }

    private static (IndexDbLock Lock, IndexDbOpenResult Result) OpenIn(Folder folder, IndexCounter? counter = null, IndexDbOptions? options = null, Func<string, string>? wal = null)
    {
        var storeLock = new IndexDbLock(folder.Path);
        if (!storeLock.TryAcquire()) throw new InvalidOperationException("lock");
        var result = IndexDb.Open(folder.Path, storeLock, counter ?? new IndexCounter(), options ?? new IndexDbOptions(), wal);
        if (result.Db is null) storeLock.Release();
        return (storeLock, result);
    }

    /// <summary>A cleanup's shutdown limit: past the 1 s default a busy runner's close keeps the lock, and the next open in the
    /// folder fails. Checks of the limit itself pass their own.</summary>
    private static readonly TimeSpan Settle = TimeSpan.FromSeconds(30);

    private static IndexDb Must(IndexDbOpenResult result) => result.Db ?? throw new InvalidOperationException("open: " + result.Problem);

    private static bool Until(Func<bool> condition, int milliseconds = 10_000) => SpinWait.SpinUntil(condition, milliseconds);

    private static Task<long> ScalarAsync(IndexDb db, string text) => db.WriteAsync(IndexDbWork.Swap, writer =>
    {
        using var command = writer.Command(text);
        return Convert.ToInt64(command.ExecuteScalar() ?? 0L, System.Globalization.CultureInfo.InvariantCulture);
    });

    private static long Scalar(SqliteConnection connection, string text)
    {
        using var command = connection.CreateCommand();
        command.CommandText = text;
        return Convert.ToInt64(command.ExecuteScalar() ?? 0L, System.Globalization.CultureInfo.InvariantCulture);
    }

    private static string Text(SqliteConnection connection, string text)
    {
        using var command = connection.CreateCommand();
        command.CommandText = text;
        return Convert.ToString(command.ExecuteScalar(), System.Globalization.CultureInfo.InvariantCulture) ?? "";
    }

    private static readonly byte[] Scope = [.. Enumerable.Range(0, 32).Select(at => (byte)at)];

    // A units row, written as a check (the store's own writes are T-1b's).
    private static void InsertUnit(SqliteConnection connection, byte id, long? generation, long namesBytes, long listing = 0)
    {
        using var command = connection.CreateCommand();
        command.CommandText = "INSERT INTO units (id, scope_hmac, generation, names_bytes, saved_at, listing_seq) VALUES (@id, @scope, @generation, @names, 0, @listing)";
        command.Parameters.AddWithValue("@id", Enumerable.Repeat(id, 32).ToArray());
        command.Parameters.AddWithValue("@scope", Scope);
        command.Parameters.AddWithValue("@generation", (object?)generation ?? DBNull.Value);
        command.Parameters.AddWithValue("@names", namesBytes);
        command.Parameters.AddWithValue("@listing", listing);
        command.ExecuteNonQuery();
    }

    private static Task InsertUnitAsync(IndexDb db, byte id, long? generation, long namesBytes, long listing = 0) =>
        db.WriteAsync(IndexDbWork.Swap, writer => writer.Transaction(() => { InsertUnit(writer.Connection, id, generation, namesBytes, listing); return true; }));

    // ---- The native library ----

    private static void Native(Action<bool, string> check)
    {
        var version = IndexDbNative.Version;
        check(IndexDbNative.Ready && version is not null && System.Text.RegularExpressions.Regex.IsMatch(version, @"^3\.\d+\.\d+"), "SQLite's native e_sqlite3 loads once and answers sqlite3_libversion() (" + version + ")");
        // SQLitePCLRaw exposes no sqlite3_wal_hook (and nor does Microsoft.Data.Sqlite), which is why the writer counts its own
        // pages and queues checkpoints: if a later version adds it, this says so.
        check(!typeof(SQLitePCL.raw).GetMethods().Any(method => method.Name.Contains("wal_hook", StringComparison.Ordinal))
            && typeof(SQLitePCL.raw).GetMethods().Any(method => method.Name == "sqlite3_interrupt"),
            "SQLitePCLRaw has sqlite3_interrupt and no sqlite3_wal_hook, so checkpoints are writer-queue items of their own");
    }

    // ---- Constant SQL ----

    private static void Lint(Action<bool, string> check)
    {
        var problems = IndexDbSql.Lint();
        check(problems.Count == 0 && IndexDbSql.All().Count >= 30, "IndexDbSql's statements pass its lint: " + string.Join("; ", problems));
        string Of(string text, string? partial = null) => string.Join("; ", IndexDbSql.Lint([("Bad", text)], partial is null ? [] : [partial], IndexDbSql.Schema));
        check(Of("SELECT id FROM units WHERE id = ?").Contains("positional", StringComparison.Ordinal)
            && Of("SELECT id FROM units WHERE scope_hmac = 'x'").Contains("literal", StringComparison.Ordinal)
            && Of("SELECT id FROM units WHERE id = $id").Contains("other than @name", StringComparison.Ordinal)
            && Of("SELECT id FROM units WHERE id = :id").Contains("other than @name", StringComparison.Ordinal)
            && Of("ATTACH DATABASE @file AS other").Contains("ATTACH", StringComparison.Ordinal)
            && Of("SELECT load_extension(@path)").Contains("load_extension", StringComparison.Ordinal)
            && Of("SELECT 1; SELECT 2").Contains("more than one statement", StringComparison.Ordinal)
            && Of("SELECT 1 -- note").Contains("comment", StringComparison.Ordinal)
            && Of("SELECT SUM(names_bytes) FROM units WHERE scope_hmac = @scope", "SELECT SUM(names_bytes) FROM units WHERE scope_hmac = @scope").Contains("does not repeat", StringComparison.Ordinal)
            && Of("SELECT 1", "SELECT 2").Contains("not a constant", StringComparison.Ordinal)
            && string.Join("; ", IndexDbSql.Lint([("Ok", "SELECT 1")], [], IndexDbSql.Schema.Replace("WHERE generation IS NOT NULL", "", StringComparison.Ordinal))).Contains("scope index", StringComparison.Ordinal)
            && string.Join("; ", IndexDbSql.Lint([("Ok", "SELECT 1")], [], IndexDbSql.Schema + "CREATE TABLE IF NOT EXISTS t (u BLOB REFERENCES units (id));")).Contains("foreign key", StringComparison.Ordinal),
            "the lint refuses positional and $/: parameters, literals, ATTACH, extensions, several statements, comments, and a partial-index query that does not repeat its condition");
    }

    // ---- Schema ----

    private static async Task Schema(Action<bool, string> check)
    {
        using var folder = new Folder();
        var (_, result) = OpenIn(folder);
        var db = Must(result);
        try
        {
            var tables = await db.WriteAsync(IndexDbWork.Swap, writer =>
            {
                using var command = writer.Command("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY rowid");
                using var rows = command.ExecuteReader();
                var names = new List<string>();
                while (rows.Read()) names.Add(rows.GetString(0));
                return names;
            });
            check(tables.SequenceEqual(IndexDbSql.Tables), "a new store has exactly the plan's tables, in order: " + string.Join(", ", tables));
            var keys = await db.WriteAsync(IndexDbWork.Swap, writer => IndexDbSql.Tables.Sum(table => Scalar(writer.Connection, "SELECT COUNT(*) FROM pragma_foreign_key_list('" + table + "')")));
            var scopeIndex = await db.WriteAsync(IndexDbWork.Swap, writer => Text(writer.Connection, "SELECT sql FROM sqlite_schema WHERE name = 'units_scope'"));
            var partial = await db.WriteAsync(IndexDbWork.Swap, writer => Scalar(writer.Connection, "SELECT partial FROM pragma_index_list('units') WHERE name = 'units_scope'"));
            var meta = await db.WriteAsync(IndexDbWork.Swap, writer => Scalar(writer.Connection, "SELECT COUNT(*) FROM meta WHERE id = 1 AND schema_version = 1 AND length(store_id) = 16"));
            var parts = await db.WriteAsync(IndexDbWork.Swap, writer => Scalar(writer.Connection, "SELECT COUNT(*) FROM pragma_table_list WHERE name = 'parts' AND wr = 0")
                + Scalar(writer.Connection, "SELECT COUNT(*) FROM pragma_table_list WHERE name = 'unit_use' AND wr = 1"));
            check(keys == 0 && partial == 1 && scopeIndex.Contains("WHERE generation IS NOT NULL", StringComparison.Ordinal) && meta == 1 && parts == 2 && db.StoreId.Length == 16,
                "no table carries a foreign key, units_scope is partial on generation IS NOT NULL, meta has its one row with a random store id, parts is a rowid table and unit_use WITHOUT ROWID");

            // EXPLAIN QUERY PLAN on every query meant for the partial index: it reads the covering index alone.
            await InsertUnitAsync(db, 1, generation: 7, namesBytes: 300);
            await InsertUnitAsync(db, 2, generation: null, namesBytes: 900);
            await InsertUnitAsync(db, 3, generation: 9, namesBytes: 5_000);
            var plans = new List<string>();
            foreach (var query in IndexDbSql.PartialIndexQueries)
                plans.Add(await db.ReadAsync(IndexDbPool.Interactive, slice => Plan(slice.Command("EXPLAIN QUERY PLAN " + query))));
            // The size query reads the index alone; startup's batches search it in its own order and read each row for its header.
            check(plans.Count == 3 && plans[0].Contains("USING COVERING INDEX units_scope", StringComparison.Ordinal)
                && plans.Skip(1).All(plan => plan.StartsWith("SEARCH u USING INDEX units_scope (scope_hmac=? AND (names_bytes,generation)>(?,?))", StringComparison.Ordinal) && !plan.Contains("TEMP B-TREE", StringComparison.Ordinal)),
                "each partial-index query's plan searches units_scope (the size query reads only it, the batches need no sort): " + string.Join(" | ", plans));
            var scopeChildPlan = await db.ReadAsync(IndexDbPool.Interactive, slice => Plan(slice.Command("EXPLAIN QUERY PLAN " + IndexDbSql.SelectScopeChildNames)));
            check(scopeChildPlan.Contains("USING INDEX unit_child_names_scope", StringComparison.Ordinal) && !scopeChildPlan.Contains("TEMP B-TREE", StringComparison.Ordinal),
                "SelectScopeChildNames walks unit_child_names_scope in index order without a temp B-tree: " + scopeChildPlan);
            // The check would catch a query that passes the condition as a parameter: SQLite then can't use the partial index.
            var parameterized = await db.ReadAsync(IndexDbPool.Interactive, slice =>
            {
                var command = slice.Command("EXPLAIN QUERY PLAN SELECT COALESCE(SUM(MAX(0, MIN(names_bytes, @bound))), 0) FROM units WHERE scope_hmac = @scope AND (generation IS NOT NULL) = @yes");
                command.Parameters.AddWithValue("@yes", 1);
                return Plan(command);
            });
            check(!parameterized.Contains("units_scope", StringComparison.Ordinal), "a query whose condition is a parameter does not use the partial index, so the plan check would catch it: " + parameterized);
            var sum = await db.ReadAsync(IndexDbPool.Interactive, slice =>
            {
                using var command = slice.Command(IndexDbSql.ScopeNamesBytes);
                command.Parameters.AddWithValue("@scope", Scope);
                command.Parameters.AddWithValue("@bound", 1_000L);
                command.Parameters.AddWithValue("@integer", IndexDbSql.IntegerType);
                return Convert.ToInt64(command.ExecuteScalar(), System.Globalization.CultureInfo.InvariantCulture);
            });
            check(sum == 1_300, "startup's size counts rows with a generation, each clamped to the bound (300 + min(5,000, 1,000)), never a hint row: " + sum);

            // EXPLAIN QUERY PLAN on the T-1c sweep queries joining temp.sweep_held and unit_use (PK lookups, never full scans of unit_use or temp.sweep_held).
            var sweepPlans = await db.WriteAsync(IndexDbWork.Sweep, writer =>
            {
                using (var create = writer.Command(IndexDbSql.CreateHeldTemp)) create.ExecuteNonQuery();
                var list = new List<string>();
                foreach (var q in new[] { IndexDbSql.SweepExpired, IndexDbSql.SweepUnheld, IndexDbSql.SweepHeld })
                {
                    var cmd = writer.Command("EXPLAIN QUERY PLAN " + q);
                    cmd.Parameters.AddWithValue("@cutoff", 0L);
                    cmd.Parameters.AddWithValue("@integer", IndexDbSql.IntegerType);
                    cmd.Parameters.AddWithValue("@mostId", 32L);
                    list.Add(Plan(cmd));
                }
                return list;
            });
            check(sweepPlans.Count == 3
                && sweepPlans.All(p => p.Contains("SEARCH s USING PRIMARY KEY", StringComparison.Ordinal))
                && sweepPlans[0].Contains("SEARCH h USING PRIMARY KEY", StringComparison.Ordinal)
                && sweepPlans[1].Contains("SEARCH h USING PRIMARY KEY", StringComparison.Ordinal)
                && (sweepPlans[2].Contains("SEARCH u USING PRIMARY KEY", StringComparison.Ordinal) || sweepPlans[2].Contains("SEARCH h USING PRIMARY KEY", StringComparison.Ordinal)),
                "every sweep query joins unit_use and temp.sweep_held by primary key: " + string.Join(" | ", sweepPlans));

            // PageStats, IncrementalVacuumStep, and RequestTruncate / Truncated callback.
            var truncated = 0;
            db.Truncated = () => Interlocked.Increment(ref truncated);
            var (pagesBefore, freeBefore) = await db.ReadAsync(IndexDbPool.Background, slice => slice.PageStats());
            check(pagesBefore > 0 && freeBefore >= 0, $"PageStats reads page_count ({pagesBefore}) and freelist_count ({freeBefore})");
            var payload = new byte[128 * 1024];
            Array.Fill(payload, (byte)0x5a);
            await db.WriteAsync(IndexDbWork.Blocks, writer => writer.Transaction(() =>
            {
                for (var i = 0; i < 8; i++)
                {
                    using var insert = writer.Command(IndexDbSql.InsertPart);
                    insert.Parameters.AddWithValue("@unit", Enumerable.Repeat((byte)9, 32).ToArray());
                    insert.Parameters.AddWithValue("@generation", 10L);
                    insert.Parameters.AddWithValue("@section", 4L);
                    insert.Parameters.AddWithValue("@number", (long)i);
                    insert.Parameters.AddWithValue("@block", payload);
                    insert.ExecuteNonQuery();
                }
                return true;
            }));
            await db.WriteAsync(IndexDbWork.Delete, writer => writer.Transaction(() =>
            {
                using var del = writer.Command(IndexDbSql.DeleteParts);
                del.Parameters.AddWithValue("@unit", Enumerable.Repeat((byte)9, 32).ToArray());
                del.Parameters.AddWithValue("@generation", 10L);
                del.Parameters.AddWithValue("@count", 256L);
                del.ExecuteNonQuery();
                return true;
            }));
            var (pagesAfterDel, freeAfterDel) = await db.ReadAsync(IndexDbPool.Background, slice => slice.PageStats());
            await db.WriteAsync(IndexDbWork.Vacuum, writer =>
            {
                using var vac = writer.Command(IndexDbSql.IncrementalVacuumStep);
                vac.ExecuteNonQuery();
                return true;
            });
            var (pagesAfterVac, freeAfterVac) = await db.ReadAsync(IndexDbPool.Background, slice => slice.PageStats());
            db.RequestTruncate();
            check(freeAfterDel > 0 && freeAfterVac < freeAfterDel && pagesAfterVac < pagesAfterDel && Until(() => Volatile.Read(ref truncated) > 0),
                $"incremental_vacuum returns freed pages ({freeAfterDel} -> {freeAfterVac}, pages {pagesAfterDel} -> {pagesAfterVac}) and RequestTruncate fires Truncated ({truncated})");
        }
        finally { db.Shutdown(Settle); }

        static string Plan(SqliteCommand command)
        {
            if (!command.Parameters.Contains("@scope")) command.Parameters.AddWithValue("@scope", Scope);
            if (!command.Parameters.Contains("@bound")) command.Parameters.AddWithValue("@bound", 1L << 30);
            using var rows = command.ExecuteReader();
            var details = new List<string>();
            while (rows.Read()) details.Add(rows.GetString(3));
            command.Dispose();
            return string.Join(" / ", details);
        }
    }

    // ---- Pragmas ----

    private static async Task Pragmas(Action<bool, string> check)
    {
        foreach (var pageSize in new[] { 4096, 16384 })
        {
            using var folder = new Folder();
            var (_, result) = OpenIn(folder, options: new IndexDbOptions { PageSize = pageSize });
            var db = Must(result);
            try
            {
                var writer = await db.WriteAsync(IndexDbWork.Swap, w => new[]
                {
                    Text(w.Connection, IndexDbSql.ReadJournalMode), Scalar(w.Connection, IndexDbSql.ReadSynchronous).ToString(System.Globalization.CultureInfo.InvariantCulture),
                    Scalar(w.Connection, IndexDbSql.ReadCacheSize).ToString(System.Globalization.CultureInfo.InvariantCulture), Scalar(w.Connection, IndexDbSql.ReadMmap).ToString(System.Globalization.CultureInfo.InvariantCulture),
                    Scalar(w.Connection, IndexDbSql.ReadPageSize).ToString(System.Globalization.CultureInfo.InvariantCulture), Scalar(w.Connection, IndexDbSql.ReadAutoVacuum).ToString(System.Globalization.CultureInfo.InvariantCulture),
                    Scalar(w.Connection, "PRAGMA wal_autocheckpoint").ToString(System.Globalization.CultureInfo.InvariantCulture), Scalar(w.Connection, "PRAGMA busy_timeout").ToString(System.Globalization.CultureInfo.InvariantCulture),
                    Scalar(w.Connection, "PRAGMA journal_size_limit").ToString(System.Globalization.CultureInfo.InvariantCulture), Scalar(w.Connection, "PRAGMA temp_store").ToString(System.Globalization.CultureInfo.InvariantCulture),
                    Scalar(w.Connection, "PRAGMA foreign_keys").ToString(System.Globalization.CultureInfo.InvariantCulture)
                });
                check(writer.SequenceEqual(["wal", "1", "-2048", "0", pageSize.ToString(System.Globalization.CultureInfo.InvariantCulture), "2", "0", "5000", "33554432", "2", "0"]),
                    "the writer is WAL, synchronous=NORMAL (D14), cache_size -2048 KiB, mmap_size 0, page_size " + pageSize + " and auto_vacuum INCREMENTAL read back, no autocheckpoint, busy_timeout 5000, journal_size_limit 32 MiB, temp_store MEMORY, no foreign keys: " + string.Join(",", writer));
                var readers = db.ReaderConnections.ToList();
                var readBack = readers.Select(reader => string.Join(",", Scalar(reader.Connection, IndexDbSql.ReadCacheSize), Scalar(reader.Connection, IndexDbSql.ReadMmap), Scalar(reader.Connection, "PRAGMA query_only"), Scalar(reader.Connection, IndexDbSql.ReadSynchronous), Scalar(reader.Connection, "PRAGMA busy_timeout"))).Distinct().ToList();
                check(readers.Count == 6 && readers.GroupBy(reader => reader.Pool).All(pool => pool.Count() == 2) && readBack is ["-1024,0,1,1,5000"],
                    "three reader pools of two connections, each with cache_size -1024 KiB, mmap_size 0, query_only, synchronous=NORMAL and busy_timeout 5000: " + string.Join(" | ", readBack));
                var pooling = readers.All(reader => new SqliteConnectionStringBuilder(reader.Connection.ConnectionString).Pooling == false) && new SqliteConnectionStringBuilder(db.WriterConnectionString).Pooling == false;
                check(pooling, "every store connection says Pooling=False, so none outlives its close");
            }
            finally { db.Shutdown(Settle); }
            // page_size and auto_vacuum are fixed at creation: a reopen asking for another page size reads back a mismatch, counted as damage.
            if (pageSize == 4096)
            {
                var (_, other) = OpenIn(folder, options: new IndexDbOptions { PageSize = 16384 });
                other.Db?.Shutdown(Settle);
                check(other.Problem == IndexDbOpenProblem.Damaged && !other.Created, "a file whose page size reads back other than the store's is damage, never silently reused");
            }
        }

        // A new file that refuses WAL (a network share) is unavailable, not damaged, and leaves no file; an existing one is damage.
        using (var folder = new Folder())
        {
            var (refusedLock, refused) = OpenIn(folder, wal: _ => "delete");
            check(refused.Db is null && refused.Problem == IndexDbOpenProblem.Unavailable && refused.Created && folder.Files.All(name => name == IndexDbLock.FileName) && !refusedLock.Held,
                "a new file whose journal_mode=WAL answers otherwise makes the store unavailable (not damaged), deletes the empty file and lets go of the lock: " + string.Join(",", folder.Files));
            var (_, made) = OpenIn(folder);
            Must(made).Shutdown(Settle);
            var (_, existing) = OpenIn(folder, wal: _ => "delete");
            check(existing.Db is null && existing.Problem == IndexDbOpenProblem.Damaged && !existing.Created, "an existing file that refuses WAL is damage (T-1b replaces it)");
        }
    }

    // ---- File numbering and links ----

    private static void Numbering(Action<bool, string> check)
    {
        check(IndexDbFiles.TryParse("index-0.db", out var zero, out var zeroDb) && zero == 0 && zeroDb
            && IndexDbFiles.TryParse("index-12.db-wal", out var twelve, out var twelveDb) && twelve == 12 && !twelveDb
            && IndexDbFiles.TryParse("index-3.db-journal", out _, out _)
            && !IndexDbFiles.TryParse("index-01.db", out _, out _) && !IndexDbFiles.TryParse("index-1.db-tmp", out _, out _) && !IndexDbFiles.TryParse("index-1234567890.db", out _, out _)
            && !IndexDbFiles.TryParse("damaged-index.db", out _, out _) && !IndexDbFiles.TryParse("INDEX-1.DB", out _, out _),
            "store files are index-<n>.db and its -wal, -shm and -journal, n without leading zeros and at most nine digits");
        using (var folder = new Folder())
        {
            check(IndexDbFiles.Scan(folder.Path).Choose() == (0, true), "an empty folder makes index-0.db");
            foreach (var name in new[] { "index-2.db", "index-2.db-wal", "index-3.db", "index-3.db-shm", "other.txt" }) File.WriteAllBytes(folder.File(name), []);
            check(IndexDbFiles.Scan(folder.Path).Choose() == (3, false), "the store opens the highest n whose database exists");
            File.WriteAllBytes(folder.File("index-4.db-wal"), []);
            check(IndexDbFiles.Scan(folder.Path).Choose() == (5, true), "a sidecar numbered above every database (a delete refused) means a new file past it, so no -wal sits beside a new database");
            var failed = IndexDbFiles.DeleteBelow(folder.Path, 5);
            check(failed == 0 && folder.Files.SequenceEqual(["other.txt"]), "every lower-numbered database and sidecar is deleted, and nothing else: " + string.Join(",", folder.Files));
        }
        // A file that is a link is never opened.
        using (var folder = new Folder())
        {
            var target = System.IO.Path.Combine(folder.Root, "elsewhere.db");
            File.WriteAllBytes(target, []);
            if (TryLink(folder.File("index-0.db"), target))
            {
                var (opener, result) = OpenIn(folder);
                result.Db?.Shutdown(Settle);
                check(result.Problem == IndexDbOpenProblem.Refused && !IndexDbFiles.Plain(folder.File("index-0.db")), "a store file that is a link is refused, never opened");
                File.Delete(folder.File("index-0.db"));
                // The open made a plain lock file; a link takes its place.
                opener.Dispose();
                File.Delete(folder.File(IndexDbLock.FileName));
                using var linked = new IndexDbLock(folder.Path);
                check(TryLink(folder.File(IndexDbLock.FileName), target) && !linked.TryAcquire() && linked.State == IndexDbLockState.Refused, "a lock file that is a link is refused");
            }
            else Console.WriteLine("IndexDb: the link checks were skipped (no right to make symbolic links here).");
        }
        // On Unix every file is the user's alone: the database before SQLite opens it, and the -wal and -shm copy its mode.
        if (!OperatingSystem.IsWindows())
        {
            using var folder = new Folder();
            var (_, result) = OpenIn(folder);
            var db = Must(result);
            try
            {
                var userOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite;
                var modes = new[] { IndexDbFiles.Database(db.Number), IndexDbFiles.Database(db.Number) + "-wal", IndexDbFiles.Database(db.Number) + "-shm", IndexDbLock.FileName }
                    .Select(name => !OperatingSystem.IsWindows() && File.Exists(folder.File(name)) ? File.GetUnixFileMode(folder.File(name)) : (UnixFileMode)(-1)).ToList();
                check(modes.All(mode => mode == userOnly), "on Unix the database, its -wal and -shm and the lock file are 0600: " + string.Join(",", modes));
            }
            finally { db.Shutdown(Settle); }
        }
    }

    private static bool TryLink(string link, string target)
    {
        try { File.CreateSymbolicLink(link, target); return true; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or PlatformNotSupportedException) { return false; }
    }

    // ---- The store lock (D18) ----

    private static async Task Locks(Action<bool, string> check)
    {
        using (var folder = new Folder())
        {
            using var first = new IndexDbLock(folder.Path);
            using var second = new IndexDbLock(folder.Path);
            check(first.TryAcquire() && !second.TryAcquire() && second.State == IndexDbLockState.Waiting, "the lock is exclusive: a second holder (another backend) is refused without blocking");
            var notHolder = IndexDb.Open(folder.Path, second, new IndexCounter(), new IndexDbOptions());
            check(notHolder.Db is null && notHolder.Problem == IndexDbOpenProblem.NotHolder && !File.Exists(folder.File("index-0.db")), "only the lock's holder opens the database");
            first.Release();
            check(second.TryAcquire() && File.Exists(folder.File(IndexDbLock.FileName)), "a released lock can be taken, and the lock file is never deleted");
        }

        // A restart: the old backend still holds the lock as the new one configures. Configure never waits; the retry takes it
        // once the old one lets go, and a build waiting for saved units gets the store.
        using (var folder = new Folder())
        {
            using var old = new IndexDbLock(folder.Path);
            old.TryAcquire();
            using var host = new IndexDbHost(new IndexCounter());
            var openedAt = new TaskCompletionSource<IndexDb>(TaskCreationOptions.RunContinuationsAsynchronously);
            host.Opened = db => openedAt.TrySetResult(db);
            var watch = Stopwatch.StartNew();
            var state = host.Configure(folder.Path, new IndexDbOptions());
            var configureMs = watch.ElapsedMilliseconds;
            var waiting = host.WaitAsync();
            check(state == IndexDbHostState.Waiting && !waiting.IsCompleted && host.Db is null && configureMs < 2_000,
                "configure tries the lock once without blocking while the old backend holds it (" + configureMs + " ms) and leaves the retry running");
            old.Release();
            var opened = await waiting.WaitAsync(TimeSpan.FromSeconds(20));
            check(opened is not null && host.State == IndexDbHostState.Open && ReferenceEquals(await openedAt.Task.WaitAsync(TimeSpan.FromSeconds(20)), opened) && host.Lock?.Held == true,
                "the retry takes the lock once the old backend lets go, opens the store, and a waiting build gets it");
        }

        // A lock still held past the wait (a hung predecessor or another tool) leaves the backend store-less; it keeps trying
        // slowly and at each configure.
        using (var folder = new Folder())
        {
            using var other = new IndexDbLock(folder.Path);
            other.TryAcquire();
            using var host = new IndexDbHost(new IndexCounter()) { Tune = storeLock => { storeLock.WaitLimit = TimeSpan.FromMilliseconds(300); storeLock.SlowRetry = TimeSpan.FromMilliseconds(200); } };
            host.Configure(folder.Path, new IndexDbOptions());
            var store = await host.WaitAsync().WaitAsync(TimeSpan.FromSeconds(20));
            check(store is null && host.State == IndexDbHostState.HeldElsewhere && host.Db is null, "a lock still held after the wait leaves the backend store-less, held elsewhere");
            check(host.Configure(folder.Path, new IndexDbOptions()) == IndexDbHostState.HeldElsewhere && await host.WaitAsync() is null, "a configure while it is held elsewhere tries again, without waiting");
            other.Release();
            check(Until(() => host.State == IndexDbHostState.Open, 20_000) && host.Db is not null, "the slow retry takes the lock once the other process lets go");
        }

        // A configure while held elsewhere takes it at once if it is free by then.
        using (var folder = new Folder())
        {
            using var other = new IndexDbLock(folder.Path);
            other.TryAcquire();
            using var host = new IndexDbHost(new IndexCounter()) { Tune = storeLock => { storeLock.WaitLimit = TimeSpan.FromMilliseconds(200); storeLock.SlowRetry = TimeSpan.FromMinutes(10); } };
            host.Configure(folder.Path, new IndexDbOptions());
            check(Until(() => host.Lock?.State == IndexDbLockState.HeldElsewhere, 20_000), "a configure while another process holds the lock settles as held elsewhere");
            other.Release();
            check(host.Configure(folder.Path, new IndexDbOptions()) == IndexDbHostState.Open, "a configure after the lock frees opens the store without waiting for the slow retry");
            check(host.BeginShutdown() && host.State == IndexDbHostState.Off && other.TryAcquire(), "the host's shutdown lets go of the lock");
            check(host.BeginShutdown() && host.Configure(folder.Path, new IndexDbOptions()) == IndexDbHostState.Off, "shutdown is idempotent, and nothing opens after it");
        }

        // An open that fails (a new file that refuses WAL) settles the host's state and lets go of the lock.
        using (var folder = new Folder())
        {
            using var host = new IndexDbHost(new IndexCounter()) { WalAnswer = _ => "delete" };
            var state = host.Configure(folder.Path, new IndexDbOptions());
            using var other = new IndexDbLock(folder.Path);
            check(state == IndexDbHostState.Unavailable && host.Db is null && other.TryAcquire(), "a failed open leaves the host unavailable, not damaged, and lets go of the lock: " + state + ", " + host.Lock?.State + ", " + other.State);
        }

        // Until a failed open has let go of its lock, it still counts as in flight: a configure meanwhile waits for it and tries
        // again after, rather than reuse the lock that is about to be let go.
        using (var folder = new Folder())
        {
            var inCleanup = new ManualResetEventSlim();
            var proceed = new ManualResetEventSlim();
            var opens = 0;
            using var host = new IndexDbHost(new IndexCounter()) { WalAnswer = _ => { Interlocked.Increment(ref opens); return "delete"; } };
            host.BeforeCleanup = () => { if (Volatile.Read(ref opens) == 1) { inCleanup.Set(); proceed.Wait(TimeSpan.FromSeconds(30)); } };
            var first = Task.Run(() => host.Configure(folder.Path, new IndexDbOptions()));
            var reached = inCleanup.Wait(TimeSpan.FromSeconds(20));
            host.Configure(folder.Path, new IndexDbOptions());
            var during = Volatile.Read(ref opens);
            proceed.Set();
            var settled = await first.WaitAsync(TimeSpan.FromSeconds(20));
            using var other = new IndexDbLock(folder.Path);
            check(reached && during == 1 && Volatile.Read(ref opens) == 2 && settled == IndexDbHostState.Unavailable && other.TryAcquire(),
                "a configure during a failed open's cleanup opens nothing until that open has let go, then tries once more (" + during + " then " + opens + " opens)");
        }

        // While the retry's open is in flight, a configure neither opens the store a second time nor lets go of the lock.
        using (var folder = new Folder())
        {
            using var old = new IndexDbLock(folder.Path);
            old.TryAcquire();
            var inOpen = new ManualResetEventSlim();
            var proceed = new ManualResetEventSlim();
            var opens = 0;
            using var host = new IndexDbHost(new IndexCounter()) { WalAnswer = journal => { Interlocked.Increment(ref opens); inOpen.Set(); proceed.Wait(TimeSpan.FromSeconds(30)); return journal; } };
            host.Configure(folder.Path, new IndexDbOptions());
            old.Release();
            var during = inOpen.Wait(TimeSpan.FromSeconds(20)) ? host.Configure(folder.Path, new IndexDbOptions()) : IndexDbHostState.Off;
            using var other = new IndexDbLock(folder.Path);
            var stillHeld = !other.TryAcquire();
            proceed.Set();
            check(during == IndexDbHostState.Waiting && stillHeld && Until(() => host.State == IndexDbHostState.Open) && Volatile.Read(ref opens) == 1 && host.Db is not null,
                "a configure while the retry is opening the store waits for that open: one open, the lock never let go (" + opens + " opens)");
        }

        // A shutdown while the retry's open is in flight keeps the lock until that open has closed again.
        using (var folder = new Folder())
        {
            using var old = new IndexDbLock(folder.Path);
            old.TryAcquire();
            var inOpen = new ManualResetEventSlim();
            var proceed = new ManualResetEventSlim();
            using var host = new IndexDbHost(new IndexCounter()) { WalAnswer = journal => { inOpen.Set(); proceed.Wait(TimeSpan.FromSeconds(30)); return journal; } };
            host.Configure(folder.Path, new IndexDbOptions());
            old.Release();
            inOpen.Wait(TimeSpan.FromSeconds(20));
            var shutdown = Task.Run(host.BeginShutdown);
            using var next = new IndexDbLock(folder.Path);
            var keptWhileOpening = Until(() => host.State == IndexDbHostState.Off) && !next.TryAcquire();
            proceed.Set();
            await shutdown.WaitAsync(TimeSpan.FromSeconds(20));
            check(keptWhileOpening && Until(() => next.TryAcquire()) && host.Db is null, "a shutdown during an open keeps the lock until that open has closed, then lets go");
        }
    }

    // ---- The writer ----

    private static async Task Writer(Action<bool, string> check)
    {
        using var folder = new Folder();
        var (_, result) = OpenIn(folder);
        var db = Must(result);
        try
        {
            // Priority: queued while the writer is busy, a swap runs ahead of block writes, deletes, sweeps and vacuum.
            var order = new List<IndexDbWork>();
            var hold = new ManualResetEventSlim();
            var running = new ManualResetEventSlim();
            var blocker = db.WriteAsync(IndexDbWork.Blocks, _ => { running.Set(); hold.Wait(TimeSpan.FromSeconds(20)); return true; });
            running.Wait(TimeSpan.FromSeconds(10));
            var queued = new[] { IndexDbWork.Vacuum, IndexDbWork.Sweep, IndexDbWork.Delete, IndexDbWork.Blocks, IndexDbWork.Mark, IndexDbWork.Swap, IndexDbWork.Counter }
                .Select(kind => db.WriteAsync(kind, _ => { lock (order) order.Add(kind); return true; })).ToList();
            hold.Set();
            await Task.WhenAll(queued).WaitAsync(TimeSpan.FromSeconds(20));
            check(order.SequenceEqual([IndexDbWork.Counter, IndexDbWork.Swap, IndexDbWork.Mark, IndexDbWork.Blocks, IndexDbWork.Delete, IndexDbWork.Sweep, IndexDbWork.Vacuum]),
                "the writer queue runs counter reservations and swaps ahead of marks, block writes, deferred deletes, sweeps and vacuum: " + string.Join(",", order));

            // BEGIN IMMEDIATE meets a lock at BEGIN, never part way through: another writer outside Varia holds the file, the
            // transaction waits, and goes ahead once it lets go.
            var outside = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = db.Path, Mode = SqliteOpenMode.ReadWrite, Pooling = false }.ToString());
            outside.Open();
            Exec(outside, "BEGIN IMMEDIATE");
            var waited = db.WriteAsync(IndexDbWork.Swap, writer => writer.Transaction(() => { InsertUnit(writer.Connection, 40, 1, 1); return true; }));
            // The writer is on the item (inside BEGIN IMMEDIATE's busy wait) and hasn't committed.
            var notYet = Until(() => db.CurrentKind == IndexDbWork.Swap) && !waited.IsCompleted;
            Exec(outside, "ROLLBACK");
            check(notYet && await waited.WaitAsync(TimeSpan.FromSeconds(30)) && await ScalarAsync(db, "SELECT COUNT(*) FROM units WHERE generation = 1") == 1,
                "a write transaction that meets another writer's lock waits at BEGIN IMMEDIATE and commits once it is free");

            // Busy past the bounded retries fails as a value, and leaves nothing half written.
            Exec(outside, "BEGIN IMMEDIATE");
            await db.WriteAsync(IndexDbWork.Swap, writer => { SQLitePCL.raw.sqlite3_busy_timeout(writer.Connection.Handle!, 10); return true; });
            var watch = Stopwatch.StartNew();
            IndexDbException? busy = null;
            var bodyRan = false;
            try { await db.WriteAsync(IndexDbWork.Swap, writer => writer.Transaction(() => { bodyRan = true; InsertUnit(writer.Connection, 41, 2, 1); return true; })).WaitAsync(TimeSpan.FromSeconds(60)); }
            catch (IndexDbException error) { busy = error; }
            Exec(outside, "ROLLBACK");
            outside.Dispose();
            await db.WriteAsync(IndexDbWork.Swap, writer => { SQLitePCL.raw.sqlite3_busy_timeout(writer.Connection.Handle!, 5000); return true; });
            check(busy?.Failure == IndexDbFailure.Busy && !bodyRan && await ScalarAsync(db, "SELECT COUNT(*) FROM units WHERE generation = 2") == 0,
                "SQLITE_BUSY past " + IndexDb.BusyRetries + " retries fails the write as a value at BEGIN IMMEDIATE, before its body runs, with nothing written (" + watch.ElapsedMilliseconds + " ms)");

            // A failure inside the body rolls the whole transaction back.
            try { await db.WriteAsync(IndexDbWork.Swap, writer => writer.Transaction<bool>(() => { InsertUnit(writer.Connection, 42, 3, 1); InsertUnit(writer.Connection, 42, 3, 1); return true; })); }
            catch (IndexDbException) { }
            check(await ScalarAsync(db, "SELECT COUNT(*) FROM units WHERE generation = 3") == 0, "a statement that fails inside a transaction rolls back everything it wrote");
            check(await ScalarAsync(db, "SELECT 7") == 7, "the writer goes on after a failed item");
        }
        finally { db.Shutdown(Settle); }
    }

    private static void Exec(SqliteConnection connection, string text)
    {
        using var command = connection.CreateCommand();
        command.CommandText = text;
        command.ExecuteNonQuery();
    }

    // ---- The counter ----

    private static async Task Counter(Action<bool, string> check)
    {
        using var folder = new Folder();
        var counter = new IndexCounter();
        for (var at = 0; at < 10; at++) counter.Next();
        check(counter.Ceiling == long.MaxValue && (await counter.NextGenerationAsync()).Ok, "with no store the counter runs on in memory, nothing reserved");
        var (_, result) = OpenIn(folder, counter);
        var db = Must(result);
        long handedOut;
        try
        {
            var meta = await ScalarAsync(db, "SELECT counter FROM meta");
            check(counter.AdoptedAt == 11 && meta == 11 + IndexCounter.Range && counter.Ceiling == meta, "opening adopts the highest of the store's numbers and the counter's own, and commits that range's ceiling at once: " + meta);
            // Fetch numbers cost no transactions; past the low-water mark one reservation is queued with an absolute ceiling.
            for (var at = 0; at < IndexCounter.Range; at++) counter.Next();
            var (ok, generation) = await counter.NextGenerationAsync().WaitAsync(TimeSpan.FromSeconds(20));
            var raised = await ScalarAsync(db, "SELECT counter FROM meta");
            check(ok && generation <= counter.Ceiling && raised >= generation && raised > meta, "a generation past the committed ceiling waits for the next reservation, which raises meta.counter: " + raised);
            handedOut = counter.Value;
            await InsertUnitAsync(db, 5, generation: 3, namesBytes: 1, listing: handedOut + 50_000);
        }
        finally { db.Shutdown(Settle); }

        // A restart (a fresh counter) starts above every number handed out, and above the units rows' clear numbers.
        var restarted = new IndexCounter();
        var (_, again) = OpenIn(folder, restarted);
        var reopened = Must(again);
        try
        {
            check(restarted.Next() > handedOut + 50_000, "after a restart the counter starts above meta.counter and every number in the units rows");
        }
        finally { reopened.Shutdown(Settle); }

        // A Clear (a new file), a reopen, then a read's save: the new file never starts below the numbers handed out before.
        var beforeClear = restarted.Value;
        var number = IndexDbFiles.Scan(folder.Path).Highest;
        IndexDbFiles.DeleteFamily(folder.Path, number);
        File.WriteAllBytes(folder.File(IndexDbFiles.Database(number + 1) + "-wal"), []);
        IndexDbFiles.DeleteFamily(folder.Path, number + 1);
        var (_, cleared) = OpenIn(folder, restarted);
        var fresh = Must(cleared);
        try
        {
            var meta = await ScalarAsync(fresh, "SELECT counter FROM meta");
            check(cleared.Created && meta > beforeClear, "a file made after a Clear gets the counter's ceiling at once, above every number handed out: " + meta);
        }
        finally { fresh.Shutdown(Settle); }
        var afterClear = new IndexCounter();
        var (_, last) = OpenIn(folder, afterClear);
        var lastDb = Must(last);
        try
        {
            var (ok, generation) = await afterClear.NextGenerationAsync();
            check(ok && generation > beforeClear, "after a Clear and a reopen, a read's save takes a generation above every earlier number");
            // A reservation that fails its bounded retries gives the store up for the session: no generation past the ceiling.
            var gaveUp = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            lastDb.GaveUp = () => gaveUp.TrySetResult();
            await lastDb.WriteAsync(IndexDbWork.Swap, writer => writer.Transaction(() => { Exec(writer.Connection, "DELETE FROM meta"); return true; }));
            for (var at = 0; at < IndexCounter.Range; at++) afterClear.Next();
            var (refused, _) = await afterClear.NextGenerationAsync().WaitAsync(TimeSpan.FromSeconds(30));
            await gaveUp.Task.WaitAsync(TimeSpan.FromSeconds(30));
            check(!refused && lastDb.GivenUp && afterClear.Ceiling == long.MaxValue, "a reservation that fails gives the store up for the session and hands out no generation under it");
            check(!(await afterClear.NextGenerationAsync()).Ok, "generations stay refused after the give-up");
        }
        finally { lastDb.Shutdown(Settle); }

        // A reservation that stays busy (a tool outside Varia holds the write lock) gives up after its bounded retries.
        using var busyFolder = new Folder();
        var busyCounter = new IndexCounter();
        var (_, busyOpened) = OpenIn(busyFolder, busyCounter);
        var busyDb = Must(busyOpened);
        try
        {
            var gave = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            await busyDb.WriteAsync(IndexDbWork.Swap, writer => { SQLitePCL.raw.sqlite3_busy_timeout(writer.Connection.Handle!, 10); return true; });
            using var outside = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = busyDb.Path, Mode = SqliteOpenMode.ReadWrite, Pooling = false }.ToString());
            outside.Open();
            Exec(outside, "BEGIN IMMEDIATE");
            for (var at = 0; at < IndexCounter.Range; at++) busyCounter.Next();
            var watch = Stopwatch.StartNew();
            var (ok, _) = await busyCounter.NextGenerationAsync().WaitAsync(TimeSpan.FromSeconds(120));
            // The handler is set only now, after the give-up (as T-1b may be, the writer starting inside Open): it still hears of it.
            if (Until(() => busyDb.GivenUp, 60_000)) busyDb.GaveUp = () => gave.TrySetResult();
            var gaveUp = await Task.WhenAny(gave.Task, Task.Delay(TimeSpan.FromSeconds(20))) == gave.Task;
            Exec(outside, "ROLLBACK");
            check(!ok && gaveUp && busyDb.GivenUp, "a reservation still busy after its bounded retries gives the store up, never retrying forever, and a handler set after hears of it (" + watch.ElapsedMilliseconds + " ms)");
        }
        finally { busyDb.Shutdown(Settle); }
    }

    // ---- Readers ----

    private static async Task Readers(Action<bool, string> check)
    {
        using var folder = new Folder();
        var (_, result) = OpenIn(folder);
        var db = Must(result);
        try
        {
            // Background loads never take an interactive reader: two background slices fill their pool, a third waits, and an
            // interactive slice still runs.
            var release = new ManualResetEventSlim();
            var started = new CountdownEvent(2);
            var held = Enumerable.Range(0, 2).Select(_ => Task.Run(() => db.ReadAsync(IndexDbPool.Background, slice => { using (var command = slice.Command("SELECT COUNT(*) FROM units")) command.ExecuteScalar(); started.Signal(); release.Wait(TimeSpan.FromSeconds(30)); return 1; }))).ToList();
            started.Wait(TimeSpan.FromSeconds(20));
            var third = db.ReadAsync(IndexDbPool.Background, slice => 3);
            var interactive = await db.ReadAsync(IndexDbPool.Interactive, slice => 2).WaitAsync(TimeSpan.FromSeconds(20));
            var scan = await db.ReadAsync(IndexDbPool.Scan, slice => 4).WaitAsync(TimeSpan.FromSeconds(20));
            check(interactive == 2 && scan == 4 && !third.IsCompleted && db.ReadersInFlight == 2, "a full background pool never takes an interactive or scan reader: the third background slice waits");
            // WAL readers never block the writer: it commits while both background slices hold their snapshots (each ran a
            // statement, so it holds a read mark).
            var committed = InsertUnitAsync(db, 9, generation: 1, namesBytes: 1);
            var inTime = await Task.WhenAny(committed, Task.Delay(TimeSpan.FromSeconds(20))) == committed;
            check(inTime && committed.IsCompletedSuccessfully && db.ReadersInFlight == 2, "the writer commits while reader slices hold their snapshots");
            release.Set();
            await Task.WhenAll(held).WaitAsync(TimeSpan.FromSeconds(20));
            check(await third.WaitAsync(TimeSpan.FromSeconds(20)) == 3, "the waiting slice runs once a reader of its own pool frees");

            // No snapshot outlives a slice: the next slice on the same pool sees a commit made after the last one ended.
            long Count(IndexDb.IndexDbSlice slice) { using var command = slice.Command("SELECT COUNT(*) FROM units"); return (long)command.ExecuteScalar()!; }
            var before = await db.ReadAsync(IndexDbPool.Interactive, Count);
            await InsertUnitAsync(db, 10, generation: 1, namesBytes: 1);
            var afterOne = await db.ReadAsync(IndexDbPool.Interactive, Count);
            var afterTwo = await db.ReadAsync(IndexDbPool.Interactive, Count);
            check(afterOne == before + 1 && afterTwo == afterOne, "each slice is its own read transaction, so a later slice on any reader sees every earlier commit");
            var expired = await db.ReadAsync(IndexDbPool.Scan, slice => { var watch = Stopwatch.StartNew(); while (!slice.Expired && watch.Elapsed < TimeSpan.FromSeconds(5)) Thread.SpinWait(1000); return slice.Elapsed; });
            check(expired >= IndexDb.SliceBudget && expired < TimeSpan.FromSeconds(5), "a slice reports its 100 ms budget spent, so a scan pages by key and ends it");
            // Readers are query_only: a write through one fails, as a value.
            IndexDbException? readOnly = null;
            try { await db.ReadAsync(IndexDbPool.Interactive, slice => { using var command = slice.Command("DELETE FROM units"); return command.ExecuteNonQuery(); }); }
            catch (IndexDbException error) { readOnly = error; }
            check(readOnly is not null && await ScalarAsync(db, "SELECT COUNT(*) FROM units") == afterTwo, "a reader can't write: its connection is query_only");
        }
        finally { db.Shutdown(Settle); }
    }

    // ---- Checkpoints ----

    private static async Task Checkpoints(Action<bool, string> check)
    {
        using var folder = new Folder();
        var (_, result) = OpenIn(folder, options: new IndexDbOptions { PageSize = 4096 });
        var db = Must(result);
        try
        {
            var wal = folder.File(IndexDbFiles.Database(db.Number) + "-wal");
            // A build's block writes: the writer counts its pages and queues one passive checkpoint (coalesced) past 1,000.
            var hold = new ManualResetEventSlim();
            var slice = Task.Run(() => db.ReadAsync(IndexDbPool.Scan, _ => { hold.Wait(TimeSpan.FromSeconds(30)); return true; }));
            Until(() => db.ReadersInFlight == 1);
            var block = new byte[64 * 1024];
            for (var batch = 0; batch < 8; batch++)
            {
                await db.WriteAsync(IndexDbWork.Blocks, writer => writer.Transaction(() =>
                {
                    for (var at = 0; at < 10; at++)
                    {
                        using var command = writer.Command("INSERT INTO parts (unit, generation, section, block_no, block) VALUES (@unit, 1, 0, @no, @block)");
                        command.Parameters.AddWithValue("@unit", Scope);
                        command.Parameters.AddWithValue("@no", batch * 10 + at);
                        command.Parameters.AddWithValue("@block", block);
                        command.ExecuteNonQuery();
                    }
                    writer.Wrote(10L * block.Length);
                    return true;
                }));
            }
            check(Until(() => db.Checkpoints >= 1) && db.Checkpoints <= 2 && db.Truncates == 0, "a build's writes past 1,000 pages queue a passive checkpoint (" + db.Checkpoints + "), and no TRUNCATE while a slice runs");
            // Twice the pages in one transaction still queue one checkpoint.
            var before = db.Checkpoints;
            await db.WriteAsync(IndexDbWork.Blocks, writer => { writer.Wrote(5L << 20); writer.Wrote(5L << 20); return true; });
            var ran = Until(() => db.Checkpoints > before);
            // A barrier that runs after every queued checkpoint (vacuum is last in the queue).
            await db.WriteAsync(IndexDbWork.Vacuum, _ => true);
            check(ran && db.Checkpoints == before + 1, "checkpoints are coalesced: one queued however far past 1,000 pages the writes go (" + (db.Checkpoints - before) + ")");
            var walWhileReading = new FileInfo(wal).Length;
            hold.Set();
            await slice;
            check(Until(() => db.Truncates >= 1) && Until(() => new FileInfo(wal).Length == 0), "once the store is idle the writer runs wal_checkpoint(TRUNCATE), which resets the -wal file (" + walWhileReading + " bytes before)");
            var beforeVacuum = db.Checkpoints;
            await db.WriteAsync(IndexDbWork.Vacuum, writer => { writer.VacuumPages(1_200); return true; });
            check(Until(() => db.Checkpoints > beforeVacuum), "an incremental_vacuum step's pages count toward the next checkpoint too");
        }
        finally { db.Shutdown(Settle); }

        // An idle TRUNCATE a reader blocks (a tool outside Varia reading the file) waits out its backoff rather than spin, and
        // runs once the reader lets go.
        {
            using var blocked = new Folder();
            var (_, opened) = OpenIn(blocked, options: new IndexDbOptions { PageSize = 4096, TruncateBackoff = TimeSpan.FromMilliseconds(300) });
            var store = Must(opened);
            try
            {
                using var outside = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = store.Path, Mode = SqliteOpenMode.ReadOnly, Pooling = false }.ToString());
                outside.Open();
                Exec(outside, "BEGIN");
                Scalar(outside, "SELECT COUNT(*) FROM units");
                var clock = new Stopwatch();
                await store.WriteAsync(IndexDbWork.Blocks, writer => writer.Transaction(() =>
                {
                    for (var at = 0; at < 1_100; at++)
                    {
                        using var command = writer.Command("INSERT INTO unit_use (unit, used_at) VALUES (randomblob(32), @at)");
                        command.Parameters.AddWithValue("@at", at);
                        command.ExecuteNonQuery();
                    }
                    writer.Wrote(5L << 20);
                    // On the writer thread, before its first try: this thread may see each try late, which can only add time.
                    clock.Start();
                    return true;
                }));
                var tried = Until(() => store.TruncateTries >= 2);
                var tries = store.TruncateTries;
                var elapsed = clock.Elapsed;
                var spaced = elapsed >= (tries - 1) * store.TruncateBackoff;
                // Read before the reader lets go: the try in flight could then finish.
                var noneYet = store.Truncates == 0;
                Exec(outside, "COMMIT");
                check(tried && spaced && noneYet && Until(() => store.Truncates >= 1), "an idle TRUNCATE a reader blocks backs off (" + tries + " tries in " + elapsed.TotalMilliseconds.ToString("F0", System.Globalization.CultureInfo.InvariantCulture) + " ms) and runs once the reader lets go");
            }
            finally { store.Shutdown(Settle); }
        }

        // A -wal an earlier session left (each close leaves it) is checkpointed and reset soon after the next open, however
        // little either session writes.
        using (var small = new Folder())
        {
            var (_, first) = OpenIn(small);
            var before = Must(first);
            await InsertUnitAsync(before, 1, generation: 1, namesBytes: 1);
            before.Shutdown(Settle);
            var leftWal = small.File(IndexDbFiles.Database(before.Number) + "-wal");
            var left = new FileInfo(leftWal).Length;
            var (_, second) = OpenIn(small);
            var after = Must(second);
            try
            {
                check(left > 0 && Until(() => after.Truncates >= 1) && Until(() => new FileInfo(leftWal).Length == 0),
                    "a -wal left by an earlier session is reset by the idle TRUNCATE after the next open (" + left + " bytes left)");
            }
            finally { after.Shutdown(Settle); }
        }
    }

    // ---- Damage at open ----

    private static async Task Damage(Action<bool, string> check)
    {
        // Damage met before T-1b sets its handler (the writer starts inside Open) is reported once one is set, off the
        // failing thread.
        using (var folder = new Folder())
        {
            var (_, made) = OpenIn(folder);
            var db = Must(made);
            try
            {
                try { await db.WriteAsync<bool>(IndexDbWork.Swap, _ => throw new IndexDbException(IndexDbFailure.Damaged, "damaged for the check")); } catch (IndexDbException) { }
                var reported = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
                var writerThread = -1;
                await db.WriteAsync(IndexDbWork.Swap, _ => writerThread = Environment.CurrentManagedThreadId);
                // Set from a thread of its own, so a report made in the setter itself would show as that thread.
                var setterThread = -1;
                var setter = new Thread(() => { setterThread = Environment.CurrentManagedThreadId; db.Damaged = () => reported.TrySetResult(Thread.CurrentThread.IsThreadPoolThread ? Environment.CurrentManagedThreadId : -2); });
                setter.Start();
                setter.Join();
                var on = await Task.WhenAny(reported.Task, Task.Delay(TimeSpan.FromSeconds(20))) == reported.Task ? reported.Task.Result : -1;
                check(on > 0 && on != writerThread && on != setterThread, "damage met before a handler is set is reported once one is, on the thread pool");
            }
            finally { db.Shutdown(Settle); }
        }
        using (var folder = new Folder())
        {
            File.WriteAllBytes(folder.File("index-0.db"), [.. Enumerable.Range(0, 8192).Select(at => (byte)(at * 7))]);
            var (_, result) = OpenIn(folder);
            result.Db?.Shutdown(Settle);
            check(result.Problem == IndexDbOpenProblem.Damaged && File.Exists(folder.File("index-0.db")), "a file that is not a database (SQLITE_NOTADB) is damage, and the engine leaves it for T-1b's replacement");
        }
        using (var folder = new Folder())
        {
            var (_, made) = OpenIn(folder);
            var db = Must(made);
            await db.WriteAsync(IndexDbWork.Swap, writer => writer.Transaction(() => { Exec(writer.Connection, "UPDATE meta SET schema_version = 99"); return true; }));
            db.Shutdown(Settle);
            var (_, result) = OpenIn(folder);
            result.Db?.Shutdown(Settle);
            check(result.Problem == IndexDbOpenProblem.Incompatible, "a file of another schema version is incompatible");
        }
        using (var folder = new Folder())
        {
            var (_, made) = OpenIn(folder);
            var db = Must(made);
            for (byte id = 0; id < 200; id++) await InsertUnitAsync(db, id, generation: id, namesBytes: id);
            var path = db.Path;
            var pageSize = db.PageSize;
            await db.WriteAsync(IndexDbWork.Swap, writer => { Exec(writer.Connection, "PRAGMA wal_checkpoint(TRUNCATE)"); return true; });
            db.Shutdown(Settle);
            // Scramble the units table's pages past the header and the schema page.
            using (var file = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            {
                var garbage = new byte[pageSize];
                new Random(7).NextBytes(garbage);
                for (var page = 2; page * pageSize < file.Length; page++) { file.Position = (long)page * pageSize; file.Write(garbage); }
            }
            var (_, result) = OpenIn(folder);
            result.Db?.Shutdown(Settle);
            check(result.Problem == IndexDbOpenProblem.Damaged, "a file whose tables fail integrity_check (meta, units, unit_use) or report SQLITE_CORRUPT is damage: " + result.Problem);
        }
        using (var folder = new Folder())
        {
            var (_, made) = OpenIn(folder);
            var db = Must(made);
            for (var id = 0; id < 250; id++) await InsertUnitAsync(db, (byte)id, generation: id + 1, namesBytes: id);
            var root = await ScalarAsync(db, "SELECT rootpage FROM sqlite_schema WHERE name = 'units_scope'");
            var useRoot = await ScalarAsync(db, "SELECT rootpage FROM sqlite_schema WHERE name = 'unit_use'");
            var path = db.Path;
            var pageSize = db.PageSize;
            await db.WriteAsync(IndexDbWork.Swap, writer => { Exec(writer.Connection, "PRAGMA wal_checkpoint(TRUNCATE)"); return true; });
            db.Shutdown(Settle);
            // A clean copy gets unit_use's root scrambled instead, which only unit_use's own integrity_check reads.
            using var copy = new Folder();
            var copyPath = copy.File(System.IO.Path.GetFileName(path));
            File.Copy(path, copyPath);
            static void Scramble(string file, long page, int size)
            {
                using var stream = new FileStream(file, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
                var garbage = new byte[size];
                new Random(11).NextBytes(garbage);
                stream.Position = (page - 1) * size;
                stream.Write(garbage);
            }
            Scramble(path, root, pageSize);
            Scramble(copyPath, useRoot, pageSize);
            var (_, result) = OpenIn(folder);
            result.Db?.Shutdown(Settle);
            check(root > 1 && result.Problem == IndexDbOpenProblem.Damaged, "damage that only integrity_check finds (the partial index's root page, which opening never reads) is damage: " + result.Problem);
            var (_, useResult) = OpenIn(copy);
            useResult.Db?.Shutdown(Settle);
            check(useRoot > 1 && useResult.Problem == IndexDbOpenProblem.Damaged, "unit_use's integrity_check finds damage in its own pages: " + useResult.Problem);
        }
    }

    // ---- Shutdown ----

    // ---- The host's replacements (T-1b: Clear, a key reset, a mode change, a damaged file) ----

    private static long Units(IndexDb db) => db.Read(IndexDbPool.Interactive, slice =>
    {
        using var command = slice.Command("SELECT COUNT(*) FROM units");
        return (long)command.ExecuteScalar()!;
    });

    private static async Task<IndexDbHost> Hosted(Folder folder, IndexDbOptions? options = null)
    {
        var host = new IndexDbHost(new IndexCounter());
        host.Configure(folder.Path, options ?? new IndexDbOptions());
        if (await host.WaitAsync().WaitAsync(TimeSpan.FromSeconds(20)) is null) throw new InvalidOperationException("open: " + host.State);
        return host;
    }

    private static async Task Replacing(Action<bool, string> check)
    {
        // Delete: the old file goes with its sidecars, and the next number opens empty.
        using (var folder = new Folder())
        {
            using var host = await Hosted(folder);
            await InsertUnitAsync(host.Db!, 1, 1, 10);
            var state = host.Replace(new IndexDbOptions(), IndexDbClose.Delete);
            check(state == IndexDbHostState.Open && host.Db is { Number: 1 } db && Units(db) == 0 && !folder.Files.Any(name => name.StartsWith("index-0.db", StringComparison.Ordinal))
                && host.Lock?.Held == true && !host.ReplacedDamaged,
                "a replace that deletes closes the store under the lock it keeps, deletes its file and sidecars, and opens the next number empty");
        }
        // Keep: the same file opens again, as it was.
        using (var folder = new Folder())
        {
            using var host = await Hosted(folder);
            await InsertUnitAsync(host.Db!, 1, 1, 10);
            var state = host.Replace(new IndexDbOptions(), IndexDbClose.Keep);
            check(state == IndexDbHostState.Open && host.Db is { Number: 0 } db && Units(db) == 1, "a replace that keeps the file opens the same file again with what it held");
        }
        // Move aside: the file becomes the damaged copy and the next number opens; a second damaged file gives the store up.
        using (var folder = new Folder())
        {
            using var host = await Hosted(folder);
            await InsertUnitAsync(host.Db!, 1, 1, 10);
            var state = host.Replace(new IndexDbOptions(), IndexDbClose.MoveAside);
            check(state == IndexDbHostState.Open && host.Db is { Number: 1 } db && Units(db) == 0 && File.Exists(folder.File(IndexDbFiles.Damaged)) && host.ReplacedDamaged
                && !File.Exists(folder.File("index-0.db")),
                "a damaged file is moved aside as the damaged copy and the next number opens");
            // A Clear, a key reset or a mode change deletes the damaged copy with the file: no old text outlives them.
            File.WriteAllBytes(folder.File(IndexDbFiles.Damaged + "-wal"), [1, 2, 3]);
            var cleared = host.Replace(new IndexDbOptions(), IndexDbClose.Delete);
            check(cleared == IndexDbHostState.Open && host.Db is { Number: 2 } && !folder.Files.Any(name => name.StartsWith(IndexDbFiles.Damaged, StringComparison.Ordinal)),
                "a replace that deletes the file deletes the damaged copy and its sidecars too");
            var second = host.Replace(new IndexDbOptions(), IndexDbClose.MoveAside);
            using var other = new IndexDbLock(folder.Path);
            check(second == IndexDbHostState.Damaged && host.Db is null && host.Terminal && File.Exists(folder.File(IndexDbFiles.Damaged)) && !other.TryAcquire(),
                "a second damaged file in a session gives the store up, store-less, and the backend keeps the lock");
            var reconfigured = host.Configure(folder.Path, new IndexDbOptions { Mode = IndexDb.ClearTextMode });
            var retried = await host.WaitAsync();
            check(reconfigured == IndexDbHostState.Damaged && retried is null && host.Db is null && !folder.Files.Any(name => name.StartsWith("index-", StringComparison.Ordinal))
                && File.Exists(folder.File(IndexDbFiles.Damaged)) && !other.TryAcquire(),
                "a configure after that opens no file, and the lock stays held");
            check(host.Replace(new IndexDbOptions(), IndexDbClose.Delete) == IndexDbHostState.Damaged && host.Db is null && !File.Exists(folder.File(IndexDbFiles.Damaged))
                && !folder.Files.Any(name => name.StartsWith("index-", StringComparison.Ordinal)) && !other.TryAcquire(),
                "a Clear after that deletes the damaged copy, makes no new file and keeps the lock");
            check(host.BeginShutdown() && other.TryAcquire(), "the lock goes only at shutdown");
        }
        // A damaged file met at open is moved aside once; the next number opens.
        using (var folder = new Folder())
        {
            File.WriteAllBytes(folder.File("index-0.db"), [.. Enumerable.Range(0, 8192).Select(at => (byte)(at * 7))]);
            using var host = await Hosted(folder);
            check(host.State == IndexDbHostState.Open && host.Db is { Number: 1 } && File.Exists(folder.File(IndexDbFiles.Damaged)) && host.ReplacedDamaged,
                "a damaged file met at open is moved aside and the store starts over at the next number");
            var again = host.Replace(new IndexDbOptions(), IndexDbClose.MoveAside);
            check(again == IndexDbHostState.Damaged && host.Db is null && host.Lock?.Held == true, "and the session's second damaged file gives the store up, keeping the lock");
        }
        await DamagedMeta(check, huge: false);
        // Under no key store, a native library that did not load can't read the file's mode: the file is kept, encrypted or not.
        foreach (var mode in new[] { IndexDb.EncryptedMode, IndexDb.ClearTextMode })
            using (var folder = new Folder())
            {
                using (var host = await Hosted(folder, new IndexDbOptions { Mode = mode, KeyCheckFor = id => [.. id] })) await InsertUnitAsync(host.Db!, 1, 1, 10);
                using var heldLock = new IndexDbLock(folder.Path);
                heldLock.TryAcquire();
                var noNative = IndexDb.Cleanup(folder.Path, heldLock, IndexDbPurpose.DeleteClearText, nativeReady: false);
                var keptWithout = File.Exists(folder.File("index-0.db"));
                var withNative = IndexDb.Cleanup(folder.Path, heldLock, IndexDbPurpose.DeleteClearText, nativeReady: true);
                check(noNative.Problem == IndexDbOpenProblem.None && keptWithout && withNative.Problem == IndexDbOpenProblem.None
                    && File.Exists(folder.File("index-0.db")) == (mode == IndexDb.EncryptedMode),
                    "under no key store with no native library the " + (mode == IndexDb.EncryptedMode ? "encrypted" : "clear-text") + " file is kept; with one, only a clear-text file goes");
            }
        // A configure that came in while a replacement was reopening is applied once that open settles: the file opened under
        // the old options is replaced under the new ones (a new key or mode), never kept under stale options.
        foreach (var savingOff in new[] { false, true })
            using (var folder = new Folder())
            {
                var encrypted = new IndexDbOptions { Mode = IndexDb.EncryptedMode, KeyCheckFor = id => [.. id] };
                using var host = await Hosted(folder, encrypted);
                var inOpen = new ManualResetEventSlim();
                var proceed = new ManualResetEventSlim();
                var opens = 0;
                host.WalAnswer = journal =>
                {
                    if (Interlocked.Increment(ref opens) == 1)
                    {
                        inOpen.Set();
                        proceed.Wait(TimeSpan.FromSeconds(30));
                    }
                    return journal;
                };
                var replacing = Task.Run(() => host.Replace(encrypted, IndexDbClose.MoveAside));
                var reached = inOpen.Wait(TimeSpan.FromSeconds(20));
                var wanted = savingOff ? new IndexDbOptions { Purpose = IndexDbPurpose.DeleteAll } : new IndexDbOptions { Mode = IndexDb.ClearTextMode, KeyCheckFor = id => [.. id, 1] };
                var during = host.Configure(folder.Path, wanted);
                proceed.Set();
                var after = await replacing.WaitAsync(TimeSpan.FromSeconds(20));
                if (savingOff)
                {
                    using var other = new IndexDbLock(folder.Path);
                    check(reached && during == IndexDbHostState.Replacing && after == IndexDbHostState.Off && host.Db is null
                        && !folder.Files.Any(name => name.StartsWith("index-", StringComparison.Ordinal) || name.StartsWith(IndexDbFiles.Damaged, StringComparison.Ordinal)) && other.TryAcquire(),
                        "saving turned off while a replacement reopens deletes the file it opened and the damaged copy, and lets go of the lock");
                }
                else
                {
                    var mode = host.Db is { } db ? db.Read(IndexDbPool.Interactive, slice =>
                    {
                        using var command = slice.Command("SELECT mode FROM meta");
                        return (long)command.ExecuteScalar()!;
                    }) : -1;
                    check(reached && during == IndexDbHostState.Replacing && after == IndexDbHostState.Open && mode == IndexDb.ClearTextMode,
                        "a mode or key change while a replacement reopens is applied to the file that opens: " + mode);
                }
            }
        // A file of another mode (or key) starts over at the next number, whose open deletes it.
        using (var folder = new Folder())
        {
            using (var host = await Hosted(folder, new IndexDbOptions { Mode = IndexDb.ClearTextMode, KeyCheckFor = id => [.. id] }))
                await InsertUnitAsync(host.Db!, 1, 1, 10);
            using var other = await Hosted(folder, new IndexDbOptions { Mode = IndexDb.EncryptedMode, KeyCheckFor = id => [.. id] });
            check(other.Db is { Number: 1 } db && Units(db) == 0 && !File.Exists(folder.File("index-0.db")) && !other.ReplacedDamaged,
                "a file of another mode is not opened: the store starts over at the next number, and the old file goes");
        }
        // A file of another schema version starts over too.
        using (var folder = new Folder())
        {
            using (var host = await Hosted(folder)) { }
            using (var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = folder.File("index-0.db"), Pooling = false }.ToString()))
            {
                connection.Open();
                using var command = connection.CreateCommand();
                command.CommandText = "UPDATE meta SET schema_version = schema_version + 50";
                command.ExecuteNonQuery();
            }
            using var other = await Hosted(folder);
            check(other.Db is { Number: 1 } && !File.Exists(folder.File("index-0.db")), "a file of another schema version starts over at the next number");
        }
        // A replace whose close passes its limit (a writer item still running): the store is given up for the session, a later
        // configure opens nothing, and the stuck file keeps the lock (its writer may still run).
        using (var folder = new Folder())
        {
            using var host = await Hosted(folder);
            // The product's limit, which the held writer item outlasts (the checks lengthen every host's, Program.cs).
            host.CloseLimit = IndexDb.ShutdownLimit;
            var heldLock = host.Lock;
            using var hold = new ManualResetEventSlim();
            using var running = new ManualResetEventSlim();
            var stuck = host.Db!.WriteAsync(IndexDbWork.Swap, _ => { running.Set(); hold.Wait(TimeSpan.FromSeconds(30)); return true; });
            running.Wait(TimeSpan.FromSeconds(10));
            var state = host.Replace(new IndexDbOptions(), IndexDbClose.Delete);
            var reconfigured = host.Configure(folder.Path, new IndexDbOptions());
            var waited = await host.WaitAsync();
            using var other = new IndexDbLock(folder.Path);
            check(state == IndexDbHostState.GivenUp && host.Terminal && reconfigured == IndexDbHostState.GivenUp && waited is null && host.Db is null && !other.TryAcquire()
                && !folder.Files.Any(name => name == "index-1.db"),
                "a replace whose close passes its limit gives the store up: nothing opens, a later configure opens nothing, and the stuck file keeps the lock");
            hold.Set();
            await stuck;
            heldLock?.Release();
        }
        // A cleanup purpose closes the store and lets go: the host is off, with no store file left.
        using (var folder = new Folder())
        {
            using var host = await Hosted(folder);
            await InsertUnitAsync(host.Db!, 1, 1, 10);
            var state = host.Replace(new IndexDbOptions { Purpose = IndexDbPurpose.DeleteAll }, IndexDbClose.Delete);
            check(state == IndexDbHostState.Off && host.Db is null && !folder.Files.Any(name => name.StartsWith("index-", StringComparison.Ordinal)) && host.Lock?.Held != true,
                "a replace into a store-less mode deletes the file, lets go of the lock and leaves the host off");
        }
    }

    /// <summary>The meta rows that hold an oversized value (<paramref name="huge"/>) run alone, in the SqliteMemory suite (in
    /// <see cref="OfflineSuites.Alone"/>): their bound on SQLite's peak reads its process-wide high-water mark, which another
    /// lane's SQLite work would raise. The rest run in the IndexDb suite, bounding only this thread's managed allocations.</summary>
    internal static async Task DamagedMeta(Action<bool, string> check, bool huge)
    {
        // A store id or key check that is not a blob of its size (a flipped serial type, a crafted file) is damage, replaced once,
        // rather than an open that fails the same way at every configure. One longer than it can be is never loaded (its bytes are
        // read first, so a text value that starts with a NUL, which length() counts as empty, is no way past).
        // Huge: the row holds an oversized value, whose read the native bound is there to catch.
        const int Oversized = IndexStoreChecks.OversizedValue;
        (string What, string Change, bool Huge)[] rows =
        [
            ("a key check stored as text", "UPDATE meta SET key_check = 'not a blob'", false), ("a short store id", "UPDATE meta SET store_id = x'0102'", false),
            ("an oversized key check", $"UPDATE meta SET key_check = zeroblob({Oversized})", true), ("an oversized store id stored as text from a NUL", $"UPDATE meta SET store_id = CAST(zeroblob({Oversized}) AS TEXT)", true),
            // The counter floor's numbers: SQLite sorts text and blobs above every integer, so a mistyped one would win the MAX.
            ("a counter stored as text", "UPDATE meta SET counter = 'x'", false), ("a counter stored as a blob", "UPDATE meta SET counter = x'01'", false),
            ("a counter stored as a fraction", "UPDATE meta SET counter = 1.5", false), ("a counter near the top of its range", "UPDATE meta SET counter = 9223372036854775000", false),
            ("a listing number stored as text", "UPDATE units SET listing_seq = 'x' || listing_seq", false), ("a generation stored as a blob", "UPDATE units SET generation = x'01'", false),
            ("a mark's number stored as a fraction", "UPDATE units SET last_mark = 0.5", false), ("a dropped number near the top of its range", "UPDATE units SET dropped_at = 9223372036854775000", false)
        ];
        var chosen = rows.Where(row => row.Huge == huge).ToArray();
        check(chosen.Length == (huge ? 2 : 10), "the damaged meta rows " + (huge ? "that hold oversized values run alone" : "that hold small values run in the lanes") + " (" + chosen.Length + ")");
        foreach (var (what, change, _) in chosen)
            using (var folder = new Folder())
            {
                var keyed = new IndexDbOptions { Mode = IndexDb.EncryptedMode, KeyCheckFor = id => [.. id] };
                using (var host = await Hosted(folder, keyed)) await InsertUnitAsync(host.Db!, 1, 1, 10);
                using (var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = folder.File("index-0.db"), Pooling = false }.ToString()))
                {
                    connection.Open();
                    using var command = connection.CreateCommand();
                    command.CommandText = change;
                    command.ExecuteNonQuery();
                }
                using var lockForOpen = new IndexDbLock(folder.Path);
                lockForOpen.TryAcquire();
                // The open runs on this thread: its managed allocations are measured, and SQLite's peak too for an oversized value (run
                // alone). Reading that value in either takes its whole size, so a bound of half sits far from both it and the open's own.
                IndexDbOpenResult direct = null!;
                void Open() => direct = IndexDb.Open(folder.Path, lockForOpen, new IndexCounter(), keyed);
                var allocated = huge ? IndexStoreChecks.Allocated(Open) : (Managed: IndexStoreChecks.ManagedAllocated(Open), Native: 0L);
                direct.Db?.Shutdown(Settle);
                lockForOpen.Release();
                using var reopened = await Hosted(folder, keyed);
                check(direct.Problem == IndexDbOpenProblem.Damaged && allocated.Managed < Oversized / 2 && allocated.Native < Oversized / 2 && reopened.Db is { Number: 1 } db && Units(db) == 0 && File.Exists(folder.File(IndexDbFiles.Damaged)),
                    "a meta row with " + what + " is damage, never loaded" + (huge ? " or read by SQLite" : "") + ": the file is moved aside and the next number opens (" + direct.Problem + ", " + allocated.Managed / 1024 + " KiB managed"
                    + (huge ? ", " + allocated.Native / 1024 + " KiB in SQLite)" : ")"));
            }
    }

    private static async Task Shutdown(Action<bool, string> check)
    {
        // Reader statements in flight are interrupted under their handle guards; queued marks commit; blocks queued after the
        // closing flag fail; the lock is released last. The endless reader would hold the close to its limit if the interrupt
        // failed, so a generous limit and a bound well under it check the interrupt without timing a starved runner against
        // the product's second (1,016 ms under offline-stress).
        using (var folder = new Folder())
        {
            var (storeLock, result) = OpenIn(folder);
            var db = Must(result);
            var endless = Task.Run(() => db.ReadAsync(IndexDbPool.Scan, slice =>
            {
                using var command = slice.Command("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT COUNT(*) FROM n");
                return command.ExecuteScalar();
            }));
            Until(() => db.ReadersInFlight == 1);
            var hold = new ManualResetEventSlim();
            var running = new ManualResetEventSlim();
            var busy = db.WriteAsync(IndexDbWork.Swap, _ => { running.Set(); Until(() => db.Closing); return true; });
            running.Wait(TimeSpan.FromSeconds(10));
            var mark = db.WriteAsync(IndexDbWork.Mark, writer => writer.Transaction(() => { InsertUnit(writer.Connection, 77, null, 0, listing: 77); return true; }));
            var blocks = db.WriteAsync(IndexDbWork.Blocks, writer => writer.Transaction(() => { InsertUnit(writer.Connection, 78, 1, 0); return true; }));
            // Uncheckpointed WAL content, so the close's checkpoint setting shows in the -wal file left behind.
            var watch = Stopwatch.StartNew();
            var released = db.Shutdown(Settle);
            var elapsed = watch.Elapsed;
            IndexDbException? interrupted = null;
            try { await endless.WaitAsync(TimeSpan.FromSeconds(10)); } catch (IndexDbException error) { interrupted = error; }
            IndexDbException? dropped = null;
            try { await blocks.WaitAsync(TimeSpan.FromSeconds(10)); } catch (IndexDbException error) { dropped = error; }
            check(released && elapsed < TimeSpan.FromSeconds(10) && interrupted?.Failure == IndexDbFailure.Closed && await busy && await mark && dropped?.Failure == IndexDbFailure.Closed && !storeLock.Held,
                "shutdown interrupts a reader statement in flight, lets the writer's item finish, commits queued marks, drops block writes and releases the lock (" + elapsed.TotalMilliseconds + " ms)");
            var wal = folder.File(IndexDbFiles.Database(db.Number) + "-wal");
            check(File.Exists(wal) && new FileInfo(wal).Length > 0, "every connection closes with checkpoint-on-close off, so the -wal is left for the next open to recover");
            check(db.Shutdown() && Throws(() => db.ReadAsync(IndexDbPool.Interactive, _ => 0)) && Throws(() => db.WriteAsync(IndexDbWork.Mark, _ => 0)), "shutdown is idempotent, and a closed store refuses reads and writes as values");
            using var next = new IndexDbLock(folder.Path);
            check(next.TryAcquire(), "the next backend takes the lock as soon as the old one let go");
            var reopened = Must(IndexDb.Open(folder.Path, next, new IndexCounter(), new IndexDbOptions()));
            var marked = await ScalarAsync(reopened, "SELECT COUNT(*) FROM units WHERE listing_seq = 77");
            var leaked = await ScalarAsync(reopened, "SELECT COUNT(*) FROM units WHERE generation = 1 AND id = x'" + string.Concat(Enumerable.Repeat("4e", 32)) + "'");
            reopened.Shutdown(Settle);
            check(marked == 1 && leaked == 0, "the next open recovers the -wal: the mark shutdown committed is there, the dropped block write is not");
        }

        // The closes above and below wait on Settle so a starved runner can't fail them: an interrupt that never comes still fails
        // (the close waits out Settle), but one that is merely slow is left to this bound on the only wait before the interrupts,
        // the writer's grace, which must leave most of the product's second over.
        check(IndexDb.WriterGrace * 2 <= IndexDb.ShutdownLimit, "the writer's grace takes at most half the product's shutdown limit, so the interrupts and closes that follow it fit in the rest");

        // The writer's transaction past its 250 ms grace is interrupted and rolled back; a checkpoint or vacuum item is
        // interrupted at once.
        foreach (var kind in new[] { IndexDbWork.Swap, IndexDbWork.Vacuum })
        {
            using var folder = new Folder();
            var (storeLock, result) = OpenIn(folder);
            var db = Must(result);
            var started = new ManualResetEventSlim();
            var watch = new Stopwatch();
            var running = db.WriteAsync(kind, writer => writer.Transaction(() =>
            {
                started.Set();
                watch.Start();
                using var command = writer.Command("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) INSERT INTO unit_use (unit, used_at) SELECT randomblob(32), i FROM n");
                return command.ExecuteNonQuery();
            }));
            started.Wait(TimeSpan.FromSeconds(10));
            var released = db.Shutdown(Settle);
            IndexDbException? failure = null;
            try { await running.WaitAsync(TimeSpan.FromSeconds(10)); } catch (IndexDbException error) { failure = error; }
            var ran = watch.Elapsed;
            check(released && failure?.Failure == IndexDbFailure.Interrupted && !storeLock.Held
                && (kind == IndexDbWork.Vacuum ? db.WriterInterrupted == "checkpoint or vacuum" : db.WriterInterrupted == "past the grace" && ran >= IndexDb.WriterGrace - TimeSpan.FromMilliseconds(50)),
                kind == IndexDbWork.Vacuum ? "a vacuum step is interrupted at once at shutdown (" + ran.TotalMilliseconds + " ms)" : "the writer's transaction gets its 250 ms grace, then is interrupted and rolls back (" + ran.TotalMilliseconds + " ms)");
            using var next = new IndexDbLock(folder.Path);
            next.TryAcquire();
            var reopened = Must(IndexDb.Open(folder.Path, next, new IndexCounter(), new IndexDbOptions()));
            var rows = await ScalarAsync(reopened, "SELECT COUNT(*) FROM unit_use");
            reopened.Shutdown(Settle);
            check(rows == 0, "the interrupted transaction rolled back, leaving nothing for the next open");
        }

        // Hold the writer through Shutdown so scheduling delays cannot change which finishes first.
        using (var folder = new Folder())
        {
            var (storeLock, result) = OpenIn(folder);
            var db = Must(result);
            using var hold = new ManualResetEventSlim();
            using var running = new ManualResetEventSlim();
            var stuck = db.WriteAsync(IndexDbWork.Swap, _ => { running.Set(); return hold.Wait(Settle); });
            bool resumed;
            try
            {
                check(running.Wait(Settle), "the writer entered the held item before shutdown");
                db.DeleteOnClose = true;
                var watch = Stopwatch.StartNew();
                var released = db.Shutdown(TimeSpan.FromMilliseconds(400));
                watch.Stop();
                // A starved process took 4,514 ms in offline stress. Still catch an extra five-second join after draining.
                check(watch.Elapsed < TimeSpan.FromSeconds(5), $"shutdown returns in under five seconds with a blocked writer ({watch.ElapsedMilliseconds} ms)");
                using var next = new IndexDbLock(folder.Path);
                check(!released && !stuck.IsCompleted && storeLock.Held && !next.TryAcquire()
                    && File.Exists(folder.File(IndexDbFiles.Database(db.Number + 1) + "-journal")),
                    "shutdown returns while the writer is blocked, keeps the file locked against another backend and leaves a pending Clear's marker");
            }
            finally
            {
                hold.Set();
                try { resumed = await stuck; }
                finally { storeLock.Release(); }
            }
            check(resumed, "the writer resumed on release, without reaching its safety timeout");
        }

        // A Clear pending at exit: queued marks are skipped (they belong to the file being deleted), and the file and its
        // sidecars are deleted only after every connection has closed.
        using (var folder = new Folder())
        {
            var (_, result) = OpenIn(folder);
            var db = Must(result);
            var hold = new ManualResetEventSlim();
            var running = new ManualResetEventSlim();
            var busy = db.WriteAsync(IndexDbWork.Swap, _ => { running.Set(); Until(() => db.Closing); return true; });
            running.Wait(TimeSpan.FromSeconds(10));
            var mark = db.WriteAsync(IndexDbWork.Mark, _ => true);
            db.DeleteOnClose = true;
            var released = db.Shutdown(Settle);
            IndexDbException? skipped = null;
            try { await mark.WaitAsync(TimeSpan.FromSeconds(10)); } catch (IndexDbException error) { skipped = error; }
            await busy;
            check(released && skipped?.Failure == IndexDbFailure.Closed && folder.Files.SequenceEqual([IndexDbLock.FileName]),
                "a pending Clear skips the queued marks and deletes the database, -wal and -shm after every connection closed, and the lock file stays: " + string.Join(",", folder.Files));
        }

        // A Clear whose database can't be deleted (another program has it open without delete sharing, which only Windows
        // enforces): its -wal stays with it, and the next open starts a new file above it instead of reopening the cleared store.
        if (OperatingSystem.IsWindows())
        {
            using var folder = new Folder();
            var (_, result) = OpenIn(folder);
            var db = Must(result);
            await InsertUnitAsync(db, 5, generation: 1, namesBytes: 1);
            var name = IndexDbFiles.Database(db.Number);
            bool released;
            using (new FileStream(folder.File(name), FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                db.DeleteOnClose = true;
                released = db.Shutdown(Settle);
            }
            var left = folder.Files.ToList();
            using var next = new IndexDbLock(folder.Path);
            next.TryAcquire();
            var reopened = IndexDb.Open(folder.Path, next, new IndexCounter(), new IndexDbOptions());
            reopened.Db?.Shutdown(Settle);
            check(released && left.Contains(name) && left.Contains(name + "-wal") && left.Contains(IndexDbFiles.Database(db.Number + 1) + "-journal")
                && reopened.Created && reopened.Number > db.Number + 1 && !File.Exists(folder.File(name)),
                "a Clear that can't delete its database keeps its -wal, and the next open makes a new file above it and removes it: " + string.Join(",", left) + " -> " + reopened.Number);
        }

        // Saving turned off while that file is still held: the store-less cleanup can't delete it either, and must leave a marker
        // above it, so turning saving back on starts a new file rather than adopting the one saving off was to delete.
        if (OperatingSystem.IsWindows())
        {
            using var folder = new Folder();
            var (_, result) = OpenIn(folder);
            var db = Must(result);
            await InsertUnitAsync(db, 5, generation: 1, namesBytes: 1);
            var name = IndexDbFiles.Database(db.Number);
            IndexDbOpenResult cleaned;
            using var next = new IndexDbLock(folder.Path);
            using (new FileStream(folder.File(name), FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                db.DeleteOnClose = true;
                db.Shutdown(Settle);
                next.TryAcquire();
                cleaned = IndexDb.Cleanup(folder.Path, next, IndexDbPurpose.DeleteAll, nativeReady: true);
            }
            var left = folder.Files.ToList();
            var reopened = IndexDb.Open(folder.Path, next, new IndexCounter(), new IndexDbOptions());
            reopened.Db?.Shutdown(Settle);
            check(cleaned.Problem == IndexDbOpenProblem.None && left.Contains(name) && reopened.Created && reopened.Number > db.Number,
                "a saving-off cleanup that can't delete the store file leaves a marker above it, so the next open makes a new file: " + string.Join(",", left) + " -> " + reopened.Number);
        }

        // A lower file that can't be deleted at open is tried again while the store is open, not only at the next open.
        if (OperatingSystem.IsWindows())
        {
            using var folder = new Folder();
            var (_, result) = OpenIn(folder);
            var db = Must(result);
            await InsertUnitAsync(db, 5, generation: 1, namesBytes: 1);
            var name = IndexDbFiles.Database(db.Number);
            using var next = new IndexDbLock(folder.Path);
            IndexDbOpenResult reopened;
            var stream = new FileStream(folder.File(name), FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            try
            {
                db.DeleteOnClose = true;
                db.Shutdown(Settle);
                next.TryAcquire();
                reopened = IndexDb.Open(folder.Path, next, new IndexCounter(), new IndexDbOptions { LeftoversEvery = TimeSpan.FromMilliseconds(20) });
            }
            finally { stream.Dispose(); }
            var gone = Until(() => !File.Exists(folder.File(name)));
            reopened.Db?.Shutdown(Settle);
            check(reopened.Db is not null && reopened.Number > db.Number && gone,
                "a lower file another program held at open is deleted by the open store's retry once it is let go");
        }
    }

    private static bool Throws(Func<Task> run)
    {
        try { run().GetAwaiter().GetResult(); return false; }
        catch (IndexDbException error) { return error.Failure == IndexDbFailure.Closed; }
    }

    // SqlService.BeginShutdown lets go of the store first (before requests are cancelled and anything drains).
    private static async Task ServiceShutdown(Action<bool, string> check)
    {
        using var folder = new Folder();
        var service = new SqlService();
        try
        {
            var host = service.Search.Store.Db;
            check(host.Configure(folder.Path, new IndexDbOptions()) == IndexDbHostState.Open, "the backend's store host opens a store when configured (T-1b configures it)");
            service.BeginShutdown();
            using var next = new IndexDbLock(folder.Path);
            check(host.State == IndexDbHostState.Off && next.TryAcquire(), "SqlService.BeginShutdown closes the store and releases its lock, so a restarted backend can open it");
        }
        finally { service.Dispose(); }
        await Task.CompletedTask;
    }

    // ---- Legacy userData/SearchIndex cleanup under IndexDbLock (be-search-index-2) ----

    private static void LegacyCleanup(Action<bool, string> check)
    {
        var keyBase64 = Convert.ToBase64String([.. Enumerable.Range(0, 32).Select(i => (byte)(i * 17 + 3))]);

        // 1. SameFolder & Absent: untouched.
        using (var active = new Folder())
        using (var legacy = new Folder())
        {
            File.WriteAllBytes(active.File("index-0.db"), [1, 2, 3]);
            check(IndexStore.CleanupLegacyFolder(active.Path, active.Path) == IndexStore.LegacyCleanupOutcome.SameFolder
                && File.Exists(active.File("index-0.db")),
                "legacy cleanup is a no-op when legacyFolder equals activeFolder");

            Directory.Delete(legacy.Path, recursive: true);
            check(IndexStore.CleanupLegacyFolder(legacy.Path, active.Path) == IndexStore.LegacyCleanupOutcome.Absent,
                "legacy cleanup returns Absent when the legacy folder does not exist");
        }

        // 2. Held IndexDbLock on legacy folder: returns Locked and leaves every file completely untouched (works on Windows, macOS, and Linux via real IndexDbLock).
        using (var active = new Folder())
        using (var legacy = new Folder())
        {
            File.WriteAllBytes(legacy.File("index-0.db"), [1, 2, 3]);
            File.WriteAllBytes(legacy.File("index-0.db-wal"), [4, 5]);
            File.WriteAllBytes(legacy.File("damaged-index.db"), [6]);
            using var held = new IndexDbLock(legacy.Path);
            var acquired = held.TryAcquire();
            var outcome = IndexStore.CleanupLegacyFolder(legacy.Path, active.Path);
            check(acquired && outcome == IndexStore.LegacyCleanupOutcome.Locked
                && legacy.Files.SequenceEqual(["damaged-index.db", "index-0.db", "index-0.db-wal", IndexDbLock.FileName]),
                "legacy cleanup refuses to touch a legacy folder whose IndexDbLock is held by another process: " + outcome + " / " + string.Join(",", legacy.Files));
            held.Release();

            // 3. Once released, foreign files and subdirectories are preserved while known index/damaged/legacy files are removed.
            File.WriteAllText(legacy.File("user-notes.txt"), "keep");
            Directory.CreateDirectory(System.IO.Path.Combine(legacy.Path, "subdir"));
            File.WriteAllText(System.IO.Path.Combine(legacy.Path, "subdir", "nested.txt"), "keep");
            File.WriteAllBytes(legacy.File("RF1234AB.TMP"), [7]);
            var partial = IndexStore.CleanupLegacyFolder(legacy.Path, active.Path);
            check(partial == IndexStore.LegacyCleanupOutcome.Partial
                && File.Exists(legacy.File("user-notes.txt"))
                && Directory.Exists(System.IO.Path.Combine(legacy.Path, "subdir"))
                && !File.Exists(legacy.File("index-0.db"))
                && !File.Exists(legacy.File("index-0.db-wal"))
                && !File.Exists(legacy.File("damaged-index.db"))
                && !File.Exists(legacy.File("RF1234AB.TMP")),
                "unlocked legacy cleanup deletes known store/damaged/legacy files and preserves foreign files and subdirectories: " + partial + " / " + string.Join(",", legacy.Files));

            // 4. Configure(..., LegacyFolder: ...) removes remaining known files and the empty legacy directory while opening the active store.
            File.Delete(legacy.File("user-notes.txt"));
            Directory.Delete(System.IO.Path.Combine(legacy.Path, "subdir"), recursive: true);
            File.WriteAllBytes(legacy.File("index-1.db"), [1]);
            File.WriteAllBytes(legacy.File("index-1.db-shm"), [2]);
            File.WriteAllBytes(legacy.File("index-1.db-journal"), [3]);
            using var store = new IndexStore();
            var status = store.Configure(new IndexStoreConfigureArgs("encrypted", active.Path, 64, keyBase64, LegacyFolder: legacy.Path));
            check(status.Mode == "encrypted" && !Directory.Exists(legacy.Path) && Directory.Exists(active.Path),
                "IndexStore.Configure cleans up an unlocked legacy folder completely and removes the empty directory");

            // 5. Invalid LegacyFolder (wrong leaf name, relative path, NUL, too long) is rejected with INVALID_PARAMS.
            var badLegacyRejected = true;
            foreach (var bad in new[] { "SearchIndex", System.IO.Path.Combine(active.Root, "NotSearchIndex"), active.Path + "\0", new string('x', IndexStoreLimits.FolderChars + 1) })
            {
                try
                {
                    store.Configure(new IndexStoreConfigureArgs("encrypted", active.Path, 64, keyBase64, LegacyFolder: bad));
                    badLegacyRejected = false;
                }
                catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { }
            }
            check(badLegacyRejected, "IndexStore.Configure rejects invalid LegacyFolder values with INVALID_PARAMS");
        }

        // 6. Symlinked legacy folder (and symlinked file inside legacy folder) are never followed or deleted.
        using (var active = new Folder())
        using (var parent = new Folder())
        {
            var realTarget = System.IO.Path.Combine(parent.Root, "outside-target");
            Directory.CreateDirectory(realTarget);
            File.WriteAllBytes(System.IO.Path.Combine(realTarget, "index-0.db"), [9, 9]);
            var linkedLegacy = System.IO.Path.Combine(parent.Root, "linked-home", IndexStoreLimits.FolderName);
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(linkedLegacy)!);
            var createdDirLink = false;
            try
            {
                Directory.CreateSymbolicLink(linkedLegacy, realTarget);
                createdDirLink = true;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or PlatformNotSupportedException) { }
            if (createdDirLink)
            {
                var outcome = IndexStore.CleanupLegacyFolder(linkedLegacy, active.Path);
                check(outcome == IndexStore.LegacyCleanupOutcome.Skipped && File.Exists(System.IO.Path.Combine(realTarget, "index-0.db")),
                    "legacy cleanup never follows or deletes a symlinked legacy folder: " + outcome);
            }

            // Symlinked file inside a real legacy folder is treated as foreign (not deleted, target untouched).
            using var legacy = new Folder();
            var targetFile = System.IO.Path.Combine(parent.Root, "external.db");
            File.WriteAllBytes(targetFile, [4, 2]);
            if (TryLink(legacy.File("index-0.db"), targetFile))
            {
                var outcome = IndexStore.CleanupLegacyFolder(legacy.Path, active.Path);
                check(outcome == IndexStore.LegacyCleanupOutcome.Partial && File.Exists(targetFile) && File.Exists(legacy.File("index-0.db")),
                    "legacy cleanup preserves symlinked entries inside the legacy folder and never touches their targets: " + outcome);
            }
        }
    }
}
