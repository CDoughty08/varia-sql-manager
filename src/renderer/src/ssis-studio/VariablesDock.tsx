import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { openExpressionEditor } from '../../../shared/ssis-studio/expression-hook'
import {
  ssisVariableTypes,
  type SsisEvaluateExpressionInput,
  type SsisEvaluateExpressionResult,
  type SsisPackageScopeView,
  type SsisPackageVariablesSnapshot,
  type SsisScopeKind,
  type SsisVariableSaveItem
} from '../../../shared/ssis-studio/expressions'
import { ssisPaneTitles } from '../../../shared/ssis-studio/layouts'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import SearchField from '../kit/SearchField'
import PaneMenuButton from '../PaneMenuButton'
import PaneKeyboard from './properties/PaneKeyboard'
import ReservedLabel from '../kit/ReservedLabel'
import ToolbarOverflow, { overflowItem } from './ToolbarOverflow'
import { ssisVariableType } from '../../../shared/ssis-studio/data-types'
import { isSystemVariable, normalizeSsisBoolOption, validateVariableRows } from '../../../shared/ssis-studio/variable-validation'
import GridNameField from './GridNameField'
import { GridReadFailureRow, useGridReadFailure } from './GridReadFailure'
import { useSsisDocumentToasts } from './use-document-toasts'
import { useSavePane } from './use-save-pane'
import { gridExpressionScope, useVariablePreviews } from './variables/variable-previews'
import {
  canSetPropagation,
  VariablesSessionStore,
  type EditableVariableRow
} from './variables/VariablesSessionStore'
import { useRefusedField } from './refused-field'

export interface VariablesDockProps {
  readonly projectId?: string
  readonly packageId: string
  readonly packageName: string
  /** Set while another package is the active one, because unsaved edits kept the pane on this package. */
  readonly activePackageName?: string
  /** Whether the pane is the one in front, so that a field in it can take the focus. */
  readonly visible?: boolean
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
  visible = true,
  loadVariables,
  saveVariables,
  evaluateExpression,
  sessionStore,
  onDirtyChange,
  onConfirmDirtyReload,
  onClose
}: VariablesDockProps) {
  const workbench = useOptionalWorkbench()
  const sectionRef = useRef<HTMLElement | null>(null)
  const savePane = useSavePane(workbench?.ssisStudio, 'ssis-variables-dock')
  const loadVariablesRef = useRef(loadVariables)
  loadVariablesRef.current = loadVariables
  const saveVariablesRef = useRef(saveVariables)
  saveVariablesRef.current = saveVariables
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

  // Evaluated in memory, with the edits as they are: nothing is saved for it.
  const settlePreviews = useVariablePreviews({ store: activeStore, projectId, packageId, evaluate: evaluateExpression })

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

  const handleSave = useCallback(
    (): Promise<boolean> => activeStore.save(packageId, { saveVariables: input => saveVariablesRef.current(input) }),
    [activeStore, packageId]
  )
  const handleSaveRef = useRef(handleSave)
  handleSaveRef.current = handleSave

  const {
    snapshot,
    rows,
    scopeFilter,
    showSystem,
    filter,
    loaded,
    loading,
    saving,
    dirty,
    dirtyRevision,
    error,
    showRefusal
  } = session

  const validation = useMemo(() => validateVariableRows(rows), [rows])

  useEffect(() => {
    onDirtyChangeRef.current?.(dirty, () => handleSaveRef.current(), dirtyRevision)
  }, [dirty, dirtyRevision])

  // Nothing could be read: the grid itself says why. Retry there reads the file, so a failed save is never shown that way.
  const readFailed = error !== '' && !loaded && rows.length === 0
  const readFailure = useGridReadFailure(sectionRef, { id: packageId, failure: readFailed ? error : '', reading: loading && rows.length === 0, retry: () => { void refresh(true) } })
  useSsisDocumentToasts({ id: `variables:${packageId}`, error: readFailed ? '' : error, clearError: () => activeStore.setError(packageId, '') })

  // A new row's name takes the focus, selected, so what is typed next names it.
  const newRowRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    const added = newRowRef.current ? rows.find(row => row.localKey === newRowRef.current) : undefined
    if (!added) return
    newRowRef.current = undefined
    const input = sectionRef.current?.querySelector<HTMLInputElement>(`tr[data-var-name="${added.namespace}::${added.name}"] input`)
    input?.focus()
    input?.select()
  }, [rows])

  const scopes: readonly SsisPackageScopeView[] = snapshot?.scopes ?? []
  const scopeFilters = [
    { value: 'all', label: `All Scopes ${scopes.length}` },
    { value: 'kind:package', label: 'Package Scope' },
    { value: 'kind:container', label: 'Containers' },
    { value: 'kind:dataFlow', label: 'Data Flow' },
    { value: 'kind:task', label: 'Tasks' },
    { value: 'kind:eventHandler', label: 'Event Handlers' },
    ...scopes.map(scope => ({ value: scope.id, label: scope.path }))
  ]

  const updateRow = (localKey: string, patch: Partial<EditableVariableRow>) => {
    activeStore.updateRow(packageId, localKey, patch)
  }

  const addVariable = () => {
    newRowRef.current = activeStore.addVariable(packageId)
  }

  const removeVariable = (localKey: string) => {
    activeStore.removeVariable(packageId, localKey)
  }

  const openFxForRow = async ({ localKey }: EditableVariableRow) => {
    const row = activeStore.get(packageId)?.rows.find(item => item.localKey === localKey)
    if (!row) return
    const followed = activeStore.followRow(packageId, localKey)
    // The editor does not wait for the previews it lists: a package can have hundreds of them to calculate.
    void settlePreviews()
    const result = await openExpressionEditor({
      projectId: projectId ?? '',
      packageId,
      scopeId: row.scopeId,
      targetLabel: `${row.namespace}::${row.name}`,
      propertyName: row.ssisType,
      initialExpression: row.expression,
      ...gridExpressionScope(activeStore, packageId, row.scopeId)
    }).finally(followed.dispose)
    if (!result.accepted) return
    const trimmed = result.expression.trim()
    const name = `${row.namespace}::${row.name}`
    const { applied, failure } = await activeStore.editFollowed({ ...(projectId ? { projectId } : {}), packageId, packageName }, followed, ({ sensitive, hasValue, value }) => ({
      expression: result.expression,
      evaluateAsExpression: trimmed.length > 0,
      ...(trimmed ? {} : { evaluatedPreview: sensitive ? (hasValue ? '[SENSITIVE]' : '(empty)') : (value ?? '') }),
      evaluationError: null,
      previewBasis: null
    }), (projId, pkgId) => loadVariablesRef.current(projId, pkgId))
    if (!applied) {
      // What the read says of a package that is not there any more is about handles, not about what the user did.
      const gone = failure && workbench && !workbench.ssisStudio.solutionForPackage(packageId)
      const reason = gone ? `${packageName} was closed, unloaded or deleted in SSIS Studio.` : failure || `${name} is no longer in the Package Variables grid.`
      workbench?.notifications.notify({ severity: 'warning', message: `The expression was not applied: ${reason}` })
      return
    }
    // The edit is not saved yet, and nothing in view says so.
    if (isDurable && (activeStore.boundTarget?.packageId !== packageId || workbench?.ssisPanes?.location('variables') === 'closed')) {
      workbench?.notifications.notify({
        severity: 'info',
        message: `The expression was applied to ${name} in ${packageName}. The variables of this package are not saved yet.`,
        actions: [{ label: 'Show Variables', run: () => workbench.ssisStudio.requestOpenPackageVariables(projectId, packageId, packageName) }]
      })
    }
    await settlePreviews()
  }

  const userCount = rows.filter(row => !isSystemVariable(row)).length
  const filteredRows = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return rows.filter(row => {
      if (!showSystem && isSystemVariable(row)) return false
      // A row whose name was cleared stays, or the filter would hide the field that has to be filled in.
      if (row.name.trim() === '') return true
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
  }, [filter, rows, scopeFilter, showSystem])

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

  useRefusedField(sectionRef, visible, showRefusal, validation, () => activeStore.refusalShown(packageId))

  // A jump to a variable lands on its name, once its row is there.
  const rowsRef = useRef<HTMLTableSectionElement>(null)
  useEffect(() => {
    const row = activeStore.takeReveal(packageId, filteredRows)
    if (row) rowsRef.current?.children[filteredRows.indexOf(row)]?.querySelector<HTMLElement>('input,select')?.focus()
  }, [activeStore, packageId, filteredRows, session.reveal, loading])

  return <><PaneKeyboard pane="variables" /><section ref={sectionRef} className="ssis-variables-dock" aria-label={`Package Variables — ${packageName}`} tabIndex={-1} {...savePane}>
    <div className="ssis-dock-bar" role="toolbar" aria-label="Package Variables toolbar">
      <div className="ssis-dock-title-group">
        <Icon name="ssis-expression" />
        <strong className="ssis-dock-title">{ssisPaneTitles.variables}</strong>
        <span className="ssis-pill neutral">{userCount}</span>
        <span
          className={`ssis-pill ssis-dock-pkg-name${activePackageName ? ' warn' : ''}`}
          title={activePackageName ? `These are the variables of ${packageName}, not of the open package ${activePackageName}. Once you save or discard your changes, the pane shows the open package again.` : packageName}
        >{packageName}</span>
      </div>

      <div className="ssis-vars-filters">
        <label className="ssis-toolbar-field">
          <span>Scope</span>
          <select
            className="ui-field ssis-compact-select"
            aria-label="Filter Variables by Scope"
            title={scopeFilters.find(option => option.value === scopeFilter)?.label}
            value={scopeFilter}
            onChange={event => activeStore.setScopeFilter(packageId, event.target.value)}
          >
            {scopeFilters.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>

        <SearchField data-pane-focus className="ssis-dock-search" label="Filter Package Variables" placeholder="Filter variables" value={filter} onChange={text => activeStore.setFilter(packageId, text)} />

        <label {...overflowItem} className="ssis-sys-toggle">
          <input
            type="checkbox"
            aria-label="Show System variables"
            checked={showSystem}
            onChange={event => activeStore.setShowSystem(packageId, event.target.checked)}
          />
          <span>System:: vars</span>
        </label>
      </div>

      <div className="ssis-toolbar-grow" />

      <button type="button" className="ui-button" data-control-variant="secondary" title="Add Variable" disabled={loading || saving || !loaded || scopes.length === 0} onClick={addVariable}>
        <Icon name="add" />
        <span className="ssis-vars-add-label">Add Variable</span>
      </button>
      <button
        type="button"
        className={`ui-button${dirty ? ' primary' : ''}`}
        data-control-variant={dirty ? undefined : 'secondary'}
        disabled={loading || saving || !dirty}
        title={dirty ? 'Save Variables' : 'The variables are saved'}
        onClick={() => { void handleSave() }}
      >
        <Icon name="save" />
        <ReservedLabel text={saving ? 'Saving…' : dirty ? 'Save' : 'Saved'} options={['Saving…', 'Save', 'Saved']} />
      </button>
      <button type="button" {...overflowItem} className="ui-button icon-button" title="Reload Variables" aria-label="Reload Package Variables" disabled={loading || saving} onClick={() => { void handleReloadClick() }}>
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
        <tbody ref={rowsRef}>
          {readFailure ? <GridReadFailureRow failure={readFailure} loadingText="Loading variables…" colSpan={7} /> : loading && rows.length === 0 ? <tr>
            <td colSpan={7} className="ssis-grid-empty">Loading variables…</td>
          </tr> : filteredRows.length === 0 && filteredSystemRows.length === 0 ? <tr>
            <td colSpan={7} className="ssis-grid-empty">
              {userCount === 0 && !showSystem ? 'No user variables in this package yet. Click Add Variable to create one.' : 'No variables match the current scope or filter.'}
            </td>
          </tr> : <>
            {filteredRows.map(row => {
              if (isSystemVariable(row)) {
                const editable = canSetPropagation(row)
                const scope = scopes.find(s => s.id === row.scopeId)?.path ?? row.scopeName
                const value = row.dataType === 11 && !row.sensitive ? normalizeSsisBoolOption(row.value) : null
                const preview = !row.evaluateAsExpression && value ? value : row.evaluatedPreview
                return <tr key={row.localKey} className="is-system-var" data-var-name={`${row.namespace}::${row.name}`}>
                  <td className="ssis-cell-mono"><span className="ssis-ns-prefix">System::</span>{row.name}</td>
                  <td title={scope}>{row.scopeName}</td>
                  <td className="ssis-cell-mono">{row.ssisType}</td>
                  <td className="ssis-cell-mono">
                    {editable ? <select className="ui-field ssis-grid-select" aria-label={`Value for Propagate in ${scope}`}
                      value={value ?? ''} onChange={event => updateRow(row.localKey, { value: event.target.value })}>
                      {value === null && <option value="" disabled>Invalid Boolean</option>}
                      <option value="False">False</option>
                      <option value="True">True</option>
                    </select> : row.sensitive ? 'Masked' : value ?? row.value ?? '(empty)'}
                  </td>
                  <td className="ssis-muted-cell">{editable ? '' : 'read-only'}</td>
                  <td className="ssis-cell-mono ssis-muted-cell">{row.sensitive ? 'Masked' : row.evaluationError ?? preview ?? '(empty)'}</td>
                  <td className="ssis-col-actions" />
                </tr>
              }
              const rowValidation = validation.byKey.get(row.localKey)
              const nameError = rowValidation?.nameError ?? null
              const typeError = rowValidation?.typeError ?? null
              const valueError = rowValidation?.valueError ?? null
              const expression = row.expression.trim()
              const isExpr = row.evaluateAsExpression && expression.length > 0
              const previewError = isExpr ? row.evaluationError : (typeError ?? valueError ?? row.evaluationError)
              const hasTypeOption = ssisVariableTypes.some(t => t.code === row.dataType)
              const fallbackTypeInfo = hasTypeOption ? null : ssisVariableType(row.dataType)
              const boolSelectValue = row.dataType === 11 ? normalizeSsisBoolOption(row.value) : null
              return <tr key={row.localKey} data-row-key={row.localKey} data-var-name={`${row.namespace}::${row.name}`}>
                <td className="ssis-cell-mono">
                  <div className="ssis-param-name-cell">
                    <span className="ssis-ns-prefix">{row.namespace}::</span>
                    <GridNameField label={`Variable Name ${row.name}`} value={row.name} problem={nameError} onChange={name => updateRow(row.localKey, { name })} />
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
                    data-row-field="type"
                    aria-label={`Data Type for ${row.name}`}
                    aria-invalid={typeError ? true : undefined}
                    title={typeError ?? undefined}
                    value={row.dataType}
                    onChange={event => {
                      const code = Number(event.target.value)
                      const { ssisType } = ssisVariableType(code)
                      updateRow(row.localKey, {
                        dataType: code,
                        ssisType,
                        ...(isExpr ? {} : {
                          evaluatedPreview: row.sensitive ? (row.hasValue ? '[SENSITIVE]' : '(empty)') : (row.value ?? ''),
                          evaluationError: null
                        })
                      })
                    }}
                  >
                    {fallbackTypeInfo && <option value={row.dataType}>{`${fallbackTypeInfo.name} (${fallbackTypeInfo.ssisType})`}</option>}
                    {ssisVariableTypes.map(t => <option key={t.code} value={t.code}>{t.name}</option>)}
                  </select>
                </td>
                <td className="ssis-cell-mono">
                  {isExpr
                    ? <span className="ssis-muted-cell">(from fx)</span>
                    : row.sensitive
                      ? <span className="ssis-pill warn"><Icon name="lock" /><span>Masked</span></span>
                      : row.dataType === 11
                        ? <select
                            className="ui-field ssis-grid-select"
                            data-row-field="value"
                            aria-label={`Value for ${row.name}`}
                            aria-invalid={valueError ? true : undefined}
                            title={valueError ?? undefined}
                            value={boolSelectValue ?? (row.value ?? '')}
                            onChange={event => updateRow(row.localKey, { value: event.target.value, evaluatedPreview: event.target.value, evaluationError: null })}
                          >
                            {boolSelectValue === null && <option value={row.value ?? ''} disabled>{`${row.value ?? ''} (invalid)`}</option>}
                            <option value="False">False</option>
                            <option value="True">True</option>
                          </select>
                        : <input
                            type="text"
                            className="ui-field ssis-grid-input ssis-val-input"
                            data-row-field="value"
                            aria-label={`Value for ${row.name}`}
                            aria-invalid={valueError ? true : undefined}
                            title={valueError ?? undefined}
                            value={row.value ?? ''}
                            onChange={event => updateRow(row.localKey, { value: event.target.value, evaluatedPreview: event.target.value, evaluationError: null })}
                          />}
                </td>
                <td>
                  <button
                    type="button"
                    className={`ssis-fx-btn${expression ? ' has-expr' : ' is-empty'}`}
                    title={expression ? `Edit Expression: ${row.expression}` : `Add Expression for ${row.namespace}::${row.name}`}
                    aria-label={`${expression ? 'Edit' : 'Add'} Expression for ${row.namespace}::${row.name}`}
                    onClick={() => { void openFxForRow(row) }}
                  >
                    <Icon name="ssis-expression" />
                    <span className="ssis-fx-btn-text">{expression || 'Add Expression'}</span>
                  </button>
                </td>
                <td className="ssis-cell-mono">
                  {previewError
                    ? <span className="ssis-pill error" title={previewError}>
                      <Icon name="error" />
                      <span>{previewError}</span>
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
                    aria-label={`Delete Variable ${row.namespace}::${row.name}`}
                    onClick={() => removeVariable(row.localKey)}
                  >
                    <Icon name="trash" />
                  </button>
                </td>
              </tr>
            })}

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
  </section></>
}
