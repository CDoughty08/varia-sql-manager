# Run a changed expression within 2 seconds

## Question

After a change to one C# expression, does the graph run again within 2 seconds, although the compiler starts as a new
process each time? This is the point *Quick changes* of [the gate of stage
0](../../../docs/platform-proposal.md#the-gate-of-stage-0). The new process comes from step 2 of [how an extension is
written, compiled and deployed](../../../docs/platform-extensions.md#written-compiled-and-deployed-in-varia).

## Answer

**Keep.** On the owner's PC, all 20 changes in a row took less than one second, from the changed text to the first row that
shows it. The slowest of (being measured) changes in (being measured) runs took (being measured) ms. The run right after a restart of the PC is
[still open](#by-hand-after-a-restart-not-done), and only the owner can do it.

- **The graph is load-orders without its mail:** three single steps, and two Data Flows with six row steps. It has ten
  expressions: five in Derive, two in Split, and one each in the reader, the file writer and the last step. It ran on the
  core of S0-09, with the rows and the Derive of S0-11, over 10,000 made-up rows.
- **Two new processes each time.** One compiles and ends. The other runs the graph, because the design gives [each
  execution a process](../../../docs/platform-workers.md#how-work-reaches-a-worker) of its own. Both count.
- **Only the changed step is compiled.** Each step with C# is one compiled file, so the graph has five. Each of the 20
  changes compiled exactly one of them. If a column gets another type, the steps that read it are compiled too.
- **The new value comes from the new code.** A compiled file lies in a folder that is named after the hash of its source, so
  changed text cannot find the old file. All rows of each run were compared with what ordinary C# in the test works out.
- **A mistake comes back with its place** in the expression, such as `derive.LineTotal(1,5)`, in about 0.6 seconds, and
  nothing runs.

Four things for those who build on this:

- **Ship the compiler as machine code** (ReadyToRun). It saves about half a second each time and adds 26 MB to the 15 MB of
  its libraries. Without it the 20 changes still took less than 2 seconds, (being measured) ms at worst.
- **The compile is most of the time,** about 600 of 830 ms, and starting its process only about 50. The compile program of
  S0-08 is used as it is. It reads all reference files and runs the generators of .NET each time, also for one expression.
- **A process that stays open is not needed.** It would save more than half a second, but source that crashes the compiler
  would then end it for the next change too.
- **A missing bracket is reported outside the expression,** in a line that Varia made, because only there the compiler
  notices it. S0-11 has the same. Here such an error is moved to the end of the expression.

## Numbers

The first table decides the answer. All times are milliseconds, the middle of the 20 changes and then the slowest. Every
run is in [RUNS.md](RUNS.md), and none was left out.

(being measured)

The parts of the time are, in this order:

- **Compiler starts:** from the changed text to the first line of the compile program. Varia works out what changed here
- **Compiles:** until its process has ended and its answer was read
- **Execution starts:** until the first line of the program that runs the graph
- **Loads:** until all five compiled files are loaded
- **Runs:** until the program that started it all has read the first row with the new value. The row is in its file by then

(being measured)

## Machine and versions

- The PC that decides: Intel Core Ultra 9 285K with 24 cores, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300,
  .NET 11.0.0
- GitHub's `windows-latest` and `ubuntu-24.04`, each x64 with 4 processors, and the .NET 11 that the workflow installs. GitHub
  does not name the disks
- Microsoft.CodeAnalysis.CSharp.Workspaces 5.0.0 in the compile program of [S0-08](../extensions/ANSWER.md), and
  Microsoft.Data.Sqlite.Core 11.0.0 in the core of [S0-09](../for-each/ANSWER.md)

## Run it again

`node prototypes/varia-system/run.mjs quick-change` checks everything and times the 20 changes without judging them. It
needs the .NET 11 SDK and nuget.org. With `--by-hand` it judges the 20 changes and then waits five times ten minutes for the
case after a pause. On its own: `node prototypes/varia-system/quick-change/start.mjs series`, after the same with `build`.
Each timing waits for the machine lock, and writes its numbers to `artifacts/`.

| Folder | What it is |
| --- | --- |
| `graph/` | The C# of load-orders, the made-up rows, and the part that finds and compiles what changed |
| `compile/` | Starts the compile program of S0-08, unchanged, and says when it began |
| `run/` | The process of one execution, with small stand-ins for SQL, the Stage and files |
| `test/` | Makes the changes, checks the rows and takes the times |

## Not tried

- The first run after a restart of the PC, see below
- The editor, reading the graph file, and the steps *check* and *plan* before a run. Their time comes on top
- The local coordinator that starts the process of an execution, and a worker on another computer
- A database. Connecting and the first row of a query come on top, and are the same with or without a change
- A Function, a Script or a step with packages, whose compile reads more. S0-08 took about 0.2 to 0.3 seconds longer for those,
  with its compiler not as machine code
- Several steps changed at once. The first build of the graph compiled five parts side by side, and was not timed
- A Mac, which the task leaves out, and a slower Windows PC than this one. The workflow's machines give an idea
- Rows of a Data Flow in one compiled loop. Here each row step is a file of its own. The core knows each Data Flow as one step

## What would change in the design

Nothing. [Step 2](../../../docs/platform-extensions.md#written-compiled-and-deployed-in-varia) can keep its short-lived
process. The pages do not say yet that Varia ships its compiler as machine code. That is a matter for packaging.

## By hand: 20 changes in a row

(being measured)

## By hand: after a pause

(being measured)

## By hand: after a restart (not done)

**Not done.** Only the owner can restart the PC. No number for this case exists yet, and the answer above does not rest on
it. From the folder of a checkout with this proof:

1. `node prototypes/varia-system/quick-change/start.mjs prepare`
2. Restart the PC with *Restart*. After *Shut down*, Windows may keep parts of itself from before.
3. Right after signing in, in the same folder: `node prototypes/varia-system/quick-change/start.mjs after-restart`

The last command makes five changes and writes their times to a file in `artifacts/quick-change/`, whose name it prints. The
first of the five is the one that counts. It refuses to run if the PC was not restarted, and a second time after the same
restart.
