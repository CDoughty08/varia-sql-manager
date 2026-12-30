// The Options search box: which pages and rows match, and where in a label, without the DOM.
import type { Platform } from '../../../shared/commands/keybindings'
import { BUILT_IN_FORMAT_PROFILES, FORMAT_RULES, FORMAT_RULE_UI_BY_KEY, FORMAT_SECTION_META } from '../../../shared/formatting'
import { pagePath, settingDef, settingDefs, settingPages, settingsLimits, visibleSettings, type SettingDef, type SettingPage } from '../../../shared/settings/catalog'

/** Search text as matched: trimmed, runs of whitespace as one space, case-folded, at most `searchChars`. */
export const normalizeQuery = (text: string): string => text.slice(0, settingsLimits.searchChars).trim().replace(/\s+/g, ' ').toLowerCase()
const has = (text: string, query: string) => text.replace(/\s+/g, ' ').toLowerCase().includes(query)
/** Rows a page shows that are not settings, and the words they answer to. */
const providerTerms: Readonly<Record<string, readonly string[]>> = { theme: ['Appearance and Theme', 'Color theme', 'Color theme mode', 'View › Theme', 'dark', 'light', 'Calm graphite', 'Crisp neutral', 'Follow System', 'Matches OS', 'Dark theme palette', 'Light theme palette', 'Create Custom Theme', 'Open Themes Folder'] }
/** The Shortcuts page's own words: SSMS names it Keyboard, and it has mouse gestures too. Its commands and gestures have a search of their own there. */
export const shortcutsSearchTerms: readonly string[] = ['Keyboard and mouse shortcuts', 'keyboard', 'keys', 'keybinding', 'shortcut', 'mapping', 'mouse', 'gesture', 'chord', 'hotkey', 'keymap',
  'Mapping scheme', 'Import…', 'Export…', 'Reset All…', 'Search shortcuts', 'Record Keys', 'Modified', 'Conflicts', 'Unbound', 'Show other platforms']
/** What a page shows besides its settings: the label a result names it by, and the other words on it that find it. */
export interface PageContent {
  readonly label: string
  readonly words?: readonly string[]
}
const tabStyles = settingDef('textEditor.editorTab.activeTabEmphasis')
/** The styles a page shows as cards, by the names it gives them. */
const tabStyleNames = tabStyles.type === 'enum' ? tabStyles.values.map(choice => choice.label) : []
const pageContents: Readonly<Record<string, readonly PageContent[]>> = {
  'environment.fontsAndColors': [
    { label: 'Show settings for: Text Editor' },
    { label: 'Editor font size preview', words: ['Live Query Editor Preview'] }
  ],
  'environment.network': [
    { label: 'Proxy sign-in', words: ['Proxy User Name', 'Proxy Password', 'User Name', 'Password', 'Save Sign-In', 'Remove Sign-In', 'Basic', 'NTLM', 'Negotiate'] }
  ],
  'environment.queryHistory': [
    { label: 'Clear History', words: ['Stored history', 'delete history', 'remove recorded queries'] }
  ],
  'textEditor.editorTabAndStatusBar': [
    { label: 'Live Preview', words: ['Editor Tab Emphasis Studio', 'Multi-Environment Tab Strip', 'Split Editor Groups', 'Title Contrast'] },
    { label: 'Active Tab Emphasis Style', words: [...tabStyleNames, 'Reset Style Defaults'] },
    // The heading and three of its rows are named after the chosen style.
    { label: 'Customize the active tab', words: [...tabStyleNames.map(name => `Customize ${name}`), 'Theme Accent', 'Connection Color', 'Bottom Indicator Bar Thickness', 'Left Accent Bar Width', 'Top Focus Bar Thickness',
      'Active Side Hairline Opacity', 'Pill Outline Ring Opacity', 'Inactive Top Connection Stripe', 'Inactive Bottom Connection Stripe'] },
    { label: 'Query tab icons & split groups' }
  ],
  'textEditor.monacoAdvanced': [
    { label: 'Live Preview', words: ['Monaco Advanced live preview', 'Live Editor Preview'] }
  ],
  'textEditor.sqlFormatting': [
    { label: 'Formatting profiles', words: ['Built-in Profiles', 'Custom Profiles', 'New profile', 'Duplicate profile', 'Rename Profile', 'Delete profile', 'Import profile', 'Export profile', 'Detect Style', 'Extends', ...BUILT_IN_FORMAT_PROFILES.map(profile => profile.name)] },
    { label: 'Folder Trust', words: ['.varia-format.json', 'Trust Folder', 'trusted folders', 'Revoke'] },
    { label: 'Rule classes in this profile', words: ['Layout', 'Casing', 'Normalize', 'Rewrite'] },
    { label: 'Rule filters', words: ['Rule tier', 'Essentials', 'Show All', 'Filter rules by dialect', 'Filter rules by style class', 'Search formatting rules'] },
    { label: 'Scoped formatting defaults', words: ['Global default', 'T-SQL default', 'BigQuery default', 'Connection default', 'Built-in fallback'] },
    { label: 'Live Preview', words: ['Formatting Report', 'Apply to Query', 'Preview SQL Source', 'T-SQL Sample', 'BigQuery Sample', 'Current Editor SQL', 'Paste Custom SQL'] },
    ...FORMAT_RULES.map(rule => ({ label: FORMAT_RULE_UI_BY_KEY[rule.key].label, words: [FORMAT_SECTION_META[rule.section].label, ...rule.key === 'commaPos' ? ['Leading comma', 'Trailing comma'] : []] }))
  ],
  'textEditor.queryHints.general': [
    { label: 'Visibility presets', words: ['Visibility preset', 'Preset target', 'Include customized settings', 'Use preset', 'Undo preset', 'Preset preview',
      'Quiet', 'Review imports', 'Explore schema', 'Review execution', 'All available', 'Per-hint settings', 'SQL Server overrides', 'BigQuery overrides'] }
  ],
  'textEditor.queryHints.inline': [
    { label: 'Hint to Show', words: ['Reset Hint'] }
  ],
  'textEditor.queryHints.statement': [
    { label: 'Hint to Show', words: ['Reset Hint'] }
  ],
  'textEditor.queryHints.trace': [
    { label: 'Reset Hint' }
  ],
  'textEditor.queryHints.appearance': [
    { label: 'Label defaults' },
    { label: 'Customize a hint', words: ['Hint to Customize', 'Reset Appearance', 'Dark preview', 'Light preview', 'Low contrast'] },
    { label: 'Layout and visibility' }
  ],
  'integrationServices.remoteHost': [
    { label: 'Host status & activation', words: ['Host status & activation (Opt-In)', 'Enable Remote Execution Host', 'Remote host executable', 'Varia.SsisRemoteHost.exe path'] },
    { label: 'Host Run Mode', words: ['User-Session Auto-Start', 'Personal Dev Box', 'Windows Service (Unattended)', 'Shared Runner', 'Service account', 'Service Log On As account (DOMAIN\\user or gMSA)', 'gMSA'] },
    { label: 'Network & execution limits', words: ['Network Binding & Policy Containment', 'Bind address', 'Port', 'TLS 1.3 Port', 'Max concurrent runs', 'Max run duration', 'Allow connections from other computers on the network', 'Allow LAN interface binding (non-loopback)', 'Save Policy', 'Refresh Status'] },
    { label: 'Allow remote editor dialogs', words: ['Allow remote editor dialogs (user session or Remote Desktop only)', 'Allow Remote WinForms streaming', 'WinForms'] },
    { label: 'Allow Execute Process tasks' },
    { label: 'Allowed File Folders', words: ['Allowed file roots', 'AllowedRoots', 'Add Folder'] },
    { label: 'Live pairing code & host fingerprint', words: ['Client Pairing & Host Fingerprint', 'Out-of-Band Client Pairing', 'Generate Pairing Code', 'Host fingerprint (SHA-256)', 'mTLS', 'TLS 1.3'] },
    { label: 'Paired clients', words: ['Client pairing', 'Revoke client'] }
  ]
}

/** Elsewhere the Remote Execution Host page only says that it needs Windows. */
const windowsOnlyContents = 'integrationServices.remoteHost'
const contentsOf = (page: string, platform: Platform): readonly PageContent[] => page === windowsOnlyContents && platform !== 'win32' ? [] : pageContents[page] ?? []

export const settingMatches = (def: SettingDef, query: string): boolean =>
  [def.label, def.title ?? '', def.description, def.group ?? '', ...def.keywords ?? []].some(text => has(text, query))
export interface SearchPageResult {
  readonly page: SettingPage
  readonly path: string
  readonly settings: readonly SettingDef[]
  readonly matchTheme: boolean
  readonly matchShortcuts: boolean
  readonly matchedByPage: boolean
  /** Labels of the page's own contents that match. */
  readonly contents: readonly string[]
  /** Whether the results show a row that opens the page: for `contents`, or for a page found by name with nothing else to list. */
  readonly opensPage: boolean
  readonly count: number
}
export interface SearchAllResult {
  readonly query: string
  readonly pages: readonly SearchPageResult[]
  readonly totalMatches: number
  readonly shown: ReadonlySet<string>
}
/**
 * Searches every visible Options page and returns each matching page together with its matched settings, theme/shortcuts
 * match flags, match count, and ancestor page ids for the navigation tree. Undefined when the normalized query is empty.
 */
export function searchAllOptions(text: string, platform: Platform, defs: readonly SettingDef[] = settingDefs): SearchAllResult | undefined {
  const query = normalizeQuery(text)
  if (!query) return undefined
  const visible = visibleSettings(platform, defs)
  const pages: SearchPageResult[] = []
  for (const page of settingPages) {
    if (!page.layout) continue
    const path = pagePath(page.id).map(node => node.title).join(' › ')
    const matchedByPage = has(path, query) || has(page.description ?? '', query)
    const pageDefs = visible.filter(def => def.page === page.id)
    const matchedDefs = pageDefs.filter(def => settingMatches(def, query))
    const matchTheme = page.provider === 'theme' && (providerTerms.theme.some(term => has(term, query)) || (matchedByPage && !matchedDefs.length))
    const matchShortcuts = page.layout === 'shortcuts' && (matchedByPage || shortcutsSearchTerms.some(term => has(term, query)))
    const contents = contentsOf(page.id, platform).filter(item => [item.label, ...item.words ?? []].some(term => has(term, query))).map(item => item.label)
    if (!matchedByPage && !matchTheme && !matchShortcuts && !matchedDefs.length && !contents.length) continue
    const settings = matchedDefs.length ? matchedDefs : matchedByPage ? pageDefs : []
    const listed = settings.length + (matchTheme ? 1 : 0) + (matchShortcuts ? 1 : 0) + contents.length
    pages.push({ page, path, settings, matchTheme, matchShortcuts, matchedByPage, contents, opensPage: contents.length > 0 || !listed, count: listed || 1 })
  }
  return {
    query,
    pages,
    totalMatches: pages.reduce((sum, item) => sum + item.count, 0),
    shown: new Set(pages.flatMap(item => pagePath(item.page.id).map(node => node.id)))
  }
}
/**
 * The pages a query finds, with their ancestors so the tree can show them; undefined for an empty query, which filters
 * nothing. Settings Options does not show on `platform` never match.
 */
export function searchPages(text: string, platform: Platform, defs: readonly SettingDef[] = settingDefs): { readonly pages: readonly string[]; readonly shown: ReadonlySet<string> } | undefined {
  const found = searchAllOptions(text, platform, defs)
  return found && { pages: found.pages.map(item => item.page.id), shown: found.shown }
}
/** A label split around the query's matches, for highlighting; one unmatched part when nothing matches. */
export function highlightParts(label: string, text: string): { readonly text: string; readonly match: boolean }[] {
  const query = normalizeQuery(text)
  if (!query) return [{ text: label, match: false }]
  const parts: { text: string; match: boolean }[] = [], lower = label.toLowerCase()
  let at = 0
  for (let found = lower.indexOf(query); found >= 0; found = lower.indexOf(query, found + query.length)) {
    if (found > at) parts.push({ text: label.slice(at, found), match: false })
    parts.push({ text: label.slice(found, found + query.length), match: true })
    at = found + query.length
  }
  if (at < label.length) parts.push({ text: label.slice(at), match: false })
  return parts
}
