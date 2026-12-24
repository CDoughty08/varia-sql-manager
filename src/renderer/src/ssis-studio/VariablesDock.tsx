import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { openExpressionEditor, type SsisExpressionVariableRef } from '../../../shared/ssis-studio/expression-hook'
import {
  ssisVariableTypes,
  type SsisEvaluateExpressionInput,
  type SsisEvaluateExpressionResult,
  type SsisPackageScopeView,
  type SsisPackageVariablesSnapshot,
  type SsisScopeKind,
  type SsisVariableSaveItem
} from '../../../shared/ssis-studio/expressions'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import PaneMenuButton from '../PaneMenuButton'
import ReservedLabel from '../kit/ReservedLabel'
import ToolbarOverflow, { overflowItem } from './ToolbarOverflow'
import {
  VariablesSessionStore,
  type EditableVariableRow
} from './variables/VariablesSessionStore'

export interface VariablesDockProps {
  readonly projectId?: string
  readonly packageId: string
  readonly packageName: string
  /** Set while another package is the active one, because unsaved edits kept the pane on this package. */
  readonly activePackageName?: string
  /** The tab in front beside the pane is this package's, so a narrow bar need not name it. */
  readonly packageInFront?: boolean
  readonly loadVariables: (projectId: string | undefined, packageId: string) => Promise<SsisPackageVariablesSnapshot>
  readonly saveVariables: (input: {
    readonly projectId?: string
    readonly packageId: string
    readonly variables: readonly SsisVariableSaveItem[]
  }) => Promise<SsisPackageVariablesSnapshot>
  readonly evaluateExpression?: (input: SsisEvaluateExpressionInput) => Promise<SsisEvaluateExpressionResult>
  readonly sessionStore?: VariablesSessionStore
  readonly onDirtyChange?: (dirty: boolean, save: () => Promise<boolean>, revision?: number) => void
  readonly onConfirmDirtyReload?: () => Promise<boolean>
  readonly onClose?: () => void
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

export default function VariablesDock({
  projectId,
  packageId,
  packageName,
  activePackageName,
  packageInFront,
  loadVariables,
  saveVariables,
  evaluateExpression,
  sessionStore,
  onDirtyChange,
  onConfirmDirtyReload,
  onClose
}: VariablesDockProps) {
  const workbench = useOptionalWorkbench()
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

  const durableStore = sessionStore ?? workbench?.ssisDocuments?.variables
  const localStoreRef = useRef<VariablesSessionStore | null>(null)
  if (!durableStore && !localStoreRef.current) {
    localStoreRef.current = new VariablesSessionStore({
      loadVariables: (projId, pkgId) => loadVariablesRef.current(projId, pkgId),
      saveVariables: input => saveVariablesRef.current(input),
      registerDirtyDocument: () => ({ dispose: () => {} }),
      markDocumentClean: () => {}
    })
  }
  const activeStore = durableStore ?? localStoreRef.current!
  const isDurable = Boolean(durableStore)

  const [, setStoreTick] = useState(0)
  const session = activeStore.ensure(projectId, packageId, packageName)

  useEffect(() => {
    const unsub = activeStore.subscribe(packageId, () => setStoreTick(t => t + 1))
    return unsub
  }, [activeStore, packageId])

  useEffect(() => () => {
    if (!isDurable && localStoreRef.current) {
      localStoreRef.current.disposeAll()
    }
  }, [isDurable])

  // Clear pending per-row expression eval tokens when switching packages.
  useEffect(() => {
    evalSeqByRowRef.current.clear()
  }, [packageId])

  const refresh = useCallback(async (force = false) => {
    await activeStore.load(projectId, packageId, packageName, {
      force,
      loadVariables: (projId, pkgId) => loadVariablesRef.current(projId, pkgId)
    })
  }, [activeStore, packageId, packageName, projectId])

  useEffect(() => {
    if (!activeStore.get(packageId)?.loaded) {
      void refresh(false)
    }
  }, [activeStore, packageId, refresh])

  const handleReloadClick = useCallback(async () => {
    if (activeStore.get(packageId)?.dirty && onConfirmDirtyReload) {
      const ok = await onConfirmDirtyReload()
      if (!ok) return
    }
    await refresh(true)
  }, [activeStore, onConfirmDirtyReload, packageId, refresh])

  const handleSave = useCallback(async (): Promise<boolean> => {
    return activeStore.save(packageId, { saveVariables: input => saveVariablesRef.current(input) })
  }, [activeStore, packageId])
  const handleSaveRef = useRef(handleSave)
  handleSaveRef.current = handleSave

  const {
    snapshot,
    rows,
    scopeFilter,
    showSystem,
    filter,
    loading,
    saving,
    dirty,
    dirtyRevision,
    error
  } = session

  useEffect(() => {
    onDirtyChangeRef.current?.(dirty, () => handleSaveRef.current(), dirtyRevision)
  }, [dirty, dirtyRevision])

  const scopes: readonly SsisPackageScopeView[] = snapshot?.scopes ?? []

  const updateRow = (localKey: string, patch: Partial<EditableVariableRow>) => {
    activeStore.updateRow(packageId, localKey, patch)
  }

  const addVariable = () => {
    activeStore.addVariable(packageId)
  }

  const removeVariable = (localKey: string) => {
    activeStore.removeVariable(packageId, localKey)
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
    activeStore.updateRow(packageId, row.localKey, {
      expression: result.expression,
      evaluateAsExpression: trimmed.length > 0,
      evaluatedPreview: fallbackPreview,
      evaluationError: null
    })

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
        activeStore.updateRow(requestedPkg, row.localKey, {
          ...(evalRes.valid ? { evaluatedPreview: evalRes.isNull ? 'NULL' : (evalRes.resultValue ?? '') } : {}),
          evaluationError: evalRes.valid ? null : (firstErr ?? 'Expression evaluation failed.')
        }, false)
      } catch (err) {
        if (activePackageRef.current !== requestedPkg || evalSeqByRowRef.current.get(row.localKey) !== evalSeq) return
        activeStore.updateRow(requestedPkg, row.localKey, {
          evaluationError: err instanceof Error ? err.message : 'Expression evaluation failed.'
        }, false)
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
        <strong className="ssis-dock-title" title={packageName}>Package Variables</strong>
        <span className="ssis-pill neutral">{rows.length}</span>
        <span
          className={`ssis-pill ssis-dock-pkg-name${activePackageName ? ' warn' : packageInFront ? ' is-front' : ''}`}
          title={activePackageName ? `These are the variables of ${packageName}, not of the open package ${activePackageName}. Once you save or discard your changes, the pane shows the open package again.` : packageName}
        >{packageName}</span>
      </div>

      <label className="ssis-toolbar-field">
        <span>Scope</span>
        <select
          className="ui-field ssis-compact-select"
          aria-label="Filter variables by scope"
          value={scopeFilter}
          onChange={event => activeStore.setScopeFilter(packageId, event.target.value)}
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
          onChange={event => activeStore.setFilter(packageId, event.target.value)}
        />
      </div>

      <label {...overflowItem} className="ssis-sys-toggle">
        <input
          type="checkbox"
          aria-label="Show System variables"
          checked={showSystem}
          onChange={event => activeStore.setShowSystem(packageId, event.target.checked)}
        />
        <span>System:: vars</span>
      </label>

      <div className="ssis-toolbar-grow" />

      <button type="button" className="ui-button" data-control-variant="secondary" title="Add Variable" disabled={loading || saving || scopes.length === 0} onClick={addVariable}>
        <Icon name="add" />
        <span className="ssis-vars-add-label">Add Variable</span>
      </button>
      <button
        type="button"
        className={`ui-button${dirty ? ' primary' : ''}`}
        data-control-variant={dirty ? undefined : 'secondary'}
        disabled={loading || saving || !dirty}
        onClick={() => { void handleSave() }}
      >
        <Icon name="save" />
        <ReservedLabel text={saving ? 'Saving…' : dirty ? 'Save' : 'Saved'} options={['Saving…', 'Save', 'Saved']} />
      </button>
      <button type="button" {...overflowItem} className="ui-button icon-button" title="Reload variables" aria-label="Reload package variables" disabled={loading || saving} onClick={() => { void handleReloadClick() }}>
        <Icon name="refresh" />
      </button>
      <div className="ssis-dock-window-buttons">
        <ToolbarOverflow />
        {onClose && <button type="button" className="ui-button icon-button" title="Close Variables dock" aria-label="Close Variables" disabled={saving} onClick={onClose}>
          <Icon name="close" />
        </button>}
        {workbench && <PaneMenuButton workspace="ssis" pane="variables" />}
      </div>
    </div>

    {error && <div className="ssis-inline-banner is-error" role="alert">
      <Icon name="error" />
      <span>{error}</span>
      <button type="button" className="ui-button icon-button" aria-label="Dismiss error" onClick={() => activeStore.setError(packageId, '')}>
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
                  <select
                    className="ui-field ssis-grid-select"
                    aria-label={`Scope for ${row.name}`}
                    title={`${scopeKindLabel(row.scopeKind)} scope: ${scopes.find(s => s.id === row.scopeId)?.path ?? row.scopeName}`}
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
