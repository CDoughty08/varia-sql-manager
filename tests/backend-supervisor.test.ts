import { afterEach, describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { BackendState, QueryEvent } from '../src/shared/contracts'
import { FrameKind, encodeFrame } from '../src/shared/ipc/wire/frames'
import { encodeControl } from '../src/shared/ipc/wire/msgpack'
import { BackendSupervisor, type SupervisorDeps, firstLaunchWaitMs } from '../src/main/backend/supervisor'
import { BackendError, sentences } from '../src/main/backend/errors'
import { queryHintLimits } from '../src/shared/query-hints/facts'
import { describeLimits } from '../src/shared/query-hints/describe'
import type { LiveEvent } from '../src/shared/live/schema'
import { backendSpawnSpec, resultMemoryEnvironment } from '../src/main/backend/spawn-spec'
import { fakeSpawn, manualClock, settle, type FakeBackend } from './fixtures/fake-process'

const supervisors: BackendSupervisor[] = []
const directories: string[] = []
afterEach(async () => {
  await Promise.all(supervisors.splice(0).map(value => value.stop()))
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})
const fakeNode = { command: process.execPath, args: ['--disable-warning=ExperimentalWarning', resolve('tests/fixtures/backend.mjs')], cwd: process.cwd() }

/** A supervisor over the real fake backend process (tests/fixtures/backend.mjs). */
function supervisor(mode: string, packaged = false): BackendSupervisor {
  const value = new BackendSupervisor({ ...fakeNode, args: [...fakeNode.args, mode], packaged })
  supervisors.push(value)
  return value
}
/** A supervisor over in-process FakeBackends on a manual clock, with every state it publishes. */
function simulated(o: { configure?: (backend: FakeBackend, index: number) => void; deps?: SupervisorDeps } = {}) {
  const { clock, advance, jump, now } = manualClock()
  const processes = fakeSpawn(o.configure)
  const value = new BackendSupervisor({ command: 'fake', args: [], cwd: process.cwd(), packaged: false }, { clock, spawn: processes.spawn, ...o.deps })
  supervisors.push(value)
  const states: BackendState[] = []
  value.onState(state => states.push(state))
  const statuses = () => states.map(state => state.status === 'failed' ? `failed:${state.reason}` : state.status === 'stopped' ? 'stopped' : `${state.status}:${state.generation}`)
  return { value, clock, advance, jump, now, states, statuses, backends: processes.backends, last: processes.last }
}

const pidOf = async (value: BackendSupervisor) => (await value.request('system.health', {}) as unknown as { pid: number }).pid
const exited = (pid: number) => { try { process.kill(pid, 0); return false } catch { return true } }
async function failure(promise: Promise<unknown>): Promise<BackendError> {
  try { await promise } catch (error) { if (error instanceof BackendError) return error; throw error }
  throw new Error('The request succeeded.')
}
const options = { server: 'sql.example', database: '', authentication: 'sql' as const, username: 'reader', password: 'secret', trustServerCertificate: true }
const query = (sessionId: string) => ({ connectionId: 'c', sessionId, database: 'master', sql: 'SELECT 1', queryId: crypto.randomUUID(), maxRows: 1000, timeoutSeconds: 0 })

describe('BackendSupervisor over the fake backend process', () => {
  it('starts once and queues requests made while the backend starts', async () => {
    const value = supervisor('echo')
    value.start()
    value.start()
    expect(value.state).toEqual({ status: 'starting', generation: 1 })
    const pids = await Promise.all([pidOf(value), pidOf(value)])
    expect(value.state).toMatchObject({ status: 'ready', generation: 1, pid: value.current!.pid })
    expect(pids).toEqual([value.current!.pid, value.current!.pid])
  })
  it('a reload ends the old process and starts the next generation at once', async () => {
    const value = supervisor('echo')
    const before = await pidOf(value)
    await value.restart('reload')
    expect(exited(before)).toBe(true)
    const after = await pidOf(value)
    expect(after).not.toBe(before)
    expect(value.current!.generation).toBe(2)
  })
  it('fails requests pending on the reloaded generation and never re-sends them', async () => {
    const value = supervisor('silent')
    const abandoned = failure(value.request('system.health', {}))
    await value.current!.ready
    await value.restart('reload')
    expect(await abandoned).toMatchObject({ code: 'BACKEND_LOST', message: sentences.reloaded })
    await value.current!.ready
    expect(value.current!.pendingCount).toBe(0)
  })
  it('explains a backend that cannot be started, in development and packaged wording, without retrying', async () => {
    for (const packaged of [false, true]) {
      const value = new BackendSupervisor({ command: 'varia-command-that-does-not-exist', args: [], cwd: process.cwd(), packaged })
      supervisors.push(value)
      const message = packaged ? sentences.spawnPackaged : sentences.spawnDevelopment
      expect(await failure(value.request('system.health', {}))).toMatchObject({ code: 'BACKEND_UNAVAILABLE', message })
      expect(value.state).toMatchObject({ status: 'failed', reason: 'spawn', message })
      expect(await failure(value.request('system.health', {}))).toMatchObject({ code: 'BACKEND_UNAVAILABLE', message })
      expect(value.current).toBeUndefined()
    }
  })
  it('explains a missing development build without starting dotnet, and starts once it is built', async () => {
    const root = await mkdtemp(join(tmpdir(), 'varia-no-build-'))
    directories.push(root)
    const spec = backendSpawnSpec({ packaged: false, root, resourcesPath: root, platform: process.platform, smokeTest: false })
    // dotnet without the dll starts, prints to stdout and exits: before the check that read as three crashes.
    const processes = fakeSpawn()
    const value = new BackendSupervisor(spec, { spawn: processes.spawn })
    supervisors.push(value)
    const statuses: string[] = []
    value.onState(state => statuses.push(state.status))
    expect(await failure(value.request('system.health', {}))).toMatchObject({ code: 'BACKEND_UNAVAILABLE', message: sentences.spawnDevelopment })
    expect(value.state).toMatchObject({ status: 'failed', reason: 'spawn', message: sentences.spawnDevelopment })
    expect((value.state as { details: string }).details).toContain('Last loss: generation 1, spawn (ENOENT (Varia.Backend.dll))')
    expect(statuses).toEqual(['failed'])
    expect(processes.backends).toHaveLength(0)
    await mkdir(dirname(spec.requires!), { recursive: true })
    await writeFile(spec.requires!, '')
    await value.restart('manual')
    await expect.poll(() => value.state.status).toBe('ready')
    expect(processes.backends).toHaveLength(1)
  })
  it('explains a backend from a different build without retrying', async () => {
    const value = supervisor('v1')
    const message = 'The SQL backend is from a different build (protocol 1, expected 2). Run npm run backend:build, then restart.'
    expect(await failure(value.request('system.health', {}))).toMatchObject({ code: 'BACKEND_UNAVAILABLE', message })
    expect(value.state).toMatchObject({ status: 'failed', reason: 'incompatible', message })
    expect((value.state as { details: string }).details).toContain('Last loss: generation 1, incompatible (protocol 1, expected 2)')
  })
  it('stop fails pending and later requests with the closing sentence', async () => {
    const value = supervisor('silent')
    const pending = failure(value.request('system.health', {}))
    await value.current!.ready
    const pid = value.current!.pid!
    await value.stop()
    expect(await pending).toMatchObject({ code: 'BACKEND_UNAVAILABLE', message: sentences.closing })
    expect(await failure(value.request('system.health', {}))).toMatchObject({ code: 'BACKEND_UNAVAILABLE', message: sentences.closing })
    expect(exited(pid)).toBe(true)
    expect(value.state).toEqual({ status: 'stopped' })
  })
})

describe('BackendSupervisor restarts', () => {
  it('tells a BigQuery run lost with the backend that its job carries on', async () => {
    const { value, backends } = simulated({ deps: { policy: { breakerLosses: 10 } } })
    const connected = await value.request('connections.connect', { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', credential: { source: 'metadata' } } as never) as { id: string }
    backends[0].answer = false
    const run = failure(value.request('query.execute', { ...query('tab-1'), connectionId: connected.id } as never))
    const attach = failure(value.request('query.attach', { connectionId: connected.id } as never))
    await settle()
    backends[0].exit(1)
    expect(await run).toMatchObject({ code: 'BACKEND_LOST', message: sentences.lostBigQuery })
    expect(await attach).toMatchObject({ code: 'BACKEND_LOST', message: sentences.lostBigQuery })
    expect(sentences.lostBigQuery).not.toContain('SQL Server')
  })
  it('replaces an exited backend after 0, 1 and 2 s, losing its connections and running queries', async () => {
    const { value, advance, statuses, states, backends } = simulated({ deps: { policy: { breakerLosses: 10 } } })
    const connection = await value.request('connections.connect', options)
    expect(connection).toMatchObject({ id: 'connection-1-1', generation: 1 })
    expect(value.connectionCount()).toBe(1)
    backends[0].answer = false
    const script = failure(value.request('query.execute', { ...query('tab-1'), connectionId: connection.id }))
    await settle()
    backends[0].exit(1)
    expect(await script).toMatchObject({ code: 'BACKEND_LOST', message: sentences.lostQuery })
    expect(sentences.lostQuery).toContain('SQL Server rolls back')
    expect(states.at(-1)).toMatchObject({ status: 'restarting', generation: 1, retryInMs: 0, lost: { generation: 1, reason: 'exit', connections: 1, queries: 1 } })
    expect((states.at(-1) as { details?: string }).details).toContain('Status: restarting (exit)')
    expect((states.at(-1) as { details?: string }).details).toContain('Last loss: generation 1, exit')
    expect(value.connectionCount()).toBe(0)
    expect(value.isLostConnection(connection.id)).toBe(true)
    await advance(0)
    expect(value.state).toMatchObject({ status: 'ready', generation: 2 })
    // The lost id is refused before anything is written; cleanup for it is answered locally.
    expect(await failure(value.request('databases.list', { connectionId: connection.id }))).toMatchObject({ code: 'CONNECTION_LOST', message: sentences.connectionLost })
    await expect(value.request('connections.disconnect', { connectionId: connection.id })).resolves.toEqual({ disconnected: false })
    await expect(value.request('query.session.close', { sessionId: 'tab-1' })).resolves.toEqual({ closed: false })
    expect(backends[1].requests).toEqual([])
    for (const [index, delay] of [[1, 1000], [2, 2000], [3, 2000]] as const) {
      backends[index].exit(null, 'SIGKILL')
      await settle()
      expect(value.state).toMatchObject({ status: 'restarting', generation: index + 1, retryInMs: delay })
      await advance(delay - 1)
      expect(value.state.status).toBe('restarting')
      await advance(1)
      expect(value.state).toMatchObject({ status: 'ready', generation: index + 2 })
    }
    expect(statuses().slice(0, 6)).toEqual(['starting:1', 'ready:1', 'restarting:1', 'starting:2', 'ready:2', 'restarting:2'])
  })
  it('trips the breaker on the third unexpected loss within 120 s; a manual restart resets it', async () => {
    const { value, advance, backends, last } = simulated()
    await value.request('system.health', {})
    for (const delay of [0, 1000]) { last().exit(1); await advance(delay) }
    expect(value.state).toMatchObject({ status: 'ready', generation: 3 })
    last().stderr.write(Array.from({ length: 40 }, (_, index) => `varia-backend: line ${index}`).join('\n') + '\n' + 'x'.repeat(600) + '\n')
    await settle()
    last().exit(70)
    await settle()
    expect(value.state).toMatchObject({ status: 'failed', reason: 'crashLoop', message: sentences.crashLoop, lost: { generation: 3, reason: 'exit', connections: 0, queries: 0 } })
    const details = (value.state as { details: string }).details
    expect(details).toContain('Status: failed (crashLoop)')
    expect(details).toContain('Exit code: 70; signal: none')
    expect(details).toContain('Losses in the last 120 s: 3')
    expect(details).toContain('Runtime: .NET fake')
    // The stderr ring keeps the last 32 lines of at most 512 characters.
    expect(details).not.toContain('line 8\n')
    expect(details).toContain('varia-backend: line 9\n')
    expect(details.endsWith('  ' + 'x'.repeat(512))).toBe(true)
    expect(details).not.toContain('x'.repeat(513))
    await advance(60_000)
    expect(backends).toHaveLength(3)
    expect(await failure(value.request('system.health', {}))).toMatchObject({ code: 'BACKEND_UNAVAILABLE', message: sentences.unavailable })
    await expect(value.request('connections.disconnect', { connectionId: 'any' })).resolves.toEqual({ disconnected: false })
    await expect(value.request('query.session.close', { sessionId: 'any' })).resolves.toEqual({ closed: false })
    expect(await failure(value.request('query.session.state', { sessionId: 'any' }))).toMatchObject({ code: 'SESSION_LOST', message: sentences.sessionEnded })
    await value.restart('reload')
    expect(value.state.status).toBe('failed')
    await value.restart('manual')
    await advance(0)
    expect(value.state).toMatchObject({ status: 'ready', generation: 4 })
    last().exit(1)
    await settle()
    expect(value.state).toMatchObject({ status: 'restarting', retryInMs: 0 })
  })
  it('counts only unexpected losses inside the window, and forgets them after 300 s ready', async () => {
    const { value, advance, last } = simulated()
    await value.request('system.health', {})
    for (let reload = 0; reload < 4; reload++) await value.restart('reload')
    await advance(0)
    expect(value.state).toMatchObject({ status: 'ready', generation: 5 })
    last().exit(1)
    await advance(130_000)
    last().exit(1)
    await settle()
    // The first loss left the window, so this is the second inside it, with the second delay.
    expect(value.state).toMatchObject({ status: 'restarting', retryInMs: 1000 })
    await advance(1000)
    await advance(300_000)
    last().exit(1)
    await settle()
    expect(value.state).toMatchObject({ status: 'restarting', retryInMs: 0 })
  })
  it('never writes a request to a generation other than the one it was bound to', async () => {
    const { value, advance, backends } = simulated({ configure: (backend, index) => { backend.hello = index !== 0 } })
    // Generation 1 never says HELLO, so these wait in its queue and must die with it.
    const queued = [failure(value.request('databases.list', { connectionId: 'x' })), failure(value.request('system.health', {}))]
    await settle()
    backends[0].exit(1)
    expect((await Promise.all(queued)).map(error => error.code)).toEqual(['BACKEND_LOST', 'BACKEND_LOST'])
    await advance(0)
    await value.request('system.health', {})
    // Generation 2 ends; requests made while the restart is pending are bound to generation 3.
    backends[1].exit(1)
    await settle()
    expect(value.state).toMatchObject({ status: 'restarting', retryInMs: 1000 })
    const later = value.request('databases.list', { connectionId: 'y' })
    await advance(1000)
    await expect(later).resolves.toEqual({ method: 'databases.list' })
    expect(backends[0].requests).toEqual([])
    expect(backends[1].requests.map(request => request.method)).toEqual(['system.health'])
    expect(backends[2].requests.map(request => [request.generation, request.method])).toEqual([[3, 'databases.list']])
  })
  it('tracks a session opened by session estimation through backend restart without tracking isolated estimates', async () => {
    const { value, advance } = simulated()
    const connection = await value.request('connections.connect', options)
    const args = { connectionId: connection.id, sessionId: 'estimate-tab', requestId: 'estimate-request', database: 'master', sql: 'SELECT 1' }
    await value.request('plans.estimate', { ...args, mode: 'session' })
    await value.request('plans.estimate', { ...args, sessionId: 'isolated-tab' })
    await value.restart('manual')
    await advance(0)
    expect(await failure(value.request('query.session.state', { sessionId: 'estimate-tab' }))).toMatchObject({ code: 'SESSION_LOST' })
    await expect(value.request('query.session.close', { sessionId: 'estimate-tab' })).resolves.toEqual({ closed: false })
    // An isolated request never claimed a query session in the retired generation.
    await expect(value.request('query.session.state', { sessionId: 'isolated-tab' })).resolves.toEqual({ method: 'query.session.state' })
  })
  it('restarts on request: the old generation closes and its sessions are answered locally', async () => {
    const { value, advance, backends, states } = simulated()
    const connection = await value.request('connections.connect', options)
    await value.request('query.execute', { ...query('tab-1'), connectionId: connection.id })
    await value.restart('manual')
    expect(backends[0].alive).toBe(false)
    expect(states.find(state => state.status === 'restarting')).toEqual({ status: 'restarting', generation: 1, retryInMs: 0, lost: { generation: 1, reason: 'manual', connections: 1, queries: 0 } })
    await advance(0)
    expect(value.state).toMatchObject({ status: 'ready', generation: 2 })
    // Its transaction ended with it: reading its state answers locally that the session was lost.
    expect(await failure(value.request('query.session.state', { sessionId: 'tab-1' }))).toMatchObject({ code: 'SESSION_LOST', message: sentences.sessionEnded })
    await expect(value.request('query.session.close', { sessionId: 'tab-1' })).resolves.toEqual({ closed: false })
    await value.request('query.execute', { ...query('tab-1'), connectionId: 'new' })
    await value.request('query.session.close', { sessionId: 'tab-1' })
    expect(backends[1].requests.map(request => request.method)).toEqual(['query.execute', 'query.session.close'])
  })
  it('ends idle BigQuery sessions before a restart and a stop, with the kept tab job keys, and only when a BigQuery handle is open', async () => {
    const failed: number[] = []
    let keep: readonly string[] | undefined
    const { value, advance, backends } = simulated({ configure: backend => { backend.failedAborts = 2 }, deps: { keepJobKeys: () => keep, onFailedAborts: count => failed.push(count) } })
    const sqlServer = await value.request('connections.connect', options)
    // No BigQuery handle: a restart sends nothing first.
    await value.restart('manual')
    await advance(0)
    expect(backends[0].requests.map(request => request.method)).toEqual(['connections.connect'])
    await value.request('connections.connect', { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', credential: { source: 'metadata' } } as never)
    await value.restart('reload')
    await advance(0)
    expect(backends[1].requests.map(request => [request.method, request.params])).toEqual([['connections.connect', expect.anything()], ['bigquery.endIdleSessions', {}]])
    expect(failed).toEqual([2])
    expect(backends[1].alive).toBe(false)
    expect(sqlServer.id).toBeTruthy()
    // A quit keeps two tabs: their keys go with the stop's call, which reaches the backend before stdin ends.
    await value.request('connections.connect', { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', credential: { source: 'metadata' } } as never)
    keep = ['11111111-1111-4111-8111-111111111111']
    await value.stop()
    expect(backends[2].requests.at(-1)).toEqual(expect.objectContaining({ method: 'bigquery.endIdleSessions', params: { keepJobKeys: keep } }))
    // A stop's failures cannot be shown.
    expect(failed).toEqual([2])
  })
  it('joins a second restart to one waiting for endIdleSessions, launching one backend, and skips the wait for a hung backend', async () => {
    const { value, advance, backends } = simulated({ configure: backend => { backend.held.add('bigquery.endIdleSessions') } })
    const connected = await value.request('connections.connect', { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', credential: { source: 'metadata' } } as never) as { id: string }
    await value.request('query.execute', { connectionId: connected.id, sessionId: '33333333-3333-4333-8333-333333333333', queryId: '44444444-4444-4444-8444-444444444444', sql: 'SELECT 1', maxRows: 1, maxResultSets: 1 } as never)
    const first = value.restart('manual')
    await advance(0)
    const ending = backends[0].requests.find(request => request.method === 'bigquery.endIdleSessions')!
    expect(ending).toBeDefined()
    // A Reload while the aborts run: it waits for the same restart.
    const second = value.restart('reload')
    await advance(0)
    expect(backends).toHaveLength(1)
    // A tab closing meanwhile reaches its session in the generation being ended (Cancel the job is carried out there).
    const closing = value.request('query.session.close', { sessionId: '33333333-3333-4333-8333-333333333333', cancelJob: true } as never)
    await advance(0)
    expect(backends[0].requests.at(-1)).toEqual(expect.objectContaining({ method: 'query.session.close', params: { sessionId: '33333333-3333-4333-8333-333333333333', cancelJob: true } }))
    await expect(closing).resolves.toEqual({ closed: true })
    // So does Stop (or Leave it running) on a run of that generation.
    const stopping = value.request('query.cancel', { queryId: '44444444-4444-4444-8444-444444444444' } as never)
    await advance(0)
    expect(backends[0].requests.at(-1)).toEqual(expect.objectContaining({ method: 'query.cancel' }))
    expect(backends).toHaveLength(1)
    void stopping.catch(() => undefined)
    // A Stop for a run queued for the next backend waits for it rather than reach the old one; so does a run on a new
    // connection, while one on the old backend's connection is lost with it.
    const newConnection = value.request('connections.connect', { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', credential: { source: 'metadata' } } as never)
    const oldRun = failure(value.request('query.execute', { connectionId: connected.id, sessionId: '66666666-6666-4666-8666-666666666666', queryId: '77777777-7777-4777-8777-777777777777', sql: 'SELECT 1', maxRows: 1, maxResultSets: 1 } as never))
    const queued = value.request('query.cancel', { queryId: '55555555-5555-4555-8555-555555555555' } as never)
    await advance(0)
    expect(backends[0].requests.filter(request => request.method === 'query.cancel')).toHaveLength(1)
    void queued.catch(() => undefined)
    // A Restart Backend that joins it still resets the crash breaker.
    const breaker = value as unknown as { attempts: number, losses: number[] }
    breaker.attempts = 3; breaker.losses = [1, 2]
    const third = value.restart('manual')
    expect([breaker.attempts, breaker.losses]).toEqual([0, []])
    backends[0].respond(ending)
    await Promise.all([first, second, third])
    await advance(0)
    expect(backends).toHaveLength(2)
    expect(await oldRun).toMatchObject({ code: 'CONNECTION_LOST' })
    await newConnection
    await advance(0)
    expect(backends[1].requests.map(request => request.method)).toEqual(expect.arrayContaining(['connections.connect', 'query.cancel']))
    expect(backends[1].requests.map(request => request.method)).not.toContain('query.execute')
    expect(value.state).toMatchObject({ status: 'ready', generation: 2 })
    // An unresponsive backend is restarted at once, without asking it to end sessions.
    await value.request('connections.connect', { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', credential: { source: 'metadata' } } as never)
    ;(value as unknown as { snapshot: unknown }).snapshot = { status: 'unresponsive', generation: 2, silentMs: 30_000 }
    await value.restart('manual')
    await advance(0)
    expect(backends[1].requests.map(request => request.method)).not.toContain('bigquery.endIdleSessions')
    expect(backends).toHaveLength(3)
  })
  it('stop closes stdin, then kills a backend that does not exit within the grace period', async () => {
    const { value, advance, last } = simulated({ configure: backend => { backend.exitOnEnd = false } })
    await value.request('system.health', {})
    const stopping = value.stop()
    // Quitting stops it again (window closed, then will-quit): the second call waits for the same kill.
    let again = false
    void value.stop().then(() => { again = true })
    await advance(1999)
    expect(last().alive).toBe(true)
    expect(again).toBe(false)
    await advance(1)
    await stopping
    expect(last().signals).toEqual(['SIGKILL'])
    expect(again).toBe(true)
    expect(value.state).toEqual({ status: 'stopped' })
  })
  it('stop also waits for a generation that a restart is still closing, and kills it', async () => {
    // Restart now is offered when a backend is wedged; quitting right after must not leave that backend running.
    const { value, advance, backends } = simulated({ configure: (backend, index) => { backend.exitOnEnd = index !== 0 } })
    await value.request('system.health', {})
    const restarting = value.restart('manual')
    await advance(0)
    expect(value.state).toMatchObject({ status: 'ready', generation: 2 })
    let stopped = false
    const stopping = value.stop().then(() => { stopped = true })
    await advance(1999)
    expect(backends[1].alive).toBe(false)
    expect(backends[0].alive).toBe(true)
    expect(stopped).toBe(false)
    await advance(1)
    await stopping
    await restarting
    expect(backends[0].signals).toEqual(['SIGKILL'])
  })
  it('Copy details includes a crash line that reaches stderr after the GOAWAY', async () => {
    const { value, advance, last, states } = simulated()
    await value.request('system.health', {})
    for (const delay of [0, 1000]) { last().exit(1); await advance(delay) }
    const backend = last()
    // The backend writes the line before its GOAWAY, but on another pipe: main reads it only after the loss.
    backend.stderr.pause()
    backend.stderr.write('varia-backend: unhandled InvalidOperationException at SqlService.Run\n')
    backend.send(FrameKind.GOAWAY, 0, 0, { code: 'BACKEND_CRASH', message: 'InvalidOperationException' })
    backend.stderr.resume()
    await settle()
    expect(value.state).toMatchObject({ status: 'failed', reason: 'crashLoop', lost: { generation: 3, reason: 'crash' } })
    const failed = states.filter(state => state.status === 'failed') as { details: string }[]
    expect(failed[0].details).not.toContain('InvalidOperationException')
    expect((value.state as { details: string }).details).toContain('  varia-backend: unhandled InvalidOperationException at SqlService.Run')
  })
  it('attaches details on a single unexpected crash and updates them when late stderr arrives after GOAWAY', async () => {
    const { value, advance, last, states } = simulated({ deps: { policy: { delaysMs: [1000, 2000] } } })
    await value.request('system.health', {})
    const backend = last()
    backend.stderr.pause()
    backend.stderr.write('varia-backend: single crash diagnostic line\n')
    backend.send(FrameKind.GOAWAY, 0, 0, { code: 'BACKEND_CRASH', message: 'Boom' })
    backend.stderr.resume()
    await settle()
    const restartingStates = states.filter(state => state.status === 'restarting') as { details?: string }[]
    expect(restartingStates[0]?.details).toContain('Status: restarting (crash)')
    expect(restartingStates[0]?.details).toContain('Last loss: generation 1, crash')
    expect(restartingStates[0]?.details).not.toContain('single crash diagnostic line')
    expect((value.state as { details?: string }).details).toContain('  varia-backend: single crash diagnostic line')
    await advance(1000)
    expect(value.state).toMatchObject({ status: 'ready', generation: 2 })
    expect(value.diagnostics()).toContain('Status: ready')
    expect(value.diagnostics()).toContain('  varia-backend: single crash diagnostic line')
  })
  it('diagnostics() reports live runtime, OS, uptime, and stderr on a healthy session before any crash', async () => {
    const { value, advance, last } = simulated()
    await value.request('system.health', {})
    last().stderr.write('varia-backend: healthy startup diagnostic\n')
    await advance(2500)
    const report = value.diagnostics()
    expect(report).toContain('Status: ready')
    expect(report).toContain('Last loss: none')
    expect(report).toContain('Runtime: .NET fake')
    expect(report).toContain('OS: fake OS')
    expect(report).toContain('Uptime: 2.5 s')
    expect(report).toContain('  varia-backend: healthy startup diagnostic')
  })
})

describe('BackendSupervisor providers', () => {
  it('scopes Describe to a live generation, caps pending requests and rejects oversized frames', async () => {
    const { value, backends } = simulated({ configure: backend => backend.held.add('language.describeOutput') })
    const send = (connectionId: string, generation: number) => value.request('language.describeOutput', {
      connectionId, generation, requestId: crypto.randomUUID(), sessionId: crypto.randomUUID(), bindingRevision: 0,
      database: 'master', text: 'SELECT 1', version: 1
    })
    expect(await failure(send('old', 1))).toMatchObject({ code: 'CONNECTION_LOST' })
    expect(backends).toHaveLength(0)
    const connection = await value.request('connections.connect', { ...options, provider: 'sqlserver' })
    const generation = value.readyGeneration!
    expect(await failure(send('forged', generation))).toMatchObject({ code: 'UNSUPPORTED_PROVIDER' })
    expect(await failure(send(connection.id, generation + 1))).toMatchObject({ code: 'CONNECTION_LOST' })
    const one = failure(send(connection.id, generation)), two = failure(send(connection.id, generation))
    expect(await failure(send(connection.id, generation))).toMatchObject({ code: 'TOO_MANY_REQUESTS' })
    await settle()
    const backend = backends[0], requests = backend.requests.filter(call => call.method === 'language.describeOutput')
    expect(requests).toHaveLength(2)
    for (const call of requests) backend.send(FrameKind.RESPONSE, call.id, 0, { result: 'x'.repeat(describeLimits.responseBytes - 16) })
    expect(await one).toMatchObject({ code: 'STREAM_PROTOCOL' })
    expect(await two).toMatchObject({ code: 'STREAM_PROTOCOL' })
  })
  it('keeps the global queryHints cap through cancellation, bounds the whole frame and releases on generation loss', async () => {
    const { value, backends } = simulated({ configure: backend => backend.held.add('language.queryHints') })
    const send = () => value.request('language.queryHints', {
      documentId: crypto.randomUUID(), requestId: crypto.randomUUID(), version: 1, text: 'SELECT 1',
      context: { providerId: 'bigquery' }, families: ['outputType']
    })
    const first = failure(send()), second = failure(send())
    expect(await failure(send())).toMatchObject({ code: 'TOO_MANY_REQUESTS' })
    await value.current!.ready
    await settle()
    const backend = backends[0]
    const [request] = backend.requests
    value.cancel(1, request.id, 1)
    expect(await failure(send())).toMatchObject({ code: 'TOO_MANY_REQUESTS' })
    expect(backend.requests).toHaveLength(2)
    // An otherwise decodable answer fits the body budget, but exceeds it with the 16-byte frame header.
    const envelope = { result: 'x'.repeat(queryHintLimits.responseBytes - 16) }
    expect(encodeControl(envelope).length).toBeLessThan(queryHintLimits.responseBytes)
    backend.send(FrameKind.RESPONSE, request.id, 0, envelope)
    expect(await first).toMatchObject({ code: 'STREAM_PROTOCOL' })
    const third = failure(send())
    await settle()
    expect(backend.requests).toHaveLength(3)
    await value.restart('manual')
    expect(await second).toMatchObject({ code: 'BACKEND_LOST' })
    expect(await third).toMatchObject({ code: 'BACKEND_LOST' })
    backends[1].held.clear()
    await expect(send()).resolves.toMatchObject({ method: 'language.queryHints' })
  })
  it('refuses a method for another engine before sending it or starting a backend, and forgets a handle\'s engine on disconnect', async () => {
    const { value, backends } = simulated()
    const refused = await failure(value.request('connections.preview', { ...options, provider: 'bigquery' } as never))
    expect(refused).toMatchObject({ code: 'UNSUPPORTED_PROVIDER', message: sentences.unsupportedProvider })
    expect(backends).toEqual([])
    const connection = await value.request('connections.connect', { ...options, provider: 'sqlserver' })
    await expect(value.request('databases.list', { connectionId: connection.id })).resolves.toEqual({ method: 'databases.list' })
    // Main's record of what each connect opened, from the connect's options: a BigQuery connect opens a BigQuery handle.
    const providers = (value as unknown as { providers: Map<string, string> }).providers
    expect(providers.get(connection.id)).toBe('sqlserver')
    const bigQuery = await value.request('connections.connect', { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', credential: { source: 'metadata' } } as never)
    expect(providers.get(bigQuery.id)).toBe('bigquery')
    // databases.list serves both engines (BigQuery's datasets); tables.columns is SQL Server's alone.
    await expect(value.request('databases.list', { connectionId: bigQuery.id })).resolves.toEqual({ method: 'databases.list' })
    expect(await failure(value.request('tables.columns', { connectionId: bigQuery.id, database: 'sales', schema: 'dbo', name: 'orders' }))).toMatchObject({ code: 'UNSUPPORTED_PROVIDER' })
    // Object Explorer's tree serves both engines; Peek is SQL Server's.
    expect(await failure(value.request('explorer.peek', { connectionId: bigQuery.id, requestId: crypto.randomUUID(), node: { type: 'server' } } as never))).toMatchObject({ code: 'UNSUPPORTED_PROVIDER' })
    // Execute serves both engines, but main refuses each engine the other's options before sending.
    expect(await failure(value.request('query.execute', { connectionId: bigQuery.id, requestId: crypto.randomUUID(), sql: 'SELECT 1', includeActualPlan: true } as never))).toMatchObject({ code: 'UNSUPPORTED_PROVIDER', message: sentences.unsupportedOptions })
    expect(await failure(value.request('query.execute', { connectionId: connection.id, requestId: crypto.randomUUID(), sql: 'SELECT 1', database: 'master', dataset: 'varia_fixture' } as never))).toMatchObject({ code: 'UNSUPPORTED_PROVIDER', message: sentences.unsupportedOptions })
    expect(await failure(value.request('query.execute', { connectionId: connection.id, requestId: crypto.randomUUID(), sql: 'SELECT 1', preview: { project: 'varia-alpha', dataset: 'sales', table: 'orders' } } as never))).toMatchObject({ code: 'UNSUPPORTED_PROVIDER', message: sentences.unsupportedOptions })
    // A method declared for both engines that names no connection is C#'s to check.
    await expect(value.request('results.close', { resultIds: [1] })).resolves.toEqual({ method: 'results.close' })
    expect(backends[0].requests.map(request => request.method)).toEqual(['connections.connect', 'databases.list', 'connections.connect', 'databases.list', 'results.close'])
    await value.request('connections.disconnect', { connectionId: bigQuery.id })
    expect(providers.has(bigQuery.id)).toBe(false)
    await value.request('connections.disconnect', { connectionId: connection.id })
    expect(providers.has(connection.id)).toBe(false)
  })
})

describe('BackendSupervisor liveness', () => {
  it('reports a live but silent backend as unresponsive and never kills it', async () => {
    const { value, advance, backends, statuses } = simulated()
    await value.request('system.health', {})
    backends[0].pong = false
    await advance(14_000)
    expect(value.state.status).toBe('ready')
    await advance(2000)
    expect(value.state).toMatchObject({ status: 'unresponsive', generation: 1 })
    expect((value.state as { silentMs: number }).silentMs).toBeGreaterThanOrEqual(15_000)
    await advance(10 * 60_000)
    expect(value.state.status).toBe('unresponsive')
    expect(backends).toHaveLength(1)
    expect(backends[0].alive).toBe(true)
    expect(backends[0].signals).toEqual([])
    // Any frame shows it is alive again.
    backends[0].pong = true
    await advance(6000)
    expect(value.state).toMatchObject({ status: 'ready', generation: 1 })
    expect(statuses()).toEqual(['starting:1', 'ready:1', 'unresponsive:1', 'ready:1'])
  })
  it('lets the user replace an unresponsive backend', async () => {
    const { value, advance, backends } = simulated()
    await value.request('system.health', {})
    backends[0].pong = false
    await advance(16_000)
    expect(value.state.status).toBe('unresponsive')
    await value.restart('manual')
    await advance(0)
    expect(value.state).toMatchObject({ status: 'ready', generation: 2 })
    expect(backends[0].alive).toBe(false)
  })
  it('does not count time when main itself stalled', async () => {
    const { value, advance, jump, backends } = simulated()
    await value.request('system.health', {})
    backends[0].pong = false
    await advance(10_000)
    // A synchronous dialog blocks main for 30 s: no timer runs, then every overdue one runs late.
    jump(30_000)
    await advance(1)
    expect(value.state.status).toBe('ready')
    await advance(14_000)
    expect(value.state.status).toBe('ready')
    await advance(2000)
    expect(value.state.status).toBe('unresponsive')
  })
  it('keeps warning after a sleep or a stall until the backend sends a frame', async () => {
    const power = new EventEmitter()
    const { value, advance, jump, backends } = simulated({ deps: { power } })
    await value.request('system.health', {})
    backends[0].pong = false
    await advance(16_000)
    expect(value.state.status).toBe('unresponsive')
    power.emit('suspend')
    await advance(5000)
    power.emit('resume')
    await advance(1000)
    expect(value.state.status).toBe('unresponsive')
    jump(5000)
    await advance(1)
    expect(value.state.status).toBe('unresponsive')
    await advance(20_000)
    expect(value.state.status).toBe('unresponsive')
    backends[0].pong = true
    await advance(6000)
    expect(value.state).toMatchObject({ status: 'ready', generation: 1 })
  })
  it('pauses while the computer sleeps', async () => {
    const power = new EventEmitter()
    const { value, advance, backends } = simulated({ deps: { power } })
    await value.request('system.health', {})
    backends[0].pong = false
    power.emit('suspend')
    await advance(60_000)
    expect(value.state.status).toBe('ready')
    power.emit('resume')
    await advance(14_000)
    expect(value.state.status).toBe('ready')
    await advance(2000)
    expect(value.state.status).toBe('unresponsive')
  })
})

describe('smoke-test backends', () => {
  it('run only for unpackaged smoke tests, under an absolute node', () => {
    const base = { packaged: false, root: resolve('app'), resourcesPath: resolve('resources'), platform: process.platform }
    const env = { VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath }
    expect(backendSpawnSpec({ ...base, smokeTest: true, env })).toEqual({ command: process.execPath, args: ['--disable-warning=ExperimentalWarning', join(base.root, 'tests/fixtures/backend.mjs'), 'workbench'], cwd: base.root, packaged: false })
    expect(backendSpawnSpec({ ...base, smokeTest: true, env: { ...env, VARIA_TEST_BACKEND: 'crash-after:2' } }).args.slice(-2)).toEqual(['crash-after', '2'])
    expect(backendSpawnSpec({ ...base, smokeTest: false, env })).toMatchObject({ command: 'dotnet', requires: join(base.root, 'backend/Varia.Backend/bin/Debug/net11.0/Varia.Backend.dll') })
    expect(backendSpawnSpec({ ...base, packaged: true, smokeTest: true, env })).toMatchObject({ args: [], cwd: base.resourcesPath, packaged: true })
    expect(() => backendSpawnSpec({ ...base, smokeTest: true, env: { ...env, VARIA_TEST_NODE: 'node' } })).toThrow('absolute VARIA_TEST_NODE')
  })
  it('gives the backend the result memory limit of the settings, at each launch and once they are read', async () => {
    expect(resultMemoryEnvironment(0)).toEqual({})
    expect(resultMemoryEnvironment(8)).toEqual({ VARIA_RESULT_MEMORY_MIB: '8192' })
    expect(resultMemoryEnvironment(4096)).toEqual({ VARIA_RESULT_MEMORY_MIB: '1048576' })
    for (const value of [-1, 1.5, Number.NaN, '8', undefined, null]) expect(resultMemoryEnvironment(value), String(value)).toEqual({})
    // A limit in the shell's environment is not the user's setting.
    const base = { packaged: false, root: resolve('app'), resourcesPath: resolve('resources'), platform: process.platform, smokeTest: false }
    expect(backendSpawnSpec({ ...base, env: { PATH: '/bin', VARIA_RESULT_MEMORY_MIB: '64' } }).env).not.toHaveProperty('VARIA_RESULT_MEMORY_MIB')
    expect(backendSpawnSpec({ ...base, packaged: true, env: { PATH: '/bin', VARIA_RESULT_MEMORY_MIB: '64' } }).env).not.toHaveProperty('VARIA_RESULT_MEMORY_MIB')
    // Windows reads environment names without regard to case, and so does .NET there.
    expect(backendSpawnSpec({ ...base, env: { PATH: '/bin', varia_result_memory_mib: '64', Varia_Result_Memory_MiB: '64' } }).env).toEqual(backendSpawnSpec({ ...base, env: { PATH: '/bin' } }).env)

    const processes = fakeSpawn()
    const environments: (NodeJS.ProcessEnv | undefined)[] = []
    const spying = ((command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
      environments.push(options.env)
      return (processes.spawn as unknown as (...given: unknown[]) => unknown)(command, args, options)
    }) as unknown as typeof processes.spawn
    let settled!: () => void
    const before = new Promise<void>(resolve => { settled = resolve })
    let limit = 0
    const value = new BackendSupervisor({ command: 'backend', args: [], cwd: '.', env: { PATH: '/bin' }, packaged: true }, {
      spawn: spying,
      before, environment: () => resultMemoryEnvironment(limit)
    })
    supervisors.push(value)
    // Started, and asked something, before the settings are read: nothing is spawned yet, and the request waits.
    value.start()
    const asked = value.request('system.health', {})
    asked.catch(() => {})
    await settle()
    expect(environments).toEqual([])
    // Meanwhile it is starting, not stopped, and a restart or another start is the launch still to come: not a second one.
    expect(value.state).toMatchObject({ status: 'starting', generation: 1 })
    await value.restart('manual')
    await value.restart('reload')
    value.start()
    await settle()
    expect(environments).toEqual([])
    limit = 8
    settled()
    await settle()
    expect(environments).toEqual([{ PATH: '/bin', VARIA_RESULT_MEMORY_MIB: '8192' }])
    expect(processes.backends).toHaveLength(1)
    expect(value.state).toMatchObject({ generation: 1 })
    // What was asked during the wait is answered by that first generation.
    expect(await asked).toMatchObject({ generation: 1 })
    // Once launched, a restart is a restart: the next generation, with the limit as it is then.
    limit = 2
    await value.restart('manual')
    await settle()
    expect(environments).toHaveLength(2)
    expect(environments[1]).toEqual({ PATH: '/bin', VARIA_RESULT_MEMORY_MIB: '2048' })
    expect(value.state).toMatchObject({ generation: 2 })

    // Stopped while it waits: nothing is ever launched, what was asked is refused, and no timer is left running.
    let late!: () => void
    const timing = manualClock()
    const timers = new Set<unknown>()
    const counting = {
      ...timing.clock,
      setTimeout: (run: () => void, ms: number) => { const timer = timing.clock.setTimeout(run, ms); timers.add(timer); return timer },
      clearTimeout: (timer: unknown) => { timers.delete(timer); timing.clock.clearTimeout(timer as never) }
    }
    const stopped = new BackendSupervisor({ command: 'backend', args: [], cwd: '.', env: { PATH: '/bin' }, packaged: true }, { spawn: spying, clock: counting as never, before: new Promise<void>(resolve => { late = resolve }) })
    stopped.start()
    const refused = failure(stopped.request('system.health', {}))
    await settle()
    expect(timers.size).toBe(1)
    await stopped.stop()
    expect(timers.size).toBe(0)
    late()
    await timing.advance(firstLaunchWaitMs)
    expect(environments).toHaveLength(2)
    expect(await refused).toBeDefined()
    // Automatic adds nothing, and a launch that waits for nothing starts at once.
    const plain = new BackendSupervisor({ command: 'backend', args: [], cwd: '.', env: { PATH: '/bin' }, packaged: true }, {
      spawn: spying, environment: () => resultMemoryEnvironment(0)
    })
    supervisors.push(plain)
    plain.start()
    expect(environments.at(-1)).toEqual({ PATH: '/bin' })
    expect(environments).toHaveLength(3)

    // Settings that never arrive do not keep the backend from starting: after the bound it starts without them, once,
    // and a read that settles later launches nothing more.
    const { clock, advance } = manualClock()
    let never!: () => void
    const patient = new BackendSupervisor({ command: 'backend', args: [], cwd: '.', env: { PATH: '/bin' }, packaged: true }, {
      spawn: spying, clock, before: new Promise<void>(resolve => { never = resolve }), environment: () => resultMemoryEnvironment(0)
    })
    supervisors.push(patient)
    patient.start()
    const waiting = patient.request('system.health', {})
    await advance(firstLaunchWaitMs - 1)
    expect(environments).toHaveLength(3)
    await advance(1)
    expect(environments).toHaveLength(4)
    expect(await waiting).toMatchObject({ generation: 1 })
    never()
    await settle()
    expect(environments).toHaveLength(4)
  })
  it('passes the OS locale to the real backend, which dates script headers in it', () => {
    const base = { packaged: false, root: resolve('app'), resourcesPath: resolve('resources'), platform: process.platform, smokeTest: false, env: { PATH: '/bin', VARIA_BACKEND_TEST_HOOKS: '1' } }
    const runtime = { PATH: '/bin' }
    expect(backendSpawnSpec({ ...base, locale: 'de-DE' }).env).toEqual({ ...runtime, VARIA_LOCALE: 'de-DE' })
    expect(backendSpawnSpec({ ...base, packaged: true, locale: 'ja-JP' }).env).toEqual({ ...runtime, VARIA_LOCALE: 'ja-JP' })
    expect(backendSpawnSpec({ ...base, smokeTest: true, locale: 'tr-TR' }).env).toEqual({ ...runtime, VARIA_BACKEND_TEST_HOOKS: '1', VARIA_LOCALE: 'tr-TR' })
    expect(backendSpawnSpec(base).env).toEqual(runtime)
    // The capture hook that fails the index fingerprint reaches only a smoke run's backend, as the other test hooks do.
    const failing = { ...base, env: { ...base.env, VARIA_TEST_FINGERPRINT_FAILS: '1' } }
    expect(backendSpawnSpec({ ...failing, locale: 'de-DE' }).env).toEqual({ ...runtime, VARIA_LOCALE: 'de-DE' })
    expect(backendSpawnSpec({ ...failing, packaged: true, smokeTest: true, locale: 'de-DE' }).env).toEqual({ ...runtime, VARIA_LOCALE: 'de-DE' })
    expect(backendSpawnSpec({ ...failing, smokeTest: true, locale: 'de-DE' }).env).toEqual({ ...runtime, VARIA_BACKEND_TEST_HOOKS: '1', VARIA_TEST_FINGERPRINT_FAILS: '1', VARIA_LOCALE: 'de-DE' })
    // Without an explicit environment the backend still inherits main's, plus the locale.
    const inherited = backendSpawnSpec({ ...base, env: undefined, locale: 'en-GB' }).env!
    expect(inherited.VARIA_LOCALE).toBe('en-GB')
    expect(Object.keys(inherited).filter(key => key !== 'VARIA_LOCALE').length).toBeGreaterThan(0)
  })
  it('the workbench fake records calls by generation and crashes on request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'varia-fake-backend-'))
    directories.push(directory)
    const value = new BackendSupervisor({ ...fakeNode, args: [...fakeNode.args, 'workbench'], env: { ...process.env, VARIA_TEST_BACKEND_DIR: directory }, packaged: false })
    supervisors.push(value)
    const connection = await value.request('connections.connect', options)
    expect(connection).toMatchObject({ server: 'sql.example', generation: 1 })
    await writeFile(join(directory, 'crash-next'), '')
    expect(await failure(value.request('query.execute', { ...query('tab-1'), connectionId: connection.id }))).toMatchObject({ code: 'BACKEND_LOST', message: sentences.lostQuery })
    expect(value.state).toMatchObject({ status: 'restarting', lost: { generation: 1, reason: 'crash', connections: 1, queries: 1 } })
    await expect.poll(() => value.state, { timeout: 10_000 }).toMatchObject({ status: 'ready', generation: 2 })
    const calls = (await readFile(join(directory, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { generation: number; method: string; params: { password?: string } })
    expect(calls.map(call => [call.generation, call.method])).toEqual([[1, 'connections.connect'], [1, 'query.execute']])
    expect(calls[0].params.password).toBe('<redacted>')
  })
  it('the workbench fake\'s password-check server takes only its password, and the call log never holds a secret', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'varia-fake-backend-'))
    directories.push(directory)
    const value = new BackendSupervisor({ ...fakeNode, args: [...fakeNode.args, 'workbench'], env: { ...process.env, VARIA_TEST_BACKEND_DIR: directory }, packaged: false })
    supervisors.push(value)
    const checked = { ...options, server: 'password-check', password: 'correct-horse-marker' }
    expect(await value.request('connections.connect', checked)).toMatchObject({ server: 'password-check' })
    expect(await value.request('connections.databases', checked)).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'master' })]))
    const { password: _absent, ...withoutPassword } = checked
    for (const params of [{ ...checked, password: 'wrong' }, withoutPassword]) {
      for (const method of ['connections.connect', 'connections.databases'] as const) {
        expect(await failure(value.request(method, params))).toMatchObject({ code: 'SQL_ERROR', message: "Login failed for user 'reader'.", details: { number: 18456, state: 8, class: 14, server: 'password-check' } })
      }
    }
    // A password change on the server: even the right one is refused while the cue exists.
    await writeFile(join(directory, 'reject-passwords'), '')
    expect(await failure(value.request('connections.connect', checked))).toMatchObject({ details: { number: 18456 } })
    const text = await readFile(join(directory, 'calls.jsonl'), 'utf8')
    expect(text).not.toMatch(/correct-horse-marker|wrong/)
    const calls = text.trim().split('\n').map(line => JSON.parse(line) as { params: { password?: string } })
    expect(calls.map(call => call.params.password)).toEqual(['<redacted>', '<redacted>', '<redacted>', '<redacted>', undefined, undefined, '<redacted>'])
    // entra.cache.import (main-only, PR-E) carries a token cache as data: logged as redacted. Sent straight to the process.
    const fake = spawn(fakeNode.command, [...fakeNode.args, 'workbench'], { cwd: fakeNode.cwd, env: { ...process.env, VARIA_TEST_BACKEND_DIR: directory }, stdio: ['pipe', 'pipe', 'inherit'] })
    try {
      fake.stdout.resume()
      fake.stdin.write(encodeFrame(FrameKind.REQUEST, 1, 0, encodeControl({ method: 'entra.cache.import', params: { data: 'token-cache-marker' } })))
      // A cold node start: a loaded Windows runner took more than the default second to log the call.
      await expect.poll(async () => (await readFile(join(directory, 'calls.jsonl'), 'utf8')).includes('entra.cache.import'), { timeout: 10000 }).toBe(true)
    } finally { fake.kill() }
    const log = await readFile(join(directory, 'calls.jsonl'), 'utf8')
    expect(log).not.toContain('token-cache-marker')
    expect(log.trim().split('\n').map(line => JSON.parse(line) as { method: string; params: unknown }).find(call => call.method === 'entra.cache.import')?.params).toEqual({ data: '<redacted>' })
  })
})

describe('BackendSupervisor results', () => {
  it('preserves checked optional run metadata through the strict execution reply validator', async () => {
    const value = supervisor('workbench')
    const info = await value.request('connections.connect', options)
    const request = {
      ...query('tab-1'), connectionId: info.id, sql: 'SELECT\n    a,\n    b\nFROM dbo.SampleColumns\nORDER BY 2',
      runHints: { session: 'initial' as const, schema: true }
    }
    const result = await value.request('query.execute', request)
    expect(result.runProof).toMatchObject({
      queryId: request.queryId, session: 'initial', kind: 'select', start: 0, end: request.sql.length, resultId: result.resultSets[0].resultId,
      schema: [{ ordinal: 1, name: 'a', type: 'int' }, { ordinal: 2, name: 'b', type: 'varchar(96)' }]
    })
  })

  it('stamps the generation on a script\'s results and events, and reads them only from that generation', async () => {
    const value = supervisor('workbench')
    const info = await value.request('connections.connect', options)
    const events: QueryEvent[] = []
    const result = await value.request('query.execute', { ...query('tab-1'), connectionId: info.id }, { onEvent: event => { events.push(event) } })
    expect(result.resultSets).toEqual([expect.objectContaining({ generation: 1, resultId: 1, rowsAvailable: 1, state: 'complete' })])
    // The budget follows the initial results.memory event in this generation.
    expect(result.budget).toMatchObject({ generation: 1, seq: 2 })
    expect(events.map(event => event.type === 'resultSet.opened' || event.type === 'resultSet.closed' ? [event.type, event.descriptor.generation] : [event.type])).toEqual([['session.opened'], ['resultSet.opened', 1], ['resultSet.closed', 1]])
    // A remote query (Load into memory) is stamped as a query is: its residence event, its closed set and its summary.
    const remoteEvents: QueryEvent[] = []
    const loaded = await value.request('results.remoteQuery', { queryId: crypto.randomUUID(), resultId: 1, generation: 1, kind: 'load' }, { generation: 1, onEvent: event => { remoteEvents.push(event) } })
    expect(remoteEvents.map(event => 'descriptor' in event ? [event.type, event.descriptor.generation, event.descriptor.revision] : [event.type])).toEqual([['resultSet.residence', 1, 1], ['resultSet.closed', 1, 1]])
    expect(loaded.resultSets).toEqual([expect.objectContaining({ generation: 1, resultId: 1, residence: 'memory', revision: 1 })])
    expect(loaded.budget).toMatchObject({ generation: 1 })
    const pages: ArrayBuffer[] = []
    let id = 0
    const params = { resultId: 1, firstRow: 0, maxRows: 10 }
    const read = await value.request('results.read', params, { generation: 1, credit: 65_536, stream: { data: (_seq, body) => { pages.push(body) } }, onSent: sent => { id = sent } })
    expect(read).toEqual({ nextRow: 1, rowsAvailable: 1, complete: true, pages: 1, rows: 1 })
    expect(pages).toHaveLength(1)
    expect(id).toBeGreaterThan(0)
    expect(await failure(value.request('results.read', params, { generation: 2, credit: 65_536, stream: { data: () => {} } }))).toMatchObject({ code: 'RESULT_UNAVAILABLE', message: sentences.resultUnavailable })
    await value.restart('manual')
    expect(await failure(value.request('results.close', { resultIds: [1] }, { generation: 1 }))).toMatchObject({ code: 'RESULT_UNAVAILABLE' })
  })
  it('keeps a reported SQL cancellation alive past the lost-answer backstop and accepts its eventual answer', async () => {
    const { value, last, advance } = simulated({ configure: backend => backend.held.add('query.execute') })
    value.start()
    await settle(8)
    const events: QueryEvent[] = []
    const script = value.request('query.execute', { ...query('tab-1'), timeoutSeconds: 2 }, { onEvent: event => { events.push(event) } })
    await settle(8)
    const request = last().requests.at(-1)!
    const progress = { type: 'query.stopping', rollingBack: true, spid: 57, closeId: crypto.randomUUID() }
    last().send(FrameKind.EVENT, request.id, 0, progress)
    await advance(40_000)
    expect(last().cancels).toEqual([])
    expect(events).toEqual([progress])
    last().respond(request)
    await expect(script).resolves.toMatchObject({ status: 'completed' })
  })
  it('fails a script whose summary or events are invalid, and stamps synthetic results', async () => {
    const { value, last } = simulated({ configure: backend => { backend.answer = false } })
    value.start()
    await settle(8)
    const events: QueryEvent[] = []
    const script = failure(value.request('query.execute', query('tab-1'), { onEvent: event => { events.push(event) } }))
    await settle(8)
    const request = last().requests.at(-1)!
    last().send(FrameKind.EVENT, request.id, 0, { type: 'messages', messages: [{ text: 'ok', kind: 'info' }] })
    last().send(FrameKind.RESPONSE, request.id, 0, { result: { resultSets: [], messages: [] } })
    expect(await script).toMatchObject({ code: 'BACKEND_ERROR', message: sentences.invalid })
    expect(events).toEqual([{ type: 'messages', messages: [{ text: 'ok', kind: 'info' }] }])
    const second = failure(value.request('query.execute', query('tab-2'), { onEvent: () => {} }))
    await settle(8)
    last().send(FrameKind.EVENT, last().requests.at(-1)!.id, 0, { type: 'progress', results: 'many' })
    expect(await second).toMatchObject({ code: 'STREAM_PROTOCOL' })
    const synthetic = value.request('debug.results.synthesize', { shape: 'W1', rows: 1 })
    await settle(8)
    const descriptor = { resultId: 4, index: 0, batchNumber: 1, iteration: 1, kind: 'rows', columns: [], rowsRead: 1, rowsStored: 1, rowsAvailable: 1, bytesStored: 1, truncatedCells: 0, state: 'complete', incomplete: false }
    last().send(FrameKind.RESPONSE, last().requests.at(-1)!.id, 0, { result: descriptor })
    expect(await synthetic).toEqual({ ...descriptor, generation: 1 })
  })
  it("checks a session close's answer, passing a BigQuery note on and failing an invalid one", async () => {
    const { value, last } = simulated({ configure: backend => { backend.answer = false } })
    value.start()
    await settle(8)
    const closing = value.request('query.session.close', { sessionId: 'tab-1', transaction: 'commit' })
    await settle(8)
    last().send(FrameKind.RESPONSE, last().requests.at(-1)!.id, 0, { result: { closed: true, note: { code: 'outcomeUnknown', jobId: 'job_1' } } })
    expect(await closing).toEqual({ closed: true, note: { code: 'outcomeUnknown', jobId: 'job_1' } })
    const invalid = failure(value.request('query.session.close', { sessionId: 'tab-2' }))
    await settle(8)
    last().send(FrameKind.RESPONSE, last().requests.at(-1)!.id, 0, { result: { closed: true, note: { code: 'committed' } } })
    expect(await invalid).toMatchObject({ code: 'BACKEND_ERROR', message: sentences.invalid })
  })
})

describe('BackendSupervisor operation progress', () => {
  it('passes valid op.progress EVENTs of a results request on and drops the others without failing it', async () => {
    const { value, last } = simulated({ configure: backend => { backend.answer = false } })
    value.start()
    await settle(8)
    const progress: unknown[] = []
    const view = value.request('results.view', { resultId: 1, sort: [{ column: 0, descending: false, mode: 'value' }] }, { generation: 1, onOperationProgress: event => { progress.push(event) } })
    await settle(8)
    const id = last().requests.at(-1)!.id
    last().send(FrameKind.EVENT, id, 0, { type: 'op.progress', phase: 'keys', percent: 12 })
    last().send(FrameKind.EVENT, id, 0, { type: 'op.progress', phase: 'identify' })
    // Past 99, an unknown phase, or a field too many: dropped, and the sort goes on.
    last().send(FrameKind.EVENT, id, 0, { type: 'op.progress', phase: 'sort', percent: 100 })
    last().send(FrameKind.EVENT, id, 0, { type: 'op.progress', phase: 'shuffle', percent: 5 })
    last().send(FrameKind.EVENT, id, 0, { type: 'op.progress', phase: 'sort', percent: 5, rows: 1 })
    last().send(FrameKind.RESPONSE, id, 0, { result: { viewId: 1, rows: 1, baseRows: 1, complete: true, approximate: false } })
    expect(await view).toMatchObject({ viewId: 1 })
    expect(progress).toEqual([{ type: 'op.progress', phase: 'keys', percent: 12 }, { type: 'op.progress', phase: 'identify' }])
  })
})

describe('BackendSupervisor action progress', () => {
  it('passes valid action.progress EVENTs on and drops the others without failing the action', async () => {
    const value = supervisor('action-progress')
    const progress: unknown[] = []
    const params = { requestId: crypto.randomUUID(), connectionId: crypto.randomUUID(), action: 'delete', target: {} } as never
    // Failing on an invalid EVENT would CANCEL the request, which for a restore means stopping it part way.
    const result = await value.request('actions.execute', params, { onActionProgress: event => { progress.push(event) } })
    expect(result).toEqual({ steps: [{ status: 'done', title: 'Back up', progress: 50 }] })
    expect(progress).toEqual([{ type: 'action.progress', step: 0, percent: 5 }, { type: 'action.progress', step: 1, percent: 50 }])
  })
})

describe('BackendSupervisor live subscriptions', () => {
  const subscription = (o: { probes?: string[]; args?: Record<string, number> } = {}) => ({
    subscriptionId: crypto.randomUUID(), connectionId: crypto.randomUUID(), source: 'debug.synthetic' as const,
    probes: (o.probes ?? ['debug.synthetic.table']).map(probe => ({ probe: probe as 'debug.synthetic.table', intervalMs: 1000 })), args: { tickMs: 20, ...o.args }
  })
  it('validates live events, stamps the generation on their tables, and acknowledges through credit', async () => {
    const value = supervisor('workbench')
    const events: LiveEvent[] = []
    let id = 0
    const end = await value.request('live.subscribe', subscription({ args: { endAfterTicks: 3 } }), {
      credit: 65_536, onSent: sent => { id = sent },
      onLive: (event, bytes) => { events.push(event); value.credit(1, id, bytes) }
    })
    expect(end).toMatchObject({ ended: 'sourceEnded', ticks: 3, kept: [3] })
    expect(events.map(event => event.seq)).toEqual([0, 1, 2, 3])
    const tables = events.flatMap(event => event.type === 'live.tick' ? event.samples.flatMap(sample => sample.tables ?? []) : [])
    expect(tables.map(table => [table.descriptor.resultId, table.descriptor.generation, table.revision, table.retired])).toEqual([[1, 1, 1, undefined], [2, 1, 2, undefined], [3, 1, 3, [1]]])
  })
  it('fails a live stream whose events skip a sequence number or break the schema', async () => {
    // Acknowledged, so only the sequence is wrong.
    const gap = supervisor('live-seq-gap')
    let id = 0
    const seqs: number[] = []
    expect(await failure(gap.request('live.subscribe', subscription({ probes: ['debug.synthetic.status'] }), { onSent: sent => { id = sent }, onLive: (event, bytes) => { seqs.push(event.seq); gap.credit(1, id, bytes) } }))).toMatchObject({ code: 'STREAM_PROTOCOL' })
    expect(seqs).toEqual([0])
    const { value, last } = simulated({ configure: backend => { backend.answer = false } })
    value.start()
    await settle(8)
    const live = failure(value.request('live.subscribe', subscription(), { onLive: () => {} }))
    await settle(8)
    // A metrics sample on the table probe: the catalogue says it has no series.
    last().send(FrameKind.EVENT, last().requests.at(-1)!.id, 0, { type: 'live.opened', seq: 0, source: 'debug.synthetic', probes: [{ probe: 'debug.synthetic.table', intervalMs: 1000, minIntervalMs: 1000, maxIntervalMs: 1000, state: 'ok' }] })
    last().send(FrameKind.EVENT, last().requests.at(-1)!.id, 0, { type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'debug.synthetic.table', costMs: 0, effectiveIntervalMs: 1000, metrics: [1] }] })
    expect(await live).toMatchObject({ code: 'STREAM_PROTOCOL' })
  })
  it('fails a live stream whose events name another source or probes it did not subscribe to', async () => {
    // The echo backend reports the probes asked for and samples the status probe: fine for a status subscription.
    const echo = supervisor('echo')
    let id = 0
    const ok = await echo.request('live.subscribe', subscription({ probes: ['debug.synthetic.status'] }), { onSent: sent => { id = sent }, onLive: (_event, bytes) => echo.credit(1, id, bytes) })
    expect(ok).toMatchObject({ ended: 'sourceEnded', ticks: 3 })
    // A table subscription: its ticks sample a probe it never asked for, though the catalogue allows them on the source.
    const seqs: number[] = []
    expect(await failure(echo.request('live.subscribe', subscription(), { onSent: sent => { id = sent }, onLive: (event, bytes) => { seqs.push(event.seq); echo.credit(1, id, bytes) } }))).toMatchObject({ code: 'STREAM_PROTOCOL' })
    expect(seqs).toEqual([0])
    const send = async (events: Record<string, unknown>[], probes?: string[]) => {
      const { value, last } = simulated({ configure: backend => { backend.answer = false } })
      value.start()
      await settle(8)
      const received: number[] = []
      const live = failure(value.request('live.subscribe', subscription({ probes }), { onLive: event => { received.push(event.seq) } }))
      await settle(8)
      for (const event of events) last().send(FrameKind.EVENT, last().requests.at(-1)!.id, 0, event)
      return { error: await live, received }
    }
    const openedFor = (probes: string[]) => ({ type: 'live.opened', seq: 0, source: 'debug.synthetic', probes: probes.map(probe => ({ probe, intervalMs: 1000, minIntervalMs: 1000, maxIntervalMs: 1000, state: 'ok' })) })
    // An opened frame that leaves out a subscribed probe, or adds one.
    expect(await send([openedFor(['debug.synthetic.table'])], ['debug.synthetic.table', 'debug.synthetic.status'])).toMatchObject({ error: { code: 'STREAM_PROTOCOL' }, received: [] })
    expect(await send([openedFor(['debug.synthetic.table', 'debug.synthetic.status'])])).toMatchObject({ error: { code: 'STREAM_PROTOCOL' }, received: [] })
    // An error value for a probe the subscription does not have.
    const error = { type: 'live.tick', seq: 1, sampledAt: 1, samples: [], errors: [{ probe: 'debug.synthetic.metrics', code: 'SQL_ERROR', message: 'Failed.', retryInMs: 1000, terminal: false }] }
    expect(await send([openedFor(['debug.synthetic.table']), error])).toMatchObject({ error: { code: 'STREAM_PROTOCOL' }, received: [0] })
  })
  it('ends live streams with BACKEND_LOST when their generation is lost, and checks their answers', async () => {
    const { value, last } = simulated({ configure: backend => { backend.answer = false } })
    value.start()
    await settle(8)
    const live = failure(value.request('live.subscribe', subscription(), { onLive: () => {} }))
    const update = failure(value.request('live.update', { subscriptionId: crypto.randomUUID(), source: 'debug.synthetic', paused: true }))
    await settle(8)
    // An update answered with something that is not an update result.
    last().send(FrameKind.RESPONSE, last().requests.at(-1)!.id, 0, { result: { applied: false } })
    expect(await update).toMatchObject({ code: 'BACKEND_ERROR', message: sentences.invalid })
    last().exit(1)
    expect(await live).toMatchObject({ code: 'BACKEND_LOST' })
  })
  it('refuses crossEngineReadOnly query.executeMulti when a SQL Server target specifies noDefaultDataset', async () => {
    const { value, backends } = simulated()
    const sqlConn = await value.request('connections.connect', options) as { id: string }
    const bqConn = await value.request('connections.connect', { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', credential: { source: 'metadata' } } as never) as { id: string }
    const before = backends[0].requests.length
    const error = await failure(value.request('query.executeMulti', {
      queryId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      mode: 'crossEngineReadOnly',
      scripts: { sqlserver: 'SELECT 1;', bigquery: 'SELECT 1;' },
      maxRows: 100,
      timeoutSeconds: 30,
      targets: [
        { targetKey: 'sql-1', connectionId: sqlConn.id, label: 'SQL 1', noDefaultDataset: true },
        { targetKey: 'bq-1', connectionId: bqConn.id, label: 'BQ 1', noDefaultDataset: true }
      ]
    }))
    expect(error).toMatchObject({ code: 'UNSUPPORTED_PROVIDER' })
    expect(backends[0].requests.length).toBe(before)
  })
})
