using System.Text.Json;
using Varia.Proof.Contract;
using Varia.Proof.Core;

namespace Varia.Proof.ForEach;

/// <summary>A graph for the kill test.</summary>
/// <param name="Loop">The id of the loop whose items the Function must give too.</param>
/// <param name="AtOnce">How many items each loop may run at the same time.</param>
internal sealed record Scenario(string Name, string Loop, IReadOnlyDictionary<string, int> AtOnce, Func<string, Graph> Graph)
{
    /// <summary>Then every run comes past the same points in the same order.</summary>
    public bool OneAtATime => AtOnce.Values.All(number => number == 1);
}

internal static class Scenarios
{
    public static readonly string[] Files = ["a", "b", "c", "d"];
    public static readonly int[] Numbers = [70, 10, 60, 20, 50, 30, 40];
    public static readonly string[] Orders = ["ann", "bob", "cid", "dan", "eve"];
    public static readonly string[] Regions = ["north", "south"];
    public static readonly int[] Parts = [1, 2, 3];

    /// <param name="loop">The name of the tool that repeats, so that another one can take its place.</param>
    public static Scenario[] All(string loop = "For each") =>
    [
        // The loop lists a folder and writes into the same folder. Listing it again after a kill would give more items.
        new("a list that changes", "copied", new Dictionary<string, int> { ["copied"] = 1 }, folder => new("copy", new Lane(
            Loop(loop, "copied", 1, _ => Directory.GetFiles(folder).Select(Path.GetFileName).Order(StringComparer.Ordinal), "file", new Lane(
                Write(folder, "copy", scope => $"copy-of-{scope.Get<string>("file")}", scope => $"Copied from {scope.Get<string>("file")}")) { Result = scope => scope.Get<int>("copy") },
                key: scope => scope.Get<string>("file"))))),

        new("three at once", "numbers", new Dictionary<string, int> { ["numbers"] = 3 }, folder => new("numbers", new Lane(
            Loop(loop, "numbers", 3, _ => Numbers, "number", new Lane(
                Write(folder, "first", scope => $"first-{scope.Get<int>("number")}", scope => new string('1', scope.Get<int>("number"))),
                Write(folder, "second", scope => $"second-{scope.Get<int>("number")}", scope => $"After {scope.Get<int>("first")}", after: "first")) { Result = scope => scope.Get<int>("first") * 10 }),
            Write(folder, "sum", _ => "sum", scope => $"{scope.Get<JsonElement[]>("numbers").Sum(item => item.GetProperty("Result").GetInt32())}", after: "numbers")))),

        new("keep going", "orders", new Dictionary<string, int> { ["orders"] = 2 }, folder => KeepGoing(loop, folder, 2)),
        new("keep going, one at a time", "orders", new Dictionary<string, int> { ["orders"] = 1 }, folder => KeepGoing(loop, folder, 1)),
        new("stop at a failure", "orders", new Dictionary<string, int> { ["orders"] = 1 }, folder => new("stop", new Lane(Order(loop, folder, 1, keepGoing: false)))),

        new("nested", "regions", new Dictionary<string, int> { ["regions"] = 2, ["parts"] = 2 }, folder => Nested(loop, folder, 2)),
        new("nested, one at a time", "regions", new Dictionary<string, int> { ["regions"] = 1, ["parts"] = 1 }, folder => Nested(loop, folder, 1))
    ];

    private static Graph KeepGoing(string loop, string folder, int atOnce) => new("orders", new Lane(
        Order(loop, folder, atOnce, keepGoing: true),
        Write(folder, "never", _ => "never", _ => "The loop failed, so this must not run", after: "orders")));

    private static Node Order(string loop, string folder, int atOnce, bool keepGoing) =>
        Loop(loop, "orders", atOnce, _ => Orders, "order", new Lane(
            Write(folder, "write", scope => scope.Get<string>("order"), scope => $"Order of {scope.Get<string>("order")}", refuse: scope => scope.Get<string>("order") == "cid")) { Result = scope => scope.Get<int>("write") },
            key: scope => scope.Get<string>("order"), keepGoing: keepGoing);

    // Both regions have parts with the same keys, so only the key of the outer item tells them apart.
    private static Graph Nested(string loop, string folder, int atOnce) => new("regions", new Lane(
        Loop(loop, "regions", atOnce, _ => Regions, "region", new Lane(new Node("group", "Sequence")
        {
            Lanes = new Dictionary<string, Lane>
            {
                ["steps"] = new Lane(
                    Write(folder, "open", scope => $"{scope.Get<string>("region")}-open", scope => scope.Get<string>("region")),
                    Loop(loop, "parts", atOnce, _ => Parts, "part", new Lane(
                        Write(folder, "part-file", scope => $"{scope.Get<string>("region")}-{scope.Get<int>("part")}", scope => $"Part {scope.Get<int>("part")} of {scope.Get<string>("region")}")) { Result = scope => $"{scope.Get<string>("region")} {scope.Get<int>("part")}: {scope.Get<int>("part-file")}" },
                        key: scope => scope.Get<int>("part")) with { After = ["open"] },
                    Write(folder, "close", scope => $"{scope.Get<string>("region")}-close", scope => scope.Get<JsonElement>("parts").GetRawText(), after: "parts")) { Result = scope => scope.Get<JsonElement>("parts") }
            }
        }) { Result = scope => scope.Get<JsonElement>("group") }, key: scope => scope.Get<string>("region"))));

    public static Node Loop(string tool, string id, int atOnce, Func<Scope, object?> list, string item, Lane each, Func<Scope, object?>? key = null, bool keepGoing = false)
    {
        var settings = new Dictionary<string, Func<Scope, object?>> { ["in"] = list, ["item"] = _ => item, ["at-once"] = _ => atOnce, ["keep-going"] = _ => keepGoing };
        if (key is not null) settings.Add("key", key);
        return new(id, tool) { Settings = settings, Lanes = new Dictionary<string, Lane> { ["each"] = each } };
    }

    public static Node Write(string folder, string id, Func<Scope, string> file, Func<Scope, string> text, string? after = null, Func<Scope, object?>? refuse = null) => new(id, "Write file")
    {
        Settings = new Dictionary<string, Func<Scope, object?>> { ["file"] = scope => Path.Combine(folder, file(scope)), ["text"] = text, ["refuse"] = refuse ?? (_ => false) },
        After = after is null ? [] : [after]
    };

    // ---- The same loops in a Function ----

    private const string WriteInput = "Func<string, string, bool, Task<int>>";

    /// <summary>For each scenario, the Function with the same loop. Its input "write" does what the step Write file does.</summary>
    public static Function? Function(string scenario) => scenario switch
    {
        "a list that changes" => new("Copied", [("string[]", "files"), (WriteInput, "write")], "object", "copied",
            Each("copied", "files", "file", "file", null, false, "size", new Assign("size", "await write($\"copy-of-{file}\", $\"Copied from {file}\", false)", "var"))),
        "three at once" => new("ThreeAtOnce", [("int[]", "input"), (WriteInput, "write")], "object", "numbers",
            Each("numbers", "input", "number", null, 3, false, "first * 10", new Block(
                new Assign("first", "await write($\"first-{number}\", new string('1', number), false)", "var"),
                new Call("await write($\"second-{number}\", $\"After {first}\", false)")))),
        "keep going" => OrdersFunction(2, true),
        "keep going, one at a time" => OrdersFunction(1, true),
        "stop at a failure" => OrdersFunction(null, false),
        "nested" => Nested(2),
        "nested, one at a time" => Nested(null),
        _ => null
    };

    private static Function OrdersFunction(int? atOnce, bool keepGoing) => new("AllOrders", [("string[]", "input"), (WriteInput, "write")], "object", "orders",
        Each("orders", "input", "order", "order", atOnce, keepGoing, "size", new Assign("size", "await write(order, $\"Order of {order}\", order == \"cid\")", "var")));

    private static Function Nested(int? atOnce) => new("AllRegions", [("string[]", "names"), ("int[]", "numbers"), (WriteInput, "write")], "object", "regions",
        Each("regions", "names", "region", "region", atOnce, false, "parts", new UseTool("group", "Sequence", new Dictionary<string, string>(), new Dictionary<string, Statement>
        {
            ["steps"] = new Block(
                new Call("await write($\"{region}-open\", region, false)"),
                Each("parts", "numbers", "part", "part", atOnce, false, "$\"{region} {part}: {size}\"", new Assign("size", "await write($\"{region}-{part}\", $\"Part {part} of {region}\", false)", "var")),
                new Call("await write($\"{region}-close\", System.Text.Json.JsonSerializer.Serialize(parts), false)"))
        })));

    public static UseTool Each(string id, string list, string item, string? key, int? atOnce, bool keepGoing, string result, Statement body)
    {
        var settings = new Dictionary<string, string> { ["in"] = list, ["item"] = item, ["result"] = result };
        if (key is not null) settings.Add("key", key);
        if (atOnce is not null) settings.Add("at-once", $"{atOnce}");
        if (keepGoing) settings.Add("keep-going", "true");
        return new(id, "For each", settings, new Dictionary<string, Statement> { ["each"] = body });
    }
}
