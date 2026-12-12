# Editor groups

The query editor panel holds the open documents in editor groups, as VS Code does: each group has its own tab strip and
Monaco editor, and groups split side by side or stack inside the editor area.

## In the editor

- **Per-query bar.** Each SQL document mounts its own `QueryBar` directly below its editor group's tab strip,
  scoped to that tab's connection, database/dataset, selection and execution state.
  Split editor groups show independent query bars side by side; clicking any control in an inactive group's bar
  activates that group first and preserves focus return to its editor, while switching to non-query documents (Activity
  Monitor, Table Designer, Properties, XML/JSON values) leaves the tab strip anchored at the top with no vertical jump.
  Connected bars paint a `1 px` top hairline, soft leading wash and tinted connection-pill border from the connection's
  color (neutral when unset), and show the connection's friendly alias in the collapsed server box with full host
  details in the dropdown options and tooltip.
- **Execute, Cancel and Plan menu.** While idle, the primary button reads **Execute** (paired with a muted **All** scope
  pill) or, with text selected, **Run Selection** paired with a warning-tinted line-range pill (`Line N` / `Lines N–M`; a
  click inside the selection clears it and places the caret). While that tab's query is running, the primary button
  morphs in place into an error-tinted **Cancel** button with a live elapsed timer (`1.4s`), keeping keyboard focus across
  the transition. One unified **Plan ▾** menu consolidates **Include Actual Plan**, **Include Live Plan**, and
  **Display Estimated Plan** with distinct icons and active trigger labels (`Plan`, `Actual Plan`, `Live Plan`, or
  `Actual + Live`) (`QueryBar.tsx`).
- **Zoom.** Ctrl+wheel over the editor (Cmd+wheel also works on macOS) enlarges or shrinks the text in every editor tab
  for this session. The **View** menu's zoom commands resize the whole workbench.
- **Documents without query output.** Activity Monitor, Properties, Table Designer, New Database, the SSIS pages and
  values opened from the results have no query output, so while one is active the Results, Messages and Execution plan
  panels docked below the editor hide and it fills the area. They come back at their size when a query is active.
  While a query shows in another editor group the panels stay. Output panels you moved elsewhere or put in their
  own window stay where they are, as do panels with another panel docked below or beside them. **Window › Results** or
  **Toggle Results Pane** (Ctrl+R) shows the docked panels over such documents until a query is active again.
- **Status bar.** Click **Ln/Col** to go to a line, or **INS/OVR** to switch between insert and overtype mode.
- **SSMS query shortcuts.** SSMS's Alt+F1 `sp_help`, Ctrl+1 `sp_who` and Ctrl+2 `sp_lock` are the palette commands
  **New Query with sp_help**, **New Query with sp_who** and **New Query with sp_lock**. Each opens a new query on the
  connection and database New Query would use, holding the `EXEC` call, ready to run with F5. `sp_lock` is deprecated
  and does not exist in Azure SQL Database; query `sys.dm_tran_locks` there. The commands have no keys: Ctrl+1 to Ctrl+9
  (Cmd on macOS) pick query tabs and results, and Alt+F1 opens the desktop menu on some Linux desktops.

## Model

- **Editor area.** `src/renderer/src/editor-groups/WorkbenchEditorArea.tsx` is a shared Dockview nested inside both SQL
  Workbench's "Query editor" panel (`EditorArea.tsx`, tablist "Query documents") and SSIS Studio's center editor panel
  (`SsisDocumentPanels.tsx`, tablist "SSIS documents"). Each open document is one of its panels (panel id = document
  id); Dockview's tab element is the document's tab (role `tab`, name, selection, roving focus). Each group's pinned
  and unpinned shelves stay visible while at least one tab is open (closing the last tab reveals the workspace
  watermark cleanly), and each group is a region named "Editor group: " plus its shown document's name. Cross-workspace
  tab drags are isolated so SQL and SSIS tabs never drop into the opposite workspace.
- **Tab keys.** Left, Right, Home and End on a focused tab choose the tab they reach (focus restored by a closing menu, or
  a right-click, chooses nothing); Delete or Backspace is File › Close. These are catalogue keys KeybindingService takes
  before Dockview. Keys on a focused tab (Delete, Ctrl+W, F2, Split Editor, the moves) act on that tab, shown or not:
  KeybindingService passes it as `tabId` (`keyArgs`) to the query tab menu's commands only (`actsOnTab`,
  `EditorGroupService.focusedDocument`). Other keys, such as F5, follow the shown document; menus and the palette act on
  the shown document even when a closing menu put focus on another tab.
- **One view per document.** A document is in exactly one group; Split Editor moves it into a new group, so its group
  must keep another tab. Two views of one model are not supported.
- **Order.** `DocumentService` lists open documents and the active one, ordered by the grid's groups, each in tab order.
  Ctrl+Tab, hot exit and AutoRecover keep that order.
- **Service.** `EditorGroupService` (`src/renderer/src/services/editor-groups.ts`) publishes the groups
  (`EditorGroupSnapshot`) and carries commands' moves to the editor area, the source of truth. Without an editor area
  (unit tests) the documents form one group.
- **Editors.** Each group creates its editor (`editor/create-editor.ts`) the first time it shows a text document; the
  editor moves into the panel shown and goes with the group. `DocumentService.showIn` swaps models and keeps each
  document's view state. Custom documents (Table Designer, properties, monitors, Object Search) render their own views.
- **Active document** is the active group's shown document; Results, Messages, the status bar's Ln
  and Col and every editing command follow it, while each visible SQL document keeps its own scoped `QueryBar`.
- **Focus** follows a new or moved document: focus requested before the group's editor shows it waits, unless focus goes
  elsewhere first (`dropPendingFocus`). A group editor moving into another panel takes the keyboard only when it had it,
  or when focus fell to the page from the editor area (menus, palette and dialogs aside). Focus in Object Explorer or a
  toast stays.
- **Limit.** At most 16 groups per window, 16 OS query popout windows, and 64 total groups across all windows (`editorGroupLimits`); a drop or split past the cap puts its documents back in the active group, with a warning.

## Moving documents

Drag a tab along a strip to reorder, onto another strip to move, onto the docking compass (the workspace's SSMS-style
guides over the group under the pointer) to tab into that group or split it, or past the window's edge to tear a text tab
into a new OS query window. Dragging a text tab over another Varia window lights up that window's live docking compass
(docs/popout-windows.md). In-window Dockview floating is disabled: Shift+click acts as a plain click, and a Shift-drag is
an ordinary drag. While a workspace panel is dragged, the editor area ignores the pointer so the workspace's guides answer.

Commands (`src/shared/commands/catalog.ts`; Ctrl+1–9 pick query tabs as a browser's do, Go to Query 1 to 8 and Go to
Last Query, or results while focus is in the results pane):

| Command | Keys (Windows/Linux) | Keys (macOS) | Where |
| --- | --- | --- | --- |
| Split Editor Right | Ctrl+\ | Cmd+\ | Window menu, tab menu |
| Split Editor Down | Ctrl+K Ctrl+\ | Cmd+K Cmd+\ | Window menu, tab menu |
| Move Editor into Next Group | Ctrl+Alt+Right | Ctrl+Cmd+Right | tab menu |
| Move Editor into Previous Group | Ctrl+Alt+Left | Ctrl+Cmd+Left | tab menu |
| Move Editor into New Window | | | tab menu (**Move into New Window**), palette |
| Move Editor Back into Main Window | | | tab menu (**Move Back into Main Window**), palette |
| Focus Next Editor Group | Ctrl+K Ctrl+Right | Cmd+K Cmd+Right | palette |
| Focus Previous Editor Group | Ctrl+K Ctrl+Left | Cmd+K Cmd+Left | palette |
| Join All Editor Groups | | | Window menu, palette (scoped to active window) |

- Move Left and Move Right (Ctrl+Shift+PageUp/PageDown) move a tab within its strip. Move Editor into Next Group past the
  last group opens a new group on the right. Split Editor needs another tab in the group; the palette's greyed row says
  so.
- **Shelves.** Pinned text tabs sit on a dedicated shelf above the unpinned ones, distinguished by layout and accent pin
  buttons, not labels. Document tabs use the refined 2-line height (`40 px` Compact / `44 px` Comfortable) with a
  `196 px` default cell width target, omit the session chip when a query has no live SPID or remembered disconnected
  server, and keep Pin and Close in fixed `20 px` slots so buttons never shift horizontally on hover. Ctrl+scroll down
- **Dialect icons & active tab emphasis.** Query document tabs display distinct `16×16` engine glyphs (`query-tsql`,
  `query-bigquery`, and `query-cross-engine` for cross-engine compare tabs) with optional dialect tinting, and emphasize
  the active tab in both single and split groups via customizable styles (`abCombined` default, `bottomBar`, `accentWash`,
  `floatingPill`, `leftBar`, `contrastSplit`, or `baseline`) configured in **Tools › Options › Text Editor › Editor Tab
  and Status Bar**.
  over a shelf adds rows, up removes them; **Increase/Decrease Tab Stack Height** in a tab's menu change its shelf, in
  the palette the active document's. A brief hint reports the row count, when all tabs fit, or the one-row minimum. A
  one-row shelf scrolls horizontally; a taller one uses its last slot for **… N more**, listing tabs outside the shown
  rows (its entries have no tab context menu). Row counts and scroll positions are independent per shelf and group.
  Stacks can grow until every tab fits, with no window-height cap; a header taller than its group scrolls vertically
  (Ctrl+scroll still changes the height), and keyboard selection and rename reveal the tab.
- **Pins** stay first in their group's order (`EditorAreaController.keepPinsFirst`, after every layout change and
  reconcile); Move Left and Right never cross that boundary. A pinned tab dragged to another group joins its pinned shelf.
  Pins survive hot exit and Reload Window with the groups (docs/hot-exit.md).
- **Closing** a group's shown document shows the next one in that group (the one before at the strip's end):
  `DocumentService` asks `EditorGroupService.successor`, so the active document changes once. An emptied group goes and
  the next document in order shows. A tab closed while focused hands focus to the tab shown next.
- **New query.** Each group's **+**, or a double-click on empty strip space, opens a new query there with the shown
  document's server and database and focuses it (double-clicking a tab renames it). Ctrl+N (Cmd+N on macOS) also works.
- **Reopen Closed Query** (File or a tab's menu; Ctrl+Shift+T, Cmd+Shift+T on macOS) reopens the last successfully closed
  SQL query as an **unsaved, disconnected copy** with its name, text, first caret, line ending and database, but no saved
  file, SQL session, transaction or results (Save asks for a file). Reconnecting to its remembered server keeps the
  database. The in-memory history holds at most 20 queries and 4,000,000 text characters in total, oldest discarded first,
  omitting a query larger than the budget. Value and custom tabs are excluded; the history ends when the workbench window
  closes.

## Popouts

- **OS editor popout windows.** SQL text documents (SQL queries, Multi-Server and Cross-Engine SELECT tabs, and XML/JSON/plan
  values) and SSIS Studio document tabs (`.dtsx` packages, C# scripts, `Project.params`, `Env Matrix`, `Connections`,
  `Overview`, and `Semantic Diff`) can open in independent OS windows via **Move Editor into New Window** (tab menu **Move into New Window**) or
  tear-off drag past a window edge (docs/popout-windows.md), sharing the global 16-window editor popout cap; **Move Editor into Next/Previous Group** moves tabs across
  already-open groups and windows within the same workspace, **Move Editor Back into Main Window** (tab menu **Move Back into Main Window**)
  returns a single tab, and the popout header's **Move window back into main window** button docks the entire window.
  Each OS editor window hosts a full Dockview editor area with window-qualified group IDs (`main:<id>` / `<windowId>:<id>`),
  independent splits, `TabShelves`, per-window **Join All Editor Groups**, and its own status bar.
- **Custom documents stay in Main.** Table Designer, properties, monitors, SQL Server Agent documents, Object Search,
  Help, and Release Notes cannot pop out and skip popout groups during **Move Editor into Next/Previous Group**.
- **Closing.** Closing the last tab in a split group prefers a sibling split group in the same window (`EditorGroupService.successor`);
  closing the last tab in an OS query window closes that window. Closing an OS query window via `×` / `Alt+F4` docks all
  of its tabs back into the main window without prompting.

## Persistence

- Hot exit (docs/hot-exit.md) keeps the groups — both in the main window and in open OS query popout windows — with the
  documents it keeps, as a compact tree naming each document by its place in the kept list (`EditorGroupsLayout` and its
  optional `windows: EditorPopoutWindow[]`, `src/shared/editor-groups.ts`), since document ids do not outlive the process.
  Main validates it (`editorGroupsLayoutSchema`: per-window/total group, node, depth and window limits, unique
  case-insensitive window UUIDs, integer screen DIP bounds, documents unique across main and all windows, active documents
  inside their groups, and empty main `root` allowed only when `windows` is non-empty) and remaps places as tabs are
  dropped or files are gone. Emptied groups and emptied popout windows go; a split left with one child gives way to it.
- On restore (`restoreEditorLayout`), each saved OS query window reopens with its full split tree, `tabRows` and screen
  DIP bounds (converted for the current zoom); if main refuses a window (for example, after a monitor is unplugged), its
  documents dock directly back into the main window so zero tabs are lost. During quit, `prepareClose()` freezes open
  popout split trees so OS teardown preserves them in `session.json`, and `closeCancelled()` docks back any popout that
  closed during an aborted quit.
- Each group's requested pinned and unpinned stack heights are saved, including a single group with nondefault heights. A
  wider group or fewer tabs may use fewer rows without discarding the preference. An ordinary single group is not kept:
  document order already describes it.
- **Legacy session migration.** `editorGroupsLayoutSchema` (`src/shared/editor-groups.ts`) still accepts optional legacy
  `floating` groups in pre-upgrade `session.json` files without quarantining them. On load, `remapEditorGroups` and
  `restoreEditorGroups` fold kept floating leaves and split branches into `root.children` after the grid's groups
  (preserving tab order, `tabRows` and `activeGroup`, stripping the floating box root `size`, splicing branch children
  when split orientation matches the grid root, unwrapping single-branch roots and populating finite positive node
  sizes), and omit `floating` on save.
- Workspace layouts (`workspace-layouts.json` and exported layout files, `src/shared/layouts.ts`) arrange the
  workspace's panels; the editor groups live inside the "Query editor" panel. `parseWorkspaceLayout` (and
  `migrateLayoutV1` for version 1 layouts) still accepts optional legacy `floatingGroups` without quarantining the file,
  folds single or split floating panel groups into `grid.root.data` (splicing matching-orientation splits, unwrapping
  single-branch roots, preserving group IDs and `activeGroup` and populating finite positive node sizes), and omits
  `floatingGroups` from normalized output.
- Custom documents are not kept by hot exit, so their places in the groups are not either.
