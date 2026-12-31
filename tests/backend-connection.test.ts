import { afterEach, describe, expect, it } from 'vitest'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import type { spawn } from 'node:child_process'
import { BackendConnection, type ConnectionDeps, type Loss } from '../src/main/backend/connection'
import { BackendError, sentences } from '../src/main/backend/errors'
import { FrameKind, FrameParser, encodeFrame, type Frame } from '../src/shared/ipc/wire/frames'
import { decodeControl, encodeControl, encodeSensitiveControl } from '../src/shared/ipc/wire/msgpack'
import { backendMethods, createCatalogDrainMs, deadlineFor } from '../src/shared/ipc/methods'
import { cancelReasons, errorReasons, refusedFields, limits as wire } from '../src/shared/ipc/wire/protocol'
import { ssisLimits } from '../src/shared/ssis/catalog'
import { connectionRequestLimits, RendererRequests } from '../src/main/backend/renderer-requests'
import { fakeSpawn, manualClock, settle } from './fixtures/fake-process'

const connections: BackendConnection[] = []
const stopGraceMs = wire.timers.stopGraceMs
function fake(mode: string, deps: ConnectionDeps = {}, argument?: string): BackendConnection {
  const args = ['--disable-warning=ExperimentalWarning', resolve('tests/fixtures/backend.mjs'), mode, ...(argument === undefined ? [] : [argument])]
  const connection = new BackendConnection({ command: process.execPath, args, cwd: process.cwd(), packaged: false }, 1, deps)
  connections.push(connection)
  return connection
}
afterEach(async () => { await Promise.all(connections.splice(0).map(connection => connection.close(500))) })

const health = (connection: BackendConnection, deadlineMs = 10_000, backstopMs?: number) => connection.send('system.health', {}, { deadlineMs, backstopMs }).done as Promise<{ pid: number; deadline: number; cancels: { id: number; reason: number }[] }>
const lossOf = (connection: BackendConnection) => new Promise<Loss>(done => connection.onLoss(done))
async function failure(promise: Promise<unknown>): Promise<BackendError> {
  try { await promise } catch (error) { if (error instanceof BackendError) return error; throw error }
  throw new Error('The request succeeded.')
}
const exited = (pid: number) => { try { process.kill(pid, 0); return false } catch { return true } }
const query = (sql: string) => ({ connectionId: crypto.randomUUID(), sessionId: crypto.randomUUID(), database: 'master', sql, queryId: crypto.randomUUID(), maxRows: 1000, timeoutSeconds: 0 })

describe('BackendConnection handshake', () => {
  it('completes HELLO, then correlates concurrent requests and passes the header deadline', async () => {
    const connection = fake('echo')
    const pending = Array.from({ length: 4 }, (_, index) => health(connection, 1000 + index))
    const hello = await connection.ready
    expect(hello).toMatchObject({ version: 2, generation: 1, pid: connection.pid })
    expect(hello.methods).toEqual(expect.arrayContaining([...backendMethods]))
    expect((await Promise.all(pending)).map(value => value.deadline)).toEqual([1000, 1001, 1002, 1003])
  })
  it('detects a protocol 1 backend from the JSON line it answers the magic with', async () => {
    const connection = fake('v1')
    const pending = health(connection)
    expect(await lossOf(connection)).toMatchObject({ reason: 'incompatible', detail: 'protocol 1, expected 2' })
    await expect(connection.ready).rejects.toMatchObject({ reason: 'incompatible' })
    // It never ran anything, so the request says why rather than that the backend stopped.
    expect(await failure(pending)).toMatchObject({ code: 'BACKEND_UNAVAILABLE', message: sentences.incompatible('protocol 1, expected 2', false) })
  })
  it('refuses a backend speaking another protocol version', async () => {
    expect(await lossOf(fake('wrong-version'))).toMatchObject({ reason: 'incompatible', detail: 'protocol 3, expected 2' })
  })
  it('refuses a stale build that lacks a method main may call', async () => {
    expect(await lossOf(fake('missing-method'))).toMatchObject({ reason: 'incompatible', detail: 'protocol 2, expected 2; missing: scripting.script' })
  })
  it('gives up on a backend that never says HELLO, and kills it', async () => {
    const connection = fake('no-hello', { limits: { helloMs: 300 } })
    expect(await lossOf(connection)).toMatchObject({ reason: 'helloTimeout' })
    await expect.poll(() => exited(connection.pid!)).toBe(true)
  })
  it('reports a missing executable as a spawn failure', async () => {
    const connection = new BackendConnection({ command: 'varia-command-that-does-not-exist', args: [], cwd: process.cwd(), packaged: false }, 1)
    connections.push(connection)
    expect(await lossOf(connection)).toMatchObject({ reason: 'spawn', detail: 'ENOENT' })
  })
})

describe('BackendConnection malformed input', () => {
  it('treats broken framing as fatal and fails every pending request', async () => {
    const connection = fake('bad-magic')
    const loss = lossOf(connection)
    expect(await failure(health(connection))).toMatchObject({ code: 'BACKEND_LOST', message: sentences.lost })
    expect(await loss).toMatchObject({ reason: 'protocol', detail: expect.stringMatching(/^BAD_MAGIC at \d+$/) })
    await expect.poll(() => exited(connection.pid!)).toBe(true)
  })
  it('treats a frame for an id it never issued as fatal', async () => {
    const connection = fake('unknown-id')
    void health(connection).catch(() => {})
    expect(await lossOf(connection)).toMatchObject({ reason: 'protocol', detail: 'RESPONSE for unissued id 1001' })
  })
  it('treats output that ends inside a frame as fatal', async () => {
    const connection = fake('truncated')
    void health(connection).catch(() => {})
    expect(await lossOf(connection)).toMatchObject({ reason: 'protocol', detail: expect.stringMatching(/^TRUNCATED at \d+$/) })
  })
  it('skips an oversized body, fails only that request, and stays in sync', async () => {
    const connection = fake('oversize')
    expect(await failure(health(connection))).toMatchObject({ code: 'STREAM_PROTOCOL', message: sentences.invalid })
    expect((await health(connection)).pid).toBe(connection.pid)
    expect(connection.lost).toBeUndefined()
  })
  it('contains malformed responses until the eighth, which is fatal', async () => {
    const connection = fake('contained')
    for (let index = 0; index < 7; index++) expect(await failure(health(connection))).toMatchObject({ code: 'STREAM_PROTOCOL' })
    expect(connection.lost).toBeUndefined()
    const loss = lossOf(connection)
    expect(await failure(health(connection))).toMatchObject({ code: 'STREAM_PROTOCOL' })
    expect(await loss).toMatchObject({ reason: 'protocol', detail: '8 contained violations' })
  })
  it('passes the details of a failed connection to the error, and contains details out of bounds', async () => {
    const connection = fake('error-details')
    const connect = (server: string) => connection.send('connections.connect', { server, database: '', authentication: 'windows', trustServerCertificate: false }, { deadlineMs: 10_000 }).done
    const failed = await failure(connect('sql.contoso.com'))
    expect(failed).toMatchObject({ code: 'AUTH_KERBEROS', message: 'Your Kerberos ticket has expired.', details: { number: 0, state: 0, class: 11, server: 'sql.contoso.com' } })
    expect(await failure(connect('long'))).toMatchObject({ code: 'STREAM_PROTOCOL', details: undefined })
    expect(await failure(connect('certificate'))).toMatchObject({ code: 'SQL_ERROR', details: { number: -2146893019, class: 20, server: 'certificate', reason: 'certificate' } })
    expect(await failure(connect('crash'))).toMatchObject({ code: 'BACKEND_ERROR', details: { exception: 'System.DllNotFoundException (0x80131524)' } })
    expect(await failure(connect('row'))).toMatchObject({ code: 'INVALID_PARAMS', details: { row: 2, field: 'value' } })
    for (const server of ['reason', 'exception', 'field', 'rows']) expect(await failure(connect(server)), server).toMatchObject({ code: 'STREAM_PROTOCOL', details: undefined })
    expect(connection.lost).toBeUndefined()
  })
  it('states the backend concurrency the backend enforces', () => {
    // HostOptions and SqlService.SessionLimit in C#; a stale copy here misstates what BUSY and SESSION_LIMIT mean.
    const host = readFileSync(resolve('backend/Varia.Backend/Protocol/ProtocolHost.cs'), 'utf8'), service = readFileSync(resolve('backend/Varia.Backend/SqlService.cs'), 'utf8')
    const value = (source: string, name: string) => Number(new RegExp(`\\b${name} \\{ get; (?:init|set); \\} = (\\d+);`).exec(source)?.[1])
    expect({ inFlight: value(host, 'MaxInFlight'), metadataSlots: value(host, 'MetadataSlots'), sessions: value(service, 'SessionLimit'), resultReads: value(host, 'ResultSlots') }).toEqual(wire.backend)
  })
  it('bounds error details as the backend does', () => {
    // ErrorDetailsLimits and ConnectionFailures.MaxServerLength in C#, which cut what they send to these lengths.
    const contracts = readFileSync(resolve('backend/Varia.Backend/Contracts.cs'), 'utf8'), failures = readFileSync(resolve('backend/Varia.Backend/ConnectionFailures.cs'), 'utf8')
    expect(Number(/MaxExceptionLength = (\d+);/.exec(contracts)?.[1])).toBe(wire.errorDetails.exception)
    expect(Number(/MaxServerLength = (\d+);/.exec(failures)?.[1])).toBe(wire.errorDetails.server)
    expect(/Certificate = "(\w+)";/.exec(contracts)?.[1]).toBe(errorReasons[0])
    expect(/NameField = "(\w+)", ValueField = "(\w+)";/.exec(contracts)?.slice(1)).toEqual([...refusedFields])
    const variables = readFileSync(resolve('backend/Varia.Backend/SsisStudio/ExpressionHandlers.cs'), 'utf8')
    expect(Number(/MaxVariablesPerPackage = ([\d_]+);/.exec(variables)?.[1].replace('_', ''))).toBe(wire.errorDetails.rows)
  })
  it('passes query events to their request and contains an undecodable one', async () => {
    const global: unknown[] = []
    const connection = fake('events', { onGlobalEvent: event => { global.push(event) } })
    const events: unknown[] = []
    const { done } = connection.send('query.execute', query('SELECT 1'), { deadlineMs: 0, onEvent: event => { events.push(event) } })
    expect(await failure(done)).toMatchObject({ code: 'STREAM_PROTOCOL' })
    expect(events).toEqual([{ type: 'messages', messages: [{ text: 'first', kind: 'info' }] }])
    expect(global).toEqual([{ type: 'results.memory', usedBytes: 1, globalBytes: 2 }])
    expect(connection.lost).toBeUndefined()
  })
  it('fails a request whose event its listener rejects as invalid', async () => {
    const connection = fake('events')
    const events: unknown[] = []
    const { done } = connection.send('query.execute', query('SELECT 1'), { deadlineMs: 0, onEvent: event => { events.push(event); return false } })
    expect(await failure(done)).toMatchObject({ code: 'STREAM_PROTOCOL', message: expect.stringContaining('may still be running') })
    // The request ended at the first event; the undecodable one after it is a late frame.
    expect(events).toHaveLength(1)
    await expect.poll(() => connection.lateFrames, { timeout: 5000 }).toBe(1)
  })
})

describe('BackendConnection lifetime', () => {
  it('fails pending requests when the backend exits, with the never-re-run sentence for scripts', async () => {
    const connection = fake('exit')
    await connection.ready
    const loss = lossOf(connection)
    const script = connection.send('query.execute', query('SELECT 1'), { deadlineMs: 0 }).done
    // Load into memory runs a query too: never re-sent and counted, but told as a load (it changed nothing to roll back).
    const load = connection.send('results.remoteQuery', { queryId: crypto.randomUUID(), resultId: 3, generation: 1, kind: 'load' }, { deadlineMs: 0 }).done
    expect(connection.runningQueries).toBe(2)
    expect(await failure(script)).toMatchObject({ code: 'BACKEND_LOST', message: sentences.lostQuery })
    expect(await failure(load)).toMatchObject({ code: 'BACKEND_LOST', message: sentences.lostLoad })
    expect(await loss).toMatchObject({ reason: 'exit', exitCode: 1, queries: 2 })
    expect(await failure(health(connection))).toMatchObject({ code: 'BACKEND_LOST' })
  })
  it('reports a backend crash from its GOAWAY', async () => {
    const connection = fake('crash-after', {}, '1')
    await health(connection)
    const loss = lossOf(connection)
    expect(await failure(health(connection))).toMatchObject({ code: 'BACKEND_LOST' })
    expect(await loss).toMatchObject({ reason: 'crash', detail: 'GOAWAY BACKEND_CRASH' })
  })
  it.each(['query.execute', 'query.executeMulti'] as const)('reports an unconfirmed stop when %s reaches the backstop', async method => {
    const { spawn, last } = fakeSpawn(backend => backend.held.add(method))
    const { clock, advance } = manualClock()
    const connection = new BackendConnection({ command: 'fake', args: [], cwd: process.cwd(), packaged: false }, 1, { spawn, clock })
    connections.push(connection)
    await connection.ready
    const params = { ...query('SELECT 1'), timeoutSeconds: 5, mode: 'fireAndForget' as const, targets: [] }
    const deadline = deadlineFor(method, params)
    const request = connection.send(method, params, deadline)
    const result = failure(request.done)
    await advance(deadline.backstopMs + 1)
    expect(last().cancels).toEqual([{ id: request.id, reason: cancelReasons.deadline }])
    expect(await result).toMatchObject({ code: 'TIMEOUT', message: expect.stringContaining('may still be running') })
  })
  it('cancels a request at its backstop and drops the late answer', async () => {
    const connection = fake('late', {}, '1500')
    // The backstop starts at send, HELLO or not: a request still queued for a slow start when it fires is never written
    // (the next test), so the late answer this test is about would never come.
    await connection.ready
    expect(await failure(health(connection, 0, 1000))).toMatchObject({ code: 'TIMEOUT', message: sentences.timeout(1) })
    await expect.poll(() => connection.lateFrames, { timeout: 5000 }).toBe(1)
    expect((await health(connection)).cancels).toEqual([{ id: 1, reason: 2 }])
    expect(connection.lost).toBeUndefined()
  })
  it('never writes a request whose backstop fired while it waited for HELLO', async () => {
    const { spawn, last } = fakeSpawn(backend => { backend.hello = false })
    const { clock, advance } = manualClock()
    const connection = new BackendConnection({ command: 'fake', args: [], cwd: process.cwd(), packaged: false }, 1, { spawn, clock })
    connections.push(connection)
    const params = { sessionId: crypto.randomUUID() }
    // A control request whose backstop comes before the HELLO wait gives up (a session close's 35 s would not).
    const deadline = deadlineFor('query.session.state', params)
    const closing = failure(connection.send('query.session.state', params, deadline).done)
    await advance(deadline.backstopMs + 1)
    expect(await closing).toMatchObject({ code: 'TIMEOUT' })
    last().sayHello()
    await connection.ready
    await settle()
    expect(last().requests).toEqual([])
    expect(last().cancels).toEqual([])
  })
  it('pings, so only a silent backend accumulates silence', async () => {
    const quiet = fake('echo', { limits: { pingMs: 50 } })
    const stuck = fake('unresponsive', { limits: { pingMs: 50 } })
    await Promise.all([quiet.ready, stuck.ready])
    await new Promise(done => setTimeout(done, 600))
    expect(quiet.silentMs).toBeLessThan(400)
    expect(stuck.silentMs).toBeGreaterThanOrEqual(550)
  })
  it('closes gracefully: pending requests fail with the given error and the process ends', async () => {
    const connection = fake('silent')
    await connection.ready
    const pending = failure(health(connection))
    await connection.close(2000, new BackendError('BACKEND_LOST', sentences.reloaded))
    expect(await pending).toMatchObject({ code: 'BACKEND_LOST', message: sentences.reloaded })
    expect(exited(connection.pid!)).toBe(true)
  })
  it('lets a closing generation that runs Create Catalog finish it before the kill, and kills others after the usual grace', async () => {
    const { spawn, backends } = fakeSpawn(backend => { backend.answer = false; backend.exitOnEnd = false })
    const { clock, advance } = manualClock()
    const execute = (action: Record<string, unknown>) => ({ connectionId: crypto.randomUUID(), requestId: crypto.randomUUID(), action })
    const run = async (action: Record<string, unknown>) => {
      const connection = new BackendConnection({ command: 'fake', args: [], cwd: process.cwd(), packaged: false }, 1, { spawn, clock })
      connections.push(connection)
      await connection.ready
      const params = execute(action) as never
      void connection.send('ssis.execute', params, deadlineFor('ssis.execute', params)).done.catch(() => {})
      await settle()
      let closed = false
      void connection.close().then(() => { closed = true })
      return { backend: backends.at(-1)!, closed: () => closed }
    }
    expect(deadlineFor('ssis.execute', execute({ verb: 'createCatalog', password: 'x', enableClr: true, startupProcedure: false }) as never)).toEqual({ deadlineMs: 0, backstopMs: 0 })
    // The backend waits up to ssisLimits.createDrainMs for a Create Catalog past its restore; main waits longer.
    expect(createCatalogDrainMs).toBeGreaterThanOrEqual(ssisLimits.createDrainMs + 2 * stopGraceMs)
    const creating = await run({ verb: 'createCatalog', password: 'x', enableClr: true, startupProcedure: false })
    expect(creating.backend.requests.map(request => request.method)).toEqual(['ssis.execute'])
    await advance(stopGraceMs + 1000)
    expect(creating.backend.signals).toEqual([])
    await advance(createCatalogDrainMs - stopGraceMs - 1000)
    expect(creating.backend.signals).toEqual(['SIGKILL'])
    await settle()
    expect(creating.closed()).toBe(true)
    const stopping = await run({ verb: 'stopOperation', operationId: 42 })
    await advance(stopGraceMs)
    expect(stopping.backend.signals).toEqual(['SIGKILL'])
  })
})

describe('BackendConnection limits', () => {
  it('caps pending requests at 256, keeping 32 more for control methods', async () => {
    const connection = fake('silent')
    await connection.ready
    const outstanding = Array.from({ length: 256 }, () => connection.send('databases.list', { connectionId: crypto.randomUUID() }, { deadlineMs: 0 }).done.catch(() => {}))
    expect(await failure(connection.send('databases.list', { connectionId: crypto.randomUUID() }, { deadlineMs: 0 }).done)).toMatchObject({ code: 'TOO_MANY_REQUESTS', message: sentences.tooMany })
    const control = Array.from({ length: 32 }, () => connection.send('query.cancel', { queryId: crypto.randomUUID() }, { deadlineMs: 0 }).done.catch(() => {}))
    expect(connection.pendingCount).toBe(288)
    expect(await failure(connection.send('query.cancel', { queryId: crypto.randomUUID() }, { deadlineMs: 0 }).done)).toMatchObject({ code: 'TOO_MANY_REQUESTS' })
    await connection.close(500)
    await Promise.all([...outstanding, ...control])
  })
  it('refuses a body over 4 MiB before writing it; every 1,000,000-character script fits', async () => {
    const connection = fake('silent')
    for (const sql of ['"'.repeat(1_000_000), '€'.repeat(1_000_000), '😀'.repeat(500_000)]) void connection.send('query.execute', query(sql), { deadlineMs: 0 }).done.catch(() => {})
    expect(connection.pendingCount).toBe(3)
    expect(await failure(connection.send('query.execute', query('€'.repeat(1_400_000)), { deadlineMs: 0 }).done)).toMatchObject({ code: 'TOO_LARGE', message: sentences.tooLarge })
    expect(connection.pendingCount).toBe(3)
  })
  it('bounds the bytes queued for a backend that stops reading at 32 MiB', async () => {
    const connection = fake('no-read')
    await connection.ready
    let accepted = 0
    for (; accepted < 20; accepted++) {
      const { id, done } = connection.send('query.execute', query('€'.repeat(1_000_000)), { deadlineMs: 0 })
      done.catch(() => {})
      if (id === 0) { expect(await failure(done)).toMatchObject({ code: 'TOO_MANY_REQUESTS' }); break }
    }
    expect(accepted).toBeGreaterThanOrEqual(9)
    expect(accepted).toBeLessThanOrEqual(12)
  })
})

describe('BackendConnection streams', () => {
  it('delivers DATA in sequence, within credit plus one frame, and settles with the RESPONSE', async () => {
    const connection = fake('echo')
    const pages: { seq: number; body: ArrayBuffer }[] = []
    const { id, done } = connection.send('system.health', { pages: 4, bytes: 40 * 1024 } as never, { deadlineMs: 0, credit: 64 * 1024, stream: { data: (seq, body) => pages.push({ seq, body }) } })
    // Queue the stream before HELLO, but observe its credit independently of the fixture's process startup time.
    await connection.ready
    await expect.poll(() => pages.length, { timeout: 5000 }).toBe(2)
    await new Promise(settle => setTimeout(settle, 100))
    expect(pages).toHaveLength(2)
    connection.credit(id, 64 * 1024)
    expect(await done).toEqual({ pages: 4 })
    expect(pages.map(page => page.seq)).toEqual([1, 2, 3, 4])
    expect(pages.every(page => page.body.byteLength === 40 * 1024 && new Uint8Array(page.body)[0] === page.seq)).toBe(true)
  })
  it('fails a stream with a sequence gap and cancels it with reason 3', async () => {
    const connection = fake('seq-gap')
    const { done } = connection.send('system.health', {} as never, { deadlineMs: 0, credit: 1024 * 1024, stream: { data: () => {} } })
    expect(await failure(done)).toMatchObject({ code: 'STREAM_PROTOCOL' })
    expect((await health(connection)).cancels).toEqual([{ id: 1, reason: 3 }])
  })
  it('fails a stream that overruns its credit', async () => {
    const connection = fake('credit-overrun')
    const { done } = connection.send('system.health', { bytes: 40 * 1024 } as never, { deadlineMs: 0, credit: 64 * 1024, stream: { data: () => {} } })
    expect(await failure(done)).toMatchObject({ code: 'STREAM_PROTOCOL' })
  })
})

describe('BackendConnection secrets', () => {
  it('encodes a sensitive body exactly like any other control body', () => {
    const value = { method: 'connections.connect', params: { server: 'localhost', password: 'p'.repeat(5000) + '€😀' } }
    expect(encodeSensitiveControl(value)).toEqual(encodeControl(value))
  })
  it('zeroes a request frame that carries a password once it is written', async () => {
    const writes: { chunk: Uint8Array; copy: Uint8Array }[] = []
    const stdout = new PassThrough()
    const child = Object.assign(new EventEmitter(), {
      pid: 4242, exitCode: null, signalCode: null, kill: () => true, stdout, stderr: new PassThrough(),
      stdin: new Writable({
        write(chunk: Buffer, _encoding, callback) { writes.push({ chunk, copy: Uint8Array.from(chunk) }); setImmediate(callback) },
        final(callback) { callback(); setImmediate(() => child.emit('close', 0, null)) }
      })
    })
    queueMicrotask(() => child.emit('spawn'))
    const connection = new BackendConnection({ command: 'unused', args: [], cwd: '.', packaged: false }, 1, { spawn: (() => child) as unknown as typeof spawn })
    connections.push(connection)
    const request = connection.send('connections.connect', { server: 'localhost', database: '', authentication: 'sql', username: 'sa', password: 'private-marker', trustServerCertificate: true }, { deadlineMs: 0 })
    request.done.catch(() => {})
    const hello = new FrameParser({ maxBody: 1 << 20, direction: 'toBackend' }).push(writes[0].copy)[0] as Frame
    const generation = (decodeControl(hello.body) as { generation: number }).generation
    stdout.write(encodeFrame(FrameKind.HELLO, 0, 0, encodeControl({ version: 2, generation, pid: 4242, runtime: 'fake', platform: 'fake', sqlClientVersion: '0', maxFrameBytes: 4 << 20, methods: [...backendMethods] })))
    await connection.ready
    await expect.poll(() => writes.length).toBe(2)
    const marker = Buffer.from('private-marker')
    const contains = (bytes: Uint8Array) => Buffer.from(bytes).includes(marker)
    expect(contains(writes[1].copy)).toBe(true)
    await expect.poll(() => writes[1].chunk.every(byte => byte === 0)).toBe(true)
    expect(contains(writes[1].chunk)).toBe(false)
  })
})

describe('Connect dialog Stop', () => {
  it('stops a connect and a Load databases waiting for a Microsoft Entra sign-in with one user CANCEL frame each, answered CANCELLED', async () => {
    const connection = fake('workbench')
    await connection.ready
    const reasons: number[] = []
    const requests = new RendererRequests({ cancel: (_generation, id, reason) => { reasons.push(reason); connection.cancel(id, reason) } }, connectionRequestLimits, 'connection')
    const options = { server: 'entra-wait', database: '', authentication: 'entraMfa' as const, trustServerCertificate: false }
    for (const method of ['connections.connect', 'connections.databases'] as const) {
      const requestId = crypto.randomUUID()
      const load = requests.begin(requestId)
      const request = connection.send(method, options, { ...deadlineFor(method, options), sensitive: true })
      load.sent(request.id, 1)
      const answer = failure(request.done)
      // The sign-in waits for the browser: nothing answers until Stop.
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(requests.cancel([requestId])).toBe(1)
      expect(await answer).toMatchObject({ code: 'CANCELLED' })
      load.end()
    }
    expect(reasons).toEqual([cancelReasons.user, cancelReasons.user])
    // A Stop that arrives before main registered the request (still validating) refuses it when it comes.
    const early = crypto.randomUUID()
    expect(requests.cancel([early])).toBe(0)
    expect(() => requests.begin(early)).toThrow(expect.objectContaining({ code: 'CANCELLED' }))
  })
})

describe('BackendConnection live subscriptions', () => {
  /** A connection to an in-process backend that leaves requests pending, so a test sends each frame itself. */
  function simulated() {
    const { spawn, last } = fakeSpawn(backend => { backend.answer = false })
    const connection = new BackendConnection({ command: 'fake', args: [], cwd: process.cwd(), packaged: false }, 1, { spawn })
    connections.push(connection)
    return { connection, backend: () => last() }
  }
  const subscribe = (connection: BackendConnection, onEvent: (event: unknown, bytes: number) => void) => {
    const sent = connection.send('live.subscribe', {} as never, { deadlineMs: 0, onEvent })
    sent.done.catch(() => {})
    return sent
  }
  it('charges each live EVENT to its 64 KiB credit and accepts the next only once the previous is acknowledged', async () => {
    const { connection, backend } = simulated()
    await connection.ready
    const events: { event: unknown; bytes: number }[] = []
    const { id, done } = subscribe(connection, (event, bytes) => { events.push({ event, bytes }) })
    await settle()
    backend().send(FrameKind.EVENT, id, 0, { n: 1 })
    await expect.poll(() => events.length).toBe(1)
    expect(events[0]).toEqual({ event: { n: 1 }, bytes: encodeControl({ n: 1 }).length })
    // An acknowledgement returns what the event took, never more, however much is asked: two frames can never be out.
    connection.credit(id, 10 * 1024 * 1024)
    connection.credit(id, 1)
    await settle()
    expect(backend().credits).toEqual([{ id, bytes: events[0].bytes }])
    backend().send(FrameKind.EVENT, id, 0, { n: 2 })
    await expect.poll(() => events.length).toBe(2)
    // The third arrives before the second was acknowledged: the stream fails and is cancelled; the generation stays.
    backend().send(FrameKind.EVENT, id, 0, { n: 3 })
    expect(await failure(done)).toMatchObject({ code: 'STREAM_PROTOCOL' })
    expect(events).toHaveLength(2)
    await expect.poll(() => backend().cancels).toEqual([{ id, reason: cancelReasons.consumerGone }])
    expect(connection.lost).toBeUndefined()
  })
  it('leaves the events of other methods uncredited', async () => {
    const { connection, backend } = simulated()
    await connection.ready
    const events: unknown[] = []
    const { id, done } = connection.send('query.execute', query('SELECT 1'), { deadlineMs: 0, onEvent: event => { events.push(event) } })
    done.catch(() => {})
    await settle()
    for (let index = 0; index < 5; index++) backend().send(FrameKind.EVENT, id, 0, { index })
    await expect.poll(() => events.length).toBe(5)
    expect(connection.pendingCount).toBe(1)
  })
  it('fails a live stream whose backend sends a second EVENT before the first was acknowledged', async () => {
    const connection = fake('live-overrun')
    const events: unknown[] = []
    expect(await failure(subscribe(connection, event => { events.push(event) }).done)).toMatchObject({ code: 'STREAM_PROTOCOL', message: sentences.invalid })
    expect(events).toHaveLength(1)
    expect((await health(connection)).cancels).toEqual([{ id: 1, reason: cancelReasons.consumerGone }])
  })
  it('fails a live stream that sends DATA, or an EVENT over 256 KiB', async () => {
    for (const mode of ['live-data', 'live-big']) {
      const connection = fake(mode)
      expect(await failure(subscribe(connection, () => {}).done), mode).toMatchObject({ code: 'STREAM_PROTOCOL' })
      expect(connection.lost, mode).toBeUndefined()
    }
  })
  it('runs a live stream to its end over the fake backend, one acknowledged frame at a time', async () => {
    const connection = fake('echo')
    const seqs: number[] = []
    let id = 0
    const sent = connection.send('live.subscribe', { ticks: 2 } as never, { deadlineMs: 0, onEvent: (event, bytes) => {
      seqs.push((event as { seq: number }).seq)
      setTimeout(() => connection.credit(id, bytes), 20)
    } })
    id = sent.id
    expect(await sent.done).toEqual({ ended: 'sourceEnded', kept: [], ticks: 2, elapsedMs: 1 })
    expect(seqs).toEqual([0, 1, 2])
  })
  it('clears the close/drain timeout timer immediately when the child process exits before the deadline (M26)', async () => {
    const active = new Set<number>()
    let nextId = 1
    let unrefCount = 0
    const clock = {
      now: () => 0,
      setTimeout: (callback: () => void, _ms: number) => {
        const id = nextId++
        active.add(id)
        void callback
        return { id, unref: () => { unrefCount++ } }
      },
      clearTimeout: (handle: unknown) => {
        if (handle && typeof handle === 'object' && 'id' in handle) active.delete((handle as { id: number }).id)
      }
    }
    const { spawn, last } = fakeSpawn(backend => {
      backend.stdin.on('finish', () => { backend.exit(0) })
    })
    const connection = new BackendConnection({ command: 'fake', args: [], cwd: process.cwd(), packaged: false }, 1, { spawn, clock })
    connections.push(connection)
    await connection.ready
    expect(last()).toBeDefined()
    await connection.close(60_000)
    expect(active.size).toBe(0)
    expect(unrefCount).toBeGreaterThanOrEqual(1)
  })
})
