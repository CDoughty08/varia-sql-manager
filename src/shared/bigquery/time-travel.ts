// BigQuery Time Travel (`FOR SYSTEM_TIME AS OF`) helper (docs/bigquery.md): validates UTC timestamps within BigQuery's
// time-travel window (up to 7 days / dataset max_time_travel_hours) and generates safely quoted GoogleSQL SELECT or
// CREATE TABLE ... CLONE statements using BqNames-compatible backtick quoting (`quoteBigQuery`). No React here.
import { isBigQueryName, quoteBigQuery } from './names'

export interface BigQueryTableRef {
  readonly project: string
  readonly dataset: string
  readonly table: string
}

export type TimeTravelMode = 'query' | 'clone'
export type TimeTravelPresetId = '15m' | '1h' | '24h' | 'custom'

export interface TimeTravelPreset {
  readonly id: Exclude<TimeTravelPresetId, 'custom'>
  readonly label: string
  readonly minutes: number
}

export const timeTravelPresets: readonly TimeTravelPreset[] = [
  { id: '15m', label: '15 min ago', minutes: 15 },
  { id: '1h', label: '1 hr ago', minutes: 60 },
  { id: '24h', label: '24 hr ago', minutes: 24 * 60 }
] as const

/** BigQuery default time travel window is 7 days (168 hours), configurable per dataset between 48 and 168 hours. */
export const defaultTimeTravelWindowHours = 168
export const minTimeTravelWindowHours = 48
export const maxTimeTravelWindowHours = 168

export function clampTimeTravelWindowHours(hours?: number): number {
  if (hours === undefined || !Number.isFinite(hours)) return defaultTimeTravelWindowHours
  return Math.max(minTimeTravelWindowHours, Math.min(maxTimeTravelWindowHours, Math.round(hours)))
}

export interface TimeTravelValidation {
  readonly valid: boolean
  readonly timestampIso?: string
  readonly error?: string
}

/** Validates a UTC timestamp string or epoch ms against BigQuery's time-travel window [now - windowHours, now]. */
export function validateTimeTravelTimestamp(
  input: string | number,
  nowMs: number = Date.now(),
  windowHours: number = defaultTimeTravelWindowHours
): TimeTravelValidation {
  const clampedHours = clampTimeTravelWindowHours(windowHours)
  let ms: number
  if (typeof input === 'number') {
    ms = input
  } else {
    const trimmed = input.trim()
    if (!trimmed) return { valid: false, error: 'Enter a UTC timestamp.' }
    // Accept ISO strings or 'YYYY-MM-DD HH:mm:ss' treated as UTC when no offset is given.
    const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed) ? trimmed : `${trimmed.replace(' ', 'T')}Z`
    ms = Date.parse(normalized)
  }
  if (!Number.isFinite(ms)) return { valid: false, error: 'Enter a valid UTC date and time (YYYY-MM-DD HH:MM:SS UTC).' }
  if (ms > nowMs) return { valid: false, error: 'Timestamp cannot be in the future.' }
  const oldestMs = nowMs - clampedHours * 60 * 60 * 1000
  if (ms < oldestMs) {
    const days = (clampedHours / 24).toFixed(clampedHours % 24 === 0 ? 0 : 1)
    return { valid: false, error: `Timestamp is older than BigQuery's ${days}-day (${clampedHours} hr) time-travel window.` }
  }
  return { valid: true, timestampIso: new Date(ms).toISOString() }
}

/** Quotes each segment of `project`.`dataset`.`table` individually so backticks/backslashes/spaces cannot inject SQL. */
export function quoteBigQueryTablePath(ref: BigQueryTableRef): string {
  return `${quoteBigQuery(ref.project)}.${quoteBigQuery(ref.dataset)}.${quoteBigQuery(ref.table)}`
}

/** Validates destination project/dataset/table names for Restore / Clone. */
export function validateCloneDestination(dest: BigQueryTableRef): string | undefined {
  if (!isBigQueryName('project', dest.project.trim())) return 'Enter a valid destination Google Cloud project ID.'
  if (!isBigQueryName('dataset', dest.dataset.trim())) return 'Enter a valid destination dataset name (letters, numbers, and underscores).'
  if (!isBigQueryName('table', dest.table.trim())) return 'Enter a valid destination table name.'
  return undefined
}

/** Builds a safe GoogleSQL Time Travel SELECT query. */
export function buildTimeTravelQuerySql(source: BigQueryTableRef, timestampIso: string, limit = 1000): string {
  const safeLimit = Math.max(1, Math.min(1_000_000, Math.floor(limit)))
  const safeTs = timestampIso.replace(/['\\]/g, '')
  return [
    'SELECT *',
    `FROM ${quoteBigQueryTablePath(source)}`,
    `  FOR SYSTEM_TIME AS OF TIMESTAMP '${safeTs}'`,
    `LIMIT ${safeLimit};`
  ].join('\n')
}

/** Builds a safe GoogleSQL Time Travel CREATE TABLE ... CLONE statement. */
export function buildTimeTravelCloneSql(source: BigQueryTableRef, destination: BigQueryTableRef, timestampIso: string): string {
  const safeTs = timestampIso.replace(/['\\]/g, '')
  return [
    `CREATE TABLE ${quoteBigQueryTablePath(destination)}`,
    `CLONE ${quoteBigQueryTablePath(source)}`,
    `  FOR SYSTEM_TIME AS OF TIMESTAMP '${safeTs}';`
  ].join('\n')
}

/** Formats epoch ms as an editable UTC string (`YYYY-MM-DD HH:MM:SS`). */
export function formatUtcInput(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
}
