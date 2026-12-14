// Enter and IntelliSense in SQL editors. With Accept IntelliSense suggestion on Enter set to Smart (the default), Enter accepts
// the highlighted suggestion, except in a list that opened by itself when accepting would not just finish the word being typed:
// - the suggestion is that word, differing at most in case or quoting (a typed `total` stays `total`, not `[Total]`), unless
//   the word needs its quotes (a typed `user` becomes `[User]`, since USER is reserved);
// - the suggestion does not start with the word: Monaco's fuzzy match (`name` finding DB_NAME, `TRAN` finding TRUNCATE) is
//   only a guess at another word;
// - the word is already a whole keyword or type (`TRY`, `DATE`, `INT64`) and the suggestion is not that word continued by
//   more words (`ORDER` to ORDER BY), so `END TRY` never becomes TRY_CAST nor `DATE` DATEADD; where only a name can go
//   (after a dot, a table after FROM) such a word is a name's start, so `t.order` still accepts OrderId;
// - the word is a single letter, except after a dot (`SELECT a, b, c` never becomes COUNT, nor `UPDATE o` a table);
//   where only a type goes, only a type's name is whole, so `DECLARE @x in` accepts INT;
// - nothing is typed yet, except just after a dot (a closing backtick never accepts the list's first item);
// - the word may be a new name (a table's alias, a select item's alias, a declared variable...), so `FROM dbo.Orders o` never
//   becomes `ORDER BY`. A single letter is always such a name; a longer word that starts a keyword which can follow there
//   (`wh` for WHERE) is not, nor is a reserved keyword, and there Enter accepts only such a following keyword;
// - the word follows a finished value (`WHERE x = 1 un`, `ORDER BY a ro`), where only a keyword can come next, and the
//   suggestion is a function or a name (UNICODE, ROW_NUMBER, a column).
// Then Enter starts a new line. Tab always accepts, and so does Enter in a list opened with Ctrl+Space or once the user has
// moved through the list. Like Monaco's own Smart, this is decided when a suggestion is focused, against the word as it is
// then; while Monaco waits for a list's next answer it keeps the last decision.
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { Disposable } from '../core/types'
import { windows } from '../core/windows'
import type { OpenBlocks } from '../../../shared/completion/model'
import { monacoKeyCodes, type BridgeMonaco } from '../editor/keybinding-bridge'

/** Set on a SQL editor while its focused suggestion would only keep the typed word, with Enter on Smart. */
export const suggestKeepsWordContextKey = 'variaSuggestKeepsWord'
export const suggestEnterNewLineCommand = 'varia.suggestEnterNewLine'
/** Where Monaco's own Enter would accept the suggestion: a rule added through Monaco's API outranks that default. */
export const suggestEnterNewLineWhen = `${suggestKeepsWordContextKey} && suggestWidgetVisible && suggestWidgetHasFocusedSuggestion && textInputFocus && !editorReadonly`

/** The editor parts the Enter rule uses, so tests can pass a fake. Query editors are standalone ones, which add context keys. */
export type SuggestEnterEditor = Pick<Monaco.editor.ICodeEditor, 'getModel' | 'getOption' | 'getPosition' | 'hasTextFocus' | 'trigger'>
  & Partial<Pick<Monaco.editor.ICodeEditor, 'getContribution' | 'onDidChangeModelContent' | 'getContainerDomNode'> & Pick<Monaco.editor.IStandaloneCodeEditor, 'createContextKey'>>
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
  // This direct editor lookup must use the same input window as Monaco’s own command dispatch.
  const command = monaco.editor.registerCommand(suggestEnterNewLineCommand, () => {
    const editor = windows.editorsForInput(monaco.editor.getEditors()).find(editor => editor.hasTextFocus())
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
/**
 * A dialect's names: its reserved keywords, what a name that needs no quotes looks like, the words that are whole keywords
 * or types (upper case), which a typed word keeps rather than becoming a longer suggestion, its type names, and the keywords
 * that can come first where only a name goes (`MERGE INTO`), which are kept there too.
 */
export interface DialectNames {
  readonly reserved: ReadonlySet<string>; readonly plain: RegExp; readonly complete: ReadonlySet<string>
  readonly types: ReadonlySet<string>; readonly openers: ReadonlySet<string>
  /** The keywords that can follow a finished value (operators, clauses, ASC, DESC), ranked above functions there. */
  readonly operandFollowers: ReadonlySet<string>
  /** The keywords that start a statement, ranked first where the language service says one may start. */
  readonly statementStarters: ReadonlySet<string>
}
/** Where a list was made: the new-name site, if any; whether only a name can go there; whether its word is inside backticks. */
export interface ListedAt {
  readonly site?: NameSite | undefined; readonly namesOnly?: boolean; readonly typesOnly?: boolean; readonly quoted?: boolean
  /** The Monaco kind of the provider's keywords. */
  readonly keywordKind?: number
  /** The word follows a finished value (`valueEndBefore`), where only a keyword can come next. */
  readonly afterValue?: boolean
  /** The word follows IS or IS NOT, where only NULL, NOT, TRUE, FALSE, UNKNOWN or DISTINCT can come next. */
  readonly afterIs?: boolean
  /** Only the listed keywords can go there (a column's options, a trigger's events), so no other keyword is a whole word. */
  readonly keywordsOnly?: boolean
}
interface Listed extends ListedAt { readonly names: DialectNames }
/** The suggestions a SQL provider listed, with their dialect's names and the new-name site they were listed at. */
const listed = new WeakMap<object, Listed>()
/**
 * Marks a SQL provider's list for Enter, with its dialect's names and where it was made: the new-name site, if any; whether only
 * a name can go there (a table after FROM, a column after a dot), where a typed `order` is the start of `OrderId`, not a
 * keyword; and whether the word is inside backticks, which only the provider's reader can tell (a backtick in a string is no quote).
 */
export function markListed(suggestions: readonly Monaco.languages.CompletionItem[], names: DialectNames, at: ListedAt = {}): void {
  const entry: Listed = { names, ...at }
  for (const suggestion of suggestions) listed.set(suggestion, entry)
}
/**
 * Ranks first the keywords Enter would accept: one that can follow at a new-name site and starts with the typed word (`fr` for
 * FROM rather than FROM_BASE32), and one whose first word is the typed word (`GROUP` for GROUP BY rather than GROUPING).
 * After a finished value, a keyword that can come next (an operator, a clause; ASC or DESC only where the provider says one can
 * follow; after IS only NULL, NOT, TRUE, FALSE, UNKNOWN and DISTINCT) joins them once two letters are typed (`IS nul` for NULL
 * rather than NULLIF, `ORDER BY a de` for DESC rather than DENSE_RANK). In a CASE open at the word's level its own words go first
 * after a value, and WHEN also right after CASE (`THEN 1 wh` is WHEN, not WHERE); at a MERGE's top level WHEN goes first. Where
 * the language service says a statement may start, its keywords go first too (`WHERE x = 1⏎se` for SELECT rather than
 * SERVERPROPERTY); while a query or DML statement may go on, its clauses go before them (`⏎gr` is GROUP BY, not GRANT) and its
 * other followers after them (`⏎co` is COMMIT, not COLLATE). Where an expression starts (`SELECT TOP 10 co`), nothing moves.
 * Monaco orders equally good matches by sort text; a leading 0 is the providers' exact-match rank, and the keywords keep their
 * order among themselves. Returns what the text before the word ends with, as `valueEndBefore` reads it.
 */
export function rankKeywordsFirst(suggestions: readonly Monaco.languages.CompletionItem[], kinds: SuggestKinds, word: string, at: RankAt = {}): ValueEnd {
  const after = at.before !== undefined && at.names ? valueEndBefore(at.before, at.names) : undefined
  const typed = plainUpper(word), followers = at.followers
  if (!typed) return after
  const letters = [...typed].length
  const blocks = at.blocks ?? {}
  // In an open CASE or at a MERGE's top level no statement starts at a line break: `THEN 'a'⏎wh` is WHEN, not WHILE.
  const starts = at.statementMayStart && !blocks.caseOpen && !blocks.mergeOpen
  const afterCase = at.before !== undefined && wordBefore(at.before, at.before.length) === 'CASE'
  const first0 = (suggestion: Monaco.languages.CompletionItem, tier: string) => { suggestion.sortText = `0${tier}${suggestion.sortText!.slice(1)}` }
  for (const suggestion of suggestions) {
    if (suggestion.kind !== kinds.keyword || !suggestion.sortText) continue
    const name = suggestedNames(suggestion).full, first = name.split(' ')[0]!
    const prefix = letters > 1 && name.startsWith(typed)
    if (prefix && blocks.caseOpen && caseWords.has(first) && (after === 'value' || (afterCase && first === 'WHEN'))) { first0(suggestion, '\u0000'); continue }
    if (prefix && blocks.mergeOpen && !blocks.caseOpen && first === 'WHEN') { first0(suggestion, '\u0000'); continue }
    // What the statement may still take on a new line (a FETCH's INTO, OFFSET's FETCH or OPTION) goes before the statement keywords.
    // Ahead of the statement starters too, so `⏎op` keeps OPTION whatever statement came before the query.
    if (prefix && at.lineKeywords?.includes(name)) { first0(suggestion, '\u0000\u0000'); continue }
    // Where a statement may also start, a query's clause at its table source (`FROM dbo.T⏎wh` is WHERE, not WHILE) goes before the
    // statement keywords, and its other followers (EXCEPT, `WITH (NOLOCK)`) after them, as does every follower of a FROM that is
    // no query's (`CREATE LOGIN [d\u] FROM WINDOWS⏎cr` is CREATE).
    if (starts && prefix && followers?.includes(first)) { first0(suggestion, at.continuesQuery && clauseOpeners.has(first) ? '\u0000\u0000' : '\u0003'); continue }
    if (starts && prefix && at.names?.statementStarters.has(first)) { first0(suggestion, at.continuesQuery ? '\u0002' : '\u0000'); continue }
    if (first === typed || (followers?.includes(first) && first.startsWith(typed))) { first0(suggestion, ''); continue }
    if (!prefix) continue
    const sorts = (first !== 'ASC' && first !== 'DESC') || !!blocks.sortsFollow
    // A CASE's words move only inside one (above), except a MERGE's THEN: `ON t.id = u.id⏎wh` is WHERE, not WHEN.
    const next = after === 'is' ? isFollowers.has(first)
      : after === 'value' && sorts && !!at.names?.operandFollowers.has(first) && (!caseWords.has(first) || (!!blocks.mergeOpen && first === 'THEN'))
    if (!next) continue
    first0(suggestion, !starts || !at.continuesQuery ? '' : clauseOpeners.has(first) ? '\u0001' : '\u0003')
  }
  return after
}
/** A CASE expression's own words. */
const caseWords = new Set(['WHEN', 'THEN', 'ELSE', 'END'])
/** The words that open a query's or DML statement's next clause, ranked before statement keywords where both may come. */
// EXCEPT and INTERSECT are not among them: `⏎ex` is far more often EXEC.
const clauseOpeners = new Set(['WHERE', 'GROUP', 'HAVING', 'ORDER', 'UNION', 'FROM', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL',
  'CROSS', 'OUTER', 'APPLY', 'OPTION', 'FOR', 'AND', 'OR', 'OUTPUT', 'WINDOW', 'QUALIFY', 'LIMIT', 'OFFSET'])
/** What can follow IS or IS NOT. */
const isFollowers = new Set(['NULL', 'NOT', 'TRUE', 'FALSE', 'UNKNOWN', 'DISTINCT'])
/** The Monaco kinds of a provider's keywords and functions. */
export interface SuggestKinds { readonly keyword: number; readonly function: number }
/**
 * Where a list is ranked: the keywords that can follow at a new-name site, the script's text before the word (a bounded tail
 * is enough), its dialect, whether the language service says a new statement may start at the word, whether the open
 * statement is a query or DML one whose clauses may go on, and what is open at the word.
 */
export interface RankAt {
  readonly followers?: readonly string[] | undefined; readonly before?: string; readonly names?: DialectNames
  readonly statementMayStart?: boolean | undefined; readonly continuesQuery?: boolean | undefined
  /** Keywords the open statement may still take at a line break where a statement may also start; they rank first. */
  readonly lineKeywords?: readonly string[] | undefined
  /** What the provider's reader found open at the word. */
  readonly blocks?: OpenBlocks | undefined
}
export type ValueEnd = 'value' | 'is' | undefined
/** Values that are keywords: niladic functions and literals a select item or comparison can end with. */
const keywordValues = new Set(['NULL', 'END', 'TRUE', 'FALSE', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'SESSION_USER', 'SYSTEM_USER', 'USER', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_DATETIME', 'ROW', 'ONLY'])
/** Words after which a select list's `*` is a whole item (`SELECT DISTINCT *`); BigQuery's STRUCT and VALUE only after AS. */
const starOpeners = new Set(['SELECT', 'DISTINCT', 'ALL'])
/** Words after which an expression starts, so a keyword-like word there is a name (`ORDER BY year`, `WHERE x = value`). */
const operandStarts = new Set(['BY', 'WHERE', 'AND', 'OR', 'ON', 'HAVING', 'WHEN', 'THEN', 'ELSE', 'SELECT', 'DISTINCT', 'QUALIFY', 'RETURN', 'BETWEEN'])
const wordStart = /[\p{L}_@#$]/u, wordPart = /[\p{L}\p{N}_@#$]/u, space = /\s/
/** The word that ends at `end` (after any whitespace), upper-cased, read backwards so a long run costs one pass. */
function wordBefore(text: string, end: number): string | undefined {
  let stop = end
  while (stop > 0 && space.test(text[stop - 1]!)) stop--
  let start = stop
  while (start > 0 && wordPart.test(text[start - 1]!)) start--
  while (start < stop && !wordStart.test(text[start]!)) start++
  return start < stop ? text.slice(start, stop).toUpperCase() : undefined
}
/**
 * What the text before a word ends with: `value` for a finished value, so an operator or clause comes next (a name, a literal,
 * a closing parenthesis or quote, NULL, END, a niladic value, a select list's `*`, a type's name, anything after a dot); `is`
 * after IS or IS NOT; otherwise undefined, as where an expression starts (after a keyword, an operator, `TOP 10`, `INTERVAL 1`,
 * a bare NOT, or `a *`). Comments are skipped, and the word must stand apart from what precedes it. Callers pass a bounded tail
 * of the script: the reading is linear in it.
 */
export function valueEndBefore(before: string, names: Pick<DialectNames, 'complete' | 'types' | 'reserved'>): ValueEnd {
  if (!space.test(before.at(-1) ?? '')) return undefined
  const text = before.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, ' ').trimEnd()
  const last = text.at(-1)
  if (!last) return undefined
  const startsExpression = (word: string | undefined) => word === 'TOP' || word === 'INTERVAL'
  if (last === ')') {
    let depth = 0, at = text.length - 1
    for (; at >= 0; at--) { if (text[at] === ')') depth++; else if (text[at] === '(' && --depth === 0) break }
    return at > 0 && startsExpression(wordBefore(text, at)) ? undefined : 'value'
  }
  if (/[0-9]/.test(last)) {
    let start = text.length
    while (start > 0 && /[0-9.]/.test(text[start - 1]!)) start--
    // A number that ends a word (`a1`) is that word's end; a money literal (`$1.50`) is a value.
    if (start > 0 && text[start - 1] === '$' && !(start > 1 && wordPart.test(text[start - 2]!))) return 'value'
    if (start > 0 && wordPart.test(text[start - 1]!)) return valueOfWord(text, names)
    return startsExpression(wordBefore(text, start)) ? undefined : 'value'
  }
  if (/[\]'"`]/.test(last)) return 'value'
  if (last === '*') {
    const rest = text.slice(0, -1).trimEnd(), before = rest.at(-1)
    if (before === ',' || before === '.') return 'value'
    const opener = wordBefore(rest, rest.length)
    // A name after a dot (`s.value *`) is a column, and so is `value *` unless AS comes before it.
    if (!opener || rest[rest.length - opener.length - 1] === '.') return undefined
    if (starOpeners.has(opener)) return 'value'
    return (opener === 'STRUCT' || opener === 'VALUE') && wordBefore(rest, rest.length - opener.length) === 'AS' ? 'value' : undefined
  }
  return valueOfWord(text, names)
}
function valueOfWord(text: string, names: Pick<DialectNames, 'complete' | 'types' | 'reserved'>): ValueEnd {
  const word = wordBefore(text, text.length)
  if (!word) return undefined
  // A name after a dot is a column's or a field's, whatever it spells (`o.date`).
  if (text[text.length - word.length - 1] === '.') return 'value'
  if (word === 'IS') return 'is'
  if (word === 'NOT') return wordBefore(text, text.length - 3) === 'IS' ? 'is' : undefined
  if (keywordValues.has(word) || names.types.has(word)) return 'value'
  if (!names.complete.has(word)) return 'value'
  const head = text.slice(0, text.length - word.length).trimEnd(), mark = head.at(-1)
  // DEFAULT as a value: `SET a = DEFAULT`, `VALUES (DEFAULT`, `(1, DEFAULT`.
  if (word === 'DEFAULT' && mark !== undefined && '=(,'.includes(mark)) return 'value'
  // A word that is a keyword but not reserved is a name where an expression starts (`ORDER BY year`, `x = value`).
  if (names.reserved.has(word)) return undefined
  if (mark !== undefined && ',(=<>+-*/%|'.includes(mark)) return 'value'
  const previous = wordBefore(head, head.length)
  // `CREATE OR REPLACE` is a statement's head, not a condition's operand.
  if (previous === 'OR' && wordBefore(head, head.length - 2) === 'CREATE') return undefined
  return operandStarts.has(previous ?? '') ? 'value' : undefined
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
  /** The character before the caret is a dot, so an empty word is a member about to be named. */
  readonly afterDot?: boolean
  /** The word follows a dot, so it names a member or an object in a schema, never a keyword. */
  readonly qualified?: boolean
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

/** A suggestion's name in upper case without quotes or escapes, and its dotted parts (`DBO.ORDERS`, `ORDERS`). */
function suggestedNames(completion: Monaco.languages.CompletionItem): { readonly full: string; readonly parts: readonly string[] } {
  const label = typeof completion.label === 'string' ? completion.label : completion.label.label
  const full = plainUpper(completion.filterText ?? label)
  return { full, parts: full.split('.') }
}
const plainUpper = (text: string) => text.replace(/[[\]`"\\]/g, '').toUpperCase()

/** Whether Enter keeps the typed word rather than accepting this focused suggestion. */
export function keepsTypedWord(completion: Monaco.languages.CompletionItem, focus: SuggestFocus): boolean {
  const entry = listed.get(completion)
  if (focus.manual || !entry) return false
  if (!focus.word) return !focus.afterDot && !focus.moved
  // BigQuery's edits start after the opening backtick: put it back, so the word reads as quoted.
  if (entry.quoted && !quoted(focus.word)) focus = { ...focus, word: '`' + focus.word }
  if (onlyRespells(completion, focus.word, entry.names)) return true
  if (focus.moved || unclosed(focus.word)) return false
  const site = entry.site
  if (site && readsAsNewName(site, focus.word)) return true
  // After a finished value only a keyword comes next: a function or a name there is a fuzzy guess (`WHERE x = 1 un` never becomes
  // UNICODE). A variable (`EXEC dbo.p @par`) is still completed.
  if (entry.afterValue && !entry.namesOnly && !entry.typesOnly && completion.kind !== entry.keywordKind && !/^[@#]/.test(focus.word)) return true
  if (entry.afterIs && !isFollowers.has(suggestedNames(completion).full.split(' ')[0]!)) return true
  const typed = plainUpper(focus.word), name = suggestedNames(completion)
  if (!name.full.startsWith(typed) && !name.parts.some(part => part.startsWith(typed))) return true
  const firstWord = name.full.split(' ')[0]!
  // A keyword typed in full goes on to the whole-word rule below (`WITH` never becomes `WITH (NOLOCK)`, `ORDER` becomes ORDER BY).
  if (site && firstWord !== typed && site.followers.some(follower => follower.startsWith(typed))) return !site.followers.includes(firstWord)
  // A single letter is most likely a name (`SELECT a, b, c`, `UPDATE o ... FROM dbo.Orders o`), not COUNT, except after a dot.
  if ([...typed].length === 1 && !focus.qualified) return true
  if (focus.qualified) return false
  // Where only a type goes, only a type's name is whole (`DECLARE @x in` accepts INT); where only a name goes, only a word
  // that can come first there (`MERGE INTO`).
  // A word that is only a type's name (`DEC`, `INT`) does not stop a keyword it starts (`dec` accepts DECLARE, `int` INTO).
  const typeWord = entry.names.types.has(typed) && !entry.names.reserved.has(typed)
  // Where only a few keywords go, a word is whole only as one of them (`FOR in` accepts INSERT; IN cannot go there).
  const whole = entry.keywordsOnly ? false : entry.typesOnly ? entry.names.types.has(typed)
    : entry.names.complete.has(typed) && (!entry.namesOnly || entry.names.openers.has(typed)) && !(typeWord && completion.kind === entry.keywordKind)
  // A keyword continued by more keywords (`GROUP BY`, `LEFT JOIN`) is accepted, not one continued by a hint (`WITH (NOLOCK)`).
  if (!whole || /^[A-Z]/.test(name.full.startsWith(`${typed} `) ? name.full.slice(typed.length + 1) : '')) return false
  return name.full !== typed || completion.insertText.includes('(')
}

/** The text the focused suggestion would replace, from where its edit starts to the caret. */
function wordBeforeCaret(editor: SuggestEnterEditor, start: Monaco.IPosition | undefined): string {
  const position = editor.getPosition(), model = editor.getModel()
  if (!start || !position || !model || start.lineNumber !== position.lineNumber || start.column > position.column) return ''
  return model.getValueInRange({ startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: position.lineNumber, endColumn: position.column })
}

function charBefore(editor: SuggestEnterEditor, position: Monaco.IPosition | null | undefined): string | undefined {
  return position ? editor.getModel()?.getLineContent(position.lineNumber)[position.column - 2] : undefined
}
const charBeforeCaret = (editor: SuggestEnterEditor) => charBefore(editor, editor.getPosition())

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
    // A new list at the same version (asked again after a caret move) starts over too: its entry is another object.
    let version: number | undefined, list: Listed | undefined, focused = -1, moved = false, shown: FocusedSuggestion['item'] | undefined
    const decide = (item: FocusedSuggestion['item']) => key.set(editor.getOption(option) === 'smart' && keepsTypedWord(item.completion, {
      word: wordBeforeCaret(editor, item.editStart), manual: controller?.model?.state === manualState, moved, afterDot: charBeforeCaret(editor) === '.',
      qualified: charBefore(editor, item.editStart) === '.'
    }))
    widget.onDidFocus(({ item, index }) => {
      const now = editor.getModel()?.getVersionId(), entry = listed.get(item.completion)
      if (now !== version || entry !== list) { version = now; list = entry; moved = false } else if (focused >= 0 && index !== focused) moved = true
      focused = index
      shown = item
      decide(item)
    })
    // A provider's list is incomplete, so after each keystroke Monaco keeps the old list in view until the next answer
    // arrives; decide again against the word as typed now, so Enter in that wait does not accept a stale suggestion.
    editor.onDidChangeModelContent?.(() => { if (shown) { moved = false; decide(shown) } })
    widget.onDidHide?.(() => { key.set(false); version = undefined; list = undefined; focused = -1; moved = false; shown = undefined })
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
