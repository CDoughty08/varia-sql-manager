import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DiagnosticsRing, diagnosticsLimits, formatDiagnosticsReport, sanitizeErrorForDiagnostics } from '../src/shared/diagnostics'
import { MainDiagnostics } from '../src/main/diagnostics'
import { clearUnexpectedErrors, getUnexpectedErrors, onUnexpectedError } from '../src/renderer/src/core/errors'
import { workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
  clearUnexpectedErrors()
  vi.restoreAllMocks()
})

describe('in-memory diagnostics ring and sanitization', () => {
  it('bounds ring capacity with FIFO eviction and counts dropped entries', () => {
    const ring = new DiagnosticsRing<number>(3)
    ring.push(1); ring.push(2); ring.push(3)
    expect(ring.entries()).toEqual([1, 2, 3])
    expect(ring.dropped).toBe(0)
    ring.push(4); ring.push(5)
    expect(ring.entries()).toEqual([3, 4, 5])
    expect(ring.size).toBe(3)
    expect(ring.dropped).toBe(2)
    ring.clear()
    expect(ring.entries()).toEqual([])
    expect(ring.dropped).toBe(0)
  })

  it('never captures SQL text, object names, values, credentials, connection strings, or user home paths', () => {
    const secretSql = 'SELECT secret_ssn FROM dbo.PayrollSecrets WHERE salary = 999999'
    const connStr = 'Server=prod-sql.corp.internal;Database=HR;User ID=sa;Password=SuperSecretPassword123!;TrustServerCertificate=True'
    const jwt = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhZG1pbiJ9.signature'
    const error = Object.assign(new TypeError(`Failed running "${secretSql}" on ${connStr} Bearer ${jwt}`), {
      code: 'BACKEND_LOST',
      stack: [
        `TypeError: Failed running "${secretSql}" on ${connStr} Bearer ${jwt}`,
        '    at SELECT secret_ssn FROM dbo.Payroll WHERE id = 42',
        '    at line 5 near dbo.Secret (prod-sql.corp)',
        '    at SELECT a FROM dbo.Secret:1:2',
        '    at runQuery (C:\\Users\\AliceSecret\\Projects\\varia\\src\\renderer\\src\\services\\queries.ts:42:13)',
        '    at handlePasswordToken (file:///Users/BobPrivate/varia/out/renderer/assets/index-abc.js?token=secret123:10:5)',
        '    at Object.exec (/home/carol/work/custom-helper.js:99:1)',
        '    at boot (/Users/alice/src/private-client/out/main/index.js:10:2)',
        '    at async app://varia/assets/main.js#secret=abc:1:20',
        '    at Array.forEach (<anonymous>)'
      ].join('\n')
    })

    const sanitized = sanitizeErrorForDiagnostics(error)
    expect(sanitized.name).toBe('TypeError')
    expect(sanitized.code).toBe('BACKEND_LOST')
    expect(sanitized.stack).toEqual([
      'at runQuery (src/services/queries.ts:42:13)',
      'at <redacted> (out/renderer/assets/index-abc.js:10:5)',
      'at Object.exec (custom-helper.js:99:1)',
      'at boot (out/main/index.js:10:2)',
      'at async assets/main.js:1:20',
      'at Array.forEach (<anonymous>)'
    ])
    const serialized = JSON.stringify(sanitized)
    for (const forbidden of ['SELECT', 'PayrollSecrets', 'Payroll', 'Secret', '999999', 'prod-sql', 'SuperSecretPassword123', jwt, 'AliceSecret', 'BobPrivate', 'carol', 'secret123', 'private-client']) {
      expect(serialized).not.toContain(forbidden)
    }

    // Non-Error rejected values (like a raw string containing a connection string) record only their JS type.
    const rejectedString = sanitizeErrorForDiagnostics(connStr)
    expect(rejectedString).toEqual({ name: 'NonError(string)', stack: [] })
    expect(JSON.stringify(rejectedString)).not.toContain('prod-sql')
    expect(JSON.stringify(rejectedString)).not.toContain('SuperSecretPassword123')
  })

  it('caps stack frames and frame line lengths', () => {
    const frames = Array.from({ length: 30 }, (_, index) => `    at frame${index} (src/renderer/src/${'a'.repeat(200)}/file${index}.ts:${index}:1)`)
    const error = new Error('sensitive message')
    error.stack = ['Error: sensitive message', ...frames].join('\n')
    const sanitized = sanitizeErrorForDiagnostics(error)
    expect(sanitized.stack).toHaveLength(diagnosticsLimits.maxStackFrames)
    for (const frame of sanitized.stack) expect(frame.length).toBeLessThanOrEqual(diagnosticsLimits.maxFrameChars)
  })

  it('records fixed-format main events, deduplicates late-stderr backend updates, and skips manual/reload restarts', () => {
    let tick = 0
    const diagnostics = new MainDiagnostics(4, () => `2026-12-06T00:00:0${tick++}.000Z`)
    diagnostics.recordUnhandledRejection(new RangeError('Server=secret;Password=pw'))
    diagnostics.recordRendererGone('event', { reason: 'crashed', exitCode: -1 })
    diagnostics.recordRendererGone('watchdog')
    // Manual and reload restarts are not unexpected losses.
    diagnostics.recordBackendState({ status: 'restarting', generation: 1, retryInMs: 0, lost: { generation: 1, reason: 'manual', connections: 1, queries: 0 } })
    diagnostics.recordBackendState({ status: 'restarting', generation: 2, retryInMs: 0, lost: { generation: 2, reason: 'reload', connections: 1, queries: 0 } })
    // Unexpected crash is recorded once even when late stderr updates details.
    diagnostics.recordBackendState({ status: 'restarting', generation: 3, retryInMs: 0, lost: { generation: 3, reason: 'crash', connections: 2, queries: 1 }, details: 'd1' })
    diagnostics.recordBackendState({ status: 'restarting', generation: 3, retryInMs: 0, lost: { generation: 3, reason: 'crash', connections: 2, queries: 1 }, details: 'd2' })
    // Fifth distinct event evicts the oldest entry (ring capacity = 4).
    diagnostics.recordBackendState({ status: 'failed', reason: 'crashLoop', message: 'stopped', details: 'd3', lost: { generation: 4, reason: 'exit', connections: 0, queries: 0 } })

    const snapshot = diagnostics.snapshot({ appVersion: '0.10.1', backend: 'Status: failed (crashLoop)' })
    expect(snapshot.dropped).toBe(1)
    expect(snapshot.events).toHaveLength(4)
    expect(snapshot.events.map(event => event.kind)).toEqual(['renderer.gone', 'renderer.gone', 'backend.loss', 'backend.loss'])
    expect(snapshot.events[0]).toMatchObject({ kind: 'renderer.gone', source: 'event', reason: 'crashed', exitCode: -1 })
    expect(snapshot.events[1]).toMatchObject({ kind: 'renderer.gone', source: 'watchdog' })
    expect(snapshot.events[2]).toMatchObject({ kind: 'backend.loss', generation: 3, status: 'restarting', reason: 'crash', connections: 2, queries: 1 })
    expect(snapshot.events[3]).toMatchObject({ kind: 'backend.loss', generation: 4, status: 'failed', reason: 'crashLoop' })
    expect(JSON.stringify(snapshot)).not.toContain('Password=pw')
  })

  it('captures renderer onUnexpectedError into a bounded sanitized ring without writing to disk', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    for (let i = 0; i < diagnosticsLimits.maxEvents + 5; i++) {
      onUnexpectedError(new Error(`SELECT secret_${i} FROM dbo.Users WHERE pwd='abc'`))
    }
    const collected = getUnexpectedErrors()
    expect(collected.entries).toHaveLength(diagnosticsLimits.maxEvents)
    expect(collected.dropped).toBe(5)
    expect(JSON.stringify(collected)).not.toContain('SELECT')
    expect(JSON.stringify(collected)).not.toContain('dbo.Users')
    expect(JSON.stringify(collected)).not.toContain('abc')

    // Zero disk writes: diagnostics modules never import fs.
    for (const file of ['src/shared/diagnostics.ts', 'src/main/diagnostics.ts', 'src/renderer/src/core/errors.ts']) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/node:fs|from ['"]fs['"]/)
    }
  })

  it('formats and copies diagnostics through Help › Copy Diagnostics', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    onUnexpectedError(new TypeError('sensitive query SELECT * FROM dbo.Secret'))
    fixture.api.getDiagnostics.mockResolvedValueOnce({
      ok: true,
      value: {
        appVersion: '0.10.1',
        electronVersion: '45.0.0',
        nodeVersion: '24.0.0',
        platform: 'win32',
        arch: 'x64',
        backend: 'Status: ready\nGeneration: 2',
        events: [{ at: '2026-12-06T00:00:00.000Z', kind: 'backend.loss', generation: 1, status: 'restarting', reason: 'crash', connections: 1, queries: 0 }],
        dropped: 0
      }
    })
    await fixture.commands.execute('help.copyDiagnostics', undefined, 'menu')
    expect(fixture.api.getDiagnostics).toHaveBeenCalledTimes(1)
    expect(fixture.api.writeClipboardText).toHaveBeenCalledTimes(1)
    const copied = fixture.api.writeClipboardText.mock.calls[0]![0]
    expect(copied).toContain('Varia SQL Manager Diagnostics')
    expect(copied).toContain('App version: 0.10.1')
    expect(copied).toContain('backend.loss: generation=1, status=restarting, reason=crash')
    expect(copied).toContain('TypeError')
    expect(copied).not.toContain('SELECT * FROM dbo.Secret')

    // Report length is strictly bounded.
    const huge = formatDiagnosticsReport({
      appVersion: '0.10.1', electronVersion: '45', nodeVersion: '24', platform: 'linux', arch: 'x64',
      backend: 'x'.repeat(diagnosticsLimits.maxReportChars + 500), events: [], dropped: 0
    }, { entries: [] })
    expect(huge.length).toBeLessThanOrEqual(diagnosticsLimits.maxReportChars)
    expect(huge).toContain('truncated to limit')

    // Main wires unhandledRejection, render-process-gone, backend.onState, backend/ssisHost errors, and varia:diagnostics-get.
    const main = readFileSync('src/main/index.ts', 'utf8')
    expect(main).toContain("process.on('unhandledRejection', reason => { diagnostics.recordUnhandledRejection(reason) })")
    expect(main).toContain("diagnostics.recordRendererGone('event', details)")
    expect(main).toContain('diagnostics.recordBackendState(state)')
    expect(main).toContain("diagnostics.recordBackendError('backend', event)")
    expect(main.match(/diagnostics\.recordBackendError\('ssisHost', event\)/g)?.length).toBe(2)
    expect(main).toContain("handle('varia:diagnostics-get',")
  })

  it('records sanitized backend and ssisHost unexpected errors while ignoring normal user errors and sensitive text', () => {
    let tick = 0
    const diagnostics = new MainDiagnostics(8, () => `2026-12-08T00:00:0${tick++}.000Z`)
    // Normal SQL/user/cancellation errors are ignored.
    diagnostics.recordBackendError('backend', { method: 'query.execute', code: 'SQL_ERROR' })
    diagnostics.recordBackendError('backend', { method: 'query.execute', code: 'CANCELLED' })
    diagnostics.recordBackendError('backend', { method: 'ssisStudio.loadPackageGraph', code: 'NOT_FOUND' })
    // Unexpected backend & ssisHost failures are captured with method, code, and safe exception summary only.
    diagnostics.recordBackendError('backend', {
      method: 'ssisStudio.loadPackageGraph',
      code: 'BACKEND_ERROR',
      exception: 'System.InvalidOperationException (0x80131509) > System.Xml.XmlException (0x80131940)'
    })
    diagnostics.recordBackendError('ssisHost', {
      method: 'ssisHost.winforms.open',
      code: 'HOST_UNAVAILABLE'
    })
    // Smuggled sensitive strings (with or without punctuation/keywords) in exception/method are dropped cleanly.
    diagnostics.recordBackendError('backend', {
      method: 'bad method with SELECT * FROM dbo.Secret',
      code: 'BACKEND_ERROR',
      exception: 'Server=prod-sql.corp;Password=SuperSecret123!'
    })
    diagnostics.recordBackendError('backend', {
      method: 'ssisStudio.loadPackageGraph',
      code: 'BACKEND_ERROR',
      exception: 'Server prod-sql.corp:1433, User admin, SELECT id FROM dbo.Payroll'
    })

    const snapshot = diagnostics.snapshot({ appVersion: '0.11.1', backend: 'Status: ready' })
    expect(snapshot.events).toHaveLength(4)
    expect(snapshot.events[0]).toMatchObject({
      kind: 'backend.error',
      source: 'backend',
      method: 'ssisStudio.loadPackageGraph',
      code: 'BACKEND_ERROR',
      exception: 'System.InvalidOperationException (0x80131509) > System.Xml.XmlException (0x80131940)'
    })
    expect(snapshot.events[1]).toMatchObject({
      kind: 'backend.error',
      source: 'ssisHost',
      method: 'ssisHost.winforms.open',
      code: 'HOST_UNAVAILABLE'
    })
    expect(snapshot.events[2]).toEqual({
      at: '2026-12-08T00:00:02.000Z',
      kind: 'backend.error',
      source: 'backend',
      method: 'unknown',
      code: 'BACKEND_ERROR'
    })
    expect(snapshot.events[3]).toEqual({
      at: '2026-12-08T00:00:03.000Z',
      kind: 'backend.error',
      source: 'backend',
      method: 'ssisStudio.loadPackageGraph',
      code: 'BACKEND_ERROR'
    })

    const report = formatDiagnosticsReport(snapshot, { entries: [] })
    expect(report).toContain('backend.error: source=backend, method=ssisStudio.loadPackageGraph, code=BACKEND_ERROR, exception=System.InvalidOperationException (0x80131509) > System.Xml.XmlException (0x80131940)')
    expect(report).toContain('backend.error: source=ssisHost, method=ssisHost.winforms.open, code=HOST_UNAVAILABLE')
    expect(report).not.toContain('SuperSecret123')
    expect(report).not.toContain('dbo.Secret')
    expect(report).not.toContain('dbo.Payroll')
    expect(report).not.toContain('prod-sql')
  })
})
