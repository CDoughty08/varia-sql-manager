using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using System.Text.RegularExpressions;
using Varia.Proof.Contract;
using Varia.Proof.Core;
using Varia.Proof.Extensions;
using Varia.Proof.ForEach;

string here = Path.GetFullPath(typeof(Scenario).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Single(item => item.Key == "Folder").Value!);
Assembly contract = typeof(IGraphContainer).Assembly;

// One execution, which may be killed: run <extensions> <scenario> <loop tool> <folder> <number of the point, or 0>
if (args[0] == "run") return await RunAsync(args[1], args[2], args[3], args[4], int.Parse(args[5]));

string work = Directory.CreateTempSubdirectory("varia-for-each-").FullName, compiled = Path.Combine(work, "extensions");
int folders = 0;
List<object> cases = [];
try
{
    await CompileAsync("Loops", [], Sources("loops"));
    await CompileAsync("Group", [], Sources("group"));
    await CompileAsync("Forgetful", ["Loops"], Sources("forgetful"));
    await CompileAsync("Tools", [], Directory.GetFiles(Path.Combine(here, "test", "tools"), "*.cs"));
    if (args[0] == "cases") await CasesAsync();
    else if (args[0] == "time") await TimeAsync(int.Parse(args[1]));
    else throw new ArgumentException($"Unknown part {args[0]}.");
}
finally
{
    // Windows does not delete the files of code that is still loaded, so those few stay behind in the temporary folder.
    foreach (string file in Directory.EnumerateFiles(work, "*", SearchOption.AllDirectories))
    {
        try { File.Delete(file); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }
    try { Directory.Delete(work, recursive: true); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
}
return 0;

async Task CasesAsync()
{
    Toolbox tools = LoadAll(compiled);

    // ---- Killed at every point ----

    Dictionary<string, Run> clean = [];
    int points = 0;
    foreach (Scenario scenario in Scenarios.All())
    {
        await CaseAsync($"killed at every point: {scenario.Name}", async () =>
        {
            clean[scenario.Name] = await CleanAsync(scenario, "For each");
            KillResult result = await KillAsync(scenario, "For each", clean[scenario.Name], twice: false);
            points += result.Killed;
            Expect(result.Wrong.Count == 0, string.Join(Environment.NewLine, result.Wrong.Take(5)));
            return result.ToString();
        });
    }
    await CaseAsync("killed a second time soon after the start: nested, one at a time", async () =>
    {
        Scenario scenario = Scenarios.All().Single(one => one.Name == "nested, one at a time");
        KillResult result = await KillAsync(scenario, "For each", clean[scenario.Name], twice: true);
        Expect(result.Wrong.Count == 0, string.Join(Environment.NewLine, result.Wrong.Take(5)));
        return result.ToString();
    });
    Console.WriteLine($"Points at which a run was killed, all scenarios together: {points}");
    await CaseAsync("a container that counts in memory is right in a clean run and wrong after some kills", async () =>
    {
        Scenario scenario = Scenarios.All("Forgetful for each").Single(one => one.Name == "keep going, one at a time");
        Run forgetful = await CleanAsync(scenario, "Forgetful for each");
        Same(clean[scenario.Name].Text, forgetful.Text);
        KillResult result = await KillAsync(scenario, "Forgetful for each", forgetful, twice: false);
        Expect(result.Wrong.Count > 0, "no kill was noticed");
        return $"{result} The first wrong one: {result.Wrong[0]}";
    });

    // ---- The list, the keys and the number at once ----

    await CaseAsync("two items with the same key are an error before the first item starts", async () =>
    {
        string folder = NewFolder();
        Report report = await RunHereAsync(tools, new("twice", new Lane(Scenarios.Loop("For each", "orders", 2, _ => new[] { "ann", "bob", "Ann", "bob" }, "order",
            new Lane(Scenarios.Write(folder, "write", scope => scope.Get<string>("order"), _ => "text")), key: scope => scope.Get<string>("order")))));
        Same("Items 2 and 4 have the same key \"bob\".", report.Error);
        Expect(report.Outcome == Outcome.Failed && report.Lanes.Count == 1 && !Directory.EnumerateFiles(folder).Any(), "an item started");
        return report.Error!;
    });
    await CaseAsync("three items really run at the same time", async () =>
    {
        // Each step ends only when three of them run.
        Report report = await RunHereAsync(tools, new("meet", new Lane(Scenarios.Loop("For each", "all", 3, _ => new[] { 1, 2, 3 }, "one",
            new Lane(new Node("meet", "Meet") { Settings = new Dictionary<string, Func<Scope, object?>> { ["number"] = _ => 3 } })))));
        Same(null, report.Error);
        return Same("3", $"{Most(report, "all")}");
    });
    await CaseAsync("an empty list succeeds, and a wrong number at once fails", async () =>
    {
        Report empty = await RunHereAsync(tools, new("empty", new Lane(Scenarios.Loop("For each", "none", 1, _ => Array.Empty<int>(), "one", new Lane(new Node("nothing", "Nothing"))))));
        Same("Succeeded []", $"{empty.Outcome} {empty.Work.Single().Result}");
        Report zero = await RunHereAsync(tools, new("zero", new Lane(Scenarios.Loop("For each", "none", 0, _ => new[] { 1 }, "one", new Lane(new Node("nothing", "Nothing"))))));
        return Same("At once is 0, but at least 1 item must run.", zero.Error);
    });

    // ---- The core ----

    await CaseAsync("the core and the contract name no container", () =>
    {
        // "foreach (" is a statement of C#. Everything else that looks like the name of one of the two is a finding.
        var name = new Regex("for[ _-]?each|sequence", RegexOptions.IgnoreCase);
        string[] files = [.. new[] { "core", "contract" }.SelectMany(folder => Directory.EnumerateFiles(Path.Combine(here, folder), "*", SearchOption.AllDirectories))
            .Where(file => !Regex.IsMatch(Path.GetRelativePath(here, file), @"[\\/](bin|obj)[\\/]"))];
        string[] found = [.. files.SelectMany(file => File.ReadLines(file).Select((line, index) => (Place: $"{Path.GetRelativePath(here, file)}:{index + 1}", Text: line)))
            .Where(line => name.IsMatch(line.Text.Replace("foreach (", ""))).Select(line => $"{line.Place}: {line.Text.Trim()}")];
        Expect(files.Length > 5 && files.Any(file => file.EndsWith("Execution.cs")), "the source was not found");
        Expect(found.Length == 0, string.Join(Environment.NewLine, found));
        return Task.FromResult($"{files.Length} files");
    });
    await CaseAsync("the same container works under another name", async () =>
    {
        string folder = Path.Combine(work, "renamed");
        Directory.CreateDirectory(folder);
        string[] sources = [.. Sources("loops").Select(file =>
        {
            string copy = Path.Combine(folder, Path.GetFileName(file));
            File.WriteAllText(copy, File.ReadAllText(file).Replace("Varia.Loops", "Stranger.Code").Replace("Loops.Items", "Code.Items").Replace("For each", "Once per thing"));
            return copy;
        })];
        await CompileAsync("Stranger", [], sources);
        Toolbox strange = new Toolbox().Add(Load("Stranger").Assembly).Add(Load("Group").Assembly).Add(Load("Tools").Assembly);
        Scenario scenario = Scenarios.All("Once per thing").Single(one => one.Name == "nested");
        string files = NewFolder();
        return Same(clean["nested"].Text, Text(await RunHereAsync(strange, scenario.Graph(files)), files)).Length + " characters of result are the same";
    });
    foreach ((string rule, string error) in new[]
    {
        ("same key", "bad started the lane inside twice with the key \"1\"."),
        ("no such lane", "bad started the lane outside, which it does not have."),
        ("hides a variable", "The variable outer of bad would hide one around it."),
        ("takes the name of a node", "The variable nothing of bad has the name of a node."),
        ("too early", "bad finished before it was told that everything inside it has ended."),
        ("waits", "bad waits, but nothing inside it runs."),
        ("two ends at once", "bad finished twice in one answer."),
        ("key is null", "bad gave a name or key that cannot be saved as it is."),
        ("keys that are the same once saved", "bad gave a name or key that cannot be saved as it is."),
        ("variables that are the same once saved", "bad gave a name or key that cannot be saved as it is."),
        ("list without a name", "bad gave a name or key that cannot be saved as it is."),
        ("lists that are the same once saved", "bad gave a name or key that cannot be saved as it is."),
        ("same list", "bad saved a list twice."),
        ("neither succeeded nor failed", "bad finished as NotStarted, but it can only succeed or fail."),
        ("command of its own", "bad gave a command that the core does not know."),
        ("throws", "A mistake in the container.")
    })
        await CaseAsync($"a container that breaks a rule fails: {rule}", async () =>
        {
            Report report = await RunHereAsync(tools, new("rules", new Lane(Scenarios.Loop("For each", "one", 1, _ => new[] { 1 }, "outer", new Lane(new Node("bad", "Rule breaker")
            {
                Settings = new Dictionary<string, Func<Scope, object?>> { ["rule"] = _ => rule },
                Lanes = new Dictionary<string, Lane> { ["inside"] = new Lane(new Node("nothing", "Nothing")) }
            })))));
            // Both lanes that it had started went on to their end first.
            Same("Succeeded, Succeeded", string.Join(", ", report.Lanes.Where(lane => lane.Path.Contains("bad.")).Select(lane => lane.Outcome)));
            return Same(error, report.Work.Single(one => one.Path.EndsWith("/bad")).Error);
        });
    await CaseAsync("a container that ends before it was told of every end fails once, and nothing after it runs", async () =>
    {
        // Both lanes hold an empty loop, so both have ended before the container is asked about the first one.
        Report report = await RunHereAsync(tools, new("early", new Lane(
            new Node("bad", "Rule breaker")
            {
                Settings = new Dictionary<string, Func<Scope, object?>> { ["rule"] = _ => "too early" },
                Lanes = new Dictionary<string, Lane> { ["inside"] = new Lane(Scenarios.Loop("For each", "none", 1, _ => Array.Empty<int>(), "one", new Lane(new Node("nothing", "Nothing")))) }
            },
            new Node("next", "Nothing") { After = ["bad"] })));
        Same("1", $"{report.History.Count(line => line is { What: "work ended", Path: "bad" })}");
        Expect(report.Work.All(one => one.Path != "next"), "the step after it ran");
        return Same("Failed bad finished before it was told that everything inside it has ended.", $"{report.Outcome} {report.Error}");
    });
    await CaseAsync("a container whose object cannot be made fails, and the execution ends", async () =>
    {
        Report report = await RunHereAsync(tools, new("broken", new Lane(new Node("bad", "Broken container"))));
        return Same("Failed It cannot be made.", $"{report.Outcome} {report.Error}");
    });
    await CaseAsync("a second process cannot use the file of a running execution, nor can another graph", async () =>
    {
        string file = Path.Combine(NewFolder(), "run.db");
        Graph one = new("one", new Lane(new Node("nothing", "Nothing"))), other = new("one", new Lane(new Node("something", "Nothing")));
        string locked = "";
        using (var first = new Execution(file, one, tools))
        {
            try { new Execution(file, one, tools).Dispose(); } catch (Microsoft.Data.Sqlite.SqliteException error) { locked = error.Message; }
            Same("Succeeded", $"{(await first.RunAsync()).Outcome}");
        }
        Expect(locked.Contains("locked"), "a second one could open it");
        try { new Execution(file, other, tools).Dispose(); }
        catch (InvalidOperationException error) { return Same("The file belongs to an execution of another graph.", error.Message); }
        throw new CaseFailed("another graph was taken");
    });

    // ---- In a Function ----

    int functions = 0;
    foreach (Scenario scenario in Scenarios.All())
        await CaseAsync($"a Function gives the same items in the same order: {scenario.Name}", async () =>
        {
            Function function = Scenarios.Function(scenario.Name)!;
            string source = new FunctionWriter(tools).Write(function);
            if (scenario.Name == "keep going") Console.WriteLine(source);
            object?[] inputs = scenario.Loop switch
            {
                "copied" => [Scenarios.Files],
                "numbers" => [Scenarios.Numbers],
                "orders" => [Scenarios.Orders],
                _ => [Scenarios.Regions, Scenarios.Parts]
            };
            Dictionary<string, string> written = [];
            (object? items, string? error) = await CallAsync($"Function{++functions}", source, function.Name, [.. inputs, Writer(written)]);
            ReportLine inGraph = clean[scenario.Name].Report.Work.Single(one => one.Path == scenario.Loop);
            Same(inGraph.Error, error);
            Dictionary<string, string> files = new(clean[scenario.Name].Files);
            // What was in the folder before, and the step after the loop, which the Function does not have.
            foreach (string name in Scenarios.Files.Append("sum")) files.Remove(name);
            Same(string.Join("; ", files.OrderBy(file => file.Key, StringComparer.Ordinal)), string.Join("; ", written.OrderBy(file => file.Key, StringComparer.Ordinal)));
            return Same(JsonSerializer.Serialize(inGraph.Result), JsonSerializer.Serialize(items));
        });
    await CaseAsync("a Function refuses two items with the same key before the first item starts", async () =>
    {
        Dictionary<string, string> written = [];
        Function function = Scenarios.Function("keep going")!;
        (_, string? error) = await CallAsync("FunctionKeys", new FunctionWriter(tools).Write(function), function.Name, [new[] { "ann", "bob", "Ann", "bob" }, Writer(written)]);
        Expect(written.Count == 0, "an item started");
        return Same("Items 2 and 4 have the same key \"bob\".", error);
    });
    await CaseAsync("three items of a Function really run at the same time, and never four", async () =>
    {
        int running = 0, most = 0;
        var three = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async Task<int> Meet(string file, string text, bool refuse)
        {
            int now = Interlocked.Increment(ref running);
            lock (three) most = Math.Max(most, now);
            if (now == 3) three.TrySetResult();
            await three.Task.WaitAsync(TimeSpan.FromMinutes(1));
            await Task.Yield();
            Interlocked.Decrement(ref running);
            return 1;
        }
        Function function = Scenarios.Function("three at once")!;
        (_, string? error) = await CallAsync("FunctionMeet", new FunctionWriter(tools).Write(function), function.Name, [Enumerable.Range(1, 200).ToArray(), (Func<string, string, bool, Task<int>>)Meet]);
        Same(null, error);
        return Same("3", $"{most}");
    });

    File.WriteAllText(Environment.GetEnvironmentVariable("VARIA_PROOF_CASES") ?? Path.Combine(work, "cases.json"), JsonSerializer.Serialize(cases));
}

// How long the core needs for an item whose step does nothing. If it grew with the list, a long list would not work.
async Task TimeAsync(int longest)
{
    Toolbox tools = LoadAll(compiled);
    foreach (int count in new[] { 10, 100, 1000, 10_000 }.Where(count => count <= longest))
    {
        List<double> times = [];
        for (int turn = 0; turn < 5; turn++)
        {
            long begin = Stopwatch.GetTimestamp();
            Report report = await RunHereAsync(tools, new("time", new Lane(Scenarios.Loop("For each", "all", 1, _ => Enumerable.Range(1, count), "one", new Lane(new Node("nothing", "Nothing"))))));
            times.Add(Stopwatch.GetElapsedTime(begin).TotalMilliseconds / count);
            Same("Succeeded", $"{report.Outcome}");
        }
        times.Sort();
        Console.WriteLine($"{count} items: {times[2]:0.00} ms per item, {times[4]:0.00} at worst");
    }
}

// ---- The process that may be killed ----

async Task<int> RunAsync(string extensions, string name, string loop, string folder, int killAt)
{
    compiled = extensions;
    int number = 0;
    List<string> passed = [];
    void Point(string point)
    {
        // The lock is not given back, so no other thread comes past a point while the process ends.
        lock (passed)
        {
            passed.Add(point);
            if (++number != killAt) return;
            File.AppendAllText(Path.Combine(folder, "killed"), $"{point}\n");
            Process.GetCurrentProcess().Kill();
            Thread.Sleep(Timeout.Infinite);
        }
    }
    Graph graph = Scenarios.All(loop).Single(scenario => scenario.Name == name).Graph(Path.Combine(folder, "files"));
    using (var execution = new Execution(Path.Combine(folder, "run.db"), graph, LoadAll(extensions), Point)) File.WriteAllText(Path.Combine(folder, "report.json"), JsonSerializer.Serialize(await execution.RunAsync()));
    File.WriteAllLines(Path.Combine(folder, "points"), passed);
    return 0;
}

// ---- The kill test ----

async Task<string> StartAsync(Scenario scenario, string loop, string folder, int killAt)
{
    using var process = Process.Start(new ProcessStartInfo(Compiler.DotNet, [typeof(Scenario).Assembly.Location, "run", compiled, scenario.Name, loop, folder, $"{killAt}"]) { RedirectStandardError = true, CreateNoWindow = true })!;
    using var late = new CancellationTokenSource(TimeSpan.FromMinutes(5));
    try
    {
        string error = await process.StandardError.ReadToEndAsync(late.Token);
        await process.WaitForExitAsync(late.Token);
        return process.ExitCode == 0 ? "" : $"exit code {process.ExitCode} {error}".Trim();
    }
    catch (OperationCanceledException) { process.Kill(entireProcessTree: true); return "it did not end within five minutes"; }
}

string NewRun(Scenario scenario)
{
    string folder = NewFolder(), files = Path.Combine(folder, "files");
    Directory.CreateDirectory(files);
    if (scenario.Loop == "copied") foreach (string file in Scenarios.Files) File.WriteAllText(Path.Combine(files, file), "");
    return folder;
}

async Task<Run> CleanAsync(Scenario scenario, string loop)
{
    string folder = NewRun(scenario);
    string error = await StartAsync(scenario, loop, folder, 0);
    Expect(error == "", error);
    Run run = ReadRun(folder);
    Same("", Faults(scenario, run.Report));
    foreach ((string id, int number) in scenario.AtOnce) Expect(Most(run.Report, id) == number, $"{id} never ran {number} at once");
    return run;
}

async Task<KillResult> KillAsync(Scenario scenario, string loop, Run clean, bool twice)
{
    int killed = 0, secondKills = 0, extraTries = 0;
    List<string> wrong = [], killedAt = [];
    await Parallel.ForEachAsync(Enumerable.Range(1, clean.Points.Length), new ParallelOptions { MaxDegreeOfParallelism = Math.Clamp(Environment.ProcessorCount, 2, 8) }, async (number, _) =>
    {
        string folder = NewRun(scenario), killedFile = Path.Combine(folder, "killed");
        List<string> errors = [await StartAsync(scenario, loop, folder, number)];
        // With several items at once a run can have fewer points than the clean one, and then nothing killed it.
        bool died = File.Exists(killedFile);
        if (died && twice)
        {
            // The first points after a start are those of the save that takes back what was running. Then the work goes on.
            errors.Add(await StartAsync(scenario, loop, folder, number % 7 + 1));
        }
        int deaths = died ? File.ReadAllLines(killedFile).Length : 0;
        errors.Add(deaths > 0 ? await StartAsync(scenario, loop, folder, 0) : "");
        string point = died ? string.Join(", then ", File.ReadAllLines(killedFile)) : "not killed";
        List<string> faults = [];
        if (errors.Count(error => error != "") != deaths || errors[^1] != "") faults.Add(string.Join("; ", errors.Where(error => error != "")));
        else
        {
            Run run = ReadRun(folder);
            if (run.Text != clean.Text) faults.Add($"it ended with {FirstDifference(clean.Text, run.Text)}");
            if (Faults(scenario, run.Report) is { Length: > 0 } fault) faults.Add(fault);
            Interlocked.Add(ref extraTries, run.Report.Work.Sum(one => Math.Max(0, one.Tries - 1)));
        }
        lock (wrong)
        {
            if (died) { killed++; killedAt.Add(File.ReadLines(killedFile).First()); }
            if (deaths > 1) secondKills++;
            if (faults.Count > 0) wrong.Add($"killed at \"{point}\": {string.Join("; ", faults)}");
        }
        Directory.Delete(folder, recursive: true);
    });
    // One at a time, so every point of the clean run must have had its kill.
    if (scenario.OneAtATime) Same(string.Join("\n", clean.Points.Order(StringComparer.Ordinal)), string.Join("\n", killedAt.Order(StringComparer.Ordinal)));
    // Otherwise the order differs a little from run to run, but nearly all of them must have been killed.
    else Expect(killed >= clean.Points.Length * 9 / 10, $"only {killed} of {clean.Points.Length} runs were killed");
    return new(clean.Points.Length, killed, secondKills, extraTries, wrong);
}

Run ReadRun(string folder)
{
    Report report = JsonSerializer.Deserialize<Report>(File.ReadAllText(Path.Combine(folder, "report.json")))!;
    string files = Path.Combine(folder, "files");
    return new(report, Text(report, files), Directory.EnumerateFiles(files).ToDictionary(file => Path.GetFileName(file), File.ReadAllText), File.ReadAllLines(Path.Combine(folder, "points")));
}

// Everything that must be the same after a kill. The tries are not part of it.
static string Text(Report report, string files) => string.Join("\n", (string[])
[
    $"{report.Outcome} {report.Error}",
    .. report.Lanes.Concat(report.Work).Select(line => $"{line.Path} {line.Outcome} {line.Error} {line.Result}").Order(StringComparer.Ordinal),
    .. Directory.EnumerateFiles(files).Order(StringComparer.Ordinal).Select(file => $"file {Path.GetFileName(file)}: {File.ReadAllText(file)}")
]);

static string FirstDifference(string wanted, string got)
{
    string[] left = wanted.Split('\n'), right = got.Split('\n');
    int line = Enumerable.Range(0, Math.Max(left.Length, right.Length)).First(index => index >= left.Length || index >= right.Length || left[index] != right[index]);
    return $"\"{(line < right.Length ? right[line] : "nothing")}\" instead of \"{(line < left.Length ? left[line] : "nothing")}\"";
}

// What the end result alone does not show: work that was done although its end was saved, and too many items at once.
static string Faults(Scenario scenario, Report report)
{
    List<string> faults = [.. report.History.Where(line => line.What != "step began").GroupBy(line => line).Where(group => group.Count() > 1).Select(group => $"{group.Key.What} {group.Count()} times: {group.Key.Path}")];
    HashSet<string> ended = [];
    foreach (HistoryLine line in report.History)
    {
        if (line.What == "work ended") ended.Add(line.Path);
        else if (line.What == "step began" && ended.Contains(line.Path)) faults.Add($"it began again after its end: {line.Path}");
    }
    foreach ((string id, int number) in scenario.AtOnce)
        if (Most(report, id) is var most && most > number) faults.Add($"{id} ran {most} at once, not {number}");
    return string.Join("; ", faults);
}

// The most items that any one loop with this id had open at the same time.
static int Most(Report report, string id)
{
    Dictionary<string, int> open = [];
    int most = 0;
    foreach (HistoryLine line in report.History)
    {
        if (line.What is not ("lane started" or "lane ended") || Regex.Match(line.Path, """^((?:.*/)?([^/]+))\.each\["(?:[^"\\]|\\.)*"\]$""") is not { Success: true } match || match.Groups[2].Value != id) continue;
        most = Math.Max(most, open[match.Groups[1].Value] = open.GetValueOrDefault(match.Groups[1].Value) + (line.What == "lane started" ? 1 : -1));
    }
    return most;
}

// ---- Compiling, loading and calling ----

string[] Sources(string extension) => Directory.GetFiles(Path.Combine(here, "extensions", extension), "*.cs");

async Task CompileAsync(string name, string[] buildsOn, string[] sources)
{
    CompileResult result = await Compiler.CompileAsync(new CompileRequest { Name = name, Sources = sources, Output = Path.Combine(compiled, name), BuildsOn = [.. buildsOn.Select(one => Path.Combine(compiled, one))], Shared = [contract.Location] });
    if (!result.Succeeded) throw new InvalidOperationException(string.Join(Environment.NewLine, result.Errors));
}

Extension Load(string name, params Extension[] buildsOn) => Extension.Load(Path.Combine(compiled, name), buildsOn, [contract], canUnload: false);

Toolbox LoadAll(string folder)
{
    compiled = folder;
    Extension loops = Load("Loops");
    return new Toolbox().Add(loops.Assembly).Add(Load("Group").Assembly).Add(Load("Forgetful", loops).Assembly).Add(Load("Tools").Assembly);
}

async Task<(object? Items, string? Error)> CallAsync(string name, string source, string type, object?[] inputs)
{
    string file = Path.Combine(work, $"{name}.cs");
    File.WriteAllText(file, source);
    await CompileAsync(name, ["Loops"], [file]);
    MethodInfo method = Load(name, Load("Loops")).Assembly.GetType(type)!.GetMethod("RunAsync")!;
    try { return (await (Task<object>)method.Invoke(null, inputs)!, null); }
    catch (Exception error) { return (error.GetType().GetProperty("Items")?.GetValue(error), error.Message); }
}

static Func<string, string, bool, Task<int>> Writer(Dictionary<string, string> written) => async (file, text, refuse) =>
{
    if (refuse) throw new InvalidOperationException($"{file} is refused.");
    await Task.Yield();
    lock (written) written.Add(file, text);
    return text.Length;
};

async Task<Report> RunHereAsync(Toolbox tools, Graph graph)
{
    using var execution = new Execution(Path.Combine(NewFolder(), "run.db"), graph, tools);
    return await execution.RunAsync();
}

string NewFolder() => Directory.CreateDirectory(Path.Combine(work, $"{Interlocked.Increment(ref folders)}")).FullName;

// ---- Cases ----

async Task CaseAsync(string name, Func<Task<string>> check)
{
    long begin = Stopwatch.GetTimestamp();
    (bool passed, string detail) = (true, "");
    try { detail = await check(); }
    catch (Exception error) { (passed, detail) = (false, error is CaseFailed ? error.Message : error.ToString()); }
    cases.Add(new { name, passed, detail });
    Console.WriteLine($"{(passed ? "passed" : "FAILED")} {name} ({Stopwatch.GetElapsedTime(begin).TotalSeconds:0.0} s): {detail}");
}

static string Expect(bool condition, string otherwise) => condition ? "" : throw new CaseFailed(otherwise);
static string Same(string? wanted, string? got) => wanted == got ? got ?? "" : throw new CaseFailed($"Expected {wanted ?? "nothing"}, but got {got ?? "nothing"}");

internal sealed class CaseFailed(string message) : Exception(message);
internal sealed record Run(Report Report, string Text, Dictionary<string, string> Files, string[] Points);
internal sealed record KillResult(int Points, int Killed, int KilledTwice, int ExtraTries, List<string> Wrong)
{
    public override string ToString() => $"{Points} points in the clean run, {Killed} runs killed{(KilledTwice > 0 ? $", {KilledTwice} of them twice" : "")}, {ExtraTries} extra tries, {Wrong.Count} wrong.";
}
