// Calm Pro native OLE DB Source & OLE DB Destination Editor (PR 3C-1).
// Source: Connection Manager, Access Mode (OpenRowset/OpenRowsetFromVariable/SqlCommand/SqlCommandFromVariable), Monaco T-SQL, Output Columns preview.
// Destination: Connection Manager, Access Mode (OpenRowset/FastLoad), Fast Load flags, Input -> External Column Mapping grid.
import { useMemo, useState } from 'react'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import {
  applyOleDbDestinationConfig,
  applyOleDbSourceConfig,
  formatDfConnectionManagerId,
  isCanonicalLineageId,
  oleDbDestAccessModes,
  oleDbSourceAccessModes,
  parseOleDbDestinationConfig,
  parseOleDbSourceConfig,
  type DestinationColumnMapping,
  type OleDbDestAccessMode,
  type OleDbDestinationConfig,
  type OleDbSourceAccessMode,
  type OleDbSourceConfig
} from '../../../../shared/ssis-studio/editor-codecs'
import Icon from '../../Icon'
import MonacoSqlField from './MonacoSqlField'
import ObjectNameField, { useObjectNameCheck, type SsisNameProblem } from './ObjectNameField'
import TabLabel from '../../kit/TabLabel'
import { useItemState, useRegisterSsisEditorApply } from './editor-apply-context'

export interface OleDbEditorProps {
  readonly component: SsisDataFlowComponentDto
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
  const nameCheck = useObjectNameCheck(config.name, nameProblem, () => setTab('connection'))
  const [timeoutText, setTimeoutText] = useItemState(() => String(parseOleDbSourceConfig(component).commandTimeout))
  const buildUpdated = () => applyOleDbSourceConfig(component, config)
  const handleSave = (): boolean => {
    if (nameCheck.refuse()) return false
    onApply(buildUpdated())
    return true
  }
  useRegisterSsisEditorApply(handleSave, buildUpdated)

  const oleDbConnections = connections.filter(c => c.kind === 'oledb' || c.kind === 'custom')
  const pickerConns = oleDbConnections.length > 0 ? oleDbConnections : connections

  const matchedConnection = useMemo(() => {
    const ref = config.connectionManagerRef.trim().toLowerCase()
    const id = (config.connectionManagerId ?? '').trim().toLowerCase()
    if (!ref && !id) return undefined
    return connections.find(c => {
      const fullRef = `${c.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]`.toLowerCase()
      return (ref && (fullRef === ref || c.name.toLowerCase() === ref || c.dtsId.toLowerCase() === ref))
        || (id && (formatDfConnectionManagerId(c).toLowerCase() === id || c.dtsId.toLowerCase() === id))
    })
  }, [config.connectionManagerRef, config.connectionManagerId, connections])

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
            <select
              className="ui-field"
              aria-label="OLE DB Source Connection Manager"
              value={config.connectionManagerRef}
              onChange={e => {
                const ref = e.target.value
                const matched = pickerConns.find(c => `${c.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]` === ref)
                setConfig(prev => ({
                  ...prev,
                  connectionManagerRef: ref,
                  connectionManagerId: matched ? formatDfConnectionManagerId(matched) : undefined
                }))
              }}
            >
              <option value="">(Select Connection Manager)</option>
              {pickerConns.map(c => {
                const ref = `${c.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]`
                return <option key={c.id} value={ref}>{c.name} ({c.scope})</option>
              })}
              {config.connectionManagerRef && !pickerConns.some(c => `${c.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]` === config.connectionManagerRef) && (
                <option value={config.connectionManagerRef}>{config.connectionManagerRef}</option>
              )}
            </select>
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
            aria-label="OpenRowset table name"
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
            aria-label="OpenRowset variable"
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
            aria-label="SQL command variable"
            placeholder="User::SourceQuery"
            value={config.sqlCommandVariable}
            onChange={e => setConfig(prev => ({ ...prev, sqlCommandVariable: e.target.value }))}
          />
        </label>}
      </div>}

      {tab === 'columns' && <div className="ssis-ed-stack">
        <div className="ssis-ed-section-head">
          <div>
            <strong>Output Columns Preview</strong>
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

    <div className="ssis-ed-footer">
      <div className="ssis-ed-spacer" />
      <button type="button" className="ui-button primary" onClick={handleSave}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
    </div>
  </div>
}

function OleDbDestinationForm({ component, upstreamColumns, connections, nameProblem, onApply, onCancel, onDirtyChange }: OleDbEditorProps) {
  const [tab, setTab] = useState<'connection' | 'mappings'>('connection')
  const [config, setConfig] = useItemState<OleDbDestinationConfig>(() => parseOleDbDestinationConfig(component))
  const nameCheck = useObjectNameCheck(config.name, nameProblem, () => setTab('connection'))
  const [commitSizeText, setCommitSizeText] = useItemState(() => String(parseOleDbDestinationConfig(component).fastLoadMaxInsertCommitSize))
  const buildUpdated = () => applyOleDbDestinationConfig(component, config)
  const handleSave = (): boolean => {
    if (nameCheck.refuse()) return false
    onApply(buildUpdated())
    return true
  }
  useRegisterSsisEditorApply(handleSave, buildUpdated)

  const oleDbConnections = connections.filter(c => c.kind === 'oledb' || c.kind === 'custom')
  const pickerConns = oleDbConnections.length > 0 ? oleDbConnections : connections

  const matchedConnection = useMemo(() => {
    const ref = config.connectionManagerRef.trim().toLowerCase()
    const id = (config.connectionManagerId ?? '').trim().toLowerCase()
    if (!ref && !id) return undefined
    return connections.find(c => {
      const fullRef = `${c.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]`.toLowerCase()
      return (ref && (fullRef === ref || c.name.toLowerCase() === ref || c.dtsId.toLowerCase() === ref))
        || (id && (formatDfConnectionManagerId(c).toLowerCase() === id || c.dtsId.toLowerCase() === id))
    })
  }, [config.connectionManagerRef, config.connectionManagerId, connections])

  const isFastLoadMode = config.accessMode === 'FastLoad' || config.accessMode === 'OpenRowsetFromVariableFastLoad'
  const isVariableMode = config.accessMode === 'OpenRowsetFromVariable' || config.accessMode === 'OpenRowsetFromVariableFastLoad'

  const addMapping = () => {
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
    onDirtyChange?.(true)
    const extByLower = new Map(config.externalColumns.map(c => [c.name.toLowerCase(), c]))
    const mapped: DestinationColumnMapping[] = upstreamColumns.map((col, idx) => {
      const ext = extByLower.get(col.name.toLowerCase())
      return {
        id: `od-auto-${idx}`,
        inputColumnLineageId: col.lineageId,
        inputColumnName: col.name,
        externalColumnId: ext?.refId ?? ext?.id ?? '',
        externalColumnName: ext?.name ?? col.name
      }
    })
    setConfig(prev => ({ ...prev, mappings: mapped }))
  }

  const updateMapping = (id: string, patch: Partial<DestinationColumnMapping>) => {
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      mappings: prev.mappings.map(m => m.id === id ? { ...m, ...patch } : m)
    }))
  }

  const removeMapping = (id: string) => {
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
            <select
              className="ui-field"
              aria-label="OLE DB Destination Connection Manager"
              value={config.connectionManagerRef}
              onChange={e => {
                const ref = e.target.value
                const matched = pickerConns.find(c => `${c.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]` === ref)
                setConfig(prev => ({
                  ...prev,
                  connectionManagerRef: ref,
                  connectionManagerId: matched ? formatDfConnectionManagerId(matched) : undefined
                }))
              }}
            >
              <option value="">(Select Connection Manager)</option>
              {pickerConns.map(c => {
                const ref = `${c.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]`
                return <option key={c.id} value={ref}>{c.name} ({c.scope})</option>
              })}
              {config.connectionManagerRef && !pickerConns.some(c => `${c.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]` === config.connectionManagerRef) && (
                <option value={config.connectionManagerRef}>{config.connectionManagerRef}</option>
              )}
            </select>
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
              aria-label="Target table variable"
              placeholder="User::TargetTable"
              value={config.openRowsetVariable ?? ''}
              onChange={e => setConfig(prev => ({ ...prev, openRowsetVariable: e.target.value }))}
            />
          </label> : config.accessMode !== 'SqlCommand' ? <label className="ssis-ed-field">
            <span className="ssis-ed-label">Target Table or View (OpenRowset)</span>
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="Target table name"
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
          <div className="ssis-ed-card-title">Fast Load Options</div>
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
              <span className="ssis-ed-label">Rows per batch</span>
              <input
                type="text"
                inputMode="numeric"
                className="ui-field ssis-ed-mono"
                aria-label="Rows per batch"
                placeholder="(default)"
                value={config.fastLoadRowsPerBatch}
                onChange={e => setConfig(prev => ({ ...prev, fastLoadRowsPerBatch: e.target.value }))}
              />
            </label>
            <label className="ssis-ed-field">
              <span className="ssis-ed-label">Maximum insert commit size</span>
              <input
                type="text"
                inputMode="numeric"
                className="ui-field ssis-ed-mono"
                aria-label="Maximum insert commit size"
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
            <strong>Input to Destination Column Mappings</strong>
            <span className="ssis-ed-hint">Map upstream pipeline columns to target table external columns.</span>
          </div>
          <div className="ssis-ed-row-actions">
            {upstreamColumns.length > 0 && <button type="button" className="ui-button" data-control-variant="secondary" onClick={autoMapByName}>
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
                      aria-label="Source input column"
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
                    aria-label="Source input column"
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
                    aria-label="Destination external column"
                    value={m.externalColumnName}
                    onChange={e => updateMapping(m.id, { externalColumnName: e.target.value, externalColumnId: '' })}
                  />
                </td>
                <td className="ssis-ed-actions-cell">
                  <button type="button" className="ui-button icon-button" aria-label="Remove column mapping" onClick={() => removeMapping(m.id)}>
                    <Icon name="trash" />
                  </button>
                </td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </div>}
    </div>

    <div className="ssis-ed-footer">
      <div className="ssis-ed-spacer" />
      <button type="button" className="ui-button primary" onClick={handleSave}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
    </div>
  </div>
}
