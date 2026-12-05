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

export interface OleDbEditorProps {
  readonly component: SsisDataFlowComponentDto
  readonly upstreamColumns: readonly SsisDataFlowColumnDto[]
  readonly connections: readonly SsisConnectionManagerView[]
  readonly onApply: (updated: SsisDataFlowComponentDto) => void
  readonly onCancel: () => void
}

export default function OleDbEditor(props: OleDbEditorProps) {
  if (props.component.kind === 'OleDbDestination' || props.component.role === 'Destination') {
    return <OleDbDestinationForm {...props} />
  }
  return <OleDbSourceForm {...props} />
}

function OleDbSourceForm({ component, connections, onApply, onCancel }: OleDbEditorProps) {
  const [tab, setTab] = useState<'connection' | 'columns'>('connection')
  const [config, setConfig] = useState<OleDbSourceConfig>(() => parseOleDbSourceConfig(component))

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
      <button type="button" role="tab" aria-selected={tab === 'connection'} className={`ssis-ed-tab${tab === 'connection' ? ' is-active' : ''}`} onClick={() => setTab('connection')}>
        <Icon name="database" />
        <span>Connection &amp; Query</span>
      </button>
      <button type="button" role="tab" aria-selected={tab === 'columns'} className={`ssis-ed-tab${tab === 'columns' ? ' is-active' : ''}`} onClick={() => setTab('columns')}>
        <Icon name="table" />
        <span>Output Columns</span>
        <span className="ssis-ed-badge">{config.outputColumns.length}</span>
      </button>
    </div>

    <div className="ssis-ed-body">
      {tab === 'connection' && <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Source Name</span>
            <input
              type="text"
              className="ui-field"
              aria-label="OLE DB Source Name"
              maxLength={260}
              value={config.name}
              onChange={e => setConfig(prev => ({ ...prev, name: e.target.value }))}
            />
          </label>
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
              type="number"
              className="ui-field"
              aria-label="OLE DB Source Timeout"
              min={0}
              max={86400}
              value={config.commandTimeout}
              onChange={e => {
                const n = Number.parseInt(e.target.value, 10)
                setConfig(prev => ({ ...prev, commandTimeout: Number.isFinite(n) && n >= 0 ? n : 0 }))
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
            onChange={sql => setConfig(prev => ({ ...prev, sqlCommand: sql }))}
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
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
      <button type="button" className="ui-button primary" onClick={() => onApply(applyOleDbSourceConfig(component, config))}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
    </div>
  </div>
}

function OleDbDestinationForm({ component, upstreamColumns, connections, onApply, onCancel }: OleDbEditorProps) {
  const [tab, setTab] = useState<'connection' | 'mappings'>('connection')
  const [config, setConfig] = useState<OleDbDestinationConfig>(() => parseOleDbDestinationConfig(component))

  const oleDbConnections = connections.filter(c => c.kind === 'oledb' || c.kind === 'custom')
  const pickerConns = oleDbConnections.length > 0 ? oleDbConnections : connections

  const addMapping = () => {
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
    setConfig(prev => ({
      ...prev,
      mappings: prev.mappings.map(m => m.id === id ? { ...m, ...patch } : m)
    }))
  }

  const removeMapping = (id: string) => {
    setConfig(prev => ({ ...prev, mappings: prev.mappings.filter(m => m.id !== id) }))
  }

  return <div className="ssis-ed-shell">
    <div className="ssis-ed-tabs" role="tablist" aria-label="OLE DB Destination sections">
      <button type="button" role="tab" aria-selected={tab === 'connection'} className={`ssis-ed-tab${tab === 'connection' ? ' is-active' : ''}`} onClick={() => setTab('connection')}>
        <Icon name="database" />
        <span>Connection &amp; Fast Load</span>
      </button>
      <button type="button" role="tab" aria-selected={tab === 'mappings'} className={`ssis-ed-tab${tab === 'mappings' ? ' is-active' : ''}`} onClick={() => setTab('mappings')}>
        <Icon name="arrow-swap" />
        <span>Column Mappings</span>
        <span className="ssis-ed-badge">{config.mappings.length}</span>
      </button>
    </div>

    <div className="ssis-ed-body">
      {tab === 'connection' && <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Destination Name</span>
            <input
              type="text"
              className="ui-field"
              aria-label="OLE DB Destination Name"
              maxLength={260}
              value={config.name}
              onChange={e => setConfig(prev => ({ ...prev, name: e.target.value }))}
            />
          </label>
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
                {m === 'FastLoad' ? 'Table or view — Fast Load' : 'Table or view (OpenRowset)'}
              </option>)}
            </select>
          </label>
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Target Table or View (OpenRowset)</span>
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="Target table name"
              placeholder="[dw].[FactSales]"
              value={config.openRowset}
              onChange={e => setConfig(prev => ({ ...prev, openRowset: e.target.value }))}
            />
          </label>
        </div>

        {config.accessMode === 'FastLoad' && <div className="ssis-ed-card">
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
                type="number"
                className="ui-field ssis-ed-mono"
                aria-label="Rows per batch"
                placeholder="(default)"
                min={1}
                value={config.fastLoadRowsPerBatch}
                onChange={e => setConfig(prev => ({ ...prev, fastLoadRowsPerBatch: e.target.value }))}
              />
            </label>
            <label className="ssis-ed-field">
              <span className="ssis-ed-label">Maximum insert commit size</span>
              <input
                type="number"
                className="ui-field ssis-ed-mono"
                aria-label="Maximum insert commit size"
                min={0}
                value={config.fastLoadMaxInsertCommitSize}
                onChange={e => {
                  const n = Number.parseInt(e.target.value, 10)
                  setConfig(prev => ({ ...prev, fastLoadMaxInsertCommitSize: Number.isFinite(n) && n >= 0 ? n : 2147483647 }))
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
                    value={m.inputColumnName}
                    onChange={e => updateMapping(m.id, { inputColumnName: e.target.value, inputColumnLineageId: e.target.value })}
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
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
      <button type="button" className="ui-button primary" onClick={() => onApply(applyOleDbDestinationConfig(component, config))}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
    </div>
  </div>
}
