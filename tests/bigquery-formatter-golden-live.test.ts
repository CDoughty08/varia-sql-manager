import { afterAll, describe, expect, it } from 'vitest'
import { resolve } from 'node:path'
import { BackendConnection } from '../src/main/backend/connection'
import { validateRequest, validateResult } from '../src/main/validation'
import { deadlineFor } from '../src/shared/ipc/methods'
import type { BackendMethods } from '../src/shared/contracts'
import {
  BUILT_IN_FORMAT_PROFILES,
  defaultEnabledStyleClasses,
  defaultSqlFormatBehavior,
  formatSqlResultSchema,
  resolveOptionsForDialect,
  resolveProfile,
  type EnabledStyleClasses,
  type SqlFormatBehavior,
  type SqlFormatStyleOverrides
} from '../src/shared/formatting'

// Runs against the Release Varia.Backend sidecar (same pattern as tests/backend-sidecar.test.ts).
const dll = resolve('backend/Varia.Backend/bin/Release/net11.0/Varia.Backend.dll')
let sharedConnection: BackendConnection | undefined

function sharedBackend(): BackendConnection {
  return (sharedConnection ??= new BackendConnection({ command: 'dotnet', args: [dll], cwd: process.cwd(), packaged: false }, 1))
}

afterAll(async () => {
  await sharedConnection?.close()
  sharedConnection = undefined
})

type FormatParams = BackendMethods['language.formatSql']['params']
type FormatResult = BackendMethods['language.formatSql']['result']

async function formatBigQuery(
  sql: string,
  opts?: {
    profileId?: string
    overrides?: SqlFormatStyleOverrides
    enabledClasses?: Partial<EnabledStyleClasses>
    behavior?: Partial<SqlFormatBehavior>
    range?: FormatParams['range']
  }
): Promise<FormatResult> {
  const resolved = resolveProfile(opts?.profileId ?? 'varia-calm', BUILT_IN_FORMAT_PROFILES)
  const mergedOptions = resolveOptionsForDialect(
    { ...resolved.options, ...(opts?.overrides ?? {}) },
    'bigquery'
  )
  const params: FormatParams = {
    sql,
    dialect: 'bigquery',
    profileName: opts?.profileId ?? 'varia-calm',
    baseVersion: resolved.baseVersion,
    options: mergedOptions,
    enabledClasses: { ...resolved.enabledClasses, ...(opts?.enabledClasses ?? {}) },
    behavior: {
      ...defaultSqlFormatBehavior,
      insertFinalNewline: false,
      verifyFormattingOutput: true,
      ...(opts?.behavior ?? {})
    },
    ...(opts?.range ? { range: opts.range } : {})
  }
  const validatedParams = validateRequest('language.formatSql', params) as FormatParams
  const rawResult = await sharedBackend().send('language.formatSql', validatedParams, deadlineFor('language.formatSql', validatedParams)).done
  const validatedResult = validateResult('language.formatSql', rawResult)
  return formatSqlResultSchema.parse(validatedResult)
}

const SHOWCASE_SQL = [
  '# #Name="MonthlyMetrics"',
  '# summary query',
  'with base as (',
  'select o.order_id, cast(o.amount as decimal) as amt, date(o.created_at) as dt,',
  'case when o.amount > 100 then \'high\' when o.amount > 50 then \'med\' else \'low\' end as tier,',
  'row_number() over (partition by o.region order by o.created_at desc rows between unbounded preceding and current row) as rn',
  'from `my-proj.sales.orders` o',
  'left outer join `my-proj.sales.regions` r on o.region = r.code and o.active = true',
  'where o.status in (\'OPEN\', \'PENDING\', \'PAID\', \'SHIPPED\', \'CLOSED\', \'ARCHIVED\') and o.amount != 0',
  'qualify rn = 1',
  ')',
  'from base',
  '|> where tier != \'low\'',
  '|> aggregate sum(amt) as total group by dt',
  '|> order by dt',
  '|> limit 20;'
].join('\n')

describe('BigQuery / GoogleSQL formatter golden suite (QOL-07c)', () => {
  it('verifies and achieves 2nd-pass idempotence across all 6 built-in profiles over real IPC', async () => {
    for (const profile of BUILT_IN_FORMAT_PROFILES) {
      const res = await formatBigQuery(SHOWCASE_SQL, { profileId: profile.id })
      expect(res.dialect, profile.id).toBe('bigquery')
      expect(res.aborted, `${profile.id}: ${res.abortReason ?? ''}`).toBe(false)
      expect(res.report.verified, profile.id).toBe(true)
      expect(res.report.idempotent, profile.id).toBe(true)

      // Independent 2nd-pass RPC check
      const pass2 = await formatBigQuery(res.formattedSql, { profileId: profile.id })
      expect(pass2.formattedSql, `${profile.id} 2nd pass`).toBe(res.formattedSql)
      expect(pass2.changed, `${profile.id} 2nd pass unchanged`).toBe(false)
    }
  })

  it('produces golden output for bigquery-standard profile (2-space indent, trailing comma, canonical types, toDash comments, indented pipes, finalOptional semicolon)', async () => {
    const input = [
      '# daily revenue rollup',
      'with base as (select order_id, cast(amount as decimal) as amt, date(created_at) as dt from `my-proj.sales.orders` o where o.status != "CANCELLED")',
      'from base',
      '|> extend amt * 1.1 as gross',
      '|> aggregate sum(gross) as total group by dt',
      '|> select dt, total',
      '|> order by dt desc',
      '|> limit 10;'
    ].join('\n')

    const res = await formatBigQuery(input, { profileId: 'bigquery-standard' })
    expect(res.aborted).toBe(false)
    expect(res.report.verified).toBe(true)
    expect(res.report.idempotent).toBe(true)
    expect(res.formattedSql).toBe([
      '-- daily revenue rollup',
      'WITH base AS (',
      '  SELECT',
      '    order_id,',
      '    CAST(amount AS NUMERIC) AS amt,',
      '    DATE(created_at) AS dt,',
      '  FROM `my-proj.sales.orders` AS o',
      '  WHERE o.status != "CANCELLED"',
      ')',
      'FROM base',
      '  |> EXTEND amt * 1.1 AS gross',
      '  |> AGGREGATE SUM(gross) AS total GROUP BY dt',
      '  |> SELECT dt, total',
      '  |> ORDER BY dt DESC',
      '  |> LIMIT 10'
    ].join('\n'))
  })

  it('enforces true preserve (all 4 classes OFF = byte-for-byte identity) and honest Layout-OFF AST casing', async () => {
    const raw = 'select   date(x)   as dt,  cast(y as date) as d2,  safe.parse_date("%F", s)  from  `my-proj.ds.Tbl`  where  z is not null;'
    const allOff = await formatBigQuery(raw, {
      enabledClasses: { layout: false, casing: false, normalize: false, rewrite: false }
    })
    expect(allOff.formattedSql).toBe(raw)
    expect(allOff.changed).toBe(false)

    const casingOnly = await formatBigQuery(raw, {
      profileId: 'casing-only',
      overrides: { fnCase: 'lower', typeCase: 'upper', kwCase: 'upper' },
      enabledClasses: { layout: false, casing: true, normalize: false, rewrite: false }
    })
    expect(casingOnly.aborted).toBe(false)
    expect(casingOnly.report.verified).toBe(true)
    expect(casingOnly.formattedSql).toBe(
      'SELECT   date(x)   AS dt,  CAST(y AS DATE) AS d2,  safe.parse_date("%F", s)  FROM  `my-proj.ds.Tbl`  WHERE  z IS NOT NULL;'
    )
    expect(casingOnly.report.inactiveRules.some(r => r.rule === 'colLayout')).toBe(true)
  })

  it('guards BigQuery correctness invariants (type aliases, backticks, string quotes, hash banners, identCase, JS UDFs, inter-statement semicolons)', async () => {
    // 1. bqTypeAliases mutates types ONLY, never column identifiers
    const typeRes = await formatBigQuery(
      'SELECT integer, boolean, decimal, date, string, CAST(x AS INTEGER) AS c1, CAST(y AS BOOLEAN) AS c2, CAST(z AS BIGDECIMAL) AS c3 FROM t;',
      { overrides: { bqTypeAliases: 'canonical', colLayout: 'inline', nlAfterSelect: false } }
    )
    expect(typeRes.aborted).toBe(false)
    expect(typeRes.formattedSql).toBe(
      'SELECT integer, boolean, decimal, date, string, CAST(x AS INT64) AS c1, CAST(y AS BOOL) AS c2, CAST(z AS BIGNUMERIC) AS c3\nFROM t;'
    )

    // 2. bqBackticks strip guards reserved words, spaces, leading digits, and hyphenated projects; never invents dataset prefixes
    const btRes = await formatBigQuery(
      'SELECT `simple_col`, `order`, `my col`, `1abc` FROM `my-proj.ds.tbl` JOIN `orders` ON `orders`.id = `my-proj.ds.tbl`.id;',
      { overrides: { bqBackticks: 'strip', colLayout: 'inline', nlAfterSelect: false, joinInner: 'preserve' } }
    )
    expect(btRes.aborted).toBe(false)
    expect(btRes.formattedSql).toContain('SELECT simple_col, `order`, `my col`, `1abc`')
    expect(btRes.formattedSql).toContain('FROM `my-proj.ds.tbl`')
    expect(btRes.formattedSql).toContain('JOIN orders ON')

    // 3. bqStringQuotes preserves triple-quoted and raw/bytes strings verbatim
    const strRes = await formatBigQuery(
      'SELECT "hello", r"raw\\path", b"bytes", rb"both", """triple\n  line""" FROM t;',
      { overrides: { bqStringQuotes: 'single', colLayout: 'inline', nlAfterSelect: false } }
    )
    expect(strRes.aborted).toBe(false)
    expect(strRes.formattedSql).toContain('\'hello\'')
    expect(strRes.formattedSql).toContain('r"raw\\path"')
    expect(strRes.formattedSql).toContain('b"bytes"')
    expect(strRes.formattedSql).toContain('rb"both"')
    expect(strRes.formattedSql).toContain('"""triple\n  line"""')

    // 4. bqHashComments exempts banners and directives
    const hashRes = await formatBigQuery(
      '#standardSQL\n# #Name="Sales"\n########\n# normal note\nSELECT 1;',
      { overrides: { bqHashComments: 'toDash' } }
    )
    expect(hashRes.aborted).toBe(false)
    expect(hashRes.formattedSql).toBe('#standardSQL\n# #Name="Sales"\n########\n-- normal note\nSELECT 1;')

    // 5. identCase is reported inactive (requiresMetadata) without catalog metadata and leaves identifiers untouched
    const identRes = await formatBigQuery(
      'WITH MyCte AS (SELECT UnaliasedCol, InnerCol AS OutputAlias FROM `MyProj.MyDs.MyTbl` WHERE FilterCol = 1) SELECT UnaliasedCol, OtherCol AS FinalAlias FROM MyCte WHERE WhereCol = 2;',
      { overrides: { identCase: 'lower', colLayout: 'inline', cteColLayout: 'inline', nlAfterSelect: false } }
    )
    expect(identRes.aborted).toBe(false)
    expect(identRes.report.inactiveRules).toContainEqual({ rule: 'identCase', reason: 'requiresMetadata' })
    expect(identRes.formattedSql).toContain('WITH MyCte AS (')
    expect(identRes.formattedSql).toContain('SELECT UnaliasedCol, InnerCol AS OutputAlias')
    expect(identRes.formattedSql).toContain('FROM `MyProj.MyDs.MyTbl`')
    expect(identRes.formattedSql).toContain('WHERE FilterCol = 1')
    expect(identRes.formattedSql).toContain('SELECT UnaliasedCol, OtherCol AS FinalAlias')
    expect(identRes.formattedSql).toContain('WHERE WhereCol = 2;')

    // 6. JS UDF body untouched verbatim + DDL OPTIONS measured independently of PARTITION BY / CLUSTER BY
    const ddlUdf = [
      'create table `p.d.events` (id integer, payload struct<a string, b bigint>) partition by date(created_at) cluster by id options (description = "events");',
      'create temp function addOne(x float64) returns float64 language js as r"""',
      '  // untouched JS body',
      '  const   delta = 1;',
      '  return x + delta;',
      '""";'
    ].join('\n')
    const ddlRes = await formatBigQuery(ddlUdf, {
      overrides: { bqTypeAliases: 'canonical', bqDdlOptionsLayout: 'inlineIfFits', semicolons: 'finalOptional' }
    })
    expect(ddlRes.aborted).toBe(false)
    expect(ddlRes.formattedSql).toContain('INT64')
    expect(ddlRes.formattedSql).toContain('STRUCT<a STRING, b INT64>')
    expect(ddlRes.formattedSql).toContain('PARTITION BY DATE(created_at)')
    expect(ddlRes.formattedSql).toContain('CLUSTER BY id')
    expect(ddlRes.formattedSql).toContain('OPTIONS (description = "events");')
    expect(ddlRes.formattedSql).toContain('  // untouched JS body\n  const   delta = 1;\n  return x + delta;')
    // Inter-statement semicolon between CREATE TABLE and CREATE TEMP FUNCTION is preserved, final ';' dropped
    expect(ddlRes.formattedSql.endsWith('"""')).toBe(true)
  })

  it('handles WHERE/HAVING/QUALIFY anchors safely with top-level OR protection and Layout-only trailing comma preservation', async () => {
    const anchorRes = await formatBigQuery(
      'SELECT a FROM t WHERE a = 1 OR b = 2 HAVING SUM(a) > 0 QUALIFY ROW_NUMBER() OVER () = 1;',
      {
        overrides: {
          whereAnchor: 'TRUE',
          havingAnchor: '1=1',
          qualifyAnchor: 'TRUE',
          whereAnchorOrPolicy: 'parenthesize',
          boolPos: 'after',
          colLayout: 'inline',
          nlAfterSelect: false
        }
      }
    )
    expect(anchorRes.aborted).toBe(false)
    expect(anchorRes.formattedSql).toContain('WHERE TRUE\nAND (a = 1 OR b = 2)')
    expect(anchorRes.formattedSql).toContain('HAVING 1 = 1\nAND SUM(a) > 0')
    expect(anchorRes.formattedSql).toContain('QUALIFY TRUE\nAND ROW_NUMBER() OVER () = 1')
    expect(anchorRes.report.conflicts.map(c => c.rule)).toEqual(
      expect.arrayContaining(['whereAnchor', 'havingAnchor', 'qualifyAnchor'])
    )

    // Layout-only run NEVER drops an existing trailing comma even when bqTrailingComma='remove'
    const layoutOnlyTrailing = await formatBigQuery(
      'SELECT a, b, FROM t;',
      {
        overrides: { bqTrailingComma: 'remove', colLayout: 'alwaysBreak' },
        enabledClasses: { ...defaultEnabledStyleClasses, normalize: false }
      }
    )
    expect(layoutOnlyTrailing.aborted).toBe(false)
    expect(layoutOnlyTrailing.formattedSql).toBe('SELECT\n    a,\n    b,\nFROM t;')
  })

  it('formats River alignment with tabs for indent and spaces for gutter alignment', async () => {
    const sql = 'WITH c AS (SELECT a, b FROM t LEFT JOIN u ON u.id = t.id WHERE t.x = 1 AND t.y = 2 QUALIFY ROW_NUMBER() OVER () = 1 LIMIT 5) SELECT a FROM c;'
    const res = await formatBigQuery(sql, {
      profileId: 'river',
      overrides: { indentStyle: 'tabs', tabWidth: 4, cteColLayout: 'alwaysBreak' }
    })
    expect(res.aborted).toBe(false)
    expect(res.report.verified).toBe(true)
    expect(res.report.idempotent).toBe(true)
    expect(res.formattedSql).toContain('\t   SELECT a')
    expect(res.formattedSql).toContain('\tLEFT JOIN u')
    expect(res.formattedSql).toContain('\t  QUALIFY ')
    expect(res.formattedSql).toContain('\t    LIMIT 5')
  })

  it('guards PR #987 review regressions over real IPC (UDF/TVF fnCase, fmt:skip last line, default range semicolons & newlines, dotted backticks, leading-comma comment, deep subscript chains)', async () => {
    // 1. fnCase preserves mixed-case temp UDFs, persistent UDFs, and TVFs while casing built-ins
    const udfRes = await formatBigQuery(
      'create temp function AddOne(x int64) as (x + 1); select AddOne(1), ds.my_udf(2), sum(x) from ds.my_tvf(1);'
    )
    expect(udfRes.aborted).toBe(false)
    expect(udfRes.report.verified).toBe(true)
    expect(udfRes.formattedSql).toContain('AddOne(1)')
    expect(udfRes.formattedSql).toContain('ds.my_udf(2)')
    expect(udfRes.formattedSql).toContain('ds.my_tvf(1)')
    expect(udfRes.formattedSql).toContain('SUM(x)')

    // 2. -- fmt: skip on the last line of a statement under default and bigquery-standard profiles
    const skipInput = 'select a,\n  b -- fmt: skip\nfrom t;'
    const skipDef = await formatBigQuery(skipInput)
    expect(skipDef.aborted).toBe(false)
    expect(skipDef.report.verified).toBe(true)
    expect(skipDef.report.idempotent).toBe(true)
    expect(skipDef.formattedSql).not.toContain(';;')

    const skipStd = await formatBigQuery(skipInput, { profileId: 'bigquery-standard' })
    expect(skipStd.aborted).toBe(false)
    expect(skipStd.report.verified).toBe(true)
    expect(skipStd.report.idempotent).toBe(true)
    expect(skipStd.formattedSql).not.toContain(';,')

    // 3. Range formatting under default semicolons and whole-line selection with trailing comment
    const wholeLineRes = await formatBigQuery(
      'select 1;\nselect   c from u; -- note\nselect 2;',
      { range: { startLine: 2, startColumn: 1, endLine: 3, endColumn: 1 } }
    )
    expect(wholeLineRes.aborted).toBe(false)
    expect(wholeLineRes.report.verified).toBe(true)
    expect(wholeLineRes.formattedSql).toContain('-- note\nselect 2;')

    const midFinalOpt = await formatBigQuery(
      'select 1;\nselect   c from u;\nselect 2;',
      { profileId: 'bigquery-standard', range: { startLine: 2, startColumn: 1, endLine: 2, endColumn: 19 } }
    )
    expect(midFinalOpt.aborted).toBe(false)
    expect(midFinalOpt.report.verified).toBe(true)
    expect(midFinalOpt.formattedSql).toContain('FROM u;\nselect 2;')

    // 4. Comment before a leading comma
    const leadCmt = await formatBigQuery('select a -- one\n -- two\n, b from t')
    expect(leadCmt.aborted).toBe(false)
    expect(leadCmt.report.verified).toBe(true)
    expect(leadCmt.report.idempotent).toBe(true)
    expect(leadCmt.formattedSql).toContain('-- one')
    expect(leadCmt.formattedSql).toContain('-- two')

    // 5. Dotted path bqBackticks perSegment & strip
    const perSeg = await formatBigQuery('select * from ds.t;', { overrides: { bqBackticks: 'perSegment' } })
    expect(perSeg.aborted).toBe(false)
    expect(perSeg.report.verified).toBe(true)
    expect(perSeg.formattedSql).toContain('FROM `ds`.`t`;')

    const stripDotted = await formatBigQuery('select * from `ds`.`t`;', { overrides: { bqBackticks: 'strip' } })
    expect(stripDotted.aborted).toBe(false)
    expect(stripDotted.report.verified).toBe(true)
    expect(stripDotted.formattedSql).toContain('FROM ds.t;')

    // 6. Deep 3,000-link subscript chain survives over live IPC without crashing the sidecar
    const deepSub = `select a${'[0]'.repeat(3000)} from t;`
    const deepRes = await formatBigQuery(deepSub, { overrides: { colLayout: 'inline', nlAfterSelect: false } })
    expect(deepRes.aborted).toBe(false)
    expect(deepRes.report.verified).toBe(true)
  })

  it('preserves dbt/Jinja/Dataform templates without trailing semicolons and guards PR #987 Round 2 regressions over live IPC', async () => {
    // 1. dbt model, trailing {% if %}, and Dataform SQLX under varia-calm and bigquery-standard
    const dbtRef = "select * from {{ ref('orders') }}"
    const dbtIf = "select a from t\n{% if var('x') %}\nwhere a = 1\n{% endif %}"
    const dfSqlx = 'config { type: "view" }\nselect * from ${ref("a")}'

    for (const profileId of ['varia-calm', 'bigquery-standard'] as const) {
      for (const sql of [dbtRef, dbtIf, dfSqlx]) {
        const res = await formatBigQuery(sql, { profileId })
        expect(res.aborted).toBe(false)
        expect(res.report.verified).toBe(true)
        expect(res.report.idempotent).toBe(true)
        expect(res.formattedSql).not.toContain(';')
      }
    }

    // 2. Range formatting with bigquery-standard (bqTrailingComma='add') never inserts comma when SELECT list continues
    for (const sql of [
      'select a,\n  b\n  + 1 as c\nfrom t;',
      'select a,\n  b\n  , c\nfrom t;',
      'select a,\n  b\n  as x\nfrom t;'
    ]) {
      const res = await formatBigQuery(sql, {
        profileId: 'bigquery-standard',
        range: { startLine: 1, startColumn: 1, endLine: 3, endColumn: 1 }
      })
      expect(res.aborted).toBe(false)
      expect(res.report.verified).toBe(true)
      expect(res.report.idempotent).toBe(true)
      expect(res.formattedSql).not.toContain('b,')
    }

    // 3. Correlated array paths stay valid under bqBackticks='always'
    const corrRes = await formatBigQuery('select x from ds.orders o, o.line_items li;', {
      overrides: { bqBackticks: 'always' }
    })
    expect(corrRes.aborted).toBe(false)
    expect(corrRes.report.verified).toBe(true)
    expect(corrRes.formattedSql).toContain('`ds.orders`')
    expect(corrRes.formattedSql).not.toContain('`o.line_items`')

    // 4. Compact & River profiles stay idempotent with interior comments & Jinja {% for %}
    const compactSub = await formatBigQuery('select a /* c1 */ . b, f /* c2 */ (1), x[ -- c3\n 0] from t', {
      profileId: 'compact'
    })
    expect(compactSub.aborted).toBe(false)
    expect(compactSub.report.verified).toBe(true)
    expect(compactSub.report.idempotent).toBe(true)

    const jinjaFor = 'select\n  {% for col in cols %}\n  {{ col }} as c,\n  {% endfor %}\n  id as row_id\nfrom t'
    for (const profileId of ['compact', 'river'] as const) {
      const res = await formatBigQuery(jinjaFor, { profileId })
      expect(res.aborted).toBe(false)
      expect(res.report.verified).toBe(true)
      expect(res.report.idempotent).toBe(true)
    }

    // 5. commentWrapAtWidth reported honestly in inactiveRules
    const wrapRes = await formatBigQuery('SELECT a FROM t; -- very long comment past forty characters wide', {
      overrides: { commentWrapAtWidth: true, maxLineWidth: 40 }
    })
    expect(wrapRes.aborted).toBe(false)
    expect(wrapRes.report.inactiveRules).toContainEqual({
      rule: 'commentWrapAtWidth',
      reason: 'unsupportedDialect'
    })
  })
})
