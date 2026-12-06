import { useState } from 'react'
import { guideMetadata } from '../../../shared/help/catalog'
import { settingValueLabel } from '../../../shared/help/references'
import type { IconId } from '../../../shared/icons'
import { defaultTierBDisplayName } from '../../../shared/ssis-studio/scripts'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { revealSection } from '../kit/document-frame'
import { ssisStudioSampleModes, ssisStudioSampleSummary, type SsisStudioSampleMode } from './Samples'

export interface SsisWorkflowStage {
  readonly number: string
  readonly title: string
  readonly subtitle: string
  readonly icon: IconId
  readonly sectionId: string
  readonly summary: string
}

export const ssisWorkflowStages: readonly SsisWorkflowStage[] = [
  {
    number: '1',
    title: 'Open / Create',
    subtitle: 'Clean-Git .sln & Trust',
    icon: 'folder-opened',
    sectionId: 'projects',
    summary: 'Open an existing Visual Studio .sln, .slnx or .dtproj, or scaffold a Clean-Git project and unlock Workspace Trust when ready.'
  },
  {
    number: '2',
    title: 'Design & Lineage',
    subtitle: 'Toolbox & Schema Prop',
    icon: 'ssis-dataflow',
    sectionId: 'design',
    summary: 'Drag tasks from the SSIS Toolbox, trace column lineage across transforms and propagate schema changes in one undoable step.'
  },
  {
    number: '3',
    title: 'Shared Scripts & Blueprints',
    subtitle: 'Linked C# & Templates',
    icon: 'ssis-script',
    sectionId: 'reuse',
    summary: 'Share C# scripts across projects with binding contracts or stamp out reusable secret-stripped Blueprints into native .dtsx XML.'
  },
  {
    number: '4',
    title: 'Run, Data Viewers & Heat Map',
    subtitle: 'Live Tap & Gantt',
    icon: 'play',
    sectionId: 'run',
    summary: 'Run locally with Pause at Start, tap Data Flow buffers into GridView, and spot bottlenecks on the Heat Map and Gantt timeline.'
  },
  {
    number: '5',
    title: 'Lint, Diff & Env Matrix',
    subtitle: 'SSIS001-012 & PR Diff',
    icon: 'git-compare',
    sectionId: 'analyze',
    summary: 'Catch issues offline with SSIS001-SSIS012, audit DEV/QA/PROD SSISDB environments and review 4-layer semantic Git/PR diffs.'
  },
  {
    number: '6',
    title: 'Build & Deploy',
    subtitle: 'Clean .ispac to SSISDB',
    icon: 'ssis-deploy',
    sectionId: 'deploy',
    summary: 'Pack deterministic .ispac archives into bin/ without dirtying source .dtsx files, preview Pre-Deploy Diff and stream to SSISDB.'
  }
]

function useRevealSsisSection() {
  const { help } = useWorkbench()
  const { frame, route } = useServiceSnapshot(help)
  const sections = guideMetadata('ssis-studio').sections
  return (sectionId: string) => {
    help.setFrame(route, revealSection(frame, sections, sectionId))
  }
}

export function SsisWorkflowRoadmap() {
  const reveal = useRevealSsisSection()
  const [activeIndex, setActiveIndex] = useState(0)
  const active = ssisWorkflowStages[activeIndex] ?? ssisWorkflowStages[0]

  const selectStage = (index: number) => {
    setActiveIndex(index)
    reveal(ssisWorkflowStages[index]!.sectionId)
  }

  return (
    <figure className="help-ssis-hero" aria-label="End-to-end SSIS Studio workflow roadmap">
      <div className="help-ssis-hero-head">
        <div>
          <figcaption className="help-ssis-hero-title">End-to-End SSIS Studio Workflow</figcaption>
          <p className="help-ssis-hero-sub">Click any stage to jump directly to its visual walkthrough, or inspect Visual Studio SSDT compatibility.</p>
        </div>
        <button type="button" className="help-ssis-jump-compat" onClick={() => reveal('ssdt-compat')}>
          <Icon name="verified" />
          <span>SSDT Round-Trip Compatibility</span>
          <Icon name="arrow-right" />
        </button>
      </div>
      <div className="help-ssis-roadmap" role="group" aria-label="6-stage SSIS workflow stages">
        {ssisWorkflowStages.map((stage, index) => (
          <button
            key={stage.sectionId}
            type="button"
            className="help-ssis-stage"
            aria-pressed={index === activeIndex}
            data-workflow-target={stage.sectionId}
            onClick={() => selectStage(index)}
          >
            <div className="help-ssis-stage-top">
              <span className="help-ssis-stage-num">{stage.number}</span>
              <Icon name={stage.icon} />
            </div>
            <strong className="help-ssis-stage-title">{stage.title}</strong>
            <span className="help-ssis-stage-sub">{stage.subtitle}</span>
          </button>
        ))}
      </div>
      <div className="help-ssis-hero-foot" role="status">
        <Icon name={active.icon} />
        <span><strong>Stage {active.number} · {active.title}:</strong> {active.summary}</span>
      </div>
    </figure>
  )
}

interface FolderTreeEntry {
  readonly path: string
  readonly depth: number
  readonly icon: IconId
  readonly kind: 'ssdt' | 'varia'
  readonly note: string
}

const cleanGitTreeEntries: readonly FolderTreeEntry[] = [
  { path: 'ContosoEtl/', depth: 0, icon: 'folder-opened', kind: 'ssdt', note: 'Git repository root' },
  { path: 'SalesEtl.sln', depth: 1, icon: 'ssis-solution', kind: 'ssdt', note: 'Standard VS solution (.sln or .slnx)' },
  { path: 'SalesDW/SalesDW.dtproj', depth: 1, icon: 'project', kind: 'ssdt', note: 'Project Deployment Model manifest' },
  { path: 'SalesDW/OrdersLoad.dtsx', depth: 2, icon: 'ssis-package', kind: 'ssdt', note: 'Canonical logical XML (no noisy layout churn)' },
  { path: 'SalesDW/Project.params', depth: 2, icon: 'ssis-parameters', kind: 'ssdt', note: 'Project parameters (sensitive values masked)' },
  { path: 'SalesDW/DW.conmgr', depth: 2, icon: 'plug', kind: 'ssdt', note: 'Shared project connection manager' },
  { path: 'shared-scripts/AuditLogger/', depth: 1, icon: 'ssis-script', kind: 'varia', note: 'Linked C# script + varia.script.json contract' },
  { path: 'blueprints/StagingLoad/', depth: 1, icon: 'folder-library', kind: 'varia', note: 'Secret-stripped cross-project Blueprint template' },
  { path: '.varia/OrdersLoad.dtsx.varia.json', depth: 1, icon: 'json', kind: 'varia', note: 'Canvas layout, collapse state & script bindings' },
  { path: '.varia/linter.json', depth: 1, icon: 'law', kind: 'varia', note: 'Per-solution SSIS001-SSIS012 rule severities' }
]

export function SsisCleanGitTreeVisual() {
  return (
    <figure className="help-ssis-card">
      <div className="help-ssis-card-head">
        <figcaption className="help-ssis-card-title">
          <Icon name="list-tree" />
          <span>Clean-Git Solution Layout (ContosoEtl)</span>
        </figcaption>
        <div className="help-ssis-legend">
          <span className="help-ssis-pill is-success"><Icon name="check" /> Standard SSDT Files</span>
          <span className="help-ssis-pill is-info"><Icon name="layers" /> Varia Clean-Git Add-ons</span>
        </div>
      </div>
      <div className="help-ssis-tree" role="list" aria-label="Sample Clean-Git repository tree">
        {cleanGitTreeEntries.map(entry => (
          <div key={entry.path} className={`help-ssis-tree-row depth-${entry.depth}`} role="listitem">
            <span className="help-ssis-tree-name">
              <Icon name={entry.icon} />
              <code>{entry.path}</code>
            </span>
            <span className={entry.kind === 'ssdt' ? 'help-ssis-pill is-success' : 'help-ssis-pill is-info'}>
              {entry.kind === 'ssdt' ? 'SSDT Native' : 'Varia Add-on'}
            </span>
            <span className="help-ssis-tree-note">{entry.note}</span>
          </div>
        ))}
      </div>
      <p className="help-muted">Fictional solution layout. Moving cards or auto-laying out a canvas updates <code>.varia/*.varia.json</code> without dirtying <code>.dtsx</code> in Git; compiled binaries build cleanly into <code>bin/</code>.</p>
    </figure>
  )
}

interface TrustCapabilityRow {
  readonly label: string
  readonly detail: string
  readonly allowedInRestricted: boolean
}

const trustCapabilities: readonly TrustCapabilityRow[] = [
  { label: 'Browse .sln, .dtproj, .dtsx & Column Lineage', detail: 'Control Flow, Data Flow, Event Handlers and XML properties', allowedInRestricted: true },
  { label: 'Solution Search, Offline Linter & Roslyn Diagnostics', detail: 'SSIS001-SSIS012, Local File Semantic Diff and expression evaluation', allowedInRestricted: true },
  { label: 'Build C# Scripts, Test Connection & Metadata Refresh', detail: 'Requires Trust Folder to block untrusted MSBuild or outbound probes', allowedInRestricted: false },
  { label: 'Git/PR Diff, .ispac Deploy, Validate Package & Local Run', detail: 'Unlocks Git fetch, SSISDB deploy, Live Data Viewers and WinForms UI', allowedInRestricted: false }
]

export function SsisTrustModeVisual() {
  const { settings } = useWorkbench()
  const { values } = useServiceSnapshot(settings)
  const [mode, setMode] = useState<SsisStudioSampleMode>('restricted')
  const info = ssisStudioSampleSummary(mode)
  const isTrusted = mode !== 'restricted'
  const switcherState = settingValueLabel('ssisStudio.enabled', values)

  return (
    <figure className="help-ssis-card">
      <div className="help-ssis-card-head">
        <figcaption className="help-ssis-card-title">
          <Icon name={isTrusted ? 'workspace-trusted' : 'shield'} />
          <span>Interactive Workspace Trust &amp; Script Runtime Preview</span>
        </figcaption>
        <span className={isTrusted ? 'help-ssis-pill is-success' : 'help-ssis-pill is-warning'}>
          <Icon name={isTrusted ? 'unlock' : 'lock'} />
          <span>{isTrusted ? 'Trusted Folder: ContosoEtl' : 'Restricted Mode: ContosoEtl'}</span>
        </span>
      </div>

      <div className="help-sample-controls" role="group" aria-label="Preview Workspace Trust state">
        {ssisStudioSampleModes.map(item => (
          <button key={item.id} type="button" aria-pressed={item.id === mode} onClick={() => setMode(item.id)}>
            {item.label}
          </button>
        ))}
      </div>

      <div className="help-ssis-cap-grid" role="list" aria-label="Workspace Trust capabilities">
        {trustCapabilities.map(cap => {
          const allowed = isTrusted || cap.allowedInRestricted
          return (
            <div key={cap.label} className="help-ssis-cap-row" role="listitem">
              <div className="help-ssis-cap-main">
                <strong>{cap.label}</strong>
                <span>{cap.detail}</span>
              </div>
              <span className={allowed ? 'help-ssis-pill is-success' : 'help-ssis-pill is-warning'}>
                <Icon name={allowed ? 'pass' : 'lock'} />
                <span>{allowed ? 'Available' : 'Blocked until trusted'}</span>
              </span>
            </div>
          )
        })}
      </div>

      <div className="help-ssis-runtime-strip">
        <strong>Active Script Target:</strong> <span>{info.scriptRuntime}</span>
      </div>
      <p role="status" className="help-ssis-status-line">{info.guidance}</p>
      <p className="help-muted">Honors your Enable SSIS Studio workspace setting ({switcherState}). Fictional preview only: never trusts folders, compiles scripts or connects to servers.</p>
    </figure>
  )
}

export function SsisToolboxAndSchemaVisual() {
  const [propagated, setPropagated] = useState(true)

  const hops = [
    {
      name: 'OLE DB Source',
      sub: 'dbo.Orders',
      icon: 'database' as IconId,
      before: 'CustomerName wstr(50)',
      after: 'CustomerName wstr(200)',
      badge: propagated ? 'Source Refreshed' : 'Current XML',
      tone: propagated ? 'is-info' : 'is-neutral'
    },
    {
      name: 'Derived Column',
      sub: 'NormalizeName',
      icon: 'ssis-expression' as IconId,
      before: 'wstr(50) pass-through',
      after: 'wstr(200) auto-widened',
      badge: propagated ? 'Auto-Propagated' : 'Stale Downstream',
      tone: propagated ? 'is-success' : 'is-warning'
    },
    {
      name: 'Lookup',
      sub: 'DimCustomer',
      icon: 'search' as IconId,
      before: 'Join key wstr(50)',
      after: 'Join key wstr(200)',
      badge: propagated ? 'Auto-Propagated' : 'Width Mismatch',
      tone: propagated ? 'is-success' : 'is-warning'
    },
    {
      name: 'OLE DB Destination',
      sub: 'FactOrders',
      icon: 'table' as IconId,
      before: 'External col wstr(50)',
      after: 'External col wstr(200)',
      badge: propagated ? '1-Click Undo Ready' : 'Drift Detected',
      tone: propagated ? 'is-success' : 'is-critical'
    }
  ]

  return (
    <div className="help-ssis-split">
      <figure className="help-ssis-card">
        <div className="help-ssis-card-head">
          <figcaption className="help-ssis-card-title">
            <Icon name="ssis-controlflow" />
            <span>Control Flow + SSIS Toolbox</span>
          </figcaption>
          <span className="help-ssis-pill is-neutral">Drag or Double-Click</span>
        </div>

        <div className="help-ssis-designer-mini">
          <div className="help-ssis-toolbox-mini" aria-label="Miniature SSIS Toolbox">
            <div className="help-ssis-mini-head">SSIS Toolbox</div>
            <div className="help-ssis-tool-item"><Icon name="database" /><span>Execute SQL Task</span></div>
            <div className="help-ssis-tool-item is-selected"><Icon name="ssis-dataflow" /><span>Data Flow Task</span></div>
            <div className="help-ssis-tool-item"><Icon name="ssis-container" /><span>Sequence Container</span></div>
            <div className="help-ssis-tool-item"><Icon name="ssis-script" /><span>Script Task (C#)</span></div>
            <div className="help-ssis-mini-head">Installed Extensions (Win)</div>
            <div className="help-ssis-tool-item"><Icon name="cloud-download" /><span>Azure Blob Task</span></div>
          </div>

          <div className="help-ssis-canvas-mini" aria-label="Miniature Control Flow canvas">
            <div className="help-ssis-node">
              <div className="help-ssis-node-head"><Icon name="database" /><strong>Truncate Staging</strong></div>
              <span className="help-ssis-node-meta">Monaco T-SQL + Live IntelliSense</span>
            </div>

            <div className="help-ssis-edge-row">
              <span className="help-ssis-pill is-success"><Icon name="arrow-down" /> Success</span>
            </div>

            <div className="help-ssis-node is-accent">
              <div className="help-ssis-node-head"><Icon name="ssis-dataflow" /><strong>Load Orders</strong></div>
              <span className="help-ssis-node-meta">Double-click to open Data Flow</span>
            </div>

            <div className="help-ssis-branch-row">
              <div className="help-ssis-branch">
                <span className="help-ssis-pill is-critical"><Icon name="arrow-down" /> Failure</span>
                <div className="help-ssis-node is-compact">
                  <div className="help-ssis-node-head"><Icon name="ssis-script" /><strong>AuditLogger</strong></div>
                </div>
              </div>
              <div className="help-ssis-branch">
                <span className="help-ssis-pill is-info"><Icon name="arrow-down" /> Completion</span>
                <div className="help-ssis-node is-compact">
                  <div className="help-ssis-node-head"><Icon name="archive" /><strong>Archive Batch</strong></div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <p className="help-muted">Windows Trusted Mode discovers 3rd-party extensions with runtime-extracted icons and falls back seamlessly to Calm Pro icons off Windows.</p>
      </figure>

      <figure className="help-ssis-card">
        <div className="help-ssis-card-head">
          <figcaption className="help-ssis-card-title">
            <Icon name="ssis-dataflow" />
            <span>Data Flow + Downstream Schema Propagation</span>
          </figcaption>
          <div className="help-ssis-inline-toggle" role="group" aria-label="Schema propagation state">
            <button type="button" aria-pressed={!propagated} onClick={() => setPropagated(false)}>Before Propagate</button>
            <button type="button" aria-pressed={propagated} onClick={() => setPropagated(true)}>After Propagate</button>
          </div>
        </div>

        <div className="help-ssis-prop-banner">
          <Icon name={propagated ? 'pass' : 'refresh'} />
          <span>
            {propagated
              ? 'Applied 3 downstream hops for CustomerName (wstr(50) to wstr(200)) as one undoable DataFlowHistory step.'
              : 'Refresh Metadata widened CustomerName from wstr(50) to wstr(200) — 3 downstream hops need propagation.'}
          </span>
        </div>

        <div className="help-ssis-pipeline" role="list" aria-label="Data Flow schema propagation hops">
          {hops.map((hop, index) => (
            <div key={hop.name} className="help-ssis-hop-wrap" role="listitem">
              <div className="help-ssis-hop">
                <div className="help-ssis-hop-left">
                  <Icon name={hop.icon} />
                  <div>
                    <strong>{hop.name}</strong>
                    <span className="help-ssis-hop-sub">{hop.sub}</span>
                  </div>
                </div>
                <code className="help-ssis-hop-col">{propagated ? hop.after : hop.before}</code>
                <span className={`help-ssis-pill ${hop.tone}`}>{hop.badge}</span>
              </div>
              {index < hops.length - 1 && (
                <div className="help-ssis-hop-connector" aria-hidden="true">
                  <Icon name="arrow-down" />
                </div>
              )}
            </div>
          ))}
        </div>
        <p role="status" className="help-muted">
          {propagated
            ? 'In-memory transaction applied cleanly; press Undo to revert all hops together. Breaking column removals and Script Components are flagged for review rather than silently deleted.'
            : 'Explicit Refresh Metadata never runs automatically on open; review every hop before applying.'}
        </p>
      </figure>
    </div>
  )
}

export type SsisReuseKind = 'linked-script' | 'blueprint'

export interface SsisReuseComparison {
  readonly id: SsisReuseKind
  readonly label: string
  readonly badge: string
  readonly folder: string
  readonly whenInserted: string
  readonly updateModel: string
  readonly ssdtStory: string
  readonly bestFor: string
}

export const ssisReuseModes: readonly SsisReuseComparison[] = [
  {
    id: 'linked-script',
    label: 'Linked Shared Script',
    badge: 'Live-Synced on Build',
    folder: 'shared-scripts/AuditLogger/ (ScriptMain.cs + varia.script.json)',
    whenInserted: 'Inserts a live link referencing shared-scripts/ with per-package bindings ([SsisInput], [SsisOutput], [InputColumn], [OutputColumn]) stored in .varia.json. Use Shift-drag for an independent copy.',
    updateModel: 'Edit once in Monaco with Roslyn IntelliSense; every referencing package across all projects rebuilds from the shared source automatically. Use Detach to Local Copy any time to fork.',
    ssdtStory: 'Tier A (net472) compiles standard embedded VSTA BinaryCode into .ispac/.dtsx with zero GAC installs. Tier B (.NET 11) embeds a zero-GAC proxy shim.',
    bestFor: 'Shared C# helpers, logging, REST ingestion, custom checksums and business rules reused across many packages.'
  },
  {
    id: 'blueprint',
    label: 'Cross-Project Blueprint',
    badge: 'Expand & Copy into Pure .dtsx',
    folder: 'blueprints/StagingLoad/ (blueprint.json + fragment.dtsx.xml + layout.json)',
    whenInserted: 'Prompts to map Connection, Parameter, Variable and Data Flow Input Column slots, then expands into standard .dtsx XML with fresh DTSID, RefId, lineageId and VSTAProjectName values.',
    updateModel: 'Each inserted instance is independent standard SSIS XML. Run opt-in Check for Blueprint Updates to preview a semantic diff before choosing whether to pull template changes.',
    ssdtStory: '100% native Visual Studio SSDT and DTExec XML immediately after insertion — no Varia runtime dependency.',
    bestFor: 'Standardized staging patterns, audit wrappers, retry containers and reusable multi-task ETL skeletons.'
  }
]

export function getSsisReuseMode(id: SsisReuseKind): SsisReuseComparison {
  return ssisReuseModes.find(item => item.id === id) ?? ssisReuseModes[0]
}

export function SsisReuseWalkthroughVisual() {
  const [selected, setSelected] = useState<SsisReuseKind>('linked-script')
  const mode = getSsisReuseMode(selected)

  return (
    <div className="help-ssis-stack">
      <figure className="help-ssis-card">
        <div className="help-ssis-card-head">
          <figcaption className="help-ssis-card-title">
            <Icon name="ssis-script" />
            <span>3-Step Flow · Creating a Linked Shared Script</span>
          </figcaption>
          <span className="help-ssis-pill is-info">Zero GAC · Cross-Project</span>
        </div>

        <div className="help-ssis-steps-3" role="list" aria-label="Steps to create a linked shared script">
          <div className="help-ssis-step-box" role="listitem">
            <div className="help-ssis-step-head">
              <span className="help-ssis-stage-num">1</span>
              <strong>Externalize</strong>
            </div>
            <p>Open any Script Task or Script Component in Monaco with live Roslyn diagnostics and clean Git-tracked <code>.cs</code> files.</p>
            <code className="help-ssis-mini-code">scripts/OrdersLoad/AuditLogger/</code>
          </div>

          <div className="help-ssis-step-arrow" aria-hidden="true"><Icon name="arrow-right" /></div>

          <div className="help-ssis-step-box" role="listitem">
            <div className="help-ssis-step-head">
              <span className="help-ssis-stage-num">2</span>
              <strong>Share + Contract</strong>
            </div>
            <p>Move into <code>shared-scripts/AuditLogger/</code> and declare logical binding attributes instead of hardcoding package variable names.</p>
            <code className="help-ssis-mini-code">[SsisInput] [SsisOutput] [InputColumn]</code>
          </div>

          <div className="help-ssis-step-arrow" aria-hidden="true"><Icon name="arrow-right" /></div>

          <div className="help-ssis-step-box" role="listitem">
            <div className="help-ssis-step-head">
              <span className="help-ssis-stage-num">3</span>
              <strong>Insert Linked</strong>
            </div>
            <p>Drag from the Toolbox’s <strong>Solution Library</strong> into <code>SalesDW</code> or <code>BillingDW</code>, bind slots, or click <strong>Detach to Local Copy</strong> later.</p>
            <span className="help-ssis-pill is-success"><Icon name="link" /> Used by 4 packages · 2 projects</span>
          </div>
        </div>
      </figure>

      <figure className="help-ssis-card">
        <div className="help-ssis-card-head">
          <figcaption className="help-ssis-card-title">
            <Icon name="folder-library" />
            <span>Compare · Linked Shared Script vs. Cross-Project Blueprint</span>
          </figcaption>
          <span className={selected === 'linked-script' ? 'help-ssis-pill is-info' : 'help-ssis-pill is-success'}>{mode.badge}</span>
        </div>

        <div className="help-sample-controls" role="group" aria-label="Compare reuse mechanism">
          {ssisReuseModes.map(item => (
            <button key={item.id} type="button" aria-pressed={item.id === selected} onClick={() => setSelected(item.id)}>
              {item.label}
            </button>
          ))}
        </div>

        <dl className="help-ssis-compare-grid" role="status">
          <div className="help-ssis-compare-cell">
            <dt><Icon name="folder" /> Solution folder</dt>
            <dd><code>{mode.folder}</code></dd>
          </div>
          <div className="help-ssis-compare-cell">
            <dt><Icon name="insert" /> How insertion works</dt>
            <dd>{mode.whenInserted}</dd>
          </div>
          <div className="help-ssis-compare-cell">
            <dt><Icon name="sync" /> Propagating updates</dt>
            <dd>{mode.updateModel}</dd>
          </div>
          <div className="help-ssis-compare-cell">
            <dt><Icon name="verified" /> Visual Studio SSDT &amp; runtime</dt>
            <dd>{mode.ssdtStory}</dd>
          </div>
        </dl>
        <p className="help-muted"><strong>Best for:</strong> {mode.bestFor}</p>
      </figure>
    </div>
  )
}

export function SsisRunAndGanttVisual() {
  const [viewerPaused, setViewerPaused] = useState(false)
  const [bufferIndex, setBufferIndex] = useState(1)
  const [ganttSource, setGanttSource] = useState<'local' | 'ssisdb'>('ssisdb')

  const sampleRows = bufferIndex === 1
    ? [
        { key: '10421', customer: 'Contoso North', amount: '1,420.50', region: 'US-East' },
        { key: '10422', customer: 'Fabrikam West', amount: '890.00', region: 'US-West' },
        { key: '10423', customer: 'Northwind East', amount: '3,115.25', region: 'EU-West' }
      ]
    : [
        { key: '10424', customer: 'Adventure Retail', amount: '640.00', region: 'US-Central' },
        { key: '10425', customer: 'Tailspin Supply', amount: '2,280.75', region: 'AP-South' },
        { key: '10426', customer: 'Woodgrove Labs', amount: '510.10', region: 'EU-North' }
      ]

  const ganttBars = ganttSource === 'ssisdb'
    ? [
        { name: 'DF_Orders', container: 'Seq_LoadWarehouse', duration: '48.2s', rate: '184k rows/s', delta: '+42% vs avg', tone: 'is-critical', barClass: 'is-wide is-hot' },
        { name: 'DF_Customers', container: 'Seq_LoadWarehouse', duration: '11.4s', rate: '92k rows/s', delta: '-4% vs avg', tone: 'is-success', barClass: 'is-med is-cool' },
        { name: 'SQL_RefreshAggs', container: 'Post-Load', duration: '6.1s', rate: 'Critical Path', delta: '+3% vs avg', tone: 'is-info', barClass: 'is-tail is-accent' }
      ]
    : [
        { name: 'DF_Orders', container: 'Seq_LoadWarehouse', duration: '31.6s', rate: '210k rows/s', delta: 'Live Heat: High', tone: 'is-warning', barClass: 'is-wide is-warm' },
        { name: 'DF_Customers', container: 'Seq_LoadWarehouse', duration: '10.8s', rate: '96k rows/s', delta: 'Live Heat: Low', tone: 'is-success', barClass: 'is-med is-cool' },
        { name: 'SQL_RefreshAggs', container: 'Post-Load', duration: '5.4s', rate: 'In-Memory Run', delta: 'Succeeded', tone: 'is-info', barClass: 'is-tail is-accent' }
      ]

  return (
    <figure className="help-ssis-card">
      <div className="help-ssis-runbar" aria-label="Miniature SSIS Run Bar">
        <div className="help-ssis-runbar-group">
          <span className="help-ssis-pill is-success"><Icon name="play" /> Run: Package</span>
          <span className="help-ssis-pill is-warning"><Icon name="debug-pause" /> Pause at Start · PID 18420</span>
          <span className="help-ssis-pill is-info"><Icon name="eye" /> 1 Data Viewer</span>
          <span className="help-ssis-pill is-critical"><Icon name="pulse" /> Heat Map: On</span>
        </div>
        <span className="help-ssis-runbar-note">Windows · Varia.SsisHost (In-Memory)</span>
      </div>

      <div className="help-ssis-split">
        <div className="help-ssis-subpanel">
          <div className="help-ssis-card-head">
            <strong className="help-ssis-card-title"><Icon name="eye" /> Live Data Viewer · Derived Column to FactOrders</strong>
            <span className={viewerPaused ? 'help-ssis-pill is-warning' : 'help-ssis-pill is-running'}>
              {viewerPaused ? `Paused · Buffer #${bufferIndex}` : `Streaming · Buffer #${bufferIndex}`}
            </span>
          </div>
          <div className="help-sample-controls" role="group" aria-label="Sample Data Viewer controls">
            <button type="button" aria-pressed={viewerPaused} onClick={() => setViewerPaused(!viewerPaused)}>
              {viewerPaused ? 'Resume' : 'Pause'}
            </button>
            <button type="button" onClick={() => { setViewerPaused(true); setBufferIndex(index => index === 1 ? 2 : 1) }}>
              Next Buffer
            </button>
            <span className="help-ssis-pill is-neutral"><Icon name="debug-disconnect" /> Detach</span>
            <span className="help-ssis-pill is-neutral"><Icon name="export" /> Export CSV</span>
          </div>
          <table className="help-ssis-mini-table" aria-label="Fictional Data Viewer rows">
            <thead>
              <tr><th>OrderKey</th><th>CustomerName</th><th>NetAmount</th><th>Region</th></tr>
            </thead>
            <tbody>
              {sampleRows.map(row => (
                <tr key={row.key}>
                  <td><code>{row.key}</code></td>
                  <td>{row.customer}</td>
                  <td><code>{row.amount}</code></td>
                  <td>{row.region}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p role="status" className="help-muted">
            {viewerPaused
              ? `Backpressure active on Buffer #${bufferIndex} (fictional rows). Click Next Buffer to step or Resume to continue streaming.`
              : `Streaming bounded rows on Buffer #${bufferIndex} into GridView without mutating source .dtsx files.`}
          </p>
        </div>

        <div className="help-ssis-subpanel">
          <div className="help-ssis-card-head">
            <strong className="help-ssis-card-title"><Icon name="graph" /> Heat Map &amp; Parallel Container Gantt</strong>
            <div className="help-ssis-inline-toggle" role="group" aria-label="Gantt timeline source">
              <button type="button" aria-pressed={ganttSource === 'local'} onClick={() => setGanttSource('local')}>Local Run</button>
              <button type="button" aria-pressed={ganttSource === 'ssisdb'} onClick={() => setGanttSource('ssisdb')}>Imported SSISDB</button>
            </div>
          </div>

          <div className="help-ssis-gantt" role="list" aria-label="Sample parallel container Gantt bars">
            {ganttBars.map(bar => (
              <div key={bar.name} className="help-ssis-gantt-row" role="listitem">
                <div className="help-ssis-gantt-meta">
                  <strong>{bar.name}</strong>
                  <span className="help-ssis-hop-sub">{bar.container} · {bar.rate}</span>
                </div>
                <div className="help-ssis-gantt-track" aria-hidden="true">
                  <div className={`help-ssis-gantt-bar ${bar.barClass}`} />
                </div>
                <div className="help-ssis-gantt-stat">
                  <code>{bar.duration}</code>
                  <span className={`help-ssis-pill ${bar.tone}`}>{bar.delta}</span>
                </div>
              </div>
            ))}
          </div>
          <p className="help-muted">
            {ganttSource === 'ssisdb'
              ? 'Imported historical SSISDB execution compared against 30-run baseline medians (works on Windows, Linux and macOS).'
              : 'Live coalesce-safe spans captured locally via Varia.SsisHost; clicking any bar pans straight to that node on the canvas.'}
          </p>
        </div>
      </div>
    </figure>
  )
}

export function SsisAnalyzeTrioVisual() {
  return (
    <div className="help-ssis-trio">
      <figure className="help-ssis-card">
        <div className="help-ssis-card-head">
          <figcaption className="help-ssis-card-title"><Icon name="law" /><span>Offline Linter &amp; Validate</span></figcaption>
          <span className="help-ssis-pill is-success">Restricted-Safe</span>
        </div>
        <div className="help-ssis-problems" role="list" aria-label="Sample SSIS Problems dock">
          <div className="help-ssis-problem-row" role="listitem">
            <span className="help-ssis-pill is-warning">SSIS001</span>
            <span><code>SELECT *</code> in OLE DB Source (Orders)</span>
          </div>
          <div className="help-ssis-problem-row" role="listitem">
            <span className="help-ssis-pill is-warning">SSIS009</span>
            <span>OLE DB Destination not using Fast Load</span>
          </div>
          <div className="help-ssis-problem-row" role="listitem">
            <span className="help-ssis-pill is-info">SSIS006</span>
            <span>Multi-task package missing OnError handler</span>
          </div>
        </div>
        <p className="help-muted">Instant static checks (<code>SSIS001</code>–<code>SSIS012</code>) customized via <code>.varia/linter.json</code>, paired with on-demand Windows COM <strong>Validate Package</strong>.</p>
      </figure>

      <figure className="help-ssis-card">
        <div className="help-ssis-card-head">
          <figcaption className="help-ssis-card-title"><Icon name="ssis-environment" /><span>Multi-Server Env Matrix</span></figcaption>
          <span className="help-ssis-pill is-info">sql_variant Sync</span>
        </div>
        <table className="help-ssis-mini-table" aria-label="Sample SSISDB Environment Matrix">
          <thead>
            <tr><th>Parameter</th><th>SQL-DEV</th><th>SQL-QA</th><th>SQL-PROD</th></tr>
          </thead>
          <tbody>
            <tr>
              <td><code>BatchSize</code></td>
              <td><span className="help-ssis-pill is-success">Matched</span></td>
              <td><span className="help-ssis-pill is-info">Override</span></td>
              <td><span className="help-ssis-pill is-info">Override</span></td>
            </tr>
            <tr>
              <td><code>ApiKey</code></td>
              <td><span className="help-ssis-pill is-neutral">Masked</span></td>
              <td><span className="help-ssis-pill is-neutral">Masked</span></td>
              <td><span className="help-ssis-pill is-critical">Missing</span></td>
            </tr>
            <tr>
              <td><code>RetryLimit</code></td>
              <td><span className="help-ssis-pill is-success">Matched</span></td>
              <td><span className="help-ssis-pill is-warning">Type Drift</span></td>
              <td><span className="help-ssis-pill is-success">Matched</span></td>
            </tr>
          </tbody>
        </table>
        <p className="help-muted">Sensitive values stay masked in SQL; generates typed <code>sql_variant</code> T-SQL sync scripts or applies directly in Trusted Mode.</p>
      </figure>

      <figure className="help-ssis-card">
        <div className="help-ssis-card-head">
          <figcaption className="help-ssis-card-title"><Icon name="git-compare" /><span>4-Layer Semantic Git &amp; PR Diff</span></figcaption>
          <span className="help-ssis-pill is-neutral">github.com &amp; GHE</span>
        </div>
        <div className="help-ssis-mode-pills">
          <span className="help-ssis-pill is-info">Working Tree</span>
          <span className="help-ssis-pill is-neutral">Branch vs Branch</span>
          <span className="help-ssis-pill is-neutral">PR Link</span>
          <span className="help-ssis-pill is-neutral">Local File</span>
        </div>
        <div className="help-ssis-diff-mini" aria-label="Sample Semantic SSIS Diff">
          <div className="help-ssis-diff-prop">
            <span><code>CommandTimeout</code></span>
            <span><code>30</code> to <code>120</code></span>
          </div>
          <div className="help-ssis-diff-prop">
            <span><code>Password</code></span>
            <span className="help-ssis-pill is-neutral">[Encrypted value unchanged]</span>
          </div>
          <div className="help-ssis-diff-code">
            <div className="help-ssis-diff-rem">- SELECT * FROM dbo.Orders</div>
            <div className="help-ssis-diff-add">+ SELECT OrderId, CustomerName FROM dbo.Orders</div>
          </div>
        </div>
        <p className="help-muted">PixiJS graph overlays + Structured Property Table + Monaco Diff with smart <code>sql</code>, <code>googlesql</code> and <code>csharp</code> detection.</p>
      </figure>
    </div>
  )
}

export function SsisDeployPipelineVisual() {
  return (
    <figure className="help-ssis-card">
      <div className="help-ssis-card-head">
        <figcaption className="help-ssis-card-title">
          <Icon name="ssis-deploy" />
          <span>Deterministic Build, Pre-Deploy Diff &amp; SSISDB Deploy Flow</span>
        </figcaption>
        <span className="help-ssis-pill is-success">Zero Source .dtsx Mutation</span>
      </div>
      <div className="help-ssis-steps-3" role="list" aria-label="Build and deploy pipeline stages">
        <div className="help-ssis-step-box" role="listitem">
          <div className="help-ssis-step-head"><span className="help-ssis-stage-num">1</span><strong>Build into bin/</strong></div>
          <p>Packs deterministic <code>bin/Development/SalesDW.ispac</code> (or Package Deployment bundle) with compiled scripts injected into outputs only.</p>
        </div>
        <div className="help-ssis-step-arrow" aria-hidden="true"><Icon name="arrow-right" /></div>
        <div className="help-ssis-step-box" role="listitem">
          <div className="help-ssis-step-head"><span className="help-ssis-stage-num">2</span><strong>Pre-Deploy Diff</strong></div>
          <p>Compares local packages, parameters and connections against the live <code>SSISDB</code> catalog revision with sensitive fields redacted.</p>
        </div>
        <div className="help-ssis-step-arrow" aria-hidden="true"><Icon name="arrow-right" /></div>
        <div className="help-ssis-step-box" role="listitem">
          <div className="help-ssis-step-head"><span className="help-ssis-stage-num">3</span><strong>Stream or Import</strong></div>
          <p>Streams directly to <code>SSISDB.catalog.deploy_project</code> (with Error <code>27123</code> preflight) or reverse-engineers via <strong>Import from SSISDB / .ispac</strong>.</p>
        </div>
      </div>
    </figure>
  )
}

export type SsdtCompatCategory = 'all' | 'full' | 'enhanced' | 'limits'

export interface SsdtCompatItem {
  readonly id: string
  readonly artifact: string
  readonly category: Exclude<SsdtCompatCategory, 'all'>
  readonly statusLabel: string
  readonly icon: IconId
  readonly ssdtBehavior: string
  readonly runtimeBehavior: string
  readonly guidance: string
}

export const ssisSsdtCompatItems: readonly SsdtCompatItem[] = [
  {
    id: 'standard-files',
    artifact: '.sln / .slnx / .dtproj / .dtsx / Project.params / .conmgr',
    category: 'full',
    statusLabel: 'Full SSDT Round-Trip',
    icon: 'ssis-package',
    ssdtBehavior: '100% native Visual Studio SSDT format with zero proprietary XML extensions; teammates open, edit and save cleanly.',
    runtimeBehavior: 'Runs natively on DTExec and SSISDB (SQL Server 2019-2025) without any Varia dependency.',
    guidance: 'Safe for mixed teams where some engineers use Varia and others stay in Visual Studio SSDT.'
  },
  {
    id: 'varia-sidecars',
    artifact: '.varia/*.varia.json, .varia/linter.json, .varia/component-hints.json',
    category: 'enhanced',
    statusLabel: 'Safely Ignored by SSDT',
    icon: 'json',
    ssdtBehavior: 'Visual Studio SSDT ignores .varia/ completely; canvas layout, script bindings, lint rules and diff hints stay out of .dtsx XML.',
    runtimeBehavior: 'Not packaged into .ispac archives and never read by DTExec or SSISDB.',
    guidance: 'Commit .varia/ to Git so teammates share layouts and lint policies without merge noise in .dtsx.'
  },
  {
    id: 'blueprints',
    artifact: 'Cross-Project Blueprints (blueprints/)',
    category: 'full',
    statusLabel: 'Full SSDT Round-Trip',
    icon: 'folder-library',
    ssdtBehavior: 'Once inserted into a package, expands into 100% pure standard .dtsx XML with fresh DTSID, RefId, lineageId and VSTAProjectName values.',
    runtimeBehavior: 'Executes identically to hand-authored SSDT tasks on DTExec and SSISDB.',
    guidance: 'Template sources in blueprints/ are ignored by SSDT; instantiated tasks are indistinguishable from native SSDT XML.'
  },
  {
    id: 'tier-a-scripts',
    artifact: 'Tier A Shared & Externalized Scripts (net472)',
    category: 'full',
    statusLabel: 'Full SSDT Round-Trip',
    icon: 'ssis-script',
    ssdtBehavior: 'Compiles standard embedded VSTA BinaryCode into .ispac / built .dtsx with zero-GAC embedded AssemblyResolve.',
    runtimeBehavior: 'Runs natively inside Visual Studio SSDT, DTExec and SSISDB without installing DLLs into the SQL Server GAC.',
    guidance: 'Recommended default for maximum Visual Studio SSDT and enterprise SQL Server compatibility.'
  },
  {
    id: 'tier-b-scripts',
    artifact: `Tier B Modern ${defaultTierBDisplayName} Scripts`,
    category: 'enhanced',
    statusLabel: 'Runs on DTExec / SSISDB · Edit in Varia',
    icon: 'code',
    ssdtBehavior: 'Visual Studio VSTA only edits net472 scripts; edit Tier B C# source in Varia’s Roslyn Monaco editor.',
    runtimeBehavior: 'Runs on DTExec and SSISDB (zero GAC) via an embedded net472 proxy shim bridging to a .NET 11 worker (framework-dependent or self-contained win-x64).',
    guidance: 'Opt in when you need modern .NET 11 APIs or native NuGet packages; deliver via $Project::ProxyPath or SHA-256 Verified Cache.'
  },
  {
    id: 'dpapi-userkey',
    artifact: 'EncryptSensitiveWithUserKey / EncryptAllWithUserKey (DPAPI)',
    category: 'limits',
    statusLabel: 'Windows Same-User Only',
    icon: 'lock',
    ssdtBehavior: 'Windows DPAPI ties keys to the creating Windows user account; breaks on teammates’ machines and fails closed off Windows.',
    runtimeBehavior: 'Cross-platform .ispac builds and COM validation fail closed on UserKey payloads where DPAPI is unavailable.',
    guidance: 'Prefer DontSaveSensitive + SSISDB Environments (best for CI/CD) or EncryptSensitiveWithPassword for cross-machine, Linux and macOS teams.'
  },
  {
    id: 'winforms-local-auth',
    artifact: '3rd-Party WinForms Custom UIs, Local Run & SSISDB Deploy Auth',
    category: 'limits',
    statusLabel: 'Windows Runtime / Auth Limits',
    icon: 'ssis-host',
    ssdtBehavior: 'Authoring, Clean-Git editing, Linter, Semantic Diff, Env Matrix and .ispac builds work natively on Windows, Linux and macOS.',
    runtimeBehavior: 'Local execution, Live Data Viewers, COM Validate Package and WinForms IDtsTaskUI require Windows with an SSIS runtime. SSISDB deploy/import on box SQL Server requires Windows Auth or Kerberos (Error 27123).',
    guidance: 'Use Windows Auth / Kerberos for SSISDB server operations; local .ispac builds and T-SQL Environment Matrix scripts remain available under SQL Auth.'
  }
]

export const ssdtCompatFilters: readonly { readonly id: SsdtCompatCategory; readonly label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'full', label: 'Full SSDT Round-Trip' },
  { id: 'enhanced', label: 'Varia-Enhanced' },
  { id: 'limits', label: 'Windows / Auth Limits' }
]

export function filterSsdtCompatItems(category: SsdtCompatCategory): readonly SsdtCompatItem[] {
  return category === 'all' ? ssisSsdtCompatItems : ssisSsdtCompatItems.filter(item => item.category === category)
}

function compatPillClass(category: Exclude<SsdtCompatCategory, 'all'>): string {
  if (category === 'full') return 'help-ssis-pill is-success'
  if (category === 'enhanced') return 'help-ssis-pill is-info'
  return 'help-ssis-pill is-warning'
}

function compatPillIcon(category: Exclude<SsdtCompatCategory, 'all'>): IconId {
  if (category === 'full') return 'pass'
  if (category === 'enhanced') return 'layers'
  return 'warning'
}

export function SsisSsdtCompatMatrix() {
  const [filter, setFilter] = useState<SsdtCompatCategory>('all')
  const visible = filterSsdtCompatItems(filter)

  return (
    <figure className="help-ssis-card help-ssis-compat" aria-label="Visual Studio SSDT Round-Trip Compatibility Matrix">
      <div className="help-ssis-card-head">
        <div>
          <figcaption className="help-ssis-card-title">
            <Icon name="verified" />
            <span>Visual Studio SSDT &amp; Runtime Round-Trip Compatibility Matrix</span>
          </figcaption>
          <p className="help-ssis-hero-sub">What happens when a teammate opens your repository in Visual Studio SSDT or runs your packages on DTExec / SSISDB.</p>
        </div>
        <span className="help-ssis-pill is-neutral" role="status">
          Showing {visible.length} of {ssisSsdtCompatItems.length}
        </span>
      </div>

      <div className="help-ssis-filter-bar" role="group" aria-label="Filter Visual Studio SSDT compatibility">
        {ssdtCompatFilters.map(option => {
          const count = filterSsdtCompatItems(option.id).length
          return (
            <button
              key={option.id}
              type="button"
              className="help-ssis-filter-chip"
              aria-pressed={filter === option.id}
              onClick={() => setFilter(option.id)}
            >
              <span>{option.label}</span>
              <span className="help-ssis-chip-count">{count}</span>
            </button>
          )
        })}
      </div>

      <div className="help-ssis-compat-list" role="list" aria-label="SSDT compatibility rows">
        {visible.map(item => (
          <article key={item.id} className="help-ssis-compat-row" role="listitem">
            <div className="help-ssis-compat-head">
              <strong className="help-ssis-compat-artifact">
                <Icon name={item.icon} />
                <span>{item.artifact}</span>
              </strong>
              <span className={compatPillClass(item.category)}>
                <Icon name={compatPillIcon(item.category)} />
                <span>{item.statusLabel}</span>
              </span>
            </div>
            <dl className="help-ssis-compat-grid">
              <div>
                <dt>Visual Studio SSDT</dt>
                <dd>{item.ssdtBehavior}</dd>
              </div>
              <div>
                <dt>DTExec &amp; SSISDB Runtime</dt>
                <dd>{item.runtimeBehavior}</dd>
              </div>
            </dl>
            <p className="help-ssis-compat-tip"><strong>Team guidance:</strong> {item.guidance}</p>
          </article>
        ))}
      </div>
    </figure>
  )
}
