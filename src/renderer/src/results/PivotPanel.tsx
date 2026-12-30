import { useId, useLayoutEffect, useRef, type ChangeEvent } from 'react'
import type { PivotAggregate, PivotValueSpec, ResultColumn } from '../../../shared/contracts'
import { limits as wire } from '../../../shared/ipc/wire/protocol'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { sqlTypeLabel } from '../grid/measure'
import Icon from '../Icon'
import { aggregateFits, columnGroupLimit, emptyDraft, fitDraft, isNumericColumn, pivotAggregates, pivotColumns, pivotFacts, valueLabel, type PivotDraft } from './pivot'
import { pivotable, windowedPivotText } from './PivotService'
import { entryName, entryOf, pivotName, type TabResults } from './ResultsService'
import { formatCount, resultRows } from './status'

export const pivotPanelWidth = 280

const nameOf = (column: ResultColumn | undefined) => column?.name || '(No column name)'

/**
 * The pivot builder, beside the stacked grids (as the column profile is). It belongs to one group and names that group's
 * Table as its source (there is nothing to pick: it follows the grid that last had the focus, PivotService), then the row
 * groups (in order), the column group and the values, then Build Pivot, which shows the pivot under the Table, in place of
 * the Pivot the group had once the new one is built. It reads the Table's rows as its grid shows them, sorted and filtered. Only aggregates that
 * suit a column are offered for it: Sum and Average need numbers.
 */
export default function PivotPanel({ tabId, tab }: { tabId: string; tab: TabResults }) {
  const { pivot, results } = useWorkbench()
  const state = useServiceSnapshot(pivot).tabs[tabId]
  useServiceSnapshot(results)
  const ids = useId()
  const errorRef = useRef<HTMLDivElement>(null), error = state?.error
  // A refused build says why under Columns, which the fields can be scrolled away from: the section, or in a short form the
  // choice and as much of the reason as fits under it, show.
  useLayoutEffect(() => {
    const reason = errorRef.current
    if (!error || !reason) return
    for (const part of [reason.parentElement, reason, reason.previousElementSibling]) part?.scrollIntoView({ block: 'nearest' })
  }, [error])
  if (!state) return null
  const entry = entryOf(tab.sets, state.source)
  const columns = entry?.descriptor.columns ?? []
  const draft = entry ? fitDraft(state.draft, columns) : emptyDraft
  const usable = pivotColumns(columns)
  const sort = entry ? results.sortOf(tabId, entry.key) : undefined
  const viewed = !!sort?.view
  // A sort or filter still being built: the pivot waits for the rows the grid is about to show.
  const sorting = !!sort && (sort.sorting || sort.stale || !sort.view)
  const set = (next: Partial<PivotDraft>) => pivot.setDraft(tabId, { ...draft, ...next })
  const setValue = (at: number, value: PivotValueSpec) => set({ values: draft.values.map((item, index) => index === at ? value : item) })
  const chooseAggregate = (at: number, aggregate: PivotAggregate) => {
    const current = draft.values[at]
    const column = current.column !== undefined && aggregateFits(aggregate, columns[current.column]) ? current.column
      : aggregate === 'count' ? current.column : usable.find(index => aggregateFits(aggregate, columns[index]))
    setValue(at, column === undefined ? { aggregate: 'count' } : { aggregate, column })
  }
  const chooseColumn = (at: number, event: ChangeEvent<HTMLSelectElement>) => {
    const current = draft.values[at]
    if (event.target.value === '') return setValue(at, { aggregate: 'count' })
    const column = Number(event.target.value)
    setValue(at, { aggregate: aggregateFits(current.aggregate, columns[column]) ? current.aggregate : 'count', column })
  }
  const move = (at: number, by: number) => {
    const rows = [...draft.rows]
    const [moved] = rows.splice(at, 1)
    rows.splice(at + by, 0, moved)
    set({ rows })
  }
  const anyNumeric = usable.some(index => isNumericColumn(columns[index]))
  const can = !!entry && pivot.canPivot(tabId, entry.key)
  // The Pivot a build replaces, by its own title (fixed when it was made), as its tab and close button say it.
  const shown = entryOf(tab.sets, state.pivot), built = shown ? entryName(shown) : pivotName(state.sourceName ?? (entry ? entryName(entry) : ''))
  const facts = entry ? pivotFacts(resultRows(entry.handle.getSnapshot()), sort?.view?.rows) : ''
  // Busy is the draft's controls only: the foot's live notes (waiting, the backend busy) are announced while it builds.
  const waiting = state.queued === 'place' ? 'Waiting for other pivots and comparisons to finish: four build at once.' : state.queued === 'busy' ? 'The backend is busy, so the pivot is asked again in a moment.' : undefined
  return <aside className="profile-panel pivot-panel" style={{ flexBasis: pivotPanelWidth }} aria-label="Pivot">
    <div className="profile-head">
      <span className="profile-title">Pivot</span>
      <span className="profile-facts" title={facts}>{facts}</span>
      <button type="button" className="icon-button" aria-label="Close Pivot" title="Close Pivot" onClick={() => pivot.close(tabId)}><Icon name="close" /></button>
    </div>
    {/* Without the group (a new run has yet to return it) there are no columns to edit a draft over: the group's kept
        draft waits for them, and these controls take no input meanwhile. */}
    <div className="pivot-body" inert={!entry} aria-busy={state.running || undefined}>
      {/* The group it belongs to; a result a new run has yet to return is still named. The service names it, with its
          number when another result has its name. */}
      <div className="pivot-field" role="group" aria-label="Pivot source">
        <span>Source</span>
        <span className="pivot-source" aria-live="polite">{state.sourceName ?? (entry ? entryName(entry) : '')}</span>
      </div>
      <section className="pivot-section" aria-labelledby={ids + 'rows'}>
        <h3 id={ids + 'rows'}>Rows</h3>
        {draft.rows.length === 0 && <div className="pivot-hint">No row groups: the pivot is one row.</div>}
        <ul className="pivot-list">
          {draft.rows.map((column, at) => <li key={column}>
            <span className="pivot-name" title={`${nameOf(columns[column])} (${sqlTypeLabel(columns[column])})`}>{nameOf(columns[column])}</span>
            <button type="button" className="icon-button" aria-label={`Move ${nameOf(columns[column])} up`} title="Move Up" disabled={at === 0} onClick={() => move(at, -1)}><Icon name="arrow-up" /></button>
            <button type="button" className="icon-button" aria-label={`Move ${nameOf(columns[column])} down`} title="Move Down" disabled={at === draft.rows.length - 1} onClick={() => move(at, 1)}><Icon name="arrow-down" /></button>
            <button type="button" className="icon-button" aria-label={`Remove Row Group ${nameOf(columns[column])}`} title="Remove" onClick={() => set({ rows: draft.rows.filter(item => item !== column) })}><Icon name="close" /></button>
          </li>)}
        </ul>
        <select className="ui-field" aria-label="Add Row Group" value="" disabled={draft.rows.length >= wire.pivot.maxRowFields}
          onChange={event => { if (event.target.value !== '') set({ rows: [...draft.rows, Number(event.target.value)] }) }}>
          <option value="">{draft.rows.length >= wire.pivot.maxRowFields ? `At most ${wire.pivot.maxRowFields} row groups` : 'Add a row group…'}</option>
          {usable.filter(column => !draft.rows.includes(column) && column !== draft.column).map(column => <option key={column} value={column}>{nameOf(columns[column])}</option>)}
        </select>
      </section>
      <section className="pivot-section" aria-labelledby={ids + 'columns'}>
        <h3 id={ids + 'columns'}>Columns</h3>
        <select className="ui-field" aria-label="Column Group" value={draft.column ?? ''} onChange={event => set({ column: event.target.value === '' ? undefined : Number(event.target.value) })}>
          <option value="">(None)</option>
          {usable.filter(column => !draft.rows.includes(column)).map(column => <option key={column} value={column}>{nameOf(columns[column])}</option>)}
        </select>
        {state.error && <div ref={errorRef} className="profile-note error" role="status">{state.error}</div>}
        {draft.column !== undefined && <div className="pivot-hint">A column per distinct value, then a Total. A column with more than {formatCount(columnGroupLimit(draft.rows.length, draft.values.length))} values is refused.</div>}
      </section>
      <section className="pivot-section" aria-labelledby={ids + 'values'}>
        <h3 id={ids + 'values'}>Values</h3>
        <ul className="pivot-list">
          {draft.values.map((value, at) => <li key={at} className="pivot-value" title={valueLabel(value, columns)}>
            <select className="ui-field" aria-label={`Value ${at + 1} aggregate`} value={value.aggregate} onChange={event => chooseAggregate(at, event.target.value as PivotAggregate)}>
              {pivotAggregates.map(item => <option key={item.aggregate} value={item.aggregate} disabled={(item.aggregate === 'sum' || item.aggregate === 'avg') && !anyNumeric}>{item.label}</option>)}
            </select>
            <select className="ui-field" aria-label={`Value ${at + 1} column`} value={value.column ?? ''} onChange={event => chooseColumn(at, event)}>
              {value.aggregate === 'count' && <option value="">(Rows)</option>}
              {usable.map(column => <option key={column} value={column} disabled={!aggregateFits(value.aggregate, columns[column])}>{nameOf(columns[column])}</option>)}
            </select>
            <button type="button" className="icon-button" aria-label={`Remove Value ${at + 1}`} title="Remove" disabled={draft.values.length === 1}
              onClick={() => set({ values: draft.values.filter((_, index) => index !== at) })}><Icon name="close" /></button>
          </li>)}
        </ul>
        <button type="button" className="ui-button" data-control-variant="secondary" disabled={draft.values.length >= wire.pivot.maxValues} onClick={() => set({ values: [...draft.values, { aggregate: 'count' }] })}><Icon name="add" /> Add Value</button>
      </section>
      {/* Explanations go with the fields, so the foot, which never scrolls, keeps its height as they come and go. */}
      {viewed && <div className="profile-note">The pivot reads the rows as the grid shows them, sorted and filtered.</div>}
      {entry && state.pivot !== undefined && <div className="profile-note">{state.running ? `${built} stays as it is until the new one is built.` : `Building again replaces ${built} once the new one is built.`}</div>}
    </div>
    <div className="pivot-foot">
      {!entry ? <div className="profile-note">{state.sourceName ? `${state.sourceName} is not among these results.` : 'None of these results can be pivoted.'}</div>
        : !pivotable(entry) && !state.running ? <div className="profile-note">{entry.handle.getSnapshot().residence === 'remote' ? windowedPivotText : entry.handle.getSnapshot().state === 'complete' ? 'This result cannot be pivoted.' : 'Pivot this result after it finishes loading.'}</div> : null}
      {entry && pivotable(entry) && sorting && !state.running && <div className="profile-note">Pivot after the grid finishes sorting and filtering.</div>}
      {/* Mounted while the builder is, so a note added to it is announced. */}
      <div role="status">{waiting && <div className="profile-note">{waiting}</div>}</div>
      {state.running
        ? <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => pivot.cancel(tabId)}>Cancel</button>
        : <button type="button" className="ui-button primary" disabled={!can} onClick={() => void pivot.run(tabId)}>Build Pivot</button>}
    </div>
  </aside>
}
