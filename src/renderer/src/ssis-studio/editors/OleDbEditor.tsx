// Calm Pro native OLE DB Source & OLE DB Destination Editor (PR 3C-1).
// Source: Connection Manager, Access Mode (OpenRowset/OpenRowsetFromVariable/SqlCommand/SqlCommandFromVariable), Monaco T-SQL, Output Columns preview.
// Destination: Connection Manager, Access Mode (OpenRowset/FastLoad), Fast Load flags, Input -> External Column Mapping grid.
import { useMemo, useState } from 'react'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import {
  applyOleDbDestinationConfig,
  applyOleDbSourceConfig,
  destinationColumnReferences,
  isCanonicalLineageId,
  oleDbDestAccessModes,
  oleDbSourceAccessModes,
  parseOleDbDestinationConfig,
  parseOleDbSourceConfig,
  type DestinationColumnMapping,
  type OleDbDestAccessMode,
  type OleDbDestinationConfig,
  type OleDbDestinationTarget,
  type OleDbSourceAccessMode,
  type OleDbSourceConfig
} from '../../../../shared/ssis-studio/editor-codecs'
import Icon from '../../Icon'
import MonacoSqlField from './MonacoSqlField'
import DfConnectionSelect, { findDfConnection } from './DfConnectionSelect'
import ObjectNameField, { useObjectNameCheck, type SsisNameProblem } from './ObjectNameField'
import DialogFooter from '../../kit/DialogFooter'
import TabLabel from '../../kit/TabLabel'
import { useItemState, useRegisterSsisEditorApply } from './editor-apply-context'

export interface OleDbEditorProps {
  readonly component: SsisDataFlowComponentDto
  readonly destinationTarget?: OleDbDestinationTarget
  readonly upstreamColumns: readonly SsisDataFlowColumnDto[]
  readonly connections: readonly SsisConnectionManagerView[]
  readonly nameProblem?: SsisNameProblem
  readonly onApply: (updated: SsisDataFlowComponentDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
}

export default function OleDbEditor(props: OleDbEditorProps) {
  if (props.component.kind === 'OleDbDestination' || props.component.role === 'Destination') {
    return <OleDbDestinationForm {...props} />
  }
  return <OleDbSourceForm {...props} />
}

function OleDbSourceForm({ component, connections, nameProblem, onApply, onCancel, onDirtyChange }: OleDbEditorProps) {
  const [tab, setTab] = useState<'connection' | 'columns'>('connection')
  const [config, setConfig] = useItemState<OleDbSourceConfig>(() => parseOleDbSourceConfig(component))
  const stored = useMemo(() => parseOleDbSourceConfig(component), [component])
  const nameCheck = useObjectNameCheck(config.name, nameProblem, () => setTab('connection'))
  const [timeoutText, setTimeoutText] = useItemState(() => String(parseOleDbSourceConfig(component).commandTimeout))
  const buildUpdated = () => applyOleDbSourceConfig(component, config)
  const handleSave = (): boolean => {
    if (nameCheck.refuse()) return false
    onApply(buildUpdated())
    return true
  }
  useRegisterSsisEditorApply(handleSave, buildUpdated)

  const pickerConns = connections.filter(c => c.kind === 'oledb' || c.kind === 'custom')

  const matchedConnection = useMemo(() => findDfConnection(config, connections), [config, connections])

  return <div className="ssis-ed-shell">
    <div className="ssis-ed-tabs" role="tablist" aria-label="OLE DB Source sections">
      <button type="button" role="tab" aria-selected={tab === 'connection'} className="page-tab" onClick={() => setTab('connection')}>
        <Icon name="database" />
        <TabLabel text="Connection & Query" />
      </button>
      <button type="button" role="tab" aria-selected={tab === 'columns'} className="page-tab" onClick={() => setTab('columns')}>
        <Icon name="table" />
        <TabLabel text="Output Columns" />
        <span className="ssis-ed-badge">{config.outputColumns.length}</span>
      </button>
    </div>

    <div className="ssis-ed-body">
      {tab === 'connection' && <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <ObjectNameField label="Source Name" ariaLabel="OLE DB Source Name" value={config.name} check={nameCheck} onChange={name => setConfig(prev => ({ ...prev, name }))} />
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">OLE DB Connection Manager</span>
            <DfConnectionSelect
              ariaLabel="OLE DB Source Connection Manager"
              emptyText={pickerConns.length > 0 ? '(Select Connection Manager)' : '(No OLE DB connection managers)'}
              connections={connections}
              offered={pickerConns}
              stored={stored}
              value={config}
              onChange={next => setConfig(prev => ({ ...prev, ...next }))}
            />
          </label>
        </div>

        <div className="ssis-ed-grid-2">
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Data Access Mode</span>
            <select
              className="ui-field"
              aria-label="OLE DB Source Access Mode"
              value={config.accessMode}
              onChange={e => setConfig(prev => ({ ...prev, accessMode: e.target.value as OleDbSourceAccessMode }))}
            >
              {oleDbSourceAccessModes.map(mode => <option key={mode} value={mode}>{mode}</option>)}
            </select>
          </label>
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Command Timeout (sec)</span>
            <input
              type="text"
              inputMode="numeric"
              className="ui-field"
              aria-label="OLE DB Source Timeout"
              value={timeoutText}
              onChange={e => {
                const raw = e.target.value
                setTimeoutText(raw)
                const trimmed = raw.trim()
                if (trimmed === '') return
                const n = Number.parseInt(trimmed, 10)
                if (Number.isFinite(n) && n >= 0) {
                  setConfig(prev => ({ ...prev, commandTimeout: Math.min(86400, n) }))
                }
              }}
              onBlur={() => {
                const trimmed = timeoutText.trim()
                const n = trimmed === '' ? 0 : Number.parseInt(trimmed, 10)
                const next = Number.isFinite(n) && n >= 0 ? Math.min(86400, n) : config.commandTimeout
                setConfig(prev => ({ ...prev, commandTimeout: next }))
                setTimeoutText(String(next))
              }}
            />
          </label>
        </div>

        {config.accessMode === 'OpenRowset' && <label className="ssis-ed-field">
          <span className="ssis-ed-label">Table or View (OpenRowset)</span>
          <input
            type="text"
            className="ui-field ssis-ed-mono"
            placeholder="[dbo].[SalesOrders]"
            value={config.openRowset}
            onChange={e => setConfig(prev => ({ ...prev, openRowset: e.target.value }))}
          />
        </label>}

        {config.accessMode === 'OpenRowsetFromVariable' && <label className="ssis-ed-field">
          <span className="ssis-ed-label">Table Name Variable (OpenRowsetVariable)</span>
          <input
            type="text"
            className="ui-field ssis-ed-mono"
            placeholder="User::SourceTable"
            value={config.openRowsetVariable}
            onChange={e => setConfig(prev => ({ ...prev, openRowsetVariable: e.target.value }))}
          />
        </label>}

        {config.accessMode === 'SqlCommand' && <div className="ssis-ed-field ssis-ed-field-grow ssis-ed-sql-field">
          <span className="ssis-ed-label">SQL Command (T-SQL)</span>
          <MonacoSqlField
            ariaLabel="OLE DB Source SQL Command"
            value={config.sqlCommand}
            connection={matchedConnection}
            connectionName={matchedConnection?.name || config.connectionManagerRef || undefined}
            onChange={sql => {
              onDirtyChange?.(true)
              setConfig(prev => ({ ...prev, sqlCommand: sql }))
            }}
          />
        </div>}

        {config.accessMode === 'SqlCommandFromVariable' && <label className="ssis-ed-field">
          <span className="ssis-ed-label">SQL Command Variable</span>
          <input
            type="text"
            className="ui-field ssis-ed-mono"
            aria-label="SQL Command Variable"
            placeholder="User::SourceQuery"
            value={config.sqlCommandVariable}
            onChange={e => setConfig(prev => ({ ...prev, sqlCommandVariable: e.target.value }))}
          />
        </label>}
      </div>}

      {tab === 'columns' && <div className="ssis-ed-stack">
        <div className="ssis-ed-section-head">
          <div>
            <strong>Output columns preview</strong>
            <span className="ssis-ed-hint">Use Refresh Metadata on the Data Flow toolbar to discover live SQL Server columns.</span>
          </div>
        </div>
        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table">
            <thead>
              <tr>
                <th>Column Name</th>
                <th>Data Type</th>
                <th>Length</th>
                <th>Precision / Scale</th>
                <th>Lineage ID</th>
              </tr>
            </thead>
            <tbody>
              {config.outputColumns.length === 0 ? <tr>
                <td colSpan={5} className="ssis-ed-empty-cell">No output columns cached yet.</td>
              </tr> : config.outputColumns.map((col, idx) => <tr key={col.lineageId || `${col.name}-${idx}`}>
                <td className="ssis-ed-mono">{col.name}</td>
                <td className="ssis-ed-mono">{col.dataType ?? 'unknown'}</td>
                <td className="ssis-ed-mono">{col.length ?? '—'}</td>
                <td className="ssis-ed-mono">{col.precision !== undefined ? `${col.precision},${col.scale ?? 0}` : '—'}</td>
                <td className="ssis-ed-mono ssis-ed-muted">{col.lineageId ?? '—'}</td>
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

// Keep ambiguous names out of automatic mappings, including duplicate inputs after a merge.
function uniqueColumns<T extends { readonly name: string }>(columns: readonly T[], fold: boolean): Map<string, T | undefined> {
  const names = new Map<string, T | undefined>()
  for (const column of columns) {
    const key = fold ? column.name.toLowerCase() : column.name
    names.set(key, names.has(key) ? undefined : column)
  }
  return names
}

function OleDbDestinationForm({ component, destinationTarget, upstreamColumns, connections, nameProblem, onApply, onCancel, onDirtyChange }: OleDbEditorProps) {
  const [tab, setTab] = useState<'connection' | 'mappings'>('connection')
  const [config, setConfig] = useItemState<OleDbDestinationConfig>(() => parseOleDbDestinationConfig(component))
  const stored = useMemo(() => parseOleDbDestinationConfig(component), [component])
  const nameCheck = useObjectNameCheck(config.name, nameProblem, () => setTab('connection'))
  const [commitSizeText, setCommitSizeText] = useItemState(() => String(parseOleDbDestinationConfig(component).fastLoadMaxInsertCommitSize))
  const buildUpdated = () => applyOleDbDestinationConfig(component, config)
  const handleSave = (): boolean => {
    if (nameCheck.refuse()) return false
    onApply(buildUpdated())
    return true
  }
  useRegisterSsisEditorApply(handleSave, buildUpdated)

  const pickerConns = connections.filter(c => c.kind === 'oledb' || c.kind === 'custom')

  const matchedConnection = useMemo(() => findDfConnection(config, connections), [config, connections])

  const isFastLoadMode = config.accessMode === 'FastLoad' || config.accessMode === 'OpenRowsetFromVariableFastLoad'
  const isVariableMode = config.accessMode === 'OpenRowsetFromVariable' || config.accessMode === 'OpenRowsetFromVariableFastLoad'

  const target = destinationTarget ?? stored
  const targetChanged = (config.connectionManagerRef || config.connectionManagerId) !== (target.connectionManagerRef || target.connectionManagerId)
    || config.accessMode !== target.accessMode || config.openRowset !== target.openRowset
    || config.openRowsetVariable !== target.openRowsetVariable || config.sqlCommand !== target.sqlCommand
  const [autoMapped, setAutoMapped] = useItemState<number | undefined>(() => undefined)

  const addMapping = () => {
    setAutoMapped(undefined)
    onDirtyChange?.(true)
    const col = upstreamColumns[config.mappings.length] ?? upstreamColumns[0]
    const next: DestinationColumnMapping = {
      id: `od-map-${crypto.randomUUID()}`,
      inputColumnLineageId: col?.lineageId ?? '',
      inputColumnName: col?.name ?? 'Column1',
      externalColumnId: '',
      externalColumnName: col?.name ?? 'Column1'
    }
    setConfig(prev => ({ ...prev, mappings: [...prev.mappings, next] }))
  }

  const autoMapByName = () => {
    const inputs = uniqueColumns(upstreamColumns, false)
    const targets = uniqueColumns(config.externalColumns, false)
    const foldedInputs = uniqueColumns(upstreamColumns, true)
    const foldedTargets = uniqueColumns(config.externalColumns, true)
    const references = destinationColumnReferences(config.externalColumns)
    const mapped: DestinationColumnMapping[] = []
    for (const col of upstreamColumns) {
      if (!inputs.get(col.name)) continue
      const key = col.name.toLowerCase()
      const ext = targets.get(col.name) ?? (foldedInputs.get(key) ? foldedTargets.get(key) : undefined)
      if (!ext) continue
      const externalColumnId = ext.refId || ext.id || ''
      if (externalColumnId && references.unambiguous(externalColumnId) !== ext) continue
      mapped.push({
        id: `od-auto-${mapped.length}`,
        inputColumnLineageId: col.lineageId,
        inputColumnName: col.name,
        externalColumnId,
        externalColumnName: ext.name
      })
    }
    setAutoMapped(mapped.length)
    if (!mapped.length) return
    onDirtyChange?.(true)
    setConfig(prev => ({ ...prev, mappings: mapped }))
  }

  const updateMapping = (id: string, patch: Partial<DestinationColumnMapping>) => {
    setAutoMapped(undefined)
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      mappings: prev.mappings.map(m => m.id === id ? { ...m, ...patch } : m)
    }))
  }

  const removeMapping = (id: string) => {
    setAutoMapped(undefined)
    onDirtyChange?.(true)
    setConfig(prev => ({ ...prev, mappings: prev.mappings.filter(m => m.id !== id) }))
  }

  return <div className="ssis-ed-shell">
    <div className="ssis-ed-tabs" role="tablist" aria-label="OLE DB Destination sections">
      <button type="button" role="tab" aria-selected={tab === 'connection'} className="page-tab" onClick={() => setTab('connection')}>
        <Icon name="database" />
        <TabLabel text="Connection & Fast Load" />
      </button>
      <button type="button" role="tab" aria-selected={tab === 'mappings'} className="page-tab" onClick={() => setTab('mappings')}>
        <Icon name="arrow-swap" />
        <TabLabel text="Column Mappings" />
        <span className="ssis-ed-badge">{config.mappings.length}</span>
      </button>
    </div>

    <div className="ssis-ed-body">
      {tab === 'connection' && <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <ObjectNameField label="Destination Name" ariaLabel="OLE DB Destination Name" value={config.name} check={nameCheck} onChange={name => setConfig(prev => ({ ...prev, name }))} />
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">OLE DB Connection Manager</span>
            <DfConnectionSelect
              ariaLabel="OLE DB Destination Connection Manager"
              emptyText={pickerConns.length > 0 ? '(Select Connection Manager)' : '(No OLE DB connection managers)'}
              connections={connections}
              offered={pickerConns}
              stored={stored}
              value={config}
              onChange={next => setConfig(prev => ({ ...prev, ...next }))}
            />
          </label>
        </div>

        <div className="ssis-ed-grid-2">
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Data Access Mode</span>
            <select
              className="ui-field"
              aria-label="OLE DB Destination Access Mode"
              value={config.accessMode}
              onChange={e => setConfig(prev => ({ ...prev, accessMode: e.target.value as OleDbDestAccessMode }))}
            >
              {oleDbDestAccessModes.map(m => <option key={m} value={m}>
                {m === 'FastLoad'
                  ? 'Table or view — Fast Load'
                  : m === 'OpenRowset'
                    ? 'Table or view (OpenRowset)'
                    : m === 'OpenRowsetFromVariable'
                      ? 'Table name or view name variable'
                      : m === 'OpenRowsetFromVariableFastLoad'
                        ? 'Table name or view name variable — Fast Load'
                        : 'SQL command'}
              </option>)}
            </select>
          </label>
          {isVariableMode ? <label className="ssis-ed-field">
            <span className="ssis-ed-label">Target Table Variable (OpenRowsetVariable)</span>
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              placeholder="User::TargetTable"
              value={config.openRowsetVariable ?? ''}
              onChange={e => setConfig(prev => ({ ...prev, openRowsetVariable: e.target.value }))}
            />
          </label> : config.accessMode !== 'SqlCommand' ? <label className="ssis-ed-field">
            <span className="ssis-ed-label">Target Table or View (OpenRowset)</span>
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              placeholder="[dw].[FactSales]"
              value={config.openRowset}
              onChange={e => setConfig(prev => ({ ...prev, openRowset: e.target.value }))}
            />
          </label> : <div />}
        </div>

        {config.accessMode === 'SqlCommand' && <div className="ssis-ed-field ssis-ed-field-grow ssis-ed-sql-field">
          <span className="ssis-ed-label">SQL Command (T-SQL)</span>
          <MonacoSqlField
            ariaLabel="OLE DB Destination SQL Command"
            value={config.sqlCommand ?? ''}
            connection={matchedConnection}
            connectionName={matchedConnection?.name || config.connectionManagerRef || undefined}
            onChange={sql => {
              onDirtyChange?.(true)
              setConfig(prev => ({ ...prev, sqlCommand: sql }))
            }}
          />
        </div>}

        {isFastLoadMode && <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">Fast load options</div>
          <div className="ssis-ed-checks-row">
            <label className="ssis-ed-check">
              <input type="checkbox" checked={config.fastLoadKeepIdentity} onChange={e => setConfig(prev => ({ ...prev, fastLoadKeepIdentity: e.target.checked }))} />
              <span>Keep identity</span>
            </label>
            <label className="ssis-ed-check">
              <input type="checkbox" checked={config.fastLoadKeepNulls} onChange={e => setConfig(prev => ({ ...prev, fastLoadKeepNulls: e.target.checked }))} />
              <span>Keep nulls</span>
            </label>
            <label className="ssis-ed-check">
              <input type="checkbox" checked={config.fastLoadTableLock} onChange={e => setConfig(prev => ({ ...prev, fastLoadTableLock: e.target.checked }))} />
              <span>Table lock (TABLOCK)</span>
            </label>
            <label className="ssis-ed-check">
              <input type="checkbox" checked={config.fastLoadCheckConstraints} onChange={e => setConfig(prev => ({ ...prev, fastLoadCheckConstraints: e.target.checked }))} />
              <span>Check constraints</span>
            </label>
          </div>

          <div className="ssis-ed-grid-2">
            <label className="ssis-ed-field">
              <span className="ssis-ed-label">Rows per Batch</span>
              <input
                type="text"
                inputMode="numeric"
                className="ui-field ssis-ed-mono"
                aria-label="Rows per Batch"
                placeholder="(default)"
                value={config.fastLoadRowsPerBatch}
                onChange={e => setConfig(prev => ({ ...prev, fastLoadRowsPerBatch: e.target.value }))}
              />
            </label>
            <label className="ssis-ed-field">
              <span className="ssis-ed-label">Maximum Insert Commit Size</span>
              <input
                type="text"
                inputMode="numeric"
                className="ui-field ssis-ed-mono"
                aria-label="Maximum Insert Commit Size"
                value={commitSizeText}
                onChange={e => {
                  const raw = e.target.value
                  setCommitSizeText(raw)
                  const trimmed = raw.trim()
                  if (trimmed === '') return
                  const n = Number.parseInt(trimmed, 10)
                  if (Number.isFinite(n) && n >= 0) {
                    setConfig(prev => ({ ...prev, fastLoadMaxInsertCommitSize: n }))
                  }
                }}
                onBlur={() => {
                  const trimmed = commitSizeText.trim()
                  const n = trimmed === '' ? 2147483647 : Number.parseInt(trimmed, 10)
                  const next = Number.isFinite(n) && n >= 0 ? n : config.fastLoadMaxInsertCommitSize
                  setConfig(prev => ({ ...prev, fastLoadMaxInsertCommitSize: next }))
                  setCommitSizeText(String(next))
                }}
              />
            </label>
          </div>
        </div>}
      </div>}

      {tab === 'mappings' && <div className="ssis-ed-stack">
        <div className="ssis-ed-section-head">
          <div>
            <strong>Input to destination column mappings</strong>
            <span role="status" className="ssis-ed-hint">
              {targetChanged
                ? 'The destination changed. Check the table and map columns manually.'
                : autoMapped === undefined
                  ? 'Map inputs to saved destination columns.'
                  : `Mapped ${autoMapped} of ${upstreamColumns.length} inputs.${autoMapped ? '' : ' No mappings changed.'}`}
            </span>
          </div>
          <div className="ssis-ed-row-actions">
            {upstreamColumns.length > 0 && <button type="button" className="ui-button" data-control-variant="secondary" disabled={targetChanged} onClick={autoMapByName}>
              <Icon name="sync" />
              <span>Auto-Map by Name</span>
            </button>}
            <button type="button" className="ui-button" data-control-variant="secondary" onClick={addMapping}>
              <Icon name="add" />
              <span>Add Mapping</span>
            </button>
          </div>
        </div>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table">
            <thead>
              <tr>
                <th>Input Column</th>
                <th aria-hidden="true" />
                <th>Destination External Column</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {config.mappings.length === 0 ? <tr>
                <td colSpan={4} className="ssis-ed-empty-cell">No column mappings configured.</td>
              </tr> : config.mappings.map(m => <tr key={m.id}>
                <td>
                  {upstreamColumns.length > 0 ? (() => {
                    const mapVal = m.inputColumnLineageId || m.inputColumnName
                    return <select
                      className="ui-field ssis-ed-mono"
                      aria-label="Source Input Column"
                      value={mapVal}
                      onChange={e => {
                        const col = upstreamColumns.find(c => c.lineageId === e.target.value)
                        updateMapping(m.id, {
                          inputColumnLineageId: col?.lineageId ?? e.target.value,
                          inputColumnName: col?.name ?? e.target.value
                        })
                      }}
                    >
                      {upstreamColumns.map(c => <option key={c.lineageId} value={c.lineageId}>{c.name} ({c.formattedType})</option>)}
                      {!upstreamColumns.some(c => c.lineageId === mapVal) && (
                        <option value={mapVal}>{m.inputColumnName || mapVal}</option>
                      )}
                    </select>
                  })() : <input
                    type="text"
                    className="ui-field ssis-ed-mono"
                    aria-label="Source Input Column"
                    title={isCanonicalLineageId(m.inputColumnLineageId, m.inputColumnName) ? `Preserved lineage ID: ${m.inputColumnLineageId}` : undefined}
                    value={m.inputColumnName}
                    onChange={e => {
                      const nextName = e.target.value
                      const keepLineage = isCanonicalLineageId(m.inputColumnLineageId, m.inputColumnName)
                      updateMapping(m.id, keepLineage
                        ? { inputColumnName: nextName }
                        : { inputColumnName: nextName, inputColumnLineageId: nextName })
                    }}
                  />}
                </td>
                <td className="ssis-ed-arrow-cell" aria-hidden="true">
                  <Icon name="arrow-right" />
                </td>
                <td>
                  <input
                    type="text"
                    className="ui-field ssis-ed-mono"
                    aria-label="Destination External Column"
                    value={m.externalColumnName}
                    onChange={e => updateMapping(m.id, { externalColumnName: e.target.value, externalColumnId: '' })}
                  />
                </td>
                <td className="ssis-ed-actions-cell">
                  <button type="button" className="ui-button icon-button" aria-label="Remove Column Mapping" onClick={() => removeMapping(m.id)}>
                    <Icon name="trash" />
                  </button>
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
