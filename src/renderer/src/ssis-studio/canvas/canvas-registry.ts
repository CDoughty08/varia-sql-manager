// Lightweight active canvas controller registry & PR 3B Data Flow extension slot (zero import cycles).
import type { ReactNode } from 'react'
import type {
  SsisCanvasLayoutDto,
  SsisConstraintValue,
  SsisExecutableDto,
  SsisLayoutSidecarDto,
  SsisPackageGraphDto
} from '../../../../shared/ssis-studio/graph'
import type { SsisNodeHeatMetric } from '../../../../shared/ssis-studio/perf'
import type { SsisPortabilityTier } from '../../../../shared/ssis-studio/portability'

export interface SsisCanvasCommandHandler {
  readonly packageId: string
  undo(): void
  redo(): void
  save(): void
  deleteSelection(targetNodeId?: string, targetConstraintId?: string): void
  selectAll(): void
  zoomFit(): void
  zoomIn(): void
  zoomOut(): void
  autoLayout(): void
  renameSelected(nodeId?: string): void
  toggleDisable(nodeId?: string): void
  toggleCollapse(nodeId?: string): void
  setConstraintValue(value: SsisConstraintValue, constraintId?: string): void
  toggleConstraintLogicalAnd(constraintId?: string): void
  openEventHandlers(targetNodeId?: string): void
  editSelected?(targetNodeId?: string, targetConstraintId?: string): void
  openWinFormsEditor?(nodeId?: string): void
  saveAsBlueprint?(targetNodeId?: string): void
  insertBlueprint?(blueprintName?: string): void
  canDetachScript?(targetNodeId?: string): boolean
  detachScriptToLocalCopy?(targetNodeId?: string): void
  attachDataViewer?(targetPathId?: string): void
}

let activeDataViewerFindHandler: (() => void) | undefined

export function registerSsisDataViewerFindHandler(handler: () => void): () => void {
  activeDataViewerFindHandler = handler
  return () => {
    if (activeDataViewerFindHandler === handler) activeDataViewerFindHandler = undefined
  }
}

export function triggerSsisDataViewerFind(): void {
  activeDataViewerFindHandler?.()
}

let activeController: SsisCanvasCommandHandler | undefined
const controllersByPackage = new Map<string, SsisCanvasCommandHandler>()

export function registerSsisCanvasController(controller: SsisCanvasCommandHandler): () => void {
  controllersByPackage.set(controller.packageId, controller)
  activeController = controller
  return () => {
    if (controllersByPackage.get(controller.packageId) === controller) {
      controllersByPackage.delete(controller.packageId)
    }
    if (activeController === controller) {
      activeController = controllersByPackage.values().next().value
    }
  }
}

export function activateSsisCanvasController(packageId: string): void {
  const found = controllersByPackage.get(packageId)
  if (found) activeController = found
}

export function getSsisCanvasController(packageId?: string): SsisCanvasCommandHandler | undefined {
  if (packageId) return controllersByPackage.get(packageId) ?? activeController
  return activeController
}

// Clean extension slot for PR 3B's PixiJS Data Flow canvas & Column Lineage view.
export interface SsisDataFlowSlotProps {
  readonly packageGraph: SsisPackageGraphDto
  readonly dataFlowTasks: readonly SsisExecutableDto[]
  readonly activeTaskId: string | null
  readonly onSelectTask: (taskId: string) => void
  readonly active?: boolean
  readonly packageDirty?: boolean
  readonly onEnsurePackageSaved?: () => Promise<boolean>
  readonly getAuthoritativeSidecar?: () => SsisLayoutSidecarDto
  readonly onSidecarLayoutUpdated?: (
    taskKey: string,
    taskLayout: SsisCanvasLayoutDto,
    seededFromDesignTime?: boolean
  ) => SsisLayoutSidecarDto
  readonly heatMapMetrics?: Readonly<Record<string, SsisNodeHeatMetric>>
  readonly portabilityTiers?: Readonly<Record<string, SsisPortabilityTier>>
  readonly focusComponentId?: string | null
  readonly focusComponentSeq?: number
}

export type SsisDataFlowRenderer = (props: SsisDataFlowSlotProps) => ReactNode

let dataFlowRenderer: SsisDataFlowRenderer | undefined

export function registerSsisDataFlowView(renderer: SsisDataFlowRenderer): () => void {
  dataFlowRenderer = renderer
  return () => {
    if (dataFlowRenderer === renderer) dataFlowRenderer = undefined
  }
}

export function getSsisDataFlowView(): SsisDataFlowRenderer | undefined {
  return dataFlowRenderer
}
