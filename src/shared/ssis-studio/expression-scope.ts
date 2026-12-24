// The variables and parameters an SSIS expression can use from where it stands in a package.
import type { SsisExpressionVariableRef } from './expression-hook.ts'
import type { SsisPackageScopeView, SsisPackageVariablesSnapshot, SsisParamRefView } from './expressions.ts'

/** A variable as a saved package or the Variables pane has it. */
export interface SsisScopedVariable {
  readonly scopeId: string
  readonly namespace: string
  readonly name: string
  readonly ssisType: string
  readonly sensitive: boolean
  readonly value?: string | null
  readonly evaluatedPreview?: string | null
}

/** What the Expression Editor lists, and the scope it evaluates in: absent for the package's own. */
export interface SsisExpressionScope {
  readonly variables: readonly SsisExpressionVariableRef[]
  readonly scopeId?: string
}

/** A precedence constraint belongs to the container its RefId starts with. */
export const constraintScopeId = (refId: string): string => refId.replace(/\.PrecedenceConstraints\[.*$/, '')

/** The scope with this RefId or, for an item the saved package does not have or that is no scope itself, the closest one around it. */
export function nearestScopeId(scopes: readonly SsisPackageScopeView[], refId: string | undefined): string | undefined {
  const byId = new Map(scopes.map(scope => [scope.id.toLowerCase(), scope.id]))
  for (let id = refId ?? ''; id; id = id.slice(0, Math.max(0, id.lastIndexOf('\\')))) {
    const found = byId.get(id.toLowerCase())
    if (found !== undefined) return found
  }
  return undefined
}

const parameterRef = (scope: '$Project' | '$Package') => (parameter: SsisParamRefView): SsisExpressionVariableRef => ({
  scope, name: parameter.name, dataType: parameter.ssisType, valuePreview: parameter.sensitive ? '[SENSITIVE]' : (parameter.previewValue ?? '')
})

/** The parameters, the variables of `scopeId` and the scopes around it, and the system variables. */
export function expressionVariableRefs(snapshot: SsisPackageVariablesSnapshot, scopeId: string | undefined, variables: readonly SsisScopedVariable[] = snapshot.variables): readonly SsisExpressionVariableRef[] {
  const { scopes } = snapshot
  // Up to the package root, so sibling scopes never leak in and an inner variable hides an outer one of the same name.
  const scopeById = new Map(scopes.map(scope => [scope.id.toLowerCase(), scope]))
  const chain: SsisPackageScopeView[] = []
  const visited = new Set<string>()
  let cursor = scopeId ? scopeById.get(scopeId.toLowerCase()) : undefined
  while (cursor && !visited.has(cursor.id.toLowerCase())) {
    visited.add(cursor.id.toLowerCase())
    chain.push(cursor)
    cursor = cursor.parentScopeId ? scopeById.get(cursor.parentScopeId.toLowerCase()) : undefined
  }
  if (scopes[0] && !visited.has(scopes[0].id.toLowerCase()) && !chain.at(-1)?.parentScopeId) chain.push(scopes[0])
  const depthByScope = new Map(chain.reverse().map((scope, depth) => [scope.id.toLowerCase(), depth]))

  const scoped = new Map<string, { readonly depth: number; readonly ref: SsisExpressionVariableRef }>()
  for (const variable of variables) {
    const depth = depthByScope.get(variable.scopeId.toLowerCase())
    if (depth === undefined) continue
    const key = `${variable.namespace.toLowerCase()}::${variable.name.toLowerCase()}`
    const existing = scoped.get(key)
    if (existing && depth < existing.depth) continue
    scoped.set(key, {
      depth,
      ref: { scope: variable.namespace, name: variable.name, dataType: variable.ssisType, valuePreview: variable.sensitive ? '[SENSITIVE]' : (variable.evaluatedPreview ?? variable.value ?? '') }
    })
  }
  return [
    ...snapshot.projectParameters.map(parameterRef('$Project')),
    ...snapshot.packageParameters.map(parameterRef('$Package')),
    ...[...scoped.values()].map(entry => entry.ref),
    ...snapshot.systemVariables.map(variable => ({ scope: 'System', name: variable.name, dataType: variable.ssisType, valuePreview: variable.previewValue }))
  ]
}
