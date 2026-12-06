// Calm Pro native Data Flow Derived Column Editor (PR 3C-1).
// Supports Add as new column / Replace '<inputColumn>', SSIS Expression + live PR 2B fx ExpressionEditorModal,
// Data Type / Length / Precision / Scale / Code Page, and Error / Truncation Row Disposition.
import { useMemo, useState } from 'react'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import {
  applyDerivedColumnConfig,
  normalizeDerivedColumnFacets,
  parseDerivedColumnConfig,
  ssisDataTypes,
  ssisErrorDispositions,
  type DerivedColumnConfig,
  type DerivedColumnEntry,
  type SsisErrorDisposition
} from '../../../../shared/ssis-studio/editor-codecs'
import { openExpressionEditor, type SsisExpressionVariableRef } from '../../../../shared/ssis-studio/expression-hook'
import Icon from '../../Icon'

export interface DerivedColumnEditorProps {
  readonly component: SsisDataFlowComponentDto
  readonly upstreamColumns: readonly SsisDataFlowColumnDto[]
  readonly projectId?: string
  readonly packageId: string
  readonly onApply: (updated: SsisDataFlowComponentDto) => void
  readonly onCancel: () => void
}

export default function DerivedColumnEditor({
  component,
  upstreamColumns,
  projectId,
  packageId,
  onApply,
  onCancel
}: DerivedColumnEditorProps) {
  const [config, setConfig] = useState<DerivedColumnConfig>(() => {
    const parsed = parseDerivedColumnConfig(component)
    return {
      ...parsed,
      entries: parsed.entries.map(e => {
        const facets = normalizeDerivedColumnFacets(e.dataType, e)
        return {
          ...e,
          length: facets.length,
          precision: facets.precision,
          scale: facets.scale,
          codePage: facets.codePage
        }
      })
    }
  })

  const exprVars = useMemo<readonly SsisExpressionVariableRef[]>(
    () => upstreamColumns.map(col => ({
      scope: 'Column',
      name: col.name,
      dataType: col.formattedType
    })),
    [upstreamColumns]
  )

  const addEntry = () => {
    const idx = config.entries.length + 1
    const next: DerivedColumnEntry = {
      id: `dc-${crypto.randomUUID()}`,
      name: `DerivedColumn${idx}`,
      action: 'add',
      expression: '',
      dataType: 'wstr',
      length: 50,
      errorRowDisposition: 'FailComponent',
      truncationRowDisposition: 'FailComponent'
    }
    setConfig(prev => ({ ...prev, entries: [...prev.entries, next] }))
  }

  const updateEntry = (id: string, patch: Partial<DerivedColumnEntry>) => {
    setConfig(prev => ({
      ...prev,
      entries: prev.entries.map(row => row.id === id ? { ...row, ...patch } : row)
    }))
  }

  const removeEntry = (id: string) => {
    setConfig(prev => ({
      ...prev,
      entries: prev.entries.filter(row => row.id !== id)
    }))
  }

  const handleActionChange = (row: DerivedColumnEntry, rawValue: string) => {
    if (rawValue === '__add__') {
      updateEntry(row.id, { action: 'add', replaceColumnLineageId: undefined, replaceColumnName: undefined })
      return
    }
    const target = upstreamColumns.find(c => c.lineageId === rawValue || c.name === rawValue)
    const nextType = target?.dataType ?? row.dataType
    const facets = normalizeDerivedColumnFacets(nextType, {
      length: target?.length ?? row.length,
      precision: target?.precision ?? row.precision,
      scale: target?.scale ?? row.scale,
      codePage: row.codePage
    }, true)
    updateEntry(row.id, {
      action: 'replace',
      replaceColumnLineageId: target?.lineageId ?? rawValue,
      replaceColumnName: target?.name ?? rawValue,
      name: target?.name ?? rawValue,
      dataType: nextType,
      length: facets.length,
      precision: facets.precision,
      scale: facets.scale,
      codePage: facets.codePage
    })
  }

  const handleOpenFx = async (row: DerivedColumnEntry) => {
    const res = await openExpressionEditor({
      projectId: projectId ?? packageId,
      packageId,
      targetLabel: config.name || component.name,
      propertyName: row.action === 'replace' ? `Replace ${row.replaceColumnName || row.name}` : row.name || 'Derived Column',
      initialExpression: row.expression,
      variables: exprVars
    })
    if (res.accepted) {
      updateEntry(row.id, { expression: res.expression })
    }
  }

  const handleSave = () => {
    onApply(applyDerivedColumnConfig(component, config))
  }

  return <div className="ssis-ed-shell">
    <div className="ssis-ed-body">
      <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Transform Name</span>
            <input
              type="text"
              className="ui-field"
              aria-label="Derived Column Name"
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
              aria-label="Derived Column Description"
              maxLength={4096}
              value={config.description}
              onChange={event => setConfig(prev => ({ ...prev, description: event.target.value }))}
            />
          </label>
        </div>

        {upstreamColumns.length > 0 && <div className="ssis-ed-chips-bar" aria-label="Available upstream columns">
          <span className="ssis-ed-chips-label">Upstream Columns ({upstreamColumns.length}):</span>
          <div className="ssis-ed-chips">
            {upstreamColumns.slice(0, 14).map(col => <span key={col.lineageId} className="ssis-pill neutral ssis-ed-mono">
              [{col.name}] · {col.formattedType}
            </span>)}
            {upstreamColumns.length > 14 && <span className="ssis-pill neutral">+{upstreamColumns.length - 14} more</span>}
          </div>
        </div>}

        <div className="ssis-ed-section-head">
          <div>
            <strong>Derived Columns</strong>
            <span className="ssis-ed-hint">Add new computed output columns or replace upstream columns in place using SSIS expressions.</span>
          </div>
          <button type="button" className="ui-button" data-control-variant="secondary" onClick={addEntry}>
            <Icon name="add" />
            <span>Add Derived Column</span>
          </button>
        </div>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table ssis-ed-dc-table">
            <thead>
              <tr>
                <th>Column Name</th>
                <th>Derived Column Action</th>
                <th>SSIS Expression</th>
                <th>Data Type</th>
                <th>Len / Prec / Scale / CP</th>
                <th>Error / Truncation</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {config.entries.length === 0 ? <tr>
                <td colSpan={7} className="ssis-ed-empty-cell">No derived columns defined yet. Click Add Derived Column to create one.</td>
              </tr> : config.entries.map(row => {
                const dtMeta = ssisDataTypes.find(d => d.code === row.dataType)
                const actionVal = row.action === 'add' ? '__add__' : (row.replaceColumnLineageId || row.replaceColumnName || '__add__')
                return <tr key={row.id}>
                  <td>
                    <input
                      type="text"
                      className="ui-field ssis-ed-mono ssis-ed-col-name"
                      aria-label="Derived column name"
                      disabled={row.action === 'replace'}
                      value={row.name}
                      onChange={event => updateEntry(row.id, { name: event.target.value })}
                    />
                  </td>
                  <td>
                    <select
                      className="ui-field ssis-ed-action-select"
                      aria-label="Derived column action"
                      value={actionVal}
                      onChange={event => handleActionChange(row, event.target.value)}
                    >
                      <option value="__add__">Add as new column</option>
                      {upstreamColumns.map(col => <option key={col.lineageId} value={col.lineageId}>
                        Replace &apos;{col.name}&apos;
                      </option>)}
                      {row.action === 'replace' && actionVal !== '__add__' && !upstreamColumns.some(c => c.lineageId === actionVal) && (
                        <option value={actionVal}>Replace &apos;{row.replaceColumnName || row.name}&apos;</option>
                      )}
                    </select>
                  </td>
                  <td>
                    <div className="ssis-ed-expr-cell">
                      <input
                        type="text"
                        className="ui-field ssis-ed-mono"
                        aria-label="Derived column expression"
                        placeholder="[GrossAmt] - [CostAmt]"
                        value={row.expression}
                        onChange={event => updateEntry(row.id, { expression: event.target.value })}
                      />
                      <button
                        type="button"
                        className={`ssis-ed-fx-btn${row.expression ? ' has-expr' : ''}`}
                        aria-label={`Edit expression for ${row.name || 'derived column'}`}
                        title="Open SSIS Expression Editor"
                        onClick={() => { void handleOpenFx(row) }}
                      >
                        <Icon name="ssis-expression" />
                      </button>
                    </div>
                  </td>
                  <td>
                    <select
                      className="ui-field ssis-ed-type-select"
                      aria-label="Derived column data type"
                      value={row.dataType}
                      onChange={event => {
                        const nextType = event.target.value
                        const facets = normalizeDerivedColumnFacets(nextType, row, true)
                        updateEntry(row.id, {
                          dataType: nextType,
                          length: facets.length,
                          precision: facets.precision,
                          scale: facets.scale,
                          codePage: facets.codePage
                        })
                      }}
                    >
                      {ssisDataTypes.map(dt => <option key={dt.code} value={dt.code}>{dt.label}</option>)}
                    </select>
                  </td>
                  <td>
                    <div className="ssis-ed-type-nums">
                      {dtMeta?.hasLength && <input
                        type="number"
                        className="ui-field ssis-ed-num-sm"
                        aria-label="Column length"
                        title="Length"
                        placeholder="Len"
                        min={0}
                        max={4000}
                        value={row.length ?? ''}
                        onChange={e => updateEntry(row.id, { length: e.target.value ? Number.parseInt(e.target.value, 10) : undefined })}
                      />}
                      {dtMeta?.hasPrecision && <input
                        type="number"
                        className="ui-field ssis-ed-num-sm"
                        aria-label="Column precision"
                        title="Precision"
                        placeholder="Prec"
                        min={1}
                        max={38}
                        value={row.precision ?? ''}
                        onChange={e => updateEntry(row.id, { precision: e.target.value ? Number.parseInt(e.target.value, 10) : undefined })}
                      />}
                      {dtMeta?.hasScale && <input
                        type="number"
                        className="ui-field ssis-ed-num-sm"
                        aria-label="Column scale"
                        title="Scale"
                        placeholder="Scale"
                        min={0}
                        max={38}
                        value={row.scale ?? ''}
                        onChange={e => updateEntry(row.id, { scale: e.target.value ? Number.parseInt(e.target.value, 10) : undefined })}
                      />}
                      {dtMeta?.hasCodePage && <input
                        type="number"
                        className="ui-field ssis-ed-num-sm"
                        aria-label="Column code page"
                        title="Code Page"
                        placeholder="1252"
                        min={0}
                        max={65001}
                        value={row.codePage ?? ''}
                        onChange={e => updateEntry(row.id, { codePage: e.target.value ? Number.parseInt(e.target.value, 10) : 1252 })}
                      />}
                      {!dtMeta?.hasLength && !dtMeta?.hasPrecision && !dtMeta?.hasScale && !dtMeta?.hasCodePage && (
                        <span className="ssis-ed-muted">—</span>
                      )}
                    </div>
                  </td>
                  <td>
                    <div className="ssis-ed-disp-pair">
                      <select
                        className="ui-field"
                        aria-label="Error row disposition"
                        title="Error Row Disposition"
                        value={row.errorRowDisposition}
                        onChange={e => updateEntry(row.id, { errorRowDisposition: e.target.value as SsisErrorDisposition })}
                      >
                        {ssisErrorDispositions.map(d => <option key={d} value={d}>Err: {d}</option>)}
                      </select>
                      <select
                        className="ui-field"
                        aria-label="Truncation row disposition"
                        title="Truncation Row Disposition"
                        value={row.truncationRowDisposition}
                        onChange={e => updateEntry(row.id, { truncationRowDisposition: e.target.value as SsisErrorDisposition })}
                      >
                        {ssisErrorDispositions.map(d => <option key={d} value={d}>Trunc: {d}</option>)}
                      </select>
                    </div>
                  </td>
                  <td className="ssis-ed-actions-cell">
                    <button
                      type="button"
                      className="ui-button icon-button"
                      aria-label="Remove derived column"
                      onClick={() => removeEntry(row.id)}
                    >
                      <Icon name="trash" />
                    </button>
                  </td>
                </tr>
              })}
            </tbody>
          </table>
        </div>
      </div>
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
