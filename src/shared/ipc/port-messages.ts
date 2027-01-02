// The results port (docs/ipc.md): one MessagePort per renderer load between main and the results worker. The worker's
// requests are validated with portRequestSchema; backend payloads main forwards are validated with the schemas below.
import { z } from 'zod'
import { queryRunProofSchema } from '../query-hints/run-evidence'
import { isBigQueryName } from '../bigquery/names'
import { bigQuerySessionInfoSchema } from '../bigquery/session'
import { clientStatisticsSchema } from '../client-statistics'
import type { BackendStatus, IndexMemoryDetail, IndexStoreStatus, MemoryOrder, QueryEvent, ResultMemoryDetail, ResultsCloseResult, ResultsCombineResult, ResultsDiffResult, ResultsDiffSeekResult, ResultsDistinctCloseResult, ResultsDistinctReadResult, ResultsDistinctResult, ResultsDistinctTickResult, ResultsFindRowsResult, ResultsIdentifyResult, ResultsPivotResult, ResultsProfileResult, ResultsReadResult, ResultsRowBytesResult, ResultsRowIdsResult, ResultsSearchResult, ResultsSelectionStatsResult, ResultsViewCloseResult, ResultsViewResult } from '../contracts'
import { multiQueryModes, multiQueryTargetPhases, multiQueryTargetStatuses, queryMultiStatuses } from '../contracts'
import { maxQueryPlanDocuments } from '../plans'
import { providerIds } from '../providers'
import { liveSubscribeParamsSchema, liveUpdateParamsSchema, testLiveSubscribeParamsSchema, testLiveUpdateParamsSchema, type LiveEnd, type LiveEvent, type LiveSubscribeParams, type LiveUpdateParams, type LiveUpdateResult } from '../live/schema'
import { backendDescriptorSchema, refusedResultNameChars, resultNameChars, truncationSchema } from './descriptors'
import { limits, type ErrorCode } from './wire/protocol'

export { backendDescriptorSchema }

const u31 = z.number().int().min(1).max(2 ** 31 - 1)
const u32 = z.number().int().min(1).max(0xffffffff)
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const generation = u31
/** A row identity (results.identify): a hash below 2^53. */
const identityId = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
export const viewSortKeySchema = z.object({ column: z.number().int().min(0).max(limits.page.maxColumns - 1), descending: z.boolean(), mode: z.enum(['value', 'chars', 'bytes']) }).strict()
const column = z.number().int().min(0).max(limits.page.maxColumns - 1)
/** A base row a filter names (rows are below 2^31). */
const filterRow = z.number().int().min(0).max(2 ** 31 - 1)
const filterRows = z.array(filterRow).max(limits.views.maxFilterValues)
const filterOp = z.enum(['in', 'notIn', 'between'])
const distinctColumns = z.array(column).min(1).max(limits.page.maxColumns).refine(columns => new Set(columns).size === columns.length, 'Columns must be distinct.')
/** Selected cells: [first, count] ranges of positions in a view, or in the result. */
const filterCells = z.object({ ranges: z.array(z.tuple([count, z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)])).min(1).max(limits.views.maxFilterRanges), viewId: u32.optional() }).strict()
/** The base rows a keepRows filter keeps (ViewSorter.MaxKeepRows in C#). */
const keptRows = z.array(filterRow).min(1).max(limits.transpose.maxRows)
/** results.diff's match: a mode, and for `columns` 1 to maxKeyColumns distinct pair indexes (the backend checks them
 *  against the pairs). */
export const diffMatchSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('auto') }).strict(),
  z.object({ mode: z.literal('position') }).strict(),
  z.object({ mode: z.literal('rows') }).strict(),
  z.object({ mode: z.literal('columns'), columns: z.array(z.number().int().min(0).max(limits.page.maxColumns - 1)).min(1).max(limits.diff.maxKeyColumns).refine(columns => new Set(columns).size === columns.length, 'Key columns must be distinct.') }).strict()
])
/** A kind filter's kinds: 1 to maxKinds distinct (results.view on a comparison). */
const diffKinds = z.array(z.enum(['same', 'changed', 'added', 'removed'])).min(1).max(limits.diff.maxKinds).refine(kinds => new Set(kinds).size === kinds.length, 'Kinds must be distinct.')
export const viewFilterSchema = z.union([
  z.object({ op: filterOp, column, rows: filterRows, nulls: z.boolean().optional() }).strict(),
  z.object({ op: filterOp, column, cells: filterCells }).strict(),
  z.object({ op: z.literal('duplicates'), columns: distinctColumns }).strict(),
  z.object({ op: z.literal('groups'), column, snapshotId: u32 }).strict(),
  z.object({ op: z.literal('keepRows'), rows: keptRows }).strict(),
  z.object({ op: z.literal('keepRows'), cells: filterCells }).strict(),
  z.object({ op: z.literal('kind'), kinds: diffKinds }).strict()
])
/** A group: a value's place in a snapshot's value order (below 2^31, as rows are). */
const group = filterRow
const resolvedFilterSchema = z.union([
  z.object({ op: filterOp, column, rows: filterRows, nulls: z.boolean() }).strict(),
  z.object({ op: z.literal('duplicates'), columns: distinctColumns }).strict(),
  z.object({ op: z.literal('groups'), column, snapshotId: u32, keep: z.boolean(), values: group, nulls: z.boolean(), row: filterRow.optional(), digest: z.string().regex(/^[0-9a-f]{32}$/) }).strict()
    .refine(filter => filter.row === undefined || filter.values === 1, 'A row names the one value.'),
  z.object({ op: z.literal('keepRows'), rows: keptRows }).strict(),
  z.object({ op: z.literal('kind'), kinds: diffKinds }).strict()
])

/** One pivot value: an aggregate of a column; only count may leave the column out (it then counts rows). */
export const pivotValueSchema = z.union([
  z.object({ aggregate: z.enum(['count', 'countDistinct', 'sum', 'avg', 'min', 'max']), column }).strict(),
  z.object({ aggregate: z.literal('count') }).strict()
])
const selectionRanges = (max: number) => z.array(
  z.tuple([z.number().int().min(0).max(max), z.number().int().min(0).max(max)])
    .refine(([first, last]) => first <= last, 'Range start must not exceed end.')
).min(1).max(limits.selectionStats.maxParts)
  .refine(ranges => ranges.every(([first], index) => index === 0 || first > ranges[index - 1][1]), 'Ranges must be ascending and disjoint.')
export const selectionPartSchema = z.object({ rows: selectionRanges(Number.MAX_SAFE_INTEGER), columns: selectionRanges(limits.page.maxColumns - 1) }).strict()

/** The port schema around a set of live schemas (buildLiveSchemas): the shipped ones, or a test catalogue's. */
export const buildPortRequestSchema = (live: { subscribe: z.ZodType<LiveSubscribeParams>; update: z.ZodType<LiveUpdateParams> }) => z.discriminatedUnion('t', [
  z.object({ t: z.literal('read'), rid: u31, generation, resultId: u32, firstRow: count, maxRows: z.number().int().min(1).max(65_536), credit: z.number().int().min(limits.credit.min).max(limits.credit.max), viewId: u32.optional(), viewer: u31.optional() }).strict(),
  z.object({ t: z.literal('credit'), rid: u31, bytes: z.number().int().min(1).max(limits.credit.max) }).strict(),
  z.object({ t: z.literal('cancel'), rid: u31 }).strict(),
  z.object({ t: z.literal('close'), rid: u31, generation, resultIds: z.array(u32).min(1).max(1024) }).strict(),
  z.object({ t: z.literal('rowBytes'), rid: u31, generation, resultId: u32, firstRow: count, count: z.number().int().min(1).max(limits.rowSizes.maxRows), viewId: u32.optional() }).strict(),
  // Views (results.view): a result's rows sorted in the backend, read with `read` and `rowBytes` by viewId.
  z.object({ t: z.literal('view'), rid: u31, generation, resultId: u32, sort: z.array(viewSortKeySchema).max(limits.views.maxKeys), filters: z.array(viewFilterSchema).min(1).max(limits.views.maxFilters).optional(), replaces: u32.optional() }).strict()
    .refine(request => request.sort.length > 0 || request.filters !== undefined, 'A view needs a sort key or a filter.'),
  z.object({ t: z.literal('viewClose'), rid: u31, generation, resultId: u32, viewIds: z.array(u32).min(1).max(limits.views.maxClose) }).strict(),
  // Row identities (results.identify, rowIds, findRows): highlights find their rows by them after a sort or a re-run.
  z.object({ t: z.literal('identify'), rid: u31, generation, resultId: u32, by: z.enum(['auto', 'column', 'row']), column: z.number().int().min(0).max(limits.page.maxColumns - 1).optional() }).strict()
    .refine(request => (request.by === 'column') === (request.column !== undefined), 'A column goes with by: column only.'),
  z.object({ t: z.literal('rowIds'), rid: u31, generation, resultId: u32, firstRow: count, count: z.number().int().min(1).max(limits.identity.maxRows), viewId: u32.optional() }).strict(),
  z.object({ t: z.literal('findRows'), rid: u31, generation, resultId: u32, ids: z.array(identityId).min(1).max(limits.identity.maxFind), viewId: u32.optional() }).strict(),
  // A unified diff of two results (same query, cross-tab, or against a pinned baseline; results.diff), stored as a new result the port then owns.
  z.object({ t: z.literal('diff'), rid: u31, generation, resultId: u32, right: u32, exact: z.boolean(), context: z.number().int().min(-1).max(limits.diff.maxContext), match: diffMatchSchema.optional(), layout: z.enum(['unified', 'entry']).optional(), replaces: u32.optional(), owner: u32.optional() }).strict()
    .refine(request => request.resultId !== request.right, 'A result is not compared with itself.')
    .refine(request => request.owner === undefined || request.owner === request.resultId || request.owner === request.right, 'The comparison owner must be one of the compared results.'),
  // A comparison's next or previous change unit from a position, or a look-alike row's partner (results.diffSeek).
  z.object({
    t: z.literal('diffSeek'), rid: u31, generation, resultId: u32, viewId: u32.optional(), from: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER).optional(),
    direction: z.enum(['next', 'previous']).optional(), partnerOf: count.optional()
  }).strict().refine(request => request.partnerOf === undefined ? request.from !== undefined && request.direction !== undefined : request.from === undefined && request.direction === undefined,
    'A seek names a position and a direction, or the position whose partner it finds.'),
  // Search (results.search): the cells containing a text, through a view when one is named; `cancel` stops it.
  z.object({
    t: z.literal('search'), rid: u31, generation, resultId: u32, text: z.string().min(1).max(limits.search.maxText), fromRow: count,
    maxMatches: z.number().int().min(1).max(limits.search.maxMatches), backward: z.boolean().optional(), viewId: u32.optional()
  }).strict(),
  // Column profiles (results.profile): aggregates over a result's rows or a view's; `cancel` stops one.
  z.object({ t: z.literal('profile'), rid: u31, generation, resultId: u32, columns: z.array(z.number().int().min(0).max(limits.page.maxColumns - 1)).max(limits.profile.maxColumns).refine(columns => new Set(columns).size === columns.length, 'Columns must be distinct.'), viewId: u32.optional() }).strict(),
  // Live selection summary (results.selectionStats): aggregates over selected cell parts; `cancel` stops one.
  z.object({ t: z.literal('selectionStats'), rid: u31, generation, resultId: u32, parts: z.array(selectionPartSchema).min(1).max(limits.selectionStats.maxParts), viewId: u32.optional(), rotated: z.boolean().optional(), maxScanCells: z.number().int().min(1).max(limits.selectionStats.maxScanCells).optional() }).strict(),
  // A pivot (results.pivot) of a result's rows or a view's, stored as a new result the port then owns; `cancel` stops one.
  z.object({
    t: z.literal('pivot'), rid: u31, generation, resultId: u32, rows: z.array(column).max(limits.pivot.maxRowFields).refine(columns => new Set(columns).size === columns.length, 'Columns must be distinct.'),
    column: column.optional(), values: z.array(pivotValueSchema).min(1).max(limits.pivot.maxValues), viewId: u32.optional()
  }).strict().refine(request => request.column === undefined || !request.rows.includes(request.column), 'The column group is not a row column.'),
  // Combines 2 to 32 complete rows results of the same query into one combined result (`kind: 'combined'`).
  z.object({
    t: z.literal('combine'), rid: u31, generation,
    resultIds: z.array(u32).min(2).max(32).refine(ids => new Set(ids).size === ids.length, 'Result ids must be distinct.'),
    statementName: z.string().min(1).max(resultNameChars).refine(value => !refusedResultNameChars.test(value) && value.trim() === value).optional()
  }).strict(),
  // Distinct snapshots (results.distinct and its windows, ticks and close): a column's values and counts over a result's rows
  // or a view's, kept in the backend for the funnel's checklist; `cancel` stops building one, or a read.
  z.object({ t: z.literal('distinct'), rid: u31, generation, resultId: u32, column, viewId: u32.optional(), keptViewId: u32.optional() }).strict(),
  z.object({
    t: z.literal('distinctRead'), rid: u31, generation, resultId: u32, snapshotId: u32, order: z.enum(['count', 'value']), offset: group,
    count: z.number().int().min(1).max(limits.distinct.maxWindow), search: z.string().min(1).max(limits.search.maxText).optional()
  }).strict(),
  z.object({
    t: z.literal('distinctTick'), rid: u31, generation, resultId: u32, snapshotId: u32, checked: z.boolean(), groups: z.array(group).min(1).max(limits.distinct.maxWindow).optional(),
    all: z.literal(true).optional(), search: z.string().min(1).max(limits.search.maxText).optional(), nulls: z.boolean().optional(),
    order: z.enum(['count', 'value']).optional(), ranges: z.array(z.tuple([filterRow, filterRow.min(1)])).min(1).max(limits.distinct.maxWindow).optional(),
    toggle: z.literal(true).optional(), invert: z.literal(true).optional()
  }).strict().refine(request => [request.all, request.groups, request.ranges, request.invert].filter(Boolean).length <= 1
    && (request.search === undefined || request.all === true || request.ranges !== undefined) && (request.order === undefined) === (request.ranges === undefined)
    && (!request.toggle || request.ranges !== undefined) && (request.all || request.groups || request.ranges || request.invert || request.nulls !== undefined)
    && (request.ranges ?? []).every(([offset], at, ranges) => at === 0 || offset >= ranges[at - 1][0] + ranges[at - 1][1]),
    'Tick some values, every value (a search\'s with one), ranges of the list in an order, every value flipped, or NULL.'),
  z.object({ t: z.literal('distinctClose'), rid: u31, generation, resultId: u32, snapshotIds: z.array(u32).min(1).max(limits.distinct.maxClose) }).strict(),
  // Live subscriptions (docs/ipc.md): a stream acknowledged with `credit`, ended with `cancel`, changed with liveUpdate.
  z.object({ t: z.literal('live'), rid: u31, generation, params: live.subscribe }).strict(),
  z.object({ t: z.literal('liveUpdate'), rid: u31, generation, params: live.update }).strict()
])
/** Worker → main. `rid` names the request in the worker; every request ends with one `end` message. */
export const portRequestSchema = buildPortRequestSchema({ subscribe: liveSubscribeParamsSchema, update: liveUpdateParamsSchema })
/** The same for unpackaged smoke runs: live requests may also name test-only sources (debug.synthetic). */
export const testPortRequestSchema = buildPortRequestSchema({ subscribe: testLiveSubscribeParamsSchema, update: testLiveUpdateParamsSchema })
export type PortRequest = z.infer<typeof portRequestSchema>

export type MemoryFeature = 'results' | 'index'
/** A budget's figures; a results.memory event also carries `detail`, which a query summary's budget does not, and an
 *  explorer.index.memory event what the index holds (`index`, its `detail` on the wire) and the saved index on disk (`store`). */
export type MemoryReport = { readonly usedBytes: number; readonly globalBytes: number; readonly detail?: ResultMemoryDetail; readonly index?: IndexMemoryDetail; readonly store?: IndexStoreStatus } & MemoryOrder

/** Main → worker. Page bodies are exact-size ArrayBuffers, never decoded by main. A live event carries the EVENT body's
 *  length, which the worker grants back once the page has applied it. */
export type PortMessage =
  | { t: 'backend'; generation: number; status: BackendStatus }
  | { t: 'page'; rid: number; seq: number; body: ArrayBuffer }
  | { t: 'end'; rid: number; ok: true; result: PortEndResult }
  | { t: 'end'; rid: number; ok: false; code: ErrorCode; message: string }
  | { t: 'query'; queryId: string; event: QueryEvent }
  | ({ t: 'memory'; feature: MemoryFeature } & MemoryReport)
  | { t: 'live'; rid: number; bytes: number; event: LiveEvent }
  /** How far a view, profile, distinct, pivot or diff request has got (main relays the backend's op.progress). */
  | { t: 'progress'; rid: number; phase: OperationPhase; percent?: number }
/** A results.rowBytes answer as the backend sends it; main also checks it answers the range asked before forwarding it. */
export const rowBytesResultSchema = z.object({ firstRow: count, bytes: z.array(count).max(limits.rowSizes.maxRows), rowsAvailable: count, estimated: z.array(count).max(limits.rowSizes.maxRows) }).strict()
/** A results.view answer as the backend sends it. */
export const viewResultSchema = z.object({ viewId: u32, rows: count, baseRows: count, complete: z.boolean(), approximate: z.boolean(), filters: z.array(resolvedFilterSchema).max(limits.views.maxFilters).optional() }).strict()
export const viewCloseResultSchema = z.object({ closed: z.number().int().min(0).max(limits.views.maxClose) }).strict()
/** Identity answers as the backend sends them; main also checks they answer what was asked before forwarding them. */
export const identifyResultSchema = z.object({ column: z.number().int().min(-1).max(limits.page.maxColumns - 1), unique: z.boolean(), approximate: z.boolean(), rows: count }).strict()
export const rowIdsResultSchema = z.object({ firstRow: count, ids: z.array(z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER)).max(limits.identity.maxRows), rows: count }).strict()
export const findRowsResultSchema = z.object({ positions: z.array(count).max(limits.identity.maxMatches), marks: z.array(z.number().int().min(0).max(limits.identity.maxFind - 1)).max(limits.identity.maxMatches), truncated: z.boolean(), rows: count }).strict()
  .refine(result => result.positions.length === result.marks.length && result.positions.every((position, index) => index === 0 || position > result.positions[index - 1]), 'Positions ascend, one mark each.')
const columnNames = z.array(z.string().max(512)).max(limits.diff.maxColumnNames)
/** A results.diff answer as the backend sends it (its descriptor without the generation, which main adds): `match` names
 *  what matched rows (at most maxKeyColumns names), and `columnChanges` has one entry per compared pair. */
export const diffResultSchema = z.object({
  descriptor: backendDescriptorSchema.extend({ kind: z.literal('diff') }),
  match: z.object({ mode: z.enum(['auto', 'position', 'rows', 'columns']), columns: z.array(z.string().max(512)).max(limits.diff.maxKeyColumns) }).strict(),
  same: count, changed: count, added: count, removed: count, soft: count, approximate: z.boolean(), leftOnly: columnNames, rightOnly: columnNames,
  repeated: count, possible: count, possibleSkipped: z.boolean(), nothingPaired: z.boolean(),
  columnChanges: z.array(z.object({ changed: count, soft: count }).strict()).max(limits.page.maxColumns), trailingHidden: count,
  overview: z.array(z.number().int().min(0).max(7)).max(limits.diff.overviewBuckets), units: count, layout: z.enum(['unified', 'entry'])
}).strict()
/** A results.diffSeek answer as the backend sends it (its unit within the total, its row below the rows shown); main also
 *  checks that only a partner request is answered `hidden`, and that a partner lands on the first column. */
export const diffSeekResultSchema = z.union([
  z.object({ row: count, column: z.number().int().min(0).max(limits.page.maxColumns - 1), index: count.min(1), total: count.min(1), rows: count }).strict()
    .refine(result => result.index <= result.total && result.row < result.rows, 'The unit is one of the total, at one of the rows shown.'),
  z.object({ none: z.literal(true) }).strict(),
  z.object({ hidden: z.literal(true) }).strict()
])
/** A results.search answer as the backend sends it: a run of at most maxMatches plus one row's columns. Main also checks
 *  its matches are in order and inside the rows searched before forwarding it. */
const maxRun = limits.search.maxMatches + limits.page.maxColumns
export const searchResultSchema = z.object({
  rows: count, total: count, first: count, matchRows: z.array(count).max(maxRun), matchColumns: z.array(z.number().int().min(0).max(limits.page.maxColumns - 1)).max(maxRun),
  complete: z.boolean(), approximate: z.boolean(),
  matchedColumns: z.array(z.number().int().min(0).max(limits.page.maxColumns - 1)).max(limits.page.maxColumns).optional()
}).strict()
const lengths = z.object({ min: count, max: count, average: z.number().min(0).max(Number.MAX_SAFE_INTEGER), exact: z.boolean() }).strict()
const profileValue = z.string().max(limits.profile.valueChars + 1).optional()
/** A results.profile answer as the backend sends it; main also checks it answers the columns asked, in order. */
export const profileResultSchema = z.object({
  rows: count, complete: z.boolean(), rowBytes: lengths.optional(),
  columns: z.array(z.object({
    column: z.number().int().min(0).max(limits.page.maxColumns - 1), values: count, nulls: count, distinct: count, distinctExact: z.boolean(), min: profileValue, max: profileValue,
    approximate: z.boolean(), chars: lengths.optional(), bytes: lengths.optional(),
    histogram: z.object({ basis: z.enum(['value', 'time', 'chars', 'bytes']), low: z.number(), high: z.number(), counts: z.array(count).length(limits.profile.bins) }).strict().optional()
  }).strict()).max(limits.profile.maxColumns)
}).strict()
const numericStat = z.string().max(512).optional()
export const selectionStatsResultSchema = z.object({
  cells: count, scannedCells: count, nonNull: count, distinct: count, distinctExact: z.boolean(),
  numericCount: count, sum: numericStat, avg: numericStat, min: numericStat, max: numericStat,
  nonFinite: count.optional(), partial: z.boolean(), timedOut: z.boolean().optional()
}).strict().refine(result => result.scannedCells <= result.cells && result.nonNull <= result.scannedCells && result.numericCount <= result.nonNull, 'Counts fit within scanned selection cells.')
/** A results.pivot answer as the backend sends it (its descriptor without the generation, which main adds). */
export const pivotResultSchema = z.object({
  descriptor: backendDescriptorSchema.extend({ kind: z.literal('pivot') }), rows: count, rowGroups: z.number().int().min(0).max(limits.pivot.maxRowGroups),
  columnGroups: z.number().int().min(0).max(limits.pivot.maxColumnGroups), approximate: z.boolean()
}).strict().refine(result => result.descriptor.rowsStored === result.rowGroups, 'A pivot stores a row per row group.')
/** A results.combine answer as the backend sends it (its descriptor without the generation, which main adds). */
export const combineResultSchema = z.object({
  descriptor: backendDescriptorSchema.extend({ kind: z.literal('combined') }),
  warnings: z.array(z.string().max(1024)).max(64).optional()
}).strict()
/** A results.distinct answer as the backend sends it: its ticks within its values. */
export const distinctResultSchema = z.object({
  snapshotId: u32, rows: count, complete: z.boolean(), nulls: count, distinct: count, approximate: z.boolean(), checked: count, nullsChecked: z.boolean()
}).strict().refine(result => result.checked <= result.distinct && result.distinct + result.nulls <= result.rows, 'The ticks and counts fit the rows.')
/** A results.distinctRead answer: each value its group, a filter's row, text cut as the limits say and a count of at least
 *  one row; main also checks the window against the request. */
export const distinctReadResultSchema = z.object({
  total: count, offset: count, checked: count, nullsChecked: z.boolean(),
  values: z.array(z.object({ group, row: filterRow, text: z.string().max(limits.distinct.valueChars + 1), count: count.min(1), checked: z.boolean() }).strict()).max(limits.distinct.maxWindow)
}).strict().refine(result => result.offset + result.values.length <= Math.max(result.total, result.offset), 'The window lies in the values.')
export const distinctTickResultSchema = z.object({ checked: count, nullsChecked: z.boolean() }).strict()
export const distinctCloseResultSchema = z.object({ closed: z.number().int().min(0).max(limits.distinct.maxClose) }).strict()
export type PortEndResult = ResultsPivotResult | ResultsCombineResult | ResultsDistinctResult | ResultsDistinctReadResult | ResultsDistinctTickResult | ResultsDistinctCloseResult | ResultsDiffResult | ResultsReadResult | ResultsCloseResult | ResultsRowBytesResult | ResultsViewResult | ResultsViewCloseResult | ResultsIdentifyResult | ResultsRowIdsResult | ResultsFindRowsResult | ResultsSearchResult | ResultsProfileResult | ResultsSelectionStatsResult | LiveEnd | LiveUpdateResult | ResultsDiffSeekResult

const message = z.object({
  text: z.string().max(limits.messages.entryCharacters), kind: z.enum(['info', 'server', 'print', 'error']),
  line: z.number().int().min(1).max(2_147_483_647).optional(),
  targetKey: z.string().min(1).max(64).optional(),
  dialect: z.enum(providerIds).optional()
}).strict()
const session = { spid: z.number().int().min(0).max(32767), login: z.string().max(128).optional() }
/** EVENT bodies for a query.execute, query.executeMulti or results.remoteQuery request. */
export const queryEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('session.opened'), ...session }).strict(),
  z.object({ type: z.literal('query.stopping'), rollingBack: z.boolean(), closeId: z.uuid().optional(), spid: session.spid.optional(), targetKey: z.string().min(1).max(64).optional() }).strict(),
  z.object({ type: z.literal('resultSet.opened'), descriptor: backendDescriptorSchema }).strict(),
  z.object({ type: z.literal('resultSet.closed'), descriptor: backendDescriptorSchema }).strict(),
  // A BigQuery result switched between memory and windowed (essential): its new descriptor and revision.
  z.object({ type: z.literal('resultSet.residence'), descriptor: backendDescriptorSchema.required({ residence: true, revision: true }) }).strict(),
  // Non-droppable metadata update for a stored result (backend omits generation; main stamps it).
  z.object({ type: z.literal('resultSet.meta'), resultId: u32, rolledBackPreview: z.boolean() }).strict(),
  // Per-target execution phase/progress for a query.executeMulti request.
  z.object({
    type: z.literal('multiQuery.targetState'),
    targetKey: z.string().min(1).max(64),
    phase: z.enum(multiQueryTargetPhases),
    batchesCompleted: count,
    batchesTotal: count,
    rowsAffected: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER),
    resultSetCount: count.max(limits.maxResultSets.max),
    elapsedMs: count,
    bytesProcessed: count.optional(),
    errorCode: z.string().min(1).max(64).optional(),
    errorMessage: z.string().max(2000).optional()
  }).strict(),
  z.object({
    type: z.literal('progress'), completedBatches: count, totalBatches: count, batchNumber: count, iteration: count,
    results: z.array(z.object({ resultId: u32, rowsRead: count, rowsStored: count, rowsAvailable: count, bytesStored: count, truncated: truncationSchema.optional() }).strict()).max(64)
  }).strict(),
  z.object({ type: z.literal('messages'), messages: z.array(message).min(1).max(limits.messages.eventCount) }).strict(),
  // A BigQuery request's top-level job (QueryJobEvent): the job reference's bounds are the connection model's.
  z.object({
    type: z.literal('query.job'), jobId: z.string().min(1).max(1024), project: z.string().min(1).max(128), location: z.string().min(1).max(64).optional(),
    state: z.enum(['running', 'done']), auxiliary: z.boolean(), transaction: z.enum(['none', 'open', 'unknown']),
    targetKey: z.string().min(1).max(64).optional()
  }).strict()
])
/** query.session.close's answer (SessionCloseResult in C#): a BigQuery close's note carries BigQuery's message (cut at 2,000
 *  characters) or the job it names. */
export const sessionCloseResultSchema = z.object({
  closed: z.boolean(),
  note: z.object({
    code: z.enum(['commitNotApplied', 'committedBeforeCancel', 'outcomeUnknown', 'abortFailed', 'sessionExpired']),
    message: z.string().max(2001).optional(), jobId: z.string().min(1).max(1024).optional()
  }).strict().optional()
}).strict()
const noControlOrFormat = (value: string) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
const bigQueryDestinationTableSchema = z.object({
  project: z.string().min(1).max(128).refine(value => isBigQueryName('project', value), 'Invalid BigQuery project.'),
  dataset: z.string().min(1).max(1024).refine(value => isBigQueryName('dataset', value), 'Invalid BigQuery dataset.'),
  table: z.string().min(1).max(1024).refine(value => isBigQueryName('table', value), 'Invalid BigQuery table.'),
  temporary: z.boolean()
}).strict()
const bigQueryChildTableSchema = z.object({
  resultIndex: z.number().int().min(1).max(limits.maxResultSets.max),
  name: z.string().min(1).max(resultNameChars).refine(value => !refusedResultNameChars.test(value), 'Invalid result name.').optional(),
  jobId: z.string().min(1).max(1024).regex(/^[\w-]+$/),
  location: z.string().min(1).max(64).regex(/^[A-Za-z\d-]+$/).optional(),
  rows: count.optional(),
  bytesProcessed: count.optional(),
  destination: bigQueryDestinationTableSchema
}).strict()
const bigQueryJobSummarySchema = z.object({
  project: z.string().min(1).max(1024), jobId: z.string().min(1).max(1024), location: z.string().min(1).max(64).optional(), statementType: z.string().min(1).max(64).optional(),
  bytesProcessed: count.optional(), bytesBilled: count.optional(), cacheHit: z.boolean().optional(), slotMs: count.optional(),
  user: z.string().min(1).max(320).refine(noControlOrFormat, 'Invalid user.').optional(), createdAt: count.optional(), startedAt: count.optional(), endedAt: count.optional(),
  priority: z.string().min(1).max(32).regex(/^[A-Z_]+$/).optional(), useLegacySql: z.boolean().optional(), maximumBytesBilled: count.optional(), session: z.boolean().optional(),
  labels: z.array(z.object({ key: z.string().min(1).max(63).refine(noControlOrFormat, 'Invalid label key.'), value: z.string().max(63).refine(noControlOrFormat, 'Invalid label value.') }).strict()).max(64).optional(),
  destination: bigQueryDestinationTableSchema.optional(),
  childTables: z.array(bigQueryChildTableSchema).max(limits.maxResultSets.max).optional(),
  parentJobId: z.string().min(1).max(1024).regex(/^[\w-]+$/).optional()
}).strict()

/** Global backend notification emitted when a cancelled, timed-out, or detached BigQuery job reaches DONE. */
export const bigQueryJobSettledEventSchema = z.object({
  type: z.literal('bigquery.jobSettled'),
  job: bigQueryJobSummarySchema
}).strict()

/** The query.execute summary: the stored messages, the errors kept past their cap, and up to 8 notes about truncation. */
export const queryResultSchema = z.object({
  runProof: queryRunProofSchema.optional(),
  clientStatistics: clientStatisticsSchema.optional(),
  resultSets: z.array(backendDescriptorSchema).max(limits.maxResultSets.max), discardedResultSets: count, messages: z.array(message).max(limits.messages.count + limits.messages.lateErrors + 8),
  planSets: z.array(backendDescriptorSchema.extend({ kind: z.literal('executionPlan') })).max(maxQueryPlanDocuments).optional(),
  planOrder: z.array(u32).max(limits.maxResultSets.max + maxQueryPlanDocuments).optional(),
  recordsAffected: z.number().int().min(-1), elapsedMs: count, status: z.enum(['completed', 'completedWithErrors', 'failed', 'cancelled', 'timedOut', 'detached', 'superseded']),
  error: z.object({ code: z.string().max(64), message: z.string().max(limits.messages.errorCharacters + 1), batchNumber: count, iteration: count }).strict().optional(),
  completedBatches: count, totalBatches: count, database: z.string().max(1024), messagesTruncated: z.boolean(),
  // A BigQuery query's job (BigQueryJobSummary in C#).
  job: bigQueryJobSummarySchema.optional(),
  // BigQuery: the newest stale mark the connection's Search Objects index has not spent (docs/object-search.md, BigQuery).
  indexStale: count.min(1).optional(),
  // BigQuery: the tab's session after the run (docs/bigquery.md, Session defaults).
  bigQuerySession: bigQuerySessionInfoSchema.optional(),
  tranCount: count.optional(),
  tranState: z.enum(['none', 'open', 'uncommittable', 'unknown']).optional(),
  xactState: z.enum(['committable', 'uncommittable', 'none', 'unknown']).optional(),
  tranOpenedAt: count.optional(),
  budget: z.object({ usedBytes: count, globalBytes: count, queryBytes: count, seq: count, stoppedBytes: count.min(1).optional() }).strict(), completedAt: z.string().max(40),
  // The session's @@SPID (a smallint) and SUSER_SNAME(), read when it opened.
  ...session, spid: session.spid.optional()
}).strict()

const multiTargetErrorSchema = z.object({
  code: z.string().min(1).max(64),
  message: z.string().max(limits.messages.errorCharacters + 1),
  batchNumber: count.optional(),
  iteration: count.optional(),
  line: z.number().int().min(1).max(2_147_483_647).optional()
}).strict()

const multiTargetOutcomeSchema = z.object({
  targetKey: z.string().min(1).max(64),
  provider: z.enum(providerIds),
  label: z.string().min(1).max(128),
  environment: z.string().min(1).max(32).optional(),
  status: z.enum(multiQueryTargetStatuses),
  batchesCompleted: count,
  batchesTotal: count,
  rowsAffected: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER),
  elapsedMs: count,
  resultSetIds: z.array(u32).max(limits.maxResultSets.max),
  ...session, spid: session.spid.optional(),
  bytesProcessed: count.optional(),
  job: bigQueryJobSummarySchema.optional(),
  error: multiTargetErrorSchema.optional()
}).strict()

/** The query.executeMulti summary (without generation on resultSets and budget, which main adds). */
export const queryMultiResultSchema = z.object({
  status: z.enum(queryMultiStatuses),
  mode: z.enum(multiQueryModes),
  targets: z.array(multiTargetOutcomeSchema).min(1).max(32),
  resultSets: z.array(backendDescriptorSchema).max(limits.maxResultSets.max),
  discardedResultSets: count,
  messages: z.array(message).max(limits.messages.count + limits.messages.lateErrors + 8),
  messagesTruncated: z.boolean(),
  elapsedMs: count,
  budget: z.object({ usedBytes: count, globalBytes: count, queryBytes: count, seq: count, stoppedBytes: count.min(1).optional() }).strict(),
  completedAt: z.string().max(40),
  combineWarnings: z.array(z.string().min(1).max(512)).max(64).optional()
}).strict()
/** EVENT bodies for a results.copy or results.export request; droppable, the latest wins. */
export const jobProgressSchema = z.object({ type: z.literal('job.progress'), rowsDone: count, rowsTotal: count, bytes: count }).strict()
export type JobProgressEvent = z.infer<typeof jobProgressSchema>
/** The phases an operation over a whole result reports (the backend's OperationProgress). */
export const operationPhases = ['filter', 'keys', 'sort', 'unpack', 'group', 'aggregate', 'write', 'identify', 'match', 'align', 'profile', 'histogram'] as const
export type OperationPhase = typeof operationPhases[number]
/** EVENT bodies for results.view, results.profile, results.distinct, results.pivot and results.diff; droppable, the latest
 *  wins. `percent` (0 – 99, never going back) is absent while the phase has no total. */
export const operationProgressSchema = z.object({ type: z.literal('op.progress'), phase: z.enum(operationPhases), percent: z.number().int().min(0).max(99).optional() }).strict()
export type OperationProgressEvent = z.infer<typeof operationProgressSchema>
/** The most results a results.memory event names (the backend's ResultStore.MaxLargest). */
export const maxLargestResults = 8
/** The most pinned baselines the backend keeps at once (ResultStore.MaxBaselines). */
export const maxPinnedBaselines = 8
const codecCounters = z.object({
  name: z.string().min(1).max(16).optional(), level: z.number().int().min(-131072).max(22).optional(), pagesPacked: count, pagesUnpacked: count, packInputBytes: count, packMicroseconds: count,
  unpackOutputBytes: count, unpackMicroseconds: count, cacheHits: count, cacheLookups: count, lastUnpackMicroseconds: count
}).strict()
const resultMemoryBaselineSchema = z.object({
  resultId: u32, label: z.string().min(1).max(resultNameChars), rows: count, logicalBytes: count, storedBytes: count,
  state: z.enum(['raw', 'partial', 'packed', 'unpacking']), createdAt: count
}).strict()
export const resultMemoryDetailSchema = z.object({
  logicalBytes: count, storedBytes: count, compressedBytes: count, packedLogicalBytes: count, cacheBytes: count,
  largest: z.array(z.object({
    resultId: u32, logicalBytes: count, storedBytes: count, state: z.enum(['raw', 'partial', 'packed', 'unpacking']), progress: z.number().int().min(0).max(100).optional(), live: z.literal(true).optional(), baseline: z.literal(true).optional()
  }).strict()).max(maxLargestResults),
  codec: codecCounters, heap: z.object({ committedBytes: count, freeBytes: count }).strict(), windowCacheBytes: count.optional(),
  baselines: z.array(resultMemoryBaselineSchema).max(maxPinnedBaselines).optional(),
  baselineUsedBytes: count.optional(), baselineLimitBytes: count.optional()
}).strict() satisfies z.ZodType<ResultMemoryDetail>
export const indexMemoryDetailSchema = z.object({
  connections: count, objects: count, texts: count, references: count, definitions: count, packedDefinitions: count, definitionTexts: count, packedTexts: count,
  packedBytes: count, packedTextBytes: count, cut: count, childrenLeftOut: count, recordBytes: count, nameBytes: count, definitionBytes: count, readingBytes: count,
  lastBuildMs: count.optional(), lastSearchMs: count.optional(),
  stubBytes: count.optional(), listingBytes: count.optional(), leasedEvictedBytes: count.optional(), scratchBytes: count.optional(),
  pendingWriteBytes: count.optional(), sqliteNativeBytes: count.optional()
}).strict() satisfies z.ZodType<IndexMemoryDetail>
export const indexStoreStatusSchema = z.object({
  mode: z.enum(['encrypted', 'clearText', 'disabled', 'noKeyStore', 'unavailable', 'heldElsewhere', 'damaged', 'noEngine']), files: count, bytes: count, limitBytes: count, keyReset: z.literal(true).optional(),
  pagesBytes: count.optional(), fileBytes: count.optional()
}).strict() satisfies z.ZodType<IndexStoreStatus>
/** Global memory EVENTs (id 0). Each feature has its own sequence. Results shares its sequence with query summaries. Both
 *  carry what they hold (`detail`, the Memory panel's Nerd metrics). */
export const memoryEventSchema = z.union([
  z.object({ type: z.literal('results.memory'), usedBytes: count, globalBytes: count.min(1), seq: count.min(1), detail: resultMemoryDetailSchema.optional() }).strict(),
  z.object({ type: z.literal('explorer.index.memory'), usedBytes: count, globalBytes: count.min(1), seq: count.min(1), detail: indexMemoryDetailSchema.optional(), store: indexStoreStatusSchema.optional() }).strict()
])
/** A validated memory event as the report main forwards: an index event's `detail` travels as `index`. */
export function memoryReport(event: z.infer<typeof memoryEventSchema>, generation: number): { feature: MemoryFeature; report: MemoryReport } {
  const { usedBytes, globalBytes, seq } = event
  if (event.type === 'results.memory') return { feature: 'results', report: { usedBytes, globalBytes, seq, generation, ...event.detail ? { detail: event.detail } : {} } }
  return { feature: 'index', report: { usedBytes, globalBytes, seq, generation, ...event.detail ? { index: event.detail } : {}, ...event.store ? { store: event.store } : {} } }
}
