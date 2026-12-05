import GuidePage from '../GuidePage'
import type { GuideProps } from '../HelpDocument'
import { CommandRef, SettingRef } from '../References'
import { SsisStudioWorkflowSample } from '../Samples'

export default function SsisStudioGuide({ documentId }: GuideProps) {
  return <GuidePage id="ssis-studio" documentId={documentId} content={{
    switch: <>
      <p>SSIS Studio is a dedicated workspace inside Varia for designing, scripting, packaging and deploying SQL Server Integration Services solutions without Visual Studio or VSTA. Use the title bar’s Workspace Switcher or <CommandRef id="workspace.toggle" context="workbench" /> to move between SQL Workbench and SSIS Studio at any time.</p>
      <p>Switching is lossless: live SQL Server and BigQuery connections, open query tabs, in-memory result grids, popped-out windows and SSISDB Operations monitors stay active while you work in SSIS Studio, while hidden PixiJS canvases pause and docked SQL live views throttle automatically.</p>
      <p>You can show or hide the Workspace Switcher with <SettingRef id="ssisStudio.enabled" />.</p>
    </>,
    trust: <>
      <p>Use <CommandRef id="ssisStudio.openSolution" context="workbench" /> to open a Visual Studio <code>.sln</code>, <code>.slnx</code> or <code>.dtproj</code>, <CommandRef id="ssisStudio.newProject" context="workbench" /> to scaffold a Clean-Git project, or <CommandRef id="ssisStudio.openStandalone" context="workbench" /> to inspect a single <code>.dtsx</code> package. <CommandRef id="ssisStudio.closeSolution" context="workbench" /> returns to the Start Page.</p>
      <p>Every newly opened folder starts in <strong>Restricted Mode</strong> so untrusted repositories stay safe: you can browse projects, view Control Flow, Data Flow and Column Lineage, evaluate expressions and see bounded Roslyn C# diagnostics while builds, Test Connection, Metadata Refresh, deploys, WinForms editors and local runs remain blocked until you explicitly trust that exact folder.</p>
      <p>Password-protected projects (3DES-CBC and AES-256-CBC) auto-unlock silently from your operating system’s credential store when saved, or stay inline in a non-blocking Locked state without freezing the rest of the solution. Open <CommandRef id="ssisStudio.manageVault" context="workbench" /> to review or forget stored project passwords.</p>
      <SsisStudioWorkflowSample />
    </>,
    design: <>
      <p>SSIS Studio separates canonical logical <code>.dtsx</code> XML from visual layout: node positions, container collapse states and annotations live in <code>.varia/&lt;Package&gt;.dtsx.varia.json</code> so panning, zooming and auto-layout never dirty <code>.dtsx</code> in Git. Existing SSDT layouts are seeded once on first open so mixed teams can collaborate cleanly.</p>
      <p>Open a package to work on the hardware-accelerated PixiJS <strong>Control Flow</strong>, <strong>Data Flow</strong> and <strong>Event Handlers</strong> canvases. In Data Flow, click any column in the Column Lineage Inspector to trace its full upstream origin, derived expressions, type casts, error branches and broken-lineage diagnostics.</p>
      <p>Double-click tasks, constraints or Data Flow components to open dedicated Calm Pro editors in resizable, maximizable OS windows—including the Execute SQL editor with full Monaco T-SQL settings and live SQL Indexer IntelliSense—or open the <strong>Expression Editor</strong> for live keystroke evaluation with interactive Test Overrides. Externalized C# Script Tasks and Components open inline in Monaco with live diagnostics and Go to Definition from the isolated Roslyn language host.</p>
    </>,
    deploy: <>
      <p>Open <strong>Build &amp; Deploy</strong> in its OS dialog window to build a deterministic <code>.ispac</code> archive or Package Deployment bundle (<code>.dtsx</code>, <code>.dtsConfig</code> and MSDB manifest) into <code>bin/</code> without modifying source <code>.dtsx</code> files. Run <strong>Compare with SSISDB</strong> for a redacted Pre-Deploy Diff, then stream directly to <code>SSISDB.catalog.deploy_project</code> and jump straight to SQL Workbench’s SSISDB Operations monitor.</p>
      <p>Use <strong>Import from SSISDB / .ispac</strong> to reverse-engineer a deployed catalog project or local <code>.ispac</code> archive into a Clean-Git workspace with Zip-Slip and size guards.</p>
      <p>On Windows with a local SQL Server Integration Services runtime installed, the package designer’s Run Bar executes the full package, a single container or a Ctrl+Click subset in memory via <code>Varia.SsisHost</code> with live row counts and a <strong>Pause at Start</strong> PID banner for attaching Rider, VS Code or Visual Studio.</p>
    </>,
    trouble: <>
      <p><strong>Error 27123 (WINDOWS_AUTH_REQUIRED):</strong> <code>SSISDB.catalog.deploy_project</code> and <code>catalog.get_project</code> on box SQL Server instances require Windows Authentication (or Kerberos off Windows). Reconnect with Windows Authentication to deploy or import; local <code>.ispac</code> builds remain available under SQL Authentication.</p>
      <p><strong>DPAPI UserKey protection levels:</strong> Cross-platform <code>.ispac</code> builds fail closed on <code>EncryptSensitiveWithUserKey</code> and <code>EncryptAllWithUserKey</code>. Switch the build target to <code>DontSaveSensitive</code>, <code>ServerStorage</code> or a password protection level.</p>
      <p><strong>Linux and macOS limits:</strong> Authoring, Clean-Git editing, Roslyn C# IntelliSense, <code>.ispac</code> builds and Kerberos-authenticated <code>SSISDB</code> deploy/import run natively; local COM execution, <code>ReinitializeMetaData</code> and classic WinForms <code>IDtsTaskUI</code> dialogs require Windows with a local SSIS runtime.</p>
    </>
  }} />
}
