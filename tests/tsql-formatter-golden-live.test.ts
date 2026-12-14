import { afterAll, describe, expect, it } from 'vitest'
import { resolve } from 'node:path'
import { heavyTimeout } from './fixtures/work-meter'
import { BackendConnection } from '../src/main/backend/connection'
import { deadlineFor } from '../src/shared/ipc/methods'
import type { BackendMethods } from '../src/shared/contracts'
import {
  BUILT_IN_FORMAT_PROFILES,
  formatSqlResultSchema,
  resolveOptionsForDialect,
  resolveProfile,
  type SqlFormatStyleOverrides
} from '../src/shared/formatting'

const dll = resolve('backend/Varia.Backend/bin/Release/net11.0/Varia.Backend.dll')
let connection: BackendConnection | undefined

function sidecar(): BackendConnection {
  return (connection ??= new BackendConnection({ command: 'dotnet', args: [dll], cwd: process.cwd(), packaged: false }, 1))
}

afterAll(async () => {
  await connection?.close()
  connection = undefined
})

type FormatParams = BackendMethods['language.formatSql']['params']
type FormatResult = BackendMethods['language.formatSql']['result']

async function formatTsql(params: Omit<FormatParams, 'dialect'>): Promise<FormatResult> {
  const full: FormatParams = {
    ...params,
    dialect: 'sqlserver',
    behavior: { insertFinalNewline: false, verifyFormattingOutput: true, ...params.behavior }
  }
  const raw = await sidecar().send('language.formatSql', full, deadlineFor('language.formatSql', full)).done
  return formatSqlResultSchema.parse(raw)
}

describe('T-SQL CST/Doc-IR formatter golden vectors over real backend (QOL-07b)', () => {
  it('formats complex T-SQL cleanly across all 6 built-in profiles with verification and 2nd-pass idempotence', async () => {
    const sample = [
      'with active as (select id, customerid, total from dbo.orders where total != 0)',
      'select top 10 a.id as OrderId, c.name, case when a.total > 50 then \'High\' else \'Low\' end as Tier',
      'from active a',
      'join dbo.customers c (nolock) on c.id = a.customerid',
      'where a.total > 10 and c.region in (\'East\', \'West\', \'North\')',
      'order by a.total desc;',
      'if @flag = 1',
      '    print \'ok\''
    ].join('\n')

    for (const profile of BUILT_IN_FORMAT_PROFILES) {
      const resolved = resolveProfile(profile.id)
      const tsqlOptions = resolveOptionsForDialect(resolved.options, 'tsql') as unknown as SqlFormatStyleOverrides
      const res = await formatTsql({
        sql: sample,
        profileName: profile.name,
        enabledClasses: resolved.enabledClasses,
        options: tsqlOptions
      })

      expect(res.aborted, `${profile.id}: ${res.abortReason ?? ''}`).toBe(false)
      expect(res.report.verified, `${profile.id} verified`).toBe(true)
      expect(res.report.idempotent, `${profile.id} idempotent`).toBe(true)

      if (profile.id === 'strict-sql-server') {
        expect(res.formattedSql).toContain(';WITH [active] AS')
        expect(res.formattedSql).toContain('FROM [dbo].[orders]')
        expect(res.formattedSql).toContain('BEGIN\n    PRINT \'ok\';\nEND')
      } else if (profile.id === 'river') {
        expect(res.formattedSql).toContain('    SELECT ')
        expect(res.formattedSql).toContain('      FROM ')
        expect(res.formattedSql).toContain('INNER JOIN ')
      } else if (profile.id === 'casing-only') {
        expect(res.report.changedTokensByClass.layout).toBe(0)
        expect(res.report.inactiveRules.some(r => r.rule === 'colLayout' && r.reason === 'requiresLayout')).toBe(true)
      }
    }
  })

  it('produces exact golden output for Varia Calm default T-SQL formatting', async () => {
    const input = 'select top 5 o.Id, left(c.Name, 3) as ShortName from dbo.Orders o (nolock) left outer join dbo.Customers c with (nolock, readpast) on c.Id = o.CustomerId where o.Total != 0 and o.Status is not null'
    const res = await formatTsql({ sql: input })

    expect(res.aborted).toBe(false)
    expect(res.report.verified).toBe(true)
    expect(res.report.idempotent).toBe(true)
    expect(res.formattedSql).toBe([
      'SELECT TOP (5)',
      '    o.Id,',
      '    LEFT(c.Name, 3) AS ShortName',
      'FROM dbo.Orders o WITH (NOLOCK)',
      'LEFT JOIN dbo.Customers c WITH (NOLOCK, READPAST) ON c.Id = o.CustomerId',
      'WHERE o.Total <> 0',
      '    AND o.Status IS NOT NULL;'
    ].join('\n'))
  })

  it('enforces whereAnchor OR safety, boolPos conflict warning, and removeExisting guards', async () => {
    const orAnchored = await formatTsql({
      sql: 'SELECT a FROM dbo.Orders WHERE a = 1 OR b = 2;',
      options: { whereAnchor: '1=1', whereAnchorOrPolicy: 'parenthesize', boolPos: 'after' }
    })
    expect(orAnchored.aborted).toBe(false)
    expect(orAnchored.report.verified).toBe(true)
    expect(orAnchored.report.idempotent).toBe(true)
    expect(orAnchored.formattedSql).toBe([
      'SELECT',
      '    a',
      'FROM dbo.Orders',
      'WHERE 1 = 1',
      '    AND (a = 1 OR b = 2);'
    ].join('\n'))
    expect(orAnchored.report.conflicts.some(c => c.rule === 'whereAnchor')).toBe(true)

    // removeExisting never removes `1=1 OR x` or bare `WHERE 1=1`
    const keepOr = await formatTsql({
      sql: 'SELECT a FROM dbo.Orders WHERE 1 = 1 OR x = 2;',
      options: { whereAnchor: 'removeExisting' }
    })
    expect(keepOr.aborted).toBe(false)
    expect(keepOr.formattedSql).toContain('1 = 1')

    const keepBare = await formatTsql({
      sql: 'SELECT a FROM dbo.Orders WHERE 1 = 1;',
      options: { whereAnchor: 'removeExisting' }
    })
    expect(keepBare.aborted).toBe(false)
    expect(keepBare.formattedSql).toContain('WHERE 1 = 1;')
  })

  it('enforces semicolon safety (MERGE, THROW, END;, never END TRY; or GO;) and ;WITH transitions', async () => {
    const script = [
      'BEGIN TRY',
      '    IF @x = 1 PRINT \'bad\';',
      '    THROW 50000, \'err\', 1;',
      'END TRY',
      'BEGIN CATCH',
      '    SELECT 1;',
      'END CATCH',
      'GO',
      'SELECT 1;',
      'WITH c AS (SELECT 2 AS n) SELECT n FROM c;'
    ].join('\n')

    const res = await formatTsql({
      sql: script,
      options: { semicolons: 'onlyWhereRequired', semicolonWith: 'always', forceBeginEnd: 'on' }
    })

    expect(res.aborted, res.abortReason ?? '').toBe(false)
    expect(res.report.verified).toBe(true)
    expect(res.report.idempotent).toBe(true)
    expect(res.formattedSql).toContain('END;\n\n    THROW 50000')
    expect(res.formattedSql).not.toContain('END TRY;')
    expect(res.formattedSql).not.toContain('GO;')
    expect(res.formattedSql).toContain(';WITH c AS')
    expect(res.formattedSql).not.toContain(';;WITH')
  })

  it('protects reserved words under sqlBrackets: strip, guards unary minus, preserves banners and SQLCMD/fmt:off', async () => {
    const script = [
      ':setvar Env Prod',
      '--------',
      '--hello',
      '-- fmt: off',
      'select   untouched,   [raw]',
      '-- fmt: on',
      'SELECT [Id], [order], [from], [Group By], "Order Date", CAST([Amt] AS [int]), a - -1',
      'FROM $(Env).[dbo].[Orders];'
    ].join('\n')

    const res = await formatTsql({
      sql: script,
      options: { sqlBrackets: 'strip', opSpacing: 'compact', normCommentSpace: true, typeCase: 'lower' }
    })

    expect(res.aborted, res.abortReason ?? '').toBe(false)
    expect(res.report.verified).toBe(true)
    expect(res.report.idempotent).toBe(true)
    expect(res.formattedSql).toContain(':setvar Env Prod')
    expect(res.formattedSql).toContain('--------\n-- hello\n')
    expect(res.formattedSql).toContain('select   untouched,   [raw]')
    expect(res.formattedSql).toContain('Id,')
    expect(res.formattedSql).toContain('[order],')
    expect(res.formattedSql).toContain('[from],')
    expect(res.formattedSql).toContain('[Group By],')
    expect(res.formattedSql).toContain('[Order Date],')
    expect(res.formattedSql).toContain('CAST(Amt AS int),')
    expect(res.formattedSql).toContain('a- -1')
    expect(res.formattedSql).toContain('FROM $(Env).dbo.Orders;')
  })

  it('guarantees exact byte-for-byte identity when all 4 style classes are disabled', async () => {
    const raw = 'select   a,   b  from   dbo.Orders  where a != 1  '
    const res = await formatTsql({
      sql: raw,
      enabledClasses: { layout: false, casing: false, normalize: false, rewrite: false }
    })
    expect(res.aborted).toBe(false)
    expect(res.changed).toBe(false)
    expect(res.formattedSql).toBe(raw)
    expect(res.report.verified).toBe(true)
  })

  it('produces exact full-text goldens for EXISTS/NOT EXISTS, unblocked IF/ELSE, comments, and UDT/READONLY', async () => {
    const existsRes = await formatTsql({
      sql: 'if not exists (select 1 from dbo.t) select 1 else select 2'
    })
    expect(existsRes.aborted, existsRes.abortReason ?? '').toBe(false)
    expect(existsRes.report.verified).toBe(true)
    expect(existsRes.report.idempotent).toBe(true)
    expect(existsRes.formattedSql).toBe([
      'IF NOT EXISTS (',
      '    SELECT',
      '        1',
      '    FROM dbo.t',
      ')',
      '    SELECT 1;',
      'ELSE',
      '    SELECT 2;'
    ].join('\n'))

    const whereExists = await formatTsql({
      sql: 'select 1 from dbo.a where exists (select 1 from dbo.b where b.id = a.id)'
    })
    expect(whereExists.aborted, whereExists.abortReason ?? '').toBe(false)
    expect(whereExists.report.verified).toBe(true)
    expect(whereExists.report.idempotent).toBe(true)
    expect(whereExists.formattedSql).toBe([
      'SELECT',
      '    1',
      'FROM dbo.a',
      'WHERE EXISTS (',
      '        SELECT',
      '            1',
      '        FROM dbo.b',
      '        WHERE b.id = a.id',
      '    );'
    ].join('\n'))

    const ifIndent = await formatTsql({
      sql: 'if @x = 1 update dbo.t set a = 1 else update dbo.t set a = 2'
    })
    expect(ifIndent.aborted, ifIndent.abortReason ?? '').toBe(false)
    expect(ifIndent.formattedSql).toBe([
      'IF @x = 1',
      '    UPDATE dbo.t',
      '    SET',
      '        a = 1;',
      'ELSE',
      '    UPDATE dbo.t',
      '    SET',
      '        a = 2;'
    ].join('\n'))

    const udtRes = await formatTsql({
      sql: 'create procedure dbo.p @t dbo.MyTvp readonly, @s sysname, @x xml as select 1;',
      options: { typeCase: 'lower' }
    })
    expect(udtRes.aborted, udtRes.abortReason ?? '').toBe(false)
    expect(udtRes.report.verified).toBe(true)
    expect(udtRes.report.idempotent).toBe(true)
    expect(udtRes.formattedSql).toContain('@t dbo.MyTvp READONLY')
    expect(udtRes.formattedSql).toContain('@s sysname')
    expect(udtRes.formattedSql).toContain('@x xml')

    const blockCommentWithTrailingSpaces = '/*\n  keep   \n  indent   \n*/\nSELECT 1;'
    const commentRes = await formatTsql({
      sql: blockCommentWithTrailingSpaces,
      behavior: { trimTrailingWhitespace: true }
    })
    expect(commentRes.aborted, commentRes.abortReason ?? '').toBe(false)
    expect(commentRes.report.verified).toBe(true)
    expect(commentRes.report.idempotent).toBe(true)
    expect(commentRes.formattedSql).toBe(blockCommentWithTrailingSpaces)
  })

  it('tracks SET QUOTED_IDENTIFIER OFF across GO and keeps comments attached in place', async () => {
    const qiScript = [
      'SET QUOTED_IDENTIFIER OFF',
      'GO',
      'SELECT "hello world" FROM dbo.t WHERE a = "b"',
      'GO'
    ].join('\n')

    for (const sqlBrackets of ['always', 'strip'] as const) {
      const res = await formatTsql({ sql: qiScript, options: { sqlBrackets } })
      expect(res.aborted, `sqlBrackets=${sqlBrackets}: ${res.abortReason ?? ''}`).toBe(false)
      expect(res.report.verified).toBe(true)
      expect(res.report.idempotent).toBe(true)
      expect(res.formattedSql).toContain('"hello world"')
      expect(res.formattedSql).toContain('"b"')
      expect(res.formattedSql).not.toContain('[hello world]')
      expect(res.formattedSql).not.toContain('[b]')
    }

    const ifComments = await formatTsql({
      sql: 'if @a = 1 -- cond\n select 1 -- body\nelse -- else\n select 2'
    })
    expect(ifComments.aborted, ifComments.abortReason ?? '').toBe(false)
    expect(ifComments.report.verified).toBe(true)
    expect(ifComments.report.idempotent).toBe(true)
    expect(ifComments.formattedSql.indexOf('-- cond')).toBeLessThan(ifComments.formattedSql.indexOf('SELECT 1'))
    expect(ifComments.formattedSql.indexOf('-- body')).toBeLessThan(ifComments.formattedSql.indexOf('ELSE'))
    expect(ifComments.formattedSql.indexOf('-- else')).toBeLessThan(ifComments.formattedSql.indexOf('SELECT 2'))

    const preSemi = await formatTsql({ sql: 'select 1 -- pre\n;' })
    expect(preSemi.aborted, preSemi.abortReason ?? '').toBe(false)
    expect(preSemi.formattedSql.indexOf('-- pre')).toBeLessThan(preSemi.formattedSql.indexOf(';'))
  })

  it('survives deeply nested T-SQL and operator/join bombs without crashing the backend sidecar, guards sub-statement ranges, and reports verified=false honestly', async () => {
    const deepParens = `SELECT ${'('.repeat(2_000)}1${')'.repeat(2_000)};`
    const deepBegin = `${'BEGIN '.repeat(2_000)}SELECT 1;${' END'.repeat(2_000)}`
    const opChain250k = `SELECT 1${'+1'.repeat(250_000)}`
    const rightNestedJoin50k = `SELECT 1 FROM t0${Array.from({ length: 50_000 }, (_, i) => ` JOIN t${i + 1}`).join('')}${' ON 1=1'.repeat(50_000)}`
    const unaryTilde200k = `SELECT ${'~'.repeat(200_000)}1`
    const unaryNot240k = `SELECT 1 WHERE ${'NOT '.repeat(240_000)}1=1`
    const sendResetBypass = `SELECT 1${(`${'+1'.repeat(49_000)}+send`).repeat(5)}`
    const methodChain75k = `select @g${'.STBuffer(1)'.repeat(75_000)}`
    const nestedWhileIf30k = `while 1=1 ${'if 1=1 print 1 else while 1=1 '.repeat(30_000)}print 2`
    const nestedElseIfIf30k = `if 1=1 select 0 ${'else if 1=1 if 1=1 select 1 '.repeat(30_000)}`
    const caseOpBypass = `SELECT 1${(`${'+1'.repeat(49_000)}+CASE WHEN 1=1 THEN 1 END`).repeat(5)}`
    const caseBoolBypass = `SELECT 1 WHERE 1=1${(`${' AND 1=1'.repeat(49_000)} AND 1=CASE WHEN 1=1 THEN 1 END`).repeat(2)}`
    const overSendBypass = `SELECT 1${(`${'+1'.repeat(49_000)}+SUM(1) OVER send`).repeat(5)} FROM t WINDOW send AS ()`
    const elseIfInsertSelect30k = `if 1=1 insert t select 1 ${'else if 1=1 insert t select 1 '.repeat(30_000)}`
    const whileIfInsertSelect20k = `while 1=1 ${'if 1=1 insert t select 1 else while 1=1 '.repeat(20_000)}print 1`
    const elseIfTryCatch17k = `if 1=1 begin try end try begin catch end catch ${'else if 1=1 begin try end try begin catch end catch '.repeat(17_000)}`
    const whileIfTryCatch15k = `while 1=1 ${'if 1=1 begin try end try begin catch end catch else while 1=1 '.repeat(15_000)}print 1`
    const parenChain5x45k = `SELECT ${'('.repeat(5)}1${(`${'+1'.repeat(45_000)})`).repeat(5)}`
    const parenChain5x49k = `SELECT ${'('.repeat(5)}1${(`${'+1'.repeat(49_000)})`).repeat(5)}`
    const parenChain9x25k = `SELECT ${'('.repeat(9)}1${(`${'+1'.repeat(25_000)})`).repeat(9)}`
    const parenChain12x20k = `SELECT ${'('.repeat(12)}1${(`${'+1'.repeat(20_000)})`).repeat(12)}`
    const coalesceChain5x45k = `SELECT ${'COALESCE('.repeat(5)}1${(`${'+1'.repeat(45_000)}, 1)`).repeat(5)}`
    const parenAndChain5x24k = `SELECT 1 WHERE ${'('.repeat(5)}1=1${(`${' AND 1=1'.repeat(24_000)})`).repeat(5)}`
    const longAndChain = `SELECT 1 WHERE 1 = 1${' AND 1 = 1'.repeat(20_000)};`

    for (const [label, sql] of [
      ['2000 parens', deepParens],
      ['2000 BEGIN', deepBegin],
      ['250k + chain', opChain250k],
      ['50k right-nested JOIN', rightNestedJoin50k],
      ['200k prefix ~', unaryTilde200k],
      ['240k prefix NOT', unaryNot240k],
      ['+send op-chain bypass', sendResetBypass],
      ['75k .STBuffer(1) chain', methodChain75k],
      ['30k nested while/if/else/while', nestedWhileIf30k],
      ['30k nested else if/if', nestedElseIfIf30k],
      ['CASE op-chain bypass', caseOpBypass],
      ['CASE boolean-chain bypass', caseBoolBypass],
      ['OVER send op-chain bypass', overSendBypass],
      ['30k else if insert select', elseIfInsertSelect30k],
      ['20k while if insert select', whileIfInsertSelect20k],
      ['17k else if begin try/catch', elseIfTryCatch17k],
      ['15k while if begin try/catch', whileIfTryCatch15k],
      ['5x45k paren + chain', parenChain5x45k],
      ['5x49k paren + chain', parenChain5x49k],
      ['9x25k paren + chain', parenChain9x25k],
      ['12x20k paren + chain', parenChain12x20k],
      ['5x45k COALESCE + chain', coalesceChain5x45k],
      ['5x24k paren AND chain', parenAndChain5x24k]
    ] as const) {
      const res = await formatTsql({ sql })
      expect(res.aborted, label).toBe(false)
      expect(res.report.skippedSpans.length, label).toBeGreaterThan(0)
      expect(res.report.skippedSpans[0].kind, label).toBe('parseError')
    }

    // Must-Fix 1: Unterminated / huge string literals produce bounded reasons passing formatSqlResultSchema under skipStatement & abort
    for (const [label, brokenSql] of [
      ['unterminated 3k quote', `select 'x${'a'.repeat(3_000)}`],
      ['invalid predicate 3k literal', `select * from t where '${'a'.repeat(3_000)}'`]
    ] as const) {
      const skipRes = await formatTsql({ sql: brokenSql, behavior: { parseFailurePolicy: 'skipStatement' } })
      expect(skipRes.aborted, `${label} skipStatement`).toBe(false)
      expect(skipRes.report.skippedSpans.length, `${label} skipStatement spans`).toBeGreaterThan(0)
      expect(skipRes.report.skippedSpans[0].reason.length, `${label} skipStatement reason len`).toBeLessThanOrEqual(480)
      expect(skipRes.report.skippedSpans[0].reason, `${label} skipStatement stripped literal`).not.toContain('aaaaaaaaaa')

      const abortRes = await formatTsql({ sql: brokenSql, behavior: { parseFailurePolicy: 'abort' } })
      expect(abortRes.aborted, `${label} abort`).toBe(true)
      expect(abortRes.abortReason, `${label} abortReason`).toBeTruthy()
      expect(abortRes.abortReason!.length, `${label} abortReason len`).toBeLessThanOrEqual(480)
      expect(abortRes.abortReason, `${label} abortReason stripped literal`).not.toContain('aaaaaaaaaa')
    }

    const andRes = await formatTsql({ sql: longAndChain })
    expect(andRes.aborted, '20k AND chain').toBe(false)
    expect(andRes.report.verified, '20k AND chain verified').toBe(true)
    expect(andRes.report.idempotent, '20k AND chain idempotent').toBe(true)

    // Prove sidecar is still alive and responsive after all deep-nesting and operator/join bomb inputs
    const alive = await formatTsql({ sql: 'select 1' })
    expect(alive.aborted).toBe(false)
    expect(alive.formattedSql).toBe('SELECT 1;')

    // Live goldens for OPTION hints, commented clause lines, and module bodies (VIEW / FUNCTION)
    const optionRes = await formatTsql({
      sql: 'select 1 from dbo.t option (maxrecursion 0, maxdop 1, recompile, hash join);'
    })
    expect(optionRes.aborted, optionRes.abortReason ?? '').toBe(false)
    expect(optionRes.report.verified).toBe(true)
    expect(optionRes.report.idempotent).toBe(true)
    expect(optionRes.formattedSql).toBe([
      'SELECT',
      '    1',
      'FROM dbo.t',
      'OPTION (MAXRECURSION 0, MAXDOP 1, RECOMPILE, HASH JOIN);'
    ].join('\n'))

    const commentLineRes = await formatTsql({
      sql: 'select a, b\n-- source\nfrom dbo.t'
    })
    expect(commentLineRes.aborted, commentLineRes.abortReason ?? '').toBe(false)
    expect(commentLineRes.report.verified).toBe(true)
    expect(commentLineRes.report.idempotent).toBe(true)
    expect(commentLineRes.report.skippedSpans).toHaveLength(0)
    expect(commentLineRes.formattedSql).toBe([
      'SELECT',
      '    a,',
      '    b',
      '-- source',
      'FROM dbo.t;'
    ].join('\n'))

    const viewRes = await formatTsql({
      sql: 'create view dbo.v as select a, b from dbo.t;'
    })
    expect(viewRes.aborted, viewRes.abortReason ?? '').toBe(false)
    expect(viewRes.report.verified).toBe(true)
    expect(viewRes.report.idempotent).toBe(true)
    expect(viewRes.formattedSql).toBe([
      'CREATE VIEW dbo.v',
      'AS',
      'SELECT',
      '    a,',
      '    b',
      'FROM dbo.t;'
    ].join('\n'))

    // Sub-statement range formatting must never inject a semicolon inside a SELECT list
    const rangeInput = 'SELECT\n    a,\n    b\nFROM t\nWHERE x = 1;'
    const rangeRes = await formatTsql({
      sql: rangeInput,
      range: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 6 },
      options: { semicolons: 'always' }
    })
    expect(rangeRes.aborted, rangeRes.abortReason ?? '').toBe(false)
    expect(rangeRes.formattedSql).toBe(rangeInput)
    expect(rangeRes.formattedSql).not.toContain('b;')

    // verifyFormattingOutput: false must honestly report verified=false, idempotent=false
    const unverified = await formatTsql({
      sql: 'select 1',
      behavior: { insertFinalNewline: false, verifyFormattingOutput: false }
    })
    expect(unverified.aborted).toBe(false)
    expect(unverified.report.verified).toBe(false)
    expect(unverified.report.idempotent).toBe(false)
    expect(unverified.formattedSql).toBe('SELECT 1;')
  }, heavyTimeout)
})
