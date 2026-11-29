using System.Diagnostics;
using System.Globalization;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>Run by hand with <see cref="Argument"/>, a server and a database (docs/object-search.md, Cost of the checks): the
/// object index's fingerprint (before and after K6–K8's hashes), its listing (K7's HASHBYTES), and K11's post-read check with
/// and without its DATALENGTH sums, whole and for a selective re-read, each run as the index runs it (in the database, under
/// READ COMMITTED). Prints each statement's first and median time; reads only catalog views; measures only.</summary>
internal static class IndexVerifyBench
{
    public const string Argument = "--index-verify-bench";

    public static void Run(string[] args)
    {
        var server = args.Length > 1 ? args[1] : "lpc:.";
        var database = args.Length > 2 ? args[2] : "VariaScratch_bench300k";
        var runs = args.Length > 3 ? int.Parse(args[3], CultureInfo.InvariantCulture) : 5;
        var builder = new SqlConnectionStringBuilder { DataSource = server, InitialCatalog = database, IntegratedSecurity = true, TrustServerCertificate = true, Encrypt = false, ApplicationName = "Varia index verify bench" };
        using var connection = new SqlConnection(builder.ConnectionString);
        connection.Open();
        var render = new SqlRender(ExplorerCatalog.MaxBand);
        var ids = new List<int>();
        using (var command = new SqlCommand("SELECT TOP (1000) o.object_id FROM sys.objects AS o WHERE o.type IN ('U', 'P', 'V') ORDER BY o.object_id DESC;", connection))
        using (var reader = command.ExecuteReader())
            while (reader.Read()) ids.Add(reader.GetInt32(0));
        string Ids(int count) => "[" + string.Join(",", ids.Take(count).Select(id => id.ToString(CultureInfo.InvariantCulture))) + "]";
        var committed = ObjectSearchSql.Prologue + ObjectSearchSql.Committed;
        var cases = new (string Name, string Sql, string? Ids)[]
        {
            ("fingerprint (today: 32-bit halves, BINARY_CHECKSUM statistics)", committed + ObjectSearchSql.Fingerprint(render), null),
            ("fingerprint (K6-K8: 8-byte hashes, owners, property, permissions)", committed + ObjectSearchSql.Fingerprint(render, serverScope: true), null),
            ("verify whole, counts", committed + ObjectSearchSql.Verify(render, true, true, only: false, lengths: false), null),
            ("verify whole, counts and lengths", committed + ObjectSearchSql.Verify(render, true, true, only: false, lengths: true), null),
            ("fingerprint + verify whole, counts", committed + ObjectSearchSql.Fingerprint(render, serverScope: true) + ObjectSearchSql.Verify(render, true, true, only: false, lengths: false), null),
            ("fingerprint + verify whole, counts and lengths", committed + ObjectSearchSql.Fingerprint(render, serverScope: true) + ObjectSearchSql.Verify(render, true, true, only: false, lengths: true), null),
            ("verify 100 ids, counts and lengths", committed + ObjectSearchSql.Verify(render, true, true, only: true, lengths: true), Ids(100)),
            ("verify 1000 ids, counts and lengths", committed + ObjectSearchSql.Verify(render, true, true, only: true, lengths: true), Ids(1000)),
            ("listing (today: BINARY_CHECKSUM)", ObjectSearchSql.Prologue + ObjectSearchSql.Listing, null),
            ("listing (K7: HASHBYTES once per row)", ObjectSearchSql.Prologue + ObjectSearchSql.HashedListing, null),
            ("resource fingerprint (today: CHECKSUM_AGG)", ObjectSearchSql.Prologue + ObjectSearchSql.ResourceFingerprint, null),
            ("resource fingerprint (K6: summed hashes)", ObjectSearchSql.Prologue + ObjectSearchSql.HashedResourceFingerprint, null),
        };
        Console.WriteLine("Index verify bench: " + database + ", " + runs + " runs each (first, then median of all)");
        foreach (var (name, sql, list) in cases)
        {
            var times = new List<double>();
            long rows = 0;
            for (var run = 0; run < runs; run++)
            {
                using var command = new SqlCommand(sql, connection) { CommandTimeout = 300 };
                if (list is not null) command.Parameters.Add(new SqlParameter("@ids", System.Data.SqlDbType.NVarChar, -1) { Value = list });
                var watch = Stopwatch.StartNew();
                using (var reader = command.ExecuteReader())
                {
                    rows = 0;
                    do { while (reader.Read()) rows++; } while (reader.NextResult());
                }
                times.Add(watch.Elapsed.TotalMilliseconds);
            }
            var sorted = times.Order().ToArray();
            Console.WriteLine(string.Create(CultureInfo.InvariantCulture, $"  {name}: first {times[0]:F0} ms, median {sorted[sorted.Length / 2]:F0} ms ({rows} rows)"));
        }
    }
}
