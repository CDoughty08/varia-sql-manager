# SQL Server Agent

Varia shows SQL Server Agent on every SQL Server connection to a server that runs it. Express, Azure SQL Database and
BigQuery connections have no Agent node. No setting or environment variable turns it on, and
`tests/agent-profile.test.ts` keeps the old preview gate from coming back.

| Surface | What it does |
| --- | --- |
| [Object Explorer](#object-explorer) | The SQL Server Agent node with live job states, job verbs and Agent's Start, Stop and Restart |
| [Job Activity Monitor](#job-activity-monitor) | Every job live, bulk actions, the current or last run; also across servers ([Fleet](#fleet-job-activity-monitor)) |
| [Job document](#job-document) | A job's General, Steps (List or Flow), Schedules, Notifications & Alerts and History; New Job and copies |
| [Schedules document](#schedules-document) | The shared schedules as a grid or a timeline |
| [Alerts and operators](#alerts-and-operators) | Alerts, operators and who is notified of what |
| [Proxies and credentials](#proxies-and-credentials) | Proxies, their principals and the credentials they run as |
| [Log File Viewer](#log-file-viewer) | Job history, Agent's error logs and SQL Server's error logs |
| [Agent overview](#agent-overview) | Health checks, each with a fix |
| [SQL Server Agent Properties](#sql-server-agent-properties) | Restart settings, history limits and the history purge |

Search Objects finds jobs, job steps (and their command text), schedules, alerts, operators, proxies and categories;
double-click or Enter opens their documents, and the details pane shows their live properties, grids and step commands.
Unsaved Agent documents survive a restart (docs/hot-exit.md). Help › Getting Started has a guide, Schedule work with SQL
Server Agent.

## How it works

### SQL rules

- **One catalogue.** `src/shared/agent/catalog.ts` declares msdb's code tables with SSMS's names, the platform gates,
  the decoding of msdb's integer dates, times and durations, the limits and the procedures Agent may call. The backend
  embeds it as `backend/Varia.Backend/Agent/agent-catalog.json`, and the reference below is generated from it. The tree,
  documents and menus read the gates; nothing else hard-codes a platform.
- **Reads.** `AgentSql` holds the Agent read statements as constant text with values as parameters, checked by
  `AgentSql.LintRead`: the live lint's rules plus two exemptions. A statement may `EXEC` an allowlisted msdb procedure
  with named arguments, or a master procedure in its one fixed shape (both listed under [Procedures](#procedures)). The
  expected prologue is the caller's: the live prologues, Object Explorer's, or none for describes, whose prologue runs
  as its own command. `INSERT … EXEC` is never used: results are read into backend memory, capped, and paged or filtered
  there.
- `AgentReader` runs the statements one by one on the caller's connection. Each fails alone as a value (a refusal, a
  missing procedure, or `AGENT_DISABLED` for error 15281), reads at most its cap plus one row, and cancels the rest, so
  a full result says it was truncated.
- **Writes** run in `ActionService`, one batch per action. Each `EXEC @rc = msdb.dbo.<procedure>` passes named arguments
  as parameters and is followed by a return-code check, because msdb's procedures fail with `RAISERROR` and a return
  code, which `XACT_ABORT` does not stop. Names never enter the SQL text. A batch opens with its guards and THROWs 50010
  (`NOT_FOUND`: the object is no longer the one that was read), 50011 (`STALE`: it changed since) or 50012 (msdb refused
  a call, with the call's index as the state). Templates use no `TRY`.
- Every write has an exact-shape lint: `LintExecutable` (job verbs), `LintJobSave`, `LintScheduleSave`,
  `LintObjectBatch` (alerts and operators), `LintProxySave`, `LintHistoryDelete`, `LintRecycle` and
  `LintServerExecutable` (writes that name no job). None admits `xp_servicecontrol`. Credentials are server DDL, the one
  exception to msdb procedures, under `CredentialSql.Lint`.
- `sp_purge_jobhistory` without a job deletes every job's history on the server, and it reads a NULL `@oldest_date` as
  all history. Delete History always names a job; only Agent Properties purges the server, behind a NULL guard.
- **Error codes.** Agent XPs off (15281) is `AGENT_STOPPED` for an action and `AGENT_DISABLED` for a read. The other
  msdb numbers are listed under [Procedures](#procedures).
- **Times** are the server's local time, as msdb stores them; nothing converts them to this computer's time zone.
- Job, step, schedule, operator, alert, proxy and credential names, commands, messages and secrets are never logged.

### Permissions

`agent.profile` reads what the login may do: one constant batch in msdb, on the Object Explorer pool on its own slot per
connection. It reads the login's sysadmin membership and Agent roles (`IS_ROLEMEMBER`, so nested membership counts),
EXECUTE on `sp_purge_jobhistory` and `sysmail_help_profile_sp`, the server-state permissions `sys.dm_server_services`
and Agent's sessions need (VIEW SERVER STATE, and from SQL Server 2022 VIEW SERVER SECURITY or PERFORMANCE STATE), ALTER
ANY CREDENTIAL, whether the server is a failover cluster instance, and `Agent XPs` and `Database Mail XPs` in use. A
server with no Agent (Express, the cloud editions) answers `NOT_SUPPORTED` without connecting. A login msdb refuses
(916) gets a profile with no role and no msdb permission, whose server facts a second read at server scope fills in.

The renderer derives the login's role from it (`agentRoleOf`: sysadmin, operator, reader, user, none; unknown before the
read, profileFailed after a failed one). Object Explorer's menus do not read it: they open without waiting for the role,
and the document an item opens says what the login may do.

| Login | Object Explorer lists | May do |
| --- | --- | --- |
| sysadmin | Everything | Everything |
| SQLAgentOperatorRole | All jobs, Job Activity Monitor, Alerts, Operators | Start, stop, enable and disable any local job; enable or disable any schedule; delete any job's history; edit only its own jobs and schedules |
| SQLAgentReaderRole | All jobs, Job Activity Monitor | View every job and its history; edit only its own jobs and schedules |
| SQLAgentUserRole | Its own jobs, Job Activity Monitor | Create and manage its own jobs; steps other than T-SQL only through a proxy granted to it |
| No role, or no msdb access | Nothing; the node says why (`PERMISSION_DENIED`, `NO_DB_ACCESS`) | Nothing |

- msdb decides. A refusal is a value, and the document stays open with its edits and says what was refused.
- An object the login can see but not change opens read-only, with a **Read-only** chip in the header whose popover gives
  the reason. Only sysadmin writes alerts, operators, proxies and a job's owner.
- The tree's job, alert and operator verbs are not greyed by role: msdb refuses them ([Not built yet](#not-built-yet)).
- A fact the login cannot read is unknown, never a guess: no state chip, no Database Mail warning, no elapsed time.

### UI principles

- Agent objects are document tabs, not modal dialogs: several stay open, with a dirty dot, a change count on Save,
  Script beside it and a prompt before closing. Agent Properties, the service verbs and confirmations stay dialogs.
- One level of master and detail, never a dialog on a dialog. Pickers create in place: a new schedule, operator or
  credential is saved with the job, alert or proxy that needs it.
- Rare settings fold behind a one-line summary.
- Problems show on the field, the section and the header. They warn, and block Save only for what msdb would refuse.
- Fields keep SSMS's labels, and Script writes SSMS's shape.
- In a destructive confirmation Cancel has the focus.

#### Messages and header state

`document-feedback.ts` and `DocumentState.tsx` serve the job, schedule, alert, operator, proxy and credential documents;
Agent Overview and the Log File Viewer follow the same rules. Nothing is added above the content, so grids and forms
keep their place.

- **Outcomes** (a save, a switch, a send, a delete, a recycle, or why one failed) are a notification named for the
  object, or for the document and its server where there is no one object. There is one per document, the newest
  replacing the last. An error stays until the document no longer has it (for a link or a fix that failed, until one
  works), and Reload clears what it made out of date. In jobs, alerts, operators, proxies and credentials, Reload with
  unsaved changes asks first (`ReloadQuestion.tsx`), as closing the tab does. A second one stands beside it only when
  unsaved schedule changes were dropped because their schedule was deleted. A started job has the one notification every
  Start has (**View Activity**).
- **A job being read** already has its tabs, facts, tools and Vitals, with placeholders and the tools off, so nothing
  moves when it arrives. The header keeps room for the job's state, where **Reading the job…** stands meanwhile, as it does
  for an alert's, an operator's and a proxy's. A long owner is cut where its row ends, with the whole name in its tooltip. New Job shows only
  its header until the start panel is there.
- **A narrow document's header** (640 px or less) keeps its path, title and state on one line, over a row for its buttons, so a
  state that comes, changes or goes never moves the page. The subtitle shortens first. Hover over the title for the subtitle and connection.
- **Progress** shows in the room the header has left over, or as a spinner alone, except in Agent Overview and the Log
  File Viewer.
- **Reload to edit** shows in the header after a save whose result could not be read back (**Refresh to see changes** in
  Schedules, whose other schedules can still be edited). It stays after the notification is dismissed.
- **Kept from last session** shows until the server connects and the document is read again; its popover says what the
  document waits for and has the ways to connect it ([Hot exit](hot-exit.md#sql-server-agent-documents)).
- **Disconnected** takes the place of the object's own state while the server is not connected, in the header and in a job's
  Vitals, and of the live state in Job Activity Monitor, the overview, the Log File Viewer and a run's page. Its popover
  has **Reconnect…**. What was last read and unsaved changes stay; the lists of Job Activity
  Monitor and the Log File Viewer are read again once the server is back. The focus of a chip that goes then moves into the
  document.
- **Commands in the header** follow their own document, also while a tab in another group or window is the active one
  (`document-args.ts`).
- **Narrow headers** shorten the subtitle first, then the path one step at a time, keeping the server in view.
  The state can shrink to its icon before the title shortens. A job's **Compare…** and **Copy to Server…** become icons.
- **Something new opens clean**, the same for New Job, New Alert, New Operator, New Proxy, New Credential and a new
  schedule (`src/shared/agent/required.ts`). A required field says that it is empty once it is left empty (picking
  another schedule leaves the one shown) or Save (Ctrl+S) is tried, in room kept for it, so neither the error nor Create
  moves the fields. Create stays unavailable with what is missing in its tooltip. The tab's dot, the question on closing
  and hot exit count it as unsaved only once it differs from how it opened (or a password is typed); a copy is unsaved
  from the start. A value that is wrong rather than missing is said at once, and a password's confirmation that differs
  once **Confirm Password** was left, also when the password changes afterwards. If validation blocks the Script
  preview, the drawer points to marked fields or explains what is missing before any fields are marked.
- **Section marks.** A section with an error has a red mark after its tab's name, one with only warnings an amber
  triangle. A new object shows none until something is typed, a required field is left empty or Save is tried, unless it
  opened as a copy; until then `Problems` in Vitals says what a new job or schedule still needs, under the other
  problems.
- **The focus stays in the document** (`src/renderer/src/kit/held-focus.ts`, in `DocumentFrame`, `ObjectInspectorFrame` and Schedules)
  while a save or a read turns its controls off. The control has it back once it can take it, or the one drawn in its
  place, or else the section's tab, and a run's Stop has it meanwhile; in Schedules the selected schedule's row, so a schedule just created has it. A
  button that opens a part in its own place passes it into that part, and back when the part closes (`useFocusNext`): a
  proxy's **New Credential** and **Use an existing one**, an alert's **New Operator**, an SSIS step's **Show as
  fields**. New Job's first choice passes it to the new job's Name, and attaching, removing, restoring or copying a
  job's schedule to that schedule's row.
- **A document takes the focus as it opens**: on its section's tab or a header button until its first read lands, then
  where its keys belong (`useFocusWhenRead`), unless the user has pressed something meanwhile: the Name of a new alert,
  operator, proxy or credential, the operators grid's cell, Agent Overview's first check or tile, a job comparison's
  section tab, a run's steps. It does so wherever it is opened from: menus, search hits, the status bar, Agent Overview's
  and other documents' buttons (`DocumentService.focusActive` after the open). Moving on after a read stays inside the
  window (`focusAfterRead`), so it never brings Varia in front of another application.
- A list that a refused or failed first read takes away passes the focus to a header button (`listFocus`) in Job Activity
  Monitor and its Fleet version, as in the Log File Viewer.
- Only an error with no content to show, the choice a save against a changed object asks for, and the Log File Viewer's
  line about removed last runs are in the document.

### Object Explorer

docs/object-explorer.md lists the node's folders and filters. The listings are `CatalogSql` in msdb; the error logs come
from `xp_enumerrorlogs` through `AgentReader`. With Agent XPs at 0 the node lists nothing and answers `AGENT_DISABLED`.

**The tree follows Agent live** (`agent.tree`, `agent.jobs`, docs/live.md). While a Jobs folder is expanded and shown,
its rows carry state chips from Job Activity Monitor's own `agent.jobs.list` and `agent.jobs.service` probes, in one
background view per connection:

- **Running · step n/m** (Executing, Waiting for worker thread, Performing completion actions), **Between retries** or
  **Suspended**, otherwise **Failed** when the last run failed. The words join the row's accessible name and tooltip.
- A job the list reads as disabled is dimmed with ", disabled", and one it reads as enabled is not, unless the row was
  listed after that read (Disable and Enable list it again at once). The menu offers Enable Job or Disable Job by the
  same state.
- With Agent stopped or Agent XPs off (the list then stops on `AGENT_DISABLED`), the last read's **Failed** chips and
  disabled jobs stay, and Running and the retry states go.
- Collapsing or hiding the folder ends the view.

While the Agent node is expanded and shown, the `agent.tree` source reads Agent XPs, the service state
(`explorer.agentService`'s text) and, for each of `sysjobs_view`, `sysalerts`, `sysoperators`, `sysproxies` and
`sysproxysubsystem`, a row count and a checksum of the columns the tree shows, each only where `HAS_PERMS_BY_NAME` lets
the login read it. A change of Agent XPs or the service state lists the Agent node again. A changed fingerprint lists
only that table's folders again, keeping expansion and selection. A failing sample is retried as every live probe's is.
A view that ends opens again after a back-off from 2 s to a minute, unless it ended on a permission, sign-in or
unsupported-server failure, which waits for Refresh. Both views follow `liveData.explorerStatus` and pause with Object
Explorer.

**Agent's state.** On Windows `sys.dm_server_services` lists `SQL Server Agent (<instance>)` with its status and startup
type. Where it lists no Agent row, the probe falls back to whether an `SQLAgent - …` session is connected (running or
stopped, no startup type), only for a login that sees other sessions; otherwise the state is unknown, as 0 sessions
would read as stopped. The DMV needs VIEW SERVER STATE, or from SQL Server 2022 VIEW SERVER SECURITY or PERFORMANCE
STATE; the sessions need VIEW SERVER PERFORMANCE STATE from 2022. Managed Instance's Agent always runs and cannot be
stopped, so the probe reads running there without the DMV. Agent XPs is always read as `value_in_use` by
`configuration_id` 16384.

### Job verbs

A job's context menu offers Start Job at Step… and Stop Job, then Disable (Enable on a disabled job), Rename and Delete
(object actions, docs/object-actions.md).

- Start Job at Step… reads the job and its steps (`sp_help_jobstep`). A job with one step requests a start as the dialog
  opens; one with more lists its steps, the first chosen. After Agent accepts a start, the chooser closes. Job
  Properties stays open with unsaved edits intact.
- Stop Job, Disable, Enable and Rename run as status-bar jobs with Stop. Delete is Delete Object, which also deletes the
  job's history and the schedules no other job uses.
- Each verb sends the listed job's immutable `job_id` and name. If another job has taken the name, the batch returns
  `NOT_FOUND` before calling the procedure.
- msdb's 22022 is read again before it is reported: Agent XPs off is `AGENT_STOPPED` ("SQL Server Agent is not
  running"); a job that is not running when stopped, or already running when started, is `JOB_STATE`. msdb's 14261,
  14262 and 14372 are `NAME_IN_USE`, `NOT_FOUND` and `IN_USE`.

### Start requests

Object Explorer, Job Properties (including Start at step), Job Activity Monitor and Fleet share one window-local
registry of starts, keyed by authenticated connection target and immutable job ID (a legacy connection by its original
handle and generation), so a job is not started twice by accident.

- **Start requested** means Agent accepted the request: `sp_start_job` only posts it, so a row can still show the
  previous run. **View Activity** opens Current run in Job Activity Monitor by job ID, keeping the monitor's selection
  and filters, and goes to Last run once the job has ended. While the requested run has not been seen to end it stays on
  Current run, as Last run could still be the run before it. A start whose reply was lost goes to Last run once a run
  newer than the request, or than the last one known before it, has ended; it still needs acknowledgment.
  **View Current Run** is offered for a job already running.
- A definite refusal releases the reservation. After an accepted request, a completed run seen in either monitor, Job
  Properties, History or the status bar releases it when the run started at or after the server-dated request and after
  the previous run. This works for fast jobs and for jobs outside the status bar's watch limit.
- If the watch ended before it read the server time, choose **View Activity** in **Review starts**, then **Open Job** in
  the Current run drawer: Job Properties reads the server time on its next status update.
- When a newer job takes a watch slot, the earlier job stays protected. It appears in **Review starts** only if the
  connection changes or five minutes pass without evidence of activity or completion.
- **Review starts** groups these requests by connection target, with lost replies and watches that ended without a
  result. Check activity, then **Acknowledge** one job or **Acknowledge all for this server** for the selected target. A
  lost reply always needs acknowledgment.
- Nothing resends a request. Closing a tab or reconnecting keeps the guard, including when main authenticates equivalent
  targets. After a window restart, check the server before repeating a request.
- A batch reserves its space before dispatch. Agent and SSIS share `fleetLimits.maxGridRows` slots per window; pending
  requests, unconfirmed starts and starts still being followed take priority over displaced links. A verified failed
  SSIS run keeps a slot until **Edit values** is chosen on its start screen.
- Each result stays in its original monitor independently of the watch limit. The monitors distinguish requested,
  already running, failed, unconfirmed and unsent starts.
- If a selected server reconnects or changes environment during Fleet confirmation, Varia warns and sends nothing.
  Closing the monitor cancels the remainder. Replacing a connection skips that server's remaining jobs while other
  servers continue. A request already sent may still run.

### Service control

The Agent node's Start, Stop and Restart (`AgentServiceControl`) ask before they run. A small dialog names the service
and machine ("Are you sure you want to stop the SQLAgent$SALES service on DB01?") and shows the state the Service
Control Manager reports. The buttons stay in place as the steps appear. In a small window, scroll inside the dialog
to read all the steps and any error. Restart stops the service, waits for Stopped, starts it and waits for Running.

- They go through Windows' Service Control Manager as the Windows user Varia runs as, so Windows decides, as in SSMS;
  the SQL login needs no role. `xp_servicecontrol` never starts or stops anything: under the default service accounts
  Windows refuses it ([Verified server behavior](#verified-server-behavior)).
- The machine is `SERVERPROPERTY('ComputerNamePhysicalNetBIOS')` and the service `SQLSERVERAGENT` or
  `SQLAgent$<instance>`, both read from the server and checked against strict patterns; nothing typed names a machine.
- Each call is bounded (`serviceStatementMs`, `serviceReadMs`), and a wait polls every `servicePollMs` up to
  `serviceWaitMs`. A start, stop or restart takes the long gate, so one runs per connection.
- Access denied is `PERMISSION_DENIED` ("Starting and stopping SQL Server Agent needs Windows administrator rights on
  <machine>"), an unreachable machine or Service Control Manager `SERVICE_UNREACHABLE`, no such service `NOT_FOUND`, and
  a Start while the service is still stopping `BLOCKED`.
- The verbs are offered with Varia on Windows for a Windows server that is not Managed Instance or a failover cluster
  instance. Elsewhere they stay in the menu, greyed with the reason, and the backend refuses them `NOT_SUPPORTED`. They
  are also greyed while the service is changing state or this window already runs one of them. The cluster fact comes
  from the node's `explorer.agentService` probe (`SERVERPROPERTY('IsClustered')`).
- The state shown elsewhere stays SQL's (`xp_servicecontrol N'QueryState'`).

### Job Activity Monitor

The Agent node's menu (first after New), Enter or double-click on its Job Activity Monitor node, View › Job Activity
Monitor (the active tab's server or Object Explorer's selected one, else a pick of the connected ones) and the palette
open one document per connection ("Job Activity Monitor - server"), focused if open.

- **Data** (`agent.jobs`, docs/live.md). `agent.jobs.list` (every 5 s) and `agent.jobs.service` (every 10 s) list every
  job the login may see from `sp_help_job`, with SSMS's columns, how long a running job has run and a tone per row (last
  run failed, running, disabled).
- **Tiles.** KPI tiles count Running, Last run failed, Between retries and Disabled; pressing one filters to those jobs.
  Only a failure count above zero is red, with an icon.
- **Toolbar** (`JobToolbar.tsx`): the filter box (it matches the job's own columns, never the last run), Clear filters,
  Category, Start, Stop, Enable / Disable ▾, Suspend Jobs… and More actions ▾ (Change Owner…, Attach Schedule…, Change
  Category…, View History, Create Job Like This…, Compare Job…, Copy Job to Server…), then at the right end the
  selection count, the Suspended chip and the **Last Run** drawer's toggle. Picking jobs never moves its buttons or the
  list: the right end has a width of its own, and verbs move into More actions ▾ by the bar's width alone.
- **Selection.** No job is selected until you pick one (a click, or an arrow key for the first job in view). Shift
  extends the selection, Ctrl+click adds a job (a second one does not remove it), and Ctrl+A or the corner selects every
  job. A job that leaves the list, because a filter hides it or it was deleted, leaves the selection, and no other takes
  its place.
- **Columns** widen when a sample brings longer values, unless you sized them, and never shrink.
- **Opening.** Double-click, Enter or Open opens the job's document. F5 refreshes the list (Refresh Jobs).
- **Row menu** (right-click, Shift+F10 or the context-menu key; `agent.jobs.context`). It acts on the selected jobs:
  Open, Create Job Like This, Script Job as CREATE, Compare Job Across Servers… and Copy Job to Server… on one job;
  Start, Stop, Enable, Disable and Suspend Jobs…, View History and Refresh. It replaces Query Output's menu, but the
  grid keeps Query Output's keys (Ctrl+C, Ctrl+Shift+C, Ctrl+A, Ctrl+S, and Alt+Down for a column's filter). A column
  header keeps the grid's own menu, with Sort and Fit Column. Right-clicking a header or pressing Ctrl+Space selects
  nothing.
- **No access.** A login msdb refuses sees "No access to SQL Server Agent" with the roles that grant it.
- **Agent stopped**, **Agent XPs off** or **Agent unavailable** is a chip in the header, in place of the live interval,
  whose popover says what it means. A note below the list says Status is msdb's last reading, and the list refreshes
  once Agent runs again. The **Agent stopped** popover's **Start Agent…** runs the Agent node's Start
  (`explorer.startAgent`) with its confirmation and rules, grayed where the node's would be or while a dialog is open;
  `agent.jobs.service`'s own reading, which carries the cluster fact, stands in for a node the tree has not sampled.
  With the service's startup type Disabled, the popover says so and offers no Start.
- **Jobs not read** is a chip (with Retry) over the jobs read before when a later read fails. Only a first read that
  failed shows in the list's place.

**Run drawer.** A resizable split pane (`agent.jam.lastRunMessage`) with the steps beside the selected step's message:
Copy, Open Job and Log File Viewer shortcuts, and `agent.historyMessage` for a message the grid cut.

- **Last Run** reads the job outcome and step rows from the newest `lastRunRows` rows of `sp_help_jobhistory`
  (`args.expand`). When that read stops inside the run, the panel says only its newest steps show, or that no finished
  run is among those rows. A job that left the list says so.
- **Current Run** looks for the latest row of the selected job. While following a run, each refresh reads up to 10,000
  of that job's history rows and returns the selected run and its steps. The drawer keeps the inspected run and step
  through refresh and completion; **View Current Run** follows a newer start. It releases the read when the run
  finishes, the drawer hides or a tab takes over.
- **Open in Tab** and **Open Beside** are offered here and in Job Properties › History once history identifies the run.
  A run tab is read-only, keeps the selected step, ignores newer runs, never stops a job when closed and releases its
  detail while hidden.
- A job with no recorded row yet shows its activity only. When the recorded row is unavailable or history is incomplete,
  the activity link checks the job. If the row limit cuts off older rows, a previous outcome of the same job must
  separate the selected run from the cut; the oldest group may be incomplete and cannot open as a verified run.

**Bulk actions.** Start, Stop, Enable, Disable, Change Owner and Attach Schedule act on at most `startJobs` selected
jobs: one request per job in turn, each with the job's identity from the list and its own result line, so a refusal
fails only that job. **Cancel Remaining** skips queued starts; **Stop** on the results of the other actions sends no
more.

- Change Owner…, Attach Schedule… and [Change Category…](#job-categories) open a form under the list, where the results
  then show, for the jobs selected then. The list moves up only to keep the picked job in view above the form, and back
  once it closes. In a short window an open Last run drawer and an earlier action's results fold to their headers until
  then, and Attach Schedule always shows at least one schedule to pick. Escape closes a form.
- **Change Owner…** uses New Job's describe for the logins. msdb lets only sysadmin change an owner, so Change stays off
  for others. It sends one `changeJobOwner` per job (the identity guard, then `sp_update_job @owner_login_name`); a job
  the list already shows with that owner gets "Already owned by …" and no request.
- **Attach Schedule…** picks a shared schedule as the job document's Schedules section does, then sends one
  `agentSchedule` update per job with the schedule's guard, that job's `version_number` guard and one attach.
  `sp_attach_schedule` leaves the schedule's version and date as they are, so every request passes the same guard. A job
  already on the schedule (sysadmin's links) gets "Already uses this schedule" and no request; one the read did not list
  fails its line unsent.

### Fleet Job Activity Monitor

**View › Fleet Job Activity Monitor**, the palette or Object Explorer's server multi-select (**Open Fleet Job
Activity…**) opens one monitor over several servers (`src/shared/agent/fleet.ts`, `FleetJobActivityService.ts`).

- Connected servers are filtered through `agentPlatform()`: Standard, Enterprise/Developer, Personal and Managed
  Instance.
- A page opened for selected servers keeps to them through Disconnect and Reconnect; **Include All Servers** ends that.
- To protect the live-stream and statement budgets (`live.portStreams`, `live.statements`), at most 16 servers are
  followed at once (1 to 24: **Servers Read at Once** in **Environment › Live Data › Fleet Job Activity** and on the
  toolbar), with **Refresh Every** at 15 to 300 s (30 s minimum for `agent.jobs.service`). Slots open in waves of 3
  servers (at most 6 concurrent statements), and a toolbar chip shows when more servers are connected than Fleet reads
  at once.
- One grid shows up to 10,000 rows, with a truncation chip and a per-server popover when more match. A Server column
  carries the connection's color dot and `[ENV]` badge. A value a server has none of reads NULL. Selection and column
  widths work as in Job Activity Monitor.
- KPI tiles (Running, Failed, Disabled, Servers) filter; there are server chips, a deferred search and outcome filters.
  Double-click or Enter opens the job's document. Select one job and choose **View Run** to inspect its activity on its
  own connection.
- The toolbar is Job Activity Monitor's, with View run beside Suspend Jobs… and Open Job in More actions ▾. Its right
  end keeps its own width too: chips drop their words, then cut their text, before they reach the commands or the count.
- The row menu is Job Activity Monitor's (`agent.jobs.context`) and acts on the selected jobs, each on its own server.
  An item that needs one job, or jobs of one server, says so. Shift+F10 opens it at the picked job, or at the column
  headers while none is picked. F5 refreshes (Refresh Fleet Jobs).
- Bulk Start, Stop, Enable and Disable go through `ActionService` per server, with a confirmation on Production from the
  toolbar and the menu alike. Change Owner…, Attach Schedule… and Change Category… open their form in the Job Activity
  Monitor of the jobs' server. Suspend works on one server at a time. The **Suspended (N)** chip lists every active
  snapshot across servers.

### Suspend and restore jobs

**Suspend Jobs…** in Job Activity Monitor, or in Fleet for one server's selection, disables the selected jobs for
maintenance and remembers which to enable again (`src/shared/agent/suspend-snapshot.ts`, `src/main/suspend-snapshot.ts`,
`SuspendSnapshotChip.tsx`).

- The confirmation counts enabled and already disabled jobs separately. On a Production server **Cancel** takes focus,
  and Enter in the label field cannot suspend jobs.
- Suspend validates the label, reads the enabled state again (unknown counts as disabled) and writes a pending snapshot
  to `<userData>/agent-suspend-snapshots.json` *before* disabling any job. It then trims the snapshot to the confirmed
  and uncertain disables.
- The file holds no secrets: compact JSON with strict zod validation and atomic writes, at most 20 active snapshots and
  512 KiB. A corrupt file is quarantined. Suspend refuses up front, disabling nothing, when the store is unreadable or
  either limit is reached; an active snapshot is never evicted.
- Snapshots are keyed by normalized server identity, so they survive Remove from Explorer and reconnects with a new
  `targetId`. Fleet's chip and **SQL Server Agent: Manage Maintenance Suspend Snapshots…** list and dismiss them for
  every server, disconnected ones included.
- While a server has active snapshots, Job Activity Monitor shows an amber **Suspended (N)** chip whose popover offers
  **Restore Jobs…**, **Inspect Snapshot** and **Dismiss**. Restore waits for the cleared filters to apply
  (`argsState.appliedSeq`), compares live state, keeps unlisted jobs in the snapshot when the list is truncated or the
  login's role cannot see every job, confirms on Production, and enables only jobs that were enabled before and are
  still disabled. Each of the popover's views puts its main button first and Cancel or Back last, as dialogs do.
- The result strip in Job Activity Monitor confirms a successful Suspend or Restore. If you leave the monitor or
  close the strip before the snapshot finishes saving, a notification confirms the result instead.

### Job categories

`agentJobCategories` (`AgentSql.JobCategoryCounts`; `src/shared/agent/categories.ts`,
`src/renderer/src/agent/job-categories.ts`) lists every job category from `msdb.dbo.syscategories` with how many jobs
the login may see in each. SQLAgentUserRole may read both tables; `sysjobs_view` filters by role.

- **Filter.** Job Activity Monitor's **Category** button opens the Category column's funnel (as Alt+Down there does) and
  shows the category filtered on. The Jobs folder's filter has a Category property (Equals, Contains, Does not contain),
  and its menu's **Filter by Category ›** lists All categories and each category with its job count, the filtered one
  checked. Choosing one sets the Equals filter and keeps the folder's other filters; All categories removes it. A
  Contains or Does not contain filter checks no item. On macOS, whose native menus cannot list items when they open, the
  menu has **Filter by Category…**, a picker with the same choices.
- **Change Category…** (More actions ▾, the row menu or the palette's Change Job Category…) opens a form under the list
  with a category picker and a preview of every job's current → new category. Nothing is sent until Change N jobs, which
  sends one `changeJobCategory` per job (the identity guard, then `sp_update_job @category_name`). A job already in the
  category gets no request. It takes every selected job up to `listRows`; past `startJobs` the toolbar says only Change
  Category takes so many. **Change Category…** on a job in Object Explorer opens the same form for that job.
- The categories are read as a connection's Jobs folder first shows, again when the folder is selected or its menu opens
  and the last read is stale, and after a Change Category run, which also reloads a listed Jobs folder. An open menu is
  not resolved again. A failed read keeps the last categories and says why.

### Status bar

**Watching** lists jobs and SSIS executions grouped by connection, with a count of the active watches. A job's name
opens **Current Run** in Job Activity Monitor.

- **Stop** is available only when a fresh sample shows the same job still running with the same start time; after a
  reconnect it waits for one. **Dismiss** removes the watch and leaves the job running. It does not acknowledge an
  unresolved start.
- Each connection follows up to `watchedJobs` jobs, showing the current step, then the outcome and start in server time.
  A job that loses its slot to a newer start, or that finished, can stay as a link without live progress: up to 100 per
  workload within the shared limit. Reconnecting to the same target restores watches and links.
- Each connection has one view of `agent.jobs.watched` and `agent.jobs.service` with `whileHidden: 'statusOnly'`.
  Watches beyond the hidden window's status-only limit resume when the window returns.
- A run counts only when it starts later than the job's last run before the start and not before the Start itself, dated
  by the watched probe's server clock (unless the job was seen running since, as Start is refused while a job runs).
- Agent stopped, or its XPs off, on a server a monitor or a followed job reads shows as its own item, which opens that
  server's Job Activity Monitor (or a pick of several). After a followed job ends that way, only the service probe keeps
  reading until Agent runs again.

### Agent overview

Agent Overview on the Agent node's menu, or the palette's SQL Server Agent: Agent Overview, opens one document per
connection (`agent.overview`, docs/live.md; rules in `src/shared/agent/overview.ts`, drawn by `AgentOverview.tsx`). The
header shows Agent's state and startup type, the live refresh interval, Properties and Check again. The line below
shows the service account, server version and time of the last check. KPI tiles count Total jobs, Failed (24 h), Running now and Alerts (7 d) and open Job Activity
Monitor or Operators and Notifications.

The checks are grouped as **Needs attention**, **Notes**, **Passing** and **Not checked**. Each has a severity, chips
that open the named jobs or schedules, and a fix that opens the usual editor or confirmation. The overview writes
nothing itself.

| Check | What it reports | Fix | Read by |
| --- | --- | --- | --- |
| Agent not running | Only when it is not | Start (Windows, sysadmin) | |
| Failed jobs | Last run failed and started within 24 hours ("(retrying)" while it retries) | Job Activity Monitor's Failed view, which lists every job whose last run failed | |
| Owners that cannot log in | The owner's login is disabled, missing or denied CONNECT SQL. Only a SQL login's SID can be missing: the domain may know a Windows one. A sysadmin owner such as a disabled `sa` passes, as Agent runs its steps as the service account | Change Owner… on exactly those jobs (the first `startJobs`); a monitor running a bulk action or off its server says why no form opened | sysadmin |
| Jobs that notify no one | An enabled job with no e-mail, pager or net send on failure or completion (the event log and success-only notifications do not count) | Set Notifications… opens the first job's Notifications | |
| History retention | A job at its per-job cap, or all jobs at the total cap, whose history covers less than a week, unless the job is newer than that. Unlimited history passes | History Settings… opens Agent Properties' History page | sysadmin |
| Recommended alerts | The alerts Add Recommended Alerts… would create. One that exists but is disabled is named, and is a warning even when none is missing | Operators and Notifications with that dialog, for sysadmin | Windows only |
| Agent mail | The job document's Database Mail check: a warning while a job or alert notifies by e-mail, a note otherwise | None: the text points to T-SQL, as Varia has no Database Mail editor | sysadmin |
| Unused schedules | Shared schedules no job uses | The Schedules document | sysadmin |

SQL Server 2025's `sp_get_sqlagent_properties` sends no `use_databasemail` or `databasemail_profile`; there the mail
check decides on Database Mail XPs and the profiles, and says Agent's profile was not read.

The one probe, `agent.overview.read` (every 60 s; 15 s to 5 min), runs on the server pool through `AgentReader`. It
records each read as `ok`, `role` (not run below sysadmin), `platform` or its error, so a refused read is a value and
its check says "Not checked" with the reason. A failed facts read stops the sysadmin reads with its own reason, a failed
state read is "Not checked" rather than a stopped Agent, and the probe fails only when the connection does. A list cut
at `listRows` makes its checks say they covered only the first rows, turns a pass into a note, and adds a + to the Jobs
and Alerts tiles.

Activity Monitor links a session that runs a job step to its job (docs/activity-monitor.md, SQL Server Agent jobs).

### Job document

One tab per job ("Job Properties - Nightly"; `agentJob`, docs/object-actions.md), opened from the job's node (Enter,
double-click or Properties), Job Activity Monitor, Ctrl+Q's object search and the palette's SQL Server Agent: Open Job…
(the job selected in Job Activity Monitor or Object Explorer, else a pick of the server's jobs).

Job Properties reads a job again when you rename, enable or disable it in Object Explorer or change it in
Job Activity Monitor on the same connection. This includes changes to category, owner and schedules,
and enabling or disabling a job during maintenance. If you have unsaved edits, the tab shows what changed on the server alongside your
draft. Choose **Reload and keep my changes** to keep editing, or **Discard mine and reload** to use the
saved job. If a job changed on the server while Varia was closed, the comparison identifies the edits
kept from your previous session. Starting a job uses the version on the server.

The header shows breadcrumbs, the live status from `agent.jobs.watched` (running and its step, or idle with the last
outcome), Start with a step menu (Start once at step, which leaves the job's start step alone), Stop while it runs, a
Vitals rail (`Live Status`, `Identity`, `Problems`), Reload and Save, above tiles for `Last Run`, `Duration`, `Next Run`
and `Owner`. The tabs (Ctrl+1 to 5):

- **General**: name, owner (only sysadmin changes it), category, description, enabled, and **Target server**, always
  this server.
- **Steps**, **Schedules** and **History** (below). Changes from source replaces History while copying a job.
- **Notifications & Alerts**: e-mail, page, net send, Windows event log and delete, each a level and an operator, with
  warnings for an operator's missing address or pager duty hours. Whether Database Mail can send is read through
  `sysmail_help_profile_sp` where the login may. Managed Instance sends only through the profile
  `AzureManagedInstance_dbmail_profile`. The alerts that run the job are listed with Remove (sysadmin only, since msdb
  grants `sp_update_alert` to no Agent role), and `New alert for this job…` opens New Alert with the job as its
  response.

`Last Run` and `Duration` are always of one run: the outcome and start come from the same live sample, and the duration
from that run's row in [History](#history), a dash until it is read (its tooltip says why, a missing connection
included). The strip, Save and the tabs keep room for their longest usual words, so nothing beside them moves when a
value arrives, Save starts to count or a section is marked.

When the page is 900 px wide or less, Vitals is closed and its button opens it over the page. Escape, a click beside it,
another tab or a problem followed from it closes it again.

Another owner's job below sysadmin opens read-only with the reason. Edits mark the tab dirty, Save counts them ("Save ·
2", whose name and tooltip say "2 changes") and closing asks to save.

#### Steps

A resizable list and editor. The list shows each step's number, type badge (`TSQL`, `SSIS`, `PS`, `Cmd`, `SSAS`, `Repl`)
and where it goes on success and on failure, and marks the Start step. Reorder by drag, Move up and Move down, or Alt+Up
and Alt+Down (Move Step Up, Move Step Down; not in a field or the command editor, where the keys open a list or move
lines); moving the step shown keeps it shown. The draft keys steps rather than numbering them, so go-to targets follow
the step they name. Delete acts at once and moves the focus to the list (in Flow, to the docked editor), so Enter again
deletes nothing. Its notification names the steps that went to the deleted one and now quit reporting failure (as SSMS
does); Undo puts it all back, and the focus on the steps again.

The editor shows the step's name and type, then the type's fields. In a narrow editor its Move up, Move down, Make Start
step and Delete buttons show only their icons. The types come from the server's `syssubsystems`,
within the [platform gates](#platform-gates).

- **T-SQL**: a Monaco editor that completes against the step's database, with **Parse** and **Open in Query Window** (a
  new query tab on the job's connection and the step's database). Parse is `language.parse`: ScriptDom's parser on a
  large-stack backend thread, nothing runs; text nested more than 128 parentheses deep is reported too deep to parse.
  Parsing and "no errors" show beside the command's buttons, errors in a list under the command, where the last ones
  stay until the next answer. Another command or type drops the result.
- **PowerShell** and **CmdExec**: their own editors, with Run as (the SQL Server Agent service account, or a proxy
  granted to the step's type, `sp_help_proxy @subsystem_name`) and CmdExec's success exit code. **Load from File…**
  opens main's own dialog filtered to the type's scripts (`.ps1`, `.psm1`, `.psd1`; `.bat`, `.cmd`) plus All files. The
  page names only the step type (`openAgentStepScript`) and gets back only the text, never the path. Main reads with
  Open's encoding detection (a byte order mark, UTF-8, BOM-less UTF-16, else the system's ANSI code page), up to a
  step's 100,000 characters. The text replaces the command as one edit Undo takes back, with CRLF line endings if the
  file has any, else LF. A refused file (too long, holding NUL bytes, a folder) says why under the command.
- **SSIS package**: [below](#ssis-package-steps).
- **Analysis Services Command** and **Query**: the command and the Server they run on.

**On Success** and **On Failure** choose next step, quit with success, quit with failure or go to a named step. On the
last step, Go to the next step makes Agent fail the job even when the step succeeds ("JobManager tried to run a
non-existent step"), though msdb accepts it. So Add step gives a new last step Quit reporting success, and the step it
follows goes to the next step if it still quit reporting success. A step read from the job keeps its action, and the
list shows the last step's as "Next step (none: the job fails)".

**More options** (retries, output file and append, log to table, history output) stays folded with a one-line summary.
Flags follow what SSMS scripts: Log to table is 8, with Append 16; Include step output in history is 4 for T-SQL and 32
for the other types. Other flag bits, the run priority and an unused server are written back as read; a step with flags
or a priority Varia cannot write blocks saving the steps.

Problems block a missing name, a go-to past the last step and a proxy not granted to the type, and warn on the rest. The
describe reads at most 50 steps, and each command up to 100,000 characters (1,000,000 for all of them). A longer job
lists its first 50 steps read-only. A cut command only warns until the steps are part of a save, which it then blocks,
so Varia never writes a cut command or a renumbering it could not see.

##### SSIS package steps

One scroll with the package, its parameters, environment, 32-bit runtime and logging. A command Varia cannot read field
by field, such as the T-SQL of a step whose type you changed, is edited as text. **Choose a Package…** beside it clears
the text and opens the fields on the package; the notification's Undo puts the text back, and goes as soon as the step has a
command again. Once the text can be read, the button is **Show as Fields**.

The package is one combobox (`SsisPackagePicker`) holding its `\SSISDB\Folder\Project\Package` path.

- It searches every package in SSISDB, read once per tab in one bounded `ssis.describe` read (the `packages` view: the
  first 5,000 by folder, project and name). Past that a note says the list is cut and a pasted path is taken as written.
  Refresh reads it again.
- Every word typed (split on spaces and backslashes) must appear in the folder, project or package name. Results rank by
  how much of the query is in the package name (a prefix counts most), then the shorter path; Tree shows only the
  matching branches, opened. Matches are marked, and the list draws at most 300 rows and says how many more there are.
- An empty field lists the packages picked on the server this session (Recent), then every folder, closed but opened to
  the current package. Browse or Alt+↓ shows the folders while typing.
- A search's first package is ready for Enter. ↑/↓ move; ←/→ fold the folder or project the keys moved to (until then
  they move the caret). Click or Enter writes the package into the field. Enter on an unedited or empty field, Esc or
  leaving the field keeps the current one.
- Enter on a full path uses the listed package it names (compared without case), else takes the path as written, unless
  the keys moved to a row.
- A package that is not an entry point is tagged and can still be picked. The field says when the current package is not
  in SSISDB.

##### Flow

The switch at the top left of Steps (List | Flow; every document opens on List) draws the same draft as a graph with
Pixi (`JobStepsFlow.tsx`, `FlowCanvas.ts`, rules in `src/shared/agent/flow.ts`), sharing the execution plan viewer's
camera, zoom and label pool.

**What it draws.**

- Steps stay in step order, top to bottom, each with its number, name, type, icon and key field (database, package, run
  as, retries or command).
- The ✓ and ✗ ports lead straight to the next step; to a Quit pill; to an **End · job fails** node (the last step's Go
  to the next step; one under each port when both do); to a **Step N · not read** pill in a job with more steps than
  Varia reads; or along a lane beside the column, success on the left, failure on the right. A go-to to the step just
  below is straight and marked "→ N".
- The Start step has an entry arrow. A loop is tagged ("Loop · 3 ⇄ 4"). A step nothing reaches is dashed and tagged
  Never runs, which is not said in a job with more steps than Varia reads: there Reached from adds "perhaps steps Varia
  does not read", and a Start past the steps read is named under Flow checks.
- An action changed since the job was read is drawn in the accent and tagged "changed".
- Beside the graph (under it in a narrow pane, which then scrolls, also with the wheel over a command that has nothing
  more to scroll): the selected step's summary with **Reached From**, the **Flow checks** and the key.

**Flow checks** are warnings that never block Save, and List tags the same steps: a step that never runs (Make Start
step when its paths lead to the current Start step), a loop (Agent does not count passes), a loop with no way out, and
the last step going to the next step (Quit reporting success).

**Editing.** Click selects. Double-click, Enter or Edit step docks List's step editor beside the graph. Where the pane
scrolls, the docked editor comes into view with the focus in it when it opens, and the graph when it closes, with the
focus on the step; an editor beside the graph, opened from it, leaves the focus there. Right-click (Control+click on
macOS) or Shift+F10 opens the step's menu: Edit step, Start job at this step, Make Start step, On success ›, On failure
›, Add step after ›, Move up, Move down and Delete step (also Delete on the graph, ⌘⌫ on macOS). On macOS, whose native
menus show no items built when they open, the three submenus are pickers. Dragging a port onto a step sets Go to step;
dropping it on empty space opens that action's list; released off the canvas or without moving, it does nothing. Steps
are never reordered by dragging nodes. Empty canvas, an edge or a pill has no menu.

**View and keyboard.** The wheel scrolls, Ctrl+wheel zooms, and the toolbar has the shared zoom group: out, the
percentage (back to 100%), in, and Fit to view (which goes below 25% for a long job). A visually hidden tree of the
steps holds focus over the nodes and names each step with both actions, so the keyboard and screen readers have the
whole graph; the selection comes into view as arrows move it. When its pane changes size, the graph is placed again as
it opened, or fitted again after Fit to view; a view the user panned or zoomed stays, moving only to keep a selected
step it showed. Scrolled out of view, the graph releases its canvas and GPU context and comes back where it was. Edits
stay with the draft when the backend is lost; Start job at this step does not work then. Edit step links from History
and the copy review open Flow's docked editor when Flow shows. Forced colors, or a GPU that cannot draw, leave List, and
Flow says why.

**Show: Steps | Run | Live run** (`FlowRunPanel.tsx`, rules in `src/shared/agent/flow-run.ts`) draws a run over the
graph from History's own `agent.history` view, which runs while an overlay shows even with History closed.

- **Run** draws the run in the run box at the top of its panel, which is History's selected run: picking in either picks
  in both. History has **Show in Flow**, the panel **Open in History**. The path is bold with the order on each edge ("1
  · 3" for an edge taken twice). Each step says how its passes ended and how long they took: ×N with the last two
  passes, and its retries. A pass is a step's rows up to its first row that is not a Retry. Steps never reached fade and
  say Not run.
- The graph and the list of passes stand on one step, which only the person changes (`step-selection.ts`): by picking a
  step in the graph, the list, List or the editor, or through a command that names one, such as a link to a step. With
  nothing picked, opening Run or another run chooses its failed step once, when Run shows its rows, and none if the job
  has no step of that name now; Live run coming on before that drops the choice. A run that starts, moves on, ends or is followed never moves the selection, nor does
  switching views or a reload that renumbers the steps. Each run's list chooses the selected step's last pass; a step
  without a row in the run chooses none, and the panel says that it did not run. The step's keys, menu and buttons act
  on the step the graph shows selected. A pass of a step the job no longer has can be picked too. Then no step in the
  graph is selected, also under Live run, until a reload brings a step of that name back, which selects it, or the person picks
  another or leaves Run.
- History keeps its own chosen row. **Show in Flow** takes that row's step to the graph, and **Open in History** takes
  the pass chosen in the panel to History.
- A run whose rows History cut short draws no last edge and shows — for the steps past them. An edge the draft has
  changed since the run is left off rather than drawn wrong. A pass of a deleted step (even when a later step took its
  id), or of a step past those Varia reads, is counted in the panel.
- The panel has the run (started, duration against the usual time, invoked by, the step that failed, Agent's message),
  every pass in order and the chosen pass's message with Copy. With History's Failed on, the box lists failed runs only
  and says so.
- **Live Run** turns on by itself when the job starts and returns to the previous overlay when it ends (keyboard focus
  goes to the Show switch, and the change is announced). It rings the current step with its time on the server's clock
  against its usual time, lights both ways it can go next, and fades the steps to come: Waiting where the steps so far
  lead on success, else On failure only. Its panel has the run against its usual time, the current step (Longer than
  usual past its usual time) and Stop job.
- Finished steps come from History's rows of the running run, so while Live run shows, History's list follows the newest
  run (Failed off, unpinned). Until those rows are read only the current step is known, and past step 1 its time too is
  unknown.
- The selected step's summary keeps Edit step and Start at step. A History that cannot be read shows its error with
  Retry; an unsaved job has no runs to draw. Each step's accessible name adds the overlay's state in words. The usual
  time is per step, not per pass.

#### Saving a job

Save sends only what changed, with the version and modified date the describe read, as one batch in one transaction:

1. The job is resolved by name and its immutable `job_id` (50010).
2. The STALE guard compares `version_number` and `date_modified` under `UPDLOCK, HOLDLOCK`, so no other save lands first
   (50011).
3. The job's own changes, then its removed alerts: each is checked to still run this job before
   `sp_update_alert @job_id` detaches it (the zero GUID).
4. The steps, then the schedules (below).

Every call checks its return code (50012 with the call's index), so nothing commits unless all of it does. A refusal
lands on the field or section the failing call changed ("Saving step 2 was refused"), and the document keeps the edits.
msdb's "does not exist" for an owner, operator or alert is a `SQL_ERROR` there, since `NOT_FOUND` means the job itself.

`STALE`, or `NOT_FOUND` for a job no longer under its name, opens a field-by-field compare of what the server and you
changed, with a choice for each field both changed: Reload and keep my changes, or Discard mine and reload. The compare
finds a renamed job by its id. A job deleted and created again under the name is not compared; Reload opens it. Reload
and keep my changes matches steps by name: steps you did not touch take the job's version now (another session's
renames, deletes, inserts and Start step stand), your edits land on the step you edited at its current number, and the
compare's Steps row says what each side added, deleted, edited or reordered. A session that attaches a schedule to the
job does not change its version, so the guard does not see it.

**Step save order.** msdb renumbers as it goes: deleting or inserting a step shifts ids and rewrites go-tos, and step
names must stay unique at every call (14261). So step numbers are never sent as they stand. The planner
(`planAgentSteps`, `src/shared/agent/steps.ts`) sends:

1. Deletes, highest id first.
2. A temporary `__varia_step_<32 hex>` name for every surviving step at its id (with neutral T-SQL content, since
   `sp_update_jobstep` checks every argument it is not given against the stored step).
3. New steps at their final ids, also under temporary names.
4. Each step's whole content, written into its final id with every argument.
5. `sp_update_job @start_step_id`, when the Start step moved.

With no add, delete, move or rename, only the changed steps' writes go. Writing whole contents by id means a swap or
rotation never depends on msdb's renumbering. The Script drawer shows SSMS's shape (`BEGIN TRANSACTION`, each call
followed by `GOTO QuitWithRollback`) by name with literal values.

#### New Job and Create Job Like This

**New Job** (a Jobs folder's or job's menu, or the palette) opens a start panel: Blank job, or Copy an existing job.
Nothing is created until Create, which runs `sp_add_job`, its steps' `sp_add_jobstep`, `sp_add_jobserver` and its
schedules in one transaction.

**Create Job Like This…** (a job's menu, Job Activity Monitor for one selected job, the palette, and New Job's Copy an
existing job) opens New Job filled from the job's describe ("Copy of …"; `src/shared/agent/create-from.ts`).

- It copies General, Notifications and every step with its flow, retries, output and logging. It is saved disabled
  unless Enable when saved is on, and owned by the login (sysadmin keeps the source's owner and may change it).
- Each schedule is shared by default (`sp_attach_schedule` under its version guard), copied as a new schedule
  (`sp_add_jobschedule`, named "… (copy)"), or left out. One whose version could not be read can only be copied.
- History and the alerts that run the source are not copied: an alert runs one job.
- A **Changes from source** section leads the document: Replace across the copy, Name, Owner and Enable when saved, each
  step's key fields (a T-SQL step's database and command, an SSIS step's package and environment, any other type's
  command) with Edit command and Change package going to Steps, each schedule's choice, and what is and is not copied.
- **Replace across the copy** is one find and replace over the job's and steps' names, step commands (which hold SSIS
  package paths), output file paths and copied schedules' names, never a shared schedule's. A preview lists each match,
  ticked until unticked; an edit since the preview asks for a new one.
- An SSIS step whose package differs from the source's reads that package, so required parameters without a value show
  with Set it now.
- Fields that differ are marked Changed, and **Compare with source** opens a popover with every difference.
- It saves through New Job's own save. A source with more steps than Varia reads (`stepsPerJob`) cannot be copied here;
  Script Job As › CREATE copies it whole.

#### Create several

**Create Several…** on Changes from source turns the copy into a table in the same tab, one row per new job, with the
copy as the template (`src/shared/agent/create-several.ts`).

- An empty cell uses the template's value (grey). A typed one overrides that field for that row only (accent edge);
  clearing it goes back.
- Columns opens with Name, each step's key fields but its command, each schedule's choice, and Enabled. It offers every
  other field: Owner (sysadmin only), Category, Description, the e-mail and pager operators and levels, the event log
  and delete levels, and each step's name, command, retries, retry minutes, output file and Run as. A row that copies a
  schedule names it after the row's job ("Job – Schedule") unless it was renamed.
- Fill: Add row, Duplicate row, Paste rows (tab-separated lines, one cell per visible column, also when pasted into a
  cell; at most 100 rows) and Fill names (`{n}`, `{package}`, `{database}`, `{source}`). Fill names, Paste rows and
  Columns open over the table, and what is typed in them stays when they close.
- Check, the last column, stays in view while the others scroll under it, and a field reached with the keyboard scrolls
  clear of it.
- The selected row's details list every field that differs from the template, with Reset for those not in a visible
  column. **Open Full Editor** opens the row as an unsaved job tab ("Row n · name") whose edits go straight back to the
  row (shown as Other changes). Save and Reload are off there, it is read-only while the table shows its review or
  results, and a row removed or created meanwhile leaves the editor a copy of its own.
- Checks run before anything is sent. A duplicate name among the rows, a name msdb already lists, a cell that cannot be
  used and every error New Job's save refuses block a row. Warnings (a required SSIS parameter without a value, an
  operator not notified) only show.
- **Review and Create** lists what each row sends and the rows it skips. Create sends each row as its own New Job save,
  one after another. Created rows lock with Open; a failed row says msdb's error and was rolled back; a lost connection
  marks the row on its way unknown and sends no more; while the server is gone the header says **Disconnected** and the
  rows stay where they are. If any jobs remain, **Back to the Table** lets you fix and retry those rows.
  **Enable the created jobs** reads the job list once for their ids, then enables each with its own result.
- The focus: **Create Several…** and a row's **Back to the Table** put it in the selected row's Name, **Open full
  editor** in the editor, **Reset** on the next difference's Reset (after the last one, in Name), and the review and the
  results on **Back to the Table**. When every job was created, the results focus **Close** instead.

#### Schedules section

The job's schedules in a resizable list, each with its short "when" and whether other jobs share it (or, in its place,
what stops Save) on two lines that are cut rather than wrapped, and the selected one edited in place
(`src/shared/agent/schedule.ts` for the encoding, sentences, presets, runs and free-slot check;
`src/shared/actions/agent-schedule.ts` for the saves).

- **Editor.** SSMS's fields (Occurs, Daily frequency, Duration), with [time fields](#time-fields) and the platform's
  date field, preset chips that only fill those fields, without moving them, as choosing a frequency does not either
  ("Every day at…", "Weekdays at…", "Weekly on…", "Every N minutes", "Monthly on day…", and under More… agent start, CPU
  idle and one time), SSMS's sentence and the next five runs in server time. **No end date** is a box beside the end date;
  unchecking it puts back the date the schedule was read with, or a year on. Disabled, agent-start and idle schedules
  say why they have none. An ending time of 00:00 is 23:59:59, as msdb stores it. Past SSMS's own limits that msdb
  accepts, such as every 365 days, the editor warns instead of refusing. A schedule as read is checked only once it is
  changed. Managed Instance offers no CPU idle and refuses a schedule set to it; an idle schedule warns where Agent has
  no idle CPU condition.
- **Free-slot check** (sysadmin): this schedule's next runs, each lasting the job's usual duration (the median of its
  last 10 successful runs, or a minute when it has none, never under a second), against the runs of every other enabled
  job's schedules lasting theirs.
- **Shared schedules.** A notice above the fields names the other jobs on one line (an **Also used by** card under the
  fields lists them all), counts those the login cannot see and says a change applies to them too, with **Copy for this job only**
  (detach the shared one as read, add a copy that keeps the edits). Once its name, Enabled or timing changes, the notice
  turns into a warning in the same place. Neither that nor the read that names the jobs changes its height, so no field
  moves; for a rename alone it says the other jobs take the new name, not that their runs change. Copy keeps a changed name (an unchanged one gets "(copy)").
- **Rights.** A schedule the login neither owns nor may change is read-only with Copy, in an **Also used by** card. One msdb hides from the login
  (another login's, below SQLAgentReaderRole) can be neither removed nor copied, since `sp_detach_schedule` could not
  find it.
- **Add** searches the shared schedules the login can see, whoever owns them, by name or by when they run ("night",
  "every 15 minutes", "sunday"). A match shows a preview with Attach; New schedule starts from SSMS's defaults, named
  from the search.
- **Remove** marks the schedule removed with Undo and a choice: detach it and keep it, or (its owner and sysadmin)
  detach it and delete it when no job uses it.

Nothing reaches the server until the job's Save, which runs the schedule calls last: `sp_detach_schedule` (with
`@delete_unused_schedule` for delete, so msdb deletes only an unused schedule, unseen jobs included, and never fails the
save over it), a guarded `sp_attach_schedule` for each picked one, a guarded `sp_update_schedule` for each edited one
(after the attach, which leaves the schedule's version as it is) and `sp_add_jobschedule` for each new one. A guard
compares the schedule's `version_number` and `date_modified` (`sysschedules_localserver_view`, `UPDLOCK, HOLDLOCK`), so
a schedule changed since it was read is `STALE` on the Schedules field and nothing commits. For a new job there is
nothing to compare: its attached schedules are read again and take the new versions, and the next Save names them.

#### History

Run analytics above a resizable list and detail (rules in `src/shared/agent/job-history.ts`; `JobHistoryService`,
`JobHistory.tsx`).

- **KPI tiles**: success rate, failures and the last failure's date, median duration of the succeeded runs shown, P90
  duration, trend and current success streak. The trend compares recent successes with earlier ones and warns when the
  recent runs are more than 10% slower. Running and unknown outcomes do not count toward the rate or streak.
- **Duration chart** (`ChartView`, `variant: 'bars'`): bars colored by outcome, a dashed line at the median, named in
  the margin at its end, and a band over the middle 50% (P25 to P75). Succeeded is `charts.succeeded`, as in SSIS run
  history, and Unknown a gray outline, so it reads as no outcome. In high contrast each outcome has its own pattern in
  the chart, its key and the step bars. Click a bar, or use the arrow keys, Home, End, Enter and Escape. Dense bars are
  grouped by pixel column, and a bar is at most 40 px wide, in the middle of its place. Choose 20, 50, 100 or All (up to
  1,000 runs); each sample reads at most `max(window, 50)` rows, and unchanged samples skip rendering.
- **Runs list** (All or Failed): up to 200 runs at first; **Show more** does not change the chart or tiles. Under
  **Failed**, the header shows, after the chart's key, when **All** was last sampled and flags any newer failure in the
  list. The tab's count is of every run read, whatever the filter and the window list. A failed run says the step that
  failed once its steps were read; until then only the last step that ran, which is all Agent's outcome message names.
- **Per-step breakdown**: the run's start in server time, duration against the usual time, invoker and outcome message,
  then each step with a bar colored by outcome, a marker at its usual duration, the difference and a retry count. The
  usual time (here, in the header, in Vitals and in the run view, always as hh:mm:ss) is the median of the last 10
  successful runs, so it can differ from the Median tile. A step's usual duration is of its passes together: for a step
  that ran more than once the difference is on its last pass only, marked **total**. The slowest step is named. The last
  failed step opens with its full message (`agent.historyMessage` for text cut in the grid), **Copy**, **Edit Step**
  (the step of that name as the job is now) and **Start at Step**.

**SSIS execution.** A step whose complete message identifies a single SSIS Catalog execution offers **SSIS Execution**:
choose the connected server that hosts the catalog, then **Inspect Candidate** or **Inspect Beside**. The same execution
number can exist on several servers, so compare the package and time with the job step first. The snapshot is read-only
with no Stop or Re-run, and cannot be the source of **Compare Executions**; start a comparison from a catalog's menu
instead. The activity drawer and run tabs offer the same. For an ambiguous or shortened reference, **Look up in
Operations** opens a server's [Operations](integration-services.md#the-integration-services-document) with your filters
kept; **Back** returns to its previous view. After a disconnect, History hides the server link in the message and
disables the step table's **SSIS #** buttons until fresh rows arrive.

**While the job runs**, the section starts with the run view: elapsed time by the server's clock (none where the start
is unreadable, never a guess) against the usual time, each step's state (finished steps as their rows say, the step
Agent reports as Executing or Between retries, the rest Waiting; — while the run's rows are not read or not selected)
and Stop. A step or the run ending reads History again at once while it shows. Saved edits apply from the next run,
which the view says.

The section is one `agent.history` view with one checked job and `usual: true`, which adds a table of the usual
durations (a step's rows in a run added up). It opens with a job that has run, for the header's duration and usual time,
else when a run ends or something first draws from it. While the document is active it runs with History open, under a
Flow overlay that draws a run, and, whichever tab shows, while the header waits for the last run (up to three more
samples when a run ends, and again after a reconnect, Reload or Save while the duration is missing); otherwise it rests.
Under **Failed**, a second, unfiltered view runs only while the header waits for a run the filter hides. A job not saved
yet has no History. All jobs' history in Log File Viewer opens the viewer with this job checked.

### Compare and copy jobs across servers

Both compose `actions.describe`, `actions.execute` and `actions.script`; there is no RPC of their own
(`src/shared/agent/job-promote.ts`, `JobDiffService.ts`, `JobDiffDocument.tsx`).

**Compare Job Across Servers…** (`agent.compareJob`: Object Explorer's job menu, Job Activity Monitor, Fleet, where two
selected rows compare directly, Job Properties and the palette) picks a job on any connected server that runs Agent,
starting with those of the same name. The document, under the shared header (both servers and the path before the job's
name, the number of differences, then the verbs), compares **General**, **Steps** (aligned, with a read-only Monaco diff
of the command, `Side by side | Inline` at any width), **Schedules** and **Notifications & Alerts**, with **Swap
Sides**, **Refresh** and **Copy Diff Summary**. Jobs with more than 50 steps or a cut command never report Identical. It
then offers one of:

- **Update Right Job…** when the right server has a job of that name. It matches steps by name onto the destination's
  step IDs and keeps the destination's owner, enabled state, notification and cleanup settings, schedules, and a matched
  step's proxy when the source step has none, noting proxy changes by name. Steps only the destination has are flagged
  for removal; on Production they block until confirmed or kept. Keeping one restores its predecessor's flow, and a kept
  step that nothing reaches blocks a Production Save. The Production confirmation names the removed steps and proxy
  changes. It saves under the usual STALE guard.
- **Copy Job to Right Server…** to create a new job there, also when the right job is missing.

**Copy Job to Server…** (`agent.copyJobToServer`) opens a New Job draft on the destination: disabled by default, proxies
mapped by name, schedules copied as local ones. A live **Destination preflight** panel checks:

- step types the destination's platform cannot run (`platformSubsystems`), and proxies, alerts and CPU-idle schedules on
  Managed Instance;
- a job of the same name (Rename, or **Update existing**), and in update mode the steps it would delete (blocking on
  Production until confirmed or kept);
- missing databases, operators, categories and SSISDB packages (cached per package path and connection, with **Re-check
  package**);
- missing, cleared or unsupported proxies, which block Save on steps other than T-SQL, on Managed Instance too, until
  mapped to an active proxy there or confirmed to run as the Agent service account.

Creating or updating a job on a Production server needs a confirmation.

### Schedules document

Manage Schedules (the Jobs folder's menu and the palette) and New › Schedule… on the Agent node open one document per
connection ("Schedules - server"), in place of SSMS's Manage Schedules dialog. The header counts the schedules. It has a
`Grid | Timeline` switch, All, Unused and Disabled views, and a filter that matches schedule names, job names (sysadmin,
whose read has the links) and when schedules run.

- **Grid**: name (a dot after it marks unsaved changes), when, an Enabled switch that saves at once, the Jobs count, **Used by** (the first job and how many
  more, with a **Shared** tag where more than one job uses it; all of them in its tooltip and for screen readers; below
  sysadmin the count, until the schedule is selected and its jobs read), **Next Run** and owner.
- **Detail**: the selected schedule's editor (the job document's), its next five runs and the jobs using it, with Attach
  and Detach. msdb allows only jobs the login owns (any for sysadmin), on any schedule the login can see; another
  login's schedule takes only these job changes. Below sysadmin, Attach waits while the schedule's own jobs are read; a
  failed read offers Read again, and Attach, since msdb refuses a job that already uses it.
- **Edits** are kept per schedule until saved, each guarded by the schedule as its edit began, so neither Refresh nor
  the read after another save lets it pass over someone else's change. A STALE save reads again and shows their change
  with yours on top, to save again. Closing asks Save / Don't Save; Save saves each changed schedule in turn and stops
  at the first refused. Only a save under way stops the close.
- **Shared schedules.** A schedule more than one job uses has a notice above its fields naming those jobs, each a link,
  on one line (its tooltip and Jobs using it list them all), and saying which are still being read or could not be listed. A
  change to the name, Enabled or timing turns it into a warning in the same place. Its height stays the same through that, the
  read of the jobs and another Attach. Save reads "Save ·
  changes n jobs", counting the draft's attaches and detaches and the jobs the login cannot see. For a schedule that only
  the draft's Attach makes shared, the warning is under the fields. **Save as new schedule** moves the edits to a new schedule's draft (named "… (copy)" unless the name was changed) and returns the
  shared one to its settings as read, keeping its job attaches and detaches. The new schedule starts with no jobs:
  attach the ones that should use it before Create. With another new schedule unsaved, it goes to that one first.
- **Roles.** Below sysadmin the Enabled switch works on another login's schedule only for a member of
  SQLAgentOperatorRole (read once through `agent.profile`); it sends `sp_update_schedule` only the schedule and
  `@enabled`, as msdb allows that role. `sysjobschedules` is closed to these logins, so a schedule's jobs are read when
  it is selected (`sp_help_jobs_in_schedule`, which shows SQLAgentUserRole only its own), and Unused counts every job,
  the unseen included.
- **New Schedule** and **Duplicate** edit a draft that Create adds. **Delete** asks at the bottom edge of the
  details, with the focus on Cancel (Escape cancels too), and never forces, so msdb refuses one a job uses (`IN_USE`,
  14372), and says how many jobs.

Every change is the `agentSchedule` object action on the Agent node, one transaction each: `create` (`sp_add_schedule`,
then guarded attaches), `update` (the guard, `sp_update_schedule` with what changed, guarded attaches and detaches),
`enable`, `disable` or `delete` (`sp_delete_schedule` without `@force_delete`, which the lint also refuses). Each job's
`version_number` is checked before it is attached or detached.

### When schedules run

The next runs, the free-slot check and the Timeline follow SQL Server Agent's own rules, checked shape by shape against
the next run Agent writes (`tests/agent-schedule-live.test.ts`).

- A daily schedule's every-N days and a relative monthly one's every-N months count from its start date. A weekly or
  monthly every-N cycle counts from its first run on or after now (or the start date) when the schedule is saved or
  attached, and from Agent's own runs after that.
- So where the read has sysadmin's links, a saved, unchanged, attached schedule counts from Agent's next run, taken from
  the first of these that applies:
  1. The job's `sysjobactivity.next_scheduled_run_date` (rewritten as soon as a schedule changes), when it is a run of
     that schedule on the cycle of the pair value below, or of a save less than 30 minutes old. It is the job's earliest
     run across its schedules, so another schedule's run in this one's off week does not count.
  2. `sysjobschedules.next_run_date` (rewritten every 20 minutes), when it is a run of the timing as read and the
     schedule was saved at least 30 minutes earlier.
  3. The schedule's last save (`date_modified`), where Agent restarted the cycle.
- For the schedule itself, the cycle is the one every job using it keeps, or none when they differ. The Pick preview,
  Attach schedule, an edited timing and everything below sysadmin count from now.
- A repeating daily window that crosses midnight (22:00 to 04:00) runs on past midnight after a run day, stepping on
  from its start time, but not past the end date. A weekly, monthly or relative one stops at midnight, which the editor
  says. Weeks start on Sunday. Agent passes over a run less than about a minute after it computes.
- Not followed: a relative schedule with a future start date whose start month's occurrence falls before that date, for
  which Agent writes no next run at all; and a job attached to a saved schedule less than 30 minutes ago whose job-wide
  next run is another schedule's, which counts from the schedule's save rather than its attach.

### Schedules Timeline

The Schedules document's Timeline (`src/shared/agent/timeline.ts`, `TimelineView.ts`) is a Gantt chart from now over the
next 24 hours or 7 days. For sysadmin it has one row per job, from the links and each job's usual duration (a minute
without one); below sysadmin, one row per schedule some job uses. Rows are in the order they next run, with disabled
jobs and schedules dashed.

- **Overlaps.** Runs of two jobs that meet are flagged and listed under the chart ("Overlap 02:30–02:48: Backup starts
  once during Nightly."), with Open on the schedule: at most 20, the rest counted, folded when there are several. A job
  whose usual run outlasts the gap to its next start is called out, as Agent skips a start while the job runs.
- **Moving around.** Zoom with Ctrl+wheel, + and -; scroll with the slider or Shift+wheel; Show all. Hovering a run
  shows its times, schedule and usual run. Clicking it or Enter opens the job; Shift+click or Shift+Enter its schedule.
  The chart is a grid: Up and Down move between rows, Left, Right, Home and End between runs, each announced.
- **Bounds.** At most 200 rows and 40,000 runs, shared evenly over the rows (2,000 a row), and two million overlap
  checks; each cut is said. Runs closer than two pixels draw as one bar. The filter applies; All, Unused and Disabled do
  not.

### Alerts and operators

`agentAlert`, `agentOperator` and `agentOperators` (docs/object-actions.md). An alert or operator opens in its own tab
from its node (Enter, double-click or Properties) or the palette. New Alert… and New Operator… are on the Alerts and
Operators folders, their rows, the Agent node's New submenu and the palette, and create nothing until Create. Alerts are
SQL Server on Windows only (`NOT_SUPPORTED` on Linux and Managed Instance). Only sysadmin writes alerts and operators, so
the documents open read-only for the other roles. The menu items show for every login: below sysadmin the Alerts folder's
Add Recommended Alerts… opens Operators and Notifications read-only and reports the reason.

Save sends only what changed as one batch in one transaction (`AgentSql.ObjectBatch`). An existing object's batch opens
with its identity guard (name and id; 50010 `NOT_FOUND` when it was replaced), and a refusal names the call that failed,
with the edits kept. The Script drawer shows the same calls with literal values. Enable, Disable, Rename and Delete on
alert and operator rows go through the same batches.

#### Alerts

One screen; the header shows when the alert last fired and how often.

- **When**: a SQL Server event (an error number or a severity, a database and a "Message contains" text) or a
  performance condition (object, counter, instance, comparison and value, with the counter's current values read through
  `agent.counterValues`). msdb wants a value that starts with a digit, and an instance for a counter that has them. A
  WMI alert's When is read-only; its Then and Options can change.
- **Then**: a job to run, and the operators to notify as chips with E-mail, Pager and Net send toggles, an "Add an
  operator" pick and an inline New operator created in the same save.
- **Options**: the delay between responses, the error text in e-mail, pager or net send, an additional message, and
  Reset count (sysadmin), which is saved with the alert.

**Add Recommended Alerts…** creates any of severity 17 and 19 to 25 and errors 823 to 825 the server has no alert for
(whatever its name), each with an operator if one is picked.

#### Operators

- **General**: name, enabled, the e-mail, pager and net send addresses, Send test e-mail, and when the operator was last
  e-mailed and paged.
- **Pager duty**: the days, and each day kind's hours as [time fields](#time-fields) without seconds. An edited time is
  saved in whole minutes; undoing an edit keeps the stored time as it was.
- **Notifications**: the alerts that notify it, each a method toggle, and the jobs that notify it, read-only.

**Send Test E-mail** runs `sp_notify_operator` through Agent's own Database Mail profile. It is refused before anything
is sent when Agent has none, the operator is disabled or Database Mail XPs is off. The Agent mail check (Database Mail
XPs, a profile, Agent using it) shows on the operator and among an alert's warnings. **Delete** on an operator that
alerts or jobs notify offers Reassign to (`sp_delete_operator @reassign_to_operator`).

#### Operators and Notifications

**Operators and Notifications…** (the Alerts and Operators folders' menus or the palette) opens one document per
connection ("Operators and Notifications - server"). It has two tabs, read-only when there are more notifications than it
reads at once.

- **Alerts Matrix**: one row per alert, one column per operator, each cell cycling none, E-mail, E-mail and Pager,
  Pager. Save sends one `agentAlert` save per changed alert, in turn, and says how many saved if one is refused. The
  side pane opens the selected operator, sends a test e-mail, or deletes and reassigns it (not while the grid is
  read-only, when it cannot count what notifies the operator).
- **Jobs Notifying Operators** lists the jobs that notify operators.

### Proxies and credentials

`agentProxy` and `credential` (docs/object-actions.md).

**A proxy's document** ("Proxy Account Properties - FileShareWriter") opens from its node (Enter, double-click or
Properties). **New Proxy…** is on the Proxies folder, a subsystem's folder (the proxy starts active to it), Unassigned
Proxies, a proxy and the Agent node's New submenu. Managed Instance has no proxies. Only sysadmin reads or changes them;
below it the describe answers `PERMISSION_DENIED`.

- **Proxy & Subsystems**: name, credential, description, enabled, and every subsystem but T-SQL. The credential is
  picked, or created in place (name, identity, password and its confirmation) for a login with ALTER ANY CREDENTIAL.
- **Principals**: the logins, msdb roles and server roles that may use it, picked or typed. msdb ignores a grant to a
  sysadmin member, who may use every proxy anyway.
- **References**: the job steps that run as it.

Save sends only what changed, under the `proxy_id` the describe read (`NOT_FOUND` for a proxy renamed or replaced
since), in two batches. First, in one transaction: CREATE CREDENTIAL when the save makes one, `sp_add_proxy` or
`sp_update_proxy`, and the subsystem grants and revokes. Then, without a transaction, the principal grants and revokes,
because msdb checks a principal that is not a login with `EXECUTE AS LOGIN` inside TRY/CATCH, which dooms any open
transaction (3930). A refused first batch changes nothing and keeps the draft. A refused second batch leaves the rest
saved, so the document reads the proxy again and shows which principal was refused. Rename and Delete are object actions
(Delete Object reads the proxy's id; Rename from the tree finds it by name).

**A credential's document** ("Credential Properties - …"; Security › Credentials, on SQL Server and Managed Instance;
New Credential… on the folder or a credential) has **Credential** (name, identity, dates) and **Used by** (the proxies
that run as it with their subsystems, then their job steps; sysadmin only). Without ALTER ANY CREDENTIAL it opens
read-only. SQL Server never returns a secret, and an ALTER CREDENTIAL without one clears it, so the password starts
empty behind the **Change identity and password** switch and Save sends both, behind a STALE guard on the credential's
id, name and `modify_date`. New Credential lists the server's enabled cryptographic providers when it has any.

**Secrets.** The password fields are uncontrolled. What is typed lives only in the renderer's per-document secret slot
(a snapshot learns only whether it is set, confirmed, well formed and within `credentialSecretChars`) and travels only
in that one `actions.execute`'s `secrets.secret`. The slot is emptied after Save, on Reload, when the proxy goes back to
an existing credential, when the change is unchecked and when the tab closes. The backend builds the statement on the
server from parameters (the name through `QUOTENAME`, the identity and secret quoted by a binary-collation `REPLACE`),
never logs it, scrubs the secret from any error text, and Script writes `<secret>` in its place.

### Log File Viewer

One document per connection ("Log File Viewer - server"), focused if open with its sources replaced: job history unchecks
the error logs, and a log unchecks the jobs. Job › View History,
the Agent node's and the Jobs folder's View History, Job Activity Monitor's View History (the selected jobs, at most
`historyJobs`), View Agent Log on the Error Logs folder (Current) or a log (that log, with no job checked), Management ›
SQL Server Logs and the palette's SQL Server Agent: View History open it. The first list takes the focus; opened for a
job by its name, a header button has it until the jobs are read, then the runs, unless the user has pressed something
meanwhile (`LogViewerService.show`). A list that a refused or failed read takes away passes it to the header.

The header has a **Sources** toggle, a **Recycle** menu, Refresh, Delete History… and the Live pill; in a narrow
document the commands show as icons. Recycle's **Agent Log…** and **SQL Server Log…** always show, and one that does not
apply is grayed and says why. The **Select logs** rail has a search, the jobs the login may see with All jobs, and the
error logs; at most `historyJobs` jobs may be checked unless all are. The filter bar has Window (24 h, Last 7 days,
30 days or All), Outcome, a text filter, Step # and Clear. The window uses the server's clock from the same sample.
**Filter Runs** matches job names, step names and messages. **Filter Logs** matches error log messages. When you
check both jobs and error logs, **Filter Text** searches both. **Filtering…** means the viewer is still
waiting for new error log rows. With both logs selected, the indicator stays until both have answered.
Each Message column takes the width the others leave
(`fillColumn` in `GridView.ts`), unless you size it. When no entries match, the viewer clears the message
and keeps reading. An empty archive leaves the other checked logs visible.

While Agent cannot run jobs, a header chip (**Agent stopped**, **Agent XPs off**, **Agent unavailable**) says why, as in
Job Activity Monitor but without **Start Agent…**; with Agent stopped it says that no new job history is written.
**History not read** (with Retry) stands over the runs read before when a later read fails.

Opened for a job by its name, the viewer shows that job checked at once. **Loading job history…** stands in place of the runs
until the first read of the checked jobs and window answers; only then does it say that there are no runs.

#### Job history

- **Read** (`agent.history`, docs/live.md). `sp_help_jobhistory` with `@mode = N'FULL'`, which every Agent role may
  call, for each checked job by its id or for all, with `@start_run_date` for the window. A multi-server job, which msdb
  answers by id with its target servers, comes from the every-job read. A read holds at most `historyRows` rows and says
  it was truncated; checked jobs not yet read are then left out and counted in a note. A checked job deleted since is
  skipped.
- **Runs.** `sysjobhistory` has no run id: Agent writes each step's row as the step ends (one per retry attempt) and the
  job outcome row last. The backend groups rows by each job's outcome rows: the steps after one outcome row and up to
  the next belong to the next run. Steps with no outcome row read In progress when the job is running and started at or
  before them, else Unknown (Agent stopped or restarted during the run), or In progress or unknown when Agent XPs is 0
  and the service is not read as stopped; the Unknown and In progress filters keep those.
- **Edges of the window.** The read starts a day before the window, which keeps runs by their start, so a run Agent
  never finished stays Unknown in any window. A run longer than about a day has its outcome row outside the read, so its
  later steps read Unknown with a message that a wider window reads it. Steps of a run that spans a daylight-saving
  fall-back can read as an Unknown run, as msdb stores local times.
- **Removed last runs.** Agent deletes the oldest rows past Maximum job history log size or Maximum rows per job
  whenever any job writes history, and purges delete rows too, but neither touches a job's last run (`sysjobservers`).
  So a run from today can be gone. The grid lists such a run with its outcome tagged `· history deleted`, the start and
  outcome `sp_help_job` reports, blank duration and steps, and a message that explains it: for a checked local job whose
  last run falls in the window, whose history the read holds back to it, and with no outcome row of that start. It
  passes the outcome filter by that outcome and the text by the job's name or "history deleted", never a step filter. A
  warning under the filters counts them, with **Agent Properties…** opening the History page. None are listed for a cut
  every-job read, a last run older than a cut read's oldest row for that job, a window whose server clock was not read,
  multi-server jobs (whose history lives on their targets), or in the job document's History.
- **Filtering** by outcome, text or step and selecting a run recompute at once in backend memory without SQL; only the
  sources and the window read msdb again. The text keeps runs whose job name, a step name or any row's message contains
  it, ignoring case.
- **Steps and message.** Selecting a run shows a loading state until its own step rows arrive, then lists them beside
  the selected row's message with Copy. The grids cut messages at `gridMessageChars`; the details pane reads a cut one
  whole through `agent.historyMessage` (`sysjobhistory` by instance, or, when msdb refuses that table,
  `sp_help_jobhistory` narrowed by `stepId` and `runDate` when known).
- **Delete History…** deletes the checked jobs' history, all of it or only rows older than a number of days, weeks or
  months counted back from the server's clock, after a confirmation naming the jobs. `deleteJobHistory` calls
  `sp_purge_jobhistory` once per job with `@job_id` (and `@oldest_date`) in one transaction and reports msdb's messages.
  Below sysadmin and SQLAgentOperatorRole it is offered only with EXECUTE on `sp_purge_jobhistory`, and msdb lets such a
  login delete only its own jobs' history: 14392 is `PERMISSION_DENIED`, Agent XPs off `AGENT_STOPPED`. Each job's last
  run stays, and shows as above.

#### Error logs

When both SQL Server's and Agent's error logs are checked, their rows merge newest first into one grid (Date, Log,
Source, Message) with one **Log row details** pane. Job history keeps its own grid, as its columns differ; with logs
checked and no job, only the log grid shows. The window and the message text are shared with the runs; the text is
`xp_readerrorlog`'s search argument. A read holds at most `logRows` rows, newest first. Managed Instance reads through
`sp_readmierrorlog`, oldest first, so there its truncation note says the oldest rows were kept. Where the server lists
no archives, as on Linux, Current shows alone.

- **SQL Server error logs** (`server.errorLog`; `agent.errorLogs` with `source: 'server'`; `xp_enumerrorlogs 1`,
  `xp_readerrorlog <log>, 1`) are on every SQL Server, Express included (where the Agent sources are disabled), and on
  Managed Instance, not on Azure SQL Database. Archives whose last write is before the window are skipped. A row's tone
  follows its parsed `Severity:` (16 and up error, 11 to 15 warning, 10 and below none), and keywords only when there is
  none. **Recycle SQL Server Error Log…** (Recycle ▾ › SQL Server log… in the viewer; `recycleServerErrorLog`,
  `master.dbo.sp_cycle_errorlog`) works on box SQL Server only, then reloads Management › SQL Server logs.
- **Agent error logs** (`agent.errorLog`, `agent.errorLogs`, sysadmin) are listed as "Current - date" and "Archive #1 -
  date", in archive order. Object Explorer's labels come from the same parser (`ErrorLogTime`). **Recycle Agent Error
  Log…** (Recycle ▾ › Agent log… in the viewer, the Error Logs folder or a log, or the palette; `recycleAgentErrorLog`,
  `msdb.dbo.sp_cycle_agent_errorlog`) is sysadmin only and not offered on Managed Instance; Agent stopped or Agent XPs
  off is `AGENT_STOPPED`. The viewer and Object Explorer's folder then read the logs again.
- Both recycles ask first with Cancel focused, so Enter recycles nothing.

### SQL Server Agent Properties

A modal dialog on the Agent node (docs/object-actions.md).

- **General** shows the service account, whether it starts automatically and the error log (read-only; a note names
  `msdb.dbo.sp_set_sqlagent_properties` for it and for the Advanced, Alert System, Job System and Connection settings,
  which the dialog does not have), with switches for SSMS's "Auto restart SQL Server if it stops unexpectedly" and "Auto
  restart SQL Server Agent if it stops unexpectedly".
- **History** shows a **Current log usage** meter, SSMS's "Limit size of job history log" switch, "Maximum job history
  log size" (2 to `historyMaxRows`, or no limit) and "Maximum job history rows per job" (1 to the log's size).
- **What this keeps** lists the jobs with the most history, with the rate written over the last `retentionDays` days and
  how long it lasts under the limits now and under the ones being typed: rows per job over the job's rate, or the log's
  size over every job's rate where that is less, which a note points out, since Agent then removes the oldest rows of
  any job. Reading every job's history needs sysadmin; below it the table says why it is missing.
- **OK** sends only what changed through `sp_set_sqlagent_properties`, with NULL for the rest, which msdb leaves as it
  is. The two sizes go together, since msdb checks one against the other.
- **Delete old history now** is not a setting: it deletes every job's history older than a number of days, weeks or
  months (up to `purgeCount`), and shows the cut-off and about how many rows go. Delete history… asks inline with Cancel
  focused, naming the server, the cut-off and, when the server's clock is in another time zone, "(server time)". It runs
  at once, apart from OK; the dialog reads the history again and keeps unsaved changes. The server computes the cut-off
  from its own clock (`GETDATE()`), never later than the one the confirmation showed, and the batch THROWs before the
  purge if it is NULL.

msdb grants `sp_set_sqlagent_properties` to no role, and Managed Instance refuses it. Below sysadmin and on Managed
Instance the dialog opens read-only with the reason. On Linux, mssql-conf sets Agent's settings and the procedure's
registry writes end the session, so the settings are read-only there, and Delete old history still runs. The backend
reads the platform itself: a settings write and its Script are refused `NOT_SUPPORTED` before any connection opens, or,
when the connect probe could not tell, before msdb is called. A purge msdb refuses (14392) is `PERMISSION_DENIED`, and
Agent XPs off is `AGENT_STOPPED`.

### Script As

A job, alert, operator or proxy node offers SSMS's Script Job as (Alert, Operator, Proxy), each with CREATE, DROP and
DROP And CREATE to a new query, a file or the clipboard ([docs/scripting.md](scripting.md)). SMO writes the script
through `ScriptPipeline`, which never executes it: `USE [msdb]`, then the procedures SSMS writes (`sp_add_job` with its
steps, schedules and target server in one transaction, `sp_add_alert`, `sp_add_operator`, `sp_add_proxy` with its
subsystems, which SMO leaves out for a Linux server).

- A proxy's script names its credential, never a secret. An alert's leaves out its notifications, as SSMS's does.
- The preflight (`agentObject`) reads the object by name in msdb through the scope wrapper, a job from `sysjobs_view`
  with its category, since SMO finds a job below `JobServer` by name and category. A job name two jobs share (a
  multi-server job and a local one) is refused as ambiguous.
- A login in SQLAgentUserRole alone scripts its own jobs. msdb refuses it the alert, operator and proxy tables, which
  Object Explorer does not list for it either.
- Below sysadmin and SQLAgentOperatorRole, SMO names a step's proxy only if msdb shows that proxy to the login. A job
  with a step other than T-SQL that names no proxy is scripted with a warning to check its steps.

Search Objects' details pane shows the same CREATE script beside an object's live properties.

## UI layout and contracts

- **Shells and scrolling.** Job, Alert, Operator, Operators and Notifications, Proxy and Credential documents use
  `ObjectInspectorFrame` (`surface="full"`, Ctrl+1..9 or ⌘1..9 between tabs). `layout: 'flow'` scrolls the document;
  `layout: 'fill'` gives full-height split and grid tabs (Job Steps, Schedules and History; both Operators and
  Notifications tabs), so no surface nests vertical scrollbars. The job document's Vitals rail reuses
  `workbench.inspector.vitals`. Job Activity Monitor, Agent Overview, Log File Viewer, Schedules, Create several and New
  Job's start panel use `DocumentFrame`. Agent Properties is a modal dialog (`AgentPropertiesPages.tsx`).
- **Alignment.** Forms align labels on a `PropertyField` column of 28 % of the page, from 156 to 220 px, `FactGrid` rows
  start their values in the same place, and dialogs (Add Recommended Alerts, Delete operator) use the same rows. A value
  that cannot be edited (an existing credential's name) is a read-only `.property-input` marked `data-fixed`, drawn as text; a read-only field
  that a button fills stays a box. The overview's fix buttons align on a `156 px` right column. Step cards
  (`.agent-step-flow`) use a `44px minmax(0, 1fr) minmax(0, 1fr)` grid with a mono type badge (full name in the tooltip)
  and equal single-line `✓` / `✗` columns. In Flow, each mark stays beside the first line of its target when the name or Loop tag wraps.
  In the List editor, the Type choices keep their height on separate rows. More moves below the choices when space is tight.
- **Shared classes.** `.agent-eyebrow`, `.agent-mono` (`tabular-nums`) and `.agent-table` (`.borderless` for full-bleed
  panes). `.properties-table` stays in `styles.css` for `tests/property-sheet.test.ts`. Log File Viewer (`.lfv-*`) and
  Job History (`.agent-job-history-*`) keep their own namespaces, and `ScheduleEditor`'s card rules stay under
  `.agent-schedules-detail`, apart from `.agent-job-schedules-main`. `tests/button-icon-alignment.test.ts` keeps icon
  and label buttons centered.
- **Theme, focus and selectors.** No literal font sizes (`tests/theme-metrics.test.ts`); color pairs are registered in
  `src/shared/theme/contrast-pairs.ts` (`tests/theme-contrast.test.ts`); `transition: none` on button and row state
  rules; the tab focus fallback includes `.inspector-tab[tabindex="0"]` (`src/renderer/src/core/workbench.ts`); smoke
  selectors live only in `scripts/fixtures/ui.mjs` (`tests/smoke-selectors.test.ts`).
- **Resizable rails** (`src/renderer/src/kit/ResizableSplit.tsx`, `resizable-split.ts`). Self-persisted (`storageKey`,
  in `localStorage` as `varia.split.<id>`, falling back safely on missing or corrupt values) or controlled (`width`,
  `onWidthChange`, `onWidthReset`); `SplitSash` is the separator alone. A separator has `role="separator"`, its ARIA
  values and a tab stop; Left and Right move it (faster with Shift), Home or double-click resets it. Widths clamp to the
  opposite pane and `maxShare`, and focus is rescued when a focused rail closes. The Options dialog, the Vitals rail,
  `PlanPaneSizer` and the Connect dialog share it and keep their own persistence.

| Split ID | Surface | Side | Default | Min | Max | Min opposite pane |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| `vitals.full` (its own store) | Job document, Vitals rail | Right | 272 px | 200 px | 440 px | 48% share cap |
| `agent.job.steps` | Job, Steps list | Left | 304 px | 252 px | 480 px | 360 px |
| `agent.job.schedules` | Job, Schedules list | Left | 284 px | 236 px | 460 px | 360 px |
| `agent.job.history` | Job, History runs list | Left | 276 px | 232 px | 440 px | 380 px |
| `agent.jam.lastRunMessage` | Job Activity Monitor, step message | Right | 440 px | 260 px | 720 px | 320 px |
| `agent.lfv.sources` | Log File Viewer, Select logs | Left | 236 px | 188 px | 380 px | 460 px |
| `agent.lfv.message` | Log File Viewer, Message details | Right | 430 px | 260 px | 720 px | 300 px |
| `agent.schedules.detail` | Schedules, detail | Right | 472 px | 360 px | 660 px | 340 px |
| `agent.operators.side` | Operators and Notifications, selected operator | Right | 264 px | 220 px | 400 px | 380 px |

### Time fields

Schedule times, pager duty hours and the Restore Backup Timeline's Time use `src/renderer/src/kit/TimeField.tsx` (rules
in `time-field.ts`): hours, minutes, seconds and AM/PM as one field on a 12-hour clock. msdb's values and Varia's
sentences stay 24-hour. Date fields (`src/renderer/src/kit/DraftInput.tsx`) are never written into while they are typed
in.

- Each part is a spin button, with one tab stop for the field. Digits build a part (3 then 0 is 30), and the caret moves
  on once a part is complete or no further digit fits (a 7 in the minutes, a 2 in the hours).
- Up/Down step: minutes and seconds wrap without carrying, and hours run through the day, so 11 AM steps to 12 PM.
  Home/End go to a part's ends (1 and 12 for the hour). Left/Right, `:`, `.` and Space move between parts.
- Backspace drops the last digit typed (the part goes back to its value before them) or clears the part to type again,
  which a screen reader hears as blank. Escape undoes the digits being typed. A and P set AM and PM. A pasted time
  (14:30, 2:30 PM, 2:30:05 pm) fills the field.
- The clock button or Alt+Down opens a picker of Hour, Min, Sec and AM/PM columns. A click or Up/Down sets the time at
  once; each column wraps on itself, so in the picker 11 steps down to 12 on the same AM or PM. Left/Right change
  column. Set, Enter or a press elsewhere keeps it. Cancel or Escape puts back the time it opened on, or one set from
  outside while it was open. Enter and Escape work from a part of the field too.
- A click on the field's padding or separators focuses the nearest part, and the picker stays inside the window. It has
  no Now: Varia knows the server's clock only as of its last read. The parts are real inputs, so the workbench's keys
  treat them as text entry.

## Parity with SSMS

Compared with SSMS 2022's Object Explorer nodes and context menus, Job Activity Monitor, Log File Viewer and Agent's
dialogs. SSMS's names, order and mnemonics are kept wherever Varia has the verb.

**Matches SSMS**

| Surface | SSMS 2022 | Varia |
| --- | --- | --- |
| Agent node | After the server's folders; children Jobs, Job Activity Monitor, Alerts, Operators, Proxies, Error Logs | Same order and names; which children show follows the login's Agent role; Managed Instance has no Alerts or Proxies |
| Agent node menu | New › Job…, Alert…, Operator…, Proxy…, Schedule…; Start, Stop, Restart; View History; Properties | Same items, grouped differently (Job Activity Monitor, Agent Overview and View History after New, then Start, Stop and Restart) |
| Jobs folder menu | New Job…, Manage Schedules, View History | Same (Manage Schedules opens the Schedules document) |
| Job menu | New Job…, Script Job as, Start Job at Step…, Stop Job, Enable/Disable, View History, Rename, Delete, Properties | Same names, grouped as Varia's menus are, plus Create Job Like This…, Compare Job Across Servers… and Copy Job to Server… |
| Job Activity Monitor node | Double-click or View Job Activity opens it | Double-click, Enter or Job Activity Monitor opens it, one per server |
| Alerts, Operators, Proxies menus | New Alert… / New Operator… / New Proxy…; Script … as; Enable/Disable (alerts); Rename; Delete; Properties | Same; Proxies list one folder per subsystem, then Unassigned Proxies |
| Error Logs menu | View Agent Log, Recycle | Same (Recycle asks first; not on Managed Instance) |
| Log File Viewer | Select logs, runs with their steps, message details, Delete history | Same layout, with Agent's and SQL Server's error logs in the same viewer |
| Job dialog pages | General, Steps, Schedules, Alerts, Notifications, Targets | General (with Targets, the local server only), Steps, Schedules, Notifications & Alerts, and History |
| Job Step dialog | General (name, type, Run as, database, command, Parse, Open), Advanced (on success, on failure, retries, output file, log to table) | Same fields on Steps beside the list, with Open as Load from file… on PowerShell and CmdExec steps; Advanced is the folded More options |
| Job Schedule dialog | Schedule type, frequency, daily frequency, duration, summary sentence | Same fields and SSMS's sentence, plus presets and the next runs |
| Alert dialog | General (event, performance condition, WMI), Response (job, operators), Options, History | One screen with When, Then and Options, history in the header; WMI alerts' When is read-only |
| Operator dialog | General (e-mail, pager, on-duty schedule), Notifications, History | General (with the last e-mail and page), Pager duty and Notifications, plus Send test e-mail and the Operators and Notifications grid |
| Proxy Account dialog | General (credential, subsystems), Principals, References | Proxy & Subsystems with an inline credential, Principals, References; Used by on the credential |
| SQL Server Agent Properties | General, Advanced, Alert System, Job System, Connection, History | General and History (a dialog, as SSMS) |
| Keys | No default Agent keys; Enter opens, Delete deletes, F2 renames in Object Explorer; F5 refreshes | Same in Object Explorer; F5 refreshes Job Activity Monitor, and Alt+Up and Alt+Down move a job's steps |

**Deliberate differences**

- Jobs, alerts, operators, proxies, credentials and the shared schedules are document tabs, not modal dialogs ([UI
  principles](#ui-principles)). Unsaved ones survive a restart, and a job, schedule or credential save refuses to
  overwrite another session's change.
- Job Activity Monitor is a live document with KPI tiles, grouped action menus and a run drawer. SSMS's Filter dialog is
  the filter box and column filters, and bulk verbs give one result line per job.
- New Job adds Create Job Like This and Create several; the job document adds Flow, History in place and the live run
  view.
- Start, Stop and Restart run only from a Windows client against a Windows server that is not Managed Instance or a
  cluster, because they need the Service Control Manager.

## Not built yet

- Managing job categories (adding, renaming, deleting); a job can be moved between existing ones.
- Multi-server (MSX/TSX) targets, and Elastic Jobs.
- Script Action to Job, and Script As's "Agent Job…" destination.
- Viewers for a step's output file and table log (SSMS's View buttons).
- Database Mail setup, and its log in the Log File Viewer.
- Agent Properties' Advanced (idle CPU condition), Alert System (mail profile, fail-safe operator), Job System and
  Connection pages, and Error Logs' Configure.
- Editing a WMI alert's condition.
- New Job templates.
- Greying the tree's job, alert and operator verbs by the login's Agent role, which Object Explorer's menus do not read.
- Checking an operator's pager duty against the job's schedules.
- Usual time per pass in Flow: a step a loop ran twice counts both passes in its usual time.
- Script As goldens from SSMS: a job's script is compared with SMO's own `Job.Script` instead.

Not planned: SSMS's Start PowerShell, Reports and Policies items on Agent nodes (Varia has none of them on any node).

## Verified server behavior

Checked on SQL Server 2025 Developer (17.0.1000.7) on Windows, with the engine and Agent under their default virtual
accounts (`NT Service\MSSQLSERVER`, `NT Service\SQLSERVERAGENT`), as sysadmin unless noted. Low-privilege checks
impersonated a SQL login that was a member of SQLAgentUserRole only.

- **Service control from T-SQL fails on the default virtual accounts.** `xp_servicecontrol N'Stop'` and `N'Start'` both
  raise 22003, "StartService() returned error 5, 'Access is denied.'" (the text says StartService for a Stop too), with
  `@rc = 1` and `@@ERROR` 0. `N'QueryState'` works. Below sysadmin, `xp_servicecontrol` and `xp_enumerrorlogs` are
  refused with 229.
- **Agent XPs off does not fail a job read.** With Agent XPs at 0 while Agent ran, `sp_help_job` returned every job as
  Idle, and the other `sp_help_*` reads, `xp_enumerrorlogs 2`, `xp_readerrorlog` and `QueryState` answered too. Only
  `sp_get_sqlagent_properties` and `xp_sqlagent_enum_jobs` raised 15281. So Agent's state comes from the service probe
  and Agent XPs, never from a failed job read. Stopping Agent sets Agent XPs to 0, but a stopped server was also seen
  with it at 1, so Agent XPs alone does not mean that Agent runs.
- **`sp_get_sqlagent_properties`** returned every value to the SQLAgentUserRole login, the history caps and the error
  log's path included.
- **Server state.** `sys.dm_server_services` answered to any one of VIEW SERVER STATE, VIEW SERVER SECURITY STATE or
  VIEW SERVER PERFORMANCE STATE; without them it raised 300, then 297. `sys.dm_exec_sessions` returned **no**
  `SQLAgent - %` sessions, and no error, without VIEW SERVER PERFORMANCE STATE, so a session count means something only
  behind a `HAS_PERMS_BY_NAME` check. `servicename` is the display name only ("SQL Server Agent (MSSQLSERVER)"), not the
  service's key.
- **Role grants.** SQLAgentUserRole may SELECT only `sysjobs_view`, `sysschedules_localserver_view` and `syscategories`,
  not `sysjobactivity`, `sysjobhistory` or `sysjobsteps`, and has no EXECUTE on `sp_purge_jobhistory`.
  SQLAgentOperatorRole adds SELECT on `sysalerts`, `sysoperators` and `sysnotifications`, and EXECUTE on
  `sp_help_alert`, `sp_help_notification`, `sp_purge_jobhistory` and `sp_enum_login_for_proxy`. `sp_help_jobactivity`
  gives every role a running job's start time.
- **`version_number`.** `sysjobs.version_number` goes up with `sp_add_jobstep`, `sp_update_jobstep`,
  `sp_delete_jobstep`, `sp_update_job` (any argument, `@enabled` included) and `sp_detach_schedule`, but **not** with
  `sp_attach_schedule` or `sp_update_schedule`. `sysschedules.version_number` goes up with `sp_update_schedule`, not
  with attach or detach.
- **msdb errors.** Each of these returned `@rc = 1` with `@@ERROR` 0, so only a return-code check sees it: 14261 for a
  job or step name in use, 14262 for a missing job id and for a step's database that does not exist, 14234 for an owner
  login that does not exist, 14266 for a schedule frequency type that is not valid, 14372 for deleting a schedule a job
  uses, and 22022 for stopping a job that is not running.
- **One transaction per save.** Under `XACT_ABORT ON` with no `TRY`, a failing `sp_add_jobstep` raises msdb's error
  first, then the template's THROW 50012, and nothing commits. Inside `BEGIN TRY` the msdb error jumps to `CATCH` and
  the THROW never runs. `sp_add_job` and `sp_add_jobschedule` failing inside a transaction raise no error 266.
- **The last step's Go to the next step** fails every run, whether or not the steps succeeded: "JobManager tried to run
  a non-existent step (N)".
- **Run times.** `last_run_date` and `last_run_time` are the run's start, in whole seconds.
- **Subsystems.** `syssubsystems` listed TSQL (`subsystem_id` 1), CmdExec, Snapshot, LogReader, Distribution, Merge,
  QueueReader, ANALYSISQUERY, ANALYSISCOMMAND, SSIS and PowerShell.
- **Error logs.** `xp_enumerrorlogs 2` returns `Archive #`, `Date` and `Log File Size (Byte)`, with 0 the current log.
  `xp_readerrorlog <n>, 2, …, N'desc'` returns `LogDate`, `ErrorLevel` and `Text`, newest first.
- **Linux** (CI's SQL Server 2022 container). `xp_enumerrorlogs 2` returns no result set, so the reader reports
  `NOT_SUPPORTED` and Current shows alone. `xp_readerrorlog 0, 2, …` still reads the current Agent log, and `QueryState`
  answers "Running.".

Managed Instance's rules (the [platform gates](#platform-gates), `sp_readmierrorlog`, an Agent that always runs) come
from Microsoft's documentation: no instance was at hand to check them. Also not checked: job and history reads while the
Agent service is stopped, service control under a domain account, and how history records a reordered step.

## Testing

docs/testing.md has the variables (`VARIA_TEST_SQL_AGENT`, `VARIA_TEST_SQL_SCRATCH`, `VARIA_TEST_SQL_AGENT_SERVICE`),
the scratch objects and their sweep, and the history load check. The offline .NET suites check each area's lint with
near misses, its save batches, validation, error mapping and scripts; the live ones run in the Agent live suite.

| Area | Offline (.NET) | Live | vitest | Smoke suite |
| --- | --- | --- | --- | --- |
| Job verbs, bulk forms, categories | `AgentActionChecks`; `ExplorerChecks` for the Category filter | The job verbs on the scratch job | `agent-job-bulk`, `agent-job-categories` | `agent-jobs` |
| Object Explorer | `AgentTreeChecks` | `AgentTreeChecks`; `AgentService` for the state with Agent stopped | `agent-tree-live` | `agent-jobs` |
| Job Activity Monitor | `AgentJobsChecks`, over a fake runner | All three probes on the scratch job | `agent-job-activity`, `agent-run-drawer`, `agent-job-starts`, `agent-job-status` | `agent-jobs` |
| Copies (Create Job Like This, Create several, to another server) | | | `agent-create-from`, `agent-create-several`, `agent-promote` | `agent-job` |
| Job document | `AgentJobDocumentChecks` | `AgentJobDocumentLiveChecks`: STALE, a failing later call commits nothing, hostile names, the script run back, New Job, steps swapped and deleted | `agent-job-document`, `agent-job-steps`, `agent-job-steps-layout` | `agent-job` |
| Flow | | | `agent-flow`, `agent-flow-run` | `agent-flow`, `agent-flow-run` (`VARIA_SMOKE_RECORD=1` records it) |
| Schedules | `AgentScheduleChecks` | `AgentScheduleLiveChecks`; `tests/agent-schedule-live.test.ts` for the next runs | `agent-schedules`, `agent-schedule-runs`, `agent-timeline` | `agent-job` |
| History, Log File Viewer | `AgentHistoryChecks` | `AgentHistoryLiveChecks`: reads through `live.subscribe`, Delete History on two scratch jobs, the usual durations | `agent-job-history`, `agent-history-analytics`, `agent-lfv-render` | `agent-jobs`, `agent-job` |
| Error logs | `AgentErrorLogChecks` | `AgentErrorLogLiveChecks`: lists, reads and recycles the server's Agent error log, or expects `AGENT_STOPPED` | `agent-error-logs` | `agent-jobs` |
| Alerts and operators | `AgentObjectChecks` | `AgentObjectLiveChecks`; no check sends e-mail | `agent-alerts-operators` | `agent-job` |
| Proxies and credentials | `AgentProxyChecks` | `AgentProxyLiveChecks` | `agent-proxy-document` | `agent-proxy` |
| Overview, Agent Properties | `AgentOverviewChecks`, `AgentPropertiesChecks` | `AgentOverviewLiveChecks`, `AgentPropertiesLiveChecks` | `agent-overview`, `agent-properties` | |
| Fleet, Suspend and restore | | | `agent-fleet`, `agent-suspend-snapshot` | |
| Script As | | `AgentScriptingLiveChecks`: a job's script against SMO's `Job.Script`, DROP And CREATE run, a SQLAgentUserRole login's own job | | |
| Unsaved documents | | | `agent-hot-exit` | `agent-hot-exit` |
| Service control | `IServiceControl`'s fake: every refusal, the waits, a partial restart, the platform gates | `AgentService` | | |

- `AgentService` really stops, starts and restarts Agent and leaves it running. No grouped or full live run reaches it:
  only `npm run backend:test:agent-service`, under the exclusive machine lock so no other session's Agent checks run
  while Agent is stopped, and `.github/workflows/agent-service.yml` (docs/ci.md), against a named instance on Windows. A
  remote server's service control is checked by hand.
- The server-wide purge never deletes real history: its live check deletes only rows it plants on the scratch job, dated
  1930, and skips when another job has history that old. The Agent Properties checks put the server's settings back.
- The layout contracts have `tests/resizable-split.test.ts`, `tests/button-icon-alignment.test.ts`,
  `tests/agent-ap5-render.test.ts` and `tests/agent-ap6-cross-panel.test.ts` (every rail across remounts, CSS
  namespaces, ARIA containers).

<!-- Generated below from src/shared/agent/catalog.ts. Regenerate with: npx vitest run tests/agent-catalog.test.ts -u -->

## Reference

### Servers

The Agent node shows on engine editions 1 (Personal), 2 (Standard), 3 (Enterprise and Developer), 8 (Managed Instance). Express and the cloud editions have no Agent.

### Platform gates

| Feature | Windows | Linux | Managed Instance | Note |
| --- | --- | --- | --- | --- |
| Alerts folder, the job Alerts section, New › Alert and operators' alert notifications | Yes | No | No |  |
| Proxies folder | Yes | Yes | No | Linux lists the subsystems `syssubsystems` has. |
| SQL Server event alerts | Yes | No | No |  |
| Performance condition alerts | Yes | No | No |  |
| WMI event alerts | Yes | No | No |  |
| Start whenever the CPUs become idle schedules | Yes | Yes | No |  |
| E-mail notifications | Yes | Yes | Yes | Managed Instance sends only through the Database Mail profile `AzureManagedInstance_dbmail_profile`. |
| Pager notifications | Yes | Yes | No |  |
| Net send notifications | Yes | No | No |  |
| Write to the Windows Application event log | Yes | No | No |  |
| Agent error logs | Yes | Yes | Yes | Managed Instance reads them through `sp_readmierrorlog`; the others through `xp_readerrorlog`. |
| Agent error log archives (`xp_enumerrorlogs`) | Yes | No | No | SQL Server 2022 on Linux answers `xp_enumerrorlogs 2` with no result set, so Linux shows Current only; Managed Instance too until a Managed Instance check shows archives list there. |
| Changing SQL Server Agent Properties | Yes | No | No | On Linux mssql-conf sets them (`sp_set_sqlagent_properties` writes the registry); Delete old history still runs there. |
| Credentials with a Windows identity | Yes | Yes | No |  |
| Start, Stop and Restart of the Agent service | Yes | No | No | Not on a failover cluster instance (`SERVERPROPERTY('IsClustered') = 1`), where the cluster owns the service. |
| Multi-server (MSX/TSX) targets | No | No | No | Later on every platform; the Targets section shows the local server only. |

Step types each platform can run; a server offers those its `syssubsystems` lists:

| Type | msdb name | Windows | Linux | Managed Instance |
| --- | --- | --- | --- | --- |
| Transact-SQL script (T-SQL) | `TSQL` | Yes | Yes | Yes |
| Operating system (CmdExec) | `CmdExec` | Yes | No | No |
| PowerShell | `PowerShell` | Yes | No | No |
| SQL Server Integration Services Package | `SSIS` | Yes | No | Yes |
| SQL Server Analysis Services Command | `ANALYSISCOMMAND` | Yes | No | No |
| SQL Server Analysis Services Query | `ANALYSISQUERY` | Yes | No | No |
| Replication Distributor | `Distribution` | Yes | Yes | Yes |
| Replication Merge | `Merge` | Yes | No | No |
| Replication Queue Reader | `QueueReader` | Yes | No | No |
| Replication Snapshot | `Snapshot` | Yes | Yes | Yes |
| Replication Transaction-Log Reader | `LogReader` | Yes | Yes | Yes |

### Codes

Job and step outcomes (`run_status`):

| Code | Meaning | Tone |
| --- | --- | --- |
| `0` | Failed | error |
| `1` | Succeeded | success |
| `2` | Retry | warning |
| `3` | Canceled | muted |
| `4` | In Progress | accent |

Last run outcome (`sp_help_job`):

| Code | Meaning | Tone |
| --- | --- | --- |
| `0` | Failed | error |
| `1` | Succeeded | success |
| `3` | Canceled | muted |
| `5` | Unknown |  |

Execution status (`current_execution_status`):

| Code | Meaning | Tone |
| --- | --- | --- |
| `0` | Not tracked on this server |  |
| `1` | Executing | accent |
| `2` | Waiting for worker thread | accent |
| `3` | Between retries | warning |
| `4` | Idle |  |
| `5` | Suspended | warning |
| `7` | Performing completion actions | accent |

Step actions on success and on failure:

| Code | Meaning |
| --- | --- |
| `1` | Quit the job reporting success |
| `2` | Quit the job reporting failure |
| `3` | Go to the next step |
| `4` | Go to step |

Step flags Varia sets (others are kept as read):

| Bit | Meaning |
| --- | --- |
| `2` | Append output to the output file |
| `4` | Include step output in history |
| `8` | Log to table |
| `16` | Log to table, appending to the existing entry |

Schedule types (`freq_type`):

| Code | Meaning |
| --- | --- |
| `1` | One time |
| `4` | Daily |
| `8` | Weekly |
| `16` | Monthly |
| `32` | Monthly, relative |
| `64` | Start automatically when SQL Server Agent starts |
| `128` | Start whenever the CPUs become idle |

Daily frequency units (`freq_subday_type`):

| Code | Meaning |
| --- | --- |
| `1` | At the specified time |
| `2` | Seconds |
| `4` | Minutes |
| `8` | Hours |

Weekly days (`freq_interval` bits):

| Code | Meaning |
| --- | --- |
| `1` | Sunday |
| `2` | Monday |
| `4` | Tuesday |
| `8` | Wednesday |
| `16` | Thursday |
| `32` | Friday |
| `64` | Saturday |

Monthly relative weeks (`freq_relative_interval`) and days (`freq_interval`):

| Code | Meaning |
| --- | --- |
| `1` | First |
| `2` | Second |
| `4` | Third |
| `8` | Fourth |
| `16` | Last |

| Code | Meaning |
| --- | --- |
| `1` | Sunday |
| `2` | Monday |
| `3` | Tuesday |
| `4` | Wednesday |
| `5` | Thursday |
| `6` | Friday |
| `7` | Saturday |
| `8` | Day |
| `9` | Weekday |
| `10` | Weekend day |

Notification levels (`notify_level_*`, `delete_level`):

| Code | Meaning |
| --- | --- |
| `0` | Never |
| `1` | When the job succeeds |
| `2` | When the job fails |
| `3` | When the job completes |

Alert types and notification methods:

| Code | Meaning |
| --- | --- |
| `1` | SQL Server event alert |
| `2` | SQL Server performance condition alert |
| `4` | WMI event alert |

| Code | Meaning |
| --- | --- |
| `1` | E-mail |
| `2` | Pager |
| `4` | Net send |

Dates, times and durations are SQL Server's local time, as msdb stores them: a date is `yyyymmdd` (0 is never), a time
`hhmmss`, and a duration `hhmmss` with hours past 99 as more leading digits (`1234505` is 123:45:05).

### Procedures

Reads may `EXEC` only these msdb procedures, as `EXEC msdb.dbo.<name> @argument = @parameter, …;` with named arguments,
each a parameter or one of the constants listed (`AgentSql.LintRead`):

| Procedure | Arguments | Who can run it |
| --- | --- | --- |
| `msdb.dbo.sp_help_job` | `@job_id`, `@job_aspect` (`N'JOB'`) | Every Agent role (its own jobs for SQLAgentUserRole) |
| `msdb.dbo.sp_help_jobhistory` | `@job_id`, `@step_id`, `@run_status`, `@start_run_date`, `@end_run_date`, `@mode` (`N'FULL'`) | Every Agent role |
| `msdb.dbo.sp_help_jobactivity` | `@job_id`, `@session_id` | Every Agent role |
| `msdb.dbo.sp_help_jobstep` | `@job_id`, `@step_id` | Every Agent role |
| `msdb.dbo.sp_help_jobschedule` | `@job_id`, `@schedule_id`, `@include_description` (`1`) | Every Agent role |
| `msdb.dbo.sp_help_schedule` | `@schedule_id`, `@include_description` (`1`) | Every Agent role |
| `msdb.dbo.sp_help_category` | `@class` (`N'JOB'`, `N'ALERT'`, `N'OPERATOR'`) | Every Agent role |
| `msdb.dbo.sp_help_operator` | `@operator_id` | Every Agent role (msdb grants SQLAgentUserRole EXECUTE) |
| `msdb.dbo.sp_help_alert` | `@alert_id` | SQLAgentOperatorRole and sysadmin |
| `msdb.dbo.sp_help_notification` | `@object_type` (`N'ALERTS'`, `N'OPERATORS'`), `@name`, `@enum_type` (`N'ACTUAL'`, `N'ALL'`), `@notification_method` (`7`) | SQLAgentOperatorRole and sysadmin |
| `msdb.dbo.sp_help_proxy` | `@proxy_id`, `@subsystem_name` | Every Agent role (proxies granted to it below sysadmin) |
| `msdb.dbo.sp_enum_login_for_proxy` | `@proxy_id` | SQLAgentOperatorRole and sysadmin |
| `msdb.dbo.sp_help_jobs_in_schedule` | `@schedule_id` | Every Agent role (its own jobs for SQLAgentUserRole) |
| `msdb.dbo.sp_enum_sqlagent_subsystems` | none | Every Agent role |
| `msdb.dbo.sp_get_sqlagent_properties` | none | Every Agent role (AG-0: SQLAgentUserRole gets values); fails with 15281 while Agent XPs is off |
| `msdb.dbo.sysmail_help_profile_sp` | none | sysadmin and DatabaseMailUserRole |

And these master procedures, each in exactly this shape (`@p` is a parameter):

| Procedure | Statement | Who can run it |
| --- | --- | --- |
| `xp_enumerrorlogs` | `EXEC master.dbo.xp_enumerrorlogs 1;` | sysadmin |
| `xp_enumerrorlogs` | `EXEC master.dbo.xp_enumerrorlogs 2;` | sysadmin |
| `xp_readerrorlog` | `EXEC master.dbo.xp_readerrorlog @p, 1, @p, @p, NULL, NULL, N'desc';` | sysadmin |
| `xp_readerrorlog` | `EXEC master.dbo.xp_readerrorlog @p, 2, @p, @p, NULL, NULL, N'desc';` | sysadmin |
| `sp_readmierrorlog` | `EXEC master.dbo.sp_readmierrorlog @p, 1, @p, @p;` | Managed Instance; sysadmin |
| `sp_readmierrorlog` | `EXEC master.dbo.sp_readmierrorlog @p, 2, @p, @p;` | Managed Instance; sysadmin |
| `xp_servicecontrol` | `EXEC @rc = master.dbo.xp_servicecontrol N'QueryState', N'SQLServerAgent';` | sysadmin |

Writes (from AG-2) call only these, each followed by a return-code check:

| Procedure | Arguments | Lane |
| --- | --- | --- |
| `msdb.dbo.sp_start_job` | `@job_id`, `@step_name` | AG-2 |
| `msdb.dbo.sp_stop_job` | `@job_id` | AG-2 |
| `msdb.dbo.sp_update_job` | `@job_id`, `@enabled`, `@new_name`, `@description`, `@category_name`, `@owner_login_name`, `@notify_level_eventlog`, `@notify_level_email`, `@notify_level_netsend`, `@notify_level_page`, `@notify_email_operator_name`, `@notify_netsend_operator_name`, `@notify_page_operator_name`, `@delete_level`, `@start_step_id` | AG-2 |
| `msdb.dbo.sp_delete_job` | `@job_id`, `@delete_history`, `@delete_unused_schedule` | AG-2 |
| `msdb.dbo.sp_purge_jobhistory` | `@oldest_date`, `@job_id` | AG-8a |
| `msdb.dbo.sp_add_job` | `@job_name`, `@enabled`, `@description`, `@category_name`, `@owner_login_name`, `@notify_level_eventlog`, `@notify_level_email`, `@notify_level_netsend`, `@notify_level_page`, `@notify_email_operator_name`, `@notify_netsend_operator_name`, `@notify_page_operator_name`, `@delete_level`, `@job_id` | AG-6a |
| `msdb.dbo.sp_add_jobserver` | `@job_id` | AG-6a |
| `msdb.dbo.sp_update_alert` | `@name`, `@job_id`, `@new_name`, `@enabled`, `@message_id`, `@severity`, `@delay_between_responses`, `@notification_message`, `@include_event_description_in`, `@database_name`, `@event_description_keyword`, `@occurrence_count`, `@count_reset_date`, `@count_reset_time`, `@performance_condition` | AG-6a |
| `msdb.dbo.sp_add_jobstep` | `@job_id`, `@step_id`, `@step_name`, `@subsystem`, `@command`, `@cmdexec_success_code`, `@on_success_action`, `@on_success_step_id`, `@on_fail_action`, `@on_fail_step_id`, `@server`, `@database_name`, `@database_user_name`, `@retry_attempts`, `@retry_interval`, `@os_run_priority`, `@output_file_name`, `@flags`, `@proxy_id`, `@proxy_name` | AG-6b |
| `msdb.dbo.sp_update_jobstep` | `@job_id`, `@step_id`, `@step_name`, `@subsystem`, `@command`, `@cmdexec_success_code`, `@on_success_action`, `@on_success_step_id`, `@on_fail_action`, `@on_fail_step_id`, `@server`, `@database_name`, `@database_user_name`, `@retry_attempts`, `@retry_interval`, `@os_run_priority`, `@output_file_name`, `@flags`, `@proxy_id`, `@proxy_name` | AG-6b |
| `msdb.dbo.sp_delete_jobstep` | `@job_id`, `@step_id` | AG-6b |
| `msdb.dbo.sp_add_jobschedule` | `@job_id`, `@name`, `@enabled`, `@freq_type`, `@freq_interval`, `@freq_subday_type`, `@freq_subday_interval`, `@freq_relative_interval`, `@freq_recurrence_factor`, `@active_start_date`, `@active_end_date`, `@active_start_time`, `@active_end_time` | AG-6c |
| `msdb.dbo.sp_attach_schedule` | `@job_id`, `@schedule_id` | AG-6c |
| `msdb.dbo.sp_detach_schedule` | `@job_id`, `@schedule_id`, `@delete_unused_schedule` | AG-6c |
| `msdb.dbo.sp_add_schedule` | `@schedule_name`, `@enabled`, `@freq_type`, `@freq_interval`, `@freq_subday_type`, `@freq_subday_interval`, `@freq_relative_interval`, `@freq_recurrence_factor`, `@active_start_date`, `@active_end_date`, `@active_start_time`, `@active_end_time`, `@schedule_id` | AG-6c |
| `msdb.dbo.sp_update_schedule` | `@schedule_id`, `@new_name`, `@enabled`, `@freq_type`, `@freq_interval`, `@freq_subday_type`, `@freq_subday_interval`, `@freq_relative_interval`, `@freq_recurrence_factor`, `@active_start_date`, `@active_end_date`, `@active_start_time`, `@active_end_time` | AG-6c |
| `msdb.dbo.sp_delete_schedule` | `@schedule_id` | AG-6c |
| `msdb.dbo.sp_add_operator` | `@name`, `@enabled`, `@email_address`, `@pager_address`, `@weekday_pager_start_time`, `@weekday_pager_end_time`, `@saturday_pager_start_time`, `@saturday_pager_end_time`, `@sunday_pager_start_time`, `@sunday_pager_end_time`, `@pager_days`, `@netsend_address` | AG-7 |
| `msdb.dbo.sp_update_operator` | `@name`, `@new_name`, `@enabled`, `@email_address`, `@pager_address`, `@weekday_pager_start_time`, `@weekday_pager_end_time`, `@saturday_pager_start_time`, `@saturday_pager_end_time`, `@sunday_pager_start_time`, `@sunday_pager_end_time`, `@pager_days`, `@netsend_address` | AG-7 |
| `msdb.dbo.sp_delete_operator` | `@name`, `@reassign_to_operator` | AG-7 |
| `msdb.dbo.sp_add_alert` | `@name`, `@message_id`, `@severity`, `@enabled`, `@delay_between_responses`, `@notification_message`, `@include_event_description_in`, `@database_name`, `@event_description_keyword`, `@job_id`, `@performance_condition` | AG-7 |
| `msdb.dbo.sp_delete_alert` | `@name` | AG-7 |
| `msdb.dbo.sp_add_notification` | `@alert_name`, `@operator_name`, `@notification_method` | AG-7 |
| `msdb.dbo.sp_update_notification` | `@alert_name`, `@operator_name`, `@notification_method` | AG-7 |
| `msdb.dbo.sp_delete_notification` | `@alert_name`, `@operator_name` | AG-7 |
| `msdb.dbo.sp_set_sqlagent_properties` | `@sqlserver_restart`, `@monitor_autostart`, `@jobhistory_max_rows`, `@jobhistory_max_rows_per_job` | AG-8a |
| `msdb.dbo.sp_add_proxy` | `@proxy_name`, `@enabled`, `@description`, `@credential_name`, `@proxy_id` | AG-8b |
| `msdb.dbo.sp_update_proxy` | `@proxy_id`, `@credential_name`, `@new_name`, `@enabled`, `@description` | AG-8b |
| `msdb.dbo.sp_delete_proxy` | `@proxy_id` | AG-8b |
| `msdb.dbo.sp_grant_proxy_to_subsystem` | `@proxy_id`, `@subsystem_id` | AG-8b |
| `msdb.dbo.sp_revoke_proxy_from_subsystem` | `@proxy_id`, `@subsystem_id` | AG-8b |
| `msdb.dbo.sp_grant_login_to_proxy` | `@proxy_id`, `@login_name`, `@fixed_server_role`, `@msdb_role` | AG-8b |
| `msdb.dbo.sp_revoke_login_from_proxy` | `@proxy_id`, `@name` | AG-8b |
| `msdb.dbo.sp_cycle_agent_errorlog` |  | AG-5b |
| `msdb.dbo.sp_notify_operator` | `@profile_name`, `@name`, `@subject`, `@body` | AG-7 |

msdb error numbers the actions map (AG-2 onward; reads map 15281 to `AGENT_DISABLED` instead):

| Number | Code | Meaning |
| --- | --- | --- |
| `14261` | `NAME_IN_USE` | The name is already in use (a job, or a step within its job). |
| `14262` | `NOT_FOUND` | An id or name does not exist (a job, or a step's database). |
| `14234` | `SQL_ERROR` | An argument is not valid (such as an owner login that does not exist). |
| `14266` | `SQL_ERROR` | An argument is not one of its valid values (such as a schedule's frequency type). |
| `14372` | `IN_USE` | A schedule is still used by a job. |
| `14525` | `PERMISSION_DENIED` | Only sysadmin may change a job another login owns (the job document Save). |
| `14392` | `PERMISSION_DENIED` | Only sysadmin and SQLAgentOperatorRole may purge the history of every job, or of a job the login does not own. |
| `15281` | `AGENT_STOPPED` | Agent XPs is off (SQL Server Agent is stopped or disabled). |
| `22022` | `JOB_STATE` | SQL Server Agent refused a start or stop; decided by a re-read, never by number. |
| `22003` | `SQL_ERROR` | Every `xp_servicecontrol` failure (only its `QueryState` read is used); the Windows code is in its text. |

### Limits

| Limit | Value | Meaning |
| --- | --- | --- |
| `listRows` | 5,000 | Jobs one listing holds; more set `truncated` |
| `historyRows` | 10,000 | History rows one history read holds, newest first; more set `truncated` |
| `historyJobs` | 64 | Jobs one history filter or one Delete History names |
| `logRows` | 10,000 | Error log rows one read holds, newest first (oldest first on Managed Instance, whose `sp_readmierrorlog` takes no sort argument); the rest are cancelled and a notice says so |
| `searchChars` | 200 | Characters of a history or error log search text |
| `gridMessageChars` | 512 | Characters of a history message in a grid cell (the details pane reads all of it) |
| `messageChars` | 4,000 | Characters `sysjobhistory.message` holds |
| `nameChars` | 128 | UTF-16 code units in an Agent object's name (sysname) |
| `stepsPerJob` | 50 | Steps one job save may hold |
| `schedulesPerJob` | 16 | Schedules one job save may hold |
| `jobAlerts` | 32 | Alerts one job save may detach (the job document's Alerts section) |
| `descriptionChars` | 512 | Characters of a job's description (`sysjobs.description`) |
| `ownerLogins` | 1,000 | Logins the job document's owner picker lists (sysadmin; the owner can still be typed) |
| `scheduleJobChanges` | 64 | Jobs one schedule save may attach or detach |
| `lastRunRows` | 202 | History rows Job Activity Monitor's last run reads, newest first, before it cancels the rest |
| `startJobs` | 100 | Jobs one Start, Stop, Enable, Disable, Change Owner or Attach Schedule from Job Activity Monitor may name |
| `watchedJobs` | 3 | Jobs the status bar follows with live progress |
| `serviceStatementMs` | 30,000 | One service Start or Stop statement, in ms |
| `serviceWaitMs` | 60,000 | How long a Start or Stop waits for the service's new state, in ms |
| `serviceReadMs` | 10,000 | One service state read, in ms |
| `servicePollMs` | 500 | How often a Start or Stop's wait polls the service's state, in ms |
| `agentUpWaitMs` | 120,000 | How long the live checks wait for Agent after the server is up, in ms |
| `profileMs` | 10,000 | The budget of `agent.profile` once it has its Object Explorer slot, in ms (a TIMEOUT value past it, unless msdb already refused the login: then the profile with no role) |
| `historyMaxRows` | 999,999 | The largest Maximum Job History Log Size SQL Server Agent Properties sends, in rows (rows per job are 1 to it) |
| `retentionDays` | 7 | The days of history "What this keeps" measures each job's rate over |
| `retentionJobs` | 200 | Jobs "What this keeps" lists, those with the most rows first; more set `truncated` |
| `historyAgeDays` | 400 | Whole days of age the purge's row estimate counts separately (older rows count together) |
| `proxySubsystems` | 32 | Subsystems one proxy save may grant or revoke (AG-8b) |
| `proxyPrincipals` | 64 | Principals one proxy save may grant or revoke, and the most a proxy's Principals list shows |
| `principalChoices` | 1,000 | Logins, msdb roles and server roles the proxy document's principal picker lists (a name can still be typed) |
| `proxyReferences` | 500 | Job steps a proxy's References and a credential's Used by list; more set `truncated` |
| `credentials` | 1,000 | Credentials the proxy document's credential picker lists; more set `truncated` |
| `credentialProxies` | 100 | Proxies a credential's Used by lists |
| `credentialIdentityChars` | 128 | Characters of a credential's identity (CREATE and ALTER CREDENTIAL refuse more, error 15540) |
| `credentialSecretChars` | 4,000 | UTF-16 code units of a credential's secret (its own bound: a credential secret is not a login password) |
| `cryptographicProviders` | 64 | Cryptographic providers New Credential lists (`sys.cryptographic_providers`) |
| `purgeCount` | 999 | The most days, weeks or months "Delete old history now" goes back (999 months stays inside `datetime`) |
| `notificationChanges` | 64 | Notification changes one alert or operator save makes (each one msdb call) |
| `newOperators` | 4 | Operators an alert save creates in place (the inline New Operator) |
| `alertMessageChars` | 512 | Characters of an alert's additional notification message |
| `alertKeywordChars` | 100 | Characters of an alert's "Message Contains" text |
| `conditionChars` | 512 | Characters of a performance condition (object\|counter\|instance\|comparator\|value) |
| `addressChars` | 100 | Characters of an operator's e-mail, pager and net send addresses |
| `alertDelaySeconds` | 86,400 | The most seconds an alert waits between responses |
| `counterRows` | 4,000 | Performance counters the alert document's pickers list |
| `counterInstances` | 500 | Instances one counter's current values list |
| `recommendedAlerts` | 16 | Alerts one Add Recommended Alerts creates |
| `alertRows` | 1,000 | Alerts the Operators and Notifications grid reads |
| `operatorRows` | 500 | Operators one listing reads |
| `stepCommandChars` | 100,000 | Characters of one step's command in a job save |
| `stepCommandTotalChars` | 1,000,000 | Characters of all the steps' commands in one job save |
| `stepOutputChars` | 200 | Characters of a step's output file path (`sysjobsteps.output_file_name`) |
| `stepRetries` | 9,999 | A step's largest Retry Attempts |
| `stepRetryMinutes` | 9,999 | A step's largest Retry Interval, in minutes |
| `parseChars` | 250,000 | Characters the step editor's Parse sends (`language.parse`) |
| `parseErrors` | 100 | Errors one Parse reports; more set `truncated` |

A job save makes at most 254 calls at these caps, below the 255 a THROW state can number.
