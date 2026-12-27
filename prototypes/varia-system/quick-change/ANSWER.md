# Run a changed expression within 2 seconds

## Question

After a change to one C# expression, does the graph run again within 2 seconds, although the compiler starts as a new
process each time? This is the point *Quick changes* of [the gate of stage
0](../../../docs/platform-proposal.md#the-gate-of-stage-0). The new process comes from step 2 of [how an extension is
written, compiled and deployed](../../../docs/platform-extensions.md#written-compiled-and-deployed-in-varia).

## Answer

**Keep.** On the owner's PC, all 20 changes in a row took less than one second, from the changed text to the first row that
shows it. The slowest of 100 changes in 5 runs took 882 ms. The run right after a restart of the PC is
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
- **The tests can fail.** With the text of a step left out of the hash, the old code ran and the rows were wrong. With the
  texts of all steps in every hash, the list of compiled steps showed a full rebuild.

Four things for those who build on this:

- **Ship the compiler as machine code** (ReadyToRun). It saves about half a second each time and adds 26 MB to the 15 MB of
  its libraries. Without it the changes still took less than 2 seconds on this PC, 1659 ms at worst, but more than that on
  GitHub's Windows machine.
- **The compile is most of the time,** about 600 of 830 ms, and starting its process only about 50. The compile program of
  S0-08 is used as it is. It reads all reference files and runs the generators of .NET each time, also for one expression.
- **A process that stays open is not needed.** It would save more than half a second, but source that crashes the compiler
  would then end it for the next change too.
- **A missing bracket is reported outside the expression,** in a line that Varia made, because only there the compiler
  notices it. S0-11 has the same. Here such an error is moved to the end of the expression.

## Numbers

The first table decides the answer. All times are milliseconds, the middle of the 20 changes and then the slowest. Every
run on the PC is in [RUNS.md](RUNS.md), and none was left out. For GitHub it is the first run. The workflow measures again each
time, and its log has the numbers.

| Where | Compiler starts | Compiles | Execution starts | Loads | Runs | **First row** |
| --- | --- | --- | --- | --- | --- | --- |
| PC, run 1 | 47, 52 | 613, 635 | 50, 58 | 35, 44 | 90, 118 | 835, 862 |
| PC, run 2 | 48, 60 | 603, 633 | 49, 66 | 41, 45 | 91, 122 | 836, 866 |
| PC, run 3 | 47, 55 | 605, 618 | 50, 58 | 41, 44 | 90, 110 | 828, 847 |
| PC, run 4 | 48, 60 | 612, 640 | 50, 61 | 35, 45 | 92, 110 | 839, 877 |
| PC, run 5 | 49, 53 | 612, 656 | 50, 58 | 36, 44 | 91, 115 | 845, 882 |
| GitHub, Windows | 57, 62 | 993, 1048 | 58, 63 | 47, 54 | 175, 228 | 1327, 1406 |
| GitHub, Linux | 14, 17 | 663, 684 | 15, 19 | 32, 39 | 80, 104 | 803, 830 |

The parts of the time are, in this order:

- **Compiler starts:** from the changed text to the first line of the compile program. Varia works out what changed here
- **Compiles:** until its process has ended and its answer was read
- **Execution starts:** until the first line of the program that runs the graph
- **Loads:** until all five compiled files are loaded
- **Runs:** until the program that started it all has read the first row with the new value. The row is in its file by then

The time to the first row in other ways, and the time until a mistake comes back:

| Where | Compile process stays open | New process, compiler not as machine code | A mistake, ten times |
| --- | --- | --- | --- |
| PC, run 1 | 270, 295 | 1358, 1401 | 585, 607 |
| PC, run 2 | 269, 301 | 1341, 1458 | 582, 604 |
| PC, run 3 | 274, 316 | 1354, 1659 | 588, 603 |
| PC, run 4 | 277, 309 | 1357, 1404 | 599, 622 |
| PC, run 5 | 300, 613 | 1364, 1429 | 588, 614 |
| GitHub, Windows | 426, 467 | 2330, 2474 | 949, 1284 |
| GitHub, Linux | 213, 282 | 1411, 1473 | 592, 609 |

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
- Several steps changed at once. The first build of the graph compiled five files side by side, and was not timed
- A Mac, which the task leaves out, and a slower Windows PC than this one. The workflow's machines give an idea
- Rows of a Data Flow in one compiled loop. Here each row step is a file of its own. The core knows each Data Flow as one step

## What would change in the design

Nothing. [Step 2](../../../docs/platform-extensions.md#written-compiled-and-deployed-in-varia) can keep its short-lived
process. The pages do not say yet that Varia ships its compiler as machine code. That is a matter for packaging.

## By hand: 20 changes in a row

All 100 changes in 5 runs took less than 2 seconds, and the slowest took 882 ms. Before the first change of a run, the graph
had been compiled and run once, and the program that stands for Varia was open. Each run had the machine lock. Other
programs and sessions still used 10 to 18 % of all cores shortly before and after. For run 1 that was not written down.

## By hand: after a pause

One change after a pause of at least ten minutes, 8 times. **The longest wait was 1583 ms, the middle one 1135 ms.** The
program that stands for Varia was started new as well, so this is a little harder than a pause with Varia open.

| Pause, minutes | Compiler starts | Compiles | Execution starts | Loads | Runs | First row | Cores busy before and after |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 91 | 637 | 50 | 34 | 94 | 906 | 29 % and 32 % |
| 22.6 | 132 | 1158 | 93 | 49 | 151 | 1583 | 60 % and 58 % |
| 22 | 91 | 873 | 56 | 36 | 110 | 1165 | 16 % and 22 % |
| 12.1 | 89 | 827 | 51 | 33 | 105 | 1106 | 17 % and 19 % |
| 10.3 | 86 | 821 | 53 | 39 | 110 | 1109 | 22 % and 33 % |
| 10 | 98 | 977 | 60 | 41 | 123 | 1300 | 67 % and 68 % |
| 11.2 | 81 | 619 | 50 | 40 | 89 | 879 | 20 % and 13 % |
| 11.3 | 92 | 865 | 57 | 39 | 109 | 1161 | 13 % and 14 % |

Other sessions worked during the pauses and also beside some of the changes, because not all of their work takes the
machine lock. Four of the first five pauses ended with 3 GB or less of free memory, so three more were taken later. It was
not calm then either. All eight count.

## By hand: after a restart (not done)

**Not done.** Only the owner can restart the PC. No number for this case exists yet, and the answer above does not rest on
it. From the folder of a checkout with this proof:

1. `node prototypes/varia-system/quick-change/start.mjs prepare`
2. Restart the PC with *Restart*. After *Shut down*, Windows may keep parts of itself from before.
3. Right after signing in, in the same folder: `node prototypes/varia-system/quick-change/start.mjs after-restart`

The last command makes five changes and writes their times to a file in `artifacts/quick-change/`, whose name it prints. The
first of the five is the one that counts. It refuses to run if the PC was not restarted, and a second time after the same
restart.
