import type { editor } from 'monaco-editor'
import type { Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { defaultRules, type Platform, type ResolvedRule } from '../../../shared/commands/keybindings'
import { focusedEditor, promptHolds } from '../editor/actions'
import { focusWindowOf } from '../core/focus'
import { caretFindSeed } from '../editor/find-seed'
import { followEditorBridge, registerEditorBridge, unbindShadowedMonacoChords, type BridgeMonaco } from '../editor/keybinding-bridge'
import { onUnexpectedError } from '../core/errors'
import { snippetById, snippets, type Snippet } from '../editor/snippets'
import { applyTextOp, caseEdits, checkSelectionSize, indentEdits, type TextSelection } from '../editor/text-ops'
import { lexSql } from '../../../shared/sql/lexer.ts'
import { googleSqlTransformTokens, googleSqlTransforms, moveCommaEdits, selectedRanges, sqlTransformMessages, sqlTransformOp, statementAt, toggleBracketEdits, transformText, tsqlTransforms } from '../editor/sql-transforms'
import { googleSqlLanguageId } from '../languages/googlesql'
import type { QuickPickItem } from '../quickinput/QuickInputService'
import { FormatProfileWidget } from '../editor/FormatProfileWidget'

/** The part of Monaco's SnippetController2 that inserts a snippet, typed here because Monaco does not export it. */
interface SnippetInserter { insert(template: string, options?: { undoStopBefore?: boolean; undoStopAfter?: boolean; adjustWhitespace?: boolean }): void }
function snippetController(target: editor.IStandaloneCodeEditor): SnippetInserter {
  const controller = target.getContribution('snippetController2') as unknown as SnippetInserter | null
  if (typeof controller?.insert !== 'function') throw new Error('Snippets are unavailable.')
  return controller
}

/**
 * The part of Monaco's FindController the find commands use: the current search text, and setting it as Monaco's own
 * seeding does (escaped under regular expressions).
 */
interface SearchStringController { getState(): { readonly searchString: string }; setSearchString(searchString: string): void }

/**
 * The find commands that start from the word at the caret, with their Monaco actions: Quick Find and Quick Replace
 * always, Find Next and Previous only while there is no search text yet, as if Ctrl+F had seeded it first.
 */
const seededFindActions = [
  ['edit.find', 'actions.find', 'always'], ['edit.replace', 'editor.action.startFindReplaceAction', 'always'],
  ['edit.findNext', 'editor.action.nextMatchFindAction', 'whenEmpty'], ['edit.findPrevious', 'editor.action.previousMatchFindAction', 'whenEmpty']
] as const
/**
 * Their keys (Ctrl+F, Ctrl+H, F3, Shift+F3; ⌘F, ⌥⌘F, ⌘G, ⇧⌘G, F3, ⇧F3), which Monaco dispatches, run them in editor text
 * instead of Monaco's actions, so the keys seed as the menus and the palette do. In the find widget Monaco's own actions
 * still have them.
 */
// They stay on the catalogue's keys: Monaco-native keys cannot be remapped in v1 (PR H).
const seededFindRules = (platform: Platform): ResolvedRule[] => defaultRules(platform).filter(rule => seededFindActions.some(([id]) => id === rule.command))

/**
 * SSMS's editing commands in the query editor: Quick Find and Replace, Find Next and Previous, Go To Line, Edit ›
 * Advanced's case, indent and View White Space commands, Bookmarks, and IntelliSense's snippets. Each acts on the bound
 * editor, focused first; with no editor or document it does nothing. Varia's own editor chords reach Monaco through the
 * keybinding bridge.
 */
export function editingContribution(workbench: Pick<Workbench, 'commands' | 'documents' | 'editorOptions' | 'bookmarks' | 'editorDialogs' | 'quickInput' | 'platform' | 'keybindings'> & Partial<Pick<Workbench, 'sqlFormatting' | 'settings' | 'notifications'>>, monaco: BridgeMonaco): Disposable {
  const { commands, documents, editorOptions, bookmarks, editorDialogs, quickInput, sqlFormatting, settings, notifications } = workbench
  let activeProfileWidget: FormatProfileWidget | undefined
  let profilePickerSeq = 0
  const withEditor = (run: (target: editor.IStandaloneCodeEditor, model: editor.ITextModel) => void) => () => {
    const target = focusedEditor(documents), model = target?.getModel()
    if (target && model) run(target, model)
  }
  // With nothing selected, the find box takes the word the caret is at the start of or inside (caretFindSeed), or keeps
  // its text; Monaco seeds from a single-line selection itself (seedSearchStringFromSelection: 'selection'). The word is
  // set after the action starts: Monaco creates the find widget then, synchronously, and a new widget does not read a
  // search text set before it. Monaco focuses and selects the find box a microtask later, so typing replaces the word;
  // Find Next and Previous search for it then, after the find model starts (they await the find clipboard first).
  const seededFind = (action: string, when: 'always' | 'whenEmpty') => withEditor((target, model) => {
    const controller = target.getContribution('editor.contrib.findController') as unknown as Partial<SearchStringController> | null
    const selection = target.getSelection()
    const empty = typeof controller?.getState === 'function' && controller.getState().searchString === ''
    const seed = selection && (when === 'always' || empty) ? caretFindSeed(model, selection) : undefined
    target.trigger('menu', action, null)
    if (seed !== undefined && typeof controller?.setSearchString === 'function') controller.setSearchString(seed)
  })
  const selections = (target: editor.IStandaloneCodeEditor): TextSelection[] => target.getSelections() ?? []
  const changeCase = (mode: 'upper' | 'lower') => withEditor((target, model) =>
    applyTextOp(target, mode === 'upper' ? 'varia.makeUppercase' : 'varia.makeLowercase', caseEdits(model, selections(target), mode)))
  // The indent unit is the model's: Options' Tabs page sets it on every model.
  const indent = (mode: 'increase' | 'decrease') => withEditor((target, model) => {
    const { indentSize, insertSpaces } = model.getOptions()
    applyTextOp(target, mode === 'increase' ? 'varia.increaseIndent' : 'varia.decreaseIndent', indentEdits(model, selections(target), { indentSize, insertSpaces }, mode))
  })
  // Toggle Brackets acts on the selections, or the whole query when nothing is selected; the comma commands on the selections,
  // or the statement around each caret. Nothing to change is a notice, not an error.
  const toggleBrackets = withEditor((target, model) => {
    const text = transformText(model), current = selections(target), ranges = selectedRanges(model, current)
    const { mode, edits } = toggleBracketEdits(text, ranges)
    if (mode === 'none') { commands.reportWarning(sqlTransformMessages.nothingToBracket(!!ranges)); return }
    applyTextOp(target, 'varia.toggleBrackets', sqlTransformOp(model, text, edits, current))
  })
  // Toggle Brackets reads T-SQL tokens (`#` starts a GoogleSQL comment, not a temporary table), so it edits only a SQL Server
  // query. An object target can supply another engine's context, so the bound model's language decides.
  const boundModelIsTsql = () => {
    const model = documents.boundEditor?.getModel()
    return !model || model.getLanguageId() === 'sql'
  }
  // Comma and SQL formatting commands act on SQL Server (`sql`) and BigQuery (`googlesql`) models.
  const boundModelIsSql = () => {
    const language = documents.boundEditor?.getModel()?.getLanguageId()
    return language === undefined || language === 'sql' || language === googleSqlLanguageId
  }
  const moveCommas = (position: 'front' | 'end') => withEditor((target, model) => {
    const text = transformText(model), current = selections(target), selected = selectedRanges(model, current)
    const google = model.getLanguageId() === googleSqlLanguageId
    const tokens = google ? googleSqlTransformTokens(text) : lexSql(text), dialect = google ? googleSqlTransforms : tsqlTransforms
    const ranges = selected ?? current.map(selection => statementAt(text, model.getOffsetAt({ lineNumber: selection.positionLineNumber, column: selection.positionColumn }), tokens, dialect))
    const edits = moveCommaEdits(text, ranges, position, tokens, dialect)
    if (!edits.length) { commands.reportWarning(sqlTransformMessages.noCommas(position === 'front', !!selected)); return }
    applyTextOp(target, position === 'front' ? 'varia.commasToFront' : 'varia.commasToEnd', sqlTransformOp(model, text, edits, current))
  })
  const goToLine = withEditor((target, model) => {
    const tabId = documents.getSnapshot().activeId
    editorDialogs.openGoToLine({ tabId, lineCount: model.getLineCount(), line: target.getPosition()?.lineNumber ?? 1 })
  })
  /** The snippet picker: Insert Snippet lists the expansions in their categories' order, Surround With the surround snippets. */
  const pickSnippet = (kind: Snippet['kind']) => withEditor((target, model) => {
    snippetController(target)
    if (kind === 'surround') checkSelectionSize(model, selections(target))
    const tabId = documents.getSnapshot().activeId
    const items: QuickPickItem[] = snippets.filter(snippet => snippet.kind === kind).map(snippet => ({
      id: snippet.id, label: snippet.title, icon: 'symbol-snippet', keywords: [snippet.category],
      // Most categories hold one snippet, so they are words in the row rather than groups.
      description: kind === 'expansion' ? `${snippet.category} · ${snippet.description}` : snippet.description
    }))
    const title = kind === 'expansion' ? 'Insert Snippet' : 'Surround With'
    // Ranked as the palette ranks commands, so "create table" picks Create Table; an empty filter lists the categories in order.
    quickInput.show({
      ariaLabel: title, title, placeholder: kind === 'expansion' ? 'Type to filter by name or category' : 'Type to filter by name', noun: 'snippets', items,
      onDidAccept: item => {
        // Only into the query the picker was opened for, if the editor still shows it; focus is back in it by now.
        const snippet = snippetById(item.id), current = documents.boundEditor
        const owns = documents.ownsModel ? documents.ownsModel(tabId, current?.getModel()) : current?.getModel() === documents.getModel(tabId)
        if (!snippet || !current?.getModel() || !owns) return
        // Its query began waiting at its own prompt meanwhile: its text stays as the run it asks about sends it.
        if (promptHolds(current)) return
        focusWindowOf(current.getContainerDomNode?.())
        current.focus()
        snippetController(current).insert(snippet.body, { undoStopBefore: true, undoStopAfter: true })
      }
    })
  })
  const formatDoc = async () => {
    const target = focusedEditor(documents), model = target?.getModel()
    if (!target || !model || !sqlFormatting) return
    await sqlFormatting.formatDocument(target, documents.active)
  }
  const formatSel = async () => {
    const target = focusedEditor(documents), model = target?.getModel()
    if (!target || !model || !sqlFormatting) return
    await sqlFormatting.formatSelection(target, documents.active)
  }
  const formatStmt = async () => {
    const target = focusedEditor(documents), model = target?.getModel()
    if (!target || !model || !sqlFormatting) return
    await sqlFormatting.formatStatementAtCaret(target, documents.active)
  }
  const openFormatWithProfile = async () => {
    const target = focusedEditor(documents), model = target?.getModel()
    if (!target || !model || !sqlFormatting || model.isDisposed()) return
    const seq = ++profilePickerSeq
    activeProfileWidget?.dispose()
    const doc = documents.active
    const resolution = await sqlFormatting.resolveForDocument(model, doc)
    if (seq !== profilePickerSeq || model.isDisposed() || target.getModel() !== model) return
    const profiles = sqlFormatting.allProfiles()
    const hasSelection = !(target.getSelection()?.isEmpty() ?? true)
    const widget = new FormatProfileWidget(target, {
      resolution,
      profiles,
      hasSelection,
      onFormat: profileId => {
        if (hasSelection) void sqlFormatting.formatSelection(target, doc, profileId)
        else void sqlFormatting.formatDocument(target, doc, profileId)
      },
      onSetDefault: (profileId, scope) => {
        void sqlFormatting.setScopedDefault(scope, profileId, {
          dialect: resolution.dialect,
          connectionKey: resolution.connectionKey
        })
      },
      onFolderDefaultBlocked: () => {
        notifications?.notify({
          severity: 'info',
          message: 'Folder .varia-format.json profiles apply to their folder and cannot be saved as a scoped default.'
        })
      },
      onOpenStudio: () => {
        settings?.openDialog('textEditor.sqlFormatting')
      },
      onClose: () => {
        if (activeProfileWidget === widget) activeProfileWidget = undefined
      }
    })
    activeProfileWidget = widget
  }
  const registrations = [
    // Varia's own editor chords follow the Shortcuts page's rules.
    followEditorBridge(monaco, commands, workbench.platform, workbench.keybindings, onUnexpectedError),
    registerEditorBridge(monaco, commands, workbench.platform, seededFindRules(workbench.platform)),
    // Unbind Monaco contrib chords that collide with SSMS bridge chords (Ctrl+K Ctrl+X Insert Snippet, Ctrl+K Ctrl+L Clear Bookmarks).
    unbindShadowedMonacoChords(monaco, workbench.platform),
    ...seededFindActions.map(([id, action, when]) => commands.register(id, { run: seededFind(action, when) })),
    commands.register('edit.goToLine', { run: goToLine }),
    commands.register('edit.makeUppercase', { run: changeCase('upper') }),
    commands.register('edit.makeLowercase', { run: changeCase('lower') }),
    commands.register('edit.increaseIndent', { run: indent('increase') }),
    commands.register('edit.decreaseIndent', { run: indent('decrease') }),
    commands.register('edit.toggleBrackets', { run: toggleBrackets, when: boundModelIsTsql }),
    commands.register('edit.commasToFront', { run: moveCommas('front'), when: boundModelIsSql }),
    commands.register('edit.commasToEnd', { run: moveCommas('end'), when: boundModelIsSql }),
    commands.register('edit.formatDocument', { run: formatDoc, when: boundModelIsSql }),
    commands.register('edit.formatSelection', { run: formatSel, when: boundModelIsSql }),
    commands.register('edit.formatStatementAtCaret', { run: formatStmt, when: boundModelIsSql }),
    commands.register('edit.formatWithProfile', { run: openFormatWithProfile, when: boundModelIsSql }),
    commands.register('editor.toggleWhitespace', { run: () => editorOptions.toggleWhitespace() }),
    commands.register('editor.toggleLineNumbers', { run: () => editorOptions.toggleLineNumbers() }),
    // An editor waiting behind its query's own prompt keeps its bookmarks and caret: these go to the prompt.
    commands.register('edit.toggleBookmark', { run: () => { if (focusedEditor(documents)) bookmarks.toggle() } }),
    commands.register('edit.nextBookmark', { run: () => { if (!promptHolds(documents.boundEditor)) bookmarks.go(1, 'all') } }),
    commands.register('edit.previousBookmark', { run: () => { if (!promptHolds(documents.boundEditor)) bookmarks.go(-1, 'all') } }),
    commands.register('edit.nextBookmarkInDocument', { run: () => { if (!promptHolds(documents.boundEditor)) bookmarks.go(1, 'document') } }),
    commands.register('edit.previousBookmarkInDocument', { run: () => { if (!promptHolds(documents.boundEditor)) bookmarks.go(-1, 'document') } }),
    commands.register('edit.clearBookmarks', { run: () => { bookmarks.clear(); focusedEditor(documents) } }),
    commands.register('edit.quickFix', { run: withEditor(target => { target.trigger('menu', 'editor.action.quickFix', null) }) }),
    commands.register('edit.insertSnippet', { run: pickSnippet('expansion') }),
    commands.register('edit.surroundWith', { run: pickSnippet('surround') })
  ]
  return { dispose: () => { profilePickerSeq++; activeProfileWidget?.dispose(); registrations.forEach(registration => registration.dispose()) } }
}
