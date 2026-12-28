// PR 7E — Semantic SSIS Git Diff View (4-Layer + Symmetric Branch-to-Branch & GitHub/GHE PR Link
// + PixiJS Canvas Diff Overlay + Embedded Monaco Diff with 1-Click Language Override).
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { SsisWorkspaceSnapshot } from '../../../shared/ssis-studio/contracts'
import type { SsisDataFlowComponentDto, SsisDataFlowComponentKind, SsisDataFlowPathDto, SsisDataFlowRole } from '../../../shared/ssis-studio/dataflow'
import type {
  SsisBranchDiffListResult,
  SsisDiffCompareInput,
  SsisDiffControlFlowCanvasDto,
  SsisDiffDataFlowCanvasDto,
  SsisDiffLanguage,
  SsisDiffMode,
  SsisDiffOverlayKind,
  SsisDiffPickedFile,
  SsisGitChangedFile,
  SsisGitDiffContextResult,
  SsisPrDiffResolution,
  SsisSemanticDiffItemDto,
  SsisSemanticDiffPropertyDto,
  SsisSemanticDiffResultDto
} from '../../../shared/ssis-studio/diff'
import type { SsisExecutableDto, SsisExecutableKind, SsisPrecedenceConstraintDto, SsisConstraintEvalOp, SsisConstraintValue } from '../../../shared/ssis-studio/graph'
import { resolveBuiltin } from '../../../shared/theme/resolve'
import { useOptionalWorkbench, useServiceSnapshot } from '../core/WorkbenchContext'
import EmptyState from '../kit/EmptyState'
import { ZoomControls, ZoomStore } from '../kit/GraphZoom'
import ResizableDock from '../kit/ResizableDock'
import ResizableSplit from '../kit/ResizableSplit'
import SearchField from '../kit/SearchField'
import Segmented, { type Segment } from '../kit/Segmented'
import TabLabel from '../kit/TabLabel'
import Icon from '../Icon'
import { buildControlFlowScene } from './canvas/ControlFlowGraph'
import { buildDataFlowScene } from './canvas/DataFlowGraph'
import type { CanvasOverlays } from './canvas/canvas-overlays'
import type { SsisCanvasColors, SsisCanvasEngine, SsisCanvasOptions } from './canvas/SsisCanvasEngine'
import BarChoice from './BarChoice'
import MonacoDiffField from './MonacoDiffField'
import { SemanticDiffSessionStore } from './diff/SemanticDiffSessionStore'
import { solutionDisplayName } from './services/workspace-collection'
import { sortSsisByName } from './sort'
import ToolbarOverflow from './ToolbarOverflow'

export interface SemanticDiffInitialTarget {
  readonly solutionId?: string
  readonly projectId?: string
  readonly packageId?: string
  readonly relativePath?: string
  readonly initialMode?: SsisDiffMode
}

export interface SemanticDiffViewProps {
  readonly workspace: SsisWorkspaceSnapshot
  readonly workspaces?: readonly SsisWorkspaceSnapshot[]
  readonly initialTarget?: SemanticDiffInitialTarget
  readonly initialContext?: SsisGitDiffContextResult
  readonly initialResult?: SsisSemanticDiffResultDto
  readonly initialPrResolution?: SsisPrDiffResolution
  readonly onGetContext?: (input?: { readonly solutionId?: string; readonly projectId?: string; readonly baseRef?: string }) => Promise<SsisGitDiffContextResult>
  readonly onListBranchFiles?: (input: { readonly solutionId?: string; readonly projectId?: string; readonly baseRef: string; readonly headRef: string; readonly useMergeBase?: boolean }) => Promise<SsisBranchDiffListResult>
  readonly onLoadPr?: (input: { readonly solutionId?: string; readonly projectId?: string; readonly prInput: string; readonly baseRefOverride?: string }) => Promise<SsisPrDiffResolution>
  readonly onPickLocalFile?: () => Promise<SsisDiffPickedFile | null>
  readonly onCompare?: (input: SsisDiffCompareInput) => Promise<SsisSemanticDiffResultDto>
  readonly onTrustWorkspace?: (target?: string | { readonly projectId?: string; readonly solutionId?: string }) => void
  readonly onUnlockProject?: (projectId: string) => void
  readonly visible?: boolean
  readonly diffId?: string
  readonly sessionStore?: SemanticDiffSessionStore
}

const fallbackThemeStore = {
  subscribe: (): (() => void) => () => {},
  getSnapshot: () => null as { readonly active: ReturnType<typeof resolveBuiltin> } | null
}

function useDiffCanvasColors(): SsisCanvasColors {
  const workbench = useOptionalWorkbench()
  const themeState = useServiceSnapshot<{ readonly active: ReturnType<typeof resolveBuiltin> } | null>(
    workbench?.theme ?? fallbackThemeStore
  )
  const active = themeState?.active ?? resolveBuiltin('dark')
  const c = active.colors
  const isDark = active.type === 'dark'
  return useMemo<SsisCanvasColors>(() => ({
    isDark,
    canvas: c['editor.background'],
    dots: c['charts.canvasDots'],
    card: c['editorWidget.background'],
    cardHeader: c['sideBar.background'],
    containerBg: c['sideBar.background'],
    overlay: c['menu.background'],
    text: c.foreground,
    textStrong: c['settings.headerForeground'],
    muted: c.descriptionForeground,
    border: c['panel.border'],
    borderStrong: c['editorWidget.border'],
    accent: c.focusBorder,
    accentSurface: c['list.inactiveSelectionBackground'],
    textAccent: c['list.highlightForeground'],
    selection: c['list.activeSelectionBackground'],
    success: c.successForeground,
    error: c.errorForeground,
    warning: c.warningForeground,
    blue: c['charts.blue'],
    purple: c['charts.purple'],
    teal: c['charts.green']
  }), [c, isDark])
}

function buildDiffControlFlowDtos(canvas: SsisDiffControlFlowCanvasDto): {
  readonly executables: readonly SsisExecutableDto[]
  readonly constraints: readonly SsisPrecedenceConstraintDto[]
} {
  const childrenByParent = new Map<string | null, SsisDiffControlFlowCanvasDto['nodes'][number][]>()
  for (const node of canvas.nodes) {
    const key = node.parentId ?? null
    const list = childrenByParent.get(key)
    if (list) list.push(node)
    else childrenByParent.set(key, [node])
  }

  const toExec = (node: SsisDiffControlFlowCanvasDto['nodes'][number]): SsisExecutableDto => {
    const kids = childrenByParent.get(node.id) ?? []
    const kind = (node.kind || 'Other') as SsisExecutableKind
    return {
      id: node.id,
      dtsId: node.id,
      refId: node.id,
      objectName: node.name,
      creationName: node.creationName,
      kind,
      isContainer: node.isContainer,
      hasDataFlow: kind === 'DataFlow',
      disabled: node.disabled,
      delayValidation: false,
      propertyExpressions: [],
      executables: kids.map(toExec),
      precedenceConstraints: [],
      eventHandlers: [],
      dataFlowComponentCount: 0
    }
  }

  const rootNodes = childrenByParent.get(null) ?? []
  const nodeIds = new Set(canvas.nodes.map(n => n.id))
  // Include any orphan nodes whose parent wasn't present
  for (const node of canvas.nodes) {
    if (node.parentId && !nodeIds.has(node.parentId)) {
      rootNodes.push(node)
    }
  }

  const executables = rootNodes.map(toExec)
  const constraints: SsisPrecedenceConstraintDto[] = canvas.edges.map(edge => ({
    id: edge.id,
    dtsId: edge.id,
    refId: edge.id,
    objectName: edge.id,
    fromId: edge.fromId,
    toId: edge.toId,
    fromRefId: edge.fromId,
    toRefId: edge.toId,
    value: (edge.value === 'Failure' || edge.value === 'Completion' ? edge.value : 'Success') as SsisConstraintValue,
    evalOp: (edge.evalOp === 'Expression' || edge.evalOp === 'ExpressionAndConstraint' || edge.evalOp === 'ExpressionOrConstraint' ? edge.evalOp : 'Constraint') as SsisConstraintEvalOp,
    ...(edge.expression ? { expression: edge.expression } : {}),
    logicalAnd: edge.logicalAnd,
    disabled: edge.diffStatus === 'removed'
  }))

  return { executables, constraints }
}

function buildDiffDataFlowDtos(canvas: SsisDiffDataFlowCanvasDto): {
  readonly components: readonly SsisDataFlowComponentDto[]
  readonly paths: readonly SsisDataFlowPathDto[]
} {
  const components: SsisDataFlowComponentDto[] = canvas.components.map(comp => ({
    id: comp.id,
    refId: comp.id,
    name: comp.name,
    componentClassId: comp.componentClassId,
    role: (comp.role === 'Source' || comp.role === 'Destination' ? comp.role : 'Transform') as SsisDataFlowRole,
    kind: (comp.kind || 'Other') as SsisDataFlowComponentKind,
    displayLabel: comp.displayLabel,
    inputs: [],
    outputs: [],
    columns: [],
    properties: [],
    connections: []
  }))

  const paths: SsisDataFlowPathDto[] = canvas.paths.map(path => ({
    id: path.id,
    refId: path.id,
    name: path.name,
    startId: path.sourceComponentId,
    endId: path.targetComponentId,
    sourceComponentId: path.sourceComponentId,
    sourceOutputId: `${path.sourceComponentId}:out`,
    sourceOutputName: 'Output',
    targetComponentId: path.targetComponentId,
    targetInputId: `${path.targetComponentId}:in`,
    targetInputName: 'Input',
    carriedLineageIds: [],
    isErrorOutput: path.isErrorOutput
  }))

  return { components, paths }
}

interface DiffCanvasPreviewProps {
  readonly mode: 'controlFlow' | 'dataFlow'
  readonly surfaceIdentity: string
  readonly controlFlow?: SsisDiffControlFlowCanvasDto
  readonly dataFlow?: SsisDiffDataFlowCanvasDto
  readonly selectedNodeId: string | null
  readonly onSelectNode: (nodeId: string) => void
}

function defaultCanvasSurfaceFor(res: SsisSemanticDiffResultDto | null | undefined): 'controlFlow' | string {
  if (!res) return 'controlFlow'
  if (res.controlFlowCanvas) return 'controlFlow'
  if (res.dataFlowCanvases.length > 0) return res.dataFlowCanvases[0]!.taskId
  return 'controlFlow'
}

/** The legend and the zoom buttons always stand over the top of the diagram, so that much is never free, however low the canvas is. */
function diffCanvasOverlays(canvas: HTMLElement): CanvasOverlays {
  const bar = canvas.closest('.ssis-diff-canvas-wrap')?.querySelector<HTMLElement>('.ssis-diff-canvas-toolbar')
  const top = bar ? bar.offsetTop + bar.offsetHeight : 0
  return { top, bar: top }
}

function DiffCanvasPreview({ mode, surfaceIdentity, controlFlow, dataFlow, selectedNodeId, onSelectNode }: DiffCanvasPreviewProps) {
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const colors = useDiffCanvasColors()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const engineRef = useRef<SsisCanvasEngine | undefined>(undefined)
  const engineOptionsRef = useRef<SsisCanvasOptions | null>(null)
  const prevSurfaceIdentityRef = useRef(surfaceIdentity)
  const [webglFailed, setWebglFailed] = useState(false)
  const [zoomStore] = useState(() => new ZoomStore())

  const cfScene = useMemo(() => {
    if (mode !== 'controlFlow' || !controlFlow) {
      return buildControlFlowScene([], [], { nodes: {}, annotations: [] }, 'diff:empty')
    }
    const { executables, constraints } = buildDiffControlFlowDtos(controlFlow)
    return buildControlFlowScene(executables, constraints, { nodes: {}, annotations: [] }, 'diff:cf')
  }, [mode, controlFlow])

  const dfScene = useMemo(() => {
    if (mode !== 'dataFlow' || !dataFlow) return null
    const { components, paths } = buildDiffDataFlowDtos(dataFlow)
    return buildDataFlowScene(components, paths, { nodes: {}, annotations: [] })
  }, [mode, dataFlow])

  const overlays: Readonly<Record<string, SsisDiffOverlayKind>> = useMemo(
    () => (mode === 'dataFlow' ? (dataFlow?.overlays ?? {}) : (controlFlow?.overlays ?? {})),
    [mode, controlFlow, dataFlow]
  )

  const selectedSet = useMemo(() => (selectedNodeId ? new Set([selectedNodeId]) : new Set<string>()), [selectedNodeId])
  const emptySet = useMemo(() => new Set<string>(), [])
  const onSelectRef = useRef(onSelectNode)
  onSelectRef.current = onSelectNode

  const latestRef = useRef({
    mode,
    cfScene,
    dfScene,
    selectedSet,
    emptySet,
    overlays,
    colors,
    platform
  })
  latestRef.current = { mode, cfScene, dfScene, selectedSet, emptySet, overlays, colors, platform }

  const syncEngineToLatest = useCallback((engine: SsisCanvasEngine, refit: boolean) => {
    const cur = latestRef.current
    const opts = engineOptionsRef.current
    if (!opts) return
    if (cur.mode === 'dataFlow' && cur.dfScene) {
      if (!opts.dataFlow) {
        opts.dataFlow = {
          scene: cur.dfScene,
          selectedComponents: cur.selectedSet,
          selectedPaths: cur.emptySet,
          activeLineage: null,
          selectedLineageId: null,
          diffOverlays: cur.overlays,
          onSelectComponents: ids => {
            const first = [...ids][0]
            if (first) onSelectRef.current(first)
          },
          onSelectPath: () => {},
          onClickColumnPill: () => {},
          onConnectPath: () => {},
          onDoubleClickComponent: id => onSelectRef.current(id)
        }
      }
      engine.updateDataFlow(cur.dfScene, cur.selectedSet, cur.emptySet, null, null, 'pan', undefined, undefined, undefined, cur.overlays)
    } else {
      opts.dataFlow = undefined
      engine.update(cur.cfScene, cur.selectedSet, cur.emptySet, 'pan', undefined, undefined, cur.overlays)
    }
    engine.colors(cur.colors)
    if (refit) engine.zoomToFit(false)
  }, [])

  useEffect(() => {
    const container = hostRef.current
    if (!container || webglFailed) return
    let cancelled = false

    void import('./canvas/SsisCanvasEngine').then(({ SsisCanvasEngine: EngineClass }) => {
      if (cancelled || !hostRef.current) return
      const cur = latestRef.current
      const options: SsisCanvasOptions = {
        root: container,
        scene: cur.cfScene,
        ...(cur.mode === 'dataFlow' && cur.dfScene ? {
          dataFlow: {
            scene: cur.dfScene,
            selectedComponents: cur.selectedSet,
            selectedPaths: cur.emptySet,
            activeLineage: null,
            selectedLineageId: null,
            diffOverlays: cur.overlays,
            onSelectComponents: ids => {
              const first = [...ids][0]
              if (first) onSelectRef.current(first)
            },
            onSelectPath: () => {},
            onClickColumnPill: () => {},
            onConnectPath: () => {},
            onDoubleClickComponent: id => onSelectRef.current(id)
          }
        } : {}),
        colors: cur.colors,
        selectedNodes: cur.selectedSet,
        selectedConstraints: cur.emptySet,
        diffOverlays: cur.overlays,
        interactionMode: 'pan',
        fitTight: true,
        overlays: () => diffCanvasOverlays(container),
        platform: cur.platform,
        onSelectNodes: ids => {
          const first = [...ids][0]
          if (first) onSelectRef.current(first)
        },
        onSelectConstraint: () => {},
        onToggleContainerCollapse: () => {},
        onPreviewDrag: () => {},
        onCommitDrag: () => {},
        onConnect: () => {},
        onDoubleClickNode: id => onSelectRef.current(id),
        onDoubleClickConstraint: () => {},
        onCameraChanged: camera => zoomStore.set(camera.scale),
        onFailed: () => setWebglFailed(true)
      }
      engineOptionsRef.current = options
      const engine = new EngineClass(options)
      engineRef.current = engine
      prevSurfaceIdentityRef.current = surfaceIdentity
      syncEngineToLatest(engine, true)
    }).catch(() => {
      if (!cancelled) setWebglFailed(true)
    })

    return () => {
      cancelled = true
      engineRef.current?.dispose()
      engineRef.current = undefined
      engineOptionsRef.current = null
    }
  }, [webglFailed, syncEngineToLatest])

  useEffect(() => {
    const engine = engineRef.current
    if (!engine) return
    const surfaceChanged = prevSurfaceIdentityRef.current !== surfaceIdentity
    prevSurfaceIdentityRef.current = surfaceIdentity
    syncEngineToLatest(engine, surfaceChanged)
  }, [mode, surfaceIdentity, cfScene, dfScene, selectedSet, emptySet, overlays, syncEngineToLatest])

  useEffect(() => {
    engineRef.current?.colors(colors)
  }, [colors])

  const fallbackItems = mode === 'dataFlow'
    ? (dataFlow?.components ?? []).map(c => ({ id: c.id, name: c.name, sub: c.displayLabel, status: c.diffStatus }))
    : (controlFlow?.nodes ?? []).map(n => ({ id: n.id, name: n.name, sub: n.kind, status: n.diffStatus }))

  return <div className="ssis-diff-canvas-wrap" data-testid="ssis-diff-canvas">
    <div className="ssis-diff-canvas-toolbar">
      <div className="ssis-diff-legend" aria-label="Diff overlay legend">
        <span className="ssis-diff-legend-chip is-added" title="Added"><Icon name="add" /><span className="ssis-diff-legend-label">Added</span></span>
        <span className="ssis-diff-legend-chip is-modified" title="Modified"><Icon name="edit" /><span className="ssis-diff-legend-label">Modified</span></span>
        <span className="ssis-diff-legend-chip is-removed" title="Removed (Ghost)"><Icon name="remove" /><span className="ssis-diff-legend-label">Removed (Ghost)</span></span>
      </div>
      <div className="ssis-diff-canvas-actions">
        <ZoomControls store={zoomStore} disabled={webglFailed} onZoom={factor => engineRef.current?.zoom(factor)}
          onReset={() => engineRef.current?.resetZoom()} onFit={() => engineRef.current?.zoomToFit()} />
      </div>
    </div>
    {webglFailed ? <div className="ssis-diff-canvas-fallback" data-testid="ssis-diff-canvas-fallback">
      {fallbackItems.map(item => (
        <button
          key={item.id}
          type="button"
          className={`ssis-diff-fallback-node is-${item.status}${selectedNodeId === item.id ? ' is-selected' : ''}`}
          onClick={() => onSelectNode(item.id)}
        >
          <span className="ssis-diff-node-name">{item.name}</span>
          <span className="ssis-diff-node-sub">{item.sub}</span>
        </button>
      ))}
    </div> : <div ref={hostRef} className="ssis-diff-canvas-host" tabIndex={0} />}
  </div>
}

function statusBadgeLabel(status: SsisGitChangedFile['status']): string {
  if (status === 'added') return 'A'
  if (status === 'removed') return 'D'
  if (status === 'renamed') return 'R'
  return 'M'
}

function fileKindLabel(kind: SsisGitChangedFile['fileKind']): string {
  if (kind === 'dtsx') return '.dtsx'
  if (kind === 'dtproj') return '.dtproj'
  if (kind === 'params') return 'params'
  if (kind === 'conmgr') return '.conmgr'
  return 'script'
}

function categoryLabel(cat: string): string {
  switch (cat) {
    case 'package': return 'Package'
    case 'executable': return 'Task'
    case 'container': return 'Container'
    case 'constraint': return 'Constraint'
    case 'dataFlowComponent': return 'Data Flow'
    case 'dataFlowPath': return 'Path'
    case 'variable': return 'Variable'
    case 'parameter': return 'Parameter'
    case 'connectionManager': return 'Connection'
    case 'project': return 'Project'
    case 'configuration': return 'Config'
    case 'script': return 'Script'
    default: return cat
  }
}

const diffModes: readonly Segment[] = [
  { value: 'workingTree', label: 'Working Tree' },
  { value: 'branchToBranch', label: 'Branch vs Branch' },
  { value: 'prLink', label: 'PR Link' },
  { value: 'localFile', label: 'Local File' }
]
const changeFilters: readonly Segment[] = [
  { value: 'all', label: 'All' },
  { value: 'added', label: 'Added' },
  { value: 'modified', label: 'Modified' },
  { value: 'removed', label: 'Removed' }
]

const CODE_DIFF_LINE_THRESHOLD = 120

/** Classifies whether a property automatically opens in the dedicated Monaco Diff surface. */
export function isCodeOrMultilineProperty(prop: SsisSemanticDiffPropertyDto): boolean {
  if (prop.isSensitive) return false
  if (prop.isCodeLike || prop.language !== 'plaintext') return true
  const before = prop.beforeValue ?? ''
  const after = prop.afterValue ?? ''
  return before.includes('\n') || after.includes('\n') || before.length > CODE_DIFF_LINE_THRESHOLD || after.length > CODE_DIFF_LINE_THRESHOLD
}

function isExpressionProperty(prop: SsisSemanticDiffPropertyDto): boolean {
  return prop.path.startsWith('Expression.')
    || prop.path === 'Expression'
    || prop.path.endsWith('.Expression')
    || prop.path.endsWith('.FriendlyExpression')
}

function splitPropertyLabel(label: string): { readonly prefix: string; readonly leaf: string } {
  const idx = label.lastIndexOf('.')
  if (idx <= 0 || idx === label.length - 1) return { prefix: '', leaf: label }
  return { prefix: label.slice(0, idx + 1), leaf: label.slice(idx + 1) }
}

function parseBooleanToken(value: string): 'true' | 'false' | null {
  const lower = value.trim().toLowerCase()
  if (lower === 'true') return 'true'
  if (lower === 'false') return 'false'
  return null
}

interface MetadataPair {
  readonly key: string
  readonly val: string
  readonly raw: string
}

function parseMetadataPairs(value: string): readonly MetadataPair[] | null {
  if (!value.includes('=')) return null
  const segments = value.split(', ')
  if (segments.length < 2) return null
  const pairs: MetadataPair[] = []
  for (const seg of segments) {
    const eq = seg.indexOf('=')
    if (eq <= 0 || eq === seg.length - 1) return null
    const key = seg.slice(0, eq).trim()
    const val = seg.slice(eq + 1).trim()
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key) || !val) return null
    pairs.push({ key, val, raw: `${key}=${val}` })
  }
  return pairs
}

function isEnumOrScalarToken(value: string): boolean {
  return value.length <= 36 && !/\s/.test(value)
}

function shortLanguageLabel(lang: SsisDiffLanguage): string {
  switch (lang) {
    case 'googlesql': return 'GoogleSQL'
    case 'sql': return 'T-SQL'
    case 'csharp': return 'C#'
    case 'powershell': return 'PowerShell'
    case 'json': return 'JSON'
    case 'xml': return 'XML'
    default: return 'Text'
  }
}

function PropertyDiffValueCell({ prop, side }: { readonly prop: SsisSemanticDiffPropertyDto; readonly side: 'before' | 'after' }) {
  const value = side === 'before' ? prop.beforeValue : prop.afterValue
  const other = side === 'before' ? prop.afterValue : prop.beforeValue
  const tone = side === 'before' ? 'is-removed' : 'is-added'

  if (prop.isSensitive) {
    if (value == null || value === '') {
      return <span className="ssis-diff-val-unset">(unset)</span>
    }
    return <span className="ssis-diff-val-redacted" data-testid="ssis-diff-redacted-pill" title="Sensitive value redacted">
      <Icon name="lock" />
      <span>{value}</span>
    </span>
  }

  if (value == null || value === '') {
    return <span className="ssis-diff-val-unset">(unset)</span>
  }

  const boolVal = parseBooleanToken(value)
  if (boolVal) {
    return <span className={`ssis-diff-val-bool is-${boolVal} ${tone}`} title={value}>
      <Icon name={boolVal === 'true' ? 'check' : 'circle-slash'} />
      <span>{value}</span>
    </span>
  }

  const pairs = parseMetadataPairs(value)
  if (pairs) {
    const otherPairs = other ? parseMetadataPairs(other) : null
    const otherMap = otherPairs ? new Map(otherPairs.map(p => [p.key, p.val])) : null
    return <span className="ssis-diff-meta-group" title={value}>
      {pairs.map(pair => {
        const changed = !otherMap || otherMap.get(pair.key) !== pair.val
        return <span key={pair.key} className={`ssis-diff-meta-chip${changed ? ` ${tone}` : ''}`}>{pair.raw}</span>
      })}
    </span>
  }

  if (isExpressionProperty(prop)) {
    return <code className={`ssis-diff-val-expr ${tone}`} title={value}>{value}</code>
  }

  if (isEnumOrScalarToken(value)) {
    return <span className={`ssis-diff-val-pill is-badge ${tone}`} title={value}>{value}</span>
  }

  return <span className={`ssis-diff-val-pill is-text ${tone}`} title={value}>{value}</span>
}

export default function SemanticDiffView({
  workspace,
  workspaces,
  initialTarget,
  initialContext,
  initialResult,
  initialPrResolution,
  onGetContext,
  onListBranchFiles,
  onLoadPr,
  onPickLocalFile,
  onCompare,
  onTrustWorkspace,
  onUnlockProject,
  visible = true,
  diffId,
  sessionStore
}: SemanticDiffViewProps) {
  const [selectedSolutionId, setSelectedSolutionId] = useState<string | undefined>(() => initialTarget?.solutionId ?? workspace.solutionId)
  const activeWorkspace = useMemo(() => {
    if (selectedSolutionId && workspaces?.length) {
      const found = workspaces.find(w => w.solutionId === selectedSolutionId)
      if (found) return found
    }
    return workspace
  }, [selectedSolutionId, workspace, workspaces])
  const activeSolutionId = activeWorkspace.solutionId
  const workbench = useOptionalWorkbench()
  const durableStore = sessionStore ?? (diffId ? workbench?.ssisDocuments?.semanticDiff : undefined)
  const effectiveDiffId = diffId ?? 'default'
  const hydrated = durableStore
    ? durableStore.ensure(effectiveDiffId, {
        ...(initialTarget?.projectId ? { projectId: initialTarget.projectId } : {}),
        ...(initialTarget?.initialMode ? { initialMode: initialTarget.initialMode } : {}),
        ...(initialContext ? { initialContext } : {}),
        ...(initialResult ? { initialResult } : {}),
        ...(initialPrResolution ? { initialPrResolution } : {})
      })
    : undefined

  const [mode, setMode] = useState<SsisDiffMode>(() => hydrated?.mode ?? initialTarget?.initialMode ?? (initialPrResolution ? 'prLink' : 'workingTree'))
  const [context, setContext] = useState<SsisGitDiffContextResult | null>(() => hydrated?.context ?? initialContext ?? null)
  const [contextLoading, setContextLoading] = useState(false)
  const [error, setError] = useState('')

  // Mode A: Working Tree vs Ref
  const [workingBaseRef, setWorkingBaseRef] = useState(() => hydrated?.workingBaseRef ?? 'HEAD')

  // Mode B: Branch vs Branch
  const [branchBaseRef, setBranchBaseRef] = useState(() => hydrated?.branchBaseRef ?? 'main')
  const [branchHeadRef, setBranchHeadRef] = useState(() => hydrated?.branchHeadRef ?? 'HEAD')
  const [useMergeBase, setUseMergeBase] = useState(() => hydrated?.useMergeBase ?? true)
  const [branchResult, setBranchResult] = useState<SsisBranchDiffListResult | null>(() => hydrated?.branchResult ?? null)
  const [branchLoading, setBranchLoading] = useState(false)

  // Mode C: GitHub / GHE PR Link (explicit click ONLY — never auto-fetch on paste!)
  const [prInput, setPrInput] = useState(() => hydrated?.prInput ?? initialPrResolution?.url ?? '')
  const [prBaseOverride, setPrBaseOverride] = useState(() => hydrated?.prBaseOverride ?? '')
  const [prResolution, setPrResolution] = useState<SsisPrDiffResolution | null>(() => hydrated?.prResolution ?? initialPrResolution ?? null)
  const [prLoading, setPrLoading] = useState(false)

  // Mode D: Local File offline diff
  const [beforePicked, setBeforePicked] = useState<SsisDiffPickedFile | null>(() => hydrated?.beforePicked ?? null)
  const [afterPicked, setAfterPicked] = useState<SsisDiffPickedFile | null>(() => hydrated?.afterPicked ?? null)
  const [localTargetPackageKey, setLocalTargetPackageKey] = useState<string>(() => hydrated?.localTargetPackageKey ?? '')

  // File sidebar & diff result
  const [fileFilter, setFileFilter] = useState(() => hydrated?.fileFilter ?? '')
  const [selectedFile, setSelectedFile] = useState<SsisGitChangedFile | null>(() => hydrated?.selectedFile ?? null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffResult, setDiffResult] = useState<SsisSemanticDiffResultDto | null>(() => hydrated?.diffResult ?? initialResult ?? null)

  // Detail inspector state
  const [changeFilter, setChangeFilter] = useState<'all' | 'added' | 'modified' | 'removed'>(() => hydrated?.changeFilter ?? 'all')
  const [selectedItemId, setSelectedItemId] = useState<string | null>(() => hydrated?.selectedItemId ?? initialResult?.items[0]?.id ?? null)
  const [selectedScalarPath, setSelectedScalarPath] = useState<string | null>(() => hydrated?.selectedScalarPath ?? null)
  const [activeCodePropPath, setActiveCodePropPath] = useState<string | null>(() => hydrated?.activeCodePropPath ?? null)
  const [manualMonacoPropPath, setManualMonacoPropPath] = useState<string | null>(() => hydrated?.manualMonacoPropPath ?? null)
  const [canvasSurface, setCanvasSurface] = useState<'controlFlow' | string>(() => hydrated?.canvasSurface ?? defaultCanvasSurfaceFor(initialResult))
  const [langOverrides, setLangOverrides] = useState<Readonly<Record<string, SsisDiffLanguage>>>(() => hydrated?.langOverrides ?? {})
  const [codeSideBySide, setCodeSideBySide] = useState(() => hydrated?.codeSideBySide)
  const refsListId = useId()

  const mountedRef = useRef(true)
  const modeRef = useRef(mode)
  modeRef.current = mode
  const selectedFileRef = useRef(selectedFile)
  selectedFileRef.current = selectedFile
  const diffResultRef = useRef(diffResult)
  diffResultRef.current = diffResult
  const runCompareForFileRef = useRef<((file: SsisGitChangedFile, overrideMode?: SsisDiffMode, overrideBase?: string) => Promise<void>) | null>(null)
  const contextSeqRef = useRef(0)
  const compareSeqRef = useRef(0)
  const branchSeqRef = useRef(0)
  const prSeqRef = useRef(0)
  const pickSeqRef = useRef(0)
  const modeStateRef = useRef<Partial<Record<SsisDiffMode, {
    readonly selectedFile: SsisGitChangedFile | null
    readonly diffResult: SsisSemanticDiffResultDto | null
    readonly selectedItemId: string | null
    readonly changeFilter: 'all' | 'added' | 'modified' | 'removed'
    readonly canvasSurface: 'controlFlow' | string
  }>>>(hydrated?.modeSnapshots ?? {})
  const initialContextAttemptedRef = useRef(Boolean(hydrated?.initialContextAttempted || initialContext))
  const initialTriggeredRef = useRef(Boolean(hydrated?.initialTargetTriggered || initialResult))

  // Persist durable diff state into SemanticDiffSessionStore whenever state changes so tab unmounts lose zero state.
  useEffect(() => {
    if (!durableStore) return
    durableStore.update(effectiveDiffId, sess => {
      sess.mode = mode
      sess.context = context
      sess.workingBaseRef = workingBaseRef
      sess.branchBaseRef = branchBaseRef
      sess.branchHeadRef = branchHeadRef
      sess.useMergeBase = useMergeBase
      sess.branchResult = branchResult
      sess.prInput = prInput
      sess.prBaseOverride = prBaseOverride
      sess.prResolution = prResolution
      sess.beforePicked = beforePicked
      sess.afterPicked = afterPicked
      sess.localTargetPackageKey = localTargetPackageKey
      sess.fileFilter = fileFilter
      sess.selectedFile = selectedFile
      sess.diffResult = diffResult
      sess.changeFilter = changeFilter
      sess.selectedItemId = selectedItemId
      sess.selectedScalarPath = selectedScalarPath
      sess.activeCodePropPath = activeCodePropPath
      sess.manualMonacoPropPath = manualMonacoPropPath
      sess.canvasSurface = canvasSurface
      sess.langOverrides = langOverrides
      sess.codeSideBySide = codeSideBySide
      sess.modeSnapshots = { ...modeStateRef.current }
      sess.initialContextAttempted = initialContextAttemptedRef.current
      sess.initialTargetTriggered = initialTriggeredRef.current
    })
  }, [
    durableStore,
    effectiveDiffId,
    mode,
    context,
    workingBaseRef,
    branchBaseRef,
    branchHeadRef,
    useMergeBase,
    branchResult,
    prInput,
    prBaseOverride,
    prResolution,
    beforePicked,
    afterPicked,
    localTargetPackageKey,
    fileFilter,
    selectedFile,
    diffResult,
    changeFilter,
    selectedItemId,
    selectedScalarPath,
    activeCodePropPath,
    manualMonacoPropPath,
    canvasSurface,
    langOverrides,
    codeSideBySide
  ])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      contextSeqRef.current += 1
      compareSeqRef.current += 1
      branchSeqRef.current += 1
      prSeqRef.current += 1
      pickSeqRef.current += 1
    }
  }, [])

  const handleSwitchMode = useCallback((nextMode: SsisDiffMode) => {
    if (nextMode === mode) return
    compareSeqRef.current += 1
    branchSeqRef.current += 1
    prSeqRef.current += 1
    modeStateRef.current[mode] = {
      selectedFile,
      diffResult,
      selectedItemId,
      changeFilter,
      canvasSurface
    }
    const restored = modeStateRef.current[nextMode]
    setMode(nextMode)
    setFileFilter('')
    setDiffLoading(false)
    setBranchLoading(false)
    setPrLoading(false)
    setError('')
    setSelectedFile(restored?.selectedFile ?? null)
    setDiffResult(restored?.diffResult ?? null)
    setSelectedItemId(restored?.selectedItemId ?? null)
    setChangeFilter(restored?.changeFilter ?? 'all')
    setCanvasSurface(restored?.canvasSurface ?? defaultCanvasSurfaceFor(restored?.diffResult))
    setSelectedScalarPath(null)
    setActiveCodePropPath(null)
    setManualMonacoPropPath(null)
  }, [mode, selectedFile, diffResult, selectedItemId, changeFilter, canvasSurface])

  const activeProjectId = (initialTarget?.projectId && activeWorkspace.projects.some(p => p.id === initialTarget.projectId) ? initialTarget.projectId : undefined)
    ?? activeWorkspace.projects.find(p => p.startup && p.state === 'loaded')?.id
    ?? activeWorkspace.projects.find(p => p.state === 'loaded')?.id
    ?? activeWorkspace.projects[0]?.id

  const workspacePackages = useMemo(() => {
    const out: Array<{ readonly key: string; readonly projectId: string; readonly packageId: string; readonly label: string }> = []
    if (activeWorkspace.kind === 'standalone' && activeWorkspace.standalonePackage) {
      out.push({
        key: `standalone:${activeWorkspace.standalonePackage.id}`,
        projectId: activeWorkspace.standalonePackage.id,
        packageId: activeWorkspace.standalonePackage.id,
        label: activeWorkspace.standalonePackage.name
      })
    }
    for (const proj of sortSsisByName(activeWorkspace.projects)) {
      for (const pkg of sortSsisByName(proj.packages)) {
        out.push({
          key: `${proj.id}:${pkg.id}`,
          projectId: proj.id,
          packageId: pkg.id,
          label: activeWorkspace.projects.length > 1 ? `${proj.name} / ${pkg.name}` : pkg.name
        })
      }
    }
    return out
  }, [activeWorkspace])

  const loadContext = useCallback(async (baseRef?: string, opts?: { readonly reconcileCurrentDiff?: boolean; readonly solutionIdOverride?: string; readonly projectIdOverride?: string }) => {
    if (!onGetContext) return
    const seq = ++contextSeqRef.current
    const targetDiffId = effectiveDiffId
    const targetSolutionId = opts?.solutionIdOverride ?? activeSolutionId
    const targetProjectId = opts?.projectIdOverride ?? activeProjectId
    setContextLoading(true)
    setError('')
    try {
      const ctx = await onGetContext({
        ...(targetSolutionId ? { solutionId: targetSolutionId } : {}),
        ...(targetProjectId ? { projectId: targetProjectId } : {}),
        ...(baseRef ? { baseRef } : {})
      })
      const liveSess = durableStore?.get(targetDiffId)
      if (!mountedRef.current) {
        // Persist resolved Git context into durable store if still live (unmounted due to tab switch / split / popout).
        if (liveSess && !liveSess.disposed) {
          liveSess.context = ctx
          liveSess.initialContextAttempted = true
          if (ctx.currentBranch && liveSess.branchHeadRef === 'HEAD') {
            liveSess.branchHeadRef = ctx.currentBranch
          }
          if (ctx.refs.length > 0) {
            const hasMain = ctx.refs.some(r => r.shortName === 'main' || r.shortName === 'origin/main')
            const defaultBase = hasMain
              ? (ctx.refs.find(r => r.shortName === 'main')?.shortName ?? 'origin/main')
              : ctx.refs[0]!.shortName
            if (liveSess.branchBaseRef === 'main' && !hasMain) liveSess.branchBaseRef = defaultBase
          }
        }
        return
      }
      if (contextSeqRef.current !== seq) return
      if (liveSess && !liveSess.disposed) {
        liveSess.initialContextAttempted = true
      }
      setContext(ctx)
      if (ctx.currentBranch) {
        setBranchHeadRef(prev => (prev === 'HEAD' ? ctx.currentBranch! : prev))
      }
      if (ctx.refs.length > 0) {
        const hasMain = ctx.refs.some(r => r.shortName === 'main' || r.shortName === 'origin/main')
        const defaultBase = hasMain
          ? (ctx.refs.find(r => r.shortName === 'main')?.shortName ?? 'origin/main')
          : ctx.refs[0]!.shortName
        setBranchBaseRef(prev => (prev === 'main' && !hasMain ? defaultBase : prev))
      }
      if (opts?.reconcileCurrentDiff && modeRef.current === 'workingTree') {
        const curFile = selectedFileRef.current
        const curPath = curFile?.relativePath ?? diffResultRef.current?.relativePath
        const match = curPath
          ? ctx.changedFiles.find(f => f.relativePath.toLowerCase() === curPath.toLowerCase())
          : undefined
        if (match && runCompareForFileRef.current) {
          void runCompareForFileRef.current(match, 'workingTree', baseRef)
        } else if (curFile || diffResultRef.current) {
          compareSeqRef.current += 1
          setDiffLoading(false)
          setDiffResult(null)
          setSelectedFile(null)
          setSelectedItemId(null)
          setSelectedScalarPath(null)
          setActiveCodePropPath(null)
          setManualMonacoPropPath(null)
          setCanvasSurface('controlFlow')
        }
      }
    } catch (err) {
      if (!mountedRef.current || contextSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : 'Could not load Git diff status.')
    } finally {
      if (mountedRef.current && contextSeqRef.current === seq) setContextLoading(false)
    }
  }, [activeProjectId, activeSolutionId, durableStore, effectiveDiffId, onGetContext])

  useEffect(() => {
    if (!initialContextAttemptedRef.current && onGetContext) {
      initialContextAttemptedRef.current = true
      void loadContext()
    }
  }, [loadContext, onGetContext])

  const rawChangedFiles = useMemo<readonly SsisGitChangedFile[]>(() => (
    mode === 'branchToBranch'
      ? (branchResult?.changedFiles ?? [])
      : mode === 'prLink'
        ? (prResolution?.changedFiles ?? [])
        : (context?.changedFiles ?? [])
  ), [mode, branchResult, prResolution, context])

  const activeChangedFiles = useMemo<readonly SsisGitChangedFile[]>(() => {
    const q = fileFilter.trim().toLowerCase()
    if (!q) return rawChangedFiles
    return rawChangedFiles.filter(f => f.relativePath.toLowerCase().includes(q) || f.fileName.toLowerCase().includes(q))
  }, [rawChangedFiles, fileFilter])

  const runCompareForFile = useCallback(async (
    file: SsisGitChangedFile,
    overrideMode?: SsisDiffMode,
    overrideBase?: string,
    overrideHead?: string,
    overrideBeforeLabel?: string,
    overrideAfterLabel?: string
  ) => {
    if (!onCompare) return
    const seq = ++compareSeqRef.current
    const targetDiffId = effectiveDiffId
    const activeMode = overrideMode ?? mode
    setSelectedFile(file)
    setDiffLoading(true)
    setError('')
    try {
      let baseRef = overrideBase
      let headRef = overrideHead
      let beforeLabel = overrideBeforeLabel
      let afterLabel = overrideAfterLabel

      if (activeMode === 'workingTree') {
        baseRef ??= workingBaseRef
        beforeLabel ??= `${baseRef}:${file.oldRelativePath ?? file.relativePath}`
        afterLabel ??= `Working Tree`
      } else if (activeMode === 'branchToBranch' && branchResult) {
        baseRef ??= branchResult.effectiveBaseSha
        headRef ??= branchResult.headSha
        beforeLabel ??= `${branchResult.baseRef} (${branchResult.effectiveBaseSha.slice(0, 7)})`
        afterLabel ??= `${branchResult.headRef} (${branchResult.headSha.slice(0, 7)})`
      } else if (activeMode === 'prLink' && prResolution) {
        baseRef ??= prResolution.mergeBaseSha
        headRef ??= prResolution.headSha
        beforeLabel ??= `${prResolution.baseRef} (${prResolution.mergeBaseSha.slice(0, 7)})`
        afterLabel ??= `PR #${prResolution.prNumber} (${prResolution.headRef})`
      }

      const res = await onCompare({
        mode: activeMode,
        ...(activeSolutionId ? { solutionId: activeSolutionId } : {}),
        ...(file.projectId ?? activeProjectId ? { projectId: file.projectId ?? activeProjectId } : {}),
        ...(file.packageId ? { packageId: file.packageId } : {}),
        relativePath: file.relativePath,
        ...(file.oldRelativePath ? { oldRelativePath: file.oldRelativePath } : {}),
        fileKind: file.fileKind,
        ...(baseRef ? { baseRef } : {}),
        ...(headRef ? { headRef } : {}),
        ...(activeMode === 'branchToBranch' ? { useMergeBase } : {}),
        ...(beforeLabel ? { beforeLabel } : {}),
        ...(afterLabel ? { afterLabel } : {})
      })
      const liveSess = durableStore?.get(targetDiffId)
      if (!mountedRef.current) {
        if (liveSess && !liveSess.disposed && liveSess.mode === activeMode) {
          liveSess.selectedFile = file
          liveSess.diffResult = res
          liveSess.changeFilter = 'all'
          liveSess.canvasSurface = defaultCanvasSurfaceFor(res)
          liveSess.selectedItemId = res.items[0]?.id ?? null
          liveSess.selectedScalarPath = null
          liveSess.activeCodePropPath = null
          liveSess.manualMonacoPropPath = null
        }
        return
      }
      if (compareSeqRef.current !== seq) return
      setDiffResult(res)
      setChangeFilter('all')
      setCanvasSurface(defaultCanvasSurfaceFor(res))
      const firstItem = res.items[0]
      setSelectedItemId(firstItem?.id ?? null)
      setSelectedScalarPath(null)
      setActiveCodePropPath(null)
      setManualMonacoPropPath(null)
    } catch (err) {
      if (!mountedRef.current || compareSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : 'Semantic diff failed.')
    } finally {
      if (mountedRef.current && compareSeqRef.current === seq) setDiffLoading(false)
    }
  }, [activeProjectId, activeSolutionId, branchResult, durableStore, effectiveDiffId, mode, onCompare, prResolution, useMergeBase, workingBaseRef])
  runCompareForFileRef.current = runCompareForFile

  // Auto-compare initial target package in workingTree mode if opened from Solution Explorer
  useEffect(() => {
    if (initialTriggeredRef.current || initialResult || !onCompare || !initialTarget) return
    if (contextLoading) return
    if (mode !== 'workingTree') return
    if (!context?.trusted || !context?.isGitRepo) return
    if (initialTarget.packageId || initialTarget.relativePath) {
      initialTriggeredRef.current = true
      const targetDiffId = effectiveDiffId
      const matching = context.changedFiles.find(f =>
        (initialTarget.packageId && f.packageId === initialTarget.packageId)
        || (initialTarget.relativePath && f.relativePath.toLowerCase() === initialTarget.relativePath.toLowerCase())
      )
      if (matching) {
        void runCompareForFile(matching).then(() => {
          const liveSess = durableStore?.get(targetDiffId)
          if (liveSess && !liveSess.disposed && liveSess.diffResult) {
            liveSess.initialTargetTriggered = true
          }
        })
      } else if (initialTarget.packageId) {
        const seq = ++compareSeqRef.current
        setDiffLoading(true)
        void onCompare({
          mode: 'workingTree',
          ...(initialTarget.projectId ? { projectId: initialTarget.projectId } : {}),
          packageId: initialTarget.packageId,
          baseRef: workingBaseRef
        }).then(res => {
          const liveSess = durableStore?.get(targetDiffId)
          if (!mountedRef.current) {
            if (liveSess && !liveSess.disposed && liveSess.mode === 'workingTree') {
              liveSess.diffResult = res
              liveSess.changeFilter = 'all'
              liveSess.canvasSurface = defaultCanvasSurfaceFor(res)
              liveSess.selectedItemId = res.items[0]?.id ?? null
              liveSess.selectedScalarPath = null
              liveSess.activeCodePropPath = null
              liveSess.manualMonacoPropPath = null
              liveSess.initialTargetTriggered = true
            }
            return
          }
          if (compareSeqRef.current !== seq) return
          if (liveSess && !liveSess.disposed) liveSess.initialTargetTriggered = true
          setDiffResult(res)
          setChangeFilter('all')
          setCanvasSurface(defaultCanvasSurfaceFor(res))
          setSelectedItemId(res.items[0]?.id ?? null)
          setSelectedScalarPath(null)
          setActiveCodePropPath(null)
          setManualMonacoPropPath(null)
        }).catch(err => {
          if (!mountedRef.current || compareSeqRef.current !== seq) return
          setError(err instanceof Error ? err.message : 'Semantic diff failed.')
        }).finally(() => {
          if (mountedRef.current && compareSeqRef.current === seq) setDiffLoading(false)
        })
      }
    }
  }, [context, contextLoading, durableStore, effectiveDiffId, initialResult, initialTarget, mode, onCompare, runCompareForFile, workingBaseRef])

  const handleCompareBranches = async () => {
    if (!onListBranchFiles) return
    const seq = ++branchSeqRef.current
    setBranchLoading(true)
    setError('')
    try {
      const res = await onListBranchFiles({
        ...(activeSolutionId ? { solutionId: activeSolutionId } : {}),
        ...(activeProjectId ? { projectId: activeProjectId } : {}),
        baseRef: branchBaseRef,
        headRef: branchHeadRef,
        useMergeBase
      })
      if (!mountedRef.current || branchSeqRef.current !== seq) return
      setBranchResult(res)
      if (res.changedFiles.length > 0) {
        await runCompareForFile(
          res.changedFiles[0]!,
          'branchToBranch',
          res.effectiveBaseSha,
          res.headSha,
          `${res.baseRef} (${res.effectiveBaseSha.slice(0, 7)})`,
          `${res.headRef} (${res.headSha.slice(0, 7)})`
        )
      } else {
        compareSeqRef.current += 1
        setDiffResult(null)
        setSelectedFile(null)
        setSelectedItemId(null)
        setChangeFilter('all')
      }
    } catch (err) {
      if (!mountedRef.current || branchSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : 'Could not compare Git branches.')
    } finally {
      if (mountedRef.current && branchSeqRef.current === seq) setBranchLoading(false)
    }
  }

  /** Explicit user click ONLY — never auto-fetch on paste! */
  const handleLoadPrDiff = async () => {
    if (!onLoadPr || !prInput.trim()) return
    const seq = ++prSeqRef.current
    setPrLoading(true)
    setError('')
    try {
      const res = await onLoadPr({
        ...(activeSolutionId ? { solutionId: activeSolutionId } : {}),
        ...(activeProjectId ? { projectId: activeProjectId } : {}),
        prInput: prInput.trim(),
        ...(prBaseOverride.trim() ? { baseRefOverride: prBaseOverride.trim() } : {})
      })
      if (!mountedRef.current || prSeqRef.current !== seq) return
      setPrResolution(res)
      if (res.changedFiles.length > 0) {
        await runCompareForFile(
          res.changedFiles[0]!,
          'prLink',
          res.mergeBaseSha,
          res.headSha,
          `${res.baseRef} (${res.mergeBaseSha.slice(0, 7)})`,
          `PR #${res.prNumber} (${res.headRef})`
        )
      } else {
        compareSeqRef.current += 1
        setDiffResult(null)
        setSelectedFile(null)
        setSelectedItemId(null)
        setChangeFilter('all')
      }
    } catch (err) {
      if (!mountedRef.current || prSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : 'Could not load Pull Request diff.')
    } finally {
      if (mountedRef.current && prSeqRef.current === seq) setPrLoading(false)
    }
  }

  const handlePickBefore = async () => {
    if (!onPickLocalFile) return
    const seq = ++pickSeqRef.current
    setError('')
    try {
      const picked = await onPickLocalFile()
      if (!mountedRef.current || pickSeqRef.current !== seq) return
      if (picked) setBeforePicked(picked)
    } catch (err) {
      if (!mountedRef.current || pickSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : 'Could not open baseline file.')
    }
  }

  const handlePickAfter = async () => {
    if (!onPickLocalFile) return
    const seq = ++pickSeqRef.current
    setError('')
    try {
      const picked = await onPickLocalFile()
      if (!mountedRef.current || pickSeqRef.current !== seq) return
      if (picked) {
        setAfterPicked(picked)
        setLocalTargetPackageKey('')
      }
    } catch (err) {
      if (!mountedRef.current || pickSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : 'Could not open comparison target file.')
    }
  }

  const handleCompareLocalFiles = async () => {
    if (!onCompare || !beforePicked) return
    const seq = ++compareSeqRef.current
    setDiffLoading(true)
    setError('')
    try {
      const pkgTarget = workspacePackages.find(p => p.key === localTargetPackageKey)
      const res = await onCompare({
        mode: 'localFile',
        beforeFileId: beforePicked.fileId,
        beforeLabel: beforePicked.fileName,
        ...(afterPicked ? { afterFileId: afterPicked.fileId, afterLabel: afterPicked.fileName } : {}),
        ...(!afterPicked && pkgTarget ? { projectId: pkgTarget.projectId, packageId: pkgTarget.packageId, afterLabel: pkgTarget.label } : {}),
        fileKind: afterPicked?.fileKind ?? beforePicked.fileKind
      })
      if (!mountedRef.current || compareSeqRef.current !== seq) return
      setDiffResult(res)
      setChangeFilter('all')
      setCanvasSurface(defaultCanvasSurfaceFor(res))
      setSelectedItemId(res.items[0]?.id ?? null)
      setSelectedScalarPath(null)
      setActiveCodePropPath(null)
      setManualMonacoPropPath(null)
    } catch (err) {
      if (!mountedRef.current || compareSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : 'Local file diff failed.')
    } finally {
      if (mountedRef.current && compareSeqRef.current === seq) setDiffLoading(false)
    }
  }

  const filteredItems = useMemo<readonly SsisSemanticDiffItemDto[]>(() => {
    if (!diffResult) return []
    if (changeFilter === 'all') return diffResult.items
    return diffResult.items.filter(item => item.changeKind === changeFilter)
  }, [diffResult, changeFilter])

  const selectedItem = useMemo<SsisSemanticDiffItemDto | null>(
    () => filteredItems.find(i => i.id === selectedItemId) ?? filteredItems[0] ?? null,
    [filteredItems, selectedItemId]
  )

  const scalarProps = useMemo<readonly SsisSemanticDiffPropertyDto[]>(
    () => (selectedItem?.properties ?? []).filter(p => !isCodeOrMultilineProperty(p)),
    [selectedItem]
  )

  const codeProps = useMemo<readonly SsisSemanticDiffPropertyDto[]>(
    () => (selectedItem?.properties ?? []).filter(isCodeOrMultilineProperty),
    [selectedItem]
  )

  const manualMonacoProp = useMemo<SsisSemanticDiffPropertyDto | null>(
    () => (manualMonacoPropPath
      ? scalarProps.find(p => p.path === manualMonacoPropPath && !p.isSensitive) ?? null
      : null),
    [manualMonacoPropPath, scalarProps]
  )

  const activeCodeProp = useMemo<SsisSemanticDiffPropertyDto | null>(
    () => codeProps.find(p => p.path === activeCodePropPath) ?? codeProps[0] ?? null,
    [codeProps, activeCodePropPath]
  )

  const monacoTargetProp = manualMonacoProp ?? activeCodeProp

  const effectiveCanvasSurface = useMemo<'controlFlow' | string>(() => {
    if (!diffResult) return 'controlFlow'
    if (canvasSurface === 'controlFlow') {
      if (diffResult.controlFlowCanvas) return 'controlFlow'
      if (diffResult.dataFlowCanvases.length > 0) return diffResult.dataFlowCanvases[0]!.taskId
      return 'controlFlow'
    }
    if (diffResult.dataFlowCanvases.some(df => df.taskId === canvasSurface)) return canvasSurface
    return defaultCanvasSurfaceFor(diffResult)
  }, [canvasSurface, diffResult])

  const activeDataFlowCanvas = useMemo(
    () => (effectiveCanvasSurface !== 'controlFlow'
      ? diffResult?.dataFlowCanvases.find(df => df.taskId === effectiveCanvasSurface)
      : undefined),
    [effectiveCanvasSurface, diffResult]
  )

  const selectDiffItem = useCallback((item: SsisSemanticDiffItemDto) => {
    setSelectedItemId(item.id)
    setSelectedScalarPath(null)
    setActiveCodePropPath(null)
    setManualMonacoPropPath(null)
    if (item.dataFlowTaskId && item.category.startsWith('dataFlow')) {
      setCanvasSurface(item.dataFlowTaskId)
    } else if (item.canvasNodeId && !item.category.startsWith('dataFlow')) {
      setCanvasSurface('controlFlow')
    }
  }, [])

  const handleCanvasSelectNode = useCallback((nodeId: string) => {
    if (!diffResult) return
    const match = diffResult.items.find(item => item.canvasNodeId === nodeId)
    if (match) {
      if (changeFilter !== 'all' && match.changeKind !== changeFilter) {
        setChangeFilter('all')
      }
      selectDiffItem(match)
    }
  }, [changeFilter, diffResult, selectDiffItem])

  const refOptions = useMemo(() => {
    const names = new Set<string>(['HEAD'])
    for (const r of context?.refs ?? []) names.add(r.shortName)
    return [...names]
  }, [context])

  const fileOverrideScope = diffResult?.relativePath || selectedFile?.relativePath || ''
  const scriptOverrideKey = `script:${fileOverrideScope}`
  const propOverrideKey = selectedItem && monacoTargetProp
    ? `${fileOverrideScope}::${selectedItem.id}:${monacoTargetProp.path}`
    : ''

  return <div
    className={`ssis-diff-view${visible ? '' : ' is-hidden'}`}
    data-testid="ssis-semantic-diff-view"
    data-diff-visible={visible ? 'true' : 'false'}
    aria-label="Semantic SSIS Git Diff"
    aria-hidden={visible ? undefined : true}
  >
    <div className="ssis-sdiff-header">
      <div className="ssis-diff-header-top">
        <div className="ssis-diff-title" title={context?.currentBranch ? `Semantic SSIS Diff, on branch ${context.currentBranch}` : 'Semantic SSIS Diff'}>
          <Icon name="git-compare" />
          <strong>Semantic SSIS Diff</strong>
          {context?.currentBranch && <span className="ssis-pill neutral ssis-diff-branch">{context.currentBranch}</span>}
          {diffResult?.hintsLoaded && <span className="ssis-pill info" title="Loaded .varia/component-hints.json (Layer 4)">Hints Active</span>}
          {diffResult?.wasEncrypted && <span className="ssis-pill warn" title="Sensitive values redacted"><Icon name="lock" />Secrets Redacted</span>}
        </div>
        <div className="ssis-diff-header-actions">
          <Segmented id={`${refsListId}-mode`} label="Diff comparison mode" manual scroll value={mode} segments={diffModes} onChange={next => handleSwitchMode(next as SsisDiffMode)} />
        </div>
      </div>

      <div className="ssis-diff-controls-row">
        {workspaces && workspaces.length > 1 && <label className="ssis-diff-field">
          <span>Solution</span>
          <select
            aria-label="Diff solution"
            value={activeSolutionId ?? ''}
            onChange={event => {
              const nextId = event.target.value || undefined
              setSelectedSolutionId(nextId)
              const nextWs = workspaces.find(w => w.solutionId === nextId)
              const nextProjId = nextWs?.projects.find(p => p.startup && p.state === 'loaded')?.id
                ?? nextWs?.projects.find(p => p.state === 'loaded')?.id
                ?? nextWs?.projects[0]?.id
              setSelectedFile(null)
              setDiffResult(null)
              setBranchResult(null)
              setPrResolution(null)
              void loadContext(workingBaseRef, { solutionIdOverride: nextId, projectIdOverride: nextProjId })
            }}
          >
            {workspaces.map(ws => ws.solutionId && <option key={ws.solutionId} value={ws.solutionId}>{solutionDisplayName(ws)}</option>)}
          </select>
        </label>}
        {mode === 'workingTree' && <>
          <label className="ssis-diff-field">
            <span>Compare against</span>
            <select
              aria-label="Working tree base revision"
              value={workingBaseRef}
              onChange={event => {
                const next = event.target.value
                setWorkingBaseRef(next)
                void loadContext(next, { reconcileCurrentDiff: true })
              }}
            >
              {refOptions.map(ref => <option key={ref} value={ref}>{ref}</option>)}
            </select>
          </label>
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={contextLoading} onClick={() => void loadContext(workingBaseRef, { reconcileCurrentDiff: true })}>
            <Icon name="refresh" spin={contextLoading} />
            <span>Refresh</span>
          </button>
        </>}

        {mode === 'branchToBranch' && <>
          <label className="ssis-diff-field">
            <span>Base</span>
            <input
              type="text"
              list={refsListId}
              aria-label="Base branch or ref"
              value={branchBaseRef}
              onChange={event => setBranchBaseRef(event.target.value)}
              placeholder="main"
            />
          </label>
          <span className="ssis-diff-arrow" aria-hidden="true"><Icon name="arrow-right" /></span>
          <label className="ssis-diff-field">
            <span>Head</span>
            <input
              type="text"
              list={refsListId}
              aria-label="Head branch or ref"
              value={branchHeadRef}
              onChange={event => setBranchHeadRef(event.target.value)}
              placeholder="feature/my-etl"
            />
          </label>
          <datalist id={refsListId}>
            {refOptions.map(ref => <option key={ref} value={ref} />)}
          </datalist>
          <label className="ssis-diff-checkbox" title="Compare against git merge-base (three-dot diff)">
            <input type="checkbox" checked={useMergeBase} onChange={event => setUseMergeBase(event.target.checked)} />
            <span>Merge-base (...)</span>
          </label>
          <button type="button" className="ui-button primary" disabled={branchLoading || !branchBaseRef.trim() || !branchHeadRef.trim()} onClick={() => void handleCompareBranches()}>
            <Icon name={branchLoading ? 'loading' : 'git-compare'} spin={branchLoading} />
            <span>{branchLoading ? 'Comparing…' : 'Compare Branches'}</span>
          </button>
        </>}

        {mode === 'prLink' && <>
          <label className="ssis-diff-field is-grow">
            <span>GitHub / GHE PR URL or #N</span>
            <input
              type="text"
              aria-label="Pull Request URL or number"
              data-testid="ssis-diff-pr-input"
              value={prInput}
              onChange={event => setPrInput(event.target.value)}
              placeholder="https://github.com/org/repo/pull/42 or #42"
            />
          </label>
          <label className="ssis-diff-field is-compact">
            <span>Base override (optional)</span>
            <input
              type="text"
              aria-label="Optional PR base branch override"
              value={prBaseOverride}
              onChange={event => setPrBaseOverride(event.target.value)}
              placeholder="auto"
            />
          </label>
          <button type="button" className="ui-button primary" data-testid="ssis-diff-load-pr-btn" disabled={prLoading || !prInput.trim()} onClick={() => void handleLoadPrDiff()}>
            <Icon name={prLoading ? 'loading' : 'cloud-download'} spin={prLoading} />
            <span>{prLoading ? 'Loading PR…' : 'Load PR Diff'}</span>
          </button>
        </>}

        {mode === 'localFile' && <>
          <button type="button" className="ui-button ssis-diff-pick" data-control-variant="secondary" title={beforePicked?.fileName} onClick={() => void handlePickBefore()}>
            <Icon name="folder-opened" />
            <span>{beforePicked ? `Baseline: ${beforePicked.fileName}` : 'Pick Baseline File…'}</span>
          </button>
          <span className="ssis-diff-arrow" aria-hidden="true"><Icon name="arrow-right" /></span>
          {workspacePackages.length > 0 && <select
            aria-label="Comparison target package"
            value={localTargetPackageKey}
            onChange={event => {
              setLocalTargetPackageKey(event.target.value)
              if (event.target.value) setAfterPicked(null)
            }}
          >
            <option value="">Or choose open package…</option>
            {workspacePackages.map(pkg => <option key={pkg.key} value={pkg.key}>{pkg.label}</option>)}
          </select>}
          <button type="button" className="ui-button ssis-diff-pick" data-control-variant="secondary" title={afterPicked?.fileName} onClick={() => void handlePickAfter()}>
            <Icon name="folder-opened" />
            <span>{afterPicked ? `Target: ${afterPicked.fileName}` : 'Pick Target File…'}</span>
          </button>
          <button type="button" className="ui-button primary" disabled={diffLoading || !beforePicked || (!afterPicked && !localTargetPackageKey)} onClick={() => void handleCompareLocalFiles()}>
            <Icon name="git-compare" />
            <span>Compare Offline</span>
          </button>
        </>}
      </div>

      {mode === 'prLink' && prResolution && <div className="ssis-diff-pr-banner" data-testid="ssis-diff-pr-banner">
        <span className="ssis-pill accent">PR #{prResolution.prNumber}</span>
        <strong className="ssis-diff-pr-title">{prResolution.title}</strong>
        <span className="ssis-diff-pr-refs">
          <span className="ssis-pill neutral">{prResolution.baseRef}</span>
          <Icon name="arrow-right" />
          <span className="ssis-pill info">{prResolution.headRef}</span>
        </span>
        {prResolution.author && <span className="ssis-diff-pr-meta">by {prResolution.author}</span>}
        <span className="ssis-pill neutral" title={`Verified against remote '${prResolution.remoteName}'`}>
          <Icon name="remote" />
          <span>{prResolution.host}</span>
        </span>
      </div>}

      {context && !context.trusted && mode !== 'localFile' && <div className="ssis-diff-notice" role="status">
        <Icon name="warning" />
        <span>Workspace is in Restricted Mode. Git &amp; PR operations require a Trusted Workspace, or switch to Local File for offline diff.</span>
        {onTrustWorkspace && <button type="button" className="ui-button primary" onClick={() => onTrustWorkspace(activeProjectId)}>
          <Icon name="workspace-trusted" />
          <span>Trust Folder</span>
        </button>}
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => handleSwitchMode('localFile')}>
          <span>Use Local File Diff</span>
        </button>
      </div>}

      {error && <div className="ssis-diff-error" role="alert">
        <Icon name="error" />
        <span>{error}</span>
        <button type="button" className="ui-button icon-button" aria-label="Dismiss diff error" onClick={() => setError('')}>
          <Icon name="close" />
        </button>
      </div>}
    </div>

    <ResizableSplit
      className="ssis-diff-body"
      side="left"
      railAs="aside"
      railLabel="Changed SSIS files"
      railClassName="ssis-diff-files-pane"
      label="Resize Changed SSIS files"
      storageKey="ssis.diff.files"
      defaultWidth={248}
      minWidth={180}
      maxWidth={460}
      minOtherWidth={360}
      maxShare={0.38}
      railOpen={mode !== 'localFile'}
      rail={<>
        <div className="ssis-diff-files-hdr">
          <span>Changed SSIS Files</span>
          <span className="ssis-pill neutral">{activeChangedFiles.length}</span>
        </div>
        <div className="ssis-diff-files-search">
          <SearchField label="Filter changed SSIS files" placeholder="Filter .dtsx, .params, .cs…" value={fileFilter} onChange={setFileFilter} />
        </div>
        <div className="ssis-diff-files-list" role="listbox" aria-label="Changed files list">
          {activeChangedFiles.length === 0 ? <div className="ssis-diff-empty-list">
            {mode === 'prLink' && !prResolution
              ? 'Paste a PR URL or #N above and click Load PR Diff.'
              : mode === 'branchToBranch' && !branchResult
                ? 'Choose Base & Head branches and click Compare Branches.'
                : fileFilter.trim() && rawChangedFiles.length > 0
                  ? `No changed files match "${fileFilter.trim()}".`
                  : 'No changed SSIS files found.'}
          </div> : activeChangedFiles.map(file => {
            const active = selectedFile?.relativePath === file.relativePath
            return <button
              key={file.relativePath}
              type="button"
              role="option"
              aria-selected={active}
              className={`ssis-diff-file-row${active ? ' is-selected' : ''}`}
              onClick={() => void runCompareForFile(file)}
            >
              <span className={`ssis-diff-status-dot is-${file.status}`}>{statusBadgeLabel(file.status)}</span>
              <span className="ssis-diff-file-copy">
                <span className="ssis-diff-file-name">{file.fileName}</span>
                <span className="ssis-diff-file-path">{file.relativePath}</span>
              </span>
              <span className="ssis-diff-kind-tag">{fileKindLabel(file.fileKind)}</span>
            </button>
          })}
        </div>
      </>}
    >
      <main className="ssis-diff-main">
        {diffLoading ? <EmptyState icon="loading" title="Computing 4-layer semantic SSIS diff…" /> : !diffResult ? mode === 'localFile' ? <EmptyState icon="git-compare" title="No comparison to show" detail="Pick a baseline and a target, then choose Compare Offline." />
          : selectedFile ? <EmptyState icon="git-compare" title="No comparison to show" detail={<>Choose <bdi>{selectedFile.fileName}</bdi> again to compare it, or choose another changed file.</>} />
            : <EmptyState icon="git-compare" title="No SSIS file selected"
              detail="Choose a changed file to compare its control flow, data flow lineage, SQL, scripts, parameters and connection managers." /> : diffResult.locked && diffResult.lockedCode === 'ENCRYPTED_PACKAGE_LOCKED' ? <div className="ssis-diff-locked-state" data-testid="ssis-diff-locked-prompt">
          <Icon name="lock" />
          <strong>Package Encrypted (EncryptAllWithPassword)</strong>
          <p>{diffResult.lockedMessage || 'Unlock this project to decrypt the package in memory and view its semantic diff (inner sensitive values stay redacted).'}</p>
          {onUnlockProject && (diffResult.projectId ?? activeProjectId) && <button
            type="button"
            className="ui-button primary"
            onClick={() => onUnlockProject(diffResult.projectId ?? activeProjectId!)}
          >
            <Icon name="unlock" />
            <span>Unlock to Diff</span>
          </button>}
        </div> : <>
          <div className="ssis-diff-summary-bar">
            <div className="ssis-diff-summary-left">
              <strong title={diffResult.relativePath || selectedFile?.relativePath}>{diffResult.relativePath || selectedFile?.relativePath || 'Semantic Diff'}</strong>
              {(diffResult.beforeLabel || diffResult.afterLabel) && <span className="ssis-diff-sides-label" title={[diffResult.beforeLabel, diffResult.afterLabel].filter(Boolean).join(' → ')}>
                <span>{diffResult.beforeLabel}</span>
                <Icon name="arrow-right" />
                <span>{diffResult.afterLabel}</span>
              </span>}
            </div>
            <div className="ssis-diff-summary-counts">
              <span className="ssis-diff-count is-added" title={`${diffResult.addedCount} added`}>+{diffResult.addedCount}<span className="ssis-diff-count-word"> added</span></span>
              <span className="ssis-diff-count is-modified" title={`${diffResult.modifiedCount} modified`}>~{diffResult.modifiedCount}<span className="ssis-diff-count-word"> modified</span></span>
              <span className="ssis-diff-count is-removed" title={`${diffResult.removedCount} removed`}>-{diffResult.removedCount}<span className="ssis-diff-count-word"> removed</span></span>
            </div>
          </div>

          {diffResult.fileKind === 'script' && diffResult.codeDocument ? <div className="ssis-diff-script-surface">
            <MonacoDiffField
              title={diffResult.relativePath || 'Script File'}
              visible={visible}
              beforeLabel={diffResult.beforeLabel}
              afterLabel={diffResult.afterLabel}
              original={diffResult.codeDocument.beforeText}
              modified={diffResult.codeDocument.afterText}
              detectedLanguage={diffResult.codeDocument.language}
              languageOverride={langOverrides[scriptOverrideKey]}
              sideBySideChoice={codeSideBySide}
              onSideBySideChoice={setCodeSideBySide}
              onLanguageOverrideChange={next => setLangOverrides(prev => {
                const copy = { ...prev }
                if (next) copy[scriptOverrideKey] = next
                else delete copy[scriptOverrideKey]
                return copy
              })}
              height={460}
              ariaLabel="Script diff editor"
            />
          </div> : <div className="ssis-diff-content-stack">
            {(diffResult.controlFlowCanvas || diffResult.dataFlowCanvases.length > 0) && <ResizableDock
              as="section"
              side="top"
              className="ssis-diff-canvas-section"
              aria-label="Visual package diff canvas"
              label="Resize Visual package diff canvas"
              storageKey="ssis.diff.canvas"
              defaultSize={230}
              minSize={140}
              maxSize={520}
              minOtherSize={230}
              maxShare={0.55}
            >
              <div className="ssis-diff-surface-tabs" role="tablist" aria-label="Compared design surfaces">
                {diffResult.controlFlowCanvas && <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveCanvasSurface === 'controlFlow'}
                  className={`ssis-sub-tab${effectiveCanvasSurface === 'controlFlow' ? ' is-active' : ''}`}
                  onClick={() => setCanvasSurface('controlFlow')}
                >
                  <Icon name="ssis-controlflow" />
                  <TabLabel text="Control Flow" />
                  <span className="ssis-sub-tab-count">{Object.keys(diffResult.controlFlowCanvas.overlays).length}</span>
                </button>}
                {diffResult.dataFlowCanvases.map(df => (
                  <button
                    key={df.taskId}
                    type="button"
                    role="tab"
                    aria-selected={effectiveCanvasSurface === df.taskId}
                    className={`ssis-sub-tab${effectiveCanvasSurface === df.taskId ? ' is-active' : ''}`}
                    onClick={() => setCanvasSurface(df.taskId)}
                  >
                    <Icon name="ssis-dataflow" />
                    <TabLabel text={df.taskName} />
                    <span className="ssis-sub-tab-count">{Object.keys(df.overlays).length}</span>
                  </button>
                ))}
              </div>
              <DiffCanvasPreview
                mode={effectiveCanvasSurface === 'controlFlow' ? 'controlFlow' : 'dataFlow'}
                surfaceIdentity={`${diffResult.relativePath ?? ''}::${diffResult.beforeLabel ?? ''}::${diffResult.afterLabel ?? ''}::${effectiveCanvasSurface}`}
                controlFlow={diffResult.controlFlowCanvas ?? undefined}
                dataFlow={activeDataFlowCanvas}
                selectedNodeId={selectedItem?.canvasNodeId ?? null}
                onSelectNode={handleCanvasSelectNode}
              />
            </ResizableDock>}

            <section className="ssis-diff-inspector-split" aria-label="Semantic changes and property inspector">
              <ResizableSplit
                side="left"
                railAs="div"
                railClassName="ssis-diff-tree-pane"
                label="Resize Semantic changes tree"
                storageKey="ssis.diff.tree"
                defaultWidth={340}
                minWidth={160}
                maxWidth={560}
                minOtherWidth={280}
                maxShare={0.42}
                rail={<>
                  <div className="ssis-diff-tree-hdr" data-overflow-toolbar="">
                    <span className="ssis-diff-tree-title">Semantic Changes</span>
                    <BarChoice label="Filter semantic changes" value={changeFilter} options={changeFilters} onChange={next => setChangeFilter(next as typeof changeFilter)}>
                      <Segmented id={`${refsListId}-changes`} label="Filter semantic changes" value={changeFilter} segments={changeFilters} onChange={next => setChangeFilter(next as typeof changeFilter)} />
                    </BarChoice>
                    <ToolbarOverflow />
                  </div>
                  <div className="ssis-diff-tree-list" role="tree" aria-label="Semantic change list">
                    {filteredItems.length === 0 ? <div className="ssis-diff-empty-list">No semantic changes in this view.</div>
                      : filteredItems.map(item => {
                        const active = selectedItem?.id === item.id
                        return <button
                          key={item.id}
                          type="button"
                          role="treeitem"
                          aria-selected={active}
                          title={item.summary ? `${item.name}\n${item.summary}` : item.name}
                          className={`ssis-diff-item-row is-${item.changeKind}${active ? ' is-selected' : ''}`}
                          onClick={() => selectDiffItem(item)}
                        >
                          <span className={`ssis-diff-change-badge is-${item.changeKind}`}>
                            {item.changeKind === 'added' ? '+' : item.changeKind === 'removed' ? '-' : '~'}
                          </span>
                          <span className="ssis-diff-item-copy">
                            <span className="ssis-diff-item-name">{item.name}</span>
                            <span className="ssis-diff-item-meta">
                              <span>{categoryLabel(item.category)}</span>
                              {item.objectType && <span>{item.objectType}</span>}
                              {item.summary && <span>{item.summary}</span>}
                            </span>
                          </span>
                        </button>
                      })}
                  </div>
                </>}
              >
                <div className="ssis-diff-detail-pane">
                {!selectedItem ? <EmptyState icon="git-compare" title="No change selected" detail="Select a semantic change on the left to see its properties." /> : <>
                  <div className="ssis-diff-detail-hdr">
                    <strong>{selectedItem.name}</strong>
                    <span className={`ssis-pill ${selectedItem.changeKind === 'added' ? 'ok' : selectedItem.changeKind === 'removed' ? 'error' : 'warn'}`}>
                      {selectedItem.changeKind}
                    </span>
                    {selectedItem.objectType && <span className="ssis-pill neutral">{selectedItem.objectType}</span>}
                    <span className="ssis-diff-detail-counts">
                      {scalarProps.length > 0 && <span className="ssis-pill neutral">{scalarProps.length} {scalarProps.length === 1 ? 'property' : 'properties'}</span>}
                      {codeProps.length > 0 && <span className="ssis-pill info">{codeProps.length} {codeProps.length === 1 ? 'code diff' : 'code diffs'}</span>}
                    </span>
                  </div>

                  {selectedItem.properties.length === 0 && <div className="ssis-diff-empty-list">No property-level differences for this item.</div>}

                  {scalarProps.length > 0 && <div className={`ssis-diff-prop-table-card${monacoTargetProp ? ' is-compact' : ''}`} data-testid="ssis-diff-prop-table-card">
                    <div className="ssis-diff-section-bar">
                      <span className="ssis-diff-section-title">
                        <Icon name="table" />
                        <span>Structured Property Changes</span>
                      </span>
                      <span className="ssis-diff-section-hint">Click a row to highlight · Use Monaco Diff toggle for character diffing</span>
                    </div>
                    <div className="ssis-diff-prop-table-scroll">
                      <table className="ssis-diff-prop-table" data-testid="ssis-diff-prop-table" aria-label={`Property changes for ${selectedItem.name}`}>
                        <thead>
                          <tr>
                            <th className="col-prop">Property</th>
                            <th className="col-before">Before</th>
                            <th className="col-after">After</th>
                            <th className="col-status">Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {scalarProps.map(prop => {
                            const { prefix, leaf } = splitPropertyLabel(prop.label)
                            const isExpr = isExpressionProperty(prop)
                            const isRowSelected = selectedScalarPath === prop.path
                            const isInspecting = manualMonacoProp?.path === prop.path
                            return <tr
                              key={prop.path}
                              data-testid="ssis-diff-prop-row"
                              data-prop-path={prop.path}
                              aria-selected={isRowSelected}
                              className={`ssis-diff-prop-tr is-${prop.changeKind}${isRowSelected ? ' is-selected' : ''}${isInspecting ? ' is-inspecting' : ''}`}
                              onClick={() => setSelectedScalarPath(prop.path)}
                            >
                              <td className="col-prop" title={prop.label}>
                                <span className="ssis-diff-prop-name-cell">
                                  {prop.isSensitive && <Icon name="lock" />}
                                  {isExpr && <span className="ssis-diff-fx-badge" data-testid="ssis-diff-fx-badge" title="SSIS Property Expression" aria-label="Expression"><Icon name="ssis-expression" /></span>}
                                  <span className="ssis-diff-prop-label">
                                    {prefix && <span className="ssis-diff-prop-prefix">{prefix}</span>}
                                    <span className="ssis-diff-prop-leaf">{leaf}</span>
                                  </span>
                                </span>
                              </td>
                              <td className="col-before">
                                <PropertyDiffValueCell prop={prop} side="before" />
                              </td>
                              <td className="col-after">
                                <PropertyDiffValueCell prop={prop} side="after" />
                              </td>
                              <td className="col-status">
                                <div className="ssis-diff-status-cell">
                                  <span className={`ssis-diff-status-pill is-${prop.changeKind}`}>{prop.changeKind}</span>
                                  {!prop.isSensitive && <button
                                    type="button"
                                    className={`ssis-diff-inspect-btn${isInspecting ? ' is-active' : ''}`}
                                    data-testid="ssis-diff-inspect-monaco-btn"
                                    aria-label={`Inspect ${prop.label} in Monaco Diff`}
                                    aria-pressed={isInspecting}
                                    title={isInspecting ? 'Hide Monaco Diff for this property' : 'Inspect in Monaco Diff'}
                                    onClick={event => {
                                      event.stopPropagation()
                                      setSelectedScalarPath(prop.path)
                                      setManualMonacoPropPath(prev => (prev === prop.path ? null : prop.path))
                                    }}
                                  >
                                    <Icon name="git-compare" />
                                  </button>}
                                </div>
                              </td>
                            </tr>
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>}

                  {monacoTargetProp && <div className="ssis-diff-code-surface" data-testid="ssis-diff-code-surface">
                    {(codeProps.length > 1 || (manualMonacoProp && codeProps.length > 0)) && <div className="ssis-diff-code-tabs" role="tablist" aria-label="Code property diffs">
                      {codeProps.map(prop => {
                        const { leaf } = splitPropertyLabel(prop.label)
                        const isActive = !manualMonacoProp && activeCodeProp?.path === prop.path
                        return <button
                          key={prop.path}
                          type="button"
                          role="tab"
                          aria-selected={isActive}
                          className={`ssis-sub-tab${isActive ? ' is-active' : ''}`}
                          onClick={() => {
                            setManualMonacoPropPath(null)
                            setActiveCodePropPath(prop.path)
                          }}
                        >
                          <Icon name="code" />
                          <TabLabel text={leaf} />
                          <span className="ssis-diff-code-tab-lang">{shortLanguageLabel(prop.language)}</span>
                        </button>
                      })}
                      {manualMonacoProp && <span className="ssis-sub-tab is-active">
                        <Icon name="git-compare" />
                        <span>{splitPropertyLabel(manualMonacoProp.label).leaf}</span>
                        <span className="ssis-diff-code-tab-lang">Property</span>
                      </span>}
                    </div>}
                    <MonacoDiffField
                      title={`${selectedItem.name} · ${monacoTargetProp.label}`}
                      visible={visible}
                      beforeLabel={diffResult.beforeLabel}
                      afterLabel={diffResult.afterLabel}
                      original={monacoTargetProp.beforeValue ?? ''}
                      modified={monacoTargetProp.afterValue ?? ''}
                      detectedLanguage={monacoTargetProp.language}
                      languageOverride={langOverrides[propOverrideKey]}
                      sideBySideChoice={codeSideBySide}
                      onSideBySideChoice={setCodeSideBySide}
                      onLanguageOverrideChange={next => setLangOverrides(prev => {
                        const copy = { ...prev }
                        if (next) copy[propOverrideKey] = next
                        else delete copy[propOverrideKey]
                        return copy
                      })}
                      height={scalarProps.length > 0 ? 240 : 300}
                      ariaLabel={`Diff for ${monacoTargetProp.label}`}
                      onClose={manualMonacoProp ? () => setManualMonacoPropPath(null) : undefined}
                      closeLabel={manualMonacoProp ? (codeProps.length > 0 ? 'Return to code diff' : 'Close Monaco diff') : undefined}
                    />
                  </div>}
                </>}
                </div>
              </ResizableSplit>
            </section>
          </div>}
        </>}
      </main>
    </ResizableSplit>
  </div>
}
