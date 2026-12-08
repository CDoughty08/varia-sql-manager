import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { openExpressionEditor, type SsisExpressionVariableRef } from '../../../shared/ssis-studio/expression-hook'
import {
  ssisVariableTypes,
  type SsisEvaluateExpressionInput,
  type SsisEvaluateExpressionResult,
  type SsisPackageScopeView,
  type SsisPackageVariablesSnapshot,
  type SsisPackageVariableView,
  type SsisScopeKind,
  type SsisVariableSaveItem
} from '../../../shared/ssis-studio/expressions'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import PaneMenuButton from '../PaneMenuButton'

export interface VariablesDockProps {
  readonly projectId?: string
  readonly packageId: string
  readonly packageName: string
  readonly loadVariables: (projectId: string | undefined, packageId: string) => Promise<SsisPackageVariablesSnapshot>
  readonly saveVariables: (input: {
    readonly projectId?: string
    readonly packageId: string
    readonly variables: readonly SsisVariableSaveItem[]
  }) => Promise<SsisPackageVariablesSnapshot>
  readonly evaluateExpression?: (input: SsisEvaluateExpressionInput) => Promise<SsisEvaluateExpressionResult>
  readonly onDirtyChange?: (dirty: boolean, save: () => Promise<boolean>, revision?: number) => void
  readonly onConfirmDirtyReload?: () => Promise<boolean>
  readonly onClose?: () => void
}

interface EditableVariableRow {
  readonly localKey: string
  readonly dtsId?: string
  readonly scopeId: string
  readonly scopeName: string
  readonly scopeKind: SsisScopeKind
  readonly namespace: string
  readonly name: string
  readonly dataType: number
  readonly ssisType: string
  readonly value: string | null
  readonly hasValue: boolean
  readonly sensitive: boolean
  readonly clearSecret: boolean
  readonly readOnly: boolean
  readonly raiseChangedEvent: boolean
  readonly evaluateAsExpression: boolean
  readonly expression: string
  readonly evaluatedPreview: string | null
  readonly evaluationError: string | null
}

function toEditableVariable(v: SsisPackageVariableView, index: number): EditableVariableRow {
  return {
    localKey: v.id || `var-${index}-${v.scopeId}-${v.name}`,
    dtsId: v.dtsId || undefined,
    scopeId: v.scopeId,
    scopeName: v.scopeName,
    scopeKind: v.scopeKind,
    namespace: v.namespace,
    name: v.name,
    dataType: v.dataType,
    ssisType: v.ssisType,
    value: v.sensitive ? null : (v.value ?? ''),
    hasValue: v.hasValue,
    sensitive: v.sensitive,
    clearSecret: false,
    readOnly: v.readOnly,
    raiseChangedEvent: v.raiseChangedEvent,
    evaluateAsExpression: v.evaluateAsExpression,
    expression: v.expression,
    evaluatedPreview: v.evaluatedPreview,
    evaluationError: v.evaluationError
  }
}

function scopeKindLabel(kind: SsisScopeKind): string {
  switch (kind) {
    case 'package': return 'Package'
    case 'container': return 'Container'
    case 'dataFlow': return 'Data Flow'
    case 'eventHandler': return 'Event'
    default: return 'Task'
  }
}

function scopeTone(kind: SsisScopeKind): string {
  switch (kind) {
    case 'package': return 'info'
    case 'container': return 'accent'
    case 'dataFlow': return 'ok'
    default: return 'neutral'
  }
}

export default function VariablesDock({
  projectId,
  packageId,
  packageName,
  loadVariables,
  saveVariables,
  evaluateExpression,
  onDirtyChange,
  onConfirmDirtyReload,
  onClose
}: VariablesDockProps) {
  const workbench = useOptionalWorkbench()
  const [snapshot, setSnapshot] = useState<SsisPackageVariablesSnapshot | null>(null)
  const [rows, setRows] = useState<readonly EditableVariableRow[]>([])
  const [scopeFilter, setScopeFilter] = useState<string>('all')
  const [showSystem, setShowSystem] = useState(false)
  const [filter, setFilter] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [dirtyRevision, setDirtyRevision] = useState(0)
  const [error, setError] = useState('')
  const counterRef = useRef(1)
  const loadSeqRef = useRef(0)
  const evalSeqByRowRef = useRef<Map<string, number>>(new Map())
  const activePackageRef = useRef(packageId)
  activePackageRef.current = packageId
  const loadVariablesRef = useRef(loadVariables)
  loadVariablesRef.current = loadVariables
  const saveVariablesRef = useRef(saveVariables)
  saveVariablesRef.current = saveVariables
  const evaluateExpressionRef = useRef(evaluateExpression)
  evaluateExpressionRef.current = evaluateExpression
  const onDirtyChangeRef = useRef(onDirtyChange)
  onDirtyChangeRef.current = onDirtyChange
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty

  const markDirty = useCallback(() => {
    setDirty(true)
    setDirtyRevision(rev => rev + 1)
  }, [])

  // Reset scope filter when switching packages so stale scope IDs from Package A never hide all rows of Package B (P1-25).
  useEffect(() => {
    setScopeFilter('all')
    evalSeqByRowRef.current.clear()
  }, [packageId])

  const refresh = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError('')
    try {
      const loaded = await loadVariablesRef.current(projectId, packageId)
      if (seq !== loadSeqRef.current) return
      setSnapshot(loaded)
      setRows(loaded.variables.map(toEditableVariable))
      setDirty(false)
      setDirtyRevision(0)
    } catch (err) {
      if (seq !== loadSeqRef.current) return
      setError(err instanceof Error ? err.message : 'Could not load package variables.')
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [packageId, projectId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const handleReloadClick = useCallback(async () => {
    if (dirtyRef.current && onConfirmDirtyReload) {
      const ok = await onConfirmDirtyReload()
      if (!ok) return
    }
    await refresh()
  }, [onConfirmDirtyReload, refresh])

  const persistRows = useCallback(async (rowsToSave: readonly EditableVariableRow[]): Promise<boolean> => {
    setSaving(true)
    setError('')
    try {
      const items: SsisVariableSaveItem[] = rowsToSave.map(r => ({
        ...(r.dtsId ? { dtsId: r.dtsId } : {}),
        scopeId: r.scopeId,
        namespace: r.namespace.trim() || 'User',
        name: r.name.trim(),
        dataType: r.dataType,
        ...(r.sensitive ? {} : { value: r.value ?? '' }),
        sensitive: r.sensitive,
        clearSecret: r.clearSecret,
        readOnly: r.readOnly,
        raiseChangedEvent: r.raiseChangedEvent,
        evaluateAsExpression: r.evaluateAsExpression && r.expression.trim().length > 0,
        expression: r.expression
      }))
      const saved = await saveVariablesRef.current({
        ...(projectId ? { projectId } : {}),
        packageId,
        variables: items
      })
      setSnapshot(saved)
      setRows(saved.variables.map(toEditableVariable))
      setDirty(false)
      setDirtyRevision(0)
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save package variables.')
      return false
    } finally {
      setSaving(false)
    }
  }, [packageId, projectId])

  const handleSave = useCallback(() => persistRows(rows), [persistRows, rows])
  const handleSaveRef = useRef(handleSave)
  handleSaveRef.current = handleSave

  useEffect(() => {
    onDirtyChangeRef.current?.(dirty, () => handleSaveRef.current(), dirtyRevision)
  }, [dirty, dirtyRevision])

  const scopes: readonly SsisPackageScopeView[] = snapshot?.scopes ?? []

  const updateRow = (localKey: string, patch: Partial<EditableVariableRow>) => {
    setRows(prev => prev.map(row => row.localKey === localKey ? { ...row, ...patch } : row))
    markDirty()
  }

  const addVariable = () => {
    const defaultScope = scopes.find(s => scopeFilter !== 'all' && !scopeFilter.startsWith('kind:') && s.id === scopeFilter)
      ?? scopes[0]
    if (!defaultScope) return
    const idx = counterRef.current++
    const used = new Set(rows.map(r => r.name.toLowerCase()))
    let name = `Variable_${idx}`
    while (used.has(name.toLowerCase())) name = `Variable_${counterRef.current++}`
    setRows(prev => [...prev, {
      localKey: `new-var-${Date.now()}-${idx}`,
      scopeId: defaultScope.id,
      scopeName: defaultScope.name,
      scopeKind: defaultScope.kind,
      namespace: 'User',
      name,
      dataType: 8,
      ssisType: 'DT_WSTR(4000)',
      value: '',
      hasValue: false,
      sensitive: false,
      clearSecret: false,
      readOnly: false,
      raiseChangedEvent: false,
      evaluateAsExpression: false,
      expression: '',
      evaluatedPreview: '',
      evaluationError: null
    }])
    markDirty()
  }

  const removeVariable = (localKey: string) => {
    setRows(prev => prev.filter(r => r.localKey !== localKey))
    markDirty()
  }

  const getVariableRefsForScope = useCallback((targetScopeId: string): readonly SsisExpressionVariableRef[] => {
    const refs: SsisExpressionVariableRef[] = []
    if (snapshot) {
      for (const p of snapshot.projectParameters) {
        refs.push({
          scope: '$Project',
          name: p.name,
          dataType: p.ssisType,
          valuePreview: p.sensitive ? '[SENSITIVE]' : (p.previewValue ?? '')
        })
      }
      for (const p of snapshot.packageParameters) {
        refs.push({
          scope: '$Package',
          name: p.name,
          dataType: p.ssisType,
          valuePreview: p.sensitive ? '[SENSITIVE]' : (p.previewValue ?? '')
        })
      }
    }

    // Walk ancestor scope chain from targetScopeId up to package root so sibling scopes never leak
    // and inner scopes properly shadow outer variables with the same Namespace::Name.
    const scopeById = new Map<string, SsisPackageScopeView>()
    for (const s of scopes) scopeById.set(s.id.toLowerCase(), s)

    const chain: SsisPackageScopeView[] = []
    const visited = new Set<string>()
    let cursor = scopeById.get(targetScopeId.toLowerCase())
    while (cursor && !visited.has(cursor.id.toLowerCase())) {
      visited.add(cursor.id.toLowerCase())
      chain.push(cursor)
      cursor = cursor.parentScopeId ? scopeById.get(cursor.parentScopeId.toLowerCase()) : undefined
    }
    if (chain.length === 0 && scopes.length > 0) {
      chain.push(scopes[0])
    } else if (scopes.length > 0 && !visited.has(scopes[0].id.toLowerCase()) && !chain[chain.length - 1]?.parentScopeId) {
      // Fallback when mocked scopes omit parentScopeId: include package root as ancestor.
      chain.push(scopes[0])
    }
    chain.reverse()

    const depthByScope = new Map<string, number>()
    chain.forEach((s, idx) => depthByScope.set(s.id.toLowerCase(), idx))

    const scopedVars = new Map<string, { readonly depth: number; readonly ref: SsisExpressionVariableRef }>()
    for (const v of rows) {
      const depth = depthByScope.get(v.scopeId.toLowerCase())
      if (depth === undefined) continue
      const key = `${v.namespace.toLowerCase()}::${v.name.toLowerCase()}`
      const existing = scopedVars.get(key)
      if (!existing || depth >= existing.depth) {
        scopedVars.set(key, {
          depth,
          ref: {
            scope: v.namespace,
            name: v.name,
            dataType: v.ssisType,
            valuePreview: v.sensitive ? '[SENSITIVE]' : (v.evaluatedPreview ?? v.value ?? '')
          }
        })
      }
    }
    for (const entry of scopedVars.values()) {
      refs.push(entry.ref)
    }

    if (snapshot) {
      for (const s of snapshot.systemVariables) {
        refs.push({
          scope: 'System',
          name: s.name,
          dataType: s.ssisType,
          valuePreview: s.previewValue
        })
      }
    }
    return refs
  }, [rows, scopes, snapshot])

  const openFxForRow = async (row: EditableVariableRow) => {
    const result = await openExpressionEditor({
      projectId: projectId ?? '',
      packageId,
      scopeId: row.scopeId,
      targetLabel: `${row.namespace}::${row.name}`,
      propertyName: row.ssisType,
      initialExpression: row.expression,
      variables: getVariableRefsForScope(row.scopeId)
    })
    if (!result.accepted) return
    const trimmed = result.expression.trim()
    const fallbackPreview = trimmed.length === 0
      ? (row.sensitive ? (row.hasValue ? '[SENSITIVE]' : '(empty)') : (row.value ?? ''))
      : row.evaluatedPreview
    setRows(prev => prev.map(r => r.localKey === row.localKey
      ? {
          ...r,
          expression: result.expression,
          evaluateAsExpression: trimmed.length > 0,
          evaluatedPreview: fallbackPreview,
          evaluationError: null
        }
      : r))
    markDirty()

    // Live-evaluate preview in memory without persisting unrelated uncommitted variable edits to disk.
    const evalFn = evaluateExpressionRef.current
    if (trimmed.length > 0 && evalFn) {
      const requestedPkg = packageId
      const evalSeq = (evalSeqByRowRef.current.get(row.localKey) ?? 0) + 1
      evalSeqByRowRef.current.set(row.localKey, evalSeq)
      try {
        const evalRes = await evalFn({
          ...(projectId ? { projectId } : {}),
          packageId,
          scopeId: row.scopeId,
          expression: result.expression
        })
        if (activePackageRef.current !== requestedPkg || evalSeqByRowRef.current.get(row.localKey) !== evalSeq) return
        const firstErr = evalRes.diagnostics.find(d => d.severity === 'error')?.message ?? null
        setRows(prev => prev.map(r => r.localKey === row.localKey
          ? {
              ...r,
              evaluatedPreview: evalRes.valid ? (evalRes.isNull ? 'NULL' : (evalRes.resultValue ?? '')) : r.evaluatedPreview,
              evaluationError: evalRes.valid ? null : (firstErr ?? 'Expression evaluation failed.')
            }
          : r))
      } catch (err) {
        if (activePackageRef.current !== requestedPkg || evalSeqByRowRef.current.get(row.localKey) !== evalSeq) return
        setRows(prev => prev.map(r => r.localKey === row.localKey
          ? { ...r, evaluationError: err instanceof Error ? err.message : 'Expression evaluation failed.' }
          : r))
      }
    }
  }

  const filteredUserRows = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return rows.filter(row => {
      if (scopeFilter === 'kind:package' && row.scopeKind !== 'package') return false
      if (scopeFilter === 'kind:container' && row.scopeKind !== 'container') return false
      if (scopeFilter === 'kind:dataFlow' && row.scopeKind !== 'dataFlow') return false
      if (scopeFilter === 'kind:task' && row.scopeKind !== 'task') return false
      if (scopeFilter === 'kind:eventHandler' && row.scopeKind !== 'eventHandler') return false
      if (scopeFilter !== 'all' && !scopeFilter.startsWith('kind:') && row.scopeId !== scopeFilter) return false
      if (!q) return true
      const qualified = `${row.namespace.toLowerCase()}::${row.name.toLowerCase()}`
      return row.name.toLowerCase().includes(q)
        || row.namespace.toLowerCase().includes(q)
        || qualified.includes(q)
        || row.scopeName.toLowerCase().includes(q)
        || (row.value !== null && row.value.toLowerCase().includes(q))
        || row.expression.toLowerCase().includes(q)
        || (row.evaluatedPreview && row.evaluatedPreview.toLowerCase().includes(q))
    })
  }, [filter, rows, scopeFilter])

  const filteredSystemRows = useMemo(() => {
    if (!showSystem || !snapshot) return []
    const q = filter.trim().toLowerCase()
    return snapshot.systemVariables.filter(v => {
      if (!q) return true
      const qualified = `system::${v.name.toLowerCase()}`
      return v.name.toLowerCase().includes(q)
        || qualified.includes(q)
        || v.description.toLowerCase().includes(q)
        || v.previewValue.toLowerCase().includes(q)
    })
  }, [filter, showSystem, snapshot])

  return <section className="ssis-variables-dock" aria-label={`Package Variables — ${packageName}`}>
    <div className="ssis-dock-bar" role="toolbar" aria-label="Package Variables toolbar">
      <div className="ssis-dock-title-group">
        <Icon name="ssis-expression" />
        <strong className="ssis-dock-title">Package Variables</strong>
        <span className="ssis-pill neutral">{rows.length}</span>
        <span className="ssis-dock-pkg-name">{packageName}</span>
      </div>

      <label className="ssis-toolbar-field">
        <span>Scope</span>
        <select
          className="ui-field ssis-compact-select"
          aria-label="Filter variables by scope"
          value={scopeFilter}
          onChange={event => setScopeFilter(event.target.value)}
        >
          <option value="all">All Scopes ({scopes.length})</option>
          <option value="kind:package">Package Scope</option>
          <option value="kind:container">Containers</option>
          <option value="kind:dataFlow">Data Flow</option>
          <option value="kind:task">Tasks</option>
          <option value="kind:eventHandler">Event Handlers</option>
          {scopes.map(s => <option key={s.id} value={s.id}>{s.path}</option>)}
        </select>
      </label>

      <div className="ssis-search-box ssis-dock-search">
        <Icon name="search" />
        <input
          type="search"
          value={filter}
          aria-label="Filter package variables"
          placeholder="Filter variables…"
          onChange={event => setFilter(event.target.value)}
        />
      </div>

      <label className="ssis-sys-toggle">
        <input
          type="checkbox"
          aria-label="Show System variables"
          checked={showSystem}
          onChange={event => setShowSystem(event.target.checked)}
        />
        <span>System:: vars</span>
      </label>

      <div className="ssis-toolbar-grow" />

      <button type="button" className="ui-button" data-control-variant="secondary" disabled={loading || saving || scopes.length === 0} onClick={addVariable}>
        <Icon name="add" />
        <span>Add Variable</span>
      </button>
      <button
        type="button"
        className={`ui-button${dirty ? ' primary' : ''}`}
        data-control-variant={dirty ? undefined : 'secondary'}
        disabled={loading || saving || !dirty}
        onClick={() => { void handleSave() }}
      >
        <Icon name="save" />
        <span>{saving ? 'Saving…' : dirty ? 'Save' : 'Saved'}</span>
      </button>
      <button type="button" className="ui-button icon-button" title="Reload variables" aria-label="Reload package variables" disabled={loading || saving} onClick={() => { void handleReloadClick() }}>
        <Icon name="refresh" />
      </button>
      {onClose && <button type="button" className="ui-button icon-button" title="Close Variables dock" aria-label="Close Variables" disabled={saving} onClick={onClose}>
        <Icon name="close" />
      </button>}
      {workbench && <PaneMenuButton workspace="ssis" pane="variables" />}
    </div>

    {error && <div className="ssis-inline-banner is-error" role="alert">
      <Icon name="error" />
      <span>{error}</span>
      <button type="button" className="ui-button icon-button" aria-label="Dismiss error" onClick={() => setError('')}>
        <Icon name="close" />
      </button>
    </div>}

    <div className="ssis-grid-scroll">
      <table className="ssis-studio-grid ssis-vars-grid" aria-label="Scoped package variables grid">
        <colgroup>
          <col className="ssis-col-var-name" />
          <col className="ssis-col-var-scope" />
          <col className="ssis-col-var-type" />
          <col className="ssis-col-var-value" />
          <col className="ssis-col-var-expr" />
          <col className="ssis-col-var-preview" />
          <col className="ssis-col-actions" />
        </colgroup>
        <thead>
          <tr>
            <th>Name</th>
            <th>Scope</th>
            <th>Type</th>
            <th>Design Value</th>
            <th>Expression (fx)</th>
            <th>Evaluated Preview</th>
            <th className="ssis-col-actions">Actions</th>
          </tr>
        </thead>
        <tbody>
          {loading && rows.length === 0 ? <tr>
            <td colSpan={7} className="ssis-grid-empty">Loading variables…</td>
          </tr> : filteredUserRows.length === 0 && filteredSystemRows.length === 0 ? <tr>
            <td colSpan={7} className="ssis-grid-empty">
              {rows.length === 0 ? 'No user variables in this package yet. Click Add Variable to create one.' : 'No variables match the current scope or filter.'}
            </td>
          </tr> : <>
            {filteredUserRows.map(row => <tr key={row.localKey} data-var-name={`${row.namespace}::${row.name}`}>
              <td className="ssis-cell-mono">
                <div className="ssis-param-name-cell">
                  <span className="ssis-ns-prefix">{row.namespace}::</span>
                  <input
                    type="text"
                    className="ui-field ssis-grid-input"
                    aria-label={`Variable name ${row.name}`}
                    value={row.name}
                    onChange={event => updateRow(row.localKey, { name: event.target.value })}
                  />
                </div>
              </td>
              <td>
                <div className="ssis-scope-cell">
                  <span className={`ssis-pill ${scopeTone(row.scopeKind)}`}>{scopeKindLabel(row.scopeKind)}</span>
                  <select
                    className="ui-field ssis-grid-select"
                    aria-label={`Scope for ${row.name}`}
                    value={row.scopeId}
                    onChange={event => {
                      const nextScope = scopes.find(s => s.id === event.target.value)
                      if (nextScope) {
                        updateRow(row.localKey, {
                          scopeId: nextScope.id,
                          scopeName: nextScope.name,
                          scopeKind: nextScope.kind
                        })
                      }
                    }}
                  >
                    {scopes.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
              </td>
              <td>
                <select
                  className="ui-field ssis-grid-select"
                  aria-label={`Data type for ${row.name}`}
                  value={row.dataType}
                  onChange={event => {
                    const code = Number(event.target.value)
                    const opt = ssisVariableTypes.find(t => t.code === code)
                    updateRow(row.localKey, { dataType: code, ssisType: opt?.ssisType ?? 'DT_WSTR(4000)' })
                  }}
                >
                  {ssisVariableTypes.map(t => <option key={t.code} value={t.code}>{t.name}</option>)}
                </select>
              </td>
              <td className="ssis-cell-mono">
                {row.evaluateAsExpression && row.expression.trim().length > 0
                  ? <span className="ssis-muted-cell">(from fx)</span>
                  : row.sensitive
                    ? <span className="ssis-pill warn"><Icon name="lock" /><span>Masked</span></span>
                    : row.dataType === 11
                      ? <select
                          className="ui-field ssis-grid-select"
                          aria-label={`Value for ${row.name}`}
                          value={row.value?.toLowerCase() === 'true' ? 'True' : 'False'}
                          onChange={event => updateRow(row.localKey, { value: event.target.value, evaluatedPreview: event.target.value })}
                        >
                          <option value="False">False</option>
                          <option value="True">True</option>
                        </select>
                      : <input
                          type="text"
                          className="ui-field ssis-grid-input ssis-val-input"
                          aria-label={`Value for ${row.name}`}
                          value={row.value ?? ''}
                          onChange={event => updateRow(row.localKey, { value: event.target.value, evaluatedPreview: event.target.value })}
                        />}
              </td>
              <td>
                <button
                  type="button"
                  className={`ssis-fx-btn${row.expression.trim() ? ' has-expr' : ' is-empty'}`}
                  title={row.expression.trim() ? `Edit expression: ${row.expression}` : `Add SSIS expression for ${row.namespace}::${row.name}`}
                  aria-label={`Edit expression for ${row.namespace}::${row.name}`}
                  onClick={() => { void openFxForRow(row) }}
                >
                  <Icon name="ssis-expression" />
                  <span className="ssis-fx-btn-text">{row.expression.trim() || 'Add Expression'}</span>
                </button>
              </td>
              <td className="ssis-cell-mono">
                {row.evaluationError
                  ? <span className="ssis-pill error" title={row.evaluationError}>
                    <Icon name="error" />
                    <span>{row.evaluationError}</span>
                  </span>
                  : <span className="ssis-eval-preview-text" title={row.evaluatedPreview ?? ''}>
                    {row.evaluatedPreview ?? '(empty)'}
                  </span>}
              </td>
              <td className="ssis-col-actions">
                <button
                  type="button"
                  className="ui-button icon-button"
                  title={`Delete ${row.namespace}::${row.name}`}
                  aria-label={`Delete variable ${row.namespace}::${row.name}`}
                  onClick={() => removeVariable(row.localKey)}
                >
                  <Icon name="trash" />
                </button>
              </td>
            </tr>)}

            {filteredSystemRows.map(sysVar => <tr key={`sys:${sysVar.name}`} className="is-system-var">
              <td className="ssis-cell-mono">
                <span className="ssis-ns-prefix">System::</span>
                <span>{sysVar.name}</span>
              </td>
              <td><span className="ssis-pill neutral">System</span></td>
              <td className="ssis-cell-mono">{sysVar.dataTypeName}</td>
              <td className="ssis-cell-mono ssis-muted-cell" title={sysVar.description}>{sysVar.previewValue || '(empty)'}</td>
              <td><span className="ssis-muted-cell">read-only</span></td>
              <td className="ssis-cell-mono ssis-muted-cell">{sysVar.previewValue || '(empty)'}</td>
              <td className="ssis-col-actions" />
            </tr>)}
          </>}
        </tbody>
      </table>
    </div>
  </section>
}
