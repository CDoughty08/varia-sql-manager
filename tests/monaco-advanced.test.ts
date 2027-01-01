// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
import { monacoAdvancedSettings } from '../src/shared/settings/monaco-advanced'
import { shortcutLock } from '../src/shared/commands/shortcut-rules'
import { EventBus } from '../src/renderer/src/core/events'
import { DocumentService, settingsDocumentOptions } from '../src/renderer/src/services/documents'
import { PeekEditor } from '../src/renderer/src/explorer/peek-editor'
import { EditorOptionsService } from '../src/renderer/src/services/editor-options'
import { createQueryEditor } from '../src/renderer/src/editor/create-editor'
import { draftFrom } from '../src/renderer/src/settings/options-form'
import MonacoAdvancedPreview from '../src/renderer/src/settings/MonacoAdvancedPreview'
import OptionsDialog from '../src/renderer/src/settings/OptionsDialog'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { ShortcutsProvider } from '../src/renderer/src/core/ShortcutsContext'
import { createFakeShortcutsService } from '../src/renderer/src/core/ShortcutsService.fake'
import { SettingsService, type SettingsSnapshot } from '../src/renderer/src/settings/SettingsService'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { SettingsPatch } from '../src/shared/settings/schema'
import { loadMonaco } from './fixtures/monaco-runtime'
import { TestEditor } from './fixtures/documents'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function fakeSettings(initial: Partial<SettingsValues> = {}) {
  let snapshot: SettingsSnapshot = { revision: 1, values: { ...defaultSettings, ...initial }, loaded: true }
  const listeners = new Set<() => void>()
  const emit = (values: SettingsValues) => {
    snapshot = { revision: snapshot.revision + 1, values, loaded: true }
    listeners.forEach(listener => listener())
  }
  const api = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    toggle: async (key: keyof SettingsValues) => { emit({ ...snapshot.values, [key]: !snapshot.values[key] } as SettingsValues) },
    patch: (next: Partial<SettingsValues>) => { emit({ ...snapshot.values, ...next } as SettingsValues) },
    update: async (next: SettingsPatch) => { emit({ ...snapshot.values, ...next } as SettingsValues) }
  }
  return { service: api as unknown as SettingsService, patch: api.patch }
}

describe('Monaco Advanced editor options', () => {
  it('enables case-insensitive selection highlighting and code folding by default while preserving SSMS defaults', () => {
    const { service } = fakeSettings()
    const options = new EditorOptionsService(service)
    const monaco = options.monacoOptions()
    expect(monaco.selectionHighlight).toBe(true)
    expect(monaco.selectedTextMatchMode).toBe('caseInsensitive')
    expect(monaco.selectionHighlightMultiline).toBe(false)
    expect(monaco.occurrencesHighlight).toBe('off')
    expect(monaco.folding).toBe(true)
    expect(monaco.showFoldingControls).toBe('mouseover')
    expect(monaco.stickyScroll).toEqual({ enabled: false, maxLineCount: 5 })
    expect(monaco.minimap).toEqual({ enabled: false, side: 'right', renderCharacters: true, showSlider: 'mouseover' })
    expect(monaco.rulers).toEqual([])
    expect(monaco.wordWrap).toBe('off')
    expect(monaco.lineNumbers).toBe('on')
    expect(monaco.renderWhitespace).toBe('none')
    expect(monaco.renderLineHighlight).toBe('line')
    expect(monaco.acceptSuggestionOnEnter).toBe('smart')
    expect(monaco.wordBasedSuggestions).toBe('off')
    expect(monaco.find).toEqual({ autoFindInSelection: 'multiline', seedSearchStringFromSelection: 'selection', loop: true, addExtraSpaceOnTop: false })
    options.dispose()
  })

  it('pushes every Monaco Advanced customization live to bound editors and clamps lineHeight below Monaco\'s 8px floor', () => {
    const { service, patch } = fakeSettings()
    const options = new EditorOptionsService(service)
    const editor = new TestEditor(), applied = editor.options
    const binding = options.bindEditor(editor.asEditor())
    expect(applied).toHaveLength(1)

    // Monaco interprets 1–7 as an em multiplier rather than pixels; EditorOptionsService clamps positive values < 8 to 8.
    patch({ 'textEditor.monaco.lineHeight': 5 })
    expect(applied.at(-1)!.lineHeight).toBe(8)
    patch({ 'textEditor.monaco.lineHeight': 0 })
    expect(applied.at(-1)!.lineHeight).toBe(0)

    patch({
      'textEditor.monaco.selectionHighlight': false,
      'textEditor.monaco.selectedTextMatchMode': 'caseSensitive',
      'textEditor.monaco.selectionHighlightMultiline': true,
      'textEditor.monaco.occurrencesHighlight': 'singleFile',
      'textEditor.monaco.roundedSelection': false,
      'textEditor.monaco.cursorStyle': 'block',
      'textEditor.monaco.cursorBlinking': 'solid',
      'textEditor.monaco.cursorSmoothCaretAnimation': 'on',
      'textEditor.monaco.cursorWidth': 3,
      'textEditor.monaco.cursorSurroundingLines': 4,
      'textEditor.monaco.multiCursorPaste': 'full',
      'textEditor.monaco.lineHeight': 22,
      'textEditor.monaco.letterSpacing': 1,
      'textEditor.monaco.fontLigatures': true,
      'textEditor.monaco.mouseWheelZoom': false,
      'textEditor.monaco.renderWhitespace': 'trailing',
      'textEditor.monaco.renderControlCharacters': true,
      'textEditor.monaco.rulerColumn': 100,
      'textEditor.monaco.indentGuides': true,
      'textEditor.monaco.highlightActiveIndentGuide': false,
      'textEditor.monaco.bracketPairGuides': 'active',
      'textEditor.monaco.folding': false,
      'textEditor.monaco.showFoldingControls': 'always',
      'textEditor.monaco.stickyScroll': true,
      'textEditor.monaco.stickyScrollMaxLines': 7,
      'textEditor.monaco.minimapEnabled': true,
      'textEditor.monaco.minimapSide': 'left',
      'textEditor.monaco.minimapRenderCharacters': false,
      'textEditor.monaco.minimapShowSlider': 'always',
      'textEditor.monaco.smoothScrolling': true,
      'textEditor.monaco.scrollBeyondLastLine': true,
      'textEditor.monaco.fastScrollSensitivity': 8,
      'textEditor.monaco.lineNumbersStyle': 'interval',
      'textEditor.monaco.wordWrapMode': 'wordWrapColumn',
      'textEditor.monaco.wordWrapColumn': 120,
      'textEditor.monaco.wrappingIndent': 'deepIndent',
      'textEditor.monaco.autoClosingBrackets': 'never',
      'textEditor.monaco.autoClosingQuotes': 'always',
      'textEditor.monaco.autoSurround': 'brackets',
      'textEditor.monaco.autoIndent': 'full',
      'textEditor.monaco.emptySelectionClipboard': false,
      'textEditor.monaco.acceptSuggestionOnEnter': 'on',
      'textEditor.monaco.wordBasedSuggestions': 'currentDocument',
      'textEditor.monaco.findLoop': false,
      'textEditor.monaco.autoFindInSelection': 'always'
    })

    const latest = applied.at(-1)!
    expect(latest.selectionHighlight).toBe(false)
    expect(latest.selectedTextMatchMode).toBe('caseSensitive')
    expect(latest.selectionHighlightMultiline).toBe(true)
    expect(latest.occurrencesHighlight).toBe('singleFile')
    expect(latest.roundedSelection).toBe(false)
    expect(latest.cursorStyle).toBe('block')
    expect(latest.cursorBlinking).toBe('solid')
    expect(latest.cursorSmoothCaretAnimation).toBe('on')
    expect(latest.cursorWidth).toBe(3)
    expect(latest.cursorSurroundingLines).toBe(4)
    expect(latest.multiCursorPaste).toBe('full')
    expect(latest.lineHeight).toBe(22)
    expect(latest.letterSpacing).toBe(1)
    expect(latest.fontLigatures).toBe(true)
    expect(latest.mouseWheelZoom).toBe(false)
    expect(latest.renderWhitespace).toBe('trailing')
    expect(latest.renderControlCharacters).toBe(true)
    expect(latest.rulers).toEqual([100])
    expect(latest.guides).toEqual({ indentation: true, highlightActiveIndentation: false, bracketPairs: 'active' })
    expect(latest.folding).toBe(false)
    expect(latest.showFoldingControls).toBe('always')
    expect(latest.stickyScroll).toEqual({ enabled: true, maxLineCount: 7 })
    expect(latest.minimap).toEqual({ enabled: true, side: 'left', renderCharacters: false, showSlider: 'always' })
    expect(latest.smoothScrolling).toBe(true)
    expect(latest.scrollBeyondLastLine).toBe(true)
    expect(latest.fastScrollSensitivity).toBe(8)
    expect(latest.lineNumbers).toBe('interval')
    expect(latest.wordWrap).toBe('off')
    expect(latest.wordWrapColumn).toBe(120)
    expect(latest.wrappingIndent).toBe('deepIndent')
    expect(latest.autoClosingBrackets).toBe('never')
    expect(latest.autoClosingQuotes).toBe('always')
    expect(latest.autoSurround).toBe('brackets')
    expect(latest.autoIndent).toBe('full')
    expect(latest.emptySelectionClipboard).toBe(false)
    expect(latest.acceptSuggestionOnEnter).toBe('on')
    expect(latest.wordBasedSuggestions).toBe('currentDocument')
    expect(latest.find).toEqual({ autoFindInSelection: 'always', seedSearchStringFromSelection: 'selection', loop: false, addExtraSpaceOnTop: false })

    patch({ 'textEditor.sql.wordWrap': true })
    expect(applied.at(-1)!.wordWrap).toBe('wordWrapColumn')

    binding.dispose()
    options.dispose()
  })

  it('composes SSMS on/off toggles cleanly with Monaco Advanced style modes', async () => {
    const { service, patch } = fakeSettings({
      'textEditor.monaco.lineNumbersStyle': 'relative',
      'textEditor.monaco.wordWrapMode': 'bounded',
      'textEditor.monaco.lineHighlightStyle': 'all',
      'textEditor.monaco.renderWhitespace': 'boundary',
      'textEditor.monaco.bracketPairGuides': 'all',
      'textEditor.monaco.indentGuides': false
    })
    const options = new EditorOptionsService(service)
    expect(options.monacoOptions().lineNumbers).toBe('relative')
    expect(options.monacoOptions().wordWrap).toBe('off')
    expect(options.monacoOptions().renderLineHighlight).toBe('all')
    expect(options.monacoOptions().renderWhitespace).toBe('boundary')
    expect(options.monacoOptions().guides).toEqual({ indentation: false, highlightActiveIndentation: false, bracketPairs: true })

    await options.toggleWordWrap()
    expect(options.monacoOptions().wordWrap).toBe('bounded')
    await options.toggleLineNumbers()
    expect(options.monacoOptions().lineNumbers).toBe('off')
    await options.toggleWhitespace()
    expect(options.monacoOptions().renderWhitespace).toBe('all')
    patch({ 'textEditor.highlightCurrentLine': false })
    expect(options.monacoOptions().renderLineHighlight).toBe('none')

    const docOpts = settingsDocumentOptions(() => service.getSnapshot().values)
    expect(docOpts.matchBrackets()).toBe('always')
    patch({ 'textEditor.monaco.matchBracketsMode': 'near' })
    expect(docOpts.matchBrackets()).toBe('near')
    patch({ 'textEditor.delimiterHighlighting': false })
    expect(docOpts.matchBrackets()).toBe('never')

    options.dispose()
  })

  it('suppresses minimap, stickyScroll, scrollBeyondLastLine, and rulers on compact editors both at creation and on live updates', () => {
    const { service, patch } = fakeSettings({
      'textEditor.monaco.minimapEnabled': true,
      'textEditor.monaco.stickyScroll': true,
      'textEditor.monaco.scrollBeyondLastLine': true,
      'textEditor.monaco.rulerColumn': 80
    })
    const editorOptions = new EditorOptionsService(service)
    cleanups.push(() => editorOptions.dispose())
    const seen: Record<string, unknown>[] = []
    const host = document.createElement('div')
    document.body.append(host)
    cleanups.push(() => host.remove())
    let revealed: (event: { isRevealed: boolean }) => void = () => {}
    const find = { isRevealed: false, onFindReplaceStateChange: (listener: typeof revealed) => { revealed = listener; return { dispose() {} } } }
    const fakeMonaco = {
      editor: {
        create: (_el: HTMLElement, opts: Record<string, unknown>) => {
          seen.push(opts)
          return {
            getId: () => 'compact-1',
            getDomNode: () => null,
            getContainerDomNode: () => host,
            updateOptions: (next: Record<string, unknown>) => { seen.push(next) },
            onDidChangeModel: () => ({ dispose() {} }),
            getContribution: (id: string) => id === 'editor.contrib.findController' ? { getState: () => find } : undefined,
            dispose: () => {}
          }
        }
      }
    }
    const panes = { getSnapshot: () => ({ editor: true }), subscribe: () => () => {} }
    const created = createQueryEditor(
      { monaco: fakeMonaco as never, editorOptions, panes: panes as never },
      host,
      { compact: true, inEditorPane: false, findAboveText: true }
    )
    cleanups.push(() => created.dispose())

    for (const opts of seen) {
      expect((opts.minimap as { enabled: boolean }).enabled).toBe(false)
      expect((opts.stickyScroll as { enabled: boolean }).enabled).toBe(false)
      expect(opts.scrollBeyondLastLine).toBe(false)
      expect(opts.rulers).toEqual([])
    }
    patch({ 'textEditor.monaco.rulerColumn': 120, 'textEditor.monaco.minimapSide': 'left' })
    const updated = seen.at(-1)!
    expect((updated.minimap as { enabled: boolean }).enabled).toBe(false)
    expect((updated.stickyScroll as { enabled: boolean }).enabled).toBe(false)
    expect(updated.scrollBeyondLastLine).toBe(false)
    expect(updated.rulers).toEqual([])
    // Each time Find opens, the text of a small viewer moves down by its box, and back when it closes.
    expect(seen[0]!.padding).toEqual({ top: 4 })
    for (const [isRevealed, top] of [[true, 37], [false, 4], [true, 37]] as const) {
      find.isRevealed = isRevealed
      revealed({ isRevealed: true })
      expect(seen.at(-1)).toEqual({ padding: { top } })
    }
    const count = seen.length
    revealed({ isRevealed: false })
    expect(seen).toHaveLength(count)
  })

  it('changes Enter indentation immediately in an open query without losing its view or undo history (UI-654)', async () => {
    const { monaco } = await loadMonaco()
    const { service, patch } = fakeSettings()
    const options = new EditorOptionsService(service)
    const container = document.body.appendChild(document.createElement('div'))
    const model = monaco.editor.createModel('SELECT 1\n'.repeat(80), 'sql')
    const instance = monaco.editor.create(container, { model: null, overviewRulerLanes: 0, ...options.monacoOptions() })
    const binding = options.bindEditor(instance)
    cleanups.push(() => { binding.dispose(); instance.dispose(); model.dispose(); container.remove(); options.dispose() })
    instance.setModel(model)
    instance.layout({ width: 600, height: 400 })
    instance.setPosition({ lineNumber: 81, column: 1 })
    instance.revealLine(81, monaco.editor.ScrollType.Immediate)
    const type = (text: string) => instance.trigger('keyboard', 'type', { text })
    instance.executeEdits('keyboard', [{ range: instance.getSelection()!, text: '    SELECT 2' }])
    instance.pushUndoStop()
    const selection = instance.getSelection(), scroll = instance.getScrollTop()
    expect(scroll).toBeGreaterThan(0)
    patch({ 'textEditor.monaco.autoIndent': 'none' })
    expect(instance.getModel()).toBe(model)
    expect(instance.getSelection()).toEqual(selection)
    expect(instance.getScrollTop()).toBe(scroll)
    type('\n')
    expect(instance.getPosition()).toMatchObject({ lineNumber: 82, column: 1 })
    instance.trigger('keyboard', 'undo', null)
    expect(model.getLineCount()).toBe(81)
    patch({ 'textEditor.monaco.autoIndent': 'keep' })
    type('\n')
    expect(instance.getPosition()).toMatchObject({ lineNumber: 82, column: 5 })
    instance.trigger('keyboard', 'undo', null)
    instance.trigger('keyboard', 'undo', null)
    expect(model.getLineContent(81)).toBe('')
  }, 120_000)

  it('keeps a match clear of the Find box when Find turns back while Smooth scrolling still runs', async () => {
    const { monaco } = await loadMonaco()
    const { service } = fakeSettings({ 'textEditor.monaco.smoothScrolling': true })
    const options = new EditorOptionsService(service)
    const container = document.body.appendChild(document.createElement('div'))
    const model = monaco.editor.createModel(Array.from({ length: 200 }, (_, index) => `match ${index}`).join('\n'), 'plaintext')
    const { instance, dispose } = createQueryEditor({ monaco, editorOptions: options, panes: {} } as never, container, { compact: true, inEditorPane: false, findAboveText: true })
    cleanups.push(() => { dispose(); model.dispose(); options.dispose(); container.remove() })
    // happy-dom has no canvas for the overview ruler.
    instance.updateOptions({ automaticLayout: false, overviewRulerLanes: 0 })
    instance.setModel(model)
    instance.layout({ width: 600, height: 400 })
    instance.getContribution<{ dispose(): void; getState(): { change(state: object, moveCursor: boolean): void } }>('editor.contrib.findController')!.getState().change({ isRevealed: true }, false)

    const { Smooth, Immediate } = monaco.editor.ScrollType
    // Compact's 4 px above the text, and the 33 px box.
    const box = 37, lineHeight = instance.getOption(monaco.editor.EditorOption.lineHeight), start = 50 * lineHeight
    const offset = (line: number) => instance.getTopForLineNumber(line) - instance.getScrollTop()
    const clear = (line: number) => offset(line) >= box && offset(line) <= 400 - lineHeight
    const reveal = (line: number) => instance.revealRangeInCenterIfOutsideViewport(new monaco.Range(line, 1, line, 6), Smooth)
    instance.setScrollTop(start, Immediate)
    const shown = Array.from({ length: 200 }, (_, index) => index + 1).filter(clear), next = shown.at(-1)! + 1
    expect(shown.length).toBeGreaterThan(5)
    const ends: [number, boolean][] = []
    for (const previous of shown) {
      instance.setScrollTop(start, Immediate)
      reveal(next)
      expect(instance.hasPendingScrollAnimation()).toBe(true)
      reveal(previous)
      await expect.poll(() => instance.hasPendingScrollAnimation(), { interval: 5 }).toBe(false)
      ends.push([previous, clear(previous)])
    }
    expect(ends).toEqual(shown.map(line => [line, true]))
    // With nothing to turn back for, the scroll runs to its end.
    instance.setScrollTop(start, Immediate)
    reveal(next)
    await expect.poll(() => instance.hasPendingScrollAnimation(), { interval: 5 }).toBe(false)
    expect(instance.getScrollTop()).toBeGreaterThan(start + lineHeight)
    expect(clear(next)).toBe(true)
  }, 120_000)

  it('uses one tab per Tab press under Keep tabs, and restores Indent Size for Insert spaces (UI-657)', async () => {
    const { monaco } = await loadMonaco()
    const { service, patch } = fakeSettings({ 'textEditor.sql.tabSize': 8, 'textEditor.sql.indentSize': 3 })
    const options = settingsDocumentOptions(() => service.getSnapshot().values)
    const container = document.body.appendChild(document.createElement('div'))
    const model = monaco.editor.createModel('', 'sql')
    const instance = monaco.editor.create(container, { model, overviewRulerLanes: 0, minimap: { enabled: false } })
    cleanups.push(() => { instance.dispose(); model.dispose(); container.remove() })
    const tabThreeTimes = () => {
      model.setValue('')
      model.updateOptions(options.modelOptions())
      for (let i = 0; i < 3; i++) instance.trigger('keyboard', 'tab', {})
      return model.getValue()
    }
    expect(tabThreeTimes()).toBe('\t\t\t')
    expect(model.getOptions()).toMatchObject({ tabSize: 8, indentSize: 8, insertSpaces: false })
    patch({ 'textEditor.sql.tabs': 'spaces' })
    expect(tabThreeTimes()).toBe(' '.repeat(9))
    expect(model.getOptions()).toMatchObject({ tabSize: 8, indentSize: 3, insertSpaces: true })
  }, 120_000)

  it('toggles real Monaco model bracketPairColorizationOptions while keeping plain large-value models uncolored', async () => {
    const { monaco } = await loadMonaco()
    const { service, patch } = fakeSettings()
    const documents = new DocumentService(
      (text, uri, language) => monaco.editor.createModel(text, language, monaco.Uri.parse(uri)),
      {} as never,
      new EventBus(),
      cb => cb(),
      settingsDocumentOptions(() => service.getSnapshot().values)
    )
    cleanups.push(() => documents.dispose())

    const query = documents.create('q.sql', 'SELECT SUM((1 + (2)))', 'master')
    // openText marks values over 65,536 characters as plain (no bracket matching or colorization).
    const plain = documents.openText({ name: 'large.json', text: `{"a": "${'x'.repeat(70_000)}"}`, kind: 'json' })
    const queryModel = documents.getModel(query.id)!
    const plainModel = documents.getModel(plain.id)!

    expect(queryModel.getOptions().bracketPairColorizationOptions.enabled).toBe(true)
    expect(plainModel.getOptions().bracketPairColorizationOptions.enabled).toBe(false)

    patch({ 'textEditor.monaco.bracketPairColorization': false })
    documents.refreshOptions()
    expect(queryModel.getOptions().bracketPairColorizationOptions.enabled).toBe(false)
    expect(plainModel.getOptions().bracketPairColorizationOptions.enabled).toBe(false)

    patch({ 'textEditor.monaco.bracketPairColorization': true })
    documents.refreshOptions()
    expect(queryModel.getOptions().bracketPairColorizationOptions.enabled).toBe(true)
    expect(plainModel.getOptions().bracketPairColorizationOptions.enabled).toBe(false)

    // Already-open PeekEditor models also refresh bracket colorization live via refreshModelOptions().
    const slot = document.createElement('div')
    document.body.append(slot)
    cleanups.push(() => slot.remove())
    const peekEditor = new PeekEditor({
      monaco: monaco as never,
      create: el => ({ instance: monaco.editor.create(el, { model: null }) as never, contains: () => false, setVisible: () => {}, dispose: () => {} }),
      modelOptions: settingsDocumentOptions(() => service.getSnapshot().values).modelOptions
    })
    cleanups.push(() => peekEditor.dispose())
    peekEditor.show(slot, { key: 'dbo.t', text: 'SELECT (1)', connectionId: 'c1' })
    const peekModel = peekEditor.instance!.getModel()!
    expect(peekModel.getOptions().bracketPairColorizationOptions.enabled).toBe(true)
    patch({ 'textEditor.monaco.bracketPairColorization': false })
    peekEditor.refreshModelOptions()
    expect(peekModel.getOptions().bracketPairColorizationOptions.enabled).toBe(false)
  }, 120_000)

  it('keeps Join Lines unlocked for custom shortcuts on Windows and Linux while locked on macOS', () => {
    expect(shortcutLock('edit.joinLines', 'win32')).toBeUndefined()
    expect(shortcutLock('edit.joinLines', 'linux')).toBeUndefined()
    expect(shortcutLock('edit.joinLines', 'darwin')?.source).toBe('editor')
  })

  it('covers every setting declared in monacoAdvancedSettings', () => {
    expect(monacoAdvancedSettings.length).toBe(48)
    const keys = monacoAdvancedSettings.map(def => def.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const def of monacoAdvancedSettings) {
      expect(def.page).toBe('textEditor.monacoAdvanced')
      expect(def.key.startsWith('textEditor.monaco.')).toBe(true)
    }
    const matchMode = monacoAdvancedSettings.find(def => def.key === 'textEditor.monaco.selectedTextMatchMode')!
    expect('enabledBy' in matchMode).toBe(false)
  })
})

describe('MonacoAdvancedPreview and OptionsDialog integration', () => {
  function mount(node: ReturnType<typeof createElement>): HTMLElement {
    const host = document.createElement('div')
    document.body.append(host)
    let root: Root | undefined
    act(() => { root = createRoot(host); root.render(node) })
    cleanups.push(() => { act(() => { root?.unmount() }); host.remove() })
    return host
  }

  it('renders live preview region accurately for sticky scroll, interval line numbers, cursorWidth, whitespace, rulerColumn, and bracket guides', () => {
    const draft = draftFrom({
      ...defaultSettings,
      'textEditor.monaco.stickyScroll': true,
      'textEditor.monaco.lineNumbersStyle': 'interval',
      'textEditor.monaco.cursorStyle': 'line',
      'textEditor.monaco.cursorWidth': 5,
      'textEditor.monaco.cursorBlinking': 'phase',
      'textEditor.monaco.lineHeight': 4,
      'textEditor.monaco.renderWhitespace': 'selection',
      'textEditor.monaco.rulerColumn': 120,
      'textEditor.monaco.bracketPairGuides': 'all',
      'textEditor.monaco.minimapEnabled': true,
      'textEditor.monaco.minimapSide': 'left'
    })
    const host = mount(createElement(MonacoAdvancedPreview, { draft, platform: 'win32' }))
    const region = host.querySelector('section#monaco-advanced-preview[aria-label="Monaco Advanced live preview"]')
    expect(region).not.toBeNull()

    // Sticky scroll pins line 9 inside .monaco-preview-main without duplicating it in .monaco-preview-surface.
    expect(host.querySelectorAll('.monaco-preview-sticky .monaco-preview-line')).toHaveLength(1)
    expect(host.querySelectorAll('.monaco-preview-surface .monaco-preview-line')).toHaveLength(4)
    expect(host.querySelector('.monaco-preview-main > .monaco-preview-sticky')).not.toBeNull()

    // Interval numbering shows 10 (every 10th), 11 (current), and 13 (last line).
    const surfaceNumbers = [...host.querySelectorAll('.monaco-preview-surface .monaco-preview-ln')].map(el => el.textContent)
    expect(surfaceNumbers).toEqual(['10', '11', '', '13'])

    // Line height < 8 clamps to 8px matching EditorOptionsService; cursorWidth applies to line caret.
    expect((host.querySelector('.monaco-preview-surface') as HTMLElement).style.lineHeight).toBe('8px')
    const caret = host.querySelector('.monaco-preview-caret') as HTMLElement
    expect(caret.classList.contains('is-blink-phase')).toBe(true)
    expect(caret.style.width).toBe('5px')

    // Ruler column uses dynamic calc() without clamping 120 down to 580px, while clamping out-of-range transient drafts to 240.
    const ruler = host.querySelector('.monaco-preview-ruler') as HTMLElement
    expect(ruler.style.left).toContain('120ch')
    const overflowHost = mount(createElement(MonacoAdvancedPreview, { draft: draftFrom({ ...defaultSettings, 'textEditor.monaco.rulerColumn': 99999 }), platform: 'win32' }))
    expect((overflowHost.querySelector('.monaco-preview-ruler') as HTMLElement).style.left).toContain('240ch')

    // Selection whitespace renders a whitespace marker inside the selected span, and `all` bracket guides mark nested calls.
    expect(host.querySelector('.monaco-preview-sel .monaco-preview-ws')).not.toBeNull()
    expect(host.querySelector('.monaco-preview-bguide-nested')).not.toBeNull()
  })

  it('gives the preview the editor\'s automatic line height for its own text size (UI-293)', () => {
    const automatic = draftFrom({ ...defaultSettings, 'textEditor.monaco.lineHeight': 0 })
    for (const [platform, height] of [['win32', '16px'], ['linux', '16px'], ['darwin', '18px']]) {
      const host = mount(createElement(MonacoAdvancedPreview, { draft: automatic, platform }))
      expect((host.querySelector('.monaco-preview-surface') as HTMLElement).style.lineHeight, platform).toBe(height)
    }
  })

  it('syncs the description pane with Monaco Advanced section chips, toggles Live Preview with aria-expanded, and resets chips from Search', async () => {
    const settings = new SettingsService({
      getSettings: async () => ({ ok: true, value: { revision: 1, values: defaultSettings } }),
      updateSettings: async () => ({ ok: true, value: { revision: 1, values: defaultSettings } }),
      onSettingsChanged: () => () => {}
    } as never)
    cleanups.push(() => settings.dispose())
    settings.openDialog('textEditor.monacoAdvanced')
    const shortcuts = createFakeShortcutsService({ platform: 'win32' })
    cleanups.push(() => shortcuts.dispose())
    const workbench = {
      settings,
      platform: 'win32',
      keybindings: { capture: () => () => {} },
      documents: { focusActive: () => {} }
    } as unknown as Workbench

    const host = document.createElement('div')
    document.body.append(host)
    let root: Root | undefined
    await act(async () => {
      root = createRoot(host)
      root.render(
        createElement(WorkbenchProvider, {
          workbench,
          children: createElement(ShortcutsProvider, {
            shortcuts,
            children: createElement(OptionsDialog, { page: 'textEditor.monacoAdvanced' })
          })
        })
      )
    })
    cleanups.push(() => { act(() => { root?.unmount() }); host.remove() })

    const descTitle = () => host.querySelector('.options-description-head strong')?.textContent
    expect(descTitle()).toBe('Highlight matching selections')
    expect(host.querySelector('.options-note')?.textContent).toContain('The preview changes at once. Apply or OK changes all open query editors.')

    // Filtering by section chip updates the bottom description pane to the first visible setting in that section.
    const chips = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Monaco Advanced sections"] button')]
    const minimapChip = chips.find(btn => btn.textContent?.startsWith('Minimap & scrolling'))!
    const checked = () => chips.filter(chip => chip.querySelector('[data-icon="check"]'))
    expect(checked()).toEqual([chips[0]])
    expect(chips[0].querySelector('.chip-count')?.textContent).toBe(String(monacoAdvancedSettings.length))
    expect(minimapChip.querySelector('.chip-count')?.textContent).toBe(String(monacoAdvancedSettings.filter(def => def.group === 'Minimap & scrolling').length))
    act(() => { minimapChip.click() })
    expect(checked()).toEqual([minimapChip])
    expect(minimapChip.getAttribute('aria-pressed')).toBe('true')
    expect(descTitle()).toBe('Show minimap')

    // Live Preview disclosure button uses aria-expanded (never conflicting aria-pressed) and omits dangling aria-controls when collapsed.
    const toggle = host.querySelector<HTMLButtonElement>('.options-monaco-preview-toggle')!
    expect(toggle.getAttribute('aria-pressed')).toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.getAttribute('aria-controls')).toBe('monaco-advanced-preview')
    expect(host.querySelector('#monaco-advanced-preview')).not.toBeNull()
    act(() => { toggle.click() })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('aria-controls')).toBeNull()
    expect(host.querySelector('#monaco-advanced-preview')).toBeNull()

    // Searching and navigating back via the breadcrumb resets the stale section chip to All.
    const search = host.querySelector<HTMLInputElement>('[data-options-search]')!
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(search, 'ligatures')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const crumb = [...host.querySelectorAll<HTMLButtonElement>('.options-search-crumb')].find(btn => btn.textContent?.includes('Monaco Advanced'))!
    act(() => { crumb.click() })
    const allChip = host.querySelector<HTMLButtonElement>('[aria-label="Monaco Advanced sections"] button')!
    expect(allChip.getAttribute('aria-pressed')).toBe('true')
    expect(allChip.querySelector('[data-icon="check"]')).not.toBeNull()
    expect(descTitle()).toBe('Highlight matching selections')
  })
})
