// Calm Pro native For Loop & ForEach Loop Container Editors (PR 3C-1).
// Wired to PR 2B's live ExpressionEditorModal via expression-hook.ts and canonical lossless XML codecs.
import { useId, useState } from 'react'
import {
  applyForLoopConfig,
  defaultForEachCreationName,
  forEachEnumeratorKinds,
  forEachFileRetrieveModes,
  parseForEachLoopConfigResult,
  parseForLoopConfig,
  serializeForEachLoopConfig,
  type ForEachEnumeratorKind,
  type ForEachFileRetrieveMode,
  type ForEachLoopConfig,
  type ForEachVariableMapping,
  type ForLoopConfig
} from '../../../../shared/ssis-studio/editor-codecs'
import type { SsisExecutableDto, SsisPropertyExpressionDto } from '../../../../shared/ssis-studio/graph'
import { hasPropertyExpression } from '../../../../shared/ssis-studio/properties'
import Icon from '../../Icon'
import DialogFooter from '../../kit/DialogFooter'
import TabLabel from '../../kit/TabLabel'
import FieldProblem, { missingLoopCondition, useRequiredExpression } from './FieldProblem'
import type { SsisScriptVariableOption } from './SsisEditorModal'
import VariableNameField, { useMappedVariables, VariableNameList } from './VariableNameField'
import ObjectNameField, { useObjectNameCheck, type SsisNameProblem } from './ObjectNameField'
import { useExpressionOpener, useItemState, useRegisterSsisEditorApply } from './editor-apply-context'

export interface LoopEditorProps {
  readonly executable: SsisExecutableDto
  readonly projectId?: string
  readonly packageId: string
  readonly nameProblem?: SsisNameProblem
  readonly onApply: (updated: SsisExecutableDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
}

export function ForLoopEditor({
  executable,
  projectId,
  packageId,
  nameProblem,
  onApply,
  onCancel,
  onDirtyChange
}: LoopEditorProps) {
  const openExpression = useExpressionOpener()
  const [objectName, setObjectName] = useItemState(() => executable.objectName)
  const nameCheck = useObjectNameCheck(objectName, nameProblem)
  const [description, setDescription] = useItemState(() => executable.description ?? '')
  const [disabled, setDisabled] = useItemState(() => executable.disabled)
  const [delayValidation, setDelayValidation] = useItemState(() => executable.delayValidation)
  const [loop, setLoop] = useItemState<ForLoopConfig>(() => parseForLoopConfig(executable.attributes))
  const conditionSetElsewhere = hasPropertyExpression(executable, 'EvalExpression')
  const condition = useRequiredExpression<HTMLInputElement>(loop.evalExpression, !conditionSetElsewhere, missingLoopCondition)

  const openLoopFx = async (field: keyof ForLoopConfig, label: string) => {
    const res = await openExpression({
      projectId: projectId ?? packageId,
      packageId,
      scopeId: executable.refId,
      targetLabel: objectName.trim() || executable.objectName,
      propertyName: label,
      initialExpression: loop[field],
      allowAssignment: field !== 'evalExpression'
    })
    if (res.accepted) {
      onDirtyChange?.(true)
      setLoop(prev => ({ ...prev, [field]: res.expression }))
    }
  }

  const buildUpdated = (): SsisExecutableDto => {
    const nextAttributes = applyForLoopConfig(executable.attributes, loop)
    return {
      ...executable,
      objectName: objectName.trim() || executable.objectName,
      ...(description ? { description } : { description: undefined }),
      disabled,
      delayValidation,
      attributes: nextAttributes
    }
  }
  const handleSave = (): boolean => {
    if (nameCheck.refuse() || condition.refuse()) return false
    onApply(buildUpdated())
    return true
  }
  useRegisterSsisEditorApply(handleSave, buildUpdated)

  return <div className="ssis-ed-shell">
    <div className="ssis-ed-body">
      <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <ObjectNameField label="Container Name" ariaLabel="For Loop Container Name" value={objectName} check={nameCheck} onChange={setObjectName} />
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Description</span>
            <input
              type="text"
              className="ui-field"
              aria-label="For Loop Description"
              maxLength={4096}
              value={description}
              onChange={event => setDescription(event.target.value)}
            />
          </label>
        </div>

        <div className="ssis-ed-options-strip" role="group" aria-label="Container options">
          <span className="ssis-ed-options-label">Options</span>
          <label className="ssis-ed-check">
            <input type="checkbox" checked={delayValidation} onChange={event => setDelayValidation(event.target.checked)} />
            <span>DelayValidation</span>
          </label>
          <label className="ssis-ed-check">
            <input type="checkbox" checked={disabled} onChange={event => setDisabled(event.target.checked)} />
            <span>Disabled</span>
          </label>
        </div>

        <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">Loop expressions</div>
          <label className="ssis-ed-field">
            <span className="ssis-ed-label-row">
              <span className="ssis-ed-label">InitExpression (optional initializer)</span>
              <button type="button" className={`ssis-ed-fx-btn${loop.initExpression ? ' has-expr' : ''}`} aria-label="Edit InitExpression" title="Edit InitExpression" onClick={() => { void openLoopFx('initExpression', 'InitExpression') }}>
                <Icon name="ssis-expression" />
              </button>
            </span>
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="InitExpression"
              placeholder="e.g. @[User::Counter] = 0"
              value={loop.initExpression}
              onChange={event => setLoop(prev => ({ ...prev, initExpression: event.target.value }))}
            />
          </label>

          <label className="ssis-ed-field ssis-ed-checked-field">
            <span className="ssis-ed-label-row">
              <span className="ssis-ed-label">EvalExpression (continue condition, {conditionSetElsewhere ? 'set by a property expression' : 'required'})</span>
              <button type="button" className={`ssis-ed-fx-btn${loop.evalExpression ? ' has-expr' : ''}`} aria-label="Edit EvalExpression" title="Edit EvalExpression" onClick={() => { void openLoopFx('evalExpression', 'EvalExpression') }}>
                <Icon name="ssis-expression" />
              </button>
            </span>
            <input
              ref={condition.fieldRef}
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="EvalExpression"
              aria-required={!conditionSetElsewhere}
              aria-invalid={condition.problem ? true : undefined}
              aria-describedby={condition.problem ? condition.errorId : undefined}
              placeholder="e.g. @[User::Counter] < 10"
              value={loop.evalExpression}
              onChange={event => setLoop(prev => ({ ...prev, evalExpression: event.target.value }))}
            />
            {condition.problem && <FieldProblem id={condition.errorId} text={condition.problem} refused={condition.refused} />}
          </label>

          <label className="ssis-ed-field">
            <span className="ssis-ed-label-row">
              <span className="ssis-ed-label">AssignExpression (step increment)</span>
              <button type="button" className={`ssis-ed-fx-btn${loop.assignExpression ? ' has-expr' : ''}`} aria-label="Edit AssignExpression" title="Edit AssignExpression" onClick={() => { void openLoopFx('assignExpression', 'AssignExpression') }}>
                <Icon name="ssis-expression" />
              </button>
            </span>
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="AssignExpression"
              placeholder="e.g. @[User::Counter] = @[User::Counter] + 1"
              value={loop.assignExpression}
              onChange={event => setLoop(prev => ({ ...prev, assignExpression: event.target.value }))}
            />
          </label>
        </div>
      </div>
    </div>

    <DialogFooter className="ssis-ed-footer" trailing={<>
      <button type="button" className="ui-button primary" onClick={handleSave}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
    </>} />
  </div>
}

export function ForEachLoopEditor({
  executable,
  projectId,
  packageId,
  availableVariables,
  nameProblem,
  onApply,
  onCancel,
  onDirtyChange
}: LoopEditorProps & { readonly availableVariables?: readonly SsisScriptVariableOption[] }) {
  const variableListId = useId()
  const [tab, setTab] = useState<'collection' | 'mappings' | 'expressions'>('collection')
  const openExpression = useExpressionOpener()
  const [objectName, setObjectName] = useItemState(() => executable.objectName)
  const nameCheck = useObjectNameCheck(objectName, nameProblem, () => setTab('collection'))
  const mappedVariables = useMappedVariables(() => setTab('mappings'))
  const [description, setDescription] = useItemState(() => executable.description ?? '')
  const [disabled, setDisabled] = useItemState(() => executable.disabled)
  const [delayValidation, setDelayValidation] = useItemState(() => executable.delayValidation)
  const [parseResult] = useItemState(() => parseForEachLoopConfigResult(executable.forEachXml))
  const [config, setConfig] = useItemState<ForEachLoopConfig>(() => parseResult.config)
  const [indexDrafts, setIndexDrafts] = useItemState<Readonly<Record<string, string>>>(() =>
    Object.fromEntries(parseResult.config.variableMappings.map(m => [m.id, String(m.valueIndex)]))
  )
  const [propertyExpressions, setPropertyExpressions] = useItemState<readonly SsisPropertyExpressionDto[]>(() => executable.propertyExpressions)
  const xmlReadOnly = !parseResult.ok

  const enumExprs = config.enumeratorPropertyExpressions ?? []

  const enumExprFor = (propName: string): string =>
    enumExprs.find(pe => pe.name.toLowerCase() === propName.toLowerCase())?.expression ?? ''

  const setEnumExprFor = (propName: string, expression: string) => {
    if (xmlReadOnly) return
    const trimmed = expression.trim()
    onDirtyChange?.(true)
    setConfig(prev => {
      const rest = (prev.enumeratorPropertyExpressions ?? []).filter(pe => pe.name.toLowerCase() !== propName.toLowerCase())
      return {
        ...prev,
        enumeratorPropertyExpressions: trimmed ? [...rest, { name: propName, expression: trimmed }] : rest
      }
    })
  }

  const exprFor = (propName: string): string =>
    propertyExpressions.find(pe => pe.name.toLowerCase() === propName.toLowerCase())?.expression ?? ''

  const setExprFor = (propName: string, expression: string) => {
    const trimmed = expression.trim()
    onDirtyChange?.(true)
    setPropertyExpressions(prev => {
      const rest = prev.filter(pe => pe.name.toLowerCase() !== propName.toLowerCase())
      return trimmed ? [...rest, { name: propName, expression: trimmed }] : rest
    })
  }

  const handleOpenEnumFx = async (propName: string) => {
    if (xmlReadOnly) return
    const res = await openExpression({
      projectId: projectId ?? packageId,
      packageId,
      scopeId: executable.refId,
      targetLabel: `${objectName.trim() || executable.objectName} (Enumerator)`,
      propertyName: propName,
      initialExpression: enumExprFor(propName)
    })
    if (res.accepted) setEnumExprFor(propName, res.expression)
  }

  const handleOpenFx = async (propName: string) => {
    const res = await openExpression({
      projectId: projectId ?? packageId,
      packageId,
      scopeId: executable.refId,
      targetLabel: objectName.trim() || executable.objectName,
      propertyName: propName,
      initialExpression: exprFor(propName)
    })
    if (res.accepted) setExprFor(propName, res.expression)
  }

  const handleKindChange = (kind: ForEachEnumeratorKind) => {
    if (xmlReadOnly) return
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      enumeratorKind: kind,
      creationName: kind === 'Custom' ? prev.creationName : defaultForEachCreationName(kind),
      ...(prev.enumeratorKind !== kind ? { preservedEnumeratorObjectData: undefined } : {})
    }))
  }

  const addMapping = () => {
    if (xmlReadOnly) return
    onDirtyChange?.(true)
    const nextIdx = config.variableMappings.length
    const row: ForEachVariableMapping = {
      id: `fem-${crypto.randomUUID()}`,
      variableName: '',
      valueIndex: nextIdx
    }
    mappedVariables.add(row.id)
    setConfig(prev => ({ ...prev, variableMappings: [...prev.variableMappings, row] }))
    setIndexDrafts(prev => ({ ...prev, [row.id]: String(nextIdx) }))
  }

  const updateMapping = (id: string, patch: Partial<ForEachVariableMapping>) => {
    if (xmlReadOnly) return
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      variableMappings: prev.variableMappings.map(row => row.id === id ? { ...row, ...patch } : row)
    }))
  }

  const removeMapping = (id: string) => {
    if (xmlReadOnly) return
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      variableMappings: prev.variableMappings.filter(row => row.id !== id)
    }))
    setIndexDrafts(prev => {
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  const buildUpdated = (): SsisExecutableDto => {
    const forEachXml = parseResult.ok ? serializeForEachLoopConfig(config) : parseResult.rawXml
    return {
      ...executable,
      objectName: objectName.trim() || executable.objectName,
      ...(description ? { description } : { description: undefined }),
      disabled,
      delayValidation,
      propertyExpressions,
      forEachXml
    }
  }
  const handleSave = (): boolean => {
    if (nameCheck.refuse() || (!xmlReadOnly && mappedVariables.refuse(config.variableMappings))) return false
    onApply(buildUpdated())
    return true
  }
  // Treat a repair of legacy SSIS names as a change on Apply. Otherwise the merge keeps the original XML.
  useRegisterSsisEditorApply(handleSave, () => parseResult.ok && parseResult.hasLegacyNames
    ? { ...buildUpdated(), forEachXml: executable.forEachXml }
    : buildUpdated())

  const totalExpressionsCount = enumExprs.length + propertyExpressions.length

  return <div className="ssis-ed-shell">
    <VariableNameList id={variableListId} options={availableVariables} writable />
    <div className="ssis-ed-tabs" role="tablist" aria-label="Foreach Loop Container sections">
      <button type="button" role="tab" aria-selected={tab === 'collection'} className="page-tab" onClick={() => setTab('collection')}>
        <Icon name="ssis-container" />
        <TabLabel text="Collection" />
      </button>
      <button type="button" role="tab" aria-selected={tab === 'mappings'} className="page-tab" onClick={() => setTab('mappings')}>
        <Icon name="symbol-variable" />
        <TabLabel text="Variable Mappings" />
        {config.variableMappings.length > 0 && <span className="ssis-ed-badge">{config.variableMappings.length}</span>}
      </button>
      <button type="button" role="tab" aria-selected={tab === 'expressions'} className="page-tab" onClick={() => setTab('expressions')}>
        <Icon name="ssis-expression" />
        <TabLabel text="Expressions" />
        {totalExpressionsCount > 0 && <span className="ssis-ed-badge">{totalExpressionsCount}</span>}
      </button>
    </div>

    <div className="ssis-ed-body">
      {!parseResult.ok && <div className="ssis-ed-banner warn" role="alert">
        <Icon name="warning" />
        <span>Foreach Enumerator XML could not be parsed ({parseResult.error}). Enumerator settings are read-only and the original XML will be preserved untouched on save.</span>
      </div>}
      {tab === 'collection' && <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <ObjectNameField label="Container Name" ariaLabel="Foreach Loop Container Name" value={objectName} check={nameCheck} onChange={setObjectName} />
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Enumerator</span>
            <select
              className="ui-field"
              aria-label="Foreach Enumerator Type"
              disabled={xmlReadOnly}
              value={config.enumeratorKind}
              onChange={event => handleKindChange(event.target.value as ForEachEnumeratorKind)}
            >
              {forEachEnumeratorKinds.map(k => <option key={k} value={k}>Foreach {k} Enumerator</option>)}
              {config.enumeratorKind === 'Custom' && (
                <option value="Custom">{config.creationName || 'Custom'} (Preserved)</option>
              )}
            </select>
          </label>
        </div>

        <label className="ssis-ed-field">
          <span className="ssis-ed-label">Description</span>
          <input
            type="text"
            className="ui-field"
            aria-label="Foreach Loop Description"
            maxLength={4096}
            value={description}
            onChange={event => setDescription(event.target.value)}
          />
        </label>

        {config.enumeratorKind === 'File' && <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">File enumerator configuration</div>
          <label className="ssis-ed-field">
            <span className="ssis-ed-label-row">
              <span className="ssis-ed-label">Folder / Directory</span>
              <button type="button" className={`ssis-ed-fx-btn${enumExprFor('Directory') ? ' has-expr' : ''}`} aria-label="Edit Directory Expression" title="Edit Directory Enumerator Expression" disabled={xmlReadOnly} onClick={() => { void handleOpenEnumFx('Directory') }}>
                <Icon name="ssis-expression" />
              </button>
            </span>
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="Folder / Directory"
              disabled={xmlReadOnly}
              placeholder="C:\ETL\Inbound"
              value={config.directory}
              onChange={event => setConfig(prev => ({ ...prev, directory: event.target.value }))}
            />
          </label>

          <div className="ssis-ed-grid-2">
            <label className="ssis-ed-field">
              <span className="ssis-ed-label-row">
                <span className="ssis-ed-label">Files Wildcard (FileSpec)</span>
                <button type="button" className={`ssis-ed-fx-btn${enumExprFor('FileSpec') ? ' has-expr' : ''}`} aria-label="Edit FileSpec Expression" title="Edit FileSpec Enumerator Expression" disabled={xmlReadOnly} onClick={() => { void handleOpenEnumFx('FileSpec') }}>
                  <Icon name="ssis-expression" />
                </button>
              </span>
              <input
                type="text"
                className="ui-field ssis-ed-mono"
                aria-label="Files Wildcard (FileSpec)"
                disabled={xmlReadOnly}
                placeholder="*.csv"
                value={config.fileSpec}
                onChange={event => setConfig(prev => ({ ...prev, fileSpec: event.target.value }))}
              />
            </label>
            <label className="ssis-ed-field">
              <span className="ssis-ed-label">Retrieve File Name</span>
              <select
                className="ui-field"
                aria-label="Retrieve File Name Mode"
                disabled={xmlReadOnly}
                value={config.retrieveFileName}
                onChange={event => setConfig(prev => ({ ...prev, retrieveFileName: event.target.value as ForEachFileRetrieveMode }))}
              >
                {forEachFileRetrieveModes.map(m => <option key={m} value={m}>
                  {m === 'FullyQualified' ? 'Fully qualified' : m === 'NameAndExtension' ? 'Name and extension' : 'Name only'}
                </option>)}
              </select>
            </label>
          </div>

          <div className="ssis-ed-checks-row">
            <label className="ssis-ed-check">
              <input
                type="checkbox"
                disabled={xmlReadOnly}
                checked={config.traverseSubfolders}
                onChange={event => setConfig(prev => ({ ...prev, traverseSubfolders: event.target.checked }))}
              />
              <span>Traverse subfolders</span>
            </label>
          </div>
        </div>}

        {config.enumeratorKind === 'ADO' && <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">ADO enumerator configuration</div>
          <div className="ssis-ed-grid-2">
            <label className="ssis-ed-field">
              <span className="ssis-ed-label">ADO Object Source Variable</span>
              <input
                type="text"
                className="ui-field ssis-ed-mono"
                disabled={xmlReadOnly}
                placeholder="User::BatchRows"
                value={config.adoSourceVariable}
                onChange={event => setConfig(prev => ({ ...prev, adoSourceVariable: event.target.value }))}
              />
            </label>
            <label className="ssis-ed-field">
              <span className="ssis-ed-label">Enumeration Mode</span>
              <select
                className="ui-field"
                aria-label="ADO Enumeration Mode"
                disabled={xmlReadOnly}
                value={config.adoEnumerationMode}
                onChange={event => setConfig(prev => ({ ...prev, adoEnumerationMode: event.target.value as ForEachLoopConfig['adoEnumerationMode'] }))}
              >
                <option value="RowsInFirstTable">Rows in the first table</option>
                <option value="RowsInAllTables">Rows in all tables (ADO.NET DataSet)</option>
                <option value="AllTables">All tables (ADO.NET DataSet)</option>
              </select>
            </label>
          </div>
        </div>}

        {config.enumeratorKind === 'Variable' && <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">From Variable enumerator</div>
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Enumerable Variable</span>
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="Enumerable Variable Name"
              disabled={xmlReadOnly}
              placeholder="User::WorkItems"
              value={config.fromVariableName}
              onChange={event => setConfig(prev => ({ ...prev, fromVariableName: event.target.value }))}
            />
          </label>
        </div>}

        {config.enumeratorKind === 'Nodelist' && <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">XML Nodelist enumerator</div>
          <div className="ssis-ed-grid-2">
            <label className="ssis-ed-field">
              <span className="ssis-ed-label">Source Variable / XML</span>
              <input
                type="text"
                className="ui-field ssis-ed-mono"
                disabled={xmlReadOnly}
                placeholder="User::XmlPayload"
                value={config.nodelistSourceVariable}
                onChange={event => setConfig(prev => ({ ...prev, nodelistSourceVariable: event.target.value }))}
              />
            </label>
            <label className="ssis-ed-field">
              <span className="ssis-ed-label">Outer XPath String</span>
              <input
                type="text"
                className="ui-field ssis-ed-mono"
                disabled={xmlReadOnly}
                placeholder="//Orders/Order"
                value={config.nodelistXPath}
                onChange={event => setConfig(prev => ({ ...prev, nodelistXPath: event.target.value }))}
              />
            </label>
          </div>
        </div>}

        {config.enumeratorKind === 'Item' && <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">Item enumerator</div>
          <p className="ssis-ed-hint">Existing Item Enumerator XML definitions are preserved losslessly on save. Use Variable Mappings to bind columns by index.</p>
        </div>}

        {config.enumeratorKind === 'Custom' && <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">Custom / non-standard enumerator</div>
          <p className="ssis-ed-hint">
            Enumerator <code>{config.creationName || 'Custom'}</code> and its XML configuration are preserved losslessly on save. Switch the Enumerator selector above only if you intend to replace it with a standard enumerator.
          </p>
        </div>}

        <div className="ssis-ed-options-strip" role="group" aria-label="Container options">
          <span className="ssis-ed-options-label">Options</span>
          <label className="ssis-ed-check">
            <input type="checkbox" checked={delayValidation} onChange={event => setDelayValidation(event.target.checked)} />
            <span>DelayValidation</span>
          </label>
          <label className="ssis-ed-check">
            <input type="checkbox" checked={disabled} onChange={event => setDisabled(event.target.checked)} />
            <span>Disabled</span>
          </label>
        </div>
      </div>}

      {tab === 'mappings' && <div className="ssis-ed-stack">
        <div className="ssis-ed-section-head">
          <div>
            <strong>Variable mappings</strong>
            <span className="ssis-ed-hint">Map enumerated values by 0-based index into SSIS variables.</span>
          </div>
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={xmlReadOnly} onClick={addMapping}>
            <Icon name="add" />
            <span>Add Mapping</span>
          </button>
        </div>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table">
            <thead>
              <tr>
                <th>Variable</th>
                <th aria-hidden="true" />
                <th>Index</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {config.variableMappings.length === 0 ? <tr>
                <td colSpan={4} className="ssis-ed-empty-cell">No variable mappings configured.</td>
              </tr> : config.variableMappings.map(row => <tr key={row.id}>
                <td>
                  <VariableNameField
                    {...mappedVariables.fieldOf(row.id)}
                    label="Mapped Variable"
                    listId={variableListId}
                    options={availableVariables}
                    disabled={xmlReadOnly}
                    value={row.variableName}
                    onChange={variableName => updateMapping(row.id, { variableName })}
                  />
                </td>
                <td className="ssis-ed-arrow-cell" aria-hidden="true">
                  <Icon name="arrow-right" />
                </td>
                <td>
                  <input
                    type="text"
                    inputMode="numeric"
                    className="ui-field ssis-ed-mono ssis-ed-num-sm"
                    aria-label="Mapping Index"
                    disabled={xmlReadOnly}
                    value={indexDrafts[row.id] ?? String(row.valueIndex)}
                    onChange={event => {
                      const raw = event.target.value
                      setIndexDrafts(prev => ({ ...prev, [row.id]: raw }))
                      const trimmed = raw.trim()
                      if (trimmed === '') return
                      const parsed = Number.parseInt(trimmed, 10)
                      if (Number.isFinite(parsed) && parsed >= 0) {
                        updateMapping(row.id, { valueIndex: Math.min(512, parsed) })
                      }
                    }}
                    onBlur={() => {
                      const trimmed = (indexDrafts[row.id] ?? '').trim()
                      const parsed = trimmed === '' ? 0 : Number.parseInt(trimmed, 10)
                      const next = Number.isFinite(parsed) && parsed >= 0 ? Math.min(512, parsed) : row.valueIndex
                      if (next !== row.valueIndex) {
                        updateMapping(row.id, { valueIndex: next })
                      }
                      setIndexDrafts(prev => ({ ...prev, [row.id]: String(next) }))
                    }}
                  />
                </td>
                <td className="ssis-ed-actions-cell">
                  <button type="button" className="ui-button icon-button" aria-label="Remove Variable Mapping" disabled={xmlReadOnly} onClick={() => removeMapping(row.id)}>
                    <Icon name="trash" />
                  </button>
                </td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </div>}

      {tab === 'expressions' && <div className="ssis-ed-stack">
        <div className="ssis-ed-section-head">
          <div>
            <strong>Enumerator property expressions (&lt;DTS:ForEachEnumerator&gt;)</strong>
            <span className="ssis-ed-hint">Bind Directory, FileSpec, or enumerator properties dynamically on the Foreach enumerator.</span>
          </div>
          <div className="ssis-ed-row-actions">
            <button type="button" className="ui-button" data-control-variant="secondary" disabled={xmlReadOnly} onClick={() => { void handleOpenEnumFx('Directory') }}>
              <Icon name="ssis-expression" />
              <span>Directory…</span>
            </button>
            <button type="button" className="ui-button" data-control-variant="secondary" disabled={xmlReadOnly} onClick={() => { void handleOpenEnumFx('FileSpec') }}>
              <Icon name="ssis-expression" />
              <span>FileSpec…</span>
            </button>
          </div>
        </div>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table">
            <thead>
              <tr>
                <th>Enumerator Property</th>
                <th>Expression</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {enumExprs.length === 0 ? <tr>
                <td colSpan={3} className="ssis-ed-empty-cell">No enumerator property expressions defined.</td>
              </tr> : enumExprs.map(pe => <tr key={pe.name}>
                <td className="ssis-ed-mono">{pe.name}</td>
                <td className="ssis-ed-mono">{pe.expression}</td>
                <td className="ssis-ed-actions-cell">
                  <div className="ssis-ed-row-actions">
                    <button type="button" className="ssis-ed-fx-btn has-expr" aria-label={`Edit ${pe.name} Enumerator Expression`} title={`Edit ${pe.name} Enumerator Expression`} disabled={xmlReadOnly} onClick={() => { void handleOpenEnumFx(pe.name) }}>
                      <Icon name="ssis-expression" />
                    </button>
                    <button type="button" className="ui-button icon-button" aria-label={`Remove ${pe.name} Enumerator Expression`} disabled={xmlReadOnly} onClick={() => setEnumExprFor(pe.name, '')}>
                      <Icon name="trash" />
                    </button>
                  </div>
                </td>
              </tr>)}
            </tbody>
          </table>
        </div>

        <div className="ssis-ed-section-head">
          <div>
            <strong>Container property expressions (&lt;DTS:Executable&gt;)</strong>
            <span className="ssis-ed-hint">Bind container-level properties such as Disable or Description to dynamic expressions.</span>
          </div>
          <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => { void handleOpenFx('Disable') }}>
            <Icon name="ssis-expression" />
            <span>Edit Disable Expression…</span>
          </button>
        </div>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table">
            <thead>
              <tr>
                <th>Container Property</th>
                <th>Expression</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {propertyExpressions.length === 0 ? <tr>
                <td colSpan={3} className="ssis-ed-empty-cell">No container property expressions defined.</td>
              </tr> : propertyExpressions.map(pe => <tr key={pe.name}>
                <td className="ssis-ed-mono">{pe.name}</td>
                <td className="ssis-ed-mono">{pe.expression}</td>
                <td className="ssis-ed-actions-cell">
                  <div className="ssis-ed-row-actions">
                    <button type="button" className="ssis-ed-fx-btn has-expr" aria-label={`Edit ${pe.name} Expression`} title={`Edit ${pe.name} Expression`} onClick={() => { void handleOpenFx(pe.name) }}>
                      <Icon name="ssis-expression" />
                    </button>
                    <button type="button" className="ui-button icon-button" aria-label={`Remove ${pe.name} Expression`} onClick={() => setExprFor(pe.name, '')}>
                      <Icon name="trash" />
                    </button>
                  </div>
                </td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </div>}
    </div>

    <DialogFooter className="ssis-ed-footer" trailing={<>
      <button type="button" className="ui-button primary" onClick={handleSave}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
    </>} />
  </div>
}
