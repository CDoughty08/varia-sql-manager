import type { ProviderId } from '../../../shared/providers'
import { queryHintCatalog, type QueryHintId } from '../../../shared/query-hints/catalog'
import { resolveHintMode } from '../../../shared/query-hints/visibility'
import { hintModeKey, type ActiveHintKey, type HintKey, type HintMode, type HintOverrides, type HintRow, type HintValues } from '../../../shared/settings/query-hints'
import { valueSchema } from '../../../shared/settings/schema'
import { normalizeQuery, settingMatches } from './search'

export type Preset = 'quiet' | 'all' | NonNullable<(typeof queryHintCatalog)[QueryHintId]['topic']>
type Value = HintValues[HintKey]
type Change = { readonly before: Value, readonly value: Value }
type HintPatch = { readonly [K in HintKey]?: HintValues[K] | null }
type Filter = { id?: QueryHintId, provider?: ProviderId, page?: string, key?: HintKey }
export type PresetOptions = { provider?: ProviderId, includeCustomized?: boolean }
type Catalog = { readonly rows: readonly HintRow[], readonly defaults: HintOverrides }

function applies(row: HintRow, filter: Filter) {
  return (!filter.id || row.id === filter.id) && (!filter.provider || row.provider === filter.provider)
    && (!filter.page || row.def.page === filter.page) && (!filter.key || row.def.key === filter.key)
}

/** Same applicability in Options, Search and Modified. Leave disabled hints configurable while the master is off. */
export function hiddenHintPrerequisite(key: string, values: HintOverrides): ActiveHintKey | undefined {
  switch (key) {
    case 'textEditor.queryHints.typingPause': return values['textEditor.queryHints.appearance.hideEditing'] === false ? 'textEditor.queryHints.appearance.hideEditing' : undefined
    case 'textEditor.queryHints.appearance.maxGap': return (values['textEditor.queryHints.appearance.align'] ?? 'off') === 'off' ? 'textEditor.queryHints.appearance.align' : undefined
    case 'textEditor.queryHints.describeSchema.inline': return values['textEditor.queryHints.describedSchema'] ? undefined : 'textEditor.queryHints.describedSchema'
    case 'textEditor.queryHints.ordinal.maxLength': return values['textEditor.queryHints.ordinal.expression'] === 'expression' ? undefined : 'textEditor.queryHints.ordinal.expression'
  }
}

function applicable(row: HintRow, values: HintOverrides) {
  return !hiddenHintPrerequisite(row.def.key, values)
}

export class QueryHintDraft {
  private readonly unfinished = new Map<HintKey, { before: Value, value: string | number }>()
  private readonly rows = new Map<HintKey, HintRow>()
  private saved: HintOverrides
  private readonly edits = new Map<HintKey, Change>()
  private previous?: Map<HintKey, Change | undefined>

  constructor(private readonly catalog: Catalog, stored: HintOverrides) {
    for (const row of catalog.rows) this.rows.set(row.def.key as HintKey, row)
    this.saved = this.snapshot(stored)
  }

  private snapshot(stored: HintOverrides): HintOverrides {
    return Object.fromEntries([...this.rows.keys()].map(key => [key, stored[key] ?? this.catalog.defaults[key]]))
  }

  get values(): HintOverrides {
    return { ...this.saved, ...Object.fromEntries([...this.edits].map(([key, entry]) => [key, entry.value])) }
  }

  /** Numbers and hex colors can be incomplete while typing. Only validated values reach previews and patches. */
  get fields() {
    return { ...this.values, ...Object.fromEntries([...this.unfinished].map(([key, entry]) => [key, entry.value])) }
  }

  copy() {
    const draft = new QueryHintDraft(this.catalog, this.saved)
    for (const [key, change] of this.edits) draft.edits.set(key, change)
    for (const [key, field] of this.unfinished) draft.unfinished.set(key, field)
    draft.previous = this.previous && new Map(this.previous)
    return draft
  }

  get hasEdits() { return this.edits.size > 0 || this.unfinished.size > 0 }

  get canUndoPreset() { return !!this.previous }

  clearPresetUndo() { this.previous = undefined }

  visible(filter: Filter & { search?: string, modified?: boolean } = {}) {
    const values = this.values
    const search = normalizeQuery(filter.search ?? '')
    return [...this.rows].filter(([key, row]) => applies(row, filter) && applicable(row, values)
      && (!filter.modified || this.edits.has(key) || this.unfinished.has(key))
      && (!search || settingMatches(row.def, search))).map(([, row]) => row)
  }

  effective(id: QueryHintId, provider: ProviderId) {
    return resolveHintMode(this.values, id, { provider })
  }

  /** A concurrent push advances untouched rows only. Preserve the first touched base for the guarded save. */
  reconcile(stored: HintOverrides) {
    this.saved = this.snapshot(stored)
    for (const [key, edit] of this.edits) if (this.saved[key] === edit.value) this.edits.delete(key)
    this.discardHiddenText()
  }

  private discardHiddenText() {
    if (!this.unfinished.size) return
    const values = this.values
    for (const key of this.unfinished.keys()) if (!applicable(this.rows.get(key)!, values)) this.unfinished.delete(key)
  }

  get conflicts() {
    return [...this.edits].filter(([key, edit]) => this.saved[key] !== edit.before).map(([key]) => key)
  }

  private put(key: HintKey, value: Value) {
    const row = this.rows.get(key)
    if (!row || !valueSchema(row.def).safeParse(value).success) throw new Error('Invalid query hint preference.')
    if (value === this.saved[key]) this.edits.delete(key)
    else this.edits.set(key, { value, before: this.unfinished.get(key)?.before ?? this.edits.get(key)?.before ?? this.saved[key]! })
    this.unfinished.delete(key)
  }

  editField(key: HintKey, value: string | number | boolean) {
    const row = this.rows.get(key)
    if ((row?.def.type === 'integer' || row?.def.type === 'text') && typeof value !== 'boolean' && !valueSchema(row.def).safeParse(value).success) {
      this.unfinished.set(key, { value, before: this.unfinished.get(key)?.before ?? this.edits.get(key)?.before ?? this.saved[key]! })
      this.forgetPresetKey(key)
      return
    }
    this.set(key, value as Value)
  }

  set<K extends HintKey>(key: K, value: HintValues[K]) {
    this.put(key, value)
    this.discardHiddenText()
    this.forgetPresetKey(key)
  }

  reset(filter: Filter) {
    for (const [key, row] of this.rows) if (applies(row, filter)) {
      this.put(key, this.catalog.defaults[key]!)
      this.forgetPresetKey(key)
    }
    this.discardHiddenText()
  }

  private forgetPresetKey(key: HintKey) {
    if (this.previous?.delete(key) && !this.previous.size) this.previous = undefined
  }

  preview(preset: Preset, options: PresetOptions = {}) {
    const values = this.values
    const changes: { key: HintKey, from: Value, to: HintMode }[] = []
    for (const [key, row] of this.rows) {
      if (!row.id || row.provider !== options.provider || key !== hintModeKey(row.id, row.provider)) continue
      if (!options.includeCustomized && (this.saved[key] !== row.def.default || this.edits.has(key))) continue
      const to = preset === 'all' ? 'always' : queryHintCatalog[row.id].topic === preset ? 'statement' : 'onDemand'
      if (values[key] !== to) changes.push({ key, from: values[key]!, to })
    }
    return changes
  }

  applyPreset(preset: Preset, options: PresetOptions = {}) {
    const changes = this.preview(preset, options)
    if (changes.length) this.previous = new Map(changes.map(({ key }) => [key, this.edits.get(key)]))
    for (const change of changes) this.put(change.key, change.to)
  }

  undoPreset() {
    if (!this.previous) return
    for (const [key, edit] of this.previous) {
      if (edit && edit.value !== this.saved[key]) this.edits.set(key, edit)
      else this.edits.delete(key)
    }
    this.previous = undefined
  }

  /** Return one settings write. Keep the draft until main accepts it. */
  pending(): { patch: HintPatch, expected: HintOverrides } | undefined {
    if (this.unfinished.size) throw new Error('Complete the query hint fields before saving.')
    if (!this.edits.size) return undefined
    const patch: Partial<Record<HintKey, Value | null>> = {}
    const expected: Partial<Record<HintKey, Value>> = {}
    for (const [key, { before, value }] of this.edits) {
      patch[key] = value === this.catalog.defaults[key] ? null : value
      expected[key] = before
    }
    return { patch: patch as HintPatch, expected: expected as HintOverrides }
  }

  cancel() {
    this.unfinished.clear()
    this.edits.clear()
    this.previous = undefined
  }
}
