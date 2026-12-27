# Cleanup after Stop

## Question

If a run is stopped, does what it opened or took out of service still get put back? In an early trial the check for Stop
also stopped the cleanup. This is the point *Stop* in [the gate of stage
0](../../../docs/platform-proposal.md#the-gate-of-stage-0), and the first one under [not yet
known](../../../docs/platform-extensions.md#not-yet-known). The rules are under [when something
fails](../../../docs/platform-containers.md#when-something-fails) and [power without
surprises](../../../docs/platform-functions.md#power-without-surprises).

## Answer

**Keep.** After a Stop, a cancel or a time limit, each Finally that should run ran once to its end, from the inside out.
This holds in a graph and in a Function, both nested two deep.

What makes it work is that **there is not one sign for Stop but one for each place**. Work sees the Stop. Each run of a
cleanup has a sign of its own, which only says that its own time is over. The check in a loop and the token both ask for
the sign of the place where they run, so the same code works in both. A second Stop changes nothing.

- **Before the first step** nothing had begun, so no Finally runs. If the inner container had not begun, only the outer
  one cleans up.
- **A cleanup that takes too long** has failed, and the next outer one still runs, with its whole time. This also holds
  for one that does not notice its limit and comes to its end later. In a Function it is then listed as still owed.
- **After a Stop the core does not ask a container any more.** What runs goes on to its end, nothing new begins, and
  then the cleanup lane runs. So For each and Sequence did not have to change.
- **A library that never returns:** the process was ended after the wait, and a new one ran the lanes of the graph. The
  cleanup inside the Function was listed as still owed. If the library hangs in a cleanup, that lane has failed and the
  outer one runs in the new process.
- **A step that is set to Run it again** was repeated without a Stop and not after one. This holds when its reply was
  lost and when the process died. It stays in the list of unknown results. Without that setting it was repeated in
  neither case.

Five things for those who build on this:

- **The time that code may ignore a Stop must not count while a cleanup is within its own time.** Otherwise the process
  is ended during a good cleanup of a Function, because 60 seconds of cleanup are longer than the 30 seconds that P44
  suggests.
- **The Stop must be saved before anything acts on it.** Otherwise the new process goes on with the work. The same goes
  for a cleanup that ran out of time: the new process would begin it again and hang again.
- **The core must run the cleanup of a container that it refuses.** The core of S0-09 ends a container that breaks a
  rule at once. The wrapper here helps only if the container throws an exception. For any other broken rule, the cleanup
  of that container does not run yet.
- **Whatever reads rows from SQL Server must cancel the command before it closes the reader,** if rows are left. The
  token is not enough, as described under the numbers.
- **30 seconds of patience are enough** for the ordinary work that was measured here: the longest needed 0.2 seconds in
  all runs of this proof, earlier ones included.

### How an extension learns of a Stop, and what its author must do

Varia adds a check to its source before it is compiled: at the start of each turn of every loop, before every `goto`,
and in a Function also before every step. After a Stop the check throws a `StopException`. A `finally` block and a
`Dispose` become a cleanup with a time of its own. The author must:

- **Give the token to everything that waits,** such as a query, a file or a delay. The check does not see inside a
  library.
- **Cancel a query before closing its reader,** unless all rows were read: `command.Cancel()` in a `finally` block inside
  the `await using` of the reader. Closing a reader reads all rows that are left. The check in the loop often ends the
  reading while the driver is not waiting, and then the driver tells the server nothing.
- **In a cleanup, ask for the token again** with `StopSign.Token`. The token that the step was given is stopped by then,
  and a wait with it ends at once.
- **Put cleanup into `finally` or `Dispose`, not into `catch`.** A loop in a `catch` block sees the Stop. A
  `DisposeAsync` must be marked `async`, with braces or with an arrow. Otherwise Varia does not make it a cleanup, and its
  loops and waits see the Stop too.
- **Not hold on to the exception.** A `catch` that swallows it helps nobody: the next check throws again.
- **Expect that nothing runs after a wait in a library that never returns.** The process ends, and with it every
  `finally`.

## Numbers

**From Stop to the end of the step,** 100 times each in one run of the program. There were three such runs one after the
other. The middle is the highest of the three, and the longest is the longest of all 300. The last column is the time
until the whole execution had ended, with a cleanup that waits for 20 ms.

| Work | Middle | Longest | Longest with cleanup |
| --- | --- | --- | --- |
| **A loop in compiled code** | 4.9 ms | **21.6 ms** | 68.5 ms |
| A file being read, in blocks of 1 MB | 4.8 ms | 64.5 ms | 125.9 ms |
| A query that adds up, on one core | 6.6 ms | 63.7 ms | 124.0 ms |
| The same, on as many cores as the server likes | 6.7 ms | 107.9 ms | 153.0 ms |
| A query that sends rows | 6.5 ms | 94.5 ms | 132.0 ms |
| A query that waits | 5.6 ms | 74.0 ms | 115.9 ms |

The loop decides: it had to end within one second, and it did each time. Saving the Stop on the disk is part of each
time.

**The PC was not quite quiet.** The runs had the machine lock, but other programs were busy. The processor was at 25% in
the middle and 49% at most, this proof included. So the longest times are rather too long than too short.

**A query that did not end.** An earlier version of the query step gave the token to the driver and did nothing else. Its
query that sends rows then sometimes did not end within two minutes after a Stop. This made two runs of the times red,
one of them in the review. The review counted 5 of 14,137 executions with 8 at once.

- **Where it hung:** the read had ended with a `TaskCanceledException`, and closing the reader read the rest of the
  result, which takes hours. A `Cancel` that comes later waits for the same lock and does not help.
- **Why:** `SqlDataReader.ReadAsync` first asks the token to call it, and then looks whether the token is stopped. If the
  Stop comes between the two, it returns and takes its request back. Nobody has told the server then. This is how the
  source of the driver, version 7.1.2, reads. It was not watched happening there.
- **The driver alone does it too:** 7 of 10,828 rounds hung in a small program with 8 at once, each stopped in the middle
  of fast reading. With `command.Cancel()` before closing, 0 of 44,384 did.
- **In code that Varia compiles it is not rare.** Its loop has the check, which often throws between two reads. The step
  of the proof has that check now. Without the `Cancel`, the first Stop that was tried hung, and a Stop between two rows
  always must. The queries of the workflow have a case for it.

A query still needs the rule that a process is ended after a wait, because other code can forget the `Cancel`.

**Cost of the check,** 15 rounds in each run, the middles and the worst of all three runs:

| | Without | With the check | Worst without, with |
| --- | --- | --- | --- |
| Turn of a loop that calculates | 0.77 to 0.81 ns | 0.77 to 0.93 ns | 1.01, 1.09 ns |
| Turn of a loop that adds up a list | 0.20 to 0.21 ns | 0.21 to 0.26 ns | 0.26, 0.27 ns |
| The first loop in a cleanup after a Stop | 0.77 to 0.78 ns | 2.00 to 2.01 ns | 0.80, 2.08 ns |
| A `finally` block | 0.2 to 0.3 ns | 128 to 130 ns | 0.3, 236 ns |
| A `finally` block after a Stop, which is also written down | 3.6 to 3.7 ns | 5.2 to 5.8 µs | 4.4, 10.8 µs |

As long as nothing was stopped, the check cost at most 0.01 ns per turn in two of the runs, and 0.05 and 0.13 ns in the
third, where the loop without it was slower too. A `finally` block inside a loop over rows would be noticed. To note that
a Function owes a cleanup, and later that it is done, took 4.6 to 7.1 µs.

**The cases:** 135 in the workflow on each system and five queries on Linux. They have no limit in seconds. Two of them
make the known mistake on purpose, and two let a second Stop end the cleanup. The table fails then at each of the four
moments. Further mistakes were made by hand in the code. Cases failed when

- a `finally` block was not a cleanup
- a `DisposeAsync` or `DisposeAsyncCore` written with an arrow was not a cleanup
- the watching process did not wait for cleanups
- the Stop was not saved
- a cleanup that ran out of time was forgotten
- a step began in spite of the Stop
- a finished cleanup was not crossed off
- the time of a cleanup also ran without a Stop
- a cleanup that came to its end too late counted as good, in a graph or in a Function
- a step whose process had died was repeated without the setting
- the query was not canceled before its reader was closed

One mistake was not noticed: if the core still asks For each after a Stop, the check in the loop of For each ends it
anyway.

## Machine and versions

- The one PC of the times: Intel Core Ultra 9 285K with 24 cores, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300,
  SQL Server 2025 Developer (17.0.1000.7) on the same PC, reached through shared memory
- The workflow runs the cases on GitHub's `windows-latest`, `ubuntu-24.04` and `macos-latest`, and the queries on Linux
  against SQL Server 2022 in a container
- .NET 11.0.0, Microsoft.Data.SqlClient 7.1.2, Microsoft.CodeAnalysis.CSharp 5.0.0, and the core of S0-09

## Run it again

`node prototypes/varia-system/run.mjs stop`. It needs the .NET 11 SDK and nuget.org. For the times, set
`VARIA_TEST_SQL_SERVER` to a SQL Server on this PC, close other programs, and add `--by-hand`. The queries only read,
and they create nothing.

| Folder | What it is |
| --- | --- |
| `sign/` | What an extension shares with Varia: the check, the token, the cleanups. It also saves what a new process must know |
| `core/` | The wrapper around the core of S0-09, which is not changed. Also the checks for the source, the Functions with Finally, and the process that watches |
| `test/` | The proof itself |

## Not tried

- **A time limit on a step or a container.** The limit here is for the whole execution
- A container that breaks a rule without an exception, as said above
- Waiting for a person when a result is unknown. Here such a step counts as failed at once, and the cleanup begins
- Catch, a retry of an execution that was stopped, failure wires, and permission to commit
- Waiting for an old transaction to be over before the cleanup begins. Here it begins as soon as the step has ended
- A cleanup that makes its process crash each time. The watching process gives up after ten
- Work that ends in the very moment in which its process is ended. If a cleanup begins just then, it is cut off. A graph
  begins it again, and a Function owes it
- Code that calls itself without a loop. It has no check, so only the end of the process stops it. The same goes for
  code that is called back without the context of its step
- A power cut. The Stop waits for the disk, but what is owed and which cleanup ran does not
- What a Function made in a container with Finally cannot be read after that container. The real writer must declare it
  before
- A debugger in source with added checks. No line moves, but the text differs from the file (S0-22)
- Other systems than the PC above for the times, and a server across a network

## What would change in the design

No decision changes. These sentences would say more:

- [Containers](../../../docs/platform-containers.md#when-something-fails): "It counts from when the lane begins to run"
  would add "or from the Stop, if the lane runs already". Otherwise a cleanup that has run for five minutes without a
  Stop would end at once when the Stop comes. The proof does it this way.
- [Extensions](../../../docs/platform-extensions.md#what-the-safeguards-do): "through a check that Varia adds to every
  loop" would add "and a `finally` block or a `Dispose` has its own time, so the check does not end it".
- The same table: "If Stop or a time limit does not end it, Rune ends that execution's process" would add "after a wait,
  which does not count while a cleanup is within its time".
- [Functions](../../../docs/platform-functions.md#power-without-surprises): "Cleanup still runs after Stop" would add
  "unless the process had to be ended. Then the execution lists what is still owed".
- [Not yet known](../../../docs/platform-extensions.md#not-yet-known): the point about Stop can go.

## By hand: the times

Taken on the PC named above, with the results under [Numbers](#numbers). All seven cases passed in all three runs, with
the query step as it is now. Two runs with the earlier step were red, because one query that sends rows did not end.
