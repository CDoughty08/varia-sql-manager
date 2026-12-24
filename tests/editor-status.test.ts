// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { asInputMode, InputModeService } from '../src/renderer/src/core/input-mode'
import { computeContextKeys } from '../src/renderer/src/core/contextkeys'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import EditorStatus from '../src/renderer/src/EditorStatus'
import { displayColumn, EditorSelectionService, EditorStatusService } from '../src/renderer/src/services/editor-status'
import type { EditorGroupSnapshot } from '../src/renderer/src/services/editor-groups'
import { querySizeWarning, saveLimitWarningRatio } from '../src/renderer/src/editor/size-warning'
import { documentMaxChars, maxScriptCharacters } from '../src/shared/files/session'
import { fakeInputMode } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const domCleanups: (() => void)[] = []
afterEach(() => { domCleanups.splice(0).reverse().forEach(clean => clean()); vi.restoreAllMocks() })

describe('display columns', () => {
  it('expands tabs to the next tab stop and counts a surrogate pair once, as Visual Studio\'s Col does', () => {
    expect(displayColumn('SELECT 1', 1, 4)).toBe(1)
    expect(displayColumn('SELECT 1', 9, 4)).toBe(9)
    expect(displayColumn('\tSELECT', 2, 4)).toBe(5)
    expect(displayColumn('ab\tc', 4, 4)).toBe(5)
    expect(displayColumn('abcd\tc', 6, 4)).toBe(9)
    expect(displayColumn('\t\tx', 3, 8)).toBe(17)
    // 😀 is two UTF-16 units (Ch counts both) but one column.
    expect(displayColumn('😀x', 3, 4)).toBe(2)
    expect(displayColumn('😀x', 4, 4)).toBe(3)
    // A caret between the halves of a pair (Monaco never puts it there) still counts the high half once.
    expect(displayColumn('😀', 2, 4)).toBe(2)
    expect(displayColumn('a', 99, 4)).toBe(2)
    expect(displayColumn('\t', 2, 0)).toBe(2)
  })
})

describe('the editor status service', () => {
  /** An editor stand-in: a caret on a line, a model's tab size and line ending, and Monaco's events. */
  function editor(uri = 'varia-sql://query/a') {
    const listeners = new Map<string, Set<() => void>>()
    const on = (name: string) => (listener: () => void) => {
      const set = listeners.get(name) ?? new Set(); set.add(listener); listeners.set(name, set)
      return { dispose: () => { set.delete(listener) } }
    }
    const state = { line: 'SELECT\t1', lineNumber: 3, column: 8, tabSize: 4, eol: '\r\n', model: true,
      selection: null as null | { startLineNumber: number; endLineNumber: number; endColumn: number; isEmpty(): boolean } }
    const instance = {
      getModel: () => state.model ? { uri: { toString: () => uri }, getLineContent: () => state.line, getOptions: () => ({ tabSize: state.tabSize }), getEOL: () => state.eol } : null,
      getPosition: () => ({ lineNumber: state.lineNumber, column: state.column }),
      getSelection: () => state.selection, onDidChangeCursorSelection: on('selection'),
      onDidChangeCursorPosition: on('cursor'), onDidChangeModel: on('model'), onDidChangeModelContent: on('content'), onDidChangeModelOptions: on('options')
    }
    const fire = (name: string) => listeners.get(name)?.forEach(listener => listener())
    return { state, instance: instance as unknown as Parameters<EditorStatusService['bindEditor']>[0], fire, listeners }
  }
  it('publishes Ln, Col, Ch and the line ending at most once a frame, and only numbers', () => {
    const frames: (() => void)[] = [], frame = () => frames.splice(0).forEach(callback => callback())
    const service = new EditorStatusService(callback => { frames.push(callback) })
    let published = 0
    service.subscribe(() => published++)
    const { state, instance, fire, listeners } = editor()
    const binding = service.bindEditor(instance)
    expect(service.getSnapshot()).toBeNull()
    frame()
    expect(service.getSnapshot()).toEqual({ line: 3, column: 9, character: 8, eol: 'crlf' })
    expect(published).toBe(1)
    // Typing moves the caret on every key; one frame publishes once.
    for (let column = 9; column <= 20; column++) { state.column = column; fire('cursor'); fire('content') }
    expect(frames).toHaveLength(1)
    state.line = 'SELECT\t1' + 'x'.repeat(20)
    frame()
    expect(service.getSnapshot()).toEqual({ line: 3, column: 21, character: 20, eol: 'crlf' })
    expect(published).toBe(2)
    // Nothing changed: nothing published.
    fire('cursor'); frame()
    expect(published).toBe(2)
    state.tabSize = 8; state.column = 8; fire('options'); frame()
    expect(service.getSnapshot()?.column).toBe(9)
    state.tabSize = 2; fire('options'); frame()
    expect(service.getSnapshot()?.column).toBe(9)
    state.eol = '\n'; fire('content'); frame()
    expect(service.getSnapshot()?.eol).toBe('lf')
    state.model = false; fire('model'); frame()
    expect(service.getSnapshot()).toBeNull()
    expect(Object.values({ ...service.getSnapshot() }).every(value => typeof value !== 'string' || ['crlf', 'lf'].includes(value))).toBe(true)
    binding.dispose()
    expect([...listeners.values()].every(set => set.size === 0)).toBe(true)
    service.dispose()
  })
  it('publishes the selected line range without text, excludes an untouched final line, and clears it with the selection', () => {
    const service = new EditorStatusService(callback => callback()), { instance, state, fire } = editor()
    const binding = service.bindEditor(instance)
    state.selection = { startLineNumber: 2, endLineNumber: 5, endColumn: 1, isEmpty: () => false }
    fire('selection')
    expect(service.getSnapshot()?.selection).toEqual({ uri: 'varia-sql://query/a', startLine: 2, endLine: 4 })
    state.selection = { startLineNumber: 3, endLineNumber: 3, endColumn: 8, isEmpty: () => false }
    fire('selection')
    expect(service.getSnapshot()?.selection).toMatchObject({ startLine: 3, endLine: 3 })
    state.selection = null
    fire('selection')
    expect(service.getSnapshot()?.selection).toBeUndefined()
    binding.dispose(); service.dispose()
  })
  it('keeps the selected lines of every editor on screen by document, once a frame and only when a range changed', () => {
    const frames: (() => void)[] = [], frame = () => frames.splice(0).forEach(callback => callback())
    const service = new EditorSelectionService(callback => { frames.push(callback) }), left = editor(), right = editor('varia-sql://query/b')
    let published = 0
    service.subscribe(() => published++)
    const lines = (startLineNumber: number, endLineNumber: number, endColumn = 4) => ({ startLineNumber, endLineNumber, endColumn, isEmpty: () => false })
    const bindings = [left, right].map(item => service.bindEditor(item.instance))
    frame()
    expect([service.getSnapshot().size, published]).toEqual([0, 0])
    left.state.selection = lines(2, 5, 1); left.fire('selection'); left.fire('selection')
    expect(frames).toHaveLength(1)
    frame()
    // The other editor's selection joins it; neither depends on which one has the focus.
    right.state.selection = lines(7, 7); right.fire('selection'); frame()
    expect([...service.getSnapshot().values()]).toEqual([{ uri: 'varia-sql://query/a', startLine: 2, endLine: 4 }, { uri: 'varia-sql://query/b', startLine: 7, endLine: 7 }])
    expect(published).toBe(2)
    right.state.selection = lines(7, 7, 9); right.fire('selection'); frame()
    expect(published).toBe(2)
    left.state.selection = null; left.fire('selection'); frame()
    bindings[1].dispose(); frame()
    expect([service.getSnapshot().size, published]).toEqual([0, 4])
    bindings[0].dispose()
    expect([left, right].every(item => [...item.listeners.values()].every(set => set.size === 0))).toBe(true)
    service.dispose()
  })
})

describe('insert and overtype', () => {
  it('finds the members it relies on in Monaco\'s InputMode, so an upgrade that changes them fails here', async () => {
    const { InputMode } = await import('monaco-editor/editor/common/inputMode.js')
    const target = asInputMode(InputMode)
    expect(target).toBeDefined()
    const service = new InputModeService(target)
    expect(service.getSnapshot()).toEqual({ mode: 'insert', available: true })
    // The cursor reads the mode from the same module instance the adapter changes, not a copy.
    const cursorCommon = 'monaco-editor/editor/common/cursorCommon.js'
    const { CursorConfiguration } = await import(cursorCommon) as { CursorConfiguration: { prototype: object } }
    const reads = () => Object.getOwnPropertyDescriptor(CursorConfiguration.prototype, 'inputMode')!.get!.call({})
    try {
      service.toggle()
      expect(service.getSnapshot()).toEqual({ mode: 'overtype', available: true })
      expect(reads()).toBe('overtype')
      service.toggle()
      expect(reads()).toBe('insert')
    } finally { service.set('insert'); service.dispose() }
    // And the bundle resolves the adapter's import to the file the cursor imports.
    const require = createRequire(import.meta.url)
    const adapter = require.resolve('monaco-editor/editor/common/inputMode.js'), cursor = require.resolve('monaco-editor/editor/common/cursorCommon.js')
    expect(readFileSync(cursor, 'utf8')).toMatch(/from '\.\/inputMode\.js'/)
    expect(resolve(dirname(cursor), 'inputMode.js')).toBe(adapter)
    expect(join('esm', 'vs', 'editor', 'common', 'inputMode.js')).toBe(join(...adapter.split(/[\\/]/).slice(-5)))
  })
  it('leaves Insert mode alone and disables the toggle when Monaco no longer has those members', () => {
    expect(asInputMode(undefined)).toBeUndefined()
    for (const changed of [null, {}, { _inputMode: 'insert', getInputMode: () => 'insert' }, { ...fakeInputMode(), _onDidChangeInputMode: {} }, { ...fakeInputMode(), _inputMode: 'replace' }]) {
      expect(asInputMode(changed)).toBeUndefined()
      const service = new InputModeService(changed)
      expect(service.getSnapshot()).toEqual({ mode: 'insert', available: false })
      expect(() => { service.toggle(); service.set('overtype') }).not.toThrow()
      expect(service.get()).toBe('insert')
      service.dispose()
    }
  })
  it('publishes a change the editor makes, and feeds editorOvertype', () => {
    const target = fakeInputMode(), service = new InputModeService(target)
    const seen: string[] = []
    service.subscribe(() => seen.push(service.get()))
    service.toggle()
    target._inputMode = 'insert'; target._onDidChangeInputMode.fire('insert')
    service.set('insert')
    expect(seen).toEqual(['overtype', 'insert'])
    const keys = (overtype: boolean, dirty: boolean) => computeContextKeys({
      platform: 'win32', documents: { documents: [{ id: 'a', name: 'a.sql', dirty, savedVersionId: 1, database: 'master' }], activeId: 'a', busy: false }, queries: {}, connections: [],
      quickInputVisible: false, wordWrap: false, backendStatus: 'ready', overtype
    })
    expect([keys(true, false).editorOvertype, keys(false, false).editorOvertype]).toEqual([true, false])
    expect([keys(false, true).anyDocumentDirty, keys(false, false).anyDocumentDirty]).toEqual([true, false])
    service.dispose()
  })
})

describe('query editor size warnings', () => {
  it('keeps the 1,000,000-char execute limit and 5,000,000-char (5 MB) save cap intact', () => {
    expect(maxScriptCharacters).toBe(1_000_000)
    expect(documentMaxChars.sql).toBe(5_000_000)
  })

  it('returns no warning at or below maxScriptCharacters', () => {
    expect(querySizeWarning({ documentChars: 0 })).toBeUndefined()
    expect(querySizeWarning({ documentChars: maxScriptCharacters })).toBeUndefined()
    expect(querySizeWarning({ documentChars: maxScriptCharacters, selectionChars: maxScriptCharacters })).toBeUndefined()
  })

  it('warns when the document exceeds maxScriptCharacters and suggests selecting a smaller range', () => {
    const warning = querySizeWarning({ documentChars: maxScriptCharacters + 1 })
    expect(warning).toMatchObject({ kind: 'execute-exceeded', tone: 'warning', label: 'Exceeds execute limit' })
    expect(warning!.message).toContain('1,000,000-character execute limit')
    expect(warning!.message).toContain('Select a smaller range')

    // When the current selection fits within the execute limit, reassure the user it can run.
    const withFittingSelection = querySizeWarning({ documentChars: 1_500_000, selectionChars: 500 })
    expect(withFittingSelection).toMatchObject({ kind: 'execute-exceeded', tone: 'warning' })
    expect(withFittingSelection!.message).toContain('500 characters')
    expect(withFittingSelection!.message).toContain('within the limit and can be executed')
  })

  it('warns when a non-empty selection exceeds maxScriptCharacters', () => {
    const warning = querySizeWarning({ documentChars: 2_000_000, selectionChars: 1_200_000 })
    expect(warning).toMatchObject({ kind: 'selection-execute-exceeded', tone: 'warning', label: 'Selection exceeds execute limit' })
    expect(warning!.message).toContain('1,200,000 characters')
    expect(warning!.message).toContain('Select a smaller range')
  })

  it('warns when approaching or exceeding the 5,000,000-character save limit', () => {
    const approachAt = Math.floor(documentMaxChars.sql * saveLimitWarningRatio)
    expect(querySizeWarning({ documentChars: approachAt - 1 })?.kind).toBe('execute-exceeded')
    const approaching = querySizeWarning({ documentChars: approachAt })
    expect(approaching).toMatchObject({ kind: 'save-approaching', tone: 'warning', label: 'Approaching 5 MB save limit' })
    expect(approaching!.message).toContain('approaching the 5,000,000-character save limit')

    const atCap = querySizeWarning({ documentChars: documentMaxChars.sql })
    expect(atCap).toMatchObject({ kind: 'save-approaching', tone: 'warning' })

    const exceeded = querySizeWarning({ documentChars: documentMaxChars.sql + 1 })
    expect(exceeded).toMatchObject({ kind: 'save-exceeded', tone: 'error', label: 'Exceeds 5 MB save limit' })
    expect(exceeded!.message).toContain('exceeds the 5,000,000-character save limit (5 MB cap)')
    expect(exceeded!.message).toContain('cannot be saved or kept by hot exit')

    const exceededWithBigSelection = querySizeWarning({ documentChars: documentMaxChars.sql + 10, selectionChars: 1_500_000 })
    expect(exceededWithBigSelection).toMatchObject({ kind: 'save-exceeded', tone: 'error' })
    expect(exceededWithBigSelection!.message).toContain('also exceeds the 1,000,000-character execute limit')
  })

  it('adapts wording for Cross-Engine tabs (which execute both full panes)', () => {
    const warning = querySizeWarning({ documentChars: 2_000_000, executeChars: 1_200_000, selectionChars: 200, crossEngine: true })
    expect(warning).toMatchObject({ kind: 'execute-exceeded', tone: 'warning' })
    expect(warning!.message).not.toContain('Select a smaller range')
  })

  it('reads documentLength and selection length from Monaco model when available without reading text', () => {
    const listeners = new Map<string, Set<() => void>>()
    const on = (name: string) => (listener: () => void) => {
      const set = listeners.get(name) ?? new Set(); set.add(listener); listeners.set(name, set)
      return { dispose: () => { set.delete(listener) } }
    }
    const state = { docLen: 1_250_000, selLen: 1_100_000, selection: { startLineNumber: 1, endLineNumber: 10, endColumn: 5, isEmpty: () => false } }
    const instance = {
      getModel: () => ({
        uri: { toString: () => 'varia-sql://query/big' },
        getLineContent: () => 'SELECT 1',
        getOptions: () => ({ tabSize: 4 }),
        getEOL: () => '\n',
        getValueLength: () => state.docLen,
        getValueLengthInRange: () => state.selLen
      }),
      getPosition: () => ({ lineNumber: 1, column: 1 }),
      getSelection: () => state.selection,
      onDidChangeCursorPosition: on('cursor'), onDidChangeCursorSelection: on('selection'),
      onDidChangeModel: on('model'), onDidChangeModelContent: on('content'), onDidChangeModelOptions: on('options')
    }
    const service = new EditorStatusService(callback => callback())
    const binding = service.bindEditor(instance as unknown as Parameters<EditorStatusService['bindEditor']>[0])
    expect(service.getSnapshot()).toMatchObject({ documentLength: state.docLen, selection: { uri: 'varia-sql://query/big', startLine: 1, endLine: 10, length: state.selLen } })
    state.selLen = 500
    listeners.get('selection')?.forEach(fn => fn())
    expect(service.getSnapshot()?.selection?.length).toBe(500)
    binding.dispose()
    service.dispose()
  })

  it('mounts QuerySizeWarning inside its own editor-status-group, handles !caret queries, and deduplicates popped-out tabs reactively', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const docLen = 1_250_000
    const editorStatus = new EditorStatusService(cb => cb())
    class MutableStore<T> extends SnapshotStore<T> { set(next: T) { this.publish(next) } }
    const editorGroups = new MutableStore<EditorGroupSnapshot>({
      groups: [{ id: 'main:1', documents: ['tab-1'], active: 'tab-1', activeInWindow: true }],
      activeGroup: 'main:1'
    })
    const noopStore = <T,>(value: T) => new SnapshotStore(value)
    const docSnapshot = { documents: [{ id: 'tab-1', name: 'SQLQuery1.sql', dirty: true, savedVersionId: 1, database: 'master' }], activeId: 'tab-1', busy: false }
    const workbench = {
      editorStatus,
      editorGroups,
      inputMode: noopStore({ mode: 'insert' as const, available: true }),
      documents: {
        getSnapshot: () => docSnapshot,
        subscribe: () => () => {},
        getModel: (id: string) => id === 'tab-1' ? { getValueLength: () => docLen } : undefined,
        getSecondaryModel: () => undefined,
        onDidChangeContent: () => ({ dispose: () => {} })
      },
      settings: noopStore({ values: { 'environment.documents.saveWithSpecificEncoding': false, 'environment.documents.saveEncoding': 'utf8' } }),
      commands: { isEnabled: () => true, execute: vi.fn(), subscribe: () => () => {}, onDidChangeHandlers: () => ({ dispose: () => {} }) },
      context: { subscribe: () => () => {}, subscribeKeys: () => () => {} },
      keybindings: { label: () => undefined, lookup: () => undefined, getRevision: () => 0, subscribe: () => () => {} },
      sqlLanguage: { ...noopStore({}), availability: () => undefined },
      sqlDiagnostics: { ...noopStore({}), status: () => undefined },
      bigQueryCost: { ...noopStore({}), status: () => undefined },
      indexCompletion: { ...noopStore({}), availability: () => undefined }
    } as unknown as Workbench

    const root = createRoot(host)
    domCleanups.push(() => {
      act(() => { root.unmount() })
      editorStatus.dispose()
      host.remove()
    })

    // Even with !caret (editorStatus snapshot is null), EditorStatus still mounts QuerySizeWarning for an active SQL query.
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(EditorStatus) })) })
    expect(host.querySelector('.editor-status-size-group .editor-status-size-warning')).not.toBeNull()
    expect(host.querySelector('.editor-status-file .editor-status-size-warning')).toBeNull()
    expect(document.body.querySelector('.query-size-warning')).not.toBeNull()
    expect(host.querySelector('[role="status"][aria-live="polite"]')?.textContent).toContain('execute limit')

    // Moving tab-1 into a popout window reactively suppresses auto-open and duplicate announcement in Main EditorStatus.
    await act(async () => {
      editorGroups.set({
        groups: [{ id: 'pop-1:1', documents: ['tab-1'], active: 'tab-1', windowId: 'pop-1', activeInWindow: true }],
        activeGroup: 'pop-1:1'
      })
    })
    expect(document.body.querySelector('.query-size-warning')).toBeNull()
    expect(host.querySelector('[role="status"][aria-live="polite"]')).toBeNull()
  })
})
