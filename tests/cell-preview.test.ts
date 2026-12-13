// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { ResultDescriptor } from '../src/shared/contracts'
import { menuForTarget } from '../src/renderer/src/menus/targets'
import { cellPreviewRequests, cellPreviewWidthBounds, cellPreviewWidthIn, clipboardRawText, countPreviewLines, detectPreviewLanguage, formatPreviewBytes, formatPreviewContent, inspectPreviewText, previewChunkEnd, previewWorkerThreshold } from '../src/renderer/src/results/cell-preview'
import * as editor from '../src/renderer/src/editor/create-editor'
import CellPreviewPanel from '../src/renderer/src/results/CellPreviewPanel'
import { settingDef } from '../src/shared/settings/catalog'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { CellValue, ResultHandle, RowWindow, WindowOptions, WindowShape } from '../src/renderer/src/results/ResultClient'
import type { GridViewState, TabResults } from '../src/renderer/src/results/ResultsService'
import { GridView } from '../src/renderer/src/grid/GridView'
import { workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })
const fixture = () => {
  const made = workbenchFixture()
  cleanups.push(() => made.dispose())
  return made
}

describe('cell preview helpers', () => {
  it('docks on the right by default, with a width setting clamped to its bounds and sibling panels', () => {
    expect(settingDef('queryResults.grid.cellPreview')).toMatchObject({ type: 'boolean', default: false })
    expect(settingDef('queryResults.grid.cellPreviewPosition')).toMatchObject({ type: 'enum', default: 'right' })
    expect(settingDef('queryResults.grid.cellPreviewWidth')).toMatchObject({
      type: 'integer', default: cellPreviewWidthBounds.defaultWidth, min: cellPreviewWidthBounds.minWidth, max: cellPreviewWidthBounds.maxWidth
    })
    expect(cellPreviewWidthIn(400, 1200)).toBe(400)
    expect(cellPreviewWidthIn(800, 1000)).toBe(600)
    expect(cellPreviewWidthIn(800, 1000, 300)).toBe(420)
    expect(cellPreviewWidthIn(800, 300)).toBe(220)
    expect(cellPreviewWidthIn(999, undefined)).toBe(900)
    expect(cellPreviewWidthIn(Number.NaN, undefined)).toBe(380)
  })

  it('detects preview language from column role, wire kind, and text content', () => {
    expect(detectPreviewLanguage({ role: 'json', wire: 'text' }, 'anything')).toBe('json')
    expect(detectPreviewLanguage({ role: 'xml', wire: 'text' }, 'anything')).toBe('xml')
    expect(detectPreviewLanguage({ role: 'plan', wire: 'text' }, '<ShowPlanXML/>')).toBe('xml')
    expect(detectPreviewLanguage({ wire: 'binary' }, '{"a":1}')).toBe('plaintext')
    expect(detectPreviewLanguage({ wire: 'text' }, '  {"ok": true, "items": [1, 2]}  ')).toBe('json')
    expect(detectPreviewLanguage({ wire: 'text' }, '[{"a":1}]')).toBe('json')
    expect(detectPreviewLanguage({ wire: 'text' }, '{not valid json}')).toBe('plaintext')
    expect(detectPreviewLanguage({ wire: 'text' }, '<root><child id="1">hi</child></root>')).toBe('xml')
    expect(detectPreviewLanguage({ wire: 'text' }, '-- header comment\nSELECT * FROM dbo.Orders')).toBe('sql')
    // Ordinary English prose starting with common verbs must stay plaintext, not SQL.
    expect(detectPreviewLanguage({ wire: 'text' }, 'Set up the account')).toBe('plaintext')
    expect(detectPreviewLanguage({ wire: 'text' }, 'Use this code to sign in')).toBe('plaintext')
    expect(detectPreviewLanguage({ wire: 'text' }, 'With regards to your order')).toBe('plaintext')
    expect(detectPreviewLanguage({ wire: 'text' }, 'Update your profile settings')).toBe('plaintext')
    expect(detectPreviewLanguage({ wire: 'text' }, 'plain line 1\r\nplain line 2')).toBe('plaintext')
    expect(detectPreviewLanguage(undefined, '{"a":1}')).toBe('plaintext')
  })

  it('inspects line count, UTF-8 byte count, and EOL style in one pass', () => {
    expect(inspectPreviewText('')).toEqual({ lines: 0, bytes: 0, eol: '' })
    expect(inspectPreviewText('single')).toEqual({ lines: 1, bytes: 6, eol: '' })
    expect(inspectPreviewText('a\r\nb\r\nc')).toEqual({ lines: 3, bytes: 7, eol: 'CRLF' })
    expect(inspectPreviewText('a\nb')).toEqual({ lines: 2, bytes: 3, eol: 'LF' })
    expect(inspectPreviewText('a\rb')).toEqual({ lines: 2, bytes: 3, eol: 'CR' })
    expect(inspectPreviewText('a\r\nb\nc')).toEqual({ lines: 3, bytes: 6, eol: 'Mixed' })
    expect(inspectPreviewText('héllo\n')).toEqual({ lines: 2, bytes: 7, eol: 'LF' })
    expect(inspectPreviewText('😀\r\n日本語')).toEqual({ lines: 2, bytes: 15, eol: 'CRLF' })
    expect(countPreviewLines('')).toBe(0)
    expect(countPreviewLines('a\r\nb\nc\rd')).toBe(4)
    expect(formatPreviewBytes(0)).toBe('0 B')
    expect(formatPreviewBytes(80)).toBe('80 B')
    expect(formatPreviewBytes(1536)).toBe('1.5 KB')
    expect(formatPreviewBytes(65_536)).toBe('64 KB')
    expect(formatPreviewBytes(2 * 1024 * 1024)).toBe('2.0 MB')
  })

  it('pretty-prints valid JSON and XML unless truncated, and preserves raw clipboard text safely', () => {
    const json = formatPreviewContent('{"a":1,"b":[2,3]}', 'json', false)
    expect(json.formatted).toBe(true)
    expect(json.text).toContain('\n')
    expect(formatPreviewContent('{"a":1}', 'json', true)).toEqual({ text: '{"a":1}', formatted: false })
    const xml = formatPreviewContent('<root><item>x</item></root>', 'xml', false)
    expect(xml.formatted).toBe(true)
    expect(xml.text).toContain('\n')
    expect(formatPreviewContent('plain', 'plaintext', false)).toEqual({ text: 'plain', formatted: false })
    expect(clipboardRawText('line1\r\n\tline2\0tail')).toBe('line1\r\n\tline2 tail')
    expect(clipboardRawText('line1\r\n\tline2')).toBe('line1\r\n\tline2')
    // Chunk boundaries never split a surrogate pair or CRLF sequence.
    expect(previewChunkEnd('ab\r\ncd', 0, 3)).toBe(2)
    expect(previewChunkEnd('a😀b', 0, 2)).toBe(1)
    expect(previewChunkEnd('abc', 0, 10)).toBe(3)
  })

  it('buffers requests only when no tab panel is subscribed and clears on re-run/close', () => {
    const seen: unknown[] = []
    // Without a tab-specific subscriber, request is buffered for mount.
    cellPreviewRequests.request({ tabId: 'tab-1', entry: 'e1', row: 3, column: 2 })
    expect(cellPreviewRequests.take('tab-1')).toEqual({ tabId: 'tab-1', entry: 'e1', row: 3, column: 2 })
    expect(cellPreviewRequests.take('tab-1')).toBeUndefined()
    // With a mounted tab subscriber, request is delivered directly and NOT buffered for a later reopen.
    const unsub = cellPreviewRequests.subscribe(req => seen.push(req), 'tab-1')
    cellPreviewRequests.request({ tabId: 'tab-1', entry: 'e1', row: 4, column: 1 })
    expect(seen).toEqual([{ tabId: 'tab-1', entry: 'e1', row: 4, column: 1 }])
    expect(cellPreviewRequests.take('tab-1')).toBeUndefined()
    unsub()
    // clear() drops buffered requests when a tab closes or re-runs.
    cellPreviewRequests.request({ tabId: 'tab-1', entry: 'e1', row: 5, column: 0 })
    cellPreviewRequests.clear('tab-1')
    expect(cellPreviewRequests.take('tab-1')).toBeUndefined()
  })
})

describe('cell preview commands and menus', () => {
  it('offers dock moves in its own context menu and checks Cell Preview on Left in the toolbar overflow menu', async () => {
    const { menus, commands, settings } = fixture()
    expect(menuForTarget.cellPreview).toBe('output.preview.context')
    const target = { kind: 'cellPreview', tabId: 't1' } as const
    const titles = () => menus.resolve('output.preview.context', target).map(item => item.kind === 'separator' ? '-' : item.title)
    const onLeft = () => menus.resolve('output.tools', { kind: 'resultsTools', tabId: 't1' }).find(item => item.kind === 'command' && item.id === 'output.toggleCellPreviewLeft')
    expect(titles()).toEqual(['Move to Left', '-', 'Close Cell Preview'])
    expect(onLeft()).toMatchObject({ title: 'Cell Preview on Left', checked: false })

    await commands.execute('output.moveCellPreviewLeft', undefined, 'menu')
    expect(settings.getSnapshot().values['queryResults.grid.cellPreviewPosition']).toBe('left')
    expect(titles()).toEqual(['Move to Right', '-', 'Close Cell Preview'])
    expect(onLeft()).toMatchObject({ checked: true })

    await commands.execute('output.toggleCellPreviewLeft', undefined, 'toolbar')
    expect(settings.getSnapshot().values['queryResults.grid.cellPreviewPosition']).toBe('right')
    await commands.execute('output.toggleCellPreview', undefined, 'toolbar')
    expect(settings.getSnapshot().values['queryResults.grid.cellPreview']).toBe(true)
    await commands.execute('output.closeCellPreview', undefined, 'menu')
    expect(settings.getSnapshot().values['queryResults.grid.cellPreview']).toBe(false)
  })
})

/** A stable entry whose sort, result and residence can change independently while the panel stays mounted. */
function previewFixture(monaco?: object) {
  const asked: { row: number; format?: string; signal?: AbortSignal; resolve(value: CellValue): void }[] = []
  let snapshot = { state: 'complete', rowsAvailable: 3, revision: 0 }
  const handle = (resultId: number, view?: number) => ({
    key: { generation: 1, resultId, view },
    getSnapshot: () => snapshot, subscribe: () => () => {},
    getCell: (row: number, _col: number, o: { format?: string; signal?: AbortSignal }) => new Promise<CellValue>(resolve => {
      asked.push({ row, ...o, resolve })
    })
  })
  const descriptor = { columns: [{ name: 'payload', dataType: 'json', wire: 'text', role: 'json' }] }
  let entry = { key: 'e1', number: 1, descriptor, handle: handle(1) }
  let view = handle(1, 2), row = 0, holds = 0
  const empty = { subscribe: () => () => {}, getSnapshot: () => 0 }
  const settings = { values: { 'queryResults.grid.cellPreviewWidth': 380 } }
  const results = {
    ...empty, selections: empty, selection: () => ({ entry: 'e1', active: { row, column: 0 } }),
    sortOf: () => ({ view }), focusedEntry: () => entry,
    holdView: () => {
      holds++
      let held = true
      return () => { if (held) holds--; held = false }
    }
  }
  const workbench = {
    monaco, results, menuTargets: { register: () => {} }, settings: { ...empty, getSnapshot: () => settings }
  } as unknown as Workbench
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  cleanups.push(() => { act(() => root.unmount()); container.remove() })
  const render = (paneVisible: boolean, next = row) => {
    row = next
    const tab = { queryId: 'query', sets: [entry] } as unknown as TabResults
    act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(CellPreviewPanel, { tabId: 't', tab, shown: 'e1', paneVisible }) })) })
  }
  return {
    asked, render, holds: () => holds,
    answer: (index: number, text: string) => act(async () => {
      asked[index].resolve({ text, formatted: !!asked[index].format, isNull: false, truncated: false, error: false })
    }),
    pin: () => act(() => { container.querySelector<HTMLButtonElement>('[aria-label="Pin Cell Preview"]')!.click() }),
    pinned: () => !!container.querySelector('[aria-label="Unpin Cell Preview"]'),
    canCopy: () => container.querySelector<HTMLButtonElement>('.cell-preview-copy')?.disabled === false,
    metadata: () => { entry = { ...entry, descriptor: { ...descriptor } } },
    sort: () => { view = handle(1, 3) },
    remoteSort: () => {
      const separate = snapshot
      snapshot = { ...snapshot, revision: 2 }
      view = { ...handle(2), getSnapshot: () => separate }
    },
    replace: () => { entry = { ...entry, handle: handle(2) }; view = handle(2, 1) },
    revise: () => { snapshot = { ...snapshot, revision: 1 } },
    lose: () => { snapshot = { ...snapshot, state: 'lost' } }
  }
}

describe('CellPreviewPanel component', () => {
  it('reads only the latest visible cell and aborts both raw and formatted reads on hide', async () => {
    const panel = previewFixture()
    panel.render(false)
    panel.render(false, 1)
    panel.render(false, 2)
    expect(panel.asked).toHaveLength(0)
    panel.render(true)
    expect(panel.asked[0].row).toBe(2)
    expect(panel.holds()).toBe(1)
    panel.render(false)
    expect(panel.holds()).toBe(0)
    expect(panel.asked[0].signal?.aborted).toBe(true)
    const large = '{"x":"' + 'x'.repeat(previewWorkerThreshold) + '"}'
    await panel.answer(0, large)
    expect(panel.asked).toHaveLength(1)
    panel.render(true, 1)
    await panel.answer(1, large)
    expect(panel.asked[2]).toMatchObject({ row: 1, format: 'json' })
    expect(panel.holds()).toBe(1)
    panel.render(false)
    expect(panel.holds()).toBe(0)
    expect(panel.asked[2].signal?.aborted).toBe(true)
    await panel.answer(2, 'obsolete')
    expect(panel.canCopy()).toBe(false)
    panel.render(true)
    expect(panel.asked).toHaveLength(4)
    await panel.answer(3, '{}')
    expect(panel.canCopy()).toBe(true)
  })

  it('does not read an obsolete explicit target when selection and visibility change together', () => {
    const panel = previewFixture()
    panel.render(false)
    act(() => { cellPreviewRequests.request({ tabId: 't', entry: 'e1', row: 1, column: 0 }) })
    panel.render(true, 2)
    expect(panel.asked.map(item => item.row)).toEqual([2])
  })

  it('does not restart an in-flight raw or formatted read when only the descriptor is republished', async () => {
    const panel = previewFixture()
    panel.render(true)
    panel.metadata()
    panel.render(true)
    expect(panel.asked).toHaveLength(1)
    await panel.answer(0, '{"x":"' + 'x'.repeat(previewWorkerThreshold) + '"}')
    panel.metadata()
    panel.render(true)
    expect(panel.asked.map(read => read.format)).toEqual([undefined, 'json'])
    expect(panel.holds()).toBe(1)
  })

  it('releases the Monaco model and cancels a pending fill on hide, then rebuilds from the pin without a read', async () => {
    const instance = { updateOptions: vi.fn(), setModel: vi.fn(), layout: vi.fn(), setScrollTop: vi.fn(), setScrollLeft: vi.fn() }
    const create = vi.spyOn(editor, 'createQueryEditor').mockReturnValue({ instance, setVisible: vi.fn(), dispose: vi.fn() } as never)
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(71)
    const cancel = vi.spyOn(window, 'cancelAnimationFrame')
    cleanups.push(() => { create.mockRestore(); frame.mockRestore(); cancel.mockRestore() })
    const createModel = vi.fn(() => ({
      updateOptions: vi.fn(), setValue: vi.fn(), dispose: vi.fn(), getLanguageId: () => 'json'
    }))
    const panel = previewFixture({ editor: { createModel } })
    panel.render(false)
    expect(create).not.toHaveBeenCalled()
    panel.render(true)
    await panel.answer(0, '{"x":"' + 'x'.repeat(previewWorkerThreshold) + '"}')
    await panel.answer(1, 'x'.repeat(previewWorkerThreshold))
    expect(createModel).toHaveBeenCalledTimes(1)
    const model = createModel.mock.results[0].value
    expect(model.setValue).toHaveBeenCalled()
    panel.pin()
    panel.render(false)
    expect(cancel).toHaveBeenCalledWith(71)
    expect(model.dispose).toHaveBeenCalledTimes(1)
    expect(instance.setModel).toHaveBeenLastCalledWith(null)
    panel.render(true)
    expect(createModel).toHaveBeenCalledTimes(2)
    expect(createModel.mock.results[1].value.setValue).toHaveBeenCalled()
    expect(panel.asked).toHaveLength(2)
  })

  it('pins a remote sorted cell to the base result even if the view has its own revision', async () => {
    const panel = previewFixture()
    panel.remoteSort()
    panel.render(true)
    await panel.answer(0, '{}')
    panel.pin()
    expect(panel.pinned()).toBe(true)
    panel.render(false)
    panel.sort()
    panel.render(true, 1)
    expect(panel.pinned()).toBe(true)
    expect(panel.asked).toHaveLength(1)
    panel.revise()
    panel.render(true)
    expect(panel.pinned()).toBe(false)
  })

  it.each(['replace', 'revise', 'lose'] as const)('restores a frozen pin without reading after sorting, and drops it on %s', async change => {
    const panel = previewFixture()
    panel.render(true)
    await panel.answer(0, '{}')
    panel.pin()
    panel.render(false)
    panel.sort()
    panel.render(true, 1)
    expect(panel.pinned()).toBe(true)
    expect(panel.canCopy()).toBe(true)
    expect(panel.asked).toHaveLength(1)
    panel[change]()
    panel.render(false)
    expect(panel.pinned()).toBe(false)
    expect(panel.asked).toHaveLength(1)
    panel.render(true)
    expect(panel.canCopy()).toBe(false)
    expect(panel.asked.map(item => item.row)).toEqual(change === 'lose' ? [0] : [0, 1])
  })

  it('loads the selected cell, renders metadata and copy raw, and honors pin state', async () => {
    const getCell = vi.fn(async (_row: number, col: number) => col === 0
      ? { isNull: false, text: '{"env":"prod","tags":["a","b"]}', truncated: false, error: false }
      : { isNull: false, text: 'line1\r\n\tline2', truncated: false, error: false })
    const snap = { state: 'open', rowsAvailable: 2 }
    const handle = {
      subscribe: () => () => {},
      getSnapshot: () => snap,
      getCell
    }
    const descriptor = {
      columns: [
        { name: 'payload', dataType: 'STRUCT<env STRING>', wire: 'text' as const, role: 'json' as const },
        { name: 'notes', dataType: 'nvarchar(max)', wire: 'text' as const }
      ]
    }
    const tab = {
      queryId: 'q1',
      sets: [{ key: 'e1', number: 1, descriptor, handle }]
    } as unknown as TabResults

    let selection: { entry: string; active: { row: number; column: number } } = { entry: 'e1', active: { row: 0, column: 0 } }
    let revision = 0
    const selListeners = new Set<() => void>()
    const setListeners = new Set<() => void>()
    const settingsState: { values: Record<string, unknown> } = {
      values: { 'queryResults.grid.cellPreview': true, 'queryResults.grid.cellPreviewPosition': 'right', 'queryResults.grid.cellPreviewWidth': 380 }
    }
    const writeClipboardText = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const prevVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia?: unknown }).varia = { writeClipboardText }
    cleanups.push(() => { (window as unknown as { varia?: unknown }).varia = prevVaria })

    const results = {
      subscribe: () => () => {},
      getSnapshot: () => 0,
      selections: { subscribe: (l: () => void) => { selListeners.add(l); return () => selListeners.delete(l) }, getSnapshot: () => revision },
      selection: () => selection,
      sortOf: () => undefined,
      focusedEntry: () => tab.sets[0],
      viewState: () => ({ grids: new Map() })
    }
    const workbench = {
      results,
      commands: { execute: vi.fn(async () => true), reportError: vi.fn() },
      documents: { openText: vi.fn(), focusActive: vi.fn() },
      menuTargets: { register: () => {} },
      settings: {
        subscribe: (l: () => void) => { setListeners.add(l); return () => setListeners.delete(l) },
        getSnapshot: () => settingsState,
        choose: vi.fn(async () => {})
      }
    } as unknown as Workbench

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    cleanups.push(() => { act(() => root.unmount()); container.remove() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(CellPreviewPanel, { tabId: 't1', tab, shown: 'e1' }) }))
    })
    await act(async () => { await Promise.resolve() })

    expect(getCell).toHaveBeenCalledWith(0, 0, expect.anything())
    expect(container.querySelector('.profile-facts')?.textContent).toContain('payload')
    expect(container.querySelector('.cell-preview-type')?.textContent).toBe('struct<env string>')

    // Pin the panel and move selection to column 1: panel must stay on column 0.
    const pinButton = container.querySelector<HTMLButtonElement>('button[aria-label="Pin Cell Preview"]')!
    await act(async () => { pinButton.click() })
    await act(async () => {
      selection = { entry: 'e1', active: { row: 0, column: 1 } }
      revision++
      for (const l of selListeners) l()
      await Promise.resolve()
    })
    expect(getCell).toHaveBeenCalledTimes(1)

    // Unpin: panel follows selection to column 1 and Copy Raw copies exact CRLF + tab text.
    const unpinButton = container.querySelector<HTMLButtonElement>('button[aria-label="Unpin Cell Preview"]')!
    await act(async () => { unpinButton.click(); await Promise.resolve() })
    expect(getCell).toHaveBeenCalledWith(0, 1, expect.anything())
    expect(container.querySelector('.cell-preview-eol')?.textContent).toBe('CRLF')

    const copyButton = container.querySelector<HTMLButtonElement>('button.cell-preview-copy')!
    await act(async () => { copyButton.click(); await Promise.resolve() })
    expect(writeClipboardText).toHaveBeenCalledWith('line1\r\n\tline2')
  })
})

describe('GridView double-click preview trigger', () => {
  it('invokes onPreviewCell when double-clicking a data cell', () => {
    const root = document.createElement('div')
    const scroller = document.createElement('div')
    root.appendChild(scroller)
    document.body.appendChild(root)
    for (const [name, value] of [['clientWidth', 900], ['offsetWidth', 900], ['clientHeight', 300]] as const) Object.defineProperty(scroller, name, { value })
    cleanups.push(() => root.remove())

    const onPreviewCell = vi.fn()
    const cache = new Map<string, RowWindow>()
    const keyOf = (first: number, count: number, s: WindowShape) => `${first}:${count}:${s.colStart}:${s.colEnd}`
    const columns = [{ name: 'note', dataType: 'nvarchar(max)', wire: 'text' as const, nullable: true }]
    const snapshot = { rowsRead: 1, rowsStored: 1, rowsAvailable: 1, bytesStored: 0, truncatedCells: 0, state: 'complete' as const, incomplete: false }
    const handle = {
      key: { generation: 1, resultId: 1 },
      columns,
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      getWindow: async (first: number, count: number, s: WindowOptions = {}) => {
        const colStart = s.colStart ?? 0, colEnd = Math.min(1, s.colEnd ?? 1)
        const win: RowWindow = { first, count: 1, colStart, colEnd, text: ['hello\r\nworld'], flags: new Uint8Array(1) }
        cache.set(keyOf(first, count, { colStart, colEnd }), win)
        return win
      },
      peekWindow: (first: number, count: number, s: WindowShape = {}) => cache.get(keyOf(first, count, { colStart: s.colStart ?? 0, colEnd: Math.min(1, s.colEnd ?? 1) })),
      prefetch: vi.fn(),
      measure: vi.fn(async () => ({ rows: 1, widths: Uint16Array.from([12]) })),
      rowBytes: vi.fn(async (first: number) => ({ first, bytes: [], rowsAvailable: 1, estimated: [] }))
    } as unknown as ResultHandle
    const descriptor = { generation: 1, resultId: 1, index: 0, batchNumber: 1, iteration: 1, kind: 'rows', columns, rowsRead: 1, rowsStored: 1, rowsAvailable: 1, bytesStored: 0, truncatedCells: 0, state: 'complete', incomplete: false } as unknown as ResultDescriptor
    const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, widths: Float64Array.from([120]) }

    const view = new GridView({
      root, scroller, entry: 'e1', descriptor, handle, state, resultNumber: 1, resultCount: 1,
      client: {} as never, platform: 'win32', whitespace: 'none',
      onSelection: vi.fn(), onCopy: vi.fn(), onEscape: () => false, onOpenValue: vi.fn(), onPreviewCell, onStatus: vi.fn(), onError: vi.fn()
    })
    cleanups.push(() => view.dispose())

    scroller.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 300, right: 900, bottom: 300, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    scroller.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 80, clientY: 40 }))
    expect(onPreviewCell).toHaveBeenCalledWith(0, 0)
  })
})
