// A fake backend that speaks protocol v2 through the real wire code (Node 24 type stripping), so tests exercise main's
// real pipeline against misbehaviour the .NET backend never produces. Usage: node backend.mjs <mode> [argument].
// Mode `workbench` answers every method well enough for the Electron smoke tests (main selects it with
// VARIA_TEST_BACKEND): scripts return the fixtures below as stored results, which results.read serves as real pages
// (encodePage) within the stream's credit. A script whose first line is `-- varia-fake: sets=W1*200000@50000,N1*100
// messages=40 errors=2 memory=0.92 hold` streams synthetic sets instead (backend/shapes.mjs). results.copy and
// results.export format text with src/shared/results/text-writer.ts, the C# ResultTextWriter's twin. Its control directory,
// VARIA_TEST_BACKEND_DIR, holds:
//   calls.jsonl         one { generation, method, params } line per request, passwords, credential secrets (and
//                       entra.cache.import's data) redacted
//   reject-passwords    server 'password-check' refuses every login (18456), as after a password change; otherwise it
//                       accepts only the password correct-horse-marker
//   untrusted-certificate  server 'password-check' refuses a connect without Trust server certificate, as a self-signed
//                       certificate does (reason 'certificate')
//   language-enabled    enables deterministic completion/hover; otherwise the language provider reports unavailable
//   language-diagnostics enables deterministic SQL error/warning analysis for the diagnostics UI suite only
//   language-fail       completion/hover refuse requests until removed, to exercise cache refresh recovery in the UI
//   language-status-fail  availability fails until removed, to exercise same-generation manual recovery
//   budget-stopped      results.pivot and results.diff answer BUDGET_STOPPED, as for a query whose
//                       results filled its result memory; budget-stopped-low the same with the low-memory sentence,
//                       budget-stopped-global with the global budget's
//   hold/<method>       the method waits while this file exists; a directive with `hold` waits after its sets and
//                       messages, and results.export after each page (so a test can cancel it mid-save); results.view
//                       reports op.progress while it waits and answers CANCELLED to a CANCEL frame, as SqlService does
//   allow/audits        explorer.children may list audits (otherwise they fail as a permission error would)
//   extra/<folder>      explorer.children lists one more row in that folder (`explorerExtras`), as after a CREATE; for
//                       ssisFolders and ssisProjects the SSIS catalog probe's fingerprints change with it, as after a
//                       deployment elsewhere
//   crash-next          the next query.execute crashes the backend (GOAWAY BACKEND_CRASH, exit 70); the file is removed
//   fail-commit         query.session.close with transaction commit fails as SQL Server's would, and the session stays
//   report-transactions a plain script's summary says whether its session has a transaction open, as SqlService's does
//   wide-session-ids    session IDs start at 10000, exercising five-digit SQL session badges
//   ssis/missing        ssis.describe answers NOT_FOUND, as for an object deleted elsewhere
//   ssis/fail           ssis.describe answers a retryable TIMEOUT
//   ssis/many           ssis.describe gives the project as many packages, parameters and references as one read returns, and the
//                       packages view its 5,000-package cap as a truncated list
//   ssis/variables      ssis.describe extends the environment to 42 variables for page scrolling and row actions
//   ssis/required       ssis.describe gives an executed package two required parameters without a value
//   silent-<generation> that generation stops answering PING, as a hung backend would
//   ignore-eof          stdin EOF does not end the process, as with a backend too wedged to read it; only a kill does
//   ignore-eof-<generation>  the same for that generation only
//   spawns.jsonl        one { pid } line per process started
//   cancels.jsonl       one { method } line per entra-wait request a CANCEL frame ended
// A BigQuery connect (provider bigquery; main sends it only in emulator mode, VARIA_TEST_BIGQUERY_ENDPOINT, so no credential is
// involved) answers as the emulator's anonymous account, lists the datasets of bigQueryIndex, and language.lookup answers from
// that fixed index (project varia-fake, datasets sales and staging) as the real backend's BigQueryLookup does.
// Server 'entra-wait' connects (and lists databases) as a Microsoft Entra MFA sign-in waiting for the browser does: only a
// CANCEL frame (the Connect dialog's Stop) ends it, answered CANCELLED.
// live.subscribe for debug.synthetic (docs/ipc.md, Live subscriptions) runs as the real backend's test source does, with
// stop-and-wait credit: live.opened, then a live.tick per wake only once the previous one is acknowledged, a snapshot
// table stored per sample (two revisions alive), live.update for pause, intervals, refresh, sort, tracking and args, and
// an end on CANCEL (cancelled or shutdown), a disconnect (disconnected) or args.endAfterTicks (sourceEnded). It implements
// the metrics, table and status probes only, and refuses the others (INVALID_PARAMS) rather than send frames main would
// count as protocol violations. Object Explorer's `explorer` source runs only while the control directory holds
// explorer-status.json, `{ databases?: [name, state, userAccess, readOnly, standby][], progress?: [name, command, percent][],
// jobs?: number, groups?: [name, health, role][], agent?: [agentXps, serviceState, startupType] }` (agent defaults to Agent XPs on,
// running and automatic), read again at every sample; without it the source is refused as an
// unknown one, so suites that do not look at status chips see one refused subscription per connection and nothing else.
// The activity source (the Activity Monitor) runs no SQL either: its overview samples every series of the catalogue from
// a slow wave (blocked sessions only with the control file activity-blocked; with activity-failing each sample fails as
// BLOCKED, as a probe that waited out its lock timeout does), a probe the catalogue lists in pendingProbes opens unavailable
// as the real one does (none today), and on server 'no-permission' the overview opens unavailable (PERMISSION_DENIED);
// a connection to that server reports its login, as the server profile does, so the monitor offers Copy GRANT statement.
// Its session actions (activity.details, activity.kill) answer from the same fake sessions: Details reads a session whose
// id and login time match (ended or changed otherwise; locks only when asked), and Kill ends a user session (it leaves
// Sessions), refuses Varia's pool session (varia) and, with the control file activity-no-kill (which also makes every
// sessions sample say canKill 0), answers denied.
// The SSIS tree's ssis.catalog source samples every 200 ms whatever its interval, its fingerprints counting the extra/ssis*
// rows.
// live.subscribe for ssis.operations shows each connection's fake SSIS catalog (`ssisCatalogOf`): eight operations, and a
// new running execution every fourth sample (none while ssis-quiet is in the control directory); its args filter them as the real source's do (kinds, statuses, names exactly
// or by prefix, caller, limit), and new args replace the old ones whole. ssis.execute's stopOperation turns a running or
// pending execution or validation Stopping (stopped by FAKE\smoke) and the next sample Canceled; anything else answers as the
// real preflight does (ALREADY_FINAL, NOT_STARTED, NOT_SUPPORTED, NOT_FOUND). A connection to server 'no-ssisdb' has no
// catalog: its first tick reports CATALOG_MISSING, and the subscription ends failed; one to 'ssis-denied' does the same with PERMISSION_DENIED.
// Echo-mode live.subscribe sends live.opened and `ticks` (default 3) status ticks, each after the previous one's credit;
// modes live-overrun (a tick before the opened frame's credit), live-data (a DATA frame), live-big (a 300 KiB EVENT) and
// live-seq-gap (tick 2 after the opened frame's credit) break the protocol on purpose.
// A tab's session counts BEGIN TRAN, COMMIT and ROLLBACK in its scripts, and notes SET NOEXEC, PARSEONLY, FMTONLY and
// SHOWPLAN_* ON and OFF: every summary carries its spid and login, query.session.state answers its @@TRANCOUNT (unchecked
// while such an option is ON, SESSION_BUSY while a script waits in it, SESSION_CLOSED for none), and query.session.close
// commits or rolls back what is open.
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { access, appendFile, open, rename, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { FrameKind, FrameParser, encodeFrame } from '../../src/shared/ipc/wire/frames.ts'
import { limits } from '../../src/shared/ipc/wire/protocol.ts'
import { decodeControl, encodeControl } from '../../src/shared/ipc/wire/msgpack.ts'
import { decodePage, encodePage } from '../../src/shared/ipc/wire/pages.ts'
import { copyText, exportText, isHidden, validTurn } from '../../src/shared/results/text-writer.ts'
import { parseDirective, shapes } from './backend/shapes.mjs'
import { batchJobDetails, cteOutput, describeOutputReply, groupedSample, hintActualPlan, hintBatch, hintEstimatedPlan, hintJob, hintJobDetails, hintJobPlan, hintRead, hintSamples, queryHintReply, runHintFixture } from './backend/query-hints.mjs'
import { backendMethods } from '../../src/shared/ipc/methods.ts'
import { nameKey } from '../../src/shared/ordinal-casing.ts'
import { gunzipSync } from 'node:zlib'
import { fixturePlan } from './plans/model.mjs'

const fixturePlanXml = readFileSync(new URL('./plans/multiple.sqlplan', import.meta.url), 'utf8')
import { folderSpecs, kindSpecs, staticChildren } from '../../src/shared/explorer/catalog.ts'
import { loginDetail, loginStatusOf, loginSubtypeOf } from '../../src/shared/actions/logins.ts'
import { agentLimits } from '../../src/shared/agent/catalog.ts'
import { liveProbes } from '../../src/shared/live/catalog.ts'
import { pendingProbes } from '../../src/shared/activity/catalog.ts'
import { openStatuses, operationKindSpecs, operationStatuses, operationTiles, operationTypes } from '../../src/shared/ssis/catalog.ts'

const [mode = 'echo', argument] = process.argv.slice(2)
const parser = new FrameParser({ maxBody: 4 * 1024 * 1024, direction: 'toBackend' })
const cancels = []
const streams = new Map()
// Requests a CANCEL frame named (an export stops at its next page), and directive scripts query.cancel stopped.
const cancelled = new Set()
// Live subscriptions by request id.
const lives = new Map()
const runningDirectives = new Set()
const cancelledQueries = new Set()
const changedPasswords = new Map()
const controlDirectory = process.env.VARIA_TEST_BACKEND_DIR
let answered = 0
let generation = 0

const write = (kind, id, arg, value) => process.stdout.write(encodeFrame(kind, id, arg, value === undefined ? undefined : encodeControl(value)))
const respond = (id, result) => write(FrameKind.RESPONSE, id, 0, { result })
const fail = (id, code, message) => write(FrameKind.RESPONSE, id, 0, { error: { code, message } })
// Exit only once the bytes are written: pipe writes are asynchronous on Windows.
const exitAfter = (bytes, code) => process.stdout.write(bytes, () => process.exit(code))

if (mode === 'v1') {
  // A protocol 1 backend reads lines: the magic's LF ends the line "V", which it answers as an invalid request.
  process.stdin.once('data', () => process.stdout.write(JSON.stringify({ id: null, error: { code: 'INVALID_REQUEST', message: 'Invalid JSON request or parameters.' } }) + '\n'))
} else {
  process.stdin.on('data', chunk => { for (const frame of parser.push(chunk)) handle(frame) })
}
process.stdin.on('end', () => {
  if (!control('ignore-eof') && !control(`ignore-eof-${generation}`)) process.exit(0)
  // Nothing else keeps the event loop alive once stdin has ended, and a wedged backend does not exit by itself.
  else setInterval(() => {}, 1 << 30)
})
if (controlDirectory) appendFileSync(join(controlDirectory, 'spawns.jsonl'), JSON.stringify({ pid: process.pid }) + '\n')

function handle(frame) {
  if (frame.kind === FrameKind.HELLO) return hello(decodeControl(frame.body))
  if (frame.kind === FrameKind.PING) { if (mode !== 'unresponsive' && !silent) write(FrameKind.PONG, 0, frame.arg); return }
  if (frame.kind === FrameKind.CANCEL) {
    cancels.push({ id: frame.id, reason: frame.arg })
    cancelled.add(frame.id)
    if (lives.has(frame.id)) { endLive(lives.get(frame.id), frame.arg === 4 ? 'shutdown' : 'cancelled'); return }
    if ((mode === 'echo' || mode === 'workbench') && streams.has(frame.id)) { streams.delete(frame.id); fail(frame.id, 'CANCELLED', 'The operation was canceled.') }
    return
  }
  if (frame.kind === FrameKind.CREDIT) { (lives.get(frame.id) ?? streams.get(frame.id))?.grant(frame.arg); return }
  if (frame.kind === FrameKind.REQUEST && !frame.oversize) request(frame.id, frame.arg, decodeControl(frame.body))
}

function hello(value) {
  generation = value.generation
  if (mode === 'no-hello') return
  if (mode === 'no-read') process.stdin.pause()
  const methods = mode === 'missing-method' ? backendMethods.filter(method => method !== 'scripting.script') : backendMethods
  write(FrameKind.HELLO, 0, 0, { version: mode === 'wrong-version' ? 3 : 2, generation: value.generation, pid: process.pid, runtime: 'fake', platform: process.platform, sqlClientVersion: '0', maxFrameBytes: 4 * 1024 * 1024, methods })
  if (mode === 'workbench') {
    reportMemory()
    reportIndexMemory()
    setInterval(reportMemory, 1000).unref()
  }
}

function request(id, deadline, { method, params, credit }) {
  answered++
  switch (mode) {
    case 'workbench': workbench(id, method, params, credit).catch(() => fail(id, 'BACKEND_ERROR', 'The fake backend failed.')); return
    case 'silent': case 'unresponsive': case 'no-read': return
    case 'exit': process.exit(1); return
    case 'crash-after':
      if (answered > Number(argument ?? 0)) return exitAfter(encodeFrame(FrameKind.GOAWAY, 0, 0, encodeControl({ code: 'BACKEND_CRASH', message: 'The SQL backend failed unexpectedly (Exception).' })), 70)
      break
    case 'bad-magic': process.stdout.write(Uint8Array.of(0x00, 0x01, 0x02)); return
    case 'truncated': return exitAfter(encodeFrame(FrameKind.RESPONSE, id, 0, encodeControl({ result: 1 })).subarray(0, 10), 0)
    case 'unknown-id': return respond(id + 1000, {})
    case 'contained': process.stdout.write(encodeFrame(FrameKind.RESPONSE, id, 0, Uint8Array.of(0xc1))); return
    case 'oversize':
      if (answered === 1) {
        // A RESPONSE header announcing more than main accepts, followed by that many bytes.
        const header = encodeFrame(FrameKind.RESPONSE, id, 0, Uint8Array.of(0))
        new DataView(header.buffer).setUint32(4, 16 * 1024 * 1024 + 1, true)
        process.stdout.write(header.subarray(0, 16))
        process.stdout.write(new Uint8Array(16 * 1024 * 1024 + 1))
        return
      }
      break
    // Only the first answer is late, so a later request can report the CANCEL frames seen.
    case 'late':
      if (answered === 1) { setTimeout(() => respond(id, { late: true }), Number(argument ?? 300)); return }
      break
    // connections.connect fails with details (docs/ipc.md); server 'long' sends a server name over the 256-character bound.
    case 'error-details':
      if (method === 'connections.connect' && params.server === 'certificate') return write(FrameKind.RESPONSE, id, 0, { error: { code: 'SQL_ERROR', message: 'The certificate chain was issued by an authority that is not trusted.', details: { number: -2146893019, state: 0, class: 20, server: 'certificate', reason: 'certificate' } } })
      if (method === 'connections.connect' && params.server === 'crash') return write(FrameKind.RESPONSE, id, 0, { error: { code: 'BACKEND_ERROR', message: 'The backend operation failed.', details: { exception: 'System.DllNotFoundException (0x80131524)' } } })
      if (method === 'connections.connect' && ['row', 'field', 'rows'].includes(params.server)) return write(FrameKind.RESPONSE, id, 0, { error: { code: 'INVALID_PARAMS', message: 'Row 2 was refused.', details: { row: params.server === 'rows' ? 1025 : 2, field: params.server === 'field' ? 'color' : 'value' } } })
      // Out of bounds: a reason main does not know, and an exception summary longer than 512 characters.
      if (method === 'connections.connect' && params.server === 'reason') return write(FrameKind.RESPONSE, id, 0, { error: { code: 'SQL_ERROR', message: 'Failed.', details: { reason: 'firewall' } } })
      if (method === 'connections.connect' && params.server === 'exception') return write(FrameKind.RESPONSE, id, 0, { error: { code: 'BACKEND_ERROR', message: 'Failed.', details: { exception: 'x'.repeat(513) } } })
      if (method === 'connections.connect') return write(FrameKind.RESPONSE, id, 0, { error: { code: 'AUTH_KERBEROS', message: 'Your Kerberos ticket has expired.', details: params.server === 'long' ? { number: 0, server: 'x'.repeat(257) } : { number: 0, state: 0, class: 11, server: params.server } } })
      break
    case 'events':
      // Global events (id 0) are advisory: an undecodable one is dropped, not a violation.
      write(FrameKind.EVENT, 0, 0, { type: 'results.memory', usedBytes: 1, globalBytes: 2 })
      process.stdout.write(encodeFrame(FrameKind.EVENT, 0, 0, Uint8Array.of(0xc1)))
      write(FrameKind.EVENT, id, 0, { type: 'messages', messages: [{ text: 'first', kind: 'info' }] })
      process.stdout.write(encodeFrame(FrameKind.EVENT, id, 0, Uint8Array.of(0xc1)))
      return
    // A long action's STATS progress: two valid EVENTs around an out-of-range one and one of another type, then the reply.
    case 'action-progress':
      if (method === 'actions.execute') {
        write(FrameKind.EVENT, id, 0, { type: 'action.progress', step: 0, percent: 5 })
        write(FrameKind.EVENT, id, 0, { type: 'action.progress', step: 0, percent: 101 })
        write(FrameKind.EVENT, id, 0, { type: 'messages', messages: [] })
        write(FrameKind.EVENT, id, 0, { type: 'action.progress', step: 1, percent: 50 })
        return respond(id, { steps: [{ status: 'done', title: 'Back up', progress: 50 }] })
      }
      break
  }
  if (method === 'live.subscribe') return liveEcho(id, credit, params)
  if (credit !== undefined) return stream(id, credit, params)
  if (method === 'system.health') return respond(id, { protocolVersion: 2, pid: process.pid, cancels, deadline })
  if (method === 'query.cancel') return respond(id, { cancelled: false })
  respond(id, { method, params })
}

// A stream request: `pages` DATA bodies of `bytes` each, sent while credit is positive, then the terminal RESPONSE.
function stream(id, credit, { pages = 4, bytes = 40 * 1024 } = {}) {
  if (mode === 'seq-gap') {
    process.stdout.write(encodeFrame(FrameKind.DATA, id, 1, new Uint8Array(bytes)))
    process.stdout.write(encodeFrame(FrameKind.DATA, id, 3, new Uint8Array(bytes)))
    return
  }
  if (mode === 'credit-overrun') {
    for (let seq = 1; seq * bytes <= credit + 2 * bytes; seq++) process.stdout.write(encodeFrame(FrameKind.DATA, id, seq, new Uint8Array(bytes)))
    return
  }
  let available = credit
  let sent = 0
  const pump = () => {
    while (available > 0 && sent < pages) {
      available -= bytes
      sent++
      process.stdout.write(encodeFrame(FrameKind.DATA, id, sent, new Uint8Array(bytes).fill(sent)))
    }
    if (sent === pages && streams.delete(id)) respond(id, { pages: sent })
  }
  streams.set(id, { grant: more => { available += more; pump() } })
  pump()
}

const syntheticProbes = ['debug.synthetic.metrics', 'debug.synthetic.table', 'debug.synthetic.status']
const opened = (probes, source = 'debug.synthetic') => ({ type: 'live.opened', seq: 0, source, probes: probes.map(probe => ({ probe, intervalMs: 1000, minIntervalMs: 1000, maxIntervalMs: 3_600_000, state: 'ok' })) })
const statusTick = (seq, sample = seq) => ({ type: 'live.tick', seq, sampledAt: Date.now(), samples: [{ probe: 'debug.synthetic.status', costMs: 0, effectiveIntervalMs: 1000, status: [{ id: 'samples', value: sample }] }] })
/** Echo-mode live.subscribe: protocol tests of main's credited-EVENT rule. */
function liveEcho(id, credit = 65_536, params = {}) {
  const event = value => process.stdout.write(encodeFrame(FrameKind.EVENT, id, 0, encodeControl(value)))
  // The opened frame reports the probes asked for (main refuses any other set); ticks sample the status probe.
  const probes = Array.isArray(params.probes) ? params.probes.map(probe => probe.probe) : syntheticProbes
  switch (mode) {
    case 'live-overrun': event(opened(probes)); event(statusTick(1)); return
    case 'live-data': event(opened(probes)); process.stdout.write(encodeFrame(FrameKind.DATA, id, 1, new Uint8Array(16))); return
    case 'live-big': event({ ...opened(probes), padding: 'x'.repeat(300 * 1024) }); return
  }
  const ticks = params.ticks ?? 3
  const live = { id, initial: credit, available: credit, seq: 0 }
  const send = value => { const body = encodeControl(value); live.available -= body.length; process.stdout.write(encodeFrame(FrameKind.EVENT, id, 0, body)) }
  live.grant = more => {
    live.available += more
    if (live.available < live.initial || !lives.has(id)) return
    if (live.seq < ticks) return send(statusTick(++live.seq + (mode === 'live-seq-gap' ? 1 : 0)))
    lives.delete(id)
    respond(id, { ended: 'sourceEnded', kept: [], ticks, elapsedMs: 1 })
  }
  live.end = ended => respond(id, { ended, ticks: live.seq, elapsedMs: 1 })
  lives.set(id, live)
  send(opened(probes))
}
function endLive(live, ended) {
  lives.delete(live.id)
  if (live.end) return live.end(ended)
}

/** Whether a control file exists; `consume` also removes it. Only for startup and exit: see `controlled`. */
function control(name, consume = false) {
  if (!controlDirectory) return false
  const path = join(controlDirectory, name)
  if (!existsSync(path)) return false
  if (consume) rmSync(path, { force: true })
  return true
}
/**
 * `control` for the frame loop. A synchronous check there would hold every frame behind a slow disk, PONGs included
 * (opening a file takes seconds at times on Windows runners), and main would count the backend as hung.
 */
async function controlled(name, consume = false) {
  if (!controlDirectory) return false
  const path = join(controlDirectory, name)
  try { await access(path) } catch { return false }
  if (consume) await rm(path, { force: true })
  return true
}
/**
 * Answers BUDGET_STOPPED as SqlService.ThrowIfStopped does, while a budget-stopped control file exists: after the request
 * and the result's state are checked. Unlike SqlService, a pivot's view is looked up first (sourceOf).
 */
async function budgetStopped(id) {
  if (await controlled('budget-stopped-low')) return fail(id, 'BUDGET_STOPPED', 'The computer was low on memory while this query ran, so it can store nothing more. Run the query again.'), true
  if (await controlled('budget-stopped-global')) return fail(id, 'BUDGET_STOPPED', 'The result memory filled while this query ran, so it can store nothing more. Close other results, then run the query again.'), true
  if (await controlled('budget-stopped')) return fail(id, 'BUDGET_STOPPED', "This query's results filled its result memory, so it can store nothing more. Run the query again returning fewer rows."), true
  return false
}
// PING is answered from memory; silent-<generation> is looked for every 50 ms.
let silent = false
if (controlDirectory) {
  const look = () => { void controlled(`silent-${generation}`).then(value => { silent = value }, () => {}).finally(() => setTimeout(look, 50).unref()) }
  look()
}
// calls.jsonl lines are written in request order, each before its request is handled.
let logged = Promise.resolve()

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const workbenchConnections = new Map()
const waitingScripts = new Map()
// Each tab's session: its SPID, open transaction count and compile-only options, until query.session.close or its
// connection's disconnect.
const sessions = new Map()
// Only a completed hint run proves reuse. A BigQuery dry run carries the tab ID even before the first job.
const hintSessions = new Map()
let nextSpid = controlDirectory && existsSync(join(controlDirectory, 'wide-session-ids')) ? 10000 : 51
/** Applies a script's BEGIN TRAN, COMMIT and ROLLBACK to its session, as SQL Server would count them in @@TRANCOUNT. */
function runInSession({ sessionId, connectionId, sql }) {
  const session = sessions.get(sessionId) ?? { spid: nextSpid++, connectionId, transactions: 0, compileOnly: new Set() }
  sessions.set(sessionId, session)
  for (const [, option, value] of sql.matchAll(/\bSET\s+(NOEXEC|PARSEONLY|FMTONLY|SHOWPLAN_\w+)\s+(ON|OFF)\b/gi)) session.compileOnly[value.toUpperCase() === 'ON' ? 'add' : 'delete'](option.toUpperCase())
  for (const [statement] of sql.matchAll(/\b(BEGIN\s+TRAN(?:SACTION)?|COMMIT(?:\s+TRAN(?:SACTION)?)?|ROLLBACK(?:\s+TRAN(?:SACTION)?)?)\b/gi)) {
    const verb = statement.slice(0, 1).toUpperCase()
    session.transactions = verb === 'B' ? session.transactions + 1 : verb === 'C' ? Math.max(0, session.transactions - 1) : 0
  }
}
/** The session's SPID and login, which SqlService adds to every summary while the session is open. */
const probe = sessionId => { const session = sessions.get(sessionId); return session ? { spid: session.spid, login: workbenchConnections.get(session.connectionId)?.login ?? 'fake' } : {} }
/** What the backend's transaction probe adds to a summary. */
const transactionsOf = sessionId => { const { transactions } = sessions.get(sessionId); return transactions ? { tranCount: transactions, tranState: 'open', xactState: 'committable', tranOpenedAt: Date.now() } : { tranCount: 0, tranState: 'none', xactState: 'none' } }
const workbenchDatabases = [
  { name: 'master', isSystem: true, isSnapshot: false }, { name: 'model', isSystem: true, isSnapshot: false }, { name: 'msdb', isSystem: true, isSnapshot: false },
  { name: 'tempdb', isSystem: true, isSnapshot: false }, { name: 'AppData', isSystem: false, isSnapshot: false }, { name: 'AppData_Snapshot', isSystem: false, isSnapshot: true }
]
// With the spaced-databases cue, names that differ only in their spaces, as SQL Server allows: a list that took an
// option's text, whose spaces are collapsed and trimmed, would name another database or none.
const spacedDatabases = ['Sales  2024', 'Sales 2024', ' lead', 'tab\there'].map(name => ({ name, isSystem: false, isSnapshot: false }))
// BigQuery's fake Search Objects index for language.lookup: project → dataset → object, columns by field path in schema order.
const bigQueryIndex = {
  'varia-fake': {
    sales: {
      orders: { kind: 'bqTable', rows: 1200, bytes: 5 * 1024 * 1024, partitioning: 'DAY on placed', clustering: 'customer',
        description: 'Core ecommerce order ledger, updated hourly.', columns: [
        { name: 'id', type: 'INT64', nullable: false }, { name: 'customer', type: 'STRING', nullable: true }, { name: 'placed', type: 'TIMESTAMP', nullable: true },
        { name: 'address', type: 'STRUCT', subtype: 'struct', nullable: true }, { name: 'address.city', type: 'STRING', nullable: true },
        { name: 'address.state', type: 'STRING', nullable: true }, { name: 'address.geo', type: 'GEOGRAPHY', nullable: true }] },
      customers: { kind: 'bqTable', rows: 40, bytes: 4096, description: 'Customer master directory.', columns: [{ name: 'id', type: 'INT64', nullable: false }, { name: 'name', type: 'STRING', nullable: true }] },
      daily: { kind: 'bqView', description: 'Daily order totals view.', columns: [{ name: 'day', type: 'DATE', nullable: true }, { name: 'total', type: 'NUMERIC', nullable: true }] }
    },
    staging: {}
  }
}
const bigQueryNamed = (names, name) => names.find(entry => entry === name) ?? names.find(entry => entry.toLowerCase() === name.toLowerCase())
const bigQueryTierProjects = [
  { name: 'varia-fake', kind: 'bqProject', tier: 'billing' },
  { name: 'dw-shared', kind: 'bqProject', tier: 'starred' },
  { name: 'ml-features', kind: 'bqProject', tier: 'starred' },
  { name: 'org-recent-mart', kind: 'bqProject', tier: 'discovered', recent: true },
  { name: 'org-marketing-312', kind: 'bqProject', tier: 'discovered' },
  { name: 'org-raw-09', kind: 'bqProject', tier: 'discovered', namesOnly: true, detail: 'names' }
]
const bigQueryTierJumpHits = [
  { name: 'daily_revenue', kind: 'bqTable', tier: 'billing', project: 'varia-fake', dataset: 'finance' },
  { name: 'daily_revenue_v2', kind: 'bqTable', tier: 'starred', project: 'dw-shared', dataset: 'gold' },
  { name: 'daily_rev_mart', kind: 'bqTable', tier: 'discovered', recent: true, project: 'org-recent-mart', dataset: 'analytics' },
  { name: 'daily_rev_raw', kind: 'bqTable', tier: 'discovered', namesOnly: true, project: 'org-raw-09', dataset: 'landing' }
]
function bigQueryLookup(request, tierMode = false) {
  if (request.mode === 'jump') {
    const query = (request.prefix ?? '').trim().toLowerCase()
    const limit = Math.min(request.limit ?? 50, 50)
    if (tierMode) {
      const matched = bigQueryTierJumpHits.filter(item => item.name.toLowerCase().includes(query))
      return { state: 'ready', path: [], items: matched.slice(0, limit), truncated: matched.length > limit }
    }
    const hits = []
    for (const [project, datasets] of Object.entries(bigQueryIndex)) {
      for (const [dataset, objects] of Object.entries(datasets)) {
        for (const [name, entry] of Object.entries(objects)) {
          if (name.toLowerCase().includes(query)) {
            hits.push({ name, kind: entry.kind, tier: project === 'varia-fake' ? 'billing' : 'discovered', project, dataset })
          }
        }
      }
    }
    return { state: 'ready', path: [], items: hits.slice(0, limit), truncated: hits.length > limit }
  }
  const [projectName, datasetName, objectName] = request.path
  const keep = name => request.prefix === undefined || (request.exact ? name.toLowerCase() === request.prefix.toLowerCase() : name.toLowerCase().startsWith(request.prefix.toLowerCase()))
  const answer = (path, entries, object) => {
    const kept = entries.filter(entry => keep(entry.name)), limit = request.limit ?? 500
    return { state: 'ready', path, items: kept.slice(0, limit), truncated: kept.length > limit, ...object ? { object } : {} }
  }
  if (projectName === undefined) return answer([], tierMode ? bigQueryTierProjects : Object.keys(bigQueryIndex).map((name, i) => ({ name, kind: 'bqProject', tier: i === 0 ? 'billing' : 'starred' })))
  const project = bigQueryNamed(Object.keys(bigQueryIndex), projectName)
  if (!project) return { state: 'absent', path: request.path, items: [], truncated: false }
  if (datasetName === undefined) return answer([project], Object.keys(bigQueryIndex[project]).sort().map(name => ({ name, kind: 'bqDataset', detail: 'US' })))
  const dataset = bigQueryNamed(Object.keys(bigQueryIndex[project]), datasetName)
  if (!dataset) return { state: 'absent', path: request.path, items: [], truncated: false }
  const objects = bigQueryIndex[project][dataset]
  if (objectName === undefined) return answer([project, dataset], Object.keys(objects).sort().map(name => ({ name, kind: objects[name].kind })))
  // Resolve these exact wide-table fixtures without changing the ordinary catalog list.
  if (project === 'varia-fake' && dataset === 'sales' && (objectName === 'daily_metrics' || objectName === 'daily_metrics_archive')) {
    const length = objectName === 'daily_metrics' ? 18 : 201
    return answer([project, dataset, objectName], Array.from({ length }, (_, index) => ({
      name: 'measure_' + (index + 1), kind: 'bqColumn', type: 'INT64'
    })), { name: objectName, kind: 'bqTable', detailed: true, bytes: 128 * 1024 * 1024 })
  }
  const name = bigQueryNamed(Object.keys(objects), objectName)
  if (!name) return { state: 'ready', path: [project, dataset], items: [], truncated: false }
  const { columns, kind, ...facts } = objects[name]
  return answer([project, dataset, name], columns.map(column => ({ ...column, kind: 'bqColumn' })), { name, kind, detailed: true, ...facts })
}
const sqlServerLookupTables = {
  Orders: {
    object: { name: 'Orders', kind: 'table', detailed: true },
    items: [
      { name: 'OrderId', kind: 'column', type: 'int', nullable: false, detail: 'PK · IDENTITY' },
      { name: 'CustomerId', kind: 'column', type: 'int', nullable: false, detail: 'FK' },
      { name: 'PlacedAt', kind: 'column', type: 'datetime2(7)', nullable: false },
      { name: 'TotalAmount', kind: 'column', type: 'decimal(18,2)', nullable: true },
      { name: 'PK_Orders', kind: 'key', subtype: 'primary', detail: '(OrderId)' },
      { name: 'IX_Orders_CustomerId', kind: 'index', subtype: 'nonclustered', detail: '(CustomerId) INCLUDE (PlacedAt, TotalAmount)' },
      { name: 'FK_Orders_Customers', kind: 'foreignKey', subtype: 'outgoing', detail: '(CustomerId) → dbo.Customers(Id)' },
      { name: 'FK_OrderLines_Orders', kind: 'foreignKey', subtype: 'incoming', detail: 'dbo.OrderLines(OrderId) → (OrderId)' }
    ]
  },
  CustomerAppData: {
    object: { name: 'CustomerAppData', kind: 'table', detailed: true },
    items: [
      { name: 'CustomerId', kind: 'column', type: 'int', nullable: false, detail: 'PK · IDENTITY' },
      { name: 'AccountCode', kind: 'column', type: 'nvarchar(40)', nullable: false, detail: 'UK' },
      { name: 'RegionId', kind: 'column', type: 'int', nullable: false, detail: 'FK' },
      { name: 'CreatedAt', kind: 'column', type: 'datetime2(3)', nullable: false },
      { name: 'PK_CustomerAppData', kind: 'key', subtype: 'primary', detail: '(CustomerId)' },
      { name: 'UQ_CustomerAppData_AccountCode', kind: 'key', subtype: 'unique', detail: '(AccountCode)' },
      { name: 'IX_CustomerAppData_RegionId', kind: 'index', subtype: 'nonclustered', detail: '(RegionId) INCLUDE (AccountCode)' },
      { name: 'FK_CustomerAppData_Regions', kind: 'foreignKey', subtype: 'outgoing', detail: '(RegionId) → dbo.Regions(Id)' },
      { name: 'FK_Orders_CustomerAppData', kind: 'foreignKey', subtype: 'incoming', detail: 'dbo.Orders(CustomerId) → (CustomerId)' }
    ]
  },
  CustomerMaster: {
    object: { name: 'CustomerMaster', kind: 'table', detailed: true },
    items: [
      { name: 'CustomerId', kind: 'column', type: 'int', nullable: false, detail: 'PK · IDENTITY' },
      { name: 'DisplayName', kind: 'column', type: 'nvarchar(120)', nullable: false },
      { name: 'PK_CustomerMaster', kind: 'key', subtype: 'primary', detail: '(CustomerId)' }
    ]
  }
}
function sqlServerLookup(request) {
  const [database, schema, objectName] = request.path
  if (!database) return { state: 'ready', path: [], items: [{ name: 'AppData', kind: 'database' }, { name: 'master', kind: 'database' }], truncated: false }
  if (!schema) return { state: 'ready', path: [database], items: [{ name: 'dbo', kind: 'schema' }], truncated: false }
  if (!objectName) return { state: 'ready', path: [database, schema], items: Object.keys(sqlServerLookupTables).map(name => ({ name, kind: 'table' })), truncated: false }
  const resolvedSchema = schema === '*' ? 'dbo' : schema
  const key = Object.keys(sqlServerLookupTables).find(name => name.toLowerCase() === objectName.toLowerCase())
  if (!key || resolvedSchema.toLowerCase() !== 'dbo') return { state: 'ready', path: [database, resolvedSchema], items: [], truncated: false }
  const entry = sqlServerLookupTables[key]
  return { state: 'ready', path: [database, 'dbo', entry.object.name], items: entry.items, truncated: false,
    object: request.prefix ? entry.object : { ...entry.object, starVisibilityKnown: true } }
}
const databaseRows = async () => await controlled('spaced-databases') ? [...workbenchDatabases, ...spacedDatabases] : workbenchDatabases
const serverRoles = ['##MS_DatabaseConnector##', '##MS_LoginManager##', 'bulkadmin', 'dbcreator', 'public', 'securityadmin', 'serveradmin', 'sysadmin']
// Object Explorer's fixture tree (explorer.children), on a SQL Server 2022 box: the catalogue's static folders, and
// these rows in the folders (and kinds) that list them. Every database has dbo.Orders; Audits fails until allow/audits
// exists. The SSIS Catalog has one folder, Finance, with the project Loads (an entry point and a child package) and the
// environment Test.
const explorerProfile = { band: 16, engine: 'box', edition: 3, linux: false }
// Search Objects' fixture index: AppData's dbo.Orders, a procedure whose definition names it, and a trigger on it.
const searchObjects = [
  { object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, folder: 'tables', label: 'dbo.Orders' },
  { object: { kind: 'procedure', database: 'AppData', schema: 'dbo', name: 'usp_ShipOrders' }, folder: 'storedProcedures', label: 'dbo.usp_ShipOrders',
    definition: 'CREATE PROCEDURE dbo.usp_ShipOrders AS\n  UPDATE dbo.Orders SET shipped = 1;' },
  { object: { kind: 'trigger', database: 'AppData', name: 'trg_Orders', parent: { kind: 'table', schema: 'dbo', name: 'Orders' } }, folder: 'tableTriggers', label: 'dbo.Orders.trg_Orders' }
]
const indexStatus = definitions => ({ state: 'ready', databases: 1, indexed: 1, objects: searchObjects.length, modules: definitions ? 1 : 0, cut: 0, skipped: [], definitions, builtAt: '2026-11-03T12:00:00Z' })
/** A search of the fixture index with the real backend's options (a regular expression as JavaScript reads it, enough here). */
function searchFixture({ text, caseSensitive, wholeWord, regex, in: scope = 'all', kinds }) {
  let pattern
  try { pattern = new RegExp(regex ? text : text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'gm' : 'gim') }
  catch { return { hits: [], total: 0, partial: false, elapsedMs: 0, index: indexStatus(true), problem: 'The regular expression is not valid.' } }
  const find = value => {
    for (const match of value.matchAll(pattern)) {
      const before = value[match.index - 1] ?? '', after = value[match.index + match[0].length] ?? ''
      if (!wholeWord || (!/[\w@#$]/.test(before) && !/[\w@#$]/.test(after))) return match
    }
  }
  const hits = searchObjects.flatMap(({ definition, ...item }) => {
    if (kinds && !kinds.includes(item.object.kind)) return []
    const name = scope !== 'definitions' ? find(item.object.name) : undefined
    const body = scope !== 'names' && definition ? find(definition) : undefined
    if (!name && !body) return []
    const start = body ? definition.lastIndexOf('\n', body.index - 1) + 1 : 0
    const stop = body ? definition.indexOf('\n', body.index) : -1
    const end = stop < 0 ? definition?.length ?? 0 : stop
    const line = body ? definition.slice(0, body.index).split('\n').length : 0
    return [{ ...item, ...name ? { range: [item.label.length - item.object.name.length + name.index, name[0].length] } : {},
      ...body ? { definition: { line, column: body.index - start + 1, preview: definition.slice(start, end), range: [body.index - start, body[0].length], before: false, after: false, matches: 1, cut: false } } : {} }]
  })
  return { hits, total: hits.length, partial: false, elapsedMs: 1, index: indexStatus(true) }
}
const explorerRows = {
  systemDatabases: () => ['master', 'model', 'msdb', 'tempdb'].map(name => explorerObject({ kind: 'database', name }, name, { subtype: 'system', hasChildren: true })),
  databaseSnapshots: () => [explorerObject({ kind: 'database', name: 'AppData_Snapshot' }, 'AppData_Snapshot', { subtype: 'snapshot', icon: 'device-camera', hasChildren: true })],
  databases: () => [explorerObject({ kind: 'database', name: 'AppData' }, 'AppData', { hasChildren: true })],
  tables: owner => [explorerObject({ kind: 'table', database: owner.name, schema: 'dbo', name: 'Orders' }, 'dbo.Orders', { hasChildren: true, created: '2024-05-01T09:30:00' })],
  queryStore: owner => [
    explorerObject({ kind: 'queryStoreView', database: owner.name, name: 'regressed' }, 'Regressed Queries', { icon: 'graph', detail: 'Queries whose performance regressed over the time window' }),
    explorerObject({ kind: 'queryStoreView', database: owner.name, name: 'topResource' }, 'Top Resource Consuming Queries', { icon: 'layers', detail: 'Queries with the highest resource consumption' }),
    explorerObject({ kind: 'queryStoreView', database: owner.name, name: 'tracked' }, 'Tracked Queries', { icon: 'milestone', detail: 'Inspect specific queries by query_id or SQL text' }),
    explorerObject({ kind: 'queryStoreView', database: owner.name, name: 'forcedPlans' }, 'Queries With Forced Plans', { icon: 'pass', detail: 'Queries with forced execution plans in Query Store' }),
    explorerObject({ kind: 'queryStoreView', database: owner.name, name: 'overview' }, 'Query Store Overview', { icon: 'history', detail: 'Configuration, storage usage, and summary metrics' })
  ],
  columns: owner => [
    explorerObject({ kind: 'column', database: owner.database, parent: { kind: owner.kind, schema: owner.schema, name: owner.name }, name: 'Id' }, 'Id', { sublabel: '(PK, int, not null)', icon: 'key' }),
    explorerObject({ kind: 'column', database: owner.database, parent: { kind: owner.kind, schema: owner.schema, name: owner.name }, name: 'CustomerName' }, 'CustomerName', { sublabel: '(nvarchar(100), null)' })
  ],
  logins: () => fixtureLogins.map(fixtureLogin),
  serverRoles: () => serverRoles.map(name => explorerObject({ kind: 'serverRole', name }, name)),
  cryptographicProviders: () => [explorerObject({ kind: 'cryptographicProvider', name: 'Test EKM Provider' }, 'Test EKM Provider')],
  audits: () => [explorerObject({ kind: 'audit', name: 'LoginAudit' }, 'LoginAudit')],
  serverAuditSpecifications: () => [explorerObject({ kind: 'serverAuditSpecification', name: 'LoginAuditSpec' }, 'LoginAuditSpec')],
  sqlServerLogs: () => serverErrorLogs.map((log, archive) => explorerObject({ kind: 'serverErrorLog', name: String(archive) },
    `${archive === 0 ? 'Current' : `Archive #${archive}`}${log.date ? ` - ${log.date.slice(0, 16).replace('T', ' ')}` : ''}`)),
  integrationServicesCatalogs: () => [explorerObject({ kind: 'ssisCatalog', name: 'SSISDB' }, 'SSISDB', { hasChildren: true })],
  ssisFolders: () => [explorerObject({ kind: 'ssisFolder', name: 'Finance' }, 'Finance', { hasChildren: true })],
  ssisProjects: owner => [explorerObject({ kind: 'ssisProject', ssisFolder: owner.name, name: 'Loads' }, 'Loads', { hasChildren: true, sublabel: '(Deployed 2026-10-21 14:05)' })],
  ssisEnvironments: owner => [explorerObject({ kind: 'ssisEnvironment', ssisFolder: owner.name, name: 'Test' }, 'Test', { sublabel: '(2 variables)' })],
  // By name, as the backend lists a project's packages.
  ssisPackages: owner => [
    explorerObject({ kind: 'ssisPackage', ssisFolder: owner.ssisFolder, ssisProject: owner.name, name: 'Child.dtsx' }, 'Child.dtsx', { subtype: 'child', icon: 'symbol-file' }),
    explorerObject({ kind: 'ssisPackage', ssisFolder: owner.ssisFolder, ssisProject: owner.name, name: 'Daily.dtsx' }, 'Daily.dtsx', { subtype: 'entryPoint' })
  ],
  // SQL Server Agent's Proxies (AG-8b): the Proxies folder (list agentProxies, as its folder is named) lists a folder per subsystem,
  // and each subsystem (whose kind lists agentProxies too) the proxies active to it; Security › Credentials. Subsystems by label, as the backend lists them.
  agentProxies: owner => owner.kind !== 'agentProxySubsystem' ? [...proxySubsystems].sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' })).map(subsystem => explorerObject({ kind: 'agentProxySubsystem', name: subsystem.name }, subsystem.label, { hasChildren: true })) : fakeProxies.filter(proxy => proxy.subsystems.includes(proxySubsystems.find(subsystem => subsystem.name === owner.name)?.id)).map(proxy => explorerObject({ kind: 'agentProxy', name: proxy.name }, proxy.name)),
  agentAlerts: () => agentAlertRows.map(alert => explorerObject({ kind: 'agentAlert', name: alert.name }, alert.name, { ...alert.enabled ? {} : { status: 'disabled' } })),
  agentOperators: () => agentOperatorRows.map(operator => explorerObject({ kind: 'agentOperator', name: operator.name }, operator.name, { ...operator.enabled ? {} : { status: 'disabled' } })),
  credentials: () => fakeCredentials.map(credential => explorerObject({ kind: 'credential', name: credential.name }, credential.name)),
  // The Jobs folder in name order, with each job's id and a disabled job's status, as CatalogSql lists them (AG-12's chips).
  agentJobs: (_, listedEnabled = !!controlDirectory && existsSync(join(controlDirectory, 'agent-listed-enabled')), filter = undefined) => agentTreeJobs().filter(job => jobCategoryKept(job, filter)).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    // With agent-listed-enabled the folder lists every job enabled, as if listed before one was disabled elsewhere, so only the
    // live read can dim it.
    .map(job => explorerObject({ kind: 'agentJob', name: job.name }, job.name, { jobId: job.id.toUpperCase(), ...job.category ? { jobCategory: job.category } : {}, ...job.enabled || listedEnabled ? {} : { status: 'disabled' } }))
}
/** The Jobs folder's Category filter (Filter by category), as CatalogSql compares syscategories.name. */
function jobCategoryKept(job, filter) {
  const category = filter?.category
  if (!category) return true
  const name = job.category ?? ''
  return category.op === 'equals' ? name === category.value : category.op === 'contains' ? name.includes(category.value) : !name.includes(category.value)
}
const agentListings = new Set(['agentProxies', 'agentAlerts', 'agentOperators', 'credentials', 'agentJobs'])
// The control file agent-extra-job: a job created elsewhere (another session's sp_add_job), which only the Jobs folder lists.
const agentExtraJob = { id: 'a1b2c3d4-0000-4000-8000-0000000000ee', name: 'Archive', enabled: true }
const agentTreeJobs = () => [...agentJobs, ...controlDirectory && existsSync(join(controlDirectory, 'agent-extra-job')) ? [agentExtraJob] : []]
/** agent.treeProbe's status (AG-12): Agent XPs on, the service running, and each msdb table's count and checksum, the jobs' from the Jobs folder's jobs. */
function agentTreeStatus() {
  const jobs = agentTreeJobs()
  const checksum = jobs.reduce((sum, job) => sum + parseInt(job.id.slice(-4), 16) + job.name.length + (job.enabled ? 1 : 0), 0)
  const tables = { jobs: [jobs.length, checksum], alerts: [1, 100], operators: [1, 100], proxies: [1, 100], assignments: [1, 100] }
  return [{ id: 'agentXps', value: 1 }, { id: 'serviceState', value: 4 }, ...Object.entries(tables).flatMap(([id, [count, sum]]) => [{ id: id + 'Count', value: count }, { id: id + 'Checksum', value: sum }])]
}
// What extra/<folder> adds: a role or table created since the folder was first listed.
const explorerExtras = {
  serverRoles: () => explorerObject({ kind: 'serverRole', name: 'VariaAuditors' }, 'VariaAuditors'),
  tables: owner => explorerObject({ kind: 'table', database: owner.name, schema: 'dbo', name: 'Shipments' }, 'dbo.Shipments', { hasChildren: true }),
  ssisFolders: () => explorerObject({ kind: 'ssisFolder', name: 'Sales' }, 'Sales', { hasChildren: true }),
  ssisProjects: owner => explorerObject({ kind: 'ssisProject', ssisFolder: owner.name, name: 'Nightly' }, 'Nightly', { hasChildren: true, sublabel: '(Deployed 2026-10-22 09:30)' })
}
/** The SSIS catalog probe's fingerprints: each view's count 1 and checksum 100, and one more row per extra/ssis* cue. */
function catalogFingerprints() {
  const extra = folder => !!controlDirectory && existsSync(join(controlDirectory, 'extra', folder))
  const views = ['folders', 'projects', 'packages', 'environments', 'variables', 'references', 'parameters', 'properties']
  const more = { folders: extra('ssisFolders') ? 1 : 0, projects: extra('ssisProjects') ? 1 : 0 }
  return views.flatMap(view => [{ id: view + 'Count', value: 1 + (more[view] ?? 0) }, { id: view + 'Checksum', value: 100 + 7 * (more[view] ?? 0) }])
}
// The Logins folder (D4): a login of each kind the login menus tell apart, in SQL Server's name order: [name, principal_id,
// type, what sys.server_principals, sys.server_permissions and sys.sql_logins say of it].
const fixtureLogins = [
  ['##MS_PolicyTsqlExecutionLogin##', 257, 'S', { disabled: true, policyChecked: true }],
  ['AppUser', 300, 'S', { policyChecked: true, expirationChecked: true }],
  ['CONTOSO\\Ops', 301, 'G', {}],
  ['Denied', 302, 'S', { connectDenied: true, policyChecked: true }],
  ['Locked', 303, 'S', { policyChecked: true, expirationChecked: true }],
  ['NT SERVICE\\SQLSERVERAGENT', 304, 'U', {}],
  ['Retired', 305, 'S', { disabled: true, connectDenied: true, policyChecked: true }],
  ['sa', 1, 'S', { disabled: true, policyChecked: true }]
]
/** A login row as the backend lists it (ExplorerQueries' logins listing). */
function fixtureLogin([name, principalId, type, state]) {
  const facts = { disabled: false, connectDenied: false, policyChecked: false, expirationChecked: false, ...state }
  const status = loginStatusOf(facts.disabled, facts.connectDenied)
  return explorerObject({ kind: 'login', name }, name, { subtype: loginSubtypeOf(principalId, type, name), detail: loginDetail(type, facts), ...status ? { status } : {}, ...facts.connectDenied ? { connectDenied: true } : {} })
}
function explorerObject(object, label, fields = {}) { return { ref: { type: 'object', object }, label, icon: kindSpecs[object.kind].icon, hasChildren: false, ...fields } }
async function explorerChildren({ node, subtype, filter }) {
  const owner = node.type === 'object' ? node.object : node.owner
  const statics = staticChildren(node.type === 'object' ? { kind: node.object.kind, subtype } : { folder: node.folder }, explorerProfile)
    .map(folder => ({ ref: { type: 'folder', owner, folder }, label: folderSpecs[folder].label, icon: 'folder', hasChildren: true, ...folder === 'queryStore' ? { sublabel: 'Enabled' } : {} }))
  if (node.type === 'folder' && node.folder === 'audits' && !await controlled(join('allow', 'audits'))) {
    return { nodes: statics, elapsedMs: 1, error: { code: 'PERMISSION_DENIED', message: 'You do not have permission to view Audits.', retryable: true } }
  }
  // A folder lists its rows; an object whose kind lists rows (the SSIS catalog's folders) lists them after its folders.
  const list = node.type === 'folder' ? node.folder : kindSpecs[node.object.kind].list
  const extra = node.type === 'folder' && explorerExtras[node.folder] && await controlled(join('extra', node.folder)) ? [explorerExtras[node.folder](owner)] : []
  // With the control file agent-node: SQL Server Agent's node after the server's folders, and Job Activity Monitor after its
  // Jobs folder, as SingletonNode lists them (the agent-jobs suite; other suites keep the tree they check).
  const singleton = kind => explorerObject({ kind }, kindSpecs[kind].title, { hasChildren: kind === 'agent' })
  const agent = node.type !== 'object' || !await controlled('agent-node') ? [] : node.object.kind === 'server' ? [singleton('agent')] : node.object.kind === 'agent' ? [singleton('agentJobActivity')] : []
  // Proxies and credentials (AG-8b) list only for the Agent suites too.
  const rows = list && (!agentListings.has(list) || await controlled('agent-node')) ? (list === 'agentJobs' ? explorerRows.agentJobs(owner, undefined, filter) : explorerRows[list]?.(owner)) ?? [] : []
  const nodes = [...node.type === 'object' && node.object.kind === 'agent' ? [...statics.slice(0, 1), ...agent, ...statics.slice(1)] : [...statics, ...agent], ...rows, ...extra]
  return { nodes, total: nodes.length, elapsedMs: 1 }
}
// Stored results of this process (one backend generation), by resultId, as the real result store keeps them. Rows come
// from `rowAt`; pages are encoded per block of `pageRows` when first read (a few are kept), so a million-row set costs
// nothing until it is read. While a set streams, only whole blocks are readable, like the real store's sealed pages.
const stored = new Map()
let nextResultId = 1
const globalBytes = 256 * 1024 * 1024
// The bytes each result pretends to hold: a directive's `memory=` share of the budget, split across its result sets. They
// count until results.close releases them or the tab's next script replaces them (as ResultStore.BeginQuery does), and
// usage is their sum across tabs.
const heldBytes = new Map()
/** Results a directive's `packed=` reports as compressed: their ratio, and whether one is unpacking. */
const packedResults = new Map()
/** Pinned baselines held independently of query sessions (max 8, capped at 25% of globalBytes). */
const pinnedBaselines = new Map()
const maxPinnedBaselines = 8
const baselineLimitBytes = () => Math.floor(globalBytes * 0.25)
const baselineUsedBytes = () => { let sum = 0; for (const item of pinnedBaselines.values()) sum += item.storedBytes; return sum }
const sessionResults = new Map()
const usedBytes = () => { let used = 0; for (const bytes of heldBytes.values()) used += bytes; return used }
/** A new script on a session releases that session's earlier results. */
function beginQuery(sessionId) {
  for (const resultId of sessionResults.get(sessionId) ?? []) { heldBytes.delete(resultId); packedResults.delete(resultId) }
  sessionResults.set(sessionId, [])
}
// The last sample sent in an event or summary. Report changes on the timer and after a close.
let reportedBytes = -1
// A summary carries no detail: the next check sends one even when usage is unchanged (SqlService.detailPending).
let detailPending = false
let memorySeq = 0
function reportMemory() {
  const used = usedBytes()
  if (used === reportedBytes && !detailPending) return
  reportedBytes = used
  detailPending = false
  write(FrameKind.EVENT, 0, 0, { type: 'results.memory', usedBytes: used, globalBytes, seq: ++memorySeq, detail: memoryDetail(used) })
}
/** The event's detail as the real backend sends it. Without a `packed=` directive nothing is compressed: stored equals the
 *  rows as read, every result is raw and the codec is off. Packed results charge their compressed size; a small cache of
 *  unpacked pages comes out of what they charge, and the codec's counters are fixed figures. */
function memoryDetail(used) {
  let logical = 0, compressed = 0, packedLogical = 0
  const entries = [...heldBytes].filter(([, bytes]) => bytes > 0).map(([resultId, bytes]) => {
    const packed = packedResults.get(resultId)
    const logicalBytes = packed ? Math.round(bytes * packed.ratio) : bytes
    logical += logicalBytes
    if (packed) { compressed += bytes; packedLogical += logicalBytes }
    return { resultId, logicalBytes, storedBytes: bytes, state: packed ? (packed.unpacking ? 'unpacking' : 'packed') : 'raw', ...packed?.unpacking ? { progress: 62 } : {}, ...pinnedBaselines.has(resultId) ? { baseline: true } : {} }
  })
  const cache = Math.round(compressed * 0.07)
  const largest = entries.sort((a, b) => b.logicalBytes - a.logicalBytes).slice(0, 8)
  const on = compressed > 0
  const codec = on
    ? { name: 'zstd', level: 2, pagesPacked: 15420, pagesUnpacked: 4210, packInputBytes: 342 * 1048576, packMicroseconds: 1_000_000, unpackOutputBytes: 1638 * 1048576, unpackMicroseconds: 1_000_000, cacheHits: 968, cacheLookups: 1000, lastUnpackMicroseconds: 380_000 }
    : { pagesPacked: 0, pagesUnpacked: 0, packInputBytes: 0, packMicroseconds: 0, unpackOutputBytes: 0, unpackMicroseconds: 0, cacheHits: 0, cacheLookups: 0, lastUnpackMicroseconds: 0 }
  const baselines = [...pinnedBaselines.values()].map(b => ({ resultId: b.resultId, label: b.label, rows: b.rows, logicalBytes: b.logicalBytes, storedBytes: b.storedBytes, state: b.state, createdAt: b.createdAt }))
  return {
    logicalBytes: logical, storedBytes: used - cache, compressedBytes: compressed - cache, packedLogicalBytes: packedLogical, cacheBytes: cache, largest, codec,
    heap: { committedBytes: 64 * 1024 * 1024, freeBytes: 8 * 1024 * 1024 },
    ...baselines.length > 0 ? { baselines, baselineUsedBytes: baselineUsedBytes(), baselineLimitBytes: baselineLimitBytes() } : {}
  }
}
const indexedConnections = new Set()
let lastIndexBytes = -1
let indexMemorySeq = 0
let indexLimitBytes = 512 * 1024 * 1024
/** The saved index as main configured it (explorer.indexStore.configure): a store that saves holds 12 files of 3 MiB for
 *  each indexed connection, until explorer.indexStore.clear. */
let indexStore
let indexStoreSaved = new Set()
function indexStoreStatus() {
  if (!indexStore) return undefined
  const saves = indexStore.mode === 'encrypted' || indexStore.mode === 'clearText'
  return { mode: indexStore.mode, files: saves ? 12 * indexStoreSaved.size : 0, bytes: saves ? 3 * 1024 * 1024 * indexStoreSaved.size : 0, limitBytes: indexStore.limitMiB * 1024 * 1024 }
}
function reportIndexMemory(force = false) {
  const usedBytes = indexedConnections.size * 16 * 1024 * 1024
  if (lastIndexBytes === usedBytes && !force) return
  lastIndexBytes = usedBytes
  const store = indexStoreStatus()
  write(FrameKind.EVENT, 0, 0, { type: 'explorer.index.memory', usedBytes, globalBytes: indexLimitBytes, seq: ++indexMemorySeq, detail: indexMemoryDetail(indexedConnections.size, store), ...store ? { store } : {} })
}
/** What the index holds (IndexMemoryReport), per connection: 16 MiB of 2 records, 5 names and 9 definitions, its 1,200 packed
 *  definitions 42 MiB of text in 6 MiB of frames. */
function indexMemoryDetail(connections, store) {
  const MiB = 1024 * 1024
  const saves = store && (store.mode === 'encrypted' || store.mode === 'clearText')
  return {
    connections, objects: 24105 * connections, texts: 15500 * connections, references: 26350 * connections, definitions: 4700 * connections, packedDefinitions: 1550 * connections,
    definitionTexts: 3000 * connections, packedTexts: 1200 * connections, packedBytes: 6 * MiB * connections, packedTextBytes: 42 * MiB * connections, cut: 0, childrenLeftOut: 0,
    recordBytes: 2 * MiB * connections, nameBytes: 5 * MiB * connections, definitionBytes: 9 * MiB * connections, readingBytes: 0,
    stubBytes: 0, listingBytes: 0, leasedEvictedBytes: 0, scratchBytes: 0, pendingWriteBytes: 0, sqliteNativeBytes: saves ? 9 * MiB : 0,
    ...connections > 0 ? { lastBuildMs: 920 } : {}
  }
}
/** A summary's budget, which counts as reported (SqlService.SummaryBudget). */
function summaryBudget() {
  const used = usedBytes()
  reportedBytes = used
  detailPending = true
  return { usedBytes: used, globalBytes, queryBytes: globalBytes / 2, seq: ++memorySeq }
}
const column = (name, dataType) => ({ name, dataType, wire: 'text', nullable: true })
const available = result => result.complete ? result.read : Math.floor(result.read / result.pageRows) * result.pageRows
const describe = result => ({
  resultId: result.resultId, index: result.index, batchNumber: result.batchNumber, iteration: result.iteration, kind: result.kind, columns: result.columns,
  rowsRead: result.truncated ? result.read * 2 : result.read, rowsStored: result.read, rowsAvailable: available(result), bytesStored: available(result) * 100, truncatedCells: 0,
  ...result.rowsTotal !== undefined ? { rowsTotal: result.rowsTotal, residence: 'memory' } : {},
  state: result.complete ? 'complete' : 'open', incomplete: result.incomplete ?? false, ...result.truncated ? { truncated: result.truncated } : {},
  ...result.name ? { name: result.name } : {}
})
function storeResult(set, index) {
  const result = {
    resultId: nextResultId++, index, batchNumber: set.batchNumber ?? 1, iteration: set.iteration ?? 1, kind: set.kind ?? 'rows', columns: set.columns,
    rowAt: set.rowAt ?? (row => set.rows[row]), pageRows: set.pageRows ?? 64, read: set.read ?? set.rows.length, complete: set.complete ?? true, pages: new Map(),
    ...set.rowsTotal !== undefined ? { rowsTotal: set.rowsTotal } : {},
    ...set.name ? { name: set.name } : {}
  }
  stored.set(result.resultId, result)
  return result
}
/** The page of block `block`, encoded on first use; at most 64 are kept. */
function pageOf(result, block) {
  let page = result.pages.get(block)
  if (!page) {
    const first = block * result.pageRows, rows = Math.min(result.pageRows, available(result) - first)
    page = { firstRow: first, rows, body: encodePage({ resultId: result.resultId, firstRow: first, columns: result.columns, rows: Array.from({ length: rows }, (_, i) => result.rowAt(first + i)) }) }
    if (result.complete || rows === result.pageRows) {
      result.pages.set(block, page)
      if (result.pages.size > 64) result.pages.delete(result.pages.keys().next().value)
    }
  }
  return page
}
const decodedPageAt = result => row => decodePage(pageOf(result, Math.floor(row / result.pageRows)).body, result.columns)
// results.view: a sorted order over the rows readable when it was built, read like a result by view position. Text sorts
// by ordinal value or by length (chars counts UTF-16 units, bytes UTF-8's), numbers by value, NULL lowest; the real
// backend's collation-aware order is checked by its own checks.
let nextViewId = 1
const numericTypes = new Set(['tinyint', 'smallint', 'int', 'bigint', 'decimal', 'numeric', 'float', 'real', 'money', 'smallmoney', 'bit'])
function buildView(result, sort, filters = []) {
  const rows = available(result)
  let order = Array.from({ length: rows }, (_, row) => row)
  // Shapes' cells: text, NULL, bytes, a stored prefix ({ value, truncated }) or a failed read ({ error }), which sorts as NULL.
  const cellOf = (row, column) => {
    const cell = result.rowAt(row)[column], value = cell !== null && typeof cell === 'object' && !(cell instanceof Uint8Array) ? cell.value : cell
    return value === null || value === undefined ? null : value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : String(value)
  }
  const compareKey = (a, b, { column, descending, mode }) => {
    const x = cellOf(a, column), y = cellOf(b, column)
    let order = x === y ? 0 : x === null ? -1 : y === null ? 1 : 0
    if (order === 0 && x !== null && y !== null) {
      const numeric = numericTypes.has(result.columns[column].dataType)
      order = mode === 'chars' && !numeric ? x.length - y.length
        : mode === 'bytes' && !numeric ? Buffer.byteLength(x) - Buffer.byteLength(y)
          : numeric ? Number(x) - Number(y) : x < y ? -1 : x > y ? 1 : 0
    }
    return descending ? -order : order
  }
  // Filters (results.view's filters): values equal and ordered case-insensitively without trailing spaces (a CI
  // collation), numbers as numbers; the real backend's collation and type rules are checked by its own checks.
  const valueOf = (row, column) => { const text = cellOf(row, column); return text === null ? null : numericTypes.has(result.columns[column].dataType) ? Number(text) : text.replace(/ +$/, '').toLowerCase() }
  const compareValues = (x, y) => x < y ? -1 : x > y ? 1 : 0
  const resolved = []
  for (const filter of filters) {
    if (filter.op === 'duplicates') {
      const keyOf = row => JSON.stringify(filter.columns.map(column => valueOf(row, column)))
      const groups = new Map()
      for (const row of order) { const key = keyOf(row); groups.set(key, [...(groups.get(key) ?? []), row]) }
      order = [...groups.values()].filter(group => group.length > 1).flat()
      resolved.push(filter)
      continue
    }
    if (filter.op === 'groups') {
      // A checklist's snapshot: the rows of the values it ticks, frozen by the first view that uses it.
      const snapshot = result.snapshots?.get(filter.snapshotId)
      if (!snapshot) throw Object.assign(new Error('This column\'s value list was closed. Open the column\'s filter again.'), { code: 'VIEW_NOT_FOUND' })
      if (snapshot.column !== filter.column) throw Object.assign(new Error('A groups filter\'s value list is of another column.'), { code: 'INVALID_PARAMS' })
      const frozen = freezeSnapshot(snapshot)
      const named = new Set(frozen.groups.map(group => snapshot.groups[group].key))
      order = order.filter(row => { const value = valueOf(row, filter.column); return (value === null ? frozen.nulls : named.has(value)) === frozen.keep })
      // What it keeps, as the real backend's digest names it: the same ticks over the same rows give the same digest.
      const digest = createHash('sha256').update(JSON.stringify([filter.column, frozen.keep, frozen.nulls, frozen.groups.map(group => snapshot.groups[group].row)])).digest('hex').slice(0, 32)
      resolved.push({ op: 'groups', column: filter.column, snapshotId: filter.snapshotId, keep: frozen.keep, values: frozen.groups.length, nulls: frozen.nulls, ...frozen.groups.length === 1 ? { row: snapshot.groups[frozen.groups[0]].row } : {}, digest })
      continue
    }
    if (filter.op === 'kind') {
      // A comparison's rows of some kinds, read from its change index (a changed entry's halves are changed).
      if (!result.diffIndex) throw Object.assign(new Error("Only a comparison's rows can be filtered by kind."), { code: 'INVALID_PARAMS' })
      const kinds = new Set(filter.kinds)
      order = order.filter(row => kinds.has(result.diffIndex[row]?.kind))
      resolved.push({ op: 'kind', kinds: ['same', 'changed', 'added', 'removed'].filter(kind => kinds.has(kind)) })
      continue
    }
    if (filter.op === 'keepRows') {
      // Keep Selected Rows: the base rows at the positions a selection covers (each once), or the rows it resolved to.
      let kept = filter.rows
      if (filter.cells) {
        const source = filter.cells.viewId === undefined ? undefined : result.views?.get(filter.cells.viewId)
        if (filter.cells.viewId !== undefined && !source) throw Object.assign(new Error('This sorted view was closed. Sort the results again.'), { code: 'VIEW_NOT_FOUND' })
        const positions = new Set(filter.cells.ranges.flatMap(([first, count]) => Array.from({ length: Math.max(0, Math.min(count, (source?.order.length ?? rows) - first)) }, (_, at) => first + at)))
        if (positions.size > 4095) throw Object.assign(new Error('Select at most 4,095 rows to keep.'), { code: 'TOO_LARGE' })
        kept = [...positions].map(position => source ? source.order[position] : position)
        if (!kept.length) throw Object.assign(new Error('Select at least one row to keep.'), { code: 'INVALID_PARAMS' })
      }
      if (!kept?.length || kept.length > 4095) throw Object.assign(new Error('A keepRows filter names 1 to 4,095 rows.'), { code: 'INVALID_PARAMS' })
      if (kept.some(row => row < 0 || row >= rows)) throw Object.assign(new Error("A filter's rows must be rows of the result."), { code: 'INVALID_PARAMS' })
      const named = new Set(kept)
      order = order.filter(row => named.has(row))
      resolved.push({ op: 'keepRows', rows: [...named].sort((a, b) => a - b) })
      continue
    }
    let picked = filter.rows ?? []
    if (filter.cells) {
      const source = filter.cells.viewId === undefined ? undefined : result.views?.get(filter.cells.viewId)
      if (filter.cells.viewId !== undefined && !source) throw Object.assign(new Error('This sorted view was closed. Sort the results again.'), { code: 'VIEW_NOT_FOUND' })
      picked = filter.cells.ranges.flatMap(([first, count]) => Array.from({ length: Math.max(0, Math.min(count, (source?.order.length ?? rows) - first)) }, (_, at) => source ? source.order[first + at] : first + at))
    }
    const nulls = !!filter.nulls || picked.some(row => valueOf(row, filter.column) === null)
    const reps = []
    for (const row of picked.filter(row => valueOf(row, filter.column) !== null).sort((a, b) => compareValues(valueOf(a, filter.column), valueOf(b, filter.column)) || a - b)) {
      if (!reps.length || valueOf(reps.at(-1), filter.column) !== valueOf(row, filter.column)) reps.push(row)
    }
    // Each value resolves to its lowest row, as the real backend's do, whichever cells named it.
    for (let at = 0; at < reps.length; at++) {
      const value = valueOf(reps[at], filter.column)
      for (let row = 0; row < reps[at]; row++) if (valueOf(row, filter.column) === value) { reps[at] = row; break }
    }
    if (filter.op === 'between') {
      if (!reps.length) throw Object.assign(new Error('Select at least one value that is not NULL to filter between.'), { code: 'INVALID_PARAMS' })
      const low = valueOf(reps[0], filter.column), high = valueOf(reps.at(-1), filter.column)
      order = order.filter(row => { const value = valueOf(row, filter.column); return value !== null && compareValues(value, low) >= 0 && compareValues(value, high) <= 0 })
      resolved.push({ op: 'between', column: filter.column, rows: [reps[0], reps.at(-1)], nulls: false })
      continue
    }
    if (reps.length > 4096) throw Object.assign(new Error('Select at most 4,096 different values to filter by.'), { code: 'TOO_LARGE' })
    const values = new Set(reps.map(row => valueOf(row, filter.column)))
    order = order.filter(row => { const value = valueOf(row, filter.column); return (value === null ? nulls : values.has(value)) === (filter.op === 'in') })
    resolved.push({ op: filter.op, column: filter.column, rows: reps, nulls })
  }
  if (sort.length) order.sort((a, b) => { for (const key of sort) { const order = compareKey(a, b, key); if (order) return order } return a - b })
  return {
    filters: resolved,
    viewId: nextViewId++, resultId: result.resultId, columns: result.columns, order, rowAt: position => result.rowAt(order[position]), pageRows: result.pageRows,
    read: order.length, baseRows: rows, complete: true, pages: new Map(), sealed: result.complete && rows === result.read
  }
}
// results.identify: a row identity per row, the hash of a key column's text or of the whole row's. Text equality here is
// case-insensitive and ignores trailing spaces (a CI collation); the real backend's collation-aware hashing is checked by
// its own checks. Auto picks the first NULL-free unique column, names ending in id, key or guid first.
function identityHash(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0 }
  return hash
}
function buildIdentity(result, by, column) {
  const rows = available(result)
  // A diff's rows are told apart by entry (RowIdentity.Entries): its (input, row) pairs, the lower input id first.
  if (result.kind === 'diff' && result.inputs) {
    const at = role => result.columns.findIndex(item => item.role === role)
    const left = at('leftRow'), right = at('rightRow'), [low, high] = result.inputs.left < result.inputs.right ? [left, right] : [right, left]
    const number = (row, c) => { const cell = result.rowAt(row)[c]; return cell === null || cell === undefined ? '0' : String(cell) }
    const ids = Array.from({ length: rows }, (_, row) => identityHash(`e${Math.min(result.inputs.left, result.inputs.right)}:${number(row, low)}|${Math.max(result.inputs.left, result.inputs.right)}:${number(row, high)}`))
    const entries = ids.filter((value, row) => row === 0 || value !== ids[row - 1])
    return { column: -1, ids, unique: new Set(entries).size === entries.length }
  }
  const textOf = (row, at) => {
    const cell = result.rowAt(row)[at], value = cell !== null && typeof cell === 'object' && !(cell instanceof Uint8Array) ? cell.value : cell
    return value === null || value === undefined ? null : value instanceof Uint8Array ? Buffer.from(value).toString('hex') : String(value).replace(/ +$/, '').toLowerCase()
  }
  const idsBy = at => Array.from({ length: rows }, (_, row) => {
    if (at >= 0) { const text = textOf(row, at); return text === null ? 0 : identityHash('v' + text) }
    return identityHash(result.columns.map((_, c) => { const text = textOf(row, c); return text === null ? '\u0000' : 'v' + text }).join('\u0001'))
  })
  const distinct = ids => new Set(ids).size === ids.length
  if (by === 'column') { const ids = idsBy(column); return { column, ids, unique: distinct(ids) } }
  if (by === 'auto') {
    const ranked = result.columns.map((item, at) => ({ at, named: /(^id|id|key|guid)$/i.test(item.name.trim()) })).filter(item => result.columns[item.at].wire !== 'binary')
      .sort((a, b) => Number(b.named) - Number(a.named) || a.at - b.at)
    for (const { at } of ranked) {
      if (Array.from({ length: rows }, (_, row) => textOf(row, at)).some(text => text === null)) continue
      const ids = idsBy(at)
      if (distinct(ids)) return { column: at, ids, unique: true }
    }
  }
  const ids = idsBy(-1)
  return { column: -1, ids, unique: distinct(ids) }
}
// results.diff: the unified diff of two results as a new result, as UnifiedDiff writes it. Auto matches rows by the first
// column both share whose values are unique and NULL-free in both (names ending in id, key or guid first), else by whole
// rows; position, rows and columns (a composite key, NULL matching NULL, repeats flagged dup) as asked. Text equal
// case-insensitively without trailing spaces is a soft difference (the real backend's collation-aware comparison is
// checked by its own checks), numbers compare by value. Look-alikes (poss) follow ResultDiffer.LookAlikes' rules.
function buildDiff(left, right, exact, context, match = { mode: 'auto' }, layout = 'unified') {
  const visible = result => result.columns.map((item, at) => ({ item, at })).filter(({ item }) => !isHidden(item))
  // ResultDiffer.Pairs: the same name by OrdinalIgnoreCase and the same wire (tests/fixtures/compare-pairing), the first
  // unused right column of each, taken from a queue per name key and wire so wide results pair in linear time.
  const pairQueues = new Map(), pairs = []
  const pairKey = item => item.wire + ':' + nameKey(item.name)
  for (const { item, at } of visible(right)) {
    const queue = pairQueues.get(pairKey(item))
    if (queue) queue.at.push(at)
    else pairQueues.set(pairKey(item), { at: [at], next: 0 })
  }
  for (const { item, at } of visible(left)) {
    const queue = pairQueues.get(pairKey(item))
    if (queue && queue.next < queue.at.length) pairs.push([at, queue.at[queue.next++]])
  }
  if (pairs.length === 0) return undefined
  if (match.mode === 'columns' && match.columns.some(pair => pair >= pairs.length)) return { invalid: 'Choose 1 to 16 different paired columns to match rows by.' }
  const valueOf = cell => cell !== null && typeof cell === 'object' && !(cell instanceof Uint8Array) ? cell.value : cell
  const raw = (result, row, at) => { const value = valueOf(result.rowAt(row)[at]); return value === null || value === undefined ? null : String(value) }
  const numeric = (result, at) => numericTypes.has(result.columns[at].dataType)
  const norm = (result, row, at) => {
    const text = raw(result, row, at)
    return text === null ? null : numeric(result, at) ? String(Number(text)) : text.replace(/ +$/, '').toLowerCase()
  }
  const leftRows = available(left), rightRows = available(right)
  const keyOf = (result, rows, at) => Array.from({ length: rows }, (_, row) => norm(result, row, at))
  const unique = values => !values.includes(null) && new Set(values).size === values.length
  const ranked = pairs.map((pair, index) => ({ pair, index, named: /(id|key|guid)$/i.test(left.columns[pair[0]].name.trim()) })).sort((a, b) => Number(b.named) - Number(a.named) || a.index - b.index)
  let mode = match.mode, keys = [], leftIds, rightIds
  if (mode === 'auto') {
    for (const { pair, index } of ranked) {
      const l = keyOf(left, leftRows, pair[0]), r = keyOf(right, rightRows, pair[1])
      if (unique(l) && unique(r)) { keys = [index]; leftIds = l; rightIds = r; break }
    }
    if (keys.length === 0) mode = 'rows'
  }
  const over = (result, rows, side, chosen) => Array.from({ length: rows }, (_, row) => chosen.map(p => { const text = norm(result, row, pairs[p][side]); return text === null ? '\u0000' : 'v' + text }).join('\u0001'))
  if (mode === 'rows') { const all = pairs.map((_, p) => p); leftIds = over(left, leftRows, 0, all); rightIds = over(right, rightRows, 1, all) }
  // A chosen key column holding a stored prefix is refused, as the real backend does (DIFF_KEY_TRUNCATED).
  const cut = (result, rows, side) => Array.from({ length: rows }, (_, row) => result.rowAt(row)).some(cells => match.columns.some(p => { const cell = cells[pairs[p][side]]; return cell !== null && typeof cell === 'object' && !(cell instanceof Uint8Array) && cell.truncated }))
  if (mode === 'columns' && (cut(left, leftRows, 0) || cut(right, rightRows, 1))) return { keyTruncated: 'A key column holds values too long to compare. Choose another.' }
  if (mode === 'columns') { keys = [...match.columns]; leftIds = over(left, leftRows, 0, keys); rightIds = over(right, rightRows, 1, keys) }
  if (mode === 'position') { leftIds = Array.from({ length: leftRows }, (_, row) => String(row)); rightIds = Array.from({ length: rightRows }, (_, row) => String(row)) }
  // Under columns, an entry whose key occurs more than once on either side is flagged dup.
  const tally = new Map()
  for (const [ids, side] of [[leftIds, 0], [rightIds, 1]]) for (const id of ids) { const counts = tally.get(id) ?? [0, 0]; counts[side]++; tally.set(id, counts) }
  const repeats = id => mode === 'columns' && (tally.get(id)[0] > 1 || tally.get(id)[1] > 1)
  const queues = new Map()
  leftIds.forEach((value, row) => { const queue = queues.get(value) ?? []; queue.push(row); queues.set(value, queue) })
  const matchedLeft = new Array(leftRows).fill(-1), rightMatch = rightIds.map((value, row) => { const i = queues.get(value)?.shift(); if (i === undefined) return -1; matchedLeft[i] = row; return i })
  const entries = []
  const compareCells = (i, j) => {
    const cells = []
    let hard = false
    pairs.forEach(([lc, rc], p) => {
      const a = raw(left, i, lc), b = raw(right, j, rc)
      if (a === b) return
      if (a === null || b === null || norm(left, i, lc) !== norm(right, j, rc)) { cells.push(p); hard = true; return }
      if (numeric(left, lc) && numeric(right, rc)) return
      if (exact) { cells.push(p); hard = true } else cells.push(~p)
    })
    return { cells, hard }
  }
  let at = 0
  while (at < leftRows && matchedLeft[at] < 0) entries.push({ kind: 'removed', left: at++, right: -1, cells: [] })
  rightMatch.forEach((i, j) => {
    if (i < 0) { entries.push({ kind: 'added', left: -1, right: j, cells: [] }); return }
    const { cells, hard } = compareCells(i, j)
    entries.push({ kind: hard ? 'changed' : 'same', left: i, right: j, cells })
    for (let k = i + 1; k < leftRows && matchedLeft[k] < 0; k++) entries.push({ kind: 'removed', left: k, right: -1, cells: [] })
  })
  for (const entry of entries) entry.dup = (entry.left >= 0 && repeats(leftIds[entry.left])) || (entry.right >= 0 && repeats(rightIds[entry.right]))
  // Possible matches over the pairs that did not match rows: 75% equal, min(3) of those values, each the other's unique best.
  let possibleSkipped = false
  const compared = pairs.map((_, p) => p).filter(p => !keys.includes(p))
  const removedEntries = entries.filter(entry => entry.kind === 'removed'), addedEntries = entries.filter(entry => entry.kind === 'added')
  if (mode !== 'position' && compared.length > 0 && removedEntries.length > 0 && addedEntries.length > 0) {
    if (removedEntries.length > 1000 || addedEntries.length > 1000 || removedEntries.length * addedEntries.length * compared.length > 4_000_000) possibleSkipped = true
    else {
      const score = (r, a) => {
        let equal = 0, values = 0
        for (const p of compared) {
          // Equal as the cells compare: with Exact text, text equal only by its collation is not.
          const [lc, rc] = pairs[p], textual = !(numeric(left, lc) && numeric(right, rc))
          const x = exact && textual ? raw(left, r.left, lc) : norm(left, r.left, lc), y = exact && textual ? raw(right, a.right, rc) : norm(right, a.right, rc)
          if (x === y) { equal++; if (x !== null) values++ }
        }
        return 4 * equal >= 3 * compared.length && values >= Math.min(3, compared.length) ? equal : -1
      }
      const best = (list, scoreOf) => {
        let top = -1, found = -1, tie = false
        list.forEach((item, index) => { const value = scoreOf(item); if (value < 0) return; if (value > top) { top = value; found = index; tie = false } else if (value === top) tie = true })
        return tie ? -1 : found
      }
      for (const r of removedEntries) {
        const a = best(addedEntries, item => score(r, item))
        if (a < 0 || removedEntries[best(removedEntries, item => score(item, addedEntries[a]))] !== r) continue
        r.poss = addedEntries[a].right
        addedEntries[a].poss = r.left
      }
    }
  }
  const plain = entry => entry.kind === 'same' && entry.cells.length === 0
  const shown = entries.map(entry => context < 0 || !plain(entry))
  if (context >= 0) entries.forEach((entry, k) => { if (!plain(entry)) for (let d = 1; d <= context; d++) { if (k - d >= 0 && plain(entries[k - d])) shown[k - d] = true; if (k + d < entries.length && plain(entries[k + d])) shown[k + d] = true } })
  // The kind, its flags, then the cells by pair index (the data column's); the marker, both row numbers and the tone are a
  // hidden suffix. A gap goes on the first row after its run: a change's old half.
  const tone = (kind, cells, flags) => [kind, ...flags, ...cells.map(cell => cell < 0 ? '~' + ~cell : String(cell))].join(' ')
  const flagsOf = (entry, gap) => [...entry.dup ? ['dup'] : [], ...entry.poss === undefined ? [] : ['poss=' + (entry.poss + 1)], ...gap > 0 ? ['gap=' + gap] : []]
  // The one-row layout (entry) puts each pair's previous value after the data: the old side's value in a changed cell, NULL elsewhere.
  const oneRow = layout === 'entry'
  const oldOf = (row, hard) => oneRow ? pairs.map((pair, p) => row >= 0 && hard.includes(p) ? left.rowAt(row)[pair[0]] : null) : []
  const rowOf = (result, row, side, marker, r1, r2, toneText, old = oldOf(-1, [])) => [...pairs.map(pair => result.rowAt(row)[pair[side]]), ...old, marker, r1 < 0 ? null : String(r1 + 1), r2 < 0 ? null : String(r2 + 1), toneText]
  const rows = []
  let omitted = 0
  // The change index (DiffIndex): each stored row's kind, change units (a changed entry's on its new half; the fake lists
  // every cell, so it never cuts a tone), hard cells, and a look-alike row's partner as a stored row.
  const index = [], storedOf = new Map()
  entries.forEach((entry, k) => {
    if (!shown[k]) { omitted++; return }
    const flags = flagsOf(entry, omitted)
    omitted = 0
    const hard = entry.cells.filter(cell => cell >= 0)
    if (entry.kind === 'same') rows.push(rowOf(right, entry.right, 1, ' ', entry.left, entry.right, entry.cells.length || flags.length ? tone('same', entry.cells, flags) : null))
    else if (entry.kind === 'added') rows.push(rowOf(right, entry.right, 1, '+', -1, entry.right, tone('added', [], flags)))
    else if (entry.kind === 'removed') rows.push(rowOf(left, entry.left, 0, '−', entry.left, -1, tone('removed', [], flags)))
    else if (oneRow) rows.push(rowOf(right, entry.right, 1, '~', entry.left, entry.right, tone('changed', entry.cells, flags), oldOf(entry.left, hard)))
    else rows.push(rowOf(left, entry.left, 0, '−', entry.left, entry.right, tone('changedOld', entry.cells, flags)), rowOf(right, entry.right, 1, '+', entry.left, entry.right, tone('changedNew', entry.cells, flagsOf(entry, 0))))
    if (entry.kind === 'changed' && oneRow) index.push({ kind: 'changed', units: hard.length, cells: hard })
    else if (entry.kind === 'changed') index.push({ kind: 'changed', units: 0, cells: [] }, { kind: 'changed', units: hard.length, cells: hard })
    else index.push({ kind: entry.kind, units: entry.kind === 'same' ? 0 : 1, cells: [], ...entry.poss === undefined ? {} : { partnerKey: (entry.kind === 'removed' ? 'r' : 'l') + entry.poss } })
    if (entry.poss !== undefined) storedOf.set((entry.kind === 'removed' ? 'l' : 'r') + (entry.kind === 'removed' ? entry.left : entry.right), index.length - 1)
  })
  for (const item of index) if (item.partnerKey !== undefined) { item.partner = storedOf.get(item.partnerKey) ?? -1; delete item.partnerKey }
  const buckets = Math.min(512, index.length), overview = new Array(buckets).fill(0)
  index.forEach((item, row) => { overview[Math.floor(row * buckets / index.length)] |= item.kind === 'changed' ? 1 : item.kind === 'added' ? 2 : item.kind === 'removed' ? 4 : 0 })
  const olds = oneRow ? pairs.map((pair, p) => ({ ...left.columns[pair[0]], name: right.columns[pair[1]].name + ' (old)', role: 'old', of: p })) : []
  const columns = [...pairs.map(pair => right.columns[pair[1]]), ...olds, { ...column('Change', 'nvarchar(1)'), role: 'mark', maxLength: 1 }, { ...column('Old row', 'bigint'), role: 'leftRow' }, { ...column('New row', 'bigint'), role: 'rightRow' },
    { ...column('', 'nvarchar(500)'), role: 'tone', maxLength: 500 }]
  const count = kind => entries.filter(entry => entry.kind === kind).length
  const pairedAt = [new Set(pairs.map(pair => pair[0])), new Set(pairs.map(pair => pair[1]))]
  const oneSided = (result, side) => visible(result).filter(({ at }) => !pairedAt[side].has(at)).map(({ item }) => item.name).slice(0, 64)
  const cellsOf = test => entries.reduce((sum, entry) => sum + entry.cells.filter(test).length, 0)
  return {
    set: { columns, rows, kind: 'diff', batchNumber: right.batchNumber, iteration: right.iteration }, match: { mode, columns: keys.map(p => right.columns[pairs[p][1]].name) },
    same: count('same'), changed: count('changed'), added: count('added'), removed: count('removed'), soft: cellsOf(cell => cell < 0),
    leftOnly: oneSided(left, 0), rightOnly: oneSided(right, 1), repeated: entries.filter(entry => entry.dup).length,
    possible: entries.filter(entry => entry.kind === 'removed' && entry.poss !== undefined).length, possibleSkipped,
    nothingPaired: count('same') + count('changed') === 0 && leftRows > 0 && rightRows > 0,
    columnChanges: pairs.map((_, p) => ({ changed: cellsOf(cell => cell === p), soft: cellsOf(cell => cell === ~p) })), trailingHidden: omitted,
    overview, units: index.reduce((sum, item) => sum + item.units, 0), index, layout
  }
}
// results.pivot: a result's (or a view's) rows grouped by the row columns and the column group, values compared ordinally
// (numbers by value), NULL first; each column group's values, then a Total per value. The real backend's collations,
// types and limits have their own checks (PivotChecks).
const pivotLabels = { count: 'Count', countDistinct: 'Distinct Count', sum: 'Sum', avg: 'Average', min: 'Min', max: 'Max' }
function buildPivot(source, { rows: rowColumns, column: groupColumn, values }) {
  const rows = source.sealed === undefined ? available(source) : source.read
  const typeOf = at => source.columns[at].dataType.split('(')[0].trim().toLowerCase()
  const approximate = at => typeOf(at) === 'float' || typeOf(at) === 'real'
  const integer = at => ['tinyint', 'smallint', 'int', 'bigint'].includes(typeOf(at))
  // An exact column's scale, as PivotOutput keeps it: money's 4, decimal(p,s)'s s, integers' 0.
  const scaleOf = at => typeOf(at) === 'money' || typeOf(at) === 'smallmoney' ? 4 : typeOf(at) === 'decimal' || typeOf(at) === 'numeric' ? Number(/,\s*(\d+)\s*\)/.exec(source.columns[at].dataType)?.[1] ?? 0) : 0
  const raw = (row, at) => { const value = cellValue(source.rowAt(row)[at]); return value === null || value === undefined ? null : value instanceof Uint8Array ? '0x' + Buffer.from(value).toString('hex').toUpperCase() : String(value) }
  const compare = at => (a, b) => a === b ? 0 : a === null ? -1 : b === null ? 1 : numericTypes.has(typeOf(at)) ? Number(a) - Number(b) : a < b ? -1 : 1
  const keyOf = (row, columns) => JSON.stringify(columns.map(at => raw(row, at)))
  const groupsOf = columns => {
    const first = new Map()
    for (let row = 0; row < rows; row++) { const key = keyOf(row, columns); if (!first.has(key)) first.set(key, row) }
    const keys = [...first.keys()].sort((a, b) => { const x = JSON.parse(a), y = JSON.parse(b); for (let i = 0; i < columns.length; i++) { const d = compare(columns[i])(x[i], y[i]); if (d) return d } return 0 })
    return { keys, first, index: new Map(keys.map((key, at) => [key, at])) }
  }
  const rowGroups = groupsOf(rowColumns)
  const columnLimit = Math.min(256, Math.floor((4096 - rowColumns.length) / values.length) - 1)
  if (rowColumns.length === 0 && rowGroups.keys.length === 0) { rowGroups.keys.push('[]'); rowGroups.index.set('[]', 0) }
  const columnGroups = groupColumn === undefined ? { keys: [], first: new Map(), index: new Map() } : groupsOf([groupColumn])
  if (columnGroups.keys.length > columnLimit) return { error: `The column group has ${columnGroups.keys.length.toLocaleString('en-US')} distinct values, and a pivot can have at most ${columnLimit} column groups. Choose a column with fewer values, or move it to Rows.` }
  const width = columnGroups.keys.length + 1
  const cells = Array.from({ length: rowGroups.keys.length * width }, () => values.map(() => []))
  for (let row = 0; row < rows; row++) {
    const g = rowGroups.index.get(keyOf(row, rowColumns)), c = groupColumn === undefined ? -1 : columnGroups.index.get(keyOf(row, [groupColumn]))
    for (const at of c < 0 ? [g * width + width - 1] : [g * width + c, g * width + width - 1]) values.forEach((_, v) => cells[at][v].push(row))
  }
  const figure = (value, members) => {
    if (value.column === undefined) return String(members.length)
    const present = members.filter(row => raw(row, value.column) !== null)
    if (value.aggregate === 'count') return String(present.length)
    if (value.aggregate === 'countDistinct') return String(new Set(present.map(row => raw(row, value.column).replace(/ +$/, '').toLowerCase())).size)
    if (!present.length) return null
    if (value.aggregate === 'min' || value.aggregate === 'max') {
      const order = compare(value.column), best = present.reduce((a, b) => (value.aggregate === 'min' ? order(raw(b, value.column), raw(a, value.column)) < 0 : order(raw(b, value.column), raw(a, value.column)) > 0) ? b : a)
      return source.rowAt(best)[value.column]
    }
    const sum = present.reduce((total, row) => total + Number(raw(row, value.column)), 0)
    const figure = value.aggregate === 'sum' ? sum : sum / present.length
    if (approximate(value.column)) return String(figure)
    return figure.toFixed(value.aggregate === 'sum' ? scaleOf(value.column) : Math.max(scaleOf(value.column), 6))
  }
  const label = value => value.column === undefined ? 'Count of rows' : `${pivotLabels[value.aggregate]} of ${source.columns[value.column].name}`
  const typeFor = value => value.column === undefined || value.aggregate === 'count' || value.aggregate === 'countDistinct' ? 'bigint'
    : value.aggregate === 'min' || value.aggregate === 'max' ? source.columns[value.column].dataType : approximate(value.column) ? 'float'
    : value.aggregate === 'sum' && integer(value.column) ? 'bigint' : `decimal(38,${value.aggregate === 'sum' ? scaleOf(value.column) : Math.max(scaleOf(value.column), 6)})`
  const groupName = key => { const value = JSON.parse(key)[0]; return value === null ? 'NULL' : value.trim() === '' ? '(blank)' : value.slice(0, 128) }
  const columns = [...rowColumns.map(at => source.columns[at])]
  for (const key of columnGroups.keys) for (const value of values) columns.push(column(values.length > 1 ? `${groupName(key)} \u00b7 ${label(value)}` : groupName(key), typeFor(value)))
  for (const value of values) columns.push(column(groupColumn === undefined ? label(value) : values.length > 1 ? `Total \u00b7 ${label(value)}` : 'Total', typeFor(value)))
  const out = rowGroups.keys.map((key, g) => {
    const first = rowGroups.first.get(key)
    const cellsOf = Array.from({ length: width }, (_, c) => values.map((value, v) => figure(value, cells[g * width + c][v])))
    return [...rowColumns.map(at => source.rowAt(first)[at]), ...cellsOf.flat()]
  })
  return {
    set: { columns, rows: out, kind: 'pivot' }, rows, rowGroups: rowGroups.keys.length, columnGroups: columnGroups.keys.length, approximate: false
  }
}
// results.search: the cells of a result (or a view's positions) whose display text contains the text, ignoring case;
// binary values as 0x and uppercase hex, NULL and failed reads never. The real backend's collation rules have their own
// checks. One pass counts every match and keeps a run of whole rows, forward from fromRow or the last before it.
function searchResult(source, { text, fromRow, maxMatches, backward }) {
  const needle = text.toLowerCase(), rows = source.sealed === undefined ? available(source) : source.read, columns = source.columns.length
  const display = cell => {
    const value = cell !== null && typeof cell === 'object' && !(cell instanceof Uint8Array) ? cell.value : cell
    if (value === null || value === undefined) return null
    return value instanceof Uint8Array ? '0x' + Buffer.from(value).toString('hex').toUpperCase() : String(value)
  }
  let total = 0, before = 0
  const kept = [], hitColumns = new Set()
  for (let row = 0; row < rows; row++) {
    const cells = source.rowAt(row), found = []
    for (let column = 0; column < columns; column++) {
      if (isHidden(source.columns[column])) continue
      const shown = display(cells[column])
      if (shown !== null && shown.toLowerCase().includes(needle)) found.push(column)
    }
    if (!found.length) continue
    for (const column of found) hitColumns.add(column)
    if (!backward && row >= fromRow && kept.length < maxMatches) {
      if (kept.length === 0) before = total
      for (const column of found) kept.push([row, column])
    } else if (backward && row < fromRow) {
      for (const column of found) kept.push([row, column])
      // The oldest rows go while the rest still hold maxMatches.
      while (kept.length > maxMatches) {
        const first = kept[0][0], count = kept.filter(([at]) => at === first).length
        if (kept.length - count < maxMatches) break
        kept.splice(0, count)
      }
    }
    total += found.length
  }
  const first = backward ? kept.length ? total - kept.length - countFrom(source, needle, display, fromRow, rows) : 0 : kept.length ? before : total
  const matchedColumns = [...hitColumns].sort((a, b) => a - b)
  return { rows, total, first, matchRows: kept.map(([row]) => row), matchColumns: kept.map(([, column]) => column), complete: source.complete && (source.sealed ?? source.complete), approximate: false, matchedColumns }
}
/** Matches at or after `fromRow` (a backward run's first counts the matches before it). */
function countFrom(source, needle, display, fromRow, rows) {
  let count = 0
  for (let row = fromRow; row < rows; row++) source.rowAt(row).forEach((cell, column) => { const shown = isHidden(source.columns[column]) ? null : display(cell); if (shown !== null && shown.toLowerCase().includes(needle)) count++ })
  return count
}
// results.rowBytes and results.profile: a cell's bytes are its text's UTF-8 bytes (a binary cell's own), and a profile
// compares as the fake views sort, ordinally; the real backend's DATALENGTH rules and collations have their own checks.
const cellValue = cell => cell !== null && typeof cell === 'object' && !(cell instanceof Uint8Array) ? (cell.error ? null : cell.value) : cell
const cellBytes = cell => { const value = cellValue(cell); return value === null || value === undefined ? 0 : value instanceof Uint8Array ? value.length : Buffer.byteLength(String(value)) }
// A row's bytes are its shown values': hidden cells (a tone, a diff's suffix) are never measured.
const shownBytes = (source, cells) => cells.reduce((sum, cell, column) => isHidden(source.columns[column]) ? sum : sum + cellBytes(cell), 0)
const rowBytesOf = (source, row) => shownBytes(source, source.rowAt(row))
const lengthsOf = values => {
  if (!values.length) return undefined
  let min = Infinity, max = -Infinity, sum = 0
  for (const value of values) { if (value < min) min = value; if (value > max) max = value; sum += value }
  return { min, max, average: sum / values.length, exact: true }
}
function histogramOf(basis, values) {
  if (!values.length) return undefined
  const low = Math.min(...values), high = Math.max(...values), counts = new Array(20).fill(0)
  for (const value of values) counts[high <= low ? 0 : Math.min(19, Math.floor((value - low) / (high - low) * 20))]++
  return { basis, low, high, counts }
}
function profileOf(source, columns) {
  // Each row is read once: its bytes, and its cells when columns are asked for (the row-size bar asks for none).
  const rows = available(source), all = columns.length ? [] : undefined, bytes = new Array(rows)
  for (let row = 0; row < rows; row++) {
    const cells = source.rowAt(row)
    bytes[row] = shownBytes(source, cells)
    all?.push(cells)
  }
  const show = value => value instanceof Uint8Array ? '0x' + Buffer.from(value).toString('hex').toUpperCase() : String(value).slice(0, 256)
  return {
    rows, complete: source.sealed ?? source.complete, ...rows ? { rowBytes: lengthsOf(bytes) } : {},
    columns: columns.map(column => {
      const numeric = numericTypes.has(source.columns[column].dataType), binary = source.columns[column].wire === 'binary'
      const values = all.map(row => cellValue(row[column])).filter(value => value !== null && value !== undefined)
      const key = value => value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : String(value)
      const sorted = [...values].sort((a, b) => numeric ? Number(a) - Number(b) : key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)
      const text = !numeric && !binary, sizes = values.map(value => cellBytes(value))
      return {
        column, values: values.length, nulls: rows - values.length, distinct: new Set(values.map(key)).size, distinctExact: true, approximate: false,
        ...values.length ? { min: show(sorted[0]), max: show(sorted.at(-1)) } : {},
        ...text && values.length ? { chars: lengthsOf(values.map(value => String(value).length)) } : {},
        ...(text || binary) && values.length ? { bytes: lengthsOf(sizes) } : {},
        ...values.length ? { histogram: numeric ? histogramOf('value', values.map(Number)) : binary ? histogramOf('bytes', sizes) : histogramOf('chars', values.map(value => String(value).length)) } : {}
      }
    })
  }
}
// results.distinct: a snapshot of a column's values grouped as the fake filters compare them (case-insensitively without
// trailing spaces, numbers as numbers), each shown by its lowest base row, in value order and count order, with the
// checklist's ticks; the real backend's collation rules have their own checks. With a kept view, each value (and NULL)
// starts ticked when a row of that view holds it. Snapshots live on their result and go with it.
let nextSnapshotId = 1
function snapshotOf(result, source, column, keptView) {
  const rows = source === result ? available(result) : source.read
  const baseRow = position => source === result ? position : source.order[position]
  const textOf = value => value instanceof Uint8Array ? '0x' + Buffer.from(value).toString('hex').toUpperCase() : String(value)
  const keyOf = text => numericTypes.has(result.columns[column].dataType) ? Number(text) : text.replace(/ +$/, '').toLowerCase()
  const keptKeys = new Set()
  let nullTicked = !keptView
  if (keptView) for (let position = 0; position < keptView.read; position++) {
    const value = cellValue(result.rowAt(keptView.order[position])[column])
    if (value === null || value === undefined) nullTicked = true
    else keptKeys.add(keyOf(textOf(value)))
  }
  const byKey = new Map()
  let nulls = 0
  for (let position = 0; position < rows; position++) {
    const row = baseRow(position), value = cellValue(result.rowAt(row)[column])
    if (value === null || value === undefined) { nulls++; continue }
    const text = textOf(value)
    const key = keyOf(text)
    const group = byKey.get(key)
    if (group) { group.count++; if (row < group.row) Object.assign(group, { row, text }) } else byKey.set(key, { key, row, text, count: 1 })
  }
  const groups = [...byKey.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  const byCount = groups.map((_, group) => group).sort((a, b) => groups[b].count - groups[a].count || a - b)
  const ticks = groups.map(group => !keptView || keptKeys.has(group.key))
  return { snapshotId: nextSnapshotId++, column, rows, complete: !!(source.sealed ?? source.complete), nulls, groups, byCount, ticks, nullTicked }
}
const snapshotSummary = snapshot => ({ snapshotId: snapshot.snapshotId, rows: snapshot.rows, complete: snapshot.complete, nulls: snapshot.nulls, distinct: snapshot.groups.length, approximate: false, ...ticksOf(snapshot) })
const ticksOf = snapshot => ({ checked: snapshot.ticks.filter(Boolean).length, nullsChecked: snapshot.nullTicked })
/** The groups whose text contains the search, in value order. */
function matchesOf(snapshot, search) {
  if (snapshot.search?.text !== search) snapshot.search = { text: search, groups: snapshot.groups.flatMap((group, at) => group.text.toLowerCase().includes(search.toLowerCase()) ? [at] : []), byCount: undefined }
  return snapshot.search.groups
}
/** A search's matches in count order, kept with the search as the real backend keeps them. */
function countMatches(snapshot, search) {
  const groups = matchesOf(snapshot, search)
  if (!snapshot.search.byCount) { const matched = new Set(groups); snapshot.search.byCount = snapshot.byCount.filter(group => matched.has(group)) }
  return snapshot.search.byCount
}
function readSnapshot(snapshot, { order, offset, count, search }) {
  snapshot.valueOrder ??= snapshot.groups.map((_, group) => group)
  const listed = search === undefined ? order === 'count' ? snapshot.byCount : snapshot.valueOrder : order === 'count' ? countMatches(snapshot, search) : matchesOf(snapshot, search)
  const values = listed.slice(offset, offset + count).map(group => {
    const { row, text, count: rows } = snapshot.groups[group]
    return { group, row, text: text.length > 256 ? text.slice(0, 256) + '…' : text, count: rows, checked: snapshot.ticks[group] }
  })
  return { total: listed.length, offset, values, ...ticksOf(snapshot) }
}
/** The filter a snapshot's ticks make, fixed from the first view on: the fewer of the ticked (kept) and cleared (dropped)
 *  values, dropping while rows still arrive. */
function freezeSnapshot(snapshot) {
  if (snapshot.frozen) return snapshot.frozen
  const ticked = snapshot.ticks.filter(Boolean).length
  const keep = snapshot.complete && ticked <= snapshot.groups.length - ticked
  snapshot.frozen = { keep, groups: snapshot.ticks.flatMap((tick, group) => tick === keep ? [group] : []), nulls: (keep ? snapshot.nullTicked : !snapshot.nullTicked) && snapshot.nulls > 0 }
  return snapshot.frozen
}

/** The result, or the view of it a request names; undefined (after answering) when either is gone. */
function sourceOf(id, resultId, viewId) {
  const result = stored.get(resultId)
  if (!result) { missing(id, resultId); return undefined }
  if (viewId === undefined) return result
  const view = result.views?.get(viewId)
  if (!view) fail(id, 'VIEW_NOT_FOUND', 'This sorted view was closed. Sort the results again.')
  return view
}
/** Stores result sets ({ columns, rows, batchNumber?, iteration?, kind? }) and reports them as the real backend does. */
function storeResults(id, sets) {
  return sets.map((set, index) => {
    const result = storeResult(set, index)
    write(FrameKind.EVENT, id, 0, { type: 'resultSet.opened', descriptor: { ...describe(result), state: 'open' } })
    write(FrameKind.EVENT, id, 0, { type: 'resultSet.closed', descriptor: describe(result) })
    return describe(result)
  })
}
const info = text => ({ text, kind: 'info' })
// What a script printed (PRINT, RAISERROR), and SQL Server's other messages (STATISTICS, warnings), as the real backend marks them.
const print = text => ({ text, kind: 'print' })
const server = text => ({ text, kind: 'server' })
const summary = (id, database, sets, patch = {}) => ({
  resultSets: storeResults(id, sets), discardedResultSets: 0, messages: [], recordsAffected: -1, elapsedMs: 1, status: 'completed', completedBatches: 1, totalBatches: 1,
  database, messagesTruncated: false, budget: summaryBudget(), completedAt: new Date().toISOString().replace('Z', '0000+00:00'), ...patch
})
const missing = (id, resultId) => fail(id, resultId < nextResultId ? 'RESULT_RELEASED' : 'RESULT_NOT_FOUND', resultId < nextResultId ? 'These results were closed. Execute the query again to see them.' : 'These results do not exist.')
/** Sends `bodies` as DATA while credit lasts, then answers with `done()`. */
function streamBodies(id, credit, bodies, done) {
  let budget = credit, sent = 0
  const pump = () => {
    while (budget > 0 && sent < bodies.length) {
      const body = bodies[sent++]
      budget -= body.length
      process.stdout.write(encodeFrame(FrameKind.DATA, id, sent, body))
    }
    if (sent === bodies.length && streams.delete(id)) respond(id, done())
  }
  streams.set(id, { grant: more => { budget += more; pump() } })
  pump()
}
/** results.read: the stored pages overlapping the range, while credit lasts, then the terminal RESPONSE. */
function readResults(id, credit, { resultId, firstRow, maxRows, viewId }) {
  const result = sourceOf(id, resultId, viewId)
  if (!result) return
  const end = Math.min(firstRow + maxRows, available(result))
  const pages = []
  for (let block = Math.floor(firstRow / result.pageRows); block * result.pageRows < end; block++) pages.push(pageOf(result, block))
  const next = pages.length ? pages.at(-1).firstRow + pages.at(-1).rows : firstRow
  streamBodies(id, credit, pages.map(page => page.body), () => ({ nextRow: next, rowsAvailable: available(result), complete: result.complete && next >= result.read, pages: pages.length, rows: pages.reduce((sum, page) => sum + page.rows, 0) }))
}
/** results.copy: the text-writer.ts text in DATA chunks of 1 MiB within credit; TOO_LARGE before any DATA. */
async function copyResults(id, credit, { resultId, parts, headers, eol, maxBytes, format, dialect, tableName, distinct, viewId, transposed, headerColumn }) {
  const result = sourceOf(id, resultId, viewId)
  if (!result) return
  let copied
  try { copied = await copyText({ columns: result.columns, pageAt: decodedPageAt(result), available: available(result), parts, headers, crlf: eol === 'crlf', format, dialect, tableName, distinct, transposed, headerColumn }) }
  catch { return fail(id, 'INVALID_PARAMS', 'The copy request is invalid.') }
  if (copied.bytes > maxBytes) return fail(id, 'TOO_LARGE', `The selection is too large to copy (${Math.ceil(copied.bytes / 1048576)} MB; the limit is ${Math.floor(maxBytes / 1048576)} MB). Use Save Results As instead.`)
  const chunks = []
  for (let at = 0; at < copied.text.length; at += 1024 * 1024) chunks.push(copied.text.subarray(at, at + 1024 * 1024))
  write(FrameKind.EVENT, id, 0, { type: 'job.progress', rowsDone: copied.lines, rowsTotal: copied.lines, bytes: copied.bytes })
  streamBodies(id, credit, chunks, () => ({ rows: copied.rows, bytes: copied.bytes, truncatedCells: copied.truncatedCells, partial: !(result.sealed ?? result.complete), capped: copied.capped, ...(copied.nullsOmitted > 0 ? { nullsOmitted: copied.nullsOmitted } : {}) }))
}
/** results.export: a temporary file renamed over the target; hold/results.export pauses it after each page, and a
 *  CANCEL frame stops it (the temporary file is removed). */
async function exportResults(id, { resultId, path, format, headers, nullText, temporaryId, viewId, transposed, headerColumn }) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || !['csv', 'tsv', 'json'].includes(format) || !['empty', 'NULL'].includes(nullText)
    || typeof temporaryId !== 'string' || !/^[0-9a-f]{32}$/.test(temporaryId)) return fail(id, 'INVALID_PARAMS', 'The export request is invalid.')
  const result = sourceOf(id, resultId, viewId)
  if (!result) return
  if (!validTurn(transposed, headerColumn, result.columns.length)) return fail(id, 'INVALID_PARAMS', 'The export request is invalid.')
  if (transposed && result.kind === 'diff') return fail(id, 'INVALID_PARAMS', 'A comparison cannot be saved transposed.')
  if (!(result.sealed ?? result.complete)) return fail(id, 'RESULT_OPEN', result.sealed === false ? 'Save the results after they are sorted again.' : 'Save the results after this result set finishes loading.')
  if (!await access(dirname(path)).then(() => true, () => false)) return fail(id, 'EXPORT_FAILED', 'NOT_FOUND')
  if (await stat(path).then(entry => entry.isDirectory(), () => false)) return fail(id, 'EXPORT_FAILED', 'IS_DIRECTORY')
  const temporary = join(dirname(path), `.varia-${temporaryId}.tmp`)
  const file = await open(temporary, 'wx')
  let last = Date.now()
  try {
    const writer = await exportText({ columns: result.columns, kind: result.kind, pageAt: decodedPageAt(result), rows: result.read, format, headers, nullText, transposed, headerColumn }, async writer => {
      for (const chunk of writer.out.take()) await file.write(chunk)
      // Transposed, progress counts lines (source columns) of their total.
      if (Date.now() - last >= 250) { last = Date.now(); write(FrameKind.EVENT, id, 0, { type: 'job.progress', rowsDone: transposed ? writer.columnsWritten : writer.rows, rowsTotal: transposed ? result.columns.length : result.read, bytes: writer.bytes }) }
      while (!cancelled.has(id) && await controlled(join('hold', 'results.export'))) await sleep(25)
      if (cancelled.has(id)) throw new Error('cancelled')
    })
    writer.out.seal()
    for (const chunk of writer.out.take()) await file.write(chunk)
    await file.sync()
    await file.close()
    await rename(temporary, path)
    respond(id, { rows: writer.rows, bytes: writer.bytes, truncatedCells: writer.truncatedCells, partial: false, capped: writer.capped })
  } catch {
    fail(id, cancelled.has(id) ? 'CANCELLED' : 'EXPORT_FAILED', cancelled.has(id) ? 'The operation was canceled.' : 'IO')
  } finally {
    await file.close().catch(() => {})
    await rm(temporary, { force: true }).catch(() => {})
    cancelled.delete(id)
  }
}

/** A script with a `-- varia-fake:` first line (shapes.mjs): its sets stream at their rates, then messages, then the summary. */
async function runDirective(id, params, directive) {
  const results = [], discarded = []
  // Discard results after execution keeps no set: each is counted, and Messages says so, as SqlService does.
  const maxSets = params.discardResults ? 0 : params.maxResultSets ?? 10
  const queryId = params.queryId
  runningDirectives.add(queryId)
  // The share is split across the sets kept; the first takes the remainder, so the sum is exact.
  const share = Math.round((directive.memory ?? 0) * globalBytes), kept = Math.min(directive.sets.length, maxSets)
  let status = 'completed'
  try {
    for (const [index, set] of directive.sets.entries()) {
      const shape = shapes[set.shape]
      if (index >= maxSets) { discarded.push(set); continue }
      const result = storeResult({ columns: shape.columns, rowAt: shape.row, pageRows: shape.pageRows, read: set.rate === undefined ? set.rows : 0, complete: false, ...set.name ? { name: set.name } : {} }, index)
      // A directive's `truncated=`: the set stopped keeping rows (the budget filled, or the row limit) while the script read on.
      if (directive.truncated) result.truncated = directive.truncated
      results.push(result)
      if (share > 0) {
        heldBytes.set(result.resultId, Math.floor(share / kept) + (index === 0 ? share % kept : 0))
        if (directive.packed && index > 0) packedResults.set(result.resultId, { ratio: directive.packed, unpacking: index === 1 && kept >= 3 })
        sessionResults.get(params.sessionId)?.push(result.resultId)
      }
      write(FrameKind.EVENT, id, 0, { type: 'resultSet.opened', descriptor: describe(result) })
      while (result.read < set.rows) {
        if (cancelledQueries.has(queryId)) { status = 'cancelled'; result.incomplete = true; break }
        await sleep(100)
        result.read = Math.min(set.rows, result.read + Math.max(1, Math.round(set.rate / 10)))
        write(FrameKind.EVENT, id, 0, { type: 'progress', completedBatches: 0, totalBatches: 1, batchNumber: 1, iteration: 1, results: [{ resultId: result.resultId, rowsRead: result.truncated ? result.read * 2 : result.read, rowsStored: result.read, rowsAvailable: available(result), bytesStored: available(result) * 100, ...result.truncated ? { truncated: result.truncated } : {} }] })
      }
      result.complete = true
      write(FrameKind.EVENT, id, 0, { type: 'resultSet.closed', descriptor: describe(result) })
      if (status === 'cancelled') break
    }
    const messages = [
      ...Array.from({ length: directive.messages }, (_, i) => print(`Message ${i + 1}`)),
      ...Array.from({ length: directive.errors }, (_, i) => ({ text: `Msg 50000, Level 16, State 1, Line ${i + 1}\nFake error ${i + 1}.`, kind: 'error' }))
    ].slice(0, limits.messages.count)
    if (params.discardResults && discarded.length) {
      const rows = discarded.reduce((sum, set) => sum + set.rows, 0)
      messages.push(info(`Discard results after execution is on: ${discarded.length} result ${discarded.length === 1 ? 'set' : 'sets'} (${rows} ${rows === 1 ? 'row' : 'rows'}) ${discarded.length === 1 ? 'was' : 'were'} read and not kept.`))
    }
    if (status === 'cancelled') messages.push({ text: 'The script was canceled. Remaining batches were not executed.', kind: 'error' })
    for (let at = 0; at < messages.length; at += limits.messages.eventCount) {
      write(FrameKind.EVENT, id, 0, { type: 'messages', messages: messages.slice(at, at + limits.messages.eventCount) })
    }
    while (directive.hold && !cancelledQueries.has(queryId) && await controlled(join('hold', 'query.execute'))) await sleep(25)
    if (status === 'completed' && cancelledQueries.has(queryId)) status = 'cancelled'
    // Its one batch ran to its end, so errors leave the run completed with errors, as SqlService reports one.
    const failed = status === 'completed' && directive.errors > 0
    respond(id, {
      resultSets: results.map(describe), discardedResultSets: discarded.length, messages, recordsAffected: -1, elapsedMs: 1, status: failed ? 'completedWithErrors' : status,
      ...failed ? { error: { code: 'SQL_ERROR', message: messages.find(message => message.kind === 'error').text, batchNumber: 1, iteration: 1 } } : {},
      ...status === 'cancelled' ? { error: { code: 'CANCELLED', message: 'The script was canceled. Remaining batches were not executed.', batchNumber: 1, iteration: 1 } } : {},
      completedBatches: status === 'completed' ? 1 : 0, totalBatches: 1, database: params.database, messagesTruncated: false,
      budget: summaryBudget(), completedAt: new Date().toISOString().replace('Z', '0000+00:00'), ...probe(params.sessionId)
    })
  } finally {
    runningDirectives.delete(queryId)
    cancelledQueries.delete(queryId)
  }
}

const fixtures = {
  ERROR_NAV_FIXTURE: (id, params) => summary(id, params.database, [], {
    messages: [{ text: 'Msg 207, Level 16, State 1, Line 1\nInvalid column name.', kind: 'error', line: 1 }], status: 'completedWithErrors',
    error: { code: 'SQL_ERROR', message: 'Invalid column name.', batchNumber: 1, iteration: 1 }
  }),
  BATCH_STATS_FIXTURE: (id, params) => summary(id, params.database, [{ columns: [column('retained', 'int')], rows: [['42']], batchNumber: 1, iteration: 1 }], {
    // As the real backend logs them: statistics, then the batch's error in SSMS's two-line form, and the third batch still runs.
    messages: [server('SQL Server Execution Times: CPU time = 1 ms, elapsed time = 2 ms.'), server("Table '#temp'. Scan count 1, logical reads 2."),
      { text: 'Msg 137, Level 15, State 2, Line 8\nMust declare the scalar variable.', kind: 'error' }, info('Batch 2 raised an error; execution continued with the next batch.'),
      print('third batch')], elapsedMs: 3, status: 'completedWithErrors',
    error: { code: 'SQL_ERROR', message: 'Msg 137, Level 15, State 2, Line 8\nMust declare the scalar variable.', batchNumber: 2, iteration: 1 }, completedBatches: 3, totalBatches: 3
  }),
  // scripts/editor-smoke.mjs: Execute Current Statement (Ctrl+Shift+Enter) on a two-statement buffer returns 1 set instead of 2.
  STMT_AT_CARET_: (id, params) => {
    const sets = []
    if (params.sql.includes('STMT_AT_CARET_FIRST')) sets.push({ columns: [column('stmt', 'nvarchar')], rows: [['STMT_AT_CARET_FIRST']] })
    if (params.sql.includes('STMT_AT_CARET_SECOND')) sets.push({ columns: [column('stmt', 'nvarchar')], rows: [['STMT_AT_CARET_SECOND']] })
    return summary(id, params.database, sets)
  },
  // scripts/menus-smoke.mjs: Select Top 1000 Rows on dbo.Orders, a grid to select and copy, and a grid with a plan.
  SelectTopNRows: (id, params) => summary(id, params.database, [{ columns: [column('Id', 'int'), column('CustomerName', 'nvarchar')], rows: [['1', 'Contoso']] }]),
  MENUS_GRID_FIXTURE: (id, params) => summary(id, params.database, [{ columns: [column('Id', 'int'), column('', 'nvarchar'), column('Note', 'nvarchar')], rows: [['1', 'a', null], ['2', 'b', 'n2'], ['3', 'c', 'n3']] }], {
    messages: [info('(3 rows affected)')], recordsAffected: 3
  }),
  MENUS_PLAN_FIXTURE: (id, params) => summary(id, params.database, [
    { columns: [column('Id', 'int'), column('CustomerName', 'nvarchar')], rows: [['1', 'Contoso']] },
    { columns: [{ ...column('Microsoft SQL Server 2005 XML Showplan', 'nvarchar'), role: 'plan' }], rows: [['<ShowPlanXML Version="1.6"><BatchSequence /></ShowPlanXML>']], kind: 'executionPlan' }
  ]),
  XML_PLAN_FIXTURE: (id, params) => summary(id, params.database, [
    { columns: [column('answer', 'int')], rows: [['1']], batchNumber: 2 },
    { columns: [{ ...column('Microsoft SQL Server 2005 XML Showplan', 'nvarchar'), role: 'plan' }], rows: [[fixturePlanXml]], kind: 'executionPlan', batchNumber: 2 }
  ], { completedBatches: 3, totalBatches: 3 }),
  ACTUAL_PLAN_FIXTURE: (id, params) => {
    const plan = { columns: [{ ...column('Microsoft SQL Server 2005 XML Showplan', 'xml'), role: 'plan' }], rows: [[fixturePlanXml]], kind: 'executionPlan' }
    const second = params.sql.includes('UNREADABLE_PLAN') ? { ...plan, rows: [['<unavailable-plan />']] } : plan
    const planSets = params.includeActualPlan ? [describe(storeResult(plan, 0)), describe(storeResult({ ...second, batchNumber: 2 }, 1))] : undefined
    return summary(id, params.database, [{ columns: [column('answer', 'int')], rows: [['42']] }], { planSets, completedBatches: 2, totalBatches: 2 })
  },
  MIXED_PLAN_FIXTURE: async (id, params) => {
    const plan = { columns: [{ ...column('Microsoft SQL Server 2005 XML Showplan', 'xml'), role: 'plan' }], rows: [[fixturePlanXml]], kind: 'executionPlan' }
    const captured = { ...plan, iteration: 2, rows: [[fixturePlanXml.replaceAll(/ StatementText="[^"]*"/g, '')]] }
    const planSets = [describe(storeResult(captured, 0))]
    const result = summary(id, params.database, [{ ...plan, batchNumber: 2 },
      { ...plan, batchNumber: 3, rows: [[fixturePlanXml.replace('dbo.Customers', 'dbo.PickedPlan')]] }], { planSets, completedBatches: 3, totalBatches: 3 })
    while (await controlled(join('hold', 'mixed-plan-summary'))) await sleep(25)
    return result
  },
  // FOR XML output joined into one value (role xml), as ForXmlCollector stores it, and an xml cast.
  FOR_XML_FIXTURE: (id, params) => summary(id, params.database, [
    { columns: [{ ...column('XML_F52E2B61-18A1-11d1-B105-00805F49916B', 'ntext'), role: 'xml' }], rows: [['<objects><o><name>Orders</name><object_id>1</object_id></o><o><name>Customers</name><object_id>2</object_id></o></objects>']] }
  ]),
  XML_CAST_FIXTURE: (id, params) => summary(id, params.database, [{ columns: [{ ...column('doc', 'xml'), role: 'xml' }], rows: [['<a><b>1</b><b>2</b></a>']] }]),
  // scripts/results-smoke.mjs: a table before and after a few changes, for Compare with Previous Result: a price changed,
  // a name changed only in case, a row deleted and a row added.
  DIFF_FIXTURE: (id, params) => {
    const columns = [column('ItemId', 'int'), column('Name', 'nvarchar'), column('Price', 'decimal')]
    return summary(id, params.database, [
      { columns, rows: [['1', 'apple', '1.50'], ['2', 'pear', '2.00'], ['3', 'plum', '3.00'], ['4', 'fig', '4.00']] },
      { columns, rows: [['1', 'apple', '1.75'], ['2', 'PEAR', '2.00'], ['4', 'fig', '4.00'], ['5', 'kiwi', '5.00']] }
    ])
  },
  // No column unique in both (repeated rows, NULLs), so whole rows match: the diff's answer says it matched by rows.
  DIFF_WHOLE_ROWS_FIXTURE: (id, params) => {
    const columns = [column('high', 'int'), column('name', 'nvarchar')]
    return summary(id, params.database, [
      { columns, rows: [['1', 'offline'], ['1', 'offline'], [null, 'offline'], [null, 'online']] },
      { columns, rows: [['8', 'offline'], ['1', 'offline'], [null, 'offline'], [null, 'online']] }
    ])
  }
}

/** Workbench live.subscribe for debug.synthetic's metrics, table and status probes, as Live/SyntheticSampler.cs behaves, and for ssis.operations. */
function liveSubscribe(id, credit, params) {
  if (credit === undefined) return fail(id, 'INVALID_PARAMS', 'A live subscription is a stream: it needs credit.')
  const explorer = params.source === 'explorer' && Array.isArray(params.probes) && explorerStatus() !== undefined, ssis = params.source === 'ssis.catalog'
  const operations = params.source === 'ssis.operations', agent = params.source === 'agent.jobs' || params.source === 'agent.history' || params.source === 'agent.errorLog' || params.source === 'server.errorLog' || params.source === 'agent.tree' || params.source === 'agent.overview'
  const jobs = params.source === 'bigquery.jobs' && workbenchConnections.get(params.connectionId)?.bigQuery
  if ((params.source !== 'debug.synthetic' && params.source !== 'activity' && !explorer && !ssis && !operations && !agent && !jobs) || !Array.isArray(params.probes)) return fail(id, 'INVALID_PARAMS', 'Unknown live source.')
  if (!explorer && params.probes.some(probe => !(params.source === 'activity' ? liveProbes[probe.probe]?.source === 'activity' : ssis ? probe.probe === 'ssis.catalogProbe' : operations ? probe.probe === ssisOperationsProbe : agent || jobs ? liveProbes[probe.probe]?.source === params.source : syntheticProbes.includes(probe.probe)))) return fail(id, 'INVALID_PARAMS', 'The fake backend does not implement this probe.')
  if (explorer && !workbenchConnections.has(params.connectionId)) return fail(id, 'NOT_CONNECTED', 'Connect to a SQL Server first.')
  if ([...lives.values()].some(live => live.subscriptionId === params.subscriptionId)) return fail(id, 'DUPLICATE_REQUEST', 'This live view is already open.')
  // A CANCEL that came while the request was logged or held: SqlService registers the request before it reads the next
  // frame and its valid subscription starts on a cancelled token, so the stream ends at once, having sent nothing.
  if (cancelled.delete(id)) return respond(id, { ended: 'cancelled', ticks: 0, elapsedMs: 0 })
  const now = Date.now()
  const live = {
    id, subscriptionId: params.subscriptionId, connectionId: params.connectionId, initial: credit, available: credit, args: { ...params.args }, paused: false,
    probes: new Map(params.probes.map(probe => [probe.probe, { ...probe, ...jobs ? { intervalMs: probe.intervalMs ?? liveProbes[probe.probe].intervalMs.default } : {}, dueAt: now, last: -1, resumed: false, samples: 0, tracks: new Map() }])),
    seq: 0, ticks: 0, revisions: [], previous: new Map(), timer: undefined, started: now, sampledAt: 0, source: params.source, kept: new Map(),
    // As the real source does when the catalog's database does not exist: its first tick reports it, and the view ends.
    missing: operations ? ssisFailures[workbenchConnections.get(params.connectionId)?.server] : undefined
  }
  live.grant = more => { live.available += more; wakeLive(live) }
  live.end = (ended, error) => {
    clearTimeout(live.timer)
    const kept = ended === 'sourceEnded' ? live.revisions.slice(-1) : []
    for (const resultId of live.revisions) if (!kept.includes(resultId)) stored.delete(resultId)
    for (const ids of live.kept.values()) for (const resultId of ids) stored.delete(resultId)
    for (const ids of live.keptOthers?.values() ?? []) for (const resultId of ids) stored.delete(resultId)
    respond(id, { ended, ...error, ...(ended === 'sourceEnded' ? { kept } : {}), ticks: live.ticks, elapsedMs: Date.now() - live.started })
  }
  lives.set(id, live)
  if (params.source === 'activity') {
    const denied = workbenchConnections.get(params.connectionId)?.server === 'no-permission'
    const states = new Map([...live.probes.keys()].map(probe => [probe, pendingProbes[probe] ? { state: 'unavailable', reason: 'NOT_SUPPORTED', note: pendingProbes[probe] }
      : denied && liveProbes[probe].permission === 'serverState' ? { state: 'unavailable', reason: 'PERMISSION_DENIED', note: 'The login lacks VIEW SERVER PERFORMANCE STATE.' } : { state: 'ok' }]))
    for (const [probe, state] of states) if (state.state === 'unavailable') live.probes.get(probe).unavailable = true
    sendLive(live, { type: 'live.opened', seq: 0, source: 'activity', probes: [...live.probes.values()].map(probe => ({ probe: probe.probe, intervalMs: probe.intervalMs, minIntervalMs: liveProbes[probe.probe].intervalMs.min, maxIntervalMs: liveProbes[probe.probe].intervalMs.max, ...states.get(probe.probe) })) })
  } else sendLive(live, explorer ? explorerOpened([...live.probes.keys()])
    : jobs ? { ...explorerOpened([...live.probes.keys()]), source: params.source }
    : operations ? { ...opened([...live.probes.keys()], params.source), isolation: 'readUncommitted', probes: [...live.probes.values()].map(probe => ({ probe: probe.probe, intervalMs: probe.intervalMs, minIntervalMs: 1000, maxIntervalMs: 60_000, state: 'ok' })) }
    : opened([...live.probes.keys()], params.source))
  wakeLive(live)
}
const explorerOpened = probes => ({ type: 'live.opened', seq: 0, source: 'explorer', probes: probes.map(probe => ({ probe, intervalMs: liveProbes[probe].intervalMs.default, minIntervalMs: liveProbes[probe].intervalMs.min, maxIntervalMs: liveProbes[probe].intervalMs.max, state: 'ok' })) })
/** explorer-status.json, or undefined while there is none (or it does not parse). */
function explorerStatus() {
  if (!controlDirectory) return undefined
  try { return JSON.parse(readFileSync(join(controlDirectory, 'explorer-status.json'), 'utf8')) } catch { return undefined }
}
/** One explorer probe's sample: its table as a new stored revision (two kept per probe), the Agent count, or Agent's state. */
function explorerSample(live, probe) {
  const status = explorerStatus() ?? {}
  if (probe.probe === 'explorer.agent') return { metrics: [status.jobs ?? 0] }
  if (probe.probe === 'explorer.agentService') { const [agentXps, serviceState, startupType, clustered = 0] = status.agent ?? [1, 4, 2]; return { status: [{ id: 'agentXps', value: agentXps }, { id: 'serviceState', value: serviceState }, { id: 'startupType', value: startupType }, { id: 'clustered', value: clustered }] } }
  const rows = (probe.probe === 'explorer.databases' ? status.databases : probe.probe === 'explorer.progress' ? status.progress : status.groups) ?? []
  const columns = liveProbes[probe.probe].tables[0].columns.map(column => ({ name: column.name, dataType: column.dataType, wire: 'text', nullable: true }))
  const result = storeResult({ columns, rows: rows.map(row => row.map(cell => String(cell))) }, 0)
  const kept = live.kept.get(probe.probe) ?? []
  kept.push(result.resultId)
  const retired = kept.length > 2 ? [kept.shift()] : undefined
  if (retired) stored.delete(retired[0])
  live.kept.set(probe.probe, kept)
  return { tables: [{ table: 0, descriptor: describe(result), revision: probe.samples, ...(retired ? { retired } : {}) }] }
}
// Processes on the fake server: a user session blocked by an idle one holding a transaction, a running one, a system
// session and a Varia pool session (hidden unless the toggles show them). The filter in the args is applied as the real
// backend's ActivityFilter does, in memory, and the facets count the rows the view chip and toggles leave.
const fakeSessions = [
  { sessionId: 12, status: 'background', login: 'sa', database: 'master', command: 'LAZY WRITER', application: null, hostName: null, system: true },
  { sessionId: 57, status: 'sleeping · 1 open tran', login: 'app_orders', database: 'SalesDb', command: null, application: 'Orders.Api', hostName: 'APP-01', headBlocker: '1', blocking: '1', openTransactions: '1', loginTime: '2026-11-09 08:00:00.000', hostProcessId: '4100', lastBatch: 'BEGIN TRAN; UPDATE dbo.Orders SET Status = 2 WHERE OrderId = 1' },
  { sessionId: 61, status: 'suspended', login: 'svc_reporting', database: 'SalesDb', command: 'SELECT', application: 'Power BI', hostName: 'BI-01', waitType: 'LCK_M_S', waitTimeMs: '41200', blockedBy: '57', openTransactions: '0', loginTime: '2026-11-09 08:01:00.000', hostProcessId: '5200', connectionId: '11111111-1111-4111-8111-111111111161' },
  { sessionId: 66, status: 'running', login: 'app_billing', database: 'BillingDb', command: 'SELECT', application: 'Billing.Worker', hostName: 'APP-07', cpuRate: '812.5', openTransactions: '0', loginTime: '2026-11-09 08:02:00.000', hostProcessId: '6300', connectionId: '11111111-1111-4111-8111-111111111166' },
  { sessionId: 95, status: 'sleeping', login: 'tester', database: 'master', command: null, application: 'Varia SQL Manager - Object Explorer', hostName: 'WS-01', varia: 'Varia Object Explorer', pool: true, openTransactions: '0', loginTime: '2026-11-09 08:03:00.000', hostProcessId: '7400', connectionId: '11111111-1111-4111-8111-111111111195' }
]
/** Sessions the fake Kill Process ended: they leave Sessions. */
const killedSessions = new Set()
// AG-16: while the control file activity-agent-job exists, SQL Server Agent runs step 2 of the Nightly job (a running run, so
// Stop Job can end it). The program name carries the job id's bytes in SQL Server's order; the backend resolves the names.
const agentSession = { sessionId: 72, status: 'running', login: 'NT SERVICE\\SQLSERVERAGENT', database: 'master', command: 'WAITFOR', application: 'SQLAgent - TSQL JobStep (Job 0xD4C3B2A1000000408000000000000001 : Step 2)',
  hostName: 'DB-01', job: 'Nightly, step 2 (Load)', jobName: 'Nightly', openTransactions: '0', loginTime: '2026-11-09 08:04:00.000', hostProcessId: '8500' }
const agentSessionShown = () => !!controlDirectory && existsSync(join(controlDirectory, 'activity-agent-job'))
/** The Agent session's run of Nightly: held (it never ends by itself) until Stop Job ends it, while activity-agent-job shows the session. */
function holdAgentSessionRun() {
  if (agentSessionShown() && !agentRuns.has(agentJobs[0].id)) agentRuns.set(agentJobs[0].id, { samples: 0, started: '2026-11-09 08:04:00', held: true })
}
const allSessions = () => agentSessionShown() ? [...fakeSessions, agentSession] : fakeSessions
const fakeSessionOf = id => allSessions().find(row => row.sessionId === id && !killedSessions.has(id))
const sameLoginTime = (row, loginTime) => !!row.loginTime && row.loginTime.replace(' ', 'T') === String(loginTime).replace(/(\.\d{3})\d*$/, '$1')
function activityDetails(params) {
  const row = fakeSessionOf(params.sessionId)
  if (!row) return { sessionId: params.sessionId, state: 'ended', elapsedMs: 3 }
  if (!sameLoginTime(row, params.loginTime)) return { sessionId: params.sessionId, state: 'changed', elapsedMs: 3 }
  const running = row.command !== null
  const statement = fakeActive.find(item => item.sessionId === String(row.sessionId))?.query
  const text = value => ({ text: value, chars: value.length, truncated: false })
  return {
    sessionId: row.sessionId, state: 'present', elapsedMs: 4, readAt: '2026-11-09T08:05:00.000+00:00',
    session: {
      sessionId: row.sessionId, loginTime: row.loginTime.replace(' ', 'T'), isUserProcess: !row.system, login: row.login, hostName: row.hostName ?? undefined, hostProcessId: Number(row.hostProcessId),
      application: row.application ?? undefined, interface: '.Net SqlClient Data Provider', netAddress: '10.0.0.7', transport: 'TCP', encrypted: true, authScheme: 'SQL',
      isolationLevel: 'ReadCommitted', database: row.database, status: row.status, ...running ? { command: row.command, requestId: 0 } : {}, requestCount: running ? 1 : 0,
      ...row.waitType ? { waitType: row.waitType, waitTimeMs: Number(row.waitTimeMs), waitResource: 'KEY: 7:72057594043695104 (8194443284a0)', blockedBy: Number(row.blockedBy) } : {},
      cpuMs: 120, logicalReads: 512, reads: 4, writes: 1, memoryKb: 64, openTransactions: Number(row.openTransactions ?? 0)
    },
    ...statement ? { statement: text(statement), batch: text(statement) } : {},
    inputBuffer: { eventType: 'Language Event', parameters: 0, text: text(row.lastBatch ?? statement ?? 'SELECT 1') },
    waits: [{ waitType: 'LCK_M_S', waitingTasks: 1, waitTimeMs: 41200, maxWaitTimeMs: 41200, signalWaitTimeMs: 0 }],
    transactions: Number(row.openTransactions ?? 0) > 0 ? [{ transactionId: 90211, name: 'user_transaction', beginTime: '2026-11-09T08:00:05.000', type: 'readWrite', state: 'active', userTransaction: true, database: row.database, logBytesUsed: 2048, logBytesReserved: 8192 }] : [],
    // tempdb's DMV needs VIEW SERVER STATE on the fake server: the section says why while the others show.
    sectionErrors: [{ section: 'tempdb', code: 'PERMISSION_DENIED', message: 'tempdb usage needs VIEW SERVER STATE.' }],
    ...params.locks ? { locks: [{ resourceType: 'KEY', database: row.database, mode: 'X', status: 'GRANT', count: 1 }] } : {}
  }
}
function activitySessionPlan(params) {
  const row = fakeSessionOf(params.sessionId)
  if (!row) return { sessionId: params.sessionId, mode: params.mode, state: 'ended', elapsedMs: 2, note: `Session ${params.sessionId} has ended.` }
  if (!sameLoginTime(row, params.loginTime) || (params.sqlConnectionId && row.connectionId && params.sqlConnectionId.toLowerCase() !== row.connectionId.toLowerCase())) {
    return { sessionId: params.sessionId, mode: params.mode, state: 'changed', elapsedMs: 2, note: `Session ${params.sessionId} was reused by another connection.` }
  }
  if (row.command === null) {
    return { sessionId: params.sessionId, mode: params.mode, state: 'noRequest', elapsedMs: 2, note: `Session ${params.sessionId} has no matching active request running right now.` }
  }
  const large = !!controlDirectory && existsSync(join(controlDirectory, 'activity-large-plan'))
  const pad = large ? `<!-- ${'x'.repeat(8_500_000)} -->` : ''
  const xml = `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.564" Build="16.0.1000.6">${pad}<BatchSequence><Batch><Statements><StmtSimple StatementText="SELECT 1" StatementId="1" StatementCompId="1" StatementType="SELECT"><QueryPlan><RelOp NodeId="0" PhysicalOp="Constant Scan" LogicalOp="Constant Scan" EstimateRows="1" EstimatedTotalSubtreeCost="0.000001157" EstimateCPU="0.000001157" EstimateIO="0"><OutputList /><ConstantScan /></RelOp></QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>`
  return {
    sessionId: row.sessionId, mode: params.mode, state: 'present', elapsedMs: large ? 24 : 3,
    planXml: xml, source: params.mode === 'live' ? 'liveStatisticsXml' : 'queryPlan',
    requestId: params.sqlRequestId ?? 0, database: row.database, xmlBytes: Buffer.byteLength(xml, 'utf8')
  }
}
function queryStoreFixture(params) {
  const db = params.database || 'AppData'
  if (params.operation === 'overview') {
    return {
      operation: 'overview', database: db, elapsedMs: 9,
      options: {
        actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE',
        readonlyReason: 0, currentStorageSizeMb: 64, maxStorageSizeMb: 1000, flushIntervalSeconds: 900,
        intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200,
        queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO', waitStatsCaptureModeDesc: 'ON'
      },
      capabilities: { supportsWaitStats: true, canRead: true, canWrite: true },
      summary: { totalQueries: 318, totalPlans: 486, forcedPlans: 3, failedForcedPlans: 0 }
    }
  }
  if (params.operation === 'ranked') {
    const rows = [
      { queryId: 42, objectId: 101, objectName: 'dbo.usp_GetCustomerOrders', sqlPreview: 'SELECT c.CustomerId, SUM(o.Amount) AS TotalAmount FROM dbo.Orders o JOIN dbo.Customers c ON c.Id = o.CustomerId WHERE o.Status = @Status GROUP BY c.CustomerId', executions: 4820, metricValue: 248.4, recentMetricValue: 248.4, historyMetricValue: 34.2, regressionDelta: 214.2, planCount: 2, hasForcedPlan: true, hasForceFailure: false, lastExecutionTime: '2026-12-13T18:15:00.000Z' },
      { queryId: 108, objectId: 204, objectName: 'dbo.usp_ReconcileInvoices', sqlPreview: 'SELECT i.InvoiceId, i.Amount, p.PaidDate FROM dbo.Invoices i LEFT JOIN dbo.Payments p ON p.InvoiceId = i.InvoiceId WHERE i.CreatedAt >= @Since', executions: 1290, metricValue: 162.8, recentMetricValue: 162.8, historyMetricValue: 48.5, regressionDelta: 114.3, planCount: 3, hasForcedPlan: false, hasForceFailure: false, lastExecutionTime: '2026-12-13T18:12:00.000Z' },
      { queryId: 215, objectId: 0, sqlPreview: 'SELECT TOP (500) AuditId, EventType, Payload FROM dbo.AuditTrail WHERE TenantId = @p0 ORDER BY CreatedUtc DESC', executions: 9410, metricValue: 88.6, recentMetricValue: 88.6, historyMetricValue: 19.4, regressionDelta: 69.2, planCount: 2, hasForcedPlan: false, hasForceFailure: false, lastExecutionTime: '2026-12-13T18:14:00.000Z' },
      { queryId: 309, objectId: 312, objectName: 'dbo.usp_RefreshInventory', sqlPreview: 'UPDATE dbo.Inventory SET ReservedQty = ReservedQty + @Qty WHERE WarehouseId = @WarehouseId AND SkuId = @SkuId', executions: 640, metricValue: 54.1, recentMetricValue: 54.1, historyMetricValue: 12.8, regressionDelta: 41.3, planCount: 2, hasForcedPlan: true, hasForceFailure: false, lastExecutionTime: '2026-12-13T18:10:00.000Z' }
    ]
    const filtered = params.view === 'forcedPlans' ? rows.filter(r => r.hasForcedPlan) : rows
    return { operation: 'ranked', database: db, elapsedMs: 14, rows: filtered }
  }
  if (params.operation === 'detail') {
    const qid = params.queryId ?? 42
    const now = Date.parse('2026-12-13T18:15:00.000Z')
    const intervals = [
      { intervalId: 1, startTime: new Date(now - 55 * 60_000).toISOString(), endTime: new Date(now - 50 * 60_000).toISOString(), planId: 107, executions: 610, metricValue: 32.4, avgDurationMs: 32.4, avgCpuMs: 14.1, avgLogicalReads: 410, avgWaitTimeMs: 4.2 },
      { intervalId: 2, startTime: new Date(now - 45 * 60_000).toISOString(), endTime: new Date(now - 40 * 60_000).toISOString(), planId: 107, executions: 640, metricValue: 35.1, avgDurationMs: 35.1, avgCpuMs: 15.2, avgLogicalReads: 430, avgWaitTimeMs: 4.8 },
      { intervalId: 3, startTime: new Date(now - 35 * 60_000).toISOString(), endTime: new Date(now - 30 * 60_000).toISOString(), planId: 107, executions: 590, metricValue: 34.8, avgDurationMs: 34.8, avgCpuMs: 14.9, avgLogicalReads: 425, avgWaitTimeMs: 4.5 },
      { intervalId: 4, startTime: new Date(now - 25 * 60_000).toISOString(), endTime: new Date(now - 20 * 60_000).toISOString(), planId: 112, executions: 920, metricValue: 218.6, avgDurationMs: 218.6, avgCpuMs: 96.4, avgLogicalReads: 9240, avgWaitTimeMs: 36.1 },
      { intervalId: 5, startTime: new Date(now - 15 * 60_000).toISOString(), endTime: new Date(now - 10 * 60_000).toISOString(), planId: 112, executions: 1040, metricValue: 264.2, avgDurationMs: 264.2, avgCpuMs: 118.2, avgLogicalReads: 10420, avgWaitTimeMs: 45.4 },
      { intervalId: 6, startTime: new Date(now - 5 * 60_000).toISOString(), endTime: new Date(now).toISOString(), planId: 112, executions: 1020, metricValue: 248.4, avgDurationMs: 248.4, avgCpuMs: 110.5, avgLogicalReads: 9880, avgWaitTimeMs: 41.2 }
    ]
    return {
      operation: 'detail', database: db, elapsedMs: 11,
      detail: {
        queryId: qid, objectId: 101, objectName: 'dbo.usp_GetCustomerOrders',
        sqlText: 'SELECT c.CustomerId, SUM(o.Amount) AS TotalAmount\nFROM dbo.Orders AS o\nJOIN dbo.Customers AS c ON c.Id = o.CustomerId\nWHERE o.Status = @Status\nGROUP BY c.CustomerId;',
        plans: [
          { planId: 107, queryId: qid, isForcedPlan: true, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, engineVersion: '16.0.4150.1', countCompiles: 4, lastExecutionTime: new Date(now - 30 * 60_000).toISOString(), executions: 1840, metricValue: 34.2, avgDurationMs: 34.2, avgCpuMs: 14.7, avgLogicalReads: 422, avgWaitTimeMs: 4.5 },
          { planId: 112, queryId: qid, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: true, compatibilityLevel: 160, engineVersion: '16.0.4150.1', countCompiles: 2, lastExecutionTime: new Date(now).toISOString(), executions: 2980, metricValue: 248.4, avgDurationMs: 248.4, avgCpuMs: 108.4, avgLogicalReads: 9846, avgWaitTimeMs: 40.9 }
        ],
        intervals
      }
    }
  }
  const xml = `<?xml version="1.0" encoding="utf-16"?><ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><BatchSequence><Batch><Statements><StmtSimple StatementText="SELECT c.CustomerId, SUM(Amount) FROM dbo.Orders WHERE PlanId = ${params.planId}"/></Statements></Batch></BatchSequence></ShowPlanXML>`
  return { operation: 'planXml', database: db, elapsedMs: 6, plan: { queryId: params.queryId ?? 42, planId: params.planId ?? 107, planXml: xml, xmlBytes: Buffer.byteLength(xml, 'utf8') } }
}
function activityBufferPoolSnapshot() {
  const databases = [
    { databaseId: 5, database: 'SalesDb', cachedMb: 256.5, dirtyMb: 12.25, cleanMb: 244.25, freeSpaceMb: 18.4, sharePercent: 64.1, pageCount: 32832 },
    { databaseId: 6, database: 'BillingDb', cachedMb: 128.0, dirtyMb: 4.0, cleanMb: 124.0, freeSpaceMb: 9.2, sharePercent: 32.0, pageCount: 16384 },
    { databaseId: 2, database: 'tempdb', cachedMb: 15.5, dirtyMb: 1.5, cleanMb: 14.0, freeSpaceMb: 2.1, sharePercent: 3.9, pageCount: 1984 }
  ]
  return {
    databases, totalCachedMb: 400.0, totalDirtyMb: 17.75, totalFreeSpaceMb: 29.7, totalPages: 51200,
    truncated: false, capturedAt: '2026-11-09T08:05:10.000+00:00', elapsedMs: 14
  }
}
const fakeDeadlockId = 'rb:deadbeef01234567'
const fakeDeadlockXml = `<deadlock-list>
  <deadlock victim="process101">
    <victim-list><victimProcess id="process101" /></victim-list>
    <process-list>
      <process id="process101" spid="54" loginname="app_orders" hostname="APP-WEST-01" clientapp="OrderService" waittime="1420" isolationlevel="read committed (2)" currentdbname="SalesDb">
        <executionStack><frame procname="SalesDb.dbo.usp_UpdateOrder" line="42">UPDATE dbo.Orders SET Status = 'Shipped' WHERE OrderId = @Id;</frame></executionStack>
        <inputbuf>EXEC dbo.usp_UpdateOrder @OrderId = 9001;</inputbuf>
      </process>
      <process id="process102" spid="61" loginname="svc_batch" hostname="BATCH-02" clientapp="ReconcileJob" waittime="1180" isolationlevel="serializable (4)" currentdbname="SalesDb">
        <executionStack><frame procname="SalesDb.dbo.usp_Reconcile" line="19">UPDATE dbo.Inventory SET Qty = Qty - 1 WHERE SkuId = @SkuId;</frame></executionStack>
        <inputbuf>EXEC dbo.usp_Reconcile @BatchId = 44;</inputbuf>
      </process>
    </process-list>
    <resource-list>
      <keylock hobtid="72057594043105280" dbid="7" objectname="SalesDb.dbo.Orders" indexname="PK_Orders" id="lock1" mode="X">
        <owner-list><owner id="process102" mode="X" /></owner-list>
        <waiter-list><waiter id="process101" mode="U" requestType="wait" /></waiter-list>
      </keylock>
      <keylock hobtid="72057594043170816" dbid="7" objectname="SalesDb.dbo.Inventory" indexname="PK_Inventory" id="lock2" mode="X">
        <owner-list><owner id="process101" mode="X" /></owner-list>
        <waiter-list><waiter id="process102" mode="X" requestType="wait" /></waiter-list>
      </keylock>
    </resource-list>
  </deadlock>
</deadlock-list>`
function deadlocksList(params) {
  const longFields = controlDirectory && existsSync(join(controlDirectory, 'deadlock-long-fields'))
  const limit = Math.min(50, Math.max(1, Number(params?.limit ?? 25)))
  const entries = [{
    id: fakeDeadlockId,
    timestampUtc: '2026-12-13T10:15:01.500Z',
    source: 'ring_buffer',
    victimSpid: 54,
    victimLogin: longFields ? 'app_orders'.repeat(10) : 'app_orders',
    victimApp: 'OrderService',
    database: longFields ? 'SalesDb'.repeat(15) : 'SalesDb',
    processCount: 2,
    resourceCount: 2,
    summary: 'SPID 54 (victim) vs SPID 61 · SalesDb.dbo.Orders (PK_Orders)'
  }].slice(0, limit)
  return { state: 'ok', entries, sourceUsed: 'ring_buffer', elapsedMs: 3 }
}
function deadlocksGet(params) {
  if (params?.deadlockId === fakeDeadlockId) {
    return {
      state: 'present',
      deadlockId: fakeDeadlockId,
      timestampUtc: '2026-12-13T10:15:01.500Z',
      source: 'ring_buffer',
      xml: fakeDeadlockXml,
      xmlBytes: Buffer.byteLength(fakeDeadlockXml, 'utf8'),
      elapsedMs: 2
    }
  }
  return { state: 'notFound', deadlockId: String(params?.deadlockId ?? ''), note: 'The requested deadlock is no longer in the recent buffer.', elapsedMs: 1 }
}
function activityKill(params) {
  const denied = !!controlDirectory && existsSync(join(controlDirectory, 'activity-no-kill'))
  const results = params.sessions.map(session => {
    const row = fakeSessionOf(session.sessionId)
    if (denied) return { sessionId: session.sessionId, outcome: 'denied' }
    if (!row) return { sessionId: session.sessionId, outcome: 'ended' }
    // In the real batch's order (ActivitySql Kill): ended, system, changed, then Varia's own.
    if (row.system) return { sessionId: session.sessionId, outcome: 'system' }
    if (!sameLoginTime(row, session.loginTime) || String(session.hostProcessId ?? '') !== String(row.hostProcessId ?? '')) return { sessionId: session.sessionId, outcome: 'changed' }
    if (row.pool) return { sessionId: session.sessionId, outcome: 'varia' }
    killedSessions.add(row.sessionId)
    return { sessionId: session.sessionId, outcome: 'killed' }
  })
  return { results, elapsedMs: 6 }
}
const sessionTextColumns = ['login', 'database', 'application', 'job', 'hostName', 'command', 'waitType', 'status']
function sessionsShown(filter) {
  const view = filter.view ?? 'all'
  holdAgentSessionRun()
  return allSessions().filter(row => !killedSessions.has(row.sessionId) && (filter.showSystem || !row.system) && (filter.showVaria || !row.pool) && (view === 'all'
    || (view === 'active' && row.command !== null) || (view === 'blocked' && row.blockedBy) || (view === 'blocking' && row.blocking)
    || (view === 'idleOpenTransaction' && row.command === null && row.openTransactions > 0) || (view === 'rollingBack' && false)))
}
// Blocking and Active Expensive Queries on the fake server: the chain 57 → 61 exists only while the control file
// activity-blocked does (as the overview's Blocked Sessions tile reads it), so a test sees both the empty pane and the
// chain; 61 and 66 are running. Cells are keyed by the catalogue's column id without the table's prefix.
const fakeChain = [
  { session: '57', sessionId: '57', depth: '0', status: 'sleeping', blockedSessions: '1', login: 'app_orders', hostName: 'APP-01', application: 'Orders.Api', database: 'SalesDb', openTransactions: '1', cycle: '0', lastBatch: 'BEGIN TRAN; UPDATE dbo.Orders SET Status = 2 WHERE OrderId = 1', loginTime: '2026-11-09 08:00:00.000', hostProcessId: '4100', tone: 'warning' },
  { session: '└─ 61', sessionId: '61', depth: '1', status: 'suspended', blockedSessions: '0', waitType: 'LCK_M_S', waitTimeMs: '41200', waitResource: 'KEY: 7:72057594043695104 (8194443284a0)', login: 'svc_reporting', hostName: 'BI-01', application: 'Power BI', database: 'SalesDb', openTransactions: '0', cycle: '0', loginTime: '2026-11-09 08:01:00.000', hostProcessId: '5200', tone: 'error' }
]
const fakeActive = [
  { query: 'SELECT o.OrderId, o.Total FROM dbo.Orders AS o WHERE o.Status = 2', sessionId: '61', requestId: '0', startTime: '2026-11-09 08:01:10.000', status: 'suspended', database: 'SalesDb', cpuMs: '120', elapsedMs: '41300', logicalReads: '512', waitType: 'LCK_M_S', blockedBy: '57', dop: '1', login: 'svc_reporting', hostName: 'BI-01', openTransactions: '0', loginTime: '2026-11-09 08:01:00.000', hostProcessId: '5200', tone: 'error' },
  { query: 'SELECT b.InvoiceId FROM dbo.Invoices AS b ORDER BY b.Due', sessionId: '66', requestId: '0', startTime: '2026-11-09 08:02:30.000', status: 'running', database: 'BillingDb', cpuMs: '8125', cpuRate: '812.5', elapsedMs: '9800', logicalReads: '981204', dop: '4', grantedMemoryKb: '10240', usedMemoryKb: '8192', login: 'app_billing', hostName: 'APP-07', openTransactions: '0', loginTime: '2026-11-09 08:02:00.000', hostProcessId: '6300' }
]
function sessionTableResult(spec, prefix, rows) {
  const id = column => column.id.slice(prefix.length, prefix.length + 1).toLowerCase() + column.id.slice(prefix.length + 1)
  const columns = spec.columns.map(column => ({ name: column.name, dataType: column.dataType, wire: 'text', nullable: true, ...(column.role ? { role: column.role } : {}) }))
  return storeResult({ columns, rows: rows.map(row => spec.columns.map(column => row[id(column)] ?? null)) }, 0)
}
function hintJobSample(live, probe) {
  const spec = liveProbes[probe.probe]
  const { job, children } = batchJobDetails(live.args.jobs?.[0]?.jobId) ?? hintJobDetails
  const expanded = live.args.expand?.some(item => item.jobId === job.jobId && item.location === job.location)
  // The live grid carries text cells, even when Job Details uses numeric bytes and boolean flags.
  const row = (value, prefix = '') => ({
    jobId: prefix + value.jobId, job: value.jobId, parent: value.parentJobId, mine: '1', hidden: '0',
    children: String(value.childCount ?? 0), state: 'Done', type: 'Query', statement: value.statement,
    created: '2026-11-21 10:00:00', duration: '42 ms', user: 'ana@example.com', location: value.location,
    processed: '1.00 KiB', billed: '1.00 KiB', varia: 'Yes', sql: value.sql
  })
  const rows = [row(job, job.statement === 'SCRIPT' ? expanded ? '▾ ' : '▸ ' : '')]
  if (expanded) for (const child of children) rows.push(row(batchJobDetails(child.jobId).job, '    ↳ '))
  const result = sessionTableResult(spec.tables[0], '', rows)
  const retired = live.kept.get(probe.probe)
  if (retired) stored.delete(retired[0])
  live.kept.set(probe.probe, [result.resultId])
  return {
    tables: [{ table: 0, descriptor: describe(result), revision: probe.samples, ...retired ? { retired } : {} }],
    status: spec.status.map(id => ({ id, value: id === 'unreachable' ? '' : id === 'progress' ? 100 : id === 'held' ? 1 : 0 }))
  }
}
/** A table's next revision number: one more for every sample and every re-sort. */
const revisionOf = probe => probe.samples + (probe.resorts ?? 0)
function activitySessionsSample(live, probe, revision = revisionOf(probe)) {
  const filter = (live.args.filters ?? []).find(item => item.table === 'sessions') ?? {}
  const spec = liveProbes['activity.sessions'].tables[0]
  const shown = sessionsShown(filter)
  const facets = spec.facets.map(column => {
    const counts = new Map()
    // As LiveTables.cs: a blank cell counts under empty text, the funnel's (Blanks).
    for (const row of shown) counts.set(row[column] || '', (counts.get(row[column] || '') ?? 0) + 1)
    return { column, values: [...counts].sort((a, b) => b[1] - a[1]).map(([text, count]) => ({ text, count })) }
  })
  const text = filter.text?.toLowerCase()
  const rows = shown.filter(row => (!text || sessionTextColumns.some(column => row[column]?.toLowerCase().includes(text)))
    // As ActivityFilter.cs: a blank cell passes with blanks; another passes when listed, or, excluding, when not listed.
    && (filter.columnFilters ?? []).every(column => !row[column.column] ? !!column.blanks
      : column.exclude ? !(column.values ?? []).includes(row[column.column]) : (column.values ?? []).includes(row[column.column]) || !!column.nonBlanks))
  // The probe's sort for this table (a header's sort button), by text with the session id breaking ties.
  const sort = (probe.sort ?? []).filter(key => key.table === undefined || key.table === 0)
  if (sort.length) rows.sort((a, b) => { for (const key of sort) { const left = String(a[key.column] ?? ''), right = String(b[key.column] ?? ''); if (left !== right) return (left < right ? -1 : 1) * (key.descending ? -1 : 1) } return a.sessionId - b.sessionId })
  const columns = spec.columns.map(column => ({ name: column.name, dataType: column.dataType, wire: 'text', nullable: true, ...(column.role ? { role: column.role } : {}) }))
  const result = storeResult({ columns, rows: rows.map(row => spec.columns.map(column => column.id === 'sessionId' ? String(row.sessionId) : row[column.id] ?? null)) }, 0)
  const kept = live.kept.get(probe.probe) ?? []
  kept.push(result.resultId)
  const retired = kept.length > 2 ? [kept.shift()] : undefined
  if (retired) stored.delete(retired[0])
  live.kept.set(probe.probe, kept)
  // Facets go when a column's values changed since the last ones sent, as the backend sends them.
  const sentFacets = live.sentFacets ?? new Map()
  live.sentFacets = sentFacets
  const changed = facets.filter(facet => JSON.stringify(facet) !== sentFacets.get(facet.column))
  for (const facet of changed) sentFacets.set(facet.column, JSON.stringify(facet))
  const canKill = controlDirectory && existsSync(join(controlDirectory, 'activity-no-kill')) ? 0 : 1
  // As the real backend: every sessions sample carries the status values.
  const status = [{ id: 'serverState', value: 1 }, { id: 'canKill', value: canKill }]
  const blocked = !!controlDirectory && existsSync(join(controlDirectory, 'activity-blocked'))
  const [, chainSpec, activeSpec] = liveProbes['activity.sessions'].tables
  const chain = sessionTableResult(chainSpec, 'chain', blocked ? fakeChain : [])
  const active = sessionTableResult(activeSpec, 'active', fakeActive)
  // The other tables' results go the way Processes' do: two kept per table, the older retired.
  const others = live.keptOthers ?? (live.keptOthers = new Map())
  const keep = (table, resultId) => {
    const ids = others.get(table) ?? []
    ids.push(resultId)
    others.set(table, ids)
    if (ids.length <= 2) return undefined
    const gone = ids.shift()
    stored.delete(gone)
    return [gone]
  }
  const chainRetired = keep(1, chain.resultId), activeRetired = keep(2, active.resultId)
  return { tables: [
    { table: 0, descriptor: describe(result), revision, ...(retired ? { retired } : {}), ...(changed.length ? { facets: changed } : {}) },
    { table: 1, descriptor: describe(chain), revision, ...(chainRetired ? { retired: chainRetired } : {}) },
    { table: 2, descriptor: describe(active), revision, ...(activeRetired ? { retired: activeRetired } : {}) }
  ], ...(status ? { status } : {}) }
}
// Resource Waits and Data File I/O on the fake server: lock waits behind the blocked session, some buffer and network I/O,
// and benign Idle waits (SLEEP_TASK) that Hide benign waits leaves out, as the real backend's ActivityFilter does. Files are
// toned by the files filter's thresholds as ActivityResourceRows tones them (an error threshold below the warning one acts
// as the warning one), and the view chip keeps Rows, Log or the toned files. Cells are keyed without the table's prefix.
const fakeWaitCategories = [
  { categoryId: 'lock', category: 'Lock', waitRate: '812.4', signalRate: '0.6', minuteAverage: '640.2', averageWaiters: '0.8', currentWaiters: '1', cumulativeSeconds: '1824.5', topWaitType: 'LCK_M_S' },
  { categoryId: 'bufferIo', category: 'Buffer IO', waitRate: '96.1', signalRate: '0.2', minuteAverage: '88.0', averageWaiters: '0.1', currentWaiters: '0', cumulativeSeconds: '402.7', topWaitType: 'PAGEIOLATCH_SH' },
  { categoryId: 'networkIo', category: 'Network IO', waitRate: '23.8', signalRate: '0.1', minuteAverage: '19.4', averageWaiters: '0.0', currentWaiters: '0', cumulativeSeconds: '96.2', topWaitType: 'ASYNC_NETWORK_IO' },
  { categoryId: 'cpu', category: 'CPU', waitRate: '4.2', signalRate: '38.9', minuteAverage: '5.1', averageWaiters: '0.0', currentWaiters: '0', cumulativeSeconds: '12.9', topWaitType: 'SOS_SCHEDULER_YIELD' },
  { categoryId: 'idle', category: 'Idle', waitRate: '4980.0', signalRate: '0.0', minuteAverage: '4975.3', averageWaiters: '5.0', currentWaiters: '9', cumulativeSeconds: '88210.4', topWaitType: 'SLEEP_TASK', benign: true }
]
const fakeWaitTypes = [
  { waitType: 'LCK_M_S', category: 'Lock', waitRate: '812.4', signalRate: '0.6', waitsRate: '0.1', averageWaitMs: '8130.0', maxWaitMs: '41200', currentWaiters: '1', cumulativeSeconds: '1824.5', benign: '0' },
  { waitType: 'PAGEIOLATCH_SH', category: 'Buffer IO', waitRate: '96.1', signalRate: '0.2', waitsRate: '41.0', averageWaitMs: '2.3', maxWaitMs: '310', currentWaiters: '0', cumulativeSeconds: '402.7', benign: '0' },
  { waitType: 'ASYNC_NETWORK_IO', category: 'Network IO', waitRate: '23.8', signalRate: '0.1', waitsRate: '12.5', averageWaitMs: '1.9', maxWaitMs: '84', currentWaiters: '0', cumulativeSeconds: '96.2', benign: '0' },
  { waitType: 'SOS_SCHEDULER_YIELD', category: 'CPU', waitRate: '4.2', signalRate: '38.9', waitsRate: '611.0', averageWaitMs: '0.1', maxWaitMs: '12', currentWaiters: '0', cumulativeSeconds: '12.9', benign: '0' },
  { waitType: 'SLEEP_TASK', category: 'Idle', waitRate: '4980.0', signalRate: '0.0', waitsRate: '980.0', averageWaitMs: '5.1', maxWaitMs: '1004', currentWaiters: '9', cumulativeSeconds: '88210.4', benign: '1' }
]
const fakeFiles = [
  { databaseId: '7', fileId: '2', database: 'SalesDb', file: 'SalesDb_log', type: 'Log', fileName: '/var/opt/mssql/data/SalesDb_log.ldf', readMbRate: '0.0', writeMbRate: '6.2', totalMbRate: '6.2', readsRate: '0.0', writesRate: '96.0', writeLatencyMs: '61.5', responseTimeMs: '61.5', throttledRate: '0.0', sizeMb: '2048.0' },
  { databaseId: '7', fileId: '1', database: 'SalesDb', file: 'SalesDb', type: 'Rows', fileName: '/var/opt/mssql/data/SalesDb.mdf', readMbRate: '4.8', writeMbRate: '0.4', totalMbRate: '5.2', readsRate: '610.0', writesRate: '12.0', readLatencyMs: '34.0', writeLatencyMs: '3.1', responseTimeMs: '33.4', throttledRate: '0.0', sizeMb: '8192.0' },
  { databaseId: '8', fileId: '1', database: 'BillingDb', file: 'BillingDb', type: 'Rows', fileName: '/var/opt/mssql/data/BillingDb.mdf', readMbRate: '1.1', writeMbRate: '0.2', totalMbRate: '1.3', readsRate: '140.0', writesRate: '8.0', readLatencyMs: '4.1', writeLatencyMs: '3.2', responseTimeMs: '4.1', throttledRate: '0.0', sizeMb: '1024.0' },
  { databaseId: '1', fileId: '1', database: 'master', file: 'master', type: 'Rows', fileName: '/var/opt/mssql/data/master.mdf', readMbRate: '0.1', writeMbRate: '0.0', totalMbRate: '0.1', readsRate: '3.0', writesRate: '0.5', readLatencyMs: '2.0', writeLatencyMs: '1.0', responseTimeMs: '1.9', throttledRate: '0.0', sizeMb: '6.0' },
  { databaseId: '1', fileId: '2', database: 'master', file: 'mastlog', type: 'Log', fileName: '/var/opt/mssql/data/mastlog.ldf', readMbRate: '0.0', writeMbRate: '0.0', totalMbRate: '0.0', readsRate: '0.0', writesRate: '1.0', writeLatencyMs: '1.2', responseTimeMs: '1.2', throttledRate: '0.0', sizeMb: '2.0' }
]
function activityResourcesSample(live, probe, first) {
  const filterOf = table => (live.args.filters ?? []).find(item => item.table === table) ?? {}
  const hide = table => filterOf(table).hideBenign !== false
  const files = filterOf('files'), warning = files.latencyWarningMs ?? 20, error = Math.max(warning, files.latencyErrorMs ?? 50)
  // A first sample has no interval, so no rate, latency or tone (ActivityResourceRows): only names, types and sizes.
  const unrated = row => Object.fromEntries(Object.entries(row).filter(([key]) => !/Rate$|Ms$/.test(key)))
  const toned = fakeFiles.map(row => {
    if (first) return { ...unrated(row), tone: null }
    const worst = Math.max(Number(row.readLatencyMs ?? 0), Number(row.writeLatencyMs ?? 0))
    return { ...row, tone: worst >= error ? 'error' : worst >= warning ? 'warning' : null }
  })
  const view = files.fileView ?? 'all'
  const shownFiles = toned.filter(row => view === 'all' || (view === 'rows' && row.type === 'Rows') || (view === 'log' && row.type === 'Log') || (view === 'overThreshold' && row.tone))
  const [categorySpec, typeSpec, fileSpec] = liveProbes['activity.resources'].tables
  const results = [
    sessionTableResult(categorySpec, '', fakeWaitCategories.filter(row => !(hide('waitCategories') && row.benign)).map(row => first ? unrated(row) : row)),
    sessionTableResult(typeSpec, 'type', fakeWaitTypes.filter(row => !(hide('waitTypes') && row.benign === '1')).map(row => first ? unrated(row) : row)),
    sessionTableResult(fileSpec, 'io', shownFiles)
  ]
  const kept = live.keptResources ?? (live.keptResources = new Map())
  const tables = results.map((result, table) => {
    const ids = kept.get(table) ?? []
    ids.push(result.resultId)
    kept.set(table, ids)
    const retired = ids.length > 2 ? [ids.shift()] : undefined
    if (retired) stored.delete(retired[0])
    return { table, descriptor: describe(result), revision: probe.samples, ...(retired ? { retired } : {}) }
  })
  // The wait.<category> series (wait time less signal wait, per second) and wait.signal; none on a sample without a rate.
  const rates = Object.fromEntries(fakeWaitCategories.map(row => ['wait.' + row.categoryId, Number(row.waitRate)]))
  const signal = fakeWaitCategories.reduce((sum, row) => sum + Number(row.signalRate), 0)
  return { tables, metrics: liveProbes['activity.resources'].series.map(series => first ? null : series.id === 'wait.signal' ? signal : rates[series.id] ?? 0) }
}
// Recent Expensive Queries on the fake server: three query groups and one of Varia's own, keyed by query hash. A first sample has no window, so its
// rate cells are blank and its rows go by total CPU (as ActivityQueryRows); later samples carry the rates. The probe's
// sort for the table (a rank chip, a header's sort button) orders them, numbers as numbers, the query hash breaking ties.
const fakeQueries = [
  { query: 'SELECT c.CustomerId, SUM(o.Total) FROM dbo.Customers AS c JOIN dbo.Orders AS o ON o.CustomerId = c.CustomerId GROUP BY c.CustomerId', executionsPerMinute: '4.0', cpuRate: '96.5', avgCpuMs: '723.8', physicalReadsRate: '12.0', logicalReadsRate: '48210.0', logicalWritesRate: '0.0', averageDurationMs: '1910.2', maxDurationMs: '2402.0', rowsPerExecution: '1520.0', avgGrantKb: '4096.0', spills: '0', planCount: '1', database: 'SalesDb', lastExecution: '2026-11-09 08:02:40.000', cachedSince: '2026-11-09 06:00:00.000', queryHash: '0x1A2B3C4D5E6F7081', totalCpu: 9 },
  { query: 'UPDATE dbo.Invoices SET Paid = 1 WHERE InvoiceId = @id', executionsPerMinute: '310.0', cpuRate: '12.4', avgCpuMs: '2.4', physicalReadsRate: '0.5', logicalReadsRate: '1550.0', logicalWritesRate: '25.8', averageDurationMs: '3.1', maxDurationMs: '40.0', rowsPerExecution: '1.0', avgGrantKb: '0.0', spills: '0', planCount: '2', database: 'BillingDb', lastExecution: '2026-11-09 08:02:44.000', cachedSince: '2026-11-08 22:15:00.000', queryHash: '0x2B3C4D5E6F708192', totalCpu: 3 },
  { query: 'SELECT TOP (50) p.ProductId, p.Name FROM dbo.Products AS p ORDER BY p.Name', executionsPerMinute: '18.0', cpuRate: '1.2', avgCpuMs: '4.0', physicalReadsRate: '88.0', logicalReadsRate: '320.0', logicalWritesRate: '0.0', averageDurationMs: '96.0', maxDurationMs: '310.0', rowsPerExecution: '50.0', avgGrantKb: '1024.0', spills: '0', planCount: '1', database: 'CatalogDb', lastExecution: '2026-11-09 08:02:41.000', cachedSince: '2026-11-09 07:30:00.000', queryHash: '0x3C4D5E6F708192A3', totalCpu: 1 },
  // Varia's own, which its marker tells the backend: left out unless the filter shows them (Show, Varia's own).
  { query: 'SELECT s.session_id, s.login_name, s.status FROM sys.dm_exec_sessions AS s', own: true, executionsPerMinute: '30.0', cpuRate: '41.0', avgCpuMs: '82.0', physicalReadsRate: '0.0', logicalReadsRate: '2.0', logicalWritesRate: '0.0', averageDurationMs: '84.0', maxDurationMs: '120.0', rowsPerExecution: '66.0', avgGrantKb: '1024.0', spills: '0', planCount: '1', database: 'master', lastExecution: '2026-11-09 08:02:44.000', cachedSince: '2026-11-09 08:00:00.000', queryHash: '0x4D5E6F708192A3B4', totalCpu: 5 }
]
const queryRates = ['executionsPerMinute', 'cpuRate', 'physicalReadsRate', 'logicalReadsRate', 'logicalWritesRate']
function activityQueriesSample(live, probe, revision = revisionOf(probe)) {
  const first = probe.samples === 1
  const showVaria = live.args?.filters?.find(item => item.table === 'recentQueries')?.showVaria
  const rows = fakeQueries.filter(row => showVaria || !row.own).map(row => first ? { ...row, ...Object.fromEntries(queryRates.map(column => [column, null])) } : row)
  const sort = (probe.sort ?? []).filter(key => key.table === undefined || key.table === 0)
  const value = (row, column) => { const cell = row[column]; return cell === null || cell === undefined ? -Infinity : /^-?[\d.]+$/.test(cell) ? Number(cell) : cell }
  if (sort.length) rows.sort((a, b) => { for (const key of sort) { const left = value(a, key.column), right = value(b, key.column); if (left !== right) return (left < right ? -1 : 1) * (key.descending ? -1 : 1) } return a.queryHash < b.queryHash ? -1 : 1 })
  else rows.sort((a, b) => first ? b.totalCpu - a.totalCpu : Number(b.cpuRate) - Number(a.cpuRate))
  const result = sessionTableResult(liveProbes['activity.queries'].tables[0], '', rows)
  const kept = live.kept.get(probe.probe) ?? []
  kept.push(result.resultId)
  const retired = kept.length > 2 ? [kept.shift()] : undefined
  if (retired) stored.delete(retired[0])
  live.kept.set(probe.probe, kept)
  return { tables: [{ table: 0, descriptor: describe(result), revision, ...(retired ? { retired } : {}) }] }
}
const fakeTempdbSpace = [
  { fileId: '1', fileName: 'tempdev', totalMb: '1024.00', allocatedMb: '384.00', userObjectsMb: '128.00', internalObjectsMb: '192.00', versionStoreMb: '64.00', freeMb: '640.00', usedPercent: '37.5' },
  { fileId: '3', fileName: 'temp2', totalMb: '1024.00', allocatedMb: '256.00', userObjectsMb: '96.00', internalObjectsMb: '128.00', versionStoreMb: '32.00', freeMb: '768.00', usedPercent: '25.0' }
]
const fakeTempdbSessions = [
  { sessionId: '66', login: 'app_billing', database: 'BillingDb', status: 'running', netMb: '144.00', userObjectsMb: '48.00', internalObjectsMb: '96.00', sessionAllocMb: '64.00', taskAllocMb: '96.00', hostName: 'APP-07', application: 'Billing.Worker' }
]
const fakeMemoryClerks = [
  { type: 'MEMORYCLERK_SQLBUFFERPOOL', pagesMb: '400.00', sharePercent: '72.7', vmCommittedMb: '420.00', vmReservedMb: '1024.00', aweMb: '0.00', sharedCommittedMb: '0.00', nodes: '1' },
  { type: 'CACHESTORE_SQLCP', pagesMb: '110.00', sharePercent: '20.0', vmCommittedMb: '110.00', vmReservedMb: '128.00', aweMb: '0.00', sharedCommittedMb: '0.00', nodes: '1' },
  { type: 'MEMORYCLERK_SQLQUERYEXEC', pagesMb: '40.00', sharePercent: '7.3', vmCommittedMb: '40.00', vmReservedMb: '64.00', aweMb: '0.00', sharedCommittedMb: '0.00', nodes: '1' }
]
function activityMemorySample(live, probe, revision = revisionOf(probe)) {
  const [spaceSpec, sessSpec, clerkSpec] = liveProbes['activity.memory'].tables
  const results = [
    sessionTableResult(spaceSpec, '', fakeTempdbSpace),
    sessionTableResult(sessSpec, 'tdb', fakeTempdbSessions),
    sessionTableResult(clerkSpec, 'clerk', fakeMemoryClerks)
  ]
  const tables = results.map((result, table) => {
    const key = `${probe.probe}:${table}`, kept = live.kept.get(key) ?? []
    kept.push(result.resultId)
    const retired = kept.length > 2 ? [kept.shift()] : undefined
    if (retired) stored.delete(retired[0])
    live.kept.set(key, kept)
    return { table, descriptor: describe(result), revision, ...(retired ? { retired } : {}) }
  })
  return { tables, status: [{ id: 'bufferPoolMb', value: 400 }] }
}
/** A sort update's re-sort, as LiveService.cs sends it: the probe's last sample again in its new sort (the fake rows are the
 *  same until the next sample), marked resorted, with only its tables; undefined for a probe without snapshot tables. */
function resortSample(live, probe) {
  if (probe.samples === 0) return undefined
  const revision = revisionOf(probe) + 1
  const tables = probe.probe === 'activity.sessions' ? activitySessionsSample(live, probe, revision).tables
    : probe.probe === 'activity.queries' ? activityQueriesSample(live, probe, revision).tables
      : probe.probe === ssisOperationsProbe ? ssisSample(live, probe, revision, true).tables
      : live.source === 'debug.synthetic' && probe.probe === 'debug.synthetic.table' ? [liveTable(live, probe, probe.samples, revision)] : undefined
  if (!tables) return undefined
  probe.resorts = (probe.resorts ?? 0) + 1
  return { probe: probe.probe, costMs: 0, effectiveIntervalMs: probe.intervalMs, resorted: true, tables }
}
/** An overview sample: every series of the catalogue, a rate's first sample (and the first after a pause) without a value. */
function overviewMetrics(n, first) {
  const blocked = !!controlDirectory && existsSync(join(controlDirectory, 'activity-blocked'))
  const wave = Math.sin(n / 3)
  const values = {
    cpuPercent: 35 + 20 * wave, schedulerDelay: 4 + wave, waitingTasks: 2_100 + 400 * wave, ioMegabytes: (3 + wave) * 1_048_576, readLatency: 4, writeLatency: 2, batchRequests: 950 + 50 * wave,
    compilations: 12, recompilations: 1, blockedSessions: blocked ? 2 : 0, longestBlock: blocked ? 41_200 : 0, activeRequests: 12, userSessions: 87, logins: 3, runnablePerScheduler: 0.4,
    workQueue: 0, grantsPending: 0, grantsOutstanding: 2, pageLifeExpectancy: 5_412, deadlocks: 0, lockWaits: 1
  }
  return liveProbes['activity.overview'].series.map(series => first && series.counter !== 'gauge' ? null : values[series.id] ?? null)
}
function sendLive(live, value) {
  const body = encodeControl(value)
  live.available -= body.length
  process.stdout.write(encodeFrame(FrameKind.EVENT, live.id, 0, body))
}
// The flow test permits one step at a time. Sample often enough for each change to appear on the recording.
const periodOf = (live, probe) => probe.probe === 'ssis.catalogProbe' || probe.probe === 'agent.treeProbe' ? 200 : probe.probe === 'agent.jobs.watched' && flowRunsOn() ? 2500 : live.args.tickMs ?? probe.intervalMs
function wakeLive(live) {
  clearTimeout(live.timer)
  if (!lives.has(live.id)) return
  const active = live.paused ? [] : [...live.probes.values()].filter(probe => !probe.paused && !probe.unavailable)
  // A sort update re-sorts at once, paused or not, as it reads nothing.
  const resorts = [...live.probes.values()].filter(probe => probe.resort)
  if (active.length === 0 && resorts.length === 0) return
  const now = Date.now(), next = Math.min(...active.map(probe => probe.dueAt))
  if (next > now && resorts.length === 0) { live.timer = setTimeout(() => wakeLive(live), next - now); return }
  // Stop-and-wait: nothing is sampled while the previous frame is unacknowledged; its CREDIT wakes the source again.
  if (live.available < live.initial) return
  const samples = [], errors = []
  const due = active.filter(item => item.dueAt <= now)
  for (const probe of resorts) {
    probe.resort = false
    // A probe sampled in this tick is sorted by its sample.
    const sample = due.includes(probe) ? undefined : resortSample(live, probe)
    if (sample) samples.push(sample)
  }
  for (const probe of due) {
    const period = periodOf(live, probe), missed = Math.floor((now - probe.dueAt) / period)
    const sample = {
      probe: probe.probe, costMs: 0, effectiveIntervalMs: probe.intervalMs, ...(probe.last >= 0 ? { elapsedMs: now - probe.last } : {}),
      ...(probe.last < 0 ? { gap: 'baseline' } : probe.resumed ? { gap: 'resumed' } : missed > 0 ? { gap: 'late' } : {}), ...(missed > 0 ? { skipped: missed } : {})
    }
    probe.dueAt += (missed + 1) * period
    probe.last = now
    probe.resumed = false
    probe.answers = probe.rereads
    const n = ++probe.samples
    if (live.source === 'explorer') samples.push({ ...sample, ...explorerSample(live, probe) })
    else if (live.source === 'bigquery.jobs') samples.push({ ...sample, ...hintJobSample(live, probe) })
    else if (probe.probe === 'activity.overview' && controlDirectory && existsSync(join(controlDirectory, 'activity-failing'))) errors.push({ probe: probe.probe, code: 'BLOCKED', message: 'The overview waited too long for a lock and will try again.', retryInMs: probe.intervalMs, terminal: false })
    else if (probe.probe === 'activity.overview') samples.push({ ...sample, metrics: overviewMetrics(n, sample.gap === 'baseline' || sample.gap === 'resumed') })
    else if (probe.probe === 'activity.sessions') samples.push({ ...sample, ...activitySessionsSample(live, probe) })
    else if (probe.probe === 'activity.resources') samples.push({ ...sample, ...activityResourcesSample(live, probe, sample.gap === 'baseline' || sample.gap === 'resumed') })
    else if (probe.probe === 'activity.queries') samples.push({ ...sample, ...activityQueriesSample(live, probe) })
    else if (probe.probe === 'activity.memory') samples.push({ ...sample, ...activityMemorySample(live, probe) })
    else if (live.source === 'activity') samples.push(sample)
    else if (probe.probe === 'debug.synthetic.metrics') samples.push({ ...sample, metrics: [n, 50 + 50 * Math.sin(n / 4), sample.elapsedMs === undefined || sample.gap === 'resumed' ? null : (50 + 50 * Math.sin(n / 4)) * 1000 / Math.max(1, sample.elapsedMs)] })
    else if (probe.probe === ssisOperationsProbe && live.missing) errors.push({ probe: probe.probe, ...live.missing, retryInMs: 0, terminal: true })
    else if (probe.probe === ssisOperationsProbe) samples.push({ ...sample, ...ssisSample(live, probe, revisionOf(probe)) })
    else if (live.source === 'agent.jobs') samples.push({ ...sample, ...agentJobsSample(live, probe) })
    else if (live.source === 'agent.history') samples.push({ ...sample, ...agentHistorySample(live, probe) })
    else if (live.source === 'agent.errorLog') samples.push({ ...sample, ...agentErrorLogSample(live, probe) })
    else if (live.source === 'server.errorLog') samples.push({ ...sample, ...serverErrorLogSample(live, probe) })
    else if (live.source === 'agent.tree') samples.push({ ...sample, status: agentTreeStatus() })
    else if (live.source === 'agent.overview') samples.push({ ...sample, ...agentOverviewSample(live, probe) })
    else if (probe.probe === 'debug.synthetic.status') samples.push({ ...sample, status: [{ id: 'phase', value: n % 2 === 0 ? 'even' : 'odd' }, { id: 'samples', value: n }] })
    else if (probe.probe === 'ssis.catalogProbe') { const { gap, ...rest } = sample; samples.push({ ...rest, ...gap === 'late' ? { gap } : {}, status: catalogFingerprints() }) }
    else if (live.args.errorEvery && n % live.args.errorEvery === 0) errors.push({ probe: probe.probe, code: 'SQL_ERROR', message: 'The synthetic source failed this sample, as the test asked.', retryInMs: probe.intervalMs, terminal: false })
    else samples.push({ ...sample, tables: [liveTable(live, probe, n)] })
  }
  if (samples.length === 0 && errors.length === 0) return wakeLive(live)
  live.sampledAt = Math.max(live.sampledAt + 1, Date.now())
  sendLive(live, { type: 'live.tick', seq: ++live.seq, sampledAt: live.sampledAt, samples: samples.map(sample => ({ ...sample, ...live.probes.get(sample.probe).answers ? { answers: live.probes.get(sample.probe).answers } : {} })), ...(errors.length ? { errors } : {}) })
  live.ticks++
  if (live.args.endAfterTicks && live.ticks >= live.args.endAfterTicks) { lives.delete(live.id); return live.end('sourceEnded') }
  if (live.missing) { lives.delete(live.id); return live.end('failed', live.missing) }
  wakeLive(live)
}
/** One snapshot revision: ids n … n + rows − 1, sorted as asked (the id breaks ties), stored as a result. */
function liveTable(live, probe, n, revision = n + (probe.resorts ?? 0)) {
  let rows = Array.from({ length: live.args.rows ?? 3 }, (_, offset) => ({ id: n + offset, label: 'Row ' + (n + offset), value: (n + offset) * 37 % 100 + n % 7 }))
  if (probe.sort) rows = rows.sort((a, b) => { for (const key of probe.sort) { const left = a[key.column], right = b[key.column]; if (left !== right) return (left < right ? -1 : 1) * (key.descending ? -1 : 1) } return a.id - b.id })
  const columns = [['id', 'int'], ['label', 'nvarchar'], ['value', 'int']].map(([name, dataType]) => ({ name, dataType, wire: 'text', nullable: false }))
  const result = storeResult({ columns, rows: rows.map(row => [String(row.id), row.label, String(row.value)]) }, 0)
  live.revisions.push(result.resultId)
  const retired = live.revisions.length > 2 ? [live.revisions.shift()] : undefined
  if (retired) stored.delete(retired[0])
  const current = new Map(rows.map(row => [row.id, row.value]))
  const diff = { added: [...current.keys()].filter(key => !live.previous.has(key)).length, removed: [...live.previous.keys()].filter(key => !current.has(key)).length, changed: [...current].filter(([key, value]) => live.previous.has(key) && live.previous.get(key) !== value).length }
  live.previous = current
  const track = probe.tracks.get(0)
  const tracked = track && { seq: track.seq, rows: track.keys.map(key => rows.findIndex(row => String(row.id) === key)) }
  return { table: 0, descriptor: describe(result), revision, ...(retired ? { retired } : {}), diff, ...(tracked ? { tracked } : {}) }
}
const ssisOperationsProbe = 'ssis.operations.list'
/** Servers whose catalog a subscription cannot open, and how its first tick says so before the view ends (as the real source's terminal probe errors do). */
const ssisFailures = {
  'no-ssisdb': { code: 'CATALOG_MISSING', message: 'This server has no SSIS Catalog (it may have been deleted).' },
  'ssis-denied': { code: 'PERMISSION_DENIED', message: 'This login cannot read the SSIS Catalog. Ask for access to the catalog\'s database, or connect with a login that has it.' }
}
const ssisColumns = liveProbes[ssisOperationsProbe].tables[0].columns.map(spec => ({ name: spec.name, dataType: spec.dataType, wire: 'text', nullable: true, ...spec.role ? { role: spec.role } : {} }))
const ssisCatalogs = new Map()
const operationTime = date => date.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' +00:00')
/** A connection's fake catalog: eight operations of every kind, newest last; a running execution, a pending validation. */
function ssisCatalogOf(connectionId) {
  let catalog = ssisCatalogs.get(connectionId)
  if (catalog) return catalog
  const at = minutes => operationTime(new Date(Date.UTC(2026, 9, 27, 9, 0) + minutes * 60_000))
  const operation = (id, type, status, folder, project, name, started, minutes, caller = 'CORP\\etl') => ({ id, type, status, folder, project, package: name, object: project, start: at(started), end: openStatuses.includes(status) ? null : at(started + minutes), caller, stoppedBy: null })
  catalog = { next: 109, samples: 0, operations: [
    operation(101, 101, 7, null, 'Loads', null, 0, 1, 'CORP\\dba'), operation(102, 200, 7, 'Finance', 'Loads', 'Daily.dtsx', 5, 3), operation(103, 200, 4, 'Finance', 'Loads', 'Daily.dtsx', 10, 2),
    operation(104, 300, 7, 'Finance', 'Loads', null, 15, 1), operation(105, 200, 3, 'Finance', 'Loads', 'Hourly.dtsx', 20, 4), operation(106, 1000, 7, null, 'SSISDB', null, 25, 1, 'CORP\\dba'),
    operation(107, 301, 5, 'Finance', 'Loads', 'Daily.dtsx', 30, 0), operation(108, 200, 2, 'Finance', 'Loads', 'Daily.dtsx', 35, 0)
  ] }
  ssisCatalogs.set(connectionId, catalog)
  return catalog
}
const ssisLabel = (codes, code) => codes.find(item => item.code === code)?.label ?? `Unknown (${code})`
const ssisKindOf = type => Object.entries(operationKindSpecs).find(([, spec]) => spec.types.includes(type))?.[0] ?? 'other'
function ssisPasses(args, operation) {
  const name = (filter, value) => filter === undefined || (value !== null && (args.prefix ? value.startsWith(filter) : value === filter))
  return (!args.kinds || args.kinds.includes(ssisKindOf(operation.type))) && (!args.statuses || args.statuses.includes(operation.status))
    && name(args.folder, operation.folder) && name(args.project, operation.project) && name(args.package, operation.package) && (args.caller === undefined || operation.caller === args.caller)
}
/** Whether the rows read under `fetched` hold every row `next` asks for, as SsisOperationsFilter.Covers. */
function ssisCovers(fetched, next) {
  return (next.windowHours ?? 0) <= (fetched.windowHours ?? 0) && (!fetched.kinds || !!next.kinds?.every(kind => fetched.kinds.includes(kind)))
    && (!fetched.statuses || !!next.statuses?.every(status => fetched.statuses.includes(status) || openStatuses.includes(status)))
    && ['folder', 'project', 'package', 'caller', 'prefix'].every(name => fetched[name] === next[name])
}
/** One sample: stops on their way end Canceled, every fourth sample starts a new execution, then the window as a snapshot, the tiles and the newest id.
 *  `held`: the rows of the last sample again, under narrower filters or in a new sort, which reads nothing. */
function ssisSample(live, probe, n, held = false) {
  const catalog = ssisCatalogOf(live.connectionId)
  if (!held) { catalog.samples++; probe.fetched = probe.shown = live.args }
  if (!held) for (const operation of catalog.operations) if (operation.status === 8 && operation.stopSample < catalog.samples) { operation.status = 3; operation.end = operation.start }
  // ssis-quiet in the control directory stops the arrivals, so a test can click a row that stays put.
  if (!held && catalog.samples % 4 === 0 && !(controlDirectory && existsSync(join(controlDirectory, 'ssis-quiet')))) catalog.operations.push({ id: catalog.next++, type: 200, status: 2, folder: 'Finance', project: 'Loads', package: 'Hourly.dtsx', object: 'Loads', start: operationTime(new Date()), end: null, caller: 'CORP\\etl', stoppedBy: null })
  const rows = catalog.operations.filter(operation => ssisPasses(probe.shown, operation)).sort((a, b) => b.id - a.id).slice(0, probe.shown.limit ?? 1000)
  const tone = status => operationStatuses.find(item => item.code === status)?.tone ?? null
  const text = operation => [String(operation.id), ssisLabel(operationTypes, operation.type), ssisLabel(operationStatuses, operation.status), operation.folder, operation.project, operation.package,
    operation.object, operation.start, operation.end, operation.end ? '0:01:00.000' : '0:00:30.000', operation.caller, operation.stoppedBy, 'SQL01', 'SQL01', tone(operation.status)]
  const result = storeResult({ columns: ssisColumns, rows: rows.map(text) }, 0)
  live.revisions.push(result.resultId)
  const retired = live.revisions.length > 2 ? [live.revisions.shift()] : undefined
  if (retired) stored.delete(retired[0])
  const current = new Map(rows.map(operation => [operation.id, operation.status]))
  const diff = { added: [...current.keys()].filter(key => !live.previous.has(key)).length, removed: [...live.previous.keys()].filter(key => !current.has(key)).length, changed: [...current].filter(([key, value]) => live.previous.has(key) && live.previous.get(key) !== value).length }
  live.previous = current
  const track = probe.tracks.get(0)
  const tracked = track && { seq: track.seq, rows: track.keys.map(key => rows.findIndex(operation => String(operation.id) === key)) }
  const counts = operationTiles.map(tile => catalog.operations.filter(operation => tile.statuses.includes(operation.status)).length)
  return { metrics: counts, status: [{ id: 'newest', value: rows[0]?.id ?? 0 }], tables: [{ table: 0, descriptor: describe(result), revision: n, ...(retired ? { retired } : {}), diff, ...(tracked ? { tracked } : {}) }] }
}
/** ssis.execute's stopOperation against the fake catalog, as SsisActionService's preflight and the catalog answer. */
function ssisExecute(params) {
  const action = params.action
  if (action.verb === 'executePackage') {
    return {
      steps: [{ title: 'Create the execution', status: 'done' }, { title: 'Start the execution', status: 'done' }],
      startDisposition: 'started', executionId: 48215, elapsedMs: 1
    }
  }
  if (action.verb === 'addReference') {
    ssisReferences.push({ id: Math.max(0, ...ssisReferences.map(item => item.id)) + 1, type: action.type, ...action.type === 'A' ? { folder: action.environmentFolder } : {}, environment: action.environment, validationStatus: 'N' })
    return { steps: [{ status: 'done', title: 'Add the environment reference' }], elapsedMs: 1 }
  }
  if (action.verb === 'removeReference') {
    const at = ssisReferences.findIndex(item => item.id === action.referenceId)
    if (at < 0) return { steps: [], elapsedMs: 1, error: { code: 'NOT_FOUND', message: 'The reference no longer exists.', retryable: false } }
    ssisReferences.splice(at, 1)
    return { steps: [{ status: 'done', title: 'Remove the environment reference' }], elapsedMs: 1 }
  }
  if (action.verb === 'createEnvironmentVariable') return { steps: [{ status: 'done', title: 'Create the variable' }], elapsedMs: 1 }
  const operationId = params.action.operationId, subject = `Operation ${operationId}`
  const error = (code, message) => ({ steps: [], elapsedMs: 1, error: { code, message, retryable: false } })
  const catalog = ssisCatalogOf(params.connectionId)
  const operation = catalog.operations.find(item => item.id === operationId)
  if (!operation) return error('NOT_FOUND', subject + ' does not exist, or you may not read it.')
  if (![200, 300, 301].includes(operation.type)) return error('NOT_SUPPORTED', subject + ' cannot be stopped: only executions and validations can be stopped.')
  if (operation.status === 8) return error('ALREADY_FINAL', subject + ' is already stopping.')
  if (!openStatuses.includes(operation.status)) return error('ALREADY_FINAL', subject + ' has already ended (' + ssisLabel(operationStatuses, operation.status) + ').')
  if (operation.status === 1) return error('NOT_STARTED', subject + ' was created but has not been started, so there is nothing to stop.')
  // Stopping for the next sample, which shows it; Canceled from the one after.
  Object.assign(operation, { status: 8, stoppedBy: 'FAKE\\smoke', stopSample: catalog.samples + 1 })
  return { steps: [{ status: 'done', title: 'Stop the operation' }], elapsedMs: 1 }
}
function liveUpdate(id, params) {
  const live = [...lives.values()].find(item => item.subscriptionId === params.subscriptionId && item.grant && item.probes)
  if (!live) return fail(id, 'NOT_FOUND', 'This live view has ended.')
  const now = Date.now()
  const resume = probe => { probe.dueAt = now; probe.resumed = probe.last >= 0 }
  for (const patch of params.probes ?? []) {
    const probe = live.probes.get(patch.probe)
    if (!probe) return fail(id, 'INVALID_PARAMS', 'The probe is not part of this subscription.')
    if (patch.intervalMs !== undefined) probe.intervalMs = patch.intervalMs
    if (patch.paused !== undefined) { if (probe.paused && !patch.paused) resume(probe); probe.paused = patch.paused }
    if (patch.sort !== undefined) probe.sort = patch.sort
    if (patch.clear?.includes('sort')) probe.sort = undefined
    if (patch.sort !== undefined || patch.clear?.includes('sort')) probe.resort = true
    if (patch.view !== undefined) probe.view = patch.view
    if (patch.clear?.includes('view')) probe.view = undefined
    // A view or filter change reads again at once, as the backend's Reread does (within the gap the fake has none of).
    if ((patch.view !== undefined || patch.filter !== undefined || patch.clear?.some(item => item === 'view' || item === 'filter')) && !probe.paused) probe.dueAt = Math.min(probe.dueAt, now)
  }
  for (const track of params.track ?? []) live.probes.get(track.probe)?.tracks.set(track.table, track)
  if (params.args) live.args = live.source === 'bigquery.jobs' || live.source === 'ssis.operations' || live.source === 'agent.jobs' || live.source === 'agent.history' || live.source === 'agent.errorLog' || live.source === 'server.errorLog' || live.source === 'agent.overview' ? { ...params.args } : { ...live.args, ...params.args }
  const rereads = new Set()
  const reread = probe => { rereads.add(probe.probe); probe.rereads = (probe.rereads ?? 0) + 1 }
  // New args read again at once, as the backend's Reread of every probe does; Operations narrows the rows it holds instead, also while paused.
  if (params.args) for (const probe of live.probes.values()) {
    if (probe.probe === ssisOperationsProbe && probe.fetched && ssisCovers(probe.fetched, live.args)) {
      probe.resort = true
      probe.shown = live.args
      probe.answers = probe.rereads
    } else {
      probe.resort = false
      reread(probe)
      if (!probe.paused) probe.dueAt = Math.min(probe.dueAt, now)
    }
  }
  if (params.paused !== undefined) { if (live.paused && !params.paused) for (const probe of live.probes.values()) resume(probe); live.paused = params.paused }
  if (params.refresh) for (const probe of live.probes.values()) if (!probe.paused) probe.dueAt = Math.min(probe.dueAt, now)
  respond(id, { applied: true, probes: [...live.probes.values()].map(probe => ({ probe: probe.probe, intervalMs: probe.intervalMs, effectiveIntervalMs: probe.intervalMs, paused: live.paused || !!probe.paused, ...rereads.has(probe.probe) ? { rereads: probe.rereads } : {} })) })
  wakeLive(live)
}

// SQL Server Agent's jobs on every fake server (agent.jobs): Nightly (its last run failed), Backup and the disabled Purge.
// A job Start Job starts runs for two samples of the list or watched probe, then succeeds; Stop Job ends it Canceled. Rows
// follow the catalogue's columns; the views, the tiles' counts, the expanded job's last run and the watched slots are built
// as AgentJobsReader builds them.
const agentTextColumns = table => liveProbes['agent.jobs.list'].tables[table].columns.map(spec => ({ name: spec.name, dataType: spec.dataType, wire: 'text', nullable: true, ...spec.role ? { role: spec.role } : {} }))
/** msdb's job categories (class 1) the fake server holds, in name order. */
const agentJobCategoryNames = () => ['Data Collector', 'Database Maintenance', 'ETL', 'Report Server', '[Uncategorized (Local)]']
const agentJobs = [
  { id: 'a1b2c3d4-0000-4000-8000-000000000001', name: 'Nightly', enabled: true, created: '2026-01-02T03:04:05', outcome: 0, lastRun: '2026-11-15 02:30:00', steps: 3, category: 'Database Maintenance' },
  { id: 'a1b2c3d4-0000-4000-8000-000000000002', name: 'Backup', enabled: true, created: '2026-01-03T03:04:05', outcome: 1, lastRun: '2026-11-15 01:00:00', steps: 2, category: 'Database Maintenance' },
  { id: 'a1b2c3d4-0000-4000-8000-000000000003', name: 'Purge', enabled: false, created: '2026-01-04T03:04:05', outcome: 1, lastRun: '2026-11-01 06:00:00', steps: 1, category: '[Uncategorized (Local)]' }
]
/** With the control file agent-many-jobs, the job monitors list 60 more idle jobs after these, more than fit, the first with a name longer than any before it. */
const agentMoreJobs = Array.from({ length: 60 }, (_, at) => ({ id: `a1b2c3d4-0000-4000-8000-0000000001${String(at + 1).padStart(2, '0')}`, name: `Archive ${String(at + 1).padStart(2, '0')}${at ? '' : ' of the historical sales partitions'}`,
  enabled: true, created: '2026-01-05T03:04:05', outcome: 1, lastRun: '2026-11-15 03:00:00', steps: 1, category: 'ETL' }))
const agentListedJobs = () => [...agentJobs, ...controlDirectory && existsSync(join(controlDirectory, 'agent-many-jobs')) ? agentMoreJobs : []]
const agentRuns = new Map()
const agentOutcomes = { 0: 'Failed', 1: 'Succeeded', 3: 'Canceled' }
const agentStamp = text => Number(text.replace(/\D/g, ''))
const comparingBackup = () => !!controlDirectory && existsSync(join(controlDirectory, 'agent-backup-running'))
const agentRunning = job => agentRuns.has(job.id) || (job === agentJobs[1] && comparingBackup())
/** Each list or watched sample moves a started run on; after two it ends (Succeeded, or Canceled when stopped). */
function agentAdvance(live, probeName) {
  for (const [id, run] of agentRuns) {
    // The Agent session's run (activity-agent-job) lasts until Stop Job ends it: its session row says the job runs, so Stop must find it.
    if (run.held && !run.stopped) continue
    // The job document drives the scripted flow. A status-bar watch (also reading Agent service state)
    // must observe the same step without advancing time a second time between document samples.
    if (run.flow) {
      if (probeName === 'agent.jobs.watched' && !live.probes.has('agent.jobs.service') && live.args.watch?.some(jobId => jobId.toLowerCase() === id)) flowAdvance(id, run)
      continue
    }
    if (run.samples++ < 2) continue
    Object.assign(agentJobs.find(job => job.id === id), { outcome: run.stopped ? 3 : 1, lastRun: run.started })
    agentRuns.delete(id)
  }
}
function agentJobsSample(live, probe) {
  if (probe.probe === 'agent.jobs.service') {
    const [agentXps, serviceState, startupType, clustered = 0] = explorerStatus()?.agent ?? [1, 4, 2]
    return { status: [{ id: 'agentXps', value: agentXps }, { id: 'serviceState', value: serviceState }, { id: 'startupType', value: startupType }, { id: 'clustered', value: clustered }] }
  }
  // Agent's session runs Nightly whichever source reads it first (the Jobs folder's chips read it with Activity Monitor closed).
  holdAgentSessionRun()
  agentAdvance(live, probe.probe)
  if (probe.probe === 'agent.jobs.watched') {
    const metrics = liveProbes['agent.jobs.watched'].series.map(() => null)
    ;(live.args.watch ?? []).forEach((id, slot) => {
      const job = agentJobs.find(item => item.id === id.toLowerCase())
      const run = job && agentRuns.get(job.id)
      if (job) metrics.splice(slot * 6, 6, run ? 1 : 4, run ? run.flow ? flowScript[run.flow.at][0] : 1 : null, agentJobSteps(job).length, run ? agentStamp(run.started) : null, job.outcome, agentStamp(job.lastRun))
    })
    // The server's clock, on the same clock as a run's start; a flow run's own clock while one runs.
    const flowRun = [...agentRuns.values()].find(run => run.flow)
    metrics[metrics.length - 1] = agentStamp(flowRun ? flowClock(flowRun.flow.now) : new Date().toISOString().slice(0, 19).replace('T', ' '))
    return { metrics }
  }
  const tone = job => agentRunning(job) ? 'running' : job.outcome === 0 ? 'error' : job.enabled ? null : 'muted'
  const row = job => [job.name, job.enabled ? 'Yes' : 'No', agentRunning(job) ? 'Executing' : 'Idle', agentRunning(job) ? `1 (Step 1) of ${job.steps}` : null, agentOutcomes[job.outcome] ?? 'Unknown',
    job.lastRun, agentRunning(job) ? '00:00:05' : null, job.enabled ? '2026-11-16 02:30:00' : null, job.category, 'Yes', job.enabled ? 'Yes' : 'No', agentJobDoc(job).owner, job.id.toUpperCase(), job.created, tone(job)]
  const kept = { running: agentRunning, failed: job => job.outcome === 0, disabled: job => !job.enabled }[probe.view] ?? (() => true)
  const jobs = storeResult({ columns: agentTextColumns(0), rows: agentListedJobs().filter(kept).map(row) }, 0)
  const expanded = agentJobs.find(job => job.id === live.args.expand?.toLowerCase())
  const outcome = expanded && (agentOutcomes[expanded.outcome] ?? 'Unknown'), runTone = expanded?.outcome === 0 ? 'error' : null
  const inspect = (expanded === agentJobs[1] && comparingBackup()) || (expanded === agentJobs[0] && expanded.outcome === 0)
  const recorded = inspect && historyRuns().find(run => run.job === expanded.id && !run.inProgress)
  const runs = storeResult({ columns: agentTextColumns(1), rows: recorded ? [
    ...recorded.steps.map(step => [String(step.instance), String(step.id), step.name, agentOutcomes[step.outcome], recorded.date, '00:00:01', step.message, historyTones[step.outcome] ?? null]),
    [String(recorded.instance), '0', '(Job outcome)', agentOutcomes[recorded.outcome], recorded.date, '00:00:02', recorded.message, historyTones[recorded.outcome] ?? null]
  ] : expanded ? [['2', '1', 'Step 1', outcome, expanded.lastRun, '00:00:02', 'Executed as user: sa.', runTone], ['1', '0', '(Job outcome)', outcome, expanded.lastRun, '00:00:02', 'The job finished.', runTone]] : [] }, 0)
  live.revisions.push(jobs.resultId, runs.resultId)
  const retired = live.revisions.length > 4 ? live.revisions.splice(0, live.revisions.length - 4) : []
  for (const resultId of retired) stored.delete(resultId)
  const n = probe.samples
  // Where the rows the grid follows (by Job ID) are in this revision, so its selection stays on the same jobs.
  const shown = agentListedJobs().filter(kept), track = probe.tracks.get(0)
  const tracked = track && { seq: track.seq, rows: track.keys.map(key => shown.findIndex(job => job.id.toUpperCase() === key.toUpperCase())) }
  // The jobs table's facets (status, last outcome, category), sent when their values change, as LiveTables.cs sends them.
  const facets = [['status', 2], ['lastOutcome', 4], ['category', 8]].map(([column, at]) => {
    const counts = new Map()
    for (const cells of shown.map(row)) counts.set(cells[at] ?? '', (counts.get(cells[at] ?? '') ?? 0) + 1)
    return { column, values: [...counts].sort((a, b) => b[1] - a[1]).map(([text, count]) => ({ text, count })) }
  })
  const sentFacets = live.sentFacets ?? new Map()
  live.sentFacets = sentFacets
  const changed = facets.filter(facet => JSON.stringify(facet) !== sentFacets.get(facet.column))
  for (const facet of changed) sentFacets.set(facet.column, JSON.stringify(facet))
  return {
    metrics: [agentJobs.filter(agentRunning).length, agentJobs.filter(job => job.outcome === 0).length, 0, agentJobs.filter(job => !job.enabled).length],
    tables: [{ table: 0, descriptor: describe(jobs), revision: n, ...(retired.length ? { retired } : {}), ...(tracked ? { tracked } : {}), ...(changed.length ? { facets: changed } : {}) }, { table: 1, descriptor: describe(runs), revision: n }]
  }
}
// The job document (AG-6a) on the fake jobs: each job's General and Notifications, its version (the STALE guard's), three steps and
// one alert. The job-save-race control file bumps a job's version once, as another session's save would; New Job's save adds a job.
const agentJobDocs = new Map()
const agentOperators = [
  { name: 'DBA Team', enabled: true, email: true, pager: true, netSend: false, pagerDays: 62, weekday: { start: 80000, end: 180000 }, saturday: { start: 0, end: 0 }, sunday: { start: 0, end: 0 } },
  { name: 'On Call', enabled: true, email: true, pager: false, netSend: false, pagerDays: 0, weekday: { start: 0, end: 0 }, saturday: { start: 0, end: 0 }, sunday: { start: 0, end: 0 } }
]
function agentJobDoc(job) {
  if (!agentJobDocs.has(job.id)) agentJobDocs.set(job.id, { description: `${job.name} maintenance.`, owner: 'sa', emailLevel: 2, emailOperator: 'DBA Team', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 2, deleteLevel: 0, version: 3, modified: '2026-11-10T09:15:30.120', alerts: [{ id: 7, name: `${job.name} failed`, enabled: true, severity: 0, messageId: 50001 }] })
  return agentJobDocs.get(job.id)
}
// Alerts and operators (AG-7) on the fake server: two operators, one alert notifying DBA Team by e-mail. A save applies its notification
// changes and new alerts, and every document reads the lists again.
const agentMail = { checked: true, xps: true, profiles: 1, sysadmin: true, useDatabaseMail: true, agentProfile: 'Varia Mail' }
const day = { start: 80000, end: 180000 }
const agentOperatorRows = [
  { id: 1, name: 'DBA Team', enabled: true, email: 'dba@example.test', pager: 'dba-pager@example.test', netSend: '', pagerDays: 62, weekday: day, saturday: day, sunday: day },
  { id: 2, name: 'On Call', enabled: true, email: 'oncall@example.test', pager: '', netSend: '', pagerDays: 127, weekday: day, saturday: day, sunday: day }
]
const agentAlertRows = [{ id: 21, name: 'Severity 017', enabled: true, kind: 'event', messageId: 0, severity: 17, delay: 60, includeIn: 1, message: '', jobId: '', jobName: '', database: '', keyword: '' }]
const agentNotifications = [{ alertId: 21, operatorId: 1, methods: 1 }]
const alertRow = alert => ({ id: alert.id, name: alert.name, enabled: alert.enabled, kind: alert.kind, messageId: alert.messageId, severity: alert.severity })
const agentObjectsBase = () => ({ login: 'sa', sysadmin: true, platform: 'windows', mail: agentMail })
function agentAlertDocument(params) {
  const alert = params.target.kind === 'agent' ? undefined : agentAlertRows.find(row => row.name === params.target.name)
  if (params.target.kind !== 'agent' && !alert) return { elapsedMs: 1, error: { code: 'NOT_FOUND', message: `The alert ${params.target.name} no longer exists.`, retryable: false } }
  const operators = agentOperatorRows.map(row => ({ name: row.name, enabled: row.enabled, email: !!row.email, pager: !!row.pager, netSend: false, pagerDays: row.pagerDays, weekday: row.weekday, saturday: row.saturday, sunday: row.sunday }))
  return { agentAlertDocument: {
    ...agentObjectsBase(), operators, databases: ['master', 'Sales'], jobs: agentJobs.map(job => ({ id: job.id, name: job.name })),
    notifications: alert ? agentNotifications.filter(row => row.alertId === alert.id).map(row => ({ operator: agentOperatorRows.find(op => op.id === row.operatorId).name, methods: row.methods })) : [],
    ...alert ? { alert: { ...alert, condition: '', wmiNamespace: '', wmiQuery: '', occurrences: 0 } } : {}
  }, elapsedMs: 1 }
}
function agentOperatorDocument(params) {
  const operator = params.target.kind === 'agent' ? undefined : agentOperatorRows.find(row => row.name === params.target.name)
  return { agentOperatorDocument: { ...agentObjectsBase(), alerts: agentAlertRows.map(alertRow), notifications: agentNotifications, jobs: [], ...operator ? { operator } : {} }, elapsedMs: 1 }
}
const agentOperatorJobs = () => controlDirectory && existsSync(join(controlDirectory, 'agent-operator-jobs'))
  ? agentJobs.slice(0, 2).map(job => ({ id: job.id, name: job.name, email: agentJobDoc(job).emailOperator, page: '', netSend: '' }))
  : []
const agentOperatorsGrid = () => ({ agentOperators: { ...agentObjectsBase(), operators: agentOperatorRows, alerts: agentAlertRows.map(alertRow), notifications: agentNotifications, jobs: agentOperatorJobs() }, elapsedMs: 1 })
function agentObjectSave(params) {
  if (params.action === 'agentAlert') {
    const save = params.agentAlert
    let alert = agentAlertRows.find(row => row.id === params.agentObjectId)
    if (!alert) { alert = { id: 21 + agentAlertRows.length, name: save.name, enabled: true, kind: 'event', messageId: save.messageId ?? 0, severity: save.severity ?? 0, delay: save.delay ?? 60, includeIn: save.includeIn ?? 1, message: save.message ?? '', jobId: save.jobId ?? '', jobName: agentJobs.find(job => job.id === save.jobId)?.name ?? '', database: '', keyword: '' }; agentAlertRows.push(alert) }
    else Object.assign(alert, Object.fromEntries(Object.entries(save).filter(([key]) => key in alert)))
    for (const change of save.notifications ?? []) {
      const operator = agentOperatorRows.find(row => row.name === change.name)
      if (!operator) continue
      const at = agentNotifications.findIndex(row => row.alertId === alert.id && row.operatorId === operator.id)
      if (change.change === 'delete') { if (at >= 0) agentNotifications.splice(at, 1) }
      else if (at >= 0) agentNotifications[at].methods = change.methods
      else agentNotifications.push({ alertId: alert.id, operatorId: operator.id, methods: change.methods })
    }
  }
  return { steps: [], messages: [], elapsedMs: 1 }
}
// Each job's steps with their whole content (AG-6b), kept per job so a steps save renumbers them as msdb would.
const agentStepContent = (id, name) => ({ id, name, subsystem: 'TSQL', command: `-- ${name}\nSELECT ${id};`, flags: 0, cmdexecSuccessCode: 0, onSuccessAction: 3, onSuccessStepId: 0, onFailAction: 2, onFailStepId: 0,
  server: '', databaseName: 'master', databaseUserName: '', retryAttempts: 0, retryInterval: 0, osRunPriority: 0, outputFileName: '', proxyId: 0 })
const agentStepLists = new Map()
function agentJobSteps(job) {
  flowRunsSetup()
  if (!agentStepLists.has(job.id)) agentStepLists.set(job.id, { start: 1, steps: Array.from({ length: job.steps }, (_, index) => agentStepContent(index + 1, ['Check integrity', 'Rebuild indexes', 'Update statistics'][index] ?? `Step ${index + 1}`)) })
  return agentStepLists.get(job.id).steps
}
/** A steps save (planAgentSteps' shape) as msdb runs it: deletes lower later ids, an insert raises them, then each step is written whole. */
function agentApplySteps(job, save) {
  const list = agentStepLists.get(job.id) ?? { start: 1, steps: [] }
  let steps = [...(agentStepLists.has(job.id) ? list.steps : agentJobSteps(job))]
  for (const id of save.deletes ?? []) steps = steps.filter(step => step.id !== id).map(step => step.id > id ? { ...step, id: step.id - 1 } : step)
  for (const item of save.temporary ?? []) steps = steps.map(step => step.id === item.id ? { ...step, name: item.name } : step)
  for (const item of save.adds ?? []) steps = [...steps.map(step => step.id >= item.id ? { ...step, id: step.id + 1 } : step), agentStepContent(item.id, item.name)]
  for (const write of save.writes ?? []) steps = steps.map(step => step.id === write.id ? { id: write.id, name: write.name, subsystem: write.subsystem, command: write.command, flags: write.flags,
    cmdexecSuccessCode: write.cmdexecSuccessCode, onSuccessAction: write.onSuccessAction, onSuccessStepId: write.onSuccessStepId, onFailAction: write.onFailAction, onFailStepId: write.onFailStepId,
    server: write.server, databaseName: write.databaseName, databaseUserName: write.databaseUserName, retryAttempts: write.retryAttempts, retryInterval: write.retryInterval,
    osRunPriority: write.osRunPriority, outputFileName: write.outputFileName, proxyId: write.proxyId } : step)
  steps.sort((a, b) => a.id - b.id)
  agentStepLists.set(job.id, { start: save.startStepId ?? list.start, steps })
  job.steps = steps.length
}
function agentJobDocument(params) {
  const base = { login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]', 'Database Maintenance'], operators: agentOperators, owners: ['sa', 'CONTOSO\\agent'], alertsEditable: true, mail: { checked: true, xps: true, profiles: 1, sysadmin: true, useDatabaseMail: true, agentProfile: 'Varia Mail' },
    subsystems: ['TSQL', 'CmdExec', 'PowerShell', 'SSIS'], databases: ['master', 'model', 'msdb', 'Sales', 'tempdb'], proxies: [{ id: 1, name: 'FileShareWriter', enabled: true, subsystems: ['CmdExec', 'PowerShell'], identity: 'CONTOSO\\svc-fswriter' }] }
  // jobIds parallel to jobs, as the backend lists them (Create several's Enable the created jobs finds each new job's id there).
  if (params.target.kind === 'agent') { const listed = [...agentJobs].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0); return { agentJobDocument: { ...base, steps: [], jobs: listed.map(job => job.name), jobIds: listed.map(job => job.id), now: '2026-11-22T14:30:00' }, elapsedMs: 1 } }
  const job = agentJobs.find(item => item.name === params.target.name)
  if (!job) return undefined
  const doc = agentJobDoc(job)
  const record = { jobId: job.id.toUpperCase(), name: job.name, enabled: job.enabled, description: doc.description, category: job.category, owner: doc.owner,
    emailLevel: doc.emailLevel, emailOperator: doc.emailOperator, pageLevel: doc.pageLevel, pageOperator: doc.pageOperator, netSendLevel: doc.netSendLevel, netSendOperator: doc.netSendOperator,
    eventLogLevel: doc.eventLogLevel, deleteLevel: doc.deleteLevel, created: job.created, modified: doc.modified, version: doc.version, startStepId: (agentJobSteps(job), agentStepLists.get(job.id).start), lastRun: job.lastRun.replace(' ', 'T'), lastOutcome: job.outcome }
  const schedules = agentSchedules.filter(schedule => agentScheduleLinks.some(link => link.scheduleId === schedule.id && link.jobId === job.id)).map(scheduleRecord)
  return { agentJobDocument: { ...base, job: record, steps: agentJobSteps(job), alerts: doc.alerts, schedules, now: '2026-11-22T14:30:00' }, elapsedMs: 1 }
}
// The proxy and Credential documents (AG-8b): one proxy as its credential's only user, and the documents' saves applied to them.
const proxySubsystems = [{ id: 3, name: 'CmdExec', label: 'Operating system (CmdExec)' }, { id: 11, name: 'SSIS', label: 'SQL Server Integration Services Package' }, { id: 12, name: 'PowerShell', label: 'PowerShell' }]
const fakeProxies = [{ id: 1, name: 'FileShareWriter', enabled: true, description: 'Writes extracts to the file share.', credential: 'FileShareWriterCred', subsystems: [3, 12], principals: [{ name: 'CONTOSO\\etl', kind: 'login' }] }]
const fakeCredentials = [{ id: 65536, name: 'FileShareWriterCred', identity: 'CONTOSO\\svc-fswriter', created: '2025-03-02T10:20:00', modified: '2026-11-08T16:02:11.123' }]
const proxyChoices = [{ name: 'CONTOSO\\etl', kind: 'login' }, { name: 'SQLAgentOperatorRole', kind: 'msdbRole' }, { name: 'securityadmin', kind: 'serverRole' }]
function agentProxyDocument(params) {
  const base = { platform: 'windows', subsystems: proxySubsystems.map(({ id, name }) => ({ id, name })), credentials: fakeCredentials.map(item => ({ name: item.name, identity: item.identity })), credentialsTruncated: false,
    canCreateCredential: true, principalChoices: proxyChoices }
  if (params.target.kind === 'agent') return { agentProxyDocument: base, elapsedMs: 1 }
  const proxy = fakeProxies.find(item => item.name === params.target.name)
  if (!proxy) return { elapsedMs: 1, error: { code: 'NOT_FOUND', message: `The proxy ${params.target.name} no longer exists.`, retryable: false } }
  const credential = fakeCredentials.find(item => item.name === proxy.credential)
  return { agentProxyDocument: { ...base, proxy: { ...proxy, ...credential ? { credentialIdentity: credential.identity } : {} }, references: [{ job: 'Nightly', stepId: 2, step: 'Copy extracts', subsystem: 'CmdExec' }], referencesTruncated: false }, elapsedMs: 1 }
}
function credentialDocument(params) {
  const base = { platform: 'box', providers: [] }
  if (params.target.kind === 'server') return { credentialDocument: base, elapsedMs: 1 }
  const credential = fakeCredentials.find(item => item.name === params.target.name)
  if (!credential) return { elapsedMs: 1, error: { code: 'NOT_FOUND', message: `The credential ${params.target.name} no longer exists.`, retryable: false } }
  const usedBy = fakeProxies.filter(proxy => proxy.credential === credential.name)
    .map(proxy => ({ proxy: proxy.name, subsystems: proxy.subsystems.map(id => proxySubsystems.find(item => item.id === id)?.name ?? String(id)), steps: [{ job: 'Nightly', stepId: 2, step: 'Copy extracts' }] }))
  return { credentialDocument: { ...base, credential, usedBy, usedByTruncated: false }, elapsedMs: 1 }
}
function agentProxySave(params) {
  const save = params.agentProxy, done = title => ({ status: 'done', title })
  if (save.newCredential) fakeCredentials.push({ id: 65536 + fakeCredentials.length, ...save.newCredential, created: '2026-11-22T10:00:00', modified: '2026-11-22T10:00:00.000' })
  let proxy = fakeProxies.find(item => item.name === params.target.name && item.id === params.proxyId)
  if (params.target.kind === 'agent') fakeProxies.push(proxy = { id: fakeProxies.length + 1, name: save.name, enabled: save.enabled ?? true, description: save.description ?? '', credential: '', subsystems: [], principals: [] })
  if (!proxy) return { steps: [], messages: [], elapsedMs: 1, error: { code: 'NOT_FOUND', message: 'This proxy is not the one that was read.', retryable: false } }
  Object.assign(proxy, { ...save.name !== undefined ? { name: save.name } : {}, ...save.enabled !== undefined ? { enabled: save.enabled } : {}, ...save.description !== undefined ? { description: save.description } : {} })
  if (save.newCredential || save.credential) proxy.credential = save.newCredential?.name ?? save.credential
  proxy.subsystems = [...proxy.subsystems.filter(id => !(save.revokeSubsystems ?? []).includes(id)), ...save.grantSubsystems ?? []].sort((a, b) => a - b)
  proxy.principals = [...proxy.principals.filter(item => !(save.revokePrincipals ?? []).includes(item.name)), ...save.grantPrincipals ?? []]
  const principals = save.grantPrincipals || save.revokePrincipals
  return { steps: [done(params.target.kind === 'agent' ? 'Create the proxy' : 'Save the proxy'), ...principals ? [done('Grant and revoke principals')] : []], messages: [], elapsedMs: 1 }
}
function credentialSave(params) {
  const save = params.credential
  if (params.target.kind === 'server') fakeCredentials.push({ id: 65536 + fakeCredentials.length, name: save.name, identity: save.identity, created: '2026-11-22T10:00:00', modified: '2026-11-22T10:00:00.000' })
  else {
    const credential = fakeCredentials.find(item => item.name === params.target.name)
    if (!credential || credential.modified !== save.modified) return { steps: [], messages: [], elapsedMs: 1, error: { code: 'STALE', message: 'Changed by someone else since it was opened. Reload to see the changes.', retryable: false } }
    Object.assign(credential, { identity: save.identity, modified: new Date().toISOString().slice(0, 23) })
  }
  return { steps: [{ status: 'done', title: params.target.kind === 'server' ? 'Create the credential' : 'Save the credential' }], messages: [], elapsedMs: 1 }
}
async function agentJobSave(params) {
  const refused = (code, message, field) => ({ steps: [], messages: [], elapsedMs: 1, error: { code, message, retryable: false, ...field ? { field } : {} } })
  const save = params.agentJob
  const stamp = () => new Date().toISOString().slice(0, 23)
  const fields = ['description', 'owner', 'emailLevel', 'emailOperator', 'pageLevel', 'pageOperator', 'netSendLevel', 'netSendOperator', 'eventLogLevel', 'deleteLevel']
  if (params.target.kind === 'agent') {
    if (agentJobs.some(job => job.name === save.name)) return refused('NAME_IN_USE', `A job named ${save.name} already exists.`, 'name')
    const n = agentJobs.length + 1
    const job = { id: `a1b2c3d4-0000-4000-8000-${String(n).padStart(12, '0')}`, name: save.name, enabled: save.enabled ?? true, created: `2026-11-20T10:00:${String(n).padStart(2, '0')}`, outcome: 5, lastRun: '2026-11-20 10:00:00', steps: 0, category: save.category ?? '[Uncategorized (Local)]' }
    agentJobs.push(job)
    const doc = agentJobDoc(job)
    for (const field of fields) if (save[field] !== undefined) doc[field] = save[field]
    Object.assign(doc, { alerts: [], version: 1, modified: stamp() })
    if (save.schedules) agentJobScheduleSave(job.id, save.schedules)
    if (save.steps) agentApplySteps(job, save.steps)
    return { steps: [{ status: 'done', title: 'Create the job' }], messages: [], elapsedMs: 1 }
  }
  const job = agentJobs.find(item => item.name === params.target.name)
  if (!job) return refused('NOT_FOUND', `The job ${params.target.name} no longer exists.`)
  if (params.agentIdentity?.jobId?.toLowerCase() !== job.id) return refused('NOT_FOUND', `The job ${job.name} was replaced since it was listed.`)
  const doc = agentJobDoc(job)
  // Another session's save: its description and version change before this one lands.
  if (await controlled('job-save-race', true)) Object.assign(doc, { description: 'Changed by someone else.', version: doc.version + 1, modified: stamp() })
  if (save.version !== doc.version || save.modified !== doc.modified) return refused('STALE', 'Someone changed this job after it was read. Nothing was saved.')
  if (save.name !== undefined) job.name = save.name.trim()
  if (save.enabled !== undefined) job.enabled = save.enabled
  if (save.category !== undefined) job.category = save.category
  for (const field of fields) if (save[field] !== undefined) doc[field] = save[field]
  if (save.schedules) { const refusal = agentJobScheduleSave(job.id, save.schedules); if (refusal) return refusal }
  if (save.removeAlerts) doc.alerts = doc.alerts.filter(alert => !save.removeAlerts.some(removed => removed.id === alert.id))
  if (save.steps) agentApplySteps(job, save.steps)
  Object.assign(doc, { version: doc.version + 1, modified: stamp() })
  return { steps: [{ status: 'done', title: 'Save the job' }], messages: [], elapsedMs: 1 }
}
// The shared schedules (AG-6c) of the same jobs: Nightly uses Nightly 02:30, nothing uses Quarter end. Each has the version and modified
// date its guard checks; the agentSchedules describe lists them, and the agentSchedule action and a job save's schedules change them.
const agentScheduleTiming = (patch = {}) => ({ freqType: 4, freqInterval: 1, freqSubdayType: 1, freqSubdayInterval: 0, freqRelativeInterval: 0, freqRecurrenceFactor: 0, activeStartDate: 20260101, activeEndDate: 99991231, activeStartTime: 23000, activeEndTime: 235959, ...patch })
const agentSchedules = [
  { id: 1, name: 'Nightly 02:30', enabled: true, owner: 'sa', version: 2, modified: '2026-11-01T02:00:00.000', ...agentScheduleTiming() },
  { id: 2, name: 'Quarter end', enabled: false, owner: 'sa', version: 1, modified: '2026-11-01T02:00:00.000', ...agentScheduleTiming({ freqType: 16, freqInterval: 31, freqRecurrenceFactor: 3, activeStartTime: 230000 }) }
]
const agentScheduleLinks = [{ scheduleId: 1, jobId: 'a1b2c3d4-0000-4000-8000-000000000001' }]
const scheduleRecord = schedule => ({ ...schedule, jobCount: agentScheduleLinks.filter(link => link.scheduleId === schedule.id).length })
const agentScheduleStamp = () => new Date().toISOString().slice(0, 23)
function agentSchedulesDescribe(params) {
  const jobs = agentJobs.map(job => ({ id: job.id.toUpperCase(), name: job.name, enabled: job.enabled, owner: agentJobDoc(job).owner, version: agentJobDoc(job).version }))
  if (params.schedule !== undefined) return { agentSchedules: { login: 'sa', sysadmin: true, platform: 'windows', now: '2026-11-22T14:30:00', schedules: [], scheduleJobs: jobs.filter(job => agentScheduleLinks.some(link => link.scheduleId === params.schedule && link.jobId === job.id.toLowerCase())) }, elapsedMs: 1 }
  return { agentSchedules: { login: 'sa', sysadmin: true, platform: 'windows', now: '2026-11-22T14:30:00', idleDefined: false, schedules: agentSchedules.map(scheduleRecord), jobs,
    links: agentScheduleLinks.map(link => ({ scheduleId: link.scheduleId, jobId: link.jobId.toUpperCase() })), durations: [{ jobId: agentJobs[0].id.toUpperCase(), seconds: 1080 }] }, elapsedMs: 1 }
}
function agentScheduleRefused(code, message, field) { return { steps: [], messages: [], elapsedMs: 1, error: { code, message, retryable: false, ...field ? { field } : {} } } }
const scheduleGuardFails = guard => { const schedule = agentSchedules.find(item => item.id === guard.id); return !schedule || schedule.version !== guard.version || schedule.modified !== guard.modified }
function agentScheduleSave(params) {
  const save = params.agentSchedule
  const linkJobs = (scheduleId, jobs = []) => {
    for (const change of jobs) {
      const jobId = change.jobId.toLowerCase()
      const at = agentScheduleLinks.findIndex(link => link.scheduleId === scheduleId && link.jobId === jobId)
      if (change.attach && at < 0) agentScheduleLinks.push({ scheduleId, jobId })
      if (!change.attach && at >= 0) agentScheduleLinks.splice(at, 1)
    }
  }
  if (save.op === 'create') {
    const id = Math.max(0, ...agentSchedules.map(item => item.id)) + 1
    agentSchedules.push({ id, name: save.name, enabled: save.enabled, owner: 'sa', version: 1, modified: agentScheduleStamp(), ...save.timing })
    linkJobs(id, save.jobs)
    return { steps: [{ status: 'done', title: 'Create the schedule' }], messages: [], elapsedMs: 1 }
  }
  if (scheduleGuardFails(save.schedule)) return agentScheduleRefused('STALE', 'Someone changed this schedule after it was read. Nothing was saved.')
  const schedule = agentSchedules.find(item => item.id === save.schedule.id)
  if (save.op === 'delete') {
    if (agentScheduleLinks.some(link => link.scheduleId === schedule.id)) return agentScheduleRefused('IN_USE', 'The schedule is used by a job.')
    agentSchedules.splice(agentSchedules.indexOf(schedule), 1)
    return { steps: [{ status: 'done', title: 'Delete the schedule' }], messages: [], elapsedMs: 1 }
  }
  if (save.op === 'enable' || save.op === 'disable') schedule.enabled = save.op === 'enable'
  else Object.assign(schedule, save.name !== undefined ? { name: save.name } : {}, save.enabled !== undefined ? { enabled: save.enabled } : {}, save.timing ?? {})
  linkJobs(schedule.id, save.jobs)
  // sp_attach_schedule and sp_detach_schedule leave sysschedules as it is: only a change to the schedule itself moves its guard.
  if (save.op !== 'update' || save.name !== undefined || save.enabled !== undefined || save.timing) Object.assign(schedule, { version: schedule.version + 1, modified: agentScheduleStamp() })
  return { steps: [{ status: 'done', title: 'Save the schedule' }], messages: [], elapsedMs: 1 }
}
/** A job save's schedules (detach, guarded update, guarded attach, add), as the backend runs them in the job's transaction. */
function agentJobScheduleSave(jobId, save) {
  for (const guard of [...save.update ?? [], ...save.attach ?? []]) if (scheduleGuardFails(guard)) return agentScheduleRefused('STALE', 'Someone changed a schedule after it was read. Nothing was saved.')
  for (const detach of save.detach ?? []) {
    const at = agentScheduleLinks.findIndex(link => link.scheduleId === detach.id && link.jobId === jobId)
    if (at >= 0) agentScheduleLinks.splice(at, 1)
    if (detach.deleteUnused && !agentScheduleLinks.some(link => link.scheduleId === detach.id)) agentSchedules.splice(agentSchedules.findIndex(item => item.id === detach.id), 1)
  }
  for (const update of save.update ?? []) {
    const schedule = agentSchedules.find(item => item.id === update.id)
    Object.assign(schedule, update.name !== undefined ? { name: update.name } : {}, update.enabled !== undefined ? { enabled: update.enabled } : {}, update.timing ?? {}, { version: schedule.version + 1, modified: agentScheduleStamp() })
  }
  for (const attach of save.attach ?? []) agentScheduleLinks.push({ scheduleId: attach.id, jobId })
  for (const add of save.add ?? []) {
    const id = Math.max(0, ...agentSchedules.map(item => item.id)) + 1
    agentSchedules.push({ id, name: add.name, enabled: add.enabled, owner: 'sa', version: 1, modified: agentScheduleStamp(), ...add.timing })
    agentScheduleLinks.push({ scheduleId: id, jobId })
  }
  return undefined
}
/** A job verb (AG-2's actions.execute on an agentJob) against the fake jobs: one result per job, JOB_STATE when there is nothing to do. */
// The Log File Viewer's history (agent.history) of the same jobs: Nightly's last run failed at its second step, an older one
// succeeded; Backup's run succeeded. Rows follow the catalogue's columns and are grouped as AgentHistoryReader groups them;
// Delete History empties the named jobs' history.
const historyColumns = table => liveProbes['agent.history.list'].tables[table].columns.map(spec => ({ name: spec.name, dataType: spec.dataType, wire: 'text', nullable: true, ...spec.role ? { role: spec.role } : {} }))
const agentHistory = [
  { job: agentJobs[0].id, instance: 12, outcome: 0, date: '2026-11-15 02:30:00', message: 'The job failed.  The Job was invoked by Schedule 1 (Nightly).  The last step to run was step 2 (Load).',
    steps: [{ instance: 10, id: 1, name: 'Truncate', outcome: 1, message: 'Executed as user: sa. The step succeeded.' }, { instance: 11, id: 2, name: 'Load', outcome: 0, message: "Executed as user: sa. Violation of PRIMARY KEY constraint. Package execution on IS Server failed. Execution ID: 48213, Execution Status:4. Cannot insert duplicate key in object 'dbo.FactSales'. The duplicate key value is (20261115, 48213). [SQLSTATE 23000] (Error 2627)  Data Flow Task: SSIS Error Code DTS_E_OLEDBERROR. An OLE DB error has occurred. Error code: 0x80004005. An OLE DB record is available. Source: \"Microsoft OLE DB Driver for SQL Server\" Hresult: 0x80004005 Description: \"The statement has been terminated.\" [SQLSTATE 01000] (Error 3621). The step failed." }] },
  { job: agentJobs[0].id, instance: 8, outcome: 1, date: '2026-11-14 02:30:00', message: 'The job succeeded.  The Job was invoked by Schedule 1 (Nightly).',
    steps: [{ instance: 6, id: 1, name: 'Truncate', outcome: 1, message: 'Executed as user: sa. The step succeeded.' }, { instance: 7, id: 2, name: 'Load', outcome: 1, message: 'Executed as user: sa. The step succeeded.' }] },
  { job: agentJobs[1].id, instance: 5, outcome: 1, date: '2026-11-15 01:00:00', message: 'The job succeeded.  The Job was invoked by User sa.',
    steps: [{ instance: 4, id: 1, name: 'Copy files', outcome: 1, message: 'Executed as user: sa. The step succeeded.' }] }
]
const historyOutcomeIds = { 0: 'failed', 1: 'succeeded', 2: 'retry', 3: 'canceled' }
const historyTones = { 0: 'error', 2: 'warning', 3: 'muted' }
// With the control file agent-history-retention, SQL Server Agent's history limits have deleted Backup's run, so Backup's and Purge's last
// runs (as sp_help_job reports them) are in no history row: the runs table lists them as AgentHistoryReader's removed last runs, inside
// the window counted back from this fixture's clock.
const retentionClock = '2026-11-15 10:00:00'
const retentionOn = () => !!controlDirectory && existsSync(join(controlDirectory, 'agent-history-retention'))
function historyRuns() {
  if (!comparingBackup()) return retentionOn() ? agentHistory.filter(run => run.job !== agentJobs[1].id) : agentHistory
  // One step is recorded before the outcome. The next sample can already include its successor.
  const next = existsSync(join(controlDirectory, 'agent-backup-next'))
  const job = agentJobs[1].id
  const first = { job, instance: 18, date: '2026-11-16 01:00:00', inProgress: !next, outcome: 1, message: next ? 'Backup complete.' : '',
    steps: [{ instance: 17, id: 1, name: 'Copy files', outcome: 1, message: 'Copied the original backup.' }] }
  if (!next) return [first, ...agentHistory]
  return [{ job, instance: 20, date: '2026-11-16 01:01:00', inProgress: true, message: '',
    steps: [{ instance: 19, id: 1, name: 'Copy files', outcome: 1, message: 'Copied the next backup.' }] }, first, ...agentHistory]
}
const removedMessage = "History deleted: SQL Server Agent's history limits or a history purge removed this run from msdb. Its start and outcome are what Agent keeps as the job's last run."
function removedRuns(args, named, text) {
  if (!retentionOn() || args.usual || args.step !== undefined) return []
  const since = args.days === undefined ? undefined : new Date(Date.parse(retentionClock.replace(' ', 'T') + 'Z') - args.days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ')
  return agentJobs.filter(job => job.lastRun && named({ job: job.id }) && (since === undefined || job.lastRun >= since)
    && !historyRuns().some(run => run.job === job.id && !run.inProgress && run.date === job.lastRun)
    && (!args.outcome || historyOutcomeIds[job.outcome] === args.outcome) && (!text || job.name.toLowerCase().includes(text) || 'history deleted'.includes(text)))
}
function agentHistorySample(live, probe) {
  flowRunsSetup()
  const agentHistory = historyRuns()
  const args = live.args ?? {}
  const checked = args.jobs?.map(id => id.toLowerCase())
  const named = run => checked === undefined || checked.includes(run.job)
  const text = args.text?.toLowerCase()
  // An in-progress run is listed once a step row is written, keyed by its first step row as AgentHistoryRun.Key keys it.
  const runKey = run => run.inProgress ? Math.min(...run.steps.map(step => step.instance)) : run.instance
  const kept = agentHistory.filter(run => named(run) && (!run.inProgress || run.steps.length) && (!args.outcome || historyOutcomeIds[run.outcome] === args.outcome)
    && (!text || [agentJobs.find(job => job.id === run.job)?.name ?? '', run.message, ...run.steps.flatMap(step => [step.name, step.message])].some(value => value.toLowerCase().includes(text)))
    && (args.step === undefined || args.step === 0 || run.steps.some(step => step.id === args.step)))
    // Newest first, as AgentHistoryReader orders them.
    .sort((a, b) => b.date.localeCompare(a.date) || b.instance - a.instance)
  const jobName = id => agentJobs.find(job => job.id === id)?.name ?? id
  const key = run => `${run.job}:${runKey(run)}`
  const removed = args.fixed ? [] : removedRuns(args, named, text)
  const matches = args.run ? agentHistory.filter(run => run.job === args.run.job.toLowerCase() && named(run) && (!run.inProgress || run.steps.length)
    && (runKey(run) === args.run.instance || (args.fixed && !run.inProgress && run.steps.some(step => step.instance === args.run.instance)))) : []
  const selected = args.fixed && matches.length !== 1 ? undefined : matches[0]
  const clip = text => text.length > agentLimits.gridMessageChars ? `${text.slice(0, agentLimits.gridMessageChars - 1)}…` : text
  const runRows = [
    ...kept.filter(run => !args.fixed || selected === run).map(run => ({ date: run.date, row: [run.date, jobName(run.job), run.inProgress ? 'In progress' : agentOutcomes[run.outcome], run.inProgress ? null : run.duration ?? '00:00:02', String(run.steps.length), clip(run.message), key(run), run.job.toUpperCase(), run.inProgress ? 'running' : historyTones[run.outcome] ?? null] })),
    ...removed.map(job => ({ date: job.lastRun, row: [job.lastRun, job.name, `${agentOutcomes[job.outcome] ?? 'Unknown'} · history deleted`, '', '', removedMessage, `${job.id}:0`, job.id.toUpperCase(), null] }))
  ].sort((a, b) => b.date.localeCompare(a.date))
  const runs = storeResult({ columns: historyColumns(0), rows: runRows.map(item => item.row) }, 0)
  const stepRow = (step, run) => [String(step.id), step.name, step.outcome === 2 ? 'Retry' : agentOutcomes[step.outcome], step.started ?? run.date, step.seconds !== undefined ? flowDuration(step.seconds) : '00:00:01', '0', '0', String(step.retries ?? 0), clip(step.message), String(step.instance), run.job.toUpperCase(), key(run), historyTones[step.outcome] ?? null]
  const outcomeRow = run => run.inProgress ? [] : [stepRow({ id: 0, name: '(Job outcome)', outcome: run.outcome, message: run.message, instance: run.instance, ...run.seconds !== undefined ? { seconds: run.seconds } : {} }, run)]
  const steps = storeResult({ columns: historyColumns(1), rows: selected ? [...outcomeRow(selected), ...selected.steps.map(step => stepRow(step, selected))] : [] }, 0)
  const jobs = storeResult({ columns: historyColumns(2), rows: [...agentJobs].sort((a, b) => a.name.localeCompare(b.name)).map(job => [job.id.toUpperCase(), job.name, 'sa', agentRunning(job) ? 'Yes' : 'No', job.enabled ? 'Yes' : 'No']) }, 0)
  // The job document's History (AG-6d) asks for one job's usual durations: every run here takes 2 s and each step 1 s.
  // A flow-runs step that has its own seconds usually takes those.
  const succeeded = args.usual ? agentHistory.filter(run => named(run) && run.outcome === 1 && !run.inProgress) : []
  const usualSteps = [...new Set(succeeded.flatMap(run => run.steps.map(step => step.id)))].sort((a, b) => a - b)
  const usualOf = id => succeeded.flatMap(run => run.steps).find(step => step.id === id && step.seconds !== undefined)?.seconds ?? 1
  const usualJob = succeeded[0]?.seconds ?? 2
  const usual = storeResult({ columns: historyColumns(3), rows: succeeded.length ? [['0', String(usualJob), String(succeeded.length)], ...usualSteps.map(id => [String(id), String(usualOf(id)), String(succeeded.length)])] : [] }, 0)
  // Each table keeps its last two revisions and retires its own older ones, as the backend does.
  live.revisions.push(runs.resultId, steps.resultId, jobs.resultId, usual.resultId)
  live.historyRevisions ??= [[], [], [], []]
  const retiredOf = [runs, steps, jobs, usual].map((result, table) => {
    const list = live.historyRevisions[table]
    list.push(result.resultId)
    const gone = list.length > 2 ? list.splice(0, list.length - 2) : []
    for (const resultId of gone) { stored.delete(resultId); live.revisions.splice(live.revisions.indexOf(resultId), 1) }
    return gone
  })
  const n = probe.samples, track = probe.tracks.get(0)
  const tracked = track && { seq: track.seq, rows: track.keys.map(wanted => runRows.findIndex(item => item.row[6] === wanted.toLowerCase())) }
  return {
    status: [{ id: 'historyMaxRows', value: 1000 }, { id: 'historyMaxRowsPerJob', value: 100 }, ...removed.length ? [{ id: 'historyRemovedRuns', value: removed.length }] : []],
    tables: [runs, steps, jobs, usual].map((result, table) => ({ table, descriptor: describe(result), revision: n, ...(retiredOf[table].length ? { retired: retiredOf[table] } : {}), ...(table === 0 && tracked ? { tracked } : {}) }))
  }
}
// Steps › Flow's run overlays (scripts/agent-flow-run-smoke.mjs): while the control file agent-flow-runs exists, Nightly has four steps
// whose actions branch (1 ✓ next ✗ quit failure; 2 ✓ next ✗ go to 1; 3 ✓ quit success ✗ go to 4; 4 quits reporting failure), its newest
// run failed after a loop (1 retried then ✓, 2 ✗, 1 ✓, 2 ✓, 3 ✗, 4 ✓) and an older one succeeded. Start Job runs flowScript.
// A document sample advances only after the test observes the current pass. The fixture's clock is 4 s into each step.
// History lists the run In progress with the rows of its finished steps, and the run lands as Succeeded when the last step ends.
const flowRunsOn = () => !!controlDirectory && existsSync(join(controlDirectory, 'agent-flow-runs'))
let flowRunsReady = false
const flowStepNames = ['Check integrity', 'Rebuild indexes', 'Update statistics', 'Notify operators']
const flowScript = [[1, 1, 13], [2, 0, 9], [1, 1, 12], [2, 1, 31], [3, 1, 6]]
const flowDuration = seconds => [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(part => String(part).padStart(2, '0')).join(':')
const flowClock = seconds => new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' ')
const flowSeconds = text => Date.parse(text.replace(' ', 'T') + 'Z') / 1000
let flowInstance = 100
function flowRunsSetup() {
  if (flowRunsReady || !flowRunsOn()) return
  flowRunsReady = true
  const nightly = agentJobs[0]
  const action = (onSuccessAction, onSuccessStepId, onFailAction, onFailStepId) => ({ onSuccessAction, onSuccessStepId, onFailAction, onFailStepId })
  const actions = [action(3, 0, 2, 0), action(3, 0, 4, 1), action(1, 0, 4, 4), action(2, 0, 2, 0)]
  agentStepLists.set(nightly.id, { start: 1, steps: flowStepNames.map((name, at) => ({ ...agentStepContent(at + 1, name), ...actions[at], ...at === 0 ? { retryAttempts: 2, retryInterval: 1 } : {} })) })
  nightly.steps = flowStepNames.length
  const run = (instance, outcome, date, rows, message) => {
    let at = flowSeconds(date)
    const steps = rows.map(([id, stepOutcome, seconds, retries = 0], index) => {
      const started = flowClock(at)
      at += seconds
      return { instance: instance - rows.length + index, id, name: flowStepNames[id - 1], outcome: stepOutcome, started, seconds, retries,
        message: stepOutcome === 0 ? `Executed as user: sa. ${flowStepNames[id - 1]} failed: Lock request time out period exceeded. [SQLSTATE 42000] (Error 1222). The step failed.` : stepOutcome === 2 ? 'Executed as user: sa. Deadlock victim. The step will be retried.' : 'Executed as user: sa. The step succeeded.' }
    })
    return { job: nightly.id, instance, outcome, date, duration: flowDuration(at - flowSeconds(date)), seconds: at - flowSeconds(date), message, steps }
  }
  for (let at = agentHistory.length - 1; at >= 0; at--) if (agentHistory[at].job === nightly.id) agentHistory.splice(at, 1)
  agentHistory.unshift(
    run(60, 0, '2026-11-15 02:30:00', [[1, 2, 4], [1, 1, 11, 1], [2, 0, 20], [1, 1, 12], [2, 1, 33], [3, 0, 3], [4, 1, 1]],
      'The job failed.  The Job was invoked by Schedule 1 (Nightly).  The last step to run was step 4 (Notify operators).'),
    run(40, 1, '2026-11-14 02:30:00', [[1, 1, 12], [2, 1, 30], [3, 1, 6]], 'The job succeeded.  The Job was invoked by Schedule 1 (Nightly).  The last step to run was step 3 (Update statistics).')
  )
  Object.assign(nightly, { outcome: 0, lastRun: '2026-11-15 02:30:00' })
}
function flowStart(job, run) {
  const instance = flowInstance += 20
  const begun = flowSeconds(run.started)
  run.flow = { at: 0, stepStart: begun, now: begun + 4 }
  run.history = { job: job.id, instance, outcome: 1, date: run.started, inProgress: true, message: 'The job is running.  The Job was invoked by User sa.', steps: [] }
  agentHistory.unshift(run.history)
}
function flowAdvance(id, run) {
  if (!run.stopped && !existsSync(join(controlDirectory, `agent-flow-complete-${run.flow.at}`))) return
  const flow = run.flow, [stepId, outcome, seconds] = flowScript[flow.at]
  run.history.steps.push({ instance: run.history.instance - 19 + run.history.steps.length, id: stepId, name: flowStepNames[stepId - 1], outcome, started: flowClock(flow.stepStart), seconds,
    message: outcome === 0 ? `Executed as user: sa. ${flowStepNames[stepId - 1]} failed: Lock request time out period exceeded. The step failed.` : 'Executed as user: sa. The step succeeded.' })
  flow.stepStart += seconds
  flow.at++
  flow.now = flow.stepStart + 4
  if (run.stopped || flow.at >= flowScript.length) {
    const total = flow.stepStart - flowSeconds(run.started)
    Object.assign(run.history, { inProgress: false, outcome: run.stopped ? 3 : 1, duration: flowDuration(total), seconds: total,
      message: run.stopped ? 'The job was stopped prior to completion by User sa.' : `The job succeeded.  The Job was invoked by User sa.  The last step to run was step 3 (Update statistics).` })
    Object.assign(agentJobs.find(job => job.id === id), { outcome: run.stopped ? 3 : 1, lastRun: run.started })
    agentRuns.delete(id)
  }
}
function agentHistoryMessage(params) {
  const run = agentHistory.find(item => item.job === params.jobId.toLowerCase() && (item.instance === params.instanceId || item.steps.some(step => step.instance === params.instanceId)))
  if (!run) return { elapsedMs: 1, error: { code: 'NOT_FOUND', message: 'This history row no longer exists.', retryable: false } }
  return { message: run.instance === params.instanceId ? run.message : run.steps.find(step => step.instance === params.instanceId).message, elapsedMs: 1 }
}
function agentDeleteHistory(params) {
  const jobs = params.agentHistory.jobs.map(id => id.toLowerCase())
  const before = agentHistory.length
  for (let at = agentHistory.length - 1; at >= 0; at--) if (jobs.includes(agentHistory[at].job)) agentHistory.splice(at, 1)
  return { steps: [{ status: 'done', title: 'Delete job history', detail: `${jobs.length} ${jobs.length === 1 ? 'job' : 'jobs'}` }], messages: [`${before - agentHistory.length} history runs purged.`], elapsedMs: 1 }
}

// SQL Server Agent's overview (AG-15) of the fake server's jobs, read as sysadmin on Windows: the server's clock sits on the day
// Nightly failed, Purge's owner is a disabled login, Backup notifies no one, no alert exists and one schedule is unused.
const overviewColumns = table => liveProbes['agent.overview.read'].tables[table].columns.map(spec => ({ name: spec.name, dataType: spec.dataType, wire: 'text', nullable: true, ...spec.role ? { role: spec.role } : {} }))
function agentOverviewSample(live, probe) {
  const stamp = text => text.replace(' ', 'T')
  const jobs = storeResult({ columns: overviewColumns(0), rows: agentJobs.map(job => [job.id.toUpperCase(), job.name, job.enabled ? '1' : '0', agentJobDoc(job).owner, job.category, String(job.outcome), stamp(job.lastRun),
    agentRunning(job) ? '1' : '4', job.name === 'Backup' ? '0' : '2', '0', '0', '1', job.name === 'Purge' ? '1' : '0', '20', '10', '2026-10-01T00:00:00', job.created]) }, 0)
  const alerts = storeResult({ columns: overviewColumns(1), rows: [] }, 0)
  const schedules = storeResult({ columns: overviewColumns(2), rows: [['1', 'Nightly 02:30', '1', '2'], ['9', 'Quarter end', '1', '0']] }, 0)
  const reads = storeResult({ columns: overviewColumns(3), rows: ['facts', 'state', 'clock', 'jobs', 'properties', 'alerts', 'profiles', 'owners', 'history', 'schedules', 'mail', 'service'].map(read => [read, 'ok', null, '0']) }, 0)
  const tables = [jobs, alerts, schedules, reads]
  // Two revisions kept per table, the older retired, as the other Agent sources keep theirs.
  live.overviewRevisions ??= tables.map(() => [])
  const retired = tables.map((table, index) => {
    const kept = live.overviewRevisions[index]
    kept.push(table.resultId)
    live.revisions.push(table.resultId)
    const old = kept.length > 2 ? [kept.shift()] : []
    for (const resultId of old) { stored.delete(resultId); live.revisions.splice(live.revisions.indexOf(resultId), 1) }
    return old
  })
  const status = [['platform', 'windows'], ['productVersion', '17.0.1000.7'], ['isSysadmin', 1], ['mailXps', 1], ['agentXps', 1], ['serviceState', 4], ['startupType', 2], ['serverNow', '2026-11-15T12:00:00'],
    ['historyMaxRows', 1000], ['historyMaxRowsPerJob', 100], ['mailProfiles', 1], ['useDatabaseMail', 1], ['agentProfile', 'AgentMail'], ['agentProfileFound', 1], ['serviceAccount', 'NT SERVICE\\SQLSERVERAGENT']]
  return { status: status.map(([id, value]) => ({ id, value })), tables: tables.map((table, index) => ({ table: index, descriptor: describe(table), revision: probe.samples, ...retired[index].length ? { retired: retired[index] } : {} })) }
}

// The SQL Server Agent error logs (AG-5b): Current and one archive, newest row first as AgentErrorLogReader merges them; Recycle
// starts a new Current and the old one becomes Archive #1.
const errorLogColumns = () => liveProbes['agent.errorLog.read'].tables[0].columns.map(spec => ({ name: spec.name, dataType: spec.dataType, wire: 'text', nullable: true, ...spec.role ? { role: spec.role } : {} }))
const agentErrorLogs = [
  { date: '2026-11-22T14:31:00', rows: [
    { date: '2026-11-22 14:31:00', level: 3, message: 'SQLServerAgent starting under Windows NT service control' },
    { date: '2026-11-22 14:31:05', level: 2, message: 'SQLServerAgent is running as a non-sysadmin account' },
    { date: '2026-11-22 14:40:12', level: 1, message: 'Step 2 of job Nightly failed: Violation of PRIMARY KEY constraint.' }] },
  { date: '2026-11-13T07:48:00', rows: [{ date: '2026-11-13 07:48:00', level: 3, message: 'SQLServerAgent terminated (normally)' }] }
]
const errorLogLevels = { 1: ['Error', 'error'], 2: ['Warning', 'warning'], 3: ['Information', null] }
function agentErrorLogSample(live, probe) {
  const args = live.args ?? {}
  const text = args.text?.toLowerCase()
  const rows = (args.logs ?? []).filter(archive => archive < agentErrorLogs.length).flatMap(archive => agentErrorLogs[archive].rows.map((row, place) => ({ ...row, archive, place })))
    .filter(row => !text || row.message.toLowerCase().includes(text))
    .sort((a, b) => b.date.localeCompare(a.date) || a.archive - b.archive)
  const entries = storeResult({ columns: errorLogColumns(), rows: rows.map(row => [row.date, row.archive === 0 ? 'Current' : `Archive #${row.archive}`, errorLogLevels[row.level][0], row.message, `${row.archive}:${row.place}`, String(row.archive), errorLogLevels[row.level][1]]) }, 0)
  live.revisions.push(entries.resultId)
  live.errorLogRevisions ??= []
  live.errorLogRevisions.push(entries.resultId)
  const retired = live.errorLogRevisions.length > 2 ? live.errorLogRevisions.splice(0, live.errorLogRevisions.length - 2) : []
  for (const resultId of retired) { stored.delete(resultId); live.revisions.splice(live.revisions.indexOf(resultId), 1) }
  return { tables: [{ table: 0, descriptor: describe(entries), revision: probe.samples, ...retired.length ? { retired } : {} }] }
}
function agentRecycleErrorLog() {
  agentErrorLogs.unshift({ date: '2026-11-22T15:00:00', rows: [{ date: '2026-11-22 15:00:00', level: 2, message: '[412] Errorlog has been reinitialized.  See previous log for older entries.' }] })
  agentErrorLogs.splice(10)
  return { steps: [{ status: 'done', title: 'Recycle the SQL Server Agent error log' }], messages: [], elapsedMs: 1 }
}

// SQL Server error logs (QOL-15): Current and one archive, ProcessInfo instead of numeric ErrorLevel.
const serverErrorLogColumns = () => liveProbes['server.errorLog.read'].tables[0].columns.map(spec => ({ name: spec.name, dataType: spec.dataType, wire: 'text', nullable: true, ...spec.role ? { role: spec.role } : {} }))
const serverErrorLogs = [
  { date: '2026-11-22T14:35:00', rows: [
    { date: '2026-11-22 14:35:00', processInfo: 'Server', message: 'SQL Server is now ready for client connections.', tone: null },
    { date: '2026-11-22 14:36:10', processInfo: 'Logon', message: 'Error: 18456, Severity: 14, State: 8. Login failed for user.', tone: 'error' }] },
  { date: '2026-11-10T08:00:00', rows: [{ date: '2026-11-10 08:00:00', processInfo: 'Server', message: 'SQL Server is terminating because of a system shutdown.', tone: null }] }
]
function serverErrorLogSample(live, probe) {
  const args = live.args ?? {}
  const text = args.text?.toLowerCase()
  const rows = (args.logs ?? []).filter(archive => archive < serverErrorLogs.length).flatMap(archive => serverErrorLogs[archive].rows.map((row, place) => ({ ...row, archive, place })))
    .filter(row => !text || row.message.toLowerCase().includes(text))
    .sort((a, b) => b.date.localeCompare(a.date) || a.archive - b.archive)
  const entries = storeResult({ columns: serverErrorLogColumns(), rows: rows.map(row => [row.date, row.archive === 0 ? 'Current' : `Archive #${row.archive}`, row.processInfo, row.message, `${row.archive}:${row.place}`, String(row.archive), row.tone]) }, 0)
  live.revisions.push(entries.resultId)
  live.serverErrorLogRevisions ??= []
  live.serverErrorLogRevisions.push(entries.resultId)
  const retired = live.serverErrorLogRevisions.length > 2 ? live.serverErrorLogRevisions.splice(0, live.serverErrorLogRevisions.length - 2) : []
  for (const resultId of retired) { stored.delete(resultId); live.revisions.splice(live.revisions.indexOf(resultId), 1) }
  return { tables: [{ table: 0, descriptor: describe(entries), revision: probe.samples, ...retired.length ? { retired } : {} }] }
}
function serverRecycleErrorLog() {
  serverErrorLogs.unshift({ date: '2026-11-22T15:05:00', rows: [{ date: '2026-11-22 15:05:00', processInfo: 'Server', message: 'Attempting to cycle error log. This is an informational message only; no user action is required.', tone: null }] })
  serverErrorLogs.splice(10)
  return { steps: [{ status: 'done', title: 'Recycle the SQL Server error log' }], messages: [], elapsedMs: 1 }
}

function agentJobVerb(params) {
  const job = agentJobs.find(item => item.name === params.target.name)
  const refused = (code, message) => ({ steps: [], messages: [], elapsedMs: 1, error: { code, message, retryable: false } })
  if (!job) return refused('NOT_FOUND', `The job ${params.target.name} no longer exists.`)
  if (params.agentIdentity?.jobId?.toLowerCase() !== job.id) return refused('NOT_FOUND', `The job ${job.name} was replaced since it was listed.`)
  if (params.action === 'startJob') {
    if (agentRunning(job)) return refused('JOB_STATE', `${job.name} is already running.`)
    agentRuns.set(job.id, { samples: 0, started: new Date().toISOString().slice(0, 19).replace('T', ' ') })
    if (flowRunsOn() && job.id === agentJobs[0].id) flowStart(job, agentRuns.get(job.id))
  }
  if (params.action === 'stopJob') {
    // While Agent's session for Nightly shows, Nightly runs, whichever probe sampled first.
    if (job.id === agentJobs[0].id) holdAgentSessionRun()
    const run = agentRuns.get(job.id)
    if (!run) return refused('JOB_STATE', `${job.name} is not running.`)
    Object.assign(run, { stopped: true, samples: 2 })
  }
  if (params.action === 'enable' || params.action === 'disable') job.enabled = params.action === 'enable'
  // Job Activity Monitor's Change owner (AG-3b): msdb's 14262 for a login it does not know.
  if (params.action === 'changeJobOwner') {
    if (params.jobOwner === 'Nobody') return refused('NOT_FOUND', `The specified @owner_login_name ('${params.jobOwner}') does not exist.`)
    agentJobDoc(job).owner = params.jobOwner
  }
  // Change category: msdb's 14262 for a category it does not know.
  if (params.action === 'changeJobCategory') {
    if (!agentJobCategoryNames().includes(params.jobCategory)) return refused('NOT_FOUND', `The specified @category_name ('${params.jobCategory}') does not exist.`)
    job.category = params.jobCategory
  }
  return { steps: [{ status: 'done', title: { startJob: 'Start the job', stopJob: 'Stop the job', enable: 'Enable the job', disable: 'Disable the job', changeJobOwner: "Change the job's owner", changeJobCategory: "Change the job's category" }[params.action] ?? 'Done' }], messages: [], elapsedMs: 1 }
}

// The SSIS Catalog's objects in the explorer fixture, as ssis.describe reads them: the catalog, the folder Finance, its project Loads (the
// entry point Daily.dtsx and Child.dtsx) and its environment Test. Times keep the catalog's own offset (+02:00), and a
// sensitive parameter or variable has no value, as the backend never reads one. ssis/missing makes every object
// NOT_FOUND, as when it was deleted elsewhere, and ssis/fail fails every read with a retryable TIMEOUT; ssis/many fills the
// project's three lists to the 2,048 rows one read returns, with long descriptions, as a truncated answer; hold/ssis.describe
// holds a read until the file goes or a CANCEL frame ends it (logged to cancels.jsonl).
const ssisTime = '2026-10-21T14:05:06.1234567+02:00'
const ssisParameter = (name, fields = {}) => ({ name, dataType: 'String', required: false, sensitive: false, valueType: 'V', valueSet: false, ...fields })
/** The project's environment references, which Add Reference and Remove Reference (ssis.execute) change for the process's life. */
const ssisReferences = [{ id: 7, type: 'R', environment: 'Test', validationStatus: 'N' }]
const ssisModels = {
  catalog: target => ({
    view: 'catalog', name: target.name, folders: 1, truncated: false, properties: [{ name: 'SCHEMA_VERSION', value: '8' }, { name: 'RETENTION_WINDOW', value: '365' }],
    profile: {
      band: 160, cloud: false, hostPlatform: 'Windows', auth: 'integrated', rcsi: false, roles: { sysadmin: true, admin: true, ssisAdmin: false, ssisLogreader: false },
      features: { customizedLoggingLevels: true, scaleOut: true, eventMessageGuid: true, executedCount: true, operationLogSize: true, checkSchemaVersion: true }
    }
  }),
  packageExecute: target => ({
    view: 'packageExecute', id: 42, folder: target.ssisFolder, project: target.ssisProject, name: target.name,
    entryPoint: true, auth: 'integrated', cloud: false, scaleOutSupported: false,
    projectParameters: [], packageParameters: [], references: [], environmentVariables: [], customizedLoggingLevels: [], truncated: false
  }),
  folder: target => ({ view: 'folder', id: 1, name: target.name, description: 'Nightly finance loads', createdBy: 'CONTOSO\\etl', created: ssisTime, projects: 1, environments: 1 }),
  project: target => ({
    view: 'project', id: 3, folder: target.ssisFolder, name: target.name, description: 'Loads the ledger', formatVersion: 1, deployedBy: 'CONTOSO\\etl', deployed: ssisTime, created: ssisTime,
    versionLsn: 42, validationStatus: 'N', packages: [{ name: 'Daily.dtsx', entryPoint: true, version: '1.0.7' }, { name: 'Child.dtsx', entryPoint: false, version: '1.0.2', description: 'Called by Daily' }],
    parameters: [ssisParameter('Server', { required: true, designDefault: 'localhost', value: 'sql01', valueSet: true }), ssisParameter('Password', { sensitive: true, valueSet: true }),
      ssisParameter('Port', { dataType: 'Int32', valueType: 'R', valueSet: true, variable: 'Port' })],
    references: ssisReferences.map(reference => ({ ...reference })),
    environments: [{ folder: target.ssisFolder, name: 'Test', variables: 2 }, { folder: 'Shared', name: 'Prod', variables: 1 }],
    bindings: [{ parameter: 'Port', variable: 'Port' }], bindingVariables: [{ folder: target.ssisFolder, environment: 'Test', variable: 'Port' }], truncated: false
  }),
  package: target => ({
    view: 'package', id: 11, folder: target.ssisFolder, project: target.ssisProject, name: target.name, formatVersion: 8, version: '1.0.7', versionComments: 'Adds the ledger step',
    entryPoint: target.name !== 'Child.dtsx', validationStatus: 'N', parameters: [ssisParameter('Rows', { dataType: 'Int64', designDefault: '9000000000' })], truncated: false
  }),
  // Every package across the catalog (the Agent SSIS step's picker): the explorer's Finance › Loads and a few more folders to search.
  packages: () => ({
    view: 'packages', truncated: false,
    packages: [
      ['Finance', 'ETL', 'Helpers_Lookup.dtsx', false], ['Finance', 'ETL', 'LoadStaging.dtsx'], ['Finance', 'ETL', 'LoadStagingHR.dtsx'], ['Finance', 'ETL', 'LoadStagingSales.dtsx'],
      ['Finance', 'Loads', 'Child.dtsx', false], ['Finance', 'Loads', 'Daily.dtsx'], ['Finance', 'Reporting', 'ExportMonthEnd.dtsx'], ['Finance', 'Reporting', 'RefreshCubes.dtsx'],
      ['HR', 'Payroll', 'ExportPayrollFile.dtsx'], ['HR', 'Payroll', 'LoadStagingPayroll.dtsx'],
      ['Operations', 'Logistics', 'ReconcileCarrierInvoicesAgainstWarehouseShipmentManifestsEveryNight.dtsx'], ['Operations', 'Logistics', 'SalesShipments.dtsx'],
      ['Sales', 'CRMSync', 'PullAccounts.dtsx'], ['Sales', 'CRMSync', 'PushLeads.dtsx'], ['Sales', 'Forecast', 'LoadTargets.dtsx']
    ].map(([folder, project, name, entryPoint = true]) => ({ folder, project, name, entryPoint }))
  }),
  environment: target => ({
    view: 'environment', id: 5, folder: target.ssisFolder, name: target.name, description: 'Test servers', createdBy: 'CONTOSO\\etl', created: ssisTime,
    variables: [{ name: 'Port', type: 'Int32', sensitive: false, value: '1433' }, { name: 'Secret', type: 'String', sensitive: true, description: 'Never read' }], truncated: false
  })
}
/** The project at the cap of every list (ssisLimits.rows), each row with a 200-character description or value. */
const ssisMany = (model, rows = 2048) => ({
  ...model, truncated: true,
  packages: Array.from({ length: rows }, (_, index) => ({ name: `Package ${index + 1}.dtsx`, entryPoint: index % 7 === 0, version: `1.0.${index}`, description: `Package ${index + 1} `.padEnd(200, 'x') })),
  parameters: Array.from({ length: rows }, (_, index) => ssisParameter(`Parameter ${index + 1}`, { valueSet: true, ...index % 5 === 0 ? { sensitive: true } : { value: `Value ${index + 1} `.padEnd(200, 'v') } })),
  references: Array.from({ length: rows }, (_, index) => ({ id: index + 1, type: index % 2 ? 'A' : 'R', ...index % 2 ? { folder: 'Shared' } : {}, environment: `Environment ${index + 1}`, validationStatus: 'N' }))
})
/** The packages view at its cap (ssisLimits.packageIndexRows): 5,000 packages over 50 folders of 10 projects, as a truncated answer. */
const ssisManyPackages = (rows = 5000) => ({
  view: 'packages', truncated: true,
  packages: Array.from({ length: rows }, (_, index) => ({ folder: `Folder ${String(Math.floor(index / 100) + 1).padStart(2, '0')}`, project: `Project ${Math.floor(index / 10) % 10 + 1}`, name: `Package ${index + 1}.dtsx`, entryPoint: index % 7 !== 0 }))
})
async function ssisDescribe(id, { view, target }) {
  while (await controlled(join('hold', 'ssis.describe'))) {
    if (cancelled.delete(id)) {
      if (controlDirectory) appendFileSync(join(controlDirectory, 'cancels.jsonl'), JSON.stringify({ method: 'ssis.describe' }) + '\n')
      return fail(id, 'CANCELLED', 'The operation was canceled.')
    }
    await sleep(25)
  }
  if (await controlled(join('ssis', 'fail'))) return respond(id, { elapsedMs: 1, error: { code: 'TIMEOUT', message: 'The SSIS Catalog did not answer in time.', retryable: true } })
  if (await controlled(join('ssis', 'missing'))) return respond(id, { elapsedMs: 1, error: { code: 'NOT_FOUND', message: `The ${view} ${target.name} no longer exists in the SSIS Catalog.`, retryable: false } })
  const model = ssisModels[view](target)
  if (view === 'environment' && await controlled(join('ssis', 'variables'))) {
    for (let i = 1; i <= 40; i++) model.variables.push({
      name: `Variable_${String(i).padStart(2, '0')}`, type: 'String', sensitive: false, value: `file_${i}.csv`, description: `Input file ${i}`
    })
  }
  if (view === 'packageExecute' && await controlled(join('ssis', 'required'))) model.packageParameters = ['Region', 'Ledger'].map(name => ssisParameter(name, { required: true }))
  const many = (view === 'project' || view === 'packages') && await controlled(join('ssis', 'many'))
  return respond(id, { model: !many ? model : view === 'project' ? ssisMany(model) : ssisManyPackages(), ...view === 'packages' ? {} : { revision: 'a'.repeat(64) }, elapsedMs: 1 })
}

/** ssis.execution: one failed execution's run page (its overview, messages newest first filtered by the requested message types and
 * task, its tasks, the parameters used, the package's recent runs and the next one); the ssis/missing control answers NOT_FOUND as
 * a purged execution does. ssis.packageRuns: Daily.dtsx's runs, newest first; another package has none. */
const ssisExecutionMessages = [
  { id: 6, time: '2026-11-15T02:31:04.250Z', type: 120, sourceType: 40, source: 'Load facts', package: 'Daily.dtsx', event: 'OnError', path: '\\Load\\Load facts', code: -1071636471, message: 'Violation of PRIMARY KEY constraint \'PK_Fact\'. Cannot insert duplicate key.' },
  { id: 5, time: '2026-11-15T02:31:04.100Z', type: 130, sourceType: 40, source: 'Load facts', package: 'Daily.dtsx', event: 'OnTaskFailed', path: '\\Load\\Load facts', code: 0, message: 'Task Load facts failed.' },
  { id: 4, time: '2026-11-15T02:31:03.000Z', type: 110, sourceType: 60, source: 'Load facts', package: 'Daily.dtsx', event: 'OnWarning', path: '\\Load\\Load facts', code: -2147038388, message: 'Load facts:Warning: Truncation may occur due to inserting data from data flow column "Name" with a length of 400 to database column "Name" with a length of 100.\nThe destination "OLE DB Destination" writes to [dbo].[FactLoad]; rows whose Name is longer than 100 characters fail the component, or are cut when its error output is set to truncate. Widen the column, or add a Derived Column that trims the value before the destination.' },
  { id: 3, time: '2026-11-15T02:31:01.500Z', type: 70, sourceType: 40, source: 'Load facts', package: 'Daily.dtsx', event: 'OnInformation', path: '\\Load\\Load facts', code: 1073450998, message: 'Rows read: 12.' },
  { id: 2, time: '2026-11-15T02:31:00.750Z', type: 30, sourceType: 30, source: 'Load', package: 'Daily.dtsx', event: 'OnPreExecute', path: '\\Load', code: null, message: 'Load started.' },
  { id: 1, time: '2026-11-15T02:31:00.500Z', type: 10, sourceType: 30, source: 'Load', package: 'Daily.dtsx', event: 'OnPreValidate', path: '\\Load', code: null, message: 'Load: Validation has started.' }
]
const ssisPackageRuns = [
  { id: 48214, status: 7, created: '2026-11-16T02:30:58.000Z', started: '2026-11-16T02:31:00.000Z', ended: '2026-11-16T02:31:04.000Z', caller: 'CONTOSO\\agent', errors: 0, warnings: 0 },
  { id: 48213, status: 4, created: '2026-11-15T02:30:58.000Z', started: '2026-11-15T02:31:00.000Z', ended: '2026-11-15T02:31:05.000Z', caller: 'CONTOSO\\agent', errors: 1, warnings: 1 },
  { id: 103, status: 4, created: '2026-11-14T02:30:58.000Z', started: '2026-11-14T02:31:00.000Z', ended: '2026-11-14T02:31:06.000Z', caller: 'CONTOSO\\agent', errors: 1, warnings: 1 },
  { id: 102, status: 7, created: '2026-11-13T02:30:58.000Z', started: '2026-11-13T02:31:00.000Z', ended: '2026-11-13T02:31:03.000Z', caller: 'CONTOSO\\agent', errors: 0, warnings: 0 }
]

async function ssisExecution(id, { executionId, types, source, summaryOnly, verifyStart }) {
  if (await controlled(join('ssis', 'missing'))) return respond(id, { elapsedMs: 1, error: { code: 'NOT_FOUND', message: `Execution ${executionId} is not in the SSIS Catalog: the catalog's retention cleanup may have removed it, or this login may not read it.`, retryable: false } })
  const keep = message => (!types || types.includes(message.type)) && (!source || message.source === source)
  const counts = [...new Set(ssisExecutionMessages.map(message => message.type))].sort((a, b) => a - b).map(type => ({ type, count: ssisExecutionMessages.filter(message => message.type === type).length }))
  const run = ssisPackageRuns.find(item => item.id === executionId)
  // ssis/running in the control directory: a run the package's history does not hold is still going.
  const running = !run && await controlled(join('ssis', 'running'))
  const runs = summaryOnly ? [] : [run ?? { id: executionId, status: running ? 2 : 4, started: '2026-11-15T02:31:00.000Z', ...running ? {} : { ended: '2026-11-15T02:31:05.000Z' } }, ...ssisPackageRuns.filter(item => item.id < executionId)].slice(0, 30)
  const newer = summaryOnly ? undefined : ssisPackageRuns.filter(item => item.id > executionId).at(-1)?.id
  const failed = (run?.status ?? 4) === 4
  const overview = {
    id: executionId, folder: 'Finance', project: 'Loads', package: 'Daily.dtsx', executedAs: 'CONTOSO\\agent', caller: 'CONTOSO\\agent', use32bit: false, status: run?.status ?? (running ? 2 : 4),
    created: run?.created ?? '2026-11-15T02:30:58.000Z', started: run?.started ?? '2026-11-15T02:31:00.000Z', ...running ? {} : { ended: run?.ended ?? '2026-11-15T02:31:05.000Z' }, server: 'SERVER-A', machine: 'SERVER-A', now: '2026-11-15T08:00:00.000Z'
  }
  if (verifyStart) return respond(id, { verification: overview, elapsedMs: 1 })
  return respond(id, {
    model: {
      overview,
      counts, ...!summaryOnly && types ? { types } : {}, ...!summaryOnly && source ? { source } : {}, messages: summaryOnly ? [] : ssisExecutionMessages.filter(keep), truncated: false,
      tasks: [
        { path: '\\Load', name: 'Load', started: run?.started ?? '2026-11-15T02:31:00.000Z', ended: run?.ended ?? '2026-11-15T02:31:05.000Z', durationMs: failed ? 6000 : 3000, runs: 1, failed, usualMs: 3500, executableGuid: '{10000000-0000-0000-0000-000000000001}' },
        { path: '\\Load\\Load facts', name: 'Load facts', started: '2026-11-15T02:31:01.000Z', ended: failed ? '2026-11-15T02:31:04.300Z' : '2026-11-15T02:31:03.000Z', durationMs: failed ? 3300 : 2000, runs: 1, failed, usualMs: 2000, executableGuid: '{10000000-0000-0000-0000-000000000002}' },
        { path: '\\Load\\Notify', name: 'Notify', runs: failed ? 0 : 1, failed: false, ...(failed ? {} : { durationMs: 400 }), executableGuid: '{10000000-0000-0000-0000-000000000003}' }
      ],
      tasksTruncated: false,
      parameters: [
        { objectType: 30, name: 'BatchSize', dataType: 'Int32', value: failed ? '5000' : '2500', sensitive: false, required: false, valueSet: true, runtimeOverride: failed },
        { objectType: 20, name: 'Password', dataType: 'String', sensitive: true, required: true, valueSet: true, runtimeOverride: false }
      ],
      runs, ...newer !== undefined ? { newer } : {}
    },
    elapsedMs: 1
  })
}
function ssisPackageRunsOf(id, params) {
  const runs = params.package === 'Daily.dtsx' ? ssisPackageRuns : []
  return respond(id, { model: { folder: params.folder, project: params.project, package: params.package, runs, truncated: false, now: '2026-11-16T08:00:00.000Z' }, elapsedMs: 1 })
}

/** A sign-in waiting for the browser: the request ends only when a CANCEL frame names it (logged to cancels.jsonl). */
async function entraWait(id, method) {
  while (!cancelled.has(id)) await sleep(25)
  cancelled.delete(id)
  if (controlDirectory) appendFileSync(join(controlDirectory, 'cancels.jsonl'), JSON.stringify({ method }) + '\n')
  fail(id, 'CANCELLED', 'The operation was canceled.')
}

async function workbench(id, method, params, credit) {
  if (controlDirectory) {
    let sanitized = params
    if (sanitized && typeof sanitized === 'object') {
      if (sanitized.password !== undefined) sanitized = { ...sanitized, password: '<redacted>' }
      if (sanitized.newPassword !== undefined) sanitized = { ...sanitized, newPassword: '<redacted>' }
      if (sanitized.options?.password !== undefined) sanitized = { ...sanitized, options: { ...sanitized.options, password: '<redacted>' } }
      // A credential's secret (the proxy and Credential documents) is never written in clear, even a test one: the log shows it was sent.
      if (sanitized.secrets?.secret !== undefined) sanitized = { ...sanitized, secrets: { ...sanitized.secrets, secret: '<redacted>' } }
      if (method === 'entra.cache.import' && sanitized.data !== undefined) sanitized = { ...sanitized, data: '<redacted>' }
    }
    const line = JSON.stringify({ generation, method, params: sanitized }) + '\n'
    const entry = logged.then(() => appendFile(join(controlDirectory, 'calls.jsonl'), line))
    logged = entry.catch(() => {})
    await entry
  }
  // A directive's `hold` and an export's hold apply later, after their first output.
  const directive = method === 'query.execute' ? parseDirective(params.sql) : undefined
  if (!directive?.hold && method !== 'results.export' && method !== 'ssis.describe' && method !== 'results.view') while (await controlled(join('hold', method))) {
    if (method === 'connections.connect' && cancelled.delete(id)) return fail(id, 'CANCELLED', 'The operation was canceled.')
    await sleep(25)
  }
  switch (method) {
    case 'system.health': return respond(id, { protocolVersion: 2, runtime: 'fake', platform: process.platform, smoVersion: 'fake', sqlClientVersion: 'fake', sqliteVersion: '3.0.0' })
    case 'bigquery.dryRun': {
      if (!workbenchConnections.get(params.connectionId)?.bigQuery) return respond(id, { faked: true, bytesProcessed: 0 })
      const inSession = !!params.sessionId && hintSessions.get(params.sessionId)?.connectionId === params.connectionId
      const sql = params.sql?.replaceAll('\r\n', '\n')
      if (sql === hintBatch.bigquery) return respond(id, { bytesProcessed: 1024, bytesPresent: true, statementType: 'SCRIPT', inSession })
      if (sql === hintSamples.clipped) return respond(id, { bytesProcessed: 1024, bytesPresent: true, statementType: 'SELECT', inSession })
      if (sql === groupedSample && (params.hintEvidence === 'schema' || params.hintEvidence === 'estimate'))
        return respond(id, { bytesProcessed: 8 * 2 ** 30, bytesPresent: true, statementType: 'SELECT', inSession,
          incomplete: 'lowerBound', contextEpoch: 'a'.repeat(params.sessionId ? 64 : 32) })
      if (params.hintEvidence === 'execute' && (sql === cteOutput('bigquery') || sql === cteOutput('bigquery', 'basis')))
        return respond(id, { bytesProcessed: 1024, bytesPresent: true, statementType: 'SELECT', inSession,
          contextEpoch: 'c'.repeat(params.sessionId ? 64 : 32) })
      if (params.hintEvidence === 'execute' && sql === hintRead.bigquery) {
        return respond(id, { bytesProcessed: 5 * 2 ** 30, statementType: 'SELECT', bytesPresent: true,
          inSession, contextEpoch: 'b'.repeat(params.sessionId ? 64 : 32) })
      }
      if (sql !== hintSamples.bigquery) return respond(id, { faked: true, bytesProcessed: 0 })
      if (!params.hintEvidence) return respond(id, { bytesProcessed: 1024, statementType: 'SELECT' })
      return respond(id, {
        bytesProcessed: 5 * 2 ** 30, statementType: 'SELECT', bytesPresent: true, inSession,
        contextEpoch: 'a'.repeat(params.sessionId ? 64 : 32),
        ...params.hintEvidence === 'schema' ? { schemaComplete: true, schema: [
          { name: 'id', type: 'INT64', mode: 'REQUIRED' }, { name: 'customer', type: 'STRING', mode: 'NULLABLE' }
        ] } : {}
      })
    }
    case 'bigquery.account': return respond(id, { kind: 'emulator', account: 'Anonymous (emulator)' })
    case 'language.lookup': {
      const conn = workbenchConnections.get(params.connectionId)
      if (!conn) return fail(id, 'NOT_CONNECTED', 'The connection is no longer active.')
      if (conn.bigQuery) {
        const tierMode = await controlled('bq-tiers')
        return respond(id, { index: 'ready', answers: params.requests.map(request => bigQueryLookup(request, tierMode)) })
      }
      return respond(id, { index: 'ready', answers: params.requests.map(sqlServerLookup) })
    }
    case 'language.formatSql': {
      const sql = String(params?.sql ?? '')
      const dialect = params?.dialect === 'bigquery' ? 'bigquery' : 'sqlserver'
      const opts = params?.options ?? {}
      const classes = params?.enabledClasses ?? { layout: true, casing: true, normalize: true, rewrite: true }
      const range = params?.range
      const toOffset = (text, line, col) => {
        const ls = text.split('\n')
        let off = 0
        for (let i = 0; i < line - 1 && i < ls.length; i++) off += ls[i].length + 1
        return Math.min(text.length, off + Math.max(0, col - 1))
      }
      const startOff = range ? toOffset(sql, range.startLine, range.startColumn) : 0
      const endOff = range ? toOffset(sql, range.endLine, range.endColumn) : sql.length
      const slice = sql.slice(startOff, endOff)
      let nextSlice = slice
      const counts = { layout: 0, casing: 0, normalize: 0, rewrite: 0 }
      const resolveSplit = (value, fallback) => typeof value === 'object' && value !== null
        ? (dialect === 'bigquery' ? value.bq : value.tsql)
        : (value ?? fallback)
      const resolvedKwCase = resolveSplit(opts.kwCase, 'upper')
      const resolvedWhereAnchor = resolveSplit(opts.whereAnchor, 'preserve')
      const resolvedTableAliasAs = resolveSplit(opts.tableAliasAs, 'preserve')
      const resolvedQualifyColumns = resolveSplit(opts.qualifyColumns, 'preserve')
      if (classes.normalize && !classes.layout && resolvedTableAliasAs === 'always') {
        nextSlice = nextSlice.replace(/\b(FROM\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)*[A-Za-z_][A-Za-z0-9_]*)(\s+)(?!AS\b|WHERE\b|JOIN\b|LEFT\b|RIGHT\b|INNER\b|FULL\b|CROSS\b|GROUP\b|ORDER\b|HAVING\b|LIMIT\b)([A-Za-z_][A-Za-z0-9_]*)\b/gi,
          (_, head, ws, alias) => { counts.normalize++; return `${head}${ws}AS ${alias}` })
      } else if (classes.rewrite && !classes.layout && resolvedQualifyColumns === 'qualify') {
        const aliasMatch = /\bFROM\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)*[A-Za-z_][A-Za-z0-9_]*\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*)\b/i.exec(nextSlice)
        if (aliasMatch) {
          const alias = aliasMatch[1]
          nextSlice = nextSlice.replace(/^(\s*SELECT\s+)([\s\S]+?)(\s+FROM\b)/i, (_, lead, cols, tail) => {
            const rewritten = cols.split(',').map(part => {
              const trimmed = part.trim()
              if (!trimmed || trimmed.includes('.') || trimmed === '*') return part
              counts.rewrite++
              return part.replace(trimmed, `${alias}.${trimmed}`)
            }).join(',')
            return `${lead}${rewritten}${tail}`
          })
        }
      } else {
        if (classes.casing !== false && (resolvedKwCase === 'upper' || resolvedKwCase === 'lower')) {
          const cased = nextSlice.replace(
            /\b(select|from|where|and|or|as|inner|left|right|join|on|group|order|by|having|limit|union|all|top|distinct|insert|into|values|update|set|delete)\b/gi,
            m => resolvedKwCase === 'upper' ? m.toUpperCase() : m.toLowerCase()
          )
          if (cased !== nextSlice) {
            nextSlice = cased
            counts.casing = 1
          }
        }
        if (range && classes.layout !== false) {
          const laidOut = nextSlice
            .replace(/[ \t]*\b(from)\b/gi, '\n$1')
            .replace(/[ \t]*\b(where)\b/gi, '\n$1')
            .replace(/[ \t]{2,}/g, ' ')
            .replace(/\n /g, '\n')
          if (laidOut !== nextSlice) {
            nextSlice = laidOut
            counts.layout = 1
          }
        }
        if (classes.rewrite === true && resolvedWhereAnchor === '1=1' && /\bWHERE\b/i.test(nextSlice) && !/\bWHERE\s+1\s*=\s*1\b/i.test(nextSlice)) {
          nextSlice = nextSlice.replace(/\b(WHERE)\s+/i, '$1 1 = 1 AND ')
          counts.rewrite = 1
        }
      }
      const formattedSql = sql.slice(0, startOff) + nextSlice + sql.slice(endOff)
      const changed = formattedSql !== sql
      const lintOnly = Boolean(params?.behavior?.lintOnlyMode)
      return respond(id, {
        dialect,
        formattedSql: lintOnly ? sql : formattedSql,
        changed: lintOnly ? false : changed,
        wouldChange: changed,
        aborted: false,
        report: {
          verified: true,
          idempotent: true,
          changed: lintOnly ? false : changed,
          wouldChange: changed,
          lintOnly,
          aborted: false,
          linesOverWidth: 0,
          changedTokensByClass: counts,
          inactiveRules: [],
          conflicts: [],
          skippedSpans: [],
          ambiguousColumns: [],
          directivesSeen: [],
          sentinelsMasked: 0
        }
      })
    }
    case 'language.resolveStatement': {
      const sql = String(params?.sql ?? '')
      const dialect = params?.dialect === 'bigquery' ? 'bigquery' : 'sqlserver'
      const lines = sql.split(/\r?\n/)
      if (dialect === 'bigquery' && lines.join('\n') === hintSamples.bigquery) {
        const range = { startLine: 1, startColumn: 1, endLine: lines.length, endColumn: lines.at(-1).length + 1, kind: 'SELECT' }
        return respond(id, {
          dialect, found: true, primaryRange: range, preambleRanges: [], batchRange: { ...range, kind: 'SCRIPT' },
          effectiveSql: sql, lineMap: [{ effectiveStartLine: 1, sourceStartLine: 1, lineCount: lines.length }],
          summary: 'Lines 1–5', notes: [], isSingleQuery: true, fallbackToBatch: false
        })
      }
      const line = Math.max(1, Math.min(Number(params?.line) || 1, lines.length))
      if (!sql.trim()) {
        return respond(id, { dialect, found: false, preambleRanges: [], effectiveSql: '', lineMap: [], summary: 'No statement', notes: [] })
      }
      const lineText = lines[line - 1] ?? ''
      const range = { startLine: line, startColumn: 1, endLine: line, endColumn: Math.max(1, lineText.length + 1), kind: 'SELECT' }
      return respond(id, {
        dialect,
        found: true,
        primaryRange: range,
        preambleRanges: [],
        batchRange: { startLine: 1, startColumn: 1, endLine: lines.length, endColumn: Math.max(1, (lines.at(-1) ?? '').length + 1), kind: 'BATCH' },
        effectiveSql: lineText || sql,
        lineMap: [{ effectiveStartLine: 1, sourceStartLine: line, lineCount: 1 }],
        summary: `Line ${line}`,
        notes: [],
        isSingleQuery: true,
        fallbackToBatch: false
      })
    }
    case 'language.classifySafety': {
      const sql = String(params?.sql ?? '')
      const dialect = params?.dialect === 'bigquery' ? 'bigquery' : 'sqlserver'
      const generated = sql.replaceAll('\r\n', '\n')
      if (params.ctePreviewRows === 7 && (generated === cteOutput(dialect) || generated === cteOutput(dialect, 'basis')))
        return respond(id, { dialect, readOnlySafe: true, hasSyntaxErrors: false, verifiedCteRead: true, statements: [
          { kind: dialect === 'bigquery' ? 'WITH ... SELECT' : 'SELECT', category: 'readOnly', readOnlyAllowed: true, tempOnly: false,
            startLine: 1, endLine: generated.split('\n').length, startColumn: 1, endColumn: generated.split('\n').at(-1).length + 1,
            batchNumber: 1, summary: 'CTE SELECT query' }
        ] })
      const baseLine = Math.max(1, Number(params?.startLine) || 1)
      const allowDeclare = !!params?.allowDeclareInReadOnly
      const statements = []
      const lines = sql.split(/\r?\n/)
      let currentStartLine = baseLine
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim()
        if (!line || line.startsWith('--') || /^GO(\s+\d+)?$/i.test(line)) {
          if (/^GO\s+\d+$/i.test(line)) {
            statements.push({
              category: 'unparsed',
              kind: line.toUpperCase(),
              startLine: baseLine + i,
              startColumn: 1,
              endLine: baseLine + i,
              endColumn: Math.max(1, lines[i].length),
              batchNumber: 1,
              tempOnly: false,
              readOnlyAllowed: false,
              summary: 'Batch repetition cannot be statically verified.',
              readOnlyReason: 'Batch repetition is not allowed in Read-Only mode.'
            })
          }
          continue
        }
        currentStartLine = baseLine + i
        const upper = line.toUpperCase()
        if (/^(DROP|TRUNCATE)\b/.test(upper)) {
          statements.push({
            category: 'destructiveDdl',
            kind: upper.startsWith('DROP') ? 'DROP' : 'TRUNCATE',
            startLine: currentStartLine,
            startColumn: 1,
            endLine: currentStartLine,
            endColumn: Math.max(1, lines[i].length),
            batchNumber: 1,
            tempOnly: /#[a-z0-9_]+/i.test(line) && !/##/.test(line),
            readOnlyAllowed: false,
            summary: line.slice(0, 120),
            readOnlyReason: `${upper.startsWith('DROP') ? 'DROP' : 'TRUNCATE'} is not allowed in Read-Only mode.`
          })
        } else if (/^(DELETE|UPDATE)\b/.test(upper)) {
          const hasWhere = /\bWHERE\b/i.test(line) && !/\bWHERE\s+(1\s*=\s*1|TRUE)\b/i.test(line)
          statements.push({
            category: hasWhere ? 'dmlScoped' : 'dmlUnscoped',
            kind: upper.startsWith('DELETE') ? 'DELETE' : 'UPDATE',
            startLine: currentStartLine,
            startColumn: 1,
            endLine: currentStartLine,
            endColumn: Math.max(1, lines[i].length),
            batchNumber: 1,
            tempOnly: /(?:\bFROM\b|\bUPDATE\b)\s+#[a-z0-9_]+/i.test(line) && !/##/.test(line),
            readOnlyAllowed: false,
            summary: line.slice(0, 120),
            readOnlyReason: `${upper.startsWith('DELETE') ? 'DELETE' : 'UPDATE'} is not allowed in Read-Only mode.`
          })
        } else if (/^(INSERT|MERGE)\b/.test(upper)) {
          statements.push({
            category: 'dmlScoped',
            kind: upper.startsWith('INSERT') ? 'INSERT' : 'MERGE',
            startLine: currentStartLine,
            startColumn: 1,
            endLine: currentStartLine,
            endColumn: Math.max(1, lines[i].length),
            batchNumber: 1,
            tempOnly: /\bINTO\s+#[a-z0-9_]+/i.test(line) && !/##/.test(line),
            readOnlyAllowed: false,
            summary: line.slice(0, 120),
            readOnlyReason: `${upper.startsWith('INSERT') ? 'INSERT' : 'MERGE'} is not allowed in Read-Only mode.`
          })
        } else if (/^(EXEC(?:UTE)?\b|SP_EXECUTESQL\b|CALL\b)/.test(upper)) {
          statements.push({
            category: 'dynamicSql',
            kind: 'EXEC',
            startLine: currentStartLine,
            startColumn: 1,
            endLine: currentStartLine,
            endColumn: Math.max(1, lines[i].length),
            batchNumber: 1,
            tempOnly: false,
            readOnlyAllowed: false,
            summary: line.slice(0, 120),
            readOnlyReason: 'Dynamic SQL is not allowed in Read-Only mode.'
          })
        } else if (/^DECLARE\b/.test(upper)) {
          statements.push({
            category: 'otherWrite',
            kind: 'DECLARE',
            startLine: currentStartLine,
            startColumn: 1,
            endLine: currentStartLine,
            endColumn: Math.max(1, lines[i].length),
            batchNumber: 1,
            tempOnly: true,
            readOnlyAllowed: allowDeclare,
            summary: 'DECLARE local variable',
            ...allowDeclare ? {} : { readOnlyReason: 'DECLARE is blocked in strict Read-Only mode.' }
          })
        } else {
          statements.push({
            category: 'readOnly',
            kind: 'SELECT',
            startLine: currentStartLine,
            startColumn: 1,
            endLine: currentStartLine,
            endColumn: Math.max(1, lines[i].length),
            batchNumber: 1,
            tempOnly: false,
            readOnlyAllowed: true,
            summary: 'SELECT query'
          })
        }
      }
      const hasSyntaxErrors = statements.some(s => s.category === 'unparsed')
      const readOnlySafe = !hasSyntaxErrors && statements.every(s => s.readOnlyAllowed)
      return respond(id, { dialect, statements, hasSyntaxErrors, readOnlySafe })
    }
    case 'language.hydrate': {
      if (!workbenchConnections.get(params.connectionId)?.bigQuery) return fail(id, 'UNSUPPORTED_PROVIDER', 'language.hydrate needs a BigQuery connection.')
      const outcomes = params.targets.map(target => {
        const project = bigQueryNamed(Object.keys(bigQueryIndex), target.project)
        const dataset = project ? bigQueryNamed(Object.keys(bigQueryIndex[project]), target.dataset) : undefined
        const name = dataset ? bigQueryNamed(Object.keys(bigQueryIndex[project][dataset]), target.name) : undefined
        if (name) return { project, dataset, name, status: 'cached' }
        if (!project && !target.allowExternal) return { project: target.project, dataset: target.dataset, name: target.name, status: 'external' }
        return { project: target.project, dataset: target.dataset, name: target.name, status: 'notFound', code: 'NOT_FOUND' }
      })
      return respond(id, { outcomes })
    }
    case 'bigquery.properties': {
      if (!workbenchConnections.get(params.connectionId)?.bigQuery) return fail(id, 'UNSUPPORTED_PROVIDER', 'bigquery.properties needs a BigQuery connection.')
      const obj = bigQueryIndex[params.project]?.[params.dataset]?.[params.name]
      if (!obj) return fail(id, 'NOT_FOUND', `Not found: ${params.project}.${params.dataset}.${params.name}`)
      const columns = obj.columns.map(col => ({ name: col.name, type: col.type }))
      const topFields = obj.columns.filter(col => !col.name.includes('.')).map(col => {
        const nested = obj.columns.filter(c => c.name.startsWith(col.name + '.')).map(c => ({ name: c.name.slice(col.name.length + 1), type: c.type, mode: c.nullable === false ? 'REQUIRED' : 'NULLABLE' }))
        return { name: col.name, type: col.type, mode: col.nullable === false ? 'REQUIRED' : 'NULLABLE', ...nested.length ? { fields: nested } : {} }
      })
      return respond(id, {
        name: params.name,
        type: obj.kind === 'bqView' ? 'View' : 'Table',
        fullName: `${params.project}.${params.dataset}.${params.name}`,
        location: 'US',
        description: obj.description,
        elapsedMs: 12,
        groups: [
          { title: 'Table', facts: [{ label: 'Location', value: 'US' }, ...obj.partitioning ? [{ label: 'Partitioned by', value: obj.partitioning }] : [], ...obj.clustering ? [{ label: 'Clustered by', value: obj.clustering }] : []] },
          { title: 'Storage', facts: [...obj.rows !== undefined ? [{ label: 'Rows', value: obj.rows.toLocaleString('en-US') }] : [], ...obj.bytes !== undefined ? [{ label: 'Logical size', value: '5.0 MiB' }] : []] }
        ],
        storage: { ...obj.rows !== undefined ? { rows: obj.rows } : {}, ...obj.bytes !== undefined ? { logicalBytes: obj.bytes } : {} },
        layout: { ...obj.partitioning ? { partitioning: obj.partitioning } : {}, ...obj.clustering ? { clustering: obj.clustering.split(',').map(s => s.trim()) } : {} },
        columns,
        schema: topFields
      })
    }
    case 'language.queryHints': return respond(id, queryHintReply(params))
    case 'language.describeOutput': return respond(id, describeOutputReply(params, workbenchConnections.get(params.connectionId)))
    case 'language.status': {
      if (await controlled('language-status-fail')) return fail(id, 'BACKEND_UNAVAILABLE', 'SQL language provider availability check failed.')
      const configured = await controlled('language-enabled')
      return respond(id, { providers: [{ id: 'sqlserver', configured, completion: true, hover: true,
        ...configured ? { refresh: true, diagnostics: await controlled('language-diagnostics') } : { reason: 'SQL language test provider is disabled.' } }] })
    }
    case 'language.diagnostics': {
      if (!await controlled('language-diagnostics')) return fail(id, 'BACKEND_UNAVAILABLE', 'SQL diagnostic test provider is disabled.')
      if (await controlled('language-fail')) return fail(id, 'BACKEND_UNAVAILABLE', 'SQL language test provider failed.')
      const connection = workbenchConnections.get(params.context.connectionId)
      const context = connection ? `${connection.server}/${params.context.database}` : 'offline'
      const items = []
      const lines = params.text.split(/\r\n|\r|\n/)
      for (let line = 0; line < lines.length; line++) {
        for (const match of lines[line].matchAll(/\b(?:MissingColumn|WarningColumn)\b/g)) {
          const warning = match[0] === 'WarningColumn'
          items.push({ range: { start: { line, character: match.index }, end: { line, character: match.index + match[0].length } },
            message: warning ? `WarningColumn is a test warning (${context}).` : `Invalid column name 'MissingColumn' (${context}).`,
            severity: warning ? 2 : 1, code: warning ? 'TEST_WARNING' : 'SQL207', source: 'sqlserver' })
        }
        for (const match of lines[line].matchAll(/SELECT\s+\(\s+FROM\b/gi)) {
          const at = match.index + match[0].toUpperCase().indexOf('FROM')
          items.push({ range: { start: { line, character: at }, end: { line, character: at + 4 } },
            message: "Incorrect syntax near 'FROM'.",
            severity: 1, code: 'SQL46010', source: 'sqlserver' })
        }
      }
      return respond(id, { version: params.version, items, isIncomplete: false })
    }
    case 'language.complete': {
      if (!await controlled('language-enabled')) return fail(id, 'BACKEND_UNAVAILABLE', 'SQL language test provider is disabled.')
      if (await controlled('language-fail')) return fail(id, 'BACKEND_UNAVAILABLE', 'SQL language test provider failed.')
      if (await controlled('language-ordering')) return respond(id, { items: [
        { label: 'hiFunction', kind: 3, sortText: '000-function' },
        { label: '@@hiGlobal', kind: 6, filterText: 'hiGlobal', sortText: '000-global' },
        { label: 'hiKeyword', kind: 14, sortText: '000-keyword' },
        { label: 'dbo.hiColumn', kind: 5, insertText: 'hiColumn', filterText: 'hiColumn', sortText: '999-column' },
        { label: 'hiProperty', kind: 10, sortText: '999-property' },
        { label: 'hi', kind: 3, sortText: '001-exact' }
      ], isIncomplete: false })
      // A table's alias site: clause keywords, and a word the backend reads as a possible new name.
      if (await controlled('language-alias')) return respond(id, { items: [
        { label: 'ORDER BY', kind: 14, insertText: 'ORDER BY', sortText: '1' },
        { label: 'OPTION', kind: 14, insertText: 'OPTION', sortText: '2' }
      ], isIncomplete: false, nameFollowers: ['ORDER', 'OPTION', 'WHERE'] })
      const label = params.context.connectionId ? `Customer${params.context.database === 'AppData' ? 'AppData' : 'Master'}` : 'Customer'
      const items = [{ label, kind: 7, detail: `${params.context.database ?? 'offline'}.${label} (fake language service)`, insertText: label }]
      if (await controlled('language-widget-overflow')) items.push(...Array.from({ length: 9 }, (_, index) => ({ label: `${label}${index}`, kind: 5, insertText: `${label}${index}`, sortText: `z${index}` })))
      return respond(id, { items, isIncomplete: false })
    }
    case 'language.hover': {
      if (!await controlled('language-enabled')) return fail(id, 'BACKEND_UNAVAILABLE', 'SQL language test provider is disabled.')
      if (await controlled('language-fail')) return fail(id, 'BACKEND_UNAVAILABLE', 'SQL language test provider failed.')
      const connection = workbenchConnections.get(params.context.connectionId)
      const contents = connection ? `Customer${params.context.database === 'AppData' ? 'AppData' : 'Master'} table (${connection.server}/${params.context.database}; fake language service).`
        : 'Customer table (fake language service).'
      return respond(id, { contents: await controlled('language-widget-overflow') ? `${contents}\n\n| Column | Type | Nullable |\n| --- | --- | --- |\n${Array.from({ length: 9 }, (_, index) => `| CustomerField${index} | nvarchar(100) | YES |`).join('\n')}` : contents })
    }
    case 'language.refresh':
      if (!await controlled('language-enabled')) return fail(id, 'BACKEND_UNAVAILABLE', 'SQL language test provider is disabled.')
      if (await controlled('language-fail')) return fail(id, 'BACKEND_UNAVAILABLE', 'SQL language test provider failed.')
      return respond(id, { refreshed: true })
    case 'language.close': return respond(id, { closed: true })
    // Go to Definition: the word at the caret; only Orders resolves (to dbo.Orders in the query's database), anything else is null.
    case 'language.definition': {
      const line = params.text.split(/\r\n|\r|\n/)[params.position.line] ?? ''
      const words = [...line.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)]
      const word = words.find(match => match.index <= params.position.character && params.position.character <= match.index + match[0].length)
      if (!params.context.connectionId || word?.[0] !== 'Orders') return respond(id, null)
      const start = line.lastIndexOf(' ', word.index) + 1
      return respond(id, { database: params.context.database ?? 'master', schema: 'dbo', name: 'Orders', kind: 'table',
        range: { start: { line: params.position.line, character: start }, end: { line: params.position.line, character: word.index + word[0].length } } })
    }
    case 'plans.estimate': {
      const observed = params.observeScope && params.sql?.replaceAll('\r\n', '\n') === hintSamples.sqlserver
      const xml = await controlled('estimate-notice', true) ? fixturePlanXml + '<!-- estimate-notice -->'
        : observed && params.database === 'AppData' ? hintEstimatedPlan.xml : fixturePlanXml
      return respond(id, { plans: [{ xml, batchNumber: 1, iteration: 1 }], database: params.database,
        ...observed ? { scope: { requestId: params.requestId, start: 0, end: params.sql.length, wholeRun: false } } : {} })
    }
    case 'query.parse': {
      const startLine = params.startLine ?? 1
      const lines = params.sql.split(/\r\n|\r|\n/)
      const badIndex = lines.findIndex(line => /\bSYNTAX_ERROR\b/i.test(line))
      const completedAt = new Date().toISOString()
      if (badIndex >= 0) {
        const line = startLine + badIndex
        return respond(id, {
          status: 'completedWithErrors',
          messages: [{ text: `Msg 102, Level 15, State 1, Line ${line}\nIncorrect syntax near 'SYNTAX_ERROR'.`, kind: 'error', line }],
          messagesTruncated: false,
          completedBatches: 1,
          totalBatches: 1,
          elapsedMs: 1,
          completedAt,
          database: params.database
        })
      }
      return respond(id, {
        status: 'completed',
        messages: [{ text: 'Commands completed successfully.', kind: 'info' }],
        messagesTruncated: false,
        completedBatches: 1,
        totalBatches: 1,
        elapsedMs: 1,
        completedAt,
        database: params.database
      })
    }
    case 'plans.parse': {
      const xml = gunzipSync(Buffer.from(params.xml, 'base64'), { maxOutputLength: 32 * 1024 * 1024 }).toString('utf8')
      if (xml === hintActualPlan.xml) return respond(id, hintActualPlan.model)
      if (xml === hintEstimatedPlan.xml) return respond(id, hintEstimatedPlan.model)
      if (xml.includes('<unavailable-plan')) return fail(id, 'INVALID_PARAMS', 'The plan XML could not be graphed.')
      if (xml.includes('<!-- estimate-notice -->')) return respond(id, { ...fixturePlan, notices: [
        "Some plan text, properties or diagnostic details were shortened to stay within the viewer's budgets. The XML source is unchanged."
      ] })
      if (xml.includes('<!-- large-outline -->')) return respond(id, { ...fixturePlan, statements: [{ ...fixturePlan.statements[0],
        nodes: Array.from({ length: 101 }, (_, index) => ({ ...fixturePlan.statements[0].nodes[index ? 1 : 0], id: 'outline' + index, nodeId: String(index), parentId: index ? 'outline0' : null }))
      }] })
      if (xml.includes('StatementText=') && xml.includes('SUM(Amount)')) return respond(id, fixturePlan)
      if (xml.includes('IX_Status')) return respond(id, { ...fixturePlan, statements: fixturePlan.statements.map(statement => ({ ...statement, text: '' })) })
      return respond(id, { version: '', build: '', notices: [], statements: [] })
    }
    case 'bigquery.setDefaultDataset': {
      const connection = workbenchConnections.get(params.connectionId)
      // As the backend's dispatch answers a handle that is not BigQuery's (or not open).
      if (!connection?.bigQuery) return fail(id, 'UNSUPPORTED_PROVIDER', 'bigquery.setDefaultDataset needs a BigQuery connection.')
      workbenchConnections.set(params.connectionId, { ...connection, database: params.dataset ?? '' })
      return respond(id, { dataset: params.dataset ?? '' })
    }
    case 'connections.connect': {
      if (params.provider === 'bigquery') {
        const info = { id: crypto.randomUUID(), server: params.project, database: params.dataset ?? '', serverVersion: 'BigQuery', login: 'Anonymous (emulator)', principalId: 'bigquery:anonymous:emulator', providerId: 'bigquery', ...params.displayName ? { displayName: params.displayName } : {} }
        workbenchConnections.set(info.id, { ...info, bigQuery: true })
        return respond(id, info)
      }
      if (params.server === 'entra-wait') return entraWait(id, method)
      if (params.server === 'password-check' && !params.trustServerCertificate && await controlled('untrusted-certificate')) {
        return write(FrameKind.RESPONSE, id, 0, { error: { code: 'SQL_ERROR', message: 'The certificate chain was issued by an authority that is not trusted.', details: { number: -2146893019, state: 0, class: 20, server: params.server, reason: 'certificate' } } })
      }
      if (params.server === 'password-check' && await controlled('must-change-password') && !changedPasswords.has(`${params.server}:${params.username ?? ''}`)) {
        return write(FrameKind.RESPONSE, id, 0, { error: { code: 'SQL_ERROR', message: `Login failed for user '${params.username || 'reader'}'. Reason: The password of the account must be changed.`, details: { number: 18488, state: 1, class: 14, server: params.server } } })
      }
      if (params.server === 'password-check' && await controlled('password-expired') && !changedPasswords.has(`${params.server}:${params.username ?? ''}`)) {
        return write(FrameKind.RESPONSE, id, 0, { error: { code: 'SQL_ERROR', message: `Login failed for user '${params.username || 'reader'}'. Reason: The password of the account has expired.`, details: { number: 18487, state: 1, class: 14, server: params.server } } })
      }
      const expectedPassword = changedPasswords.get(`${params.server}:${params.username ?? ''}`) ?? 'correct-horse-marker'
      if (params.server === 'password-check' && (params.password !== expectedPassword || await controlled('reject-passwords'))) return write(FrameKind.RESPONSE, id, 0, { error: { code: 'SQL_ERROR', message: "Login failed for user 'reader'.", details: { number: 18456, state: 8, class: 14, server: params.server } } })
      // The name and colour come back as the backend echoes them; the environment stays in the renderer's options.
      const login = ['windows', 'entraIntegrated'].includes(params.authentication) ? 'fake' : params.username || 'fake'
      const account = createHash('sha256').update(JSON.stringify([params.server, params.authentication, login])).digest('hex')
      const principalId = params.authentication?.startsWith('entra')
        ? `entra:00000000-0000-4000-8000-000000000001:${account.slice(0, 8)}-${account.slice(8, 12)}-4${account.slice(13, 16)}-8${account.slice(17, 20)}-${account.slice(20, 32)}`
        : `sid:${account}`
      const agentReady = await controlled('agent-node')
      const info = { id: crypto.randomUUID(), server: params.server, database: params.database || 'master', serverVersion: '16.0.fake', commandTimeout: params.advanced?.commandTimeout ?? 0, login, principalId, ...agentReady ? { engineEdition: 3, linux: false } : {}, ...params.displayName ? { displayName: params.displayName } : {}, ...params.color ? { color: params.color } : {} }
      workbenchConnections.set(info.id, info)
      return respond(id, info)
    }
    case 'connections.databases':
      if (params.provider === 'bigquery') return respond(id, Object.keys(bigQueryIndex[params.project] ?? {}).sort().map(name => ({ name, isSystem: false, isSnapshot: false })))
      if (params.server === 'entra-wait') return entraWait(id, method)
      if (params.server === 'password-check' && await controlled('must-change-password') && !changedPasswords.has(`${params.server}:${params.username ?? ''}`)) {
        return write(FrameKind.RESPONSE, id, 0, { error: { code: 'SQL_ERROR', message: `Login failed for user '${params.username || 'reader'}'. Reason: The password of the account must be changed.`, details: { number: 18488, state: 1, class: 14, server: params.server } } })
      }
      if (params.server === 'password-check' && (params.password !== (changedPasswords.get(`${params.server}:${params.username ?? ''}`) ?? 'correct-horse-marker') || await controlled('reject-passwords'))) return write(FrameKind.RESPONSE, id, 0, { error: { code: 'SQL_ERROR', message: "Login failed for user 'reader'.", details: { number: 18456, state: 8, class: 14, server: params.server } } })
      return respond(id, await databaseRows())
    case 'connections.changePassword': {
      const target = params.options
      const expected = changedPasswords.get(`${target.server}:${target.username ?? ''}`) ?? 'correct-horse-marker'
      if (target.server === 'password-check' && (target.password !== expected || await controlled('reject-passwords'))) {
        return write(FrameKind.RESPONSE, id, 0, { error: { code: 'SQL_ERROR', message: `Login failed for user '${target.username || 'reader'}'.`, details: { number: 18456, state: 1, class: 14, server: target.server } } })
      }
      if (await controlled('fail-change-password')) {
        return write(FrameKind.RESPONSE, id, 0, { error: { code: 'SQL_ERROR', message: 'Password validation failed. The password does not meet Windows policy requirements because it is not complex enough.', details: { number: 15118, state: 1, class: 16, server: target.server } } })
      }
      changedPasswords.set(`${target.server}:${target.username ?? ''}`, params.newPassword)
      return respond(id, { changed: true })
    }
    case 'connections.discover': return respond(id, { servers: [] })
    case 'entra.cache.clear': return respond(id, { cleared: true })
    case 'explorer.indexStore.configure': {
      indexStore = { mode: params.mode, limitMiB: params.limitMiB }
      const status = indexStoreStatus()
      reportIndexMemory(true)
      return respond(id, status)
    }
    case 'explorer.indexStore.clear': {
      const before = indexStoreStatus() ?? { files: 0, bytes: 0 }
      // What is indexed now is saved again only by its next build.
      indexStoreSaved = new Set()
      reportIndexMemory(true)
      return respond(id, { files: before.files, bytes: before.bytes, kept: 0 })
    }
    case 'explorer.index.setMemoryLimit': {
      indexLimitBytes = params.limitMiB * 1024 * 1024
      reportIndexMemory(true)
      return respond(id, { limitBytes: indexLimitBytes })
    }
    case 'results.setMemoryLimit': return respond(id, { applied: false, globalBytes: 256 * 1024 * 1024, queryBytes: 128 * 1024 * 1024 })
    case 'network.configure': return respond(id, { applied: true })
    case 'live.subscribe': return liveSubscribe(id, credit, params)
    case 'live.update': return liveUpdate(id, params)
    case 'connections.preview': return respond(id, { connectionString: 'Data Source=' + params.server })
    case 'connections.disconnect':
      for (const [sessionId, session] of sessions) if (session.connectionId === params.connectionId) sessions.delete(sessionId)
      for (const [sessionId, session] of hintSessions) if (session.connectionId === params.connectionId) hintSessions.delete(sessionId)
      for (const live of [...lives.values()]) if (live.connectionId === params.connectionId) endLive(live, 'disconnected')
      if (indexedConnections.delete(params.connectionId)) reportIndexMemory()
      return respond(id, { disconnected: workbenchConnections.delete(params.connectionId) })
    case 'query.session.close': {
      if (params.transaction === 'commit' && sessions.get(params.sessionId)?.transactions && await controlled('fail-commit')) {
        return fail(id, 'SQL_ERROR', 'The transaction was not committed, and the query stays open. Msg 3930, Level 16, State 1\nThe current transaction cannot be committed.')
      }
      hintSessions.delete(params.sessionId)
      return respond(id, { closed: sessions.delete(params.sessionId) })
    }
    case 'query.session.state': {
      const session = sessions.get(params.sessionId)
      if (!session) return fail(id, 'SESSION_CLOSED', 'This query has no open SQL session.')
      if ([...waitingScripts.values()].some(script => script.sessionId === params.sessionId)) return fail(id, 'SESSION_BUSY', 'A query is running in this tab.')
      return respond(id, session.compileOnly.size ? { transactionCount: 0, checked: false } : { transactionCount: session.transactions, checked: true })
    }
    case 'query.cancel': {
      const script = waitingScripts.get(params.queryId)
      waitingScripts.delete(params.queryId)
      if (script) respond(script.id, summary(script.id, script.database, [], { status: 'cancelled', ...probe(script.sessionId) }))
      if (runningDirectives.has(params.queryId)) cancelledQueries.add(params.queryId)
      return respond(id, { cancelled: !!script || runningDirectives.has(params.queryId) })
    }
    case 'results.visibility': return respond(id, { visible: params.visible.length, applied: true })
    case 'results.read': return credit === undefined ? fail(id, 'INVALID_REQUEST', 'Result pages are read as a stream with credit.') : readResults(id, credit, params)
    case 'results.copy': return credit === undefined ? fail(id, 'INVALID_REQUEST', 'Copied text is sent as a stream with credit.') : copyResults(id, credit, params)
    case 'results.export': return exportResults(id, params)
    case 'results.view': {
      const result = stored.get(params.resultId)
      if (!result) return missing(id, params.resultId)
      // hold/results.view: the sort waits, reporting its phase and a rising figure below 100, until the file goes or a CANCEL stops it.
      for (let percent = 5; await controlled(join('hold', 'results.view')); percent = Math.min(95, percent + 5)) {
        if (cancelled.delete(id)) return fail(id, 'CANCELLED', 'The operation was canceled.')
        write(FrameKind.EVENT, id, 0, { type: 'op.progress', phase: percent < 40 ? 'keys' : 'sort', percent })
        await sleep(100)
      }
      // Hidden columns (a tone, a diff's marker and row numbers) are not data: no sort key or filter names one.
      const named = [...(params.sort ?? []).map(key => key.column), ...(params.filters ?? []).flatMap(filter => filter.columns ?? (filter.column === undefined ? [] : [filter.column]))]
      if (named.some(column => isHidden(result.columns[column]))) return fail(id, 'INVALID_PARAMS', "The column is not one of the result's.")
      let view
      try { view = buildView(result, params.sort, params.filters) } catch (error) { return fail(id, error.code ?? 'BACKEND_ERROR', error.message) }
      result.views ??= new Map()
      result.views.set(view.viewId, view)
      if (params.replaces !== undefined) result.views.delete(params.replaces)
      return respond(id, { viewId: view.viewId, rows: view.read, baseRows: view.baseRows, complete: view.sealed, approximate: false, ...(params.filters ? { filters: view.filters } : {}) })
    }
    case 'results.identify': {
      const result = stored.get(params.resultId)
      if (!result) return missing(id, params.resultId)
      if (params.column !== undefined && isHidden(result.columns[params.column])) return fail(id, 'INVALID_PARAMS', "The column is not one of the result's.")
      if (result.kind === 'diff' && params.by === 'column') return fail(id, 'INVALID_PARAMS', "A comparison's rows are told apart by their entries, not by a column.")
      if (!result.complete) return fail(id, 'RESULT_OPEN', 'Highlight rows after this result set finishes loading.')
      result.identity = buildIdentity(result, params.by, params.column)
      return respond(id, { column: result.identity.column, unique: result.identity.unique, approximate: false, rows: result.identity.ids.length })
    }
    case 'results.rowIds': case 'results.findRows': {
      const source = sourceOf(id, params.resultId, params.viewId)
      if (!source) return
      const result = stored.get(params.resultId), identity = result.identity
      if (!identity) return fail(id, 'IDENTITY_NOT_FOUND', 'Tell the rows of this result apart first (results.identify).')
      const rows = source === result ? identity.ids.length : source.read
      // A view's rows are its result's in another order.
      const baseRow = position => source === result ? position : source.order[position] ?? -1
      const idAt = position => { const row = baseRow(position); return row < 0 ? -1 : identity.ids[row] }
      if (method === 'results.rowIds') {
        const end = Math.min(rows, params.firstRow + params.count)
        return respond(id, { firstRow: params.firstRow, ids: Array.from({ length: Math.max(0, end - params.firstRow) }, (_, k) => idAt(params.firstRow + k)), rows })
      }
      const wanted = new Map(params.ids.map((value, mark) => [value, mark]).reverse())
      const positions = [], marks = []
      for (let position = 0; position < rows; position++) { const mark = wanted.get(idAt(position)); if (mark !== undefined) { positions.push(position); marks.push(mark) } }
      return respond(id, { positions, marks, truncated: false, rows })
    }
    case 'results.diff': {
      const left = stored.get(params.left), right = stored.get(params.right)
      if (!left) return missing(id, params.left)
      if (!right) return missing(id, params.right)
      if (params.left === params.right) return fail(id, 'INVALID_PARAMS', 'Only two result sets of the same query can be compared.')
      // Tables only, as SqlService.DiffAsync.
      if (left.kind !== 'rows' || right.kind !== 'rows') return fail(id, 'INVALID_PARAMS', "Only a query's own result sets can be compared: not a pivot, a comparison or an execution plan set.")
      if (!left.complete || !right.complete) return fail(id, 'RESULT_OPEN', 'Compare the results after they finish loading.')
      if (await budgetStopped(id)) return
      // A replace names a comparison of the same two results, either way round (SqlService.Allowance); the fake has no budget to raise.
      if (params.replaces !== undefined) {
        const replaced = stored.get(params.replaces)
        if (!replaced) return missing(id, params.replaces)
        const inputs = replaced.inputs
        if (!inputs || !((inputs.left === params.left && inputs.right === params.right) || (inputs.left === params.right && inputs.right === params.left)))
          return fail(id, 'INVALID_PARAMS', 'Only a comparison of the same two results can be replaced.')
      }
      const diff = buildDiff(left, right, params.exact ?? false, params.context ?? 1, params.match, params.layout ?? 'unified')
      if (diff && diff.layout === 'entry' && diff.columnChanges.length > 2046) return fail(id, 'INVALID_PARAMS', 'These results share more than 2,046 columns, too many to show one row per entry.')
      if (!diff) return fail(id, 'INVALID_PARAMS', 'These results have no column names in common, so they cannot be compared.')
      if (diff.invalid) return fail(id, 'INVALID_PARAMS', diff.invalid)
      if (diff.keyTruncated) return fail(id, 'DIFF_KEY_TRUNCATED', diff.keyTruncated)
      const result = storeResult(diff.set, right.index)
      result.inputs = { left: params.left, right: params.right }
      result.diffIndex = diff.index
      const { set: _set, index: _index, ...counts } = diff
      return respond(id, { descriptor: describe(result), ...counts, approximate: false })
    }
    case 'results.pinBaseline': {
      const source = stored.get(params.resultId)
      if (!source) return missing(id, params.resultId)
      if (source.kind !== 'rows') return fail(id, 'INVALID_PARAMS', 'Only a query result table can be pinned as a baseline.')
      if (!source.complete) return fail(id, 'RESULT_OPEN', 'Pin a result after it finishes loading.')
      if (source.residence === 'remote') return fail(id, 'REMOTE_RESULT', 'Load this BigQuery result into memory before pinning it as a baseline.')
      if (pinnedBaselines.size >= maxPinnedBaselines) return fail(id, 'TOO_LARGE', `Maximum of ${maxPinnedBaselines} pinned baselines reached. Unpin one to pin another.`)
      const sourceBytes = heldBytes.get(source.resultId) ?? Math.max(4096, source.read * 256)
      const limit = baselineLimitBytes()
      if (baselineUsedBytes() + sourceBytes > limit) return fail(id, 'TOO_LARGE', 'Baseline memory limit reached. Unpin an existing baseline to make room.')
      const label = (params.label?.trim() || source.name || `Result ${source.index + 1}`).slice(0, 128)
      const cloned = storeResult({
        kind: 'rows', columns: source.columns, rowAt: source.rowAt, pageRows: source.pageRows,
        read: source.read, complete: true, name: label
      }, 0)
      heldBytes.set(cloned.resultId, sourceBytes)
      const createdAt = Date.now()
      pinnedBaselines.set(cloned.resultId, {
        resultId: cloned.resultId, label, rows: cloned.read, logicalBytes: sourceBytes, storedBytes: sourceBytes, state: 'raw', createdAt
      })
      detailPending = true
      reportMemory()
      return respond(id, {
        descriptor: { ...describe(cloned), bytesStored: sourceBytes },
        label, createdAt, sourceResultId: source.resultId,
        baselineUsedBytes: baselineUsedBytes(), baselineLimitBytes: limit
      })
    }
    case 'results.unpinBaseline': {
      const removed = pinnedBaselines.delete(params.resultId)
      if (removed) {
        stored.delete(params.resultId)
        heldBytes.delete(params.resultId)
        packedResults.delete(params.resultId)
        detailPending = true
        reportMemory()
      }
      return respond(id, { unpinned: removed, usedBytes: usedBytes(), baselineUsedBytes: baselineUsedBytes(), baselineLimitBytes: baselineLimitBytes() })
    }
    case 'results.renameBaseline': {
      const item = pinnedBaselines.get(params.resultId)
      if (!item) return missing(id, params.resultId)
      const next = params.label.trim().slice(0, 128)
      item.label = next
      const entry = stored.get(params.resultId)
      if (entry) entry.name = next
      detailPending = true
      reportMemory()
      return respond(id, { resultId: params.resultId, label: next })
    }
    case 'results.diffSeek': {
      // DiffSeekAsync: the next or previous change unit from a position, wrapping round, or a look-alike row's partner.
      const source = sourceOf(id, params.resultId, params.viewId)
      if (!source) return
      const index = stored.get(params.resultId).diffIndex
      if (!index) return fail(id, 'INVALID_PARAMS', "Only a comparison's changes can be sought.")
      const order = source.order ?? index.map((_, row) => row)
      const unitsAt = position => index[order[position]]?.units ?? 0
      const before = position => order.slice(0, position).reduce((sum, _, at) => sum + unitsAt(at), 0)
      const total = before(order.length)
      if (params.partnerOf !== undefined) {
        const partner = index[order[params.partnerOf]]?.partner ?? -1
        if (partner < 0) return respond(id, { none: true })
        const at = order.indexOf(partner)
        return respond(id, at < 0 ? { hidden: true } : { row: at, column: 0, index: before(at) + 1, total, rows: order.length })
      }
      const forward = params.direction === 'next', from = Math.max(-1, Math.min(params.from, order.length))
      const candidates = forward
        ? [...Array.from({ length: Math.max(0, order.length - from - 1) }, (_, k) => from + 1 + k), ...Array.from({ length: Math.min(from + 1, order.length) }, (_, k) => k)]
        : [...Array.from({ length: Math.max(0, from) }, (_, k) => from - 1 - k), ...Array.from({ length: Math.max(0, order.length - Math.max(from, 0)) }, (_, k) => order.length - 1 - k)]
      const found = candidates.find(position => unitsAt(position) > 0)
      if (found === undefined) return respond(id, { none: true })
      const cells = index[order[found]].cells
      return respond(id, { row: found, column: cells.length ? (forward ? cells[0] : cells.at(-1)) : 0, index: before(found) + (forward ? 1 : unitsAt(found)), total, rows: order.length })
    }
    case 'results.pivot': {
      const source = sourceOf(id, params.resultId, params.viewId)
      if (!source) return
      const result = stored.get(params.resultId)
      // Only a query's own rows, as SqlService.PivotAsync: never a pivot, a diff or a plan set.
      if ((result.kind ?? 'rows') !== 'rows') return fail(id, 'INVALID_PARAMS', "Only a query's results can be pivoted.")
      if (!result.complete) return fail(id, 'RESULT_OPEN', 'Pivot this result after it finishes loading.')
      // Before the pivot is built, as in SqlService: its one refusal here (too many column groups) comes from the build.
      if (await budgetStopped(id)) return
      const built = buildPivot(source, params)
      if (built.error) return fail(id, 'INVALID_PARAMS', built.error)
      const { set, ...counts } = built
      return respond(id, { descriptor: describe(storeResult(set, result.index)), ...counts })
    }
    case 'results.search': {
      const source = sourceOf(id, params.resultId, params.viewId)
      return source && respond(id, searchResult(source, params))
    }
    case 'results.rowBytes': {
      const source = sourceOf(id, params.resultId, params.viewId)
      if (!source) return
      const rows = available(source), end = Math.min(rows, params.firstRow + params.count)
      return respond(id, { firstRow: params.firstRow, bytes: Array.from({ length: Math.max(0, end - params.firstRow) }, (_, k) => rowBytesOf(source, params.firstRow + k)), rowsAvailable: rows, estimated: [] })
    }
    case 'results.profile': {
      // Profiling blocks this one thread. Send what is already written first, so a page read before it is not held back
      // (the real backend profiles off its frame loop).
      await new Promise(done => process.stdout.write('', done))
      const source = sourceOf(id, params.resultId, params.viewId)
      if (!source) return
      if (params.columns.some(column => isHidden(source.columns[column]))) return fail(id, 'INVALID_PARAMS', "The column is not one of the result's.")
      return respond(id, profileOf(source, params.columns))
    }
    case 'results.distinct': {
      const source = sourceOf(id, params.resultId, params.viewId)
      if (!source) return
      const result = stored.get(params.resultId)
      if (params.column >= result.columns.length || isHidden(result.columns[params.column])) return fail(id, 'INVALID_PARAMS', "The column is not one of the result's.")
      const keptView = params.keptViewId === undefined ? undefined : sourceOf(id, params.resultId, params.keptViewId)
      if (params.keptViewId !== undefined && !keptView) return
      result.snapshots ??= new Map()
      if (result.snapshots.size >= 24) return fail(id, 'TOO_LARGE', 'These results keep as many value lists as they can. Remove some column filters and try again.')
      const snapshot = snapshotOf(result, source, params.column, keptView)
      result.snapshots.set(snapshot.snapshotId, snapshot)
      return respond(id, snapshotSummary(snapshot))
    }
    case 'results.distinctRead': case 'results.distinctTick': {
      const result = stored.get(params.resultId)
      if (!result) return missing(id, params.resultId)
      const snapshot = result.snapshots?.get(params.snapshotId)
      if (!snapshot) return fail(id, 'VIEW_NOT_FOUND', "This column's value list was closed. Open the column's filter again.")
      if (method === 'results.distinctRead') return respond(id, readSnapshot(snapshot, params))
      if (snapshot.frozen) return fail(id, 'INVALID_PARAMS', "These values already filter the grid. Open the column's filter again to change them.")
      if (params.groups?.some(group => group >= snapshot.groups.length)) return fail(id, 'INVALID_PARAMS', "A value to tick is not one of the list's.")
      for (const group of params.all ? params.search === undefined ? snapshot.groups.map((_, at) => at) : matchesOf(snapshot, params.search) : params.groups ?? []) snapshot.ticks[group] = params.checked
      if (params.nulls !== undefined) snapshot.nullTicked = params.nulls
      return respond(id, ticksOf(snapshot))
    }
    case 'results.distinctClose': {
      const result = stored.get(params.resultId)
      let closed = 0
      for (const snapshotId of params.snapshotIds) if (result?.snapshots?.delete(snapshotId)) closed++
      return respond(id, { closed })
    }
    case 'results.viewClose': {
      const result = stored.get(params.resultId)
      let closed = 0
      for (const viewId of params.viewIds) if (result?.views?.delete(viewId)) closed++
      return respond(id, { closed })
    }
    case 'results.close': {
      let closed = 0
      for (const resultId of params.resultIds) if (stored.delete(resultId)) closed++
      // As the real backend does, the fall goes out as an event before the answer.
      for (const resultId of params.resultIds) { heldBytes.delete(resultId); packedResults.delete(resultId) }
      if (closed) reportMemory()
      return respond(id, { closed, usedBytes: usedBytes() })
    }
    // Load into memory as the real backend runs it: the result switches residence under a new revision (an EVENT), then
    // the summary names it. The fake's results are all in memory already; this only exercises main's handling.
    case 'results.remoteQuery': {
      const result = stored.get(params.resultId)
      if (!result) return missing(id, params.resultId)
      const descriptor = { ...describe(result), residence: 'memory', revision: 1, rowsTotal: available(result) }
      write(FrameKind.EVENT, id, 0, { type: 'resultSet.residence', descriptor })
      write(FrameKind.EVENT, id, 0, { type: 'resultSet.closed', descriptor })
      return respond(id, { resultSets: [descriptor], discardedResultSets: 0, messages: [info('The result was loaded into memory.')], recordsAffected: -1, elapsedMs: 1, status: 'completed', completedBatches: 1, totalBatches: 1, database: '', messagesTruncated: false, budget: summaryBudget(), completedAt: new Date().toISOString().replace('Z', '0000+00:00') })
    }
    // The job step editor's Parse (AG-6b): a misspelt SELECT is the one syntax error the fake knows.
    case 'language.parse': {
      const lines = String(params.text).split('\n'), line = lines.findIndex(text => /\bSELEC\b/i.test(text))
      return respond(id, { errors: line < 0 ? [] : [{ line: line + 1, column: lines[line].search(/\bSELEC\b/i) + 1, number: 102, message: "Incorrect syntax near 'SELEC'." }], truncated: false })
    }
  }
  const connection = workbenchConnections.get(params.connectionId)
  if (!connection) return fail(id, 'NOT_CONNECTED', 'Connect to a SQL Server first.')
  switch (method) {
    case 'bigquery.jobs.plan':
      if (connection.bigQuery && params.jobId === hintJob.jobId && params.location === hintJob.location
        && params.allUsers === false && params.statement === 'SELECT') {
        // This fixture loses its stage metadata between two explicit checks of the same job.
        if (connection.hintPlanRead) return respond(id, { ...hintJobPlan, stages: [], timeline: [] })
        connection.hintPlanRead = true
        return respond(id, hintJobPlan)
      }
      break
    case 'bigquery.jobs.get':
      if (connection.bigQuery && params.jobId === hintJob.jobId && params.location === hintJob.location)
        return respond(id, hintJobDetails)
      if (connection.bigQuery && params.location === hintJob.location && batchJobDetails(params.jobId))
        return respond(id, batchJobDetails(params.jobId))
      break
    case 'databases.list': return respond(id, await databaseRows())
    case 'scripting.script': return respond(id, { text: 'CREATE TABLE dbo.Orders (Id int);', database: params.targets[0].database ?? 'master', warnings: [], commands: 1, elapsedMs: 1 })
    // Object actions: Delete Object's row for the target, its DROP script, and one done step.
    case 'actions.describe':
      switch (params.dialog) {
        // Database Properties: a small user database with its options as tokens.
        case 'databaseProperties': return respond(id, { databaseProperties: {
          general: { name: params.target.name, status: 'ONLINE', standby: false, owner: 'sa', created: '2026-01-01T00:00:00.000', sizeMb: 16, users: 4, collation: 'Latin1_General_CI_AS' },
          options: { collation: 'Latin1_General_CI_AS', recoveryModel: 'FULL', compatibilityLevel: '160', containmentType: 'NONE', autoClose: 'false', readOnly: 'false', restrictAccess: 'MULTI_USER' },
          scoped: { maxDop: '0', maxDopForSecondary: 'PRIMARY' }, compatibilityLevels: [100, 110, 120, 130, 140, 150, 160], collations: ['Latin1_General_CI_AS'], logins: ['sa'],
          files: [], filesTruncated: false, filegroups: [], filegroupsTruncated: false,
          server: { level: 16, sysadmin: true, filestreamLevel: 0, pathSeparator: '\\', edition: 3, containedAuthentication: false }, sessions: 0
        }, elapsedMs: 1 })
        // The table designer: the database's schemas and default filegroup.
        // The job document: the job's model, or New Job's (with the jobs Copy an existing job picks from).
        case 'agentJob': {
          const value = agentJobDocument(params)
          // As the backend answers a job msdb no longer has: an error in the result, not a failed request.
          return respond(id, value ?? { elapsedMs: 1, error: { code: 'NOT_FOUND', message: `The job ${params.target.name} no longer exists.`, retryable: false } })
        }
        case 'agentAlert': return respond(id, agentAlertDocument(params))
        case 'agentOperator': return respond(id, agentOperatorDocument(params))
        case 'agentOperators': return respond(id, agentOperatorsGrid())
        // Job categories with how many jobs each holds (Filter by category, Change category).
        case 'agentJobCategories': return respond(id, { agentJobCategories: { categories: agentJobCategoryNames().map(name => ({ name, jobs: agentTreeJobs().filter(job => job.category === name).length })) }, elapsedMs: 1 })
        // The Schedules document and the job document's Schedules section (AG-6c).
        case 'agentSchedules': return respond(id, agentSchedulesDescribe(params))
        case 'agentProxy': return respond(id, agentProxyDocument(params))
        case 'credential': return respond(id, credentialDocument(params))
        case 'agentProperties': return respond(id, {
          agentProperties: {
            settings: { sqlserverRestart: true, monitorAutostart: true, historyMaxRows: 1000, historyMaxRowsPerJob: 100, autoStart: true, startupAccount: 'NT Service\\SQLSERVERAGENT', errorLogFile: 'D:\\MSSQL\\Log\\SQLAGENT.OUT', errorLoggingLevel: 3 },
            serverNow: '2026-11-26T14:30:00', serverOffsetMinutes: 0,
            history: {
              total: 984, recent: 700, jobsTruncated: false,
              jobs: [{ name: 'Backup', rows: 600, recent: 672 }, { name: 'Nightly', rows: 360, recent: 28 }, { name: 'Purge', rows: 24, recent: 0 }],
              ages: [{ days: 0, rows: 120 }, { days: 3, rows: 350 }, { days: 30, rows: 400 }, { days: 90, rows: 114 }]
            }
          },
          elapsedMs: 1
        })
        case 'tableDesigner': return respond(id, { tableDesigner: { database: params.target.name, band: 16, schemas: ['dbo', 'sales'], schemasTruncated: false, defaultSchema: 'dbo', defaultFilegroup: 'PRIMARY', canCreate: true }, elapsedMs: 1 })
        case 'tableProperties': return respond(id, {
          tableProperties: {
            general: { name: params.target.name ?? 'Orders', schema: params.target.schema ?? 'dbo', created: '2024-01-02T03:04:05.000', modified: '2024-02-03T04:05:06.000', systemObject: false, ansiNulls: true, replicated: false, lockEscalation: 'TABLE', memoryOptimized: false, fileTable: false, external: false, id: 901 },
            storage: { rowCount: 3, dataSpaceKb: 16, indexSpaceKb: 8, compression: 'NONE', filegroup: 'PRIMARY', partitioned: false, partitions: [{ number: 1, rows: 3, compression: 'NONE', filegroup: 'PRIMARY' }], partitionsTruncated: false },
            changeTracking: { databaseEnabled: true, enabled: false, trackColumnsUpdated: false, primaryKey: true },
            permissions: [], permissionsTruncated: false, securityPredicates: [], securityPredicatesTruncated: false,
            extendedProperties: [], extendedPropertiesTruncated: false, level: 16
          },
          elapsedMs: 1
        })
        default: return respond(id, { deleteTarget: { name: [params.target.schema, params.target.name].filter(Boolean).join('.'), type: 'Table', owner: 'dbo', warnings: [], dependentsTruncated: false }, elapsedMs: 1 })
      }
    case 'actions.script':
      switch (params.action) {
        case 'createTable': return respond(id, { text: `CREATE TABLE ${params.design.schema}.${params.design.name}\r\n\t(\r\n\t)  ON [PRIMARY]\r\nGO\r\n`, database: params.target.name, warnings: [] })
        case 'agentJob': return respond(id, { text: `USE [msdb]
GO
BEGIN TRANSACTION
DECLARE @ReturnCode INT
SELECT @ReturnCode = 0
EXEC @ReturnCode = msdb.dbo.sp_update_job @job_name=N'${params.target.name ?? params.agentJob.name}'
IF (@@ERROR <> 0 OR @ReturnCode <> 0) GOTO QuitWithRollback
COMMIT TRANSACTION
GOTO EndSave
QuitWithRollback:
    IF (@@TRANCOUNT > 0) ROLLBACK TRANSACTION
EndSave:
GO
`, database: 'msdb', warnings: [] })
        case 'agentAlert':
        case 'agentOperator': return respond(id, { text: 'USE [msdb]\nGO\nEXEC msdb.dbo.sp_update_alert @name = N\'Severity 017\'\nGO\n', database: 'msdb', warnings: [] })
        // The proxy and Credential documents' scripts write <secret>; the request never carries one.
        case 'agentProxy': return respond(id, { text: `USE [msdb]\nGO\nEXEC msdb.dbo.sp_${params.target.kind === 'agent' ? 'add' : 'update'}_proxy @proxy_name=N'${params.agentProxy.name ?? params.target.name}'\nGO\n`, database: 'msdb', warnings: [] })
        case 'credential': return respond(id, { text: `USE [master]\nGO\n${params.target.kind === 'server' ? 'CREATE' : 'ALTER'} CREDENTIAL [${params.credential.name ?? params.target.name}] WITH IDENTITY = N'${params.credential.identity}', SECRET = <secret>\nGO\n`, database: 'master', warnings: [] })
        case 'agentProperties': return respond(id, { text: "USE [msdb]\nGO\nEXEC msdb.dbo.sp_set_sqlagent_properties @monitor_autostart = 1\nGO\n", database: 'msdb', warnings: [] })
        case 'properties': return respond(id, { text: `USE [master]\r\nGO\r\nALTER DATABASE [${params.target.name}] SET RECOVERY SIMPLE WITH NO_WAIT\r\nGO\r\n`, database: 'master', warnings: [] })
        case 'queryStoreForcePlan': return respond(id, { text: `-- Force Query Store plan ${params.planId} for query ${params.queryId} in database ${params.target.name}\nEXEC sys.sp_query_store_force_plan @query_id = ${params.queryId}, @plan_id = ${params.planId};\n`, database: params.target.name, warnings: [] })
        case 'queryStoreUnforcePlan': return respond(id, { text: `-- Unforce Query Store plan ${params.planId} for query ${params.queryId} in database ${params.target.name}\nEXEC sys.sp_query_store_unforce_plan @query_id = ${params.queryId}, @plan_id = ${params.planId};\n`, database: params.target.name, warnings: [] })
        case 'queryStoreRemovePlan': return respond(id, { text: `-- Remove Query Store plan ${params.planId} for query ${params.queryId} in database ${params.target.name}\nEXEC sys.sp_query_store_remove_plan @plan_id = ${params.planId};\n`, database: params.target.name, warnings: [] })
        default: return respond(id, { text: 'DROP TABLE [dbo].[Orders]', database: params.target.database ?? 'master', warnings: [] })
      }
    // Progress EVENTs as a long step's STATS sends them, at once: main pushes step 0's first at once, holds its second (inside its
    // 250 ms) until step 1 replaces it, and drops the out-of-range one.
    case 'actions.execute':
      if (params.action === 'agentJob') return respond(id, await agentJobSave(params))
      if (params.action === 'agentSchedule') return respond(id, agentScheduleSave(params))
      if (params.action === 'agentProxy') return respond(id, agentProxySave(params))
      if (params.action === 'credential') return respond(id, credentialSave(params))
      if (params.action === 'agentProperties') return respond(id, { steps: [{ status: 'done', title: params.agentPurge ? 'Delete old job history' : 'Save SQL Server Agent properties' }], messages: params.agentPurge ? ['400 history entries purged.'] : [], elapsedMs: 1 })
      if (params.target?.kind === 'agentJob') return respond(id, agentJobVerb(params))
      if (params.action === 'deleteJobHistory') return respond(id, agentDeleteHistory(params))
      if (params.action === 'recycleAgentErrorLog') return respond(id, agentRecycleErrorLog())
      if (params.action === 'recycleServerErrorLog') return respond(id, serverRecycleErrorLog())
      if (params.action === 'queryStoreForcePlan' || params.action === 'queryStoreUnforcePlan' || params.action === 'queryStoreRemovePlan') {
        return respond(id, { steps: [{ status: 'done', title: `${params.action} plan ${params.planId}` }], messages: [], elapsedMs: 5 })
      }
      if (params.action === 'agentAlert' || params.action === 'agentOperator' || params.action === 'notifyOperator' || params.action === 'addRecommendedAlerts') return respond(id, agentObjectSave(params))
      for (const [step, percent] of [[0, 25], [0, 100], [0, 101], [1, 40]]) write(FrameKind.EVENT, id, 0, { type: 'action.progress', step, percent })
      return respond(id, { steps: [{ status: 'done', title: 'Drop the object' }], messages: [], elapsedMs: 1 })
    case 'tables.columns': return respond(id, { columns: [{ name: 'Id', dataType: 'int' }, { name: 'CustomerName', dataType: 'nvarchar' }], truncated: false })
    case 'explorer.children': return respond(id, await explorerChildren(params))
    // Peek's card on dbo.Orders from a query editor (Ctrl+hover, Alt+F12): a table's facts; its script comes from scripting.script.
    case 'explorer.peek': return respond(id, { facts: { schema: params.target.schema ?? null, created: '2024-01-02T03:04:05', modified: '2024-02-03T04:05:06', rowCount: 3 }, elapsedMs: 1 })
    case 'explorer.cancel': return respond(id, { cancelled: 0 })
    case 'explorer.index': {
      const event = value => process.stdout.write(encodeFrame(FrameKind.EVENT, id, 0, encodeControl(value)))
      event({ type: 'explorer.index.progress', done: 0, total: 1, objects: 0 })
      event({ type: 'explorer.index.progress', done: 1, total: 1, objects: searchObjects.length })
      indexedConnections.add(params.connectionId)
      indexStoreSaved.add(params.connectionId)
      reportIndexMemory()
      return respond(id, { status: indexStatus(params.definitions !== false), elapsedMs: 2 })
    }
    case 'explorer.search': return respond(id, searchFixture(params))
    case 'explorer.search.more': return respond(id, { hits: [], patches: [], totalAdded: 0, partial: false, done: true, elapsedMs: 0, unitsDone: 0, unitsTotal: 0 })
    case 'explorer.search.close': return respond(id, { closed: false })
    case 'ssis.describe': return ssisDescribe(id, params)
    case 'ssis.execution': return ssisExecution(id, params)
    case 'ssis.packageRuns': return ssisPackageRunsOf(id, params)
    case 'activity.details': return respond(id, activityDetails(params))
    case 'activity.kill': return respond(id, activityKill(params))
    case 'activity.sessionPlan': return respond(id, activitySessionPlan(params))
    case 'activity.bufferPoolSnapshot': return respond(id, activityBufferPoolSnapshot())
    case 'queryStore.query': return respond(id, queryStoreFixture(params))
    case 'deadlocks.list': return respond(id, deadlocksList(params))
    case 'deadlocks.get': return respond(id, deadlocksGet(params))
    // SQL Server Agent's capability read: a sysadmin on Windows with Agent XPs on, in no Agent role (sysadmin is dbo in msdb).
    case 'agent.historyMessage': return respond(id, agentHistoryMessage(params))
    case 'agent.errorLogs': {
      const list = params?.source === 'server' ? serverErrorLogs : agentErrorLogs
      return respond(id, { logs: list.map((log, archive) => ({ archive, date: log.date, bytes: log.rows.length * 120 })), archives: true, elapsedMs: 1 })
    }
    case 'agent.profile': return respond(id, { profile: { platform: 'windows', engineEdition: 3, msdbAccess: true, sysadmin: true, userRole: false, readerRole: false, operatorRole: false, purgeHistory: true, serverServices: true, sessions: true, alterAnyCredential: true, clustered: false, agentXps: true, databaseMailXps: false, databaseMail: true }, elapsedMs: 1 })
    case 'ssis.execute':
      if (params.action.verb === 'executePackage' && await controlled('ssis-after-dispatch-loss', true))
        return fail(id, 'CONNECTION_LOST', 'Connection closed after Start was sent.')
      return respond(id, ssisExecute(params))
    case 'query.execute': {
      // As the real backend's crash handler does: a best-effort GOAWAY, then exit 70.
      if (await controlled('crash-next', true)) return exitAfter(encodeFrame(FrameKind.GOAWAY, 0, 0, encodeControl({ code: 'BACKEND_CRASH', message: 'The SQL backend failed unexpectedly (Exception).' })), 70)
      if (params.readOnly && /^\s*(DROP|TRUNCATE|DELETE|UPDATE|INSERT|MERGE|ALTER|CREATE|EXEC(?:UTE)?|CALL)\b/im.test(String(params.sql ?? ''))) {
        return fail(id, 'READ_ONLY_VIOLATION', 'Execution refused: tab is locked in Read-Only mode.')
      }
      beginQuery(params.sessionId)
      const hint = runHintFixture(params, connection.bigQuery, column)
      if (hint) {
        const previous = hintSessions.get(params.sessionId)
        if (params.runHints.session === 'reuse' &&
            (previous?.connectionId !== params.connectionId || previous.epoch !== params.runHints.contextEpoch))
          return fail(id, 'STALE', 'The query hint session changed.')
        if (!connection.bigQuery) {
          runInSession(params)
          write(FrameKind.EVENT, id, 0, { type: 'session.opened', ...probe(params.sessionId) })
        }
        if (params.includeActualPlan && !connection.bigQuery) {
          const sample = params.database === 'AppData' && params.sql.replaceAll('\r\n', '\n') === hintSamples.sqlserver
          const plan = { columns: [{ ...column('Microsoft SQL Server 2005 XML Showplan', 'xml'), role: 'plan' }],
            rows: [[sample ? hintActualPlan.xml : fixturePlanXml]], kind: 'executionPlan' }
          hint.patch.planSets = [describe(storeResult(plan, 0))]
        }
        const result = summary(id, params.database ?? params.dataset ?? '', hint.sets, { ...hint.patch, ...connection.bigQuery ? {} : probe(params.sessionId) })
        if (!hint.proof) return respond(id, result)
        if (!params.noSession) hintSessions.set(params.sessionId, { connectionId: params.connectionId, epoch: hint.proof.contextEpoch })
        const runProof = hint.proof.parts
          ? { ...hint.proof, parts: hint.proof.parts.map(part => ({ ...part, resultId: result.resultSets[part.index].resultId })) }
          : { ...hint.proof, resultId: result.resultSets[0]?.resultId }
        return respond(id, { ...result, runProof })
      }
      runInSession(params)
      write(FrameKind.EVENT, id, 0, { type: 'session.opened', ...probe(params.sessionId) })
      if (directive) return runDirective(id, params, directive)
      if (params.sql.includes('WAIT_FOR_CANCEL')) { waitingScripts.set(params.queryId, { id, database: params.database, sessionId: params.sessionId }); return }
      const fixture = Object.keys(fixtures).find(name => params.sql.includes(name))
      if (fixture) return respond(id, { ...await fixtures[fixture](id, params), ...probe(params.sessionId) })
      return respond(id, summary(id, params.database, [{ columns: [column('server', 'nvarchar'), column('generation', 'int'), column('database', 'nvarchar')], rows: [[connection.server, String(generation), params.database]] }], { ...probe(params.sessionId), ...await controlled('report-transactions') ? transactionsOf(params.sessionId) : {} }))
    }
  }
  return fail(id, 'METHOD_NOT_FOUND', 'The fake backend does not know ' + method + '.')
}
