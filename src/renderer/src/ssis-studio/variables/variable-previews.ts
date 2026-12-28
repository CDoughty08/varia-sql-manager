// Keeps the Evaluated Preview of expression variables in step with the edits in the Package Variables grid.
import { useCallback, useEffect, useRef } from 'react'
import type { SsisExpressionEditorRequest, SsisExpressionRequestScope } from '../../../../shared/ssis-studio/expression-hook'
import { expressionOverrides } from '../../../../shared/ssis-studio/expression-overrides'
import { expressionReferences, expressionVariableRefs, previewOf, removedVariables, variableKey, variablesOfScope } from '../../../../shared/ssis-studio/expression-scope'
import type { SsisEvaluateExpressionInput, SsisEvaluateExpressionResult, SsisPackageVariablesSnapshot } from '../../../../shared/ssis-studio/expressions'
import { isExpressionRow, toEditableVariableRow, type EditableVariableRow, type VariablesSessionStore } from './VariablesSessionStore'

/** By the key of the row. */
type PreviewBases = ReadonlyMap<string, string>

/** Everything a package's variables had while this snapshot was the saved one, numbered, so a basis stays short. */
const contentNumbers = new WeakMap<SsisPackageVariablesSnapshot, Map<string, number>>()
/** Of the rows of a grid, which are other ones after every edit. */
const basesOfRows = new WeakMap<readonly EditableVariableRow[], PreviewBases>()

/**
 * What each expression row is calculated from: its expression and, one through another, the variables it names. Two rows of
 * one basis have one preview. Only the bases of one snapshot can be compared.
 */
function previewBases(snapshot: SsisPackageVariablesSnapshot, rows: readonly EditableVariableRow[]): PreviewBases {
  const known = basesOfRows.get(rows)
  if (known) return known
  let numbers = contentNumbers.get(snapshot)
  if (!numbers) contentNumbers.set(snapshot, numbers = new Map())
  const scopes = new Map<string, ReadonlyMap<string, EditableVariableRow>>()
  const facts = new Map<EditableVariableRow, { readonly content: number; readonly named: readonly EditableVariableRow[] }>()
  for (const row of rows) {
    const own = isExpressionRow(row)
    const text = JSON.stringify([row.namespace, row.name, row.ssisType, row.sensitive, row.value, own ? row.expression.trim() : null])
    let content = numbers.get(text)
    if (content === undefined) numbers.set(text, content = numbers.size)
    let inScope = scopes.get(row.scopeId)
    if (own && !inScope) scopes.set(row.scopeId, inScope = variablesOfScope(snapshot, { scopeId: row.scopeId }, rows))
    facts.set(row, { content, named: own ? [...expressionReferences(row.expression, inScope!).values()] : [] })
  }
  const bases = new Map<string, string>()
  for (const row of rows) {
    if (!isExpressionRow(row)) continue
    const seen = new Set([row])
    // Of the rows around it, not their previews, so a circle of variables that name each other ends.
    for (const member of seen) for (const other of facts.get(member)!.named) seen.add(other)
    bases.set(row.localKey, Array.from(seen, member => facts.get(member)!.content).join())
  }
  basesOfRows.set(rows, bases)
  return bases
}

/** By what the package calls the variable: after a save a row keeps its key, which is not the one it would get from the file. */
const storedKey = ({ stored }: EditableVariableRow): string => stored ? JSON.stringify([stored.scopeId, stored.namespace, stored.name]) : ''
const basesOfLoaded = new WeakMap<SsisPackageVariablesSnapshot, PreviewBases>()
function loadedBases(snapshot: SsisPackageVariablesSnapshot): PreviewBases {
  let known = basesOfLoaded.get(snapshot)
  if (!known) {
    const rows = snapshot.variables.map(toEditableVariableRow), bases = previewBases(snapshot, rows)
    basesOfLoaded.set(snapshot, known = new Map(rows.flatMap(row => bases.has(row.localKey) ? [[storedKey(row), bases.get(row.localKey)!]] : [])))
  }
  return known
}

/** The rows whose preview is of other values than the grid has now. A row just given its expression comes first. */
export function stalePreviews(snapshot: SsisPackageVariablesSnapshot, rows: readonly EditableVariableRow[]): readonly { readonly row: EditableVariableRow; readonly basis: string }[] {
  const bases = previewBases(snapshot, rows), loaded = loadedBases(snapshot)
  const stale = rows.flatMap(row => {
    const basis = bases.get(row.localKey)
    return basis === undefined || basis === (row.previewBasis === undefined ? loaded.get(storedKey(row)) : row.previewBasis) ? [] : [{ row, basis }]
  })
  return [...stale.filter(({ row }) => row.previewBasis === null), ...stale.filter(({ row }) => row.previewBasis !== null)]
}

/**
 * What an expression of this scope can use, with the edits in the grid as they are now. A preview that is still of earlier
 * values is left out, and follows if it is calculated before these values change.
 */
export function gridExpressionScope(store: VariablesSessionStore, packageId: string, scopeId: string): Pick<SsisExpressionEditorRequest, 'variables' | 'removedVariables' | 'followScope'> {
  const session = store.get(packageId), opened = session?.snapshot
  if (!opened) return { variables: [] }
  const position = { scopeId }, rows = session.rows
  const waiting = new Map(stalePreviews(opened, rows).map(({ row, basis }) => [row.localKey, basis]))
  const listed = [...variablesOfScope(opened, position, rows).values()].filter(row => waiting.has(row.localKey))
  /** The rows as they were, compared with what is saved now: the backend evaluates with the saved values of all it is not sent. */
  const scopeOf = (saved: SsisPackageVariablesSnapshot, previews: ReadonlyMap<string, string>): SsisExpressionRequestScope => {
    const variables = rows.map(row => waiting.has(row.localKey) ? { ...row, evaluatedPreview: previews.get(row.localKey) ?? '', evaluationError: null } : row)
    return { variables: expressionVariableRefs(opened, position, variables, saved), removedVariables: removedVariables(opened, position, variables, saved) }
  }
  return {
    ...scopeOf(opened, new Map()),
    followScope: show => {
      const previews = new Map<string, string>()
      let saved = opened
      const report = () => {
        const now = store.get(packageId)
        if (!now?.snapshot) return
        const savedNow = now.snapshot !== saved, before = previews.size
        saved = now.snapshot
        // One that is shown stays: the editor keeps to the values it opened with, whatever is edited or saved later.
        if (previews.size < listed.length) {
          if (saved === opened) {
            const byKey = new Map(now.rows.map(row => [row.localKey, row]))
            for (const { localKey } of listed) {
              const row = byKey.get(localKey)
              if (row && !previews.has(localKey) && row.previewBasis === waiting.get(localKey)) previews.set(localKey, previewOf(row))
            }
          } else if (savedNow) {
            // A save brings the previews of what it saved, which may be other values, and rows of its own.
            const savedRows = saved.variables.map(toEditableVariableRow)
            const bases = previewBases(opened, savedRows), byName = variablesOfScope(saved, position, savedRows)
            for (const { localKey, ...variable } of listed) {
              const row = byName.get(variableKey(variable))
              if (row && !previews.has(localKey) && bases.get(row.localKey) === waiting.get(localKey)) previews.set(localKey, previewOf(row))
            }
          }
        }
        if (savedNow || previews.size > before) show(scopeOf(saved, previews))
      }
      const stop = store.subscribe(packageId, report)
      report()
      return stop
    }
  }
}

/** How often finished previews are shown while others are still calculated: each time renders the whole grid. */
const showEveryMs = 250

/** Follows the edits a moment after them. The returned function does it at once. */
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
      const session = store.get(packageId), snapshot = session?.snapshot
      if (!snapshot) return
      const stale = stalePreviews(snapshot, session.rows)
      if (!stale.length) return
      const scopes = new Map<string, Pick<SsisExpressionEditorRequest, 'variables' | 'removedVariables'>>()
      let rows = session.rows, shownAt = performance.now()
      const done = new Map<string, Partial<EditableVariableRow>>()
      const show = () => {
        if (store.get(packageId) !== session || session.snapshot !== snapshot) return
        // The grid may have changed meanwhile: another value goes into the next round.
        const bases = previewBases(snapshot, session.rows)
        const next = session.rows.map(row => {
          const outcome = done.get(row.localKey)
          return outcome && outcome.previewBasis === bases.get(row.localKey) ? { ...row, ...outcome } : row
        })
        // Previews are no part of what others are calculated from.
        basesOfRows.set(next, bases)
        const unchanged = rows === session.rows
        store.showPreviews(packageId, next)
        if (unchanged) rows = next
        done.clear()
        shownAt = performance.now()
      }
      for (const { row, basis } of stale) {
        const evaluateNow = evaluateRef.current
        if (!evaluateNow) break
        const position = { scopeId: row.scopeId }
        let scope = scopes.get(row.scopeId)
        if (!scope) scopes.set(row.scopeId, scope = { variables: expressionVariableRefs(snapshot, position, rows), removedVariables: removedVariables(snapshot, position, rows) })
        const { overrides, problem } = expressionOverrides({ expression: row.expression, variables: scope.variables, savedPackage: true })
        const outcome: Partial<EditableVariableRow> = problem ? { evaluationError: problem } : await evaluateNow({
          ...(projectId ? { projectId } : {}),
          packageId,
          scopeId: row.scopeId,
          expression: row.expression,
          ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
          ...(scope.removedVariables?.length ? { removedVariables: scope.removedVariables } : {})
        }).then((result): Partial<EditableVariableRow> => result.valid
          ? { evaluatedPreview: result.isNull ? 'NULL' : (result.resultValue ?? ''), evaluationError: null }
          : { evaluationError: result.diagnostics.find(item => item.severity === 'error')?.message ?? 'Expression evaluation failed.' },
        (error: unknown) => ({ evaluationError: error instanceof Error ? error.message : 'Expression evaluation failed.' }))
        done.set(row.localKey, { ...outcome, previewBasis: basis })
        if (targetRef.current !== packageId || store.get(packageId) !== session || session.rows !== rows) break
        if (performance.now() - shownAt >= showEveryMs) show()
      }
      if (done.size) show()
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
