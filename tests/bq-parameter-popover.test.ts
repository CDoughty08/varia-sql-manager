// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { BigQueryParameterService } from '../src/renderer/src/bigquery/BigQueryParameterService'
import ParameterPopover from '../src/renderer/src/bigquery/ParameterPopover'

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
})
