# Hot exit and query tabs

VS Code-style hot exit: closing Varia SQL Manager keeps the open query tabs instead of asking to save them, and the next
start reopens them. Tabs can be renamed without saving a file.

## Setting

Tools › Options › Environment › Documents › **Restore open queries on startup** (`environment.documents.hotExit`), on by
default. While off, pinned tabs still reopen, and a close asks about unsaved changes in unpinned tabs.

## Pinned shelf

- The pin button moves a query or other text tab to its editor group's shelf above the unpinned tabs; click again to
  unpin. Drag, or Move Left and Move Right, reorder within either shelf.
- Ctrl+scroll down over a shelf adds rows, up removes them; **Increase Tab Stack Height** and **Decrease Tab Stack
  Height** (tab menu, palette) do the same. A one-row shelf scrolls horizontally; taller shelves list hidden tabs under
  **… N more**. Each shelf and group keeps its requested height with the saved layout.
- A query tab's second line shows its environment and SID badge: `SID n` once execution has a session, no
  badge before that, and for a restored query, which starts disconnected, its connection's name with an unplugged icon
  ([disconnected queries](editor-groups.md)).
- View › Reload Window keeps the same tabs a close would (all eligible text tabs with restore on, only pinned ones with
  it off), using the text as the page unloads, edits made during a pending reload included. Queries reopen disconnected
  before eligible targets reconnect. Varia asks about [unsaved changes in Options](popout-windows.md) before reloading.
- While SSIS Studio reopens saved solutions and tabs, you can work in SQL Workbench. Closing Varia or choosing
  **Reload Window** waits for SSIS Studio to finish before saving the tabs, pins and editor groups again.
  Script tabs opened from a task or component keep the package's relative path and the target identifier.
  On restore, Varia looks up the task or component in the reopened package. If it still uses the saved source,
  the tab gets its current name and package actions. Otherwise the source can reopen independently.
- Queries reopen with output hidden. Showing it again uses your last [output position and sizes](editor-groups.md#in-the-editor).
  The session keeps no output preferences, results or Plan History document. Restoring a query never reopens a
  closed Query Editor panel or takes the foreground from Object Explorer. The query shown after a start has the keyboard,
  unless you pressed a key or clicked before it was ready, or its panel is closed.
- If the renderer crashes while reopening tabs (at startup or after Reload Window), Reload in the crash dialog retries
  the same checkpoint, unsaved text included.

## What a close keeps

- Every text tab (queries, and XML, JSON and plan values opened from results) in strip order, with which are pinned
  (first in their group) and which is active.
- Each query returns to its caret line and column and first visible line when you first view it, including both
  panes of a split Cross-Engine query. Selections are cleared. If the file is shorter, the position stays within
  the new text. Near the session size limit, keeping tabs takes priority over keeping positions.
- The editor groups of the kept tabs (docs/editor-groups.md, *Persistence*): splits, sizes, each group's
  shown tab, requested pinned and unpinned stack heights, and open OS query popout windows (`windows` in
  `EditorGroupsLayout`, each with its full Dockview split tree, `tabRows`, active group, and zoom-independent screen DIP
  bounds; legacy floating groups in a pre-upgrade session fold into the grid on load). All-popped-out layouts (0 groups
  in the main window) restore cleanly, and a saved OS query window whose display is disconnected docks its tabs directly
  into the main window. A single docked group is kept when its stack heights differ from the default one row.
- Untitled or unsaved tabs keep their text and unsaved state. A file-backed query recovered after deleting all its text still needs saving. A clean tab keeps the file path and rereads the text
  (a missing file is named in a notice). An unsaved tab whose file is gone reopens with its text, without the file.
- A kept buffer with a file carries the disk fingerprint it was based on; with external-change detection on, saving asks
  before replacing newer disk contents. Recover Unsaved Documents uses the same check for AutoRecover copies. Older copies
  without a fingerprint ask before replacing an existing file.
- The tab's name, rename and line ending. Each query keeps its exact connection target, its database and whether it wants
  to attach after that target reconnects; a query deliberately disconnected keeps its context without attaching.
  A BigQuery query keeps its engine too, so it reopens as GoogleSQL before it reconnects (docs/googlesql.md), and its job
  key, so it re-attaches to the jobs it ran (docs/bigquery.md, Re-attaching to jobs); AutoRecover's copies keep the key too.
  Quitting leaves a kept tab's BigQuery jobs running without asking.
- Connection targets keep their order, name, color, environment, Explorer membership, sanitized settings, expected
  account and reconnect intent. A remembered credential is an opaque reference with a revision, so changing a saved
  profile or password cannot silently redirect an older query.

Never kept: results, live connections, SQL session IDs, transactions, access tokens, unremembered passwords or connection
strings.

- Database Properties, monitors and other custom tabs are not kept; one with unsaved changes still asks. SQL Server
  Agent documents and Table Designer drafts with unsaved changes are the exceptions (below).
- Unpinned tabs past the caps (64 tabs, 64 MB as written) are skipped, and unsaved ones among them ask. If a pin cannot be
  kept, the window stays open and names the tab.
- Open transactions and running queries still ask (the connections close either way).
- If main cannot write the session, the window stays open and the banner says so; nothing is lost.

## SQL Server Agent documents

A SQL Server Agent (docs/sql-server-agent.md) job, schedule list (Schedules), alert,
operator, Operators and Notifications grid, proxy or credential document with unsaved changes is kept like an unsaved
query, following the setting and the pinned shelf as a query does; a clean one is not kept.

- **What is kept** (`src/shared/agent/kept.ts`): the document's connection target, the object it edits (kind and name),
  the read its changes began from and the changes themselves, as bounded JSON in the record's text (at most 4,194,304
  characters; a larger document is not kept and asks). A credential's or proxy's password is never kept: a document with a
  password typed is not kept, so the close asks about it as before (AutoRecover keeps
  only its last copy from before the password was typed).
- **Reopening.** The tab reopens with its changes and its unsaved mark, disconnected, with a **Kept from last session** chip in its header whose
  popover says that its server must connect and offers **Reconnect…**, or **Connect** when Object Explorer does not have it, with the server filled in. (A copy of an older version may hold only the name the connection was given; the server is then filled in if one saved connection has that name.) When that target connects (at start, by Connect, or by reconnecting), the document reads
  the object again and puts the changes on top, saying so. A connection to that server with another login or other connection settings is never taken by itself: the chip's popover lists the open connections to the server with their logins (and what else tells them apart) and offers **Use this connection**, beside **Reconnect…** or **Connect**. For an older copy that holds only a name, it lists the connections called that and asks to check the server. Where the object was also changed on the server, the
  document's own values win and the notice asks to check them before saving; a job changed since opens the job document's
  field-by-field comparison, with Reload and keep my changes.
  If that read fails, a notification says why, the chip stays, and the changes stay on last session's read: a proxy's, credential's, alert's or operator's Save waits
  until a later connection reads the object again, and a job's or schedule's save is still refused if the object changed. Refresh in Schedules reads them at once and keeps the drafts. A schedule draft whose schedule was deleted on the server is dropped by the first read that lands (the reconnect's, a Refresh or the one after a save), and a warning of its own says so.
  A Create Job Like This copy comes back as a New Job with its changes; its link to the source job (Changes from
  source, Compare with source) is not kept. A Create several jobs table is not kept, so closing it asks; a row's full
  editor is clean while its row takes its edits, and comes back as a New Job only once it is a copy of its own.
- **AutoRecover** keeps the same state for an unsaved Agent document at its interval (once per change), with its target
  and non-secret target registration metadata (server, authentication, TLS settings, and verified account — never passwords or tokens; a document with no saved connection target is not copied), so Recover reopens it and it attaches when the same server connects with the same account and settings, also after another restart, even if that server was added since the last clean quit. A kept state that cannot be read (a different shape, a damaged file) reopens
  nothing for that document and names it.

## Table Designer drafts

A Table Designer (docs/table-designer.md) tab with unsaved changes is kept like an unsaved query, following the setting
and the pinned shelf as a query does; a clean or already-created designer is not kept.

- **What is kept** (`src/shared/designer/kept.ts`): the designer's connection target, server, database, schema, table
  name, columns (names, data types, nullability, identity seed/increment), primary key column indices, pane preferences,
  and cached database metadata (schemas, default schema/filegroup, version band), as bounded JSON in the record's text
  (at most 1,048,576 characters; a larger draft is not kept and asks). No credentials or SQL session state are kept.
- **Reopening.** The tab reopens with its columns, properties and unsaved mark, disconnected, saying the draft was kept
  and that its server must connect before saving. Edits stay available locally while disconnected. When that target
  connects (at start, by Connect, or by reconnecting), the designer attaches and refreshes the database's schemas and
  version band in place while preserving every unsaved edit. When the target is not matched automatically (for example,
  a different login or an older recovery copy), the **Restored** chip's popover offers **Use this connection** for live
  connections to that server (naming their logins), beside **Reconnect…** or **Connect** as for an Agent document.
- **AutoRecover** keeps the same state for an unsaved Table Designer draft at its interval (once per change), with its
  target and non-secret target registration metadata, and Recover reopens it the same way. An unreadable or corrupted kept state reopens nothing for that tab and
  names it.

## Storage

Kept text and nonsecret connection metadata (server, database and account identifiers included) are local JSON protected
by OS file access controls, not encrypted. Remembered passwords use the OS-protected credential store; session files hold
only opaque revision references. Unremembered passwords and Entra tokens are never kept. Turning restore off does not
remove the connection workspace; disconnect/remove actions and reconnect preferences govern it.

`<userData>/WorkbenchProfile-v2/WorkbenchSession/session.json` (`src/main/session-store.ts`; 0.9.0's `Session/` is copied there once and
left as it was, docs/architecture.md): 0700 folder and 0600 file on POSIX, atomic writes, strict
zod schemas on request and file, invalid files quarantined.

- **Housekeeping.** Each start deletes quarantined files older than Keep AutoRecover information for, and every
  interrupted write's temporary file; with settings unreadable it deletes nothing.
- **Take and keep.** The next start takes the file and renames it `previous.json`, kept until that run closes. A new
  session replaces both; a close with nothing to reopen deletes both.
- **Crashes.** A run that crashes after restoring leaves `previous.json`, which the next process's first page reopens,
  while AutoRecover offers later changes in its Recover dialog. Queries, Table Designer drafts and SQL Server Agent
  drafts keep their own AutoRecover IDs across starts. Identical copies stay out of the dialog. **Recover Selected**
  puts later edits in the matching tab. If you've edited a restored design or Agent draft since restarting, save or
  close it before recovering the earlier copy. Queries keep their file link and let you undo the replacement in one step.
  A query keeps its existing connection only when the target ID, provider, server and database all match. Otherwise
  it shows the recovered server and database while disconnected. F5 offers those details in Connect for your review.
  Cross-Engine queries use File view so Undo covers both panes. New edits after postponing get a separate
  backup. A copy without a matching tab opens separately. A renderer crash after the restore is the same: Reload
  reopens `previous.json` (the only copy of the restored text until a close keeps the tabs or AutoRecover's interval
  comes round).
- **Saved and closed tabs.** Saving or reloading a restored file replaces the previous session's unsaved text
  with a link to the file. A file saved for a different target reopens disconnected after a crash. Saving a
  restored Table Designer or Agent draft removes the old draft from that session. Closing a restored tab
  removes it too, including when you choose **Don't Save**.
  If the file changed on disk while the session still has unsaved text, Varia keeps the edits and warns you on
  restore. Compare them before saving, or reload the file to use the version on disk.
- **Reloads.** Within one process a reload otherwise reopens only a session written since (macOS: closing the window and
  opening a new one). A close that kept the session and was then cancelled (an edit while writing, a failed close) moves
  its file to `previous.json`, so a reload does not reopen tabs closed since while the next start still has it.
- **Format.** Version 5 keeps multi-solution SSIS Studio workspaces (`ssisWorkspaces`, up to 12) and open/pinned/split SSIS document tabs (`ssisDocuments`, up to 64; `ssisGroups` using `EditorGroupsLayout`) alongside the SQL query tabs, connection workspace, and `activeWorkspace`. Renderer writes pass only opaque UUID handles and active script session IDs (never raw paths, `.dtsx` XML, or secrets), and Main validates every restored relative path with strict containment (`resolveContainedPath`). With **Restore open queries on startup** off, Main fail-closes to persist only solutions referenced by pinned SSIS tabs (matching SQL pinned-only behavior and `View › Reload Window`). Missing solutions or locked encrypted `.dtproj` projects are skipped cleanly on restore while remapping `ssisGroups` and `ssisActiveIndex`, surfacing a single non-blocking notice. Versions 1–4 migrate losslessly to version 5 (mapping version 4's singular `ssisWorkspace` into `ssisWorkspaces` while preserving existing `ConnectionWorkspaceSealer` HMAC seals). Unknown fields, secrets, duplicate target IDs, invalid relative paths, and out-of-range indices are rejected and the file quarantined; smoke profiles (`pathsRefused`) strip all SQL file paths and all five SSIS session fields on read.
- **Failures.** A failed or oversized write leaves the previous checkpoint. Temporary read or quarantine failures keep the
  original bytes and refuse a replacement or clear until it can be read or quarantined. If a start took the session but
  never finished reopening it, that run's first close sets `session.json` and `previous.json` aside as quarantined copies
  dated then, kept for the full Keep AutoRecover information for. Reload checkpoints keep each surviving tab's matching
  AutoRecover copy when an unavailable file is omitted.

AutoRecover is unchanged: a hot-exit close counts as handling every query, so its copies are deleted and the next start
shows no Recover dialog.

## Windows shutdown, restart and log off

Windows ends its session without a quit (Electron emits no `before-quit`), so main handles the window's
`query-session-end`: it asks the page for AutoRecover copies of every unsaved query at once (`file.autoRecoverNow`,
whatever the interval; nothing while AutoRecover is off), holds the end, and closes as a quit does. Hot exit keeps the
tabs, or with it off the unsaved-query prompts ask, and the app quits, letting Windows continue. While a prompt is open
Windows shows Varia SQL Manager blocking the end; Cancel leaves the app open, Shut down anyway ends it with AutoRecover's
copies kept. A critical end is not held. `session-end` asks once more for AutoRecover copies.

## Connections

Reopened queries show their connection's name with an unplugged icon (the tab's tooltip says Disconnected), environment still visible. The connection workspace
restores before the queries, with each server's place in Object Explorer and the nodes it had expanded
([server order and expansion](connections-explorer.md#server-order-and-expansion)). Automatic reconnect uses the global setting and each target's override, respects explicit
Disconnect, never runs a query or opens browser sign-in. Missing credentials or a required sign-in leave the target for an
explicit reconnect.

**Sealed targets.** Windows Authentication and Microsoft Entra targets sign in without a password, so startup would send
the account's credentials before an account check could refuse them. Main seals each such target (destination, account,
Explorer membership, resume intent, labels) in `session.json` with an HMAC whose random key is protected by OS secret
storage (`src/main/connection-workspace-seal.ts`).

- A target the seal does not prove (edited or added entry, removed seal, or a seal unreadable within ten seconds this run)
  loses its remembered account and waits for an explicit Reconnect showing account and server. Tabs, labels and resume
  intent stay, so a refused Keychain prompt costs only that automatic reconnect.
- Linux: only a key the keyring holds counts; a blob under Chromium's hard-coded fallback key is refused. With no keyring
  (`basic_text`) there is no seal and the file is trusted; a locked, not-yet-running, unknown or fallback-answering keyring
  fails closed.
- The seal stops a process that can write the file but not use the OS key. It does not stop a same-user process that can
  use the key (DPAPI on Windows), or restoring an older validly sealed file; either way credentials only go to a server
  and account main verified before.
- Password targets need no seal: their saved password is bound to the server and TLS settings.

Only queries that wanted to attach to the exact reconnected target attach, each to its own database; an unavailable
database needs an explicit choice and never falls back. A new SQL session has none of the old temporary tables, SET state
or transactions, so the session-restarted notice shows. Queries from older server-only sessions keep the server hint but
need an explicit connection choice.

## Rename Tab

- To rename a query, double-click its tab or choose **Rename Tab…** (`document.rename`) from its menu or the palette.
  F2 works when the tab has keyboard focus. A single click puts the caret in the editor.
  Enter or leaving the box keeps the name. Escape keeps the old one. After either key, focus returns to the tab if
  you used F2 or a double-click, or to the previous control if you used the palette.
- Names are trimmed, each run of control characters becomes a space, at most 128 characters (`tabNameChars`). An empty name, or the tab's
  default name, removes the rename.
- The custom name also appears in close and session prompts and in Save As. Point to a renamed tab to see its full name
  above the file path or an untitled query's original name. Saving keeps the rename and makes the file name the fallback.
- Save As suggests `<custom name>.<extension>`, in Documents for an untitled tab and beside the file for a saved one.

## Tests

`tests/session-store.test.ts` (store, schemas, limits, Save As suggestion), `tests/hot-exit.test.ts` (rename, keeping,
close flow, restore, remembered database), `tests/close-intent.test.ts` (which session ends are held),
`tests/recovery-service.test.ts` (`file.autoRecoverNow`), `tests/agent-hot-exit.test.ts` (Agent documents: records,
reopening, the reread and its conflicts, the gate, secrets never kept, AutoRecover), `tests/table-designer-service.test.ts`
(Table Designer drafts: hot exit, AutoRecover, reconnect metadata refresh, corrupt-state handling), `scripts/agent-hot-exit-smoke.mjs` (a
job with an unsaved edit kept by a quit, reopened and read again, and one recovered after a crash), and `scripts/hot-exit-smoke.mjs` (rename three ways, quit,
relaunch, crashes during and after a restore, a Windows session end). Other smoke suites run with `VARIA_TEST_HOT_EXIT=0`
(the fixture's default) so their save prompts stay.
