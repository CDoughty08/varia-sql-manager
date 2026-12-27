# For each as an extension, in a graph and in a Function

## Question

Can For each be an ordinary extension, which only decides what runs next, while a core that does not know it saves and runs
everything? And can the same extension also serve Functions? This is *For each as a prototype* in [how Varia uses
extensions itself](../../../docs/platform-extensions.md#how-varia-uses-it-itself), and the second open point under [not yet
known](../../../docs/platform-extensions.md#not-yet-known).

## Answer

**Keep.** For each and Sequence run on a core that names neither of them.

- **Killed at every point, the end was the same.** Seven graphs were killed at 1278 points: before each save, after every
  single write inside it, after it, and before, during and after each file that a step wrote. Each run then started again
  and ended with the same files, and the same items with the same outcome and result. Nothing whose end was saved ran a
  second time. With one item at a time, every point of the clean run had its kill. With several at once the order differs
  a little from run to run, so there the kills were counted by number.
- **A second kill soon after the new start** did no harm either, in 275 runs of the nested graph.
- **The test can fail.** For each with a counter of failed items in memory looked right in the clean run. After 45 of 127
  kills it said that all went well although an item had failed.
- **The list is saved at the start.** One graph lists a folder and writes into the same folder. After a kill it goes on
  with the old list.
- **Two items with the same key** are an error before the first item starts, in a graph and in a Function.
- **In a Function** For each becomes a plain `while` loop in C#, or several copies of it with a number at once. It gave the
  same list of items in the same order as the graph in all seven cases, also with failures and nested.

**One extension with two parts is worth it, but they share the rules and not the loop.** What a key is, when two are the
same, what an item returns and the texts of the errors are in one file of 49 lines that both parts use. So both always
agree on them. The loop itself is written twice, in 54 lines for graphs and 41 for Functions, because the two work in
different ways: one answers a question at a time and forgets everything in between, the other writes code that runs
through. A change to the loop, such as a limit for Keep going, must be made in both. The test that compares their lists is
what keeps them equal, so every container with two parts needs one. For Sequence there is nothing to share: its two parts
are a few lines each.

Three things for those who build on this:

- **A long list must not be in the state.** The state is saved again at every event. With the whole list in it, an item
  took about twice as long in a list of 10,000. With 1,000 items there was no clear difference yet. So the contract has a
  command that saves a list once, beside the state.
- **The settings belong into the state.** *At once* and *Keep going* can be C#. Worked out again at a later event, they
  could give another answer.
- **The mistake with the counter can be found without a kill.** In a changed copy, the core made a new container object for
  every question. Then the clean run was wrong at once. The real core could do that at least in tests. A static field would
  still get past it.

The core refuses an answer that breaks a rule. The container then fails once, and the execution goes on to its end. There
is a case for each of these:

- a key or a list used twice, or a lane that does not exist
- a variable that would hide another or has the name of a node
- a name or key that is null, or that changes when it is saved, so that two could become the same
- an end before the container was told that everything inside it has ended, two ends at once, or an end that is neither
  succeeded nor failed
- waiting for nothing, a command that the core does not know, and an exception, also while the object is made

## Numbers

No time here decides anything. The kill test on the Windows PC, where each kill is a run of its own:

| Graph | At once | Points killed | Wrong ends |
| --- | --- | --- | --- |
| Lists a folder and writes into it | 1 | 108 | 0 |
| Seven items with two steps each, then a step that adds up | 3 | 281 | 0 |
| Five items, one fails, Keep going | 2 | 127 | 0 |
| The same | 1 | 127 | 0 |
| Five items, one fails, no Keep going | 1 | 83 | 0 |
| Two regions, each a Sequence with a For each of three parts | 2 and 2 | 276 | 0 |
| The same | 1 and 1 | 276 | 0 |
| **Together** | | **1278** | **0** |
| The same nested graph, killed twice | 1 and 1 | 276, 275 of them twice | 0 |
| Counter in memory, Keep going | 1 | 127 | **45** |

In this run, 29 to 525 extra tries of interrupted steps were counted for each graph.

Time for one item whose step does nothing, one at a time, five runs, the middle and the worst. An item needs three saves,
and each waits until the disk has it. Other programs were running.

| Items in the list | List saved once | Whole list in the state, in a changed copy |
| --- | --- | --- |
| 10 | 7.5 ms, 16.6 ms | 8.3 ms, 18.2 ms |
| 100 | 5.3 ms, 5.5 ms | 6.2 ms, 7.0 ms |
| 1,000 | 5.0 ms, 5.9 ms | 5.3 ms, 5.5 ms |
| 10,000 | 5.4 ms, 6.2 ms | 11.1 ms, 11.2 ms |

In the copy, `Progress` in `extensions/loops/InGraph.cs` has the list of entries as one more field, each item is read from
there, and nothing sends `SaveList`. The rest is the same. The items are plain numbers. Larger values were not measured.

Broken on purpose by hand, in copies of the code. Each time cases failed:

- State saved apart from the new work: all eight kill cases
- The list made again after a new start: the graph that lists a folder
- Interrupted steps not taken back: all eight kill cases
- One item more at once than allowed: the clean runs
- Results of the inner loops of two regions mixed up: the comparison with the Function, and the kill case with two at once

## Machine and versions

- Windows PC: Intel Core Ultra 9 285K, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300, .NET 11.0.0
- The workflow runs the same cases on GitHub's `windows-latest`, `ubuntu-24.04` and `macos-latest`. Its log has their
  numbers
- Microsoft.Data.Sqlite.Core 11.0.0, SQLitePCLRaw.bundle_e_sqlite3 3.0.5, and the compile program of S0-08

## Run it again

`node prototypes/varia-system/run.mjs for-each`. It needs the .NET 11 SDK and nuget.org. For the longest list:
`dotnet run --project prototypes/varia-system/for-each/test -- time 10000`. [README.md](README.md) says how to use the core
from another proof.

## Not tried

- A power cut. Only the process was killed. The core waits for the disk at each save, but nobody pulled a plug
- A kill in the middle of SQLite's own writing. The points are before and after each statement and each commit
- A retry of an execution that has ended as failed. Only going on after a kill was tried
- A step that is not safe to repeat. That needs permission to commit (S0-15)
- Several workers, the limit of Keep going, wires for failure or either way, and Keep going for steps outside a loop
- A failure without Keep going while other items run. Which items had started then depends on timing, so two runs differ
- Expressions that Varia compiles (S0-14). In a graph they are delegates here
- If, Switch, For, While, Break, Catch, Finally and Stop, as the task says

## What would change in the design

No decision changes. Two sentences in [Extensions](../../../docs/platform-extensions.md) would say more:

- "The container answers with new state and commands, such as *start this lane*, *wait* or *finish*" would add *save this
  list once*, because the state is written again at every event.
- "Whether one container can serve graphs and Functions" is no longer unknown. It could say: "One container can serve
  both. The two parts share the settings, the keys, the result and the errors, but each has a loop of its own, and a test
  must compare them."
