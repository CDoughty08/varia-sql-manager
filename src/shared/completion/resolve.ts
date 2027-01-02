// How the completion pipeline finds the columns a scope can see: each source's columns from the index (an object), its WITH
// query's or subquery's select list (cte, derived), or an array's element fields (unnest). One language.lookup asks for every
// object the scope names; nothing here knows an engine.
import { languageLookupLimits, type LanguageLookupAnswer, type LanguageLookupObject, type LanguageLookupPath } from '../language-lookup'
import type { CompletionDialect, IndexLookup, QueryScope, QueryShape, ScopeSource } from './model'

/** A column or nested field a source gives: its full path (address.city), with what the index knows of it. */
export interface ScopeColumn { readonly path: string; readonly type?: string; readonly nullable?: boolean; readonly description?: string; readonly pseudo?: boolean }
/** A source's columns as far as they are known; `truncated` when the index holds more than came back. */
export interface SourceColumns {
  readonly columns: readonly ScopeColumn[]; readonly truncated: boolean; readonly object?: LanguageLookupObject; readonly path?: readonly string[]
  /** Whether the lookup for this object source answered `loading` (cold tier loading from disk). */
  readonly loading?: boolean
  /** Cut by the star budget: kept only for readers as deep or deeper, so a nearer reader of the same source or select list reads
   *  it again, with more of its columns. */
  readonly budget?: true
}

/** A source's or select list's columns as read `hops` stars deep; `budget` and `value` once settled. */
interface Kept { found: Promise<SourceColumns>; readonly hops: number; budget?: boolean; value?: SourceColumns }
/** Whether a kept read serves a reader `hops` deep: any whole read, and one the budget cut for readers at least as deep (which it
 *  would cut as much or more). Each item is read again at most once per smaller depth, so a WITH query met many times costs at
 *  most starHops reads of it. */
const serves = (kept: Kept | undefined, hops: number): kept is Kept => !!kept && (kept.budget !== true || hops >= kept.hops)

/** Each column set's top-level names (address for address.city), lowercased: a bare name is looked for once per set, not per path. */
const heads = new WeakMap<SourceColumns, ReadonlySet<string>>()
function headsOf(columns: SourceColumns): ReadonlySet<string> {
  let found = heads.get(columns)
  if (!found) {
    found = new Set(columns.columns.map(column => column.path.split('.', 1)[0].toLowerCase()))
    heads.set(columns, found)
  }
  return found
}

/** What a source met again while it is read gives: one value, so callers that skip repeats skip it, and no cache keeps it. */
const unread: SourceColumns = Object.freeze({ columns: Object.freeze([] as ScopeColumn[]), truncated: false })

/** Names compare as GoogleSQL compares column names and aliases: without case. */
export const sameName = (left: string, right: string): boolean => left === right || left.toLowerCase() === right.toLowerCase()

/** A source by the name the statement calls it, nearest first. */
export function sourceNamed(scope: QueryScope, name: string): ScopeSource | undefined {
  const found = scope.sources.find(source => source.name !== undefined && sameName(source.name, name))
  return found?.kind === 'derived' ? found.qualified ?? found : found
}

/** The direct children of `parent` (a field path, empty for the top level) among full column paths. */
export function childrenOf(columns: readonly ScopeColumn[], parent: readonly string[]): ScopeColumn[] {
  const prefix = parent.length ? parent.join('.').toLowerCase() + '.' : ''
  return columns.filter(column => {
    const path = column.path.toLowerCase()
    return path.startsWith(prefix) && !column.path.slice(prefix.length).includes('.') && column.path.length > prefix.length
  })
}

/** How many select-list reads, `*` columns merged and columns an UNNEST reads through one resolver does: past it the rest come
 *  back cut short (a web of WITH queries over wide tables, or thousands of UNNESTs of a wide one, could otherwise take seconds). */
const work = 1_000_000

/** starHops: how many WITH queries or subqueries deep a `*` is followed for columns: past it a source gives none (a long chain of
 *  WITH queries, each reading the last through `*`, would otherwise recurse once per query); unnestHops: how many UNNESTs deep a prefix is mapped; readDepth: how many reads of any kind (a WITH query's
 *  `*`, an UNNEST's array) are followed one inside another, which UNNESTs reset the star count of; unnestDepth: how many UNNESTs, each reading the one before (UNNEST(u1.x) u2), are followed:
 *  past it one gives no fields, as each would otherwise recurse once more; narrowPrefixes: prefixes per object in one second ask (each is a request);
 *  narrowUnnests: UNNEST sources whose element fields a second ask covers; fieldSources: sources a bare column name is looked for
 *  in (an UNNEST of a bare name reads them, and each may be an UNNEST of a bare name). */
export const resolverLimits = { starHops: 64, unnestHops: 8, unnestDepth: 256, readDepth: 512, narrowPrefixes: 4, narrowUnnests: 16, fieldSources: 64, work } as const

/** The column at a field path, case ignored. */
export function columnAt(columns: readonly ScopeColumn[], path: readonly string[]): ScopeColumn | undefined {
  const wanted = path.join('.')
  return columns.find(column => sameName(column.path, wanted))
}

/** Whether language.lookup takes a request: every path segment 1 to segmentChars long, a prefix up to prefixChars. A half-typed
 *  quoted name can give an empty segment; asking with it would refuse the whole batch. */
export function lookupTakes(request: LanguageLookupPath): boolean {
  return request.path.every(segment => segment.length >= 1 && segment.length <= languageLookupLimits.segmentChars) && (request.prefix?.length ?? 0) <= languageLookupLimits.prefixChars
}

/** `lookup` asked only for the requests it takes; the others answer as absent, with nothing. */
export function boundedLookup(lookup: IndexLookup): IndexLookup {
  return async requests => {
    const sent = requests.filter(lookupTakes)
    if (sent.length === requests.length) return lookup(requests)
    const answers = sent.length ? await lookup(sent) : []
    if (!answers) return undefined
    let next = 0
    return requests.map(request => lookupTakes(request) ? answers[next++] : { state: 'absent' as const, path: [], items: [], truncated: false })
  }
}

/** One prefix or exact column name to ask again by when the first answer for an object was cut short. */
export type NarrowPrefix = string | { readonly prefix: string; readonly exact?: boolean }
/** Prefixes to ask again by, per object (its path's key), when the first answer for it was cut short. */
export type Narrowing = ReadonlyMap<string, readonly NarrowPrefix[]>

/** The same prefixes for every object in `paths`; an empty prefix would only repeat the first ask. */
export function narrowing(paths: ReadonlySet<string>, prefixes: readonly NarrowPrefix[]): Narrowing {
  const seen = new Set<string>()
  const kept: NarrowPrefix[] = []
  for (const entry of prefixes) {
    const text = typeof entry === 'string' ? entry : entry.prefix
    if (!text.length) continue
    const id = `${typeof entry === 'string' || !entry.exact ? 'p' : 'e'}:${text}`
    if (seen.has(id)) continue
    seen.add(id)
    kept.push(entry)
  }
  return new Map([...paths].map(path => [path, kept]))
}

/** Two answers for one object (asked by different prefixes) as one. */
function merged(had: LanguageLookupAnswer, more: LanguageLookupAnswer): LanguageLookupAnswer {
  const names = new Set(had.items.map(item => item.name))
  const state = had.state === 'loading' || more.state === 'loading' ? 'loading' : had.state
  return { ...had, state, object: had.object ?? more.object, path: had.object ? had.path : more.path, truncated: had.truncated || more.truncated,
    items: [...had.items, ...more.items.filter(item => !names.has(item.name))] }
}

/** One lookup per completion or hover: the objects the scope reads, by path, each asked once. */
export class ScopeResolver {
  private readonly answers = new Map<string, LanguageLookupAnswer>()
  private readonly cache = new Map<ScopeSource, Kept>()
  /** A select list's columns, shared by every source that reads it (each name of a WITH query). */
  private readonly shapes = new Map<QueryShape, Kept>()
  private readonly shaping = new Set<QueryShape>()
  /** The scope's sources by name (lowercased), nearest first. */
  private named?: Map<string, ScopeSource[]>
  /** Select-list reads and columns merged so far (resolverLimits.work). */
  private spent = 0

  /** Some read was cut by the work cap: what the reads gave is not all there is. */
  overBudget = false
  /** UNNEST reads, and reads of any kind, in progress, each inside the last. */
  private unnesting = 0
  private depth = 0
  /** The last bare-name search in field() passed over a source cut short (or stopped at fieldSources): not finding the name is
   *  not final. */
  private passedCut = false
  private readonly ctes = new Map<string, QueryShape>()
  /** Sources being read: one met again while it is read (a WITH query that reads itself) gives no columns. */
  private readonly reading = new Set<ScopeSource>()
  /** An object's columns by index path, shared by every source that names it. */
  private readonly objects = new Map<string, SourceColumns>()
  /** Cached top-level bare-name lookups (`field([name])`) when `except` was not inside the scanned prefix. */
  private readonly bareFields = new Map<string, { readonly found?: { source: ScopeSource; path: string[]; columns: SourceColumns }; readonly passed: boolean; readonly scanned: ReadonlySet<ScopeSource> }>()
  private readonly lookup: IndexLookup
  failed = false
  /** At least one lookup answered `loading` (cold tier loading from disk): completion is incomplete and hover/definition show a loading note. */
  loading = false
  /** Objects past the request cap went unasked, so the scope's columns are not all here. */
  cut = false

  /** `narrow` asks again, for the objects it names only, the columns that start with its prefixes: a second ask when the first
   *  answer for them was cut short. The other objects are asked as before (the cache answers them). */
  constructor(private readonly scope: QueryScope, private readonly dialect: CompletionDialect, lookup: IndexLookup, private readonly narrow?: Narrowing) {
    this.lookup = boundedLookup(lookup)
    for (const cte of scope.ctes) if (!this.ctes.has(cte.name.toLowerCase())) this.ctes.set(cte.name.toLowerCase(), cte.shape)
  }

  /** Asks the index for every object source in reach (and the objects WITH queries and subqueries read through `*`), plus `extra`,
   *  whose answers it returns; `details` adds columns' descriptions (hover). */
  async load(extra: readonly LanguageLookupPath[] = [], details = false): Promise<readonly LanguageLookupAnswer[]> {
    const paths = new Map<string, string[]>()
    const seen = new Set<ScopeSource | QueryShape>()
    // Breadth first without recursion, within the star budget columns() keeps to.
    let level: ScopeSource[] = [...this.scope.sources]
    for (let hop = 0; level.length && hop <= resolverLimits.starHops; hop++) {
      const next: ScopeSource[] = []
      for (const source of level) {
        if (seen.has(source)) continue
        seen.add(source)
        if (source.kind === 'object') {
          const path = this.dialect.objectPath(source.parts)
          if (path && !paths.has(key(path))) paths.set(key(path), [...path])
        } else if (source.kind === 'cte' || source.kind === 'derived') {
          const shape = source.kind === 'cte' ? source.shape ?? this.cte(source.cte) : source.shape
          if (shape && !seen.has(shape)) { seen.add(shape); for (const star of shape.stars) next.push(star) }
        }
      }
      level = next
    }
    // One request per object (by its first prefix when asked again), then the further prefixes: past the request cap those go
    // unasked before any object does.
    const asks: { path: string[]; prefix?: string; exact?: boolean }[] = []
    const more: { path: string[]; prefix: string; exact?: boolean }[] = []
    let dropped = false
    for (const path of paths.values()) {
      const all = this.narrow?.get(key(path)) ?? []
      dropped ||= all.length > resolverLimits.narrowPrefixes
      const prefixes = all.slice(0, resolverLimits.narrowPrefixes)
      const toAsk = (entry: NarrowPrefix) => typeof entry === 'string'
        ? { path, prefix: entry }
        : { path, prefix: entry.prefix, ...entry.exact ? { exact: true } : {} }
      asks.push(prefixes.length ? toAsk(prefixes[0]) : { path })
      for (const prefix of prefixes.slice(1)) more.push(toAsk(prefix))
    }
    for (const ask of more) asks.push(ask)
    const kept = asks.slice(0, Math.max(0, languageLookupLimits.requests - extra.length))
    this.cut = dropped || kept.length < asks.length
    // Exact ancestor checks take 1 item; remaining requests share the rest of the answer budget.
    const exactCount = kept.filter(ask => ask.exact).length
    const prefixCount = Math.max(1, kept.length - exactCount)
    const share = Math.max(1, Math.min(languageLookupLimits.items, Math.floor((languageLookupLimits.totalItems - exactCount - extra.reduce((sum, request) => sum + (request.limit ?? languageLookupLimits.defaultItems), 0)) / prefixCount)))
    const wanted: LanguageLookupPath[] = kept.map(ask => ({
      path: ask.path,
      limit: ask.exact ? 1 : share,
      ...ask.prefix !== undefined ? { prefix: ask.prefix } : {},
      ...ask.exact ? { exact: true } : {},
      ...details ? { details } : {}
    }))
    const requests = [...extra, ...wanted]
    if (!requests.length) return []
    const answers = await this.lookup(requests)
    if (!answers) { this.failed = true; return [] }
    for (const answer of answers) if (answer?.state === 'loading') this.loading = true
    wanted.forEach((request, index) => {
      const answer = answers[extra.length + index]
      if (!answer) return
      const had = this.answers.get(key(request.path))
      this.answers.set(key(request.path), had ? merged(had, answer) : answer)
    })
    return answers.slice(0, extra.length)
  }

  /** Whether the resolved lookup answer for `path` reported `state === 'loading'`. */
  isLoading(path: readonly string[]): boolean {
    const exact = this.answers.get(key(path))
    if (exact) return exact.state === 'loading'
    const low = key(path).toLowerCase()
    for (const [candidate, answer] of this.answers) {
      if (candidate.toLowerCase() === low && answer.state === 'loading') return true
    }
    return false
  }

  cte(name: string): QueryShape | undefined { return this.ctes.get(name.toLowerCase()) }

  /** The objects (by the path asked) whose answer held fewer columns than the index has. */
  cutShort(): ReadonlySet<string> {
    return new Set([...this.answers].filter(([, answer]) => answer.truncated && answer.object).map(([path]) => path))
  }

  /** The prefix a field path written on `source` means on the object beneath it, and that object (its path's key) when known:
   *  through an UNNEST, the array's path first (i.alpha over UNNEST(w.zrec) is zrec.alpha; over UNNEST(zrec) not yet found, the
   *  same); through `*`, the same names. */
  async prefixThrough(source: ScopeSource, path: readonly string[], typed: string, depth = 0): Promise<{ prefix: string; object?: string }> {
    if (source.kind === 'unnest' && depth < resolverLimits.unnestHops) {
      const inner = await this.field(source.path, source)
      if (inner) return this.prefixThrough(inner.source, [...inner.path, ...path], typed, depth + 1)
      return { prefix: [...source.path, ...path, typed].join('.') }
    }
    const objectPath = source.kind === 'object' ? this.dialect.objectPath(source.parts) : undefined
    return { prefix: [...path, typed].join('.'), ...objectPath ? { object: key(objectPath) } : {} }
  }

  /** Every source's columns, read one after another: a source read while another is still being read would meet it in `reading`
   *  and get no columns (UNNEST(o.items) beside o). */
  async all(sources: readonly ScopeSource[]): Promise<SourceColumns[]> {
    const given: SourceColumns[] = new Array(sources.length)
    for (let i = 0; i < sources.length; i++) {
      const source = sources[i]
      given[i] = this.cachedColumns(source, 0) ?? await this.columns(source)
    }
    return given
  }

  /** Synchronously returns a source's columns when already resolved or directly readable (objects and settled CTEs/subqueries). */
  private cachedColumns(source: ScopeSource, hops: number): SourceColumns | undefined {
    if (this.reading.has(source)) return unread
    const kept = this.cache.get(source)
    if (serves(kept, hops) && kept.value !== undefined) return kept.value
    if (hops > resolverLimits.starHops || this.depth >= resolverLimits.readDepth) return { columns: [], truncated: true, budget: true }
    if (source.kind === 'object') return this.objectColumns(source)
    if (source.kind === 'cte' || source.kind === 'derived') {
      const shape = source.kind === 'cte' ? source.shape ?? this.cte(source.cte) : source.shape
      if (!shape) return unread
      const keptShape = this.shapes.get(shape)
      if (serves(keptShape, hops) && keptShape.value !== undefined) return keptShape.value
    }
    return undefined
  }

  /** Synchronously resolves an indexed object source's columns (cached per object path). */
  private objectColumns(source: Extract<ScopeSource, { kind: 'object' }>): SourceColumns {
    const path = this.dialect.objectPath(source.parts)
    if (!path) return unread
    const pathKey = key(path)
    let shared = this.objects.get(pathKey)
    if (!shared) {
      const answer = this.answers.get(pathKey)
      const isLoading = answer?.state === 'loading'
      if (!answer?.object) {
        shared = { columns: [], truncated: false, path, ...isLoading ? { loading: true } : {} }
      } else {
        const cols: ScopeColumn[] = answer.items.map(item => ({ path: item.name, type: item.type, nullable: item.nullable, description: item.description }))
        const extras = this.dialect.pseudoColumns?.(answer.object, source.parts) ?? []
        if (extras.length) {
          const existing = new Set(cols.map(col => col.path.toLowerCase()))
          for (const extra of extras) {
            if (existing.has(extra.name.toLowerCase())) continue
            existing.add(extra.name.toLowerCase())
            cols.push({ path: extra.name, type: extra.type, description: extra.description, pseudo: extra.pseudo ?? true })
          }
        }
        shared = { path: answer.path, object: answer.object, truncated: answer.truncated, columns: cols, ...isLoading ? { loading: true } : {} }
      }
      this.objects.set(pathKey, shared)
    }
    return shared
  }

  /** A source's columns: the index's for an object, the select list's (with `*` expanded) for a WITH query or subquery. The grammar
   *  has already said which names are WITH queries (kind cte); an object is always the index's. */
  columns(source: ScopeSource, hops = 0): Promise<SourceColumns> {
    if (this.reading.has(source)) return Promise.resolve(unread)
    const kept = this.cache.get(source)
    if (serves(kept, hops)) return kept.found
    if (hops > resolverLimits.starHops || this.depth >= resolverLimits.readDepth) return Promise.resolve({ columns: [], truncated: true, budget: true })
    if (source.kind === 'object') return Promise.resolve(this.objectColumns(source))
    this.reading.add(source)
    const entry: Kept = { hops, found: Promise.resolve(unread) }
    this.depth++
    entry.found = this.read(source, hops).finally(() => this.depth--).then(given => {
      if (given !== unread) { entry.budget = given.budget === true; entry.value = given }
      else if (this.cache.get(source) === entry) this.cache.delete(source)
      return given
    }).finally(() => this.reading.delete(source))
    this.cache.set(source, entry)
    return entry.found
  }

  private async read(source: ScopeSource, hops: number): Promise<SourceColumns> {
    switch (source.kind) {
      case 'object': return this.objectColumns(source)
      case 'cte': { const shape = source.shape ?? this.cte(source.cte); return shape ? this.shape(shape, hops) : { columns: [], truncated: false } }
      case 'derived': return this.shape(source.shape, hops)
      case 'unnest': {
        if (this.spent > resolverLimits.work) { this.overBudget = true; return { columns: [], truncated: true, budget: true } }
        if (this.unnesting >= resolverLimits.unnestDepth) return { columns: [], truncated: true }
        this.spent++
        // UNNEST(hits) AS hits: the path names what the source reads, not the source itself.
        this.unnesting++
        let field: Awaited<ReturnType<ScopeResolver['field']>>
        try { field = await this.field(source.path, source) } finally { this.unnesting-- }
        // Not found: it may lie past what a table, or a source, cut short gave.
        if (!field) return { columns: [], truncated: this.passedCut || this.overBudget || this.cutShort().size > 0 }
        this.spent += field.columns.columns.length
        const prefix = field.path.length
        return { truncated: field.columns.truncated, columns: childrenAndBelow(field.columns.columns, field.path).map(column => ({ ...column, path: column.path.split('.').slice(prefix).join('.') })) }
      }
    }
  }

  /** A select list's columns, read once however many sources name it; one met again while it is read gives none. */
  private shape(shape: QueryShape, hops: number): Promise<SourceColumns> {
    if (this.shaping.has(shape)) return Promise.resolve(unread)
    const kept = this.shapes.get(shape)
    if (serves(kept, hops)) return kept.found
    this.shaping.add(shape)
    const entry: Kept = { hops, found: Promise.resolve(unread) }
    entry.found = this.readShape(shape, hops).then(given => {
      entry.budget = given.budget === true
      entry.value = given
      return given
    }).finally(() => this.shaping.delete(shape))
    this.shapes.set(shape, entry)
    return entry.found
  }

  /** A select list's columns: its named ones, then every column its `*` sources give (their top level and below). */
  private async readShape(shape: QueryShape, hops: number): Promise<SourceColumns> {
    const columns: ScopeColumn[] = shape.columns.map(path => ({ path }))
    const known = new Set(columns.map(column => column.path.toLowerCase()))
    let truncated = false
    let budget = false
    this.spent++
    const seenGiven = new Set<SourceColumns>()
    for (const star of shape.stars) {
      if (this.spent > resolverLimits.work) { this.overBudget = true; return { columns, truncated: true, budget: true } }
      const nextHops = hops + 1
      const given = this.cachedColumns(star, nextHops) ?? await this.columns(star, nextHops)
      this.spent += given.columns.length
      truncated ||= given.truncated
      budget ||= given.budget === true
      if (seenGiven.has(given)) continue
      seenGiven.add(given)
      for (const column of given.columns) {
        if (column.pseudo) continue
        let inherited = column
        if (shape.starNames) {
          const root = column.path.split('.', 1)[0]
          const replacement = shape.starNames.get(root.toLowerCase())
          if (replacement === null) continue
          if (replacement !== undefined) inherited = { ...column, path: replacement + column.path.slice(root.length) }
        }
        const name = inherited.path.toLowerCase()
        if (known.has(name)) continue
        known.add(name)
        columns.push(inherited)
      }
    }
    return { columns, truncated, ...budget ? { budget: true as const } : {} }
  }

  /** What a written chain names, for member completion, UNNEST and hover: a source by its name then a field path in it, else a
   *  column (and fields) of a source in reach, nearest first. */
  async field(parts: readonly string[], except?: ScopeSource): Promise<{ source: ScopeSource; path: string[]; columns: SourceColumns } | undefined> {
    if (!parts.length) return
    if (!this.named) {
      this.named = new Map()
      for (const source of this.scope.sources) {
        if (source.name === undefined) continue
        const name = source.name.toLowerCase()
        const list = this.named.get(name)
        if (list) list.push(source)
        else this.named.set(name, [source])
      }
    }
    const found = this.named.get(parts[0].toLowerCase())?.find(source => source !== except)
    const named = found?.kind === 'derived' ? found.qualified ?? found : found
    if (named) return { source: named, path: parts.slice(1), columns: this.cachedColumns(named, 0) ?? await this.columns(named) }
    const headLower = parts[0].toLowerCase()
    const canCacheBare = this.unnesting <= 1 && this.depth <= 1
    if (canCacheBare) {
      const cached = this.bareFields.get(headLower)
      if (cached && cached.found?.source !== except && (!except || !cached.scanned.has(except))) {
        this.passedCut = cached.passed
        return cached.found ? { source: cached.found.source, path: [...parts], columns: cached.found.columns } : undefined
      }
    }
    const seen = new Set<SourceColumns>()
    const scanned = new Set<ScopeSource>()
    let looked = 0
    let passed = false
    let skippedExcept = false
    for (const source of this.scope.sources) {
      if (source === except) { skippedExcept = true; continue }
      if (looked++ >= resolverLimits.fieldSources) { passed = true; break }
      scanned.add(source)
      const columns = this.cachedColumns(source, 0) ?? await this.columns(source)
      passed ||= columns.truncated
      if (seen.has(columns)) continue
      seen.add(columns)
      // By its top-level name: a narrowed answer holds a STRUCT's fields (zrec.a) without the STRUCT itself.
      if (headsOf(columns).has(headLower)) {
        const found = { source, path: [...parts], columns }
        if (canCacheBare && !skippedExcept && !this.overBudget) this.bareFields.set(headLower, { found, passed: false, scanned })
        this.passedCut = false
        return found
      }
    }
    if (canCacheBare && !skippedExcept && !this.overBudget) this.bareFields.set(headLower, { passed, scanned })
    this.passedCut = passed
  }

  /** Whether the last bare name field() looked for and did not find may lie in a source cut short. */
  get missedCut(): boolean { return this.passedCut }
}

/** Every column at or below `parent`, excluding `parent` itself. */
function childrenAndBelow(columns: readonly ScopeColumn[], parent: readonly string[]): ScopeColumn[] {
  const prefix = parent.join('.').toLowerCase() + '.'
  return columns.filter(column => column.path.toLowerCase().startsWith(prefix))
}

const key = (path: readonly string[]) => {
  for (let i = 0; i < path.length; i++) if (path[i].includes('\0')) return `\0${JSON.stringify(path)}`
  return `${path.length}\0${path.join('\0')}`
}
