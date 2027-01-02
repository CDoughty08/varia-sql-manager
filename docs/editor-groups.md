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
  details in the dropdown options and tooltip. The disabled database list keeps its choices while the server
  disconnects. Once the server shows **Disconnected**, the list drops the other databases.
- **Execute, Cancel and Plan menu.** While idle, the primary button reads **Execute**, with **All** beside it as plain text.
  With text selected it reads **Run Selection**, and a filled label gives the lines (`Line N` / `Lines N–M`); a click inside
  the selection clears it and places the caret. The label is also filled for a previewed statement and for **Both dialects**.
  If Connect opens, Run Selection keeps the selected text even if you switch tabs. Editing the script or changing its
  target while connecting cancels the pending run. Choosing Stop also cancels it, even if you retry the connection. Review the query and run it again.
  Once the query is sent, the button becomes a red **Cancel** with a live timer (`1.4s`), in the same place and with the
  keyboard focus it had. A press cancels from the start, and the bar's other controls take no input, but the red button,
  the gray controls, the running color and text of the status bar and the output, and the tab's spinner appear only after
  0.3 seconds, counted from when the query is sent, so a quick query does not flash them, also after you answer a
  question. While Varia checks the query's safety or estimates its cost, and while a safety, Run Mode or cost question
  waits, nothing runs yet: Cancel is neutral and shows no time, and the query's tab says **Checking the query** or what
  it waits for instead of **Executing**. After you press Cancel, the button and the output's status line say
  **Canceling…**. **Query › Cancel Executing Query** stays unavailable while cancellation is pending.
  After three seconds the Query Bar can offer **Close Connection** for one SQL Server session. Waiting
  keeps the session available after normal rollback. Closing it sends `KILL` after confirmation and
  loses the open transaction, temporary tables and SET options. SQL Server can still take time to roll back.
  The tab keeps its spinner. The query window's status bar shows cancellation or confirmed rollback when it is on (**Show query window status bar**, off by
  default), and so does the window's status bar for a query on several servers. If the server found
  nothing to stop, Cancel comes back. One unified **Plan ▾** menu holds **Include Actual Plan**, **Include Live
  Plan** and **Display Estimated Plan**, with distinct icons and active trigger labels (`Plan`, `Actual Plan`, `Live
  Plan`, or `Actual + Live`) in the room of the longest one, so a choice moves no button after it; it returns focus to the
  query (`QueryBar.tsx`).
- **Side by side.** Each bar says what its own Execute runs: a query you left with text selected still shows
  **Run Selection** and its lines, and its Execute runs only those.
- **Narrow query bars.** The bar keeps one row. A bar of 1120 px or less has no room for the name of a plan that is on:
  its button says **Plan** in every state. At 960 px or less the key hint on Execute and the words of **Parse**, **Client
  Statistics** and **Read-Only** go, while the room of the scope label shrinks. In a bar of 700 px or less the scope
  label goes too, then the **Plan** label and the long words (**Run Selection** becomes **Run**, Cancel shows only its
  time, and a query being canceled a spinner), and in the narrowest splits every button is an icon. Beside a BigQuery query's **Parameters** button the scope
  label goes at 860 px, so the estimate keeps its price. Wherever the label may be missing, a ring around Execute says
  that only the selection runs.
- **Open transaction.** Its chip appears in the scope label's room, so no button moves when a transaction starts or ends:
  the chip gives up its time first, and a label that does not fit whole beside it is left out. On a BigQuery query the
  estimate is shortened before the chip is. In a bar too narrow for the label the chip comes after the buttons instead,
  as an icon alone where there is little room, and only the server and database lists make way for it. On a BigQuery
  query the estimate comes after the buttons there too, and shortens instead of the lists.
  On SQL Server, a quiet **TXN (?)** in both bars means the transaction state could not be read. Click it to check
  `@@TRANCOUNT` and `XACT_STATE()` in the session. The mark clears if the count is zero. If a transaction is open
  or the state is still unknown, **Transaction Probe Settings** opens the option to check after each run when access
  to the server views is denied. Each session check resets `@@ROWCOUNT` and `@@ERROR`.
- **Focus stays in the query.** Dividers, the query bar and the blank parts of the status bar leave the keyboard where it is.
  In another group's bar, or on its output divider, a press makes that query active and moves the keyboard to it.
- **Zoom.** Ctrl+wheel over the editor (Cmd+wheel also works on macOS) enlarges or shrinks the text in every editor tab
  for this session. The **View** menu's zoom commands resize the whole workbench.
- The shortcuts for **Split Editor Down**, **Focus Next Editor Group** and **Focus Previous Editor Group** also
  work from Object Explorer and the SSIS package canvas. Press the two keys in sequence within five seconds.
  For example, press Ctrl+K and then Ctrl+\ to split down. Ctrl+\ on its own splits right.
- **Query output.** Results, Messages, Execution plan and Client Statistics belong to the query. Two groups
  can show different output views at once. Dragging a tab to another group or window takes its output with it.
  Activity Monitor, designers, saved plans, opened values and other documents use their entire group.
- **Show and hide.** Queries start with output hidden. Executing a query opens output and resizes that editor
  to make room. **Hide Output** gives the space back. Use **Toggle Results Pane** (Ctrl+R, Cmd+R on macOS) to switch,
  or choose **Output Hidden** on the Query Bar to return to the selected output view. A dot marks new content.
  F6 switches focus between the editor and its output. On an output tab, use Left, Right, Home or End to switch views.
- **Position and size.** Output starts below the editor. Use **Window › Toggle Output Position** or the output
  toolbar to switch to the right. A narrow group temporarily uses Below until both sides have room. Cross-Engine
  uses one output below both dialects. Drag the divider or focus it and use the arrow keys. Home minimizes
  output and End maximizes it. Double-click or press Enter to restore the default size (34% below or 50% on
  the right). Each query keeps its own choices. New outputs use the most recent position and the last size
  chosen for each direction.
- **Status bar.** Click **Ln/Col** to go to a line, or **INS/OVR** to switch between insert and overtype mode.
- **SSMS query shortcuts.** SSMS's Alt+F1 `sp_help`, Ctrl+1 `sp_who` and Ctrl+2 `sp_lock` are the palette commands
  **New Query with sp_help**, **New Query with sp_who** and **New Query with sp_lock**. Each opens a new query on the
  connection and database New Query would use, holding the `EXEC` call, ready to run with F5. `sp_lock` is deprecated
  and does not exist in Azure SQL Database; query `sys.dm_tran_locks` there. The commands have no keys: Ctrl+1 to Ctrl+9
  (Cmd on macOS) pick query tabs and results, and Alt+F1 opens the desktop menu on some Linux desktops.

## Model

- **Editor area.** `src/renderer/src/editor-groups/WorkbenchEditorArea.tsx` is a shared Dockview nested inside both SQL
  Workbench's "Query Editor" panel (`EditorArea.tsx`, tablist "Query documents") and SSIS Studio's center editor panel
  (`SsisDocumentPanels.tsx`, tablist "SSIS documents"). Each open document is one of its panels (panel id = document
  id); Dockview's tab element is the document's tab (role `tab`, name, selection, roving focus). Each group's pinned
  and unpinned shelves stay visible while at least one tab is open (closing the last tab reveals the workspace
  watermark cleanly), and each group is a region named "Editor group: " plus its shown document's name. Cross-workspace
  tab drags are isolated so SQL and SSIS tabs never drop into the opposite workspace.
- **Tab focus.** Click an SSIS tab to work in the canvas or script editor. Cancel a tab drag to return to the
  document. A two-part tab shortcut started over a tab menu applies to that tab. Closing another tab from its menu
  returns the keyboard to the control you were using.
- **Query tab clicks.** Clicking a query tab puts the caret back in its editor, even if it is already selected or in a
  separate window. Typing, Backspace and Delete edit the query. A pending prompt takes focus until you answer it.
  If you right-click another tab while editing, its menu commands act on that tab. When the command finishes or you
  cancel its prompt, typing returns to the visible query unless you moved focus elsewhere.
- **Returning to the main window.** After moving a query to a separate window or restoring a session, you can type
  in the query shown in the main window as soon as you return. Any field or dialog with focus keeps it.
  In SSIS Studio, opening a solution from the Start Page puts the keyboard in its Overview. Open a package there
  to use the canvas keyboard shortcuts right away.
- **Tab keys.** Left, Right, Home and End on a focused tab choose the tab they reach (a right-click chooses nothing, and
  closing its menu without a choice returns the keyboard to where it was before the click, or to the document shown when it was
  nowhere; a click on another control closes the menu and gives that control the keyboard. A shortcut pressed over the open
  menu returns the keyboard too, unless its command is one of a tab's, such as Ctrl+W or Ctrl+K Ctrl+\ (⌘W and ⌘K ⌘\ on
  macOS): that acts on the menu's tab. Coming back from the other workspace never puts the keyboard on a tab that had it only
  for its menu); Delete or Backspace is File › Close. These are catalogue keys KeybindingService takes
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
- **Active document.** Editing commands follow the active group's current document, and each window's status bar
  the current document of the group last active in that window. Each visible SQL document keeps its own Query Bar and [output tools](results-tools.md). Focusing
  an output activates that query while keeping focus in the output.
- **Focus** follows a new or moved document: focus requested before the group's editor shows it waits, unless focus goes
  elsewhere first (`dropPendingFocus`). A group editor moving into another panel takes the keyboard only when it had it,
  or when focus fell to the page from the editor area (menus, palette and dialogs aside). Focus in Object Explorer or a
  toast stays.
- **Limit.** At most 16 groups per window, 16 OS query popout windows, and 64 total groups across all windows (`editorGroupLimits`); a drop or split past the cap puts its documents back in the active group, with a warning.

## Moving documents

Drag a tab along a strip to reorder, onto another strip to move (on a strip's empty part, or the count and buttons after it, it lands last in its own row there, the pinned or the unpinned one, wherever the pointer is), onto the docking compass (the workspace's SSMS-style
guides over the group under the pointer) to tab into that group or split it, or past the window's edge to tear a text tab
into a new OS query window. Dragging a text tab over another Varia window lights up that window's live docking compass
(docs/popout-windows.md). In-window Dockview floating is disabled: Shift+click acts as a plain click, and a Shift-drag is
an ordinary drag. Pressing Escape, switching between SQL and SSIS or leaving the window for another app cancels a drag at once, with the button still down
(`DockingGuides.abandon` also ends Dockview's own drag). The dragged tab is see-through while the compass shows. While a workspace panel is dragged, the editor area ignores the pointer so the workspace's guides answer.

From a separate query window, choosing a query in the main window with Go to Query, Next Query, Previous Query
or Quick Open switches the main window to SQL Workbench. Moving between separate query windows leaves SSIS Studio visible.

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
  `196 px` cell width target. Tabs that all fit in one row share the strip's width, up to `252 px` each; otherwise whole tabs
  fill it, stacked rows included, so in some narrow strips the tab that no longer fits makes the others wider. After a close
  with the pointer on the strip, widths and scroll position stay until it leaves or the strip is resized, so the Close of the
  next tab to the right comes under the pointer. After the last tab of a scrolled row, the one before it takes its place.
  They omit the session chip when a query has no live SPID (a query's name stays on the first line all the same), and keep Pin and Close in fixed `20 px` slots so buttons never shift horizontally on hover. Ctrl+scroll down
  over a shelf adds rows, up removes them; **Increase/Decrease Tab Stack Height** in a tab's menu change its shelf, in
  the palette the active document's. A brief hint reports the row count, when all tabs fit, or the one-row minimum. A
  one-row shelf scrolls horizontally; a taller one uses its last slot for **… N more**, listing tabs outside the shown
  rows. A count beside **+** gives the number of tabs scrolled out of the strip and
  opens a list of them; its slot is there with or without a count, so tabs never move for it (only a lone tab in a group
  under 280 px has the slot for its name). An entry in either list shows
  the tab's icon, read-only, running and unsaved marks and its environment (its entries have no tab context menu); Down and Up on the
  button go to the list's first and last tab, and the arrows, Home and End move through it. Row counts and scroll positions are independent per shelf and group.
  Stacks can grow until every tab fits, with no window-height cap; a header taller than its group scrolls vertically
  (Ctrl+scroll still changes the height), and keyboard selection and rename reveal the tab.
- **Tab names.** Monitoring tabs name the page first, followed by its target, as in **Query Store - Sales - server-a**.
  In SSIS Studio, **Project.params**, **Env Matrix** and **Connections** show the project on the second line, before any solution alias.
  The tooltip and tab lists keep the full name.
- **Disconnected queries** show their connection's name (the server's when it has none), as the query and status bars do, and an
  unplugged icon in place of the session chip; the tab's tooltip and description say Disconnected. A preset environment
  such as PROD is never cut short there: a long name gives way. Database Properties, Table Properties, New Database and Restore
  Database have the same icon after their name while their server is disconnected.
- **Least width.** A group is at least 240 px wide, so its tab still shows a new query's name and number. In a pane too
  narrow for that it is four fifths of an equal share, so the dividers can always move (`EditorAreaController.fitGroups`).
  A tab under 140 px hides Pin (its menu still pins) and the environment.
- **Dialect icons & active tab emphasis.** Query document tabs display distinct `16×16` engine glyphs (`query-tsql`,
  `query-bigquery`, and `query-cross-engine` for cross-engine compare tabs) with optional dialect tinting, and emphasize
  the active tab in both single and split groups via customizable styles (`abCombined` default, `bottomBar`, `accentWash`,
  `floatingPill`, `leftBar`, `contrastSplit`, or `baseline`) configured in **Tools › Options › Text Editor › Editor Tab
  and Status Bar**. The default underline is 2 px thick, with a gap below the environment tag and session ID.
  Varia keeps any thickness you saved. The style applies in both workspaces and in their separate windows.
- **Closing the panel.** The editor's panel menu (the **⋯** button at the right end of the top tab strip, or its panel tab
  when Panel Tabs are shown) says **Close Query Editor Panel** (**Close SSIS Editor Panel** in SSIS Studio): it hides the panel with every open document in it, while **Close** on a tab closes one.
- **Pins** stay first in their group's order (`EditorAreaController.keepPinsFirst`, after every layout change and
  reconcile); Move Left and Right never cross that boundary. A pinned tab dragged to another group joins its pinned shelf.
  Pins survive hot exit and Reload Window with the groups (docs/hot-exit.md).
- **Close All But This** and **Close to the Right** act on the tab's own editor group and leave pinned tabs open. **Close
  All** closes the tabs of every group and window.
- **Closing several unsaved documents** in SQL Workbench (Close All, Close All But This, Close to the Right) asks once: **Save Changes**
  lists them with their files, all checked. Here and in AutoRecover, long paths shorten the folder first so you can
  tell files apart by name. Hover over the path to read it in full.
  Save Selected saves the checked ones and closes the rest without saving,
  Don't Save Any closes them all, and Cancel closes nothing. Canceling a file dialog on the way stops there. A single
  unsaved document has its own prompt, as when it is closed alone, also before anything closes (`UnsavedReviewService`,
  `FileService.closeMany`).
  SSIS Studio asks about each unsaved document in turn: Cancel stops there, and the documents before it stay closed.
- **Closing** a group's shown document shows the next one in that group (the one before at the strip's end):
  `DocumentService` asks `EditorGroupService.successor`, so the active document changes once. An emptied group goes and
  the next document in order shows. A tab closed while focused hands focus to the tab shown next.
  A tab's X (`TabCloseButton`) never takes the keyboard: closing another tab leaves it where it was, also when that closes a split (`keepFocus`), and closing the shown
  document while typing in it passes it to the next one. When the last document closes that way, **New Query** has it, or in
  SSIS Studio **Solution Overview** (**Open Solution / Project** with no solution open).
  A middle-click on a tab closes it the same way, unsaved prompt included; **Tools › Options › Environment › Shortcuts › Mouse** can ask
  for a modifier with it (`documentTabs.close`).
- **New query.** Each group's **+**, or a double-click on empty strip space, opens a new query there with the shown
  document's server and database and focuses it (double-clicking a tab renames it). Ctrl+N (Cmd+N on macOS) also works, and
  takes the keyboard from a focused tab or Object Explorer. A page with no database of its own (Search Objects, Job
  History) gives the connection's default database or BigQuery dataset. With no tab open, or from one that belongs to no server
  (Getting Started, an XML value), a new query uses the server and database selected in Object Explorer. Only when no
  server is selected can it use the sole connected server in the tree. If the selected server is unavailable, the query
  opens disconnected for that engine. This also applies when the tree has focus and another query is active.
  From a query or page whose server is disconnected, the new query is disconnected too, for the
  same engine and with the same database or dataset, unless a connected server is selected in Object Explorer and the tree
  has focus.
- **Reopen Closed Query** (File or a tab's menu; Ctrl+Shift+T, Cmd+Shift+T on macOS) reopens the last successfully closed
  SQL query as an **unsaved, disconnected copy** with its name, text, first caret, line ending and database, but no saved
  file, SQL session, transaction or results (Save asks for a file). Reconnecting to its remembered server keeps the
  database. The in-memory history holds at most 20 queries and 4,000,000 text characters in total, oldest discarded first,
  omitting a query larger than the budget. Value and custom tabs are excluded; the history ends when the workbench window
  closes.

## Popouts

- **OS editor popout windows.** SQL text documents (SQL queries, Multi-Server and Cross-Engine SELECT tabs, and XML/JSON/plan
  values) and SSIS Studio document tabs (`.dtsx` packages, C# scripts, `Project.params`, `Env Matrix`, `Connections`,
  `Overview`, and `Git Diff`) can open in independent OS windows via **Move Editor into New Window** (tab menu **Move into New Window**) or
  tear-off drag past a window edge (docs/popout-windows.md), sharing the global 16-window editor popout cap; **Move Editor into Next/Previous Group** moves tabs across
  already-open groups and windows within the same workspace, **Move Editor Back into Main Window** (tab menu **Move Back into Main Window**)
  returns a single tab, and the **Move Window Back into Main Window** button at the right end of the window's top tab strip docks the entire window
  (or drag it onto another window to dock there).
  Each OS editor window hosts a full Dockview editor area with window-qualified group IDs (`main:<id>` / `<windowId>:<id>`),
  independent splits, `TabShelves`, per-window **Join All Editor Groups**, and its own status bar, which shows
  the connection as the main window's does; at 620 px or less it leaves out the line endings and encoding, and at 480 px the login.
  Beside an environment tag or an open transaction, whose chip then shrinks to its icon and count, the character position, `INS`
  and the words of the SQL chip go at 620 px too (at 860 px beside both), and the login already at 520 px, to leave the
  server and database room. A BigQuery query's spend chip shrinks to its icon at 940 px, and
  the SQL chip and character position give way at 860 px. Without the login, a long database name can take the server's place too. The main window's
  own status bar, title and Standard toolbar Save dot keep describing the query that window shows, whichever window is active, and only Ready and memory
  when every query is in a window of its own. The user's first pointer press or key in the main window, outside dialogs and SSIS panes that follow the active package (Variables, Properties, Column Lineage), makes its shown document active so menus, the toolbar and shortcuts act on it without scrolling Object Explorer away from the row under the pointer. A query window's commands do not depend on the workspace the main window shows.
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
- [Window layouts](#window-layouts) arrange Object Explorer and the entire Query Editor panel. Editor
  groups and query windows are part of the session.
- Custom documents are not kept by hot exit, so their places in the groups are not either.

## Window layouts

In the View or Window menu, **Save Window Layout** opens the **Window layouts** dialog with focus in **Layout Name**.
**Load Window Layout** opens it in **Saved Layouts**. Press Enter to save or load. Saving under a name already in use
replaces that layout, and the dialog says so.

**Reset Window Layout** returns Object Explorer to the left of Query Editor. Loading a named layout restores
those panels and any Explorer window. Both actions leave query groups, OS query windows and output preferences
alone. A layout with both panels closed stays empty. Choose **Open Query Editor** or **Open Object Explorer**
in the empty workspace, or reopen either panel from the Window menu.

If you move Object Explorer back while SSIS Studio is in front, it docks in the SQL workspace. You can quit
without switching back. Object Explorer will be there the next time you open the SQL workspace.

When a panel closes or moves into a window of its own, the keyboard goes to a panel that still shows, the query first, or
to the empty workspace's first button. A panel you open or move has it. Resetting or loading a layout leaves it in the panel
that had it, or in one that shows. SSIS Studio's panels do the same.

Varia keeps SQL layouts in `workspace-layouts-v4.json`. On upgrade, Varia reads the older `workspace-layouts.json`
once and leaves it in place for older versions. Changes made there after upgrading stay separate. Loading an
export from versions 1–3 converts it, and new exports use version 4. SSIS Studio keeps its own layouts.

The upgrade keeps each valid saved layout by name, even when two now look the same. It removes separate
output panels and gives their space back to the remaining panels. An Explorer popout stays open. A single
output group directly below the editor can supply the initial Below size if you have no saved preference.
Named layouts and imports never set this size.

If the current workspace used a different output arrangement, a reset was necessary or a saved layout was
unreadable, a notification explains the change. Choose **Details** for any skipped layout names or **Results
guide** for help working with output. If saving is unavailable, check disk space and profile-folder access,
then restart Varia to retry.
