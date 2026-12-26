// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import FilterDialog from '../src/renderer/src/explorer/FilterDialog'
import { folderSpecs } from '../src/shared/explorer/catalog'
import { dateOpLabels, draftFilter, filterDraft, textOpLabels, type FilterDraft } from '../src/renderer/src/explorer/filter-form'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const tables = folderSpecs.tables.filter!, logins = folderSpecs.logins.filter!, jobs = folderSpecs.agentJobs.filter!
const draft = (rows: Partial<{ [K in keyof FilterDraft]: Partial<FilterDraft[K]> }>): FilterDraft => {
  const base = filterDraft()
  return { name: { ...base.name, ...rows.name }, schema: { ...base.schema, ...rows.schema }, owner: { ...base.owner, ...rows.owner }, created: { ...base.created, ...rows.created }, category: { ...base.category, ...rows.category } }
}

describe('Filter Settings form', () => {
  it('starts from the folder\'s filter, else Contains and Equals with no values, in SSMS\'s words', () => {
    expect(filterDraft()).toEqual({ name: { op: 'contains', value: '', value2: '' }, schema: { op: 'contains', value: '', value2: '' }, owner: { op: 'contains', value: '', value2: '' }, created: { op: 'equals', value: '', value2: '' }, category: { op: 'contains', value: '', value2: '' } })
    expect(filterDraft({ name: { op: 'equals', value: 'Orders' }, created: { op: 'between', value: '2026-01-01', value2: '2026-02-01' } })).toMatchObject({
      name: { op: 'equals', value: 'Orders', value2: '' }, created: { op: 'between', value: '2026-01-01', value2: '2026-02-01' }, schema: { value: '' }
    })
    expect(Object.values(textOpLabels)).toEqual(['Contains', 'Equals', 'Does not contain'])
    expect(Object.values(dateOpLabels)).toEqual(['Equals', 'Less than', 'Less than or equal', 'Greater than', 'Greater than or equal', 'Between', 'Not between'])
  })
  it('sets the rows that have values, verbatim, combined; no values clears the filter', () => {
    expect(draftFilter(draft({}), tables)).toEqual({ ok: true, filter: undefined })
    expect(draftFilter(draft({ name: { value: ' Ord ' }, schema: { op: 'notContains', value: 'sys' }, created: { op: 'between', value: '2026-01-01', value2: '2026-01-31' } }), tables)).toEqual({ ok: true, filter: {
      name: { op: 'contains', value: ' Ord ' }, schema: { op: 'notContains', value: 'sys' }, created: { op: 'between', value: '2026-01-01', value2: '2026-01-31' }
    } })
    // A second date only counts for a range; a property the folder does not allow is ignored.
    expect(draftFilter(draft({ created: { op: 'lessThan', value: '2026-03-01', value2: '2026-04-01' }, schema: { value: 'dbo' } }), logins)).toEqual({ ok: true, filter: { created: { op: 'lessThan', value: '2026-03-01' } } })
  })
  it('filters the Jobs folder by category, which no other folder offers', () => {
    expect(jobs).toEqual(['name', 'owner', 'created', 'category'])
    expect(draftFilter(draft({ category: { op: 'equals', value: '[Uncategorized (Local)]' } }), jobs)).toEqual({ ok: true, filter: { category: { op: 'equals', value: '[Uncategorized (Local)]' } } })
    expect(draftFilter(draft({ category: { value: 'Report' } }), tables)).toEqual({ ok: true, filter: undefined })
    expect(Object.entries(folderSpecs).filter(([, spec]) => spec.filter?.includes('category')).map(([id]) => id)).toEqual(['agentJobs'])
  })
  it('says what is wrong with a date in a line that is always there, so it is heard with the focus already in that date', async () => {
    const setFilter = vi.fn(), filter = { created: { op: 'between', value: '2026-01-01' } }
    const explorer = { node: () => ({ id: 1, label: 'Tables' }), filterProperties: () => tables, filter: () => filter, setFilter }
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    try {
      await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { explorer } as unknown as Workbench, children: createElement(FilterDialog, { folderId: 1 }) })) })
      const line = host.querySelector('.filter-problem')!, second = host.querySelector<HTMLInputElement>('[aria-label$=", second date"]')!
      expect([line.getAttribute('role'), line.textContent]).toEqual(['status', ''])
      second.focus()
      await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
      expect([host.querySelector('.filter-problem') === line, line.textContent, document.activeElement === second, second.getAttribute('aria-describedby') === line.id]).toEqual([true, 'Enter the second date.', true, true])
      expect(setFilter).not.toHaveBeenCalled()
    } finally { await act(async () => { root.unmount() }); host.remove() }
  })
  it('names the row of each problem', () => {
    expect(draftFilter(draft({ created: { op: 'between', value: '2026-01-01' } }), tables)).toEqual({ ok: false, problems: { created: { field: 'value2', message: 'Enter the second date.' } } })
    expect(draftFilter(draft({ created: { op: 'notBetween', value2: '2026-01-01' } }), tables)).toEqual({ ok: false, problems: { created: { field: 'value', message: 'Enter the first date.' } } })
    expect(draftFilter(draft({ created: { op: 'between', value: '2026-02-01', value2: '2026-01-01' } }), tables)).toEqual({ ok: false, problems: { created: { field: 'value2', message: 'The second date cannot be before the first.' } } })
    expect(draftFilter(draft({ created: { value: '1700-01-01' } }), tables)).toEqual({ ok: false, problems: { created: { field: 'value', message: 'Enter a date from 1753-01-01 to 9999-12-31.' } } })
    expect(draftFilter(draft({ created: { value: '275760-01-01' } }), tables)).toEqual({ ok: false, problems: { created: { field: 'value', message: 'Enter a date from 1753-01-01 to 9999-12-31.' } } })
    expect(draftFilter(draft({ name: { value: 'x'.repeat(129) }, owner: { value: 'dbo' } }), tables)).toEqual({ ok: false, problems: { name: { field: 'value', message: 'At most 128 UTF-16 code units.' } } })
  })
})
