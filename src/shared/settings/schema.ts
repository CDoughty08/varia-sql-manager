// The zod schemas of settings, built from the definitions: main validates every update and the file, and the renderer
// every state it receives.
import { z } from 'zod'
import { defaultSettings, settingDefs, settingKeyPattern, settingsLimits, settingTitle, type SettingKey, type SettingsValues, type SettingValue } from './catalog'
import type { SettingDef } from './types'
import { bypassWithinLimits, normalizeProxyServer } from '../network'
import { inspectCustomEnvironmentRules } from '../safety/guardrails'

/** Text settings hold one line: no control characters. */
const controlCharacters = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
export const valueSchema = (def: SettingDef) => def.type === 'boolean' ? z.boolean()
  : def.type === 'integer' ? z.number().int().min(def.min).max(def.max)
    : def.type === 'text' ? z.string().max(def.maxLength).refine(value => !controlCharacters.test(value) && (!def.pattern || new RegExp('^(?:' + def.pattern + ')$', 'u').test(value))
      && (def.format !== 'proxyServer' || value.trim() === '' || normalizeProxyServer(value) !== undefined)
      && (def.format !== 'proxyBypass' || bypassWithinLimits(value))
      && (def.format !== 'environmentRules' || (value.length <= def.maxLength && !inspectCustomEnvironmentRules(value).problem)))
      : z.enum(def.values.map(item => item.value) as [string, ...string[]])

/** Every setting, and nothing else. */
export const settingsValuesSchema = z.object(Object.fromEntries(settingDefs.map(def => [def.key, valueSchema(def)]))).strict() as unknown as z.ZodType<SettingsValues>
/** Changed settings; `null` resets one to its default. */
export type SettingsPatch = { readonly [K in SettingKey]?: SettingValue<K> | null }
export const settingsPatchSchema = z.object(Object.fromEntries(settingDefs.map(def => [def.key, valueSchema(def).nullable()]))).partial().strict()
  .refine(patch => Object.keys(patch).length > 0, 'Change at least one setting.')
  .refine(patch => !Object.values(patch).includes(undefined), 'A setting needs a value or a reset.') as unknown as z.ZodType<SettingsPatch>
/** Concrete saved values for every patched key, including the default for a key with no override. */
export type SettingsExpected = Partial<SettingsValues>
export const guardedSettingsPatchSchema = z.strictObject({
  patch: settingsPatchSchema,
  expected: settingsPatchSchema.refine(values => !Object.values(values).includes(null), 'Expected settings must be saved values.') as z.ZodType<SettingsExpected>
}).refine(({ patch, expected }) => Object.keys(patch).length === Object.keys(expected).length
  && Object.keys(patch).every(key => Object.hasOwn(expected, key)), 'Provide the saved value for each changed setting and no others.')

/** The IPC reply names all conflicting keys without disclosing either value. */
export interface SettingsConflict { readonly ok: false; readonly code: 'STALE'; readonly error: string; readonly conflicts: readonly SettingKey[] }
export class SettingsConflictError extends Error {
  constructor(readonly keys: readonly SettingKey[]) {
    const labels = keys.slice(0, settingsLimits.warningLabels).map(settingTitle)
    const more = keys.length > labels.length ? ` and ${keys.length - labels.length} more` : ''
    super(`Settings changed elsewhere (${labels.join(', ')}${more}). Review your changes before saving again.`)
  }
  get response(): SettingsConflict { return { ok: false, code: 'STALE', error: this.message, conflicts: this.keys } }
}
/** A load or a change event can report a file that was reset or salvaged. */
export interface SettingsState { readonly revision: number; readonly values: SettingsValues; readonly warning?: string }
export type SettingsLoad = SettingsState
export const settingsStateSchema = z.object({ revision: z.number().int().min(0), values: settingsValuesSchema, warning: z.string().max(2048).optional() }).strict() as unknown as z.ZodType<SettingsState>

/** A value a newer version stored under a key this one does not know: kept verbatim so a downgrade never deletes it. */
export type UnknownSettingValue = boolean | number | string
/** What `<userData>/WorkbenchProfile-v2/settings.json` holds: saved overrides and unknown keys, sorted by key. */
export interface StoredSettings { readonly version: 1; readonly values: Readonly<Record<string, unknown>> }
export interface ParsedSettings {
  readonly overrides: Partial<Record<SettingKey, unknown>>
  readonly unknown: Readonly<Record<string, UnknownSettingValue>>
  /** Unsupported saved values. Custom environment rules retain unaffected tags. Other settings take their defaults. */
  readonly invalidKeys: readonly SettingKey[]
}

/**
 * Settings an earlier version stored under one key that is now split or renamed. A stored old value carries to each new
 * key the file does not set itself, so the user's choice keeps working, and the old key is dropped (the next write
 * leaves it out). Keep an entry for as long as files from before the rename may exist.
 */
export const renamedSettings: Readonly<Record<string, readonly SettingKey[]>> = {
  'queryResults.grid.includeColumnHeaders': ['queryResults.grid.copyColumnHeaders', 'queryResults.grid.saveColumnHeaders']
}
/**
 * Settings whose minimum was raised: a stored integer in the old valid range `[previousMin, def.min - 1]` is clamped
 * up to `def.min` before validation rather than treated as invalid and salvaged. Values outside that range (0,
 * negatives, fractions, non-numbers, values above max) still go through the invalid-value salvage path.
 */
export const clampedSettings: Readonly<Partial<Record<SettingKey, { readonly previousMin: number }>>> = {
  'objectExplorer.search.memoryLimitMiB': { previousMin: 64 }
}
const defsByKey = new Map<string, SettingDef>(settingDefs.map(def => [def.key, def]))

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
const keepUnknown = (key: string, value: unknown): value is UnknownSettingValue => key.length <= settingsLimits.keyChars && settingKeyPattern.test(key)
  && (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= settingsLimits.unknownStringChars))

/**
 * The settings in a stored file, or undefined when its top level is not `{ version: 1, values: {...} }`. Only own
 * properties are read, so `__proto__` is just an unknown key. Redundant defaults are normally dropped, and renamed
 * keys carry to their new ones (`renamedSettings`).
 */
export function parseStoredSettings(value: unknown): ParsedSettings | undefined {
  if (!isPlainObject(value) || value.version !== 1 || !isPlainObject(value.values) || Object.keys(value).some(key => key !== 'version' && key !== 'values')) return undefined
  const source = value.values, overrides: Partial<Record<SettingKey, unknown>> = {}, unknown: Record<string, UnknownSettingValue> = {}, invalidKeys: SettingKey[] = []
  for (const def of settingDefs) {
    const key = def.key as SettingKey
    if (!Object.hasOwn(source, key)) continue
    let raw = source[key]
    const clamp = clampedSettings[key]
    if (clamp && def.type === 'integer' && typeof raw === 'number' && Number.isInteger(raw) && raw >= clamp.previousMin && raw < def.min) raw = def.min
    const parsed = valueSchema(def).safeParse(raw)
    if (!parsed.success) {
      invalidKeys.push(key)
      // Older versions saved malformed rules. Keep the other tags' protections when repairing the file.
      if (def.type === 'text' && def.format === 'environmentRules' && typeof raw === 'string'
        && raw.length <= def.maxLength && !controlCharacters.test(raw)) {
        const retained = [...inspectCustomEnvironmentRules(raw).entries.values()].join(';')
        if (retained) overrides[key] = retained
      }
    }
    // A saved 2 px tab indicator was an explicit override before the default changed. Keep it on unrelated saves.
    else if (parsed.data !== defaultSettings[key] || key === 'textEditor.editorTab.indicatorThicknessPx') overrides[key] = parsed.data
  }
  for (const [old, keys] of Object.entries(renamedSettings)) {
    if (!Object.hasOwn(source, old)) continue
    for (const key of keys) {
      const def = defsByKey.get(key)
      if (!def || Object.hasOwn(source, key)) continue
      // An old value the new key cannot hold is dropped, as an unsupported one would be, without a salvage.
      const parsed = valueSchema(def).safeParse(source[old])
      if (parsed.success && parsed.data !== defaultSettings[key]) overrides[key] = parsed.data
    }
  }
  let kept = 0
  for (const key of Object.keys(source)) {
    if (Object.hasOwn(defaultSettings, key) || Object.hasOwn(renamedSettings, key) || kept >= settingsLimits.unknownKeys) continue
    const item = source[key]
    // defineProperty, so a stored `__proto__` becomes an own key instead of the object's prototype.
    if (keepUnknown(key, item)) { Object.defineProperty(unknown, key, { value: item, enumerable: true, writable: true, configurable: true }); kept++ }
  }
  return { overrides, unknown, invalidKeys }
}

/** The complete values: defaults with `overrides` applied. */
export const withDefaults = (overrides: Partial<Record<SettingKey, unknown>>): SettingsValues => ({ ...defaultSettings, ...overrides }) as SettingsValues

/** The file for `overrides` and `unknown`: keys sorted, so the file diffs cleanly. */
export function storedSettings(overrides: Partial<Record<SettingKey, unknown>>, unknown: Readonly<Record<string, UnknownSettingValue>> = {}): StoredSettings {
  const values: Record<string, unknown> = {}
  const entries = [...Object.entries(overrides), ...Object.entries(unknown)].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  for (const [key, item] of entries) Object.defineProperty(values, key, { value: item, enumerable: true, writable: true, configurable: true })
  return { version: 1, values }
}
