import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { pageById, pagePath, settingDef, settingPages, visibleSettings, type SettingDef, type SettingKey } from '../../../shared/settings/catalog'
import { defaultThemePreference } from '../../../shared/theme/format'
import { builtinThemes } from '../../../shared/theme/palette'
import { resolveBuiltin } from '../../../shared/theme/resolve'
import { currentThemePatch, themeChoice } from '../../../shared/theme/choice'
import type { ThemeMode, ThemePreference, ThemePreview, ThemeState, ThemeSummary, ThemeType } from '../../../shared/theme/types'
import { editorFontFamily } from '../fonts'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import Switch from '../kit/Switch'
import Segmented from '../kit/Segmented'
import { Chip } from '../kit/Chip'
import RadioCards from '../kit/RadioCards'
import DialogFooter from '../kit/DialogFooter'
import ResizableSplit from '../kit/ResizableSplit'
import SearchField from '../kit/SearchField'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'
import {
  onOptionsPage,
  ancestorIds, commitOptions, firstPage, labelParts, loadOptionsRailWidth,
  optionsRailLimits, pageForm, pendingSettingsCount, previewLineHeight, resetPage, resetSetting, rowNotes, saveOptionsRailWidth, setDraftValue, shortProblem,
  previewFontFeatures, sqlSyntaxCssVars, ruleDescription, settingRow, followTheme, themePatchFrom, themePreferenceChanged, treeRows, unsavedSettings, validateDraft, valueProblem, type OptionsDraft, type RowDescription, type RowGroup, type SettingRow
} from './options-form'
import { applicableOptions, editHints, editOptions, followOptions, optionsWrite, resolveOptionsConflict, startOptionsEdit } from './options-edit'
import { effectiveModeSummary, HintActions, hintGroupHeading, HintPicker, HintPresets, OptionsConflict } from './QueryHintOptions'
import { appearanceHint, appearanceResults, defaultHintText, hintAppearancePage, MatchingHints, otherHintLayout, QueryHintAppearance, type AppearanceMatches, type LabelId } from './QueryHintAppearance'
import { hiddenHintPrerequisite, type QueryHintDraft } from './query-hint-draft'
import { controlId } from './PropertyGrid'
import { focusBesideReset } from './reset-focus'
import MonacoAdvancedPreview from './MonacoAdvancedPreview'
import EditorTabOptionsPreview from './EditorTabOptionsPreview'
import SqlFormattingStudio from './SqlFormattingStudio'
import { indexStorageNote } from './index-storage-note'
import { ProxySignInSection } from './ProxySignInSection'
import { QueryHistoryOptionsSection } from './QueryHistoryOptionsSection'
import { SsisRemoteHostSection } from './SsisRemoteHostSection'
import { usesProxyServer } from '../../../shared/network'
import type { SqlFormatRuleKey } from '../../../shared/formatting'
import type { SecretStorageState } from '../../../shared/connections'
import { highlightParts, normalizeQuery, searchAllOptions } from './search'
import { focusFirst, focusToReturn, isElement, returnFocusBeside } from '../core/focus'
import { useShortcuts, useShortcutsSnapshot } from '../core/ShortcutsContext'
import type { ShortcutFile } from '../../../shared/commands/shortcut-schema'
import type { CaptureSource } from './shortcuts/CaptureField'
import ShortcutsPage from './shortcuts/ShortcutsPage'
import { cursorGestureClash, firstGestureClash, followStored, sameShortcuts, saveRevision, shortcutsToSave, stagedChanges, startShortcutEdit, type ShortcutEdit } from './shortcuts/shortcut-draft'
import { multiCursorPage, multiCursorRowId } from './shortcuts/gesture-rows'

const shortcutsPage = 'environment.shortcuts'
/** Its rules are saved profiles, which the footer's reset does not touch. */
const formattingPage = 'textEditor.sqlFormatting'
const editorTabPage = 'textEditor.editorTabAndStatusBar'
/** Has no catalogue settings, only its own section. */
const remoteHostPage = 'integrationServices.remoteHost'
/** Drawn by EditorTabOptionsPreview, not as plain rows. */
const inTabStudio = (row: SettingRow) => row.key.startsWith('textEditor.editorTab.')
const settingPrompt = 'Point at a setting, or move the focus to it, to see what it does.'
const pagePrompts: Readonly<Record<string, string | ((platform: string) => string) | undefined>> = {
  'environment.general': settingPrompt,
  [hintAppearancePage]: settingPrompt,
  [formattingPage]: 'Point at a rule or a setting, or move the focus to it, to see what it does.',
  [editorTabPage]: settingPrompt,
  [remoteHostPage]: platform => platform === 'win32'
    ? 'Set up the host on this computer, then pair the computers that may run packages on it. Save Policy saves the limits; pairing and switching the host on or off take effect at once.'
    : 'Only a Windows computer can be a host. To run packages on one from here, open Tools › SSIS Remote Execution Hosts…'
}
const pagePrompt = (id: string, platform: string) => { const prompt = pagePrompts[id]; return typeof prompt === 'function' ? prompt(platform) : prompt }
/** Pages with one group per hint. */
const isHintPage = (id: string) => ['inline', 'statement', 'trace'].some(name => id === `textEditor.queryHints.${name}`)
const noopSubscribe = () => () => {}
const darkSwatchTheme = resolveBuiltin('dark')
const lightSwatchTheme = resolveBuiltin('light')
const themeModes: readonly { readonly mode: ThemeMode; readonly label: string; readonly caption: string }[] = [
  { mode: 'dark', label: 'Dark', caption: 'Calm graphite' },
  { mode: 'light', label: 'Light', caption: 'Crisp neutral' },
  { mode: 'system', label: 'Follow System', caption: 'Matches OS' }
]
const systemPrefersDark = () => typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
const slotOf = (type: ThemeType) => type === 'dark' ? 'darkTheme' as const : 'lightTheme' as const
const effectiveTypeFor = (preference: ThemePreference, systemType?: ThemeType): ThemeType =>
  preference.mode === 'system' ? systemType ?? (systemPrefersDark() ? 'dark' : 'light') : preference.mode

/** Fonts and Colors names the display item its rows are for, as SSMS's "Show settings for" list does (fixed for now). */
const groupHeading = (pageId: string, label: string) => pageId === 'environment.fontsAndColors' ? `Show settings for: ${label}` : label

function descriptionExcerpt(text: string, query: string): string {
  const needle = normalizeQuery(query)
  if (!needle) return text
  const idx = text.toLowerCase().indexOf(needle)
  if (idx < 0 || idx <= 72) return text
  const target = Math.max(0, idx - 32)
  const boundary = text.lastIndexOf(' ', target)
  const start = boundary >= 0 ? boundary + 1 : target
  return start > 0 ? `…${text.slice(start)}` : text
}

function highlightText(label: string, query: string): ReactNode {
  return query ? highlightParts(label, query).map((part, index) => part.match ? <mark key={index}>{part.text}</mark> : part.text) : label
}

const contentsNamed = 4
/** What a search found on a page besides its settings, or what the page is for when only its name or description matched. */
function contentSummary(pageId: string, found: readonly string[]): string {
  const page = pageById(pageId)
  if (!found.length) return page?.description ?? page?.title ?? ''
  const rest = found.length - contentsNamed
  return found.slice(0, contentsNamed).join(', ') + (rest > 0 ? ` and ${rest} more` : '')
}
function descriptionSnippetFor(def: SettingDef, query: string): ReactNode {
  if (!query) return undefined
  if (highlightParts(def.label, query).some(part => part.match)) return undefined
  const parts = highlightParts(descriptionExcerpt(def.description, query), query)
  if (!parts.some(part => part.match)) return undefined
  return parts.map((part, index) => part.match ? <mark key={index}>{part.text}</mark> : part.text)
}

const appliesBadges = { immediately: undefined, nextExecution: 'Next execution', newConnections: 'New connections' } as const
const appliesBadge = (def: SettingDef) => appliesBadges[def.applies ?? 'immediately']

interface RowProps {
  row: SettingRow
  effective?: string
  error?: string
  focused: boolean
  searchQuery: string
  showDescriptionSnippet?: boolean
  /** The page's title already says when every row on it applies. */
  appliesOnPage?: boolean
  /** In the Modified view every unsaved row's button puts back the saved value, not the default. */
  canRevert?: boolean
  /** The row stands under its group's heading, so its label shows only what differs. */
  grouped?: boolean
  onFocusKey(key: SettingKey): void
  onHoverKey(key: SettingKey): void
  /** A typed field lost the focus, so its value can be checked. */
  onBlurKey(key: SettingKey): void
  onChangeKey(key: SettingKey, text: string): void
  onResetKey(key: SettingKey): void
  onRevertKey?(key: SettingKey): void
}

/** What follows a control in the hint column: an integer's unit, then the setting's hint ("GiB · 0 = automatic"). */
export const rowHint = (row: SettingRow): string => [row.def.type === 'integer' ? row.def.unit : undefined, row.def.hint].filter(Boolean).join(' · ')

/**
 * A compact single-line form row: label + badges on the left, optional search description snippet only when
 * matching in the description rather than the label, and aligned control + reserved per-row reset slot on the right.
 */
const FormRow = memo(function FormRow({ row, effective, error, focused, searchQuery, showDescriptionSnippet, appliesOnPage, canRevert, grouped, onFocusKey, onHoverKey, onBlurKey, onChangeKey, onResetKey, onRevertKey }: RowProps) {
  const { def, key } = row, id = controlId(key), hint = rowHint(row), isSegmented = def.type === 'enum' && def.presentation === 'radio'
  const onFocus = () => onFocusKey(key)
  const onBlur = () => onBlurKey(key)
  const onChange = (text: string) => onChangeKey(key, text)
  const { prefix, own, suffix } = labelParts(def)
  // Screen readers still hear the whole name.
  const label = grouped ? <>
    {prefix && <span className="visually-hidden">{prefix}</span>}
    {highlightText(own, searchQuery)}
    {suffix && <span className="visually-hidden">{suffix}</span>}
  </> : highlightText(def.label, searchQuery)
  const descriptionSnippet = showDescriptionSnippet ? descriptionSnippetFor(def, searchQuery) : undefined
  const common = { id, disabled: row.disabled, 'data-setting': key, 'aria-description': [def.description, hint, effective].filter(Boolean).join(' ') || undefined, onFocus }
  // A number's problem takes its hint's place and a text's sits beside its label, so the row keeps its height.
  const problem = error && <span className="options-field-error" id={id + '-error'} title={error}>{shortProblem(def, error)}</span>
  let control: ReactNode
  if (def.type === 'boolean') {
    control = <Switch id={id} checked={row.value === 'true'} disabled={row.disabled} changed={row.changed} data-setting={key} aria-description={[def.description, hint].filter(Boolean).join(' ') || undefined} onFocus={onFocus} onChange={checked => onChange(String(checked))} />
  } else if (def.type === 'integer') {
    control = <div className="options-number-wrap">
      <input {...common} className="ui-field options-control options-number" type="number" step={1} min={def.min} max={def.max} value={row.value} aria-invalid={error ? true : undefined} aria-errormessage={error ? id + '-error' : undefined}
        onBlur={onBlur} onChange={event => onChange(event.target.value)} />
      {problem || hint && <span className="options-hint">{hint}</span>}
    </div>
  } else if (def.type === 'text') {
    control = <input {...common} className="ui-field options-control options-text" type="text" spellCheck={false} autoComplete="off" maxLength={def.maxLength} placeholder={def.placeholder} value={row.value}
      aria-invalid={error ? true : undefined} aria-errormessage={error ? id + '-error' : undefined} onBlur={onBlur} onChange={event => onChange(event.target.value)} />
  } else if (isSegmented) {
    control = <Segmented id={id} labelledBy={id + '-label'} segments={def.values} value={row.value} disabled={row.disabled} changed={row.changed} onFocus={onFocus} dataSetting={key} onChange={onChange} />
  } else {
    control = <><select {...common} className="ui-field options-control" value={row.value} aria-invalid={error ? true : undefined} aria-errormessage={error ? id + '-error' : undefined} onChange={event => onChange(event.target.value)}>
      {def.values.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}</select>
      {hint && <span className="options-hint">{hint}</span>}</>
  }
  const applies = appliesOnPage ? undefined : appliesBadge(def)
  const resetAction = canRevert && onRevertKey
    ? <button type="button" className="ui-button icon-button options-row-reset" data-revert aria-label={`Revert ${def.label}`} title={`Revert ${def.label} to its saved value`} onClick={event => { event.stopPropagation(); onRevertKey(key) }}><Icon name="discard" /></button>
    : row.changed
      ? <button type="button" className="ui-button icon-button options-row-reset" aria-label={`Reset ${def.label}`} title={`Reset ${def.label} to default`} onClick={event => { event.stopPropagation(); focusBesideReset(event.currentTarget, '.options-form-row', '.options-page', { otherwise: event.currentTarget.closest('.options-page')?.querySelector<HTMLElement>('.options-search-crumb') }); onResetKey(key) }}><Icon name="discard" /></button>
      : <span className="options-row-reset-slot" aria-hidden="true" />
  return <div className="options-form-row" data-focused={focused || undefined} data-changed={row.changed || undefined} data-disabled={row.disabled || undefined} onPointerDown={onFocus} onPointerEnter={() => onHoverKey(key)}>
    <div className="options-row-meta">
      <div className="options-row-title">
        {row.changed && <span className="options-row-dot" aria-hidden="true" title="Customized from default" />}
        {isSegmented
          ? <span className="options-label" id={id + '-label'}>{label}</span>
          : <label className="options-label" htmlFor={id}>{label}</label>}
        {applies && <span className="options-badge" data-tone="warning">{applies}</span>}
        {def.type !== 'integer' && problem}
      </div>
      {descriptionSnippet && <p className="options-row-desc">{descriptionSnippet}</p>}
      {effective && <span className="options-hint-effective">{effective}</span>}
    </div>
    <div className="options-row-controls">
      {control}
      {resetAction}
    </div>
  </div>
}, (prev, next) =>
  prev.row.key === next.row.key
  && prev.effective === next.effective
  && prev.row.def === next.row.def
  && prev.row.value === next.row.value
  && prev.row.changed === next.row.changed
  && prev.row.disabled === next.row.disabled
  && prev.error === next.error
  && prev.focused === next.focused
  && prev.searchQuery === next.searchQuery
  && prev.showDescriptionSnippet === next.showDescriptionSnippet
  && prev.appliesOnPage === next.appliesOnPage
  && prev.canRevert === next.canRevert
  && prev.grouped === next.grouped
  && prev.onFocusKey === next.onFocusKey
  && prev.onHoverKey === next.onHoverKey
  && prev.onBlurKey === next.onBlurKey
  && prev.onChangeKey === next.onChangeKey
  && prev.onResetKey === next.onResetKey
  && prev.onRevertKey === next.onRevertKey
)

const themeSectionKey = 'color-theme'
const themeDescription: RowDescription = {
  title: 'Color theme', text: 'Choose a mode and palette to preview the colors. Apply or OK saves your choice.', notes: []
}

interface ThemeSectionProps {
  readonly onFocus: (control: HTMLElement) => void
  readonly onHover: () => void
  readonly preference: ThemePreference
  readonly themes: readonly ThemeSummary[]
  readonly activeType: ThemeType
  readonly highlight: (label: string) => ReactNode
  readonly onChange: (patch: ThemePreference) => void
  readonly onCommand?: (id: 'preferences.createTheme' | 'preferences.openThemesFolder') => void
}

function ThemeSection({ preference, themes, activeType, highlight, onChange, onCommand, onFocus, onHover }: ThemeSectionProps) {
  const usable = themes.filter(item => item.usable && item.types.includes(activeType))
  const currentId = preference[slotOf(activeType)]
  const darkVars = {
    '--swatch-bg': darkSwatchTheme.colors['editor.background'],
    '--swatch-side': darkSwatchTheme.colors['sideBar.background'],
    '--swatch-panel': darkSwatchTheme.colors['editorWidget.background'],
    '--swatch-line': darkSwatchTheme.colors['panel.border'],
    '--swatch-accent': darkSwatchTheme.colors['button.background']
  } as CSSProperties
  const lightVars = {
    '--swatch-bg': lightSwatchTheme.colors['editor.background'],
    '--swatch-side': lightSwatchTheme.colors['sideBar.background'],
    '--swatch-panel': lightSwatchTheme.colors['editorWidget.background'],
    '--swatch-line': lightSwatchTheme.colors['panel.border'],
    '--swatch-accent': lightSwatchTheme.colors['button.background']
  } as CSSProperties
  return <section className="options-group" role="group" aria-label="Color theme" onPointerEnter={onHover} onFocus={event => { if (isElement(event.target)) onFocus(event.target) }}>
    <div className="options-section-head">
      <h4 className="options-category">{highlight('Color theme')}</h4>
      <p className="options-section-description">Choose a palette mode and theme, or follow your operating system.</p>
    </div>
    <RadioCards label="Color Theme Mode" className="options-theme-cards" value={preference.mode} onChange={mode => onChange({ ...preference, mode })}
      cards={themeModes.map(item => ({
        value: item.mode, className: 'options-theme-card', content: <>
          {item.mode === 'system'
            ? <span className="options-theme-preview options-theme-system" aria-hidden="true">
              <span className="options-theme-half" style={darkVars}><span className="options-theme-bar" /><span className="options-theme-bar" data-accent /></span>
              <span className="options-theme-half" style={lightVars}><span className="options-theme-bar" /><span className="options-theme-bar" data-accent /></span>
            </span>
            : <span className="options-theme-preview" style={item.mode === 'dark' ? darkVars : lightVars} aria-hidden="true">
              <span className="options-theme-rail" /><span className="options-theme-canvas"><span className="options-theme-bar" data-accent /><span className="options-theme-bar" /><span className="options-theme-bar" /></span>
            </span>}
          <span className="options-theme-meta"><strong>{item.label}</strong><span>{item.caption}</span></span>
        </>
      }))} />
    {usable.length > 0 && <div className="options-form-row">
      <div className="options-row-meta"><label className="options-label" htmlFor="options-color-theme">{highlight(activeType === 'dark' ? 'Dark Theme Palette' : 'Light Theme Palette')}</label></div>
      <div className="options-row-controls">
        <select id="options-color-theme" className="ui-field options-control" value={usable.some(item => item.id === currentId) ? currentId : builtinThemes[activeType].id}
          onChange={event => {
            const picked = usable.find(item => item.id === event.target.value)
            if (!picked) return
            const patch = themeChoice(preference, picked, activeType)
            onChange({ ...preference, ...patch })
          }}>
          {usable.map(item => <option key={item.id} value={item.id}>{item.name}{item.source === 'user' ? ' (user)' : ''}</option>)}
        </select>
      </div>
    </div>}
    {usable.length > 0 && onCommand && <div className="options-theme-actions">
      <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={() => onCommand('preferences.createTheme')}>Create Custom Theme…</button>
      <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={() => onCommand('preferences.openThemesFolder')}>Open Themes Folder</button>
    </div>}
  </section>
}

function SqlFontPreview({ draft, platform, theme }: { readonly draft: OptionsDraft; readonly platform: string; readonly theme?: ThemeState['active'] }) {
  const fontSize = Number(draft['environment.fonts.editorFontSize'])
  const lineHeight = Number(draft['textEditor.monaco.lineHeight']) || 0
  const numeric = Number.isFinite(fontSize) ? Math.min(72, Math.max(8, Math.round(fontSize))) : 13
  const effectiveLineHeight = previewLineHeight(numeric, lineHeight, platform)
  const syntaxVars = sqlSyntaxCssVars(theme) as CSSProperties | undefined
  const codeStyle: CSSProperties = { fontFamily: editorFontFamily, fontFeatureSettings: previewFontFeatures(draft), fontSize: `${numeric}px`, lineHeight: `${effectiveLineHeight}px` }
  return <div className="options-sql-preview" style={syntaxVars} aria-label="Editor font size preview">
    <div className="options-sql-preview-head">
      <span>Live Query Editor Preview · {numeric} px</span>
      <span>Transact-SQL</span>
    </div>
    <pre className="options-sql-preview-code" style={codeStyle}><code>
      <span className="sql-ln">1</span><span className="sql-cm">-- Customer order totals for current quarter</span>{'\n'}
      <span className="sql-ln">2</span><span className="sql-kw">SELECT TOP</span> (<span className="sql-num">25</span>) o<span className="sql-delimiter">.</span>CustomerId<span className="sql-delimiter">,</span> <span className="sql-fn">SUM</span>(o<span className="sql-delimiter">.</span>TotalAmount) <span className="sql-kw">AS</span> Revenue{'\n'}
      <span className="sql-ln">3</span><span className="sql-kw">FROM</span> dbo<span className="sql-delimiter">.</span>Orders <span className="sql-kw">AS</span> o{'\n'}
      <span className="sql-ln">4</span><span className="sql-kw">WHERE</span> o<span className="sql-delimiter">.</span>Status <span className="sql-op">=</span> <span className="sql-str">'Completed'</span> <span className="sql-op">AND</span> o<span className="sql-delimiter">.</span>CreatedAt <span className="sql-op">&gt;=</span> <span className="sql-str">'2026-10-01'</span>{'\n'}
      <span className="sql-ln">5</span><span className="sql-kw">GROUP BY</span> o<span className="sql-delimiter">.</span>CustomerId <span className="sql-kw">ORDER BY</span> Revenue <span className="sql-kw">DESC</span><span className="sql-delimiter">;</span>
    </code></pre>
  </div>
}

interface HoverStore {
  get(): string | undefined
  set(key: string | undefined): void
  clear(key: string): void
  subscribe(listener: () => void): () => void
}
function createHoverStore(): HoverStore {
  let current: string | undefined
  const listeners = new Set<() => void>()
  const emit = () => { for (const listener of listeners) listener() }
  return {
    get: () => current,
    set: key => { if (key !== current) { current = key; emit() } },
    clear: key => { if (current === key) { current = undefined; emit() } },
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } }
  }
}

function OptionsDescriptionBar({ hover, rule, focusedRule, focused, rows, errors, themeShown, prompt, fallbackTitle, fallbackText }: {
  readonly themeShown: boolean
  readonly hover: HoverStore
  /** The SQL formatting rule under the pointer, and the one with the focus. */
  readonly rule: HoverStore
  readonly focusedRule: HoverStore
  readonly focused: string | undefined
  readonly rows: readonly SettingRow[]
  readonly errors: ReadonlyMap<string, string>
  /** What a page says before anything on it is chosen, when its first row is far from its top. Other pages describe that row. */
  readonly prompt?: string
  readonly fallbackTitle: string
  readonly fallbackText: string
}) {
  const hovered = useSyncExternalStore(hover.subscribe, hover.get, hover.get)
  const hoveredRule = useSyncExternalStore(rule.subscribe, rule.get, rule.get)
  const ruleWithFocus = useSyncExternalStore(focusedRule.subscribe, focusedRule.get, focusedRule.get)
  // What the pointer is on comes first, a rule or a setting, then what has the focus.
  const describedRule = (hovered ? undefined : hoveredRule ?? ruleWithFocus) as SqlFormatRuleKey | undefined
  const activeKey = hovered ?? focused
  const describedTheme = themeShown && activeKey === themeSectionKey
  const describedRow = describedRule || describedTheme ? undefined : rows.find(row => row.key === activeKey) ?? (prompt ? undefined : rows[0])
  const described: RowDescription = describedRule ? ruleDescription(describedRule) : describedTheme ? themeDescription : describedRow
    ? { title: describedRow.def.label, text: describedRow.def.description, notes: rowNotes(describedRow.def) }
    : { title: fallbackTitle, text: prompt ?? fallbackText, notes: [] }
  const problem = describedRow && errors.get(describedRow.key)
  return <div className="options-description">
    <div className="options-description-head"><strong>{described.title}</strong>{described.notes.length > 0 && <span className="options-description-notes">{described.notes.join(' ')}</span>}</div>
    {problem && <p className="options-field-error">{problem}</p>}
    {described.text && <p>{described.text}</p>}
  </div>
}

/**
 * SSMS's Tools › Options: a resizable navigation rail with cross-page search and Modified filter on the left,
 * unified search/modified results or the selected page on the right, and Apply / OK / Cancel with dirty-close guard.
 */
export default function OptionsDialog({ page: requested, setting }: { page?: string; setting?: string }) {
  const { settings, platform, keybindings, documents, theme, commands } = useWorkbench()
  const { values: snapshot } = useServiceSnapshot(settings)
  const themeState = useSyncExternalStore(theme?.subscribe ?? noopSubscribe, () => theme?.getSnapshot(), () => undefined)
  const storedTheme: ThemePreference = themeState?.preference ?? defaultThemePreference
  const [edit, setEdit] = useState(() => startOptionsEdit(snapshot, settings.getStoredSnapshot()))
  const { draft, hints, base: stored } = edit
  const setDraft = useCallback((update: (current: OptionsDraft) => OptionsDraft) => setEdit(current => editOptions(current, update)), [])
  const modeChoiceId = themeState?.modeChoiceId ?? 0
  const [themeEdit, setThemeEdit] = useState(() => ({ draft: storedTheme, base: storedTheme, modeChoiceId }))
  const modeChosen = modeChoiceId !== themeEdit.modeChoiceId
  // Main already resolved Follow System. The snapshot can still show a preview and matchMedia can lag the native change.
  const systemType = storedTheme.mode === 'system' ? theme?.state?.active.type : undefined
  // Follow untouched fields in the same render as the new colors, before the tree or footer can report a local edit.
  const themeDraft = themeEdit.base === storedTheme && !modeChosen ? themeEdit.draft : followTheme(themeEdit.draft, themeEdit.base, storedTheme, modeChosen)
  useLayoutEffect(() => {
    const saved = settings.getStoredSnapshot()
    setEdit(current => followOptions(current, snapshot, saved))
  }, [snapshot, settings])
  useLayoutEffect(() => {
    if (themeEdit.base === storedTheme && !modeChosen) return
    setThemeEdit({ draft: themeDraft, base: storedTheme, modeChoiceId })
    // Keep the radio group's single tab stop and its focus together when the main window changes modes.
    const active = formElement?.ownerDocument.activeElement
    if (themeDraft.mode !== themeEdit.draft.mode && active?.matches('.options-theme-card[aria-checked="false"]') && formElement?.contains(active)) {
      formElement.querySelector<HTMLElement>('.options-theme-card[aria-checked="true"]')?.focus({ preventScroll: true })
    }
    if (previewing.current) {
      // Show the chosen mode immediately, even if resolving a pending custom palette takes longer.
      if (modeChosen) clearPreview()
      showThemePreview(themeDraft, storedTheme)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storedTheme, modeChoiceId])
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  // Whether the system can protect the saved Search Objects index: asked when the dialog opens, so its page can say when it cannot.
  const [indexStorage, setIndexStorage] = useState<SecretStorageState>()
  useEffect(() => {
    let live = true
    void window.varia?.searchIndexStorage?.().then(result => { if (live && result.ok) setIndexStorage(result.value) }, () => {})
    return () => { live = false }
  }, [])

  const shortcuts = useShortcuts()
  const shortcutsState = useShortcutsSnapshot()
  const [shortcutEdit, setShortcutEdit] = useState<ShortcutEdit>(() => startShortcutEdit(shortcuts.getSnapshot()))
  const shortcutDraft = shortcutEdit.draft
  const setShortcutDraft = (next: ShortcutFile) => setShortcutEdit(edit => ({ ...edit, draft: next }))
  useEffect(() => { void shortcuts.reload() }, [shortcuts])
  useEffect(() => { setShortcutEdit(edit => followStored(edit, shortcutsState)) }, [shortcutsState])
  const stagedShortcuts = stagedChanges(shortcutDraft, shortcutEdit.base.file)
  const multiCursorModifier = draft['textEditor.multiCursorModifier'] === 'ctrlCmd' ? 'ctrlCmd' as const : 'alt' as const
  const linked = useMemo(() => ({ multiCursorModifier }), [multiCursorModifier])
  const capture = useMemo<CaptureSource>(() => (onChord, options) => keybindings.capture(onChord, options), [keybindings])

  const [page, setPage] = useState(() => firstPage(requested && pageById(requested) ? requested : 'environment.general'))
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(ancestorIds(page)))
  const [treeFocus, setTreeFocus] = useState(page)
  const [query, setQuery] = useState('')
  const [modifiedOnly, setModifiedOnly] = useState(false)
  const [browseScope, setBrowseScope] = useState<'all' | 'page'>('page')
  /** The one group a long page is narrowed to. */
  const [section, setSection] = useState<string>('all')
  const [showMonacoPreview, setShowMonacoPreview] = useState(true)
  const [appearanceId, setAppearanceId] = useState<LabelId>(() => appearanceHint(setting) ?? 'outputType')
  const [focused, setFocused] = useState<string | undefined>(setting)
  // The cards and palette share one description, but dismissing an error returns to the individual control.
  const themeFocus = useRef<HTMLElement | null>(null)
  const [hoverStore] = useState(createHoverStore)
  const [ruleStore] = useState(createHoverStore)
  const [focusedRuleStore] = useState(createHoverStore)
  const describeRule = useCallback((key: SqlFormatRuleKey, by: 'pointer' | 'focus') => {
    const store = by === 'pointer' ? ruleStore : focusedRuleStore
    // The setting last pointed at is kept while the pointer crosses the page, so it gives way here.
    hoverStore.set(undefined)
    store.set(key)
    return () => store.clear(key)
  }, [hoverStore, ruleStore, focusedRuleStore])
  const [focusSeq, setFocusSeq] = useState(0)
  const [marks, setErrors] = useState<ReadonlyMap<string, string>>(() => new Map())
  // A mark lasts as long as its value is wrong: a reset, a preset or a saved value from elsewhere may have replaced it.
  const errors = useMemo<ReadonlyMap<string, string>>(() => {
    const result = new Map([...marks].filter(([key]) => valueProblem(settingDef(key as SettingKey), draft[key as SettingKey]) !== undefined))
    const clash = cursorGestureClash(shortcutDraft, platform, multiCursorModifier)
    if (clash) result.set(multiCursorRowId, clash.message)
    return result
  }, [marks, draft, shortcutDraft, platform, multiCursorModifier])
  /** What failed, and the mouse gesture it is about: that goes with the message. */
  const [{ text: error, gesture: clashingGesture }, setFailure] = useState<{ readonly text: string; readonly gesture?: string }>({ text: '' })
  const setError = useCallback((text: string, gesture?: string) => setFailure({ text, gesture }), [])
  const [conflicts, setConflicts] = useState<readonly SettingKey[]>([])
  /** The gesture Shortcuts is to scroll to and focus, once: it would take the focus again on every later visit. */
  const request = useServiceSnapshot(settings.dialog)
  const [revealGesture, setRevealGesture] = useState<string | undefined>(request.gesture)
  const gestureRevealed = useCallback(() => setRevealGesture(undefined), [])
  /** A greyed or hidden field stays open while its invalid value is being corrected: the first valid character would close it. */
  const [correcting, setCorrecting] = useState<SettingKey>()
  const [saving, setSaving] = useState(false)
  /** What last succeeded here (Apply, an export), in the footer until the next edit or another view. */
  const [notice, setNotice] = useState('')
  const [confirmClose, setConfirmClose] = useState(false)
  const [railWidth, setRailWidth] = useState(() => loadOptionsRailWidth(960))
  const [returnFocus] = useState(focusToReturn)
  const search = useRef<HTMLInputElement>(null), tree = useRef<HTMLUListElement>(null), focusSetting = useRef<string | undefined>(setting)
  const previewSeq = useRef(0), previewing = useRef(false)
  const [formElement, setForm] = useState<HTMLFormElement | null>(null)
  const savingFocus = useRef<HTMLElement | null>(null), okButton = useRef<HTMLButtonElement>(null), modifiedPill = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (saving || !formElement) return
    const target = savingFocus.current
    savingFocus.current = null
    // Apply is disabled once everything is saved, so OK beside it takes the focus.
    if (target && formElement.ownerDocument.activeElement === formElement) focusFirst([target, okButton.current])
  }, [saving, formElement])

  const applicable = useMemo(() => applicableOptions(hints), [hints])
  const searchResult = useMemo(() => searchAllOptions(query, platform, applicable), [query, platform, applicable])
  // Modified means edited here and not saved yet: values saved earlier, in Options or elsewhere, are not called out.
  const unsavedList = useMemo(() => unsavedSettings(draft, stored, platform), [draft, stored, platform])
  const hiddenEdits = useMemo(() => unsavedList.filter(def => !applicable.includes(def)), [unsavedList, applicable])
  const unsavedSet = useMemo(() => new Set(unsavedList.map(def => def.key as SettingKey)), [unsavedList])
  // A reverted field can be edited again while another conflict is still awaiting a decision.
  useEffect(() => {
    if (conflicts.some(key => !unsavedSet.has(key))) setConflicts(conflicts.filter(key => unsavedSet.has(key)))
  }, [conflicts, unsavedSet])
  const unsavedTheme = !!themeState && themePreferenceChanged(themeDraft, storedTheme)
  const totalUnsaved = unsavedList.length + (unsavedTheme ? 1 : 0) + stagedShortcuts

  const pageCounts = useMemo(() => {
    const counts = new Map<string, number>()
    if (searchResult) {
      for (const entry of searchResult.pages) {
        const filtered = modifiedOnly
          ? entry.settings.filter(def => unsavedSet.has(def.key as SettingKey)).length
            + (entry.matchTheme && unsavedTheme ? 1 : 0)
            + (entry.matchShortcuts ? stagedShortcuts : 0)
          : entry.count
        if (filtered > 0) counts.set(entry.page.id, filtered)
      }
      return counts
    }
    if (modifiedOnly) {
      for (const node of settingPages) {
        if (!node.layout) continue
        let count = unsavedList.filter(def => def.page === node.id).length
        if (node.provider === 'theme' && unsavedTheme) count++
        if (node.layout === 'shortcuts' && stagedShortcuts > 0) count += stagedShortcuts
        if (count > 0) counts.set(node.id, count)
      }
    }
    return counts
  }, [searchResult, modifiedOnly, unsavedList, unsavedSet, unsavedTheme, stagedShortcuts])

  const shownTree = useMemo(() => {
    if (!searchResult && !modifiedOnly) return undefined
    const shown = new Set<string>()
    for (const id of pageCounts.keys()) for (const node of pagePath(id)) shown.add(node.id)
    return shown
  }, [searchResult, modifiedOnly, pageCounts])

  const rows = useMemo(() => treeRows(expanded, shownTree), [expanded, shownTree])
  const focusId = rows.some(row => row.page.id === treeFocus) ? treeFocus : rows.find(row => row.page.id === page)?.page.id ?? rows[0]?.page.id
  const form = useMemo(() => pageForm(page, draft, platform, applicable, correcting), [page, draft, platform, applicable, correcting])
  const indexStorageText = indexStorageNote(indexStorage, draft['objectExplorer.search.saveIndex'] === true, draft['objectExplorer.search.saveUnencrypted'] === true)
  const shownRows = useMemo(() => form.groups.flatMap(group => group.rows), [form])
  const visibleGroups = useMemo(() => {
    const chosen = form.groups.filter(group => group.label === section)
    return chosen.length ? chosen : form.groups
  }, [form, section])
  const pageApplies = useMemo(() => { const badge = shownRows.length ? appliesBadge(shownRows[0].def) : undefined; return shownRows.every(row => appliesBadge(row.def) === badge) ? badge : undefined }, [shownRows])
  const visibleRows = useMemo(() => visibleGroups.flatMap(group => group.rows), [visibleGroups])
  const showingUnified = browseScope === 'all' && (!!searchResult || modifiedOnly)

  // The Modified view keeps the row being edited even once it matches the saved value again, so typing or toggling it
  // back does not pull the row (and focus) out from under the user; it leaves when focus moves or it is reverted.
  const inModifiedView = (def: SettingDef) => unsavedSet.has(def.key as SettingKey) || def.key === focused
  const unifiedEntries = useMemo(() => {
    if (!showingUnified) return []
    const items: {
      readonly pageId: string
      readonly path: string
      readonly settings: readonly SettingRow[]
      readonly appearance?: AppearanceMatches
      readonly hidden?: readonly SettingDef[]
      readonly showTheme: boolean
      readonly showShortcuts: boolean
      /** Set when a row opens the page: what matched on it, or nothing when only its name or description did. */
      readonly contents?: readonly string[]
    }[] = []
    if (searchResult) {
      for (const entry of searchResult.pages) {
        const list = modifiedOnly ? entry.settings.filter(inModifiedView) : entry.settings
        const showTheme = entry.matchTheme && (!modifiedOnly || unsavedTheme)
        const showShortcuts = entry.matchShortcuts && (!modifiedOnly || stagedShortcuts > 0)
        const contents = entry.opensPage && !modifiedOnly ? entry.contents : undefined
        if (!list.length && !showTheme && !showShortcuts && !contents) continue
        const settings = list.map(def => settingRow(def, draft, correcting))
        const results = !modifiedOnly && entry.page.id === hintAppearancePage ? appearanceResults(settings, appearanceId) : { settings }
        items.push({ pageId: entry.page.id, path: entry.path, ...results, showTheme, showShortcuts, contents })
      }
      return items
    }
    for (const node of settingPages) {
      if (!node.layout) continue
      const list = visibleSettings(platform, applicable).filter(def => def.page === node.id && inModifiedView(def))
      const showTheme = node.provider === 'theme' && unsavedTheme
      const showShortcuts = node.layout === 'shortcuts' && stagedShortcuts > 0
      const hidden = hiddenEdits.filter(def => def.page === node.id)
      if (!list.length && !hidden.length && !showTheme && !showShortcuts) continue
      items.push({ pageId: node.id, hidden, path: pagePath(node.id).map(item => item.title).join(' › '), settings: list.map(def => settingRow(def, draft, correcting)), showTheme, showShortcuts })
    }
    return items
  }, [showingUnified, searchResult, modifiedOnly, unsavedSet, unsavedTheme, stagedShortcuts, draft, correcting, focused, platform, applicable, hiddenEdits, appearanceId])

  const pendingSettings = useMemo(() => pendingSettingsCount(stored, draft), [stored, draft])
  const themePatch = themeState ? themePatchFrom(storedTheme, themeDraft) : undefined
  const totalPending = pendingSettings + (themePatch ? 1 : 0) + stagedShortcuts
  useEffect(() => { if (totalPending === 0) setConfirmClose(false) }, [totalPending])

  // Main-window close and reload share the ordinary discard question. Editing again, losing the
  // dialog or dismissing that question cancels shutdown, even after a shell fault.
  const windowClose = useRef<((discard: boolean) => void) | null>(null)
  const answerWindowClose = useCallback((discard: boolean) => {
    windowClose.current?.(discard)
    windowClose.current = null
  }, [])
  const guardClose = totalPending > 0 || saving
  useLayoutEffect(() => {
    if (!guardClose) return
    const remove = settings.guardDialogClose(() => {
      formElement?.ownerDocument.defaultView?.focus()
      // Only the first command may consume Discard Changes. A second request must not replace its resolver.
      if (saving || windowClose.current) return false
      setConfirmClose(true)
      return new Promise<boolean>(resolve => { windowClose.current = resolve })
    })
    return () => { remove(); answerWindowClose(false) }
  }, [settings, guardClose, saving, formElement, answerWindowClose])
  useLayoutEffect(() => { if (!confirmClose) answerWindowClose(false) }, [confirmClose, answerWindowClose])

  useEffect(() => { settings.showedPage(page) }, [settings, page])
  // Every page, and every search, starts at its top. A layout effect, so a field focused below still scrolls into view.
  const content = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = 0
  }, [page, browseScope, query, modifiedOnly])
  useEffect(() => { if (focusId && tree.current?.contains(tree.current.ownerDocument.activeElement)) tree.current.querySelector<HTMLElement>(`[data-page="${focusId}"]`)?.focus() }, [focusId])
  useEffect(() => {
    const key = focusSetting.current
    if (!key || !formElement) return
    focusSetting.current = undefined
    const prerequisite = hiddenHintPrerequisite(key, hints.values)
    if (prerequisite) {
      showPage(settingDef(prerequisite).page)
      focusSetting.current = prerequisite
      setFocused(prerequisite)
      setFocusSeq(seq => seq + 1)
      return
    }
    const target = formElement.ownerDocument.getElementById(controlId(key))
    if (!target) return
    target.scrollIntoView?.({ block: 'center' })
    const control = target.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ?? target
    control.focus({ preventScroll: true })
  }, [formElement, page, section, showingUnified, focusSeq])

  const clearPreview = () => {
    previewSeq.current++
    if (!previewing.current) return
    previewing.current = false
    theme?.endPreview()
    void window.varia?.previewTheme?.(null).catch(() => {})
  }
  useEffect(() => () => { clearPreview() }, [])

  const firstRequest = useRef(request)
  const focusRow = useCallback((key: SettingKey) => {
    const id = appearanceHint(key)
    if (id) setAppearanceId(id)
    hoverStore.set(undefined)
    setFocused(key)
  }, [hoverStore])
  useEffect(() => {
    if (request === firstRequest.current || !request.open) return
    firstRequest.current = request
    if (request.page && pageById(request.page)) showPage(request.page)
    if (request.gesture) setRevealGesture(request.gesture)
    if (request.setting) { setSection('all'); focusSetting.current = request.setting; setFocusSeq(seq => seq + 1); focusRow(request.setting) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request])

  const restoreFocus = () => returnFocusBeside(returnFocus, '[data-options-dialog]', () => documents.focusActive())
  const finishClose = () => {
    if (saving) return
    clearPreview()
    answerWindowClose(true)
    setConfirmClose(false)
    settings.closeDialog()
    restoreFocus()
  }
  const requestClose = () => {
    if (saving) return
    if (totalPending > 0) { setConfirmClose(true); return }
    finishClose()
  }
  const dismissConfirmClose = () => {
    setConfirmClose(false)
    formElement?.focus()
  }
  const showPage = (id: string, node?: string) => {
    const target = shownTree ? firstPage(id, shownTree) : firstPage(id)
    if (target === hintAppearancePage && showingUnified) {
      const matches = unifiedEntries.find(entry => entry.pageId === target)?.settings.map(row => appearanceHint(row.key))
      const first = matches?.find(kind => kind !== undefined)
      if (first && !matches?.includes(appearanceId)) setAppearanceId(first)
    }
    setPage(target)
    setTreeFocus(node ?? target)
    setBrowseScope('page')
    setNotice('')
    // A failure is about the view it was shown in, and would stand in for every other page's descriptions.
    if (target !== page || showingUnified) setError('')
    setSection('all')
    setFocused(undefined)
    hoverStore.set(undefined)
    setExpanded(current => new Set([...current, ...ancestorIds(target), ...target === id ? [] : [id]]))
  }
  /** A link on the page that opens another view goes with it, so the focus moves to where that view takes the user back. */
  const openFromPage = (id: string) => {
    flushSync(() => showPage(id))
    focusFirst([formElement?.querySelector<HTMLElement>('.options-back-link'), tree.current?.querySelector<HTMLElement>(`[data-page="${firstPage(id)}"]`), search.current])
  }
  const backToResults = () => {
    flushSync(() => { setBrowseScope('all'); setNotice(''); setError('') })
    focusFirst([formElement?.querySelector<HTMLElement>(`.options-search-crumb[data-page="${page}"]`), search.current])
  }
  const changeQuery = (text: string) => {
    setQuery(text)
    setBrowseScope(text.trim() || modifiedOnly ? 'all' : 'page')
    setNotice('')
    setError('')
    hoverStore.set(undefined)
    setConfirmClose(false)
  }
  const toggleModified = () => {
    const next = !modifiedOnly
    setModifiedOnly(next)
    setBrowseScope(next || query.trim() ? 'all' : 'page')
    setNotice('')
    setError('')
    setFocused(undefined)
    hoverStore.set(undefined)
    setConfirmClose(false)
  }
  const previewThemePreference = (next: ThemePreference) => {
    setThemeEdit({ draft: next, base: storedTheme, modeChoiceId })
    setNotice('')
    setConfirmClose(false)
    showThemePreview(next, storedTheme)
  }
  /** Previews what `next` selects, or ends the preview when it selects what is stored. */
  const showThemePreview = (next: ThemePreference, stored: ThemePreference) => {
    if (!themeState) return
    if (!themePreferenceChanged(next, stored)) { clearPreview(); return }
    const variant = effectiveTypeFor(next, systemType)
    const id = next[slotOf(variant)]
    const targetId = themeState.themes.some(item => item.id === id && item.usable && item.types.includes(variant)) ? id : builtinThemes[variant].id
    const target: ThemePreview = { id: targetId, type: variant }
    const seq = ++previewSeq.current
    previewing.current = true
    void window.varia?.previewTheme?.(target).then(result => {
      if (seq === previewSeq.current && result.ok && result.value) theme?.preview(result.value)
    }, () => {})
  }
  const storedRef = useRef(stored)
  storedRef.current = stored
  const draftRef = useRef(draft)
  draftRef.current = draft
  /** Whether the focus is in the setting's field, or beside it in its row of the tab studio. */
  const inField = useCallback((key: SettingKey) => {
    const active = formElement?.ownerDocument.activeElement
    return active?.id === controlId(key) || !!active?.closest(`[data-studio-row="${key}"]`)
  }, [formElement])
  const checkRow = useCallback((key: SettingKey) => {
    // Leaving the window blurs the field, which still has the focus on return.
    if (!inField(key)) setCorrecting(current => current === key ? undefined : current)
    const problem = valueProblem(settingDef(key), draftRef.current[key])
    if (problem) setErrors(current => current.get(key) === problem ? current : new Map(current).set(key, problem))
  }, [inField])
  const correctRow = useCallback((key: SettingKey) => {
    if (inField(key) && valueProblem(settingDef(key), draftRef.current[key])) setCorrecting(key)
  }, [inField])
  const hoverRow = useCallback((key: SettingKey) => hoverStore.set(key), [hoverStore])
  // A row's description stays until another row is entered, the focus moves or the pointer leaves the page area.
  const clearHover = useCallback(() => hoverStore.set(undefined), [hoverStore])
  const change = useCallback((key: SettingKey, text: string) => {
    correctRow(key)
    setDraft(current => setDraftValue(current, key, text))
    setErrors(current => { if (!current.has(key)) return current; const next = new Map(current); next.delete(key); return next })
    setError(''); setNotice(''); setConfirmClose(false)
  }, [correctRow])
  const revertOneSetting = useCallback((key: SettingKey) => {
    const savedValue = storedRef.current[key]
    setDraft(current => current[key] === savedValue ? current : { ...current, [key]: savedValue })
    setErrors(current => { if (!current.has(key)) return current; const next = new Map(current); next.delete(key); return next })
    setFocused(current => current === key ? undefined : current)
    setError(''); setNotice(''); setConfirmClose(false)
  }, [])
  /** Reverting a row takes it out of the Modified view: the next one's Revert has the focus, or the filter once none is left. */
  const revertInList = useCallback((key: SettingKey) => {
    const buttons = [...content.current?.querySelectorAll<HTMLElement>('[data-revert]') ?? []], at = buttons.findIndex(button => button === button.ownerDocument.activeElement)
    if (at >= 0) (buttons[at + 1] ?? buttons[at - 1] ?? modifiedPill.current)?.focus()
    revertOneSetting(key)
  }, [revertOneSetting])
  const resetOneSetting = useCallback((key: SettingKey) => {
    correctRow(key)
    setDraft(current => resetSetting(current, key))
    setErrors(current => { if (!current.has(key)) return current; const next = new Map(current); next.delete(key); return next })
    setError(''); setNotice(''); setConfirmClose(false)
  }, [correctRow])

  const changeHints = (update: (next: QueryHintDraft) => void) => {
    setEdit(current => editHints(current, update))
    setError(''); setNotice(''); setConfirmClose(false)
  }

  const selectAppearance = (id: LabelId) => {
    setAppearanceId(id)
    setFocused(undefined)
    hoverStore.set(undefined)
  }

  const commit = async (keepOpen: boolean) => {
    if (saving) return
    const latest = followOptions(edit, settings.getSnapshot().values, settings.getStoredSnapshot())
    const result = validateDraft(latest.draft)
    if (!result.ok) {
      const [first] = result.errors
      setErrors(new Map(result.errors.map(item => [item.key, item.message])))
      setSection('all')
      showPage(first.page)
      focusSetting.current = first.key
      setFocusSeq(seq => seq + 1)
      focusRow(first.key)
      setError('')
      setConfirmClose(false)
      return
    }
    setErrors(new Map())
    const { patch, expected } = optionsWrite(latest, result.values)
    const shortcutFile = shortcutsToSave(shortcutEdit)
    const activeThemePatch = themeState ? themePatchFrom(storedTheme, themeDraft) : undefined
    if (!Object.keys(patch).length && !shortcutFile && !activeThemePatch) {
      if (!keepOpen) finishClose()
      return
    }
    const cursorChanged = Object.hasOwn(patch, multiCursorRowId)
    const cursorClash = (cursorChanged || shortcutFile) && cursorGestureClash(shortcutDraft, platform, result.values[multiCursorRowId])
    if (cursorClash && (page === multiCursorPage || !shortcutFile)) {
      setSection('all')
      showPage(multiCursorPage)
      focusSetting.current = multiCursorRowId
      setFocusSeq(seq => seq + 1)
      focusRow(multiCursorRowId)
      return
    }
    const clash = (shortcutFile && firstGestureClash(shortcutFile, platform)) || cursorClash
    if (clash) {
      if (page !== shortcutsPage || showingUnified) showPage(shortcutsPage)
      setError(`Shortcuts were not saved: ${clash.message} Choose another modifier in the Mouse view.`, clash.id)
      setRevealGesture(clash.id)
      return
    }
    const asking = settings.dialog.getSnapshot()
    // A late change to the same field could be lost or conflict with the write already in progress.
    const active = formElement?.ownerDocument.activeElement
    if (formElement && isElement(active) && formElement.contains(active)) {
      savingFocus.current = active
      formElement.focus({ preventScroll: true })
    }
    setSaving(true); setError(''); setConfirmClose(false); setConflicts([])
    const saved = await commitOptions({
      update: async next => {
        await settings.update(next, expected)
        const applied = settings.getSnapshot().values, saved = settings.getStoredSnapshot()
        setEdit(current => {
          const followed = followOptions(current, applied, saved)
          return expected && followed.hints.canUndoPreset ? editHints(followed, hints => hints.clearPresetUndo()) : followed
        })
      },
      saveTheme: async next => {
        // A menu choice can supersede the captured mode while settings.update is in flight.
        const pending = currentThemePatch(next, modeChoiceId, theme.getSnapshot().modeChoiceId ?? 0)
        if (!pending) return
        const res = await window.varia.setThemePreference(pending.mode ? { ...pending, expectedModeChoiceId: modeChoiceId } : pending)
        if (!res.ok) throw new Error(res.error)
        theme?.receive(res.value)
        clearPreview()
      },
      saveShortcuts: file => shortcuts.save(file, saveRevision(shortcutEdit))
    }, patch, shortcutFile, { early: shortcutEdit.early, themePatch: activeThemePatch })
    if (!saved.ok) {
      setSaving(false)
      if (saved.stale) { const shown = shortcuts.getSnapshot().revision; setShortcutEdit(edit => ({ ...edit, replace: shown })) }
      if (saved.stage === 'shortcuts' && (page !== shortcutsPage || showingUnified)) showPage(shortcutsPage)
      if (saved.conflicts) setConflicts(saved.conflicts)
      else setError(saved.message)
      return
    }
    if (keepOpen) {
      if (shortcutFile) {
        const savedRevision = shortcuts.getSnapshot().revision
        setShortcutEdit(current => ({
          base: { file: shortcutFile, revision: savedRevision },
          draft: sameShortcuts(current.draft, shortcutFile) ? shortcutFile : current.draft
        }))
      }
      setSaving(false)
      setNotice('Changes applied')
      return
    }
    if (settings.dialog.getSnapshot() !== asking) { setSaving(false); return }
    clearPreview()
    settings.closeDialog()
    restoreFocus()
  }

  const toggleCategory = (id: string) => setExpanded(current => { const next = new Set(current); if (!next.delete(id)) next.add(id); return next })
  const treeKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const index = rows.findIndex(row => row.page.id === focusId), row = rows[index]
    if (!row) return
    const move = (to: number) => { const next = rows[Math.max(0, Math.min(rows.length - 1, to))]; if (next) showPage(next.page.id, next.page.id) }
    const key = event.key
    if (key === 'ArrowDown') move(index + 1)
    else if (key === 'ArrowUp') move(index - 1)
    else if (key === 'Home') move(0)
    else if (key === 'End') move(rows.length - 1)
    else if (key === 'ArrowRight') {
      if (row.expandable && !row.expanded) toggleCategory(row.page.id)
      else if (row.expanded) move(index + 1)
    } else if (key === 'ArrowLeft') {
      if (row.expanded && !shownTree) toggleCategory(row.page.id)
      else if (row.page.parent) showPage(row.page.parent, row.page.parent)
    } else if (key === 'Enter' || key === ' ') showPage(row.page.id, row.page.id)
    else return
    event.preventDefault(); event.stopPropagation()
  }

  const keyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    trapFocus(event)
    const target = event.target
    if (closesDialogWindow(event, platform)) { event.preventDefault(); event.stopPropagation(); requestClose(); return }
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation()
      if (confirmClose) { dismissConfirmClose(); return }
      requestClose()
    } else if (target === search.current && (event.key === 'ArrowDown' || event.key === 'Enter')) {
      event.preventDefault()
      tree.current?.querySelector<HTMLElement>(`[data-page="${focusId}"]`)?.focus()
    } else if (!event.defaultPrevented && event.key === 'Enter' && !(isElement(target) && (target.tagName === 'SELECT' || target.tagName === 'BUTTON' || target.tagName === 'TEXTAREA' || target.tagName === 'A' || !!target.closest('a[href]')))) {
      event.preventDefault()
      void commit(false)
    }
  }

  const searchQuery = searchResult ? query : ''
  const highlight = (label: string): ReactNode => highlightText(label, searchQuery)
  const unifiedRows = useMemo(() => unifiedEntries.flatMap(entry => entry.settings), [unifiedEntries])
  const showDescription = showingUnified || form.page.layout !== 'shortcuts'
  // With rows, the panel describes one of them.
  const unifiedFallbackText = unifiedEntries.length === 0
    ? searchResult && modifiedOnly ? 'No unsaved change matches your search. Turn off Modified to search every setting.'
      : searchResult ? 'No settings match your search. Try a shorter term or clear the search box.' : 'Settings you change appear here until you apply or save them.'
    : modifiedOnly
      ? 'Apply or OK saves the changes above.'
      : unifiedEntries.every(entry => entry.showTheme)
        ? 'Choose a color theme above. It is previewed at once and saved with Apply or OK.'
        : 'Select a page link above to view or change its options.'

  const displayedGroup = (group: RowGroup) => isHintPage(form.page.id) ? hintGroupHeading(group.rows[0].key) ?? group.label : group.label
  const groups = (list: readonly RowGroup[]) => list.map((group, index) => <section key={group.label ?? index} className="options-group" role="group" aria-label={displayedGroup(group)} aria-description={group.description}>
    {group.label && <div className="options-section-head">
      <h4 className="options-category">{highlight(groupHeading(form.page.id, displayedGroup(group) ?? group.label))}</h4>
      {group.description && <p className="options-section-description">{group.description}</p>}
      {isHintPage(form.page.id) && <HintActions first={group.rows[0].key} onEdit={changeHints} />}
    </div>}
    <div className="options-grid">
      {group.rows.map(row => <FormRow key={row.key} row={row} error={errors.get(row.key)} focused={row.key === focused} searchQuery={searchQuery} grouped appliesOnPage={!!pageApplies} effective={effectiveModeSummary(hints, row.key, 'grouped')}
        onFocusKey={focusRow} onHoverKey={hoverRow} onBlurKey={checkRow} onChangeKey={change} onResetKey={resetOneSetting} />)}
    </div>
  </section>)

  const path = pagePath(form.page.id), ancestors = path.slice(0, -1).map(node => node.title).join(' › ')
  // These buttons belong to this dialog, which is itself the open modal: a user source would be refused by the modal rule
  // (neither command is allowInModal), so they execute with the api source, which skips only that rule, as About's own
  // buttons do. A failure shows here, where the user is, and its toast in the main window is taken back; once Options has
  // closed, the toast is all there is and stays. Only an error this execution published counts: one already in the
  // snapshot belongs to some other command.
  const runThemeCommand = commands ? (id: 'preferences.createTheme' | 'preferences.openThemesFolder') => {
    setError(''); setNotice(''); setConfirmClose(false)
    const before = commands.getSnapshot()
    void commands.execute(id, undefined, 'api').then(ran => {
      if (ran || !mounted.current) return
      const after = commands.getSnapshot(), failure = after === before ? '' : after.error
      if (failure) commands.clearError(failure)
      setError(failure || 'This action is not available right now.')
    })
  } : undefined

  const themeSection = themeState && (showingUnified ? unifiedEntries.some(entry => entry.showTheme) : form.provider === 'theme') &&
    <ThemeSection preference={themeDraft} themes={themeState.themes} activeType={effectiveTypeFor(themeDraft, systemType)} highlight={highlight}
      onChange={previewThemePreference} onCommand={runThemeCommand} onHover={() => hoverStore.set(themeSectionKey)}
      onFocus={control => { themeFocus.current = control; clearHover(); setFocused(themeSectionKey) }} />

  const pendingParts: string[] = []
  if (pendingSettings) pendingParts.push(`${pendingSettings} ${pendingSettings === 1 ? 'setting' : 'settings'}`)
  if (themePatch) pendingParts.push('1 theme preference')
  if (stagedShortcuts) pendingParts.push(`${stagedShortcuts} ${stagedShortcuts === 1 ? 'shortcut' : 'shortcuts'}`)
  const pendingSummary = pendingParts.length ? `${pendingParts.join(', ')} pending` : ''

  /** The button goes with the message: the gesture or the setting last used has the focus, else what the page offers first. */
  const dismissError = () => {
    setError('')
    focusFirst([
      clashingGesture && formElement?.querySelector<HTMLElement>(`tr[data-gesture="${CSS.escape(clashingGesture)}"] select`),
      focused === themeSectionKey ? themeFocus.current : focused && formElement?.querySelector<HTMLElement>(`#${CSS.escape(controlId(focused))}`),
      focused === themeSectionKey && formElement?.querySelector<HTMLElement>('.options-theme-card[aria-checked="true"]'),
      formElement?.querySelector<HTMLElement>('.shortcuts-page select, .shortcuts-page input, .shortcuts-page button'),
      okButton.current
    ].map(target => target || undefined))
  }
  const overlayTone = error && !conflicts.length ? 'error' as const : undefined
  /** What went wrong, in the description panel's place or, on Shortcuts, over the bottom of the page. */
  const problems = conflicts.length > 0 || error ? <>
    {error && <div className="options-status-error">
      <p className={!showDescription && overlayTone ? 'options-error' : 'connect-error options-error'} role="alert">{error}</p>
      <button type="button" className="icon-button options-error-dismiss" aria-label="Dismiss error" title="Dismiss" onClick={dismissError}><Icon name="close" /></button>
    </div>}
    {conflicts.length > 0 && <OptionsConflict keys={conflicts} onResolve={keep => {
      okButton.current?.focus()
      setEdit(current => resolveOptionsConflict(current, conflicts, keep))
      setConflicts([]); setError(''); setNotice('')
    }} />}
  </> : undefined
  const shortcutsOverlayAlert = !showDescription && problems ? <div className="options-overlay-alert" data-tone={overlayTone}>{problems}</div> : undefined

  return <DialogWindow kind="options" onClose={requestClose} raise={request}><form ref={setForm} className="connection-modal options-dialog" data-options-dialog role="dialog" aria-modal="true" aria-busy={saving || undefined} aria-labelledby="options-title" noValidate tabIndex={-1}
    onSubmit={event => { event.preventDefault(); void commit(false) }} onKeyDown={keyDown}>
    <DialogHeading id="options-title" title="Options" closeLabel="Close Options" disabled={saving} onClose={requestClose} />
    <ResizableSplit
      className="options-body"
      railClassName="options-nav"
      side="left"
      defaultWidth={optionsRailLimits.defaultWidth}
      minWidth={optionsRailLimits.minWidth}
      maxWidth={optionsRailLimits.maxWidth}
      minOtherWidth={0}
      maxShare={0.42}
      label="Resize Options Navigation"
      width={railWidth}
      onWidthChange={next => { setRailWidth(next); saveOptionsRailWidth(next) }}
      onWidthReset={() => { setRailWidth(optionsRailLimits.defaultWidth); saveOptionsRailWidth(optionsRailLimits.defaultWidth) }}
      rail={<>
        <div className="options-nav-top" role="group" aria-label="Filter options">
          <SearchField inputRef={search} data-options-search label="Search Options" placeholder={platform === 'darwin' ? 'Search Options (⌘E)' : 'Search Options (Ctrl+E)'}
            maxLength={256} value={query} autoFocus={!confirmClose} onChange={changeQuery} />
          <div className="options-nav-filters">
            <button ref={modifiedPill} type="button" className="chip options-modified-pill" data-plain="" aria-pressed={modifiedOnly} onClick={toggleModified}>
              {modifiedOnly && <Icon name="check" />}<span>Modified {totalUnsaved}</span>
            </button>
          </div>
        </div>
        {shownTree && !rows.length
          ? <p className="options-empty">{query.trim() ? 'No matching pages.' : 'No modified pages.'}</p>
          : <ul ref={tree} className="options-pages" role="tree" aria-label="Options pages" onKeyDown={treeKeyDown}>
            {rows.map(row => {
              const count = pageCounts.get(row.page.id)
              const hasMod = unsavedList.some(def => onOptionsPage(def, row.page.id)) || (row.page.id === 'environment.general' && unsavedTheme) || (row.page.id === shortcutsPage && stagedShortcuts > 0)
              return <li key={row.page.id} role="treeitem" aria-label={row.page.title} aria-level={row.level} aria-expanded={row.expandable ? row.expanded : undefined} aria-selected={!showingUnified && row.page.id === page}
                tabIndex={row.page.id === focusId ? 0 : -1} data-page={row.page.id} data-count={count ? String(count) : undefined} data-modified={hasMod || undefined}
                style={{ paddingLeft: 12 + (row.level - 1) * 14 }}
                onClick={() => showPage(row.page.id, row.page.id)} onFocus={() => setTreeFocus(row.page.id)}>
                {/* A filtered tree is always open. */}
                <span className="options-twisty" onClick={row.expandable ? event => { event.stopPropagation(); if (!shownTree) toggleCategory(row.page.id) } : undefined}>{row.expandable && <Icon name="chevron-right" />}</span><span>{highlight(row.page.title)}</span>
              </li>
            })}
          </ul>}
      </>}
    >
      <div ref={content} className="options-page" inert={saving}>
        {showingUnified ? <>
          <h3 className="options-heading">
            <span className="options-title">{searchResult ? 'Search Results' : 'Modified Settings'}</span>
          </h3>
          {unifiedEntries.length === 0
            ? <p className="options-empty" role="status">{query.trim() ? 'No settings match.' : 'No unsaved changes.'}</p>
            : <div className="options-form options-search-results" onPointerLeave={clearHover}>
              {unifiedEntries.map(entry => <div key={entry.pageId} className="options-search-group">
                <button type="button" className="options-search-crumb" data-page={entry.pageId} onClick={() => openFromPage(entry.pageId)}>{entry.path} ›</button>
                {entry.appearance && <MatchingHints {...entry.appearance} onSelect={selectAppearance} />}
                {entry.showTheme && themeSection}
                {entry.settings.length > 0 && <div className="options-grid">
                  {entry.settings.map(row => <FormRow key={row.key} row={row} error={errors.get(row.key)} focused={row.key === focused} searchQuery={searchQuery} showDescriptionSnippet={!!searchResult} effective={effectiveModeSummary(hints, row.key)}
                    onFocusKey={focusRow} onHoverKey={hoverRow} onBlurKey={checkRow} onChangeKey={change} onResetKey={resetOneSetting}
                    canRevert={modifiedOnly && unsavedSet.has(row.key)} onRevertKey={revertInList} />)}
                </div>}
                {entry.hidden?.map(def => <div key={def.key} className="options-hint-toolbar">
                  <span>{def.label} · {String(draft[def.key as SettingKey])} (pending while hidden)</span>
                  <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense"
                    data-revert aria-label={`Revert ${def.label}`} onClick={() => revertInList(def.key as SettingKey)}>Revert</button>
                </div>)}
                {entry.contents && <div className="options-shortcut-hit">
                  <span>{highlight(contentSummary(entry.pageId, entry.contents))}</span>
                  <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={() => openFromPage(entry.pageId)}>Open {pageById(entry.pageId)?.title}…</button>
                </div>}
                {entry.showShortcuts && <div className="options-shortcut-hit">
                  <span>Keyboard and mouse shortcuts ({stagedShortcuts ? `${stagedShortcuts} staged` : 'Open page to search or assign keys'})</span>
                  <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={() => openFromPage(shortcutsPage)}>Open Shortcuts…</button>
                </div>}
              </div>)}
            </div>}
        </> : <>
          {(searchResult || modifiedOnly) && <div className="options-filter-bar">
            <button type="button" className="options-back-link" onClick={backToResults}><Icon name="arrow-left" />Back to All {searchResult ? 'Search Results' : 'Modified Settings'}</button>
          </div>}
          <div className="options-heading-row"><h3 className="options-heading">{ancestors && <span className="options-crumb">{ancestors}<span className="visually-hidden"> › </span></span>}<span className="options-title">{form.page.title}</span></h3>
            {pageApplies && <span className="options-badge" data-tone="warning">{pageApplies}</span>}</div>
          {form.page.layout === 'form' && form.page.description && <p className="options-note">{highlight(form.page.description)}</p>}
          {form.page.id === 'objectExplorer.commands' && indexStorageText && <p className="options-note" data-tone="warning" role="note"><Icon name="warning" /><span>{indexStorageText}</span></p>}
          {form.page.layout === 'shortcuts'
            ? <ShortcutsPage draft={shortcutDraft} stored={shortcutEdit.base.file} platform={platform} files={shortcuts} capture={capture} linked={linked} onOpenPage={openFromPage}
              salvaged={shortcutsState.salvaged ? shortcutsState.notice ?? '' : undefined} onStatus={setNotice} revealGesture={revealGesture} onGestureRevealed={gestureRevealed} overlayAlert={shortcutsOverlayAlert} onChange={next => { setShortcutDraft(next); setError(''); setNotice(''); setConfirmClose(false) }} />
            : <div className="options-form" onPointerLeave={clearHover}>
                {form.provider === 'theme' && (themeSection || <p className="options-note">{highlight('Color theme')}: View › Theme</p>)}
                {form.page.id === 'textEditor.monacoAdvanced' && <div className="options-monaco-header">
                  <div className="options-monaco-toolbar">
                    <div className="chip-group dense options-monaco-sections" role="group" aria-label="Monaco Advanced sections">
                      <Chip label="All" count={shownRows.length} pressed={section === 'all'} onToggle={() => setSection('all')} />
                      {form.groups.map(({ label, rows }) => label && <Chip key={label} label={label} count={rows.length} pressed={section === label} onToggle={() => setSection(label)} />)}
                    </div>
                    <button type="button" className="chip options-monaco-preview-toggle" aria-expanded={showMonacoPreview} aria-controls={showMonacoPreview ? 'monaco-advanced-preview' : undefined} onClick={() => setShowMonacoPreview(current => !current)}>Live Preview</button>
                  </div>
                  {showMonacoPreview && <MonacoAdvancedPreview draft={draft} theme={themeState?.active} platform={platform} />}
                </div>}
                {isHintPage(form.page.id) && form.groups.length > 1 && <HintPicker groups={form.groups} value={section} onChange={setSection} />}
                {form.page.id === formattingPage && <SqlFormattingStudio draft={draft} theme={themeState?.active} onDescribeRule={describeRule} />}
                {form.page.id === editorTabPage && <EditorTabOptionsPreview draft={draft} theme={themeState?.active} errors={errors} correcting={correcting} onChange={change} onReset={resetOneSetting} onFocusKey={focusRow} onBlurKey={checkRow} onHoverKey={hoverRow} />}
                {form.page.id === hintAppearancePage ? <>
                  {groups([{ label: 'Label defaults', rows: visibleRows.filter(defaultHintText) }])}
                  <QueryHintAppearance id={appearanceId} hints={hints} draft={draft} errors={errors} onChange={change}
                    onFocus={focusRow} onBlur={checkRow} onHover={hoverRow}
                    onSelect={selectAppearance}
                    onReset={() => changeHints(next => next.reset({ id: appearanceId, page: hintAppearancePage }))} />
                  {groups([{ label: 'Layout and visibility', rows: visibleRows.filter(otherHintLayout) }])}
                </> : groups(form.page.id === editorTabPage ? visibleGroups.filter(group => !group.rows.every(inTabStudio)) : visibleGroups)}
                {form.page.id === 'textEditor.queryHints.general' && <HintPresets hints={hints} onEdit={changeHints} />}
                {form.page.id === 'environment.network' && <ProxySignInSection server={String(draft['environment.network.proxyServer'])} usesServer={usesProxyServer(draft)} />}
                {form.page.id === 'environment.queryHistory' && <QueryHistoryOptionsSection />}
                {form.page.id === 'environment.fontsAndColors' && <SqlFontPreview draft={draft} platform={platform} theme={themeState?.active} />}
                {form.page.id === remoteHostPage && <SsisRemoteHostSection platform={platform} />}
              </div>}
        </>}
      </div>
      {showDescription && (problems
        ? <div className="options-description options-description-status">{problems}</div>
        : <OptionsDescriptionBar themeShown={!!themeSection} hover={hoverStore} rule={ruleStore} focusedRule={focusedRuleStore} focused={focused} rows={showingUnified ? unifiedRows : visibleRows} errors={errors}
          fallbackTitle={showingUnified ? (searchResult ? 'Search Results' : 'Modified Settings') : form.page.title}
          prompt={showingUnified ? undefined : pagePrompt(form.page.id, platform)} fallbackText={showingUnified ? unifiedFallbackText : form.page.description ?? ''} />)}
    </ResizableSplit>
    <DialogFooter
      leading={!showingUnified && form.page.layout !== 'shortcuts' && form.page.id !== remoteHostPage ? <button type="button" className="ui-button" data-control-variant="secondary" disabled={saving} onClick={() => {
        setDraft(current => resetPage(current, page, platform))
        if (page === 'environment.general' && themeState) previewThemePreference(defaultThemePreference)
        setError(''); setNotice(''); setConfirmClose(false)
      }}>{page === formattingPage ? 'Reset Engine Settings' : 'Reset Page'}</button> : undefined}
      status={<span className="options-staged">
        {pendingSummary && <><span className="shortcuts-dot" aria-hidden="true" />{pendingSummary}</>}
        <span className="options-outcome" role="status" title={notice || undefined}>{notice}</span>
      </span>}
      trailing={<>
        <button type="button" className="ui-button" data-control-variant="secondary" disabled={saving || totalPending === 0} onClick={() => void commit(true)}>Apply</button>
        <button ref={okButton} className="ui-button primary" type="submit" disabled={saving}>OK</button>
        <button className="ui-button" data-control-variant="secondary" type="button" disabled={saving} onClick={requestClose}>Cancel</button>
      </>}
      confirm={confirmClose && totalPending > 0 ? {
        message: `You have ${totalPending} unsaved ${totalPending === 1 ? 'change' : 'changes'}. Discard changes?`,
        disabled: saving,
        onKeep: dismissConfirmClose,
        onDiscard: finishClose
      } : undefined}
    />
  </form></DialogWindow>
}
