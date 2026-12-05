# SSIS Studio

SSIS Studio is a dedicated workspace inside Varia SQL Manager for authoring, scripting, packaging, deploying, and locally running SQL Server Integration Services (SSIS) solutions without Visual Studio or VSTA.

- **Cross-platform authoring and packaging (Windows, Linux, macOS):** Open or create `.sln`, `.slnx`, `.dtproj`, and standalone `.dtsx` files, design Control Flow and Data Flow graphs on a GPU canvas, trace interactive Column Lineage, edit `Project.params`, scoped variables, expressions, Connection Managers, and externalized C# scripts, build deterministic `.ispac` archives, and deploy to or import from `SSISDB`.
- **Windows native execution and COM tooling:** On Windows with a local SQL Server Integration Services runtime (`15.0` / `16.0` / `17.0` for SQL Server 2019–2025), Varia's isolated `.NET Framework 4.8` x64 sidecar (`Varia.SsisHost`) provides full `ManagedDTS` metadata validation (`ReinitializeMetaData`), dynamic **Installed Extensions** Toolbox discovery for 3rd-party Control Flow tasks and Data Flow components, classic WinForms `IDtsTaskUI` / `IDtsComponentUI` hosting, DPAPI protection, and local package execution with Pause-at-Start debugging.

Enable or hide the workspace switcher in **Tools › Options › Integration Services › Enable SSIS Studio workspace** (`ssisStudio.enabled`, on by default).

---

## Lossless Workspace Switcher

The title bar hosts a segmented switcher between **SQL Workbench** and **SSIS Studio** (shortcut **Ctrl+Shift+W**, **⌘⇧W** on macOS; command **Switch Workspace**).

Switching workspaces never destroys your work in either view:

- All live SQL Server and BigQuery connections, open query tabs, unsaved edits, in-memory result grids, popped-out windows, and `SSISDB` Operations monitors remain active while you work in SSIS Studio.
- Docked SQL live views automatically throttle to their background refresh interval while SQL Workbench is hidden (popped-out live windows stay at full cadence), hidden result grids report invisibility to `ResultVisibilityService`, and inactive PixiJS canvas tickers pause so switching incurs zero idle GPU load.

---

## Start Surface & Solution Explorer

When no solution is open, **SSIS Studio** opens on the **Start Page** with four entry actions, your pinned and recent workspaces, and **Local Toolchain & Runtime Readiness** cards:

- **Open Solution / Project:** Open a Visual Studio `.sln`, `.slnx`, or `.dtproj` file.
- **New SSIS Project:** Create a new solution or add a Project/Package Deployment Model `.dtproj` to the open solution with Clean-Git defaults.
- **Import from SSISDB / .ispac:** Stream a deployed project from a live SQL Server connection or unpack a local `.ispac` archive into a Clean-Git workspace.
- **Open Standalone .dtsx:** Inspect, edit, trace column lineage, or run a single package without creating a solution.

### Multi-Project Solutions, Load/Unload & Non-Blocking Encrypted Vault

Solution Explorer supports multi-project `.sln` and `.slnx` files with per-project **Load** / **Unload**, **Startup Project** selection, and live tree filtering:

- **Non-blocking encrypted unlock:** When a solution contains password-protected projects (`EncryptSensitiveWithPassword` or `EncryptAllWithPassword`, supporting both 3DES-CBC and AES-256-CBC), Varia attempts silent auto-unlock from the OS credential store first. Any project still needing a password opens inline in a **Locked** state without blocking the rest of the solution or chaining modal popups.
- **OS-encrypted Password Vault:** Clicking **Unlock Project…** lets you unlock one project (and optionally try the same password against other locked projects) and save it in Varia's OS-encrypted vault (`Manage Saved SSIS Passwords…`). Passwords are encrypted via Electron `safeStorage` and sealed to the project's canonical path and GUID/key; plaintext passwords never reach disk or the renderer UI.
- **External sibling projects:** If a `.sln` references a `.dtproj` outside the solution directory, Varia asks for explicit authorization before registering that folder, and opens it in Restricted Mode until you trust it.

---

## Workspace Trust (Restricted vs. Trusted Mode)

Every newly opened solution, project, or standalone package starts in **Restricted (Untrusted) Mode** so you can safely inspect untrusted Git repositories.

| Capability | Restricted Mode | Trusted Mode |
| --- | --- | --- |
| Open `.sln` / `.dtproj` / `.dtsx`, browse Solution Explorer | Allowed | Allowed |
| View Control Flow, Data Flow, Column Lineage & Event Handlers | Allowed | Allowed |
| View & edit XML properties, `Project.params`, variables & expressions | Allowed | Allowed |
| C# IntelliSense & compiler diagnostics (`AdhocWorkspace`, allowlisted refs) | Allowed | Allowed |
| Build C# scripts (`dotnet restore` / `dotnet build`) | Blocked | Allowed |
| Test Connection (prevents outbound NTLM/SSRF/COM probes) | Blocked | Allowed |
| Metadata Refresh (`ReinitializeMetaData` / `sp_describe_first_result_set`) | Blocked | Allowed |
| Build `.ispac`, Package Deployment export & `SSISDB` Deploy | Blocked | Allowed |
| Local Execution & Windows WinForms `IDtsTaskUI` editors | Blocked | Allowed |

Trust is stored per **exact canonical folder path** and is never inherited by parent folders or newly referenced external sibling projects. Click **Trust Folder** on the workspace banner (or **Revoke Folder Trust** from Solution Explorer's context menu) to change trust at any time.

---

## Clean Git Mode vs. Mixed-Team Mode

SSDT embeds volatile layout coordinates (`<DTS:DesignTimeProperties>`) and compiled script binary blobs inside `.dtsx` XML, producing noisy merge conflicts. SSIS Studio separates logical XML from presentation and build outputs:

- **Canonical deterministic `.dtsx` XML:** Saving logical changes emits stable, canonical XML while losslessly preserving unknown third-party `<DTS:ObjectData>` payloads and `DTSID`s.
- **Layout sidecars (`.varia/<Package>.dtsx.varia.json`):** Node positions, container collapse state, viewport camera, annotations, and script source pointers live in `.varia/*.varia.json`. On first open of an existing SSDT package, Varia seeds the initial layout once from `<DTS:DesignTimeProperties>`.
- **Clean Git Mode (default):** Strips `<DTS:DesignTimeProperties>` on save and keeps compiled script binaries out of source `.dtsx` (injecting them only into `bin/` outputs during build). Panning, zooming, auto-layout, or moving cards updates `.varia.json` without marking `.dtsx` dirty.
- **Mixed-Team compatibility:** When working alongside teammates who still open packages in Visual Studio / SSDT, packages seeded from `<DTS:DesignTimeProperties>` preserve their SSDT design-time layout cleanly without clobbering teammates' diagrams.

---

## Visual Designers: Control Flow, Data Flow, Column Lineage & Event Handlers

Opening a `.dtsx` package launches a hardware-accelerated PixiJS designer with three sub-tabs:

- **Control Flow:** Collapsible Sequence, For Loop, and Foreach Loop containers, precedence constraints (`Success`, `Failure`, `Completion`, `fx` expression badges, `AND` / `OR` evaluation), categorized SSIS Toolbox (drag-and-drop or double-click insertion), `<canvas>` minimap, `Ctrl+Click` multi-select, Undo/Redo, Auto-Layout, and an inline Selection Bar.
- **Data Flow & Interactive Column Lineage:** Renders Sources, Transforms, Destinations, and Data vs. Error Output paths. Click any column in the **Column Lineage Inspector** to highlight its full upstream origin and downstream hops across the canvas — tracking renames, Derived Column expressions, Data Conversion type casts, error branches, and diagnostics (`CYCLE_DETECTED`, `BROKEN_LINEAGE_ID`, `DANGLING_PROPERTY_LINEAGE_ID`, `MISSING_EXTERNAL_COLUMN`).
- **Explicit Metadata Refresh:** Never runs automatically on open. In Trusted Mode, click **Refresh Metadata** on a Data Flow task to invoke `Varia.SsisHost` `ReinitializeMetaData` on Windows, or cross-platform constant parameterized `sp_describe_first_result_set` / Flat File column inference.
- **Event Handlers:** Author and manage package-level and executable-level event handlers (`OnError`, `OnPreExecute`, `OnPostExecute`, `OnWarning`, etc.) on the same Control Flow canvas.
- **Installed Extensions Toolbox Discovery & Component-Registered Icons (Windows):** In Trusted Mode on Windows with a local SSIS runtime, both the Control Flow and Data Flow Toolboxes include a collapsible **Installed Extensions** section populated dynamically from `Varia.SsisHost` via `ManagedDTS` (verified live against the SQL Server 2025 Feature Pack for Azure). Component-registered icons are read strictly at runtime in memory from already-installed assemblies and native DLL icon resources (never bundled into Varia), normalized to bounded PNG data URIs, and rendered across the Toolboxes, PixiJS Control Flow & Data Flow canvases, and Connection Managers—with instant fallback to Varia's generic Calm Pro icons whenever an icon is unavailable, fails to decode, or on non-Windows platforms. Discovered 3rd-party Control Flow tasks and Data Flow Sources, Transforms, and Destinations support drag-and-drop or click insertion, are session-cached per target SQL Server version band without breaking zero-MB standby idle behavior, and stay gated in Restricted Mode.

---

## Native Calm Pro Editors & Windows WinForms Fallback

Double-clicking a task, precedence constraint, or Data Flow component (or clicking **Edit** in the Selection Bar) opens its dedicated Calm Pro editor in a **resizable and maximizable OS dialog window** (remembering your last window size and screen position across opens, with **Escape** / **⌘W** close support):

- **Control Flow editors:** Execute SQL Task (with Varia's full Monaco T-SQL editor honoring **Tools › Options › Text Editor › Monaco Advanced** settings plus live SQL Indexer IntelliSense when connected in SQL Workbench, parameter mapping, result set mapping, and one-click **Open in SQL Workbench**), For Loop, Foreach Loop, and Precedence Constraint.
- **Data Flow editors:** OLE DB Source & Destination, Flat File Source & Destination, Derived Column, Lookup, and Conditional Split.
- **Universal Property Grid:** Every native editor includes a **Properties Grid** toggle, and third-party or uncommon tasks open directly in the cross-platform Property Grid.
- **Windows WinForms `IDtsTaskUI` / `IDtsComponentUI` fallback:** On Windows in Trusted Mode, click **Open Native SSIS Editor (WinForms)…** to host the installed SSIS runtime's classic WinForms dialog inside `Varia.SsisHost`. While the WinForms dialog is active, Varia displays an interactive in-page overlay (never freezing the main window) with **Bring Dialog to Front** and **Force-Close WinForms Host** recovery controls; canceling leaves package XML untouched.

---

## Project Parameters, Scoped Variables & Expression Editor

- **`Project.params` tab:** Manage project-level parameters (`$Project::*`), data types, Required flags, protection levels, and simulated `SSISDB` environment override previews. Sensitive parameters (`SSIS:Sensitive="1"`) display as **Masked (has value)**; decrypted values are never sent from the backend to the UI, and edits travel strictly through write-only secret slots.
- **Scoped Package Variables dock:** Filter by Package, Container, or Data Flow scope, toggle read-only `System::` variables, inspect live evaluated previews, and launch the Expression Editor on any variable via its inline **fx** button.
- **Re-Imagined Expression Editor:** Opens in a resizable, maximizable OS dialog window with syntax-highlighted SSIS expression input, **live evaluation on keystroke** via `Varia.Ssis.Core`, clickable error/warning diagnostics, an **Interactive Test Overrides** sandbox (including forced `NULL` propagation checks), and a searchable 3-column double-click picker for variables/parameters, functions, and `DT_*` type casts.

---

## Connection Managers Studio & SQL Workbench Bridges

The bottom **Connection Managers Tray** and full **Connection Managers** tab manage Project (`.conmgr`) and Package-scoped connection managers (OLE DB, ADO.NET, Flat File, File, Excel, HTTP, SMTP, and Custom):

- **Write-only credentials:** Passwords are never displayed back in the UI and travel only over write-only secret slots.
- **Parameterized `fx` expressions:** Click **Expr** / **Add Expression** to bind `ConnectionString`, `ServerName`, `InitialCatalog`, and other properties using the SSIS Expression Editor.
- **Test Connection (Trusted Mode):** Tests SQL Server connections cross-platform via `Microsoft.Data.SqlClient` and non-SQL Windows OLE DB/custom providers via `Varia.SsisHost`.
- **Open in SQL Workbench:** One click jumps straight to SQL Workbench using a matching saved Varia connection without exposing connection passwords to the renderer.

---

## Externalized C# Scripts & Two-Tier Script Engine

Script Task and Data Flow Script Component code lives as clean Git-tracked `.cs` files + `varia.script.json` manifests under `scripts/<Package>/<Task>/` (with auto-generated read-only `DtsVariables.g.cs` and `BufferWrapper.g.cs` wrappers).

### Isolated Roslyn Editor (`Varia.Ssis.ScriptLangHost`)

Opening a script from Solution Explorer opens Varia's inline Monaco C# editor backed by the lazy-spawned `.NET 11` **`Varia.Ssis.ScriptLangHost`** sidecar:

- Live compiler diagnostics, squiggles, IntelliSense completion, hover tooltips, and cross-project **Go to Definition (F12)** into solution-local shared C# class libraries.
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

## Local Execution & Pause-at-Start Debugging (Windows)

In Trusted Mode on Windows with a local SSIS runtime installed, the package designer's **Run Bar** drives isolated execution through `Varia.SsisHost`:

- **Run scopes:** Run the full **Package**, a single selected **Container**, or a `Ctrl+Click` **Selected Subset** (disabled non-selected tasks in memory while preserving package variables and connection managers).
- **Zero plaintext temp files:** Packages and unlocked credentials transfer in memory (`LoadFromXml` / `OpenProject(MemoryStream)`, using bounded zeroed chunked staging above 2 MiB).
- **Live progress & row counts:** Streams `IDTSEvents` messages, task status badges, and batched Data Flow row counts onto the Control Flow and Data Flow canvases and the **Build & Execution Output** dock.
- **Pause at Start:** Toggle **Pause at Start** before running to halt right before execution begins. Varia displays a banner with both the **`Varia.SsisHost` PID** and (when applicable) the **`.NET` Script Proxy PID**, along with **Copy PID**, **Resume**, and **Stop** so you can attach JetBrains Rider, VS Code, or Visual Studio cleanly.

---

## Cross-Platform Feature Matrix

| Feature | Windows | Linux | macOS |
| --- | --- | --- | --- |
| Workspace Switcher, Solution Explorer, Multi-project `.sln`/`.slnx`/`.dtproj` | Full | Full | Full |
| Non-blocking `safeStorage` Password Vault & Workspace Trust | Full | Full (keyring required for vault) | Full |
| Clean Git `.dtsx` + `.varia.json` layout sidecars | Full | Full | Full |
| PixiJS Control Flow, Data Flow, Interactive Column Lineage & Event Handlers | Full | Full | Full |
| Native Calm Pro Editors (OS `DialogWindow`s, Monaco T-SQL & SQL IntelliSense) | Full | Full | Full |
| `Project.params`, Scoped Variables & Live SSIS Expression Editor | Full | Full | Full |
| Connection Managers Studio & SQL Workbench Bridges | Full | Full | Full |
| Test Connection (SQL Server via `SqlClient`) | Full | Full | Full |
| Test Connection (Windows OLE DB / ACE / Custom COM providers) | Full (`Varia.SsisHost`) | — | — |
| Metadata Refresh (`sp_describe_first_result_set` / Flat File) | Full | Full | Full |
| Metadata Refresh (`ManagedDTS` COM `ReinitializeMetaData`) | Full (`Varia.SsisHost`) | — | — |
| Inline Monaco C# Editor (`Varia.Ssis.ScriptLangHost` Roslyn) | Full | Full | Full |
| Tier A (`net472`) & Tier B (`.NET 11`) Script Build (`ScriptBuildRunner`) | Full | Full (SSIS refs folder for Tier A) | Full (SSIS refs folder for Tier A) |
| Pure-.NET `.ispac` Build & Package Deployment Export | Full | Full | Full |
| Pre-Deploy Diff, `SSISDB` Deploy & `SSISDB` Import | Full (Windows Auth / Kerberos) | Full (Kerberos for box SQL Server) | Full (Kerberos for box SQL Server) |
| Local Execution, Partial Subset Run & Pause at Start | Full (`Varia.SsisHost`) | — | — |
| Classic WinForms `IDtsTaskUI` / `IDtsComponentUI` Hosting | Full (`Varia.SsisHost`) | — | — |
| Dynamic 3rd-Party Installed Extensions Toolbox Discovery | Full (`Varia.SsisHost`) | — | — |
