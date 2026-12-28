// Whether a typed value fits an SSIS data type: for the catalog as SsisActionService.ConvertVariant decides before a write, for a
// package or Project.params as SsisValue.TryParseDesignValue does. All are held to tests/fixtures/ssis-values.json: this one never
// refuses what the backend takes, and may let an odd date through to it.

const wholeRanges: Readonly<Record<string, readonly [bigint, bigint]>> = {
  Byte: [0n, 255n], SByte: [-128n, 127n], Int16: [-32_768n, 32_767n], Int32: [-2_147_483_648n, 2_147_483_647n], Int64: [-(2n ** 63n), 2n ** 63n - 1n],
  UInt16: [0n, 65_535n], UInt32: [0n, 4_294_967_295n],
  // SSISDB stores an unsigned 64-bit value as a bigint.
  UInt64: [0n, 2n ** 63n - 1n]
}
const largestDesignUInt64 = 2n ** 64n - 1n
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
const dateWords = new Set(('january february march april may june july august september october november december jan feb mar apr jun jul aug sep oct nov dec '
  + 'monday tuesday wednesday thursday friday saturday sunday mon tue wed thu fri sat sun a p am pm t z gmt utc ad bc d').split(' '))

// Beside a month's name or a bare AM or PM, .NET may read 5:73 or 13.70 as other parts of a date.
const loosely = /jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|:\s*[ap]/i

/** Only text that is clearly no date: without a digit, digits alone, with a word no date has, with a day or time that does not exist, or before `firstYear`. */
function notDate(text: string, firstYear: number): boolean {
  if (!/\d/.test(text) || /^\d+$/.test(text) || (text.match(/[a-z]+/gi) ?? []).some(word => !dateWords.has(word.toLowerCase()))) return true
  if (loosely.test(text)) return false
  if ([...text.matchAll(/(?<!\d|:)(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?!\d)/g)].some(([, hour, minute, second = 0]) => Number(hour) > 24 || Number(minute) > 59 || Number(second) > 59)) return true
  const [, year, month, day] = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/.exec(text) ?? []
  const [, usMonth, usDay, usYear] = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?!\d)/.exec(text) ?? []
  if (year === undefined && usYear === undefined) return false
  // Two digits are a year from 1950 to 2049.
  const written = Number(year ?? usYear), y = usYear?.length === 2 ? written + (written < 50 ? 2000 : 1900) : written
  const m = Number(month ?? usMonth), d = Number(day ?? usDay)
  return y < firstYear || m < 1 || m > 12 || d < 1 || d > new Date(Date.UTC(y, m, 0)).getUTCDate()
}

/** A GUID in one of .NET's forms. It reads each group of digits as a number of its own, which may start with + or 0x, and in the form in parts with any zeros. */
function isGuid(text: string): boolean {
  const [, first, last] = /^\{([^{}]+),\{([^{}]+)\}\}$/.exec(text.replace(/\s/g, '')) ?? []
  if (first !== undefined) {
    const numbers = first.split(','), bytes = last.split(',')
    return numbers.length === 3 && numbers.every(part => /^0x[+0x]*[\da-f]{1,8}$/i.test(part)) && bytes.length === 8 && bytes.every(part => /^0x[+0x]*[\da-f]{1,2}$/i.test(part))
  }
  if (/^[\da-f]{32}$/i.test(text)) return true
  const groups = (/^\{(.*)\}$/.exec(text) ?? /^\((.*)\)$/.exec(text))?.[1] ?? text
  return /^[\da-f+x-]{36}$/i.test(groups) && groups.split('-').map(group => group.length).join() === '8,4,4,4,12'
}

/** Digits past the largest decimal overflow it, and so does a fraction that rounds up past it. */
function tooLargeDecimal(text: string): boolean {
  const [whole, fraction = ''] = text.replace(/[+-]/, '').replaceAll(',', '').trim().split('.')
  const number = BigInt(whole || '0')
  return number > largestDecimal || (number === largestDecimal && /^[5-9]/.test(fraction))
}

/** `design` is a value kept in a package or Project.params, which SSISDB's narrower types do not limit. */
function refused(dataType: string, text: string, design: boolean): boolean {
  const range = Object.hasOwn(wholeRanges, dataType) ? wholeRanges[dataType] : undefined
  if (range) return !whole.test(text) || BigInt(text) < range[0] || BigInt(text) > (design && dataType === 'UInt64' ? largestDesignUInt64 : range[1])
  switch (dataType) {
    case 'Boolean': return !/^(?:true|false|-?1|0)$/i.test(text)
    case 'Single': case 'Double': {
      const number = floating.test(text) && !(design && text.includes(',')) ? Number(text.replaceAll(',', '')) : Number.NaN
      return !Number.isFinite(dataType === 'Single' ? Math.fround(number) : number)
    }
    case 'Decimal':
      if (!decimal.test(text)) return true
      // A package also takes SQL Server's 38 digits, which know no thousands separators and no sign at the end.
      return tooLargeDecimal(text) && !(design && /^[+-]?[\d.]+$/.test(text) && text.replace(/^[+-]?0*/, '').replace('.', '').length <= 38)
    case 'DateTime': return notDate(text, design ? 1 : 1753)
    case 'Guid': return design && !isGuid(text)
    default: return false
  }
}

/** What `value` must be instead when it cannot be one of `dataType`; undefined when it can, or may. */
export function ssisValueProblem(dataType: string, value: string): string | undefined {
  return refused(dataType, value.trim(), false) ? ssisValueRule(dataType) : undefined
}

/** Whether `value` cannot be the design value of a variable or project parameter of `dataType`; an empty one is the type's default. */
export function ssisDesignValueRefused(dataType: string, value: string): boolean {
  const text = value.trim()
  return text !== '' && refused(dataType, text, true)
}
