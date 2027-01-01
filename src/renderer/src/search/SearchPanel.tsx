import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEventHandler, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref } from 'react'
import { folderSpecs, type FolderId } from '../../../shared/explorer/catalog.ts'
import { displayText } from '../../../shared/explorer/refs.ts'
import { nameEnds, serverNameParts } from '../../../shared/server-name.ts'
import { childrenLeftOut, objectSearchLimits, searchHitLabel, searchKindBadge, type DefinitionMatch, type ObjectIndexLeftOutCause, type ObjectIndexSkip, type ObjectIndexStatus, type ObjectIndexStoreState, type ObjectSearchHit, type ObjectSearchOnDiskKind, type ObjectSearchResult } from '../../../shared/explorer/search.ts'
import { pagePath, settingDef } from '../../../shared/settings/catalog.ts'
import { onUnexpectedError } from '../core/errors'
import { observeResize } from '../core/windows'
import { useConnectionAccent, useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import MiddleEllipsis from '../kit/MiddleEllipsis'
import { formatAge } from '../kit/format'
import SearchField from '../kit/SearchField'
import { indexKeyResetText } from '../results/memory-details'
import { useMenuTarget } from '../menus/useMenuTarget'
import EnvironmentTag from '../EnvironmentTag'
import { isBigQueryConnection, isLiveConnection } from '../services/connection-availability'
import { connectionLabels } from '../connection-labels'
import type { ProviderId } from '../../../shared/providers.ts'
import { hitServer, serverGroups, serverHitKey, type IndexEntry, type SearchDocumentState, type SearchQueryState, type ServerGroup } from './ObjectSearchService'
import { hitOpenTitle, isCopyKey, openHit, searchHitTarget } from './hit-actions'
import SearchFilters from './SearchFilters'
import PaneSearchFilters from './PaneSearchFilters'
import SearchPopover from './SearchPopover'
import SearchDetails from './SearchDetails'
import { detailsDrag, detailsKey, searchDetailsLimits } from './SearchDetailsService'
import { paneBandDrag, paneBandKey, paneBandLimits } from './pane-band'
import { applyScrollAnchor, captureScrollAnchor, type ScrollAnchor } from './scroll-anchor'

const numbers = new Intl.NumberFormat('en-US')
/** Lists with more than this many rendered items virtualize so 1,000–2,000 hits mount only the visible window + overscan. */
export const searchVirtualThreshold = 60
const virtualOverscan = 10
/** How long Object Explorer's band stays closed for its first answer before it opens to say it is searching. */
export const slowAnswerMs = 1000
const defaultViewportHeight = 600
const groupHeadHeight = 28
const coldHeadHeight = 26
const groupMoreHeight = 24
const estimateHitHeight = (hit: ObjectSearchHit, pane: boolean): number =>
  pane ? (hit.definition ? 60 : 42) : (hit.definition ? 46 : 28)

/** Pure arithmetic Page Down (1) / Page Up (-1) over logical stop positions: zero DOM reads per row and works across virtualized rows. */
export function pageFromLogical(stops: readonly { readonly top: number; readonly height: number }[], at: number, direction: 1 | -1, scrollTop: number, viewportHeight: number): number {
  if (!stops[at]) return at
  const height = viewportHeight > 0 ? viewportHeight : defaultViewportHeight
  const top = scrollTop, bottom = top + height
  let edge = at
  for (let index = at + direction; index >= 0 && index < stops.length; index += direction) {
    const stop = stops[index]!
    if (direction > 0 ? stop.top + stop.height > bottom + 0.5 : stop.top < top - 0.5) break
    edge = index
  }
  if (edge !== at) return edge
  let to = at, used = stops[at]!.height
  while (to + direction >= 0 && to + direction < stops.length) {
    used += stops[to + direction]!.height
    if (used > height && to !== at) break
    to += direction
  }
  return to
}

export interface VirtualWindow {
  readonly first: number
  readonly last: number
  readonly topPad: number
  readonly bottomPad: number
  readonly pinnedBefore?: number
  readonly pinnedAfter?: number
}

/** Slices a contiguous list of positioned rows to the visible `[viewTop, viewBottom]` range + overscan while preserving exact total height
 *  and pinning `pinnedLocalIndex` (e.g. a focused row scrolled off-screen) so keyboard focus never unexpectedly drops. */
export function sliceVirtualWindow(
  items: readonly { readonly top: number; readonly height: number }[],
  totalHeight: number,
  containerOffset: number,
  viewTop: number,
  viewBottom: number,
  overscan: number,
  pinnedLocalIndex?: number
): VirtualWindow {
  const n = items.length
  if (n === 0) return { first: 0, last: 0, topPad: 0, bottomPad: 0 }
  const relTop = viewTop - containerOffset
  const relBottom = viewBottom - containerOffset
  // Binary search first item whose bottom edge > relTop.
  let lo = 0, hi = n
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (items[mid]!.top + items[mid]!.height <= relTop) lo = mid + 1
    else hi = mid
  }
  const firstVis = lo
  if (firstVis >= n) {
    if (pinnedLocalIndex !== undefined && pinnedLocalIndex >= 0 && pinnedLocalIndex < n) {
      return { first: 0, last: 0, topPad: Math.max(0, totalHeight - items[pinnedLocalIndex]!.height), bottomPad: 0, pinnedBefore: pinnedLocalIndex }
    }
    return { first: 0, last: 0, topPad: totalHeight, bottomPad: 0 }
  }
  if (items[0]!.top >= relBottom) {
    if (pinnedLocalIndex !== undefined && pinnedLocalIndex >= 0 && pinnedLocalIndex < n) {
      return { first: 0, last: 0, topPad: 0, bottomPad: Math.max(0, totalHeight - items[pinnedLocalIndex]!.height), pinnedAfter: pinnedLocalIndex }
    }
    return { first: 0, last: 0, topPad: 0, bottomPad: totalHeight }
  }
  // Binary search first item whose top edge >= relBottom.
  lo = firstVis
  hi = n
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (items[mid]!.top < relBottom) lo = mid + 1
    else hi = mid
  }
  const lastVis = Math.max(firstVis + 1, lo)
  const first = Math.max(0, firstVis - overscan)
  const last = Math.min(n, lastVis + overscan)
  let topPad = items[first]!.top
  const tail = items[last - 1]!
  let bottomPad = Math.max(0, totalHeight - (tail.top + tail.height))
  let pinnedBefore: number | undefined
  let pinnedAfter: number | undefined
  if (pinnedLocalIndex !== undefined && pinnedLocalIndex >= 0 && pinnedLocalIndex < n) {
    if (pinnedLocalIndex < first) {
      pinnedBefore = pinnedLocalIndex
      topPad = Math.max(0, topPad - items[pinnedLocalIndex]!.height)
    } else if (pinnedLocalIndex >= last) {
      pinnedAfter = pinnedLocalIndex
      bottomPad = Math.max(0, bottomPad - items[pinnedLocalIndex]!.height)
    }
  }
  return { first, last, topPad, bottomPad, pinnedBefore, pinnedAfter }
}

type ListRowItem =
  | { readonly kind: 'hit'; readonly hit: ObjectSearchHit; readonly index: number; readonly server: string; readonly rowKey: string; readonly top: number; readonly height: number }
  | { readonly kind: 'coldHead'; readonly rowKey: string; readonly coldCount: number; readonly scanning: boolean; readonly done: number; readonly total: number; readonly subhead: boolean; readonly top: number; readonly height: number }

type LogicalStop =
  | { readonly kind: 'hit'; readonly index: number; readonly connectionId: string; readonly top: number; readonly height: number }
  | { readonly kind: 'head'; readonly connectionId: string; readonly expanded: boolean; readonly top: number; readonly height: number }

interface GroupLayout {
  readonly group: ServerGroup
  readonly expanded: boolean
  readonly controls: string
  readonly ulTop: number
  readonly ulHeight: number
  readonly items: readonly ListRowItem[]
  readonly localByHit: ReadonlyMap<number, number>
  readonly moreCount: number
}

interface AnchorEntry {
  readonly key: string
  readonly top: number
  readonly height: number
}

interface SearchListLayout {
  readonly totalItems: number
  readonly totalHeight: number
  readonly singleItems: readonly ListRowItem[]
  readonly singleLocalByHit: ReadonlyMap<number, number>
  readonly groups: readonly GroupLayout[]
  readonly stops: readonly LogicalStop[]
  readonly stopByHit: ReadonlyMap<number, number>
  readonly stopByHead: ReadonlyMap<string, number>
  readonly firstHitStop: number | undefined
  readonly headIds: readonly string[]
  readonly anchors: readonly AnchorEntry[]
  readonly anchorTopByKey: ReadonlyMap<string, number>
}

/** Binary-searches the first non-sticky logical anchor whose bottom edge lies below `scrollTop` (0 DOM queries on scroll). */
export function captureLogicalAnchor(anchors: readonly AnchorEntry[], scrollTop: number): ScrollAnchor | null {
  if (scrollTop <= 0 || anchors.length === 0) return null
  let lo = 0, hi = anchors.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (anchors[mid]!.top + anchors[mid]!.height <= scrollTop + 0.5) lo = mid + 1
    else hi = mid
  }
  const found = anchors[lo]
  return found ? { key: found.key, offset: found.top - scrollTop } : null
}
/**
 * The stop a walking key reaches from stop `at` of an All servers list's `count` (its group headers and shown hits, in order),
 * the same whether `at` is a header or a hit: ↑ and ↓ the stop before and after (-1, the box, above the first), Home and End
 * the first and last stop, the Page keys the stop `page` answers. Any other key is not a walk.
 */
export function stopForKey(count: number, at: number, key: string, page: (direction: 1 | -1) => number): number | undefined {
  switch (key) {
    case 'ArrowDown': return Math.min(at + 1, count - 1)
    case 'ArrowUp': return at - 1
    case 'Home': return 0
    case 'End': return count - 1
    case 'PageDown': return page(1)
    case 'PageUp': return page(-1)
    default: return undefined
  }
}
const count = (value: number, noun: string) => `${numbers.format(value)} ${noun}${value === 1 ? '' : 's'}`

export function changedDatabaseSummary(changed: number, entry: IndexEntry | undefined): string {
  const action = entry?.requestId ? `reading ${changed === 1 ? 'it' : 'them'} again…` : 'refresh the index to see all results'
  return `${count(changed, 'database')} changed · ${action}`
}
const dragEnds = ['pointerup', 'pointercancel', 'lostpointercapture'] as const
// Enter in the search box selects a hit but leaves focus in the box. Only the list may scroll to that selection.
const withinHits = { block: 'nearest', container: 'nearest' } as const
/** The splitter's pane (Object Explorer's column) and the band's own box. */
const paneBox = (band: HTMLElement) => band.parentElement?.getBoundingClientRect()

/** Remember what was actually visible, even if a later resize temporarily gives the band less room. */
function holdBandHeight(band: HTMLElement): void {
  const height = band.getBoundingClientRect().height
  if (height > parseFloat(band.style.getPropertyValue('--search-band-height') || '0')) band.style.setProperty('--search-band-height', `${height}px`)
}

const rightToLeft = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/
/** `text` with [start, length] marked, on one line that keeps the match in view: what follows the match gives way first, then
 *  the start of what precedes it. `before` and `after` are what surrounds the text on that line. Names keep displayText's
 *  markers for hidden characters. An approximate (Fuzzy Match) name match is marked apart, with a dotted underline. */
function Marked({ text, range, approximate, before = '', after }: { readonly text: string; readonly range?: readonly [number, number]; readonly approximate?: boolean; readonly before?: string; readonly after?: ReactNode }): ReactNode {
  if (!range || range[1] <= 0) return <>{before}{displayText(text)}{after}</>
  const [start, length] = range
  const lead = before + displayText(text.slice(0, start)), rest = displayText(text.slice(start + length))
  const mark = <mark data-approximate={approximate ? '' : undefined} title={approximate ? 'Approximate match' : undefined}>{displayText(text.slice(start, start + length))}</mark>
  // Parts of their own would put the pieces of a right-to-left word in the wrong order, so such text stays one run.
  if (rightToLeft.test(text)) return <>{lead}{mark}{rest}{after}</>
  return <span className="object-search-match">
    {lead && <span className="object-search-match-lead"><bdi dir="ltr">{lead}</bdi></span>}
    {mark}
    {(rest || after) && <span className="object-search-match-rest">{rest}{after}</span>}
  </span>
}
const fuzzyLabel = 'Fuzzy Match'
const fuzzyTitle = 'Fuzzy Match: names also match with typos or by sound (not with regular expressions)'
const ignoreDeclarationLabel = 'Ignore Object Declaration'
const ignoreDeclarationTitle = `${ignoreDeclarationLabel}: skip the object’s own CREATE/ALTER name header when searching definitions`

export { searchHitLabel }

/** How many databases (BigQuery: datasets) an index read, for Object Explorer's search band. */
export const indexedCount = (index: ObjectIndexStatus): string => count(index.indexed, index.provider === 'bigquery' ? 'dataset' : 'database')

/**
 * Where a hit is, for its row: a server object's folders below the server (Security › Logins), a database's Databases folder,
 * and anything else its database and folder (Sales › Columns; the label names a child's parent, or else `parent` does here:
 * Sales › dbo.Orders › Columns).
 */
export function searchHitPath(hit: ObjectSearchHit, parent?: string): string {
  const object = hit.object, below = parent ? [parent] : []
  if (object.project !== undefined) {
    // BigQuery: the project, its dataset and the folder (a dataset is listed by its project alone), then a column's type or a
    // sharded table's shards.
    const where = [object.project, ...object.dataset === undefined ? [] : [object.dataset], ...below, ...hit.folder ? [folderSpecs[hit.folder].label] : []].join(' › ')
    const shards = hit.shards && `${count(hit.shards.count, 'shard')}, ${hit.shards.first}–${hit.shards.last}`
    return [where, hit.type, shards].filter(Boolean).join(' · ')
  }
  if (object.kind.startsWith('ssis')) {
    if (object.kind === 'ssisFolder') return 'SSISDB'
    if (object.kind === 'ssisProject') return ['SSISDB', object.ssisFolder, 'Projects'].filter(Boolean).join(' › ')
    if (object.kind === 'ssisEnvironment') return ['SSISDB', object.ssisFolder, 'Environments'].filter(Boolean).join(' › ')
    if (object.kind === 'ssisPackage') return ['SSISDB', object.ssisFolder, object.ssisProject, 'Packages'].filter(Boolean).join(' › ')
    if (object.kind === 'ssisParameter') {
      const where = ['SSISDB', object.ssisFolder, object.ssisProject, object.schema].filter(Boolean).join(' › ')
      return `${where} · ${hit.subtype === 'package' ? 'Package parameter' : 'Project parameter'}`
    }
    if (object.kind === 'ssisEnvironmentVariable') {
      const where = ['SSISDB', object.ssisFolder, object.schema].filter(Boolean).join(' › ')
      return hit.subtype === 'sensitive' ? `${where} · Sensitive` : where
    }
  }
  if (object.kind === 'agentJobStep') return ['SQL Server Agent › Jobs', hit.subtype].filter(Boolean).join(' · ')
  if (object.kind === 'agentSchedule') return hit.subtype === 'disabled' ? 'SQL Server Agent › Schedules · Disabled' : 'SQL Server Agent › Schedules'
  if (object.kind === 'agentCategory') {
    const group = hit.subtype === 'alert' ? 'Alert Categories' : hit.subtype === 'operator' ? 'Operator Categories' : 'Job Categories'
    return `SQL Server Agent › ${group}`
  }
  if (object.kind === 'agentJob' || object.kind === 'agentAlert' || object.kind === 'agentOperator' || object.kind === 'agentProxy') {
    const label = hit.folder ? folderSpecs[hit.folder].label : ''
    const base = label ? `SQL Server Agent › ${label}` : 'SQL Server Agent'
    return hit.subtype === 'disabled' ? `${base} · Disabled` : base
  }
  if (!hit.folder) return object.database ?? ''
  if (object.database === undefined) {
    const labels: string[] = []
    for (let at: FolderId | undefined = hit.folder; at; at = folderSpecs[at].parent) labels.unshift(folderSpecs[at].label)
    return labels.join(' › ')
  }
  return [object.database, ...below, folderSpecs[hit.folder].label].join(' › ')
}

/**
 * A hit's two lines in Object Explorer's narrow band: a child (a column, a key, a parameter) by its own name, with its table or
 * module in the path, so a long table name never pushes the name that matched out of view. A match that reaches into the
 * parent's name keeps the whole label, which shows it.
 */
export function paneHitText(hit: ObjectSearchHit): { readonly label: ReturnType<typeof searchHitLabel>; readonly path: string } {
  const label = searchHitLabel(hit), { name, parent, table } = hit.object
  const cut = name && (parent || table) && label.text.endsWith('.' + name) ? label.text.length - name.length : 0
  if (!cut || label.range && label.range[0] < cut) return { label, path: searchHitPath(hit) }
  return { label: { text: name!, ...label.range ? { range: [label.range[0] - cut, label.range[1]] as const } : {} }, path: searchHitPath(hit, label.text.slice(0, cut - 1)) }
}

/** The engines of the servers a search asks. */
export function searchProviders(connections: readonly { readonly providerId?: string; readonly options?: { readonly provider?: string } }[]): ReadonlySet<ProviderId> {
  return new Set(connections.map((connection): ProviderId => isBigQueryConnection(connection) ? 'bigquery' : 'sqlserver'))
}

/** The note after a definition match for the matches past it: "+N more", "+N+ more" when the count is only a lower bound (it
 * stopped at the 999 counted, or a search past its budget stopped counting), and "more not counted" when it stopped at the first. */
export function moreMatches(definition: DefinitionMatch): string | undefined {
  const atLeast = definition.uncounted === true || definition.matches >= 999
  if (definition.matches > 1) return `+${numbers.format(definition.matches - 1)}${atLeast ? '+' : ''} more`
  return definition.uncounted === true ? 'more not counted' : undefined
}

/** A skip the index's memory caused: a database or dataset kept without its children, or one that did not fit at all (a
 *  BigQuery listing cut short is TOO_LARGE too, and names no memory). */
const memorySkip = (skip: ObjectIndexSkip): boolean => skip.code === childrenLeftOut || (skip.code === 'TOO_LARGE' && /memory/i.test(skip.message))

/** The saved indexes started over this run (their key could no longer be read), for the index line. */
function keyResetNote(status: Pick<ObjectIndexStatus, 'keyReset'>): string {
  return status.keyReset ? ` · ${indexKeyResetText.charAt(0).toLowerCase()}${indexKeyResetText.slice(1)}` : ''
}

const storeStateLabels: Readonly<Record<ObjectIndexStoreState, string>> = {
  heldElsewhere: 'saved index is in use elsewhere',
  damaged: 'saved index is damaged',
  unavailable: 'saved index folder cannot hold it'
}
const storeStateSeverity: readonly ObjectIndexStoreState[] = ['damaged', 'unavailable', 'heldElsewhere']

/** A store-level problem shared across connections (held elsewhere, damaged, or unavailable folder), for the index line. */
function storeStateNote(status: Pick<ObjectIndexStatus, 'storeState'> | undefined): string {
  const label = status?.storeState ? storeStateLabels[status.storeState] : undefined
  return label ? ` · ${label}` : ''
}

const leftOutCauseLabels: Readonly<Record<ObjectIndexLeftOutCause, string>> = {
  memory: 'not enough index memory',
  diskSpace: 'disk space',
  diskLimit: 'larger than saved index disk limit',
  damage: 'saved index damaged',
  namesBound: 'names too large'
}

/** Units kept as stubs only (past the names cap) and searched on disk. */
function onDiskUnitsLabel(status: Pick<ObjectIndexStatus, 'onDiskUnits' | 'provider'>): string {
  return status.onDiskUnits ? `${count(status.onDiskUnits, status.provider === 'bigquery' ? 'dataset' : 'database')} searched on disk` : ''
}

/** Units whose disk copy was lost or refused and that have parts left out (or could not be saved), with their causes. */
function leftOutUnitsLabel(status: Pick<ObjectIndexStatus, 'leftOutUnits' | 'leftOutCauses' | 'provider'>): string {
  const labels = status.leftOutCauses?.map(cause => leftOutCauseLabels[cause]).filter(Boolean)
  const causes = labels?.length ? ` (${labels.join(', ')})` : ''
  if (status.leftOutUnits) {
    const unit = status.provider === 'bigquery' ? 'dataset' : 'database'
    return `${count(status.leftOutUnits, unit)} ${status.leftOutUnits === 1 ? 'has' : 'have'} parts left out${causes}`
  }
  return causes ? `not saved${causes}` : ''
}

/** The definitions an index left out because its memory ran out, for its line: a search inside definitions cannot find them.
 *  The count is the whole index's (its databases', the server's own and the system objects'), so the line names no database. */
function leftOutText(status: ObjectIndexStatus): string {
  return status.leftOut ? ` · ${count(status.leftOut, 'definition')} left out (not enough index memory)` : ''
}

/** Whether an index left anything out because the memory every index shares ran out: definitions, children, a whole database
 *  or dataset, or a BigQuery project's details (which only memory leaves at names only). */
export function indexMemoryShort(status: ObjectIndexStatus | undefined): boolean {
  return !!status && status.state !== 'none' && (!!status.leftOut || !!status.namesOnly?.length || status.skipped.some(memorySkip))
}

/** What to do about it, below the index line and in the details: raising the limit applies immediately; rebuilding picks up left-out parts. */
export function indexMemoryNote(statuses: readonly (ObjectIndexStatus | undefined)[]): string | undefined {
  if (!statuses.some(indexMemoryShort)) return undefined
  const definitions = statuses.some(status => !!status?.leftOut)
  const limit = settingDef('objectExplorer.search.memoryLimitMiB')
  return `The index does not have enough memory, so ${definitions ? 'a search inside definitions misses the ones left out' : 'part of what could be indexed was left out'}. `
    + `Raise ${limit.label} in Tools › Options › ${pagePath(limit.page).map(page => page.title).join(' › ')}, then rebuild the index.`
}

/** Whether any unit could not be saved or lost parts because the saved index disk limit was reached or exceeded. */
export function indexDiskShort(status: ObjectIndexStatus | undefined): boolean {
  return !!status && status.state !== 'none' && !!status.leftOutCauses?.some(cause => cause === 'diskSpace' || cause === 'diskLimit')
}

/** What to do when the saved index hits its disk limit: suggests raising Saved index disk limit in Options. */
export function indexDiskNote(statuses: readonly (ObjectIndexStatus | undefined)[]): string | undefined {
  if (!statuses.some(indexDiskShort)) return undefined
  const limit = settingDef('objectExplorer.search.diskLimitMiB')
  return `The saved index reached its disk limit, so some parts could not be saved or were left out. `
    + `Raise ${limit.label} in Tools › Options › ${pagePath(limit.page).map(page => page.title).join(' › ')}.`
}

/** How old the part of a BigQuery index loaded from the saved index is, while no listing has checked it: "saved 2 h ago,
 *  checking" while the build that checks it runs, "saved 2 h ago, not checked" once it ended without (a listing that failed). */
export function savedIndexText(entry: IndexEntry | undefined, status: ObjectIndexStatus | undefined, now: number = Date.now()): string {
  // A full build's progress says what it has still to check (nothing once all is checked); a refresh or a stale-only build
  // checks none of it, so the last status's word stands.
  const full = !!entry?.requestId && !!entry.full
  const checking = full && entry?.savedAt !== undefined
  const savedAt = full ? entry?.savedAt : status?.savedAt
  const at = savedAt === undefined ? Number.NaN : Date.parse(savedAt)
  if (!Number.isFinite(at)) return ''
  return `saved ${formatAge(now - at)}, ${checking ? 'checking' : 'not checked'}`
}

/**
 * How fresh a finished index is (docs/object-search.md, Freshness), in four states: checked ("saved 2 h ago · checked just now"),
 * checking (a check runs), may have changed (units DDL marked, or a search found due by age, that no check has read yet) and not
 * verified (SQL Server reads with no fingerprint to check them by). "saved" is a read the saved index held, "read" one made since
 * the connection opened. Empty when the status says nothing of it. Ages are worked out as the line draws (no timer redraws it).
 */
export function freshnessText(entry: IndexEntry | undefined, status: ObjectIndexStatus | undefined, now: number = Date.now()): string {
  if (!status || status.state === 'none') return ''
  const unit = status.provider === 'bigquery' ? 'dataset' : 'database'
  const age = (at: string | undefined) => { const time = at === undefined ? Number.NaN : Date.parse(at); return Number.isFinite(time) ? formatAge(now - time) : undefined }
  const parts: string[] = []
  // BigQuery's loaded datasets not yet listed already give the age (savedIndexText).
  const read = status.savedAt === undefined ? age(status.readAt) : undefined
  if (read) parts.push(`${status.saved ? 'saved' : 'read'} ${read}`)
  const checked = age(status.checkedAt)
  if (status.checking || (entry?.checking && entry.requestId)) parts.push('checking')
  else if (status.stale) parts.push(`${count(status.stale, unit)} may have changed`)
  else if (checked) parts.push(`checked ${checked}`)
  if (status.unverified) parts.push(`${count(status.unverified, unit)} not verified`)
  return parts.join(' · ')
}

/** The index line's tooltip: the times freshnessText words as ages, on the local clock. */
export function freshnessTitle(status: ObjectIndexStatus | undefined): string | undefined {
  const at = (label: string, value: string | undefined) => { const time = value === undefined ? Number.NaN : Date.parse(value); return Number.isFinite(time) ? [`${label} ${new Date(time).toLocaleString()}`] : [] }
  const lines = [...at(status?.saved ? 'Saved' : 'Read', status?.readAt), ...at('Checked', status?.checkedAt)]
  return lines.length ? lines.join('\n') : undefined
}

/** What the index holds, for the summary line. */
export function indexSummary(entry: IndexEntry | undefined, status: ObjectIndexStatus | undefined, now: number = Date.now()): string {
  if (status?.provider === 'bigquery' || entry?.phase) return bigQueryIndexSummary(entry, status, now)
  // A check keeps what is held searchable: the line says what the index holds, and that it is checking.
  if (entry?.requestId && !(entry.checking && status && status.state !== 'none')) return `Indexing ${numbers.format(entry.done)} of ${count(entry.total, 'database')} (${count(entry.objects, 'object')} so far)…`
  if (entry?.error) return `The index could not be built: ${entry.error}`
  if (!status || status.state === 'none') return `This server has no index yet.${status ? `${storeStateNote(status)}${keyResetNote(status)}` : ''}`
  // The server's own objects are reported under an empty database name; a database kept without its children is still indexed.
  const partial = status.skipped.filter(skip => skip.code === childrenLeftOut).length
  const databases = status.skipped.filter(skip => skip.database && skip.code !== childrenLeftOut && !skip.agent && !skip.ssis).length
  const server = status.skipped.some(skip => !skip.database)
  const agent = status.skipped.some(skip => skip.agent)
  const ssis = status.skipped.some(skip => skip.ssis)
  const onDisk = onDiskUnitsLabel(status)
  const leftOutUnits = leftOutUnitsLabel(status)
  const skipped = (onDisk ? ` · ${onDisk}` : '') + (status.stopped ? ' · build stopped' : '') + (databases ? ` · ${count(databases, 'database')} skipped` : '') + (server ? ' · server objects skipped' : '') + (agent ? ' · SQL Server Agent objects skipped' : '') + (ssis ? ' · SSIS Catalog objects skipped' : '')
    + (partial ? ` · columns and other children left out of ${count(partial, 'large database')}` : '') + leftOutText(status) + (leftOutUnits ? ` · ${leftOutUnits}` : '')
  const modules = status.definitions ? `, ${count(status.modules, 'definition')}` : ' (names only)'
  const fresh = freshnessText(entry, status, now)
  return `Index: ${count(status.objects, 'object')}${modules} in ${count(status.indexed, 'database')}${skipped}${fresh ? ` · ${fresh}` : ''}${storeStateNote(status)}${keyResetNote(status)}`
}

/** A BigQuery index's summary: datasets in place of databases, the pass a build is in (projects, names, then details), how
 *  many projects it covers, and the projects read by name only. */
export function bigQueryIndexSummary(entry: IndexEntry | undefined, status: ObjectIndexStatus | undefined, now: number = Date.now()): string {
  if (entry?.requestId && entry.phase === 'estimate') return 'Estimating the billed INFORMATION_SCHEMA read of the index’s details…'
  // What was loaded from the saved index is searchable while the build checks it: the line says how old it is.
  const saved = savedIndexText(entry, status, now)
  // While BigQuery refuses calls for its rate they wait and retry, so the build slows rather than fails.
  const notes = (saved ? ` Index ${saved}.` : '') + (entry?.throttled ? ' BigQuery is rate limiting the calls, which retry.' : '')
  if (entry?.requestId && entry.phase === 'projects') return 'Discovering accessible BigQuery projects…' + notes
  if (entry?.requestId && !(entry.checking && status && status.state !== 'none')) return (entry.phase === 'details'
    ? `Reading details of ${numbers.format(entry.done)} of ${count(entry.total, 'object')}…`
    : `Indexing ${numbers.format(entry.done)} of ${entry.growing ? 'about ' : ''}${count(entry.total, 'dataset')} (${count(entry.objects, 'object')} so far)…`) + notes
  if (entry?.error) return `The index could not be built: ${entry.error}`
  if (!status || status.state === 'none') return `This connection has no index yet.${status ? `${storeStateNote(status)}${keyResetNote(status)}` : ''}`
  const partial = status.skipped.filter(skip => skip.code === childrenLeftOut).length
  const datasets = status.skipped.filter(skip => skip.database && skip.code !== childrenLeftOut && !skip.details).length
  // A dataset may list two reasons its details are missing (a read that failed, and memory): it counts once.
  const details = new Set(status.skipped.filter(skip => skip.details).map(skip => `${skip.project ?? ''}\u0000${skip.database}`)).size
  const projects = status.skipped.filter(skip => !skip.database && !!skip.project).length
  const globalSkips = status.skipped.filter(skip => !skip.database && !skip.project)
  const namesOnly = status.namesOnly?.length ?? 0
  const isMemorySkip = (skip: { readonly code: string; readonly message: string }) => skip.code === 'TOO_LARGE' && /memory limit/i.test(skip.message)
  const memoryStopped = globalSkips.some(isMemorySkip)
  const listTruncated = globalSkips.some(skip => skip.code === 'TOO_LARGE' && !isMemorySkip(skip))
  const discoveryFailed = globalSkips.some(skip => skip.code !== 'TOO_LARGE')
  const onDisk = onDiskUnitsLabel(status)
  const leftOutUnits = leftOutUnitsLabel(status)
  const globalNote = (listTruncated ? ' · project list truncated' : '') + (memoryStopped ? ' · index memory limit reached' : '') + (discoveryFailed ? ' · project discovery skipped' : '')
  const skipped = (onDisk ? ` · ${onDisk}` : '') + (status.stopped ? ' · build stopped' : '') + globalNote + (projects ? ` · ${count(projects, 'project')} skipped` : '') + (datasets ? ` · ${count(datasets, 'dataset')} skipped` : '')
    + (details ? ` · details missing in ${count(details, 'dataset')}` : '') + (partial ? ` · columns left out of ${count(partial, 'large dataset')}` : '')
    + (namesOnly ? ` · names only in ${count(namesOnly, 'project')}` : '') + leftOutText(status) + (leftOutUnits ? ` · ${leftOutUnits}` : '') + (saved ? ` · ${saved}` : '')
    // Left out by Options' choice, not for want of room: said, but not a gap that keeps the line in view.
    + (status.shortLivedLeftOut ? ` · ${count(status.shortLivedLeftOut, 'short-lived table')} left out` : '')
  // The billed bulk path: where it read, and a location whose queries failed (its datasets were read with the free calls instead).
  const bulk = status.bulk
  const billed = bulk ? (bulk.locations ? ` · details read with INFORMATION_SCHEMA in ${count(bulk.locations, 'location')}` : '')
    + (bulk.failed ? ` · the billed read failed in ${count(bulk.failed, 'location')}${bulk.code ? ` (${bulk.code})` : ''}, read with free calls instead` : '') : ''
  const modules = status.definitions ? `, ${count(status.modules, 'definition')}` : ' (names only)'
  const across = status.projects && status.projects > 1 ? ` across ${count(status.projects, 'project')}` : ''
  const fresh = freshnessText(entry, status, now)
  return `Index: ${count(status.objects, 'object')}${modules} in ${count(status.indexed, 'dataset')}${across}${skipped}${billed}${fresh ? ` · ${fresh}` : ''}${storeStateNote(status)}${keyResetNote(status)}`
}

/**
 * The servers of a search (`servers`: the live ones it asks) that have no index, or only what a stopped build read, and none
 * building, which Build index builds (a new build reuses the details it already holds of unchanged BigQuery objects):
 * while indexing on connect is off, only the user starts a build. `answered` is a one-server search's index as its last
 * answer reported it, which knows of an index this window did not build.
 */
export function unindexedServers(servers: readonly string[], indexes: Readonly<Record<string, IndexEntry>>, answered?: ObjectIndexStatus): string[] {
  return servers.filter(id => {
    const entry = indexes[id], status = entry?.status ?? answered
    return !entry?.requestId && (!status || status.state === 'none' || !!status.stopped)
  })
}

/** Whether the index line should stay in view: a build running or failed, or an index that leaves objects out (not ready, with
 *  databases skipped, or names only). A healthy index's detail is a click away. */
export function indexIncomplete(entry: IndexEntry | undefined, status: ObjectIndexStatus | undefined): boolean {
  return !!entry?.requestId || !!entry?.error || !status || status.state !== 'ready' || !!status.skipped.length || !status.definitions || !!status.namesOnly?.length || !!status.stopped
    || !!status.leftOut || !!status.leftOutUnits || !!status.leftOutCauses?.length || !!status.savedAt || !!status.checking || !!status.stale || !!status.unverified
    || !!status.storeState || !!status.keyReset
}

/** What a finished server index leaves out, in a few words, or undefined when it holds everything (a build still running is
 *  reported apart, as indexing). */
export function indexGap(entry: IndexEntry, now: number = Date.now()): string | undefined {
  if (entry.requestId) return undefined
  if (entry.error) return 'index could not be built'
  const status = entry.status
  if (!status || status.state === 'none') return 'no index yet'
  const bigQuery = status.provider === 'bigquery'
  const databases = status.skipped.filter(skip => skip.database && skip.code !== childrenLeftOut && !skip.agent && !skip.ssis && !skip.details).length
  const partial = status.skipped.filter(skip => skip.code === childrenLeftOut).length
  const globalSkips = bigQuery ? status.skipped.filter(skip => !skip.database && !skip.project) : []
  const isMemorySkip = (skip: { readonly code: string; readonly message: string }) => skip.code === 'TOO_LARGE' && /memory limit/i.test(skip.message)
  const memoryStopped = globalSkips.some(isMemorySkip)
  const listTruncated = globalSkips.some(skip => skip.code === 'TOO_LARGE' && !isMemorySkip(skip))
  const discoveryFailed = globalSkips.some(skip => skip.code !== 'TOO_LARGE')
  const projectSkips = bigQuery ? status.skipped.some(skip => !skip.database && !!skip.project) : status.skipped.some(skip => !skip.database)
  const namesOnly = status.namesOnly?.length ?? 0
  const gaps = [
    onDiskUnitsLabel(status),
    status.stopped ? 'build stopped' : '',
    databases ? `${count(databases, bigQuery ? 'dataset' : 'database')} skipped` : '',
    listTruncated ? 'project list truncated' : '',
    memoryStopped ? 'index memory limit reached' : '',
    discoveryFailed ? 'project discovery skipped' : '',
    projectSkips ? bigQuery ? 'projects skipped' : 'server objects skipped' : '',
    status.skipped.some(skip => skip.details) ? 'details missing' : '',
    status.skipped.some(skip => skip.agent) ? 'SQL Server Agent objects skipped' : '',
    status.skipped.some(skip => skip.ssis) ? 'SSIS Catalog objects skipped' : '',
    partial ? `children left out of ${count(partial, bigQuery ? 'dataset' : 'database')}` : '',
    namesOnly ? `names only in ${count(namesOnly, 'project')}` : '',
    status.leftOut ? `${count(status.leftOut, 'definition')} left out (not enough index memory)` : '',
    leftOutUnitsLabel(status),
    status.definitions ? '' : 'names only',
    savedIndexText(entry, status, now),
    status.stale ? `${count(status.stale, bigQuery ? 'dataset' : 'database')} may have changed` : '',
    status.unverified ? `${count(status.unverified, bigQuery ? 'dataset' : 'database')} not verified` : ''
  ].filter(Boolean)
  return gaps.length ? gaps.join(', ') : undefined
}

/** What every server's index holds, for an All servers search's index line, naming each server whose index leaves objects out. */
export function allIndexesSummary(entries: readonly IndexEntry[], label: (connectionId: string) => string = id => id): string {
  if (!entries.length) return 'No server has an index yet.'
  const building = entries.filter(entry => entry.requestId).length
  const objects = entries.reduce((sum, entry) => sum + (entry.status?.objects ?? entry.objects), 0)
  const gaps = entries.flatMap(entry => { const gap = indexGap(entry); return gap ? [` · ${label(entry.connectionId)}: ${gap}`] : [] })
  // The store and its key are shared across connections: the most severe store problem and any key reset are said once, after the servers.
  const storeState = storeStateNote({ storeState: storeStateSeverity.find(state => entries.some(entry => entry.status?.storeState === state)) })
  const reset = keyResetNote({ keyReset: entries.some(entry => entry.status?.keyReset) || undefined })
  return `Indexes: ${count(objects, 'object')} on ${count(entries.length, 'server')}${building ? ` · ${numbers.format(building)} indexing` : ''}${gaps.join('')}${storeState}${reset}`
}

/** The empty result's hint, from the indexes the search asked: still building, or what to try, and that short-lived BigQuery
 *  tables are not indexed when an index left some out (their names are not kept, so the hint cannot say whether one matched). */
export function noMatchDetail(entries: readonly IndexEntry[], typed: boolean): string {
  if (entries.some(item => item.requestId)) return 'The index is still being built; results update when it finishes.'
  const shortLived = entries.some(item => !!item.status?.shortLivedLeftOut) ? ' Tables made to expire within 24 hours are left out of the index.' : ''
  return `Try another spelling, turn off Match Case or Whole Word, or search names and definitions${typed ? ' of every type' : ''}.${shortLived}`
}

/** D15 note shown in Ctrl+Q and Object Explorer's search box when relevant index parts are on disk. */
export const onDiskNote = (kind: ObjectSearchOnDiskKind): string => `Some ${kind} are on disk. Search Objects searches them.`

/** Why the query itself cannot be searched for, on any server; a valid pattern that took too long on one is that server's own problem. */
const refusedQuery = (result: ObjectSearchResult | undefined): string | undefined => result?.timedOut ? undefined : result?.problem

/** A group's own note, beside its server's name: its results, or what kept them back, and whether its answer is on its way. */
export function groupNote(group: ServerGroup, entry: IndexEntry | undefined): string {
  if (group.error) return group.error
  const result = group.result
  if (result?.problem && !group.pending) return result.problem
  const indexing = entry?.requestId
    ? (entry.phase === 'projects' ? 'discovering projects…'
      : entry.phase === 'estimate' ? 'estimating…'
      : `indexing ${numbers.format(entry.done)} of ${numbers.format(entry.total)}…`)
    : ''
  const cold = group.coldScanning ? `scanning disk (${numbers.format(group.coldUnitsDone ?? 0)}/${numbers.format(group.coldUnitsTotal ?? 0)})…` : ''
  return [result && !result.problem ? count(result.total, 'result') : '', indexing,
    group.pending ? 'searching…' : '', cold].filter(Boolean).join(' · ')
}

/**
 * An All servers search's summary: the servers searched, the results in all, the slowest server's time, and what is not in it
 * yet: servers still indexing, servers that failed, and servers that have disconnected since the last search.
 */
export function allServersSummary(document: SearchDocumentState, indexes: Readonly<Record<string, IndexEntry>>): string {
  const groups = serverGroups(document), result = document.result
  const parts = [count(groups.length, 'server'), count(result?.total ?? 0, 'result'), `${numbers.format(result?.elapsedMs ?? 0)} ms`]
  for (const group of groups) {
    const entry = indexes[group.connectionId]
    if (group.pending) parts.push(`${group.label} searching…`)
    if (group.result?.changedDatabases && !group.pending) {
      parts.push(`${group.label} · ${changedDatabaseSummary(group.result.changedDatabases, entry)}`)
    } else if (entry?.requestId) {
      if (entry.phase === 'projects') parts.push(`${group.label} still discovering projects`)
      else if (entry.phase === 'estimate') parts.push(`${group.label} estimating bulk index`)
      else {
        const unit = entry.phase === 'details' ? 'object' : (entry.status?.provider === 'bigquery' || entry.phase === 'names' ? 'dataset' : 'database')
        parts.push(`${group.label} still indexing (${numbers.format(entry.done)} of ${count(entry.total, unit)})`)
      }
    }
    if (group.error || group.result?.problem && !group.pending) parts.push(`${group.label} could not be searched`)
  }
  if (document.coldScanning) parts.push('scanning on disk…')
  if (result?.partial) parts.push('a search stopped early; narrow it to see everything')
  for (const label of document.left ?? []) parts.push(`${label} disconnected`)
  return parts.join(' · ')
}

/**
 * An All servers list's one tab stop, which roves with focus as a tree grid's does: the group header that has focus (reached
 * with the arrows), else the selected hit (the first shown when the selection is hidden or none), else the first header when
 * every group is collapsed. Tab and Shift+Tab from anywhere in the list therefore leave it.
 */
export function listTabStop(heads: readonly string[], shown: readonly number[], current: number | undefined, focusedHead: string | undefined): { readonly hit?: number; readonly head?: string } {
  if (focusedHead !== undefined && heads.includes(focusedHead)) return { head: focusedHead }
  const hit = current !== undefined && shown.includes(current) ? current : shown[0]
  return hit !== undefined ? { hit } : heads.length ? { head: heads[0] } : {}
}

/** A hit's kind badge; a kind this build does not know shows as '?' rather than failing the list. */
export function KindBadge({ kind }: { readonly kind: string }) {
  const badge = searchKindBadge(kind)
  return <span className="object-search-kind" data-tone={badge.tone} aria-hidden="true">{badge.letters}</span>
}

/** A visible, removable database scope so a database-menu search never silently narrows the server's results. */
export function DatabaseScope({ database, onClear }: { readonly database: string; readonly onClear: () => void }) {
  return <div className="object-search-database-scope" role="group" aria-label="Database scope">
    <span>Database</span><button type="button" className="chip" title="Search All Databases" aria-label={`Clear Database Scope: ${displayText(database)}`} onClick={onClear}>
      <Icon name="database" /><bdi>{displayText(database)}</bdi><Icon name="close" />
    </button>
  </div>
}

/** A visible, removable BigQuery project or dataset scope so a project- or dataset-menu search never silently narrows the connection's results. */
export function BigQueryScope({ project, dataset, onClear }: { readonly project: string; readonly dataset?: string; readonly onClear: () => void }) {
  const hasDataset = dataset !== undefined
  const label = hasDataset ? displayText(`${project}.${dataset}`) : displayText(project)
  return <div className="object-search-database-scope" role="group" aria-label={hasDataset ? 'Dataset scope' : 'Project scope'}>
    <span>{hasDataset ? 'Dataset' : 'Project'}</span>
    <button type="button" className="chip" title={hasDataset ? 'Search All Datasets and Projects' : 'Search All Projects'} aria-label={`Clear ${hasDataset ? 'dataset' : 'project'} scope: ${label}`} onClick={onClear}>
      <Icon name={hasDataset ? 'database' : 'project'} /><bdi>{label}</bdi><Icon name="close" />
    </button>
  </div>
}

/** An All servers group's header: a button that collapses or expands it, with the server's colour, name, environment and note. */
const GroupHead = memo(function GroupHead({ group, color, environment, note, expanded, controls, tabbable, onToggle, registerHead }: {
  readonly group: ServerGroup; readonly color: string | undefined; readonly environment: string | undefined; readonly note: string
  readonly expanded: boolean; readonly controls: string; readonly tabbable: boolean; readonly onToggle: (connectionId: string) => void
  readonly registerHead: (connectionId: string, element: HTMLElement | null, previous?: HTMLElement) => void
}) {
  const accent = useConnectionAccent(color)
  const elRef = useRef<HTMLElement | null>(null)
  const bindRef = useCallback((element: HTMLButtonElement | null) => {
    const previous = elRef.current
    elRef.current = element
    if (element) registerHead(group.connectionId, element)
    else if (previous) registerHead(group.connectionId, null, previous)
  }, [group.connectionId, registerHead])
  // The list's one tab stop roves to a header while it has focus (listTabStop), so Tab from a header leaves the list.
  return <h3 className="object-search-group-head">
    <button ref={bindRef} type="button" data-group-head={group.connectionId} tabIndex={tabbable ? 0 : -1} aria-expanded={expanded} aria-controls={expanded ? controls : undefined} onClick={() => onToggle(group.connectionId)}
      title={expanded ? 'Collapse (Left Arrow)' : 'Expand (Right Arrow)'}>
      <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
      <span className="object-search-group-dot" aria-hidden="true" style={{ background: accent ?? 'var(--varia-connection-default)' }} />
      <bdi className="object-search-group-name">{group.label}</bdi>
      <EnvironmentTag environment={environment} place="list" about={group.label} />
      {note && <span className={`object-search-group-note${group.error || group.result?.problem ? ' error' : ''}`}>{note}</span>}
    </button>
  </h3>
})

const emptyIndexes: Readonly<Record<string, IndexEntry>> = {}

export interface SearchHitRowProps {
  readonly hit: ObjectSearchHit
  readonly index: number
  readonly rowKey: string
  readonly selected: boolean
  readonly tabbable: boolean
  readonly pane: boolean
  readonly registerHit: (index: number, element: HTMLElement | null, previous?: HTMLElement) => void
  readonly onSelect: (index: number) => void
  readonly onOpen: (index: number) => void
}

/** One search result row: memoized so typing in the search box or unrelated index progress ticks do not re-render unchanged hits. */
export const SearchHitRow = memo(function SearchHitRow({ hit, index, rowKey, selected, tabbable, pane, registerHit, onSelect, onOpen }: SearchHitRowProps) {
  const { label, path } = pane ? paneHitText(hit) : { label: searchHitLabel(hit), path: searchHitPath(hit) }
  const { definition } = hit, more = definition && moreMatches(definition)
  const elRef = useRef<HTMLElement | null>(null)
  const bindRef = useCallback((element: HTMLDivElement | null) => {
    const previous = elRef.current
    elRef.current = element
    if (element) registerHit(index, element)
    else if (previous) registerHit(index, null, previous)
  }, [index, registerHit])
  // A click selects; in the tab only a double-click (or Enter) opens or reveals, so a click never takes focus away from the list.
  // Each hit is an option, the tab stop on the selected one, which a screen reader announces as selected.
  // Its name is given whole: the parts Marked lays out would be read apart, in the middle of a word.
  const name = [displayText(label.text), displayText(path), definition && `${definition.line}: ${definition.before ? '…' : ''}${displayText(definition.preview)}${definition.after ? '…' : ''}`, more && `(${more})`].filter(Boolean).join(' ')
  return <li data-anchor-key={rowKey} role="presentation" className="object-search-hit">
    <div ref={bindRef} role="option" className="object-search-open" data-hit data-index={index} tabIndex={tabbable ? 0 : -1} aria-selected={selected} aria-label={name}
      title={hitOpenTitle(hit, pane)} onClick={() => { if (pane) onOpen(index); else onSelect(index) }} onDoubleClick={pane ? undefined : () => onOpen(index)}>
      <KindBadge kind={hit.object.kind} />
      <span className="object-search-name"><Marked text={label.text} range={label.range} approximate={hit.approximate} /></span>
      <span className="object-search-path">{displayText(path)}</span>
      {definition && <span className="object-search-line">
        <span className="object-search-line-number">{definition.line}:</span>
        <Marked text={definition.preview} range={definition.range} before={definition.before ? '…' : ''}
          after={(definition.after || more) && <>{definition.after && '…'}{more && <span className="object-search-more"> ({more})</span>}</>} />
      </span>}
    </div>
  </li>
})

export interface SearchPanelProps {
  /** The search's id in ObjectSearchService: a tab's document id, or `explorerSearchId`. */
  readonly searchId: string
  /** `tab`: the Search Objects tab, its hits filling the rest of it. `pane`: Object Explorer's box, its hits in a band above the
   *  tree, shown only while there is text. */
  readonly layout: 'tab' | 'pane'
  readonly inputRef?: Ref<HTMLInputElement>
  /** Escape in an empty box, or ↓ with no hits (the pane returns to its tree). */
  readonly onLeave?: () => void
  /** Controls after the scope (the tab's server picker). */
  readonly options?: ReactNode
  /** Compact inline controls beside the pane's search box (Object Explorer's Filter Settings and Group by Schema). */
  readonly inlineTools?: ReactNode
  /** A press on the search row and the lines under it, also beside their controls (the pane keeps the focus in its tree). */
  readonly onChromeMouseDown?: MouseEventHandler<HTMLDivElement>
}

/**
 * One object index search, as the Search Objects tab and Object Explorer's box both show it: the text with Match Case, Whole
 * Word and Use Regular Expression, the filters (names, definitions or both, and the object types), what the index holds, and the hits, which reveal
 * their object in Object Explorer, and whose context menu (search.hit.context) selects, scripts and copies it.
 */
export default function SearchPanel({ searchId, layout, inputRef, onLeave, options, inlineTools, onChromeMouseDown }: SearchPanelProps) {
  const workbench = useWorkbench()
  const { objectSearch, explorer, commands, platform, searchDetails } = workbench
  const pane = layout === 'pane'
  const state = useServiceSelector(objectSearch, snapshot => snapshot.documents[searchId])
  const paneSize = useServiceSelector(objectSearch, snapshot => pane ? snapshot.paneSize : undefined)
  const spanning = !!state?.allServers && !pane
  const connectionId = state?.connectionId
  const singleIndexEntry = useServiceSelector(objectSearch, snapshot => spanning || !connectionId ? undefined : snapshot.indexes[connectionId])
  const allIndexes = useServiceSelector(objectSearch, snapshot => spanning ? snapshot.indexes : undefined)
  const connectionList = useServiceSnapshot(workbench.connections)
  const liveServers = useMemo(() => connectionList.filter(isLiveConnection), [connectionList])
  const labels = useMemo(() => connectionLabels(liveServers), [liveServers])
  // Only the tab has a details pane, so Object Explorer's band reads nothing of it.
  const detailsHidden = useServiceSelector(searchDetails, details => layout !== 'tab' || details.hidden)
  const detailsShare = useServiceSelector(searchDetails, details => layout === 'tab' ? details.size : undefined)
  const body = useRef<HTMLDivElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLElement>(null)
  const [listNode, setListNode] = useState<HTMLElement | null>(null)
  const setListRef = useCallback((element: HTMLElement | null) => {
    list.current = element
    setListNode(prev => prev === element ? prev : element)
    const nextTop = element ? Math.round(element.scrollTop) : 0
    setScrollTop(prev => prev === nextTop ? prev : nextTop)
  }, [])
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(defaultViewportHeight)
  const [heightsVersion, setHeightsVersion] = useState(0)
  const measuredHeights = useRef(new Map<string, number>())
  const hitElements = useRef(new Map<number, HTMLElement>())
  const headElements = useRef(new Map<string, HTMLElement>())
  const pendingFocus = useRef<{ readonly kind: 'hit'; readonly index: number } | { readonly kind: 'head'; readonly connectionId: string } | null>(null)
  useEffect(() => {
    if (!listNode) return
    const sync = () => {
      const h = listNode.clientHeight
      if (h > 0) setViewportHeight(prev => Math.abs(prev - h) >= 1 ? h : prev)
    }
    sync()
    const observer = observeResize(listNode, sync)
    return () => observer.dispose()
  }, [listNode])
  // The selected hit (the one Enter or the arrows reached) stays in view in the list.
  const current = state?.current
  const onSelectHit = useCallback((index: number) => { objectSearch.pick(searchId, index) }, [objectSearch, searchId])
  const onOpenHit = useCallback((index: number) => {
    const document = objectSearch.getSnapshot().documents[searchId]
    const hit = document?.result?.hits[index], server = document && hitServer(document, index)
    if (!hit || !server) return
    objectSearch.pick(searchId, index)
    openHit(workbench, server, hit, pane)
  }, [objectSearch, searchId, workbench, pane])
  const onToggleGroup = useCallback((id: string) => { objectSearch.toggleGroup(searchId, id) }, [objectSearch, searchId])
  // Whether keyboard focus is on a hit (the list's focus and blur events keep it): a new answer that drops the focused hit hands
  // focus to the list's tab stop, or to the box when no hits are left, rather than leaving it on the page, where keys reach nothing.
  const focusInList = useRef(false)
  // The group header that has focus (All servers): it holds the list's tab stop while it does.
  const [focusedHead, setFocusedHead] = useState<string | undefined>(undefined)
  const focusedHeadRef = useRef<string | undefined>(undefined)
  const updateFocusedHead = (next: string | undefined) => {
    if (focusedHeadRef.current === next) return
    focusedHeadRef.current = next
    setFocusedHead(next)
  }
  // A hit's menu is for the hit it opens on, which it selects first, as Object Explorer's does; its Object Explorer commands read
  // the hit's own selection keys, not the tree's.
  const menuTarget = useMenuTarget<HTMLElement>(element => {
    const document = objectSearch.getSnapshot().documents[searchId], index = Number(element.getAttribute('data-index')), hit = document?.result?.hits[index]
    const server = document && hitServer(document, index)
    if (!document || !hit || !server) return null
    objectSearch.pick(searchId, index)
    return searchHitTarget(explorer, server, searchId, index, hit, layout === 'pane')
  })
  const registerHit = useCallback((index: number, element: HTMLElement | null, previous?: HTMLElement) => {
    if (element) {
      hitElements.current.set(index, element)
      menuTarget(element)
    } else if (!previous || hitElements.current.get(index) === previous) {
      hitElements.current.delete(index)
    }
  }, [menuTarget])
  const registerHead = useCallback((id: string, element: HTMLElement | null, previous?: HTMLElement) => {
    if (element) headElements.current.set(id, element)
    else if (!previous || headElements.current.get(id) === previous) headElements.current.delete(id)
  }, [])
  const focusInput = () => {
    pendingFocus.current = null
    root.current?.querySelector<HTMLElement>('[data-object-search-focus]')?.focus()
  }
  // The selected hit's identity: the list scrolls to the selection only when another hit is selected, so a search run again that
  // keeps the selection (at whatever index) leaves the list where the user scrolled it, focused or not.
  const selectedHit = current === undefined ? undefined : state?.result?.hits[current]
  const selectedServer = state && current !== undefined ? hitServer(state, current) : undefined
  const selectedKey = selectedHit && serverHitKey(selectedServer ?? '', selectedHit)
  const shownKey = useRef<string | undefined>(undefined)
  // Scroll anchor: keeps the top visible row steady while On disk subgroups above the viewport grow.
  const scrollAnchor = useRef<ScrollAnchor | null>(null)
  const askedKey = state?.asked ? JSON.stringify(state.asked) : undefined
  const askedKeyRef = useRef<string | undefined>(undefined)
  const shownJumpSeq = useRef<number | undefined>(undefined)
  const prevListData = useRef<{ readonly result: unknown; readonly collapsed: unknown; readonly servers: unknown }>({ result: undefined, collapsed: undefined, servers: undefined })
  const prevHeightsVersion = useRef(heightsVersion)
  // Build the positioned item + stop layout once per result/collapse/measured-height change (never on keystrokes or unrelated index ticks).
  const layoutModel = useMemo<SearchListLayout>(() => {
    const empty: SearchListLayout = {
      totalItems: 0, totalHeight: 0, singleItems: [], singleLocalByHit: new Map(), groups: [],
      stops: [], stopByHit: new Map(), stopByHead: new Map(), firstHitStop: undefined, headIds: [],
      anchors: [], anchorTopByKey: new Map()
    }
    if (!state) return empty
    const measured = measuredHeights.current
    const seenRowKeys = new Map<string, number>()
    const nextRowKey = (server: string, hit: ObjectSearchHit) => {
      const baseKey = serverHitKey(server, hit)
      const seen = seenRowKeys.get(baseKey) ?? 0
      seenRowKeys.set(baseKey, seen + 1)
      return seen === 0 ? baseKey : `${baseKey}#${seen}`
    }
    const rowHeight = (rowKey: string, hit: ObjectSearchHit) => measured.get(rowKey) ?? estimateHitHeight(hit, pane)
    const stops: LogicalStop[] = []
    const stopByHit = new Map<number, number>()
    const stopByHead = new Map<string, number>()
    const anchors: AnchorEntry[] = []
    const anchorTopByKey = new Map<string, number>()
    const addAnchor = (key: string, top: number, height: number) => {
      anchors.push({ key, top, height })
      anchorTopByKey.set(key, top)
    }
    let firstHitStop: number | undefined
    if (spanning) {
      // The query itself is wrong (an invalid regular expression): every server says the same, and the status line says it once.
      const groups = refusedQuery(state.result) ? [] : serverGroups(state)
      const collapsedSet = new Set(state.collapsed ?? [])
      const groupLayouts: GroupLayout[] = []
      const headIds: string[] = []
      let y = 0, totalItems = 0
      for (const group of groups) {
        const expanded = !collapsedSet.has(group.connectionId)
        const controls = `${searchId}-group-${group.connectionId}`
        const headH = measured.get(`head:${group.connectionId}`) ?? groupHeadHeight
        headIds.push(group.connectionId)
        stopByHead.set(group.connectionId, stops.length)
        stops.push({ kind: 'head', connectionId: group.connectionId, expanded, top: y, height: headH })
        if (!expanded) addAnchor(`group:${group.connectionId}`, y, headH)
        y += headH
        const ulTop = y
        const items: ListRowItem[] = []
        const localByHit = new Map<number, number>()
        let localY = 0
        if (expanded) {
          const gColdStart = group.coldStart ?? group.hits.length
          const gColdCount = Math.max(0, group.hits.length - gColdStart)
          const gShowCold = gColdCount > 0 || !!group.coldScanning
          for (let offset = 0; offset < gColdStart; offset++) {
            const hit = group.hits[offset]!, index = group.start + offset
            const rowKey = nextRowKey(group.connectionId, hit)
            const h = rowHeight(rowKey, hit)
            localByHit.set(index, items.length)
            items.push({ kind: 'hit', hit, index, server: group.connectionId, rowKey, top: localY, height: h })
            addAnchor(rowKey, ulTop + localY, h)
            if (firstHitStop === undefined) firstHitStop = stops.length
            stopByHit.set(index, stops.length)
            stops.push({ kind: 'hit', index, connectionId: group.connectionId, top: ulTop + localY, height: h })
            localY += h
          }
          if (gShowCold) {
            const key = `cold-head:${group.connectionId}`
            const h = measured.get(key) ?? coldHeadHeight
            items.push({ kind: 'coldHead', rowKey: key, coldCount: gColdCount, scanning: !!group.coldScanning, done: group.coldUnitsDone ?? 0, total: group.coldUnitsTotal ?? 0, subhead: true, top: localY, height: h })
            addAnchor(key, ulTop + localY, h)
            localY += h
          }
          for (let offset = gColdStart; offset < group.hits.length; offset++) {
            const hit = group.hits[offset]!, index = group.start + offset
            const rowKey = nextRowKey(group.connectionId, hit)
            const h = rowHeight(rowKey, hit)
            localByHit.set(index, items.length)
            items.push({ kind: 'hit', hit, index, server: group.connectionId, rowKey, top: localY, height: h })
            addAnchor(rowKey, ulTop + localY, h)
            if (firstHitStop === undefined) firstHitStop = stops.length
            stopByHit.set(index, stops.length)
            stops.push({ kind: 'hit', index, connectionId: group.connectionId, top: ulTop + localY, height: h })
            localY += h
          }
          totalItems += items.length
          y += localY
          const moreCount = group.result && group.result.total > group.hits.length ? group.result.total - group.hits.length : 0
          if (moreCount > 0) y += groupMoreHeight
          groupLayouts.push({ group, expanded, controls, ulTop, ulHeight: localY, items, localByHit, moreCount })
        } else {
          groupLayouts.push({ group, expanded, controls, ulTop, ulHeight: 0, items, localByHit, moreCount: 0 })
        }
      }
      return { totalItems, totalHeight: y, singleItems: [], singleLocalByHit: new Map(), groups: groupLayouts, stops, stopByHit, stopByHead, firstHitStop, headIds, anchors, anchorTopByKey }
    }
    const hits = state.result?.hits ?? []
    const singleColdStart = !pane ? (state.coldStart ?? hits.length) : hits.length
    const singleColdCount = Math.max(0, hits.length - singleColdStart)
    const showSingleCold = !pane && (singleColdCount > 0 || !!state.coldScanning)
    const singleItems: ListRowItem[] = []
    const singleLocalByHit = new Map<number, number>()
    let y = 0
    for (let index = 0; index < singleColdStart; index++) {
      const hit = hits[index]!, rowKey = nextRowKey(state.connectionId, hit), h = rowHeight(rowKey, hit)
      singleLocalByHit.set(index, singleItems.length)
      singleItems.push({ kind: 'hit', hit, index, server: state.connectionId, rowKey, top: y, height: h })
      addAnchor(rowKey, y, h)
      if (firstHitStop === undefined) firstHitStop = stops.length
      stopByHit.set(index, stops.length)
      stops.push({ kind: 'hit', index, connectionId: state.connectionId, top: y, height: h })
      y += h
    }
    if (showSingleCold) {
      const h = measured.get('cold-head') ?? coldHeadHeight
      singleItems.push({ kind: 'coldHead', rowKey: 'cold-head', coldCount: singleColdCount, scanning: !!state.coldScanning, done: state.coldUnitsDone ?? 0, total: state.coldUnitsTotal ?? 0, subhead: false, top: y, height: h })
      addAnchor('cold-head', y, h)
      y += h
    }
    for (let index = singleColdStart; index < hits.length; index++) {
      const hit = hits[index]!, rowKey = nextRowKey(state.connectionId, hit), h = rowHeight(rowKey, hit)
      singleLocalByHit.set(index, singleItems.length)
      singleItems.push({ kind: 'hit', hit, index, server: state.connectionId, rowKey, top: y, height: h })
      addAnchor(rowKey, y, h)
      if (firstHitStop === undefined) firstHitStop = stops.length
      stopByHit.set(index, stops.length)
      stops.push({ kind: 'hit', index, connectionId: state.connectionId, top: y, height: h })
      y += h
    }
    return { totalItems: singleItems.length, totalHeight: y, singleItems, singleLocalByHit, groups: [], stops, stopByHit, stopByHead, firstHitStop, headIds: [], anchors, anchorTopByKey }
  }, [spanning, pane, searchId, state?.connectionId, state?.result, state?.coldStart, state?.coldScanning, state?.coldUnitsDone, state?.coldUnitsTotal, state?.servers, state?.collapsed, heightsVersion])
  const virtualized = layoutModel.totalItems > searchVirtualThreshold
  const scrollStopIntoView = (stop: LogicalStop) => {
    const el = list.current
    if (!el) return
    const vh = el.clientHeight > 0 ? el.clientHeight : defaultViewportHeight
    const cur = el.scrollTop
    const topInset = spanning && stop.kind === 'hit' ? (measuredHeights.current.get(`head:${stop.connectionId}`) ?? groupHeadHeight) : 0
    let next = cur
    if (stop.top < cur + topInset) next = Math.max(0, stop.top - topInset)
    else if (stop.top + stop.height > cur + vh) next = Math.max(0, stop.top + stop.height - vh)
    if (next !== cur) {
      el.scrollTop = next
      if (virtualized) setScrollTop(next)
    }
  }
  useLayoutEffect(() => {
    const hits = list.current
    const dataChanged = prevListData.current.result !== state?.result || prevListData.current.collapsed !== state?.collapsed || prevListData.current.servers !== state?.servers
    prevListData.current = { result: state?.result, collapsed: state?.collapsed, servers: state?.servers }
    const heightsChanged = prevHeightsVersion.current !== heightsVersion
    prevHeightsVersion.current = heightsVersion
    const queryChanged = askedKey !== askedKeyRef.current
    askedKeyRef.current = askedKey
    if (queryChanged) {
      pendingFocus.current = null
      scrollAnchor.current = null
      measuredHeights.current.clear()
      if (hits && hits.scrollTop !== 0) hits.scrollTop = 0
      setScrollTop(0)
    }
    // Complete any deferred focus onto a newly mounted virtualized stop, or clear if the target vanished from layoutModel.
    if (pendingFocus.current) {
      const target = pendingFocus.current
      const exists = target.kind === 'hit' ? layoutModel.stopByHit.has(target.index) : layoutModel.stopByHead.has(target.connectionId)
      if (!exists) {
        pendingFocus.current = null
      } else {
        const dom = target.kind === 'hit' ? hitElements.current.get(target.index) : headElements.current.get(target.connectionId)
        if (dom) {
          pendingFocus.current = null
          dom.focus({ preventScroll: true })
        }
      }
    }
    const focused = !!hits && hits.contains(hits.ownerDocument.activeElement)
    const selectionChanged = current !== undefined && (selectedKey !== shownKey.current || state?.jumpSeq !== shownJumpSeq.current)
    if (selectionChanged) {
      scrollAnchor.current = null
      const stopIndex = layoutModel.stopByHit.get(current)
      const targetStop = stopIndex !== undefined ? layoutModel.stops[stopIndex] : undefined
      if (virtualized && targetStop) scrollStopIntoView(targetStop)
      else hitElements.current.get(current)?.scrollIntoView(pane && !focused ? withinHits : { block: 'nearest' })
    } else if (!queryChanged && (dataChanged || heightsChanged)) {
      if (virtualized) {
        if (hits && scrollAnchor.current && hits.scrollTop > 0) {
          const newTop = layoutModel.anchorTopByKey.get(scrollAnchor.current.key)
          if (newTop !== undefined) {
            const nextTop = Math.max(0, Math.round(newTop - scrollAnchor.current.offset))
            if (Math.abs(nextTop - hits.scrollTop) >= 1) {
              hits.scrollTop = nextTop
              const appliedTop = Math.round(hits.scrollTop)
              setScrollTop(prev => prev === appliedTop ? prev : appliedTop)
            }
          }
        }
      } else if (dataChanged) {
        applyScrollAnchor(hits, scrollAnchor.current)
      }
    }
    if (dataChanged || queryChanged || heightsChanged || selectionChanged) {
      scrollAnchor.current = virtualized
        ? captureLogicalAnchor(layoutModel.anchors, hits ? Math.round(hits.scrollTop) : 0)
        : captureScrollAnchor(hits)
    }
    shownKey.current = selectedKey
    shownJumpSeq.current = state?.jumpSeq
    // Measure mounted rows & group headers once layout exists so variable-height hits and Compact/Comfortable densities stay pixel-accurate.
    if (virtualized && hits && hits.clientHeight > 0) {
      let changed = false
      for (const [, el] of hitElements.current) {
        const li = el.parentElement
        const key = li?.dataset.anchorKey
        const h = li?.offsetHeight ?? 0
        if (key && h > 0) {
          const prev = measuredHeights.current.get(key)
          if (prev === undefined || Math.abs(prev - h) >= 1) {
            measuredHeights.current.set(key, h)
            changed = true
          }
        }
      }
      for (const [id, el] of headElements.current) {
        const h = el.parentElement?.offsetHeight || el.offsetHeight
        if (h > 0) {
          const key = `head:${id}`
          const prev = measuredHeights.current.get(key)
          if (prev === undefined || Math.abs(prev - h) >= 1) {
            measuredHeights.current.set(key, h)
            changed = true
          }
        }
      }
      if (changed) setHeightsVersion(v => v + 1)
    }
    if (!focusInList.current || focused || !dataChanged) return
    const fallbackHit = current !== undefined ? hitElements.current.get(current) : undefined
    const firstHitIndex = layoutModel.firstHitStop !== undefined ? (layoutModel.stops[layoutModel.firstHitStop] as Extract<LogicalStop, { kind: 'hit' }>).index : undefined
    const fallbackEl = fallbackHit ?? (firstHitIndex !== undefined ? hitElements.current.get(firstHitIndex) : undefined) ?? (layoutModel.headIds[0] !== undefined ? headElements.current.get(layoutModel.headIds[0]) : undefined)
    if (fallbackEl) fallbackEl.focus()
    else if (layoutModel.stops.length > 0) {
      const firstStop = layoutModel.stops[0]!
      scrollStopIntoView(firstStop)
      pendingFocus.current = firstStop.kind === 'hit' ? { kind: 'hit', index: firstStop.index } : { kind: 'head', connectionId: firstStop.connectionId }
    } else {
      focusInList.current = false
      focusInput()
    }
  }, [current, selectedKey, askedKey, state?.jumpSeq, state?.result, state?.collapsed, state?.coldScanning, state?.servers, scrollTop, virtualized, layoutModel])
  // The tab's details pane follows the selection (and reads it once the selection settles), on the hit's own server; Object
  // Explorer's band has none.
  useEffect(() => {
    if (layout === 'tab' && state) searchDetails.show(searchId, selectedServer ?? state.connectionId, selectedHit)
  }, [layout, searchId, state?.connectionId, selectedServer, selectedHit, detailsHidden])
  // Object Explorer's band opens with the first answer or, for a slow search, with the progress message.
  // Once open, it can grow for taller answers but never gives room back to the tree until cleared or resized by hand.
  const searching = pane && !!state?.text.trim(), unanswered = searching && !state.result && !state.error
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!unanswered) { setOpen(searching); return }
    if (open) return
    const timer = setTimeout(() => setOpen(true), slowAnswerMs)
    return () => clearTimeout(timer)
  }, [searching, unanswered, open])
  const showHits = !pane || (searching && (!unanswered || open))
  const autoBand = pane && showHits && paneSize === undefined
  useLayoutEffect(() => {
    const band = root.current
    if (!autoBand || !band) return
    holdBandHeight(band)
    const observer = observeResize(band, () => holdBandHeight(band))
    return () => {
      observer.dispose()
      band.style.removeProperty('--search-band-height')
    }
  }, [autoBand])
  if (!state) return null
  // The engines searched (every connected server's with All servers): their type chips show.
  const providers = searchProviders(connectionList.filter(connection => isLiveConnection(connection) && (!!state.allServers || connection.id === state.connectionId)))
  const entry = singleIndexEntry
  const indexes = spanning ? allIndexes ?? emptyIndexes : entry ? { [state.connectionId]: entry } : emptyIndexes
  const result = state.result
  const set = (patch: Partial<SearchQueryState>) => objectSearch.setQuery(searchId, patch)
  const toggle = (key: 'caseSensitive' | 'wholeWord' | 'regex' | 'fuzzy' | 'ignoreDeclaration', label: string, icon: 'case-sensitive' | 'whole-word' | 'regex' | 'fuzzy-match' | 'references', title = label) => {
    // Fuzzy Match keeps its setting while Regex is on, and Ignore Object Declaration keeps its setting while scope is Names.
    const off = (key === 'fuzzy' && state.regex) || (key === 'ignoreDeclaration' && state.scope === 'names')
    return <button type="button" className="icon-button object-search-toggle" aria-pressed={state[key] && !off} aria-label={label} title={title} disabled={off} onClick={() => set({ [key]: !state[key] })}><Icon name={icon} /></button>
  }
  const optionsActive = state.caseSensitive || state.wholeWord || state.regex || state.fuzzy || (!state.ignoreDeclaration && state.scope !== 'names')
  /** Copy on a focused hit (its key, or Edit › Copy's copy event) copies the hit's name; hits have no text to select. */
  const copyName = (event: { preventDefault(): void }) => {
    event.preventDefault()
    objectSearch.markInteracted(searchId)
    void commands.execute('search.copyName', undefined, 'keybinding')
  }
  /** Focuses a logical stop (scrolling & deferring focus if virtualized off-screen); a hit is selected too. */
  const moveToStop = (stop: LogicalStop | undefined) => {
    if (!stop) return
    objectSearch.markInteracted(searchId)
    if (stop.kind === 'hit') objectSearch.pick(searchId, stop.index)
    if (virtualized) {
      scrollStopIntoView(stop)
      // The list handles its own scrolling, but a very short pane may still be showing the controls above it.
      if (pane) list.current?.scrollIntoView({ block: 'nearest' })
    }
    const dom = stop.kind === 'hit' ? hitElements.current.get(stop.index) : headElements.current.get(stop.connectionId)
    if (dom) {
      pendingFocus.current = null
      dom.focus({ preventScroll: virtualized })
      if (!virtualized) dom.scrollIntoView({ block: 'nearest' })
    } else {
      pendingFocus.current = stop.kind === 'hit' ? { kind: 'hit', index: stop.index } : { kind: 'head', connectionId: stop.connectionId }
    }
  }
  const effectiveViewport = (list.current?.clientHeight ?? 0) > 0 ? list.current!.clientHeight : viewportHeight
  const currentScrollTop = list.current?.scrollTop ?? scrollTop
  /** Walks `layoutModel.stops` from `at` on a walking key (stopForKey), or returns to the input above stop 0. */
  const walkStop = (at: number, key: string): boolean => {
    const to = stopForKey(layoutModel.stops.length, at, key, direction => pageFromLogical(layoutModel.stops, at, direction, currentScrollTop, effectiveViewport))
    if (to === undefined) return false
    if (to < 0) focusInput()
    else moveToStop(layoutModel.stops[to])
    return true
  }
  const onInputKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey || (event.shiftKey && !(pane && event.key === 'Enter'))) return
    // In Object Explorer's box Enter reveals the next hit (Shift+Enter the one before) in the tree below and keeps focus here,
    // so Enter again goes on to the next one. The tab's Enter searches at once; its hits reveal with Enter or a double-click.
    if (event.key === 'Enter' && state.text.trim() && pane) void objectSearch.step(searchId, event.shiftKey ? -1 : 1).then(hit => { if (hit) openHit(workbench, state.connectionId, hit, true) }, onUnexpectedError)
    else if (event.key === 'Enter' && state.text.trim()) void objectSearch.search(searchId)
    else if (event.key === 'ArrowDown' && layoutModel.stops.length > 0) {
      // M25: reach the selected hit, else first shown hit, else first collapsed group header in All-Servers mode.
      const selectedStop = current !== undefined ? layoutModel.stopByHit.get(current) : undefined
      const targetIndex = selectedStop ?? layoutModel.firstHitStop ?? 0
      moveToStop(layoutModel.stops[targetIndex])
    }
    else if (event.key === 'Escape' && state.text) set({ text: '' })
    else if (onLeave && (event.key === 'Escape' || event.key === 'ArrowDown' || event.key === 'Enter')) onLeave()
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  /** A group header, as a tree grid's group row: ↑ and ↓ walk the stops, ← collapses, → expands (or, expanded, goes to the
   *  first hit), Home and End go to the first and last stop and the Page keys a page of stops, as they do on a hit, Escape
   *  returns to the box; Enter and Space are the button's own. */
  const onHeadKey = (event: KeyboardEvent<HTMLElement>, head: HTMLElement) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const headId = head.dataset.groupHead!
    const at = layoutModel.stopByHead.get(headId)
    if (at === undefined) return
    const expanded = head.getAttribute('aria-expanded') === 'true'
    const below = layoutModel.stops[at + 1]
    const hitBelow = below?.kind === 'hit' ? below : undefined
    if (walkStop(at, event.key)) { /* Moved. */ }
    else if (event.key === 'ArrowLeft') { if (expanded) objectSearch.toggleGroup(searchId, headId) }
    else if (event.key === 'ArrowRight') { if (!expanded) objectSearch.toggleGroup(searchId, headId); else moveToStop(hitBelow) }
    else if (event.key === 'Escape') focusInput()
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  const onListKey = (event: KeyboardEvent<HTMLElement>) => {
    const targetEl = event.target as HTMLElement
    const head = spanning ? targetEl.closest<HTMLElement>('[data-group-head]') : null
    if (head) { onHeadKey(event, head); return }
    if (targetEl.dataset.hit === undefined) return
    const hitIndex = Number(targetEl.dataset.index)
    const at = layoutModel.stopByHit.get(hitIndex)
    if (at === undefined) return
    if (isCopyKey(event, platform)) { copyName(event); return }
    // Shift+Enter reveals too, as in the box (where it goes back a hit).
    if (event.ctrlKey || event.metaKey || event.altKey || (event.shiftKey && event.key !== 'Enter')) return
    if (event.key === 'Enter' || event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') focusInput()
      else onOpenHit(hitIndex)
      return
    }
    // All servers: ← on a hit jumps to its own group header.
    if (spanning && event.key === 'ArrowLeft') {
      const stop = layoutModel.stops[at]!
      const headAt = layoutModel.stopByHead.get(stop.connectionId)
      if (headAt !== undefined) moveToStop(layoutModel.stops[headAt])
      event.preventDefault()
      return
    }
    if (walkStop(at, event.key)) event.preventDefault()
  }
  const asked = !!(result && state.asked?.text)
  // An All servers search on its way shows what has landed, its pending servers named, once one server has answered.
  const landing = spanning && !!state.servers?.some(answer => answer.pending) && state.servers.some(answer => !answer.pending)
  const refused = refusedQuery(result)
  // The box is marked only for the text in it, not for the last answer's once that is corrected.
  const invalid = !!refused && !state.error && state.asked?.text === state.text && state.asked.regex === state.regex
  const summary = landing && !state.error ? refused ?? allServersSummary(state, indexes)
    : state.requestId ? 'Searching…'
    : state.error ? state.error
    : refused || result?.problem && !spanning ? result!.problem!
    : spanning && result && asked ? allServersSummary(state, indexes)
    : result && asked ? `${count(result.total, 'result')}${result.total > result.hits.length ? `, showing ${numbers.format(result.hits.length)}` : ''}${state.coldScanning ? ` · scanning on disk (${numbers.format(state.coldUnitsDone ?? 0)} of ${numbers.format(state.coldUnitsTotal ?? 0)})…` : ''}${result.changedDatabases ? ` · ${changedDatabaseSummary(result.changedDatabases, entry)}` : ''}${result.partial ? ' (the search stopped early; narrow it to see everything)' : ''} · ${numbers.format(result.elapsedMs)} ms`
    : ''
  const index = entry?.status ?? result?.index
  const serverLabel = (connectionId: string) => labels.get(connectionId)?.shortLabel ?? state.servers?.find(answer => answer.connectionId === connectionId)?.label ?? connectionId
  const indexText = spanning ? allIndexesSummary(Object.values(indexes), serverLabel) : indexSummary(entry, index)
  // In Object Explorer's band, progress and an incomplete index stay visible and a healthy index's detail is a click away; the
  // tab (All servers included, which is tab only) always shows the line, naming each server whose index leaves objects out.
  const indexNotice = indexIncomplete(entry, index)
  // Builds still running say nothing yet: what they leave out is known when they end.
  const finishedStatuses = spanning ? Object.values(indexes).map(item => item.requestId ? undefined : item.status) : entry?.requestId ? [] : [index]
  const memoryNote = indexMemoryNote(finishedStatuses)
  const diskNote = indexDiskNote(finishedStatuses)
  const openDiskLimit = () => { void commands.execute('preferences.options', { setting: 'objectExplorer.search.diskLimitMiB' }, 'toolbar') }
  const diskLimitButton = diskNote ? <> <button type="button" className="object-search-link" onClick={openDiskLimit}>Open {settingDef('objectExplorer.search.diskLimitMiB').label}</button></> : null
  const unbuilt = unindexedServers(spanning ? workbench.connections.live().map(connection => connection.id) : workbench.connections.isLive(state.connectionId) ? [state.connectionId] : [],
    indexes, spanning ? undefined : result?.index)
  const buildIndex = unbuilt.length ? <> <button type="button" className="object-search-build" onClick={() => { for (const id of unbuilt) objectSearch.build(id) }}>{unbuilt.length > 1 ? 'Build Indexes' : 'Build Index'}</button></> : null
  const paneSummary = result && asked && !state.requestId && !state.error && !result.problem && !result.partial
    ? `${count(result.total, 'result')} · ${indexedCount(result.index)}` : summary
  // Object Explorer's band searches the server of the tree's selection, which it names once there is another it could be. What is
  // wrong with the query is no server's.
  const searched = pane && liveServers.length > 1 && (!refused || state.requestId || state.error) ? workbench.connections.get(state.connectionId) : undefined
  const briefName = (server: { readonly displayName?: string; readonly server: string }) => server.displayName || serverNameParts(server.server).name
  // Beside a server of the same short name it is the whole address: only the domain tells the two apart.
  const sharesName = searched && !searched.displayName && liveServers.some(server => server.server !== searched.server && briefName(server).toLowerCase() === briefName(searched).toLowerCase())
  const selected = searched && labels.get(searched.id)
  const searchedName = searched && (sharesName || searched.displayName || selected && selected.shortLabel !== searched.server
    ? { start: displayText(selected?.shortLabel ?? searched.server), end: '' } : nameEnds(displayText(briefName(searched))))
  const searchedTitle = searched && [...new Set([selected?.shortLabel ?? searched.server, searched.server])].map(displayText).concat(selected?.detail ? [displayText(selected.detail)] : []).join('\n')
  // Object Explorer's band: a splitter under the hits sizes it; until it moves the band sizes by its content.
  const sized = pane && showHits && paneSize !== undefined
  const fitBand = () => {
    const band = root.current
    if (autoBand && band) {
      // Double-click also fits a shorter answer when the splitter has never been dragged.
      band.style.removeProperty('--search-band-height')
      holdBandHeight(band)
    } else objectSearch.setPaneSize(undefined)
  }
  const share = () => {
    const band = root.current, box = band && paneBox(band)
    return band && box && box.height > 0 ? band.getBoundingClientRect().height / box.height : paneBandLimits.minimum
  }
  const drag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const band = root.current
    if (event.button !== 0 || !band) return
    event.preventDefault()
    const target = event.currentTarget, pointer = event.pointerId
    target.setPointerCapture(pointer)
    const move = (moved: PointerEvent) => {
      const box = paneBox(band)
      if (moved.pointerId === pointer && box) objectSearch.setPaneSize(paneBandDrag(moved.clientY, band.getBoundingClientRect().top, box.top, box.bottom))
    }
    const end = (ended: PointerEvent) => {
      if (ended.pointerId !== pointer) return
      target.removeEventListener('pointermove', move)
      for (const type of dragEnds) target.removeEventListener(type, end)
    }
    target.addEventListener('pointermove', move)
    for (const type of dragEnds) target.addEventListener(type, end)
  }
  const showDetails = !pane && !detailsHidden
  const detailsSize = detailsShare ?? searchDetailsLimits.initial
  const dragDetails = (event: ReactPointerEvent<HTMLDivElement>) => {
    const host = body.current
    if (event.button !== 0 || !host) return
    event.preventDefault()
    const target = event.currentTarget, pointer = event.pointerId
    target.setPointerCapture(pointer)
    const move = (moved: PointerEvent) => {
      const box = host.getBoundingClientRect()
      if (moved.pointerId === pointer) searchDetails.setSize(detailsDrag(moved.clientX, box.left, box.right))
    }
    const end = (ended: PointerEvent) => {
      if (ended.pointerId !== pointer) return
      target.removeEventListener('pointermove', move)
      for (const type of dragEnds) target.removeEventListener(type, end)
    }
    target.addEventListener('pointermove', move)
    for (const type of dragEnds) target.addEventListener(type, end)
  }
  const detailsSashKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const next = detailsKey(detailsSize, event.key)
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    searchDetails.setSize(next)
  }
  const splitterKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      fitBand()
      return
    }
    const next = paneBandKey(paneSize ?? share(), event.key)
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    objectSearch.setPaneSize(next)
  }
  // One tab stop for the list (matching listTabStop in O(1)): the focused header, the selected hit, the first shown hit, or the first header.
  const tabStopHead = spanning && focusedHead !== undefined && layoutModel.stopByHead.has(focusedHead) ? focusedHead : undefined
  const tabStop = tabStopHead !== undefined ? undefined
    : current !== undefined && layoutModel.stopByHit.has(current) ? current
    : layoutModel.firstHitStop !== undefined ? (layoutModel.stops[layoutModel.firstHitStop] as Extract<LogicalStop, { kind: 'hit' }>).index : undefined
  const activeHeadStop = tabStopHead ?? (tabStop === undefined ? layoutModel.headIds[0] : undefined)
  const renderItem = (item: ListRowItem) => item.kind === 'hit'
    ? <SearchHitRow key={item.rowKey} hit={item.hit} index={item.index} rowKey={item.rowKey} selected={item.index === current} tabbable={item.index === tabStop} pane={pane}
      registerHit={registerHit} onSelect={onSelectHit} onOpen={onOpenHit} />
    : <li key={item.rowKey} data-anchor-key={item.rowKey} role="presentation" className={`object-search-cold-head${item.subhead ? ' object-search-cold-subhead' : ''}`}>
      <Icon name="database" />
      <span className="object-search-cold-title">On disk</span>
      {item.coldCount > 0 && <span className="object-search-cold-count">{count(item.coldCount, 'result')}</span>}
      {item.scanning && <span className="object-search-cold-progress">Scanning {numbers.format(item.done)} of {numbers.format(item.total)}…</span>}
    </li>
  const renderItems = (items: readonly ListRowItem[], totalHeight: number, containerOffset: number, pinnedLocalIndex: number | undefined): ReactNode => {
    if (!virtualized) return items.map(renderItem)
    const viewTop = scrollTop
    const viewBottom = viewTop + viewportHeight
    const win = sliceVirtualWindow(items, totalHeight, containerOffset, viewTop, viewBottom, virtualOverscan, pinnedLocalIndex)
    // Keep both spacers mounted around all rendered rows so a focused row crossing win.first/win.last never triggers insertBefore (which blurs in Chromium).
    const nodes: ReactNode[] = [<li key="__pad-top" aria-hidden="true" role="presentation" style={{ height: win.topPad }} />]
    if (win.pinnedBefore !== undefined) nodes.push(renderItem(items[win.pinnedBefore]!))
    for (let i = win.first; i < win.last; i++) nodes.push(renderItem(items[i]!))
    if (win.pinnedAfter !== undefined) nodes.push(renderItem(items[win.pinnedAfter]!))
    nodes.push(<li key="__pad-bot" aria-hidden="true" role="presentation" style={{ height: win.bottomPad }} />)
    return nodes
  }
  const listEvents = {
    onKeyDown: onListKey,
    onScroll: () => {
      const element = list.current
      if (!element) return
      const nextTop = Math.round(element.scrollTop)
      if (nextTop > 0) objectSearch.markInteracted(searchId)
      if (virtualized) {
        setScrollTop(prev => prev === nextTop ? prev : nextTop)
        scrollAnchor.current = captureLogicalAnchor(layoutModel.anchors, nextTop)
      } else {
        scrollAnchor.current = captureScrollAnchor(element)
      }
    },
    onCopy: (event: { target: EventTarget; preventDefault(): void }) => { if ((event.target as HTMLElement | null)?.closest?.('[data-hit]')) copyName(event) },
    onFocus: (event: { target: EventTarget }) => {
      focusInList.current = true
      objectSearch.listFocused(searchId, true)
      updateFocusedHead((event.target as HTMLElement).dataset?.groupHead)
    },
    onBlur: (event: { relatedTarget: EventTarget | null; currentTarget: HTMLElement; target: EventTarget }) => {
      const next = event.relatedTarget
      if (next && event.currentTarget.contains(next as Node)) return
      updateFocusedHead(undefined)
      // A hit a new answer removes may blur as it goes; focus that leaves with its element is still the list's, for the
      // effect above to hand on.
      const left = event.target as Node
      queueMicrotask(() => {
        if (pendingFocus.current) return
        if (left.isConnected) { focusInList.current = false; objectSearch.listFocused(searchId, false) }
      })
    }
  }
  const pinHitIndex = focusInList.current ? current : undefined
  const hitsView = asked && !result!.problem && !(spanning && state.servers?.some(answer => answer.result?.problem)) && result!.hits.length === 0 && !state.requestId && !state.coldScanning
    ? <EmptyState icon={pane ? undefined : 'search'} title="No objects match" detail={noMatchDetail(Object.values(indexes), state.types.length > 0)} />
    : spanning
      // Each server's hits are a list of their own, named by the server, below a header that collapses it; the arrows walk
      // every shown hit, across the groups. Each server keeps its own On disk subgroup below its hot hits.
      ? <div ref={setListRef} data-search-hits className="object-search-hits object-search-groups" {...listEvents}>
        {layoutModel.groups.map(({ group, expanded, controls, ulTop, ulHeight, items, localByHit, moreCount }) => {
          const connection = connectionList.find(item => item.id === group.connectionId)
          const pinnedLocal = pinHitIndex !== undefined ? localByHit.get(pinHitIndex) : undefined
          return <section key={group.connectionId} data-anchor-key={!expanded ? `group:${group.connectionId}` : undefined} className="object-search-group">
            <GroupHead group={group} color={connection?.color} environment={connection?.options.environment} note={groupNote(group, indexes[group.connectionId])}
              expanded={expanded} controls={controls} tabbable={activeHeadStop === group.connectionId} onToggle={onToggleGroup} registerHead={registerHead} />
            {expanded && items.length > 0 && <ul id={controls} role="listbox" className="object-search-group-hits" aria-label={`Results on ${group.label}`}>
              {renderItems(items, ulHeight, ulTop, pinnedLocal)}
            </ul>}
            {expanded && moreCount > 0 && <p className="object-search-group-more">… {numbers.format(moreCount)} more</p>}
          </section>
        })}
      </div>
      : <ul ref={setListRef} role="listbox" data-search-hits className="object-search-hits" aria-label={pane ? 'Search Results' : 'Results'} {...listEvents}>
        {renderItems(layoutModel.singleItems, layoutModel.totalHeight, 0, pinHitIndex !== undefined ? layoutModel.singleLocalByHit.get(pinHitIndex) : undefined)}
      </ul>
  const openPaneInTab = () => {
    try {
      objectSearch.open(state.connectionId, state.text, false, undefined, state.fuzzy, {
        scope: state.scope, types: state.types, caseSensitive: state.caseSensitive, wholeWord: state.wholeWord, regex: state.regex, ignoreDeclaration: state.ignoreDeclaration
      })
    } catch (error) { commands.reportError(error instanceof Error ? error.message : 'Search Objects could not open.') }
  }
  return <div ref={root} className={`object-search object-search-${layout}`} data-sized={sized ? '' : undefined} data-hits={pane && showHits ? '' : undefined} style={sized ? { height: `${paneSize! * 100}%` } : undefined}>
    <div className="object-search-query" onMouseDown={event => {
      if (!list.current?.contains(event.target as Node)) onChromeMouseDown?.(event)
    }}>
      <div className="object-search-bar">
        <SearchField inputRef={inputRef} className="object-search-field" landmark data-object-search-focus label={pane ? 'Search in Object Explorer' : 'Search Objects'} placeholder={state.regex ? 'Regular expression' : pane ? 'Search Objects' : 'Object name or text in definitions'}
          maxLength={objectSearchLimits.text} spellCheck={false} autoComplete="off" value={state.text} aria-invalid={invalid || undefined} onChange={text => set({ text })} onKeyDown={onInputKey}>
          {pane ? <SearchPopover label={`Search options${optionsActive ? ': active' : ''}`} title="Search options" icon="settings-gear" compact active={optionsActive}>
            {(['caseSensitive', 'wholeWord', 'regex'] as const).map((key, index) => <label key={key} className="object-search-check">
              <input type="checkbox" checked={state[key]} onChange={() => set({ [key]: !state[key] })} /><span>{['Match case', 'Match whole word', 'Use regular expression'][index]}</span>
            </label>)}
            <label className="object-search-check" title={fuzzyTitle}>
              <input type="checkbox" checked={state.fuzzy && !state.regex} disabled={state.regex} onChange={() => set({ fuzzy: !state.fuzzy })} /><span>Fuzzy match</span>
            </label>
            <label className="object-search-check" title={ignoreDeclarationTitle}>
              <input type="checkbox" checked={state.ignoreDeclaration && state.scope !== 'names'} disabled={state.scope === 'names'} onChange={() => set({ ignoreDeclaration: !state.ignoreDeclaration })} /><span>Ignore object declaration</span>
            </label>
          </SearchPopover> : <>{toggle('caseSensitive', 'Match Case', 'case-sensitive')}{toggle('wholeWord', 'Match Whole Word', 'whole-word')}{toggle('regex', 'Use Regular Expression', 'regex')}{toggle('fuzzy', fuzzyLabel, 'fuzzy-match', fuzzyTitle)}{toggle('ignoreDeclaration', ignoreDeclarationLabel, 'references', ignoreDeclarationTitle)}</>}
        </SearchField>
        {pane && inlineTools}
      </div>
      {!pane && !spanning && state.database !== undefined && <DatabaseScope database={state.database} onClear={() => { focusInput(); set({ database: undefined }) }} />}
      {!pane && !spanning && state.project !== undefined && <BigQueryScope project={state.project} dataset={state.dataset} onClear={() => { focusInput(); set({ project: undefined, dataset: undefined }) }} />}
      {showHits && <>
        {pane ? <PaneSearchFilters id={searchId} scope={state.scope} types={state.types} onScope={scope => set({ scope })} onTypes={types => set({ types })} providers={providers} />
          : <SearchFilters id={searchId} scope={state.scope} types={state.types} onScope={scope => set({ scope })} onTypes={types => set({ types })} options={options} providers={providers} />}
        {(!pane || indexNotice) && <p className="object-search-index" title={spanning ? undefined : freshnessTitle(index)}>{indexText}{buildIndex}</p>}
        {!pane && memoryNote && <p className="object-search-index">{memoryNote}</p>}
        {!pane && diskNote && <p className="object-search-index">{diskNote}{diskLimitButton}</p>}
      </>}
      {pane ? <div className="object-search-pane-status">
        <p className={`object-search-summary${state.error || result?.problem ? ' error' : ''}`} role="status" style={searchedName?.end ? { '--kept-end': [...searchedName.end].length } as CSSProperties : undefined}>{showHits && paneSummary ? searchedName === undefined ? paneSummary : <>
          <span className="object-search-scope-server" title={searchedTitle}><MiddleEllipsis {...searchedName} spoken /></span>
          <span className="object-search-scope-summary"><span className="object-search-scope-dot"> · </span>{paneSummary}</span>
        </> : ''}</p>
        {showHits && <SearchPopover label="Search and index details" title="Search details" icon="info" compact>
          <p className="object-search-index" title={freshnessTitle(index)}>{indexText}</p>{memoryNote && <p className="object-search-index">{memoryNote}</p>}{diskNote && <p className="object-search-index">{diskNote}{diskLimitButton}</p>}{summary && <p className="object-search-index">{summary}</p>}
        </SearchPopover>}
      </div> : <div className="object-search-tab-status">
        <p className={`object-search-summary${state.error || result?.problem ? ' error' : ''}`} role="status">
          {showHits ? summary : ''}
          {showHits && state.coldScanning && <> <button type="button" className="object-search-link" onClick={() => objectSearch.stopColdSearch(searchId)}>Stop</button></>}
          {showHits && state.exactOnDisk && <> · <button type="button" className="object-search-link" onClick={() => objectSearch.jumpToHitKey(searchId, state.exactOnDisk!.key)}>Exact match on disk: {displayText(state.exactOnDisk.label)}</button></>}
        </p>
        <button type="button" className="icon-button" aria-pressed={!detailsHidden} aria-label="Details Pane" title={detailsHidden ? 'Show the details pane' : 'Hide the details pane'}
          onClick={() => searchDetails.setHidden(!detailsHidden)}><Icon name="split-horizontal" /></button>
      </div>}
      {pane && showHits && !state.requestId && !state.error && result?.onDisk && !result.problem && <p className="object-search-on-disk">
        Some {result.onDisk} are on disk. <button type="button" className="object-search-link" onClick={openPaneInTab}>Search Objects</button> searches them.
      </p>}
      {pane && showHits && hitsView}
    </div>
    {!pane && (
      <div ref={body} className="object-search-body">
        <div className="object-search-results">{hitsView}</div>
        {showDetails && <>
          <div className="object-search-details-sash" role="separator" aria-orientation="vertical" aria-label="Resize the details pane" tabIndex={0} title="Drag to resize; double-click to reset"
            aria-valuemin={Math.round(searchDetailsLimits.minimum * 100)} aria-valuemax={Math.round(searchDetailsLimits.maximum * 100)} aria-valuenow={Math.round(detailsSize * 100)}
            onPointerDown={dragDetails} onKeyDown={detailsSashKey} onDoubleClick={() => searchDetails.setSize(undefined)} />
          <div className="object-search-details" style={{ flexBasis: `${detailsSize * 100}%` }}><SearchDetails searchId={searchId} /></div>
        </>}
      </div>
    )}
    {pane && showHits && <div className="object-search-splitter" role="separator" aria-orientation="horizontal" aria-label="Resize search results" tabIndex={0}
      title="Drag to resize; double-click or press Enter to fit the results" aria-valuemin={Math.round(paneBandLimits.minimum * 100)} aria-valuemax={Math.round(paneBandLimits.maximum * 100)}
      aria-valuenow={paneSize === undefined ? undefined : Math.round(paneSize * 100)} aria-valuetext={paneSize === undefined ? 'Fits the results' : undefined} onPointerDown={drag} onKeyDown={splitterKey} onDoubleClick={fitBand} />}
  </div>
}
