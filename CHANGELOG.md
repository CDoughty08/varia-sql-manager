# Changelog

## [Unreleased]

### Things to know

- **Intel Macs are no longer supported:** Varia for macOS now ships for Apple silicon only. Releases from 0.10.0 on have no Intel Mac download; a copy on an Intel Mac still says when a release is out, but finds nothing to install for it.
### New and improved

- **Search Objects tiered startup reload, BigQuery pass-2 allowance sharing, and admission-based definition recovery:** Connecting to SQL Server or BigQuery now reloads saved indexes by tier under the global Names cap—loading only **Names** (leaving **Children**, **Definitions**, and SQL Server **Listing** cold on disk for on-demand editor lookups and cold search). When a scope's names exceed the cap's remaining room, startup reads sealed headers first, orders units by priority (SQL Server: databases active in open query tabs then recency; BigQuery: billing project, then starred projects, then recency), fetches `unit_names` in batches only for the fitting prefix (handling mid-startup generation replacements), and holds the rest as compact stubs without decrypting or unpacking their blocks—eliminating BigQuery's old discovered-dataset reload cliff while Pass 1 still confirms unchanged datasets from stubs. BigQuery pass 2 now shares the build allowance through `IndexBuildCoordinator` without holding a share across admission waits, accounting transient fetched details so concurrent readers lend share or outgrow cleanly to the single read-alone slot, and SQL Server re-reads saved databases and shared resource sets that left definitions out for memory under the admission rule (counting evictable tiers) instead of raw free memory ([Search Objects](docs/object-search.md#reloading-a-bigquery-index)).
- **Drop several servers on a query:** Dragging one of several servers selected in Object Explorer now carries the whole selection. Dropped on a single-server query, it makes that query a multi-server query on the selected servers (hold Shift to keep the query's own server and add them; Shift also adds a single dragged server instead of moving the query); dropped on a multi-server query, the servers are added, skipping ones it already has; dropped on a tab strip's empty space, a new multi-server query opens. The query's session ends first, as with Change Connection, and its single-server results are closed. Shift is the **Add Servers to Query** mouse gesture, remappable on the Shortcuts page; Insert Server Name no longer offers Shift ([Connections and Object Explorer](docs/connections-explorer.md#moving-a-query-by-dragging-a-server), [Multi-server queries](docs/multi-server-query.md#managing-targets-on-a-query-tab)).
- **Dock the column profile on the left, and resize it:** The Results pane's column profile can now sit on the left of the grids as well as the right. Use the Move button in its header, right-click the panel, choose Column Profile on Left in the results toolbar's ⋯ menu, or run Column Profile: Dock on Left from the palette. Drag (or arrow-key) the edge between the panel and the grid to set its width, which applies on both sides and is remembered. Options › Grid display has both settings: Column profile position and Column profile width. Pivot stays on the right ([Results tools](docs/results-tools.md)).
- **Search Objects cold search over evicted on-disk index tiers:** Search Objects tabs now stream matches from evicted encrypted on-disk tiers (`Definitions`, `Children`, and stub-only `Names`) via `explorer.search.more` and `explorer.search.close` into an **On disk** group below hot hits (with per-server **On disk** subgroups and scroll anchoring under **All servers**). Hot rows matched in cold definitions are patched in place without duplication or inflating the total, hits never shift once you interact (exact on-disk matches promote before interaction, or land at the top of **On disk** with a status link afterward), and a SIMD UTF-8 byte pre-filter with 2 global FIFO 8 MiB scan slots scans a full 2 GiB store in ~7–8 s and 5,000 BigQuery datasets in ~0.1 s. Ctrl+Q and Object Explorer's search box stay instant in memory and show a note linking the full query into a Search Objects tab whenever relevant items are on disk ([Search Objects](docs/object-search.md#searching-on-disk-cold-search), [IPC](docs/ipc.md)).
- **Search Objects cold-part rebuilds, off-request-path BigQuery detail `Apply`, details digest, whole-project `Relist` marks, and tiered LRU eviction enabled by default:** Index rebuilds (SQL Server selective re-reads, BigQuery changed listings/pass 2, `Apply`, and the 4 h background re-read) now load every cold part first under a partial-unit guard and fall back to whole reads when cold parts cannot all fit, while BigQuery pass 1 decides unchanged datasets from hot Names facts or compact stubs without calling `Known` or loading cold parts and compares an 8-byte details digest with persisted `Unconfirmed` / `PutBack` flags and `detailFetch` sequence numbers. BigQuery property reads (`TableRead`/`RoutineRead`) and `language.hydrate` for indexed datasets now queue off the request path into a bounded, coalesced per-dataset `Apply` job (exposed immediately as an overlay to editor lookups and Properties, tracking dropped details via `droppedAt` and merging newer-wins under the unit's write turn), the 4 h background sweep inspects hot Names and facts without loading cold parts when digests match, `Ctrl+Shift+R` scoped refreshes work with cold parts on both SQL Server and BigQuery, whole-project BigQuery DDL marks keep stored rows and cold parts via a dedicated `Relist` set, and strict-LRU tiered eviction (`EvictionEnabled`) is now enabled by default ([Search Objects](docs/object-search.md#memory)).
- **SQL Server Agent job categories:** Change the category of any number of selected jobs at once with Change category… in Job Activity Monitor, or of one job with Change Category… in Object Explorer; a preview lists each job's current and new category before anything changes, and jobs already in that category are skipped. Job Activity Monitor has a Category filter button, and Object Explorer's Jobs folder has Filter by category › (Filter by Category… on macOS) and a Category property in Filter Settings ([SQL Server Agent](docs/sql-server-agent.md)).
- **Agent SSIS steps: a searchable Package field:** An SSIS package step's package is now one field that shows its `\SSISDB\…` path. Type any words from the folder, project or package name to search the whole catalog at once (no expanding first), with matches highlighted, as a ranked list or a tree of only the matching branches. Click or Enter puts the package in the field; Esc keeps the current one. An empty field lists the packages you picked on that server this session, then every folder, and pasting a full path works too ([SQL Server Agent](docs/sql-server-agent.md#how-it-works)).
- **Editor lookups, hover, completion, preview drawers, and diagnostics while Search Objects tiers load:** Moved `language.lookup`, `language.complete`, and `language.hover` onto a slotless `Lookup` lane (keeping `language.diagnostics` and `language.hydrate` on `Metadata`) with bounded cold-tier loading (single-flight waiter coalescing per `(unit, tier)`, max 1 distinct cold load waited on per connection and 8 global waiters, 8 s wait for hover/preview drawers/Go To Definition, 300 ms wait for SQL Server completion before returning incomplete from hot tiers, and `loading` answers on timeout rather than `partial` while loads finish in the background). Waiting lookups and hovers now carry an optional `requestId` cancellable through `varia:language-cancel` (`LanguageRequests`), ending hover foreground/pending barriers immediately on cancel; SQL Server completion and hover warm cold tiers in a `LanguageServiceBroker`/`TsqlLanguageService` pre-pass outside `binding.Serial`, `document.Serial`, and `binding.Foreground` (leasing only inside `Serial` after version checks and queueing gap-evicted loads outside locks). SQL Server diagnostics now lease hot tiers lazily without waiting, skip cold tiers as not checkable, read collation flags from unit stubs before loading, report bounded `coldDatabases`/`coldCount`/`attachSequence`, load cold databases only for the active tab, and re-run on `explorer.index.changed` (`attached`) only for tabs whose last pass reported an attached database cold (or once on tab activation), preserving markers while clearing BigQuery and SQL Server lookup/jump caches. BigQuery auto-hydration now skips loading datasets and un-records `error`, `throttled`, and whole-request failures; BigQuery and SQL Server preview drawers, `IntelliSensePopover`, and Go To Definition report loading states cleanly without caching `loading` ([Search Objects](docs/object-search.md#memory), [IPC](docs/ipc.md#methods)).
- **Search Objects cache core, Clear confirmation dialog, `explorer.index.changed`, and K19 fixes:** Clear Saved Search Indexes now confirms before deleting ("Saved indexes are deleted. Indexes in memory are rebuilt from the server, as on a first connect; a large BigQuery project makes many calls."; Cancel is the default), drops units with cold parts or past the names cap while re-announcing fully hot ones, and pushes `explorer.index.changed` (`invalidated`, plus coalesced `attached` and `evicted` events with unsent retry) so the editor clears completion/jump caches, un-records evicted hydrated BigQuery targets, and rebuilds connected indexed sources. Added immutable leased sibling tiers (`Names`, `Children`, `Definitions`, `Listing`), split per-tier lookup arrays, compact unit stubs with per-provider 64-bit kind masks, strict-LRU eviction through the admission queue (now enabled by default) with background names-cap enforcement and immediate lowered-limit eviction, off-gate BigQuery DDL mark and disk-copy-gone notices, 10-minute page-aware re-offer of refused units, generation-pinned part loads and newer-generation adoption, the deleted-cold-part rule with BigQuery's single-unit read coordinator, and K19 (resource sets reloaded from the store or retained 10 minutes with saving off; BigQuery memory floors folded into the cache when saving + eviction are active, with new objects no longer inheriting the one-step-lower held-details floor) ([Search Objects](docs/object-search.md#memory), [IPC](docs/ipc.md#global-index-events)).
- **SSIS Catalog Properties:** SSISDB › Properties opens the catalog's properties as SSMS shows them, and changes the writable ones through `catalog.configure_catalog`: Clean logs periodically, Retention period (days), the server-wide default logging level (customized levels included), Periodically remove old versions, Maximum number of versions per project and, on SQL Server 2017 and later, the default execution mode. Out-of-range values are marked before Apply, the Script drawer shows the calls, and a change another session made first is never overwritten ([Integration Services](docs/integration-services.md#catalog-properties)).
- **Search Objects per-tier memory accounting, recency ledger, and single admission queue:** Added exact O(1) Names-tier text accounting (`StringPool.NamesRefs` and `NamesTextBytes`, excluding Children, Definitions, and forced resource sets) plus exact `StringPool.ForcedTextBytes` for `ResourceCatalog`, exact per-tier structural byte reconciliation on `DatabaseIndex` (`Names`, `Children` including lazy `TableLookup` arrays, `Definitions`, and `Listing`), a service-wide recency ledger (`IndexLedger`) with an independent lock and shared lock-free `Interlocked` recency stamps across connections holding the same unit, and a single service-wide admission queue (`IndexAdmissionQueue`, interactive-first with 2 s background anti-starvation, priority demotion, direct release-to-head routing including from `StringPool.Release`, and partial-byte handoff on timeout/cancellation). Completion, hover, and `language.lookup` now reserve `TableLookup.BytesFor` up front before acquiring index gates without holding reservations across `waitForLookup` (while diagnostics keep non-blocking `TryTake` + scan fallback), `ResourceCatalog` reserves definitions before `ResourceCatalog.gate`, and `ConnectionIndex.Put` records names-cap overages without ever evicting inside `Put` ([Search Objects](docs/object-search.md#memory)).
- **Search Objects build memory coordinator, immediate memory-limit updates, and batched BigQuery pass-1 saves:** **Index memory limit** (`objectExplorer.search.memoryLimitMiB`) now runs from 512 MiB (its default; previously stored integers in 64–511 MiB are clamped to 512 MiB on load) to 16,384 MiB and applies immediately to the running backend via `explorer.index.setMemoryLimit`. Concurrent index builds now share a bounded build allowance (`min(limit / 4, 256 MiB)` less 16 MiB held back for pending details) with share lending, largest-reader outgrowing into a single service-wide read-alone slot (with reserved write-queue encoding scratch and no double-charging), interactive-reserve and cold-scan-scratch hold-backs, cut-unit `NeededBytes` due-mark gating, a bounded write queue and 100-dataset BigQuery `pendingPass2` window with batched pass-1 SQLite transactions (writing datasets up to 100 once on pass 2 and flushing older pass-1 datasets in shared batches of up to 100), plus charged BigQuery bulk rows, zero-copy listing saves, and a direct sorted SQL Server listing merge with flat `DatabaseReader.Seed` arrays ([Search Objects](docs/object-search.md#memory)).
- **Saved Search Objects indexes work as a use-driven disk cache:** Search hits, editor lookups, and loads now batch use timestamps into `unit_use` (at most every 30 seconds and on shutdown), and saves that would pass **Saved index disk limit** (counted over stored, in-flight, and pending-delete bytes as well as database pages in use) sweep in one short transaction—removing 30-day-unused unheld units with their `unit_use` rows, then pushing out unheld LRU units and 10-minute-idle held units to hint rows—before deleting freed blocks in batches, returning freed pages via `PRAGMA incremental_vacuum` in small background steps, and shrinking the database and WAL files on idle `TRUNCATE` checkpoints. Units larger than the disk limit or past the 8 GiB names bound are flagged (`too_large` / `names_too_large`), skipped by ordinary saves and age-based checks (counted as unverified in the index line), retried only by `Ctrl+Shift+R` (or Object Explorer's Refresh) or a DDL mark's one read, and cleared when saved, expired, cleared, or (for `too_large`) when the disk limit grows. The Memory panel's **Saved on disk** section now shows stored bytes, pages in use, and the database file's size ([Search Objects](docs/object-search.md#saved-index), [Memory panel](docs/status-bar-memory.md)).
- **Change a project's environment references in Project Properties:** The References section of an SSIS Catalog project's properties now adds and removes environment references in place. Add reference opens SSMS's Browse Environments tree (the project's own folder, then every folder of SSISDB) and says which bound parameters the environment would supply; Remove asks first and names the parameters no other reference would supply afterwards. The list shows each reference's folder, variable count and the parameters it supplies, and a summary flags bound parameters that no reference supplies. SQL Server logins on a box server see the section read-only, since SSISDB refuses them ([Integration Services](docs/integration-services.md#project-references)).

### Fixes

#### Workbench

- **Varia stays in front when the Connect dialog closes:** A successful Connect could leave the main window behind other apps on Windows, as if it had minimized. When a dialog's window closes while it is active, the Varia window you were in (usually the main window) now takes focus back first ([Popout windows](docs/popout-windows.md)).

#### Google BigQuery

- **Peek's Preview Rows says why it cannot read a table:** Without `bigquery.tables.getData`, Peek and BigQuery Properties now show the refusal (the table and the missing permission) with Retry and **Show Columns**, which opens the table's columns from its metadata, instead of an empty, partly drawn grid behind "This result is incomplete…"; a read refused after some rows shows them under one notice saying why it stopped. An object whose metadata cannot be read names `bigquery.tables.get` (`bigquery.routines.get` for a routine), shown once at the top with Retry, and its Definition tab no longer repeats it or suggests a billed INFORMATION_SCHEMA query ([BigQuery](docs/bigquery.md#preview-rows)).
- **BigQuery Job History shows the whole range, and filters apply at once:** A range is no longer cut to its newest 1,000 jobs, so Last 7 days on a busy project shows a week rather than its last day. The range loads day by day, several days at once, with its rows shown as they arrive and a meter and "loading, back to …" in the status line; a range holding more than 35,000 jobs keeps the newest and says so. Ranges are now Last hour, 24 hours, 7 days and 14 days, and Custom… picks any window of up to 14 days in BigQuery's 180-day history. State, Type, Statements, Started from Varia and Search apply the moment they change, without listing again, and widening the range reads only the days it adds. Refreshes read less: jobs already held are updated without their SQL ([BigQuery](docs/bigquery.md#job-history)).

### Fixes

#### SQL Server Agent

- **Schedule times take typed digits, and have a time picker:** A schedule's time fields (At, Starting at, Ending at, and a one-time schedule's Time) build each part digit by digit again, so 3 then 0 in the minutes gives 30 and the caret moves on, instead of the 0 replacing the 3 (00). They are now Varia's own 12-hour time field, the same on Windows, Linux and macOS: Up/Down step a part, Backspace clears one, A and P set AM and PM, a pasted time fills the field, and the clock button (or Alt+Down) opens a picker of hour, minute, second and AM/PM columns, where Set keeps the time and Cancel or Esc puts it back. Operator pager duty hours (in whole minutes) and Restore's Backup Timeline use the same field, and schedule dates and the Backup Timeline's Date keep what is typed into them, so a year typed digit by digit no longer turns into 1902 there ([SQL Server Agent](docs/sql-server-agent.md#time-fields)).
- **Log File Viewer's text filter finds a job by its name:** The history's text filter (now **Job, step or message**) keeps runs whose job name, a step name or a message contains the text. Before, it matched messages only, so typing a job's name showed nothing, or showed the job's runs for a moment while a prefix happened to match a message and then dropped them as you kept typing ([SQL Server Agent](docs/sql-server-agent.md)).
- **Log File Viewer lists last runs whose history was deleted:** On a server with many jobs, SQL Server Agent's history limits (1,000 rows by default) can delete a run from today within hours, so a job Job Activity Monitor shows as having just run had no runs in the viewer, or had one that disappeared at the next update. The runs grid now lists such a job's last run with its start and its outcome tagged "history deleted", and selecting it explains why, and a warning line counts them, with **Agent Properties…** to raise the limits ([SQL Server Agent](docs/sql-server-agent.md)).

#### Integration Services

- **A bigger, richer run history for SSIS packages:** A package's runs now open on a Run history chart: each run's duration as a bar coloured by outcome on a labelled scale, with the median and the middle half of the succeeded runs marked, hover cards with each run's start, duration against the median, errors, warnings and caller, and tiles for success rate, failures, median, P90, trend and streak. Choose 20, 50, 100 or all runs; click a bar, or reach it with the arrow keys and press Enter, to open that run. A run's page compares it with the package's 29 runs before it (was 15), labels this run's bar, and says how it compares with the median; its run history sits over the task timeline at the document's whole width, so long task names and long task lists have room, each folds to one line, and the failure callout names the first three tasks that did not run and counts the rest ([Integration Services](docs/integration-services.md#run-history)).

### Fixes

- **Live status no longer goes quiet with many views open:** A window now runs up to 64 live views (was 16) and a server up to 32 (was 8). A server's views read in turn, 8 at once, instead of refusing the ninth, and a hidden, paused view lends its slot to Object Explorer's chips. Nothing stops without a word: Object Explorer's footer says **Live status slowed to 6 s** or **Live status waiting**, a waiting job's chips stay faded as of their last read, and a live pill says **Waiting for a live slot** or why it slowed ([Object Explorer](docs/object-explorer.md#live-status), [Live data](docs/live.md)).

## [0.10.0] - 2026-11-29

Google BigQuery beside SQL Server, SQL Server Agent in full, queries across several servers and engines, built\-in IntelliSense with Microsoft Entra ID, search indexes that survive a restart, queries in their own windows, and redesigned Peek, Properties and comparisons\.

### New and improved

#### Queries

- **Query several servers at once:** Select several SQL Server instances or BigQuery projects in Object Explorer with Ctrl\+click \(⌘\+click on macOS\) or Space to open one query on all of them, and set each one's database in Query Targets\. Run it as a Coordinated Transaction, which commits on every server or rolls back on all of them without MSDTC, or Fire and Forget, in parallel or one server after another\. A Summary and a Combined grid bring the results together, ready to sort, filter, pivot and compare\. Help › Getting Started has a new guide, "Run queries across multiple servers"\.
- **Cross\-engine SELECTs:** New Cross\-Engine SELECT… edits Transact\-SQL and GoogleSQL side by side and combines their results\. It only ever reads: Varia checks that every statement is a SELECT as you type, again before running, and on BigQuery with a free dry run\. Leading DECLARE variable statements are allowed before the query in either pane\.
- **Plan menu and an Execute button that becomes Cancel:** The query bar's Plan ▾ menu holds Include Actual Plan, Include Live Plan and Display Estimated Plan, and its label shows which are on\. Beside Execute, a pill shows what will run \(All, Line N or Lines N–M\), and while the query runs Execute becomes Cancel with the elapsed time\. The classic toolbar keeps its separate buttons\.
- **Drag a server onto a query:** Drag a server or database from Object Explorer onto a query's tab or editor to move the query there, as Change Connection does\. Hold Ctrl \(⌥ on macOS\) over the editor to insert its name instead, or drop it on a tab strip's empty space to open a new query on it\.

#### IntelliSense and Search Objects

- **SQL Server IntelliSense built in, now with Microsoft Entra ID:** Completion, hover and live error checking now run inside Varia from the Search Objects index, answer in about a millisecond, and work with SQL logins, Windows authentication and Microsoft Entra ID; syntax errors show even in disconnected tabs\. Completion knows a script's temp tables, table variables, CTEs and aliases, suggests JOIN … ON conditions from foreign keys, finds tables in other schemas and databases as you type after FROM, and completes data types, date parts and @@ globals\. Error checking flags unknown tables, columns and aliases, ambiguous columns and duplicate aliases, follows the database's collation, and stays quiet where the index cannot be sure\. Microsoft SQL Tools Service is no longer included, so the download is about 60–100 MB smaller\.
- **Schema previews and an IntelliSense status popover:** Moving through suggestions shows each object's columns, keys, indexes and foreign keys \(for BigQuery, its rows, size, partitioning and top columns\), read from the index without querying the server\. The status bar's IntelliSense item opens a popover with the index's coverage and memory, Refresh Cache \(Ctrl\+Shift\+R\) and Settings\.
- **Cleaner suggestion lists:** Suggestions no longer include words from the document and show each item's kind and type on the right\. Enter inserts a new line while Tab or a click accepts a suggestion, so a short alias such as t typed after a table name is no longer replaced by TABLE\.
- **Search Objects indexes survive a restart:** Each database's and BigQuery dataset's index is saved to your profile, compressed and encrypted with a key held by the operating system's key store\. When you connect, an unchanged database or dataset is searchable at once and only changed objects are read again\. The saved copy is reused only when it still matches what the server shows you, permissions included\. While you are connected, DDL you run \(in any database, or on the server\) and periodic checks keep the index current, Object Explorer's Refresh checks it, and the index line says how fresh it is \("saved 2 h ago · checked just now"\)\. Save index between sessions, Saved index disk limit \(2,048 MiB by default\) and the palette's Clear Saved Search Indexes control what is kept, and a save that would pass the limit keeps that index in memory only\. On Linux without a keyring nothing is saved unless you allow it unencrypted\.
- **An index memory limit you can set:** Index memory limit \(Options › SQL Server Object Explorer › Commands, 512 MiB by default\) sets the memory all Search Objects indexes share\. A large BigQuery index now always leaves room for SQL Server's definitions, and when definitions are left out, the index line says how many and what to do\.
- **Search Indexer in Nerd metrics:** The Memory panel's Nerd metrics show what the Search Objects index holds, where its memory goes, what was left out, and how long the last build and search took\.

#### Workbench

- **Queries in their own windows:** Move Editor into New Window, or dragging a tab past the window's edge, moves a query, a multi\-server or cross\-engine query, or an XML, JSON or plan value into an operating\-system window of its own \(up to 16\)\. Each window has its own editor groups, splits and tab shelves; tabs dock between windows with the docking compass or move back to the main window, and hot exit and Reload Window bring the windows back where they were, docking them into the main window when their display is gone\.
- **Polished Options:** Search finds settings across every page, with highlighted matches and a breadcrumb to each page, and Modified lists the edits not saved yet, each with Revert\. Environment › General picks Dark, Light or Follow System and a palette with a live preview\. Apply saves without closing, Reset Page restores the current page, and on/off settings are switches\.
- **Release results from the Memory popover:** The status bar's Memory item shows the total in MB\. In its popover, Biggest results has × to release one result set and Close all to release every result that is not running, without closing any tabs\.
- **Release notes grouped by area:** Help › Release Notes can group a release's changes under areas such as Google BigQuery or SQL Server Agent, and a release can list as many changes as it needs\. Earlier releases read as before\.

#### Connect

- **Connect in its own window:** Connect opens in its own resizable window that remembers its size and the width of its saved\-connections list\. Favorites no longer repeat under Recent, connected servers show a green dot, removing an entry offers Undo, Advanced has a search box and a count of changed properties, and the Connection String tab adds Copy and Parse & Fill Form \(which never imports a password\)\.
- **Test Connection:** Test Connection in Connect's footer signs in with the form as it is and reports the result, with the databases the login can see, without saving anything or opening a connection\.
- **Save says what it does with a password:** With Remember password checked, Save checks a newly typed password with the server before remembering it, and a wrong one saves nothing\. Unchecking Remember password and saving forgets the saved password\.

#### Object inspectors and Peek

- **Redesigned Peek and Properties:** Peek cards and tabs, Table Properties and Database Properties share one layout: key figures across the top, tabs you can pick with Ctrl\+1 to Ctrl\+9 \(⌘1 to ⌘9 on macOS\), a resizable Vitals panel, and facts you click to copy\. Table Properties reads each tab only when you open it, and opening a table from Peek as a tab goes to Table Properties instead of a second Peek tab\.
- **Peek for keys and constraints:** Peek now describes primary keys, unique constraints and foreign keys, drawing a foreign key as a diagram of both tables with links to each and its ON DELETE and ON UPDATE actions\. Check, default and edge constraints show their column, expression, and whether they are enabled and trusted\. A table's Peek adds an Indexes & keys list, without needing VIEW SERVER STATE\.
- **Peek's lists are grids:** Peek's Columns, Parameters, Index columns, Events, Files, Server roles and User mapping lists are now grids you can select, sort, filter and copy from\. Columns and Parameters give each entry's type, nullability, key, identity and default, with a Definition ready to paste into a CREATE statement\.

#### Results grids

- **The column profile follows your selection:** The selected columns' cards are highlighted and scroll into view, and clicking a card selects its column\. Selected Columns Only lists just the selected columns, and holding Ctrl \(Cmd on macOS\) over the panel shows them until you let go\.
- **Better column filters:** A funnel's list now opens beside its column instead of over its values, and remembers the size you drag it to\. Its actions \(Tick the matches, Untick the matches and so on\) say how many values they touch; Ctrl\+click, Shift and Ctrl\+A select values and Space ticks them, so the filter works from the keyboard alone\. Ctrl\+Shift\+L \(⇧⌘L on macOS\) clears every filter on the grid\.
- **More lists copy like results:** Search Objects' columns, Activity Monitor's Session Details, Client Statistics, a plan comparison's differences, a live chart's View as table, Table and Database Properties' lists and SSIS property lists are now results grids: select, sort, copy with headers and Save Results As\. Long values in them no longer wrap, and numbers show without thousands separators, as in query results\. Ctrl\+C also copies rows as tab\-separated text from an execution plan's outline and Properties, Table Designer, Restore, Attach Databases, login pages and the Shortcuts table\.

#### Comparisons

- **One row per entry, with a toolbar:** A comparison now shows each row once, a changed value as its old value struck through, an arrow and the new value\. Its toolbar swaps the two results and switches Layout \(One row, or Two rows as before\), Exact text, and All rows or Changes only, in place\. Options › Query Results › SQL Server › Results to Grid › Comparisons sets the defaults\.
- **Choose how rows match:** Match pairs rows by position, by whole rows or by key columns you tick \(up to 16\), and a pair of results remembers its choice\. Chips show only added, removed or changed rows, and notices say what matching found\. Rows paired by a repeated key show ≈, and an added and a removed row that look alike show ? and name each other\.
- **Move between differences:** Go to Next Difference \(Alt\+F5\) and Go to Previous Difference \(Alt\+Shift\+F5\) step through a comparison's changes \("Change 2 of 31"\), and a strip beside the scroll bar marks where they are\.

#### SQL Server Agent

- **SQL Server Agent:** Servers that run Agent \(not Express or Azure SQL Database\) now show SQL Server Agent in Object Explorer: Jobs, Job Activity Monitor, Alerts, Operators, Proxies and Error Logs as SSMS shows them for your Agent role, updating live as jobs run and change\. Start, stop, enable, disable, rename and delete jobs, and start, stop or restart the Agent service, from the tree\. Help › Getting Started has a new guide, "Schedule work with SQL Server Agent"\.
- **Agent Overview:** Agent Overview shows a server's Agent at a glance, with health checks for failed jobs, owners that cannot log in, jobs that notify no one, short history retention, missing recommended alerts, Agent mail and unused schedules\. Each check names what it found and opens the editor that fixes it\.
- **Job Activity Monitor:** Job Activity Monitor lists a server's jobs live with their status, last outcome and next run; its tiles filter the list, and selected jobs can be started, stopped, enabled, disabled or given a new owner or schedule together\. A job you start is followed in the status bar to its outcome\. Activity Monitor names the job and step a session is running, with a link to the job\.
- **Job documents:** Each job opens in its own tab with its live state, Start, Start at step and Stop\. Edit its general settings, steps, schedules, notifications and alerts, and Save sends every change in one transaction; if someone changed the job meanwhile, nothing is saved and a field\-by\-field comparison helps you reload\. Steps are edited beside the list: T\-SQL with IntelliSense, PowerShell and CmdExec with proxies and Load from file…, and SSIS packages picked from the catalog\. Unsaved Agent documents survive a restart like unsaved queries\.
- **Job steps as a flow:** Flow draws a job's steps as a graph of where each goes on success and on failure, warns about steps that never run, loops and a last step that would fail the job, and lets you rewire steps by dragging\. It can also replay a run from History or follow a running job step by step\.
- **Job history and logs:** A job's History shows its recent durations against its usual time, each run's steps, the failed step's message, and a running job live\. Log File Viewer shows the history of several jobs and SQL Server Agent's error logs, with filters, Delete History and Recycle\.
- **Schedules:** Edit a job's schedules with SSMS's fields or presets such as Weekdays at… and Every N minutes, read back as a sentence with the next five runs\. Manage Schedules lists the server's schedules, and its Timeline draws the next 24 hours or 7 days and flags jobs that overlap\. Next run times match what SQL Server Agent computes\.
- **Create Job Like This:** Copy a job with its steps, replacing names, commands and paths across the copy with a preview, and choose whether each schedule is shared, copied or left out\. Create several… turns the copy into a table with one row per new job, filled by hand, pasted from a spreadsheet or named by a pattern\.
- **Alerts, operators, proxies and credentials:** Each opens in its own tab\. Alerts fire on an error number, a severity or a performance counter; operators set addresses and pager duty and can send a test e\-mail; Operators and Notifications edits every alert against every operator in one grid, and Add recommended alerts… creates the usual ones\. Proxies set their credential, subsystems and principals and list the steps that use them, and a credential's password is sent once on Save and kept nowhere\.
- **SQL Server Agent Properties:** Agent Properties sets auto restart and the job history limits, shows how long each job's history lasts under them, and deletes history older than a chosen age\.

#### Integration Services

- **SSIS runs in one document:** The Integration Services document now drills down in place, from the catalog's operations to a package's runs and a single run, with Back and Forward\. A run's page shows where it failed, a task timeline against each task's usual time, the events it logged, its first error, and its messages in a filterable grid\.

#### Google BigQuery

- **Google BigQuery:** Varia now connects to BigQuery beside SQL Server, signing in with the Google credentials you already have; Varia keeps no Google secret\. SQL Server\-only features are hidden on BigQuery connections\. Help › Getting Started has a new guide, "Connect to BigQuery", and the BigQuery documentation lists what BigQuery support does not do yet\.
- **Connect to BigQuery:** Connect's Server type chooses SQL Server or BigQuery\. Sign in with gcloud credentials, a service account key file or identity federation, then pick the project and default dataset from the ones you can see; Advanced sets Maximum bytes billed and a service account to impersonate\. Star any project you can read, such as bigquery\-public\-data, to browse and search it beside your own\.
- **BigQuery in Object Explorer:** A connection lists its projects and datasets, down to tables, views, routines, models, columns and STRUCT fields, all from BigQuery's free metadata calls\. Preview Rows shows a table's first 1,000 rows without a billed query, Script As writes scripts, and Properties and Peek show a table's size, partitioning, clustering, columns and labels, or a view's or routine's definition\. A chip on the connection counts your running jobs\.
- **GoogleSQL editing and IntelliSense:** BigQuery queries get GoogleSQL highlighting and signature help, and completion and hover from the Search Objects index that run nothing in BigQuery\. Completion ranks billing, starred, recent and other projects, jumps to a table in any project as you type after FROM, and knows aliases, WITH names, STRUCT fields, date\-sharded tables and pseudo\-columns such as \_TABLE\_SUFFIX; a table that is not indexed yet has its schema fetched free on demand\. F12 and Alt\+F12 open a view's or routine's SQL, and Move Commas works in GoogleSQL\.
- **BigQuery in Search Objects:** A connection is indexed as it connects, from free metadata calls: names within seconds, then columns, view text and routine bodies, across every project you can access \(up to 500 by default\), billing project first, paced at BigQuery's own API limits\. DDL you run updates the index once its job ends\. Results show their details and offer Reveal in Object Explorer, Preview Rows, Script As and New Query\. An option reads a large project's details with billed INFORMATION\_SCHEMA queries instead, after a free estimate\.
- **Cost estimates before you run:** A chip beside Execute shows what the query will process and cost, from a free dry run as you pause typing, and turns amber above the cost threshold; the same dry run marks BigQuery's errors in the editor\. Execute asks before running a query estimated above the threshold \(10 GiB by default\)\. Tools › Options › Query Execution › BigQuery › Cost and each connection's Advanced Properties set the prompts and limits\.
- **BigQuery queries and scripts:** Execute runs the query as a BigQuery job and shows its rows in Query Output under the same limits as SQL Server; Messages report the job, bytes processed and billed, cost, slot time and cache use\. A script shows each SELECT's rows as soon as that statement finishes, and \#Name="…" markers name its results\. Each query tab keeps its own BigQuery session, so temp tables, variables and transactions carry from one Execute to the next, and closing asks to Commit or Roll Back an open transaction\. Results of 20 MB or more are read through the Storage Read API, compressed and free\.
- **BigQuery results larger than memory:** A result too large for the result memory budget stays in BigQuery and is read as you scroll, free, instead of being truncated\. Sorts, filters and a column's value list run as queries over it, after the usual cost prompts\. Copy and Save Results As work on it, Save streaming every row to the file, and Load into memory or Load Sample… brings it, or part of it, into memory, where Searching, profiles, Pivot and Compare work\. An expired result offers Re\-run of its own statement\.
- **BigQuery jobs outlive the backend:** Restarting the SQL backend, reloading the window or a crash no longer cancels a running BigQuery job, and a restored tab re\-attaches to its job and shows its results\. Closing a tab whose job is running asks whether to cancel the job or leave it running\.
- **BigQuery Job History:** Job History lists a project's jobs live from BigQuery's free job history: state, statement, user, duration, bytes, cost, slot time and errors, for your jobs or all users, with filters\. Open Results, Re\-attach, Open SQL, Re\-run, Cancel Job, and copy a job's ID or Console link from its menu\.

### Changes to everyday use

#### Workbench

- **Document tabs above the query bar:** Document tabs now sit above each query's own bar, so switching between queries and other documents no longer moves them, and each split group controls its own server, database and execution\. Tabs are slimmer, and a colored connection tints its query bar and shows its display name\.
- **Object Explorer server bands:** Connected servers show as two\-line bands, with the name and environment above and the host, version, login and live status below, also while pinned at the top when scrolling\. Connection colors are a soft wash instead of a thick stripe, the header stays on one row with a ⋯ menu, and nested rows have indent guides\.
- **A calmer Results toolbar:** White space and Sort text by are compact menus that show a chip only when not at their default\. In Results as Tabs, a lone table moves its row count and Save Results As onto the result tab strip, and numeric columns are right\-aligned\.
- **A calmer look:** Resting outlines are softer, scroll bars are thin and themed, and selects, fields, buttons and splitters behave the same across query bars, Connect, Options, inspectors and execution plans \(splitters take Shift\+Arrow and reset on double\-click\)\. The status bar groups its items and shows one connection label instead of Ready and Connected, and narrow Object Explorer and Results panes wrap their tools onto a second row\.
- **Floating groups are replaced by windows:** Query editors and panels no longer float inside the main window; split them into editor groups, or move them into a window of their own\. Saved layouts and sessions with floating groups open with those groups docked, nothing lost\.
- **Animations play unless you ask Varia to follow the system:** Menus, dialogs, hover fills and spinners now animate even when the operating system asks for reduced motion\. Turn on Tools › Options › Environment › General › Reduce motion when the system asks to follow it again\.
- **The window reopens where you left it:** The main window opens at the position and size it was closed at, maximized if it was, or on the nearest display when that place is no longer on a screen\. On Linux under Wayland, only the size and maximized state come back\.

#### Object Explorer

- **Expanding shows the children:** Expanding a node scrolls to show as many of its children as fit, without scrolling the node out of view\.
- **Auto\-expand single children:** Expanding a node whose only child can expand keeps going down to the first node with more than one child, never into a System folder\. Turn it off with Tools › Options › Environment › Object Explorer › Auto\-expand single children\.
- **Reconnect without the dialog:** Reconnect on a disconnected server signs in again directly when it can use the same account, and opens Connect with the server filled in only when you need to enter credentials\.
- **Ctrl\+F in Object Explorer:** With focus in Object Explorer, Ctrl\+F \(Cmd\+F on macOS\) jumps to its search box\. In the query editor Ctrl\+F is still Find\.

#### Results and memory

- **Results take less memory:** A result is now compressed as it loads, once it passes 1 MiB, so a single result can grow at least twice as large before it is truncated, and compressed results take about a third less memory than before\. Sorted and filtered grids are compressed too, and scroll without pausing\.
- **Copy and save have their own column header settings:** Results to Grid now has Include column headers when copying the results \(off by default\) and Include column headers when saving the results \(on by default\), so Save Results As writes a header row unless you turn it off\. If you had turned the old setting on, both start on\.

#### Find

- **Faster Find in Results:** Find skips the parts of a compressed result that cannot hold the text, searches only the rows that can still match as you type, and is about three times faster in accented and non\-English text, with the same answers as before\.

#### Comparisons

- **Comparison grids show only the compared columns:** Each row's header shows its kind, its − or \+ mark and its row number in its own result, so the Change, R1 and R2 columns are gone: a comparison can no longer be sorted or filtered by them and Copy leaves them out, while Save Results As still writes them\. A comparison's tab reads old → new \("Result 1 → Result 3"\)\.
- **Comparison colours show under the selection:** Only a changed row's changed values are coloured, and the selection, highlights and search matches in every results grid now lie over colours instead of replacing them\. Theme authors: selected cells use the new resultsGrid\.selectionOverlay and resultsGrid\.inactiveSelectionOverlay keys and search matches resultsGrid\.hitOverlay; resultsGrid\.selectionBackground and resultsGrid\.selectionForeground now colour only Table Designer rows, and resultsGrid\.inactiveSelectionBackground is no longer drawn\.

#### Search Objects

- **Search Objects holds more:** Definitions of 512 characters or more are kept compressed at about a seventh of their size, so far more of a large server's definitions fit, BigQuery objects' facts take a fixed 64 bytes each, and the index now keeps column and parameter types and keys for IntelliSense\. Statistics SQL Server creates by itself \(\_WA\_Sys\_\.\.\.\) are no longer indexed\.

#### Other

- **New profile file names, and 0\.9\.0 still opens its own:** Saved connections, remembered passwords, the reopened session and AutoRecover copies now live in new files, ready for other database engines\. The first start copies 0\.9\.0's files without changing them, so going back to 0\.9\.0 opens your connections and tabs as they were when you upgraded\.
- **Monaco 0\.58:** The query and step editors run on Monaco 0\.58\.0\.
- **Lighter Activity Monitor refreshes:** Recent Expensive Queries allocates less memory each time it refreshes\.

### Fixes

#### Query editor and files

- **Safer saves and reloads:** Save asks before replacing a query or plan file that another program changed, even when its size and date stayed the same, and after Recover Unsaved Queries reopens a query\. Text typed while Varia reloads a changed file is no longer replaced without asking, and a recovered file whose contents were deleted stays unsaved\.
- **A GO: label runs:** A line starting with the label GO: now runs as part of its batch, as in SSMS and sqlcmd; GO :, with a space, is still rejected\.
- **Toggle Brackets keeps JSON functions valid:** Toggle Brackets no longer brackets ABSENT in ABSENT ON NULL or RETURNING in the JSON functions, and now brackets a key before its colon \(JSON\_OBJECT\(\[k\]:\[v\]\)\)\.
- **A query never runs in the wrong database:** With SET NOEXEC, PARSEONLY or FMTONLY left on, choosing another database could run the next script in the previous one\. Varia now checks the change took effect, and if it did not, runs nothing and names the option to blame\.
- **Esc closes Peek in the query editor:** Esc now closes a Peek card opened by holding Ctrl \(Cmd on macOS\) over a name, and cancels an Alt\+F12 peek still looking the name up\.
- **Closing a query tab always closes its connection:** Closing a tab or disconnecting its server just as an execute, commit or plan started could leave its SQL Server connection open\.
- **Unsaved edits in large values and Table Designer are kept:** Closing a tab while a large JSON, XML or text value is still loading asks to save its edits, Save in Table Designer during Generate Change Script no longer strands later saves, and AutoRecover keeps up when an unsaved tab is renamed or changes server or database\.

#### Script As, Table Designer and Object Explorer

- **Execute To with an @RC parameter:** Script As › EXECUTE To on a procedure with a parameter named @RC, or one its collation treats as equal, now names the return code @RC1 instead of declaring @RC twice\.
- **Script As SELECT on a scalar function runs:** SELECT To on a scalar function always names its schema, since SQL Server rejects a one\-part scalar function call \(error 195\)\.
- **Table Designer follows the database's collation for column names:** The designer accepts column names the database tells apart, such as I and i in a Turkish database, and Save refuses names it treats as the same, such as Id and ID in a case\-insensitive one, before creating the table\.
- **Parameter defaults on a case\-sensitive server:** Object Explorer and Peek no longer show one parameter's default on another whose name differs only by case\.
- **Dropping a server below the last one:** Dropping a dragged server past the last server now moves it to the end instead of cancelling, and the drop line always shows where it lands\.

#### Backup and restore

- **The Backup Timeline offers only points it can restore to:** When a log backup is missing, the logs after it are no longer shown as covered or offered as restore points, and under Manual Selection the timeline and OK follow the checked backup sets\. Moving the point on a long history is also quicker\.
- **Faster restore planning:** Restore Database chooses its plan at once on a long or broken log chain instead of hanging for a minute or more, and plans much faster on large backup histories\.
- **Restore to a new database with CREATE DATABASE in master:** Restore Database no longer asks for CREATE ANY DATABASE, dbcreator or sysadmin from a login that SQL Server already lets restore to a new database\.
- **Restore checks it is restoring the backups you reviewed:** Before running and again before each backup set, Restore checks the set is the one its plan was made from, and stops if a job has overwritten the file meanwhile\.
- **Restore file paths and labels:** Restore Database and Restore Files look up per\-file paths correctly for logical names such as constructor, reject two MOVE destinations that are the same Windows path written differently, and label copy\-only log backups accurately\.

#### Connect

- **Save keeps a new connection:** Saving a connection that has never connected no longer loses it; it stays in History's new Saved group until it connects\.
- **Connect asks before dropping a new connection:** Closing Connect after filling in an unsaved connection now asks whether to save it, as it already did for saved ones, and Escape and Tab keep working after clicking Save, a star or Remove\.
- **Connection history keeps case\-distinct databases:** Connecting to a database whose name differs only by case, such as sales and Sales, or with an explicit 0 query timeout, no longer overwrites a favorite\.

#### Results and comparisons

- **Find in Results keeps the active match highlighted:** Stepping back to a match while more matches are still loading no longer leaves no cell highlighted or reports a failed search, and Find in a sorted grid no longer decompresses the whole result first\.
- **float and real values that show the same stay apart:** Two float or real values that differ beyond the digits the grid shows now sort in their true order, filter apart, count apart in the funnel and column profile, and show as changed in Compare\.
- **Empty text is not zero in a comparison:** Comparing a number column with a text column no longer treats empty text or other non\-numbers as 0, and the result is the same whichever way round you compare\.
- **Comparing very wide results no longer stalls:** With thousands of columns, the Compare menu no longer freezes and a comparison no longer spends seconds pairing columns\.
- **Grid sorting, JSON export and Column Profile accuracy:** Sorting character columns now matches SQL Server for SQL\_, Windows and legacy \_BIN collations, JSON export writes numbers near the largest double so they read back, and Column Profile histograms no longer collapse extreme ranges into one bin\. CSV export from local grids is faster on wide tables\.
- **Results polish:** The row\-size gutter highlights only true outliers, the empty Query Output tab list no longer shows a dot before a run, the Memory panel's Biggest results no longer cuts off tab names, and the note when the result memory budget fills shows a budget under 1 MB as "\<1 MB"\.

#### Search Objects

- **Definitions with tabs:** Search Objects highlights the matching line in a definition that contains tabs\.
- **Whole\-word and wildcard matches:** Whole\-word wildcard and regular expression matches are found when an identifier contains the pattern's ending more than once \(Order\.\*?Id finds OrderIdArchiveId\), and patterns made only of wildcards, such as \* or \*\*, match\.
- **Long definition matches are marked in full:** A definition match longer than its preview now has every character the preview shows marked\.
- **Search Objects after a stopped index build:** Stopping a connection's first index build no longer leaves Search Objects saying the server has no index; the index line reports the partial index and keeps Build index\.

#### Integration Services and Activity Monitor

- **SSIS Operations filters apply at once:** A kind, status, window or name filter in Operations reads the catalog again straight away instead of at the next update, and Folder, Project and Package match whole names unless Names start with is on\. Activity Monitor's filters apply at once too\.
- **SSIS errors and durations:** SSIS Operations reports the earliest error when a package fails with more than 50, and adds up a loop task's repeated runs before comparing it with its usual time\.
- **Activity Monitor's Wait categories:** Resource Waits no longer shows an internal Category ID column\.

#### Workbench

- **AppImage updates keep the working version:** If an updated AppImage cannot start, or stops within 30 seconds, Restart to Update puts the previous AppImage back\.

### Things to know

- **BigQuery bills its queries:** Metadata, previews, dry runs and reading results are free, but queries and scripts are billed by Google\. Varia estimates each one before it runs and asks above your cost threshold; an estimate can be low for scripts and external tables, and Stop cancels a job only as far as BigQuery allows\.
- **Saved search indexes on older Linux:** Saving Search Objects indexes needs glibc 2\.34 or later\. On older systems, such as RHEL and AlmaLinux 8, indexes are not saved between sessions, and the Memory panel says why\.
- **Unsigned builds:** Builds remain unsigned, and macOS builds are not notarized\. Your operating system may ask you to confirm that you trust the application\.

## [0.9.1] - 2026-11-16

A clearer Tools › Options in a window of its own, servers you can arrange that reopen as you left them, IntelliSense that ranks exact matches first, quicker Peek and new editor commands, and keyboard and multi\-column filtering in the results\.

### New and improved

- **A clearer Tools › Options:** Every page lines its labels, fields and lists up in columns, and longer pages group their settings under headings, such as Results to Grid's Grid display, Copy and save, Limits and memory, and Execution plan\. Units and hints such as "0 = no limit" sit beside the field, and searching a heading's name finds its settings\.
- **Options and About in their own windows:** Tools › Options and Help › About open in themed windows of their own that you can move anywhere, even to another monitor\. Options can be resized, opens at the size you last left it, and lets you keep working in the main window while it is open\.
- **Arrange your servers:** Drag servers in Object Explorer to reorder them, or use Move Up and Move Down \(Alt\+Up and Alt\+Down\)\. The order is kept across restarts\.
- **Object Explorer opens as you left it:** Servers that reconnect at startup expand only the nodes you had open when you closed Varia, instead of every server expanding\.
- **Quicker Peek:** Holding Ctrl \(Cmd on macOS\) over Object Explorer shows a zoom cursor on rows you can peek, and pressing it with the pointer already resting on a row peeks it without moving the mouse\. Releasing it keeps the card open so you can move into it\.
- **Toggle Brackets:** Ctrl\+\[ \(Cmd\+\[ on macOS\), the editor's context menu or Edit › Advanced brackets every name in the selection or the whole query, or takes the brackets off again where they are not needed\. Strings, comments, variables and keywords are never touched\.
- **Commas to front or end:** Move Commas to Front and Move Commas to End restyle SELECT lists, GROUP BY, ORDER BY, INSERT column lists, VALUES and parameter lists in the selection or the current statement, keeping trailing comments in place\.
- **Filter for Selected Values across columns:** Select cells in several columns, side by side or with Ctrl\+click, and Filter for Selected Values \(and Exclude Selected Values or Filter Between Lowest and Highest Selected\) adds one filter per column from the cells selected in it, and a row must pass every column's filter\.
- **A keyboard\-driven column filter list:** In the list Alt\+Down opens, Down moves from the search into the values, the arrow keys, Page Up, Page Down, Home and End move through them, Space ticks or unticks one and Enter filters\. Screen readers hear it as a list of checkable options\.

### Changes to everyday use

- **Peek from the query editor:** Hold Ctrl \(Cmd on macOS\) and rest the pointer on a table or other object name to Peek it in a card beside the name, as in Object Explorer\. Alt\+F12 opens the same card at the caret, and Ctrl\+click now opens a Peek tab instead of scripting the object; F12 still scripts it as CREATE\.
- **Room for documents that are not queries:** Activity Monitor, Properties, Table Designer, the SSIS pages and values opened from the results now fill the document area instead of sharing it with an empty Results pane\. The Results pane comes back at its size when you switch to a query; panels you moved, floated or popped out stay where they are\.

### Fixes

- **Connection labels update at once:** Changing a saved connection's name, color, environment or startup reconnect in Connect now updates its Object Explorer connection, query tabs and status bar straight away, without disconnecting and connecting again\. Connect no longer asks whether to use labels you just changed, and changes only those\.
- **No more lost connection edits:** Save moves to Connect's footer beside Connect and Cancel\. Closing Connect with unsaved changes to a saved connection asks whether to save them\.
- **Sorting a compressed result keeps it compressed:** Sorting or filtering a result that was compressed while shown no longer decompresses all of it afterwards, so the memory it saved stays saved\.
- **IntelliSense ranks exact matches first and brackets columns consistently:** A name you type exactly, in any case, is now first in the completion list instead of below names that only start with it, fuzzy matches or system objects, and it is no longer missing from the visible list\. Every column suggestion shows and inserts its bracketed name, so a column of the alias \`\[bob\]\` inserts \`\[bob\]\.\[columnName\]\` just as the list shows\.

## [0.9.0] - 2026-11-15

Organize, name and keep far larger results, see what is slowing your server with the rest of Activity Monitor, and pick up where you left off with restored connections\.

### New and improved

- **Results as tabs:** Show one result at a time with a row of result tabs, each with its own Table and Pivot view, or switch back to Stacked\. Go to Result \(Ctrl\+Shift\+O\) lists every result, Pivot and comparison with a filter, and Ctrl\+Page Up/Down, Ctrl\+1 to Ctrl\+9 and Ctrl\+Alt\+Page Up/Down move between results\. Each result's close button frees just that result\.
- **Named results:** Put /\* \#Name="Open orders" \*/ or \-\- \#Name="Open orders" before a statement to name its result\. The name appears on its tab and caption, in Go to Result, Compare, Pivot titles and suggested Save Results As file names\. The query runs exactly as written; where Varia cannot tell which result a statement returns, the Messages tab explains why the name was not applied\.
- **Pivots that belong to their result:** Each result owns one Pivot, drawn beneath it\. Building again replaces it in place without losing focus or column widths\. When you change a result's filters, its Pivot shows Out of date with Update, and small, quick Pivots rebuild by themselves\.
- **Compare popover and Keep Selected Rows:** Compare opens a small popover beside the grid to choose the other result, swap old and new and compare exact text\. Keep Selected Rows filters a grid to the rows you selected, as one removable filter\.
- **Progress and Cancel for long result operations:** Slow sorts, filters, profiles, Pivots and comparisons show their phase and percentage with Cancel in the results toolbar\. Cancel or Escape keeps the grid's previous order and rows\.
- **Discard results after execution:** As in SSMS, run a query without keeping its rows, for timing very large queries\. Plans and client statistics are still collected, and the status bar and the empty grid say that results were discarded, with a way to turn it off and run again\.
- **Activity Monitor, complete:** Blocking, Active Expensive Queries, Recent Expensive Queries, Resource Waits and Data File I/O join the Sessions grid, which now uses the results grid's sorting and filters\. Right\-click a session for Details \(statement, waits, transactions, tempdb use and locks\) or Kill Process, which asks first and explains rollback\.
- **Table Properties:** Open SSMS's Table Properties from Object Explorer or Peek: General, Permissions, Change Tracking, Storage, Security Predicates and Extended Properties\. Lock escalation, change tracking and extended properties apply in one transaction, and Script shows the same statements\.
- **View Dependencies and Go To Definition:** View Dependencies shows what depends on an object, or what it depends on, as a tree read as you expand it\. In a query, F12 scripts the object under the caret as CREATE to a new tab, Alt\+F12 opens it in Peek, and Ctrl\+click follows F12\.
- **Connections that come back:** Object Explorer connections and each query's server, database and attachment are restored after a restart or reload, and previously connected servers reconnect in the background unless you disconnected them\. Background reconnect never opens a browser sign\-in or runs query text\. Disconnected servers stay in Object Explorer, and Disconnect asks whether to keep or close the server's query tabs\.
- **Getting Started, About and release notes:** Read offline guides to connecting, querying and results, with your current shortcuts and interactive fictional examples\. About Varia shows the version, platform and update status, and Release Notes shows these highlights for the installed version or the one an update offers\.
- **Editor conveniences:** Hold Ctrl and turn the mouse wheel to resize the editor font\. New Query with sp\_help, sp\_who and sp\_lock in the command palette stand in for SSMS's query shortcuts\. Query tabs show the file name on one line and environment and session badges on a second\.

### Changes to everyday use

- **Much larger results:** Results can now use a quarter of the computer's memory up to 16 GiB \(it was 2 GiB\), half of it for one query\. Set your own Result memory limit or Maximum rows kept per execution in Tools › Options › Query Results; changes apply at once\.
- **Results take less memory:** A large result you are not looking at or using is compressed in the background, typically to a third or half of its size, so more results fit\. Nothing is dropped or written to disk\. A query that fills result memory first waits briefly while others are compressed to make room\.
- **Faster result operations:** Sorting, filtering, value lists, profiles, Pivots, Distinct Count, search and Compare are many times faster on large results and use several processor cores, shared fairly between operations running at once\. Changing only the sort no longer recomputes the column profile\.
- **Transpose is a view:** Transpose now turns the same grid on its side instead of adding a result, costing no result memory and following its sort, filters and selection\. Copy and Save Results As write what the transposed grid shows\.
- **New shortcuts for results:** Tabs is the default results layout\. Ctrl\+1 to Ctrl\+9 \(Cmd on macOS\) now pick query tabs and results like a browser's tabs, instead of SSMS's query shortcuts, which are in the command palette\.
- **Lighter search and startup:** Search Objects holds up to about 2\.4 times as many objects per megabyte, and Ctrl\+Q searches the same index, finding objects whether or not Object Explorer has loaded them\. Startup no longer starts IntelliSense for the untouched welcome query, saving about 110 MB until your first edit\.
- **Updated runtime and components:** The SQL backend runs on \.NET 11, shipped with Varia, so there is nothing to install\. Electron 45\.3\.2, Microsoft\.Data\.SqlClient 7\.1\.2 and other components bring security and stability fixes\.

### Fixes

- **Safer object actions and connections:** Delete a database now refuses to run if a different database has taken its name since the dialog opened\. Dependent documents such as Table Designer and Activity Monitor no longer follow a replacement connection by server name alone, and an edited session file cannot make startup sign in with Windows or Entra authentication unasked\.
- **Results you can rely on:** Save Results As JSON writes numbers with more than 15 significant digits as strings so other tools keep their digits\. A running query that fills result memory says so at once, with Stop query\. Compare handles results without key columns, the mouse wheel scrolls very large transposed grids, and result operations are refused cleanly when the computer is low on memory\.
- **Stability across platforms:** Execution timeouts on Linux and macOS stop queries on time, a busy Activity Monitor probe no longer reconnects every other live view, Linux updates no longer delete a newer download, and File › Open opens the files it can read when one cannot be read\. Script As handles ledger objects on Azure SQL Database and targets Managed Instance's real engine version\.

### Things to know

- **Results stay in memory:** Results are never written to disk\. Transposed views and Keep Selected Rows use at most 4,095 rows and say when rows are left out, and a result that fills its memory limit is truncated with an explanation\.
- **Some features depend on permissions:** Kill Process requires ALTER ANY CONNECTION and is never offered for Varia's own connections\. Recent Expensive Queries reads the plan cache only while its pane is shown\. Entra IntelliSense is not available yet\.
- **Unsigned builds:** Builds remain unsigned, and macOS builds are not notarized\. Your operating system may ask you to confirm that you trust the application\.

## [0.8.0] - 2026-11-10

Write SQL with connection\-aware suggestions, reshape results without running the query again, and see more of what your server is doing\.

### New and improved

- **SQL IntelliSense:** Get suggestions for tables, columns and other database objects, inspect identifiers with hover, and see SQL issues in the editor\. Refresh Local Cache updates the schema information when objects change\.
- **Filter results in place:** Use a column's funnel to choose values, search its value checklist, or filter by ranges, NULLs and duplicates\. Filters combine with sorting\. Search, copy, export, profiles and highlights follow the displayed rows; SQL is not executed again\.
- **Pivot and transpose:** Group displayed results and calculate counts, sums, averages, minimums or maximums in a new pivot result\. Transpose turns displayed or selected rows into columns\. Both outputs can be sorted, filtered, copied and exported\.
- **Activity Monitor Processes:** Inspect a live sessions grid with text and column filters, view chips, and switches for system sessions and Varia's own sessions\. Expand more than one overview chart at a time\.
- **Recover a closed query:** Reopen closed queries as unsaved, disconnected copies\. Create a query directly in an editor group, and see whether Execute will run your selection or the entire query\. The status bar also offers Go to Line and insert/overtype switching\.
- **More ways to work with results and errors:** Copy a column's name, fit columns with the keyboard, close results from their toolbar, and jump from a SQL error to its source line when the source has not changed\.

### Changes to everyday use

- **Quicker updates on Windows:** An installed copy in a folder you can write now prepares a downloaded release while you work\. Restart to Update swaps it into place\. Installations for all users continue to use the installer\. Restart verifies the downloaded file again before installing\.
- **Manual updates on macOS:** macOS builds tell you when a release is available and open its downloads page\. They no longer download an update that this unsigned copy cannot install itself\.

### Fixes

- **Tabs, Peek and everyday navigation:** Tab focus, renaming and overflow are more reliable\. Peek shows long definitions in a read\-only editor with Find and SQL hover, and remains usable in narrow panels\. Saved\-connection selection and Object Explorer recovery actions are improved\.
- **Results remain consistent as you reshape them:** Corrected highlight and comparison edge cases, filtered row counts and reuse of filter/sort results\. Numeric pivot sums retain precision up to 38 digits\.

### Things to know

- **IntelliSense uses its own connection:** Connected IntelliSense currently supports SQL Login and Windows authentication\. Entra IntelliSense is not available yet; query execution keeps its existing authentication support\. Query\-session temporary tables and uncommitted changes are not visible to the analysis connection\.
- **Results stay in memory:** Transpose uses at most the first 4,095 displayed or selected rows and reports truncation\. A pivot that exceeds its group or figure limits is refused with an explanation\.
- **More Activity Monitor panes are still to come:** This release adds the Processes grid\. Blocking, Resource Waits, Data File I/O and expensive\-query panes are not shown yet\.
- **Unsigned builds:** Builds remain unsigned, and macOS builds are not notarized\. Your operating system may ask you to confirm that you trust the application\.

## [0.7.0] - 2026-11-08

Explore execution plans, compare results, and arrange your SQL workspace around the way you work\.

### New and improved

- **Graphical execution plans:** Inspect Actual, Live and Estimated plans, open and save \.sqlplan files, and navigate with pan, zoom, fit, an operator outline and a properties inspector\. Available diagnostics include runtime counters, predicates, parameters, memory grants, spills and missing\-index details\.
- **Plan history and comparison:** Retain and pin plan snapshots, reopen them after executing again or closing a query tab, and compare retained or saved plans side by side\. Plan history lasts until the workbench window closes or reloads\.
- **Analyze the results you already have:** Sort by multiple columns without executing SQL again\. Search cells and columns, inspect column profiles and histograms, show row sizes and whitespace, and compare against a previous result\. Copy and export follow the displayed order\.
- **Arrange your workspace:** Split, stack and float query editor groups\. Pin queries on separate shelves and adjust shelf heights\. Move Object Explorer, Results, Messages or Execution Plan panels into their own operating\-system windows and return them to the main window\.
- **Inspect objects and find them faster:** Peek at supported objects' definitions, properties, columns, parameters, dependencies and top rows in a card or document tab\. Search Objects adds fuzzy matching, searches across connected servers and a details pane\.
- **Shortcuts, statistics and memory visibility:** Customize scoped keyboard shortcuts and supported mouse modifiers, with conflict handling, import/export and resets\. Client Statistics compares per\-execution counters, while the status bar shows search\-index and retained\-result memory use\.

### Fixes

- **Safer recovery and more reliable focus:** Preserve restored query text through renderer crashes and Windows session ends, protect newer external file edits when saving restored tabs, and improve docking, detached\-panel focus, tab overflow and workspace restoration\.

### Things to know

- **Plan capture depends on server permissions:** Automatic Actual plan capture requires Extended Events permissions\. Live plans require a supported server and profiling permissions\. Estimating a plan in the query session is an explicit action; the ordinary estimate uses a separate connection\.
- **Bounded, in\-memory analysis:** Results, searches, profiles, comparisons and plan history stay within memory limits\. Varia reports truncation, partial data and estimates\. Builds remain unsigned, and macOS builds are not notarized\.

## Earlier releases

Release notes for [0.6.0 and earlier](https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.6.0) are available on GitHub.

[Unreleased]: https://github.com/CDoughty08/varia-sql-manager/compare/v0.10.0...HEAD
[0.10.0]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.10.0
[0.9.1]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.9.1
[0.9.0]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.9.0
[0.8.0]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.8.0
[0.7.0]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.7.0
