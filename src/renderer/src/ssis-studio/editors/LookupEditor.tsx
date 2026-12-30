// Calm Pro native Data Flow Lookup Transform Editor (PR 3C-1).
// Cache Mode, Connection Type, Connection Manager picker, Monaco T-SQL / Table selector,
// No-Match Behavior, Join Input -> Lookup Column mapping, and Output Columns (Add / Replace).
import { useMemo, useState } from 'react'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import {
  applyLookupConfig,
  formatDfConnectionManagerId,
  formatSsisDataTypeOptionLabel,
  isCanonicalLineageId,
  lookupCacheModes,
  lookupConnectionTypes,
  lookupNoMatchBehaviors,
  normalizeDerivedColumnFacets,
  parseLookupConfig,
  ssisDataTypeFacetMeta,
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
import ObjectNameField, { useObjectNameCheck, type SsisNameProblem } from './ObjectNameField'
import DialogFooter from '../../kit/DialogFooter'
import TabLabel from '../../kit/TabLabel'
import { useItemState, useRegisterSsisEditorApply } from './editor-apply-context'

export interface LookupEditorProps {
  readonly component: SsisDataFlowComponentDto
  readonly upstreamColumns: readonly SsisDataFlowColumnDto[]
  readonly connections: readonly SsisConnectionManagerView[]
  readonly nameProblem?: SsisNameProblem
  readonly onApply: (updated: SsisDataFlowComponentDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
}

type FacetField = 'length' | 'precision' | 'scale' | 'codePage'

export default function LookupEditor({
  component,
  upstreamColumns,
  connections,
  nameProblem,
  onApply,
  onCancel,
  onDirtyChange
}: LookupEditorProps) {
  const [tab, setTab] = useState<'general' | 'connection' | 'columns'>('general')
  const [config, setConfig] = useItemState<LookupConfig>(() => parseLookupConfig(component))
  const [facetDrafts, setFacetDrafts] = useItemState<Readonly<Record<string, string>>>(() => ({}))

  const facetKey = (rowId: string, field: FacetField) => `${rowId}:${field}`

  const clearRowFacetDrafts = (rowId: string) => {
    setFacetDrafts(prev => {
      const next = { ...prev }
      delete next[facetKey(rowId, 'length')]
      delete next[facetKey(rowId, 'precision')]
      delete next[facetKey(rowId, 'scale')]
      delete next[facetKey(rowId, 'codePage')]
      return next
    })
  }

  const getFacetText = (row: LookupOutputMapping, field: FacetField): string => {
    const key = facetKey(row.id, field)
    if (key in facetDrafts) return facetDrafts[key]!
    return row[field] !== undefined ? String(row[field]) : ''
  }

  const handleFacetChange = (row: LookupOutputMapping, field: FacetField, raw: string, min: number, max: number) => {
    const key = facetKey(row.id, field)
    setFacetDrafts(prev => ({ ...prev, [key]: raw }))
    const trimmed = raw.trim()
    if (trimmed === '') {
      if (field !== 'codePage') updateOutput(row.id, { [field]: undefined })
      return
    }
    const parsed = Number.parseInt(trimmed, 10)
    if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
      updateOutput(row.id, { [field]: parsed })
    }
  }

  const handleFacetBlur = (row: LookupOutputMapping, field: FacetField, min: number, max: number, emptyDefault?: number) => {
    const key = facetKey(row.id, field)
    const raw = facetDrafts[key]
    if (raw === undefined) return
    const trimmed = raw.trim()
    let nextVal: number | undefined
    if (trimmed === '') {
      nextVal = emptyDefault
    } else {
      const parsed = Number.parseInt(trimmed, 10)
      nextVal = Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : (row[field] ?? emptyDefault)
    }
    updateOutput(row.id, { [field]: nextVal })
    setFacetDrafts(prev => {
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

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
    clearRowFacetDrafts(id)
    setConfig(prev => ({ ...prev, outputs: prev.outputs.filter(o => o.id !== id) }))
  }

  const nameCheck = useObjectNameCheck(config.name, nameProblem, () => setTab('general'))
  const buildUpdated = () => applyLookupConfig(component, config)
  const handleSave = (): boolean => {
    if (nameCheck.refuse()) return false
    onApply(buildUpdated())
    return true
  }
  useRegisterSsisEditorApply(handleSave, buildUpdated)

  return <div className="ssis-ed-shell">
    <div className="ssis-ed-tabs" role="tablist" aria-label="Lookup Transform sections">
      <button type="button" role="tab" aria-selected={tab === 'general'} className="page-tab" onClick={() => setTab('general')}>
        <Icon name="settings-gear" />
        <TabLabel text="General & Cache" />
      </button>
      <button type="button" role="tab" aria-selected={tab === 'connection'} className="page-tab" onClick={() => setTab('connection')}>
        <Icon name="database" />
        <TabLabel text="Connection & Query" />
      </button>
      <button type="button" role="tab" aria-selected={tab === 'columns'} className="page-tab" onClick={() => setTab('columns')}>
        <Icon name="plan-join" />
        <TabLabel text="Join & Output Columns" />
        {(config.joins.length + config.outputs.length) > 0 && <span className="ssis-ed-badge">{config.joins.length + config.outputs.length}</span>}
      </button>
    </div>

    <div className="ssis-ed-body">
      {tab === 'general' && <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <ObjectNameField label="Component Name" ariaLabel="Lookup Component Name" value={config.name} check={nameCheck} onChange={name => setConfig(prev => ({ ...prev, name }))} />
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
                    : b === 'RedirectRowsToErrorOutput' ? 'Redirect rows to error output'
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
                    title={isCanonicalLineageId(j.inputColumnLineageId, j.inputColumnName) ? `Preserved lineage ID: ${j.inputColumnLineageId}` : undefined}
                    value={j.inputColumnName}
                    onChange={event => {
                      const nextName = event.target.value
                      const keepLineage = isCanonicalLineageId(j.inputColumnLineageId, j.inputColumnName)
                      updateJoin(j.id, keepLineage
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
                <th>Len / Prec / Scale / CP</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {config.outputs.length === 0 ? <tr>
                <td colSpan={6} className="ssis-ed-empty-cell">No lookup output columns configured.</td>
              </tr> : config.outputs.map(o => {
                const dtMeta = ssisDataTypeFacetMeta(o.dataType)
                const hasKnownType = ssisDataTypes.some(d => d.code === o.dataType)
                const maxLen = dtMeta.maxLength ?? 4000
                return <tr key={o.id}>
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
                    title={o.mode === 'replace' && isCanonicalLineageId(o.replaceColumnLineageId, o.outputAlias) ? `Preserved lineage ID: ${o.replaceColumnLineageId}` : undefined}
                    value={o.outputAlias}
                    onChange={event => {
                      const nextAlias = event.target.value
                      const keepLineage = o.mode === 'replace' && isCanonicalLineageId(o.replaceColumnLineageId, o.outputAlias)
                      updateOutput(o.id, {
                        outputAlias: nextAlias,
                        ...(o.mode === 'replace' && !keepLineage ? { replaceColumnLineageId: nextAlias } : {})
                      })
                    }}
                  />}
                </td>
                <td>
                  <select
                    className="ui-field ssis-ed-type-select"
                    aria-label="Lookup output data type"
                    value={o.dataType}
                    onChange={event => {
                      const nextType = event.target.value
                      clearRowFacetDrafts(o.id)
                      const nextMeta = ssisDataTypeFacetMeta(nextType)
                      const facets = normalizeDerivedColumnFacets(nextType, o, true)
                      const clampedLength = facets.length !== undefined && nextMeta.maxLength !== undefined
                        ? Math.min(nextMeta.maxLength, facets.length)
                        : facets.length
                      updateOutput(o.id, {
                        dataType: nextType,
                        length: clampedLength,
                        precision: facets.precision,
                        scale: facets.scale,
                        codePage: facets.codePage
                      })
                    }}
                  >
                    {ssisDataTypes.map(dt => <option key={dt.code} value={dt.code}>{dt.label}</option>)}
                    {!hasKnownType && o.dataType && <option value={o.dataType}>{formatSsisDataTypeOptionLabel(o.dataType)}</option>}
                  </select>
                </td>
                <td>
                  <div className="ssis-ed-type-nums">
                    {dtMeta.hasLength && <input
                      type="text"
                      inputMode="numeric"
                      className="ui-field ssis-ed-num-sm"
                      aria-label="Lookup column length"
                      title={`Length (0-${maxLen})`}
                      placeholder="Len"
                      value={getFacetText(o, 'length')}
                      onChange={e => handleFacetChange(o, 'length', e.target.value, 0, maxLen)}
                      onBlur={() => handleFacetBlur(o, 'length', 0, maxLen)}
                    />}
                    {dtMeta.hasPrecision && <input
                      type="text"
                      inputMode="numeric"
                      className="ui-field ssis-ed-num-sm"
                      aria-label="Lookup column precision"
                      title="Precision"
                      placeholder="Prec"
                      value={getFacetText(o, 'precision')}
                      onChange={e => handleFacetChange(o, 'precision', e.target.value, 1, 38)}
                      onBlur={() => handleFacetBlur(o, 'precision', 1, 38)}
                    />}
                    {dtMeta.hasScale && <input
                      type="text"
                      inputMode="numeric"
                      className="ui-field ssis-ed-num-sm"
                      aria-label="Lookup column scale"
                      title="Scale"
                      placeholder="Scale"
                      value={getFacetText(o, 'scale')}
                      onChange={e => handleFacetChange(o, 'scale', e.target.value, 0, 38)}
                      onBlur={() => handleFacetBlur(o, 'scale', 0, 38)}
                    />}
                    {dtMeta.hasCodePage && <input
                      type="text"
                      inputMode="numeric"
                      className="ui-field ssis-ed-num-sm"
                      aria-label="Lookup column code page"
                      title="Code Page"
                      placeholder="1252"
                      value={getFacetText(o, 'codePage')}
                      onChange={e => handleFacetChange(o, 'codePage', e.target.value, 0, 65001)}
                      onBlur={() => handleFacetBlur(o, 'codePage', 0, 65001, 1252)}
                    />}
                    {!dtMeta.hasLength && !dtMeta.hasPrecision && !dtMeta.hasScale && !dtMeta.hasCodePage && (
                      <span className="ssis-ed-muted">—</span>
                    )}
                  </div>
                </td>
                <td className="ssis-ed-actions-cell">
                  <button type="button" className="ui-button icon-button" aria-label="Remove lookup output column" onClick={() => removeOutput(o.id)}>
                    <Icon name="trash" />
                  </button>
                </td>
              </tr>})}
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
