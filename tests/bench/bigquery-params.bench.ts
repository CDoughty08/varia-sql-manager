// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { analyzeBigQueryCostHygieneResult } from '../../src/shared/googlesql/cost-hygiene'
import { extractGoogleSqlParameters } from '../../src/shared/googlesql/parameters'
import type { LanguageLookupAnswer, LanguageLookupPath } from '../../src/shared/language-lookup'
import { WorkbenchProvider } from '../../src/renderer/src/core/WorkbenchContext'
import { BigQueryParameterService } from '../../src/renderer/src/bigquery/BigQueryParameterService'
import ParameterPopover from '../../src/renderer/src/bigquery/ParameterPopover'
import { median, record } from './harness'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('measures 250K-char parameter extraction, 128-row popover render & keystroke, and 3,000-CTE cost-hygiene analysis', async () => {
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

  // 3,000 chained CTEs cost-hygiene analysis benchmark (ensures linear O(N) scope chain & lazy DAG pushdown).
  const cteDefs = ['c0 AS (SELECT * FROM ds.events)']
  for (let i = 1; i < 3_000; i++) cteDefs.push(`c${i} AS (SELECT * FROM c${i - 1})`)
  const sql3kCtes = `WITH ${cteDefs.join(', ')} SELECT * FROM c2999 WHERE event_date = '2026-01-01'`
  const cteLookup = async (requests: readonly LanguageLookupPath[]): Promise<LanguageLookupAnswer[]> =>
    requests.map(req => ({
      state: 'ready' as const,
      path: req.path,
      object: {
        name: 'events',
        kind: 'bqTable' as const,
        detailed: true,
        partitioning: 'DAY on event_date',
        requirePartitionFilter: true,
        bytes: 200 * 1024 * 1024
      },
      items: [{ name: 'event_date', kind: 'bqColumn' as const }, { name: 'id', kind: 'bqColumn' as const }],
      truncated: false
    }))
  const hygieneSamples: number[] = []
  for (let i = 0; i < 6; i++) {
    const start = performance.now()
    const res = await analyzeBigQueryCostHygieneResult(sql3kCtes, { project: 'proj', dataset: 'ds' }, cteLookup)
    const elapsed = performance.now() - start
    expect(res.hints).toEqual([])
    if (i >= 1) hygieneSamples.push(elapsed)
  }
  const hygieneMedian = median(hygieneSamples)
  record({
    id: 'node.bqParams.hygiene3kCtesMs',
    value: hygieneMedian,
    unit: 'ms',
    detail: 'Cost-hygiene analysis over 3,000 chained CTEs, median of 5 warm runs'
  })

  // 128-row ParameterPopover open render & single-row keystroke re-render benchmark in happy-dom.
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
      if (i < 5) await act(async () => { root.render(null) })
    }
    const renderMedian = median(renderSamples)
    record({
      id: 'node.bqParams.render128RowsMs',
      value: renderMedian,
      unit: 'ms',
      detail: 'ParameterPopover open render at 128-row cap, median of 5 warm runs'
    })

    // Measure single-row value keystroke re-render with all 128 rows mounted.
    const keystrokeSamples: number[] = []
    let typed = ''
    for (let i = 0; i < 12; i++) {
      typed += String(i % 10)
      const start = performance.now()
      await act(async () => {
        params.updateBinding('tab-bench', 'named:param_0', { value: typed })
      })
      const elapsed = performance.now() - start
      if (i >= 2) keystrokeSamples.push(elapsed)
    }
    const keystrokeMedian = median(keystrokeSamples)
    record({
      id: 'node.bqParams.keystroke128RowsMs',
      value: keystrokeMedian,
      unit: 'ms',
      detail: 'Single-row value edit re-render on 128-row ParameterPopover, median of 10 warm keystrokes'
    })
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
    params.dispose()
  }
})
