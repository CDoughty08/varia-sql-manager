// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { extractGoogleSqlParameters } from '../../src/shared/googlesql/parameters'
import { WorkbenchProvider } from '../../src/renderer/src/core/WorkbenchContext'
import { BigQueryParameterService } from '../../src/renderer/src/bigquery/BigQueryParameterService'
import ParameterPopover from '../../src/renderer/src/bigquery/ParameterPopover'
import { median, record } from './harness'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('measures 250K-char GoogleSQL parameter extraction and 128-row ParameterPopover render time', async () => {
  const chunk = "SELECT a, b, 'str', /* cmt */ 123 FROM ds.tbl WHERE x = @p1 AND y = @p2 AND z = @@project_id;\n"
  const sql250k = chunk.repeat(Math.ceil(250_000 / chunk.length)).slice(0, 250_000)

  const extractSamples: number[] = []
  for (let i = 0; i < 8; i++) {
    const start = performance.now()
    const extracted = extractGoogleSqlParameters(sql250k)
    const elapsed = performance.now() - start
    expect(extracted.mode).toBe('named')
    expect(extracted.named.map(p => p.name)).toEqual(['p1', 'p2'])
    if (i >= 1) extractSamples.push(elapsed)
  }
  const extractMedian = median(extractSamples)
  record({
    id: 'node.bqParams.extract250kMs',
    value: extractMedian,
    unit: 'ms',
    detail: '250,000-char GoogleSQL parameter extraction, median of 7 warm runs'
  })

  // 128-row ParameterPopover render & update benchmark in happy-dom.
  const sql128 = `SELECT ${Array.from({ length: 128 }, (_, i) => `@param_${i}`).join(', ')} FROM ds.events`
  const model = {
    getValue: () => sql128,
    getValueLength: () => sql128.length,
    isDisposed: () => false,
    onDidChangeContent: () => ({ dispose: () => {} })
  }
  const docs = {
    get: () => ({ id: 'tab-bench', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
    getModel: () => model as never,
    getSnapshot: () => ({ documents: [{ id: 'tab-bench', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
    subscribe: () => () => {}
  }
  const params = new BigQueryParameterService(docs, { debounceMs: 0 })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  try {
    const renderSamples: number[] = []
    for (let i = 0; i < 6; i++) {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: { bigQueryParameters: params } as never,
          children: createElement(ParameterPopover, { tabId: 'tab-bench' })
        }))
      })
      const start = performance.now()
      await act(async () => {
        params.requestOpen('tab-bench')
      })
      const elapsed = performance.now() - start
      expect(document.querySelectorAll('.bigquery-params-row')).toHaveLength(128)
      if (i >= 1) renderSamples.push(elapsed)
      await act(async () => { root.render(null) })
    }
    const renderMedian = median(renderSamples)
    record({
      id: 'node.bqParams.render128RowsMs',
      value: renderMedian,
      unit: 'ms',
      detail: 'ParameterPopover open render at 128-row cap, median of 5 warm runs'
    })
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
    params.dispose()
  }
})
