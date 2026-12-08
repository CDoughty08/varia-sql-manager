// Enter and IntelliSense in SQL editors. With Accept IntelliSense suggestion on Enter set to Smart (the default), Enter accepts
// the highlighted suggestion, except when accepting would only keep the word already typed:
// - the suggestion is that word, differing at most in case or quoting (a typed `total` stays `total`, not `[Total]`);
// - the word may be a new name (a table's alias, a select item's alias, a declared variable...) and the suggestion is the one
//   the list opened on, so `FROM dbo.Orders o` never becomes `ORDER BY`. A suggestion the user arrowed to is accepted.
// Then Enter starts a new line. Tab always accepts. Like Monaco's own Smart, this is decided for the focused suggestion.
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { Disposable } from '../core/types'
import { monacoKeyCodes, type BridgeMonaco } from '../editor/keybinding-bridge'

/** Set on a SQL editor while its focused suggestion would only keep the typed word, with Enter on Smart. */
export const suggestKeepsWordContextKey = 'variaSuggestKeepsWord'
export const suggestEnterNewLineCommand = 'varia.suggestEnterNewLine'
/** Where Monaco's own Enter would accept the suggestion: a rule added through Monaco's API outranks that default. */
export const suggestEnterNewLineWhen = `${suggestKeepsWordContextKey} && suggestWidgetVisible && suggestWidgetHasFocusedSuggestion && textInputFocus && !editorReadonly`

/** The editor parts the Enter rule uses, so tests can pass a fake. Query editors are standalone ones, which add context keys. */
export type SuggestEnterEditor = Pick<Monaco.editor.ICodeEditor, 'getModel' | 'getOption' | 'hasTextFocus' | 'trigger'>
  & Partial<Pick<Monaco.editor.ICodeEditor, 'getContribution'> & Pick<Monaco.editor.IStandaloneCodeEditor, 'createContextKey'>>
export interface SuggestEnterMonaco {
  readonly editor: BridgeMonaco['editor'] & { getEditors(): readonly SuggestEnterEditor[] }
}
/** What watching a list reads; partial, since the providers' tests pass partial Monaco fakes. */
export interface SuggestListMonaco {
  readonly editor?: { getEditors?(): readonly SuggestEnterEditor[]; readonly EditorOption?: { readonly acceptSuggestionOnEnter: Monaco.editor.EditorOption.acceptSuggestionOnEnter } }
}
/**
 * The suggest widget's focus event, which Monaco's own Smart reads too (`SuggestController.widget`). It is not public API:
 * tests/monaco-keybindings.test.ts fails when a Monaco upgrade moves it.
 */
export const suggestControllerId = 'editor.contrib.suggestController'
interface FocusedSuggestion { readonly item: { readonly completion: object }; readonly index: number }
interface SuggestWidgetEvents { onDidFocus(listener: (focused: FocusedSuggestion) => void): Monaco.IDisposable; onDidHide?(listener: () => void): Monaco.IDisposable }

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

/** Suggestions that are the typed word, differing at most in case or quoting. */
const typedWord = new WeakSet<object>()
/** Suggestions listed for a word that may be a new name. */
const newName = new WeakSet<object>()
/** Marks a suggestion that accepting would only re-case or re-quote the typed word. */
export function markTypedWord(suggestion: Monaco.languages.CompletionItem): void { typedWord.add(suggestion) }
/** Marks a list's suggestions as made for a word that may be a new name. */
export function markNewName(suggestions: readonly Monaco.languages.CompletionItem[]): void { for (const suggestion of suggestions) newName.add(suggestion) }

/** Whether Enter keeps the typed word for this focused suggestion: index 0 is the one the list opened on. */
export function keepsTypedWord(completion: object, index: number): boolean {
  return typedWord.has(completion) || (index === 0 && newName.has(completion))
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
    const widget = (editor.getContribution(suggestControllerId) as { widget?: { value?: Partial<SuggestWidgetEvents> } } | null)?.widget?.value
    if (!widget?.onDidFocus) continue
    watched.add(editor)
    const key = editor.createContextKey<boolean>(suggestKeepsWordContextKey, false)
    widget.onDidFocus(({ item, index }) => key.set(editor.getOption(option) === 'smart' && keepsTypedWord(item.completion, index)))
    widget.onDidHide?.(() => key.set(false))
  }
}

/** A name without brackets, double quotes or backticks, for comparing what accepting inserts with what was typed. */
export function bareName(value: string): string {
  return value.replace(/^[[`"]|[\]`"]$/g, '').replaceAll(']]', ']').replaceAll('""', '"').toLowerCase()
}
