import { electron, expect } from './fixtures/smoke.mjs'
import { workbenchProfile } from './fixtures/workbench-profile.mjs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { variaScriptSdkDisplayName } from '../src/shared/backend-tfm.ts'
import { resizeContent } from './fixtures/window-resize.mjs'
import {
  activeGroupEditorText,
  aimGuide,
  backendReady,
  clickToClose,
  clickToolbarAction,
  dialogClosed,
  dialogWindow,
  dockPopoutBack,
  dockQueryPopoutBack,
  documentTab,
  editorSurface,
  editorText,
  editorTextbox,
  expectDialogFooter,
  expectEditorShown,
  menubar,
  menuItemNames,
  openMenus,
  queryPlanButton,
  queryPlanMenu,
  paneGroup,
  part,
  popoutTab,
  popoutTabs,
  searchBox,
  ssisDiffFit,
  ssisDocumentTab,
  ssisDocumentTabs,
  ssisEditorGroups,
  ssisExplorerFooter,
  ssisExplorerHeader,
  ssisPane,
  ssisPaneMenuButton,
  ssisClosePaneButton,
  ssisPaneTab,
  searchDockFaults,
  shortSearchCategories,
  ssisTreeFit,
  statusBar,
  statusBell,
  titleBar,
  toolbarEdges,
  toolbarReach,
  toolbarAction,
  toasts,
  toolboxRowFaults,
  widestGap
} from './fixtures/ui.mjs'

// Full end-to-end SSIS Studio Electron smoke suite against the real .NET 11 Varia.Backend,
// Varia.Ssis.ScriptLangHost, and Varia.Ssis.Runner sidecars with VARIA_TEST_SAFE_STORAGE=test:
// 1. Empty Start Surface & lossless SQL Workbench <-> SSIS Studio switching.
// 2. Multi-project .sln open (non-blocking locked encrypted project beside loaded Clean-Git project),
//    Load/Unload, safeStorage Unlock & Vault (zero plaintext password on disk), Workspace Trust toggle,
//    SSIS Cross-Platform Plugins modal (Restricted vs Trusted Mode) & Remote Execution Hosts modal.
// 3. Project.params (masked sensitive parameter), Scoped Package Variables, and live SSIS Expression Editor eval.
// 4. Connection Managers Studio & ConnectionManagerEditor OS DialogWindow.
// 5. PixiJS Control Flow canvas, Data Flow canvas, Column Lineage highlight & Schema Propagation / Refresh Metadata surface.
// 6. Solution Library (Linked Shared Scripts & Blueprints instantiation), Native Execute SQL Editor OS DialogWindow,
//    Offline Linter Problems tab, Timeline/Heat Map controls, and Unified RunBar Target | Portability split-pill + PortabilityDrawer.
// 7. Live cross-platform package execution on Local (.NET Cross-Platform) via Varia.Ssis.Runner --rpc,
//    verifying Control Flow completion, Grouped Output & Parallel Container Gantt Timeline.
// 8. Inline Monaco C# Script Editor (Varia.Ssis.ScriptLangHost Roslyn diagnostics & Tier B .NET 11 selector).
// 9. Solution-Wide Search (Ctrl+Shift+F) & Find All References with zero sensitive value leakage.
// 10. Semantic SSIS Diff tab (offline local-file diff, zero Git/network, canvas overlay legend & semantic changes).
// 11. Pure-.NET .ispac build inside DeployModal OS DialogWindow without dirtying source .dtsx, plus ImportSsisdbModal OS DialogWindow,
//     and multi-solution add/open, distinct root colors & aliases, Favorites pinned band, tab accent propagation, and scoped close.
// 12. Hot-Exit SSIS workspace reopen: close while solution is open, relaunch on same profile, verify non-blank restore.

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'ssis-studio-profile-'))
const workspaceDir = await mkdtemp(resolve('artifacts', 'ssis-studio-work-'))
const fixturePassword = 'FixturePass!2026'

async function scaffoldMultiProjectSolution(rootDir) {
  const salesDir = join(rootDir, 'SalesEtl')
  const encryptedDir = join(rootDir, 'EncryptedVault')
  const scriptDir = join(salesDir, 'scripts', 'LoadSales', 'EnrichRates')
  const sharedScriptDir = join(rootDir, 'shared-scripts', 'SharedAuditHelper')
  const blueprintDir = join(rootDir, 'blueprints', 'AuditStage')
  await mkdir(scriptDir, { recursive: true })
  await mkdir(sharedScriptDir, { recursive: true })
  await mkdir(blueprintDir, { recursive: true })
  await mkdir(encryptedDir, { recursive: true })

  // Copy real SSDT-verified AES-256 encrypted project fixture as Project 2 in the solution.
  const encryptedFixture = resolve('tests', 'fixtures', 'ssis', 'encrypted', 'project-sensitive-aes256')
  await cp(encryptedFixture, encryptedDir, { recursive: true })

  const sln = [
    'Microsoft Visual Studio Solution File, Format Version 12.00',
    '# Visual Studio Version 17',
    'Project("{C9674DCB-5085-4A16-B785-4C70DD1589BD}") = "SalesEtl", "SalesEtl\\SalesEtl.dtproj", "{A1111111-1111-4111-8111-111111111111}"',
    'EndProject',
    'Project("{C9674DCB-5085-4A16-B785-4C70DD1589BD}") = "project-sensitive-aes256", "EncryptedVault\\project-sensitive-aes256.dtproj", "{11223344-5566-7788-99AA-BBCCDDEEFF00}"',
    'EndProject',
    'Global',
    '\tGlobalSection(SolutionConfigurationPlatforms) = preSolution',
    '\t\tDevelopment|Default = Development|Default',
    '\tEndGlobalSection',
    'EndGlobal',
    ''
  ].join('\n')
  await writeFile(join(rootDir, 'ContosoEtl.sln'), sln, 'utf8')

  const dtproj = `<?xml version="1.0" encoding="utf-8"?>
<Project xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <DeploymentModel>Project</DeploymentModel>
  <ProductVersion>17.0.1000.7</ProductVersion>
  <SchemaVersion>9.0.1.0</SchemaVersion>
  <ProjectGuid>{A1111111-1111-4111-8111-111111111111}</ProjectGuid>
  <Configurations>
    <Configuration>
      <Name>Development</Name>
      <Options>
        <TargetServerVersion>SQLServer2022</TargetServerVersion>
        <ProtectionLevel>DontSaveSensitive</ProtectionLevel>
      </Options>
    </Configuration>
  </Configurations>
  <DeploymentModelSpecificContent>
    <Manifest>
      <SSIS:Project SSIS:ProtectionLevel="DontSaveSensitive" xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
        <SSIS:Properties>
          <SSIS:Property SSIS:Name="ID">{A1111111-1111-4111-8111-111111111111}</SSIS:Property>
          <SSIS:Property SSIS:Name="Name">SalesEtl</SSIS:Property>
          <SSIS:Property SSIS:Name="TargetServerVersion">160</SSIS:Property>
          <SSIS:Property SSIS:Name="FormatVersion">1</SSIS:Property>
        </SSIS:Properties>
        <SSIS:Packages>
          <SSIS:Package SSIS:Name="LoadSales.dtsx" SSIS:EntryPoint="1" />
          <SSIS:Package SSIS:Name="CrossPlatformDemo.dtsx" SSIS:EntryPoint="0" />
        </SSIS:Packages>
        <SSIS:ConnectionManagers>
          <SSIS:ConnectionManager SSIS:Name="WarehouseSql.conmgr" />
        </SSIS:ConnectionManagers>
      </SSIS:Project>
    </Manifest>
  </DeploymentModelSpecificContent>
</Project>
`
  await writeFile(join(salesDir, 'SalesEtl.dtproj'), dtproj, 'utf8')

  const projectParams = `<?xml version="1.0"?>
<SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
  <SSIS:Parameter SSIS:Name="BatchName">
    <SSIS:Properties>
      <SSIS:Property SSIS:Name="ID">{B1111111-1111-4111-8111-111111111111}</SSIS:Property>
      <SSIS:Property SSIS:Name="CreationName"></SSIS:Property>
      <SSIS:Property SSIS:Name="Description">Nightly retail batch identifier</SSIS:Property>
      <SSIS:Property SSIS:Name="IncludeInDebugDump">0</SSIS:Property>
      <SSIS:Property SSIS:Name="Required">1</SSIS:Property>
      <SSIS:Property SSIS:Name="Sensitive">0</SSIS:Property>
      <SSIS:Property SSIS:Name="Value">RETAIL_NIGHTLY</SSIS:Property>
      <SSIS:Property SSIS:Name="DataType">18</SSIS:Property>
    </SSIS:Properties>
  </SSIS:Parameter>
  <SSIS:Parameter SSIS:Name="ApiToken">
    <SSIS:Properties>
      <SSIS:Property SSIS:Name="ID">{B2222222-2222-4222-8222-222222222222}</SSIS:Property>
      <SSIS:Property SSIS:Name="CreationName"></SSIS:Property>
      <SSIS:Property SSIS:Name="Description">Partner API secret token</SSIS:Property>
      <SSIS:Property SSIS:Name="IncludeInDebugDump">0</SSIS:Property>
      <SSIS:Property SSIS:Name="Required">1</SSIS:Property>
      <SSIS:Property SSIS:Name="Sensitive">1</SSIS:Property>
      <SSIS:Property SSIS:Name="Value">SUPER_SECRET_NEVER_EXPOSE_98765</SSIS:Property>
      <SSIS:Property SSIS:Name="DataType">18</SSIS:Property>
    </SSIS:Properties>
  </SSIS:Parameter>
</SSIS:Parameters>
`
  await writeFile(join(salesDir, 'Project.params'), projectParams, 'utf8')

  const conmgr = `<?xml version="1.0"?>
<DTS:ConnectionManager xmlns:DTS="www.microsoft.com/SqlServer/Dts"
  DTS:ObjectName="WarehouseSql"
  DTS:DTSID="{C1111111-1111-4111-8111-111111111111}"
  DTS:CreationName="OLEDB">
  <DTS:ObjectData>
    <DTS:ConnectionManager
      DTS:ConnectionString="Data Source=dw-prod.example.invalid;Initial Catalog=RetailDW;Provider=MSOLEDBSQL.1;Integrated Security=SSPI;Auto Translate=False;" />
  </DTS:ObjectData>
</DTS:ConnectionManager>
`
  await writeFile(join(salesDir, 'WarehouseSql.conmgr'), conmgr, 'utf8')

  const dtsx = `<?xml version="1.0"?>
<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
  DTS:refId="Package"
  DTS:CreationName="Microsoft.Package"
  DTS:DTSID="{D1111111-1111-4111-8111-111111111111}"
  DTS:ExecutableType="Microsoft.Package"
  DTS:ObjectName="LoadSales"
  DTS:PackageFormatVersion="8"
  DTS:ProtectionLevel="0">
  <DTS:Variables>
    <DTS:Variable DTS:CreationName="" DTS:DTSID="{D2222222-2222-4222-8222-222222222222}" DTS:IncludeInDebugDump="2345" DTS:Namespace="User" DTS:ObjectName="BatchDate">
      <DTS:VariableValue DTS:DataType="8">2026-12-05</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:CreationName="" DTS:DTSID="{D3333333-3333-4333-8333-333333333333}" DTS:IncludeInDebugDump="6789" DTS:Namespace="User" DTS:ObjectName="RowThreshold">
      <DTS:VariableValue DTS:DataType="3">500</DTS:VariableValue>
    </DTS:Variable>
  </DTS:Variables>
  <DTS:Executables>
    <DTS:Executable
      DTS:refId="Package\\Prepare Staging"
      DTS:CreationName="Microsoft.ExecuteSQLTask"
      DTS:DTSID="{E1111111-1111-4111-8111-111111111111}"
      DTS:ExecutableType="Microsoft.ExecuteSQLTask"
      DTS:ObjectName="Prepare Staging">
      <DTS:ObjectData>
        <SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask"
          SQLTask:Connection="{C1111111-1111-4111-8111-111111111111}"
          SQLTask:SqlStatementSource="TRUNCATE TABLE staging.Sales;&#xA;SELECT COUNT(*) AS ReadyRows FROM staging.Sales;"
          SQLTask:TimeOut="30" />
      </DTS:ObjectData>
    </DTS:Executable>
    <DTS:Executable
      DTS:refId="Package\\Load Sales Data"
      DTS:CreationName="Microsoft.Pipeline"
      DTS:DTSID="{E2222222-2222-4222-8222-222222222222}"
      DTS:ExecutableType="Microsoft.Pipeline"
      DTS:ObjectName="Load Sales Data">
      <DTS:ObjectData>
        <pipeline version="1">
          <components>
            <component id="1" refId="Package\\Load Sales Data\\Src Sales" name="Src Sales" componentClassID="Microsoft.OLEDBSource">
              <outputs>
                <output id="10" refId="Package\\Load Sales Data\\Src Sales.Outputs[OLE DB Source Output]" name="OLE DB Source Output">
                  <outputColumns>
                    <outputColumn id="101" name="OrderId" lineageId="1001" dataType="i4" />
                    <outputColumn id="102" name="GrossAmount" lineageId="1002" dataType="numeric" precision="12" scale="2" />
                  </outputColumns>
                </output>
              </outputs>
            </component>
            <component id="2" refId="Package\\Load Sales Data\\Calc NetAmount" name="Calc NetAmount" componentClassID="Microsoft.DerivedColumn">
              <inputs>
                <input id="20" refId="Package\\Load Sales Data\\Calc NetAmount.Inputs[Derived Column Input]" name="Derived Column Input">
                  <inputColumns>
                    <inputColumn id="201" cachedName="OrderId" lineageId="1001" />
                    <inputColumn id="202" cachedName="GrossAmount" lineageId="1002" />
                  </inputColumns>
                </input>
              </inputs>
              <outputs>
                <output id="21" refId="Package\\Load Sales Data\\Calc NetAmount.Outputs[Derived Column Output]" name="Derived Column Output" synchronousInputId="20">
                  <outputColumns>
                    <outputColumn id="211" name="NetAmount" lineageId="2001" dataType="numeric" precision="12" scale="2">
                      <properties>
                        <property name="FriendlyExpression">GrossAmount * 0.95</property>
                        <property name="Expression">#{1002} * 0.95</property>
                      </properties>
                    </outputColumn>
                  </outputColumns>
                </output>
              </outputs>
            </component>
            <component id="3" refId="Package\\Load Sales Data\\Dst FactSales" name="Dst FactSales" componentClassID="Microsoft.OLEDBDestination">
              <inputs>
                <input id="30" refId="Package\\Load Sales Data\\Dst FactSales.Inputs[OLE DB Destination Input]" name="OLE DB Destination Input">
                  <inputColumns>
                    <inputColumn id="301" cachedName="OrderId" lineageId="1001" />
                    <inputColumn id="302" cachedName="NetAmount" lineageId="2001" />
                  </inputColumns>
                </input>
              </inputs>
            </component>
          </components>
          <paths>
            <path id="p1" name="Source to Derived" startId="10" endId="20" />
            <path id="p2" name="Derived to Dest" startId="21" endId="30" />
          </paths>
        </pipeline>
      </DTS:ObjectData>
    </DTS:Executable>
  </DTS:Executables>
  <DTS:PrecedenceConstraints>
    <DTS:PrecedenceConstraint
      DTS:refId="Package.PrecedenceConstraints[Constraint]"
      DTS:DTSID="{F1111111-1111-4111-8111-111111111111}"
      DTS:From="Package\\Prepare Staging"
      DTS:To="Package\\Load Sales Data"
      DTS:ObjectName="Constraint"
      DTS:Value="0" />
  </DTS:PrecedenceConstraints>
</DTS:Executable>
`
  await writeFile(join(salesDir, 'LoadSales.dtsx'), dtsx, 'utf8')

  const cpDemoDtsx = `<?xml version="1.0"?>
<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
  DTS:refId="Package"
  DTS:CreationName="Microsoft.Package"
  DTS:DTSID="{A2222222-2222-4222-8222-222222222222}"
  DTS:ExecutableType="Microsoft.Package"
  DTS:ObjectName="CrossPlatformDemo"
  DTS:PackageFormatVersion="8"
  DTS:ProtectionLevel="0">
  <DTS:Variables>
    <DTS:Variable DTS:CreationName="" DTS:DTSID="{A2222222-2222-4222-8222-222222222201}" DTS:IncludeInDebugDump="2345" DTS:Namespace="User" DTS:ObjectName="BatchTag">
      <DTS:VariableValue DTS:DataType="8"></DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:CreationName="" DTS:DTSID="{A2222222-2222-4222-8222-222222222202}" DTS:IncludeInDebugDump="6789" DTS:Namespace="User" DTS:ObjectName="Score">
      <DTS:VariableValue DTS:DataType="3">0</DTS:VariableValue>
    </DTS:Variable>
  </DTS:Variables>
  <DTS:Executables>
    <DTS:Executable
      DTS:refId="Package\\Parallel Prep"
      DTS:CreationName="STOCK:SEQUENCE"
      DTS:DTSID="{A2222222-2222-4222-8222-222222222210}"
      DTS:ExecutableType="STOCK:SEQUENCE"
      DTS:ObjectName="Parallel Prep">
      <DTS:Executables>
        <DTS:Executable
          DTS:refId="Package\\Parallel Prep\\Init BatchTag"
          DTS:CreationName="Microsoft.ExpressionTask"
          DTS:DTSID="{A2222222-2222-4222-8222-222222222211}"
          DTS:ExecutableType="Microsoft.ExpressionTask"
          DTS:ObjectName="Init BatchTag">
          <DTS:ObjectData>
            <ExpressionTask Expression="@[User::BatchTag] = &quot;CP_READY&quot;" xmlns="www.microsoft.com/sqlserver/dts/tasks/expressiontask" />
          </DTS:ObjectData>
        </DTS:Executable>
        <DTS:Executable
          DTS:refId="Package\\Parallel Prep\\Compute Score"
          DTS:CreationName="Microsoft.ExpressionTask"
          DTS:DTSID="{A2222222-2222-4222-8222-222222222212}"
          DTS:ExecutableType="Microsoft.ExpressionTask"
          DTS:ObjectName="Compute Score">
          <DTS:ObjectData>
            <ExpressionTask Expression="@[User::Score] = 21 * 2" xmlns="www.microsoft.com/sqlserver/dts/tasks/expressiontask" />
          </DTS:ObjectData>
        </DTS:Executable>
      </DTS:Executables>
    </DTS:Executable>
    <DTS:Executable
      DTS:refId="Package\\Finalize Tag"
      DTS:CreationName="Microsoft.ExpressionTask"
      DTS:DTSID="{A2222222-2222-4222-8222-222222222220}"
      DTS:ExecutableType="Microsoft.ExpressionTask"
      DTS:ObjectName="Finalize Tag">
      <DTS:ObjectData>
        <ExpressionTask Expression="@[User::BatchTag] = @[User::BatchTag] + &quot;_&quot; + (DT_WSTR, 10)@[User::Score]" xmlns="www.microsoft.com/sqlserver/dts/tasks/expressiontask" />
      </DTS:ObjectData>
    </DTS:Executable>
  </DTS:Executables>
  <DTS:PrecedenceConstraints>
    <DTS:PrecedenceConstraint
      DTS:refId="Package.PrecedenceConstraints[Prep to Finalize]"
      DTS:DTSID="{A2222222-2222-4222-8222-222222222230}"
      DTS:From="Package\\Parallel Prep"
      DTS:To="Package\\Finalize Tag"
      DTS:ObjectName="Prep to Finalize"
      DTS:Value="0" />
  </DTS:PrecedenceConstraints>
</DTS:Executable>
`
  await writeFile(join(salesDir, 'CrossPlatformDemo.dtsx'), cpDemoDtsx, 'utf8')

  const scriptManifest = JSON.stringify({
    version: 1,
    kind: 'scriptTask',
    vstaProjectName: 'ST_0123456789abcdef0123456789abcdef',
    tier: 'tierA',
    targetFramework: 'net472',
    proxyDeliveryMode: 'proxyPath',
    targetServerVersion: 'SQLServer2022'
  }, null, 2) + '\n'
  await writeFile(join(scriptDir, 'varia.script.json'), scriptManifest, 'utf8')

  const scriptCs = `using System;

namespace ST_0123456789abcdef0123456789abcdef
{
    public sealed class ScriptMain
    {
        public int ComputeBatchScore(int rows)
        {
            return rows > 0 ? rows * 2 : 0;
        }
    }
}
`
  await writeFile(join(scriptDir, 'ScriptMain.cs'), scriptCs, 'utf8')

  // Solution-level Linked Shared Script (Phase 6A) for Solution Library Toolbox discovery.
  const sharedScriptManifest = JSON.stringify({
    version: 1,
    kind: 'scriptTask',
    isShared: true,
    tier: 'tierA',
    targetFramework: 'net472',
    proxyDeliveryMode: 'proxyPath'
  }, null, 2) + '\n'
  await writeFile(join(sharedScriptDir, 'varia.script.json'), sharedScriptManifest, 'utf8')

  const sharedScriptCs = `using System;

namespace Varia.SharedScripts.SharedAuditHelper
{
    public sealed class SharedAuditTask
    {
        public string FormatAuditTag(string batchName) => string.IsNullOrWhiteSpace(batchName) ? "DEFAULT" : batchName.Trim();
    }
}
`
  await writeFile(join(sharedScriptDir, 'ScriptMain.cs'), sharedScriptCs, 'utf8')

  // Solution-level Control Flow Blueprint (Phase 6B) for Solution Library Toolbox discovery & instantiation.
  const blueprintManifest = JSON.stringify({
    schemaVersion: 1,
    name: 'AuditStage',
    description: 'Reusable audit SQL checkpoint stage',
    kind: 'controlFlow',
    version: '1.0.0',
    slots: { connections: [], parameters: [], variables: [], inputColumns: [] },
    graphFile: 'fragment.dtsx.xml',
    layoutFile: 'layout.json',
    nodeCount: 1,
    edgeCount: 0
  }, null, 2) + '\n'
  await writeFile(join(blueprintDir, 'blueprint.json'), blueprintManifest, 'utf8')

  const blueprintFragment = `<?xml version="1.0" encoding="utf-8"?>
<BlueprintFragment xmlns:DTS="www.microsoft.com/SqlServer/Dts">
  <DTS:Executables>
    <DTS:Executable
      DTS:refId="Package\\Audit Checkpoint"
      DTS:CreationName="Microsoft.ExecuteSQLTask"
      DTS:DTSID="{99999999-1111-4111-8111-111111111111}"
      DTS:ExecutableType="Microsoft.ExecuteSQLTask"
      DTS:ObjectName="Audit Checkpoint">
      <DTS:ObjectData>
        <SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask"
          SQLTask:SqlStatementSource="SELECT 1 AS AuditOk;"
          SQLTask:TimeOut="15" />
      </DTS:ObjectData>
    </DTS:Executable>
  </DTS:Executables>
</BlueprintFragment>
`
  await writeFile(join(blueprintDir, 'fragment.dtsx.xml'), blueprintFragment, 'utf8')
  await writeFile(join(blueprintDir, 'layout.json'), JSON.stringify({ nodes: {}, annotations: [] }, null, 2) + '\n', 'utf8')

  // Offline baseline snapshot for Semantic SSIS Diff (Local File mode — zero Git, zero network).
  const beforeDtsxPath = join(rootDir, 'LoadSales.before.dtsx')
  const beforeDtsx = dtsx.replace(
    'TRUNCATE TABLE staging.Sales;&#xA;SELECT COUNT(*) AS ReadyRows FROM staging.Sales;',
    'SELECT COUNT(*) AS LegacyRows FROM staging.Sales;'
  )
  await writeFile(beforeDtsxPath, beforeDtsx, 'utf8')

  return {
    slnPath: join(rootDir, 'ContosoEtl.sln'),
    dtsxPath: join(salesDir, 'LoadSales.dtsx'),
    beforeDtsxPath,
    ispacPath: join(salesDir, 'bin', 'Development', 'SalesEtl.ispac')
  }
}

async function scaffoldSecondarySolution(rootDir) {
  const opsDir = join(rootDir, 'OpsEtl')
  await mkdir(opsDir, { recursive: true })
  const sln = [
    'Microsoft Visual Studio Solution File, Format Version 12.00',
    '# Visual Studio Version 17',
    'Project("{C9674DCB-5085-4A16-B785-4C70DD1589BD}") = "OpsEtl", "OpsEtl\\OpsEtl.dtproj", "{D2222222-2222-4222-8222-222222222222}"',
    'EndProject',
    'Global',
    '\tGlobalSection(SolutionConfigurationPlatforms) = preSolution',
    '\t\tDevelopment|Default = Development|Default',
    '\tEndGlobalSection',
    'EndGlobal',
    ''
  ].join('\n')
  await writeFile(join(rootDir, 'NorthwindOps.sln'), sln, 'utf8')

  const dtproj = `<?xml version="1.0" encoding="utf-8"?>
<Project xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <DeploymentModel>Project</DeploymentModel>
  <ProductVersion>17.0.1000.7</ProductVersion>
  <SchemaVersion>9.0.1.0</SchemaVersion>
  <ProjectGuid>{D2222222-2222-4222-8222-222222222222}</ProjectGuid>
  <Configurations>
    <Configuration>
      <Name>Development</Name>
      <Options>
        <TargetServerVersion>SQLServer2022</TargetServerVersion>
        <ProtectionLevel>DontSaveSensitive</ProtectionLevel>
      </Options>
    </Configuration>
  </Configurations>
  <DeploymentModelSpecificContent>
    <Manifest>
      <SSIS:Project SSIS:ProtectionLevel="DontSaveSensitive" xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
        <SSIS:Properties>
          <SSIS:Property SSIS:Name="ID">{D2222222-2222-4222-8222-222222222222}</SSIS:Property>
          <SSIS:Property SSIS:Name="Name">OpsEtl</SSIS:Property>
          <SSIS:Property SSIS:Name="TargetServerVersion">160</SSIS:Property>
          <SSIS:Property SSIS:Name="FormatVersion">1</SSIS:Property>
        </SSIS:Properties>
        <SSIS:Packages>
          <SSIS:Package SSIS:Name="RefreshOps.dtsx" SSIS:EntryPoint="1" />
        </SSIS:Packages>
        <SSIS:ConnectionManagers />
      </SSIS:Project>
    </Manifest>
  </DeploymentModelSpecificContent>
</Project>
`
  await writeFile(join(opsDir, 'OpsEtl.dtproj'), dtproj, 'utf8')

  const dtsx = `<?xml version="1.0"?>
<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
  DTS:refId="Package"
  DTS:CreationName="Microsoft.Package"
  DTS:DTSID="{E2222222-2222-4222-8222-222222222222}"
  DTS:ExecutableType="Microsoft.Package"
  DTS:ObjectName="RefreshOps">
  <DTS:Executables>
    <DTS:Executable
      DTS:refId="Package\\Prepare Ops"
      DTS:CreationName="Microsoft.ExecuteSQLTask"
      DTS:DTSID="{E2222222-2222-4222-8222-222222222223}"
      DTS:ExecutableType="Microsoft.ExecuteSQLTask"
      DTS:ObjectName="Prepare Ops" />
  </DTS:Executables>
</DTS:Executable>
`
  await writeFile(join(opsDir, 'RefreshOps.dtsx'), dtsx, 'utf8')
  return { slnPath: join(rootDir, 'NorthwindOps.sln'), dtsxPath: join(opsDir, 'RefreshOps.dtsx') }
}

const env = {
  ...process.env,
  VARIA_SMOKE_TEST: '1',
  VARIA_TEST_USER_DATA: profile,
  VARIA_TEST_SAFE_STORAGE: 'test',
  VARIA_TEST_HOT_EXIT: '1'
}
delete env.ELECTRON_RUN_AS_NODE
const launchOptions = { args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 }

let application
let page
const failures = []
const watchdog = setTimeout(() => {
  console.error('SSIS Studio smoke suite exceeded its time limit.')
  application?.process()?.kill()
  process.exitCode = 1
}, 240000)

try {
  const fixture = await scaffoldMultiProjectSolution(workspaceDir)
  const secondaryFixture = await scaffoldSecondarySolution(join(workspaceDir, 'secondary'))
  let dtsxBeforeBuild = await readFile(fixture.dtsxPath, 'utf8')
  // SSIS still supports ordinary panel groups in a single auxiliary window. Load one through its own layout manager.
  const auxiliaryLayout = {
    grid: { width: 1200, height: 800, orientation: 'HORIZONTAL', root: { type: 'branch', size: 800, data: [
      { type: 'leaf', size: 280, data: { id: '2', views: ['solutionExplorer'], activeView: 'solutionExplorer' } },
      { type: 'leaf', size: 920, data: { id: '1', views: ['editor'], activeView: 'editor' } }
    ] } },
    panels: { editor: { id: 'editor' }, solutionExplorer: { id: 'solutionExplorer' } },
    activeGroup: '1',
    windows: [{ id: crypto.randomUUID(), panes: ['variables', 'search'], active: 'variables', bounds: { x: 60, y: 60, width: 720, height: 520 } }]
  }
  await writeFile(join(profile, 'ssis-layouts.json'), JSON.stringify({
    version: 1, current: null, saved: [{ id: crypto.randomUUID(), name: 'Tools window', layout: auxiliaryLayout }]
  }))

  const launchAtSize = async () => {
    application = await electron.launch(launchOptions)
    page = await application.firstWindow()
    page.setDefaultTimeout(15000)
    page.on('pageerror', error => failures.push(error.message))
    await expect(backendReady(page)).toHaveText('Ready', { timeout: 30000 })
    await resizeContent(application, page, 1600, 1000)
  }
  // UI-616: Quit from the empty Start Page. Its automatically saved layout must still reveal Properties on first open.
  await launchAtSize()
  await page.getByRole('tablist', { name: 'Workspace Switcher' }).getByRole('tab', { name: 'SSIS Studio' }).click()
  await expect(page.getByRole('main', { name: 'SSIS Studio Start Page' })).toBeVisible()
  await expect(ssisPane(page, 'properties')).toBeHidden()
  const exitedEmpty = new Promise(done => application.process().once('exit', done))
  await application.evaluate(({ app }) => { setImmediate(() => app.quit()) })
  await exitedEmpty
  application = null
  expect(JSON.parse(await readFile(join(profile, 'ssis-layouts.json'), 'utf8')).current).not.toBeNull()

  await launchAtSize()
  await page.getByRole('tablist', { name: 'Workspace Switcher' }).getByRole('tab', { name: /SQL Workbench/ }).click()
  await expectEditorShown(page)

  // Mock Electron's native open dialog in main so opening our scaffolded multi-project .sln is deterministic.
  await application.evaluate(({ dialog }, slnPath) => {
    globalThis.__ssisOpenQueue = [slnPath]
    dialog.showOpenDialog = async () => {
      const next = globalThis.__ssisOpenQueue.shift()
      return next ? { canceled: false, filePaths: [next] } : { canceled: true, filePaths: [] }
    }
    // Main's questions (trust a folder, overwrite a changed file) answer from a queue of button names, else Cancel.
    globalThis.__ssisQuestions = { answers: [], asked: [] }
    dialog.showMessageBox = async (_window, options) => {
      const { answers, asked } = globalThis.__ssisQuestions
      asked.push(options.message)
      const button = options.buttons.indexOf(answers.shift())
      return { response: button >= 0 ? button : options.cancelId ?? 0, checkboxChecked: false }
    }
  }, fixture.slnPath)
  const answerNext = button => application.evaluate((_e, name) => { globalThis.__ssisQuestions.answers.push(name) }, button)
  const questionsAsked = () => application.evaluate(() => globalThis.__ssisQuestions.asked.splice(0))

  // 1. Lossless Workspace Switching (SQL Workbench <-> SSIS Studio) & Empty Start Surface.
  await editorSurface(page).first().click()
  await page.keyboard.insertText('SsisSwitchCheck')
  await expect.poll(() => editorText(page)).toContain('SsisSwitchCheck')

  const switcher = page.getByRole('tablist', { name: 'Workspace Switcher' })
  const ssisTab = switcher.getByRole('tab', { name: 'SSIS Studio' }), sqlTab = switcher.getByRole('tab', { name: /SQL Workbench/ })
  const places = async () => {
    const connect = titleBar(page).getByRole('button', { name: /^Connect/ })
    return Promise.all([sqlTab, ssisTab, searchBox(page), connect].map(async item => { const { x, width } = await item.boundingBox(); return [Math.round(x), Math.round(width)] }))
  }
  // The first switch by keyboard puts the focus in SSIS Studio, and what the title bar holds stays where it was.
  const sqlPlaces = await places()
  // A menu drawn in the page's body goes with its workspace: a switch by key presses nothing outside it.
  await queryPlanButton(page).click()
  await expect(queryPlanMenu(page)).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Shift+W')
  await expect(queryPlanMenu(page)).toHaveCount(0)
  await expect(ssisTab).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('New SSIS Project')
  expect(await places()).toEqual(sqlPlaces)
  // The arrow keys stay on the switcher, whichever workspace they show.
  await ssisTab.focus()
  await page.keyboard.press('ArrowLeft')
  await expect(sqlTab).toHaveAttribute('aria-selected', 'true')
  await expect(sqlTab).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(ssisTab).toHaveAttribute('aria-selected', 'true')
  await expect(ssisTab).toBeFocused()
  const startPage = page.getByRole('main', { name: 'SSIS Studio Start Page' })
  await expect(startPage).toBeVisible()
  // Reset here would mask a failed automatic reveal.
  const nativeLayout = id => application.evaluate(({ Menu }, id) => Menu.getApplicationMenu().getMenuItemById(id).click(), id)
  await expect(ssisPane(page, 'properties')).toBeHidden()
  await expect.poll(async () => (await ssisPane(page, 'editor').boundingBox()).width).toBeGreaterThan(800)
  await expect(startPage.getByRole('button', { name: /Open Solution \/ Project/ })).toBeVisible()
  await expect(startPage.getByRole('button', { name: /New SSIS Project/ })).toBeVisible()
  await expect(startPage.getByRole('button', { name: /Import from SSISDB/ })).toBeVisible()
  await expect(startPage.getByRole('button', { name: /Open Standalone \.dtsx/ })).toBeVisible()

  // Size just the docked page, keeping the wide window unchanged as when resizing Solution Explorer.
  const startActions = startPage.getByRole('region', { name: 'Get started actions' }).getByRole('button')
  for (const [width, columns] of [[396, 1], [620, 2], [1000, 4]]) {
    await startPage.evaluate((node, limit) => { node.style.width = limit + 'px' }, width)
    const layout = await startActions.evaluateAll(cards => ({
      columns: new Set(cards.map(card => card.offsetLeft)).size,
      overflow: cards.some(card => card.scrollWidth > card.clientWidth || card.scrollHeight > card.clientHeight)
    }))
    expect(layout).toEqual({ columns, overflow: false })
  }
  await startPage.evaluate(node => { node.style.removeProperty('width') })

  // Switch back to SQL Workbench and verify the query text survived losslessly, then undo atomic insert so close exits cleanly.
  await switcher.getByRole('tab', { name: /SQL Workbench/ }).click()
  await expect.poll(() => editorText(page)).toContain('SsisSwitchCheck')
  await editorSurface(page).first().click()
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(() => editorText(page)).not.toContain('SsisSwitchCheck')
  await switcher.getByRole('tab', { name: 'SSIS Studio' }).click()
  await expect(startPage).toBeVisible()
  console.log('SSIS Studio smoke [1/12]: Empty Start Surface & lossless workspace switching verified.')

  // 2. Open Multi-Project .sln, Load/Unload, safeStorage Unlock & Vault, and Workspace Trust toggle.
  await startPage.getByRole('button', { name: /Open Solution \/ Project/ }).click()
  const overview = page.getByRole('main', { name: 'SSIS Solution Overview' })
  await expect(overview).toBeVisible({ timeout: 20_000 })
  await expect(ssisPane(page, 'properties')).toBeVisible()
  expect((await ssisPane(page, 'properties').boundingBox()).x).toBeGreaterThan((await ssisPane(page, 'editor').boundingBox()).x)
  await expect(overview.getByRole('heading', { level: 1 })).toHaveText('ContosoEtl')
  await expect.poll(() => overview.evaluate(element => element.contains(element.ownerDocument.activeElement))).toBe(true)
  // Restricted Mode by default + non-blocking locked encrypted project beside loaded Clean-Git project.
  // UI-559 (#1787 Option A): Trust Folder lives in Overview's Workspace trust tile and status bar, with no in-flow TrustBanner above Solution Explorer.
  const trustTile = overview.getByRole('region', { name: 'Solution summary' })
  await expect(trustTile.getByText('Restricted', { exact: true })).toBeVisible()
  await expect(trustTile.getByRole('button', { name: 'Trust folder', exact: true })).toBeEnabled()
  await expect(page.getByRole('region', { name: 'Workspace trust notice' })).toHaveCount(0)
  const salesCard = overview.locator('article').filter({ hasText: 'SalesEtl' }).first()
  const favorite = overview.getByRole('button', { name: 'Favorite', exact: true })
  const appearanceButton = overview.getByRole('button', { name: 'Color & Alias…', exact: true })
  const appearanceLeft = (await appearanceButton.boundingBox()).x
  await favorite.click()
  await expect(favorite).toHaveAttribute('aria-pressed', 'true')
  await expect(favorite).toBeEnabled()
  expect((await appearanceButton.boundingBox()).x).toBe(appearanceLeft)
  await favorite.click()
  await expect(favorite).toHaveAttribute('aria-pressed', 'false')
  await expect(favorite).toBeEnabled()
  // Zoomed in, the solution's name and the host give way in the status bar, not the notification bell after them.
  await resizeContent(application, page, 1024, 700)
  const zoom = level => application.evaluate(({ BrowserWindow }, level) => BrowserWindow.getAllWindows()[0].webContents.setZoomLevel(level), level)
  const restricted = statusBar(page).getByRole('button', { name: /Restricted Mode/ })
  await expect(restricted).toHaveCSS('border-top-left-radius', '0px')
  await expect(restricted).toHaveCSS('border-bottom-left-radius', '0px')
  const solutionPanel = page.getByRole('complementary', { name: 'Solution Explorer', exact: true })
  const solutionFilter = solutionPanel.getByRole('searchbox', { name: 'Filter Solution Items', exact: true }), solutionTools = solutionPanel.getByRole('toolbar', { name: 'Solution Explorer actions', exact: true })
  for (const [level, most] of [[2, 720], [4, 520], [5, 420]]) {
    await zoom(level)
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThan(most)
    await expect.poll(async () => {
      const [bar, bell] = await Promise.all([statusBar(page), statusBell(page)].map(item => item.boundingBox()))
      return Math.max(0, Math.round(bell.x + bell.width - bar.x - bar.width))
    }).toBe(0)
    await expect(restricted).toBeVisible()
    // A squeezed panel cuts its title short before the buttons beside it.
    expect(await page.getByRole('toolbar', { name: 'Properties toolbar', exact: true }).getByText('Properties', { exact: true }).evaluate(title => {
      const bar = title.closest('[role="toolbar"]'), { left, width } = title.getBoundingClientRect()
      return left + (getComputedStyle(title).overflowX === 'visible' ? title.scrollWidth : width) <= bar.querySelector('button').getBoundingClientRect().left
    })).toBe(true)
    // Solution Explorer's search box keeps room for text, clear of the buttons after it, and they stay inside the panel.
    const [box, tools, panel, ...buttons] = await Promise.all([solutionFilter, solutionTools, solutionPanel, ...await solutionTools.getByRole('button').all()].map(item => item.boundingBox()))
    expect(box.width).toBeGreaterThanOrEqual(36)
    expect(box.x + box.width <= tools.x || box.y + box.height <= tools.y).toBe(true)
    expect(Math.max(...buttons.map(button => button.x + button.width))).toBeLessThanOrEqual(panel.x + panel.width)
  }
  await zoom(0)
  await resizeContent(application, page, 1600, 1000)
  const encCard = overview.locator('article').filter({ hasText: 'project-sensitive-aes256' }).first()
  await expect(salesCard.getByText('Loaded', { exact: true })).toBeVisible()
  await expect(encCard.getByText('Locked', { exact: true })).toBeVisible()

  // Load / Unload project toggle.
  await salesCard.getByRole('button', { name: 'Unload', exact: true }).click()
  await expect(salesCard.getByText('Unloaded', { exact: true })).toBeVisible()
  // At any width the page can have, a card names its project and keeps its badges inside. The version is the first to give way.
  for (const width of [360, 470, 640, 800]) {
    await overview.evaluate((node, limit) => { node.style.width = limit + 'px' }, width)
    const cards = await overview.locator('article').evaluateAll(items => items.map(card => {
      const name = card.querySelector('strong'), top = name.parentElement.parentElement, edge = card.getBoundingClientRect().right, cut = name.scrollWidth > name.clientWidth
      const version = top.lastElementChild.getBoundingClientRect(), row = top.getBoundingClientRect()
      return {
        name: cut ? name.clientWidth : 70, outside: [...name.parentElement.children, top.lastElementChild].filter(item => item.getBoundingClientRect().right > edge).length,
        cutForVersion: cut && version.top < row.bottom
      }
    }))
    for (const card of cards) {
      expect(card.name, `project name at ${width} px`).toBeGreaterThanOrEqual(70)
      expect(card.outside, `badges at ${width} px`).toBe(0)
      expect(card.cutForVersion, `project name cut beside the version at ${width} px`).toBe(false)
    }
  }
  await overview.evaluate(node => { node.style.removeProperty('width') })
  await salesCard.getByRole('button', { name: 'Load Project', exact: true }).click()
  await expect(salesCard.getByText('Loaded', { exact: true })).toBeVisible()

  // Non-blocking safeStorage Unlock & Vault verification (VARIA_TEST_SAFE_STORAGE=test).
  await encCard.getByRole('button', { name: /Unlock Project/ }).click()
  const unlockWin = await dialogWindow(application, 'Unlock Encrypted SSIS Project')
  const unlockDialog = unlockWin.getByRole('dialog', { name: 'Unlock Encrypted SSIS Project' })
  await expect(unlockDialog).toBeVisible()
  const unlockPassword = unlockDialog.getByLabel('Project Password', { exact: true })
  // A rejected password keeps the focus and is selected, so typing replaces it.
  await unlockPassword.fill(`not-${fixturePassword}`)
  await unlockPassword.press('Enter')
  await expect(unlockDialog.getByRole('alert')).toContainText('That password did not unlock the project.', { timeout: 15_000 })
  await expect(unlockPassword).toBeFocused()
  expect(await unlockPassword.evaluate(input => [input.selectionStart, input.selectionEnd === input.value.length])).toEqual([0, true])
  await unlockPassword.fill(fixturePassword)
  const rememberBox = unlockDialog.getByRole('checkbox', { name: /Remember in Varia encrypted storage/ })
  await expect(rememberBox).toBeChecked()
  await clickToClose(unlockDialog.getByRole('button', { name: 'Unlock Project', exact: true }))
  await dialogClosed(unlockWin, 'Unlock Encrypted SSIS Project')
  await expect(encCard.getByText('Vault', { exact: true })).toBeVisible({ timeout: 15_000 })

  // Verify Saved Passwords Vault OS DialogWindow lists the vaulted project and never wrote plaintext to disk.
  await overview.getByRole('button', { name: 'Saved Passwords', exact: true }).click()
  const vaultWin = await dialogWindow(application, 'Saved SSIS Project Passwords')
  const vaultDialog = vaultWin.getByRole('dialog', { name: 'Saved SSIS Project Passwords' })
  await expect(vaultDialog.getByRole('list', { name: 'Saved project passwords' })).toContainText('project-sensitive-aes256')
  const vaultFileText = await readFile(join(profile, 'ssis-project-passwords.json'), 'utf8')
  expect(vaultFileText).not.toContain(fixturePassword)
  await clickToClose(vaultDialog.getByRole('button', { name: 'Close', exact: true }))
  await dialogClosed(vaultWin, 'Saved SSIS Project Passwords')

  // Verify SSIS Cross-Platform Plugins modal in Restricted Mode before trusting the folder.
  await overview.getByRole('button', { name: 'Plugins…', exact: true }).click()
  const restrictedPluginsWin = await dialogWindow(application, 'SSIS Cross-Platform Plugins')
  restrictedPluginsWin.setDefaultTimeout(15000)
  const restrictedPluginsDialog = restrictedPluginsWin.getByRole('dialog', { name: 'SSIS Cross-Platform Plugins' })
  await expect(restrictedPluginsDialog).toBeVisible({ timeout: 15_000 })
  await expect(restrictedPluginsDialog.getByText(/Restricted Mode — plugin execution/)).toBeVisible({ timeout: 15_000 })
  await expect(restrictedPluginsDialog.getByRole('button', { name: 'Install Bundle…', exact: true })).toBeDisabled({ timeout: 15_000 })
  await clickToClose(restrictedPluginsDialog.getByRole('button', { name: 'Close', exact: true }))
  await dialogClosed(restrictedPluginsWin, 'SSIS Cross-Platform Plugins')

  // Workspace Trust toggle: Restricted Mode -> Trusted via Overview's Workspace trust tile, after main has asked.
  await answerNext('Trust Folder')
  await trustTile.getByRole('button', { name: 'Trust folder', exact: true }).click()
  await expect(trustTile.getByText('Trusted', { exact: true })).toBeVisible()
  await expect(trustTile.getByRole('button', { name: 'Trust folder', exact: true })).toBeDisabled()
  expect((await questionsAsked()).join()).toMatch(/Do you trust the files/)

  // Verify SSIS Cross-Platform Plugins modal in Trusted Mode (Install enabled, no Restricted Mode banner).
  await overview.getByRole('button', { name: 'Plugins…', exact: true }).click()
  const trustedPluginsWin = await dialogWindow(application, 'SSIS Cross-Platform Plugins')
  trustedPluginsWin.setDefaultTimeout(15000)
  const trustedPluginsDialog = trustedPluginsWin.getByRole('dialog', { name: 'SSIS Cross-Platform Plugins' })
  await expect(trustedPluginsDialog).toBeVisible({ timeout: 15_000 })
  await expect(trustedPluginsDialog.getByText(/Restricted Mode — plugin execution/)).toHaveCount(0, { timeout: 15_000 })
  await expect(trustedPluginsDialog.getByRole('button', { name: 'Install Bundle…', exact: true })).toBeEnabled({ timeout: 15_000 })
  await clickToClose(trustedPluginsDialog.getByRole('button', { name: 'Close', exact: true }))
  await dialogClosed(trustedPluginsWin, 'SSIS Cross-Platform Plugins')

  // Verify Remote Execution Hosts modal (Direct mTLS & Hardened OS-ssh Loopback Tunnel pairing UI).
  await overview.getByRole('button', { name: 'Remote Execution Hosts…', exact: true }).click()
  const remoteHostsWin = await dialogWindow(application, 'SSIS Remote Execution Hosts')
  remoteHostsWin.setDefaultTimeout(15000)
  const remoteHostsDialog = remoteHostsWin.getByRole('dialog', { name: 'SSIS Remote Execution Hosts' })
  await expect(remoteHostsDialog).toBeVisible({ timeout: 15_000 })
  const footerHeight = await expectDialogFooter(remoteHostsDialog)
  await expect(remoteHostsDialog.getByRole('tab', { name: /^Paired Hosts \d+$/ })).toBeVisible({ timeout: 15_000 })
  await remoteHostsDialog.getByRole('tab', { name: 'Pair New Host', exact: true }).click()
  await expect(remoteHostsDialog.getByRole('radio', { name: /Direct mTLS/ })).toBeVisible({ timeout: 15_000 })
  await expect(remoteHostsDialog.getByRole('radio', { name: /Hardened OS-ssh Loopback Tunnel/ })).toBeVisible({ timeout: 15_000 })
  await clickToClose(remoteHostsDialog.getByRole('button', { name: 'Close', exact: true }))
  await dialogClosed(remoteHostsWin, 'SSIS Remote Execution Hosts')

  // Verify lexicographical ordering in Solution Explorer and SSIS Packages folder context menu CRUD.
  const explorerTree = page.getByRole('tree', { name: 'Solution Explorer tree' })
  await expect.poll(async () => {
    const titles = await explorerTree.locator('[data-ssis-node-kind="project"]').evaluateAll(
      els => els.map(el => (el.getAttribute('title') ?? '').split(' ')[0])
    )
    return titles
  }).toEqual(['project-sensitive-aes256', 'SalesEtl'])
  await expect(explorerTree.locator('[data-ssis-node-kind="project"]').first()).toHaveCSS('font-size', '13px')
  const salesPkgFolder = explorerTree.locator('[data-ssis-node-kind="folder"][data-ssis-folder-kind="packages"]').last()
  await expect(salesPkgFolder).toBeVisible()
  if ((await salesPkgFolder.getAttribute('aria-expanded')) !== 'true') {
    await salesPkgFolder.click()
  }
  await expect.poll(async () => {
    const rels = await explorerTree.locator('[data-ssis-node-kind="package"]').evaluateAll(
      els => els.map(el => el.getAttribute('data-ssis-relative-path') ?? '')
    )
    return rels.filter(name => name === 'CrossPlatformDemo.dtsx' || name === 'LoadSales.dtsx')
  }).toEqual(['CrossPlatformDemo.dtsx', 'LoadSales.dtsx'])

  // Row buttons take no width at rest: names use the whole row, and the tree never scrolls sideways. A button taller than its row would lose its focus ring's edges.
  const treeRows = await ssisTreeFit(explorerTree)
  expect({ overflow: treeRows.overflow, out: treeRows.out }).toEqual({ overflow: 0, out: [] })
  expect(treeRows.cut.filter(name => name !== 'project-sensitive-aes256')).toEqual([])

  // Right-click SSIS Packages folder to verify SSDT context menu & capture live screenshot.
  await salesPkgFolder.click({ button: 'right' })
  const ctxMenu = page.getByRole('menu', { name: 'SSIS Solution Explorer' })
  await expect(ctxMenu).toBeVisible()
  await expect(ctxMenu.getByRole('menuitem', { name: /New SSIS Package/ })).toBeVisible()
  await expect(ctxMenu.getByRole('menuitem', { name: /Add Existing Package/ })).toBeVisible()
  await expect(ctxMenu.getByRole('menuitem', { name: /Import from SSISDB/ })).toBeVisible()
  await expect(ctxMenu.getByRole('menuitem', { name: 'Refresh', exact: true })).toBeVisible()
  await expect(ctxMenu.getByRole('menuitem', { name: 'Git Diff…', exact: true })).toBeVisible()

  // Create a new package via context menu, verify alphabetical placement, then delete it via package context menu.
  await ctxMenu.getByRole('menuitem', { name: /New SSIS Package/ }).click()
  const pkgModal = page.getByRole('dialog', { name: 'New SSIS Package' })
  await expect(pkgModal).toBeVisible()
  await pkgModal.getByLabel('Package Name', { exact: true }).fill('AlphaSmokePkg')
  await pkgModal.getByRole('button', { name: 'Create Package', exact: true }).click()
  await expect(pkgModal).toBeHidden({ timeout: 15_000 })
  const alphaRow = explorerTree.getByRole('treeitem', { name: /AlphaSmokePkg\.dtsx/ }).first()
  await expect(alphaRow).toBeVisible({ timeout: 15_000 })
  await alphaRow.click({ button: 'right' })
  const pkgMenu = page.getByRole('menu', { name: 'SSIS Solution Explorer' })
  await expect(pkgMenu.getByRole('menuitem', { name: /Rename/ })).toBeVisible()
  await expect(pkgMenu.getByRole('menuitem', { name: /Duplicate/ })).toBeVisible()
  await pkgMenu.getByRole('menuitem', { name: /Delete/ }).click()
  const delDialog = page.getByRole('dialog', { name: 'Delete SSIS Package' })
  await expect(delDialog).toBeVisible()
  await delDialog.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(delDialog).toBeHidden({ timeout: 15_000 })
  await expect(explorerTree.getByRole('treeitem', { name: /AlphaSmokePkg\.dtsx/ })).toHaveCount(0, { timeout: 15_000 })
  await expect(overview).toBeVisible()

  console.log('SSIS Studio smoke [2/12]: Multi-project .sln, sorting (#6), Packages context menu CRUD (#9), Vault, Trust, Plugins & Remote Hosts verified.')

  // 3. Project.params (masked sensitive param), Scoped Package Variables, and live SSIS Expression Editor eval.
  await salesCard.getByRole('button', { name: 'Project.params', exact: true }).click()
  const paramsGrid = page.getByRole('table', { name: 'Project Parameters grid' })
  await expect(paramsGrid).toBeVisible()
  await expect(paramsGrid.getByLabel('Parameter Name BatchName')).toHaveValue('BatchName')
  await expect(paramsGrid.getByLabel('Parameter Name ApiToken')).toHaveValue('ApiToken')
  await expect(paramsGrid.getByText('Has value, not saved to file', { exact: true })).toBeVisible()
  expect(await paramsGrid.textContent()).not.toContain('SUPER_SECRET_NEVER_EXPOSE_98765')
  // Verify Design Value input expands well past legacy 122px cap on wide 1600x1000 viewport and secret editor buttons stay contained inside their cell.
  const batchValBox = await paramsGrid.getByLabel('Value for BatchName').boundingBox()
  expect(batchValBox && batchValBox.width >= 220).toBe(true)
  await paramsGrid.getByRole('button', { name: 'Replace', exact: true }).click()
  const secretSetBtn = paramsGrid.getByRole('button', { name: 'Set', exact: true })
  const secretCancelBtn = paramsGrid.getByRole('button', { name: 'Cancel', exact: true })
  await expect(secretSetBtn).toBeVisible()
  await expect(secretCancelBtn).toBeVisible()
  const secretContained = await secretCancelBtn.evaluate(btn => {
    const td = btn.closest('td')
    if (!td) return false
    const tdRect = td.getBoundingClientRect()
    const btnRect = btn.getBoundingClientRect()
    return btnRect.right <= tdRect.right + 1 && btnRect.left >= tdRect.left - 1
  })
  expect(secretContained).toBe(true)
  await secretCancelBtn.click()
  // However narrow its pane, the bar holds what it shows and More Actions, until it wraps and shows everything.
  const paramsBar = page.getByRole('toolbar', { name: 'Project Parameters toolbar' })
  const checkSaveGap = async button => {
    await expect(button).toBeVisible()
    const excess = await button.evaluate(node => {
      const icon = node.firstElementChild, label = icon.nextElementSibling.firstElementChild
      return label.getBoundingClientRect().left - icon.getBoundingClientRect().right - parseFloat(getComputedStyle(node).columnGap)
    })
    expect(Math.abs(excess)).toBeLessThanOrEqual(1)
  }
  await checkSaveGap(paramsBar.getByRole('button', { name: 'Saved', exact: true }))
  const barsFitAt = async (pane, bars, width) => {
    await pane.evaluate((node, limit) => { node.style.flex = 'none'; node.style.width = limit + 'px' }, width)
    for (const bar of bars) await expect.poll(() => toolbarReach(bar), { message: `${await bar.getAttribute('aria-label')} at ${width} px` }).toEqual({ overflow: 0, covered: [] })
  }
  const freePane = pane => pane.evaluate(node => { node.style.removeProperty('flex'); node.style.removeProperty('width') })
  const paramsPane = page.getByRole('region', { name: /^Project Parameters — / })
  for (const width of [640, 639, 420]) {
    await barsFitAt(paramsPane, [paramsBar], width)
    await expect(paramsBar.getByRole('button', { name: 'More Actions', exact: true })).toBeInViewport({ ratio: 1 })
  }
  for (const width of [419, 243]) await barsFitAt(paramsPane, [paramsBar], width)
  await freePane(paramsPane)

  // Verify default right-dock Properties pane, Project.params Protection Level pill, and .dtproj edit/save/reload.
  const dismissNotifications = async targetPage => {
    const dismissButtons = targetPage.getByRole('button', { name: 'Dismiss notification', exact: true })
    while ((await dismissButtons.count()) > 0) {
      await dismissButtons.first().click()
    }
  }
  const propsPane = ssisPane(page, 'properties')
  await expect(propsPane).toBeVisible()
  const protectionPill = page.getByRole('button', { name: /Protection Level: DontSaveSensitive/ })
  await expect(protectionPill).toBeVisible()
  await protectionPill.click()
  const projDescInput = propsPane.getByRole('textbox', { name: 'Description', exact: true })
  await expect(projDescInput).toBeVisible({ timeout: 15_000 })
  await expect(propsPane.getByRole('combobox', { name: 'TargetServerVersion', exact: true })).toHaveValue('SQLServer2022')
  await expect(propsPane.getByRole('textbox', { name: 'TargetServerVersion', exact: true })).toHaveCount(0)
  if (process.env.VARIA_SSIS_PROPS_SCREENSHOT_DIR) {
    await dismissNotifications(page)
    await page.screenshot({ path: join(process.env.VARIA_SSIS_PROPS_SCREENSHOT_DIR, 'ssis-properties-project-dark.png') })
  }
  await projDescInput.fill('Updated SalesEtl project description')
  await projDescInput.press('Enter')
  const propsSaveBtn = propsPane.getByRole('button', { name: 'Save', exact: true })
  await expect(propsSaveBtn).toBeVisible()
  await expect(propsSaveBtn).toHaveAttribute('data-control-variant', 'secondary')
  await expect(propsPane.getByRole('button', { name: 'Revert', exact: true })).toBeEnabled()
  await propsSaveBtn.click()
  await expect(propsSaveBtn).toBeHidden({ timeout: 15_000 })
  expect(await readFile(join(workspaceDir, 'SalesEtl', 'SalesEtl.dtproj'), 'utf8')).toContain('Updated SalesEtl project description')

  // Verify F4 and Alt+Enter reopen the right-dock Properties pane after closing it.
  await propsPane.getByRole('button', { name: 'Close Properties', exact: true }).click()
  await expect(propsPane).toBeHidden()
  await page.keyboard.press('F4')
  await expect(propsPane).toBeVisible()
  await propsPane.getByRole('button', { name: 'Close Properties', exact: true }).click()
  await expect(propsPane).toBeHidden()
  await page.keyboard.press('Alt+Enter')
  await expect(propsPane).toBeVisible()

  // Return to the Solution Overview tab in shared WorkbenchEditorArea TabShelves and open Scoped Package Variables.
  const overviewTab = ssisDocumentTab(page, /Overview/).first()
  await overviewTab.click()
  await expect(overview).toBeVisible()
  await salesCard.getByRole('button', { name: 'Variables', exact: true }).click()
  const varsGrid = page.getByRole('table', { name: 'Scoped package variables grid' })
  await expect(varsGrid).toBeVisible()
  await expect(varsGrid.getByLabel('Variable Name BatchDate')).toHaveValue('BatchDate')
  await expect(varsGrid.getByLabel('Variable Name RowThreshold')).toHaveValue('RowThreshold')
  // The whole bar fits and Add Variable, the pane's main action, is always in it.
  const varsBar = page.getByRole('toolbar', { name: 'Package Variables toolbar' })
  for (const width of [1440, 1200]) {
    await resizeContent(application, page, width, 900)
    await expect.poll(async () => ({ width, ...await toolbarReach(varsBar) }), { timeout: 15_000 }).toEqual({ width, overflow: 0, covered: [] })
    await expect(varsBar.getByRole('button', { name: 'Add Variable', exact: true })).toBeInViewport({ ratio: 1 })
  }
  await resizeContent(application, page, 1600, 1000)
  // Properties took the width the window got back; the editor needs it for the widths below.
  await nativeLayout('layout.reset')
  await salesCard.getByRole('button', { name: 'Variables', exact: true }).click()
  await expect(varsGrid).toBeVisible()
  await expect.poll(async () => (await ssisPane(page, 'editor').boundingBox()).width).toBeGreaterThan(800)
  // The pane always names its package and keeps the count. Only an outer tab takes over the heading.
  const varsPane = page.getByRole('region', { name: /^Package Variables — / })
  const variablesHeading = bar => bar.getByText(/^(?:Package )?Variables$/)
  const varsBarAt = async (width, tabbed = false) => {
    await varsPane.evaluate((node, limit) => { node.style.width = limit + 'px' }, width)
    await expect(variablesHeading(varsBar), `pane title at ${width} px`).toBeVisible({ visible: !tabbed })
    await expect(varsBar.getByText('2', { exact: true }), `variable count at ${width} px`).toBeVisible()
    const name = varsBar.getByText('LoadSales.dtsx', { exact: true })
    await expect(name, `package name at ${width} px`).toBeVisible()
    await expect(name).toHaveAttribute('title', 'LoadSales.dtsx')
    await expect.poll(async () => (await toolbarReach(varsBar)).overflow, { message: `Variables toolbar at ${width} px` }).toBe(0)
    // Wider probes can extend past the dock itself. At side-dock widths nothing should cover a button.
    if (width <= 415) expect((await toolbarReach(varsBar)).covered, `out of reach at ${width} px`).toEqual([])
    if (width === 332) expect(await name.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
    if (width === 360 && !tabbed) await expect(name).toHaveCSS('text-overflow', 'ellipsis')
    return toolbarEdges(varsBar)
  }
  const overviewVarsBar = [], varsBarWidths = [960, 930, 830, 800, 700, 660, 630, 540, 520, 480, 415, 360, 332, 260, 200]
  for (const width of varsBarWidths) overviewVarsBar.push(await varsBarAt(width))
  await varsPane.evaluate(node => { node.style.width = '830px' })
  // The width it has in a default window: the grid's last column, Delete, needs no scrolling.
  await expect.poll(() => varsGrid.evaluate(node => node.parentElement.scrollWidth - node.parentElement.clientWidth)).toBe(0)
  // A wrong value, its refused save and the next key leave the grid as it is: no wider, and the field where it was.
  const threshold = varsGrid.getByLabel('Value for RowThreshold', { exact: true })
  const varsLayout = async () => ({ y: (await threshold.boundingBox()).y, overflow: await varsGrid.evaluate(node => node.parentElement.scrollWidth - node.parentElement.clientWidth) })
  const varsBefore = await varsLayout(), varsRefusal = toasts(page).filter({ hasText: 'Cannot save package variables' })
  await threshold.fill('abc')
  await expect(varsGrid.getByText('Value is not a valid Int32 (DT_I4).', { exact: true })).toBeVisible()
  expect(await varsLayout()).toEqual(varsBefore)
  await varsBar.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(varsRefusal).toBeVisible()
  await expect(threshold).toBeFocused()
  expect(await varsLayout()).toEqual(varsBefore)
  await threshold.press('End')
  await threshold.press('d')
  await expect(varsRefusal).toHaveCount(0)
  expect(await varsLayout()).toEqual(varsBefore)
  // The message about a name lies over the grid while the name has the focus.
  await varsGrid.getByLabel('Variable Name BatchDate', { exact: true }).fill('a::b')
  await expect(varsGrid.getByRole('alert')).toHaveText('Variable name cannot contain [ ] :: or control characters.')
  expect(await varsLayout()).toEqual(varsBefore)
  await varsGrid.getByLabel('Variable Name a::b', { exact: true }).fill('BatchDate')
  await expect(varsGrid.getByRole('alert')).toHaveCount(0)
  // In a pane two rows high the message moves nothing either, stays whole and leaves its field in sight, in the first row and in the last.
  for (let added = 0; added < 2; added++) await varsBar.getByRole('button', { name: 'Add Variable', exact: true }).click()
  const varsNames = varsGrid.getByLabel(/^Variable Name /)
  await expect(varsNames).toHaveCount(4)
  await varsGrid.evaluate(node => { Object.assign(node.parentElement.style, { flex: 'none', height: '91px' }) })
  const varsScroll = () => varsGrid.evaluate(node => ({ top: node.parentElement.scrollTop, height: node.parentElement.scrollHeight }))
  // How far the focused field is clear of the sticky header and of the lower edge.
  const varsRoom = () => varsGrid.evaluate(node => {
    const field = document.activeElement.getBoundingClientRect(), view = node.parentElement.getBoundingClientRect()
    return Math.min(field.top - node.querySelector('thead th').getBoundingClientRect().bottom, view.top + node.parentElement.clientHeight - field.bottom)
  })
  for (const name of [varsNames.first(), varsNames.last()]) {
    await name.focus()
    const before = await varsScroll(), old = await name.inputValue()
    await name.press('End')
    await name.press(']')
    await expect(varsGrid.getByRole('alert')).toBeInViewport({ ratio: 1 })
    expect(await varsScroll()).toEqual(before)
    expect(await varsRoom()).toBeGreaterThanOrEqual(-1)
    await name.fill(old)
    await expect(varsGrid.getByRole('alert')).toHaveCount(0)
  }
  // A refused drop-down that lies under the sticky header is brought out from there.
  await varsGrid.getByLabel('Data Type for BatchDate', { exact: true }).selectOption({ label: 'Boolean' })
  await varsGrid.evaluate(node => { node.parentElement.scrollTop = 28 })
  await varsBar.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(varsGrid.getByLabel('Value for BatchDate', { exact: true })).toBeFocused()
  await expect.poll(varsRoom).toBeGreaterThanOrEqual(-1)
  await varsGrid.getByLabel('Data Type for BatchDate', { exact: true }).selectOption({ label: 'String' })
  await expect(varsRefusal).toHaveCount(0)
  for (let left = 3; left >= 2; left--) {
    await varsGrid.getByRole('button', { name: /^Delete Variable / }).last().click()
    await expect(varsNames).toHaveCount(left)
  }
  await varsGrid.evaluate(node => { node.parentElement.removeAttribute('style') })
  // Refused behind another tab, the save has its field focused once the pane is in front, over the press on its tab.
  await nativeLayout('ssisWindow.search')
  await expect(threshold).toBeHidden()
  await nativeLayout('file.saveAll')
  await expect(varsRefusal).toBeVisible()
  await ssisPaneTab(page, 'variables').click()
  await expect(threshold).toBeFocused()
  await threshold.fill('500')
  await varsBar.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(varsBar.getByRole('button', { name: 'Saved', exact: true })).toBeVisible()
  // Narrower than its columns need, the grid scrolls instead of cutting a date or the text of a button.
  await varsPane.evaluate(node => { node.style.width = '540px' })
  await expect.poll(() => varsGrid.evaluate(node => node.parentElement.scrollWidth - node.parentElement.clientWidth)).toBeGreaterThan(200)
  for (const [name, text] of [['value', varsGrid.getByLabel('Value for BatchDate', { exact: true })], ['button', varsGrid.getByRole('button', { name: 'Add Expression for User::BatchDate' }).getByText('Add Expression', { exact: true })]]) {
    expect(await text.evaluate(node => node.scrollWidth - node.clientWidth), `cut from the ${name} of BatchDate`).toBeLessThanOrEqual(0)
  }
  await varsPane.evaluate(node => { node.style.removeProperty('width') })

  // Open Expression Editor OS DialogWindow and verify live SSIS expression evaluation.
  await varsGrid.getByRole('button', { name: 'Add Expression for User::BatchDate' }).click()
  const exprWin = await dialogWindow(application, 'SSIS Expression Editor')
  const exprDialog = exprWin.getByRole('dialog', { name: 'SSIS Expression Editor' })
  await expect(exprDialog).toBeVisible()
  if (exprWin !== page) await expect(exprWin).toHaveTitle(/^SSIS Expression Editor - User::BatchDate/)
  const exprInput = exprDialog.getByLabel('SSIS Expression Input', { exact: true })
  await exprInput.fill('"BATCH_" + (DT_WSTR, 10)@[User::RowThreshold]')
  await expect(exprDialog.getByRole('status')).toContainText('BATCH_500', { timeout: 15_000 })
  const exprInputTop = (await exprInput.boundingBox()).y
  expect(await expectDialogFooter(exprDialog)).toBe(footerHeight)
  const cancelExpression = exprDialog.getByRole('button', { name: 'Cancel', exact: true })
  await cancelExpression.focus()
  await cancelExpression.press('Enter')
  // The question replaces the footer's buttons. The form keeps its place and the safe answer takes focus.
  const keepExpression = exprDialog.getByRole('button', { name: 'Keep Editing', exact: true })
  await expect(keepExpression).toBeFocused()
  expect(await expectDialogFooter(exprDialog, { confirming: true })).toBe(footerHeight)
  expect((await exprInput.boundingBox()).y).toBe(exprInputTop)
  await keepExpression.click()
  await expect(cancelExpression).toBeFocused()
  await expect(exprInput).toHaveValue('"BATCH_" + (DT_WSTR, 10)@[User::RowThreshold]')
  expect(await expectDialogFooter(exprDialog)).toBe(footerHeight)
  await cancelExpression.click()
  await clickToClose(exprDialog.getByRole('button', { name: 'Discard & Close', exact: true }))
  await dialogClosed(exprWin, 'SSIS Expression Editor')
  console.log('SSIS Studio smoke [3/12]: Project.params masking, Scoped Variables & live Expression Editor verified.')

  // 4. Connection Managers Studio & ConnectionManagerEditor OS DialogWindow.
  const connTray = page.getByRole('region', { name: 'Connection Managers Tray' })
  await expect(connTray).toBeVisible()
  await expect(connTray.getByRole('button', { name: 'WarehouseSql', exact: true })).toBeVisible()
  await connTray.getByRole('button', { name: 'WarehouseSql', exact: true }).click()
  const cmWin = await dialogWindow(application, /Edit Connection Manager/)
  const cmDialog = cmWin.getByRole('dialog', { name: 'Edit Connection Manager - WarehouseSql', exact: true })
  await expect(cmDialog).toBeVisible()
  await expect(cmDialog.getByLabel('Name', { exact: true })).toHaveValue('WarehouseSql')
  await expect(cmDialog.getByLabel('Initial Catalog / Database', { exact: true })).toHaveValue('RetailDW')
  await clickToClose(cmDialog.getByRole('button', { name: 'Cancel', exact: true }))
  await dialogClosed(cmWin, /Edit Connection Manager/)
  // Verify collapsible ConnectionManagersTray (30 px collapsed bar hides tray body, expands cleanly).
  await connTray.getByRole('button', { name: 'Collapse Connection Managers Tray', exact: true }).click()
  await expect(connTray.getByRole('button', { name: 'WarehouseSql', exact: true })).toBeHidden()
  await expect.poll(async () => Math.round((await connTray.boundingBox())?.height ?? 0)).toBeLessThanOrEqual(34)
  await connTray.getByRole('button', { name: 'Expand Connection Managers Tray', exact: true }).click()
  await expect(connTray.getByRole('button', { name: 'WarehouseSql', exact: true })).toBeVisible()
  console.log('SSIS Studio smoke [4/12]: Connection Managers Studio, collapsible tray & OS DialogWindow verified.')

  // 5. PixiJS Control Flow Canvas, Data Flow Canvas, and Interactive Column Lineage Highlight.
  await overviewTab.click()
  await salesCard.getByRole('button', { name: 'Open LoadSales.dtsx', exact: true }).click()
  const cfCanvasHost = page.getByRole('application', { name: 'SSIS Control Flow Canvas' })
  await expect(cfCanvasHost).toBeVisible()
  await expect(cfCanvasHost).toBeFocused()
  const selectionBar = page.getByRole('region', { name: 'Selected item properties' })
  await page.keyboard.press('Alt+ArrowDown')
  await expect(selectionBar).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(selectionBar).toBeHidden()
  await expect.poll(async () => {
    const box = await cfCanvasHost.locator('canvas').first().boundingBox()
    return !!box && box.width > 100 && box.height > 100
  }, { timeout: 20_000 }).toBe(true)

  // Beside Find in Solution the pane's tab says what it is, so the bar names the package only.
  await expect(ssisPaneTab(page, 'variables').getByText('Variables', { exact: true })).toBeVisible()
  for (const width of [960, 830, 630, 480, 332, 200]) await varsBarAt(width, true)
  // Alone again it has no tab, and says so itself.
  await ssisPaneTab(page, 'search').click()
  await ssisClosePaneButton(page, 'search').click()
  await expect(ssisPaneTab(page, 'variables')).toBeHidden()
  for (const [index, width] of varsBarWidths.entries()) expect(await varsBarAt(width), `Variables toolbar at ${width} px`).toEqual(overviewVarsBar[index])
  await nativeLayout('ssisWindow.search')
  await ssisPaneTab(page, 'variables').click()
  await varsPane.evaluate(node => { node.style.removeProperty('width') })

  // Switch to Data Flow sub-tab and verify PixiJS Data Flow canvas, combined sub-tab toolbar, and on-demand Column Lineage trace (#1788 Option A).
  const designTabs = page.getByRole('tablist', { name: 'Package design surfaces' })
  await designTabs.getByRole('tab', { name: /Data Flow/ }).click()
  const designerBar = page.getByRole('toolbar', { name: 'LoadSales designer toolbar' }), designerBars = [designerBar, page.getByRole('toolbar', { name: 'Local SSIS execution controls' })]
  // Entering Data Flow leaves Properties in front and merges Data Flow actions into the shared sub-tab bar (no duplicate .ssis-df-bar / Save Data Flow).
  await expect(propsPane).toBeVisible()
  await expect(page.getByRole('toolbar', { name: 'Data Flow designer toolbar' })).toHaveCount(0)
  await expect(designerBar.locator('button').filter({ hasText: 'Refresh Metadata' })).toBeEnabled()
  await clickToolbarAction(designerBar, 'Toggle Column Lineage Panel')
  const lineageInspector = page.getByRole('complementary', { name: 'Column Lineage Inspector' })
  await expect(lineageInspector).toBeVisible()
  const grossAmount = lineageInspector.getByRole('region', { name: 'All pipeline columns' }).getByRole('button', { name: /GrossAmount/ }).first()
  await expect(grossAmount).toContainText('3 components')
  await grossAmount.click()
  const activeTrace = lineageInspector.getByRole('region', { name: 'Active Column Lineage trace' })
  await expect(activeTrace).toBeVisible()
  await expect(activeTrace).toContainText('3 components')
  await expect(activeTrace).toContainText('Src Sales')
  await expect(activeTrace).toContainText('Calc NetAmount')
  await expect(activeTrace).toContainText('Dst FactSales')
  // The same in the narrowest half of a split editor, for the bar of the traced column over the canvas too.
  const pkgPane = designerBar.locator('../..'), lineageBar = pkgPane.getByRole('status').filter({ hasText: 'GrossAmount' })
  await expect(lineageBar).toContainText('3 components')
  for (const width of [440, 340, 243, 208]) {
    await barsFitAt(pkgPane, [designerBar], width)
    await expect.poll(() => toolbarReach(lineageBar), { message: `Lineage bar at ${width} px` }).toEqual({ overflow: 0, covered: [] })
  }
  await expect(designerBar.getByRole('button', { name: 'More Actions', exact: true })).toBeInViewport({ ratio: 1 })
  await freePane(pkgPane)
  // The first edit moves nothing on the bar and folds nothing away, whether or not everything fits.
  const dfToolbox = page.getByRole('complementary', { name: 'SSIS Data Flow Toolbox', exact: true })
  const savePackage = designerBar.getByRole('button', { name: 'Save', exact: true })
  const dirtyDot = ssisDocumentTab(page, /LoadSales\.dtsx/).getByRole('img', { name: 'Unsaved changes', exact: true })
  const checkLiveFooter = async () => {
    const status = propsPane.getByRole('status').filter({ hasText: 'Unsaved changes in LoadSales.dtsx' })
    const shortcut = process.platform === 'darwin' ? '⌘S' : 'Ctrl+S'
    const hint = status.getByText(`· ${shortcut} to save`, { exact: true })
    await expect(hint).toBeInViewport({ ratio: 1 })
    expect(await hint.evaluate(node => node.scrollWidth <= node.clientWidth + 1 && node.getBoundingClientRect().right <= node.parentElement.getBoundingClientRect().right + 1)).toBe(true)
    await expect(propsSaveBtn).toHaveCount(0)
  }
  const edgesAt = async () => {
    const edges = []
    for (const width of [560, 640, 720]) {
      await barsFitAt(designerBar.locator('..'), [designerBar], width)
      edges.push(await toolbarEdges(designerBar))
    }
    return edges
  }
  await expect(savePackage).toBeDisabled()
  await expect(savePackage).toHaveAttribute('data-control-variant', 'secondary')
  const cleanEdges = await edgesAt()
  await dfToolbox.locator('[data-ssis-df-toolbox-kind="Sort"]').dblclick()
  await expect(savePackage).toBeEnabled()
  await expect(savePackage).not.toHaveAttribute('data-control-variant', 'secondary')
  await expect(designerBar).toContainText('Unsaved .dtsx')
  await expect.poll(edgesAt, { message: 'Combined Data Flow toolbar with unsaved changes' }).toEqual(cleanEdges)
  await ssisPaneTab(page, 'properties').click()
  await checkLiveFooter()
  await page.emulateMedia({ forcedColors: 'active' })
  await expect(dirtyDot).toHaveCSS('forced-color-adjust', 'none')
  await expect(dirtyDot).toBeVisible()
  await expect(savePackage).toBeVisible()
  await page.emulateMedia({ forcedColors: null })
  await ssisPaneTab(page, 'columnLineage').click()
  await clickToolbarAction(designerBar, 'Undo Data Flow')
  await expect(savePackage).toBeDisabled()
  await expect(dirtyDot).toHaveCount(0)

  // Compare text centres, since a label inside a row with a hint is shorter than a standalone label.
  const expectLabelRow = async (surface, ...labels) => {
    const centres = await Promise.all(labels.map(async label => {
      const text = surface.getByText(label, { exact: true })
      await expect(text).toBeVisible()
      const box = await text.boundingBox()
      return box.y + box.height / 2
    }))
    expect(Math.max(...centres) - Math.min(...centres), labels.join(', ')).toBeLessThanOrEqual(1)
  }
  const openScriptEditor = async (name, neighbour) => {
    const view = await dialogWindow(application, name)
    const dialog = view.getByRole('dialog', { name })
    await expectLabelRow(dialog, neighbour, 'Execution Tier')
    return dialog
  }
  await dfToolbox.locator('[data-ssis-df-toolbox-kind="ScriptComponent"]').dblclick()
  const chooser = page.getByRole('dialog', { name: /Select Script Component Type/ })
  await expectLabelRow(chooser.getByRole('radiogroup', { name: 'Script Component Role' }), 'Source', 'Transformation', 'Destination')
  await expectLabelRow(chooser, 'Component Name', 'Execution Tier')
  await chooser.getByRole('button', { name: 'Create & Configure…', exact: true }).click()
  const componentDialog = await openScriptEditor(/Script Component Editor/, 'Script Source')
  await clickToClose(componentDialog.getByRole('button', { name: 'Cancel', exact: true }))
  await dialogClosed(componentDialog.page(), /Script Component Editor/)
  await clickToolbarAction(designerBar, 'Undo Data Flow')
  await expect(savePackage).toBeDisabled()

  const rowsFitAt = async (toolbox, width) => {
    await toolbox.evaluate((node, limit) => { node.style.width = limit + 'px' }, width)
    // A double-click lower in the list can leave the first category scrolled behind the header.
    await toolbox.getByRole('list').evaluate(list => { list.scrollTop = 0 })
    await expect.poll(() => toolboxRowFaults(toolbox), { message: `${await toolbox.getAttribute('aria-label')} at ${width} px` }).toEqual([])
  }
  const dfToolboxWidth = await dfToolbox.evaluate(node => node.style.width)
  for (const width of [220, 199, 160]) await rowsFitAt(dfToolbox, width)
  await dfToolbox.evaluate((node, width) => { node.style.width = width }, dfToolboxWidth)
  await freePane(designerBar.locator('..'))
  await checkSaveGap(savePackage)
  const trayBar = connTray.getByRole('button', { name: /^(?:Collapse|Expand) Connection Managers Tray$/ }).locator('../..')
  for (const width of [340, 243, 208]) await barsFitAt(designerBar.locator('..'), designerBars, width)
  for (const width of [600, 440, 340, 243]) {
    await barsFitAt(designerBar.locator('..'), [designerBar], width)
    await expect.poll(() => toolbarReach(trayBar), { message: `Connection tray at ${width} px` }).toEqual({ overflow: 0, covered: [] })
  }
  await freePane(designerBar.locator('..'))
  // At the right dock's narrowest both tabs fit, with room for a count on Diagnostics, so choosing one never scrolls the strip.
  expect(await lineageInspector.evaluate(panel => {
    const strip = panel.querySelector('[role="tablist"]')
    panel.style.width = '260px'
    const spare = strip.parentElement.clientWidth - 16 - [...strip.children].reduce((sum, tab) => sum + tab.getBoundingClientRect().width, 0)
    panel.style.width = ''
    return spare
  })).toBeGreaterThanOrEqual(24)
  await lineageInspector.getByRole('tab', { name: /Diagnostics/ }).click()
  await expect(lineageInspector.getByRole('tab', { name: /Diagnostics/ })).toHaveAttribute('aria-selected', 'true')
  await lineageInspector.getByRole('tab', { name: /^Lineage/ }).click()
  // Verify Data Flow right dock pairs Properties | Column Lineage as tabs that can switch cleanly and support split/popout.
  const propsRightTab = ssisPaneTab(page, 'properties')
  const lineageRightTab = ssisPaneTab(page, 'columnLineage')
  await expect(propsRightTab).toBeVisible()
  await expect(lineageRightTab).toBeVisible()
  if (process.env.VARIA_SSIS_PROPS_SCREENSHOT_DIR) {
    await dismissNotifications(page)
    await page.screenshot({ path: join(process.env.VARIA_SSIS_PROPS_SCREENSHOT_DIR, 'ssis-properties-dataflow-dark.png') })
    await page.evaluate(() => window.varia.setThemePreference({ mode: 'light' }))
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe('light', { timeout: 10_000 })
    await dismissNotifications(page)
    await page.screenshot({ path: join(process.env.VARIA_SSIS_PROPS_SCREENSHOT_DIR, 'ssis-properties-dataflow-light.png') })
    await page.evaluate(() => window.varia.setThemePreference({ mode: 'dark' }))
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe('dark', { timeout: 10_000 })
  }
  // The Data Flow designer ends where its canvas pane does, with unified Save still on its toolbar.
  await expect.poll(async () => {
    const [bar, save, pane] = await Promise.all([designerBar.boundingBox(), savePackage.boundingBox(), propsRightTab.boundingBox()])
    return !!bar && !!save && !!pane && bar.x + bar.width <= pane.x + 1 && save.x + save.width <= bar.x + bar.width
  }).toBe(true)
  await propsRightTab.click()
  await expect(propsPane).toBeVisible()
  await expect(propsPane.getByRole('combobox', { name: 'Inspected SSIS Object', exact: true }).locator('option:checked')).toContainText('Load Sales Data (Data Flow Task)')
  // Leaving Data Flow keeps Properties in front; returning to Data Flow keeps the user's open Column Lineage pane available.
  await designTabs.getByRole('tab', { name: 'Control Flow', exact: true }).click()
  await expect(propsPane).toBeVisible()
  await designTabs.getByRole('tab', { name: /Data Flow/ }).click()
  await expect(lineageInspector).toBeVisible()
  await designTabs.getByRole('tab', { name: /Event Handlers/ }).click()
  await expect(propsPane).toBeVisible()
  // The Event Handlers bar keeps its lists and its main action in view, before and after there is a handler.
  const handlerBar = page.getByRole('toolbar', { name: 'Event handler scope' }), handlerPane = handlerBar.locator('..')
  const toolboxHeading = page.getByRole('complementary', { name: 'SSIS Toolbox', exact: true }).getByText('SSIS Toolbox', { exact: true }).locator('..')
  await expect(toolboxHeading).toBeVisible()
  const [handlerBox, toolboxHeaderBox] = await Promise.all([handlerBar.boundingBox(), toolboxHeading.boundingBox()])
  expect(handlerBox.y + handlerBox.height).toBeCloseTo(toolboxHeaderBox.y + toolboxHeaderBox.height, 0)
  // Without the Toolbox the window has room for the widest of them.
  const toggleToolbox = designerBar.getByRole('button', { name: 'Toggle SSIS Toolbox', exact: true })
  await toggleToolbox.click()
  await expect(toggleToolbox).toHaveAttribute('aria-pressed', 'false')
  const handlerWidths = [640, 639, 605, 490, 415, 400, 399, 243, 208]
  await handlerBar.getByRole('combobox', { name: 'Event Handler Type', exact: true }).selectOption('OnVariableValueChanged')
  // So does the card in place of a canvas, with everything on it.
  const handlerCard = handlerPane.getByRole('heading', { name: /^No OnVariableValueChanged handler on / }).locator('..')
  const cardFaults = async () => handlerCard.evaluate((card, pane) => {
    const inside = (inner, outer) => inner.left >= outer.left && inner.right <= outer.right + 0.5
    const room = pane.getBoundingClientRect(), box = card.getBoundingClientRect()
    return [...inside(box, room) ? [] : ['card'], ...[...card.children].filter(child => !inside(child.getBoundingClientRect(), box) || child.scrollWidth > child.clientWidth + 1).map(child => child.tagName)]
  }, await handlerPane.elementHandle())
  for (const width of handlerWidths) {
    await barsFitAt(handlerPane, [handlerBar], width)
    await expect(handlerBar.getByRole('button', { name: 'Create Handler', exact: true })).toBeInViewport({ ratio: 1 })
    await expect.poll(cardFaults, { message: `Event Handlers card at ${width} px` }).toEqual([])
  }
  await expect(handlerCard.getByRole('button', { name: 'Create OnVariableValueChanged Event Handler', exact: true })).toBeVisible()
  await handlerBar.getByRole('button', { name: 'Create Handler', exact: true }).click()
  await expect(handlerBar.getByText('0 tasks', { exact: true })).toBeVisible()
  for (const width of handlerWidths) await barsFitAt(handlerPane, [handlerBar], width)
  await clickToolbarAction(handlerBar, 'Delete Handler')
  await expect(handlerBar.getByRole('button', { name: 'Create Handler', exact: true })).toBeVisible()
  await freePane(handlerPane)
  await toggleToolbox.click()
  await expect(toggleToolbox).toHaveAttribute('aria-pressed', 'true')
  await handlerBar.getByRole('combobox', { name: 'Event Handler Type', exact: true }).selectOption('OnError')
  for (let undo = 0; undo < 2; undo++) await clickToolbarAction(designerBar, 'Undo')
  await expect(designerBar.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  await designTabs.getByRole('tab', { name: /Data Flow/ }).click()
  await expect(lineageInspector).toBeVisible()
  await lineageRightTab.click()
  await expect(lineageInspector).toBeVisible()
  // Toggle Column Lineage off via the combined Data Flow toolbar button so only Properties remains in the right dock.
  await clickToolbarAction(designerBar, 'Toggle Column Lineage Panel')
  await expect(lineageRightTab).toBeHidden()
  await expect(propsPane).toBeVisible()
  console.log('SSIS Studio smoke [5/12]: PixiJS Control Flow, Data Flow, shared Properties | Column Lineage right dock & Schema Propagation verified.')

  // 6. Solution Library (Linked Shared Scripts & Blueprints), Native Execute SQL Editor, Offline Linter Problems & Timeline/Heat Map controls.
  await designTabs.getByRole('tab', { name: 'Control Flow', exact: true }).click()
  await expect(cfCanvasHost).toBeVisible()
  const toolbox = page.getByRole('complementary', { name: 'SSIS Toolbox' })
  const solutionLibrary = toolbox.getByRole('region', { name: 'Solution Library' })
  await expect(solutionLibrary).toBeVisible()
  await expect(solutionLibrary.locator('[data-ssis-toolbox-shared-script="shared-scripts/SharedAuditHelper"]')).toBeVisible()
  const bpItem = solutionLibrary.locator('[data-ssis-toolbox-blueprint="AuditStage"]')
  await expect(bpItem).toBeVisible()
  await bpItem.dblclick()
  const bpDialog = page.getByRole('dialog', { name: 'Insert Blueprint' })
  await expect(bpDialog).toBeVisible()
  expect(await expectDialogFooter(bpDialog)).toBe(footerHeight)
  // The dialog opens from the package's pane, but its backdrop covers the whole window.
  expect(await bpDialog.evaluate(dialog => { const { x, y, width, height } = dialog.parentElement.getBoundingClientRect(); return [x, y, width, height] }))
    .toEqual(await page.evaluate(() => [0, 0, innerWidth, innerHeight]))
  await bpDialog.getByRole('button', { name: 'Insert Blueprint', exact: true }).click()
  await expect(bpDialog).toBeHidden()
  // Verify Ctrl+Z / Ctrl+Y keyboard undo & redo directly on Control Flow canvas.
  const designerToolbar = page.getByRole('toolbar', { name: /LoadSales.*designer toolbar/ })
  const undoBtn = toolbarAction(designerToolbar, /Undo/)
  const redoBtn = toolbarAction(designerToolbar, /Redo/)
  await expect(undoBtn).toBeEnabled()
  await cfCanvasHost.focus()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(redoBtn).toBeEnabled({ timeout: 10_000 })
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+z' : 'Control+y')
  await expect(undoBtn).toBeEnabled({ timeout: 10_000 })
  const cfToolbar = page.getByRole('toolbar', { name: /LoadSales.*designer toolbar/ })
  await clickToolbarAction(cfToolbar, 'Undo')

  await toolbox.locator('[data-ssis-toolbox-kind="ScriptTask"]').dblclick()
  await cfCanvasHost.focus()
  await page.keyboard.press('Enter')
  const scriptTaskDialog = await openScriptEditor(/Script Task Editor/, 'Script Language')
  await scriptTaskDialog.getByLabel('Script Task Description', { exact: true }).fill('Unsaved description')
  // Constrain the action row independently of the native window minimum. The question replaces the whole
  // wrapped bar, so the editor body must not grow and lose its position at the bottom.
  await scriptTaskDialog.evaluate(dialog => { dialog.style.maxHeight = '440px' })
  await scriptTaskDialog.locator(part.connectionFooter).evaluate(bar => { bar.style.maxWidth = '280px' })
  const wrappedHeight = await expectDialogFooter(scriptTaskDialog)
  expect(wrappedHeight).toBeGreaterThan(footerHeight)
  const scriptBody = scriptTaskDialog.locator(part.ssisEditorBody)
  const scrolled = await scriptBody.evaluate(body => {
    body.scrollTop = body.scrollHeight
    return body.scrollTop
  })
  expect(scrolled).toBeGreaterThan(0)
  await scriptTaskDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(scriptTaskDialog.getByRole('button', { name: 'Keep Editing', exact: true })).toBeFocused()
  expect(await expectDialogFooter(scriptTaskDialog, { confirming: true })).toBe(wrappedHeight)
  expect(await scriptBody.evaluate(body => body.scrollTop)).toBe(scrolled)
  await clickToClose(scriptTaskDialog.getByRole('button', { name: 'Discard & Close', exact: true }))
  await dialogClosed(scriptTaskDialog.page(), /Script Task Editor/)
  await clickToolbarAction(cfToolbar, 'Undo')

  const cfBoxBeforeSelect = await cfCanvasHost.boundingBox()
  expect(cfBoxBeforeSelect).not.toBeNull()
  await toolbox.locator('[data-ssis-toolbox-kind="ExecuteSql"]').dblclick()
  await expect(selectionBar).toBeVisible()
  // Floating Selection HUD must cause 0px vertical displacement of the Control Flow canvas.
  const cfBoxAfterSelect = await cfCanvasHost.boundingBox()
  expect(cfBoxAfterSelect).not.toBeNull()
  expect(Math.abs(cfBoxAfterSelect.y - cfBoxBeforeSelect.y)).toBeLessThanOrEqual(1)
  expect(Math.abs(cfBoxAfterSelect.height - cfBoxBeforeSelect.height)).toBeLessThanOrEqual(1)

  // Verify F2 inline on-canvas rename with live validation and Enter focus restoration.
  await cfCanvasHost.focus()
  await page.keyboard.press('F2')
  const renameInput = page.getByRole('textbox', { name: 'Executable Name' })
  await expect(renameInput).toBeVisible()
  const renameBox = await renameInput.boundingBox()
  expect(renameBox).not.toBeNull()
  // Inline rename input must sit inside the canvas surface (never in a top toolbar above the canvas).
  expect(renameBox.y).toBeGreaterThanOrEqual(cfBoxAfterSelect.y)
  expect(renameBox.y + renameBox.height).toBeLessThanOrEqual(cfBoxAfterSelect.y + cfBoxAfterSelect.height)
  await renameInput.fill('Bad/Name')
  await expect(page.getByRole('alert').filter({ hasText: /SSIS path characters/ })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(renameInput).toBeVisible()
  await renameInput.fill('Renamed Smoke SQL')
  await page.keyboard.press('Enter')
  await expect(renameInput).toBeHidden()
  await expect(selectionBar).toContainText('Renamed Smoke SQL')
  await expect(cfCanvasHost).toBeFocused()

  // However narrow the canvas, the bar has no hole where the task's kind did not fit.
  const cfPane = cfToolbar.locator('..')
  // The narrowest bar with the names of the tabs, where it is fullest. Its pane may reach under the next one here, so only the bar's own room counts.
  await cfPane.evaluate(node => { node.style.flex = 'none'; node.style.width = '760px' })
  await expect.poll(async () => ({ names: await designTabs.getByText('Event Handlers', { exact: true }).evaluate(name => name.getBoundingClientRect().width > 1), overflow: (await toolbarReach(cfToolbar)).overflow }), { message: 'Designer toolbar at 760 px' }).toEqual({ names: true, overflow: 0 })
  for (const width of [720, 700, 680, 660, 640, 620]) {
    await barsFitAt(cfPane, [cfToolbar], width)
    await expect.poll(async () => await widestGap(selectionBar) <= 12 && (await toolbarReach(selectionBar)).overflow <= 0, { message: `Selection bar at ${width} px` }).toBe(true)
  }
  const cfToolboxWidth = await toolbox.evaluate(node => node.style.width)
  for (const width of [220, 199, 160]) await rowsFitAt(toolbox, width)
  await toolbox.evaluate((node, width) => { node.style.width = width }, cfToolboxWidth)
  await freePane(cfPane)
  await expect.poll(async () => { const box = await cfCanvasHost.boundingBox(); return !!box && Math.abs(box.width - cfBoxAfterSelect.width) <= 1 }).toBe(true)

  // Deselect via Escape, verify 0px shift, then double-click directly on the unselected node to open its editor cleanly.
  await page.keyboard.press('Escape')
  await expect(selectionBar).toBeHidden()
  const cfBoxAfterDeselect = await cfCanvasHost.boundingBox()
  expect(cfBoxAfterDeselect).not.toBeNull()
  expect(Math.abs(cfBoxAfterDeselect.y - cfBoxAfterSelect.y)).toBeLessThanOrEqual(1)
  await page.mouse.dblclick(renameBox.x + renameBox.width / 2, renameBox.y + renameBox.height / 2)

  const execSqlWin = await dialogWindow(application, /Execute SQL Task/)
  const execSqlDialog = execSqlWin.getByRole('dialog', { name: /Execute SQL Task/ })
  await expect(execSqlDialog).toBeVisible()
  // Verify resizable/maximizable OS window titlebar controls, aligned form controls, and Monaco T-SQL field.
  await expect(execSqlWin.getByRole('button', { name: 'Maximize Window', exact: true })).toBeVisible()
  // The window buttons fill the title bar, not only its text line.
  const editorClose = await execSqlDialog.getByRole('button', { name: 'Close Editor', exact: true }).boundingBox()
  expect(editorClose.y).toBeLessThanOrEqual(1)
  expect(editorClose.height).toBeGreaterThanOrEqual(32)
  await expect(execSqlDialog.getByLabel('Execute SQL Task Name', { exact: true })).toHaveValue('Renamed Smoke SQL')
  await expect(execSqlDialog.getByLabel('Connection Manager', { exact: true })).toBeVisible()
  await expect(execSqlDialog.getByLabel('SQL Source Type', { exact: true })).toBeVisible()
  await expect(execSqlDialog.getByLabel('ResultSet Mode', { exact: true })).toBeVisible()
  await expect(execSqlDialog.getByLabel('Command Timeout Seconds', { exact: true })).toBeVisible()
  await expect(execSqlDialog.getByRole('group', { name: 'Execution options' })).toBeVisible()
  await expect(execSqlDialog.locator('.monaco-editor').first()).toBeVisible()
  // Verify SsisEditorModal keeps its Properties Grid toggle backed by the shared SsisPropertyGrid.
  await execSqlDialog.getByRole('button', { name: 'Properties Grid', exact: true }).click()
  const modalGridDialog = execSqlWin.getByRole('dialog', { name: /Properties/ })
  await expect(modalGridDialog.getByRole('searchbox', { name: 'Filter Properties', exact: true })).toBeVisible()
  await expect(modalGridDialog.getByRole('button', { name: 'Categorized', exact: true })).toBeVisible()
  await expect(modalGridDialog.getByRole('button', { name: 'Alphabetical', exact: true })).toBeVisible()
  if (process.env.VARIA_SSIS_PROPS_SCREENSHOT_DIR) {
    await execSqlWin.screenshot({ path: join(process.env.VARIA_SSIS_PROPS_SCREENSHOT_DIR, 'ssis-properties-modal-grid-dark.png') })
  }
  await modalGridDialog.getByRole('button', { name: 'Editor View', exact: true }).click()
  // The first key typed into the editor stays.
  const taskName = execSqlDialog.getByLabel('Execute SQL Task Name', { exact: true })
  await taskName.focus()
  await execSqlWin.keyboard.press('End')
  await execSqlWin.keyboard.type('X')
  await expect(taskName).toHaveValue('Renamed Smoke SQLX')
  expect(await expectDialogFooter(execSqlDialog)).toBe(footerHeight)
  await execSqlDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(execSqlDialog.getByRole('button', { name: 'Keep Editing', exact: true })).toBeFocused()
  expect(await expectDialogFooter(execSqlDialog, { confirming: true })).toBe(footerHeight)
  await clickToClose(execSqlWin.getByRole('button', { name: 'Discard & Close', exact: true }))
  await dialogClosed(execSqlWin, /Execute SQL Task/)

  // Verify Multi-Select batch edit (Ctrl+A selects all tasks) as a single undoable snapshot.
  await cfCanvasHost.focus()
  await page.keyboard.press('ControlOrMeta+a')
  await expect(propsPane.getByRole('combobox', { name: 'Inspected SSIS Object', exact: true }).locator('option:checked')).toContainText('Multi-select')
  if (process.env.VARIA_SSIS_PROPS_SCREENSHOT_DIR) {
    await dismissNotifications(page)
    await page.screenshot({ path: join(process.env.VARIA_SSIS_PROPS_SCREENSHOT_DIR, 'ssis-properties-multiselect-dark.png') })
  }
  const multiDelaySelect = propsPane.getByRole('combobox', { name: 'DelayValidation', exact: true })
  await multiDelaySelect.selectOption('True')
  await expect(multiDelaySelect).toHaveValue('True')
  await clickToolbarAction(cfToolbar, 'Undo')
  await expect(multiDelaySelect).toHaveValue('False')

  // Undo both the inline rename and the temporary inserted task so LoadSales.dtsx stays logically clean.
  await clickToolbarAction(cfToolbar, 'Undo')
  await clickToolbarAction(cfToolbar, 'Undo')

  // Verify Control Flow background click inspects active Package root, edits MaximumErrorCount, Undo/Redo, and Ctrl+S save.
  await cfCanvasHost.focus()
  await page.keyboard.press('Escape')
  await expect(propsPane.getByRole('combobox', { name: 'Inspected SSIS Object', exact: true }).locator('option:checked')).toContainText('LoadSales (Package)')
  const maxErrInput = propsPane.getByRole('textbox', { name: 'MaximumErrorCount', exact: true })
  await expect(maxErrInput).toBeVisible()
  await expect(propsPane.getByRole('radio', { name: 'Modified 0', exact: true })).toBeVisible()
  if (process.env.VARIA_SSIS_PROPS_SCREENSHOT_DIR) {
    await dismissNotifications(page)
    await page.screenshot({ path: join(process.env.VARIA_SSIS_PROPS_SCREENSHOT_DIR, 'ssis-properties-package-dark.png') })
  }
  await maxErrInput.fill('7')
  await maxErrInput.press('Enter')
  await expect(maxErrInput).toHaveValue('7')
  await clickToolbarAction(cfToolbar, 'Undo')
  await expect(maxErrInput).toHaveValue('1')
  await clickToolbarAction(cfToolbar, 'Redo')
  await expect(maxErrInput).toHaveValue('7')
  await checkLiveFooter()
  await cfCanvasHost.focus()
  await page.keyboard.press('ControlOrMeta+s')
  await expect(cfToolbar.getByText('.dtsx clean', { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(savePackage).toHaveAttribute('data-control-variant', 'secondary')
  await expect(propsPane.getByRole('status')).toContainText('Synced with LoadSales.dtsx')
  expect(await readFile(fixture.dtsxPath, 'utf8')).toContain('DTS:MaxErrorCount="7"')
  // Another program changes the package between two saves: Cancel keeps its version, Overwrite replaces it.
  const outsideChange = `${await readFile(fixture.dtsxPath, 'utf8')}\n<!-- changed outside -->\n`
  await writeFile(fixture.dtsxPath, outsideChange)
  await maxErrInput.fill('8')
  await maxErrInput.press('Enter')
  await cfCanvasHost.focus()
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(async () => (await questionsAsked()).join()).toMatch(/LoadSales\.dtsx was changed outside/)
  expect(await readFile(fixture.dtsxPath, 'utf8')).toBe(outsideChange)
  await answerNext('Overwrite')
  await page.keyboard.press('ControlOrMeta+s')
  await expect(cfToolbar.getByText('.dtsx clean', { exact: true })).toBeVisible({ timeout: 15_000 })
  expect(await readFile(fixture.dtsxPath, 'utf8')).toContain('DTS:MaxErrorCount="8"')
  // The overwritten version put back is a new outside change: the earlier answer does not cover it.
  await questionsAsked()
  await writeFile(fixture.dtsxPath, outsideChange)
  await maxErrInput.fill('9')
  await maxErrInput.press('Enter')
  await cfCanvasHost.focus()
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(async () => (await questionsAsked()).join()).toMatch(/LoadSales\.dtsx was changed outside/)
  expect(await readFile(fixture.dtsxPath, 'utf8')).toBe(outsideChange)
  await answerNext('Overwrite')
  await page.keyboard.press('ControlOrMeta+s')
  await expect(cfToolbar.getByText('.dtsx clean', { exact: true })).toBeVisible({ timeout: 15_000 })
  expect(await readFile(fixture.dtsxPath, 'utf8')).toContain('DTS:MaxErrorCount="9"')
  // Saving gave the entry package its second tag, and the unlocked startup project has two badges; the tree still fits the pane at its narrowest.
  await expect(explorerTree.getByRole('treeitem', { name: /LoadSales\.dtsx/ }).first()).toContainText('.varia')
  const narrowTree = await ssisTreeFit(explorerTree, 200)
  expect({ overflow: narrowTree.overflow, wide: narrowTree.wide }).toEqual({ overflow: 0, wide: [] })
  // Restore default MaximumErrorCount=1 cleanly so downstream diff/execution assertions see canonical baseline.
  await maxErrInput.fill('1')
  await maxErrInput.press('Enter')
  await cfCanvasHost.focus()
  await page.keyboard.press('ControlOrMeta+s')
  await expect(cfToolbar.getByText('.dtsx clean', { exact: true })).toBeVisible({ timeout: 15_000 })
  dtsxBeforeBuild = await readFile(fixture.dtsxPath, 'utf8')

  // Verify Offline Linter Problems tab & Execution Timeline (Gantt) / Heat Map controls in RunBar.
  const runBar = page.getByRole('toolbar', { name: 'Local SSIS execution controls' })
  await expect(toolbarAction(runBar, /Heat Map/)).toBeAttached()
  await expect(toolbarAction(runBar, 'Import SSISDB Run')).toBeAttached()
  await clickToolbarAction(runBar, 'Problems')
  const problemsPanel = page.getByRole('region', { name: /Problems for LoadSales/ })
  await expect(problemsPanel).toBeVisible()
  // The dock's shown tab has the colours of the query output's shown tab.
  const problemsTab = page.getByRole('region', { name: 'Problems', exact: true }).getByRole('tab', { name: /^Problems/, selected: true })
  await expect.poll(() => problemsTab.evaluate(tab => {
    const probe = document.body.appendChild(document.createElement('i'))
    probe.style.cssText = 'background: var(--varia-list-inactiveSelectionBackground); color: var(--varia-panelTitle-activeForeground)'
    const [shown, wanted] = [tab, probe].map(element => { const style = getComputedStyle(element); return [style.backgroundColor, style.color] })
    probe.remove()
    return shown.every((value, at) => value === wanted[at])
  })).toBe(true)
  await expect(problemsPanel.getByRole('list', { name: 'Package diagnostics' })).toContainText(/SSIS00[1-9]|SSIS01[0-2]/, { timeout: 15_000 })
  await clickToolbarAction(runBar, 'Timeline')
  // Beside the Properties dock the run bar folds its secondary buttons; a folded toggle's menu entry shows its new state.
  if (!(await toolbarAction(runBar, 'Timeline').isVisible())) {
    await runBar.getByRole('button', { name: 'More Actions', exact: true }).click()
    await expect(page.getByRole('menuitemcheckbox', { name: /^Timeline/ })).toHaveAttribute('aria-checked', 'true')
    await page.keyboard.press('Escape')
  }
  const timelineDock = page.getByRole('region', { name: 'Execution Timeline' }).first()
  await expect(timelineDock).toBeVisible()
  await expect(timelineDock.getByRole('button', { name: 'Import SSISDB run', exact: true })).toBeVisible()
  // Verify Unified RunBar Target | Portability split-pill (single-row, zero overlap) & PortabilityDrawer.
  const splitPill = runBar.getByRole('group', { name: 'Execution target and portability' })
  await expect(splitPill).toBeVisible()
  const runPkgBtn = runBar.getByRole('button', { name: 'Run Package', exact: true })
  const targetBtn = splitPill.getByRole('button', { name: /^Execution Target:/ })
  const portabilityBtn = splitPill.getByRole('button', { name: /^Portability:/ })
  await expect(targetBtn).toBeVisible()
  await expect(portabilityBtn).toBeVisible()
  // Single-row alignment & zero horizontal overlap between Target and Portability segments (polled for layout settlement).
  await expect.poll(async () => {
    const [runBox, targetBox, portBox] = await Promise.all([
      runPkgBtn.boundingBox(),
      targetBtn.boundingBox(),
      portabilityBtn.boundingBox()
    ])
    if (!runBox || !targetBox || !portBox) return false
    return Math.abs(runBox.y - targetBox.y) < 12
      && Math.abs(targetBox.y - portBox.y) < 6
      && targetBox.x + targetBox.width <= portBox.x + 2
  }, { timeout: 10_000 }).toBe(true)

  await portabilityBtn.click()
  const portabilityDrawer = page.getByRole('region', { name: /Portability Report for LoadSales/ })
  await expect(portabilityDrawer).toBeVisible({ timeout: 15_000 })
  await expect(portabilityDrawer).toContainText('PORT003', { timeout: 15_000 })

  // 6b. PR 10 Resizable SSIS inner panels: Timeline dock drag + tab-switch stability, Toolbox & Portability dual rails,
  // stacked bottom docks keeping PixiJS canvas >= 160 px, and Connection Managers Tray collapse/expand persistence.
  const dragSash = async (sash, dx, dy) => {
    const box = await sash.boundingBox()
    expect(box).toBeTruthy()
    const startX = box.x + box.width / 2
    const startY = box.y + box.height / 2
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(startX + dx, startY + dy, { steps: 6 })
    await page.mouse.up()
  }

  const outputSash = page.getByRole('separator', { name: 'Resize Build & Execution Output', exact: true })
  await expect(outputSash).toBeVisible()
  const timelineBefore = await timelineDock.boundingBox()
  await dragSash(outputSash, 0, -68)
  await expect.poll(async () => (await timelineDock.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(timelineBefore.height + 40)
  const timelineAfter = await timelineDock.boundingBox()
  // Switching Output / Problems / Timeline tabs keeps the user-chosen height with zero vertical jump.
  await timelineDock.getByRole('tab', { name: /Build & Execution Output/ }).click()
  const execOutDock = page.getByRole('region', { name: 'Build & Execution Output', exact: true })
  await expect(execOutDock).toBeVisible()
  expect(Math.abs((await execOutDock.boundingBox()).height - timelineAfter.height)).toBeLessThanOrEqual(3)
  await execOutDock.getByRole('tab', { name: /^Timeline/ }).click()
  await expect(timelineDock).toBeVisible()
  expect(Math.abs((await timelineDock.boundingBox()).height - timelineAfter.height)).toBeLessThanOrEqual(3)

  // Drag Portability Drawer & Control Flow Toolbox vertical sashes (close Properties briefly so both inner rails have full room to expand on 1600px).
  await clickToolbarAction(cfToolbar, 'Toggle Properties')
  await expect(propsPane).toBeHidden()
  const cfToolbox = page.getByRole('complementary', { name: 'SSIS Toolbox', exact: true })
  const cfToolboxSash = page.getByRole('separator', { name: 'Resize SSIS Toolbox', exact: true })
  const toolboxBefore = await cfToolbox.boundingBox()
  await dragSash(cfToolboxSash, 56, 0)
  await expect.poll(async () => (await cfToolbox.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(toolboxBefore.width + 36)

  const portSash = page.getByRole('separator', { name: 'Resize Portability Report', exact: true })
  const portBefore = await portabilityDrawer.boundingBox()
  const reportTitle = portabilityDrawer.getByText('Portability Report', { exact: true })
  const elapsedTime = portabilityDrawer.getByText(/^\d+ ms$/)
  for (const label of [reportTitle, elapsedTime]) {
    await expect(label).toBeVisible()
    expect(await label.evaluate(el => {
      const range = document.createRange()
      range.selectNodeContents(el)
      return new Set([...range.getClientRects()].map(rect => rect.top)).size
    })).toBe(1)
  }
  if (portBefore.width >= 410) {
    const tiers = portabilityDrawer.getByRole('tablist', { name: 'Filter findings by portability tier' }).getByRole('tab')
    await expect(tiers).toHaveCount(5)
    expect(await tiers.evaluateAll(items => new Set(items.map(node => node.getBoundingClientRect().top)).size)).toBe(1)
  }
  await dragSash(portSash, -56, 0)
  await expect.poll(async () => (await portabilityDrawer.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(portBefore.width + 36)
  await portabilityDrawer.getByRole('button', { name: 'Close Portability Report', exact: true }).click()
  await expect(portabilityDrawer).toBeHidden()
  await page.keyboard.press('F4')
  await expect(propsPane).toBeVisible()

  // Expand Connection Managers Tray, resize it, open Data Viewers so all 3 bottom docks are open, and verify PixiJS canvas stays >= 160 px.
  const pkgConnTray = page.getByRole('region', { name: 'Connection Managers Tray', exact: true })
  await pkgConnTray.getByRole('button', { name: 'Expand Connection Managers Tray', exact: true }).click()
  const connTraySash = page.getByRole('separator', { name: 'Resize Connection Managers Tray', exact: true })
  await expect(connTraySash).toBeVisible()
  const trayBefore = await pkgConnTray.boundingBox()
  await dragSash(connTraySash, 0, -44)
  await expect.poll(async () => (await pkgConnTray.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(trayBefore.height + 24)
  const persistedTraySize = await page.evaluate(() => localStorage.getItem('varia.split.ssis.connTray'))
  expect(Number(persistedTraySize)).toBeGreaterThanOrEqual(Math.round(trayBefore.height + 24))

  await clickToolbarAction(cfToolbar, /Data Viewers/)
  const dvPanel = page.getByRole('region', { name: 'Live Data Viewers', exact: true })
  await expect(dvPanel).toBeVisible()
  const cfCanvas = page.getByRole('application', { name: 'SSIS Control Flow Canvas', exact: true })
  await expect.poll(async () => (await cfCanvas.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(158)

  // Collapsing Connection Managers Tray hides its sash, shrinks to ~30 px, and preserves its expanded size in localStorage.
  await pkgConnTray.getByRole('button', { name: 'Collapse Connection Managers Tray', exact: true }).click()
  await expect(connTraySash).toHaveCount(0)
  await expect.poll(async () => (await pkgConnTray.boundingBox())?.height ?? 999).toBeLessThanOrEqual(34)
  expect(await page.evaluate(() => localStorage.getItem('varia.split.ssis.connTray'))).toBe(persistedTraySize)
  await dvPanel.getByRole('button', { name: 'Close Data Viewers', exact: true }).click()
  await expect(dvPanel).toBeHidden()
  const persistedTimelineSize = await page.evaluate(() => localStorage.getItem('varia.split.ssis.pkg.outputDock'))
  expect(Number(persistedTimelineSize)).toBeGreaterThanOrEqual(Math.round(timelineBefore.height + 40))
  console.log('SSIS Studio smoke [6/12]: Solution Library, Execute SQL OS DialogWindow, Linter Problems, Timeline/Heat Map, RunBar Split-Pill & PR 10 Resizable Panels verified.')

  // 7. Live Cross-Platform execution on Local (.NET Cross-Platform) via Varia.Ssis.Runner --rpc (Grouped Output + Parallel Container Gantt).
  const cpPkgItem = page.getByRole('treeitem', { name: /CrossPlatformDemo\.dtsx/ }).first()
  await expect(cpPkgItem).toBeVisible()
  await cpPkgItem.dblclick()
  // Wait for CrossPlatformDemo's unique designer toolbar so Dockview has finished switching away from LoadSales.dtsx.
  await expect(page.getByRole('toolbar', { name: /CrossPlatformDemo.*designer toolbar/ })).toBeVisible({ timeout: 20_000 })
  const cpRunBar = page.getByRole('toolbar', { name: 'Local SSIS execution controls' })
  await expect(cpRunBar).toBeVisible()
  const cpTargetBtn = cpRunBar.getByRole('button', { name: /^Execution Target:/ })
  await cpTargetBtn.click()
  const targetMenu = page.getByRole('menu', { name: 'Execution targets' })
  await expect(targetMenu).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Shift+W')
  await expect(sqlTab).toHaveAttribute('aria-selected', 'true')
  await expect(targetMenu).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+Shift+W')
  await expect(ssisTab).toHaveAttribute('aria-selected', 'true')
  await expect(targetMenu).toHaveCount(0)
  await cpTargetBtn.click()
  await expect(targetMenu).toBeVisible()
  await targetMenu.getByRole('menuitemradio', { name: /Local \(\.NET Cross-Platform\)/ }).click()
  await expect(cpTargetBtn).toHaveAttribute('aria-label', /Local \(\.NET Cross-Platform\)/)

  // Pause at Start: the pinned pause popover hides over SQL Workbench and other package tabs and returns with its controls intact.
  const pauseToggle = cpRunBar.getByRole('button', { name: 'Pause at Start', exact: true })
  await pauseToggle.click()
  await expect(pauseToggle).toHaveAttribute('aria-pressed', 'true')
  await cpRunBar.getByRole('button', { name: 'Run Package', exact: true }).click()
  const pausePopover = page.getByRole('status', { name: 'Paused at start — waiting for debugger' })
  await expect(pausePopover).toBeVisible({ timeout: 30_000 })
  const pausedBoxBefore = await pausePopover.boundingBox()
  expect(pausedBoxBefore && (pausedBoxBefore.x > 40 || pausedBoxBefore.y > 60)).toBe(true)

  await page.keyboard.press('ControlOrMeta+Shift+W')
  await expect(sqlTab).toHaveAttribute('aria-selected', 'true')
  await expect(pausePopover).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+Shift+W')
  await expect(ssisTab).toHaveAttribute('aria-selected', 'true')
  await expect(pausePopover).toBeVisible()

  // From the open target menu, the next tab closes both and has the keyboard.
  await cpTargetBtn.click()
  await expect(targetMenu.locator(':focus')).toHaveCount(1)
  await page.keyboard.press('Control+Tab')
  await expect(page.getByRole('toolbar', { name: /CrossPlatformDemo.*designer toolbar/ })).toBeHidden()
  await expect(targetMenu).toHaveCount(0)
  await expect(pausePopover).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => document.activeElement !== document.body)).toBe(true)
  await ssisDocumentTab(page, /LoadSales\.dtsx/).first().click()
  await expect(page.getByRole('toolbar', { name: /LoadSales.*designer toolbar/ })).toBeVisible()
  await expect(pausePopover).toHaveCount(0)
  await ssisDocumentTab(page, /CrossPlatformDemo\.dtsx/).first().click()
  await expect(page.getByRole('toolbar', { name: /CrossPlatformDemo.*designer toolbar/ })).toBeVisible()
  await expect(pausePopover).toBeVisible()
  const pausedBoxAfter = await pausePopover.boundingBox()
  expect(pausedBoxAfter && Math.abs(pausedBoxAfter.x - pausedBoxBefore.x) <= 4 && Math.abs(pausedBoxAfter.y - pausedBoxBefore.y) <= 4).toBe(true)

  await pausePopover.getByRole('button', { name: 'Resume', exact: true }).click()
  await expect(cpRunBar.getByRole('status')).toHaveText('Succeeded', { timeout: 30_000 })
  await pauseToggle.click()
  await expect(pauseToggle).toHaveAttribute('aria-pressed', 'false')

  const outputDock = page.getByRole('region', { name: 'Build & Execution Output' })
  await expect(outputDock).toBeVisible()
  await expect(outputDock).toContainText('Init BatchTag')
  await expect(outputDock).toContainText('Compute Score')
  await expect(outputDock).toContainText('Finalize Tag')

  await outputDock.getByRole('tab', { name: /^Timeline/ }).click()
  const cpTimeline = page.getByRole('region', { name: 'Execution Timeline' }).first()
  await expect(cpTimeline).toBeVisible()
  await expect(cpTimeline).toContainText('Parallel Prep')
  await expect(cpTimeline).toContainText('Init BatchTag')
  await expect(cpTimeline).toContainText('Compute Score')
  await expect(cpTimeline).toContainText('Finalize Tag')
  // The editor pane goes down to 320 px, and a half of a split editor below that: More Actions stays in the Run Bar and in the bar of every tab.
  const dockViews = page.getByRole('tablist', { name: 'Bottom dock views' }), dock = dockViews.locator('xpath=ancestor::section[1]')
  const barHosts = [[cpRunBar, cpRunBar.locator('..')], ...[['Build & Execution Output', 'Execution output controls'], ['Problems', 'Problems controls'], ['Timeline', 'Timeline controls']].map(([tab, name]) => [dock.getByRole('toolbar', { name }), dock, tab])]
  // Validate stays in the Problems bar down to the width of a default window, and nothing beside the result moves when it comes.
  await dockViews.getByRole('tab', { name: 'Problems' }).click()
  const problemsBar = dock.getByRole('toolbar', { name: 'Problems controls' }), validate = problemsBar.getByRole('button', { name: /^Validat(e$|e\s|ing)/ })
  const problemsBarPlaces = () => problemsBar.evaluate(bar => [...bar.querySelectorAll('[data-overflow-item], input, [role="radiogroup"], select')].filter(item => item.checkVisibility()).map(item => { const { left, width } = item.getBoundingClientRect(); return [Math.round(left), Math.round(width)].join('+') }))
  for (const width of [670, 830]) {
    await dock.evaluate((node, limit) => { node.style.width = limit + 'px' }, width)
    await expect.poll(async () => ({ width: Math.round((await dock.boundingBox()).width), shown: await validate.isVisible(), ...await toolbarReach(problemsBar) }), { timeout: 15_000 }).toEqual({ width, shown: true, overflow: 0, covered: [] })
  }
  const placesBefore = await problemsBarPlaces()
  await validate.click()
  const resultChip = problemsBar.getByRole('button', { name: /^(Valid|Failed|Validated)\b.*: / })
  await expect(resultChip).toBeVisible({ timeout: 30_000 })
  expect((await resultChip.boundingBox()).width).toBeGreaterThanOrEqual(20)
  await expect(validate).toBeEnabled()
  await expect.poll(problemsBarPlaces).toEqual(placesBefore)
  await dock.evaluate(node => { node.style.removeProperty('width') })
  for (const [bar, host, tab] of barHosts) {
    if (tab) await dockViews.getByRole('tab', { name: tab }).click()
    // At 500 px the tabs are just wide enough to keep their names.
    for (const width of tab ? [500, 320, 240] : [320, 240]) {
      await host.evaluate((node, limit) => { node.style.width = limit + 'px' }, width)
      await expect.poll(async () => ({ bar: tab ?? 'Run Bar', width, ...await toolbarReach(bar) }), { timeout: 15_000 }).toEqual({ bar: tab ?? 'Run Bar', width, overflow: 0, covered: [] })
      if (tab === 'Build & Execution Output' && width === 320) {
        await expect(bar.getByRole('combobox', { name: 'Output Event Filters' })).toBeVisible()
        await expect(bar.getByRole('combobox', { name: 'Output View Mode' })).toHaveCSS('flex-shrink', '1')
        await expect(bar.getByRole('radiogroup', { name: 'Output Event Filters' })).toBeHidden()
      }
      if (tab) await expect.poll(async () => {
        const [panel, hide] = await Promise.all([dock.boundingBox(), dock.getByRole('button', { name: 'Hide Build & Execution Output', exact: true }).boundingBox()])
        return panel && hide ? Math.round(hide.x + hide.width - panel.x - panel.width) : Infinity
      }, { message: `How far Hide dock is past a panel of ${width} px` }).toBeLessThanOrEqual(0)
    }
    // Wider, the Timeline has room for all of its buttons.
    await expect(bar.getByRole('button', { name: 'More Actions', exact: true })).toBeVisible()
    await host.evaluate(node => { node.style.removeProperty('width') })
  }
  // Persisted Timeline dock height carries across package tab switches.
  expect(Math.abs((await cpTimeline.boundingBox()).height - timelineAfter.height)).toBeLessThanOrEqual(4)
  // UI-003: Closing Data Viewers or closing & reopening a package tab during an active run must not freeze its status.
  const cpToolbar = page.getByRole('toolbar', { name: /CrossPlatformDemo.*designer toolbar/ })
  await clickToolbarAction(cpRunBar, 'Pause at Start')
  await cpRunBar.getByRole('button', { name: 'Run Package', exact: true }).click()
  await expect(cpRunBar.getByRole('status')).toHaveText('Paused', { timeout: 30_000 })
  await clickToolbarAction(cpToolbar, /Data Viewers/)
  const cpDvPanel = page.getByRole('region', { name: 'Live Data Viewers', exact: true })
  await expect(cpDvPanel).toBeVisible()
  await cpDvPanel.getByRole('button', { name: 'Close Data Viewers', exact: true }).click()
  await expect(cpDvPanel).toBeHidden()
  const cpTab = ssisDocumentTab(page, /CrossPlatformDemo\.dtsx/).first()
  const closeCp = cpTab.getByRole('button', { name: /^Close / })
  const pausedMark = cpPkgItem.getByRole('img', { name: 'Paused', exact: true })
  await expect(pausedMark).toBeVisible()
  await questionsAsked()
  await closeCp.click()
  await expect.poll(async () => (await questionsAsked()).join()).toMatch(/Close the tab for .*CrossPlatformDemo/)
  await expect(cpTab).toBeVisible()
  await expect(cpRunBar.getByRole('status')).toHaveText('Paused')
  await answerNext('Keep Running and Close')
  await closeCp.click()
  await expect(cpTab).toHaveCount(0)
  await expect(pausedMark).toBeVisible()
  await cpPkgItem.dblclick()
  await expect(cpToolbar).toBeVisible({ timeout: 20_000 })
  await expect(cpRunBar.getByRole('status')).toHaveText('Paused', { timeout: 10_000 })
  await cpRunBar.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(cpRunBar.getByRole('status')).toHaveText('Canceled', { timeout: 15_000 })
  await expect(cpRunBar.getByRole('button', { name: 'Run Package', exact: true })).toBeEnabled()
  // The keyboard menu can stop the background run with no designer open.
  const runPaused = async () => {
    if (await pauseToggle.getAttribute('aria-pressed') !== 'true') await clickToolbarAction(cpRunBar, 'Pause at Start')
    await cpRunBar.getByRole('button', { name: 'Run Package', exact: true }).click()
    await expect(cpRunBar.getByRole('status')).toHaveText('Paused', { timeout: 30_000 })
    await expect(pausedMark).toBeVisible()
  }
  await runPaused()
  await answerNext('Keep Running and Close')
  await closeCp.click()
  await expect(cpTab).toHaveCount(0)
  await expect(pausedMark).toBeVisible()
  await cpPkgItem.focus()
  await page.keyboard.press('Shift+F10')
  await expect(pkgMenu.getByRole('menuitem', { name: /Rename/ })).toBeDisabled()
  await expect(pkgMenu.getByRole('menuitem', { name: /Delete/ })).toBeDisabled()
  await pkgMenu.getByRole('menuitem', { name: 'Stop', exact: true }).click()
  await expect(pausedMark).toHaveCount(0)
  await expect(cpTab).toHaveCount(0)
  await cpPkgItem.dblclick()
  await expect(cpRunBar.getByRole('status')).toHaveText('Canceled', { timeout: 15_000 })
  await runPaused()
  await answerNext('Stop and Close')
  await closeCp.click()
  await expect(cpTab).toHaveCount(0)
  await expect(pausedMark).toHaveCount(0)
  console.log('SSIS Studio smoke [7/12]: Live Local (.NET Cross-Platform) execution, Grouped Output, Gantt, all tab close choices and Solution Explorer Stop verified.')

  // 8. Inline Monaco C# Script Editor (Varia.Ssis.ScriptLangHost Roslyn live diagnostics & Tier B .NET 11 selector).
  const scriptsFolder = page.getByRole('treeitem', { name: /Externalized Scripts/ }).first()
  await scriptsFolder.click()
  const scriptRow = page.getByRole('treeitem', { name: /EnrichRates/ }).first()
  await expect(scriptRow).toBeVisible()
  await scriptRow.dblclick()

  const scriptSection = page.getByRole('region', { name: /C# Script Editor:/ })
  await expect(scriptSection).toBeVisible()
  await expect(scriptSection.getByRole('button', { name: /ScriptMain\.cs/ })).toBeVisible()
  await expect(scriptSection.locator('.monaco-editor').first()).toBeVisible()
  // Wait for real Varia.Ssis.ScriptLangHost Roslyn diagnostics to settle with 0 errors.
  await expect(scriptSection.getByRole('status')).toHaveText('Roslyn: 0 errors', { timeout: 30000 })
  // Switch to Tier B (modern .NET Proxy) and verify the tier chosen & $Project::ProxyPath delivery pill.
  const tierBBtn = scriptSection.getByRole('radio', { name: `Tier B · ${variaScriptSdkDisplayName} Proxy` })
  await tierBBtn.click()
  await expect(tierBBtn).toHaveAttribute('aria-checked', 'true')
  await expect(scriptSection.getByRole('button', { name: /\$Project::ProxyPath/ })).toBeVisible()
  await scriptSection.getByRole('button', { name: 'Close Script Editor', exact: true }).click()
  console.log(`SSIS Studio smoke [8/12]: Inline Monaco C# Script Editor, Roslyn ScriptLangHost & Tier B ${variaScriptSdkDisplayName} verified.`)

  // 9. Solution-Wide Search (Ctrl+Shift+F) & Find All References (zero sensitive value leakage).
  await page.keyboard.press('ControlOrMeta+Shift+f')
  const searchDock = page.getByRole('region', { name: 'SSIS Solution Search' })
  await expect(searchDock).toBeVisible()
  const solutionSearch = searchDock.getByLabel('Search SSIS Solution', { exact: true })
  await expect(solutionSearch).toBeFocused()
  await solutionSearch.fill('staging.Sales')
  await searchDock.getByRole('button', { name: 'Find', exact: true }).click()
  const searchResults = searchDock.getByRole('region', { name: 'Search results' })
  await expect(searchResults).toContainText('Prepare Staging', { timeout: 15_000 })
  expect(await searchResults.textContent()).not.toContain('SUPER_SECRET_NEVER_EXPOSE_98765')
  // In a side pane, the bottom pane and one of a wide window: everything in view and readable, and the category names whole where they fit.
  const searchDockWidths = [278, 332, 414, 670, 830, 1130]
  expect(await searchDockFaults(searchDock, searchDockWidths)).toEqual([])
  expect(await shortSearchCategories(searchDock, 830)).toEqual([])
  await searchDock.getByRole('radio', { name: 'Find All References', exact: true }).click()
  await searchDock.getByLabel('Symbol to Find References For', { exact: true }).fill('WarehouseSql')
  await searchDock.getByRole('button', { name: 'Find', exact: true }).click()
  await expect(searchResults).toContainText('WarehouseSql', { timeout: 15_000 })
  expect(await searchDockFaults(searchDock, searchDockWidths)).toEqual([])
  console.log('SSIS Studio smoke [9/12]: Solution-Wide Search (Ctrl+Shift+F) & Find All References verified.')

  // 9b. Outer DockShell panes, workspace-scoped PaneMenuButton, Window menu & Reset Default Layout (PR 1).
  await expect(ssisPane(page, 'solutionExplorer')).toBeVisible()
  await expect(ssisPane(page, 'editor')).toBeVisible()
  await expect(ssisPane(page, 'search')).toBeVisible()
  await expect(ssisPaneTab(page, 'variables')).toBeVisible()
  await expect(ssisPaneTab(page, 'search')).toBeVisible()
  await ssisPaneTab(page, 'variables').click()
  await expect(ssisPane(page, 'variables')).toBeVisible()
  await ssisPaneTab(page, 'search').click()
  await expect(ssisPane(page, 'search')).toBeVisible()

  await ssisPaneMenuButton(page, 'solutionExplorer').click()
  const ssisPaneMenu = openMenus(page).first()
  await expect(ssisPaneMenu).toBeVisible()
  const paneMenuLabels = await menuItemNames(ssisPaneMenu)
  expect(paneMenuLabels).toContain('Tab with SSIS Editor')
  expect(paneMenuLabels).toContain('Tab with Variables')
  expect(paneMenuLabels).toContain('Tab with Find in Solution')
  expect(paneMenuLabels).not.toContain('Tab with Results')
  expect(paneMenuLabels).not.toContain('Tab with Object Explorer')
  await ssisPaneMenu.getByRole('menuitem', { name: 'Close', exact: true }).click()
  await expect(ssisPane(page, 'solutionExplorer')).toBeHidden()

  if (process.platform !== 'darwin') {
    await menubar(page).getByRole('menuitem', { name: 'Window', exact: true }).click()
    const windowMenu = openMenus(page).first()
    await expect(windowMenu).toBeVisible()
    const windowLabels = await menuItemNames(windowMenu)
    expect(windowLabels).toContain('Solution Explorer')
    expect(windowLabels).toContain('Variables')
    expect(windowLabels).toContain('Find in Solution')
    expect(windowLabels).toContain('Reset Window Layout')
    expect(windowLabels).not.toContain('Object Explorer')
    expect(windowLabels).not.toContain('Results')
    const solutionExplorerItem = windowMenu.getByRole('menuitemcheckbox', { name: 'Solution Explorer', exact: true })
    await expect(solutionExplorerItem).toHaveAttribute('aria-checked', 'false')
    await solutionExplorerItem.click()
    await expect(ssisPane(page, 'solutionExplorer')).toBeVisible()

    await menubar(page).getByRole('menuitem', { name: 'Window', exact: true }).click()
    const resetMenu = openMenus(page).first()
    await expect(resetMenu).toBeVisible()
    await resetMenu.getByRole('menuitem', { name: 'Reset Window Layout', exact: true }).click()
    await expect(ssisPane(page, 'solutionExplorer')).toBeVisible()
    await expect(ssisPane(page, 'editor')).toBeVisible()
    await expect(ssisPane(page, 'variables')).toBeHidden()
    await expect(ssisPane(page, 'search')).toBeHidden()
  } else {
    // macOS uses the native menu bar; reopen Solution Explorer via Variables/Search pane menus or keyboard.
    await ssisPaneMenuButton(page, 'search').click()
    const searchMenu = openMenus(page).first()
    await searchMenu.getByRole('menuitem', { name: 'Close', exact: true }).click()
    await expect(ssisPane(page, 'search')).toBeHidden()
  }
  await nativeLayout('layout.load')
  const layouts = page.getByRole('dialog', { name: 'SSIS Studio layouts', exact: true })
  await layouts.getByLabel('Saved Layouts', { exact: true }).selectOption({ label: 'Tools window' })
  const [tools] = await Promise.all([application.waitForEvent('window', { timeout: 30000 }),
    layouts.getByRole('button', { name: 'Load Layout', exact: true }).click()])
  tools.on('pageerror', error => failures.push(error.message))
  await expect(layouts.getByRole('status')).toContainText('Layout loaded.')
  await layouts.getByRole('button', { name: 'Done', exact: true }).click()
  await expect(popoutTabs(tools).getByRole('tab')).toHaveCount(2)
  await expect(popoutTab(tools, 'variables')).toHaveAttribute('aria-selected', 'true')
  await expect(ssisPane(tools, 'variables')).toBeVisible()
  await expect(popoutTab(tools, 'variables').getByText('Variables', { exact: true })).toBeVisible()
  const popoutVarsBar = tools.getByRole('toolbar', { name: 'Package Variables toolbar' })
  await expect(popoutVarsBar).toBeVisible()
  await expect(variablesHeading(popoutVarsBar)).toBeHidden()
  await popoutTab(tools, 'search').click()
  await expect(popoutTab(tools, 'search')).toHaveAttribute('aria-selected', 'true')
  await expect(ssisPane(tools, 'search')).toBeVisible()
  await expect(ssisPane(tools, 'variables')).toBeHidden()
  expect(await tools.evaluate(() => typeof window.varia)).toBe('undefined')
  await dockPopoutBack(tools)
  await page.bringToFront()
  await expect(ssisPaneTab(page, 'variables')).toBeVisible()
  await expect(ssisPaneTab(page, 'search')).toBeVisible()
  await nativeLayout('layout.reset')
  await expect(ssisPane(page, 'solutionExplorer')).toBeVisible()
  await expect(ssisPane(page, 'editor')).toBeVisible()
  await expect(ssisPane(page, 'search')).toBeHidden()
  // A panel dropped beside any other, not only the editor, lands where the compass showed it, and no other panel changes size
  // to make its room but the one it shares it with.
  await nativeLayout('window.togglePanelTabs')
  await expect(ssisPaneTab(page, 'properties')).toBeVisible()
  const dockedBox = id => paneGroup(ssisPaneTab(page, id)).boundingBox()
  for (const [id, target, side, kept] of [
    ['properties', 'solutionExplorer', 'bottom', 'solutionExplorer'],
    ['solutionExplorer', 'properties', 'bottom', 'properties'],
    ['properties', 'solutionExplorer', 'left', 'solutionExplorer']
  ]) {
    const { width } = await dockedBox(kept), preview = await aimGuide(ssisPaneTab(page, id), ssisPane(page, target), side)
    await page.mouse.up()
    const drop = `${id} on the ${side} of ${target}`
    for (const edge of ['x', 'y', 'width', 'height']) await expect.poll(async () => Math.abs((await dockedBox(id))[edge] - preview[edge]), { message: `${drop}: ${edge}` }).toBeLessThanOrEqual(1)
    expect((await dockedBox(kept)).width, `${drop}: the width of ${kept}`).toBeCloseTo(width, 0)
    await nativeLayout('layout.reset')
    await expect.poll(async () => (await dockedBox('properties')).x > (await dockedBox('editor')).x && (await dockedBox('solutionExplorer')).x < (await dockedBox('editor')).x).toBe(true)
  }
  await nativeLayout('window.togglePanelTabs')
  await expect(ssisPaneTab(page, 'properties')).toBeHidden()
  console.log('SSIS Studio smoke [9b/12]: pane menus, Window menu, tabbed auxiliary window, layout reset and docking beside every panel verified.')

  // 10. Semantic SSIS Diff tab (offline local-file diff, zero Git/network).
  await overviewTab.click()
  await expect(overview).toBeVisible()
  await overview.getByRole('button', { name: /Git Diff/ }).click()
  const diffView = page.getByRole('region', { name: 'Git Diff', exact: true })
  // The region leaves the accessibility tree when its workspace is hidden.
  const diffPanel = page.getByTestId('ssis-semantic-diff-view')
  await expect(diffView).toBeVisible()
  await expect(diffView.getByText('Git Diff', { exact: true })).toBeVisible()
  await diffView.getByRole('radiogroup', { name: 'Diff Comparison Mode' }).getByRole('radio', { name: 'Local File', exact: true }).click()
  await application.evaluate((_e, beforePath) => {
    globalThis.__ssisOpenQueue = [beforePath]
  }, fixture.beforeDtsxPath)
  await diffView.getByRole('button', { name: /Pick Baseline File/ }).click()
  await expect(diffView.getByRole('button', { name: /Baseline: LoadSales\.before\.dtsx/ })).toBeVisible({ timeout: 15_000 })
  const targetSelect = diffView.getByLabel('Comparison Target Package', { exact: true })
  const targetOptionValue = await targetSelect.locator('option', { hasText: /LoadSales\.dtsx/ }).first().getAttribute('value')
  expect(targetOptionValue).toBeTruthy()
  await targetSelect.selectOption(targetOptionValue)
  await diffView.getByRole('button', { name: 'Compare Offline', exact: true }).click()
  await expect(diffView.getByLabel('Diff overlay legend')).toBeVisible({ timeout: 15_000 })
  await expect(diffView.getByRole('region', { name: 'Semantic changes and property inspector' })).toContainText('Prepare Staging')
  // A narrow pane has less room than the canvas's legend and zoom controls want: the legend gives way, and neither is cut off.
  const cutOff = await diffView.getByTestId('ssis-diff-canvas').evaluate(pane => {
    pane.style.maxWidth = '300px'
    const { left, right } = pane.getBoundingClientRect(), legend = pane.querySelector('[aria-label="Diff overlay legend"]')
    const items = [...legend.children, ...pane.querySelectorAll('[role="group"][aria-label="Zoom"] > button')].map(item => ({ name: item.title, box: item.getBoundingClientRect() }))
    pane.style.maxWidth = ''
    return { width: right - left, count: items.length, cut: items.filter(({ box }) => box.left < left || box.right > right).map(({ name }) => name) }
  })
  expect(cutOff).toEqual({ width: 300, count: 7, cut: [] })
  // At the smallest usual window both side panes leave the comparison about this much: every control fits and the code can be read.
  await diffView.evaluate(view => { view.style.maxWidth = '414px' })
  await expect(diffView.getByRole('combobox', { name: 'Filter Semantic Changes' })).toBeVisible()
  expect(await ssisDiffFit(diffView)).toEqual({ cut: [], countsOnOneLine: true })
  await diffView.evaluate(view => { view.style.maxWidth = '' })

  // Switch to another SSIS tab AND switch to SQL Workbench via Ctrl+Shift+W proving zero diff bleed-through & durable diff restore.
  await overviewTab.click()
  await expect(overview).toBeVisible()
  await expect(diffPanel).toHaveCount(0)

  const diffTab = ssisDocumentTab(page, 'Git Diff').first()
  await diffTab.click()
  await expect(diffView).toBeVisible()
  // The embedded editor fills its field again after it was laid out hidden.
  await expect.poll(() => diffView.getByTestId('ssis-monaco-diff-field').evaluate(field => {
    const editor = field.querySelector('.monaco-diff-editor')
    return !!editor && editor.clientHeight > 100 && editor.clientHeight === editor.parentElement.clientHeight
  })).toBe(true)
  await expect(diffView.getByRole('region', { name: 'Semantic changes and property inspector' })).toContainText('Prepare Staging')
  await page.keyboard.press('ControlOrMeta+Shift+w')
  await expect(page.locator('[data-workspace="sql"]')).toHaveAttribute('data-active', 'true')
  await expect(editorSurface(page).first()).toBeVisible()
  await expect(diffPanel).toHaveCSS('visibility', 'hidden')

  // Switch back to SSIS Studio and close the comparison with its tab's Close button, the only one it has.
  await page.keyboard.press('ControlOrMeta+Shift+w')
  await expect(diffView).toBeVisible()
  await diffTab.getByRole('button', { name: /^Close/ }).click()
  await expect(diffPanel).toHaveCount(0, { timeout: 10_000 })
  console.log('SSIS Studio smoke [10/12]: Semantic SSIS Diff, zero bleed-through on tab/workspace switch and closing with its tab verified.')

  // 10b. Unified WorkbenchEditorArea TabShelves: pin, split side-by-side, join, close all down to 0 tabs -> clean StartPage watermark (zero stuck last tab).
  await overviewTab.click()
  await expect(overview).toBeVisible()
  await overviewTab.click({ button: 'right' })
  const docTabMenu = page.getByRole('menu', { name: 'Document tab', exact: true })
  await expect(docTabMenu).toBeVisible()
  await expect(docTabMenu.getByRole('menuitem', { name: 'Pin Tab', exact: true })).toBeVisible()
  await expect(docTabMenu.getByRole('menuitem', { name: 'Close to the Right', exact: true })).toBeVisible()
  await expect(docTabMenu.getByRole('menuitem', { name: 'Rename Tab…', exact: true })).toHaveCount(0)
  await docTabMenu.getByRole('menuitem', { name: 'Pin Tab', exact: true }).click()
  await expect(ssisDocumentTab(page, /Overview/).first().getByRole('button', { name: /Unpin Overview/ })).toBeVisible()

  const loadSalesTab = ssisDocumentTab(page, /LoadSales\.dtsx/).first()
  await loadSalesTab.click({ button: 'right' })
  const splitMenu = page.getByRole('menu', { name: 'Document tab', exact: true })
  await expect(splitMenu).toBeVisible()
  await splitMenu.getByRole('menuitem', { name: 'Split Right', exact: true }).click()
  await expect(ssisEditorGroups(page)).toHaveCount(2, { timeout: 10_000 })

  // Unpin Overview and close every SSIS tab down to 0; assert the final remaining tab still shows its tab bar and Close button.
  await ssisDocumentTab(page, /Overview/).first().getByRole('button', { name: /Unpin Overview/ }).click()
  for (let safety = 0; safety < 16; safety++) {
    const tabs = ssisDocumentTabs(page).getByRole('tab')
    const count = await tabs.count()
    if (count === 0) break
    if (count === 1) {
      await expect(ssisDocumentTabs(page).first()).toBeVisible()
      await expect(tabs.first().getByRole('button', { name: /^Close / })).toBeVisible()
    }
    await tabs.first().getByRole('button', { name: /^Close / }).click()
    await expect(tabs).toHaveCount(count - 1, { timeout: 10_000 })
  }
  await expect(ssisDocumentTabs(page).getByRole('tab')).toHaveCount(0)
  const solutionWatermark = page.getByRole('region', { name: 'Open solution quick actions', exact: true })
  await expect(solutionWatermark).toBeVisible({ timeout: 10_000 })
  await solutionWatermark.getByRole('button', { name: 'Solution Overview', exact: true }).click()
  await expect(overview).toBeVisible({ timeout: 10_000 })
  console.log('SSIS Studio smoke [10b/12]: Unified TabShelves pin/split/context menu & zero-stuck-tab close-all watermark verified.')

  // 10c. PR 5: Solution Explorer chrome parity (.explorer-header/.explorer-footer) & Unified SSIS Popouts (.dtsx + .cs)
  // working live while Main Window switches to SQL Workbench, then docking back.
  await expect(ssisExplorerHeader(page)).toBeVisible()
  await expect(ssisExplorerFooter(page)).toBeVisible()
  await ssisPaneMenuButton(page, 'solutionExplorer').click()
  const sePopoutMenu = openMenus(page).first()
  await expect(sePopoutMenu.getByRole('menuitem', { name: 'Move into New Window', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(openMenus(page)).toHaveCount(0)

  // Reopen LoadSales.dtsx and ScriptMain.cs, then pop both out into OS popout windows.
  await salesCard.getByRole('button', { name: 'Open LoadSales.dtsx', exact: true }).click()
  const loadSalesTabForPopout = ssisDocumentTab(page, /LoadSales\.dtsx/).first()
  await expect(loadSalesTabForPopout).toBeVisible({ timeout: 15_000 })
  const dtsxPopoutPromise = application.waitForEvent('window', { timeout: 30_000 })
  dtsxPopoutPromise.catch(() => {})
  await loadSalesTabForPopout.click({ button: 'right' })
  const dtsxTabMenu = openMenus(page).first()
  await expect(dtsxTabMenu).toBeVisible()
  await dtsxTabMenu.getByRole('menuitem', { name: 'Move into New Window', exact: true }).click()
  const dtsxPopout = await dtsxPopoutPromise
  dtsxPopout.setDefaultTimeout(20_000)
  dtsxPopout.on('pageerror', error => failures.push(error.message))
  await expect(dtsxPopout.locator('[data-workspace="ssis-popout"]').first()).toBeVisible({ timeout: 20_000 })
  const popoutCfCanvas = dtsxPopout.getByRole('application', { name: 'SSIS Control Flow Canvas' })
  await expect(popoutCfCanvas).toBeVisible({ timeout: 20_000 })
  await expect.poll(async () => {
    const box = await popoutCfCanvas.locator('canvas').first().boundingBox()
    return !!box && box.width > 100 && box.height > 100
  }, { timeout: 20_000 }).toBe(true)

  // With CrossPlatformDemo.dtsx in Main and LoadSales.dtsx popped out, clicking inside main's docked Variables
  // (or Properties) pane must keep LoadSales active so clicking User::BatchDate focuses it on the first click instead
  // of switching the pane to CrossPlatformDemo and remounting under the pointer.
  await page.bringToFront()
  const cpRowForPopoutVars = page.getByRole('treeitem', { name: /CrossPlatformDemo\.dtsx/ }).first()
  await expect(cpRowForPopoutVars).toBeVisible({ timeout: 10_000 })
  await cpRowForPopoutVars.dblclick()
  await expect(page.getByRole('toolbar', { name: /CrossPlatformDemo.*designer toolbar/ })).toBeVisible({ timeout: 20_000 })
  await nativeLayout('ssisWindow.variables')
  await expect(ssisPane(page, 'variables')).toBeVisible({ timeout: 10_000 })
  if (await ssisPaneTab(page, 'editor').isVisible()) {
    await ssisPaneMenuButton(page, 'variables').click()
    const varsMoveMenu = openMenus(page).first()
    await expect(varsMoveMenu).toBeVisible()
    await varsMoveMenu.getByRole('menuitem', { name: 'Dock Bottom', exact: true }).click()
    await expect(ssisDocumentTab(page, /CrossPlatformDemo\.dtsx/).first()).toBeVisible({ timeout: 10_000 })
  }
  await expect(page.getByRole('region', { name: 'Package Variables — CrossPlatformDemo.dtsx', exact: true })).toBeVisible({ timeout: 10_000 })
  await expect(page.getByLabel('Variable Name BatchTag', { exact: true })).toBeVisible({ timeout: 10_000 })

  // Click the popped-out LoadSales canvas so docked Variables and Properties follow LoadSales.
  await dtsxPopout.bringToFront()
  await popoutCfCanvas.click({ position: { x: 40, y: 40 } })
  const loadSalesVarsRegion = page.getByRole('region', { name: 'Package Variables — LoadSales.dtsx', exact: true })
  await expect(loadSalesVarsRegion).toBeVisible({ timeout: 10_000 })
  const batchDateInput = loadSalesVarsRegion.getByLabel('Variable Name BatchDate', { exact: true })
  await expect(batchDateInput).toBeVisible({ timeout: 10_000 })

  // Returning straight to Main and opening the Window menu must enable Split Editor Right and Split Editor Down for
  // Main's multi-tab editor group (Solution Overview + CrossPlatformDemo) without switching Variables off LoadSales.
  await page.bringToFront()
  if (process.platform !== 'darwin') {
    await menubar(page).getByRole('menuitem', { name: 'Window', exact: true }).click()
    const winMenuCheck = openMenus(page).first()
    await expect(winMenuCheck).toBeVisible()
    await expect(winMenuCheck.getByRole('menuitem', { name: 'Split Editor Right', exact: true })).not.toHaveAttribute('aria-disabled', 'true')
    await expect(winMenuCheck.getByRole('menuitem', { name: 'Split Editor Down', exact: true })).not.toHaveAttribute('aria-disabled', 'true')
    await expect(loadSalesVarsRegion).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(openMenus(page)).toHaveCount(0)
    await expect(loadSalesVarsRegion).toBeVisible()
  }

  // First click AND second click on User::BatchDate in main's docked Variables pane must stay on LoadSales and focus BatchDate.
  await batchDateInput.click()
  await expect(loadSalesVarsRegion).toBeVisible()
  await expect(batchDateInput).toBeFocused()
  await expect(page.getByLabel('Variable Name BatchTag', { exact: true })).toHaveCount(0)
  await batchDateInput.click()
  await expect(loadSalesVarsRegion).toBeVisible()
  await expect(batchDateInput).toBeFocused()

  // Same for the docked Properties pane opened through the Window menu: opening and clicking inside it keeps
  // LoadSales inspected instead of switching to CrossPlatformDemo.
  if (process.platform === 'darwin') {
    if (await ssisPane(page, 'properties').isVisible()) {
      await nativeLayout('ssisWindow.properties')
      await expect(ssisPane(page, 'properties')).toBeHidden()
    }
    await nativeLayout('ssisWindow.properties')
  } else {
    await menubar(page).getByRole('menuitem', { name: 'Window', exact: true }).click()
    const winMenuPopout = openMenus(page).first()
    await expect(winMenuPopout).toBeVisible()
    const propertiesItem = winMenuPopout.getByRole('menuitemcheckbox', { name: 'Properties', exact: true })
    if (await propertiesItem.getAttribute('aria-checked') === 'true') {
      await propertiesItem.click()
      await expect(ssisPane(page, 'properties')).toBeHidden()
      await menubar(page).getByRole('menuitem', { name: 'Window', exact: true }).click()
      const reopenMenu = openMenus(page).first()
      await expect(reopenMenu).toBeVisible()
      const reopenItem = reopenMenu.getByRole('menuitemcheckbox', { name: 'Properties', exact: true })
      await expect(reopenItem).toHaveAttribute('aria-checked', 'false')
      await reopenItem.click()
    } else {
      await propertiesItem.click()
    }
  }
  const propsRegionPopout = ssisPane(page, 'properties')
  await expect(propsRegionPopout).toBeVisible({ timeout: 10_000 })
  const propsPickerPopout = propsRegionPopout.getByLabel('Inspected SSIS Object', { exact: true })
  await expect(propsPickerPopout.locator('option:checked')).toContainText(/LoadSales/)
  await propsRegionPopout.getByRole('button', { name: 'Pin Properties Target', exact: true }).click()
  await expect(propsRegionPopout.getByRole('button', { name: 'Unpin Properties Target', exact: true })).toBeVisible()
  await expect(propsPickerPopout.locator('option:checked')).toContainText(/LoadSales/)
  await expect(loadSalesVarsRegion).toBeVisible()
  await propsRegionPopout.getByRole('button', { name: 'Unpin Properties Target', exact: true }).click()
  await expect(propsRegionPopout.getByRole('button', { name: 'Pin Properties Target', exact: true })).toBeVisible()
  await expect(propsPickerPopout.locator('option:checked')).toContainText(/LoadSales/)
  await expect(loadSalesVarsRegion).toBeVisible()

  // Clicking CrossPlatformDemo's editor tab in main DOES switch active package and Variables back to CrossPlatformDemo.
  await ssisDocumentTab(page, /CrossPlatformDemo\.dtsx/).first().click()
  await expect(page.getByRole('region', { name: 'Package Variables — CrossPlatformDemo.dtsx', exact: true })).toBeVisible({ timeout: 10_000 })

  // Choosing Window > Split Editor Right straight after returning from the LoadSales popout splits Main's editor,
  // and returning from LoadSales again enables Window > Join All Editor Groups to join Main back to one group.
  if (process.platform !== 'darwin') {
    await dtsxPopout.bringToFront()
    await popoutCfCanvas.click({ position: { x: 40, y: 40 } })
    await expect(loadSalesVarsRegion).toBeVisible({ timeout: 10_000 })
    await page.bringToFront()
    await menubar(page).getByRole('menuitem', { name: 'Window', exact: true }).click()
    const winSplitMenu = openMenus(page).first()
    await expect(winSplitMenu).toBeVisible()
    await winSplitMenu.getByRole('menuitem', { name: 'Split Editor Right', exact: true }).click()
    await expect(ssisEditorGroups(page)).toHaveCount(2, { timeout: 10_000 })
    await expect(page.getByRole('region', { name: 'Package Variables — CrossPlatformDemo.dtsx', exact: true })).toBeVisible({ timeout: 10_000 })

    await dtsxPopout.bringToFront()
    await popoutCfCanvas.click({ position: { x: 40, y: 40 } })
    await expect(loadSalesVarsRegion).toBeVisible({ timeout: 10_000 })
    await page.bringToFront()
    await menubar(page).getByRole('menuitem', { name: 'Window', exact: true }).click()
    const winJoinMenu = openMenus(page).first()
    await expect(winJoinMenu).toBeVisible()
    await expect(winJoinMenu.getByRole('menuitem', { name: 'Split Editor Right', exact: true })).toHaveAttribute('aria-disabled', 'true')
    const joinItem = winJoinMenu.getByRole('menuitem', { name: 'Join All Editor Groups', exact: true })
    await expect(joinItem).not.toHaveAttribute('aria-disabled', 'true')
    await joinItem.click()
    await expect(ssisEditorGroups(page)).toHaveCount(1, { timeout: 10_000 })
    await expect(page.getByRole('region', { name: 'Package Variables — CrossPlatformDemo.dtsx', exact: true })).toBeVisible({ timeout: 10_000 })
  }

  await page.getByRole('region', { name: 'Package Variables — CrossPlatformDemo.dtsx', exact: true }).getByRole('button', { name: 'Close Variables', exact: true }).click()
  await expect(ssisPane(page, 'variables')).toBeHidden({ timeout: 10_000 })
  await propsRegionPopout.getByRole('button', { name: 'Close Properties', exact: true }).click()
  await expect(propsRegionPopout).toBeHidden({ timeout: 10_000 })
  await ssisDocumentTab(page, /CrossPlatformDemo\.dtsx/).first().getByRole('button', { name: /^Close / }).click()
  await expect(ssisDocumentTab(page, /CrossPlatformDemo\.dtsx/)).toHaveCount(0)

  // Open ScriptMain.cs and pop it out into its own OS popout window as well.
  const popoutScriptsFolder = page.getByRole('treeitem', { name: /Externalized Scripts/ }).first()
  if ((await popoutScriptsFolder.getAttribute('aria-expanded')) !== 'true') {
    await popoutScriptsFolder.click()
  }
  const popoutScriptRow = page.getByRole('treeitem', { name: /EnrichRates/ }).first()
  await expect(popoutScriptRow).toBeVisible({ timeout: 10_000 })
  await popoutScriptRow.dblclick()
  await expect(page.getByRole('region', { name: /C# Script Editor:/ })).toBeVisible({ timeout: 15_000 })
  const scriptTabForPopout = ssisDocumentTab(page, /EnrichRates/).first()
  await expect(scriptTabForPopout).toBeVisible({ timeout: 15_000 })
  const csPopoutPromise = application.waitForEvent('window', { timeout: 30_000 })
  csPopoutPromise.catch(() => {})
  await scriptTabForPopout.click({ button: 'right' })
  const csTabMenu = openMenus(page).first()
  await expect(csTabMenu).toBeVisible()
  await csTabMenu.getByRole('menuitem', { name: 'Move into New Window', exact: true }).click()
  const csPopout = await csPopoutPromise
  csPopout.setDefaultTimeout(20_000)
  csPopout.on('pageerror', error => failures.push(error.message))
  await expect(csPopout.locator('[data-workspace="ssis-popout"]').first()).toBeVisible({ timeout: 20_000 })
  await expect(csPopout.getByRole('region', { name: /C# Script Editor:/ })).toBeVisible({ timeout: 20_000 })

  // Switch Main Window to SQL Workbench while the popped-out LoadSales.dtsx stays live & interactive!
  await page.bringToFront()
  await page.keyboard.press('ControlOrMeta+Shift+w')
  await expect(page.locator('[data-workspace="sql"]')).toHaveAttribute('data-active', 'true', { timeout: 10_000 })
  await expect(editorSurface(page).first()).toBeVisible()

  // Edit & keyboard-undo inside the popped-out LoadSales.dtsx while Main Window stays on SQL Workbench.
  await dtsxPopout.bringToFront()
  const popoutToolbox = dtsxPopout.getByRole('complementary', { name: 'SSIS Toolbox' })
  await expect(popoutToolbox).toBeVisible({ timeout: 10_000 })
  await popoutToolbox.locator('[data-ssis-toolbox-kind="ExecuteSql"]').dblclick()
  const popoutDesignerToolbar = dtsxPopout.getByRole('toolbar', { name: /LoadSales.*designer toolbar/ })
  const popoutUndoBtn = toolbarAction(popoutDesignerToolbar, /Undo/)
  const popoutRedoBtn = toolbarAction(popoutDesignerToolbar, /Redo/)
  await expect(popoutUndoBtn).toBeEnabled({ timeout: 10_000 })
  await popoutCfCanvas.focus()
  await dtsxPopout.keyboard.press('ControlOrMeta+z')
  await expect(popoutRedoBtn).toBeEnabled({ timeout: 10_000 })
  // Main Window must still be on SQL Workbench untouched.
  await expect(page.locator('[data-workspace="sql"]')).toHaveAttribute('data-active', 'true')

  // Docking SSIS popouts back into Main Window automatically switches Main back to SSIS Studio (UI-532).
  await dockQueryPopoutBack(dtsxPopout)
  await expect(page.locator('[data-workspace="ssis"]')).toHaveAttribute('data-active', 'true', { timeout: 10_000 })
  await dockQueryPopoutBack(csPopout)
  await page.bringToFront()
  await expect(page.locator('[data-workspace="ssis"]')).toHaveAttribute('data-active', 'true', { timeout: 10_000 })
  await expect(ssisDocumentTab(page, /LoadSales\.dtsx/).first()).toBeVisible({ timeout: 10_000 })
  await expect(ssisDocumentTab(page, /EnrichRates/).first()).toBeVisible({ timeout: 10_000 })
  console.log('SSIS Studio smoke [10c/12]: Solution Explorer chrome parity & live SSIS .dtsx/.cs OS popouts alongside SQL Workbench verified.')

  // 11. Pure-.NET .ispac Build Output Verification (without dirtying source .dtsx) & Deploy/Import OS DialogWindows.
  await overviewTab.click()
  await expect(overview).toBeVisible()
  await salesCard.getByRole('button', { name: /Build & Deploy/ }).click()
  const deployWin = await dialogWindow(application, /Build & Deploy SalesEtl\.ispac/)
  const deployDialog = deployWin.getByRole('dialog', { name: /Build & Deploy SalesEtl\.ispac/ })
  await expect(deployDialog).toBeVisible()
  await expect(deployWin.getByRole('button', { name: 'Maximize Window', exact: true })).toBeVisible()
  await deployDialog.getByRole('button', { name: 'Build .ispac', exact: true }).click()
  const builtHeading = deployDialog.locator('strong', { hasText: /^Built .*SalesEtl\.ispac$/ })
  await expect(builtHeading).toBeVisible({ timeout: 30000 })
  const builtText = (await builtHeading.textContent()) ?? ''
  const builtRelPath = builtText.replace(/^Built\s+/, '').trim()
  const resolvedIspacPath = resolve(workspaceDir, builtRelPath)

  const ispacBytes = await readFile(resolvedIspacPath)
  expect(ispacBytes.length).toBeGreaterThan(200)
  // OPC .ispac is a ZIP archive starting with PK\x03\x04.
  expect(ispacBytes[0]).toBe(0x50)
  expect(ispacBytes[1]).toBe(0x4b)
  // Source LoadSales.dtsx must remain byte-for-byte untouched by .ispac build.
  const dtsxAfterBuild = await readFile(fixture.dtsxPath, 'utf8')
  expect(dtsxAfterBuild).toBe(dtsxBeforeBuild)

  await clickToClose(deployDialog.getByRole('button', { name: 'Close', exact: true }))
  await dialogClosed(deployWin, /Build & Deploy SalesEtl\.ispac/)

  // 11b. PR 7 — Multi-Solution Open, Distinct Root Colors & Aliases, Favorites Band & Scoped Close.
  await application.evaluate(({ dialog }, nextSlnPath) => {
    globalThis.__ssisOpenQueue = [nextSlnPath]
    dialog.showOpenDialog = async () => {
      const next = globalThis.__ssisOpenQueue.shift()
      return next ? { canceled: false, filePaths: [next] } : { canceled: true, filePaths: [] }
    }
  }, secondaryFixture.slnPath)
  const explorerPane = ssisPane(page, 'solutionExplorer')
  await explorerPane.getByRole('button', { name: 'Open Another Solution or Project', exact: true }).click()
  const solutionRoots = explorerPane.locator('[role="tree"] [data-ssis-node-kind="solution"]')
  await expect(solutionRoots).toHaveCount(2, { timeout: 20_000 })

  // Open RefreshOps.dtsx from NorthwindOps while LoadSales.dtsx from ContosoEtl remains open.
  const refreshOpsRow = explorerPane.locator('[role="treeitem"]', { hasText: 'RefreshOps.dtsx' }).first()
  await expect(refreshOpsRow).toBeVisible({ timeout: 10_000 })
  await refreshOpsRow.dblclick()
  const refreshOpsTab = ssisDocumentTab(page, /RefreshOps\.dtsx/).first()
  const loadSalesMultiTab = ssisDocumentTab(page, /LoadSales\.dtsx/).first()
  await expect(refreshOpsTab).toBeVisible({ timeout: 15_000 })
  await expect(loadSalesMultiTab).toBeVisible({ timeout: 15_000 })

  // The lists of both solutions and their projects fit beside the search's categories and its count too.
  await page.keyboard.press('ControlOrMeta+Shift+f')
  await searchDock.getByRole('radio', { name: 'Find in Solution', exact: true }).click()
  await solutionSearch.fill('staging.Sales')
  await searchDock.getByRole('button', { name: 'Find', exact: true }).click()
  await expect(searchResults).toContainText('Prepare Staging', { timeout: 15_000 })
  await expect(searchDock.getByRole('combobox')).toHaveCount(2)
  expect(await searchDockFaults(searchDock, searchDockWidths)).toEqual([])
  expect(await shortSearchCategories(searchDock, 1130)).toEqual([])
  await ssisPaneMenuButton(page, 'search').click()
  await openMenus(page).first().getByRole('menuitem', { name: 'Close', exact: true }).click()
  await expect(searchDock).toBeHidden()

  // Assign distinct color, alias & favorite to ContosoEtl via Solution Explorer context menu.
  await solutionRoots.filter({ hasText: 'ContosoEtl' }).first().click({ button: 'right' })
  const contosoMenu = openMenus(page).first()
  await expect(contosoMenu).toBeVisible()
  await contosoMenu.getByRole('menuitem', { name: 'Set Color and Alias…', exact: true }).click()
  const appearanceDialog = page.locator('[data-ssis-appearance-dialog]')
  await expect(appearanceDialog).toBeVisible({ timeout: 10_000 })
  const appearanceBounds = () => Promise.all([appearanceDialog, ...['Red Solution Color', 'Save', 'Cancel'].map(name => appearanceDialog.getByRole('button', { name, exact: true }))].map(item => item.boundingBox()))
  const defaultBounds = await appearanceBounds()
  await appearanceDialog.getByLabel('Custom Solution Color', { exact: true }).fill('#d946ef')
  await expect(appearanceDialog.getByText(/Custom \(#d946ef\)/)).toBeVisible()
  expect(await appearanceBounds()).toEqual(defaultBounds)
  await appearanceDialog.locator('#ssis-solution-alias').fill('Finance Prod')
  await appearanceDialog.getByRole('button', { name: 'Red Solution Color', exact: true }).click()
  await appearanceDialog.getByRole('checkbox', { name: 'Save to Favorites' }).check()
  await appearanceDialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(appearanceDialog).toBeHidden({ timeout: 10_000 })

  // Assign distinct color, alias & favorite to NorthwindOps via Solution Explorer context menu.
  await solutionRoots.filter({ hasText: 'NorthwindOps' }).first().click({ button: 'right' })
  const northwindMenu = openMenus(page).first()
  await expect(northwindMenu).toBeVisible()
  await northwindMenu.getByRole('menuitem', { name: 'Set Color and Alias…', exact: true }).click()
  await expect(appearanceDialog).toBeVisible({ timeout: 10_000 })
  await appearanceDialog.locator('#ssis-solution-alias').fill('Ops Staging')
  await appearanceDialog.getByRole('button', { name: 'Blue Solution Color', exact: true }).click()
  await appearanceDialog.getByRole('checkbox', { name: 'Save to Favorites' }).check()
  await appearanceDialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(appearanceDialog).toBeHidden({ timeout: 10_000 })

  // Verify Favorites pinned band shows both aliased solutions and both tabs carry distinct --tab-accent values.
  const favBand = explorerPane.locator('[data-ssis-favorites-band]')
  await expect(favBand).toBeVisible({ timeout: 10_000 })
  await expect(favBand).toContainText('Finance Prod')
  await expect(favBand).toContainText('Ops Staging')
  await page.mouse.move(0, 0)
  const finance = favBand.getByRole('button', { name: 'Finance Prod (open)', exact: true })
  const openDot = finance.getByTitle('Currently open')
  await expect(openDot).toBeVisible()
  const [dotBox, rowBox] = await Promise.all([openDot.boundingBox(), finance.locator('..').boundingBox()])
  expect(rowBox.x + rowBox.width - dotBox.x - dotBox.width).toBeLessThanOrEqual(12)
  await finance.hover()
  await expect(openDot).toBeHidden()
  await page.mouse.move(0, 0)
  await finance.focus()
  await expect(openDot).toBeHidden()
  await page.keyboard.press('Tab')
  const editFavorite = favBand.getByRole('button', { name: 'Set Color and Alias for Finance Prod' })
  await expect(editFavorite).toBeFocused()
  await expect(editFavorite.locator('..')).toHaveCSS('opacity', '1')
  await page.keyboard.press('Tab')
  await expect(favBand.getByRole('button', { name: 'Remove Finance Prod from Favorites' })).toBeFocused()
  const loadSalesAccentEl = loadSalesMultiTab.locator('[data-tab-accent]').first()
  const refreshOpsAccentEl = refreshOpsTab.locator('[data-tab-accent]').first()
  await expect(loadSalesAccentEl).toBeVisible({ timeout: 10_000 })
  await expect(refreshOpsAccentEl).toBeVisible({ timeout: 10_000 })
  const accentA = await loadSalesAccentEl.evaluate(el => getComputedStyle(el).getPropertyValue('--tab-accent').trim())
  const accentB = await refreshOpsAccentEl.evaluate(el => getComputedStyle(el).getPropertyValue('--tab-accent').trim())
  expect(accentA).toBeTruthy()
  expect(accentB).toBeTruthy()
  expect(accentA).not.toBe(accentB)

  // Close Ops Staging (NorthwindOps) and verify ContosoEtl's LoadSales.dtsx tab stays alive!
  await solutionRoots.filter({ hasText: 'Ops Staging' }).first().click({ button: 'right' })
  const closeOpsMenu = openMenus(page).first()
  await expect(closeOpsMenu).toBeVisible()
  await closeOpsMenu.getByRole('menuitem', { name: 'Close Solution', exact: true }).click()
  await expect(solutionRoots).toHaveCount(1, { timeout: 15_000 })
  await expect(refreshOpsTab).toHaveCount(0, { timeout: 10_000 })
  await expect(loadSalesMultiTab).toBeVisible()
  console.log('SSIS Studio smoke [11b/12]: Multi-solution add, root colors & aliases, Favorites band, tab accents, and scoped close verified.')

  // Also verify ImportSsisdbModal opens cleanly in its own maximizable OS DialogWindow.
  await overviewTab.click()
  await expect(overview).toBeVisible()
  await overview.getByRole('button', { name: 'Close Solution', exact: true }).click()
  await expect(startPage).toBeVisible()
  await startPage.getByRole('button', { name: /Import from SSISDB/ }).click()
  const importWin = await dialogWindow(application, /Import SSIS Project/)
  const importDialog = importWin.getByRole('dialog', { name: /Import SSIS Project/ })
  await expect(importDialog).toBeVisible()
  await expect(importWin.getByRole('button', { name: 'Maximize Window', exact: true })).toBeVisible()
  await clickToClose(importDialog.getByRole('button', { name: 'Cancel', exact: true }))
  await dialogClosed(importWin, /Import SSIS Project/)
  console.log('SSIS Studio smoke [11/12]: Pure-.NET .ispac build, untouched .dtsx, and Deploy/Import OS DialogWindows verified.')

  // 12. PR 8 — Cross-Workspace SQL Isolation + Multi-Solution Hot Exit v5 (2 solutions + colors/aliases/favorites + split/pinned SSIS tabs),
  //     plus Hot-Exit-OFF pinned-only parity & locked encrypted project graceful skip.
  // 12a. Seed an edited, pinned SQL query in SQL Workbench and verify SSIS Studio multi-solution + split/pin + Hot Exit v5 never disturbs it.
  await page.keyboard.press('ControlOrMeta+Shift+w')
  await expect(page.locator('[data-workspace="sql"]')).toHaveAttribute('data-active', 'true', { timeout: 10_000 })
  const sqlIsolationMarker = "SELECT 'sql-isolation-intact' AS marker"
  await editorTextbox(page).first().focus()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText(sqlIsolationMarker)
  await expect.poll(async () => (await activeGroupEditorText(page)).replaceAll('\u00a0', ' ')).toContain('sql-isolation-intact')
  const firstSqlTab = documentTab(page, /.+/).first()
  await firstSqlTab.getByRole('button', { name: /^Pin / }).click()
  await expect(firstSqlTab.getByRole('button', { name: /^Unpin / })).toBeVisible({ timeout: 10_000 })
  await page.keyboard.press('ControlOrMeta+Shift+w')
  await expect(page.locator('[data-workspace="ssis"]')).toHaveAttribute('data-active', 'true', { timeout: 10_000 })

  // Open BOTH Finance Prod (ContosoEtl) and Ops Staging (NorthwindOps) from Favorites.
  await startPage.getByRole('button', { name: /Finance Prod/ }).first().click()
  await expect(overview).toBeVisible({ timeout: 20_000 })
  await expect(overview.getByRole('heading', { level: 1 })).toHaveText('Finance Prod')
  await expect(favBand).toBeVisible({ timeout: 10_000 })
  await favBand.getByRole('button', { name: /Ops Staging/ }).first().click()
  await expect(solutionRoots).toHaveCount(2, { timeout: 20_000 })

  // Open LoadSales.dtsx (Finance Prod — expand SalesEtl's SSIS Packages folder if collapsed) and pin it, plus open RefreshOps.dtsx (Ops Staging) and split it right into Group 2.
  const salesPkgsFolder12 = explorerPane.locator('[role="treeitem"]', { hasText: /^SSIS Packages\s*2/ }).first()
  if ((await salesPkgsFolder12.getAttribute('aria-expanded')) !== 'true') {
    await salesPkgsFolder12.click()
  }
  const loadSalesRow12 = explorerPane.locator('[role="treeitem"]', { hasText: 'LoadSales.dtsx' }).first()
  await expect(loadSalesRow12).toBeVisible({ timeout: 10_000 })
  await loadSalesRow12.dblclick()
  const loadSalesTab12 = ssisDocumentTab(page, /LoadSales\.dtsx/).first()
  await expect(loadSalesTab12).toBeVisible({ timeout: 15_000 })
  await loadSalesTab12.getByRole('button', { name: /Pin LoadSales\.dtsx/ }).click()
  await expect(loadSalesTab12.getByRole('button', { name: /Unpin LoadSales\.dtsx/ })).toBeVisible({ timeout: 10_000 })

  const refreshOpsRow12 = explorerPane.locator('[role="treeitem"]', { hasText: 'RefreshOps.dtsx' }).first()
  await expect(refreshOpsRow12).toBeVisible({ timeout: 10_000 })
  await refreshOpsRow12.dblclick()
  const refreshOpsTab12 = ssisDocumentTab(page, /RefreshOps\.dtsx/).first()
  await expect(refreshOpsTab12).toBeVisible({ timeout: 15_000 })
  await refreshOpsTab12.click({ button: 'right' })
  const splitMenu12 = openMenus(page).first()
  await expect(splitMenu12).toBeVisible()
  await splitMenu12.getByRole('menuitem', { name: 'Split Right', exact: true }).click()
  await expect(ssisEditorGroups(page)).toHaveCount(2, { timeout: 10_000 })
  // In half a window every designer keeps Save, the Toolbox button and More Actions in view instead of scrolling them away.
  for (const name of [/LoadSales.*designer toolbar/, /RefreshOps.*designer toolbar/]) {
    const toolbar = page.getByRole('toolbar', { name }).first()
    for (const button of [/^Save/, 'Toggle SSIS Toolbox', 'More Actions']) {
      await expect.poll(async () => {
        const [bar, box] = await Promise.all([toolbar.boundingBox(), toolbar.getByRole('button', { name: button }).first().boundingBox()])
        return Boolean(bar && box && box.x >= bar.x && box.x + box.width <= bar.x + bar.width + 0.5)
      }, { message: `${name} keeps ${button} in view` }).toBe(true)
    }
  }
  // Neither those bars nor the run bars under them run past their edge or cover More Actions.
  for (const name of [/designer toolbar/, 'Local SSIS execution controls']) {
    const bars = page.getByRole('toolbar', { name }).filter({ visible: true })
    await expect(bars).toHaveCount(2)
    for (const bar of await bars.all()) await expect.poll(() => toolbarReach(bar), { message: `${name} in half a window` }).toEqual({ overflow: 0, covered: [] })
  }
  // Switch back to Finance Prod's LoadSales.dtsx locally in the renderer so ssisActiveWorkspaceIndex saves as 0 (not Main's stale last-opened solution).
  await loadSalesTab12.click()
  await expect(loadSalesTab12).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 })

  // Hold the first of two solution opens on each page. A second Reload Window, then Quit, must each capture
  // the full session even though the command arrives while SSIS Studio is still empty.
  const gate = await application.evaluateHandle(({ ipcMain }) => {
    const channel = 'varia:ssis-studio-restore-session', restore = ipcMain._invokeHandlers?.get(channel)
    if (!restore) throw new Error('Cannot hold the SSIS restore handler in this build.')
    let calls = 0, release
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (...args) => {
      if (++calls === 1 || calls === 3) {
        await new Promise(resolve => { release = resolve })
        release = undefined
      }
      return restore(...args)
    })
    return {
      waiting: () => !!release,
      resume: () => release(),
      dispose() {
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, restore)
        release?.()
      }
    }
  })
  const exited = new Promise(done => application.process().once('exit', done))
  try {
    const mainWindow = await application.browserWindow(page)
    for (const again of [false, true]) {
      await answerNext('Reload')
      const loaded = page.waitForEvent('load', { timeout: 30_000 })
      if (again) {
        // Even a raw reload with a dirty SQL query must wait before asking for consent. The original
        // checkpoint cannot be cleared while that dialog is open.
        await mainWindow.evaluate(win => new Promise(resolve => {
          win.webContents.once('will-prevent-unload', () => resolve())
          win.webContents.reload()
        }))
        expect(await page.evaluate(() => window.varia.runRole('reload'))).toMatchObject({
          ok: false, error: 'Wait for the saved tabs to reopen before reloading.'
        })
        await gate.evaluate(held => held.resume())
      } else await mainWindow.evaluate(win => win.webContents.send('varia:command', 'developer.reloadWindow'))
      await loaded
      await expect.poll(() => gate.evaluate(held => held.waiting()), { timeout: 30_000 }).toBe(true)
      await expect(page.getByRole('banner')).toBeVisible()
    }
    await application.evaluate(({ app }) => app.quit())
    // Round-trip through the page after Quit has been delivered and before releasing the second restore.
    await mainWindow.evaluate(win => win.webContents.executeJavaScript('0'))
  } finally { await gate.evaluate(held => held.dispose()) }
  await exited
  application = null

  const sessionJsonRaw = await readFile(workbenchProfile(profile, 'WorkbenchSession', 'session.json'), 'utf8')
  expect(sessionJsonRaw).not.toContain('<DTS:Executable')
  const sessionJson = JSON.parse(sessionJsonRaw)
  expect(sessionJson.version).toBe(5)
  expect(sessionJson.ssisWorkspaces).toHaveLength(2)
  expect(sessionJson.ssisActiveWorkspaceIndex).toBe(0)
  expect(sessionJson.ssisDocuments.length).toBeGreaterThanOrEqual(2)
  expect(sessionJson.ssisGroups).toBeDefined()

  const reopenStartMs = Date.now()
  application = await electron.launch(launchOptions)
  page = await application.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => failures.push(error.message))

  // First paint / shell chrome must appear immediately (non-blank) while Hot Exit v5 restores BOTH solutions and split/pinned tabs.
  await expect(page.getByRole('banner')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('tablist', { name: 'Workspace Switcher' }).getByRole('tab', { name: 'SSIS Studio' })).toHaveAttribute('aria-selected', 'true', { timeout: 15_000 })
  const reopenedExplorer = ssisPane(page, 'solutionExplorer')
  const reopenedRoots = reopenedExplorer.locator('[role="tree"] [data-ssis-node-kind="solution"]')
  await expect(reopenedRoots).toHaveCount(2, { timeout: 25_000 })
  await expect(reopenedExplorer.locator('[data-ssis-favorites-band]')).toContainText('Finance Prod')
  await expect(reopenedExplorer.locator('[data-ssis-favorites-band]')).toContainText('Ops Staging')
  await expect(ssisEditorGroups(page)).toHaveCount(2, { timeout: 20_000 })
  const restoredLoadSalesTab = ssisDocumentTab(page, /LoadSales\.dtsx/).first()
  const restoredRefreshOpsTab = ssisDocumentTab(page, /RefreshOps\.dtsx/).first()
  await expect(restoredLoadSalesTab).toBeVisible({ timeout: 20_000 })
  await expect(restoredRefreshOpsTab).toBeVisible({ timeout: 20_000 })
  await expect(restoredLoadSalesTab).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 })
  await expect(page.getByRole('contentinfo', { name: 'Status bar' })).toContainText('Finance Prod', { timeout: 10_000 })
  await expect(restoredLoadSalesTab.getByRole('button', { name: /Unpin LoadSales\.dtsx/ })).toBeVisible({ timeout: 10_000 })
  // The package shown has the keyboard, on its canvas and not on the panel it loaded in: nothing was clicked.
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')), { timeout: 20_000 }).toMatch(/^SSIS (Control|Data) Flow Canvas$/)
  // Distinct root colors survived Hot Exit v5 restore.
  const restoredAccentA = await restoredLoadSalesTab.locator('[data-tab-accent]').first().evaluate(el => getComputedStyle(el).getPropertyValue('--tab-accent').trim())
  const restoredAccentB = await restoredRefreshOpsTab.locator('[data-tab-accent]').first().evaluate(el => getComputedStyle(el).getPropertyValue('--tab-accent').trim())
  expect(restoredAccentA).toBeTruthy()
  expect(restoredAccentB).toBeTruthy()
  expect(restoredAccentA).not.toBe(restoredAccentB)
  // Persisted SSIS inner-panel split sizes survive full application reload.
  expect(await page.evaluate(() => localStorage.getItem('varia.split.ssis.pkg.outputDock'))).toBe(persistedTimelineSize)
  const reopenElapsedMs = Date.now() - reopenStartMs
  console.log(`SSIS Studio smoke [12a/12]: Hot Exit v5 restored 2 colored solutions + split/pinned tabs in ${reopenElapsedMs}ms.`)

  // Optional live visual sign-off screenshot capture (Dark & Light at 1920x1080) when VARIA_SSIS_SCREENSHOT_DIR is set.
  if (process.env.VARIA_SSIS_SCREENSHOT_DIR) {
    await resizeContent(application, page, 1920, 1080)
    await expect(ssisEditorGroups(page)).toHaveCount(2, { timeout: 10_000 })
    await page.screenshot({ path: join(process.env.VARIA_SSIS_SCREENSHOT_DIR, 'pr8-ssis-hot-exit-v5-dark.png') })
    await page.evaluate(() => window.varia.setThemePreference({ mode: 'light' }))
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe('light', { timeout: 10_000 })
    await page.screenshot({ path: join(process.env.VARIA_SSIS_SCREENSHOT_DIR, 'pr8-ssis-hot-exit-v5-light.png') })
    await page.evaluate(() => window.varia.setThemePreference({ mode: 'dark' }))
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe('dark', { timeout: 10_000 })
  }

  // Verify SQL Workbench tab & pin survived SSIS multi-solution open/split/pin/Hot-Exit completely intact.
  await page.keyboard.press('ControlOrMeta+Shift+w')
  await expect(page.locator('[data-workspace="sql"]')).toHaveAttribute('data-active', 'true', { timeout: 10_000 })
  await expect.poll(async () => (await activeGroupEditorText(page)).replaceAll('\u00a0', ' ')).toContain('sql-isolation-intact')
  await expect(documentTab(page, /.+/).first().getByRole('button', { name: /^Unpin / })).toBeVisible({ timeout: 10_000 })
  await page.keyboard.press('ControlOrMeta+Shift+w')
  await expect(page.locator('[data-workspace="ssis"]')).toHaveAttribute('data-active', 'true', { timeout: 10_000 })

  // 12b. Hot-Exit-OFF pinned-only parity + locked encrypted project graceful skip.
  // Open Project.params of unlocked encrypted project-sensitive-aes256 (sorted first under Finance Prod) and pin it (LoadSales.dtsx is also pinned; Ops Staging tabs stay unpinned).
  const encProjNode = reopenedExplorer.locator('[role="treeitem"]', { hasText: 'project-sensitive-aes256' }).first()
  await expect(encProjNode).toBeVisible({ timeout: 10_000 })
  if ((await encProjNode.getAttribute('aria-expanded')) !== 'true') {
    await encProjNode.click()
  }
  const encProjectParamsRow = reopenedExplorer.locator('[role="treeitem"]', { hasText: 'Project.params' }).first()
  await expect(encProjectParamsRow).toBeVisible({ timeout: 10_000 })
  await encProjectParamsRow.dblclick()
  const encParamsTab = ssisDocumentTab(page, /Project\.params — project-sensitive-aes256/).first()
  await expect(encParamsTab).toBeVisible({ timeout: 15_000 })
  await encParamsTab.getByRole('button', { name: /Pin Project\.params/ }).click()
  await expect(encParamsTab.getByRole('button', { name: /Unpin Project\.params/ })).toBeVisible({ timeout: 10_000 })

  // Turn Hot Exit OFF (pinnedOnly) and quit cleanly.
  expect(await page.evaluate(() => window.varia.updateSettings({ 'environment.documents.hotExit': false }))).toMatchObject({ ok: true })
  const exitedPinnedOnly = new Promise(done => application.process().once('exit', done))
  await application.evaluate(({ app }) => { setImmediate(() => app.quit()) })
  await exitedPinnedOnly
  application = null

  // Fail-closed check: only ContosoEtl.sln (owning pinned tabs) was kept; unpinned NorthwindOps.sln was NOT written.
  const pinnedOnlySession = JSON.parse(await readFile(workbenchProfile(profile, 'WorkbenchSession', 'session.json'), 'utf8'))
  expect(pinnedOnlySession.version).toBe(5)
  expect(pinnedOnlySession.ssisWorkspaces).toHaveLength(1)
  expect(pinnedOnlySession.ssisDocuments.every(d => d.pinned === true)).toBe(true)

  // Delete saved vault passwords so project-sensitive-aes256 reopens in `state: 'locked'` and triggers graceful skip + single notice.
  await rm(join(profile, 'ssis-project-passwords.json'), { force: true })

  application = await electron.launch(launchOptions)
  page = await application.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => failures.push(error.message))

  // With Hot Exit OFF, Main opens on SQL Workbench (not hijacked by background pinned SSIS restore).
  await expect(page.getByRole('banner')).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('[data-workspace="sql"]')).toHaveAttribute('data-active', 'true', { timeout: 15_000 })
  await page.keyboard.press('ControlOrMeta+Shift+w')
  await expect(page.locator('[data-workspace="ssis"]')).toHaveAttribute('data-active', 'true', { timeout: 10_000 })

  // Only Finance Prod restored; Ops Staging was excluded; LoadSales.dtsx is pinned; locked encrypted project tab skipped with a single non-blocking notice.
  const pinnedExplorer = ssisPane(page, 'solutionExplorer')
  await expect(pinnedExplorer.locator('[role="tree"] [data-ssis-node-kind="solution"]')).toHaveCount(1, { timeout: 25_000 })
  await expect(ssisDocumentTab(page, /LoadSales\.dtsx/).first()).toBeVisible({ timeout: 20_000 })
  await expect(ssisDocumentTab(page, /RefreshOps\.dtsx/)).toHaveCount(0)
  await expect(ssisDocumentTab(page, /Project\.params — project-sensitive-aes256/)).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('group', { name: 'Warning' }).filter({ hasText: /Some SSIS Studio items could not be restored.*locked project/i })).toHaveCount(1, { timeout: 15_000 })
  console.log('SSIS Studio smoke [12b/12]: Hot-Exit-OFF pinned-only parity, SQL isolation, and locked-project graceful skip verified.')

  expect(failures).toEqual([])
} finally {
  clearTimeout(watchdog)
  if (application) await application.close().catch(() => application.process()?.kill())
  await rm(profile, { recursive: true, force: true }).catch(() => {})
  await rm(workspaceDir, { recursive: true, force: true }).catch(() => {})
}
