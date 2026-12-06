# Phase 8+ Exploratory Design: Cross-Platform SSIS Runtime, Dynamic Portability Analysis & Opt-In Remote Windows Execution

> **Status:** Exploratory Design & Feasibility Study (Phase 8+)
> **Branch:** `prerelease/cp-ssis-runtime` (branched from `main` after PR #841)
> **Goal:** Determine honestly what **is** and **is not** possible for executing SSIS packages off Windows, design a dynamic **Portability Analyzer**, and architect an **opt-in Remote Windows Execution (`VariaRemoteHostService`) + Hybrid Execution** model so Linux/macOS/Windows users can choose between local `.NET 11` execution, remote Windows `ManagedDTS` execution, or smart automatic routing.

---

## 1. Executive Summary & Core Thesis

Varia SSIS Studio already ships a complete cross-platform authoring, linting, diffing, packaging, and `SSISDB` management stack built on pure `.NET 11` (`Varia.Ssis.Core`, `Varia.Ssis.ScriptSdk`, `Varia.Ssis.ScriptLangHost`), while delegating Windows-specific runtime operations (local execution, live Data Viewers, Validate Package, Metadata Refresh, Test Connection, Extension Discovery, WinForms editors) to the Windows-only `Varia.SsisHost` sidecar over a framed MsgPack RPC protocol.

A **100% pure cross-platform clone of Microsoft's entire C++/COM SSIS engine is neither realistic nor necessary.** However, **~80–90% of real-world modern SSIS packages** (Control Flow orchestration, SQL Server `Execute SQL`, Data Flows moving SQL/Flat File/Cloud/ODBC data through standard transforms, and C# scripts) **can** execute natively on `.NET 11` across Linux, macOS, and Windows — **provided** we pair that managed engine with:

1. **A Dynamic Portability Analyzer** (static package + IL bytecode scan crossed against live target capabilities) that tells the user *before* clicking Run — down to the exact task, component, connection provider, or IL API call — whether a package can run natively on `.NET 11`, needs translation, or requires a Windows SSIS host.
2. **An Opt-In Remote Windows Host (`VariaRemoteHostService`)** that users can explicitly enable/install on any Windows machine with SQL Server SSIS installed, exposing the **exact same `ssisHost.*` protocol** to Linux/macOS (and SSIS-less Windows) workstations over an SSH tunnel or mTLS — unlocking **100% Microsoft `ManagedDTS` fidelity** (including COM/C++ transforms, ACE/Excel/Access OLE DB, DPAPI, and 3rd-party MSI components) *plus* remote Metadata Refresh, Validate Package, and Extension Discovery.
3. **A Unified Execution Target Abstraction (`ISsisExecutionProvider`)** so Varia's **Run Bar**, **Grouped `Build & Execution Output`**, **Live Data Viewers (`GridView`)**, **Live Heat Map & Parallel Container Gantt**, and **Problems Panel** work identically regardless of whether execution runs locally on `.NET 11`, locally on Windows `Varia.SsisHost`, or remotely on `VariaRemoteHostService`.

---

## 2. Unified Architecture: Three Execution Modes Behind One Contract

```mermaid
flowchart TB
  subgraph UI["Varia Desktop (Windows / Linux / macOS)"]
    RunBar["RunBar + Execution Target Picker\n(Auto | Local .NET 11 | Local Windows | Remote Host)"]
    Analyzer["Dynamic Portability Analyzer\n(Package Graph + MetadataReader IL Scan + Target Capabilities)"]
    Views["Unified Live Telemetry UI\n(Grouped Output · Live Data Viewers · Live Heat Map & Gantt · Problems)"]
    Main["Electron Main Execution Router\n(ISsisExecutionProvider — shared ssisHost.* RPC contract)"]
  end

  RunBar --> Analyzer
  Analyzer --> Main
  Main --> Views

  subgraph LocalCP["Mode A: Local Cross-Platform Engine (.NET 11)"]
    CPEngine["Varia.Ssis.Engine (Linux / macOS / Windows)\n• Control Flow + SsisExpressionEvaluator\n• Vectorized Managed Data Flow Pipeline\n• Tier B .NET 11 Scripts + Clean-Room IL Facade\n• Native In-Process Data Viewers"]
  end

  subgraph LocalWin["Mode B: Local Windows Native Host"]
    WinHost["Varia.SsisHost (Windows + ManagedDTS 15–17)\n• 100% Microsoft SSIS COM/C++ Parity\n• Existing XML/.ispac Data Viewer Splicing"]
  end

  subgraph RemoteWin["Mode C: Opt-In Remote Windows Host"]
    Transport["SSH Loopback Tunnel (Zero-Infra Dev Default)\nor Hardened mTLS Windows Service"]
    RemoteSvc["VariaRemoteHostService (Opt-In on Windows Host)\n• Wraps Varia.SsisHost.exe per run\n• WindowsJobObject + Ephemeral Sandbox + Audit Log\n• Capability Manifest (SSIS Band, Drivers, Extensions)"]
  end

  Main -->|"Pure .NET 11 / Managed Facade"| CPEngine
  Main -->|"Local Windows Native"| WinHost
  Main -->|"Windows-Only / User-Selected Remote"| Transport
  Transport --> RemoteSvc
```

### Existing Varia Seams We Directly Reuse
Varia already owns most of the building blocks needed for **both** `Varia.Ssis.Engine` and `VariaRemoteHostService`:

| Existing Module | Current Role | Phase 8+ Reuse |
|---|---|---|
| `backend/Varia.Ssis.Core/Package/` (`DtsxPackage`, `DtsxDataFlow`) | Cross-platform `.dtsx` / `.dtproj` / `.conmgr` / `Project.params` parser | Direct execution graph input for `Varia.Ssis.Engine` and Portability Analyzer |
| `backend/Varia.Ssis.Core/Expressions/` (`SsisExpressionEvaluator`, `SsisSystemVariables`) | Design-time expression evaluation | Runtime Property Expressions, Precedence Constraint expressions, `Expression Task`, `Derived Column`, and `Conditional Split` |
| `backend/Varia.Ssis.Core/DataFlow/DataFlowLineageEngine.cs` | Column lineage & metadata resolution | Data Flow buffer schema construction & column binding in `Varia.Ssis.Engine` |
| `backend/Varia.Ssis.Core/Crypto/SsisPasswordCryptoProvider.cs` | Cross-platform 3DES-CBC & AES-256-CBC | In-memory package decryption on Linux/macOS without Windows DPAPI |
| `backend/Varia.Ssis.ScriptSdk/` (`SsisRow`, `SsisDataType`, `SsisBatchCodec` VSPB) | Tier B `.NET 11` script SDK & binary row codec | Native row-buffer representation and in-process Tier B script execution |
| `backend/Varia.SsisHost/Protocol/` + `StageStore` + `ExecutionEventBatcher` | Framed MsgPack RPC, chunked `.ispac`/`.dtsx` staging, secret zeroing, 50 ms coalesced telemetry | Shared wire contract for `Varia.Ssis.Engine` AND `VariaRemoteHostService` |
| `backend/Varia.Ssis.ScriptProxyShim/WindowsJobObject.cs` | Process tree cleanup (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) | Hardened per-run process containment inside `VariaRemoteHostService` |

---

## 3. Honest Feasibility Matrix: What Is vs. Is Not Possible on Cross-Platform `.NET 11`

Being brutally clear about boundaries prevents overpromising and lets the Portability Analyzer make accurate routing decisions.

### 3.1 Control Flow Tasks & Containers

| SSIS Feature | Cross-Platform `.NET 11`? | Fidelity / Implementation Notes |
|---|---|---|
| **Sequence / For Loop / ForEach Loop** (`File`, `Item`, `ADO`, `From Variable`, `NodeList`) | **Yes — Native** | Powered by `SsisExpressionEvaluator` + .NET `Directory.EnumerateFiles` / `DataTable`. `ForEach SMO` & `WMI` enumerators are **Windows-only**. |
| **Precedence Constraints** (`Success`/`Failure`/`Completion`, Expression, AND/OR) | **Yes — Native** | Full DAG scheduler respecting `MaxConcurrentExecutables` and `FailPackageOnFailure` / `MaximumErrorCount`. |
| **Property Expressions & Package/Project Parameters** | **Yes — Native** | Reuses `SsisExpressionEvaluator` evaluated at task start (and on variable writes where SSIS evaluates dynamically). |
| **Event Handlers** (`OnError`, `OnPreExecute`, `OnPostExecute`, `OnWarning`, `OnVariableValueChanged`) | **Yes — Native** | Bubbling hierarchy (`Propagate` system variable) matches SSIS semantics. |
| **Execute SQL Task** (SQL Server, PostgreSQL, BigQuery, ODBC, ADO.NET) | **Yes — Native / Translated** | Direct `Microsoft.Data.SqlClient` (auto-translating `MSOLEDBSQL`/`SQLNCLI11`/`SQLOLEDB` SQL Server connections), `DbProviderFactory`/ODBC, result sets (`None`, `SingleRow`, `FullResultSet`, `XML`), input/output/return parameter mapping. |
| **Expression Task** | **Yes — Native** | Direct `SsisExpressionEvaluator` execution with writeback to `User::*` variables. |
| **Script Task — Tier B (`.NET 11`)** | **Yes — Native In-Process** | Loads compiled Tier B assembly in an isolated collectible `AssemblyLoadContext` — faster than Windows proxy shim! |
| **Script Task — Tier A (`net472` C# pure-IL)** | **Yes — Clean-Room Facade** | Runs unmodified `net472` DLL via clean-room managed `DtsRuntime` facade if static IL scan confirms zero Win32/COM/Registry/WinForms/OLE DB calls (see §4). |
| **Script Task — VB.NET / Windows-API `net472`** | **Windows / Remote Only** | Flagged by IL scanner; route to local Windows or `VariaRemoteHostService` (or offer 1-click C# Tier B migration). |
| **File System Task** | **Yes — Native** | Copy/Move/Delete/Rename/CreateDir via `System.IO` (flags Windows drive-letter/UNC paths when running on POSIX). |
| **Execute Process Task** | **Conditional** | Works cross-platform if the target executable exists on the worker OS (e.g., `python3`, `az`, `bq`, `curl`); flags `.exe`/`.bat`/PowerShell-Desktop paths as OS-bound. |
| **FTP / Send Mail / Web Service / HTTP / XML Tasks** | **Yes — Native (Managed)** | Pure managed .NET implementations (`HttpClient`, `MailKit`/SMTP, `System.Xml.Xsl`). |
| **Execute Package Task** (Project Reference & File Reference) | **Yes — Native** | Recursively runs child package from staged `.ispac` or workspace; inherits/maps parameters & parent variables. |
| **Custom Managed `Task` (Pure-IL `net472`, e.g., Child-Process + `FireInformation`/`FireError`)** | **Yes — Clean-Room Facade** | Works without recompiling the DLL if IL scanner passes **and** any spawned CLI binary is available via plugin manifest (see §4.2). |
| **MSDTC Distributed Transactions (`TransactionOption = Required` across multiple connections)** | **No — Windows / Remote Only** | MSDTC is Windows-only. Single-connection local `SqlTransaction` is feasible; multi-resource DTC routes to Windows. |
| **WMI / MSMQ / ActiveX / Transfer SQL Server Objects (SMO) / Analysis Services (SSAS) / Maintenance Plan Tasks** | **No — Windows / Remote Only** | Deeply coupled to Windows COM/WMI/SMO/MSOLAP. Route to local Windows or `VariaRemoteHostService`. |

### 3.2 Data Flow Pipeline Components

| Data Flow Component | Cross-Platform `.NET 11`? | Fidelity / Implementation Notes |
|---|---|---|
| **OLE DB Source / Destination (SQL Server provider)** | **Yes — Translated to `SqlClient` / `SqlBulkCopy`** | Automatically translates `MSOLEDBSQL`/`SQLNCLI11`/`SQLOLEDB` connection strings to `Microsoft.Data.SqlClient`; uses `SqlBulkCopy` for FastLoad (`OpenRowsetUsingFastLoad`) and parameterized batched `INSERT` for row-by-row error redirection. |
| **ADO.NET & ODBC Source / Destination** | **Yes — Native** | Runs via `Microsoft.Data.SqlClient`, `System.Data.Odbc` (using host `unixODBC` drivers), or registered managed providers. |
| **Flat File Source / Destination** | **Yes — Native** | Delimited, ragged-right, fixed-width, text qualifiers, header rows, and `CodePagesEncodingProvider` (`1252`, `UTF-8`, `UTF-16`). |
| **Derived Column & Conditional Split** | **Yes — Native** | Compiles `SsisExpressionAst` into typed delegate/IL evaluators over columnar/batch `SsisRow` buffers with full error-output (`RD_RedirectRow`/`RD_IgnoreFailure`/`RD_FailComponent`) handling. |
| **Data Conversion, Copy Column, Character Map, Audit, Row Count, Multicast, Union All** | **Yes — Native** | Straightforward streaming synchronous/semi-blocking transforms with exact SSIS `DT_*` type/precision/scale checks. |
| **Sort, Aggregate, Merge, Merge Join** | **Yes — Native (Bounded Memory)** | In-memory with spill-to-temp-disk cap so large datasets never OOM the worker; preserves `IsSorted` & `SortKeyPosition` contracts. |
| **Lookup** (`FullCache`, `PartialCache`, `NoCache`) | **Yes — Native** | Hash-table cache backed by `SqlClient`/ODBC reference query with `Match` / `NoMatch` / `Error` outputs and SQL Server collation-aware string comparison option. |
| **OLE DB Command** | **Yes — Translated (SQL Server)** | Executes parameterized SQL statement per row over `SqlClient` (mapped by `?` ordinal / `Param_0..N`). |
| **Script Component (Tier B `.NET 11` & Pure-IL Tier A)** | **Yes — Native / Facade** | Tier B executes in-process directly on `SsisRow` batches (zero named-pipe serialization overhead!). Pure-IL Tier A runs via generated `PipelineBuffer` managed facade. |
| **Excel / Access (`Microsoft.ACE.OLEDB` / Jet), Oracle/DB2/SAP Native OLE DB** | **No — Windows / Remote Only** | Proprietary Windows COM OLE DB drivers. (Optional future: read-only `.xlsx` managed adapter could be offered as an explicit opt-in mode, never silent). |
| **Native C++ / COM 3rd-Party Pipeline Components** (e.g., KingswaySoft, COZYROC, Task Factory native DLLs) | **No — Windows / Remote Only** | Linked directly against `DTSPipeline.dll` COM vtables. Always routes to Windows `Varia.SsisHost` / `VariaRemoteHostService`. |
| **Fuzzy Lookup, Fuzzy Grouping, Term Extraction, Term Lookup, Data Mining** | **No — Windows / Remote Only** | SQL Server Enterprise C++ native algorithms; route to Windows. |

### 3.3 Security, Encryption & Connection Managers

| Feature | Cross-Platform `.NET 11`? | Notes |
|---|---|---|
| `DontSaveSensitive` + `Project.params` / Environment overrides | **Yes — Native** | Recommended cross-platform default. |
| `EncryptSensitiveWithPassword` / `EncryptAllWithPassword` | **Yes — Native** | Already implemented cross-platform in `SsisPasswordCryptoProvider.cs` (3DES-CBC & AES-256-CBC). |
| `EncryptSensitiveWithUserKey` / `EncryptAllWithUserKey` (Windows DPAPI) | **No — Windows / Remote Only** | Bound to Windows user DPAPI master key. Must execute on that Windows user's host (or re-key to password/`DontSaveSensitive`). |
| Windows Integrated Auth (`Integrated Security=SSPI`) on Linux/macOS | **Conditional (Kerberos)** | Works on Linux/macOS if a valid Kerberos TGT (`kinit`) + GSSAPI is present; otherwise use SQL Auth / Entra ID (`Authentication=Active Directory ...`) or route to `VariaRemoteHostService`. |

---

## 4. Deep Dive: Clean-Room `ManagedDTS` Facade & Non-Windows Component Distribution

### 4.1 Running Pure-IL `.NET Framework` Custom Tasks on `.NET 11` Without Recompilation
As discussed during Phase 7 planning, a common real-world custom SSIS task is a pure-IL `.NET Framework` assembly (`net462`/`net472`) that inherits `Microsoft.SqlServer.Dts.Runtime.Task`, reads `Dts.Variables` / connections, spawns an external CLI process (e.g., Python, `bq`, `snowflake-cli`, `rclone`, custom Go/Rust binary), and streams progress back via `IDTSComponentEvents.FireInformation` / `FireWarning` / `FireError`.

On `.NET 11` (Linux / macOS / Windows), CLR IL is binary-compatible with `.NET Framework` IL whenever the referenced BCL surface exists on `.NET 11`. We can execute these assemblies safely inside `Varia.Ssis.Engine` through two components:

1. **Zero-Execution Static IL Scanner (`System.Reflection.Metadata.PEReader`):**
   - Inspects the DLL **without ever loading it** (`MetadataReader`), walking `AssemblyReference`, `TypeReference`, `MemberReference`, and `MethodImplementation` P/Invoke flags (`MethodAttributes.PinvokeImpl`).
   - **Hard-rejects to Windows-Only** if the DLL references:
     - Any `[DllImport]` / P/Invoke entry point (unless explicitly allowlisted as cross-platform libc/POSIX)
     - `System.Windows.Forms`, `PresentationFramework`, `System.Drawing` (GDI+), `Microsoft.Win32.Registry`, `System.EnterpriseServices`, `System.Management` (WMI), `System.Data.OleDb`, `System.Runtime.InteropServices.ComTypes`, or `Marshal.GetActiveObject` / `Type.GetTypeFromProgID`
     - Unimplemented `Microsoft.SqlServer.Dts.*` types outside our clean-room facade surface
   - Produces an exact, human-readable diagnostic explaining *which* type/method prevents cross-platform execution (e.g., `CustomTask.Run() calls Microsoft.Win32.Registry.LocalMachine — requires Windows host`).

2. **Clean-Room Managed `ManagedDTS` Reference Facade (`Varia.Ssis.Engine.DtsFacade`):**
   - Loaded into a dedicated per-run collectible `AssemblyLoadContext` (`AssemblyLoadContext.Resolving` redirects `Microsoft.SqlServer.Dts.Runtime` and `Microsoft.SqlServer.Dts.Pipeline.Wrapper` assembly requests to our clean-room managed facade implementing the exact public type names, base classes (`Task`, `DTSExecResult`, `DtsTaskAttribute`), `Variables`, `Connections`, `IDTSComponentEvents`, `IDTSLogging`, and `IDTSComponentPersist.LoadFromXML`).
   - No Microsoft proprietary binaries are redistributed; only clean-room binary-compatible managed shim types bridging directly into `Varia.Ssis.Engine`'s runtime variables, connection managers, and `ExecutionEventBatcher`.

### 4.2 Non-Windows Custom Component Packaging & Distribution (Solving the WiX `.msi` Gap)
Windows SSIS custom components are normally distributed via WiX `.msi` installers that drop DLLs into the Windows GAC (`C:\Windows\Microsoft.NET\assembly\GAC_MSIL`) and `C:\Program Files\Microsoft SQL Server\<ver>\DTS\Tasks`. Neither `.msi` nor the Windows GAC exists on Linux or macOS.

To support custom components on non-Windows engines cleanly and securely, we propose a declarative **Varia SSIS Component Bundle (`.varia-ssis-pkg.zip` or NuGet package)** model:

```json
{
  "schemaVersion": 1,
  "id": "contoso.ssis.bigquery-task",
  "version": "2.1.0",
  "creationNames": ["Contoso.BigQueryTask, Contoso.BigQueryTask, Version=2.1.0.0"],
  "kind": "controlFlowTask",
  "runtime": "managed-il-facade",
  "entryAssembly": "lib/Contoso.BigQueryTask.dll",
  "sha256": {
    "lib/Contoso.BigQueryTask.dll": "<64-hex-sha256>"
  },
  "supportedOs": ["linux-x64", "linux-arm64", "osx-arm64", "win-x64"],
  "externalTools": [
    { "name": "bq", "minVersion": "2.0.0", "probeArgs": ["version"], "required": true }
  ],
  "uiHints": {
    "defaultLanguage": "googlesql",
    "codeProperties": ["BigQueryTaskData.CustomQuery"],
    "extraSensitiveProperties": ["BigQueryTaskData.ServiceAccountJson"]
  }
}
```

- **Local Workspace / User Plugin Store:** Installed into `~/.varia/ssis-plugins/<id>/<version>/` (or workspace-declared `.varia/plugins.lock.json` with mandatory SHA-256 verification and **Workspace Trust gating** — untrusted repos can never load plugin DLLs!).
- **Tool Probe Integration:** Before execution, the Dynamic Portability Analyzer verifies each `externalTools` entry exists on the target OS (e.g., `bq` on macOS/Linux) so missing CLI tools produce an actionable pre-flight error instead of a cryptic mid-run crash.
- **Bonus Reuse:** The same bundle manifest can optionally carry `uiHints` compatible with PR 7E's `.varia/component-hints.json` (giving 3rd-party tasks first-class Semantic Diff + Monaco syntax highlighting automatically!).

---

## 5. Dynamic Portability Analyzer (`SsisPortabilityAnalyzer`)

Rather than a static "yes/no" guess, portability analysis runs in **two layers**:

### Layer 1 — Static Package & IL Portability Scan (Always Available Offline, < 50 ms)
Walks the open `.dtsx` (and project `.conmgr` / `Project.params` / script bindings) to inspect every element:
- Protection level (`UserKey` DPAPI → Windows-only; `Password` / `DontSaveSensitive` → Cross-Platform)
- Every Control Flow task & container `CreationName` + `TransactionOption` (`Required` across multiple connections → MSDTC Windows-only)
- Every Connection Manager `CreationName` + connection string `Provider=` (classifies `MSOLEDBSQL`/`SQLNCLI11` as *Translatable to SqlClient*, `Microsoft.ACE.OLEDB` as *Windows-Only*, `Integrated Security=SSPI` as *Kerberos-Conditional*)
- Every Data Flow component `componentClassID` (maps built-in transforms vs. custom COM vs. Script Component)
- Every Script Task / Script Component (`Tier B .NET 11` → Native; `Tier A C#` → run `PEReader` IL scan on staged/embedded binary or Roslyn syntax/symbol check on externalized `.cs` source!)
- File paths in Flat File / File System / Execute Process tasks (flags Windows-only `C:\...` or `\\server\share` literals when targeting Linux/macOS unless parameterized via `$Project::*` / `User::*`!)

### Layer 2 — Dynamic Target Capability Matching (Live Probe Against Selected Runner)
Crosses the Layer 1 requirement set against a live `ExecutionTargetCapabilities` descriptor returned by each available runner:

```ts
interface SsisExecutionTargetCapabilities {
  readonly targetId: string                           // 'local-cp' | 'local-win' | 'remote:<hostId>'
  readonly kind: 'localCrossPlatform' | 'localWindows' | 'remoteWindows'
  readonly os: 'win32' | 'linux' | 'darwin'
  readonly arch: 'x64' | 'arm64'
  readonly ssisBand?: '15.0' | '16.0' | '17.0'        // Present for Windows ManagedDTS hosts
  readonly supports32BitRuntime: boolean
  readonly installedProviders: readonly string[]      // e.g. ['SqlClient', 'MSOLEDBSQL', 'Microsoft.ACE.OLEDB.16.0']
  readonly installedExtensions: readonly string[]     // CreationNames / plugin bundle IDs
  readonly installedTools: Readonly<Record<string, string>> // e.g. { bq: '2.1.4', python3: '3.12' }
  readonly supportsWindowsAuth: boolean
  readonly supportsDpapiUserKey: boolean
  readonly supportsMsdtc: boolean
  readonly latencyMs?: number
}
```

### Portability Report Output & UX
Every package gets a live, click-to-inspect **Portability Badge** right beside the Run Bar's **Execution Target Picker**:
- 🟢 **Cross-Platform Ready (`.NET 11`)** — Every task, transform, connection, and script runs natively on Linux/macOS/Windows.
- 🔵 **Cross-Platform with Translation (2 notes)** — Runs on `.NET 11`; lists exact translations (e.g., `WarehouseSql` `MSOLEDBSQL` → `SqlClient`; `AuditTask` pure-IL via clean-room facade) so there are zero surprises.
- 🟠 **Windows Host Required (1 blocker)** — Clicking the badge lists the exact offending node(s) (e.g., `Load Excel Forecast — Microsoft.ACE.OLEDB.16.0 requires Windows`), lets you click-to-jump to that node on the canvas, and offers **1-click "Run on Remote Windows Host (`win-etl-01`)"** or **"Migrate Script to Tier B (.NET 11)"** where applicable!
- 🔴 **Blocked on Selected Target** — E.g., missing custom component bundle or missing `bq` CLI tool on the selected target, with remediation steps.

---

## 6. Opt-In Remote Windows Execution (`VariaRemoteHostService`)

This directly addresses the user's idea: **let users explicitly enable/install a lightweight remote host service on a Windows machine that has SSIS, so Linux, macOS, and SSIS-less Windows workstations can execute Windows-only (or 100%-native-parity) packages seamlessly — and choose freely between local `.NET 11`, local Windows, and remote Windows!**

### 6.1 Why `VariaRemoteHostService` Is Architectural Gold
1. **Zero feature loss on macOS & Linux:** Even for the hardest legacy enterprise packages (Access/Excel, KingswaySoft, COZYROC, 32-bit drivers, Win32 P/Invoke custom tasks, MSDTC), a developer on a MacBook Pro or Linux laptop gets the **full local-like experience**:
   - Click **Run Package** (or **Run Selected** subset)
   - Watch **Live Grouped `Build & Execution Output`**, **Live Data Viewers (`GridView` with Pause/Step/Detach!)**, **Live Heat Map**, and **Live Parallel Container Gantt** stream in real time across the network!
   - Run **Validate Package**, **Refresh Metadata**, **Test Connection**, and **Scan Installed Extensions** (including runtime component icon extraction!) against the Windows host's real SSIS runtime and drivers!
2. **Protocol Reuse (Near-Zero Duplication):** `Varia.SsisHost` *already* isolates every run via chunked in-memory `StageStore` (`ssisHost.stage.begin`/`chunk`/`commit`) + `ssisHost.exec.run` + `ssisHost.exec.viewerControl` + `ssisHost.exec.validate` + `ssisHost.metadata.refresh` + `ssisHost.conn.test` + `ssisHost.extensions.list`. `VariaRemoteHostService` simply wraps `Varia.SsisHost.exe` behind an authenticated, multiplexed remote transport carrying the **exact same Protocol v2 MsgPack frames**!

### 6.2 Two Opt-In Deployment & Transport Modes (User's Choice)

| Aspect | Mode 1: **SSH Tunnel (Personal Dev / Zero-Infra Default)** | Mode 2: **Managed Windows Service (Team / Shared Runner)** |
|---|---|---|
| **Target Setup** | Developer's own Windows VM / workstation with OpenSSH Server enabled + `VariaRemoteHost` CLI installed (user-scoped, no Admin required if SSH already works). | Dedicated Windows Server / build runner with `VariaRemoteHostService` installed as an opt-in Windows Service via `varia-remote-host install`. |
| **Network Exposure** | **Zero open inbound ports** beyond existing SSH (`22`). Varia establishes an SSH subprocess (`ssh -T` stdio proxy or local loopback port forward to `127.0.0.1` / named pipe). | Explicit opt-in bind address + **mandatory TLS 1.3 with Mutual TLS (mTLS)** client certificate authentication (never plaintext HTTP, never unauthenticated). |
| **Authentication** | Reuses user's existing OS SSH keys, hardware FIDO2 keys, or Kerberos GSSAPI — **zero new credentials stored in Varia**. | Out-of-band pairing flow: Windows host generates a 10-minute one-time pairing token; Varia exchanges an Ed25519/ECDSA client CSR, receives a pinned host cert fingerprint + client cert stored in OS Credential Store. |
| **Windows Identity** | Runs as the connecting Windows user (inherits their Kerberos/Windows Auth for `SSISDB`/SQL Server & network shares!). | Runs as a dedicated low-privilege Windows Service account (or gMSA) — **NEVER `NT AUTHORITY\SYSTEM`**. |
| **Best For** | Individual developers on macOS/Linux with a Windows dev VM or jump box. | Engineering teams sharing a central Windows SSIS execution/validation host. |

### 6.3 Hardened Security Model for `VariaRemoteHostService`
Because executing an SSIS package is functionally equivalent to executing arbitrary code (C# scripts, `Execute Process`, SQL statements), the security posture must be airtight from day one:

1. **Strictly Opt-In & Disabled by Default:** Varia desktop NEVER installs, starts, or listens as a remote service unless the user explicitly runs the Remote Host Setup Wizard / CLI on the Windows host.
2. **Per-Run Isolation & Resource Governance:**
   - Spawns a fresh isolated `Varia.SsisHost.exe` worker per run (or strictly per-authenticated-client session) attached to a `WindowsJobObject` (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), so disconnect/cancel/crash kills the entire process tree including child `ScriptProxy` workers.
   - Configurable server-side policy (`remote-host.policy.json`): max concurrent runs (default `2`), max staged payload size (default `256 MiB`), max run wall-clock timeout (default `30 min`), allowed client cert thumbprints/SSH principals, and optional restriction of `Execute Process` or local disk paths.
3. **Zero-Persistence Secret Hygiene:**
   - All `SensitiveMethods` / `sensitive: true` frames (passwords, `.ispac` streams, Data Viewer rows) travel inside TLS 1.3 / SSH encryption, are held in memory only (`StageStore` + `CryptographicOperations.ZeroMemory`), and are wiped immediately on completion, cancellation, or disconnect.
   - Never persist caller credentials or decrypted packages on the remote Windows host's disk.
4. **Workspace Trust Gate (Client-Side):**
   - Just like local execution, Varia Desktop refuses to send packages from a **Restricted (Untrusted)** workspace to any remote host.
5. **Explicit Path Mapping for Local File References:**
   - When running a macOS/Linux package on a remote Windows host, local file paths (e.g., Flat File `/Users/alice/samples/orders.csv`) do not exist on Windows.
   - `VariaRemoteHostService` supports two clean options configured per remote profile:
     - **Variable/Parameter Overrides at Run Time** (e.g., override `$Project::InputDir = \\fileserver\dev\orders` — reuses Varia's existing Parameter/Variable override support!).
     - **Optional Ephemeral Input/Output File Sync** (explicitly user-approved small sample files `<= 64 MiB` uploaded into the run's ephemeral sandbox dir with automatic path rewriting for dev/test loops, wiped on run exit).
6. **Immutable Audit Log on the Windows Host:**
   - Logs every connection, client identity/cert thumbprint, package name, SHA-256 of staged payload, start/end time, exit status, and cancellation to Windows Event Log / JSONL audit file (never logging secrets or row payloads).

### 6.4 User-Controlled Execution Target & Hybrid Policy

In `RunBar`, users see a clean **Execution Target** selector alongside the **Portability Badge**:

1. **`Auto (Recommended)`:**
   - On Windows: uses local `Varia.SsisHost` by default (or local `.NET 11` if the user enables "Prefer Cross-Platform Engine for portability testing").
   - On Linux/macOS: runs on local **`Varia.Ssis.Engine` (.NET 11)** if Portability Analyzer reports **Tier 1/2 (Cross-Platform Ready)**; if **Tier 3 (Windows Required)** and a `VariaRemoteHostService` target is configured, shows an explicit one-click **"Run on `win-etl-01` (Remote Windows)"** action (or auto-routes if the user opts into auto-remote routing for that workspace!).
2. **`Local Cross-Platform (.NET 11)`:** Forces local managed engine on *any* OS (including Windows — huge win for testing whether a package will work on Linux containers / macOS teammates!).
3. **`Local Windows SSIS (ManagedDTS)`:** Forces native local Windows SSIS runtime (Windows only).
4. **`Remote Windows (<Host Name>)`:** Forces full native Microsoft `ManagedDTS` execution (plus remote Validate, Metadata Refresh, Test Connection) on a specific configured `VariaRemoteHostService` host.

> **Design Call on Package-Level vs. Task-Level Hybrid Execution:**
> - **v1 (Recommended): Package-Level Routing.** A single run targets *one* engine (`Local .NET 11` **or** `Local Windows` **or** `Remote Windows`). This keeps variable state, transactions, `RetainSameConnection`, Data Flow memory buffers, and failure semantics 100% deterministic and debuggable.
> - **Future (Exploratory v2): Task-Level Hybrid Split.** If users later want a single package to run 10 tasks on Linux `.NET 11` and proxy 1 legacy Access/Excel task to `VariaRemoteHostService` mid-run, `Varia.Ssis.Engine`'s Control Flow dispatcher can treat a Windows-only task as a remote sub-run (serializing `ReadOnlyVariables` → remote `SubsetPackageMutator` run → deserializing `ReadWriteVariables` back). Keeping v1 at package-level avoids premature complexity while leaving the Control Flow task-executor interface cleanly pluggable for v2!

---

## 7. Proposed Phased Delivery Roadmap (For Deliberation)

Before writing production code, we can validate the highest-leverage pieces incrementally so every milestone delivers standalone user value:

| Milestone | Scope | Standalone User Value |
|---|---|---|
| **Phase 8A — Dynamic Portability Analyzer & Target Abstraction** | `SsisPortabilityAnalyzer` (static package + `PEReader` IL scanner), `ISsisExecutionProvider` interface refactoring in Electron Main, Run Bar **Portability Badge** & **Execution Target Picker**, plus 1-click *Tier A → Tier B* Roslyn migration helper. | Immediately tells every user (Windows, Linux, macOS) *why* a package is or isn't portable, down to exact tasks, OLE DB providers, and IL API calls. |
| **Phase 8B — Opt-In `VariaRemoteHostService` (SSH Tunnel First + Managed mTLS Service)** | `Varia.SsisRemoteHost` wrapper over `Varia.SsisHost.exe` + SSH tunnel transport (v1) + mTLS Windows Service installer/pairing wizard (v2), capability discovery, remote Execution + Data Viewers + Live Heat Map/Gantt + Validate + Metadata Refresh + Test Connection. | Immediately unlocks **100% SSIS runtime fidelity** on macOS and Linux (and SSIS-less Windows laptops) for *every* legacy & custom package on day one! |
| **Phase 8C — `Varia.Ssis.Engine` Core (Control Flow + Managed Tasks + Tier B Scripts)** | Pure `.NET 11` Control Flow DAG scheduler, containers, precedence constraints, event handlers, `SsisExpressionEvaluator` integration, `Execute SQL` (`SqlClient`/ODBC), `Expression Task`, `File System`, `Execute Process`, `Execute Package`, Tier B `.NET 11` in-process Script Task, and full `execution.progress` + Performance Span telemetry. | Runs real Control Flow orchestration packages natively on Linux/macOS/Windows with **zero SQL Server SSIS install**. |
| **Phase 8D — `Varia.Ssis.Engine` Vectorized Data Flow Pipeline** | Bounded-buffer managed pipeline engine (`SqlClient`/`SqlBulkCopy`, Flat File, ODBC, Derived Column, Conditional Split, Data Conversion, Lookup, Multicast, Union All, Row Count, Sort, Aggregate, Merge Join, OLE DB Command, Tier B Script Component) + native in-process **Live Data Viewers** + parity test suite diffing outputs against real Windows `DTExec`. | Runs end-to-end ETL Data Flows natively on Linux/macOS/Windows with live `GridView` Data Viewers and Heat Map/Gantt! |
| **Phase 8E — Clean-Room `ManagedDTS` Facade & Cross-Platform Plugin Bundles** | `AssemblyLoadContext` clean-room `ManagedDTS` shim for pure-IL `net472` custom tasks & Tier A scripts + signed `.varia-ssis-pkg.zip` plugin store + `externalTools` probes. | Runs pure-IL custom .NET Framework tasks (child-process + `FireInformation`/`FireError`) on Linux/macOS without recompiling! |
| **Phase 8F (Optional / Blue-Sky) — Headless CLI Runner & Scale-Out Bridge** | Standalone `varia-ssis-run` CLI (for Linux CI/Docker/Kubernetes) and optional `SSISDB`/SQL Agent heterogeneous worker pool routing. | Lets teams run cross-platform packages in CI/CD containers and heterogeneous worker pools outside the desktop app. |

---

## 8. Key Open Questions for Deliberation

Before turning this exploratory design into an implementation plan, here are the highest-leverage design decisions to align on:

1. **Sequencing Priority — Remote Windows Host (`8B`) vs. Local `.NET 11` Engine (`8C/8D`) First?**
   - **Option 1 (`8A` Portability Analyzer → `8B` `VariaRemoteHostService` → `8C/8D` `.NET 11` Engine):** Gives macOS/Linux users **100% full SSIS execution, Data Viewers, Validate, and Metadata Refresh fastest** (reusing existing `Varia.SsisHost`), then layers local `.NET 11` native execution so portable packages no longer even need a Windows host.
   - **Option 2 (`8A` Portability Analyzer → `8C/8D` `.NET 11` Engine → `8B` `VariaRemoteHostService`):** Proves out local cross-platform `.NET 11` execution first with zero Windows dependency, then adds remote Windows fallback for legacy/COM packages.
2. **Remote Host Transport Priority:** Start with **SSH Tunnel mode** (zero firewall/cert overhead for developers with a Windows VM/box) + **Managed mTLS Windows Service** second, or build the **mTLS Windows Service** right alongside SSH from day one?
3. **OLE DB → `SqlClient` Translation Fidelity:** When running an `OLE DB` SQL Server connection on `.NET 11` via `Microsoft.Data.SqlClient`, should Varia enable translation **automatically with a clear info banner** (default), or require an explicit per-workspace opt-in?
4. **Task-Level Hybrid Split Execution:** Confirm keeping v1 strictly **package-level routing** (entire package runs on one chosen target) and deferring task-level cross-host split execution to a later exploration.
5. **CLI / Headless Runner (`varia-ssis-run`):** Should `Varia.Ssis.Engine` be factored from day one as a standalone `.NET 11` class library + thin CLI executable (so CI pipelines and Linux containers can run packages directly without Electron)?
