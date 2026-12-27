using System.Collections.Concurrent;
using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Microsoft.Data.Sqlite;
using Varia.Proof.Contract;
using Varia.Proof.Core;
using Varia.Proof.Extensions;
using Varia.Proof.Stop;

const string Ignores = "ends in spite of the Stop", Stopped = "The execution was stopped.", Canceled = "The execution was canceled.", LimitReached = "The time limit was reached.";
string here = Path.GetFullPath(typeof(Graphs).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Single(item => item.Key == "Folder").Value!);
Assembly[] shared = [typeof(IGraphContainer).Assembly, typeof(StopSign).Assembly];
TimeSpan enough = TimeSpan.FromSeconds(60), late = TimeSpan.FromMinutes(2);

// One execution in a process of its own: child <extensions> <number of the case> <folder>
if (args[0] == "child") return await ChildAsync(args[1], int.Parse(args[2]), args[3]);

// Stands for a process that hangs so badly that it cannot say anything any more.
if (args[0] == "stuck") Thread.Sleep(Timeout.Infinite);
// These stand for others that do not say why they end: <what> <folder>
if (args[0] == "says nothing") return 0;
if (args[0] == "dies") return 1;
if (args[0] is "all done" or "all done, but it fails at its end")
{
    using var last = new StopRun(args[1], TimeSpan.FromSeconds(1));
    last.Finish();
    return args[0] == "all done" ? 0 : 1;
}
if (args[0] == "stuck in a cleanup")
{
    using var hangs = new StopRun(args[1], TimeSpan.FromSeconds(0.5));
    hangs.BeginCleanup(hangs.Work);
    Thread.Sleep(Timeout.Infinite);
}

string work = Directory.CreateTempSubdirectory("varia-stop-").FullName, compiled = Path.Combine(work, "extensions");
int folders = 0;
ConcurrentDictionary<int, object> cases = [];
List<(string Name, Func<Task<string>> Check)> waiting = [];
try
{
    await CompileAllAsync();
    Tools tools = LoadAll(compiled);
    if (args[0] == "cases") { AddCases(tools); await RunCasesAsync(Math.Clamp(Environment.ProcessorCount, 2, 8)); }
    else if (args[0] == "query") { AddQueries(tools); await RunCasesAsync(1); }
    else if (args[0] == "times") { AddTimes(tools); await RunCasesAsync(1); }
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

void AddCases(Tools tools)
{
    // ---- Every kind of Stop at every moment ----

    string[] kinds = ["Stop", "cancel", "time limit"];
    foreach (string kind in kinds)
        foreach (string place in Graphs.Places)
            foreach (string moment in Graphs.Moments)
                foreach (string how in Hows(moment))
                    foreach (bool second in new[] { false, true })
                    {
                        if (second && moment == "before the first step") continue;
                        Case($"{kind} {moment}, {place}{(how == "ends" ? "" : $", work {how}")}{(second ? ", and Stop again in each cleanup" : "")}", async () => { await TableAsync(tools, kind, place, moment, how, second, Mistake.None); return "each cleanup ran once, from the inside out"; });
                    }
    foreach (string place in Graphs.Places)
    {
        Case($"the table notices a Stop that also ends the cleanup, {place}", () => NoticedAsync(tools, place, Mistake.StopAlsoEndsCleanup, second: false));
        Case($"the table notices a second Stop that ends the cleanup, {place}", () => NoticedAsync(tools, place, Mistake.SecondStopEndsCleanup, second: true));
        Case($"without a Stop everything runs once, {place}", async () =>
        {
            Ran ran = await RunAsync(tools, log => place == "graph" ? Graphs.Nested(log, "never", "ends") : Graphs.Calls(log, Name("never", "ends")), enough);
            Same("Succeeded", $"{ran.Report.Report.Outcome}");
            return Clean(ran, Graphs.Expected("never"));
        });
    }
    Case("a real time limit, counted from the start", async () =>
    {
        Ran ran = await RunAsync(tools, log => Graphs.Nested(log, "during the work", "loops"), enough, limit: TimeSpan.FromSeconds(1));
        Same(LimitReached, ran.Report.Stopped);
        return Clean(ran, Graphs.Expected("during the work"));
    });

    foreach (string place in Graphs.Places)
        Case($"work that ends well in spite of a Stop has succeeded, and nothing begins after it, {place}", async () =>
        {
            Ran ran = await RunAsync(tools, log => place == "graph" ? Graphs.Nested(log, "during the work", Ignores) : Graphs.Calls(log, Name("during the work", Ignores)), enough, At("work began", run => run.Stop(Stopped)));
            Clean(ran, "first began", "first ended", "work began", "work ended", "inner cleanup began", "inner cleanup ended", "outer cleanup began", "outer cleanup ended");
            if (place == "graph") Same("Succeeded", $"{ran.Report.Report.Work.Single(one => one.Path.EndsWith("/work")).Outcome}");
            return Same("Failed", $"{ran.Report.Report.Outcome}");
        });

    // ---- Failures without a Stop ----

    Case("work that fails: the cleanups run from the inside out", async () =>
    {
        Ran ran = await RunAsync(tools, log => Graphs.Nested(log, "during the work", "fails"), enough);
        Clean(ran, Graphs.Expected("during the work"));
        return Same("Failed work failed.", $"{ran.Report.Report.Outcome} {ran.Report.Report.Error}");
    });
    Case("work that fails in a Function: the cleanups run from the inside out", async () =>
    {
        Ran ran = await RunAsync(tools, log => Graphs.Calls(log, Name("during the work", "fails")), enough);
        Clean(ran, Graphs.Expected("during the work"));
        return Same("Failed work failed.", $"{ran.Report.Report.Outcome} {ran.Report.Report.Error}");
    });
    Case("a cleanup that fails fails its container, and the outer one runs", async () =>
    {
        Ran ran = await RunAsync(tools, log => TwoDeep(log, Graphs.Work(log, "work", "ends"), Graphs.Work(log, "inner cleanup", "fails")), enough);
        Log(ran, "work began", "work ended", "inner cleanup began", "outer cleanup began", "outer cleanup ended");
        Same("Failed inner cleanup failed.", $"{ran.Report.Report.Outcome} {ran.Report.Report.Error}");
        return Same("outer.steps[\"\"]/inner.finally[\"\"]", string.Join(", ", ran.Report.NotCleanedUp));
    });
    Case("the cleanup of a container whose code has a mistake runs", async () =>
    {
        Ran ran = await RunAsync(tools, log => new("broken", new Lane(Graphs.Sequence("outer", new Lane(new Node("broken", "Broken container")
        {
            Lanes = new Dictionary<string, Lane> { ["steps"] = new Lane(Graphs.Work(log, "work", "ends")), ["finally"] = new Lane(Graphs.PutBack(log, "inner cleanup")) }
        }), new Lane(Graphs.PutBack(log, "outer cleanup"))))), enough);
        Clean(ran, "work began", "work ended", "inner cleanup began", "inner cleanup ended", "outer cleanup began", "outer cleanup ended");
        return Same("A mistake in the container.", ran.Report.Report.Error);
    });

    foreach (string place in Graphs.Places)
        Case($"the cleanup of a For each without items runs, {place}", async () =>
        {
            Ran ran = await RunAsync(tools, log => place == "graph" ? new("items", new Lane(Graphs.Each("items", 0, 2, false, new Lane(Graphs.Work(log, "work", "ends")), new Lane(Graphs.PutBack(log, "loop cleanup"))))) : Graphs.Calls(log, "NoItems"), enough);
            Same("Succeeded", $"{ran.Report.Report.Outcome}");
            return Clean(ran, "loop cleanup began", "loop cleanup ended");
        });
    foreach ((string gives, string saved, string end) in new[]
    {
        ("a list", "\"one\", 2", "Succeeded \"result\""), ("a list that cannot be saved", "", "Failed null"), ("a result that cannot be saved", "", "Failed null"),
        ("a result that is nested 64 deep", "", $"Succeeded {new string('[', 64)}{new string(']', 64)}"), ("a state that is nested 64 deep", "", "Succeeded \"result\""), ("a variable that is nested 64 deep", "", "Failed null")
    })
        Case($"the cleanup of a container runs if its last answer has {gives}", async () =>
        {
            string file = "";
            Ran ran = await RunAsync(tools, log =>
            {
                file = Path.Combine(Path.GetDirectoryName(log)!, "run.db");
                return new("saves", new Lane(new Node("saves", "Saves at its end")
                {
                    Settings = new Dictionary<string, Func<Scope, object?>> { ["gives"] = _ => gives },
                    Lanes = new Dictionary<string, Lane> { ["steps"] = new Lane(Graphs.Work(log, "work", "ends")), ["finally"] = new Lane(Graphs.PutBack(log, "cleanup")) }
                }));
            }, enough);
            Clean(ran, "work began", "work ended", "cleanup began", "cleanup ended");
            Same(end, $"{ran.Report.Report.Outcome} {ran.Report.Report.Work.Single(one => one.Path == "saves").Result?.GetRawText()}");
            using var data = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = file, Pooling = false }.ToString());
            data.Open();
            using SqliteCommand read = data.CreateCommand();
            read.CommandText = "SELECT value FROM list WHERE name = 'last' ORDER BY place";
            using SqliteDataReader rows = read.ExecuteReader();
            List<string> values = [];
            while (rows.Read()) values.Add(rows.GetString(0));
            Same(saved, string.Join(", ", values));
            return "it ran, and what could be saved was saved";
        });
    Case("the cleanup of a container that breaks a rule does not run, and is listed", async () =>
    {
        Ran ran = await RunAsync(tools, log => TwoDeep(log, new Node("saves", "Saves at its end")
        {
            Settings = new Dictionary<string, Func<Scope, object?>> { ["gives"] = _ => "two ends" },
            Lanes = new Dictionary<string, Lane> { ["steps"] = new Lane(Graphs.Work(log, "work", "ends")), ["finally"] = new Lane(Graphs.PutBack(log, "cleanup")) }
        }, Graphs.PutBack(log, "inner cleanup")), enough);
        Log(ran, "work began", "work ended", "inner cleanup began", "inner cleanup ended", "outer cleanup began", "outer cleanup ended");
        return Same("outer.steps[\"\"]/inner.steps[\"\"]/saves.finally[\"\"]", string.Join(", ", ran.Report.NotCleanedUp));
    });

    // ---- The time of a cleanup ----

    foreach ((string name, Func<string, Graph> graph, string owed) in new (string, Func<string, Graph>, string)[]
    {
        ("in a graph, waiting", log => TwoDeep(log, Graphs.Work(log, "work", "waits for the token"), Graphs.PutBack(log, "inner cleanup", 600)), "outer.steps[\"\"]/inner.finally[\"\"]"),
        ("in a graph, looping", log => TwoDeep(log, Graphs.Work(log, "work", "waits for the token"), Graphs.Work(log, "inner cleanup", "loops")), "outer.steps[\"\"]/inner.finally[\"\"]"),
        ("in a Function, waiting", log => Graphs.Calls(log, "SlowWait"), "call: inner"),
        ("in a Function, looping", log => Graphs.Calls(log, "SlowLoop"), "call: inner"),
        ("in a graph, although it comes to its end later", log => TwoDeep(log, Graphs.Work(log, "work", "waits for the token"), Graphs.Work(log, "inner cleanup", "ends after its time")), "outer.steps[\"\"]/inner.finally[\"\"]"),
        ("in a Function, although it comes to its end later", log => Graphs.Calls(log, "SlowEnd"), "call: inner")
    })
        Case($"a cleanup that takes too long has failed, and the outer one runs: {name}", async () =>
        {
            Ran ran = await RunAsync(tools, graph, TimeSpan.FromSeconds(1), At("work began", run => run.Stop(Stopped)));
            Log(ran, ["work began", "inner cleanup began", .. name.EndsWith("later") ? ["inner cleanup ended"] : Array.Empty<string>(), "outer cleanup began", "outer cleanup ended"]);
            Same(owed, string.Join(", ", ran.Report.NotCleanedUp));
            if (!name.Contains("Function")) Expect(ran.Report.Report.Work.Single(one => one.Path.EndsWith("inner cleanup")).Error!.StartsWith("The cleanup took longer than 1 seconds."), "it failed for another reason");
            return Same("Failed", $"{ran.Report.Report.Outcome}");
        });
    Case("the time of each cleanup counts from its own beginning", async () =>
    {
        // Together they take longer than the time that each one has.
        Ran ran = await RunAsync(tools, log => TwoDeep(log, Graphs.Work(log, "work", "waits for the token"), Graphs.PutBack(log, "inner cleanup", 2.5), 2.5), TimeSpan.FromSeconds(4), At("work began", run => run.Stop(Stopped)));
        return Clean(ran, "work began", "inner cleanup began", "inner cleanup ended", "outer cleanup began", "outer cleanup ended");
    });
    Case("without a Stop a cleanup has no limit, and one that runs already has its whole time from the Stop on", async () =>
    {
        Ran ran = await RunAsync(tools, log => TwoDeep(log, Graphs.Work(log, "work", "ends"), Graphs.PutBack(log, "inner cleanup", 5)), TimeSpan.FromSeconds(3), (run, line) =>
        {
            if (line == "inner cleanup began") _ = Task.Delay(TimeSpan.FromSeconds(3.5)).ContinueWith(_ => run.Stop(Stopped));
        });
        Same(Stopped, ran.Report.Stopped);
        return Clean(ran, "work began", "work ended", "inner cleanup began", "inner cleanup ended", "outer cleanup began", "outer cleanup ended");
    });

    Case("a container that hangs in one cleanup does not use up the time of the cleanup beside it", async () =>
    {
        // The core waits for it until the time of its cleanup is over. "part" cannot begin before that.
        Ran ran = await RunAsync(tools, log => new("beside", new Lane(
            Graphs.Sequence("left", new Lane(Graphs.Work(log, "work", "waits for the token")), new Lane(Graphs.Wait(log, "first part", "it hangs"), Graphs.PutBack(log, "part", 1, after: "first part"))),
            Graphs.Sequence("right", new Lane(Graphs.Work(log, "other work", "ends")), new Lane(Graphs.NeverAnswers(log, "hangs", "at its start", "loop", new Lane(Graphs.Work(log, "never", "ends"))))))), TimeSpan.FromSeconds(2),
            At("other work ended", run => run.Stop(Stopped)));
        Expect(ran.Lines[^2..] is ["part began", "part ended"], $"the cleanup did not go on: {string.Join(", ", ran.Lines)}");
        Same("", string.Join(", ", ran.Report.Unknown));
        return Same("right.finally[\"\"]", string.Join(", ", ran.Report.NotCleanedUp));
    });
    Case("a container for which the core did not wait gets nothing more from the file of the core", async () =>
    {
        Ran ran = await RunAsync(tools, log => new("asks", new Lane(Graphs.Wait(log, "other work", "it hangs"), Graphs.NeverAnswers(log, "hangs", "when its lane has ended", "asks", new Lane(Graphs.Work(log, "work", "ends")), new Lane(Graphs.PutBack(log, "cleanup"))))), enough, At("other work ended", run => run.Stop(Stopped)));
        Same("", string.Join(", ", ran.Report.NotCleanedUp));
        return Same("cleanup began, cleanup ended, it hangs, it was refused, other work began, other work ended, work began, work ended", string.Join(", ", ran.Lines.Order(StringComparer.Ordinal)));
    });
    Case("only the cleanups beside it get back the time for which a container holds the core, and not those around it", () =>
    {
        using var run = new StopRun(NewFolder(), TimeSpan.FromSeconds(2));
        StopScope around = run.BeginCleanup(run.Work), inside = run.BeginCleanup(around), beside = run.BeginCleanup(run.Work);
        run.Stop(Stopped);
        run.Hold(inside);
        Expect(SpinWait.SpinUntil(() => inside.Why is not null && around.Why is not null, late), "the time of the two was never over");
        Expect(beside.Why is null, "the one beside it ran out too");
        run.Release();
        Expect(SpinWait.SpinUntil(() => beside.Why is not null, late), "the time of the one beside it was never over");
        return Task.FromResult("it got as much as it had lost, and no more");
    });

    // ---- Loops ----

    foreach ((string name, Func<string, Graph> graph) in new (string, Func<string, Graph>)[]
    {
        ("graph", log => new("items", new Lane(Graphs.Each("items", 6, 2, true, new Lane(Graphs.Sequence("one", new Lane(Graphs.Work(log, "work", "waits for the token")), new Lane(Graphs.PutBack(log, "item cleanup")))), new Lane(Graphs.PutBack(log, "loop cleanup")))))),
        ("Function", log => Graphs.Calls(log, "Items"))
    })
        Case($"For each with Keep going, two of six at once: the two clean up, no other begins, {name}", async () =>
        {
            int began = 0;
            Ran ran = await RunAsync(tools, graph, enough, (run, line) => { if (line == "work began" && Interlocked.Increment(ref began) == 2) run.Stop(Stopped); });
            string[] items = ran.Lines[..^2];
            Same("item cleanup began, item cleanup began, item cleanup ended, item cleanup ended, work began, work began", string.Join(", ", items.Order(StringComparer.Ordinal)));
            Same("loop cleanup began, loop cleanup ended", string.Join(", ", ran.Lines[^2..]));
            Same("", string.Join(", ", ran.Report.NotCleanedUp));
            if (name == "graph") Same("items.each[\"1\"], items.each[\"2\"]", string.Join(", ", ran.Report.Report.Lanes.Select(lane => lane.Path).Where(path => path.EndsWith("]") && path.StartsWith("items.each") && !path.Contains('/'))));
            return Same(Stopped, ran.Report.Stopped);
        });
    foreach (string place in new[] { "Functions in a graph", "Function", "C# of an author", Graphs.UntilTheFirstWait })
        foreach (string how in Graphs.GoesOnAtOnce)
            Case($"the cleanup of one piece of work does not hold back the Stop of those beside it: {place}, {how}", async () =>
            {
                int began = 0;
                // The last one has only said that it begins, so it gets a moment to wait too.
                Ran ran = await RunAsync(tools, log => Graphs.Meeting(log, place, how), TimeSpan.FromSeconds(20), (run, line) => { if (line == "work began" && Interlocked.Increment(ref began) == 5) _ = Task.Delay(100).ContinueWith(_ => run.Stop(Stopped)); });
                Same("", string.Join(", ", ran.Report.NotCleanedUp));
                Same(Stopped, ran.Report.Stopped);
                Same(string.Join(", ", new[] { "cleanup began", "cleanup ended", "work began" }.SelectMany(line => Enumerable.Repeat(line, 5))), string.Join(", ", ran.Lines.Order(StringComparer.Ordinal)));
                return "all five cleanups ran at the same time";
            });
    Case("what began in a piece of work that is over still learns of a Stop", async () =>
    {
        Ran ran = await RunAsync(tools, log => new("later", new Lane(Graphs.Sequence("outer", new Lane(Graphs.Step("Wait later", log, "work")), new Lane(Graphs.PutBack(log, "outer cleanup"))))), enough, At("work began", run => run.Stop(Stopped)));
        return Clean(ran, "work began", "outer cleanup began", "outer cleanup ended");
    });
    foreach (string how in Graphs.GoesOnAtOnce)
        Case($"work that a step left behind does not hold back the Stop of a later step, although its cleanup hangs: {how}", async () =>
        {
            Ran ran = await RunAsync(tools, log => new("behind", new Lane(Graphs.Sequence("outer", new Lane(Graphs.Step("Leaves work behind", log, "leaves", null, ("how", _ => how)), Graphs.Step("Waits and cleans up", log, "waits", "leaves")), new Lane(Graphs.PutBack(log, "outer cleanup"))))), enough, At("work began", run => _ = Task.Delay(1000).ContinueWith(_ => run.Stop(Stopped))));
            Same("", string.Join(", ", ran.Report.NotCleanedUp));
            // The cleanup that hangs has a thread of its own, so it can begin at any time after the Stop, or after the end.
            return Same("work began, own cleanup ended, outer cleanup began, outer cleanup ended", string.Join(", ", ran.Lines.Where(line => !line.StartsWith("left "))));
        });
    foreach (int pieces in new[] { 20_000, 300 })
        Case($"{pieces} pieces that are over learn of a Stop {(pieces == 300 ? "beside each other, although each one hangs" : "without a thread for each")}", () =>
        {
            using var run = new StopRun(NewFolder(), enough);
            using var all = new CountdownEvent(pieces);
            using var told = new ManualResetEventSlim();
            var threads = new ConcurrentDictionary<int, bool>();
            using (StopSign.Enter(run.Work, "step"))
                for (int piece = 0; piece < pieces; piece++)
                {
                    using (StopSign.Apart()) StopSign.Token.Register(() =>
                    {
                        threads.TryAdd(Environment.CurrentManagedThreadId, true);
                        // Otherwise the first threads could be done with all before the others have begun.
                        told.Wait(late);
                        all.Signal();
                        // None goes on before the last one has begun.
                        if (pieces == 300) all.Wait(late);
                    });
                }
            run.Stop(Stopped);
            told.Set();
            Expect(all.Wait(late), $"{all.CurrentCount} did not learn of it");
            Expect(pieces == 300 ? threads.Count == pieces : threads.Count < pieces / 10, $"it took {threads.Count} threads");
            return Task.FromResult($"{threads.Count} threads");
        });
    foreach (string kind in (string[])Load("StopTools").Assembly.GetType("Varia.StopTools.Endless")!.GetField("Kinds")!.GetValue(null)!)
        Case($"an endless loop in compiled code ends: {kind}", async () =>
        {
            Ran ran = await RunAsync(tools, log => TwoDeep(log, Graphs.Step("Endless", log, "endless", null, ("kind", _ => kind)), Graphs.PutBack(log, "inner cleanup")), enough, At("endless began", run => run.Stop(Stopped)));
            Clean(ran, "endless began", "inner cleanup began", "inner cleanup ended", "outer cleanup began", "outer cleanup ended");
            return Same("outer.steps[\"\"]/inner.steps[\"\"]/endless Failed", ran.Report.Report.Work.Where(one => one.Path.EndsWith("/endless")).Select(one => $"{one.Path} {one.Outcome}").Single());
        });
    Case("finally blocks and Dispose in the C# of an author run to their end", async () =>
    {
        Ran ran = await RunAsync(tools, log => new("own", new Lane(Graphs.Step("Own cleanup", log, "own"))), enough, At("own work began", run => run.Stop(Stopped)));
        return Clean(ran, "own work began", "inner finally ended", "outer finally ended, old token stopped", "DisposeAsyncCore with a result ended", "DisposeAsyncCore with an arrow ended", "DisposeAsync with an arrow ended", "DisposeAsync ended", "Dispose with an arrow ended", "Dispose ended");
    });
    Case("the checks move nothing to another line", () =>
    {
        string source = File.ReadAllText(Path.Combine(here, "test", "tools", "Tools.cs")), added = LoopChecks.Add(source);
        string[] before = source.Split('\n'), after = added.Split('\n');
        Same($"{before.Length}", $"{after.Length}");
        // The old line is still in the new one, with the added parts between. Only the arrow of a Dispose goes away.
        for (int line = 0; line < before.Length; line++)
        {
            string old = before[line].Replace("Dispose() =>", "Dispose()").Replace("Dispose(bool _) =>", "Dispose(bool _)").Replace("DisposeAsync() =>", "DisposeAsync()").Replace("DisposeAsyncCore() =>", "DisposeAsyncCore()");
            int found = 0;
            foreach (char letter in after[line]) if (found < old.Length && old[found] == letter) found++;
            Expect(found == old.Length, $"line {line + 1} changed");
        }
        return Task.FromResult($"{added.Split("StopSign.Check()").Length - 1} checks and {added.Split("StopSign.Cleanup(").Length - 1} cleanups were added");
    });

    Case("cleanups beside each other or inside another one do not use up what a step has, and those one after the other do", () =>
    {
        const int Most = StopJournal.MostInARow;
        Same("False False True", $"{TooMany(run => Beside(run, 3 * Most))} {TooMany(run => { using (StopSign.Cleanup()) InARow(3 * Most); })} {TooMany(_ => InARow(Most))}");
        return Task.FromResult(Same("False", $"{TooMany(_ => InARow(Most - 1))}"));

        bool TooMany(Action<StopRun> act)
        {
            string folder = NewFolder();
            using var run = new StopRun(folder, enough);
            run.Stop(Stopped);
            using (StopSign.Enter(run.Work, "step"))
            {
                act(run);
                using (StopSign.Cleanup())
                {
                    StopJournal journal = StopJournal.Read(folder);
                    return journal.TooMany(journal.Running.Single());
                }
            }
        }

        static void InARow(int count)
        {
            for (int one = 0; one < count; one++) StopSign.Cleanup().Dispose();
        }

        // All have begun before the first one ends.
        static void Beside(StopRun run, int count)
        {
            List<StopSign.Entered> open = [];
            for (int one = 0; one < count; one++)
            {
                using (StopSign.Enter(run.Work, "step")) open.Add(StopSign.Cleanup());
            }
            foreach (StopSign.Entered one in open) one.Dispose();
        }
    });

    Case("each piece of work that began before the Stop has a count of its own, and those that begin later share one", () =>
    {
        const int Most = StopJournal.MostInARow;
        string folder = NewFolder();
        using var run = new StopRun(folder, enough);
        using (StopSign.Enter(run.Work, "step"))
        {
            using (StopSign.Apart())
            {
                run.Stop(Stopped);
                for (int one = 0; one < Most - 1; one++) StopSign.Cleanup().Dispose();
            }
            for (int one = 0; one < Most - 1; one++)
            {
                using (StopSign.Apart()) StopSign.Cleanup().Dispose();
            }
            Same("False", TooMany());
            using (StopSign.Apart()) StopSign.Cleanup().Dispose();
            return Task.FromResult(Same("True", TooMany()));
        }

        // One that was due before the Stop is not counted, so it does not change the count.
        string TooMany()
        {
            using (StopSign.Cleanup(late: false)) Same("0", $"{StopJournal.Read(folder).Running.Count(StopJournal.Read(folder).TooMany)}");
            using (StopSign.Cleanup())
            {
                StopJournal journal = StopJournal.Read(folder);
                return $"{journal.TooMany(journal.Running.Single())}";
            }
        }
    });

    // ---- A result that nobody knows ----

    foreach (bool stop in new[] { false, true })
        Case($"a step with a lost reply that is set to Run it again {(stop ? "is not repeated after a Stop" : "is repeated without a Stop")}", async () =>
        {
            Ran ran = await RunAsync(tools, log => TwoDeep(log, Graphs.Step("Lost reply", log, "lost", null, (GuardedStep.RunItAgain, _ => true)), Graphs.PutBack(log, "inner cleanup")), enough,
                (run, line) => { if (stop && line == "lost reply began") run.Stop(Stopped); });
            Clean(ran, ["lost reply began", .. stop ? Array.Empty<string>() : ["lost reply began", "lost reply ended"], "inner cleanup began", "inner cleanup ended", "outer cleanup began", "outer cleanup ended"]);
            Same(stop ? "outer.steps[\"\"]/inner.steps[\"\"]/lost" : "", string.Join(", ", ran.Report.Unknown));
            return Same(stop ? "Failed" : "Succeeded", $"{ran.Report.Report.Outcome}");
        });

    foreach ((string then, string why) in new[] { ("loops", Stopped), ("fails", "The login failed.") })
        Case($"the result of a lost reply stays unknown if the second try {(then == "loops" ? "is stopped" : then)}", async () =>
        {
            Ran ran = await RunAsync(tools, log => TwoDeep(log, Graphs.Step("Lost reply", log, "lost", null, (GuardedStep.RunItAgain, _ => true), ("then", _ => then)), Graphs.PutBack(log, "inner cleanup")), enough, At("second try began", run => run.Stop(Stopped)));
            Clean(ran, ["lost reply began", "lost reply began", .. then == "loops" ? ["second try began"] : Array.Empty<string>(), "inner cleanup began", "inner cleanup ended", "outer cleanup began", "outer cleanup ended"]);
            Same(why, ran.Report.Report.Error);
            return Same("outer.steps[\"\"]/inner.steps[\"\"]/lost", string.Join(", ", ran.Report.Unknown));
        });

    // Its exception does not arrive at the guard in any of these, or not as what it is.
    const string LostStep = "outer.steps[\"\"]/inner.steps[\"\"]/";
    foreach (string function in Graphs.LostFunctions().Select(one => one.Name).Where(name => !name.StartsWith("Again")))
        Case($"a lost reply in a Function is not forgotten: {function}", async () =>
        {
            bool stops = function == "LostAndSlowCleanup";
            Ran ran = await RunAsync(tools, log => TwoDeep(log, Graphs.Call(log, function), Graphs.PutBack(log, "inner cleanup")), stops ? TimeSpan.FromSeconds(1) : enough, At("own cleanup began", run => { if (stops) run.Stop(Stopped); }));
            Expect(ran.Lines[^4..] is ["inner cleanup began", "inner cleanup ended", "outer cleanup began", "outer cleanup ended"], $"the cleanups did not run: {string.Join(", ", ran.Lines)}");
            // After a Stop the graph itself says that it was stopped.
            string error = ran.Report.Report.Work.Single(one => one.Path.StartsWith(LostStep)).Error!;
            Expect(error.StartsWith("The reply was lost."), $"it failed for another reason: {error}");
            return Same($"{LostStep}call", string.Join(", ", ran.Report.Unknown));
        });
    foreach (string where in (string[])Load("StopTools").Assembly.GetType("Varia.StopTools.LostBelow")!.GetField("Places")!.GetValue(null)!)
        Case($"a lost reply in the C# of a step is not forgotten: {where}", async () =>
        {
            bool stops = where.EndsWith("after a Stop");
            Ran ran = await RunAsync(tools, log => TwoDeep(log, Graphs.Step("Lost below", log, "lost", null, ("where", _ => where)), Graphs.PutBack(log, "inner cleanup")), stops ? TimeSpan.FromSeconds(1) : enough, At("own cleanup began", run => run.Stop(Stopped)));
            Clean(ran, ["work began", .. stops ? ["own cleanup began"] : Array.Empty<string>(), "inner cleanup began", "inner cleanup ended", "outer cleanup began", "outer cleanup ended"]);
            // After a Stop the graph itself says that it was stopped.
            string error = ran.Report.Report.Work.Single(one => one.Path.StartsWith(LostStep)).Error!;
            Expect(error.StartsWith("The reply was lost."), $"it failed for another reason: {error}");
            return Same($"{LostStep}lost", string.Join(", ", ran.Report.Unknown));
        });
    foreach (string function in Graphs.LostFunctions().Select(one => one.Name).Where(name => name.StartsWith("Again")))
        Case($"a Function that is set to Run it again is repeated after a lost reply inside it: {function}", async () =>
        {
            Ran ran = await RunAsync(tools, log => TwoDeep(log, Graphs.Call(log, function, again: true), Graphs.PutBack(log, "inner cleanup")), enough);
            Same("Succeeded", $"{ran.Report.Report.Outcome}");
            Same("2 1", $"{ran.Lines.Count(line => line == $"{function} began")} {ran.Lines.Count(line => line == $"{function} ended")}");
            return Same("", string.Join(", ", ran.Report.Unknown));
        });
    Case("a reply that is lost while the next try runs is not settled by it", () =>
    {
        using var run = new StopRun(NewFolder(), enough);
        run.MarkUnknown("step", "first");
        int before = run.Losses("step");
        run.MarkUnknown("step", "late");
        Same("late step", $"{run.MarkKnown("step", before)} {string.Join(", ", run.Unknown)}");
        return Task.FromResult(Same(" ", $"{run.MarkKnown("step", run.Losses("step"))} {string.Join(", ", run.Unknown)}"));
    });

    Case("a step with a lost reply in a cleanup, set to Run it again, is repeated also after a Stop", async () =>
    {
        Ran ran = await RunAsync(tools, log => TwoDeep(log, Graphs.Work(log, "work", "waits for the token"), Graphs.Step("Lost reply", log, "lost", null, (GuardedStep.RunItAgain, _ => true))), enough, At("work began", run => run.Stop(Stopped)));
        Clean(ran, "work began", "lost reply began", "lost reply began", "lost reply ended", "outer cleanup began", "outer cleanup ended");
        return Same("", string.Join(", ", ran.Report.Unknown));
    });

    Case("a step with a lost reply that is not set to Run it again is not repeated", async () =>
    {
        Ran ran = await RunAsync(tools, log => TwoDeep(log, Graphs.Step("Lost reply", log, "lost"), Graphs.PutBack(log, "inner cleanup")), enough);
        Clean(ran, "lost reply began", "inner cleanup began", "inner cleanup ended", "outer cleanup began", "outer cleanup ended");
        return Same("outer.steps[\"\"]/inner.steps[\"\"]/lost", string.Join(", ", ran.Report.Unknown));
    });

    // ---- Ordinary work ----

    Case("a loop in compiled code ends after a Stop, and the cleanup runs", async () => $"{(await EndsAsync(tools, "loop", null)).Step.TotalMilliseconds:0.0} ms");
    Case("a file that is being read ends after a Stop, and the cleanup runs", async () => $"{(await EndsAsync(tools, "file", BigFile(64))).Step.TotalMilliseconds:0.0} ms");

    // ---- A process of its own ----

    Case("the watching process writes down which cleanup ran out of time if the one that hangs cannot", async () =>
    {
        string folder = NewFolder(), cleanup;
        using (var run = new StopRun(folder, enough))
        {
            run.Stop(Stopped);
            cleanup = run.BeginCleanup(run.Work).Id;
        }
        Same("2 1", await WatchAsync(folder, "stuck", "all done"));
        using var next = new StopRun(folder, enough);
        Expect(next.Scope(cleanup).Why is not null, "the next process would begin it again");
        return "the next process does not begin it again";
    });
    Case("the watching process believes what was saved, and not the exit code", async () =>
    {
        Same("1 0", await WatchAsync(NewFolder(), "all done, but it fails at its end"));
        return Same("3 0", await WatchAsync(NewFolder(), "says nothing", "dies", "all done"));
    });
    Case("the watching process does not give up while each process brings a cleanup to its end or its limit", async () =>
    {
        string folder = NewFolder();
        StopRun.SaveStop(folder, Stopped);
        string[] stuck = [.. Enumerable.Repeat("stuck in a cleanup", ProcessCase.Most + 2)];
        return Same($"{stuck.Length + 1} {stuck.Length}", await WatchAsync(folder, [.. stuck, "all done"]));
    });
    Case("processes that end before a Stop do not count after it, and without any progress the watching process gives up", async () =>
    {
        string[] few = [.. Enumerable.Repeat("dies", ProcessCase.Most - 1)], many = [.. few, "dies"];
        Same($"{few.Length + 3} 0", await WatchAsync(NewFolder(), [.. few, "Stop, then it dies", "says nothing", "all done"]));
        string folder = NewFolder(), error = "";
        try { await WatchAsync(folder, [.. many, .. many, "all done"]); } catch (InvalidOperationException gaveUp) { error = gaveUp.Message; }
        Same("The process ended 3 times before the execution was over. It was stopped already, and no cleanup was running.", error);
        return Same("The process ended 3 times before the execution was over.", StopRun.SavedStop(folder));
    });
    foreach ((ProcessCase one, int number) in ProcessCase.All().Select((one, number) => (one, number))) Case(one.Name, () => ProcessAsync(one, number));
}

void AddQueries(Tools tools)
{
    foreach ((string name, _) in Query.Kinds)
        Case($"a query that {name} ends after a Stop, also on the server, and the cleanup runs", async () =>
        {
            string application = $"varia-proof-{Guid.NewGuid():N}", connection = Query.Connection(application);
            Ended ended = await EndsAsync(tools, name, connection, async () => Expect(await UntilAsync(async () => await Query.RunningAsync(Query.Connection("varia-proof"), application) > 0), "the query never ran on the server"));
            Expect(await UntilAsync(async () => await Query.RunningAsync(Query.Connection("varia-proof"), application) == 0), "the query still runs on the server");
            return $"{ended.Step.TotalMilliseconds:0.0} ms";
        });
    // The driver is not waiting then, so it tells the server nothing. Without a Cancel in the step this never ends.
    Case("a query that sends rows ends after a Stop between two rows, also on the server, and the cleanup runs", async () =>
    {
        string application = $"varia-proof-{Guid.NewGuid():N}";
        Ran ran = await RunAsync(tools, log => new("between", new Lane(Graphs.Sequence("outer", new Lane(Graphs.Step("Query", log, "it", null, ("connection", _ => Query.Connection(application)), ("query", _ => "sends rows"))), new Lane(Graphs.PutBack(log, "outer cleanup"))))),
            enough, At(Query.BetweenRows, run => run.Stop(Stopped)));
        Clean(ran, "outer cleanup began", "outer cleanup ended");
        Expect(ran.Report.Report.Work.Single(one => one.Path.EndsWith("/it")).Error!.StartsWith(Stopped), "it ended for another reason");
        Expect(await UntilAsync(async () => await Query.RunningAsync(Query.Connection("varia-proof"), application) == 0), "the query still runs on the server");
        return "ended";
    });
}

// ---- The table ----

string[] Hows(string moment) => moment is "during the work" or "before the inner container" ? ["waits for the token", "loops"] : ["ends"];

string Name(string moment, string how) => string.Concat($"{moment} {how}".Split(' ').Select(word => char.ToUpperInvariant(word[0]) + word[1..]));

async Task TableAsync(Tools tools, string kind, string place, string moment, string how, bool second, Mistake mistake)
{
    string why = kind switch { "Stop" => Stopped, "cancel" => Canceled, _ => LimitReached };
    int sent = 0;
    void Send(StopRun run)
    {
        if (kind == "time limit" && Interlocked.Increment(ref sent) == 1) run.Limit(TimeSpan.Zero);
        else run.Stop(kind == "time limit" ? Stopped : why);
    }
    Ran ran = await RunAsync(tools, log => place == "graph" ? Graphs.Nested(log, moment, how) : Graphs.Calls(log, Name(moment, how)), enough, (run, line) =>
    {
        if (moment != "before the first step" && line == $"{Graphs.StepAt(moment)} began")
        {
            Send(run);
            Expect(SpinWait.SpinUntil(() => run.Work.Why is not null, late), "the Stop did not come");
        }
        if (second && run.Work.Why is not null && line.EndsWith("cleanup began")) run.Stop("The second Stop.");
    }, mistake: mistake, first: run =>
    {
        if (moment != "before the first step") return;
        Send(run);
        Expect(SpinWait.SpinUntil(() => run.Work.Why is not null, late), "the Stop did not come");
    });
    Clean(ran, Graphs.Expected(moment));
    Same(why, ran.Report.Stopped);
    Same("Failed", $"{ran.Report.Report.Outcome}");
}

async Task<string> NoticedAsync(Tools tools, string place, Mistake mistake, bool second)
{
    List<string> found = [];
    foreach (string moment in Graphs.Moments.Skip(1))
    {
        try { await TableAsync(tools, "Stop", place, moment, Hows(moment)[0], second, mistake); }
        catch (CaseFailed error) { found.Add($"{moment}: {error.Message}"); }
    }
    Expect(found.Count == Graphs.Moments.Length - 1, $"only {found.Count} moments failed: {string.Join("; ", found)}");
    return $"{found.Count} of {found.Count} moments fail, such as {found[0]}";
}

Graph TwoDeep(string log, Node inside, Node cleanup, double outerSeconds = 0.02) => new("two-deep", new Lane(
    Graphs.Sequence("outer", new Lane(Graphs.Sequence("inner", new Lane(inside), new Lane(cleanup))), new Lane(Graphs.PutBack(log, "outer cleanup", outerSeconds)))));

// ---- Ordinary work and how long it needs to end ----

async Task<Ended> EndsAsync(Tools tools, string what, string? setting, Func<Task>? before = null, int wait = 0)
{
    long stopped = 0, stepEnded = 0;
    StopRun? running = null;
    var began = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    string last = "";
    Task<Ran> run = RunAsync(tools, log => new("ends", new Lane(Graphs.Sequence("outer", new Lane(what switch
    {
        "loop" => Graphs.Work(log, "it", "loops"),
        "file" => Graphs.Step("Read file", log, "it", null, ("file", _ => setting)),
        _ => Graphs.Step("Query", log, "it", null, ("connection", _ => setting), ("query", _ => what))
    }), new Lane(Graphs.PutBack(log, "outer cleanup"))))), enough, (_, line) => { if (line.EndsWith("began") && !line.StartsWith("outer")) began.TrySetResult(); }, first: run => running = run,
        point: name => { last = name; if (name.StartsWith("end ") && name.EndsWith("/it: nothing written")) stepEnded = Stopwatch.GetTimestamp(); });
    if (await Task.WhenAny(began.Task, run) == run) throw new CaseFailed($"it ended before the Stop: {(await run).Report.Report.Error}");
    if (before is not null) await before();
    await Task.Delay(100 + wait);
    stopped = Stopwatch.GetTimestamp();
    running!.Stop(Stopped);
    Ran ran;
    try { ran = await run; }
    catch (TimeoutException) { throw new CaseFailed($"it did not end within {late.TotalSeconds:0} seconds. The last point of the core: \"{last}\"{(what is "loop" or "file" ? "" : $"; the query was at \"{Query.At}\", and {await Query.RunningAsync(Query.Connection("varia-proof-look"), new SqlConnectionStringBuilder(setting).ApplicationName)} run on the server")}"); }
    TimeSpan whole = Stopwatch.GetElapsedTime(stopped);
    Expect(ran.Lines is [.., "outer cleanup began", "outer cleanup ended"], $"the cleanup did not run: {string.Join(", ", ran.Lines)}");
    Same(Stopped, ran.Report.Stopped);
    // An error of its own, such as a login that failed, would also end it.
    Expect(ran.Report.Report.Work.Single(one => one.Path.EndsWith("/it")).Error!.StartsWith(Stopped), "it ended for another reason");
    return new(Stopwatch.GetElapsedTime(stopped, stepEnded), whole);
}

string BigFile(int megabytes)
{
    string file = Path.Combine(work, $"file-{megabytes}");
    byte[] block = new byte[1 << 20];
    new Random(1).NextBytes(block);
    using FileStream stream = File.Create(file);
    for (int block1 = 0; block1 < megabytes; block1++) stream.Write(block);
    return file;
}

static async Task<bool> UntilAsync(Func<Task<bool>> holds)
{
    long begin = Stopwatch.GetTimestamp();
    while (!await holds())
    {
        if (Stopwatch.GetElapsedTime(begin) > TimeSpan.FromMinutes(1)) return false;
        await Task.Delay(20);
    }
    return true;
}

// ---- The times that are taken by hand ----

void AddTimes(Tools tools)
{
    // First, because nothing may have been stopped in this process yet.
    Case("the cost of the check per turn is written down", async () =>
    {
        string source = Path.Combine(here, "test", "speed", "Turns.cs");
        await CompileAsync("WithoutChecks", [], [source], checks: false);
        await CompileAsync("WithChecks", [], [source]);
        Type without = Load("WithoutChecks").Assembly.GetType("Turns")!, with = Load("WithChecks").Assembly.GetType("Turns")!;
        List<string> found = [];
        using var run = new StopRun(NewFolder(), enough);
        const int Turns = 200_000_000;
        int[] numbers = [.. Enumerable.Range(0, 100_000)];
        // A finally block costs far more than a turn, and after a Stop it is also written down.
        void Measure(string when, int finals)
        {
            Two<Func<int, ulong>>($"numbers, {when}", "Numbers", Turns, loop => loop(Turns));
            Two<Func<int[], long>>($"adding up, {when}", "Add", Turns, loop => { for (int round = 0; round < Turns / numbers.Length; round++) loop(numbers); });
            Two<Func<int, int>>($"finally, {when}", "Finally", finals, loop => loop(finals));
        }
        void Two<T>(string name, string method, int turns, Action<T> call) where T : Delegate
        {
            (double Middle, double Worst) a = Time(without), b = Time(with);
            found.Add($"{name}: {a.Middle:0.000} ns per turn without and {b.Middle:0.000} with the check, at worst {a.Worst:0.000} and {b.Worst:0.000}");

            (double, double) Time(Type type)
            {
                T loop = type.GetMethod(method)!.CreateDelegate<T>();
                // The first rounds run while .NET still compiles the loop better.
                for (int round = 0; round < 5; round++) call(loop);
                double[] times = [.. Enumerable.Range(0, 15).Select(_ => { long begin = Stopwatch.GetTimestamp(); call(loop); return Stopwatch.GetElapsedTime(begin).TotalNanoseconds / turns; }).Order()];
                return (times[7], times[14]);
            }
        }
        using (StopSign.Enter(run.Work, "times"))
        {
            Expect(!StopSign.Raised.Any, "something was stopped before");
            Measure("nothing stopped", 200_000);
            const int Debts = 100_000;
            long begin = Stopwatch.GetTimestamp();
            for (int turn = 0; turn < Debts; turn++) StopSign.Owe("time").Done();
            found.Add($"noting that a cleanup is owed, and that it is done: {Stopwatch.GetElapsedTime(begin).TotalMicroseconds / Debts:0.0} microseconds");
        }
        run.Stop(Stopped);
        using (StopSign.Enter(run.BeginCleanup(run.Work), "times")) Measure("in a cleanup after a Stop", 2_000);
        using var other = new StopRun(NewFolder(), enough);
        using (StopSign.Enter(other.Work, "times")) Measure("in an execution beside one that was stopped", 200_000);
        return string.Join(Environment.NewLine, found);
    });
    const int Rounds = 100;
    var random = new Random(1);
    foreach ((string name, string what) in new[] { ("a loop in compiled code", "loop"), ("a file being read", "file") }.Concat(Query.Kinds.Select(kind => ($"a query that {kind.Name}", kind.Name))))
        Case($"{name} ends within one second after a Stop", async () =>
        {
            string? setting = what switch { "loop" => null, "file" => BigFile(1024), _ => Query.Connection("varia-proof") };
            List<Ended> times = [];
            List<string> never = [];
            for (int round = 0; round < Rounds; round++)
            {
                try { times.Add(await EndsAsync(tools, what, setting, wait: random.Next(200))); }
                catch (CaseFailed error) { never.Add($"{Environment.NewLine}round {round + 1}: {error.Message}"); }
            }
            double[] step = [.. times.Select(time => time.Step.TotalMilliseconds).Order()], whole = [.. times.Select(time => time.Whole.TotalMilliseconds).Order()];
            string detail = $"{times.Count} times: the step ended after {step[step.Length / 2]:0.0} ms in the middle and {step[^1]:0.0} ms at the longest, the execution with its cleanup of 20 ms after {whole[whole.Length / 2]:0.0} and {whole[^1]:0.0} ms{string.Concat(never)}";
            Expect(never.Count == 0 && step[^1] < 1000, detail);
            return detail;
        });
}

// ---- One execution in this process ----

async Task<Ran> RunAsync(Tools tools, Func<string, Graph> graph, TimeSpan allowance, Action<StopRun, string>? at = null, TimeSpan? limit = null, Mistake mistake = Mistake.None, Action<StopRun>? first = null, Action<string>? point = null)
{
    string folder = NewFolder(), log = Path.Combine(folder, "log");
    StoppableExecution? execution = null;
    using (execution = new StoppableExecution(folder, graph(log), tools, allowance, name =>
    {
        point?.Invoke(name);
        if (name.StartsWith("step ") && execution is not null) at?.Invoke(execution.Run, name[(name.LastIndexOf(": ") + 2)..]);
    }, mistake))
    {
        first?.Invoke(execution.Run);
        if (limit is { } time) execution.Run.Limit(time);
        StopReport report = await execution.RunAsync().WaitAsync(late);
        return new(report, ReadLog(log));
    }
}

static Action<StopRun, string> At(string line, Action<StopRun> act) => (run, now) => { if (now == line) act(run); };

static string[] ReadLog(string log)
{
    if (!File.Exists(log)) return [];
    using var reader = new StreamReader(new FileStream(log, FileMode.Open, FileAccess.Read, FileShare.ReadWrite));
    return reader.ReadToEnd().Split('\n', StringSplitOptions.RemoveEmptyEntries);
}

string Log(Ran ran, params string[] lines) => Same(string.Join(", ", lines), string.Join(", ", ran.Lines));

string Clean(Ran ran, params string[] lines)
{
    Same("", string.Join(", ", ran.Report.NotCleanedUp));
    return Log(ran, lines);
}

// ---- One execution in processes of its own ----

async Task<int> ChildAsync(string extensions, int number, string folder)
{
    compiled = extensions;
    ProcessCase one = ProcessCase.All().ElementAt(number);
    using var execution = new StoppableExecution(folder, one.Graph(Path.Combine(folder, "log")), LoadAll(extensions), ProcessCase.Allowance);
    // A thread of its own, so that a Stop is read also while the others are busy.
    new Thread(() => { while (Console.In.ReadLine() is { } why) execution.Run.Stop(why); }) { IsBackground = true }.Start();
    if (one.Limit > 0) execution.Run.Limit(TimeSpan.FromSeconds(one.Limit));
    StopReport report = await execution.RunAsync();
    File.WriteAllText(Path.Combine(folder, "report.json"), JsonSerializer.Serialize(report));
    // Last, so that a process that ends before this is followed by another one, which gives the report again.
    execution.Run.Finish();
    // A library may still hold a thread that would keep the process.
    Environment.Exit(0);
    return 0;
}

async Task<string> ProcessAsync(ProcessCase one, int number)
{
    string folder = NewFolder(), log = Path.Combine(folder, "log");
    Process? current = null;
    using CancellationTokenSource done = new(), giveUp = new(late);
    Task acts = Task.Run(async () =>
    {
        if (one.StopAt != "")
        {
            await LinesAsync(one.StopAt.Split(", "));
            StopRun.SaveStop(folder, one.Why);
            await current!.StandardInput.WriteLineAsync(one.Why);
        }
        if (one.KillAt != "")
        {
            await LinesAsync(one.KillAt);
            current!.Kill();
        }
    });
    WatchReport watched = await Watch.RunAsync(folder, () =>
    {
        current = Process.Start(new ProcessStartInfo(Compiler.DotNet, [typeof(Graphs).Assembly.Location, "child", compiled, $"{number}", folder]) { RedirectStandardInput = true, RedirectStandardError = true, CreateNoWindow = true })!;
        current.ErrorDataReceived += (_, line) => { if (line.Data is not null) Console.WriteLine($"{one.Name}: {line.Data}"); };
        current.BeginErrorReadLine();
        return current;
    }, ProcessCase.Wait, ProcessCase.Allowance, giveUp.Token, ProcessCase.Most);
    done.Cancel();
    await acts;
    string[] lines = one.Again ? [.. ReadLog(log).Distinct()] : ReadLog(log);
    StopReport report = JsonSerializer.Deserialize<StopReport>(File.ReadAllText(Path.Combine(folder, "report.json")))!;
    Same(Joined(one.Expected), Joined(lines));
    // Each cleanup began after its work, also where the lanes are beside each other.
    if (one.AnyOrder) foreach (string end in lines.Where(line => line.EndsWith("cleanup ended"))) Expect(Array.IndexOf(lines, end) > Array.IndexOf(lines, end.Replace("ended", "began")), $"{end} came too early");
    Same(string.Join(", ", one.NotCleanedUp), string.Join(", ", report.NotCleanedUp));
    Same(string.Join(", ", one.Unknown), string.Join(", ", report.Unknown));
    Same($"{one.Processes}", $"{watched.Processes}");
    Same($"{(one.KillAt == "" && !one.Itself ? one.Processes - 1 : 0)}", $"{watched.Ended}");
    string tooOften = $"The process ended {ProcessCase.Most} times before the execution was over.";
    // The step says why it was given up, and not that it took too long.
    if (one.TooOften) foreach (string step in one.Unknown) Same(tooOften, report.Report.Work.Single(line => line.Path == step).Error);
    Same(one.TooOften ? tooOften : one.StopAt != "" ? one.Why : one.Limit > 0 ? LimitReached : null, report.Stopped);
    return $"{watched.Processes} processes, {watched.Ended} ended by force, exit codes {string.Join(", ", watched.ExitCodes)}";

    string Joined(string[] all) => string.Join(", ", one.AnyOrder ? all.Order(StringComparer.Ordinal) : all);

    async Task LinesAsync(params string[] wanted)
    {
        while (wanted.Except(ReadLog(log)).Any()) await Task.Delay(20, done.Token);
    }
}

/// <summary>Watches over processes that only play a part, one after the other. Gives how many there were, and how many had to be ended.</summary>
async Task<string> WatchAsync(string folder, params string[] parts)
{
    int started = 0;
    using var giveUp = new CancellationTokenSource(late);
    WatchReport watched = await Watch.RunAsync(folder, () =>
    {
        string part = parts[started++];
        if (part == "Stop, then it dies") StopRun.SaveStop(folder, Stopped);
        return Process.Start(new ProcessStartInfo(Compiler.DotNet, [typeof(Graphs).Assembly.Location, part == "Stop, then it dies" ? "dies" : part, folder]) { CreateNoWindow = true })!;
    }, ProcessCase.Wait, TimeSpan.FromSeconds(0.5), giveUp.Token, ProcessCase.Most);
    return $"{watched.Processes} {watched.Ended}";
}

// ---- Compiling and loading ----

async Task CompileAllAsync()
{
    await CompileAsync("Loops", [], Directory.GetFiles(Path.Combine(here, "../for-each/extensions/loops"), "*.cs"));
    await CompileAsync("Group", [], Directory.GetFiles(Path.Combine(here, "../for-each/extensions/group"), "*.cs"));
    await CompileAsync("Library", [], Directory.GetFiles(Path.Combine(here, "test/library"), "*.cs"), checks: false);
    await CompileAsync("StopTools", ["Library"], Directory.GetFiles(Path.Combine(here, "test/tools"), "*.cs"));

    var writer = new StopFunctionWriter(new Toolbox().Add(Load("Loops").Assembly).Add(Load("Group").Assembly));
    List<Function> functions = [.. ProcessCase.Functions(), .. Graphs.MeetingFunctions(), .. Graphs.LostFunctions(), Graphs.NestedFunction(Name("never", "ends"), "never", "ends"), Graphs.NestedFunction(Name("during the work", "fails"), "during the work", "fails"), Graphs.NestedFunction(Name("during the work", Ignores), "during the work", Ignores),
        .. Graphs.Moments.SelectMany(moment => Hows(moment).Select(how => Graphs.NestedFunction(Name(moment, how), moment, how))),
        Slow("SlowWait", Graphs.PutBackCode("inner cleanup", 600)), Slow("SlowLoop", Graphs.Do("inner cleanup", "loops")), Slow("SlowEnd", Graphs.Do("inner cleanup", "ends after its time")),
        new("Items", [("Action<string>", "note")], "object", "0", new UseTool("items", "For each",
            new Dictionary<string, string> { ["in"] = "Enumerable.Range(1, 6)", ["at-once"] = "2", ["keep-going"] = "true" },
            new Dictionary<string, Statement> { ["each"] = Graphs.Tool("one", Graphs.Do("work", "waits for the token"), Graphs.PutBackCode("item cleanup")), ["finally"] = Graphs.PutBackCode("loop cleanup") })),
        new("NoItems", [("Action<string>", "note")], "object", "0", new UseTool("items", "For each",
            new Dictionary<string, string> { ["in"] = "Enumerable.Range(1, 0)" },
            new Dictionary<string, Statement> { ["each"] = Graphs.Do("work", "ends"), ["finally"] = Graphs.PutBackCode("loop cleanup") }))];
    string folder = Directory.CreateDirectory(Path.Combine(work, "functions")).FullName;
    foreach (Function function in functions) File.WriteAllText(Path.Combine(folder, $"{function.Name}.cs"), writer.Write(function));
    if (args[0] == "cases") Console.WriteLine(File.ReadAllText(Path.Combine(folder, "SlowCleanup.cs")));
    await CompileAsync("Functions", ["Loops", "Library", "StopTools"], Directory.GetFiles(folder));

    static Function Slow(string name, Statement cleanup) => new(name, [("Action<string>", "note")], "object", "0", Graphs.Tool("outer", Graphs.Tool("inner", Graphs.Do("work", "waits for the token"), cleanup), Graphs.PutBackCode("outer cleanup")));
}

/// <param name="checks">False for what stands for a library, which Varia does not compile.</param>
async Task CompileAsync(string name, string[] buildsOn, string[] sources, bool checks = true)
{
    if (checks)
    {
        string folder = Directory.CreateDirectory(Path.Combine(work, "checked", name)).FullName;
        sources = [.. sources.Select(file =>
        {
            string copy = Path.Combine(folder, Path.GetFileName(file));
            File.WriteAllText(copy, LoopChecks.Add(File.ReadAllText(file)));
            return copy;
        })];
    }
    CompileResult result = await Compiler.CompileAsync(new CompileRequest { Name = name, Sources = sources, Output = Path.Combine(compiled, name), BuildsOn = [.. buildsOn.Select(one => Path.Combine(compiled, one))], Shared = [.. shared.Select(one => one.Location)] });
    if (!result.Succeeded) throw new InvalidOperationException(string.Join(Environment.NewLine, result.Errors));
}

Extension Load(string name)
{
    lock (Loaded.Extensions)
    {
        if (Loaded.Extensions.TryGetValue(name, out Extension? one)) return one;
        string[] below = JsonSerializer.Deserialize<Manifest>(File.ReadAllText(Path.Combine(compiled, name, Manifest.FileName)))!.BuildsOn;
        return Loaded.Extensions[name] = Extension.Load(Path.Combine(compiled, name), [.. below.Select(Load)], shared, canUnload: false);
    }
}

Tools LoadAll(string folder)
{
    compiled = folder;
    Assembly tools = Load("StopTools").Assembly;
    var functions = (Dictionary<string, Func<Action<string>, Task<object>>>)tools.GetType("Varia.StopTools.Acts")!.GetProperty("Functions")!.GetValue(null)!;
    foreach (Type type in Load("Functions").Assembly.GetExportedTypes()) functions[type.Name] = type.GetMethod("RunAsync")!.CreateDelegate<Func<Action<string>, Task<object>>>();
    return new Tools().Add(Load("Loops").Assembly).Add(Load("Group").Assembly).Add(tools).Add(typeof(ReadFile).Assembly);
}

string NewFolder() => Directory.CreateDirectory(Path.Combine(work, $"{Interlocked.Increment(ref folders)}")).FullName;

// ---- Cases ----

void Case(string name, Func<Task<string>> check) => waiting.Add((name, check));

async Task RunCasesAsync(int atOnce)
{
    await Parallel.ForEachAsync(waiting.Index(), new ParallelOptions { MaxDegreeOfParallelism = atOnce }, async (one, _) =>
    {
        long begin = Stopwatch.GetTimestamp();
        (bool passed, string detail) = (true, "");
        // On a thread that a case may block.
        try { detail = await Task.Run(one.Item.Check, CancellationToken.None); }
        catch (Exception error) { (passed, detail) = (false, error is CaseFailed ? error.Message : error.ToString()); }
        cases[one.Index] = new { name = one.Item.Name, passed, detail };
        Console.WriteLine($"{(passed ? "passed" : "FAILED")} {one.Item.Name} ({Stopwatch.GetElapsedTime(begin).TotalSeconds:0.0} s): {detail}");
    });
    File.WriteAllText(Environment.GetEnvironmentVariable("VARIA_PROOF_CASES") ?? Path.Combine(work, "cases.json"), JsonSerializer.Serialize(cases.OrderBy(one => one.Key).Select(one => one.Value)));
}

static string Expect(bool condition, string otherwise) => condition ? "" : throw new CaseFailed(otherwise);
static string Same(string? wanted, string? got) => wanted == got ? got ?? "" : throw new CaseFailed($"Expected {wanted ?? "nothing"}, but got {got ?? "nothing"}");

internal sealed class CaseFailed(string message) : Exception(message);
internal sealed record Ran(StopReport Report, string[] Lines);
internal sealed record Ended(TimeSpan Step, TimeSpan Whole);
internal static class Loaded
{
    public static readonly Dictionary<string, Extension> Extensions = [];
}
