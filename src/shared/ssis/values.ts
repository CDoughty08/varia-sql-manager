// Whether a typed value fits an SSIS data type, as SsisActionService.ConvertVariant decides before a write. Both are held to
// tests/fixtures/ssis-values.json: this one never refuses what the backend takes, and may let an odd date through to it.

const wholeRanges: Readonly<Record<string, readonly [bigint, bigint]>> = {
  Byte: [0n, 255n], SByte: [-128n, 127n], Int16: [-32_768n, 32_767n], Int32: [-2_147_483_648n, 2_147_483_647n], Int64: [-(2n ** 63n), 2n ** 63n - 1n],
  UInt32: [0n, 4_294_967_295n],
  // SSISDB stores an unsigned 64-bit value as a bigint.
  UInt64: [0n, 2n ** 63n - 1n]
}
const count = (value: bigint) => value.toLocaleString('en-US')

/** What a value of `dataType` must be, as an instruction; undefined for a type that takes any text. */
export function ssisValueRule(dataType: string): string | undefined {
  const range = Object.hasOwn(wholeRanges, dataType) ? wholeRanges[dataType] : undefined
  if (range) return `Enter a whole number from ${count(range[0])} to ${count(range[1])}.`
  switch (dataType) {
    case 'Boolean': return 'Enter True or False.'
    case 'Single': case 'Double': case 'Decimal': return 'Enter a number, with a point for decimals.'
    case 'DateTime': return 'Enter a date from 1753 on, such as 2026-10-21 14:05.'
    default: return undefined
  }
}

/** The rule in one line of a form: a signed 64-bit type's limits are wider than the field, and its tooltip has them. */
export const ssisValueNote = (dataType: string): string | undefined => dataType === 'Int64' ? 'Enter a whole number that fits Int64.' : ssisValueRule(dataType)

/** The rule for a `value` it refuses, in the few words a table cell has room for: what this text lacks, not the whole rule. */
export function ssisValueHint(dataType: string, value: string): string | undefined {
  const text = value.trim(), range = Object.hasOwn(wholeRanges, dataType) ? wholeRanges[dataType] : undefined
  if (range) {
    if (!whole.test(text)) return 'Enter a whole number'
    const small = BigInt(text) < range[0], limit = count(range[small ? 0 : 1])
    // A 64-bit type's limit is wider than the cell.
    return limit.length > '-2,147,483,648'.length ? `Too ${small ? 'small' : 'large'} for ${dataType}` : `At ${small ? 'least' : 'most'} ${limit}`
  }
  switch (dataType) {
    case 'Boolean': return 'Enter True or False'
    case 'Single': case 'Double': return floating.test(text) ? 'Out of range' : 'Enter a number'
    case 'Decimal': return decimal.test(text) ? 'Out of range' : 'Enter a number'
    case 'DateTime': return Number(/^(\d{4})-/.exec(text)?.[1] ?? 1753) < 1753 ? 'From 1753-01-01 on' : 'A date like 2026-10-21'
    default: return undefined
  }
}

const whole = /^[+-]?\d+$/
const floating = /^[+-]?(?:\d[\d,]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
// A decimal takes its sign on either side, as .NET's NumberStyles.Number does.
const decimal = /^(?:[+-](?:\d[\d,]*(?:\.\d*)?|\.\d+)|(?:\d[\d,]*(?:\.\d*)?|\.\d+)\s*[+-]?)$/
const largestDecimal = 2n ** 96n - 1n
const dateWords = new Set(('january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec '
  + 'monday tuesday wednesday thursday friday saturday sunday mon tue wed thu fri sat sun a p am pm t z gmt utc ad bc d').split(' '))

/** Only text that is clearly no date: without a digit, with a word no date has, or a year-first date the calendar or SQL Server lacks. */
function notDate(text: string): boolean {
  if (!/\d/.test(text) || (text.match(/[a-z]+/gi) ?? []).some(word => !dateWords.has(word.toLowerCase()))) return true
  const [, year, month, day] = /^(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/.exec(text) ?? []
  if (year === undefined) return false
  return Number(year) < 1753 || Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()
}

function refused(dataType: string, text: string): boolean {
  const range = Object.hasOwn(wholeRanges, dataType) ? wholeRanges[dataType] : undefined
  if (range) return !whole.test(text) || BigInt(text) < range[0] || BigInt(text) > range[1]
  switch (dataType) {
    case 'Boolean': return !/^(?:true|false|-?1|0)$/i.test(text)
    case 'Single': case 'Double': {
      const number = floating.test(text) ? Number(text.replaceAll(',', '')) : Number.NaN
      return !Number.isFinite(dataType === 'Single' ? Math.fround(number) : number)
    }
    case 'Decimal': return !decimal.test(text) || BigInt(text.replace(/[+-]/, '').split('.')[0].replaceAll(',', '').trim() || '0') > largestDecimal
    case 'DateTime': return notDate(text)
    default: return false
  }
}

/** What `value` must be instead when it cannot be one of `dataType`; undefined when it can, or may. */
export function ssisValueProblem(dataType: string, value: string): string | undefined {
  return refused(dataType, value.trim()) ? ssisValueRule(dataType) : undefined
}
