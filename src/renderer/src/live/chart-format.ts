// The words and numbers a chart shows (ChartView): values with their units, nice scale maxima, times on the crosshair,
// and the sentence its accessible name carries. Pure, so the tests pin every string.
import type { LiveUnit } from '../../../shared/live/catalog'

const grouped = (value: number, digits: number) => value.toLocaleString('en-US', { maximumFractionDigits: digits })
/** Large numbers whole and grouped, small ones with one or two decimals: "1,234", "12.5", "0.25". */
export function formatNumber(value: number): string {
  const size = Math.abs(value)
  return grouped(value, size >= 100 ? 0 : size >= 1 ? 1 : 2)
}

const byteUnits = ['B/s', 'KB/s', 'MB/s', 'GB/s', 'TB/s']
/** Where a rate's number leaves the unit below: 1,024 of it. */
function byteUnit(bytes: number): number {
  let unit = 0
  while (Math.abs(bytes) >= 1024 ** (unit + 1) && unit < byteUnits.length - 1) unit++
  return unit
}
/** What follows a number in each unit; bytes a second say theirs by size (byteUnits). */
const unitSuffixes: Readonly<Record<Exclude<LiveUnit, 'bytesPerSecond'>, string>> = { percent: ' %', perSecond: '/s', ms: ' ms', msPerSecond: ' ms/s', seconds: ' s', count: '' }

/** A value as a chart labels it: "93 %", "1,234/s", "12 ms", "2,840 ms/s", "13.1 MB/s", "300 s", "84". Missing values say so. */
export function formatChartValue(value: number, unit: LiveUnit): string {
  if (!Number.isFinite(value)) return 'no value'
  // Bytes a second in powers of 1,024 (the status bar's megabytes).
  if (unit === 'bytesPerSecond') { const at = byteUnit(value); return `${formatNumber(value / 1024 ** at)} ${byteUnits[at]}` }
  return formatNumber(value) + unitSuffixes[unit]
}

/** The smallest of 1, 2, 4, 6, 8 times a power of ten at or above `value`, so a scale's top line and the one halfway both
 *  read as round numbers; 1 for nothing to show. */
export function niceCeiling(value: number): number {
  if (!(value > 0) || !Number.isFinite(value)) return 1
  const exponent = Math.floor(Math.log10(value))
  // Dividing by a whole power keeps 0.6 from becoming 0.6000000000000001.
  const scaled = (step: number) => exponent < 0 ? step / 10 ** -exponent : step * 10 ** exponent
  return scaled([1, 2, 4, 6, 8].find(step => scaled(step) >= value * (1 - 1e-12)) ?? 10)
}
/** A scale's top in its unit: bytes a second are round in the unit the axis says ("4 MB/s"), not in bytes. */
export function scaleCeiling(value: number, unit: LiveUnit): number {
  if (unit !== 'bytesPerSecond' || !(value > 0) || !Number.isFinite(value)) return niceCeiling(value)
  const at = byteUnit(value), size = 1024 ** at, top = niceCeiling(value / size)
  // 1,010 KB/s goes up to 1 MB/s rather than 2,000 KB/s.
  return top > 1000 && at < byteUnits.length - 1 ? size * 1024 : top * size
}
/** An axis's labels for its top, halfway and bottom values: one unit, and as many decimals as say all three exactly (at most
 *  three significant digits of the step between them), so no two read alike. */
export function axisLabels(min: number, max: number, unit: LiveUnit): readonly [top: string, middle: string, bottom: string] {
  const at = unit === 'bytesPerSecond' ? byteUnit(Math.max(Math.abs(min), Math.abs(max))) : 0, size = 1024 ** at
  const suffix = unit === 'bytesPerSecond' ? ` ${byteUnits[at]}` : unitSuffixes[unit]
  const values = [max / size, (min + max) / 2 / size, min / size] as const, step = values[0] - values[1]
  const most = step > 0 ? Math.min(20, Math.max(0, 2 - Math.floor(Math.log10(step)))) : 0
  let digits = 0
  while (digits < most && values.some(value => Math.abs(Number(value.toFixed(digits)) - value) > step * 1e-9)) digits++
  const [top, middle, bottom] = values.map(value => grouped(value, digits) + suffix)
  return [top, middle, bottom]
}

/** How long ago a sample was, as the crosshair says it: "now", "0:45 ago", "4:10 ago", "1:02:05 ago". */
export function formatAgo(ms: number): string {
  const seconds = Math.round(Math.max(0, ms) / 1000)
  if (seconds === 0) return 'now'
  const pad = (part: number) => String(part).padStart(2, '0')
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds / 60) % 60
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds % 60)} ago` : `${minutes}:${pad(seconds % 60)} ago`
}

/** A sample's local clock time: "22:41:07". */
export function formatClock(time: number): string {
  const date = new Date(time), pad = (part: number) => String(part).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** An elapsed duration from job start: "0s", "42s", "1m 05s", "1h 02m". Never formatted as wall-clock HH:MM:SS. */
export function formatElapsed(ms: number): string {
  const totalSec = Math.round(Math.max(0, ms) / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor(totalSec / 60) % 60
  const seconds = totalSec % 60
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  return seconds > 0 ? `${minutes}m ${String(seconds).padStart(2, '0')}s` : `${minutes}m`
}

/** A window's length in words: "45 seconds", "1 minute", "15 minutes", "1 hour", "1.5 hours". */
export function formatSpan(ms: number): string {
  const unit = (value: number, noun: string) => `${formatNumber(value)} ${noun}${value === 1 ? '' : 's'}`
  if (ms < 60_000) return unit(Math.round(ms / 1000), 'second')
  if (ms < 3_600_000) return unit(Math.round(ms / 6000) / 10, 'minute')
  return unit(Math.round(ms / 360_000) / 10, 'hour')
}

/** A short span for an axis: "45 s", "15 min", "1 h", "1.5 h". */
export function formatSpanShort(ms: number): string {
  if (ms < 60_000) return `${formatNumber(Math.round(ms / 1000))} s`
  if (ms < 3_600_000) return `${formatNumber(Math.round(ms / 6000) / 10)} min`
  return `${formatNumber(Math.round(ms / 360_000) / 10)} h`
}

export interface SeriesSummary { readonly label: string; readonly latest: number; readonly min: number; readonly max: number }
/** The chart's accessible name: "SQL Server CPU: 12 %, 3 % to 40 % over the last 5 minutes", one clause per series. A
 *  window that does not end now (a fixed one, or a live one whose newest sample is stale) is named by its clock times:
 *  "… from 13:05:00 to 13:10:00". */
export function chartLabel(title: string, unit: LiveUnit, window: { readonly spanMs: number } | { readonly elapsedMs: number } | { readonly from: number; readonly to: number }, series: readonly SeriesSummary[], formatTime = formatClock): string {
  const known = series.filter(entry => Number.isFinite(entry.min))
  if (!known.length) return `${title}: no data yet`
  const over = 'elapsedMs' in window
    ? ` over ${formatElapsed(window.elapsedMs)} elapsed`
    : 'spanMs' in window
      ? ` over the last ${formatSpan(window.spanMs)}`
      : ` from ${formatTime(window.from)} to ${formatTime(window.to)}`
  const clause = (entry: SeriesSummary) => {
    const now = Number.isFinite(entry.latest) ? formatChartValue(entry.latest, unit) : 'no current value'
    const range = entry.min === entry.max ? `steady at ${formatChartValue(entry.min, unit)}` : `${formatChartValue(entry.min, unit)} to ${formatChartValue(entry.max, unit)}`
    return `${series.length > 1 ? entry.label + ' ' : ''}${now}, ${range}`
  }
  return `${title}: ${known.map(clause).join('; ')}${over}`
}
