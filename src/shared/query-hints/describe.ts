import { z } from 'zod'
import { hintBoundary, hintLabelSchema, hintSpanSchema } from './facts'

export const describeLimits = { characters: 32_768, columns: 128, responseBytes: 128 * 1024, concurrent: 2 } as const

export const describeOutputRequestSchema = z.strictObject({
  requestId: z.uuid(), sessionId: z.uuid(), connectionId: z.uuid(),
  generation: z.int().positive(), bindingRevision: z.int().nonnegative(),
  database: hintLabelSchema.max(128), version: z.int().positive().max(2 ** 31 - 1),
  text: z.string().min(1).max(describeLimits.characters).refine(text => text.trim().length > 0 && !text.includes('\0') && !/\p{Cs}/u.test(text))
})
export type DescribeOutputRequest = z.infer<typeof describeOutputRequestSchema>

// An opaque server type string is never a display label. Accept only supported built-in facets.
const type = z.union([
  z.strictObject({ base: z.enum(['bit', 'tinyint', 'smallint', 'int', 'bigint', 'real', 'float', 'money', 'smallmoney',
    'date', 'datetime', 'smalldatetime', 'uniqueidentifier']) }),
  z.strictObject({ base: z.enum(['time', 'datetime2', 'datetimeoffset']), scale: z.int().min(0).max(7) }),
  z.strictObject({ base: z.enum(['decimal', 'numeric']), precision: z.int().min(1).max(38), scale: z.int().min(0).max(38) })
    .refine(t => t.scale <= t.precision),
  z.strictObject({
    base: z.enum(['char', 'nchar', 'binary', 'varchar', 'nvarchar', 'varbinary']),
    capacity: z.strictObject({ size: z.union([z.int().min(1).max(8000), z.literal('max')]), unit: z.enum(['utf16', 'bytes']) })
  }).refine(({ base, capacity }) => {
    const unicode = base.startsWith('n')
    return capacity.unit === (unicode ? 'utf16' : 'bytes') &&
      (capacity.size === 'max' ? base.includes('var') : !unicode || capacity.size <= 4000)
  })
])

const version = describeOutputRequestSchema.shape.version
export const describeOutputResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unavailable'), version }),
  z.strictObject({
    status: z.literal('available'), version, statement: hintSpanSchema,
    columns: z.array(z.strictObject({
      ordinal: z.int().min(1).max(describeLimits.columns), span: hintSpanSchema,
      name: hintLabelSchema.max(128).optional(), type, nullable: z.boolean().optional()
    })).min(1).max(describeLimits.columns)
  })
])
export type DescribeOutputResult = z.infer<typeof describeOutputResultSchema>
export type DescribedSchema = Extract<DescribeOutputResult, { status: 'available' }>

export function matchesDescribeRequest(result: DescribeOutputResult, request: DescribeOutputRequest) {
  if (result.version !== request.version) return false
  if (result.status === 'unavailable') return true
  const { statement, columns } = result
  const valid = (span: typeof statement) => hintBoundary(request.text, span.start) && hintBoundary(request.text, span.end)
  return valid(statement) && columns.every(({ ordinal, span }, index) => ordinal === index + 1 &&
    valid(span) && (index ? columns[index - 1].span.end : statement.start) <= span.start && span.end <= statement.end)
}
