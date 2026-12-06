# Universal Popout Windows Plan

Follow-up implementation plan for unifying OS popout window chrome, drag-and-drop tactile feedback, and universal tab popout support across both **SQL Workbench** and **SSIS Studio**.

> **Status:** Planned follow-up off `prerelease/ssis-studio`. Once shipped, fold standing behaviour into [docs/popout-windows.md](popout-windows.md) and [docs/editor-groups.md](editor-groups.md) and delete this plan file per `CLAUDE.md`.

---

## 1. Goals & Motivation

Today Varia supports three independent OS child-window patterns (`src/main/popout-windows.ts`, `src/shared/popouts.ts`):
- **Dialog windows** (`varia-dialog-<kind>-<uuid>`): frameless Calm Pro chrome (`frame: false` on Windows/Linux, `titleBarStyle: 'hidden'` on macOS) via `DialogWindow.tsx` and `DialogHeading`.
- **Workspace panel popouts** (`varia-popout-<uuid>`): native OS frame + `.popout-header` tab bar (`PopoutFrame.tsx`, up to 16 windows in `popoutLimits`).
- **OS query popout windows** (`varia-editor-<uuid>`): native OS frame + `.popout-header.query-popout-header` + Dockview `.dv-tabs-and-actions-container` tab strip (`QueryPopoutWindow.tsx`, up to 16 windows in `editorPopoutLimits`), gated exclusively to `isTextDocument` tabs.

This leaves four concrete gaps reported in real multi-monitor workflows:
1. **Incomplete document coverage in SQL Workbench:** All 29 `CustomDocumentKind` tabs in `src/renderer/src/documents.ts` (Table Designer, Database/Table/New Database/Restore Database/BigQuery Properties, all 4 `ssisDocumentKinds` + `ssisCatalogProperties`, Activity Monitor, SSIS Operations, Execute Package, BigQuery Job History, all 10 SQL Server Agent & Credential tabs, Search Objects, Peek, Help, and Release Notes) are blocked from popping out by `isTextDocument` gates in `EditorArea.tsx`, `EditorGroupService`, and `contributions/editor.ts`.
2. **No OS popout windows in SSIS Studio:** `SsisStudioShell` (`src/renderer/src/ssis-studio/Shell.tsx`) renders `PackageDesignerTab` (`.dtsx`), `ScriptEditorTab` (`.cs`), `ProjectParamsTab`, `EnvMatrixTab`, and `SemanticDiffView` inside a single Dockview root with no tear-off or cross-monitor window support.
3. **3-stacked-header-row chrome inconsistency:** OS query popouts currently stack (1) a native OS title bar (`frame: true`), (2) `.query-popout-header` (`28 px`), and (3) Dockview's `.dv-tabs-and-actions-container` (`40 px`/`44 px`), wasting vertical space and mismatching both the main window (`titleBarStyle: 'hidden'`) and `DialogWindow` Calm Pro chrome.
4. **Drag-and-drop feedback & drop-target bugs:**
   - Dragging a tab past a window edge gives no pointer-attached tear-off preview before release.
   - Dragging a tab from an OS popout back onto another window's tab bar shows no tab-strip insertion line (only the body's 9-cell compass).
   - Dragging a tab from a split pane into the empty tab-strip space to the right of existing tabs shows Dockview's vertical blue insertion indicator yet silently drops nothing on release unless hovering directly over an existing `.dv-tab`.

**Goal:** Make **every** tabbed document across SQL Workbench (text + all 29 `CustomDocumentKind` tabs) and SSIS Studio (`PackageDesignerTab`, `ScriptEditorTab`, `ProjectParamsTab`, `EnvMatrixTab`, `SemanticDiffView`) pop out into consistent frameless Calm Pro OS windows and dock back with VS Code-grade drag-and-drop precision, while staying safely inside Electron 45, Chromium's ~16-context WebGL ceiling, and Varia's renderer trust boundary.

---

## 2. Concrete UX & Architecture Deliverables

### A. Unified Frameless Calm Pro OS Window Chrome

Eliminate the native OS title bar and redundant `.popout-header` row across all `varia-editor-*` and `varia-popout-*` windows so every Varia window speaks one visual language.

#### Main-process window configuration (`src/main/popout-windows.ts`, `src/main/index.ts`, `src/preload/index.ts`)
- In `PopoutWindows.open` (panel popouts, lines 186–190) and `PopoutWindows.openEditorPopout` (editor popouts, lines 201–205):
  - **Windows & Linux:** Pass `frame: false` (matching `openDialog` at line 225, keeping `resizable: true`, `minimizable: true`, `maximizable: true`, `fullscreenable: true`, `autoHideMenuBar: false`, `useContentSize: true`, and `childPreferences`).
  - **macOS (`darwin`):** Pass `titleBarStyle: 'hidden'` and `trafficLightPosition: windowControls().trafficLights` (`src/shared/theme/metrics.ts:164-166`).
  - Keep editor and panel popouts as independent top-level windows (no `setParentWindow`), preserving independent maximize, tiling, Aero Snap, and Alt+Tab across monitors.
- Replace dialog-only `varia:dialog-toggle-maximize` (or generalize alongside it) with a bounded trusted IPC `varia:popout-window-action`:
  - Strict zod schema: `{ name: string (anyPopoutWindowName || dialogWindowName), action: 'minimize' | 'toggleMaximize' | 'close' }`.
  - Handler delegates to `PopoutWindows.performWindowAction(name, action)` which enforces `dialogWindowKinds[kind].maximizable` for dialogs and allows `minimize` / `toggleMaximize` / `close` for tracked `panel` and `editor` popouts.
  - Emit lightweight `varia:popout-state` (`{ name, maximized, minimized, hidden }`) from Main on `maximize`, `unmaximize`, `minimize`, `restore`, `hide`, `show` so every popout's Maximize/Restore icon stays authoritative (including OS Aero Snap / shortcut maximize) and `LiveService` knows when a popout is minimized.
  - Track each popout's last normal (non-maximized, non-minimized) DIP bounds in `PopoutWindows` (`getNormalBounds()` on Windows/macOS; last normal bounds on Linux matching `src/main/window-state.ts`), exposed on `windowRects()` / close snapshot so Hot Exit restores maximized popouts with valid normal bounds.

#### Single-row merged top bar (`QueryPopoutWindow.tsx`, `PopoutFrame.tsx`, `EditorArea.tsx`, `styles.css`)
- Remove the separate `.query-popout-header` row from `QueryPopoutWindow.tsx:62-72` (generalized to `EditorPopoutWindow.tsx`) and merge all top-bar affordances into a single Calm Pro header row matching `--varia-documentTab` / `--varia-header` height:
  - **Left (macOS only):** Reserve `80 px` leading traffic-light inset (`padding-left: 80px`, matching `.dialog-titlebar[data-platform="darwin"]` in `styles.css:235`) on the top-left-most editor group's tab strip (or `PopoutFrame` tab strip).
  - **Center / Tab Strip:** The Dockview `.dv-tabs-and-actions-container` (editor popouts) or `.popout-tabs` (panel popouts) sits directly at `y = 0`.
    - Unused horizontal strip area (`.dv-tabs-container` background to the right of tabs, `.popout-header` spacer) carries `-webkit-app-region: drag` so users can drag the OS window directly by empty tab-strip space and double-click empty title/spacer area (or dedicated drag handle) to maximize/restore.
    - All interactive children (`.dv-tab`, `.popout-tab`, `.tab-close`, `.tab-pin`, `.query-shelf-more`, `.editor-group-actions button`, window controls) explicitly set `-webkit-app-region: no-drag`.
    - Preserve double-click empty strip to open a new query vs double-click OS drag region to maximize: designate a small trailing drag grip (also serving as the Wayland HTML5 `documentDrag` dock-back handle) or follow VS Code's rule where double-clicking the window-chrome spacer toggles maximize while `+` / `Ctrl+N` opens a new query in a popout.
  - **Right (pinned top-right corner cluster):** One compact `.popout-window-controls` cluster anchored at the window's top right (never duplicated across horizontal split panes, using the same top-right corner placement pattern as `GroupActions` at `EditorArea.tsx:419-428` or a fixed-width reserved slot on the top-right group):
    1. **Move Back into Main Window** button (`Icon name="window"`, `aria-label="Move window back into main window"`).
    2. **Wayland dock-back drag grip** (when `platform === 'linux'` or always available on the Move Back cluster) carrying `draggable` + `documentDrag.start(record.id, ...)` so Wayland users keep HTML5 drag-to-dock without a second header bar.
    3. **Windows/Linux themed window controls** (`-webkit-app-region: no-drag`, matching `.dialog-window-control` / `.dialog-window-close` in `styles.css:236-247`): Minimize (`chrome-minimize`), Maximize/Restore (`chrome-maximize` / `chrome-restore`), and Close (`close`, which docks tabs back into Main without prompting).
- On `PopoutFrame.tsx` (`varia-popout-*`), apply the exact same single-row frameless header: macOS traffic-light padding on the left, draggable `.popout-tabs` + flex `-webkit-app-region: drag` spacer in the middle, and **Move Back into Main Window** + Minimize / Maximize-Restore / Close on the right.

---

### B. Tactile Tear-Off & Cross-Window Tab Bar Drag-and-Drop Feedback

#### 1. Fix broken split-pane empty tab-strip drop (Root Cause Verified)
- **Exact root cause in Dockview 8.9.0 + `TabShelves`:**
  1. `TabShelves` (`src/renderer/src/editor-groups/TabShelves.tsx:70`) adds `.query-shelves` and `OVERFLOW_WRAP_TABS_CLASS` (`dv-tabs-container--wrap`) to `.dv-tabs-container`. `styles.css:1006-1007` expands `.dv-tabs-container` (`flex: 1 1 0`) across the entire header width and collapses `.dv-void-container` to `width: 0; flex: none;`.
  2. During a cross-group pointer drag (`dndStrategy="pointer"`), hovering over empty space in target group B's `.dv-tabs-container` runs `Tabs._reorder.handlePointerDragMove` -> `processDragOver` -> `_initAnimStateForExternalDrag()` -> `_makeTabDragAnimState()`, setting `this._animState.sourceIndex = -1` and painting Dockview's vertical blue insertion bar (`currentInsertionIndex` = end of strip).
  3. On pointer release, `Tabs._reorder.handlePointerDragEnd(e)` (`dockview-core/dist/package/main.esm.mjs:8539-8550`) gates commit on `this._animState.sourceIndex !== -1`! Because cross-group drags have `sourceIndex === -1`, `handlePointerDragEnd` silently discards the drop and calls `this.resetDragAnimation()`. Drops directly on an existing `.dv-tab` only worked because each tab has its own `tab.pointerDropTarget` (`tab.onDrop`, line 9858), whereas `.dv-void-container` was collapsed to `0 px`.
- **Fix:**
  - Extend `patchDockviewMultiWindow` in `electron.vite.config.ts` (and its fail-closed `generateBundle` marker assertion) so `handlePointerDragEnd(e)` commits when `this._animState && this._animState.currentInsertionIndex !== null && this.isPointInsideTabsList(e.clientX, e.clientY)` for **both** intra-group (`sourceIndex !== -1`) and cross-group (`sourceIndex === -1`) pointer drags—skipping only when the release target is directly inside a `.dv-tab` whose own `tab.pointerDropTarget` already handled the drop (guard via a per-drag `handledByTab` flag or `el.closest('.dv-tab')` check).
  - Verify `resolveTabDrop` handles `sourceIndex === -1` cleanly (at line 8566 `insertionIndex - 0` returns `insertionIndex`, and `index !== -1` never triggers the same-slot early return), and ensure `EditorAreaController.keepPinsFirst` (`EditorArea.tsx:1041-1055`) still enforces pinned-before-unpinned ordering after append.
  - Add a companion regression check in `tests/` (unit test on `patchDockviewMultiWindow`) and `scripts/editor-smoke.mjs` (split two groups, drag a tab into the empty space to the right of tabs in group 2, assert the tab appends to group 2).

#### 2. Cross-window tab-bar drop feedback & exact index insertion
- Currently `DockingGuides.refresh()` (`src/renderer/src/docking-guides.ts:306-350`) only draws the 9-cell body compass over `this.target.element` and `EditorAreaController.crossWindow.dropOnWindow` (`EditorArea.tsx:747-766`) drops at `position: 'center'` with no `index` when no compass cell is hit.
- Extend `DockingGuides` (`src/renderer/src/docking-guides.ts`) with a **tab-strip external drop mode**:
  - When `this.external` is true and `(this.point.x, this.point.y)` falls inside a candidate group's `.dv-tabs-and-actions-container` (checked before the body compass):
    - Suppress the 9-cell compass cells so they never obscure the tab bar.
    - Query visible tabs (`:scope > .dv-tab:not([data-tab-overflow])`) inside that group's `.dv-tabs-container` (handling both 1-row and multi-row `TabShelves` coordinates).
    - Compute the target `tabIndex` (`0..visibleTabs.length`) and insertion bar coordinates (`left`, `top`, `height`), clamping pinned vs unpinned shelf boundaries when single-tab pinned state is known.
    - Render a crisp `2 px` iris-accent insertion bar (`div.docking-tab-insertion`, using `var(--varia-focusBorder)`) + subtle tab-strip highlight (`data-external-tab-drop="true"` on the target `.dv-tabs-and-actions-container`).
  - Extend `ExternalDropResult` (`docking-guides.ts:6-10`) with optional `readonly tabDrop?: { readonly group: DockviewGroupPanel; readonly index: number }`.
  - In `EditorAreaController.crossWindow.dropOnWindow` (`EditorArea.tsx:747-766`) and the Wayland HTML5 `onDocDrop` handler (`EditorArea.tsx:799-812`), when `result.tabDrop` is present, pass `{ group: result.tabDrop.group, position: 'center', index: result.tabDrop.index }` to `moveIdsToPane` / `placeIdsInPane` (which already honors `drop.index` at `EditorArea.tsx:1449`).

#### 3. Floating tear-off drag indicator ("Open in New Window" ghost card)
- Because Chromium clips DOM overlays to their owning `BrowserWindow` viewport, a `position: fixed` element inside the source window cannot follow the cursor outside the window edge onto empty desktop or a second monitor.
- **Architecture:**
  - Add a single **pooled, non-focusable, click-through transparent ghost `BrowserWindow`** managed by Main (`src/main/drag-ghost.ts`, created lazily on first tear-off drag and reused via `showInactive()` / `hide()` rather than destroyed per drag—avoiding Electron 45's 500 ms `settledNativeTheme` teardown window and eliminating per-drag creation latency).
  - Window options: `frame: false`, `transparent: true`, `focusable: false`, `skipTaskbar: true`, `alwaysOnTop: true`, `hasShadow: false`, `resizable: false`, `movable: false`, `show: false`, `setIgnoreMouseEvents(true)`, strict `childPreferences` (`nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, `preload: undefined`), `content` rendered via static inline-free local bundle or minimal `app://varia/ghost` route / `setBounds` + IPC-updated payload (sanitized plain text title + validated `IconId`, max 120 chars, zero HTML injection).
  - Expose one bounded trusted IPC `varia:drag-ghost` (`{ action: 'show', x, y, title, icon, count?, theme } | { action: 'move', x, y } | { action: 'hide' }`) validated in `src/main/validation.ts`.
  - **State machine in `DockingGuides` (`docking-guides.ts`):**
    1. Drag inside source window -> ghost hidden; local tab reorder / 9-cell compass active.
    2. Pointer exits source window (`isOutsideViewport`) and `findTargetWindow` returns `undefined` (over empty desktop / another monitor) -> show/move ghost card anchored `(+14, +14)` DIPs from cursor showing tab icon, truncated title (or `"N tabs"` when dragging a whole group), and `"Open in New Window"` badge.
    3. Pointer enters another Varia window (`findTargetWindow` returns a target window) -> immediately `hide` the tear-off ghost as the target window's tab-bar insertion highlight or 9-cell docking compass lights up.
    4. `pointerup` / `pointercancel` / `Escape` / `blur` / renderer reset -> unconditionally `hide` the ghost.
  - **Wayland / Headless / Smoke fallback:** When `snap.wayland` or `isDegenerateWaylandRects` is true (global cursor/window placement unavailable), skip the OS ghost window and render an in-window edge-docked pill (`"Release outside window to open in new window"`) near the exit edge of the source window.

---

### C. Universal Tab Popout Support (SQL Workbench + SSIS Studio)

#### 1. SQL Workbench: All 29 `CustomDocumentKind` tabs
Every custom document kind registered in `src/renderer/src/documents.ts:66,82` (25 named directly + 4 `ssisDocumentKinds` from `src/shared/ssis/catalog.ts:252` = **29 total**) becomes a first-class popout tab:
- **Design & Schema:** `tableDesigner`, `databaseProperties`, `tableProperties`, `newDatabase`, `restoreDatabase`
- **SSIS Catalog (SQL Workbench):** `ssisFolder`, `ssisProject`, `ssisPackage`, `ssisEnvironment`, `ssisCatalogProperties`, `ssisOperations`, `ssisExecutePackage`
- **BigQuery:** `bigQueryProperties`, `bigQueryJobs`
- **Live Monitors & Search:** `activityMonitor`, `objectSearch`, `peek`
- **SQL Server Agent & Security (10 tabs):** `agentJobActivity`, `agentLogViewer`, `agentJob`, `agentAlert`, `agentOperator`, `agentOperators`, `agentSchedules`, `agentProxy`, `credential`, `agentOverview`
- **Documentation:** `help`, `releaseNotes`

**Required code changes:**
1. **Remove `isTextDocument` popout gates:**
   - `src/renderer/src/services/editor-groups.ts`: remove `!isTextDocument(document)` checks in `canPopOut` (lines 176–177), `moveToWindow` (line 200), and `moveGroupsFor` (lines 209–216).
   - `src/renderer/src/editor-groups/EditorArea.tsx`: remove `allTextDocuments` gate (lines 653–655) from `dragOverWindow` (line 740), `dropOnWindow` (line 752), `popOutIds` (line 1304), `moveToWindow` (line 1506), and `restore` (line 2066). Update `routeNewDocument` (line 927) so newly opened custom documents open in the active popout if triggered from a popout (or follow `pendingTargetGroup()`), while Object Explorer actions in Main continue targeting Main.
   - `src/renderer/src/contributions/editor.ts`: remove line 85 (`if (doc && !isTextDocument(doc)) return ...`) and generalize lines 86/89 messages from `"query"` to `"editor"`/`"tab"`.
   - `QueryPopoutWindow.tsx` -> `EditorPopoutWindow.tsx`: when the popout's active tab is a custom document (`!isTextDocument(activeTab)`), render a clean minimal footer showing document kind label / connection context (when applicable) instead of SQL query execution controls, and keep `record.title()` synced with `activeTab.dirty` + `activeTab.name`.
2. **Preserve `DocumentService.registerProvider` state across cross-window reparenting:**
   - Custom document views (`TableDesigner`, `DatabaseProperties`, `TableProperties`, `JobDocument`, `SsisProperties`, etc.) keep unsaved edits and loaded snapshots in renderer services keyed by `documentId`, while some local component effects register cleanup on unmount.
   - Audit every custom document component (`EditorArea.tsx:233-258`) to guarantee that unmounting a `DocumentPanel` from source Dockview and immediately remounting it in destination Dockview during `moveIdsToPane` / `popOutIds` NEVER calls `provider.dispose()` or clears dirty state (only `DocumentService.close` / `onDidClose` tears down provider state; transient unmount preserves it).
   - Call `windows.adopted()` (`src/renderer/src/core/windows.ts:60`) after every cross-window document move so `observeResize` / `observeIntersection` / PixiJS surfaces rebind to the new window immediately.
3. **Fix audited multi-window DOM, observer, chart, and live-visibility seams (verified in repo):**
   - Replace raw `new ResizeObserver(...)` with `observeResize(...)` (`core/windows.ts:80`):
     - `src/renderer/src/activity/ActivityMonitor.tsx:201,238`
     - `src/renderer/src/designer/DesignerGrid.tsx:67`
     - `src/renderer/src/ssis/RunHistory.tsx:135`
     - `src/renderer/src/search/SearchFilters.tsx:73`
   - Replace global `document.activeElement` / `document.querySelector` with `ownerDocument` / `windows.activeElement()` / cross-window lookup (`findInWindows`):
     - `src/renderer/src/activity/SessionDetails.tsx:28`
     - `src/renderer/src/agent/AgentOverviewService.ts:68`
     - `src/renderer/src/agent/JobStepsFlow.tsx:141,150`
     - `src/renderer/src/agent/SchedulesTimeline.tsx:123`
     - `src/renderer/src/ssis/RunHistory.tsx:119`
     - `src/renderer/src/ssis/SsisProperties.tsx:28,54,60`
     - `src/renderer/src/ssis/SsisReferences.tsx:85`
   - Fix `src/renderer/src/agent/FlowCanvas.ts:154` (remove duplicate global `document.addEventListener('visibilitychange', ...)` so only `this.ownerDocument` is tracked, and wire into the WebGL context budget below).
   - Fix `src/renderer/src/live/ChartView.ts:135,160,164`: bind `requestFrame`, `devicePixelRatio`, and `observeDevicePixelRatio` to `windowOf(root)` (rebound on `windows.onDidAdopt`) so popped-out Activity Monitor, Agent, and SSIS charts render on the popout's own vsync and monitor DPR instead of Main's.
   - **Per-popout `LiveOwner` visibility (`src/renderer/src/live/LiveService.ts:184-200`):** `documentOwner()` already sets `popout: poppedOut` via `EditorGroupService`. Wire Main's `varia:popout-state` (`minimized` / `hidden` per popout name) into `LiveService` so a popped-out Activity Monitor, Job Activity Monitor, SSIS Operations, or Agent Overview keeps sampling when Main is minimized **and** pauses its backend probes when its own popout window is minimized or hidden.

#### 2. SSIS Studio: OS Popout Windows for Designers, Scripts, Parameters, Env Matrix & Diff
Enable independent OS popout windows for all SSIS Studio tabbed documents in `src/renderer/src/ssis-studio/Shell.tsx`:
- `PackageDesignerTab` (`.dtsx` Control Flow, Data Flow, Event Handlers — panel `ssis-pkg-<id>`)
- `ScriptEditorTab` (`.cs` Monaco script editor — panel `ssis-script`, extended to per-script panel IDs `ssis-script-<sessionId>` or single-session ownership tracking)
- `ProjectParamsTab` (`ssis-params-<projectId>`)
- `EnvMatrixTab` (`ssis-env-matrix-<projectId>`)
- `SemanticDiffView` (`ssis-semantic-diff`)

**Architecture:**
1. **Unified `varia-editor-<uuid>` window host:** Reuse the exact same `varia-editor-<uuid>` naming, frameless Calm Pro chrome, `PopoutWindows` registry, `varia:window-rects`, `varia:popout-window-action`, `varia:popout-raise`, and `varia:popout-close` IPCs—tagged with `root.dataset.workspace = 'ssis-popout'` (deliberately NOT `data-workspace="ssis"` so `pixi-lifecycle.ts:24-28`'s `workspaceOf()` treats popped-out `.dtsx` canvases as independent surfaces that stay alive even when Main switches to SQL Workbench!).
2. **`SsisPopoutController` (`src/renderer/src/ssis-studio/SsisPopoutController.ts`):**
   - Parallel to `EditorAreaController` but scoped to SSIS Studio panels so SQL Workbench and SSIS Studio tabs cannot cross-contaminate each other's Dockview groups, while both share the unified frameless `PopoutChromeBar` and `DockingGuides` tear-off / tab-bar drop mechanics.
   - Each SSIS popout hosts a full Dockview instance (`SsisPopoutPane`) portaled into the child window (`preparePopoutDocument` + `workbench.attachWindow(child)`), supporting side-by-side `.dtsx` splits (e.g. parent + child package, or `.dtsx` beside `ScriptEditorTab` / `EnvMatrixTab` / `SemanticDiffView`) on a second monitor.
   - Closing an SSIS popout window via `×` / `Alt+F4` docks all of its SSIS tabs back into `SsisStudioShell` without prompting; closing an individual dirty `.dtsx` / `.cs` / `Project.params` tab runs the existing `closePackageGuarded` / dirty-document confirmation prompt.
   - Solution close (`workspace.kind === 'none'`) cleanly closes all open SSIS popout windows.
3. **Portal + State Preservation for `PackageDesignerTab` & PixiJS WebGL:**
   - Currently `PackageDesignerTab.tsx:181-195` holds `model`, `historyRef` (`ControlFlowHistory`), `subTab`, `selectedNodes`, `activeDataFlowId`, and camera state in local React state/refs. Moving a panel between Dockview instances unmounts and remounts the React component.
   - **Lift durable designer session state into a `PackageDesignerSessionStore`** (owned by `SsisStudioService`, keyed by `packageId`, disposed only when the package is explicitly closed or solution closes):
     - Holds `PackageDesignerModel`, `ControlFlowHistory` (undo/redo stacks), `graphMeta`, per-subtab `Camera` (`controlFlow`, `dataFlow`, `eventHandlers`), active `subTab`, `activeDataFlowId`, `selectedNodes`/`selectedConstraints`, and pending `.varia.json` layout timer.
     - Live execution telemetry (`nodeExecutionStatuses`, `pathRowCounts`), dirty tracking (`ssisStudio.registerDirtyDocument`), Data Viewers (`DataViewerPanel`), and Heat Map / Gantt metrics already live in `SsisStudioService` / Main.
   - When `PackageDesignerTab` mounts inside the child window's React portal:
     - `SsisCanvasEngine` (`src/renderer/src/ssis-studio/canvas/SsisCanvasEngine.ts:263-274`) initializes a brand-new PixiJS WebGL `Application` directly inside the child window's `ownerDocument` at `this.owner.devicePixelRatio || 1` and restores the preserved `Camera` immediately—zero stale WebGL context sharing across documents, zero lost undo history, zero disk reload.
     - Fix `src/renderer/src/ssis-studio/canvas/Minimap.tsx:64` to read `windowOf(canvas).devicePixelRatio || 1` instead of global `window.devicePixelRatio`.
     - Update `src/renderer/src/ssis-studio/canvas/canvas-registry.ts` so `getSsisCanvasController()` prefers the controller in `windows.active()` when multiple `.dtsx` packages are open across monitors, ensuring Ctrl+Z/Ctrl+S/Zoom/Delete always target the focused `.dtsx` window.
     - Child modals (`SsisEditorModal`, `ExpressionEditorModal`, `ConnectionManagerEditor`, `DeployModal`) already open via `DialogWindow` and return focus to `windows.active()` (`DialogWindow.tsx:225,309`); ensure `SsisEditorModal` / `WinFormsOverlay` triggered from a popped-out `.dtsx` focus back to that popout on close.

---

### D. Window Limits, Resource Benchmarking & WebGL Context Budgeting

#### 1. Window Limits & Benchmarking Protocol
Current hard limits in `src/shared/popouts.ts` and `src/shared/editor-groups.ts`:
- `popoutLimits.maxWindows`: `16` (`varia-popout-*`, though only 5 `popoutPaneIds` exist)
- `editorPopoutLimits.maxWindows`: `16` (`varia-editor-*`, mirrored in `editorGroupLimits.windows = 16`)
- `editorGroupLimits`: `groups = 16` per window, `maxTotalGroups = 64` across all windows, `nodes = 128`, `depth = 8`
- `dialogLimits.maxWindows`: `Object.keys(dialogWindowKinds).length * 2` (`22`, `perKind = 2`)

**Benchmarking before changing caps:**
- Add a repeatable Electron resource benchmark script (`scripts/bench-popouts.mjs`) measuring:
  1. Renderer + GPU + Main RSS / private working set at `0`, `4`, `8`, `16`, and `24` open popouts (mixing SQL queries, Activity Monitor with `ChartView`, Table Designer, and `.dtsx` `PackageDesignerTab` windows).
  2. `varia:window-rects` p50/p95 IPC round-trip latency during cross-window pointer drags at each window count.
  3. Frame-time stability (60 fps target / dropped frames) under Dark & Light themes and mixed DPI (`100%` + `150%` monitors) during resize, theme switch, and drag-over compass updates.
- **Unification policy:**
  - Share `editorPopoutLimits.maxWindows` across SQL Workbench + SSIS Studio `varia-editor-*` windows (keeping panel popouts `popoutLimits` separate or lowering panel cap to `8` since only 5 panel IDs exist).
  - Default target cap: keep `editorPopoutLimits.maxWindows = 16` unless benchmark gates (`< 35 MB` incremental RSS/window, `varia:window-rects` p95 `< 4 ms`, zero dropped frames during drag) justify raising to `24`. Any cap change updates `src/shared/popouts.ts`, `src/shared/editor-groups.ts`, and `tests/` in one commit.

#### 2. Chromium ~16-Context Per-Renderer WebGL Budget Manager
Because every `about:blank` popout runs in the main renderer process, **all** PixiJS canvases across Main and all popouts compete for Chromium's ~16-context per-renderer WebGL ceiling:
- `SsisCanvasEngine` (Control Flow, Data Flow, Event Handlers in `PackageDesignerTab`)
- `PlanCanvas` (SQL execution plans in `PlanDocument` and docked/popped-out Execution Plan pane)
- `FlowCanvas` (SQL Server Agent job flow in `JobStepsFlow`)

**Design (`WebGLContextBudget` in `src/renderer/src/core/pixi-lifecycle.ts`):**
- Maintain a process-wide registry of every PixiJS surface (`registerPixiSurface` extended with optional `suspend(): Promise<void> | void` and `restore(): Promise<void> | void` hooks alongside `pause()`/`resume()`).
- Enforce a conservative live-context ceiling (`MAX_LIVE_WEBGL_CONTEXTS = 10`, leaving >= 6 slots of headroom below Chromium's ~16 limit for DevTools, transient mount overlap during pop-out/dock-back, and `DataFlowView` sub-tab switches).
- **Eviction & Rehydration Policy:**
  1. Surfaces in a **minimized/hidden OS window**, an **inactive Dockview tab**, or a **hidden workspace layer** immediately call `pause()` (stopping tickers/rAF) and become eligible for LRU context eviction after a short idle grace (`2 s`) or immediately when a newly focused/visible surface needs a slot.
  2. On **eviction (`suspend`)**:
     - Snapshot the current canvas into a lightweight 2D `<canvas>` or static bitmap placeholder matching the current viewport dimensions (so an unfocused monitor window still shows the diagram visually instead of a blank box!).
     - Preserve `Camera` + scene state in memory.
     - Tear down PixiJS renderer textures and call `gl.getExtension('WEBGL_lose_context')?.loseContext()` + `app.destroy(true)` so Chromium frees the GPU context immediately.
  3. On **rehydration (`restore`)**:
     - Triggered automatically on pointer hover/enter, window `focus`/`restore`, `IntersectionObserver` becoming visible, or workspace switch back.
     - Acquires a slot from `WebGLContextBudget` (evicting the least-recently-focused inactive surface if at `MAX_LIVE_WEBGL_CONTEXTS`), re-initializes the PixiJS `Application` with the window's current `devicePixelRatio`, re-renders the current scene at the preserved `Camera`, and swaps out the 2D snapshot placeholder seamlessly.
  4. Never evict the currently focused window's visible active canvas; if a user visibly displays `> 10` simultaneous non-minimized PixiJS canvases across multiple monitors, keep the 10 most recently interacted-with canvases live on WebGL and keep the remaining unfocused ones showing their crisp 2D snapshot until hovered/clicked (updating their 2D snapshot on live execution ticks at a throttled `2 Hz` if actively running!).

#### 3. Hot Exit / Reload Persistence & Disconnected-Monitor Recovery
- **SQL Workbench (`EditorGroupsLayout.windows` in `src/shared/editor-groups.ts`):**
  - Extend `EditorPopoutWindow` schema with optional `maximized?: boolean` (keeping `bounds` as the normal non-maximized DIP rectangle so un-maximizing restores cleanly, matching `src/main/window-state.ts`).
  - Persist text-document popouts as today; ephemeral custom documents (Activity Monitor, Table Designer, etc.) remain excluded from Hot Exit (`place(id) === undefined`), so `remapEditorGroups` naturally omits windows that held only ephemeral custom tabs while preserving any co-located SQL tabs.
  - On restore (`EditorAreaController.restore`), every saved window is checked against current displays via `onDisplay(bounds, workAreas, editorPopoutLimits)` (`src/main/popout-windows.ts:54-60`); any window whose monitor was disconnected is refused by Main and its tabs dock directly back into Main Window before `reconcile()`.
- **SSIS Studio (`ssis-workspace-layout.json` / workspace state):**
  - Persist open SSIS popout windows (`id`, panel descriptors `{ kind, packageId | projectId | scriptPath }`, Dockview split layout, normal DIP `bounds`, and `maximized` flag) per solution/workspace.
  - On solution reopen / `View › Reload Window`, validate each saved SSIS popout via `onDisplay` and dock panels back into `SsisStudioShell` automatically if a monitor was unplugged or geometry is invalid.

---

## 3. Phased PR Breakdown & Verification Plan

### Conflict-Free PR Sequence

| PR | Scope | Key Files Touched | Verification |
| --- | --- | --- | --- |
| **W1** | **DnD Precision & Tear-Off Feedback:** Fix split-pane empty tab-strip drop (`patchDockviewMultiWindow`), cross-window tab-bar insertion highlight & index placement (`DockingGuides`, `EditorArea.tsx`), and pooled floating tear-off ghost (`src/main/drag-ghost.ts`, `varia:drag-ghost` IPC + Wayland fallback). | `electron.vite.config.ts`, `src/renderer/src/docking-guides.ts`, `src/renderer/src/editor-groups/EditorArea.tsx`, `src/main/drag-ghost.ts`, `src/main/index.ts`, `src/main/validation.ts`, `src/preload/index.ts`, `src/renderer/src/styles.css` | Vitest (`docking-guides`, `patchDockviewMultiWindow`, zod schema); `scripts/editor-smoke.mjs` & `scripts/query-popout-smoke.mjs` verifying split-pane empty-strip append, cross-window tab-bar drop index, and ghost show/hide lifecycle. |
| **W2** | **Unified Frameless Calm Pro Chrome:** Switch `varia-editor-*` and `varia-popout-*` to `frame: false` (Win/Linux) / `titleBarStyle: 'hidden'` (macOS); merge top bar (drag region, Dockview/panel tabs, Move Back button, Wayland drag grip, Min/Max/Close controls); add `varia:popout-window-action` & `varia:popout-state` IPCs and `normalBounds` tracking. | `src/main/popout-windows.ts`, `src/main/index.ts`, `src/preload/index.ts`, `src/shared/popouts.ts`, `src/shared/editor-groups.ts`, `src/renderer/src/editor-groups/QueryPopoutWindow.tsx`, `src/renderer/src/popouts/PopoutFrame.tsx`, `src/renderer/src/editor-groups/EditorArea.tsx`, `src/renderer/src/styles.css` | Vitest (`popout-windows.test.ts`, `editor-groups.test.ts`); `scripts/popout-smoke.mjs` & `scripts/query-popout-smoke.mjs` verifying single-row chrome height, maximize/restore/minimize round-trip, `normalBounds` persistence, and zero 3-row header stacking. |
| **W3** | **Universal SQL Workbench Popouts & Limits Benchmark:** Remove `isTextDocument` popout gates for all 29 `CustomDocumentKind` tabs; fix audited `ResizeObserver`/`ownerDocument`/`ChartView`/`FlowCanvas` seams; preserve provider state on move; wire per-popout minimize visibility into `LiveService`; run `scripts/bench-popouts.mjs` to lock limits. | `src/renderer/src/services/editor-groups.ts`, `src/renderer/src/editor-groups/EditorArea.tsx`, `src/renderer/src/contributions/editor.ts`, `src/renderer/src/live/LiveService.ts`, `src/renderer/src/live/ChartView.ts`, `src/renderer/src/activity/*`, `src/renderer/src/agent/*`, `src/renderer/src/designer/DesignerGrid.tsx`, `src/renderer/src/ssis/*`, `src/renderer/src/search/SearchFilters.tsx`, `scripts/bench-popouts.mjs` | Vitest (`editor-groups`, `live-service`, `chart-view`); `scripts/query-popout-smoke.mjs` popping out & docking back Table Designer, Activity Monitor, Agent Job Activity, SSIS Operations, Help, and Search Objects; benchmark report recorded in PR description. |
| **W4** | **SSIS Studio OS Popouts & WebGL Context Budget:** Lift `PackageDesignerModel` + `ControlFlowHistory` + `Camera` into `PackageDesignerSessionStore`; add `SsisPopoutController` + portal host for `.dtsx`, `.cs`, `Project.params`, `EnvMatrix`, `SemanticDiff`; fix `Minimap.tsx` DPR and `canvas-registry.ts` active-window routing; implement `WebGLContextBudget` LRU eviction/2D snapshot/rehydration in `pixi-lifecycle.ts`; persist SSIS popout layouts with `onDisplay`. | `src/renderer/src/core/pixi-lifecycle.ts`, `src/renderer/src/ssis-studio/Shell.tsx`, `src/renderer/src/ssis-studio/SsisPopoutController.ts`, `src/renderer/src/ssis-studio/canvas/PackageDesignerTab.tsx`, `src/renderer/src/ssis-studio/canvas/SsisCanvasEngine.ts`, `src/renderer/src/ssis-studio/canvas/Minimap.tsx`, `src/renderer/src/ssis-studio/canvas/canvas-registry.ts`, `src/renderer/src/plans/PlanCanvas.ts`, `src/renderer/src/agent/FlowCanvas.ts` | Vitest (`pixi-lifecycle` LRU eviction/rehydration at 12+ surfaces, `SsisPopoutController` layout persistence & `onDisplay` fallback); `scripts/ssis-studio-smoke.mjs` popping out `.dtsx` + `.cs` + `EnvMatrix`, preserving undo/dirty state across pop-out/dock-back, and surviving 12+ canvases without `webglcontextlost`. |
| **W5** | **End-to-End Smoke, Visual Polish & Docs:** Full cross-platform smoke pass (Windows + `npm run test:smoke:wsl -- popout query-popout editor ssis-studio`), `1920×1080` Dark & Light multi-window screenshots, update `docs/popout-windows.md`, `docs/editor-groups.md`, Getting Started guides (`src/shared/help/catalog.ts`), and `CHANGELOG.md`, and remove `docs/universal-popout-windows-plan.md`. | `scripts/popout-smoke.mjs`, `scripts/query-popout-smoke.mjs`, `scripts/editor-smoke.mjs`, `scripts/ssis-studio-smoke.mjs`, `docs/popout-windows.md`, `docs/editor-groups.md`, `src/shared/help/`, `CHANGELOG.md` | Full `npm run check`, `npm run test:smoke`, `npm run test:smoke:wsl`, and visual sign-off on `1920×1080` Dark/Light multi-window captures. |

### Risk Register

| Risk | Impact | Mitigation |
| --- | --- | --- |
| **Electron 45 `settledNativeTheme` crash on child teardown** (`PopoutWindows.settled`, `teardownMs = 500`) | Switching theme while a popout or tear-off ghost closes crashes the main process. | Pool and hide/reuse the single tear-off ghost `BrowserWindow` (never destroy per drag); ensure all `varia-editor-*` and `varia-popout-*` windows remain adopted by `PopoutWindows` so every `'closed'` updates `quietUntil`. |
| **Windows/Linux frameless maximize, resize borders & Aero Snap** | `frame: false` can lose resize hit-testing, cover the taskbar on maximize, or break Win+Arrow / edge Aero Snap if `-webkit-app-region: drag` overlaps resize edges or `resizable`/`maximizable` flags mismatch. | Keep a `4 px` inset non-drag margin around frameless window edges (or Electron's native frameless resize borders with `resizable: true, maximizable: true`); verify Win+Left/Right/Up snap, taskbar clearance, mixed-DPI `setBounds` correction (matching `src/main/index.ts:867-870`), and Linux WM maximize bounds tracking (`window-state.ts` pattern) via `test:smoke:wsl`. |
| **macOS traffic lights & tab-strip collision** | First tab or close button overlaps macOS red/yellow/green traffic lights when `titleBarStyle: 'hidden'`. | Apply `trafficLightPosition: windowControls().trafficLights` (`metrics.ts:166`) and reserve `80 px` left padding on the top-left-most tab strip only (`.popout-window[data-platform="darwin"]`), clearing it when the window enters macOS fullscreen. |
| **Linux Wayland missing global screen coordinates** | `BrowserWindow.getBounds()` reports `(0, 0)` and cursor screen coordinates are unavailable, breaking coordinate-based cross-window drop and OS ghost positioning. | Keep `snap.wayland` + `isDegenerateWaylandRects` detection (`docking-guides.ts:27-30`); preserve the HTML5 `documentDrag` dock-back grip inside the merged top bar, fall back to in-window tear-off edge pill, and let the compositor place torn-off windows safely. |
| **Chromium ~16-context per-renderer WebGL ceiling** | Opening multiple `.dtsx` packages + SQL execution plans + Agent flows across monitors triggers `webglcontextlost` and black canvases. | Enforce `MAX_LIVE_WEBGL_CONTEXTS = 10` in `WebGLContextBudget` (`pixi-lifecycle.ts`), capturing 2D canvas snapshots before `WEBGL_lose_context` + `app.destroy(true)` and rehydrating transparently on focus/visibility. |
| **Hot Exit disconnected-monitor & DPI-change recovery** | Restored popouts open off-screen or mis-sized after undocking a laptop or changing monitor scaling. | Persist normal (non-maximized) DIP bounds + `maximized` boolean; validate every restored popout through `onDisplay()` (`src/main/popout-windows.ts:54-60`), docking refused windows back into Main automatically with zero lost tabs. |
| **Custom document / SSIS designer state loss on reparent** | Moving an unsaved Table Designer, Properties tab, or `.dtsx` package across windows unmounts the source React tree and could discard unsaved edits or undo stacks. | Keep all dirty/draft/undo state in renderer services (`DocumentService` providers and `PackageDesignerSessionStore`) outside Dockview panel mount lifetime; add round-trip pop-out -> edit -> dock-back -> undo smoke assertions. |
| **Renderer trust boundary regression** | New `varia:popout-window-action` or `varia:drag-ghost` IPCs or pooled ghost window could widen attack surface. | Keep `childPreferences` (`preload: undefined`, `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webviewTag: false`) on every child and ghost window; validate every IPC argument with strict zod schemas in `src/main/validation.ts` and enforce `trusted()` main-frame sender verification. |
