# SSIS Studio — Architecture & Phased Implementation Plan

> Work-in-progress plan targeting pre-release integration branch `prerelease/ssis-studio` (branched from `main`).
> While developing on `prerelease/ssis-studio`, `docs/ipc.md`, `backend/package-licenses.json` (for any new NuGet packages), and generated catalogs (`commands-docs`, `settings-catalog`, `icons`, `ssis-catalog`, `monaco-keybindings`) are updated in the same PR that changes their sources. User-facing docs (`docs/ssis-studio.md`, Getting Started guides/samples, `CHANGELOG.md`) land in the final release-gate PR before merging to `main`, at which point this plan is deleted per `CLAUDE.md`.
>
> Interactive Calm Pro visual mockup: [docs/mockups/ssis-studio.html](mockups/ssis-studio.html).

---

## 1. Goals & Non-Goals

### Goals
1. **Dedicated first-class SSIS workspace inside Varia** with a **lossless workspace switcher** (SQL Workbench / SSIS Studio) that preserves all live SQL connections, query tabs, result sets, popout windows, and `SSISDB` monitors while pausing hidden PixiJS GPU tickers, reporting hidden grids to `ResultVisibilityService`, and marking docked SQL live views hidden so `LiveService` throttles them to `hiddenIntervalMs` (30 s) while popped-out live windows stay active.
2. **No Visual Studio or VSTA required:**
   - **Authoring, `.ispac` packaging, and `SSISDB` deployment** require only the `.NET` SDK (MSBuild) — zero Visual Studio or VSTA.
   - **Local execution, `ManagedDTS` COM validation, and WinForms `IDtsTaskUI` hosting** run on Windows when a local SQL Server Integration Services runtime (`15.0`/`16.0`/`17.0`) is installed (clearly distinguished in Toolchain Readiness UI).
3. **Cross-platform core + isolated Windows native host:**
   - **Windows, Linux, and macOS (`.NET 11` `Varia.Ssis.Core`):** Open/create `.sln`/`.slnx`/`.dtproj`/`.dtsx`, edit Control/Data Flow logical models, edit `Project.params` / `.conmgr` / Variables / Expressions, author & build C# scripts (when SSIS reference assemblies are configured; see §2.2), pack `.ispac`, handle `DontSaveSensitive` and password protection levels, and deploy to / import from `SSISDB` (where server auth permits; see §2.5).
   - **Windows native host (isolated `.NET Framework 4.8` x64 `Varia.SsisHost`):** Full `ManagedDTS` / COM metadata validation (`ReinitializeMetaData`), hosting 3rd-party and classic `IDtsTaskUI` / `IDtsComponentUI` WinForms dialogs, DPAPI `UserKey` protection, and local execution (whole package, single container, `Ctrl+Click` subset, and **Pause at Start** attach-debugger).
4. **Clean Git ergonomics without breaking SSDT:**
   - Canonical deterministic `.dtsx` logical XML (lossless preservation of unknown `<DTS:ObjectData>` / 3rd-party payloads).
   - Canvas positions, collapsed container state, and annotations live in `.varia/<Package>.dtsx.varia.json` sidecars (seeded once from `<DTS:DesignTimeProperties>` on first open; Clean Git Mode strips `<DTS:DesignTimeProperties>`, with an optional mixed-team setting to preserve existing SSDT layout untouched).
   - Script Task & Script Component source code lives as real Git-tracked `.cs` + manifest/project files under `scripts/<Package>/<Task>/`; compiled binaries are injected only into build outputs (`bin/*.dtsx`, `bin/*.ispac`), never committed as base64 blobs inside source `.dtsx` (with an opt-in SSDT binary sync mode).
5. **Multi-project Solutions + non-blocking `safeStorage` password unlock:** Open `.sln`/`.slnx` with multiple `.dtproj` projects, support Load/Unload per project, auto-unlock password-protected projects silently from Electron `safeStorage` (reusing `SecretCipher` with an authenticated inner seal), and defer locked projects inline without freezing solution open or popping sequential blocking password modals.
6. **Modern PixiJS Control Flow & Data Flow designer** with collapsible containers, expression-badged precedence constraints, interactive **Column Lineage** tracing, Event Handlers, and animated live row counts during local runs.
7. **Target SQL Server / SSIS versions:** SQL Server **2019, 2022, and 2025** (`PackageFormatVersion 8`, component assembly bands `15.0` / `16.0` / `17.0`). Older 2016/2017 packages open best-effort without dedicated test matrix cost.

### Explicit Non-Goals (v1)
- No bespoke visual step-through SSIS breakpoint debugger or Data Flow live Data Viewer breakpoints in v1 (**Pause at Start** + PID surfacing for Rider / VS Code / Visual Studio attach + live `IDTSEvents` task/row progress is the v1 execution & debugging baseline).
- No 32-bit `Varia.SsisHost.x86.exe` in v1 (x64 host only in v1; 32-bit host routing for legacy ACE/Excel drivers and `WOW6432Node` UIs is a clean post-v1 follow-up).
- No `hostfxr` in-process CoreCLR hosting inside `.NET Framework 4.8` (`dtexec.exe` / `ISServerExec.exe`): unsupported by Microsoft and conflicts across multiple `.NET Core` scripts in one process. Secured Named Pipe batched IPC is the sole v1 proxy transport.
- No macOS/Linux local execution of Windows COM SSIS runtime components.

---

## 2. System Architecture & Security Boundaries

```text
Renderer (sandboxed, untrusted — React 19 + Dockview + Monaco 0.58 + PixiJS w/ pixi.js/unsafe-eval)
 ├── Dual Dockview Roots (hidden root: visibility:hidden + pointer-events:none + inert; NEVER display:none 0×0)
 │    ├── SQL Workbench Root (existing Varia workbench — layout flush suppressed; LiveService throttled)
 │    └── SSIS Studio Root (Empty Start / Solution Explorer / PixiJS Canvas / Script Monaco / Inspectors)
 └── window.varia.ssisStudio.* (strict preload surface — opaque handles only; never raw FS paths or secrets)
        │
        ▼ (trusted() + strict zod + WorkspaceTrustGate + SsisWorkspaceRegistry + per-process method tables)
Electron Main Process
 ├── SsisWorkspaceRegistry (canonical realpath containment; OS dialogs + ssis-recent.json; smokeProfile guard)
 ├── SsisWorkspaceTrustStore (atomic JSON keyed by exact canonical realpath; honors smokeProfile guard)
 ├── SsisProjectVault (reuses src/main/secret-cipher.ts async safeStorage + SHA-256 inner sealCheck + reEncrypt)
 ├── ScriptBuildRunner (spawns dotnet restore/build directly from Main w/ scrubbed env & tree-kill; NEVER from Varia.Backend)
 ├── BackendSupervisor ───────► Varia.Backend (.NET 11, cross-platform, lean ReadyToRun; NO Roslyn, NO build spawns!)
 │                               ├── Existing SQL / SMO / SSISDB Catalog & Action services
 │                               └── Varia.Ssis.Core (pure XML DOM, .sln/.dtproj, Expr eval, .ispac, SSISDB deploy/import)
 │                                   └── Dedicated `ssisStudio` MethodLane (isolated from `metadata` & `ssis` lanes)
 ├── ScriptLangSupervisor ────► Varia.Ssis.ScriptLangHost (.NET 11, lazy-spawned, ZERO SQL/Entra/BigQuery secrets)
 │                               ├── ZERO shared ProjectReferences w/ Varia.Backend; staged separately & deterministically merged
 │                               └── Roslyn AdhocWorkspace (bounded files/deadlines; allowlisted refs only; NO MSBuildWorkspace / NO Analyzers)
 └── SsisHostSupervisor ──────► Varia.SsisHost.exe (.NET Framework 4.8 x64, Windows-only, on-demand Standby)
                                 ├── Separate from cross-platform Varia.SqlManager.slnx (lives in Varia.SsisHost.slnx; CPM opt-out)
                                 ├── ZERO compile-time Microsoft.SqlServer.* refs (runtime Assembly.Load + Reflection.Emit TypeBuilder)
                                 ├── Non-STA Protocol v2 I/O threads isolated from [STAThread] WinForms message pump
                                 └── In-memory LoadFromXml / OpenProject(MemoryStream) + IDTSEvents + Pause-at-Start PID gate
```

### 2.1 Process Isolation, Secrets & Untrusted Repository Protection

1. **Three-Process Isolation & Conflict-Free Dual-Apphost Packaging:**
   - `Varia.Backend` holds live SQL connections, Entra ID tokens, BigQuery tokens, and the Search Objects AES-256-GCM key (`docs/architecture.md`). **Neither Roslyn, MSBuild, COM, nor `dotnet restore`/`dotnet build` child processes ever run inside or under `Varia.Backend`.**
   - `Varia.Ssis.Core` inside `Varia.Backend` stays 100% pure (generating staged `.csproj`/`NuGet.config`/`*.g.cs` inputs and repacking compiled outputs); **`ScriptBuildRunner` in Electron Main (`src/main/ssis-studio/script-build-runner.ts`) spawns `dotnet restore` / `dotnet build` directly** with a scrubbed environment, bounded stdout/stderr, process-tree cancel kill, and unconditional `will-quit` cleanup.
   - `Varia.Ssis.ScriptLangHost` is a lazy-spawned `.NET 11` sidecar dedicated solely to C# IntelliSense/diagnostics. It has zero database credentials or tokens and loads user C# source exclusively into a Roslyn **`AdhocWorkspace`** with:
     - Strictly allowlisted metadata references only (never repo-supplied DLLs or `#r`/`#load` scripting directives),
     - `AnalyzerReferences` disabled (never `MSBuildWorkspace`),
     - Strict untrusted-mode bounds: max file count, ≤ 1M chars per file, and per-request parse/typecheck cancellation deadlines.
   - **Conflict-free dual-apphost packaging (`artifacts/release-backend`):**
     - Enable Central Package Management (`backend/Directory.Packages.props`) with **`<CentralPackageTransitivePinningEnabled>true</CentralPackageTransitivePinningEnabled>`**, explicitly pinning shared direct and transitive overlaps (e.g., `Microsoft.Bcl.AsyncInterfaces`, `System.Memory.Data`) so `Varia.Backend` and `Varia.Ssis.ScriptLangHost` resolve every shared NuGet package to the exact same version.
     - `.NET Framework` projects under `backend/` (`Varia.SsisHost`, `Varia.SsisHost.Tests`, `Varia.Ssis.ScriptProxyShim`) explicitly opt out via `<ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally>`, isolating them from `net11.0` transitive pins and decoupling PR 1C from PR 1B-1.
     - **`Varia.Ssis.ScriptLangHost.csproj` shares ZERO `<ProjectReference>`s with `Varia.Backend.csproj`** (using source-linked protocol framing files compiled into its own `obj/`, and **not** granting `InternalsVisibleTo("Varia.Backend.Tests")` — keeping source-linked `Varia.Backend.Protocol` types `internal` while exposing the Roslyn `AdhocWorkspace` engine as `public` so `Varia.Backend.Tests` never hits `CS0433` ambiguity), guaranteeing concurrent `dotnet publish` invocations in `scripts/package-prepare.mjs` can never race on shared `obj/`/`bin/` outputs.
     - `Varia.Ssis.ScriptLangHost.csproj` sets `RuntimeIdentifiers` (matching `Varia.Backend`), `RestorePackagesWithLockFile=true`, `PublishReadyToRun=false` (IL-only — avoiding 60–100 MB of Roslyn R2R bloat), `<SatelliteResourceLanguages>en</SatelliteResourceLanguages>` (dropping 13 unused Roslyn satellite folders), and **RID-conditional** pack suppression (matching `Varia.Backend.csproj:13-14` so RID self-contained publishes never fail with `NETSDK1082`):
       `<EnableRuntimePackDownload Condition="'$(RuntimeIdentifier)' == ''">false</EnableRuntimePackDownload>`
       `<EnableAppHostPackDownload Condition="'$(RuntimeIdentifier)' == ''">false</EnableAppHostPackDownload>`
     - `scripts/package-prepare.mjs` publishes `Varia.Backend` (ReadyToRun) into `artifacts/staging-backend` and `Varia.Ssis.ScriptLangHost` (IL-only) into `artifacts/staging-langhost` concurrently, then runs a **deterministic merge step** into `artifacts/release-backend` that retains `Varia.Backend`'s ReadyToRun binaries for identical-version overlaps and **hard-fails** if any overlapping assembly differs in version between `Varia.Backend.deps.json` and `Varia.Ssis.ScriptLangHost.deps.json`.
     - `build/backend-check.cjs` validates both `Varia.Backend(.exe)` and `Varia.Ssis.ScriptLangHost(.exe)`, both `.deps.json` RID/TFM/version-compatibility invariants, `includedFrameworks`, and `machOSigned` on `osx-arm64`. Because `.NET` resolves assemblies strictly per apphost `.deps.json`, `Varia.Backend` never loads Roslyn (preserving its startup latency and `startup.idle.backendMb: 100 MB` reported target in `tests/bench/floors.json`).
   - **Unconditional shutdown before `Varia.Updater`:** In `src/main/index.ts`, `will-quit` stops `SsisHostSupervisor`, `ScriptLangSupervisor`, and any active `ScriptBuildRunner` child trees **unconditionally** (even when `backendStopped || !backend`) before calling `installArmedUpdate()` (`Varia.Updater.exe swap`), and `resetRendererState` tears down active SSIS Studio sessions cleanly so no orphaned processes or locked `.exe` files remain.

2. **Workspace Trust Gate (True RCE Boundary for Untrusted Repositories):**
   - Newly opened solution/project folders default to **Restricted (Untrusted) Mode**: read-only inspection, XML/graph viewing, and bounded `AdhocWorkspace` syntax/type checking work safely, while **all active or side-effecting operations are blocked**:
     - `dotnet restore` / `dotnet build` (Tier A & Tier B),
     - Local package execution (`Varia.SsisHost`),
     - `ManagedDTS` COM activation, WinForms `IDtsTaskUI` hosting, and **Metadata Refresh** (both COM `ReinitializeMetaData` and SQL `sp_describe_first_result_set` — never auto-run on open),
     - **Test Connection** (preventing untrusted `.conmgr` files from triggering outbound NTLM/Kerberos leaks, SSRF, or COM provider activation),
     - **`SSISDB` Deploy**.
   - Workspace Trust (`src/main/ssis-workspace-trust.ts`, atomic `ssis-workspace-trust.json`) is keyed strictly by the **exact canonical `realpath`** of each trusted root (never inherited by parent folders or newly-referenced external sibling `.dtproj` paths from a `.sln` edit), and honors `profilePathsRefused(smokeProfile)` (`src/main/sandbox-guard.ts`) so packaged smoke runs cannot trust planted folders.
   - Workspace Trust is explicitly documented as the true RCE boundary for MSBuild (because NuGet `build/`/`buildTransitive/*.targets` can execute during `dotnet build` even with directory props disabled). As defense-in-depth on trusted workspaces, ephemeral builds run in a clean staging folder with an explicit `NuGet.config` policy, a Varia-generated `.csproj` (`PackageReference` + `Compile` items only), and `/p:ImportDirectoryBuildProps=false /p:ImportDirectoryBuildTargets=false /p:RunAnalyzers=false` (unless the user opts into custom MSBuild targets).

3. **Zero Plaintext Secrets on Disk, No Secrets to Renderer, & Authenticated `safeStorage` Vault:**
   - **Renderer never receives decrypted secrets:** `Varia.Backend` NEVER sends decrypted `SSIS:Sensitive="1"` `Project.params` values or `.dtsx`/`.conmgr` passwords over IPC to the renderer. Snapshots return `{ hasValue: true, sensitive: true }` only; unchanged secrets are preserved in backend memory on save; edits enter exclusively through write-only `SensitiveMethods` secret slots (matching `ObjectDialogService.setSecret` in `docs/architecture.md`).
   - **In-memory transfer to `Varia.SsisHost` (zero plaintext temp files):**
     - `ManagedDTS` natively supports `Application.LoadFromXml(xml, events)` and `Project.OpenProject(MemoryStream, accessMode, password)`. **100% in-memory loading is the primary path** for execution, metadata refresh, and WinForms UI.
     - Because Protocol v2 `DATA` frames are strictly `backend → main` unidirectional and `REQUEST` bodies cap at 4 MiB (`docs/ipc.md`), main transfers snapshots > 2 MiB to `Varia.SsisHost` via a dedicated **bounded sensitive chunked-upload RPC** (`ssisHost.stage.begin` / `ssisHost.stage.chunk` ≤ 2 MiB on `SsisHost` `SensitiveMethods` / `ssisHost.stage.commit`, 256 MiB total cap, buffer-zeroed on both sides).
     - If a legacy COM component strictly requires a disk path, stage only an **AES-256 encrypted** artifact (never 3DES: `EncryptAllWithPassword` with a 256-bit CSPRNG ephemeral key, or Windows DPAPI `UserKey`) inside a user-private directory protected by an explicit `CurrentUser`-only Windows `DirectorySecurity` DACL (since Windows ignores POSIX `0o700`), pass the ephemeral key solely in a zeroed `SensitiveMethods` frame, and unlink in `finally` + symlink/reparse-point-safe startup sweep (matching `IndexStore`).
   - **`SsisProjectVault` (`src/main/ssis-project-vault.ts`):** Mirrors `src/main/saved-passwords.ts`:
     - Reuses the shared `SecretCipher` (`src/main/secret-cipher.ts`, async `safeStorage` only; respects `VARIA_TEST_SAFE_STORAGE=test|none` and `lockedCipher()` during `smokeProfile`).
     - Persists atomic `0600` `ssis-project-passwords.json` (quarantined if corrupt) with an authenticated **SHA-256 `sealCheck` (`timingSafeEqual`) inside the ciphertext** over `(canonicalProjectPathHash, projectKey, password, revision)` to defeat unauthenticated AES-CBC ciphertext swapping on macOS/Linux.
     - `projectKey` uses the `.sln` `ProjectGuid` when opened via a solution, and falls back deterministically to `standalone:<canonicalProjectPathHash>` for standalone `.dtproj` files (moving/renaming a repo or checking out a new worktree cleanly re-prompts once).
     - Re-encrypts automatically when `decrypt().reEncrypt === true`. Unlocked session passwords stay solely in main memory (scrubbed on unload, close solution, or quit) and re-inject only into `SensitiveMethods` frames on `Varia.Backend` or `Varia.SsisHost` restart.

4. **Strict Dual-Side Path Containment & Per-Process Method Isolation:**
   - **`src/shared/ipc/methods.ts` stays exclusively for `Varia.Backend`** (preserving `BackendSupervisor`'s exact `HELLO.methods` compatibility check). Every path-taking or password-taking `Varia.Backend` method lives strictly in `mainOnlyMethods` (`src/shared/ipc/methods.ts`, enforced by `tests/validation.test.ts`), NEVER in renderer-callable `requestSchemas`.
   - `Varia.SsisHost` and `Varia.Ssis.ScriptLangHost` each define their own dedicated method-policy & `SensitiveMethods` tables (`src/shared/ssis-host/methods.ts` and `src/shared/ssis-studio/script-lang.ts`); `tests/validation.test.ts` asserts that neither sidecar's methods appear in `requestSchemas` or `portRequestSchema`.
   - The renderer calls dedicated main-only `varia:ssis-studio-*` IPC channels passing opaque workspace/project/file IDs only. Main-only operations (`listVault`, `forgetProjectPassword`, OS dialogs) never touch `Varia.Backend`.
   - Both Electron main (`SsisWorkspaceRegistry`) AND `Varia.Backend` enforce canonical path containment (`realpath` / `GetFinalPathNameByHandle`), refusing `..` traversal, symlinks/reparse points escaping the root, UNC shares (`\\attacker\share` — preventing outbound SMB NTLM leaks), NT device paths (`\\?\`, `\\.\`), NTFS Alternate Data Streams (`:stream`), Windows reserved device names (`CON`, `NUL`, `PRN`), and dot-directories like `.git`.
   - If a `.sln` references a sibling `.dtproj` outside the solution directory, main prompts for explicit user authorization before adding that canonical root to `SsisWorkspaceRegistry` (and it starts Untrusted until trusted).
   - `ssis-recent.json`, `SsisWorkspaceRegistry`, and `SsisWorkspaceTrustStore` all honor `profilePathsRefused(smokeProfile)`.
   - `.ispac` unpacking enforces Zip-Slip canonical prefix checks per entry, allowlisted extensions, `.git` refusal, max entry count, and a 256 MiB streaming uncompressed-byte cap.

### 2.2 Two-Tier Script Engine, Reference Assemblies & Secured IPC Proxy

1. **Separate Codecs for Control Flow vs. Data Flow Scripts:**
   - **Control Flow `ScriptTask`** (`ScriptTaskProjectCodec`): reads/writes `<DTS:ObjectData><ScriptProject>` (`<ProjectItem>` + `<BinaryItem>`).
   - **Data Flow `ScriptComponent`** (`ScriptComponentCodec`): reads/writes `<component><properties>` flat alternating `[relativePath, content]` string arrays inside `<property name="SourceCode" isArray="true">` and `<property name="BinaryCode" isArray="true">`, keyed by `VSTAProjectName` (`SC_<32-hex-guid>`), generating `ComponentWrapper.cs` and `BufferWrapper.cs` bound via `BufferManager.FindColumnByLineageID`.
   - Both codecs are pinned against real SSDT-generated `.dtsx` golden fixtures.

2. **SSIS Reference Assemblies (`15.0` / `16.0` / `17.0`) & Offline SDK Packaging:**
   - Compiling `ScriptMain`/`UserComponent` against `Microsoft.SqlServer.ManagedDTS`, `ScriptTask`, `TxScript`, `DTSPipelineWrap`, and `PipelineHost` requires reference assemblies matching `PublicKeyToken=89845dcd8080cc91` (not on NuGet; proprietary DLLs cannot be checked into Varia per `tests/backend-licenses.test.ts`).
   - **Windows:** Auto-resolve from local SQL Server/SSIS GAC or extract metadata-only ref stubs into Varia's local SDK cache per SQL band (`15.0`/`16.0`/`17.0`).
   - **Linux / macOS (and Windows without local SSIS):** Support a user-configured SSIS Ref Assembly folder (generated once from a Windows machine via `varia ssis extract-refs`), surfaced clearly in Toolchain Readiness. Offline `.NET` CI tests validate against clean-room synthetic stubs.
   - **Packaged Tier B SDK assets (`resources/ssis-sdk/`):**
     - `Varia.Ssis.ScriptSdk.csproj` targets **`$(VariaScriptSdkTargetFramework)`** (`net11.0`, defined in `backend/Directory.Build.props` as the single source of truth alongside `<VariaNetTargetFramework>` so future `.NET 12+` upgrades are a single-line edit + lock-file restore; `<ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally>`, `<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>`, zero third-party dependencies so no backend transitive pin can leak into the `.nupkg` nuspec) and packs to `resources/ssis-sdk/Varia.Ssis.ScriptSdk.nupkg`.
     - `Varia.Ssis.ScriptProxyShim.csproj` targets **`net472`** (`<ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally>`, `<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>`) using `Microsoft.NETFramework.ReferenceAssemblies.net472` (MIT) with **ZERO compile-time `Microsoft.SqlServer.*` references** (pure Named Pipe + Job Object + batch codec, living in `Varia.SqlManager.slnx` so it restores and compiles cleanly on Linux, macOS, and Windows CI in `package-prepare.mjs`). `TierBBuilder` generates the thin `ScriptMain.g.cs` / `ComponentProxy.g.cs` glue bridging `Dts`/`PipelineBuffer` to `ScriptProxyShim.dll` on the user's machine.
     - Both assets are verified by `build/ssis-sdk-check.cjs`, `build/before-pack.cjs`, `scripts/appimage-check.mjs`, `.github/workflows/package.yml` (`Check release assets`), and `scripts/packaged-smoke.mjs`.

3. **Tier A (`net472` Native, Default) vs. Tier B (`.NET Core` Secured Batched IPC Proxy, Opt-In):**
   - **Tier A:** Compiles C# 13+ targeting `net472` via `dotnet build` + `Microsoft.NETFramework.ReferenceAssemblies`, bundling pure-managed NuGet dependencies **and solution-local shared C# class libraries** (`netstandard2.0` / `net472`, validated within the trusted solution root via `SsisPathGuard`) by default via **zero-dependency embedded-resource `AssemblyResolve`** (works in air-gapped environments without restoring any external repackager and requires zero GAC installs on SQL Server; optional ILRepack if pre-cached). Explicitly warns in UI that native/mixed-mode DLLs (e.g., `Microsoft.Data.SqlClient.SNI.dll`, `e_sqlite3.dll`) require Tier B or server deployment.
   - **External Script Path Pointer (Phase 6 Ready):** Each externalized script binding in `.varia/<Package>.dtsx.varia.json` stores a solution-relative `sourcePath` pointer (defaulting to `scripts/<Package>/<Task>/`) rather than hardcoding the directory convention, keeping the schema forward-compatible for Phase 6 solution-level Linked Shared Scripts (`shared-scripts/<Name>/`) without migration.
   - **Tier B (`.NET Core` Proxy):**
     - User authors against `Varia.Ssis.ScriptSdk` (`net11.0`, single-sourced from `backend/Directory.Build.props`: `VariaScriptTask`, `VariaTransformComponent<TRow>`, `VariaSourceComponent<TRow>`, `VariaDestinationComponent<TRow>`, synchronous in-place mutation + asynchronous `OutputBuffer.AddRow()`, `DirectRow()` error outputs, all 30+ `DT_*` types including BLOBs `DT_TEXT`/`DT_NTEXT`/`DT_IMAGE`, `DT_STR` code pages, `DT_DBTIMESTAMP2` scale).
     - **Secured `net472` Named Pipe (Windows default-deny DACL):** Uses a CSPRNG pipe name (passed to the child via environment/stdin, never CLI args), `maxNumberOfServerInstances: 1`, `TokenImpersonationLevel.None` on the client, and `pipeSecurity.SetAccessRuleProtection(isProtected: true, preserveInheritance: false)` with **ONLY** an `Allow` ACE for `WindowsIdentity.GetCurrent().User` (`PipeAccessRights.FullControl`, `AccessControlType.Allow`) — **never** `Deny Everyone` (which in Win32 `AccessCheck` outranks `Allow` and would deny the owner itself).
     - **Lifecycle & hang hardening:** Assigns the `.NET` proxy child process to a Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (plus parent-PID/pipe-EOF watchdog) so killing `dtexec`/`ISServerExec`/`Varia.SsisHost` leaves zero orphan processes; races `WaitForConnection()` against a bounded connect timeout and `child.WaitForExit()` so missing `.NET` runtimes or startup crashes fail fast instead of deadlocking SQL Agent.
     - **Enterprise delivery modes:** `$Project::ProxyPath` (pre-deployed read-only directory — primary enterprise mode for WDAC/AppLocker & SQL Agent service accounts) OR SHA-256 verified cache extraction (`VARIA_SSIS_PROXY_CACHE`, protected by an explicit `CurrentUser`-only Windows `DirectorySecurity` DACL and atomic temp-file + rename so concurrent Data Flow threads or local users cannot race verification).

### 2.3 `Varia.SsisHost` Zero-SSIS-Ref CI Build, Runtime Loading & WinForms Safety

- **Zero Compile-Time `Microsoft.SqlServer.*` References (CI-Buildable on `windows-latest`):** `Varia.SsisHost.csproj` (`net48`, `<ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally>`, `<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>`) has **zero compile-time references** to proprietary SQL Server/SSIS DLLs (so it builds and runs mock-assembly unit tests cleanly on GitHub Actions `windows-latest` with no SQL Server installed). At runtime on the user's Windows machine, `SsisHostSupervisor` spawns `Varia.SsisHost.exe` bound to the active project's detected `TargetServerVersion` (`15.0`/`16.0`/`17.0`), loads the real strong-named GAC/DTS assemblies via `Assembly.Load`, invokes `Application.LoadFromXml`, `Project.OpenProject`, `ReinitializeMetaData`, and `Executable.Execute` via compiled delegates/reflection, and emits `IDTSEvents` and `IServiceProvider` (`IDtsConnectionService`, `IDtsVariableService`, `IErrorCollectionService`, `IDtsClipboardService`) proxy implementations dynamically via **`System.Reflection.Emit.TypeBuilder`** against the exact loaded runtime types.
- **Modular Handler Registry:** `Varia.SsisHost` uses `SsisHostDispatcher` + per-area handler registration so parallel PRs (`2C`, `3B`, `3C-2`, `5B`) own separate handler files without dispatch conflicts.
- **Non-STA Protocol I/O Isolation:** `Varia.SsisHost` runs its Protocol v2 stdin/stdout reader, writer, and `PING`/`PONG` heartbeat on dedicated background threads, strictly separate from the `[STAThread]` WinForms UI dispatcher so modal dialogs never trip the watchdog.
- **Interactive In-Page Modal Overlay (NO `win.setEnabled(false)`):** Do **not** call Electron `BrowserWindow.setEnabled(false)` (Win32 `EnableWindow(FALSE)` blocks all input to `mainWindow`, making any in-window recovery control unclickable). Instead, show a Calm Pro **in-page modal overlay** inside `mainWindow` that blocks SSIS Studio mutations while staying interactive, offering **Bring Dialog to Front** (Win32 `SetForegroundWindow` via `SsisHost`) and **Force-Close WinForms Host** (terminating `Varia.SsisHost` cleanly).

### 2.4 Dual Dockview Root, `KeybindingService`, `MenuService`, Icons, Grid-Lint & CSP Rules

- **No `display: none` Collapse:** Switching workspaces keeps the inactive Dockview root mounted with `visibility: hidden; pointer-events: none` + `inert` (never `display: none`, which collapses Dockview to `0×0` and corrupts `workspace-layouts-v4.json`). Layout flushes are suppressed while inactive, `ResultVisibilityService` is notified, docked SQL `LiveService` views throttle to `hiddenIntervalMs` (30 s), and PixiJS tickers pause.
- **Single-Source Input, Menus, Icons & Grid Safety:**
  - Keyboard shortcuts register in `src/shared/commands/catalog.ts` gated by an `activeWorkspace` (`'sql' | 'ssis'`) context key in `KeybindingService`.
  - All context menus route strictly through `MenuService` (no ad-hoc `contextmenu` listeners).
  - **Zero inline `<svg>` and zero Unicode symbol glyphs (`→`, `⇄`, etc.) in JSX** (`tests/icons.test.ts` bans both): all arrows and object glyphs register in `src/shared/icons.ts` (conforming to 16 px live-area & half-pixel stroke checks) and render through `<Icon name="..." />`. `Minimap.tsx` renders via `<canvas>` / PixiJS (never `<svg>`).
  - Upgrade `tests/grid-lint.test.ts` to recursive scanning (`readdirSync(root, { recursive: true, encoding: 'utf8' })` with `.replace(/\\/g, '/')` normalization) and include `src/renderer/src/ssis-studio` so all nested subdirectories (`canvas/**`, `editors/**`) are checked against `innerHTML`/`dangerouslySetInnerHTML`/`.textContent =`.
  - All PixiJS canvas modules import `'pixi.js/unsafe-eval'` (matching `PlanCanvas.ts`), keeping Varia's strict CSP.
- **macOS `TitleBar` Placement:** Workspace Switcher sits cleanly to the left of `CommandCentre` beside `.title-bar-caption` with verified truncation at `1024×768` so it never collides with traffic lights or `CommandCentre`.
- **Dirty Exit & Scoped Long-Run Prompts:** Integrate unsaved SSIS packages/scripts into `src/renderer/src/services/files.ts` & `src/renderer/src/contributions/shell.ts` (`window.close` / `before-quit`). Extend `LongRun` (`src/shared/long-runs.ts`, `src/renderer/src/services/long-runs.ts`, `src/main/action-prompts.ts`, `src/main/index.ts`, `tests/action-prompts.test.ts`, `tests/long-run-service.test.ts`) once in PR 2A with `scope: 'server' | 'local'` and an explicit `serverTotal` count in `LongRunState` (registering `ssis.deploy` as `scope: 'server'` and `ssis.localRun` as `scope: 'local'`) so `restartBackend()` gates strictly on `longRuns.serverTotal > 0` while `LongRunService.restartRefusal()` / `longRunMessages.restart()` filter `scope === 'server'` (prioritizing server runs in the 16-item `runs` slice with a generic `serverTotal` fallback), and local `Varia.SsisHost` runs still guard window close/reload.

### 2.5 `SSISDB` Auth, Dedicated Streaming RPCs, Licensing & Packaging / CI Rules

- **`SSISDB` Dedicated `mainOnlyMethods` (NOT `SsisActionService`):** `ssisStudio.deployProject` and `ssisStudio.importProject` are dedicated `mainOnlyMethods` dispatched by `SsisStudioDispatcher` → `SsisDeployService` (reusing `ISsisHost`/`SsisService` profile & Error `27123` `WINDOWS_AUTH_REQUIRED` checks, wired to `varia:ssis-studio-cancel` + `varia:long-runs`, with dedicated constant-SQL lint checks). They do **not** overload renderer-callable `ssis.execute` / `SsisActionService`'s `ExecuteNonQueryAsync` step pipeline.
- **Streaming `.ispac` Transfers:** `deployProject` streams the built `.ispac` `FileStream` directly from the main-authorized project output path (`deadlineMs: 0`, `SERIALIZABLE` polling); `importProject` reads `catalog.get_project` via `SqlDataReader` (`CommandBehavior.SequentialAccess`) directly to disk inside the main-authorized destination with a 256 MiB streaming cap + Zip-Slip guard.
- **Dedicated `ssisStudio` Lane & Provider Parity:** Add a `ssisStudio` lane in `MethodLane` (`src/shared/ipc/methods.ts`) and `RequestLane` (`backend/Varia.Backend/Protocol/RequestContext.cs` + `SqlService.LaneOf`). Connection-bearing SSIS Studio methods (`deployProject`, `importProject`, `testConnection`, `refreshMetadata`) name their parameter `connectionId` and stay SQL-Server-only in `Providers.cs` / `methodPolicies`.
- **Multi-Project Packaging, CI Caches, `.NET`-Free Docs Lane & License Audit:**
  - `Varia.SsisHost.csproj` (`net48`) lives in Windows-only `Varia.SsisHost.slnx` (outside cross-platform `Varia.SqlManager.slnx`) and runs in `scripts/check.mjs` as a dedicated Windows-conditional lane inside `plan({ cpus, build, skip, platform })` — never chained with `&&` onto `'Release build (.NET)'` (per `docs/ci.md:248`).
  - `Varia.Ssis.ScriptLangHost.csproj` (`$(VariaNetTargetFramework)` = `net11.0`), `Varia.Ssis.ScriptSdk.csproj` (`$(VariaScriptSdkTargetFramework)` = `net11.0`), and `Varia.Ssis.ScriptProxyShim.csproj` (`net472` via `Microsoft.NETFramework.ReferenceAssemblies.net472`) live in `Varia.SqlManager.slnx` and build in `package.json` (`backend:build`), `scripts/check.mjs` (updating `tests/idle-waits.test.ts` & `scripts/vitest-scope.mjs`, including `build:smoke`), and `scripts/package-prepare.mjs`.
  - **Vitest sidecar testing discipline (`.NET`-free `docs` CI lane):** Vitest tests for `SsisHostSupervisor` and `ScriptLangSupervisor` use **Node mock sidecars only** (never spawning `bin/Release` binaries from Vitest), preserving `tests/idle-waits.test.ts` and `.github/workflows/ci.yml`'s `.NET`-free `docs` lane; real binary tests run in `.NET` (`Varia.SsisHost.Tests`, `Varia.Backend.Tests`) and Electron smoke suites.
  - Switch `.NET` workflow NuGet cache keys once in PR 1C across `.github/workflows/ci.yml` (all 5 `.NET` jobs), `.github/workflows/bench-desktop.yml`, `.github/workflows/ci-regressions.yml`, `.github/workflows/sql-matrix.yml`, `.github/workflows/agent-service.yml`, and `.github/workflows/package.yml` to `backend/**/packages.lock.json` (updating `tests/release-workflow.test.ts` & `tests/agent-service-workflow.test.ts`), so subsequent PRs automatically stay cached; add specific packaging-read paths to `.github/workflows/release.yml` (respecting `tests/release-workflow.test.ts:42`'s ban on broad globs); update `scripts/package-licenses.mjs` and `tests/backend-licenses.test.ts` to aggregate and audit **all** backend lock files (`Varia.Backend`, `Varia.Ssis.ScriptLangHost`, `Varia.SsisHost`, `Varia.Ssis.ScriptSdk`, `Varia.Ssis.ScriptProxyShim`) with MIT/Apache-2.0/BSD-3-Clause only (noting the NuGet cache restore prerequisite for `Varia.SsisHost` when regenerating `backend/package-licenses.json` on non-Windows).
  - `build/before-pack.cjs`, `scripts/appimage-check.mjs`, `.github/workflows/package.yml`, and `scripts/packaged-smoke.mjs` assert all packaged artifacts (`resources/backend/Varia.Ssis.ScriptLangHost(.exe)`, `resources/ssis-sdk/`, and Windows `resources/ssis-host/Varia.SsisHost.exe`).

---

## 3. Phased PR Breakdown & Dependency DAG

### Integration Branch Strategy
- **Base branch:** `prerelease/ssis-studio` cut off `main` and pushed to `origin`.
- **Feature branches:** `codex/ssis-pr<id>-<topic>` cut off `prerelease/ssis-studio` (or prerequisite stacked branch), merged back into `prerelease/ssis-studio` with **merge commits** (never squash or rebase).
- **Feature gate:** `ssisStudio.enabled` setting lands in PR 1A (`true` on `prerelease/ssis-studio`, finalized in PR 5C).
- **Incremental verification:** Every `.NET` PR runs `node scripts/offline-stress.mjs`; Linux/OS-sensitive PRs (`1A`, `1B-2`, `2A`, `4A-1`, `4A-2`, `5C`) run `npm run test:smoke:wsl` before merge; backend PRs verify `startup.idle.backendMb` target.
- **Mandatory adversarial review gate (every PR):** Before pushing or opening a PR, run an independent adversarial review cycle until **zero issues (including Low)** remain, fixing all findings (Critical, High, Medium, and Low) along the way and re-verifying after fixes.
- **Mandatory live UI/UX screenshot review (all UI-touching PRs):** Every PR with UI/UX changes (`1A`, `2A`, `2B`, `2C`, `3A`, `3B`, `3C-1`, `3C-2`, `4A-2`, `4B`, `5A`, `5B`, `5C`) must capture live Electron screenshots of the changed surfaces (Dark & Light themes where applicable, plus key interactive states/dialogs) for visual review **before pushing the PR branch to `origin`** (keeping temporary screenshot captures out of committed git files unless intentionally added to docs).

### Dependency DAG (17 Tight, Non-Conflicting PRs)

```text
Phase 0 (Foundation):   PR 0    [prerelease/ssis-studio + plan + mockup]
                          │
Phase 1 (Parallel):     PR 1A   [Workspace Switcher + Empty Start + ssis-recent + Icons/Settings + Recursive Grid-Lint]
                        PR 1B-1 [Varia.Ssis.Core (.NET 11) + CPM Directory.Packages.props + SsisPasswordCrypto.Default seam]
                        PR 1C   [Varia.SsisHost (.NET 4.8 x64, CPM opt-out, zero SSIS compile refs): Sidecar + Packaging/CI]
                          │
                          ├───► PR 1B-2 [SSDT-Verified Password Crypto (3DES/AES) wiring SsisPasswordCrypto.Default] (needs 1B-1)
                          │
Phase 2A (Convergence): PR 2A   [Solution Explorer + Load/Unload + Trust Gate + Path Guard + safeStorage Vault + LongRun scope + IPC Seam]
                                (needs 1A, 1B-1, 1C — uses SsisPasswordCrypto.Default seam)
                          │
Phase 2B–4A (Parallel): PR 2B   [Project.params + Scoped Variables + SSIS Expression Parser/Evaluator & Editor] (needs 2A)
                        PR 2C   [Connection Managers Studio + Test Connection + SQL Workbench Bridges]          (needs 2A; hooks 2B fx via 2A seam)
                        PR 3A   [PixiJS Control Flow + Containers + Constraints + Event Handlers]               (needs 2A)
                        PR 4A-1 [Externalized Scripts + Task & Component VSTA Codecs + Main ScriptBuildRunner]  (needs 1B-1, 2A)
                          │
Phase 3B–4A2 (Parallel):PR 3B   [PixiJS Data Flow Canvas + Column Lineage Engine + Metadata Refresh]            (needs 3A, 1C)
                        PR 3C-2 [Windows WinForms IDtsTaskUI/IDtsComponentUI Host + In-Page Modal Overlay]      (needs 3A, 1C)
                        PR 4A-2 [Isolated Varia.Ssis.ScriptLangHost (Staged Dual-Apphost Roslyn) + Monaco C#]   (needs 4A-1)
                          │
Phase 3C1–4B (Parallel):PR 3C-1 [Core 80/20 Native Calm Pro Control Flow & Data Flow React Editors]             (needs 3A, 3B, 2B, 2C)
                        PR 4B   [.NET Script Proxy SDK (net11.0) + Secured Named Pipe + 10k Batch + SDK Pack] (needs 4A-1, 4A-2, 1C)
                          │
Phase 5 (Integration):  PR 5A   [.ispac Builder + SSISDB Deploy/Diff (27123-aware) + SSISDB/ispac Import]       (needs 1B-2, 2A, 4A-1, 4B)
                        PR 5B   [Local Run + Partial Subset Run + Live Row Counts + Pause at Start PID Gate]    (needs 1B-2, 1C, 2B, 2C, 3A, 3B, 4B)
                          │
Phase 5C (Release):     PR 5C   [CI Smoke Shard Consolidation + ssis-studio-smoke + Docs/Help + Merge to main]  (needs All)
```

---

### Detailed PR Specifications

#### PR 0 — Integration Branch, Plan & Mockup Baseline
- **Branch:** `prerelease/ssis-studio` (off `main`)
- **Files:** `docs/ssis-studio-plan.md`, `docs/mockups/ssis-studio.html`.
- **Acceptance:** Pushed to `origin`; mockup verified syntax-clean.

#### PR 1A — Lossless Workspace Switcher & Empty SSIS Studio Shell
- **Branch:** `codex/ssis-pr1a-workspace-shell` · **Depends on:** PR 0 · **Parallel with:** PR 1B-1, PR 1C.
- **Owned files:** `src/renderer/src/ssis-studio/Shell.tsx`, `StartPage.tsx`, `src/renderer/src/App.tsx` (dual Dockview root with `visibility: hidden` + `inert` + layout-flush suppression + `LiveService` hidden throttling), `src/renderer/src/TitleBar.tsx` (Windows/Linux & macOS `1024×768`-verified switcher slots), `src/shared/settings/catalog.ts` (`ssisStudio.enabled`), `src/shared/commands/catalog.ts` (`activeWorkspace` context key), `src/shared/icons.ts` (all new SSIS/arrow stroke icons; zero Unicode symbol glyphs or inline `<svg>` in JSX), `tests/grid-lint.test.ts` (recursive `readdirSync` with `.replace(/\\/g, '/')` normalization + `src/renderer/src/ssis-studio`), `src/main/ssis-recent.ts` (atomic `ssis-recent.json` honoring `profilePathsRefused(smokeProfile)`).
- **Zero Wave-1 IPC contention:** PR 1A ships `src/main/ssis-recent.ts` + unit tests and empty-state `StartPage.tsx` with **no edits to `src/main/index.ts` or `src/preload/index.ts`** (keeping PR 1C conflict-free); PR 2A wires `ssis-recent.ts` into the modular SSIS Studio IPC seam.
- **Tests:** Dual-root preservation (asserting zero `0×0` layout flush while hidden), `LiveService` hidden throttling, `KeybindingService` workspace-scoping, `tests/icons.test.ts`, recursive `tests/grid-lint.test.ts`, `ssis-recent.json` atomic write & quarantine, regenerated catalogs, `test:smoke:wsl`.

#### PR 1B-1 — Cross-Platform SSIS Core Library (`Varia.Ssis.Core`, `.NET 11`) & CPM Baseline
- **Branch:** `codex/ssis-pr1b1-core-model` · **Depends on:** PR 0 · **Parallel with:** PR 1A, PR 1C.
- **Owned files:** `backend/Directory.Packages.props` (`ManagePackageVersionsCentrally=true`, `CentralPackageTransitivePinningEnabled=true`), `backend/Varia.Backend/Varia.Backend.csproj`, `backend/Varia.Backend/packages.lock.json`, `backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj`, `backend/package-licenses.json` (if transitive pins shift), `backend/Varia.Ssis.Core/**` (solution/project/control-flow/data-flow XML models, `ISsisPasswordCrypto` + `SsisPasswordCrypto.Default` factory seam, `SsisPathGuard`), `backend/Varia.Backend.Tests/SsisCoreChecks.cs`, `backend/Varia.Backend.Tests/Program.cs`, `backend/Varia.Backend.Tests/OfflineSuites.cs`, `Varia.SqlManager.slnx`, `.github/workflows/release.yml` (add `backend/Directory.Packages.props`), `.github/workflows/agent-service.yml`, `tests/release-workflow.test.ts`, `tests/agent-service-workflow.test.ts`.
- **Behaviour:**
  - Migrates `net11.0` backend projects to Central Package Management (`CentralPackageTransitivePinningEnabled=true`) cleanly without breaking `-p:RestoreLockedMode=true`.
  - `.sln`/`.slnx`/`.dtproj` parser & writer (Project & Package models, SQL 2019/2022/2025).
  - Canonical deterministic `.dtsx` XML DOM (Control Flow + Data Flow XML model, lossless preservation of unknown `<DTS:ObjectData>` and DTSIDs; Clean Git Mode vs. Mixed-Team `<DTS:DesignTimeProperties>` toggle).
  - `.varia/<Package>.dtsx.varia.json` sidecar (seeds initial layout once from `<DTS:DesignTimeProperties>`).
  - `Project.params` & `.conmgr` XML models; `DontSaveSensitive` stripping; `SsisPasswordCrypto.Default` stub seam (replaced cleanly by PR 1B-2 without touching `SsisStudioDispatcher.cs`).
  - Strict XML hardening (`DtdProcessing.Prohibit`, `XmlResolver = null`, depth/char caps) + `SsisPathGuard` refusing UNC, NT device, ADS, reserved names, `.git`, and symlink/reparse-point escapes.
- **Tests:** Offline `.NET` golden suite (diff determinism, XXE/path-escape refusal, 3rd-party `<DTS:ObjectData>` preservation, `.varia.json` seeding), `tests/backend-restore.test.ts`, `tests/backend-licenses.test.ts`, `tests/release-workflow.test.ts`, `tests/agent-service-workflow.test.ts`, `offline-stress.mjs`.

#### PR 1B-2 — SSDT-Verified SSIS Password Protection Crypto
- **Branch:** `codex/ssis-pr1b2-password-crypto` · **Depends on:** PR 1B-1 · **Parallel with:** PR 2A–4B (required before PR 5A, PR 5B & live password-encrypted unlock).
- **Owned files:** `backend/Varia.Ssis.Core/Crypto/**` (implements & wires `SsisPasswordCrypto.Default` cleanly inside `Varia.Ssis.Core`), `tests/fixtures/ssis/encrypted/**` (real SSDT + `dtexec`-verified golden fixtures), `backend/Varia.Backend.Tests/SsisCryptoChecks.cs`, `backend/Varia.Backend.Tests/Program.cs`, `backend/Varia.Backend.Tests/OfflineSuites.cs`.
- **Behaviour:**
  - Implements `ISsisPasswordCrypto` in pure `.NET` for `EncryptSensitiveWithPassword` and `EncryptAllWithPassword` supporting both **3DES-CBC** and **AES-256-CBC** across standalone `.dtsx` (`<EncryptedData>`) and project-level `Project.params`/`.dtproj`/`.ispac` (`SSIS:Sensitive="1"` + `<Salt>`).
- **Tests:** Offline `.NET` cross-platform round-trip & cross-decrypt checks against all checked-in SSDT golden fixtures + wrong-password deterministic error codes + `offline-stress.mjs` + `test:smoke:wsl`.

#### PR 1C — Isolated `Varia.SsisHost` Sidecar (`.NET Framework 4.8` x64, Windows) & Packaging
- **Branch:** `codex/ssis-pr1c-host-sidecar` · **Depends on:** PR 0 · **Parallel with:** PR 1A, PR 1B-1.
- **Owned files:** `Varia.SsisHost.slnx`, `backend/Varia.SsisHost/**` (`ManagePackageVersionsCentrally=false`, `RestorePackagesWithLockFile=true`, zero `Microsoft.SqlServer.*` compile refs, runtime `Assembly.Load` + `Reflection.Emit.TypeBuilder` adapter, modular `SsisHostDispatcher.cs` + `Handlers/`), `backend/Varia.SsisHost.Tests/**` (`ManagePackageVersionsCentrally=false`), `src/main/ssis-host/**`, `src/shared/ssis-host/methods.ts`, `package.json` (`backend:build` Windows dev hook), `scripts/package-prepare.mjs`, `scripts/build-ssis-host.mjs`, `scripts/check.mjs` (Windows-conditional lane in `plan({ cpus, build, skip, platform })` — no `&&` chaining), `scripts/vitest-scope.mjs`, `scripts/package-licenses.mjs`, `tests/backend-licenses.test.ts` (multi-project lock-file aggregation), `tests/idle-waits.test.ts`, `tests/validation.test.ts` (assert sidecar methods absent from `requestSchemas`/`portRequestSchema`), `build/ssis-host-check.cjs`, `build/before-pack.cjs`, `scripts/packaged-smoke.mjs`, `electron-builder.yml`, `.github/workflows/ci.yml`, `.github/workflows/bench-desktop.yml`, `.github/workflows/ci-regressions.yml`, `.github/workflows/sql-matrix.yml` & `.github/workflows/agent-service.yml` (`cache-dependency-path: backend/**/packages.lock.json`), `.github/workflows/package.yml`, `.github/workflows/release.yml` (specific packaging-read paths only), `tests/release-workflow.test.ts`, `tests/agent-service-workflow.test.ts`, `tests/packaging.test.ts`, `src/main/index.ts` (unconditional `SsisHostSupervisor.stop()` in `will-quit` & `resetRendererState`), `docs/ipc.md`.
- **Behaviour:**
  - Windows-only `Varia.SsisHost.exe` (x64, `net48`, outside cross-platform `Varia.SqlManager.slnx`, opted out of CPM) with Protocol v2 16-byte framing, its own `SensitiveMethods` buffer zeroing, bounded chunked snapshot upload RPC (`ssisHost.stage.begin`/`.chunk` ≤ 2 MiB/`.commit`, 256 MiB cap), and non-STA I/O threads isolated from `[STAThread]` WinForms pump.
  - `SsisHostSupervisor` (Standby `0 MB`, version-targeted `ManagedDTS` `15.0`/`16.0`/`17.0` runtime loading, crash-isolated recovery, clean non-Windows `{ supported: false }` response).
  - `ssisHost.probe` + Windows DPAPI `UserKey` handlers.
- **Tests:** Cross-platform main-process vitest suite using **Node mock sidecars only** (preserving `.NET`-free `docs` CI lane & `tests/idle-waits.test.ts`; covers framing, chunked stage upload, crash recovery, generation fence, `will-quit` teardown even when `backend` is absent, `VARIA_CHECK_SCOPE=os`) + Windows `.NET` mock-assembly reflection/TypeBuilder host tests + release-workflow/packaging/license tests.

#### PR 2A — Solution Explorer, Load/Unload, Workspace Trust, `safeStorage` Vault, Scoped `LongRun` & Modular IPC Seam
- **Branch:** `codex/ssis-pr2a-solution-vault` · **Depends on:** PR 1A, PR 1B-1, PR 1C · **Blocks:** PR 2B, PR 2C, PR 3A, PR 4A-1.
- **Owned files:** `src/main/ssis-workspace-registry.ts`, `src/main/ssis-workspace-trust.ts`, `src/main/ssis-project-vault.ts`, `src/main/ssis-studio/**` (modular IPC registration seam + wires PR 1A's `ssis-recent.ts`), `src/main/index.ts`, `src/main/action-prompts.ts`, `src/main/validation.ts`, `src/preload/index.ts`, `src/shared/contracts.ts`, `src/shared/long-runs.ts`, `src/shared/ssis-studio/**` (contracts/schemas/expression-hook seam), `src/shared/ipc/methods.ts` (new `ssisStudio` lane + `Varia.Backend`-only `mainOnlyMethods` + shared write-only `ssisStudio.setSecret`), `backend/Varia.Backend/Protocol/RequestContext.cs` & `SqlService.cs` (new `ssisStudio` lane, literal `SensitiveMethods` entries including `ssisStudio.setSecret` per `tests/validation.test.ts`, single-line delegate to `SsisStudioDispatcher.cs`), `backend/Varia.Backend/Contracts.cs`, `backend/Varia.Backend/SsisStudio/*`, `tests/validation.test.ts`, `tests/action-prompts.test.ts`, `tests/long-run-service.test.ts`, `src/renderer/src/services/long-runs.ts` (`scope: 'server' | 'local'` + `serverTotal` count, registering `ssis.deploy` & `ssis.localRun`), `src/renderer/src/contributions/shell.ts` & `src/renderer/src/services/files.ts` (dirty SSIS close guard), `src/renderer/src/ssis-studio/SolutionExplorer.tsx`, `UnlockModal.tsx`, `VaultModal.tsx`, `NewProjectModal.tsx`, `TrustBanner.tsx`, `docs/ipc.md`.
- **Behaviour:**
  - Modular registration seam (`SsisStudioDispatcher.cs`, `src/main/ssis-studio/`, `src/shared/ssis-studio/`), shared write-only `ssisStudio.setSecret` sensitive slot (reused by PR 2B/2C without colliding on `SensitiveMethods`), and `LongRun` `scope: 'server' | 'local'` (`serverTotal`) so subsequent parallel PRs contend on at most append-only 1-line registrations.
  - All path- and password-taking `Varia.Backend` RPCs stay strictly in `mainOnlyMethods`; `listVault`/`forgetProjectPassword`/OS dialogs stay strictly in main.
  - `SsisProjectVault` with `SecretCipher`, SHA-256 inner `sealCheck` (`timingSafeEqual`), `projectKey` (`ProjectGuid` or `standalone:<canonicalPathHash>`), `reEncrypt` rotation, `smokeProfile` lock, and session-memory password scrubbing on close/unload. Calls `SsisPasswordCrypto.Default` (mocked in PR 2A unit tests; real SSDT crypto swapped in transparently by PR 1B-2).
  - Multi-project Solution Explorer (`Load`/`Unload`, Startup Project, non-blocking inline `Unlock`, batch multi-project password try, exact-root Workspace Trust gate honoring `smokeProfile`, dirty-document close prompt).
- **Tests:** Security tests (path traversal/UNC/symlink refusal in both main & backend, plaintext absence on disk, inner-seal tamper rejection, `smokeProfile` lock on vault + recent + trust, `VARIA_TEST_SAFE_STORAGE=test|none`), `tests/validation.test.ts`, `tests/action-prompts.test.ts` & `tests/long-run-service.test.ts` (verifying `scope: 'local'` does not block Restart SQL Backend), `test:smoke:wsl`.

#### PR 2B — Project Parameters, Scoped Package Variables & Re-Imagined Expression Editor
- **Branch:** `codex/ssis-pr2b-params-vars-expr` · **Depends on:** PR 2A · **Parallel with:** PR 2C, PR 3A, PR 4A-1.
- **Owned files:** `backend/Varia.Ssis.Core/Expressions/**`, `backend/Varia.Backend/SsisStudio/ExpressionHandlers.cs`, `backend/Varia.Backend/SqlService.cs` & `Contracts.cs` (append-only method registrations), `backend/Varia.Backend.Tests/SsisExpressionChecks.cs`, `backend/Varia.Backend.Tests/Program.cs`, `backend/Varia.Backend.Tests/OfflineSuites.cs`, `src/shared/contracts.ts` & `src/shared/ipc/methods.ts` (append-only method registrations), `src/shared/ssis-studio/expressions.ts`, `src/renderer/src/ssis-studio/ProjectParamsTab.tsx`, `VariablesDock.tsx`, `ExpressionEditorModal.tsx`, `docs/ipc.md`.
- **Behaviour:**
  - `Project.params` tab: `Varia.Backend` never sends decrypted `SSIS:Sensitive="1"` values to the renderer (`{ hasValue: true, sensitive: true }` only; unchanged secrets preserved in backend memory on save; edits route through PR 2A's shared write-only `ssisStudio.setSecret` slot); Required flag, protection level picker, live `SSISDB` env override preview.
  - Scoped Package Variables dock (Package/Container/Data Flow scope, `System::` toggle, inline `fx` buttons, live Evaluated Preview).
  - Complete SSIS Expression Lexer/Parser/Type-Checker/Evaluator in `Varia.Ssis.Core` + Calm Pro Expression Editor (token highlighting, live evaluation on keystroke, test override inputs, 3-column variable/function/cast picker) wired into PR 2A's expression-hook seam.
- **Tests:** Expression parser/evaluator `.NET` matrix (precedence, NULL propagation, cast truncation, invalid diagnostics), sensitive-parameter non-leakage IPC test, renderer unit tests, `offline-stress.mjs`.

#### PR 2C — Connection Managers Studio & SQL Workbench Bridges
- **Branch:** `codex/ssis-pr2c-connections` · **Depends on:** PR 2A · **Parallel with:** PR 2B, PR 3A, PR 4A-1.
- **Owned files:** `src/renderer/src/ssis-studio/ConnectionManagersTray.tsx`, `ConnectionManagersTab.tsx`, `ConnectionManagerEditor.tsx`, `backend/Varia.Backend/SsisStudio/SsisConnectionTestService.cs`, `backend/Varia.Backend/SqlService.cs` & `Contracts.cs` (append-only `testConnection` registration), `backend/Varia.SsisHost/Handlers/ConnectionTestHandler.cs`, `src/shared/contracts.ts` & `src/shared/ipc/methods.ts` (append-only registration), `src/shared/ssis-studio/connections.ts`, `docs/ipc.md`.
- **Behaviour:**
  - Connection Managers bottom tray + full studio tab (Project/Package scope, parameterized `fx` chips via PR 2A's expression hook, write-only password secret slots).
  - Workspace-Trust-gated **Test Connection** (`SqlClient` cross-platform for SQL; `Varia.SsisHost` `ConnectionTestHandler` on Windows for non-SQL OLE DB/custom providers; `connectionId` SQL-Server-only provider parity).
  - **"Open in SQL Workbench"** bridge (using `<Icon name="arrow-right" />`, zero Unicode glyphs) matching saved connection targets via main without sending raw passwords to renderer.
- **Tests:** Workspace Trust refusal check for Test Connection, connection-string credential-scrubbing tests, `Providers.cs` parity, cross-workspace switch tests.

#### PR 3A — PixiJS Control Flow & Event Handlers Canvas
- **Branch:** `codex/ssis-pr3a-control-flow` · **Depends on:** PR 2A · **Blocks:** PR 3B, PR 3C-1, PR 3C-2 · **Parallel with:** PR 2B, PR 2C, PR 4A-1.
- **Owned files:** `src/renderer/src/ssis-studio/canvas/**` (`SsisCanvasEngine.ts` importing `'pixi.js/unsafe-eval'`, `ControlFlowGraph.ts`, `Minimap.tsx` using `<canvas>`/PixiJS — never `<svg>`, `Toolbox.tsx`, `EventHandlersView.tsx`), `src/shared/ssis-studio/graph.ts`, `docs/ipc.md`.
- **Behaviour:**
  - PixiJS WebGL canvas following `PlanCanvas.ts`/`FlowCanvas.ts`: HiDPI cards, pan/zoom/fit, `<canvas>` minimap, collapsible nested containers (`Sequence`, `For`, `ForEach`), Precedence Constraints (`Success`/`Failure`/`Completion`, `fx`, `AND`/`OR`), Toolbox drag-drop, `Ctrl+Click` multi-select, Undo/Redo, and `Event Handlers` (`OnError`, etc.) sub-tab.
  - All context menus route through `MenuService`; all shortcuts route through `KeybindingService`. Geometry writes strictly to `.varia/*.varia.json`.
- **Tests:** Layout/hit-test/constraint-routing unit tests, Undo/Redo tests, `.varia.json` vs. `.dtsx` separation tests, CSP & `tests/icons.test.ts` checks.

#### PR 3B — PixiJS Data Flow Canvas & Interactive Column Lineage Engine
- **Branch:** `codex/ssis-pr3b-data-flow` · **Depends on:** PR 3A, PR 1C · **Blocks:** PR 3C-1, PR 5B · **Parallel with:** PR 3C-2, PR 4A-2.
- **Owned files:** `backend/Varia.Ssis.Core/DataFlow/**` (lineage engine), `backend/Varia.Backend/SsisStudio/SsisMetadataRefreshService.cs` (constant parameterized `sp_describe_first_result_set` + offline SQL lint), `backend/Varia.Backend/SqlService.cs` & `Contracts.cs` (append-only `refreshMetadata` registration), `backend/Varia.Backend.Tests/SsisLineageChecks.cs`, `backend/Varia.Backend.Tests/Program.cs`, `backend/Varia.Backend.Tests/OfflineSuites.cs`, `backend/Varia.SsisHost/Handlers/MetadataRefreshHandler.cs`, `src/main/ssis-host/metadata-client.ts`, `src/shared/contracts.ts` & `src/shared/ipc/methods.ts` (append-only `mainOnlyMethods` `refreshMetadata` registration, SQL-Server-only `connectionId`), `src/shared/ssis-studio/dataflow.ts`, `src/renderer/src/ssis-studio/canvas/DataFlowGraph.ts`, `ColumnLineagePanel.tsx`, `docs/ipc.md`.
- **Behaviour:**
  - Data Flow canvas (Sources, Transforms, Destinations, Data vs. Error Output paths, clickable column pills).
  - **Lineage Graph Engine** in `Varia.Ssis.Core` resolving `lineageId` chains across transforms & destinations, highlighting full upstream/downstream paths on PixiJS.
  - **Explicitly user-triggered & Workspace-Trust-gated** Metadata Refresh (never auto-run on open): in-memory `LoadFromXml` + `ReinitializeMetaData` via `Varia.SsisHost` on Windows, with constant parameterized `sp_describe_first_result_set` (`SsisMetadataRefreshService.cs`, checked by offline SQL lint) / Flat File inference fallback cross-platform.
- **Tests:** Lineage resolution unit tests (cycles, broken `lineageId` diagnostics, error branches, column renames), constant-SQL lint & `Providers.cs` parity for `refreshMetadata`, Workspace Trust enforcement on Metadata Refresh, `offline-stress.mjs`.

#### PR 3C-1 — Core Native Calm Pro Control Flow & Data Flow React Editors
- **Branch:** `codex/ssis-pr3c1-native-editors` · **Depends on:** PR 3A, PR 3B, PR 2B, PR 2C · **Parallel with:** PR 3C-2, PR 4B.
- **Owned files:** `src/renderer/src/ssis-studio/editors/**` (`ExecuteSqlEditor.tsx`, `DerivedColumnEditor.tsx`, `LookupEditor.tsx`, `ConditionalSplitEditor.tsx`, `OleDbEditor.tsx`, `FlatFileEditor.tsx`, `LoopEditors.tsx`, `ConstraintEditor.tsx`, `GenericPropertyGrid.tsx`), `docs/ipc.md`.
- **Behaviour:**
  - Native Calm Pro editors for the core 80/20 built-ins (Execute SQL embedding Varia's Monaco T-SQL editor + parameter mapping + PR 2C SQL Workbench jump, expression-aware Derived Column/Conditional Split, Lookup, OLE DB, Flat File, Loops, Precedence Constraint) + universal cross-platform Property Grid fallback.
- **Tests:** Round-trip canonical XML serialization tests per editor (Control Flow & Data Flow) + inspector routing tests + recursive `tests/grid-lint.test.ts` + `tests/icons.test.ts`.

#### PR 3C-2 — Windows WinForms `IDtsTaskUI` / `IDtsComponentUI` Host
- **Branch:** `codex/ssis-pr3c2-winforms-host` · **Depends on:** PR 3A, PR 1C · **Parallel with:** PR 3B, PR 3C-1, PR 4A-2, PR 4B.
- **Owned files:** `backend/Varia.SsisHost/Handlers/WinFormsHostHandler.cs`, `backend/Varia.SsisHost/WinForms/**`, `src/main/ssis-host/winforms-modal.ts`, `src/shared/ssis-studio/winforms.ts`, `src/renderer/src/ssis-studio/WinFormsOverlay.tsx`, `docs/ipc.md`.
- **Behaviour:**
  - Requires Trusted Workspace. Loads package in memory (`LoadFromXml` via chunked stage RPC if > 2 MiB). Dynamically emits `IServiceProvider` (`IDtsConnectionService`, `IDtsVariableService`, `IErrorCollectionService`, `IDtsClipboardService`, plus safe stubs for common SSDT probes) on `Varia.SsisHost`'s `[STAThread]` pump while Protocol v2 I/O & `PING`/`PONG` stay responsive on background threads.
  - Shows an **interactive in-page modal overlay** inside `mainWindow` (never `win.setEnabled(false)`) with **Bring Dialog to Front** (`SetForegroundWindow`) and **Force-Close WinForms Host**; returns modified XML diff in memory to `Varia.Ssis.Core` for canonical save.
- **Tests:** Windows contract tests (`IServiceProvider` mocks, Cancel leaves XML untouched, Force-Close terminates host cleanly & clears overlay).

#### PR 4A-1 — Externalized Scripts, Task/Component VSTA Codecs & Main-Process Tier A Build
- **Branch:** `codex/ssis-pr4a1-script-codecs-build` · **Depends on:** PR 1B-1, PR 2A · **Parallel with:** PR 2B, PR 2C, PR 3A.
- **Owned files:** `backend/Varia.Ssis.Core/Scripts/**` (`ScriptTaskProjectCodec.cs`, `ScriptComponentCodec.cs`, `WrapperGenerator.cs`, `TierAProjectStager.cs`), `backend/Varia.Backend/SsisStudio/ScriptProjectHandlers.cs`, `backend/Varia.Backend/SqlService.cs` & `Contracts.cs` (append-only staging RPC registrations), `backend/Varia.Backend.Tests/SsisScriptCodecChecks.cs`, `backend/Varia.Backend.Tests/Program.cs`, `backend/Varia.Backend.Tests/OfflineSuites.cs`, `src/shared/contracts.ts` & `src/shared/ipc/methods.ts` (append-only staging RPC registrations), `src/main/ssis-studio/script-build-runner.ts` (spawns `dotnet restore`/`dotnet build` directly from Main — NEVER from `Varia.Backend`!), `src/main/index.ts` (`will-quit` kills active build child trees), `src/shared/ssis-studio/scripts.ts`, `docs/ipc.md`.
- **Behaviour:**
  - Externalized Git-friendly script layout stored via a solution-relative `sourcePath` pointer in `.varia/<Package>.dtsx.varia.json` (defaulting to `scripts/<Package>/<Task>/` — forward-compatible with Phase 6 `shared-scripts/<Name>/` without schema migration) with auto-generated `DtsVariables.g.cs` and `BufferWrapper.g.cs` (`BufferManager.FindColumnByLineageID`).
  - Dual VSTA codecs: `ScriptTaskProjectCodec` (`<ScriptProject>` / `<BinaryItem>`) and `ScriptComponentCodec` (`SourceCode` / `BinaryCode` alternating arrays + `VSTAProjectName`).
  - SSIS reference-assembly discovery/extraction (`15.0`/`16.0`/`17.0` from local SQL/GAC on Windows, or configured ref-stub directory cross-platform).
  - Workspace-Trust-gated Tier A build executed by `ScriptBuildRunner` in Main: clean staging folder + explicit `NuGet.config` policy + Varia-generated `.csproj` + `/p:ImportDirectoryBuildProps=false /p:ImportDirectoryBuildTargets=false /p:RunAnalyzers=false`, supporting **solution-local shared C# class library references** (`netstandard2.0` / `net472`, validated inside the trusted solution root via `SsisPathGuard` and built under the same MSBuild hardening) and bundling both pure-managed NuGet dependencies and shared library output DLLs via zero-dependency **embedded-resource `AssemblyResolve`** (air-gap safe, zero SQL Server GAC installs; optional ILRepack if pre-cached), with native-DLL UI warning.
- **Tests:** Real SSDT fixture round-trip tests for BOTH Script Task and Script Component codecs, wrapper generator checks, `sourcePath` indirection & solution-local shared C# library staging/bundling + `SsisPathGuard` out-of-root refusal tests, `ScriptBuildRunner` scrubbed-env/cancel/tree-kill & Workspace Trust tests, `offline-stress.mjs`, `test:smoke:wsl`.

#### PR 4A-2 — Isolated `Varia.Ssis.ScriptLangHost` (Staged Dual-Apphost Roslyn) & Monaco C# Editor
- **Branch:** `codex/ssis-pr4a2-script-langhost` · **Depends on:** PR 4A-1 · **Blocks:** PR 4B · **Parallel with:** PR 3B, PR 3C-2.
- **Owned files:** `Varia.SqlManager.slnx`, `backend/Directory.Packages.props`, `backend/Varia.Ssis.ScriptLangHost/**` (ZERO `<ProjectReference>`s shared with `Varia.Backend`; NO `InternalsVisibleTo("Varia.Backend.Tests")` — exposes Roslyn `AdhocWorkspace` engine as `public` while keeping source-linked `Varia.Backend.Protocol` types `internal` to avoid `CS0433`; `PublishReadyToRun=false`, `<SatelliteResourceLanguages>en</SatelliteResourceLanguages>`, `RestorePackagesWithLockFile=true`, RID-conditional `EnableRuntimePackDownload`/`EnableAppHostPackDownload` with `Condition="'$(RuntimeIdentifier)' == ''"`), `backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj`, `backend/Varia.Backend.Tests/SsisScriptLangChecks.cs`, `backend/Varia.Backend.Tests/Program.cs`, `backend/Varia.Backend.Tests/OfflineSuites.cs`, `src/main/ssis-lang-host/**`, `src/main/index.ts` (unconditional `ScriptLangSupervisor.stop()` in `will-quit` & `resetRendererState`), `package.json` (`backend:build`), `scripts/check.mjs` (incl. `build:smoke`), `scripts/package-prepare.mjs` (separate staging dirs + deterministic conflict-checking merge into `artifacts/release-backend`), `scripts/package-licenses.mjs`, `build/backend-check.cjs` (dual-apphost `.deps.json` version parity + `machOSigned`), `build/before-pack.cjs`, `scripts/appimage-check.mjs`, `scripts/packaged-smoke.mjs`, `backend/package-licenses.json`, `.github/workflows/package.yml`, `.github/workflows/release.yml` (specific packaging-read paths only), `tests/backend-restore.test.ts` (covering both `Varia.Backend` and `Varia.Ssis.ScriptLangHost`), `tests/backend-licenses.test.ts`, `tests/idle-waits.test.ts`, `tests/release-workflow.test.ts`, `tests/packaging.test.ts`, `src/renderer/src/start.tsx`, `tests/fixtures/monaco-runtime.ts`, `src/shared/commands/monaco-keys.generated.ts`, `src/shared/ssis-studio/script-lang.ts`, `src/renderer/src/ssis-studio/ScriptEditorTab.tsx`, `docs/ipc.md`.
- **Behaviour:**
  - Isolated, lazy-spawned `.NET 11` Roslyn language host packaged safely alongside `Varia.Backend` in `resources/backend/` via separate staging + deterministic merge (zero duplicate runtime MB, zero `obj/`/`bin/` or output-folder publish race, zero silent DLL version clobbering, zero impact on `Varia.Backend`'s R2R startup/memory).
  - Bounded `AdhocWorkspace` (max file count, ≤ 1M chars/file, per-request cancellation deadlines, allowlisted metadata references only, no `#r`/`#load`, `AnalyzerReferences` disabled, zero SQL/Entra/BigQuery secrets) supporting secondary in-workspace Roslyn `ProjectReference`s for solution-local shared C# class libraries (within the same total file/char bounds and `SsisPathGuard` root check, giving live cross-project IntelliSense, Go-to-Definition, and diagnostics) plus a pluggable reference-provider seam consumed by PR 4B for `Varia.Ssis.ScriptSdk`.
  - Registers Monaco C# language in `src/renderer/src/start.tsx` (updating `tests/fixtures/monaco-runtime.ts` & `monaco-keys.generated.ts`); inline Monaco C# editor tab (file tree including referenced shared libraries, diagnostics, hover, completion).
- **Tests:** Roslyn `AdhocWorkspace` completion/diagnostics/bounds tests (Node mock sidecar in Vitest; real `.NET` checks in `Varia.Backend.Tests`), dual-apphost merge version-conflict failure test, `tests/backend-restore.test.ts`, `tests/backend-licenses.test.ts`, `tests/monaco-keybindings.test.ts`, `tests/packaging.test.ts`, `tests/release-workflow.test.ts`, `tests/idle-waits.test.ts`, `startup.idle.backendMb` target check, `test:smoke:wsl`.

#### PR 4B — `.NET` Script Proxy SDK (`net11.0`), Secured Named Pipe & Bundled SDK Packaging
- **Branch:** `codex/ssis-pr4b-script-proxy` · **Depends on:** PR 4A-1, PR 4A-2, PR 1C · **Parallel with:** PR 3C-1, PR 3C-2.
- **Owned files:** `Varia.SqlManager.slnx` (includes `ScriptSdk` & `ScriptProxyShim`), `Varia.SsisHost.slnx`, `backend/Directory.Build.props` (single-source `<VariaNetTargetFramework>` / `<VariaScriptSdkTargetFramework>` = `net11.0`), `backend/Varia.Ssis.ScriptSdk/**` (`$(VariaScriptSdkTargetFramework)`, `ManagePackageVersionsCentrally=false`, `RestorePackagesWithLockFile=true`, zero third-party deps), `backend/Varia.Ssis.ScriptProxyShim/**` (`net472`, `ManagePackageVersionsCentrally=false`, `RestorePackagesWithLockFile=true`, ZERO compile-time `Microsoft.SqlServer.*` refs), `backend/Varia.Ssis.Core/Scripts/TierBProjectStager.cs`, `backend/Varia.Ssis.ScriptLangHost/SdkRefsProvider.cs`, `src/main/ssis-studio/script-build-runner.ts` (Tier B build dispatch), `src/renderer/src/ssis-studio/ScriptEditorTab.tsx` (Tier A / Tier B selector), `backend/Varia.Backend.Tests/SsisScriptProxyProtocolChecks.cs`, `backend/Varia.Backend.Tests/Program.cs`, `backend/Varia.Backend.Tests/OfflineSuites.cs`, `backend/Varia.SsisHost.Tests/SsisScriptProxyWindowsChecks.cs` (Windows-only `net472` `PipeSecurity`/Job-Object checks), `tests/bench/ssis-proxy.bench.ts` (cross-platform batch codec bench everywhere; `net472` Windows pipe harness gated by `process.platform === 'win32'`; no Linux-enforced floor in `floors.json`), `scripts/check.mjs` (incl. `build:smoke`), `scripts/package-prepare.mjs`, `scripts/package-licenses.mjs`, `tests/backend-licenses.test.ts`, `build/backend-tfm.cjs`, `build/ssis-sdk-check.cjs`, `build/before-pack.cjs`, `electron-builder.yml` (`resources/ssis-sdk/`), `scripts/appimage-check.mjs`, `scripts/packaged-smoke.mjs`, `.github/workflows/package.yml`, `.github/workflows/release.yml` (specific packaging-read paths only), `tests/release-workflow.test.ts`, `tests/packaging.test.ts`, `tests/idle-waits.test.ts`, `backend/package-licenses.json`, `docs/ipc.md`.
- **Behaviour:**
  - `Varia.Ssis.ScriptSdk` (`net11.0` via `backend/Directory.Build.props`: `VariaScriptTask`, `VariaTransformComponent<TRow>`, `VariaSourceComponent<TRow>`, `VariaDestinationComponent<TRow>`, sync in-place + async `OutputBuffer.AddRow()`, `DirectRow()` error outputs, all 30+ `DT_*` types including BLOBs, `DT_STR` code pages, `DT_DBTIMESTAMP2` scale).
  - Thin `net472` `ScriptProxyShim` communicating via **secured Named Pipe** (CSPRNG pipe name via env/stdin, `maxNumberOfServerInstances: 1`, `TokenImpersonationLevel.None`, protected `CurrentUser`-only `Allow` DACL — NO `Deny Everyone`), **Windows Job Object (`KILL_ON_JOB_CLOSE`)**, bounded connect timeout raced against `child.WaitForExit()`, **10,000-row `PipelineBuffer` batching**, and `--wait-for-debugger` PID reporting.
  - Delivery modes: `$Project::ProxyPath` (primary enterprise mode) + SHA-256 verified cache extraction (`VARIA_SSIS_PROXY_CACHE`, protected `CurrentUser`-only `DirectorySecurity` DACL + atomic rename).
  - Packages offline `Varia.Ssis.ScriptSdk.nupkg` & `Varia.Ssis.ScriptProxyShim.dll` into `resources/ssis-sdk/`; wires `TierBProjectStager` into `ScriptBuildRunner`, `SdkRefsProvider` into `ScriptLangHost`, and Tier A / Tier B selector into `ScriptEditorTab.tsx`.
- **Tests:** Cross-platform deterministic protocol/type/batch checks in `Varia.Backend.Tests` (`offline-stress.mjs`), Windows-only `net472` `PipeSecurity` ACL + Job-Object orphan-prevention + connect-timeout checks in `Varia.SsisHost.Tests`, packaging/release-workflow/idle-waits/license checks, and `tests/bench/ssis-proxy.bench.ts`.

#### PR 5A — Cross-Platform `.ispac` Builder, `SSISDB` Deploy/Diff & `SSISDB` Import
- **Branch:** `codex/ssis-pr5a-build-deploy-import` · **Depends on:** PR 1B-2, PR 2A, PR 4A-1, PR 4B · **Parallel with:** PR 3C-1, PR 3C-2, PR 5B.
- **Owned files:** `backend/Varia.Ssis.Core/Packaging/**`, `backend/Varia.Backend/SsisStudio/SsisDeployService.cs`, `SsisDeploySql.cs`, `backend/Varia.Backend/SqlService.cs` & `Contracts.cs` (append-only `deployProject`/`importProject` registrations), `backend/Varia.Backend.Tests/SsisDeployChecks.cs`, `backend/Varia.Backend.Tests/SsisDeployLiveChecks.cs`, `backend/Varia.Backend.Tests/SsisFixtureChecks.cs`, `backend/Varia.Backend.Tests/LiveGroups.cs`, `backend/Varia.Backend.Tests/Program.cs`, `backend/Varia.Backend.Tests/OfflineSuites.cs`, `src/shared/contracts.ts` & `src/shared/ipc/methods.ts` (append-only `mainOnlyMethods` registrations), `src/main/ssis-studio/deploy-handlers.ts`, `src/shared/ssis-studio/deploy.ts`, `tests/fixtures/ssisdb/procedures.sql`, `tests/ssisdb-fixtures.test.ts`, `src/renderer/src/ssis-studio/DeployModal.tsx`, `ImportSsisdbModal.tsx`, `docs/ipc.md`.
- **Behaviour:**
  - Pure-.NET OPC `.ispac` packager injecting Tier A & Tier B compiled script binaries into `bin/` without dirtying source `.dtsx`, supporting all 6 protection levels + Package Deployment export (`.dtsx` + `.dtsConfig` + MSDB).
  - Dedicated **`mainOnlyMethods`** `ssisStudio.deployProject` (Workspace-Trust-gated, `deadlineMs: 0`, `FileStream` `@project_stream`, `varia:ssis-studio-cancel`, uses PR 2A's `ssis.deploy` `scope: 'server'` `LongRun`) and `ssisStudio.importProject` (`SqlDataReader` `SequentialAccess` direct to disk with Zip-Slip, allowlisted extensions, `.git` refusal, and 256 MiB streaming cap) — never overloading renderer-callable `ssis.execute`.
  - Preflight explicitly enforces Error `27123` (`WINDOWS_AUTH_REQUIRED`) on SQL-Auth box servers and warns on Tier B `.NET` runtime prerequisites.
  - **Pre-Deploy Diff** against live `SSISDB` revision + one-click *"Deploy & Watch in SSISDB Operations"* jump to SQL Workbench.
- **Tests:** Offline `.ispac` OPC & Zip-Slip/decompression-bomb tests, `SsisFixtureChecks` + `tests/ssisdb-fixtures.test.ts` + fake-`SSISDB` deploy/import live checks (`VARIA_TEST_SQL_SCRATCH=1`) verifying Error 27123 refusal on SQL Auth, `offline-stress.mjs`.

#### PR 5B — Local Execution, Partial Subset Run & Pause at Start
- **Branch:** `codex/ssis-pr5b-local-run` · **Depends on:** PR 1B-2, PR 1C, PR 2B, PR 2C, PR 3A, PR 3B, PR 4B · **Parallel with:** PR 5A.
- **Owned files:** `backend/Varia.SsisHost/Handlers/ExecutionHandler.cs`, `backend/Varia.SsisHost/Execution/**`, `src/main/ssis-host/execution-client.ts`, `src/shared/ssis-studio/execution.ts`, `src/renderer/src/ssis-studio/RunBar.tsx`, `AttachDebuggerBanner.tsx`, `docs/ipc.md`.
- **Behaviour:**
  - Requires Trusted Workspace. Transfers built package in memory (`LoadFromXml` / `OpenProject(MemoryStream)` via chunked stage RPC if > 2 MiB; zero plaintext temp files) and registers active local runs using PR 2A's `ssis.localRun` (`scope: 'local'` `LongRun` — guards window close/reload without blocking Restart SQL Backend).
  - Runs full package, single container (`Executable.Execute`), or `Ctrl+Click` subset (in-memory sub-DAG disable preserving package variables & connection managers).
  - Streams `IDTSEvents` and batched Data Flow row counts to PixiJS Control Flow & Data Flow canvases and Build & Execution Output dock.
  - **Pause at Start** banner surfacing both `Varia.SsisHost` PID and `.NET` Script Proxy PID with **Copy PID**, **Resume**, and **Stop** (`CANCEL` frame).
- **Tests:** Host execution contract tests (sub-DAG selection, `CANCEL`, Pause-at-Start gate, local-run prompt isolation, event bounds) + opt-in Windows live SSIS execution check.

#### PR 5C — CI Smoke Budget Consolidation, Smoke Suite, Docs & Release Gate
- **Branch:** `codex/ssis-pr5c-polish-docs` · **Depends on:** All above.
- **Owned files:** `package.json` (`scripts['test:smoke']`, matching `tests/smoke-shards.test.ts`), `scripts/smoke-shards.mjs` (re-measured via `scripts/ci-timings.mjs`), `scripts/ssis-studio-smoke.mjs`, `docs/ssis-studio.md`, `docs/architecture.md`, `src/shared/help/catalog.ts`, `CHANGELOG.md`, delete `docs/ssis-studio-plan.md` on final merge to `main`.
- **Behaviour:**
  - **CI Smoke Shard Budget Prerequisite:** Windows smoke shards sit near the `420 s` budget across the 12-job validation cap (`tests/ci-workflow.test.ts`). Before adding `ssis-studio-smoke.mjs`, re-measure `suiteSeconds` and consolidate tiny existing smoke suites per `docs/ci.md` to free ≥45–60 s on Windows shards (keeping total validation jobs ≤ 12 and every shard ≤ 420 s).
  - Full Electron smoke suite covering: Empty Start, New/Open Solution, Workspace Trust, `safeStorage` Unlock/Vault (`VARIA_TEST_SAFE_STORAGE=test`), Lossless Workspace Switch, Control Flow & Data Flow Column Lineage, Expression Editor live eval, Script Editor, and `.ispac` build.
  - Cross-platform verification (`npm run check`, `npm run test:electron`, `npm run test:smoke:wsl -- ssis-studio`), full user docs (`docs/ssis-studio.md`), Getting Started guide & fictional sample (`docs/help-authoring.md`), `CHANGELOG.md`, and final PR `prerelease/ssis-studio` → `main`.

---

## 4. Risk Register & Verification Matrix

| Risk | Severity | Concrete Mitigation |
|---|---|---|
| **Malicious `.csproj`/MSBuild/NuGet-target RCE in untrusted repo** | Critical | Exact-root Workspace Trust gate (honoring `smokeProfile`) + Main-process `ScriptBuildRunner` (never `Varia.Backend`) + isolated `Varia.Ssis.ScriptLangHost` (`AdhocWorkspace`, bounded files/deadlines, no `#r`/`#load`, analyzers disabled) + clean-folder ephemeral build with explicit `NuGet.config`. |
| **Plaintext passwords reaching disk or renderer** | Critical | Renderer receives `{ hasValue, sensitive }` only (write-only `SensitiveMethods` slots); `Varia.SsisHost` uses in-memory `LoadFromXml`/`MemoryStream` via zeroed chunked stage RPC (if legacy COM demands disk, AES-256 CSPRNG-encrypted file in `CurrentUser`-DACL folder + safe sweep). |
| **Named Pipe ACL lockout, hijacking, or orphan `.NET` proxy processes** | Critical | Protected `CurrentUser`-only `Allow` DACL (no `Deny Everyone`), CSPRNG pipe name via env/stdin, `TokenImpersonationLevel.None`, Windows Job Object (`KILL_ON_JOB_CLOSE`), bounded `WaitForConnection()` raced against `child.WaitForExit()`, atomic DACL-protected cache. |
| **Dual-apphost DLL version clobbering, `obj/` race, R2R overwrite, or `NETSDK1082`** | Critical | CPM (`backend/Directory.Packages.props` + `CentralPackageTransitivePinningEnabled=true`, `.NET Framework` projects opted out), ZERO shared `<ProjectReference>`s between `Varia.Backend` & `ScriptLangHost`, RID-conditional `EnableRuntimePackDownload`/`EnableAppHostPackDownload`, separate staging publishes + deterministic conflict-checking merge, `backend-check.cjs` + `appimage-check.mjs` + `packaged-smoke.mjs`, multi-project `package-licenses.mjs`. |
| **CI buildability of `Varia.SsisHost` & `ScriptProxyShim` without SQL Server** | Critical | Zero compile-time `Microsoft.SqlServer.*` references in both projects; `Varia.SsisHost` loads real GAC/DTS assemblies dynamically at runtime (`Assembly.Load` + `Reflection.Emit.TypeBuilder`); `ScriptProxyShim` compiles cleanly cross-platform via `Microsoft.NETFramework.ReferenceAssemblies.net472`. |
| **`SSISDB` Error 27123 & large `.ispac` streaming** | High | Dedicated `mainOnlyMethods` (`SsisDeployService`), preflight `WINDOWS_AUTH_REQUIRED` check, direct `FileStream`/`SequentialAccess` streaming (`deadlineMs: 0`, `scope: 'server'` `LongRun`, Zip-Slip + 256 MiB cap). |
| **Windows CI smoke shard budget (`420 s`) & 12-job ceiling** | High | Re-measure & consolidate tiny smoke suites in PR 5C before registering `ssis-studio-smoke.mjs` so `tests/ci-workflow.test.ts` stays strictly green. |
| **First-party WinForms `IDtsTaskUI` hanging or blocking recovery** | Medium | Core 80/20 native Calm Pro editors (PR 3C-1) + non-STA Protocol I/O isolation + interactive in-page modal overlay (no `win.setEnabled(false)`) with **Bring to Front** & **Force-Close WinForms Host** (PR 3C-2). |

---

## 5. Phase 6 Roadmap (Post-v1 — Cross-Package & Cross-Project Reuse)

Planned as a clean follow-on phase after PR 5C lands v1, building directly on PR 4A-1's solution-relative `sourcePath` pointer and PR 4A-1/4A-2's solution-local shared C# library support without schema migrations or SQL Server GAC installs:

1. **Linked Shared Script Tasks & Components (`shared-scripts/<Name>/`):**
   - Author a Script Task or Script Component once at the project (`scripts/_shared/<Name>/`) or solution (`shared-scripts/<Name>/`) level and reference it across packages and across `.dtproj` projects via the `.varia.json` `sourcePath` pointer.
   - **Declared Binding Contracts:** Lightweight attributes/manifest contracts (`[SsisInput("...")]` / `[SsisOutput("...")]` for Script Tasks; `[InputColumn("...")]` / `[OutputColumn("...")]` logical column roles for Data Flow Script Components) so Varia renders a native Calm Pro binding inspector per package instance and auto-generates the `DtsVariables` / `BufferWrapper` glue adapter at build time.
   - **Reference Tracking & Escape Hatch:** Surface *"Used by N packages across M projects"* in the inspector and editor header, rebuild all referencing packages deterministically on `.ispac` build, and provide a one-click **Detach to Local Copy** action when an individual package needs to diverge.
2. **Solution Library Toolbox (Link vs. Instantiate from Template):**
   - Dedicated **Solution Library** section in the Control Flow & Data Flow Toolbox allowing drag-and-drop as either **Insert Linked** (live single source of truth) or **Insert as Copy (Template)** (scaffolds a local `scripts/<Package>/<Task>/` starting point).
3. **Cross-Project Control Flow & Data Flow Blueprints (Better SSIS Package Parts):**
   - Solution-level reusable sub-graphs (`blueprints/<Name>/`) — e.g., standard *Audit Start → Truncate → Load → Audit End* Sequence Containers or reusable Data Flow transform patterns — with explicit parameter/connection slots that expand deterministically into standard `.dtsx` XML across projects and inside Data Flows, overcoming SSDT Package Parts' single-project and Control-Flow-only limitations.
4. **Live End-to-End Cross-Project Script Reuse Verification Matrix:**
   - Automated live SQL Server (`DTExec` / `SSISDB`) verification harness compiling a multi-project, multi-package solution sharing a C# class library across **Tier A (`net472`)**, **Tier B (`net11.0` framework-dependent)**, and **Tier B (`net11.0` self-contained `win-x64`)**, packaging `.ispac`, deploying to `SSISDB`, and asserting live execution output end-to-end.

---

## 6. Phase 7+ Roadmap (Post-Phase 6 — Beyond SSDT & VSTA)

High-leverage workflow, diagnostics, and UI/UX follow-ups planned after Phase 6:

1. **One-Click "Propagate Schema Changes Downstream" (Metadata Drift Auto-Fix):**
   - After an explicit *Refresh Metadata* on a Data Flow Source, leverage `DataFlowLineageEngine` to preview and propagate `lineageId` data-type/length/precision updates across all downstream transforms and destinations in a single undoable action (eliminating SSDT's manual open-and-click-OK cascade).
2. **Interactive Data Viewers Powered by Varia's Results `GridView`:**
   - Attach live Data Viewers to Data Flow paths during Local Run, streaming buffer samples directly into Varia's virtualized `GridView` (sort, filter, search, transpose, CSV/JSON export, Pause/Resume/Detach) instead of SSDT's blocking WinForms popup.
3. **Solution-Wide Impact Analysis & "Find All References" (`Ctrl+Q`):**
   - Instant cross-project search across Execute SQL T-SQL statements, Data Flow `OpenRowset`/`SqlCommand`, SSIS Expressions, `Project.params`, Connection Managers, and externalized C# scripts with click-to-jump navigation.
4. **Live `SSISDB` Environment Matrix (`Dev | QA | Prod` vs. `Project.params`):**
   - Side-by-side matrix comparing local `Project.params` against live `SSISDB` Environments — highlighting missing required mappings, type mismatches, and stale/orphan environment variables before deployment, with scripted sync.
5. **Semantic SSIS Git Diff (Visual Canvas Overlay + Monaco Diff + 4-Layer 3rd-Party Support):**
   - High-level semantic diff view showing added/removed tasks and transforms, parameter/connection changes, and green/amber/red diff overlays directly on the PixiJS Control Flow and Data Flow canvases, built on a 4-layer progressive model that works cleanly with 3rd-party components (e.g., custom BigQuery SQL tasks):
     1. *Universal graph/property layer* for standard SSIS attributes, `<DTS:PropertyExpression>`, constraints, variables, connections, and `lineageId`s.
     2. *Structural `<DTS:ObjectData>` & `<property>` tree diff* turning unknown vendor XML into a readable `Property -> Before / After` view (always redacting `Sensitive="1"` / `state="encrypted"` / `<EncryptedData>` as `[Encrypted value changed]`).
     3. *Read-only smart language detection* for multiline/long property diffs in Monaco Diff Editor (property-name hints like `Query`/`Sql`/`CommandText` + dialect hints such as Varia's BigQuery SQL dialect, plus safe JSON/XML/SQL sniffing and a 1-click manual language override pill).
     4. *Optional declarative component hints* (mapping a custom `CreationName` to query properties, SQL dialect, and extra secret properties without recompiling Varia).
6. **Execution Performance Heat Map & Parallel Container Gantt Timeline:**
   - Overlay task and Data Flow transform timings (from Local Run or live `SSISDB` execution history) onto the Control Flow & Data Flow canvases as a heat map, paired with a container concurrency Gantt timeline to pinpoint bottlenecks instantly.
7. **Built-In Offline SSIS Best-Practices Linter & Optional On-Demand "Validate Package":**
   - Zero-network static diagnostics for common SSIS hazards (`SELECT *` in OLE DB Sources, missing `DelayValidation` on expression-driven connections, `RetainSameConnection` traps, unused variables/connections, hardcoded server names, missing `OnError` handlers, and `DontSaveSensitive` drift), plus an explicit non-blocking on-demand **Validate Package** button in `RunBar` (never auto-run at startup).

---

## 7. Phase 8+ Exploratory Roadmap (Cross-Platform Execution & Heterogeneous Scale-Out — Needs Deliberation)

Blue-sky exploratory architecture to evaluate after Phase 7 — requires deliberate design around non-Windows component distribution, security, and interop before committing:

1. **Cross-Platform `.NET 11` SSIS-Compatible Execution Engine (`Varia.Ssis.Engine`):**
   - Build on `Varia.Ssis.Core`, the SSIS Expression Engine, `DataFlowLineageEngine`, the `VSPB` batch buffer codec, `SqlClient`/`SqlBulkCopy`, and `Varia.Ssis.ScriptSdk` to run pure cross-platform packages (built-in Control Flow & Data Flow + Tier B `.NET 11` scripts in-process) natively on Linux, macOS, and Windows without local SQL Server SSIS installed.
2. **Clean-Room Managed `ManagedDTS` `AssemblyLoadContext` Facade + Static IL Scanner:**
   - Enable pure-IL `.NET Framework` custom Control Flow `Task`s (e.g., tasks spawning child processes and piping output via `IDTSComponentEvents.FireInformation`/`FireError`) to run directly on `.NET 11` workers without recompilation, gated by a zero-execution `MetadataReader` IL scanner flagging Win32 P/Invoke, Registry, COM, WinForms, or `System.Data.OleDb` calls.
3. **Non-Windows Component Packaging, Distribution & Interop (Key Design Area):**
   - Because Windows WiX `.msi` installers and the Windows GAC cannot run on Linux/macOS workers, design a cross-platform plugin distribution model: signed NuGet / OCI / zip component bundles installed into each worker's isolated SHA-256-verified plugin store, plus declarative child-binary / OS runtime dependency manifests so the scheduler only routes tasks to capable nodes.
4. **Heterogeneous Scale-Out Worker Pools (`SSISDB` / SQL Agent Bridge):**
   - Static **Portability Analyzer** badge (`Cross-Platform (.NET 11)` vs. `Windows-Only`) + 1-click Roslyn `Tier A -> Tier B` migration helper.
   - Orchestrate from SQL Server Agent / `SSISDB` over mTLS/gRPC: route pure cross-platform packages to elastic Linux/macOS/container `.NET 11` workers and automatically route COM / OLE DB / MSI-only Windows components to Windows `Varia.SsisHost` worker pools, streaming execution telemetry back to `SSISDB` and Varia.
