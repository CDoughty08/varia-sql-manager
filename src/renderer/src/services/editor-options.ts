import type { editor } from 'monaco-editor'
import type { SettingsValues } from '../../../shared/settings/catalog'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { SettingsService } from '../settings/SettingsService'

/**
 * The query editor's options from Tools › Options (Text Editor › General, Transact-SQL, Fonts and Colors, and Monaco
 * Advanced). `wordWrap`, `whitespace` and `lineNumbers` also feed the editorWordWrap, editorWhitespace and
 * editorLineNumbers context keys.
 */
export interface EditorOptions {
  readonly wordWrap: boolean
  readonly lineNumbers: boolean
  /** Edit › Advanced › View White Space. */
  readonly whitespace: boolean
  readonly fontSize: number
  readonly dragAndDrop: boolean
  readonly highlightCurrentLine: boolean
  /** Text Editor › General › Add a cursor with. */
  readonly multiCursorModifier: 'alt' | 'ctrlCmd'
  readonly selectionHighlight: boolean
  readonly selectedTextMatchMode: 'caseInsensitive' | 'caseSensitive' | 'findOptions'
  readonly selectionHighlightMultiline: boolean
  readonly occurrencesHighlight: 'off' | 'singleFile'
  readonly lineHighlightStyle: 'line' | 'gutter' | 'all' | 'none'
  readonly roundedSelection: boolean
  readonly cursorStyle: 'line' | 'line-thin' | 'block' | 'block-outline' | 'underline' | 'underline-thin'
  readonly cursorBlinking: 'blink' | 'smooth' | 'phase' | 'expand' | 'solid'
  readonly cursorSmoothCaretAnimation: 'off' | 'explicit' | 'on'
  readonly cursorWidth: number
  readonly cursorSurroundingLines: number
  readonly multiCursorPaste: 'spread' | 'full'
  readonly lineHeight: number
  readonly letterSpacing: number
  readonly fontLigatures: boolean
  readonly mouseWheelZoom: boolean
  readonly renderWhitespace: 'none' | 'boundary' | 'selection' | 'trailing' | 'all'
  readonly renderControlCharacters: boolean
  readonly rulerColumn: number
  readonly indentGuides: boolean
  readonly highlightActiveIndentGuide: boolean
  readonly bracketPairGuides: 'off' | 'active' | 'all'
  readonly folding: boolean
  readonly showFoldingControls: 'mouseover' | 'always' | 'never'
  readonly stickyScroll: boolean
  readonly stickyScrollMaxLines: number
  readonly minimapEnabled: boolean
  readonly minimapSide: 'right' | 'left'
  readonly minimapRenderCharacters: boolean
  readonly minimapShowSlider: 'mouseover' | 'always'
  readonly smoothScrolling: boolean
  readonly scrollBeyondLastLine: boolean
  readonly fastScrollSensitivity: number
  readonly lineNumbersStyle: 'on' | 'relative' | 'interval'
  readonly wordWrapMode: 'on' | 'wordWrapColumn' | 'bounded'
  readonly wordWrapColumn: number
  readonly wrappingIndent: 'none' | 'same' | 'indent' | 'deepIndent'
  readonly autoClosingBrackets: 'languageDefined' | 'always' | 'beforeWhitespace' | 'never'
  readonly autoClosingQuotes: 'languageDefined' | 'always' | 'beforeWhitespace' | 'never'
  readonly autoSurround: 'languageDefined' | 'quotes' | 'brackets' | 'never'
  readonly autoIndent: 'none' | 'keep' | 'brackets' | 'advanced' | 'full'
  readonly emptySelectionClipboard: boolean
  readonly acceptSuggestionOnEnter: 'off' | 'smart' | 'on'
  readonly wordBasedSuggestions: 'off' | 'currentDocument' | 'matchingDocuments'
  readonly findLoop: boolean
  readonly autoFindInSelection: 'never' | 'multiline' | 'always'
}
/** The Monaco editor options they map to. Bracket matching is DocumentService's: it also depends on the document. */
export interface MonacoEditorOptions {
  readonly wordWrap: 'off' | 'on' | 'wordWrapColumn' | 'bounded'
  readonly wordWrapColumn: number
  readonly wrappingIndent: 'none' | 'same' | 'indent' | 'deepIndent'
  readonly lineNumbers: 'off' | 'on' | 'relative' | 'interval'
  /** SSMS shows none unless View White Space is on or Monaco Advanced sets a mode. */
  readonly renderWhitespace: 'none' | 'boundary' | 'selection' | 'trailing' | 'all'
  readonly renderControlCharacters: boolean
  readonly fontSize: number
  readonly lineHeight: number
  readonly letterSpacing: number
  readonly fontLigatures: boolean
  readonly mouseWheelZoom: boolean
  readonly dragAndDrop: boolean
  readonly renderLineHighlight: 'line' | 'gutter' | 'all' | 'none'
  readonly roundedSelection: boolean
  readonly multiCursorModifier: 'alt' | 'ctrlCmd'
  readonly multiCursorPaste: 'spread' | 'full'
  readonly selectionHighlight: boolean
  readonly selectedTextMatchMode: 'caseInsensitive' | 'caseSensitive' | 'findOptions'
  readonly selectionHighlightMultiline: boolean
  readonly occurrencesHighlight: 'off' | 'singleFile'
  readonly cursorStyle: 'line' | 'line-thin' | 'block' | 'block-outline' | 'underline' | 'underline-thin'
  readonly cursorBlinking: 'blink' | 'smooth' | 'phase' | 'expand' | 'solid'
  readonly cursorSmoothCaretAnimation: 'off' | 'explicit' | 'on'
  readonly cursorWidth: number
  readonly cursorSurroundingLines: number
  readonly rulers: number[]
  readonly guides: { readonly indentation: boolean; readonly highlightActiveIndentation: boolean; readonly bracketPairs: boolean | 'active' }
  readonly folding: boolean
  readonly showFoldingControls: 'mouseover' | 'always' | 'never'
  readonly stickyScroll: { readonly enabled: boolean; readonly maxLineCount: number }
  readonly minimap: { readonly enabled: boolean; readonly side: 'right' | 'left'; readonly renderCharacters: boolean; readonly showSlider: 'mouseover' | 'always' }
  readonly smoothScrolling: boolean
  readonly scrollBeyondLastLine: boolean
  readonly fastScrollSensitivity: number
  readonly autoClosingBrackets: 'languageDefined' | 'always' | 'beforeWhitespace' | 'never'
  readonly autoClosingQuotes: 'languageDefined' | 'always' | 'beforeWhitespace' | 'never'
  readonly autoSurround: 'languageDefined' | 'quotes' | 'brackets' | 'never'
  readonly autoIndent: 'none' | 'keep' | 'brackets' | 'advanced' | 'full'
  readonly emptySelectionClipboard: boolean
  readonly acceptSuggestionOnEnter: 'off' | 'smart' | 'on'
  readonly wordBasedSuggestions: 'off' | 'currentDocument' | 'matchingDocuments'
  readonly find: { readonly autoFindInSelection: 'never' | 'multiline' | 'always'; readonly seedSearchStringFromSelection: 'selection'; readonly loop: boolean; readonly addExtraSpaceOnTop: false }
}
type OptionsTarget = Pick<editor.IStandaloneCodeEditor,
  'updateOptions' | 'getModel' | 'setModel' | 'saveViewState' | 'restoreViewState' | 'hasTextFocus' | 'focus'>

const fromSettings = (values: SettingsValues): EditorOptions => ({
  wordWrap: values['textEditor.sql.wordWrap'],
  lineNumbers: values['textEditor.sql.lineNumbers'],
  whitespace: values['textEditor.sql.viewWhiteSpace'],
  fontSize: values['environment.fonts.editorFontSize'],
  dragAndDrop: values['textEditor.dragAndDrop'],
  highlightCurrentLine: values['textEditor.highlightCurrentLine'],
  multiCursorModifier: values['textEditor.multiCursorModifier'],
  selectionHighlight: values['textEditor.monaco.selectionHighlight'],
  selectedTextMatchMode: values['textEditor.monaco.selectedTextMatchMode'],
  selectionHighlightMultiline: values['textEditor.monaco.selectionHighlightMultiline'],
  occurrencesHighlight: values['textEditor.monaco.occurrencesHighlight'],
  lineHighlightStyle: values['textEditor.monaco.lineHighlightStyle'],
  roundedSelection: values['textEditor.monaco.roundedSelection'],
  cursorStyle: values['textEditor.monaco.cursorStyle'],
  cursorBlinking: values['textEditor.monaco.cursorBlinking'],
  cursorSmoothCaretAnimation: values['textEditor.monaco.cursorSmoothCaretAnimation'],
  cursorWidth: values['textEditor.monaco.cursorWidth'],
  cursorSurroundingLines: values['textEditor.monaco.cursorSurroundingLines'],
  multiCursorPaste: values['textEditor.monaco.multiCursorPaste'],
  lineHeight: values['textEditor.monaco.lineHeight'],
  letterSpacing: values['textEditor.monaco.letterSpacing'],
  fontLigatures: values['textEditor.monaco.fontLigatures'],
  mouseWheelZoom: values['textEditor.monaco.mouseWheelZoom'],
  renderWhitespace: values['textEditor.monaco.renderWhitespace'],
  renderControlCharacters: values['textEditor.monaco.renderControlCharacters'],
  rulerColumn: values['textEditor.monaco.rulerColumn'],
  indentGuides: values['textEditor.monaco.indentGuides'],
  highlightActiveIndentGuide: values['textEditor.monaco.highlightActiveIndentGuide'],
  bracketPairGuides: values['textEditor.monaco.bracketPairGuides'],
  folding: values['textEditor.monaco.folding'],
  showFoldingControls: values['textEditor.monaco.showFoldingControls'],
  stickyScroll: values['textEditor.monaco.stickyScroll'],
  stickyScrollMaxLines: values['textEditor.monaco.stickyScrollMaxLines'],
  minimapEnabled: values['textEditor.monaco.minimapEnabled'],
  minimapSide: values['textEditor.monaco.minimapSide'],
  minimapRenderCharacters: values['textEditor.monaco.minimapRenderCharacters'],
  minimapShowSlider: values['textEditor.monaco.minimapShowSlider'],
  smoothScrolling: values['textEditor.monaco.smoothScrolling'],
  scrollBeyondLastLine: values['textEditor.monaco.scrollBeyondLastLine'],
  fastScrollSensitivity: values['textEditor.monaco.fastScrollSensitivity'],
  lineNumbersStyle: values['textEditor.monaco.lineNumbersStyle'],
  wordWrapMode: values['textEditor.monaco.wordWrapMode'],
  wordWrapColumn: values['textEditor.monaco.wordWrapColumn'],
  wrappingIndent: values['textEditor.monaco.wrappingIndent'],
  autoClosingBrackets: values['textEditor.monaco.autoClosingBrackets'],
  autoClosingQuotes: values['textEditor.monaco.autoClosingQuotes'],
  autoSurround: values['textEditor.monaco.autoSurround'],
  autoIndent: values['textEditor.monaco.autoIndent'],
  emptySelectionClipboard: values['textEditor.monaco.emptySelectionClipboard'],
  acceptSuggestionOnEnter: values['textEditor.monaco.acceptSuggestionOnEnter'],
  wordBasedSuggestions: values['textEditor.monaco.wordBasedSuggestions'],
  findLoop: values['textEditor.monaco.findLoop'],
  autoFindInSelection: values['textEditor.monaco.autoFindInSelection']
})
const same = (a: EditorOptions, b: EditorOptions) => (Object.keys(a) as (keyof EditorOptions)[]).every(key => a[key] === b[key])

/** The query editor's options, backed by settings: commands toggle them there, and every change reaches bound editors. */
export class EditorOptionsService extends SnapshotStore<EditorOptions> implements Disposable {
  private readonly unsubscribe: () => void
  constructor(private readonly settings: SettingsService) {
    super(fromSettings(settings.getSnapshot().values))
    this.unsubscribe = settings.subscribe(() => {
      const next = fromSettings(settings.getSnapshot().values)
      if (!same(next, this.getSnapshot())) this.publish(next)
    })
  }
  // The toggles are saved, or apply for this session when the save fails; they never throw.
  /** Edit › Advanced › Word Wrap (Alt+Z). */
  toggleWordWrap(): Promise<void> { return this.settings.toggle('textEditor.sql.wordWrap') }
  /** Edit › Advanced › View White Space. */
  toggleWhitespace(): Promise<void> { return this.settings.toggle('textEditor.sql.viewWhiteSpace') }
  /** The palette's Toggle Line Numbers; Options has the same setting. */
  toggleLineNumbers(): Promise<void> { return this.settings.toggle('textEditor.sql.lineNumbers') }
  /** What a new editor is created with, so its first frame is already right. */
  monacoOptions(): MonacoEditorOptions {
    const options = this.getSnapshot()
    return {
      wordWrap: options.wordWrap ? options.wordWrapMode : 'off',
      wordWrapColumn: options.wordWrapColumn,
      wrappingIndent: options.wrappingIndent,
      lineNumbers: options.lineNumbers ? options.lineNumbersStyle : 'off',
      renderWhitespace: options.whitespace ? 'all' : options.renderWhitespace,
      renderControlCharacters: options.renderControlCharacters,
      fontSize: options.fontSize,
      // Monaco treats 0 < lineHeight < 8 as an em multiplier rather than pixels (MINIMUM_LINE_HEIGHT = 8).
      lineHeight: options.lineHeight > 0 ? Math.max(8, options.lineHeight) : 0,
      letterSpacing: options.letterSpacing,
      fontLigatures: options.fontLigatures,
      mouseWheelZoom: options.mouseWheelZoom,
      dragAndDrop: options.dragAndDrop,
      renderLineHighlight: options.highlightCurrentLine ? options.lineHighlightStyle : 'none',
      roundedSelection: options.roundedSelection,
      multiCursorModifier: options.multiCursorModifier,
      multiCursorPaste: options.multiCursorPaste,
      selectionHighlight: options.selectionHighlight,
      selectedTextMatchMode: options.selectedTextMatchMode,
      selectionHighlightMultiline: options.selectionHighlightMultiline,
      occurrencesHighlight: options.occurrencesHighlight,
      cursorStyle: options.cursorStyle,
      cursorBlinking: options.cursorBlinking,
      cursorSmoothCaretAnimation: options.cursorSmoothCaretAnimation,
      cursorWidth: options.cursorWidth,
      cursorSurroundingLines: options.cursorSurroundingLines,
      rulers: options.rulerColumn > 0 ? [options.rulerColumn] : [],
      guides: {
        indentation: options.indentGuides,
        highlightActiveIndentation: options.indentGuides && options.highlightActiveIndentGuide,
        bracketPairs: options.bracketPairGuides === 'all' ? true : options.bracketPairGuides === 'active' ? 'active' : false
      },
      folding: options.folding,
      showFoldingControls: options.showFoldingControls,
      stickyScroll: { enabled: options.stickyScroll, maxLineCount: options.stickyScrollMaxLines },
      minimap: {
        enabled: options.minimapEnabled,
        side: options.minimapSide,
        renderCharacters: options.minimapRenderCharacters,
        showSlider: options.minimapShowSlider
      },
      smoothScrolling: options.smoothScrolling,
      scrollBeyondLastLine: options.scrollBeyondLastLine,
      fastScrollSensitivity: options.fastScrollSensitivity,
      autoClosingBrackets: options.autoClosingBrackets,
      autoClosingQuotes: options.autoClosingQuotes,
      autoSurround: options.autoSurround,
      autoIndent: options.autoIndent,
      emptySelectionClipboard: options.emptySelectionClipboard,
      acceptSuggestionOnEnter: options.acceptSuggestionOnEnter,
      wordBasedSuggestions: options.wordBasedSuggestions,
      find: {
        autoFindInSelection: options.autoFindInSelection,
        seedSearchStringFromSelection: 'selection',
        loop: options.findLoop,
        addExtraSpaceOnTop: false
      }
    }
  }
  /** Applies the options to an editor now and after every change. */
  bindEditor(editor: OptionsTarget, transform?: (options: MonacoEditorOptions) => MonacoEditorOptions): Disposable {
    let autoIndent: MonacoEditorOptions['autoIndent'] | undefined
    const apply = () => {
      const next = this.monacoOptions()
      const options = transform ? transform(next) : next
      const refreshCaret = autoIndent !== undefined && autoIndent !== options.autoIndent
      autoIndent = options.autoIndent
      editor.updateOptions(options)
      // Monaco 0.58 caches autoIndent in CursorConfiguration but omits it from shouldRecreate.
      // Reattach only on a change. The same model keeps its undo stack and the view keeps all carets.
      if (!refreshCaret) return
      const model = editor.getModel()
      if (!model) return
      const view = editor.saveViewState(), focused = editor.hasTextFocus()
      editor.setModel(null)
      editor.setModel(model)
      if (view) editor.restoreViewState(view)
      if (focused) editor.focus()
    }
    apply()
    const unsubscribe = this.subscribe(apply)
    return { dispose: unsubscribe }
  }
  dispose(): void {
    this.unsubscribe()
    this.clearListeners()
  }
}
