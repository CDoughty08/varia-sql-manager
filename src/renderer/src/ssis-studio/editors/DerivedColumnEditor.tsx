// Calm Pro native Data Flow Derived Column Editor (PR 3C-1).
// Supports Add as new column / Replace '<inputColumn>', SSIS Expression + live PR 2B fx ExpressionEditorModal,
// Data Type / Length / Precision / Scale / Code Page, and Error / Truncation Row Disposition.
import { useMemo } from 'react'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import {
  applyDerivedColumnConfig,
  formatSsisDataTypeOptionLabel,
  normalizeDerivedColumnFacets,
  parseDerivedColumnConfig,
  ssisDataTypeFacetMeta,
  ssisDataTypes,
  ssisErrorDispositions,
  type DerivedColumnConfig,
  type DerivedColumnEntry,
  type SsisErrorDisposition
} from '../../../../shared/ssis-studio/editor-codecs'
import type { SsisExpressionVariableRef } from '../../../../shared/ssis-studio/expression-hook'
import DialogFooter from '../../kit/DialogFooter'
import Icon from '../../Icon'
import { uniqueName } from './unique-name'
import ObjectNameField, { useObjectNameCheck, type SsisNameProblem } from './ObjectNameField'
import { useExpressionOpener, useItemState, useRegisterSsisEditorApply } from './editor-apply-context'

export interface DerivedColumnEditorProps {
  readonly component: SsisDataFlowComponentDto
  readonly upstreamColumns: readonly SsisDataFlowColumnDto[]
  readonly projectId?: string
  readonly packageId: string
  readonly nameProblem?: SsisNameProblem
  readonly onApply: (updated: SsisDataFlowComponentDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
}

type FacetField = 'length' | 'precision' | 'scale' | 'codePage'

export default function DerivedColumnEditor({
  component,
  upstreamColumns,
  projectId,
  packageId,
  nameProblem,
  onApply,
  onCancel,
  onDirtyChange
}: DerivedColumnEditorProps) {
  const openExpression = useExpressionOpener()
  const [config, setConfig] = useItemState<DerivedColumnConfig>(() => {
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

  const getFacetText = (row: DerivedColumnEntry, field: FacetField): string => {
    const key = facetKey(row.id, field)
    if (key in facetDrafts) return facetDrafts[key]!
    return row[field] !== undefined ? String(row[field]) : ''
  }

  const handleFacetChange = (row: DerivedColumnEntry, field: FacetField, raw: string, min: number, max: number) => {
    const key = facetKey(row.id, field)
    setFacetDrafts(prev => ({ ...prev, [key]: raw }))
    const trimmed = raw.trim()
    if (trimmed === '') {
      if (field !== 'codePage') {
        updateEntry(row.id, { [field]: undefined })
      }
      return
    }
    const parsed = Number.parseInt(trimmed, 10)
    if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
      updateEntry(row.id, { [field]: parsed })
    }
  }

  const handleFacetBlur = (row: DerivedColumnEntry, field: FacetField, min: number, max: number, emptyDefault?: number) => {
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
    updateEntry(row.id, { [field]: nextVal })
    setFacetDrafts(prev => {
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const exprVars = useMemo<readonly SsisExpressionVariableRef[]>(
    () => upstreamColumns.map(col => ({
      scope: 'Column',
      name: col.name,
      dataType: col.formattedType
    })),
    [upstreamColumns]
  )

  const addEntry = () => {
    onDirtyChange?.(true)
    const next: DerivedColumnEntry = {
      id: `dc-${crypto.randomUUID()}`,
      name: uniqueName('DerivedColumn', config.entries.length + 1, [...config.entries, ...upstreamColumns].map(column => column.name)),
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
    onDirtyChange?.(true)
    setConfig(prev => ({
      ...prev,
      entries: prev.entries.map(row => row.id === id ? { ...row, ...patch } : row)
    }))
  }

  const removeEntry = (id: string) => {
    onDirtyChange?.(true)
    clearRowFacetDrafts(id)
    setConfig(prev => ({
      ...prev,
      entries: prev.entries.filter(row => row.id !== id)
    }))
  }

  const handleActionChange = (row: DerivedColumnEntry, rawValue: string) => {
    clearRowFacetDrafts(row.id)
    if (rawValue === '__add__') {
      updateEntry(row.id, {
        action: 'add',
        replaceColumnLineageId: undefined,
        replaceColumnName: undefined,
        lineageId: undefined
      })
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
      lineageId: target?.lineageId ?? rawValue,
      name: target?.name ?? rawValue,
      dataType: nextType,
      length: facets.length,
      precision: facets.precision,
      scale: facets.scale,
      codePage: facets.codePage
    })
  }

  const handleOpenFx = async (row: DerivedColumnEntry) => {
    const res = await openExpression({
      projectId: projectId ?? packageId,
      packageId,
      scopeId: component.refId,
      targetLabel: config.name || component.name,
      propertyName: row.action === 'replace' ? `Replace ${row.replaceColumnName || row.name}` : row.name || 'Derived Column',
      initialExpression: row.expression,
      variables: exprVars
    })
    if (res.accepted) {
      updateEntry(row.id, { expression: res.expression })
    }
  }

  const nameCheck = useObjectNameCheck(config.name, nameProblem)
  const buildUpdated = () => applyDerivedColumnConfig(component, config)
  const handleSave = (): boolean => {
    if (nameCheck.refuse()) return false
    onApply(buildUpdated())
    return true
  }
  useRegisterSsisEditorApply(handleSave, buildUpdated)

  return <div className="ssis-ed-shell">
    <div className="ssis-ed-body">
      <div className="ssis-ed-stack">
        <div className="ssis-ed-grid-2">
          <ObjectNameField label="Transform Name" ariaLabel="Derived Column Name" value={config.name} check={nameCheck} onChange={name => setConfig(prev => ({ ...prev, name }))} />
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
                <th className="ssis-ed-dc-expr-col">SSIS Expression</th>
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
                const dtMeta = ssisDataTypeFacetMeta(row.dataType)
                const hasKnownType = ssisDataTypes.some(d => d.code === row.dataType)
                const maxLen = dtMeta.maxLength ?? 4000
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
                      title={row.action === 'add' ? 'Add as new column' : `Replace '${row.replaceColumnName || row.name}'`}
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
                  <td className="ssis-ed-dc-expr-col">
                    <div className="ssis-ed-expr-cell">
                      <input
                        type="text"
                        className="ui-field ssis-ed-mono"
                        aria-label="Derived column expression"
                        placeholder="[GrossAmt] - [CostAmt]"
                        title={row.expression || undefined}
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
                      title={ssisDataTypes.find(d => d.code === row.dataType)?.label ?? formatSsisDataTypeOptionLabel(row.dataType)}
                      value={row.dataType}
                      onChange={event => {
                        const nextType = event.target.value
                        clearRowFacetDrafts(row.id)
                        const nextMeta = ssisDataTypeFacetMeta(nextType)
                        const facets = normalizeDerivedColumnFacets(nextType, row, true)
                        const clampedLength = facets.length !== undefined && nextMeta.maxLength !== undefined
                          ? Math.min(nextMeta.maxLength, facets.length)
                          : facets.length
                        updateEntry(row.id, {
                          dataType: nextType,
                          length: clampedLength,
                          precision: facets.precision,
                          scale: facets.scale,
                          codePage: facets.codePage
                        })
                      }}
                    >
                      {ssisDataTypes.map(dt => <option key={dt.code} value={dt.code}>{dt.label}</option>)}
                      {!hasKnownType && row.dataType && <option value={row.dataType}>{formatSsisDataTypeOptionLabel(row.dataType)}</option>}
                    </select>
                  </td>
                  <td>
                    <div className="ssis-ed-type-nums">
                      {dtMeta.hasLength && <input
                        type="text"
                        inputMode="numeric"
                        className="ui-field ssis-ed-num-sm"
                        aria-label="Column length"
                        title={`Length (0-${maxLen})`}
                        placeholder="Len"
                        value={getFacetText(row, 'length')}
                        onChange={e => handleFacetChange(row, 'length', e.target.value, 0, maxLen)}
                        onBlur={() => handleFacetBlur(row, 'length', 0, maxLen)}
                      />}
                      {dtMeta.hasPrecision && <input
                        type="text"
                        inputMode="numeric"
                        className="ui-field ssis-ed-num-sm"
                        aria-label="Column precision"
                        title="Precision"
                        placeholder="Prec"
                        value={getFacetText(row, 'precision')}
                        onChange={e => handleFacetChange(row, 'precision', e.target.value, 1, 38)}
                        onBlur={() => handleFacetBlur(row, 'precision', 1, 38)}
                      />}
                      {dtMeta.hasScale && <input
                        type="text"
                        inputMode="numeric"
                        className="ui-field ssis-ed-num-sm"
                        aria-label="Column scale"
                        title="Scale"
                        placeholder="Scale"
                        value={getFacetText(row, 'scale')}
                        onChange={e => handleFacetChange(row, 'scale', e.target.value, 0, 38)}
                        onBlur={() => handleFacetBlur(row, 'scale', 0, 38)}
                      />}
                      {dtMeta.hasCodePage && <input
                        type="text"
                        inputMode="numeric"
                        className="ui-field ssis-ed-num-sm"
                        aria-label="Column code page"
                        title="Code Page"
                        placeholder="1252"
                        value={getFacetText(row, 'codePage')}
                        onChange={e => handleFacetChange(row, 'codePage', e.target.value, 0, 65001)}
                        onBlur={() => handleFacetBlur(row, 'codePage', 0, 65001, 1252)}
                      />}
                      {!dtMeta.hasLength && !dtMeta.hasPrecision && !dtMeta.hasScale && !dtMeta.hasCodePage && (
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

    <DialogFooter className="ssis-ed-footer" trailing={<>
      <button type="button" className="ui-button primary" onClick={handleSave}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
    </>} />
  </div>
}
