// The variables and parameters an SSIS expression can use from where it stands in a package.
import type { SsisExpressionVariableRef } from './expression-hook.ts'
import { ssisExpressionLimits, type SsisPackageScopeView, type SsisPackageVariablesSnapshot, type SsisParamRefView } from './expressions.ts'
import type { SsisEventHandlerDto, SsisExecutableDto } from './graph.ts'

/** A variable as a saved package or the Variables pane has it. */
export interface SsisScopedVariable {
  readonly scopeId: string
  readonly namespace: string
  readonly name: string
  readonly ssisType: string
  readonly sensitive: boolean
  readonly value?: string | null
  readonly evaluatedPreview?: string | null
  /** The expression gives NULL, which `evaluatedPreview` can only show as a word. */
  readonly evaluatedNull?: boolean
  readonly evaluationError?: string | null
  readonly evaluateAsExpression?: boolean
  readonly expression?: string
}

/** Where an expression stands among the scopes of the saved package: absent for the package's own. */
export interface SsisScopePosition {
  readonly scopeId?: string
  /** The scopes around it, closest first, where an unsaved move makes them others than the saved package has. */
  readonly parentScopeIds?: readonly string[]
}

/** What the Expression Editor lists, and where it evaluates. */
export interface SsisExpressionScope extends SsisScopePosition {
  readonly variables: readonly SsisExpressionVariableRef[]
}

/** An item of an open package that can have variables. */
export type SsisScopeItem = Pick<SsisExecutableDto | SsisEventHandlerDto, 'refId' | 'dtsId'>
interface SsisScopeItems {
  readonly executables: readonly SsisExecutableDto[]
  readonly eventHandlers?: readonly SsisEventHandlerDto[]
}

/** A precedence constraint belongs to the container its RefId starts with. */
export const constraintScopeId = (refId: string): string => refId.replace(/\.PrecedenceConstraints\[.*$/, '')

/** The scope with this RefId or, for an item the saved package does not have or that is no scope itself, the closest one around it. */
export function nearestScopeId(scopes: readonly SsisPackageScopeView[], refId: string | undefined): string | undefined {
  const byId = new Map(scopes.map(scope => [scope.id.toLowerCase(), scope.id]))
  // An event handler stands in the item it is for, which its RefId names before ".EventHandlers[".
  const outward = (id: string) => /\.EventHandlers\[[^\\]*\]$/i.test(id) ? id.slice(0, id.toLowerCase().lastIndexOf('.eventhandlers[')) : id.slice(0, Math.max(0, id.lastIndexOf('\\')))
  for (let id = refId ?? ''; id; id = outward(id)) {
    const found = byId.get(id.toLowerCase())
    if (found !== undefined) return found
  }
  return undefined
}

/** The items of an open package around this RefId, closest first and the item itself included; empty for what it does not have. */
export function scopeItemsAround(model: SsisScopeItems, refId: string | undefined): readonly SsisScopeItem[] {
  const target = refId?.toLowerCase() ?? ''
  const holds = (item: SsisScopeItem) => {
    const id = item.refId.toLowerCase()
    return !!id && target.startsWith(id) && (target.length === id.length || target[id.length] === '\\' || target.startsWith('.eventhandlers[', id.length))
  }
  const items: SsisScopeItem[] = []
  let level: SsisScopeItems | undefined = model
  while (level) {
    const inner: SsisExecutableDto | SsisEventHandlerDto | undefined = [...level.executables, ...level.eventHandlers ?? []].find(holds)
    if (inner) items.unshift(inner)
    level = inner
  }
  return items
}

/** The scopes from this one to the package, as the saved package has them. */
function savedScopeChain(scopes: readonly SsisPackageScopeView[], scopeId: string | undefined): readonly string[] {
  const byId = new Map(scopes.map(scope => [scope.id.toLowerCase(), scope]))
  const chain = new Set<string>()
  let cursor = scopeId ? byId.get(scopeId.toLowerCase()) : undefined
  while (cursor && !chain.has(cursor.id)) {
    chain.add(cursor.id)
    cursor = cursor.parentScopeId ? byId.get(cursor.parentScopeId.toLowerCase()) : undefined
  }
  return [...chain]
}

/**
 * Where in the saved package an expression stands. `items` are those around it in the open package: a rename or a move
 * gives them other RefIds before the package is saved, but not other DTSIDs. Without them the RefId alone has to do.
 */
export function scopePosition(scopes: readonly SsisPackageScopeView[], refId: string | undefined, items: readonly SsisScopeItem[] = []): SsisScopePosition {
  if (!items.length) {
    const scopeId = nearestScopeId(scopes, refId)
    return scopeId === undefined ? {} : { scopeId }
  }
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
  const saved = items.flatMap(item => scopes.find(scope => item.dtsId && scope.dtsId ? same(scope.dtsId, item.dtsId) : same(scope.id, item.refId))?.id ?? [])
  const [scopeId, ...parentScopeIds] = scopes[0] ? [...saved, scopes[0].id] : saved
  if (scopeId === undefined) return {}
  const unmoved = savedScopeChain(scopes, scopeId).slice(1)
  return unmoved.length === parentScopeIds.length && unmoved.every((id, index) => id === parentScopeIds[index]) ? { scopeId } : { scopeId, parentScopeIds }
}

const parameterRef = (scope: '$Project' | '$Package') => (parameter: SsisParamRefView): SsisExpressionVariableRef => ({
  scope, name: parameter.name, dataType: parameter.ssisType, valuePreview: parameter.sensitive ? '[SENSITIVE]' : (parameter.previewValue ?? '')
})

const variableKey = (variable: SsisScopedVariable): string => `${variable.namespace.toLowerCase()}::${variable.name.toLowerCase()}`

/** The variables in scope by name: an inner one hides an outer one. */
function variablesInScope<T extends SsisScopedVariable>(variables: readonly T[], depthByScope: ReadonlyMap<string, number>): ReadonlyMap<string, T> {
  const scoped = new Map<string, { readonly depth: number; readonly variable: T }>()
  for (const variable of variables) {
    const depth = depthByScope.get(variable.scopeId.toLowerCase())
    if (depth === undefined) continue
    const existing = scoped.get(variableKey(variable))
    if (!existing || depth >= existing.depth) scoped.set(variableKey(variable), { depth, variable })
  }
  return new Map([...scoped].map(([key, entry]) => [key, entry.variable]))
}

/** Whether the saved package gives an expression another value for it. One that is a saved expression is evaluated anew, so its value does not count. */
function isUnsaved(variable: SsisScopedVariable, saved: SsisScopedVariable | undefined): boolean {
  if (variable.sensitive || !variable.name.trim()) return false
  if (!saved || saved.sensitive || saved.ssisType !== variable.ssisType) return true
  const expressionOf = ({ evaluateAsExpression, expression }: SsisScopedVariable) => evaluateAsExpression ? expression?.trim() ?? '' : ''
  const expression = expressionOf(variable)
  return expression !== expressionOf(saved) || (!expression && (variable.value ?? '') !== (saved.value ?? ''))
}

/** How deep each scope that an expression in this position sees is, the package first. */
function scopeDepths({ scopes }: SsisPackageVariablesSnapshot, { scopeId, parentScopeIds }: SsisScopePosition): ReadonlyMap<string, number> {
  // Up to the package root, so sibling scopes never leak in and an inner variable hides an outer one of the same name.
  const chain = scopeId !== undefined && parentScopeIds ? [scopeId, ...parentScopeIds] : [...savedScopeChain(scopes, scopeId)]
  if (scopes[0] && !chain.includes(scopes[0].id)) chain.push(scopes[0].id)
  return new Map(chain.reverse().map((id, depth) => [id.toLowerCase(), depth]))
}

/** Those of `variables` that an expression in this position can name. */
export const variablesOfScope = <T extends SsisScopedVariable>(snapshot: SsisPackageVariablesSnapshot, position: SsisScopePosition, variables: readonly T[]): ReadonlyMap<string, T> => variablesInScope(variables, scopeDepths(snapshot, position))

/** The saved variables an expression in this position can no longer name since `variables` were renamed, moved or removed, as `User::Name`. */
export function removedVariables(snapshot: SsisPackageVariablesSnapshot, position: SsisScopePosition, variables: readonly SsisScopedVariable[]): readonly string[] {
  const inScope = variablesOfScope(snapshot, position, variables)
  return [...variablesOfScope(snapshot, position, snapshot.variables)].flatMap(([key, { namespace, name }]) => inScope.has(key) ? [] : `${namespace}::${name}`)
    .filter(name => name.length <= ssisExpressionLimits.maxOverrideKeyChars)
}

/** What an expression names with an `@`, in lower case: `user::name`, or `name` where it leaves the namespace out. */
export const namesInExpression = (expression: string): readonly string[] =>
  [...expression.matchAll(/@(?:\[([^\]]+)\]|([\p{L}_][\p{L}\p{N}_]*(?:::[\p{L}_][\p{L}\p{N}_]*)?))/gu)].map(([, bracketed, plain]) => (bracketed ?? plain ?? '').trim().toLowerCase())

/** The variables an expression names, as `@[User::Name]`, `@User::Name` or `@Name`, out of those in its scope. */
export function expressionReferences<T extends SsisScopedVariable>(expression: string, inScope: ReadonlyMap<string, T>): ReadonlyMap<string, T> {
  const found = new Map<string, T>()
  for (const name of namesInExpression(expression)) {
    const key = name.includes('::') || inScope.has(`user::${name}`) ? (name.includes('::') ? name : `user::${name}`) : [...inScope.keys()].find(other => other.endsWith(`::${name}`))
    const variable = key === undefined ? undefined : inScope.get(key)
    if (key !== undefined && variable) found.set(key, variable)
  }
  return found
}

/** The value an expression that names the variable gets: that of its own expression, or of its design value where that has none. */
function valueOf(variable: SsisScopedVariable): Pick<SsisExpressionVariableRef, 'valuePreview' | 'isNull'> {
  if (variable.sensitive) return { valuePreview: '[SENSITIVE]' }
  if (variable.evaluateAsExpression && variable.expression?.trim()) {
    if (variable.evaluationError) return { valuePreview: variable.value ?? '' }
    if (variable.evaluatedNull) return { valuePreview: 'NULL', isNull: true }
  }
  return { valuePreview: variable.evaluatedPreview ?? variable.value ?? '' }
}

/** The parameters, the variables of the scope and those around it, and the system variables. */
export function expressionVariableRefs(snapshot: SsisPackageVariablesSnapshot, position: SsisScopePosition, variables: readonly SsisScopedVariable[] = snapshot.variables): readonly SsisExpressionVariableRef[] {
  const depthByScope = scopeDepths(snapshot, position)
  const scoped = variablesInScope(variables, depthByScope)
  const saved = variables === snapshot.variables ? scoped : variablesInScope(snapshot.variables, depthByScope)
  return [
    ...snapshot.projectParameters.map(parameterRef('$Project')),
    ...snapshot.packageParameters.map(parameterRef('$Package')),
    ...[...scoped].map(([key, variable]): SsisExpressionVariableRef => ({
      scope: variable.namespace,
      name: variable.name,
      dataType: variable.ssisType,
      ...valueOf(variable),
      ...(isUnsaved(variable, saved.get(key)) ? { unsaved: true } : variable.evaluateAsExpression && variable.expression?.trim() ? { expression: variable.expression } : {})
    })),
    ...snapshot.systemVariables.map(variable => ({ scope: 'System', name: variable.name, dataType: variable.ssisType, valuePreview: variable.previewValue }))
  ]
}
