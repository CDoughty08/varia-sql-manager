// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { limits as wire } from '../src/shared/ipc/wire/protocol'
import { gridLimits as grid } from '../src/renderer/src/grid/constants'
import { PreviewPool, PreviewSlot } from '../src/renderer/src/results/PreviewPool'
import type { ResultDescriptor } from '../src/shared/contracts'
import { argsFor, menuForTarget } from '../src/renderer/src/menus/targets'
import { cellPreviewRequests, cellPreviewWidthBounds, cellPreviewWidthIn, clipboardRawText, detectPreviewLanguage, formatPreviewBytes, formatPreviewContent, inspectPreviewText, previewChunkEnd, previewSizeText, previewSource, previewWorkerThreshold, unformattedReason } from '../src/renderer/src/results/cell-preview'
import * as editor from '../src/renderer/src/editor/create-editor'
import CellPreviewPanel from '../src/renderer/src/results/CellPreviewPanel'
import { CellPreviews } from '../src/renderer/src/results/CellPreviews'
import { QueryOutputService } from '../src/renderer/src/services/query-output'
import { settingDef } from '../src/shared/settings/catalog'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { CellValue, ResultHandle, RowWindow, WindowOptions, WindowShape } from '../src/renderer/src/results/ResultClient'
import type { GridViewState, TabResults } from '../src/renderer/src/results/ResultsService'
import { GridView } from '../src/renderer/src/grid/GridView'
import { deferred } from './fixtures/documents'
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
    expect(inspectPreviewText('a\r\nb\nc\rd')).toEqual({ lines: 4, bytes: 8, eol: 'Mixed' })
    expect(formatPreviewBytes(0)).toBe('0 B')
    expect(formatPreviewBytes(80)).toBe('80 B')
    expect(formatPreviewBytes(1536)).toBe('1.5 KB')
    expect(formatPreviewBytes(65_536)).toBe('64 KB')
    expect(formatPreviewBytes(2 * 1024 * 1024)).toBe('2.0 MB')
  })

  it('sizes a binary value by its stored bytes, not its hex text, and says when only the first bytes are here', () => {
    const size = (wire: 'binary' | 'text', text: string, truncated = false) => { const { lines, bytes } = inspectPreviewText(text); return previewSizeText({ wire }, { text, truncated }, lines, bytes) }
    expect(size('binary', '0x02FF00')).toBe('3 B')
    expect(size('binary', '0x')).toBe('0 B')
    expect(size('binary', '0x' + '00'.repeat(16), true)).toBe('first 16 B')
    expect(size('text', '0x02FF00')).toBe('1 line · 8 B')
    expect(size('text', 'a\nb')).toBe('2 lines · 3 B')
    expect(size('text', 'cut', true)).toBe('1 line · first 3 B')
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
  it('offers dock moves in its own context menu and checks Cell Preview: Dock on Left in the toolbar overflow menu', async () => {
    const { menus, commands, settings, documents } = fixture()
    const tabId = documents.create('query.sql', '', 'master').id
    expect(menuForTarget.cellPreview).toBe('output.preview.context')
    const target = { kind: 'cellPreview', tabId } as const
    const titles = () => menus.resolve('output.preview.context', target).map(item => item.kind === 'separator' ? '-' : item.title)
    const onLeft = () => menus.resolve('output.tools', { kind: 'resultsTools', tabId }).find(item => item.kind === 'command' && item.id === 'output.toggleCellPreviewLeft')
    expect(titles()).toEqual(['Move to Left', '-', 'Close Cell Preview'])
    expect(onLeft()).toMatchObject({ title: 'Cell Preview: Dock on Left', checked: false })

    await commands.execute('output.moveCellPreviewLeft', undefined, 'menu')
    expect(settings.getSnapshot().values['queryResults.grid.cellPreviewPosition']).toBe('left')
    expect(titles()).toEqual(['Move to Right', '-', 'Close Cell Preview'])
    expect(onLeft()).toMatchObject({ checked: true })

    await commands.execute('output.toggleCellPreviewLeft', undefined, 'toolbar')
    expect(settings.getSnapshot().values['queryResults.grid.cellPreviewPosition']).toBe('right')
    await commands.execute('output.toggleCellPreview', undefined, 'toolbar')
    expect(commands.isToggled('output.toggleCellPreview', { tabId })).toBe(true)
    expect(settings.getSnapshot().values['queryResults.grid.cellPreview']).toBe(false)
    await commands.execute('output.closeCellPreview', argsFor(target), 'menu')
    expect(commands.isToggled('output.toggleCellPreview', { tabId })).toBe(false)
    expect(settings.getSnapshot().values['queryResults.grid.cellPreview']).toBe(false)
  })
})

/** A stable entry whose sort, result and residence can change independently while the panel stays mounted. */
function previewFixture(monaco?: object, previews = new CellPreviews(), active = () => 't', editorOptions?: object, abort: 'reject' | 'ignore' = 'ignore') {
  const asked: { row: number; view?: number; format?: string; signal?: AbortSignal; resolve(value: CellValue): void }[] = []
  let snapshot = { state: 'complete', rowsAvailable: 3, revision: 0 }
  const handle = (resultId: number, view?: number) => ({
    key: { generation: 1, resultId, view },
    getSnapshot: () => snapshot, subscribe: () => () => {},
    getCell: (row: number, _col: number, o: { format?: string; signal?: AbortSignal }) => new Promise<CellValue>((resolve, reject) => {
      const cancelled = () => reject(new DOMException('Canceled', 'AbortError'))
      if (abort === 'reject' && o.signal) {
        if (o.signal.aborted) return cancelled()
        o.signal.addEventListener('abort', cancelled, { once: true })
      }
      asked.push({ row, view, ...o, resolve(value) {
        o.signal?.removeEventListener('abort', cancelled)
        resolve(value)
      } })
    })
  })
  const descriptor = { columns: [{ name: 'payload', dataType: 'json', wire: 'text', role: 'json' }] }
  let entry = { key: 'e1', number: 1, descriptor, handle: handle(1) }
  const second = { key: 'e2', number: 2, descriptor, handle: handle(3) }
  const other = { key: 'e1', number: 1, descriptor, handle: handle(4) }
  let view: ReturnType<typeof handle> | undefined = handle(1, 2), row: number | null = 0
  let prepared: ReturnType<typeof handle> | undefined
  const holds = new Set<{ view?: number }>()
  const empty = { subscribe: () => () => {}, getSnapshot: () => 0 }
  const settings = { values: { 'queryResults.grid.cellPreview': true, 'queryResults.grid.cellPreviewWidth': 380 } }
  const results = {
    ...empty, previews, selections: empty,
    selection: (_tabId: string, key: string) => row === null ? undefined : { entry: key, active: { row, column: 0 } },
    sortOf: (tabId: string, key: string) => tabId === 't' && key === entry.key ? { view: prepared ?? view } : undefined,
    drawnViewOf: (tabId: string, key: string) => tabId === 't' && key === entry.key ? view : undefined,
    focusedEntry: (tabId: string) => tabId === 't' ? entry : other,
    holdView: (_tabId: string, _key: string, held: ReturnType<typeof handle>) => {
      const lease = { view: held.key.view }
      holds.add(lease)
      return () => { holds.delete(lease) }
    }
  }
  const notify = vi.fn(), openText = vi.fn()
  const workbench = {
    output: new QueryOutputService(),
    notifications: { notify }, documents: { openText, focusActive: vi.fn(), getSnapshot: () => ({ activeId: active() }), get: (id: string) => ({ name: id + '.sql' }) },
    monaco, editorOptions, results, menuTargets: { register: () => {} }, settings: { ...empty, getSnapshot: () => settings }
  } as unknown as Workbench
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  cleanups.push(() => { act(() => root.unmount()); container.remove(); cellPreviewRequests.clear('t') })
  const render = (paneVisible: boolean, next: number | null = row, { tabId = 't', queryId = 'query', shown = 'e1' } = {}) => {
    row = next
    const tab = { queryId, sets: tabId === 't' ? [entry, second] : [other] } as unknown as TabResults
    act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(CellPreviewPanel, { tabId, tab, shown, paneVisible }) })) })
  }
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  const language = () => container.querySelector<HTMLSelectElement>('[aria-label="Syntax language"]')!
  const raw = () => container.querySelector<HTMLButtonElement>('button[title="Show exact stored characters"]')!
  const pressed = (element: HTMLButtonElement) => element.getAttribute('aria-pressed') === 'true'
  return {
    asked, render, holds: () => holds.size, heldViews: () => [...holds].map(lease => lease.view),
    asXml: () => { descriptor.columns[0] = { name: 'payload', dataType: 'xml', wire: 'text', role: 'xml' } },
    base: () => entry.handle as unknown as ResultHandle,
    closeButton: () => button('Close Cell Preview'),
    unmount: () => act(() => { root.render(null) }),
    request: (row: number, key = 'e1') => act(() => {
      const source = key === entry.key ? view ?? entry.handle : key === second.key ? second.handle : undefined
      cellPreviewRequests.request({ tabId: 't', entry: key, row, column: 0, ...source ? { source: previewSource(source as unknown as ResultHandle) } : {} })
    }),
    notify,
    raw: () => act(() => { raw().click() }),
    prettyTitle: () => container.querySelector<HTMLButtonElement>('.segmented-option[data-value="pretty"]')!.title,
    canPin: () => !button('Pin Cell Preview').disabled,
    facts: () => container.querySelector('.profile-facts')?.textContent,
    stats: () => container.querySelector('.cell-preview-stat')?.textContent,
    pretty: () => act(() => { container.querySelector<HTMLButtonElement>('button[title="Pretty-print JSON or XML"]')!.click() }),
    options: () => ({ language: language().value, raw: raw().getAttribute('aria-checked') === 'true', wrap: pressed(button('Word Wrap')), whitespace: pressed(button('Show White Space')) }),
    customize: () => {
      act(() => { language().value = 'json'; language().dispatchEvent(new Event('change', { bubbles: true })) })
      act(() => { raw().click() })
      act(() => { button('Word Wrap').click() })
      act(() => { button('Show White Space').click() })
    },
    unread: (index: number) => act(async () => { asked[index].resolve({ text: '', formatted: false, isNull: false, truncated: false, error: true }) }),
    choose: (value: string) => act(() => { language().value = value; language().dispatchEvent(new Event('change', { bubbles: true })) }),
    answer: (index: number, text: string, truncated = false) => act(async () => {
      asked[index].resolve({ text, formatted: !!asked[index].format, isNull: false, truncated, error: false })
    }),
    refuse: (index: number, text: string, refused?: 'size' | 'depth') => act(async () => { asked[index].resolve({ text, formatted: false, isNull: false, truncated: false, error: false, refused }) }),
    load: () => act(() => {
      const load = button('Load Cell Preview')
      load.focus()
      load.click()
    }),
    focused: () => document.activeElement === container.querySelector('aside'),
    open: () => act(() => { button('Open Value in New Tab').click() }),
    openText,
    eol: () => container.querySelector('.cell-preview-eol')?.textContent,
    pin: () => act(() => { button('Pin Cell Preview').click() }),
    unpin: () => act(() => { button('Unpin Cell Preview').click() }),
    chips: () => [...container.querySelectorAll('.cell-preview-facts .cell-preview-chip')].map(chip => chip.textContent),
    chip: (label: string) => button(label),
    outline: () => [...container.querySelector('aside')!.children].filter(child => !child.classList.contains('visually-hidden')).map(child => child.className),
    announced: () => container.querySelector('.cell-preview-panel > .visually-hidden[role="status"]')?.textContent,
    pinned: () => !!container.querySelector('[aria-label="Unpin Cell Preview"]'),
    copyButton: () => container.querySelector<HTMLButtonElement>('.cell-preview-copy')!,
    canCopy: () => container.querySelector<HTMLButtonElement>('.cell-preview-copy')?.disabled === false,
    metadata: () => { entry = { ...entry, descriptor: { ...descriptor } } },
    baseOrder: () => { view = undefined },
    sort: () => { view = handle(1, 3) },
    prepareSort: () => { prepared = handle(1, 3) },
    finishSort: () => act(() => { view = prepared; prepared = undefined; results.previews.drawnChanged('t') }),
    filter: () => {
      const filtered = { ...snapshot, rowsAvailable: 2 }
      view = { ...handle(1, 4), getSnapshot: () => filtered }
    },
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

describe('CellPreviewPanel remounts', () => {
  const defaults = { language: 'auto', raw: false, wrap: true, whitespace: false }
  const customized = { language: 'json', raw: true, wrap: false, whitespace: true }

  it('says why a value has no Pretty view: its size, its nesting, its text or its kind', async () => {
    const large = JSON.stringify({ value: 'x'.repeat(previewWorkerThreshold) })
    for (const [refused, title] of [['size', 'Too large to format'], ['depth', 'Nested too deeply to format'], [undefined, 'Not valid JSON, so it cannot be formatted']] as const) {
      const panel = previewFixture()
      panel.render(true)
      await panel.answer(0, large)
      expect(panel.prettyTitle()).toBe('Formatting…')
      await panel.refuse(1, large, refused)
      expect(panel.prettyTitle()).toBe(title)
      panel.unmount()
    }
    // A short value is formatted in the panel, without the worker.
    const short = previewFixture()
    short.render(true)
    await short.answer(0, '['.repeat(600) + ']'.repeat(600))
    expect([short.asked.length, short.prettyTitle()]).toEqual([1, 'Nested too deeply to format'])
    short.unmount()
    expect(unformattedReason({ text: 'plain', truncated: false }, 'plaintext', undefined)).toBe('Only JSON and XML values can be formatted')
    expect(unformattedReason({ text: '{"a":', truncated: true }, 'json', undefined)).toBe('A truncated value cannot be formatted')
    expect(unformattedReason({ text: ' '.repeat(grid.formattedChars + 1), truncated: false }, 'xml', undefined)).toBe('Too large to format')
  })

  it('calls a value invalid only when formatting it as the chosen language refused it', async () => {
    const large = JSON.stringify({ value: 'x'.repeat(previewWorkerThreshold) })
    const pinned = previewFixture()
    pinned.render(true)
    await pinned.answer(0, large)
    pinned.choose('xml')
    await pinned.refuse(pinned.asked.length - 1, large)
    expect(pinned.prettyTitle()).toBe('Not valid XML, so it cannot be formatted')
    pinned.pin()
    pinned.choose('auto')
    expect(pinned.prettyTitle()).toBe('Unpin the value to format it')
    pinned.unmount()
    const unread = previewFixture()
    unread.render(true)
    await unread.answer(0, large)
    await unread.unread(1)
    expect(unread.prettyTitle()).toBe('The value could not be read for formatting')
  })

  it('says that a value could not be read in the shared error, with its details to copy', async () => {
    const panel = previewFixture()
    panel.render(true)
    await panel.unread(0)
    const error = document.querySelector('.cell-preview-empty > .inline-error')!
    expect(error.querySelector('[role="status"]')?.textContent).toBe('This value could not be read.')
    expect(error.querySelector('[data-icon="error"]')).not.toBeNull()
    expect([...error.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Copy details'])
  })

  it('restores the frozen value and options across a sort, then unpins to the latest selection', async () => {
    const panel = previewFixture()
    panel.render(true)
    const value = 'x'.repeat(previewWorkerThreshold)
    await panel.answer(0, `{"pinned":"${value}"}`)
    await panel.answer(1, `{\n  "pinned": "${value}"\n}`)
    panel.customize()
    panel.pin()
    panel.unmount()
    expect(panel.holds()).toBe(0)
    panel.sort()
    panel.render(true, 1)
    expect(panel.pinned()).toBe(true)
    expect(panel.facts()).toContain('Row 1')
    expect(panel.canCopy()).toBe(true)
    expect(panel.options()).toEqual(customized)
    expect(panel.stats()).toContain('1 line')
    panel.pretty()
    expect(panel.stats()).toContain('3 lines')
    panel.render(true, 2)
    expect(panel.asked.map(read => read.format)).toEqual([undefined, 'json'])
    expect(panel.holds()).toBe(0)
    panel.unpin()
    expect(panel.asked.map(read => read.row)).toEqual([0, 0, 2])
    expect(panel.facts()).toContain('Row 3')
    expect(panel.canCopy()).toBe(false)
    await panel.answer(2, '{"current":3}')
    expect(panel.canCopy()).toBe(true)
  })

  it('says that a value is cut and that it is pinned with chips in its bar, so the editor below keeps its place', async () => {
    const preview = previewFixture()
    preview.render(true)
    await preview.answer(0, '{"value":1}')
    const outline = preview.outline()
    expect([preview.chips(), preview.announced()]).toEqual([[], ''])
    preview.render(true, 1)
    await preview.answer(1, '{"value":', true)
    expect(preview.chips()).toEqual(['Truncated'])
    expect(preview.announced()).toMatch(/^Stored value truncated at .+; shown unformatted\.$/)
    expect(preview.chip('Truncated').title).toBe(preview.announced())
    preview.pin()
    expect(preview.chips()).toEqual(['Truncated', 'Pinned'])
    expect(preview.outline()).toEqual(outline)
    act(() => preview.chip('Pinned').click())
    const popover = document.querySelector('.cell-preview-popover')!
    expect(popover.textContent).toContain('Pinned to payload · Row 2')
    preview.render(true, 0)
    act(() => [...popover.querySelectorAll('button')].find(button => button.textContent === 'Follow selection')!.click())
    expect(preview.pinned()).toBe(false)
    expect(document.querySelector('.cell-preview-popover')).toBeNull()
    // The chip is gone, so the keyboard is at the button that pins again.
    expect(document.activeElement).toBe(preview.chip('Pin Cell Preview'))
    expect(preview.facts()).toContain('Row 1')
  })

  it('unpins to the newly selected grid without revisiting its previous explicit target', async () => {
    const panel = previewFixture()
    panel.render(true, null, { shown: 'e2' })
    panel.request(2, 'e2')
    await panel.answer(0, '{"explicit":3}')
    panel.render(true, 0)
    await panel.answer(1, '{"pinned":1}')
    panel.pin()
    panel.unmount()
    panel.render(true, null, { shown: 'e2' })
    expect(panel.pinned()).toBe(true)
    panel.unpin()
    expect(panel.facts()).toContain('Select a cell')
    expect(panel.asked).toHaveLength(2)
    panel.render(true, 1, { shown: 'e2' })
    expect(panel.asked[2]).toMatchObject({ row: 1, view: undefined })
  })

  it('keeps a pin local to its query even when another query uses the same entry key', async () => {
    const panel = previewFixture()
    panel.render(true)
    await panel.answer(0, '{"first":1}')
    panel.customize()
    panel.pin()
    panel.unmount()
    panel.render(true, 1, { tabId: 'other', queryId: 'other-query' })
    expect(panel.pinned()).toBe(false)
    expect(panel.asked.map(read => read.row)).toEqual([0, 1])
    await panel.answer(1, '{"second":2}')
    expect(panel.options()).toEqual(defaults)
    panel.unmount()
    panel.render(true, 2)
    expect(panel.pinned()).toBe(true)
    expect(panel.facts()).toContain('Row 1')
    expect(panel.options()).toEqual(customized)
    expect(panel.asked).toHaveLength(2)
  })

  it('explains a refused pin without losing the value or leaving selection mode', async () => {
    const panel = previewFixture(undefined, new CellPreviews(undefined, 1))
    panel.render(true)
    await panel.answer(0, '{}')
    panel.pin()
    expect(panel.pinned()).toBe(false)
    expect(panel.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ severity: 'warning', message: expect.stringMatching(/Unpin another cell/) }))
    expect(panel.canCopy()).toBe(true)
    panel.render(true, 2)
    expect(panel.asked.map(item => item.row)).toEqual([0, 2])
    await panel.answer(1, '0')
    panel.pin()
    expect(panel.pinned()).toBe(true)
  })

  it('announces a released pin only when its query returns and only once across subsequent remounts', async () => {
    const store = new CellPreviews(undefined, 2)
    const panel = previewFixture(undefined, store)
    panel.render(true)
    await panel.answer(0, '{}')
    panel.pin()
    panel.render(false)
    const other = previewFixture(undefined, store)
    other.render(true, 1, { tabId: 'other', queryId: 'another-query' })
    await other.answer(0, '[]')
    other.pin()
    expect(other.notify).not.toHaveBeenCalled()
    expect(panel.notify).not.toHaveBeenCalled()
    panel.render(true)
    expect(panel.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ severity: 'info', message: expect.stringMatching(/released.*t\.sql/) }))
    panel.unmount()
    panel.render(true)
    expect(panel.notify).toHaveBeenCalledTimes(1)
  })

  it('waits for a large formatted value before pinning in Raw mode so Pretty works on return', async () => {
    const panel = previewFixture()
    panel.render(true)
    await panel.answer(0, '{"x":"' + 'x'.repeat(previewWorkerThreshold) + '"}')
    // Raw can be picked while the value is still being formatted.
    expect(panel.options().raw).toBe(false)
    panel.raw()
    expect(panel.options().raw).toBe(true)
    expect(panel.canPin()).toBe(false)
    await panel.answer(1, '{ "x": "formatted" }')
    expect(panel.canPin()).toBe(true)
    panel.pin()
    panel.unmount()
    panel.render(true)
    expect(panel.options().raw).toBe(true)
    panel.pretty()
    expect(panel.options().raw).toBe(false)
    expect(panel.asked).toHaveLength(2)
  })

  it('keeps a language chosen on a frozen sorted cell out of a new preview at the same coordinates', async () => {
    const panel = previewFixture()
    panel.render(true)
    await panel.answer(0, '{}')
    panel.pin()
    panel.customize()
    panel.baseOrder()
    panel.render(true)
    expect(panel.options().language).toBe('json')
    panel.request(0)
    await panel.answer(1, '{"new":1}')
    expect(panel.pinned()).toBe(false)
    expect(panel.options().language).toBe('auto')
  })

  it('resets the language override if a new row order occupies the same position while unmounted', async () => {
    const panel = previewFixture()
    panel.render(true)
    await panel.answer(0, '{}')
    panel.customize()
    panel.unmount()
    panel.sort()
    panel.render(true)
    await panel.answer(1, '{"other":1}')
    expect(panel.options()).toEqual({ ...customized, language: 'auto' })
  })

  it('reads a saved explicit target once without a selection and follows the next selection', async () => {
    const panel = previewFixture()
    panel.render(true, null)
    panel.request(1)
    await panel.answer(0, '{"explicit":2}')
    panel.unmount()
    panel.render(true, null)
    panel.render(true, null)
    expect(panel.asked.map(read => read.row)).toEqual([1, 1])
    expect(panel.canCopy()).toBe(false)
    await panel.answer(1, '{"explicit":2}')
    expect(panel.facts()).toContain('Row 2')
    panel.render(true, 2)
    expect(panel.asked.map(read => read.row)).toEqual([1, 1, 2])
    panel.unmount()
    panel.render(true, null)
    expect(panel.asked).toHaveLength(3)
    expect(panel.facts()).toContain('Select a cell')
  })

  it('consumes a buffered request before restoring a pin or reading the selected row', async () => {
    const panel = previewFixture()
    panel.render(true)
    await panel.answer(0, '{"pinned":1}')
    panel.pin()
    panel.unmount()
    panel.request(2)
    panel.render(true, 1)
    expect(panel.pinned()).toBe(false)
    expect(panel.asked.map(read => read.row)).toEqual([0, 2])
    expect(panel.facts()).toContain('Row 3')
    expect(cellPreviewRequests.take('t')).toBeUndefined()
    await panel.answer(1, '{"explicit":3}')
    panel.render(true, 0)
    expect(panel.asked.map(read => read.row)).toEqual([0, 2, 0])
  })

  it('honors an explicit cell sent just before the newly focused grid reaches the panel', async () => {
    const panel = previewFixture()
    panel.render(true, 0)
    await panel.answer(0, '{"first":1}')
    panel.request(2, 'e2')
    panel.render(true, 0, { shown: 'e2' })
    expect(panel.asked.map(read => read.row)).toEqual([0, 2])
    expect(panel.facts()).toContain('Row 3')
  })

  it.each(['filter', 'sort'] as const)('keeps a pin when a buffered request became stale after a %s', async change => {
    const panel = previewFixture()
    panel.render(true)
    await panel.answer(0, '{"pinned":1}')
    panel.pin()
    panel.unmount()
    panel.request(2)
    panel[change]()
    panel.render(true, 1)
    expect(panel.pinned()).toBe(true)
    expect(panel.canCopy()).toBe(true)
    expect(panel.asked).toHaveLength(1)
  })

  it.each(['filter', 'sort'] as const)('falls back to the selection if a %s invalidated the saved explicit row during unmount', async change => {
    const panel = previewFixture()
    panel.render(true, 0)
    panel.request(2)
    await panel.answer(1, '{"explicit":3}')
    panel.unmount()
    panel[change]()
    panel.render(true, 0)
    expect(panel.asked.map(read => read.row)).toEqual([0, 2, 0])
    expect(panel.facts()).toContain('Row 1')
  })

  it('ignores a buffered request for a removed grid and reads the surviving selection once', () => {
    const panel = previewFixture()
    panel.request(2, 'removed')
    panel.render(true, 1)
    expect(panel.asked.map(read => read.row)).toEqual([1])
  })

  it('remembers display choices by entry without retaining unpinned text', async () => {
    const panel = previewFixture()
    panel.render(true)
    await panel.answer(0, '{"first":1}')
    panel.customize()
    panel.render(true, 0, { shown: 'e2' })
    await panel.answer(1, '{"second":2}')
    expect(panel.options()).toEqual(defaults)
    panel.unmount()
    panel.render(true, 0)
    expect(panel.asked).toHaveLength(3)
    expect(panel.canCopy()).toBe(false)
    await panel.answer(2, '{"first":1}')
    expect(panel.options()).toEqual(customized)
  })

  it.each(['query', 'replace', 'revise'] as const)('drops the old pin and choices on %s while unmounted', async change => {
    const panel = previewFixture()
    panel.render(true)
    await panel.answer(0, '{"old":1}')
    panel.customize()
    panel.pin()
    panel.unmount()
    if (change !== 'query') panel[change]()
    panel.render(true, 1, change === 'query' ? { queryId: 'rerun' } : {})
    expect(panel.pinned()).toBe(false)
    expect(panel.canCopy()).toBe(false)
    expect(panel.asked.map(read => read.row)).toEqual([0, 1])
    await panel.answer(1, '{"new":2}')
    expect(panel.options()).toEqual(defaults)
  })
})

describe('CellPreviewPanel component', () => {
  it('opens a frozen JSON value in a tab after selection changes without a second read', async () => {
    const panel = previewFixture()
    panel.render(true)
    const json = '{"key":42}'
    await panel.answer(0, json)
    panel.pin()
    panel.render(true, 2)
    panel.open()
    expect(panel.openText).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'json', text: formatPreviewContent(json, 'json', false).text
    }))
    expect(panel.asked).toHaveLength(1)
  })

  it('protects the focused model from a later language change after manual Load', () => {
    const pool = new PreviewPool(12)
    const focused = new PreviewSlot(pool, () => true)
    const other = new PreviewSlot(pool, () => false)
    const small = { raw: { text: '123', isNull: false, error: false, truncated: false, formatted: false } }
    const expanded = { ...small, pretty: { lang: 'xml' as const, text: '1234567', formatted: true } }
    focused.accept(small)
    other.accept({ ...small, pretty: { ...expanded.pretty, text: '1234' } })
    expect(other.isPaused()).toBe(true)
    other.load()
    other.accept(small)
    other.finishLoad()
    other.accept({ ...small, pretty: { ...expanded.pretty, text: '1234' } })
    expect(other.isPaused()).toBe(true)
    expect(focused.getSnapshot()).toBe(small)
    other.load()
    other.accept(expanded)
    expect(other.getSnapshot()).toMatchObject({ error: expect.stringMatching(/too large/) })
    expect(focused.getSnapshot()).toBe(small)
  })

  it('admits the largest binary cell including its prefix and the entire model', () => {
    const pool = new PreviewPool()
    const binary = new PreviewSlot(pool, () => true)
    const text = '0x' + 'FF'.repeat(wire.cell.maxBinary)
    const value = { raw: { text, isNull: false, error: false, truncated: false, formatted: false } }
    binary.accept(value)
    expect(binary.getSnapshot()).toBe(value)
    const sibling = new PreviewSlot(pool, () => false)
    sibling.accept({ raw: { ...value.raw, text: '0' } })
    expect(sibling.isPaused()).toBe(true)
    binary.clear()
    sibling.load()
    sibling.accept(value)
    expect(sibling.getSnapshot()).toBe(value)
  })

  it.each([0, grid.documentFirstChunk, 'xml'] as const)('preserves CRLF for selection copy (%s)', async scenario => {
    const prefix = scenario === 'xml' ? 0 : scenario
    const instance = { updateOptions: vi.fn(), setModel: vi.fn(), layout: vi.fn(), setScrollTop: vi.fn(), setScrollLeft: vi.fn() }
    const create = vi.spyOn(editor, 'createQueryEditor').mockReturnValue({ instance, setVisible: vi.fn(), dispose: vi.fn() } as never)
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(73)
    cleanups.push(() => { create.mockRestore(); frame.mockRestore() })
    let eol = '\n'
    const model = {
      updateOptions: vi.fn(), dispose: vi.fn(), isDisposed: () => false, getLanguageId: () => 'json',
      setValue: vi.fn((value: string) => { eol = value.includes('\r\n') ? '\r\n' : '\n' }),
      getEOL: () => eol, setEOL: vi.fn((kind: number) => { eol = kind ? '\r\n' : '\n' }),
      getLineCount: () => 1, getLineMaxColumn: () => prefix + 1, applyEdits: vi.fn()
    }
    const panel = previewFixture({ editor: { createModel: () => model, setModelLanguage: vi.fn() } })
    if (scenario === 'xml') panel.asXml()
    panel.render(true)
    expect(create.mock.calls[0]![2]).toMatchObject({ findAboveText: true })
    const text = scenario === 'xml' ? '<a>one\r\ntwo</a>' : 'x'.repeat(prefix) + '\r\nsecond'
    await panel.answer(0, text)
    expect(panel.eol()).toBe('CRLF')
    expect(model.getEOL()).toBe('\r\n')
    if (prefix) {
      expect(model.setEOL).toHaveBeenCalledWith(1)
      act(() => { frame.mock.calls.at(-1)![0](0) })
      expect(model.applyEdits).toHaveBeenCalledWith([expect.objectContaining({ text: '\r\nsecond' })])
    } else expect(model.setValue).toHaveBeenLastCalledWith(text)
    if (scenario === 'xml') {
      expect(formatPreviewContent(text, 'xml', false)).toEqual({ formatted: true, text })
      expect(panel.options().raw).toBe(false)
      panel.raw()
      expect(model.getEOL()).toBe('\r\n')
    }
  })

  it('sizes the line numbers for the whole value before its second chunk, and back for a short one', async () => {
    const calls: unknown[] = []
    const instance = { updateOptions: vi.fn((options: object) => { if ('lineNumbersMinChars' in options) calls.push(options.lineNumbersMinChars) }), setModel: vi.fn(), layout: vi.fn(), setScrollTop: vi.fn(), setScrollLeft: vi.fn() }
    const create = vi.spyOn(editor, 'createQueryEditor').mockReturnValue({ instance, setVisible: vi.fn(), dispose: vi.fn() } as never)
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(75)
    cleanups.push(() => { create.mockRestore(); frame.mockRestore() })
    const model = {
      updateOptions: vi.fn(), dispose: vi.fn(), isDisposed: () => false, getLanguageId: () => 'json', getEOL: () => '\n',
      setValue: vi.fn((value: string) => { calls.push(value.length) }), getLineCount: () => 1, getLineMaxColumn: () => 1, applyEdits: vi.fn(() => { calls.push('chunk') })
    }
    const panel = previewFixture({ editor: { createModel: () => model, setModelLanguage: vi.fn() } })
    panel.render(true)
    calls.length = 0
    await panel.answer(0, 'x\n'.repeat(12_000))
    act(() => { frame.mock.calls.at(-1)![0](0) })
    // The width follows the small first chunk: before it, the editor could still hold the last long value.
    expect(calls).toEqual([grid.documentFirstChunk, 5, 'chunk'])
    calls.length = 0
    panel.render(true, 1)
    await panel.answer(1, 'next')
    expect(calls.at(-1)).toBe(3)
  })

  it('keeps the editor and focus across an empty target, clearing text and cancelling its fill', async () => {
    const instance = { updateOptions: vi.fn(), setModel: vi.fn(), layout: vi.fn(), setScrollTop: vi.fn(), setScrollLeft: vi.fn() }
    const dispose = vi.fn()
    const create = vi.spyOn(editor, 'createQueryEditor').mockReturnValue({ instance, setVisible: vi.fn(), dispose } as never)
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(74)
    const cancel = vi.spyOn(window, 'cancelAnimationFrame')
    const accept = vi.spyOn(PreviewSlot.prototype, 'accept')
    cleanups.push(() => { create.mockRestore(); frame.mockRestore(); cancel.mockRestore(); accept.mockRestore() })
    const model = { updateOptions: vi.fn(), setValue: vi.fn(), dispose: vi.fn(), getLanguageId: () => 'json', getEOL: () => '\n' }
    const createModel = vi.fn(() => model)
    const panel = previewFixture({ editor: { createModel, setModelLanguage: vi.fn() } })
    panel.render(true, null)
    const button = panel.closeButton()
    button.focus()
    panel.render(true, 0)
    await panel.answer(0, 'x'.repeat(grid.documentFirstChunk + 1))
    const slot = accept.mock.contexts[0] as PreviewSlot
    expect(slot.getSnapshot()).toBeDefined()
    panel.render(true, null)
    expect(slot.getSnapshot()).toBeUndefined()
    expect(model.setValue).toHaveBeenLastCalledWith('')
    expect(cancel).toHaveBeenCalledWith(74)
    expect(panel.canCopy()).toBe(false)
    expect(panel.asked).toHaveLength(1)
    panel.render(true, 1)
    await panel.answer(1, 'next')
    expect(model.setValue).toHaveBeenLastCalledWith('next')
    expect(document.activeElement).toBe(button)
    expect(create).toHaveBeenCalledOnce()
    expect(createModel).toHaveBeenCalledOnce()
    expect(dispose).not.toHaveBeenCalled()
  })

  it('normalizes only the model line endings so CR does not expand to CRLF', async () => {
    const instance = { updateOptions: vi.fn(), setModel: vi.fn(), layout: vi.fn(), setScrollTop: vi.fn(), setScrollLeft: vi.fn() }
    const create = vi.spyOn(editor, 'createQueryEditor').mockReturnValue({ instance, setVisible: vi.fn(), dispose: vi.fn() } as never)
    cleanups.push(() => create.mockRestore())
    const model = { updateOptions: vi.fn(), setValue: vi.fn(), dispose: vi.fn(), getLanguageId: () => 'json' }
    const panel = previewFixture({ editor: { createModel: () => model } })
    panel.render(true)
    await panel.answer(0, '1\r2\r\n3\n4')
    expect(model.setValue).toHaveBeenLastCalledWith('1\n2\n3\n4')
    expect(panel.eol()).toBe('Mixed')
  })

  it.each(['reject', 'ignore'] as const)('gives queued reads to the focused query and releases a slot on settlement (abort: %s)', async abort => {
    const previews = new CellPreviews()
    let active = 'tab-0'
    const panels = Array.from({ length: 6 }, (_, i) => {
      const panel = previewFixture(undefined, previews, () => active, undefined, abort)
      panel.render(true, i % 3, { tabId: 'tab-' + i })
      return panel
    })
    const counts = () => panels.map(panel => panel.asked.length)
    expect(counts()).toEqual([1, 1, 0, 0, 0, 0])
    active = 'tab-4'
    panels[2].render(false, 2, { tabId: 'tab-2' })
    await panels[0].answer(0, '{"x":"' + 'x'.repeat(previewWorkerThreshold) + '"}')
    expect(counts()).toEqual([1, 1, 0, 0, 1, 0])
    active = 'tab-0'
    await panels[1].answer(0, '1')
    expect(panels[0].asked[1].format).toBe('json')
    panels[0].render(false, 0, { tabId: 'tab-0' })
    expect(panels[0].asked[1].signal?.aborted).toBe(true)
    // ResultClient rejects immediately. A producer that ignores abort keeps its slot until it settles.
    await act(async () => {})
    expect(counts()).toEqual([2, 1, 0, abort === 'reject' ? 1 : 0, 1, 0])
    await panels[0].answer(1, 'obsolete')
    expect(counts()).toEqual([2, 1, 0, 1, 1, 0])
    expect(panels[0].canCopy()).toBe(false)
  })

  it('bounds visible text including models and restores a displaced pin without rereading', async () => {
    const previews = new CellPreviews()
    let active = 't'
    const first = previewFixture(undefined, previews, () => active)
    const second = previewFixture(undefined, previews, () => active)
    const openSecond = () => second.render(true, 0, { tabId: 'second' })
    const raw = 'x'.repeat(2_097_152)
    const formatted = 'z'.repeat(4_194_304)
    first.render(true)
    await first.answer(0, raw)
    await first.answer(1, formatted)
    first.pin()
    openSecond()
    await second.answer(0, raw)
    await second.answer(1, formatted)
    expect(second.canCopy()).toBe(false)
    expect(first.canCopy()).toBe(true)
    active = 'second'
    second.load()
    expect(second.focused()).toBe(true)
    await second.answer(2, raw)
    await second.answer(3, formatted)
    expect(first.pinned()).toBe(true)
    expect(first.canCopy()).toBe(false)
    expect(second.canCopy()).toBe(true)
    openSecond()
    expect(second.asked).toHaveLength(4)
    first.load()
    expect(first.canCopy()).toBe(true)
    expect(first.asked).toHaveLength(2)
    expect(second.canCopy()).toBe(false)
    first.unmount()
    second.load()
    await second.answer(4, '1')
    expect(second.canCopy()).toBe(true)
  })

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

  it.each(['base', 'sorted'] as const)('keeps the displayed %s order for Preview Cell until the prepared sort reaches the grid', async order => {
    const panel = previewFixture()
    if (order === 'base') panel.baseOrder()
    panel.render(true, 0)
    await panel.answer(0, '{"first":1}')
    panel.prepareSort()
    panel.render(true)
    expect(panel.asked).toHaveLength(1)
    panel.request(2)
    expect(panel.asked[1]).toMatchObject({ row: 2, view: order === 'base' ? undefined : 2 })
    expect(panel.heldViews()).toEqual(order === 'base' ? [] : [2])
    panel.finishSort()
    expect(panel.asked[1].signal?.aborted).toBe(true)
    expect(panel.heldViews()).toEqual([3])
    expect(panel.asked[2]).toMatchObject({ row: 0, view: 3 })
    await panel.answer(1, '{"stale":3}')
    expect(panel.heldViews()).toEqual([3])
    expect(panel.canCopy()).toBe(false)
    await panel.answer(2, '{"sorted":1}')
    expect(panel.holds()).toBe(0)
    expect(panel.canCopy()).toBe(true)
    expect(panel.asked).toHaveLength(3)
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

  it('starts large values on a model with bracket work disabled before attachment', async () => {
    const attached: boolean[] = []
    const instance = { updateOptions: vi.fn(), setModel: (model: { brackets: boolean } | null) => {
      if (model) attached.push(model.brackets)
    }, layout: vi.fn(), setScrollTop: vi.fn(), setScrollLeft: vi.fn() }
    const create = vi.spyOn(editor, 'createQueryEditor').mockReturnValue({ instance, setVisible: vi.fn(), dispose: vi.fn() } as never)
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(72)
    cleanups.push(() => { create.mockRestore(); frame.mockRestore() })
    const createModel = vi.fn(() => ({
      brackets: true,
      onDidChangeOptions: vi.fn(),
      getOptions() { return { bracketPairColorizationOptions: { enabled: this.brackets } } },
      updateOptions({ bracketColorizationOptions }: { bracketColorizationOptions: { enabled: boolean } }) {
        this.brackets = bracketColorizationOptions.enabled
      },
      setValue: vi.fn(), dispose: vi.fn(), getLanguageId: () => 'json', getEOL: () => '\n'
    }))
    let changeOptions = () => {}
    const panel = previewFixture({ editor: { createModel } }, undefined, undefined, {
      monacoOptions: () => ({ guides: { bracketPairs: 'active' } }),
      subscribe: (notify: () => void) => { changeOptions = notify; return () => {} }
    })
    panel.render(true)
    expect(attached).toEqual([])
    await panel.answer(0, '{}')
    panel.render(true, 1)
    const large = 'x'.repeat(100_000)
    await panel.answer(1, large)
    await panel.answer(2, large)
    expect(createModel.mock.results[0].value.dispose).toHaveBeenCalledOnce()
    changeOptions()
    expect(instance.updateOptions).toHaveBeenLastCalledWith(expect.objectContaining({ guides: { bracketPairs: false } }))
    const largeModel = createModel.mock.results[1].value
    largeModel.brackets = true
    largeModel.onDidChangeOptions.mock.calls[0][0]()
    expect(largeModel.brackets).toBe(false)
    expect(instance.updateOptions.mock.calls.every(([options]) => !('bracketPairColorization' in options))).toBe(true)
    panel.render(true, 2)
    await panel.answer(3, '1')
    expect(createModel.mock.results[1].value.dispose).toHaveBeenCalledOnce()
    const guides = instance.updateOptions.mock.calls.flatMap(([options]) => options.guides ? [options.guides.bracketPairs] : [])
    expect(guides).toEqual(['active', false, false, 'active'])
    expect(attached).toEqual([true, false, true])
    expect(create).toHaveBeenCalledOnce()
  })

  it('keeps room in the gutter for the last line number before a fill starts, so no chunk widens it and wraps every line again', async () => {
    const log: string[] = [], frames: FrameRequestCallback[] = []
    const instance = { updateOptions: (options: { lineNumbersMinChars?: number }) => { if (options.lineNumbersMinChars) log.push('gutter ' + options.lineNumbersMinChars) },
      setModel: vi.fn(), layout: vi.fn(), setScrollTop: vi.fn(), setScrollLeft: vi.fn() }
    const create = vi.spyOn(editor, 'createQueryEditor').mockReturnValue({ instance, setVisible: vi.fn(), dispose: vi.fn() } as never)
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback))
    cleanups.push(() => { create.mockRestore(); frame.mockRestore() })
    const model = {
      updateOptions: vi.fn(), setValue: () => { log.push('first chunk') }, applyEdits: () => { log.push('chunk') }, dispose: vi.fn(), isDisposed: () => false,
      getLanguageId: () => 'plaintext', getEOL: () => '\n', onDidChangeOptions: vi.fn(), getLineCount: () => 1, getLineMaxColumn: () => 1
    }
    let changeOptions = () => {}
    const panel = previewFixture({ editor: { createModel: () => model, setModelLanguage: vi.fn() } }, undefined, undefined, {
      monacoOptions: () => ({ guides: { bracketPairs: 'active' } }),
      subscribe: (notify: () => void) => { changeOptions = notify; return () => {} }
    })
    panel.render(true)
    log.length = 0
    // A long JSON value is read twice, the second time formatted; this one is not JSON, so it shows as stored.
    const text = 'abcdefghi\n'.repeat(12_000)
    await panel.answer(0, text)
    await panel.answer(1, text)
    expect(log).toEqual(['first chunk', 'gutter 5'])
    while (frames.length) frames.shift()!(0)
    expect(log).toEqual(['first chunk', 'gutter 5', 'chunk'])
    // Changing Tools › Options applies the panel's own options again.
    changeOptions()
    expect(log.at(-1)).toBe('gutter 5')
    panel.render(true, 1)
    await panel.answer(2, 'one line')
    expect(log.slice(-2)).toEqual(['first chunk', 'gutter 3'])
  })

  it('releases the Monaco model and cancels a pending fill on hide, then rebuilds from the pin without a read', async () => {
    const instance = { updateOptions: vi.fn(), setModel: vi.fn(), layout: vi.fn(), setScrollTop: vi.fn(), setScrollLeft: vi.fn() }
    const create = vi.spyOn(editor, 'createQueryEditor').mockReturnValue({ instance, setVisible: vi.fn(), dispose: vi.fn() } as never)
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(71)
    const cancel = vi.spyOn(window, 'cancelAnimationFrame')
    cleanups.push(() => { create.mockRestore(); frame.mockRestore(); cancel.mockRestore() })
    const createModel = vi.fn(() => ({
      updateOptions: vi.fn(), setValue: vi.fn(), dispose: vi.fn(), getLanguageId: () => 'json', getEOL: () => '\r\n', setEOL: vi.fn(), onDidChangeOptions: vi.fn()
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
    expect(model.setEOL).toHaveBeenCalledWith(0)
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

  it('keeps a new pin when the outgoing hidden drawer still has the old result', async () => {
    let current: ResultHandle | undefined
    const store = new CellPreviews(() => current)
    const outgoing = previewFixture(undefined, store)
    const incoming = previewFixture(undefined, store)
    current = outgoing.base()
    outgoing.render(true)
    await outgoing.answer(0, '{"old":1}')
    outgoing.pin()
    outgoing.render(false)
    incoming.replace()
    current = incoming.base()
    incoming.render(true)
    await incoming.answer(0, '{"new":2}')
    incoming.pin()
    const pin = store.get('t', 'query').pinned
    expect(pin?.base).toBe(current)
    outgoing.render(false)
    expect(store.get('t', 'query').pinned).toBe(pin)
    expect(incoming.pinned()).toBe(true)
    expect(outgoing.notify).not.toHaveBeenCalled()
    expect(outgoing.asked).toHaveLength(1)
  })

  it.each(['replace', 'revise', 'lose'] as const)('restores a frozen pin after sorting and drops it on %s while hidden', async change => {
    const store = new CellPreviews()
    const panel = previewFixture(undefined, store)
    panel.render(true)
    await panel.answer(0, '{}')
    panel.pin()
    panel.render(false)
    panel.sort()
    panel.render(true, 1)
    expect(panel.pinned()).toBe(true)
    expect(panel.canCopy()).toBe(true)
    expect(panel.asked).toHaveLength(1)
    panel.render(false)
    expect(store.get('t', 'query').pinned).toBeDefined()
    panel[change]()
    panel.render(false)
    expect(store.get('t', 'query').pinned).toBeUndefined()
    expect(panel.notify).not.toHaveBeenCalled()
    expect(panel.asked).toHaveLength(1)
    panel.render(true)
    expect(panel.canCopy()).toBe(false)
    expect(panel.asked.map(item => item.row)).toEqual(change === 'lose' ? [0] : [0, 1])
  })

  it('ignores a late Copy Raw success after the preview switches cells', async () => {
    const first = deferred<{ ok: true }>()
    const writeClipboardText = vi.fn(async () => ({ ok: true as const })).mockReturnValueOnce(first.promise)
    const bridge = window as unknown as { varia?: unknown }, previous = bridge.varia
    bridge.varia = { writeClipboardText }
    cleanups.push(() => { bridge.varia = previous })
    const panel = previewFixture()
    panel.render(true, 0)
    await panel.answer(0, 'first')
    act(() => { panel.copyButton().click() })
    expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith('first')

    panel.render(true, 1)
    await panel.answer(1, 'second')
    await act(async () => { first.resolve({ ok: true }) })
    expect(panel.copyButton().textContent).toContain('Copy Raw')
    await act(async () => { panel.copyButton().click() })
    expect(writeClipboardText).toHaveBeenLastCalledWith('second')
    expect(panel.copyButton().textContent).toContain('Copied')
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
      previews: new CellPreviews(),
      subscribe: () => () => {},
      getSnapshot: () => 0,
      selections: { subscribe: (l: () => void) => { selListeners.add(l); return () => selListeners.delete(l) }, getSnapshot: () => revision },
      selection: () => selection,
      sortOf: () => undefined,
      drawnViewOf: () => undefined,
      focusedEntry: () => tab.sets[0],
      viewState: () => ({ grids: new Map() })
    }
    const workbench = {
      results, output: new QueryOutputService(),
      commands: { execute: vi.fn(async () => true), reportError: vi.fn() },
      documents: { openText: vi.fn(), focusActive: vi.fn(), getSnapshot: () => ({ activeId: 't1' }) },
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
      platform: 'win32', whitespace: 'none',
      onSelection: vi.fn(), onCopy: vi.fn(), onEscape: () => false, onOpenValue: vi.fn(), onPreviewCell, onStatus: vi.fn(), onError: vi.fn()
    })
    cleanups.push(() => view.dispose())

    scroller.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 300, right: 900, bottom: 300, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    scroller.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 80, clientY: 40 }))
    expect(onPreviewCell).toHaveBeenCalledWith(0, 0)
  })
})
