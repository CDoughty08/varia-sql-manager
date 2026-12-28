// Keeps the Evaluated Preview of expression variables in step with the edits in the Package Variables grid.
import { useCallback, useEffect, useRef } from 'react'
import { expressionOverrides } from '../../../../shared/ssis-studio/expression-overrides'
import { expressionReferences, expressionVariableRefs, removedVariables, variablesOfScope } from '../../../../shared/ssis-studio/expression-scope'
import type { SsisEvaluateExpressionInput, SsisEvaluateExpressionResult, SsisPackageVariablesSnapshot } from '../../../../shared/ssis-studio/expressions'
import { isExpressionRow, toEditableVariableRow, type EditableVariableRow, type VariablesSessionStore } from './VariablesSessionStore'

/**
 * What each expression row is calculated from: its expression and, one through another, the variables it names. Two rows of
 * one basis have one preview. A row comes after those it names, so evaluating them in this order uses no old value.
 */
function previewBases(snapshot: SsisPackageVariablesSnapshot, rows: readonly EditableVariableRow[]): ReadonlyMap<EditableVariableRow, string> {
  const scopes = new Map<string, ReadonlyMap<string, EditableVariableRow>>()
  const named = (row: EditableVariableRow) => {
    let inScope = scopes.get(row.scopeId)
    if (!inScope) scopes.set(row.scopeId, inScope = variablesOfScope(snapshot, { scopeId: row.scopeId }, rows))
    return expressionReferences(row.expression, inScope)
  }
  const bases = new Map<EditableVariableRow, string>()
  const read = (row: EditableVariableRow) => {
    if (bases.has(row)) return
    const seen = new Set([row])
    // Of the rows around it, not their previews, so a circle of variables that name each other ends.
    for (const member of seen) if (isExpressionRow(member)) for (const [, other] of named(member)) seen.add(other)
    bases.set(row, '')
    for (const member of seen) if (isExpressionRow(member)) read(member)
    bases.delete(row)
    bases.set(row, JSON.stringify([...seen].map(member => [
      member.namespace, member.name, member.ssisType, member.sensitive, ...(isExpressionRow(member) ? [member.expression.trim()] : [null, member.value])
    ])))
  }
  for (const row of rows) if (isExpressionRow(row)) read(row)
  return bases
}

const loadedBases = new WeakMap<SsisPackageVariablesSnapshot, ReadonlyMap<string, string>>()
function loadedBasis(snapshot: SsisPackageVariablesSnapshot, localKey: string): string | undefined {
  let bases = loadedBases.get(snapshot)
  if (!bases) loadedBases.set(snapshot, bases = new Map([...previewBases(snapshot, snapshot.variables.map(toEditableVariableRow))].map(([row, basis]) => [row.localKey, basis])))
  return bases.get(localKey)
}

/** The first row whose preview is of other values than the grid has now. */
export function stalePreview(snapshot: SsisPackageVariablesSnapshot, rows: readonly EditableVariableRow[]): { readonly row: EditableVariableRow; readonly basis: string } | undefined {
  for (const [row, basis] of previewBases(snapshot, rows)) {
    if (basis !== (row.previewBasis === undefined ? loadedBasis(snapshot, row.localKey) : row.previewBasis)) return { row, basis }
  }
  return undefined
}

/** Follows the edits a moment after them. The returned function does it at once, for who needs the previews now. */
export function useVariablePreviews({ store, projectId, packageId, evaluate }: {
  readonly store: VariablesSessionStore
  readonly projectId: string | undefined
  readonly packageId: string
  readonly evaluate: ((input: SsisEvaluateExpressionInput) => Promise<SsisEvaluateExpressionResult>) | undefined
}): () => Promise<void> {
  const evaluateRef = useRef(evaluate)
  evaluateRef.current = evaluate
  const runRef = useRef<Promise<void> | null>(null)
  const targetRef = useRef<string | null>(null)
  useEffect(() => {
    targetRef.current = packageId
    return () => { targetRef.current = null; runRef.current = null }
  }, [store, projectId, packageId])

  const refresh = useCallback(async () => {
    while (targetRef.current === packageId && evaluateRef.current) {
      const session = store.get(packageId)
      const stale = session?.snapshot && stalePreview(session.snapshot, session.rows)
      if (!stale) return
      const { row, basis } = stale
      const position = { scopeId: row.scopeId }, removed = removedVariables(session.snapshot!, position, session.rows)
      const { overrides, problem } = expressionOverrides({ expression: row.expression, variables: expressionVariableRefs(session.snapshot!, position, session.rows), savedPackage: true })
      const outcome: Partial<EditableVariableRow> = problem ? { evaluationError: problem } : await evaluateRef.current({
        ...(projectId ? { projectId } : {}),
        packageId,
        scopeId: row.scopeId,
        expression: row.expression,
        ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
        ...(removed.length > 0 ? { removedVariables: removed } : {})
      }).then((result): Partial<EditableVariableRow> => result.valid
        ? { evaluatedPreview: result.isNull ? 'NULL' : (result.resultValue ?? ''), evaluatedNull: result.isNull, evaluationError: null }
        : { evaluationError: result.diagnostics.find(item => item.severity === 'error')?.message ?? 'Expression evaluation failed.' },
      (error: unknown) => ({ evaluationError: error instanceof Error ? error.message : 'Expression evaluation failed.' }))
      // The grid may have changed meanwhile: another value goes into the next round.
      const now = store.get(packageId)
      const same = now === session && now.snapshot && [...previewBases(now.snapshot, now.rows)].some(([other, current]) => other.localKey === row.localKey && current === basis)
      if (same) store.updateRow(packageId, row.localKey, { ...outcome, previewBasis: basis }, false)
    }
  }, [store, projectId, packageId])

  const settle = useCallback(async () => {
    // One that is ending may have looked at the grid before the latest edit.
    while (runRef.current) await runRef.current
    const run: Promise<void> = refresh().finally(() => { if (runRef.current === run) runRef.current = null })
    runRef.current = run
    await run
  }, [refresh])

  const session = store.get(packageId), rows = session?.rows
  useEffect(() => {
    if (!session?.dirty) return
    const timer = setTimeout(() => { void settle() }, 150)
    return () => clearTimeout(timer)
  }, [rows, session?.dirty, settle])
  return settle
}
