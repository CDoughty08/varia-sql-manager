# Execution plans and Client Statistics

Varia shows SQL Server Actual, Live and Estimated execution plans in one **Execution Plan** output, keeps a per-window history of
plan XML, compares two plans side by side, and records per-execution SqlClient statistics. Completed BigQuery queries also show an interactive Stage DAG, elapsed-time Slot Timeline, and `steps[]` inspector on the **Execution plan** tab and from BigQuery Job History ([BigQuery › Query Plan Stages & Slot Timeline](bigquery.md#query-plan-stages--slot-timeline)). This page describes how SQL Server plans work, what they need from SQL Server, and their limits. The [Limits](#limits) section collects the numbers in one place.

## Viewing plans

The Execution Plan output and `.sqlplan` documents share one Pixi viewer. Open a captured Actual, Live or Estimated
plan in the query’s output, or open a saved `.sqlplan` file. The original XML is never changed and stays available from
the plan document. The toolbar is always one row of icon buttons, each named in its
tooltip, which stay in place while the plan loads; a narrow pane scrolls it sideways. Drag the separator toward the editor to give the graph more space.

### Canvas

- Operator icons come from the workbench icon registry by family (seeks, scans, joins, sorts, aggregates, exchanges,
  spools and so on); unknown operators get a generic icon. Colours follow the theme.
- Operator cards show a compact optimizer-estimated cost share (`Est. cost: n%`) and a subtle proportional accent bar
  when cost estimates are present, and statement headings and the statement selector show each statement's share of the
  batch's estimated cost (`Est. n% of batch`, or `Est. n%` on narrow single-operator boxes). Operator cost share is
  derived as `max(0, operator subtree cost − sum(direct child subtree costs))` divided by the statement's estimated
  subtree cost; these figures are optimizer estimates in every plan kind, not measured CPU or wall time.
- Row flow labels describe the **child's output into its consuming parent**; arrows point toward the parent. Actual
  values include measured zero; estimates say `Est.` (or `rows/exec` without estimated executions); live values say
  `Live partial`, even after a stopped execution. Line width is logarithmic and capped and does not show provenance.
- **Collapse Inputs** and **Expand Inputs** act on the selected branch, **Expand All** expands every collapsed branch; Left and Right collapse/expand
  before moving to the parent/first input. Collapsing selects the branch root. Selecting a hidden input from the
  outline, search or rankings expands only its ancestors.
- An operator with a warning has an amber border and a warning icon in its corner. The selected operator has a thick accent
  outline, the one under the pointer a thin gray one.
- The minimap (at most 80 × 48 cells) draws each operator as a small block and frames the part in view. It centers the
  viewport on click or drag; when focused, arrow keys pan and Home fits the batch. It shows while part of the plan is out
  of view, or while it has the focus, in a canvas of at least 400 × 160 px, so that it does not cover a plan that fits
  its pane. The tooltip of the toolbar's **Minimap** button says why it is hidden. In a smaller canvas the button is off and
  the setting is kept.
- Outline and properties separators accept dragging, arrow keys, Home and End. Pane widths and visibility, minimap and
  row-flow visibility persist in settings. Camera, selection and collapsed branches live in a bounded in-memory view
  cache that survives Graph/XML switches, hidden views and layout moves, but not restarts.

### Navigation

- Drag or scroll to pan; pinch or Ctrl+scroll (⌘+scroll on macOS) to zoom, or use the toolbar's zoom
  group: out, the percentage (back to 100%), in and **Fit Batch**. Up/Down and Home/End select operators; Left/Right collapse or expand a branch, or move to the
  parent or first child. **Fit Batch** shows the whole batch at any zoom level.
- A plan opens on the whole batch when it fits at a readable size. Otherwise it shows the selected statement
  (or the next one with operators). If that statement needs less than 45% zoom to fit, the view starts at its
  root operator at 60%. Use the minimap to explore the rest. **Fit Statement** always shows the entire statement.
  Linked comparisons use the two statements and their roots to choose the opening view. A single live statement
  opens the same way. A running batch with several statements stays in view until you choose a statement. The plan is fitted
  again whenever the pane changes size or the graph does, as when you collapse inputs, until you pan or zoom. From then on
  a resize keeps the zoom and what is in the middle of the view. Fit Statement or Fit Batch turns the refitting back on. A fitted statement
  is found again when statements are added or removed around it; when it is gone, the whole batch is fitted.
- When zoomed out too far to see names, choose an operator in the outline, search results or ranking to zoom in on it.
  The virtual outline lists every operator, including inputs hidden in the graph, and supplies the row-flow wording to
  assistive technology even when edge labels are hidden at low zoom. Its rows expose selection, position and expansion
  state.
- The outline's ranking selector ranks available CPU, elapsed time, row-estimate discrepancy, or optimizer-estimated
  operator cost (**Estimated cost · optimizer**), descending. Unreported values are excluded, measured zeros remain, and
  ties keep plan order. Outline rows also show `Est. cost: n%` when available, start their second line with the table and
  index (the tooltip has the full name) and mark warnings with an icon. Search and warning filters work with
  rankings. Without a search or filter, rankings apply to the selected statement.
- **Copy** (Ctrl+C in the outline, ⌘C on macOS, or the context menu of a row, which selects it) copies the selected
  operator as one tab-separated line: Operator, Object (empty for an operator without one), Estimated subtree cost and
  Rows. A header line comes first when **Include column headers when copying the results** is on. The text is formatted as a
  results grid's copy is.
- What Varia has to say about the plan itself, such as text it left out, is behind the **Notice** chip at the end of the toolbar.
  A shortening notice means a viewer limit cut some text or details. Different values of the same attribute, such as
  the names of two output columns, do not trigger the notice. The original XML stays intact.
  The chip is a warning when a captured plan could not be displayed, the run has more than the 64 plan documents the canvas
  shows, partial snapshots were left out to stay within the viewer's limits, or live sampling failed. Other notices, such as shortened text, are only information. The chip, the filter
  and **Missing Index** stay in view while a narrow toolbar scrolls.
- **Statement SQL** shows compiler-supplied text for exactly the current statement; **Back to Graph** keeps selection and
  camera. The graph's own controls (zoom, fit, minimap, row flow, collapse and expand) are off meanwhile. It does not guess a location in an edited query, a repeated statement, a procedure or dynamic SQL.
- **Go to XML** opens the source plan document at the operator, verified by NodeId and document revision; it is
  unavailable for live-only operators. It scrolls sideways to the operator when the plan's XML is one long line, drawing up
  to 250,000 characters of it, also when you come back from the graph or another tab, or move the plan to another editor group: the XML is then where you
  left it. Graph/XML switches keep the XML caret and the graph selection independently.
  Moving the XML caret or editing XML lets Graph select the containing operator. The lookup runs only on navigation,
  reuses one XML location index per document revision while the tab is open, and handles namespaces, nested statements,
  comments, CDATA and repeated NodeIds.
- Forced colors mode uses the outline/properties view without GPU preparation, with the graph's own controls off; Statement SQL remains available. While there
  are no operators to list, the graph's place still says why, such as a live plan waiting for its first operator. Every
  pointer action has a toolbar or keyboard path.

### Properties and diagnostics

Select an operator in the canvas or outline. Hover shows a compact summary. The properties pane lists the selected
operator's facts first; the statement's are in a closed **Statement properties** section below them, whose heading counts
the statement's warnings. The statement list and graph heading also show that count. The first root operator carries
the statement warnings in the graph and outline. **Warnings only** counts each affected operator once, including a root
with both operator and statement warnings. With no operator selected, the pane shows the statement's facts.
When SQL Server supplies them, **Query CPU (ms)** and **Query elapsed (ms)** show the statement totals in
`QueryTimeStats`. Expand **Waits** for the wait type, time in milliseconds and count from each retained `WaitStats`
record (up to 64 per statement). A missing value is unavailable. The properties pane shows seek ranges and
residual predicates, output columns, compiled/runtime parameters, memory grants, warning attributes, missing-index
column usage, spill records, estimated execution mode, parallelism and per-thread runtime, when the plan supplies them.
Its context menu (right-click, Shift+F10 or the context-menu key in the pane) has **Copy**, which copies facts as
`Name<TAB>Value` lines, as Peek's Properties does, and **Copy Value**, which copies only their values. Both take the facts
whose text is selected, else the one right-clicked, else every fact shown; a closed section's facts are left out. A fact
that repeats per item (a parameter, missing index, predicate or thread entry) copies its name after the item's label, as
in `@from · Compiled value`.

Counter scopes:

- Rows, CPU milliseconds and executions sum every `RunTimeCountersPerThread` entry (already per entry, never multiplied
  by `ActualExecutions`). Repeated thread IDs stay separate, coordinator thread 0 stays visible, and worker execution
  counts are not statement execution counts.
- Elapsed milliseconds are the maximum cumulative `ActualElapsedms`, not query wall time. Operator times can include
  child work and overlap, so rankings are neither additive totals nor self time.
- A counter absent or invalid (negative, non-finite) on any entry makes that aggregate unavailable; a valid zero shows
  as zero; no runtime entries means no aggregate. Individual counters stay inspectable.
- Estimated rows are per execution. Estimated executions are `1 + EstimateRebinds + EstimateRewinds`, only when both
  attributes are valid. Estimated total rows multiply the two, never by actual worker executions.
- Discrepancy compares actual total rows with estimated total rows: larger divided by smaller, marked underestimate or
  overestimate. Both zero gives 1×; exactly one zero gives ∞×. Missing estimates or runtime rows make it unavailable.
  Live totals stay partial.
- Costs, operator cost percentages, statement batch cost shares, estimated rows/executions, estimated execution mode and
  missing-index impact are optimizer estimates in every plan kind. Hover and Properties label derived operator cost
  percentages and batch cost shares explicitly as optimizer estimates. Missing-index suggestions keep EQUALITY,
  INEQUALITY and INCLUDE groups; both the **Missing indexes** section in Properties and the toolbar's **Missing Index**
  chip popover offer **Script Missing Index…** (opening a commented `CREATE NONCLUSTERED INDEX` script in a new query
  tab bound to the plan's connection and target database, without `USE` or automatic execution) and **Copy Script**, as
  well as **Copy All** and **Open All** when multiple suggestions are present. Each statement qualifies the table
  with the database named in Showplan, even when suggestions span several databases. Scripts from an estimate or
  an actual plan use the connection that produced the plan. If Varia can no longer identify or reach that connection,
  or the plan came from a file, the script opens in a disconnected tab.
- Parameters keep compiled and runtime values separately; an absent runtime value is unavailable, not the compiled one.
  Memory amounts are KiB and GrantWaitTime is milliseconds. Warning and spill attributes keep SQL Server's names and
  units, including unknown newer attributes.

The model follows Microsoft's [Showplan schemas](https://schemas.microsoft.com/sqlserver/2004/07/showplan/) and
[per-operator runtime counters](https://support.microsoft.com/en-us/servicing/sql/sql-server-2014/cumulative-update/kb3170113-3170113-update-to-expose-per-operator-query-execution-statistics-in-showplan-xml-and-exten).

## Actual plans and capture

**Include Actual Execution Plan** (Ctrl+M on Windows/Linux, the query bar's **Plan ▾** menu or Query menu, per query tab) captures completed plans through an observer-owned Extended Events collector on a
separate connection. No capture SQL runs on the user's query connection, so `@@ROWCOUNT` and `@@ERROR` behave as in
ordinary execution across runs. Statistics collection starts after capture setup and finishes before observer
collection.

Requirements:

- SQL Server 2017 CU14 or later (the `query_post_execution_plan_profile` event), or Azure SQL / Managed Instance. SQL
  Server 2016 is unsupported for Actual and Live capture; execution remains available.
- Permission to create, enable, read and drop the Extended Events session, checked by a preflight.

Capture is optional: a failure never prevents ordinary execution or Client Statistics. When capture is unavailable
(unsupported server version, missing Extended Events permissions, or startup failure), Messages notes the reason and
points to the manual `SET STATISTICS XML ON` workaround, whose returned Showplan XML opens in the same plan viewer.
Setup, read and cleanup have independent deadlines. Cleanup removes the collector even after a failed start or read;
on SQL Server 2025 and for database-scoped sessions, `MAX_DURATION` is a backstop.

When you also use `SET STATISTICS XML ON`, the manual plan stays in Results. Varia uses it for the matching
toolbar capture, including on SQL Server 2017 where the capture can omit the statement type. Each execution
keeps its own plan. If the batch is unknown or the capture is incomplete, Varia keeps the sources separate.

### Collector recovery

If the application or backend dies mid-capture, its collector can be left on the server. A later server-scoped capture
removes such collectors; there is no background timer.

- Server-scoped collectors are named `VariaActual_<client GUID>_<query physical GUID>_<observer physical GUID>` (110
  characters): SqlClient's `ClientConnectionId` for the event predicate, then the query's and observer's **physical**
  server connection IDs (not MARS request connections) to prove liveness. Database-scoped collectors keep random GUID
  names and need no extra DMV permissions.
- Recovery runs in a slice of the setup budget (see [Limits](#limits)). A collector is removed only when both physical
  connections are absent, its name parses, its predicates exactly match the named client GUID and one valid SPID, and
  its event/action/target shape matches Varia's. A prefix, program name, host, reused SPID or age alone never
  authorises removal; idle connections count as live.
- The scan rotates per server, starting after the last definition the previous capture examined, so refused or
  blocking definitions cannot hide later orphans. A refused DROP moves on; a lost connection or the end of the slice
  ends the pass.
- Legacy names from earlier builds (`VariaActual_` plus 32 hex digits) cannot identify their observer. One is removed
  only if its shape and predicates (session id and client connection id) match Varia's and either it is stopped while no
  connection holds its watched session id, or its `sys.dm_xe_sessions.create_time` (server local time) is more than a
  day old. Running legacy collectors younger than a day, and stopped ones whose session id is held, are left alone.
- Immediately before each DROP, SQL Server rechecks the definition ID, name, predicates, shape and both connection
  identities. The identifier is built server-side with `QUOTENAME`; all DDL values are parameters, and the statements
  are held to `ActualPlanSql.Lint` (dynamic SQL only through `sys.sp_executesql` of literals, `QUOTENAME(@name)` and
  server-side `CONVERT`s; only known variables; no DDL but event sessions').
- Inspection, permission or DROP failures produce a bounded notice and are retried on a later capture.

Limitations: database-scoped collectors (including Azure SQL, whose database-scoped DMVs cannot prove global absence
after `USE`) are never swept and rely on normal cleanup and `MAX_DURATION`. Unknown or modified shapes are left alone.
A permission failure or a server that has not yet noticed a disconnect defers recovery. Large backlogs take several
captures. An installation that never starts another capture never recovers. Recovery is live-tested on SQL Server 2025
only (including the pre-2025 no-`MAX_DURATION` DDL); 2017-2022 and Azure have not been run live.

## Live plans

Enable **Include Live Execution Plan** for a query tab from its **Plan ▾** menu, the Query menu or the command palette, then
execute normally (F5, Execute or a selection). It applies to queries executed in Varia. The Execution Plan output shows
Live and Actual modes and switches to Actual on completion. A cancelled, timed out or failed statement can keep a
partial live snapshot beside completed captured statements; partial snapshots are labelled as such and never presented
as actual statistics.

Requirements:

- SQL Server 2017 or later, or Azure SQL / Managed Instance. Enabling Live also requests Actual capture, so the
  combined feature needs 2017 CU14+; SQL Server 2016 is reported unsupported.
- Lightweight profiling. It is on by default from 2019 but can be disabled per database. On 2017, starting the Actual
  capture event enables it. Varia never changes trace flags or database settings.
- `VIEW SERVER STATE` through 2019, `VIEW SERVER PERFORMANCE STATE` from 2022. Azure SQL needs `VIEW DATABASE STATE` or
  administrator access depending on tier. Without Actual capture rights, an already profiled query can still show
  transient data.
- Standard profiling and runtime parameter collection are never enabled; runtime parameter values appear only if SQL
  Server supplies them.

Behaviour:

- The user's batches run with their normal SET, transaction, temporary-table and row-count semantics. No profiling SET
  option, hint, trace flag or database configuration is injected.
- Sampling uses `live.subscribe`/`live.update` (`query.plan`), keyed only by the executing query UUID and resolved
  only for its owning connection. An observer on the monitor pool reads `sys.dm_exec_query_statistics_xml` and checks
  permissions in the same round trip. Each sample verifies the SPID and server connection ID and is discarded if the
  batch/GO-iteration changed during the read. Rows and CPU sum over threads; elapsed time uses the maximum.
- Sampling runs at most once a second, slowed by the scheduler's time budget, renderer acknowledgements and load
  backoff. Statements that finish between samples appear through Actual capture when available. SQL Server can return
  NULL when profiling is unavailable or the plan exceeds its XML nesting limit.
- Hidden-view settings apply when you hide the plan or minimize the window showing it.
  Switching to SSIS Studio keeps a selected plan in the main window sampling at most once every 30 seconds.
  A visible plan in a separate query window keeps its usual interval.
- The first sample (or a changed plan or batch) carries the parsed plan; later samples carry counters only. Live and
  completed statements match by StatementId, QueryHash, a SQL text hash, NodeId, batch and GO iteration. The text and
  literal-expression hashes together separate different SQL that reuses IDs and query hashes; a statement with an
  unknown batch identity is kept separate. Ambiguous snapshots stay partial, and repeated runs of an identical
  statement between samples cannot be told apart. A recompilation with a new structure gets a new layout; camera and
  matching selections persist.
- An operator is highlighted as active when its output rows increased since the previous sample. Blocked operators, or
  ones that consumed work without producing rows, are not shown as active.
- Live samples do not carry per-thread diagnostics, spill or grant details; those appear from the captured Actual XML.
- Closing results, replacing the run or closing the tab releases live data; finishing stops the subscription and keeps
  the last sample within the [retention limits](#limits). Permission, version, budget and backend-loss problems
  appear as view states while execution keeps its own outcome.
- When a ninth query has live statistics, Varia releases one snapshot. It chooses a finished query before a
  running one, then a hidden plan before a visible one. Within each group, the oldest first sample goes first.
  Releasing a running snapshot ends its sampling. The query continues and any captured actual plans remain available.
  The viewer explains the release and shows the actual plan when available.

References: [live XML API and permissions](https://learn.microsoft.com/en-us/sql/relational-databases/system-dynamic-management-views/sys-dm-exec-query-statistics-xml-transact-sql),
[profiling infrastructure](https://learn.microsoft.com/en-us/sql/relational-databases/performance/query-profiling-infrastructure).

## Estimated plans

Use **Query › Display Estimated Execution Plan**, the query bar's **Plan ▾** menu, the editor context menu or
**Ctrl+L** (**⌘L** on macOS). A selection takes precedence over the whole editor. The query must be connected.
**Cancel** stops acquisition, including compilation waiting on schema locks.

Results appear in the query’s **Execution plan** tab labelled **Estimated**, with the same canvas, outline, search, properties,
zoom and fit; runtime rows and timings are unavailable. **Open Plan Document** opens a `.sqlplan` document with the
normal save and recovery behaviour. If the [XML limit](#limits) is reached, the viewer identifies any released
estimate. To compile the current SQL again, choose **Display Estimated Execution Plan** for an isolated estimate
or **Display Estimated Plan in Query Session** for a session estimate. Release leaves the query’s results and
Plan History intact.

Estimation keeps the last data grids and leaves **Include Actual Execution Plan** unchanged. The next ordinary
execution replaces the estimate; F5 runs one from the output too. Varia remembers the selected output view when you return to the tab or press
**Ctrl+R** (**⌘R** on macOS). Hiding output during compilation keeps it hidden when the estimate finishes.
**F6** moves focus between the query editor and its selected output, including a plan without any result grids.

### Isolated and query-session modes

- **Isolated** (default; toolbar and Ctrl+L) opens a fresh, unpooled connection with connection recovery disabled,
  using the query's credentials, selected database and Varia's SET defaults. The tab's session, transactions,
  temporary objects and SET options are untouched whatever happens, but the estimate cannot see local temporary tables
  or procedures, earlier SET changes, impersonation or uncommitted changes.
- **Query session** (**Query › Display Estimated Plan in Query Session**, the context menu, or **Estimate in query
  session** in the header chip) is opt-in for each acquisition. It borrows the tab's physical connection through its session
  gate, opening one with the normal defaults if needed; an existing session is never reinitialised or silently
  reconnected. Temporary objects, runtime SET options, impersonation and uncommitted data are visible to compilation.
  The toolbar database is applied temporarily and restored, as are standalone `USE` batches. The chip
  in the output's header names the mode; press it for what the mode means and **Estimate in Isolation**. The result
  reports the final compilation database and the borrowed session's SPID/login.

Neither mode executes anything. Create-then-use temporary-object scripts can fail; table and local variables from
earlier submissions are unavailable; SET, EXECUTE AS and transaction commands in the selection are not executed.
Dynamic SQL and stored procedures have SQL Server's usual estimated-plan limitations.

Query-session compilation has side effects:

- `@@ROWCOUNT` and `@@ERROR` are overwritten (both 0 after successful cleanup) and cannot be restored.
- SQL Server can take schema locks and update statistics. Cancelling blocked compilation with **XACT_ABORT ON** can roll
  back the open transaction. Check `@@TRANCOUNT`/`XACT_STATE()` after a cancellation or error.
- TEXTSIZE is raised temporarily so XML is not truncated, then restored with QUOTED_IDENTIFIER and the database. Other
  SET options stay in force. Scripts containing OFFSETS or FIPS_FLAGGER are refused in session mode.
- An existing SHOWPLAN, NOEXEC, PARSEONLY or FMTONLY setting that stops a sentinel SELECT from running causes refusal;
  the setting is left unchanged.

### Batches and guards

The whole selection is validated before a connection opens, with normal GO parsing, repetitions, SQLCMD rejection and
line offsets. A standalone `USE [database]` batch switches database between compiled batches; batches mixing `USE` and
queries are rejected (split at GO or pick the database in the toolbar). The tab's database is not changed.

`SHOWPLAN_XML` is turned on in a separate batch. Explicit SHOWPLAN, NOEXEC, PARSEONLY and FMTONLY tokens are refused
anywhere in the SQL, ignoring strings and comments, so submitted SQL can never switch capture off and execute. An
identifier with one of those names can also be refused.

Compiling needs the permissions to compile the SQL, including SHOWPLAN in referenced user databases
([SET SHOWPLAN_XML](https://learn.microsoft.com/en-us/sql/t-sql/statements/set-showplan-xml-transact-sql)). Errors
appear in the pane; Varia never falls back to executing the query and never retries it.

### Cleanup and tab lifecycle

Every capture turns SHOWPLAN off under its own cleanup budget, and isolated connections are always disposed. In
query-session mode, Varia then checks that a sentinel SELECT executes and restores context; after errors, cancellation
or timeouts the session stays open if cleanup succeeds, and the error text tells that apart from `SESSION_LOST`. If
cleanup or transport fails, the session is closed (SQL Server rolls back its transaction and drops its temporary
objects) and the next execution opens a new one. A previously unfinished commit keeps its unknown-outcome warning.

Nothing queues on a busy session gate: a running query blocks both modes, and a session estimate blocks state reads,
commits and execution until it settles. Closing a tab during an isolated estimate shows the normal commit-or-rollback
prompt; cancelling the prompt keeps the estimate running, and proceeding cancels it without forcing a rollback of the
ordinary transaction. During a session estimate, closing uses the **running query** prompt: **Keep Running** leaves
capture running, and proceeding cancels, waits, then closes with rollback.

## Plan history

Choose **Window › Plan History**, search for **Plan History** in the Command Palette or select
**Plan history (N)** in a `.sqlplan` tab or in the toolbar of a SQL Server query's plan, where it is an icon beside
**Open Plan Document**. While that plan is paused, released or unavailable, the button is under the message instead. Each
opens the same Plan History tab in the main SQL Workbench, even after all query tabs close. From a popout, the main
window comes forward and the query stays in its own window. Return to the query tab to execute again.

To open a SQL Server snapshot from the editor, enable **View Execution Plan** under
[Query Hints](language-services.md#query-hints) before capturing a plan. Choose **View Actual Plan** after running
with actual capture on or **View estimated plan** after requesting an estimate. The label includes the batch
and iteration by default, for example `View Actual Plan · Batch 1, iteration 1`. A numbered link marked
**Batch**, **Run** or **Estimate** refers to the whole submission. You can close the results grid and still use the plan
link. Removing the snapshot removes its link. Turning off a plan hint clears its links and leaves the snapshots
in Plan History. Turn it back on before the next capture. Finish an active comparison before following another plan link.

The workbench copies the original XML of completed Actual captures, Showplan results returned by SQL and successful
estimates, whether or not you opened their viewer. Transient live samples are not retained.

- Select a snapshot to view it. **Open Snapshot Document** opens an independent `.sqlplan` document. **Save Plan As…**
  saves `.sqlplan` or `.xml` directly, including XML too large for an editor. Saved files contain only the original
  XML.
- **Pin Snapshot** protects an entry from eviction. **Remove Snapshot** removes it, pinned or not. **Clear Unpinned**
  keeps pins; **Clear All Snapshots** asks for confirmation when pinned plans would be removed, then removes them too. Both cancel pending copies. Opened documents and saved files are
  unaffected, and editing a document does not change its snapshot.
- History belongs to the workbench window, across all its query tabs (popouts use their owner's). It survives
  re-execution, closing results or tabs, disconnecting, backend loss and closing Plan History. Closing or reloading
  the window clears the history, including pins. Hot exit and AutoRecover omit the tab and its contents.
- Each entry records, when known, its source, capture type, batch, tab, server, requested and final database, timing,
  SPID/login and the submitted SQL with its starting line. Metadata is copied at start and completion, so later edits do
  not rewrite it. SQL can contain sensitive literals; history stays in memory unless saved.
- Labels: toolbar captures are **Actual** (even with Live on). Estimates are **Estimated** with their **Isolated** or
  **Query session** mode. SQL-returned results are **SQL-returned (capture type unspecified)**, because the result does
  not say whether `SHOWPLAN_XML` or `STATISTICS XML` produced them. Completed statements from a cancelled, failed or
  lost run are **Partial execution**; incomplete or truncated XML is labelled separately. Full SET options, parameters
  and server environment are not reconstructed, and the final database does not identify each statement's database in a
  `USE` batch.
- Acquisition: a query stays reserved until its XML copy settles, so the next F5 cannot release XML before it is
  copied. Closing a tab before its execution completes creates no history. Backend loss keeps entries already copied;
  unread sources fail with a notice, and failures do not block later documents. Clearing invalidates pending reads.
  When too many executions finish together, the workbench skips excess copies. Plan History shows the latest
  retention issue.
- Building a graph needs the backend parser; XML source and saving work without it.

## Comparing plans

In **Window › Plan History**, select **Compare Plans**. Choose left and right inputs from retained snapshots
or open `.sqlplan` documents and press **Compare Selected Plans**. To add a file, choose **Open Saved Plan…**
and return to Plan History. You can choose the same input twice. Similar choices show a folder, start time or
short identifier. Hover for the full path or capture context.

- Pressing Compare freezes both XML strings, including a document's unsaved edits. Later edits, saves, renames,
  closing a source or removing a snapshot leave the frozen inputs intact. An unavailable input cannot be used
  for a new comparison. **Swap Plans** reverses the sides and delta direction, reusing parses and layouts.
- **Open Frozen XML** opens one side's exact input. Return to Plan History to see the comparison again. While
  hidden, the tab releases both graphs and the matching worker. Returning can reuse a parse still in progress.
  The tab remembers the selected pair and operator, view settings and expanded details. If the comparison
  paused, choose **Load comparison** to resume it. If it failed, the error stays visible until you choose
  different inputs or press **Compare Selected Plans** to retry.
- One row under the inputs (two in a narrow window) has both frozen inputs, the counts of what was paired and what was not, and
  the statement selector. Opening an input's line shows what is known of its capture below that row.
- In each view the zoom and **Fit Batch** stay at the end of the toolbar while the rest of it scrolls, and the outline and
  the properties open no wider than about a third of the view each, or their smallest width in a narrow window. This leaves the
  widths you chose for plans as they are; resizing a pane here sets them, as it does in a plan on its own.
- With **Link selection, zoom and pan** on, both graphs show the same part. They open on the statement
  selected in the pair list, in both plans, where one plan's batch would be too small to read or would leave it out. When their panes change size, a plan you fitted is
  fitted again and the other follows it. While the fitted one shows its Statement SQL, the other keeps what is in its middle.
- The active comparison keeps its own two frozen XML inputs outside the snapshot budget, even after you
  clear history. Choosing another input, comparing again, closing the comparison or closing the tab releases them.
- Retained inputs keep capture type, estimation mode, batch/repetition, outcome and partial/incomplete/truncated flags.
  For saved XML, the comparison shows the file name, revision and whether unsaved edits were included. Runtime fields
  alone cannot establish a capture type.

### Pairing

- Statements pair by unique exact trimmed text and type, then by unique query hash and type. Text is not case folded or
  whitespace normalised. Repeated statements are ambiguous; StatementId and order never decide. Hashes are hints, not
  proof of equivalence.
- Operators within a paired statement pair by unique physical/logical operation, object and normalised predicates;
  then operation and object; then logical operation and object (allowing a changed physical operator). Uniqueness is
  checked against the whole scope. Paired parents can disambiguate operators in different branches; identical repeated
  siblings stay ambiguous. NodeId, position, cost and runtime counters never decide identity. Matching is
  deterministic and conservative and can leave plausible counterparts unpaired.
- Values the parser shortened (`textShortened`, `identityShortened`, `detailsShortened`) never form an exact match on
  that field; where shortened values agree, the UI says equality is unverified instead of `Same`.

### Inspecting differences

- The statement selector lists paired, ambiguous and side-only statements. The **Pairing List** shows operator entries
  with reasons, 50 per page. Outlines mark side-only, ambiguous, structural changes (different paired parent or sibling
  position) and property changes (raw properties, predicates, outputs, warnings, spills). An unpaired parent makes the
  structural relationship unavailable.
- **Differences** shows the selected pair's estimates, counters, properties and diagnostics in the **Operator
  differences** grid, and, under **Statement estimates, parameters, memory grants and warnings**, the paired statements'
  in the **Statement differences** grid. With no operator selected it asks for one; the statements' grid is there all the same.
  Each row says what changed in its Delta / change column, which opens in view beside long values. Both are results grids:
  select cells or Ctrl+A, copy with Ctrl+C or Ctrl+Shift+C with headers (⌘C, ⇧⌘C on macOS), sort by a header, or save through **Save
  Results As**. Each viewer's Properties pane remains available.
- **Link selection, zoom and pan** is on by default: selecting an operator selects its counterpart (or clears the other
  side), selecting a statement pair moves both outlines, and both canvases share camera coordinates. Turn it off for
  independent views; Differences still follows the last inspected pair.

### Units

- Deltas are **right minus left**; percentage is `(right − left) / left × 100`. Two zeros give 0 and 0%; a nonzero value
  against zero says **zero baseline**. Missing, invalid, negative, non-finite or overflowing values are unavailable.
- Counters and estimates use the scopes in [Properties and diagnostics](#properties-and-diagnostics). Operators are not
  summed into query totals, costs are optimizer cost units (not milliseconds), GO repetitions are separate inputs,
  and no per-worker normalisation or statistical significance is inferred. Partial captures stay partial.
- A reported empty parameter value is a measured empty string; missing is unavailable. Unavailable or omitted lists
  never become zero; an empty list says None reported.

Comparison does not cover live samples, semantic equivalence, manual pairing or per-worker matching.

## Client Statistics

Use **Query → Include Client Statistics** (Shift+Alt+S on Windows/Linux), the palette or the toolbar. The toggle
belongs to the query tab. Execute normally. The **Client Statistics** output tab appears when the first
attempt finishes, even if its counters are partial or unavailable. You can also use **Window → Client Statistics**.
Turning collection off keeps the tab and its history. Reset removes the tab until another sample is ready.

- The comparison is a results grid in the report's order (it does not sort): select cells or press Ctrl+A, then Ctrl+C
  or Ctrl+Shift+C to copy with headers (⇧⌘C on macOS), ready to paste into a spreadsheet, or **Save Results As** to write CSV, TSV or
  JSON. Each measurement's definition is its last column.
- Each included execution is one sample, with all GO batches and repetitions combined. Choosing an execution compares it
  with the previous included attempt in the same context; Change is selected minus previous. Average uses only
  successful, available samples, per metric. Zero is measured; **Unavailable** means no usable measurement. Errors,
  cancellations and timeouts keep partial counters but are excluded from averages. An execution with no summary (for
  example a backend crash) has an unavailable sample.
- Each query tab keeps ten attempts in memory, including the running one. The report follows the latest run until you
  choose an execution. Switching tabs or output views keeps that choice and each report’s selected cells and scroll
  position. When the chosen execution falls out of history, the report follows the latest run again.
- The notes line under the table shows the measurement scope and comparison rules over the report. Press it again, or
  Escape, to close them.
- Close Results, re-execution and turning collection off keep the history. **Query › Reset Client Statistics** clears
  it without changing the toggle or affecting SQL Server. Converting to Multi-Server, closing the tab or reloading or
  closing the workbench also clears it. A connection or database change, session loss, reconnect or change to Actual
  or Live capture starts a new comparison context. Completed samples survive backend restarts.
- SqlConnection statistics are reset after session setup (prologue, database change, plan observer) and read after
  every reader closes. No extra SQL runs on the user's connection, so `@@ROWCOUNT`, `@@ERROR`, SET options, temporary
  objects and transactions are preserved. Monitoring and plan capture use other connections and are excluded;
  user-requested `STATISTICS XML` output is included. Server profiling can still affect performance.
- Metrics (each is defined in the pane): bytes and buffers are SqlClient TDS traffic including metadata and messages,
  not TCP packets. Round trips are command/reply exchanges. Statement, row and transaction counts follow completion
  tokens; `SET NOCOUNT ON` can suppress row counts, interrupted statements may be missing, and rows beyond display
  limits are still counted.
- `NetworkServerTime` is reply-wait time, combining network latency and server work. Collection wall time is Varia's
  backend stopwatch for executing, reading, formatting and storing results, excluding connection setup, observer work,
  IPC and painting. Both have millisecond resolution and can be zero; neither is SQL Server CPU time.
- `ExecutionTime` is deliberately not shown: with Microsoft.Data.SqlClient 7.1 the asynchronous path reports 0 ms for a
  query that waited about 150 ms. `ConnectionTime` is not an execution timer and is omitted. Missing, negative, saturated
  or wrongly typed counters are omitted, never shown as zero. See Microsoft's [provider statistics
  reference](https://learn.microsoft.com/en-us/sql/connect/ado-net/sql/provider-statistics-sql-server).

## Limits

| Area | Limit |
| --- | --- |
| Live sample | 1,048,576 XML characters, 2,000 operators, 192 KiB serialized payload; at most one sample a second |
| Live retention | 512 statements, 10,000 operators and 4 MiB parsed live data per run; 8 snapshots across the workbench, including popouts. See [Live plans](#live-plans) for release order |
| Actual-mode canvas | 512 statements, 10,000 operators; captured actual data takes priority over partial snapshots, which stay visible in Live mode |
| Plan document | 8,388,608 XML characters, 512 statements, 10,000 operators |
| Actual capture | 5 s setup (including a 1 s recovery slice: 17 candidates selected, 16 checked), 5 s read, 5 s cleanup |
| Estimate request | 30 s acquisition budget, 35 s IPC deadline, 2 in flight, 64 XML documents, 2,097,152 total XML characters; 2 s SHOWPLAN cleanup |
| Retained estimates (renderer) | 16,777,216 XML characters across tabs. Varia keeps the incoming estimate and releases hidden estimates first, oldest completion first within each group. Empty results use no XML space |
| Plan history | 32 entries and 64 MiB accounted payload (pins count; oldest unpinned evicted first; when pins fill it, new entries are rejected with a notice); 64 documents per execution; 2 acquisitions per window, 5 s deadline each |
| Comparison | 2 frozen inputs (up to 32 MiB UTF-16 XML); 35 s preparation deadline; up to 20,000 operator entries; 50 pairing entries per page; text cells show 4,096 characters (equality uses the full value) |
| Diagnostics | 64 items per structured list, 128 thread entries per operator, 16,384 structured entries per document, 1 Mi-character diagnostic text allowance |
| Preparation | Up to 2 plans assembled at once and 2 active XML reads or parses, each with a limit of 64 requests including its queue |
| Mounted viewers | 32 views, 20,000 operators and 1,024 statements across models, 24 Mi serialized text units for accepted XML models and space for 20,000 graph nodes. A comparison reserves both graphs together |
| Parsed LRU | 64 entries, 20,000 operators, 16 Mi serialized text units |
| Layout LRU | 32 entries, 20,000 operators, 4 Mi weighted units |
| Labels | 128 reusable spare sprites; 2,048 fitted-text entries |
| Minimap | 80 × 48 cells; hidden under 400 × 160 px and while the whole plan is in view |
| XML line drawn by Go to XML | 250,000 characters |
| Client Statistics | 10 attempts per query tab |

Exceeding an estimate limit fails the request with advice to estimate a smaller selection. Diagnostic omissions produce
a notice; runtime aggregates still use every thread entry, and the original XML is the complete fallback.

### When a plan pauses

If the open graphs reach the shared limit, Varia pauses hidden views first. If the remaining graphs are
visible, choose **Load plan** or **Load comparison** in the view you want to use. This can pause another
view. A paused plan waits for you to load it, so two large graphs cannot keep reloading each other.

The viewer keeps its selection, outline settings, zoom and position. Compare keeps both frozen inputs.
Loading a view does not execute SQL again. Normal limits on live snapshots, retained plans and estimates
still apply. Live samples use the operator and layout allowances, with their own live data limits.
A visible plan can grow as new samples arrive, pausing another graph if necessary.
A paused live plan counts as hidden for sampling and eviction.

## Implementation notes

Rendering and DPI:

- The canvas uses its window's full device pixel ratio with `autoDensity`. Static edge and operator-card base geometry
  is retained across pan, zoom, hover, and selection (rebuilding only when layout, theme colours, row-flow visibility, or
  quantized live edge widths change); hover, selection, and active live-operator highlights render on a separate overlay
  layer. Below `scale < 0.15`, the canvas switches to a batched low-zoom LOD layer (plain filled rectangles and
  single-stroke edges without arrowheads). Text rasterises at `renderer.resolution × camera.scale` with `roundPixels`;
  panning reuses textures and zooming regenerates visible labels. DPI changes and popout moves redraw. If full DPI
  exceeds WebGL limits or the browser allocates a smaller buffer, the highest fitting resolution is used; if none
  matches, the viewer falls back to outline and XML. `PlanCanvas` deletes the `null` text-cache entries Pixi 8 leaves for
  released keys after each frame.
- `npm run test:plan-text-quality -- --baseline <rev>` (default `origin/main`) (installed Chrome or `VARIA_BROWSER_EXECUTABLE`) renders the
  WebGL canvas at several zoom and DPI levels beside a baseline revision into `artifacts/plan-text-quality/`.

Deferral and caching:

- Parsing waits for pane visibility and viewer intersection; layout and Pixi also wait for a visible canvas. Hiding
  output releases Pixi; showing it reuses cached parses and layouts, as do Graph/XML and tab switches. GPU contexts are
  recreated on show. Pixi draws on demand, with no animation ticker, culls to the viewport and draws nothing while
  hidden.
- The mounted-view budget is separate from both reuse caches. Shared models count once, and each
  graph reserves its full shape even with branches collapsed. A valid plan assembled from multiple
  sources can use the viewer alone if it exceeds the serialized text allowance. The source limits
  still apply. Pausing unmounts graph data and cancels pending layout and matching work.
- The viewer and both sides of Compare share two preparation slots. Compare freezes selected documents
  when you click Compare. Preparation waits for a slot before reading the source and submitting the XML.
  Leaving the view drops a waiting request when its last reader leaves. A submitted
  parse keeps its slot until it settles and is never retried automatically. The comparison deadline includes
  time spent waiting.
- The cache shares a parsed model by owner, source and document revision. It keeps no XML or failed
  parses. Layout keys use exact ordered
  statement/operator/parent identities, not runtime values. Result release, backend restarts, query replacement and
  document edits or close invalidate entries; late replies cannot repopulate them.
- Labels are pooled by statement/operator identity and role; only newly visible or changed labels get new text.

Layout and live updates:

- Plan graphs across all windows, including both sides of Compare, share two layout workers. They take
  turns in request order. Hiding a graph or changing its structure cancels obsolete work. Hiding a
  graph also releases its idle worker. Otherwise workers stay available for reuse for 15 seconds, even
  after rejecting an invalid graph. The 20-second deadline includes time spent waiting. If layout fails,
  use **Retry plan viewer** to try again.
- Each layout worker uses iterative threaded tidy-tree contours in O(operators + edges), keeping SQL Server's input order
  and orthogonal parent/input ports and compacting irregular subtrees. It supports forests and rejects duplicate IDs,
  missing parents and cycles. `tests/bench/plans.bench.ts` measures it against floors in `tests/bench/floors.json`.
  After a timeout, worker failure or GPU error, use the operator outline or open the XML source if available.
- Live counter updates are linear in retained operators and invalidate one frame without rebuilding spatial indexes,
  the scene or the layout. Selection and camera survive hiding output or moving a query.

Parser model:

- Statements and operators carry optional `diagnostics` objects; older replies and saved XML without them still work.
  The parser is a streaming, Showplan-namespace collector with no schema validation or version gates; unknown operators
  keep their raw properties.
- Legacy raw fields take text-budget priority over diagnostics. If diagnostics would exceed the reply cap, they are
  dropped with a notice before a graph that fits without them is rejected. A parameter value cut by the budget is
  unavailable, not empty.

Viewer API for linked views:

- `PlanViewer` takes an optional `controllerRef` (`getCamera`, `setCamera`, `restoreCamera`, `getSelectedOperator`, `selectOperator`)
  and `onCameraChanged`/`onSelectionChanged` callbacks. Unchanged cameras and selections emit nothing, so two viewers
  can forward to each other without looping; `selectOperator('')` clears and unknown IDs are ignored. Host-controlled
  `navigation` values and remote cameras apply without emitting. The viewer does not match operators: hosts pass exact
  viewer identities.
- Comparison matching runs in a terminable worker, linear in the bounded input (indexed equality and paired-parent
  queues, no edit-distance matrix). Changing, swapping or closing terminates workers so stale results cannot restore UI.

Tests: `tests/retained-plans.test.ts`, `tests/plan-comparison.test.ts`, `tests/plan-comparison-ui.test.ts`; the .NET
live suites `Execution`, `EstimatedPlans` and `ClientStatistics`; and `scripts/live-plan-smoke.mjs`,
`scripts/estimated-plans-smoke.mjs`, `scripts/retained-plans-smoke.mjs` (`npm run test:retained-plans`) and
`scripts/client-statistics-check.mjs`. Set `VARIA_TEST_SQL_SERVER` for the real-server lanes; see
[testing.md](testing.md).
