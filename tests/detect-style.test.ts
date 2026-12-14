import { describe, expect, it } from 'vitest'
import {
  buildDetectedFromSourceProfile,
  BUILT_IN_FORMAT_PROFILES,
  DETECTED_PROFILE_ID,
  DETECTED_PROFILE_NAME,
  detectStyleFromSql,
  FORMAT_RULES_BY_KEY,
  type SqlFormatRuleKey
} from '../src/shared/formatting'

describe('token-aware Detect Style', () => {
  it('strips strings, comments, and quoted identifiers before scanning', () => {
    const sql = `
-- select from where inner join
/* select
   from
   /* nested SELECT FROM */
*/
SELECT
  o.OrderId,
  'select from where != 1' AS [select],
  'it''s lower select' AS [from]
FROM dbo.Orders AS o
WHERE o.Status <> 'select'
  AND o.Total >= 100;
`
    const result = detectStyleFromSql(sql, 'tsql')
    expect(result.overrides.kwCase).toBe('upper')
    expect(result.overrides.indentStyle).toBe('spaces')
    expect(result.overrides.indentSize).toBe(2)
    expect(result.overrides.inequalityOp).toBe('<>')
    expect(result.overrides.boolPos).toBe('before')
    expect(result.evidence.length).toBeGreaterThanOrEqual(4)
  })

  it('detects minimum positive space indent accurately (2 vs 4 spaces and tabs)', () => {
    const twoSpace = `SELECT\n  a,\n    b\nFROM dbo.T\n  WHERE a = 1;`
    expect(detectStyleFromSql(twoSpace, 'tsql').overrides.indentSize).toBe(2)

    const fourSpace = `SELECT\n    a,\n        b\nFROM dbo.T\n    WHERE a = 1;`
    expect(detectStyleFromSql(fourSpace, 'tsql').overrides.indentSize).toBe(4)

    const tabs = `SELECT\n\ta,\n\t\tb\nFROM dbo.T\n\tWHERE a = 1;`
    const tabRes = detectStyleFromSql(tabs, 'tsql')
    expect(tabRes.overrides.indentStyle).toBe('tabs')
    expect(tabRes.overrides.indentSize).toBeUndefined()
  })

  it('detects leading commas, trailing booleans, lowercase keywords, river alignment, and BigQuery # comments', () => {
    const riverSql = `SELECT a\n      , b\n  FROM dbo.Orders\n WHERE a != 1 AND\n       b != 2`
    const riverRes = detectStyleFromSql(riverSql, 'tsql')
    expect(riverRes.overrides.commaPos).toBe('leading')
    expect(riverRes.overrides.boolPos).toBe('after')
    expect(riverRes.overrides.clauseAlign).toBe('river')
    expect(riverRes.overrides.inequalityOp).toBe('!=')

    const bqSql = `# BigQuery summary\nselect\n  order_id,\n  sum(total_usd) as rev,\nfrom \`proj.ds.orders\`\nwhere status != "VOID"`
    const bqRes = detectStyleFromSql(bqSql, 'bigquery')
    expect(bqRes.overrides.kwCase).toBe('lower')
    expect(bqRes.overrides.indentSize).toBe(2)
    expect(bqRes.overrides.bqHashComments).toBe('toHash')
    expect(bqRes.overrides.bqTrailingComma).toBe('add')
  })

  it('NEVER infers any Rewrite-class rules even when source contains WHERE 1=1 or qualified columns', () => {
    const rewriteHeavy = `
SELECT
  o.OrderId,
  c.CustomerName
FROM dbo.Orders AS o
INNER JOIN dbo.Customers AS c ON c.Id = o.CustomerId
WHERE 1 = 1
  AND o.Status = 'Open'
IF @x = 1
BEGIN
  RETURN;
END;
`
    const result = detectStyleFromSql(rewriteHeavy, 'tsql')
    for (const key of Object.keys(result.overrides) as SqlFormatRuleKey[]) {
      expect(FORMAT_RULES_BY_KEY[key].changeClass, `Rule ${key} must not be Rewrite`).not.toBe('rewrite')
    }
    expect(result.overrides.whereAnchor).toBeUndefined()
    expect(result.overrides.qualifyColumns).toBeUndefined()
    expect(result.overrides.autoGenAliases).toBeUndefined()
    expect(result.overrides.identCase).toBeUndefined()
    expect(result.overrides.forceBeginEnd).toBeUndefined()
  })

  it('updates "Detected from Source" profile in place on repeated detections', () => {
    const first = detectStyleFromSql('select\n  a,\n  b\nfrom dbo.T;', 'tsql')
    const p1 = buildDetectedFromSourceProfile(first, BUILT_IN_FORMAT_PROFILES)
    expect(p1.id).toBe(DETECTED_PROFILE_ID)
    expect(p1.name).toBe(DETECTED_PROFILE_NAME)
    expect(p1.overrides.kwCase).toBe('lower')
    expect(p1.overrides.indentSize).toBe(2)

    const second = detectStyleFromSql('SELECT\n    a\n    , b\nFROM dbo.T;', 'tsql')
    const p2 = buildDetectedFromSourceProfile(second, [...BUILT_IN_FORMAT_PROFILES, p1])
    expect(p2.id).toBe(DETECTED_PROFILE_ID)
    expect(p2.name).toBe(DETECTED_PROFILE_NAME)
    expect(p2.overrides.commaPos).toBe('leading')
    // Previous kwCase='lower' is replaced cleanly, not merged stale!
    expect(p2.overrides.kwCase).toBeUndefined()
  })

  it('handles 150,000-line (~1M-char) SQL scripts without stack overflow (H4)', () => {
    const lines: string[] = ['SELECT']
    for (let i = 0; i < 150_000; i++) {
      lines.push('  c,')
    }
    lines.push('FROM dbo.BigTable;')
    const hugeSql = lines.join('\n')
    expect(hugeSql.length).toBeGreaterThan(750_000)

    const result = detectStyleFromSql(hugeSql, 'tsql')
    expect(result.overrides.indentStyle).toBe('spaces')
    expect(result.overrides.indentSize).toBe(2)
    expect(result.overrides.kwCase).toBe('upper')
  })

  it('handles BigQuery rb/br prefixes, word boundaries, backslash-before-newline, and linear JOIN scanning (M6)', () => {
    // 1. BigQuery rb"""...""" / BR'''...''' with embedded lowercase keywords + escaped newline inside single-quoted string
    const bqRawBytes = [
      'SELECT',
      '  rb"""select from where != 1""" AS raw_bytes,',
      "  BR'''select from where != 2''' AS raw_bytes_2,",
      "  'line1\\",
      "line2' AS escaped_nl,",
      '  bar AS col_after_word',
      'FROM `proj.ds.t`',
      'INNER JOIN `proj.ds.u` ON u.id = t.id',
      'LEFT JOIN `proj.ds.v` ON v.id = t.id;'
    ].join('\n')

    const res = detectStyleFromSql(bqRawBytes, 'bigquery')
    // Lowercase keywords inside rb"""...""" and BR'''...''' must NOT pollute kwCase!
    expect(res.overrides.kwCase).toBe('upper')
    // Trailing backslash before \n must NOT swallow the line break / indent scan
    expect(res.overrides.indentSize).toBe(2)
    expect(res.overrides.joinInner).toBe('explicit')

    // 2. Bare JOIN vs INNER JOIN (linear regex without variable-length lookbehind)
    const bareJoinSql = 'SELECT a\nFROM dbo.A\nJOIN dbo.B ON B.id = A.id\nJOIN dbo.C ON C.id = B.id;'
    expect(detectStyleFromSql(bareJoinSql, 'tsql').overrides.joinInner).toBe('implicit')

    // 3. BigQuery backtick identifier with trailing backslash before \n must NOT swallow the line break (L-R2-2)
    const bqBacktickTrailingSlash = [
      'SELECT',
      '  `unclosed_col\\',
      '  second_col,',
      '  third_col',
      'FROM `proj.ds.t`;'
    ].join('\n')
    const btRes = detectStyleFromSql(bqBacktickTrailingSlash, 'bigquery')
    expect(btRes.overrides.indentStyle).toBe('spaces')
    expect(btRes.overrides.indentSize).toBe(2)
    expect(btRes.overrides.kwCase).toBe('upper')
  })
})
