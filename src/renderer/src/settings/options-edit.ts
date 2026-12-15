import { settingDefs, type SettingKey, type SettingsValues } from '../../../shared/settings/catalog'
import { activeHintSettings, hintPrefix, type ActiveHintKey } from '../../../shared/settings/query-hints'
import type { SettingsExpected, SettingsPatch } from '../../../shared/settings/schema'
import { followValues, patchFrom, type OptionsDraft } from './options-form'
import { QueryHintDraft } from './query-hint-draft'

const isHintKey = (key: string): key is ActiveHintKey => key.startsWith(hintPrefix + '.') && Object.hasOwn(activeHintSettings.defaults, key)

/** All three Options views use this list. A reset can still reach dependent settings that are currently hidden. */
export function applicableOptions(hints: QueryHintDraft) {
  const shown = new Set(hints.visible().map(row => row.def.key))
  return settingDefs.filter(def => !isHintKey(def.key) || shown.has(def.key))
}

export interface OptionsEdit {
  readonly draft: OptionsDraft
  readonly hints: QueryHintDraft
  readonly base: SettingsValues
  readonly saved: SettingsValues
  readonly expected: SettingsExpected
  readonly mixed: boolean
}

/** Other Options still display session toggles. Hints, presets and all write guards use the last saved values. */
function baseValues(values: SettingsValues, saved: SettingsValues): SettingsValues {
  if (values === saved) return saved
  return { ...values, ...Object.fromEntries(activeHintSettings.definitions.map(({ key }) => [key, saved[key]])) }
}

export function startOptionsEdit(values: SettingsValues, saved: SettingsValues): OptionsEdit {
  const base = baseValues(values, saved)
  return { draft: base, hints: new QueryHintDraft(activeHintSettings, saved), base, saved, expected: {}, mixed: false }
}

// A conflict on a regular setting still needs explicit resolution after the last hint edit is reverted.
function trackMixed(edit: OptionsEdit): OptionsEdit {
  const mixed = Object.keys(edit.expected).length > 0 && (edit.mixed || edit.hints.hasEdits)
  return mixed === edit.mixed ? edit : { ...edit, mixed }
}

export function editHints(edit: OptionsEdit, change: (hints: QueryHintDraft) => void): OptionsEdit {
  const hints = edit.hints.copy()
  change(hints)
  return trackMixed({ ...edit, hints, draft: { ...edit.draft, ...hints.fields } })
}

function ordinaryGuards(edit: OptionsEdit, draft: OptionsDraft, base: SettingsValues): SettingsExpected {
  return Object.fromEntries((Object.keys(base) as SettingKey[]).filter(key => !isHintKey(key) && draft[key] !== base[key])
    .map(key => [key, edit.expected[key] ?? edit.saved[key]]))
}

export function editOptions(edit: OptionsEdit, update: (draft: OptionsDraft) => OptionsDraft): OptionsEdit {
  const draft = update(edit.draft)
  if (draft === edit.draft) return edit
  const changed = activeHintSettings.definitions.filter(({ key }) => edit.draft[key] !== draft[key])
  const next = { ...edit, draft, expected: ordinaryGuards(edit, draft, edit.base) }
  return changed.length ? editHints(next, hints => {
    for (const { key } of changed) hints.editField(key, draft[key])
  }) : trackMixed(next)
}

export function followOptions(edit: OptionsEdit, values: SettingsValues, saved: SettingsValues): OptionsEdit {
  if (edit.base === values && edit.saved === saved) return edit
  const base = baseValues(values, saved)
  const draft = followValues(edit.draft, edit.base, base)
  return editHints({ ...edit, base, saved, draft, expected: ordinaryGuards(edit, draft, base) }, hints => hints.reconcile(saved))
}

/** A mixed Apply remains a single write. Never add an untouched setting because a newer snapshot arrived. */
export function optionsWrite(edit: OptionsEdit, valid: SettingsValues): { patch: SettingsPatch, expected?: SettingsExpected } {
  const patch = patchFrom(edit.base, valid)
  const pending = edit.hints.pending()
  if (!pending) return edit.mixed ? { patch, expected: edit.expected } : { patch }
  return { patch: { ...patch, ...pending.patch }, expected: { ...edit.expected, ...pending.expected } }
}

/** Resolve only the reported keys, retaining guards for every other edit. A subsequent write is still guarded. */
export function resolveOptionsConflict(edit: OptionsEdit, keys: readonly SettingKey[], keepDraft: boolean): OptionsEdit {
  const draft = { ...edit.draft }
  const expected = { ...edit.expected }
  for (const key of keys) {
    if (isHintKey(key)) continue
    if (keepDraft && draft[key] !== edit.base[key]) Object.assign(expected, { [key]: edit.saved[key] })
    else { draft[key] = edit.base[key]; delete expected[key] }
  }
  return editHints({ ...edit, draft, expected }, hints => {
    for (const key of keys) if (isHintKey(key)) {
      hints.set(key, edit.saved[key])
      if (keepDraft) hints.editField(key, draft[key])
    }
  })
}
