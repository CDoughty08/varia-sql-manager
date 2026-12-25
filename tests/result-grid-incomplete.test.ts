// @vitest-environment happy-dom
// An incomplete result's grid says so in its strip, unless its host already says why (Preview Rows' notice): the real
// ResultGrid is mounted over a set the run left incomplete.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { QueryResult } from '../src/shared/contracts'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import ResultGrid from '../src/renderer/src/grid/ResultGrid'
import { deferred } from './fixtures/documents'
import { descriptor } from './fixtures/results'
import { connectionInfo, connectionOptions, queryOutput, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted = new Set<() => void>()
afterEach(() => {
  for (const unmount of mounted) unmount()
  mounted.clear()
  document.body.replaceChildren()
})

describe('an incomplete result\'s grid', () => {
  it('says it is incomplete unless its host notes why', async () => {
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
    await act(async () => { run.resolve({ ok: true, value: { ...queryOutput, status: 'failed', resultSets: [set] } }); await executed })
    const entry = f.results.getSnapshot()[tab.id].sets[0]
    const strip = async (incompleteNoted: boolean) => {
      const container = document.body.appendChild(document.createElement('div'))
      const root = createRoot(container)
      mounted.add(() => act(() => root.unmount()))
      await act(async () => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultGrid, { tabId: tab.id, entry, count: 1, focused: false, incompleteNoted, onFocus: () => {} }) })))
      return container.textContent ?? ''
    }
    expect(await strip(false)).toContain('This result is incomplete')
    expect(await strip(true)).not.toContain('This result is incomplete')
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
