import { queryHintCatalog } from '../../../shared/query-hints/catalog'
import { settingDef, type SettingKey } from '../../../shared/settings/catalog'
import { hintAppearanceControls, sharedHintText } from '../../../shared/settings/query-hint-appearance'
import { activeHintIds, activeHintSettings, hintAppearanceKey, hintAppearanceOptions, hintStyles, type ActiveHintId, type HintAppearanceId } from '../../../shared/settings/query-hints'
import { alpha, canonical, composite, contrast, hexColor } from '../../../shared/theme/color'
import { formatHint, resolveHintAppearance } from '../../../shared/theme/query-hints'
import { resolveBuiltin } from '../../../shared/theme/resolve'
import type { ThemeType } from '../../../shared/theme/types'
import Icon from '../Icon'
import { controlId } from './PropertyGrid'
import { valueProblem, type OptionsDraft, type SettingRow } from './options-form'
import type { QueryHintDraft } from './query-hint-draft'

export const hintAppearancePage = 'textEditor.queryHints.appearance'
export type LabelId = ActiveHintId & HintAppearanceId
const ids = activeHintIds.filter((id): id is LabelId =>
  activeHintSettings.rows.some(row => row.id === id && row.def.page === hintAppearancePage))
const labels = new Map<string, LabelId>(ids.flatMap(id => hintAppearanceOptions.map(option => [hintAppearanceKey(id, option), id] as const)))
const themes = { dark: resolveBuiltin('dark'), light: resolveBuiltin('light') }
const defaults = new Set<string>(Object.keys(sharedHintText).map(key => `${hintAppearancePage}.${key}`))

/** Search hits, deep links and validation all select the hint that owns the target field. */
export const appearanceHint = (key?: string) => key ? labels.get(key) : undefined
export const defaultHintText = (row: SettingRow) => defaults.has(row.key)
export const otherHintLayout = (row: SettingRow) => !defaultHintText(row) && !appearanceHint(row.key)

export interface AppearanceMatches { id: LabelId, matches: readonly LabelId[] }

/** A broad search can match all labels. Keep defaults and layout in view, then edit one matching label at a time. */
export function appearanceResults(rows: readonly SettingRow[], current: LabelId) {
  const matches = [...new Set(rows.map(row => appearanceHint(row.key)).filter(id => id !== undefined))]
  if (matches.length < 2) return { settings: rows }
  const id = matches.includes(current) ? current : matches[0]
  const settings = rows.filter(row => (appearanceHint(row.key) ?? id) === id)
  return { settings, appearance: { id, matches } }
}

export function MatchingHints({ id, matches, onSelect }: AppearanceMatches & { onSelect(id: LabelId): void }) {
  return <label className="options-hint-selector">
    Matching hints ({matches.length})
    <select className="ui-field" value={id} onChange={event => onSelect(event.target.value as LabelId)}>
      {matches.map(kind => <option key={kind} value={kind}>{queryHintCatalog[kind].label}</option>)}
    </select>
  </label>
}

interface Props {
  id: LabelId
  hints: QueryHintDraft
  draft: OptionsDraft
  errors: ReadonlyMap<string, string>
  onSelect(id: LabelId): void
  onChange(key: SettingKey, value: string): void
  onFocus(key: SettingKey): void
  /** A typed color's field lost the focus: the dialog checks it, as it does its own rows. */
  onBlur(key: SettingKey): void
  onHover(key: SettingKey): void
  onLeave(key: SettingKey): void
  onReset(): void
}

/** All fields use the same draft keys and focus targets as Search and Modified. Only the selected label mounts. */
export function QueryHintAppearance({ id, hints, draft, errors, onSelect, onChange, onFocus, onBlur, onHover, onLeave, onReset }: Props) {
  const hint = queryHintCatalog[id]
  const values = hints.values
  const appearance = resolveHintAppearance(id, values)
  const inherited = {
    style: hintStyles[values['textEditor.queryHints.appearance.style']!],
    fontSize: values['textEditor.queryHints.appearance.fontSize'] + ' px',
    opacity: values['textEditor.queryHints.appearance.opacity'] + '%'
  }
  const customized = (kind: LabelId) => hintAppearanceOptions.some(option => draft[hintAppearanceKey(kind, option)] !== hintAppearanceControls[option].default)
  const events = (key: SettingKey) => ({ onPointerEnter: () => onHover(key), onPointerLeave: () => onLeave(key) })
  const select = (option: keyof typeof inherited) => {
    const control = hintAppearanceControls[option]
    const key = hintAppearanceKey(id, option)
    return <div className="options-hint-choice" {...events(key)}>
      <label htmlFor={controlId(key)}>{control.label}</label>
      <select id={controlId(key)} data-setting={key} className="ui-field" value={String(draft[key])}
        aria-description={settingDef(key).description} onFocus={() => onFocus(key)} onChange={event => onChange(key, event.target.value)}>
        {control.values.map(choice => <option key={choice.value} value={choice.value}>
          {choice.value === 'inherit' ? `${choice.label} (${inherited[option]})` : choice.label}
        </option>)}
      </select>
    </div>
  }
  const preview = (type: ThemeType) => {
    const option = type === 'dark' ? 'darkColor' : 'lightColor'
    const name = type === 'dark' ? 'Dark' : 'Light'
    const key = hintAppearanceKey(id, option), field = controlId(key)
    const control = hintAppearanceControls[option]
    const text = String(draft[key]), color = appearance[option]
    const error = errors.get(key) ?? valueProblem(settingDef(key), text)
    const theme = themes[type]
    const foreground = hexColor(color), background = hexColor(theme.colors['editor.background'])
    const softFill = appearance.style === 'softFill'
    const surface = softFill ? composite(alpha(foreground, 9), background) : background
    const ink = alpha(foreground, appearance.opacity)
    const ratio = Math.floor(contrast(ink, surface) * 100) / 100, low = ratio < 4.5
    const sample = id === 'outputType' || id === 'nullability' ? 'SELECT a,' : id === 'ordinal' ? 'ORDER BY 1' : undefined
    return <div className="options-hint-theme" role="group" aria-label={name + ' preview'} {...events(key)}>
      <div className="options-hint-theme-head">
        <label htmlFor={field}>{control.label}</label>
        {/* The problem takes the contrast's place, so a wrong color moves nothing below it. */}
        <span className="options-hint-verdict" aria-live="polite">
          {error
            ? <span className="options-field-error" id={field + '-error'} title={error}>{error}</span>
            : <span className="options-hint-contrast" id={field + '-ratio'} data-low={low || undefined}>
              {low && <Icon name="warning" />}{low ? 'Low contrast' : 'Contrast'} {ratio.toFixed(2)}:1
            </span>}
        </span>
      </div>
      <div className="options-hint-color">
        <input type="color" className="ui-field" value={color} aria-label={`Pick ${name} theme color`}
          aria-describedby={error ? undefined : field + '-ratio'} onFocus={() => onFocus(key)} onChange={event => onChange(key, event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter') event.stopPropagation() }} />
        <input type="text" className="ui-field" id={field} data-setting={key} value={text} autoComplete="off" spellCheck={false}
          maxLength={control.maxLength} placeholder={color} aria-invalid={error ? true : undefined} aria-errormessage={error ? field + '-error' : undefined}
          aria-describedby={error ? undefined : field + '-ratio'} aria-description={settingDef(key).description}
          onFocus={() => onFocus(key)} onBlur={() => onBlur(key)} onChange={event => onChange(key, event.target.value)} />
        <button type="button" className="ui-button icon-button options-row-reset" disabled={!text} title="Use theme color"
          aria-label={`Reset ${name} theme color`} onClick={event => { event.currentTarget.parentElement?.querySelector<HTMLElement>('[data-setting]')?.focus(); onChange(key, '') }}><Icon name="discard" /></button>
      </div>
      <div className="options-hint-example" style={{ backgroundColor: theme.colors['editor.background'], color: theme.colors['editor.foreground'] }}>
        {sample && <span>{sample}</span>}
        <span data-hint-preview={type} data-style={appearance.style}
          style={{ color: canonical(ink), backgroundColor: softFill ? canonical(surface) : undefined, fontSize: appearance.fontSize }}>
          {formatHint(hint.sample, appearance.style)}
        </span>
      </div>
    </div>
  }

  return <section className="options-group options-hint-appearance" role="group" aria-label="Customize a hint">
    <div className="options-section-head">
      <h4 className="options-category">Customize a hint</h4>
      <p className="options-section-description">Inherit uses the defaults above. Clear a color to follow the theme. The editor fits labels to the SQL line height.</p>
    </div>
    <div className="options-hint-selector">
      <label htmlFor="options-hint-kind">Hint to customize</label>
      <select className="ui-field" id="options-hint-kind" aria-label="Hint to customize" value={id}
        onChange={event => onSelect(event.target.value as LabelId)}>
        {(['inline', 'statement'] as const).map(surface => <optgroup key={surface} label={surface === 'inline' ? 'Inline' : 'Statements'}>
          {ids.filter(kind => queryHintCatalog[kind].surface === surface).map(kind =>
            <option key={kind} value={kind}>{queryHintCatalog[kind].label}{customized(kind) ? ' · Customized' : ''}</option>)}
        </optgroup>)}
      </select>
      <button type="button" className="ui-button" data-control-variant="secondary" disabled={!customized(id)}
        aria-label={`Reset ${hint.label} appearance`} onClick={event => { event.currentTarget.parentElement?.querySelector('select')?.focus(); onReset() }}>Reset appearance</button>
    </div>
    <div className="options-hint-choices">{select('style')}{select('fontSize')}{select('opacity')}</div>
    <div className="options-hint-themes">{preview('dark')}{preview('light')}</div>
    <p className="options-section-description">Previews use the built-in themes. Aim for at least 4.5:1 contrast.</p>
  </section>
}
