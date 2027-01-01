import GuidePage from '../GuidePage'
import type { GuideProps } from '../HelpDocument'
import { CommandRef, GestureRef, SettingRef } from '../References'
import {
  SsisAnalyzeTrioVisual,
  SsisCleanGitTreeVisual,
  SsisCrossPlatformExecutionVisual,
  SsisDeployPipelineVisual,
  SsisReuseWalkthroughVisual,
  SsisRunAndGanttVisual,
  SsisSsdtCompatMatrix,
  SsisToolboxAndSchemaVisual,
  SsisTrustModeVisual,
  SsisWorkflowRoadmap
} from '../SsisGuideVisuals'

export default function SsisStudioGuide({ documentId }: GuideProps) {
  return <GuidePage id="ssis-studio" documentId={documentId} content={{
    overview: <>
      <SsisWorkflowRoadmap />
      <p>Use the title bar’s Workspace Switcher or <CommandRef id="workspace.toggle" context="ssisStudio" /> to move between SQL Workbench and SSIS Studio at any time. Switching is lossless: live SQL Server and BigQuery connections, open query tabs, in-memory results, popped-out windows and SSISDB Operations stay active while hidden PixiJS canvases pause automatically.</p>
      <p>Show or hide the Workspace Switcher with <SettingRef id="ssisStudio.enabled" />.</p>
    </>,
    projects: <>
      <ul className="help-ssis-action-list">
        <li><strong>Open any repo on Windows, macOS or Linux:</strong> Run <CommandRef id="ssisStudio.openSolution" context="workbench" /> for <code>.sln</code>, <code>.slnx</code> or <code>.dtproj</code> files, or <CommandRef id="ssisStudio.openStandalone" context="workbench" /> for a single <code>.dtsx</code> package. Even packages containing Windows-only custom components open and save losslessly (never failing to load like Visual Studio SSDT), with live per-node guidance in the <strong>Portability Drawer</strong>.</li>
        <li><strong>Start fresh with Clean-Git defaults:</strong> Run <CommandRef id="ssisStudio.newProject" context="workbench" /> to create a solution or project, and <CommandRef id="ssisStudio.closeSolution" context="workbench" /> to return to the Start Page.</li>
        <li>In the default layout, <strong>Properties</strong> opens on the right with your first solution, project or package if the window is at least 860 pixels wide. You can leave it closed in your own layouts.</li>
        <li>Choose <strong>Favorite</strong> on a solution’s overview to pin it in Solution Explorer. A dot beside a favorite means it’s open. Tab into the row to change its color or alias or remove it from Favorites.</li>
        <li><strong>Password-protected projects:</strong> 3DES-CBC and AES-256-CBC projects auto-unlock silently from the OS credential store or stay inline in a non-blocking Locked state. Manage saved passwords with <CommandRef id="ssisStudio.manageVault" context="workbench" />.</li>
      </ul>
      <SsisCleanGitTreeVisual />
      <SsisTrustModeVisual />
    </>,
    design: <>
      <p>In <strong>Variables</strong>, turn on <strong>System:: vars</strong> and filter by <strong>Event Handlers</strong> to see <code>System::Propagate</code>. Choose <strong>False</strong> and save to stop the handler from passing the event to its parent. Saving user variables leaves the handler's setting in place.</p>
      <p>Double-click any <code>.dtsx</code> package in Solution Explorer, or press Enter on it, to author on hardware-accelerated PixiJS <strong>Control Flow</strong>, <strong>Data Flow</strong> and <strong>Event Handlers</strong> canvases. Single-click any project, package, canvas background, task, container, constraint, component, path or connection manager to inspect and edit it in the right-docked <strong>Properties</strong> pane—or open it anytime with <CommandRef id="ssisWindow.properties" context="ssisStudio" /> or right-click <strong>Properties</strong>. Use the Object Picker, which also selects the object on the canvas shown, and Pin controls, Categorized or A–Z sorting, <strong>All / Modified / fx</strong> filters, multi-select batch edits, inline <code>fx</code> expressions and lossless custom XML attributes: open packages edit live with canvas Undo/Redo and Save, while <code>.dtproj</code>, <code>.conmgr</code> and closed <code>.dtsx</code> files use an explicit <strong>Save / Revert</strong> footer with dirty protection. On Data Flow tabs, <strong>Properties</strong> and <CommandRef id="ssisWindow.columnLineage" context="ssisStudio" /> share the right dock as tabs and can be dragged apart, split or popped out. Column Lineage comes forward with a Data Flow, and the tab it covered returns when you leave it. Choose a column to highlight its route on the canvas and see how many components it passes through.</p>
      <p>In the Expression Editor, <code>(DT_WSTR,30)(1.5*1.5)</code> previews as <code>2.25</code>, just as it does in a Local .NET run. If a string cast fails, check its length. <code>DT_WSTR</code> counts UTF-16 units and <code>DT_STR</code> counts bytes in its code page.</p>
      <p>When several paths lead to one task, double-click a precedence constraint to check how the task starts. With <strong>Logical AND</strong>, all incoming constraints must be satisfied. With <strong>Logical OR</strong>, one is enough.</p>
      <p>If SSIS ignores the file name format or cannot load a Foreach ADO or Nodelist loop saved by an earlier version of Varia, double-click the loop, check its settings, choose <strong>Apply Changes</strong> and save the package. For an ADO.NET DataSet, <strong>Rows in all tables</strong> visits each row and <strong>All tables</strong> visits each table once.</p>
      <p>Double-click tasks, constraints or Data Flow transforms to open resizable, maximizable Calm Pro editors—including Execute SQL with Monaco T-SQL, live SQL Indexer IntelliSense, the live <strong>Expression Editor</strong> with Test Overrides, and native <strong>Script Task</strong> and <strong>Script Component</strong> editors. Expression, File System, Send Mail and Execute Package tasks and simpler components open in the property grid with their own settings. Select any Script Task or Script Component and run <CommandRef id="ssisCanvas.editScript" context="ssisStudio" /> to open its C# editor tab or return to the open tab. You can save, scaffold into Clean-Git source files, manage <code>+ File</code>, NuGet packages (with Trusted-Mode <strong>Verify</strong>) and shared C# libraries, sync wrappers, or promote scripts to the Solution Library.</p>
      <p>Use <strong>Save</strong> on the package toolbar to include Data Flow changes. <strong>Save Data Flow</strong> saves the flow on screen and the one you edited in an open component editor. If Properties stays on another open package, use its footer to save changes to that package.</p>
      <p>In <strong>New Connection Manager</strong>, choose <strong>Package</strong> for <strong>Scope</strong> to save the connection in one package. Check the name beside the scope. <strong>Target Package</strong> starts on the active package in this project, or the first package if none is active here. You can choose another before saving.</p>
      <p>For a SQL Server connection manager, choose <strong>True</strong> for <strong>Encrypt Connection (TLS)</strong> and <strong>False</strong> for <strong>Trust Server Certificate</strong> to require encryption and check the server certificate. For older OLE DB connections, review these settings and save the connection manager again to apply them.</p>
      <p>If SSIS cannot find a package connection saved with an older version of Varia, select it again in the Data Flow component editor and save the package. For Script Component, use <strong>Connections</strong>. Use <strong>Refresh Metadata</strong> on an OLE DB source before mapping columns so Varia can save the types needed by Derived Column and the destination.</p>
      <p>Drag <strong>ADO.NET Source</strong> or <strong>ADO.NET Destination</strong> onto the Data Flow. The canvas uses <strong>ADO NET</strong> without a dot so SSIS can load it. Set the connection and columns in Visual Studio before running the package.</p>
      <SsisToolboxAndSchemaVisual />
    </>,
    reuse: <>
      <p>In a Tier A Script Task, type <code>Dts.</code> to see available members. If the editor cannot resolve SSIS types, check that the SSIS references for the script’s target SQL Server version are installed, then reopen the script. The editor and <strong>Build Script</strong> use the same SSIS references.</p>
      <ul className="help-ssis-action-list">
        <li><strong>Linked Shared Scripts:</strong> Drag a shared script from the Toolbox’s <strong>Solution Library</strong> to insert linked by default, use <GestureRef id="ssisLibrary.insertCopy" /> to insert an independent copy, or run <CommandRef id="ssisCanvas.detachScriptToLocalCopy" context="ssisStudio" /> to fork a local copy later.</li>
        <li><strong>Cross-Project Blueprints:</strong> Select tasks, containers or Data Flow transforms and run <CommandRef id="ssisCanvas.saveAsBlueprint" context="ssisStudio" /> to export a secret-stripped template. Drag from the Solution Library or run <CommandRef id="ssisCanvas.insertBlueprint" context="ssisStudio" /> to bind slots and expand into pure standard <code>.dtsx</code> XML.</li>
      </ul>
      <SsisReuseWalkthroughVisual />
    </>,
    run: <>
      <p>On <strong>Local Windows</strong>, Varia uses the newest supported SSIS version installed on your computer if the project’s version is missing. Subsequent runs reuse the same Windows host. Restart Varia after installing new SSIS components.</p>
      <p>Pick an execution target from the Run Bar’s unified <strong>Target | Portability</strong> split-pill to run full packages, containers or Ctrl+Click subsets across four unified modes—<strong>Local Windows</strong> (<code>Varia.SsisHost</code>), <strong>Local .NET Cross-Platform</strong> (<code>Varia.Ssis.Runner</code> / standalone <code>varia-ssis-run</code> CLI), <strong>Remote Windows Host</strong> (opt-in <code>VariaRemoteHostService</code> over TLS 1.3 mTLS or hardened OS-<code>ssh</code> tunnel; manage paired hosts with <CommandRef id="ssisStudio.manageRemoteHosts" context="workbench" />), and <strong>Task-Level Hybrid Split Execution</strong>. Right-click any Data Flow path and choose <CommandRef id="ssisCanvas.attachDataViewer" context="ssisStudio" /> to inspect live bounded rows in <code>GridView</code> with <CommandRef id="ssisDataViewer.find" context="ssisDataViewer" />, Pause/Next Buffer stepping, Transpose and CSV/TSV/JSON export. Check the export notification for any rows left out when the shared 32 MiB buffer or transpose limit fills.</p>
      <p>Run and Validate ask you to save unsaved scripts first. Varia builds changed scripts and includes the compiled code in a temporary copy of the package. If a script is missing or fails to build, open it with <CommandRef id="ssisCanvas.editScript" context="ssisStudio" /> and resolve the error before trying again.</p>
      <p>For SQL Server authentication, Run and Validate use the password you entered for the connection this session, or the one saved in the unlocked connection. If the protection level leaves passwords out of the file, enter the password again after reopening the project or standalone package. The selected host receives it in memory.</p>
      <p>When running a Visual Studio package on <strong>Local .NET</strong>, you can leave Derived Column and Conditional Split expressions as saved. For example, <code>UPPER(Customer)</code> also works when Visual Studio stores the function as <code>[UPPER]</code> and the column by its lineage ID.</p>
      <p>When you close a solution, Varia asks before stopping its runs, including packages still starting. Choose <strong>Cancel</strong> to keep the solution open and let those packages continue.</p>
      <p>When you close a running package tab, choose <strong>Stop and Close</strong>, <strong>Keep Running and Close</strong> or <strong>Cancel</strong>. If you keep it running, output and the timeline continue to update. Look for the running or paused icon beside the package in Solution Explorer. To end the run without reopening its tab, right-click the package and choose <CommandRef id="ssisStudio.stopPackage" context="ssisStudio" />.</p>
      <p>If the Windows host stops repeatedly, choose <strong>Restart Windows Host</strong> on the Run Bar or in its <strong>More actions</strong> menu. Check the last run’s output before you run the package again. Restarting the host leaves the package stopped.</p>
      <p>A Conditional Split condition that returns NULL follows its error setting. To continue to the next condition instead, use a check such as <code>!ISNULL(Amount) &amp;&amp; Amount &gt; 0</code>. When using OLE DB Destination Fast Load, choose a decimal target for exact values. SQL Server float and real columns store approximate values.</p>
      <SsisCrossPlatformExecutionVisual />
      <SsisRunAndGanttVisual />
    </>,
    analyze: <>
      <ul className="help-ssis-action-list">
        <li><strong>Solution-Wide Search &amp; Impact:</strong> Run <CommandRef id="ssis.findInSolution" context="ssisStudio" /> to search SQL, expressions, variables, parameters, connections and C# across the solution, <CommandRef id="ssis.findAllReferences" context="ssisStudio" /> to trace symbol usages, or <CommandRef id="workbench.search" context="ssisStudio" /> for Quick Search hits with sensitive values redacted. When several solutions are open, each group shows its solution name or alias. Hover over the heading to see the folder and file name. Opening or closing a solution clears the matches in the search dock. Press Enter to search again with the same text.</li>
        <li>Run <CommandRef id="ssisStudio.compareGitDiff" context="ssisStudio" /> to compare Working Tree, Branch vs. Branch, remote-verified GitHub/GHE PR links or offline Local Files without raw XML noise.</li>
      </ul>
      <SsisAnalyzeTrioVisual />
    </>,
    deploy: <>
      <p>Open <strong>Build &amp; Deploy</strong> to build a deterministic <code>.ispac</code> or Package Deployment export cleanly into <code>bin/</code>, review a redacted <strong>Pre-deploy diff</strong> against live <code>SSISDB</code>, stream straight to <code>SSISDB.catalog.deploy_project</code>, or unpack an existing server project with <strong>Import from SSISDB / .ispac</strong>.</p>
      <SsisDeployPipelineVisual />
    </>,
    'catalog-ops': <>
      <ul className="help-ssis-action-list">
        <li>In <strong>Environment Matrix</strong>, a new variable inherits the parameter’s Sensitive setting. A masked value can still belong to a public parameter. Check the warning in <strong>Apply Sync</strong> before entering a replacement. Open <strong>Unavailable</strong> to remove offline targets. Scripts and Apply skip those entries. Select them again when they return.</li>
        <li>A reload removes queued actions that changed. If a variable appeared while you were preparing to create it, check the value and select the cell again to bind the parameter. If your own Create succeeded and the Bind failed, review the queue. You can retry a queued Bind without writing the value again.</li>
        <li><strong>Folders, Environments &amp; Variables:</strong> Right-click <code>SSISDB</code> or a folder in Object Explorer—or run <CommandRef id="ssis.newFolder" context="workbench" />, <CommandRef id="ssis.newEnvironment" context="workbench" />, or <CommandRef id="ssis.cloneEnvironment" context="workbench" />—to create a folder or environment or clone one step by step. In Environment Properties, double-click a variable or press Enter to edit its value. Its row menu also lets you edit its properties or delete it. For a new Boolean variable, choose <strong>True</strong> or <strong>False</strong>. If you edit the masked value and turn off <strong>Sensitive</strong>, choose again. If you leave the tab while adding or editing a sensitive variable, enter its value again when you return. To save a blank String, select <strong>Use an empty string</strong>. Clone and delete the whole environment from the page header. Cloning lets you replace or skip sensitive values and preview the T-SQL script. Skipping a variable clears its replacement. If you retry the editor after an error, enter the sensitive values again.</li>
        <li><strong>Parameter Bindings:</strong> Run <CommandRef id="ssis.editParameterBinding" context="workbench" /> on a project or package to choose <strong>Design default</strong>, <strong>Literal value</strong>, or <strong>Environment variable</strong> for each parameter.</li>
        <li>Choose an Operations tile to see every kind of operation with that status, including deployments and validations. If you see fewer rows than the count, check the name and caller filters and the row limit.</li>
        <li><strong>Execution preview:</strong> In <strong>All Executions</strong>, select a row to preview its tasks and messages alongside the list. Choose <CommandRef id="ssis.openExecution" context="ssisOperationsGrid" /> to open the full page with your messages and pause setting intact. In a narrow tab the preview takes the list's place: <strong>Choose Another Execution</strong> returns to it, and <strong>Filters</strong> holds the list's filters. The list stays if the run is open in its own tab, or if you chose <strong>Open Beside</strong> in the list. If you are inspecting another run, a new monitored start opens in its own tab.</li>
        <li>In <strong>Tasks</strong>, <strong>This run</strong> shows how long each task took. When the catalog has only start and end events, the time includes any gaps between repetitions of the task.</li>
        <li><strong>Run tabs:</strong> Select a run in Operations and choose <CommandRef id="ssis.openRunTab" context="workbench" /> to keep it open. Use <CommandRef id="ssis.openRunBeside" context="workbench" /> to compare runs across two editor groups. Closing a tab leaves the server execution running.</li>
        <li><strong>Stop Operation:</strong> When you choose <CommandRef id="ssis.stopOperation" context="workbench" />, check the notification for the result. Selecting another row or leaving the page dismisses the confirmation and leaves the run alone.</li>
        <li><strong>Execute Package Presets:</strong> Open <CommandRef id="ssis.executePackage" context="workbench" /> and use <strong>Presets</strong> beside the environment picker to save and reload named parameter configurations. Varia omits sensitive values and asks for them on load. While values are missing, choose the count in the header to list them and go to a field.</li>
        <li><strong>Execute Package:</strong> Once the package starts, the form closes. Choose <strong>View run</strong> if you stayed in another tab. If you see <strong>Start unconfirmed</strong>, check the execution or Operations before trying again. Canceling the start request can still leave a running package. If the check shows a failed execution, inspect the run before choosing <strong>Edit values</strong>.</li>
        <li><strong>Watching:</strong> Open this list in the status bar and choose the package or job name to see its activity. <strong>Stop</strong> requests that it stop. <strong>Dismiss</strong> removes the watch and leaves the work running. Older links stay available when newer runs take the live slots.</li>
        <li><strong>Compare Executions &amp; Studio Deep Link:</strong> Use <CommandRef id="ssis.compareExecutions" context="workbench" /> or choose two runs in Run History to compare durations, parameter sources and Data Flow row counts. Choose <strong>Clear</strong> to start over at <strong>Select 2 Runs</strong>. On a run page, choose <strong>Compare with Previous Succeeded</strong> to find the last successful run. A duration counts as faster or slower only where both sides finished their work. Choose <strong>Open in SSIS Studio</strong> from the Failure Callout, a Task Timeline row or a comparison row to inspect the task in the heat map and Gantt timeline.</li>
      </ul>
    </>,
    'ssdt-compat': <>
      <p>Mixed Windows, macOS and Linux teams can adopt SSIS Studio incrementally alongside Visual Studio SSDT, <code>DTExec</code> and existing CI/CD pipelines. Filter the matrix below to check exact round-trip, cross-platform runtime, plugin and remote host behavior.</p>
      <SsisSsdtCompatMatrix />
    </>
  }} />
}
