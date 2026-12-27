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
- **A cleanup that takes too long** has failed, and the next outer one still runs, with its whole time.
- **After a Stop the core does not ask a container any more.** What runs goes on to its end, nothing new begins, and
  then the cleanup lane runs. So For each and Sequence did not have to change.
- **A library that never returns:** the process was ended after the wait, and a new one ran the lanes of the graph. The
  cleanup inside the Function was listed as still owed. If the library hangs in a cleanup, that lane has failed and the
  outer one runs in the new process.
- **A step that is set to Run it again** was repeated without a Stop and not after one. This holds when its reply was
  lost and when the process died. It stays in the list of unknown results.

Four things for those who build on this:

- **The time that code may ignore a Stop must not count while a cleanup is within its own time.** Otherwise the process
  is ended during a good cleanup of a Function, because 60 seconds of cleanup are longer than the 30 seconds that P44
  suggests.
- **The Stop must be saved before anything acts on it.** Otherwise the new process goes on with the work. The same goes
  for a cleanup that ran out of time: the new process would begin it again and hang again.
- **The core must run the cleanup of a container that it refuses.** The core of S0-09 ends a container that breaks a
  rule at once. The wrapper here helps only if the container throws an exception. For any other broken rule, the cleanup
  of that container does not run yet.
- **30 seconds of patience are enough** for the ordinary work that was measured here: the longest needed 0.2 seconds. Only
  one query did not end at all, as described under the numbers.

### How an extension learns of a Stop, and what its author must do

Varia adds a check to its source before it is compiled: at the start of each turn of every loop, before every `goto`,
and in a Function also before every step. After a Stop the check throws a `StopException`. A `finally` block and a
`Dispose` become a cleanup with a time of its own. The author must:

- **Give the token to everything that waits,** such as a query, a file or a delay. The check does not see inside a
  library.
- **In a cleanup, ask for the token again** with `StopSign.Token`. The token that the step was given is stopped by then,
  and a wait with it ends at once.
- **Put cleanup into `finally` or `Dispose`, not into `catch`.** A loop in a `catch` block sees the Stop. A
  `DisposeAsync` must be marked `async`. Otherwise Varia does not make it a cleanup, and its loops see the Stop too.
- **Not hold on to the exception.** A `catch` that swallows it helps nobody: the next check throws again.
- **Expect that nothing runs after a wait in a library that never returns.** The process ends, and with it every
  `finally`.

## Numbers

**From Stop to the end of the step,** 100 times each in one run of the program. There were three such runs one after the
other. The middle is the highest of the three, and the longest is the longest of all 300. The last column is the time
until the whole execution had ended, with a cleanup that waits for 20 ms.

| Work | Middle | Longest | Longest with cleanup |
| --- | --- | --- | --- |
| **A loop in compiled code** | 5.0 ms | **68.8 ms** | 148.4 ms |
| A file being read, in blocks of 1 MB | 5.5 ms | 54.8 ms | 141.1 ms |
| A query that adds up, on one core | 6.8 ms | 90.9 ms | 316.3 ms |
| The same, on as many cores as the server likes | 6.6 ms | 147.2 ms | 333.4 ms |
| A query that sends rows | 7.6 ms | 197.7 ms | 1028.3 ms |
| A query that waits | 6.2 ms | 100.0 ms | 224.9 ms |

The loop decides: it had to end within one second, and it did each time. Saving the Stop on the disk is part of each
time.

**The PC was not quiet.** The runs had the machine lock, but other programs were busy. The processor was at 40% in the
middle and 84% at most, this proof included. So the longest times are rather too long than too short.

**One query did not end.** In an earlier run, one execution with the query that sends rows had not ended two minutes
after it began. The Stop had been sent. That version of the test did not say where it hung. The same query then ended
after a Stop in about 6,900 more executions, and in 25,800 rounds of a small program with only the driver. So the cause
is not known, and it can be the driver, the server or this proof. The test now says where it was. For Varia it means
that also a query needs the rule that a process is ended after a wait.

**Cost of the check,** 15 rounds in each run, the middles and the worst of all three runs:

| | Without | With the check | Worst without, with |
| --- | --- | --- | --- |
| Turn of a loop that calculates | 0.87 to 1.05 ns | 0.88 to 1.06 ns | 1.35, 1.13 ns |
| Turn of a loop that adds up a list | 0.24 to 0.26 ns | 0.25 to 0.26 ns | 0.27, 0.27 ns |
| The first loop in a cleanup after a Stop | 1.01 to 1.15 ns | 2.62 to 2.68 ns | 1.25, 2.73 ns |
| A `finally` block | 0.2 to 0.3 ns | 132 to 136 ns | 0.3, 247 ns |
| A `finally` block after a Stop, which is also written down | 3 to 4 ns | 8.8 to 10.2 µs | 6, 18.2 µs |

So the check costs at most 0.04 ns per turn as long as nothing was stopped. A `finally` block inside a loop over rows
would be noticed. To note that a Function owes a cleanup, and later that it is done, took 7 to 8 µs.

**The cases:** 131 in the workflow on each system and four queries on Linux. They have no limit in seconds. Two of them
make the known mistake on purpose, and two let a second Stop end the cleanup. The table fails then at each of the four
moments. Further mistakes were made by hand in the code. Cases failed when

- a `finally` block was not a cleanup
- the watching process did not wait for cleanups
- the Stop was not saved
- a cleanup that ran out of time was forgotten
- a step began in spite of the Stop
- a finished cleanup was not crossed off
- the time of a cleanup also ran without a Stop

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

Taken on the PC named above, with the results under [Numbers](#numbers). All seven cases passed in all three runs. In
the earlier run described there, the case of the query that sends rows failed, because one execution did not end.
