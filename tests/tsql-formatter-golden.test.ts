import { afterAll, describe, expect, it } from 'vitest'
import { resolve } from 'node:path'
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
    dialect: 'sqlserver',
    behavior: { insertFinalNewline: false, verifyFormattingOutput: true, ...params.behavior },
    ...params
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
})
