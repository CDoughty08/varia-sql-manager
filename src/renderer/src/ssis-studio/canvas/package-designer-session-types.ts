import type {
  SsisColumnTraceDto,
  SsisDataFlowDiagnosticDto,
  SsisSaveDataFlowInput,
  SsisSaveDataFlowResult,
  SsisSchemaColumnSnapshotDto,
  SsisSchemaPropagationPlanDto
} from '../../../../shared/ssis-studio/dataflow'
import type {
  SsisCanvasLayoutDto,
  SsisLayoutSidecarDto,
  SsisPackageGraphDto,
  SsisSavePackageGraphInput,
  SsisSavePackageGraphResult,
  SsisSavePackageLayoutInput,
  SsisSavePackageLayoutResult
} from '../../../../shared/ssis-studio/graph'
import type { Disposable } from '../../core/types'
import type { CanvasCamera } from './canvas-overlays'
import type { SsisDirtyDocument } from '../../services/files'
import type { ControlFlowHistory } from './ControlFlowGraph'
import type { ComponentIdRekey, DataFlowHistory } from './DataFlowGraph'

export type PackageSubTab = 'controlFlow' | 'dataFlow' | 'eventHandlers'

export type PackageGraphMeta = Pick<
  SsisPackageGraphDto,
  'packageName' | 'relativePath' | 'dtsId' | 'refId' | 'protectionLevel' | 'packageProperties' | 'fileSha256'
>

export interface DataFlowTaskSession {
  history: DataFlowHistory
  taskMeta: { readonly taskId: string; readonly taskName: string; readonly taskRefId: string }
  tracesByLineageId: Readonly<Record<string, SsisColumnTraceDto>>
  diagnostics: readonly SsisDataFlowDiagnosticDto[]
  selectedComponents: ReadonlySet<string>
  selectedPaths: ReadonlySet<string>
  activeLineageId: string | null
  propagationPlan: SsisSchemaPropagationPlanDto | null
  propagationPrevCols: readonly SsisSchemaColumnSnapshotDto[]
  camera?: CanvasCamera
  unsavedNewTask: boolean
  /** Read from the package and not on the canvas since. */
  unseen?: boolean
  /** The package version this task was read from; a task new in the designer uses the package's own. */
  fileSha256?: string
}

/** Where a Data Flow stood and what was selected in it. */
export type DataFlowPlace = Pick<DataFlowTaskSession, 'camera' | 'selectedComponents' | 'selectedPaths'>
export const dataFlowPlace = ({ camera, selectedComponents, selectedPaths }: DataFlowPlace): DataFlowPlace => ({ ...(camera ? { camera } : {}), selectedComponents, selectedPaths })

/** Components of a Data Flow that a save gave other ids. */
export interface DataFlowIdsMoved { readonly taskId: string; readonly rekey: ComponentIdRekey }

export interface PackageDesignerStoreHost {
  savePackageGraph(input: SsisSavePackageGraphInput): Promise<SsisSavePackageGraphResult>
  savePackageLayout(input: SsisSavePackageLayoutInput): Promise<SsisSavePackageLayoutResult>
  saveDataFlow(input: SsisSaveDataFlowInput): Promise<SsisSaveDataFlowResult>
  registerDirtyDocument(doc: SsisDirtyDocument, onSave: () => Promise<boolean>): Disposable
  markDocumentClean(id: string): void
  /** Whether a shared script is being linked in the package. */
  isLinking(packageId: string): boolean
  /** Runs a write once no shared script is being linked in the package. A link asked for meanwhile waits for it. The write looks up what to write only then, as the link can change it. */
  afterLink(packageId: string, write: () => Promise<void>): Promise<void>
  /** For what names components outside the designer, whose tab need not be open. */
  componentIdsMoved?(packageId: string, moved: DataFlowIdsMoved): void
  lintPackage?(packageId: string): Promise<unknown>
  analyzePortability?(packageId: string, targetId?: string): Promise<unknown>
  detachActiveDataViewers?(packageId: string): void
  scrubDataViewers?(packageId: string): void
}

export interface PackageDesignerSession {
  readonly packageId: string
  packageName: string
  projectId?: string
  loaded: boolean
  graphMeta: PackageGraphMeta | null
  history: ControlFlowHistory | null
  authoritativeLayout: SsisLayoutSidecarDto | null
  subTab: PackageSubTab
  dataFlowEverOpened: boolean
  eventHandlersEverOpened: boolean
  activeDataFlowId: string | null
  ehTargetId: string
  ehEventName: string
  selectedNodes: ReadonlySet<string>
  selectedConstraints: ReadonlySet<string>
  interactionMode: 'select' | 'pan'
  /** The user's choice; null until they make one, and the Toolbox is open while there is room for it (`toolboxFits`). */
  showToolbox: boolean | null
  showMinimap: boolean
  dfShowToolbox: boolean | null
  dfShowMinimap: boolean
  dfShowLineagePanel: boolean
  readonly cameras: Map<string, CanvasCamera>
  lastReloadSeq: number
  lastDfReloadSeq: number
  saving: boolean
  layoutSaving: boolean
  saveError: string
  dfSaving: boolean
  dfLayoutSaving: boolean
  dfSaveError: string
  readonly dataFlows: Map<string, DataFlowTaskSession>
  /** The places of the Data Flows a reload has dropped, each until its task has been read again. */
  readonly dataFlowPlaces: Map<string, DataFlowPlace>
  pendingLayoutTimer: ReturnType<typeof setTimeout> | null
  pendingLayout: SsisLayoutSidecarDto | null
  dfPendingLayoutTimer: ReturnType<typeof setTimeout> | null
  dfPendingLayout: SsisLayoutSidecarDto | null
  /** The layout that a save or a link settled is not written yet, or could not be. */
  dfLayoutUnwritten: boolean
  saveChain: Promise<unknown>
  inFlightSave: { readonly logicalRev: number; readonly layoutRev: number; readonly promise: Promise<boolean> } | null
  dfSaveChain: Promise<unknown>
  readonly dfInFlightSave: Map<string, { readonly logicalRev: number; readonly layoutRev: number; readonly promise: Promise<boolean> }>
  cfDirtyDisposer: { readonly revision: number; readonly dispose: () => void } | null
  readonly dfDirtyDisposers: Map<string, { readonly revision: number; readonly dispose: () => void }>
  disposed: boolean
}

/** Whether a designer this wide opens with its Toolbox; a narrower one leaves the room to the canvas. */
export const toolboxFits = (width: number | undefined) => width === undefined || width >= 600

/** Whether a designer this wide can show its Toolbox at all, with readable names beside a canvas that keeps its zoom buttons. */
export const toolboxHasRoom = (width: number | undefined) => width === undefined || width >= 400

/** What a designer's Toolbox button shows and does: off, with the reason, where the designer has no room for it. */
export const toolboxToggleProps = (name: string, shown: boolean, hasRoom: boolean) => ({
  className: `ui-button icon-button${shown ? ' is-active' : ''}`,
  title: hasRoom ? `Toggle ${name}` : `The designer is too narrow for the ${name}`,
  'aria-label': `Toggle ${name}`,
  'aria-pressed': shown,
  disabled: !hasRoom
})

export const emptyCanvasLayout: SsisCanvasLayoutDto = { nodes: {}, annotations: [] }

export function createPackageDesignerSession(
  packageId: string,
  packageName: string,
  projectId?: string,
  initialSubTab: PackageSubTab = 'controlFlow'
): PackageDesignerSession {
  return {
    packageId,
    packageName,
    ...(projectId !== undefined ? { projectId } : {}),
    loaded: false,
    graphMeta: null,
    history: null,
    authoritativeLayout: null,
    subTab: initialSubTab,
    dataFlowEverOpened: initialSubTab === 'dataFlow',
    eventHandlersEverOpened: initialSubTab === 'eventHandlers',
    activeDataFlowId: null,
    ehTargetId: '__package__',
    ehEventName: 'OnError',
    selectedNodes: new Set(),
    selectedConstraints: new Set(),
    interactionMode: 'select',
    showToolbox: null,
    showMinimap: true,
    dfShowToolbox: null,
    dfShowMinimap: true,
    dfShowLineagePanel: false,
    cameras: new Map(),
    lastReloadSeq: 0,
    lastDfReloadSeq: 0,
    saving: false,
    layoutSaving: false,
    saveError: '',
    dfSaving: false,
    dfLayoutSaving: false,
    dfSaveError: '',
    dataFlows: new Map(),
    dataFlowPlaces: new Map(),
    pendingLayoutTimer: null,
    pendingLayout: null,
    dfPendingLayoutTimer: null,
    dfPendingLayout: null,
    dfLayoutUnwritten: false,
    saveChain: Promise.resolve(),
    inFlightSave: null,
    dfSaveChain: Promise.resolve(),
    dfInFlightSave: new Map(),
    cfDirtyDisposer: null,
    dfDirtyDisposers: new Map(),
    disposed: false
  }
}
