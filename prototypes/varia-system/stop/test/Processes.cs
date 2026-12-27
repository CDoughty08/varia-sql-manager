using Varia.Proof.Contract;
using Varia.Proof.Core;

namespace Varia.Proof.Stop;

/// <summary>An execution that needs a process of its own, because something in it never returns or the process dies.</summary>
/// <param name="StopAt">The lines of the log after which the Stop is sent.</param>
/// <param name="Expected">The lines of the log. Those of lanes beside each other are compared in any order.</param>
/// <param name="Limit">The time limit in seconds, for a run that is not stopped from outside.</param>
/// <param name="KillAt">The line of the log after which the process is killed as if it had crashed.</param>
/// <param name="Itself">The processes end by themselves too early, and none is ended because it ignored a Stop.</param>
/// <param name="TooOften">They do it so often that the work is stopped.</param>
/// <param name="Again">Lines that come more than once are compared as one, because the process may end before or after them.</param>
internal sealed record ProcessCase(string Name, string StopAt, string[] Expected, int Processes, string[] NotCleanedUp, string[] Unknown, Func<string, Graph> Graph, double Limit = 0, string KillAt = "", bool AnyOrder = false, string Why = "The execution was stopped.", bool Itself = false, bool TooOften = false, bool Again = false)
{
    private const int Pieces = 400;

    /// <summary>So many processes may end too early.</summary>
    public const int Most = 3;

    public static readonly TimeSpan Wait = TimeSpan.FromSeconds(1.5), Allowance = TimeSpan.FromSeconds(5);

    private static readonly string[] Cleanups = ["inner cleanup began", "inner cleanup ended", "outer cleanup began", "outer cleanup ended"];

    public static IEnumerable<ProcessCase> All()
    {
        foreach ((string how, string why) in new[] { ("library spins", "The execution was stopped."), ("library sleeps", "The execution was canceled.") })
            yield return new($"a library that never returns in the work of a graph: {how}", "work began", ["work began", .. Cleanups], 2, [], ["outer.steps[\"\"]/inner.steps[\"\"]/work"], log => Nested(log, Graphs.Work(log, "work", how)), Why: why);
        // The code of the author has a cleanup, which begins again with each call.
        foreach (string how in new[] { "library calls back", "library calls back seldom", "library calls back at once", "library calls back with a new object", "library calls back with one object" })
            yield return new($"a library that never returns in the work of a graph: {how}, and each call has a cleanup", "work began", ["work began", .. Cleanups], 2, [], ["outer.steps[\"\"]/inner.steps[\"\"]/work"], log => Nested(log, Graphs.Work(log, "work", how)));
        yield return new("a library that never returns, ended by the time limit", "", ["work began", .. Cleanups], 2, [], ["outer.steps[\"\"]/inner.steps[\"\"]/work"], log => Nested(log, Graphs.Work(log, "work", "library spins")), Limit: 1);
        yield return new("a library that never returns in a Function: its cleanup is owed, and that of the graph runs", "work began", ["work began", .. Cleanups], 2,
            ["outer.steps[\"\"]/inner.steps[\"\"]/call: deep", "outer.steps[\"\"]/inner.steps[\"\"]/call: wide"], ["outer.steps[\"\"]/inner.steps[\"\"]/call"], log => Nested(log, Graphs.Call(log, "NeverReturns")));
        foreach ((string name, string how) in new[] { ("never returns", "library spins"), ("calls back for ever", "library calls back at once") })
            yield return new($"a library that {name} in an inner cleanup: that one failed, and the outer one runs", "inner cleanup began", ["work began", "work ended", "inner cleanup began", "outer cleanup began", "outer cleanup ended"], 2,
                ["outer.steps[\"\"]/inner.finally[\"\"]"], ["outer.steps[\"\"]/inner.finally[\"\"]/inner cleanup"], log => Nested(log, Graphs.Work(log, "work", "ends"), Graphs.PutBack(log, "inner cleanup", library: how)));
        // It takes twice as long as the process may ignore a Stop, and must not be cut off.
        yield return new("a cleanup in a Function that is longer than the wait is not cut off", "work began", ["work began", "deep cleanup began", "deep cleanup ended", "wide cleanup began", "wide cleanup ended", .. Cleanups], 1, [], [],
            log => Nested(log, Graphs.Call(log, "SlowCleanup")));
        yield return new("a long cleanup in a Function with many small ones inside it is not cut off", "work began", ["work began", "deep cleanup began", "deep cleanup ended", .. Cleanups], 1, [], [],
            log => Nested(log, Graphs.Call(log, "ManyCleanups")));
        // More cleanups than a step may have in a row, and the long one is still running, or comes last. All of them were due when the Stop came.
        foreach (string how in new[] { "calls itself, with finally", "calls itself, with using", "calls itself, with await using" })
            yield return new($"a long cleanup after 149 short ones of code that {how}, is not cut off", "work began", ["work began", "long cleanup began", "long cleanup ended", .. Cleanups], 1, [], [],
                log => Nested(log, Graphs.Work(log, "work", how)));
        yield return new($"a long cleanup beside those of {Pieces - 1} other pieces of a Function is not cut off", "work began", ["work began", "long cleanup began", "long cleanup ended", .. Cleanups], 1, [], [],
            log => Nested(log, Graphs.Call(log, "ManyPieces")));
        // The loop asks the sign of the cleanup, which is over. So only the end of the process helps.
        yield return new("work that a cleanup left behind does not see the Stop: the process is ended, and the lanes of the graph run", "work began", ["work began", .. Cleanups], 2, [], ["outer.steps[\"\"]/inner.steps[\"\"]/work"],
            log => Nested(log, Graphs.Work(log, "work", "waits for work that a cleanup left behind")));
        // The library has used up its cleanups long before the left one is over.
        yield return new("a long cleanup beside a library that calls back for ever is not cut off", "left work began, right work began", ["left work began", "right work began", "left cleanup began", "left cleanup ended", "right cleanup began", "right cleanup ended"], 2, [], ["right.steps[\"\"]/right work"],
            log => new("beside", new Lane(
                Graphs.Sequence("left", new Lane(Graphs.Work(log, "left work", "waits for the token")), new Lane(Graphs.PutBack(log, "left cleanup", 4))),
                Graphs.Sequence("right", new Lane(Graphs.Work(log, "right work", "library calls back often")), new Lane(Graphs.PutBack(log, "right cleanup"))))), AnyOrder: true);
        yield return new("a cleanup beside a library that never returns comes to its end first", "left work began, right work began", ["left work began", "right work began", "left cleanup began", "left cleanup ended", "right cleanup began", "right cleanup ended"], 2, [], ["right.steps[\"\"]/right work"],
            log => new("beside", new Lane(
                Graphs.Sequence("left", new Lane(Graphs.Work(log, "left work", "waits for the token")), new Lane(Graphs.PutBack(log, "left cleanup", 3))),
                Graphs.Sequence("right", new Lane(Graphs.Work(log, "right work", "library spins")), new Lane(Graphs.PutBack(log, "right cleanup"))))), AnyOrder: true);
        // The core waits for the answer of the container, or for the result of its lane, and cannot begin "part b" meanwhile.
        foreach (string what in new[] { "a container that never answers", "the result of a lane that is never worked out" })
            yield return new($"{what} does not hold back the cleanup beside it, and its own cleanup runs", "part a began, it hangs",
                ["left work began", "left work ended", "part a began", "part a ended", "part b began", "part b ended", "right work began", "right work ended", "it hangs", "right cleanup began", "right cleanup ended"], 2, [], [], log =>
                {
                    Lane steps = new(Graphs.Wait(log, "right work", "part a began")), cleanup = new(Graphs.PutBack(log, "right cleanup"));
                    return new("beside", new Lane(
                        Graphs.Sequence("left", new Lane(Graphs.Work(log, "left work", "ends")), new Lane(Graphs.PutBack(log, "part a", 1), Graphs.PutBack(log, "part b", after: "part a"))),
                        what.StartsWith("a container") ? Graphs.NeverAnswers(log, "right", "when its lane has ended", "library", steps, cleanup) : Graphs.Sequence("right", steps with { Result = _ => Hang(log) }, cleanup)));
                }, AnyOrder: true);
        // The long one can only begin when the time of the other one is over, and ends after its own usual time and the wait.
        yield return new("a container that never answers in a cleanup does not use up the time of the one beside it", "part a began, it hangs",
            ["left work began", "left work ended", "part a began", "part a ended", "part b began", "part b ended", "right work began", "right work ended", "it hangs"], 2, ["right.finally[\"\"]"], [], log => new("beside", new Lane(
                Graphs.Sequence("left", new Lane(Graphs.Work(log, "left work", "ends")), new Lane(Graphs.PutBack(log, "part a", 1), Graphs.PutBack(log, "part b", 3.5, after: "part a"))),
                Graphs.Sequence("right", new Lane(Graphs.Wait(log, "right work", "part a began")), new Lane(Graphs.NeverAnswers(log, "hangs", "at its start", "library", new Lane(Graphs.Work(log, "never", "ends"))))))), AnyOrder: true);
        // The first step lets the other one wait first. .NET tells the last one that waits first.
        yield return new("a library that never returns in the cleanup of one Function does not hold back the cleanup of another", "hanging work began, other work began",
            ["first began", "first ended", "other work began", "hanging work began", "hanging cleanup began", "other cleanup began", "other cleanup ended"], 2, ["hangs: own"], ["hangs"],
            log => new("beside", new Lane(Graphs.Work(log, "first", "ends in spite of the Stop"), Graphs.Step("Function", log, "hangs", "first", ("function", _ => "Hangs")), Graphs.Call(log, "Other", "other"))), AnyOrder: true);
        yield return new("the process dies during a cleanup: the cleanup begins again and runs to its end", "work began", ["work began", "inner cleanup began", "inner cleanup began", "inner cleanup ended", "outer cleanup began", "outer cleanup ended"], 2, [], [],
            log => Nested(log, Graphs.Work(log, "work", "waits for the token"), Graphs.PutBack(log, "inner cleanup", 2)), KillAt: "inner cleanup began");
        yield return new("the process dies in a step that is not set to Run it again, without a Stop: it is not repeated", "", ["work began", .. Cleanups], 2, [], ["outer.steps[\"\"]/inner.steps[\"\"]/work"],
            log => Nested(log, Graphs.Work(log, "work", File.Exists(log) ? "ends" : "library sleeps")), KillAt: "work began");
        // The step is set to Run it again in both, and only the Stop makes the difference.
        yield return new("the process dies in a step that is set to Run it again, without a Stop: it is repeated", "", ["work began", "work began", "work ended", .. Cleanups], 2, [], [],
            log => Nested(log, Graphs.Work(log, "work", File.Exists(log) ? "ends" : "library sleeps", again: true)), KillAt: "work began");
        yield return new("the process dies in a step that is set to Run it again, after a Stop: it is not repeated", "work began", ["work began", .. Cleanups], 2, [], ["outer.steps[\"\"]/inner.steps[\"\"]/work"],
            log => Nested(log, Graphs.Work(log, "work", File.Exists(log) ? "ends" : "library sleeps", again: true)), KillAt: "work began");
        // Each of these ends its process with the exit code of a good end.
        const string Ends = "library ends the process";
        string[] whole = ["work began", "work ended", .. Cleanups];
        yield return new("a library that ends the process, in the work of a graph", "", ["work began", .. Cleanups], 2, [], ["outer.steps[\"\"]/inner.steps[\"\"]/work"],
            log => Nested(log, Graphs.Work(log, "work", Ends)), Itself: true);
        yield return new("a library that ends the process after a Stop, in the work of a graph", "work began", ["work began", .. Cleanups], 2, [], ["outer.steps[\"\"]/inner.steps[\"\"]/work"],
            log => Nested(log, Graphs.Work(log, "work", $"{Ends} after a Stop")), Itself: true);
        yield return new("a library that ends the process in a Function: its cleanup is owed, and that of the graph runs", "", ["work began", .. Cleanups], 2,
            ["outer.steps[\"\"]/inner.steps[\"\"]/call: deep", "outer.steps[\"\"]/inner.steps[\"\"]/call: wide"], ["outer.steps[\"\"]/inner.steps[\"\"]/call"], log => Nested(log, Graphs.Call(log, "EndsTheProcess")), Itself: true);
        yield return new("a library that ends the process in a step that is set to Run it again, each time: the cleanups run", "", [.. Enumerable.Repeat("work began", Most), .. Cleanups], Most + 1, [], ["outer.steps[\"\"]/inner.steps[\"\"]/work"],
            log => Nested(log, Graphs.Work(log, "work", Ends, again: true)), Itself: true, TooOften: true);
        yield return new("a container that ends the process while it answers, each time: its cleanup and the outer one run", "", whole, Most + 1, [], [],
            log => new("ends", new Lane(Graphs.Sequence("outer", new Lane(Graphs.NeverAnswers(log, "inner", "when its lane has ended", "ends the process", new Lane(Graphs.Work(log, "work", "ends")), new Lane(Graphs.PutBack(log, "inner cleanup")))), new Lane(Graphs.PutBack(log, "outer cleanup"))))),
            Itself: true, TooOften: true);
        // First the work is stopped, although it is over, and then the cleanup has failed.
        yield return new("a cleanup that ends the process each time has failed, and the outer one runs", "", ["work began", "work ended", .. Enumerable.Repeat("inner cleanup began", 2 * Most), "outer cleanup began", "outer cleanup ended"], 2 * Most + 1,
            ["outer.steps[\"\"]/inner.finally[\"\"]"], ["outer.steps[\"\"]/inner.finally[\"\"]/inner cleanup"], log => Nested(log, Graphs.Work(log, "work", "ends"), Graphs.PutBack(log, "inner cleanup", library: Ends)), Itself: true, TooOften: true);
        yield return new("a cleanup inside another cleanup that ends the process each time does not end the one around it", "", ["work began", "work ended", "inside work began", "inside work ended", "inside cleanup began", "part began", "part ended"], 2 * Most + 1,
            ["outer.finally[\"\"]", "outer.finally[\"\"]/inside.finally[\"\"]"], ["outer.finally[\"\"]/inside.finally[\"\"]/inside cleanup"], log => new("inside", new Lane(Graphs.Sequence("outer", new Lane(Graphs.Work(log, "work", "ends")), new Lane(
                Graphs.Sequence("inside", new Lane(Graphs.Work(log, "inside work", "ends")), new Lane(Graphs.PutBack(log, "inside cleanup", library: Ends))),
                Graphs.PutBack(log, "part", 1))))), AnyOrder: true, Itself: true, TooOften: true, Again: true);
    }

    private static object? Hang(string log)
    {
        File.AppendAllText(log, "it hangs\n");
        Thread.Sleep(Timeout.Infinite);
        return null;
    }

    /// <summary>The Functions that these executions call.</summary>
    public static IEnumerable<Function> Functions() =>
    [
        Function("NeverReturns", "library spins", 0.02),
        Function("EndsTheProcess", "library ends the process", 0.02),
        Function("SlowCleanup", "waits for the token", 2),
        new("ManyCleanups", [("Action<string>", "note")], "object", "0", Graphs.Tool("deep", Graphs.Do("work", "waits for the token"), new Call("Varia.StopTools.Acts.PutManyBack(\"deep cleanup\", note)"))),
        new("ManyPieces", [("Action<string>", "note")], "object", "0", new UseTool("items", "For each",
            new Dictionary<string, string> { ["in"] = $"Enumerable.Range(1, {Pieces})", ["at-once"] = $"{Pieces}", ["keep-going"] = "true" },
            new Dictionary<string, Statement> { ["each"] = Graphs.Tool("one", new Call($"await Varia.StopTools.Acts.WaitAsPieceAsync({Pieces}, note)"), new Call("await Varia.StopTools.Acts.PutPieceBackAsync(note)")) })),
        new("Hangs", [("Action<string>", "note")], "object", "0", Graphs.Tool("own", Graphs.Do("hanging work", "waits with WaitAsync"), Graphs.Do("hanging cleanup", "library sleeps"))),
        new("Other", [("Action<string>", "note")], "object", "0", Graphs.Tool("own", Graphs.Do("other work", "waits with WaitAsync"), Graphs.PutBackCode("other cleanup")))
    ];

    private static Function Function(string name, string how, double seconds) => new(name, [("Action<string>", "note")], "object", "0",
        Graphs.Tool("wide", Graphs.Tool("deep", Graphs.Do("work", how), Graphs.PutBackCode("deep cleanup", seconds)), Graphs.PutBackCode("wide cleanup")));

    private static Graph Nested(string log, Node work, Node? cleanup = null) => new("nested", new Lane(
        Graphs.Sequence("outer", new Lane(Graphs.Sequence("inner", new Lane(work), new Lane(cleanup ?? Graphs.PutBack(log, "inner cleanup")))), new Lane(Graphs.PutBack(log, "outer cleanup")))));
}
