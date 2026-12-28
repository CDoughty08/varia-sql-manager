// The Options search box: which pages and rows match, and where in a label, without the DOM.
import type { Platform } from '../../../shared/commands/keybindings'
import { FORMAT_RULES, FORMAT_RULE_UI_BY_KEY, FORMAT_SECTION_META } from '../../../shared/formatting'
import { pagePath, settingDefs, settingPages, settingsLimits, visibleSettings, type SettingDef, type SettingPage } from '../../../shared/settings/catalog'

/** Search text as matched: trimmed, runs of whitespace as one space, case-folded, at most `searchChars`. */
export const normalizeQuery = (text: string): string => text.slice(0, settingsLimits.searchChars).trim().replace(/\s+/g, ' ').toLowerCase()
const has = (text: string, query: string) => text.replace(/\s+/g, ' ').toLowerCase().includes(query)
/** Rows a page shows that are not settings, and the words they answer to. */
const providerTerms: Readonly<Record<string, readonly string[]>> = { theme: ['Color theme', 'View › Theme', 'dark', 'light', 'Dark theme palette', 'Light theme palette', 'Create Custom Theme', 'Open Themes Folder'] }
/** The Shortcuts page's own words: SSMS names it Keyboard, and it has mouse gestures too. */
export const shortcutsSearchTerms: readonly string[] = ['Keyboard and mouse shortcuts', 'keyboard', 'keys', 'keybinding', 'shortcut', 'mapping', 'mouse', 'gesture', 'chord', 'hotkey', 'keymap']
/** What a page shows besides its settings: the label a result names it by, and the other words on it that find it. */
export interface PageContent {
  readonly label: string
  readonly words?: readonly string[]
}
const pageContents: Readonly<Record<string, readonly PageContent[]>> = {
  'environment.network': [
    { label: 'Proxy sign-in', words: ['Proxy user name', 'Proxy password', 'User name', 'Password', 'Save sign-in', 'Remove sign-in', 'Basic', 'NTLM', 'Negotiate'] }
  ],
  'environment.queryHistory': [
    { label: 'Clear History', words: ['Stored history', 'delete history', 'remove recorded queries'] }
  ],
  'textEditor.sqlFormatting': [
    { label: 'Formatting profiles', words: ['Built-in Profiles', 'Custom Profiles', 'New profile', 'Duplicate profile', 'Rename profile', 'Delete profile', 'Import profile', 'Export profile', 'Detect Style', 'Extends'] },
    { label: 'Folder Trust', words: ['.varia-format.json', 'Trust Folder', 'trusted folders', 'Revoke'] },
    { label: 'Rule classes in this profile', words: ['Layout', 'Casing', 'Normalize', 'Rewrite'] },
    { label: 'Scoped formatting defaults', words: ['Global default', 'T-SQL default', 'BigQuery default', 'Connection default', 'Built-in fallback'] },
    { label: 'Live Preview', words: ['Formatting Report', 'Apply to query'] },
    ...FORMAT_RULES.map(rule => ({ label: FORMAT_RULE_UI_BY_KEY[rule.key].label, words: [FORMAT_SECTION_META[rule.section].label, ...rule.key === 'commaPos' ? ['Leading comma', 'Trailing comma'] : []] }))
  ],
  'textEditor.queryHints.general': [
    { label: 'Visibility presets', words: ['Visibility preset', 'Preset target', 'Include customized settings', 'Use preset', 'Undo preset'] }
  ],
  'integrationServices.remoteHost': [
    { label: 'Host Status & Activation', words: ['Host Status & Activation (Opt-In)', 'Enable Remote Execution Host on this Windows machine', 'Varia.SsisRemoteHost.exe path'] },
    { label: 'Host run mode', words: ['User-Session Auto-Start', 'Windows Service (Unattended)', 'Service Log On As account (DOMAIN\\user or gMSA)'] },
    { label: 'Network Binding & Policy Containment', words: ['Bind address', 'TLS 1.3 Port', 'Max concurrent runs', 'Max run duration (sec)', 'Allow LAN interface binding (non-loopback)', 'Save Policy', 'Refresh Status'] },
    { label: 'Allow Remote WinForms streaming', words: ['Allow Remote WinForms streaming (User-Session / RDS only)'] },
    { label: 'Allow Execute Process tasks' },
    { label: 'Allowed file roots', words: ['Allowed file roots (AllowedRoots)', 'Add Root'] },
    { label: 'Live Pairing Code & Host Fingerprint', words: ['Out-of-Band Client Pairing', 'Generate Pairing Code', 'Host TLS SHA-256'] },
    { label: 'Paired Clients', words: ['Client pairing', 'Revoke client'] }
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
