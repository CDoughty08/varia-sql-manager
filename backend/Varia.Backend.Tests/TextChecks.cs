using System.Buffers;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Varia.Backend.Protocol;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>Offline checks of Copy and Save Results As: the golden text of tests/fixtures/results-text/cases.json (which
/// the TypeScript twin src/shared/results/text-writer.ts must also match), PageView against the independent PageReader, the copy estimate,
/// the copy stream and export file jobs, leases, FOR XML collection and the descriptor bounds.</summary>
internal static class TextChecks
{
    private const long End = ResultJobs.MaxSafeInteger;

    public static async Task RunAsync(Action<bool, string> check)
    {
        await Goldens(check);
        BigQueryInsertErrors(check);
        BinaryExportChunks(check);
        PageViews(check);
        await Estimates(check);
        await CopyStream(check);
        await ViewCopy(check);
        await ScatteredViewCopyAndExport(check);
        await CopyFormats(check);
        await Export(check);
        ForXml(check);
        XmlCells(check);
        Descriptors(check);
        Allocation(check);
    }

    private static void BigQueryInsertErrors(Action<bool, string> check)
    {
        foreach (var (type, value, cut) in new[]
        {
            ("ARRAY<INT64>", "[1]", true), ("JSON", "{}", true), ("STRUCT<x INT64…", "{}", false),
            ("ARRAY<STRING(2,1)>", "[]", false), ("ARRAY<NUMERIC(10,)>", "[]", false),
            ("ARRAY<INT64(2)>", "[]", false), ("ARRAY<BYTES(x)>", "[]", false),
            ("ARRAY<INT64>", "[\"0); SELECT 1\"]", false), ("ARRAY<STRING>; SELECT 1", "[]", false),
            ("STRUCT<a INT64>", "{\"b\":1}", false), ("RANGE<UNKNOWN>", "[1, 2)", false)
        })
        {
            var builder = new PageBuilder(1, [WireKind.Text]);
            builder.BeginRow();
            builder.AppendText(value, cut);
            builder.CommitRow();
            var page = PageView.Parse(builder.Seal(), 1);
            var writer = new ResultTextWriter(new ChunkedBuffer(256), TextOptions.Copy(true, false, "sqlInsert", "bigquery"),
                [new("ProblemColumn", type, "text")]);
            var refused = false;
            try
            {
                writer.Header([0]);
                writer.Row(page, 0, [0]);
            }
            catch (RequestException error)
            {
                refused = error.Code == "INVALID_PARAMS" && error.Message.Contains("ProblemColumn", StringComparison.Ordinal);
            }
            check(refused, "a malformed or truncated BigQuery INSERT value names its column");
        }
    }

    private static void BinaryExportChunks(Action<bool, string> check)
    {
        var bytes = new byte[32_766];
        new Random(1).NextBytes(bytes);
        var builder = new PageBuilder(1, [WireKind.Binary]);
        builder.BeginRow();
        builder.AppendBinary(bytes);
        builder.CommitRow();
        builder.BeginRow();
        builder.AppendBinary(bytes.AsSpan(0, 17));
        builder.CommitRow();
        var page = PageView.Parse(builder.Seal(), 1);
        var expected = "0x" + Convert.ToHexString(bytes) + "\n0x" + Convert.ToHexString(bytes.AsSpan(0, 17));
        foreach (var size in new[] { 3, 127, 4096, 65_536 })
        {
            var buffer = new ChunkedBuffer(size);
            var writer = new ResultTextWriter(buffer, TextOptions.Copy(false, false), [new("value", "varbinary(max)", "binary")]);
            writer.Row(page, 0, [0]);
            writer.Row(page, 1, [0]);
            var sparesBeforeSeal = buffer.Spare.Count;
            var chunks = new List<byte[]>();
            while (buffer.TryTake(out var full)) chunks.Add(full);
            var allFullBeforeSeal = chunks.All(chunk => chunk.Length == size);
            buffer.Seal();
            while (buffer.TryTake(out var tail)) chunks.Add(tail);
            var output = new List<byte>();
            foreach (var chunk in chunks) output.AddRange(chunk);
            check(Encoding.ASCII.GetString([.. output]) == expected && writer.Bytes == output.Count
                && sparesBeforeSeal == 0 && allFullBeforeSeal && chunks.Count == (output.Count + size - 1) / size,
                $"binary cells fill every {size}-byte chunk without premature short copies ({chunks.Count} chunks)");
        }
    }

    internal static WireKind WireOf(ResultColumn column) => column.Wire == "binary" ? WireKind.Binary : WireKind.Text;

    /// <summary>A stored set from cells as cases.json writes them, sealed every <paramref name="rowsPerPage"/> rows so the
    /// jobs cross page boundaries.</summary>
    private static ResultSetBuffer Build(ResultStore store, IReadOnlyList<ResultColumn> columns, IReadOnlyList<JsonElement[]> rows, int rowsPerPage = 2, bool complete = true)
    {
        var set = store.Open(store.BeginQuery(Guid.NewGuid().ToString()), 0, 1, 1, "rows", columns, [.. columns.Select(WireOf)]) ?? throw new InvalidOperationException("The set was not kept.");
        for (var r = 0; r < rows.Count; r++)
        {
            set.CountRow();
            var builder = set.BeginRow() ?? throw new InvalidOperationException("The row was not stored.");
            var truncated = 0;
            foreach (var cell in rows[r])
            {
                if (cell.ValueKind == JsonValueKind.Null) builder.AppendNull();
                else if (cell.ValueKind == JsonValueKind.String) builder.AppendText(cell.GetString());
                else if (cell.TryGetProperty("error", out _)) builder.AppendNull(error: true);
                else
                {
                    var cut = cell.TryGetProperty("truncated", out _);
                    if (cut) truncated++;
                    if (cell.TryGetProperty("hex", out var hex)) builder.AppendBinary(Convert.FromHexString(hex.GetString()!), cut);
                    else builder.AppendText(cell.GetProperty("text").GetString(), cut);
                }
            }
            set.TryCommitRow(truncated);
            if ((r + 1) % rowsPerPage == 0) set.Seal();
        }
        if (complete) set.Complete();
        else set.Seal();
        return set;
    }

    internal static ResultSetBuffer Synthetic(ResultStore store, string shape, long rows, bool complete = true)
    {
        var columns = SyntheticRows.Columns(shape);
        var set = store.Open(store.BeginQuery(Guid.NewGuid().ToString()), 0, 1, 1, "rows",
            [.. columns.Select(column => new ResultColumn(column.Name, column.DataType, column.Wire == WireKind.Text ? "text" : "binary", column.Role))], [.. columns.Select(column => column.Wire)])
            ?? throw new InvalidOperationException("The set was not kept.");
        for (long row = 0; row < rows; row++)
        {
            set.CountRow();
            var builder = set.BeginRow() ?? throw new InvalidOperationException("The row was not stored.");
            SyntheticRows.WriteCells(shape, row, builder);
            set.TryCommitRow();
        }
        if (complete) set.Complete();
        else set.Seal();
        return set;
    }

    internal sealed record CopyRun(byte[] Text, ResultsJobResult Result, List<byte[]> Chunks, List<JsonElement> Events);

    /// <summary>Runs results.copy as the host would, granting back what each DATA frame used unless told not to.</summary>
    /// <param name="chunks">Receives each DATA body as it is sent, for checks made while the copy waits.</param>
    internal static async Task<CopyRun> Copy(ResultJobs jobs, ResultsCopyArgs args, long credit = 16 * 1024 * 1024, bool grant = true, Action<RequestContext>? started = null, List<byte[]>? chunks = null)
    {
        chunks ??= [];
        var events = new List<JsonElement>();
        using var context = new RequestContext(1, "results.copy", RequestLane.Results, 0, credit,
            sendData: (owner, _, body) => { lock (chunks) chunks.Add(body); if (grant) owner.Grant((uint)body.Length); },
            sendEvent: (_, value, _) => { lock (events) events.Add(JsonSerializer.SerializeToElement(value, HostChecks.Json)); });
        var running = jobs.CopyAsync(args, context);
        started?.Invoke(context);
        var result = await running;
        lock (chunks) return new CopyRun([.. chunks.SelectMany(chunk => chunk)], result, [.. chunks], events);
    }

    private static CopyPartArgs Part(long first, long last, int firstColumn, int lastColumn) => new([[first, last]], [[firstColumn, lastColumn]]);

    private static CopyPartArgs PartOf(JsonElement part) => new(
        [.. part.GetProperty("rows").EnumerateArray().Select(range => new[] { range[0].GetInt64(), range[1].GetInt64() })],
        [.. part.GetProperty("columns").EnumerateArray().Select(range => new[] { range[0].GetInt32(), range[1].GetInt32() })]);

    private static string Show(string text) => JsonSerializer.Serialize(text.Length > 300 ? text[..300] + "…" : text);

    private static async Task Goldens(Action<bool, string> check)
    {
        using var fixture = JsonDocument.Parse(File.ReadAllText(Fixtures.Path("tests/fixtures/results-text/cases.json")));
        var failures = new List<string>();
        var count = 0;
        var transposed = 0;
        var folder = Directory.CreateTempSubdirectory("varia-text-");
        try
        {
            foreach (var item in fixture.RootElement.GetProperty("cases").EnumerateArray())
            {
                var store = new ResultStore(1L << 30, 1L << 29);
                var jobs = new ResultJobs(store);
                // A BigQuery column carries its sort kind, as BigQueryColumnPlan sets it; others take SQL Server's mapping of their type.
                var columns = item.GetProperty("columns").EnumerateArray().Select(column =>
                {
                    var described = new ResultColumn(column.GetProperty("name").GetString()!, column.GetProperty("dataType").GetString()!, column.GetProperty("wire").GetString()!);
                    return column.TryGetProperty("sortKind", out var kind) ? described with { SortKind = kind.GetString()! } : described;
                }).ToList();
                var rows = item.GetProperty("rows").EnumerateArray().Select(row => row.EnumerateArray().ToArray()).ToList();
                var set = Build(store, columns, rows);
                var name = item.GetProperty("name").GetString();
                foreach (var copy in item.GetProperty("copy").EnumerateArray())
                {
                    count++;
                    var format = copy.TryGetProperty("format", out var fmtProp) ? fmtProp.GetString() : null;
                    var dialect = copy.TryGetProperty("dialect", out var dialectProp) ? dialectProp.GetString() : null;
                    var tableName = copy.TryGetProperty("tableName", out var tableProp) ? tableProp.GetString() : null;
                    var distinct = copy.TryGetProperty("distinct", out var distinctProp) && distinctProp.GetBoolean();
                    var expectedNulls = copy.TryGetProperty("nullsOmitted", out var nullsProp) ? nullsProp.GetInt64() : 0;
                    var args = new ResultsCopyArgs(set.ResultId, [.. copy.GetProperty("parts").EnumerateArray().Select(PartOf)], copy.GetProperty("headers").GetBoolean(), copy.GetProperty("eol").GetString()!, ResultJobs.MaxCopyBytes,
                        Format: format, Dialect: dialect, TableName: tableName, Distinct: distinct, Transposed: Transposed(copy), HeaderColumn: HeaderColumn(copy));
                    var run = await Copy(jobs, args);
                    var expected = copy.GetProperty("expected").GetString()!;
                    var actual = Encoding.UTF8.GetString(run.Text);
                    if (Transposed(copy)) transposed++;
                    // The estimate that refuses a copy too large is never under the text for flattened/raw TSV, transposed as well.
                    var checkEstimate = format is null or "tsv" or "raw";
                    var estimate = checkEstimate ? ResultJobs.EstimateCopy(set, args.Parts, args.Headers, args.Eol == "crlf", args.Transposed, args.HeaderColumn) : run.Text.Length;
                    if (actual != expected || run.Result.Rows != copy.GetProperty("rows").GetInt64() || run.Result.TruncatedCells != copy.GetProperty("truncatedCells").GetInt64() || run.Result.Bytes != run.Text.Length || run.Result.Partial
                        || run.Result.Capped != Capped(copy) || (run.Result.NullsOmitted ?? 0) != expectedNulls || estimate < run.Text.Length)
                        failures.Add(name + " / copy " + copy.GetProperty("name").GetString() + ": " + Show(actual) + " (" + run.Result + ", estimate " + estimate + ")");
                }
                foreach (var save in item.GetProperty("save").EnumerateArray())
                {
                    count++;
                    var path = Path.Combine(folder.FullName, "golden-" + count + ".out");
                    var result = await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, path, save.GetProperty("format").GetString()!, save.GetProperty("headers").GetBoolean(), save.GetProperty("nullText").GetString()!, Guid.NewGuid().ToString("N"),
                        Transposed: Transposed(save), HeaderColumn: HeaderColumn(save)), null);
                    var bytes = File.ReadAllBytes(path);
                    var expected = Encoding.UTF8.GetBytes(save.GetProperty("expected").GetString()!);
                    if (Transposed(save)) transposed++;
                    if (!bytes.AsSpan().SequenceEqual(expected) || result.Rows != save.GetProperty("rows").GetInt64() || result.TruncatedCells != save.GetProperty("truncatedCells").GetInt64() || result.Bytes != bytes.Length || result.Capped != Capped(save))
                        failures.Add(name + " / save " + save.GetProperty("format").GetString() + ": " + Show(Encoding.UTF8.GetString(bytes)) + " (" + result + ")");
                }
                check(store.UsedBytes > 0 && set.Leases == 0, "jobs end their leases (" + name + ")");
            }
        }
        finally { folder.Delete(true); }
        check(count >= 15 && transposed >= 20 && failures.Count == 0, "Copy and Save write the golden text of every cases.json case (" + count + ", " + transposed + " transposed)" + (failures.Count == 0 ? "" : ": " + string.Join(" | ", failures)));

        static bool Transposed(JsonElement item) => item.TryGetProperty("transposed", out var value) && value.GetBoolean();
        static int? HeaderColumn(JsonElement item) => item.TryGetProperty("headerColumn", out var value) ? value.GetInt32() : null;
        static long Capped(JsonElement item) => item.TryGetProperty("capped", out var value) ? value.GetInt64() : 0;
    }

    /// <summary>PageView reads what PageReader (written independently, with every validity check) reads.</summary>
    private static void PageViews(Action<bool, string> check)
    {
        var mismatches = new List<string>();
        var pages = 0;
        void Compare(byte[] page, IReadOnlyList<WireKind> wires, string label)
        {
            pages++;
            var oracle = PageReader.Read(page, wires);
            var view = PageView.Parse(page, wires.Count);
            if (view.Rows != oracle.Rows.Length || view.FirstRow != oracle.FirstRow) { mismatches.Add(label + " header"); return; }
            for (var row = 0; row < view.Rows; row++)
                for (var column = 0; column < wires.Count; column++)
                {
                    var cell = oracle.Rows[row][column];
                    var span = view.Span(column, row);
                    var text = view.IsNull(column, row) ? null : view.Wire(column) == WireKind.Text ? Encoding.UTF8.GetString(span) : "0x" + Convert.ToHexString(span);
                    var flags = (view.IsNull(column, row) ? PageReader.Null : 0) | (view.IsTruncated(column, row) ? PageReader.Truncated : 0) | (view.IsError(column, row) ? PageReader.Error : 0);
                    if (text != cell.Text || flags != cell.Flags) { mismatches.Add(label + " r" + row + "c" + column); return; }
                }
            var nulls = 0;
            for (var column = 0; column < wires.Count; column++) nulls += view.NullCount(column, 0, view.Rows - 1);
            if (nulls != oracle.Rows.Sum(row => row.Count(cell => (cell.Flags & PageReader.Null) != 0))) mismatches.Add(label + " null count");
        }
        foreach (var name in new[] { "w1", "n1", "b1", "wide" })
        {
            using var described = JsonDocument.Parse(File.ReadAllText(Fixtures.Path("tests/fixtures/pages/" + name + ".json")));
            var wires = described.RootElement.GetProperty("columns").EnumerateArray().Select(column => column.GetProperty("wire").GetString() == "binary" ? WireKind.Binary : WireKind.Text).ToList();
            Compare(File.ReadAllBytes(Fixtures.Path("tests/fixtures/pages/" + name + ".page")), wires, name);
        }
        var random = new Random(20261009);
        string[] shapes = ["W1", "N1", "B1", "X1", "M1"];
        while (pages < 1004)
        {
            var shape = shapes[random.Next(shapes.Length)];
            var wires = SyntheticRows.Columns(shape).Select(column => column.Wire).ToList();
            foreach (var page in SyntheticRows.Pages(shape, (uint)random.Next(1, int.MaxValue), random.NextInt64(0, 5_000_000), random.Next(1, shape == "X1" ? 80 : 300)).Take(2))
                Compare(page, wires, shape);
        }
        check(mismatches.Count == 0, "PageView reads the golden pages and " + (pages - 4) + " synthetic pages exactly as the independent PageReader does" + (mismatches.Count == 0 ? "" : ": " + string.Join(", ", mismatches.Take(5))));
    }

    /// <summary>The estimate is an upper bound on the text Copy writes, so TOO_LARGE never refuses a copy that would fit.</summary>
    private static async Task Estimates(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var jobs = new ResultJobs(store);
        var sets = new[] { Synthetic(store, "N1", 3000), Synthetic(store, "W1", 3000) };
        var random = new Random(7);
        var below = new List<string>();
        long tightest = long.MaxValue;
        for (var i = 0; i < 1000; i++)
        {
            var set = sets[i % 2];
            var columns = set.Columns.Count;
            var parts = Enumerable.Range(0, random.Next(1, 4)).Select(_ =>
            {
                long row = random.Next(0, 200);
                var rows = new List<long[]>();
                for (var r = random.Next(1, 4); r > 0 && row < 3200; r--)
                {
                    var last = random.Next(4) == 0 ? End : row + random.Next(0, 1500);
                    rows.Add([row, last]);
                    if (last == End) break;
                    row = last + 1 + random.Next(0, 200);
                }
                var columnRanges = new List<int[]>();
                for (var c = random.Next(0, columns); c < columns && columnRanges.Count < 3;)
                {
                    var last = Math.Min(columns - 1, c + random.Next(0, 3));
                    columnRanges.Add([c, last]);
                    c = last + 1 + random.Next(0, 2);
                }
                return new CopyPartArgs([.. rows], [.. columnRanges]);
            }).ToArray();
            var headers = random.Next(2) == 0;
            var crlf = random.Next(2) == 0;
            var estimate = ResultJobs.EstimateCopy(set, parts, headers, crlf);
            var run = await Copy(jobs, new ResultsCopyArgs(set.ResultId, parts, headers, crlf ? "crlf" : "lf", ResultJobs.MaxCopyBytes));
            if (estimate < run.Text.Length) below.Add(i + ": " + estimate + " < " + run.Text.Length);
            if (run.Text.Length > 0) tightest = Math.Min(tightest, estimate * 100 / run.Text.Length);
        }
        check(below.Count == 0, "the copy estimate is at least the text written for 1,000 random part sets (tightest " + tightest + " %)" + (below.Count == 0 ? "" : ": " + string.Join(", ", below.Take(5))));
    }

    private static async Task CopyStream(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var jobs = new ResultJobs(store);
        var large = Synthetic(store, "W1", 60_000);
        var all = new ResultsCopyArgs(large.ResultId, [Part(0, End, 0, 7)], false, "lf", ResultJobs.MaxCopyBytes);
        var run = await Copy(jobs, all);
        var lines = Encoding.UTF8.GetString(run.Text).Split('\n');
        check(run.Chunks.Count > 4 && run.Chunks.All(chunk => chunk.Length <= ChunkedBuffer.DefaultSize) && run.Chunks.SkipLast(1).All(chunk => chunk.Length == ChunkedBuffer.DefaultSize)
            && lines.Length == 60_000 && lines[0].StartsWith("0\tCustomer 0000000000 GmbH\t") && run.Result is { Rows: 60_000, Partial: false } && run.Result.Bytes == run.Text.Length,
            "copy streams its text in DATA chunks of 1 MiB (" + run.Chunks.Count + " chunks for " + run.Text.Length / 1024 + " KiB)");
        // Credit: a stream sends while its credit is positive, so it overdraws by at most one chunk, then waits.
        RequestContext? waiting = null;
        var sent = new List<byte[]>();
        var stalled = Copy(jobs, all, credit: 64 * 1024, grant: false, started: context => waiting = context, chunks: sent);
        await Task.Delay(300);
        var early = stalled.IsCompleted;
        int sentEarly;
        lock (sent) sentEarly = sent.Count;
        waiting!.Grant(64 * 1024 * 1024);
        waiting.Grant(64 * 1024 * 1024);
        run = await stalled;
        check(!early && sentEarly == 1 && run.Result.Rows == 60_000, "copy waits for credit after overdrawing it by at most one chunk (" + sentEarly + " sent on 64 KiB)");
        check(run.Events.Count >= 1 && run.Events.All(item => item.GetProperty("type").GetString() == "job.progress" && item.GetProperty("rowsTotal").GetInt64() == 60_000
            && item.GetProperty("rowsDone").GetInt64() <= 60_000 && item.GetProperty("bytes").GetInt64() <= run.Text.Length), "a copy that runs past 250 ms reports job.progress against its total (" + run.Events.Count + " events)");

        string? Code(Func<Task> action)
        {
            try { action().GetAwaiter().GetResult(); return null; }
            catch (RequestException error) { return error.Code + ": " + error.Message; }
        }
        var tooLarge = Code(() => Copy(jobs, all with { MaxBytes = 1024 * 1024 }));
        check(tooLarge?.StartsWith("TOO_LARGE: The selection is too large to copy (") == true && tooLarge.Contains("the limit is 1 MB). Use Save Results As instead."),
            "a copy whose estimate is over the limit is refused before any DATA: " + tooLarge);

        // An open set is copied as far as it is stored; open-ended rows end at the rows available now.
        var open = Synthetic(store, "W1", 1000, complete: false);
        run = await Copy(jobs, new ResultsCopyArgs(open.ResultId, [Part(0, End, 0, 0)], true, "crlf", ResultJobs.MaxCopyBytes));
        check(run.Result is { Rows: 1000, Partial: true } && Encoding.UTF8.GetString(run.Text).Split("\r\n").Length == 1001, "copying a set still loading is partial and ends at its available rows");

        var invalid = new List<string?>
        {
            Code(() => Copy(jobs, all with { Parts = [] })),
            Code(() => Copy(jobs, all with { Parts = [new([[5, 4]], [[0, 0]])] })),
            Code(() => Copy(jobs, all with { Parts = [new([[0, 4], [3, 9]], [[0, 0]])] })),
            Code(() => Copy(jobs, all with { Parts = [Part(0, 1, 0, 8)] })),
            Code(() => Copy(jobs, all with { Parts = [new([[0, End + 1]], [[0, 0]])] })),
            Code(() => Copy(jobs, all with { Eol = "cr" })),
            Code(() => Copy(jobs, all with { MaxBytes = ResultJobs.MaxCopyBytes + 1 })),
            Code(() => Copy(jobs, all with { Format = "xml" })),
            Code(() => Copy(jobs, all with { ResultId = 999_999 }))
        };
        check(invalid.Take(8).All(code => code?.StartsWith("INVALID_PARAMS") == true) && invalid[8]?.StartsWith("RESULT_NOT_FOUND") == true,
            "copy rejects empty, reversed, overlapping and out-of-range ranges, a bad end of line, format or limit, and unknown results: " + string.Join(" | ", invalid));
        try { await jobs.CopyAsync(all, null); check(false, "a copy without a stream ran"); }
        catch (RequestException error) { check(error.Code == "INVALID_REQUEST", "copy is a stream request"); }

        // Cancel: the job stops at the next page and ends its lease.
        var cancelled = Copy(jobs, all, credit: 64 * 1024, grant: false, started: context => waiting = context);
        await Task.Delay(100);
        waiting!.Cancel(CancelReason.User);
        try { await cancelled; check(false, "a cancelled copy finished"); }
        catch (OperationCanceledException) { check(large.Leases == 0, "a cancelled copy stops and ends its lease"); }
    }

    /// <summary>Copy through a sorted packed view never pre-materialises the whole selection: CopyFloor refuses huge
    /// selections in O(1), over-limit copies stop at MaxBytes, under-limit copies build view pages once, and cancel
    /// stops promptly. Plain copies also stop Estimate early and respect cancellation.</summary>
    private static async Task ViewCopy(Action<bool, string> check)
    {
        // Enough rows for > ViewPages.UnpackTogether (64) packed base pages so early-exit skips later unpack groups too.
        const int rows = 90_000;
        var store = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.OnRequest };
        var set = Synthetic(store, "W1", rows);
        set.Pack();
        var basePages = set.SealedSnapshot().Length;
        // Reverse order walks every base page in reverse (two unpack groups: 64 pages then the rest).
        var order = new int[rows];
        for (var i = 0; i < rows; i++) order[i] = rows - 1 - i;
        var view = store.AddView(set, order, [new ViewKey(0, true, SortMode.Value)], false, true, 0, null)
            ?? throw new InvalidOperationException("The view was not added.");
        var usedBefore = store.UsedBytes;
        var jobs = new ResultJobs(store);
        var all = new ResultsCopyArgs(set.ResultId, [Part(0, End, 0, 7)], false, "lf", ResultJobs.MaxCopyBytes, ViewId: view.ViewId);

        // 1. Floor refusal: CopyFloor = 90,000 * 8 - 1 = 719,999 > 512 KiB -> O(1) refusal, 0 pages unpacked, 0 DATA.
        var unpackedBefore = store.PackingSnapshot().PagesUnpacked;
        var floorChunks = new List<byte[]>();
        string? floorError = null;
        try { await Copy(jobs, all with { MaxBytes = 512 * 1024 }, chunks: floorChunks); }
        catch (RequestException error) { floorError = error.Code + ": " + error.Message; }
        var floorUnpacked = store.PackingSnapshot().PagesUnpacked - unpackedBefore;
        check(floorError is not null && floorError.StartsWith("TOO_LARGE:") && floorError.Contains("more than") && floorChunks.Count == 0 && floorUnpacked == 0 && set.Leases == 0,
            $"sorted-view Copy over the separator floor fails TOO_LARGE in O(1) with 0 unpacks and 0 DATA ({floorUnpacked} unpacked, {floorChunks.Count} chunks): {floorError}");

        // 2. Under-limit sorted-view Copy builds view pages once (not twice for Estimate + WriteRows).
        // Compare against a single direct ViewPages.Stored() pass on the same packed view.
        unpackedBefore = store.PackingSnapshot().PagesUnpacked;
        var singlePassPages = 0;
        foreach (var _ in ViewPages.Stored(view, 0, rows)) singlePassPages++;
        var singlePassUnpacked = store.PackingSnapshot().PagesUnpacked - unpackedBefore;

        var copyPages = 0;
        var countingJobs = new ResultJobs(store) { AfterPage = () => copyPages++ };
        unpackedBefore = store.PackingSnapshot().PagesUnpacked;
        var fullRun = await Copy(countingJobs, all);
        var copyUnpacked = store.PackingSnapshot().PagesUnpacked - unpackedBefore;
        var firstLine = Encoding.UTF8.GetString(fullRun.Text, 0, Math.Min(fullRun.Text.Length, 128)).Split('\n')[0];
        check(fullRun.Result is { Rows: rows, Partial: false } && copyPages == singlePassPages && copyUnpacked == singlePassUnpacked
            && firstLine.StartsWith(order[0] + "\t", StringComparison.Ordinal) && set.Leases == 0 && store.UsedBytes == usedBefore,
            $"under-limit sorted-view Copy builds view pages once ({copyUnpacked} unpacked vs {singlePassUnpacked} single-pass, {copyPages} pages)");

        // 3. Over-limit sorted-view Copy past CopyFloor stops as soon as writer.Bytes > MaxBytes without building the rest.
        var midPages = 0;
        var midJobs = new ResultJobs(store) { AfterPage = () => midPages++ };
        unpackedBefore = store.PackingSnapshot().PagesUnpacked;
        string? midError = null;
        try { await Copy(midJobs, all with { MaxBytes = 1024 * 1024 }); }
        catch (RequestException error) { midError = error.Code + ": " + error.Message; }
        var midUnpacked = store.PackingSnapshot().PagesUnpacked - unpackedBefore;
        check(midError is not null && midError.StartsWith("TOO_LARGE:") && midPages < singlePassPages && midUnpacked < singlePassUnpacked && set.Leases == 0 && store.UsedBytes == usedBefore,
            $"sorted-view Copy stops early past MaxBytes without materialising remaining pages ({midPages}/{singlePassPages} pages, {midUnpacked}/{singlePassUnpacked} unpacked)");

        // 4. Cancelling a sorted-view Copy stops promptly and releases leases/working memory.
        unpackedBefore = store.PackingSnapshot().PagesUnpacked;
        using (var preCancelled = new RequestContext(1, "results.copy", RequestLane.Results, 0, 16 * 1024 * 1024, sendData: (_, _, _) => { }))
        {
            preCancelled.Cancel(CancelReason.User);
            try { await jobs.CopyAsync(all, preCancelled); check(false, "a pre-cancelled sorted-view copy finished"); }
            catch (OperationCanceledException) { }
        }
        var preCancelUnpacked = store.PackingSnapshot().PagesUnpacked - unpackedBefore;
        var cancelledPages = 0;
        using (var midCancel = new RequestContext(1, "results.copy", RequestLane.Results, 0, 16 * 1024 * 1024, sendData: (owner, _, body) => owner.Grant((uint)body.Length)))
        {
            var cancelJobs = new ResultJobs(store) { AfterPage = () => { if (++cancelledPages == 1) midCancel.Cancel(CancelReason.User); } };
            try { await cancelJobs.CopyAsync(all, midCancel); check(false, "a mid-stream cancelled sorted-view copy finished"); }
            catch (OperationCanceledException) { }
        }
        check(preCancelUnpacked == 0 && cancelledPages == 1 && set.Leases == 0 && store.UsedBytes == usedBefore,
            $"sorted-view Copy honours cancel before unpacking ({preCancelUnpacked} unpacked) and mid-stream ({cancelledPages}/{singlePassPages} pages)");

        // 5. Plain (non-view) Copy: Estimate stops early once total > MaxBytes and honours cancellation.
        // Single column (col 1, ~27 bytes/row -> ~2.4 MB total for 90,000 rows; CopyFloor = 89,999 bytes < 100 KiB).
        var plainCol = new ResultsCopyArgs(set.ResultId, [Part(0, End, 1, 1)], false, "lf", 100 * 1024);
        unpackedBefore = store.PackingSnapshot().PagesUnpacked;
        var plainChunks = new List<byte[]>();
        string? plainError = null;
        try { await Copy(jobs, plainCol, chunks: plainChunks); }
        catch (RequestException error) { plainError = error.Code + ": " + error.Message; }
        var plainUnpacked = store.PackingSnapshot().PagesUnpacked - unpackedBefore;
        check(plainError is not null && plainError.StartsWith("TOO_LARGE:") && plainChunks.Count == 0 && plainUnpacked > 0 && plainUnpacked < basePages && set.Leases == 0,
            $"plain Copy Estimate stops early past MaxBytes ({plainUnpacked}/{basePages} pages unpacked, 0 DATA): {plainError}");

        unpackedBefore = store.PackingSnapshot().PagesUnpacked;
        using (var cancelledPlain = new RequestContext(1, "results.copy", RequestLane.Results, 0, 16 * 1024 * 1024, sendData: (_, _, _) => { }))
        {
            cancelledPlain.Cancel(CancelReason.User);
            try { await jobs.CopyAsync(plainCol with { MaxBytes = ResultJobs.MaxCopyBytes }, cancelledPlain); check(false, "a pre-cancelled plain copy finished"); }
            catch (OperationCanceledException) { }
        }
        check(store.PackingSnapshot().PagesUnpacked - unpackedBefore == 0 && set.Leases == 0,
            "plain Copy Estimate honours cancellation before unpacking any page");
    }

    /// <summary>Scattered sorted-view Copy and Save over a packed result: tries TryUnpackAll when budget permits,
    /// falls back to the bounded-memory block-reordered base-page gather when budget is tight, preserves byte-for-byte
    /// parity (including NULLs, binary, truncated cells and float ExactValue), bounds working memory, and honours cancel.</summary>
    private static async Task ScatteredViewCopyAndExport(Action<bool, string> check)
    {
        // Enough rows for > ViewPages.UnpackTogether (64) packed base pages (~75-80 pages).
        const int rows = 90_000;
        // Stride 10,007 is coprime to 90,000, scattering adjacent view rows across all base pages.
        var scattered = new int[rows];
        for (var i = 0; i < rows; i++) scattered[i] = (int)((long)i * 10_007 % rows);
        var ascending = new int[rows];
        var reverse = new int[rows];
        for (var i = 0; i < rows; i++) { ascending[i] = i; reverse[i] = rows - 1 - i; }

        // Reference raw export in the scattered order.
        var rawStore = new ResultStore(1L << 30, 1L << 29);
        var rawSet = Synthetic(rawStore, "W1", rows);
        var rawView = rawStore.AddView(rawSet, scattered, [new ViewKey(0, false, SortMode.Value)], false, true, 0, null)!;
        var folder = Directory.CreateTempSubdirectory("varia-scattered-");
        try
        {
            var rawPath = Path.Combine(folder.FullName, "raw.csv");
            var rawJobs = new ResultJobs(rawStore);
            var rawExport = await rawJobs.ExportAsync(new ResultsExportArgs(rawSet.ResultId, rawPath, "csv", true, "NULL", Guid.NewGuid().ToString("N"), ViewId: rawView.ViewId), null);
            var expectedBytes = await File.ReadAllBytesAsync(rawPath);

            // 1. IsScattered detects scattered permutations over >64 packed pages, not ascending or reverse views.
            var roomStore = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.OnRequest };
            var roomSet = Synthetic(roomStore, "W1", rows);
            roomSet.Pack();
            var basePages = roomSet.SealedSnapshot().Length;
            using (roomSet.Pin())
            {
                var snap = roomSet.SealedSnapshot();
                var starts = snap.Select(p => p.FirstRow).ToArray();
                check(ViewPages.IsScattered(roomSet, snap, starts, scattered, 0, rows, out var packedCount, CancellationToken.None) && packedCount > ViewPages.UnpackTogether
                    && !ViewPages.IsScattered(roomSet, snap, starts, ascending, 0, rows, out _, CancellationToken.None)
                    && !ViewPages.IsScattered(roomSet, snap, starts, reverse, 0, rows, out _, CancellationToken.None),
                    $"ViewPages.IsScattered identifies scattered views over {packedCount} packed pages while leaving ascending and reverse views unflagged");
            }

            // 2. Room in budget: scattered ExportAsync unpacks whole in place (1x parallel unpack) with exact parity.
            var roomView = roomStore.AddView(roomSet, scattered, [new ViewKey(0, false, SortMode.Value)], false, true, 0, null)!;
            var unpackedBefore = roomStore.PackingSnapshot().PagesUnpacked;
            var roomPath = Path.Combine(folder.FullName, "room.csv");
            var roomExport = await new ResultJobs(roomStore).ExportAsync(new ResultsExportArgs(roomSet.ResultId, roomPath, "csv", true, "NULL", Guid.NewGuid().ToString("N"), ViewId: roomView.ViewId), null);
            var roomUnpacked = roomStore.PackingSnapshot().PagesUnpacked - unpackedBefore;
            var roomBytes = await File.ReadAllBytesAsync(roomPath);
            check(!roomSet.HasPacked && roomUnpacked <= basePages && roomExport.Rows == rawExport.Rows && roomBytes.AsSpan().SequenceEqual(expectedBytes) && roomSet.Leases == 0,
                $"scattered Export with budget room unpacks whole once ({roomUnpacked}/{basePages} pages) with byte-for-byte parity");

            // 3. Tight budget: TryUnpackAll is refused (not enough room to expand full raw bytes), so ExportAsync and
            // CopyAsync fall back to the bounded-memory block-reordered gather, keeping the result packed with exact parity
            // and drastically fewer page unpacks than 1-page-per-row.
            long packedUsed;
            long unpackNeed;
            var probeStore = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.OnRequest };
            var probeSet = Synthetic(probeStore, "W1", rows);
            probeSet.Pack();
            packedUsed = probeStore.UsedBytes;
            using (probeSet.Pin()) unpackNeed = probeSet.UnpackNeed();
            // Resize budget so packed result + view + ~4 MiB gather block fits, while full UnpackNeed does NOT fit.
            var viewBytes = 4L * rows + ResultStore.ViewOverhead;
            var tightCap = packedUsed + viewBytes + Math.Min(unpackNeed - (1L << 20), 6L << 20);
            probeStore.Resize(tightCap, tightCap);
            var tightView = probeStore.AddView(probeSet, scattered, [new ViewKey(0, false, SortMode.Value)], false, true, 0, null)!;
            var tightUsedBefore = probeStore.UsedBytes;
            unpackedBefore = probeStore.PackingSnapshot().PagesUnpacked;
            var tightPath = Path.Combine(folder.FullName, "tight.csv");
            var tightExport = await new ResultJobs(probeStore).ExportAsync(new ResultsExportArgs(probeSet.ResultId, tightPath, "csv", true, "NULL", Guid.NewGuid().ToString("N"), ViewId: tightView.ViewId), null);
            var tightUnpacked = probeStore.PackingSnapshot().PagesUnpacked - unpackedBefore;
            var tightBytes = await File.ReadAllBytesAsync(tightPath);
            // Without block gather, 90,000 scattered rows over ~75 pages unpacks ~15,000-80,000 pages; block gather walks each base page once per block (~2-8x basePages).
            check(probeSet.HasPacked && tightUnpacked <= 12L * basePages && tightExport.Rows == rawExport.Rows
                && tightBytes.AsSpan().SequenceEqual(expectedBytes) && probeSet.Leases == 0 && probeStore.UsedBytes == tightUsedBefore,
                $"tight-budget scattered Export uses block-reordered gather ({tightUnpacked} unpacks for {basePages} base pages), stays packed, returns all working memory, and matches raw byte-for-byte");

            // 4. Mid-gather cancellation on tight-budget scattered Copy stops promptly and releases all working memory + leases.
            var cancelPages = 0;
            using (var midCancel = new RequestContext(1, "results.copy", RequestLane.Results, 0, 16 * 1024 * 1024, sendData: (owner, _, body) => owner.Grant((uint)body.Length)))
            {
                var cancelJobs = new ResultJobs(probeStore) { AfterPage = () => { if (++cancelPages == 1) midCancel.Cancel(CancelReason.User); } };
                var copyArgs = new ResultsCopyArgs(probeSet.ResultId, [Part(0, End, 0, 7)], false, "lf", ResultJobs.MaxCopyBytes, ViewId: tightView.ViewId);
                try { await cancelJobs.CopyAsync(copyArgs, midCancel); check(false, "a mid-gather cancelled scattered copy finished"); }
                catch (OperationCanceledException) { }
            }
            check(cancelPages == 1 && probeSet.HasPacked && probeSet.Leases == 0 && probeStore.UsedBytes == tightUsedBefore,
                "mid-gather cancellation on a scattered packed view stops cleanly and releases lease and working memory");

            // 5. Mixed types (NULL, read-error NULL, binary, truncated text, float ExactValue, and >1 MiB outlier rows
            // exercising BlockGather.EmitRow's slotSlab < 0 fallback) through BlockGather match raw pages byte-for-byte.
            const int mixedRows = 20_000;
            ResultColumn[] mixedCols = [new("id", "int", "text", Nullable: false), new("f", "float", "text"), new("txt", "nvarchar(200)", "text"), new("bin", "varbinary(128)", "binary")];
            WireKind[] mixedWires = [WireKind.Text, WireKind.Text, WireKind.Text, WireKind.Binary];
            var mixedStore = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.OnRequest };
            var mixedBudget = mixedStore.BeginQuery("mixed-gather");
            var mixedSet = mixedStore.Open(mixedBudget, 0, 1, 1, "rows", mixedCols, mixedWires)!;
            var binPayload = new byte[96];
            for (var b = 0; b < binPayload.Length; b++) binPayload[b] = (byte)(b * 7 + 3);
            var pad = new string('p', 900);
            // Larger than GatherSlabBytes (1 MiB) so WriteToArena leaves slotSlab[slot] == -1 and EmitRow reads the base page directly.
            var outlierPad = new string('q', (1 << 20) + 1024);
            for (var r = 0; r < mixedRows; r++)
            {
                mixedSet.CountRow();
                var b = mixedSet.BeginRow()!;
                b.AppendText(r.ToString(System.Globalization.CultureInfo.InvariantCulture));
                if (r % 11 == 0) b.AppendNull();
                else if (r % 13 == 0) b.AppendNull(error: true);
                else b.AppendFloat(r % 2 == 0 ? 1.0 : BitConverter.Int64BitsToDouble(BitConverter.DoubleToInt64Bits(1.0) + 1));
                b.AppendText((r % 5_000 == 0 ? outlierPad : pad) + r, truncated: r % 7 == 0);
                if (r % 5 == 0) b.AppendNull(); else b.AppendBinary(binPayload, truncated: r % 9 == 0);
                mixedSet.TryCommitRow();
            }
            mixedSet.Complete();
            var mixedOrder = new int[mixedRows];
            for (var i = 0; i < mixedRows; i++) mixedOrder[i] = (int)((long)i * 3_001 % mixedRows);
            var mixedView = mixedStore.AddView(mixedSet, mixedOrder, [new ViewKey(0, false, SortMode.Value)], false, true, 0, null)!;
            var rawMixedPages = ViewPages.Stored(mixedView, 0, mixedRows, endOnRelease: false, allowUnpackAll: false).ToList();
            mixedSet.Pack();
            var packedMixedPages = ViewPages.Stored(mixedView, 0, mixedRows, endOnRelease: false, allowUnpackAll: false).ToList();
            var exactMatch = rawMixedPages.Count == packedMixedPages.Count;
            for (var p = 0; exactMatch && p < rawMixedPages.Count; p++)
            {
                exactMatch = rawMixedPages[p].FirstRow == packedMixedPages[p].FirstRow
                    && rawMixedPages[p].Rows == packedMixedPages[p].Rows
                    && rawMixedPages[p].Body().AsSpan().SequenceEqual(packedMixedPages[p].Body())
                    && FloatExactChecks.Entries(rawMixedPages[p], mixedCols.Length).SequenceEqual(FloatExactChecks.Entries(packedMixedPages[p], mixedCols.Length));
            }
            check(exactMatch && mixedSet.HasPacked && mixedSet.SealedSnapshot().Length > ViewPages.UnpackTogether,
                $"BlockGather preserves exact page bodies, float ExactValue sidecars and >1 MiB outlier rows across {mixedSet.SealedSnapshot().Length} packed pages");

            // 6. Step-down to MinGatherBlockBytes: when maxOutputBytes is between 2 MiB and 8 MiB (e.g. 3 MiB) and
            // free working memory is too small for the initial target (~2.4 MiB) but fits the 2 MiB floor (~1.22 MiB),
            // BlockGather steps down cleanly instead of giving up, and large maxOutputBytes never overflows UnpackNeed * 2.
            var stepUsedBefore = mixedStore.UsedBytes - mixedStore.PackingSnapshot().CacheBytes;
            mixedStore.Resize(mixedStore.UsedBytes + 1_800_000, mixedStore.UsedBytes + 1_800_000);
            unpackedBefore = mixedStore.PackingSnapshot().PagesUnpacked;
            var steppedPages = ViewPages.Stored(mixedView, 0, mixedRows, endOnRelease: false, allowUnpackAll: false, maxOutputBytes: 3_000_000).ToList();
            var steppedUnpacked = mixedStore.PackingSnapshot().PagesUnpacked - unpackedBefore;
            var steppedMatch = steppedPages.Count == rawMixedPages.Count
                && steppedPages.Zip(rawMixedPages, (a, b) => a.FirstRow == b.FirstRow && a.Rows == b.Rows && a.Body().AsSpan().SequenceEqual(b.Body())).All(ok => ok);
            var stepUsedAfter = mixedStore.UsedBytes - mixedStore.PackingSnapshot().CacheBytes;
            check(steppedMatch && mixedSet.HasPacked && steppedUnpacked <= 40L * mixedSet.SealedSnapshot().Length && stepUsedAfter == stepUsedBefore,
                $"BlockGather steps down to MinGatherBlockBytes when memory is tight ({steppedUnpacked} unpacks across {mixedSet.SealedSnapshot().Length} pages, match={steppedMatch}, used={stepUsedAfter}/{stepUsedBefore})");
            // Large maxOutputBytes (long.MaxValue) must not overflow the 2x budget check when TryUnpackAll is allowed.
            mixedStore.Resize(1L << 30, 1L << 29);
            var maxPages = ViewPages.Stored(mixedView, 0, mixedRows, endOnRelease: false, allowUnpackAll: true, maxOutputBytes: long.MaxValue).ToList();
            mixedStore.Release(mixedSet.ResultId);
            check(!mixedSet.HasPacked && maxPages.Count == rawMixedPages.Count && mixedStore.UsedBytes == 0,
                "scattered ViewPages.Stored() with long.MaxValue maxOutputBytes does not overflow and unpacks whole cleanly");
        }
        finally { try { folder.Delete(true); } catch (IOException) { } }
    }

    private static async Task Export(Action<bool, string> check)
    {
        var folder = Directory.CreateTempSubdirectory("varia-export-");
        try
        {
            var store = new ResultStore(1L << 30, 1L << 29);
            var jobs = new ResultJobs(store);
            var set = Synthetic(store, "W1", 1000);
            string[] Leftovers() => [.. Directory.GetFiles(folder.FullName, ".varia-*.tmp")];
            var target = Path.Combine(folder.FullName, "out.csv");
            File.WriteAllText(target, "old");
            var result = await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, target, "csv", true, "empty", Guid.NewGuid().ToString("N")), null);
            // ReadAllText would drop the BOM.
            var lines = Encoding.UTF8.GetString(File.ReadAllBytes(target)).Split("\r\n");
            check(result is { Rows: 1000, Partial: false } && lines.Length == 1002 && lines[0] == "\uFEFFid,name,created,amount,key,note,active,score" && lines[^1] == "" && Leftovers().Length == 0
                && result.Bytes == new FileInfo(target).Length, "export writes a temporary file and renames it over the target (" + result.Bytes + " bytes)");
            if (!OperatingSystem.IsWindows())
            {
                // A replaced file keeps its permissions, private or group-writable, whatever the umask; a new one gets the default.
                var modes = new List<string>();
                foreach (var mode in new[] { UnixFileMode.UserRead | UnixFileMode.UserWrite, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead | UnixFileMode.GroupWrite })
                {
                    File.SetUnixFileMode(target, mode);
                    await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, target, "csv", true, "empty", Guid.NewGuid().ToString("N")), null);
                    modes.Add(Convert.ToString((int)File.GetUnixFileMode(target), 8));
                }
                var fresh = Path.Combine(folder.FullName, "fresh.csv");
                await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, fresh, "csv", true, "empty", Guid.NewGuid().ToString("N")), null);
                var freshMode = File.GetUnixFileMode(fresh);
                File.Delete(fresh);
                check(modes.SequenceEqual(["600", "660"]) && (freshMode & UnixFileMode.UserRead) != 0 && Leftovers().Length == 0,
                    "an export over an existing file keeps its permissions (" + string.Join(", ", modes) + "), and a new file gets the default (" + Convert.ToString((int)freshMode, 8) + ")");
                // A symbolic link to a private file is replaced by a file no more readable than the one it pointed to.
                var hidden = Path.Combine(folder.FullName, "private.csv");
                var link = Path.Combine(folder.FullName, "link.csv");
                File.WriteAllText(hidden, "private");
                File.SetUnixFileMode(hidden, UnixFileMode.UserRead | UnixFileMode.UserWrite);
                File.CreateSymbolicLink(link, hidden);
                await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, link, "csv", true, "empty", Guid.NewGuid().ToString("N")), null);
                var linkInfo = new FileInfo(link);
                var linkMode = File.GetUnixFileMode(link);
                check(linkInfo.LinkTarget is null && linkInfo.Length == result.Bytes && File.ReadAllText(hidden) == "private" && linkMode == (UnixFileMode.UserRead | UnixFileMode.UserWrite),
                    "an export over a link to a private file replaces the link with a file as private (" + Convert.ToString((int)linkMode, 8) + ")");
                File.Delete(link);
                File.Delete(hidden);
            }

            // The temporary file has the name main chose, so main can remove it if the backend dies while writing.
            var named = Guid.NewGuid().ToString("N");
            var seenName = false;
            var naming = new ResultJobs(store) { AfterPage = () => seenName = File.Exists(Path.Combine(folder.FullName, ".varia-" + named + ".tmp")) };
            await naming.ExportAsync(new ResultsExportArgs(set.ResultId, target, "csv", true, "empty", named), null);
            check(seenName && Leftovers().Length == 0, "an export writes .varia-{temporaryId}.tmp beside the target, then renames it");

            // ReplaceFile (Windows) keeps a backup until the replace succeeds: a failure leaves the old file or puts the new one in place.
            var replaced = Path.Combine(folder.FullName, "replaced.csv");
            var fresher = Path.Combine(folder.FullName, ".varia-new.tmp");
            var backup = Path.Combine(folder.FullName, ".varia-new.bak");
            string Outcome(Action<string, string, string?, bool> replace)
            {
                File.WriteAllText(replaced, "old");
                File.WriteAllText(fresher, "new");
                string? failure = null;
                try { ResultJobs.ReplaceFile(fresher, replaced, backup, replace); } catch (IOException) { failure = "failed"; }
                var outcome = (failure ?? "ok") + ":" + (File.Exists(replaced) ? File.ReadAllText(replaced) : "none") + ":" + (File.Exists(backup) ? "backup" : "") + (File.Exists(fresher) ? "temporary" : "");
                File.Delete(fresher);
                File.Delete(backup);
                return outcome;
            }
            var outcomes = new[]
            {
                Outcome((source, path, copy, _) => { File.Move(path, copy!); File.Move(source, path); }),
                // ERROR_UNABLE_TO_REMOVE_REPLACED: nothing moved.
                Outcome((_, _, _, _) => throw new IOException("1175")),
                // ERROR_UNABLE_TO_MOVE_REPLACEMENT_2: the original went to the backup name, the new file stayed put.
                Outcome((_, path, copy, _) => { File.Move(path, copy!); throw new IOException("1177"); }),
                // The same, and the new file cannot be moved either: the original comes back.
                Outcome((source, path, copy, _) => { File.Move(path, copy!); File.Delete(source); throw new IOException("1177"); })
            };
            check(outcomes.SequenceEqual(["ok:new:", "failed:old:temporary", "ok:new:", "failed:old:"]),
                "a replace that fails keeps the old file or puts the new one in place, never neither: " + string.Join(", ", outcomes));
            // Without the right to set permissions (a share granted Change), keeping the old file's ACLs must not fail the save.
            bool? ignoresMetadataErrors = null;
            Outcome((source, path, copy, ignore) => { ignoresMetadataErrors = ignore; File.Move(path, copy!); File.Move(source, path); });
            check(ignoresMetadataErrors == true, "ReplaceFile asks File.Replace to ignore ACL merge errors");

            string? Code(ResultsExportArgs args, RequestContext? context = null)
            {
                try { jobs.ExportAsync(args, context).GetAwaiter().GetResult(); return null; }
                catch (RequestException error) { return error.Code + ":" + error.Message; }
            }
            var args = new ResultsExportArgs(set.ResultId, target, "tsv", true, "NULL", Guid.NewGuid().ToString("N"));
            var codes = new[]
            {
                Code(args with { Path = "relative.csv" }), Code(args with { Path = Path.Combine(folder.FullName, "nul\0.csv") }), Code(args with { Path = @"\\.\pipe\x" }),
                Code(args with { Path = @"\\?\C:\x.csv" }), Code(args with { Path = "//./pipe/x" }), Code(args with { Path = new string('a', 32_768) }),
                Code(args with { Format = "xml" }), Code(args with { NullText = "null" })
            };
            check(codes.All(code => code == "INVALID_PARAMS:The export request is invalid."), "export rejects relative, NUL, device and extended paths, unknown formats and NULL texts: " + string.Join(" | ", codes));
            var missing = Code(args with { Path = Path.Combine(folder.FullName, "missing", "x.csv") });
            var directory = Code(args with { Path = folder.FullName });
            check(missing == "EXPORT_FAILED:NOT_FOUND" && directory == "EXPORT_FAILED:IS_DIRECTORY" && Leftovers().Length == 0,
                "a missing folder and a folder target fail with one token each, never a path: " + missing + ", " + directory);
            var open = Synthetic(store, "W1", 10, complete: false);
            check(Code(args with { ResultId = open.ResultId }) == "RESULT_OPEN:Save the results after this result set finishes loading." && open.Leases == 0,
                "exporting a set still loading is refused (RESULT_OPEN)");

            // Cancel mid-write: the temporary file is removed and an existing target is left as it was.
            var big = Synthetic(store, "W1", 300_000);
            File.WriteAllText(target, "old");
            RequestContext? exportContext = null;
            var pagesWritten = 0;
            var temporarySeen = false;
            var cancelling = new ResultJobs(store) { AfterPage = () => { if (++pagesWritten == 3) { temporarySeen = Leftovers().Length == 1; exportContext!.Cancel(CancelReason.User); } } };
            using (var context = exportContext = new RequestContext(2, "results.export", RequestLane.Results, 0))
            {
                var stopped = false;
                try { await cancelling.ExportAsync(new ResultsExportArgs(big.ResultId, target, "json", false, "NULL", Guid.NewGuid().ToString("N")), context); } catch (OperationCanceledException) { stopped = true; }
                check(stopped && temporarySeen && pagesWritten == 3 && File.ReadAllText(target) == "old" && Leftovers().Length == 0 && big.Leases == 0,
                    "an export cancelled mid-write removes its temporary file and leaves the target untouched");
            }

            // A release during an export takes effect when it ends: the file is complete and the memory comes back.
            var json = Path.Combine(folder.FullName, "all.json");
            var released = false;
            long during = 0;
            var releasing = new ResultJobs(store) { AfterPage = () => { if (!released) { released = store.Release(big.ResultId); during = store.UsedBytes; } } };
            var watch = Stopwatch.StartNew();
            result = await releasing.ExportAsync(new ResultsExportArgs(big.ResultId, json, "json", true, "NULL", Guid.NewGuid().ToString("N")), null);
            var seconds = watch.Elapsed.TotalSeconds;
            using (var document = JsonDocument.Parse(File.ReadAllBytes(json)))
                check(released && during > 0 && result.Rows == 300_000 && document.RootElement.GetArrayLength() == 300_000 && big.Leases == 0 && store.Find(big.ResultId) is null,
                    "an export leases its result: released while it runs, it still writes every row (" + result.Bytes / 1048576 + " MB in " + seconds.ToString("0.00", System.Globalization.CultureInfo.InvariantCulture) + " s)");
            store.Release(set.ResultId);
            store.Release(open.ResultId);
            check(store.UsedBytes == 0, "once the export ends, the released result's memory is returned");

            // A folder the process may not write: ACCESS, and nothing left behind (root bypasses permissions, so it is skipped).
            if (!OperatingSystem.IsWindows())
            {
                var locked = Directory.CreateDirectory(Path.Combine(folder.FullName, "locked"));
                File.SetUnixFileMode(locked.FullName, UnixFileMode.UserRead | UnixFileMode.UserExecute);
                var writable = true;
                try { File.WriteAllText(Path.Combine(locked.FullName, "probe"), ""); } catch (UnauthorizedAccessException) { writable = false; }
                if (writable) Console.WriteLine("Export ACCESS check skipped: this user can write a read-only folder (root).");
                else
                {
                    var small = Synthetic(store, "W1", 5);
                    check(Code(new ResultsExportArgs(small.ResultId, Path.Combine(locked.FullName, "x.csv"), "csv", true, "empty", Guid.NewGuid().ToString("N"))) == "EXPORT_FAILED:ACCESS" && locked.GetFiles().Length == 0,
                        "an export to a read-only folder fails with ACCESS and leaves nothing behind");
                    store.Release(small.ResultId);
                }
                File.SetUnixFileMode(locked.FullName, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            }
        }
        finally { folder.Delete(true); }

        string Token(Exception error) => ResultJobs.ExportToken(error);
        IOException Io(int result) => new("x") { HResult = result };
        var tokens = new[]
        {
            Token(new UnauthorizedAccessException()), Token(Io(unchecked((int)0x80070005))), Token(Io(unchecked((int)0x80070020))), Token(Io(unchecked((int)0x80070021))),
            Token(Io(unchecked((int)0x80070497))), Token(Io(unchecked((int)0x80070070))), Token(Io(unchecked((int)0x80070027))), Token(new DirectoryNotFoundException()),
            Token(new IOException("x")), Token(new PathTooLongException())
        };
        check(tokens.SequenceEqual(["ACCESS", "ACCESS", "IN_USE", "IN_USE", "IN_USE", "DISK_FULL", "DISK_FULL", "NOT_FOUND", "IO", "IO"])
            && Token(Io(28)) == (OperatingSystem.IsWindows() ? "IO" : "DISK_FULL"), "export failures map to one token each: " + string.Join(", ", tokens));
    }

    /// <summary>xml cells stream under sequential access: through SqlClient internals until a release reads xml as UTF-16
    /// itself, behind a feed that stops XmlReader from holding a huge node; long columns never fall back to whole reads.</summary>
    private static void XmlCells(Action<bool, string> check)
    {
        check(SequentialXml.Available, "SqlClient still has the sequential stream internals that xml cells are read through (SequentialXml)");
        // A SqlClient that changed them must leave the opener null (GetXmlReader reads the cell), never throw from the type
        // initializer: Expression.Assign refuses a readonly field, and Expression.Field an instance of a static one.
        const System.Reflection.BindingFlags Any = System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic;
        var newStream = typeof(PinnedStream).GetConstructor(Any, [typeof(PinnedReader), typeof(int)]);
        System.Reflection.FieldInfo Pinned(string name) => typeof(PinnedReader).GetField(name, Any)!;
        var opener = SequentialXml.Compile<PinnedReader>(newStream, Pinned("current"), Pinned("last"));
        var pinned = new PinnedReader();
        var opened = opener?.Invoke(pinned, 7);
        check(opened is PinnedStream { Column: 7 } && ReferenceEquals(pinned.Current, opened) && pinned.Last == 7,
            "the compiled opener builds the column's stream and sets the reader's two fields");
        var refused = new List<string>();
        void Refuses(string name, System.Reflection.FieldInfo current, System.Reflection.FieldInfo last)
        {
            try
            {
                if (SequentialXml.Usable(newStream, current, last)) refused.Add(name + " is usable");
                // Past the check too: what it does not foresee must still fall back.
                if (SequentialXml.Compile<PinnedReader>(newStream, current, last) is not null || SequentialXml.Compile<PinnedReader>(newStream, current, last, check: false) is not null) refused.Add(name + " compiled");
            }
            catch (Exception e) { refused.Add(name + " threw " + e.GetType().Name); }
        }
        Refuses("a readonly stream field", Pinned("frozenCurrent"), Pinned("last"));
        Refuses("a readonly column field", Pinned("current"), Pinned("frozenLast"));
        Refuses("a static stream field", Pinned("sharedCurrent"), Pinned("last"));
        Refuses("a static column field", Pinned("current"), Pinned("sharedLast"));
        Refuses("a stream field of another type", Pinned("wideLast"), Pinned("last"));
        Refuses("a column field of another type", Pinned("current"), Pinned("wideLast"));
        check(refused.Count == 0 && SequentialXml.Compile<PinnedReader>(null, null, null) is null,
            "a sequential stream field that became readonly, static or of another type leaves no opener instead of throwing: " + string.Join("; ", refused));
        // Without them, a cell is stored before the rest of its value is read past: a parse failure there must end the
        // read-past, not fail the cell, which ReadRow would then append a second time.
        static System.Xml.XmlReader Fragment(string text) => System.Xml.XmlReader.Create(new StringReader(text), new System.Xml.XmlReaderSettings { ConformanceLevel = System.Xml.ConformanceLevel.Fragment });
        var broken = Fragment("<a>kept</a><b>" + new string('t', 10_000) + "</c>");
        var wellFormed = Fragment("<a>kept</a><b>" + new string('t', 10_000) + "</b>");
        broken.Read();
        wellFormed.Read();
        var chunk = new char[4096];
        // A Stop still ends the read: cancellation is not a cell failure the read-past may swallow.
        var stopped = Fragment("<a>kept</a><b>" + new string('t', 10_000) + "</b>");
        stopped.Read();
        var cancelledThrows = false;
        try { ColumnPlan.ReadPastXml(stopped, chunk, new CancellationToken(canceled: true)); }
        catch (OperationCanceledException) { cancelledThrows = true; }
        // Positioned so that the next Read meets the bad end tag: a parse failure under a Stop is the Stop.
        var cut = Fragment("<a>x</b>");
        cut.Read();
        cut.Read();
        try { ColumnPlan.ReadPastXml(cut, chunk, new CancellationToken(canceled: true)); cancelledThrows = false; }
        catch (OperationCanceledException) { }
        catch (System.Xml.XmlException) { cancelledThrows = false; }
        check(!ColumnPlan.ReadPastXml(broken, chunk, default) && ColumnPlan.ReadPastXml(wellFormed, chunk, default) && cancelledThrows,
            "reading past the rest of an xml value after its cell is stored stops at a parse failure instead of failing the cell, and a Stop still ends the read, even where the value parses as cut short");
        // The feed counts characters: 2 bytes each, as SQL Server sends xml.
        var bytes = new byte[2 * 3 * XmlFeed.Window];
        var buffer = new char[4096];
        long Drain(XmlFeed feed)
        {
            long total = 0;
            for (int read; (read = feed.Read(buffer, 0, buffer.Length)) > 0;) total += read;
            return total;
        }
        var silent = new XmlFeed(() => 0);
        silent.Reset(new MemoryStream(bytes));
        var cutAt = Drain(silent);
        var output = 0;
        var growing = new XmlFeed(() => ++output);
        growing.Reset(new MemoryStream(bytes));
        var whole = Drain(growing);
        check(cutAt == XmlFeed.Window && silent.Starved && whole == bytes.Length / 2 && growing.Consumed == bytes.Length && !growing.Starved,
            "the xml feed stops after " + cutAt + " characters without output, and never while output grows (" + whole + " characters)");
        // A column plan feeds every xml cell through one feed, so a cell that starved it must not cut the next one short.
        silent.Reset(new MemoryStream(bytes, 0, 200));
        var next = Drain(silent);
        var stuck = 7;
        var reused = new XmlFeed(() => stuck);
        reused.Reset(new MemoryStream(bytes));
        var unchanged = Drain(reused);
        check(next == 100 && !silent.Starved && unchanged == XmlFeed.Window && reused.Starved,
            "a reset feed starts a fresh window for the next cell (" + next + " characters) and counts output from what it was at the reset (" + unchanged + " characters)");
        // It decodes UTF-16 itself, so a stream that returns one byte at a time (ending reads inside characters and inside a
        // surrogate pair) still reads as the text it holds.
        const string Mixed = "<r a=\"é\">\U0001F600 €</r>";
        var trickle = new XmlFeed(() => 0);
        trickle.Reset(new OneByteStream(Encoding.Unicode.GetBytes(Mixed)));
        check(trickle.ReadToEnd() == Mixed && trickle.Consumed == 2 * Mixed.Length, "the xml feed decodes UTF-16 across reads that end inside a character");
        XmlCellWriters(check);
        var fallbacks = Enum.GetValues<CellCodec>().SelectMany(codec => new[] { (codec, WireKind.Text), (codec, WireKind.Binary) })
            .Select(pair => (pair.codec, pair.Item2, Fallback: ColumnPlan.FallbackOf(pair.codec, pair.Item2, true))).ToList();
        check(fallbacks.All(item => item.Fallback is CellCodec.LongText or CellCodec.Xml or CellCodec.Json or CellCodec.Stream) && ColumnPlan.FallbackOf(CellCodec.Xml, WireKind.Text, true) == CellCodec.Xml
            && ColumnPlan.FallbackOf(CellCodec.Chars, WireKind.Text, false) == CellCodec.Value && ColumnPlan.FallbackOf(CellCodec.Bytes, WireKind.Binary, true) == CellCodec.Stream,
            "a long column whose value could not be read keeps a streaming reader, never GetValue");
        // SqlClient 7.1.1 (7.1.2 lists no fix) misreads json's UTF-8 under SequentialAccess: GetChars one byte a character, GetTextReader throws
        // when a read ends inside a sequence. Varia decodes the bytes itself (the live checks read non-ASCII json).
        var json = ColumnPlan.Choose(35, null, true, typeof(string), false);
        check(json == (CellCodec.Json, WireKind.Text, "json", ColumnPlan.DocumentCap), "json is decoded from its UTF-8 bytes, not read with GetChars: " + json);
    }

    /// <summary>FOR XML and FOR JSON output arrives in rows of about 2,033 characters, joined into one value up to the cap.</summary>
    private static void ForXml(Action<bool, string> check)
    {
        check(ForXmlCollector.RoleOf(ForXmlCollector.XmlColumn, (int)System.Data.SqlDbType.NText) == "xml" && ForXmlCollector.RoleOf(ForXmlCollector.JsonColumn, (int)System.Data.SqlDbType.NVarChar) == "json"
            && ForXmlCollector.RoleOf(ForXmlCollector.XmlColumn, (int)System.Data.SqlDbType.Xml) is null && ForXmlCollector.RoleOf("XML_F52E2B61-18A1-11d1-B105-00805F49916b", (int)System.Data.SqlDbType.NText) is null,
            "FOR XML and FOR JSON are recognised by their exact column name and a text type");
        var store = new ResultStore(1L << 30, 1L << 29);
        var budget = store.BeginQuery("for xml");
        var chunk = string.Concat(Enumerable.Repeat("<row a=\"1\"/>", 200))[..2033];
        string written;
        bool cut;
        using (var collector = new ForXmlCollector(store, budget))
        {
            for (var i = 0; i < 5; i++) collector.Append(chunk);
            var builder = new PageBuilder(1, [WireKind.Text]);
            builder.BeginRow();
            cut = collector.Write(builder);
            builder.CommitRow();
            written = PageReader.Read(builder.Seal(), [WireKind.Text]).Rows[0][0].Text!;
            check(collector.Rows == 5 && !cut && written == string.Concat(Enumerable.Repeat(chunk, 5)) && store.UsedBytes >= 2 * written.Length, "five chunks are joined into one value, reserved from the budget");
        }
        check(store.UsedBytes == 0, "the collector returns its reservation");
        using (var collector = new ForXmlCollector(store, budget))
        {
            for (var i = 0; i < 1100; i++) collector.Append(chunk);
            var builder = new PageBuilder(1, [WireKind.Text]);
            builder.BeginRow();
            cut = collector.Write(builder);
            builder.CommitRow();
            var cell = PageReader.Read(builder.Seal(), [WireKind.Text]).Rows[0][0];
            check(collector.Rows == 1100 && cut && collector.Truncated && cell.Text!.Length == ColumnPlan.DocumentCap && (cell.Flags & PageReader.Truncated) != 0 && store.UsedBytes <= 2L * (ColumnPlan.DocumentCap + 1) + ResultStore.ReserveStep,
                "output past 2,097,152 characters keeps that prefix, marked truncated (" + collector.Rows + " chunks)");
            check(collector.Capacity <= ColumnPlan.DocumentCap && store.UsedBytes >= 2L * collector.Capacity,
                "the collector's reservation covers its buffer (" + collector.Capacity + " characters, " + store.UsedBytes + " bytes reserved)");
        }
        // The buffer is allocated at the size asked for, never rented: ArrayPool.Shared would round 100,000 up to 131,072 and
        // keep the array after the collector returned its reservation, memory the budget no longer counts.
        using (var collector = new ForXmlCollector(store, budget, cap: 100_000))
        {
            collector.Append(new string('x', 100_000));
            check(collector.Capacity == 100_000 && !collector.Truncated && store.UsedBytes >= 2L * collector.Capacity,
                "the collector's buffer is exactly its cap, not a pooled power of two (" + collector.Capacity + " characters)");
        }
        check(store.UsedBytes == 0, "and the collector returns its reservation for it");
        using (var collector = new ForXmlCollector(store, budget, cap: 10))
        {
            collector.Append("0123456789");
            var exact = !collector.Truncated;
            collector.Append("");
            exact &= !collector.Truncated;
            collector.Append("x");
            check(exact && collector.Truncated && collector.Length == 10, "a value of exactly the cap is whole, and one more character marks it truncated");
        }
        using (var collector = new ForXmlCollector(store, budget, cap: 10))
        {
            collector.Append("012345678\U0001F600");
            var builder = new PageBuilder(1, [WireKind.Text]);
            builder.BeginRow();
            cut = collector.Write(builder);
            builder.CommitRow();
            check(cut && PageReader.Read(builder.Seal(), [WireKind.Text]).Rows[0][0].Text == "012345678", "a surrogate pair split by the cap is dropped whole");
        }
        var tight = new ResultStore(1024 * 1024, 1024 * 1024);
        using (var collector = new ForXmlCollector(tight, tight.BeginQuery("tight")))
        {
            for (var i = 0; i < 1100; i++) collector.Append(chunk);
            check(collector.Stopped == TruncationReason.QueryBudget && tight.UsedBytes <= tight.QueryBytes, "a value the budget cannot hold stops collecting with the budget's reason");
        }
        check(tight.UsedBytes == 0, "and returns what it reserved");
    }

    /// <summary>A descriptor's bound covers its encoded size, and the widest possible one fits an essential event.</summary>
    private static void Descriptors(Action<bool, string> check)
    {
        var columns = Enumerable.Range(0, 4096).Select(i => new ResultColumn(new string('名', 124) + i.ToString("D4", System.Globalization.CultureInfo.InvariantCulture), new string('t', 128), "binary", "vector", int.MaxValue, 38, 38, false)).ToList();
        var descriptor = new ResultDescriptor(uint.MaxValue, 999, int.MaxValue, int.MaxValue, "executionPlan", columns, ResultJobs.MaxSafeInteger, ResultJobs.MaxSafeInteger, ResultJobs.MaxSafeInteger,
            ResultJobs.MaxSafeInteger, ResultJobs.MaxSafeInteger, "released", "globalBudget", true);
        var encoded = JsonBridge.Encode(new { Type = "resultSet.opened", Descriptor = descriptor }, HostChecks.Json).Length;
        var bound = ColumnPlan.DescriptorBytesOf(columns);
        check(encoded <= bound && encoded <= ProtocolLimits.EssentialEventBody && encoded > ProtocolLimits.EventBody,
            "the widest descriptor (" + encoded / 1024 + " KiB) is within its bound (" + bound / 1024 + " KiB) and an essential event (4 MiB), but not an ordinary one");
    }

    /// <summary>The writer allocates nothing per row or cell; throughput is reported only.</summary>
    private static void Allocation(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var set = Synthetic(store, "W1", 100_000);
        // The writer's allocations, not unpacking's: the packed pass's pages are unpacked first.
        using var pin = set.Pin();
        set.TryUnpackAll();
        var pages = set.PagesFor(0, int.MaxValue);
        var output = new Discard();
        var scratch = new int[PageView.ScratchLength(set.Columns.Count)];
        int[] columns = [.. Enumerable.Range(0, set.Columns.Count)];
        var report = new List<string>();
        foreach (var format in new[] { TextFormat.Csv, TextFormat.Tsv, TextFormat.Json })
        {
            var watch = Stopwatch.StartNew();
            var before = GC.GetAllocatedBytesForCurrentThread();
            var writer = new ResultTextWriter(output, TextOptions.Export(format, true, "NULL"), set.Columns);
            writer.Begin();
            writer.Header(columns);
            foreach (var page in pages)
            {
                var view = PageView.Parse(PinnedPage.Body(page), columns.Length, scratch);
                for (var row = 0; row < view.Rows; row++) writer.Row(view, row, columns);
            }
            writer.End();
            var allocated = GC.GetAllocatedBytesForCurrentThread() - before;
            var seconds = watch.Elapsed.TotalSeconds;
            check(writer.Rows == 100_000 && allocated <= 2 * 1024 * 1024, format + " writes 100,000 rows allocating " + allocated / 1024 + " KiB, at most 2 MiB");
            report.Add(format + " " + (writer.Bytes / 1048576.0 / seconds).ToString("0", System.Globalization.CultureInfo.InvariantCulture) + " MB/s");
        }
        Console.WriteLine("ResultTextWriter throughput (report only): " + string.Join(", ", report));
    }

    /// <summary>An output that drops what is written into one reused buffer.</summary>
    private sealed class Discard : IBufferWriter<byte>
    {
        private readonly byte[] buffer = new byte[64 * 1024];
        public void Advance(int count) { }
        public Memory<byte> GetMemory(int sizeHint = 0) => buffer;
        public Span<byte> GetSpan(int sizeHint = 0) => buffer;
    }

    /// <summary>Stand-ins for SqlDataReader and SqlSequentialStream, with the field shapes a later SqlClient could have.</summary>
#pragma warning disable CS0649, CS0169, CS0414, IDE0044, IDE0051, CA1823
    private sealed class PinnedReader
    {
        private PinnedStream? current;
        private int last;
        private readonly PinnedStream? frozenCurrent;
        private readonly int frozenLast;
        private static PinnedStream? sharedCurrent;
        private static int sharedLast;
        private long wideLast;
        public PinnedStream? Current => current;
        public int Last => last;
    }
#pragma warning restore CS0649, CS0169, CS0414, IDE0044, IDE0051, CA1823

    private sealed class PinnedStream : MemoryStream
    {
        internal PinnedStream(PinnedReader reader, int column)
        {
            ArgumentNullException.ThrowIfNull(reader);
            Column = column;
        }
        public int Column { get; }
    }

    private sealed class OneByteStream(byte[] bytes) : MemoryStream(bytes)
    {
        public override int Read(byte[] buffer, int offset, int count) => base.Read(buffer, offset, Math.Min(count, 1));
    }

    /// <summary>One xml cell through a column plan's <see cref="XmlCellWriter"/>, from its UTF-16 bytes as SQL Server sends
    /// them; a parse failure reads as "!error", a starved feed as "!starved".</summary>
    private static string Cell(XmlCellWriter cells, MemoryStream stream, string xml, int limit = 2_097_153)
    {
        // SetLength first: growing a MemoryStream clears the bytes it grows into.
        stream.SetLength(Encoding.Unicode.GetByteCount(xml));
        Encoding.Unicode.GetBytes(xml, 0, xml.Length, stream.GetBuffer(), 0);
        stream.Position = 0;
        cells.Reset(limit);
        cells.Feed.Reset(stream);
        try
        {
            using var reader = cells.OpenReader();
            return cells.Write(reader, cells.Feed, default) ? "!starved" : cells.Text.ToString();
        }
        catch (System.Xml.XmlException) { return "!error"; }
    }

    /// <summary>A weak reference to the NameTable <paramref name="cells"/> holds, taken before it reads one more cell (not
    /// inlined, so no local keeps the table alive).</summary>
    [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
    private static WeakReference Grown(XmlCellWriter cells, MemoryStream stream, string xml)
    {
        var table = new WeakReference(cells.CurrentNames);
        Cell(cells, stream, xml);
        return table;
    }

    /// <summary>A node too long for the feed's window (a start tag with all its attributes, a comment or a processing
    /// instruction) cuts the value inside it, which keeps the first characters of the whole value, as SSMS shows a truncated
    /// one: what was written before the node, the parent's start tag closed, then the node's raw text up to the limit.</summary>
    private static void XmlCuts(Action<bool, string> check)
    {
        const int Limit = 2_097_153;
        var stream = new MemoryStream();
        var cells = new XmlCellWriter();
        var huge = new string('v', 5 * 1024 * 1024);
        var shrunk = string.Concat(Enumerable.Repeat("&#x41;", 600_000));
        (string Xml, string Start)[] cases =
        [
            ("<r a=\"1\"><c x=\"" + huge + "\"/></r>", "<r a=\"1\"><c x=\""),
            ("<r>hello<c x=\"" + huge + "\"/></r>", "<r>hello<c x=\""),
            ("<r x=\"" + huge + "\"/>", "<r x=\""),
            ("<r><!-- a<b " + huge + " --></r>", "<r><!-- a<b "),
            ("<?pi a<b " + huge + "?><r/>", "<?pi a<b "),
            ("<r><!--<<--><![CDATA[<]]><?p <?><c/>  <c x=\"" + huge + "\"/></r>", "<r><!--<<--><![CDATA[<]]><?p <?><c />  <c x=\""),
            (string.Concat(Enumerable.Repeat("<n/>", 5000)) + "<r><n>t</n><c x=\"" + huge + "\"/></r>", string.Concat(Enumerable.Repeat("<n />", 5000)) + "<r><n>t</n><c x=\""),
            // The tail moves past several of its chunks before the cut node starts.
            ("<r>" + string.Concat(Enumerable.Repeat("<n/>", 40_000)) + "<!-- " + new string('w', 3 * XmlFeed.Chunk + 7) + " --><c x=\"" + huge + "\"/></r>",
                "<r>" + string.Concat(Enumerable.Repeat("<n />", 40_000)) + "<!-- " + new string('w', 3 * XmlFeed.Chunk + 7) + " --><c x=\""),
            // A start tag read whole but longer than the feed keeps (character references shrink it below the limit) loses
            // only the nodes that start in the read its end is in: 5,000 siblings later the feed keeps a node's start again,
            // wherever XmlReader's reads end (it did so only once a read ended exactly where a node did).
            ("<r><a x=\"" + shrunk + "\"/>" + string.Concat(Enumerable.Repeat("<c x=\"1\"/>", 5000)) + "<b y=\"" + huge + "\"/></r>",
                "<r><a x=\"" + new string('A', 600_000) + "\" />" + string.Concat(Enumerable.Repeat("<c x=\"1\" />", 5000)) + "<b y=\""),
            // With text in the siblings a read did end at a node now and then, so this one was kept before too.
            ("<r><a x=\"" + shrunk + "\"/>" + string.Concat(Enumerable.Repeat("<c>t</c>", 5000)) + "<b y=\"" + huge + "\"/></r>",
                "<r><a x=\"" + new string('A', 600_000) + "\" />" + string.Concat(Enumerable.Repeat("<c>t</c>", 5000)) + "<b y=\""),
        ];
        var wrong = new List<string>();
        foreach (var (xml, start) in cases)
        {
            var expected = (start + huge)[..Limit];
            var text = Cut(cells, stream, xml, Limit);
            if (text != expected) wrong.Add(start + " -> " + (text is null ? "not cut" : text[..Math.Min(text.Length, start.Length + 8)] + " (" + text.Length + " characters)"));
            // The next cell reads as through a fresh writer.
            if (Cell(cells, stream, "<a b=\"1\">x</a>") != "<a b=\"1\">x</a>") wrong.Add(start + ": the next cell");
        }
        check(wrong.Count == 0, "an xml node too long for the feed cuts the value inside it, keeping the value's first " + Limit + " characters: " + string.Join("; ", wrong));

        // A start tag read whole but longer than the feed keeps (character references shrink it below the limit) loses the
        // next node's start: the cut keeps what was written, with the parent's start tag closed.
        // A limit below one read: the feed keeps reads whole, so a node that character references shrink does not use up
        // what the next node's text needs (clipping at the limit inside the read kept 3,000 raw characters for both).
        var small = Cut(cells, stream, "<r><a x=\"" + shrunk[..2400] + "\"/><b y=\"" + huge + "\"/></r>", 3000);
        check(small == ("<r><a x=\"" + new string('A', 400) + "\" /><b y=\"" + huge)[..3000],
            "a cut node keeps its text up to the limit after a node that character references shrank (" + small?.Length + " of 3000 characters)");
        var lost = Cut(cells, stream, "<r><a x=\"" + shrunk + "\"><b y=\"" + huge + "\"/></a></r>", Limit);
        check(lost == "<r><a x=\"" + new string('A', 600_000) + "\">", "a cut whose node start the feed could not keep ends with the parent's start tag closed (" + lost?.Length + " characters)");
    }

    /// <summary>The feed copies a node's raw text while XmlReader holds it, in case the feed cuts it; most long nodes are read
    /// whole, so that copy must cost no allocation once the pool holds its chunks (a doubling array grew to the node's length,
    /// about 4 MB for a 1 Mi-character comment, in every cell), and the feed keeps no chunk once the cell ends.</summary>
    private static void XmlTailCost(Action<bool, string> check)
    {
        const int Limit = 2_097_153;
        var xml = "<r><!--" + new string('y', 1024 * 1024) + "--><c><![CDATA[" + new string('z', 300_000) + "]]></c></r>";
        var stream = new MemoryStream();
        var cells = new XmlCellWriter();
        long Allocated(int keep)
        {
            var text = "";
            for (var warm = 0; warm < 2; warm++) text = Run(keep);
            var before = GC.GetAllocatedBytesForCurrentThread();
            for (var i = 0; i < 4; i++) text = Run(keep);
            var allocated = (GC.GetAllocatedBytesForCurrentThread() - before) / 4;
            return text == xml ? allocated : -1;
        }
        string Run(int keep)
        {
            stream.SetLength(Encoding.Unicode.GetByteCount(xml));
            Encoding.Unicode.GetBytes(xml, 0, xml.Length, stream.GetBuffer(), 0);
            stream.Position = 0;
            cells.Reset(Limit);
            cells.Feed.Keep = keep;
            cells.Feed.Reset(stream);
            using (var reader = cells.OpenReader())
                if (cells.Write(reader, cells.Feed, default)) return "!starved";
            cells.Feed.Reset(Stream.Null);
            return cells.Text.ToString();
        }
        var without = Allocated(0);
        var with = Allocated(Limit);
        check(without >= 0 && with >= 0 && with - without < 256 * 1024 && cells.Feed.Chunks == 0,
            "an xml cell whose long comment and CDATA section are read whole allocates nothing more for the feed's copy of them ("
            + (with - without) + " bytes more a cell, " + cells.Feed.Chunks + " chunks kept)");
    }

    /// <summary>The text of an xml cell the feed starved, or null when it was not cut.</summary>
    private static string? Cut(XmlCellWriter cells, MemoryStream stream, string xml, int limit)
    {
        stream.SetLength(Encoding.Unicode.GetByteCount(xml));
        Encoding.Unicode.GetBytes(xml, 0, xml.Length, stream.GetBuffer(), 0);
        stream.Position = 0;
        cells.Reset(limit);
        cells.Feed.Reset(stream);
        using var reader = cells.OpenReader();
        var starved = cells.Write(reader, cells.Feed, default);
        cells.Feed.Reset(Stream.Null);
        return starved ? cells.Text.ToString() : null;
    }

    /// <summary>A column plan reuses its xml writer, reader settings and NameTable across cells: each cell must still read
    /// exactly as it would through fresh ones, the writer is rebuilt only after a cell that did not end cleanly, the shared
    /// NameTable is replaced once hostile names grow it past its cap, and a small cell allocates little.</summary>
    private static void XmlCellWriters(Action<bool, string> check)
    {
        const int Whole = 2_097_153;
        (string Xml, int Limit)[] corpus =
        [
            ("<a b=\"1\">x</a>", Whole), ("<p:a xmlns:p=\"u1\"><p:b c=\"2\"/></p:a>", Whole), ("<p:a xmlns:p=\"u2\"/>", Whole), ("<a xmlns=\"d\"><b/></a>", Whole),
            ("<b/>", Whole), ("text only", Whole), ("<?pi data?><r/>", Whole), ("<!--c--><r><![CDATA[x<y]]></r>", Whole), ("<?xml version=\"1.0\"?><r/>", Whole),
            ("  <r> </r>", Whole), ("<a>&lt;&amp;&#x1F600;</a>", Whole), ("<a/><b/>tail", Whole), ("<a><b></a>", Whole),
            ("<a><b>" + new string('t', 300) + "</b></a>", 40), ("<a><b>" + new string('t', 20_000) + "</b></a>", 40), ("<r xml:space=\"preserve\">  </r>", Whole), ("<a>x</a>", Whole)
        ];
        var stream = new MemoryStream(new byte[1 << 16], 0, 1 << 16, true, true);
        var shared = new XmlCellWriter();
        var mismatches = new List<string>();
        for (var round = 0; round < 2; round++)
            foreach (var (xml, limit) in corpus)
            {
                var fresh = Cell(new XmlCellWriter(), stream, xml, limit);
                var again = Cell(shared, stream, xml, limit);
                if (fresh != again) mismatches.Add(xml + " -> " + again + " (fresh: " + fresh + ")");
            }
        check(mismatches.Count == 0 && Cell(new XmlCellWriter(), stream, "<p:a xmlns:p=\"u1\"><p:b c=\"2\"/></p:a>") == "<p:a xmlns:p=\"u1\"><p:b c=\"2\" /></p:a>",
            "xml cells read through a reused writer and NameTable as through fresh ones, after cut, malformed and declared cells: " + string.Join("; ", mismatches));

        var steady = new XmlCellWriter();
        for (var i = 0; i < 1000; i++) Cell(steady, stream, "<a b=\"1\">x</a>");
        var afterCut = new XmlCellWriter();
        // Cut past the writer's own buffer, so the sink fills inside <b>; a short cut ends the document in that buffer first.
        Cell(afterCut, stream, "<a><b>" + new string('t', 20_000) + "</b></a>", 40);
        Cell(afterCut, stream, "<a/>");
        Cell(afterCut, stream, "<a><b></a>");
        Cell(afterCut, stream, "<a/>");
        check(steady.Writers == 1 && steady.NameTables == 1 && afterCut.Writers == 3,
            "a column plan builds one xml writer and NameTable for its cells, and a fresh writer only after a cut or failed cell (" + steady.Writers + ", " + steady.NameTables + ", " + afterCut.Writers + ")");

        // Every cell names new elements: the shared table is replaced between cells once it passes its cap, so it never holds
        // much more than the cap plus one cell's names.
        var hostile = new XmlCellWriter();
        var names = new StringBuilder();
        for (var cell = 0; cell < 40; cell++)
        {
            names.Clear().Append("<r>");
            for (var n = 0; n < 500; n++) names.Append("<n").Append(cell).Append('_').Append(n).Append("/>");
            Cell(hostile, stream, names.Append("</r>").ToString());
        }
        check(hostile.NameTables >= 4, "the NameTable that xml cells share is replaced once hostile names grow it past " + BoundedNameTable.MaxNames + " names (" + hostile.NameTables + " tables for 20,000 names)");

        // A table one cell grew past its cap goes as that cell ends, not when the next xml cell opens a reader: when it was
        // the column's last xml value, it would stay alive outside the result budget for the rest of the set.
        var large = new MemoryStream();
        var last = new XmlCellWriter();
        Cell(last, large, "<a b=\"1\">x</a>");
        var kept = last.CurrentNames is not null;
        names.Clear().Append("<r>");
        for (var n = 0; n < BoundedNameTable.MaxNames + 100; n++) names.Append("<g").Append(n).Append("/>");
        var table = Grown(last, large, names.Append("</r>").ToString());
        GC.Collect();
        GC.WaitForPendingFinalizers();
        GC.Collect();
        check(kept && last.CurrentNames is null && !table.IsAlive, "a NameTable a hostile xml cell grew past its cap is released as soon as that cell ends");
        XmlCuts(check);
        XmlTailCost(check);

        var small = new XmlCellWriter();
        for (var i = 0; i < 100; i++) Cell(small, stream, "<a b=\"1\">x</a>");
        const int Cells = 10_000;
        var before = GC.GetAllocatedBytesForCurrentThread();
        for (var i = 0; i < Cells; i++) Cell(small, stream, "<a b=\"1\">x</a>");
        var perCell = (GC.GetAllocatedBytesForCurrentThread() - before) / Cells;
        // About 28 KB with a fresh writer, reader buffers and NameTable per cell; each cell still builds its own XmlReader.
        check(perCell < 14 * 1024, "a small xml cell allocates under 14 KB through a column plan's xml writer (" + perCell + " bytes)");
    }

    /// <summary>Raw, quoted TSV, CSV, and JSON copy formats sanitize NULs for the clipboard, honor TOO_LARGE, and handle transposed JSON.</summary>
    private static async Task CopyFormats(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var jobs = new ResultJobs(store);
        var columns = new ResultColumn[] { new("id", "int", "text"), new("note", "nvarchar(max)", "text") };
        using var rowDoc = JsonDocument.Parse("""[["1","a\r\n\tb\u0000c"],["2","say \"hi\""]]""");
        var rows = rowDoc.RootElement.EnumerateArray().Select(r => r.EnumerateArray().ToArray()).ToList();
        var set = Build(store, columns, rows);

        var raw = await Copy(jobs, new ResultsCopyArgs(set.ResultId, [Part(0, 0, 1, 1)], false, "crlf", ResultJobs.MaxCopyBytes, Format: "raw"));
        check(Encoding.UTF8.GetString(raw.Text) == "a\r\n\tb c", "raw copy preserves CRLF and tab while replacing NUL with space");

        var quoted = await Copy(jobs, new ResultsCopyArgs(set.ResultId, [Part(0, 1, 0, 1)], false, "crlf", ResultJobs.MaxCopyBytes, Format: "quotedTsv"));
        check(Encoding.UTF8.GetString(quoted.Text) == "1\t\"a\r\n\tb c\"\r\n2\t\"say \"\"hi\"\"\"", "quotedTsv wraps multiline/quoted cells and sanitizes NUL");

        var csv = await Copy(jobs, new ResultsCopyArgs(set.ResultId, [Part(0, 1, 0, 1)], true, "crlf", ResultJobs.MaxCopyBytes, Format: "csv"));
        check(Encoding.UTF8.GetString(csv.Text) == "id,note\r\n1,\"a\r\n\tb c\"\r\n2,\"say \"\"hi\"\"\"", "csv copy sanitizes NUL for clipboard");

        var transposedJson = await Copy(jobs, new ResultsCopyArgs(set.ResultId, [Part(0, 1, 0, 1)], false, "lf", ResultJobs.MaxCopyBytes, Transposed: true, Format: "json"));
        using var parsed = JsonDocument.Parse(transposedJson.Text);
        check(parsed.RootElement.ValueKind == JsonValueKind.Array && parsed.RootElement.GetArrayLength() == 2
            && parsed.RootElement[0].GetProperty("Column").GetString() == "id"
            && parsed.RootElement[1].GetProperty("Column").GetString() == "note",
            "transposed JSON copy emits Column names even when headers is false");

        foreach (var fmt in new[] { "quotedTsv", "csv", "json", "sqlIn", "sqlInsert", "markdown" })
        {
            string? err = null;
            try { await Copy(jobs, new ResultsCopyArgs(set.ResultId, [Part(0, 1, 1, 1)], true, "crlf", 8, Format: fmt)); }
            catch (RequestException ex) { err = ex.Code; }
            check(err == "TOO_LARGE", $"copy format {fmt} enforces MaxBytes with TOO_LARGE (got {err ?? "none"})");
        }

        // sqlIn rejects multi-column selections and invalid Copy Special options cleanly.
        {
            string? multiErr = null;
            try { await Copy(jobs, new ResultsCopyArgs(set.ResultId, [Part(0, 1, 0, 1)], false, "lf", ResultJobs.MaxCopyBytes, Format: "sqlIn")); }
            catch (RequestException ex) { multiErr = ex.Code; }
            check(multiErr == "INVALID_PARAMS", "sqlIn rejects multi-column selection");

            foreach (var bad in new[]
            {
                new ResultsCopyArgs(set.ResultId, [Part(0, 1, 0, 0)], false, "lf", ResultJobs.MaxCopyBytes, Format: "sqlInsert", Dialect: "postgres"),
                new ResultsCopyArgs(set.ResultId, [Part(0, 1, 0, 0)], false, "lf", ResultJobs.MaxCopyBytes, Format: "sqlInsert", TableName: new string('x', 257)),
                new ResultsCopyArgs(set.ResultId, [Part(0, 1, 0, 0)], false, "lf", ResultJobs.MaxCopyBytes, Format: "sqlInsert", TableName: "   "),
                new ResultsCopyArgs(set.ResultId, [Part(0, 1, 0, 0)], false, "lf", ResultJobs.MaxCopyBytes, Format: "sqlInsert", TableName: "a\0b")
            })
            {
                string? badErr = null;
                try { await Copy(jobs, bad); }
                catch (RequestException ex) { badErr = ex.Code; }
                check(badErr == "INVALID_PARAMS", "invalid Copy Special options fail with INVALID_PARAMS");
            }
        }

        // SQL Server sqlInsert chunks multi-row VALUES at 1,000 rows per INSERT (Error 10738), while BigQuery stays one statement.
        {
            var chunkCols = new ResultColumn[] { new("id", "int", "text") };
            var chunkRows = Enumerable.Range(1, 1001).Select(i => new[] { JsonDocument.Parse($"\"{i}\"").RootElement }).ToList();
            var chunkSet = Build(store, chunkCols, chunkRows, rowsPerPage: 256);

            var sqlServerInsert = await Copy(jobs, new ResultsCopyArgs(chunkSet.ResultId, [Part(0, 1000, 0, 0)], true, "lf", ResultJobs.MaxCopyBytes, Format: "sqlInsert", Dialect: "sqlserver", TableName: "dbo.Items"));
            var sqlServerText = Encoding.UTF8.GetString(sqlServerInsert.Text);
            var insertHeaders = sqlServerText.Split("INSERT INTO [dbo].[Items] ([id])\nVALUES\n", StringSplitOptions.None).Length - 1;
            check(insertHeaders == 2 && sqlServerText.Contains("(1000);\nINSERT INTO [dbo].[Items] ([id])\nVALUES\n(1001);", StringComparison.Ordinal),
                $"SQL Server sqlInsert chunks 1,001 rows into 2 INSERT statements at row 1,000 (headers={insertHeaders})");

            var bigQueryInsert = await Copy(jobs, new ResultsCopyArgs(chunkSet.ResultId, [Part(0, 1000, 0, 0)], true, "lf", ResultJobs.MaxCopyBytes, Format: "sqlInsert", Dialect: "bigquery", TableName: "ds.items"));
            var bigQueryText = Encoding.UTF8.GetString(bigQueryInsert.Text);
            var bqHeaders = bigQueryText.Split("INSERT INTO `ds.items` (`id`)\nVALUES\n", StringSplitOptions.None).Length - 1;
            check(bqHeaders == 1 && bigQueryText.EndsWith("(1001);", StringComparison.Ordinal),
                $"BigQuery sqlInsert keeps 1,001 rows in one INSERT statement (headers={bqHeaders})");

            // sqlIn distinct avoids CopyFloor false-positive and fits in a small MaxBytes budget when values repeat.
            var dupRows = Enumerable.Range(0, 500).Select(_ => new[] { JsonDocument.Parse("\"42\"").RootElement }).ToList();
            var dupSet = Build(store, chunkCols, dupRows, rowsPerPage: 128);
            var dupIn = await Copy(jobs, new ResultsCopyArgs(dupSet.ResultId, [Part(0, 499, 0, 0)], false, "lf", 64, Format: "sqlIn", Distinct: true));
            check(Encoding.UTF8.GetString(dupIn.Text) == "IN (42)", "sqlIn distinct fits within tight MaxBytes when values deduplicate");
            var literals = new[] { "a'π", "猫", "a'π", "A'π", "猫", "a'π " };
            var literalSet = Build(store, [new("v", "nvarchar", "text")],
                literals.Select(v => new[] { JsonSerializer.SerializeToElement(v) }).ToList(), rowsPerPage: 2);
            var literalIn = await Copy(jobs, new ResultsCopyArgs(literalSet.ResultId, [Part(0, 5, 0, 0)], false, "lf", 128, Format: "sqlIn", Distinct: true));
            check(Encoding.UTF8.GetString(literalIn.Text) == "IN (N'a''π', N'猫', N'A''π', N'a''π ')",
                "sqlIn deduplicates escaped UTF-8 literals across pages, keeping case, trailing spaces and first occurrence");
            var han = new string('猫', 1024);
            var largeLiteral = new string('大', 12000);
            var mixed = new[] { han, largeLiteral, "a", largeLiteral, han, "a" };
            var mixedSet = Build(store, [new("v", "nvarchar", "text")],
                mixed.Select(v => new[] { JsonSerializer.SerializeToElement(v) }).ToList(), rowsPerPage: 2);
            var mixedIn = await Copy(jobs, new ResultsCopyArgs(mixedSet.ResultId, [Part(0, 5, 0, 0)], false, "lf", ResultJobs.MaxCopyBytes, Format: "sqlIn", Distinct: true));
            check(Encoding.UTF8.GetString(mixedIn.Text) == $"IN (N'{han}', N'{largeLiteral}', N'a')",
                "sqlIn keeps one ordinal key per repeated literal across scratch sizes and the large-cell fallback");

            // Large non-boolean value in a bit/boolean column falls back safely to quoted literal without crashing.
            var hugeBoolCols = new ResultColumn[] { new("flag", "bit", "text") { SortKind = "boolean" } };
            var hugeBoolVal = new string('x', 200_000);
            var hugeBoolRows = new List<JsonElement[]> { new[] { JsonDocument.Parse($"\"{hugeBoolVal}\"").RootElement } };
            var hugeBoolSet = Build(store, hugeBoolCols, hugeBoolRows, rowsPerPage: 1);
            var hugeBoolIn = await Copy(jobs, new ResultsCopyArgs(hugeBoolSet.ResultId, [Part(0, 0, 0, 0)], false, "lf", ResultJobs.MaxCopyBytes, Format: "sqlIn", Dialect: "sqlserver"));
            check(Encoding.UTF8.GetString(hugeBoolIn.Text) == $"IN (N'{hugeBoolVal}')", "huge value in boolean column quotes safely without error");
        }
    }
}
