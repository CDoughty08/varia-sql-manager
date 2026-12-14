import {
  CURRENT_FORMAT_SCHEMA_VERSION,
  FORMAT_RULES_BY_KEY,
  type SqlFormatDialect,
  type SqlFormatProfile,
  type SqlFormatRuleKey,
  type SqlFormatStyleOverrides
} from './schema'
import { stripNoOpOverrides } from './profiles'

export const DETECTED_PROFILE_ID = 'detected-from-source'
export const DETECTED_PROFILE_NAME = 'Detected from Source'

export interface DetectStyleEvidence {
  readonly rule: SqlFormatRuleKey
  readonly value: unknown
  readonly sampleCount: number
  readonly reason: string
}

export interface DetectStyleResult {
  readonly dialect: SqlFormatDialect
  readonly overrides: SqlFormatStyleOverrides
  readonly evidence: readonly DetectStyleEvidence[]
  readonly summary: string
}

interface SanitizedLine {
  readonly lineNumber: number
  /** Original raw line (used strictly for leading whitespace when the line contains SQL code). */
  readonly raw: string
  /** Code-only version of the line with strings, comments, and quoted identifiers replaced by spaces. */
  readonly code: string
  /** Whether the line started inside a multi-line block comment or multi-line string. */
  readonly startsInTrivia: boolean
  readonly hasHashComment: boolean
  readonly hasDashComment: boolean
}

const MAJOR_KEYWORDS = new Set([
  'select', 'from', 'where', 'join', 'inner', 'left', 'right', 'full', 'outer', 'cross', 'on',
  'group', 'order', 'by', 'having', 'qualify', 'limit', 'union', 'all', 'distinct', 'top',
  'insert', 'into', 'values', 'update', 'set', 'delete', 'merge', 'using', 'when', 'matched',
  'then', 'else', 'end', 'case', 'with', 'as', 'and', 'or', 'not', 'in', 'exists', 'between',
  'create', 'alter', 'drop', 'table', 'view', 'procedure', 'proc', 'function', 'begin', 'declare'
])

const TYPE_NAMES = new Set([
  'int', 'bigint', 'smallint', 'tinyint', 'bit', 'decimal', 'numeric', 'money', 'float', 'real',
  'varchar', 'nvarchar', 'char', 'nchar', 'text', 'ntext', 'date', 'datetime', 'datetime2',
  'smalldatetime', 'datetimeoffset', 'time', 'uniqueidentifier', 'varbinary', 'binary', 'xml',
  'int64', 'float64', 'bool', 'boolean', 'string', 'bytes', 'bignumeric', 'timestamp', 'struct',
  'array', 'json', 'geography', 'interval'
])

const NON_FUNCTION_KEYWORDS = new Set([
  'in', 'exists', 'values', 'over', 'on', 'where', 'and', 'or', 'not', 'as', 'from', 'select',
  'top', 'when', 'case', 'with', 'using', 'having', 'qualify', 'set', 'into', 'table', 'if', 'while'
])

/**
 * Strips strings, comments (including nested T-SQL block comments and BigQuery `#` comments), and
 * quoted identifiers (`[...]`, `"..."`, `` `...` ``) into spaces while preserving line structure.
 * Also collects token-level observations for quoted-identifier and comment-style detection.
 */
function stripTriviaPerLine(sql: string, dialect: SqlFormatDialect): {
  readonly lines: SanitizedLine[]
  readonly bracketedIdentCount: number
  readonly backtickIdentCount: number
  readonly unquotedIdentCount: number
} {
  const len = sql.length
  let i = 0
  let blockDepth = 0
  let inSingle = false
  let inDouble = false
  let tripleQuote: "'''" | '"""' | null = null
  let lineNumber = 1
  let lineRawStart = 0
  let codeBuf = ''
  let startsInTrivia = false
  let hasHashComment = false
  let hasDashComment = false
  let bracketedIdentCount = 0
  let backtickIdentCount = 0
  let unquotedIdentCount = 0
  const lines: SanitizedLine[] = []

  const flushLine = (rawEnd: number) => {
    lines.push({
      lineNumber,
      raw: sql.slice(lineRawStart, rawEnd),
      code: codeBuf,
      startsInTrivia,
      hasHashComment,
      hasDashComment
    })
    lineNumber++
    codeBuf = ''
    hasHashComment = false
    hasDashComment = false
    startsInTrivia = blockDepth > 0 || inSingle || inDouble || tripleQuote !== null
  }

  while (i < len) {
    const ch = sql[i]
    const next = i + 1 < len ? sql[i + 1] : ''

    if (ch === '\r' || ch === '\n') {
      flushLine(i)
      if (ch === '\r' && next === '\n') i += 2
      else i += 1
      lineRawStart = i
      continue
    }

    // Inside triple-quoted BigQuery string (never swallow \r or \n on a trailing backslash)
    if (tripleQuote) {
      if (sql.startsWith(tripleQuote, i)) {
        tripleQuote = null
        codeBuf += '   '
        i += 3
      } else if (ch === '\\' && i + 1 < len && next !== '\r' && next !== '\n') {
        codeBuf += '  '
        i += 2
      } else {
        codeBuf += ' '
        i += 1
      }
      continue
    }

    // Inside block comment
    if (blockDepth > 0) {
      if (dialect === 'tsql' && ch === '/' && next === '*') {
        blockDepth++
        codeBuf += '  '
        i += 2
      } else if (ch === '*' && next === '/') {
        blockDepth--
        codeBuf += '  '
        i += 2
      } else {
        codeBuf += ' '
        i += 1
      }
      continue
    }

    // Inside single-quoted string (guard \ before \r/\n so line breaks still flushLine)
    if (inSingle) {
      if (dialect === 'bigquery' && ch === '\\' && i + 1 < len && next !== '\r' && next !== '\n') {
        codeBuf += '  '
        i += 2
      } else if (ch === "'" && next === "'") {
        codeBuf += '  '
        i += 2
      } else if (ch === "'") {
        inSingle = false
        codeBuf += ' '
        i += 1
      } else {
        codeBuf += ' '
        i += 1
      }
      continue
    }

    // Inside double-quoted string/identifier (guard \ before \r/\n)
    if (inDouble) {
      if (dialect === 'bigquery' && ch === '\\' && i + 1 < len && next !== '\r' && next !== '\n') {
        codeBuf += '  '
        i += 2
      } else if (ch === '"' && next === '"') {
        codeBuf += '  '
        i += 2
      } else if (ch === '"') {
        inDouble = false
        codeBuf += ' '
        i += 1
      } else {
        codeBuf += ' '
        i += 1
      }
      continue
    }

    // Line comments: -- (both) and # (BigQuery only)
    if (ch === '-' && next === '-') {
      hasDashComment = true
      while (i < len && sql[i] !== '\r' && sql[i] !== '\n') {
        codeBuf += ' '
        i++
      }
      continue
    }
    if (dialect === 'bigquery' && ch === '#') {
      hasHashComment = true
      while (i < len && sql[i] !== '\r' && sql[i] !== '\n') {
        codeBuf += ' '
        i++
      }
      continue
    }

    // Block comment start
    if (ch === '/' && next === '*') {
      blockDepth = 1
      codeBuf += '  '
      i += 2
      continue
    }

    // BigQuery raw/bytes strings (r'...', b'...', rb'...', br'...', and triple-quoted variants), with preceding non-word boundary check
    if (dialect === 'bigquery') {
      const prevChar = i > 0 ? sql[i - 1] : ''
      const atWordStart = !prevChar || !/[A-Za-z0-9_$]/.test(prevChar)
      let prefix = 0
      if (atWordStart) {
        const two = sql.slice(i, i + 2).toLowerCase()
        if (two === 'rb' || two === 'br') prefix = 2
        else if (ch === 'r' || ch === 'R' || ch === 'b' || ch === 'B') prefix = 1
      }
      const qStart = i + prefix
      if (sql.startsWith("'''", qStart)) {
        tripleQuote = "'''"
        codeBuf += ' '.repeat(prefix + 3)
        i = qStart + 3
        continue
      }
      if (sql.startsWith('"""', qStart)) {
        tripleQuote = '"""'
        codeBuf += ' '.repeat(prefix + 3)
        i = qStart + 3
        continue
      }
      if (prefix > 0 && (sql[qStart] === "'" || sql[qStart] === '"')) {
        if (sql[qStart] === "'") inSingle = true
        else inDouble = true
        codeBuf += ' '.repeat(prefix + 1)
        i = qStart + 1
        continue
      }
    }

    // T-SQL Unicode string N'...'
    if (dialect === 'tsql' && (ch === 'N' || ch === 'n') && next === "'") {
      inSingle = true
      codeBuf += '  '
      i += 2
      continue
    }

    if (ch === "'") {
      inSingle = true
      codeBuf += ' '
      i += 1
      continue
    }

    if (ch === '"') {
      inDouble = true
      codeBuf += ' '
      i += 1
      continue
    }

    // T-SQL bracketed identifier [...]
    if (dialect === 'tsql' && ch === '[') {
      bracketedIdentCount++
      codeBuf += ' '
      i++
      while (i < len && sql[i] !== '\r' && sql[i] !== '\n') {
        if (sql[i] === ']' && sql[i + 1] === ']') {
          codeBuf += '  '
          i += 2
          continue
        }
        if (sql[i] === ']') {
          codeBuf += ' '
          i++
          break
        }
        codeBuf += ' '
        i++
      }
      continue
    }

    // BigQuery backtick identifier `...`
    if (dialect === 'bigquery' && ch === '`') {
      backtickIdentCount++
      codeBuf += ' '
      i++
      while (i < len && sql[i] !== '\r' && sql[i] !== '\n') {
        if (sql[i] === '\\' && i + 1 < len && sql[i + 1] !== '\r' && sql[i + 1] !== '\n') {
          codeBuf += '  '
          i += 2
          continue
        }
        if (sql[i] === '`') {
          codeBuf += ' '
          i++
          break
        }
        codeBuf += ' '
        i++
      }
      continue
    }

    codeBuf += ch
    i++
  }

  flushLine(len)

  // Count simple unquoted non-keyword identifiers for bracket/backtick heuristics
  for (const line of lines) {
    const words = line.code.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) ?? []
    for (const word of words) {
      const lower = word.toLowerCase()
      if (!MAJOR_KEYWORDS.has(lower) && !TYPE_NAMES.has(lower)) unquotedIdentCount++
    }
  }

  return { lines, bracketedIdentCount, backtickIdentCount, unquotedIdentCount }
}

function classifyWordCase(word: string): 'upper' | 'lower' | 'capitalize' | 'mixed' {
  if (word.length < 2) return 'mixed'
  if (word === word.toUpperCase()) return 'upper'
  if (word === word.toLowerCase()) return 'lower'
  if (word[0] === word[0].toUpperCase() && word.slice(1) === word.slice(1).toLowerCase()) return 'capitalize'
  return 'mixed'
}

/**
 * Token-aware SQL style detector.
 * - Strips strings, comments, and quoted identifiers before scanning.
 * - Detects minimum positive space indent accurately (or tabs when tab-indented).
 * - Infers Casing, Layout, and safe Normalize signals with evidence summaries.
 * - NEVER infers any `Rewrite` class rule.
 */
export function detectStyleFromSql(sql: string, dialect: SqlFormatDialect): DetectStyleResult {
  const { lines, bracketedIdentCount, backtickIdentCount, unquotedIdentCount } = stripTriviaPerLine(sql, dialect)
  const overrides: Record<string, unknown> = {}
  const evidence: DetectStyleEvidence[] = []

  const addOverride = (rule: SqlFormatRuleKey, value: unknown, sampleCount: number, reason: string) => {
    // Hard invariant: NEVER infer Rewrite rules!
    if (FORMAT_RULES_BY_KEY[rule].changeClass === 'rewrite') return
    overrides[rule] = value
    evidence.push({ rule, value, sampleCount, reason })
  }

  const codeLines = lines.filter(line => !line.startsInTrivia && line.code.trim().length > 0)

  // 1. Indentation style & minimum positive space indent
  let tabLines = 0
  const spaceIndents: number[] = []
  for (const line of codeLines) {
    const leadMatch = /^([ \t]+)/.exec(line.raw)
    if (!leadMatch) continue
    const lead = leadMatch[1]
    if (lead.startsWith('\t')) {
      tabLines++
    } else if (!lead.includes('\t')) {
      spaceIndents.push(lead.length)
    }
  }

  if (tabLines > 0 && tabLines >= spaceIndents.length) {
    addOverride('indentStyle', 'tabs', tabLines, `Detected tab indentation on ${tabLines} line(s).`)
  } else if (spaceIndents.length > 0) {
    // O(n) scan without Math.min(...spread) so 150k+ line scripts never overflow the JS call stack.
    let minPositive = Infinity
    for (let idx = 0; idx < spaceIndents.length; idx++) {
      const indent = spaceIndents[idx]
      if (indent > 0 && indent < minPositive) minPositive = indent
    }
    if (Number.isFinite(minPositive)) {
      const clamped = Math.max(1, Math.min(8, minPositive))
      addOverride('indentStyle', 'spaces', spaceIndents.length, `Detected space indentation on ${spaceIndents.length} line(s).`)
      addOverride('indentSize', clamped, spaceIndents.length, `Minimum positive space indent is ${clamped} space(s).`)
    }
  }

  // 2. Keyword, Type, Function, and GO casing
  const kwCounts = { upper: 0, lower: 0, capitalize: 0 }
  const typeCounts = { upper: 0, lower: 0 }
  const fnCounts = { upper: 0, lower: 0, capitalize: 0 }
  const goCounts = { upper: 0, lower: 0 }

  for (const line of codeLines) {
    const trimmed = line.code.trim()
    if (dialect === 'tsql' && /^go$/i.test(trimmed)) {
      if (trimmed === 'GO') goCounts.upper++
      else if (trimmed === 'go') goCounts.lower++
      continue
    }

    const tokenRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b(\s*\()?/g
    let match: RegExpExecArray | null
    while ((match = tokenRe.exec(line.code)) !== null) {
      const word = match[1]
      const hasParen = Boolean(match[2])
      const lower = word.toLowerCase()
      const kind = classifyWordCase(word)
      if (MAJOR_KEYWORDS.has(lower)) {
        if (kind === 'upper' || kind === 'lower' || kind === 'capitalize') kwCounts[kind]++
      } else if (TYPE_NAMES.has(lower) && !hasParen) {
        if (kind === 'upper' || kind === 'lower') typeCounts[kind]++
      } else if (hasParen && !NON_FUNCTION_KEYWORDS.has(lower)) {
        if (kind === 'upper' || kind === 'lower' || kind === 'capitalize') fnCounts[kind]++
      }
    }
  }

  const kwTotal = kwCounts.upper + kwCounts.lower + kwCounts.capitalize
  if (kwTotal >= 2) {
    const best = (['upper', 'lower', 'capitalize'] as const).reduce((a, b) => kwCounts[b] > kwCounts[a] ? b : a)
    if (kwCounts[best] / kwTotal >= 0.6) {
      addOverride('kwCase', best, kwCounts[best], `${kwCounts[best]} of ${kwTotal} keywords are ${best}.`)
    }
  }

  const typeTotal = typeCounts.upper + typeCounts.lower
  if (typeTotal >= 1) {
    const best = typeCounts.upper >= typeCounts.lower ? 'upper' : 'lower'
    addOverride('typeCase', best, typeCounts[best], `${typeCounts[best]} of ${typeTotal} data types are ${best}.`)
  }

  const fnTotal = fnCounts.upper + fnCounts.lower + fnCounts.capitalize
  if (fnTotal >= 1) {
    const best = (['upper', 'lower', 'capitalize'] as const).reduce((a, b) => fnCounts[b] > fnCounts[a] ? b : a)
    if (fnCounts[best] / fnTotal >= 0.6) {
      addOverride('fnCase', best, fnCounts[best], `${fnCounts[best]} of ${fnTotal} function calls are ${best}.`)
    }
  }

  if (dialect === 'tsql' && (goCounts.upper + goCounts.lower) > 0) {
    const best = goCounts.upper >= goCounts.lower ? 'upper' : 'lower'
    addOverride('goCase', best, goCounts[best], `GO batch separator uses ${best} case.`)
  }

  // 3. Comma position (leading vs trailing)
  let leadingCommas = 0
  let trailingCommas = 0
  for (const line of codeLines) {
    const trimmed = line.code.trim()
    if (trimmed.startsWith(',')) leadingCommas++
    if (trimmed.endsWith(',')) trailingCommas++
  }
  if (leadingCommas + trailingCommas >= 1) {
    if (leadingCommas > trailingCommas) {
      addOverride('commaPos', 'leading', leadingCommas, `Found ${leadingCommas} leading comma(s) vs ${trailingCommas} trailing.`)
    } else if (trailingCommas > leadingCommas) {
      addOverride('commaPos', 'trailing', trailingCommas, `Found ${trailingCommas} trailing comma(s) vs ${leadingCommas} leading.`)
    }
  }

  // 4. Boolean operator position (before vs after)
  let boolBefore = 0
  let boolAfter = 0
  for (const line of codeLines) {
    const trimmed = line.code.trim()
    if (/^(?:and|or)\b/i.test(trimmed)) boolBefore++
    if (/\b(?:and|or)$/i.test(trimmed)) boolAfter++
  }
  if (boolBefore + boolAfter >= 1) {
    const best = boolBefore >= boolAfter ? 'before' : 'after'
    addOverride('boolPos', best, best === 'before' ? boolBefore : boolAfter, `Boolean operators appear ${best} line breaks.`)
  }

  // 5. Clause river vs left alignment & newline after SELECT
  const riverEndCols: number[] = []
  let riverLeadingSpaces = 0
  let selectBreak = 0
  let selectSameLine = 0
  for (const line of codeLines) {
    const clauseMatch = /^([ ]*)(select|from|where|having|qualify|limit|and|or)\b(.*)$/i.exec(line.code)
    if (clauseMatch) {
      const leadLen = clauseMatch[1].length
      const kw = clauseMatch[2]
      const rest = clauseMatch[3].trim()
      if (kw.toLowerCase() === 'select') {
        if (rest.length === 0) selectBreak++
        else selectSameLine++
      }
      if (leadLen > 0 && kw.toLowerCase() !== 'select') riverLeadingSpaces++
      riverEndCols.push(leadLen + kw.length)
    }
  }
  if (riverEndCols.length >= 3 && riverLeadingSpaces >= 2) {
    const first = riverEndCols[0]
    const aligned = riverEndCols.filter(col => col === first).length
    if (aligned >= 3 && aligned / riverEndCols.length >= 0.7) {
      addOverride('clauseAlign', 'river', aligned, `${aligned} clause keywords right-align to column ${first}.`)
    }
  }
  if (overrides.clauseAlign !== 'river' && (selectBreak + selectSameLine) >= 1) {
    const nl = selectBreak >= selectSameLine
    addOverride('nlAfterSelect', nl, nl ? selectBreak : selectSameLine, nl ? 'SELECT is followed by a line break.' : 'First column starts on the SELECT line.')
  }

  // 6. Safe Normalize signals (never Rewrite!)
  const joinedCode = codeLines.map(line => line.code).join('\n')

  // Inequality operator: <> vs !=
  const angleNeq = (joinedCode.match(/<>/g) ?? []).length
  const bangNeq = (joinedCode.match(/!=/g) ?? []).length
  if (angleNeq + bangNeq >= 1) {
    const best = angleNeq >= bangNeq ? '<>' : '!='
    addOverride('inequalityOp', best, Math.max(angleNeq, bangNeq), `Inequality operator prefers '${best}'.`)
  }

  // INNER JOIN vs bare JOIN (linear scan, no variable-length lookbehind)
  let explicitInner = 0
  let bareJoin = 0
  const joinRe = /\b(?:(inner|left|right|full|cross|outer)\s+)?join\b/gi
  let joinMatch: RegExpExecArray | null
  while ((joinMatch = joinRe.exec(joinedCode)) !== null) {
    const modifier = joinMatch[1]?.toLowerCase()
    if (modifier === 'inner') explicitInner++
    else if (!modifier) bareJoin++
  }
  if (explicitInner + bareJoin >= 1) {
    const best = explicitInner >= bareJoin ? 'explicit' : 'implicit'
    addOverride('joinInner', best, Math.max(explicitInner, bareJoin), best === 'explicit' ? 'Uses explicit INNER JOIN.' : 'Uses bare JOIN.')
  }

  // Semicolons
  const semis = (joinedCode.match(/;/g) ?? []).length
  const stmtStarts = (joinedCode.match(/\b(?:select|insert|update|delete|merge|create|alter|drop)\b/gi) ?? []).length
  if (stmtStarts >= 1) {
    if (semis >= stmtStarts) {
      addOverride('semicolons', 'always', semis, `Found ${semis} statement terminator(s).`)
    } else if (semis === 0 && dialect === 'bigquery') {
      addOverride('semicolons', 'finalOptional', stmtStarts, 'No trailing statement semicolon detected.')
    }
  }

  // Column alias AS
  const asCount = (joinedCode.match(/\bas\s+[A-Za-z_][A-Za-z0-9_]*\b/gi) ?? []).length
  if (asCount >= 2) {
    addOverride('colAliasAs', 'always', asCount, `Explicit AS used ${asCount} time(s).`)
  }

  // Dialect-specific safe normalize signals
  if (dialect === 'tsql') {
    if (bracketedIdentCount >= 3 && bracketedIdentCount >= unquotedIdentCount * 0.4) {
      addOverride('sqlBrackets', 'always', bracketedIdentCount, `Found ${bracketedIdentCount} bracketed identifier(s).`)
    }
  } else {
    const hashComments = lines.filter(line => line.hasHashComment).length
    const dashComments = lines.filter(line => line.hasDashComment).length
    if (hashComments > 0 && hashComments > dashComments) {
      addOverride('bqHashComments', 'toHash', hashComments, `Found ${hashComments} '#' line comment(s).`)
    } else if (dashComments > 0 && hashComments === 0) {
      addOverride('bqHashComments', 'toDash', dashComments, `Found ${dashComments} '--' line comment(s).`)
    }
    if (backtickIdentCount >= 2 && backtickIdentCount >= unquotedIdentCount * 0.4) {
      addOverride('bqBackticks', 'always', backtickIdentCount, `Found ${backtickIdentCount} backtick identifier(s).`)
    }
    if (/,\s*\n\s*(?:from|where|group|order|\))/i.test(joinedCode)) {
      addOverride('bqTrailingComma', 'add', 1, 'Detected trailing comma before clause or closing parenthesis.')
    }
  }

  const summary = evidence.length === 0
    ? 'No strong style signals were detected in the provided SQL.'
    : `Detected ${evidence.length} style signal${evidence.length === 1 ? '' : 's'}: ${evidence.slice(0, 4).map(item => `${item.rule}=${String(item.value)}`).join(', ')}${evidence.length > 4 ? ` (+${evidence.length - 4} more)` : ''}.`

  return {
    dialect,
    overrides: overrides as SqlFormatStyleOverrides,
    evidence,
    summary
  }
}

/**
 * Builds or updates the `"Detected from Source"` profile in place so repeated Detect Style clicks
 * never proliferate duplicate profiles.
 */
export function buildDetectedFromSourceProfile(
  detected: DetectStyleResult,
  allProfiles: readonly SqlFormatProfile[]
): SqlFormatProfile {
  const existing = allProfiles.find(profile => profile.id === DETECTED_PROFILE_ID)
  const draft: SqlFormatProfile = {
    id: DETECTED_PROFILE_ID,
    name: existing?.name ?? DETECTED_PROFILE_NAME,
    description: detected.summary,
    baseVersion: CURRENT_FORMAT_SCHEMA_VERSION,
    extends: existing?.extends ?? 'varia-calm',
    overrides: { ...detected.overrides }
  }
  return stripNoOpOverrides(draft, allProfiles)
}
