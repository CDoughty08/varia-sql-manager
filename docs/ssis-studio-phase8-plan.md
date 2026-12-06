# SSIS Studio Phase 8+ Plan — Cross-Platform `.NET` SSIS Runtime, Dynamic Portability Analyzer & Opt-In `VariaRemoteHostService`

> **Status:** Draft Implementation Plan (ready for adversarial review before execution)
> **Integration Branch:** `prerelease/cp-ssis-runtime` (branched from `main` @ `6eea8d93f`, post-PR `#841`)
> **Base Worktree:** `C:\Users\CDoug\.gemini\antigravity\worktrees\varia_sql_manager\cp_ssis_runtime`
> **Release Rule:** Keep this plan intact on `prerelease/cp-ssis-runtime` during integration; remove only when promoting the final prerelease branch to `main`.

---

## 1. Architecture & Settled Design Decisions

Phase 8+ extends Varia SSIS Studio from Windows-only local execution (`Varia.SsisHost` / `ManagedDTS`) to a **3-Mode Unified Execution Architecture** supporting Windows, Linux, and macOS behind one shared RPC & telemetry contract (`ISsisExecutionProvider` / Protocol v2 `ssisHost.*` frames). Varia's **Run Bar**, **Grouped `Build & Execution Output`**, **Live Data Viewers (`GridView`)**, **Live Heat Map & Parallel Container Gantt**, and **Problems Panel** behave identically regardless of where a package executes.

### Settled Design Decisions
1. **Delivery Sequence:**
   - **Phase 8A — Dynamic Portability Analyzer & Execution Router** (`SsisPortabilityAnalyzer` + `PEReader` IL scanner + `ISsisExecutionProvider` abstraction + Run Bar Portability Badge & Execution Target Picker + 1-click *Tier A → Tier B* Roslyn migration helper).
   - **Phase 8B — Opt-In `VariaRemoteHostService`** (fastest path to **100% SSIS execution, Live Data Viewers, Validate Package, Metadata Refresh, Test Connection, and Extension/Icon Discovery** on macOS, Linux, and SSIS-less Windows workstations).
   - **Phase 8C — `Varia.Ssis.Engine` Core + Headless `varia-ssis-run` CLI** (Control Flow DAG, containers, precedence constraints, event handlers, built-in managed tasks, Tier B `.NET` scripts in-process, and standalone CLI runner for Linux/Docker CI).
   - **Phase 8D — `Varia.Ssis.Engine` Vectorized Data Flow Pipeline + Native Live Data Viewers + Differential Parity Harness** (managed pipeline transforms, `SqlClient`/`SqlBulkCopy`, Flat File, ODBC, native zero-splice Data Viewers, and byte-for-byte parity tests against live Windows `DTExec`).
   - **Phase 8E — Clean-Room `ManagedDTS` `AssemblyLoadContext` Facade & Signed Plugin Bundles** (runs pure-IL `net472` custom tasks & Tier A scripts without recompiling + SHA-256-verified `.varia-ssis-pkg.zip` plugin store + `externalTools` probes).
   - **Phase 8F — Task-Level Hybrid Split Execution, Full Parity Suite & Release Gate** (proxies individual Windows-only tasks inside an otherwise cross-platform package to `VariaRemoteHostService` with variable sync and differential parity validation, plus smoke/docs/Getting Started updates).

2. **Remote Host Transport & User Identity (No Custom SSH Server in Varia):**
   - Varia **never** implements or embeds its own SSH daemon (avoiding a high-risk custom cryptographic server surface and Windows' lack of a default enabled OpenSSH Server).
   - **Primary Transport (Personal Dev Workstations AND Team Runners):** **`VariaRemoteHostService`** — a modern `$(VariaNetTargetFramework)` Kestrel **TLS 1.3 + mandatory Mutual TLS (mTLS) over HTTP/2** daemon wrapping local `Varia.SsisHost.exe` per run. Supports two opt-in host installation modes chosen by the user on the Windows host:
     - **User-Session Auto-Start Mode (Personal Workstation — Zero Admin Required):** Starts automatically under the developer's own logged-in Windows account (HKCU logon task / tray runner). Because it runs in the developer's own Windows security context, **Windows Integrated Authentication (`SSPI`/Kerberos to SQL Server & `SSISDB`), DPAPI `EncryptSensitiveWithUserKey`, user network shares, and user-installed drivers all work identically to local execution.**
     - **Windows Service Mode (`varia-remote-host install --service`):** Runs unattended even when logged out — configured as **either** `Log On As <DOMAIN\user>` (preserving Windows Integrated Auth & Kerberos on a personal dev box or dedicated workstation) **or** a dedicated low-privilege service account / gMSA on a shared team server (**NEVER `NT AUTHORITY\SYSTEM`**).
   - **Optional Companion Transport (Power-User Zero-Firewall Mode):** For hosts that *already* have Windows OpenSSH Server (or a corporate SSH bastion) enabled, Varia Desktop can optionally invoke the client OS's native `ssh` binary to tunnel to `VariaRemoteHostService`'s loopback listener (`127.0.0.1:47921`) with zero LAN firewall rules.

3. **OLE DB → `Microsoft.Data.SqlClient` Translation Policy:**
   - **Local `.NET` Cross-Platform Engine (`Varia.Ssis.Engine`):** Automatically translates SQL Server OLE DB providers (`MSOLEDBSQL`, `MSOLEDBSQL.1`, `SQLNCLI11`, `SQLOLEDB`) to `Microsoft.Data.SqlClient` (and `SqlBulkCopy` for FastLoad) by default, surfacing an explicit Portability Badge info note (`MSOLEDBSQL → SqlClient`) so users always know translation is active.
   - **Remote Windows Host (`VariaRemoteHostService`) & Local Windows (`Varia.SsisHost`):** **ZERO translation.** Both invoke real native Microsoft `ManagedDTS` and the host's real Windows OLE DB/COM/ACE drivers completely untouched.

4. **Full Parity & Differential Testing (Including Hybrid Execution):**
   - Single-engine package-level routing ships first (8A–8D), backed by a mandatory **Differential Parity Test Harness** (`SsisEngineParityLiveChecks`) executing identical packages through `Varia.Ssis.Engine` (`.NET`) AND real Windows `DTExec` / `Varia.SsisHost` on live SQL Server, asserting parity across output tables, row counts, `NULL`s, codepages, truncation/error-row redirects, variable mutations, event sequences, and exit codes.
   - **Task-Level Hybrid Split Execution** (8F) is explicitly planned and gated by the same differential parity test harness so mixed packages (e.g., 1 legacy Access/Excel extract task + 10 cross-platform `.NET` tasks) are proven end-to-end rather than deferred indefinitely.

5. **Single `.NET` Upgrade Path Compliance (Strict Repo Invariant):**
   - Every new modern `.NET` project (`Varia.Ssis.Engine`, `Varia.Ssis.Runner` / `varia-ssis-run`, `Varia.SsisRemoteHost`, `Varia.Ssis.Engine.DtsFacade`, and their tests) **MUST**:
     - Live under `backend/` and register in `Varia.SqlManager.slnx`.
     - Declare `<TargetFramework>$(VariaNetTargetFramework)</TargetFramework>` (inheriting directly from [backend/Directory.Build.props](file:///C:/Users/CDoug/.gemini/antigravity/worktrees/varia_sql_manager/cp_ssis_runtime/backend/Directory.Build.props#L8) — **NEVER hardcode `net11.0`**!).
     - Participate in `Directory.Packages.props` Central Package Management (`ManagePackageVersionsCentrally=true`, zero inline `Version=` attributes) and `packages.lock.json` (`RestorePackagesWithLockFile=true`, verified by `dotnet restore --locked-mode`).
     - Co-locate published self-contained apphosts into `artifacts/release-backend` with `build/backend-check.cjs` enforcing `depsVersionConflicts` across all co-located apphosts so upgrading Varia to `.NET 12+` remains a **single-line edit** in `backend/Directory.Build.props` (+ lock-file restore).

```mermaid
flowchart TB
  subgraph Client["Varia Desktop (Windows / Linux / macOS)"]
    RunBar["RunBar · Portability Badge · Execution Target Picker"]
    Portability["SsisPortabilityAnalyzer\n(Graph + MetadataReader IL Scan + Target Capabilities)"]
    Router["Electron Main ISsisExecutionProvider Router\n(Shared ssisHost.* Protocol v2 Contract)"]
    UI["Unified Live Telemetry UI\n(Grouped Output · Live Data Viewers · Live Heat Map & Gantt · Problems)"]
  end

  RunBar --> Portability --> Router --> UI

  subgraph LocalCP["Local Cross-Platform (.NET $(VariaNetTargetFramework))"]
    Engine["Varia.Ssis.Engine + Varia.Ssis.Runner (varia-ssis-run)\n• Control Flow + SsisExpressionEvaluator\n• Vectorized Data Flow + Native Data Viewers\n• Tier B In-Process + Clean-Room IL Facade\n• Auto OLE DB (SQL Server) → SqlClient"]
  end

  subgraph LocalWin["Local Windows Native (net48)"]
    WinHost["Varia.SsisHost.exe (ManagedDTS 15–17)\n• Zero Translation · Native COM / OLE DB / ACE"]
  end

  subgraph RemoteWin["Opt-In Remote Windows Host"]
    RemoteHost["VariaRemoteHostService ($(VariaNetTargetFramework) Kestrel)\n• TLS 1.3 + Mandatory mTLS (or optional OS-ssh tunnel)\n• User-Session Auto-Start OR Windows Service (Log On As user / gMSA)\n• Wraps local Varia.SsisHost.exe + WindowsJobObject + Audit Log\n• Zero Translation · Full Validate / Metadata / Extensions / Data Viewers"]
  end

  Router -->|"Cross-Platform / Forced .NET"| Engine
  Router -->|"Local Windows"| WinHost
  Router -->|"mTLS HTTP/2 (or OS-ssh)"| RemoteHost
```

---

## 2. Detailed Technical Design by Pillar

### 2.1 Single `.NET` Upgrade Path & Packaging Invariants
- **Projects added to `Varia.SqlManager.slnx`** (all using `<TargetFramework>$(VariaNetTargetFramework)</TargetFramework>`, Central Package Management, `packages.lock.json`, `TreatWarningsAsErrors=true`):
  - `backend/Varia.Ssis.Engine/Varia.Ssis.Engine.csproj` — Pure cross-platform class library (Control Flow, Data Flow, Expression runtime, Portability Analyzer runtime hooks, native Data Viewer session). Zero Electron or ASP.NET dependencies.
  - `backend/Varia.Ssis.Engine.DtsFacade/Varia.Ssis.Engine.DtsFacade.csproj` — Clean-room managed `Microsoft.SqlServer.Dts.*` shim types loaded dynamically via collectible `AssemblyLoadContext`.
  - `backend/Varia.Ssis.Runner/Varia.Ssis.Runner.csproj` — Thin executable (`varia-ssis-run` / `Varia.Ssis.Runner`) supporting **two modes**:
    1. `--rpc` (framed Protocol v2 MsgPack sidecar over stdin/stdout for Varia Desktop on Windows, Linux, and macOS).
    2. `run <package.dtsx|project.ispac> [--package <name>] [--param ...] [--env ...] [--json-events]` (standalone headless CLI for Linux CI/Docker/Kubernetes!).
  - `backend/Varia.SsisRemoteHost/Varia.SsisRemoteHost.csproj` — Windows-targeted (`$(VariaNetTargetFramework)-windows` or `$(VariaNetTargetFramework)` with Windows runtime guard) opt-in Kestrel TLS 1.3 + mTLS host & Windows Service (`Microsoft.Extensions.Hosting.WindowsServices`) spawning local `Varia.SsisHost.exe`.
- **Co-Located Multi-Apphost Packaging (`scripts/package-prepare.mjs` + `build/backend-check.cjs` + `tests/release-workflow.test.ts`):**
  - Publish `Varia.Ssis.Runner` into `artifacts/release-backend` alongside `Varia.Backend` and `Varia.Ssis.ScriptLangHost` so all three share one self-contained `.NET` runtime (~1–3 MB incremental app footprint instead of duplicating the 80 MB runtime!).
  - Extend `build/backend-check.cjs` (`checkApphost` + `depsVersionConflicts`) to verify `Varia.Ssis.Runner` matches the exact `$(VariaNetTargetFramework)` and RID of `Varia.Backend` and `Varia.Ssis.ScriptLangHost`.
  - Publish `Varia.SsisRemoteHost` on Windows builds (as a standalone opt-in installer/CLI bundle in `artifacts/release-remote-host` / `resources/remote-host` on Windows only, never started automatically).
  - Verify `tests/release-workflow.test.ts`, `scripts/packaged-smoke.mjs`, and `scripts/appimage-check.mjs` stay 100% synced.

---

### 2.2 Dynamic Portability Analyzer & Execution Target Router (Phase 8A)
- **Static & IL Analyzer (`backend/Varia.Ssis.Core/Portability/`):**
  - `SsisPortabilityModels.cs` & `SsisPortabilityAnalyzer.cs`: Cross-platform offline analyzer (< 50 ms) walking `.dtsx`, `.dtproj`, `.conmgr`, `Project.params`, and externalized/embedded scripts.
  - `IlPortabilityScanner.cs`: Uses `System.Reflection.Metadata.PEReader` + `MetadataReader` (**zero assembly loading / zero execution — safe even in Restricted Mode!**) to inspect compiled `net472` custom task DLLs and embedded/staged Tier A script binaries for:
    - `[DllImport]` / `MethodAttributes.PinvokeImpl` native P/Invoke calls
    - Forbidden Windows-only namespaces/types (`System.Windows.Forms`, `PresentationFramework`, `System.Drawing`, `Microsoft.Win32.Registry`, `System.EnterpriseServices`, `System.Management`, `System.Data.OleDb`, `System.Runtime.InteropServices.ComTypes`, `System.DirectoryServices`, `Marshal.GetActiveObject`, `Type.GetTypeFromProgID`)
    - `Microsoft.SqlServer.Dts.*` API surface outside `Varia.Ssis.Engine.DtsFacade`'s supported allowlist
  - **4-Tier Classification (Per-Node + Whole-Package):**
    1. `nativeCrossPlatform` (🟢): Runs natively on `Varia.Ssis.Engine` (`.NET`) across Linux/macOS/Windows.
    2. `translatedCrossPlatform` (🔵): Runs on `Varia.Ssis.Engine` with transparent managed translation or clean-room IL facade (e.g., `MSOLEDBSQL → SqlClient`, pure-IL `net472` custom task).
    3. `windowsRequired` (🟠): Requires native Microsoft `ManagedDTS` (Local Windows `Varia.SsisHost` or Remote `VariaRemoteHostService`) — e.g., COM/C++ Data Flow components, `Microsoft.ACE.OLEDB` Excel/Access, MSDTC distributed transactions, WMI/SMO/MSMQ/SSAS/Fuzzy transforms, Windows-API P/Invoke/WinForms scripts, `EncryptSensitiveWithUserKey` DPAPI.
    4. `missingDependency` (🔴): Missing custom component bundle, missing `externalTools` CLI binary on the chosen target, or unmapped Windows drive-letter path (`C:\...`) on a POSIX target.
- **Dynamic Target Capability Matching:**
  - Every provider (`localCrossPlatform`, `localWindows`, `remoteWindows`) returns `SsisExecutionTargetCapabilities` (`targetId`, `kind`, `os`, `arch`, `ssisBand`, `supports32BitRuntime`, `installedProviders`, `installedExtensions`, `installedTools`, `supportsWindowsAuth`, `supportsDpapiUserKey`, `supportsMsdtc`, `latencyMs`).
  - `SsisPortabilityAnalyzer.EvaluateForTarget(staticReport, capabilities)` produces an actionable target-specific verdict with click-to-jump node IDs and remediation actions (e.g., *Switch target to `win-etl-01`*, *Migrate Script to Tier B (.NET)*, *Override `$Project::InputDir`*).
- **1-Click Tier A → Tier B Roslyn Script Migration Helper (`backend/Varia.Ssis.Core/Scripts/ScriptTierMigrator.cs`):**
  - Analyzes an externalized Tier A `net472` C# script, flags any Windows-only APIs upfront, rewrites `Dts.Variables[...]` / `ScriptResults` / `Input0Buffer` boilerplate to `Varia.Ssis.ScriptSdk` (`SsisScriptTaskBase` / `SsisScriptComponentBase` + Declared Binding Contract), previews the diff in `MonacoDiffField`, and updates `varia.script.json` only on explicit user confirmation.
- **Unified Electron Main Router (`src/main/ssis-studio/execution-router.ts`):**
  - Introduces `ISsisExecutionProvider` (`probeCapabilities`, `stageSnapshot`, `runExecution`, `cancelExecution`, `controlDataViewer`, `validatePackage`, `refreshMetadata`, `testConnection`, `listExtensions`).
  - Wraps existing `src/main/ssis-host/supervisor.ts` as `LocalWindowsExecutionProvider`, leaving all existing Windows behavior 100% unchanged while plugging in `RemoteWindowsExecutionProvider` (8B) and `LocalCrossPlatformExecutionProvider` (8C).
- **UI (`RunBar.tsx` + `PortabilityDrawer.tsx`):**
  - Adds a compact **Portability Badge** + **Execution Target Picker** (`Auto | Local .NET | Local Windows | Remote: <host>`) to `RunBar` (preserving single-row layout at `1280px` and spacious layout at `1920×1080`).

---

### 2.3 Opt-In `VariaRemoteHostService` (Phase 8B)
- **Host Binary (`backend/Varia.SsisRemoteHost/`, `$(VariaNetTargetFramework)`):**
  - Modern ASP.NET Core / Kestrel server with **TLS 1.3 + mandatory Mutual TLS (`ClientCertificateMode.RequireCertificate`)** over HTTP/2 WebSockets (carrying exact Protocol v2 MsgPack frames — zero protocol translation!).
  - **Zero Translation:** Passes staged `.dtsx` / `.ispac` payloads straight to local `Varia.SsisHost.exe` (`net48`) so native Windows OLE DB, ACE/Excel, COM/C++ 3rd-party transforms, 32-bit/64-bit SSIS runtimes, and `ManagedDTS` execute with **100% native Microsoft fidelity**.
  - **Two Opt-In Host Run Modes:**
    1. **User-Session Auto-Start (`varia-remote-host install --user` or Varia UI "Enable Remote SSIS Host on This PC"):** Registers a per-user logon task (`HKCU`) running as the logged-in developer's Windows user — **zero Admin UAC needed for loopback/high-port binding**; inherits Windows Integrated Auth (`SSPI`/Kerberos), DPAPI `UserKey`, and user shares natively!
    2. **Windows Service (`varia-remote-host install --service [--account DOMAIN\user | --gmsa DOMAIN\svc$]`):** Uses `Microsoft.Extensions.Hosting.WindowsServices` (`UseWindowsService()`). Runs unattended even when logged out under either the user's explicit Windows account (`Log On As` — preserving Windows Auth/Kerberos) or a low-privilege gMSA/service account. **Hard-refuses `NT AUTHORITY\SYSTEM` at startup!**
  - **Optional OS-`ssh` Loopback Tunnel Companion (Zero Firewall Ports):**
    - On macOS/Linux/Windows clients, a remote host profile can specify `transport: 'mtls' | 'ssh-tunnel'`.
    - In `ssh-tunnel` mode, Varia spawns the client OS's absolute `ssh` binary (`execFile`, scrubbed env, `BatchMode=yes`, `StrictHostKeyChecking=yes`, no shell interpolation) forwarding a local ephemeral port to `127.0.0.1:47921` on the Windows host (where `VariaRemoteHostService` listens loopback-only with mTLS still enabled end-to-end!). Varia **never** runs a custom SSH server.
- **Zero-Friction Out-of-Band Pairing Flow:**
  1. User clicks **Enable Remote Host** (or runs `varia-remote-host pair`) on the Windows host → generates a single-use 10-minute pairing code + displays the host's SHA-256 TLS cert fingerprint.
  2. On macOS/Linux/Windows client, user opens **SSIS Studio › Remote Execution Hosts…**, enters `<host>:47921` + pairing code + verifies fingerprint → client generates an ECDSA P-256 keypair in memory, submits CSR over pinned TLS 1.3, receives signed client cert stored in OS Credential Store (`safeStorage` / Keychain / Secret Service / DPAPI — never plaintext on disk!), and immediately probes `SsisExecutionTargetCapabilities`.
- **Hardened Security & Resource Governance (`remote-host.policy.json`):**
  - Disabled by default; explicit user enablement required.
  - Per-run isolated `Varia.SsisHost.exe` child attached to a `WindowsJobObject` (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) so client disconnect, cancel, or timeout kills the entire process tree including `ScriptProxy` workers.
  - Configurable quotas: `maxConcurrentRuns` (default `2`), `maxStagedPayloadBytes` (`256 MiB`), `maxRunDurationSeconds` (`1800`), `allowExecuteProcess` (configurable boolean), `allowedClientCertThumbprints` (allowlist, instant revocation via `varia-remote-host revoke <id>`).
  - In-memory zeroed staging (`StageStore` + `CryptographicOperations.ZeroMemory`); never persists caller secrets or decrypted packages to disk.
  - **Workspace Trust Gate:** Varia Desktop refuses to dispatch packages from Restricted (Untrusted) workspaces to any remote host.
  - **Immutable Audit Log:** Records timestamp, client cert CN/thumbprint, remote IP, RPC method, package name, staged payload SHA-256, start/end, exit code, and cancellation to Windows Event Log / JSONL audit log (zero secrets or Data Viewer row payloads logged).
  - **Path Handling for Cross-OS Runs:** Supports explicit parameter/variable overrides at run time (reusing existing override infrastructure) plus optional explicitly-approved ephemeral input/output file staging (`<= 64 MiB` total, strictly inside per-run temp sandbox, wiped in `finally`).
- **Full Remote Feature Unlock for macOS & Linux:**
  - Remote **Run Package** / **Run Selected** + **Live Grouped Output** + **Live Data Viewers (`GridView`)** + **Live Heat Map & Parallel Gantt**
  - Remote **Validate Package** (`ssisHost.exec.validate`)
  - Remote **Refresh Metadata** (`ssisHost.metadata.refresh`)
  - Remote **Test Connection** (`ssisHost.conn.test` — including Windows-only OLE DB/ACE drivers!)
  - Remote **Installed Extensions & Runtime Component Icon Discovery** (`ssisHost.extensions.list` — so macOS/Linux designers even display native SQL Server 2025 / Azure Feature Pack component icons fetched from their paired Windows host!)

---

### 2.4 `Varia.Ssis.Engine` Core & Standalone CLI `varia-ssis-run` (Phase 8C)
- **Control Flow Runtime (`backend/Varia.Ssis.Engine/ControlFlow/`):**
  - `SsisEnginePackageRunner.cs`: Loads `.dtsx` / `.ispac` (decrypting password-protected packages in memory via `SsisPasswordCryptoProvider`), resolves `$Project::*` and `$Package::*` parameters + environment overrides, initializes `System::*` variables (`PackageName`, `StartTime`, `ExecutionInstanceGUID`, `MachineName`, `UserName`, `TaskName`, `Propagate`, `ErrorCode`, `ErrorDescription`, etc.).
  - **DAG Scheduler (`PrecedenceConstraintScheduler.cs`):** Evaluates `Success` / `Failure` / `Completion` + `Expression` / `ExpressionAndConstraint` / `ExpressionOrConstraint` + `LogicalAnd` (AND vs. OR join semantics), honors `MaxConcurrentExecutables`, `Disable`, `FailPackageOnFailure`, `FailParentOnFailure`, `MaximumErrorCount`, and `DelayValidation`.
  - **Containers:** `Sequence`, `ForLoop` (`InitExpression` / `EvalExpression` / `AssignExpression`), `ForEachLoop` (`File`, `Item`, `ADO` full-result-set / DataTable, `From Variable`, `NodeList`).
  - **Event Handlers:** `OnPreExecute`, `OnPostExecute`, `OnError`, `OnWarning`, `OnInformation`, `OnVariableValueChanged` with SSIS `Propagate` bubbling.
  - **Telemetry & Performance Spans:** Emits the **exact same** `NodeStatusItem`, `ExecutionLogItem`, `PathRowCountItem`, `startedAtMs`/`endedAtMs`, bounded `spans` (`maxSpans = 2_000`), and aggregated `nodeStats` structures as `Varia.SsisHost` so Live Grouped Output, Live Heat Map, and Live Parallel Container Gantt work with zero UI forks!
- **Built-In Managed Control Flow Tasks (`backend/Varia.Ssis.Engine/Tasks/`):**
  - `ExecuteSqlTaskExecutor.cs`: Auto-translates SQL Server OLE DB (`MSOLEDBSQL`/`SQLNCLI11`/`SQLOLEDB`) → `Microsoft.Data.SqlClient` (mapping `?` positional OLE DB parameters cleanly to `@p0..@pN` or ADO.NET named params!), supports `ADO.NET` and `ODBC` (`System.Data.Odbc`), result sets (`None`, `SingleRow`, `FullResultSet` → `DataTable` for `ForEach ADO`, `XML`), `TimeOut`, `BypassPrepare`, `SqlStatementSourceType` (`DirectInput`, `Variable`, `FileConnection`).
  - `ExpressionTaskExecutor.cs`: Evaluates via `SsisExpressionEvaluator` and updates target `User::*` variable.
  - `ScriptTaskExecutor.cs`: Runs **Tier B (`.NET`)** compiled script assemblies directly in-process inside a collectible `AssemblyLoadContext` (`Varia.Ssis.ScriptSdk` `SsisScriptTaskBase` — zero named-pipe overhead, full `FireInformation`/`FireWarning`/`FireError`/`Variables`/`Connections`!).
  - `FileSystemTaskExecutor.cs`, `ExecuteProcessTaskExecutor.cs` (with cancellation process-tree kill), `ExecutePackageTaskExecutor.cs` (project & file ref), `FtpTaskExecutor.cs`, `SendMailTaskExecutor.cs`, `HttpWebTaskExecutor.cs`.
- **Dual-Mode Executable (`backend/Varia.Ssis.Runner/` — `varia-ssis-run`):**
  - `--rpc`: Framed Protocol v2 MsgPack sidecar (`ssisHost.stage.*`, `ssisHost.exec.run`, `ssisHost.exec.cancel`, `ssisHost.exec.viewerControl`, `ssisHost.exec.validate`, `ssisHost.probe`) managed by Electron Main (`LocalCrossPlatformExecutionProvider`).
  - CLI (`varia-ssis-run run <path>`): Standalone zero-Electron headless runner with JSON/human output, exit codes (`0` = success, `1` = package failure, `2` = portability/validation blocker, `130` = cancelled), and `.ispac` + parameter override flags for Linux CI/Docker pipelines!

---

### 2.5 `Varia.Ssis.Engine` Vectorized Data Flow Pipeline & Native Live Data Viewers (Phase 8D)
- **Pipeline Architecture (`backend/Varia.Ssis.Engine/DataFlow/`):**
  - Built directly atop `DataFlowLineageEngine` + `SsisRow` / `SsisDataType` (from `Varia.Ssis.ScriptSdk`) with `CodePagesEncodingProvider.Instance` registered on startup for full Windows-1252/legacy codepage fidelity.
  - **Bounded Batch Channels (`System.Threading.Channels.Channel<PipelineBatch>`):** Batches of `DefaultBufferMaxRows` (default `10,000` rows, capped by `DefaultBufferSize` memory budget) with natural async backpressure so sources never outrun destinations or OOM the process.
  - **Error-Output Disposition Engine:** Enforces exact SSIS column-level `errorRowDisposition` & `truncationRowDisposition` (`RD_FailComponent`, `RD_IgnoreFailure`, `RD_RedirectRow`), routing rejected rows to the component's error output with `ErrorCode` & `ErrorColumn` lineage IDs!
  - **Native In-Process Live Data Viewers (Zero XML/COM Splicing!):**
    - Because we own the pipeline channel between every pair of components, attaching a Data Viewer simply inserts an in-process `DataViewerChannelTap` on the target `pathId`, reusing the exact `DataViewerSession` backpressure (`Pause`/`Resume`/`Step`/`Detach`), `512`-col/`50k`-row/`32 MiB` bounds, and `<= 192 KiB` `sensitive: true` wire-zeroed `execution.viewerBatch` protocol!
    - Live Data Viewers now work **natively on Linux, macOS, and Windows** with zero Microsoft COM!
- **Supported Sources, Transforms & Destinations (v1 Managed Pipeline):**
  - **Sources:** `OLE DB Source` (SQL Server auto-translated to `Microsoft.Data.SqlClient`), `ADO.NET Source`, `ODBC Source`, `Flat File Source` (delimited, ragged-right, fixed-width, text qualifiers, codepage, skip-header, error redirect), `Script Component (Source — Tier B in-process)`.
  - **Transforms:** `Derived Column` (compiled `SsisExpressionAst` evaluator), `Conditional Split`, `Data Conversion`, `Copy Column`, `Character Map`, `Audit`, `Row Count`, `Multicast`, `Union All`, `Sort` (bounded memory + temp-disk merge spill), `Aggregate` (bounded hash table + spill), `Merge` & `Merge Join` (`Inner`/`LeftOuter`/`FullOuter`), `Lookup` (`FullCache`/`PartialCache`/`NoCache`, collation-aware match/no-match/error outputs), `OLE DB Command` (SQL Server parameterized `SqlClient`), `Script Component (Transform — Tier B in-process)`.
  - **Destinations:** `OLE DB Destination` (`SqlBulkCopy` for FastLoad with table-lock/keep-identity/keep-nulls/batch-size options, plus batched parameterized `INSERT` when row-level error redirect is configured), `ADO.NET Destination`, `ODBC Destination`, `Flat File Destination`, `Script Component (Destination — Tier B in-process)`.
- **Mandatory Differential Parity Test Harness (`backend/Varia.Backend.Tests/SsisEngineParityLiveChecks.cs`):**
  - Opt-in live SQL Server suite (`VARIA_TEST_SSIS_PARITY=1`, registered in `LiveGroups.Excluded` just like `SsisScriptMatrix`) + deterministic offline parity fixtures.
  - Executes a comprehensive corpus of Control Flow + Data Flow packages through **BOTH** `Varia.Ssis.Engine` (`.NET`) AND real Windows `DTExec` / `Varia.SsisHost` on live SQL Server 2025, asserting exact equivalence of:
    - Destination SQL table rows, types, scales, `NULL`s, and Windows-1252 special characters
    - Flat File output bytes (delimited, quoted, fixed-width)
    - Error-output redirected row sets (`ErrorCode` / `ErrorColumn` behavior)
    - Final `User::*` variable values & `ForEach` / `ForLoop` iteration counts
    - `Lookup` match vs. no-match partitions, `Aggregate` / `Sort` / `Merge Join` outputs, and Tier B Script Task / Component outputs.

---

### 2.6 Clean-Room `ManagedDTS` `AssemblyLoadContext` Facade & Cross-Platform Plugin Bundles (Phase 8E)
- **Clean-Room Managed Facade (`backend/Varia.Ssis.Engine.DtsFacade/`):**
  - Loaded into an isolated collectible `AssemblyLoadContext` per execution so multiple custom component versions never collide and unload cleanly after completion.
  - Redirects `Microsoft.SqlServer.Dts.Runtime` and `Microsoft.SqlServer.Dts.Pipeline.Wrapper` assembly loads to our clean-room managed implementations (`Task`, `DTSExecResult`, `DtsTaskAttribute`, `Variables`, `Variable`, `Connections`, `ConnectionManager`, `IDTSComponentEvents`, `IDTSLogging`, `IDTSComponentPersist`, `PipelineComponent`, `PipelineBuffer`, `ScriptObjectModel`, `ScriptResults`).
  - Strictly gated by `IlPortabilityScanner`: refuses to load any DLL that fails the zero-execution `PEReader` IL scan.
  - Enables pure-IL `.NET Framework` custom tasks (such as CLI-spawning tasks piping output via `FireInformation`/`FireError`) and pure-IL Tier A `net472` C# scripts to run unmodified on Linux, macOS, and Windows `.NET` without recompilation!
- **Signed Cross-Platform Component Bundles (`.varia-ssis-pkg.zip`):**
  - Replaces Windows-only WiX `.msi` / GAC installation on Linux & macOS with a declarative `varia-plugin.json` manifest + SHA-256 digest verification (`~/.varia/ssis-plugins/<id>/<version>/` and optional workspace `.varia/plugins.lock.json`).
  - Declares `creationNames`, `entryAssembly`, `sha256` digests, `supportedOs`, `externalTools` (e.g., `bq`, `python3` with probe args & min version checked by `SsisPortabilityAnalyzer`), and optional `uiHints` (automatically lighting up PR 7E's Semantic Diff & Monaco syntax highlighting!).
  - Strictly gated by **Workspace Trust** (untrusted workspaces can never load plugin DLLs or run `externalTools` probes).

---

### 2.7 Task-Level Hybrid Split Execution & Full Parity Gate (Phase 8F)
- **Opt-In Task-Level Hybrid Split Execution (`HybridTaskProxyExecutor.cs`):**
  - For packages that are predominantly cross-platform (e.g., 10 `.NET` tasks) with 1–2 Windows-only tasks (e.g., legacy Excel/Access extract or Windows COM task) AND a paired `VariaRemoteHostService` host:
    - `Varia.Ssis.Engine`'s Control Flow scheduler detects a `windowsRequired` leaf executable (or container), snapshots current `User::*` read/write variables + active `$Project`/`$Package` parameters, dispatches a `SubsetPackageMutator` run for that exact executable to `VariaRemoteHostService`, streams its live logs/Data Viewers/perf spans seamlessly into the parent run's timeline & Grouped Output (tagged with `[Remote: win-etl-01]`), and applies returned `ReadWrite` variable mutations back into the local `.NET` engine before continuing downstream precedence constraints!
  - **Explicit Guardrails (Enforced by Portability Analyzer):**
    - Clearly flags when a Windows-only task participates in a shared `RetainSameConnection` / local transaction or writes unmapped local file paths, recommending package-level remote execution instead of hybrid split.
    - Covered by the **Differential Parity Test Harness** comparing a hybrid split run against a 100%-Windows native `DTExec` run!

---

## 3. Phased PR Breakdown & Conflict-Free Dependency DAG

All feature branches use `codex/ssis-pr8<id>-<topic>`, merge into `prerelease/cp-ssis-runtime` via `--no-ff` only, pass independent `@verifier-2` adversarial review with **0 issues (Critical/High/Medium/Low)**, capture **`1920×1080` Dark & Light** live Electron screenshots on every UI PR, and pass `dotnet restore --locked-mode` + `npm run check` + Windows & WSL2 Linux smoke checks.

```text
Wave 1 (Phase 8A — Portability & Execution Abstraction):
  PR 8A-1  [SsisPortabilityAnalyzer + PEReader IL Scanner + Tier A→B Roslyn Migrator (Core + Backend)]
  PR 8A-2  [ISsisExecutionProvider Router + RunBar Portability Badge + Target Picker + PortabilityDrawer @ 1080p]

Wave 2 (Phase 8B — Opt-In VariaRemoteHostService):
  PR 8B-1  [Varia.SsisRemoteHost (Kestrel TLS 1.3 + mTLS + User-Session / Windows Service + JobObject + Policy + Audit)]
  PR 8B-2  [Electron RemoteWindowsExecutionProvider (mTLS + OS-ssh Loopback Tunnel) + Pairing/Hosts Manager UI @ 1080p]

Wave 3 (Phase 8C — Varia.Ssis.Engine Core & Headless CLI):
  PR 8C-1  [Varia.Ssis.Engine Control Flow + Expressions + Containers + Events + Built-In Tasks + Tier B In-Process]
  PR 8C-2  [Varia.Ssis.Runner (varia-ssis-run --rpc & CLI) + LocalCrossPlatformExecutionProvider + Multi-Apphost Packaging]

Wave 4 (Phase 8D — Vectorized Data Flow + Native Data Viewers + Differential Parity):
  PR 8D-1  [Varia.Ssis.Engine Vectorized Data Flow (SqlClient/SqlBulkCopy, Flat File, ODBC, Transforms, Spill, Native Data Viewers)]
  PR 8D-2  [Differential Parity Test Harness (Varia.Ssis.Engine vs Live Windows DTExec/Varia.SsisHost on SQL Server 2025)]

Wave 5 (Phase 8E — Clean-Room ManagedDTS Facade & Plugin Bundles):
  PR 8E    [Varia.Ssis.Engine.DtsFacade (AssemblyLoadContext) + Signed .varia-ssis-pkg.zip Store + externalTools Probes @ 1080p]

Wave 6 (Phase 8F — Task-Level Hybrid Split Execution + Release Gate):
  PR 8F-1  [HybridTaskProxyExecutor + Variable Sync + Hybrid Differential Parity Checks @ 1080p]
  PR 8F-2  [Smoke Suite Extension (< 420s Budget) + Visual User Guide Update + Docs + CHANGELOG + Cross-Platform CI Gate]
```

### Detailed PR Specifications

#### PR 8A-1 — Static & IL Portability Analyzer + Tier A → Tier B Roslyn Migrator
- **Branch:** `codex/ssis-pr8a1-portability-core`
- **Owned files:** `backend/Varia.Ssis.Core/Portability/SsisPortabilityModels.cs`, `SsisPortabilityAnalyzer.cs`, `IlPortabilityScanner.cs` (`System.Reflection.Metadata.PEReader`), `backend/Varia.Ssis.Core/Scripts/ScriptTierMigrator.cs`, `backend/Varia.Backend/SsisStudio/SsisPortabilityHandlers.cs`, `backend/Varia.Backend.Tests/SsisPortabilityChecks.cs` + append-only RPC registrations (`SqlService.cs`, `SsisStudioDispatcher.cs`, `Contracts.cs`, `docs/ipc.md`).
- **Tests:** All 4 portability tiers, OLE DB provider classification (`MSOLEDBSQL` vs `Microsoft.ACE.OLEDB`), `PEReader` IL scan catching P/Invoke/Registry/WinForms/OleDb while passing pure-IL CLI tasks, DPAPI UserKey detection, MSDTC detection, Tier A → Tier B Roslyn migration checks, `offline-stress.mjs`.

#### PR 8A-2 — `ISsisExecutionProvider` Router & Run Bar Portability UX
- **Branch:** `codex/ssis-pr8a2-portability-ui` · **Depends on:** PR 8A-1
- **Owned files:** `src/shared/ssis-studio/portability.ts`, `src/main/ssis-studio/execution-router.ts`, `src/main/ssis-studio/local-windows-provider.ts`, `src/main/ssis-studio/portability.ts`, `src/renderer/src/ssis-studio/PortabilityDrawer.tsx`, `RunBar.tsx`, `canvas/PackageDesignerTab.tsx`, `SsisStudioService.ts`, `styles.css` (`.ssis-port-*`), `tests/ssis-portability.test.ts` + append-only preload/IPC registrations.
- **Tests:** Target capability matching, Run Bar single-row integrity (`1280px` & `1920×1080`), Portability Drawer click-to-jump + Tier A→B migration preview, `1920×1080` Dark & Light screenshots.

#### PR 8B-1 — `Varia.SsisRemoteHost` (Opt-In Windows mTLS Service & User-Session Daemon)
- **Branch:** `codex/ssis-pr8b1-remote-host-service` · **Depends on:** PR 8A-2
- **Owned files:** `backend/Varia.SsisRemoteHost/**` (`Varia.SsisRemoteHost.csproj` using `$(VariaNetTargetFramework)`, `Program.cs`, `MtlsHostServer.cs`, `PairingService.cs`, `RemoteSessionBridge.cs`, `RemotePolicyConfig.cs`, `RemoteAuditLogger.cs`, `CapabilityProber.cs`, `ServiceInstaller.cs`), `Varia.SqlManager.slnx`, `Directory.Packages.props`, `backend/Varia.Backend.Tests/SsisRemoteHostChecks.cs`.
- **Tests:** TLS 1.3 + mandatory mTLS rejection of unauthenticated/revoked client certs, 10-min single-use pairing code expiry, `NT AUTHORITY\SYSTEM` hard-refusal, `WindowsJobObject` teardown on client disconnect, concurrency/size/timeout policy enforcement, audit log secret non-leakage, loopback-only default, `dotnet restore --locked-mode`.

#### PR 8B-2 — Electron `RemoteWindowsExecutionProvider` (mTLS + OS-`ssh` Tunnel) & Pairing Manager UI
- **Branch:** `codex/ssis-pr8b2-remote-host-client` · **Depends on:** PR 8B-1
- **Owned files:** `src/shared/ssis-studio/remote-hosts.ts`, `src/main/ssis-studio/remote-windows-provider.ts`, `src/main/ssis-studio/remote-host-store.ts` (OS Credential Store client cert storage), `src/main/ssis-studio/ssh-tunnel-runner.ts` (hardened OS-`ssh` client loopback tunnel — zero custom SSH server), `src/renderer/src/ssis-studio/RemoteHostsModal.tsx`, `Shell.tsx`, `SolutionExplorer.tsx`, `tests/ssis-remote-hosts.test.ts`, `docs/ipc.md`.
- **Tests:** Out-of-band pairing & cert fingerprint pinning, Workspace Trust gate refusal, remote `Run`/`Validate`/`MetadataRefresh`/`TestConnection`/`Extensions` + Live Data Viewer streaming over loopback mTLS test server, SSH command-injection hardening (`BatchMode=yes`, absolute `ssh`, `--`), `1920×1080` Dark & Light screenshots.

#### PR 8C-1 — `Varia.Ssis.Engine` Core (Control Flow + Expressions + Built-In Tasks + Tier B In-Process)
- **Branch:** `codex/ssis-pr8c1-engine-controlflow` · **Depends on:** PR 8A-1
- **Owned files:** `backend/Varia.Ssis.Engine/**` (`Varia.Ssis.Engine.csproj` using `$(VariaNetTargetFramework)`, `ControlFlow/**`, `Tasks/**`, `Connections/**`, `Telemetry/**`), `Varia.SqlManager.slnx`, `Directory.Packages.props`, `backend/Varia.Backend.Tests/SsisEngineControlFlowChecks.cs`.
- **Tests:** DAG precedence constraints (`Success`/`Failure`/`Completion`/Expressions/AND/OR), `Sequence`/`ForLoop`/`ForEachLoop` (File/Item/ADO/Variable), Event Handler `Propagate`, `Execute SQL` (OLE DB→`SqlClient` translation + result sets), `Expression Task`, `File System`, `Execute Process` (cancel tree-kill), `Execute Package`, Tier B `.NET` in-process Script Task (`AssemblyLoadContext` unload), coalesce-safe perf spans & Grouped Output logs, `offline-stress.mjs`.

#### PR 8C-2 — `Varia.Ssis.Runner` (`varia-ssis-run` Sidecar & Headless CLI) + Multi-Apphost Packaging
- **Branch:** `codex/ssis-pr8c2-runner-packaging` · **Depends on:** PR 8C-1, PR 8A-2
- **Owned files:** `backend/Varia.Ssis.Runner/**` (`Varia.Ssis.Runner.csproj` using `$(VariaNetTargetFramework)`, `Program.cs`, `RpcModeHandler.cs`, `CliModeRunner.cs`), `src/main/ssis-studio/local-cp-provider.ts`, `scripts/package-prepare.mjs`, `build/backend-check.cjs`, `scripts/packaged-smoke.mjs`, `scripts/appimage-check.mjs`, `tests/release-workflow.test.ts`, `tests/ssis-cp-runner.test.ts`.
- **Tests:** `--rpc` sidecar execution on Windows AND WSL2 Linux, standalone `varia-ssis-run run` CLI exit codes & JSON event stream, `build/backend-check.cjs` 3-apphost version-parity enforcement, `tests/release-workflow.test.ts`, `1920×1080` Dark & Light screenshots showing local `.NET` execution + live Gantt & Grouped Output.

#### PR 8D-1 — `Varia.Ssis.Engine` Vectorized Data Flow Pipeline & Native Live Data Viewers
- **Branch:** `codex/ssis-pr8d1-engine-dataflow` · **Depends on:** PR 8C-2
- **Owned files:** `backend/Varia.Ssis.Engine/DataFlow/**` (`PipelineExecutor.cs`, `PipelineChannel.cs`, `DataViewerChannelTap.cs`, `Sources/**`, `Transforms/**`, `Destinations/**`, `SpillBuffer.cs`), `backend/Varia.Backend.Tests/SsisEngineDataFlowChecks.cs`.
- **Tests:** Every v1 source/transform/destination, `CodePagesEncodingProvider` Windows-1252 fidelity, `RD_RedirectRow`/`RD_IgnoreFailure`/`RD_FailComponent` error outputs, bounded `Sort`/`Aggregate` temp-disk spill, Tier B Script Component in-process, native Data Viewer Pause/Resume/Step/Detach + `<= 192 KiB` wire-zeroed batching, `offline-stress.mjs`.

#### PR 8D-2 — Differential Parity Test Harness (`Varia.Ssis.Engine` vs. Live Windows `DTExec` / `Varia.SsisHost`)
- **Branch:** `codex/ssis-pr8d2-parity-harness` · **Depends on:** PR 8D-1
- **Owned files:** `backend/Varia.Backend.Tests/SsisEngineParityLiveChecks.cs`, `backend/Varia.Backend.Tests/LiveGroups.cs` (`"SsisEngineParity"` in `LiveGroups.Excluded`), `scripts/ssis-engine-parity-live.mjs`, `docs/testing.md` (`VARIA_TEST_SSIS_PARITY=1`).
- **Tests:** Runs the full Control Flow + Data Flow + Script parity corpus live on SQL Server 2025 through BOTH `Varia.Ssis.Engine` and real `DTExec` / `Varia.SsisHost`, asserting byte-for-byte / row-for-row equivalence and documenting every verified parity rule & known edge-case delta.

#### PR 8E — Clean-Room `ManagedDTS` `AssemblyLoadContext` Facade & Signed Plugin Bundles
- **Branch:** `codex/ssis-pr8e-dts-facade-plugins` · **Depends on:** PR 8D-1
- **Owned files:** `backend/Varia.Ssis.Engine.DtsFacade/**`, `backend/Varia.Ssis.Engine/Plugins/**` (`PluginBundleStore.cs`, `PluginManifest.cs`, `ExternalToolProber.cs`, `ManagedDtsFacadeHost.cs`), `Varia.SqlManager.slnx`, `src/renderer/src/ssis-studio/PluginManagerModal.tsx`, `backend/Varia.Backend.Tests/SsisDtsFacadeChecks.cs`, `tests/ssis-plugins.test.ts`.
- **Tests:** Unmodified `net472` custom Control Flow task (spawning a child process + calling `FireInformation`/`FireError` + reading/writing `Variables`) executing on `.NET` on both Windows & WSL2 Linux; `PEReader` IL rejection of P/Invoke/Registry/WinForms DLLs; SHA-256 tamper refusal; Workspace Trust gate; `externalTools` probe failure & success; `1920×1080` Dark & Light screenshots.

#### PR 8F-1 — Task-Level Hybrid Split Execution + Hybrid Parity Suite
- **Branch:** `codex/ssis-pr8f1-hybrid-split` · **Depends on:** PR 8B-2, PR 8D-2, PR 8E
- **Owned files:** `backend/Varia.Ssis.Engine/ControlFlow/HybridTaskProxyExecutor.cs`, `src/main/ssis-studio/hybrid-coordinator.ts`, `src/renderer/src/ssis-studio/ExecutionOutputLog.tsx` (`[Remote: <host>]` badge), `ExecutionTimelineDock.tsx` (host origin pill on hybrid Gantt spans), `backend/Varia.Backend.Tests/SsisEngineParityLiveChecks.cs` (hybrid parity cases), `tests/ssis-hybrid-execution.test.ts`.
- **Tests:** Mixed package (cross-platform tasks + 1 Windows-only task) executing seamlessly with variable round-trip sync, cancellation propagating to both local & remote runners, `RetainSameConnection`/transaction guardrail warnings, hybrid vs. 100%-Windows `DTExec` differential parity pass, `1920×1080` Dark & Light screenshots.

#### PR 8F-2 — Smoke Suite Extension (`< 420 s` Budget), Visual User Guide Update, Docs & Release Gate
- **Branch:** `codex/ssis-pr8f2-release-gate` · **Depends on:** All above
- **Owned files:** `scripts/ssis-studio-smoke.mjs` (concise cross-platform `.NET` execution + Portability Badge smoke checks within `420 s` shard budget), `docs/ssis-studio.md`, `docs/architecture.md`, `docs/remote-ssis-host.md` (new user & admin security guide), `src/renderer/src/help/guides/ssis-studio.tsx` & `SsisGuideVisuals.tsx`, `CHANGELOG.md`.
- **Tests:** Full `npm run check`, Windows + WSL2 Linux `ssis-studio-smoke.mjs`, `updates-smoke.mjs`, `tests/ci-workflow.test.ts`, `1920×1080` Dark & Light screenshots, all GitHub Actions CI + Release builds 100% green.

---

## 4. Security, Fidelity & Packaging Risk Register

| Risk | Severity | Concrete Mitigation |
|---|---|---|
| **RCE / unauthorized access on `VariaRemoteHostService`** | Critical | Strictly opt-in (never installed or listening by default); mandatory TLS 1.3 + mTLS client-cert pinning (out-of-band pairing code + cert revocation); hard-refuse `NT AUTHORITY\SYSTEM` (user-session or explicit `Log On As` user/gMSA only); `WindowsJobObject` process-tree teardown; policy quotas (`maxConcurrentRuns`, payload/timeout caps); zero-persistence in-memory staging; immutable audit log; Workspace Trust gate on client. |
| **Custom SSH daemon vulnerabilities on Windows** | Critical | Varia **never** embeds or exposes an SSH server. Primary transport is Kestrel TLS 1.3 + mTLS; optional SSH tunnel mode invokes the client OS's native `ssh` binary (`BatchMode=yes`, `StrictHostKeyChecking=yes`) forwarding only to loopback `127.0.0.1`. |
| **Breaking Varia's single `.NET` upgrade path** | High | Every new modern `.NET` project (`Varia.Ssis.Engine`, `Varia.Ssis.Engine.DtsFacade`, `Varia.Ssis.Runner`, `Varia.SsisRemoteHost`) inherits `<TargetFramework>$(VariaNetTargetFramework)</TargetFramework>` from `backend/Directory.Build.props`, uses Central Package Management (`Directory.Packages.props`) + `packages.lock.json`, and is verified by `build/backend-check.cjs` co-located multi-apphost version-parity checks. |
| **Silent semantic drift between `Varia.Ssis.Engine` and Microsoft `DTExec`** | High | Mandatory Differential Parity Test Harness (`SsisEngineParityLiveChecks`, `VARIA_TEST_SSIS_PARITY=1`) comparing SQL tables, Flat Files, codepages (`CodePagesEncodingProvider`), `NULL`s, error-row redirects, variables, and hybrid split runs directly against live Windows `DTExec` 17.0. OLE DB → `SqlClient` translation is never silent (explicit Portability Badge note) and never runs on remote/local Windows hosts. |
| **Malicious plugin DLL or IL scanner bypass** | High | `IlPortabilityScanner` runs strictly via `System.Reflection.Metadata.PEReader` without loading assemblies; `.varia-ssis-pkg.zip` bundles require SHA-256 verification and **Workspace Trust**; untrusted workspaces cannot load plugins or probe `externalTools`. |
| **Data Flow OOM on large `Sort`/`Aggregate`/`Lookup` buffers** | High | Bounded `Channel<PipelineBatch>` backpressure + configurable memory budget with deterministic temp-disk spill (`SpillBuffer`) and guaranteed `finally` temp cleanup. |
| **Cross-OS file path mismatch (`C:\...` vs `/Users/...`)** | Medium | Portability Analyzer explicitly flags hardcoded Windows drive/UNC literals on POSIX targets; remote runs support runtime parameter/variable overrides plus opt-in bounded (`<= 64 MiB`) ephemeral sample sync wiped on exit. |
| **Windows CI smoke shard budget (`420 s`)** | Medium | Cover engine, remote mTLS loopback, IL scanner, and parity mechanics thoroughly in fast `.NET` / Vitest suites; keep `scripts/ssis-studio-smoke.mjs` additions concise and verify `tests/ci-workflow.test.ts` on both Windows & Linux. |
