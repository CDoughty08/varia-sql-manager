# Popout windows

A dock panel can move into an OS window of its own, as VS Code's **Move Editor into New Window**: its tab's menu (**Move
into New Window**), or dragging its tab past the edge of the main window. **Move Back into Main Window** (the tab menu,
the window's header button, or dragging its tab onto the main window, where the docking compass shows) docks it where it
was, or where it is dropped. A panel that is closed and reopened, moved from its menu or by dragging, or docked back keeps its size,
and the other panels keep theirs: the editor, or where it is not beside them the longest panel, gives or takes the room. A panel dropped above or below another shares that panel's width, and one without a height of its own takes half of it. The compass previews exactly where the panel will land (`src/renderer/src/dock/dock-sizes.ts` calculates both). The panels also keep their widths when the window's width or zoom changes: in a window too narrow for them all, the others give way as well as the editor, down to their least widths and below those all in proportion, and each has its own width back with the room, also one closed or docked meanwhile, or one that only gave way when you made another wider. Room that you free by dragging a divider goes to such a squeezed panel first, then to the editor. Closing a popout docks its panels back;
closing or reloading the main window closes every popout.

Object Explorer is the SQL Workbench panel that can pop out. In SSIS Studio you can move Solution Explorer,
Variables, Find in Solution, Properties and Column Lineage to a separate window. The two workspaces share a
limit of 16 panel popouts.

Document tabs that can pop out into full-Dockview **OS editor popout windows** (sharing the global 16-window editor cap): SQL text tabs (queries, Multi-Server and Cross-Engine SELECT tabs, XML/JSON/plan values) and SSIS Studio document tabs (`.dtsx` packages, C# scripts, `Project.params`, `Env Matrix`, `Connections`, `Overview`, and `Git Diff`) — see [OS query popout windows](#os-query-popout-windows) and [Editor groups](editor-groups.md). Each child window is tagged with its owning workspace in `WindowRegistry` so shortcuts, context menus, drags, and `DialogWindow` parenting route to the focused window's workspace without flipping the main window's menubar; popped-out `.dtsx` canvases share `PixiCanvasHost`'s global WebGL context budget (`MAX_LIVE_WEBGL_CONTEXTS = 10`) alongside SQL execution plans and Agent flows and stay live when the main window switches to SQL Workbench.

## Trust model

Main denies every `window.open` and navigation except exactly three kinds of child window: workspace panel popouts, OS query editor popouts, and the dialog windows
described under [Dialog windows](#dialog-windows), which follow the same rules with their own name and window options.

- **Only the trusted page's popouts.** `setWindowOpenHandler` on the main window answers `allow` only for `about:blank`,
  disposition `new-window`, a frame name `varia-popout-<uuid>` (workspace panels, up to 16 within `popoutLimits`) or `varia-editor-<uuid>` (OS query editor windows, up to 16 tracked independently within `editorPopoutLimits`, minimum `420 × 280` DIPs, in `src/shared/popouts.ts`), and features exactly `left=…,top=…,width=…,height=…` on a display's work area (`popoutRequest`, `editorPopoutRequest`, `onDisplay` in `src/main/popout-windows.ts`). Everything else is denied.
- **Explicit preferences, not inherited ones.** The child gets `preload: undefined`, `contextIsolation: true`,
  `nodeIntegration: false`, `sandbox: true`, `webviewTag: false` and no `additionalArguments` (no test seams).
- **Same origin, same process, same CSP.** An `about:blank` child of the page is the page's origin (`app://varia` in a
  built app, never `file:`; the development server's origin in `npm run dev`) and inherits its CSP; it runs in the page's
  renderer process, so the sandbox is unchanged.
- **No IPC of its own.** It has no preload, so no `window.varia`. Its content is the main page's DOM, rendered through
  React portals: every call still comes from the main window's main frame, and `trusted()` is unchanged.
- **No popups and no navigation.** Each popout's own window-open handler denies, and `will-navigate`,
  `will-frame-navigate` and `will-redirect` are prevented.
- **Lifetime.** Main destroys every popout when the page reloads, crashes or closes (`resetRendererState`), and the page
  ends them on `pagehide`.

## How a panel moves

`DockWorkspace` opens the window (`window.open`), copies the page's style sheets and `<html>` attributes into it
(`popouts/popout-document.ts`, kept in sync by MutationObservers, so the theme, density, forced colors and zoom follow),
and renders a `PopoutFrame` into it through a portal. The panel's host element (the same element Dockview showed) moves
into the popout's slot, so its React state, grid and live subscriptions survive the move. The copied `<link>`s load a
moment later. The window stays transparent until they and the icon font have (150 ms at most for both), and until the
`<link>`s have, no element in it may be taller than the window: an unstyled windowed list is as tall as all its rows, and a focus or a frame by then would have it draw every one.

Each window is a full citizen (`core/windows.ts`, `workbench.attachWindow`):

- `KeybindingService` and `MenuService` listen in every window; menus, the quick input and tooltips render in the window
  the user is in (`windows.activeDocument()`), and close when that window does.
- Focus tracking, context keys and `edit.*` commands read the active window's focused element.
- ResizeObserver and IntersectionObserver are per window, so `observeResize` and `observeIntersection` bind again
  whenever content moves; the grid takes `devicePixelRatio` from its current window.
- Main counts each popout's own input for Paste (`UserActivation` per window), runs roles (Copy, Paste, Select All…) in
  the focused popout, shows macOS context menus in it, and mirrors the main window's zoom into it. Reload and zoom act on
  the main window.
- While any popout is open the main window's background throttling is off, so its timers run when minimized. Next-frame
  work (result pages, the results view, Object Explorer's updates) asks every open window for a frame and runs on the
  first to draw (`requestFrame`). Because the page then always reports itself visible, main tells it when the main window
  is minimized or hidden (`onMainWindowHidden`): its live views pause, and Object Explorer's status views keep sampling
  only while Object Explorer is in a popout (`LiveOwner.popout`).
- When Chromium zooms a window, main applies that zoom to every window. Wheel zoom over the query editor changes the editor font size.
- `raisePopout(name)` (`varia:popout-raise`, trusted IPC; the name must match `anyPopoutWindowName`, i.e. `varia-popout-<uuid>` or `varia-editor-<uuid>`) brings that popout to
  the top, restored if minimized, without activating it (`moveTop`, `showInactive`). Where `showInactive` leaves it
  minimized (macOS, some Linux window managers), main restores it and returns focus to the main window, again if the
  popout takes focus within 2 s (`restoreFocusMs`), since macOS activates it only after its animation. Search Objects'
  Reveal uses it so a popped-out Object Explorer comes forward while focus stays in the hits (`window.focus()` would take
  focus). An explicit query output reveal can instead call `raisePopout(name, { activateEditor: true })` to restore and
  activate a hidden or background editor. Main accepts only a tracked `varia-editor-<uuid>` for this request. Automatic output changes
  leave window order and focus alone.
- `raiseMainWindow()` (`varia:main-raise`, trusted IPC, no argument) restores and activates the main window, for an
  explicit request to show something there while it is minimized (a query prompt notice's **Show**); the page's own
  `window.focus()` does not restore a minimized window.
- `closePopout(name)` (`varia:popout-close`, trusted IPC; `anyPopoutWindowName`, refusing dialogs) programmatically closes a tracked panel or editor popout even while main's `holdClose` is holding OS-initiated popout closes during a pending quit or Windows `query-session-end`, preventing blank zombie windows when a user closes a popout tab while a close prompt is open.
- `windowRects()` (`varia:window-rects`, trusted IPC) returns read-only visible window geometry (`contentBounds`, `bounds`, `zoomFactor`) in top-to-bottom MRU z-order (plus cursor position and mixed-DPI/Wayland flags) for cross-window editor tab drag-and-drop.
- A dialog over the main window opened from a popout brings the main window to the front (`watchModals` in `App.tsx`, active for both panel and query popouts); closing it
  gives focus back to the popout element that had it, bringing the popout forward (`focusToReturn`, `returnFocusTo`).
  A query's own prompts are not among these: its safety confirmation, its Run Mode prompt and its BigQuery cost prompt
  show over that query's editor, in the query's own window (docs/bigquery.md, Where the prompt shows).
  Native OS prompts and file choosers (`pageDialog` in `src/main/index.ts`) attach to the active editor or panel popout
  (never a transient frameless dialog window, falling back to the main window and restoring the chosen parent if minimized)
  and hold that popout from closing while the dialog is open.
  Dialog windows (below) open in a window of their own instead.

## OS query popout windows

Text editor documents (SQL queries, Multi-Server and Cross-Engine SELECT tabs, and XML/JSON/plan value tabs) can move into independent top-level OS windows (`varia-editor-<uuid>`, no `setParentWindow` so they maximize, tile and Alt+Tab independently across monitors).

- **Query output travels with its tab.** To put results on another monitor, move the query to that monitor.
  The selected view, size, grid selection and scroll position follow the query back when it docks. Visible
  query windows keep working when the main window shows SSIS Studio. Minimizing a query window hides its
  outputs independently. Plan History and Compare plans open in the main window. A query's prompts travel with it
  too: the safety confirmation (**Confirm Production Execution** / **Confirm Guarded Execution**), a Multi-Server
  query's Run Mode prompt (where a same-engine run against two or more BigQuery projects confirms its cost) and the
  BigQuery cost prompt show over the query's editor in that window. Each query in each window asks on its own, and its
  tab shows a warning mark while it waits for an answer. One that opens out of sight (behind another tab, behind SSIS
  Studio, or in a window you are not in or that is minimized) says so in a notification in the window you are in, whose
  **Show** brings the query and its window forward with focus on the prompt.
- **Full Dockview editor host.** `EditorAreaController` (`src/renderer/src/editor-groups/EditorArea.tsx`) renders a `<QueryPopoutWindow>` portal hosting a full `<EditorAreaPane>` (Dockview splits, sashes, `TabShelves`, per-query `QueryBar`, Cross-Engine Dual-Dialect Split, and a local window status bar). Monaco 0.58's multi-window `registerMonacoWindow()` and build-time multi-window DOM patches for Monaco 0.58 and Dockview 8.9.0 (`patchedMonacoMultiWindow`, `patchedDockviewMultiWindow` in `electron.vite.config.ts`) keep focus, mouse coordinates, `find-widget`, hover/suggest popups, Go To Line (`Ctrl+G`), and keyboard chords working in every child window. When two documents both report focus, Monaco’s default command lookup can send typing to the first registered editor. The build patch scopes its focused-editor scan and the Smart Enter handler to the window that received input (`WindowRegistry.editorsForInput`). This preserves selections, IME composition and suggestion widgets while switching SQL or SSIS windows or using a native menu.
- **Cross-window dragging and tear-off.** Dragging a text tab (or whole editor group) past a window edge tears it off into a new OS query window; dragging over another Varia window lights up its live 9-cell docking compass (`DockingGuides`) using `varia:window-rects` MRU hit-testing and drops directly into any split position or empty main editor area. On Linux Wayland (where window screen positions are unavailable), the window's **Move Window Back into Main Window** button, at the right end of its top tab strip, is an HTML5 drag handle (`application/x-varia-document`) to dock back into the main window or another popout.
- **Closing and persistence.** Closing an OS query popout window via `×` / `Alt+F4` docks all of its tabs back into the main window without prompting, except where a tab would lose edits by moving: an SSIS package with unapplied changes in an open editor window asks first, and **Cancel** keeps the window (`confirmMoveToWindow`, for every move between windows); closing an individual dirty tab (`×` / `Ctrl+W`) prompts as usual. Hot Exit and `View › Reload Window` persist each OS query window's full Dockview split tree, `tabRows`, active group, and zoom-independent screen DIP bounds in `session.json` (`EditorGroupsLayout.windows`), docking tabs back into the main window automatically if a saved display is disconnected (`onDisplay`).

## Dialog windows

Connect, Tools › Options, Help › About, and SSIS Studio editors/dialogs (`ssisEditor`, `ssisExpression`, `ssisConnection`, `ssisNewProject`, `ssisVault`, `ssisUnlock`, plus reserved `ssisDeploy` and `ssisImport`) open in OS windows of their own (`src/renderer/src/popouts/DialogWindow.tsx`), so they can move off the main window, onto another display, and resize or maximize cleanly.

- **Same trust model.** Each is a same-origin `about:blank` child named `varia-dialog-<kind>-<uuid>`, where the kind is one of `dialogWindowKinds` in `src/shared/popouts.ts`, with exact bounds at least the kind's minimum size at the current zoom (`minimumCssLength`) on a display (`dialogRequest`). It gets the popouts' explicit preferences (no preload, sandboxed, isolated, no Node, no test arguments), denies popups and navigation, has no IPC of its own and closes with the page. At most two of a kind (while one closes) and `dialogLimits.maxWindows` total are open at once, and they do not count against the popout limit.
- **Themed, like the main window — with optional maximize.** The page draws the title bar (`DialogHeading`) in the theme's colours, dragged to move the window. On Windows and Linux the window is frameless and the title bar has its own close button (plus a Maximize/Restore button and titlebar double-click maximize when the kind sets `maximizable: true`, routed from the main window's trusted frame over `varia:dialog-toggle-maximize`); macOS keeps its traffic lights (`titleBarStyle: 'hidden'`) with `minimizable` off and `maximizable` matching the kind's setting. Main makes the window a child of the main window (`setParentWindow`), so it stays above it and closes with it. Opening a child dialog from inside another dialog window (e.g. `ExpressionEditorModal` from `SsisEditorModal` or `ConnectionManagerEditor`) stacks cleanly above it and returns focus to the opener when closed.
- **Monaco multi-window support.** `workbench.attachWindow` registers every dialog window with Monaco 0.58's multi-window registry (`registerMonacoWindow(child)`) on open and disposes it on close so embedded Monaco T-SQL editors (such as `MonacoSqlField` in SSIS Studio) render suggest, hover, parameter-hint, and find widgets accurately inside the child window.
- **Theme changes wait for a closing window.** Electron 45 can crash when the theme source changes while it is still
  tearing down a child window that has just closed, so main holds `nativeTheme.themeSource` changes until no child window
  has closed in the last half second (`PopoutWindows.settled`, `settledNativeTheme`); popouts benefit too.
- **Modeless.** The workbench keeps working in the main window while a dialog window is open. Keys pressed in the
  dialog window are the dialog's: `modalOpen` (`core/modal.ts`) holds the workbench's keys there and not in the main
  window. File › Connect or Tools › Options… while that dialog is open brings its window forward.
- **Size and position.** Connect opens at 900 × 730 (at least 640 × 480) with a resizable connection-list rail (`varia.connect.railWidth`), Options opens at 960 × 700 (at least 800 × 560), and SSIS Studio editors open spaciously (e.g. `ssisEditor` at 1060 × 760, `ssisExpression` at 960 × 700, `ssisConnection` at 760 × 680). The defaults are CSS pixels, so the window grows with the view zoom; the minimum is in screen DIPs at any zoom, capped at the usable width and height of the display. Resizable kinds remember their normal (non-maximized) bounds in `localStorage` (`varia.dialogWindow.<kind>`), a cache with no IPC, as the palette's history is: `width` and `height` in CSS pixels, `x` and `y` in screen DIPs, with the zoom and the display's work area they were left at. The size kept is the one the window opened with until the user resizes it (`KeptLength`), since a zoom while it is open and display scaling also change what the page measures. After a zoom, resizing one side saves both as they are at the new zoom (`KeptSize`). A stored size that would exceed the current screen at the current zoom falls back to the kind's default size, cut to fit.
- **Keeping actions reachable.** New dialogs open over the main window or the popout that opened them, shifted inside
  its display's work area. Restored dialogs keep a valid position on another display. Main checks the current work areas
  after scaling, moves partially visible dialogs inside and caps their size if needed. A rejected off-screen position
  falls back to the opening window. A temporary fit preserves the saved bounds until you move or resize the dialog.
  In a narrow Options window, the footer wraps and can scroll separately from the settings.
- **Closing.** The window's close button, Alt+F4 or ⌘W is the dialog's Cancel (while OK is saving, or while Options asks
  to confirm discarding unsaved edits, Options moves over the main window until the save or confirmation finishes); closing the dialog closes its window
  and gives focus back to where it was, in the main window or the popout/dialog it opened from (or to a dialog opened over the
  main window meanwhile). On Windows and Linux, before an active dialog window goes, main activates the Varia window the
  user was in last (the main window, a popout or another dialog), since the OS may otherwise activate another
  app's window.
  A window torn down without its `pagehide` (by the OS, or a crash) is noticed within a second,
  as a popout's is.
  If you close the main window or quit while Options has unsaved changes, Varia brings Options forward.
  Choose **Keep Editing** to cancel shutdown and keep your changes, or **Discard Changes** to continue closing.
  To save the changes, choose **Keep Editing**, then **OK**, and close the main window again.
- **Their own document.** Code inside a dialog reads its element's `ownerDocument` (or `windows.activeDocument()`), never
  the global `document`, and tests elements with `isElement` and `tagName` (`core/focus.ts`): `instanceof HTMLElement`
  is false for another window's elements, as in popouts.
- **Fallback.** Where main refuses the window (no display under the main window, or at the window limits), or the page runs without windows
  (unit tests), the dialog shows over the main window as before, with its own close button (and an interactive Maximize/Restore expand toggle for maximizable kinds).

Other dialogs (object dialogs, properties) still show over the main window; they can move to dialog windows
by adding a kind to `dialogWindowKinds` and wrapping their dialog in `DialogWindow`.

## Layout

The [SQL window layout](editor-groups.md#window-layouts) keeps Object Explorer's window ID, panel and
bounds. Main scales the saved CSS-pixel size by the zoom and keeps the position, which is in screen DIPs, to place the
window on the display. Once it has hidden the menu bar, whose height the page would otherwise gain at every restore, it
sets the page's size again, and then the window's position. Until the user resizes it, a window is saved at the size it
was opened at, not at what display scaling rounds that to or what a zoom makes of it (`KeptLength`). Each panel appears
at most once across the dock and windows. On restore, a window whose bounds no longer land on a display (the monitor is gone) is denied by main and its
panels dock back. A moved or resized window is saved within a second. The close flow's last write keeps the windows:
popouts the close itself takes (a quit closes every window, in any order) change nothing, unless the close is cancelled,
when their panels dock back.

A panel you move back returns to its own workspace, even while the main window shows the other one. Closing
the separate window returns all its panels. Closing a panel's tab closes just that panel. Varia remembers these
changes across a restart. Moving or resizing a separate window leaves its hidden workspace's grid alone.

## Main window place

The main window reopens where it was closed: its normal bounds and whether it was maximized, kept in
`<userData>/window-state.json` by main (`src/main/window-state.ts`). It is saved 750 ms after a move or resize settles and at
once when the window closes, through the atomic preferences writer; a quit waits up to 2 s for that write. An invalid file
is quarantined and the default place used; a file that cannot be read is never overwritten.

- **Checked against the displays now** (`placeWindow`, in DIPs against every display's work area). A window whose title
  bar (its top 40 px, at least 160 px wide) is still on a display reopens there, shrunk to the work areas it overlaps if it
  no longer fits them (so one stretched across adjacent displays keeps its size), unless shrinking would leave its title
  bar between staggered displays. One whose monitor is gone, whose display changed resolution, scale factor or arrangement so its title bar
  is off every work area, or that would open under the macOS menu bar, is centred on the nearest display at its saved
  size (clamped to that work area). Sizes never go below the minimum (1024 x 700) unless the work area is smaller. With
  nothing saved it opens at 1440 x 960, fitted to and centred on the primary display.
- **Never minimized or full screen.** A window minimized at close reopens normal, or maximized if it was maximized
  before; one closed in full screen reopens as it was before full screen. A maximized window keeps its normal bounds,
  so un-maximizing goes back there.
- **Platforms.** On Windows, a window placed on a display of another scale factor is placed again once created, as
  Windows can size it by the wrong factor. On Linux under Wayland (`--ozone-platform=wayland`, or a Wayland session with Electron's
  automatic platform; an X11 session that also exports `WAYLAND_DISPLAY`, as WSLg does, stays X11) a window cannot place
  itself: only the size and the maximized flag are restored and the compositor chooses where. Full screen reports no
  reliable normal bounds (Windows gives the maximized rectangle), so main keeps the window's normal bounds as it goes:
  Windows' and macOS's own while maximized, and on Linux, whose window manager may report a maximize's new size before or after
  its state, the bounds the window last had while normal, told apart from an early maximized size by whether the next
  change of bounds keeps the state and changes the size (the maximize's own resize).
- **Popouts** reopen from the window layout, checked by `onDisplay` as above. This file holds only the main window.
- A main window replaced after a lost renderer opens where its predecessor was. Smoke runs keep no place unless they
  set `VARIA_TEST_WINDOW_STATE=1`.

## Limits

- **Custom documents stay in the main window.** Table Designer, Database/Table/BigQuery/SSIS Properties, Activity Monitor, SQL Server Agent documents, Object Search, Help, Plan History and Release Notes remain docked in the main window's editor area; only text documents (SQL queries, Multi-Server and Cross-Engine tabs, and XML/JSON/plan values) pop out into OS query windows (up to 16 OS query windows and 64 total editor groups across all windows).
- Notifications follow the active workspace or query window. Dialogs shown over the main window bring it to the front; a query's safety, Run Mode and BigQuery cost prompts show in its query's window instead.
- A minimized window counts as out of sight for a query prompt's notice only where the platform reports minimizing;
  under Wayland it may not, and **Show** may not be able to restore the window.
- Live charts draw on the main window's animation frames.
- Object Explorer's status views in a minimized popout keep sampling: only the main window's minimizing is reported.
- F10 and Alt in a popout go to the system (no menu bar there); the menu bar's access keys work only in the main window.
- In SQL Workbench, **Reset Window Layout** docks Explorer back in the main window and leaves OS query windows where they are.
