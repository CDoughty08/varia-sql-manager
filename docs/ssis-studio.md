# SSIS Studio

SSIS Studio is a dedicated workspace inside Varia SQL Manager for authoring, scripting, packaging, deploying, and locally running SQL Server Integration Services (SSIS) solutions without Visual Studio or VSTA.

- **Cross-platform authoring, packaging & `.NET` execution (Windows, Linux, macOS):** Open or create `.sln`, `.slnx`, `.dtproj`, and standalone `.dtsx` files (even packages containing Windows-only custom components open and save losslessly — never failing to load like SSDT), design Control Flow and Data Flow graphs on a GPU canvas, trace interactive Column Lineage and propagate downstream schema changes in one click, inspect target readiness in the **Portability Drawer** (`PORT000`–`PORT017`), run packages natively on Windows, macOS, Linux, or Docker via **`Varia.Ssis.Engine` / `Varia.Ssis.Runner` (`varia-ssis-run`)** with native Live Data Viewers and pure-IL `.varia-ssis-pkg.zip` plugin bundles, reuse Linked Shared Scripts and Cross-Project Blueprints from the Solution Library Toolbox, search across entire solutions, run offline Best-Practices Linting (`SSIS001`–`SSIS012`), compare packages with Semantic SSIS Git & Pull Request Diff, compare live `SSISDB` Environment Matrices across servers, edit `Project.params`, scoped variables, expressions, Connection Managers, and externalized C# scripts, build deterministic `.ispac` archives, and deploy to or import from `SSISDB`.
- **Windows native execution, Opt-In Remote Windows Host & Hybrid Split:** On Windows with a local SQL Server Integration Services runtime (`15.0` / `16.0` / `17.0` for SQL Server 2019–2025), Varia's isolated `.NET Framework 4.8` x64 sidecar (`Varia.SsisHost`) provides full `ManagedDTS` metadata validation (`ReinitializeMetaData`), on-demand COM **Validate Package**, dynamic **Installed Extensions** Toolbox discovery with runtime-extracted component icons, classic WinForms `IDtsTaskUI` / `IDtsComponentUI` hosting, local package execution with Pause-at-Start debugging, Live Data Viewers on `GridView`, and sub-50 ms Execution Performance Heat Maps & Parallel Container Gantt Timelines. On macOS, Linux, or SSIS-less Windows workstations, pair an opt-in Windows **`VariaRemoteHostService`** ([remote-ssis-host.md](remote-ssis-host.md)) over TLS 1.3 mTLS or an OS-`ssh` loopback tunnel to unlock 100% native Windows execution, Tier 1/2 remote custom extension editing, and **Task-Level Hybrid Split Execution**.

Enable or hide the workspace switcher in **Tools › Options › SQL Server Integration Services › General** (**SSIS Studio** › **Enable SSIS Studio workspace**, `ssisStudio.enabled`, on by default).

---

## Lossless Workspace Switcher

The title bar hosts a segmented switcher between **SQL Workbench** and **SSIS Studio** (shortcut **Ctrl+Shift+W**, **⌘⇧W** on macOS; command **Switch Workspace**). While packages run, a spinner replaces the SSIS Studio icon there, and the tab's tooltip says how many; each running package's own tab has a spinner too.
The left and right arrow keys move between its two tabs and stay on them. The title bar keeps its layout in both workspaces:
in SSIS Studio the **Query** menu, which has nothing to act on, is dimmed on Windows and Linux; the macOS menu bar leaves it out. While SSIS Studio is shown and any query runs, also one in its own window, the dot on the
**SQL Workbench** tab is a spinning ring; once a query in SQL Workbench itself has finished, it takes the accent color until you open SQL Workbench.
A run that still waits for your answer to its own prompt has sent nothing, so the tab does not show it as running or finished.
On Windows and Linux, a title bar too narrow for everything, as in a small window zoomed in, first drops the toolbar buttons Activity Monitor and
Save All, then Save and Open, and then shortens the tabs to **SQL** and **SSIS**. In the narrowest title bar the rest of the toolbar
goes too (Connect and New Query, or SSIS Studio's Connect to Server and Options), and then Varia's icon and the connection count. The tabs keep their marks, so you still see that a query or a package runs, and the menus keep every one of these
commands. On macOS, whose menus are outside the window, the document's name goes first, then the same buttons and the ends of the tabs' names;
the rest stays. With SSIS Studio turned off there are no tabs, so the toolbar keeps its buttons in a narrower title bar.

Switching workspaces never destroys your work in either view:

- All live SQL Server and BigQuery connections, open query tabs, unsaved edits, in-memory result grids, popped-out windows, and `SSISDB` Operations monitors remain active while you work in SSIS Studio.
- Live data in selected SQL editor tabs and execution plans refreshes at the background interval when
  docked. A visible plan in a query window keeps its usual interval even if you minimize the main window. Hidden
  tabs and minimized windows follow your [hidden-view settings](live.md#hidden-views). Hidden result
  grids and inactive canvases pause drawing.
- Loading a saved SSIS Studio layout keeps the selected tab in each window. If **Search** shares a
  window with **Variables**, opening Search explicitly brings it to the front.

---

## Start Surface & Solution Explorer

When no solution is open, **SSIS Studio** opens on the **Start Page** with four entry actions, your pinned and recent workspaces, and **Local Toolchain & Runtime Readiness** cards. The cards say what each part is for; Varia does not look for the .NET SDK or the SSIS runtime at this point, so neither shows as ready. The actions reflow into two columns or a single column as you narrow the editor pane.

- **Open Solution / Project:** Open a Visual Studio `.sln`, `.slnx`, or `.dtproj` file.
- **New SSIS Project:** Create a new solution or add a Project/Package Deployment Model `.dtproj` to the open solution with Clean-Git defaults.
- **Import from SSISDB / .ispac:** Stream a deployed project from a live SQL Server connection or unpack a local `.ispac` archive into a Clean-Git workspace.
- **Open Standalone .dtsx:** Inspect, edit, trace column lineage, or run a single package without creating a solution.

### Multi-Solution Workspaces, Root Coloring & Favorites

SSIS Studio lets you open multiple solutions, standalone projects, or `.dtsx` packages simultaneously side by side:

- **Multi-root Solution Explorer:** Opening a second solution via **Open Another Solution / Project…** (or from **Favorites** / **Recent**) adds it as a sibling root in Solution Explorer without closing existing workspaces or tabs. Sticky headers keep the scrolled-out solution root visible while navigating deep trees, and closing one solution tears down only its own tabs, runs, and connections while leaving sibling solutions untouched.
- **Root-level color & alias:** Right-click any solution root (or favorite) and choose **Set Color and Alias…** (or click the **Color & Alias…** button on Solution Overview) to assign a friendly display alias (up to 64 characters) and a WCAG contrast-adjusted accent color from the shared palette or custom color picker. The root color and alias automatically flow to the Solution Explorer root stripe, every document tab belonging to that solution, multi-solution tab subtitles, and the SSIS status bar.
- **Favorites pinned band:** Star any open or recent solution (**Add to Favorites** / **Remove from Favorites**) to pin it to the collapsible **Favorites** band at the top of Solution Explorer and the **Favorite Solutions** section of the Start Page. Clicking a favorite opens it additively or focuses it if already open, and favorited items are protected from accidental removal from Recent history. Use the **Open Favorite Solution…** command in the Command Palette for quick keyboard switching.

### Multi-Project Solutions, Load/Unload & Non-Blocking Encrypted Vault

Solution Explorer supports multi-project `.sln` and `.slnx` files with per-project **Load** / **Unload**, **Startup Project** selection, live tree filtering, natural case-insensitive alphabetical ordering for projects, packages, connection managers, scripts, layouts, and blueprints (without rewriting `.sln` / `.dtproj` file order on disk), and full SSDT-aligned right-click context menus:

- **Folder & item context menus:** Right-click **SSIS Packages** for **New SSIS Package…**, **Add Existing Package…**, **Import from SSISDB / .ispac…**, **Refresh**, **Compare with Git HEAD / Branch / PR…**, and **Expand / Collapse**; right-click any package for **Open**, **Variables**, **Rename…**, **Duplicate**, **Delete…** (with confirmation), and **Set as Entry Point**; right-click **Connection Managers** or individual connections for **New Connection Manager…**, **Edit…**, **Test Connection**, **Open in SQL Workbench**, **Find All References**, and **Delete…**; right-click a script to **Open** it, or a project's own script to **Find All References** to the task or component it belongs to; right-click a blueprint to **Insert…** it into the open canvas, **Check for Blueprint Updates…** or **Delete…** it (with confirmation); right-click `Project.params` to open it directly. The row a menu belongs to is outlined while the menu is open.
- **Keyboard:** The arrow keys, **Home** and **End** move the focus and select the row, so **Properties** follows; a held key selects the row it stops on. **Enter** opens, and **Shift+F10** opens the row's menu.

- **Non-blocking encrypted unlock:** When a solution contains password-protected projects (`EncryptSensitiveWithPassword` or `EncryptAllWithPassword`, supporting both 3DES-CBC and AES-256-CBC), Varia attempts silent auto-unlock from the OS credential store first. Any project still needing a password opens inline in a **Locked** state without blocking the rest of the solution or chaining modal popups.
- **OS-encrypted Password Vault:** Clicking **Unlock Project…** lets you unlock one project (and optionally try the same password against other locked projects) and save it in Varia's OS-encrypted vault (`Manage Saved SSIS Passwords…`). Passwords are encrypted via Electron `safeStorage` and sealed to the project's canonical path and GUID/key; plaintext passwords never reach disk or the renderer UI. A rejected password stays in the field, selected, so you can type it again at once.
- **External sibling projects:** If a `.sln` references a `.dtproj` outside the solution directory, Varia asks for explicit authorization before registering that folder, and opens it in Restricted Mode until you trust it.
- **Fast large-project loading & multi-solution Hot Exit v5 restore:** Opening or reopening large solutions (hundreds of `.dtsx` packages) scans package headers and connection managers in parallel with a hardened single-pass streaming XML reader—deferring full package DOM parsing until you open a package—and defers Hot-Exit restoration until after Varia's first frame paints while displaying an inline **Restoring…** banner. Hot Exit (`session.json` v5, [hot-exit.md](hot-exit.md)) restores up to 12 open SSIS solutions/projects/standalone packages and up to 64 open/pinned/split SSIS document tabs (including split editor groups and OS popouts) across restarts and `View › Reload Window`, never writing `.dtsx` XML blobs or secrets to disk. With **Restore open queries on startup** off, only pinned SSIS tabs and their owning solutions persist; missing solutions or locked encrypted `.dtproj` projects are skipped cleanly with a single non-blocking notice.

### Unified Workbench Tabs, Outer Dock Layout & OS Popout Windows

SSIS Studio runs on the same two-layer dock and editor-group engine as SQL Workbench while keeping its layout (`ssis-layouts.json`) and documents strictly isolated:

- **Outer tool panes & layout management:** `Solution Explorer`, `Variables`, `Find in Solution`, `Properties`, and `Column Lineage` live in SSIS Studio's outer dock shell with SSMS-style docking guides, `⋯` pane menus, **Save / Load / Reset Window Layout**, and OS popout windows — completely separated from the center document area so dragging a `.dtsx` or `.cs` tab can never trap it in Solution Explorer. On fresh layouts and **Reset Window Layout** (when the window is at least 860 px wide), `Properties` docks on the right edge at 332 px while `Column Lineage` tabs beside it when opened; existing saved layouts are left unchanged.
- **Unified document tab shelves & splits:** `.dtsx` packages, multiple concurrent `.cs` script editors, `Project.params`, `Env Matrix`, `Connection Managers`, `Solution Overview`, and `Semantic Diff` tabs all share Varia's `TabShelves` (pinned/unpinned shelves, Ctrl+scroll stack height, overflow popover, right-click tab menus, `Ctrl+W` / `Ctrl+1–9` / `Ctrl+\` shortcuts), always keep the tab bar and `×` close button visible down to the last tab (revealing the Start Page / solution watermark at 0 tabs), and preserve Control Flow/Data Flow undo stacks, cameras, C# Monaco models, staged secrets, and diff state across tab switches, splits, and OS popouts.
- **Popout windows & shared WebGL budget:** Drag any SSIS tab or tool pane into its own OS window (or use **Move into New Window**) to keep `.dtsx` designers or `.cs` scripts live on a second monitor even while the main window switches to SQL Workbench. All PixiJS canvases across SSIS Studio and SQL Workbench share `PixiCanvasHost`'s `WebGLContextBudget` (`MAX_LIVE_WEBGL_CONTEXTS = 10`), releasing inactive sub-tabs and hidden workspace layers to crisp 2D snapshots with zero context-loss crashes.

---

## Workspace Trust (Restricted vs. Trusted Mode)

Every newly opened solution, project, or standalone package starts in **Restricted (Untrusted) Mode** so you can safely inspect untrusted Git repositories.

| Capability | Restricted Mode | Trusted Mode |
| --- | --- | --- |
| Open `.sln` / `.dtproj` / `.dtsx`, browse Solution Explorer | Allowed | Allowed |
| View Control Flow, Data Flow, Column Lineage & Event Handlers | Allowed | Allowed |
| View & edit XML properties, `Project.params`, variables & expressions | Allowed | Allowed |
| Solution-Wide Search, Find All References & Offline Linter (`SSIS001`–`SSIS012`) | Allowed | Allowed |
| Dynamic Portability Analysis (`PORT000`–`PORT017`), `PEReader` IL Scan & Tier A → B Diff Preview | Allowed | Allowed |
| Semantic SSIS Diff (Offline Local File mode) | Allowed | Allowed |
| Semantic SSIS Git Diff (Working Tree, Branch vs. Branch, GitHub/GHE PR Link) | Blocked | Allowed |
| C# IntelliSense & compiler diagnostics (`AdhocWorkspace`, allowlisted refs) | Allowed | Allowed |
| Build C# scripts (`dotnet restore` / `dotnet build`) & Apply Tier A → B Migration | Blocked | Allowed |
| Test Connection (prevents outbound NTLM/SSRF/COM probes) | Blocked | Allowed |
| Metadata Refresh (`ReinitializeMetaData` / `sp_describe_first_result_set`) | Blocked | Allowed |
| Build `.ispac`, Package Deployment export, `SSISDB` Deploy & Direct Env Matrix Sync | Blocked | Allowed |
| Local (`.NET` / Windows), Remote Windows & Hybrid Execution, Data Viewers, Validate & WinForms | Blocked | Allowed |
| Install/Pin `.varia-ssis-pkg.zip` Plugins, Load Plugin DLLs & Probe `externalTools` | Blocked (static view only) | Allowed |

Trust is stored per **exact canonical folder path** and is never inherited by parent folders or newly referenced external sibling projects. Solution Explorer's notice and the status bar say when a folder is in Restricted Mode, and both offer **Trust Folder**; in a narrow window the status bar shortens the solution's name (its tooltip has it whole), not the trust state; Solution Overview shows it in its **Workspace Trust** tile. With several solutions open, each untrusted one also has a warning button on its row. Click **Trust Folder** (or **Revoke Folder Trust** from Solution Explorer's context menu) to change trust at any time. Trusting always asks first, naming the folder, with **Cancel** as the default answer. Once a folder is trusted, connection tests that were refused in Restricted Mode show as untested again.

---

## Clean Git Mode vs. Mixed-Team Mode

SSDT embeds volatile layout coordinates (`<DTS:DesignTimeProperties>`) and compiled script binary blobs inside `.dtsx` XML, producing noisy merge conflicts. SSIS Studio separates logical XML from presentation and build outputs:

- **Canonical deterministic `.dtsx` XML:** Saving logical changes emits stable, canonical XML while losslessly preserving unknown third-party `<DTS:ObjectData>` payloads and `DTSID`s.
- **Layout sidecars (`.varia/<Package>.dtsx.varia.json`):** Node positions, container collapse state, viewport camera, annotations, and script source pointers live in `.varia/*.varia.json`. On first open of an existing SSDT package, Varia seeds the initial layout once from `<DTS:DesignTimeProperties>`, translating nested SSDT container-relative coordinates (including child-before-parent layouts, `<GroupLayout>`, collapsed `PanelSize`, Event Handlers, container-scoped annotations, and vertical Data Flows) to clean, non-overlapping Varia canvas geometry.
- **Clean Git Mode (default):** Strips `<DTS:DesignTimeProperties>` on save and keeps compiled script binaries out of source `.dtsx` (injecting them only into `bin/` outputs during build). Panning, zooming, auto-layout, or moving cards updates `.varia.json` without marking `.dtsx` dirty.
- **Mixed-Team compatibility:** When working alongside teammates who still open packages in Visual Studio / SSDT, packages seeded from `<DTS:DesignTimeProperties>` preserve their SSDT design-time layout cleanly without clobbering teammates' diagrams.

---

## Visual Designers: Control Flow, Data Flow, Column Lineage & Event Handlers

Opening a `.dtsx` package launches a hardware-accelerated PixiJS designer with three sub-tabs:

- **Control Flow:** Collapsible Sequence, For Loop, and Foreach Loop containers, precedence constraints (`Success`, `Failure`, `Completion`, `fx` expression badges, `AND` / `OR` evaluation), categorized SSIS Toolbox (drag-and-drop or double-click insertion, and a filter over the names, descriptions and categories it shows), `<canvas>` minimap, `Ctrl+Click` multi-select, Undo/Redo (`Ctrl+Z` / `Ctrl+Y` or `Ctrl+Shift+Z`, `⌘Z` / `⌘⇧Z` on macOS), Save (`Ctrl+S` / `⌘S`), Edit (`Enter`), Edit Script (`F7`), Rename (`F2`), Delete (`Delete` / `Backspace`), Cancel drag or clear selection (`Escape`), Run / Stop package (`F5` / `Shift+F5`), Zoom to Fit (`Ctrl+Shift+0`), Reset Zoom 100% (`Ctrl+Alt+0`), the next or previous task (`Alt+Down` / `Alt+Up`), Arrow / `Shift+Arrow` node nudging, which selects the first task when nothing is selected and moves it only on the next press (customizable under the **SSIS Canvas** shortcut scope), Auto-Layout, and an inline Selection Bar. A new or inserted item is selected and brought into view if it lands out of sight. An item dropped or dragged onto another takes the nearest free spot, here and in a Data Flow, and the rest of the diagram stays where it is, also what a dragged item leaves behind. Only a container that has to grow around a dropped item moves the items it would then cover: each goes to a free spot nearby, or is pushed on in its column. While you drag, the container that will take the item is marked, for a new item from the Toolbox as for one on the canvas. Connecting or deleting items leaves the others where they are too, also before the package has a saved layout; only **Auto-Arrange** lays the diagram out again. A precedence constraint cannot cross a container border, so moving an item into or out of a container removes its constraints to the items it leaves behind; a message says how many and offers **Undo** until the next change. Collapsing and expanding a container leaves it where it is, also after you moved it while it was collapsed, and brings back the same picture, and what you place below or beside a collapsed container is still below or beside it when you expand it. Right-clicking the background clears the selection and opens the canvas menu. **Zoom to Fit** keeps the content clear of the zoom buttons, where that costs little size, and of the minimap, which hides on a canvas too small for it; its toolbar toggle is then disabled and says why. A fitted diagram stays fitted when its pane changes size, for example after **Split Right**, until you pan, zoom or change it. When a pane opens over a diagram, it moves just enough to keep in view what was in view of the running tasks, or else of the selected items. In a Data Flow without a selection these are the components beside an attached Data Viewer and the row count between them, or else, while the package runs, all components and row counts. Where moving is not enough it zooms out, as far as names can still be read, and it gives you your view back when the pane closes. A fitted diagram is fitted again first, and moves only if the lower canvas cuts off what you follow. Starting a run that opens the output also brings the first running task into view once. An empty canvas is shown at 100%, so the first item is readable at any size. **Reset Zoom** also brings the diagram back when it is out of sight. The Selection Bar is always one row: in a narrow canvas its actions move into **More actions**.
- **Data Flow & Interactive Column Lineage:** Renders Sources, Transforms, Destinations, and Data vs. Error Output paths. Click any column in the **Column Lineage Inspector** to highlight its full upstream origin and downstream hops across the canvas — tracking renames, Derived Column expressions, Data Conversion type casts, error branches, and diagnostics (`CYCLE_DETECTED`, `BROKEN_LINEAGE_ID`, `DANGLING_PROPERTY_LINEAGE_ID`, `MISSING_EXTERNAL_COLUMN`). The inspector says when the Data Flow is still loading or could not be loaded.
- **Explicit Metadata Refresh & One-Click Downstream Schema Propagation:** Never runs automatically on open. In Trusted Mode, click **Refresh Metadata** on a Data Flow task to invoke `Varia.SsisHost` `ReinitializeMetaData` on Windows, or cross-platform constant parameterized `sp_describe_first_result_set` / Flat File column inference. Whenever refreshed source or transform output columns change, the **Column Lineage Inspector** surfaces a *"N downstream schema changes detected — Review & Propagate"* banner that opens the **Schema Propagation** drawer:
  - Computes a pure in-memory topological propagation plan across `lineageId` hops (cycle-safe, with specialized rules for Pass-Through transforms, `Union All`, `Merge Join`, `Aggregate` / `Pivot` / `Unpivot`, `Data Conversion`, `Lookup`, `Script Component` rebuild warnings, Destination `ExternalMetadataColumn` drift, type-narrowing warnings, and breaking column removals that are flagged rather than silently deleted).
  - Applies selected hops as a **single undoable `DataFlowHistory` transaction** (`Ctrl+Z` / `Ctrl+Y`) without prematurely writing to disk.
- **Event Handlers:** Author and manage package-level and executable-level event handlers (`OnError`, `OnPreExecute`, `OnPostExecute`, `OnWarning`, etc.) on the same Control Flow canvas.
- **Toolbars that fit:** When the package designer toolbar, the Data Flow toolbar, the run bar, or the Variables, `Project.params`, Environment Matrix or Event Handlers toolbar, or the bar of the Build & Execution Output, Problems, Timeline or Data Viewers panel, is too narrow, its secondary buttons fold, last first, into a **More actions** (`…`) menu at its end. Toggles there show their on/off state. The run bar first takes its labels away, those of **Run Selected**, **Stop** and the target last, and folds a button only when the icons do not fit either; the run's state becomes an icon only after that. The bar of the **Data Viewers** panel shortens its row counts, then leaves out its title and the label of **Pause**, before a button folds. The filters of the Output and Problems tabs, and then **Grouped** and **Flat**, become a list, which shows the current one, when folding is not enough. In the narrowest editor pane the run bar also leaves out its time. The **Timeline** bar leaves out its last figures, whole, before a button folds, so a run changes none of its buttons; in a narrow panel the figures that stay are an icon and a value, and the tooltips of the run's state and of the total list all of them. Primary actions such as **Run Package**, **Stop**, **Save**, **Apply Sync**, **Create Handler** and **Add Variable**, along with selects, search boxes and status chips, stay on the toolbar. In half a window the **Control Flow**, **Data Flow** and **Event Handlers** tabs become icons with their names in tooltips, and then so do **Save**, **Run Package** and the save state (a dot). A list too narrow for its choice ends in an ellipsis and has the full text in its tooltip. The two lists of the **Event Handlers** toolbar lose their labels and narrow, and in the narrowest pane **Create Handler** is an icon too. In the Selection Bar the kind of the item gives way before its name does; the name's tooltip always has both. The Toolbox starts closed in a designer narrower than 600 pixels; its toolbar button opens it, and your choice is kept. Below 400 pixels it has no room: it closes and its button is disabled until the designer is wider; below 240 pixels the button gives its place to **More actions**, as the run status does.
- **Resizable panels & persistent layout:** Every inner SSIS Studio dock, tray, drawer, and sidebar rail — Control Flow and Data Flow Toolboxes, Column Lineage Inspector, Portability Drawer, Build & Execution Output / Problems / Timeline dock, Live Data Viewers panel, collapsible Connection Managers Tray, Downstream Schema Propagation drawer, Script Editor file tree, binding inspector, and diagnostics/build dock, scoped canvas Binding Inspector drawer, and Semantic Diff files/canvas/tree panes — is draggable and keyboard-resizable (`Arrow` / `Shift+Arrow`, `Home` or double-click to reset), remembers its size across tabs and restarts, and coordinates stacked bottom docks and dual side rails so the primary canvas stays usable.
- **Installed Extensions Toolbox Discovery & Component-Registered Icons (Windows):** In Trusted Mode on Windows with a local SSIS runtime, both the Control Flow and Data Flow Toolboxes include a collapsible **Installed Extensions** section populated dynamically from `Varia.SsisHost` via `ManagedDTS` (verified live against the SQL Server 2025 Feature Pack for Azure). Component-registered icons are read strictly at runtime in memory from already-installed assemblies and native DLL icon resources (never bundled into Varia), normalized to bounded PNG data URIs, and rendered across the Toolboxes, PixiJS Control Flow & Data Flow canvases, and Connection Managers—with instant fallback to Varia's generic Calm Pro icons whenever an icon is unavailable, fails to decode, or on non-Windows platforms. Discovered 3rd-party Control Flow tasks and Data Flow Sources, Transforms, and Destinations support drag-and-drop or double-click insertion, are session-cached per target SQL Server version band without breaking zero-MB standby idle behavior, and stay gated in Restricted Mode.

---

## Native Calm Pro Editors & Windows WinForms Fallback

Double-clicking a task, precedence constraint, or Data Flow component (or clicking **Edit** in the Selection Bar) opens its dedicated Calm Pro editor in a **resizable and maximizable OS dialog window** (remembering your last window size and screen position across opens, with **Escape** / **⌘W** close support):

- **Control Flow editors:** Execute SQL Task (with Varia's full Monaco T-SQL editor honoring **Tools › Options › Text Editor › Monaco Advanced** settings plus live SQL Indexer IntelliSense when connected in SQL Workbench, parameter mapping, result set mapping, and one-click **Open in SQL Workbench**), **Script Task** (4-tab fixed-height Calm Pro modal with Package-Local vs. Link Shared Script source selector, Execution Tier switch, VB.NET read-only preservation banner, Clean-Git extraction for large inline binary tasks, dual searchable `ReadOnlyVariables` / `ReadWriteVariables` pickers, NuGet + Shared Library **References** with explicit Trusted-Mode **Verify**, **Expressions**, and transactional **Apply & Edit Script…**), For Loop, Foreach Loop, and Precedence Constraint. With a shared script chosen in the Script Task or Script Component editor, **Apply** and **Apply & Edit Script…** link it first, which saves the package, and the editor stays open if it cannot be linked. The editors of a For Loop and of a constraint whose operation uses an expression do not apply an empty expression, and the **Properties Grid** of a For Loop does not either. The variable of a parameter, result set or Foreach mapping is chosen from the package's variables, unsaved ones included, or typed; a name the package does not have is accepted and marked. A mapping without a variable is marked too, and **Apply Changes** leads to it instead of closing the editor.
- **Data Flow editors:** OLE DB Source & Destination, Flat File Source & Destination, Derived Column, Lookup, Conditional Split, and **Script Component** (dropping or double-clicking **Script Component** prompts first for `Source`, `Transformation`, or `Destination` role, name, and Execution Tier; its 5-tab fixed-height editor configures Role [locked once paths or externalized files exist], Input Columns with `ReadOnly`/`ReadWrite` usage, Sync/Async Inputs & Outputs, Connections, References, and **Apply & Edit Script…**).
- **Universal Property Grid:** Every native editor keeps its **Properties Grid** toggle powered by the same schema-driven property grid used in the docked **Properties** pane, and tasks and components without an editor of their own open directly in that grid. There, **Task Properties** has the settings of the Expression Task (its **Expression** opens the Expression Editor, which accepts assignments such as `@[User::Counter] = 1`), File System (with the file **Attributes** that SetAttributes sets), Send Mail and Execute Package tasks. A Send Mail message and an expression can have several lines: `Enter` starts a new one, and `Ctrl+Enter` (`⌘Enter` on macOS) or leaving the field accepts the text. A text that would make the settings of a task longer than 2,097,152 characters is not taken: a message under the grid says so while you type, and the earlier text comes back. **Component Properties** has those of a Data Flow component, and **Input & Output Properties** those of its outputs and columns, such as an Aggregate's operation per column. When the grid cannot list an item's own settings (an FTP Task, encrypted settings), a line at its top says so. The columns of Sort, Merge Join, Data Conversion, Aggregate, Union All and Copy Column cannot be chosen in Varia yet, nor can the data types of a Data Conversion or the connection and columns of an ADO.NET Source or Destination: the line says what to set in Visual Studio. The sort key of each input column and the operation of each Aggregate column can be edited once the package has them.
- **Names:** The name of a task, container or component must be free among its neighbours and cannot contain `\ / : * ? " < > | [ ]`. The editors say so under the name while you type, and **Apply** keeps the editor open until the name can be used; **Properties** and the property grid show the message under the grid and go back to the earlier name. Renaming on the canvas has the same rules.
- **Windows WinForms `IDtsTaskUI` / `IDtsComponentUI` fallback:** On Windows in Trusted Mode, click **Open Native SSIS Editor (WinForms)…** to host the installed SSIS runtime's classic WinForms dialog inside `Varia.SsisHost`. Unlocked project session passwords and DPAPI `UserKey` (`EncryptSensitiveWithUserKey` / `EncryptAllWithUserKey`) packages forward natively to local `Varia.SsisHost` — or, from macOS/Linux/Windows clients, over **Tier 2B verified Windows Server RDS RemoteApp** (where `Varia.SsisHost` runs inside the authenticated Windows AD user's own RDS session) — without downgrading encryption. Tier 2A embedded streaming, service-hosted remote RPCs (`validate`, `execute`, `metadataRefresh`, `extensionInspect`), and cross-platform hosts continue to fail closed on DPAPI `UserKey`. While a local WinForms dialog is active, Varia displays an interactive in-page overlay (never freezing the main window) with **Bring Dialog to Front** and **Force-Close WinForms Host** recovery controls; canceling leaves package XML untouched.

---

## Properties Pane

The docked **Properties** pane inspects and edits properties across projects, packages, executables, precedence constraints, event handlers, Data Flow components and paths, and connection managers through one shared property grid:

- **Docking & Data Flow coexistence:** On fresh layouts and **Reset Window Layout**, **Properties** opens docked on the right at 332 px (existing saved layouts stay unchanged). Open or focus it anytime with **F4**, **Alt+Enter** (outside Monaco and text inputs), the toolbar **Properties** toggle, **Window › Properties**, or the **Properties** item in Solution Explorer and canvas context menus. On Data Flow tabs, **Properties** and **Column Lineage** share the right dock as tabs (**Window › Column Lineage**). Opening a Data Flow brings Column Lineage to the front, and leaving it brings back the tab that was there, unless you have chosen one yourself. Choosing a column on the canvas also brings Column Lineage up just for that visit. The two can be dragged apart, split side by side, or popped out into separate OS windows. Both follow the last selection in any window: Column Lineage always names its package, and Properties names it when it is not the package in front (for example *LoadSales.dtsx, in another window*).
- **Single-click selection sync:** Single-clicking selects what the pane inspects and never opens a tab; double-clicking opens the rich editor:
  - **Control Flow:** empty canvas background inspects the active package; clicking a task, container, or precedence constraint inspects that item; **Ctrl+Click** multi-selects tasks or containers to edit common properties together (showing `(Multiple values)` where values differ) as a single undoable step.
  - **Event Handlers:** empty canvas background inspects the active event handler; clicking an executable or constraint inspects it.
  - **Data Flow:** empty canvas background inspects the parent Data Flow Task; clicking a component or path inspects that item.
  - **Solution Explorer & Connection Managers Tray:** clicking a project (`.dtproj`), package (`.dtsx` — bound live when open in a designer, otherwise read from disk), connection manager (`.conmgr`), or Connection Managers Tray row inspects it immediately. Double-click a package, script, connection manager or `Project.params`, or press **Enter** on it, to open its tab; a folder only expands or collapses.
- **Navigation, filtering & expressions:** Switch targets from the **Object Picker** dropdown or **Pin** the current target while clicking elsewhere. Switch between **Categorized** and **A–Z** views, filter by search text or **All / Modified / fx**, reset non-default values back to defaults, bind expression-capable properties through the inline **fx** trigger, which appears on the row you point at or focus, into the Expression Editor, pick a task's connection manager by name from a list of those of a kind the task can use, add or edit lossless custom XML attributes where supported, and inspect XML keys, defaults, and help text in the collapsible description box.
- **Persistence & dirty guard:** Edits on targets belonging to an open package apply live to the designer's Undo/Redo stack (`Ctrl+Z` / `Ctrl+Y`) and save with `Ctrl+S`; a package open in a designer is always edited through the designer rather than overwritten directly on disk. Disk-backed targets (`.dtproj`, `.conmgr`, and closed `.dtsx` files) buffer edits with an explicit **Save / Revert** footer and dirty close/switch guard.
- **Project `ProtectionLevel` cascade:** Upgrading a project's `ProtectionLevel` to a password-encrypted mode (`EncryptSensitiveWithPassword` or `EncryptAllWithPassword`) prompts for a write-only password (with optional OS Vault storage) and cascades the protection change consistently across member packages, connection managers, and `Project.params`.

### Packages changed outside Varia

Every editor of a package (designer, Data Flow, Variables, Properties and connection managers) remembers the version of the file it was read from, so a save never silently replaces what a Git pull, a text editor or Visual Studio wrote meanwhile:

- **On save:** Varia asks whether to **Overwrite** the outside change, **Reload** the file and lose your unsaved edits to it, or **Cancel**. An answer covers the version it was asked about; a further change asks again, even one that puts the overwritten version back. It counts for all of the package's editors, so Varia does not ask about the same version again when the window gets focus; after **Cancel**, the next save still asks. Varia's own saves from another pane never ask. Connection manager (`.conmgr`) files are guarded the same way, and so is applying changes from a native Windows editor, where **Reload** and **Cancel** both drop that editor's changes.
- **When the window gets focus:** changed open packages ask whether to reload, with **Yes to All** and **No to All** when there are several. A package that is being saved, or is open in a native Windows editor, is checked once that ends. A deleted package keeps its tab and shows a notice.
- **After a reload:** the canvas keeps its place and the selection of what is still there, and fits the diagram when nothing of it would be in view, as it does when you open a package or use **Retry**. Properties shows the package when its item is gone, the linter runs again, and what **Validate** found in the earlier version is cleared, also when the package's designer is closed. If the changed file cannot be read, the page says why, the results of **Validate** are cleared all the same, and **Retry** reads the file again and does the rest, in the Data Flow that was open too.
- **Options:** both follow **Tools › Options › Environment › Documents**: **Detect when file is changed outside the environment**, and **Reload modified files unless there are unsaved changes** to reload clean packages without asking.

---

## Project Parameters, Scoped Variables & Expression Editor

- **`Project.params` tab:** Manage project-level parameters (`$Project::*`), data types, Required flags, and simulated `SSISDB` environment override previews in a responsive proportional grid whose name, value, and description inputs expand across wide viewports. The toolbar's **Protection Level** pill opens **Project Properties** as the single place to view or change `.dtproj` security settings. Sensitive parameters (`SSIS:Sensitive="1"`) display as **Masked (has value)**; decrypted values are never sent from the backend to the UI, and edits travel strictly through write-only secret slots.
- **Scoped Package Variables dock:** Shows the variables of the package whose tab is active. With unsaved edits it stays on its package, shows the package's name highlighted, and moves on once you save or discard them, unless the other package has been closed meanwhile. In a narrow pane the package's name stands in place of the title whenever its own tab is not in front, for example beside **Overview** or `Project.params`. **Add Variable** and **Save** become icons there, and in a pane docked at the side the scope list and the filter take a row of their own. Filter by Package, Container, or Data Flow scope, toggle read-only `System::` variables, inspect live evaluated previews, and launch the Expression Editor on any variable via its inline **fx** button.
- **Re-Imagined Expression Editor:** Opens in a resizable, maximizable OS dialog window with syntax-highlighted SSIS expression input, **live evaluation on keystroke** via `Varia.Ssis.Core`, clickable error/warning diagnostics, an **Interactive Test Overrides** sandbox (including forced `NULL` propagation checks), and a searchable 3-column double-click picker for variables/parameters, functions, and `DT_*` type casts. Wherever you open it, it lists the project and package parameters and the variables in scope of the item, as the package was last saved; for an item that is not saved yet, those of the closest container that is. A task or container that you renamed or moved without saving keeps its own variables and gets those of the containers it is in now. Opened from Package Variables, it lists and evaluates with the values in the grid, saved or not; a variable you renamed or deleted there is not found by its old name. If an expression uses more unsaved values than a preview can take (128, or 1,000,000 characters together), it is not evaluated until you save. The **Evaluated Preview** of each expression in the grid follows the edits of the variables it uses.

---

## Connection Managers Studio & SQL Workbench Bridges

The bottom **Connection Managers Tray** and full **Connection Managers** tab manage Project (`.conmgr`) and Package-scoped connection managers (OLE DB, ADO.NET, Flat File, File, Excel, HTTP, SMTP, and Custom):

- **Write-only credentials:** Passwords are never displayed back in the UI and travel only over write-only secret slots.
- **Parameterized `fx` expressions:** Click **Expr** / **Add Expression** to bind `ConnectionString`, `ServerName`, `InitialCatalog`, and other properties using the SSIS Expression Editor.
- **Test Connection (Trusted Mode):** Unavailable, in the menu and the connection editor too, until the folder is trusted. Tests SQL Server connections cross-platform via `Microsoft.Data.SqlClient` and non-SQL Windows OLE DB/custom providers via `Varia.SsisHost`.
- **Open in SQL Workbench:** One click jumps straight to SQL Workbench using a matching saved Varia connection without exposing connection passwords to the renderer.

---

## Externalized C# Scripts & Two-Tier Script Engine

Script Task and Data Flow Script Component code lives as clean Git-tracked `.cs` files + `varia.script.json` manifests under `scripts/<Package>/<Task>/` (with auto-generated read-only `DtsVariables.g.cs` and `BufferWrapper.g.cs` wrappers).

### Isolated Roslyn Editor (`Varia.Ssis.ScriptLangHost`)

Select any Script Task or Data Flow Script Component and click **Edit Script…** (or press **F7** on the canvas, or right-click **Edit Script…** / open from Solution Explorer) to save pending `.dtsx` edits transactionally, scaffold or extract the script into `scripts/<Package>/<Task>/` (supporting both project packages and standalone `.dtsx` packages), and open Varia's inline Monaco C# editor backed by the lazy-spawned `.NET 11` **`Varia.Ssis.ScriptLangHost`** sidecar:

- Live compiler diagnostics, squiggles, IntelliSense completion, hover tooltips, and cross-project **Go to Definition (F12)** into solution-local shared C# class libraries.
- **Project Files (`+ File`) & References (`+ NuGet`, `+ Lib`):** Create additional `.cs` files directly from the left sidebar (enforcing safe single-segment names and blocking `.g.cs` / Windows reserved names), add or remove NuGet package references (`ID + Version` offline anytime, plus explicit Trusted-Mode **Verify** against NuGet.org for version existence and TFM compatibility; NuGet packages restore strictly at build time via `ScriptBuildRunner`, never loaded into Roslyn), and link solution `.csproj` shared libraries with immediate live Roslyn F12 reload. Unsaved in-memory Monaco buffers are preserved and re-synced automatically across reloads.
- **Header workflow actions:** Jump directly back to **Task Settings…** / **Component Settings…**, click **Sync Wrappers** to regenerate `DtsVariables.g.cs` / `BufferWrapper.g.cs` / `ComponentWrapper.g.cs` from current package metadata, or click **Promote…** to flush dirty buffers and promote a package-local script into `shared-scripts/<Name>/` (failing closed with `ALREADY_EXISTS` on name collisions).
- Runs in a bounded Roslyn `AdhocWorkspace` with allowlisted metadata references only (analyzers disabled, `#r`/`#load` directives refused, zero SQL/Entra/BigQuery credentials).

### Tier A (`net472` Native, Default) vs. Tier B (`.NET 11` Out-of-Process Proxy)

| Aspect | Tier A · `net472` (Default) | Tier B · `.NET 11` Proxy (Opt-In) |
| --- | --- | --- |
| Runtime target | `.NET Framework 4.7.2` inside SSIS (`dtexec` / `ISServerExec`) | `.NET 11` worker process bridged by thin `net472` `ScriptProxyShim` |
| Dependencies | Pure-managed NuGet packages & solution-local shared C# libraries bundled via zero-GAC embedded-resource `AssemblyResolve` | Full modern `.NET 11` NuGet ecosystem, native DLLs, modern `HttpClient`, `System.Text.Json`, etc. |
| IPC & Data Flow throughput | Direct in-process | Secured Named Pipe (`CurrentUser`-only protected DACL, CSPRNG pipe name, Windows Job Object `KILL_ON_JOB_CLOSE`), 10,000-row `PipelineBuffer` batching |
| Server prerequisite | None (zero SQL Server GAC installs; warns on native/mixed-mode DLLs via `PEReader`) | Matching `.NET 11` runtime on the SSIS host (framework-dependent default), or opt-in **Self-Contained (`win-x64`)** publish requiring no target `.NET` install; delivery via `$Project::ProxyPath` (enterprise pre-deployed read-only folder) or SHA-256 Verified Cache (`VARIA_SSIS_PROXY_CACHE`) |

All script builds execute in Electron Main's Trust-gated `ScriptBuildRunner` inside a clean staging folder with an explicit `NuGet.config` policy and MSBuild hardening (`/p:ImportDirectoryBuildProps=false /p:ImportDirectoryBuildTargets=false /p:RunAnalyzers=false`).

On Windows, SSIS reference assemblies (`15.0` / `16.0` / `17.0`) are resolved from the local SQL Server / GAC installation; on Linux and macOS (or Windows without SSIS installed), configure a reference assembly directory to compile Tier A scripts. Offline Tier B SDK assets (`Varia.Ssis.ScriptSdk.nupkg` and `Varia.Ssis.ScriptProxyShim.dll`) ship bundled with Varia under `resources/ssis-sdk/`.

### Linked Shared Scripts, Declared Binding Contracts & Solution Library

Author a Script Task or Data Flow Script Component once under `shared-scripts/<Name>/` (or `scripts/_shared/<Name>/`) and reuse it across packages and across `.dtproj` projects without GAC installs or schema migrations:

- **Clean shared layout:** Shared folders contain only portable `.cs` files and `varia.script.json` (`isShared: true`, omitting package-specific `vstaProjectName` and `targetServerVersion`). Generated wrappers (`DtsVariables.g.cs`, `BufferWrapper.g.cs`, `ContractAdapter.g.cs`) are never written into `shared-scripts/`; they are synthesized ephemerally per package during staging.
- **Declared Binding Contracts:** Declare logical contract slots via lightweight C# attributes (`[SsisInput]`, `[SsisOutput]`, `[InputColumn]`, `[OutputColumn]`) or in `varia.script.json`, bind them per package in the **Script Binding Inspector** (persisted in `.varia/<Package>.dtsx.varia.json`), and let Varia generate package-specific glue (`ContractRow` marshaling for Tier A Data Flow Script Components and `[VariaGeneratedEntryPoint]` precedence for Tier B).
- **Live reference tracking & Detach:** `ScriptEditorTab` and the Solution Library display *"Used by N packages across M projects"* with jump links. All referencing packages compile deterministically with memoized staging during `.ispac` builds. Choose **Detach to Local Copy** at any time to fork a standalone `scripts/<Package>/<Task>/` copy without affecting other packages. A Script Component keeps its script when you rename it, its Data Flow Task or a container around it.
- **Solution Library Toolbox (Link vs. Copy) & Cross-Project Blueprints:** Both the Control Flow and Data Flow Toolboxes include a collapsible **Solution Library** listing shared scripts and solution blueprints (`blueprints/<Name>/`):
  - Drag or double-click a shared script to **Insert Linked** (default), or **Shift-drag** (or use its inline mode menu) to **Insert as Copy (Template)**.
  - Select tasks, containers, or Data Flow transforms and choose **Save as Blueprint…** to export a secret-stripped reusable template (`blueprint.json`, `fragment.dtsx.xml`, `layout.json`) with typed Connection, Parameter, Variable, and Data Flow Input Column slots.
  - **Check for Blueprint Updates…** marks an inserted blueprint **Local Edits** only when its content was changed; how the file is indented or written does not count.
  - Drag or double-click a blueprint to bind slots and expand it into pure SSDT/DTExec-compatible `.dtsx` XML as a single undoable canvas operation — automatically allocating fresh RFC-4122 `{GUID}` `DTSID`s, rewritten `RefId`s (including nested Event Handlers), dual `ConnectionManagerID`/`ConnectionManagerRefId` bindings, integer and SQL Server 2019–2025 Format-8 `lineageId`s, and fresh unique `VSTAProjectName`s for script-bearing blueprints, while preserving portable `varia.script.json` metadata (`packages`, `sharedLibraries`, Tier B settings, and `contract`), generating typed `*.g.cs` wrappers on instantiation, and carrying over/rebinding linked shared-script contract bindings.
- **Automated live script reuse matrix harness:** Set `VARIA_TEST_SSIS_MATRIX=1` on Windows to run the opt-in end-to-end live SQL Server (`Varia.SsisHost` / `DTExec` / `SSISDB`) cross-project verification matrix across Tier A (`net472`), Tier B (`net11.0` framework-dependent), and Tier B (`net11.0` self-contained `win-x64`) ([testing.md](testing.md)).

---

## Solution-Wide Impact Analysis & Find All References

Search across every loaded, unlocked project in the solution without re-parsing `.dtsx` files on every keystroke:

- **Shortcuts & Quick Search integration:** Press **Ctrl+Shift+F** (**⌘⇧F** on macOS; `ssis.findInSolution`) to open the **SSIS Solution Search** dock, or **Shift+F12** (`ssis.findAllReferences`, also available in the canvas context menu) to trace declarations and usages of a variable, parameter, connection manager, SQL table, or task. On Windows, **Ctrl+Q** (**Quick Search**, `workbench.search`) includes live SSIS solution hits alongside commands while preserving **Ctrl+Q** quit on Linux.
- **Categories & safety:** Filter by **All**, **SQL**, **Expressions**, **Variables & Params**, **Connections**, **Scripts**, or **Components**, with case-sensitive, whole-word, and `NonBacktracking` regex search (bounded to a 250 ms timeout, 2,000 files, and 500 matches). Sensitive parameter/variable values, `<property state="encrypted">`, `<EncryptedData>`, and secret connection-string keys (`Password`, `AccountKey`, `AccessToken`, `ClientSecret`, etc.) are never indexed or returned; locked encrypted projects are skipped gracefully and listed in a status banner.

---

## Live `SSISDB` Environment Matrix

Open **Env Matrix** from a project card on the Start Page or from `Project.params` to compare local `Project.params` and package parameters side by side against live `SSISDB` Environments across one or multiple servers (`SQL-DEV | SQL-QA | SQL-PROD`):

- **Accurate comparison & status pills:** Keys columns by `(server, folderName, environmentName)` (supporting both Relative `'R'` and Absolute `'A'` environment references) and rows by `(objectType, objectName, parameterName)` across all 13 legal `SSISDB` data types, classifying every cell as **Matched**, **Override Active**, **Missing Required**, **Type Mismatch**, **Sensitivity Mismatch**, **Unreferenced Local**, or **Orphan Variable**.
- **Zero secret leakage:** Read queries always mask sensitive catalog values in SQL (`CASE WHEN sensitive = 1 THEN NULL`), and generated T-SQL scripts emit `-- TODO: supply sensitive value for <Name>` placeholders instead of plaintext secrets.
- **Typed T-SQL sync & optional direct apply:** Queue missing variables, value updates, or parameter bindings and generate a real-`SSISDB`-compatible T-SQL script (`DECLARE @v_N sql_variant = CAST(...); EXEC [catalog].[create_environment_variable] ...`, rejecting unsupported types or `> 4,000`-character `sql_variant` strings) opened directly in SQL Workbench, or apply directly in Trusted Mode with Error `27123` Windows Auth preflight and server-scoped `LongRun` tracking.

---

## Semantic SSIS Git & Pull Request Diff

Compare SSIS packages, `.dtproj` projects, `Project.params`, `.conmgr` connection managers, and externalized `.cs` scripts semantically without wading through raw XML noise, with a dedicated closeable tab and header **Close** button:

- **Four comparison modes:**
  - **Working Tree:** Compare local workspace files against `HEAD` or any local/remote branch, tag, or commit (requires Trusted Workspace).
  - **Branch vs. Branch:** Compare any two Git refs symmetrically without touching your working tree, with a **Merge-base (`...`)** toggle.
  - **PR Link:** Paste a GitHub or GitHub Enterprise Pull Request URL (`https://<host>/<owner>/<repo>/pull/<N>`) or `#<N>` and click **Load PR Diff** (never auto-fetched on paste). The host and repository are strictly verified against the workspace's configured `git remote -v` remotes before fetching PR commits into `FETCH_HEAD`.
  - **Local File (Offline):** Pick any local baseline and target file (or open workspace package) with zero Git or network access — available even in **Restricted Mode** and non-Git folders.
- **4-Layer progressive engine & visual overlays:**
  - **Layer 1 & 2:** Semantic Control Flow, Data Flow, variable, parameter, connection, and `<DTS:PropertyExpression>` diff plus structural `<DTS:ObjectData>` tree diff for arbitrary 3rd-party components. Encrypted and secret properties are unconditionally redacted as `[Encrypted value changed]` / `[Encrypted value unchanged]`. `EncryptAllWithPassword` packages decrypt in memory when unlocked (or show an inline **Unlock to Diff** prompt when locked).
  - **Layer 3:** Visual PixiJS Control Flow and Data Flow diff overlays (**Added**, **Modified**, and **Removed (Ghost)** nodes) paired with an embedded **Monaco Diff Editor** featuring smart language detection (`sql`, `googlesql`, `csharp`, `powershell`, `json`, `xml`, `plaintext`) and a **1-click language override pill**. A comparison starts side by side where there is room for two columns and inline in a narrower pane; the button beside the pill names the layout and switches it, and the one you choose stays at any width.
  - **Layer 4 (Optional `.varia/component-hints.json`):** Declarative per-solution rules (`<= 64 KiB`, exact/prefix matching only, additive-only `extraSensitiveProperties`) to map custom 3rd-party vendor property names to Monaco languages or extra redactions.

---

## Offline Best-Practices Linter & On-Demand Validate Package

The package designer's **Problems** tab combines instant cross-platform static analysis with explicit Windows COM validation:

- **Offline Best-Practices Linter (`SSIS001`–`SSIS012`):** Runs 100% offline with zero COM and stays available in **Restricted Mode**, with optional per-solution severity overrides (`error`, `warning`, `info`, `off`) in `.varia/linter.json` (`<= 32 KiB`):
  - `SSIS001`: `SELECT *` in OLE DB / ADO.NET Source SQL
  - `SSIS002`: Missing `DelayValidation = True` on expression-driven Connection Managers or referencing tasks
  - `SSIS003`: `RetainSameConnection = True` shared across concurrent/parallel tasks
  - `SSIS004`: Unused Package Variables or Connection Managers
  - `SSIS005`: Hardcoded server or database literals in connection strings
  - `SSIS006`: Missing `OnError` event handler on multi-task packages (Info)
  - `SSIS007`: Protection-level drift between `.dtproj` and member `.dtsx` packages
  - `SSIS008`: Broken `lineageId`, unconnected error outputs, or type-narrowing truncation
  - `SSIS009`: `OLE DB Destination` not using Fast Load access mode
  - `SSIS010`: Tier A script declaring native/mixed-mode NuGet packages or local native `.dll` assets
  - `SSIS011`: `Lookup` with `FullCache` + `SELECT *` or unhandled `NoMatch` output
  - `SSIS012`: Disabled task or container remaining in package (Info)
- **Explicit On-Demand Validate Package (Windows):** Click **Validate Package** in the Run Bar (never auto-run on open) to invoke `Executable.Validate(...)` inside `Varia.SsisHost` without executing any task. Project-deployment packages build a pure in-memory `.ispac` stream so `$Project::*` parameters and project `.conmgr` connections resolve cleanly without false positives. Click any linter or COM diagnostic row to jump straight to the offending node.

---

## Build `.ispac`, Pre-Deploy Diff, `SSISDB` Deploy & Import

Both **Build & Deploy** and **Import from SSISDB / .ispac** open in resizable, maximizable OS dialog windows:

- **Deterministic `.ispac` Build:** Packs `[Content_Types].xml`, `@Project.manifest`, `Project.params`, `*.conmgr`, and `*.dtsx` with compiled script binaries into `bin/<Configuration>/<Project>.ispac` **without modifying source `.dtsx` files**. Supports `DontSaveSensitive`, `ServerStorage`, `EncryptSensitiveWithPassword`, and `EncryptAllWithPassword` cross-platform (DPAPI `UserKey` protection levels fail closed where DPAPI is unavailable).
- **Package Deployment Export:** Exports standalone `.dtsx` packages, a `.dtsConfig` file, and an MSDB deployment manifest into `bin/<Configuration>/PackageDeployment/`.
- **Live `SSISDB` Folder & Project Pickers:** Selecting a target SQL Server loads existing `SSISDB` folders (with project counts), folder projects (with LSN revision badges), and a filterable **Browse Catalog…** tree alongside inline `+ Create new folder…` / `+ New project name…` creation. If the target project name already exists in another `SSISDB` folder, a **Cross-Folder Duplicate Project Warning** offers one-click switching to the existing folder.
- **Pre-Deploy Diff:** Compares your local project against the live `SSISDB` catalog revision before deploying, showing added, modified, and removed packages, parameters, and connections while keeping sensitive values redacted.
- **Error `27123` (`WINDOWS_AUTH_REQUIRED`) Preflight:** `SSISDB.catalog.deploy_project` and `SSISDB.catalog.get_project` on box SQL Server instances require Windows Authentication. Varia detects SQL Authentication up front, explains Error `27123`, disables server deploy/import, and keeps local `.ispac` builds available.
- **Deploy & Watch in SSISDB Operations:** Streams `.ispac` directly from disk (`FileStream` `@project_stream`), warns when framework-dependent Tier B `.NET` scripts are present (or confirms when all Tier B scripts are **Self-Contained (`win-x64`)**), tracks the run as a server-scoped `LongRun`, and can jump directly to SQL Workbench's **SSISDB Operations** view upon completion.
- **Import from SSISDB or `.ispac`:** Streams a deployed project via `SSISDB.catalog.get_project` or unpacks a local `.ispac` archive into a Clean-Git `.sln` / `.dtproj` / `.varia/` workspace with Zip-Slip canonical containment, allowlisted extensions, `.git` refusal, and a 256 MiB streaming uncompressed cap.

---

## Cross-Platform Runtime, Dynamic Portability, Remote Hosts & Hybrid Split

### Lossless Open on macOS & Linux (Windows-Only Components)

Unlike Visual Studio SSDT — which fails to load packages whenever a 3rd-party or Windows-only SSIS component assembly is missing — SSIS Studio opens, renders, diffs, lints, and saves **any** `.dtsx` package losslessly on Windows, macOS, and Linux, preserving unknown `<DTS:ObjectData>` payloads untouched. Every Windows-only task, driver, or extension is surfaced non-destructively in the **Portability Drawer** with concrete remediation options (switch to a paired remote Windows host, enable Hybrid Split, migrate a Tier A script to Tier B, or install a verified pure-IL plugin bundle).

### Dynamic Portability Analyzer (`PORT000`–`PORT017`) & Tier A → Tier B Roslyn Migration

The Run Bar's unified **Target | Portability** split-pill pairs an execution target selector (`Auto`, `Local (.NET Cross-Platform)`, `Local Windows`, `Remote: <host>`, `Hybrid Split`) with a live Portability badge that opens the **Portability Drawer**. The badge and the drawer's overall pill and counts are for the selected target, so a finding that blocks only elsewhere (a Windows path on Linux, say) is a note here:

- **Zero-execution `PEReader` IL classification:** `SsisPortabilityAnalyzer` and `IlPortabilityScanner` inspect `.dtsx`, `.dtproj`, `.conmgr`, `Project.params`, and compiled `net472` DLLs offline (< 50 ms, safe even in Restricted Mode) using `System.Reflection.Metadata.PEReader` without loading or executing any assembly. It acts strictly as a static portability classifier (not a security sandbox), flagging P/Invoke (`[DllImport]`), Windows-only APIs (`System.Windows.Forms`, `System.Drawing`, `Microsoft.Win32.Registry`, `System.Data.OleDb`, COM, WMI), and dynamic reflection escape hatches (`Type.GetType`, `Assembly.Load*`, `Reflection.Emit`, `Activator.CreateInstance`).
- **4-tier classification & rules (`PORT000`–`PORT017`):**
  - **Blockers / Missing Dependencies:** `PORT000` (nesting/truncation/hybrid ineligibility), `PORT001` (DPAPI `UserKey` `ProtectionLevel=1/4` fail-closed across all modes), `PORT009` (missing/unverified custom extension or plugin), `PORT010` (hardcoded Windows drive/UNC path on POSIX), `PORT013` (ODBC without `unixODBC`/`libodbc` on Linux/macOS), `PORT014` (missing `externalTools` CLI binary or version mismatch).
  - **Windows-Required & Hybrid Guardrails:** `PORT002` (MSDTC distributed or parent-container transaction), `PORT004` (`Microsoft.ACE.OLEDB` / non-SQL or unmapped OLE DB provider), `PORT005` (Windows-only / custom Connection Manager), `PORT006` (Windows-only Control Flow task or ForEach enumerator), `PORT007` (Tier A script using Windows-only APIs), `PORT011` (Windows-only COM/C++ Data Flow component), `PORT012` (shared `RetainSameConnection`), `PORT015` (non-serializable `Object`/`DataTable` variable crossing hybrid boundary), `PORT016` (unmapped local file path across hybrid boundary), `PORT017` (parent container cannot be proxied in Hybrid Split).
  - **Translated Cross-Platform & Native:** `PORT003` (transparent SQL Server OLE DB `MSOLEDBSQL`/`SQLNCLI11`/`SQLOLEDB` → `Microsoft.Data.SqlClient` translation), `PORT008` (Tier A script eligible for Tier B migration or clean-room facade), `PORT009` (pure-IL verified plugin).
- **1-click Tier A → Tier B Roslyn Migration:** Clicking **Migrate to Tier B (.NET)…** inside the Portability Drawer invokes `scriptLang.migrateTierB` on the isolated `Varia.Ssis.ScriptLangHost` sidecar (keeping `Varia.Ssis.Core` and `Varia.Backend` Roslyn-free), flags any Windows-only API blockers upfront, rewrites `Dts.Variables[...]` / `ScriptResults` / `Input0Buffer` boilerplate to `Varia.Ssis.ScriptSdk`, displays a side-by-side Monaco diff preview, and updates `.cs` files plus `varia.script.json` only after explicit user confirmation in a Trusted Workspace.

### Cross-Platform `.NET` SSIS Engine (`Varia.Ssis.Engine`) & Headless CLI (`varia-ssis-run`)

Selecting **Local (.NET Cross-Platform)** executes packages directly on Windows, macOS, and Linux via the co-located `Varia.Ssis.Runner` sidecar (`--rpc` over Protocol v2) backed by `Varia.Ssis.Engine`:

- **Control Flow & Expression Runtime:** Executes `Sequence`, `ForLoop`, and `ForEachLoop` (File, Item, ADO `DataTable`/`DataSet`, Variable, NodeList) containers, full precedence constraint graphs (`Success`/`Failure`/`Completion`, expressions, `AND`/`OR` joins, `MaxConcurrentExecutables`), Event Handlers with `System::Propagate` bubbling, upgraded `SsisExpressionEvaluator` (`AllowSensitiveValues`, `=` assignment, `#{LineageId}`, 29–38 digit `SqlDecimal`, `CodePagesEncodingProvider` Windows-1252 `DT_STR`), `Execute SQL` (auto-translating SQL Server OLE DB to `Microsoft.Data.SqlClient` and rewriting `?` parameters to `@__varia_p0..N` via `TSql160Parser`), `Expression Task`, `File System` (on Linux only the ReadOnly attribute has an effect, on macOS also Hidden), `Execute Process` (with process-tree cancellation), `Execute Package`, `FTP`, `Send Mail`, and in-process Tier B `.NET` scripts in a collectible `AssemblyLoadContext`.
- **Columnar Data Flow, Encrypted Spill & Native Data Viewers:** Streams typed columnar `PipelineBatch` arrays over bounded channels across `OLE DB` (`SqlClient`/`SqlBulkCopy` with `SqlBulkCopyOptions` and named `ColumnMappings`), `ADO.NET`, `ODBC`, `Flat File`, and Tier B Script sources/destinations plus `Derived Column`, `Conditional Split`, `Data Conversion`, `Copy Column`, `Character Map`, `Audit`, `Row Count`, `Multicast`, `Union All`, `Sort`, `Aggregate`, `Merge`, `Merge Join`, `Lookup` (`FullCache`/`PartialCache`/`NoCache`), and `OLE DB Command` — with full `RD_FailComponent`/`RD_IgnoreFailure`/`RD_RedirectRow` error outputs, ephemeral per-run **AES-256-GCM encrypted** `DeleteOnClose`/`0600` disk-quota-bounded `SpillBuffer` files for `Sort`/`Aggregate`, and zero-splice in-process Live Data Viewers (`DataViewerChannelTap`).
  - Independent inputs to Merge, Merge Join and Union All wait for buffer space. Branches that share a producer or may compete for a pooled connection can queue additional batches so each branch can finish. For multiple groups, Aggregate includes retained text and binary minima and maxima in its spill estimate. Aggregates that also compute SUM or AVG keep their previous spill thresholds to preserve the order of arithmetic.
- **Standalone Headless CLI (`varia-ssis-run`):** Run packages directly in Linux/Docker/Kubernetes CI without Electron:
  ```bash
  varia-ssis-run run ./SalesEtl.ispac --package LoadSales.dtsx --param BatchName=CI_RUN --json-events
  ```
  Supports `.dtsx` and `.ispac`, `--param`, `--var`, `--env-var <Name=ENV>` (secret-safe CI environment variable overrides), `--password-stdin` (redacted from all output), `--allowed-root`, `--timeout`, `--validate-only`, and `--json` / `--json-events`, returning exit codes `0` (success), `1` (runtime/CLI failure), `2` (portability/validation blocker), and `130` (canceled). Its output has every message of the run: a `Started` and a `Finished` line for each task and container, once per loop iteration, and a row count for each data flow path, as `[level] source: message` lines, or as `event` lines with `--json`. A package that loops thousands of times prints as many lines.
- **Differential Parity Harness (`VARIA_TEST_SSIS_PARITY=1`):** Verified live on Windows against real `DTExec` (`15.0`/`16.0`/`17.0`) and SQL Server 2022/2025 via `node scripts/ssis-engine-parity-live.mjs` ([testing.md](testing.md)).

### Opt-In Remote Windows Host (`VariaRemoteHostService`) & Two-Tier Extension Editing

Pair a Windows workstation or server running the standalone `Varia.SsisRemoteHost` service from **SSIS Studio › Remote Execution Hosts…** (`Tools › SSIS Remote Execution Hosts…`) over TLS 1.3 + mandatory mTLS HTTP/2 or an optional hardened OS-`ssh` loopback tunnel. Paired hosts unlock 100% native Windows `ManagedDTS` execution (zero OLE DB translation), Live Data Viewers, COM Validate Package, Refresh Metadata, Test Connection, Extension/Icon discovery, **Tier 1 Reflected Extension Editing** (Session 0 safe + Monaco + real `Validate()`/`ReinitializeMetaData()`), and opt-in **Tier 2 Remote WinForms Escape Hatch** (2A interactive User-Session PNG-tile stream `<= 192 KiB` or 2B verified Windows Server RDS RemoteApp user-SID Named Pipe handoff). See [remote-ssis-host.md](remote-ssis-host.md) for installation, `remote-host.policy.json`, PKI lifecycle, and admin security guidance.

### Clean-Room `ManagedDTS` Facade & Cross-Platform Plugin Bundles (`.varia-ssis-pkg.zip`)

Run unmodified pure-IL `.NET Framework 4.7.2` custom Control Flow tasks and pure-IL Tier A C# scripts on Windows, macOS, and Linux without GAC installs or WiX `.msi` installers:

- **6 isolated `TypeForwardedTo` shims (`dts-facade/`):** `Varia.Ssis.Engine.DtsFacade` ships clean-room `ManagedDTS` / `PipelineHost` / `ScriptTask` / `TxScript` types behind 6 exact-name shim DLLs (`Microsoft.SqlServer.ManagedDTS.dll`, `Microsoft.SqlServer.PipelineHost.dll`, `Microsoft.SqlServer.DTSPipelineWrap.dll`, `Microsoft.SqlServer.DTSRuntimeWrap.dll`, `Microsoft.SqlServer.ScriptTask.dll`, `Microsoft.SqlServer.TxScript.dll`) kept strictly in a private `dts-facade/` subfolder and loaded inside a collectible `PluginAlc` that delegates `Varia.Ssis.Engine.DtsFacade` to `AssemblyLoadContext.Default`.
- **Hardened `.varia-ssis-pkg.zip` plugin store & lockfile:** Manage bundles in **SSIS Studio › Plugins…**. Bundles install into `~/.varia/ssis-plugins/<id>/<version>/` with strict slug validation, zip-slip/symlink refusal, and decompression-bomb ceilings (`512` entries, `128 MiB`, `50x` ratio), pinned per workspace via SHA-256 digests in `.varia/plugins.lock.json` (plus optional Ed25519 signature verification). Declares `creationNames`, `entryAssembly`, `sha256`, `supportedOs`, `externalTools` probes, and optional `uiHints`. Strictly gated by **Workspace Trust**.

### Task-Level Hybrid Split Execution

For predominantly cross-platform packages containing one or more Windows-only **leaf** executables (such as a legacy Excel/Access extract or Windows COM task) when a `VariaRemoteHostService` host is paired:

- Select **Hybrid Split** in the Run Bar target picker. `HybridExecutionCoordinator` and `HybridTaskProxyExecutor` execute cross-platform tasks locally in `Varia.Ssis.Runner` and dispatch individual Windows-only leaf tasks via `scope: 'container'` to the paired Windows host, synchronizing non-sensitive `ReadWrite` `User::*` variables and `$Project`/`$Package` parameters back and forth (while unconditionally excluding sensitive variables from `ssisHost.exec.run` responses and never re-running parent `ForEach`/`ForLoop` containers remotely).
- Live logs, Data Viewer controls, Stop cancellations, and Gantt spans route dynamically across both providers, tagging remote entries with `[Remote: <host>]` in **Build & Execution Output** and the **Timeline** dock.
- **Guardrails:** The Portability Analyzer blocks Hybrid Split (recommending full remote execution instead) when a Windows-only leaf participates in a shared `RetainSameConnection` (`PORT012`) or distributed/container transaction (`PORT002`), mutates non-serializable `Object`/`DataTable` variables consumed downstream (`PORT015`), writes unmapped local file paths (`PORT016`), or sits as a non-leaf parent container (`PORT017`).

---

## Local, Remote & Hybrid Execution Telemetry: Live Data Viewers, Heat Map & Gantt Timeline

In Trusted Mode, the package designer's **Run Bar** drives unified execution across **Local Windows** (`Varia.SsisHost`), **Local (.NET Cross-Platform)** (`Varia.Ssis.Runner`), **Remote Windows Host** (`VariaRemoteHostService`), and **Hybrid Split** behind one shared telemetry contract:

- **Run scopes:** Run the full **Package**, a single selected **Container**, or a `Ctrl+Click` **Selected Subset** (disabled non-selected tasks in memory while preserving package variables and connection managers).
- **Zero plaintext temp files:** Packages and unlocked credentials transfer in memory (`LoadFromXml` / `OpenProject(MemoryStream)`, using bounded zeroed chunked staging above 2 MiB).
- **Live progress & row counts:** Streams task status badges, Grouped Output trees (with `[Remote: <host>]` origin badges during Remote/Hybrid runs), and batched Data Flow row counts onto the Control Flow and Data Flow canvases and the **Build & Execution Output** dock. Every runner logs when each task and container starts and finishes; the .NET runner adds one row-count line per path when a data flow ends. The output keeps 2,000 messages. Before that limit drops an error, a warning or the first or latest message of a task or container, it drops the other older messages, and a line at the top says how many were left out. The groups stay in the order their tasks and containers started. A group opens when its task or container first runs and closes when the run ends, unless it has an error or a warning or you opened or closed it yourself. The output follows new messages until you scroll up, and again once you scroll to the end. When a run opens the dock, the tasks you were looking at stay in view: the diagram pans, or zooms out where that is not enough, until the dock closes.
- **Pause at Start:** Toggle **Pause at Start** before running to halt right before execution begins. Varia displays a banner with the name and PID of the process the package runs in, `Varia.SsisHost` (`net48`) or `Varia.Ssis.Runner` (`.NET`) (and, when applicable, the `.NET` Script Proxy PID), along with **Copy PID**, **Resume**, and **Stop** so you can attach JetBrains Rider, VS Code, or Visual Studio cleanly.
- **Interactive Live Data Viewers (All Execution Modes):** Right-click any Data Flow path and choose **Attach Data Viewer** (or use the path Selection Bar). Local `.NET` runs tap channels natively in-process (`DataViewerChannelTap`); Local Windows and Remote Windows runs splice a zero-GAC in-memory XML tap into the package (or in-memory `.ispac` zip) before `LoadFromXml`/`OpenProject` without mutating source `.dtsx` files. Live buffered rows stream over wire-zeroed `sensitive: true` frames (bounded to 512 columns, 50,000 rows, 32 MiB) into Varia's virtualized `GridView` with **Pause**, **Resume**, **Next Buffer (Step)**, and **Detach** backpressure controls, sorting, filtering, in-grid **Find** (**Ctrl+F** / **⌘F**), **Transpose**, and Main-process **Export**, whose notice asks for the format (**CSV**, **TSV** or **JSON**). Rows that could not be delivered are counted in the note under the grid, also after **Stop** or a failure; they are missing from an export too. Where a limit is reached, the note says how many of the path's rows are shown, always the first ones; the run goes on with all of them. Once the run is over, a viewer shows the state of the run, unless you detached it. In a run that goes on, one whose Data Flow failed says **Ended**. Buffered rows are scrubbed automatically on panel close, new run start, or solution close. Column headers show the SSIS types (`i4`, `wstr(50)`), and a column starts wide enough for its type, not only for its first rows. A path's label shows a dot for an attached viewer beside its row count, and moves above or below the components where it does not fit between them.
  - Sorting keeps the full precision of signed and unsigned 64-bit integers (`DT_I8` and `DT_UI8`). Export uses the displayed row order and writes the file in chunks. In JSON the values of numeric columns are numbers with every runner, except those with more digits than most readers of JSON keep, which are text.
- **Execution Performance Heat Map & Parallel Container Gantt Timeline:** Local, Remote, and Hybrid runs record when each task started and ended, however short it was, and the totals of its loop iterations; on all platforms, click **Import SSISDB** in the Run Bar (or **Import SSISDB Run** in the **Timeline** dock) to import historical `SSISDB` execution statistics and 30-run baseline medians onto the open package, or click **Open in SSIS Studio** directly from any `SSISDB` Run Page, Failure Callout, Task Timeline row, or Execution Comparison row in SQL Workbench to jump straight to the matching Control Flow / Data Flow task and overlay that `execution_id`'s telemetry (complete with a floating, dismissible `SSISDB #<execution_id>` indicator chip on the canvas and an open/import prompt when the package is not yet open). Toggle **Heat Map** to color Control Flow and Data Flow nodes by execution intensity (amber for the slowest; red only for what failed), and inspect nested container concurrency, **Critical Path** (outlined bars with a **Crit** tag; red bars are failures), **Peak Parallelism**, throughput (`rows/s`), host origin badges, and baseline regression deltas (`+42% vs avg`) in the **Timeline** dock — clicking any bar pans directly to that node on the canvas. Tasks are listed in the order they ran. Of a run with more than 2,000 task runs the **Timeline** draws the first 2,000; the counts, the durations and the critical path cover all of it, unless a note calls them partial, and Peak Parallelism covers only what is drawn. A run of 10 ms or less has fractions of a millisecond on its axis, and the Run Bar shows the time of a finished run as the **Timeline** and the output do.

---

## Visual Studio SSDT Round-Trip Compatibility

Teams can adopt SSIS Studio alongside Visual Studio SSDT, `DTExec`, and `SSISDB` without locking the repository to Varia:

| Artifact or feature | Compatibility | Visual Studio SSDT & runtime behavior |
| --- | --- | --- |
| `.sln`, `.slnx`, `.dtproj`, `.dtsx`, `Project.params`, `.conmgr` | **Full SSDT Round-Trip** | Standard SSIS XML with zero proprietary XML extensions; opens and runs natively in Visual Studio SSDT, `DTExec`, and `SSISDB`. |
| `.varia/*.varia.json`, `.varia/linter.json`, `.varia/component-hints.json`, `.varia/plugins.lock.json` | **Varia-Enhanced (Ignored by SSDT)** | Holds canvas layout, script binding contracts, linter overrides, diff hints, and SHA-256 plugin pins separately so SSDT ignores them without `.dtsx` merge noise. |
| Packages with Windows-Only or Missing 3rd-Party Components | **Lossless Open on Every OS** | Unlike SSDT (which refuses to load packages with missing DLLs), Varia opens and saves any `.dtsx` losslessly on Windows, macOS, and Linux, surfacing `PORT000`–`PORT017` guidance in the Portability Drawer. |
| Cross-Project Blueprints (`blueprints/`) | **Full SSDT Round-Trip** | Template definitions stay in `blueprints/`; instantiated tasks expand into pure standard `.dtsx` XML with fresh `DTSID`, `RefId`, `lineageId`, and `VSTAProjectName` values. |
| Tier A Shared & Externalized Scripts (`net472`) | **Full SSDT Round-Trip** | Compiles standard embedded VSTA `BinaryCode` with zero-GAC `AssemblyResolve` into `.ispac` / built `.dtsx` outputs for SSDT, `DTExec`, and `SSISDB`; pure-IL Tier A scripts also run cross-platform via `Varia.Ssis.Engine.DtsFacade` or migrate 1-click to Tier B. |
| Tier B Modern `.NET 11` Scripts | **Varia-Enhanced (In-Process / Proxy)** | Executes in-process on `Varia.Ssis.Engine` across all OSes, and on `DTExec`/`SSISDB` (zero GAC) via an embedded `net472` proxy shim + `.NET 11` worker; edit C# source in Varia because VS VSTA only edits `net472`. |
| `EncryptSensitiveWithUserKey` / `EncryptAllWithUserKey` (DPAPI) | **Local Windows & Tier 2B RDS RemoteApp Only** | Bound to the creating Windows user profile; forwarded natively on local Windows `Varia.SsisHost` and **Tier 2B verified Windows Server RDS RemoteApp** (where `Varia.SsisHost` executes inside the authenticated Windows AD user's RDS session) with strict no-downgrade save checks, while failing closed across Cross-Platform, Tier 2A embedded streaming, and service-hosted remote RPCs (`PORT001`). Prefer `DontSaveSensitive` + `SSISDB` Environments or `EncryptSensitiveWithPassword` for teams. |
| Windows COM/ACE Drivers, WinForms Custom UIs & `SSISDB` Deploy Auth | **Windows Host / Auth Limits** | Authoring, Local `.NET` execution, Linter, Semantic Diff, Env Matrix, and `.ispac` builds run on Windows, Linux, and macOS; native COM/ACE drivers, MSDTC, COM Validate, and Tier 2 WinForms require Local Windows or a paired `VariaRemoteHostService` ([remote-ssis-host.md](remote-ssis-host.md)), and `SSISDB` deploy/import on box SQL Server requires Windows Auth or Kerberos (Error `27123`). |

---

## Cross-Platform Feature Matrix

| Feature | Windows | Linux | macOS |
| --- | --- | --- | --- |
| Workspace Switcher, Solution Explorer, Multi-project `.sln`/`.slnx`/`.dtproj` | Full | Full | Full |
| Non-blocking `safeStorage` Password Vault & Workspace Trust | Full | Full (keyring required for vault) | Full |
| Clean Git `.dtsx` + `.varia.json` layout sidecars | Full | Full | Full |
| PixiJS Control Flow, Data Flow, Interactive Column Lineage & Event Handlers | Full | Full | Full |
| Downstream Schema Propagation (In-Memory Plan + Single-Step Undo) | Full | Full | Full |
| Linked Shared Scripts, Binding Contracts, Solution Library & Blueprints | Full | Full | Full |
| Solution-Wide Search (`Ctrl+Shift+F`), Find All References (`Shift+F12`) & Quick Search | Full (`Ctrl+Q` included) | Full (`Ctrl+Shift+F`/`Shift+F12`) | Full (`⌘⇧F`/`⇧F12`) |
| Offline Best-Practices Linter (`SSIS001`–`SSIS012`, `.varia/linter.json`) | Full | Full | Full |
| Semantic SSIS Diff (Working Tree, Branch vs. Branch, GitHub/GHE PR Link, Offline Local File) | Full | Full | Full |
| Multi-Server Live `SSISDB` Environment Matrix & Typed T-SQL Sync | Full | Full (Kerberos for direct sync) | Full (Kerberos for direct sync) |
| Historical `SSISDB` Performance Heat Map & Gantt Timeline Import | Full | Full | Full |
| Native Calm Pro Editors (OS `DialogWindow`s, Monaco T-SQL & SQL IntelliSense) | Full | Full | Full |
| `Project.params`, Scoped Variables & Live SSIS Expression Editor | Full | Full | Full |
| Connection Managers Studio & SQL Workbench Bridges | Full | Full | Full |
| Test Connection (SQL Server via `SqlClient`) | Full | Full | Full |
| Test Connection (Windows OLE DB / ACE / Custom COM providers) | Full (`Varia.SsisHost` / Remote) | Via Remote Windows Host | Via Remote Windows Host |
| Metadata Refresh (`sp_describe_first_result_set` / Flat File) | Full | Full | Full |
| Metadata Refresh (`ManagedDTS` COM `ReinitializeMetaData`) | Full (`Varia.SsisHost` / Remote) | Via Remote Windows Host | Via Remote Windows Host |
| Dynamic Portability Analyzer (`PORT000`–`PORT017`), `PEReader` IL Scan & Tier A → B Migration | Full | Full | Full |
| Cross-Platform `.NET` Execution (`Varia.Ssis.Engine`, `Varia.Ssis.Runner`, `varia-ssis-run` CLI) | Full | Full | Full |
| Clean-Room `ManagedDTS` Facade & `.varia-ssis-pkg.zip` Cross-Platform Plugins | Full | Full | Full |
| Remote Windows Host Execution (`VariaRemoteHostService` mTLS / OS-`ssh`) & Hybrid Split | Full (Client + Opt-in Host) | Full (Client) | Full (Client) |
| Tier 1 Reflected Custom Extension Editor (Monaco) & Tier 2A/2B Remote WinForms | Full (Local WinForms + Remote) | Full (via Remote Host) | Full (via Remote Host) |
| Inline Monaco C# Editor (`Varia.Ssis.ScriptLangHost` Roslyn) | Full | Full | Full |
| Tier A (`net472`) & Tier B (`.NET 11`) Script Build (`ScriptBuildRunner`) | Full | Full (SSIS refs folder for Tier A) | Full (SSIS refs folder for Tier A) |
| Pure-.NET `.ispac` Build & Package Deployment Export | Full | Full | Full |
| Pre-Deploy Diff, `SSISDB` Deploy & `SSISDB` Import | Full (Windows Auth / Kerberos) | Full (Kerberos for box SQL Server) | Full (Kerberos for box SQL Server) |
| On-Demand COM Validate Package (`Executable.Validate`) | Full (`Varia.SsisHost` / Remote) | Via Remote Windows Host | Via Remote Windows Host |
| Local / Remote / Hybrid Execution, Subset Run, Live Data Viewers & Parallel Gantt | Full (Local Win, `.NET`, Remote, Hybrid) | Full (`.NET`, Remote, Hybrid) | Full (`.NET`, Remote, Hybrid) |
| Dynamic 3rd-Party Installed Extensions Discovery & Runtime Component Icons | Full (`Varia.SsisHost` / Remote) | Via Remote Windows Host | Via Remote Windows Host |

## Not built yet

- A 32-bit Windows host for legacy ACE/Excel drivers and extensions that install only as x86. The host is x64 only.
- Scale-out worker pools that route portable packages to Linux, macOS or container workers and Windows-only ones to
  Windows hosts. A run uses one local, remote or hybrid target.
