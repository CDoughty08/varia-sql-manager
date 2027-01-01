// Tools › Options as a form: the page tree, each page's rows, the draft they edit, and what OK saves, without the DOM,
// so the rules run in Node.
import type { Platform } from '../../../shared/commands/keybindings'
import {
  defaultSettings, pageById, settingDefs, settingPages, visibleSettings, type SettingDef, type SettingKey, type SettingPage, type SettingsValues
} from '../../../shared/settings/catalog'
import { SettingsConflictError, valueSchema, type SettingsPatch } from '../../../shared/settings/schema'
import { inspectCustomEnvironmentRules } from '../../../shared/safety/guardrails'
import { FORMAT_RULE_UI_BY_KEY, FORMAT_RULES, STYLE_CLASS_BADGES, type SqlFormatRuleKey } from '../../../shared/formatting'
import type { ApiResult } from '../../../shared/contracts'
import type { ShortcutFile } from '../../../shared/commands/shortcut-schema'
import type { ResolvedTheme, SyntaxStyle, ThemePreference, ThemePreferencePatch } from '../../../shared/theme/types'

function syntaxTokenVars(prefix: string, style: SyntaxStyle): Record<string, string> {
  const parts = new Set(style.fontStyle.split(/\s+/).filter(Boolean))
  return {
    [`--sql-${prefix}`]: style.foreground,
    [`--sql-${prefix}-style`]: parts.has('italic') ? 'italic' : 'normal',
    [`--sql-${prefix}-weight`]: parts.has('bold') ? '700' : '400'
  }
}

/** CSS custom properties for SQL syntax tokens in Options previews, matching the active theme's foreground and fontStyle. */
export function sqlSyntaxCssVars(theme?: ResolvedTheme): Record<string, string> | undefined {
  if (!theme) return undefined
  return {
    ...syntaxTokenVars('kw', theme.syntax.keyword),
    ...syntaxTokenVars('op', theme.syntax.operator),
    ...syntaxTokenVars('fn', theme.syntax.predefined),
    ...syntaxTokenVars('str', theme.syntax.string),
    ...syntaxTokenVars('num', theme.syntax.number),
    ...syntaxTokenVars('cm', theme.syntax.comment)
  }
}

/** Monaco toggles both OpenType features. Leave the SQL intact so fonts without ligatures render it normally. */
export function previewFontFeatures(draft: OptionsDraft): string {
  return draft['textEditor.monaco.fontLigatures'] === true ? '"liga" on, "calt" on' : '"liga" off, "calt" off'
}

/** A SQL preview's line height in px, as the query editor's: `lineHeight` in Monaco's bounds, or with 0 its automatic ratio. */
export function previewLineHeight(fontSize: number, lineHeight: number, platform: string): number {
  return lineHeight > 0 ? Math.min(48, Math.max(8, Math.round(lineHeight))) : Math.max(8, Math.round(fontSize * (platform === 'darwin' ? 1.5 : 1.35)))
}

export const optionsRailLimits = { minWidth: 180, maxWidth: 340, defaultWidth: 224 } as const
const railStorageKey = 'varia.options.railWidth'
const railStorage = (): Storage | undefined => { try { return globalThis.localStorage } catch { return undefined } }

/** Bounds the navigation tree sidebar width safely against the current window width. */
export function clampOptionsRailWidth(width: number, dialogWidth = 960): number {
  const maxAllowed = Math.max(optionsRailLimits.minWidth, Math.min(optionsRailLimits.maxWidth, Math.round(dialogWidth * 0.42)))
  if (!Number.isFinite(width)) return Math.min(optionsRailLimits.defaultWidth, maxAllowed)
  return Math.max(optionsRailLimits.minWidth, Math.min(maxAllowed, Math.round(width)))
}
export function loadOptionsRailWidth(dialogWidth = 960): number {
  try {
    const raw = railStorage()?.getItem(railStorageKey)
    if (!raw) return clampOptionsRailWidth(optionsRailLimits.defaultWidth, dialogWidth)
    return clampOptionsRailWidth(Number(raw), dialogWidth)
  } catch { return clampOptionsRailWidth(optionsRailLimits.defaultWidth, dialogWidth) }
}
export function saveOptionsRailWidth(width: number): void {
  if (!Number.isFinite(width)) return
  try { railStorage()?.setItem(railStorageKey, String(clampOptionsRailWidth(width, 1600))) } catch { /* Ignored when storage is unavailable. */ }
}

/** The dialog's edits across every page: typed values, or the text of an integer field that is not a whole number yet. */
export type OptionsDraft = Readonly<Record<SettingKey, boolean | number | string>>
export interface OptionChoice { readonly value: string; readonly label: string }
/** One row: its control's value as text, whether it differs from its default (its label is bold and has a dot), and whether it is greyed. */
export interface SettingRow {
  readonly key: SettingKey
  readonly def: SettingDef
  readonly value: string
  readonly choices?: readonly OptionChoice[]
  readonly changed: boolean
  readonly disabled: boolean
}
/** In "Output type · Visibility", the hint heading supplies the first part and an override heading supplies the last. */
export function labelParts(def: SettingDef): { readonly prefix?: string; readonly own: string; readonly suffix?: string } {
  const prefix = def.group ? `${def.group} · ` : ''
  if (prefix && def.label.startsWith(prefix)) return { prefix, own: def.label.slice(prefix.length) }
  const suffix = ' · Visibility'
  if (def.group === 'Visibility overrides' && def.label.endsWith(suffix)) return { own: def.label.slice(0, -suffix.length), suffix }
  return { own: def.label }
}

export interface RowGroup { readonly label?: string; readonly description?: string; readonly rows: readonly SettingRow[] }
/** A page as it shows: the provider's rows first (Environment › General's theme note), then its settings by group. */
export interface PageForm { readonly page: SettingPage; readonly provider?: 'theme'; readonly groups: readonly RowGroup[] }

const booleanChoices: readonly OptionChoice[] = [{ value: 'true', label: 'True' }, { value: 'false', label: 'False' }]
/** The first page at or under `id` that has a layout (and is in `allowed`, when filtered): selecting a category shows it. */
export function firstPage(id: string, allowed?: ReadonlySet<string>): string {
  const page = pageById(id)
  if (!page || page.layout) return id
  const children = settingPages.filter(node => node.parent === id)
  if (allowed) {
    for (const child of children) {
      if (!allowed.has(child.id)) continue
      const found = firstPage(child.id, allowed)
      if (allowed.has(found)) return found
    }
  }
  const child = children[0]
  return child ? firstPage(child.id) : id
}
export const childrenOf = (id: string | undefined): readonly SettingPage[] => settingPages.filter(page => page.parent === id)
/** The ids of a page's ancestors, root first: what must be expanded for it to show. */
export function ancestorIds(id: string): string[] {
  const ids: string[] = []
  for (let page = pageById(id); page?.parent; page = pageById(page.parent)) ids.unshift(page.parent)
  return ids
}
export interface TreeRow { readonly page: SettingPage; readonly level: number; readonly expandable: boolean; readonly expanded: boolean }
/**
 * The tree's visible rows in order: children of expanded nodes, limited to `shown` (search results and their
 * ancestors) when given. `level` is 1-based, for aria-level.
 */
export function treeRows(expanded: ReadonlySet<string>, shown?: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = []
  const walk = (parent: string | undefined, level: number) => {
    for (const page of childrenOf(parent)) {
      if (shown && !shown.has(page.id)) continue
      const expandable = childrenOf(page.id).some(child => !shown || shown.has(child.id)), open = expandable && (expanded.has(page.id) || !!shown)
      rows.push({ page, level, expandable, expanded: open })
      if (open) walk(page.id, level + 1)
    }
  }
  walk(undefined, 1)
  return rows
}

const textOf = (value: boolean | number | string) => String(value)
/**
 * Greyed: a `disabledWhen` setting is True, or an `enabledBy` rule is not satisfied, in the draft. A value that cannot be
 * saved keeps its field open, since it stops OK and could not be corrected in a greyed one; so does the field of
 * `correcting`, whose value has just become valid under the user's typing.
 */
export function rowDisabled(def: SettingDef, draft: OptionsDraft, correcting?: SettingKey): boolean {
  return switchedOff(def, draft) && def.key !== correcting && valueProblem(def, draft[def.key as SettingKey]) === undefined
}
function switchedOff(def: SettingDef, draft: OptionsDraft): boolean {
  if (def.disabledWhen !== undefined && draft[def.disabledWhen as SettingKey] === true) return true
  const rule = def.enabledBy
  if (rule === undefined) return false
  if (typeof rule === 'string') return draft[rule as SettingKey] === false
  if ('values' in rule) return !rule.values.includes(String(draft[rule.key as SettingKey]))
  const base = draft[rule.defaultKey as SettingKey]
  return !rule.routes.some(routeKey => {
    const override = draft[routeKey as SettingKey]
    return (override === 'default' ? base : override) === rule.value
  })
}
export function settingRow(def: SettingDef, draft: OptionsDraft, correcting?: SettingKey): SettingRow {
  const key = def.key as SettingKey, value = draft[key]
  return {
    key, def, value: textOf(value), changed: value !== def.default, disabled: rowDisabled(def, draft, correcting),
    ...def.type === 'boolean' ? { choices: booleanChoices } : def.type === 'enum' ? { choices: def.values } : {}
  }
}
// Share the same draft and reset behavior on General. Search and Modified still list each setting once under Appearance.
export const onOptionsPage = (def: SettingDef, pageId: string) => def.page === pageId || (pageId === 'textEditor.queryHints.general'
  && (def.key === 'textEditor.queryHints.appearance.align' || def.key === 'textEditor.queryHints.appearance.maxGap'))

/**
 * The page's rows on `platform`, grouped: in the page's `sections` order with their descriptions when it declares them,
 * else in catalogue order. Rows keep catalogue order inside a group; hidden settings, other platforms' and sections left
 * with no rows are left out.
 */
export function pageForm(pageId: string, draft: OptionsDraft, platform: Platform, defs: readonly SettingDef[] = settingDefs, correcting?: SettingKey): PageForm {
  const page = pageById(pageId) ?? pageById('environment.general')!, groups: { label?: string; description?: string; rows: SettingRow[] }[] = []
  for (const section of page.sections ?? []) groups.push({ label: section.label, ...section.description ? { description: section.description } : {}, rows: [] })
  for (const def of visibleSettings(platform, defs).filter(item => onOptionsPage(item, page.id))) {
    const group = groups.find(item => item.label === def.group) ?? groups[groups.push({ ...def.group ? { label: def.group } : {}, rows: [] }) - 1]
    group.rows.push(settingRow(def, draft, correcting))
  }
  return { page, ...page.provider ? { provider: page.provider } : {}, groups: groups.filter(group => group.rows.length) }
}

/** The draft with `key` set from its control's text: a boolean's 'true' or 'false', an enum's value, an integer's text. */
export function setDraftValue(draft: OptionsDraft, key: SettingKey, text: string, defs: readonly SettingDef[] = settingDefs): OptionsDraft {
  const def = defs.find(item => item.key === key)
  if (!def) return draft
  if (def.type === 'boolean') return text === 'true' || text === 'false' ? { ...draft, [key]: text === 'true' } : draft
  if (def.type === 'enum') return def.values.some(choice => choice.value === text) ? { ...draft, [key]: text } : draft
  // Text keeps what was typed; OK checks it against the setting's schema.
  if (def.type === 'text') return { ...draft, [key]: text }
  // An integer field keeps what was typed; OK checks it.
  const trimmed = text.trim()
  return { ...draft, [key]: /^-?\d+$/.test(trimmed) && Number.isSafeInteger(Number(trimmed)) ? Number(trimmed) : text }
}
/** Reset Page: the page's visible rows take their defaults, in the draft only. */
export function resetPage(draft: OptionsDraft, pageId: string, platform: Platform, defs: readonly SettingDef[] = settingDefs): OptionsDraft {
  const next: Record<string, boolean | number | string> = { ...draft }
  for (const def of visibleSettings(platform, defs)) if (onOptionsPage(def, pageId)) next[def.key] = def.default
  return next as OptionsDraft
}
/** Resets one setting in `draft` back to its catalogue default. */
export function resetSetting(draft: OptionsDraft, key: SettingKey, defs: readonly SettingDef[] = settingDefs): OptionsDraft {
  const def = defs.find(item => item.key === key)
  if (!def || draft[key] === def.default) return draft
  return { ...draft, [key]: def.default }
}
/**
 * The Modified filter: visible settings edited in the dialog and not yet saved, so `draft` differs from what main stored.
 * A value saved earlier counts as nothing, even when it differs from its default (the row's reset still shows that).
 */
export const unsavedSettings = (draft: OptionsDraft, stored: OptionsDraft, platform: Platform, defs: readonly SettingDef[] = settingDefs): SettingDef[] =>
  visibleSettings(platform, defs).filter(def => draft[def.key as SettingKey] !== stored[def.key as SettingKey])
/** Count of settings whose draft value differs from `stored`. */
export function pendingSettingsCount(stored: SettingsValues, draft: OptionsDraft): number {
  let count = 0
  for (const key of Object.keys(stored) as SettingKey[]) if (draft[key] !== stored[key]) count++
  return count
}
export const themePreferenceChanged = (a: ThemePreference, b: ThemePreference): boolean =>
  a.mode !== b.mode || a.darkTheme !== b.darkTheme || a.lightTheme !== b.lightTheme
/**
 * The theme draft once the stored preference changes from `base` to `stored` while Options is open (Create Custom Theme
 * selects its starter; View ▸ Theme in the main window changes it too): a field the user has not changed here follows the
 * store, so OK does not put the old theme back. An explicit mode choice supersedes only the draft mode.
 */
export function followTheme(draft: ThemePreference, base: ThemePreference, stored: ThemePreference, modeChosen = false): ThemePreference {
  const follow = <K extends 'mode' | 'darkTheme' | 'lightTheme'>(key: K): ThemePreference[K] => draft[key] === base[key] ? stored[key] : draft[key]
  const next = { ...draft, mode: modeChosen ? stored.mode : follow('mode'), darkTheme: follow('darkTheme'), lightTheme: follow('lightTheme') }
  return themePreferenceChanged(next, draft) ? next : draft
}
export function themePatchFrom(stored: ThemePreference, draft: ThemePreference): ThemePreferencePatch | undefined {
  const patch: ThemePreferencePatch = {
    ...draft.mode !== stored.mode ? { mode: draft.mode } : {},
    ...draft.darkTheme !== stored.darkTheme ? { darkTheme: draft.darkTheme } : {},
    ...draft.lightTheme !== stored.lightTheme ? { lightTheme: draft.lightTheme } : {}
  }
  return Object.keys(patch).length ? patch : undefined
}

export interface DraftError { readonly key: SettingKey; readonly page: string; readonly message: string }
const count = (value: number) => value.toLocaleString('en-US')
const sentence = (text: string) => text[0].toUpperCase() + text.slice(1) + '.'
/** Why `value` cannot be saved, or undefined: one row's part of `validateDraft`. It shows on the row, so it does not repeat the label. */
export function valueProblem(def: SettingDef, value: boolean | number | string): string | undefined {
  if (valueSchema(def).safeParse(value).success) return undefined
  if (def.type === 'integer') return `Enter a whole number from ${count(def.min)} to ${count(def.max)}.`
  if (def.type === 'text' && def.format === 'environmentRules' && typeof value === 'string' && value.length <= def.maxLength) {
    const { problem } = inspectCustomEnvironmentRules(value)
    if (problem) return problem
  }
  if (def.type === 'text') return sentence(typeof value === 'string' && value.length > def.maxLength ? `must be at most ${count(def.maxLength)} characters` : def.patternHint ?? 'this value is not supported')
  return 'This value is not supported.'
}
/** `problem` as it shows beside the field: a number's bounds alone, so the widest fit the hint's narrow place. The description pane has the whole sentence. */
export const shortProblem = (def: SettingDef, problem: string): string => def.type === 'integer' ? `Use ${count(def.min)} to ${count(def.max)}.` : problem
/**
 * What OK may save: every value valid. Otherwise the problems in tree order, so the dialog can show the first one's
 * page and focus its field; an integer that is empty, not whole or out of range says its bounds.
 */
export function validateDraft(draft: OptionsDraft, defs: readonly SettingDef[] = settingDefs): { readonly ok: true; readonly values: SettingsValues } | { readonly ok: false; readonly errors: readonly DraftError[] } {
  const pageOrder = (def: SettingDef) => settingPages.findIndex(page => page.id === def.page)
  const errors = [...defs].sort((a, b) => pageOrder(a) - pageOrder(b)).flatMap((def): DraftError[] => {
    const message = valueProblem(def, draft[def.key as SettingKey])
    return message === undefined ? [] : [{ key: def.key as SettingKey, page: def.page, message }]
  })
  return errors.length ? { ok: false, errors } : { ok: true, values: draft as SettingsValues }
}
/** What OK sends: only the settings whose draft value differs from what main stored. */
export function patchFrom(stored: SettingsValues, draft: SettingsValues): SettingsPatch {
  const patch: Record<string, unknown> = {}
  for (const key of Object.keys(stored) as SettingKey[]) if (draft[key] !== stored[key]) patch[key] = draft[key]
  return patch as SettingsPatch
}
const allowed = (min: number, max: number, unit?: string) => `Allowed: ${count(min)} to ${count(max)}${unit ? (unit === '%' ? '' : ' ') + unit : ''}.`
/** The description pane's notes for a row: the numbers it takes, and when a change applies. */
export function rowNotes(def: SettingDef): string[] {
  return [def.type === 'integer' ? allowed(def.min, def.max, def.unit) : '',
    def.applies === 'nextExecution' ? 'Applies to the next execution.' : def.applies === 'newConnections' ? 'Applies to new connections.' : ''].filter(Boolean)
}
/** What the description pane says of a row: a setting, or a SQL formatting rule. */
export interface RowDescription { readonly title: string; readonly text: string; readonly notes: readonly string[] }
export function ruleDescription(key: SqlFormatRuleKey): RowDescription {
  const ui = FORMAT_RULE_UI_BY_KEY[key], meta = FORMAT_RULES.find(rule => rule.key === key)!
  return { title: ui.label, text: ui.description, notes: [`${STYLE_CLASS_BADGES[meta.changeClass].label} rule.`,
    meta.dialects.length > 1 ? '' : meta.dialects[0] === 'tsql' ? 'T-SQL only.' : 'BigQuery only.',
    ui.min !== undefined && ui.max !== undefined ? allowed(ui.min, ui.max, ui.unit) : ''].filter(Boolean) }
}
export const draftFrom = (values: SettingsValues): OptionsDraft => ({ ...defaultSettings, ...values })
/**
 * The draft once the stored settings change from `base` to `values` while Options is open (it is modeless: Alt+Z, the
 * grid's toolbar and the plan's panes change settings in the main window): the rows the user has not touched follow the
 * store, so OK does not put the old values back; the rows the user changed keep the user's value.
 */
export function followValues(draft: OptionsDraft, base: OptionsDraft, values: OptionsDraft): OptionsDraft {
  let next: Record<string, boolean | number | string> | undefined
  for (const key of Object.keys(values) as SettingKey[]) {
    if (draft[key] === base[key] && draft[key] !== values[key]) (next ??= { ...draft })[key] = values[key]
  }
  return next ? next as OptionsDraft : draft
}

/** What OK and Apply write to, in order: settings first, then theme, then shortcuts (`SettingsService.update`, theme, `ShortcutsService.save`). */
export interface OptionsTargets {
  update(patch: SettingsPatch): Promise<void>
  saveTheme?(patch: ThemePreferencePatch): Promise<void>
  saveShortcuts(file: ShortcutFile): Promise<ApiResult<{ readonly revision: number }>>
}
/** `stale`: another window saved shortcuts after the dialog's draft started, so main refused to overwrite them. */
export type CommitResult = { readonly ok: true } | { readonly ok: false; readonly stage: 'settings' | 'theme' | 'shortcuts'; readonly message: string; readonly stale?: true; readonly conflicts?: readonly SettingKey[] }
const failureText = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback
/**
 * OK / Apply writes: the settings patch (when it has any), then theme preferences (when changed), then the shortcuts
 * draft (when it differs from main's file). The first failure stops it and says what was saved, so the dialog stays
 * open on the page that failed with its draft kept. `early`: the shortcuts draft was begun before the file loaded.
 */
export async function commitOptions(targets: OptionsTargets, patch: SettingsPatch, shortcuts: ShortcutFile | undefined, options: { readonly early?: boolean; readonly themePatch?: ThemePreferencePatch } = {}): Promise<CommitResult> {
  const settingsChanged = Object.keys(patch).length > 0
  if (settingsChanged) {
    try { await targets.update(patch) } catch (error) {
      if (error instanceof SettingsConflictError) return { ok: false, stage: 'settings', message: error.message, conflicts: error.keys }
      return { ok: false, stage: 'settings', message: failureText(error, 'The options could not be saved.') }
    }
  }
  const themeChanged = !!options.themePatch && Object.keys(options.themePatch).length > 0
  if (themeChanged && targets.saveTheme) {
    try { await targets.saveTheme(options.themePatch!) } catch (error) { return { ok: false, stage: 'theme', message: failureText(error, 'The color theme could not be saved.') } }
  }
  if (!shortcuts) return { ok: true }
  let reason: string
  const saved = settingsChanged || themeChanged ? 'Your other settings were saved, but shortcuts were not' : 'Shortcuts were not saved'
  try {
    const result = await targets.saveShortcuts(shortcuts)
    if (result.ok) return { ok: true }
    // Another window saved first: say so, and make replacing its shortcuts the user's choice rather than a silent retry.
    // A draft begun before the file loaded was built on the defaults: replacing would drop every saved shortcut.
    if ((result as { readonly code?: string }).code === 'STALE' && options.early) return { ok: false, stage: 'shortcuts', message: `${saved}: your saved shortcuts finished loading after you began editing, so your changes were made to the defaults. Choose Cancel and open Options again to edit them.` }
    if ((result as { readonly code?: string }).code === 'STALE') return { ok: false, stage: 'shortcuts', stale: true, message: `${saved}: they changed in another window. Choose OK again to replace them with yours, or Cancel to keep the other window's.` }
    reason = result.error.replace(/\.$/, '')
  } catch (error) { reason = failureText(error, 'they could not be written').replace(/\.$/, '') }
  return { ok: false, stage: 'shortcuts', message: `${saved}: ${reason}. Your changes are still here; choose OK to try again.` }
}
