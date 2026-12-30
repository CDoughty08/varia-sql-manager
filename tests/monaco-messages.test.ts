// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { BigQueryJobSummary, MessageEntry } from '../src/shared/contracts'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { focusFacts } from '../src/renderer/src/core/contextkeys'
import { windows } from '../src/renderer/src/core/windows'
import { MenuTargetService, outputTarget } from '../src/renderer/src/menus/targets'
import MessagesView, { logKeepsPx } from '../src/renderer/src/results/MessagesView'
import { stylesheetRules } from './fixtures/css-rules'
import OutputPane from '../src/renderer/src/results/OutputPane'
import { buildMessagesDocument, findErrorSpanAtLine, MessagesDocumentBuilder, visibleErrorSpansWithLine } from '../src/renderer/src/results/messages-document'
import { messagesEditorOf } from '../src/renderer/src/results/messages-editor-registry'
import { descriptor, summaryOf } from './fixtures/results'
import { workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Monaco's own option defaults and line breaker, which its typings leave out.
const monacoInternal = (path: string) => import(/* @vite-ignore */ `monaco-editor/editor/common/${path}`)
const { EditorOptions } = await monacoInternal('config/editorOptions.js')
const { IntervalNode, IntervalTree } = await monacoInternal('model/intervalTree.js')
const { ModelDecorationOptions } = await monacoInternal('model/textModel.js')

const cleanups = new Set<() => void>()
afterEach(() => {
  for (const cleanup of [...cleanups].reverse()) cleanup()
  cleanups.clear()
  document.body.replaceChildren()
})

interface FakeModel {
  id: number
  value: string
  disposed: boolean
  setValueCalls: number
  applyEditsCalls: number
  getValue(): string
  getValueLength(): number
  getLineCount(): number
  getLineMaxColumn(lineNumber: number): number
  getFullModelRange(): { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }
  getValueInRange(range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }): string
  setValue(next: string): void
  applyEdits(edits: { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; text: string }[]): void
  isDisposed(): boolean
  dispose(): void
}

interface FakeScrollEvent {
  readonly scrollTop: number
  readonly scrollHeight: number
  readonly scrollTopChanged: boolean
  readonly scrollHeightChanged: boolean
}

interface FakeDecoration {
  readonly range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }
  readonly options: { inlineClassName?: string; linesDecorationsClassName?: string; overviewRuler?: { color: string; position: number } }
}

interface FakeContentWidget {
  getId(): string
  getDomNode(): HTMLElement
  getPosition(): { position: { lineNumber: number; column: number }; preference: number[] } | null
}

function createFakeMonaco() {
  let nextModelId = 1
  let nextEditorId = 1
  const models: FakeModel[] = []
  const editors: FakeEditor[] = []

  class FakeEditor {
    readonly id = `fake-editor-${nextEditorId++}`
    readonly domNode: HTMLDivElement
    readonly widgetsContainer: HTMLDivElement
    model: FakeModel | null = null
    selection: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number; isEmpty(): boolean } | null = null
    decorations: FakeDecoration[] = []
    widgets = new Map<string, FakeContentWidget>()
    visibleRanges = [{ startLineNumber: 1, endLineNumber: 40 }]
    scrollTop = 0
    private fixedHeight?: number
    get scrollHeight() { return this.fixedHeight ?? Math.max(800, (this.model?.getLineCount() ?? 0) * 19 + 20) }
    set scrollHeight(value: number) { this.fixedHeight = value }
    focused = false
    disposed = false
    lastOptions: Record<string, unknown> = {}
    private readonly scrollListeners = new Set<(event: FakeScrollEvent) => void>()
    private readonly layoutListeners = new Set<() => void>()
    private readonly modelListeners = new Set<() => void>()
    private readonly mouseDownListeners = new Set<(event: unknown) => void>()

    constructor(container: HTMLElement, options: Record<string, unknown>) {
      this.lastOptions = { ...options }
      this.domNode = container.ownerDocument.createElement('div')
      this.domNode.className = 'monaco-editor'
      this.widgetsContainer = container.ownerDocument.createElement('div')
      this.widgetsContainer.className = 'contentWidgets'
      this.domNode.appendChild(this.widgetsContainer)
      container.appendChild(this.domNode)
    }

    getId() { return this.id }
    getDomNode() { return this.domNode }
    getModel() { return this.model }
    setModel(model: FakeModel | null) {
      this.model = model
      this.selection = null
      this.scrollTop = 0
      for (const listener of this.modelListeners) listener()
    }
    getRawOptions() { return this.lastOptions }
    updateOptions(options: Record<string, unknown>) {
      const before = this.lastOptions.padding as { bottom: number } | undefined
      const after = options.padding as { bottom: number } | undefined
      if (before?.bottom !== undefined && after?.bottom !== undefined && before.bottom !== after.bottom) this.scrollHeight += after.bottom - before.bottom
      Object.assign(this.lastOptions, options)
    }
    layoutCalls = 0
    layoutWidgetCalls = 0
    viewportColumn = 96
    scrolledPos: { top: number; left: number; height: number } | null = { top: 0, left: 200, height: 19 }
    lineTops: Record<number, number> = {}
    layout() { this.layoutCalls++ }
    focus() { this.focused = true }
    getLayoutInfo() { return { height: 240, width: 800, contentLeft: 14, contentWidth: 786, verticalScrollbarWidth: 10, viewportColumn: this.viewportColumn } }
    getScrolledVisiblePosition() { return this.scrolledPos }
    getScrollTop() { return this.scrollTop }
    getTopForLineNumber(line: number) { return this.lineTops[line] ?? (line - 1) * 19 }
    getLineHeightForPosition() { return 19 }
    getScrollHeight() { return this.scrollHeight }
    setScrollTop(value: number) {
      if (value === this.scrollTop) return
      this.scrollTop = value
      this.notifyScroll(false)
    }
    getVisibleRanges() { return this.visibleRanges }
    getSelection() { return this.selection }
    setSelection(range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }) {
      this.selection = {
        ...range,
        isEmpty: () => range.startLineNumber === range.endLineNumber && range.startColumn === range.endColumn
      }
    }
    createContextKey() { return { set() {}, reset() {}, get() { return true } } }
    getContribution() { return { dispose() {} } }
    createDecorationsCollection(initial: FakeDecoration[] = []) {
      this.decorations = [...initial]
      return {
        set: (next: FakeDecoration[]) => { this.decorations = [...next] },
        clear: () => { this.decorations = [] }
      }
    }
    addContentWidget(widget: FakeContentWidget) {
      this.widgets.set(widget.getId(), widget)
      this.widgetsContainer.appendChild(widget.getDomNode())
    }
    layoutContentWidget(widget: FakeContentWidget) {
      this.layoutWidgetCalls++
      widget.getPosition()
    }
    removeContentWidget(widget: FakeContentWidget) {
      this.widgets.delete(widget.getId())
      widget.getDomNode().remove()
    }
    onDidChangeModel(listener: () => void) {
      this.modelListeners.add(listener)
      return { dispose: () => { this.modelListeners.delete(listener) } }
    }
    onDidScrollChange(listener: (event: FakeScrollEvent) => void) {
      this.scrollListeners.add(listener)
      return { dispose: () => { this.scrollListeners.delete(listener) } }
    }
    onDidLayoutChange(listener: () => void) {
      this.layoutListeners.add(listener)
      return { dispose: () => { this.layoutListeners.delete(listener) } }
    }
    onMouseDown(listener: (event: unknown) => void) {
      this.mouseDownListeners.add(listener)
      return { dispose: () => { this.mouseDownListeners.delete(listener) } }
    }
    emitLayout() {
      for (const listener of this.layoutListeners) listener()
    }
    emitScroll(startLine: number, endLine: number, scrollTop = 200) {
      this.visibleRanges = [{ startLineNumber: startLine, endLineNumber: endLine }]
      this.scrollTop = scrollTop
      this.notifyScroll(false)
    }
    notifyScroll(heightChanged: boolean) {
      for (const listener of this.scrollListeners) listener({ scrollTop: this.scrollTop, scrollHeight: this.scrollHeight, scrollTopChanged: !heightChanged, scrollHeightChanged: heightChanged })
    }
    emitDoubleClick(lineNumber: number, target?: EventTarget) {
      const browserEvent = new MouseEvent('mousedown', { button: 0, detail: 2, bubbles: true })
      if (target) Object.defineProperty(browserEvent, 'target', { value: target })
      for (const listener of this.mouseDownListeners) {
        listener({
          event: { leftButton: true, detail: 2, browserEvent },
          target: { position: { lineNumber, column: 1 } }
        })
      }
    }
    dispose() {
      this.disposed = true
      this.domNode.remove()
    }
  }

  function makeModel(initial: string): FakeModel {
    const model: FakeModel = {
      id: nextModelId++,
      value: initial,
      disposed: false,
      setValueCalls: 0,
      applyEditsCalls: 0,
      getValue() { return this.value },
      getValueLength() { return this.value.length },
      getLineCount() { return this.value === '' ? 1 : this.value.split('\n').length },
      getLineMaxColumn(lineNumber: number) {
        const lines = this.value.split('\n')
        return (lines[lineNumber - 1]?.length ?? 0) + 1
      },
      getFullModelRange() {
        const lines = this.value.split('\n')
        return { startLineNumber: 1, startColumn: 1, endLineNumber: lines.length, endColumn: (lines.at(-1)?.length ?? 0) + 1 }
      },
      getValueInRange(range) {
        const lines = this.value.split('\n')
        if (range.startLineNumber === range.endLineNumber) {
          return (lines[range.startLineNumber - 1] ?? '').slice(range.startColumn - 1, range.endColumn - 1)
        }
        const slice = lines.slice(range.startLineNumber - 1, range.endLineNumber)
        slice[0] = slice[0].slice(range.startColumn - 1)
        slice[slice.length - 1] = slice[slice.length - 1].slice(0, range.endColumn - 1)
        return slice.join('\n')
      },
      setValue(next: string) {
        this.value = next
        this.setValueCalls++
      },
      applyEdits(edits) {
        for (const edit of edits) this.value += edit.text
        this.applyEditsCalls++
        // Monaco can report a growing scroll height before the viewport moves to the new end.
        for (const editor of editors) if (editor.model === this) editor.notifyScroll(true)
      },
      isDisposed() { return this.disposed },
      dispose() { this.disposed = true }
    }
    models.push(model)
    return model
  }

  const monaco = {
    editor: {
      EditorOptions,
      create(container: HTMLElement, options: Record<string, unknown>) {
        const instance = new FakeEditor(container, options)
        editors.push(instance)
        return instance
      },
      createModel(value: string) {
        return makeModel(value)
      },
      registerCommand: vi.fn(() => ({ dispose: vi.fn() })),
      addKeybindingRules: vi.fn(() => ({ dispose: vi.fn() }))
    }
  }

  return { monaco, models, editors }
}

describe('messages-document builder and indexing', () => {
  it('builds line spans for 20,000 messages, normalizes CRLF, tracks error spans, and finds lines in O(log E)', () => {
    const entries: { entry: MessageEntry; originalIndex: number }[] = Array.from({ length: 20_000 }, (_, i) => ({
      originalIndex: i,
      entry: i === 5_000
        ? { text: 'Msg 8134, Level 16, State 1, Line 12\r\nDivide by zero error encountered.', kind: 'error', line: 12 }
        : i === 19_999
          ? { text: 'Messages were truncated by the display limit; later statistics or PRINT output may be omitted.', kind: 'info' }
          : { text: `Message ${i + 1}`, kind: 'print' }
    }))
    const doc = buildMessagesDocument(entries, ['', 'Completion time: 2026-12-06T00:00:00.0000000+00:00'])
    expect(doc.spans).toHaveLength(20_000)
    expect(doc.errorSpans).toHaveLength(1)
    expect(doc.firstErrorLine).toBe(5_001)
    expect(doc.lineCount).toBe(20_003) // 19,999 single-line + 1 two-line error + 2 tail lines
    expect(doc.text).not.toContain('\r')
    expect(findErrorSpanAtLine(doc.errorSpans, 5_001)?.line).toBe(12)
    expect(findErrorSpanAtLine(doc.errorSpans, 5_002)?.originalIndex).toBe(5_000)
    expect(findErrorSpanAtLine(doc.errorSpans, 5_003)).toBeUndefined()
    expect(doc.spans[19_999].isTruncationNotice).toBe(true)

    const visible = visibleErrorSpansWithLine(doc.errorSpans, [{ startLineNumber: 5_000, endLineNumber: 5_030 }])
    expect(visible.map(span => span.originalIndex)).toEqual([5_000])
    expect(visibleErrorSpansWithLine(doc.errorSpans, [{ startLineNumber: 1, endLineNumber: 40 }])).toEqual([])
  })

  it('finds the first error past the user\'s own cancel, which stays red', () => {
    const entries: MessageEntry[] = [{ text: 'The query was canceled.', kind: 'error', targetKey: 'east' }, { text: 'Msg 8134\nDivide by zero error encountered.', kind: 'error', targetKey: 'west' }]
    const items = entries.map((entry, originalIndex) => ({ entry, originalIndex })), builder = new MessagesDocumentBuilder()
    builder.append(items)
    for (const doc of [buildMessagesDocument(items, []), builder]) {
      expect(doc.firstErrorLine).toBe(2)
      expect(doc.errorSpans.map(span => span.startLine)).toEqual([1, 2])
    }
    expect(buildMessagesDocument(items.slice(0, 1), []).firstErrorLine).toBeUndefined()
  })

  it('tracks multi-server target prefix lengths for target label decoration', () => {
    const labels = new Map([['east', 'prod-east']])
    const doc = buildMessagesDocument(
      [{ originalIndex: 3, entry: { text: '(2 rows affected)', kind: 'info', targetKey: 'east' } }],
      [],
      labels
    )
    expect(doc.text).toBe('[prod-east] (2 rows affected)')
    expect(doc.spans[0].targetPrefixLength).toBe('[prod-east] '.length)
    expect(doc.spans[0].originalIndex).toBe(3)
  })
})

describe('Monaco MessagesView lifecycle, decorations, Go to line, selection, and BigQueryJobCard', () => {
  function setupMonacoWorkbench() {
    const f = workbenchFixture()
    cleanups.add(f.dispose)
    const fake = createFakeMonaco()
    const workbench = { ...f, monaco: fake.monaco } as unknown as Workbench
    return { f, fake, workbench }
  }

  it('renders large message logs in Monaco, applies red error decorations, supports incremental streaming appends, and virtualizes Go to line', async () => {
    const { f, fake, workbench } = setupMonacoWorkbench()
    document.documentElement.style.setProperty('--varia-errorForeground', 'rgb(220, 60, 60)')
    cleanups.add(() => document.documentElement.style.removeProperty('--varia-errorForeground'))
    const doc = f.documents.create('flood.sql', 'SELECT 1;\nSELECT 1/0;\nSELECT 2;', 'master')
    const execute = vi.spyOn(f.commands, 'execute').mockResolvedValue(true)
    const sourceLine = vi.spyOn(f.queries, 'sourceLine').mockImplementation((_tabId, _qid, line) => (line === 2 ? 2 : undefined))

    f.results.begin(doc.id, 'q-stream')
    // Stream batch 1 (3 messages including a located error on line 2).
    const initial: MessageEntry[] = [
      { text: 'Batch 1 started', kind: 'print' },
      { text: 'Msg 8134, Level 16, State 1, Line 2\nDivide by zero error encountered.', kind: 'error', line: 2 },
      { text: 'Off-screen filler', kind: 'info' }
    ]
    const tab1 = { ...f.results.getSnapshot()[doc.id], messages: initial }

    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: tab1 })
      }))
    })

    expect(fake.editors).toHaveLength(1)
    expect(fake.models).toHaveLength(1)
    const editor = fake.editors[0]
    const model = fake.models[0]
    expect(editor.lastOptions).toMatchObject({ readOnly: true, lineNumbers: 'off', wordWrap: 'on', contextmenu: false })
    // A sentence wraps at a space, never inside a price; Japanese still wraps after its punctuation.
    const { MonospaceLineBreaksComputerFactory } = await monacoInternal('viewModel/monospaceLineBreaksComputer.js')
    const wrapped = (text: string, column: number): string[] => {
      const { wordWrapBreakBeforeCharacters: before, wordWrapBreakAfterCharacters: after } = editor.lastOptions
      const computer = new MonospaceLineBreaksComputerFactory(before, after).createLineBreaksComputer(
        { getLineContent: () => text, getLineInjectedText: () => null }, { typicalFullwidthCharacterWidth: 2, typicalHalfwidthCharacterWidth: 1 }, 4, column, 0, 'normal', false, true)
      computer.addRequest(1, null)
      const ends: number[] = computer.finalize()[0]?.breakOffsets ?? [text.length]
      return ends.map((end, index) => text.slice(ends[index - 1] ?? 0, end))
    }
    expect(wrapped('estimates at $6.25 per TiB.', 17)).toEqual(['estimates at ', '$6.25 per TiB.'])
    expect(wrapped('dbo.a_very_long_name', 10)).toEqual(['dbo.a_very', '_long_name'])
    expect(wrapped('ｱｱｱ、ｱｱｱｱ', 6)[0]).toBe('ｱｱｱ、')
    expect(model.getValue()).toBe('Batch 1 started\nMsg 8134, Level 16, State 1, Line 2\nDivide by zero error encountered.\nOff-screen filler')

    // Red error decoration covers both lines of the error with gutter accent & overview ruler marker,
    // plus an after injected-text spacer so word-wrap reserves space for the Go to line widget without polluting copy.
    const errorDeco = editor.decorations.find(d => d.options.inlineClassName === 'messages-error-text')
    expect(errorDeco).toBeDefined()
    expect(errorDeco!.range).toMatchObject({ startLineNumber: 2, endLineNumber: 3 })
    expect(errorDeco!.options.linesDecorationsClassName).toBe('messages-error-gutter')
    expect(errorDeco!.options.overviewRuler?.position).toBe(4)
    // Short error lines (35 chars in a 96-col viewport) emit no after spacer so rendered DOM text stays exact.
    expect(editor.decorations.find(d => (d.options as { after?: { inlineClassName?: string } }).after?.inlineClassName === 'messages-link-spacer')).toBeUndefined()
    // Narrowing the viewport so the error line approaches the right edge injects the non-breaking-space wrap spacer dynamically.
    editor.viewportColumn = 44
    act(() => { editor.emitLayout() })
    const spacerDeco = editor.decorations.find(d => (d.options as { after?: { inlineClassName?: string } }).after?.inlineClassName === 'messages-link-spacer')
    expect(spacerDeco).toBeDefined()
    expect(spacerDeco!.range).toMatchObject({ startLineNumber: 2, endLineNumber: 2 })
    expect((spacerDeco!.options as { after?: { content?: string } }).after?.content).toMatch(/^ \u00A0+$/)
    editor.viewportColumn = 96
    act(() => { editor.emitLayout() })
    expect(editor.decorations.find(d => (d.options as { after?: { inlineClassName?: string } }).after?.inlineClassName === 'messages-link-spacer')).toBeUndefined()
    expect(editor.layoutWidgetCalls).toBeGreaterThan(0)
    const activeWidget = [...editor.widgets.values()][0]
    expect(activeWidget.getPosition()?.preference).toEqual([0])
    // When an error line ends near the right edge WITHOUT a wrapped blank visual line below it, getPosition stays inline (EXACT = 0) so it never floats over line N+1.
    editor.scrollTop = 0
    editor.scrolledPos = { top: 19, left: 760, height: 19 }
    editor.lineTops = { 2: 19, 3: 38 }
    expect(activeWidget.getPosition()?.preference).toEqual([0])
    expect(activeWidget.getDomNode().dataset.wrapped).toBeUndefined()
    // When Monaco actually wrapped the spacer onto a blank visual line inside line 2 (line 3 starts at 57, not 38), getPosition moves to BELOW = 2 cleanly.
    editor.lineTops = { 2: 19, 3: 57 }
    expect(activeWidget.getPosition()?.preference).toEqual([2])
    expect(activeWidget.getDomNode().dataset.wrapped).toBe('true')
    editor.scrolledPos = { top: 19, left: 200, height: 19 }
    expect(activeWidget.getPosition()?.preference).toEqual([0])
    expect(activeWidget.getDomNode().dataset.wrapped).toBeUndefined()

    // Go to line 2 button renders as an accessible portal widget and dispatches output.revealError cleanly.
    const linkBtn = host.querySelector<HTMLButtonElement>('button.monaco-message-source-link')!
    expect(linkBtn).not.toBeNull()
    expect(linkBtn.textContent).toContain('Go to line 2')
    expect(linkBtn.disabled).toBe(false)
    act(() => { linkBtn.click() })
    expect(execute).toHaveBeenCalledWith('output.revealError', { tabId: doc.id, message: { queryId: 'q-stream', index: 1, line: 2 } }, 'toolbar')

    // Double-click on error body line (line 3) also triggers messages.revealError -> output.revealError.
    execute.mockClear()
    act(() => { editor.emitDoubleClick(3) })
    expect(execute).toHaveBeenCalledWith('output.revealError', { tabId: doc.id, message: { queryId: 'q-stream', index: 1, line: 2 } }, 'toolbar')

    // Streaming batch 2 (2,000 more lines) uses incremental applyEdits instead of rewriting the whole model via setValue.
    const batch2: MessageEntry[] = [
      ...initial,
      ...Array.from({ length: 2_000 }, (_, i) => ({ text: `Streamed ${i + 1}`, kind: 'print' as const }))
    ]
    const tab2 = { ...tab1, messages: batch2 }
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: tab2 })
      }))
    })
    expect(fake.models).toHaveLength(1)
    expect(model.applyEditsCalls).toBe(1)
    expect(model.setValueCalls).toBe(0)
    expect(model.getLineCount()).toBe(2_004)

    // Scrolling past line 100 virtualizes away the line-2 Go to line content widget.
    act(() => { editor.emitScroll(100, 140) })
    expect(editor.widgets.size).toBe(0)
    expect(host.querySelector('button.monaco-message-source-link')).toBeNull()

    // Scrolling back to line 1 brings the widget back; editing the query disables it live.
    act(() => { editor.emitScroll(1, 40) })
    expect(editor.widgets.size).toBe(1)
    sourceLine.mockReturnValue(undefined)
    act(() => {
      f.documents.getModel(doc.id)!.applyEdits([{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, text: '-- edit\n' }])
    })
    expect(host.querySelector<HTMLButtonElement>('button.monaco-message-source-link')!.disabled).toBe(true)

    // Last-line error: Monaco's scrollHeight includes padding.bottom (10px full), so non-wrapped last line stays EXACT while wrapped last line moves BELOW.
    const lastLineTab = {
      ...f.results.getSnapshot()[doc.id],
      messages: [{ text: 'Final line error on line 2', kind: 'error' as const, line: 2 }]
    }
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: lastLineTab })
      }))
    })
    const lastWidget = [...editor.widgets.values()][0]
    editor.scrollTop = 0
    editor.scrolledPos = { top: 10, left: 760, height: 19 }
    editor.scrollHeight = 10 + 19 + 10 // top padding + 1 line + 10px bottom padding (no wrapped line)
    expect(lastWidget.getPosition()?.preference).toEqual([0])
    editor.scrollHeight = 10 + 19 + 19 + 10 // top padding + 2 visual lines + 10px bottom padding (wrapped spacer line)
    expect(lastWidget.getPosition()?.preference).toEqual([2])
  })

  it('keeps the completion time out of an error or notice that was the last message', () => {
    const { f, fake, workbench } = setupMonacoWorkbench()
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    cleanups.add(() => act(() => root.unmount()))
    const last: [string, string, MessageEntry][] = [
      ['error', 'messages-error-text', { text: 'Msg 8134, Level 16, State 1, Line 1\nDivide by zero error encountered.', kind: 'error', line: 1 }],
      ['notice', 'messages-notice-text', { text: 'Messages were truncated by the display limit; later statistics or PRINT output may be omitted.', kind: 'info' }]
    ]
    for (const [name, className, entry] of last) {
      const doc = f.documents.create(`${name}.sql`, 'SELECT 1/0;', 'master')
      f.results.begin(doc.id, name)
      const render = () => act(() => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(MessagesView, { tabId: doc.id, tab: f.results.getSnapshot()[doc.id] }) })))
      act(() => f.resultClient.emit(name, { type: 'messages', messages: [{ text: 'Before', kind: 'print' }, entry] }))
      render()
      const editor = fake.editors.at(-1)!, running = editor.model!.getValue()
      const decoration = editor.decorations.find(item => item.options.inlineClassName === className)!
      act(() => { void f.results.finish(doc.id, name, { summary: summaryOf([], { status: 'completedWithErrors', messages: [{ text: 'Before', kind: 'print' }, entry] }) }) })
      render()
      const finished = editor.model!.getValue()
      expect(finished.startsWith(running)).toBe(true)
      expect(finished.slice(running.length)).toContain('Completion time')
      // Monaco's own decoration tree, as adding text at a decoration's end can make it grow.
      const start = running.split('\n').slice(0, decoration.range.startLineNumber - 1).join('\n').length + 1
      const node = new IntervalNode('drawn', start, running.length), tree = new IntervalTree()
      node.setOptions(ModelDecorationOptions.createDynamic({ description: 'messages', ...decoration.options }))
      tree.insert(node)
      tree.acceptReplace(running.length, 0, finished.length - running.length, false)
      tree.resolveNode(node, 1)
      expect(finished.slice(node.start, node.end)).toBe(entry.text)
    }
  })

  it('wires Ctrl+A (output.selectAll), context-menu selectedText, and messagesFocus excluding Find widget', () => {
    const { f, fake, workbench } = setupMonacoWorkbench()
    const doc = f.documents.create('select.sql', 'SELECT 1', 'master')
    f.results.begin(doc.id, 'q-sel')
    void f.results.finish(doc.id, 'q-sel', {
      summary: summaryOf([], { status: 'completed', messages: [{ text: 'Line one', kind: 'print' }, { text: 'Line two', kind: 'print' }] })
    })

    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: f.results.getSnapshot()[doc.id] })
      }))
    })

    const logEl = host.querySelector<HTMLElement>('[data-output-view="messages"]')!
    const controller = messagesEditorOf(logEl)!
    expect(controller).toBeDefined()
    expect(controller.hasText()).toBe(true)
    expect(controller.selectedText()).toBe('')

    // Select All selects the full Monaco model range and focuses Monaco.
    controller.selectAll()
    expect(fake.editors[0].focused).toBe(true)
    expect(controller.selectedText()).toContain('Line one\nLine two')
    expect(controller.selectedText()).toContain('Completion time:')
    expect(outputTarget(fake.editors[0].domNode)?.selectedText).toBe(controller.selectedText())

    // messagesFocus is true inside Messages and false inside Monaco's Find widget so Ctrl+A selects the Find input.
    const findWidget = document.createElement('div')
    findWidget.className = 'find-widget'
    const findInput = document.createElement('textarea')
    findWidget.appendChild(findInput)
    logEl.appendChild(findWidget)
    expect(focusFacts(fake.editors[0].domNode, undefined).messagesFocus).toBe(true)
    expect(focusFacts(findInput, undefined).messagesFocus).toBe(false)
  })

  function messageViews() {
    const { f, fake, workbench } = setupMonacoWorkbench()
    const tabId = f.documents.create('messages.sql', 'SELECT 1', 'master').id
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })
    const render = (surface: 'full' | 'strip' | 'hidden' = 'full', id = tabId) => {
      const strip = surface === 'strip'
      act(() => {
        root.render(createElement(WorkbenchProvider, {
          workbench,
          children: createElement(MessagesView, { key: strip ? 'strip' : 'full', tabId: id, tab: f.results.getSnapshot()[id], firstError: strip, visible: surface !== 'hidden' })
        }))
      })
      return fake.editors.at(-1)!
    }
    const lines: MessageEntry[] = Array.from({ length: 60 }, (_, i) => ({ text: `Line ${i + 1}`, kind: 'print' }))
    return { f, tabId, render, lines, host }
  }

  it('leaves a log read while its run ends at the end, and shows the first error to a reader who comes after', () => {
    for (const watched of [true, false]) {
      const { f, tabId, render, lines } = messageViews()
      f.results.begin(tabId, 'live')
      const messages: MessageEntry[] = [{ text: 'Line 0', kind: 'print' }, { text: 'Msg 1, Level 16', kind: 'error' }, ...lines]
      f.resultClient.emit('live', { type: 'messages', messages })
      const end = (editor: ReturnType<typeof render>) => editor.getScrollHeight() - editor.getLayoutInfo().height
      const reading = render()
      expect(reading.getScrollTop()).toBe(end(reading))
      if (!watched) render('hidden')
      f.results.finish(tabId, 'live', { summary: summaryOf([], { status: 'completedWithErrors', messages }) })
      const ended = render()
      expect(ended.getScrollTop(), String(watched)).toBe(watched ? end(ended) : 19)
      // Neither jumps when the log is shown again.
      ended.emitScroll(11, 23, 195)
      render('hidden')
      expect(render().getScrollTop()).toBe(195)
    }
  })

  it.each([[6, 0], [47, 42]])('reveals a strip error at a whole visual line with only %i pixels to scroll', (limit, expected) => {
    const { f, tabId, render, lines } = messageViews()
    f.results.begin(tabId, 'short')
    const strip = render('strip')
    strip.scrollHeight = strip.getLayoutInfo().height + limit
    // The strip starts with 4px padding, then 19px lines. The first message can wrap.
    strip.lineTops = { 1: 4, 2: 61 }
    f.resultClient.emit('short', { type: 'messages', messages: [lines[0]!, { text: 'Failure', kind: 'error' }] })
    expect(render('strip').getScrollTop()).toBe(expected)
  })

  it('reopens a following strip on a whole line after the user cancels', () => {
    const { f, tabId, render, lines } = messageViews()
    f.results.begin(tabId, 'cancel')
    f.resultClient.emit('cancel', { type: 'messages', messages: lines })
    const running = render('strip')
    expect(running.getScrollTop()).toBe(running.getScrollHeight() - running.getLayoutInfo().height)
    render('hidden')
    void f.results.finish(tabId, 'cancel', { summary: summaryOf([descriptor(1)], { status: 'cancelled', messages: [...lines, { text: 'The query was canceled.', kind: 'error' }] }) })
    const reopened = render('strip')
    const limit = reopened.getScrollHeight() - reopened.getLayoutInfo().height
    expect(reopened.getScrollTop()).toBe(Math.floor(limit / 19) * 19)
  })

  it('keeps a cancellation in view when the strip is shorter than one line', () => {
    const { f, tabId, render, lines } = messageViews()
    f.results.begin(tabId, 'cancel')
    const strip = render('strip')
    const layout = strip.getLayoutInfo()
    strip.getLayoutInfo = () => ({ ...layout, height: 44 })
    strip.getLineHeightForPosition = () => 48
    strip.lineTops = { 1: 4, 4: 148 }
    strip.scrollHeight = 4 + 4 * 48 + 6
    const messages = [...lines.slice(0, 3), { text: 'The query was canceled.', kind: 'error' as const }]
    void f.results.finish(tabId, 'cancel', { summary: summaryOf([descriptor(1)], { status: 'cancelled', messages }) })
    expect(render('strip').getScrollTop()).toBe(148)
  })

  it('keeps the last error visible as a running strip grows and shrinks until the reader scrolls', () => {
    const { f, tabId, render, lines } = messageViews()
    f.results.begin(tabId, 'short')
    let strip = render('strip')
    const layout = strip.getLayoutInfo()
    strip.getLayoutInfo = () => ({ ...layout, height: 72 })
    strip.lineTops = { 1: 4, 4: 61 }
    strip.scrollHeight = 4 + 4 * 19 + 6
    f.resultClient.emit('short', { type: 'messages', messages: [...lines.slice(0, 3), { text: 'Failure', kind: 'error' }] })
    const top = render('strip').getScrollTop()
    expect(top).toBe(23)
    expect(top + 72).toBeGreaterThanOrEqual(61 + 19)
    expect(top + 72).toBeLessThanOrEqual(strip.getScrollHeight())
    const resize = (height: number) => act(() => {
      strip.getLayoutInfo = () => ({ ...layout, height })
      // Monaco clamps the old position to the new end as the viewport grows.
      strip.setScrollTop(Math.min(strip.getScrollTop(), Math.max(0, strip.getScrollHeight() - height)))
      strip.emitLayout()
    })
    resize(88)
    expect(strip.getScrollTop()).toBe(0)
    resize(72)
    expect(strip.getScrollTop()).toBe(23)
    render('hidden')
    strip = render('strip')
    strip.lineTops = { 1: 4, 4: 61 }
    strip.scrollHeight = 4 + 4 * 19 + (strip.lastOptions.padding as { bottom: number }).bottom
    resize(88)
    expect(strip.getScrollTop()).toBe(0)
    resize(72)
    expect(strip.getScrollTop()).toBe(23)
    strip.emitScroll(1, 4, 5)
    resize(88)
    expect(strip.getScrollTop()).toBe(5)
  })

  it('keeps enough room for a manual scroll back to the last whole line after reopening', () => {
    const { f, tabId, render, lines } = messageViews()
    f.results.begin(tabId, 'read')
    f.resultClient.emit('read', { type: 'messages', messages: [...lines, { text: 'Failure', kind: 'error' }] })
    const strip = render('strip')
    const top = strip.getScrollTop()
    strip.emitScroll(1, 13, 0)
    strip.emitScroll(51, 61, top)
    render('hidden')
    const reopened = render('strip')
    // A real editor would clamp the restored offset if the extra padding were missing.
    expect(reopened.getScrollTop()).toBe(top)
    expect(top + reopened.getLayoutInfo().height).toBeLessThanOrEqual(reopened.getScrollHeight())
  })

  it('keeps a paused reader and selection through hidden appends, then follows new output after scrolling back to the end', () => {
    const { f, tabId, render, lines } = messageViews()
    f.results.begin(tabId, 'live')
    const append = (messages: MessageEntry[]) => f.resultClient.emit('live', { type: 'messages', messages })
    append(lines)
    const original = render()
    const originalModel = original.getModel()!
    original.emitScroll(11, 23, 195)
    original.setSelection({ startLineNumber: 12, startColumn: 6, endLineNumber: 12, endColumn: 8 })
    render('hidden')
    expect(original.disposed).toBe(true)
    expect(originalModel.disposed).toBe(true)
    append([{ text: 'Hidden output', kind: 'print' }])
    const restored = render()
    expect(restored.getModel()!.getValue()).toContain('Hidden output')
    expect(restored.getScrollTop()).toBe(195)
    expect(outputTarget(restored.domNode)?.selectedText).toBe('12')
    append([{ text: 'Visible output', kind: 'print' }])
    expect(render().getModel()!.getValue()).toContain('Visible output')
    expect(restored.getScrollTop()).toBe(195)

    const end = restored.getScrollHeight() - restored.getLayoutInfo().height
    restored.emitScroll(50, 62, end)
    render('hidden')
    append([{ text: 'Newest output', kind: 'print' }])
    const following = render()
    expect(following.getScrollTop()).toBeGreaterThan(end)
    expect(following.getScrollTop()).toBe(following.getScrollHeight() - following.getLayoutInfo().height)
    append([{ text: 'Still following', kind: 'print' }])
    expect(render().getModel()!.getValue()).toContain('Still following')
    expect(following.getScrollTop()).toBe(following.getScrollHeight() - following.getLayoutInfo().height)
  })

  it('keeps scroll and selection scoped to each tab when one mounted editor switches models', () => {
    const { f, tabId, render, lines } = messageViews()
    const other = f.documents.create('other.sql', 'SELECT 2', 'master').id
    for (const id of [tabId, other]) {
      const queryId = `query-${id}`
      f.results.begin(id, queryId)
      void f.results.finish(id, queryId, { summary: summaryOf([], { messages: lines }) })
    }
    const first = render()
    first.emitScroll(11, 23, 195)
    first.setSelection({ startLineNumber: 12, startColumn: 6, endLineNumber: 12, endColumn: 8 })
    const second = render('full', other)
    expect(second.getScrollTop()).toBe(0)
    expect(outputTarget(second.domNode)?.selectedText).toBe('')
    second.emitScroll(21, 33, 385)
    const back = render()
    expect(back.getScrollTop()).toBe(195)
    expect(outputTarget(back.domNode)?.selectedText).toBe('12')
    expect(render('full', other).getScrollTop()).toBe(385)
  })

  it('rebinds Monaco with its position and selection when the log moves to a popout and docks back while hidden', () => {
    const { f, tabId, render, lines, host } = messageViews()
    f.results.begin(tabId, 'move')
    f.resultClient.emit('move', { type: 'messages', messages: lines })
    const original = render()
    original.emitScroll(11, 23, 195)
    original.setSelection({ startLineNumber: 12, startColumn: 6, endLineNumber: 12, endColumn: 8 })
    const originalHost = original.domNode.parentElement!
    const popout = document.implementation.createHTMLDocument('Popout')
    act(() => { popout.body.append(host); windows.adopted() })
    expect(original.disposed).toBe(true)
    const child = render()
    const childHost = child.domNode.parentElement!
    expect(childHost).not.toBe(originalHost)
    expect(child.domNode.ownerDocument).toBe(popout)
    expect(child.getScrollTop()).toBe(195)
    expect(outputTarget(child.domNode)?.selectedText).toBe('12')

    child.emitScroll(21, 33, 385)
    child.setSelection({ startLineNumber: 22, startColumn: 6, endLineNumber: 22, endColumn: 8 })
    render('hidden')
    expect(child.disposed).toBe(true)
    act(() => { document.body.append(host); windows.adopted() })
    const docked = render()
    expect(docked.domNode.parentElement).not.toBe(childHost)
    expect(docked.domNode.ownerDocument).toBe(document)
    expect(docked.getScrollTop()).toBe(385)
    expect(outputTarget(docked.domNode)?.selectedText).toBe('22')

    // A rapid round trip can end in the same document before React commits either adoption.
    act(() => {
      popout.body.append(host)
      windows.adopted()
      document.body.append(host)
      windows.adopted()
    })
    const returned = render()
    expect(host.contains(returned.domNode)).toBe(true)
    expect(outputTarget(returned.domNode)?.selectedText).toBe('22')
  })

  it('binds the editor to the current log across single and Multi-Server tabs and clears position between identical filtered logs', () => {
    const { f, tabId, render, lines, host } = messageViews()
    f.results.addMessage(tabId, 'Single server')
    render()
    const multi = f.documents.create('multi.sql', 'SELECT 3', 'master').id
    const targets = ['East', 'West'].map(label => ({ label, targetKey: label, connectionId: label, provider: 'sqlserver' as const }))
    f.results.begin(multi, 'multi', undefined, { multi: { mode: 'fireAndForget', targets } })
    const messages = targets.flatMap(({ targetKey }) => lines.map(line => ({ ...line, targetKey })))
    void f.results.finish(multi, 'multi', { multiSummary: {
      ...summaryOf([], { messages }), mode: 'fireAndForget', status: 'completed',
      targets: targets.map(target => ({ ...target, status: 'succeeded', batchesCompleted: 1, batchesTotal: 1, rowsAffected: 0, elapsedMs: 1, resultSetIds: [] }))
    } })
    const pill = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('.messages-filter-pill')].find(button => button.textContent === label)!
    expect(outputTarget(render('full', multi).domNode)?.tabId).toBe(multi)
    act(() => pill('East').click())
    const east = render('full', multi)
    const text = east.getModel()!.getValue()
    east.emitScroll(11, 23, 195)
    east.setSelection({ startLineNumber: 12, startColumn: 6, endLineNumber: 12, endColumn: 8 })
    expect(outputTarget(east.domNode)?.selectedText).toBe('12')
    expect(outputTarget(render().domNode)?.tabId).toBe(tabId)
    const back = render('full', multi)
    expect(pill('East').getAttribute('aria-pressed')).toBe('true')
    expect(back.getScrollTop()).toBe(195)
    expect(outputTarget(back.domNode)?.selectedText).toBe('12')
    act(() => pill('West').click())
    const west = render('full', multi)
    expect(pill('West').getAttribute('aria-pressed')).toBe('true')
    expect(west.getModel()!.getValue()).toBe(text)
    expect(west.getScrollTop()).toBe(0)
    expect(outputTarget(west.domNode)?.selectedText).toBe('')
  })

  it('restores independent full and strip positions on remount, reveals the first error once per run and preserves Messages on Close Results', () => {
    const { f, tabId, render, lines } = messageViews()
    // The user's own cancel before it is red too, but is not the error the strip points out.
    lines[4] = { text: 'The query was canceled.', kind: 'error' }
    lines[29] = { text: 'Failure', kind: 'error' }
    const finish = (queryId: string) => {
      f.results.begin(tabId, queryId)
      void f.results.finish(tabId, queryId, { summary: summaryOf([descriptor(1)], { status: 'completedWithErrors', messages: lines }) })
    }
    finish('first')
    const full = render()
    // UI-138: the first visit to a finished run with errors jumps to the first error once, then preserves scroll on return.
    expect(full.getScrollTop()).toBe(29 * 19)
    full.emitScroll(6, 18, 100)
    full.setSelection({ startLineNumber: 10, startColumn: 1, endLineNumber: 10, endColumn: 8 })
    const strip = render('strip')
    expect(full.disposed).toBe(true)
    // The error's heading (line 30) is the strip's first line, so the text under it is in view as well.
    expect(strip.getScrollTop()).toBe(29 * 19)
    expect(outputTarget(strip.domNode)?.selectedText).toBe('')
    strip.emitScroll(39, 51, 730)
    strip.setSelection({ startLineNumber: 44, startColumn: 1, endLineNumber: 44, endColumn: 8 })
    const back = render()
    expect(back.getScrollTop()).toBe(100)
    expect(outputTarget(back.domNode)?.selectedText).toBe('Line 10')
    const reopened = render('strip')
    expect(reopened.getScrollTop()).toBe(730)
    expect(outputTarget(reopened.domNode)?.selectedText).toBe('Line 44')

    f.results.closeResults(tabId)
    expect(f.results.getSnapshot()[tabId].status).toBe('closed')
    const closed = render()
    expect(closed.getScrollTop()).toBe(100)
    expect(outputTarget(closed.domNode)?.selectedText).toBe('Line 10')
    finish('replacement')
    const fresh = render()
    expect(fresh.getScrollTop()).toBe(29 * 19)
    expect(outputTarget(fresh.domNode)?.selectedText).toBe('')
    expect(render('strip').getScrollTop()).toBe(29 * 19)
  })

  it('disposes Monaco models cleanly on hide (Close Results / pane switch), re-execute, tab switch, and unmount', () => {
    const { f, fake, workbench } = setupMonacoWorkbench()
    const doc1 = f.documents.create('first.sql', 'SELECT 1', 'master')
    const doc2 = f.documents.create('second.sql', 'SELECT 2', 'master')
    f.results.begin(doc1.id, 'q1')
    void f.results.finish(doc1.id, 'q1', { summary: summaryOf([], { messages: [{ text: 'Run 1', kind: 'print' }] }) })

    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    const render = (tabId: string, visible = true) => act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId, tab: f.results.getSnapshot()[tabId], visible })
      }))
    })

    render(doc1.id, true)
    expect(fake.models).toHaveLength(1)
    expect(fake.models[0].disposed).toBe(false)

    // Re-execute disposes the previous run's model and creates a fresh one.
    f.results.begin(doc1.id, 'q2')
    void f.results.finish(doc1.id, 'q2', { summary: summaryOf([], { messages: [{ text: 'Run 2', kind: 'print' }] }) })
    render(doc1.id, true)
    expect(fake.models).toHaveLength(2)
    expect(fake.models[0].disposed).toBe(true)
    expect(fake.models[1].disposed).toBe(false)
    expect(fake.models[1].getValue()).toContain('Run 2')

    // Hide (e.g., Close Results switching back to Results pane) disposes both the model and the editor immediately.
    render(doc1.id, false)
    expect(fake.models[1].disposed).toBe(true)
    expect(fake.editors[0].disposed).toBe(true)

    // Showing Messages again lazily recreates a fresh editor and model.
    render(doc1.id, true)
    expect(fake.editors).toHaveLength(2)
    expect(fake.models).toHaveLength(3)
    expect(fake.models[2].disposed).toBe(false)

    // Switching tabs disposes the previous tab's model.
    f.results.begin(doc2.id, 'q3')
    void f.results.finish(doc2.id, 'q3', { summary: summaryOf([], { messages: [{ text: 'Tab 2', kind: 'print' }] }) })
    render(doc2.id, true)
    expect(fake.models[2].disposed).toBe(true)
    expect(fake.models[3].disposed).toBe(false)

    // Unmount (tab close) disposes both the active model and the Monaco editor instance.
    act(() => { root.unmount() })
    host.remove()
    expect(fake.models[3].disposed).toBe(true)
    expect(fake.editors[1].disposed).toBe(true)
  })

  it('docks BigQueryJobCard cleanly alongside the Monaco editor in full Messages and compact MessagesStrip', () => {
    const { f, fake, workbench } = setupMonacoWorkbench()
    const bqJob: BigQueryJobSummary = {
      project: 'analytics-prod',
      jobId: 'bquxjob_monaco_001',
      location: 'US',
      bytesProcessed: 12_582_912,
      slotMs: 4_200,
      destination: { project: 'analytics-prod', dataset: '_anon_temp', table: 'anon_result_99', temporary: true }
    }
    const doc = f.documents.create('bq.sql', 'SELECT 1', 'analytics')
    f.results.begin(doc.id, 'q-bq')
    void f.results.finish(doc.id, 'q-bq', {
      summary: {
        ...summaryOf([], { status: 'completed', messages: [{ text: '(42 rows affected)', kind: 'info' }] }),
        job: bqJob
      }
    })

    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })

    // Full Messages tab: Monaco editor host + bottom-docked BigQueryJobCard.
    const full = (visible: boolean) => act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: f.results.getSnapshot()[doc.id], visible })
      }))
    })
    full(true)
    const log = host.querySelector<HTMLElement>('[data-output-view="messages"]')!
    expect(log.getAttribute('data-has-jobs')).toBe('true')
    expect(log.querySelector('[data-messages-editor]')).not.toBeNull()
    const dock = log.querySelector<HTMLElement>('.messages-job-dock')!
    expect(dock).not.toBeNull()
    expect(dock.hasAttribute('data-compact')).toBe(false)
    expect(dock.querySelector('[data-bq-job-card]')).not.toBeNull()
    expect(fake.models[0].getValue()).toContain('(42 rows affected)')
    expect(fake.models[0].getValue()).not.toContain('bquxjob_monaco_001')

    // Compact MessagesStrip (`firstError: true`): compact dock with inline job summary lines.
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: f.results.getSnapshot()[doc.id], firstError: true })
      }))
    })
    const compactDock = log.querySelector<HTMLElement>('.messages-job-dock')!
    expect(compactDock.hasAttribute('data-compact')).toBe(true)
    expect(compactDock.textContent).toContain('Job ID: analytics-prod:US.bquxjob_monaco_001')

    // Focus inside .messages-job-dock stays within messagesFocus (so Ctrl+A runs output.selectAll instead of selecting the entire Electron window),
    // while right-click outputTarget inside the dock reads DOM selection AND MenuTargetService.targetFor does not steal focus to Monaco.
    const dockTextEl = compactDock.querySelector('pre.msg')!
    expect(focusFacts(dockTextEl, undefined).messagesFocus).toBe(true)
    const targetService = new MenuTargetService()
    const dockTextHit = targetService.targetFor(dockTextEl)
    expect(dockTextHit?.target.kind).toBe('output')
    expect(dockTextHit?.onFocus).toBeUndefined()
    expect(dockTextHit?.focus).toBeUndefined()
    const dockBtn = compactDock.querySelector<HTMLButtonElement>('button')!
    const dockBtnHit = targetService.targetFor(dockBtn)
    expect(dockBtnHit?.focus).toBe(dockBtn)
    const editorHit = targetService.targetFor(fake.editors[0].domNode)
    expect(editorHit?.onFocus).toBeTypeOf('function')
    const controller = messagesEditorOf(log)!
    controller.selectAll()
    expect(controller.selectedText()).toContain('(42 rows affected)')
    const range = document.createRange()
    range.selectNodeContents(dockTextEl)
    const domSel = document.getSelection()!
    domSel.removeAllRanges()
    domSel.addRange(range)
    expect(outputTarget(dockTextEl)?.selectedText).toContain('Job ID: analytics-prod:US.bquxjob_monaco_001')
    expect(outputTarget(fake.editors[0].domNode)?.selectedText).toContain('(42 rows affected)')
    domSel.removeAllRanges()

    // Restore the full dock, but a pointer captured before hiding cannot keep resizing it.
    full(true)
    const splitter = dock.querySelector<HTMLElement>('.messages-job-dock-splitter')!
    act(() => { splitter.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })) })
    const height = dock.style.height
    expect(height).not.toBe('')
    splitter.setPointerCapture = vi.fn()
    const drag = (type: string, clientY: number) => act(() => {
      splitter.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientY }), { pointerId: 9 }))
    })
    drag('pointerdown', 300)
    expect(splitter.setPointerCapture).toHaveBeenCalledWith(9)
    full(false)
    full(true)
    drag('pointermove', 100)
    expect(dock.style.height).toBe(height)
  })

  it('falls back to setValue (not applyEdits) when multi-server targetLabels disambiguate mid-run with identical entry references', () => {
    const { f, fake, workbench } = setupMonacoWorkbench()
    const doc = f.documents.create('multi-label.sql', 'SELECT 1', 'master')
    const entry1: MessageEntry = { text: 'Row batch 1', kind: 'print', targetKey: 'srv-a' }
    const entry2: MessageEntry = { text: 'Row batch 2', kind: 'print', targetKey: 'srv-a' }
    f.results.begin(doc.id, 'q-multi', undefined, {
      multi: { mode: 'fireAndForget', targets: [{ targetKey: 'srv-a', connectionId: 'c1', provider: 'sqlserver', label: 'Server' }] }
    })
    const baseTab = f.results.getSnapshot()[doc.id]
    const tabStep1 = {
      ...baseTab,
      messages: [entry1],
      multi: { ...baseTab.multi!, targets: [{ ...baseTab.multi!.targets[0], label: 'Server' }] }
    }
    const tabStep2 = {
      ...baseTab,
      messages: [entry1, entry2],
      // Same entry1 object reference, but label disambiguated mid-run: prefix changed!
      multi: { ...baseTab.multi!, targets: [{ ...baseTab.multi!.targets[0], label: 'Server (prod)' }] }
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: tabStep1 })
      }))
    })
    expect(fake.models[0].getValue()).toBe('[Server] Row batch 1')

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: tabStep2 })
      }))
    })
    expect(fake.models[0].applyEditsCalls).toBe(0)
    expect(fake.models[0].setValueCalls).toBe(1)
    expect(fake.models[0].getValue()).toBe('[Server (prod)] Row batch 1\n[Server (prod)] Row batch 2')
  })

  it('forwards pane visibility to MessagesStrip in OutputPane so hiding Results disposes its Monaco editor and model', () => {
    const { f, fake, workbench } = setupMonacoWorkbench()
    const doc = f.documents.create('strip-vis.sql', 'SELECT 1', 'master')
    f.results.begin(doc.id, 'q-strip')
    void f.results.finish(doc.id, 'q-strip', {
      summary: summaryOf([], { status: 'completedWithErrors', messages: [{ text: 'Msg 50000, Level 16, State 1, Line 1\nStrip error.', kind: 'error', line: 1 }] })
    })
    // Ensure Results view has a closed/discarded or multi summary surface and strip is explicitly open.
    f.results.setStrip(doc.id, true)
    const tabWithResults = { ...f.results.getSnapshot()[doc.id], emptied: true as const, strip: true, stripChosen: true }
    vi.spyOn(f.results, 'getSnapshot').mockReturnValue({ [doc.id]: tabWithResults })

    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })

    const emptyRetained = { entries: [] }
    const emptyQueryPlans = {}
    const unmount = f.output.mount(doc.id, document)
    cleanups.add(unmount)
    f.output.show(doc.id, 'results')
    const paneWorkbench = {
      ...workbench,
      retainedPlans: { subscribe: () => () => {}, getSnapshot: () => emptyRetained },
      queryPlans: { subscribe: () => () => {}, getSnapshot: () => emptyQueryPlans }
    } as unknown as Workbench
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: paneWorkbench,
        children: createElement(OutputPane, { tabId: doc.id, name: doc.name, axis: 'below', cross: false, activate: vi.fn() })
      }))
    })
    expect(fake.editors).toHaveLength(1)
    expect(fake.models).toHaveLength(1)
    expect(fake.editors[0].disposed).toBe(false)
    expect(fake.models[0].disposed).toBe(false)

    // Moving the query off screen disposes the strip's Monaco editor and model immediately.
    act(() => unmount())
    expect(fake.editors[0].disposed).toBe(true)
    expect(fake.models[0].disposed).toBe(true)
  })

  it('handles legacy string/missing-text message entries safely and opens completed runs at top while tail-following running queries', () => {
    const doc = buildMessagesDocument(
      [
        { originalIndex: 0, entry: 'Legacy string entry' as unknown as MessageEntry },
        { originalIndex: 1, entry: { text: undefined as unknown as string, kind: 'info' } }
      ],
      []
    )
    expect(doc.text).toBe('Legacy string entry\n')
    expect(doc.lineCount).toBe(2)

    const { f, fake, workbench } = setupMonacoWorkbench()
    const tabDoc = f.documents.create('scroll.sql', 'SELECT 1', 'master')
    f.results.begin(tabDoc.id, 'q-done')
    void f.results.finish(tabDoc.id, 'q-done', {
      summary: summaryOf([], { status: 'completed', messages: Array.from({ length: 40 }, (_, i) => ({ text: `Done line ${i + 1}`, kind: 'info' })) })
    })
    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })

    // Opening an already-completed run keeps scrollTop at 0 so line 1 stays visible in short viewports.
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: tabDoc.id, tab: f.results.getSnapshot()[tabDoc.id] })
      }))
    })
    expect(fake.editors[0].scrollTop).toBe(0)

    // Starting a running/streaming query tail-follows new messages to the bottom.
    f.results.begin(tabDoc.id, 'q-live')
    const liveTab = {
      ...f.results.getSnapshot()[tabDoc.id],
      messages: Array.from({ length: 40 }, (_, i) => ({ text: `Stream line ${i + 1}`, kind: 'print' as const }))
    }
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: tabDoc.id, tab: liveTab })
      }))
    })
    expect(fake.editors[0].scrollTop).toBeGreaterThan(0)
  })

  it('supports heavy BigQuery scripts with 14 child jobs: dock collapse, child-table toggle, Job details, and Monaco re-layout', () => {
    const { f, fake, workbench } = setupMonacoWorkbench()
    const childTables = Array.from({ length: 14 }, (_, i) => ({
      resultIndex: i + 1,
      name: `Statement ${i + 1} Rollup`,
      jobId: `child_job_${i + 1}`,
      location: 'US',
      rows: 1000 + i * 500,
      bytesProcessed: 100 * 1024 * 1024,
      destination: { project: 'bq-analytics-us', dataset: '_anon_script', table: `anon_child_${i + 1}`, temporary: true }
    }))
    const heavyJob: BigQueryJobSummary = {
      project: 'bq-analytics-us',
      jobId: 'bquxjob_heavy_script_01',
      location: 'US',
      statementType: 'SCRIPT',
      bytesProcessed: 14 * 1024 ** 3,
      slotMs: 184_000,
      childTables
    }
    const doc = f.documents.create('heavy-script.sql', 'SELECT 1', 'revenue_prod')
    f.results.begin(doc.id, 'q-heavy')
    void f.results.finish(doc.id, 'q-heavy', {
      summary: {
        ...summaryOf([], {
          status: 'completed',
          messages: Array.from({ length: 30 }, (_, i) => ({ text: `Script step ${i + 1} completed`, kind: 'info' as const }))
        }),
        job: heavyJob
      }
    })

    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: f.results.getSnapshot()[doc.id] })
      }))
    })

    const dock = host.querySelector<HTMLElement>('.messages-job-dock')!
    expect(dock.getAttribute('data-job-count')).toBe('1')
    expect(dock.querySelector('.messages-job-dock-bar')?.textContent).toContain('BigQuery job')
    expect(dock.querySelector('.messages-job-dock-bar')?.textContent).toContain('14 script tables')
    expect(dock.querySelectorAll('.bq-job-child-row')).toHaveLength(14)
    expect(dock.querySelector('[data-bq-job-card]')?.hasAttribute('data-has-body')).toBe(true)

    // Collapsing the script destination tables list inside BigQueryJobCard hides rows while keeping the card & Job details usable.
    const childrenToggle = dock.querySelector<HTMLButtonElement>('.bq-job-children-toggle')!
    expect(childrenToggle.getAttribute('aria-expanded')).toBe('true')
    act(() => { childrenToggle.click() })
    expect(childrenToggle.getAttribute('aria-expanded')).toBe('false')
    expect(dock.querySelectorAll('.bq-job-child-row')).toHaveLength(0)

    // Expanding Job details opens directly below the card header (before script destination tables) so the header stays visible.
    const detailsBtn = [...dock.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes('Job details'))!
    act(() => { detailsBtn.click() })
    const detailsEl = dock.querySelector('.bq-job-details')!
    const childrenSection = dock.querySelector('.bq-job-children')!
    expect(detailsEl).not.toBeNull()
    expect(detailsEl.compareDocumentPosition(childrenSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(detailsBtn.getAttribute('aria-expanded')).toBe('true')

    // Neutral dock facts ("14 script tables", "14.00 GiB processed") carry no error tone.
    const factEls = [...dock.querySelectorAll<HTMLElement>('.messages-job-dock-fact')]
    expect(factEls.every(el => !el.hasAttribute('data-tone'))).toBe(true)

    // Collapsing the entire dock gives the Monaco log full height and triggers Monaco layout().
    const layoutsBeforeCollapse = fake.editors[0].layoutCalls
    const dockToggle = dock.querySelector<HTMLButtonElement>('.messages-job-dock-toggle')!
    expect(dockToggle.getAttribute('aria-expanded')).toBe('true')
    act(() => { dockToggle.click() })
    expect(dockToggle.getAttribute('aria-expanded')).toBe('false')
    expect(dock.hasAttribute('data-collapsed')).toBe(true)
    expect(dock.querySelector('.messages-job-dock-body')).toBeNull()
    expect(fake.editors[0].layoutCalls).toBeGreaterThan(layoutsBeforeCollapse)

    // Compact MessagesStrip starts collapsed for heavy (>5) script tables so short strips keep error lines readable.
    f.results.begin(doc.id, 'q-heavy-compact')
    void f.results.finish(doc.id, 'q-heavy-compact', {
      summary: {
        ...summaryOf([], { status: 'completedWithErrors', messages: [{ text: 'Script warning', kind: 'error', line: 1 }] }),
        job: heavyJob
      }
    })
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: f.results.getSnapshot()[doc.id], firstError: true })
      }))
    })
    const compactDock = host.querySelector<HTMLElement>('.messages-job-dock')!
    expect(compactDock.hasAttribute('data-compact')).toBe(true)
    expect(compactDock.hasAttribute('data-collapsed')).toBe(true)
    expect(compactDock.querySelector('.messages-job-dock-bar')?.textContent).toContain('14 script tables')
    // Only the warning status segment carries warning tone; script tables and bytes remain neutral.
    const warningFacts = [...compactDock.querySelectorAll<HTMLElement>('.messages-job-dock-fact')]
    expect(warningFacts.find(el => el.textContent === 'completed with errors')?.getAttribute('data-tone')).toBe('warning')
    expect(warningFacts.find(el => el.textContent?.includes('14 script tables'))?.hasAttribute('data-tone')).toBe(false)
  })

  it('counts each server\'s errors in the server filter without the user\'s own cancel', () => {
    const { f, workbench } = setupMonacoWorkbench()
    const doc = f.documents.create('multi.sql', 'SELECT 1', 'master')
    const targets = ['east', 'west'].map(targetKey => ({ targetKey, connectionId: targetKey, provider: 'sqlserver' as const, label: targetKey }))
    f.results.begin(doc.id, 'q-cancel', undefined, { multi: { mode: 'fireAndForget', targets } })
    const messages: MessageEntry[] = [
      { text: 'The query was canceled.', kind: 'error', targetKey: 'east' }, { text: 'Msg 50000\nNo.', kind: 'error', targetKey: 'west' }, { text: 'The query was canceled.', kind: 'error', targetKey: 'west' }
    ]
    const host = document.body.appendChild(document.createElement('div')), root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })
    act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(MessagesView, { tabId: doc.id, tab: { ...f.results.getSnapshot()[doc.id], status: 'cancelled', messages } }) })) })
    const pills = [...host.querySelectorAll('.messages-filter-pill')].map(pill => [pill.getAttribute('aria-label') ?? pill.textContent, pill.hasAttribute('data-has-error')])
    expect(pills).toEqual([['All', false], ['east', false], ['west, 1 error', true]])
  })

  it('supports multi-server BigQuery runs with 7 targets: dock summary, filter updates, keyboard splitter resize, and compact strip toggle', () => {
    const { f, fake, workbench } = setupMonacoWorkbench()
    const doc = f.documents.create('multi-bq.sql', 'SELECT 1', 'revenue_prod')
    const targetSpecs = Array.from({ length: 7 }, (_, i) => ({
      targetKey: `bq-${i + 1}`,
      connectionId: `conn-bq-${i + 1}`,
      provider: 'bigquery' as const,
      label: `bq-project-${i + 1}`
    }))
    f.results.begin(doc.id, 'q-multi-bq', undefined, { multi: { mode: 'fireAndForget', targets: targetSpecs } })
    const baseTab = f.results.getSnapshot()[doc.id]
    const multiTab = {
      ...baseTab,
      status: 'completedWithErrors' as const,
      messages: [
        { text: 'Coordinator dispatched 7 BigQuery projects.', kind: 'info' as const },
        ...targetSpecs.map((spec, i) => ({
          text: i === 3 ? 'Access Denied on restricted_gl' : `Completed ${spec.label}`,
          kind: i === 3 ? 'error' as const : 'info' as const,
          targetKey: spec.targetKey,
          ...(i === 3 ? { line: 9, dialect: 'bigquery' as const } : {})
        }))
      ],
      multi: {
        ...baseTab.multi!,
        targets: baseTab.multi!.targets.map((target, i) => ({
          ...target,
          phase: i === 3 ? 'failed' as const : 'succeeded' as const,
          elapsedMs: 1000 + i * 250,
          job: {
            project: target.label,
            jobId: `bquxjob_m_${i + 1}`,
            location: 'US',
            bytesProcessed: (i + 1) * 512 * 1024 * 1024,
            destination: { project: target.label, dataset: '_anon_m', table: `anon_${i + 1}`, temporary: true }
          }
        }))
      },
      multiSummary: {
        status: 'partialFailure' as const,
        mode: 'fireAndForget' as const,
        targets: [],
        resultSets: [],
        discardedResultSets: 0,
        messages: [],
        messagesTruncated: false,
        elapsedMs: 3200,
        budget: { usedBytes: 1024, globalBytes: 1024 ** 3, queryBytes: 1024 ** 3, generation: 1, seq: 1 },
        completedAt: '2026-12-06T15:04:09.0000000-06:00'
      }
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: multiTab })
      }))
    })

    // 7 targets switches the filter bar to <select>, shows 7 BigQueryJobCards, and colors ONLY the failure segment red.
    const select = host.querySelector<HTMLSelectElement>('select.messages-filter-select')!
    expect(select).not.toBeNull()
    const dock = host.querySelector<HTMLElement>('.messages-job-dock')!
    expect(dock.getAttribute('data-job-count')).toBe('7')
    expect(dock.querySelectorAll('[data-bq-job-card]')).toHaveLength(7)
    expect(dock.querySelector('.messages-job-dock-bar')?.textContent).toContain('BigQuery jobs (7)')
    expect(dock.querySelector('.messages-job-dock-bar')?.textContent).toContain('6/7 succeeded')
    expect(dock.querySelector('.messages-job-dock-bar')?.textContent).toContain('1 failed')
    const multiFacts = [...dock.querySelectorAll<HTMLElement>('.messages-job-dock-fact')]
    expect(multiFacts.find(el => el.textContent === '1 failed')?.getAttribute('data-tone')).toBe('error')
    expect(multiFacts.find(el => el.textContent === '6/7 succeeded')?.hasAttribute('data-tone')).toBe(false)
    expect(multiFacts.find(el => el.textContent?.includes('processed'))?.hasAttribute('data-tone')).toBe(false)

    // One room for the log, whoever asks: the editor's least height, the default, open details and the splitter.
    const css = stylesheetRules(), declared = (selector: string, property: string) => css.filter(rule => rule.selector === selector && !rule.at.length).flatMap(rule => rule.declarations).filter(item => item.property === property).at(-1)?.value
    expect(declared('.messages-editor-host, .messages-job-dock', '--dock-log')).toBe('clamp(56px, 25%, 96px)')
    expect([declared('.messages-editor-host', 'min-height'), declared('.messages-job-dock', 'max-height'), declared('.messages-job-dock:has(.bq-job-details)', 'max-height')])
      .toEqual(['var(--dock-log)', 'max(58%, min(152px, 100% - var(--dock-log)))', 'calc(100% - var(--dock-log))'])
    expect([100, 221, 300, 900].map(logKeepsPx)).toEqual([56, 56, 75, 96])

    // Keyboard resize on the dock splitter exposes valid ARIA bounds (valuemin <= valuenow <= valuemax), adjusts dock height, and resets on Home.
    const splitter = dock.querySelector<HTMLElement>('.messages-job-dock-splitter')!
    expect(splitter.getAttribute('role')).toBe('separator')
    expect(splitter.getAttribute('aria-controls')).toBe(dock.querySelector('.messages-job-dock-body')?.id)
    const ariaMin = Number(splitter.getAttribute('aria-valuemin'))
    const ariaNow = Number(splitter.getAttribute('aria-valuenow'))
    const ariaMax = Number(splitter.getAttribute('aria-valuemax'))
    expect(ariaMin).toBeLessThanOrEqual(ariaNow)
    expect(ariaNow).toBeLessThanOrEqual(ariaMax)
    const layoutsBeforeResize = fake.editors[0].layoutCalls
    act(() => { splitter.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })) })
    expect(dock.style.height).not.toBe('')
    expect(fake.editors[0].layoutCalls).toBeGreaterThan(layoutsBeforeResize)
    act(() => { splitter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })) })
    expect(dock.style.height).toBe('')

    // Filtering to one BigQuery target updates both the Monaco model and the job dock to just that target's card.
    act(() => {
      select.value = 'bq-4'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(dock.getAttribute('data-job-count')).toBe('1')
    expect(dock.querySelectorAll('[data-bq-job-card]')).toHaveLength(1)
    expect(dock.querySelector('.messages-job-dock-bar')?.textContent).toContain('BigQuery job')
    expect(fake.models[0].getValue()).toContain('Access Denied on restricted_gl')
    expect(fake.models[0].getValue()).not.toContain('Completed bq-project-1')

    // Reset filter to 'all' and verify compact MessagesStrip with 7 targets defaults collapsed to the slim dock bar (1 click expands).
    act(() => {
      select.value = 'all'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: multiTab, firstError: true })
      }))
    })
    const compactDock = host.querySelector<HTMLElement>('.messages-job-dock')!
    expect(compactDock.hasAttribute('data-compact')).toBe(true)
    expect(compactDock.hasAttribute('data-collapsed')).toBe(true)
    expect(compactDock.querySelector('.messages-job-dock-splitter')).toBeNull()
    expect(compactDock.querySelector('.messages-job-dock-bar')?.textContent).toContain('BigQuery jobs (7)')
    act(() => { compactDock.querySelector<HTMLButtonElement>('.messages-job-dock-toggle')!.click() })
    expect(compactDock.hasAttribute('data-collapsed')).toBe(false)
    expect(compactDock.querySelector('.messages-job-dock-body')).not.toBeNull()

    // Non-failed incomplete targets (e.g. cancelled) report ok/total succeeded + stopped warning, and childTables on a job with a destination are not double-counted.
    const cancelledTab = {
      ...multiTab,
      queryId: 'q-multi-cancelled',
      multi: {
        ...multiTab.multi,
        targets: multiTab.multi.targets.map((target, i) => ({
          ...target,
          phase: i === 2 ? 'cancelled' as const : 'succeeded' as const,
          job: {
            ...target.job,
            childTables: i === 0 ? [{ resultIndex: 1, jobId: 'ignored', destination: target.job.destination }] : undefined
          }
        }))
      }
    }
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: cancelledTab })
      }))
    })
    const cancelledBar = host.querySelector('.messages-job-dock-bar')!
    expect(cancelledBar.textContent).toContain('6/7 succeeded')
    expect(cancelledBar.textContent).toContain('1 stopped')
    expect(cancelledBar.textContent).not.toContain('script table')
    expect([...cancelledBar.querySelectorAll<HTMLElement>('.messages-job-dock-fact')].find(el => el.textContent === '1 stopped')?.getAttribute('data-tone')).toBe('warning')
  })
})
