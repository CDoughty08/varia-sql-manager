// @vitest-environment happy-dom
import { act, createElement, createRef, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { QueryHistoryApi, ResultDescriptor } from '../src/shared/contracts'
import { distinguishingFolder, parentDirectory, pathFolderKeywords, shortenPath } from '../src/shared/files/recent'
import { guideCatalog } from '../src/shared/help/catalog'
import { buildSqlPreview, redactCredentialDdl, type QueryHistoryEntry, type QueryHistoryListParams, type QueryHistoryRecordInput } from '../src/shared/query-history'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import CrossEngineEditor, { fitTargetChips, isTargetRowTight, visibleTargetChips } from '../src/renderer/src/CrossEngineEditor'
import { MultiExecuteDialogModal } from '../src/renderer/src/dialogs/MultiExecuteDialog'
import * as editorModule from '../src/renderer/src/editor/create-editor'
import { createQueryEditor } from '../src/renderer/src/editor/create-editor'
import { placeFunctionHelp } from '../src/renderer/src/editor/function-help'
import { gridLimits } from '../src/renderer/src/grid/constants'
import QueryHistoryPanel from '../src/renderer/src/history/QueryHistoryPanel'
import { formatClock, formatDateClock } from '../src/renderer/src/kit/format'
import MultiTargetPopover from '../src/renderer/src/MultiTargetPopover'
import RetainedPlans from '../src/renderer/src/plans/RetainedPlans'
import QueryBar from '../src/renderer/src/QueryBar'
import QuickInput from '../src/renderer/src/quickinput/QuickInput'
import { formatPreviewContent, isUnwrappablePreviewText, wordWrapUnavailableReason } from '../src/renderer/src/results/cell-preview'
import CellPreviewPanel from '../src/renderer/src/results/CellPreviewPanel'
import { CellPreviews } from '../src/renderer/src/results/CellPreviews'
import ColumnProfilePanel from '../src/renderer/src/results/ColumnProfilePanel'
import MultiRunSummary from '../src/renderer/src/results/MultiRunSummary'
import type { CellValue, ResultHandle } from '../src/renderer/src/results/ResultClient'
import type { TabResults } from '../src/renderer/src/results/ResultsService'
import { serverItems } from '../src/renderer/src/contributions/query'
import type { MultiExecuteDialogRequest } from '../src/renderer/src/services/multi-execute'
import { stylesheetRules } from './fixtures/css-rules'
import { loadMonaco } from './fixtures/monaco-runtime'
import { computed } from './fixtures/css-cascade'
import { classifyStatements } from '../src/shared/multi-query'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

const rules = stylesheetRules()
const baseRules = rules.filter(({ at }) => !at.length)
const cssValue = (selector: string, property: string) =>
  baseRules.filter(rule => rule.selector === selector).flatMap(rule => rule.declarations).filter(item => item.property === property).at(-1)?.value
const withWorkbench = (workbench: Workbench, children: ReactNode) => createElement(WorkbenchProvider, { workbench, children })

function createHistoryFixture() {
  const entries: QueryHistoryEntry[] = []
  const payloads = new Map<string, string>()
  const api: QueryHistoryApi = {
    list: vi.fn(async (params?: QueryHistoryListParams) => {
      const needle = params?.search?.trim().toLowerCase()
      const filtered = entries.filter(entry => !needle || `${entry.server} ${entry.database ?? ''} ${payloads.get(entry.id) ?? ''}`.toLowerCase().includes(needle))
      return {
        ok: true as const,
        value: {
          entries: filtered,
          total: filtered.length,
          servers: [...new Set(entries.map(e => e.server))],
          environments: [],
          status: {
            persistenceMode: 'encrypted' as const,
            entryCount: entries.length,
            pinnedCount: entries.filter(e => e.pinned).length,
            totalPayloadBytes: entries.reduce((sum, e) => sum + e.payloadBytes, 0),
            maxEntries: 1000,
            maxPayloadBytes: 64 * 1024 * 1024
          }
        }
      }
    }),
    get: vi.fn(async (entryId: string) => {
      const entry = entries.find(e => e.id === entryId)
      const sqlText = payloads.get(entryId)
      return { ok: true as const, value: entry && sqlText !== undefined ? { ...entry, sqlText } : null }
    }),
    record: vi.fn(async (input: QueryHistoryRecordInput) => {
      const { sqlText, redacted } = redactCredentialDdl(input.sqlText, input.dialect)
      const id = crypto.randomUUID().toLowerCase()
      const entry: QueryHistoryEntry = {
        id,
        executedAt: input.executedAt ?? Date.now(),
        dialect: input.dialect,
        server: input.server,
        ...input.database ? { database: input.database } : {},
        status: input.status,
        durationMs: input.durationMs,
        ...input.rowCount !== undefined ? { rowCount: input.rowCount } : {},
        preview: buildSqlPreview(sqlText),
        charCount: sqlText.length,
        payloadBytes: Buffer.byteLength(sqlText, 'utf8'),
        pinned: false,
        redacted
      }
      entries.unshift(entry)
      payloads.set(id, sqlText)
      return { ok: true as const, value: entry }
    }),
    togglePin: vi.fn(async () => ({ ok: true as const, value: null })),
    delete: vi.fn(async () => ({ ok: true as const, value: true })),
    clear: vi.fn(async () => ({ ok: true as const, value: { deleted: 0, remaining: 0 } })),
    status: vi.fn(async () => ({
      ok: true as const,
      value: { persistenceMode: 'encrypted' as const, entryCount: entries.length, pinnedCount: 0, totalPayloadBytes: 0, maxEntries: 1000, maxPayloadBytes: 64 * 1024 * 1024 }
    }))
  }
  return { api, entries }
}

describe('UI-139: Cell Preview and Column Profile preserve scroll position on hide/return', () => {
  it('saves and restores Cell Preview viewState on hide/show for small and chunk-filled large values, and clears on cell change', async () => {
    const previews = new CellPreviews()
    let scrollTop = 0, scrollLeft = 0
    let onScroll: ((event: { scrollTopChanged: boolean; scrollLeftChanged: boolean }) => void) | undefined
    let onCursor: (() => void) | undefined
    const restoredViews: unknown[] = []
    let savedCursor = { lineNumber: 17, column: 3 }
    let modelValue = ''
    let activeOptions: Record<string, unknown> = {}
    const rafQueue: (() => void)[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(fn => { rafQueue.push(() => fn(0)); return rafQueue.length })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    const createSpy = vi.spyOn(editorModule, 'createQueryEditor').mockImplementation(() => ({
      instance: {
        setModel: vi.fn(),
        updateOptions: vi.fn((opts: Record<string, unknown>) => { activeOptions = { ...activeOptions, ...opts } }),
        layout: vi.fn(),
        getScrollTop: vi.fn(() => scrollTop),
        getScrollLeft: vi.fn(() => scrollLeft),
        setScrollTop: vi.fn((v: number) => { scrollTop = v }),
        setScrollLeft: vi.fn((v: number) => { scrollLeft = v }),
        saveViewState: vi.fn(() => ({ cursorState: [savedCursor], viewState: { scrollTop, scrollLeft } })),
        restoreViewState: vi.fn((state: unknown) => { restoredViews.push(state) }),
        onDidScrollChange: vi.fn((fn: NonNullable<typeof onScroll>) => { onScroll = fn; return { dispose: () => { onScroll = undefined } } }),
        onDidChangeCursorPosition: vi.fn((fn: () => void) => { onCursor = fn; return { dispose: () => { onCursor = undefined } } }),
        getAction: vi.fn(() => undefined)
      } as never,
      contains: () => false,
      setVisible: vi.fn(),
      dispose: vi.fn()
    }))
    const cells = new Map<string, CellValue>([
      ['0', { text: '{\n' + Array.from({ length: 40 }, (_, i) => `  "k${i}": ${i}`).join(',\n') + '\n}', isNull: false, truncated: false, error: false, formatted: false }],
      ['1', { text: Array.from({ length: 1200 }, (_, i) => `line ${i} value padding text`).join('\n'), isNull: false, truncated: false, error: false, formatted: false }]
    ])
    let activeRow = 0
    const selectionListeners = new Set<() => void>()
    const handleSnap = { state: 'complete' as const, rowsAvailable: 2, rowsTotal: 2, revision: 0 }
    const handle = {
      key: { generation: 1, resultId: 1 },
      subscribe: () => () => {},
      getSnapshot: () => handleSnap,
      getCell: vi.fn(async (row: number) => cells.get(String(row))!)
    } as unknown as ResultHandle
    const descriptor: ResultDescriptor = {
      resultId: 1, index: 0, columns: [{ name: 'payload', dataType: 'nvarchar', maxLength: -1, wire: 'text', role: 'text' }]
    } as unknown as ResultDescriptor
    const tab: TabResults = {
      queryId: 'q1', status: 'completed', sets: [{ key: 'e1', number: 1, ordinal: 1, descriptor, handle }], messages: [], planSets: []
    } as unknown as TabResults
    const settingsSnap = { values: { 'queryResults.grid.cellPreviewPosition': 'right', 'queryResults.grid.cellPreviewWidth': 380 } }
    const outputSnap = { tabs: {} }
    const outputSlot = { grid: {} }
    const resultsSnap = {}
    const docsSnap = { activeId: 't1' }
    const wb = {
      monaco: {
        editor: {
          createModel: vi.fn(() => ({
            setValue: vi.fn((v: string) => { modelValue = v }),
            getLineCount: vi.fn(() => modelValue.split('\n').length),
            getLineMaxColumn: vi.fn(() => (modelValue.split('\n').at(-1)?.length ?? 0) + 1),
            applyEdits: vi.fn((edits: { text: string }[]) => { for (const edit of edits) modelValue += edit.text }),
            getEOL: vi.fn(() => '\n'),
            setEOL: vi.fn(),
            getLanguageId: vi.fn(() => 'plaintext'),
            getOptions: vi.fn(() => ({ bracketPairColorizationOptions: { enabled: false } })),
            updateOptions: vi.fn(),
            onDidChangeOptions: vi.fn(() => ({ dispose() {} })),
            isDisposed: vi.fn(() => false),
            dispose: vi.fn()
          })),
          setModelLanguage: vi.fn()
        }
      },
      platform: 'win32',
      documents: { get: () => ({ id: 't1', name: 'Query.sql' }), getSnapshot: () => docsSnap },
      settings: { subscribe: () => () => {}, getSnapshot: () => settingsSnap },
      output: { subscribe: () => () => {}, getSnapshot: () => outputSnap, get: () => outputSlot, setGridSetting: vi.fn(), gridSetting: () => 380 },
      commands: { execute: vi.fn(), reportError: vi.fn() },
      menuTargets: { register: () => () => {} },
      notifications: { notify: vi.fn() },
      editorOptions: { monacoOptions: () => ({ guides: { bracketPairs: false } }), subscribe: () => () => {} },
      results: {
        subscribe: () => () => {},
        getSnapshot: () => resultsSnap,
        selections: { subscribe: (fn: () => void) => { selectionListeners.add(fn); return () => selectionListeners.delete(fn) }, getSnapshot: () => activeRow },
        previews,
        focusedEntry: () => ({ key: 'e1' }),
        selection: () => ({ active: { row: activeRow, column: 0 }, blocks: [] }),
        drawnViewOf: () => undefined,
        holdView: () => () => {}
      }
    } as unknown as Workbench

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    const render = async (paneVisible: boolean) => {
      await act(async () => {
        root.render(withWorkbench(wb, createElement(CellPreviewPanel, { tabId: 't1', tab, shown: 'e1', paneVisible })))
        await Promise.resolve()
        await Promise.resolve()
      })
    }

    // Small value: scroll down to 288 px, hide (visit Messages), return -> restores 288 px.
    await render(true)
    scrollTop = 288
    scrollLeft = 12
    await render(false)
    scrollTop = 0
    scrollLeft = 0
    await render(true)
    expect(restoredViews).toHaveLength(1)
    expect(scrollTop).toBe(288)
    expect(scrollLeft).toBe(12)

    // Switching to another cell (large value > 16 KiB) clears old view state and starts at 0.
    activeRow = 1
    await act(async () => { selectionListeners.forEach(fn => fn()); await Promise.resolve(); await Promise.resolve() })
    expect(scrollTop).toBe(0)
    // Finish chunked fill, then scroll down to 640 px and hide/return.
    await act(async () => { while (rafQueue.length) rafQueue.shift()!() })
    scrollTop = 640
    savedCursor = { lineNumber: 42, column: 1 }
    await render(false)
    scrollTop = 0
    await render(true)
    // While chunked fill is still in progress, view state is NOT restored yet.
    expect(scrollTop).toBe(0)
    await act(async () => { while (rafQueue.length) rafQueue.shift()!() })
    // Once fill finishes, saved scrollTop 640 is restored.
    expect(scrollTop).toBe(640)
    expect(restoredViews).toHaveLength(2)
    expect(onScroll).toBeUndefined()

    // Growing content is no scroll, but a user who scrolls or places the caret during the fill stays there.
    for (const move of [() => { scrollTop = 96; onScroll!({ scrollTopChanged: true, scrollLeftChanged: false }) }, () => onCursor!()]) {
      scrollTop = 640
      await render(false)
      await render(true)
      onScroll!({ scrollTopChanged: false, scrollLeftChanged: false })
      move()
      const at = scrollTop
      await act(async () => { while (rafQueue.length) rafQueue.shift()!() })
      expect(scrollTop).toBe(at)
      expect(restoredViews).toHaveLength(2)
      expect(onScroll).toBeUndefined()
      expect(onCursor).toBeUndefined()
    }
    expect(createSpy).toHaveBeenCalled()
    expect(activeOptions).toBeDefined()
  })

  it('keeps no Cell Preview position for a closed tab, a released result or an older run', () => {
    const live = new Set(['e1', 'e2'])
    const handle = {} as ResultHandle
    const previews = new CellPreviews((_tabId, queryId, entry) => queryId === 'q1' && live.has(entry) ? handle : undefined)
    const view = { viewState: null, scrollTop: 288, scrollLeft: 0 }
    previews.saveViewState('t1', 'q0', 'e1', 'k', view)
    expect(previews.getViewState('t1', 'q0', 'k')).toBeUndefined()
    previews.saveViewState('t1', 'q1', 'e1', 'k', view)
    expect(previews.getViewState('t1', 'q1', 'k')).toBe(view)
    previews.release('t1', 'e2', handle)
    expect(previews.getViewState('t1', 'q1', 'k')).toBe(view)
    previews.release('t1', 'e1', handle)
    expect(previews.getViewState('t1', 'q1', 'k')).toBeUndefined()
    // The panel unmounts after its results were released, and its editor then saves once more.
    live.clear()
    previews.clear('t1')
    previews.saveViewState('t1', 'q1', 'e1', 'k', view)
    expect(previews.getViewState('t1', 'q1', 'k')).toBeUndefined()
  })

  it('preserves Column Profile scrollTop when leaving Results and returning for the same result', async () => {
    const viewState = { stackScrollTop: 0, grids: new Map(), collapsed: new Set() } as {
      stackScrollTop: number; grids: Map<string, unknown>; collapsed: Set<string>
      profileScroll?: { readonly entry: string; readonly top: number; readonly active: number | undefined }
    }
    const descriptor: ResultDescriptor = {
      resultId: 1, index: 0,
      columns: Array.from({ length: 12 }, (_, i) => ({ name: `col_${i}`, dataType: 'int', wire: 'int', role: 'number' }))
    } as unknown as ResultDescriptor
    const handleSnap = { state: 'complete' as const, rowsAvailable: 10, rowsTotal: 10, revision: 0 }
    const handle = {
      key: { generation: 1, resultId: 1 },
      subscribe: () => () => {},
      getSnapshot: () => handleSnap,
      profile: vi.fn(async (cols: number[]) => ({
        rows: 10, complete: true,
        columns: cols.map(column => ({ column, nulls: 0, distinct: 10, distinctExact: true }))
      }))
    } as unknown as ResultHandle
    const tab: TabResults = {
      queryId: 'q1', status: 'completed', sets: [{ key: 'e1', number: 1, ordinal: 1, descriptor, handle }], messages: [], planSets: []
    } as unknown as TabResults
    const settingsSnap = { values: { 'queryResults.grid.columnProfilePosition': 'right', 'queryResults.grid.columnProfileWidth': 300, 'queryResults.grid.columnProfileSelectedOnly': false } }
    const outputSnap = { tabs: {} }
    const outputSlot = { grid: {} }
    const compareSnap = { info: new Map() }
    const gesturesSnap = {}
    const resultsSnap = {}
    const wb = {
      settings: { subscribe: () => () => {}, getSnapshot: () => settingsSnap },
      output: { subscribe: () => () => {}, getSnapshot: () => outputSnap, get: () => outputSlot, setGridSetting: vi.fn(), gridSetting: (_tab: string, key: string) => key === 'columnProfileSelectedOnly' ? false : 300 },
      commands: { execute: vi.fn() },
      menuTargets: { register: () => () => {} },
      compare: { subscribe: () => () => {}, getSnapshot: () => compareSnap },
      profilePeek: { subscribe: () => () => {}, getSnapshot: () => undefined, pointer: vi.fn(), leave: vi.fn() },
      gestures: { subscribe: () => () => {}, getSnapshot: () => gesturesSnap, phrase: () => 'Ctrl+hover', matches: () => false },
      documents: { subscribe: () => () => {}, get: () => ({ id: 't1' }) },
      results: {
        subscribe: () => () => {},
        getSnapshot: () => resultsSnap,
        selections: { subscribe: () => () => {}, getSnapshot: () => 0 },
        columnLayouts: { subscribe: () => () => {}, getSnapshot: () => 0 },
        operations: { begin: () => ({ progress: vi.fn(), end: vi.fn() }) },
        focusedEntry: () => ({ key: 'e1' }),
        selection: () => ({ active: { row: 0, column: 0 }, blocks: [] }),
        columnLayout: () => undefined,
        sortOf: () => undefined,
        orientation: () => ({ transposed: false }),
        viewState: () => viewState
      }
    } as unknown as Workbench

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const render = async (paneVisible: boolean) => {
      await act(async () => {
        root.render(withWorkbench(wb, createElement(ColumnProfilePanel, { tabId: 't1', tab, shown: 'e1', paneVisible })))
        await Promise.resolve()
        await Promise.resolve()
      })
    }
    await render(true)
    const scroller = host.querySelector<HTMLDivElement>('.profile-cards')!
    scroller.scrollTop = 842
    await act(async () => { scroller.dispatchEvent(new Event('scroll')) })
    expect(viewState.profileScroll).toEqual({ entry: 'e1', top: 842, active: 0 })

    // Hide (visit Messages) and return to Results: scrollTop stays at 842.
    await render(false)
    scroller.scrollTop = 0
    await render(true)
    expect(host.querySelector<HTMLDivElement>('.profile-cards')!.scrollTop).toBe(842)

    // Settled restore clears pendingScrollTop so a later programmatic/focus scroll + resize does not yank back to 842.
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 200 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 1400 })
    scroller.scrollTop = 120
    await act(async () => { scroller.dispatchEvent(new Event('scroll')) })
    settingsSnap.values['queryResults.grid.columnProfileWidth'] = 360
    await render(true)
    expect(scroller.scrollTop).toBe(120)
  })

  it('preserves saved Column Profile scrollTop when returning while loading clamps scrollHeight and hides again before figures settle', async () => {
    const viewState = {
      stackScrollTop: 0, grids: new Map(), collapsed: new Set(),
      profileScroll: { entry: 'e1', top: 842, active: 0 }
    } as {
      stackScrollTop: number; grids: Map<string, unknown>; collapsed: Set<string>
      profileScroll?: { readonly entry: string; readonly top: number; readonly active: number | undefined }
    }
    const descriptor: ResultDescriptor = {
      resultId: 1, index: 0,
      columns: Array.from({ length: 12 }, (_, i) => ({ name: `col_${i}`, dataType: 'int', wire: 'int', role: 'number' }))
    } as unknown as ResultDescriptor
    let resolveProfile!: (result: { rows: number; complete: boolean; columns: { column: number; nulls: number; distinct: number; distinctExact: boolean }[] }) => void
    const handleSnap = { state: 'complete' as const, rowsAvailable: 10, rowsTotal: 10, revision: 0 }
    const handle = {
      key: { generation: 1, resultId: 1 },
      subscribe: () => () => {},
      getSnapshot: () => handleSnap,
      profile: vi.fn((cols: number[]) => new Promise(resolve => {
        resolveProfile = resolve
        void cols
      }))
    } as unknown as ResultHandle
    const tab: TabResults = {
      queryId: 'q1', status: 'completed', sets: [{ key: 'e1', number: 1, ordinal: 1, descriptor, handle }], messages: [], planSets: []
    } as unknown as TabResults
    const settingsSnap = { values: { 'queryResults.grid.columnProfilePosition': 'right', 'queryResults.grid.columnProfileWidth': 300, 'queryResults.grid.columnProfileSelectedOnly': false } }
    const outputSnap = { tabs: {} }
    const outputSlot = { grid: {} }
    const compareSnap = { info: new Map() }
    const gesturesSnap = {}
    const resultsSnap = {}
    const wb = {
      settings: { subscribe: () => () => {}, getSnapshot: () => settingsSnap },
      output: { subscribe: () => () => {}, getSnapshot: () => outputSnap, get: () => outputSlot, setGridSetting: vi.fn(), gridSetting: (_tab: string, key: string) => key === 'columnProfileSelectedOnly' ? false : 300 },
      commands: { execute: vi.fn() },
      menuTargets: { register: () => () => {} },
      compare: { subscribe: () => () => {}, getSnapshot: () => compareSnap },
      profilePeek: { subscribe: () => () => {}, getSnapshot: () => undefined, pointer: vi.fn(), leave: vi.fn() },
      gestures: { subscribe: () => () => {}, getSnapshot: () => gesturesSnap, phrase: () => 'Ctrl+hover', matches: () => false },
      documents: { subscribe: () => () => {}, get: () => ({ id: 't1' }) },
      results: {
        subscribe: () => () => {},
        getSnapshot: () => resultsSnap,
        selections: { subscribe: () => () => {}, getSnapshot: () => 0 },
        columnLayouts: { subscribe: () => () => {}, getSnapshot: () => 0 },
        operations: { begin: () => ({ progress: vi.fn(), end: vi.fn() }) },
        focusedEntry: () => ({ key: 'e1' }),
        selection: () => ({ active: { row: 0, column: 0 }, blocks: [] }),
        columnLayout: () => undefined,
        sortOf: () => undefined,
        orientation: () => ({ transposed: false }),
        viewState: () => viewState
      }
    } as unknown as Workbench

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const render = async (paneVisible: boolean) => {
      await act(async () => {
        root.render(withWorkbench(wb, createElement(ColumnProfilePanel, { tabId: 't1', tab, shown: 'e1', paneVisible })))
        await Promise.resolve()
        await Promise.resolve()
      })
    }

    // Start hidden, then enter while profile is still loading and scroller clamps at 442 px.
    await render(false)
    const scroller = host.querySelector<HTMLDivElement>('.profile-cards')!
    let maxScroll = 442
    let currentTop = 0
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 200 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 200 + maxScroll })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => currentTop,
      set: (value: number) => {
        const clamped = Math.max(0, Math.min(maxScroll, value))
        if (clamped !== currentTop) {
          currentTop = clamped
          scroller.dispatchEvent(new Event('scroll'))
        }
      }
    })

    await render(true)
    expect(currentTop).toBe(442)
    // Clamped scroll event must not overwrite saved 842 with 442.
    expect(viewState.profileScroll?.top).toBe(842)

    // Leave Results again before figures arrive -> saved 842 is still preserved.
    await render(false)
    expect(viewState.profileScroll?.top).toBe(842)

    // Return and finish loading so cards grow -> restores 842 cleanly.
    await render(true)
    maxScroll = 1200
    await act(async () => {
      resolveProfile({
        rows: 10, complete: true,
        columns: Array.from({ length: 12 }, (_, column) => ({ column, nulls: 0, distinct: 10, distinctExact: true }))
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(currentTop).toBe(842)
  })
})

describe('UI-163: Word Wrap in Cell Preview disables for large single-line values', () => {
  it('detects large single-line values and builds the exact tooltip', () => {
    const huge = '<r>' + 'a'.repeat(gridLimits.documentBracketChars) + '</r>'
    expect(isUnwrappablePreviewText(huge)).toBe(true)
    expect(isUnwrappablePreviewText('a'.repeat(gridLimits.documentBracketChars))).toBe(false)
    expect(isUnwrappablePreviewText('short\n' + 'a'.repeat(gridLimits.documentBracketChars))).toBe(false)
    expect(wordWrapUnavailableReason(undefined)).toBe('This value is too long to wrap.')
    // An element's text stays on one line in Pretty too, so Pretty is no way out.
    const pretty = formatPreviewContent(huge, 'xml', false)
    expect(pretty.formatted).toBe(true)
    expect(wordWrapUnavailableReason(pretty.text)).toBe('This value is too long to wrap.')
    const items = formatPreviewContent('<r>' + '<i>a</i>'.repeat(gridLimits.documentBracketChars / 8) + '</r>', 'xml', false)
    expect(wordWrapUnavailableReason(items.text)).toBe('This value is too long to wrap. Choose Pretty to break it into lines.')
  })

  it('disables Word Wrap with aria-pressed=false and keeps stored preference for the next cell', async () => {
    const previews = new CellPreviews()
    const updateOptions = vi.fn()
    vi.spyOn(editorModule, 'createQueryEditor').mockImplementation(() => ({
      instance: {
        setModel: vi.fn(),
        updateOptions,
        layout: vi.fn(),
        setScrollTop: vi.fn(),
        setScrollLeft: vi.fn(),
        getAction: vi.fn(() => undefined)
      } as never,
      contains: () => false,
      setVisible: vi.fn(),
      dispose: vi.fn()
    }))
    const hugeRaw = 'x'.repeat(gridLimits.documentBracketChars + 100)
    const cells = new Map<number, CellValue>([
      [0, { text: hugeRaw, isNull: false, truncated: false, error: false, formatted: false }],
      [1, { text: 'short text', isNull: false, truncated: false, error: false, formatted: false }]
    ])
    let activeRow = 0
    const selectionListeners = new Set<() => void>()
    const handleSnap = { state: 'complete' as const, rowsAvailable: 2, rowsTotal: 2, revision: 0 }
    const handle = {
      key: { generation: 1, resultId: 1 },
      subscribe: () => () => {},
      getSnapshot: () => handleSnap,
      getCell: vi.fn(async (row: number) => cells.get(row)!)
    } as unknown as ResultHandle
    const descriptor: ResultDescriptor = {
      resultId: 1, index: 0, columns: [{ name: 'val', dataType: 'nvarchar', maxLength: -1, wire: 'text', role: 'text' }]
    } as unknown as ResultDescriptor
    const tab: TabResults = {
      queryId: 'q1', status: 'completed', sets: [{ key: 'e1', number: 1, ordinal: 1, descriptor, handle }], messages: [], planSets: []
    } as unknown as TabResults
    const settingsSnap = { values: { 'queryResults.grid.cellPreviewPosition': 'right', 'queryResults.grid.cellPreviewWidth': 380 } }
    const outputSnap = { tabs: {} }
    const outputSlot = { grid: {} }
    const resultsSnap = {}
    const docsSnap = { activeId: 't1' }
    const wb = {
      monaco: {
        editor: {
          createModel: vi.fn(() => ({
            setValue: vi.fn(), getLineCount: vi.fn(() => 1), getLineMaxColumn: vi.fn(() => 1), applyEdits: vi.fn(),
            getEOL: vi.fn(() => '\n'), setEOL: vi.fn(), getLanguageId: vi.fn(() => 'plaintext'),
            getOptions: vi.fn(() => ({ bracketPairColorizationOptions: { enabled: false } })),
            updateOptions: vi.fn(), onDidChangeOptions: vi.fn(() => ({ dispose() {} })), isDisposed: vi.fn(() => false), dispose: vi.fn()
          })),
          setModelLanguage: vi.fn()
        }
      },
      platform: 'win32',
      documents: { get: () => ({ id: 't1', name: 'Query.sql' }), getSnapshot: () => docsSnap },
      settings: { subscribe: () => () => {}, getSnapshot: () => settingsSnap },
      output: { subscribe: () => () => {}, getSnapshot: () => outputSnap, get: () => outputSlot, setGridSetting: vi.fn(), gridSetting: () => 380 },
      commands: { execute: vi.fn(), reportError: vi.fn() },
      menuTargets: { register: () => () => {} },
      notifications: { notify: vi.fn() },
      editorOptions: { monacoOptions: () => ({ guides: { bracketPairs: false } }), subscribe: () => () => {} },
      results: {
        subscribe: () => () => {},
        getSnapshot: () => resultsSnap,
        selections: { subscribe: (fn: () => void) => { selectionListeners.add(fn); return () => selectionListeners.delete(fn) }, getSnapshot: () => activeRow },
        previews,
        focusedEntry: () => ({ key: 'e1' }),
        selection: () => ({ active: { row: activeRow, column: 0 }, blocks: [] }),
        drawnViewOf: () => undefined,
        holdView: () => () => {}
      }
    } as unknown as Workbench

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(withWorkbench(wb, createElement(CellPreviewPanel, { tabId: 't1', tab, shown: 'e1', paneVisible: true })))
      await Promise.resolve()
      await Promise.resolve()
    })
    const wrapBtn = () => host.querySelector<HTMLButtonElement>('button[aria-label="Word Wrap"]')!
    expect(wrapBtn().disabled).toBe(true)
    expect(wrapBtn().getAttribute('aria-pressed')).toBe('false')
    expect(wrapBtn().title).toBe('This value is too long to wrap.')

    // Moving to a normal cell restores Word Wrap to enabled & pressed without losing the stored choice.
    activeRow = 1
    await act(async () => { selectionListeners.forEach(fn => fn()); await Promise.resolve(); await Promise.resolve() })
    expect(wrapBtn().disabled).toBe(false)
    expect(wrapBtn().getAttribute('aria-pressed')).toBe('true')
    expect(wrapBtn().title).toBe('Toggle Word Wrap')
  })
})

describe('UI-157, UI-181, UI-189, UI-315: Query History & Plan History', () => {
  it('removes aria-pressed from Resume Recording, shows neutral Paused chip, restores focus on reset/resume, uses 24h clock everywhere, and keeps detail wider than list at 1024px', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    const fake = createHistoryFixture()
    Object.assign(fixture.api, { queryHistory: fake.api })
    fixture.api.push(readyBackend())
    fixture.connections.add(connectionInfo('conn-1'), connectionOptions)
    const ts = new Date(2026, 11, 26, 21, 48, 0).getTime()
    await fake.api.record({ sqlText: 'SELECT 1 AS a;', dialect: 'sqlserver', server: 'srv-a', database: 'master', status: 'succeeded', durationMs: 12, rowCount: 1, executedAt: ts })

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(745)
    cleanups.push(() => widthSpy.mockRestore())

    await act(async () => {
      root.render(withWorkbench(fixture as unknown as Workbench, createElement(QueryHistoryPanel, { documentId: 'qh-1' })))
      await Promise.resolve()
    })
    await vi.waitFor(() => expect(host.querySelectorAll('[role="option"]')).toHaveLength(1))

    // UI-315: list uses 24-hour clock matching preview's formatDateClock (no AM/PM mismatch).
    expect(host.querySelector('.qh-item-time')!.textContent).toContain(formatClock(ts))
    expect(host.querySelector('.qh-detail-meta')!.textContent).toContain(formatDateClock(ts))
    expect(host.querySelector('.qh-detail-meta')!.textContent).not.toMatch(/AM|PM/)

    // UI-189: at 745 px (1024x700 window), minOtherWidth=460 keeps the list rail narrower than the detail pane.
    const sash = host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize history list"]')!
    const railWidth = Number(sash.getAttribute('aria-valuenow'))
    expect(railWidth).toBeLessThan(745 - railWidth)
    expect(railWidth).toBeLessThanOrEqual(290)

    // UI-157: Pause/Resume Recording button has no aria-pressed; pausing adds a neutral Paused chip after the pinned chip.
    const toggleBtn = () => [...host.querySelectorAll<HTMLButtonElement>('.qh-header-actions button')].find(b => /Recording/.test(b.textContent ?? ''))!
    expect(toggleBtn().hasAttribute('aria-pressed')).toBe(false)
    expect([...host.querySelectorAll('.qh-header-left .status-pill')].some(p => p.textContent?.includes('Paused'))).toBe(false)

    await act(async () => { toggleBtn().click(); await Promise.resolve() })
    expect(toggleBtn().textContent).toContain('Resume Recording')
    expect(toggleBtn().hasAttribute('aria-pressed')).toBe(false)
    const pills = [...host.querySelectorAll<HTMLElement>('.qh-header-left .status-pill')]
    expect(pills.at(-1)!.textContent).toContain('Paused')
    expect(pills.at(-1)!.dataset.tone).toBe('neutral')

    // UI-181: Reset filters in EmptyState moves focus to search input.
    const searchInput = host.querySelector<HTMLInputElement>('[data-query-history-search]')!
    await act(async () => { fixture.queryHistory.setFilter({ search: 'zzzz' }); await Promise.resolve() })
    await vi.waitFor(() => expect([...host.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Reset filters')).toBe(true))
    const emptyReset = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Reset filters')!
    await act(async () => { emptyReset.focus(); emptyReset.click(); await Promise.resolve() })
    expect(document.activeElement).toBe(searchInput)

    // UI-181: Reset in the filter row moves focus to search input.
    await act(async () => { fixture.queryHistory.setFilter({ pinnedOnly: true }); await Promise.resolve() })
    const rowReset = [...host.querySelectorAll<HTMLButtonElement>('.qh-filters button')].find(b => b.textContent?.trim() === 'Reset')!
    // In a narrow pane the row is scrolled to Reset, with the field off its left end.
    const strip = searchInput.closest<HTMLElement>('.scroll-strip-viewport')!
    strip.scrollLeft = 300
    await act(async () => { rowReset.focus(); rowReset.click(); await Promise.resolve() })
    expect(document.activeElement).toBe(searchInput)
    expect(strip.scrollLeft).toBe(0)

    // UI-181: Resume Recording in EmptyState moves focus to search input.
    fake.entries.length = 0
    await act(async () => { await fixture.queryHistory.refresh() })
    await vi.waitFor(() => expect([...host.querySelectorAll('.empty-state button')].some(b => b.textContent?.trim() === 'Resume Recording')).toBe(true))
    const emptyResume = [...host.querySelectorAll<HTMLButtonElement>('.empty-state button')].find(b => b.textContent?.trim() === 'Resume Recording')!
    strip.scrollLeft = 300
    await act(async () => { emptyResume.focus(); emptyResume.click(); await Promise.resolve() })
    expect(document.activeElement).toBe(searchInput)
    expect(strip.scrollLeft).toBe(0)
  })

  it('UI-181: moves focus to Left comparison input on Compare plans and back to Compare plans on Close comparison', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    await act(async () => {
      root.render(withWorkbench(fixture as unknown as Workbench, createElement(RetainedPlans, { active: true })))
    })
    const compareBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Compare plans')!
    await act(async () => { compareBtn.focus(); compareBtn.click() })
    const leftSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Left comparison input"]')!
    expect(document.activeElement).toBe(leftSelect)

    const closeBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Close comparison')!
    await act(async () => { closeBtn.focus(); closeBtn.click() })
    const compareBtnAgain = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Compare plans')!
    expect(document.activeElement).toBe(compareBtnAgain)
  })
})

describe('UI-187 & UI-188: Query editor Find padding and top-line hover placement', () => {
  // Its first load takes long on a busy machine.
  beforeAll(async () => { await loadMonaco() }, 120_000)
  /** A real Monaco query editor, 1000 x 400 px, whose Find box covers x 550 to 1000 of the first 33 px. */
  async function findFixture(first: string, smoothScrolling = false) {
    const { monaco } = await loadMonaco()
    const container = document.body.appendChild(document.createElement('div'))
    const model = monaco.editor.createModel([first, ...Array.from({ length: 200 }, (_, index) => `line ${index + 2}`)].join('\n'), 'plaintext')
    const editorOptions = { monacoOptions: () => ({}), bindEditor: () => ({ dispose() {} }) }
    const { instance, dispose } = createQueryEditor({ monaco, editorOptions, panes: {} } as never, container, { inEditorPane: false })
    cleanups.push(() => { dispose(); model.dispose(); container.remove() })
    // happy-dom has no canvas for the overview ruler.
    instance.updateOptions({ automaticLayout: false, overviewRulerLanes: 0, smoothScrolling, wordWrap: 'off' })
    instance.setModel(model)
    instance.layout({ width: 1000, height: 400 })
    // happy-dom measures no text: 8 px a character, and as Monaco does, the text's left edge for a line it does not draw.
    const measure = instance.getScrolledVisiblePosition.bind(instance)
    instance.getScrolledVisiblePosition = position => {
      const at = measure(position)
      return at && { ...at, left: 60 + (at.top + at.height > 0 && at.top < 400 ? (position.column - 1) * 8 : 0) }
    }
    const find = instance.getContribution('editor.contrib.findController') as unknown as {
      start(options: object, state?: object): Promise<void>; closeFindWidget(): void; moveToNextMatch(): boolean
      getState(): { readonly matchesCount: number; readonly currentMatch: unknown; change(state: object, moveCursor: boolean): void }
    }
    return {
      instance, find, monaco, model, container,
      close: async () => { find.closeFindWidget(); await Promise.resolve() },
      open: (state: object = {}, forceRevealReplace = false) => find.start({ forceRevealReplace, seedSearchStringFromSelection: 'none', shouldFocus: 0, shouldAnimate: false, updateSearchScope: false, loop: true }, state),
      type: (searchString: string, isRegex = false) => find.getState().change({ searchString, isRegex }, true),
      padding: () => instance.getTopForLineNumber(1),
      offset: (line: number) => instance.getTopForLineNumber(line) - instance.getScrollTop()
    }
  }
  const underBox = ' '.repeat(90) + 'ibis', besideBox = 'SELECT 1 AS ibis'

  it('UI-187: moves the text down only for a match behind the Find box, and back when Find closes', async () => {
    const f = await findFixture(underBox)
    await f.open()
    expect(f.padding()).toBe(16)
    f.type('no such text')
    expect(f.find.getState().matchesCount).toBe(0)
    f.find.moveToNextMatch()
    expect(f.padding()).toBe(16)
    f.type('ibis')
    expect(f.offset(1)).toBe(39)
    await f.close()
    expect(f.offset(1)).toBe(16)
    // The match is still selected, so opening Find again hides it again.
    await f.open()
    expect(f.offset(1)).toBe(39)
    // Replace makes the box taller.
    await f.open({}, true)
    expect(f.offset(1)).toBe(68)
    await f.close()
    expect(f.offset(1)).toBe(16)
  })

  it('UI-187: gives the room back when another query shows in the editor, and to the first one again', async () => {
    const f = await findFixture(underBox)
    const other = f.monaco.editor.createModel(['SELECT 1', ...Array.from({ length: 200 }, (_, index) => `other ${index}`)].join('\n'), 'plaintext')
    cleanups.push(() => other.dispose())
    // As DocumentService does: the position is saved before the switch and restored right after it.
    const show = async (model: typeof other, state?: ReturnType<typeof f.instance.saveViewState>) => {
      const saved = f.instance.saveViewState()
      f.instance.setModel(model)
      if (state) f.instance.restoreViewState(state)
      await Promise.resolve()
      return saved
    }
    await f.open()
    f.type('ibis')
    expect(f.offset(1)).toBe(39)
    const first = await show(other)
    expect([f.offset(1), f.instance.getScrollTop()]).toEqual([16, 0])
    const second = await show(f.model, first)
    expect(f.offset(1)).toBe(39)
    // Scrolled and left with the room still there, the lines in view stay where they were, with Find closed meanwhile too.
    f.instance.setScrollTop(f.instance.getTopForLineNumber(100), f.monaco.editor.ScrollType.Immediate)
    const scrolled = await show(other, second)
    await f.close()
    await show(f.model, scrolled)
    expect([f.offset(100), f.padding()]).toEqual([0, 16])
  })

  it('UI-187: measures the box once it is laid out, so plain Find after Replace leaves no gap', async () => {
    const f = await findFixture(underBox)
    await f.open()
    f.type('ibis')
    // Monaco marks its box for the Replace row once it lays it out, after it told that Find opened.
    const box = f.container.querySelector<HTMLElement>('.find-widget')!
    box.getBoundingClientRect = () => ({ left: 550, right: 970, width: 420, top: 0, bottom: 0, height: box.classList.contains('replaceToggled') ? 62 : 33 }) as DOMRect
    await f.open({}, true)
    expect(f.offset(1)).toBe(68)
    await f.close()
    expect(box.classList.contains('replaceToggled')).toBe(true)
    await f.open()
    expect(f.offset(1)).toBe(39)
  })

  it('UI-187: uncovers the match when a narrower editor puts the box over it, and moves nothing for one that stays clear', async () => {
    const f = await findFixture(' '.repeat(50) + 'ibis')
    await f.open()
    f.type('ibis')
    expect(f.offset(1)).toBe(16)
    for (const [width, y] of [[960, 16], [700, 39], [1000, 39]] as const) {
      f.instance.layout({ width, height: 400 })
      await Promise.resolve()
      expect(f.offset(1)).toBe(y)
    }
    f.instance.setScrollTop(f.instance.getTopForLineNumber(100), f.monaco.editor.ScrollType.Immediate)
    f.instance.layout({ width: 600, height: 400 })
    await Promise.resolve()
    expect(f.offset(100)).toBe(0)
    await f.close()
    expect([f.offset(100), f.padding()]).toEqual([0, 16])
  })

  it('UI-187: leaves a match the user scrolled partly away where it is on a resize or a tab switch', async () => {
    const f = await findFixture(underBox)
    const other = f.monaco.editor.createModel('SELECT 1', 'plaintext')
    cleanups.push(() => other.dispose())
    await f.open()
    f.type('ibis')
    const scrollAway = () => f.instance.setScrollTop(f.instance.getTopForLineNumber(1) + 11, f.monaco.editor.ScrollType.Immediate)
    scrollAway()
    expect(f.offset(1)).toBe(-11)
    for (const width of [900, 1000]) {
      f.instance.layout({ width, height: 400 })
      await Promise.resolve()
      expect(f.offset(1)).toBe(-11)
    }
    const saved = f.instance.saveViewState()
    f.instance.setModel(other)
    await Promise.resolve()
    f.instance.setModel(f.model)
    f.instance.restoreViewState(saved)
    await Promise.resolve()
    expect(f.offset(1)).toBe(-11)
    // Find itself still brings it out: a taller box, and opening.
    await f.open({}, true)
    expect(f.offset(1)).toBe(68)
    await f.close()
    scrollAway()
    await f.open()
    expect(f.offset(1)).toBeGreaterThanOrEqual(39)
  })

  it('UI-187: leaves the text alone for a match beside the Find box, one line or several', async () => {
    const f = await findFixture(besideBox)
    await f.open()
    f.type('ibis')
    expect(f.find.getState().currentMatch).toBeTruthy()
    expect(f.padding()).toBe(16)
    f.type('ibis\\n', true)
    expect(f.instance.getSelection()).toMatchObject({ startLineNumber: 1, endLineNumber: 2 })
    expect(f.padding()).toBe(16)
    // A match over two lines that does start behind the box.
    const g = await findFixture(underBox)
    await g.open()
    g.type('ibis\\n', true)
    expect(g.offset(1)).toBe(39)
  })

  it.each([[besideBox, 'ibis', false], [underBox, 'ibis', false], [besideBox, 'ibis\\n', true], [underBox, 'ibis\\n', true]] as const)(
    'UI-187: keeps a scrolled query where it is when Find opens again (%s, %s)', async (first, search, isRegex) => {
      const f = await findFixture(first)
      await f.open()
      f.type(search, isRegex)
      await f.close()
      f.instance.setPosition({ lineNumber: 150, column: 1 })
      for (const line of [2, 150]) {
        const top = f.instance.getTopForLineNumber(line)
        f.instance.setScrollTop(top)
        for (const replace of [false, true]) {
          await f.open({}, replace)
          expect(f.find.getState().currentMatch).toMatchObject({ startLineNumber: 1 })
          expect(f.instance.getScrollTop()).toBe(top)
          expect(f.padding()).toBe(16)
          await f.close()
          expect(f.instance.getScrollTop()).toBe(top)
        }
      }
      // The old match still selected, but scrolled away.
      f.instance.setSelection(isRegex ? { startLineNumber: 1, startColumn: first.indexOf('ibis') + 1, endLineNumber: 2, endColumn: 1 }
        : { startLineNumber: 1, startColumn: first.indexOf('ibis') + 1, endLineNumber: 1, endColumn: first.length + 1 })
      await f.open()
      expect(f.offset(150)).toBe(0)
    })

  it.each([false, true])('UI-187: shows a first-line match that Find comes back to from far below (smooth scrolling %s)', async smooth => {
    const f = await findFixture(underBox, smooth)
    f.instance.setPosition({ lineNumber: 150, column: 1 })
    f.instance.setScrollTop(f.instance.getTopForLineNumber(150), f.monaco.editor.ScrollType.Immediate)
    await f.open()
    f.type('ibis')
    expect(f.offset(1)).toBe(39)
    // Closing Find while scrolled keeps the lines in view where they are.
    f.instance.setScrollTop(f.instance.getTopForLineNumber(100), f.monaco.editor.ScrollType.Immediate)
    await f.close()
    expect(f.padding()).toBe(16)
    expect(f.offset(100)).toBe(0)
  })

  it('UI-188: moves hover card below on scroll when its line nears the top of the editor', () => {
    let lineTop = 140
    let scrolled!: () => void
    const editorNode = document.createElement('div')
    editorNode.getBoundingClientRect = () => ({ top: 116, height: 400 }) as DOMRect
    const host = document.createElement('div')
    const hoverNode = document.createElement('div')
    hoverNode.getBoundingClientRect = () => ({ height: 49 }) as DOMRect
    const placements: ({ preference: number[] } | null)[] = []
    const hoverWidget = {
      getId: () => 'editor.contrib.resizableContentHoverWidget',
      getDomNode: () => hoverNode,
      getPosition: () => ({ position: { lineNumber: 1, column: 8 }, preference: [1] })
    }
    const layoutContentWidget = vi.fn((w: typeof hoverWidget) => { placements.push(w.getPosition()) })
    const instance = {
      addContentWidget: vi.fn(),
      layoutContentWidget,
      getDomNode: () => editorNode,
      getScrolledVisiblePosition: () => ({ top: lineTop, left: 60, height: 18 }),
      onDidScrollChange: (fn: () => void) => { scrolled = fn; return { dispose() {} } }
    }
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 })
    placeFunctionHelp(instance as never, host)
    instance.addContentWidget(hoverWidget as never)
    expect(hoverWidget.getPosition().preference).toEqual([1])
    lineTop = 16
    scrolled()
    expect(layoutContentWidget).toHaveBeenCalledOnce()
    expect(placements.at(-1)?.preference).toEqual([2, 1])
  })
})

describe('UI-206: Cross-Engine target chips give server names the room before databases', () => {
  // The issue's three servers: dot, button, padding and gaps take 48 px of a chip.
  const chip = (name: number, database: number, offline = false) => ({ name, database, rest: offline ? 120 : 48, offline })
  const three = [chip(81.6, 52), chip(60.4, 84), chip(52.3, 76)]
  const fit = (chips: readonly ReturnType<typeof chip>[], room: number) => fitTargetChips(chips, room).map((one, index) => ({
    nameCut: one.width < chips[index]!.name + chips[index]!.rest,
    database: one.database ? one.width - chips[index]!.name - chips[index]!.rest - 4 : 0, width: one.width
  }))

  it('never cuts a server name while a database shows, and shows a database only where it can be read', () => {
    const rows = [three, [chip(420, 90), ...three], [chip(71, 60), chip(97, 98)], [chip(30, 12), chip(81.6, 52, true), chip(60, 200)]]
    for (const chips of rows) {
      const least = chips.reduce((sum, one) => sum + (one.offline ? 184 : 104), 0)
      let databases = 0
      for (let room = least; room < 1100; room++) {
        const drawn = fit(chips, room), at = `${chips.length} chips in ${room} px`
        expect(drawn.reduce((sum, one) => sum + one.width, 0), at).toBeLessThanOrEqual(room)
        if (drawn.some(one => one.nameCut)) expect(drawn.every(one => !one.database), at).toBe(true)
        drawn.forEach((one, index) => { if (one.database) expect(one.database, at).toBeGreaterThanOrEqual(Math.min(40, chips[index]!.database)) })
        databases = Math.max(databases, drawn.filter(one => one.database).length)
      }
      expect(databases).toBe(chips.length)
    }
    // The issue's row at 1440 px: every name whole, and the room left goes to databases that can be read.
    expect(fit(three, 431).map(one => [one.nameCut, one.database >= 40])).toEqual([[false, true], [false, true], [false, false]])
    // With too little room for the names, the longest gives way and the ones that fit stay whole.
    expect(fit([chip(420, 90), chip(60, 84)], 400).map(one => one.nameCut)).toEqual([true, false])
  })

  it('gives the room a short name does not need to a longer one', () => {
    // 129 + 107 + 53 + 98 px: every name fits whole in 387 px.
    const row = [chip(81, 52), chip(59, 84), chip(5, 38), chip(50, 76)]
    expect(fit(row, 387).map(one => one.width)).toEqual([129, 107, 53, 98])
    expect(fit(row, 386).map(one => one.nameCut)).toEqual([true, false, false, false])
    // No pixel is left over beside a name that is cut.
    expect(fit([chip(102, 50), chip(102, 50)], 299).map(one => one.width)).toEqual([150, 149])
  })

  it('shows whole the databases that need least, and leaves no pixel unused beside a cut one', () => {
    // 57 px for the first is all it needs; the other is cut either way.
    const pair = [chip(90, 57), chip(100, 98)], names = 138 + 148 + 8
    expect(fit(pair, names + 113).map(one => one.database)).toEqual([57, 56])
    expect(fit(pair, names + 97).map(one => one.database)).toEqual([57, 40])
    expect(fit([...pair].reverse(), names + 97).map(one => one.database)).toEqual([40, 57])
    // Neither fits whole beside a readable other: both shorten alike.
    expect(fit(pair, names + 96).map(one => one.database)).toEqual([48, 48])
    for (let room = names + 80; room < names + 155; room++) expect(fit(pair, room).reduce((all, one) => all + one.width, 0)).toBe(room)
  })

  it('draws the chips at the widths it worked out from their full size', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const themeSnap = { active: 'dark' }
    const wbWithTheme = { ...fixture, theme: { subscribe: () => () => {}, getSnapshot: () => themeSnap, accent: (c?: string) => c } } as unknown as Workbench
    for (const id of ['s1', 's2', 's3']) {
      fixture.connections.add({ ...connectionInfo(id), server: `prod-${id}`, database: 'SalesReporting' }, connectionOptions)
    }
    const tab = fixture.documents.openMultiQuery({
      mode: 'cross', sql: 'SELECT 1;', bigQuerySql: 'SELECT 1;',
      targets: ['s1', 's2', 's3'].map(id => ({ connectionId: id, provider: 'sqlserver' as const, database: 'SalesReporting', enabled: true }))
    })
    const clientWidthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(465)
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = Number(/prod-s(\d)/.exec(this.closest('.cross-engine-chip')?.textContent ?? '')?.[1] ?? 1) - 1, size = three[index]!
      // A chip reads at its full size only while the row is being measured.
      const full = !!this.closest('[data-measuring]') && !this.closest('[data-hide-db]')
      const width = this.classList.contains('cross-engine-chips') ? 465 : this.classList.contains('cross-engine-add-btn') ? 22
        : this.classList.contains('cross-engine-chip-name') ? size.name : this.classList.contains('cross-engine-chip-db') ? size.database
          : this.classList.contains('cross-engine-chip') ? size.name + size.database + size.rest + 4 : 0
      return { width: full || !this.closest('.cross-engine-chip') ? width : 1 } as DOMRect
    })
    cleanups.push(() => { clientWidthSpy.mockRestore(); rect.mockRestore() })

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const render = () => act(async () => {
      root.render(withWorkbench(wbWithTheme, createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: createRef<HTMLDivElement>() })))
    })
    // 465 px less the picker's 22 px and three gaps.
    const expected = fitTargetChips(three, 431)
    for (let pass = 0; pass < 2; pass++) {
      await render()
      const chips = [...host.querySelectorAll<HTMLElement>('.cross-engine-pane[data-cross-dialect="sqlserver"] .cross-engine-chip')]
      expect(chips.map(one => ({ width: parseFloat(one.style.width), database: !one.hasAttribute('data-hide-db') }))).toEqual(expected)
      expect(host.querySelector('[data-measuring]')).toBeNull()
    }
    expect([isTargetRowTight([false, false, false], 465), isTargetRowTight([false, false, false], 800)]).toEqual([true, false])
    expect(visibleTargetChips([false, false, false], 465)).toBe(3)
    expect(cssValue('.cross-engine-chip', 'max-width')).toBeUndefined()
    expect(cssValue('.cross-engine-chip-db', 'flex-shrink')).toBe('10000')
    // Nothing in the stylesheet holds a chip wider than that.
    expect(cssValue('.cross-engine-chip', 'min-width')).toBe('0')
    // A database left out is not drawn but still read out.
    const left = host.querySelector('.cross-engine-chip[data-hide-db] .cross-engine-chip-db')!
    expect(left.textContent).toBe('· SalesReporting')
    expect(left.closest('[aria-hidden]')).toBeNull()
    expect(['display', 'visibility', 'position', 'clip-path'].map(property => cssValue('.cross-engine-chip[data-hide-db] .cross-engine-chip-db', property))).toEqual([undefined, undefined, 'absolute', 'inset(50%)'])
  })
})

describe('UI-207, UI-238, UI-289, UI-291: Guide nav wrapping, QueryBar field-sizing, Cell Preview toolbar height, and toggle parity', () => {
  it('UI-207: wraps guide section nav titles and keeps SSIS/Activity Monitor section titles concise', () => {
    expect(cssValue('[data-help-guide] .document-nav-item', 'height')).toBe('auto')
    expect(cssValue('[data-help-guide] .document-nav-item', 'min-height')).toBe('var(--varia-row)')
    expect(cssValue('[data-help-guide] .document-nav-title', 'white-space')).toBe('normal')
    for (const section of [...guideCatalog['ssis-studio'].sections, ...guideCatalog['activity-monitor'].sections]) {
      expect(section.title.length, section.title).toBeLessThanOrEqual(52)
    }
  })

  it('UI-238: sizes QueryBar connection selects to their selected content', () => {
    expect(cssValue('.query-connection select.ui-field', 'field-sizing')).toBe('content')
    expect(cssValue('.query-connection select.ui-field', 'min-width')).toBe('64px')
    expect(cssValue('.query-connection select.ui-field', 'max-width')).toBe('220px')
  })

  it('UI-289: gives Cell Preview language list and Copy Raw the shared 26 px control height', () => {
    expect(cssValue('.cell-preview-lang', 'height')).toBe('var(--varia-control)')
    expect(cssValue('.cell-preview-lang', 'width')).toBe('112px')
    expect(cssValue('.cell-preview-copy', 'height')).toBe('var(--varia-control)')
  })

  it('UI-291: gives Plan, Client Statistics, and Read-Only one shared active look while keeping blocked red', () => {
    const planActive = computed(['button', '.ui-button', '.query-bar-action', '.plan-menu-trigger', '[data-active]'])
    const statsActive = computed(['button', '.ui-button', '.query-bar-action', '.actual-plan-toggle', '[aria-pressed="true"]'])
    const lockActive = computed(['button', '.ui-button', '.query-bar-action', '.query-lock-button', '[aria-pressed="true"]', '[data-locked]'])
    const lockBlocked = computed(['button', '.ui-button', '.query-bar-action', '.query-lock-button', '[aria-pressed="true"]', '[data-locked]', '[data-blocked]'])
    const lockBlockedHover = computed(['button', '.ui-button', '.query-bar-action', '.query-lock-button', '[aria-pressed="true"]', '[data-locked]', '[data-blocked]', ':hover', ':not(:disabled)'])
    for (const style of [planActive, statsActive, lockActive]) {
      expect(style.get('background-color')).toBe('var(--varia-chip-activeBackground)')
      expect(style.get('color')).toBe('var(--varia-chip-activeForeground)')
      expect(style.get('border-color')).toBe('var(--varia-chip-activeBorder)')
    }
    expect(lockBlocked.get('background-color')).toBe('var(--varia-statusPill-criticalBackground)')
    expect(lockBlockedHover.get('background-color')).toBe('var(--varia-statusPill-criticalBackground)')
    // Forced colors keep Highlight/HighlightText even under the pointer for locked and blocked states.
    const lockLockedHoverFc = computed(['button', '.ui-button', '.query-bar-action', '.query-lock-button', '[data-locked]', ':hover', ':not(:disabled)'], true)
    const lockBlockedHoverFc = computed(['button', '.ui-button', '.query-bar-action', '.query-lock-button', '[data-locked]', '[data-blocked]', ':hover', ':not(:disabled)'], true)
    expect([lockLockedHoverFc.get('background-color'), lockLockedHoverFc.get('color')]).toEqual(['Highlight', 'HighlightText'])
    expect([lockBlockedHoverFc.get('background-color'), lockBlockedHoverFc.get('color')]).toEqual(['Highlight', 'HighlightText'])
  })
})

describe('UI-241 & UI-253: MultiExecuteDialog layout stability / Sequential badge and MultiRunSummary error text', () => {
  it('UI-241: keeps both option checkboxes mounted across modes and labels Sequential rollout with no rollback', async () => {
    const request: MultiExecuteDialogRequest = {
      tabId: 'tab-1',
      provider: 'sqlserver',
      sql: 'UPDATE dbo.T SET x = 1;',
      classification: classifyStatements('UPDATE dbo.T SET x = 1;', 'sqlserver'),
      targets: [
        { targetKey: 's1', connectionId: 'c1', provider: 'sqlserver', label: 'srv-1', database: 'master' },
        { targetKey: 's2', connectionId: 'c2', provider: 'sqlserver', label: 'srv-2', database: 'master' }
      ],
      executionTimeoutSeconds: 30,
      prices: false
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(createElement(MultiExecuteDialogModal, { request, onConfirm: vi.fn(), onCancel: vi.fn() }))
    })
    const checkboxes = () => [...document.body.querySelectorAll<HTMLInputElement>('.multi-exec-options input[type="checkbox"]')]
    // In Coordinated Transaction: both checkboxes stay rendered (disabled) so the Run button never moves,
    // and only enabled checkbox labels get cursor: pointer.
    expect(checkboxes()).toHaveLength(2)
    expect(checkboxes().every(box => box.disabled)).toBe(true)
    expect(cssValue('.multi-exec-options .checkbox-label', 'cursor')).toBeUndefined()
    expect(cssValue('.multi-exec-options .checkbox-label:not(:has(input:disabled))', 'cursor')).toBe('pointer')

    // Switch to Fire and Forget: checkboxes enable, same count.
    const faf = document.body.querySelector<HTMLInputElement>('input[name="multiExecuteMode"][value="fireAndForget"]')!
    await act(async () => { faf.click() })
    expect(checkboxes()).toHaveLength(2)
    expect(checkboxes().every(box => !box.disabled)).toBe(true)

    // Tick Sequential rollout: badge reads "One at a time, no rollback".
    await act(async () => { checkboxes()[0]!.click() })
    expect(document.body.textContent).toContain('One at a time, no rollback')
  })

  it('UI-253: shows only the server error message on failed cards and keeps the internal code in data-error-code', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const tab: TabResults = {
      queryId: 'q1',
      status: 'completed',
      sets: [],
      messages: [],
      planSets: [],
      multi: {
        mode: 'fireAndForget',
        startedAt: Date.now(),
        targets: [{
          targetKey: 't1', label: 'prod-sql-01', provider: 'sqlserver', database: 'Sales',
          phase: 'failed', batchesCompleted: 0, batchesTotal: 1, rowsAffected: 0, elapsedMs: 14,
          errorCode: 'SQL_ERROR', errorMessage: 'Msg 208, Level 16, State 1, Line 1 Invalid object name dbo.OrdersArchive.'
        }]
      }
    } as unknown as TabResults
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(withWorkbench(fixture as unknown as Workbench, createElement(MultiRunSummary, { tabId: 'tab-1', tab })))
    })
    const err = host.querySelector<HTMLElement>('.multi-target-error-text')!
    expect(err.textContent).toBe('Msg 208, Level 16, State 1, Line 1 Invalid object name dbo.OrdersArchive.')
    expect(err.textContent).not.toContain('SQL_ERROR')
    expect(err.dataset.errorCode).toBe('SQL_ERROR')
  })
})

describe('UI-265: Same-named files are distinguished in Go to Query and Open Recent File', () => {
  it('computes parent directories, folder keywords, and distinguishing suffixes', () => {
    expect(parentDirectory('C:\\work\\east\\revenue.sql')).toBe('C:\\work\\east')
    expect(parentDirectory('/home/dev/q1/revenue.sql')).toBe('/home/dev/q1')
    expect(parentDirectory('C:\\revenue.sql')).toBe('C:\\')
    expect(distinguishingFolder('C:\\work\\east\\revenue.sql', ['C:\\work\\east\\revenue.sql', 'C:\\work\\west\\revenue.sql'])).toBe('east')
    expect(distinguishingFolder('C:\\work\\east\\queries\\revenue.sql', ['C:\\work\\east\\queries\\revenue.sql', 'C:\\work\\west\\queries\\revenue.sql'])).toBe('east\\queries')
    expect(pathFolderKeywords('C:\\Users\\dev\\company\\project\\east\\revenue.sql')).toContain('company')
    expect(shortenPath(parentDirectory('C:\\Users\\dev\\very-long-workspace-folder\\department\\analytics\\2026\\quarter4\\east-region\\revenue.sql'), 70).length).toBeLessThanOrEqual(70)
  })

  it('shows differing folders in Go to Query and keeps omitted folders searchable in Open Recent File', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    fixture.connections.add(connectionInfo('c1'), connectionOptions)
    fixture.documents.reopen({ name: 'revenue.sql', kind: 'sql', text: 'SELECT 1', eol: 'lf', dirty: false, database: 'master', file: { id: 'f1', name: 'revenue.sql', path: 'C:\\work\\east\\revenue.sql', readOnly: false, encoding: 'utf8' } })
    fixture.documents.reopen({ name: 'revenue.sql', kind: 'sql', text: 'SELECT 2', eol: 'lf', dirty: false, database: 'master', file: { id: 'f2', name: 'revenue.sql', path: 'C:\\work\\west\\revenue.sql', readOnly: false, encoding: 'utf8' } })
    fixture.documents.reopen({ name: 'unique.sql', kind: 'sql', text: 'SELECT 3', eol: 'lf', dirty: false, database: 'master', file: { id: 'f3', name: 'unique.sql', path: 'C:\\work\\solo\\unique.sql', readOnly: false, encoding: 'utf8' } })

    await fixture.commands.run('workbench.quickOpen')
    const rows = fixture.quickInput.getSnapshot().rows
    const revRows = rows.filter(r => r.item.label === 'revenue.sql')
    expect(revRows.map(r => r.item.description).sort()).toEqual([
      expect.stringContaining('east'),
      expect.stringContaining('west')
    ])
    const uniqueRow = rows.find(r => r.item.label === 'unique.sql')!
    expect(uniqueRow.item.description).not.toContain('solo')
    fixture.quickInput.hide('cancel')

    // Open Recent File: shows folder without file name, <= 70 chars, and matches omitted middle folder via keywords.
    const longPath = 'C:\\Users\\developer\\extremely-long-company-name\\hidden-middle-folder\\analytics\\2026\\east-region\\revenue.sql'
    fixture.api.pushRecent([{ id: 'r1', name: 'revenue.sql', path: longPath }])
    const picking = fixture.commands.run('file.openRecent')
    await vi.waitFor(() => expect(fixture.quickInput.getSnapshot().visible).toBe(true))
    const recentRow = fixture.quickInput.getSnapshot().rows[0]!
    expect(recentRow.item.description).not.toContain('revenue.sql')
    expect(recentRow.item.description!.length).toBeLessThanOrEqual(70)
    expect(recentRow.item.description).toContain('east-region')
    fixture.quickInput.filter('hidden-middle-folder')
    expect(fixture.quickInput.getSnapshot().rows).toHaveLength(1)
    fixture.quickInput.hide('cancel')
    await picking
  })
})

describe('UI-271: Disconnected enabled multi-server target explains why Execute is disabled and uses neutral picker heading', () => {
  it('uses formatDisconnectedTargetWarning in Execute tooltip and renames picker heading to SQL Servers', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const themeSnap = { active: 'dark' }
    const wbWithTheme = { ...fixture, theme: { subscribe: () => () => {}, getSnapshot: () => themeSnap, accent: (c?: string) => c } } as unknown as Workbench
    fixture.connections.add({ ...connectionInfo('c1'), server: 'prod-sql-east-01', database: 'master' }, connectionOptions)
    const tab = fixture.documents.openMultiQuery({
      mode: 'same', sql: 'SELECT 1;', provider: 'sqlserver',
      targets: [
        { connectionId: 'c1', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 'c2-gone', lastServer: 'stage-sql-01', provider: 'sqlserver', database: 'master', enabled: true }
      ]
    })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(withWorkbench(wbWithTheme, createElement(QueryBar, { tabId: tab.id })))
    })
    const execBtn = host.querySelector<HTMLButtonElement>('button.query-run')!
    expect(execBtn.disabled).toBe(true)
    expect(execBtn.title).toContain('stage-sql-01 is enabled but disconnected')

    // Open MultiTargetPopover and verify section heading is "SQL Servers" (not "Connected SQL Servers").
    const trigger = host.querySelector<HTMLButtonElement>('.multi-target-trigger')!
    await act(async () => { trigger.click() })
    const popover = document.body.querySelector<HTMLElement>('.multi-target-popover')!
    expect(popover.textContent).toContain('SQL Servers')
    expect(popover.textContent).not.toContain('Connected SQL Servers')
    expect(MultiTargetPopover).toBeDefined()
  })
})

describe('UI-320: Server pickers display environment tags and match environment names when filtering', () => {
  it('shows EnvironmentTag in QuickInput rows, includes environment in accessible name, and finds Production by typing prod', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    fixture.connections.add({ ...connectionInfo('c-prod'), server: 'server-b', environment: 'Production' }, { ...connectionOptions, server: 'server-b', environment: 'Production' })
    fixture.connections.add({ ...connectionInfo('c-stage'), server: 'server-c', environment: 'Staging' }, { ...connectionOptions, server: 'server-c', environment: 'Staging' })
    const doc = fixture.documents.create('Query1.sql', 'SELECT 1;', 'master', 'c-prod')
    fixture.documents.activate(doc.id)

    const items = serverItems([
      ...fixture.connections.live(),
      { ...connectionInfo('c-blank'), server: 'server-d', environment: '   ' },
      { ...connectionInfo('c-padded'), server: 'server-e', environment: '  Production  ' }
    ])
    expect(items.find(i => i.id === 'c-prod')).toMatchObject({ environment: 'Production', keywords: expect.arrayContaining(['PROD', 'Production']) })
    expect(items.find(i => i.id === 'c-blank')?.environment).toBeUndefined()
    expect(items.find(i => i.id === 'c-blank')?.keywords).toBeUndefined()
    expect(items.find(i => i.id === 'c-padded')).toMatchObject({ environment: 'Production', keywords: expect.arrayContaining(['PROD', 'Production']) })

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(withWorkbench(fixture as unknown as Workbench, createElement(QuickInput)))
    })

    await act(async () => { await fixture.commands.run('query.changeConnection') })
    const options = [...document.body.querySelectorAll<HTMLElement>('.quick-input-row')]
    const prodRow = options.find(row => row.textContent?.includes('server-b'))!
    const stageRow = options.find(row => row.textContent?.includes('server-c'))!
    expect(prodRow.querySelector('.environment-tag')?.textContent).toBe('PROD')
    expect(prodRow.getAttribute('aria-label')).toContain('Production environment')
    expect(stageRow.querySelector('.environment-tag')?.textContent).toBe('STAGING')
    expect(stageRow.getAttribute('aria-label')).toContain('Staging environment')

    // Filtering by 'prod' finds server-b.
    await act(async () => { fixture.quickInput.filter('prod') })
    const filtered = [...document.body.querySelectorAll<HTMLElement>('.quick-input-row')]
    expect(filtered).toHaveLength(1)
    expect(filtered[0]!.textContent).toContain('server-b')
  })
})
