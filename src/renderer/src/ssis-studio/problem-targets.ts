// Where a row of the Problems panel leads: the panel draws its arrow, and the designer jumps, from the same answer.
import type { SsisDiagnosticItem } from '../../../shared/ssis-studio/diagnostics'
import type { SsisEventHandlerDto, SsisExecutableDto } from '../../../shared/ssis-studio/graph'

export type ProblemTarget =
  | { readonly kind: 'task'; readonly taskId: string }
  | { readonly kind: 'handlerTask'; readonly taskId: string; readonly ownerId: string; readonly eventName: string }
  | { readonly kind: 'dataFlow'; readonly taskId: string; readonly componentId?: string }
  | { readonly kind: 'connections' }
  | { readonly kind: 'variable'; readonly name: string }
  | { readonly kind: 'package' }

export interface ProblemPlace {
  readonly model: { readonly executables: readonly SsisExecutableDto[]; readonly eventHandlers: readonly SsisEventHandlerDto[] }
  readonly packageName: string
  readonly packageRefId?: string
  readonly packageDtsId?: string
  readonly connections: readonly { readonly id: string; readonly dtsId: string; readonly name: string }[]
}

/** The owner of the package's own event handlers in the Event Handlers tab. */
const packageOwnerId = '__package__'
const norm = (value: string | undefined) => value?.trim().replace(/^\{|\}$/g, '').toLowerCase() ?? ''
const variableInPath = /\.Variables\[([^\]]+)\]/i
const connectionInPath = /\.ConnectionManagers\[[^\]]+\]/i

/** Reads the package once, so a list of thousands of problems does not walk it for each. */
export function problemTargets({ model, packageName, packageRefId, packageDtsId, connections }: ProblemPlace): (diagnostic: SsisDiagnosticItem) => ProblemTarget | undefined {
  const byId = new Map<string, ProblemTarget>()
  const byName = new Map<string, ProblemTarget>()
  const dataFlows = new Map<string, string>()
  const dataFlowNames = new Map<string, string>()
  const add = (map: Map<string, ProblemTarget>, key: string | undefined, target: ProblemTarget) => {
    const id = norm(key)
    if (id && !map.has(id)) map.set(id, target)
  }
  // `null` is a handler of a task that is itself in one: the Event Handlers tab does not offer those, so only their data flows open.
  const walk = (list: readonly SsisExecutableDto[], handler?: { readonly ownerId: string; readonly eventName: string } | null) => {
    for (const exec of list) {
      const target: ProblemTarget | null = handler ? { kind: 'handlerTask', taskId: exec.id, ...handler } : handler === undefined ? { kind: 'task', taskId: exec.id } : null
      const isDataFlow = exec.hasDataFlow || exec.kind === 'DataFlow'
      for (const key of [exec.id, exec.dtsId, exec.refId]) {
        if (target) add(byId, key, target)
        if (isDataFlow && norm(key)) dataFlows.set(norm(key), exec.id)
      }
      if (target) add(byName, exec.objectName, target)
      if (isDataFlow && !dataFlowNames.has(norm(exec.objectName))) dataFlowNames.set(norm(exec.objectName), exec.id)
      walk(exec.executables, handler)
      for (const event of exec.eventHandlers) walk(event.executables, handler === undefined ? { ownerId: exec.id, eventName: event.eventName } : null)
    }
  }
  walk(model.executables)
  for (const event of model.eventHandlers) walk(event.executables, { ownerId: packageOwnerId, eventName: event.eventName })
  for (const connection of connections) {
    add(byId, connection.id, { kind: 'connections' })
    add(byId, connection.dtsId, { kind: 'connections' })
    add(byName, connection.name, { kind: 'connections' })
  }
  add(byId, packageDtsId, { kind: 'package' })
  add(byId, packageRefId || 'Package', { kind: 'package' })
  add(byName, packageName, { kind: 'package' })

  const dataFlowOf = (diagnostic: SsisDiagnosticItem): string | undefined => {
    const parent = dataFlows.get(norm(diagnostic.parentTaskId))
    if (parent) return parent
    // A component's path starts with its task's: Package\Load\Source.
    for (let path = norm(diagnostic.refId); path.includes('\\');) {
      path = path.slice(0, path.lastIndexOf('\\'))
      const task = dataFlows.get(path)
      if (task) return task
    }
    return undefined
  }

  return diagnostic => {
    const { surface, nodeId, refId, objectName, subComponent } = diagnostic
    if (surface === 'connections') return { kind: 'connections' }
    if (surface === 'package') return { kind: 'package' }
    const variable = variableInPath.exec(refId ?? '')?.[1]
    if (surface === 'variables' ? objectName ?? variable : variable) return { kind: 'variable', name: (objectName ?? variable)! }
    if (connectionInPath.test(refId ?? '')) return { kind: 'connections' }

    const own = byId.get(norm(nodeId))
    const taskId = dataFlowOf(diagnostic) ?? (surface === 'dataFlow' ? dataFlows.get(norm(nodeId)) ?? dataFlows.get(norm(refId)) ?? dataFlowNames.get(norm(objectName)) : undefined)
    if (taskId && (surface === 'dataFlow' || !own)) {
      const componentId = own ? objectName : nodeId || objectName
      return { kind: 'dataFlow', taskId, ...(componentId && dataFlowNames.get(norm(componentId)) !== taskId ? { componentId } : {}) }
    }
    return own ?? byId.get(norm(refId)) ?? byName.get(norm(objectName)) ?? byName.get(norm(subComponent))
  }
}
