import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { emptyShortcutFile, type ShortcutFile } from '../src/shared/commands/shortcut-schema'
import { gestureAvailable, gestureIds } from '../src/shared/commands/gestures'
import { gestureRows, setGesture } from '../src/renderer/src/settings/shortcuts/gesture-rows'
import MouseView from '../src/renderer/src/settings/shortcuts/MouseView'
import { shortcutSearchChars } from '../src/renderer/src/settings/shortcuts/shortcuts-search'

// The view reads the linked editor setting and command keys from the workbench, which server rendering has no store for.
vi.mock('../src/renderer/src/core/WorkbenchContext', async original => ({
  ...await original<object>(),
  useWorkbench: () => ({ settings: {}, keybindings: { lookup: () => ({ parts: ['F2'], aria: 'F2' }), getRevision: () => 0, subscribe: () => () => {} } }),
  useServiceSelector: () => 'ctrlCmd'
}))

const draft = (gestures: Record<string, string> = {}): ShortcutFile => ({ ...emptyShortcutFile, gestures })
const ids = (rows: readonly { id: string }[]) => rows.map(row => row.id)

describe('gesture rows', () => {
  it('list every gesture of the platform by group, with its choices, lock and keyboard path', () => {
    const rows = gestureRows(draft(), 'win32', '')
    expect(ids(rows).sort()).toEqual(gestureIds.filter(id => gestureAvailable(id, 'win32')).sort())
    const groups = rows.map(row => ['modifier', 'pointerCommand', 'fixed'].indexOf(row.kind))
    expect(groups).toEqual([...groups].sort((left, right) => left - right))
    expect(rows.find(row => row.id === 'connections.connect')).toMatchObject({ scopeTitle: 'Connect Dialog', kind: 'fixed', options: [] })
    expect(rows.find(row => row.id === 'documentTabs.rows')).toMatchObject({
      scopeTitle: 'Document Tabs', kind: 'fixed', label: 'Ctrl+Wheel', source: 'builtin', options: [],
      locked: expect.stringContaining('Increase Tab Stack Height and Decrease Tab Stack Height in the tab menu and command palette'),
      keyboard: ['editor.increaseTabRows', 'editor.decreaseTabRows']
    })
    expect(rows.find(row => row.id === 'documentTabs.scroll')).toMatchObject({
      scopeTitle: 'Document Tabs', kind: 'fixed', label: 'Wheel', source: 'builtin', options: [],
      locked: expect.stringContaining('Arrow keys, Home and End')
    })
    // macOS's Control+click is a right-click there only.
    expect(ids(rows)).not.toContain('grid.secondaryClick')
    expect(ids(gestureRows(draft(), 'darwin', ''))).toContain('grid.secondaryClick')
    const drop = rows.find(row => row.id === 'explorer.dropServerName')!
    expect([drop.label, drop.source, drop.changed, drop.options.map(option => option.label)]).toEqual(['Ctrl+Drag', 'default', false, ['Ctrl', 'Alt', 'Off']])
    const ret = gestureRows(draft(), 'darwin', '').find(row => row.id === 'popout.returnToMain')!
    expect([ret.label, ret.options.map(option => option.label), ret.keyboard]).toEqual(['⌘ Double-click', ['⌘', '⌥', '⇧', 'None'], ['pane.moveToMainWindow', 'editor.moveToMainWindow']])
    const fit = rows.find(row => row.id === 'grid.fitColumn')!
    expect([fit.source, fit.options, fit.locked, fit.keyboard]).toEqual(['builtin', [], 'Double-clicking a column border fits it; Fit Column in the grid menu also works from the keyboard.', ['output.fitColumn']])
    const rename = rows.find(row => row.id === 'documentTabs.rename')!
    expect([rename.kind, rename.options, rename.locked]).toEqual(['pointerCommand', [], expect.stringContaining('F2 renames')])
    expect(rows.find(row => row.id === 'documentTabs.newQuery')).toMatchObject({ scopeTitle: 'Document Tabs', kind: 'fixed', label: 'Double-click', keyboard: ['file.new'], problems: [] })
    expect(rows.find(row => row.id === 'messages.revealError')).toMatchObject({ scopeTitle: 'Query Messages', kind: 'fixed', label: 'Double-click', problems: [] })
    // Both Mouse and All can include the linked cursor setting.
    expect(gestureRows(draft(), 'win32', '', { multiCursorModifier: 'alt' }).at(-1)).toMatchObject({ id: 'textEditor.multiCursorModifier', kind: 'linked', label: 'Alt+Click', source: 'setting', changed: false, page: 'textEditor.general' })
    expect(gestureRows(draft(), 'darwin', '', { multiCursorModifier: 'ctrlCmd' }).at(-1)).toMatchObject({ label: '⌘ Click', changed: true })
  })
  it('includes both cursor and definition rows in platform-specific conflict results (UI-655)', () => {
    const linked = { multiCursorModifier: 'ctrlCmd' as const }
    const onMac = gestureRows(draft(), 'darwin', '@conflicts', linked)
    expect(ids(onMac)).toEqual(['editor.goToDefinition', 'textEditor.multiCursorModifier'])
    expect(onMac[0].problems[0].message).toContain('⌘ Click')
    expect(onMac[1].problems).toEqual(onMac[0].problems)
    const alt = draft({ 'editor.goToDefinition': 'alt' })
    expect(gestureRows(alt, 'win32', '@conflicts', linked)).toEqual([])
    const linux = gestureRows(alt, 'linux', '@conflicts', { multiCursorModifier: 'alt' })
    expect(linux.find(row => row.id === 'editor.goToDefinition')?.problems.map(problem => problem.code)).toEqual(['linuxAlt', 'clash'])
  })
  it("keep the fields the All view reads, with the stub's names", () => {
    const drop = gestureRows(draft({ 'explorer.dropServerName': 'alt' }), 'win32', '').find(row => row.id === 'explorer.dropServerName')!
    expect({ id: drop.id, title: drop.title, label: drop.label, scopeTitle: drop.scopeTitle, kind: drop.kind, changed: drop.changed, locked: drop.locked })
      .toEqual({ id: 'explorer.dropServerName', title: 'Insert Server Name', label: 'Alt+Drag', scopeTitle: 'SQL Query Editor', kind: 'modifier', changed: true, locked: undefined })
  })
  it('follow edits to the draft, which keeps only changes, and reset per row', () => {
    let file = setGesture(draft({ 'later.gesture': 'alt' }), 'explorer.dropServerName', ['alt'], 'linux')
    file = setGesture(file, 'explorer.peekHover', null, 'linux')
    expect(file.gestures).toEqual({ 'later.gesture': 'alt', 'explorer.dropServerName': 'alt', 'explorer.peekHover': 'off' })
    const rows = gestureRows(file, 'linux', '')
    expect(rows.find(row => row.id === 'explorer.dropServerName')).toMatchObject({ label: 'Alt+Drag', currentToken: 'alt', source: 'user', changed: true, problems: [expect.objectContaining({ code: 'linuxAlt', severity: 'warning' })] })
    expect(rows.find(row => row.id === 'explorer.peekHover')).toMatchObject({ label: 'Off', currentToken: 'off', changed: true })
    file = setGesture(file, 'explorer.dropServerName', undefined, 'linux')
    expect(file.gestures).toEqual({ 'later.gesture': 'alt', 'explorer.peekHover': 'off' })
    // The rest of the draft is untouched.
    expect({ ...file, gestures: {} }).toEqual({ ...emptyShortcutFile, gestures: {} })
  })
  it('filter by words and the page\'s tokens', () => {
    const file = draft({ 'explorer.dropServerName': 'alt' })
    expect(ids(gestureRows(file, 'win32', 'popout'))).toEqual(['popout.returnToMain'])
    expect(ids(gestureRows(file, 'win32', 'GRID  Fit'))).toEqual(['grid.fitColumn'])
    expect(ids(gestureRows(file, 'win32', '@modified'))).toEqual(['explorer.dropServerName'])
    expect(ids(gestureRows(file, 'win32', '@source:fixed shift'))).toEqual(['grid.extendSelection'])
    // Keyboard commands are searchable: Peek on Hover's keyboard path is Peek.
    expect(ids(gestureRows(file, 'win32', 'object explorer peek'))).toEqual(['explorer.peekHover', 'explorer.openPeekTab'])
    expect(gestureRows(file, 'win32', '@kind:keyboard')).toEqual([])
    expect(gestureRows(file, 'win32', 'nothing like this')).toEqual([])
  })
})

describe('gesture rows follow the page', () => {
  it('read search tokens as the Shortcuts page does: prefixes, scopes, and unknown tokens filter nothing', () => {
    const file = draft({ 'explorer.dropServerName': 'alt', 'explorer.peekHover': 'off' })
    const all = gestureRows(file, 'win32', '').length
    for (const query of ['@kind:', '@kind:m', '@kind:mo', '@kind:mouse', '@conflict', '@whatever:x']) expect(gestureRows(file, 'win32', query), query).toHaveLength(all)
    expect(gestureRows(file, 'win32', '@kind:k')).toEqual([])
    expect(ids(gestureRows(file, 'win32', '@source:u'))).toEqual(['explorer.peekHover', 'explorer.dropServerName'])
    expect(ids(gestureRows(file, 'win32', '@scope:grid'))).toEqual(['grid.addToSelection', 'grid.addSortKey', 'output.profilePeekHover', 'grid.extendSelection', 'grid.fitColumn', 'resultTabs.scroll'])
    // Scope ids match too, as the page's `@scope:editor` does for keyboard rows (case-folded, like every token).
    expect(ids(gestureRows(file, 'win32', '@scope:resultsgrid'))).toEqual(['grid.addToSelection', 'grid.addSortKey', 'output.profilePeekHover', 'grid.extendSelection', 'grid.fitColumn', 'resultTabs.scroll'])
    expect(ids(gestureRows(file, 'win32', '@scope:tableDesigner'))).toEqual(['grid.addToSelection', 'grid.extendSelection'])
    expect(ids(gestureRows(file, 'win32', '@scope:queryeditor', { multiCursorModifier: 'alt' }))).toEqual(['editor.peekHover', 'explorer.dropServerName', 'explorer.dropServersAdd', 'editor.goToDefinition', 'editor.wheelZoom', 'textEditor.multiCursorModifier'])
    expect(ids(gestureRows(file, 'win32', '@scope:messages'))).toEqual(['messages.revealError'])
    expect(ids(gestureRows(file, 'win32', '@unbound'))).toEqual(['explorer.peekHover'])
    expect(ids(gestureRows(file, 'win32', '@command:pane.moveToMainWindow'))).toEqual(['popout.returnToMain'])
    // Problems: Alt on Linux warns.
    expect(ids(gestureRows(file, 'linux', '@conflicts'))).toEqual(['explorer.dropServerName'])
  })
  it('read only the first shortcutSearchChars characters of the search, as the page does', () => {
    const all = gestureRows(draft(), 'win32', '').length
    // A word that matches nothing filters everything out while it fits, and nothing once it starts past the cap.
    expect(gestureRows(draft(), 'win32', ' '.repeat(shortcutSearchChars - 4) + 'qqqq')).toEqual([])
    expect(gestureRows(draft(), 'win32', ' '.repeat(shortcutSearchChars) + 'qqqq')).toHaveLength(all)
  })
  it('call every locked row built-in, as the All view does', () => {
    const rows = gestureRows(draft(), 'win32', '')
    expect(rows.filter(row => row.locked).map(row => row.source)).toEqual(rows.filter(row => row.locked).map(() => 'builtin'))
    expect(rows.find(row => row.id === 'documentTabs.rename')?.source).toBe('builtin')
    expect(ids(gestureRows(draft(), 'win32', '@source:built'))).toContain('documentTabs.rename')
    expect(ids(gestureRows(draft(), 'win32', '@source:fixed'))).toContain('documentTabs.rename')
  })
  it('show a choice only another platform offers as a change that Reset removes', () => {
    // ⌘ is macOS's own choice for Move Back into Main Window; a hand-edited file can carry it to Windows.
    const file = draft({ 'popout.returnToMain': 'meta' })
    const row = gestureRows(file, 'win32', '').find(entry => entry.id === 'popout.returnToMain')!
    expect(row).toMatchObject({ label: 'Ctrl+Double-click', currentToken: 'ctrl', changed: true, otherPlatform: true })
    expect(setGesture(file, 'popout.returnToMain', undefined, 'win32').gestures).toEqual({})
    // On macOS it is the default, which the file never needs: it applies, and nothing is flagged.
    expect(gestureRows(file, 'darwin', '').find(entry => entry.id === 'popout.returnToMain')).not.toHaveProperty('otherPlatform')
  })
  it('label keyboard paths from the draft, so a key changed on the page shows before OK', () => {
    const peek = (file: ShortcutFile) => gestureRows(file, 'win32', '').find(row => row.id === 'explorer.peekHover')!.keys
    expect(peek(draft())).toEqual([{ command: 'explorer.peek', label: expect.objectContaining({ text: 'Alt+F12' }) }])
    const remapped: ShortcutFile = { ...draft(), bindings: [{ command: 'explorer.peek', key: 'alt+f12', remove: true }, { command: 'explorer.peek', key: 'ctrl+shift+f12' }] }
    expect(peek(remapped)[0].label?.text).toBe('Ctrl+Shift+F12')
  })
})

describe('MouseView', () => {
  const render = (props: Partial<Parameters<typeof MouseView>[0]> = {}) =>
    renderToStaticMarkup(createElement(MouseView, { draft: draft(), onChange: () => {}, onClearFilters: () => {}, platform: 'linux', search: '', ...props }))
  it('draws a dropdown per remappable row, locks fixed rows with their reason, and links the editor setting', () => {
    const html = render({ draft: draft({ 'explorer.dropServerName': 'alt' }), onOpenPage: () => {} })
    expect(html).toContain('aria-label="Insert Server Name: modifier"')
    expect(html).toMatch(/<option value="alt" selected="">Alt<\/option>/)
    expect(html).toContain('<option value="off">Off</option>')
    expect(html).toContain('Many Linux desktops move the window on Alt+drag')
    expect(html).toContain('aria-label="Reset Insert Server Name to Ctrl"')
    expect(html).toContain('Shift extends a selection everywhere')
    expect(html).toContain('data-icon="lock"')
    expect(html).not.toContain('aria-label="Rename Tab: modifier"')
    // The linked setting shows its saved value and opens its page.
    expect(html).toContain('Ctrl+Click · <button type="button" class="mouse-link">Text Editor › General</button>')
    expect(html).toContain('Keyboard: Peek <span class="keybinding" role="img" aria-label="Alt+F12">')
    // Copy Name has no key of its own (Object Explorer's context menu reaches it): the title alone.
    expect(html).toContain('<span class="mouse-keyboard" id="mouse-explorer-dropServerName-keyboard">Keyboard: Copy Name</span>')
  })
  it('keeps the row header to the title and reads the details with the dropdown', () => {
    const html = render()
    expect(html).toContain('<th scope="row"><span class="mouse-gesture"><span class="mouse-dot" aria-hidden="true"></span><span class="mouse-title">Peek on Hover</span></span></th>')
    expect(html).toContain('aria-describedby="mouse-explorer-peekHover-about mouse-explorer-peekHover-keyboard"')
    expect(html).toContain('<span class="mouse-about" id="mouse-explorer-peekHover-about">Peeks the object')
  })
  it('reads the other-platform note and the keyboard path with the dropdown, and shows the id in the details', () => {
    const html = render({ draft: draft({ 'popout.returnToMain': 'meta' }), platform: 'win32' })
    const describedBy = /<select id="mouse-popout-returnToMain"[^>]*aria-describedby="([^"]+)"/.exec(html)?.[1].split(' ') ?? []
    const spans = new Map([...html.matchAll(/<span class="[^"]*" id="([^"]+)">((?:(?!<span class="mouse-).)*)/g)].map(match => [match[1], match[2]]))
    expect(describedBy).toEqual(['mouse-popout-returnToMain-about', 'mouse-popout-returnToMain-other', 'mouse-popout-returnToMain-keyboard'])
    expect(spans.get('mouse-popout-returnToMain-other')).toContain('only another platform offers')
    expect(spans.get('mouse-popout-returnToMain-keyboard')).toContain('Keyboard: Move Back into Main Window')
    expect(html).toContain('<span class="mouse-about mouse-id">Id: <code>popout.returnToMain</code></span>')
    // A row with neither names only its description.
    expect(html).toContain('aria-describedby="mouse-grid-addToSelection-about"')
  })
  it("shows the Options dialog's draft value of the linked setting when it is given", () => {
    // The mocked saved setting is Ctrl+Click; the page's draft says Alt+Click.
    expect(render({ multiCursorModifier: 'alt' })).toContain('<span class="mouse-binding-text">Alt+Click · Text Editor › General</span>')
  })
  it('says when nothing matches the search', () => {
    const empty = render({ search: 'no such gesture' })
    expect(empty).toContain('role="status">No gestures match.')
    expect(empty).toContain('>Clear filters</button>')
  })
})
