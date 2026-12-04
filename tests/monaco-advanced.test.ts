import { describe, expect, it, vi } from 'vitest'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
import { monacoAdvancedSettings } from '../src/shared/settings/monaco-advanced'
import { EditorOptionsService, type MonacoEditorOptions } from '../src/renderer/src/services/editor-options'
import { settingsDocumentOptions } from '../src/renderer/src/services/documents'
import type { SettingsService, SettingsSnapshot } from '../src/renderer/src/settings/SettingsService'
import type { SettingsPatch } from '../src/shared/settings/schema'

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
    expect(monaco.bracketPairColorization).toEqual({ enabled: true })
    expect(monaco.folding).toBe(true)
    expect(monaco.showFoldingControls).toBe('mouseover')
    expect(monaco.stickyScroll).toEqual({ enabled: false, maxLineCount: 5 })
    expect(monaco.minimap).toEqual({ enabled: false, side: 'right', renderCharacters: true, showSlider: 'mouseover' })
    expect(monaco.rulers).toEqual([])
    expect(monaco.wordWrap).toBe('off')
    expect(monaco.lineNumbers).toBe('on')
    expect(monaco.renderWhitespace).toBe('none')
    expect(monaco.renderLineHighlight).toBe('line')
    expect(monaco.acceptSuggestionOnEnter).toBe('off')
    expect(monaco.wordBasedSuggestions).toBe('off')
    expect(monaco.find).toEqual({ autoFindInSelection: 'multiline', seedSearchStringFromSelection: 'selection', loop: true, addExtraSpaceOnTop: false })
    options.dispose()
  })

  it('pushes every Monaco Advanced customization live to bound editors', () => {
    const { service, patch } = fakeSettings()
    const options = new EditorOptionsService(service)
    const applied: MonacoEditorOptions[] = []
    const binding = options.bindEditor({ updateOptions: next => { applied.push(next) } })
    expect(applied).toHaveLength(1)

    patch({
      'textEditor.monaco.selectedTextMatchMode': 'caseSensitive',
      'textEditor.monaco.selectionHighlightMultiline': true,
      'textEditor.monaco.occurrencesHighlight': 'singleFile',
      'textEditor.monaco.bracketPairColorization': false,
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
      'textEditor.monaco.wordWrapColumn': 120,
      'textEditor.monaco.wrappingIndent': 'deepIndent',
      'textEditor.monaco.autoClosingBrackets': 'never',
      'textEditor.monaco.autoClosingQuotes': 'always',
      'textEditor.monaco.autoSurround': 'brackets',
      'textEditor.monaco.autoIndent': 'full',
      'textEditor.monaco.emptySelectionClipboard': false,
      'textEditor.monaco.acceptSuggestionOnEnter': 'smart',
      'textEditor.monaco.wordBasedSuggestions': 'currentDocument',
      'textEditor.monaco.findLoop': false,
      'textEditor.monaco.autoFindInSelection': 'always'
    })

    const latest = applied.at(-1)!
    expect(latest.selectedTextMatchMode).toBe('caseSensitive')
    expect(latest.selectionHighlightMultiline).toBe(true)
    expect(latest.occurrencesHighlight).toBe('singleFile')
    expect(latest.bracketPairColorization).toEqual({ enabled: false })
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
    expect(latest.wordWrapColumn).toBe(120)
    expect(latest.wrappingIndent).toBe('deepIndent')
    expect(latest.autoClosingBrackets).toBe('never')
    expect(latest.autoClosingQuotes).toBe('always')
    expect(latest.autoSurround).toBe('brackets')
    expect(latest.autoIndent).toBe('full')
    expect(latest.emptySelectionClipboard).toBe(false)
    expect(latest.acceptSuggestionOnEnter).toBe('smart')
    expect(latest.wordBasedSuggestions).toBe('currentDocument')
    expect(latest.find).toEqual({ autoFindInSelection: 'always', seedSearchStringFromSelection: 'selection', loop: false, addExtraSpaceOnTop: false })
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

  it('covers every setting declared in monacoAdvancedSettings', () => {
    expect(monacoAdvancedSettings.length).toBe(48)
    const keys = monacoAdvancedSettings.map(def => def.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const def of monacoAdvancedSettings) {
      expect(def.page).toBe('textEditor.monacoAdvanced')
      expect(def.key.startsWith('textEditor.monaco.')).toBe(true)
    }
    vi.restoreAllMocks()
  })
})
