import type { QueryHintConversion, QueryHintDataType as Type, QueryHintGraph } from '../../../shared/query-hints/facts'

type Provider = QueryHintGraph['provider']
const googleNumeric = ['INT64', 'NUMERIC', 'BIGNUMERIC', 'FLOAT64']
const integers = ['tinyint', 'smallint', 'int', 'bigint']
const fixed = [...integers, 'smallmoney', 'money']
const numeric = new Set([...fixed, 'decimal', 'numeric'])
const scalar = new Set([...integers, 'decimal', 'numeric', 'char', 'varchar', 'nchar', 'nvarchar'])
const binary = new Set(['binary', 'varbinary'])

export function identicalType(a: Type, b: Type) {
  return a.base === b.base && a.capacity?.unit === b.capacity?.unit && a.capacity?.size === b.capacity?.size &&
    a.precision === b.precision && a.scale === b.scale && a.collation === b.collation
}

// A projected GoogleSQL value does not inherit its storage constraints. Only a destination
// can impose a length, precision or scale on that value.
export function projectedType(provider: Provider, type?: Type | null): Type | undefined {
  if (!type) return
  if (provider !== 'bigquery') return type
  if (googleNumeric.includes(type.base) || type.base === 'STRING' || type.base === 'BYTES') return { base: type.base }
}

// A literal in REPLACE is still a literal at this site. Reading a literal from a CTE or
// derived table instead produces a column. Match GoogleSqlQueryHintTypes.Common.
export function wildcardSetType(provider: Provider, left: Type, right: Type, leftLiteral = false, rightLiteral = false): Type | undefined {
  if (identicalType(left, right)) return left
  if (provider === 'bigquery' && (leftLiteral && left.base === 'FLOAT64' || rightLiteral && right.base === 'FLOAT64')) {
    if (left.base === 'BIGNUMERIC' || right.base === 'BIGNUMERIC') return
    if (!leftLiteral && left.base === 'NUMERIC' || !rightLiteral && right.base === 'NUMERIC') return { base: 'NUMERIC' }
  }
  const order = provider === 'bigquery' ? googleNumeric : fixed
  const a = order.indexOf(left.base), b = order.indexOf(right.base)
  if (a >= 0 && b >= 0) return { base: order[Math.max(a, b)] }
}

export function wildcardConversion(provider: Provider, from: Type, to: Type, context: 'set' | 'write',
  column: boolean, literal = false): QueryHintConversion | undefined {
  if (identicalType(from, to)) return
  if (provider === 'bigquery') {
    const coercedLiteral = literal && from.base === 'FLOAT64' && to.base === 'NUMERIC'
    if (!coercedLiteral && from.base !== to.base && (googleNumeric.indexOf(from.base) < 0 ||
      googleNumeric.indexOf(to.base) <= googleNumeric.indexOf(from.base))) return
  } else {
    if (!(scalar.has(from.base) && scalar.has(to.base) || binary.has(from.base) && binary.has(to.base) ||
      numeric.has(from.base) && numeric.has(to.base))) return
    if (/^(numeric|decimal)$/.test(from.base) && /^(numeric|decimal)$/.test(to.base) &&
      from.precision === to.precision && from.scale === to.scale) return
  }
  return { from, to, context, explicit: false, column }
}
