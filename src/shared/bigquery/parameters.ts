import { z } from 'zod'

/** Supported BigQuery scalar parameter types (also valid as element types for `ARRAY<T>`). */
export const BIGQUERY_PARAMETER_SCALAR_TYPES = [
  'STRING',
  'INT64',
  'FLOAT64',
  'NUMERIC',
  'BIGNUMERIC',
  'BOOL',
  'DATE',
  'DATETIME',
  'TIME',
  'TIMESTAMP',
  'BYTES',
  'JSON'
] as const

export type BigQueryParameterScalarType = typeof BIGQUERY_PARAMETER_SCALAR_TYPES[number]

/** Bounds mirrored by `Varia.Backend.BigQuery.BigQueryParameterLimits` in C#. */
export const bigQueryParameterLimits = {
  maxCount: 128,
  maxNameChars: 128,
  maxValueChars: 65_536,
  maxArrayItems: 1_000,
  maxTotalValueChars: 262_144
} as const

export const BIGQUERY_PARAMETER_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** One BigQuery query parameter sent on `bigquery.dryRun` or `query.execute` (session-only; never persisted to disk). */
export interface BigQueryQueryParameter {
  /** Parameter name without leading `@`. Omitted for positional (`?`) parameters. */
  readonly name?: string
  /** BigQuery scalar type, or the element type when `isArray` is true. */
  readonly type: BigQueryParameterScalarType
  /** True when the parameter is `ARRAY<type>`. */
  readonly isArray?: boolean
  /** True when the parameter value is SQL `NULL`. */
  readonly isNull?: boolean
  /** Scalar value as text (when `!isArray && !isNull`). */
  readonly value?: string
  /** Array element values as text (when `isArray && !isNull`). */
  readonly arrayValues?: readonly string[]
}

export const bigQueryParameterTypeSchema = z.enum(BIGQUERY_PARAMETER_SCALAR_TYPES)

export const bigQueryQueryParameterSchema = z.object({
  name: z.string().min(1).max(bigQueryParameterLimits.maxNameChars).regex(BIGQUERY_PARAMETER_NAME_RE, 'Parameter name must start with a letter or underscore and contain only letters, digits, and underscores.').optional(),
  type: bigQueryParameterTypeSchema,
  isArray: z.boolean().optional(),
  isNull: z.boolean().optional(),
  value: z.string().max(bigQueryParameterLimits.maxValueChars).optional(),
  arrayValues: z.array(z.string().max(bigQueryParameterLimits.maxValueChars)).max(bigQueryParameterLimits.maxArrayItems).optional()
}).strict().superRefine((param, ctx) => {
  if (param.isNull) {
    if (param.value !== undefined) ctx.addIssue({ code: 'custom', path: ['value'], message: 'A NULL parameter cannot also specify a scalar value.' })
    if (param.arrayValues !== undefined) ctx.addIssue({ code: 'custom', path: ['arrayValues'], message: 'A NULL parameter cannot also specify array values.' })
    return
  }
  if (param.isArray) {
    if (param.value !== undefined) ctx.addIssue({ code: 'custom', path: ['value'], message: 'An ARRAY parameter cannot specify a scalar value.' })
    if (param.arrayValues === undefined) ctx.addIssue({ code: 'custom', path: ['arrayValues'], message: 'An ARRAY parameter must specify arrayValues or be NULL.' })
  } else {
    if (param.arrayValues !== undefined) ctx.addIssue({ code: 'custom', path: ['arrayValues'], message: 'A scalar parameter cannot specify arrayValues.' })
    if (param.value === undefined) ctx.addIssue({ code: 'custom', path: ['value'], message: 'A scalar parameter must specify a value or be NULL.' })
  }
})

export const bigQueryQueryParametersSchema = z.array(bigQueryQueryParameterSchema)
  .max(bigQueryParameterLimits.maxCount, `At most ${bigQueryParameterLimits.maxCount} query parameters are allowed.`)
  .superRefine((params, ctx) => {
    if (params.length === 0) return
    let hasNamed = false
    let hasPositional = false
    const seen = new Set<string>()
    let totalChars = 0
    for (let i = 0; i < params.length; i++) {
      const p = params[i]
      if (p.name !== undefined) {
        hasNamed = true
        const key = p.name.toLowerCase()
        if (seen.has(key)) {
          ctx.addIssue({ code: 'custom', path: [i, 'name'], message: `Duplicate parameter name @${p.name}.` })
        }
        seen.add(key)
      } else {
        hasPositional = true
      }
      if (p.value !== undefined) totalChars += p.value.length
      if (p.arrayValues !== undefined) {
        for (const item of p.arrayValues) totalChars += item.length
      }
    }
    if (hasNamed && hasPositional) {
      ctx.addIssue({ code: 'custom', message: 'GoogleSQL does not allow mixing named (@param) and positional (?) query parameters.' })
    }
    if (totalChars > bigQueryParameterLimits.maxTotalValueChars) {
      ctx.addIssue({ code: 'custom', message: `Total parameter value size exceeds ${bigQueryParameterLimits.maxTotalValueChars.toLocaleString()} characters.` })
    }
  })

const INT64_RE = /^[+-]?\d+$/
const INT64_MIN = BigInt('-9223372036854775808')
const INT64_MAX = BigInt('9223372036854775807')
const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/
const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?)?(?:Z|[+-]\d{2}(?::?\d{2})?|\s+UTC)?$/i
const BASE64_CHARS_RE = /^[A-Za-z0-9+/]+={0,2}$/

/** The grid copies BYTES in 0x notation. Base64 can have the very same spelling, so allow an explicit override. */
export function parseBigQueryBytes(raw: string) {
  if (raw.length > bigQueryParameterLimits.maxValueChars) return undefined
  const compact = raw.replace(/\s+/g, '')
  if (compact.length % 2 === 0 && /^0x[0-9a-f]*$/i.test(compact)) {
    return { encoding: 'hex' as const, data: compact.slice(2), count: (compact.length - 2) / 2 }
  }
  const data = compact.replace(/^base64:/i, '')
  if (compact && (data.length % 4 !== 0 || !BASE64_CHARS_RE.test(data))) return undefined
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return { encoding: 'Base64' as const, data, count: data.length / 4 * 3 - padding }
}

/** Convert validated editor input once, before dry run or execution. Wire BYTES are always Base64. */
export function bigQueryBytesToBase64(raw: string): string {
  const bytes = parseBigQueryBytes(raw)
  if (!bytes) throw new Error('Invalid BYTES parameter.')
  if (bytes.encoding === 'Base64') return bytes.data
  return btoa(bytes.data.replace(/../g, pair => String.fromCharCode(Number.parseInt(pair, 16))))
}

/** Matches C#'s `JsonDocumentOptions { MaxDepth = 64 }` in `BigQueryParameters.cs`. */
export const MAX_JSON_PARAMETER_DEPTH = 64

function exceedsJsonDepth(value: unknown, maxDepth: number): boolean {
  if (value === null || typeof value !== 'object') return false
  const stack: Array<{ readonly node: unknown; readonly depth: number }> = [{ node: value, depth: 1 }]
  while (stack.length > 0) {
    const current = stack.pop()!
    if (current.depth > maxDepth) return true
    const node = current.node
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const child = node[i]
        if (child !== null && typeof child === 'object') stack.push({ node: child, depth: current.depth + 1 })
      }
    } else if (node !== null && typeof node === 'object') {
      for (const child of Object.values(node as Record<string, unknown>)) {
        if (child !== null && typeof child === 'object') stack.push({ node: child, depth: current.depth + 1 })
      }
    }
  }
  return false
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false
  const d = new Date(0)
  d.setUTCFullYear(year, month - 1, day)
  d.setUTCHours(0, 0, 0, 0)
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
}

function isValidTimeParts(hour: number, minute: number, second: number): boolean {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59
}

/** Validates one scalar parameter value string against its BigQuery type. Returns an error message, or undefined when valid. */
export function validateBigQueryScalarValue(type: BigQueryParameterScalarType, raw: string): string | undefined {
  if (raw.length > bigQueryParameterLimits.maxValueChars) {
    return `Value exceeds ${bigQueryParameterLimits.maxValueChars.toLocaleString()} characters.`
  }
  switch (type) {
    case 'STRING':
      return undefined
    case 'INT64': {
      const trimmed = raw.trim()
      if (!trimmed || !INT64_RE.test(trimmed)) return 'Enter a valid 64-bit integer (e.g. 42).'
      try {
        const parsed = BigInt(trimmed)
        if (parsed < INT64_MIN || parsed > INT64_MAX) return 'Integer is outside the INT64 range.'
      } catch {
        return 'Enter a valid 64-bit integer.'
      }
      return undefined
    }
    case 'FLOAT64': {
      const trimmed = raw.trim()
      if (!trimmed) return 'Enter a valid FLOAT64 number.'
      const lower = trimmed.toLowerCase()
      if (lower === 'nan' || lower === 'infinity' || lower === '+infinity' || lower === '-infinity') return undefined
      if (!DECIMAL_RE.test(trimmed)) return 'Enter a valid FLOAT64 number (e.g. 3.14).'
      const num = Number(trimmed)
      if (!Number.isFinite(num)) return 'Enter a valid FLOAT64 number (e.g. 3.14).'
      return undefined
    }
    case 'NUMERIC':
    case 'BIGNUMERIC': {
      const trimmed = raw.trim()
      if (!trimmed || !DECIMAL_RE.test(trimmed)) return `Enter a valid ${type} decimal value.`
      return undefined
    }
    case 'BOOL': {
      const lower = raw.trim().toLowerCase()
      if (lower !== 'true' && lower !== 'false') return 'Choose true or false.'
      return undefined
    }
    case 'DATE': {
      const m = DATE_RE.exec(raw.trim())
      if (!m || !isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return 'Use YYYY-MM-DD format (e.g. 2026-01-15).'
      return undefined
    }
    case 'TIME': {
      const m = TIME_RE.exec(raw.trim())
      if (!m || !isValidTimeParts(Number(m[1]), Number(m[2]), Number(m[3]))) return 'Use HH:MM:SS[.ffffff] format (e.g. 14:30:00).'
      return undefined
    }
    case 'DATETIME': {
      const m = DATETIME_RE.exec(raw.trim())
      if (!m || !isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3])) || !isValidTimeParts(Number(m[4]), Number(m[5]), Number(m[6]))) {
        return 'Use YYYY-MM-DD HH:MM:SS[.ffffff] format.'
      }
      return undefined
    }
    case 'TIMESTAMP': {
      const trimmed = raw.trim()
      const m = TIMESTAMP_RE.exec(trimmed)
      if (!m || !isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return 'Use ISO-8601 timestamp (e.g. 2026-01-15T14:30:00Z).'
      if (m[4] !== undefined && !isValidTimeParts(Number(m[4]), Number(m[5]), Number(m[6]))) return 'Invalid time component in TIMESTAMP.'
      return undefined
    }
    case 'BYTES':
      return parseBigQueryBytes(raw) ? undefined : 'Enter 0x followed by pairs of hex digits, or valid Base64.'
    case 'JSON': {
      if (!raw.trim()) return 'Enter valid JSON (e.g. {"key": "value"}).'
      try {
        const parsed = JSON.parse(raw)
        if (exceedsJsonDepth(parsed, MAX_JSON_PARAMETER_DEPTH)) {
          return `JSON nesting depth exceeds ${MAX_JSON_PARAMETER_DEPTH}.`
        }
        return undefined
      } catch {
        return 'Enter valid JSON.'
      }
    }
  }
}

/** Keep the failing array index alongside its message so the editor can focus the corresponding value. */
export function bigQueryParameterIssue(param: BigQueryQueryParameter): { error: string; invalidItemIndex?: number } | undefined {
  if (param.isNull) return undefined
  if (param.isArray) {
    const items = param.arrayValues ?? []
    if (items.length > bigQueryParameterLimits.maxArrayItems) {
      return { error: `At most ${bigQueryParameterLimits.maxArrayItems.toLocaleString()} array items are allowed.`, invalidItemIndex: bigQueryParameterLimits.maxArrayItems }
    }
    for (let i = 0; i < items.length; i++) {
      const err = validateBigQueryScalarValue(param.type, items[i])
      if (err) return { error: `Item ${i + 1}: ${err}`, invalidItemIndex: i }
    }
    return undefined
  }
  const error = validateBigQueryScalarValue(param.type, param.value ?? '')
  return error ? { error } : undefined
}

/** Validate a scalar or ARRAY parameter when only the message is needed. */
export function validateBigQueryParameter(param: BigQueryQueryParameter): string | undefined {
  return bigQueryParameterIssue(param)?.error
}

/** Default placeholder shown in parameter value inputs by BigQuery scalar type. */
export function placeholderForParameterType(type: BigQueryParameterScalarType): string {
  switch (type) {
    case 'STRING': return 'text value'
    case 'INT64': return '42'
    case 'FLOAT64': return '3.14'
    case 'NUMERIC':
    case 'BIGNUMERIC': return '123.45'
    case 'BOOL': return 'true'
    case 'DATE': return '2026-01-15'
    case 'DATETIME': return '2026-01-15 14:30:00'
    case 'TIME': return '14:30:00'
    case 'TIMESTAMP': return '2026-01-15T14:30:00Z'
    case 'BYTES': return '0xDEADBE or SGVsbG8='
    case 'JSON': return '{"key": "value"}'
  }
}

/** Default initial value when creating a new parameter binding or switching types. */
export function defaultValueForParameterType(type: BigQueryParameterScalarType): string {
  switch (type) {
    case 'BOOL': return 'false'
    case 'INT64': return '0'
    case 'FLOAT64': return '0'
    case 'NUMERIC':
    case 'BIGNUMERIC': return '0'
    case 'DATE': return '2026-01-01'
    case 'TIME': return '00:00:00'
    case 'DATETIME': return '2026-01-01 00:00:00'
    case 'TIMESTAMP': return '2026-01-01T00:00:00Z'
    case 'JSON': return '{}'
    default: return ''
  }
}
