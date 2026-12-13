using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>The streaming Excel (.xlsx) export benchmark (tests/bench/xlsx.bench.ts runs it with
/// <see cref="Argument"/>): drives <see cref="ResultJobs.ExportAsync"/> over an in-memory <see cref="ResultStore"/>
/// of 300,000 × 10 mixed-type rows (int, nvarchar, decimal, datetime2(3), date, bit, nvarchar, float, varchar, bigint)
/// and reports median wall-clock time and allocated bytes per cell. Prints one JSON line per metric; measures only.</summary>
internal static class XlsxExportBench
{
    public const string Argument = "--xlsx-export-bench";

    private static readonly ResultColumn[] Columns =
    [
        new("id", "int", "text", Nullable: false),
        new("customer", "nvarchar(60)", "text"),
        new("amount", "decimal(18,2)", "text"),
        new("created_at", "datetime2(3)", "text", Scale: 3),
        new("order_date", "date", "text"),
        new("active", "bit", "text"),
        new("notes", "nvarchar(120)", "text"),
        new("ratio", "float", "text"),
        new("code", "varchar(20)", "text"),
        new("seq", "bigint", "text")
    ];

    public static async Task RunAsync(string[] args)
    {
        var rows = 300_000;
        var runs = 3;
        for (var i = 1; i < args.Length - 1; i++)
        {
            if (args[i] == "--rows") rows = int.Parse(args[i + 1], CultureInfo.InvariantCulture);
            if (args[i] == "--runs") runs = int.Parse(args[i + 1], CultureInfo.InvariantCulture);
        }

        var store = new ResultStore(2L << 30, 2L << 30);
        var wires = Enumerable.Repeat(WireKind.Text, Columns.Length).ToArray();
        var set = store.Open(store.BeginQuery("xlsx-bench"), 0, 1, 1, "rows", Columns, wires)
            ?? throw new InvalidOperationException("The fixture was not kept.");

        var baseDate = new DateTime(2024, 1, 1, 0, 0, 0, DateTimeKind.Unspecified);
        Span<char> scratch = stackalloc char[128];
        for (var r = 0; r < rows; r++)
        {
            set.CountRow();
            var b = set.BeginRow() ?? throw new InvalidOperationException("The budget is too small for this fixture.");
            b.EndFormatted(CellFormat.WriteInteger(b.BeginFormatted(), r + 1));

            if (r % 19 == 0) b.AppendNull();
            else
            {
                scratch.TryWrite(CultureInfo.InvariantCulture, $"Customer {r % 50000:D5} Northwind", out var len);
                b.AppendText(scratch[..len]);
            }

            scratch.TryWrite(CultureInfo.InvariantCulture, $"{(r % 100000) + 0.25m:F2}", out var decLen);
            b.AppendText(scratch[..decLen]);

            var dt = baseDate.AddSeconds(r * 7L).AddMilliseconds((r * 137) % 1000);
            b.EndFormatted(CellFormat.WriteDateTime2(b.BeginFormatted(), dt, 3));
            b.EndFormatted(CellFormat.WriteDate(b.BeginFormatted(), dt));

            b.AppendText((r & 1) == 0 ? "1" : "0");

            if (r % 11 == 0) b.AppendNull();
            else
            {
                scratch.TryWrite(CultureInfo.InvariantCulture, $"Order note #{r} priority={(r % 5) + 1} region-west", out var nLen);
                b.AppendText(scratch[..nLen]);
            }

            b.EndFormatted(CellFormat.WriteFloat(b.BeginFormatted(), (r % 1000) * 0.125 + 0.001));

            scratch.TryWrite(CultureInfo.InvariantCulture, $"ORD-{r % 9999:D4}", out var cLen);
            b.AppendText(scratch[..cLen]);

            b.EndFormatted(CellFormat.WriteInteger(b.BeginFormatted(), 10_000_000_000L + r));

            if (!set.TryCommitRow()) throw new InvalidOperationException("The budget is too small for this fixture.");
        }
        set.Complete();

        var jobs = new ResultJobs(store);
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-xlsx-bench-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var xlsxPath = Path.Combine(tempDir, "bench.xlsx");
            var csvPath = Path.Combine(tempDir, "bench.csv");

            // Warmup.
            await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, xlsxPath, "xlsx", true, "empty", Guid.NewGuid().ToString("N")), null);
            await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, csvPath, "csv", true, "empty", Guid.NewGuid().ToString("N")), null);

            var timesMs = new double[runs];
            var allocPerCell = new double[runs];
            var gen0s = new int[runs];
            var gen2s = new int[runs];
            long fileBytes = 0;
            var totalCells = (double)rows * Columns.Length;

            for (var i = 0; i < runs; i++)
            {
                GC.Collect();
                GC.WaitForPendingFinalizers();
                GC.Collect();
                var allocBefore = GC.GetTotalAllocatedBytes(true);
                var g0Before = GC.CollectionCount(0);
                var g2Before = GC.CollectionCount(2);
                var sw = Stopwatch.StartNew();
                var res = await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, xlsxPath, "xlsx", true, "empty", Guid.NewGuid().ToString("N")), null);
                sw.Stop();
                var allocDelta = GC.GetTotalAllocatedBytes(true) - allocBefore;
                if (res.Rows != rows) throw new InvalidOperationException($"Expected {rows} rows, got {res.Rows}.");
                timesMs[i] = sw.Elapsed.TotalMilliseconds;
                allocPerCell[i] = allocDelta / totalCells;
                gen0s[i] = GC.CollectionCount(0) - g0Before;
                gen2s[i] = GC.CollectionCount(2) - g2Before;
                fileBytes = res.Bytes;
            }

            // Reference CSV run for diagnostic context.
            GC.Collect();
            var csvAllocBefore = GC.GetTotalAllocatedBytes(true);
            var csvSw = Stopwatch.StartNew();
            await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, csvPath, "csv", true, "empty", Guid.NewGuid().ToString("N")), null);
            csvSw.Stop();
            var csvAlloc = GC.GetTotalAllocatedBytes(true) - csvAllocBefore;

            Array.Sort(timesMs);
            Array.Sort(allocPerCell);
            Array.Sort(gen0s);
            Array.Sort(gen2s);
            var mid = runs / 2;
            var medianMs = timesMs[mid];
            var medianAlloc = allocPerCell[mid];
            var rowsPerSec = rows / (medianMs / 1000.0);
            var detail = string.Create(CultureInfo.InvariantCulture,
                $"{rows:N0} × {Columns.Length} mixed rows → {fileBytes / 1e6:F1} MB .xlsx in {medianMs:F1} ms ({rowsPerSec:N0} rows/s), {medianAlloc:F2} B/cell ({medianAlloc * totalCells / 1e6:F1} MB total, {gen0s[mid]} gen0, {gen2s[mid]} gen2); CSV reference: {csvSw.Elapsed.TotalMilliseconds:F1} ms, {csvAlloc / 1e6:F1} MB");

            Print("node.xlsxExport.exportMs", medianMs, "ms", detail);
            Print("node.xlsxExport.allocatedBytesPerCell", medianAlloc, "B/cell", detail);
        }
        finally
        {
            store.Release(set.ResultId);
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static void Print(string id, double value, string unit, string detail) =>
        Console.WriteLine(JsonSerializer.Serialize(new { id, value = Math.Round(value, 2), unit, detail }));
}
