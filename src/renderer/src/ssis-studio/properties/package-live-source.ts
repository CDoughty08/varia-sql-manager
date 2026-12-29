// Pure live property source adapter for open SSIS Package designers (Control Flow + Event Handlers).
// Consumes the shared property engine in src/shared/ssis-studio/properties.ts and commits edits into
// ControlFlowHistory as single undoable logical steps.
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisProtectionLevel } from '../../../../shared/ssis-studio/contracts'
import { constraintScopeId, scopeItemsAround } from '../../../../shared/ssis-studio/expression-scope'
import {
  toolboxItemForKind,
  type SsisCanvasLayoutDto,
  type SsisEventHandlerDto,
  type SsisExecutableDto,
  type SsisLayoutSidecarDto,
  type SsisPackagePropertiesDto,
  type SsisPrecedenceConstraintDto
} from '../../../../shared/ssis-studio/graph'
import {
  addCustomEventHandlerAttribute,
  addCustomExecutableAttribute,
  addCustomPackageAttribute,
  applyConstraintPropertyChange,
  applyEventHandlerExpressionChange,
  applyEventHandlerPropertyChange,
  applyExecutableExpressionChange,
  applyExecutablePropertyChange,
  applyMultiExecutablePropertyChange,
  applyPackageExpressionChange,
  applyPackagePropertyChange,
  executablePropertyProblem,
  buildConstraintPropertyDescriptors,
  buildEventHandlerPropertyDescriptors,
  buildExecutablePropertyDescriptors,
  buildMultiExecutablePropertyDescriptors,
  buildPackagePropertyDescriptors,
  removeCustomEventHandlerAttribute,
  removeCustomExecutableAttribute,
  removeCustomPackageAttribute,
  type SsisPropertyDescriptor,
  type SsisPropertyTarget
} from '../../../../shared/ssis-studio/properties'
import {
  findEventHandlerInModel,
  findExecutableById,
  findSiblingExecutableNames,
  rekeySidecarLayoutsOnRename,
  replaceConstraintInScope,
  replaceEventHandlerInModel,
  replaceExecutableInScope,
  replaceExecutablesInScope,
  type GraphScopeState,
  type PackageDesignerModel
} from '../canvas/ControlFlowGraph'
import { changedNameProblem } from '../canvas/name-problem'
import type { PackageGraphMeta } from '../canvas/package-designer-session-types'
import {
  liveSourceKeyForPackage,
  samePropertyTarget,
  type SsisLivePropertySource,
  type SsisPropertyObjectOption
} from './properties-store'

const emptyScopeLayout: SsisCanvasLayoutDto = { nodes: {}, annotations: [] }

function findConstraintInLists(
  executables: readonly SsisExecutableDto[],
  constraints: readonly SsisPrecedenceConstraintDto[],
  constraintId: string
): SsisPrecedenceConstraintDto | undefined {
  const direct = constraints.find(pc => pc.id === constraintId)
  if (direct) return direct
  for (const exec of executables) {
    const nested = findConstraintInLists(exec.executables, exec.precedenceConstraints, constraintId)
    if (nested) return nested
  }
  return undefined
}

interface EventHandlerScopeMatch {
  readonly eventHandler: SsisEventHandlerDto
  readonly scopeKey: string
  readonly isRoot: boolean
  readonly parentExecId?: string
}

function listAllEventHandlerScopes(model: PackageDesignerModel): EventHandlerScopeMatch[] {
  const out: EventHandlerScopeMatch[] = []
  for (const eh of model.eventHandlers) {
    out.push({ eventHandler: eh, scopeKey: eh.refId || eh.id, isRoot: true })
  }
  const walk = (list: readonly SsisExecutableDto[]) => {
    for (const exec of list) {
      for (const eh of exec.eventHandlers) {
        out.push({ eventHandler: eh, scopeKey: eh.refId || eh.id, isRoot: false, parentExecId: exec.id })
      }
      if (exec.executables.length > 0) walk(exec.executables)
    }
  }
  walk(model.executables)
  return out
}

export function findExecutableAnywhere(
  model: PackageDesignerModel,
  executableId: string
): { readonly executable: SsisExecutableDto; readonly eventHandler?: EventHandlerScopeMatch } | undefined {
  const inRoot = findExecutableById(model.executables, executableId)
  if (inRoot) return { executable: inRoot }
  for (const match of listAllEventHandlerScopes(model)) {
    const inEh = findExecutableById(match.eventHandler.executables, executableId)
    if (inEh) return { executable: inEh, eventHandler: match }
  }
  return undefined
}

/** Why this task or container cannot have the name, in words for the user; null when it can. */
export function executableNameProblem(model: PackageDesignerModel, executableId: string, next: string): string | null {
  const found = findExecutableAnywhere(model, executableId)
  return found ? changedNameProblem(found.executable.objectName, next, findSiblingExecutableNames(found.eventHandler?.eventHandler.executables ?? model.executables, executableId)) : null
}

/** Whether what Properties shows of a package is still in it. The items inside a Data Flow count as long as their task exists. */
export function packageHasPropertyTarget(
  model: PackageDesignerModel,
  packageName: string,
  target: Exclude<SsisPropertyTarget, { readonly kind: 'project' | 'connection' }>
): boolean {
  switch (target.kind) {
    case 'package': return true
    case 'executable': return !!findExecutableAnywhere(model, target.executableId)
    case 'multiExecutable': return target.executableIds.filter(id => findExecutableAnywhere(model, id)).length > 1
    case 'constraint': return !!findConstraintAnywhere(model, target.constraintId)
    case 'eventHandler': return !!findEventHandlerInModel(model, target.eventHandlerId, packageName)
    case 'dfComponent':
    case 'dfPath': return !!findExecutableAnywhere(model, target.taskId)
  }
}

export function findConstraintAnywhere(
  model: PackageDesignerModel,
  constraintId: string
): { readonly constraint: SsisPrecedenceConstraintDto; readonly eventHandler?: EventHandlerScopeMatch } | undefined {
  const inRoot = findConstraintInLists(model.executables, model.precedenceConstraints, constraintId)
  if (inRoot) return { constraint: inRoot }
  for (const match of listAllEventHandlerScopes(model)) {
    const inEh = findConstraintInLists(match.eventHandler.executables, match.eventHandler.precedenceConstraints, constraintId)
    if (inEh) return { constraint: inEh, eventHandler: match }
  }
  return undefined
}

function updateEventHandlerScopeInModel(
  model: PackageDesignerModel,
  match: EventHandlerScopeMatch,
  authDataFlows: SsisLayoutSidecarDto['dataFlows'],
  transform: (scope: GraphScopeState) => GraphScopeState
): PackageDesignerModel | null {
  const eh = match.eventHandler
  const curLayout = model.layout.eventHandlers[match.scopeKey] ?? model.layout.eventHandlers[eh.id] ?? emptyScopeLayout
  const prevScope: GraphScopeState = {
    executables: eh.executables,
    precedenceConstraints: eh.precedenceConstraints,
    layout: curLayout
  }
  const nextScope = transform(prevScope)
  if (
    nextScope === prevScope
    || (
      nextScope.executables === prevScope.executables
      && nextScope.precedenceConstraints === prevScope.precedenceConstraints
      && nextScope.layout === prevScope.layout
    )
  ) {
    return null
  }
  const replaceList = (list: readonly SsisEventHandlerDto[]): readonly SsisEventHandlerDto[] =>
    list.map(item => item.id === eh.id
      ? { ...item, executables: nextScope.executables, precedenceConstraints: nextScope.precedenceConstraints }
      : item)
  const updateExecs = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] =>
    list.map(exec => {
      if (exec.id === match.parentExecId) return { ...exec, eventHandlers: replaceList(exec.eventHandlers) }
      if (exec.executables.length > 0) {
        const nextKids = updateExecs(exec.executables)
        if (nextKids !== exec.executables) return { ...exec, executables: nextKids }
      }
      return exec
    })
  const nextLayout: SsisLayoutSidecarDto = {
    ...model.layout,
    dataFlows: authDataFlows,
    eventHandlers: { ...model.layout.eventHandlers, [match.scopeKey]: nextScope.layout }
  }
  return {
    ...model,
    executables: match.isRoot ? model.executables : updateExecs(model.executables),
    eventHandlers: match.isRoot ? replaceList(model.eventHandlers) : model.eventHandlers,
    layout: nextLayout
  }
}

function updateRootScopeInModel(
  model: PackageDesignerModel,
  authDataFlows: SsisLayoutSidecarDto['dataFlows'],
  transform: (scope: GraphScopeState) => GraphScopeState,
  postLayoutTransform?: (layout: SsisLayoutSidecarDto) => SsisLayoutSidecarDto
): PackageDesignerModel | null {
  const prevScope: GraphScopeState = {
    executables: model.executables,
    precedenceConstraints: model.precedenceConstraints,
    layout: model.layout.controlFlow
  }
  const nextScope = transform(prevScope)
  if (
    nextScope === prevScope
    || (
      nextScope.executables === prevScope.executables
      && nextScope.precedenceConstraints === prevScope.precedenceConstraints
      && nextScope.layout === prevScope.layout
    )
  ) {
    return null
  }
  const baseLayout: SsisLayoutSidecarDto = {
    ...model.layout,
    dataFlows: authDataFlows,
    controlFlow: nextScope.layout
  }
  return {
    ...model,
    executables: nextScope.executables,
    precedenceConstraints: nextScope.precedenceConstraints,
    layout: postLayoutTransform ? postLayoutTransform(baseLayout) : baseLayout
  }
}

/** Builds the Object Picker entries for an open SSIS package. */
export function buildPackageObjectOptions(
  model: PackageDesignerModel,
  graphMeta: PackageGraphMeta,
  packageId: string,
  projectId?: string
): readonly SsisPropertyObjectOption[] {
  const options: SsisPropertyObjectOption[] = [{
    key: `package:${packageId}`,
    target: { kind: 'package', packageId, ...(projectId ? { projectId } : {}), packageName: graphMeta.packageName },
    label: graphMeta.packageName,
    kindLabel: 'Package',
    icon: 'ssis-package',
    depth: 0
  }]

  const pushConstraints = (constraints: readonly SsisPrecedenceConstraintDto[], depth: number) => {
    for (const pc of constraints) {
      const name = pc.objectName || `${pc.fromRefId.split('\\').pop() ?? 'From'} to ${pc.toRefId.split('\\').pop() ?? 'To'}`
      options.push({
        key: `pc:${packageId}:${pc.id}`,
        target: { kind: 'constraint', packageId, ...(projectId ? { projectId } : {}), constraintId: pc.id, constraintName: name },
        label: name,
        kindLabel: 'Constraint',
        icon: 'arrow-right',
        depth
      })
    }
  }

  const pushExecs = (list: readonly SsisExecutableDto[], depth: number) => {
    for (const exec of list) {
      options.push({
        key: `exec:${packageId}:${exec.id}`,
        target: { kind: 'executable', packageId, ...(projectId ? { projectId } : {}), executableId: exec.id, executableName: exec.objectName },
        label: exec.objectName,
        kindLabel: toolboxItemForKind(exec.kind).label,
        icon: toolboxItemForKind(exec.kind).icon,
        depth
      })
      if (exec.executables.length > 0) pushExecs(exec.executables, depth + 1)
      if (exec.precedenceConstraints.length > 0) pushConstraints(exec.precedenceConstraints, depth + 1)
    }
  }

  pushExecs(model.executables, 1)
  pushConstraints(model.precedenceConstraints, 1)

  for (const match of listAllEventHandlerScopes(model)) {
    const eh = match.eventHandler
    const parentLabel = match.isRoot
      ? graphMeta.packageName
      : (match.parentExecId ? findExecutableById(model.executables, match.parentExecId)?.objectName ?? graphMeta.packageName : graphMeta.packageName)
    const ehLabel = `${parentLabel} · ${eh.eventName}`
    options.push({
      key: `eh:${packageId}:${eh.id}`,
      target: { kind: 'eventHandler', packageId, ...(projectId ? { projectId } : {}), eventHandlerId: eh.id, eventName: ehLabel },
      label: ehLabel,
      kindLabel: 'Event Handler',
      icon: 'zap',
      depth: 1
    })
    if (eh.executables.length > 0) pushExecs(eh.executables, 2)
    if (eh.precedenceConstraints.length > 0) pushConstraints(eh.precedenceConstraints, 2)
  }

  return options
}

export interface PackageCanvasSelectionSnapshot {
  readonly active: boolean
  readonly subTab: string
  readonly nodes: ReadonlySet<string>
  readonly constraints: ReadonlySet<string>
  readonly handlerId: string | null
}

/**
 * Guards Control Flow / Event Handlers selection publishing so background model or metadata updates
 * only refresh an already-inspected target's label and never hijack Properties away from a Project
 * or Connection Manager selected in Solution Explorer or the Connection Managers tray.
 */
export function shouldPublishPackagePropertySelection(
  prev: PackageCanvasSelectionSnapshot,
  next: PackageCanvasSelectionSnapshot,
  currentTarget: SsisPropertyTarget | null,
  candidateTarget: SsisPropertyTarget
): boolean {
  const selectionChanged = !prev.active
    || prev.subTab !== next.subTab
    || prev.nodes !== next.nodes
    || prev.constraints !== next.constraints
    || prev.handlerId !== next.handlerId
  return selectionChanged || samePropertyTarget(currentTarget, candidateTarget)
}

export interface PackageLivePropertySourceDeps {
  readonly packageId: string
  readonly projectId?: string
  readonly getModel: () => PackageDesignerModel | null
  readonly getGraphMeta: () => PackageGraphMeta | null
  readonly getAuthoritativeDataFlows: () => SsisLayoutSidecarDto['dataFlows']
  readonly getProjectProtectionLevel: () => SsisProtectionLevel | undefined
  /** The connection managers the package's tasks can refer to. */
  readonly getConnections?: () => readonly SsisConnectionManagerView[]
  readonly getRevision: () => number
  readonly subscribe: (listener: () => void) => () => void
  /** False when the package cannot be changed now. */
  readonly commitModel: (nextModel: PackageDesignerModel, rekeyedDataFlows?: boolean) => boolean | void
  readonly isDirty: () => boolean
  readonly save: () => Promise<boolean>
  readonly selectOnSurface?: (target: SsisPropertyTarget) => void
  readonly editExecutable?: (executableId: string) => void
  readonly editConstraint?: (constraintId: string) => void
}

export function createPackageLivePropertySource(deps: PackageLivePropertySourceDeps): SsisLivePropertySource {
  const effectivePackageProps = (model: PackageDesignerModel, meta: PackageGraphMeta): SsisPackagePropertiesDto =>
    model.packageProperties ?? meta.packageProperties

  const commitExecReplacement = (
    model: PackageDesignerModel,
    existing: SsisExecutableDto,
    updated: SsisExecutableDto,
    eventHandler?: EventHandlerScopeMatch
  ): boolean => {
    if (updated === existing) return false
    const authDataFlows = deps.getAuthoritativeDataFlows()
    const renamed = existing.objectName !== updated.objectName
    let nextModel: PackageDesignerModel | null
    if (eventHandler) {
      nextModel = updateEventHandlerScopeInModel(model, eventHandler, authDataFlows, scope => replaceExecutableInScope(scope, updated))
    } else {
      let postLayout: ((layout: SsisLayoutSidecarDto) => SsisLayoutSidecarDto) | undefined
      nextModel = updateRootScopeInModel(model, authDataFlows, scope => {
        const replaced = replaceExecutableInScope(scope, updated)
        if (renamed) {
          const after = findExecutableById(replaced.executables, updated.id)
          if (after && after.refId !== existing.refId) {
            postLayout = layout => rekeySidecarLayoutsOnRename(layout, existing.refId, after.refId)
          }
        }
        return replaced
      }, layout => (postLayout ? postLayout(layout) : layout))
    }
    if (!nextModel) return false
    return deps.commitModel(nextModel, renamed) !== false
  }

  return {
    key: liveSourceKeyForPackage(deps.packageId),
    packageId: deps.packageId,
    get packageName() { return deps.getGraphMeta()?.packageName ?? '' },
    ...(deps.projectId ? { projectId: deps.projectId } : {}),
    revision: () => deps.getRevision(),
    subscribe: listener => deps.subscribe(listener),
    ...(deps.selectOnSurface ? { selectOnSurface: deps.selectOnSurface } : {}),

    describe(target: SsisPropertyTarget): readonly SsisPropertyDescriptor[] | null {
      const model = deps.getModel()
      const meta = deps.getGraphMeta()
      if (!model || !meta) return null
      switch (target.kind) {
        case 'package': {
          const pkgProps = effectivePackageProps(model, meta)
          const projPl = deps.getProjectProtectionLevel()
          return buildPackagePropertyDescriptors(pkgProps, projPl ? { projectProtectionLevel: projPl } : undefined)
        }
        case 'executable': {
          const found = findExecutableAnywhere(model, target.executableId)
          return found ? buildExecutablePropertyDescriptors(found.executable, deps.getConnections?.()) : null
        }
        case 'multiExecutable': {
          const execs: SsisExecutableDto[] = []
          for (const id of target.executableIds) {
            const found = findExecutableAnywhere(model, id)
            if (found) execs.push(found.executable)
          }
          if (execs.length < 2) return null
          return buildMultiExecutablePropertyDescriptors(execs)
        }
        case 'constraint': {
          const found = findConstraintAnywhere(model, target.constraintId)
          return found ? buildConstraintPropertyDescriptors(found.constraint) : null
        }
        case 'eventHandler': {
          const found = findEventHandlerInModel(model, target.eventHandlerId, meta.packageName)
          return found ? buildEventHandlerPropertyDescriptors(found.handler) : null
        }
        default:
          return null
      }
    },

    labelOf(target: SsisPropertyTarget): string {
      const model = deps.getModel()
      const meta = deps.getGraphMeta()
      switch (target.kind) {
        case 'package':
          return meta?.packageName || target.packageName
        case 'executable':
          return (model && findExecutableAnywhere(model, target.executableId)?.executable.objectName) || target.executableName
        case 'multiExecutable':
          return `${target.executableIds.length} Executables`
        case 'constraint': {
          const pc = model ? findConstraintAnywhere(model, target.constraintId)?.constraint : undefined
          return pc?.objectName || target.constraintName || 'Precedence Constraint'
        }
        case 'eventHandler': {
          const found = model && meta ? findEventHandlerInModel(model, target.eventHandlerId, meta.packageName) : undefined
          return found ? `${found.parentLabel} · ${found.handler.eventName}` : target.eventName
        }
        default:
          return ''
      }
    },

    apply(target: SsisPropertyTarget, descriptorId: string, nextValue: string | undefined): boolean {
      const model = deps.getModel()
      const meta = deps.getGraphMeta()
      if (!model || !meta) return false
      const authDataFlows = deps.getAuthoritativeDataFlows()

      switch (target.kind) {
        case 'package': {
          const prev = effectivePackageProps(model, meta)
          const next = applyPackagePropertyChange(prev, descriptorId, nextValue)
          if (next === prev) return false
          return deps.commitModel({ ...model, packageProperties: next, layout: { ...model.layout, dataFlows: authDataFlows } }) !== false
        }
        case 'executable': {
          const found = findExecutableAnywhere(model, target.executableId)
          if (!found) return false
          const next = applyExecutablePropertyChange(found.executable, descriptorId, nextValue)
          return commitExecReplacement(model, found.executable, next, found.eventHandler)
        }
        case 'multiExecutable': {
          const matches: { readonly executable: SsisExecutableDto; readonly eventHandler?: EventHandlerScopeMatch }[] = []
          for (const id of target.executableIds) {
            const found = findExecutableAnywhere(model, id)
            if (found) matches.push(found)
          }
          if (matches.length < 2) return false
          const updatedList = applyMultiExecutablePropertyChange(
            matches.map(m => m.executable),
            descriptorId,
            nextValue
          )
          const rootUpdates = new Map<string, SsisExecutableDto>()
          const ehUpdates = new Map<string, { readonly match: EventHandlerScopeMatch; readonly map: Map<string, SsisExecutableDto> }>()
          let anyChanged = false
          for (let i = 0; i < matches.length; i++) {
            const prev = matches[i]!.executable
            const next = updatedList[i]!
            if (next === prev) continue
            anyChanged = true
            const eh = matches[i]!.eventHandler
            if (eh) {
              let bucket = ehUpdates.get(eh.eventHandler.id)
              if (!bucket) {
                bucket = { match: eh, map: new Map() }
                ehUpdates.set(eh.eventHandler.id, bucket)
              }
              bucket.map.set(next.id, next)
            } else {
              rootUpdates.set(next.id, next)
            }
          }
          if (!anyChanged) return false
          let working: PackageDesignerModel = model
          if (rootUpdates.size > 0) {
            const updatedRoot = updateRootScopeInModel(working, authDataFlows, scope => replaceExecutablesInScope(scope, rootUpdates))
            if (updatedRoot) working = updatedRoot
          }
          for (const { match, map } of ehUpdates.values()) {
            const updatedEh = updateEventHandlerScopeInModel(working, match, authDataFlows, scope => replaceExecutablesInScope(scope, map))
            if (updatedEh) working = updatedEh
          }
          if (working === model) return false
          return deps.commitModel(working) !== false
        }
        case 'constraint': {
          const found = findConstraintAnywhere(model, target.constraintId)
          if (!found) return false
          const next = applyConstraintPropertyChange(found.constraint, descriptorId, nextValue)
          if (next === found.constraint) return false
          const nextModel = found.eventHandler
            ? updateEventHandlerScopeInModel(model, found.eventHandler, authDataFlows, scope => replaceConstraintInScope(scope, next))
            : updateRootScopeInModel(model, authDataFlows, scope => replaceConstraintInScope(scope, next))
          if (!nextModel) return false
          return deps.commitModel(nextModel) !== false
        }
        case 'eventHandler': {
          const found = findEventHandlerInModel(model, target.eventHandlerId, meta.packageName)
          if (!found) return false
          const next = applyEventHandlerPropertyChange(found.handler, descriptorId, nextValue)
          if (next === found.handler) return false
          const nextModel = replaceEventHandlerInModel(model, next)
          if (nextModel === model) return false
          return deps.commitModel({ ...nextModel, layout: { ...nextModel.layout, dataFlows: authDataFlows } }) !== false
        }
        default:
          return false
      }
    },

    takeFileEdits(base: SsisPackagePropertiesDto, value: SsisPackagePropertiesDto): boolean {
      const model = deps.getModel()
      const meta = deps.getGraphMeta()
      if (!model || !meta) return false
      const prev = effectivePackageProps(model, meta)
      const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
      const keys = [...new Set([...Object.keys(base), ...Object.keys(value)])] as (keyof SsisPackagePropertiesDto)[]
      const edits = keys.filter(key => !same(base[key], value[key]) && !same(prev[key], value[key])).map(key => [key, value[key]])
      return edits.length === 0 || deps.commitModel({ ...model, packageProperties: { ...prev, ...Object.fromEntries(edits) }, layout: { ...model.layout, dataFlows: deps.getAuthoritativeDataFlows() } }) !== false
    },

    valueProblem(target: SsisPropertyTarget, descriptorId: string, nextValue: string | undefined): string | null {
      const model = deps.getModel()
      if (!model || target.kind !== 'executable') return null
      if (descriptorId === 'exec:objectName') return executableNameProblem(model, target.executableId, nextValue ?? '')
      const found = findExecutableAnywhere(model, target.executableId)
      return found ? executablePropertyProblem(found.executable, descriptorId, nextValue) : null
    },

    applyExpression(target: SsisPropertyTarget, expressionName: string, expression: string | undefined): boolean {
      const model = deps.getModel()
      const meta = deps.getGraphMeta()
      if (!model || !meta) return false
      const authDataFlows = deps.getAuthoritativeDataFlows()

      switch (target.kind) {
        case 'package': {
          const prev = effectivePackageProps(model, meta)
          const next = applyPackageExpressionChange(prev, expressionName, expression)
          if (next === prev) return false
          return deps.commitModel({ ...model, packageProperties: next, layout: { ...model.layout, dataFlows: authDataFlows } }) !== false
        }
        case 'executable': {
          const found = findExecutableAnywhere(model, target.executableId)
          if (!found) return false
          const next = applyExecutableExpressionChange(found.executable, expressionName, expression)
          return commitExecReplacement(model, found.executable, next, found.eventHandler)
        }
        case 'eventHandler': {
          const found = findEventHandlerInModel(model, target.eventHandlerId, meta.packageName)
          if (!found) return false
          const next = applyEventHandlerExpressionChange(found.handler, expressionName, expression)
          if (next === found.handler) return false
          const nextModel = replaceEventHandlerInModel(model, next)
          if (nextModel === model) return false
          return deps.commitModel({ ...nextModel, layout: { ...nextModel.layout, dataFlows: authDataFlows } }) !== false
        }
        default:
          return false
      }
    },

    supportsCustomAttributes(target: SsisPropertyTarget): boolean {
      return target.kind === 'package' || target.kind === 'executable' || target.kind === 'eventHandler'
    },

    addCustomAttribute(target: SsisPropertyTarget, key: string, value: string): string | null {
      const model = deps.getModel()
      const meta = deps.getGraphMeta()
      if (!model || !meta) return 'Package is not loaded.'
      const authDataFlows = deps.getAuthoritativeDataFlows()
      try {
        if (target.kind === 'package') {
          const next = addCustomPackageAttribute(effectivePackageProps(model, meta), key, value)
          deps.commitModel({ ...model, packageProperties: next, layout: { ...model.layout, dataFlows: authDataFlows } })
          return null
        }
        if (target.kind === 'executable') {
          const found = findExecutableAnywhere(model, target.executableId)
          if (!found) return 'Executable not found.'
          const next = addCustomExecutableAttribute(found.executable, key, value)
          commitExecReplacement(model, found.executable, next, found.eventHandler)
          return null
        }
        if (target.kind === 'eventHandler') {
          const found = findEventHandlerInModel(model, target.eventHandlerId, meta.packageName)
          if (!found) return 'Event handler not found.'
          const next = addCustomEventHandlerAttribute(found.handler, key, value)
          const nextModel = replaceEventHandlerInModel(model, next)
          deps.commitModel({ ...nextModel, layout: { ...nextModel.layout, dataFlows: authDataFlows } })
          return null
        }
        return 'Custom attributes are not supported on this target.'
      } catch (err) {
        return err instanceof Error ? err.message : 'Could not add custom attribute.'
      }
    },

    removeCustomAttribute(target: SsisPropertyTarget, key: string): boolean {
      const model = deps.getModel()
      const meta = deps.getGraphMeta()
      if (!model || !meta) return false
      const authDataFlows = deps.getAuthoritativeDataFlows()
      if (target.kind === 'package') {
        const prev = effectivePackageProps(model, meta)
        const next = removeCustomPackageAttribute(prev, key)
        if (next === prev) return false
        return deps.commitModel({ ...model, packageProperties: next, layout: { ...model.layout, dataFlows: authDataFlows } }) !== false
      }
      if (target.kind === 'executable') {
        const found = findExecutableAnywhere(model, target.executableId)
        if (!found) return false
        const next = removeCustomExecutableAttribute(found.executable, key)
        return commitExecReplacement(model, found.executable, next, found.eventHandler)
      }
      if (target.kind === 'eventHandler') {
        const found = findEventHandlerInModel(model, target.eventHandlerId, meta.packageName)
        if (!found) return false
        const next = removeCustomEventHandlerAttribute(found.handler, key)
        if (next === found.handler) return false
        const nextModel = replaceEventHandlerInModel(model, next)
        return deps.commitModel({ ...nextModel, layout: { ...nextModel.layout, dataFlows: authDataFlows } }) !== false
      }
      return false
    },

    objects(): readonly SsisPropertyObjectOption[] {
      const model = deps.getModel()
      const meta = deps.getGraphMeta()
      if (!model || !meta) return []
      return buildPackageObjectOptions(model, meta, deps.packageId, deps.projectId)
    },

    isDirty: () => deps.isDirty(),
    save: () => deps.save(),

    editRich(target: SsisPropertyTarget): void {
      if (target.kind === 'executable') deps.editExecutable?.(target.executableId)
      else if (target.kind === 'constraint') deps.editConstraint?.(target.constraintId)
    },

    expressionScopeId(target: SsisPropertyTarget): string | undefined {
      const model = deps.getModel(), meta = deps.getGraphMeta()
      if (!model || !meta) return undefined
      if (target.kind === 'executable') return findExecutableAnywhere(model, target.executableId)?.executable.refId
      if (target.kind === 'eventHandler') return findEventHandlerInModel(model, target.eventHandlerId, meta.packageName)?.handler.refId
      if (target.kind === 'constraint') return constraintScopeId(findConstraintAnywhere(model, target.constraintId)?.constraint.refId ?? '')
      return undefined
    },

    scopeItems(refId: string | undefined) {
      const model = deps.getModel()
      return model ? scopeItemsAround(model, refId) : []
    }
  }
}
