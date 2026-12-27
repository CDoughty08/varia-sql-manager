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

**Work that runs beside other work also needs a token of its own.** A token tells its waiters one after the other, on one
thread. After some waits, such as `Task.WaitAsync`, a `PeriodicTimer` or a callback, .NET goes on with the code of the
author on that same thread, and so with its cleanup. An earlier version had one token for all work. The next piece of work
then learned of the Stop only after the cleanup before it, and never if that one hung. Now each step of a graph has its
own, and so has each piece that a flow tool in a Function runs beside others.

- **Before the first step** nothing had begun, so no Finally runs. If the inner container had not begun, only the outer
  one cleans up.
- **A cleanup that takes too long** has failed, and the next outer one still runs, with its whole time. This also holds
  for one that does not notice its limit and comes to its end later. In a Function it is then listed as still owed.
- **After a Stop the core does not ask a container any more.** What runs goes on to its end, nothing new begins, and
  then the cleanup lane runs. So For each and Sequence did not have to change. A container may save lists in its last
  answer, as For each without items does. They are saved, and the cleanup lane still runs.
- **A library that never returns:** the process was ended after the wait, and a new one ran the lanes of the graph. The
  cleanup inside the Function was listed as still owed. If the library hangs in a cleanup, that lane has failed and the
  outer one runs in the new process. This also holds for a library that catches everything and keeps calling code of the
  author that has a cleanup.
- **A step that is set to Run it again** was repeated without a Stop and not after one. This holds when its reply was
  lost and when the process died. It stays in the list of unknown results. Without that setting it was repeated in
  neither case.
- **Only a repeat that ends well settles an unknown result.** One that is stopped, or that fails, such as at the login,
  says nothing about the first try. An earlier version took each error for an answer and dropped the step from the list.
  So a step can be listed although its repeat failed for a clear reason, and the real core must do the same.
- **In a cleanup lane it is repeated also after a Stop,** with a lost reply only if it is set to Run it again, and
  always if the process died. The cleanup is there to put things back, and nobody else does it. The design does not name
  this exception.

Seven things for those who build on this:

- **The time that code may ignore a Stop must not count while a cleanup is within its own time.** Otherwise the process
  is ended during a good cleanup of a Function, because 60 seconds of cleanup are longer than the 30 seconds that P44
  suggests. The time stands still then, and goes on afterwards where it was. It must not begin again.
- **What was due when the Stop came always keeps its time. What begins later may hold the end back only so often.** A
  library that calls back for ever begins a new cleanup with each call. An earlier version began the time again with each
  one, and its process never ended. Standing still is not enough, because there may be almost no time between two
  cleanups. So a piece of work may begin 100 cleanups after the Stop, one after the other. Those after that do not hold
  the time back. The 100 is a guess.
  - **Not counted:** a `finally` block whose `try` began before the Stop, the first `Dispose` of an object that was made
    before it, a cleanup inside another one that is within its time, and the cleanup lanes of the graph. An earlier version
    counted all but the last two, and so cut off a good cleanup beside hundreds of others, or after 100 calls inside each
    other.
  - **For this Varia adds two more things to the source:** a note before each `try` that has a `finally`, and one in each
    object that has a `Dispose`. A `struct` or a `record` has no such note, so its `Dispose` is always counted after a Stop.
  - **A piece of work** that began before the Stop has a count of its own. Those that begin later share the count of the
    work that began them.
- **The Stop must be saved before anything acts on it.** Otherwise the new process goes on with the work. The same goes
  for a cleanup that ran out of time: the new process would begin it again and hang again.
- **The core must run the cleanup of a container that it refuses.** The core of S0-09 ends a container that breaks a
  rule at once. The wrapper here helps only if the container throws an exception, or gives a value that cannot be turned
  into JSON. For any other broken rule, the cleanup of that container does not run yet.
- **Whatever reads rows from SQL Server must cancel the command before it closes the reader,** if rows are left. The
  token is not enough, as described under the numbers.
- **Never give one token to several pieces of work that run beside each other.** The flow tools of a Function do it right
  only because the writer puts `StopSign.Apart()` around each piece.
- **30 seconds of patience are enough** for the ordinary work that was measured here: the longest needed 0.25 seconds in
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
- **Put `using (StopSign.Apart())` around each piece of work that runs beside others** in the author's own C#, such as
  each task of a `Task.WhenAll`, and ask for `StopSign.Token` inside it. Without it these pieces share one token, and a
  cleanup that blocks or hangs holds back the others. Varia does not add this to an author's C#.
- **Not let work that began in a cleanup outlive it.** Wait for it before the cleanup ends. Such work asks the sign of
  the cleanup, which is over and never learns of the Stop. So the process is ended after the wait. The cleanup lanes of the
  graph still run, but the other `finally` blocks of that step do not.
- **Put cleanup into `finally` or `Dispose`, not into `catch`.** A loop in a `catch` block sees the Stop. A
  `DisposeAsync` must be marked `async`, with braces or with an arrow. Otherwise Varia does not make it a cleanup, and its
  loops and waits see the Stop too.
- **Not hold on to the exception.** A `catch` that swallows it helps nobody: the next check throws again.
- **Expect that nothing runs after a wait in a library that never returns.** The process ends, and with it every
  `finally`.

## Numbers

**From Stop to the end of the step,** 100 times each in one run of the program. There were four such runs one after the
other, and a fifth later, after the last change to the wrapper. The middle is the highest of the five, and the longest
is the longest of all 500. The last column is the time until the whole execution had ended, with a cleanup that waits
for 20 ms.

| Work | Middle | Longest | Longest with cleanup |
| --- | --- | --- | --- |
| **A loop in compiled code** | 5.4 ms | **98.7 ms** | 162.1 ms |
| A file being read, in blocks of 1 MB | 6.2 ms | 118.1 ms | 171.4 ms |
| A query that adds up, on one core | 7.3 ms | 124.1 ms | 175.1 ms |
| The same, on as many cores as the server likes | 7.7 ms | 108.2 ms | 353.7 ms |
| A query that sends rows | 7.0 ms | 204.1 ms | 717.9 ms |
| A query that waits | 7.0 ms | 99.1 ms | 150.2 ms |

The loop decides: it had to end within one second, and it did each time. Saving the Stop on the disk is part of each
time.

**The longest times change a lot from run to run.** The longest loop took 52.8, 98.7, 15.8, 16.3 and 15.1 ms in these
five runs, and between 14.7 and 139.9 ms in earlier ones. The 353.7 and 717.9 ms are from the third run, which looked
disturbed. So a fourth was taken, and there no execution took longer than 171.4 ms. The table has all of them. The longest
time of a step, 249.9 ms, was a query in an earlier run. Whether all work shared one token or each piece had its own
made no difference that could be seen, when both versions ran in turns.

**The PC was not quite quiet.** The runs had the machine lock, but other programs were busy. The processor was at 15% in
the middle and 48% at most during the first three runs, and at 16% and 48% during the fifth, this proof and the program
that looked at it included. So the times are rather too long than too short.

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

**Cost of the check,** 15 rounds in each run, the middles and the worst of all five runs:

| | Without | With the check | Worst without, with |
| --- | --- | --- | --- |
| Turn of a loop that calculates | 0.77 to 0.80 ns | 0.77 to 0.86 ns | 0.85, 1.03 ns |
| Turn of a loop that adds up a list | 0.20 to 0.21 ns | 0.21 to 0.22 ns | 0.24, 0.26 ns |
| The first loop in a cleanup after a Stop | 0.78 to 0.85 ns | 2.06 to 2.20 ns | 1.08, 3.15 ns |
| Adding up a list there, only in the fifth run | 0.20 ns | 2.15 ns | 0.23, 2.45 ns |
| Calculating in an execution beside a stopped one, only in the fifth run | 0.82 ns | 2.09 ns | 0.92, 2.40 ns |
| Adding up a list there, only in the fifth run | 0.21 ns | 2.04 ns | 0.24, 2.31 ns |
| A `finally` block | 0.2 to 0.3 ns | 139 to 152 ns | 0.5, 252 ns |
| A `finally` block after a Stop, which is also written down | 3.6 to 3.8 ns | 5.9 to 7.0 µs | 70.2 ns, 13.6 µs |

As long as nothing was stopped in the process, the check cost at most 0.02 ns per turn in the middle of each run, but
0.09 ns in one loop of the fourth. **After the first Stop in a process a turn of such a loop takes about 2 ns, for every
execution in it and until the process ends,** because one field says for all that something was stopped. This matters if
executions share a process: the real one could take the field back when the last stopped execution is over. A `finally`
block inside a loop over rows would be noticed. To note that a Function owes a cleanup, and later that it is done, took
4.9 to 6.5 µs.

**The cases:** 170 in the workflow on each system and five queries on Linux. They have no limit in seconds. Two of them
make the known mistake on purpose, and two let a second Stop end the cleanup. The table fails then at each of the four
moments. Further mistakes were made by hand in the code. Cases failed when

- a `finally` block was not a cleanup
- a `DisposeAsync` or `DisposeAsyncCore` written with an arrow was not a cleanup
- the watching process did not wait for cleanups
- the time that code may ignore a Stop began again after each cleanup
- any number of cleanups held back that time, or those beside each other or inside another one were counted too
- a `finally` block or a `Dispose` that was due before the Stop was counted, or one that began later was not
- the same object could be cleaned up again and again without being counted
- all pieces of a step shared one count, or each that began after the Stop had a new one
- the count of one step also ended the time of a cleanup lane beside it
- the Stop was not saved
- a cleanup that ran out of time was forgotten, by the new process or by the watching one
- the cleanup lane did not run after a last answer that also saves a list, or that list was lost
- a value of a container that cannot be turned into JSON was left to the core
- a repeat that was stopped or that failed settled the unknown result before it
- a step began in spite of the Stop
- a finished cleanup was not crossed off
- the time of a cleanup also ran without a Stop
- a cleanup that came to its end too late counted as good, in a graph or in a Function
- a step whose process had died was repeated without the setting
- all work shared one token, or only the pieces inside a Function or inside a step did
- a token was forgotten when its piece of work was over, although something still waited with it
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
- A piece of work that catches the Stop and then begins more than 100 cleanups of its own, one after the other, or that
  must `Dispose` more than 100 of a `struct` or a `record`. The later ones do not hold the time back. If they are cut off,
  the Finally lanes of a Function are listed as owed, and a `finally` block or a `Dispose` that an author wrote is lost
- Thousands of pieces of work at once. Each token that is stopped has a thread of its own for a moment. 400 were tried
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
- [Containers](../../../docs/platform-containers.md#when-something-fails): "a step set to *Run it again* is not repeated"
  after a Stop would add "unless it is in a cleanup lane". The proof does it this way.
- [Extensions](../../../docs/platform-extensions.md#what-the-safeguards-do): "through a check that Varia adds to every
  loop" would add "and a `finally` block or a `Dispose` has its own time, so the check does not end it".
- The same table: "If Stop or a time limit does not end it, Rune ends that execution's process" would add "after a wait,
  which stands still while a cleanup is within its time, but not without end if work begins cleanup after cleanup when it
  was stopped already".
- The same table would add that an author who runs work beside other work must mark each piece, so that a cleanup in one
  does not hold back the Stop of the others.
- [Functions](../../../docs/platform-functions.md#power-without-surprises): "Cleanup still runs after Stop" would add
  "unless the process had to be ended. Then the execution lists what is still owed".
- [Not yet known](../../../docs/platform-extensions.md#not-yet-known): the point about Stop can go.

## By hand: the times

Taken on the PC named above, with the results under [Numbers](#numbers). All seven cases passed in all five runs, the
fifth with the code as it is now. Two runs with an earlier query step were red, because one query that sends rows did
not end.
