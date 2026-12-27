# For each: a small core and its first containers

A core that runs a graph and saves every step of the way, and For each and Sequence as extensions of it.
[ANSWER.md](ANSWER.md) has the result.

| Folder | What it is |
| --- | --- |
| `contract/` | The types that the core and all extensions share: steps, containers, flow tools, basic statements |
| `core/` | A library that runs one graph and keeps its progress in a SQLite file. It also writes a Function as C# |
| `extensions/loops/` | For each: one part for graphs, one for Functions, and the rules that both use |
| `extensions/group/` | Sequence, written the same way |
| `extensions/forgetful/` | For each with a mistake on purpose, for the test |
| `test/` | The proof itself. Do not use it from another folder |

## Use the core from another proof

1. Write `"uses": ["extensions", "for-each"]` in your `proof.json`.
2. Refer to `../for-each/core/Core.csproj`, and to `../extensions/load/Load.csproj` for compiling and loading.
3. Compile and load an extension as the [README of S0-08](../extensions/README.md) says. `Shared` is the file of
   `Varia.Proof.Contract`. Your own steps and containers are public classes with `[Tool("name")]` that implement
   `IGraphStep`, `IGraphContainer` or `IFunctionTool`. They can also be in your program: a toolbox takes any assembly.
4. Run a graph:

```csharp
using Varia.Proof.Contract;
using Varia.Proof.Core;

Toolbox tools = new Toolbox().Add(loops.Assembly).Add(typeof(MyStep).Assembly);
var graph = new Graph("orders", new Lane(new Node("orders", "For each")
{
    Settings = new Dictionary<string, Func<Scope, object?>>
    {
        ["in"] = _ => new[] { "ann", "bob" }, ["item"] = _ => "order", ["key"] = scope => scope.Get<string>("order"), ["at-once"] = _ => 2
    },
    Lanes = new Dictionary<string, Lane> { ["each"] = new Lane(new Node("mine", "My step")) }
}));
using var execution = new Execution(Path.Combine(folder, "run.db"), graph, tools);
Report report = await execution.RunAsync();
```

`new FunctionWriter(tools).Write(function)` gives the C# of a Function, which you compile like any other extension. It must
build on the extensions whose types it uses, such as `Loops`.

## Good to know

- **After a crash,** open the same file with the same graph. Steps whose end was not saved run again.
- **Expressions** are delegates here. S0-14 can put compiled ones in their place. They read variables with `Scope.Get`, and a
  step's result under the id of the step. Every value goes through JSON.
- **Order:** `After` names nodes that stand earlier in the same lane and must have succeeded. Nodes without it start at once.
- **The end of a container:** it may send `Finish` only after it was given a `LaneEnded` for every lane that it started.
  Until then the core refuses it, also if all lanes have already ended, and the container fails. So a container that wants
  the first of several lanes must still wait for the others and keep the first outcome in its state.
- **Kill points:** the last parameter of `Execution` is called at every point where the core saves or a step says so with
  `Point`. The text names the point.
- **Long work on the core's thread:** settings and answers of containers are worked out there, one at a time. Only steps
  run beside each other.
- **More basic statements:** derive from `FunctionWriter` and override `Write(Statement)`, for example for a cleanup.
- **Stop:** the token of `RunAsync` only reaches the steps. A step that then fails is a failed step. There is no Catch,
  Finally, failure wire, retry of a failed execution, or time limit. The Functions have no token and no check for Stop.
