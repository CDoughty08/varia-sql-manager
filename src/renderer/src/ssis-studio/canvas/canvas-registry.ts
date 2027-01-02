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
import { isElement } from '../../core/focus'
import { windowOf, windows } from '../../core/windows'
import type { PackageDesignerSessionStore } from './PackageDesignerSessionStore'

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
  resetZoom?(): void
  /** Moves the selected items, or selects the first one while nothing is selected. `repeat` is a key still held, which does not move what its press selected. */
  nudgeSelection?(dx: number, dy: number, repeat?: boolean): void
  /** Selects the task or component after (1) or before (-1) the selected one and brings it into view. */
  selectBeside?(step: 1 | -1): void
  runPackage?(): void
  stopExecution?(): void
  /** The control flow controller can be mounted before the package graph is available. */
  isReady?(): boolean
  /** The designer's Run and Stop state, including a launch before it has a run id. */
  isRunning?(): boolean
  autoLayout(): void
  renameSelected(nodeId?: string): void
  toggleDisable(nodeId?: string, constraintId?: string): void
  setDisabled?(disabled: boolean, nodeId?: string, constraintId?: string): void
  toggleCollapse(nodeId?: string): void
  setCollapsed?(collapsed: boolean, nodeId?: string): void
  setConstraintValue(value: SsisConstraintValue, constraintId?: string): void
  toggleConstraintLogicalAnd(constraintId?: string): void
  setConstraintLogicalAnd?(logicalAnd: boolean, constraintId?: string): void
  openEventHandlers(targetNodeId?: string): void
  editScript?(targetNodeId?: string): void
  linkSharedScript?(targetNodeId?: string): void
  promoteScriptToShared?(targetNodeId?: string): void
  editSelected?(targetNodeId?: string, targetConstraintId?: string): void
  openWinFormsEditor?(nodeId?: string): void
  saveAsBlueprint?(targetNodeId?: string): void
  insertBlueprint?(blueprintName?: string): void
  canDetachScript?(targetNodeId?: string): boolean
  detachScriptToLocalCopy?(targetNodeId?: string): void
  attachDataViewer?(targetPathId?: string): void
  isEventHandlerScope?(): boolean
  /**
   * Opens the docked Properties pane on a canvas target: the node or constraint (Data Flow: component or path) when
   * given, else the current selection, else the canvas background's owner (Package, Event Handler or Data Flow Task).
   */
  openProperties?(targetNodeId?: string, targetConstraintId?: string): void
}

export interface DataViewerFindScope {
  readonly packageId?: string
  readonly window?: Window | null
  readonly element?: Element | null
}

interface DataViewerFindEntry {
  readonly handler: () => void
  readonly packageId?: string
  readonly window?: Window
  readonly element?: Element | null
}

const dataViewerFindEntries: DataViewerFindEntry[] = []

function resolveEntryWindow(scope?: DataViewerFindScope): Window | undefined {
  if (scope?.window) return scope.window
  if (scope?.element) return windowOf(scope.element)
  return windows.active?.() ?? (typeof window !== 'undefined' ? window : undefined)
}

function resolveScopePackageId(scope?: DataViewerFindScope): string | undefined {
  if (scope?.packageId) return scope.packageId
  const host = scope?.element?.closest?.('[data-ssis-package-id]')
  return host?.getAttribute('data-ssis-package-id') ?? undefined
}

function entryWindow(entry: DataViewerFindEntry): Window | undefined {
  return entry.element ? windowOf(entry.element) : entry.window
}

export function registerSsisDataViewerFindHandler(
  handler: () => void,
  scope?: DataViewerFindScope
): () => void {
  const packageId = resolveScopePackageId(scope)
  const win = resolveEntryWindow(scope)
  // Replace any prior registration for the exact same (packageId, window) tuple so re-renders stay 1:1.
  for (let i = dataViewerFindEntries.length - 1; i >= 0; i--) {
    const existing = dataViewerFindEntries[i]!
    if (existing.packageId === packageId && entryWindow(existing) === win) {
      dataViewerFindEntries.splice(i, 1)
    }
  }
  const entry: DataViewerFindEntry = { handler, packageId, window: win, element: scope?.element }
  dataViewerFindEntries.push(entry)
  return () => {
    const idx = dataViewerFindEntries.indexOf(entry)
    if (idx >= 0) dataViewerFindEntries.splice(idx, 1)
  }
}

export function triggerSsisDataViewerFind(packageId?: string): void {
  if (dataViewerFindEntries.length === 0) return
  const activeWin = windows.active?.() ?? (typeof window !== 'undefined' ? window : undefined)

  if (packageId) {
    for (let i = dataViewerFindEntries.length - 1; i >= 0; i--) {
      const entry = dataViewerFindEntries[i]!
      if (entry.packageId === packageId && entryWindow(entry) === activeWin) {
        entry.handler()
        return
      }
    }
    for (let i = dataViewerFindEntries.length - 1; i >= 0; i--) {
      const entry = dataViewerFindEntries[i]!
      if (entry.packageId === packageId) {
        entry.handler()
        return
      }
    }
    return
  }

  const activeEl = windows.activeElement?.() ?? (typeof document !== 'undefined' ? document.activeElement : null)
  if (isElement(activeEl)) {
    const focusedWin = windowOf(activeEl)
    const focusedPkgId = activeEl.closest('[data-ssis-package-id]')?.getAttribute('data-ssis-package-id') ?? undefined
    if (focusedPkgId) {
      for (let i = dataViewerFindEntries.length - 1; i >= 0; i--) {
        const entry = dataViewerFindEntries[i]!
        if (entry.packageId === focusedPkgId && entryWindow(entry) === focusedWin) {
          entry.handler()
          return
        }
      }
      for (let i = dataViewerFindEntries.length - 1; i >= 0; i--) {
        const entry = dataViewerFindEntries[i]!
        if (entry.packageId === focusedPkgId) {
          entry.handler()
          return
        }
      }
    }
    for (let i = dataViewerFindEntries.length - 1; i >= 0; i--) {
      const entry = dataViewerFindEntries[i]!
      if (entryWindow(entry) === focusedWin) {
        entry.handler()
        return
      }
    }
  }

  if (activeWin) {
    for (let i = dataViewerFindEntries.length - 1; i >= 0; i--) {
      const entry = dataViewerFindEntries[i]!
      if (entryWindow(entry) === activeWin) {
        entry.handler()
        return
      }
    }
  }

  dataViewerFindEntries[dataViewerFindEntries.length - 1]?.handler()
}

let activeController: SsisCanvasCommandHandler | undefined
const controllersByPackage = new Map<string, SsisCanvasCommandHandler>()

export function registerSsisCanvasController(
  controller: SsisCanvasCommandHandler,
  options?: { readonly activate?: boolean }
): () => void {
  controllersByPackage.set(controller.packageId, controller)
  // H-09: Never let a background package tab's re-render hijack activeController;
  // only activate when explicitly requested, first-registered, or updating the already-active package.
  if (!activeController || activeController.packageId === controller.packageId || options?.activate === true) {
    activeController = controller
  }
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

function resolveFocusedController(): SsisCanvasCommandHandler | undefined {
  const active = windows.activeElement?.() ?? (typeof document !== 'undefined' ? document.activeElement : null)
  if (!isElement(active)) return undefined
  // Prefer inner Data Flow controller when focus is inside a Data Flow surface, then enclosing package tab (H-09).
  const controllerHost = active.closest('[data-ssis-controller-id]')
  const controllerId = controllerHost?.getAttribute('data-ssis-controller-id')
  if (controllerId) {
    const found = controllersByPackage.get(controllerId)
    if (found) return found
  }
  const pkgHost = active.closest('[data-ssis-package-id]')
  const pkgId = pkgHost?.getAttribute('data-ssis-package-id')
  if (pkgId) {
    const found = controllersByPackage.get(pkgId)
    if (found) return found
  }
  return undefined
}

export function getSsisCanvasController(packageId?: string): SsisCanvasCommandHandler | undefined {
  if (packageId) return controllersByPackage.get(packageId)
  return resolveFocusedController() ?? activeController
}

/** Only the shown sub-tab registers a controller. Do not fall back to another group's last active designer. */
export function packageCanvas(packageId: string): SsisCanvasCommandHandler | undefined {
  return controllersByPackage.get(packageId) ?? controllersByPackage.get(`df:${packageId}`)
}

// Clean extension slot for PR 3B's PixiJS Data Flow canvas & Column Lineage view.
export interface SsisDataFlowSlotProps {
  readonly packageGraph: SsisPackageGraphDto
  readonly dataFlowTasks: readonly SsisExecutableDto[]
  readonly activeTaskId: string | null
  /** The Data Flow that Properties was following when the page of a failed read took this view's place; read when the view is mounted. */
  readonly followedTaskId?: string | null
  readonly currentDocument?: boolean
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
  /** The package runs, or is about to. */
  readonly runActive?: boolean
  /** A new run is starting: the last one's row counts are no longer shown. */
  readonly startingNewRun?: boolean
  readonly focusComponentId?: string | null
  readonly focusComponentSeq?: number
  readonly focusOpenEditor?: boolean
  readonly onDirtyStateChange?: (hasDirty: boolean) => void
  readonly onDataFlowSaved?: (taskId: string, taskRefId: string | undefined, componentCount: number) => void
  readonly flushDirtySessionsRef?: { current: (() => Promise<boolean>) | null }
  readonly externalReloadSeq?: number
  readonly onWinFormsPackageChanged?: () => Promise<void> | void
  readonly onRunPackage?: () => void
  readonly onStopExecution?: () => void
  readonly sessionStore?: PackageDesignerSessionStore
  readonly overlayChip?: ReactNode
  /** Optional portal target inside PackageDesignerTab's sub-tab bar so Data Flow actions merge into one toolbar row. */
  readonly toolbarHost?: HTMLElement | null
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
