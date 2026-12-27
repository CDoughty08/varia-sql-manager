using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Varia.Proof.Extensions;
using Varia.Proof.QuickChange;
using Varia.Proof.Rows;

// cases                       checks everything that needs no quiet PC, and writes the cases for run.mjs
// series <result.json>        20 changes in a row, for each kind of compiler, and ten mistakes
// prepare <folder>            compiles the graph once and runs it, for a later "again"
// again <folder> <n> <json>   n changes with programs that are all started now, after a pause or a restart
string work = Directory.CreateTempSubdirectory("varia-quick-").FullName;
string compilerTimes = Directory.CreateDirectory(Path.Combine(work, "times")).FullName;
Environment.SetEnvironmentVariable("VARIA_QUICK_TIMES", compilerTimes);
List<object> cases = [];
try
{
    switch (args)
    {
        case ["cases"]: await CasesAsync(); break;
        case ["series", var result]: await SeriesAsync(result); break;
        case ["prepare", var folder]: await PrepareAsync(folder); break;
        case ["again", var folder, var count, var result]: await AgainAsync(folder, int.Parse(count), result); break;
        default: throw new ArgumentException("Say cases, series, prepare or again.");
    }
}
finally { Directory.Delete(work, recursive: true); }

// ---- What must be true at any speed ----

async Task CasesAsync()
{
    var session = new Session(Path.Combine(work, "cases"), Session.Fresh);
    Build build = await session.Builder.BuildAsync(LoadOrders.Parts(session.Texts));

    await CaseAsync("the graph compiles in five parts and writes every row that this test works out", async () =>
    {
        Same("changed, derive, rejects, save, split", Names(build));
        Ran ran = await session.RunAsync(build);
        Same(null, session.WrongWith(ran, build));
        Output output = session.Expected.Output();
        return $"{output.Load.Length} rows loaded, {output.Rejects.Length} rejected";
    });

    // One change after the other. Each is judged on its own, and all of them go into two cases.
    List<string> wrong = [], notAsMeant = [], list = [];
    foreach (Change change in Expected.Changes)
    {
        string before = session.Expected.Output().First(change.Step), owner = change.Expression.Split('.')[0];
        Dictionary<string, string> filesBefore = Files(session.PartsFolder);
        (Times times, Build next, Ran ran) = await session.ChangeAsync(change, compilerTimes);
        string name = $"{change.Expression} = {change.Text}";
        if (session.WrongWith(ran, next) is { } fault) wrong.Add($"{name}: {fault}");
        if (ran.Firsts[change.Step].Row == before) wrong.Add($"{name}: the first row of {change.Step} is the same as before");

        // Three ways to see it: what the builder says, what is new on the disk, and what was loaded.
        Dictionary<string, string> filesAfter = Files(session.PartsFolder);
        string onDisk = string.Join(", ", filesAfter.Keys.Except(filesBefore.Keys).Select(file => file.Split('-')[0]).Distinct());
        string loaded = string.Join(", ", next.Folders.Where(part => Session.IdOf(part.Value, part.Key) != Session.IdOf(build.Folders[part.Key], part.Key)).Select(part => part.Key));
        if (Names(next) != owner || onDisk != owner || loaded != owner) notAsMeant.Add($"{name}: compiled {Names(next)}, new on the disk {onDisk}, other code loaded for {loaded}");
        if (times.CompilerStarts == 0) notAsMeant.Add($"{name}: no new compile process said when it started");
        if (filesBefore.Any(file => filesAfter.GetValueOrDefault(file.Key) != file.Value)) notAsMeant.Add($"{name}: a file that was there changed");
        list.Add(owner);
        build = next;
    }
    Case("each of the 20 changes gives another first row, and all rows are right", () => Same("", string.Join("; ", wrong)) + "20 changes, two for each expression");
    Case("each change compiles only the step that has the expression, in a new process", () => Same("", string.Join("; ", notAsMeant)) + string.Join(", ", list.CountBy(part => part).Select(part => $"{part.Key} {part.Value} times")));

    await CaseAsync("the check notices when an old file is used again", async () =>
    {
        // The next change is compiled, but the execution gets the old file of its part. Then it says it had the new one.
        var change = new Change("derive.Country", "\"XX\"", "load", it => it.Country = _ => "XX");
        Build next = await session.Builder.BuildAsync(LoadOrders.Parts(session.Texts.SetItem(change.Expression, change.Text)));
        Build old = next with { Folders = new Dictionary<string, string>(next.Folders) { ["derive"] = build.Folders["derive"] } };
        change.Same(session.Expected);
        Ran ran = await session.RunAsync(old);
        string? byFile = session.WrongWith(ran, next), byRow = session.WrongWith(ran, old);
        session.Texts = session.Texts.SetItem(change.Expression, change.Text);
        build = next;
        Expect(byFile is not null && byFile.Contains("another file"), "the id of the file was not compared");
        Expect(byRow is not null && byRow.StartsWith("the first row of load", StringComparison.Ordinal), "the rows were not compared");
        Same(null, session.WrongWith(await session.RunAsync(next), next));
        return byRow;
    });

    await CaseAsync("nothing is compiled when no text changed, and a folder that a killed compile left is made again", async () =>
    {
        Same("", Names(await session.Builder.BuildAsync(LoadOrders.Parts(session.Texts))));
        File.Delete(Path.Combine(build.Folders["save"], Manifest.FileName));
        Build again = await session.Builder.BuildAsync(LoadOrders.Parts(session.Texts));
        Same("save", Names(again));
        Same(null, session.WrongWith(await session.RunAsync(again), again));
        return null;
    });

    await CaseAsync("a step that reads a changed column is compiled again too, and one that does not is left alone", async () =>
    {
        ColumnInfo[] otherType = [.. LoadOrders.Derived.Select(column => column.Name == "LineTotal" ? column with { Type = ColumnType.Decimal(27, 4) } : column)];
        Same("derive, split", Names(await session.Builder.BuildAsync(LoadOrders.Parts(session.Texts, otherType))));
        ColumnInfo[] oneMore = [.. LoadOrders.Derived, new("Weekday", ColumnType.BigInt)];
        Same("derive", Names(await session.Builder.BuildAsync(LoadOrders.Parts(session.Texts.Add("derive.Weekday", "(long)row.OrderedAt.DayOfWeek"), oneMore))));
        return "another type of LineTotal: derive and split; one more column: derive";
    });

    await CaseAsync("a mistake in any expression comes back with its place, and nothing can run", async () =>
    {
        var builds = await Task.WhenAll(Expected.Mistakes.Concat(Expected.Unfinished).Select(async one => (one, Build: await session.Builder.BuildAsync(LoadOrders.Parts(session.Texts.SetItem(one.Expression, one.Text))))));
        Same("", string.Join("; ", builds.Where(made => made.Build.Folders.Count > 0 || !made.Build.Errors.Any(error => error.StartsWith(made.one.Error, StringComparison.Ordinal))
            // No other expression is blamed, because all others are right.
            || !made.Build.Errors.All(error => error.StartsWith($"{made.one.Expression}(", StringComparison.Ordinal))).Select(made => $"{made.one.Error} expected, not {string.Join(" and ", made.Build.Errors)}")));
        // Two mistakes in one step both come back.
        Build two = await session.Builder.BuildAsync(LoadOrders.Parts(session.Texts.SetItem("derive.LineTotal", "row.Quantty").SetItem("derive.Country", "")));
        Same("derive.Country(1,1): error CS1525, derive.LineTotal(1,5): error CS1061", string.Join(", ", two.Errors.Select(error => error[..error.IndexOf(": ", error.IndexOf("error", StringComparison.Ordinal), StringComparison.Ordinal)]).Order(StringComparer.Ordinal)));
        Build back = await session.Builder.BuildAsync(LoadOrders.Parts(session.Texts));
        Same("", Names(back));
        return builds[0].Build.Errors[0];
    });

    File.WriteAllText(Environment.GetEnvironmentVariable("VARIA_PROOF_CASES") ?? Path.Combine(Path.GetTempPath(), "varia-quick-cases.json"), JsonSerializer.Serialize(cases));
}

// ---- Times ----

async Task SeriesAsync(string result)
{
    Dictionary<string, Times[]> series = [];
    using (var open = new OpenCompiler())
        foreach ((string name, Func<CompileRequest, Task<CompileResult>> compile) in new (string, Func<CompileRequest, Task<CompileResult>>)[] { ("fresh", Session.Fresh), ("open", open.CompileAsync), ("plain", Session.Plain) })
        {
            // A folder of its own, so that nothing is there already.
            var session = new Session(Path.Combine(work, name), compile);
            await FirstBuildAsync(session);
            List<Times> times = [];
            foreach (Change change in Expected.Changes) times.Add(await TimedAsync(session, change));
            series.Add(name, [.. times]);
            Print(name switch { "fresh" => "A new compile process each time", "open" => "For comparison: a compile process that stays open", _ => "For comparison: a new process each time, compiler not as machine code" }, times);
        }

    var wrong = new Session(Path.Combine(work, "mistakes"), Session.Fresh);
    await FirstBuildAsync(wrong);
    List<double> mistakes = [];
    foreach ((string expression, string text, string error) in Expected.Mistakes)
    {
        long begin = Stopwatch.GetTimestamp();
        Build build = await wrong.Builder.BuildAsync(LoadOrders.Parts(wrong.Texts.SetItem(expression, text)));
        mistakes.Add(Math.Round(Stopwatch.GetElapsedTime(begin).TotalMilliseconds, 1));
        Expect(build.Errors.Any(one => one.StartsWith(error, StringComparison.Ordinal)), $"{error} did not come back");
    }
    Console.WriteLine($"A mistake comes back with its place: middle {Middle(mistakes)} ms, worst {mistakes.Max():0} ms, of {mistakes.Count}");
    File.WriteAllText(result, JsonSerializer.Serialize(new { series, mistakes }));

    // By hand in proof.json: only the PC of P8 decides.
    double worst = series["fresh"].Max(one => one.FirstRow);
    if (Environment.GetEnvironmentVariable("VARIA_PROOF_CASES") is { } file)
        File.WriteAllText(file, JsonSerializer.Serialize(new[] { new { name = "all 20 changes in a row take less than 2 seconds", passed = worst < 2000, detail = $"the slowest took {worst:0} ms" } }));
}

async Task PrepareAsync(string folder)
{
    if (Directory.Exists(folder)) Directory.Delete(folder, recursive: true);
    await FirstBuildAsync(new Session(folder, Session.Fresh));
}

async Task AgainAsync(string folder, int count, string result)
{
    // The number goes into the text, so that no file of an earlier run fits.
    string counter = Path.Combine(folder, "changes.txt");
    int before = File.Exists(counter) ? int.Parse(File.ReadAllText(counter)) : 0;
    var session = new Session(folder, Session.Fresh);
    List<Times> times = [];
    for (int at = 1; at <= count; at++)
    {
        int number = before + at;
        times.Add(await TimedAsync(session, new Change("derive.Vat", $"row.Quantity + {number}m", "load", it => it.Vat = row => row.Quantity + number)));
        File.WriteAllText(counter, number.ToString());
    }
    Print("A new compile process each time", times);
    File.WriteAllText(result, JsonSerializer.Serialize(times));
}

async Task FirstBuildAsync(Session session)
{
    Build build = await session.Builder.BuildAsync(LoadOrders.Parts(session.Texts));
    Expect(build.Errors.Count == 0, string.Join(Environment.NewLine, build.Errors));
    Same(null, session.WrongWith(await session.RunAsync(build), build));
}

async Task<Times> TimedAsync(Session session, Change change)
{
    (Times times, Build build, Ran ran) = await session.ChangeAsync(change, compilerTimes);
    // A fast wrong run must not count.
    Same(null, session.WrongWith(ran, build));
    Same(change.Expression.Split('.')[0], Names(build));
    return times;
}

static void Print(string title, IReadOnlyList<Times> times)
{
    Console.WriteLine($"{title}, {times.Count} changes, milliseconds:");
    Console.WriteLine("  compiler starts  compiles  execution starts  loads  runs | first row | graph ended");
    foreach (Times one in times) Console.WriteLine($"  {one.CompilerStarts,15:0}  {one.Compiles,8:0}  {one.ExecutionStarts,16:0}  {one.Loads,5:0}  {one.Runs,4:0} | {one.FirstRow,9:0} | {one.Whole,11:0}  {one.Change}");
    Console.WriteLine($"  middle {Middle(times.Select(one => one.FirstRow))} ms, worst {times.Max(one => one.FirstRow):0} ms to the first row");
}

static string Middle(IEnumerable<double> values)
{
    double[] sorted = [.. values.Order()];
    return ((sorted[(sorted.Length - 1) / 2] + sorted[sorted.Length / 2]) / 2).ToString("0", CultureInfo.InvariantCulture);
}

// ---- Cases ----

void Case(string name, Func<string?> check) => CaseAsync(name, () => Task.FromResult(check())).GetAwaiter().GetResult();

async Task CaseAsync(string name, Func<Task<string?>> check)
{
    try { cases.Add(new { name, passed = true, detail = await check() }); }
    catch (Exception error) { cases.Add(new { name, passed = false, detail = error.Message }); }
}

static string Names(Build build) => string.Join(", ", build.Compiled.Select(one => one.Part).Order(StringComparer.Ordinal));

/// <summary>Every file below a folder with its time and content.</summary>
static Dictionary<string, string> Files(string folder) => Directory.EnumerateFiles(folder, "*", SearchOption.AllDirectories)
    .ToDictionary(file => Path.GetRelativePath(folder, file), file => $"{File.GetLastWriteTimeUtc(file).Ticks} {Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(file)))}");

static string? Same(string? expected, string? given) => expected == given ? expected : throw new InvalidOperationException($"\"{given}\" and not \"{expected}\"");

static void Expect(bool isTrue, string otherwise)
{
    if (!isTrue) throw new InvalidOperationException(otherwise);
}
