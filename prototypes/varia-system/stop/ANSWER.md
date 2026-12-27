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
own, and so has each piece that a flow tool in a Function runs beside others. **No other piece gets that token later,** also
when its own is over. A later version did that, and work that a step had left behind, with a cleanup that hung, then held
back the Stop of an innocent step after it.

- **Before the first step** nothing had begun, so no Finally runs. If the inner container had not begun, only the outer
  one cleans up.
- **A cleanup that takes too long** has failed, and the next outer one still runs, with its whole time. This also holds
  for one that does not notice its limit and comes to its end later. In a Function it is then listed as still owed.
- **After a Stop the core does not ask a container any more.** What runs goes on to its end, nothing new begins, and
  then the cleanup lane runs. So For each and Sequence did not have to change. A container may save lists in its last
  answer, as For each without items does. They are saved, and the cleanup lane still runs.
- **A container that hangs while it answers does not hold back the cleanups beside it.** The core waits for each answer and
  can begin nothing meanwhile. An earlier version let the container answer on the thread of the core. If it hung there, a
  good cleanup beside it could not begin its next step, and ran out of time. Now each answer has a thread of its own, and so
  has the expression for the result of a lane.
  - **If it hangs in the work,** the Stop ends the waiting at once. Its own cleanup lane runs too. The process is ended
    after the wait, because that code still runs.
  - **If it hangs in a cleanup,** the core waits until the time of that cleanup is over. The cleanups beside it get this
    time back. Those around it do not, because it is their own time.
- **A library that never returns:** the process was ended after the wait, and a new one ran the lanes of the graph. The
  cleanup inside the Function was listed as still owed. If the library hangs in a cleanup, that lane has failed and the
  outer one runs in the new process. This also holds for a library that catches everything and keeps calling code of the
  author that has a cleanup.
- **A library that ends the process itself,** also with the exit code of a good end: a new process runs the lanes of the
  graph, as after a crash. An earlier version took exit code 0 for "all is done". Then no cleanup ran, and nothing listed it.
- **If the processes of an execution end too early again and again,** the cleanups still run. After ten the watching process
  stops the work. A cleanup lane in which ten more end has failed, and the one around it runs. An earlier version gave up
  after ten processes, and no further cleanup ran.
- **A step that is set to Run it again** was repeated without a Stop and not after one. This holds when its reply was
  lost and when the process died. It stays in the list of unknown results. Without that setting it was repeated in
  neither case.
- **Only a repeat that ends well settles an unknown result.** One that is stopped, or that fails, such as at the login,
  says nothing about the first try. An earlier version took each error for an answer and dropped the step from the list.
  So a step can be listed although its repeat failed for a clear reason, and the real core must do the same.
- **A lost reply is written down where it is lost,** as soon as its exception is made. An earlier version waited for the
  exception to arrive at the end of the step. It often did not: a cleanup that failed replaced it, and For each in a Function
  took it for a failed item. Now the step is listed in all these cases, and also if its code swallows the exception. The step
  then fails with the lost reply as its error, and it is repeated if it is set to Run it again. If the cleanup of a Function
  failed in the first try, it stays listed as owed after a good repeat.
- **In a cleanup lane it is repeated also after a Stop,** with a lost reply only if it is set to Run it again, and
  always if the process died. The cleanup is there to put things back, and nobody else does it. The design does not name
  this exception.

Twelve things for those who build on this:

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
- **Only the saved progress says that an execution is over, and never the exit code.** Any code in the process can end it
  with any number. The proof writes down the end after the report is saved. If the process ends between the two, the next
  one gives the report again.
- **Run it again needs a limit or a pause.** The proof has neither. A step whose reply is lost each time is repeated at once
  and without end: the review counted 9,138 tries in 2.2 seconds, until the Stop came. In a cleanup lane without a Stop
  nothing ends it, and so the cleanups around it do not run until someone stops the execution. This also holds for a step
  that settles the lost reply itself, if it loses it each time.
- **The core must run the cleanup of a container that it refuses.** The core of S0-09 ends a container that breaks a
  rule at once. The wrapper here helps only if the container throws an exception, or gives a value that cannot be turned
  into JSON. For any other broken rule, the cleanup of that container does not run yet. It is listed as not cleaned up, if
  something in the container had begun.
- **Code of an extension must not run on the thread of the core.** The real core should go on with the other lanes while a
  container answers. This one cannot, so the wrapper gives the time back instead.
- **There must be a way to handle an unknown result by name.** The proof has none. So a step that catches a lost reply and
  settles it itself is still listed as unknown, and fails.
- **Whatever reads rows from SQL Server must cancel the command before it closes the reader,** if rows are left. The
  token is not enough, as described under the numbers.
- **Never give one token to several pieces of work that run beside each other.** The flow tools of a Function do it right
  only because the writer puts `StopSign.Apart()` around each piece.
- **The tokens of work that is over stay in memory until the execution ends,** because nobody can say whether something
  still waits with them. Each takes about 60 bytes, and about 200 if something has waited with it. For a million steps this
  is up to 0.2 GB, which the real core may have to avoid. A Stop must also not begin a thread for each of them. The proof
  begins with at most 64 threads, and as long as tokens are left it doubles them every 10 to 20 ms. So with more than 64
  that hang, the next ones learn of the Stop that much later.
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
  cleanup that blocks or hangs holds back the others. The `using` may be inside the task or around the call that begins it.
  Varia does not add this to an author's C#.
- **Wait for all work that a step begins, before the step ends.** What it leaves behind still learns of a Stop, but the
  execution does not wait for it. If the process ends first, its `finally` blocks are cut off or never begin, and nothing
  lists them. Without a Stop it is not told at all that the execution is over.
- **Not let work that began in a cleanup outlive it.** Wait for it before the cleanup ends. Such work asks the sign of
  the cleanup, which is over and never learns of the Stop. So the process is ended after the wait. The cleanup lanes of the
  graph still run, but the other `finally` blocks of that step do not.
- **Put cleanup into `finally` or `Dispose`, not into `catch`.** A loop in a `catch` block sees the Stop. A
  `DisposeAsync` must be marked `async`, with braces or with an arrow. Otherwise Varia does not make it a cleanup, and its
  loops and waits see the Stop too.
- **Say that a reply was lost** with an `UnknownResultException`, made in the code of the step. It counts from then on,
  whatever happens to it.
- **Not hold on to the exception of a Stop.** A `catch` that swallows it helps nobody: the next check throws again.
- **Expect that nothing runs after a wait in a library that never returns.** The process ends, and with it every
  `finally`. The same goes for a library that ends the process.

## Numbers

**From Stop to the end of the step,** 100 times each in one run of the program. There were four such runs one after the
other, and a fifth, a sixth and a seventh later, each after a change to the wrapper. The middle is the highest of the
seven, and the longest is the longest of all 700. The last column is the time until the whole execution had ended, with
a cleanup that waits for 20 ms.

| Work | Middle | Longest | Longest with cleanup |
| --- | --- | --- | --- |
| **A loop in compiled code** | 7.6 ms | **98.7 ms** | 189.3 ms |
| A file being read, in blocks of 1 MB | 8.3 ms | 118.1 ms | 171.4 ms |
| A query that adds up, on one core | 9.4 ms | 124.4 ms | 175.1 ms |
| The same, on as many cores as the server likes | 9.3 ms | 144.7 ms | 353.7 ms |
| A query that sends rows | 9.5 ms | 204.1 ms | 717.9 ms |
| A query that waits | 7.5 ms | 99.1 ms | 150.2 ms |

The loop decides: it had to end within one second, and it did each time. Saving the Stop on the disk is part of each
time.

**The longest times change a lot from run to run.** The longest loop took 52.8, 98.7, 15.8, 16.3, 15.1, 87.9 and 69.4 ms
in these seven runs, and between 14.7 and 139.9 ms in earlier ones. The 353.7 and 717.9 ms are from the third run, which
looked disturbed. So a fourth was taken, and there no execution took longer than 171.4 ms. The table has all of them.
The longest time of a step, 249.9 ms, was a query in an earlier run. Whether all work shared one token or each piece had
its own made no difference that could be seen, when both versions ran in turns.

**The PC was not quite quiet.** The runs had the machine lock, but other programs were busy. The processor was at 15% in
the middle and 48% at most during the first three runs, at 16% and 48% during the fifth, at 50% and 80% during the
sixth, and at 35% and 79% during the seventh, this proof and the program that looked at it included. All the highest
middles are from the sixth, and that of the loop from the seventh: in the first five the loop needed at most 5.4 ms in
the middle. So the times are rather too long than too short.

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

**Cost of the check,** 15 rounds in each run, the middles and the worst of all seven runs:

| | Without | With the check | Worst without, with |
| --- | --- | --- | --- |
| Turn of a loop that calculates | 0.77 to 1.00 ns | 0.77 to 0.91 ns | 1.12, 1.10 ns |
| Turn of a loop that adds up a list | 0.20 to 0.28 ns | 0.21 to 0.28 ns | 0.43, 0.38 ns |
| The first loop in a cleanup after a Stop | 0.78 to 1.04 ns | 2.06 to 2.80 ns | 1.27, 3.31 ns |
| Adding up a list there, only in the last three runs | 0.20 to 0.26 ns | 2.15 to 2.58 ns | 0.30, 2.95 ns |
| Calculating in an execution beside a stopped one, only in the last three runs | 0.82 to 1.06 ns | 2.09 to 2.64 ns | 1.37, 3.24 ns |
| Adding up a list there, only in the last three runs | 0.21 to 0.26 ns | 2.04 to 2.86 ns | 0.38, 3.49 ns |
| A `finally` block | 0.2 to 0.3 ns | 134 to 175 ns | 6.4, 305 ns |
| A `finally` block after a Stop, which is also written down | 3.6 to 3.8 ns | 5.9 to 7.0 µs | 70.2 ns, 18.1 µs |

As long as nothing was stopped in the process, the check cost at most 0.02 ns per turn in the middle of each run, but
0.09 ns in one loop of the fourth. **After the first Stop in a process a turn of such a loop takes 2 to 3 ns, for every
execution in it and until the process ends,** because one field says for all that something was stopped. This matters if
executions share a process: the real one could take the field back when the last stopped execution is over. A `finally`
block inside a loop over rows would be noticed. To note that a Function owes a cleanup, and later that it is done, took
4.9 to 6.5 µs.

**The cases:** 214 in the workflow on each system and five queries on Linux. They have no limit in seconds. Two of them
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
- a lost reply was only noticed when its exception arrived, or only by the exception itself and not inside another one
- a step that swallowed a lost reply counted as good
- a container answered on the thread of the core, or the execution did not wait for code that was left behind
- the cleanups beside a hanging container did not get their time back, those around it did, or the watching process did not
  know of it
- code that was left behind could still read the file of the core
- the variables of a lane that are nested too deep were left to the core
- a cleanup lane that never began was not listed
- the result of a step was turned into JSON outside its place, where it does not see the Stop
- a repeat that was stopped or that failed settled the unknown result before it
- a step began in spite of the Stop
- a finished cleanup was not crossed off
- the time of a cleanup also ran without a Stop
- a cleanup that came to its end too late counted as good, in a graph or in a Function
- a step whose process had died was repeated without the setting
- all work shared one token, or only the pieces inside a Function or inside a step did
- a token was forgotten when its piece of work was over, although something still waited with it
- such a token was given to the next piece of work
- a Stop began a thread for each token, or never more than the first 64
- the query was not canceled before its reader was closed
- the watching process believed the exit code
- it gave up after some processes instead of stopping the work, or instead of failing the cleanup in which they ended
- it failed the cleanups around that one too, or said that it took too long
- it counted processes from before the Stop, or those that brought a cleanup to its limit, when it gives up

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
- A container that breaks a rule without an exception, as said above. It is only listed
- A lost reply in code that is called without the context of its step, if another exception replaces it there. Nothing can
  say then which step it was. If its exception arrives, also inside another one, the step is listed
- A lost reply that comes when the whole execution is over, from work that a step left behind
- Hundreds of library calls that each hold a thread of .NET for ever. A cleanup needs such a thread to begin, and .NET adds
  new ones slowly
- A container that hangs before a Stop. It holds back the other lanes until the Stop or the time limit comes
- Waiting for a person when a result is unknown. Here such a step counts as failed at once, and the cleanup begins
- Catch, a retry of an execution that was stopped, failure wires, and permission to commit
- Waiting for an old transaction to be over before the cleanup begins. Here it begins as soon as the step has ended
- A good cleanup beside one that ends the process each time. Its finished steps are kept, but a step that needs longer than
  the process lives begins again each time. After ten processes both cleanups have failed and are listed, and those around
  them run. Nobody can say which of the two did it. The real core could then run them one after the other
- Ten processes that end too early, although each came further than the one before. The work is stopped then too. The ten is
  a guess
- An execution whose process ends ten more times after the Stop while no cleanup runs, for example because it cannot start at
  all. The watching process gives up then, with an error
- Work that ends in the very moment in which its process is ended. If a cleanup begins just then, it is cut off. A graph
  begins it again, and a Function owes it
- A piece of work that catches the Stop and then begins more than 100 cleanups of its own, one after the other, or that
  must `Dispose` more than 100 of a `struct` or a `record`. The later ones do not hold the time back. If they are cut off,
  the Finally lanes of a Function are listed as owed, and a `finally` block or a `Dispose` that an author wrote is lost
- Thousands of pieces of work at once whose cleanups all hang or take long. Each then holds a thread. 300 that hang were
  tried, and 20,000 that are over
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
- The same table: "That execution's process ends", for a crash, would add "and a new one goes on. After ten the work is
  stopped, and the cleanup lanes run". It would also name a library that ends the process itself.
- [Functions](../../../docs/platform-functions.md#power-without-surprises): "an ordinary catch does not see it" would add
  "and a cleanup that fails does not hide it". In C# a catch does see it, so the proof writes it down where it is lost.
- [Functions](../../../docs/platform-functions.md#power-without-surprises): "Cleanup still runs after Stop" would add
  "unless the process had to be ended. Then the execution lists what is still owed".
- [Not yet known](../../../docs/platform-extensions.md#not-yet-known): the point about Stop can go.

## By hand: the times

Taken on the PC named above, with the results under [Numbers](#numbers). All seven cases passed in all seven runs. The
seventh was taken with the newest code. Two runs with an earlier query step were red, because one query that sends rows
did not end.
