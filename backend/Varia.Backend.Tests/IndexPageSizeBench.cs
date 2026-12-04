using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// The store's page size (docs/search-index.md, Storage: one SQLite database), run by hand: at 4, 8, 16 and 32 KiB, a store holding about
/// 1.5 GiB of other sections in <c>parts</c> (1 MiB blocks of random bytes, as sealed blocks are), interleaved save by save
/// with one scope's Children range 1 in <c>unit_child_names</c>, then the child-name scan of that scope (keyset-paged over its
/// index, as a cold child search reads it), whole-unit block reads, and the WAL bytes one 30-second batch of <c>unit_use</c>
/// upserts writes. Run where Defender scans the folder (the profile's own drive). One JSON line per page size; measures only.
/// <c>--index-page-size-bench [folder] [partsMiB]</c>.
/// </summary>
internal static class IndexPageSizeBench
{
    public const string Argument = "--index-page-size-bench";
    private const int PartBytes = 1 << 20;
    private const int ChildBlockBytes = 64 << 10;
    private const int ChildUnits = 2_000;
    private const int UseRows = 5_000;
    private const int UseBatch = 500;

    // The scan reads a scope's range-1 blocks in the order of their index, a page of rows at a time.
    private const string ScanChildNames = """
        SELECT unit, generation, block_no, block FROM unit_child_names INDEXED BY unit_child_names_scope
        WHERE scope_hmac = @scope AND (unit, generation, block_no) > (@unit, @generation, @number)
        ORDER BY unit, generation, block_no LIMIT 64
        """;
    private const string ReadParts = "SELECT block FROM parts WHERE unit = @unit AND generation = @generation AND section = 4 ORDER BY block_no";
    private const string Truncate = "PRAGMA wal_checkpoint(TRUNCATE)";
    // The use batch's upsert without the store's guard (IndexDbSql.Used writes only units that have a row; this bench's ids have none).
    private const string UseUpsert = "INSERT INTO unit_use (unit, used_at) VALUES (@unit, @at) ON CONFLICT (unit) DO UPDATE SET used_at = MAX(unit_use.used_at, excluded.used_at)";

    public static async Task RunAsync(string[] args)
    {
        var root = args.Length > 1 ? args[1] : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "VariaPageSizeBench");
        var partsMiB = args.Length > 2 ? int.Parse(args[2], System.Globalization.CultureInfo.InvariantCulture) : 1536;
        foreach (var pageSize in new[] { 4096, 8192, 16384, 32768 })
        {
            var folder = Path.Combine(root, "SearchIndex-" + pageSize);
            if (Directory.Exists(folder)) Directory.Delete(folder, true);
            Directory.CreateDirectory(folder);
            try { await RunOneAsync(folder, pageSize, partsMiB); }
            finally { try { Directory.Delete(folder, true); } catch (IOException) { } }
        }
    }

    private static async Task RunOneAsync(string folder, int pageSize, int partsMiB)
    {
        using var storeLock = new IndexDbLock(folder);
        if (!storeLock.TryAcquire()) throw new InvalidOperationException("lock");
        var result = IndexDb.Open(folder, storeLock, new IndexCounter(), new IndexDbOptions { PageSize = pageSize });
        var db = result.Db ?? throw new InvalidOperationException("open: " + result.Problem);
        try
        {
            var scope = RandomNumberGenerator.GetBytes(32);
            var other = RandomNumberGenerator.GetBytes(32);
            var part = RandomNumberGenerator.GetBytes(PartBytes);
            var child = RandomNumberGenerator.GetBytes(ChildBlockBytes);
            // One "save" writes a big unit's parts in one scope and a small unit's child names in the scanned scope, so the
            // scanned rows end up spread through the file as real saves spread them.
            var bigUnits = Math.Max(1, partsMiB / 8);
            var unitIds = new List<byte[]>();
            var written = 0L;
            var watch = Stopwatch.StartNew();
            for (var at = 0; at < Math.Max(bigUnits, ChildUnits); at++)
            {
                var big = at < bigUnits ? RandomNumberGenerator.GetBytes(32) : null;
                var small = at < ChildUnits ? RandomNumberGenerator.GetBytes(32) : null;
                if (big is not null) unitIds.Add(big);
                written += await db.WriteAsync(IndexDbWork.Blocks, writer => writer.Transaction(() =>
                {
                    var bytes = 0L;
                    if (big is not null)
                        for (var number = 0; number < 8; number++)
                        {
                            using var insert = writer.Command(IndexDbSql.InsertPart);
                            insert.Parameters.AddWithValue("@unit", big);
                            insert.Parameters.AddWithValue("@generation", 1L);
                            insert.Parameters.AddWithValue("@section", 4);
                            insert.Parameters.AddWithValue("@number", number);
                            insert.Parameters.AddWithValue("@block", part);
                            insert.ExecuteNonQuery();
                            bytes += part.Length;
                        }
                    if (small is not null)
                    {
                        using var insert = writer.Command(IndexDbSql.InsertChildNames);
                        insert.Parameters.AddWithValue("@unit", small);
                        insert.Parameters.AddWithValue("@generation", 1L);
                        insert.Parameters.AddWithValue("@scope", scope);
                        insert.Parameters.AddWithValue("@number", 0);
                        insert.Parameters.AddWithValue("@block", child);
                        insert.ExecuteNonQuery();
                        bytes += child.Length;
                    }
                    writer.Wrote(bytes);
                    return bytes;
                }));
            }
            var writeSeconds = watch.Elapsed.TotalSeconds;
            GC.KeepAlive(other);

            // The child-name scan, twice: the first right after the writes, the second with whatever the OS cache kept.
            var scans = new List<double>();
            long scanned = 0;
            for (var pass = 0; pass < 2; pass++)
            {
                watch.Restart();
                scanned = 0;
                byte[] lastUnit = [];
                long lastGeneration = 0, lastNumber = -1;
                while (true)
                {
                    var (rows, bytes, unit, generation, number) = await db.ReadAsync(IndexDbPool.Background, slice =>
                    {
                        using var command = slice.Command(ScanChildNames);
                        command.Parameters.AddWithValue("@scope", scope);
                        command.Parameters.AddWithValue("@unit", lastUnit);
                        command.Parameters.AddWithValue("@generation", lastGeneration);
                        command.Parameters.AddWithValue("@number", lastNumber);
                        using var reader = command.ExecuteReader();
                        int count = 0; long total = 0; byte[] u = lastUnit; long g = lastGeneration, n = lastNumber;
                        while (reader.Read())
                        {
                            count++;
                            u = (byte[])reader.GetValue(0);
                            g = reader.GetInt64(1);
                            n = reader.GetInt64(2);
                            total += ((byte[])reader.GetValue(3)).Length;
                        }
                        return (count, total, u, g, n);
                    });
                    scanned += bytes;
                    if (rows == 0) break;
                    (lastUnit, lastGeneration, lastNumber) = (unit, generation, number);
                }
                scans.Add(watch.Elapsed.TotalMilliseconds);
            }

            // Whole-unit part loads: 32 big units' 8 MiB each.
            watch.Restart();
            var read = 0L;
            foreach (var unit in unitIds.Take(32))
                read += await db.ReadAsync(IndexDbPool.Interactive, slice =>
                {
                    using var command = slice.Command(ReadParts);
                    command.Parameters.AddWithValue("@unit", unit);
                    command.Parameters.AddWithValue("@generation", 1L);
                    using var reader = command.ExecuteReader();
                    var total = 0L;
                    while (reader.Read()) total += ((byte[])reader.GetValue(0)).Length;
                    return total;
                });
            var readSeconds = watch.Elapsed.TotalSeconds;

            // unit_use: the first batch inserts, the rest update; each batch's WAL bytes from a truncated WAL.
            var useIds = Enumerable.Range(0, UseRows).Select(_ => RandomNumberGenerator.GetBytes(32)).ToArray();
            var walBytes = new List<long>();
            for (var round = 0; round < 3; round++)
                for (var from = 0; from < UseRows; from += UseBatch)
                {
                    await db.WriteAsync(IndexDbWork.Use, writer => { using var command = writer.Command(Truncate); command.ExecuteNonQuery(); return true; });
                    var stamp = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + round;
                    var start = from;
                    await db.WriteAsync(IndexDbWork.Use, writer => writer.Transaction(() =>
                    {
                        for (var at = start; at < start + UseBatch; at++)
                        {
                            using var command = writer.Command(UseUpsert);
                            command.Parameters.AddWithValue("@unit", useIds[at]);
                            command.Parameters.AddWithValue("@at", stamp);
                            command.ExecuteNonQuery();
                        }
                        return true;
                    }));
                    if (round > 0) walBytes.Add(new FileInfo(db.Path + "-wal").Length);
                }
            const double MiB = 1024 * 1024;
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                pageKiB = pageSize / 1024,
                fileMiB = Math.Round(new FileInfo(db.Path).Length / MiB),
                writeMiBps = Math.Round(written / MiB / writeSeconds, 1),
                childScanMiB = Math.Round(scanned / MiB, 1),
                childScanMs = scans.Select(ms => Math.Round(ms)).ToArray(),
                partReadMiBps = Math.Round(read / MiB / readSeconds, 1),
                useBatchWalKiB = Math.Round(walBytes.Average() / 1024, 1),
                useBatchRows = UseBatch
            }));
        }
        finally { db.Shutdown(); }
    }
}
