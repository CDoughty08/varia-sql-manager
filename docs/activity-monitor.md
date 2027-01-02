# Activity Monitor

<!-- Generated from src/shared/activity/catalog.ts. Regenerate with: npx vitest run tests/activity-catalog.test.ts -u -->

The Activity Monitor's probes, panes, columns, tiles, filters, wait categories and limits are data in
`src/shared/activity/catalog.ts`; the backend embeds the same data as `backend/Varia.Backend/Activity/activity-catalog.json`
and runs constant SQL from `backend/Varia.Backend/Activity/ActivitySql.cs`. A failing query never pauses
the monitor: each probe fails alone, its panes keep their last data and say why, and the others go on. The Activity
Monitor document shows the overview's tiles and charts; its panes' grids are under Panes, below. This
page also covers what its catalogue declares for them and the SQL and rules the backend already has.

## The document

Open it with **Tools: Activity Monitor** in the command palette, **View › Activity Monitor**, the toolbar's Activity
Monitor button, or **Activity Monitor** on a connected server's Object Explorer menu. It monitors the server the menu was opened on, else the active document's server,
else the server selected in Object Explorer, else the one connected server; with several it asks which, and with none it
opens the Connect dialog and then the monitor of the new connection. Each connection has one monitor, a tab named
"Activity Monitor - {server}": opening it again shows that tab. A lost connection is refused until it is reconnected, and
Reconnect or Reconnect All moves the monitor to a new connection to the same server; the page's own **Reconnect…** button
leaves the keyboard on the page. Nothing in it is saved: File › Save is not offered,
and it is neither kept by AutoRecover nor restored with the workspace.

Under the title, a fact line names the server, its version, the login and, on Managed Instance, the kind of server:
only what the connection reported, nothing a probe has not produced. The line stays, dimmed, when the server is disconnected or the
backend is lost: its end then says so and has **Reconnect…**, so the page under it does not move.

The header says what the monitor is doing ("Live · every 2 s", "Live · slowed to 4 s", "Paused", "Paused while hidden",
"Stopped · backend unavailable") and how old the data is, then the refresh interval, the chart window (1, 5, 15 or 60
minutes, 15 by default; charts reach back as far as Environment › Live Data keeps history), what a sample costs on the server (the sum
of the running probes' last statement times, each listed in its tooltip; a paused or stopped monitor keeps what the
shown probes last cost, and a dash shows before the first sample), and **Pause**, **Refresh Now** and **Split View**,
which show only their icons (named in their tooltips) in a document narrower than 1,040 px, so the title and its state
keep their room in the one header row.
Pause stops collecting: no SQL runs, the charts keep their history and show a gap, and the button, which then reads **Resume**, starts a
new baseline. A rate has no value on that first sample, so its tile keeps its last figures, dimmed and named "last known", until the next
one; they never outline the tile or announce a threshold. A monitor whose tab is not showing pauses by itself after the Live Data delay. A monitor keeps its
interval, window, panes and charts while other tabs show; Tools › Options › Activity Monitor sets what a new one starts
with, and the tiles' thresholds.

The eight tiles (below) show their value, unit and one secondary figure, short enough to read whole, over a sparkline of the window; the
tooltip and the accessible name have every figure in full. A tile's button (or a
click on the tile) expands its chart under the tiles; every chart may be expanded at once, each row of charts keeping a
usable height (the document scrolls when they and the panes do not fit), and the first two
are expanded on first open. An expanded chart draws the tile's value and its secondary
series that share its unit, with axes, a crosshair shared by the charts and, in its title row, "View as Table" (then "View as Chart"): up to 60 samples spread
across its window, newest first, in a results grid in the plot's place that follows each sample and copies as a result does (Ctrl+Shift+C
with headers, ⇧⌘C on macOS). The tooltip leaves the chart buttons in view even at the newest point. A tile
past a threshold is outlined in its tone with a glyph, and the crossing is announced once. Without the server-state
permission the document still opens: it says which permission it needs (VIEW SERVER PERFORMANCE STATE from SQL Server
2022, VIEW SERVER STATE before it and on Managed Instance), offers **Copy GRANT statement** when it knows the login
(quoted as one name, never run by Varia) and **Retry**, and the tiles say "No permission"; the same holds when the
permission goes while the monitor runs (the overview then stops for good). A sample that fails for another reason
(blocked, timed out) keeps the tiles' last values, and the header's Stale chip opens the reason until a sample succeeds; the
probe retries by itself, or the chip says that it stopped for good and Refresh Now samples it again. Pausing keeps the chip while a shown probe is behind.
A monitor that stops because none of its probes can run on the server (NOT_SUPPORTED) says the
server is not covered and offers no Retry; one that stops for the permission shows the permission message, whose Retry
helps once the GRANT has run.

The panes sit in one slot, or two with Split View: side by side when the document is at least 1,400 px wide, stacked
below that, with a splitter (arrow keys, Home and End; a double-click resets it) that leaves each at least 142 px (more where high contrast has a thicker scroll bar). The tiles keep their height and
the expanded charts give way down to a floor, so the panes keep theirs; only a document too short for all of them
scrolls. Each slot has a tab per pane; tabs and toolbars that do not fit scroll behind arrows, with what is chosen in view, Sessions' filter box and Clear Filters never scroll away, and a narrow pane shows the plan and snapshot buttons as icons. In a pane 420 px wide or less the filter box is an icon too, lit while it holds a filter, and opens over the choices while it has the focus. Choosing in one slot the pane the
other shows swaps them. The Blocking tab counts blocked sessions. A probe that only panes read runs only while one of
them is shown: no SQL runs for a pane nobody can read.

| Pane | Now |
| --- | --- |
| Sessions | A live grid of sessions with a choice of view, Show chips, header funnels and a filter box (below). |
| Blocking | A live grid of the blocking chains, lead blockers first (below). |
| Resource Waits | A live grid of the wait categories, or, with **By type** chosen beside **By category**, of the wait types, the highest wait time per second first once rates are available, with Hide Benign Waits (below). |
| Data File I/O | A live grid of the database files, the highest combined read and write MB per second first once rates are available, toned by read and write latency, with a choice of view (below). |
| Recent Expensive Queries | A live grid of the statements that ran since the previous sample, grouped by query hash, with a choice of ranking (below). |
| Active Expensive Queries | A live grid of the running requests, the most CPU first (below). |
| TempDB & Memory | Live TempDB file space allocation, top TempDB sessions, top 30 memory clerks, and a manual one-shot buffer pool snapshot (below). |

Blocking and Active Expensive Queries show the sessions probe's other two tables, so showing them runs no extra SQL.
Blocking lists each session in a chain once, indented under the session it waits on, lead blockers (toned blocking) first
and every session under them toned blocked; Active Expensive Queries lists running requests, the 100 using the most CPU, toned
blocked or rolling back. Each has a status line (the rows, and what cut them), says when its table is empty while the
monitor samples, and only speaks for the last sample when it is paused or stopped. A table the login cannot read says so.

Sessions shows the sessions probe's rows in a live grid (one row per session, toned blocked, blocking, rolling back,
system or departed). It is the results grid with live rows: the same header, whose sort buttons (Shift+click adds a key)
and funnels on the facet columns ask the backend, which sorts and filters each sample, and the same selection (including whole-column selection from headers or Ctrl+Space), keys,
column sizing, Copy (Ctrl+C), Copy with Headers (Ctrl+Shift+C) and Query Output's context menu (Copy, Select All, Save
Results As, Sort, Filter › Filter Column Values… and Clear Filters, Fit Column, View › Show Spaces and Tabs and Show All White Space). In Sessions, Blocking and Active Expensive Queries no row is selected until you pick one, and when the row you picked last leaves the list (filtered out, ended, or its session id reused by another client's session) the picked rows are cleared rather than the selection moving to another session; whole columns and Select All stay selected. A funnel (or Alt+Down) lists the column's values with their counts from the facets
and (Blanks), with a search and the results grid action list (Tick All, Untick All, the matches, the selected values); OK filters by the ticked values. The toolbar holds the views,
the Show chips (System, Varia's Own), the filter box (sent when typing pauses, on Enter or on leaving it; Escape clears
it) and Clear Filters, which keeps the Show chips; when nothing matches, the grid says so and offers it too. All of them travel as the source's args and the
backend filters the sample, so the SQL never changes. A status line counts the sessions shown and says what is hidden or
cut; when a sample fails the pane keeps its last rows, dimmed, and its status line says why.
A chosen value the facets no longer list stays in its funnel, ticked, with a count of 0. A filter names at most 50 values: the ticked ones, or, when fewer are unticked, the unticked ones it leaves out (so values the funnel never listed still show). With no rows yet the pane says whether it waits for a sample, is paused or has stopped.

A monitor that has stopped (the server was disconnected, the backend was lost, sampling ended) keeps its tiles and charts, says when they were last
updated and offers **Reconnect…** or **Retry**. Its panes have no grid (each says why in its body, and Stopped in its status line; a focus the grid had goes to the pane's tab), and Pause, Refresh Now, Live Plan, Cached Plan and the row commands are
disabled, with the reason in their tooltips. Capture Buffer Pool Snapshot and what the Details flyout reads need only the connection: they are disabled
the same way while the server is disconnected or the backend is lost.

| Command | Id | Windows and Linux | macOS |
| --- | --- | --- | --- |
| Activity Monitor | `activity.open` | — | ⌥⌘A |
| Pause | `activity.togglePause` | — | — |
| Refresh Now | `activity.refresh` | F5 | F5 |
| Set Refresh Interval… | `activity.setInterval` | — | — |
| Set Chart Window… | `activity.setChartWindow` | — | — |
| Split View | `activity.toggleSplit` | — | — |
| Next Panel | `activity.nextPane` | F6 | F6 |
| Previous Panel | `activity.previousPane` | Shift+F6 | ⇧F6 |
| Session Details… | `activity.sessionDetails` | — | — |
| Kill Process… | `activity.killProcess` | — | — |
| Open Job | `activity.openJob` | — | — |
| Stop Job | `activity.stopJob` | — | — |
| View Live Plan | `activity.viewLivePlan` | — | — |
| View Cached Plan | `activity.viewCachedPlan` | — | — |
| Close Activity Monitor | `activity.close` | Shift+Escape | ⇧⎋ |

On Windows and Linux, Ctrl+Alt+A would be AltGr+A, which types characters on many layouts (Polish ą among them), so
Activity Monitor has no key there; macOS has ⌥⌘A.

## Sampling

One monitor is one live subscription to the source `activity`, with five probes. They run on their own pool, the
connection's program name plus " - Activity Monitor", under READ UNCOMMITTED with LOCK_TIMEOUT 1000 and DEADLOCK_PRIORITY LOW,
so a probe waiting on a lock answers BLOCKED within a second and tries again. Rates are computed from SQL Server's own
clock (`ms_ticks`) in backend memory; no temp table, tempdb write or metadata function is used, and a probe whose panes
are not shown is paused (no SQL).

| Probe | Kind | Tables | Default | Lowest | At least | Budget | Refresh Now gap | Filters |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `activity.overview` | metrics | — | 2 s | 1 s | 1 s | 5 s | — | — |
| `activity.sessions` | snapshot | `sessions`, `blocking`, `activeQueries` | 2 s | 1 s | 1 s | 5 s | — | In memory |
| `activity.resources` | snapshot | `waitCategories`, `waitTypes`, `files` | 5 s | 2 s | 5 s | 5 s | — | In memory |
| `activity.queries` | snapshot | `recentQueries` | 30 s | 15 s | 30 s | 10 s, MAXDOP 1 | 15 s | In memory |
| `activity.memory` | snapshot | `tempdbSpace`, `tempdbSessions`, `memoryClerks` | 5 s | 2 s | 5 s | 5 s | — | In memory |

Choose a refresh interval of 1 s, 2 s, 3 s, 5 s, 10 s, 15 s, 30 s, 1 min (default 2 s). Each probe uses it raised
to its "At least" value; query statistics use their own setting (15 to 60 s, default 30 s), because reading the plan cache
costs more. Longer intervals are left out: the charts keep history. When a probe's sample costs more
than 20 % of its interval 3 times in a row, its interval doubles (up to 60 s) and the header says so; it steps back
after 10 cheap samples. Pause stops collecting (no SQL); the charts show a gap and Resume starts a new baseline.

## The live source

The live catalogue ([docs/live.md](live.md)) declares `activity.overview`, `activity.sessions`, `activity.resources`, `activity.queries`, `activity.memory`, built from this catalogue: the same tables, columns (in
the same order, with the captions as column names, so Copy with Headers and Save write them), keys, facets and series.

Each probe runs its statements one at a time on the live connection, within one budget. A statement the login may not run
(PERMISSION_DENIED) or the server lacks (NOT_SUPPORTED) fails alone: the sample goes on, an error beside it names the tables
and series that statement feeds, and it is not run again on that connection, only reported; a new connection runs it
again, since its login may since hold the permission or it reach another server. A lock wait or any other error stops
the probe's statements: what was read arrives and the error names the rest; a probe that read nothing backs off. Each
new connection first runs the capability probe: its session id, and whether the login reads server state, may end
sessions and sees every file's name. The sessions probe sends what it found with its first sample on that connection:

| Status | Value 1 means |
| --- | --- |
| `serverState` | The login reads server state (VIEW SERVER PERFORMANCE STATE from SQL Server 2022, VIEW SERVER STATE before): without it, Sessions shows only the monitor's own session and Blocking and Active Expensive Queries report PERMISSION_DENIED. |
| `canKill` | The login holds ALTER ANY CONNECTION, which Kill Process needs. |

Without server state the overview opens unavailable (PERMISSION_DENIED), or, when the capability probe could not run as
the monitor opened (it opened paused, say), stops at its first sample with that error, running nothing. The sessions
probe runs: SQL Server shows such a login only its own session, so Sessions holds the monitor's session (not hidden as
Varia's then), and Blocking and Active Expensive Queries are PERMISSION_DENIED values beside each sample, read without SQL.

The live layer sorts and filters a probe's tables by column id, so ids are unique within a probe: its first table keeps
this catalogue's ids and the others take a prefix, so sorting Sessions never reorders the Blocking tree.

| Table | Prefix | Key in the live layer |
| --- | --- | --- |
| `sessions` | (none) | `sessionId` |
| `blocking` | `chain` | `chainSessionId` |
| `activeQueries` | `active` | `activeSessionId`, `activeRequestId` |
| `waitCategories` | (none) | `categoryId` |
| `waitTypes` | `type` | `typeWaitType` |
| `files` | `io` | `ioDatabaseId`, `ioFileId` |
| `recentQueries` | (none) | `queryHash` |
| `tempdbSpace` | (none) | `fileId` |
| `tempdbSessions` | `tdb` | `tdbSessionId` |
| `memoryClerks` | `clerk` | `clerkType` |

Filters travel as the source's args: one per table (the view, the Show chips, the filter box, column value filters, Hide
Benign Waits), each replacing that table's, and a table without one shows the defaults. Sessions' facets count the rows
its view and toggles show, before the filter box and column value filters, so they never offer a value only hidden
sessions have, and a column's own value filter never empties its list. Sessions arrives in Session ID order when no sort
is set; the sessions statement ranks sessions only for its cap (sessions in a blocking wait, then sessions with a request).
The two `focus.*` series follow the Details flyout's session (`focusSession`, 0 for none); the first sample after it
names another session is marked `reset`, so a chart starts them again. Every sessions sample carries the status values
`serverState` and `canKill`.

Per-session rates key a session by its login time and a request by its id and start time, so a reused id never yields a
rate across two sessions. The sessions statement returns each of a session's requests as its own row (MARS sessions run
several), ranked as Sessions shows them, and its cap counts sessions. A session's own CPU and reads take in a request's
work only when the request ends, and SQL Server takes it in on a smaller scale than the request reported (a 1.2 s CPU loop
on SQL Server 2025: 813 ms against 1,096 ms), so session plus request falls at every batch end. CPU (ms/s) therefore
counts each running request by its own change, a new one whole, and the ones that ended only beyond what they had
counted: never negative, nothing counted twice, whichever request ranks first; the last moments of a request that ended
between two samples may be missed. Every baseline keeps the time it was read at on the probe's own clock (the server's
`ms_ticks` between samples that read it, else the schedule's), so a row missing from a sample (cut by a TOP, or its
statement failed) gets a rate over its own span when it returns, never two intervals divided by one.

Catalog views joined for names (`sys.databases`) do not wait on a database's `ALTER DATABASE`: under READ UNCOMMITTED
with LOCK_TIMEOUT 1000, reads of `sys.databases` and `sys.master_files` returned at once (80 to 150 ms) while SET
READ_COMMITTED_SNAPSHOT ON, SET SINGLE_USER, SET OFFLINE, MODIFY NAME and MODIFY FILE waited on a scratch database's
exclusive database lock (SQL Server 2025). A wait that does happen is a BLOCKED value for that statement, as above.

## Panes

| Pane | Id | Probe | Tables | Badge counts |
| --- | --- | --- | --- | --- |
| Sessions | `processes` | `activity.sessions` | `sessions` | Rows shown |
| Blocking | `blocking` | `activity.sessions` | `blocking` | Blocked sessions |
| Resource Waits | `waits` | `activity.resources` | `waitCategories`, `waitTypes` | Rows shown |
| Data File I/O | `fileIo` | `activity.resources` | `files` | Rows shown |
| Recent Expensive Queries | `recentQueries` | `activity.queries` | `recentQueries` | Rows shown |
| Active Expensive Queries | `activeQueries` | `activity.sessions` | `activeQueries` | Rows shown |
| TempDB & Memory | `tempdbMemory` | `activity.memory` | `tempdbSpace`, `tempdbSessions`, `memoryClerks` | Rows shown |

Split view shows two panes; on first open Sessions and Resource Waits. Nothing is collapsed,
and no pane needs expanding to show data.

## Tiles

Eight tiles. Activating a tile expands its chart; any number may be
expanded, and the first two are expanded on first open. The **Memory Grants Pending** tile also includes a **View Recent Deadlocks** button that opens the [Deadlock Graph Viewer](deadlock-viewer.md) for the monitored server.

| Tile | Value | Secondary | Tint | Expanded first |
| --- | --- | --- | --- | --- |
| % Processor Time | SQL Server CPU (%, rate over the interval) | Scheduler delay | SQL Server CPU: warning ≥ 80, error ≥ 95 (`activityMonitor.cpuWarningPercent`) | Yes |
| Waiting Tasks | Waiting tasks (tasks, rate over the interval) | — | — | Yes |
| Database I/O | Database I/O (MB/s, rate over the interval) | Read latency, Write latency | Read latency: warning ≥ 20, error ≥ 50 (`activityMonitor.fileLatencyWarningMs`, `activityMonitor.fileLatencyErrorMs`); Write latency: warning ≥ 20, error ≥ 50 (`activityMonitor.fileLatencyWarningMs`, `activityMonitor.fileLatencyErrorMs`) |  |
| Batch Requests/sec | Batch requests (/s, rate over the interval) | Compilations, Recompilations | — |  |
| Blocked Sessions | Blocked sessions (count, now) | Longest block | Longest block: warning ≥ 5,000, error ≥ 30,000 while blocked sessions > 0 (`activityMonitor.blockedWarningSeconds`, `activityMonitor.blockedErrorSeconds`, in seconds) |  |
| Active Requests | Active requests (count, now) | User sessions, Logins | — |  |
| CPU Pressure | Runnable tasks (per scheduler, now) | Work queue | Runnable tasks: warning ≥ 1; Work queue: error ≥ 1 |  |
| Memory Grants Pending | Memory grants pending (count, now) | Page life expectancy, Deadlocks | Memory grants pending: warning ≥ 1 |  |

### Series

| Series | Label | Unit | Sent as | Kind | Notes |
| --- | --- | --- | --- | --- | --- |
| `cpuPercent` | SQL Server CPU | % | `percent` | cpuPercent | CPU used by SQL Server's schedulers (non-preemptive work), from sys.dm_os_schedulers; no WMI. |
| `schedulerDelay` | Scheduler delay | ms/s | `msPerSecond` | msPerSecond | Time tasks waited to be scheduled, per second. |
| `waitingTasks` | Waiting tasks | tasks | `msPerSecond` | msPerSecond | Average tasks waiting: wait time less signal wait of every type that counts as waiting (not benign: neither Varia's benign list nor Query Store's Idle category), per second, divided by 1,000. |
| `ioMegabytes` | Database I/O | MB/s | `bytesPerSecond` | rate | Bytes read and written by every database file, per second. |
| `readLatency` | Read latency | ms | `ms` | ratio | Read stall per read in the interval. |
| `writeLatency` | Write latency | ms | `ms` | ratio | Write stall per write in the interval. |
| `batchRequests` | Batch requests | /s | `perSecond` | rate | Batch Requests/sec, a cumulative counter. |
| `compilations` | Compilations | /s | `perSecond` | rate | SQL Compilations/sec. |
| `recompilations` | Recompilations | /s | `perSecond` | rate | SQL Re-Compilations/sec. |
| `blockedSessions` | Blocked sessions | count | `count` | gauge | Sessions waiting on another session now. |
| `longestBlock` | Longest block | ms | `ms` | gauge | The longest of those waits. |
| `activeRequests` | Active requests | count | `count` | gauge | User sessions with a request now (the monitor's own left out). |
| `userSessions` | User sessions | count | `count` | gauge | User sessions now (the monitor's own left out). |
| `logins` | Logins | /s | `perSecond` | rate | Logins/sec. |
| `runnablePerScheduler` | Runnable tasks | per scheduler | `count` | gauge | Tasks waiting for a CPU, per visible online scheduler. |
| `workQueue` | Work queue | count | `count` | gauge | Tasks waiting for a worker thread (THREADPOOL risk). |
| `grantsPending` | Memory grants pending | count | `count` | gauge | Queries waiting for a memory grant. |
| `grantsOutstanding` | Memory grants outstanding | count | `count` | gauge | Queries holding a memory grant. |
| `pageLifeExpectancy` | Page life expectancy | s | `seconds` | gauge | Buffer Manager's page life expectancy. |
| `deadlocks` | Deadlocks | /s | `perSecond` | rate | Number of Deadlocks/sec. |
| `lockWaits` | Lock waits | /s | `perSecond` | rate | Lock Waits/sec. |
| `focus.cpuRate` | Session CPU | ms/s | `msPerSecond` | msPerSecond | The Details flyout's session: its CPU per second. |
| `focus.logicalReadsRate` | Session logical reads | /s | `perSecond` | rate | The Details flyout's session: its logical reads per second. |
| `wait.signal` | Signal wait | ms/s | `msPerSecond` | msPerSecond | Signal wait of every type, per second (CPU pressure). |
| `wait.<category>` | Wait category | ms/s | `msPerSecond` | msPerSecond | One per wait category (24): wait time less signal wait, per second. |

Resource Waits shows the wait categories in a grid, not a chart, and hides benign waits (Idle) until **Hide Benign Waits** is off.
Waiting Tasks and Resource Waits count active waits only for tasks with a session. Each task contributes its longest
current wait once, even with several blockers. Separate tasks in a parallel query still count individually.
A rate has no value on the first sample, after Resume, after a reconnect, or when SQL Server restarted or its statistics
were cleared; charts draw a gap there.

## Tables

### Sessions (`sessions`)

Probe `activity.sessions`; key `sessionId` (with `loginTime` for rates); at most 10,000 rows. Default order: Session ID ascending. Row tones: blocked (error), blocking (warning), rollback (running), departed (muted), system (muted). A selected row whose session ended stays one more sample, toned departed, and leaves the selection.

| Column | Id | Type | Unit | Shown | Notes |
| --- | --- | --- | --- | --- | --- |
| Session ID | `sessionId` | int | id | Yes | session_id; one row per session. Of its MARS requests a blocked one, else the lowest, fills the request columns, and CPU and reads add them all. |
| Status | `status` | text | — | Yes | The request's status, else the session's; "rolling back 42 %" during KILLED/ROLLBACK and "sleeping · 1 open tran" for an idle session with an open transaction. |
| Login | `login` | text | — | Yes | login_name. |
| Database | `database` | text | — | Yes | The request's database, else the session's. |
| Command | `command` | text | — | Yes | The request's command. |
| Application | `application` | text | — | Yes | program_name. |
| Agent Job | `job` | text | — | Yes | The SQL Server Agent job step the session runs (program_name "SQLAgent - TSQL JobStep (Job 0x… : Step n)"): the job's name, the step and the step's name, read from msdb (sysjobs_view, and sysjobsteps for sysadmin) and kept a minute; "Job <id>, step n" when msdb names no job to this login. A link that opens the job at its History. |
| Wait Type | `waitType` | text | — | Yes | The request's wait type; for a parallel request, the longest blocking wait of its tasks. |
| Wait Time (ms) | `waitTimeMs` | bigint | ms | Yes | The request's current wait. |
| Wait Resource | `waitResource` | text | — | Yes | wait_resource, else the blocking task's resource description (512 characters). |
| Blocked By | `blockedBy` | int | id | Yes | The session it waits on (its longest blocking wait); negative ids show their meaning. Each session is listed once. |
| Head Blocker | `headBlocker` | bool | — | Yes | Blocks another session and waits on none. |
| Blocking | `blocking` | int | count | Yes | Sessions downstream of it in its blocking chain. |
| CPU (ms/s) | `cpuRate` | decimal | ms/s | Yes | CPU per second over the interval: a running request's own CPU while it runs, one that started since the last sample whole, and for one that ended only what the session took in beyond what the request had counted (SQL Server takes it in on a smaller scale), so it is never negative and nothing counts twice. |
| Total CPU (ms) | `totalCpuMs` | bigint | ms | Yes | The session's CPU since login. |
| Physical I/O (MB) | `physicalIoMb` | decimal | MB | Yes | Pages read and written since login, in MB (cumulative). |
| Logical Reads/s | `logicalReadsRate` | decimal | /s | Yes | Logical reads per second over the interval, counted as CPU (ms/s) is. |
| Memory Use (KB) | `memoryKb` | bigint | KB | Yes | memory_usage pages, in KB. |
| Open Transactions | `openTransactions` | int | count | Yes | The session's open transactions, so an idle session holding a transaction shows it. |
| Elapsed (s) | `elapsedSeconds` | decimal | s | Yes | How long the current request has run. |
| Host Name | `hostName` | text | — | Yes | host_name. |
| Net Address | `netAddress` | text | — |  | client_net_address. |
| Login Time | `loginTime` | datetime | — |  | login_time; with the session id it identifies the session. |
| Last Request Start Time | `lastRequestStart` | datetime | — |  | last_request_start_time. |
| Request ID | `requestId` | text | — |  | The lowest request id, with "+n" for more MARS requests. |
| DOP | `dop` | int | count |  | The request's degree of parallelism; a parallel request stays one row. |
| Workload Group | `workloadGroup` | text | — |  | The Resource Governor workload group. |
| Original Login | `originalLogin` | text | — |  | original_login_name. |
| Interface | `interface` | text | — |  | client_interface_name. |
| Isolation Level | `isolationLevel` | text | — |  | The session's transaction isolation level. |
| Encrypted | `encrypted` | bool | — |  | The connection is encrypted. |
| Auth Scheme | `authScheme` | text | — |  | SQL, NTLM or KERBEROS. |
| Host PID | `hostProcessId` | int | id |  | host_process_id. |
| Query Hash | `queryHash` | text | — |  | The current request's query_hash. |
| Varia | `varia` | text | — |  | What a Varia session is: this window's query tab, or one of its pools. |
| Agent Job Name | `jobName` | text | — |  | The Agent job's name alone, when msdb gave it; Open Job and Stop Job act on it. |
| Connection ID | `connectionId` | text | — | Never | sys.dm_exec_connections.connection_id; binds plan peeks against session reuse. |

### Blocking (`blocking`)

Probe `activity.sessions`; key `sessionId`; at most 2,000 rows. Order: lead blockers by sessions downstream, then longest wait, each followed by the sessions it blocks. Row tones: blocked (error), blocking (warning), departed (muted). A selected row whose session ended stays one more sample, toned departed, and leaves the selection.

| Column | Id | Type | Unit | Shown | Notes |
| --- | --- | --- | --- | --- | --- |
| Session | `session` | text | — | Yes | The session id indented by its depth in the chain; lead blockers at depth 0. |
| Session ID | `sessionId` | int | id |  | session_id. |
| Depth | `depth` | int | count |  | Depth in the chain (0 for a lead blocker). |
| Status | `status` | text | — | Yes | As in Sessions. |
| Blocked Sessions | `blockedSessions` | int | count | Yes | Sessions downstream of it. |
| Wait Type | `waitType` | text | — | Yes | The wait on its parent in the chain. |
| Wait (ms) | `waitTimeMs` | bigint | ms | Yes | How long it has waited on its parent. |
| Wait Resource | `waitResource` | text | — | Yes | What it waits for. |
| Login | `login` | text | — | Yes | login_name. |
| Host | `hostName` | text | — | Yes | host_name. |
| Application | `application` | text | — | Yes | program_name. |
| Agent Job | `job` | text | — | Yes | The SQL Server Agent job step the session runs (program_name "SQLAgent - TSQL JobStep (Job 0x… : Step n)"): the job's name, the step and the step's name, read from msdb (sysjobs_view, and sysjobsteps for sysadmin) and kept a minute; "Job <id>, step n" when msdb names no job to this login. A link that opens the job at its History. |
| Database | `database` | text | — | Yes | The request's database, else the session's. |
| Open Transactions | `openTransactions` | int | count | Yes | The session's open transactions. |
| Cycle | `cycle` | bool | — | Yes | Part of a cycle (a deadlock SQL Server has not resolved yet); the chain is cut at its lowest session id. |
| Last Batch | `lastBatch` | text | — | Yes | Lead blockers only: the start of the last batch it sent (sys.dm_exec_input_buffer). |
| Login Time | `loginTime` | datetime | — |  | The session's login_time; with the session id it identifies the session for Details and Kill Process. |
| Host PID | `hostProcessId` | int | id |  | The session's host_process_id, which Kill Process checks. |
| Varia | `varia` | text | — |  | What a Varia session is, as in Sessions; Kill Process is not offered for Varia's own pools. |
| Agent Job Name | `jobName` | text | — |  | The Agent job's name alone, when msdb gave it; Open Job and Stop Job act on it. |

### Active Expensive Queries (`activeQueries`)

Probe `activity.sessions`; key `sessionId`, `requestId` (with `startTime` for rates); at most 100 rows. Default order: CPU (ms) descending. Row tones: blocked (error), rollback (running), departed (muted). A selected row whose session ended stays one more sample, toned departed, and leaves the selection.

| Column | Id | Type | Unit | Shown | Notes |
| --- | --- | --- | --- | --- | --- |
| Query | `query` | text | — | Yes | The running statement, one line, 4,000 characters. |
| Session ID | `sessionId` | int | id | Yes | session_id. |
| Request ID | `requestId` | int | id |  | request_id. |
| Start Time | `startTime` | datetime | — |  | When the request started; with the ids it identifies the request. |
| Status | `status` | text | — | Yes | The request's status. |
| Database | `database` | text | — | Yes | The request's database. |
| CPU (ms) | `cpuMs` | bigint | ms | Yes | The request's CPU so far. |
| CPU (ms/s) | `cpuRate` | decimal | ms/s | Yes | CPU per second over the interval. |
| Elapsed (ms) | `elapsedMs` | bigint | ms | Yes | total_elapsed_time. |
| Physical Reads | `physicalReads` | bigint | count | Yes | Reads so far. |
| Logical Reads | `logicalReads` | bigint | count | Yes | Logical reads so far. |
| Writes | `writes` | bigint | count | Yes | Writes so far. |
| Row Count | `rowCount` | bigint | count | Yes | Rows returned so far. |
| DOP | `dop` | int | count | Yes | Degree of parallelism. |
| Requested Memory (KB) | `requestedMemoryKb` | bigint | KB |  | The memory grant requested. |
| Granted Memory (KB) | `grantedMemoryKb` | bigint | KB | Yes | The memory grant. |
| Required Memory (KB) | `requiredMemoryKb` | bigint | KB | Yes | The minimum grant the query needs. |
| Used Memory (KB) | `usedMemoryKb` | bigint | KB | Yes | Grant memory in use now. |
| Max Used Memory (KB) | `maxUsedMemoryKb` | bigint | KB |  | The most grant memory used so far. |
| Grant Wait (ms) | `grantWaitMs` | bigint | ms | Yes | How long it waited for its grant (RESOURCE_SEMAPHORE). |
| Wait Type | `waitType` | text | — | Yes | The request's wait type. |
| Blocked By | `blockedBy` | int | id | Yes | The session it waits on. |
| % Complete | `percentComplete` | decimal | % |  | For commands that report progress (BACKUP, RESTORE, DBCC, rollback). |
| Query Hash | `queryHash` | text | — |  | query_hash. |
| Login | `login` | text | — |  | The session's login_name, which Kill Process names. |
| Host Name | `hostName` | text | — |  | The session's host_name, which Kill Process names. |
| Open Transactions | `openTransactions` | int | count |  | The session's open transactions, which Kill Process warns about. |
| Application | `application` | text | — |  | The session's program_name, from its Sessions row. |
| Agent Job | `job` | text | — |  | The SQL Server Agent job step the session runs (program_name "SQLAgent - TSQL JobStep (Job 0x… : Step n)"): the job's name, the step and the step's name, read from msdb (sysjobs_view, and sysjobsteps for sysadmin) and kept a minute; "Job <id>, step n" when msdb names no job to this login. A link that opens the job at its History. |
| Agent Job Name | `jobName` | text | — |  | The Agent job's name alone, when msdb gave it; Open Job and Stop Job act on it. |
| Login Time | `loginTime` | datetime | — |  | The session's login_time; with the session id it identifies the session for Details and Kill Process. |
| Host PID | `hostProcessId` | int | id |  | The session's host_process_id, which Kill Process checks. |
| Varia | `varia` | text | — |  | What a Varia session is, as in Sessions; Kill Process is not offered for Varia's own pools. |
| Connection ID | `connectionId` | text | — | Never | sys.dm_exec_requests.connection_id; binds plan peeks against session reuse. |

### Wait categories (`waitCategories`)

Probe `activity.resources`; key `categoryId`; at most 24 rows. Default order: Wait Time (ms/sec) descending.

| Column | Id | Type | Unit | Shown | Notes |
| --- | --- | --- | --- | --- | --- |
| Wait Category | `category` | text | — | Yes | Query Store's documented categories plus Varia's benign list, so every wait type counts. |
| Wait Time (ms/sec) | `waitRate` | decimal | ms/s | Yes | Wait time less signal wait, per second over the interval. |
| Signal Wait (ms/sec) | `signalRate` | decimal | ms/s | Yes | Time runnable tasks waited for a CPU, per second. |
| 1-Minute Average (ms/sec) | `minuteAverage` | decimal | ms/s | Yes | The mean of the last 60 s. |
| Average Waiter Count | `averageWaiters` | decimal | count | Yes | Wait time per second divided by 1,000. |
| Current Waiters | `currentWaiters` | int | count | Yes | Tasks waiting in the category now. |
| Cumulative Wait Time (sec) | `cumulativeSeconds` | decimal | s | Yes | Wait time less signal wait since SQL Server started or the statistics were cleared. |
| Top Wait Type | `topWaitType` | text | — | Yes | The category's largest wait type in the interval. |
| Category ID | `categoryId` | text | — | Never | The category's id in this catalogue, which keys the row and its series. |

### Wait types (`waitTypes`)

Probe `activity.resources`; key `waitType`; at most 2,000 rows. Default order: Wait Time (ms/sec) descending.

| Column | Id | Type | Unit | Shown | Notes |
| --- | --- | --- | --- | --- | --- |
| Wait Type | `waitType` | text | — | Yes | Types with time in the interval or a task waiting now; on a sample with no rate (the first, or after a restart or a clear), every type with time since SQL Server started. |
| Category | `category` | text | — | Yes | Its wait category. |
| Wait Time (ms/sec) | `waitRate` | decimal | ms/s | Yes | Wait time less signal wait, per second. |
| Signal (ms/sec) | `signalRate` | decimal | ms/s | Yes | Signal wait per second. |
| Waits/sec | `waitsRate` | decimal | /s | Yes | Waits that ended per second. |
| Average Wait (ms) | `averageWaitMs` | decimal | ms | Yes | Wait time (signal wait included) per wait that ended in the interval. |
| Max Wait (ms) | `maxWaitMs` | bigint | ms | Yes | The longest wait since SQL Server started. |
| Current Waiters | `currentWaiters` | int | count | Yes | Tasks waiting on it now. |
| Cumulative (sec) | `cumulativeSeconds` | decimal | s | Yes | Wait time less signal wait since SQL Server started or the statistics were cleared. |
| Benign | `benign` | bool | — | Yes | A wait for work: on Varia's benign list or in Query Store's Idle category. It never counts in Waiting Tasks, and Hide Benign Waits hides it. |

### Data File I/O (`files`)

Probe `activity.resources`; key `databaseId`, `fileId`; at most 10,000 rows. Default order: MB/sec Total descending. Row tones: latencyWarning (warning), latencyError (error).

| Column | Id | Type | Unit | Shown | Notes |
| --- | --- | --- | --- | --- | --- |
| Database ID | `databaseId` | int | id |  | database_id. |
| File ID | `fileId` | int | id |  | file_id. |
| Database | `database` | text | — | Yes | The database's name, else "database 7" (names need VIEW ANY DEFINITION). |
| File | `file` | text | — | Yes | The logical file name, else "file 2". |
| Type | `type` | text | — | Yes | Rows, Log, FILESTREAM or Full-text. |
| File Name | `fileName` | text | — | Yes | physical_name. |
| MB/sec Read | `readMbRate` | decimal | MB/s | Yes | Bytes read per second, in MB. |
| MB/sec Written | `writeMbRate` | decimal | MB/s | Yes | Bytes written per second, in MB. |
| MB/sec Total | `totalMbRate` | decimal | MB/s |  | Read and written per second, in MB: the default order. |
| Reads/sec | `readsRate` | decimal | /s | Yes | Reads per second. |
| Writes/sec | `writesRate` | decimal | /s | Yes | Writes per second. |
| Read Latency (ms) | `readLatencyMs` | decimal | ms | Yes | Read stall per read in the interval (blank with no reads). |
| Write Latency (ms) | `writeLatencyMs` | decimal | ms | Yes | Write stall per write in the interval (blank with no writes). |
| Response Time (ms) | `responseTimeMs` | decimal | ms | Yes | Stall per I/O, reads and writes together, in the interval; the latency columns keep them apart. |
| Throttled (ms/s) | `throttledRate` | decimal | ms/s |  | Resource Governor I/O queueing per second. |
| Size (MB) | `sizeMb` | decimal | MB | Yes | size_on_disk_bytes, in MB. |

### Recent Expensive Queries (`recentQueries`)

The first list stays visible for one full query statistics interval, including after you resume sampling.

Probe `activity.queries`; key `queryHash`; at most 200 rows. Default order: CPU (ms/sec) descending.

| Column | Id | Type | Unit | Shown | Notes |
| --- | --- | --- | --- | --- | --- |
| Query | `query` | text | — | Yes | A statement of the group (its most recent execution), 4,000 characters. |
| Executions/min | `executionsPerMinute` | decimal | /min | Yes | Executions per minute over the sample window. |
| CPU (ms/sec) | `cpuRate` | decimal | ms/s | Yes | Worker time per second over the sample window. |
| Avg CPU (ms) | `avgCpuMs` | decimal | ms | Yes | Worker time per execution. |
| Physical Reads/sec | `physicalReadsRate` | decimal | /s | Yes | Per second over the sample window. |
| Logical Reads/sec | `logicalReadsRate` | decimal | /s | Yes | Per second over the sample window. |
| Logical Writes/sec | `logicalWritesRate` | decimal | /s | Yes | Per second over the sample window. |
| Average Duration (ms) | `averageDurationMs` | decimal | ms | Yes | Elapsed time per execution in the sample window. |
| Max Duration (ms) | `maxDurationMs` | decimal | ms | Yes | The longest execution of the group's plans the monitor has seen, since each was cached. |
| Rows/Execution | `rowsPerExecution` | decimal | count | Yes | Rows per execution. |
| Avg Grant (KB) | `avgGrantKb` | decimal | KB |  | Memory grant per execution. |
| Spills | `spills` | bigint | count |  | Pages spilled in the window. Needs `totalSpills`. |
| Plan Count | `planCount` | int | count | Yes | Distinct plans (query_plan_hash) of the group seen since sampling started or resumed, idle ones included. |
| Database | `database` | text | — | Yes | The plan's database. |
| Last Execution | `lastExecution` | datetime | — | Yes | The group's latest execution (server time). |
| Cached Since | `cachedSince` | datetime | — |  | The creation time of the oldest plan of the group the monitor has seen. |
| Query Hash | `queryHash` | text | — |  | query_hash, which groups the statements. |

The stats statement reads the plan cache's statements whose last execution ended since the previous sample (its start
plus its elapsed time, so a statement that ran longer than a window is read when it ends), newest end first, at most
`queryStatsRows`. Each statement (sql_handle, plan_handle and offsets) keeps its totals between samples, at most 20,000
statements, the one seen least recently dropped first; a row's values are the changes since those totals, summed per
query_hash, so a sum never depends on which rows a window happens to include. Rates span the window since the previous
sample on the probe's clock. A plan cached since the previous sample counts whole; any other statement new to the kept
totals counts its last execution (the `last_*` columns), which ended in the window, and so does one whose totals were
kept before a sample cut at `queryStatsRows`, which may have missed a run; its next runs count from the totals kept then.
The rows are the groups that ran in the window, most CPU first, at most 200. Plan Count, Max Duration and Cached Since
come from every kept statement of the group, not only those that ran in the window. A first sample (and the first after
Resume, a restart, a reconnect, a sample that timed out after its totals moved on, or the server's local time stepping
back, as when daylight saving ends) has no window: it shows the groups that ran in the last 10
minutes, by their plans' total CPU, with the rates blank and the per-execution columns from the plans' totals. Statement
text and database come from a cache of 2,000 texts, read for the shown rows that lack one, 50 per statement and
4 statements per sample, most expensive first; until its text arrives a row says "Loading text…", which the
filter box does not match. A text SQL Server no longer has, or one the login may not read, stays blank.

Varia's own queries are left out unless **Varia's Own** is on. The server's query statistics do not name the program, so
the SQL Varia runs by itself (this monitor and the other live views, Object Explorer, search and IntelliSense, Query Store,
deadlocks and the SSIS Catalog) starts with the comment `/* Varia SQL Manager */`, which the text statement looks for. A query
is Varia's own when a text of it has the comment and no text read of it lacks it. They are left out before the list is cut to
its rows, and the switch acts on the last sample at once. Some still show: a query until its text is read, the statements
inside a system procedure that Varia calls, what an older version of Varia ran, and what you asked for, such as a script or
an object action. SQL in your query tabs always shows.

### TempDB Files (`tempdbSpace`)

Probe `activity.memory`; key `fileId`; at most 256 rows. Default order: Total (MB) descending.

| Column | Id | Type | Unit | Shown | Notes |
| --- | --- | --- | --- | --- | --- |
| File ID | `fileId` | int | id | Yes | TempDB data file id (tempdb.sys.dm_db_file_space_usage). |
| File | `fileName` | text | — | Yes | Logical TempDB data file name, else "file N" without VIEW ANY DEFINITION. |
| Total (MB) | `totalMb` | decimal | MB | Yes | Total TempDB data file size (allocated and unallocated extents), in MB. |
| Allocated (MB) | `allocatedMb` | decimal | MB | Yes | Allocated extent space in the file, in MB. |
| User Objects (MB) | `userObjectsMb` | decimal | MB | Yes | Space reserved or used by user objects (temp tables, table variables), in MB. |
| Internal Objects (MB) | `internalObjectsMb` | decimal | MB | Yes | Space reserved or used by internal objects (sorts, hashes, spools, worktables), in MB. |
| Version Store (MB) | `versionStoreMb` | decimal | MB | Yes | Space reserved or used by the row version store (RCSI, snapshot isolation, triggers, online index builds), in MB. |
| Free (MB) | `freeMb` | decimal | MB | Yes | Unallocated extent space in the file, in MB. |
| Used (%) | `usedPercent` | decimal | % | Yes | Percentage of total file space currently allocated. |

### TempDB Sessions (`tempdbSessions`)

Probe `activity.memory`; key `sessionId`; at most 200 rows. Default order: Net TempDB (MB) descending.

| Column | Id | Type | Unit | Shown | Notes |
| --- | --- | --- | --- | --- | --- |
| Session ID | `sessionId` | int | id | Yes | session_id holding TempDB space (tempdb.sys.dm_db_session_space_usage and tempdb.sys.dm_db_task_space_usage). |
| Login | `login` | text | — | Yes | login_name. |
| Database | `database` | text | — | Yes | The session's database. |
| Status | `status` | text | — | Yes | The session's status. |
| Net TempDB (MB) | `netMb` | decimal | MB | Yes | Net TempDB space currently held by the session and its active tasks, in MB. |
| User Objects (MB) | `userObjectsMb` | decimal | MB | Yes | Net TempDB user-object space (session plus active tasks), in MB. |
| Internal Objects (MB) | `internalObjectsMb` | decimal | MB | Yes | Net TempDB internal-object space (session plus active tasks), in MB. |
| Session Alloc (MB) | `sessionAllocMb` | decimal | MB |  | Cumulative TempDB space allocated by the session's finished tasks, in MB. |
| Task Alloc (MB) | `taskAllocMb` | decimal | MB |  | TempDB space allocated by the session's active tasks, in MB. |
| Host Name | `hostName` | text | — | Yes | host_name. |
| Application | `application` | text | — | Yes | program_name. |

### Memory Clerks (`memoryClerks`)

Probe `activity.memory`; key `type`; at most 30 rows. Default order: Pages (MB) descending.

| Column | Id | Type | Unit | Shown | Notes |
| --- | --- | --- | --- | --- | --- |
| Memory Clerk | `type` | text | — | Yes | sys.dm_os_memory_clerks.type, aggregated across NUMA memory nodes (excluding DAC node 64; top 30 by page memory). |
| Pages (MB) | `pagesMb` | decimal | MB | Yes | Total page allocator memory used by the clerk, in MB. |
| Share (%) | `sharePercent` | decimal | % | Yes | Share of the top memory clerks' total page memory. |
| VM Committed (MB) | `vmCommittedMb` | decimal | MB | Yes | Virtual memory committed by the clerk, in MB. |
| VM Reserved (MB) | `vmReservedMb` | decimal | MB |  | Virtual memory reserved by the clerk, in MB. |
| AWE (MB) | `aweMb` | decimal | MB |  | AWE / locked-pages memory allocated by the clerk, in MB. |
| Shared Committed (MB) | `sharedCommittedMb` | decimal | MB |  | Shared memory committed by the clerk, in MB. |
| Nodes | `nodes` | int | count | Yes | Distinct NUMA memory nodes (memory_node_id, excluding DAC node 64) reporting this clerk. |

## Filters

Filters run in the backend over the sample; the SQL never changes.

| View | Id | Shows |
| --- | --- | --- |
| All | `all` | Every session the toggles allow. |
| Active | `active` | Sessions with a request. |
| Blocked | `blocked` | Sessions waiting on another session (a wait on a negative id, such as a latch owner, is not one). |
| Blocking | `blocking` | Sessions another session waits on. |
| Idle in transaction | `idleOpenTransaction` | Sessions with no request and an open transaction: the classic forgotten transaction. |
| Rolling back | `rollingBack` | Sessions rolling back after KILL. |

Toggles: System sessions (`activityMonitor.showSystemSessions`, off by default), Varia's Own (`activityMonitor.showVariaSessions`, off by default). The filter box matches
case-insensitively against Login, Database, Application, Agent Job, Host Name, Command, Wait Type, Status.
Header funnels (or Alt+Down in a cell) list each value with its count, and (Blanks), with the results grid's action list, for Login, Database, Application, Host Name, Wait Type, Command, Status.
Several values in one column match any of them; filters on several columns must all match.
Recent Expensive Queries has Varia's Own too (off by default).
Resource Waits has Hide Benign Waits (on by default), which leaves out benign wait types and the Idle category.

| Data File I/O view | Id | Shows |
| --- | --- | --- |
| All | `all` | Every file. |
| Rows | `rows` | Data files (Rows). Without VIEW ANY DEFINITION the server hides file types, so this shows none. |
| Log | `log` | Log files. Without VIEW ANY DEFINITION the server hides file types, so this shows none. |
| Over threshold | `overThreshold` | Files whose read or write latency in the interval reached the warning threshold. |

Data File I/O tones a row warning when its read or write latency reaches 20 ms and error from 50 ms; the files filter carries the
`activityMonitor.fileLatency*` settings in their place (1 to 10,000 ms). An error threshold below the warning one acts as the warning one.

Recent Expensive Queries ranks by CPU, Duration, Logical Reads, Physical Reads, Writes, Executions, each a sort that reorders the last sample's rows at once and every later sample the same way, in memory (no extra SQL).

## Blocking

The chain is built from `sys.dm_os_waiting_tasks` (task-level waits, a parallel query's waits on itself left out), plus a
request's `blocking_session_id` where no task wait names it. Each session appears once, however many
sessions it blocks. A session waiting on several sessions hangs under the one it has waited on longest. A lead blocker
blocks someone and waits on no one; an idle session holding a transaction is a lead blocker too, with its open
transactions from `sys.dm_exec_sessions`. A cycle (a deadlock SQL Server has not resolved yet) is cut at its
lowest session id, and its sessions are marked. Chains deeper than 32 or longer than 2,000 rows are cut and marked truncated.

A wait on a negative id (below) is not a wait on a session: Sessions shows its meaning in Blocked By, but the session
is not counted as blocked (the Blocked Sessions tile and the Blocking badge count waits on sessions only), is a Blocking
row only when it blocks someone, and a lead blocker waiting on a latch stays the head of its chain.

| Blocking session id | Shown as |
| --- | --- |
| -2 | Orphaned DTC |
| -3 | Deferred recovery |
| -4 | Latch owner unknown |
| -5 | Latch owner not tracked |

## Wait categories

Waiting Tasks and Resource Waits count time while a task is still waiting. Each sample adds the elapsed time
of current waits to the completed wait totals by type, then subtracts the preceding sample and signal time.
When a wait ends, its time moves to the completed total so the chart does not count it again. Cumulative time
and average duration use the server’s completed wait counters.

Query Store's documented categories ([sys.query_store_wait_stats](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-query-store-wait-stats-transact-sql)),
matched in this order: Varia's benign list (counted in Idle), Query Store's exceptions and exact names, then prefixes in
the table's order. Anything else is Unknown, which is shown, never dropped, so every wait type counts. THREADPOOL
(Worker Thread), CXPACKET and CXCONSUMER (Parallelism) and SOS_SCHEDULER_YIELD (CPU) are shown.

A wait type is benign when it is on Varia's benign list or in the Idle category: a thread waiting for work. Benign
waits never count in Waiting Tasks and are never charted, and Hide Benign Waits hides them; every other type counts,
Unknown ones too.

| Value | Category | Id | Wait types |
| --- | --- | --- | --- |
| 0 | Unknown | `unknown` | (anything not matched) |
| 1 | CPU | `cpu` | `SOS_SCHEDULER_YIELD` |
| 2 | Worker Thread | `workerThread` | `THREADPOOL` |
| 3 | Lock | `lock` | `LCK_M_%` |
| 4 | Latch | `latch` | `LATCH_%` |
| 5 | Buffer Latch | `bufferLatch` | `PAGELATCH_%` |
| 6 | Buffer IO | `bufferIo` | `PAGEIOLATCH_%` |
| 7 | Compilation | `compilation` | `RESOURCE_SEMAPHORE_QUERY_COMPILE` |
| 8 | SQL CLR | `sqlClr` | `CLR%`, `SQLCLR%` |
| 9 | Mirroring | `mirroring` | `DBMIRROR%` |
| 10 | Transaction | `transaction` | `TRANSACTION_MUTEX`, `XACT%`, `DTC%`, `TRAN_MARKLATCH_%`, `MSQL_XACT_%` |
| 11 | Idle | `idle` | `LAZYWRITER_SLEEP`, `SQLTRACE_BUFFER_FLUSH`, `SQLTRACE_INCREMENTAL_FLUSH_SLEEP`, `SQLTRACE_WAIT_ENTRIES`, `FT_IFTS_SCHEDULER_IDLE_WAIT`, `XE_DISPATCHER_WAIT`, `REQUEST_FOR_DEADLOCK_SEARCH`, `LOGMGR_QUEUE`, `ONDEMAND_TASK_QUEUE`, `CHECKPOINT_QUEUE`, `XE_TIMER_EVENT`, `SLEEP_%` |
| 12 | Preemptive | `preemptive` | `PREEMPTIVE_%` |
| 13 | Service Broker | `serviceBroker` | `BROKER_%` |
| 14 | Tran Log IO | `tranLogIo` | `LOGMGR`, `LOGBUFFER`, `LOGMGR_RESERVE_APPEND`, `LOGMGR_FLUSH`, `LOGMGR_PMM_LOG`, `CHKPT`, `WRITELOG` |
| 15 | Network IO | `networkIo` | `ASYNC_NETWORK_IO`, `NET_WAITFOR_PACKET`, `PROXY_NETWORK_IO`, `EXTERNAL_SCRIPT_NETWORK_IO` |
| 16 | Parallelism | `parallelism` | `CXCONSUMER`, `CXPACKET`, `CXSYNC_CONSUMER`, `CXSYNC_PORT`, `EXCHANGE`, `HT%`, `BMP%`, `BP%` |
| 17 | Memory | `memory` | `RESOURCE_SEMAPHORE`, `CMEMTHREAD`, `CMEMPARTITIONED`, `EE_PMOLOCK`, `MEMORY_ALLOCATION_EXT`, `RESERVED_MEMORY_ALLOCATION_EXT`, `MEMORY_GRANT_UPDATE` |
| 18 | User Wait | `userWait` | `WAITFOR`, `WAIT_FOR_RESULTS`, `BROKER_RECEIVE_WAITFOR` |
| 19 | Tracing | `tracing` | `TRACEWRITE`, `SQLTRACE_LOCK`, `SQLTRACE_FILE_BUFFER`, `SQLTRACE_FILE_WRITE_IO_COMPLETION`, `SQLTRACE_FILE_READ_IO_COMPLETION`, `SQLTRACE_PENDING_BUFFER_WRITERS`, `SQLTRACE_SHUTDOWN`, `QUERY_TRACEOUT`, `TRACE_EVTNOTIFF` |
| 20 | Full Text Search | `fullTextSearch` | `FT_RESTART_CRAWL`, `FULLTEXT GATHERER`, `MSSEARCH`, `FT_METADATA_MUTEX`, `FT_IFTSHC_MUTEX`, `FT_IFTSISM_MUTEX`, `FT_IFTS_RWLOCK`, `FT_COMPROWSET_RWLOCK`, `FT_MASTER_MERGE`, `FT_PROPERTYLIST_CACHE`, `FT_MASTER_MERGE_COORDINATOR`, `PWAIT_RESOURCE_SEMAPHORE_FT_PARALLEL_QUERY_SYNC` |
| 21 | Other Disk IO | `otherDiskIo` | `ASYNC_IO_COMPLETION`, `IO_COMPLETION`, `BACKUPIO`, `WRITE_COMPLETION`, `IO_QUEUE_LIMIT`, `IO_RETRY` |
| 22 | Replication | `replication` | `REPLICA_WRITES`, `FCB_REPLICA_WRITE`, `FCB_REPLICA_READ`, `PWAIT_HADRSIM`, `SE_REPL_%`, `REPL_%`, `HADR_%`, `PWAIT_HADR_%` |
| 23 | Log Rate Governor | `logRateGovernor` | `LOG_RATE_GOVERNOR`, `POOL_LOG_RATE_GOVERNOR`, `HADR_THROTTLE_LOG_RATE_GOVERNOR`, `INSTANCE_LOG_RATE_GOVERNOR`, `RBIO_RG_%` |

Exceptions:

| Wait type | Category | Why |
| --- | --- | --- |
| `BROKER_RECEIVE_WAITFOR` | User Wait | Not Service Broker: a RECEIVE waiting for messages. |
| `HADR_THROTTLE_LOG_RATE_GOVERNOR` | Log Rate Governor | Not Replication: log rate governance. |

Varia's benign list:

| Wait type | Why it is benign |
| --- | --- |
| `AZURE_IMDS_VERSIONS` | SQL Server 2022 and later asking the Azure instance metadata service at startup. |
| `BROKER_EVENTHANDLER` | Service Broker's event handler waiting for work. |
| `BROKER_TASK_STOP` | An idle Service Broker task waiting to stop. |
| `BROKER_TO_FLUSH` | Service Broker's lazy flush of transmission objects. |
| `BROKER_TRANSMITTER` | Service Broker's transmitter waiting for messages to send. |
| `CLR_AUTO_EVENT` | A CLR background task waiting on an event. |
| `CLR_MANUAL_EVENT` | A CLR background task waiting on an event. |
| `CLR_SEMAPHORE` | A CLR background task waiting for work. |
| `DBMIRRORING_CMD` | Mirroring waiting for log records to flush. |
| `DBMIRROR_DBM_EVENT` | Database mirroring waiting for an event. |
| `DBMIRROR_EVENTS_QUEUE` | Database mirroring waiting for events to process. |
| `DBMIRROR_WORKER_QUEUE` | A mirroring worker waiting for work. |
| `DIRTY_PAGE_POLL` | The recovery writer polling for dirty pages. |
| `DISPATCHER_QUEUE_SEMAPHORE` | A dispatcher pool thread waiting for work. |
| `FSAGENT` | The FILESTREAM file I/O agent waiting for work. |
| `HADR_CLUSAPI_CALL` | An availability group thread waiting on the cluster API. |
| `HADR_FILESTREAM_IOMGR_IOCOMPLETION` | The FILESTREAM I/O manager waiting for I/O completions. |
| `HADR_LOGCAPTURE_WAIT` | Availability group log capture waiting for log to send. |
| `HADR_NOTIFICATION_DEQUEUE` | An availability group task waiting for notifications. |
| `HADR_TIMER_TASK` | An availability group timer task. |
| `HADR_WORK_QUEUE` | An availability group worker waiting for work. |
| `KSOURCE_WAKEUP` | The service control task waiting for requests. |
| `PARALLEL_REDO_DRAIN_WORKER` | Parallel redo waiting on a secondary replica. |
| `PARALLEL_REDO_LOG_CACHE` | Parallel redo waiting on a secondary replica. |
| `PARALLEL_REDO_TRAN_LIST` | Parallel redo waiting on a secondary replica. |
| `PARALLEL_REDO_WORKER_SYNC` | Parallel redo waiting on a secondary replica. |
| `PARALLEL_REDO_WORKER_WAIT_WORK` | A parallel redo worker waiting for log to redo. |
| `POPULATE_LOCK_ORDINALS` | A background task waiting to populate lock ordinals. |
| `PREEMPTIVE_XE_GETTARGETSTATE` | Extended Events reading a target's state. |
| `PVS_PREALLOCATE` | A persisted version store worker waiting to preallocate space. |
| `PWAIT_ALL_COMPONENTS_INITIALIZED` | Startup waiting for its components. |
| `PWAIT_DIRECTLOGCONSUMER_GETNEXT` | A log consumer waiting for log records. |
| `PWAIT_EXTENSIBILITY_CLEANUP_TASK` | The external scripts cleanup task. |
| `QDS_ASYNC_QUEUE` | Query Store's background queue waiting for work. |
| `QDS_CLEANUP_STALE_QUERIES_TASK_MAIN_LOOP_SLEEP` | Query Store's cleanup task sleeping. |
| `QDS_PERSIST_TASK_MAIN_LOOP_SLEEP` | Query Store's flush task sleeping. |
| `QDS_SHUTDOWN_QUEUE` | Query Store's shutdown queue. |
| `REDO_THREAD_PENDING_WORK` | A redo thread waiting for log to redo. |
| `SERVER_IDLE_CHECK` | The idle server check. |
| `SOS_WORK_DISPATCHER` | A dispatcher pool thread waiting for work; the largest wait on an idle SQL Server 2019 or later. |
| `SP_SERVER_DIAGNOSTICS_SLEEP` | sp_server_diagnostics sleeping between reports. |
| `UCS_SESSION_REGISTRATION` | A unified communication stack session waiting to register. |
| `VDI_CLIENT_OTHER` | A virtual device interface thread waiting for work (seeding). |
| `WAIT_XTP_CKPT_CLOSE` | In-Memory OLTP waiting for a checkpoint to close. |
| `WAIT_XTP_HOST_WAIT` | An In-Memory OLTP background task waiting. |
| `WAIT_XTP_OFFLINE_CKPT_NEW_LOG` | The In-Memory OLTP offline checkpoint waiting for new log. |
| `WAIT_XTP_RECOVERY` | In-Memory OLTP recovery of a database. |
| `XE_DISPATCHER_JOIN` | An Extended Events dispatcher thread waiting. |
| `XE_LIVE_TARGET_TVF` | An Extended Events live target waiting for events. |
| `XTP_PREEMPTIVE_TASK` | An In-Memory OLTP background task waiting for work. |

## Varia's own sessions

A session whose host process is the backend, whose host name is the workstation its connections send (the Workstation ID,
else this machine's name) and whose program name is a connection's Application Name plus one of these suffixes may be
Varia's: a client sets all three at login, so a pool session must also be one whose session id Varia's own pooled or
Object Actions connection to that server was given when it opened, and that it may still hold: an Object Actions
session's until its connection closes, a pool session's while a connection holds it and for 10 minutes after the last
closes, past the 4 to 8 minutes SqlClient keeps an idle pooled connection (SQL Server gives a freed id to the next
client). SqlClient lets the login of a cancelled pooled open finish and keeps its session in the pool, so Varia takes that
session once to record its id and gives it back (`SqlService.RecordLeftover`).
A session that only claims them, under any other id, shows as itself. The ledger can be wrong for a while:
SqlClient's idle connection resiliency, which the Object Explorer and Scripting pools keep, can give a held connection a
new session id without opening it again, so that session shows as itself and its old id, which SQL Server may give to
another client, still counts. That only labels; ending a session (`VariaSessions.Protected`, for Kill) refuses every
session that may be Varia's: the monitor's, one whose id the ledger names, and one that claims a pool's process,
machine and program name under any id.
Pool sessions show only with Varia's Own on. "Query tab" marks a plain-name session of this process, never hidden: a
query tab, which the document names by the tab that holds its session id, or a pooled connection of the Connect
dialog's database list or a column list, which no tab holds and which shows as "Query tab".

| Suffix | Kind | Label |
| --- | --- | --- |
| (none) | Query tab | Query tab |
| " - Object Explorer" | Pool | Varia Object Explorer |
| " - Scripting" | Pool | Varia Scripting |
| " - Object Search" | Pool | Varia Object Search |
| " - Query Store" | Pool | Varia Query Store |
| " - Object Actions" | Pool | Varia Object Actions |
| " - Activity Monitor" | Pool | Varia Activity Monitor |
| " - Integration Services" | Pool | Varia Integration Services |
| " - Integration Services Actions" | Pool | Varia Integration Services Actions |

## Servers and permissions

| Server | EngineEdition | Available |
| --- | --- | --- |
| SQL Server (Windows, Linux and containers) | 1, 2, 3, 4 | Yes |
| Azure SQL Managed Instance | 8 | Yes |
| Azure SQL Database | 5 | Later |

Its SQL is written for SQL Server 2016 (band 13) to SQL Server 2025 (band 17); Managed Instance uses the
catalog it has, not the version it reports. Any other server opens the document with "Activity Monitor isn't available for this kind of server."

Showing other sessions and server activity needs VIEW SERVER STATE (SQL Server 2019 and earlier, Managed Instance) or
VIEW SERVER PERFORMANCE STATE (SQL Server 2022 and later), named by the version the server reports, as the capability
probe checks it; a Managed Instance is asked for VIEW SERVER STATE even where it has the newer permission. Without it
the monitor still opens, shows the login's own
session, and offers the GRANT statement to copy (never runs it). File names need VIEW ANY DEFINITION; without it Data
File I/O shows ids. Kill Process needs ALTER ANY CONNECTION (sysadmin or processadmin), and server state to see the
session it checks (below).

## Session actions

Details and Kill Process act on a row of Sessions, Blocking or Active Expensive Queries. Both name the session by its id
and its login time (`2026-10-22T06:50:12.347`: server local time, as `sys.dm_exec_sessions` has it, within `datetime`'s
range), because SQL Server reuses session ids. Blocking and Active Expensive Queries carry the session's login time, host
process id and Varia label (and Active Expensive Queries its login, host and open transactions) as hidden columns for them;
Active Expensive Queries reads them with the request, so a session id reused between statements never names another session.
A row whose session left the sample before it was read names no session, and neither action acts on it. A sample that
arrives while the row is read does not change which session it names.

Right-click a row: **Details…**, **Kill Process…**, **View Live Plan** and **View Cached Plan** head Query Output's menu in those three panes, and the palette has
**Session Details…**, **Kill Process…**, **View Live Plan** and **View Cached Plan**, which act on the row the menu was opened on, else the focused grid's active
row, else the active row of the session pane focused last. They need a picked cell or row: while a whole column or everything is selected they are off, and so are the
plan buttons, until you pick a row. Right-clicking a row picks it. A column header's menu has no session commands. None has a key.

**Plan Peek** (`activity.sessionPlan`) fetches either the live execution plan (`sys.dm_exec_query_statistics_xml`) or the cached plan
(`sys.dm_exec_query_plan` with automatic `sys.dm_exec_text_query_plan` fallback for deeply nested XML) for a running request, binding
(`session_id`, `request_id`, `connection_id`) alongside `login_time` and `start_time` to guard against session reuse.
Showplan XML is streamed in a single pass, capped at 16,711,680 UTF-8 bytes (16 MiB minus wire headroom), and opens directly in Varia's Execution Plan viewer
with the connection and database context preserved. Live execution plans require SQL Server 2016 SP1 or later (SQL Server 2016 RTM returns `unavailable` pointing to View Cached Plan); on SQL Server 2016 SP1 and 2017, lightweight query profiling requires trace flag 7412 or `query_thread_profile` (enabled by default from SQL Server 2019).

**TempDB & Memory** (`activity.memory`) runs as the fifth probe of the monitor's one live subscription and pauses whenever the pane is hidden or showing the Buffer Pool sub-view.
It explicitly queries `tempdb.sys.dm_db_file_space_usage`, active net TempDB holders from `tempdb.sys.dm_db_session_space_usage` and `tempdb.sys.dm_db_task_space_usage`, and
the top 30 `sys.dm_os_memory_clerks` rows (counting distinct NUMA nodes, excluding DAC node 64), and is gated off on Azure SQL Database. Buffer pool breakdown
(`sys.dm_os_buffer_descriptors`) is never polled on a live timer: it runs strictly on explicit user demand via `activity.bufferPoolSnapshot` with `OPTION (MAXDOP 1)`
within 60 s, returning up to 200 databases while computing pool-wide totals and shares across every cached database in the same scan.
**Capture Buffer Pool Snapshot…** asks first, in a dialog. The question reads the live `MEMORYCLERK_SQLBUFFERPOOL` size when available to estimate scan duration (~700k descriptors/s or ~5.3 GiB/s on an idle box, covering roughly 320 GiB within 60 s on an idle server and less under load); very large buffer pools may still hit the budget, and the scan holds one of the two per-connection live gates while running (cancellable at any time).

The Details flyout is a nonmodal panel over the right side of the monitor, which keeps its size and keeps sampling: the session's identity and state, its
current statement, batch and last batch, its waits, transactions and tempdb usage, and its locks on Load locks. Waits,
Transactions and Locks are card grids: select cells or press Ctrl+A, then Ctrl+C or Ctrl+Shift+C to copy them with their
headers, as from a results grid; counts sort by value. Refresh reads it again, Copy copies every section as text, and Close (or Escape anywhere in the monitor) cancels a read still running and returns to the session's row. Tab passes over the controls it covers. A section that
could not be read says why while the others show; a session that ended, or whose id now belongs to another session,
says so in place of its sections.

Kill Process asks first. The confirm names the session, its login, host and open transactions, and warns that an open
transaction rolls back, which can take as long as the work it undoes; Cancel has focus, so Enter never ends a session.
Kill is disabled, with the reason, when the sessions probe says the login lacks ALTER ANY CONNECTION (`canKill` 0), and
Kill Process is never offered for one of Varia's own pool sessions. What the backend answers is a notification,
one sentence per outcome (below); after a kill the monitor samples again at once.

**Details** (`activity.details`) reads the session on the monitor's pool (" - Activity Monitor", READ UNCOMMITTED,
LOCK_TIMEOUT 1000) under the live gates, within 10 s in all: a lock wait answers BLOCKED and the budget TIMEOUT, as
values; when the live views hold every gate for the whole budget it answers BUSY. It checks visibility and identity in `sys.dm_exec_sessions` alone before joining other DMVs. When no session has the id it answers `ended` (also when the login cannot see other
sessions), and when another session has it (its login time differs) `changed`, reading nothing more. The richer session read checks the identity again, and every later section reads only while the id still has that login time, so an id reused meanwhile reads nothing rather than another session's rows. Every other section
is a statement of its own, so a permission or a lock that stops one leaves the rest. The flyout shows each text's first
65,536 characters; asked for one text by name (`statement`, `batch`, `inputBuffer`), Details returns only that
text, whole up to 1,000,000 characters, for Open in Query Editor. Closing the flyout cancels the read (an attention
ends it in SQL Server).

| Section | Id | Reads |
| --- | --- | --- |
| Identity and Now | `session` | sys.dm_exec_sessions with sys.dm_exec_connections and its requests (a blocked one, else the lowest, gives the request columns; CPU and reads add them all) |
| Current statement | `statement` | sys.dm_exec_sql_text of that request, cut at its statement offsets |
| Batch | `batch` | sys.dm_exec_sql_text of that request, whole |
| Last batch | `inputBuffer` | sys.dm_exec_input_buffer: the event type, its parameter count and its text |
| Session waits | `waits` | sys.dm_exec_session_wait_stats, the 20 largest by wait time |
| Transactions | `transactions` | sys.dm_tran_session_transactions with sys.dm_tran_active_transactions and sys.dm_tran_database_transactions, one row per transaction and database |
| tempdb usage | `tempdb` | sys.dm_db_session_space_usage and sys.dm_db_task_space_usage: pages its objects and its work hold now |
| Locks | `locks` | sys.dm_tran_locks grouped by resource type, database, mode and status; only when asked (Load locks), as it is costly |

**Kill Process** (`activity.kill`, up to 64 sessions) runs on the object actions' own connection, so `sp_who2` shows the
kill as a session of the connection's program name plus " - Object Actions": unpooled, never retried, with LOCK_TIMEOUT
10000. For each session in order, one batch checks that the id is not its own session's, that the session exists, is a
user session, still has the login time and host process id the row showed, and is not one of this window's pool
sessions (those of every connection in the window, whatever Application Name each set); only then does it run KILL,
built on the server from the session id (an int parameter), never from text. One Kill runs at a time per connection and
two in the window; another waits up to 5 seconds, then answers BUSY. A request has 25 s in all; sessions not tried by then
are left alone and the answer says so. Rollback progress needs
no polling: Sessions shows "rolling back n %" from the session's own request. Kill's checks need server state to see
the session too: without it every other session answers `ended`, and nothing is killed.

| Outcome | Meaning |
| --- | --- |
| `killed` | SQL Server accepted KILL. An open transaction rolls back, which can take as long as the work it undoes; Sessions shows its progress. |
| `ended` | No session has that id any more. Nothing was killed. |
| `changed` | The id now belongs to another session (its login time or host process id differs). Nothing was killed. |
| `own` | The session Kill itself runs on. Nothing was killed. |
| `system` | A SQL Server system session: only user sessions can be killed. Nothing was killed. |
| `varia` | One of this window's own pool sessions (Object Explorer, Scripting, Object Search, Query Store, Object Actions, Activity Monitor or Integration Services). Nothing was killed. |
| `denied` | The login lacks ALTER ANY CONNECTION (sysadmin or processadmin). Nothing was killed. |
| `failed` | Another error, which the message gives; when the connection broke during KILL, whether the session ended is unknown. |

## SQL Server Agent jobs

SQL Server Agent runs a T-SQL job step under a program name that names the job only by its id: `SQLAgent - TSQL JobStep
(Job 0x8A1B… : Step 2)`. Sessions and Blocking show an **Agent Job** column beside Application that names it: "Nightly, step 2
(Load)", the job's name, the step and the step's name. Active Expensive Queries carries the column hidden (with the session's
Application), so its rows act on jobs too, and the filter box matches the job's words in Sessions and Blocking. Agent's own
threads (Generic Refresher, Job invocation engine, Email Logger, …) run no job step and show none.

The job id is the job_id's 16 bytes in hex, in the order SQL Server stores a uniqueidentifier; the backend decodes it and reads
the names after each sessions sample, only for jobs it does not keep: one read of 16 job ids at most from
`msdb.dbo.sysjobs_view` (which shows each login the jobs its Agent role may see) and one of as many job and step pairs from
`msdb.dbo.sysjobsteps` (sysadmin only; an Agent role gets the job's name without its steps), on the monitor's pool with its
prologue, constant text with every id a parameter, checked by the monitor's lint. A name, or msdb naming none, is kept
60 s for the connection (at most 512 jobs), so a renamed job shows its new name within that and a running
job costs a small read a minute (two where the steps are named). Short of a lost connection, a timeout, a failed login or the sample time budget, which break the sample as any of its statements
would, neither read ever fails the sample or shows an error: a login without msdb access or an
Agent role sees "Job 8A1B2C3D-…, step 2", the decoded id and step without names, and the read is not tried again on that
connection; a lock wait or another passing failure waits out the keep time.

The Agent Job cell is a link: a click, or Enter on it, opens the job's document (focused if it is open) at its History, which
shows the run live. Query Output's menu in the three session panes adds **Open Job** (`activity.openJob`) and **Stop Job**
(`activity.stopJob`), and the palette has both; they act on the row as Details does, and are off
for a session that runs no job. Stop Job is the job menu's guarded
Stop, run without a confirm as Object Explorer's is (the `stopJob` object action with the job id the program name carries, so a job since replaced under the name is
refused); its answer is a notification, as Kill's (a connection lost while it ran leaves the outcome unknown, and says so), and the monitor samples again at once. Both need the job's name, so a
login msdb names no job to is told why instead. The Details flyout lists the job under Identity and Now, as a link, and Copy
includes it.

## Limits

| Limit | Value | Meaning |
| --- | --- | --- |
| `monitorsPerConnection` | 1 | Activity Monitors per connection; opening another activates it |
| `probesPerMonitor` | 5 | Probes of the monitor's one subscription |
| `sessions` | 10,000 | Sessions rows; more set `truncated` and drop idle sessions first (sessions in a blocking wait come first, then those with a request) |
| `blockingEdges` | 20,000 | Blocking waits read per sample |
| `blockingRows` | 2,000 | Blocking rows |
| `blockingDepth` | 32 | Depth of a blocking chain the Blocking pane shows |
| `activeQueries` | 100 | Active Expensive Queries rows |
| `waitTypes` | 2,000 | Wait types rows |
| `files` | 10,000 | Data File I/O rows |
| `queryStatsRows` | 20,000 | Query statistics rows read per sample |
| `tempdbFiles` | 256 | TempDB data file rows read per sample |
| `tempdbSessions` | 200 | Top TempDB-consuming session rows kept per sample |
| `memoryClerks` | 30 | Top memory clerk rows kept per sample |
| `bufferPoolRows` | 200 | Databases kept in one manual buffer pool snapshot |
| `queryDeltaKeys` | 20,000 | Statements whose totals are kept between samples (oldest dropped first) |
| `shownHashes` | 200 | Recent Expensive Queries rows |
| `textCache` | 2,000 | Statement texts kept for Recent Expensive Queries |
| `textBatch` | 50 | Statement texts fetched per statement |
| `textBatchesPerTick` | 4 | Text statements per sample |
| `leadBlockerBatches` | 20 | Lead blockers whose last batch is read per sample |
| `statementChars` | 4,000 | Characters of a statement in a grid |
| `inputBufferChars` | 4,000 | Characters of a lead blocker's last batch read per sample |
| `resourceChars` | 512 | Characters of a wait resource description |
| `lastBatchChars` | 200 | Characters of the last batch on a Blocking row |
| `facetColumns` | 7 | Columns with value filters |
| `facetValues` | 100 | Distinct values a column filter lists |
| `facetChars` | 128 | Characters of a listed value |
| `filterText` | 400 | Characters in the filter box |
| `columnFilters` | 8 | Column filters at once |
| `columnFilterValues` | 50 | Values chosen in one column filter |
| `columnFilterChars` | 256 | Characters of a chosen value |
| `columnsPerProjection` | 64 | Columns a pane asks for |
| `detailsChars` | 1,000,000 | Characters of a text Details returns whole when asked for it (Open in Query Editor) |
| `detailsPreviewChars` | 65,536 | Characters of each text (statement, batch, last batch) in the Details flyout |
| `detailsWaits` | 20 | Session waits in Details |
| `detailsTransactions` | 50 | Transaction rows (one per transaction and database) in Details |
| `detailsLocks` | 1,000 | Grouped lock rows in Details |
| `detailsBudgetMs` | 10,000 | Milliseconds a Details read may take, gate wait and connect included, before it answers TIMEOUT |
| `detailsRunning` | 32 | Details reads main tracks for cancellation at once |
| `sessionPlanBudgetMs` | 15,000 | Milliseconds a View Live Plan or View Cached Plan read may take before it answers TIMEOUT |
| `sessionPlanMaxBytes` | 16,711,680 | Maximum UTF-8 bytes of Showplan XML returned by activity.sessionPlan (16 MiB minus frame headroom) |
| `bufferPoolBudgetMs` | 60,000 | Milliseconds a manual buffer pool snapshot (activity.bufferPoolSnapshot) may take before it answers TIMEOUT |
| `killSessions` | 64 | Sessions one Kill Process request may end |
| `killBudgetMs` | 25,000 | Milliseconds a Kill Process request may take; past it, sessions not yet tried are left alone and reported so |
| `killMessageChars` | 2,000 | Characters of a Kill outcome's message |
| `cancelIds` | 16 | Details reads one cancel may name |
| `cancelTombstones` | 64 | Canceled Details ids main remembers, so a read canceled before it was sent is refused |
| `cancelTombstoneMs` | 60,000 | Milliseconds main remembers them |
| `sessionId` | 32,767 | The largest session id |
| `fileLatencyMs` | 10,000 | The largest latency threshold a files filter may carry (`activityMonitor.fileLatency*`) |
| `waitAverageMs` | 60,000 | Milliseconds of samples the 1-Minute Average of Resource Waits spans |
| `agentJobSlots` | 16 | Agent job ids (and job and step pairs) one name read asks for |
| `agentJobNamesMs` | 60,000 | Milliseconds an Agent job or step name (or msdb naming none) is kept before it is read again |
| `agentJobCache` | 512 | Agent jobs (and as many steps) a monitor keeps names for |
