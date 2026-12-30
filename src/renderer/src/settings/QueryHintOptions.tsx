import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { providerIds, type ProviderId } from '../../../shared/providers'
import { queryHintCatalog, type QueryHintId } from '../../../shared/query-hints/catalog'
import { pageById, settingDef, type SettingKey } from '../../../shared/settings/catalog'
import { activeHintIds, activeHintSettings, hintModeKey, hintModeLabels, type HintMode } from '../../../shared/settings/query-hints'
import { focusFirst } from '../core/focus'
import Switch from '../kit/Switch'
import type { RowGroup } from './options-form'
import type { Preset, QueryHintDraft } from './query-hint-draft'
import './query-hint-options.css'

const providers = { sqlserver: 'SQL Server', bigquery: 'BigQuery' }
const sources = {
  unsupported: 'unsupported', unavailable: 'unavailable', master: 'master switch', mute: 'tab mute',
  tab: 'tab override', provider: 'provider override', hint: 'per-hint setting', general: 'general default'
}
const presets: Record<Preset, string> = {
  quiet: 'Quiet', reviewImports: 'Review imports', exploreSchema: 'Explore schema', reviewExecution: 'Review execution', all: 'All available'
}
const available = (Object.keys(presets) as Preset[]).filter(name => name === 'all' || name === 'quiet' || activeHintIds.some(id => queryHintCatalog[id].topic === name))
const modes = new Map(activeHintSettings.rows.filter(row => row.id && row.def.key === hintModeKey(row.id, row.provider))
  .map(row => [row.def.key, row]))

function effective(hints: QueryHintDraft, id: QueryHintId, provider: ProviderId) {
  const result = hints.effective(id, provider)
  const source = result.source === 'hint' && queryHintCatalog[id].surface === 'statement' ? 'statement setting' : sources[result.source]
  return `${hintModeLabels[result.mode]} (${source})`
}

/** Shared by hint pages, provider overrides, Search and Modified. */
export function effectiveModeSummary(hints: QueryHintDraft, key: string, view: 'grouped' | 'results' = 'results') {
  const row = modes.get(key)
  if (!row?.id) return
  const { id, provider } = row
  if (provider && view === 'grouped') return effective(hints, id, provider)
  return (provider ? [provider] : providerIds).map(engine => `${providers[engine]} · ${effective(hints, id, engine)}`).join(' · ')
}

type Edit = (change: (hints: QueryHintDraft) => void) => void

export function hintGroupHeading(first: SettingKey) {
  const id = modes.get(first)?.id
  return id && queryHintCatalog[id].heading
}

export function HintActions({ first, onEdit }: { first: SettingKey, onEdit: Edit }) {
  const id = modes.get(first)?.id
  if (!id) return null
  const hint = queryHintCatalog[id]
  return <>
    <code className="options-hint-sample">{hint.sample}</code>
    <button type="button" className="ui-button options-hint-reset" data-control-variant="secondary" data-control-size="dense"
      aria-label={`Reset Hint for ${hint.label} including provider overrides`} title="Reset this hint and its provider overrides"
      onClick={() => onEdit(next => next.reset({ id }))}>Reset Hint</button>
  </>
}

/** Narrows a page with a group per hint to one of them. */
export function HintPicker({ groups, value, onChange }: { groups: readonly RowGroup[], value: string, onChange: (label: string) => void }) {
  return <div className="options-hint-selector options-hint-filter">
    <label htmlFor="options-hint-filter">Hint to Show</label>
    <select className="ui-field" id="options-hint-filter" value={value} onChange={event => onChange(event.target.value)}>
      <option value="all">All hints ({groups.length})</option>
      {groups.map(group => <option key={group.label} value={group.label}>{group.label}</option>)}
    </select>
  </div>
}

export function HintPresets({ hints, onEdit }: { hints: QueryHintDraft, onEdit: Edit }) {
  const [preset, setPreset] = useState<Preset>('quiet')
  const [provider, setProvider] = useState<ProviderId>()
  const [includeCustomized, setIncludeCustomized] = useState(false)
  const presetList = useRef<HTMLSelectElement>(null), use = useRef<HTMLButtonElement>(null), undo = useRef<HTMLButtonElement>(null)
  /** Each button is disabled once it has done its work, so the other one takes the focus. */
  const edit = (change: (next: QueryHintDraft) => void, then: typeof use) => { flushSync(() => onEdit(change)); focusFirst([then.current, presetList.current]) }
  const options = { provider, includeCustomized }
  const changes = hints.preview(preset, options)
  const after = hints.copy()
  after.applyPreset(preset, options)
  return <section className="options-group options-hint-presets" role="group" aria-label="Visibility presets">
    <div className="options-section-head">
      <h4 className="options-category">Visibility presets</h4>
      <p className="options-section-description">Preview changes here. Apply or OK saves the draft.</p>
    </div>
    <div className="options-hint-pickers">
      <label>Visibility Preset
        <select ref={presetList} className="ui-field" value={preset} onChange={event => setPreset(event.target.value as Preset)}>
          {available.map(key => <option key={key} value={key}>{presets[key]}</option>)}
        </select>
      </label>
      <label>Preset Target
        <select className="ui-field" value={provider ?? ''} onChange={event => setProvider(providerIds.find(id => event.target.value === id))}>
          <option value="">Per-hint settings</option>
          {providerIds.map(id => <option key={id} value={id}>{providers[id]} overrides</option>)}
        </select>
      </label>
    </div>
    <div className="options-hint-toolbar">
      <Switch id="hint-customized" checked={includeCustomized} onChange={setIncludeCustomized} />
      <label htmlFor="hint-customized">Include customized settings</label>
      <button ref={use} className="ui-button" type="button" data-control-variant="secondary" data-control-size="dense" disabled={!changes.length}
        onClick={() => edit(next => next.applyPreset(preset, options), undo)}>Use Preset</button>
      <button ref={undo} className="ui-button" type="button" data-control-variant="secondary" data-control-size="dense" disabled={!hints.canUndoPreset}
        onClick={() => edit(next => next.undoPreset(), use)}>Undo Preset</button>
    </div>
    <div className="options-hint-preview" aria-live="polite">
      {changes.length ? <table aria-label="Preset preview">
        <thead><tr><th>Hint</th><th>Draft change</th>{providerIds.map(id => <th key={id}>{providers[id]} after preset</th>)}</tr></thead>
        <tbody>{changes.map(change => {
          const id = modes.get(change.key)!.id!
          return <tr key={change.key}>
            <th scope="row">{queryHintCatalog[id].label}</th>
            <td>{hintModeLabels[change.from as HintMode]} to <strong>{hintModeLabels[change.to]}</strong></td>
            {providerIds.map(engine => <td key={engine}>{effective(after, id, engine)}</td>)}
          </tr>
        })}</tbody>
      </table> : <span>No visibility changes.{!includeCustomized && ' Saved customizations and unsaved edits are excluded.'}</span>}
    </div>
  </section>
}

export function OptionsConflict({ keys, onResolve }: { keys: readonly SettingKey[], onResolve: (keepDraft: boolean) => void }) {
  return <div className="options-error options-hint-conflict" role="alert">
    <div>
      <strong>Settings changed elsewhere. Your draft is still here.</strong>
      <ul>{keys.map(key => {
        const def = settingDef(key)
        return <li key={key}>{pageById(def.page)?.title} · {def.label}</li>
      })}</ul>
    </div>
    <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => onResolve(false)}>Use saved values</button>
    <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => onResolve(true)}>Keep my changes</button>
  </div>
}
