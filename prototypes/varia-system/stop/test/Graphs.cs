using Varia.Proof.Contract;
using Varia.Proof.Core;

namespace Varia.Proof.Stop;

/// <summary>The graph of the table test, once in the graph and once as a Function, and what its log must be.</summary>
internal static class Graphs
{
    public static readonly string[] Moments = ["before the first step", "before the inner container", "during the work", "during the inner cleanup", "during the outer cleanup"];
    public static readonly string[] Places = ["graph", "Function"];

    /// <summary>The step that runs when the Stop comes. The last one is a cleanup in each case that has one.</summary>
    public static string StepAt(string moment) => moment switch
    {
        "before the inner container" => "first",
        "during the work" => "work",
        "during the inner cleanup" => "inner cleanup",
        "during the outer cleanup" => "outer cleanup",
        _ => ""
    };

    /// <summary>What the log must have after a Stop at this moment. Work that was stopped has a beginning and no end.</summary>
    public static string[] Expected(string moment)
    {
        string[] first = Whole("first"), work = [.. Whole("work"), .. Whole("after")], inner = Whole("inner cleanup"), last = Whole("last"), outer = Whole("outer cleanup");
        return moment switch
        {
            "before the first step" => [],
            "before the inner container" => ["first began", .. outer],
            "during the work" => [.. first, "work began", .. inner, .. outer],
            "during the inner cleanup" => [.. first, .. work, .. inner, .. outer],
            "during the outer cleanup" => [.. first, .. work, .. inner, .. last, .. outer],
            "never" => [.. first, .. work, .. inner, .. last, .. outer, .. Whole("next")],
            _ => throw new ArgumentException(moment)
        };

        static string[] Whole(string name) => [$"{name} began", $"{name} ended"];
    }

    /// <param name="how">What the step that is stopped does. The others just end.</param>
    public static Graph Nested(string log, string moment, string how) => new("nested", new Lane(
        Sequence("outer", new Lane(
                Work(log, "first", How("first", moment, how)),
                Sequence("inner", new Lane(Work(log, "work", How("work", moment, how)), Work(log, "after", "ends", "work")), new Lane(PutBack(log, "inner cleanup")), "first"),
                Work(log, "last", "ends", "inner")),
            new Lane(PutBack(log, "outer cleanup"))),
        Work(log, "next", "ends", "outer")));

    /// <summary>A graph with one step, which calls the Function that has the rest.</summary>
    public static Graph Calls(string log, string function) => new("calls", new Lane(Call(log, function)));

    public static Function NestedFunction(string name, string moment, string how) => new(name, [("Action<string>", "note")], "object", "0", new Block(
        Tool("outer", new Block(
                Do("first", How("first", moment, how)),
                Tool("inner", new Block(Do("work", How("work", moment, how)), Do("after", "ends")), PutBackCode("inner cleanup")),
                Do("last", "ends")),
            PutBackCode("outer cleanup")),
        Do("next", "ends")));

    // ---- Parts ----

    public static Node Sequence(string id, Lane steps, Lane? cleanup = null, string? after = null) => new(id, "Sequence") { Lanes = Lanes("steps", steps, cleanup), After = After(after) };

    public static Node Each(string id, int count, int atOnce, bool keepGoing, Lane each, Lane? cleanup) => new(id, "For each")
    {
        Settings = new Dictionary<string, Func<Scope, object?>> { ["in"] = _ => Enumerable.Range(1, count), ["at-once"] = _ => atOnce, ["keep-going"] = _ => keepGoing },
        Lanes = Lanes("each", each, cleanup)
    };

    public static Node Work(string log, string id, string how, string? after = null, bool again = false) => Step("Work", log, id, after, ("name", _ => id), ("how", _ => how), (GuardedStep.RunItAgain, _ => again));

    public static Node PutBack(string log, string id, double seconds = 0.02, string library = "", string? after = null) => Step("Put back", log, id, after, ("name", _ => id), ("seconds", _ => seconds), ("library", _ => library));

    /// <summary>The ways to wait after which the code goes on, on the thread that tells of the Stop.</summary>
    public static readonly string[] GoesOnAtOnce = ["waits with WaitAsync", "waits with a timer", "waits with a callback"];

    /// <summary>The mark of each piece is over at its first wait, and not at its end.</summary>
    public const string UntilTheFirstWait = "C# of an author, marked until the first wait";

    /// <summary>Five pieces of work beside each other. The cleanup of each holds its thread until all five have begun.</summary>
    public static Graph Meeting(string log, string place, string how)
    {
        return place switch
        {
            "Functions in a graph" => new("meeting", new Lane(Each("items", 5, 5, true, new Lane(Call(log, MeetingName("One", how))), null))),
            "Function" => Calls(log, MeetingName("Five", how)),
            _ => new("meeting", new Lane(Step("Five beside each other", log, "five", null, ("name", _ => $"{place} {how}"), ("how", _ => how), ("until the first wait", _ => place == UntilTheFirstWait))))
        };
    }

    public static IEnumerable<Function> MeetingFunctions() => GoesOnAtOnce.SelectMany(how =>
    {
        Statement One(string place) => Tool("one", Do("work", how), new Call($"Varia.StopTools.Acts.Meet({Text($"{place} {how}")}, note)"));
        return new[]
        {
            new Function(MeetingName("One", how), [("Action<string>", "note")], "object", "0", One("One")),
            new Function(MeetingName("Five", how), [("Action<string>", "note")], "object", "0", new UseTool("items", "For each",
                new Dictionary<string, string> { ["in"] = "Enumerable.Range(1, 5)", ["at-once"] = "5", ["keep-going"] = "true" }, new Dictionary<string, Statement> { ["each"] = One("Five") }))
        };
    });

    private static string MeetingName(string start, string how) => start + how.Split(' ')[^1];

    public static Node Call(string log, string function, string id = "call", bool again = false) => Step("Function", log, id, null, ("function", _ => function), (GuardedStep.RunItAgain, _ => again));

    /// <summary>A step that waits until the log has this line.</summary>
    public static Node Wait(string log, string id, string line) => Step("Wait for a line", log, id, null, ("name", _ => id), ("line", _ => line));

    public static Node NeverAnswers(string log, string id, string when, string how, Lane steps, Lane? cleanup = null) => new(id, "Never answers")
    {
        Settings = new Dictionary<string, Func<Scope, object?>> { ["log"] = _ => log, ["when"] = _ => when, ["how"] = _ => how },
        Lanes = Lanes("steps", steps, cleanup)
    };

    /// <summary>Functions in which the exception of a lost reply is replaced or taken for an ordinary failure. Those that begin with Again lose only the first one.</summary>
    public static IEnumerable<Function> LostFunctions()
    {
        const string Lost = "loses the reply", First = "loses the first reply";
        yield return Make("LostAndNothingAroundIt", Do("work", Lost));
        yield return Make("LostAndCleanupFails", Tool("own", Do("work", Lost), Do("own cleanup", "fails")));
        yield return Make("LostAndSlowCleanup", Tool("own", Do("work", Lost), Do("own cleanup", "loops")));
        yield return Make("LostInOneItem", Items(1, 1, Do("work", Lost)));
        yield return Make("LostInTwoItemsAtOnce", Items(2, 2, Do("work", Lost)));
        yield return Make("AgainInOneItem", Items(1, 1, Do("AgainInOneItem", First)));
        yield return Make("AgainInACleanup", Tool("own", Do("work", "ends"), Items(1, 1, Do("AgainInACleanup", First))));

        static Function Make(string name, Statement body) => new(name, [("Action<string>", "note")], "object", "0", body);
        static UseTool Items(int count, int atOnce, Statement each) => new("items", "For each",
            new Dictionary<string, string> { ["in"] = $"Enumerable.Range(1, {count})", ["at-once"] = $"{atOnce}", ["keep-going"] = "true" }, new Dictionary<string, Statement> { ["each"] = each });
    }

    public static Node Step(string tool, string log, string id, string? after = null, params (string Name, Func<Scope, object?> Value)[] settings) => new(id, tool)
    {
        Settings = settings.Append(("log", _ => log)).ToDictionary(),
        After = After(after)
    };

    public static UseTool Tool(string id, Statement steps, Statement cleanup) => new(id, "Sequence", new Dictionary<string, string>(), new Dictionary<string, Statement> { ["steps"] = steps, ["finally"] = cleanup });

    public static Call Do(string name, string how) => new($"await Varia.StopTools.Acts.WorkAsync({Text(name)}, {Text(how)}, note)");
    public static Call PutBackCode(string name, double seconds = 0.02) => new($"await Varia.StopTools.Acts.PutBackAsync({Text(name)}, {seconds.ToString(System.Globalization.CultureInfo.InvariantCulture)}, note)");

    private static string Text(string text) => $"\"{text}\"";
    private static string How(string name, string moment, string how) => StepAt(moment) == name ? how : "ends";
    private static string[] After(string? after) => after is null ? [] : [after];

    private static Dictionary<string, Lane> Lanes(string name, Lane lane, Lane? cleanup)
    {
        var lanes = new Dictionary<string, Lane> { [name] = lane };
        if (cleanup is not null) lanes.Add("finally", cleanup);
        return lanes;
    }
}
