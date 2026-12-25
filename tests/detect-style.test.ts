import { describe, expect, it } from 'vitest'
import {
  buildDetectedFromSourceProfile,
  BUILT_IN_FORMAT_PROFILES,
  DETECTED_PROFILE_ID,
  DETECTED_PROFILE_NAME,
  detectStyleFromSql,
  FORMAT_RULES_BY_KEY,
  resolveDialectValue,
  resolveProfile,
  sqlFormatProfileSchema,
  type DialectValue,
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
    expect(resolveDialectValue(result.overrides.kwCase as DialectValue<string>, 'tsql')).toBe('upper')
    expect(resolveDialectValue(result.overrides.indentStyle as DialectValue<string>, 'tsql')).toBe('spaces')
    expect(resolveDialectValue(result.overrides.indentSize as DialectValue<number>, 'tsql')).toBe(2)
    expect(resolveDialectValue(result.overrides.inequalityOp as DialectValue<string>, 'tsql')).toBe('<>')
    expect(resolveDialectValue(result.overrides.boolPos as DialectValue<string>, 'tsql')).toBe('before')
    expect(result.evidence.length).toBeGreaterThanOrEqual(4)
    // The message names rules and values as the page does, not by their keys.
    expect(result.summary).toMatch(/^Detected \d+ style rules: .*Keyword case: UPPER/)
    expect(result.summary).not.toMatch(/=|kwCase|nlAfterSelect/)
  })

  it('detects space indent step accurately (2 vs 4 spaces and tabs) and ignores river/CASE alignment lines', () => {
    const twoSpace = `SELECT\n  a,\n    b\nFROM dbo.T\n  WHERE a = 1;`
    expect(resolveDialectValue(detectStyleFromSql(twoSpace, 'tsql').overrides.indentSize as DialectValue<number>, 'tsql')).toBe(2)

    const fourSpace = `SELECT\n    a,\n        b\nFROM dbo.T\n    WHERE a = 1;`
    expect(resolveDialectValue(detectStyleFromSql(fourSpace, 'tsql').overrides.indentSize as DialectValue<number>, 'tsql')).toBe(4)

    const tabs = `SELECT\n\ta,\n\t\tb\nFROM dbo.T\n\tWHERE a = 1;`
    const tabRes = detectStyleFromSql(tabs, 'tsql')
    expect(resolveDialectValue(tabRes.overrides.indentStyle as DialectValue<string>, 'tsql')).toBe('tabs')
    expect(tabRes.overrides.indentSize).toBeUndefined()

    // SSMS river sample must NOT report indentSize = 1 from ` WHERE` right-alignment!
    const ssmsRiver = [
      'SELECT a,',
      '       b',
      '  FROM dbo.Orders AS o',
      '  JOIN dbo.Customers AS c',
      '    ON c.Id = o.CustomerId',
      ' WHERE o.Status = \'Open\'',
      '   AND o.Total > 100;'
    ].join('\n')
    const ssmsRes = detectStyleFromSql(ssmsRiver, 'tsql')
    expect(resolveDialectValue(ssmsRes.overrides.clauseAlign as DialectValue<string>, 'tsql')).toBe('river')
    expect(ssmsRes.overrides.indentSize).toBeUndefined()

    // CASE WHEN ... THEN ... END with inline CASE-aligned THEN/ELSE must still report 4-space block indent!
    const caseAligned = [
      'SELECT',
      '    o.OrderId,',
      '    CASE WHEN o.Total > 100',
      '         THEN \'High\'',
      '         ELSE \'Low\'',
      '    END AS Tier',
      'FROM dbo.Orders AS o;'
    ].join('\n')
    const caseRes = detectStyleFromSql(caseAligned, 'tsql')
    expect(resolveDialectValue(caseRes.overrides.indentSize as DialectValue<number>, 'tsql')).toBe(4)

    // Block-indented CASE WHEN ... THEN ... END also reports 4 spaces.
    const caseBlock = [
      'SELECT',
      '    CASE',
      '        WHEN o.Total > 100',
      '            THEN \'High\'',
      '        ELSE \'Low\'',
      '    END AS Tier',
      'FROM dbo.Orders AS o;'
    ].join('\n')
    expect(resolveDialectValue(detectStyleFromSql(caseBlock, 'tsql').overrides.indentSize as DialectValue<number>, 'tsql')).toBe(4)
  })

  it('detects leading commas, trailing booleans, lowercase keywords, river alignment, and BigQuery # comments', () => {
    const riverSql = `SELECT a\n      , b\n  FROM dbo.Orders\n WHERE a != 1 AND\n       b != 2`
    const riverRes = detectStyleFromSql(riverSql, 'tsql')
    expect(resolveDialectValue(riverRes.overrides.commaPos as DialectValue<string>, 'tsql')).toBe('leading')
    expect(resolveDialectValue(riverRes.overrides.boolPos as DialectValue<string>, 'tsql')).toBe('after')
    expect(resolveDialectValue(riverRes.overrides.clauseAlign as DialectValue<string>, 'tsql')).toBe('river')
    expect(resolveDialectValue(riverRes.overrides.inequalityOp as DialectValue<string>, 'tsql')).toBe('!=')
    expect(riverRes.overrides.indentSize).toBeUndefined()

    const bqSql = `# BigQuery summary\nselect\n  order_id,\n  sum(total_usd) as rev,\nfrom \`proj.ds.orders\`\nwhere status != "VOID"`
    const bqRes = detectStyleFromSql(bqSql, 'bigquery')
    expect(resolveDialectValue(bqRes.overrides.kwCase as DialectValue<string>, 'bigquery')).toBe('lower')
    expect(resolveDialectValue(bqRes.overrides.indentSize as DialectValue<number>, 'bigquery')).toBe(2)
    expect(bqRes.overrides.bqHashComments).toBe('toHash')
    expect(bqRes.overrides.bqTrailingComma).toBe('add')
  })

  it('classifies parameterized types as typeCase, skips table/object names before (, and ignores CAST(... AS type) for colAliasAs', () => {
    // 1. Parameterized types like VARCHAR(50), DECIMAL(18, 2), NVARCHAR(100) must count as typeCase, NOT fnCase.
    const paramTypesSql = [
      'DECLARE @name VARCHAR(50), @amt DECIMAL(18, 2), @code NVARCHAR(10);',
      'SELECT @name, @amt, @code;'
    ].join('\n')
    const paramRes = detectStyleFromSql(paramTypesSql, 'tsql')
    expect(resolveDialectValue(paramRes.overrides.typeCase as DialectValue<string>, 'tsql')).toBe('upper')
    expect(paramRes.overrides.fnCase).toBeUndefined()

    // 2. Table/proc names before `(` after INTO/TABLE/VIEW/PROCEDURE/FUNCTION/EXEC must NOT pollute fnCase.
    const ddlInsertSql = [
      'CREATE TABLE dbo.Users(id INT, name VARCHAR(50));',
      'INSERT INTO dbo.Orders(OrderId, Total) VALUES (1, 100);',
      'SELECT SUM(Total) FROM dbo.Orders;'
    ].join('\n')
    const ddlRes = detectStyleFromSql(ddlInsertSql, 'tsql')
    expect(resolveDialectValue(ddlRes.overrides.fnCase as DialectValue<string>, 'tsql')).toBe('upper')
    expect(ddlRes.evidence.find(e => e.rule === 'fnCase')?.sampleCount).toBe(1)

    // 3. CAST(a AS int) and TRY_CAST(b AS VARCHAR(20)) must NOT count as colAliasAs evidence.
    const castOnlySql = [
      'SELECT',
      '    CAST(a AS int),',
      '    TRY_CAST(b AS VARCHAR(20)),',
      '    CAST(c AS bigint)',
      'FROM dbo.Orders;'
    ].join('\n')
    const castRes = detectStyleFromSql(castOnlySql, 'tsql')
    expect(castRes.overrides.colAliasAs).toBeUndefined()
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

  it('updates "Detected from Source" in place and preserves the other dialect across T-SQL then BigQuery detections', () => {
    const tsqlDetected = detectStyleFromSql('select\n  [a],\n  [b],\n  [c]\nfrom [dbo].[T];', 'tsql')
    const p1 = buildDetectedFromSourceProfile(tsqlDetected, BUILT_IN_FORMAT_PROFILES)
    expect(sqlFormatProfileSchema.safeParse(p1).success).toBe(true)
    expect(p1.id).toBe(DETECTED_PROFILE_ID)
    expect(p1.name).toBe(DETECTED_PROFILE_NAME)
    // T-SQL overrides are dialect-scoped, leaving BigQuery at its Calm Pro base defaults!
    expect(p1.overrides.kwCase).toEqual({ tsql: 'lower', bq: 'upper' })
    expect(p1.overrides.indentSize).toEqual({ tsql: 2, bq: 4 })
    expect(p1.overrides.sqlBrackets).toBe('always')

    // Now detect BigQuery style — must preserve T-SQL's detected `kwCase: 'lower'`, `indentSize: 2`, and `sqlBrackets: 'always'`!
    const bqDetected = detectStyleFromSql('# BQ\nSELECT\n   a,\n   b,\nFROM `p.d.t`', 'bigquery')
    const p2 = buildDetectedFromSourceProfile(bqDetected, [...BUILT_IN_FORMAT_PROFILES, p1])
    expect(sqlFormatProfileSchema.safeParse(p2).success).toBe(true)
    const resolved = resolveProfile(p2.id, [...BUILT_IN_FORMAT_PROFILES, p2])
    expect(resolveDialectValue(resolved.options.kwCase, 'tsql')).toBe('lower')
    expect(resolveDialectValue(resolved.options.kwCase, 'bigquery')).toBe('upper')
    expect(resolveDialectValue(resolved.options.indentSize, 'tsql')).toBe(2)
    expect(resolveDialectValue(resolved.options.indentSize, 'bigquery')).toBe(3)
    expect(resolved.options.sqlBrackets).toBe('always')
    expect(resolved.options.bqHashComments).toBe('toHash')
    expect(resolved.options.bqTrailingComma).toBe('add')

    // Re-detecting T-SQL with uppercase + leading commas updates T-SQL cleanly while keeping BigQuery intact.
    const tsqlSecond = detectStyleFromSql('SELECT\n    a\n    , b\nFROM dbo.T;', 'tsql')
    const p3 = buildDetectedFromSourceProfile(tsqlSecond, [...BUILT_IN_FORMAT_PROFILES, p2])
    expect(sqlFormatProfileSchema.safeParse(p3).success).toBe(true)
    const resolved3 = resolveProfile(p3.id, [...BUILT_IN_FORMAT_PROFILES, p3])
    expect(resolveDialectValue(resolved3.options.kwCase, 'tsql')).toBe('upper')
    expect(resolveDialectValue(resolved3.options.commaPos, 'tsql')).toBe('leading')
    expect(resolveDialectValue(resolved3.options.indentSize, 'bigquery')).toBe(3)
    expect(resolved3.options.bqHashComments).toBe('toHash')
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
    expect(resolveDialectValue(result.overrides.indentStyle as DialectValue<string>, 'tsql')).toBe('spaces')
    expect(resolveDialectValue(result.overrides.indentSize as DialectValue<number>, 'tsql')).toBe(2)
    expect(resolveDialectValue(result.overrides.kwCase as DialectValue<string>, 'tsql')).toBe('upper')
  })

  it('handles BigQuery rb/br prefixes, word boundaries, backslash-before-newline, and linear JOIN scanning (M6)', () => {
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
    expect(resolveDialectValue(res.overrides.kwCase as DialectValue<string>, 'bigquery')).toBe('upper')
    expect(resolveDialectValue(res.overrides.indentSize as DialectValue<number>, 'bigquery')).toBe(2)
    expect(resolveDialectValue(res.overrides.joinInner as DialectValue<string>, 'bigquery')).toBe('explicit')

    const bareJoinSql = 'SELECT a\nFROM dbo.A\nJOIN dbo.B ON B.id = A.id\nJOIN dbo.C ON C.id = B.id;'
    expect(resolveDialectValue(detectStyleFromSql(bareJoinSql, 'tsql').overrides.joinInner as DialectValue<string>, 'tsql')).toBe('implicit')

    const bqBacktickTrailingSlash = [
      'SELECT',
      '  `unclosed_col\\',
      '  second_col,',
      '  third_col',
      'FROM `proj.ds.t`;'
    ].join('\n')
    const btRes = detectStyleFromSql(bqBacktickTrailingSlash, 'bigquery')
    expect(resolveDialectValue(btRes.overrides.indentStyle as DialectValue<string>, 'bigquery')).toBe('spaces')
    expect(resolveDialectValue(btRes.overrides.indentSize as DialectValue<number>, 'bigquery')).toBe(2)
    expect(resolveDialectValue(btRes.overrides.kwCase as DialectValue<string>, 'bigquery')).toBe('upper')
  })
})
