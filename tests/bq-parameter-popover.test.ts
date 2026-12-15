// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { BigQueryParameterService } from '../src/renderer/src/bigquery/BigQueryParameterService'
import ParameterPopover from '../src/renderer/src/bigquery/ParameterPopover'
import BigQueryCostChip from '../src/renderer/src/BigQueryCostChip'
import { defaultSettings } from '../src/shared/settings/catalog'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement | undefined
let root: ReturnType<typeof createRoot> | undefined

afterEach(async () => {
  if (root) {
    await act(async () => { root!.unmount() })
    root = undefined
  }
  host?.remove()
  host = undefined
})

function mountPopover(sql: string, tabId = 'tab-1') {
  const model = {
    getValue: () => sql,
    getValueLength: () => sql.length,
    isDisposed: () => false,
    onDidChangeContent: () => ({ dispose: () => {} })
  }
  const docs = {
    get: () => ({ id: tabId, kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
    getModel: () => model as never,
    getSnapshot: () => ({ documents: [{ id: tabId, kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
    subscribe: () => () => {}
  }
  const params = new BigQueryParameterService(docs, { debounceMs: 0 })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  return { params, host, root }
}

describe('ParameterPopover DOM focus, large-document on-demand open, empty array confirm, and 128-row cap', () => {
  it('opens on demand above 250K chars via requestOpen, renders @id, and focuses its value input', async () => {
    const sql260k = '/* ' + 'p'.repeat(260_000) + ' */\nSELECT * FROM ds.t WHERE id = @id'
    const { params, root: r } = mountPopover(sql260k, 'tab-260k')
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-260k' })
      }))
    })
    // Before requestOpen, live scan skipped >250K so chip and dialog are absent.
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    await act(async () => { params.requestOpen('tab-260k') })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="BigQuery Query Parameters"]')
    expect(dialog).not.toBeNull()
    const input = dialog?.querySelector<HTMLInputElement>('input[aria-label="Value for @id"]')
    expect(input).not.toBeNull()
    expect(document.activeElement).toBe(input)
    params.dispose()
  })

  it('moves focus to the first unset parameter input when opened via requestOpen', async () => {
    const { params, root: r } = mountPopover('SELECT @a, @b FROM ds.t', 'tab-focus')
    params.updateBinding('tab-focus', 'named:a', { value: 'already-set' })
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-focus' })
      }))
    })
    await act(async () => { params.requestOpen('tab-focus') })
    const inputB = document.querySelector<HTMLInputElement>('input[aria-label="Value for @b"]')
    expect(inputB).not.toBeNull()
    expect(document.activeElement).toBe(inputB)
    params.dispose()
  })

  it('renders a 128-row cap notice when a query has more than 128 parameters', async () => {
    const sql200 = `SELECT ${Array.from({ length: 200 }, (_, i) => `@p${i}`).join(', ')}`
    const { params, root: r } = mountPopover(sql200, 'tab-cap')
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-cap' })
      }))
    })
    await act(async () => { params.requestOpen('tab-cap') })
    const rows = document.querySelectorAll('.bigquery-params-row')
    expect(rows).toHaveLength(128)
    expect(document.body.textContent).toContain('Showing first 128 of 200 parameters.')
    params.dispose()
  })

  it('lets the user explicitly confirm an empty array ([]) via button in the popover', async () => {
    const { params, root: r } = mountPopover('SELECT * FROM ds.t WHERE id IN UNNEST(@ids)', 'tab-arr')
    params.updateBinding('tab-arr', 'named:ids', { isArray: true })
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-arr' })
      }))
    })
    await act(async () => { params.requestOpen('tab-arr') })
    expect(params.buildForSql('tab-arr', 'SELECT @ids').ok).toBe(false)
    const confirmBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Confirm empty array for @ids"]')
    expect(confirmBtn).not.toBeNull()
    await act(async () => { confirmBtn!.click() })
    const built = params.buildForSql('tab-arr', 'SELECT @ids')
    expect(built.ok).toBe(true)
    if (built.ok) expect(built.parameters).toEqual([{ name: 'ids', type: 'STRING', isArray: true, arrayValues: [] }])
    params.dispose()
  })

  it('ignores empty array draft on Add click and Enter key so the parameter remains unset', async () => {
    const { params, root: r } = mountPopover('DELETE FROM ds.t WHERE id NOT IN UNNEST(@keep_ids)', 'tab-arr-empty')
    params.updateBinding('tab-arr-empty', 'named:keep_ids', { isArray: true })
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-arr-empty' })
      }))
    })
    await act(async () => { params.requestOpen('tab-arr-empty') })
    const addInput = document.querySelector<HTMLInputElement>('input[aria-label="Add item to @keep_ids"]')
    const addBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add to @keep_ids"]')
    expect(addInput).not.toBeNull()
    expect(addBtn).not.toBeNull()
    expect(document.activeElement).toBe(addInput)

    // Pressing Enter or clicking Add with an empty draft leaves @keep_ids unset.
    await act(async () => {
      addInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      addBtn!.click()
    })
    expect(params.stateFor('tab-arr-empty')?.rows[0].unset).toBe(true)
    expect(params.stateFor('tab-arr-empty')?.rows[0].binding.arrayValues).toEqual([])
    expect(params.buildForSql('tab-arr-empty', 'SELECT @keep_ids')).toEqual({ ok: false, error: 'Parameter @keep_ids has no value', reason: 'unset' })
    params.dispose()
  })

  it('prioritizes focusing the first invalid parameter row over an earlier valid parameter', async () => {
    const { params, root: r } = mountPopover('SELECT @a, @b FROM ds.t', 'tab-invalid-focus')
    params.updateBinding('tab-invalid-focus', 'named:a', { type: 'STRING', value: 'valid-val' })
    params.updateBinding('tab-invalid-focus', 'named:b', { type: 'DATE', value: '2026-1-5' })
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-invalid-focus' })
      }))
    })
    await act(async () => { params.requestOpen('tab-invalid-focus') })
    const inputB = document.querySelector<HTMLInputElement>('input[aria-label="Value for @b"]')
    expect(inputB).not.toBeNull()
    expect(document.activeElement).toBe(inputB)
    params.dispose()
  })

  it('renders truncated cost-hygiene notice in BigQueryCostChip popover when totalHints exceeds capped hints', async () => {
    const cappedHints = Array.from({ length: 200 }, (_, i) => ({
      code: 'unfiltered-partition' as const,
      severity: 'info' as const,
      message: `Hint ${i}`,
      detail: 'Add WHERE',
      span: { start: i * 10, end: i * 10 + 5 },
      tableName: 'ds.t0'
    }))
    const emptyEstimates = new Map()
    const settingsSnap = { values: defaultSettings }
    const hygieneMap = new Map([['tab-trunc', { hints: cappedHints, totalHints: 4000, truncated: true }]])
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    await act(async () => {
      root!.render(createElement(WorkbenchProvider, {
        workbench: {
          bigQueryCost: {
            subscribe: () => () => {},
            getSnapshot: () => emptyEstimates,
            asksAboveThreshold: () => true,
            thresholdFor: () => 1
          },
          bigQueryCostHygiene: {
            subscribe: () => () => {},
            getSnapshot: () => hygieneMap
          },
          settings: {
            subscribe: () => () => {},
            getSnapshot: () => settingsSnap
          }
        } as never,
        children: createElement(BigQueryCostChip, { tabId: 'tab-trunc' })
      }))
    })
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Cost hygiene: 4000 hints"]')
    expect(trigger).not.toBeNull()
    await act(async () => { trigger!.click() })
    expect(document.body.textContent).toContain('Showing first 200 of 4000 hints.')
    expect(document.querySelectorAll('.bigquery-hygiene-item')).toHaveLength(200)
  })
})
