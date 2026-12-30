import { describe, expect, it } from 'vitest'
import { commandDescriptor, commandIds, paletteLabel } from '../src/shared/commands/catalog'
import { contextKeyNames } from '../src/shared/commands/context-keys'
import { renderCommandDocs } from '../src/shared/commands/docs'
import { contextMenuIds, menuIds, submenuIds, submenus, type SubmenuId } from '../src/shared/commands/menus'

// Regenerate after changing the catalogue, menus, context keys, or reserved keys: npx vitest run tests/commands-docs.test.ts -u
describe('generated command documentation', () => {
  const docs = renderCommandDocs()
  it('keeps docs/commands.md in sync', async () => {
    await expect(docs).toMatchFileSnapshot('../docs/commands.md')
  })
  it('lists every command and context key', () => {
    // Within the command tables: a command placed in a menu also appears in the menu tables, which hid a whole category's absence.
    const commands = docs.slice(docs.indexOf('\n## Commands ('), docs.indexOf('\n## Menus\n'))
    for (const id of commandIds) expect(commands, id).toContain(`| \`${id}\` |`)
    for (const key of contextKeyNames) expect(docs, key).toContain(`| \`${key}\` |`)
    expect(docs).toContain(`## Commands (${commandIds.length})`)
    expect(paletteLabel('query.execute')).toBe('Query: Execute')
  })
  it('gives one icon to one idea: BigQuery\'s Properties as SQL Server\'s, and Restore / Clone not Copy\'s', () => {
    const icon = (id: 'explorer.bigQueryProperties' | 'explorer.properties' | 'explorer.bigQueryTimeTravelClone' | 'explorer.copyName') => commandDescriptor(id).icon
    expect(icon('explorer.bigQueryProperties')).toBe(icon('explorer.properties'))
    expect(icon('explorer.bigQueryTimeTravelClone')).not.toBe(icon('explorer.copyName'))
  })
  it('distinguishes hiding a column from showing all columns', () => {
    expect(commandDescriptor('output.hideColumn').icon).toBe('eye-closed')
    expect(commandDescriptor('output.showAllColumns').icon).toBe('eye')
  })

  it('shows each platform\'s keys and marks native ones', () => {
    expect(docs).toContain('| New Query | `file.new` | Ctrl+N | Ctrl+N | ⌘N | `!documentBusy` | File › New Query |')
    expect(docs).toContain('| Redo | `edit.redo` | Ctrl+Y *, Ctrl+Shift+Z * | Ctrl+Y *, Ctrl+Shift+Z * | ⇧⌘Z * | Always | Edit › Redo; Text field context menu › Redo |')
    expect(docs).toContain('| Show Context Menu (not in the palette) | `workbench.showContextMenu` | Shift+F10, Menu | Shift+F10, Menu | ⇧F10 | `!quickInputVisible` | — |')
    expect(docs).toContain('Query tab context menu › Open Containing Folder (Windows, Linux only); Query tab context menu › Reveal in Finder (macOS only) |')
    const where = '(`editorFocus \\|\\| queryBarFocus`)'
    const output = "F5 (`activePanel == 'output' && !activeDocumentIsSsis && !activeDocumentIsSsisOperations && !activeDocumentIsJobActivity && !activeDocumentIsFleetJobActivity && !activeDocumentIsJobHistory`)"
    expect(docs).toContain('| Execute | `query.execute` | ' + [`F5 ${where}, Ctrl+Enter ${where}, Ctrl+E ${where}, ${output}`, `F5 ${where}, Ctrl+Enter ${where}, Ctrl+E ${where}, ${output}`, `F5 ${where}, ⌘↩ ${where}, ${output}`].join(' | ') + ' |')
    expect(docs).toContain('| Toggle Word Wrap | `editor.toggleWordWrap` | Alt+Z | Alt+Z | — | Always; checked when `editorWordWrap` | Edit › Advanced › Word Wrap |')
    expect(docs).toContain('| Uncomment Selection | `edit.uncommentLines` | Ctrl+K Ctrl+U * | Ctrl+K Ctrl+U * | ⌘K ⌘U * | `activeDocumentIsText` | Edit › Advanced › Uncomment Selection |')
    // Varia's own editor chords are marked like Monaco's: the editor dispatches them.
    expect(docs).toContain('| Toggle Bookmark | `edit.toggleBookmark` | Ctrl+K Ctrl+K * | Ctrl+K Ctrl+K * | ⌘K ⌘K * | `activeDocumentIsText` | Edit › Bookmarks › Toggle Bookmark |')
    expect(docs).toContain('| Find Next | `edit.findNext` | F3 * | F3 * | ⌘G *, F3 * | `activeDocumentIsText` | Edit › Find and Replace › Find Next |')
    expect(docs).toContain('| Save Window Layout… | `layout.save` | — | — | — | Always | View › Save Window Layout…; Window › Save Window Layout… |')
    expect(docs).toContain('| Create Custom Theme… | `preferences.createTheme` | — | — | — | Always | View › Theme › Create Custom Theme… |')
  })
  it('lists every menu\'s items in order, title-bar menus first, with each context menu\'s use', () => {
    const menus = docs.slice(docs.indexOf('\n## Menus\n'), docs.indexOf('\n## Context keys'))
    const sections = menus.split('\n#### ').slice(1)
    expect(sections).toHaveLength(menuIds.length)
    expect(menus.indexOf('### Context menus')).toBeGreaterThan(menus.indexOf('#### Window (Alt+W)'))
    menuIds.forEach((menu, index) => {
      const section = sections[index]
      for (const id of commandIds.filter(id => commandDescriptor(id).menus?.some(placement => placement.menu === menu))) expect(section, `${menu}: ${id}`).toContain(`| \`${id}\` |`)
      // A dynamic title is documented by its pattern: Script … as names the selected object.
      const title = (id: SubmenuId) => submenus[id].dynamicTitle === 'scriptAs' ? 'Script … as' : submenus[id].title
      for (const id of submenuIds.filter(id => submenus[id].placements.some(placement => placement.menu === menu))) expect(section.replaceAll('**', ''), `${menu}: ${id}`).toContain(`| ${title(id)} › | Submenu: `)
    })
    for (const menu of contextMenuIds) expect(menus).toMatch(new RegExp(`#### .* \\(\`${menu.replace('.', '\\.')}\`\\)\n\n(Right-c|C)lick `))
    expect(menus).toContain('| `z_quit` | E**x**it | `window.close` | Windows only |')
    expect(menus).toContain('| `z_quit` | **Q**uit | `window.close` | Linux only |')
    expect(menus).toContain('| `0_connect` | **C**onnect… | `connection.connect` | `(explorerNode == \'server\' && !explorerMultiSelected) \\|\\| explorerNode == \'background\'` |')
    expect(menus).toContain('| `3_file` | **O**pen Containing Folder | `file.revealInFolder` | Windows, Linux only |')
    expect(menus).toContain('| `3_file` | Reveal in Finder | `file.revealInFolder` | macOS only |')
    expect(menus).toContain('| `0_connection` | C**o**nnection › | Submenu: Query › Connection | Always |')
    expect(menus).toContain('Submenu: Object Explorer context menu › Filter by Category | Windows, Linux only')
    expect(menus).toContain('| theme items | **D**ark, **L**ight, Follow **S**ystem | `preferences.setTheme` | Always |')
    expect(menus).toContain('| `4_window` | Minimize | Electron role `minimize` | macOS only |')
    // Plans open in their own tabs, so the output menu's targets are only the views outputView names.
    expect(menus).toContain('Right-click the results grid or Messages, or press Shift+F10 or the context-menu key where it has focus.')
    expect(menus).not.toMatch(/XML plan/)
  })
})
