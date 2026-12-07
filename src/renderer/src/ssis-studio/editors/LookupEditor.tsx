// Calm Pro native Data Flow Lookup Transform Editor (PR 3C-1).
// Cache Mode, Connection Type, Connection Manager picker, Monaco T-SQL / Table selector,
// No-Match Behavior, Join Input -> Lookup Column mapping, and Output Columns (Add / Replace).
import { useMemo, useState } from 'react'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import {
  applyLookupConfig,
  formatDfConnectionManagerId,
  lookupCacheModes,
  lookupConnectionTypes,
  lookupNoMatchBehaviors,
  parseLookupConfig,
  ssisDataTypes,
  type LookupCacheMode,
  type LookupConfig,
  type LookupConnectionType,
  type LookupJoinMapping,
  type LookupNoMatchBehavior,
  type LookupOutputMapping
} from '../../../../shared/ssis-studio/editor-codecs'
import Icon from '../../Icon'
import MonacoSqlField from './MonacoSqlField'

export interface LookupEditorProps {
  readonly component: SsisDataFlowComponentDto
  readonly upstreamColumns: readonly SsisDataFlowColumnDto[]
  readonly connections: readonly SsisConnectionManagerView[]
  readonly onApply: (updated: SsisDataFlowComponentDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
}

export default function LookupEditor({
  component,
  upstreamColumns,
  connections,
  onApply,
  onCancel,
  onDirtyChange
}: LookupEditorProps) {
  const [tab, setTab] = useState<'general' | 'connection' | 'columns'>('general')
  const [config, setConfig] = useState<LookupConfig>(() => parseLookupConfig(component))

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

  const addJoin = () => {
    onDirtyChange?.(true)
    const firstCol = upstreamColumns[0]
    const next: LookupJoinMapping = {
      id: `lkp-join-${crypto.randomUUID()}`,
      inputColumnLineageId: firstCol?.lineageId ?? '',
      inputColumnName: firstCol?.name ?? 'CustomerId',
      lookupColumnName: firstCol?.name ?? 'CustomerId'
    }
    setConfig(prev => ({ ...prev, joins: [...prev.joins, next] }))
  }

  const updateJoin = (id: string, patch: Partial<LookupJoinMapping>) => {
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      joins: prev.joins.map(j => j.id === id ? { ...j, ...patch } : j)
    }))
  }

  const removeJoin = (id: string) => {
    onDirtyChange?.(true)
    setConfig(prev => ({ ...prev, joins: prev.joins.filter(j => j.id !== id) }))
  }

  const addOutput = () => {
    onDirtyChange?.(true)
    const next: LookupOutputMapping = {
      id: `lkp-out-${crypto.randomUUID()}`,
      lookupColumnName: 'CustomerKey',
      mode: 'add',
      outputAlias: 'CustomerKey',
      dataType: 'i4'
    }
    setConfig(prev => ({ ...prev, outputs: [...prev.outputs, next] }))
  }

  const updateOutput = (id: string, patch: Partial<LookupOutputMapping>) => {
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      outputs: prev.outputs.map(o => o.id === id ? { ...o, ...patch } : o)
    }))
  }

  const removeOutput = (id: string) => {
    onDirtyChange?.(true)
    setConfig(prev => ({ ...prev, outputs: prev.outputs.filter(o => o.id !== id) }))
  }

  const handleSave = () => {
    onApply(applyLookupConfig(component, config))
  }

  return <div className="ssis-ed-shell">
    <div className="ssis-ed-tabs" role="tablist" aria-label="Lookup Transform sections">
      <button type="button" role="tab" aria-selected={tab === 'general'} className={`ssis-ed-tab${tab === 'general' ? ' is-active' : ''}`} onClick={() => setTab('general')}>
        <Icon name="settings-gear" />
        <span>General &amp; Cache</span>
      </button>
      <button type="button" role="tab" aria-selected={tab === 'connection'} className={`ssis-ed-tab${tab === 'connection' ? ' is-active' : ''}`} onClick={() => setTab('connection')}>
        <Icon name="database" />
        <span>Connection &amp; Query</span>
      </button>
      <button type="button" role="tab" aria-selected={tab === 'columns'} className={`ssis-ed-tab${tab === 'columns' ? ' is-active' : ''}`} onClick={() => setTab('columns')}>
        <Icon name="plan-join" />
        <span>Join &amp; Output Columns</span>
        {(config.joins.length + config.outputs.length) > 0 && <span className="ssis-ed-badge">{config.joins.length + config.outputs.length}</span>}
      </button>
    </div>

    <div className="ssis-ed-body">
      {tab === 'general' && <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Component Name</span>
            <input
              type="text"
              className="ui-field"
              aria-label="Lookup Component Name"
              maxLength={260}
              value={config.name}
              onChange={event => setConfig(prev => ({ ...prev, name: event.target.value }))}
            />
          </label>
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Description</span>
            <input
              type="text"
              className="ui-field"
              aria-label="Lookup Description"
              maxLength={4096}
              value={config.description}
              onChange={event => setConfig(prev => ({ ...prev, description: event.target.value }))}
            />
          </label>
        </div>

        <div className="ssis-ed-grid-3">
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Cache Mode</span>
            <select
              className="ui-field"
              aria-label="Lookup Cache Mode"
              value={config.cacheMode}
              onChange={event => setConfig(prev => ({ ...prev, cacheMode: event.target.value as LookupCacheMode }))}
            >
              {lookupCacheModes.map(mode => <option key={mode} value={mode}>{mode} Cache</option>)}
            </select>
          </label>

          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Connection Type</span>
            <select
              className="ui-field"
              aria-label="Lookup Connection Type"
              value={config.connectionType}
              onChange={event => setConfig(prev => ({ ...prev, connectionType: event.target.value as LookupConnectionType }))}
            >
              {lookupConnectionTypes.map(ct => <option key={ct} value={ct}>{ct} Connection Manager</option>)}
            </select>
          </label>

          <label className="ssis-ed-field">
            <span className="ssis-ed-label">No-Match Behavior</span>
            <select
              className="ui-field"
              aria-label="No-Match Behavior"
              value={config.noMatchBehavior}
              onChange={event => setConfig(prev => ({ ...prev, noMatchBehavior: event.target.value as LookupNoMatchBehavior }))}
            >
              {lookupNoMatchBehaviors.map(b => <option key={b} value={b}>
                {b === 'FailComponent' ? 'Fail component'
                  : b === 'IgnoreFailure' ? 'Ignore failure'
                    : 'Redirect rows to no match output'}
              </option>)}
            </select>
          </label>
        </div>
      </div>}

      {tab === 'connection' && <div className="ssis-ed-stack">
        <label className="ssis-ed-field">
          <span className="ssis-ed-label">{config.connectionType} Connection Manager</span>
          <select
            className="ui-field"
            aria-label="Lookup Connection Manager"
            value={config.connectionManagerRef}
            onChange={event => {
              const ref = event.target.value
              const matched = connections.find(c => `${c.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]` === ref)
              setConfig(prev => ({
                ...prev,
                connectionManagerRef: ref,
                connectionManagerId: matched ? formatDfConnectionManagerId(matched) : undefined
              }))
            }}
          >
            <option value="">(Select Connection Manager)</option>
            {connections.map(conn => {
              const refId = `${conn.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${conn.name}]`
              return <option key={conn.id} value={refId}>{conn.name} ({conn.scope} · {conn.kind.toUpperCase()})</option>
            })}
            {config.connectionManagerRef && !connections.some(c => `${c.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]` === config.connectionManagerRef) && (
              <option value={config.connectionManagerRef}>{config.connectionManagerRef}</option>
            )}
          </select>
        </label>

        <div className="ssis-ed-options-strip" role="radiogroup" aria-label="Lookup reference dataset source">
          <span className="ssis-ed-options-label">Dataset</span>
          <label className="ssis-ed-radio">
            <input
              type="radio"
              name="lookupQueryMode"
              checked={config.queryMode === 'sql'}
              onChange={() => setConfig(prev => ({ ...prev, queryMode: 'sql' }))}
            />
            <span>Use results of a SQL query</span>
          </label>
          <label className="ssis-ed-radio">
            <input
              type="radio"
              name="lookupQueryMode"
              checked={config.queryMode === 'table'}
              onChange={() => setConfig(prev => ({ ...prev, queryMode: 'table' }))}
            />
            <span>Use a table or view</span>
          </label>
        </div>

        {config.queryMode === 'table' ? <label className="ssis-ed-field">
          <span className="ssis-ed-label">Table or View Name</span>
          <input
            type="text"
            className="ui-field ssis-ed-mono"
            aria-label="Lookup Table Name"
            placeholder="[dbo].[DimCustomer]"
            value={config.tableName}
            onChange={event => setConfig(prev => ({ ...prev, tableName: event.target.value }))}
          />
        </label> : <div className="ssis-ed-field ssis-ed-field-grow ssis-ed-sql-field">
          <span className="ssis-ed-label">Lookup SQL Query (T-SQL)</span>
          <MonacoSqlField
            ariaLabel="Lookup SQL Query"
            value={config.sqlCommand}
            connection={matchedConnection}
            connectionName={matchedConnection?.name || config.connectionManagerRef || undefined}
            onChange={sql => {
              onDirtyChange?.(true)
              setConfig(prev => ({ ...prev, sqlCommand: sql }))
            }}
          />
        </div>}
      </div>}

      {tab === 'columns' && <div className="ssis-ed-stack">
        <div className="ssis-ed-section-head">
          <div>
            <strong>Join Columns (Input to Reference Lookup)</strong>
            <span className="ssis-ed-hint">Map upstream pipeline columns to reference key columns.</span>
          </div>
          <button type="button" className="ui-button" data-control-variant="secondary" onClick={addJoin}>
            <Icon name="add" />
            <span>Add Join Key</span>
          </button>
        </div>

        <div className="ssis-ed-table-wrap is-split">
          <table className="ssis-ed-table">
            <thead>
              <tr>
                <th>Input Column</th>
                <th aria-hidden="true" />
                <th>Lookup Reference Column</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {config.joins.length === 0 ? <tr>
                <td colSpan={4} className="ssis-ed-empty-cell">No join keys configured.</td>
              </tr> : config.joins.map(j => <tr key={j.id}>
                <td>
                  {upstreamColumns.length > 0 ? (() => {
                    const joinVal = j.inputColumnLineageId || j.inputColumnName
                    return <select
                      className="ui-field ssis-ed-mono"
                      aria-label="Join input column"
                      value={joinVal}
                      onChange={event => {
                        const col = upstreamColumns.find(c => c.lineageId === event.target.value)
                        updateJoin(j.id, {
                          inputColumnLineageId: col?.lineageId ?? event.target.value,
                          inputColumnName: col?.name ?? event.target.value
                        })
                      }}
                    >
                      {upstreamColumns.map(c => <option key={c.lineageId} value={c.lineageId}>{c.name} ({c.formattedType})</option>)}
                      {!upstreamColumns.some(c => c.lineageId === joinVal) && (
                        <option value={joinVal}>{j.inputColumnName || joinVal}</option>
                      )}
                    </select>
                  })() : <input
                    type="text"
                    className="ui-field ssis-ed-mono"
                    aria-label="Join input column"
                    value={j.inputColumnName}
                    onChange={event => updateJoin(j.id, { inputColumnName: event.target.value, inputColumnLineageId: event.target.value })}
                  />}
                </td>
                <td className="ssis-ed-arrow-cell" aria-hidden="true">
                  <Icon name="arrow-right" />
                </td>
                <td>
                  <input
                    type="text"
                    className="ui-field ssis-ed-mono"
                    aria-label="Lookup reference column"
                    value={j.lookupColumnName}
                    onChange={event => updateJoin(j.id, { lookupColumnName: event.target.value })}
                  />
                </td>
                <td className="ssis-ed-actions-cell">
                  <button type="button" className="ui-button icon-button" aria-label="Remove join key" onClick={() => removeJoin(j.id)}>
                    <Icon name="trash" />
                  </button>
                </td>
              </tr>)}
            </tbody>
          </table>
        </div>

        <div className="ssis-ed-section-head">
          <div>
            <strong>Lookup Output Columns</strong>
            <span className="ssis-ed-hint">Add matched reference columns to the output or replace an existing input column.</span>
          </div>
          <button type="button" className="ui-button" data-control-variant="secondary" onClick={addOutput}>
            <Icon name="add" />
            <span>Add Output Column</span>
          </button>
        </div>

        <div className="ssis-ed-table-wrap is-split">
          <table className="ssis-ed-table">
            <thead>
              <tr>
                <th>Lookup Column</th>
                <th>Lookup Operation</th>
                <th>Output Alias</th>
                <th>Data Type</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {config.outputs.length === 0 ? <tr>
                <td colSpan={5} className="ssis-ed-empty-cell">No lookup output columns configured.</td>
              </tr> : config.outputs.map(o => <tr key={o.id}>
                <td>
                  <input
                    type="text"
                    className="ui-field ssis-ed-mono"
                    aria-label="Lookup source column"
                    value={o.lookupColumnName}
                    onChange={event => updateOutput(o.id, { lookupColumnName: event.target.value })}
                  />
                </td>
                <td>
                  <select
                    className="ui-field ssis-ed-action-select"
                    aria-label="Lookup output operation"
                    value={o.mode}
                    onChange={event => {
                      const nextMode = event.target.value as 'add' | 'replace'
                      if (nextMode === 'replace') {
                        const match = upstreamColumns.find(c => c.lineageId === o.replaceColumnLineageId)
                          ?? upstreamColumns.find(c => c.name.toLowerCase() === o.outputAlias.toLowerCase())
                          ?? upstreamColumns[0]
                        updateOutput(o.id, {
                          mode: 'replace',
                          replaceColumnLineageId: match?.lineageId ?? o.replaceColumnLineageId ?? o.outputAlias,
                          outputAlias: match?.name ?? o.outputAlias
                        })
                      } else {
                        updateOutput(o.id, { mode: 'add', replaceColumnLineageId: undefined })
                      }
                    }}
                  >
                    <option value="add">Add as new column</option>
                    <option value="replace">Replace existing column</option>
                  </select>
                </td>
                <td>
                  {o.mode === 'replace' && upstreamColumns.length > 0 ? (() => {
                    const replaceVal = o.replaceColumnLineageId || o.outputAlias
                    return <select
                      className="ui-field ssis-ed-mono"
                      aria-label="Target upstream column to replace"
                      value={replaceVal}
                      onChange={event => {
                        const col = upstreamColumns.find(c => c.lineageId === event.target.value)
                        updateOutput(o.id, {
                          replaceColumnLineageId: col?.lineageId ?? event.target.value,
                          outputAlias: col?.name ?? event.target.value
                        })
                      }}
                    >
                      {upstreamColumns.map(c => <option key={c.lineageId} value={c.lineageId}>{c.name} ({c.formattedType})</option>)}
                      {!upstreamColumns.some(c => c.lineageId === replaceVal) && (
                        <option value={replaceVal}>{o.outputAlias || replaceVal}</option>
                      )}
                    </select>
                  })() : <input
                    type="text"
                    className="ui-field ssis-ed-mono"
                    aria-label="Lookup output alias"
                    value={o.outputAlias}
                    onChange={event => updateOutput(o.id, {
                      outputAlias: event.target.value,
                      ...(o.mode === 'replace' ? { replaceColumnLineageId: event.target.value } : {})
                    })}
                  />}
                </td>
                <td>
                  <select
                    className="ui-field ssis-ed-type-select"
                    aria-label="Lookup output data type"
                    value={o.dataType}
                    onChange={event => updateOutput(o.id, { dataType: event.target.value })}
                  >
                    {ssisDataTypes.map(dt => <option key={dt.code} value={dt.code}>{dt.label}</option>)}
                  </select>
                </td>
                <td className="ssis-ed-actions-cell">
                  <button type="button" className="ui-button icon-button" aria-label="Remove lookup output column" onClick={() => removeOutput(o.id)}>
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
      <button type="button" className="ui-button primary" onClick={handleSave}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
    </div>
  </div>
}
