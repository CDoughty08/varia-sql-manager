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
  it('sends grid BYTES as hex and shows how to force ambiguous Base64 (UI-667)', async () => {
    const sql = 'SELECT @b AS b'
    const { params, root: r } = mountPopover(sql)
    params.updateBinding('tab-1', 'named:b', { type: 'BYTES', value: '0xDEADBE' })
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-1' })
      }))
    })
    await act(async () => { params.requestOpen('tab-1') })
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Value for @b"]')!
    for (const exact of ['observe', true] as const) {
      expect(params.buildForSql('tab-1', sql, undefined, exact)).toMatchObject({
        ok: true, parameters: [{ name: 'b', type: 'BYTES', value: '3q2+' }]
      })
    }
    expect(input.value).toBe('0xDEADBE')
    const hint = () => document.getElementById(input.getAttribute('aria-describedby')!)?.textContent
    expect(hint()).toContain('3 bytes, from hex')
    expect(hint()).toContain('base64:')
    await act(async () => { params.updateBinding('tab-1', 'named:b', { value: 'base64:0xDEADBE' }) })
    expect(hint()).toContain('6 bytes, from Base64')
    expect(params.buildForSql('tab-1', sql)).toMatchObject({ ok: true, parameters: [{ value: '0xDEADBE' }] })
    await act(async () => { params.updateBinding('tab-1', 'named:b', { value: '0xA' }) })
    expect(params.buildForSql('tab-1', sql)).toMatchObject({ ok: false, reason: 'invalid' })
    expect(hint()).toMatch(/hex.*Base64/i)
    // Apply the editor limit before conversion, even when the Base64 payload would fit.
    await act(async () => { params.updateBinding('tab-1', 'named:b', { value: '0x' + 'ab'.repeat(32_768) }) })
    expect(params.buildForSql('tab-1', sql)).toMatchObject({ ok: false, reason: 'invalid' })
    expect(hint()).toContain('exceeds')
    params.dispose()
  })

  it('encodes each BYTES array item once and preserves explicit empty and NULL values (UI-667)', async () => {
    const sql = 'SELECT ?, ?, ?'
    const { params, root: r } = mountPopover(sql)
    const arrayValues = ['0x00ff', '0XAB', '0xD31003', '0xZZ', 'base64:0xAD', '  SGVs bG8=  ']
    params.updateBinding('tab-1', 'pos:0', { type: 'BYTES', isArray: true, arrayValues })
    params.updateBinding('tab-1', 'pos:1', { type: 'BYTES', set: true, value: '' })
    params.updateBinding('tab-1', 'pos:2', { type: 'BYTES', isNull: true })
    expect(params.buildForSql('tab-1', sql)).toMatchObject({ ok: true, parameters: [
      { type: 'BYTES', arrayValues: ['AP8=', 'qw==', '0xAD', '0xZZ', '0xAD', 'SGVsbG8='] },
      { type: 'BYTES', value: '' },
      { type: 'BYTES', isNull: true }
    ] })
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-1' })
      }))
    })
    await act(async () => { params.requestOpen('tab-1') })
    const hints = Array.from(document.querySelectorAll('.bigquery-params-array-item input'), input =>
      document.getElementById(input.getAttribute('aria-describedby')!)?.textContent)
    expect(hints[1]).toContain('1 byte, from hex')
    expect(hints[3]).toContain('3 bytes, from Base64')
    expect(hints[5]).toContain('5 bytes, from Base64')
    params.dispose()
  })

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

  it.each(['named', 'positional'])('keeps a later %s statement editable within the 128-row cap', async mode => {
    const statements = Array.from({ length: 200 }, (_, i) => mode === 'named' ? `SELECT @p${i + 1};` : 'SELECT ?;')
    const sql = statements.join('\n')
    const id = 'tab-later'
    const { params, root: r } = mountPopover(sql, id)
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: id })
      }))
    })
    const blocked = params.buildForSql(id, statements[199], { startLine: 200 })
    if (blocked.ok || !blocked.parameterKey) throw new Error('Expected an unset parameter on line 200')
    await act(async () => { params.requestOpen(id, blocked.parameterKey) })
    const label = mode === 'named' ? 'Value for @p200' : 'Value for ?200'
    const input = document.activeElement as HTMLInputElement
    expect(input.getAttribute('aria-label')).toBe(label)
    expect(document.querySelectorAll('.bigquery-params-row')).toHaveLength(72)
    expect(document.body.textContent).toContain('Showing parameters 129–200 of 200.')
    await act(async () => { params.updateBinding(id, blocked.parameterKey!, { value: 'bound' }) })
    expect(input.value).toBe('bound')
    expect(params.buildForSql(id, statements[199], { startLine: 200 }).ok).toBe(true)
    const selected = params.describeParameters(id, statements[199], { startLine: 200 })
    expect(selected?.slots).toMatchObject([{ ordinal: mode === 'named' ? 0 : 199, array: false }])
    expect(JSON.stringify(selected)).not.toContain('bound')
    await act(async () => { params.updateBinding(id, blocked.parameterKey!, { value: 'new value' }) })
    const updated = params.describeParameters(id, statements[199], { startLine: 200 })
    expect(updated?.slots).toEqual(selected?.slots)
    expect(updated!.revision).toBeGreaterThan(selected!.revision)
    await act(async () => { params.updateBinding(id, blocked.parameterKey!, { value: 'bound' }) })
    expect(params.parameterRevision(id)).toBeGreaterThan(updated!.revision)
    expect(params.describeParameters(id, statements[199], { startLine: 201 })).toBeUndefined()
    expect(params.buildForSql(id, sql).ok).toBe(false)
    await act(async () => { params.requestOpen(id) })
    expect(document.querySelectorAll('.bigquery-params-row')).toHaveLength(128)
    expect(document.body.textContent).toContain('Showing first 128 of 200 parameters.')
    const trigger = document.querySelector<HTMLButtonElement>('.bigquery-params-chip')!
    expect(trigger.getAttribute('aria-label')).toBe('Parameters (200) (full query exceeds parameter limit)')
    expect(trigger.title).toContain('The full query exceeds the limit of 128 parameters.')
    const pageOneTitle = trigger.title
    const buttons = document.querySelectorAll<HTMLButtonElement>('[aria-label="Parameter pages"] button')
    expect(buttons[0].disabled).toBe(true)
    await act(async () => { buttons[1].click() })
    expect(buttons[1].disabled).toBe(true)
    expect(trigger.getAttribute('aria-label')).toBe('Parameters (200) (full query exceeds parameter limit)')
    expect(trigger.title).toBe(pageOneTitle)
    expect(document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)?.value).toBe('bound')
    expect(document.activeElement?.getAttribute('aria-label')).toBe(mode === 'named' ? 'Value for @p129' : 'Value for ?129')
    await act(async () => { buttons[0].click() })
    expect(document.querySelectorAll('.bigquery-params-row')).toHaveLength(128)
    await act(async () => { params.requestOpen(id, blocked.parameterKey) })
    expect((document.activeElement as HTMLInputElement).value).toBe('bound')
    params.dispose()
  })

  it('locates an overlong parameter name on a later page, even when it is bound to NULL', async () => {
    const id = 'tab-long'
    const name = 'x'.repeat(129)
    const statement = 'SELECT @' + name
    const sql = [...Array.from({ length: 128 }, (_, i) => 'SELECT @p' + i + ';'), statement].join('\n')
    const { params, root: r } = mountPopover(sql, id)
    params.updateBinding(id, 'named:' + name, { isNull: true })
    const blocked = params.buildForSql(id, statement)
    if (blocked.ok) throw new Error('Expected an overlong parameter name')
    expect(blocked.parameterKey).toBe('named:' + name)
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: id })
      }))
      params.requestOpen(id, blocked.parameterKey, blocked.error)
    })
    expect(document.activeElement?.getAttribute('aria-label')).toBe('NULL for @' + name)
    expect(document.body.textContent).toContain('Parameter name exceeds 128 characters.')
    params.dispose()
  })

  it.each(['named', 'positional'])('shows a %s selection’s aggregate size error across pages until the next edit', async mode => {
    const lines = Array.from({ length: 129 }, (_, i) => mode === 'named' ? 'SELECT @p' + (i + 1) + ';' : 'SELECT ?;')
    const id = 'tab-budget'
    const { params, root: r } = mountPopover(lines.join('\n'), id)
    const key = (index: number) => mode === 'named' ? 'named:p' + (index + 1) : 'pos:' + index
    for (let index = 124; index < lines.length; index++) params.updateBinding(id, key(index), { value: 'x'.repeat(60_000) })
    const selection = lines.slice(124).join('\n')
    const blocked = params.buildForSql(id, selection, { startLine: 125 })
    if (blocked.ok) throw new Error('Expected an over-budget selection')
    expect(blocked.parameterKey).toBe(key(128))
    expect(blocked.error).toContain('Total parameter value size exceeds')
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: id })
      }))
      params.requestOpen(id, blocked.parameterKey, blocked.error)
    })
    expect(document.activeElement?.getAttribute('aria-label')).toBe(mode === 'named' ? 'Value for @p129' : 'Value for ?129')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(blocked.error)
    await act(async () => { params.updateBinding(id, key(128), { value: 'fixed' }) })
    expect(params.buildForSql(id, selection, { startLine: 125 }).ok).toBe(true)
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('The full query exceeds the limit')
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
    const confirmBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Empty Array for @ids"]')
    expect(confirmBtn).not.toBeNull()
    await act(async () => { confirmBtn!.click() })
    const built = params.buildForSql('tab-arr', 'SELECT @ids')
    expect(built.ok).toBe(true)
    if (built.ok) expect(built.parameters).toEqual([{ name: 'ids', type: 'STRING', isArray: true, arrayValues: [] }])
    // It stays, pressed, under the pointer and focus, and takes the choice back.
    expect([confirmBtn!.isConnected, confirmBtn!.textContent, confirmBtn!.getAttribute('aria-pressed')]).toEqual([true, 'Empty Array', 'true'])
    await act(async () => { confirmBtn!.click() })
    expect(params.buildForSql('tab-arr', 'SELECT @ids').ok).toBe(false)
    params.dispose()
  })

  it('shows parameters without a value as unset until one stops a run, and only that one as an error', async () => {
    const sql = 'SELECT @region, @day', { params, root: r } = mountPopover(sql, 'tab-refused')
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-refused' })
      }))
      params.requestOpen('tab-refused')
    })
    const chip = document.querySelector<HTMLButtonElement>('.bigquery-params-chip')!
    const look = () => {
      const panel = document.querySelector<HTMLElement>('.state-chip-popover.bigquery-params-popover')!
      expect(panel.dataset.tone).toBe(chip.dataset.tone)
      return [chip.getAttribute('aria-label'), chip.dataset.tone, panel.querySelectorAll('.bigquery-params-row[data-unset]').length, [...panel.querySelectorAll('.bigquery-params-row-error')].map(row => row.textContent)]
    }
    const icons = chip.querySelectorAll('.codicon, svg').length
    expect(look()).toEqual(['Parameters (2) (2 unset)', 'info', 2, []])
    const refused = params.buildForSql('tab-refused', sql)
    if (refused.ok) throw new Error('A parameter without a value was sent')
    await act(async () => { params.requestOpen('tab-refused', refused.parameterKey, refused.error) })
    expect(look()).toEqual(['Parameters (2) (1 issue)', 'error', 2, ['Parameter @region has no value']])
    // The chip keeps its width: its icon changes rather than one being added.
    expect(chip.querySelectorAll('.codicon, svg').length).toBe(icons)
    const empty = document.querySelector<HTMLButtonElement>('button[aria-label="Empty String for @region"]')!
    expect([empty.textContent, empty.getAttribute('aria-pressed')]).toEqual(['Empty String', 'false'])
    await act(async () => { empty.click() })
    expect([empty.isConnected, empty.getAttribute('aria-pressed')]).toEqual([true, 'true'])
    expect(look()).toEqual(['Parameters (2) (1 unset)', 'info', 1, []])
    // Taken back, it is unset again, not an error.
    await act(async () => { empty.click() })
    expect(look()).toEqual(['Parameters (2) (2 unset)', 'info', 2, []])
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
    const addInput = document.querySelector<HTMLInputElement>('input[aria-label="Add Item to @keep_ids"]')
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
    expect(params.buildForSql('tab-arr-empty', 'SELECT @keep_ids')).toEqual({ ok: false, error: 'Parameter @keep_ids has no value', reason: 'unset', parameterKey: 'named:keep_ids' })
    params.dispose()
  })

  it('opens on the selected positional parameter and clears that preference for a subsequent command', async () => {
    const { params, root: r } = mountPopover('SELECT ?;\nSELECT ?;', 'tab-selected')
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-selected' })
      }))
    })
    const selected = params.buildForSql('tab-selected', 'SELECT ?;', { startLine: 2 })
    if (selected.ok) throw new Error('Expected a missing positional parameter')
    await act(async () => { params.requestOpen('tab-selected', selected.parameterKey) })
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Value for ?2')
    await act(async () => { params.requestOpen('tab-selected') })
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Value for ?1')
    params.dispose()
  })

  it.each([
    { items: ['oops', '2', '3'], expected: 1 },
    { items: ['1', 'oops', '3'], expected: 2 },
    // The editor flags empty entries before type errors. Focus must follow its diagnostic.
    { items: ['oops', '2', ''], expected: 3 }
  ])('focuses the invalid array item in a selected statement ($items)', async ({ items, expected }) => {
    const { params, root: r } = mountPopover('SELECT @other;\nSELECT @ids;', 'tab-invalid-array')
    params.updateBinding('tab-invalid-array', 'named:ids', { type: 'INT64', isArray: true, arrayValues: items })
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-invalid-array' })
      }))
    })
    const selected = params.buildForSql('tab-invalid-array', 'SELECT @ids;', { startLine: 2 })
    if (selected.ok) throw new Error('Expected an invalid array item')
    expect(selected.error).toContain(`Item ${expected}`)
    await act(async () => { params.requestOpen('tab-invalid-array', selected.parameterKey) })
    expect(document.activeElement?.getAttribute('aria-label')).toBe(`@ids item ${expected}`)
    expect(document.activeElement?.getAttribute('aria-invalid')).toBe('true')
    expect(document.querySelector('[aria-label="Add Item to @ids"]')?.hasAttribute('aria-invalid')).toBe(false)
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

  it('gives the cost hygiene badge, its popover and its icons the tone of the hints, and draws names as code', async () => {
    const hint = { code: 'select-star-wide' as const, severity: 'hint' as const, message: '`SELECT *` on wide table `ds.t`.', detail: 'Read less.', editorDetail: 'Use Quick Fix to expand.', span: { start: 0, end: 5 }, tableName: 'ds.t' }
    const scan = { ...hint, code: 'unfiltered-partition' as const, severity: 'info' as const, message: 'No filter on `day`.', editorDetail: undefined }
    for (const [tone, hints] of [['info', [hint]], ['warning', [hint, scan]]] as const) {
      const store = <T,>(value: T) => ({ subscribe: () => () => {}, getSnapshot: () => value })
      const mounted = createRoot(document.body.appendChild(document.createElement('div')))
      const workbench = {
        bigQueryCost: { ...store(new Map()), asksAboveThreshold: () => true, thresholdFor: () => 1 },
        bigQueryCostHygiene: store(new Map([['tab-tone', { hints, totalHints: hints.length, truncated: false }]])), settings: store({ values: defaultSettings })
      }
      await act(async () => { mounted.render(createElement(WorkbenchProvider, { workbench: workbench as never, children: createElement(BigQueryCostChip, { tabId: 'tab-tone' }) })) })
      const trigger = document.querySelector<HTMLButtonElement>('.bigquery-hygiene-trigger')!
      expect(trigger.parentElement?.matches('.bigquery-cost-group > .bigquery-cost-pair')).toBe(true)
      await act(async () => { trigger.click() })
      const popover = document.querySelector<HTMLElement>('.bigquery-hygiene-popover')!
      expect([trigger.dataset.tone, popover.dataset.tone]).toEqual([tone, tone])
      expect([...popover.querySelectorAll<HTMLElement>('.bigquery-hygiene-item')].map(item => item.dataset.tone)).toEqual(hints.map(item => item === scan ? 'warning' : 'info'))
      expect([...popover.querySelectorAll('code')].map(code => code.textContent)).toEqual(['SELECT *', 'ds.t', ...hints.length > 1 ? ['day'] : []])
      expect(popover.textContent).not.toMatch(/`|Quick Fix/)
      await act(async () => { mounted.unmount() })
    }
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
    expect(document.querySelector('.bigquery-hygiene-truncated-note')).not.toBeNull()
    expect(document.querySelector('.bigquery-hygiene-popover .bigquery-params-session-note')).toBeNull()
    expect(document.querySelectorAll('.bigquery-hygiene-item')).toHaveLength(200)
  })

  it('rejects an existing ARRAY item cleared to empty string via DOM input onChange', async () => {
    const sql = 'DELETE FROM ds.t WHERE id NOT IN UNNEST(@keep_ids)'
    const { params, root: r } = mountPopover(sql, 'tab-arr-clear-dom')
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-arr-clear-dom' })
      }))
    })
    await act(async () => { params.requestOpen('tab-arr-clear-dom') })

    // Tick ARRAY, type 'abc' into Add input, click Add.
    const arrayCheckbox = document.querySelector<HTMLInputElement>('input[aria-label="ARRAY for @keep_ids"]')
    expect(arrayCheckbox).not.toBeNull()
    await act(async () => { arrayCheckbox!.click() })

    const addInput = document.querySelector<HTMLInputElement>('input[aria-label="Add Item to @keep_ids"]')
    const addBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add to @keep_ids"]')
    expect(addInput).not.toBeNull()
    expect(addBtn).not.toBeNull()

    const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      nativeValueSetter.call(addInput!, 'abc')
      addInput!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { addBtn!.click() })
    expect(params.buildForSql('tab-arr-clear-dom', sql).ok).toBe(true)

    // Clear item 1 input to ''.
    const item1Input = document.querySelector<HTMLInputElement>('input[aria-label="@keep_ids item 1"]')
    expect(item1Input).not.toBeNull()
    expect(item1Input!.value).toBe('abc')
    await act(async () => {
      nativeValueSetter.call(item1Input!, '')
      item1Input!.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const built = params.buildForSql('tab-arr-clear-dom', sql)
    expect(built.ok).toBe(false)
    if (!built.ok) expect(built.error).toContain('Item 1 is empty')
    expect(document.querySelector('.bigquery-params-row-error')?.textContent).toContain('Item 1 is empty')
    params.dispose()
  })

  it('auto-opens with focus on the unset input when requestOpen fires BEFORE ParameterPopover mounts', async () => {
    const { params, root: r } = mountPopover('SELECT @region FROM ds.t', 'tab-premount')
    // Simulate Job History Re-run or hidden tab: requestOpen fires before ParameterPopover mounts.
    expect(params.requestOpen('tab-premount')).toBe(true)
    expect(params.stateFor('tab-premount')?.openRequestSeq).toBe(1)
    expect(params.stateFor('tab-premount')?.consumedOpenSeq).toBe(0)

    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-premount' })
      }))
    })

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="BigQuery Query Parameters"]')
    expect(dialog).not.toBeNull()
    const input = dialog?.querySelector<HTMLInputElement>('input[aria-label="Value for @region"]')
    expect(input).not.toBeNull()
    expect(document.activeElement).toBe(input)
    expect(params.stateFor('tab-premount')?.consumedOpenSeq).toBe(1)

    // Unmounting and remounting must NOT spuriously re-open an already acknowledged request.
    await act(async () => { r.render(null) })
    await act(async () => {
      r.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-premount' })
      }))
    })
    expect(document.querySelector('[role="dialog"][aria-label="BigQuery Query Parameters"]')).toBeNull()
    params.dispose()
  })

  it('marks the chip stale above 250K after renaming a parameter and refreshes on demand when opening the chip', async () => {
    let sql = '/* ' + 'p'.repeat(260_000) + ' */\nSELECT @region FROM ds.t'
    let onContent: (() => void) | undefined
    const model = {
      getValue: () => sql,
      getValueLength: () => sql.length,
      isDisposed: () => false,
      onDidChangeContent: (cb: () => void) => { onContent = cb; return { dispose: () => { onContent = undefined } } }
    }
    const docs = {
      get: () => ({ id: 'tab-250k-rename', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-250k-rename', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    const params = new BigQueryParameterService(docs, { debounceMs: 0 })
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    await act(async () => {
      root!.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryParameters: params } as never,
        children: createElement(ParameterPopover, { tabId: 'tab-250k-rename' })
      }))
    })

    // Initial on-demand open discovers @region.
    await act(async () => { params.requestOpen('tab-250k-rename') })
    expect(document.querySelector('input[aria-label="Value for @region"]')).not.toBeNull()

    // Close the popover.
    const closeBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('.bigquery-params-foot button')).find(b => b.textContent?.trim() === 'Close')
    await act(async () => { closeBtn!.click() })
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    // Rename @region -> @user_id in the >250K document.
    sql = '/* ' + 'p'.repeat(260_000) + ' */\nSELECT @user_id FROM ds.t'
    await act(async () => { onContent?.() })

    // Chip is marked stale with neutral tone and no error indicator.
    const chip = document.querySelector<HTMLButtonElement>('button.bigquery-params-chip')
    expect(chip).not.toBeNull()
    expect(chip?.getAttribute('data-stale')).toBe('')
    expect(chip?.getAttribute('data-tone')).toBe('info')
    expect(chip?.getAttribute('data-has-errors')).toBeNull()

    // Clicking the chip runs extractOnDemand and displays @user_id.
    await act(async () => { chip!.click() })
    expect(document.querySelector('input[aria-label="Value for @user_id"]')).not.toBeNull()
    expect(document.querySelector('input[aria-label="Value for @region"]')).toBeNull()
    expect(params.stateFor('tab-250k-rename')?.stale).toBeUndefined()
    params.dispose()
  })
})
