// Pure Data Flow property source & selection helpers for SSIS Studio's unified Properties pane (F4).
import { componentNameProblem } from './name-problem'
import {
  dataFlowToolboxItemForKind,
  type SsisDataFlowComponentDto,
  type SsisDataFlowPathDto
} from '../../../../shared/ssis-studio/dataflow'
import {
  applyDataFlowComponentPropertyChange,
  applyDataFlowPathPropertyChange,
  buildDataFlowComponentPropertyDescriptors,
  buildDataFlowPathPropertyDescriptors,
  type SsisPropertyDescriptor,
  type SsisPropertyTarget
} from '../../../../shared/ssis-studio/properties'
import {
  liveSourceKeyForDataFlow,
  propertyTargetKey,
  type SsisLivePropertySource,
  type SsisPropertyObjectOption
} from '../properties/properties-store'
import {
  renameDataFlowComponent,
  replaceDataFlowComponent,
  type DataFlowModelState
} from './DataFlowGraph'

export interface DataFlowSelectionTargetInput {
  readonly packageId: string
  readonly projectId?: string
  readonly taskId: string | null
  readonly taskName: string
  readonly model: Pick<DataFlowModelState, 'components' | 'paths'> | null
  readonly selectedComponents: ReadonlySet<string>
  readonly selectedPaths: ReadonlySet<string>
}

export interface DataFlowLivePropertySourceHost {
  readonly packageId: string
  readonly packageName: string
  readonly projectId?: string
  readonly taskId: string
  getModel(): DataFlowModelState | null
  getAttachedViewerPathIds(): ReadonlySet<string>
  isDirty(): boolean
  commitLogical(transform: (cur: DataFlowModelState) => DataFlowModelState): void
  toggleLiveDataViewer(pathId: string): void
  save(): Promise<boolean>
  openComponentEditor(componentId: string): void
  /** Selects one component or path, in view; without either, clears the selection, which stands for the task itself. */
  selectOnSurface?(selection: { readonly componentId?: string; readonly pathId?: string }): void
}

export interface DataFlowLivePropertySourceHandle {
  readonly source: SsisLivePropertySource
  notify(): void
}

function makeComponentTarget(
  packageId: string,
  projectId: string | undefined,
  taskId: string,
  comp: Pick<SsisDataFlowComponentDto, 'id' | 'name'>
): SsisPropertyTarget {
  return {
    kind: 'dfComponent',
    packageId,
    ...(projectId ? { projectId } : {}),
    taskId,
    componentId: comp.id,
    componentName: comp.name
  }
}

function makePathTarget(
  packageId: string,
  projectId: string | undefined,
  taskId: string,
  path: Pick<SsisDataFlowPathDto, 'id' | 'name'>
): SsisPropertyTarget {
  return {
    kind: 'dfPath',
    packageId,
    ...(projectId ? { projectId } : {}),
    taskId,
    pathId: path.id,
    pathName: path.name || path.id
  }
}

function makeTaskTarget(
  packageId: string,
  projectId: string | undefined,
  taskId: string,
  taskName: string
): SsisPropertyTarget {
  return {
    kind: 'executable',
    packageId,
    ...(projectId ? { projectId } : {}),
    executableId: taskId,
    executableName: taskName
  }
}

/**
 * Resolves the property target published on Data Flow selection changes.
 * Single component -> `dfComponent`, single path -> `dfPath`, empty selection -> parent Data Flow Task `executable`,
 * multi-select -> `null` (leaves the current Properties target unchanged).
 */
export function resolveDataFlowPropertySelection(input: DataFlowSelectionTargetInput): SsisPropertyTarget | null {
  const { packageId, projectId, taskId, taskName, model, selectedComponents, selectedPaths } = input
  if (!taskId) return null
  if (selectedComponents.size > 1 || selectedPaths.size > 1 || (selectedComponents.size > 0 && selectedPaths.size > 0)) {
    return null
  }
  if (selectedComponents.size === 1) {
    const compId = [...selectedComponents][0]!
    const comp = model?.components.find(c => c.id === compId)
    return comp ? makeComponentTarget(packageId, projectId, taskId, comp) : null
  }
  if (selectedPaths.size === 1) {
    const pathId = [...selectedPaths][0]!
    const path = model?.paths.find(p => p.id === pathId)
    return path ? makePathTarget(packageId, projectId, taskId, path) : null
  }
  return makeTaskTarget(packageId, projectId, taskId, taskName)
}

/**
 * Resolves the target for `openProperties(nodeId?, constraintId?)` and the Selection HUD `Properties` button:
 * explicit component -> explicit path -> current single selection -> parent Data Flow Task.
 */
export function resolveDataFlowOpenPropertiesTarget(
  input: DataFlowSelectionTargetInput,
  targetNodeId?: string,
  targetConstraintId?: string
): SsisPropertyTarget | null {
  const { packageId, projectId, taskId, taskName, model, selectedComponents, selectedPaths } = input
  if (!taskId) return null
  if (targetNodeId) {
    const comp = model?.components.find(c => c.id === targetNodeId)
    if (comp) return makeComponentTarget(packageId, projectId, taskId, comp)
  }
  if (targetConstraintId) {
    const path = model?.paths.find(p => p.id === targetConstraintId || p.refId === targetConstraintId)
    if (path) return makePathTarget(packageId, projectId, taskId, path)
  }
  if (selectedComponents.size === 1 && selectedPaths.size === 0) {
    const compId = [...selectedComponents][0]!
    const comp = model?.components.find(c => c.id === compId)
    if (comp) return makeComponentTarget(packageId, projectId, taskId, comp)
  }
  if (selectedPaths.size === 1 && selectedComponents.size === 0) {
    const pathId = [...selectedPaths][0]!
    const path = model?.paths.find(p => p.id === pathId)
    if (path) return makePathTarget(packageId, projectId, taskId, path)
  }
  return makeTaskTarget(packageId, projectId, taskId, taskName)
}

export function hasPathLiveDataViewer(
  path: Pick<SsisDataFlowPathDto, 'id' | 'refId'>,
  attachedViewerPathIds: ReadonlySet<string>
): boolean {
  return attachedViewerPathIds.has(path.id)
    || (!!path.refId && attachedViewerPathIds.has(path.refId))
}

function didComponentChange(before: SsisDataFlowComponentDto, after: SsisDataFlowComponentDto): boolean {
  if (before === after) return false
  if (before.name !== after.name) return true
  if ((before.description ?? '') !== (after.description ?? '')) return true
  if (before.inputDetails !== after.inputDetails || before.outputDetails !== after.outputDetails) return true
  const beforeProps = before.properties ?? []
  const afterProps = after.properties ?? []
  if (beforeProps.length !== afterProps.length) return true
  for (let i = 0; i < beforeProps.length; i++) {
    if (beforeProps[i]?.name !== afterProps[i]?.name || (beforeProps[i]?.value ?? '') !== (afterProps[i]?.value ?? '')) {
      return true
    }
  }
  return false
}

function didPathChange(before: SsisDataFlowPathDto, after: SsisDataFlowPathDto): boolean {
  if (before === after) return false
  return before.name !== after.name
}

function parseBooleanEditValue(value: string | undefined): boolean | null {
  if (value === undefined) return false
  const trimmed = value.trim().toLowerCase()
  if (trimmed === 'true' || trimmed === '1') return true
  if (trimmed === 'false' || trimmed === '0') return false
  return null
}

/**
 * Applies a single property descriptor edit to a Data Flow model state without side effects.
 * Component renames cascade refIds and reject invalid/duplicate sibling names via `renameDataFlowComponent`.
 */
export function applyDataFlowPropertyEditToModel(
  state: DataFlowModelState,
  target: Extract<SsisPropertyTarget, { readonly kind: 'dfComponent' | 'dfPath' }>,
  descriptorId: string,
  nextValue: string | undefined
): { readonly state: DataFlowModelState; readonly applied: boolean } {
  if (target.kind === 'dfComponent') {
    const existing = state.components.find(c => c.id === target.componentId)
    if (!existing) return { state, applied: false }
    const updated = applyDataFlowComponentPropertyChange(existing, descriptorId, nextValue)
    if (!didComponentChange(existing, updated)) return { state, applied: false }
    const nextState = descriptorId === 'dfComp:name'
      ? renameDataFlowComponent(state, existing.id, updated.name)
      : replaceDataFlowComponent(state, updated)
    if (nextState === state) return { state, applied: false }
    return { state: nextState, applied: true }
  }
  const existing = state.paths.find(p => p.id === target.pathId)
  if (!existing) return { state, applied: false }
  const updated = applyDataFlowPathPropertyChange(existing, descriptorId, nextValue)
  if (!didPathChange(existing, updated)) return { state, applied: false }
  return {
    state: {
      ...state,
      paths: state.paths.map(p => (p.id === existing.id ? updated : p))
    },
    applied: true
  }
}

/**
 * Creates a live `SsisLivePropertySource` backed by a Data Flow task's in-memory history and actions.
 */
export function createDataFlowLivePropertySource(
  host: DataFlowLivePropertySourceHost
): DataFlowLivePropertySourceHandle {
  let rev = 0
  const listeners = new Set<() => void>()
  const key = liveSourceKeyForDataFlow(host.packageId, host.taskId)

  const notify = () => {
    rev += 1
    for (const listener of [...listeners]) listener()
  }

  const ownsTarget = (target: SsisPropertyTarget): target is Extract<SsisPropertyTarget, { readonly kind: 'dfComponent' | 'dfPath' }> =>
    (target.kind === 'dfComponent' || target.kind === 'dfPath')
    && target.packageId === host.packageId
    && target.taskId === host.taskId

  const source: SsisLivePropertySource = {
    key,
    packageId: host.packageId,
    packageName: host.packageName,
    ...(host.projectId ? { projectId: host.projectId } : {}),
    revision: () => rev,
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    describe: (target): readonly SsisPropertyDescriptor[] | null => {
      if (!ownsTarget(target)) return null
      const model = host.getModel()
      if (!model) return null
      if (target.kind === 'dfComponent') {
        const comp = model.components.find(c => c.id === target.componentId)
        return comp ? buildDataFlowComponentPropertyDescriptors(comp) : null
      }
      const path = model.paths.find(p => p.id === target.pathId)
      if (!path) return null
      return buildDataFlowPathPropertyDescriptors(path, {
        hasLiveDataViewer: hasPathLiveDataViewer(path, host.getAttachedViewerPathIds())
      })
    },
    labelOf: target => {
      if (!ownsTarget(target)) return ''
      const model = host.getModel()
      if (target.kind === 'dfComponent') {
        return model?.components.find(c => c.id === target.componentId)?.name ?? target.componentName
      }
      const path = model?.paths.find(p => p.id === target.pathId)
      return (path ? (path.name || path.id) : undefined) ?? target.pathName
    },
    apply: (target, descriptorId, nextValue) => {
      if (!ownsTarget(target)) return false
      if (target.kind === 'dfPath' && descriptorId === 'dfPath:liveDataViewer') {
        const model = host.getModel()
        const path = model?.paths.find(p => p.id === target.pathId)
        if (!path) return false
        const desired = parseBooleanEditValue(nextValue)
        if (desired === null) return false
        const current = hasPathLiveDataViewer(path, host.getAttachedViewerPathIds())
        if (desired === current) return false
        host.toggleLiveDataViewer(path.id)
        notify()
        return true
      }
      let applied = false
      host.commitLogical(cur => {
        const res = applyDataFlowPropertyEditToModel(cur, target, descriptorId, nextValue)
        applied = res.applied
        return res.state
      })
      if (applied) notify()
      return applied
    },
    valueProblem: (target, descriptorId, nextValue) => ownsTarget(target) && target.kind === 'dfComponent' && descriptorId === 'dfComp:name'
      ? componentNameProblem(host.getModel()?.components ?? [], { id: target.componentId }, nextValue ?? '')
      : null,
    applyExpression: () => false,
    supportsCustomAttributes: () => false,
    objects: (): readonly SsisPropertyObjectOption[] => {
      const model = host.getModel()
      if (!model) return []
      const options: SsisPropertyObjectOption[] = []
      for (const comp of model.components) {
        const target = makeComponentTarget(host.packageId, host.projectId, host.taskId, comp)
        options.push({
          key: propertyTargetKey(target),
          target,
          label: comp.name,
          kindLabel: 'Component',
          icon: dataFlowToolboxItemForKind(comp.kind).icon
        })
      }
      for (const path of model.paths) {
        const target = makePathTarget(host.packageId, host.projectId, host.taskId, path)
        options.push({
          key: propertyTargetKey(target),
          target,
          label: path.name || path.id,
          kindLabel: 'Path',
          icon: 'arrow-right'
        })
      }
      return options
    },
    isDirty: () => host.isDirty(),
    save: () => host.save(),
    selectOnSurface: target => {
      if (target.kind === 'executable' && target.executableId === host.taskId) host.selectOnSurface?.({})
      else if (ownsTarget(target)) host.selectOnSurface?.(target.kind === 'dfComponent' ? { componentId: target.componentId } : { pathId: target.pathId })
    },
    editRich: target => {
      if (target.kind === 'dfComponent' && ownsTarget(target)) {
        host.openComponentEditor(target.componentId)
      }
    }
  }

  return { source, notify }
}
