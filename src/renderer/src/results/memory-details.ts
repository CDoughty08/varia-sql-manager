import type { IndexMemoryDetail, IndexStoreMode, IndexStoreStatus, ResultMemoryBaseline, ResultMemoryDetail, ResultMemoryEntry } from '../../../shared/contracts'
import { formatBytes, formatCount } from './status'
import { numberedName } from './ResultsService'

const GiB = 1073741824, MiB = 1048576
export type BytesFormat = (value: number) => string
/** Bytes as the Memory panel shows them, in one unit for everything in a row or section, chosen by its largest figure
 *  (`scale`): gigabytes with two decimals from 1 GB ("2.31 GB / 8.00 GB", "0.21 GB"), whole megabytes below it ("92 MB
 *  / 512 MB"), so figures side by side read alike. */
export function panelBytes(scale: number): BytesFormat {
  if (scale >= GiB) return value => value <= 0 ? '0.00 GB' : value < GiB / 200 ? '<0.01 GB' : `${(value / GiB).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} GB`
  return value => value <= 0 ? '0 MB' : value < MiB ? '<1 MB' : `${formatCount(Math.round(value / MiB))} MB`
}
const dash = '—'
const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`
/** A whole percentage, rounded; never 100 while some part is missing, nor 0 while there is some. */
const percent = (part: number, whole: number) => {
  const value = whole > 0 ? 100 * part / whole : 0
  if (value > 0 && value < 1) return '<1'
  return formatCount(part < whole ? Math.min(99, Math.round(value)) : Math.min(100, Math.round(value)))
}
/** "2.1 GB" as its number and unit, for a tile's large figure. */
const split = (text: string) => { const at = text.lastIndexOf(' '); return { value: text.slice(0, at), unit: text.slice(at + 1) } }
/** A rate in bytes a second from bytes and microseconds; a dash until something was timed. */
function speed(bytes: number, microseconds: number): string {
  if (bytes <= 0 || microseconds <= 0) return dash
  const perSecond = bytes * 1e6 / microseconds, mb = perSecond / 1048576
  return mb < 1000 ? `${formatCount(mb)} MB/s` : `${(perSecond / 1073741824).toLocaleString('en-US', { maximumFractionDigits: 1 })} GB/s`
}
function duration(microseconds: number): string {
  if (microseconds <= 0) return dash
  const ms = microseconds / 1000
  if (ms < 1) return `${ms.toLocaleString('en-US', { maximumFractionDigits: 2 })} ms`
  // From a tenth of a second up, seconds read more easily than three-digit milliseconds ("0.38 s", as the mock has it).
  return ms < 100 ? `${formatCount(ms)} ms` : `${(ms / 1000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} s`
}

export interface Tile { readonly label: string; readonly value: string; readonly unit?: string; readonly note: string; readonly tone?: 'saved' }
export interface Segment { readonly part: 'raw' | 'packed' | 'cache' | 'window' | 'returned' | 'records' | 'names' | 'definitions' | 'stubs' | 'listings' | 'leased' | 'reading'; readonly label: string; readonly bytes: number; readonly share: number }
export interface Bar { readonly label: string; readonly total: number; readonly segments: readonly Segment[] }
/** A result's name in Biggest results in its two parts: its query tab's, which gives way first, and the Results part. */
export interface ResultLabel { readonly tab?: string; readonly result: string }
/** Owning tab and entry key for a Biggest results row that can be released directly from the Memory popover. */
export interface ResultTarget { readonly tabId: string; readonly entryKey: string; readonly running: boolean }
export interface BiggestRow { readonly resultId: number; readonly name: string; readonly label: ResultLabel; readonly logical: string; readonly stored: string; readonly state: ResultMemoryEntry['state']; readonly stateLabel: string; readonly logicalShare: number; readonly storedShare: number }
export interface BaselineRow { readonly resultId: number; readonly label: string; readonly rows: string; readonly logical: string; readonly stored: string; readonly state: ResultMemoryBaseline['state']; readonly stateLabel: string; readonly createdAt: number; readonly createdLabel: string }
export interface Counter { readonly label: string; readonly value: string }
export interface NerdMetricsModel {
  /** Whether any page is compressed: the ring's second tone, the packed chip and the ratio only show then. */
  readonly compressed: boolean
  readonly codecOn: boolean
  /** Rows as read, what holds them now (stored pages and the decompressed cache), and what compression gave back. */
  readonly logicalBytes: number; readonly memoryBytes: number; readonly givenBack: number
  readonly tiles: readonly Tile[]
  readonly bars: readonly Bar[]
  readonly legend: readonly Segment[]
  readonly biggest: readonly BiggestRow[]
  /** Dedicated pinned baselines list (bounded at 8), independent of `biggest` so small baselines always appear. */
  readonly baselines: readonly BaselineRow[]
  /** Summary of pinned baseline count & budget usage (e.g. "2 / 8 · 12 MB / 128 MB"). */
  readonly baselineUsage?: string
  /** What the Biggest results list says when it lists none: windowed results hold blocks, not rows in pages. */
  readonly biggestEmpty: string
  readonly counters: readonly Counter[]
  readonly heap: string
  /** The unit the section's byte figures share. */
  readonly bytes: BytesFormat
  /** The footer's light line, with the part the panel stresses. */
  readonly cozy: { readonly lead: string; readonly accent?: string }
}

const stateLabels: Readonly<Record<ResultMemoryEntry['state'], string>> = { raw: 'Raw', partial: 'Partly packed', packed: 'Packed', unpacking: 'Unpacking' }
const partLabels: Readonly<Record<Segment['part'], string>> = {
  raw: 'Raw pages', packed: 'Packed pages', cache: 'Unpacked cache', window: 'Window cache', returned: 'Given back',
  records: 'Records', names: 'Names', definitions: 'Definitions', stubs: 'Stubs', listings: 'Hot listings', leased: 'Leased evicted', reading: 'Being read'
}

/** Whether any page is compressed: what the ring's second tone, the packed chip, the ratio and the trend wait for. */
export const anyCompressed = (detail: ResultMemoryDetail | undefined): boolean => !!detail && detail.compressedBytes > 0 && detail.packedLogicalBytes > 0

/** The Nerd metrics section from a results.memory event's detail. Nothing is invented: a figure compression has not
 *  produced yet shows a dash, and the parts that only compression fills are left out until a page is packed. */
export function nerdMetrics(detail: ResultMemoryDetail, name: (entry: ResultMemoryEntry) => ResultLabel): NerdMetricsModel {
  const { logicalBytes: logical, storedBytes: stored, compressedBytes: compressed, packedLogicalBytes: packedLogical, cacheBytes: cache, codec, heap } = detail
  const isCompressed = anyCompressed(detail)
  const codecOn = codec.name !== undefined
  // Windowed BigQuery results' block caches hold rows read from BigQuery, apart from the rows as read.
  const window = detail.windowCacheBytes ?? 0
  const memory = stored + cache + window
  const givenBack = Math.max(0, logical - stored - cache)
  const rawBytes = Math.max(0, stored - compressed)
  const ratio = isCompressed ? packedLogical / compressed : 0
  const codecNote = codecOn ? `${codec.name}${codec.level === undefined ? '' : ` · level ${codec.level}`}` : 'Compression off'
  // One unit for the whole section, the managed heap included.
  const bytes = panelBytes(Math.max(logical, memory, heap.committedBytes))
  const saved = split(bytes(givenBack))
  const tiles: Tile[] = [
    { label: 'Compressed', ...logical > 0 ? { value: percent(packedLogical, logical), unit: '%' } : { value: dash }, note: 'of rows, by size' },
    { label: 'Ratio', ...isCompressed ? { value: ratio.toFixed(2), unit: '×' } : { value: dash }, note: codecNote },
    { label: 'Saved', value: saved.value, unit: saved.unit, note: logical > 0 ? `${percent(givenBack, logical)}% of ${bytes(logical)}` : window > 0 ? 'Only windowed results\' blocks held' : 'No rows held', ...givenBack > 0 ? { tone: 'saved' as const } : {} }
  ]
  // Both bars share one scale, so the lower one's shortfall is what compression gave back; the window cache adds to the
  // rows as read, so the lower bar (its parts plus what was given back) never overflows it.
  const scale = Math.max(logical + window, memory, 1)
  const segment = (part: Segment['part'], bytes: number): Segment => ({ part, label: partLabels[part], bytes, share: bytes / scale })
  const asRead = [segment('raw', Math.max(0, logical - packedLogical)), segment('packed', packedLogical)].filter(part => part.bytes > 0)
  const now = [segment('raw', rawBytes), segment('packed', compressed), segment('cache', cache), segment('window', window), segment('returned', givenBack)].filter(part => part.bytes > 0)
  const legend = [segment('raw', rawBytes), ...[segment('packed', compressed), segment('cache', cache), segment('window', window), segment('returned', givenBack)].filter(part => part.bytes > 0)]
  const baselineMap = new Map((detail.baselines ?? []).map(item => [item.resultId, item.label]))
  const widest = Math.max(1, ...detail.largest.map(entry => entry.logicalBytes))
  const biggest = detail.largest.map(entry => {
    const resolved = entry.baseline && baselineMap.has(entry.resultId) ? { tab: 'Baseline', result: baselineMap.get(entry.resultId)! } : name(entry)
    return {
      resultId: entry.resultId, label: resolved, name: labelText(resolved), logical: bytes(entry.logicalBytes), stored: bytes(entry.storedBytes), state: entry.state,
      stateLabel: entry.state === 'unpacking' && entry.progress !== undefined ? `Unpacking ${entry.progress}%` : stateLabels[entry.state],
      logicalShare: entry.logicalBytes / widest, storedShare: Math.min(entry.storedBytes, entry.logicalBytes) / widest
    }
  })
  const baselines: BaselineRow[] = (detail.baselines ?? []).map(item => ({
    resultId: item.resultId,
    label: item.label,
    rows: plural(item.rows, 'row', 'rows'),
    logical: formatBytes(item.logicalBytes),
    stored: formatBytes(item.storedBytes),
    state: item.state,
    stateLabel: stateLabels[item.state],
    createdAt: item.createdAt,
    createdLabel: formatBaselineTime(item.createdAt)
  }))
  const baselineUsage = baselines.length > 0
    ? `${baselines.length} / 8${detail.baselineLimitBytes ? ` · ${formatBytes(detail.baselineUsedBytes ?? 0)} / ${formatBytes(detail.baselineLimitBytes)}` : ''}`
    : undefined
  const counters: Counter[] = [
    { label: 'Pages packed', value: formatCount(codec.pagesPacked) },
    { label: 'Pack speed', value: speed(codec.packInputBytes, codec.packMicroseconds) },
    { label: 'Cache hits', value: codec.cacheLookups > 0 ? `${(100 * codec.cacheHits / codec.cacheLookups).toLocaleString('en-US', { maximumFractionDigits: 1 })}%` : dash },
    { label: 'Unpack speed', value: speed(codec.unpackOutputBytes, codec.unpackMicroseconds) },
    { label: 'Last unpack', value: duration(codec.lastUnpackMicroseconds) },
    { label: 'Per page', value: codec.pagesUnpacked > 0 ? duration(codec.unpackMicroseconds / codec.pagesUnpacked) : dash }
  ]
  // The packed pages' ratio, as the Ratio tile: how much tighter compressed rows sit.
  const cozy = isCompressed && ratio >= 1.05 ? { lead: 'Your rows are', accent: `${ratio.toFixed(1)}× cozier` }
    : logical > 0 ? { lead: 'Your rows are', accent: 'stretching out' } : { lead: 'Nothing to tuck in yet' }
  return {
    compressed: isCompressed, codecOn, logicalBytes: logical, memoryBytes: memory, givenBack, tiles,
    bars: [{ label: 'Rows as read', total: logical, segments: asRead }, { label: 'In memory now', total: memory, segments: now }],
    legend, biggest, baselines, ...baselineUsage ? { baselineUsage } : {}, counters, bytes, cozy,
    biggestEmpty: window > 0 ? 'Only windowed results are open: their rows stay in BigQuery, and their blocks are the Window cache above.' : 'No results held.',
    // The runtime reports nothing before its first collection: a new backend's heap is unmeasured, not empty.
    heap: heap.committedBytes > 0 ? `Heap ${bytes(heap.committedBytes)} · ${bytes(heap.freeBytes)} free for reuse` : 'Heap not measured yet'
  }
}

export function formatBaselineTime(createdAt: number): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return dash
  const date = new Date(createdAt)
  if (Number.isNaN(date.getTime())) return dash
  return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })
}

export const labelText = (label: ResultLabel): string => label.tab ? `${label.tab} · ${label.result}` : label.result

/** A result's name in Biggest results: its query tab and Results caption ("Query 3 · Result 1", "Query 3 · Open orders")
 *  when a tab shows it; a named one with its number, so two of one name are told apart ("Query 3 · Totals · Result 2"). */
export function resultNames(tabs: Readonly<Record<string, { readonly sets: readonly { readonly descriptor: { readonly generation: number; readonly resultId: number; readonly name?: string }; readonly label?: string; readonly number: number }[] }>>,
  documentName: (tabId: string) => string | undefined, generation: number | undefined): (entry: ResultMemoryEntry) => ResultLabel {
  const names = new Map<number, ResultLabel>()
  for (const [tabId, tab] of Object.entries(tabs)) {
    const document = documentName(tabId)
    for (const set of tab.sets) if (set.descriptor.generation === generation) names.set(set.descriptor.resultId, { ...document ? { tab: document } : {}, result: numberedName(set) })
  }
  return entry => names.get(entry.resultId) ?? { result: entry.baseline ? 'Pinned baseline' : entry.live ? 'Live view table' : 'Unlisted result' }
}

/** Maps each backend resultId (in `generation`) to its owning query tab, entry key and running state for quick-free actions. */
export function resultTargets(
  tabs: Readonly<Record<string, { readonly status?: string; readonly bare?: true; readonly sets: readonly { readonly key?: string; readonly descriptor: { readonly generation: number; readonly resultId: number } }[] }>>,
  generation: number | undefined,
  isRunning?: (tabId: string) => boolean
): ReadonlyMap<number, ResultTarget> {
  const targets = new Map<number, ResultTarget>()
  for (const [tabId, tab] of Object.entries(tabs)) {
    if (tab.bare || tab.status === 'closed') continue
    const running = tab.status === 'running' || !!isRunning?.(tabId)
    for (const set of tab.sets) {
      if (set.descriptor.generation === generation && set.key !== undefined)
        targets.set(set.descriptor.resultId, { tabId, entryKey: set.key, running })
    }
  }
  return targets
}

/** The saved index's line in the Memory panel's Search Indexer part: what is on disk against the limit while the store
 *  saves, and how it stands (encrypted, unencrypted by the user's choice, or why nothing is saved). */
export interface IndexStoreLine {
  readonly mode: IndexStoreMode
  readonly icon: 'lock' | 'unlock' | 'circle-slash' | 'warning'
  /** "1,204 units · 312 MB / 2,048 MB", only while the store saves: each figure in its own unit, as the status bar shows
   *  bytes, since what is saved is usually a small part of the limit. */
  readonly usage?: string
  /** "Stored 312 MB · Pages in use 350 MB · File 410 MB", only while the store saves and reports page/file sizes. */
  readonly disk?: string
  readonly state: string
  /** The saved indexes were reset this run because their key could no longer be read (the key store no longer opened it, or its file did not parse). */
  readonly reset?: string
}
/** Why the saved indexes started over, in the index line and the Memory panel. */
export const indexKeyResetText = 'Saved indexes were reset because their key could no longer be read'
const storeStates: Readonly<Record<IndexStoreMode, Pick<IndexStoreLine, 'icon' | 'state'>>> = {
  encrypted: { icon: 'lock', state: 'Encrypted' },
  clearText: { icon: 'unlock', state: 'Not encrypted (your choice in Options)' },
  disabled: { icon: 'circle-slash', state: 'Off in Options' },
  noKeyStore: { icon: 'circle-slash', state: 'Off: this system has no key store' },
  unavailable: { icon: 'warning', state: 'Unavailable: its folder cannot be used' },
  heldElsewhere: { icon: 'warning', state: 'Paused: another process is using it' },
  damaged: { icon: 'warning', state: 'Off until restart: its file was damaged or could not be written' },
  noEngine: { icon: 'circle-slash', state: 'Off: its database engine did not load on this system (Linux needs glibc 2.34 or later)' }
}
export function indexStoreLine(store: IndexStoreStatus): IndexStoreLine {
  const saves = store.mode === 'encrypted' || store.mode === 'clearText'
  const bytes = (value: number) => value <= 0 ? '0 MB' : formatBytes(value)
  const diskParts = saves && (store.pagesBytes !== undefined || store.fileBytes !== undefined)
    ? [`Stored ${bytes(store.bytes)}`, ...store.pagesBytes !== undefined ? [`Pages in use ${bytes(store.pagesBytes)}`] : [],
      ...store.fileBytes !== undefined ? [`File ${bytes(store.fileBytes)}`] : []]
    : undefined
  return { mode: store.mode, ...storeStates[store.mode], ...saves ? { usage: `${plural(store.files, 'unit', 'units')} · ${bytes(store.bytes)} / ${bytes(store.limitBytes)}` } : {},
    ...diskParts ? { disk: diskParts.join(' · ') } : {},
    ...store.keyReset && store.mode === 'encrypted' ? { reset: indexKeyResetText + '.' } : {} }
}

/** The Search Indexer part of Nerd metrics, from an explorer.index.memory event's detail. */
export interface IndexNerdModel {
  /** "2 connections · 48,210 objects". */
  readonly aside: string
  readonly tiles: readonly Tile[]
  /** The budget's use by what holds it: records, names, definitions and reads still running. */
  readonly bar: Bar
  readonly counters: readonly Counter[]
  readonly bytes: BytesFormat
}


/** What the index holds: how much of its definitions is packed and what that saved, where its budget goes, and how much the
 *  shared pool shares. As with results, nothing is invented: a figure with nothing behind it yet shows a dash. */
export function indexNerdMetrics(detail: IndexMemoryDetail): IndexNerdModel {
  const { packedBytes, packedTextBytes, definitionTexts, packedTexts, texts, references } = detail
  const saved = Math.max(0, packedTextBytes - packedBytes)
  const stubBytes = detail.stubBytes ?? 0
  const listingBytes = detail.listingBytes ?? 0
  const leasedEvictedBytes = detail.leasedEvictedBytes ?? 0
  const scratchBytes = detail.scratchBytes ?? 0
  const pendingWriteBytes = detail.pendingWriteBytes ?? 0
  const sqliteNativeBytes = detail.sqliteNativeBytes ?? 0
  // Scan scratch is held back outside IndexBudget.Used, pending writes overlap held units, and SQLite's pinned connection
  // caches sit outside the budget: all three show as counters only so the Budget used bar always matches usedBytes exactly.
  const parts = [
    ['records', detail.recordBytes],
    ['names', detail.nameBytes],
    ['definitions', detail.definitionBytes],
    ['stubs', stubBytes],
    ['listings', listingBytes],
    ['leased', leasedEvictedBytes],
    ['reading', detail.readingBytes]
  ] as const
  const total = parts.reduce((sum, [, bytes]) => sum + bytes, 0)
  const bytes = panelBytes(Math.max(total, packedTextBytes, scratchBytes, pendingWriteBytes, sqliteNativeBytes))
  const shown = split(bytes(saved))
  const tiles: Tile[] = [
    { label: 'Packed', ...definitionTexts > 0 ? { value: percent(packedTexts, definitionTexts), unit: '%' } : { value: dash }, note: definitionTexts > 0 ? 'of definitions' : 'None held' },
    { label: 'Ratio', ...packedBytes > 0 ? { value: (packedTextBytes / packedBytes).toFixed(2), unit: '×' } : { value: dash }, note: 'zstd frames' },
    { label: 'Saved', value: shown.value, unit: shown.unit, note: packedTextBytes > 0 ? `${percent(saved, packedTextBytes)}% of ${bytes(packedTextBytes)}` : 'None packed', ...saved > 0 ? { tone: 'saved' as const } : {} }
  ]
  const scale = Math.max(total, 1)
  // Core index parts always appear; cache buckets (stubs, listings, leased, reading) show while non-zero.
  const segments = parts.filter(([part, value]) => value > 0 || part === 'records' || part === 'names' || part === 'definitions')
    .map(([part, value]): Segment => ({ part, label: partLabels[part], bytes: value, share: value / scale }))
  // Times come in whole milliseconds: 0 is a search under one, not one that never ran.
  const ms = (value: number | undefined) => value === undefined ? dash : value < 1 ? '<1 ms' : duration(value * 1000)
  const bytesOrDash = (value: number) => value > 0 ? bytes(value) : dash
  const counters: Counter[] = [
    { label: 'Pooled texts', value: formatCount(texts) },
    { label: 'Refs per text', value: texts > 0 ? (references / texts).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : dash },
    { label: 'Defined objects', value: formatCount(detail.definitions) },
    { label: 'Cut or left out', value: formatCount(detail.cut) },
    { label: 'Without children', value: plural(detail.childrenLeftOut, 'database', 'databases') },
    { label: 'Stubs', value: bytesOrDash(stubBytes) },
    { label: 'Hot listings', value: bytesOrDash(listingBytes) },
    { label: 'Leased evicted', value: bytesOrDash(leasedEvictedBytes) },
    { label: 'Scan scratch', value: bytesOrDash(scratchBytes) },
    { label: 'Pending writes', value: bytesOrDash(pendingWriteBytes) },
    { label: 'Being read', value: bytesOrDash(detail.readingBytes) },
    { label: 'SQLite (outside limit)', value: bytesOrDash(sqliteNativeBytes) },
    { label: 'Last build', value: ms(detail.lastBuildMs) },
    { label: 'Last search', value: ms(detail.lastSearchMs) }
  ]
  return { aside: `${plural(detail.connections, 'connection', 'connections')} · ${plural(detail.objects, 'object', 'objects')}`, tiles, bar: { label: 'Budget used', total, segments }, counters, bytes }
}
