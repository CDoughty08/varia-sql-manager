// Renders docs/settings.md from the settings catalogue; tests/settings-catalog.test.ts keeps the file in sync.
import { pagePath, settingDefs, settingPages, settingsLimits } from './catalog'
import type { SettingDef, SettingPage } from './types'
import { renamedSettings } from './schema'

// `<` outside code spans would start an HTML tag ("Select Top <n> Rows").
const cell = (value: string) => value.replaceAll('|', '\\|').split('`').map((part, index) => index % 2 ? part : part.replaceAll('<', '&lt;')).join('`')
const row = (cells: readonly string[]) => '| ' + cells.map(cell).join(' | ') + ' |'
const table = (header: readonly string[], rows: readonly (readonly string[])[]) => [row(header), row(header.map(() => '---')), ...rows.map(row)].join('\n')
const code = (value: string) => '`' + value + '`'

function valueText(def: SettingDef, value: boolean | number | string): string {
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (def.type === 'enum') return def.values.find(item => item.value === value)?.label ?? String(value)
  if (typeof value === 'number') return value.toLocaleString('en-US') + (def.type === 'integer' && def.unit ? ' ' + def.unit : '')
  return value === '' ? '(empty)' : value
}
function typeText(def: SettingDef): string {
  if (def.type === 'boolean') return 'Boolean'
  if (def.type === 'integer') return `Integer ${def.min.toLocaleString('en-US')}–${def.max.toLocaleString('en-US')}${def.unit ? ' ' + def.unit : ''}`
  if (def.type === 'text') return `Text, at most ${def.maxLength.toLocaleString('en-US')} characters`
  return 'One of ' + def.values.map(item => `${code(item.value)} (${item.label})`).join(', ')
}
const applies = { immediately: 'At once', nextExecution: 'Next execution', newConnections: 'New connections' } as const
function enabledByNote(rule: NonNullable<SettingDef['enabledBy']>): string {
  if (typeof rule === 'string') return `Grayed while ${code(rule)} is False.`
  if ('values' in rule) {
    const other = settingDefs.find(item => item.key === rule.key)
    const names = rule.values.map(val => other?.type === 'enum' ? other.values.find(choice => choice.value === val)?.label ?? val : val)
    const joined = names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : names[0] ?? ''
    return `Grayed unless ${code(rule.key)} is ${joined}.`
  }
  const base = settingDefs.find(item => item.key === rule.defaultKey)
  const label = base?.type === 'enum' ? base.values.find(choice => choice.value === rule.value)?.label ?? rule.value : rule.value
  return `Grayed unless ${code(rule.defaultKey)} or a per-use route resolves to ${label}.`
}
function notes(def: SettingDef): string {
  const parts = [def.description]
  if (def.hint) parts.push(`Shown after the field: ${def.hint}.`)
  if (def.title) parts.push(`Named "${def.title}" outside its section.`)
  if (def.hidden) parts.push('Not shown in Options.')
  if (def.disabledWhen) parts.push(`Grayed while ${code(def.disabledWhen)} is True.`)
  if (def.enabledBy) parts.push(enabledByNote(def.enabledBy))
  return parts.join(' ')
}
const breadcrumb = (page: SettingPage) => pagePath(page.id).map(node => node.title).join(' › ')

function pageSection(page: SettingPage): string {
  const defs = settingDefs.filter(def => def.page === page.id)
  const intro = [page.description, page.provider === 'theme' ? 'Preview Dark, Light or Follow System and choose a palette for each appearance. Choosing a mode in **View ▸ Theme** replaces only the mode preview, even when you choose the marked mode again. Both palette choices and your other edits stay pending until you apply or discard them. Varia saves theme choices in `appearance.json`. See [Color themes](themes/README.md) for **Create Custom Theme…** and **Open Themes Folder**.' : '',
    page.layout === 'shortcuts' ? 'Use the table to select a command and the inspector below it to edit shortcuts. The Keyboard and Mouse views share a search. When nothing matches, **Clear filters** shows all rows again. Varia stores both in `shortcuts.json` (docs/commands.md lists the defaults). If a two-part shortcut needs the editor scope, choose **Use in SQL Query Editor** and then **Assign**.' : ''].filter(Boolean).join(' ')
  // A sectioned page lists its sections, and its table leads with each row's section, in the order Options shows them.
  const sections = page.sections ?? []
  const sectionList = sections.length ? 'Sections: ' + sections.map(section => section.description ? `**${section.label}** (${section.description.replace(/\.$/, '')})` : `**${section.label}**`).join(', ') + '.' : ''
  const ordered = sections.length ? sections.flatMap(section => defs.filter(def => def.group === section.label)) : defs
  const rows = ordered.map(def => [...sections.length ? [def.group ?? ''] : [], code(def.key), def.label, typeText(def), valueText(def, def.default),
    def.platforms ? def.platforms.join(', ') : 'All', applies[def.applies ?? 'immediately'], notes(def)])
  const header = [...sections.length ? ['Section'] : [], 'Setting key', 'Label', 'Type and bounds', 'Default', 'Platforms', 'Applies', 'What it changes']
  return [`### ${breadcrumb(page)}`, intro, sectionList, rows.length ? table(header, rows) : '_No settings yet._']
    .filter(Boolean).join('\n\n')
}

function tree(): string {
  const lines: string[] = []
  const walk = (parent: string | undefined, depth: number) => {
    for (const page of settingPages.filter(node => node.parent === parent)) {
      lines.push(`${'  '.repeat(depth)}- ${page.title}${page.layout ? ` (${code(page.id)})` : ''}`)
      walk(page.id, depth + 1)
    }
  }
  walk(undefined, 0)
  return lines.join('\n')
}

const limitNotes: Readonly<Record<keyof typeof settingsLimits, string>> = {
  fileBytes: 'Bytes in `settings.json`, read and written',
  unknownKeys: 'Unknown keys kept from a newer version',
  keyChars: 'Characters in a setting key',
  unknownStringChars: 'Characters in a kept unknown string value',
  searchChars: 'Characters in the Options search box',
  warningLabels: 'Setting labels a salvage warning names before "and N more"'
}

export function renderSettingsDocs(): string {
  return `# Settings

<!-- Generated from src/shared/settings/. Regenerate with: npx vitest run tests/settings-catalog.test.ts -u -->

Settings are edited in Tools › Options. Every setting is declared once in \`src/shared/settings/\` (pages in \`pages.ts\`, one file per area,
aggregated by \`catalog.ts\`); defaults, bounds and the zod schemas main and the renderer validate with are built from
those declarations.

## Pages

${tree()}

A node without a page id is a category: selecting it shows its first page (or its first listed page while filtered). The arrow beside a category opens and closes it without leaving the page (a searched or filtered tree stays open). Drag the navigation splitter (or resize with keyboard arrows) to adjust the rail width. The search box (Ctrl+E, ⌘E on macOS) searches across every page into grouped **Search Results** with match highlighting: settings can be changed there, and the sections, commands and fields a page has besides them (a formatting rule, Clear History, the proxy sign-in, the tab styles, Record Keys) are a row with a button that opens the page. It does not look in the list of shortcuts, which has a search of its own on its page, nor in the choices of a setting. **Modified** filters to the edits not saved yet (values saved earlier, in Options or elsewhere, are not counted), each with a **Revert** button that puts back its saved value; elsewhere a row whose value differs from its default shows a dot and a button that resets it to the default. On **Query Hints › Inline** and **Statements**, **Hint to Show** narrows the page to one hint, and rows leave out the hint's name that their heading already gives. The **SQL Server overrides** and **BigQuery overrides** pages show the hint name and current visibility. Search and Modified show the full label and engine. Use **Apply** to save without closing, **OK** to save and close, or **Reset Page** to restore the active page's defaults (on SQL Formatting it is **Reset Engine Settings**, since the rules belong to profiles that save at once). The panel under the page gives the numbers a setting allows, and a value that cannot be saved is marked when its field loses the focus. A badge says when a change waits for the next execution or new connections: beside the page's title when that goes for every row, else on the row. Closing with unsaved changes asks before discarding.

## Settings

${settingPages.filter(page => page.layout).map(pageSection).join('\n\n')}

## Storage

- \`<userData>/WorkbenchProfile-v2/settings.json\` holds \`{ "version": 1, "values": { ... } }\` with overrides sorted by key.
  Varia keeps a saved tab indicator thickness even if it matches the default.
  Keys this version does not know (a newer version's) are kept verbatim, up to
  ${settingsLimits.unknownKeys}, when they hold a boolean, a finite number or a string of at most ${settingsLimits.unknownStringChars} characters.
- Only main reads and writes it (\`SettingsStore\`). Every change is a patch of changed keys (\`null\` resets one), validated
  strictly; main reads the file again before each write, merges, and writes atomically. A change that changes nothing
  writes nothing.
- An invalid file (too large, not UTF-8, not JSON, or not that shape) is renamed to
  \`settings.json.invalid-<uuid>.json\`. Varia warns you and starts with defaults if the file was invalid at startup.
  If it becomes invalid after loading, Varia applies your changes to the last good settings and keeps a copy of the
  damaged file. If saving fails, check file permissions, close other programs using the file or free up disk space,
  then retry in Options. A file with
  values this version does not support is salvaged: the original is kept the same way, the other values are written
  back, and the warning names the affected settings. For custom environment rules with a typo, Varia keeps valid
  rules for other tags. When that write fails, the values stay in memory and the next change
  writes them. A file that cannot be read (permissions, a folder at the path) is never replaced: Options does not
  open, and changes are refused.
- Migration: when \`settings.json\` does not exist, a \`scripting-options.json\` from an earlier version is imported into
  the \`objectExplorer.scripting.*\` keys and left untouched; it is not read again once \`settings.json\` exists or was
  reset. When the import cannot be written, its values apply for the session and the next start imports again.
- Renamed settings: a key an earlier version stored under its old name carries its value to each new key the file does
  not set, and the next write drops the old name. A value the new key cannot hold is dropped without a warning.
  ${Object.entries(renamedSettings).map(([old, keys]) => code(old) + ' became ' + keys.map(code).join(' and ')).join('; ')}.
- The color theme stays in \`appearance.json\` (View › Theme); connection profiles keep their own Advanced properties.

## Limits

${table(['Limit', 'Value', 'What it bounds'], Object.entries(settingsLimits).map(([key, value]) => [code(key), value.toLocaleString('en-US'), limitNotes[key as keyof typeof settingsLimits]]))}

A patch holds at most one entry per setting (${settingDefs.length} today).
`
}
