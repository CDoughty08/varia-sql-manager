// @vitest-environment happy-dom
// An incomplete result's grid says so in its strip, unless its host already says why (Preview Rows' notice): the real
// ResultGrid is mounted over a set the run left incomplete.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { QueryResult } from '../src/shared/contracts'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { LocalGrid } from '../src/renderer/src/grid/LocalGrid'
import ResultGrid from '../src/renderer/src/grid/ResultGrid'
import { outputTarget } from '../src/renderer/src/menus/targets'
import DataViewerGrid from '../src/renderer/src/ssis-studio/DataViewerGrid'
import type { ResultSetEntry } from '../src/renderer/src/results/ResultsService'
import { cancelledSentence } from '../src/renderer/src/results/status'
import { deferred } from './fixtures/documents'
import { descriptor, summaryOf } from './fixtures/results'
import { connectionInfo, connectionOptions, queryOutput, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted = new Set<() => void>()
afterEach(() => {
  for (const unmount of mounted) unmount()
  mounted.clear()
  document.body.replaceChildren()
})

describe('an incomplete result\'s grid', () => {
  const mount = async (value: Partial<QueryResult>) => {
    const f = workbenchFixture()
    mounted.add(f.dispose)
    f.connections.add(connectionInfo('server-a'), connectionOptions)
    const tab = f.documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'server-a')
    const run = deferred<{ ok: true; value: QueryResult }>()
    f.api.execute.mockReturnValueOnce(run.promise)
    const executed = f.queries.execute()
    const queryId = f.queries.getSnapshot()[tab.id].running!.queryId
    const set = descriptor(1, { index: 0, rowsRead: 3, rowsStored: 3, rowsAvailable: 3, state: 'complete', incomplete: true })
    f.resultClient.emit(queryId, { type: 'resultSet.opened', descriptor: set })
    await act(async () => { run.resolve({ ok: true, value: { ...queryOutput, ...value, resultSets: [set] } }); await executed })
    const entry = f.results.getSnapshot()[tab.id].sets[0]
    return async (incompleteNoted = false, later?: string) => {
      const container = document.body.appendChild(document.createElement('div'))
      const root = createRoot(container)
      mounted.add(() => act(() => root.unmount()))
      await act(async () => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultGrid, { tabId: tab.id, entry, count: 1, focused: false, incompleteNoted, onFocus: () => {} }) })))
      if (later) {
        await act(async () => { f.results.addMessage(tab.id, later, 'error') })
        expect(f.results.getSnapshot()[tab.id].messages.at(-1)!.text).toBe(later)
      }
      return container.textContent ?? ''
    }
  }
  it('says how it stopped unless its host notes why', async () => {
    const strip = await mount({ status: 'failed' })
    const text = 'An error stopped this result before its last row. See Messages.'
    expect(await strip()).toContain(text)
    expect(await strip(true)).not.toContain(text)
  })
  it('says a canceled run\'s rows are those read before the cancel, with nothing to look up in Messages', async () => {
    const strip = await mount({ status: 'cancelled', messages: [{ text: 'half way', kind: 'print' }, { text: cancelledSentence, kind: 'error' }] })
    const text = await strip()
    expect(text).toContain('Canceled. These are the rows read before that.')
    expect(text).not.toContain('See Messages')
  })
  it('keeps saying so when an error is noted after the run ended, which stopped nothing', async () => {
    const later = 'Could not load the result into memory: Not enough memory.'
    const canceled = await mount({ status: 'cancelled', messages: [{ text: cancelledSentence, kind: 'error' }] })
    expect(await canceled(false, later)).toContain('Canceled. These are the rows read before that.')
    const timedOut = await mount({ status: 'timedOut', messages: [{ text: 'Execution timeout expired.', kind: 'error' }] })
    expect(await timedOut(false, later)).toContain('The query timed out. These are the rows read before that.')
  })
  it('says how each server of a multi-server run stopped, from that server\'s part of it alone', async () => {
    const f = workbenchFixture()
    mounted.add(f.dispose)
    const tab = f.documents.create('SQLQuery1.sql', 'SELECT 1', 'master')
    const targets = ['east', 'west', 'north'].map(targetKey => ({ targetKey, connectionId: targetKey, provider: 'sqlserver' as const, label: targetKey }))
    f.results.begin(tab.id, 'q', undefined, { multi: { mode: 'fireAndForget', targets } })
    const sets = targets.map(({ targetKey }, index) => descriptor(index + 1, { index, targetKey, rowsRead: 3, rowsStored: 3, rowsAvailable: 3, state: 'complete', incomplete: true }))
    const outcome = (place: number, status: 'cancelled' | 'failed') => ({ ...targets[place], status, batchesCompleted: 0, batchesTotal: 1, rowsAffected: 0, elapsedMs: 1, resultSetIds: [place + 1] })
    await f.results.finish(tab.id, 'q', { multiSummary: {
      status: 'cancelled', mode: 'fireAndForget', targets: [outcome(0, 'cancelled'), outcome(1, 'failed'), outcome(2, 'cancelled')], resultSets: sets, discardedResultSets: 0,
      messages: [
        { text: 'The query was canceled.', kind: 'error', targetKey: 'east' }, { text: 'Msg 8134\nDivide by zero error encountered.', kind: 'error', targetKey: 'west' },
        { text: 'Msg 50000\nNo.', kind: 'error', targetKey: 'north' }, { text: 'The query was canceled.', kind: 'error', targetKey: 'north' }
      ],
      messagesTruncated: false, elapsedMs: 1, budget: { usedBytes: 1, globalBytes: 1024, queryBytes: 1024, generation: 1, seq: 1 }, completedAt: '2026-12-01T00:00:00.0000000+00:00'
    } })
    const lines: (string | undefined)[] = []
    for (const target of targets) {
      const entry = f.results.getSnapshot()[tab.id].sets.find(set => set.descriptor.targetKey === target.targetKey)!
      const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
      mounted.add(() => act(() => root.unmount()))
      await act(async () => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultGrid, { tabId: tab.id, entry, count: 3, focused: false, onFocus: () => {} }) })))
      lines.push(container.querySelector('.rg-strip')?.textContent ?? undefined)
    }
    expect(lines).toEqual([
      expect.stringContaining('Canceled. These are the rows read before that.'), expect.stringContaining('An error stopped this result before its last row.'),
      expect.stringContaining('An error or the cancel stopped this result before its last row.')
    ])
  })
})

describe('the strip of a BigQuery result', () => {
  it('is plain where it only says where the rows are or that Preview Rows stops, and amber where a limit cut them', async () => {
    const f = workbenchFixture()
    mounted.add(f.dispose)
    // The load below never answers, so its progress is what the strip says.
    Object.assign(f.api, { remoteQuery: vi.fn(() => new Promise(() => {})) })
    f.connections.add({ ...connectionInfo('bq'), providerId: 'bigquery' }, { provider: 'bigquery', project: 'acme-analytics', authentication: 'gcloud' })
    const tab = f.documents.create('daily.sql', 'SELECT 1', 'sales', 'bq')
    const strip = async (set: ReturnType<typeof descriptor>, preview?: { project: string; dataset: string; table: string }) => {
      const run = deferred<{ ok: true; value: QueryResult }>()
      f.api.execute.mockReturnValueOnce(run.promise)
      const executed = f.queries.execute(tab.id, preview)
      await vi.waitFor(() => expect(f.queries.getSnapshot()[tab.id]?.running?.queryId).toBeDefined())
      f.resultClient.emit(f.queries.getSnapshot()[tab.id].running!.queryId, { type: 'resultSet.opened', descriptor: set })
      await act(async () => { run.resolve({ ok: true, value: { ...queryOutput, resultSets: [set] } }); await executed })
      const shown = f.results.getSnapshot()[tab.id], container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
      mounted.add(() => act(() => root.unmount()))
      await act(async () => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultGrid, { tabId: tab.id, entry: shown.sets[0], count: 1, focused: false, onFocus: () => {} }) })))
      const bar = container.querySelector('.rg-strip')!
      return { preview: shown.preview, plain: bar.classList.contains('plain'), text: bar.textContent }
    }
    const last = () => [...document.querySelectorAll('.rg-strip')].at(-1)!
    const cut = { index: 0, rowsRead: 5000, rowsStored: 1000, rowsAvailable: 1000, state: 'complete', truncated: 'rowLimit' } as const
    expect(await strip(descriptor(1, { index: 0, rowsRead: 5000, rowsStored: 0, rowsAvailable: 5000, state: 'complete', residence: 'remote', revision: 1, rowsTotal: 5000 })))
      .toEqual({ preview: undefined, plain: true, text: expect.stringContaining('windowed in BigQuery') })
    await act(async () => { void f.results.loadIntoMemory(tab.id, f.results.getSnapshot()[tab.id].sets[0].key) })
    expect([last().textContent, last().classList.contains('plain')]).toEqual([expect.stringContaining('Loading into memory…'), true])
    expect(await strip(descriptor(2, cut), { project: 'acme-analytics', dataset: 'sales', table: 'orders' }))
      .toEqual({ preview: true, plain: true, text: expect.stringContaining('Preview Rows reads at most 1,000') })
    expect(await strip(descriptor(3, cut))).toEqual({ preview: undefined, plain: false, text: expect.not.stringContaining('Preview Rows') })
  })
})

describe('the strip of a derived or highlighted grid', () => {
  it('is plain while it only describes a comparison, a Pivot or highlights, and amber for a Pivot out of date', async () => {
    const f = workbenchFixture()
    mounted.add(f.dispose)
    const tab = f.documents.create('SQLQuery1.sql', 'SELECT 1', 'master')
    f.results.begin(tab.id, 'q')
    const sets = [1, 2].map(id => descriptor(id, { index: id - 1 }))
    for (const set of sets) f.resultClient.emit('q', { type: 'resultSet.opened', descriptor: set })
    await f.results.finish(tab.id, 'q', { summary: summaryOf(sets) })
    const [first, second] = f.results.getSnapshot()[tab.id].sets
    const strip = async (entry: ResultSetEntry) => {
      const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
      mounted.add(() => act(() => root.unmount()))
      await act(async () => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultGrid, { tabId: tab.id, entry, count: 2, focused: false, onFocus: () => {} }) })))
      const bar = container.querySelector('.rg-strip')
      return [bar?.classList.contains('plain'), bar?.textContent]
    }
    await act(async () => { await f.compare.comparePair(tab.id, first.key, second.key, { exact: false }) })
    expect(await strip(f.results.getSnapshot()[tab.id].comparisons[0].entry)).toEqual([true, expect.stringContaining('changed')])
    act(() => { f.pivot.open(tab.id, first.key) })
    f.pivot.setDraft(tab.id, { rows: [0], values: [{ aggregate: 'count' }] })
    await act(async () => { await f.pivot.run(tab.id) })
    const slot = f.results.getSnapshot()[tab.id].groups[0].pivot!
    expect((await strip(slot.entry))[0]).toBe(true)
    // Its Table shows other filters than those it was built over.
    Object.assign(slot.pivot!, { filters: [{ column: 0, op: 'isNull' }] })
    expect((await strip(slot.entry))[0]).toBe(false)
  })
})

describe('the notice of a grid over local rows', () => {
  it.each([
    ['LocalGrid', (columns: string[], rows: (string | null)[][]) => createElement(LocalGrid, { table: { columns: columns.map(name => ({ name })), rows }, label: 'Items', preset: 'page' })],
    ['the Data Viewer', (columns: string[], rows: (string | null)[][]) => createElement(DataViewerGrid, { packageId: 'p', viewerId: 'v', label: 'Items', columns: columns.map((name, at) => ({ name, dataType: 'DT_WSTR', lineageId: String(at) })), rows } as never)]
  ])('is plain in %s, and an error only when a copy is refused', async (_name, grid) => {
    const f = workbenchFixture()
    mounted.add(f.dispose)
    const copied = async (columns: string[], rows: (string | null)[][]) => {
      const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
      mounted.add(() => act(() => root.unmount()))
      await act(async () => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: grid(columns, rows) })))
      const live = outputTarget(container.querySelector<HTMLElement>('.results-grid')!)!.live!
      // Neither writes the clipboard: there is nothing to copy, or it is refused.
      await act(async () => { live.selectAll(); live.copy(false, 'sqlIn') })
      await vi.waitFor(() => expect(container.querySelector('.rg-strip')).not.toBeNull())
      const bar = container.querySelector('.rg-strip')!
      return [bar.textContent, bar.classList.contains('plain'), bar.classList.contains('error')]
    }
    expect(await copied(['a'], [[null]])).toEqual(['Selection contains only NULL values (1 omitted).', true, false])
    expect(await copied(['a', 'b'], [['1', '2']])).toEqual(['Select cells from a single column for SQL IN.', false, true])
  })
})
