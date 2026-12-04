using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// The build allowance's measurement (docs/search-index.md, Building inside the limit), run by hand against the 300k bench database (docs/testing.md): one
/// database read whole by the real <see cref="DatabaseReader"/>, at the default index memory limit and again at a limit it
/// can't reach, printing what the read charged at its peak and at the end, what it cut, and the process's peak working set,
/// beside D4's build allowance (<c>min(limit / 4, 256 MiB)</c>) and the read-alone ceiling (<c>min(limit / 2, limit</c> less
/// the interactive reserve and scratch<c>)</c>). One JSON line per limit; measures only.
/// <c>--index-allowance-bench server database</c> (Windows authentication).
/// </summary>
internal static class IndexAllowanceBench
{
    public const string Argument = "--index-allowance-bench";

    public static async Task RunAsync(string server, string database)
    {
        foreach (var mib in new[] { ObjectIndexLimits.DefaultMemoryMiB, 8_192 })
            await ReadAsync(server, database, mib * 1024L * 1024);
    }

    private static async Task ReadAsync(string server, string database, long limit)
    {
        GC.Collect(2, GCCollectionMode.Forced, true, true);
        var limits = new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare };
        var budget = new IndexBudget(limits.MemoryBytes);
        var pool = new StringPool(budget);
        var builder = new SqlConnectionStringBuilder { DataSource = server, InitialCatalog = database, IntegratedSecurity = true, TrustServerCertificate = true, ApplicationName = "Varia index allowance bench" };
        var peak = 0L;
        using var sampling = new CancellationTokenSource();
        // A bench's own sampler: the peak charge lives only while the read runs.
        var sampler = Task.Run(async () =>
        {
            while (!sampling.IsCancellationRequested)
            {
                peak = Math.Max(peak, budget.Used);
                try { await Task.Delay(5, sampling.Token); } catch (OperationCanceledException) { }
            }
        });
        var heapBefore = GC.GetTotalMemory(false);
        var watch = Stopwatch.StartNew();
        await using var connection = new SqlConnection(builder.ConnectionString);
        await connection.OpenAsync();
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        ObjectSearchService.InDatabase(command, database, true, ObjectSearchSql.Batch(new SqlRender(ExplorerCatalog.MaxBand), true, children: true));
        var reader = new DatabaseReader(database, limits, pool);
        var unit = await ObjectSearchService.ReadBatchAsync(command, rows => reader.ReadAsync(rows, true, CancellationToken.None, true), _ => { }, CancellationToken.None);
        watch.Stop();
        await sampling.CancelAsync();
        await sampler;
        peak = Math.Max(peak, budget.Used);
        var heapAfter = GC.GetTotalMemory(false);
        using var process = Process.GetCurrentProcess();
        process.Refresh();
        const long MiB = 1024 * 1024;
        var allowance = Math.Min(limit / 4, 256 * MiB);
        var reserve = Math.Min(32 * MiB, limit / 8);
        var scratch = Math.Min(16 * MiB, limit / 16);
        var alone = Math.Min(limit / 2, limit - reserve - scratch);
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            limitMiB = limit / MiB,
            fit = unit is not null,
            objects = unit?.Table.NamesCount,
            entries = unit?.Table.Count,
            unitMiB = unit is null ? (double?)null : Math.Round(unit.Bytes / (double)MiB, 1),
            peakChargedMiB = Math.Round(peak / (double)MiB, 1),
            endChargedMiB = Math.Round(budget.Used / (double)MiB, 1),
            cut = unit?.Cut,
            leftOut = unit?.LeftOut,
            modules = unit?.Modules,
            allowanceMiB = allowance / MiB,
            readAloneMiB = alone / MiB,
            peakWithinAllowance = peak <= allowance,
            peakWithinReadAlone = peak <= alone,
            heapGrowthMiB = Math.Round((heapAfter - heapBefore) / (double)MiB, 1),
            peakWorkingSetMiB = process.PeakWorkingSet64 / MiB,
            seconds = Math.Round(watch.Elapsed.TotalSeconds, 1)
        }));
        GC.KeepAlive(unit);
        GC.KeepAlive(pool);
    }
}
