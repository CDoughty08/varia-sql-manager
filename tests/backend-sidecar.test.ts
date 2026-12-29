import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import projections from './fixtures/query-hints/projections.json'
import { googleSqlFunctions } from '../src/shared/googlesql/catalog'
import { join, resolve } from 'node:path'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { readFileSync } from 'node:fs'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { BackendConnection } from '../src/main/backend/connection'
import { BackendError } from '../src/main/backend/errors'
import { backendMethods, deadlineFor } from '../src/shared/ipc/methods'
import { FrameKind, FrameParser, encodeFrame, type Frame } from '../src/shared/ipc/wire/frames'
import { decodeControl, encodeControl } from '../src/shared/ipc/wire/msgpack'
import type { BackendMethod, BackendMethods, ResultDescriptor } from '../src/shared/contracts'
import { decodePage } from '../src/shared/ipc/wire/pages'
import { CELL_NULL, cellFlags, cellText } from '../src/shared/ipc/wire/cells'
import { fuzzSeed, mulberry32 } from './fuzz/prng'
import { defaultScriptingOptions } from '../src/shared/scripting/options'
import { preparePlan } from '../src/main/plan-request'
import { planDocumentSchema } from '../src/shared/plans'
import { liveEndSchema, liveEventSchema, liveUpdateResultSchema, type BackendLiveEvent } from '../src/shared/live/schema'
import { languageStatusSchema } from '../src/shared/language-service'
import { validateRequest, validateResult } from '../src/main/validation'
import { buildCtePreview } from '../src/shared/query-hints/cte-preview'
import { activeHintSettings } from '../src/shared/settings/query-hints'
import { inspectionLabels } from '../src/renderer/src/editor/query-hint-inspection'
import { projectionLabels } from '../src/renderer/src/editor/query-hint-projections'
import { findStarsInQuery } from '../src/shared/completion/expand-star'
import { resolveHotStars } from '../src/renderer/src/editor/query-hint-stars'

// The Release build, as CI checks it: npm run check builds it before vitest runs.
const dll = resolve('backend/Varia.Backend/bin/Release/net11.0/Varia.Backend.dll')
const connections: BackendConnection[] = []
const processes: ChildProcessWithoutNullStreams[] = []
let sharedConnection: BackendConnection | undefined
/** Reuses one warm default sidecar across stateless tests to avoid spawning a fresh .NET process per test. */
function sharedBackend(): BackendConnection {
  return (sharedConnection ??= new BackendConnection({ command: 'dotnet', args: [dll], cwd: process.cwd(), packaged: false }, 1))
}

it('parses compressed Showplan through the real protocol, including inputs beyond the XML cell cap', async () => {
  const connection = sharedBackend()
  const fixture = readFileSync('tests/fixtures/plans/multiple.sqlplan', 'utf8')
  const result = planDocumentSchema.parse(await call(connection, 'plans.parse', await preparePlan(fixture)))
  expect(result.statements).toHaveLength(2)
  expect(result.statements[0].nodes[1]).toMatchObject({ actualRows: 100, cpuMs: 18, elapsedMs: 40 })
  const large = fixture.replace('SELECT Name FROM dbo.Customers', 'x'.repeat(2_200_000))
  const bounded = planDocumentSchema.parse(await call(connection, 'plans.parse', await preparePlan(large)))
  expect(bounded.statements).toHaveLength(2)
  expect(bounded.notices).toHaveLength(1)
  await expect(call(connection, 'plans.parse', await preparePlan('<ShowPlanXML/>'))).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
})
afterEach(async () => {
  processes.splice(0).forEach(child => child.kill())
  await Promise.all(connections.splice(0).map(connection => connection.close()))
})
afterAll(async () => {
  await sharedConnection?.close()
  sharedConnection = undefined
})

/** `env` adds variables for the backend, such as its test hooks. */
function backend(env?: Record<string, string>): BackendConnection {
  const connection = new BackendConnection({ command: 'dotnet', args: [dll], cwd: process.cwd(), env: env && { ...process.env, ...env }, packaged: false }, 1)
  connections.push(connection)
  return connection
}
function call<M extends BackendMethod>(connection: BackendConnection, method: M, params: BackendMethods[M]['params']): Promise<BackendMethods[M]['result']> {
  return connection.send(method, params, deadlineFor(method, params)).done as Promise<BackendMethods[M]['result']>
}

/** The backend process spoken to frame by frame, for what BackendConnection would never send. */
function raw(env?: Record<string, string>) {
  const child = spawn('dotnet', [dll], { stdio: 'pipe', env: env && { ...process.env, ...env } })
  processes.push(child)
  const parser = new FrameParser({ maxBody: 16 * 1024 * 1024, direction: 'toMain' })
  const frames: Frame[] = []
  const output: Uint8Array[] = []
  let notify = () => {}
  child.stdout.on('data', (chunk: Buffer) => {
    output.push(Uint8Array.from(chunk))
    for (const frame of parser.push(chunk)) if (!frame.oversize) frames.push(frame)
    notify()
  })
  child.stderr.resume()
  const exit = new Promise<number | null>(done => child.on('close', code => done(code)))
  const write = (bytes: Uint8Array) => { child.stdin.write(bytes) }
  async function next(kind?: FrameKind, timeoutMs = 10_000): Promise<Frame> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const index = frames.findIndex(frame => kind === undefined || frame.kind === kind)
      if (index >= 0) return frames.splice(index, 1)[0]
      if (Date.now() > deadline) throw new Error('No frame of kind ' + kind)
      await new Promise<void>(done => { notify = done; setTimeout(done, 50) })
    }
  }
  async function hello(versions = [2, 2]): Promise<Record<string, unknown>> {
    write(encodeFrame(FrameKind.HELLO, 0, 0, encodeControl({ versions, generation: 9, maxFrameBytes: 16 * 1024 * 1024, app: 'test' })))
    return decodeControl((await next(FrameKind.HELLO)).body) as Record<string, unknown>
  }
  const request = (id: number, value: unknown, deadline = 0) => write(encodeFrame(FrameKind.REQUEST, id, deadline, encodeControl(value)))
  return { child, frames, output, exit, write, next, hello, request }
}
const body = (frame: Frame) => decodeControl(frame.body) as Record<string, unknown>
/** A header with any field, valid or not. */
function header(kind: number, length: number, id = 1, arg = 0, flags = 0, magic = [0x56, 0x0a]): Uint8Array {
  const bytes = new Uint8Array(16 + length)
  const view = new DataView(bytes.buffer)
  bytes.set(magic)
  bytes[2] = kind
  bytes[3] = flags
  view.setUint32(4, length, true)
  view.setUint32(8, id, true)
  view.setUint32(12, arg, true)
  return bytes
}
const requestFrame = (id: number, value: unknown) => encodeFrame(FrameKind.REQUEST, id, 0, encodeControl(value))

describe('real .NET sidecar over protocol v2', () => {
  it.each(['sqlserver', 'bigquery'] as const)('checks %s CTE preview offsets, bounded SQL and disconnected proof over the wire', async providerId => {
    const connection = sharedBackend(), documentId = crypto.randomUUID()
    const bq = providerId === 'bigquery'
    const alias = bq ? '`chosen`' : '[chosen]'
    const first = "base_cte AS (\r\n SELECT '🍐' AS fruit\r\n)"
    const chosen = alias + ' AS (SELECT (SELECT fruit FROM base_cte) AS fruit)'
    const clause = 'WITH ' + first + ', unused AS (SELECT 999 AS x), ' + chosen
    const text = (bq ? 'INSERT INTO changes ' : '') + clause + (bq ? ' ' : ' INSERT INTO changes ') + 'SELECT * FROM ' + alias
    const params: BackendMethods['language.queryHints']['params'] = {
      documentId, requestId: crypto.randomUUID(), context: { providerId }, version: 1, text, families: ['ctePreview']
    }
    try {
      const result = await call(connection, 'language.queryHints', params)
      expect(validateResult('language.queryHints', result, params)).toEqual(result)
      expect(result.ctePreviews?.map(anchor => anchor.name)).toEqual(['base_cte', 'unused', 'chosen'])
      const preview = buildCtePreview(providerId, text, result.ctePreviews![2], 37)!
      expect(preview.verifiedDependencies).toBe(false)
      expect(preview.sql).toBe('WITH\n' + first + ',\n' + chosen + '\n' +
        (bq ? 'SELECT * FROM `chosen` LIMIT 37;' : 'SELECT TOP (37) * FROM [chosen];'))
      const safety = { dialect: providerId, sql: preview.sql }
      const answer = await call(connection, 'language.classifySafety', safety)
      expect(validateResult('language.classifySafety', answer, safety)).toEqual(answer)
      expect(answer.verifiedCteRead).toBeUndefined()
      await expect(call(connection, 'language.classifySafety', { ...safety, ctePreviewRows: 37 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    } finally {
      expect(await call(connection, 'language.close', { documentId })).toEqual({ closed: true })
    }
  })

  it.each(['sqlserver', 'bigquery'] as const)('proves %s conversion direction and length evidence with other families hidden', async providerId => {
    const connection = sharedBackend(), documentId = crypto.randomUUID()
    let version = 0
    const run = async (text: string, families: ('narrowing' | 'implicitConversion')[]) => {
      const request = { documentId, requestId: crypto.randomUUID(), version: ++version, context: { providerId }, text, families }
      expect(validateRequest('language.queryHints', request)).toEqual(request)
      const response = await call(connection, 'language.queryHints', request)
      expect(validateResult('language.queryHints', response, request)).toEqual(response)
      return response.items.filter(item => item.kind === 'conversion').map(({ span, conversion }) =>
        ({ operand: text.slice(span.start, span.end), ...conversion }))
    }
    try {
      if (providerId === 'bigquery') {
        const write = "CREATE TEMP TABLE t(code STRING(3), bin BYTES(6)); INSERT t(code, bin) VALUES ('😃abc', b'abc')"
        expect(await run(write, ['narrowing'])).toMatchObject([
          { operand: "'😃abc'", context: 'write', certainLoss: true, literalLength: 4, to: { capacity: { size: 3, unit: 'characters' } } },
          { operand: "b'abc'", context: 'write', literalLength: 3, to: { capacity: { size: 6, unit: 'bytes' } } }
        ])
        expect(await run('SELECT 1 n UNION ALL BY NAME SELECT 2.0 n', ['implicitConversion'])).toMatchObject([
          { operand: '1', context: 'set', integerFits: true, from: { base: 'INT64' }, to: { base: 'FLOAT64' } }
        ])
      } else {
        expect(await run('SELECT CAST(5 AS tinyint)', ['narrowing'])).toMatchObject([{ operand: '5', integerFits: true }])
        const cast = "SELECT CAST(N'𝄞xyz' AS nvarchar(3))"
        expect(await run(cast, ['narrowing'])).toMatchObject([
          { operand: "N'𝄞xyz'", explicit: true, certainLoss: true, from: { capacity: { size: 5, unit: 'utf16' } } }
        ])
        expect(await run(cast, ['implicitConversion'])).toEqual([])
        expect(await run('DECLARE @s smallint, @i int; SELECT @i WHERE @s = @i', ['implicitConversion'])).toMatchObject([
          { operand: '@s', context: 'predicate', from: { base: 'smallint' }, to: { base: 'int' } }
        ])
      }
      expect(await run('INSERT T (a) SELECT * FROM S', ['narrowing', 'implicitConversion'])).toEqual([])
    } finally {
      expect(await call(connection, 'language.close', { documentId })).toEqual({ closed: true })
    }
  })
  it('validates GoogleSQL nested types, coercion spans and independent mapping types from the real binder', async () => {
    type Request = BackendMethods['language.queryHints']['params']
    const connection = sharedBackend(), documentId = crypto.randomUUID()
    let version = 0
    const run = async (text: string, families: Request['families']) => {
      const request: Request = {
        documentId, requestId: crypto.randomUUID(), version: ++version, context: { providerId: 'bigquery' }, text, families
      }
      expect(validateRequest('language.queryHints', request)).toEqual(request)
      const response = await call(connection, 'language.queryHints', request)
      expect(validateResult('language.queryHints', response, request)).toEqual(response)
      return response.items
    }
    try {
      const math = 'SELECT /* 😀 */ 1 + CAST(2 AS FLOAT64)'
      const arithmetic = await run(math, ['implicitConversion'])
      expect(arithmetic[1]).not.toHaveProperty('type')
      expect(arithmetic[2]).toMatchObject({ kind: 'conversion', span: { start: math.indexOf('1'), end: math.indexOf('1') + 1 },
        conversion: { from: { base: 'INT64' }, to: { base: 'FLOAT64' }, context: 'expression', explicit: false } })
      const fields = await run('SELECT item.x, idx, [item] FROM UNNEST([STRUCT(7 AS x)]) AS item WITH OFFSET AS idx', ['outputType', 'nullability'])
      expect(fields.slice(1)).toMatchObject([
        { name: { value: 'x' }, type: { value: { base: 'INT64' } }, nullable: { value: false } },
        { name: { value: 'idx' }, type: { value: { base: 'INT64' } } },
        { type: { value: { base: 'ARRAY<STRUCT<INT64>>' } } }
      ])
      const named = await run("SELECT 1 id, 'x' label UNION ALL BY NAME SELECT 'y' label, 2.0 id", ['setMapping'])
      expect(named[2]).toMatchObject({ type: { value: { base: 'INT64' } }, setType: { value: { base: 'FLOAT64' } } })
      const target = await run("CREATE TEMP TABLE t(code STRING(3)); INSERT t(code) VALUES ('four')", ['insertTarget'])
      expect(target.find(item => item.kind === 'target')).toMatchObject({ type: { value: {
        base: 'STRING', capacity: { size: 3, unit: 'characters' }
      } } })
      const unknown = await run('SELECT amount FROM UNNEST(@rows) AS rowData', ['outputType'])
      expect(unknown[1]).not.toHaveProperty('type')
    } finally {
      expect(await call(connection, 'language.close', { documentId })).toEqual({ closed: true })
    }
  })
  it('matches SQL Server inline row names and wildcard spans from the real binder to the editor', async () => {
    const connection = sharedBackend(), documentId = crypto.randomUUID()
    const text = "SELECT d.n, v.label, v.* FROM (SELECT 1 AS n) d\r\nCROSS JOIN (VALUES (1, N'A'), (2, N'Long')) AS v(id, label)"
    const request: BackendMethods['language.queryHints']['params'] = {
      documentId, requestId: crypto.randomUUID(), version: 1, context: { providerId: 'sqlserver' }, text,
      families: ['outputType', 'ordinal', 'nullability', 'starPreview', 'trace', 'lineage', 'implicitConversion']
    }
    try {
      const result = await call(connection, 'language.queryHints', request)
      expect(validateResult('language.queryHints', result, request)).toEqual(result)
      expect(result.items.find(item => item.kind === 'output' && item.span.start === text.indexOf('v.label')))
        .toMatchObject({ type: { value: { base: 'nvarchar', capacity: { size: 4 } } }, origin: ['v', 'label'] })
      const stars = await resolveHotStars(result, findStarsInQuery(text, 'sqlserver'), {}, text.length, 100, () => true)
      expect(stars.map(site => site.columns.map(column => column.sql))).toEqual([['v.id', 'v.label']])
    } finally {
      expect(await call(connection, 'language.close', { documentId })).toEqual({ closed: true })
    }
  })
  it('validates SQL Server expression, null extension and mapping evidence over the wire', async () => {
    const connection = sharedBackend(), documentId = crypto.randomUUID()
    let version = 0
    type Request = BackendMethods['language.queryHints']['params']
    const run = async (text: string, families: Request['families']) => {
      const request: Request = { documentId, requestId: crypto.randomUUID(), version: ++version, context: { providerId: 'sqlserver' }, text, families }
      const response = await call(connection, 'language.queryHints', request)
      expect(validateResult('language.queryHints', response, request)).toEqual(response)
      return response.items
    }
    try {
      const sql = 'SELECT (b.id), (SUM(a.id) OVER ()) FROM (SELECT 1 AS id) a LEFT JOIN (SELECT 2 AS id) b ON a.id=b.id'
      const join = await run(sql, ['outputType', 'nullability'])
      expect(join).toContainEqual(expect.objectContaining({ form: 'column', nullExtended: true,
        nullable: { value: true, evidence: 'inferred' } }))
      expect(join).toContainEqual(expect.objectContaining({ computation: 'window', type: { value: { base: 'int' }, evidence: 'inferred' } }))
      const set = await run('SELECT CAST(1 AS smallint) UNION ALL SELECT CAST(2 AS bigint)', ['setMapping'])
      expect(set).toContainEqual(expect.objectContaining({ setType: { value: { base: 'bigint' }, evidence: 'inferred' } }))
      expect(set.some(item => 'type' in item)).toBe(false)
      const values = await run('INSERT T (id) VALUES (CAST(NULL AS int))', ['nullability'])
      expect(values).toContainEqual(expect.objectContaining({ kind: 'output', nullable: { value: true, evidence: 'inferred' } }))
      expect(values.some(item => 'type' in item)).toBe(false)
    } finally {
      expect(await call(connection, 'language.close', { documentId })).toEqual({ closed: true })
    }
  })
  it.each(['sqlserver', 'bigquery'] as const)('validates %s argument roles and implicit destinations over the wire', async providerId => {
    type Query = BackendMethods['language.queryHints']['params']
    const connection = sharedBackend(), documentId = crypto.randomUUID()
    let version = 0
    const run = async (text: string, families: Query['families']) => {
      const request: Query = { documentId, requestId: crypto.randomUUID(), version: ++version, text, context: { providerId }, families }
      expect(validateRequest('language.queryHints', request)).toEqual(request)
      const result = await call(connection, 'language.queryHints', request)
      expect(validateResult('language.queryHints', result, request)).toEqual(result)
      return result
    }
    try {
      const google = providerId === 'bigquery'
      const sample = "SELECT /* 😀 */ " + (google ? "SUBSTR('hello', 2, 3)" : "SUBSTRING('hello', 2, 3)")
      const built = await run(sample, ['argument'])
      const roles = built.items.filter(item => item.kind === 'argument')
      expect(roles.map(item => item.argument.parameter)).toEqual(google ? ['value', 'position', 'length'] : ['expression', 'start', 'length'])
      expect(roles.map(item => sample.slice(item.span.start, item.span.end))).toEqual(["'hello'", '2', '3'])
      if (google) {
        const values = { SUBSTR: "'abc', 1, 2", REPEAT: "'abc', 2", STRPOS: "'abc', 'a'", REPLACE: "'abc', 'a', 'z'" }
        for (const [fn, args] of Object.entries(values)) {
          const signatures = googleSqlFunctions.find(f => f.name === fn)!.signatures
          expect(signatures).toHaveLength(1)
          const parameters = signatures[0].parameters.map(p => p.replace(/[\[\]]/g, ''))
          const actual = await run('SELECT ' + fn + '(' + args + ')', ['argument'])
          expect(actual.items.flatMap(i => i.kind === 'argument' ? [i.argument.parameter] : [])).toEqual(parameters)
        }
      }
      const local = google
        ? "CREATE TEMP TABLE t (x INT64, y STRING); INSERT t VALUES (2,'abc')"
        : "DECLARE @t TABLE (x int, y varchar(8)); INSERT @t VALUES (2,'abc')"
      const write = await run(local, ['insertTarget'])
      expect(write.edges.map(edge => edge.kind)).toEqual(['assigns', 'assigns'])
      expect(write.items.filter(i => i.kind === 'target')).toMatchObject([
        { implicit: true, name: { evidence: 'syntax', value: 'x' } }, { implicit: true, name: { evidence: 'syntax', value: 'y' } }
      ])
      const unknown = await run('SELECT a.k FROM A a JOIN B b ON a.k=b.k', ['relationship', 'partialKey'])
      expect(unknown.items.some(i => i.kind === 'relationship' || i.kind === 'partialKey')).toBe(false)
    } finally {
      expect(await call(connection, 'language.close', { documentId })).toEqual({ closed: true })
    }
  })
  it.each(['sqlserver', 'bigquery'] as const)('checks %s scope, source and identifier metadata through the wire', async providerId => {
    const connection = sharedBackend(), documentId = crypto.randomUUID()
    let version = 0
    try {
      const run = async (text: string) => {
        const request: BackendMethods['language.queryHints']['params'] = {
          documentId, requestId: crypto.randomUUID(), version: ++version, context: { providerId },
          text, families: ['lineage', 'setMapping', 'trace', 'outputType']
        }
        const response = await call(connection, 'language.queryHints', request)
        expect(validateResult('language.queryHints', response, request)).toEqual(response)
        return response
      }
      const local = await run('WITH sales AS (SELECT o.Total AS amount FROM Orders AS o)\r\nSELECT sales.amount AS Revenue FROM sales')
      expect(local.items).toContainEqual(expect.objectContaining({ kind: 'scope', declaration: 'sales', declarationKind: 'cte' }))
      expect(local.edges.some(edge => edge.kind === 'contributes' && local.items.some(node => node.id === edge.from && node.kind === 'output'))).toBe(true)
      if (providerId === 'bigquery') {
        const script = "SET @@dataset_project_id = 'report-project';\r\nSET @@dataset_id = 'Sales';\r\n" +
          "WITH totals AS (SELECT 42 AS n) SELECT n FROM totals"
        const result = await run(script)
        expect(result.items).toContainEqual(expect.objectContaining({ kind: 'scope', declaration: 'totals' }))
        expect(result.items.find(item => item.kind === 'output' && item.span.start === script.lastIndexOf('n FROM')))
          .toMatchObject({ type: { value: { base: 'INT64' } } })
        const names = await run('SELECT 1 AS id, 2 AS amount UNION ALL BY NAME SELECT 3 AS amount, 4 AS id')
        expect(names.edges.filter(edge => edge.kind === 'branchByName')).toHaveLength(2)
      }
      const temp = await run(providerId === 'bigquery'
        ? 'CREATE TEMP TABLE t (id INT64); SELECT id FROM t' : 'CREATE TABLE #t (id INT); SELECT id FROM #t')
      expect(temp.items).toContainEqual(expect.objectContaining({ kind: 'scope', declarationKind: 'temp' }))
    } finally {
      expect(await call(connection, 'language.close', { documentId })).toEqual({ closed: true })
    }
  })
  it.each(['sqlserver', 'bigquery'] as const)('checks %s positional edges and every VALUES row over the wire', async providerId => {
    const connection = sharedBackend(), documentId = crypto.randomUUID()
    let version = 0
    try {
      for (const [input, expected] of [
        ['VALUES (1, 2), (3, 4)', ['assigns', 'assigns', 'assigns', 'assigns']],
        ['SELECT 1 AS x, 2 AS y UNION ALL SELECT 3 AS y, 4 AS x', ['assigns', 'assigns', 'branch', 'branch']],
        ['VALUES (1, 2), (3)', []]
      ] as const) {
        const request: BackendMethods['language.queryHints']['params'] = {
          documentId, requestId: crypto.randomUUID(), version: ++version, context: { providerId },
          text: 'INSERT INTO T (a, b)\r\n' + input, families: ['insertTarget', 'setMapping', 'trace']
        }
        const response = await call(connection, 'language.queryHints', request)
        expect(validateResult('language.queryHints', response, request)).toEqual(response)
        expect(response.edges.map(edge => edge.kind).filter(kind => kind !== 'contributes').sort()).toEqual(expected)
        if (input.startsWith('VALUES') && expected.length) {
          expect(response.items.flatMap(item => item.kind === 'scope' && item.valuesRow ? [item.valuesRow] : [])).toEqual([1, 2])
        }
      }
    } finally {
      expect(await call(connection, 'language.close', { documentId })).toEqual({ closed: true })
    }
  })
  it('shows Smart CTE and output hints after SET STATISTICS TIME, IO', async () => {
    const connection = sharedBackend(), documentId = crypto.randomUUID()
    const text = 'set statistics time,io on;\r\nWITH prices AS (SELECT 5 AS price)\r\nSELECT price FROM prices;'
    const request: BackendMethods['language.queryHints']['params'] = {
      documentId, requestId: crypto.randomUUID(), context: { providerId: 'sqlserver' }, version: 1, text,
      families: ['outputType', 'cteColumns', 'cteReferences', 'cteSchema']
    }
    try {
      const facts = await call(connection, 'language.queryHints', request)
      expect(validateResult('language.queryHints', facts, request)).toEqual(facts)
      const context = { text, caret: text.indexOf('5'), settings: activeHintSettings.defaults, selections: [], view: { provider: facts.provider } }
      expect(inspectionLabels(facts, context)).toContainEqual(expect.objectContaining({ id: 'cteColumns', anchor: text.indexOf('prices') }))
      expect(projectionLabels(facts, context)).toContainEqual(expect.objectContaining({ id: 'outputType', label: 'int' }))
    } finally {
      await call(connection, 'language.close', { documentId })
    }
  })
  it.each(['sqlserver', 'bigquery'] as const)('binds disconnected %s projections and validates exact offsets through the real query hint wire', async providerId => {
    const connection = sharedBackend(), documentId = crypto.randomUUID()
    let version = 0
    try {
      const fixtures = projections.filter(sample => sample.provider === providerId)
      expect(fixtures.length).toBeGreaterThanOrEqual(4)
      for (const { id, text, outputs } of fixtures) {
        const request: BackendMethods['language.queryHints']['params'] = {
          documentId, requestId: crypto.randomUUID(), context: { providerId },
          families: ['outputType', 'nullability'], version: ++version, text
        }
        expect(validateRequest('language.queryHints', request)).toEqual(request)
        const response = await call(connection, 'language.queryHints', request)
        expect(validateResult('language.queryHints', response, request), id).toEqual(response)
        expect(response.items.flatMap(item => {
          if (item.kind !== 'output' && item.kind !== 'star') return []
          const type = 'type' in item && item.type && 'value' in item.type ? item.type.value : undefined
          return [{
            expression: text.slice(item.span.start, item.span.end),
            name: 'name' in item && item.name && 'value' in item.name ? item.name.value : null,
            type: type?.base ?? null,
            ...type?.capacity ? { capacity: type.capacity } : {},
            nullable: 'nullable' in item && item.nullable && 'value' in item.nullable ? item.nullable.value : null,
            ordinal: 'ordinal' in item ? item.ordinal ?? null : null
          }]
        }), id).toEqual(outputs)
      }
    } finally {
      expect(await call(connection, 'language.close', { documentId })).toEqual({ closed: true })
    }
  })
  it.each(['sqlserver', 'bigquery'] as const)('recovers a later %s statement after the fact budget is exhausted', async providerId => {
    const connection = sharedBackend(), documentId = crypto.randomUUID()
    const prefix = ('SELECT ' + Array.from({ length: 24 }, (_, i) => '1 AS n' + i).join(', ') + ';\r\n').repeat(90)
    const text = prefix + 'SELECT 9 AS late_value'
    const start = prefix.length + 7
    const analyse = async (focus?: { start: number, end: number }) => {
      const params: BackendMethods['language.queryHints']['params'] = {
        documentId, requestId: crypto.randomUUID(), context: { providerId }, version: 1,
        text, families: ['outputType'], ...focus && { focus }
      }
      const result = await call(connection, 'language.queryHints', params)
      expect(validateResult('language.queryHints', result, params)).toEqual(result)
      return result
    }
    try {
      const full = await analyse()
      expect(full.reasons).toContain('budget')
      expect(full.items.some(item => item.span.start >= prefix.length)).toBe(false)
      const later = await analyse({ start, end: start + 1 })
      expect(later.items.find(item => item.kind === 'output')).toMatchObject({
        span: { start }, name: { value: 'late_value' }, type: { value: { base: providerId === 'bigquery' ? 'INT64' : 'int' } }
      })
    } finally {
      expect(await call(connection, 'language.close', { documentId })).toEqual({ closed: true })
    }
  })

  it.each(['sqlserver', 'bigquery'] as const)('supports a focused %s projection with source-relative spans', async providerId => {
    const connection = sharedBackend(), documentId = crypto.randomUUID()
    const request: BackendMethods['language.queryHints']['params'] = {
      documentId, requestId: crypto.randomUUID(), context: { providerId }, families: ['outputType'],
      version: 1, text: 'SELECT 1', focus: { start: 7, end: 8 }
    }
    expect(validateRequest('language.queryHints', request)).toEqual(request)
    const response = await call(connection, 'language.queryHints', request)
    expect(validateResult('language.queryHints', response, request)).toMatchObject({
      version: 1, provider: providerId, isIncomplete: false, reasons: [], edges: [],
      items: [{ kind: 'scope', returnsRows: true }, { kind: 'output', span: request.focus,
        type: { value: { base: providerId === 'sqlserver' ? 'int' : 'INT64' } } }]
    })
    expect(await call(connection, 'language.close', { documentId })).toEqual({ closed: true })
  })
  it('reports in-process SQL language support and rejects unavailable providers over the real wire', async () => {
    const connection = backend()
    const status = languageStatusSchema.parse(await call(connection, 'language.status', {}))
    expect(status.providers).toEqual([{ id: 'sqlserver', configured: true, completion: true, hover: true, refresh: true, diagnostics: true }])
    const documentId = crypto.randomUUID(), request = { documentId, version: 1, text: 'SELECT @@ROW', context: { providerId: 'sqlserver' as const }, position: { line: 0, character: 12 } }
    expect(await call(connection, 'language.complete', request)).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ label: '@@ROWCOUNT' })]) })
    const diag = await call(connection, 'language.diagnostics', { documentId, version: 2, text: 'SELECT ( FROM dbo.T', context: { providerId: 'sqlserver' as const } })
    expect(diag).toMatchObject({ version: 2, items: expect.arrayContaining([expect.objectContaining({ severity: 1, source: 'sqlserver' })]) })
    await expect(call(connection, 'language.complete', { ...request, version: 3, context: { providerId: 'sqlserver' as const, connectionId: crypto.randomUUID() } })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    await expect(call(connection, 'language.hover', { ...request, version: 4, context: { providerId: 'postgresql' } })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    expect(await call(connection, 'language.close', { documentId })).toEqual({ closed: true })
    expect(await call(connection, 'system.health', {})).toMatchObject({ protocolVersion: 2 })
  })
  it('announces itself in HELLO with every method main may call', async () => {
    const hello = await sharedBackend().ready
    expect(hello).toMatchObject({ version: 2, generation: 1, maxFrameBytes: 4 * 1024 * 1024, sqlClientVersion: expect.stringMatching(/^\d+\./) })
    expect(hello.runtime).toMatch(/\.NET 11\./)
    expect(hello.methods).toEqual(expect.arrayContaining([...backendMethods]))
    expect(hello.resultBudget!.globalBytes).toBeGreaterThanOrEqual(256 * 1024 * 1024)
    expect(hello.resultBudget!.queryBytes).toBe(hello.resultBudget!.globalBytes / 2)
  })
  it('previews the effective provider string without exposing passwords', async () => {
    const value = await call(sharedBackend(), 'connections.preview', { server: 'localhost', database: '', authentication: 'sql', username: 'reader', password: 'super-secret', trustServerCertificate: true, encrypt: 'strict', advanced: { commandTimeout: 0, networkProtocol: 'tcp', applicationIntent: 'ReadOnly' } })
    expect(value.connectionString).toContain('tcp:localhost')
    expect(value.connectionString).toContain('ReadOnly')
    expect(value.connectionString).toContain('Encrypt=Strict')
    expect(value.connectionString).not.toContain('super-secret')
    expect(value.connectionString).toContain('Trust Server Certificate=False')
  })
  it('takes a connection environment label with the options, bounds it, and keeps it out of the connection string', async () => {
    const connection = sharedBackend(), options = { server: 'localhost', database: '', authentication: 'windows' as const, trustServerCertificate: false }
    const value = await call(connection, 'connections.preview', { ...options, environment: 'Production' })
    expect(value.connectionString).not.toContain('Production')
    await expect(call(connection, 'connections.preview', { ...options, environment: 'P'.repeat(33) })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
  })
  it('rejects invalid enclave and discovery settings before connecting', async () => {
    const connection = sharedBackend()
    await expect(call(connection, 'connections.preview', { server: 'localhost', database: '', authentication: 'windows', trustServerCertificate: false, advanced: { columnEncryption: false, secureEnclaves: true } })).rejects.toThrow('Secure enclaves require Always Encrypted')
    await expect(call(connection, 'connections.discover', { scope: 'bad' as 'local' })).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: 'Unsupported server discovery scope.' })
  })
  it('loads the runtime, SMO, and SqlClient without a SQL Server', async () => {
    const health = await call(sharedBackend(), 'system.health', {})
    expect(health.protocolVersion).toBe(2)
    expect(health.runtime).toMatch(/\.NET 11\./)
    expect(health.smoVersion).toMatch(/^\d+\./)
    expect(health.sqlClientVersion).toMatch(/^\d+\./)
    // The saved index's native e_sqlite3 (docs/object-search.md, Saved index), from a native call.
    expect(health.sqliteVersion).toMatch(/^3\.\d+\.\d+/)
  })
  it('correlates concurrent requests', async () => {
    const connection = sharedBackend()
    const responses = await Promise.all(Array.from({ length: 4 }, () => call(connection, 'system.health', {})))
    expect(responses.every(health => health.protocolVersion === 2)).toBe(true)
  })
  it('returns a connection error when no connection exists', async () => {
    await expect(call(sharedBackend(), 'databases.list', { connectionId: crypto.randomUUID() })).rejects.toMatchObject({ code: 'NOT_CONNECTED', message: 'Connect to a SQL Server first.' })
  })
  it('validates authentication without attempting a connection', async () => {
    await expect(call(sharedBackend(), 'connections.connect', { server: 'localhost', database: 'master', authentication: 'invalid' as 'sql', trustServerCertificate: false })).rejects.toThrow('Unsupported authentication mode.')
  })
  it('no longer offers the v1 catalog and table script methods that explorer.children and scripting.script replaced', async () => {
    const backend = raw()
    const hello = await backend.hello()
    const retired = ['tables.list', 'server.objects.list', 'tables.script']
    expect((hello.methods as string[]).filter(method => retired.includes(method))).toEqual([])
    backend.request(1, { method: 'tables.list', params: { connectionId: crypto.randomUUID(), database: 'master' } })
    backend.request(2, { method: 'server.objects.list', params: { connectionId: crypto.randomUUID(), kind: 'logins' } })
    backend.request(3, { method: 'tables.script', params: { connectionId: crypto.randomUUID(), database: 'master', schema: 'dbo', name: 'Orders' } })
    for (let index = 0; index < 3; index++) expect(body(await backend.next(FrameKind.RESPONSE))).toMatchObject({ error: { code: 'METHOD_NOT_FOUND' } })
  })
  it('reads a table\'s columns on the metadata lane, checking names before the connection', async () => {
    const connection = sharedBackend()
    const table = { connectionId: crypto.randomUUID(), database: 'master', schema: 'dbo' }
    await expect(call(connection, 'tables.columns', { ...table, name: 'x'.repeat(129) })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(call(connection, 'tables.columns', { ...table, name: 'Orders' })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    expect(deadlineFor('tables.columns', { ...table, name: 'Orders' })).toEqual({ deadlineMs: 45_000, backstopMs: 50_000 })
  })
  it('checks Object Explorer refs against the catalogue before the connection', async () => {
    const connection = sharedBackend()
    const base = { connectionId: crypto.randomUUID(), requestId: crypto.randomUUID() }
    const folder = { type: 'folder', owner: { kind: 'database', name: 'master' }, folder: 'tables' } as const
    // Shapes zod would also refuse reach the backend only through tests; it re-checks them on its own.
    for (const node of [{ type: 'folder', owner: { kind: 'server' }, folder: 'tables' }, { type: 'object', object: { kind: 'table', database: 'x', name: 'y' } }, { type: 'object', object: { kind: 'nope' } }])
      await expect(call(connection, 'explorer.children', { ...base, node } as never)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(call(connection, 'explorer.children', { ...base, node: folder, cursor: 'v1.tables.AQ' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(call(connection, 'explorer.children', { ...base, node: folder, extra: 1 } as never)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(call(connection, 'explorer.children', { ...base, node: folder })).rejects.toMatchObject({ code: 'NOT_CONNECTED', message: 'Connect to a SQL Server first.' })
    await expect(call(connection, 'explorer.children', { ...base, node: { type: 'object', object: { kind: 'server' } } })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    expect(deadlineFor('explorer.children', { ...base, node: folder })).toEqual({ deadlineMs: 45_000, backstopMs: 50_000 })
  })
  it('checks scripting requests against the catalogue before the connection', async () => {
    const connection = sharedBackend()
    const valid = { connectionId: crypto.randomUUID(), requestId: crypto.randomUUID(), targets: [{ kind: 'table', database: 'master', schema: 'dbo', name: 'Orders' }], verb: 'create', options: defaultScriptingOptions } as const
    // Requests zod would also refuse reach the backend only through tests; it re-checks them on its own.
    for (const patch of [
      { targets: [] }, { targets: [valid.targets[0], valid.targets[0]] }, { targets: [{ kind: 'table', database: 'master', name: 'Orders' }] }, { targets: [{ kind: 'certificate', database: 'master', name: 'c' }] },
      { targets: [{ kind: 'index', database: 'master', name: 'i', parent: { kind: 'tableType', schema: 'dbo', name: 't' } }] }, { verb: 'execute' }, { verb: 'truncate' },
      { options: { ...defaultScriptingOptions, targetServerVersion: '120' } }, { options: { ...defaultScriptingOptions, extra: true } }, { requestId: 'r1' }, { extra: 1 }
    ]) await expect(call(connection, 'scripting.script', { ...valid, ...patch } as never), JSON.stringify(patch)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    const { includeHeaders: _, ...missing } = defaultScriptingOptions
    await expect(call(connection, 'scripting.script', { ...valid, options: missing } as never)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(call(connection, 'scripting.script', valid)).rejects.toMatchObject({ code: 'NOT_CONNECTED', message: 'Connect to a SQL Server first.' })
    await expect(call(connection, 'scripting.script', { ...valid, targets: [{ kind: 'login', name: 'sa' }] })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    expect(deadlineFor('scripting.script', valid)).toEqual({ deadlineMs: 60_000, backstopMs: 65_000 })
  })
  it('offers the object actions in HELLO and checks them before the connection', async () => {
    const hello = await raw().hello()
    expect(hello.methods).toEqual(expect.arrayContaining(['actions.describe', 'actions.script', 'actions.execute']))
    const connection = sharedBackend()
    const ids = { connectionId: crypto.randomUUID(), requestId: crypto.randomUUID() }, target = { kind: 'table', database: 'master', schema: 'dbo', name: 'Orders' } as const
    for (const [method, params] of [
      ['actions.execute', { action: 'rename', ...ids, target, newName: 'Orders' }], ['actions.execute', { action: 'rename', ...ids, target, newName: 'a\u0000b' }],
      ['actions.execute', { action: 'delete', ...ids, target, closeConnections: true, deleteHistory: false }], ['actions.script', { action: 'delete', ...ids, target: { kind: 'login', name: '##MS_PolicyTsqlExecutionLogin##' }, closeConnections: false, deleteHistory: false }],
      // D4c: a login's Delete options on a table, and a login's Delete that would close connections.
      ['actions.execute', { action: 'delete', ...ids, target, closeConnections: false, deleteHistory: false, dropMappedUsers: true }],
      ['actions.execute', { action: 'delete', ...ids, target: { kind: 'login', name: 'AppUser' }, closeConnections: true, deleteHistory: false }],
      // A login's Delete without the identity of the login it read: nothing would bind its DROPs to that principal.
      ['actions.execute', { action: 'delete', ...ids, target: { kind: 'login', name: 'AppUser' }, closeConnections: false, deleteHistory: false, dropMappedUsers: true }],
      ['actions.describe', { ...ids, dialog: 'loginProperties', target: { kind: 'database', name: 'AppData' } }], ['actions.describe', { ...ids, dialog: 'databaseProperties', target }],
      ['actions.describe', { ...ids, dialog: 'deleteObject', target, extra: 1 }],
      // Database Properties: an unknown option, U+0000 in the owner, a table target, and changes on a rename.
      ['actions.execute', { action: 'properties', ...ids, target: { kind: 'database', name: 'AppData' }, closeConnections: false, changes: { options: { autoCloseX: 'true' } } }],
      ['actions.script', { action: 'properties', ...ids, target: { kind: 'database', name: 'AppData' }, closeConnections: false, changes: { owner: 'a\u0000b' } }],
      ['actions.execute', { action: 'properties', ...ids, target, closeConnections: false, changes: { options: { autoClose: 'true' } } }],
      ['actions.execute', { action: 'rename', ...ids, target, newName: 'Orders2', changes: { options: { autoClose: 'true' } } }],
      // The table designer: a table target, a target on createTable's describe, an unknown member, 1,025 columns, a 129-unit name, a new name, char(8001).
      ['actions.describe', { ...ids, dialog: 'tableDesigner', target }],
      ['actions.execute', { action: 'createTable', ...ids, target, design: { schema: 'dbo', name: 'T', columns: [{ name: 'a', type: { system: 'int' }, allowNulls: true }], primaryKey: [] } }],
      ['actions.execute', { action: 'createTable', ...ids, target: { kind: 'database', name: 'AppData' }, design: { schema: 'dbo', name: 'T', columns: [{ name: 'a', type: { system: 'int' }, allowNulls: true, default: '0' }], primaryKey: [] } }],
      ['actions.execute', { action: 'createTable', ...ids, target: { kind: 'database', name: 'AppData' }, design: { schema: 'dbo', name: 'T', columns: Array.from({ length: 1025 }, (_, index) => ({ name: 'c' + index, type: { system: 'int' }, allowNulls: true })), primaryKey: [] } }],
      ['actions.script', { action: 'createTable', ...ids, target: { kind: 'database', name: 'AppData' }, design: { schema: 'dbo', name: 'x'.repeat(129), columns: [{ name: 'a', type: { system: 'int' }, allowNulls: true }], primaryKey: [] } }],
      ['actions.script', { action: 'createTable', ...ids, target: { kind: 'database', name: 'AppData' }, newName: 'x', design: { schema: 'dbo', name: 'T', columns: [{ name: 'a', type: { system: 'int' }, allowNulls: true }], primaryKey: [] } }],
      ['actions.execute', { action: 'createTable', ...ids, target: { kind: 'database', name: 'AppData' }, design: { schema: 'dbo', name: 'T', columns: [{ name: 'a', type: { system: 'char', length: 8001 }, allowNulls: true }], primaryKey: [] } }],
      // The server file picker: a relative path, a wildcard, 261 units, a control character, All Files for a folder, a database target, no files, files elsewhere, an unknown member.
      ['actions.describe', { ...ids, dialog: 'serverFiles', target: { kind: 'server' }, files: { purpose: 'backup', path: 'Backups' } }],
      ['actions.describe', { ...ids, dialog: 'serverFiles', target: { kind: 'server' }, files: { purpose: 'backup', path: 'C:\\*.bak' } }],
      ['actions.describe', { ...ids, dialog: 'serverFiles', target: { kind: 'server' }, files: { purpose: 'backup', path: 'C:\\' + 'x'.repeat(258) } }],
      ['actions.describe', { ...ids, dialog: 'serverFiles', target: { kind: 'server' }, files: { purpose: 'backup', path: 'C:\\a\tb' } }],
      ['actions.describe', { ...ids, dialog: 'serverFiles', target: { kind: 'server' }, files: { purpose: 'folder', allFiles: true } }],
      ['actions.describe', { ...ids, dialog: 'serverFiles', target: { kind: 'database', name: 'master' }, files: { purpose: 'backup' } }],
      ['actions.describe', { ...ids, dialog: 'serverFiles', target: { kind: 'server' } }], ['actions.describe', { ...ids, dialog: 'deleteObject', target, files: { purpose: 'backup' } }],
      ['actions.describe', { ...ids, dialog: 'serverFiles', target: { kind: 'server' }, files: { purpose: 'backup', depth: 2 } }],
      // A temporary table's name, a seed before a line break (.NET's $ would match there), and names that differ only in trailing spaces.
      ['actions.execute', { action: 'createTable', ...ids, target: { kind: 'database', name: 'AppData' }, design: { schema: 'dbo', name: '##T', columns: [{ name: 'a', type: { system: 'int' }, allowNulls: true }], primaryKey: [] } }],
      ['actions.script', { action: 'createTable', ...ids, target: { kind: 'database', name: 'AppData' }, design: { schema: 'dbo', name: 'T', columns: [{ name: 'a', type: { system: 'int' }, allowNulls: false, identity: { seed: '12\n', increment: '1' } }], primaryKey: [] } }],
      ['actions.script', { action: 'createTable', ...ids, target: { kind: 'database', name: 'AppData' }, design: { schema: 'dbo', name: 'T', columns: [{ name: 'a', type: { system: 'int' }, allowNulls: true }, { name: 'a ', type: { system: 'int' }, allowNulls: true }], primaryKey: [] } }]
    ] as const) await expect(call(connection, method, params as never), JSON.stringify(params)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(call(connection, 'actions.describe', { ...ids, dialog: 'deleteObject', target })).rejects.toMatchObject({ code: 'NOT_CONNECTED', message: 'Connect to a SQL Server first.' })
    // Database Properties passes validation (master included) and then needs a connection.
    await expect(call(connection, 'actions.describe', { ...ids, requestId: crypto.randomUUID(), dialog: 'databaseProperties', target: { kind: 'database', name: 'master' } })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    await expect(call(connection, 'actions.script', { action: 'properties', ...ids, requestId: crypto.randomUUID(), target: { kind: 'database', name: 'master' }, closeConnections: false,
      changes: { options: { recoveryModel: 'FULL' }, scoped: { maxDopForSecondary: 'PRIMARY' }, owner: "q]'; --" } })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    await expect(call(connection, 'actions.execute', { action: 'delete', ...ids, requestId: crypto.randomUUID(), target, closeConnections: false, deleteHistory: false })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    // A login's Delete (sa's included: the preflight refuses it with the facts it reads) passes validation and then needs a connection.
    await expect(call(connection, 'actions.script', { action: 'delete', ...ids, requestId: crypto.randomUUID(), target: { kind: 'login', name: 'sa' }, closeConnections: false, deleteHistory: false,
      dropMappedUsers: true, loginIdentity: { sid: '01', created: '2026-01-02T03:04:05.000' } })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    await expect(call(connection, 'actions.execute', { action: 'delete', ...ids, requestId: crypto.randomUUID(), target: { kind: 'login', name: 'AppUser' }, closeConnections: false, deleteHistory: false,
      dropMappedUsers: true, loginIdentity: { sid: '01', created: '2026-01-02T03:04:05.000' } })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    await expect(call(connection, 'actions.script', { action: 'delete', ...ids, requestId: crypto.randomUUID(), target: { kind: 'login', name: 'AppUser' }, closeConnections: false, deleteHistory: false,
      dropMappedUsers: true })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    // A valid design on master passes validation and then needs a connection.
    await expect(call(connection, 'actions.execute', { action: 'createTable', ...ids, requestId: crypto.randomUUID(), target: { kind: 'database', name: 'master' },
      design: { schema: 'dbo', name: "q]'); --", columns: [{ name: 'Id', type: { system: 'decimal', precision: 38, scale: 0 }, allowNulls: false, identity: { seed: '-1', increment: '1' } }], primaryKey: [0] } })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    await expect(call(connection, 'actions.describe', { ...ids, requestId: crypto.randomUUID(), dialog: 'tableDesigner', target: { kind: 'database', name: 'tempdb' } })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    // A hostile share path passes validation verbatim and then needs a connection.
    await expect(call(connection, 'actions.describe', { ...ids, requestId: crypto.randomUUID(), dialog: 'serverFiles', target: { kind: 'server' }, files: { purpose: 'database', path: "\\\\files\\O'Brien ]] --\\", allFiles: true } }))
      .rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    expect(deadlineFor('actions.execute', { action: 'rename', ...ids, target, newName: 'x' })).toEqual({ deadlineMs: 0, backstopMs: 0 })
  })
  it('offers the Activity Monitor session actions in HELLO and checks them before the connection', async () => {
    const hello = await raw().hello()
    expect(hello.methods).toEqual(expect.arrayContaining(['activity.details', 'activity.kill']))
    const connection = sharedBackend()
    const ids = { connectionId: crypto.randomUUID(), requestId: crypto.randomUUID() }, loginTime = '2026-10-22T06:50:12.347'
    for (const params of [{ ...ids, sessionId: 0, loginTime }, { ...ids, sessionId: 32_768, loginTime }, { ...ids, sessionId: 69, loginTime: '2026-10-22 06:50:12' },
      { ...ids, sessionId: 69, loginTime: '2026-10-22T06:50:12Z' }, { ...ids, sessionId: 69, loginTime, text: 'plan' }, { ...ids, sessionId: 69, loginTime, text: 'batch', locks: true },
      { ...ids, requestId: 'x', sessionId: 69, loginTime }, { ...ids, sessionId: 69, loginTime, extra: 1 }]) {
      await expect(call(connection, 'activity.details', params as never), JSON.stringify(params)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    }
    const session = { sessionId: 69, loginTime, hostProcessId: null }
    for (const sessions of [[], Array.from({ length: 65 }, (_, index) => ({ ...session, sessionId: index + 1 })), [session, session], [{ ...session, loginTime: 'now' }], [{ ...session, extra: 1 }]]) {
      await expect(call(connection, 'activity.kill', { connectionId: ids.connectionId, sessions } as never), JSON.stringify(sessions).slice(0, 80)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    }
    await expect(call(connection, 'activity.details', { ...ids, sessionId: 69, loginTime, locks: true })).rejects.toMatchObject({ code: 'NOT_CONNECTED', message: 'Connect to a SQL Server first.' })
    await expect(call(connection, 'activity.kill', { connectionId: ids.connectionId, sessions: [session] })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
  })
  it('handles cancellation of a completed or unknown query', async () => {
    await expect(call(sharedBackend(), 'query.cancel', { queryId: crypto.randomUUID() })).resolves.toEqual({ cancelled: false })
  })
  it('closes an unused tab session and validates its ID', async () => {
    const connection = sharedBackend()
    await expect(call(connection, 'query.session.close', { sessionId: crypto.randomUUID() })).resolves.toEqual({ closed: false })
    await expect(call(connection, 'query.session.close', { sessionId: 'invalid' })).rejects.toThrow('A valid session ID is required.')
  })
  it('answers an unknown session\'s transaction state as an error value, at once', async () => {
    const connection = sharedBackend()
    await expect(call(connection, 'query.session.state', { sessionId: crypto.randomUUID() })).rejects.toMatchObject({ code: 'SESSION_CLOSED', message: 'This query has no open SQL session.' })
    await expect(call(connection, 'query.session.state', { sessionId: 'invalid' })).rejects.toThrow('A valid session ID is required.')
  })
  it('rejects malformed GO with the selected source line before connection lookup', async () => {
    await expect(call(sharedBackend(), 'query.execute', { connectionId: crypto.randomUUID(), sessionId: crypto.randomUUID(), database: 'master', sql: 'SELECT 1;\nGO 0', startLine: 20, queryId: crypto.randomUUID(), maxRows: 1000, timeoutSeconds: 30 })).rejects.toThrow('Line 21:')
  })
  it('accepts stopOnError as a known member of query.execute', async () => {
    const query = { connectionId: crypto.randomUUID(), sessionId: crypto.randomUUID(), database: 'master', sql: 'SELECT 1', queryId: crypto.randomUUID(), maxRows: 1000, timeoutSeconds: 30 }
    await expect(call(sharedBackend(), 'query.execute', { ...query, stopOnError: true })).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    await expect(call(sharedBackend(), 'query.execute', { ...query, stopOnError: 'yes' } as never)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
  })
  it('rejects an invalid query before it reaches SQL Server', async () => {
    await expect(call(sharedBackend(), 'query.execute', { connectionId: crypto.randomUUID(), sessionId: crypto.randomUUID(), database: 'master', sql: 'SELECT 1', queryId: crypto.randomUUID(), maxRows: -1, timeoutSeconds: 30 })).rejects.toThrow('Query text, ID, session, timeout, or row limit is invalid.')
  })
  it('rejects unknown parameters as INVALID_PARAMS without failing the process', async () => {
    const connection = sharedBackend()
    await expect(call(connection, 'query.cancel', { queryId: crypto.randomUUID(), extra: 1 } as never)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(call(connection, 'system.health', {})).resolves.toMatchObject({ protocolVersion: 2 })
  })
  it('names the row and field of a refused SSIS Studio save in the error details', async () => {
    const parameters = ['1', 'not a number'].map((value, index) => ({ name: `P${index}`, dataType: 9, sensitive: false, required: false, value, clearSecret: false, description: '' }))
    await expect(call(sharedBackend(), 'ssisStudio.saveProjectParams', { solutionSessionId: 's', rootPath: 'none', projectPath: 'a.dtproj', projectKey: 'k', parameters }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS', details: { row: 2, field: 'value' } })
  })
  it('answers PING with PONG', async () => {
    const connection = new BackendConnection({ command: 'dotnet', args: [dll], cwd: process.cwd(), packaged: false }, 1, { limits: { pingMs: 50 } })
    connections.push(connection)
    await connection.ready
    await new Promise(done => setTimeout(done, 500))
    expect(connection.silentMs).toBeLessThan(400)
  })
})

describe('real .NET sidecar frame handling', () => {
  it('answers a 5 MiB REQUEST with TOO_LARGE for its id, and the next request succeeds', async () => {
    const backend = raw()
    await backend.hello()
    backend.write(requestFrame(7, { method: 'system.health', params: { padding: 'x'.repeat(5 * 1024 * 1024) } }))
    backend.request(8, { method: 'system.health', params: {} })
    const tooLarge = await backend.next(FrameKind.RESPONSE)
    expect(tooLarge.id).toBe(7)
    expect(body(tooLarge)).toEqual({ error: { code: 'TOO_LARGE', message: expect.stringContaining('too large') } })
    const next = await backend.next(FrameKind.RESPONSE)
    expect(next.id).toBe(8)
    expect(body(next)).toMatchObject({ result: { protocolVersion: 2 } })
  })
  it('exits 65 with PROTOCOL_UNSUPPORTED when no protocol version is shared', async () => {
    const backend = raw()
    backend.write(encodeFrame(FrameKind.HELLO, 0, 0, encodeControl({ versions: [3, 4], generation: 1, maxFrameBytes: 16 * 1024 * 1024 })))
    expect(body(await backend.next(FrameKind.GOAWAY))).toMatchObject({ code: 'PROTOCOL_UNSUPPORTED', versions: [2, 2] })
    expect(await backend.exit).toBe(65)
  })
  it('sends GOAWAY PROTOCOL_ERROR and exits 64 for each malformed frame from main', async () => {
    const tooLongMethod = 'm'.repeat(65)
    const cases: { name: string; bytes: Uint8Array; beforeHello?: true }[] = [
      { name: 'bad first magic byte', bytes: header(FrameKind.PING, 0, 0, 1, 0, [0x57, 0x0a]) },
      { name: 'bad second magic byte', bytes: header(FrameKind.PING, 0, 0, 1, 0, [0x56, 0x0d]) },
      { name: 'kind 0', bytes: header(0, 0) },
      { name: 'kind 11', bytes: header(11, 0) },
      { name: 'RESPONSE from main', bytes: header(FrameKind.RESPONSE, 1) },
      { name: 'EVENT from main', bytes: header(FrameKind.EVENT, 1) },
      { name: 'DATA from main', bytes: header(FrameKind.DATA, 1) },
      { name: 'PONG from main', bytes: header(FrameKind.PONG, 0, 0) },
      { name: 'GOAWAY from main', bytes: header(FrameKind.GOAWAY, 1, 0) },
      { name: 'nonzero flags', bytes: header(FrameKind.PING, 0, 0, 1, 1) },
      { name: 'empty REQUEST', bytes: header(FrameKind.REQUEST, 0) },
      { name: 'CANCEL with a body', bytes: header(FrameKind.CANCEL, 1, 1, 1) },
      { name: 'second HELLO', bytes: encodeFrame(FrameKind.HELLO, 0, 0, encodeControl({ versions: [2, 2], generation: 1 })) },
      { name: 'envelope that is not a map', bytes: requestFrame(1, ['system.health', {}]) },
      { name: 'envelope with an unknown key', bytes: requestFrame(1, { method: 'system.health', params: {}, extra: 1 }) },
      { name: 'envelope without params', bytes: requestFrame(1, { method: 'system.health' }) },
      { name: 'request id 0', bytes: requestFrame(0, { method: 'system.health', params: {} }) },
      { name: 'method name over 64 bytes', bytes: requestFrame(1, { method: tooLongMethod, params: {} }) },
      { name: 'CREDIT of 0 bytes', bytes: encodeFrame(FrameKind.CREDIT, 1, 0) },
      { name: 'CANCEL reason 9', bytes: encodeFrame(FrameKind.CANCEL, 1, 9) },
      { name: 'REQUEST before HELLO', bytes: requestFrame(1, { method: 'system.health', params: {} }), beforeHello: true },
      { name: 'undecodable HELLO', bytes: encodeFrame(FrameKind.HELLO, 0, 0, Uint8Array.of(0xc1)), beforeHello: true }
    ]
    const failures: string[] = []
    async function run(item: typeof cases[number]): Promise<void> {
      const backend = raw()
      if (!item.beforeHello) await backend.hello()
      const started = Date.now()
      backend.write(item.bytes)
      try {
        const goAway = body(await backend.next(FrameKind.GOAWAY))
        const code = await backend.exit
        // Before HELLO the measured time includes the runtime's own startup.
        const limit = item.beforeHello ? 10_000 : 2000
        if (goAway.code !== 'PROTOCOL_ERROR' || code !== 64 || Date.now() - started > limit) failures.push(`${item.name}: ${String(goAway.code)}, exit ${code}, ${Date.now() - started} ms`)
      } catch (error) { failures.push(`${item.name}: ${error instanceof Error ? error.message : 'failed'}`) }
    }
    for (let index = 0; index < cases.length; index += 4) await Promise.all(cases.slice(index, index + 4).map(run))
    expect(failures).toEqual([])
  }, 120_000)
  it('answers 2,000 random requests with errors and stays up', async () => {
    const seed = fuzzSeed()
    const random = mulberry32(seed)
    const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]
    const value = (depth: number): unknown => {
      const choice = Math.floor(random() * (depth > 2 ? 5 : 7))
      if (choice === 0) return null
      if (choice === 1) return random() < 0.5
      if (choice === 2) return Math.floor(random() * 2 ** 40) - 2 ** 39
      if (choice === 3) return random() * 1e6
      if (choice === 4) return 'v'.repeat(Math.floor(random() * 40))
      if (choice === 5) return Array.from({ length: Math.floor(random() * 4) }, () => value(depth + 1))
      return Object.fromEntries(Array.from({ length: Math.floor(random() * 4) }, (_, index) => ['k' + index, value(depth + 1)]))
    }
    // Every params map has a member no record declares, so nothing reaches a server or the network.
    const methods = [...backendMethods.filter(method => method !== 'system.health'), 'unknown.method', 'debug.results.synthesize', 'system.health.extra']
    const backend = raw()
    await backend.hello()
    const total = 2000
    const chunks: Uint8Array[] = []
    for (let id = 1; id <= total; id++) chunks.push(requestFrame(id, { method: pick(methods), params: { ['unexpected' + Math.floor(random() * 1000)]: value(0), ...(random() < 0.5 ? { connectionId: value(0) } : {}) } }))
    backend.write(Buffer.concat(chunks))
    const seen = new Map<number, number>()
    while (seen.size < total) {
      const frame = await backend.next(FrameKind.RESPONSE, 60_000)
      seen.set(frame.id, (seen.get(frame.id) ?? 0) + 1)
      expect(body(frame), `seed ${seed}, id ${frame.id}`).toHaveProperty('error')
    }
    expect([...seen.values()].every(count => count === 1)).toBe(true)
    backend.request(total + 1, { method: 'system.health', params: {} })
    expect(body(await backend.next(FrameKind.RESPONSE))).toMatchObject({ result: { protocolVersion: 2 } })
  }, 120_000)
  it('writes nothing but frames to stdout and exits 0 when stdin ends', async () => {
    const backend = raw()
    await backend.hello()
    backend.request(1, { method: 'system.health', params: {} })
    backend.request(2, { method: 'unknown.method', params: {} })
    backend.request(3, { method: 'databases.list', params: { connectionId: crypto.randomUUID() } })
    backend.write(encodeFrame(FrameKind.PING, 0, 42))
    for (let index = 0; index < 3; index++) await backend.next(FrameKind.RESPONSE)
    expect((await backend.next(FrameKind.PONG)).arg).toBe(42)
    backend.child.stdin.end()
    expect(await backend.exit).toBe(0)
    const parser = new FrameParser({ maxBody: 16 * 1024 * 1024, direction: 'toMain' })
    const kinds = backend.output.flatMap(chunk => parser.push(chunk)).map(frame => frame.kind)
    expect(() => parser.end()).not.toThrow()
    expect(kinds.filter(kind => kind === FrameKind.RESPONSE)).toHaveLength(3)
    expect(kinds[0]).toBe(FrameKind.HELLO)
  })
  it('keeps running when main stops reading stdout, and exits 0 only when stdin ends', async () => {
    // .NET's console stdout swallows broken-pipe errors, so stdin EOF is the backend's only signal that main is gone.
    const backend = raw()
    await backend.hello()
    backend.child.stdout.destroy()
    for (let index = 0; index < 10; index++) {
      backend.write(encodeFrame(FrameKind.PING, 0, index))
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    expect(backend.child.exitCode).toBeNull()
    backend.child.stdin.end()
    expect(await backend.exit).toBe(0)
  })
  it('surfaces backend error codes on BackendError', async () => {
    const error = await call(sharedBackend(), 'tables.columns', { connectionId: crypto.randomUUID(), database: 'master', schema: 'dbo', name: 'Orders' }).catch(value => value)
    expect(error).toBeInstanceOf(BackendError)
    expect(error).toMatchObject({ code: 'NOT_CONNECTED' })
  })
})

describe('real .NET sidecar results (test hooks)', () => {
  // A fixed budget also turns off the memory-load check, which otherwise truncates results whenever the machine is busy.
  const hooks = { VARIA_BACKEND_TEST_HOOKS: '1', VARIA_RESULT_BUDGET_BYTES: String(1024 * 1024 * 1024) }
  const w1 = ['text', 'text', 'text', 'text', 'text', 'text', 'text', 'text'].map(wire => ({ wire: wire as 'text' }))
  /** Reads a result as the worker would: credit back after each page, checking the backend never runs ahead of it. */
  async function readAll(connection: BackendConnection, resultId: number, credit: number) {
    const pages: { seq: number; firstRow: number; rows: number; first: string }[] = []
    let granted = credit, received = 0, worstOverdraft = 0
    const sent = connection.send('results.read', { resultId, firstRow: 0, maxRows: 65_536 }, { ...deadlineFor('results.read', { resultId, firstRow: 0, maxRows: 65_536 }), credit, stream: {
      data: (seq, body) => {
        received += body.byteLength
        worstOverdraft = Math.max(worstOverdraft, received - granted - body.byteLength)
        const view = decodePage(body, w1)
        pages.push({ seq, firstRow: view.firstRow, rows: view.rowCount, first: cellText(view, 0, 0).text })
        granted += body.byteLength
        connection.credit(sent.id, body.byteLength)
      }
    } })
    const result = await sent.done
    return { pages, result, worstOverdraft }
  }

  it('stores synthetic rows and streams their pages in order, within credit', async () => {
    const connection = backend(hooks)
    expect((await connection.ready).methods).toContain('debug.results.synthesize')
    const stored = await call(connection, 'debug.results.synthesize', { shape: 'W1', rows: 20_000 }) as ResultDescriptor
    expect(stored).toMatchObject({ resultId: 1, rowsRead: 20_000, rowsStored: 20_000, rowsAvailable: 20_000, state: 'complete', kind: 'rows', incomplete: false })
    expect(stored.truncated).toBeUndefined()
    const { pages, result, worstOverdraft } = await readAll(connection, stored.resultId, 64 * 1024)
    expect(pages.map(page => page.seq)).toEqual(pages.map((_, index) => index + 1))
    expect(pages.every((page, index) => page.firstRow === (index === 0 ? 0 : pages[index - 1].firstRow + pages[index - 1].rows) && page.first === String(page.firstRow))).toBe(true)
    expect(pages.reduce((sum, page) => sum + page.rows, 0)).toBe(20_000)
    expect(worstOverdraft).toBeLessThanOrEqual(0)
    expect(result).toEqual({ nextRow: 20_000, rowsAvailable: 20_000, complete: true, pages: pages.length, rows: 20_000 })
    expect(await call(connection, 'results.close', { resultIds: [stored.resultId] })).toEqual({ closed: 1, usedBytes: 0 })
    await expect(call(connection, 'results.read', { resultId: stored.resultId, firstRow: 0, maxRows: 10 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    const released = connection.send('results.read', { resultId: stored.resultId, firstRow: 0, maxRows: 10 }, { deadlineMs: 60_000, credit: 65_536, stream: { data: () => {} } })
    await expect(released.done).rejects.toMatchObject({ code: 'RESULT_RELEASED' })
  }, 60_000)

  it('cancels a stream that is waiting for credit', async () => {
    const connection = backend(hooks)
    const stored = await call(connection, 'debug.results.synthesize', { shape: 'B1', rows: 2000 }) as ResultDescriptor
    let pages = 0
    const sent = connection.send('results.read', { resultId: stored.resultId, firstRow: 0, maxRows: 2000 }, { deadlineMs: 60_000, credit: 64 * 1024, stream: { data: () => { pages++ } } })
    await new Promise(resolve => setTimeout(resolve, 300))
    connection.cancel(sent.id, 1)
    await expect(sent.done).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(pages).toBe(1)
    await expect(call(connection, 'system.health', {})).resolves.toMatchObject({ protocolVersion: 2 })
  }, 60_000)

  it('sizes its result budget by the limit main gives it (VARIA_RESULT_MEMORY_MIB), and automatically without one', async () => {
    const MiB = 1024 * 1024
    // A limit under the least a budget is, which every machine has room for, is that least; a query has half.
    expect((await backend({ VARIA_RESULT_MEMORY_MIB: '300' }).ready).resultBudget).toEqual({ globalBytes: 300 * MiB, queryBytes: 150 * MiB })
    expect((await backend({ VARIA_RESULT_MEMORY_MIB: '64' }).ready).resultBudget).toEqual({ globalBytes: 256 * MiB, queryBytes: 128 * MiB })
    // Automatic: a quarter of the memory, between 256 MiB and 16 GiB. A value that is no number is ignored.
    const automatic = (await backend({ VARIA_RESULT_MEMORY_MIB: '' }).ready).resultBudget!
    expect(automatic.globalBytes).toBeGreaterThanOrEqual(256 * MiB)
    expect(automatic.globalBytes).toBeLessThanOrEqual(16 * 1024 * MiB)
    expect((await backend({ VARIA_RESULT_MEMORY_MIB: 'lots' }).ready).resultBudget).toEqual(automatic)
  }, 60_000)

  it('applies a result memory limit main sends while it runs (results.setMemoryLimit), and the status bar figure follows', async () => {
    const MiB = 1024 * 1024
    const globals: number[] = []
    const connection = new BackendConnection({ command: 'dotnet', args: [dll], cwd: process.cwd(), env: { ...process.env, VARIA_RESULT_MEMORY_MIB: '300' }, packaged: false }, 1, {
      onGlobalEvent: event => { if ((event as { type?: string }).type === 'results.memory') globals.push((event as { globalBytes: number }).globalBytes) }
    })
    connections.push(connection)
    expect((await connection.ready).resultBudget).toEqual({ globalBytes: 300 * MiB, queryBytes: 150 * MiB })
    // 1 GiB is under three quarters of any machine that runs these checks, so it is used as it is.
    await expect(call(connection, 'results.setMemoryLimit', { limitGiB: 1 })).resolves.toEqual({ applied: true, globalBytes: 1024 * MiB, queryBytes: 512 * MiB })
    expect(globals.at(-1)).toBe(1024 * MiB)
    const automatic = await call(connection, 'results.setMemoryLimit', { limitGiB: 0 })
    expect(automatic.globalBytes).toBeGreaterThanOrEqual(256 * MiB)
    expect(automatic.globalBytes).toBeLessThanOrEqual(16 * 1024 * MiB)
    expect(automatic.queryBytes).toBe(Math.floor(automatic.globalBytes / 2))
    await expect(call(connection, 'results.setMemoryLimit', { limitGiB: 1025 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
  }, 60_000)

  it('truncates at the result budget (VARIA_RESULT_BUDGET_BYTES) and frees it on close', async () => {
    const connection = backend({ ...hooks, VARIA_RESULT_BUDGET_BYTES: String(4 * 1024 * 1024) })
    expect((await connection.ready).resultBudget).toEqual({ globalBytes: 4 * 1024 * 1024, queryBytes: 2 * 1024 * 1024 })
    const results: ResultDescriptor[] = []
    for (let index = 0; index < 3; index++) results.push(await call(connection, 'debug.results.synthesize', { shape: 'W1', rows: 50_000 }) as ResultDescriptor)
    expect(results.map(result => result.truncated)).toEqual(['queryBudget', 'queryBudget', 'globalBudget'])
    expect(results.every(result => result.rowsRead === 50_000 && result.rowsStored < 50_000 && result.rowsAvailable === result.rowsStored)).toBe(true)
    expect(await call(connection, 'results.close', { resultIds: results.map(result => result.resultId) })).toEqual({ closed: 3, usedBytes: 0 })
  }, 60_000)

  it.runIf(process.platform === 'linux')('returns the memory of closed results to the operating system', async () => {
    const connection = backend({ ...hooks, VARIA_RESULT_BUDGET_BYTES: String(1024 * 1024 * 1024) })
    await connection.ready
    const rss = () => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${connection.pid}/status`, 'utf8'))?.[1] ?? 0) * 1024
    const stored = await call(connection, 'debug.results.synthesize', { shape: 'W1', rows: 1_000_000 }) as ResultDescriptor
    const peak = rss()
    expect(await call(connection, 'results.close', { resultIds: [stored.resultId] })).toEqual({ closed: 1, usedBytes: 0 })
    let after = rss()
    for (let waited = 0; waited < 5000 && peak - after < stored.bytesStored / 2; waited += 100) {
      await new Promise(resolve => setTimeout(resolve, 100))
      after = rss()
    }
    expect(peak - after, `RSS ${peak >> 20} MiB with ${stored.bytesStored >> 20} MiB stored, ${after >> 20} MiB after closing`).toBeGreaterThan(stored.bytesStored / 2)
  }, 60_000)

  it.runIf(process.platform === 'linux')('returns the memory of a large result closed while a small one remains, and of the small one closed last', async () => {
    const connection = backend({ ...hooks, VARIA_RESULT_BUDGET_BYTES: String(1024 * 1024 * 1024) })
    await connection.ready
    const rss = () => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${connection.pid}/status`, 'utf8'))?.[1] ?? 0) * 1024
    const baseline = rss()
    const small = await call(connection, 'debug.results.synthesize', { shape: 'W1', rows: 100_000 }) as ResultDescriptor
    const large = await call(connection, 'debug.results.synthesize', { shape: 'W1', rows: 1_000_000 }) as ResultDescriptor
    const stored = small.bytesStored + large.bytesStored, peak = rss()
    // Down to near the baseline, not the peak: within a quarter of what was stored.
    const settled = async (limit: number) => {
      let current = rss()
      for (let waited = 0; waited < 5000 && current - baseline > limit; waited += 100) {
        await new Promise(resolve => setTimeout(resolve, 100))
        current = rss()
      }
      return current
    }
    expect(await call(connection, 'results.close', { resultIds: [large.resultId] })).toMatchObject({ closed: 1 })
    const between = await settled(small.bytesStored + stored / 4)
    expect(await call(connection, 'results.close', { resultIds: [small.resultId] })).toEqual({ closed: 1, usedBytes: 0 })
    const after = await settled(stored / 4)
    const report = `RSS ${baseline >> 20} MiB at start, ${peak >> 20} MiB with ${small.bytesStored >> 20} + ${large.bytesStored >> 20} MiB stored, ${between >> 20} MiB with the small one left, ${after >> 20} MiB after closing both`
    expect(small.bytesStored < 64 * 1024 * 1024 && large.bytesStored > 64 * 1024 * 1024, report).toBe(true)
    expect(between - baseline, report).toBeLessThan(small.bytesStored + stored / 4)
    expect(after - baseline, report).toBeLessThan(stored / 4)
  }, 60_000)

  it('answers PING while every metadata slot runs a synthetic result', async () => {
    // Every request stores its rows, so each keeps a thread-pool thread busy (8 at a time, on the metadata slots).
    const backend = raw({ ...hooks, VARIA_RESULT_BUDGET_BYTES: String(1024 * 1024 * 1024) })
    await backend.hello()
    for (let id = 1; id <= 64; id++) backend.request(id, { method: 'debug.results.synthesize', params: { shape: 'W1', rows: 25_000 } })
    await new Promise(resolve => setTimeout(resolve, 100))
    const started = Date.now()
    backend.write(encodeFrame(FrameKind.PING, 0, 77))
    expect((await backend.next(FrameKind.PONG, 5000)).arg).toBe(77)
    const elapsed = Date.now() - started
    const answered = backend.frames.filter(frame => frame.kind === FrameKind.RESPONSE).length
    expect(elapsed, `PONG after ${elapsed} ms with ${answered} of 64 answered`).toBeLessThan(1000)
    expect(answered).toBeLessThan(64)
  }, 60_000)

  it('copies a result as a stream of UTF-8 chunks within credit, with progress, TOO_LARGE before any DATA, and cancel', async () => {
    const connection = backend(hooks)
    const stored = await call(connection, 'debug.results.synthesize', { shape: 'W1', rows: 200_000 }) as ResultDescriptor
    const params = { resultId: stored.resultId, parts: [{ rows: [[0, Number.MAX_SAFE_INTEGER] as const], columns: [[0, 7] as const] }], headers: true, eol: 'lf' as const, maxBytes: 64 * 1024 * 1024 }
    const chunks: Uint8Array[] = [], progress: unknown[] = []
    let granted = 64 * 1024, received = 0, worstOverdraft = 0
    const sent = connection.send('results.copy', params, { ...deadlineFor('results.copy', params), credit: granted, onEvent: event => { progress.push(event) }, stream: {
      data: (_seq, body) => {
        received += body.byteLength
        worstOverdraft = Math.max(worstOverdraft, received - granted - body.byteLength)
        chunks.push(new Uint8Array(body))
        const grant = () => { granted += body.byteLength; connection.credit(sent.id, body.byteLength) }
        // Progress goes out once a copy has run 250 ms: the first chunk's credit comes back after 300, so a fast machine
        // reports it too.
        if (chunks.length === 1) setTimeout(grant, 300)
        else grant()
      }
    } })
    const result = await sent.done as { rows: number; bytes: number; partial: boolean }
    const text = new TextDecoder().decode(Buffer.concat(chunks))
    const lines = text.split('\n')
    expect(result).toMatchObject({ rows: 200_000, bytes: received, partial: false })
    expect(chunks.every(chunk => chunk.length <= 1024 * 1024)).toBe(true)
    expect(worstOverdraft).toBeLessThanOrEqual(0)
    expect([lines.length, lines[0], lines[1].split('\t')[0], lines.at(-1)!.split('\t')[0]]).toEqual([200_001, 'id\tname\tcreated\tamount\tkey\tnote\tactive\tscore', '0', '199999'])
    expect(progress.length).toBeGreaterThan(0)
    expect(progress.every(event => (event as { type: string; rowsTotal: number }).type === 'job.progress' && (event as { rowsTotal: number }).rowsTotal === 200_000)).toBe(true)

    let refusedData = 0
    const refused = connection.send('results.copy', { ...params, maxBytes: 1024 * 1024 }, { deadlineMs: 120_000, credit: 64 * 1024, stream: { data: () => { refusedData++ } } })
    await expect(refused.done).rejects.toMatchObject({ code: 'TOO_LARGE', message: expect.stringMatching(/^The selection is too large to copy \((?:more than )?\d+ MB; the limit is 1 MB\)\. Use Save Results As instead\.$/) })
    expect(refusedData).toBe(0)

    // Without more credit the copy waits after its first chunk; CANCEL then ends it.
    let waiting = 0
    const stalled = connection.send('results.copy', params, { deadlineMs: 120_000, credit: 64 * 1024, stream: { data: () => { waiting++ } } })
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(waiting).toBe(1)
    connection.cancel(stalled.id, 1)
    await expect(stalled.done).rejects.toMatchObject({ code: 'CANCELLED' })
  }, 60_000)

  it('exports a result to a file through a temporary file, and a cancel leaves neither', async () => {
    const connection = backend(hooks)
    const folder = await mkdtemp(join(tmpdir(), 'varia-sidecar-export-'))
    try {
      const stored = await call(connection, 'debug.results.synthesize', { shape: 'N1', rows: 1000 }) as ResultDescriptor
      const path = join(folder, 'n1.json')
      const temporaryId = () => crypto.randomUUID().replaceAll('-', '')
      const saved = await call(connection, 'results.export', { resultId: stored.resultId, path, format: 'json', headers: true, nullText: 'NULL', temporaryId: temporaryId() })
      const rows = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>[]
      expect(saved).toMatchObject({ rows: 1000, partial: false, truncatedCells: 500 })
      expect([rows.length, rows[1]]).toEqual([1000, { id: 1, maybe: null, unicode: 'é', clipped: 'truncated pre', failed: 37, bytes: null, none: null }])
      await expect(call(connection, 'results.export', { resultId: stored.resultId, path: 'relative.csv', format: 'csv', headers: true, nullText: 'empty', temporaryId: temporaryId() })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
      await expect(call(connection, 'results.export', { resultId: stored.resultId, path, format: 'csv', headers: true, nullText: 'empty', temporaryId: '../x' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
      await expect(call(connection, 'results.export', { resultId: stored.resultId, path: folder, format: 'csv', headers: true, nullText: 'empty', temporaryId: temporaryId() })).rejects.toMatchObject({ code: 'EXPORT_FAILED', message: 'IS_DIRECTORY' })

      const big = await call(connection, 'debug.results.synthesize', { shape: 'W1', rows: 1_000_000 }) as ResultDescriptor
      const target = join(folder, 'big.csv')
      const progress: unknown[] = []
      const named = temporaryId()
      const exporting = connection.send('results.export', { resultId: big.resultId, path: target, format: 'csv', headers: true, nullText: 'empty', temporaryId: named }, { deadlineMs: 0, onEvent: event => { progress.push(event) } })
      await vi.waitUntil(() => progress.length > 0, { timeout: 20_000, interval: 20 })
      // The file being written has the name main chose, so main can remove it if the backend dies.
      expect(await readdir(folder)).toContain(`.varia-${named}.tmp`)
      connection.cancel(exporting.id, 1)
      await expect(exporting.done).rejects.toMatchObject({ code: 'CANCELLED' })
      await vi.waitUntil(async () => (await readdir(folder)).every(name => !name.endsWith('.tmp')), { timeout: 10_000, interval: 50 })
      expect((await readdir(folder)).sort()).toEqual(['n1.json'])
    } finally { await rm(folder, { recursive: true, force: true }) }
  }, 60_000)
})

describe('real .NET sidecar live subscriptions (test hooks)', () => {
  // A fixed budget also turns off the memory-load check, which otherwise truncates results whenever the machine is busy.
  const hooks = { VARIA_BACKEND_TEST_HOOKS: '1', VARIA_RESULT_BUDGET_BYTES: String(1024 * 1024 * 1024) }
  const params = (args: Record<string, number> = { tickMs: 20 }, probes = ['debug.synthetic.table', 'debug.synthetic.metrics', 'debug.synthetic.status']) => ({
    subscriptionId: crypto.randomUUID(), connectionId: crypto.randomUUID(), source: 'debug.synthetic', probes: probes.map(probe => ({ probe, intervalMs: 1000 })), args
  }) as BackendMethods['live.subscribe']['params']
  /** A live subscription whose events main's schema must accept; `ack` acknowledges the last one, as the worker will. */
  function subscribe(connection: BackendConnection, value: BackendMethods['live.subscribe']['params']) {
    const events: { event: BackendLiveEvent; bytes: number }[] = []
    const invalid: unknown[] = []
    const sent = connection.send('live.subscribe', value, { deadlineMs: 0, onEvent: (event, bytes) => {
      const parsed = liveEventSchema.safeParse(event)
      if (!parsed.success) { invalid.push(parsed.error.issues); return false }
      events.push({ event: parsed.data, bytes })
    } })
    sent.done.catch(() => {})
    return { ...sent, events, invalid, ack: () => connection.credit(sent.id, events.at(-1)!.bytes) }
  }
  // A loaded runner can pause either process between credit and the next sample.
  // Keep the exact event count so a second unacknowledged tick still fails.
  const waitForEvents = (live: ReturnType<typeof subscribe>, count: number) =>
    expect.poll(() => live.events.length, { timeout: 10_000 }).toBe(count)
  const tableOf = (event: BackendLiveEvent) => event.type === 'live.tick' ? event.samples.find(sample => sample.probe === 'debug.synthetic.table')?.tables?.[0] : undefined

  it('sends main-valid frames one acknowledged tick at a time, and its tables are readable results', async () => {
    const connection = backend(hooks)
    expect((await connection.ready).methods).toEqual(expect.arrayContaining(['live.subscribe', 'live.update']))
    const value = params()
    const live = subscribe(connection, value)
    await waitForEvents(live, 1)
    await new Promise(done => setTimeout(done, 300))
    expect(live.events.map(item => item.event.type)).toEqual(['live.opened'])
    for (let tick = 1; tick <= 3; tick++) {
      live.ack()
      await waitForEvents(live, tick + 1)
    }
    expect(live.invalid).toEqual([])
    const tables = live.events.map(item => tableOf(item.event)).filter(table => table !== undefined)
    expect(tables.map(table => [table.revision, table.retired])).toEqual([[1, undefined], [2, undefined], [3, [tables[0].descriptor.resultId]]])
    const read = connection.send('results.read', { resultId: tables[2].descriptor.resultId, firstRow: 0, maxRows: 10 }, { deadlineMs: 60_000, credit: 65_536, stream: { data: () => {} } })
    expect(await read.done).toMatchObject({ rows: 3, complete: true })
    const released = connection.send('results.read', { resultId: tables[0].descriptor.resultId, firstRow: 0, maxRows: 10 }, { deadlineMs: 60_000, credit: 65_536, stream: { data: () => {} } })
    await expect(released.done).rejects.toMatchObject({ code: 'RESULT_RELEASED' })

    const update = (patch: Record<string, unknown>) => call(connection, 'live.update', { subscriptionId: value.subscriptionId, source: 'debug.synthetic', ...patch } as BackendMethods['live.update']['params'])
    expect(liveUpdateResultSchema.safeParse(await update({ paused: true })).success).toBe(true)
    live.ack()
    await new Promise(done => setTimeout(done, 300))
    const held = live.events.length
    expect(await update({ paused: false })).toMatchObject({ applied: true, probes: [{ paused: false }, { paused: false }, { paused: false }] })
    await waitForEvents(live, held + 1)
    const resumed = live.events.at(-1)!.event
    expect(resumed.type === 'live.tick' && resumed.samples.every(sample => sample.gap === 'resumed')).toBe(true)
    await expect(update({ paused: true, extra: 1 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    connection.cancel(live.id, 1)
    const end = await live.done
    expect(liveEndSchema.safeParse(end).success).toBe(true)
    expect(end).toMatchObject({ ended: 'cancelled' })
    const gone = connection.send('results.read', { resultId: tables[2].descriptor.resultId, firstRow: 0, maxRows: 10 }, { deadlineMs: 60_000, credit: 65_536, stream: { data: () => {} } })
    await expect(gone.done).rejects.toMatchObject({ code: 'RESULT_RELEASED' })
    await expect(update({ paused: true })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  }, 60_000)

  it('ends a subscription whose source ended, keeping its last table, and one whose connection is disconnected', async () => {
    const connection = backend(hooks)
    // The event poll measures the subscription, not .NET's cold start on a loaded runner.
    await connection.ready
    const ended = subscribe(connection, params({ tickMs: 20, endAfterTicks: 2 }, ['debug.synthetic.table']))
    await waitForEvents(ended, 1)
    ended.ack()
    await waitForEvents(ended, 2)
    ended.ack()
    const end = await ended.done as { kept?: number[] }
    expect(end).toMatchObject({ ended: 'sourceEnded', ticks: 2, kept: [tableOf(ended.events[2].event)!.descriptor.resultId] })
    expect(await call(connection, 'results.close', { resultIds: end.kept! })).toMatchObject({ closed: 1 })

    const value = params()
    const disconnected = subscribe(connection, value)
    await waitForEvents(disconnected, 1)
    await call(connection, 'connections.disconnect', { connectionId: value.connectionId })
    expect(await disconnected.done).toMatchObject({ ended: 'disconnected' })
  }, 60_000)

  /** Every row of a stored result as the worker decodes it: each cell's text, null for NULL. */
  async function rowsOf(connection: BackendConnection, descriptor: ResultDescriptor | { resultId: number; columns: readonly { wire: 'text' | 'binary' }[] }) {
    const rows: (string | null)[][] = []
    const read = connection.send('results.read', { resultId: descriptor.resultId, firstRow: 0, maxRows: 65_536 }, { deadlineMs: 60_000, credit: 16 * 1024 * 1024, stream: { data: (_seq, body) => {
      const view = decodePage(body, descriptor.columns)
      for (let row = 0; row < view.rowCount; row++) rows.push(descriptor.columns.map((_, column) => cellFlags(view, column, row) & CELL_NULL ? null : cellText(view, column, row).text))
    } } })
    await read.done
    return rows
  }

  it('sends main-valid table samples (two tables, facets, an append log) whose keys equal the cells the worker decodes', async () => {
    const connection = backend(hooks)
    await connection.ready
    const value = params({ tickMs: 20, rows: 6, logRows: 3, lateEvery: 2 }, ['debug.synthetic.grid', 'debug.synthetic.log'])
    const live = subscribe(connection, value)
    for (let tick = 0; tick < 5; tick++) {
      await waitForEvents(live, tick + 1)
      live.ack()
    }
    await waitForEvents(live, 6)
    expect(live.invalid).toEqual([])
    const ticks = live.events.map(item => item.event).filter(event => event.type === 'live.tick')
    const grid = ticks.at(-1)!.samples.find(sample => sample.probe === 'debug.synthetic.grid')!
    expect(grid.tables?.map(table => table.table)).toEqual([0, 1])
    expect(ticks[0].samples.find(sample => sample.probe === 'debug.synthetic.grid')!.tables![0].facets).toMatchObject([{ column: 'group' }])
    const items = await rowsOf(connection, grid.tables![0].descriptor)
    expect(items.map(row => row[2])).toEqual(items.map(row => 'Item ' + row[0]))
    // The row tone travels as the last column with its role, so the grid hides it; its cells name each row's tone.
    expect(grid.tables![0].descriptor.columns.at(-1)).toMatchObject({ name: 'tone', role: 'tone' })
    expect(items.map(row => row[4])).toEqual(items.map(row => ['error', 'warning', 'running', null, null][Number(row[0]) % 5]))
    // Track two keys as the grid will: the cell texts the worker decoded.
    const keys = [items[1][0]!, items[4][0]!]
    await call(connection, 'live.update', { subscriptionId: value.subscriptionId, source: 'debug.synthetic', track: [{ probe: 'debug.synthetic.grid', table: 0, seq: 9, keys }] } as BackendMethods['live.update']['params'])
    live.ack()
    await waitForEvents(live, 7)
    const next = live.events.at(-1)!.event
    const tracked = next.type === 'live.tick' ? next.samples.find(sample => sample.probe === 'debug.synthetic.grid')!.tables![0] : undefined
    const after = await rowsOf(connection, tracked!.descriptor)
    expect(tracked!.tracked!.seq).toBe(9)
    expect(tracked!.tracked!.rows.map(row => after[row][0])).toEqual(keys)
    const log = ticks.flatMap(event => event.samples.filter(sample => sample.probe === 'debug.synthetic.log').flatMap(sample => sample.append ?? [])).at(-1)!
    const messages = (await rowsOf(connection, log.descriptor)).map(row => Number(row[0]))
    expect(new Set(messages).size).toBe(messages.length)
    expect(messages.length).toBeGreaterThan(5)
    connection.cancel(live.id, 1)
    expect(await live.done).toMatchObject({ ended: 'cancelled' })
  }, 60_000)

  it('has no synthetic source without its test hooks', async () => {
    const connection = backend()
    const live = subscribe(connection, params())
    await expect(live.done).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
  }, 60_000)
})
