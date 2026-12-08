// Enter and IntelliSense in SQL editors. With Accept IntelliSense suggestion on Enter set to Smart (the default), Enter accepts
// the highlighted suggestion, except in a list that opened by itself when accepting would only keep the word already typed:
// - the suggestion is that word, differing at most in case or quoting (a typed `total` stays `total`, not `[Total]`), unless
//   the word needs its quotes (a typed `user` becomes `[User]`, since USER is reserved);
// - the word may be a new name (a table's alias, a select item's alias, a declared variable...) and the user has not moved
//   through the list, so `FROM dbo.Orders o` never becomes `ORDER BY`. A single letter is always such a name; a longer word that
//   starts a keyword which can follow there (`wh` for WHERE) is not, nor is a reserved keyword.
// Then Enter starts a new line. Tab always accepts, and so does Enter in a list opened with Ctrl+Space. Like Monaco's own
// Smart, this is decided when a suggestion is focused, against the word as it is then; while Monaco waits for a list's next
// answer it keeps the last decision.
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { Disposable } from '../core/types'
import { monacoKeyCodes, type BridgeMonaco } from '../editor/keybinding-bridge'

/** Set on a SQL editor while its focused suggestion would only keep the typed word, with Enter on Smart. */
export const suggestKeepsWordContextKey = 'variaSuggestKeepsWord'
export const suggestEnterNewLineCommand = 'varia.suggestEnterNewLine'
/** Where Monaco's own Enter would accept the suggestion: a rule added through Monaco's API outranks that default. */
export const suggestEnterNewLineWhen = `${suggestKeepsWordContextKey} && suggestWidgetVisible && suggestWidgetHasFocusedSuggestion && textInputFocus && !editorReadonly`

/** The editor parts the Enter rule uses, so tests can pass a fake. Query editors are standalone ones, which add context keys. */
export type SuggestEnterEditor = Pick<Monaco.editor.ICodeEditor, 'getModel' | 'getOption' | 'getPosition' | 'hasTextFocus' | 'trigger'>
  & Partial<Pick<Monaco.editor.ICodeEditor, 'getContribution'> & Pick<Monaco.editor.IStandaloneCodeEditor, 'createContextKey'>>
export interface SuggestEnterMonaco {
  readonly editor: BridgeMonaco['editor'] & { getEditors(): readonly SuggestEnterEditor[] }
}
/** What watching a list reads; partial, since the providers' tests pass partial Monaco fakes. */
export interface SuggestListMonaco {
  readonly editor?: { getEditors?(): readonly SuggestEnterEditor[]; readonly EditorOption?: { readonly acceptSuggestionOnEnter: Monaco.editor.EditorOption.acceptSuggestionOnEnter } }
}
/**
 * The suggest widget's focus event and the suggest model's state, which Monaco's own Smart reads too
 * (`SuggestController.widget`, `SuggestController.model`). They are not public API: tests/monaco-keybindings.test.ts fails
 * when a Monaco upgrade moves them.
 */
export const suggestControllerId = 'editor.contrib.suggestController'
/** `SuggestModel.state` for a list opened with Ctrl+Space (Monaco's `State.Manual`). */
const manualState = 1
interface FocusedSuggestion { readonly item: { readonly completion: Monaco.languages.CompletionItem; readonly editStart?: Monaco.IPosition }; readonly index: number }
interface SuggestWidgetEvents { onDidFocus(listener: (focused: FocusedSuggestion) => void): Monaco.IDisposable; onDidHide?(listener: () => void): Monaco.IDisposable }
interface SuggestControllerParts { readonly widget?: { readonly value?: Partial<SuggestWidgetEvents> }; readonly model?: { readonly state?: number } }

/**
 * Enter in an editor whose focused suggestion would only keep the typed word closes the list and types a new line, as Enter
 * with no list open would (Monaco's `type` applies its Enter indentation rules).
 */
export function registerSuggestEnter(monaco: SuggestEnterMonaco): Disposable {
  // Monaco dispatches the rule only from an editor's own text, so the editor with text focus is the one Enter was pressed in.
  const command = monaco.editor.registerCommand(suggestEnterNewLineCommand, () => {
    const editor = monaco.editor.getEditors().find(editor => editor.hasTextFocus())
    if (!editor) return
    editor.trigger('keyboard', 'hideSuggestWidget', undefined)
    editor.trigger('keyboard', 'type', { text: '\n' })
  })
  try {
    const rule = monaco.editor.addKeybindingRules([{ keybinding: monacoKeyCodes.enter!, command: suggestEnterNewLineCommand, when: suggestEnterNewLineWhen }])
    return { dispose: () => { rule.dispose(); command.dispose() } }
  } catch (error) { command.dispose(); throw error }
}

/** Where a new name may be written: the keywords that can follow there, and the dialect's reserved keywords. */
export interface NameSite { readonly followers: readonly string[]; readonly reserved: ReadonlySet<string> }
/** A dialect's names: its reserved keywords, and what a name that needs no quotes looks like. */
export interface DialectNames { readonly reserved: ReadonlySet<string>; readonly plain: RegExp }
interface Listed { readonly names: DialectNames; readonly site?: NameSite }
/** The suggestions a SQL provider listed, with their dialect's names and the new-name site they were listed at. */
const listed = new WeakMap<object, Listed>()
/** Marks a SQL provider's list for Enter, with its dialect's names and the new-name site it was made at, if any. */
export function markListed(suggestions: readonly Monaco.languages.CompletionItem[], names: DialectNames, site?: NameSite): void {
  const entry: Listed = site ? { names, site } : { names }
  for (const suggestion of suggestions) listed.set(suggestion, entry)
}
/** Suggestions whose name the dialect matches case-sensitively (BigQuery's tables and datasets): another case is another name. */
const exactCase = new WeakSet<object>()
/** Marks a suggestion whose name is matched case-sensitively, so a typed word in another case is not kept for it. */
export function markExactCase<T extends Monaco.languages.CompletionItem>(suggestion: T): T { exactCase.add(suggestion); return suggestion }

const quoted = (text: string) => /^[[`"]/.test(text)
/**
 * A word whose opening bracket, double quote or backtick is not closed yet (`[Tot` before an auto-closed `]`). Enter there
 * never keeps the word: a new line would split the name, and accepting completes it and steps past the closing quote.
 */
export function unclosed(word: string): boolean {
  if (word.startsWith('[')) return (/\]+$/.exec(word.slice(1))?.[0].length ?? 0) % 2 === 0
  if (word.startsWith('"')) return (/"+$/.exec(word.slice(1))?.[0].length ?? 0) % 2 === 0
  if (word.startsWith('`')) return word.length < 2 || !word.endsWith('`') || /(^|[^\\])(\\\\)*\\`$/.test(word.slice(1))
  return false
}

/** Whether `word`, as typed (quotes included), reads as a new name at `site` rather than the start of a keyword. */
export function readsAsNewName(site: NameSite, word: string): boolean {
  if (!word) return false
  if (quoted(word)) return !unclosed(word)
  const upper = word.toUpperCase()
  if (site.reserved.has(upper)) return false
  return [...upper].length === 1 || !site.followers.some(follower => follower.startsWith(upper))
}

/** The focused suggestion's situation: the word it would replace, as typed so far. */
export interface SuggestFocus {
  readonly word: string
  /** The list was opened with Ctrl+Space: Enter then accepts, as with Monaco's own Smart. */
  readonly manual: boolean
  /** The user moved through the list since the word last changed. */
  readonly moved: boolean
}

/**
 * Whether accepting `completion` would only re-case or re-quote the typed word: the same name, inserting nothing else and
 * adding no quotes the name needs (a typed `user` is accepted as `[User]`, since USER is reserved; a typed `select` keeps
 * its spelling rather than becoming `SELECT`).
 */
function onlyRespells(completion: Monaco.languages.CompletionItem, word: string, names: DialectNames): boolean {
  if (completion.insertTextRules || completion.additionalTextEdits?.length || unclosed(word)) return false
  const keepCase = exactCase.has(completion)
  if (bareName(completion.insertText, keepCase) !== bareName(word, keepCase)) return false
  const addsQuotes = quoted(completion.insertText) && !quoted(word)
  return !addsQuotes || (names.plain.test(word) && !names.reserved.has(word.toUpperCase()))
}

/** Whether Enter keeps the typed word rather than accepting this focused suggestion. */
export function keepsTypedWord(completion: Monaco.languages.CompletionItem, focus: SuggestFocus): boolean {
  const entry = listed.get(completion)
  if (focus.manual || !focus.word || !entry) return false
  if (onlyRespells(completion, focus.word, entry.names)) return true
  return !!entry.site && !focus.moved && readsAsNewName(entry.site, focus.word)
}

/**
 * The text the focused suggestion would replace, from where its edit starts to the caret, with the opening backtick when the
 * edit starts just inside one (BigQuery's edits start after it), so a word inside backticks reads as quoted.
 */
function wordBeforeCaret(editor: SuggestEnterEditor, start: Monaco.IPosition | undefined): string {
  const position = editor.getPosition(), model = editor.getModel()
  if (!start || !position || !model || start.lineNumber !== position.lineNumber || start.column > position.column) return ''
  const before = model.getLineContent(start.lineNumber).slice(0, start.column - 1)
  const opens = before.endsWith('`') && (before.replace(/\\[\\`]/g, '').match(/`/g)?.length ?? 0) % 2 === 1
  return (opens ? '`' : '') + model.getValueInRange({ startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: position.lineNumber, endColumn: position.column })
}

const watched = new WeakSet<SuggestEnterEditor>()

/**
 * Before a provider returns a list, makes sure each editor showing `model` keeps its Enter key in step with the focused
 * suggestion. An editor is watched once, for its lifetime (its suggest widget's events end with it).
 */
export function watchSuggestFocus(monaco: SuggestListMonaco, model: Monaco.editor.ITextModel): void {
  const option = monaco.editor?.EditorOption?.acceptSuggestionOnEnter
  if (option === undefined) return
  for (const editor of monaco.editor?.getEditors?.() ?? []) {
    if (editor.getModel() !== model || watched.has(editor) || !editor.createContextKey || !editor.getContribution) continue
    const controller = editor.getContribution(suggestControllerId) as SuggestControllerParts | null
    const widget = controller?.widget?.value
    if (!widget?.onDidFocus) continue
    watched.add(editor)
    const key = editor.createContextKey<boolean>(suggestKeepsWordContextKey, false)
    // A focus change while the text stays the same is the user moving through the list; typing refocuses the first item.
    let version: number | undefined, focused = -1, moved = false
    widget.onDidFocus(({ item, index }) => {
      const now = editor.getModel()?.getVersionId()
      if (now !== version) { version = now; moved = false } else if (focused >= 0 && index !== focused) moved = true
      focused = index
      key.set(editor.getOption(option) === 'smart'
        && keepsTypedWord(item.completion, { word: wordBeforeCaret(editor, item.editStart), manual: controller?.model?.state === manualState, moved }))
    })
    widget.onDidHide?.(() => { key.set(false); version = undefined; focused = -1; moved = false })
  }
}

/**
 * A name without its enclosing brackets, double quotes or backticks, for comparing what accepting inserts with what was
 * typed. Only a closed pair is removed: `[Tot`, and `test` followed by the backtick it steps past, are not bare names.
 */
export function bareName(value: string, keepCase = false): string {
  const enclosed = value.length > 1 && ((value.startsWith('[') && value.endsWith(']')) || (value.startsWith('"') && value.endsWith('"')) || (value.startsWith('`') && value.endsWith('`')))
  const bare = (enclosed ? value.slice(1, -1) : value).replaceAll(']]', ']').replaceAll('""', '"').replaceAll('\\`', '`')
  return keepCase ? bare : bare.toLowerCase()
}
