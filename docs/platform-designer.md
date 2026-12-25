# Working in the designer

Part of the [platform proposal](platform-proposal.md). Status: my proposal. Nothing is built.

## Notes

A note belongs to a step, a container, a wire or the whole graph. It shows as a small bubble there, and opens over the
canvas without moving anything. There is no loose text, as in SSIS, to leave behind when you move a step.

In the file, a note is a comment directly above its element:

```kdl
// TODO: ask finance before raising the batch size.
// Above 10000 the night load fills the log.
step load tool=sql.write id=sm51d {
  // Only lines that passed the address check.
  in rows from=price.rows
  connection warehouse
  batch-size from=batchSize
}
```

The second note is on the wire, because a wire is a line in the step that receives it. A note above a setting shows
beside it in the panel.

- **What counts:** `//` lines with no blank line before the element. Other comments show only in the text view.
- **Rename, move, wrap, copy and paste** take the note along. **Delete** removes both, and undo brings both back.
  Unwrapping a container says that its note will go.
- **Find** searches notes. One that starts with `TODO:` gets its own colour, and *Find to-dos* lists them. They never
  stop a build.
- **A note is not the description.** `doc` is what callers see. A changed note does not count as a changed graph.

### Is a comment safe enough?

Yes, if Varia uses its own KDL reader. To KDL, a comment is [only
whitespace](https://github.com/kdl-org/kdl/blob/main/draft-marchan-kdl2.md), so a library may drop it. Of two JavaScript
libraries I tried, one kept every comment and one lost them all. [KdlSharp](https://github.com/AndreyAkinshin/KdlSharp),
for .NET, skips them. Varia needs its own reader anyway, to change only the lines you edit.

I also tried Git's plain text merge:

| Two people change | Comment above | `note "..."` line inside | `note="..."` property |
| --- | --- | --- | --- |
| The note, and the step's name | Conflict | Conflict | Conflict |
| The note, and the first setting inside | Merges | Conflict | Conflict |

So a real node or property is no safer in Git. `rune merge` knows which step a note belongs to. It asks only if both
people changed the note, or if one changed it and the other deleted the step.

One risk remains: if you move a step in a text editor and forget its comment, the note lands on whatever comes next. I
would accept that. Notes with authors and replies would need a real node, but Git reviews have those.

## Settings that are not fixed

Every setting that can change has the same three choices at the end of its row, in every panel, opened with a click or a
key. Some settings are [always fixed](#what-stays-fixed).

| Choice | Meaning | In the file |
| --- | --- | --- |
| **Fixed** | You typed or picked it | `batch-size 5000` |
| **Variable** | A variable, a parameter or an earlier step's result | `batch-size from=batchSize` |
| **C#** | An expression | `batch-size value="isNight ? 50000 : 5000"` |

Here `from=` is always a name and `value=` is always C#. Braces in fixed text are only braces. If you insert a variable
into a text box, the row changes to C#: `path value=#"$"rejects/{region}.csv""#`.

**Fixed** shows only a small icon, with *Fixed* as its tooltip and its name for screen readers. **Variable** and **C#**
stand there as words, so they stand out. The room that this saves goes to the value.

This covers connections, table names, paths and SQL text too. Conditions, loop lists and keys are always C#, so they have
no button.

### What you see

```text
 Load orders                                         Write to SQL Server
 [ All | Not fixed (3) | Errors (1) ]          Show values for: [ Test v ]
 -------------------------------------------------------------------------
 Connection      warehouse                                             (=)
 Target table    "stg.Orders_" + region                       [ C#       ]
                 now  stg.Orders_NO
 Batch size      batchSize                                    [ Variable ]
                 now  5000, from environment Test
 Time limit      region.Trim()                                [ C#       ]
                 Error: Cannot implicitly convert type 'string' to 'TimeSpan'
 Retries         set on Price and load
```

The `(=)` stands for the small icon. *Not fixed* filters the panel to the other two kinds.

- **On the canvas,** the step lists these settings in words: `Batch size = 5000 (batchSize)`. It shows three, then *and 2
  more*. Errors come first. Zoomed out, only the count remains.
- **Value now** never guesses. If a step fills the variable, it says *set by Count files when it runs*, with the value
  from your last run. A secret shows its name only.
- **The Values list** is one grid of every such setting in the graph, with what is written, its value and its origin.
  Filter it by variable to see everything `region` affects.

### Where a value comes from

Click a parameter's value to see every place that could set it. The lowest filled line wins:

```text
 batchSize
   Default          1000     rune.project
   Environment      5000     Test             <- used
   Job              -        Load orders NO
   Event            -        Nightly
   Typed by hand    -        Run now
```

A parameter is declared once, in the graph or the project, so it has one default. *Show values for* switches the whole
panel to an environment, a job or a past execution. An environment's values are read once, when you pick it, and shown
with that time. A job sets parameters, never a setting inside a step. If a job should change a setting, choose **Make a
parameter** on its button. A Blueprint's inputs come from its caller.

### When it is worked out, and errors

- **Once, just before the step starts,** and again for each loop item. In a Data Flow, once when it starts, not per row.
- **The result is saved,** so history shows the real table name. A retry that continues a half-finished load uses it
  again.
- **Types must match,** by C# rules. An expression may only work something out. Anything that acts is a step.
- **A compile error** shows in the same words on the row, on the step, in the Values list and in `rune check`. The graph
  still opens and saves. You cannot build it, but you can run another container on its own.
- **An error while running** fails the step before it does anything. The message names the setting and the values it
  read.

### What stays fixed

These show nothing at the end of their row:

| Always fixed | Why |
| --- | --- |
| A step's name and id | History, retry and wires find the step by them |
| Its kind, and which Blueprint or Function it calls | They decide which settings exist. Use **Switch** to choose |
| Wires, and what sits inside what | They are the graph. Use **If** and **Switch** |
| Declared inputs, outputs and variables | The compiler checks everything else against them |
| *One transaction*, *keep one connection* and *commit together* | The build checks the steps against them |

An extension can also mark a setting as fixed, with a reason that the panel shows.

## Your own rules

A rule is a C# method in your project. It reads a graph and returns messages:

```csharp
[Rule("no-whole-delete")]
public static IEnumerable<Finding> NoWholeDelete(GraphModel graph) =>
    from step in graph.Steps
    where step.Sql is { IsKnown: true }
    from delete in step.Sql.WholeDeletes()
    select new Finding(step, $"This removes every row of {delete.Table}.");
```

`rune.project` says which rules apply and how serious each is:

```kdl
rules "../company-rules" {
  rule no-whole-delete severity=error
  rule load-error-path severity=warning
  rule job-has-alert severity=warning
}
```

An **error** stops the build. Varia ships these three, and one for step names, as files to copy.

- **What a rule sees:** one graph or one job, with its steps, containers, wires, connections and settings. T-SQL comes
  already parsed. SQL built while the graph runs is listed as *not checked*.
- **Where it runs:** in the designer, in `rune check --rules-from main`, and in the build. The deploy
  screen shows the warnings.
- **A rule that crashes or hangs** counts as an error.

**Turning a rule off in one place** needs a reason, and the deploy screen lists it:

```kdl
step clear tool=sql.run id=s8d1e {
  ignore-rule no-whole-delete reason="Small table, filled again by the next step"
}
```

**Jobs** live on the server, so their rules travel in the release. A worker runs them when you save the job, and
what they find is shown as a warning. When a new release goes live, they run again for every job of that project. The
rules of a release never run there before it is live, because they would be code that nobody has approved, on a worker of
that environment.

**Who may change a rule,** or how serious it is, is decided by Git. After a pull, a merge or another branch that changed
one, Varia [asks before running it](platform-extensions.md#forms-and-looks). `--rules-from main` takes the rules, and the
list of them in `rune.project`, from main, so a pull request can neither weaken a rule nor run its own.

## Running on your own computer

A graph that you run from the designer uses the connections that you filled in for your computer. They may lead to
Production. The **Run** button then carries the red *PROD* tag.

- **Reading needs no question.** A run that writes asks once, at its start, and names every server and table that it
  changes, as far as they are known then. Connections always are.
- **What is not known yet stands there too.** A name that is worked out later shows as its C#, with its connection. A
  procedure or a program shows as *may change more on DWH01 / Warehouse*. The question says how many such steps there are.
- **It is your own access.** The run uses your sign-in, not a worker's, and is not an execution of the Production
  environment, which [never runs unsaved work](platform-servers.md#permissions).
- **The first rows of each step,** [200 unless you change it](platform-events.md#cleanup-and-size-limits), are kept on
  your computer, encrypted, for 7 days. On a server this happens only when somebody asks for it.

## Debugging

### What Rune does by itself

The engine saves its state between steps, so most debugging needs no C# debugger.

- **Pause** before or after any step, container or loop item, on any error, or when a C# condition is true, such as
  `order.Id == 4711`. Your pauses are kept on your computer, not in the graph file.
- **Look** at variables, settings as worked out, results, saved rows, and the exact SQL about to be sent.
- **Pause on a row wire** and go on one batch at a time. The whole Data Flow waits, and its open transaction keeps its
  locks, so a pause has a time limit.
- **Change a variable or a setting's value** for this run only. The execution records it, and the file does not change.
- **Step through a Function, node by node.** Rune writes the C# for Functions, so a debug build can include a stop point
  at each node. This needs a prototype.

### Changing code while paused

Edit the graph, Function or Script and press **Run again from here**. Varia compiles it, ends the paused execution, which
rolls back its open transaction, and starts a new one with the paused one as parent. Finished steps, variables and Stages
are kept [as in a retry with a fixed graph](platform-executions.md#retry), and the changed step runs from its own start.
Inside a *one transaction* Sequence, the whole Sequence rolls back and starts again. One that *keeps one connection* also
starts again from its first step, but what it committed stays.

You can also start from an earlier step. If that would write something twice, the button first lists what. This is only
for debugging, never for a job.

### Which debugger for C# lines

Stopping on a line in a Script or extension, with its call stack and local variables, needs a real .NET debugger.

| Debugger | Licence | December 2026 |
| --- | --- | --- |
| vsdbg | [Only with Microsoft's own editors](https://github.com/dotnet/vscode-csharp/blob/main/docs/debugger/Microsoft-.NET-Core-Debugger-licensing-and-Microsoft-Visual-Studio-Code.md) | Not for Varia |
| [netcoredbg](https://github.com/Samsung/netcoredbg) | MIT | The oldest open one. Last release in June. Shows less about values |
| [DNCDbg](https://github.com/viewizard/dncdbg) | MIT | Grew out of netcoredbg this year. Version 1.4.1 has builds for Windows, Linux and Mac |
| [SharpDbg](https://github.com/MattParkerDev/sharpdbg) | MIT | A year old, written in C# |

**I recommend two steps.** First, a paused run shows its process number, and you attach the Visual Studio, VS Code or
Rider you already have. That is little work to build. Later, Varia ships DNCDbg. The three open ones speak the same
[protocol](https://microsoft.github.io/debug-adapter-protocol/), so changing later is cheap. Each of the two new ones
has one main author. I have tried none of them.

**Why not swap code inside the running process?** An open source app may: the [compiler
part](https://learn.microsoft.com/en-us/dotnet/api/microsoft.codeanalysis.compilation.emitdifference), the runtime and
`dotnet watch` are MIT. But it fits badly:

- With
  [`MetadataUpdater.ApplyUpdate`](https://learn.microsoft.com/en-us/dotnet/api/system.reflection.metadata.metadataupdater.applyupdate),
  a method that is already running keeps its old code. .NET also [refuses the call while a debugger is
  attached](https://github.com/dotnet/runtime/blob/main/src/coreclr/vm/assemblynative.cpp).
- With a debugger attached, the debugger must do it. DNCDbg [does not](https://github.com/viewizard/dncdbg#readme),
  SharpDbg has it as [an open request](https://github.com/MattParkerDev/sharpdbg/issues/10), and netcoredbg offers it
  only through [a Tizen extension](https://github.com/viewizard/dncdbg/blob/master/docs/dbg_compare.md).

### What you will not get

- Changing the line you are paused on and continuing from that line. The step starts again.
- Undoing what a step already committed. *Run again* never cleans up a table.
- Stepping into a stored procedure.
- Attaching to Production, unless an administrator has allowed it. Use [Replay](platform-proposal.md#debugging) instead.

## Row previews while designing

Every step of a Data Flow has **Try with 200 rows**. It reads up to 200 rows from the source, runs everything up to and
including that step, and shows the rows in the lower pane. Nothing has to be run before, and nothing is written.

- **If the step itself writes or acts on another system,** the try stops before it and shows the rows that would arrive.
- **If a step before it acts on another system,** such as a web call that sends something, it stops before that step and
  says so. That goes for a source too, unless its query is marked [*only reads*](platform-recovery.md#your-own-sql).
- **Values from earlier steps,** such as `last.Version`, come from steps that only read. They run first. Any other value
  you type.
- **If the rows come from a Stage,** it begins at the source that fills the Stage.
- **A sort or a total** knows only these 200 rows, so its result is not the real one.
- **It can still load a busy server,** because a query that sorts does all its work before the first row. Rune stops the
  query after 200 rows.

The rows are real, so masked columns [stay hidden](platform-proposal.md#debugging) here too. A [text
file](platform-files.md#text-files) and a [web answer](platform-web.md#the-panel) have previews of their own.
