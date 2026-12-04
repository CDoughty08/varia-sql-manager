using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Disk-cache benchmarks (docs/search-index.md, Use and the sweep), run by hand:
/// <list type="number">
/// <item><b>Sweep &amp; vacuum on a 2 GiB store</b> with random 32-byte unit ids: single-tx SQL sweep latency, deferred batched
/// delete latency, <c>PRAGMA incremental_vacuum(128)</c> per-step and total latency, idle <c>wal_checkpoint(TRUNCATE)</c>, and
/// before/after stored, pages-in-use, database file, and WAL sizes.</item>
/// <item><b>Simulated day of churn</b> against the disk limit through <see cref="IndexStore"/>: peak and final stored bytes,
/// pages in use, database file size, and WAL size against the limit over 24 simulated hours of saves, uses, push-outs,
/// deferred deletes, incremental vacuums, and idle truncates.</item>
/// </list>
/// Prints one JSON line per benchmark; measures only, no checks.
/// <c>--index-cache-bench [folder] [sweepMiB] [churnLimitMiB]</c>.
/// </summary>
internal static class IndexCacheBench
{
    public const string Argument = "--index-cache-bench";
    private const int MiB = 1024 * 1024;

    public static async Task RunAsync(string[] args)
    {
        var root = args.Length > 1 && !string.IsNullOrWhiteSpace(args[1]) && args[1] != "-" ? Path.GetFullPath(args[1]) : Path.Combine(Path.GetTempPath(), "VariaCacheBench-" + Guid.NewGuid().ToString("N"));
        var sweepMiB = args.Length > 2 ? int.Parse(args[2], CultureInfo.InvariantCulture) : 2048;
        var churnLimitMiB = args.Length > 3 ? int.Parse(args[3], CultureInfo.InvariantCulture) : 128;

        Directory.CreateDirectory(root);
        try
        {
            await RunSweepAndVacuumAsync(Path.Combine(root, "SweepVacuum"), sweepMiB);
            await RunDayOfChurnAsync(Path.Combine(root, "DayChurn"), churnLimitMiB);
        }
        finally
        {
            Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
            try { Directory.Delete(root, recursive: true); } catch (IOException) { }
        }
    }

    private static async Task RunSweepAndVacuumAsync(string root, int targetMiB)
    {
        var folder = Path.Combine(root, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(folder);
        using var storeLock = new IndexDbLock(folder);
        if (!storeLock.TryAcquire()) throw new InvalidOperationException("lock");
        var result = IndexDb.Open(folder, storeLock, new IndexCounter(), new IndexDbOptions());
        var db = result.Db ?? throw new InvalidOperationException("open: " + result.Problem);
        try
        {
            const int BlocksPerUnit = 4;
            const int BlockBytes = 1 * MiB;
            const int NamesBytes = 16 * 1024;
            var unitCount = Math.Max(16, targetMiB / BlocksPerUnit);
            var scope = RandomNumberGenerator.GetBytes(32);
            var salt = RandomNumberGenerator.GetBytes(16);
            var header = RandomNumberGenerator.GetBytes(128);
            var partBlock = RandomNumberGenerator.GetBytes(BlockBytes);
            var namesBlock = RandomNumberGenerator.GetBytes(NamesBytes);
            var now = new DateTime(2026, 6, 15, 12, 0, 0, DateTimeKind.Utc).Ticks;
            var day = TimeSpan.FromDays(1).Ticks;

            var units = new List<(byte[] Id, long StoredBytes, bool Held)>(unitCount);
            var sw = Stopwatch.StartNew();
            for (var i = 0; i < unitCount; i++)
            {
                var id = RandomNumberGenerator.GetBytes(32);
                var held = i < unitCount / 4;
                // Quarter expired (>30d), quarter unheld LRU (1–15d), quarter unheld recent, quarter held.
                var ageTicks = i < unitCount / 4 ? TimeSpan.FromMinutes(30).Ticks
                    : i < unitCount / 2 ? (31L + (i % 10)) * day
                    : (1L + (i % 14)) * day;
                var usedAt = now - ageTicks;
                var stored = (long)BlocksPerUnit * BlockBytes + NamesBytes + header.Length;
                units.Add((id, stored, held));
                await db.WriteAsync(IndexDbWork.Blocks, writer => writer.Transaction(() =>
                {
                    using (var n = writer.Command(IndexDbSql.InsertNamesBlock))
                    {
                        n.Parameters.AddWithValue("@unit", id);
                        n.Parameters.AddWithValue("@generation", 1L);
                        n.Parameters.AddWithValue("@block", namesBlock);
                        n.ExecuteNonQuery();
                    }
                    for (var b = 0; b < BlocksPerUnit; b++)
                    {
                        using var p = writer.Command(IndexDbSql.InsertPart);
                        p.Parameters.AddWithValue("@unit", id);
                        p.Parameters.AddWithValue("@generation", 1L);
                        p.Parameters.AddWithValue("@section", 4L);
                        p.Parameters.AddWithValue("@number", (long)b);
                        p.Parameters.AddWithValue("@block", partBlock);
                        p.ExecuteNonQuery();
                    }
                    using (var u = writer.Command(IndexDbSql.Swap))
                    {
                        u.Parameters.AddWithValue("@id", id);
                        u.Parameters.AddWithValue("@scope", scope);
                        u.Parameters.AddWithValue("@generation", 1L);
                        u.Parameters.AddWithValue("@salt", salt);
                        u.Parameters.AddWithValue("@header", header);
                        u.Parameters.AddWithValue("@stored", stored);
                        u.Parameters.AddWithValue("@namesBytes", (long)NamesBytes);
                        u.Parameters.AddWithValue("@now", usedAt);
                        u.Parameters.AddWithValue("@listing", 1L);
                        u.Parameters.AddWithValue("@applied", 1L);
                        u.Parameters.AddWithValue("@mark", 0L);
                        u.Parameters.AddWithValue("@droppedAt", 0L);
                        u.Parameters.AddWithValue("@expected", DBNull.Value);
                        u.ExecuteNonQuery();
                    }
                    using (var use = writer.Command(IndexDbSql.Used))
                    {
                        use.Parameters.AddWithValue("@unit", id);
                        use.Parameters.AddWithValue("@at", usedAt);
                        use.ExecuteNonQuery();
                    }
                    writer.Wrote(stored);
                    return true;
                }));
            }
            var populateMs = sw.Elapsed.TotalMilliseconds;
            await TruncateNowAsync(db);
            var (prePages, preFree) = await db.ReadAsync(IndexDbPool.Background, s => s.PageStats());
            var (preDbBytes, preWalBytes) = FileSizes(db.Path);
            var preStored = units.Sum(u => u.StoredBytes);

            // 1. Single-tx SQL sweep removing expired (>30d) + pushing out unheld LRU until 50% of stored bytes are removed.
            var heldIds = units.Where(u => u.Held).Select(u => u.Id).ToList();
            var targetRemove = preStored / 2;
            var toDelete = new List<byte[]>();
            var expiredCount = 0;
            var pushedCount = 0;
            sw.Restart();
            await db.WriteAsync(IndexDbWork.Sweep, writer => writer.Transaction(() =>
            {
                using (var c = writer.Command(IndexDbSql.CreateHeldTemp)) c.ExecuteNonQuery();
                using (var clr = writer.Command(IndexDbSql.ClearHeldTemp)) clr.ExecuteNonQuery();
                using (var ins = writer.Command(IndexDbSql.InsertHeldTemp))
                {
                    var p = ins.Parameters.Add("@unit", Microsoft.Data.Sqlite.SqliteType.Blob);
                    foreach (var h in heldIds) { p.Value = h; ins.ExecuteNonQuery(); }
                }
                var removedBytes = 0L;
                var expiredIds = new List<(byte[] Id, long StoredBytes)>();
                using (var cmd = writer.Command(IndexDbSql.SweepExpired))
                {
                    cmd.Parameters.AddWithValue("@cutoff", now - TimeSpan.FromDays(30).Ticks);
                    cmd.Parameters.AddWithValue("@integer", IndexDbSql.IntegerType);
                    cmd.Parameters.AddWithValue("@mostId", 32L);
                    using var r = cmd.ExecuteReader();
                    while (r.Read()) expiredIds.Add(((byte[])r.GetValue(0), r.GetInt64(2)));
                }
                foreach (var (id, stored) in expiredIds)
                {
                    using (var du = writer.Command(IndexDbSql.DeleteUnitIf))
                    {
                        du.Parameters.AddWithValue("@id", id);
                        du.Parameters.AddWithValue("@replaced", 1L);
                        if (du.ExecuteNonQuery() != 1) continue;
                    }
                    using (var ds = writer.Command(IndexDbSql.DeleteUse))
                    {
                        ds.Parameters.AddWithValue("@id", id);
                        ds.ExecuteNonQuery();
                    }
                    toDelete.Add(id);
                    removedBytes += stored;
                    expiredCount++;
                }
                var pushIds = new List<(byte[] Id, long StoredBytes)>();
                using (var cmd = writer.Command(IndexDbSql.SweepUnheld))
                {
                    cmd.Parameters.AddWithValue("@integer", IndexDbSql.IntegerType);
                    cmd.Parameters.AddWithValue("@mostId", 32L);
                    using var r = cmd.ExecuteReader();
                    while (removedBytes < targetRemove && r.Read())
                    {
                        var id = (byte[])r.GetValue(0);
                        var stored = r.GetInt64(2);
                        pushIds.Add((id, stored));
                        removedBytes += stored;
                    }
                }
                foreach (var (id, _) in pushIds)
                {
                    using var push = writer.Command(IndexDbSql.PushOutUnit);
                    push.Parameters.AddWithValue("@id", id);
                    push.Parameters.AddWithValue("@replaced", 1L);
                    push.Parameters.AddWithValue("@now", now);
                    if (push.ExecuteNonQuery() == 1)
                    {
                        toDelete.Add(id);
                        pushedCount++;
                    }
                }
                using (var clr = writer.Command(IndexDbSql.ClearHeldTemp)) clr.ExecuteNonQuery();
                return true;
            }));
            var sweepTxMs = sw.Elapsed.TotalMilliseconds;

            // 2. Deferred batched deletes.
            var deleteStepMs = new List<double>(toDelete.Count);
            sw.Restart();
            foreach (var id in toDelete)
            {
                var stepSw = Stopwatch.StartNew();
                await db.WriteAsync(IndexDbWork.Delete, writer => writer.Transaction(() =>
                {
                    foreach (var sql in new[] { IndexDbSql.DeleteParts, IndexDbSql.DeleteChildNames, IndexDbSql.DeleteFilters, IndexDbSql.DeleteNamesBlock })
                    {
                        using var cmd = writer.Command(sql);
                        cmd.Parameters.AddWithValue("@unit", id);
                        cmd.Parameters.AddWithValue("@generation", 1L);
                        if (sql != IndexDbSql.DeleteNamesBlock) cmd.Parameters.AddWithValue("@count", (long)IndexStore.DeleteRows);
                        cmd.ExecuteNonQuery();
                    }
                    return true;
                }));
                deleteStepMs.Add(stepSw.Elapsed.TotalMilliseconds);
            }
            var deleteTotalMs = sw.Elapsed.TotalMilliseconds;
            var (postDelPages, postDelFree) = await db.ReadAsync(IndexDbPool.Background, s => s.PageStats());

            // 3. incremental_vacuum(128) steps until freelist_count == 0.
            var vacStepMs = new List<double>();
            sw.Restart();
            while (true)
            {
                var stepSw = Stopwatch.StartNew();
                var freeAfter = await db.WriteAsync(IndexDbWork.Vacuum, writer =>
                {
                    var (_, before) = writer.PageStats();
                    if (before <= 0) return 0L;
                    using var cmd = writer.Command(IndexDbSql.IncrementalVacuumStep);
                    cmd.ExecuteNonQuery();
                    var (_, after) = writer.PageStats();
                    var moved = Math.Max(0, before - after);
                    if (moved > 0) writer.VacuumPages(moved);
                    return after;
                });
                vacStepMs.Add(stepSw.Elapsed.TotalMilliseconds);
                if (freeAfter == 0) break;
            }
            var vacTotalMs = sw.Elapsed.TotalMilliseconds;

            // 4. Idle TRUNCATE checkpoint.
            sw.Restart();
            await TruncateNowAsync(db);
            var truncateMs = sw.Elapsed.TotalMilliseconds;
            var (finalPages, finalFree) = await db.ReadAsync(IndexDbPool.Background, s => s.PageStats());
            var (finalDbBytes, finalWalBytes) = FileSizes(db.Path);

            Console.WriteLine(JsonSerializer.Serialize(new
            {
                bench = "sweepAndVacuum",
                pageSize = db.PageSize,
                unitCount,
                heldUnits = heldIds.Count,
                populateMs = Round(populateMs),
                preStoredMiB = MiBOf(preStored),
                prePagesInUseMiB = MiBOf((prePages - preFree) * db.PageSize),
                preDbFileMiB = MiBOf(preDbBytes),
                preWalFileMiB = MiBOf(preWalBytes),
                expiredCount,
                pushedCount,
                sweepTxMs = Round(sweepTxMs),
                deleteBatches = deleteStepMs.Count,
                deleteP50Ms = Round(Percentile(deleteStepMs, 0.50)),
                deleteP95Ms = Round(Percentile(deleteStepMs, 0.95)),
                deleteMaxMs = Round(deleteStepMs.Count > 0 ? deleteStepMs.Max() : 0),
                deleteTotalMs = Round(deleteTotalMs),
                postDeletePagesInUseMiB = MiBOf((postDelPages - postDelFree) * db.PageSize),
                postDeleteFreelistMiB = MiBOf(postDelFree * db.PageSize),
                vacuumSteps = vacStepMs.Count,
                vacuumStepP50Ms = Round(Percentile(vacStepMs, 0.50)),
                vacuumStepP95Ms = Round(Percentile(vacStepMs, 0.95)),
                vacuumStepMaxMs = Round(vacStepMs.Count > 0 ? vacStepMs.Max() : 0),
                vacuumTotalMs = Round(vacTotalMs),
                truncateMs = Round(truncateMs),
                finalPagesInUseMiB = MiBOf((finalPages - finalFree) * db.PageSize),
                finalFreelistPages = finalFree,
                finalDbFileMiB = MiBOf(finalDbBytes),
                finalWalFileMiB = MiBOf(finalWalBytes)
            }));
        }
        finally { db.Shutdown(TimeSpan.FromSeconds(30)); }
    }

    private static async Task RunDayOfChurnAsync(string root, int limitMiB)
    {
        var folder = Path.Combine(root, IndexStoreLimits.FolderName);
        Directory.CreateDirectory(folder);
        var key = RandomNumberGenerator.GetBytes(32);
        var now = new DateTime(2026, 6, 15, 8, 0, 0, DateTimeKind.Utc);
        using var store = new IndexStore { Clock = () => now };
        store.Configure(new("encrypted", folder, Math.Max(IndexStoreLimits.MinDiskMiB, limitMiB), Convert.ToBase64String(key)));
        await store.Idle();
        var limitBytes = (long)limitMiB * MiB;
        store.LimitForChecks = limitBytes;

        var scope = IndexStoreScope.SqlServer("BENCH-SQL\\INST1", "sid:bench")!;
        var budget = new IndexBudget(1024L * MiB);
        var pool = new StringPool(budget);
        var conn = new ConnectionIndex(budget, pool: pool) { Sink = store.Sink(scope) };

        // Pre-build 8 reusable random-content unit payloads (~2 MiB each sealed, incompressible definitions) to simulate realistic saves quickly.
        var templates = Enumerable.Range(0, 8).Select(t =>
        {
            var rng = new Random(1000 + t);
            var objs = Enumerable.Range(0, 128).Select(i =>
            {
                var chars = new char[16 * 1024];
                for (var c = 0; c < chars.Length; c++) chars[c] = (char)rng.Next(33, 126);
                return new IndexedObject("procedure", "Stored Procedures", "dbo", $"Proc_{t}_{i}", Definition: new string(chars));
            }).ToArray();
            return ObjectTable.Of(objs);
        }).ToArray();

        long peakStored = 0, peakPagesInUse = 0, peakDbFile = 0, peakWalFile = 0, totalWritten = 0;
        var activeDbs = new Queue<string>();
        var sw = Stopwatch.StartNew();

        // Simulate 24 hours: 96 intervals x 15 minutes; 3 saves per interval (~6 MiB * 96 = ~576 MiB churn on a 128 MiB limit = ~4.5x turnover).
        const int Intervals = 96;
        const int SavesPerInterval = 3;
        var nextId = 0;
        for (var interval = 0; interval < Intervals; interval++)
        {
            now = now.AddMinutes(15);
            // Keep a rotating working set of 12 held databases; older ones are unheld (disconnected) and later new ones arrive.
            for (var s = 0; s < SavesPerInterval; s++)
            {
                var id = nextId++;
                // Half are fresh database names (new random 32-byte HMAC unit ids), half rewrite an active database.
                var dbName = (id % 2 == 0 || activeDbs.Count < 8) ? $"ChurnDb_{id:D5}" : activeDbs.ElementAt(id % activeDbs.Count);
                var table = templates[id % templates.Length];
                var charge = table.Count * IndexMemory.RecordBytes + table.Texts.Count * IndexMemory.SlotBytes;
                var read = new DatabaseIndex(dbName, table, charge, table.Count, 0) { Number = store.ReadNumber() };
                conn.Put(read);
                if (!activeDbs.Contains(dbName)) activeDbs.Enqueue(dbName);
                while (activeDbs.Count > 12)
                {
                    var drop = activeDbs.Dequeue();
                    conn.KeepWhere(d => d.Database != drop, gone: false);
                }
                totalWritten += 2L * MiB;
            }
            // Mark a hot subset used each interval.
            foreach (var hot in activeDbs.Take(4)) store.MarkUsed(scope, IndexUnitKind.Database, hot);
            if (interval % 2 == 0) store.FlushUses();
            await store.Idle();

            var st = store.Status!;
            var (dbBytes, walBytes) = store.Db.Db is { } openDb ? FileSizes(openDb.Path) : (0L, 0L);
            if (st.Bytes > peakStored) peakStored = st.Bytes;
            if ((st.PagesBytes ?? 0) > peakPagesInUse) peakPagesInUse = st.PagesBytes ?? 0;
            if (dbBytes > peakDbFile) peakDbFile = dbBytes;
            if (walBytes > peakWalFile) peakWalFile = walBytes;
        }

        // Let final deferred deletes, incremental vacuums, and idle TRUNCATE checkpoint settle.
        await store.Idle();
        if (store.Db.Db is { } finalDb)
        {
            finalDb.RequestTruncate();
            SpinWait.SpinUntil(() => finalDb.Truncates > 0 && FileSizes(finalDb.Path).Wal == 0, 10_000);
            await Task.Delay(50);
        }
        var finalStatus = store.Status!;
        var (finalDbFile, finalWalFile) = store.Db.Db is { } endDb ? FileSizes(endDb.Path) : (0L, 0L);
        var counts = store.Counts;
        var elapsedMs = sw.Elapsed.TotalMilliseconds;

        Console.WriteLine(JsonSerializer.Serialize(new
        {
            bench = "dayOfChurn",
            simulatedHours = 24,
            limitMiB,
            approxTurnoverMiB = MiBOf(totalWritten),
            elapsedMs = Round(elapsedMs),
            saved = counts.Saved,
            pushedOut = counts.PushedOut,
            expired = counts.Expired,
            refused = counts.Refused,
            sweeps = counts.Sweeps,
            vacuums = counts.Vacuums,
            truncates = store.Db.Db?.Truncates ?? 0,
            peakStoredMiB = MiBOf(peakStored),
            peakPagesInUseMiB = MiBOf(peakPagesInUse),
            peakDbFileMiB = MiBOf(peakDbFile),
            peakWalFileMiB = MiBOf(peakWalFile),
            finalUnits = finalStatus.Files,
            finalStoredMiB = MiBOf(finalStatus.Bytes),
            finalPagesInUseMiB = MiBOf(finalStatus.PagesBytes ?? 0),
            finalDbFileMiB = MiBOf(finalDbFile),
            finalWalFileMiB = MiBOf(finalWalFile),
            finalPagesPctOfLimit = Round(100.0 * (finalStatus.PagesBytes ?? 0) / limitBytes),
            finalDbPctOfLimit = Round(100.0 * finalDbFile / limitBytes)
        }));

        conn.Dispose();
    }

    private static Task TruncateNowAsync(IndexDb db) => db.WriteAsync(IndexDbWork.Checkpoint, writer =>
    {
        using var cmd = writer.Command(IndexDbSql.CheckpointTruncate);
        using var r = cmd.ExecuteReader();
        while (r.Read()) { }
        return true;
    });

    private static (long Db, long Wal) FileSizes(string path)
    {
        var db = File.Exists(path) ? new FileInfo(path).Length : 0L;
        var wal = File.Exists(path + "-wal") ? new FileInfo(path + "-wal").Length : 0L;
        return (db, wal);
    }

    private static double MiBOf(long bytes) => Math.Round(bytes / (double)MiB, 2);
    private static double Round(double value) => Math.Round(value, 2);
    private static double Percentile(List<double> values, double p)
    {
        if (values.Count == 0) return 0;
        var sorted = values.OrderBy(v => v).ToArray();
        var at = Math.Clamp((int)Math.Ceiling(p * sorted.Length) - 1, 0, sorted.Length - 1);
        return sorted[at];
    }
}
