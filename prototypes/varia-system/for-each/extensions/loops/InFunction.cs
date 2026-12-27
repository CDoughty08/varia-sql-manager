using System.Collections.Generic;
using Varia.Proof.Contract;

namespace Varia.Loops;

/// <summary>
/// For each in a Function. The same settings and the same lane as in a graph, and result: what an item gives, as C#.
/// </summary>
[Tool("For each")]
public sealed class InFunction : IFunctionTool
{
    public Statement Write(IFunctionPlace place)
    {
        string item = place.Setting("item", "item"), keepGoing = place.Own("keepGoing");
        string list = place.Own("list"), items = place.Id, next = place.Own("next"), failed = place.Own("failed"), at = place.Own("at"), error = place.Own("error");
        string Ended(string outcome, string message, string result) => $"new Varia.Loops.Item({list}[{at}].Key, Varia.Proof.Contract.Outcome.{outcome}, {message}, {result})";

        // Several copies of this loop may run at the same time. They share the two counters, and each item is taken by one.
        Statement loop = new Loop(new Block(
            new Branch($"!{keepGoing} && System.Threading.Volatile.Read(ref {failed}) > 0", new Leave()),
            new Assign(at, $"System.Threading.Interlocked.Increment(ref {next}) - 1", "int"),
            new Branch($"{at} >= {list}.Count", new Leave()),
            new Assign(item, $"{list}[{at}].Value", "var"),
            new Catch(
                new Block(place.Lane("each"), new Assign($"{items}[{at}]", Ended("Succeeded", "null", place.Setting("result", "null")))),
                error,
                new Block(new Assign($"{items}[{at}]", Ended("Failed", $"{error}.Message", "null")), new Call($"System.Threading.Interlocked.Increment(ref {failed})")))));

        List<Statement> all =
        [
            new Assign(list, $"Varia.Loops.Items.Of({place.Setting("in")}, {(place.Has("key") ? $"{item} => {place.Setting("key")}" : "null")})", "var"),
            new Assign(items, $"{list}.ConvertAll(entry => new Varia.Loops.Item(entry.Key, Varia.Proof.Contract.Outcome.NotStarted, null, null)).ToArray()", "var"),
            new Assign(keepGoing, place.Setting("keep-going", "false"), "bool"),
            new Assign(next, "0", "int"),
            new Assign(failed, "0", "int"),
            place.Has("at-once") ? new Together($"Varia.Loops.Items.AtOnce({place.Setting("at-once")})", loop) : loop,
            new Branch($"{failed} > 0", new Fail($"new Varia.Loops.ItemsFailedException({failed}, {items})"))
        ];
        return new Block(all);
    }
}
