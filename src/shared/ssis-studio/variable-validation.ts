export type SsisValueKind =
  | 'string'
  | 'object'
  | 'bool'
  | 'i1'
  | 'i2'
  | 'i4'
  | 'i8'
  | 'ui1'
  | 'ui2'
  | 'ui4'
  | 'ui8'
  | 'r4'
  | 'r8'
  | 'cy'
  | 'decimal'
  | 'datetime'
  | 'guid'

export interface SsisTypeInfo {
  readonly kind: SsisValueKind
  readonly friendlyName: string
  readonly ssisType: string
}

export interface RowValidationIssue {
  readonly rowKey: string
  readonly rowNumber: number
  readonly label: string
  readonly field: 'name' | 'namespace' | 'value'
  readonly message: string
}

export interface VariableRowValidation {
  readonly nameError: string | null
  readonly namespaceError: string | null
  readonly valueError: string | null
}

export interface ProjectParamRowValidation {
  readonly nameError: string | null
  readonly valueError: string | null
}

export const MAX_SSIS_IDENTIFIER_CHARS = 256

const IDENTIFIER_PATTERN = /^[\p{L}_][\p{L}\p{Nd}_]*$/u
const SIGNED_INT_PATTERN = /^[+-]?\d+$/
// Matches .NET NumberStyles.Integer on unsigned integers (accepts "+N", "N", and "-0" as 0).
const UNSIGNED_INT_PATTERN = /^(?:\+?\d+|-0+)$/
const FLOAT_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const DECIMAL_MAX_INT = 79_228_162_514_264_337_593_543_950_335n
const GUID_STANDARD_PATTERN = /^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}|\([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\))$/
const GUID_X_HEAD_PATTERN = /^\{0x[0-9a-fA-F]{1,8},0x[0-9a-fA-F]{1,4},0x[0-9a-fA-F]{1,4},\{([0-9a-fA-Fx,]+)\}\}$/
const GUID_X_BYTE_PATTERN = /^0x[0-9a-fA-F]{1,2}$/

const INT_BOUNDS: Readonly<Record<'i1' | 'i2' | 'i4' | 'i8' | 'ui1' | 'ui2' | 'ui4' | 'ui8', readonly [bigint, bigint, boolean]>> = {
  i1: [-128n, 127n, true],
  i2: [-32768n, 32767n, true],
  i4: [-2147483648n, 2147483647n, true],
  i8: [-9223372036854775808n, 9223372036854775807n, true],
  ui1: [0n, 255n, false],
  ui2: [0n, 65535n, false],
  ui4: [0n, 4294967295n, false],
  ui8: [0n, 18446744073709551615n, false]
}

// Matches .NET CultureInfo.InvariantCulture abbreviated and full month names (excludes "Sept").
const MONTH_NAMES: Readonly<Record<string, number>> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12
}

const WEEKDAY_NAMES: Readonly<Record<string, number>> = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tuesday: 2,
  wed: 3, wednesday: 3,
  thu: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6
}

export function describeVariableDataType(code: number): SsisTypeInfo {
  switch (code) {
    case 2: return { kind: 'i2', friendlyName: 'Int16', ssisType: 'DT_I2' }
    case 3: return { kind: 'i4', friendlyName: 'Int32', ssisType: 'DT_I4' }
    case 4: return { kind: 'r4', friendlyName: 'Single', ssisType: 'DT_R4' }
    case 5: return { kind: 'r8', friendlyName: 'Double', ssisType: 'DT_R8' }
    case 6: return { kind: 'cy', friendlyName: 'Decimal', ssisType: 'DT_CY' }
    case 7: return { kind: 'datetime', friendlyName: 'DateTime', ssisType: 'DT_DBTIMESTAMP' }
    case 8: return { kind: 'string', friendlyName: 'String', ssisType: 'DT_WSTR(4000)' }
    case 11: return { kind: 'bool', friendlyName: 'Boolean', ssisType: 'DT_BOOL' }
    case 13: return { kind: 'object', friendlyName: 'Object', ssisType: 'DT_UNKNOWN' }
    case 14: return { kind: 'decimal', friendlyName: 'Decimal', ssisType: 'DT_DECIMAL(4)' }
    case 16: return { kind: 'i1', friendlyName: 'SByte', ssisType: 'DT_I1' }
    case 17: return { kind: 'ui1', friendlyName: 'Byte', ssisType: 'DT_UI1' }
    case 18: return { kind: 'ui2', friendlyName: 'UInt16', ssisType: 'DT_UI2' }
    case 19: return { kind: 'ui4', friendlyName: 'UInt32', ssisType: 'DT_UI4' }
    case 20: return { kind: 'i8', friendlyName: 'Int64', ssisType: 'DT_I8' }
    case 21: return { kind: 'ui8', friendlyName: 'UInt64', ssisType: 'DT_UI8' }
    case 72: return { kind: 'guid', friendlyName: 'Guid', ssisType: 'DT_GUID' }
    default: return { kind: 'string', friendlyName: 'String', ssisType: 'DT_WSTR(4000)' }
  }
}

export function describeProjectParamDataType(code: number): SsisTypeInfo {
  switch (code) {
    case 3: return { kind: 'bool', friendlyName: 'Boolean', ssisType: 'DT_BOOL' }
    case 5: return { kind: 'i1', friendlyName: 'SByte', ssisType: 'DT_I1' }
    case 6: return { kind: 'ui1', friendlyName: 'Byte', ssisType: 'DT_UI1' }
    case 7: return { kind: 'i2', friendlyName: 'Int16', ssisType: 'DT_I2' }
    case 8: return { kind: 'ui2', friendlyName: 'UInt16', ssisType: 'DT_UI2' }
    case 9: return { kind: 'i4', friendlyName: 'Int32', ssisType: 'DT_I4' }
    case 10: return { kind: 'ui4', friendlyName: 'UInt32', ssisType: 'DT_UI4' }
    case 11: return { kind: 'i8', friendlyName: 'Int64', ssisType: 'DT_I8' }
    case 12: return { kind: 'ui8', friendlyName: 'UInt64', ssisType: 'DT_UI8' }
    case 13: return { kind: 'r4', friendlyName: 'Single', ssisType: 'DT_R4' }
    case 14: return { kind: 'r8', friendlyName: 'Double', ssisType: 'DT_R8' }
    case 15: return { kind: 'decimal', friendlyName: 'Decimal', ssisType: 'DT_DECIMAL(4)' }
    case 16: return { kind: 'datetime', friendlyName: 'DateTime', ssisType: 'DT_DBTIMESTAMP' }
    case 18:
    default: return { kind: 'string', friendlyName: 'String', ssisType: 'DT_WSTR(4000)' }
  }
}

/**
 * Returns true when `value` (after trimming) is a valid SSIS identifier safe for `@[Namespace::Name]`
 * and `@[$Project::Name]` expressions: starts with a Unicode letter or `_`, followed only by letters,
 * decimal digits, or `_`.
 */
export function isValidSsisIdentifier(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_SSIS_IDENTIFIER_CHARS) return false
  return IDENTIFIER_PATTERN.test(trimmed)
}

export function validateSsisIdentifier(value: string, label: string): string | null {
  const trimmed = value.trim()
  if (trimmed.length === 0) return `${label} is required.`
  if (trimmed.length > MAX_SSIS_IDENTIFIER_CHARS) return `${label} exceeds maximum length of ${MAX_SSIS_IDENTIFIER_CHARS} characters.`
  if (!IDENTIFIER_PATTERN.test(trimmed)) {
    return `${label} must start with a letter or '_' and contain only letters, digits, or '_'.`
  }
  return null
}

export function validateSsisNamespace(value: string): string | null {
  const trimmed = value.trim()
  if (trimmed.toLowerCase() === 'system') return 'System:: variables are read-only and cannot be modified.'
  return validateSsisIdentifier(trimmed, 'Variable namespace')
}

export function normalizeSsisBoolOption(raw: string | null | undefined): 'True' | 'False' | null {
  const trimmed = (raw ?? '').trim().toLowerCase()
  if (trimmed === '' || trimmed === 'false' || trimmed === '0') return 'False'
  if (trimmed === 'true' || trimmed === '1' || trimmed === '-1') return 'True'
  return null
}

function fitsSystemDecimal(intVal: bigint, fracRaw: string): boolean {
  if (intVal < DECIMAL_MAX_INT) return true
  if (intVal > DECIMAL_MAX_INT) return false
  // DECIMAL_MAX_INT is odd (...335); half-to-even rounds .5+ up to DECIMAL_MAX_INT + 1 and overflows System.Decimal.
  return !/^[5-9]/.test(fracRaw)
}

function isValidDecimalText(trimmed: string): boolean {
  // Strip one optional leading OR trailing sign (matching .NET NumberStyles.Number).
  let hasTrailingSign = false
  let body = trimmed
  if (body.startsWith('+') || body.startsWith('-')) {
    body = body.slice(1)
  } else if (body.endsWith('+') || body.endsWith('-')) {
    hasTrailingSign = true
    body = body.slice(0, -1)
  }
  if (body.length === 0 || body.startsWith('+') || body.startsWith('-') || body.endsWith('+') || body.endsWith('-')) {
    return false
  }

  // Plain decimal (no commas): accepted by System.Decimal OR SqlDecimal (leading sign only for SqlDecimal).
  if (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(body)) {
    const [intRaw = '', fracRaw = ''] = body.split('.')
    const intTrimmed = intRaw.replace(/^0+/, '')
    const intVal = intTrimmed.length > 0 ? BigInt(intTrimmed) : 0n
    if (fitsSystemDecimal(intVal, fracRaw)) return true
    if (hasTrailingSign) return false
    const totalDigits = intTrimmed.length + fracRaw.length
    return totalDigits <= 38
  }

  // Comma-grouped decimal: accepted only by System.Decimal (NumberStyles.Number allows commas in the integer part).
  if (/^(?:\d[\d,]*(?:\.\d*)?|,+\d[\d,]*(?:\.\d*)?)$/.test(body)) {
    const [intWithCommas = '', fracRaw = ''] = body.split('.')
    const intTrimmed = intWithCommas.replaceAll(',', '').replace(/^0+/, '')
    const intVal = intTrimmed.length > 0 ? BigInt(intTrimmed) : 0n
    return fitsSystemDecimal(intVal, fracRaw)
  }

  return false
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
    return leap ? 29 : 28
  }
  return (month === 4 || month === 6 || month === 9 || month === 11) ? 30 : 31
}

function isValidDateParts(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false
  if (year < 1 || year > 9999) return false
  if (month < 1 || month > 12) return false
  return day >= 1 && day <= daysInMonth(year, month)
}

function weekdayOfDate(year: number, month: number, day: number): number {
  const d = new Date(0)
  d.setUTCFullYear(year, month - 1, day)
  d.setUTCHours(0, 0, 0, 0)
  return d.getUTCDay()
}

function expandTwoDigitYear(yy: number): number {
  // Matches .NET 8+/11 CultureInfo.InvariantCulture TwoDigitYearMax (2049): 00-49 -> 2000-2049, 50-99 -> 1950-1999.
  return yy <= 49 ? 2000 + yy : 1900 + yy
}

interface ParsedTime {
  readonly hour24: number
  readonly minute: number
  readonly offsetMinutes: number | null
}

function parseTimezoneOffset(tz: string | undefined, signChar: string | undefined, tzHStr: string | undefined, tzMStr: string | undefined): number | null | false {
  if (!tz) return null
  const upperTz = tz.toUpperCase()
  if (upperTz === 'Z' || upperTz === 'GMT') return 0
  const sign = signChar === '-' ? -1 : 1
  const tzH = Number(tzHStr)
  const tzM = Number(tzMStr)
  if (tzH > 14 || tzM > 59 || (tzH === 14 && tzM > 0)) return false
  return sign * (tzH * 60 + tzM)
}

function parseOptionalTime(timePart: string | undefined, allowMeridiem: boolean): ParsedTime | null | false {
  if (!timePart) return null
  const text = timePart.trim()
  if (text.length === 0) return null

  // Branch 1: 12-hour clock with AM/PM (cannot combine with T separator; .NET allows optional timezone offset).
  const meridiemMatch = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,7}))?)?\s*(AM|PM)(?:\s*(Z|GMT|([+-])(\d{2}):?(\d{2})))?$/i.exec(text)
  if (meridiemMatch) {
    if (!allowMeridiem) return false
    const hour = Number(meridiemMatch[1])
    const minute = Number(meridiemMatch[2])
    const second = meridiemMatch[3] !== undefined ? Number(meridiemMatch[3]) : 0
    if (hour < 1 || hour > 12 || minute < 0 || minute > 59 || second < 0 || second > 59) return false
    const offsetMinutes = parseTimezoneOffset(meridiemMatch[6], meridiemMatch[7], meridiemMatch[8], meridiemMatch[9])
    if (offsetMinutes === false) return false
    const isPm = meridiemMatch[5]!.toUpperCase() === 'PM'
    const hour24 = (hour % 12) + (isPm ? 12 : 0)
    return { hour24, minute, offsetMinutes }
  }

  // Branch 2: 24-hour clock with optional Z / GMT / +/-HH:?MM timezone offset.
  const clock24Match = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,7}))?)?(?:\s*(Z|GMT|([+-])(\d{2}):?(\d{2})))?$/i.exec(text)
  if (!clock24Match) return false
  const hour = Number(clock24Match[1])
  const minute = Number(clock24Match[2])
  const second = clock24Match[3] !== undefined ? Number(clock24Match[3]) : 0
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return false

  const offsetMinutes = parseTimezoneOffset(clock24Match[5], clock24Match[6], clock24Match[7], clock24Match[8])
  if (offsetMinutes === false) return false
  return { hour24: hour, minute, offsetMinutes }
}

function isDateTimeInRange(year: number, month: number, day: number, time: ParsedTime | null): boolean {
  if (!isValidDateParts(year, month, day)) return false
  if (!time || time.offsetMinutes === null) return true
  // .NET DateTime.TryParse clamps MinValue underflow on positive offsets, but rejects MaxValue overflow on negative offsets.
  const utcMinutesOfDay = time.hour24 * 60 + time.minute - time.offsetMinutes
  if (year === 9999 && month === 12 && day === 31 && utcMinutesOfDay >= 24 * 60) return false
  return true
}

function isValidSsisDateTime(trimmed: string): boolean {
  // Optional leading weekday prefix (e.g. "Thu, 03 Dec 2026 14:30:00 GMT" or "Thursday, December 3, 2026").
  let expectedWeekday: number | null = null
  let rest = trimmed
  const weekdayMatch = /^([A-Za-z]+),?\s+(.+)$/.exec(trimmed)
  if (weekdayMatch) {
    const dayIdx = WEEKDAY_NAMES[weekdayMatch[1]!.toLowerCase()]
    if (dayIdx !== undefined) {
      expectedWeekday = dayIdx
      rest = weekdayMatch[2]!.trim()
    }
  }

  const checkDateAndTime = (year: number, month: number, day: number, timePart: string | undefined, allowMeridiem: boolean): boolean => {
    const parsedTime = parseOptionalTime(timePart, allowMeridiem)
    if (parsedTime === false) return false
    if (!isDateTimeInRange(year, month, day, parsedTime)) return false
    if (expectedWeekday !== null && weekdayOfDate(year, month, day) !== expectedWeekday) return false
    return true
  }

  // 1. Time-only (accepted by .NET DateTime.TryParse as today's date + time) when no weekday prefix.
  if (expectedWeekday === null && /^\d{1,2}:\d{1,2}/.test(rest)) {
    return parseOptionalTime(rest, true) !== false
  }

  // 2. ISO / invariant YYYY-MM-DD or YYYY/MM/DD with optional single T/t (24h only) or whitespace + time.
  const iso = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:([Tt])(\S.*)|\s+(.+))?$/.exec(rest)
  if (iso) {
    const hasT = iso[5] !== undefined
    const timePart = hasT ? iso[6] : iso[7]
    return checkDateAndTime(Number(iso[1]), Number(iso[3]), Number(iso[4]), timePart, !hasT)
  }

  // 3. Invariant US M/D/YYYY, M-D-YYYY, M/D/YY (e.g. SSDT's "1/1/1900 12:00:00 AM").
  const us = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{2}|\d{4})(?:\s+(.+))?$/.exec(rest)
  if (us) {
    const rawYear = Number(us[4])
    const year = us[4]!.length === 2 ? expandTwoDigitYear(rawYear) : rawYear
    return checkDateAndTime(year, Number(us[1]), Number(us[3]), us[5], true)
  }

  // 4. Named month formats: "Dec 3, 2026", "Dec-03-2026", "3 Dec 2026", "03-Dec-2026", "2026 Dec 3", "2026-Dec-03".
  const mdy = /^([A-Za-z]+)(?:[\s-]+)(\d{1,2})(?:,\s*|[\s-]+)(\d{4})(?:\s+(.+))?$/.exec(rest)
  if (mdy) {
    const month = MONTH_NAMES[mdy[1]!.toLowerCase()]
    return month !== undefined && checkDateAndTime(Number(mdy[3]), month, Number(mdy[2]), mdy[4], true)
  }
  const dmy = /^(\d{1,2})(?:[\s-]+)([A-Za-z]+)(?:,\s*|[\s-]+)(\d{4})(?:\s+(.+))?$/.exec(rest)
  if (dmy) {
    const month = MONTH_NAMES[dmy[2]!.toLowerCase()]
    return month !== undefined && checkDateAndTime(Number(dmy[3]), month, Number(dmy[1]), dmy[4], true)
  }
  const ymdNamed = /^(\d{4})(?:[\s-]+)([A-Za-z]+)(?:[\s-]+)(\d{1,2})(?:\s+(.+))?$/.exec(rest)
  if (ymdNamed) {
    const month = MONTH_NAMES[ymdNamed[2]!.toLowerCase()]
    return month !== undefined && checkDateAndTime(Number(ymdNamed[1]), month, Number(ymdNamed[3]), ymdNamed[4], true)
  }

  return false
}

function isValidSsisGuid(trimmed: string): boolean {
  if (GUID_STANDARD_PATTERN.test(trimmed)) return true
  const xMatch = GUID_X_HEAD_PATTERN.exec(trimmed)
  if (!xMatch) return false
  const bytes = xMatch[1]!.split(',')
  return bytes.length === 8 && bytes.every(part => GUID_X_BYTE_PATTERN.test(part))
}

export function validateSsisDesignValue(
  raw: string | null | undefined,
  surface: 'variable' | 'projectParam',
  dataType: number
): string | null {
  if (raw === null || raw === undefined) return null
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null

  const info = surface === 'variable' ? describeVariableDataType(dataType) : describeProjectParamDataType(dataType)
  const invalid = `Value is not a valid ${info.friendlyName} (${info.ssisType}).`

  switch (info.kind) {
    case 'string':
    case 'object':
      return null
    case 'bool':
      return normalizeSsisBoolOption(trimmed) !== null ? null : invalid
    case 'i1':
    case 'i2':
    case 'i4':
    case 'i8':
    case 'ui1':
    case 'ui2':
    case 'ui4':
    case 'ui8': {
      const [min, max, signed] = INT_BOUNDS[info.kind]
      const pattern = signed ? SIGNED_INT_PATTERN : UNSIGNED_INT_PATTERN
      if (!pattern.test(trimmed)) return invalid
      try {
        const parsed = BigInt(trimmed)
        return parsed >= min && parsed <= max ? null : invalid
      } catch {
        return invalid
      }
    }
    case 'r4': {
      if (!FLOAT_PATTERN.test(trimmed)) return invalid
      const parsed = Number(trimmed)
      return Number.isFinite(parsed) && Number.isFinite(Math.fround(parsed)) ? null : invalid
    }
    case 'r8': {
      if (!FLOAT_PATTERN.test(trimmed)) return invalid
      return Number.isFinite(Number(trimmed)) ? null : invalid
    }
    case 'cy':
    case 'decimal':
      return isValidDecimalText(trimmed) ? null : invalid
    case 'datetime':
      return isValidSsisDateTime(trimmed) ? null : invalid
    case 'guid':
      return isValidSsisGuid(trimmed) ? null : invalid
  }
}

export interface VariableValidationInputRow {
  readonly localKey: string
  readonly scopeId: string
  readonly scopeName: string
  readonly namespace: string
  readonly name: string
  readonly dataType: number
  readonly value: string | null
  readonly sensitive: boolean
  readonly evaluateAsExpression: boolean
  readonly expression: string
}

export function validateVariableRows(rows: readonly VariableValidationInputRow[]): {
  readonly byKey: ReadonlyMap<string, VariableRowValidation>
  readonly issues: readonly RowValidationIssue[]
} {
  const byKey = new Map<string, VariableRowValidation>()
  const issues: RowValidationIssue[] = []
  const seenCounts = new Map<string, number>()

  for (const row of rows) {
    const ns = (row.namespace.trim() || 'User').toLowerCase()
    const name = row.name.trim().toLowerCase()
    if (name.length > 0) {
      const key = `${row.scopeId.toLowerCase()}\0${ns}\0${name}`
      seenCounts.set(key, (seenCounts.get(key) ?? 0) + 1)
    }
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const rowNumber = i + 1
    const trimmedNs = row.namespace.trim() || 'User'
    const trimmedName = row.name.trim()
    const label = trimmedName ? `${trimmedNs}::${trimmedName}` : `row ${rowNumber}`

    const namespaceError = validateSsisNamespace(trimmedNs)
    let nameError = validateSsisIdentifier(row.name, 'Variable name')
    if (!nameError && trimmedName.length > 0) {
      const dupKey = `${row.scopeId.toLowerCase()}\0${trimmedNs.toLowerCase()}\0${trimmedName.toLowerCase()}`
      if ((seenCounts.get(dupKey) ?? 0) > 1) {
        nameError = `Duplicate variable '${trimmedNs}::${trimmedName}' in scope '${row.scopeName}'.`
      }
    }

    const effectiveEvalAsExpr = row.evaluateAsExpression && row.expression.trim().length > 0
    const valueError = row.sensitive || effectiveEvalAsExpr
      ? null
      : validateSsisDesignValue(row.value, 'variable', row.dataType)

    byKey.set(row.localKey, { nameError, namespaceError, valueError })

    if (namespaceError) issues.push({ rowKey: row.localKey, rowNumber, label, field: 'namespace', message: namespaceError })
    if (nameError) issues.push({ rowKey: row.localKey, rowNumber, label, field: 'name', message: nameError })
    if (valueError) issues.push({ rowKey: row.localKey, rowNumber, label, field: 'value', message: valueError })
  }

  return { byKey, issues }
}

export interface ProjectParamValidationInputRow {
  readonly localKey: string
  readonly name: string
  readonly dataType: number
  readonly value: string | null
  readonly sensitive: boolean
}

export function validateProjectParamRows(rows: readonly ProjectParamValidationInputRow[]): {
  readonly byKey: ReadonlyMap<string, ProjectParamRowValidation>
  readonly issues: readonly RowValidationIssue[]
} {
  const byKey = new Map<string, ProjectParamRowValidation>()
  const issues: RowValidationIssue[] = []
  const seenCounts = new Map<string, number>()

  for (const row of rows) {
    const name = row.name.trim().toLowerCase()
    if (name.length > 0) {
      seenCounts.set(name, (seenCounts.get(name) ?? 0) + 1)
    }
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const rowNumber = i + 1
    const trimmedName = row.name.trim()
    const label = trimmedName ? `$Project::${trimmedName}` : `row ${rowNumber}`

    let nameError = validateSsisIdentifier(row.name, 'Parameter name')
    if (!nameError && trimmedName.length > 0 && (seenCounts.get(trimmedName.toLowerCase()) ?? 0) > 1) {
      nameError = `Duplicate project parameter name '${trimmedName}'.`
    }

    const valueError = row.sensitive
      ? null
      : validateSsisDesignValue(row.value, 'projectParam', row.dataType)

    byKey.set(row.localKey, { nameError, valueError })

    if (nameError) issues.push({ rowKey: row.localKey, rowNumber, label, field: 'name', message: nameError })
    if (valueError) issues.push({ rowKey: row.localKey, rowNumber, label, field: 'value', message: valueError })
  }

  return { byKey, issues }
}

export function formatValidationSummary(surface: string, issues: readonly RowValidationIssue[]): string {
  const first = issues[0]
  if (!first) return ''
  if (issues.length === 1) {
    return `Cannot save ${surface}: ${first.label} — ${first.message}`
  }
  return `Cannot save ${surface} (${issues.length} issues): ${first.label} — ${first.message}`
}
