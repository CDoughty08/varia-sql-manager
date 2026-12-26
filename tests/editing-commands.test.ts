// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { editor, IRange } from 'monaco-editor'
import { TestEditor, type TestModel } from './fixtures/documents'
import { workbenchFixture } from './fixtures/workbench'
import type { TextSelection } from '../src/renderer/src/editor/text-ops'

/** The query editor as the editing commands use it: actions, selections, edits as one undo step, and snippet insertion. */
class EditingEditor extends TestEditor {
  readonly calls: string[] = []
  position = { lineNumber: 1, column: 1 }
  selections: TextSelection[] = [{ selectionStartLineNumber: 1, selectionStartColumn: 1, positionLineNumber: 1, positionColumn: 1 }]
  readonly inserted: string[] = []
  controller: unknown = { insert: (body: string, options: unknown) => { this.inserted.push(body); this.calls.push(`insert ${JSON.stringify(options)}`) } }
  /** Monaco's find state's search text, which setSearchString changes. */
  searchString = ''
  findController: unknown = { getState: () => ({ searchString: this.searchString }), setSearchString: (value: string) => { this.searchString = value; this.calls.push(`search ${value}`) } }
  focus(): void { this.calls.push('focus') }
  trigger(_source: string, action: string): void { this.calls.push(action) }
  getPosition() { return this.position }
  setPosition(position: { lineNumber: number; column: number }): void { this.position = position }
  getSelections() { return this.selections }
  /** Selects from (line, column) to the caret at (toLine, toColumn), as getSelection reports it: start before end. */
  select(line: number, column: number, toLine = line, toColumn = column): void {
    const forward = line < toLine || (line === toLine && column <= toColumn)
    this.selection = {
      startLineNumber: forward ? line : toLine, startColumn: forward ? column : toColumn, endLineNumber: forward ? toLine : line, endColumn: forward ? toColumn : column,
      selectionStartLineNumber: line, selectionStartColumn: column, positionLineNumber: toLine, positionColumn: toColumn
    }
  }
  setSelections(selections: TextSelection[]): void { this.selections = selections }
  getContribution(id: string) { return id === 'snippetController2' ? this.controller : id === 'editor.contrib.findController' ? this.findController : null }
  pushUndoStop(): boolean { this.calls.push('stop'); return true }
  executeEdits(source: string, edits: { range: IRange; text: string }[], end: (inverse: { range: IRange }[]) => null): boolean {
    this.calls.push(source)
    const model = this.getModel() as unknown as { applyEdits(edits: { range: IRange; text: string }[]): void }
    model.applyEdits([...edits].reverse())
    // Single-line edits in these tests: each new text starts where its range did.
    end(edits.map(edit => ({ range: { startLineNumber: edit.range.startLineNumber, startColumn: edit.range.startColumn, endLineNumber: edit.range.startLineNumber, endColumn: edit.range.startColumn + edit.text.length } })))
    return true
  }
}
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); vi.restoreAllMocks() })
function setup(options: Parameters<typeof workbenchFixture>[0] = {}) {
  const fixture = workbenchFixture(options)
  cleanups.push(fixture.dispose)
  const target = new EditingEditor()
  const tab = fixture.documents.create('one.sql', 'select 1\nfrom t', 'master')
  fixture.documents.bindEditor(target as unknown as editor.IStandaloneCodeEditor)
  const text = () => fixture.documents.getModel(tab.id)!.getValue()
  return { ...fixture, target, tab, text }
}

describe('editing commands', () => {
  it('register the catalogue bridge chords with Monaco', () => {
    const { monaco } = setup()
    expect(monaco.editor.registerCommand.mock.calls.map(call => call[0])).toEqual(['varia.editor.splitDown', 'varia.editor.focusNextGroup', 'varia.editor.focusPreviousGroup', 'varia.edit.toggleBookmark', 'varia.edit.previousBookmark', 'varia.edit.nextBookmark', 'varia.edit.clearBookmarks',
      'varia.edit.insertSnippet', 'varia.edit.surroundWith', 'varia.edit.formatSelection', 'varia.edit.formatWithProfile', 'varia.edit.find', 'varia.edit.replace', 'varia.edit.findNext', 'varia.edit.findPrevious'])
    const added = monaco.editor.addKeybindingRules.mock.calls.flatMap(call => call[0])
    expect(added.filter(rule => !rule.command.startsWith('-')).every(rule => rule.when === 'editorTextFocus && !variaPeekEditor')).toBe(true)
    expect(added.filter(rule => rule.command.startsWith('-')).map(rule => rule.command)).toEqual(['-editor.action.trimTrailingWhitespace', '-editor.toggleFold'])
  })
  it('take Ctrl+F, Ctrl+H, F3 and Shift+F3 from Monaco in editor text, so the keys seed as the menus do', async () => {
    const { monaco, commands, target } = setup({ platform: 'win32' })
    // Ctrl is CtrlCmd (2048) and Shift 1024; F, H and F3 are KeyCode 36, 38 and 61.
    expect(monaco.editor.addKeybindingRules.mock.calls[1][0]).toEqual([
      { keybinding: 2048 | 36, command: 'varia.edit.find', when: 'editorTextFocus && !variaPeekEditor' }, { keybinding: 2048 | 38, command: 'varia.edit.replace', when: 'editorTextFocus && !variaPeekEditor' },
      { keybinding: 61, command: 'varia.edit.findNext', when: 'editorTextFocus && !variaPeekEditor' }, { keybinding: 1024 | 61, command: 'varia.edit.findPrevious', when: 'editorTextFocus && !variaPeekEditor' }
    ])
    const handler = monaco.editor.registerCommand.mock.calls.find(call => call[0] === 'varia.edit.find')![1]
    target.select(2, 6)
    const run = vi.spyOn(commands, 'execute')
    handler()
    await vi.waitFor(() => expect(target.calls).toEqual(['focus', 'actions.find', 'search t']))
    expect(run).toHaveBeenCalledWith('edit.find', undefined, 'keybinding')
  })
  it('take ⌘F, ⌥⌘F, ⌘G, ⇧⌘G, F3 and ⇧F3 on macOS', () => {
    const { monaco } = setup({ platform: 'darwin' })
    // G is KeyCode 37; Alt is 512.
    expect(monaco.editor.addKeybindingRules.mock.calls[1][0].map(rule => [rule.command, rule.keybinding])).toEqual([['varia.edit.find', 2048 | 36], ['varia.edit.replace', 2048 | 512 | 36],
      ['varia.edit.findNext', 2048 | 37], ['varia.edit.findNext', 61], ['varia.edit.findPrevious', 2048 | 1024 | 37], ['varia.edit.findPrevious', 1024 | 61]])
  })
  it('run F3 in editor text as Find Next, seeded from the caret while there is no search text', async () => {
    const { monaco, commands, target } = setup({ platform: 'win32' })
    const handler = monaco.editor.registerCommand.mock.calls.find(call => call[0] === 'varia.edit.findNext')![1]
    target.select(2, 1)
    const run = vi.spyOn(commands, 'execute')
    handler()
    await vi.waitFor(() => expect(target.calls).toEqual(['focus', 'editor.action.nextMatchFindAction', 'search from']))
    expect(run).toHaveBeenCalledWith('edit.findNext', undefined, 'keybinding')
  })
  it.each([['edit.find', 'actions.find'], ['edit.replace', 'editor.action.startFindReplaceAction']] as const)(
    '%s seeds the word the caret is at the start of or inside, nothing after a word, and leaves a selection to Monaco', async (id, action) => {
      const { commands, target } = setup()
      const caret = (line: number, column: number) => target.select(line, column)
      const seeded = async () => { target.calls.length = 0; await commands.execute(id, undefined, 'menu'); return target.calls }
      caret(1, 1)
      // The word follows the action, which creates the find widget: a new widget ignores a search text set before it.
      expect(await seeded()).toEqual(['focus', action, 'search select'])
      caret(1, 3)
      expect(await seeded()).toEqual(['focus', action, 'search select'])
      // After "select", before the space: SSMS leaves the find box as it was, where Monaco would take "select".
      caret(1, 7)
      expect(await seeded()).toEqual(['focus', action])
      caret(1, 8)
      expect(await seeded()).toEqual(['focus', action, 'search 1'])
      caret(1, 9)
      expect(await seeded()).toEqual(['focus', action])
      target.select(1, 8, 1, 1)
      expect(await seeded()).toEqual(['focus', action])
      target.select(1, 1, 2, 5)
      expect(await seeded()).toEqual(['focus', action])
    })
  it("still opens Quick Find when Monaco's find controller cannot be seeded", async () => {
    const { commands, target } = setup()
    target.findController = null
    target.select(1, 1)
    await commands.execute('edit.find', undefined, 'palette')
    expect(target.calls).toEqual(['focus', 'actions.find'])
  })
  it("run Find Next and Previous as Monaco's find actions, in the focused editor", async () => {
    const { commands, target } = setup()
    await commands.execute('edit.findNext', undefined, 'menu')
    await commands.execute('edit.findPrevious', undefined, 'keybinding')
    expect(target.calls).toEqual(['focus', 'editor.action.nextMatchFindAction', 'focus', 'editor.action.previousMatchFindAction'])
  })
  it.each([['edit.findNext', 'editor.action.nextMatchFindAction'], ['edit.findPrevious', 'editor.action.previousMatchFindAction']] as const)(
    '%s with no search text searches for the word the caret is at the start of or inside, as Ctrl+F would seed it', async (id, action) => {
      const { commands, target } = setup()
      const run = async () => { target.calls.length = 0; await commands.execute(id, undefined, 'menu'); return target.calls }
      // After "select" and at the end of a line: no word, so Monaco's action runs with the empty search, as it would.
      target.select(1, 7)
      expect(await run()).toEqual(['focus', action])
      target.select(1, 9)
      expect(await run()).toEqual(['focus', action])
      // A selection is Monaco's to seed.
      target.select(1, 1, 1, 7)
      expect(await run()).toEqual(['focus', action])
      target.select(1, 3)
      // The word follows the action, which creates the find widget: a new widget ignores a search text set before it.
      expect(await run()).toEqual(['focus', action, 'search select'])
      // With search text, Monaco's Find Next and Previous are unchanged: the caret's word does not replace it.
      target.select(2, 1)
      expect(await run()).toEqual(['focus', action])
      expect(target.searchString).toBe('select')
    })
  it('open Go To Line with the caret line and the line count, only with a document', async () => {
    const { commands, target, editorDialogs, tab, documents } = setup()
    target.position = { lineNumber: 2, column: 4 }
    await commands.execute('edit.goToLine', undefined, 'keybinding')
    expect(editorDialogs.getSnapshot().goToLine).toEqual({ tabId: tab.id, lineCount: 2, line: 2 })
    expect(target.calls).toEqual(['focus'])
    editorDialogs.closeGoToLine()
    target.setModel(null)
    await commands.execute('edit.goToLine', undefined, 'palette')
    expect(editorDialogs.getSnapshot().goToLine).toBeUndefined()
    expect(documents.getSnapshot().activeId).toBe(tab.id)
  })
  it('change case as one undo step and keep the selection', async () => {
    const { commands, target, text } = setup()
    target.selections = [{ selectionStartLineNumber: 1, selectionStartColumn: 1, positionLineNumber: 1, positionColumn: 7 }]
    await commands.execute('edit.makeUppercase', undefined, 'keybinding')
    expect(text()).toBe('SELECT 1\nfrom t')
    expect(target.calls).toEqual(['focus', 'stop', 'varia.makeUppercase', 'stop'])
    expect(target.selections).toEqual([{ selectionStartLineNumber: 1, selectionStartColumn: 1, positionLineNumber: 1, positionColumn: 7 }])
    await commands.execute('edit.makeLowercase', undefined, 'menu')
    expect(text()).toBe('select 1\nfrom t')
  })
  // GoogleSQL's tokens: `#` starts a comment, so T-SQL's rules would take the comma out of `# total,` and make `a b` (a aliased
  // b) two columns; a backtick name, a triple-quoted string and a raw string keep their commas too.
  it('move commas in a GoogleSQL query by its own tokens', async () => {
    const { commands, documents } = setup()
    const sql = 'SELECT a # total,\n  b,\n  `x,y`,\n  """p,\nq""",\n  r\'s,\\\'\',\n  c\nFROM t'
    const query = documents.restore('commas.sql', sql, 'sql', 'lf', undefined, 'bigquery')
    expect(documents.getModel(query.id)?.getLanguageId()).toBe('googlesql')
    const text = () => documents.getModel(query.id)!.getValue()
    expect(await commands.execute('edit.commasToFront', undefined, 'menu')).toBe(true)
    expect(text()).toBe('SELECT a # total,\n  b\n ,`x,y`\n ,"""p,\nq"""\n ,r\'s,\\\'\'\n ,c\nFROM t')
    expect(await commands.execute('edit.commasToEnd', undefined, 'palette')).toBe(true)
    expect(text()).toBe(sql)
    // GO is a name in GoogleSQL, never a batch separator: the statement runs on past it, and its comma moves.
    ;(documents.getModel(query.id) as unknown as TestModel).edit('SELECT a,\nGO')
    expect(await commands.execute('edit.commasToFront', undefined, 'menu')).toBe(true)
    expect(text()).toBe('SELECT a\n,GO')
  })
  it('move commas in a SQL Server query, in the statement around the caret', async () => {
    const { commands, documents, tab, text } = setup()
    ;(documents.getModel(tab.id) as unknown as TestModel).edit('SELECT a,\n  b\nFROM t')
    expect(await commands.execute('edit.commasToFront', undefined, 'menu')).toBe(true)
    expect(text()).toBe('SELECT a\n ,b\nFROM t')
    expect(await commands.execute('edit.commasToEnd', undefined, 'palette')).toBe(true)
    expect(text()).toBe('SELECT a,\n  b\nFROM t')
  })
  it("indent by the model's unit: a tab under Keep tabs (the default), spaces under Insert spaces", async () => {
    const { commands, text, settings } = setup()
    await commands.execute('edit.increaseIndent', undefined, 'menu')
    expect(text()).toBe('\tselect 1\nfrom t')
    await commands.execute('edit.decreaseIndent', undefined, 'menu')
    expect(text()).toBe('select 1\nfrom t')
    await settings.update({ 'textEditor.sql.tabs': 'spaces', 'textEditor.sql.indentSize': 2 })
    await commands.execute('edit.increaseIndent', undefined, 'menu')
    expect(text()).toBe('  select 1\nfrom t')
  })
  it('report a selection too large to change in the command banner', async () => {
    const { commands, target, documents, tab } = setup()
    documents.getModel(tab.id)!.getValueLengthInRange = () => 1_000_001
    target.selections = [{ selectionStartLineNumber: 1, selectionStartColumn: 1, positionLineNumber: 2, positionColumn: 7 }]
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(commands.execute('edit.makeUppercase', undefined, 'menu')).resolves.toBe(false)
    expect(commands.getSnapshot().error).toBe('Could not run “Edit: Make Uppercase”: The selection is too large to change (more than 1,000,000 characters).')
  })
  it('toggle View White Space and line numbers through settings, and their checks follow', async () => {
    const { commands, api, context, editorOptions } = setup()
    expect([commands.isToggled('editor.toggleWhitespace'), commands.isToggled('editor.toggleLineNumbers')]).toEqual([false, true])
    await commands.execute('editor.toggleWhitespace', undefined, 'menu')
    await commands.execute('editor.toggleLineNumbers', undefined, 'palette')
    expect(api.updateSettings.mock.calls).toEqual([[{ 'textEditor.sql.viewWhiteSpace': true }], [{ 'textEditor.sql.lineNumbers': false }]])
    expect([context.getState().editorWhitespace, context.getState().editorLineNumbers]).toEqual([true, false])
    expect(editorOptions.monacoOptions()).toMatchObject({ renderWhitespace: 'all', lineNumbers: 'off' })
  })
  it('keep a toggle for the session with one warning when settings cannot be saved, without failing', async () => {
    const { commands, api, context } = setup()
    api.updateSettings.mockResolvedValue({ ok: false, error: 'The disk is full.' })
    await expect(commands.execute('editor.toggleWhitespace', undefined, 'menu')).resolves.toBe(true)
    expect(context.getState().editorWhitespace).toBe(true)
    expect(commands.getSnapshot()).toEqual({ error: 'Settings could not be saved: The disk is full. The change applies until you close Varia SQL Manager.', kind: 'warning' })
  })
  it('toggle bookmarks and enable the bookmark commands from their counts', async () => {
    const { commands, bookmarks, tab, documents } = setup()
    const model = Object.assign(documents.getModel(tab.id)!, {
      deltaDecorations: vi.fn(() => ['d1']), getDecorationRange: vi.fn(() => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }))
    })
    expect([commands.isEnabled('edit.toggleBookmark'), commands.isEnabled('edit.nextBookmark'), commands.isEnabled('edit.nextBookmarkInDocument')]).toEqual([true, false, false])
    await commands.execute('edit.toggleBookmark', undefined, 'keybinding')
    expect(bookmarks.getSnapshot().counts).toEqual({ [tab.id]: 1 })
    expect([commands.isEnabled('edit.nextBookmark'), commands.isEnabled('edit.nextBookmarkInDocument'), commands.isEnabled('edit.clearBookmarks')]).toEqual([true, true, true])
    await commands.execute('edit.clearBookmarks', undefined, 'menu')
    expect(model.deltaDecorations).toHaveBeenLastCalledWith(['d1'], [])
    expect(commands.isEnabled('edit.previousBookmark')).toBe(false)
  })
  it('list the expansion snippets by category, and insert the accepted one into the query it was opened for', async () => {
    const { commands, quickInput, target } = setup()
    await commands.execute('edit.insertSnippet', undefined, 'keybinding')
    const view = quickInput.getSnapshot()
    expect([view.title, view.placeholder, view.noun]).toEqual(['Insert Snippet', 'Type to filter by name or category', 'snippets'])
    // The category is in the row's words: a group for each would draw a line above nearly every row.
    expect(view.rows.filter(row => row.group)).toEqual([])
    expect(view.rows.slice(0, 3).map(row => row.item.description!.split(' · ')[0])).toEqual(['Function', 'Index', 'Login'])
    // The palette's ranking: the shortest title wins a tie, so Create Table comes before Create Table Type.
    quickInput.filter('create table')
    expect(quickInput.getSnapshot().rows[0].item.label).toBe('Create Table')
    quickInput.accept()
    expect(target.inserted).toHaveLength(1)
    expect(target.inserted[0].startsWith('CREATE TABLE ${1:dbo}.${2:TableName}')).toBe(true)
    expect(target.calls.at(-1)).toBe('insert {"undoStopBefore":true,"undoStopAfter":true}')
  })
  it("insert nothing into a query that began waiting at its BigQuery cost prompt while the picker was open: its prompt takes the focus", async () => {
    const { commands, quickInput, target, text } = setup()
    // The editor as QuerySplit draws it: .query-split-host > .query-split > editor, + the prompt's layer once it asks.
    const host = document.body.appendChild(document.createElement('div'))
    host.className = 'query-split-host'
    const split = host.appendChild(document.createElement('div'))
    split.className = 'query-split'
    const node = split.appendChild(document.createElement('div'))
    ;(target as unknown as { getContainerDomNode(): HTMLElement }).getContainerDomNode = () => node
    cleanups.push(() => host.remove())
    await commands.execute('edit.insertSnippet', undefined, 'keybinding')
    quickInput.filter('create table')
    // The dry run comes back over the threshold while the picker is open.
    split.inert = true
    const layer = host.appendChild(document.createElement('div'))
    layer.className = 'document-prompt-layer'
    const cancel = layer.appendChild(document.createElement('div')).appendChild(document.createElement('div'))
    cancel.className = 'dialog-footer'
    const cancelButton = cancel.appendChild(document.createElement('button'))
    cancelButton.type = 'button'
    const before = text()
    quickInput.accept()
    expect(target.inserted).toEqual([])
    expect(text()).toBe(before)
    expect(document.activeElement).toBe(cancelButton)
  })
  it('insert nothing when another query became active, and fail without the snippet controller', async () => {
    const { commands, quickInput, target, documents, tab } = setup()
    await commands.execute('edit.surroundWith', undefined, 'menu')
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['Begin', 'If', 'While'])
    expect(quickInput.getSnapshot().title).toBe('Surround With')
    documents.newQuery()
    quickInput.accept()
    expect(target.inserted).toEqual([])
    documents.activate(tab.id)
    target.controller = null
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await commands.execute('edit.insertSnippet', undefined, 'menu')
    expect(commands.getSnapshot().error).toBe('Could not run “Edit: Insert Snippet…”: Snippets are unavailable.')
    expect(quickInput.getSnapshot().visible).toBe(false)
  })
})
