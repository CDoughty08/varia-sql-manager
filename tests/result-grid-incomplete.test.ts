// @vitest-environment happy-dom
// An incomplete result's grid says so in its strip, unless its host already says why (Preview Rows' notice): the real
// ResultGrid is mounted over a set the run left incomplete.
import { afterEach, describe, expect, it } from 'vitest'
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
