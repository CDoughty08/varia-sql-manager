import { z } from 'zod'
import { isBigQueryName } from '../bigquery/names'
import { languageLimits } from '../language-service'
import { providerIds, type ProviderId } from '../providers'

export const queryHintLimits = { items: 2_000, edges: 4_000, metadataBytes: 256 * 1024, responseBytes: 1024 * 1024 } as const

// All references are local to one analysis revision. Zero-based half-open offsets count UTF-16 code units.
const id = z.int().min(0).max(2 ** 31 - 1)
const offset = z.int().min(0).max(languageLimits.documentCharacters)
export const hintSpanSchema = z.strictObject({ start: offset, end: offset }).refine(s => s.start < s.end)
export const hintLabelSchema = z.string().min(1).max(1024).refine(s => s.trim().length > 0 && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(s))
const evidence = z.enum(['syntax', 'index', 'inferred', 'described', 'estimated', 'observed'])
const reason = z.enum(['ambiguous', 'unresolved', 'unsupported', 'incompleteMetadata', 'unknownWidth', 'budget'])
const facet = <T extends z.ZodType>(value: T) => z.union([
  z.strictObject({ value, evidence }),
  z.strictObject({ unknown: reason })
])

// Storage capacity and expression type parameters are separate from the formatted type label.
const dataType = z.strictObject({
  base: hintLabelSchema,
  capacity: z.strictObject({
    size: z.union([z.int().positive(), z.literal('max')]),
    unit: z.enum(['bytes', 'characters', 'utf16'])
  }).optional(),
  precision: z.int().min(1).max(255).optional(),
  scale: z.int().min(0).max(255).optional(),
  collation: hintLabelSchema.optional()
}).refine(t => t.precision === undefined || t.scale === undefined || t.scale <= t.precision)

const conversion = z.strictObject({
  from: dataType, to: dataType, context: z.enum(['predicate', 'join', 'expression', 'write', 'set']),
  column: z.boolean(), explicit: z.boolean(), certainLoss: z.literal(true).optional(), literalLength: offset.optional(), integerFits: z.literal(true).optional()
}).refine(({ from, to, context, explicit }) =>
  (!explicit || context === 'expression') &&
  (from.base !== to.base || from.capacity?.size !== to.capacity?.size || from.capacity?.unit !== to.capacity?.unit ||
    from.precision !== to.precision || from.scale !== to.scale || from.collation !== to.collation))
const argument = z.strictObject({
  routine: z.enum(['procedure', 'udf', 'builtIn']), parameter: hintLabelSchema, literal: z.boolean(), sameName: z.boolean(),
  type: hintLabelSchema.optional(), mode: z.enum(['IN', 'OUT', 'INOUT']).optional()
})
const key = z.strictObject({
  child: hintLabelSchema, parent: hintLabelSchema, name: hintLabelSchema.optional(),
  enforcement: z.enum(['enforced', 'declared', 'unenforced']), unique: z.literal(true).optional(),
  pairs: z.array(z.strictObject({ child: hintLabelSchema, parent: hintLabelSchema, matched: z.boolean() })).min(1).max(32)
})

const anchor = { id, span: hintSpanSchema }
const site = { ...anchor, scope: id }
const named = { ...site, name: facet(hintLabelSchema).optional() }
const typed = { ...named, type: facet(dataType).optional(), nullable: facet(z.boolean()).optional() }
const operand = {
  ...typed, origin: z.array(hintLabelSchema).min(1).max(5).optional(),
  qualifier: hintLabelSchema.optional(), relation: id.optional(), sourceFree: z.literal(true).optional()
}
const ordinal = z.int().positive().max(languageLimits.documentCharacters)
const object = z.strictObject({
  path: z.tuple([hintLabelSchema, hintLabelSchema, hintLabelSchema]),
  kind: z.enum(['table', 'view', 'procedure', 'function', 'routine']),
  alias: hintLabelSchema.optional(), columns: id.optional(), indexes: id.optional()
})
const objectPath = z.array(hintLabelSchema).length(3)
const projection = z.strictObject({
  path: objectPath, columns: z.array(hintLabelSchema).min(1).max(queryHintLimits.items),
  types: z.array(hintLabelSchema.nullable()).max(queryHintLimits.items).optional(),
  dataTypes: z.array(dataType.nullable()).max(queryHintLimits.items).optional()
}).refine(p => (!p.types || p.types.length === p.columns.length) && (!p.dataTypes || p.dataTypes.length === p.columns.length) &&
  new Set(p.columns).size === p.columns.length)
export type QueryHintProjection = z.infer<typeof projection>
const item = z.discriminatedUnion('kind', [
  // The adapter must positively identify a returned projection. A root INSERT ... SELECT also has outputs.
  z.strictObject({
    ...anchor, kind: z.literal('scope'), parent: id.optional(), returnsRows: z.literal(true).optional(),
    describeCandidate: z.literal(true).optional(),
    destination: z.array(hintLabelSchema).min(1).max(4).optional(),
    setOperator: z.enum(['union', 'intersect', 'except']).optional(),
    wildcardMatch: z.enum(['position', 'name']).optional(),
    valuesRow: z.int().positive().max(queryHintLimits.items).optional(),
    declarationKind: z.enum(['cte', 'derived', 'temp', 'tableVariable']).optional(),
    declaration: hintLabelSchema.optional(), identifier: hintSpanSchema.optional(),
    columnsComplete: z.literal(true).optional(), referencesComplete: z.literal(true).optional()
  }),
  z.strictObject({ ...named, kind: z.literal('source'), path: objectPath.optional(), local: z.literal(true).optional(),
    definitionId: id.optional(), usage: z.enum(['read', 'write']).optional(), object: object.optional() }),
  z.strictObject({ ...operand, kind: z.literal('expression'), form: z.literal('column').optional() }),
  z.strictObject({ ...site, kind: z.literal('conversion'), conversion }),
  z.strictObject({ ...typed, kind: z.literal('target'), ordinal, implicit: z.literal(true).optional() }),
  z.strictObject({ ...site, kind: z.literal('argument'), argument }),
  z.strictObject({ ...site, kind: z.literal('relationship'), key }),
  z.strictObject({ ...site, kind: z.literal('partialKey'), key }),
  z.strictObject({
    ...operand, kind: z.literal('output'), ordinal: ordinal.optional(),
    // Keep the expression range for inspection and mapping. Place a label after any explicit alias.
    form: z.enum(['column', 'cast', 'literal', 'local', 'expression']).optional(),
    aliasEnd: offset.optional(),
    aliasStart: offset.optional(),
    computation: z.enum(['aggregate', 'window']).optional(),
    nullExtended: z.literal(true).optional(),
    setType: z.strictObject({ value: dataType, evidence: z.literal('inferred') }).optional()
  }),
  // A SQL Server declaration can give the output a different name outside its SELECT.
  z.strictObject({ ...named, kind: z.literal('ordinal'), output: id, clause: z.enum(['orderBy', 'groupBy']) }),
  // A star is a gap in the projection, never a one-column expression. Hints resolve it through Expand *.
  z.strictObject({ ...site, kind: z.literal('star'), source: id.optional(), sources: z.array(id).min(2).max(64).optional(),
    replacements: z.array(id).min(1).max(queryHintLimits.items).optional() })
])
const edge = z.strictObject({
  kind: z.enum(['contributes', 'assigns', 'branch', 'branchByName']),
  from: id, to: id, evidence: evidence.extract(['syntax', 'index', 'inferred'])
})

export type QueryHintItem = z.infer<typeof item>
export type QueryHintEdge = z.infer<typeof edge>
export type QueryHintDataType = z.infer<typeof dataType>
export type QueryHintConversion = z.infer<typeof conversion>

/** Shape only. A response must also pass validHintGraph against the original request. */
export const hintGraphShape = z.strictObject({
  provider: z.enum(providerIds),
  items: z.array(item).max(queryHintLimits.items),
  edges: z.array(edge).max(queryHintLimits.edges),
  projections: z.array(projection).min(1).max(queryHintLimits.items).optional(),
  isIncomplete: z.boolean(),
  reasons: z.array(reason).max(reason.options.length)
})
export type QueryHintGraph = z.infer<typeof hintGraphShape>

interface ScopeState {
  root: number
  returnsRows: boolean
  start: number
  end: number
  projectionEnd: number
  ordinalEnd?: number
  next: number | undefined
  targetEnd: number
  target: number
  implicit?: { start: number, evidence: string, names: Set<string> }
  row?: number
  rowEnd?: number
  names: Map<string, number>
}

// Be conservative for non-ASCII identifiers until the binder can supply a proven comparison key.
export const queryHintNameKey = (name: string) => /^[\x20-\x7e]+$/.test(name) ? name.toLowerCase() : name

// Only the dialect adapter can prove SQL semantics. Check all structural claims again at the graph boundary.
function legalEdge(from: QueryHintItem, to: QueryHintItem, kind: QueryHintEdge['kind'], scopes: Map<number, ScopeState>, items: Map<number, QueryHintItem>): boolean {
  if (from.id === to.id || from.kind === 'scope' || to.kind === 'scope') return false
  const left = scopes.get(from.scope)
  const right = scopes.get(to.scope)
  // Cross-statement flow needs separate proof of a script-local declaration and its lifetime.
  if (!left || !right) return false
  if (left.root !== right.root) {
    if (kind !== 'contributes' || from.kind !== 'output' || (to.kind !== 'expression' && to.kind !== 'output') ||
      to.relation === undefined || left.end > right.start) return false
    const declaration = items.get(from.scope), use = items.get(to.relation)
    return declaration?.kind === 'scope' && (declaration.declarationKind === 'temp' || declaration.declarationKind === 'tableVariable') &&
      use?.kind === 'source' && use.definitionId === declaration.id && use.usage === 'read'
  }
  switch (kind) {
    case 'assigns':
      return from.kind === 'output' && to.kind === 'target' && from.ordinal === to.ordinal && left.next === right.target
    case 'branch':
      return from.kind === 'output' && to.kind === 'output' && from.scope !== to.scope
        && from.ordinal !== undefined && from.ordinal === to.ordinal && left.next !== undefined && left.next === right.next
    case 'branchByName': {
      if (from.kind !== 'output' || to.kind !== 'output' || from.scope === to.scope || !from.name || !('value' in from.name)) return false
      if (left.next === undefined || right.next === undefined || left.names.size !== left.next - 1 || right.names.size !== right.next - 1) return false
      const key = queryHintNameKey(from.name.value)
      return left.names.get(key) === from.id && right.names.get(key) === to.id
    }
    case 'contributes':
      return (from.kind === 'source' || from.kind === 'expression' || from.kind === 'output')
        && (to.kind === 'expression' || to.kind === 'output')
  }
}

const localEvidence = (origin: z.infer<typeof evidence>) => origin === 'syntax' || origin === 'index' || origin === 'inferred'

function validEvidence(provider: ProviderId, node: QueryHintItem, scope: ScopeState, origin: z.infer<typeof evidence>): boolean {
  if (localEvidence(origin)) return true
  if (node.kind !== 'output' || !scope.returnsRows || node.ordinal === undefined) return false
  return origin === 'observed' || (provider === 'sqlserver' ? origin === 'described' : origin === 'estimated')
}

export function hintBoundary(text: string, at: number): boolean {
  return at <= text.length && !(at > 0 && at < text.length &&
    ((text.charCodeAt(at - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(at) & 0xfc00) === 0xdc00
      || text[at - 1] === '\r' && text[at] === '\n'))
}

function conversionUnit(type: QueryHintDataType, provider: ProviderId) {
  if (!type.capacity) return true
  const { size, unit } = type.capacity
  if (provider === 'bigquery') return size !== 'max' &&
    (type.base === 'STRING' && unit === 'characters' || type.base === 'BYTES' && unit === 'bytes')
  if (size === 'max' && !['varchar', 'nvarchar', 'varbinary'].includes(type.base)) return false
  return ['char', 'varchar', 'binary', 'varbinary'].includes(type.base) && unit === 'bytes' ||
    ['nchar', 'nvarchar'].includes(type.base) && unit === 'utf16'
}

// Only the catalogue's aligned evidence is eligible. A projected GoogleSQL value has
// no storage facets, even when its source column declares a parameterized type.
export function validProjectionType(provider: ProviderId, type: QueryHintDataType) {
  if (provider === 'bigquery') return Object.keys(type).length === 1 &&
    ['INT64', 'NUMERIC', 'BIGNUMERIC', 'FLOAT64', 'STRING', 'BYTES'].includes(type.base)
  // Match TsqlQueryHintTypes.ValidProjection, including capacities and collations.
  const { base, capacity, collation, precision, scale } = type
  if (collation !== undefined && (!/^(?:n?char|n?varchar)$/.test(base) || !/^[A-Za-z0-9_]{1,128}$/.test(collation))) return false
  if (capacity) return conversionUnit(type, 'sqlserver') && precision === undefined && scale === undefined &&
    (capacity.size === 'max' || capacity.size <= (capacity.unit === 'utf16' ? 4000 : 8000))
  if (base === 'decimal' || base === 'numeric') return precision !== undefined && precision <= 38 && scale !== undefined
  if (precision !== undefined) return false
  if (base === 'time' || base === 'datetime2' || base === 'datetimeoffset') return scale !== undefined && scale <= 7
  return scale === undefined && ['tinyint', 'smallint', 'int', 'bigint', 'bit', 'money', 'smallmoney', 'date', 'datetime',
    'smalldatetime', 'uniqueidentifier', 'real'].includes(base)
}

// Length is a value fact about one direct literal, never an expression type parameter.
// A cast can establish overflow in SQL Server. An oversized GoogleSQL write can be rejected.
function googleLiteralLength(base: string, source: string) {
  if (base !== 'STRING' && base !== 'BYTES') return
  const token = base === 'BYTES' ? source.slice(1) : source
  if (base === 'BYTES' && source[0]?.toUpperCase() !== 'B') return
  if (token.length < 2 || token[0] !== "'" && token[0] !== '"' || token.at(-1) !== token[0]) return
  let length = 0
  for (const point of token.slice(1, -1)) {
    if (point === '\\' || point === token[0] || base === 'BYTES' && (point < ' ' || point > '~')) return
    length++
  }
  return length
}

/** A matched GoogleSQL REPLACE expression has its own source span. Never retain its text. */
export function replacementLiteral(change: QueryHintConversion, source: string): QueryHintConversion {
  if (change.column) return change
  if (source.length <= 20 && validIntegerFit('bigquery', change, source)) return { ...change, integerFits: true }
  if (change.context !== 'write') return change
  const size = change.to.capacity?.size
  if (change.from.base !== change.to.base || typeof size !== 'number') return change
  const literalLength = googleLiteralLength(change.from.base, source)
  if (literalLength === undefined) return change
  return { ...change, literalLength, ...literalLength > size ? { certainLoss: true } : {} }
}

function validLength(provider: ProviderId, change: QueryHintConversion, source: string) {
  const { literalLength, certainLoss, from, to } = change
  const limit = to.capacity
  if (!limit || limit.size === 'max' || change.column) return false
  if (provider === 'bigquery') return literalLength !== undefined && change.context === 'write' &&
    from.base === to.base && !from.capacity && (literalLength > limit.size) === !!certainLoss &&
    literalLength === googleLiteralLength(from.base, source)
  const prefix = from.base === 'nvarchar' ? 'N' : ''
  const quote = source[prefix.length]
  if (source.length < prefix.length + 2 || source.slice(0, prefix.length).toUpperCase() !== prefix ||
    quote !== "'" || source.at(-1) !== quote) return false
  const content = source.slice(prefix.length + 1, -1)
  const actual = from.capacity
  if (literalLength !== undefined || !change.explicit || !actual || actual.size === 'max' ||
    actual.size <= limit.size || actual.unit !== limit.unit || !['varchar', 'nvarchar'].includes(from.base) ||
    !['char', 'varchar', 'nchar', 'nvarchar'].includes(to.base)) return false
  // ScriptDom decodes doubled delimiters. Only ASCII has a proven byte width without a code page.
  let length = 0, discarded = false
  for (let i = 0; i < content.length; i++) {
    if (content[i] === quote && content[++i] !== quote) return false
    if (actual.unit === 'bytes' && content.charCodeAt(i) > 127) return false
    length++
    if (length > limit.size && content[i] !== ' ') discarded = true
  }
  return length === actual.size && discarded
}

function validIntegerFit(provider: ProviderId, change: QueryHintConversion, source: string) {
  if (change.column || change.literalLength !== undefined || change.certainLoss || !/^[+-]?[0-9]+$/.test(source)) return false
  const n = BigInt(source)
  const { from, to } = change
  if (provider === 'sqlserver') {
    if (from.base !== 'int' || n < -2147483648n || n > 2147483647n) return false
    if (to.base === 'tinyint') return n >= 0n && n <= 255n
    if (to.base === 'smallint') return n >= -32768n && n <= 32767n
    if (to.base === 'smallmoney') return n >= -214748n && n <= 214748n
    if (to.base !== 'decimal' && to.base !== 'numeric') return false
  } else {
    if (from.base !== 'INT64' || n < -9223372036854775808n || n > 9223372036854775807n) return false
    if (to.base === 'FLOAT64') return BigInt(Number(n)) === n
    if (to.base !== 'NUMERIC' && to.base !== 'BIGNUMERIC') return false
  }
  return to.precision !== undefined && to.scale !== undefined &&
    (n === 0n || (n < 0n ? -n : n).toString().length <= to.precision - to.scale)
}

/** Passive analysis cannot claim provider evidence. Index evidence requires a live binding. */
export function validHintGraph(value: QueryHintGraph, text: string, passive?: { connected: boolean; metadataBytes: number; families: readonly string[] }): boolean {
  if (value.isIncomplete !== (value.reasons.length > 0) || new Set(value.reasons).size !== value.reasons.length) return false
  if (passive && !passive.connected && value.edges.some(edge => edge.evidence === 'index')) return false
  const items = new Map<number, QueryHintItem>()
  const replacementColumns = new Set<number>()
  const scopes = new Map<number, ScopeState>()
  const encoder = new TextEncoder()
  const typeBytes = ({ base, collation }: QueryHintDataType) => encoder.encode(base).length + (collation ? encoder.encode(collation).length : 0)
  let metadataBytes = passive?.metadataBytes ?? 0
  let literalBudget = text.length
  let unknownWidth = false
  let statementEnd = 0
  let projected = 0
  const paths = new Set<string>()
  const referenced = new Set<string>()
  if (value.projections && passive && !passive.connected) return false
  for (const projection of value.projections ?? []) {
    const key = JSON.stringify(projection.path)
    projected += projection.columns.length
    if (paths.has(key) || projected > queryHintLimits.items) return false
    if (value.provider === 'bigquery') {
      const [project, dataset, table] = projection.path
      if (!isBigQueryName('project', project) || !isBigQueryName('dataset', dataset) || !isBigQueryName('table', table) ||
        /^(?:_SESSION|INFORMATION_SCHEMA)$/i.test(dataset) ||
        projection.columns.some(name => !isBigQueryName('column', name) ||
          /^_(?:PARTITIONTIME|PARTITIONDATE|TABLE_SUFFIX|FILE_NAME|CHANGE_TYPE|CHANGE_TIMESTAMP|CHANGE_SEQUENCE_NUMBER|ROW_TIMESTAMP)$/i.test(name)) ||
        new Set(projection.columns.map(name => name.toLowerCase())).size !== projection.columns.length) return false
    }
    paths.add(key)
    for (const part of projection.path) metadataBytes += encoder.encode(part).length
    for (const name of projection.columns) metadataBytes += encoder.encode(name).length
    for (const type of projection.types ?? []) if (type) metadataBytes += encoder.encode(type).length
    if (projection.dataTypes) {
      if (passive && !passive.families.some(id => id === 'implicitConversion' || id === 'narrowing') ||
        projection.dataTypes.some(type => type && !validProjectionType(value.provider, type))) return false
      metadataBytes += encoder.encode(JSON.stringify(projection.dataTypes)).length
    }
    if (metadataBytes > queryHintLimits.metadataBytes) return false
  }

  // Owners precede children. Within each scope the projection and target lists are complete,
  // even if unrelated scopes are omitted. A gap blocks ordinal claims but leaves later type facts intact.
  for (const node of value.items) {
    const { start, end } = node.span
    if (items.has(node.id) || !hintBoundary(text, start) || !hintBoundary(text, end)) return false
    const parent = node.kind === 'scope' ? node.parent : node.scope
    const scope = parent === undefined ? undefined : scopes.get(parent)
    if (parent !== undefined && (!scope || start < scope.start || end > scope.end)) return false
    if (node.kind === 'scope') {
      if (scope && node.returnsRows) return false
      if (node.describeCandidate && (!node.returnsRows || node.declarationKind || value.provider !== 'sqlserver' ||
        passive && !passive.connected)) return false
      if (node.declarationKind || node.declaration || node.identifier) {
        const token = node.identifier
        if (!node.declarationKind || !node.declaration || !token || token.start < start || token.end > end ||
          !hintBoundary(text, token.start) || !hintBoundary(text, token.end) ||
          node.declarationKind === 'tableVariable' && value.provider !== 'sqlserver') return false
        metadataBytes += encoder.encode(node.declaration).length
        if (metadataBytes > queryHintLimits.metadataBytes) return false
      }
      if ((node.columnsComplete || node.referencesComplete) &&
        (!node.declarationKind || node.declarationKind === 'derived')) return false
      if (node.destination) {
        if (scope || node.returnsRows) return false
        for (const part of node.destination) metadataBytes += encoder.encode(part).length
        if (metadataBytes > queryHintLimits.metadataBytes) return false
      }
      if (node.setOperator && (!scope || node.valuesRow !== undefined)) return false
      if (node.wildcardMatch && (!scope || node.wildcardMatch === 'name' && value.provider !== 'bigquery')) return false
      if (node.valuesRow !== undefined) {
        if (!scope || scope.returnsRows || node.valuesRow !== (scope.row ?? 0) + 1 || start < (scope.rowEnd ?? scope.targetEnd)) return false
        scope.row = node.valuesRow
        scope.rowEnd = end
      }
      if (!scope) {
        if (start < statementEnd) return false
        statementEnd = end
      }
      scopes.set(node.id, {
        root: scope?.root ?? node.id, returnsRows: node.returnsRows === true, start, end,
        projectionEnd: start, next: 1, targetEnd: start, target: 1, names: new Map()
      })
    } else if (scope) {
      if (node.kind === 'source' && node.object) {
        const { kind, path, alias, indexes, columns } = node.object
        if (node.local || node.path || passive && !passive.connected || node.definitionId !== undefined || !node.usage ||
          !node.name || !('value' in node.name) || node.name.value !== path[2] ||
          node.usage === 'write' && kind !== 'table' && kind !== 'view' ||
          columns !== undefined && (kind === 'procedure' || kind === 'routine') ||
          indexes !== undefined && kind !== 'table' && kind !== 'view') return false
        if (value.provider === 'bigquery') {
          if (kind === 'procedure' || kind === 'function' || indexes !== undefined || !isBigQueryName('project', path[0]) ||
            !isBigQueryName('dataset', path[1]) || ['_SESSION', 'INFORMATION_SCHEMA'].includes(path[1].toUpperCase()) ||
            !isBigQueryName(kind === 'routine' ? 'routine' : 'table', path[2])) return false
        } else if (kind === 'routine' || alias && alias.length > 128 || path.some(part => part.length > 128) || /^[#@]/.test(path[2])) return false
        for (const part of path) metadataBytes += encoder.encode(part).length
        if (alias) metadataBytes += encoder.encode(alias).length
      }
      if (node.kind === 'conversion') {
        const change = node.conversion
        if (!conversionUnit(change.from, value.provider) || !conversionUnit(change.to, value.provider)) return false
        if (change.literalLength !== undefined || change.certainLoss) {
          literalBudget -= end - start
          if (literalBudget < 0 || !validLength(value.provider, change, text.slice(start, end))) return false
        }
        if (change.integerFits && (end - start > 20 || !validIntegerFit(value.provider, change, text.slice(start, end)))) return false
        if (passive && !passive.families.includes('narrowing') &&
          (change.explicit || !passive.families.includes('implicitConversion'))) return false
        metadataBytes += typeBytes(change.from) + typeBytes(change.to)
      }
      if (node.kind === 'argument') {
        const { mode, routine, literal } = node.argument
        if (passive && (!passive.families.includes(node.kind) || routine !== 'builtIn' && !passive.connected) ||
          (mode === 'OUT' || mode === 'INOUT') && (routine !== 'procedure' || value.provider === 'bigquery' && literal)) return false
        metadataBytes += encoder.encode(node.argument.parameter).length + encoder.encode(node.argument.type ?? '').length
      }
      if (node.kind === 'relationship' || node.kind === 'partialKey') {
        const { child, parent, name, enforcement, unique, pairs } = node.key
        if (passive && (!passive.connected || !passive.families.includes(node.kind)) ||
          queryHintNameKey(child) === queryHintNameKey(parent) || (value.provider === 'bigquery') !== (enforcement === 'unenforced') ||
          unique && (enforcement !== 'enforced' || node.kind === 'partialKey') ||
          !pairs.some(pair => pair.matched) || (node.kind === 'partialKey') !== pairs.some(pair => !pair.matched) ||
          new Set(pairs.map(pair => queryHintNameKey(pair.child))).size !== pairs.length ||
          new Set(pairs.map(pair => queryHintNameKey(pair.parent))).size !== pairs.length) return false
        for (const part of [child, parent, name ?? '']) metadataBytes += encoder.encode(part).length
        for (const pair of pairs) metadataBytes += encoder.encode(pair.child).length + encoder.encode(pair.parent).length
      }
      if (node.kind === 'source' && node.path) {
        if (node.local || !paths.has(JSON.stringify(node.path))) return false
        for (const part of node.path) metadataBytes += encoder.encode(part).length
      }
      if (node.kind === 'target') {
        // DML result projections would need their own identity, separate from the value inputs.
        if (scopes.get(scope.root)?.returnsRows || node.ordinal !== scope.target) return false
        if (node.implicit) {
          const owner = items.get(node.scope)
          if (owner?.kind !== 'scope' || !owner.destination || !node.name || !('value' in node.name) ||
            !['index', 'syntax'].includes(node.name.evidence) || value.provider === 'bigquery' && node.name.evidence !== 'syntax' ||
            passive && !passive.families.some(id => id === 'trace' || id === 'insertTarget' ||
              id === 'implicitConversion' || id === 'narrowing')) return false
          if (node.ordinal === 1) scope.implicit = { start, evidence: node.name.evidence, names: new Set() }
          else if (!scope.implicit || start !== scope.implicit.start || end !== scope.targetEnd ||
            node.name.evidence !== scope.implicit.evidence) return false
          const column = queryHintNameKey(node.name.value)
          if (scope.implicit.names.has(column)) return false
          scope.implicit.names.add(column)
        } else if (scope.implicit || start < scope.targetEnd) return false
        scope.targetEnd = end
        scope.target++
      }
      if (node.kind === 'ordinal') {
        const output = items.get(node.output)
        if (output?.kind !== 'output' || output.scope !== node.scope || output.ordinal === undefined
          || node.clause === 'groupBy' && value.provider !== 'bigquery'
          || start < (scope.ordinalEnd ?? scope.projectionEnd) || end - start > 6
          || text.slice(start, end) !== String(output.ordinal)) return false
        if (node.name) {
          const owner = items.get(node.scope)
          if (value.provider !== 'sqlserver' || owner?.kind !== 'scope' ||
            owner.declarationKind !== 'cte' && owner.declarationKind !== 'derived' ||
            !output.name || !('value' in output.name) || output.name.evidence !== 'syntax' ||
            ('value' in node.name ? node.name.evidence !== 'syntax' : node.name.unknown !== 'unresolved')) return false
        }
        scope.ordinalEnd = end
      }
      if (node.kind === 'output' || node.kind === 'star') {
        if (start < scope.projectionEnd || scope.ordinalEnd !== undefined) return false
        if (node.kind === 'output' && node.aliasStart !== undefined && (value.provider !== 'sqlserver' ||
          node.aliasEnd !== undefined || !hintBoundary(text, node.aliasStart) ||
          node.aliasStart < scope.projectionEnd || node.aliasStart >= start)) return false
        scope.projectionEnd = end
        if (node.kind === 'output' && node.aliasEnd !== undefined) {
          if (!hintBoundary(text, node.aliasEnd) || node.aliasEnd <= end || node.aliasEnd > scope.end) return false
          scope.projectionEnd = node.aliasEnd
        }
        if (node.kind === 'star') {
          scope.next = undefined
          unknownWidth = true
        } else {
          if (node.computation && node.form !== 'expression') return false
          if (node.nullExtended && (node.form !== 'column' || !node.nullable || !('value' in node.nullable) ||
            !node.nullable.value || node.nullable.evidence !== 'inferred')) return false
          if (node.setType) {
            const owner = items.get(node.scope)
            if (node.ordinal === undefined || owner?.kind !== 'scope' || owner.parent === undefined ||
              owner.setOperator || owner.valuesRow || passive && !passive.families.includes('outputType') &&
                !passive.families.includes('setMapping')) return false
            metadataBytes += typeBytes(node.setType.value)
          }
          if (node.ordinal !== scope.next) return false
          if (scope.next !== undefined) scope.next++
          if (node.name && 'value' in node.name && localEvidence(node.name.evidence)) {
            const key = queryHintNameKey(node.name.value)
            scope.names.set(key, scope.names.has(key) ? -1 : node.id)
          }
        }
      }
      for (const fact of ['name' in node && node.name, 'type' in node && node.type, 'nullable' in node && node.nullable]) {
        if (fact && 'evidence' in fact && !validEvidence(value.provider, node, scope, fact.evidence)) return false
        if (passive && fact && 'evidence' in fact && (!localEvidence(fact.evidence) || !passive.connected && fact.evidence === 'index')) return false
      }
      if (node.kind === 'output' || node.kind === 'expression') {
        if (node.kind === 'expression' && node.form === 'column') {
          if (value.provider !== 'bigquery' || !node.type || !('value' in node.type) || node.sourceFree ||
            !node.name || !('value' in node.name) || node.name.evidence !== 'syntax' ||
            passive && !passive.families.some(id => id === 'implicitConversion' || id === 'narrowing')) return false
          replacementColumns.add(node.id)
        }
        if (node.qualifier && !node.origin) return false
        if (node.sourceFree && (node.origin || node.relation !== undefined)) return false
        for (const part of node.origin ?? []) metadataBytes += encoder.encode(part).length
        if (node.qualifier) metadataBytes += encoder.encode(node.qualifier).length
      }
      if ('name' in node && node.name && 'value' in node.name) metadataBytes += encoder.encode(node.name.value).length
      if ('type' in node && node.type && 'value' in node.type) metadataBytes += typeBytes(node.type.value)
      if (metadataBytes > queryHintLimits.metadataBytes) return false
    }
    items.set(node.id, node)
  }
  if (unknownWidth && !value.reasons.includes('unknownWidth')) return false
  const references = new Set<string>()
  let sourceRefs = value.edges.length
  for (const node of items.values()) {
    if (node.kind === 'scope' && node.columnsComplete) {
      const scope = scopes.get(node.id)
      if (!scope?.next || scope.next === 1 || scope.names.size !== scope.next - 1) return false
    }
    if ((node.kind === 'expression' || node.kind === 'output') && node.relation !== undefined) {
      const relation = items.get(node.relation)
      if (relation?.kind !== 'source' || relation.scope !== node.scope || relation.usage === 'write') return false
    }
    if (node.kind === 'source' && node.definitionId !== undefined) {
      if (node.path) return false
      const definition = items.get(node.definitionId)
      if (definition?.kind !== 'scope' || !definition.declarationKind) return false
      if (definition.referencesComplete) {
        const location = node.span.start + '/' + node.span.end
        if (!node.usage || references.has(location)) return false
        references.add(location)
      }
      if (scopes.get(definition.id)?.root !== scopes.get(node.scope)?.root &&
        (definition.span.end > node.span.start || !['temp', 'tableVariable'].includes(definition.declarationKind))) return false
    }
    if (node.kind !== 'star') continue
    if (node.replacements) {
      if (value.provider !== 'bigquery' || new Set(node.replacements).size !== node.replacements.length) return false
      for (const id of node.replacements) {
        const part = items.get(id)
        if (++sourceRefs > queryHintLimits.edges || part?.kind !== 'expression' || !part.name || !('value' in part.name) ||
          part.scope !== node.scope || part.span.start < node.span.start || part.span.end > node.span.end ||
          part.form === 'column' && !replacementColumns.delete(id)) return false
      }
    }
    if (node.sources && (node.source !== undefined || new Set(node.sources).size !== node.sources.length)) return false
    for (const id of node.sources ?? (node.source === undefined ? [] : [node.source])) {
      const source = items.get(id)
      if (++sourceRefs > queryHintLimits.edges || source?.kind !== 'source' || source.scope !== node.scope) return false
      if (source.path) referenced.add(JSON.stringify(source.path))
    }
  }
  return !replacementColumns.size && referenced.size === paths.size && validLinks(value, items, scopes)
}

function validLinks(value: QueryHintGraph, items: Map<number, QueryHintItem>, scopes: Map<number, ScopeState>): boolean {
  const seen = new Set<string>()
  const setResults = new Set<number>()
  const mapped = new Set<string>()
  const siteKey = (context: 'write' | 'set', node: Extract<QueryHintItem, { kind: 'output' | 'conversion' }>) =>
    [context, node.scope, node.span.start, node.span.end].join('/')
  // Each projection is either the input to a set operation or the source for one target list.
  // A VALUES row owns its own projection, so different rows can share one destination.
  const routes = new Map<number, { kind: QueryHintEdge['kind'], destination: number }>()
  for (const link of value.edges) {
    const from = items.get(link.from)
    const to = items.get(link.to)
    const key = [link.kind, link.from, link.to].join('/')
    if (link.kind === 'branchByName' && value.provider !== 'bigquery') return false
    if (!from || !to || !legalEdge(from, to, link.kind, scopes, items) || seen.has(key)) return false
    seen.add(key)
    if (link.kind === 'contributes') continue
    if (from.kind !== 'output' || (to.kind !== 'target' && to.kind !== 'output')) return false
    if (to.kind === 'target' && to.implicit && link.evidence !== scopes.get(to.scope)?.implicit?.evidence) return false
    if (scopes.get(from.scope)?.returnsRows) return false
    const route = routes.get(from.scope)
    if (route && (route.kind !== link.kind || route.destination !== to.scope)) return false
    routes.set(from.scope, { kind: link.kind, destination: to.scope })
    if (link.kind === 'assigns') {
      // Both providers write from a direct VALUES row or the first SELECT.
      // A trace from a CTE or a later arm is insufficient.
      const source = items.get(from.scope)
      if (source?.kind === 'scope' && source.parent === to.scope &&
        !source.declarationKind && !source.setOperator) mapped.add(siteKey('write', from))
    } else if (to.kind === 'output') {
      // A positional link can support tracing without proving a common type. Both
      // dialects need sibling arms. GoogleSQL can put the enclosing declaration
      // or an anonymous derived table's full span on the first arm.
      const first = items.get(to.scope), later = items.get(from.scope)
      const enclosing = value.provider === 'bigquery' && first?.kind === 'scope' && later?.kind === 'scope' &&
        first.span.start < later.span.start && first.span.end >= later.span.end
      if (first?.kind !== 'scope' || first.setOperator || first.valuesRow ||
        later?.kind !== 'scope' || !later.setOperator || later.declarationKind ||
        later.parent !== first.parent || to.span.end > later.span.start ||
        !enclosing && (first.declarationKind || first.span.end > later.span.start)) {
        if (to.setType || from.setType) return false
        continue
      }
      setResults.add(to.id)
      mapped.add(siteKey('set', from))
      mapped.add(siteKey('set', to))
    }
  }

  // A statement-local conversion may refer to the first branch, whose link is incoming.
  for (const node of items.values()) {
    if (node.kind === 'output' && node.setType && !setResults.has(node.id)) return false
    if (node.kind === 'conversion') {
      const { context } = node.conversion
      if ((context === 'set' || context === 'write') && !mapped.has(siteKey(context, node))) return false
      // The first projection anchors the combined result. Its literal or column cannot prove all rows fit.
      if (context === 'write' && mapped.has(siteKey('set', node)) &&
        (node.conversion.column || node.conversion.integerFits || node.conversion.literalLength !== undefined)) return false
    }
  }

  // Within a scope each ordinal or proven name is unique. Following a set chain must lead to a
  // single result scope, never back to another slot on the same input. Visit each route once.
  const complete = new Set<number>()
  for (const scope of routes.keys()) {
    if (complete.has(scope)) continue
    const path = new Set<number>()
    let current = scope
    while (!complete.has(current)) {
      if (path.has(current)) return false
      path.add(current)
      const route = routes.get(current)
      if (!route || route.kind === 'assigns') break
      current = route.destination
    }
    for (const id of path) complete.add(id)
  }
  return true
}

/** Validate against the exact source snapshot before accepting any spans or traversing links. */
export function queryHintGraphSchema(text: string) {
  return hintGraphShape.refine(value => text.length <= languageLimits.documentCharacters && validHintGraph(value, text), 'Invalid query hint graph.')
}
