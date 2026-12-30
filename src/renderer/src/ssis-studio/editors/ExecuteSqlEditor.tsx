// Calm Pro native Execute SQL Task Editor (PR 3C-1).
// Embeds Varia's Monaco T-SQL editor, PR 2C Connection Manager picker & SQL Workbench jump,
// Parameter Mapping & Result Set Mapping grids, and PR 2B Expression Editor `fx` hooks.
import { useId, useMemo, useState } from 'react'
import { connectionByReference, type SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import {
  parseExecuteSqlConfigResult,
  serializeExecuteSqlConfig,
  sqlOleDbDataTypes,
  sqlParameterDirections,
  sqlResultSetModes,
  sqlSourceTypes,
  type ExecuteSqlConfig,
  type ExecuteSqlParameterMapping,
  type ExecuteSqlResultMapping,
  type SqlParameterDirection,
  type SqlResultSetMode,
  type SqlSourceType
} from '../../../../shared/ssis-studio/editor-codecs'
import type { SsisExecutableDto, SsisPropertyExpressionDto } from '../../../../shared/ssis-studio/graph'
import Icon from '../../Icon'
import FieldProblem, { useRequiredExpression } from './FieldProblem'
import MonacoSqlField from './MonacoSqlField'
import type { SsisScriptVariableOption } from './SsisEditorModal'
import VariableNameField, { useMappedVariables, VariableNameList } from './VariableNameField'
import ObjectNameField, { useObjectNameCheck, type SsisNameProblem } from './ObjectNameField'
import DialogFooter from '../../kit/DialogFooter'
import TabLabel from '../../kit/TabLabel'
import { useExpressionOpener, useItemState, useRegisterSsisEditorApply } from './editor-apply-context'

export interface ExecuteSqlEditorProps {
  readonly executable: SsisExecutableDto
  readonly projectId?: string
  readonly packageId: string
  readonly connections: readonly SsisConnectionManagerView[]
  readonly availableVariables?: readonly SsisScriptVariableOption[]
  readonly nameProblem?: SsisNameProblem
  readonly onApply: (updated: SsisExecutableDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
  readonly onOpenInSqlWorkbench?: (conn: SsisConnectionManagerView, initialSql?: string) => Promise<void>
  readonly onOpenWinForms?: () => void
  readonly winFormsDisabledReason?: string
}

type SqlEditorTab = 'general' | 'parameters' | 'resultSet' | 'expressions'

const commonSqlExprProps = [
  'SqlStatementSource',
  'Connection',
  'TimeOut',
  'BypassPrepare',
  'Disable',
  'Description'
] as const

export default function ExecuteSqlEditor({
  executable,
  projectId,
  packageId,
  connections,
  availableVariables,
  nameProblem,
  onApply,
  onCancel,
  onDirtyChange,
  onOpenInSqlWorkbench,
  onOpenWinForms,
  winFormsDisabledReason
}: ExecuteSqlEditorProps) {
  const variableListId = useId()
  const [tab, setTab] = useState<SqlEditorTab>('general')
  const openExpression = useExpressionOpener()
  const [objectName, setObjectName] = useItemState(() => executable.objectName)
  const nameCheck = useObjectNameCheck(objectName, nameProblem, () => setTab('general'))
  const parameterVariables = useMappedVariables(() => setTab('parameters'))
  const resultVariables = useMappedVariables(() => setTab('resultSet'))
  const [description, setDescription] = useItemState(() => executable.description ?? '')
  const [disabled, setDisabled] = useItemState(() => executable.disabled)
  const [delayValidation, setDelayValidation] = useItemState(() => executable.delayValidation)
  const [parseResult] = useItemState(() => parseExecuteSqlConfigResult(executable.objectDataXml))
  const [config, setConfig] = useItemState<ExecuteSqlConfig>(() => parseResult.config)
  // Keep one draft text per SQL Source Type so switching types never copies SQL text into the Variable/FileConnection field.
  const [sourceTexts, setSourceTexts] = useItemState<Readonly<Record<SqlSourceType, string>>>(() => ({
    DirectInput: parseResult.config.sqlSourceType === 'DirectInput' ? parseResult.config.sqlStatementSource : '',
    FileConnection: parseResult.config.sqlSourceType === 'FileConnection' ? parseResult.config.sqlStatementSource : '',
    Variable: parseResult.config.sqlSourceType === 'Variable' ? parseResult.config.sqlStatementSource : ''
  }))
  const [timeOutText, setTimeOutText] = useItemState(() => String(parseResult.config.timeOut))
  const [propertyExpressions, setPropertyExpressions] = useItemState<readonly SsisPropertyExpressionDto[]>(() => executable.propertyExpressions)
  const [workbenchBusy, setWorkbenchBusy] = useState(false)
  const [workbenchError, setWorkbenchError] = useState('')
  const [newExprProp, setNewExprProp] = useState<string>('SqlStatementSource')
  const xmlReadOnly = !parseResult.ok || !!executable.hasProtectedObjectData

  const matchedConnection = useMemo(
    () => connectionByReference(config.connection, connections) ?? undefined,
    [config.connection, connections]
  )

  const exprFor = (propName: string): string =>
    propertyExpressions.find(pe => pe.name.toLowerCase() === propName.toLowerCase())?.expression ?? ''

  const stored = parseResult.config
  const usesReference = config.sqlSourceType !== 'DirectInput'
  // A task that was already stored without a source can still be renamed, disabled and so on.
  const sourceUnchanged = config.sqlSourceType === stored.sqlSourceType && config.sqlStatementSource === stored.sqlStatementSource
  const source = useRequiredExpression<HTMLInputElement>(
    config.sqlStatementSource,
    usesReference && !xmlReadOnly && !sourceUnchanged && !exprFor('SqlStatementSource'),
    config.sqlSourceType === 'Variable' ? 'Enter the variable that holds the SQL statement.' : 'Enter the file connection that holds the SQL statement.'
  )

  const setExprFor = (propName: string, expression: string) => {
    const trimmed = expression.trim()
    onDirtyChange?.(true)
    setPropertyExpressions(prev => {
      const rest = prev.filter(pe => pe.name.toLowerCase() !== propName.toLowerCase())
      return trimmed ? [...rest, { name: propName, expression: trimmed }] : rest
    })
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
    if (res.accepted) {
      setExprFor(propName, res.expression)
    }
  }

  const handleJumpWorkbench = async () => {
    if (!matchedConnection || !onOpenInSqlWorkbench || workbenchBusy) return
    setWorkbenchBusy(true)
    setWorkbenchError('')
    try {
      const initialSql = config.sqlSourceType === 'DirectInput' && config.sqlStatementSource.trim()
        ? config.sqlStatementSource
        : undefined
      await onOpenInSqlWorkbench(matchedConnection, initialSql)
    } catch (err) {
      setWorkbenchError(err instanceof Error ? err.message : 'Could not open connection in SQL Workbench.')
    } finally {
      setWorkbenchBusy(false)
    }
  }

  const addParameterRow = () => {
    if (xmlReadOnly) return
    onDirtyChange?.(true)
    const nextIdx = config.parameterMappings.length
    const row: ExecuteSqlParameterMapping = {
      id: `param-${crypto.randomUUID()}`,
      variableName: '',
      direction: 'Input',
      dataType: '130',
      parameterName: String(nextIdx),
      parameterSize: '-1'
    }
    parameterVariables.add(row.id)
    setConfig(prev => ({ ...prev, parameterMappings: [...prev.parameterMappings, row] }))
  }

  const updateParameterRow = (id: string, patch: Partial<ExecuteSqlParameterMapping>) => {
    if (xmlReadOnly) return
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      parameterMappings: prev.parameterMappings.map(row => row.id === id ? { ...row, ...patch } : row)
    }))
  }

  const removeParameterRow = (id: string) => {
    if (xmlReadOnly) return
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      parameterMappings: prev.parameterMappings.filter(row => row.id !== id)
    }))
  }

  const addResultRow = () => {
    if (xmlReadOnly) return
    onDirtyChange?.(true)
    const nextIdx = config.resultMappings.length
    const row: ExecuteSqlResultMapping = {
      id: `result-${crypto.randomUUID()}`,
      resultName: String(nextIdx),
      variableName: ''
    }
    resultVariables.add(row.id)
    setConfig(prev => ({ ...prev, resultMappings: [...prev.resultMappings, row] }))
  }

  const updateResultRow = (id: string, patch: Partial<ExecuteSqlResultMapping>) => {
    if (xmlReadOnly) return
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      resultMappings: prev.resultMappings.map(row => row.id === id ? { ...row, ...patch } : row)
    }))
  }

  const removeResultRow = (id: string) => {
    if (xmlReadOnly) return
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      resultMappings: prev.resultMappings.filter(row => row.id !== id)
    }))
  }

  const buildUpdated = (): SsisExecutableDto => {
    const serialized = executable.hasProtectedObjectData
      ? undefined
      : (!parseResult.ok ? parseResult.rawXml : serializeExecuteSqlConfig(config))
    return {
      ...executable,
      objectName: objectName.trim() || executable.objectName,
      ...(description ? { description } : { description: undefined }),
      disabled,
      delayValidation,
      propertyExpressions,
      ...(serialized !== undefined ? { objectDataXml: serialized } : {})
    }
  }
  const handleSave = (): boolean => {
    if (nameCheck.refuse()) return false
    if (source.refuse()) {
      setTab('general')
      return false
    }
    if (!xmlReadOnly && (parameterVariables.refuse(config.parameterMappings) || resultVariables.refuse(config.resultMappings))) return false
    onApply(buildUpdated())
    return true
  }
  useRegisterSsisEditorApply(handleSave, buildUpdated)

  return <div className="ssis-ed-shell">
    <VariableNameList id={variableListId} options={availableVariables} />
    <VariableNameList id={`${variableListId}-writable`} options={availableVariables} writable />
    <div className="ssis-ed-tabs" role="tablist" aria-label="Execute SQL Task sections">
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'general'}
        className="page-tab"
        onClick={() => setTab('general')}
      >
        <Icon name="database" />
        <TabLabel text="General & T-SQL" />
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'parameters'}
        className="page-tab"
        onClick={() => setTab('parameters')}
      >
        <Icon name="symbol-parameter" />
        <TabLabel text="Parameter Mapping" />
        {config.parameterMappings.length > 0 && <span className="ssis-ed-badge">{config.parameterMappings.length}</span>}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'resultSet'}
        className="page-tab"
        onClick={() => setTab('resultSet')}
      >
        <Icon name="table" />
        <TabLabel text="Result Set" />
        {config.resultMappings.length > 0 && <span className="ssis-ed-badge">{config.resultMappings.length}</span>}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'expressions'}
        className="page-tab"
        onClick={() => setTab('expressions')}
      >
        <Icon name="ssis-expression" />
        <TabLabel text="Expressions" />
        {propertyExpressions.length > 0 && <span className="ssis-ed-badge">{propertyExpressions.length}</span>}
      </button>
    </div>

    <div className="ssis-ed-body">
      {executable.hasProtectedObjectData && <div className="ssis-ed-banner warn" role="status">
        <Icon name="lock" />
        <span>This task has protected XML ObjectData. Its encrypted payload will be preserved untouched on save.</span>
      </div>}

      {!parseResult.ok && <div className="ssis-ed-banner warn" role="alert">
        <Icon name="warning" />
        <span>Execute SQL XML could not be parsed ({parseResult.error}). SQL settings are read-only and the original &lt;DTS:ObjectData&gt; XML will be preserved untouched on save.</span>
      </div>}

      {workbenchError && <div className="ssis-ed-banner err" role="alert">
        <Icon name="error" />
        <span>{workbenchError}</span>
      </div>}

      {tab === 'general' && <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <ObjectNameField label="Task Name" ariaLabel="Execute SQL Task Name" value={objectName} check={nameCheck} onChange={setObjectName} />
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Description</span>
            <input
              type="text"
              className="ui-field"
              aria-label="Task Description"
              maxLength={4096}
              placeholder="Optional description"
              value={description}
              onChange={event => setDescription(event.target.value)}
            />
          </label>
        </div>

        <div className="ssis-ed-conn-row">
          <label className="ssis-ed-field ssis-ed-grow">
            <span className="ssis-ed-label-row">
              <span className="ssis-ed-label">Connection Manager</span>
              <button
                type="button"
                className={`ssis-ed-fx-btn${exprFor('Connection') ? ' has-expr' : ''}`}
                aria-label="Edit Connection property expression"
                title="Edit Connection property expression"
                onClick={() => { void handleOpenFx('Connection') }}
              >
                <Icon name="ssis-expression" />
              </button>
            </span>
            <select
              className="ui-field"
              aria-label="Connection Manager"
              disabled={xmlReadOnly}
              value={matchedConnection ? (matchedConnection.dtsId || matchedConnection.name) : config.connection}
              onChange={event => setConfig(prev => ({ ...prev, connection: event.target.value }))}
            >
              <option value="">(Select Connection Manager)</option>
              {connections.map(conn => {
                const refValue = conn.dtsId || conn.name
                return <option key={conn.id} value={refValue}>
                  {conn.name} ({conn.scope === 'project' ? 'Project' : 'Package'} · {conn.kind.toUpperCase()})
                </option>
              })}
              {config.connection && !matchedConnection && <option value={config.connection}>{config.connection} (Unresolved)</option>}
            </select>
          </label>

          <button
            type="button"
            className="ui-button ssis-ed-workbench-btn"
            data-control-variant="secondary"
            disabled={!matchedConnection || !matchedConnection.isSqlServerTarget || !onOpenInSqlWorkbench || workbenchBusy}
            title={matchedConnection?.isSqlServerTarget
              ? `Open ${matchedConnection.name} in SQL Workbench`
              : 'Select a SQL Server Connection Manager to jump to SQL Workbench'}
            onClick={() => { void handleJumpWorkbench() }}
          >
            <Icon name="database" />
            <span>Open in SQL Workbench</span>
            <Icon name="arrow-right" />
          </button>
        </div>

        <div className="ssis-ed-grid-3">
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">SQL Source Type</span>
            <select
              className="ui-field"
              aria-label="SQL Source Type"
              disabled={xmlReadOnly}
              value={config.sqlSourceType}
              onChange={event => {
                const nextType = event.target.value as SqlSourceType
                const saved = { ...sourceTexts, [config.sqlSourceType]: config.sqlStatementSource }
                setSourceTexts(saved)
                setConfig(prev => ({
                  ...prev,
                  sqlSourceType: nextType,
                  sqlStatementSource: saved[nextType]
                }))
              }}
            >
              {sqlSourceTypes.map(st => <option key={st} value={st}>{st}</option>)}
            </select>
          </label>

          <label className="ssis-ed-field">
            <span className="ssis-ed-label">ResultSet</span>
            <select
              className="ui-field"
              aria-label="ResultSet Mode"
              disabled={xmlReadOnly}
              value={config.resultSet}
              onChange={event => setConfig(prev => ({ ...prev, resultSet: event.target.value as SqlResultSetMode }))}
            >
              {sqlResultSetModes.map(mode => <option key={mode} value={mode}>{mode}</option>)}
            </select>
          </label>

          <label className="ssis-ed-field">
            <span className="ssis-ed-label-row">
              <span className="ssis-ed-label">TimeOut (sec)</span>
              <button
                type="button"
                className={`ssis-ed-fx-btn${exprFor('TimeOut') ? ' has-expr' : ''}`}
                aria-label="Edit TimeOut property expression"
                title="Edit TimeOut property expression"
                onClick={() => { void handleOpenFx('TimeOut') }}
              >
                <Icon name="ssis-expression" />
              </button>
            </span>
            <input
              type="text"
              inputMode="numeric"
              className="ui-field"
              aria-label="Command Timeout Seconds"
              disabled={xmlReadOnly}
              value={timeOutText}
              onChange={event => {
                const raw = event.target.value
                setTimeOutText(raw)
                const trimmed = raw.trim()
                if (trimmed === '') return
                const parsed = Number.parseInt(trimmed, 10)
                if (Number.isFinite(parsed) && parsed >= 0) {
                  setConfig(prev => ({ ...prev, timeOut: Math.min(86400, parsed) }))
                }
              }}
              onBlur={() => {
                const trimmed = timeOutText.trim()
                const parsed = trimmed === '' ? 0 : Number.parseInt(trimmed, 10)
                const next = Number.isFinite(parsed) && parsed >= 0 ? Math.min(86400, parsed) : config.timeOut
                setConfig(prev => ({ ...prev, timeOut: next }))
                setTimeOutText(String(next))
              }}
            />
          </label>
        </div>

        <div className="ssis-ed-options-strip" role="group" aria-label="Execution options">
          <span className="ssis-ed-options-label">Options</span>
          <label className="ssis-ed-check">
            <input
              type="checkbox"
              disabled={xmlReadOnly}
              checked={config.bypassPrepare}
              onChange={event => setConfig(prev => ({ ...prev, bypassPrepare: event.target.checked }))}
            />
            <span>BypassPrepare</span>
          </label>
          <label className="ssis-ed-check">
            <input
              type="checkbox"
              checked={delayValidation}
              onChange={event => setDelayValidation(event.target.checked)}
            />
            <span>DelayValidation</span>
          </label>
          <label className="ssis-ed-check">
            <input
              type="checkbox"
              checked={disabled}
              onChange={event => setDisabled(event.target.checked)}
            />
            <span>Disabled</span>
          </label>
        </div>

        <div className={`ssis-ed-field${config.sqlSourceType === 'DirectInput' ? ' ssis-ed-field-grow ssis-ed-sql-field' : ''}`}>
          <div className="ssis-ed-label-row">
            <span className="ssis-ed-label">
              {config.sqlSourceType === 'DirectInput'
                ? 'SQL Statement (T-SQL)'
                : config.sqlSourceType === 'FileConnection'
                  ? 'File Connection Reference'
                  : 'Source Variable (e.g. User::SqlQuery)'}
            </span>
            <button
              type="button"
              className={`ssis-ed-fx-btn${exprFor('SqlStatementSource') ? ' has-expr' : ''}`}
              title="Edit SqlStatementSource expression via SSIS Expression Editor"
              onClick={() => { void handleOpenFx('SqlStatementSource') }}
            >
              <Icon name="ssis-expression" />
              <span>{exprFor('SqlStatementSource') ? 'Expression Active' : 'Expression'}</span>
            </button>
          </div>

          {config.sqlSourceType === 'DirectInput' ? <MonacoSqlField
            ariaLabel="Execute SQL T-SQL Statement"
            value={config.sqlStatementSource}
            readOnly={xmlReadOnly}
            connection={matchedConnection}
            connectionName={matchedConnection?.name || config.connection || undefined}
            onChange={sql => {
              if (xmlReadOnly) return
              onDirtyChange?.(true)
              setSourceTexts(prev => ({ ...prev, DirectInput: sql }))
              setConfig(prev => ({ ...prev, sqlStatementSource: sql }))
            }}
          /> : <div className="ssis-ed-field ssis-ed-checked-field"><input
            ref={source.fieldRef}
            type="text"
            className="ui-field ssis-ed-mono"
            aria-label="SQL Statement Source"
            aria-invalid={source.problem ? true : undefined}
            aria-describedby={source.problem ? source.errorId : undefined}
            disabled={xmlReadOnly}
            placeholder={config.sqlSourceType === 'Variable' ? 'User::DynamicSql' : 'SqlScriptFileConnection'}
            value={config.sqlStatementSource}
            onChange={event => {
              const value = event.target.value
              const activeType = config.sqlSourceType
              setSourceTexts(prev => ({ ...prev, [activeType]: value }))
              setConfig(prev => ({ ...prev, sqlStatementSource: value }))
            }}
          />
          {source.problem && <FieldProblem id={source.errorId} text={source.problem} refused={source.refused} />}
          </div>}
        </div>
      </div>}

      {tab === 'parameters' && <div className="ssis-ed-stack">
        <div className="ssis-ed-section-head">
          <div>
            <strong>Parameter Mappings</strong>
            <span className="ssis-ed-hint">Bind SSIS variables to positional (?) or named (@Param) query parameters.</span>
          </div>
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={xmlReadOnly} onClick={addParameterRow}>
            <Icon name="add" />
            <span>Add Parameter</span>
          </button>
        </div>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table">
            <thead>
              <tr>
                <th>Variable Name</th>
                <th>Direction</th>
                <th>Data Type</th>
                <th>Parameter Name</th>
                <th>Size</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {config.parameterMappings.length === 0 ? <tr>
                <td colSpan={6} className="ssis-ed-empty-cell">No parameter mappings configured. Click Add Parameter to bind a variable.</td>
              </tr> : config.parameterMappings.map(row => <tr key={row.id}>
                <td>
                  <VariableNameField
                    {...parameterVariables.fieldOf(row.id)}
                    label="Parameter variable name"
                    listId={row.direction === 'Input' ? variableListId : `${variableListId}-writable`}
                    options={availableVariables}
                    disabled={xmlReadOnly}
                    value={row.variableName}
                    onChange={variableName => updateParameterRow(row.id, { variableName })}
                  />
                </td>
                <td>
                  <select
                    className="ui-field ssis-ed-dir-select"
                    aria-label="Parameter direction"
                    disabled={xmlReadOnly}
                    value={row.direction}
                    onChange={event => updateParameterRow(row.id, { direction: event.target.value as SqlParameterDirection })}
                  >
                    {sqlParameterDirections.map(dir => <option key={dir} value={dir}>{dir}</option>)}
                  </select>
                </td>
                <td>
                  <select
                    className="ui-field ssis-ed-type-select"
                    aria-label="Parameter data type"
                    disabled={xmlReadOnly}
                    value={row.dataType}
                    onChange={event => updateParameterRow(row.id, { dataType: event.target.value })}
                  >
                    {sqlOleDbDataTypes.map(dt => <option key={dt.code} value={dt.code}>{dt.label}</option>)}
                    {!sqlOleDbDataTypes.some(dt => dt.code === row.dataType) && <option value={row.dataType}>Type {row.dataType}</option>}
                  </select>
                </td>
                <td>
                  <input
                    type="text"
                    className="ui-field ssis-ed-mono"
                    aria-label="Parameter ordinal or name"
                    disabled={xmlReadOnly}
                    value={row.parameterName}
                    onChange={event => updateParameterRow(row.id, { parameterName: event.target.value })}
                  />
                </td>
                <td>
                  <input
                    type="text"
                    className="ui-field ssis-ed-mono ssis-ed-num-sm"
                    aria-label="Parameter size"
                    disabled={xmlReadOnly}
                    value={row.parameterSize}
                    onChange={event => updateParameterRow(row.id, { parameterSize: event.target.value })}
                  />
                </td>
                <td className="ssis-ed-actions-cell">
                  <button
                    type="button"
                    className="ui-button icon-button"
                    aria-label="Remove parameter mapping"
                    disabled={xmlReadOnly}
                    onClick={() => removeParameterRow(row.id)}
                  >
                    <Icon name="trash" />
                  </button>
                </td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </div>}

      {tab === 'resultSet' && <div className="ssis-ed-stack">
        <div className="ssis-ed-section-head">
          <div>
            <strong>Result Set Mappings</strong>
            <span className="ssis-ed-hint">
              {config.resultSet === 'None'
                ? 'Set ResultSet mode to SingleRow, FullResultSet, or XML on the General tab to populate variables.'
                : `Active ResultSet mode: ${config.resultSet}. Map column names or 0-based ordinals to package variables.`}
            </span>
          </div>
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={xmlReadOnly} onClick={addResultRow}>
            <Icon name="add" />
            <span>Add Result Mapping</span>
          </button>
        </div>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table">
            <thead>
              <tr>
                <th>Result Name / Ordinal</th>
                <th aria-hidden="true" />
                <th>Target SSIS Variable</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {config.resultMappings.length === 0 ? <tr>
                <td colSpan={4} className="ssis-ed-empty-cell">No result set bindings configured.</td>
              </tr> : config.resultMappings.map(row => <tr key={row.id}>
                <td>
                  <input
                    type="text"
                    className="ui-field ssis-ed-mono"
                    aria-label="Result name"
                    disabled={xmlReadOnly}
                    value={row.resultName}
                    onChange={event => updateResultRow(row.id, { resultName: event.target.value })}
                  />
                </td>
                <td className="ssis-ed-arrow-cell" aria-hidden="true">
                  <Icon name="arrow-right" />
                </td>
                <td>
                  <VariableNameField
                    {...resultVariables.fieldOf(row.id)}
                    label="Result target variable"
                    listId={`${variableListId}-writable`}
                    options={availableVariables}
                    disabled={xmlReadOnly}
                    value={row.variableName}
                    onChange={variableName => updateResultRow(row.id, { variableName })}
                  />
                </td>
                <td className="ssis-ed-actions-cell">
                  <button
                    type="button"
                    className="ui-button icon-button"
                    aria-label="Remove result mapping"
                    disabled={xmlReadOnly}
                    onClick={() => removeResultRow(row.id)}
                  >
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
            <strong>Property Expressions (&lt;DTS:PropertyExpression&gt;)</strong>
            <span className="ssis-ed-hint">Dynamically override task properties at runtime via SSIS expressions.</span>
          </div>
          <div className="ssis-ed-inline-add">
            <select
              className="ui-field"
              aria-label="Property to add expression for"
              data-ssis-non-dirty="true"
              value={newExprProp}
              onChange={event => setNewExprProp(event.target.value)}
            >
              {commonSqlExprProps.map(prop => <option key={prop} value={prop}>{prop}</option>)}
            </select>
            <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => { void handleOpenFx(newExprProp) }}>
              <Icon name="ssis-expression" />
              <span>Edit Expression…</span>
            </button>
          </div>
        </div>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table">
            <thead>
              <tr>
                <th>Property</th>
                <th>SSIS Expression</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {propertyExpressions.length === 0 ? <tr>
                <td colSpan={3} className="ssis-ed-empty-cell">No property expressions defined on this Execute SQL Task.</td>
              </tr> : propertyExpressions.map(pe => <tr key={pe.name}>
                <td className="ssis-ed-mono">{pe.name}</td>
                <td className="ssis-ed-mono">{pe.expression}</td>
                <td className="ssis-ed-actions-cell">
                  <div className="ssis-ed-row-actions">
                    <button type="button" className="ssis-ed-fx-btn has-expr" aria-label={`Edit ${pe.name} expression`} title={`Edit ${pe.name} expression`} onClick={() => { void handleOpenFx(pe.name) }}>
                      <Icon name="ssis-expression" />
                    </button>
                    <button
                      type="button"
                      className="ui-button icon-button"
                      aria-label={`Remove ${pe.name} expression`}
                      onClick={() => setExprFor(pe.name, '')}
                    >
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

    <DialogFooter className="ssis-ed-footer" wrap>
      {onOpenWinForms && <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        disabled={!!winFormsDisabledReason}
        title={winFormsDisabledReason ?? 'Open the Windows SSIS editor (IDtsTaskUI)'}
        onClick={onOpenWinForms}
      >
        <Icon name="ssis-host" />
        <span>Open Windows SSIS Editor…</span>
      </button>}
      <span className="dialog-footer-spacer" />
      <button type="button" className="ui-button primary" onClick={handleSave}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
    </DialogFooter>
  </div>
}
