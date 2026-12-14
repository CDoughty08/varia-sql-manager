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

const STRICT_UTC_INPUT_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?(?:(?: ?(?:Z|z|UTC))|([+-])(\d{2}):?(\d{2}))?$/
const STRICT_ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/

function parseStrictUtcTimestamp(raw: string): number {
  if (/[\r\n'"\\]/.test(raw)) return Number.NaN
  const match = STRICT_UTC_INPUT_RE.exec(raw)
  if (!match) return Number.NaN
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = match[4] !== undefined ? Number(match[4]) : 0
  const minute = match[5] !== undefined ? Number(match[5]) : 0
  const second = match[6] !== undefined ? Number(match[6]) : 0
  const fracRaw = match[7] ?? ''
  const millis = fracRaw ? Number(fracRaw.slice(0, 3).padEnd(3, '0')) : 0
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return Number.NaN
  // Reject calendar rollovers such as 2026-02-31.
  const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis))
  if (
    utcCheck.getUTCFullYear() !== year
    || utcCheck.getUTCMonth() !== month - 1
    || utcCheck.getUTCDate() !== day
  ) {
    return Number.NaN
  }
  let offsetMs = 0
  if (match[8] !== undefined) {
    const sign = match[8] === '+' ? 1 : -1
    const offH = Number(match[9])
    const offM = Number(match[10])
    if (offH > 14 || offM > 59) return Number.NaN
    offsetMs = sign * (offH * 60 + offM) * 60 * 1000
  }
  return utcCheck.getTime() - offsetMs
}

function assertStrictIsoUtc(timestampIso: string): string {
  if (/[\r\n'"\\]/.test(timestampIso) || !STRICT_ISO_UTC_RE.test(timestampIso) || !Number.isFinite(parseStrictUtcTimestamp(timestampIso))) {
    throw new RangeError('Time travel SQL requires a valid ISO-8601 UTC timestamp.')
  }
  return timestampIso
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
    if (/[\r\n]/.test(input)) return { valid: false, error: 'Enter a valid UTC date and time (YYYY-MM-DD HH:MM:SS UTC).' }
    const trimmed = input.trim()
    if (!trimmed) return { valid: false, error: 'Enter a UTC timestamp.' }
    ms = parseStrictUtcTimestamp(trimmed)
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

/** Validates destination project/dataset/table names for Restore / Clone, rejecting self-clones when source is provided. */
export function validateCloneDestination(dest: BigQueryTableRef, source?: BigQueryTableRef): string | undefined {
  const proj = dest.project.trim()
  const ds = dest.dataset.trim()
  const tbl = dest.table.trim()
  if (!isBigQueryName('project', proj)) return 'Enter a valid destination Google Cloud project ID.'
  if (!isBigQueryName('dataset', ds)) return 'Enter a valid destination dataset name (letters, numbers, and underscores).'
  if (!isBigQueryName('table', tbl)) return 'Enter a valid destination table name.'
  if (
    source
    && proj.toLowerCase() === source.project.trim().toLowerCase()
    && ds === source.dataset.trim()
    && tbl === source.table.trim()
  ) {
    return 'Destination table must be different from the source table.'
  }
  return undefined
}

/** Builds a safe GoogleSQL Time Travel SELECT query. */
export function buildTimeTravelQuerySql(source: BigQueryTableRef, timestampIso: string, limit = 1000): string {
  const safeLimit = Math.max(1, Math.min(1_000_000, Math.floor(limit)))
  const safeTs = assertStrictIsoUtc(timestampIso)
  return [
    '-- Note: LIMIT does not reduce bytes billed in BigQuery; select specific columns to reduce scan cost.',
    'SELECT *',
    `FROM ${quoteBigQueryTablePath(source)}`,
    `  FOR SYSTEM_TIME AS OF TIMESTAMP '${safeTs}'`,
    `LIMIT ${safeLimit};`
  ].join('\n')
}

/** Builds a safe GoogleSQL Time Travel CREATE TABLE ... CLONE statement. */
export function buildTimeTravelCloneSql(source: BigQueryTableRef, destination: BigQueryTableRef, timestampIso: string): string {
  const safeTs = assertStrictIsoUtc(timestampIso)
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
