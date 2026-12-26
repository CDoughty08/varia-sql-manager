# Functions: a complete visual language

Part of the [platform proposal](platform-proposal.md). Status: settled is that Functions are a complete language. The
detail is for discussion.

Functions can express any program: execution wires, variables, loops, recursion, events, error handling, parallel work,
and your own types and interfaces. They compile to readable C#. Nothing is forbidden for having side effects.

## Function or Graph?

Ask one question: **if the machine dies halfway, is starting again from the top acceptable?** If yes, use a Function. If
no, or if it waits days for someone, use a Graph.

A Function is code. It runs in one process, holds its memory there, and a retry starts from the top. A Graph is a
record. Every step is saved, and it survives restarts.

A retry repeats a Function's effects unless you mark them **Remember**. If a worker is lost after such an effect, the
Function does not start again by itself, unless you chose [*Run it again*](platform-recovery.md#did-it-arrive) on it. *Ask
a person* is the default.

**A remembered call** saves its answer in Rune's own store when it finishes, under a key. The key is a name that you give
the call, unique in the Function, such as `call "Cards.Charge" order remember="charge"`, together with the keys of the
loops and calls around it. So it is still found after you fix the Function. Another try, or a
[retry](platform-executions.md#retry), with the same key and inputs uses that answer. If the answer was lost on the way,
the result is Unknown. If the key is the same but the inputs have changed, the step stops and asks a person, because
calling again could charge a customer twice. A remembered loop item also saves the variable changes it made, which a retry
applies again. An item that sends rows cannot be remembered. Nor can a call inside a transaction, because a rollback
undoes its work but not the saved answer, or a call over a [kept connection](platform-containers.md#keep-one-connection),
because its temp tables can be lost. If a cleanup step undid the Function, or its container [runs again from its
start](platform-containers.md#retry-in-a-graph), its saved answers are forgotten. So are those of a cleanup step that
finished undoing something, because it may have to undo it again. Any other retry that picks up keeps them, also in a
Catch lane or after a failure wire.

The step lists what a retry would
repeat. Leave Remember off for anything your cleanup undoes, such as taking a server out of a load balancer. If much of a
Function needs remembering, the editor offers to draft a Graph.

## What it looks like

```kdl
function price-line id=f2w8nd {
  input rows type=rows {
    column Quantity type=int
    column UnitPrice type="decimal(19,4)"
    column DiscountCodes type="nvarchar(200)"
    column TaxRate type="decimal(9,4)"
  }
  output rows type=rows from=rows {
    column NetAmount type="decimal(19,2)"
  }
  result priced type=bigint combine=sum

  on row as=line {
    var running value="line.Quantity * line.UnitPrice"
    for-each discount in="Discounts.For(line.DiscountCodes)" {
      if "discount.IsValid" {
        set running value="running * (1 - discount.Rate)"
      } // if
    } // discount
    send rows {
      set NetAmount value="TaxRules.Net(running, line.TaxRate)"
    }
    add priced value=1
  }
}
```

The canvas shows the same thing as nodes: white execution wires give the order, coloured data wires carry values. A method
call is a node, and a sum stays one line of C#. *NetAmount* is rounded where it leaves the Function, by SQL Server's rule,
and its pin says so. The file stores nested statements, one per line, so two people can merge it.

## Containers

Loops and branches are containers, in the style of SSIS's Sequence and Loop containers. The [rules are shared with
Graphs](platform-containers.md). They nest in the file, on the canvas and in the C# in the same way:

```kdl
function update-servers id=h4k9sd {
  input servers type="list<Server>"
  result updated type=int combine=sum

  on call {
    for-each server in=servers key="server.Id" {
      at-once 5
      sequence "Update one server" {
        time-limit "10m"
        call "LoadBalancer.Remove" server
        for-each package in="server.Packages" key="package.Name" {
          if "package.IsOutdated" {
            call "Host.Install" server package
            add updated value=1
          } // if
        } // package
        finally {
          call "LoadBalancer.Add" server
        }
      } // Update one server
    } // server
  }
}
```

Five servers are updated at once. After success, an error or Stop, the Finally lane of **Update one server** puts the
server back. If the machine dies or a result stays Unknown, the execution lists that cleanup as still owed. `updated` is
a result, not a variable, because five items running together would overwrite each other's count.

## Compared with Unreal Blueprints

| Like Blueprints | Different on purpose |
| --- | --- |
| Execution and data wires, pure nodes without execution pins | **Loops and branches are containers** that nest to any depth. No wire runs backwards. No power is lost, and the C# stays readable |
| Variables, structs, enums, lists, maps, sets, interfaces | **Values cannot change under you.** A computing node runs once, just before its first reader. If a variable it used could change before a later reader, the editor asks which value you mean |
| Events, custom events, handlers | **Handlers are listed in the file**, never attached invisibly at run time |
| Functions and macros | **Several named exits** make macros unnecessary. `exit found { ... }` declares one, and `return found { ... }` leaves through it |
| Waiting nodes | **Waiting works anywhere** except expression boxes, and the C# becomes async by itself |
| Breakpoints, watches, stepping, animated wires | **Text files**, with diff and merge |

## The parts

- **Containers:** Sequence, For each, For, While, If, Switch and Parallel, each with optional Catch and Finally lanes.
- **Jumps:** break and continue, for the nearest loop or a named outer one, plus return, throw and recursion.
- **Parallel work:** parallel lanes, For each with a maximum at once, first to finish, and timeouts. Every lane ends
  before its container does.
- **Types:** structs, enums, one-of types, collections, type parameters and interfaces, from a `.types` file or plain
  C#. Functions can be passed as values.
- **Variables** have three lifetimes: *call*, *instance* (one hosted copy, written `lives=instance`) and *execution*. The
  last is a variable of the graph, so [work that may run at the same time](platform-containers.md#variables-and-results)
  can read it but not change it. To keep a value longer, [save it with a
  step](platform-executions.md#keeping-a-value-between-executions). Login tokens need no variable, because the [connection
  renews them](platform-web.md#sign-in).
- **Calls go every way.** Functions call Functions, Scripts and tools such as SQL, HTTP, files, processes and remote
  hosts. Graphs, Blueprints and Scripts call Functions. I suggest that a Function does not call a Graph, because it
  runs as one piece and a Graph saves every step. Put both in a Graph.

## Where a Function can live

| Entry point | Used as |
| --- | --- |
| Call, without effects | An expression, a derived column, a condition |
| Call | A whole automation step |
| On start, on row, on batch, on timer, on error, on finish | A row component in a Data Flow, with any number of output ports. Extra columns pass through, and an input can be strict, [as in a Blueprint](platform-proposal.md#blueprints) |
| Call, started by a [job](platform-events.md#jobs) | A handler for a webhook, file, schedule or alert. It runs as a one-step Graph with full history |

One copy of a component handles one event at a time, so its variables need no locks. A value that must leave the Data
Flow is a **result**, such as the number of rows priced. The worker sends results to the server before the load commits,
and they count once the commit is confirmed. If the Data Flow sits in a loop, each item has its own copy of the
component, and the loop combines the results.

## Power without surprises

- **Effects are labelled, never banned:** *pure*, *reads*, *acts* or *unknown*. A C# method earns the pure label with
  `[Pure]`, which the compiler checks where it can see the code. Pure logic gets instant values as you edit, safe retry
  and every core. The rest previews as a **dry run**, using a recorded or typed answer, and says "not simulated" when it
  has none.
- **A lost reply cannot be swallowed.** If a commit's reply is lost, an ordinary catch does not see it. If the database
  [can say what happened](platform-recovery.md), Rune reads that first. Otherwise the author handles *Unknown* by name,
  or the attempt ends as Unknown. A transaction is always one that the author opened with a node.
- **Effects inside loops have identity.** A loop or row handler that acts needs a key that is unique for each item or
  row, and a duplicate is an error. A retry then never confuses one customer with another.
- **No limit on loop count.** Each step has a deadline you set, a memory limit for its process, and a Stop button that
  generated loops obey. A Function may call itself 1,000 deep, unless you change that on it. The error lists the last few
  calls with their values.
- **Cleanup still runs after Stop.** Finally blocks get their own time allowance, 60 seconds unless you change it. A
  server taken out of a load balancer is put back. If time runs out, the execution lists what was not cleaned up.

## Growing out of one

Large visual logic is harder to read than code. When a Function outgrows the screen, Rune suggests **Collapse to
Function** (Ctrl+Shift+E), then **Convert to Script**, and never blocks. Conversion is one way and keeps the id, signature
and tests, so callers do not change.

## What was tested

Hand-written C# in the shape Rune would generate compiled and ran, with awaits, nested loops, named exits and recursion.
All 17 mapped nodes had debugger positions pointing at the `.function` file, though no debugger was attached. Checking
for Stop on every loop turn cost about 0.1 ns a turn in a tiny loop. Dragging steps and wires in and out of deeply
nested containers has not been prototyped, and belongs in stage 0.
