// Calm Pro native Flat File Source & Flat File Destination Editor (PR 3C-1).
// Source: Connection Manager, Retain Nulls, FileNameColumnName, output columns.
// Destination: Connection Manager, Overwrite Data, Header text, Input -> External Column Mapping.
import { useState } from 'react'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import {
  applyFlatFileDestinationConfig,
  applyFlatFileSourceConfig,
  formatDfConnectionManagerId,
  isCanonicalLineageId,
  parseFlatFileDestinationConfig,
  parseFlatFileSourceConfig,
  type DestinationColumnMapping,
  type FlatFileDestinationConfig,
  type FlatFileSourceConfig
} from '../../../../shared/ssis-studio/editor-codecs'
import Icon from '../../Icon'
import { useRegisterSsisEditorApply } from './editor-apply-context'

export interface FlatFileEditorProps {
  readonly component: SsisDataFlowComponentDto
  readonly upstreamColumns: readonly SsisDataFlowColumnDto[]
  readonly connections: readonly SsisConnectionManagerView[]
  readonly onApply: (updated: SsisDataFlowComponentDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
}

export default function FlatFileEditor(props: FlatFileEditorProps) {
  if (props.component.kind === 'FlatFileDestination' || props.component.role === 'Destination') {
    return <FlatFileDestinationForm {...props} />
  }
  return <FlatFileSourceForm {...props} />
}

function FlatFileSourceForm({ component, connections, onApply, onCancel }: FlatFileEditorProps) {
  const [config, setConfig] = useState<FlatFileSourceConfig>(() => parseFlatFileSourceConfig(component))
  const buildUpdated = () => applyFlatFileSourceConfig(component, config)
  useRegisterSsisEditorApply(() => { onApply(buildUpdated()); return true }, buildUpdated)
  const ffConns = connections.filter(c => c.kind === 'flatfile' || c.kind === 'file')
  const pickerConns = ffConns.length > 0 ? ffConns : connections

  return <div className="ssis-ed-shell">
    <div className="ssis-ed-body">
      <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Source Name</span>
            <input
              type="text"
              className="ui-field"
              aria-label="Flat File Source Name"
              maxLength={260}
              value={config.name}
              onChange={e => setConfig(prev => ({ ...prev, name: e.target.value }))}
            />
          </label>
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Flat File Connection Manager</span>
            <select
              className="ui-field"
              aria-label="Flat File Source Connection Manager"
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
              <option value="">(Select Flat File Connection Manager)</option>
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

        <label className="ssis-ed-field">
          <span className="ssis-ed-label">FileNameColumnName (optional)</span>
          <input
            type="text"
            className="ui-field ssis-ed-mono"
            aria-label="FileNameColumnName"
            placeholder="SourceFilePath"
            value={config.fileNameColumnName}
            onChange={e => setConfig(prev => ({ ...prev, fileNameColumnName: e.target.value }))}
          />
        </label>

        <div className="ssis-ed-options-strip" role="group" aria-label="Flat file source options">
          <span className="ssis-ed-options-label">Options</span>
          <label className="ssis-ed-check">
            <input
              type="checkbox"
              checked={config.retainNulls}
              onChange={e => setConfig(prev => ({ ...prev, retainNulls: e.target.checked }))}
            />
            <span>Retain null values from the source as null values in the data flow</span>
          </label>
        </div>

        <div className="ssis-ed-section-head">
          <div>
            <strong>Output Columns ({config.outputColumns.length})</strong>
            <span className="ssis-ed-hint">Columns emitted from the flat file source. Use Refresh Metadata on the canvas toolbar to infer from CSV.</span>
          </div>
        </div>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table">
            <thead>
              <tr>
                <th>Column Name</th>
                <th>Data Type</th>
                <th>Length</th>
                <th>Code Page</th>
              </tr>
            </thead>
            <tbody>
              {config.outputColumns.length === 0 ? <tr>
                <td colSpan={4} className="ssis-ed-empty-cell">No output columns cached yet.</td>
              </tr> : config.outputColumns.map((col, idx) => <tr key={col.lineageId || `${col.name}-${idx}`}>
                <td className="ssis-ed-mono">{col.name}</td>
                <td className="ssis-ed-mono">{col.dataType ?? 'str'}</td>
                <td className="ssis-ed-mono">{col.length ?? '—'}</td>
                <td className="ssis-ed-mono">{col.codePage ?? '—'}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <div className="ssis-ed-footer">
      <div className="ssis-ed-spacer" />
      <button type="button" className="ui-button primary" onClick={() => onApply(buildUpdated())}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
    </div>
  </div>
}

function FlatFileDestinationForm({ component, upstreamColumns, connections, onApply, onCancel, onDirtyChange }: FlatFileEditorProps) {
  const [config, setConfig] = useState<FlatFileDestinationConfig>(() => parseFlatFileDestinationConfig(component))
  const buildUpdated = () => applyFlatFileDestinationConfig(component, config)
  useRegisterSsisEditorApply(() => { onApply(buildUpdated()); return true }, buildUpdated)
  const ffConns = connections.filter(c => c.kind === 'flatfile' || c.kind === 'file')
  const pickerConns = ffConns.length > 0 ? ffConns : connections

  const addMapping = () => {
    onDirtyChange?.(true)
    const col = upstreamColumns[config.mappings.length] ?? upstreamColumns[0]
    const next: DestinationColumnMapping = {
      id: `ff-map-${crypto.randomUUID()}`,
      inputColumnLineageId: col?.lineageId ?? '',
      inputColumnName: col?.name ?? 'Column1',
      externalColumnId: '',
      externalColumnName: col?.name ?? 'Column1'
    }
    setConfig(prev => ({ ...prev, mappings: [...prev.mappings, next] }))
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
    <div className="ssis-ed-body">
      <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Destination Name</span>
            <input
              type="text"
              className="ui-field"
              aria-label="Flat File Destination Name"
              maxLength={260}
              value={config.name}
              onChange={e => setConfig(prev => ({ ...prev, name: e.target.value }))}
            />
          </label>
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Flat File Connection Manager</span>
            <select
              className="ui-field"
              aria-label="Flat File Destination Connection Manager"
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
              <option value="">(Select Flat File Connection Manager)</option>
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

        <div className="ssis-ed-options-strip" role="group" aria-label="Flat file destination options">
          <span className="ssis-ed-options-label">Options</span>
          <label className="ssis-ed-check">
            <input
              type="checkbox"
              checked={config.overwrite}
              onChange={e => setConfig(prev => ({ ...prev, overwrite: e.target.checked }))}
            />
            <span>Overwrite data in the file</span>
          </label>
        </div>

        <label className="ssis-ed-field">
          <span className="ssis-ed-label">Header Text (optional)</span>
          <textarea
            className="ui-field ssis-ed-mono ssis-ed-expr-area"
            aria-label="Flat file destination header text"
            placeholder="Optional header line written at top of output file"
            value={config.header}
            onChange={e => setConfig(prev => ({ ...prev, header: e.target.value }))}
          />
        </label>

        <div className="ssis-ed-section-head">
          <div>
            <strong>Input to External Column Mappings</strong>
            <span className="ssis-ed-hint">Map pipeline columns to output flat file columns.</span>
          </div>
          <button type="button" className="ui-button" data-control-variant="secondary" onClick={addMapping}>
            <Icon name="add" />
            <span>Add Mapping</span>
          </button>
        </div>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table">
            <thead>
              <tr>
                <th>Input Column</th>
                <th aria-hidden="true" />
                <th>Output File Column</th>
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
                      aria-label="Flat file input column"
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
                    aria-label="Flat file input column"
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
                    aria-label="Flat file output column"
                    value={m.externalColumnName}
                    onChange={e => updateMapping(m.id, { externalColumnName: e.target.value, externalColumnId: '' })}
                  />
                </td>
                <td className="ssis-ed-actions-cell">
                  <button type="button" className="ui-button icon-button" aria-label="Remove flat file column mapping" onClick={() => removeMapping(m.id)}>
                    <Icon name="trash" />
                  </button>
                </td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <div className="ssis-ed-footer">
      <div className="ssis-ed-spacer" />
      <button type="button" className="ui-button primary" onClick={() => onApply(buildUpdated())}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
    </div>
  </div>
}
