# Build plan for stage 0 and stage 1a

Part of the [platform proposal](platform-proposal.md#build-order). This page turns the first two stages into 117 tasks: 23
for stage 0 and 94 for stage 1a. Each task is one PR into `prerelease/varia-system`, built and reviewed as in the [guide
for agents](agent-workflow.md). The full text of a task (what is in it, when it is done, which checks prove it) is on its
card on the board **Varia system**. An id says nothing about order. Later stages are planned when their gate is near.

Stage 0 tasks are GitHub issues. Stage 1a tasks are drafts on the board until the owner has passed the gate of stage 0,
because its answers can change them. Then the session that gets the pass brings the drafts up to date and turns them into
issues.

## The approach

- **Stage 0 answers questions.** Each proof has its own folder and its own written answer. S0-23 collects them, and only
  the owner passes the gate. If a part fails, the design changes. The gate does not.
- **Stage 0 needs only Claude's review.** The owner decided that a PR of stage 0 does not wait for Codex and Gemini. They
  join with stage 1a. Everything else that the guide asks before a merge stays, such as green CI and the owner's word on
  `.github/` and packages. S0-23 still ends only with the owner's pass.
- **A proof that fails is still finished work.** If a line about the result cannot be met, the task is done when its
  answer says change or drop, shows the case that fails, and names the sentence of the design. The failing case is listed
  in `proof.json` as expected to fail (S0-02). The workflow is then green, so the PR can be merged. It turns red if
  another case fails or if a listed one passes. Some results are measured by hand: a time on one PC, a run against a
  server of yours, your own verdict. The workflow prints those as not run here and does not count them. On one computer
  the same goes for the parts of another system. Their result stands in `ANSWER.md`. Nobody bends a test to get a keep.
- **A gate task is finished only by the owner's written pass.** The PRs of S0-23 and S1-88 stay drafts, and their cards
  stay in Blocked, until the owner has written on the PR that the gate is passed. The order is: first the draft is
  reviewed, S0-23 by Claude and S1-88 by all three models, each started with `Review PR <number>`. When nothing above
  low is open, the owner passes the gate and names the commit. Then the PR is marked ready and merged. If it changes
  after the pass in more than wording, the owner is asked again. So nothing after a gate becomes Ready before that.
- **1a starts with a thin slice.** S1-33 runs a graph with two SQL steps without a screen. S1-38 does it from the canvas.
  After that every task widens something that already runs.
- **Contracts come first and are small:** S1-06, S1-13, S1-07, S1-08, S1-09. S1-07 brings a stand-in engine, so that
  screens can be built before the real one is there.
- **Kill tests come with each feature.** S1-39 builds the kit. Every task that adds a commit point adds its own rows to
  the table of commit points, loads and failures. A PR runs a short set, and a task may add up to 15 seconds to it. The
  builder of a task runs all its cells once by hand, with the full set of `sql-matrix.yml`. S1-05 gives that workflow its
  choices for version, suite and set, and S1-39 has the exact command. S1-88 runs the whole table.
- **Permission is kept for each thing that acts.** A Data Flow is one piece, but it can write a table and a file, so it
  can commit twice. A source that calls a procedure, a query step and Run SQL act too, often on tables that nobody knows.
  So S1-08 and S1-09 keep asking, permission and result for each destination, source or step that acts. S1-48 owns the end
  of a Data Flow and the permission before a source reads, S1-51 adds the Stage to it, and S1-90 the new start when one
  destination had committed.
- **Tests and builds do not meet.** One data folder decides the store, the lock and the name of the channel (S1-09,
  S1-16). A build from a worktree has its own folder, and every test run a new one. So sessions side by side never share a
  coordinator or a store.
- **A Mac means GitHub's Mac.** The owner has none (P4). A PR of the app runs nothing on a Mac. Each task with a line
  about a Mac starts the full CI on its own branch with `gh workflow run ci.yml --ref <branch>` and links the Mac job in
  the PR (P28). Its suite must be marked as one for every system, otherwise the Mac job leaves it out and is still green.
  The PR quotes the log line that names the suite.
- **A tool brings its description.** The task that makes a step or container also writes its plain description: name,
  icon, ports, settings. So it is in the list on the canvas at once. The task for its panel makes the panel good.
- **Docs come with each task.** S1-87 only adds the guide for the whole.
- **Later changes of main** come in the same way as S0-01, by a PR of their own. S1-01 is planned. Add another when the
  branch falls behind again.

### Where stage 0 code lives

- `prototypes/varia-system/<proof>/`. CI treats `prototypes/` like documentation today: nothing there is built, checked
  for types or shipped. So a proof costs only the short documentation checks. .NET proofs have build settings of their own
  there and do not use the package list of the app.
- S0-09, S0-10, S0-12, S0-13, S0-14, S0-22 use the code of S0-08 by reference. They do not change it, except S0-09, which
  adds the small core in its own folder.
- Proofs that need three systems or a database run in one new workflow, only for a PR that changes that proof (P2). It has
  room for four phases, one after the other. It must start from the PR itself, because GitHub can start a workflow by hand
  only when its file is on main. Times that decide an answer are taken on a PC that you pick, never on a CI machine: those
  of S0-03, S0-04, S0-10, S0-12 and S0-14. In S0-19 you try the panels yourself. Any other time decides nothing and may
  come from any machine, CI included, if the answer names the machine. An answer describes it by processor, memory, disk
  and system, never by its name.
- **The answer** is `ANSWER.md` in the folder of the proof: the question, keep, change or drop, the numbers, the machine
  and versions, how to run it again, and what was not tried. S0-23 writes `prototypes/varia-system/README.md` with all of
  them.
- 1a does not use this code. A task may read it, but writes its own. The one exception is an idea for a test. The folder
  is deleted when the owner says so.

### Where 1a code lives

The names of projects and folders are my choice. The design fixes only that the public namespace is `Varia.Sdk` and that
none is called `Rune`.

| Place | What is in it |
| --- | --- |
| `backend/Varia.Sdk` | The public interfaces: steps, containers, row steps, connectors, batches, panel descriptions. It uses no other project |
| `backend/Varia.Engine.Files` | KDL reader, project and graph model, edits, check |
| `backend/Varia.Engine.Build` | Compiler and bundle |
| `backend/Varia.Engine.Core` | Coordinator, pieces, permission, retry, container loop, Data Flow, Stage, history store |
| `backend/Varia.Engine.Host` | The one program. Its first argument says which process it is |
| `backend/Varia.Extensions.Containers`, `.Rows`, `.Files`, `.SqlServer` | Our own extensions. They may use only `Varia.Sdk`, and a test fails if one does not |
| `backend/Varia.Engine.Tests` | All .NET tests of the engine, offline and live, with the kill kit. Suites are found by themselves, so that parallel tasks do not edit one list |
| `src/shared/engine/`, `src/main/engine/`, `src/renderer/src/engine/` | The app's side: messages, process start, screens |
| `examples/varia-system/` | The example project and the SQL that makes its databases. It never connects by itself |

The projects join `Varia.SqlManager.slnx`, so the existing package, license and audit scripts see them. The engine never
uses a `Varia.Ssis.*` project. New .NET code gets its own lane in `scripts/check.mjs`, as the SSIS host has.

### Which processes there are

| Process | Started by | Lives | Does |
| --- | --- | --- | --- |
| Design | The app | As long as the project is open | Reads and edits files, checks, answers the designer. Talks over standard input and output like today's backend |
| Tools | Design | While you design | Runs extension code for lists, checks and samples. If it hangs, it is ended |
| Compile | Design | Seconds | Runs the compiler once |
| Coordinator | The app, but not as its child | Until no execution is left | Decides, keeps the history in SQLite, gives permission. A private local channel, a pipe on Windows and a socket elsewhere, open only to your user |
| Worker | Coordinator | The same | Asks for pieces, sends the sign of life, starts run processes |
| Run | Worker | One execution | Runs the pieces |

The design fixes the coordinator, the worker, one process per execution, the short compile process and the separate
process for extension code while designing. The Design process and the local channel are my choice. S1-16 and S1-07 may
show a better one.

### Files that several tasks want at once

| File | Rule |
| --- | --- |
| Tables of messages in `src/shared/engine/` | S1-07 makes one file per area: files, edits, checks, lists, runs, history. runs and history have one file per topic: start and stop, live state, retry, settle, try, before a run, and list, log, kept rows, storage. A task changes only its area or topic |
| Commands | S1-04 makes one file per area beside the catalogue, as SSIS and Agent have. The generated page is made again after a merge conflict |
| The canvas | S1-19 owns the drawing. Editing, moving, notes, lanes and the run layer each have a folder or file of their own there |
| The designer tab | S1-19 owns its frame, with places for toolbar, text, panel and lower pane. Later tasks fill one place each |
| The write step | S1-68 owns it, with one file per mode. S1-74, S1-75 each add a file |
| Panel controls | One file per control. S1-65 brings the table picker, S1-91 the column mapper, S1-79 the sample view, S1-78 the section When it runs |
| App tests | S1-04 makes all four suites: shell, canvas, panels, runs, with their lines in `package.json` and `scripts/smoke-shards.mjs`. Later tasks only add a file to the folder of a suite. S1-05 adds a fourth job and plans the seconds of each suite: shell 100, canvas 120, panels 150, runs 120. After that about 60 seconds are left, for all four suites together. A task changes such a number only if its own PR makes the suite pass it. The task that takes a suite past 240 seconds cuts it in two in the same PR, which keeps the jobs even but makes no room. When the four jobs are full, the first PR that does not fit adds a fifth job per system. P28 asks you to agree to that now |
| Live suites of the engine | Each states its CI seconds in its own file. A test adds them up, and the limit is 480 (S1-05). A task that does not fit moves cells to the full set, without a change under `.github/`. The full set is started by hand through `sql-matrix.yml` |
| The loop that runs pieces: `backend/Varia.Engine.Core/Executions/`, `Coordinator/` and `Worker/` in `Varia.Engine.Host` | S1-33 owns it and leaves one named place with a file each: stop points for S1-39, what starts next for S1-41, kinds of piece for S1-42, before a step starts for S1-93, live state for S1-38. These five start together and change only their own file. Later S1-67 changes the file of S1-41, `NextWork.cs`, for cleanup steps |
| The end of a Data Flow, and the moment before a source reads | S1-42 leaves a place for each and S1-48 fills both. S1-51 adds the Stage there, and S1-61 its limit |
| `CHANGELOG.md` | S1-04 writes one line for Rune Engine behind its setting. S1-87 brings it up to date. Every other PR leaves the file alone and says that this is why |
| Tables of the store | S1-09 makes the way to change them: one named file per task, found by itself and applied once. No shared version number |
| `docs/rune-designer.md`, `docs/rune-engine.md` | S1-04 and S1-02 make them, with one heading per area. A task writes only under its heading |
| Rules for a retry in `backend/Varia.Engine.Core/Retry/` | One file per rule. S1-58 owns the folder, and S1-77, S1-83, S1-89, S1-90 add files |
| `Directory.Packages.props`, `scripts/check.mjs`, `scripts/vitest-scope.mjs`, `scripts/ci-scope.mjs`, and the tests that read all smoke scripts | Only S1-02. A vitest file that starts the engine gets a name that ends in `-engine.test.ts`, and nothing else has to change |

## Order

A task starts when everything it depends on is merged. It does not wait for the rest of its wave.

**A card also waits for your answers.** If a task has a line under Owner that starts with "Waits for P..", its card stays
in Blocked until your answer to that point is on the card, even when all its dependencies are merged. One answer to a
point is enough for all its cards, and a suggestion is never an answer. Other lines under Owner do not hold up the start:
you agree to them on the PR, or they are work for your hands during the task.

**A card goes to Ready when its last point is answered and all its dependencies are Done, whichever comes last.** Two
sessions look after that:

- The session that gets your answer to a point writes it into the table of [points](#points-for-the-owner) through a PR,
  and copies it to every card in the table below for that point. It moves the cards that now have everything.
- Whoever merges a task looks at the cards that waited for it. If every answer they need is there, the card moves to
  Ready. Otherwise it stays in Blocked.

| Point | Cards that wait for it |
| --- | --- |
| P11 | S1-17, S1-38 |
| P12 | S1-03, S1-11, S1-82 |
| P14 | S1-04, S1-47 |
| P15 | S1-45 |
| P16 | S1-12, S1-45, S1-51 |
| P17 | S1-06 |
| P18 | S1-58 |
| P19 | S1-68 |
| P20 | S1-75 |
| P21 | S1-52, S1-69, S1-79 |
| P22 | S1-34, S1-50 |
| P23 | S1-22, S1-32, S1-36, S1-46, S1-59, S1-60, S1-61, S1-65, S1-66, S1-68 |
| P24 | S1-05, S1-77, S1-88 |
| P25 | S1-04, S1-55 |
| P26 | S1-45, S1-80 |
| P27 | S1-30, S1-31, S1-36, S1-43, S1-53 |
| P28 | S1-05 |
| P29 | S1-24 |
| P30 | S1-32 |
| P31 | S1-47 |
| P32 | S1-69 |
| P33 | S1-74 |
| P35 | S1-27 |
| P36 | S1-37 |
| P37 | S1-48 |
| P39 | S1-87 |
| P41 | S1-64 |
| P42 | S1-10 |
| P43 | S1-38, S1-63 |
| P44 | S1-41, S1-59 |
| P45 | S1-48 |

S0-02 also waits until you have merged the design (PR 1070), and S1-01 until you have passed the gate. With (a) or (b) of
P45, S1-48 also waits until the PR that changes the gate is merged. P13 and P34 are agreed on the PR of S1-03. P1 to P10,
P38 and P40 are answered, so they hold up no card.

### Stage 0

| Wave | Tasks | Ids |
| --- | --- | --- |
| 1 | 1 | S0-01 |
| 2 | 1 | S0-02 |
| 3 | 8 | S0-03, S0-05, S0-08, S0-11, S0-15, S0-18, S0-20, S0-21 |
| 4 | 8 | S0-04, S0-06, S0-09, S0-12, S0-13, S0-16, S0-19, S0-22 |
| 5 | 4 | S0-07, S0-10, S0-14, S0-17 |
| 6 | 1 | S0-23 |

Start with S0-15, S0-08 in wave 3. Most of the design rests on them, and S0-10, which failed before, needs S0-08.

### Stage 1a

| Wave | Tasks | Ids |
| --- | --- | --- |
| 1 | 1 | S1-01 |
| 2 | 3 | S1-02, S1-03, S1-04 |
| 3 | 7 | S1-05, S1-06, S1-07, S1-08, S1-09, S1-10, S1-11 |
| 4 | 8 | S1-12, S1-13, S1-14, S1-15, S1-16, S1-17, S1-19, S1-20 |
| 5 | 4 | S1-18, S1-21, S1-22, S1-23 |
| 6 | 3 | S1-24, S1-25, S1-26 |
| 7 | 8 | S1-27, S1-28, S1-29, S1-30, S1-31, S1-32, S1-33, S1-34 |
| 8 | 10 | S1-35, S1-36, S1-37, S1-38, S1-39, S1-41, S1-42, S1-43, S1-44, S1-93 |
| 9 | 8 | S1-40, S1-45, S1-46, S1-48, S1-50, S1-52, S1-53, S1-54 |
| 10 | 7 | S1-49, S1-51, S1-55, S1-56, S1-57, S1-61, S1-62 |
| 11 | 10 | S1-47, S1-58, S1-59, S1-60, S1-63, S1-65, S1-68, S1-69, S1-70, S1-73 |
| 12 | 13 | S1-64, S1-66, S1-67, S1-71, S1-74, S1-75, S1-76, S1-78, S1-79, S1-80, S1-83, S1-91, S1-94 |
| 13 | 7 | S1-72, S1-77, S1-82, S1-84, S1-89, S1-90, S1-92 |
| 14 | 3 | S1-81, S1-85, S1-86 |
| 15 | 1 | S1-87 |
| 16 | 1 | S1-88 |

The first slice without a screen is wave 7, and from the canvas wave 8. S1-33 needs these 19 tasks, so take them first, in
this order: S1-01, then S1-02, S1-03, S1-04, then S1-10, S1-11, S1-06, S1-07, S1-08, S1-09, S1-05, then S1-13, S1-14,
S1-15, S1-16, S1-17, then S1-18, S1-23, then S1-26. The longest line in it ends with S1-14, S1-23, S1-26, and S1-14 needs
both S1-10 and S1-11. So S1-03, S1-10, S1-11 and S1-14 must not wait. S1-38 also needs S1-19, S1-21, S1-22, S1-24, S1-27,
S1-28, S1-31. S1-05 waits for you, because it changes `.github/`, and all screens and live tests wait for it. So P23, P24,
P28 and P44 are best answered together with the gate.

## Tasks of stage 0

| Id | Task | Scope | Depends on |
| --- | --- | --- | --- |
| S0-01 | Bring main into the Varia system branch | Merge main, which is 55 commits ahead and has the newest CI, into prerelease/varia-system through a PR. Nothing else in it. | None |
| S0-02 | Make a place for the proofs | Folder prototypes/varia-system/ with its own build settings, one folder per proof, named containers with their settings and variables, a template for the written answer, a small runner, and a workflow that runs a changed proof on the systems it names, in up to four phases, also with Electron. A proof can name the cases that are expected to fail, and those that are done by hand. Starts when the owner has merged the design (PR 1070). | S0-01 |
| S0-03 | Draw a graph of 500 steps on one canvas | Made-up graph of 500 steps with deeply nested containers and Data Flows, shown in place and full size. Pan and zoom, with frame times written down. Panning must drop no frame, as the design says. | S0-02 |
| S0-04 | Edit nested containers by mouse and by keyboard | Drag steps and wires in and out of nested containers, containers that resize, walk along wires, move with Alt and arrows, connect, undo. Writes the canvas answer. | S0-03 |
| S0-05 | Edit a graph file without touching other lines | KDL 2 reader in .NET that keeps every byte, and an editor that changes text in place. One line-by-line comparison for each kind of edit on a 60-step graph, plus undo. | S0-02 |
| S0-06 | Merge two versions of a graph file | A three-way merge that knows steps, run on nine cases that stand in for those the design counts but does not list (P40), and on three for notes, compared with plain Git. | S0-05 |
| S0-07 | Draw a Function and turn it into C# | One Function with a loop and a branch drawn on the canvas proof, with execution and data wires, turned into readable C# that compiles and runs. | S0-04 |
| S0-08 | Compile and load an extension on three systems | A short-lived compile process, a loader that keeps extensions apart, one extension that builds on another, on Windows, Linux and a Mac. | S0-02 |
| S0-09 | Build For each as an extension | A small core that saves state and asks one event at a time. One For each with a part for graphs and a part for Functions. Killed at every point and compared with a clean run. | S0-08 |
| S0-10 | Run cleanup after Stop | Finally in a graph and in a Function, after Stop, cancel and a time limit, during work, during cleanup, and with a library that never returns. This failed in an early trial. Also measures by hand how long a loop, a file and a query on SQL Server need to end. | S0-09 |
| S0-11 | Carry extra columns through one compiled step | A column batch and one compiled Derive. Two tables with different extra columns, with wide decimals, datetime2(7), long text, binary and nulls. | S0-02 |
| S0-12 | Measure the SQL Server writer built in and as an extension | The same SqlBulkCopy writer over column batches, compiled both ways, timed on one real SQL Server, with bcp beside it for reference. | S0-08, S0-11 |
| S0-13 | Share one connection between a Script and the connector | Script and SQL Server connector loaded separately. Bulk copy and a command in one open transaction, then a rollback that removes both. On Windows and Linux. | S0-08 |
| S0-14 | Run a changed expression within 2 seconds | Time from the edit of one expression to the first result, with the compiler process started fresh, rebuilding only what changed. | S0-09, S0-11 |
| S0-15 | Ask before committing on SQL Server | A small coordinator with a durable store, a worker that can be stalled, killed and cut off, and a checker that counts rows. Tests each sentence of the recovery page that concerns SQL Server. | S0-02 |
| S0-16 | Ask before committing on PostgreSQL | The same tests against PostgreSQL, with pg_xact_status, and what tells a copy from its source. | S0-15 |
| S0-17 | Ask before committing during a failover | A copy of each database, a failover while a commit is on its way, and the restore marker of SQL Server read before and after it. Writes the answer for all three. | S0-16 |
| S0-18 | Draw the SQL Server write panel from a description | The description format read from an extension without running it, the controls it needs, lists from a live database, the keyboard, screen reader names, and opening without the extension. | S0-02 |
| S0-19 | Compare the described panels with SSIS Studio | Add the For each and text file panels. Do three set tasks in the new write panel and in the one of SSIS Studio, with times and steps counted. | S0-18 |
| S0-20 | Save a password from a Mac | Varia's own copy of OpenSSL 3.5 on a Mac encrypts a password with ML-KEM-1024 and AES-256-GCM and checks an ML-DSA-87 signature. The other side is .NET on Windows or Linux. Three phases: make keys, encrypt, open. | S0-02 |
| S0-21 | Step through a Function node by node | Hand-written C# with a stop point at each node, a small client that pauses, shows values and goes on, and the cost of the stop points. | S0-02 |
| S0-22 | Stop on a line of C# that Varia compiled | A real debugger stops in separately loaded code and shows the call stack and local variables. DNCDbg, and attaching an editor you already have. | S0-08 |
| S0-23 | Collect the answers of stage 0 for the owner | One page with keep, change or drop, the numbers and the machine for each part, the design sentences that would change, and the 1a tasks that would change. Reviewed as a draft first. Finished only when the owner has written that the gate is passed. | S0-04, S0-05, S0-06, S0-07, S0-10, S0-12, S0-13, S0-14, S0-17, S0-19, S0-20, S0-21, S0-22 |

## Tasks of stage 1a

All of these wait for the owner to pass the gate after S0-23.

| Id | Task | Scope | Depends on |
| --- | --- | --- | --- |
| S1-01 | Bring main into the branch again | Same as S0-01, after the gate. Take over changes of main before the new code starts. | S0-23 |
| S1-02 | Add the engine projects and their checks | The .NET projects under Where 1a code lives, with nothing in them yet, one test program that finds its suites by itself, its lane in npm run check, and a group for vitest files that start the engine. No new package. | S1-01 |
| S1-03 | Write down every word of a 1a graph file | One page with every statement and setting that 1a reads and writes, the stricter rules on top of KDL, and the names of the files beside a graph. No code. | S1-01 |
| S1-04 | Add Rune Engine to the window | The third product in the shell, behind a setting that is off, with a project tree and tabs, one file of commands per area, and the four app test suites. Server parts are not shown. | S1-01 |
| S1-05 | Run the engine's live checks in CI | Engine live suites on SQL Server 2022 for each PR, on all container versions by hand with a choice of version, suite and set, and a fourth app test job per system. Limits in seconds for both, a higher limit for the number of jobs, and what happens when they are full. | S1-02, S1-04 |
| S1-06 | Define the interfaces for extensions | Contract only: step, container (saved state, event, answer), row step with batches and the columns it uses, connector with ready, commit and find out, file store. A check that our extensions use only the public part. | S1-02 |
| S1-07 | Define what the app and the engine say to each other | Contract only: graph model, edits, errors, lists, start, stop, retry, settle, live state, one file per area, in C# and TypeScript. A stand-in engine for app tests. | S1-02 |
| S1-08 | Define what the coordinator and a worker say to each other | Contract only: ask for a piece, lease, sign of life, permission and result for each destination, source or step that acts, Stop, and repeating any of them after a lost answer. | S1-02 |
| S1-09 | Keep executions in SQLite | The store interface and tables for executions, attempts, states, and permissions and results for each destination, source or step that acts, with a file for large results, one folder that everything follows from, and a way for parallel tasks to add tables. Tests written so that PostgreSQL can pass them later. | S1-02 |
| S1-10 | Read KDL files without losing a byte | Varia's own KDL 2 reader with exact positions, comments and clear errors. | S1-02 |
| S1-11 | Write the example project and its databases | load-orders for 1a, and the graphs that the gate needs: order history, a month loop, a full reload, a plain insert and a procedure. SQL to make and fill the test databases. | S1-03 |
| S1-12 | Keep passwords and keys in the system's key store | Read and write the key store of Windows, Mac and Linux from the engine, encrypt local files and large results with a key from it, and a key file for computers without a key store if the owner wants it. | S1-09 |
| S1-13 | Define how an extension describes its panel | Contract only: the attributes, the saved description and how it is read without running the extension, in C# and TypeScript, with samples that both sides test. | S1-06 |
| S1-14 | Read a project and its graphs | Graphs, steps, containers, wires, ids, notes, rune.project, layout, saved columns, and values for this computer kept outside Git. Paths that leave the repository are errors. | S1-10, S1-11 |
| S1-15 | Load extensions apart from each other | Loader for runs, and a process of its own for lists, checks and samples while you design, with limits. | S1-06 |
| S1-16 | Start a coordinator and a worker that outlive the app | A private local channel, one coordinator for each user and data folder, a separate sign of life, going on after the app or the computer restarts, ending when nothing runs. | S1-07, S1-08, S1-09 |
| S1-17 | Hand out work in pieces | Queue, leases, results counted once and saved with what may start next, a lost worker, and a piece that dies three times. | S1-08, S1-09 |
| S1-18 | Connect to SQL Server and run queries | The connector: open, test connection, query step, simple Run SQL, typed results. Driver repeats are off, and a used connection is really closed. | S1-05, S1-13 |
| S1-19 | Show a graph on the canvas | Steps, containers, Data Flows in place and full size, wires, zoom, layout file. Read only, on the stand-in engine at first. | S1-05, S1-07 |
| S1-20 | Move rows in typed batches with extra columns | Column batches, extra columns, the wide decimal type, strict and lax rules for new, missing and changed columns. | S1-06 |
| S1-21 | Change a graph file in place | Set, add, delete, rename and connect, each touching only its own lines, and undo that gives back the same bytes. | S1-07, S1-14 |
| S1-22 | Check a graph without running it | The check and its messages: unknown names, broken paths, copied ids, wrong order, unreachable steps, wrong wires, unconnected outputs, wrong container endings. | S1-07, S1-14 |
| S1-23 | Build a bundle from a project | A fixed list of parts with SHA-384 hashes, the engine version, and a version for each graph that ignores notes and layout. | S1-14 |
| S1-24 | Connect the designer to the engine | The app starts the design process, with method table, strict checks, restarts and clear errors. The tree and the graph model come from it. | S1-05, S1-21 |
| S1-25 | Move, wrap and copy steps in the file | Move in and out of containers, wrap, unwrap, copy and paste. Ids, notes and container endings stay right. | S1-21 |
| S1-26 | Run a piece in its own process | The worker's process for one execution: takes a piece, loads the bundle and extensions, runs it, reports. | S1-15, S1-16, S1-23 |
| S1-27 | Show the graph as text beside the canvas | Canvas, Both or Text, colours, errors in the text, and what the canvas does while the text cannot be read. | S1-19, S1-24 |
| S1-28 | Add, connect and delete steps on the canvas | Add by typing, from the list or on a wire, connect by mouse and keyboard, refuse wrong wires with a reason, Data Flow made for you, undo and redo. | S1-13, S1-19, S1-24 |
| S1-29 | Draw a step's panel from its description | The panel with all plain controls, filters, settings that sit on the Data Flow, and opening without the extension. | S1-13, S1-19, S1-24 |
| S1-30 | Make or open a project | Start page, new project with its files and connections, a Git repository if there is none, and new files. | S1-22, S1-24 |
| S1-31 | Open a project you do not trust safely | Look and edit, but run none of its code until you allow it, and ask again when its code changed. | S1-15, S1-24 |
| S1-32 | Find commands, files and steps | The search box and its keys in Rune Engine, and Alt+1 to Alt+4. | S1-19, S1-24 |
| S1-33 | Run the first graph end to end | No screen yet: a graph with two SQL steps is built, handed out, run in the worker process and kept in the history. Kill the process and it goes on. Leaves one named place for each of the five tasks that come next. | S1-17, S1-18, S1-26 |
| S1-34 | Compile the C# in settings and conditions | The short-lived compiler, typed variables and results, wide decimals, and errors with their place. | S1-20, S1-26 |
| S1-35 | Move steps between containers on the canvas | Drag in and out, wrap, unwrap, fold, copy and paste, and an offered fix when a change would break something. | S1-22, S1-25, S1-28 |
| S1-36 | Commit from Rune Engine | Changed files, a text comparison and commit, through the installed Git, called from .NET without running a project's hooks when it is not trusted. | S1-30, S1-31 |
| S1-37 | Handle files that change on disk | Reload when nothing was edited, otherwise a choice. Also for deleted files. | S1-27, S1-28 |
| S1-38 | Run a graph from the canvas | Run and Stop buttons, parameter values, live state, counts and errors on the canvas, the local worker in the status bar. Runs only in a project that is trusted. This is the first slice from drawing to result. | S1-22, S1-27, S1-28, S1-31, S1-33 |
| S1-39 | Build the kit that kills, stalls and loses replies | Kills a run at every point where a step talks to something and between them, loses replies, stalls workers, and compares source and target with a clean run. Has a result of its own for a run that is right to fail. Prints the table of commit points, loads and failures. | S1-33 |
| S1-40 | Keep the steps, times and messages of a run | Steps, tries, times, counts and outcomes, messages with a level, the exact SQL sent, and known passwords replaced by stars. | S1-93 |
| S1-41 | Follow order wires, with Sequence and variables | The core loop for containers. Success, failure and either-way wires, steps side by side, Keep going, variables, results, and Sequence as the first container extension. | S1-22, S1-33, S1-34 |
| S1-42 | Run a Data Flow as one piece | Steps joined by row wires with bounded memory, columns read once at the start and saved, one result for the whole, and which plan ran. Every row step has an error port, and fails if a bad row comes and nothing is connected. S1-48 adds the commits at its end and the permission before a source reads. | S1-20, S1-33 |
| S1-43 | Give help while typing C# | Completion, errors and descriptions for expressions, with the graph's variables and columns, in a process of its own. | S1-24, S1-34 |
| S1-44 | List problems in a graph and a project | One list for structure and C# errors, with the same words everywhere, that leads to the setting. | S1-22, S1-29, S1-34 |
| S1-45 | Set up connections on this computer | Connections and parameters of the project, their value here, sign-in, passwords, and Test connection from the worker. A run uses what is set here. | S1-12, S1-29, S1-38 |
| S1-46 | Show notes on steps, wires and graphs | Bubbles for the comments that the file already keeps, edited over the canvas, moving with their step. | S1-23, S1-29, S1-35 |
| S1-47 | Install the engine apart from the app | A folder per version that no app update touches while something runs from it, on Windows, Linux and Mac. | S1-38, S1-51, S1-52 |
| S1-48 | Ask before every commit | Permission saved before it is answered, for each thing that acts, the states of an attempt, the end of a Data Flow with several destinations, a source that acts, waits and rollbacks while the coordinator is away, and looking for the old transaction. | S1-39, S1-41, S1-42 |
| S1-49 | Read rows from SQL Server | Read step with bound values and exact SQL types, upper limit from the source. For it and for the query step: the mark only reads, permission without it, describing columns without running, saved columns, refresh, and Run once to read columns. | S1-48, S1-93 |
| S1-50 | Add Derive and Split | Both as row step extensions with C#, joined into one loop, extra columns kept, first match or every match. | S1-42, S1-93 |
| S1-51 | Save rows in a Stage | Encrypted files that are complete or not there, readers in a later Data Flow, its place at the end of a Data Flow, and the check that asks for a Stage. Kill tests. | S1-12, S1-48 |
| S1-52 | Read delimited text files | Varia's own reader: separators, quotes, encodings, decimal marks, dates, footer lines, null and empty text, and wrong rows with file and line. | S1-42 |
| S1-53 | Choose fixed, variable or C# for a setting | The choice on each row, the C# field and its large editor, the value now, and the list of such settings on the step. | S1-38, S1-43, S1-44 |
| S1-54 | Edit parameters, variables and results of a graph | The graph's own panel, with types, defaults, allowed values, rename, delete, and Keep going. | S1-29, S1-41 |
| S1-55 | Show past runs on this computer | A list of runs with state and times, an old run on the graph version that ran, with its values, SQL and messages, and the level of messages for one start. | S1-38, S1-40 |
| S1-56 | Test every order of lost messages and deaths | A model of the permission rules that tries every order in small setups, against the real decision code, as a lasting test. | S1-48 |
| S1-57 | Settle a result that is unknown | The three answers: ask a person, run again, my own check as a query or step. Settling with a note, a late report of the old worker, what an answer means for a source, and the four promise labels. | S1-48 |
| S1-58 | Retry a failed execution | A new execution with a parent, picking up or from the top, what is kept, whether the same table was loaded since, what will be sent again, write id and attempt id, one retry each, and tries that a step makes by itself. A Data Flow of which one destination had committed waits for S1-90. | S1-57 |
| S1-59 | Stop a run and end a process that hangs | Stop, cancel and time limits reach running work. Code that does not end is ended with its process, and pieces with permission first get up to a minute. Also the three answers to an unknown result for a query step or a source that calls a procedure. | S1-49, S1-57 |
| S1-60 | Add For each | Any typed list, saved at the start, with keys, the typed item in C# and in the help, several at once on one worker, Keep going with a limit, the returned list of items, and a Stage read inside or after a loop. | S1-43, S1-51, S1-93 |
| S1-61 | Send bad rows where the graph says | The added columns for step, column, reason and value, counts, a limit in C#, and an error port that can lead to any row step or destination. Writing bad rows to a real table or file is shown in S1-90. | S1-48, S1-50 |
| S1-62 | Suggest types for a text file | Reads the whole file up to 1 GB, gives a reason for each type, and shows raw lines beside typed rows. | S1-31, S1-52 |
| S1-63 | Try the first 200 rows | Runs up to any step on 200 rows, stops before anything that writes or acts, reads values from steps that only read, and begins behind a Stage. The rows for a write step come in S1-72. | S1-49, S1-50, S1-51, S1-52 |
| S1-64 | Clean up old runs and files | Ages and size limits for history, logs, Stages, kept rows and left-over files, at most once a day when Varia starts, with a page in Options that also has how many pieces run at once. | S1-38, S1-40, S1-51, S1-58 |
| S1-65 | Add the panel for reading from SQL Server | Table picker that searches the server, columns with refresh, typed by hand or marked as optional, and the exact SQL. | S1-45, S1-49, S1-53 |
| S1-66 | Look at the first rows of a wire after a run | The first 200 rows of each step, encrypted, kept 7 days, opened from the wire. | S1-38, S1-49, S1-60 |
| S1-67 | Add Catch and Finally | Both lanes on every container and the graph, what Catch can read, cleanup after failure or Stop with its own time, and what waits while a result is unknown, loop items included. | S1-59, S1-60 |
| S1-68 | Add rows to a SQL Server table | Bulk writer that acts like INSERT: constraints, triggers, nulls, identity choice, rounding, characters that do not fit. Column matching. A copy of awkward values that must come out the same. Kill tests for a plain insert. | S1-57, S1-93 |
| S1-69 | Write delimited text files | Temporary name then rename, or straight into the file, with permission first. If the file exists, characters that do not fit, and size and hash after a lost reply. Kill tests. | S1-52, S1-57, S1-93 |
| S1-70 | Run your own SQL and procedures safely | GO, stop at the first error, with or without a transaction, SQL that ends the transaction, return codes and outputs. Kill tests for a procedure that commits by itself. | S1-57, S1-93 |
| S1-71 | Add the panels for Derive, Split, Stage and Data Flow | Also the error port and the limit for bad rows. | S1-51, S1-53, S1-58, S1-61 |
| S1-72 | Show the first 200 rows below the canvas | Try with 200 rows on every step of a Data Flow, write steps included, values you type, and where it stopped and why. | S1-53, S1-63, S1-69, S1-74, S1-75 |
| S1-73 | Let a person settle an unknown result | What was sent and what is known, whether the old transaction may still run, the answer with a note, a typed result, and a late report. | S1-55, S1-57 |
| S1-74 | Replace a whole table | Empty and load in one transaction, TRUNCATE or your choice of DELETE, warnings for triggers, foreign keys and temporal tables. Kill tests for a full reload. | S1-68 |
| S1-75 | Merge rows by key | Update or insert by key, keys turned into the target's type, repeated and empty keys, no table that nobody asked for. Kill tests for a merge. | S1-68 |
| S1-76 | Make a Sequence one transaction | One connection for all steps and a Data Flow, one setting for tries and unknown results, what may not be inside. Kill tests for a replaced window. | S1-49, S1-60, S1-68, S1-70 |
| S1-77 | Notice that a target was restored | Read the restore marker inside the load, follow names to other databases, compare before a retry, and ask on any doubt. For every load that a retry would skip: a step, an item of a loop, a one transaction Sequence, Run SQL and a procedure. A text file always asks. Tests with real restores. | S1-69, S1-76, S1-83 |
| S1-78 | Add the panels for Query and Run SQL | SQL in the app's editor or in a file, transaction and marks, results, promise label, and what to do if the result is unknown. Also the section for time limit, tries, waits and the wait for permission that every step uses. | S1-58, S1-59, S1-65, S1-70 |
| S1-79 | Add the panels for text files | Reading with guessed types and raw lines beside rows, and writing with name, existing file and format. | S1-45, S1-53, S1-62, S1-63, S1-69 |
| S1-80 | Say what a run will change before it starts | Where each step goes and as whom, what asking for permission costs, one question that names servers and tables, names known only later, and the red PROD tag. | S1-45, S1-68, S1-69, S1-70 |
| S1-81 | Show Stop, cleanup and caught errors on the canvas | Cleanup lanes that still run, loop turns, not chosen, blocked, partly committed, one error caught. | S1-38, S1-67, S1-90 |
| S1-82 | Save how far a load got | A value saved in the load's transaction, the mark on the step, warnings about unsafe saving. Kill tests with an old commit that arrives late. | S1-58, S1-76 |
| S1-83 | Pick up inside loops and Sequences after a retry | Finished items and steps are kept, containers that run again from their start, and variables that go back. | S1-58, S1-60 |
| S1-84 | Add the panel for writing to SQL Server | Add, Merge and Replace, identity choice, warnings, promise label, and the exact SQL, around the column mapper of S1-91. | S1-40, S1-74, S1-75, S1-91 |
| S1-85 | Add the panels for Sequence, For each, Catch and Finally | The panels, one transaction, keys, time limits, cleanup time, Keep going, what a cleanup step undoes, saving how far a load got, and the warnings. | S1-71, S1-78, S1-82, S1-84, S1-89, S1-92 |
| S1-86 | Show what a retry keeps and repeats | Pick up or from the top, what is kept, what may happen twice, a table that was loaded again since, and the question after a restore or for a text file. The real restore tests for a partly committed Data Flow and for a container that is skipped whole. | S1-55, S1-77, S1-80, S1-89, S1-90 |
| S1-87 | Write the guide for Rune Engine | A Getting Started page and the area's docs, checked against the finished screens. | S1-36, S1-72, S1-73, S1-79, S1-81, S1-85, S1-86 |
| S1-88 | Run the whole gate of 1a | Draw load-orders by hand in the app, then the full table of commit points, loads and failures, on every SQL Server version and system that counts. Reviewed as a draft first. Finished only when the owner has written that the gate is passed. | S1-32, S1-37, S1-46, S1-47, S1-56, S1-64, S1-66, S1-87, S1-94 |
| S1-89 | Pick up after a caught error or a cleanup | What a finished Catch, a failed Finally and a failure wire mean for a retry, what a cleanup step undoes, a whole Sequence with one transaction, and the suggestion to run again from the start. | S1-67, S1-76, S1-83 |
| S1-90 | Start a partly committed Data Flow again | Skip each destination that has committed, for a retry, for a try of its own and after a death in the same execution. load-orders end to end, with a limit for bad rows. Kill tests between two commits. | S1-49, S1-51, S1-58, S1-61, S1-69, S1-70, S1-75 |
| S1-91 | Add the column mapper | By name, by hand, search, warnings, extra columns and required columns, as a control for every extension. | S1-65, S1-68 |
| S1-92 | Draw Catch and Finally on the canvas | Add, fill and delete both lanes on containers, Data Flows and the graph, by mouse and by keyboard, with undo and the edits in the file. | S1-35, S1-54, S1-67, S1-76 |
| S1-93 | Save worked-out settings and rebuild only what changed | Settings are worked out once before the step and saved, a killed step uses them again, and a small change runs within 2 seconds. | S1-33, S1-34 |
| S1-94 | Read only the columns that a graph uses | For a source that names a table, only the columns that a later step uses or passes on are read. A Stage and a query of your own keep all. A write step that is set to stop or warn on an extra column still does. | S1-49, S1-51, S1-61, S1-68, S1-69 |

## Coverage of the gates

### Gate of stage 0

| Point | Tasks |
| --- | --- |
| Panel | S0-18, S0-19 |
| Permission to commit | S0-15, S0-16, S0-17 |
| Stop | S0-10 |
| Shared connection | S0-13 |
| Canvas | S0-03, S0-04 |
| Files | S0-05 |
| Quick changes | S0-14 |
| Extra columns | S0-11 |
| Extensions | S0-08 |
| Speed | S0-12 |

### Gate of stage 1a

Every line also needs S1-39, and S1-88 runs them all.

| Point | Tasks |
| --- | --- |
| A merge equals one clean run | S1-75 |
| A replaced window equals one clean run | S1-76 |
| A full reload equals one clean run | S1-74 |
| After a kill, a lost reply or a stalled old worker, at every commit point | S1-48, S1-56. The kill tests are in S1-49, S1-51, S1-60, S1-67, S1-68, S1-69, S1-70, S1-74, S1-75, S1-76, S1-82, S1-83, S1-89, S1-90 |
| A plain insert is right or says Unknown | S1-68, S1-57 |
| A procedure that commits by itself is right or says Unknown | S1-70 in Run SQL, S1-49 when a query step or a source calls it, S1-57, and S1-59 for the three answers there. A source whose rows were lost after it had committed ends as failed, if you agree in P45 |
| Unknown only when it is allowed | S1-48, S1-57, S1-56, S1-73 |
| A saved value agrees with the rows, also with a late old commit | S1-82 |
| Only what a step changed is different | S1-39, S1-68, S1-74, S1-75, S1-76, S1-94 |
| A restored target asks a person | S1-77 for a step, a finished loop item, a one transaction Sequence, Run SQL and a procedure. S1-86 for one committed destination of a Data Flow, for a load inside a container that S1-89 skips whole, and the question on screen. A text file always asks: S1-77 for a finished step, S1-86 for load-orders |
| On every version of SQL Server that Varia supports | S1-05, S1-77, S1-88, with 2016 run by the owner |

## New packages and the owner's hands

| Package | For | In the app |
| --- | --- | --- |
| Npgsql, and a PostgreSQL image | S0-16, S0-17 | No, proof only. PostgreSQL arrives in 3a and 3c |
| OpenSSL 3.5 | S0-20 | No, proof only |
| DNCDbg | S0-22 | No, proof only |
| An older version of Microsoft.Data.SqlClient | S0-13 | No, proof only. You agree to it on the PR |
| None planned | All of 1a | SqlClient, SQLite and the C# compiler are already in the repository |
| None, but test files of the KDL 2 project | S1-10 | Only if you allow the copy (P42) |
| Possibly one for the key store | S1-12 | Only if calling the system directly does not work. Then the task stops and asks |

**Changes under `.github/`,** each agreed by the owner on its PR: S0-01 and S1-01 (what main brings), S0-02 (proof
workflow), S1-05 (live checks, test jobs, documentation job, the choices of `sql-matrix.yml`), S1-47 (packaging), and
later one PR that adds a fifth app test job, if you agree to that in P28.

**The owner's hands:**

| Task | What |
| --- | --- |
| S0-03, S0-04, S1-19 | Your PC with its screen, for the frame times. All three on the same one |
| S0-12, S1-68 | A quiet PC with SQL Server, and a scratch database on it. Both on the same one |
| S0-10 | A PC with SQL Server, for the times after Stop. The one of S0-12 is a good choice |
| S0-13 | A SQL Server that a Windows PC can reach. The run on Windows is done by hand |
| S0-14, S1-93 | The PC of P8, for the 2 seconds. S0-14 also needs one restart |
| S0-19 | Try the panels and give a verdict, on a PC that reaches a SQL Server with a scratch database |
| S0-22 | Attach your own editor once |
| S1-77, S1-88 | SQL Server 2016 |
| S1-84 | Look at the panel for writing |
| S0-23, S1-88 | The gates |

For a line about a PC, start the session on that PC and let no other heavy run go beside it. A session in the cloud or on
another machine cannot finish those tasks.

## Points for the owner

A point with **Answered** in the last column is settled. "With the gate" means together with S0-23. The others can wait
until the task named there.

| Point | Question | Choices | I suggest | When |
| --- | --- | --- | --- | --- |
| P1 | How to start | (a) Merge S0-01 first, then the design (draft PR 1070) into the same branch, then S0-02. (b) The design first. | (a). The guide and the design are not on the branch yet, and every task starts by reading them. S0-01 is the only task that can do without. | **Answered:** (a) |
| P2 | A workflow that runs proofs on Windows, Linux and a Mac | (a) Add one small workflow that runs only for PRs that change a proof. (b) No workflow, and you run each proof by hand on three systems. | (a). PRs do not run on a Mac today, and S0-08, S0-10, S0-20, S0-22 need one. It costs nothing for other PRs. It also runs proofs with Electron and in up to four phases, with several containers and up to 300 minutes a job, so no later proof should have to change it. | **Answered:** (a) |
| P3 | Outside parts used only by proofs | Npgsql, a PostgreSQL image, OpenSSL 3.5 and DNCDbg. (a) Allow all four inside the proof folder, never in the app. (b) Decide on each PR. | (a). Shipping any of them is a new question later. | **Answered:** (a) |
| P4 | What counts as a real Mac | (a) The Mac of GitHub's CI is enough. (b) CI, plus one try on a Mac that you or someone you trust sits at. (c) Only a Mac with a person. | (b) for S0-20 and S0-04, (a) for the rest. For S0-20 it must be a Mac with Apple silicon (M1 or newer). If you have no Mac, say so, and the answer page says what was not tried. | **Answered:** (a). The owner has no Mac, so this also goes for S1-12 and S1-47 |
| P5 | When are the parts without a gate point good enough | The row names a Function editor, a debugger, file merge and a password from a Mac, but the gate has no point for them. Speed has only "written down", and the canvas point has no word on speed. (a) Use the lines suggested here. (b) Set your own. | (a). Function: you can draw one with a loop and a branch by mouse and by keyboard, and the C# compiles and gives the right result. Debugger: it stops at a node and at a C# line, shows values, and goes on. Merge: right or an honest question in all nine cases. Mac: both sides read each other's passwords in every check. Speed: "change" if the extension is more than 10% slower than built in. Canvas: the sentence of the design, a 500-step graph pans without dropping frames, on one PC that you pick and without a tolerance. | **Answered:** (a) |
| P6 | Which databases and failovers for permission to commit | Versions: (a) SQL Server 2022 and 2025 and the newest PostgreSQL, (b) every version. Failover: (a) the main server is killed and a copy takes over, both with a complete copy and with one that is behind, (b) only a planned one. PostgreSQL: (a) as a target of loads, (b) also as Rune's own store. | (a) each time. A copy that is behind is the case that can go wrong. The store on PostgreSQL comes in stage 3a. While the copies run, also read the restore marker, because the design says that this is untested. | **Answered:** (a) each time |
| P7 | The three tasks for the panel, and who judges | Task 1: from an empty step, pick connection and table and add rows. Task 2: map one column by hand and settle an identity column. Task 3 cannot be a merge with a key, because the OLE DB destination of SSIS Studio cannot merge. So task 3 is (a) a merge anyway, compared with the work that SSIS needs instead, a staging table and an Execute SQL step, (b) another task that both can do: in a finished step, turn the table lock on and change the batch size, (c) a merge, judged alone. Or name your own three. | (b), because it compares the same work. The merge is then tried in the new panel without a comparison. Time and steps are counted in both panels, and you say which is clearer. | **Answered:** (b) |
| P8 | Where the 2 seconds count | (a) Your Windows PC. (b) A CI machine. (c) Every system. | (a) with a graph the size of load-orders (three single steps, two Data Flows with six row steps, ten expressions), and the numbers of the CI machines written beside it. | **Answered:** (a) |
| P9 | What is "each kind of edit" | (a) This list: change a setting, add, delete, rename, connect, disconnect, move in and out, wrap, unwrap, copy and paste, change a note, change a parameter or variable, undo and redo of each. (b) A shorter one. | (a). | **Answered:** (a) |
| P10 | Do proofs that 1a does not use hold it up | S0-06, S0-07, S0-20, S0-21, S0-22 are first needed in stages 2, 3a and 3b. (a) 1a waits for all of stage 0, as the design says. (b) 1a may start when the points of the gate have passed. The session that records this answer then takes the five out of what S0-23 depends on. S0-04 and S0-05 stay there, for the gate points Canvas and Files. S0-23 says "not finished" for each of the five that is still open. Each of them fills in its own row when it is merged later. | (a). They run beside the others, so the wait should be short. The plan is written this way. | **Answered:** (a) |
| P11 | May one graph run twice at the same time on a laptop | (a) Yes, after a question. (b) No. (c) Yes, silently. | (a). One at a time is a rule of jobs, and a laptop has none. | before S1-17 |
| P12 | Which load-orders 1a builds | (a) The one in the file format page, with Derive and Split instead of its Blueprint and Function, no mail and no loop. Sequence, For each, Catch and Finally are shown by the other gate graphs. (b) The one of the mock, with loops over regions and parts. Also: its save step says "run again", which fails if the first try had arrived. | (a), and let the save step use its own check, as the executions page describes: if the value is the new one, the load arrived. | before S1-03 |
| P13 | The words of the graph file | No page lists them all, and pages and mock differ. Missing are words for the error port, "only reads", "run again from its start", the wait between tries, the cleanup time of a lane, the wait for permission and an optional column. Also open: the name of the file with saved columns, and whether rune.lock is written now. | S1-03 proposes the full list, and you agree on its PR. rune.lock waits until a project uses something from outside (stage 2). | on the PR of S1-03 |
| P14 | Does 1a reach users, and where is the engine installed | (a) It stays on the branch, behind a setting that is off. (b) It ships in a normal release, behind that setting. For the engine: (a) the app carries it and copies each version into its own folder for your user, (b) a separate installer. | (a) and (a). An update of the app then never touches a folder that something runs from. Old folders go when nothing uses them. | before S1-04 and S1-47 |
| P15 | Ways to sign in to SQL Server in 1a | (a) Windows or Kerberos, and SQL sign-in. (b) Also Microsoft Entra ID. And a connection of the project is (a) a link to a Workbench connection, with the password asked once more, or (b) its own entry only. | (a) and (a). The engine cannot read the Workbench's saved passwords, because only the app can. Entra can follow, because its tokens need a design for runs that outlive the app. | before S1-45 |
| P16 | No key store on the computer | Some Linux machines have none, and the Linux machines of CI probably have none either. (a) Refuse to save passwords and Stages, and say why. (b) Use a key file that only your user can read, after a clear question. | (b), because a graph with a Stage could not run at all otherwise. This is about how keys are kept, so it is yours to decide. | before S1-12 |
| P17 | Are the tools of 1a extensions from the start | (a) Yes, written on the public interfaces from the first day. The strict tests for that stay in the gate of 1b. (b) Built in first, moved in 1b. | (a). The extensions page says stage 1, and moving them later means writing them twice. | before S1-06 |
| P18 | Retry after you fixed the graph | (a) In 1a a retry uses the version that ran. For a fixed graph you start again from the top. (b) Also compare the two versions and keep what still fits. | (a). The row asks only for kill and resume, and (b) is a large piece of its own. You then say which stage gets it. | before S1-58 |
| P19 | Two destinations that commit together | (a) Later. The ready example with a marker table, which needs it, waits too. (b) In 1a, as one more task. | (a). Neither the row nor the gate names it. | before S1-68 |
| P20 | How a merge finds repeated keys and sends rows | Keys across all batches must be remembered without a table that nobody asked for. (a) In memory up to the limit of a step, 1 GB, then the step fails and says so. (b) Move to disk above it. Rows go (a) as one JSON text per batch or (b) as values. | (a) and (a). Moving to disk can come with Sort in 1b, which needs it too. | before S1-75 |
| P21 | How much of text files is in 1a | (a) Delimited files, one file per step. (b) Also several files by pattern, gzip, fixed width, and the List and Exists steps. | (a). The row says delimited files only. You then say which stage gets the rest. | before S1-52 |
| P22 | Does whole number overflow give an error | (a) Yes, C# is compiled as "checked". (b) No, numbers wrap round. | (a), as the design suggests. Changing it later would change results. | before S1-34 |
| P23 | Small things that no stage names | See the table below. (a) As suggested there. (b) Change single rows. | (a). | with the gate, because S1-22 waits for it, and that is only wave 5 |
| P24 | Which servers and systems must pass the gate of 1a | SQL Server: (a) 2017 to 2025 in containers and 2016 by you, (b) also Azure SQL Database. With (a), every retry of a load into Azure asks a person, because Rune cannot read the restore marker there. The design compares `physical_database_name` on Azure instead. Systems: (a) everything on Windows and Linux, and on a Mac all tests that need no SQL Server, (b) everything on all three. | (a) and (a). GitHub's Mac machines have no SQL Server. You then say which stage gets the check for Azure. | with the gate |
| P25 | Where past runs and open questions are shown | (a) A page in Rune Engine, and an unknown result also shows in the status bar. (b) Only on the graph. Rune Operation, Deploy and environments: (a) hidden until there is a server, (b) shown but off. | (a) and (a). No mock screen shows a local list, so the task draws one and you look at it on the PR. | before S1-04 and S1-55 |
| P26 | What marks a connection as Production without a server | (a) The mark you gave the Workbench connection, or a tick on the project's connection. (b) Nothing until stage 3a. | (a). | before S1-45 and S1-80 |
| P27 | How much Git, and help in a project you do not trust | Git: (a) commit and a text comparison, (b) also push, pull, branches and history, (c) no Git panel in 1a, because neither the row nor the gate names one and any Git tool can commit. With (c), S1-36 goes. New project writes .gitattributes (a) only when rune merge exists, in stage 2, (b) now. C# help in a project that is not trusted: (a) on, without running anything of the project, (b) off. | (a) for all three. Order matters only for S1-36, which nothing but the guide and the last task waits for. | before S1-30 |
| P28 | CI for 1a | The app tests have about 77 seconds left on Linux and 91 on Windows, of 1,440 each. A PR starts 11 validation jobs today and main 12, and 12 is the written limit. GitHub runs 20 jobs at once for your whole account. (a) S1-05 adds a fourth app test job per system and a live SQL job for the engine. That makes 14 on a PR. You also agree now to a fifth app test job per system once the four are full, which makes 16. The limit goes up with it. (b) The same app test jobs, but the engine's live tests run in the first live SQL job of today: 13, later 15. That job then takes several minutes longer. (c) No new jobs. Old tests are made faster first, and the screens wait for that. PRs run nothing on a Mac: (a) each task with a line about a Mac starts the full run by hand on its branch, (b) S1-05 adds a small Mac job for changes to the engine only, (c) add the whole Mac check to each PR. | (a) and (a). The price is waiting: with 14 jobs a second PR gets only 6 places until the first is done. With four jobs only about 60 seconds are left after the planned suites, so the fifth will probably be needed. Without your yes now, a task in the middle of 1a stops and asks. GitHub is short of Mac machines. | with the gate |
| P29 | Unsaved changes in a graph when Varia closes | No page says it. (a) Ask when you close. (b) Keep them, as SQL tabs do. | (a) in 1a, and (b) later. | before S1-24 |
| P30 | Alt+1 to Alt+4 on a Mac | Alt with a number types a letter there. (a) The same keys, but not while you type in a field. (b) Other keys on a Mac. | (a), because the page names only Alt. | before S1-32 |
| P31 | A newer app meets a coordinator of an older version that still works | (a) It talks to the old one until its executions end, then starts the new one. (b) It shows the run, but starts nothing new until then. (c) Two coordinators side by side. | (b). It ends no run and is the smallest. (a) needs every new app to speak the old messages, and (c) breaks the rule of one coordinator. | before S1-47 |
| P32 | Adding to a text file that exists, with a temporary name | (a) Adding always writes straight into the file. (b) Varia copies the old file, adds to the copy and renames it. | (a), because (b) copies a file of any size without saying so. | before S1-69 |
| P33 | Numbers of an identity column after a table was emptied | TRUNCATE starts them again, DELETE does not. (a) The step says so and changes nothing. (b) DELETE sets them back too. | (a), because (b) is SQL that nobody asked for. | before S1-74 |
| P34 | When a limit for bad rows is checked | (a) bad.Count after each batch, bad.Share once at the end and before the commit. (b) Both after each batch. (c) Both only at the end. | (a). A share after a few rows says little, and a count can stop a bad file early. | on the PR of S1-03 |
| P35 | The canvas while the text of a graph cannot be read | (a) It shows the last readable state and takes no edits. (b) It is hidden until the text is repaired. | (a). | before S1-27 |
| P36 | A file that changes on disk while it is open | Only the mock shows this. (a) As in the mock: reload if you changed nothing, otherwise ask to keep yours, take the other, or compare. (b) Something else. | (a). | before S1-37 |
| P37 | The worker's own list on a laptop | The page says that a worker keeps executions and permissions on its disk for 30 days, also on a laptop. It is read after a server was restored. (a) Write it from 1a on. (b) Write it with the first server, in 3a. | (b), because nothing reads it before. It departs from a sentence of the design, so it is yours to decide. | before S1-48 |
| P38 | A task that turns out too large | (a) Its builder makes the second issue along the cut that the task names, with the same dependencies, and lets the tasks that waited for the first wait for both. (b) The builder writes the text of the second issue in a comment, and you make it. | (a) if a cut is named in the task, otherwise (b). The guide says nothing about it, so it needs your word. | **Answered:** (a) if a cut is named in the task, otherwise (b) |
| P39 | The guide for Rune Engine while its setting is off | (a) It shows only when the setting is on. (b) Always. | (a). | before S1-87 |
| P40 | The nine cases for merging files | The design counts nine, but no page lists them. (a) The nine that S0-06 names. (b) Your list. | (a). | **Answered:** (a) |
| P41 | Last success and last failure on a laptop | The page keeps them for each job, and a laptop has no jobs. (a) For each graph. (b) Not at all. | (a). | before S1-64 |
| P42 | Test files of the KDL 2 project | (a) Not in the repository. We write our own samples and run the official ones once outside it. (b) Copy them, once you have agreed to their license. | (a). Nobody has checked that license. | before S1-10 |
| P43 | Which text does Run use on your own computer | A graph or a SQL file can have changes that are not saved. The design lets you run unsaved work on a development server, but no page says it for your own computer. (a) What is on the screen, saved or not. The history keeps exactly the text that ran. (b) The saved files, with a question to save first. The same question for Try with 200 rows. | (a) for both, so that you always see the rows of what is in front of you, and Run and Try agree. | before S1-38 and S1-63 |
| P44 | Two numbers that no page gives | How many pieces the worker takes at once on a laptop: (a) 8, (b) as many as the processor has cores. You can change it in Options either way. How long code may ignore a Stop before its process is ended: (a) 30 seconds, (b) another time, chosen after S0-10. | (a) and (a). The month loop in the design runs 8 at once. S0-10 writes down how long ordinary work needs to end. If that is more than 30 seconds, take a longer time. | with the gate, because S1-41 and S1-59 wait for it |
| P45 | A source has acted, and then its rows are lost | A source calls a procedure that commits. If the Data Flow fails before the procedure has ended, the result is Unknown, and that is not the question here. The question is this case: the procedure has ended, and then the Data Flow fails or its process dies before every destination has committed. The rows are gone, and asking again would run the procedure a second time. The gate of 1a allows only a clean run or Unknown, and Unknown only if no result came back. (a) The Data Flow has failed and says that its source has acted. Only a retry, or tries that somebody set, send the SQL again. The gate accepts this for a source, and says so. (b) The Data Flow is Unknown and asks a person, although Rune knows what happened. The rule for Unknown in the gate must then be wider. (c) 1a refuses such a source. You call the procedure in a step before the Data Flow, let it write to a table, and read that. The gate stays as it is. A Stage behind the source is no way out, because the process can die before the Stage is complete. | (a), because it says what is true and never runs the procedure again by itself. (a) and (b) change a sentence of the gate in platform-proposal.md. The session that records your answer opens the PR for it, you agree to it there, and S1-48 becomes Ready only when it is merged. S1-88 checks that. | before S1-48 |

### P23 in detail

| Thing | I suggest | Task, or note |
| --- | --- | --- |
| Notes on steps, wires and graphs as bubbles | In 1a | S1-46. The file keeps comments from the first day anyway |
| First rows of each wire kept after a run | In 1a | S1-66. The page on running on your own computer promises them |
| A limit for bad rows in C# | In 1a | S1-61 |
| Commit panel with a text comparison | In 1a | S1-36. The choice in P27 decides how much. Neither the row nor the gate names it |
| Search over commands, files and steps, and Alt+1 to Alt+4 | In 1a | S1-32. A page asks for the keys on every screen, but the row and the gate do not name them |
| Time limits on steps and containers | In 1a | S1-59. Stop needs the same code |
| Copy of awkward values compared with the source | In 1a | S1-68 |
| Keep bad rows even if the load fails | Later | You say which stage |
| Find the row in a failed batch | Later | You say which stage |
| Switch a step off, run just one container | Later | You say which stage |
| Skip, mark as done, a look at a known error | Later | You say which stage |
| Read in one moment, name a column on a Stage, loop over connections | Later | You say which stage |
| Warning that something else wrote to a staging table | Later | You say which stage |
| Report of what two types would lose | Later | You say which stage |
| A Stage as the list of a For each | Later | No 1a graph needs it. You say which stage |
| Filter a table in the read panel without SQL | Later | Only the mock shows it. A query does the same |
| Masked columns | Later | Until then 1a shows all values to the person who runs the graph |
| Values list, make a parameter from a value | Later | You say which stage |
| Move and rename files with their references | Later | S1-22 names the broken paths |
| Paste steps from another project, run the checking query from the screen | Later | You say which stage |
| Sample project that needs no database | Later | You say which stage |
| Columns decided by C#, add a column to the table | Later | The first needs Create table for its main example, which is 1b |
| Write log step, search in logs | Later | You say which stage |
| The command rune check | Later | S1-22 has the logic |
| Another time than five minutes before contact counts as lost | Later | On one computer a dead process is noticed at once. You say which stage |
| Row steps inside the database, several plans to choose from | Later | The interface leaves room, and S1-42 records the one plan |

If you choose otherwise for a row marked "In 1a", its task goes or shrinks. If you want a row marked "Later", it becomes a
task of its own.
