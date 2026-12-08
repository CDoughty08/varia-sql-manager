import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FrameKind, FrameParser, encodeFrame } from '../src/shared/ipc/wire/frames'
import { encodeControl } from '../src/shared/ipc/wire/msgpack'
import { PROTOCOL_VERSION } from '../src/shared/ipc/wire/protocol'
import { ssisHostMethodPolicies, ssisHostMethods } from '../src/shared/ssis-host/methods'
import { SsisHostConnection } from '../src/main/ssis-host/connection'
import { runWillQuitShutdown } from '../src/main/ssis-host/shutdown'
import { SsisHostSupervisor, validateSsisHostResult } from '../src/main/ssis-host/supervisor'
import { SsisExecutionRouter, type ISsisExecutionProvider } from '../src/main/ssis-studio/execution-router'
import {
  RemoteWinFormsClient,
  SsisRemoteWinFormsUntrustedError,
  buildSanitizedRdpFile,
  resolveRdpClientLaunchSpec,
  writeHardenedTempRdpFile,
  type RdpProcessLike,
  type RemoteWinFormsClientDeps
} from '../src/main/ssis-studio/remote-winforms-client'
import type { SsisRemoteWinFormsEvent } from '../src/shared/ssis-studio/remote-winforms'
import RemoteExtensionEditorModal from '../src/renderer/src/ssis-studio/RemoteExtensionEditorModal'
import RemoteWinFormsModal, {
  applyRemoteWinFormsEvent,
  bootstrapRemoteWinFormsSessionFromEvent,
  decodeBase64TileBytes,
  drainTileBatchesToCanvas,
  drawTileToCanvas,
  type RemoteWinFormsSessionView
} from '../src/renderer/src/ssis-studio/RemoteWinFormsModal'

const mockSidecarScript = resolve('tests/fixtures/ssis-host-mock.mjs')
const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

function makeFakeSessionDeps(appliedXmls: string[] = []): RemoteWinFormsClientDeps['session'] {
  return {
    resolvePackageTarget: (packageId: string) => ({
      packageId,
      projectId: 'proj-1',
      canonicalRoot: '/workspace/etl',
      canonicalPath: '/workspace/etl/Sales.dtsx',
      relativePath: 'Sales.dtsx',
      targetServerVersion: 'SQLServer2022' as const
    }),
    invokeBackend: vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'ssisStudio.readPackageXml') {
        return {
          packageName: 'Sales.dtsx',
          packageXml: '<DTS:Executable></DTS:Executable>',
          cleanGitMode: true
        }
      }
      if (method === 'ssisStudio.applyPackageXml') {
        if (typeof params.packageXml === 'string') appliedXmls.push(params.packageXml)
        return { executableCount: 4 }
      }
      throw new Error(`Unexpected backend method: ${method}`)
    }) as never,
    updatePackageMetadata: vi.fn()
  }
}

describe('PR 8B-3 — Tier 2A Protocol, Sensitive Frame Zeroing & Canvas Player', () => {
  it('enforces sensitive policies and strict Zod result validation for input, clipboard, resize, and open', () => {
    expect(ssisHostMethodPolicies['ssisHost.winforms.open'].sensitive).toBe(true)
    expect(ssisHostMethodPolicies['ssisHost.winforms.open'].sensitiveResponse).toBe(true)
    expect(ssisHostMethodPolicies['ssisHost.winforms.open'].sensitiveEvents).toBe(true)
    expect(ssisHostMethodPolicies['ssisHost.winforms.input'].sensitive).toBe(true)
    expect(ssisHostMethodPolicies['ssisHost.winforms.input'].sensitiveResponse).toBeUndefined()
    expect(ssisHostMethodPolicies['ssisHost.winforms.clipboard'].sensitive).toBe(true)
    expect(ssisHostMethodPolicies['ssisHost.winforms.clipboard'].sensitiveResponse).toBe(true)
    expect(ssisHostMethodPolicies['ssisHost.winforms.resize'].sensitive).toBeUndefined()

    expect(validateSsisHostResult('ssisHost.winforms.input', { accepted: true, active: true, screenX: -1200, screenY: -40 }))
      .toEqual({ accepted: true, active: true, screenX: -1200, screenY: -40 })
    expect(validateSsisHostResult('ssisHost.winforms.clipboard', { ok: true, active: true, action: 'get', text: 'abc', truncated: false }))
      .toEqual({ ok: true, active: true, action: 'get', text: 'abc', truncated: false })
    expect(validateSsisHostResult('ssisHost.winforms.resize', { resized: true, active: true, width: 1024, height: 768 }))
      .toEqual({ resized: true, active: true, width: 1024, height: 768 })

    expect(() => validateSsisHostResult('ssisHost.winforms.input', { accepted: true, active: true, extra: 1 })).toThrow()
    expect(() => validateSsisHostResult('ssisHost.winforms.resize', { resized: true, active: true, width: 99999, height: 768 })).toThrow()
  })

  it('zeroes FrameKind.EVENT tile bodies for ssisHost.winforms.open and exercises off-STA input/clipboard/resize over mock sidecar', async () => {
    // 1. Verify SsisHostConnection zeroes FrameKind.EVENT bodies for ssisHost.winforms.open (sensitiveEvents: true)!
    const proc = new EventEmitter() as EventEmitter & {
      pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null
      stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: () => boolean
    }
    proc.pid = 51515
    proc.exitCode = null
    proc.signalCode = null
    proc.stdin = new PassThrough()
    proc.stdout = new PassThrough()
    proc.stderr = new PassThrough()
    proc.kill = () => { proc.exitCode = 0; proc.emit('close', 0, null); return true }
    queueMicrotask(() => proc.emit('spawn'))

    const parser = new FrameParser({ maxBody: 4 * 1024 * 1024, direction: 'toBackend' })
    let openReqId = 0
    proc.stdin.on('data', (chunk: Buffer) => {
      for (const frame of parser.push(chunk)) {
        if (frame.kind === FrameKind.HELLO) {
          proc.stdout.write(encodeFrame(FrameKind.HELLO, 0, 0, encodeControl({
            version: PROTOCOL_VERSION,
            generation: 1,
            pid: proc.pid,
            runtime: '.NET Framework 4.8',
            platform: 'Windows',
            arch: 'x64',
            maxFrameBytes: 4 * 1024 * 1024,
            methods: [...ssisHostMethods]
          })))
        } else if (frame.kind === FrameKind.REQUEST) {
          openReqId = frame.id
        }
      }
    })

    const conn = new SsisHostConnection(
      { command: 'mock', args: [], cwd: '.', env: {}, packaged: false },
      1,
      { spawn: () => proc as never }
    )
    await conn.ready

    const observedEventBodies: Uint8Array[] = []
    const internalParser = (conn as unknown as { parser: FrameParser }).parser
    const origPush = internalParser.push.bind(internalParser)
    internalParser.push = (chunk: Uint8Array) => {
      const frames = origPush(chunk)
      for (const f of frames) {
        if (!f.oversize && f.kind === FrameKind.EVENT) observedEventBodies.push(f.body)
      }
      return frames
    }

    const receivedEvents: unknown[] = []
    const req = conn.send('ssisHost.winforms.open', {
      sessionId: 'sess-zero-test',
      targetKind: 'task',
      targetBand: '16.0',
      packageXmlBase64: Buffer.from('<DTS:Executable />', 'utf8').toString('base64'),
      taskName: 'BigQueryTask',
      stream: true
    }, {
      deadlineMs: 0,
      onEvent: ev => { receivedEvents.push(ev) }
    })

    // Wait briefly for openReqId to arrive at mock stdin.
    for (let i = 0; i < 40 && openReqId === 0; i++) await new Promise(r => setTimeout(r, 10))
    expect(openReqId).toBeGreaterThan(0)

    proc.stdout.write(encodeFrame(FrameKind.EVENT, openReqId, 0, encodeControl({
      type: 'winforms.frame',
      sessionId: 'sess-zero-test',
      seq: 1,
      fullFrame: true,
      width: 640,
      height: 480,
      dpi: 96,
      dpiScale: 1,
      virtualOriginX: 0,
      virtualOriginY: 0,
      tiles: [{ x: 0, y: 0, width: 1, height: 1, format: 'png', dataBase64: tinyPngBase64 }]
    })))
    proc.stdout.write(encodeFrame(FrameKind.RESPONSE, openReqId, 0, encodeControl({
      result: { changed: false, cancelled: true, dialogResult: 'Cancel' }
    })))

    await req.done
    await conn.close()
    expect(receivedEvents).toHaveLength(1)
    expect(observedEventBodies).toHaveLength(1)
    expect(observedEventBodies[0]!.every(b => b === 0)).toBe(true)

    // 2. End-to-end live Node mock sidecar (`winforms-stream-hold`) through SsisHostSupervisor!
    const supervisor = new SsisHostSupervisor(
      { command: process.execPath, args: [mockSidecarScript, 'winforms-stream-hold'], cwd: process.cwd(), env: process.env, packaged: false },
      { platform: 'win32', exists: () => true }
    )
    try {
      const streamEvents: unknown[] = []
      let openGen = 0
      let openId = 0
      const openPromise = supervisor.openWinForms({
        sessionId: 'sess-hold-1',
        targetKind: 'task',
        targetBand: '16.0',
        packageXmlBase64: Buffer.from('<DTS:Executable></DTS:Executable>', 'utf8').toString('base64'),
        taskName: 'CustomTask',
        stream: true,
        viewportWidth: 800,
        viewportHeight: 600
      }, {
        onSent: (id, gen) => { openId = id; openGen = gen },
        onEvent: ev => { streamEvents.push(ev) }
      })
      openPromise.catch(() => {})

      for (let i = 0; i < 60 && streamEvents.length < 2; i++) await new Promise(r => setTimeout(r, 20))
      expect(streamEvents.length).toBeGreaterThanOrEqual(2)

      const inRes = await supervisor.sendWinFormsInput({ sessionId: 'sess-hold-1', kind: 'mouseDown', x: 120, y: 80, button: 'left' })
      expect(inRes).toEqual({ accepted: true, active: true, screenX: 120, screenY: 80 })

      const setClip = await supervisor.winFormsClipboard({ sessionId: 'sess-hold-1', action: 'set', text: 'SELECT 42' })
      expect(setClip).toEqual({ ok: true, active: true, action: 'set' })

      const getClip = await supervisor.winFormsClipboard({ sessionId: 'sess-hold-1', action: 'get' })
      expect(getClip).toEqual({ ok: true, active: true, action: 'get', text: 'SELECT 42', truncated: false })

      const resizeRes = await supervisor.resizeWinForms({ sessionId: 'sess-hold-1', width: 1024, height: 700 })
      expect(resizeRes).toEqual({ resized: true, active: true, width: 1024, height: 700 })

      supervisor.cancel(openGen, openId, 1)
    } finally {
      await supervisor.stop()
    }
  })

  it('draws PNG/JPEG tiles via CSP-compliant createImageBitmap(new Blob(...)) and reduces stream events cleanly', async () => {
    const bytes = decodeBase64TileBytes(tinyPngBase64)
    expect(bytes.byteLength).toBeGreaterThan(20)

    const closeBitmap = vi.fn()
    const fakeBitmap = { close: closeBitmap } as unknown as ImageBitmap
    const origCreate = globalThis.createImageBitmap
    const createSpy = vi.fn(async (_blob: Blob) => fakeBitmap)
    ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = createSpy
    const drawImage = vi.fn()
    try {
      const ok = await drawTileToCanvas({ drawImage } as unknown as CanvasRenderingContext2D, {
        x: 64,
        y: 32,
        width: 128,
        height: 96,
        format: 'png',
        dataBase64: tinyPngBase64
      })
      expect(ok).toBe(true)
      expect(createSpy).toHaveBeenCalledOnce()
      const passedBlob = createSpy.mock.calls[0]![0]
      expect(passedBlob).toBeInstanceOf(Blob)
      expect(passedBlob.type).toBe('image/png')
      expect(drawImage).toHaveBeenCalledWith(fakeBitmap, 64, 32, 128, 96)
      expect(closeBitmap).toHaveBeenCalledOnce()
    } finally {
      ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = origCreate
    }

    const base: RemoteWinFormsSessionView = {
      sessionId: 's1',
      mode: 'embedded-stream',
      availableModes: ['embedded-stream'],
      targetLabel: 'Remote: WIN-ETL-01',
      targetName: 'BigQuery Query Task',
      status: 'connecting',
      width: 800,
      height: 600,
      dpi: 96,
      dpiScale: 1,
      virtualOriginX: 0,
      virtualOriginY: 0,
      frameCount: 0,
      hostDesktopVisibleWarning: 'Interactive host desktop is displaying this modal.',
      pendingTiles: [],
      tilesRevision: 0
    }
    const ready = applyRemoteWinFormsEvent(base, {
      type: 'winforms.sessionReady',
      sessionId: 's1',
      mode: 'embedded-stream',
      targetLabel: 'Remote: WIN-ETL-01',
      targetName: 'BigQuery Query Task',
      width: 960,
      height: 640,
      dpi: 144,
      dpiScale: 1.5,
      virtualOriginX: -1920,
      virtualOriginY: -80,
      hostDesktopVisibleWarning: 'Visible on WIN-ETL-01 desktop.'
    })
    expect(ready.status).toBe('streaming')
    expect(ready.dpiScale).toBe(1.5)
    expect(ready.virtualOriginX).toBe(-1920)

    const framed = applyRemoteWinFormsEvent(ready, {
      type: 'winforms.frame',
      sessionId: 's1',
      seq: 1,
      fullFrame: true,
      width: 960,
      height: 640,
      dpi: 144,
      dpiScale: 1.5,
      virtualOriginX: -1920,
      virtualOriginY: -80,
      tiles: [{ x: 0, y: 0, width: 1, height: 1, format: 'png', dataBase64: tinyPngBase64 }]
    })
    expect(framed.frameCount).toBe(1)
    expect(framed.tilesRevision).toBe(1)

    const locked = applyRemoteWinFormsEvent(framed, {
      type: 'winforms.desktopLocked',
      sessionId: 's1',
      reason: 'Host desktop locked.'
    })
    expect(locked.status).toBe('locked')
    expect(locked.errorMessage).toBe('Host desktop locked.')

    // H3: Multi-batch <= 192 KiB frames MUST accumulate in FIFO tileQueue and drain every batch in exact order!
    const batch0 = applyRemoteWinFormsEvent(ready, {
      type: 'winforms.frame',
      sessionId: 's1',
      seq: 10,
      fullFrame: true,
      width: 1024,
      height: 768,
      dpi: 96,
      dpiScale: 1,
      virtualOriginX: 0,
      virtualOriginY: 0,
      tiles: [{ x: 0, y: 0, width: 256, height: 256, format: 'png', dataBase64: tinyPngBase64 }]
    })
    const batch1 = applyRemoteWinFormsEvent(batch0, {
      type: 'winforms.frame',
      sessionId: 's1',
      seq: 11,
      fullFrame: false,
      width: 1024,
      height: 768,
      dpi: 96,
      dpiScale: 1,
      virtualOriginX: 0,
      virtualOriginY: 0,
      tiles: [{ x: 256, y: 0, width: 256, height: 256, format: 'png', dataBase64: tinyPngBase64 }]
    })
    const batch2 = applyRemoteWinFormsEvent(batch1, {
      type: 'winforms.frame',
      sessionId: 's1',
      seq: 12,
      fullFrame: false,
      width: 1024,
      height: 768,
      dpi: 96,
      dpiScale: 1,
      virtualOriginX: 0,
      virtualOriginY: 0,
      tiles: [{ x: 512, y: 0, width: 256, height: 256, format: 'png', dataBase64: tinyPngBase64 }]
    })
    expect(batch2.tileQueue?.length).toBe(3)
    const paintedXs: number[] = []
    const fakeCanvas = {
      width: 800,
      height: 600,
      getContext: () => ({ drawImage: vi.fn() })
    } as unknown as HTMLCanvasElement
    const drawn = await drainTileBatchesToCanvas(
      fakeCanvas,
      batch2.tileQueue!,
      () => false,
      async (_ctx, tile) => {
        paintedXs.push(tile.x)
        return true
      }
    )
    expect(drawn).toBe(3)
    expect(paintedXs).toEqual([0, 256, 512])
    expect(fakeCanvas.width).toBe(1024)
    expect(fakeCanvas.height).toBe(768)

    // P0-17: Full-frame resize MUST wait until all tiles finish async createImageBitmap decode before changing canvas width/height.
    const eventsOrder: string[] = []
    let backingWidth = 800
    let backingHeight = 600
    const orderCanvas = {
      get width() { return backingWidth },
      set width(v: number) { backingWidth = v; eventsOrder.push(`resizeW:${v}`) },
      get height() { return backingHeight },
      set height(v: number) { backingHeight = v; eventsOrder.push(`resizeH:${v}`) },
      getContext: () => ({
        drawImage: (_bmp: unknown, x: number) => { eventsOrder.push(`draw:${x}`) }
      })
    } as unknown as HTMLCanvasElement
    const origCreate2 = globalThis.createImageBitmap
    ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = vi.fn(async () => {
      eventsOrder.push('decode')
      return { close: vi.fn() } as unknown as ImageBitmap
    })
    try {
      const count = await drainTileBatchesToCanvas(orderCanvas, [{
        revision: 1,
        fullFrame: true,
        width: 1200,
        height: 900,
        tiles: [
          { x: 0, y: 0, width: 600, height: 900, format: 'png', dataBase64: tinyPngBase64 },
          { x: 600, y: 0, width: 600, height: 900, format: 'png', dataBase64: tinyPngBase64 }
        ]
      }])
      expect(count).toBe(2)
      expect(eventsOrder).toEqual(['decode', 'decode', 'resizeW:1200', 'resizeH:900', 'draw:0', 'draw:600'])
    } finally {
      ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = origCreate2
    }
  })
})

describe('PR 8B-3 — Tier 2B Sanitized .rdp Generator, Permissions & Lifecycle Cleanup', () => {
  it('rejects CRLF, NUL, pipe, and control-char injection in every interpolated .rdp field and forces all redirection OFF', () => {
    const good = buildSanitizedRdpFile({
      rdpHost: 'rds-etl-01.corp.local',
      rdpPort: 3389,
      remoteAppAlias: 'VariaSsisHost',
      sessionId: 'AbCdEf0123456789_-XyZ'
    })
    expect(good).toContain('full address:s:rds-etl-01.corp.local:3389\r\n')
    expect(good).toContain('remoteapplicationmode:i:1\r\n')
    expect(good).toContain('remoteapplicationprogram:s:||VariaSsisHost\r\n')
    expect(good).toContain('remoteapplicationcmdline:s:--remote-winforms-session AbCdEf0123456789_-XyZ\r\n')
    expect(good).toContain('redirectdrives:i:0\r\n')
    expect(good).toContain('redirectprinters:i:0\r\n')
    expect(good).toContain('redirectclipboard:i:0\r\n')
    expect(good).toContain('redirectcomports:i:0\r\n')
    expect(good).toContain('redirectsmartcards:i:0\r\n')
    expect(good).toContain('redirectposdevices:i:0\r\n')

    const badConfigs = [
      { rdpHost: 'rds-01\r\nredirectdrives:i:1', rdpPort: 3389, remoteAppAlias: 'VariaSsisHost', sessionId: 'AbCdEf0123456789_-XyZ' },
      { rdpHost: 'rds-01\nredirectclipboard:i:1', rdpPort: 3389, remoteAppAlias: 'VariaSsisHost', sessionId: 'AbCdEf0123456789_-XyZ' },
      { rdpHost: 'rds-01\0evil', rdpPort: 3389, remoteAppAlias: 'VariaSsisHost', sessionId: 'AbCdEf0123456789_-XyZ' },
      { rdpHost: 'rds-01', rdpPort: 3389, remoteAppAlias: 'Varia\r\nredirectdrives:i:1', sessionId: 'AbCdEf0123456789_-XyZ' },
      { rdpHost: 'rds-01', rdpPort: 3389, remoteAppAlias: 'Varia|Evil', sessionId: 'AbCdEf0123456789_-XyZ' },
      { rdpHost: 'rds-01', rdpPort: 3389, remoteAppAlias: 'VariaSsisHost', sessionId: 'AbCdEf0123456789\r\nredirectdrives:i:1' },
      { rdpHost: 'rds-01', rdpPort: 3389, remoteAppAlias: 'VariaSsisHost', sessionId: 'too-short' },
      { rdpHost: 'rds-01', rdpPort: 0, remoteAppAlias: 'VariaSsisHost', sessionId: 'AbCdEf0123456789_-XyZ' },
      // M5: Reject unbracketed IPv6 and embedded host:port!
      { rdpHost: '::1', rdpPort: 3389, remoteAppAlias: 'VariaSsisHost', sessionId: 'AbCdEf0123456789_-XyZ' },
      { rdpHost: 'rds-01:3390', rdpPort: 3389, remoteAppAlias: 'VariaSsisHost', sessionId: 'AbCdEf0123456789_-XyZ' }
    ]
    for (const bad of badConfigs) {
      expect(() => buildSanitizedRdpFile(bad)).toThrow()
    }

    // M5: Bracketed IPv6 is accepted cleanly and macOS launch spec includes `--` before file path.
    const ipv6 = buildSanitizedRdpFile({
      rdpHost: '[2001:db8::1]',
      rdpPort: 3389,
      remoteAppAlias: 'VariaSsisHost',
      sessionId: 'AbCdEf0123456789_-XyZ'
    })
    expect(ipv6).toContain('full address:s:[2001:db8::1]:3389\r\n')
    const darwinSpec = resolveRdpClientLaunchSpec('/tmp/test.rdp', 'darwin')
    expect(darwinSpec.args).toEqual(['-a', 'Windows App', '--', '/tmp/test.rdp'])

    expect(resolveRdpClientLaunchSpec('/tmp/a.rdp', 'darwin')).toEqual({
      command: '/usr/bin/open',
      args: ['-a', 'Windows App', '--', '/tmp/a.rdp'],
      isDetachedLauncher: true
    })
    expect(resolveRdpClientLaunchSpec('/tmp/a.rdp', 'linux')).toEqual({
      command: 'xfreerdp3',
      args: ['/tmp/a.rdp'],
      isDetachedLauncher: false
    })
    expect(resolveRdpClientLaunchSpec('C:\\tmp\\a.rdp', 'win32')).toEqual({
      command: 'mstsc.exe',
      args: ['C:\\tmp\\a.rdp'],
      isDetachedLauncher: false
    })
  })

  it('writes .rdp inside 0700/0600 temp dir and unlinks cleanly on exit, bounded grace timer, and will-quit shutdown', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'varia-rwf-test-'))
    tempDirs.push(tempRoot)

    // 1. Direct permission & cleanup check.
    const handle = await writeHardenedTempRdpFile('full address:s:rds:3389\r\n', tempRoot)
    expect(existsSync(handle.filePath)).toBe(true)
    if (process.platform !== 'win32') {
      const dirMode = (await stat(handle.dirPath)).mode & 0o777
      const fileMode = (await stat(handle.filePath)).mode & 0o777
      expect(dirMode).toBe(0o700)
      expect(fileMode).toBe(0o600)
    }
    await handle.cleanup()
    expect(existsSync(handle.dirPath)).toBe(false)

    // 2. Full Tier 2B client round-trip: exit unlink + mutated XML save!
    const router = new SsisExecutionRouter()
    const rdsProvider: ISsisExecutionProvider = {
      targetId: 'remote:rds-host-1',
      kind: 'remoteWindows',
      label: 'Remote: RDS-ETL-01',
      shortLabel: 'RDS-ETL-01',
      supported: true,
      getCapabilities: async () => ({
        targetId: 'remote:rds-host-1',
        kind: 'remoteWindows',
        os: 'win32',
        arch: 'x64',
        supports32BitRuntime: false,
        supportsWindowsAuth: true,
        supportsMsdtc: false,
        supportsUnixOdbc: false,
        remoteWinFormsModes: ['rdp-remoteapp']
      }),
      runExecution: vi.fn() as never,
      resumeExecution: vi.fn() as never,
      stopExecution: vi.fn() as never,
      validatePackage: vi.fn() as never
    }
    router.register(rdsProvider)

    const appliedXmls: string[] = []
    const events: SsisRemoteWinFormsEvent[] = []
    let spawnedRdpPath = ''
    let resolveAwait!: (v: { changed: boolean; cancelled: boolean; dialogResult: string; updatedXml?: string }) => void
    const fakeProc = new EventEmitter() as RdpProcessLike & EventEmitter

    const client = new RemoteWinFormsClient({
      session: makeFakeSessionDeps(appliedXmls),
      trust: { isTrusted: async () => true },
      router,
      registry: {
        getProfileView: () => undefined,
        createRemoteAppSession: vi.fn(async () => ({
          sessionId: 'OpaqueRemoteAppSession_0001',
          expiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
          rdpHost: 'rds-etl-01.corp.local',
          rdpPort: 3389,
          remoteAppAlias: 'VariaSsisHost',
          pipeName: 'Varia.SsisRemoteHost.RemoteWinForms'
        })),
        awaitRemoteAppSession: vi.fn(() => new Promise<{
          readonly changed: boolean
          readonly cancelled: boolean
          readonly dialogResult: string
          readonly updatedXml?: string
        }>(resolve => { resolveAwait = resolve }))
      },
      onEvent: ev => events.push(ev),
      platform: 'linux',
      tempRootDir: tempRoot,
      rdpGraceUnlinkMs: 5000,
      spawnRdpClient: (_cmd, args) => {
        spawnedRdpPath = args[args.length - 1]!
        return fakeProc
      }
    })

    const openPromise = client.open({
      packageId: 'pkg-1',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:rds-host-1',
      mode: 'rdp-remoteapp'
    })

    for (let i = 0; i < 40 && !spawnedRdpPath; i++) await new Promise(r => setTimeout(r, 10))
    expect(spawnedRdpPath).toContain('.rdp')
    expect(existsSync(spawnedRdpPath)).toBe(true)

    // Exit event from xfreerdp3 unlinks .rdp immediately!
    fakeProc.emit('exit', 0)
    for (let i = 0; i < 40 && existsSync(spawnedRdpPath); i++) await new Promise(r => setTimeout(r, 10))
    expect(existsSync(spawnedRdpPath)).toBe(false)

    resolveAwait({
      changed: true,
      cancelled: false,
      dialogResult: 'OK',
      updatedXml: '<DTS:Executable><!-- tier2b-ok --></DTS:Executable>'
    })
    const res = await openPromise
    expect(res.supported).toBe(true)
    expect(res.changed).toBe(true)
    expect(res.executableCount).toBe(4)
    expect(appliedXmls).toEqual(['<DTS:Executable><!-- tier2b-ok --></DTS:Executable>'])
    expect(events.some(e => e.type === 'winforms.remoteAppLaunched')).toBe(true)

    // 3. Detached launcher (macOS `open -a`) cleans up via bounded grace timer AND will-quit shutdown!
    let macRdpPath = ''
    let rejectMacAwait!: (err: Error) => void
    const macClient = new RemoteWinFormsClient({
      session: makeFakeSessionDeps(),
      trust: { isTrusted: async () => true },
      router,
      registry: {
        getProfileView: () => undefined,
        createRemoteAppSession: vi.fn(async () => ({
          sessionId: 'OpaqueRemoteAppSession_0002',
          expiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
          rdpHost: 'rds-etl-01.corp.local',
          rdpPort: 3389,
          remoteAppAlias: 'VariaSsisHost',
          pipeName: 'Varia.SsisRemoteHost.RemoteWinForms'
        })),
        awaitRemoteAppSession: vi.fn((_h, _s, opts) => new Promise<{
          readonly changed: boolean
          readonly cancelled: boolean
          readonly dialogResult: string
          readonly updatedXml?: string
        }>((_res, rej) => {
          rejectMacAwait = rej
          opts?.signal?.addEventListener('abort', () => rej(new Error('aborted')))
        }))
      },
      platform: 'darwin',
      tempRootDir: tempRoot,
      rdpGraceUnlinkMs: 50,
      spawnRdpClient: (_cmd, args) => {
        macRdpPath = args[args.length - 1]!
        const p = new EventEmitter() as RdpProcessLike & EventEmitter
        queueMicrotask(() => p.emit('exit', 0))
        return p
      }
    })

    const macOpen = macClient.open({
      packageId: 'pkg-1',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:rds-host-1',
      mode: 'rdp-remoteapp'
    })
    macOpen.catch(() => {})
    for (let i = 0; i < 40 && !macRdpPath; i++) await new Promise(r => setTimeout(r, 10))
    // On darwin, immediate `open -a` exit must NOT cause premature File Not Found; grace timer removes it shortly after!
    expect(existsSync(macRdpPath)).toBe(true)
    for (let i = 0; i < 40 && existsSync(macRdpPath); i++) await new Promise(r => setTimeout(r, 15))
    expect(existsSync(macRdpPath)).toBe(false)

    // Verify runWillQuitShutdown invokes stopRemoteWinForms unconditionally!
    const exitSpy = vi.fn()
    const shutdownPromise = runWillQuitShutdown({
      stopRemoteWinForms: () => macClient.cleanupAll(),
      preventDefault: vi.fn(),
      releaseSingleInstanceLock: vi.fn(),
      flushWindowTracker: async () => {},
      markStopped: vi.fn(),
      installArmedUpdate: async () => {},
      exit: exitSpy
    })
    await shutdownPromise
    expect(exitSpy).toHaveBeenCalledWith(0)
    rejectMacAwait?.(new Error('done'))
  })

  it('enforces Workspace Trust gate and Session 0 refusal in RemoteWinFormsClient', async () => {
    const router = new SsisExecutionRouter()
    const s0Provider: ISsisExecutionProvider = {
      targetId: 'remote:session0-host',
      kind: 'remoteWindows',
      label: 'Remote: WIN-SVC-01 (Session 0)',
      shortLabel: 'WIN-SVC-01',
      supported: true,
      getCapabilities: async () => ({
        targetId: 'remote:session0-host',
        kind: 'remoteWindows',
        os: 'win32',
        arch: 'x64',
        supports32BitRuntime: false,
        supportsWindowsAuth: true,
        supportsMsdtc: false,
        supportsUnixOdbc: false,
        remoteWinFormsModes: []
      }),
      runExecution: vi.fn() as never,
      resumeExecution: vi.fn() as never,
      stopExecution: vi.fn() as never,
      validatePackage: vi.fn() as never
    }
    router.register(s0Provider)

    // Untrusted workspace -> throws SsisRemoteWinFormsUntrustedError before touching provider!
    const untrustedClient = new RemoteWinFormsClient({
      session: makeFakeSessionDeps(),
      trust: { isTrusted: async () => false },
      router,
      registry: {
        getProfileView: () => undefined,
        createRemoteAppSession: vi.fn(),
        awaitRemoteAppSession: vi.fn()
      }
    })
    await expect(untrustedClient.open({
      packageId: 'pkg-1',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:session0-host',
      mode: 'embedded-stream'
    })).rejects.toBeInstanceOf(SsisRemoteWinFormsUntrustedError)

    // Trusted workspace on Session 0 host -> clean honest refusal (`WINFORMS_DESKTOP_UNAVAILABLE`).
    const s0Client = new RemoteWinFormsClient({
      session: makeFakeSessionDeps(),
      trust: { isTrusted: async () => true },
      router,
      registry: {
        getProfileView: () => undefined,
        createRemoteAppSession: vi.fn(),
        awaitRemoteAppSession: vi.fn()
      }
    })
    const res = await s0Client.open({
      packageId: 'pkg-1',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:session0-host',
      mode: 'embedded-stream'
    })
    expect(res.supported).toBe(false)
    expect(res.code).toBe('WINFORMS_DESKTOP_UNAVAILABLE')
  })
})

describe('PR 8B-3 — Approved UX Surfaces (RemoteExtensionEditorModal & RemoteWinFormsModal)', () => {
  const sampleInspect = {
    ok: true,
    status: 'succeeded' as const,
    targetKind: 'task' as const,
    targetName: 'BigQuery Export Task',
    creationName: 'Vendor.BigQueryTask',
    reflectionMode: 'managedDts' as const,
    categories: ['General'],
    properties: [{
      name: 'ProjectId',
      displayName: 'Project Id',
      category: 'General',
      clrType: 'System.String',
      editorKind: 'text' as const,
      value: 'analytics-prod',
      readOnly: false,
      isSensitive: false
    }]
  }

  it('disables Open Native WinForms Editor button with exact tooltip on Session 0 and enables it on User-Session / RDS', () => {
    const s0Html = renderToStaticMarkup(createElement(RemoteExtensionEditorModal, {
      data: {
        supported: true,
        targetId: 'remote:svc-01',
        targetLabel: 'Remote: WIN-SVC-01',
        isRemote: true,
        remoteWinFormsModes: [],
        inspect: sampleInspect
      },
      busy: false,
      onApply: async () => ({ ok: true, message: 'ok', diagnostics: [] }),
      onOpenNativeWinForms: () => {},
      onClose: () => {}
    }))
    expect(s0Html).toContain('Open Native WinForms Editor…')
    expect(s0Html).toContain('Requires User-Session mode or Windows Server RDS RemoteApp')
    expect(s0Html).toMatch(/disabled=""[^>]*data-testid="ssis-ext-tier2-winforms-btn"|data-testid="ssis-ext-tier2-winforms-btn"[^>]*disabled=""/)

    const enabledHtml = renderToStaticMarkup(createElement(RemoteExtensionEditorModal, {
      data: {
        supported: true,
        targetId: 'remote:dev-01',
        targetLabel: 'Remote: WIN-DEV-01',
        isRemote: true,
        remoteWinFormsModes: ['embedded-stream'],
        inspect: sampleInspect
      },
      busy: false,
      onApply: async () => ({ ok: true, message: 'ok', diagnostics: [] }),
      onOpenNativeWinForms: () => {},
      onClose: () => {}
    }))
    expect(enabledHtml).toContain('Stream native WinForms UI from Remote: WIN-DEV-01 (User-Session)')
    expect(enabledHtml).not.toMatch(/disabled=""[^>]*data-testid="ssis-ext-tier2-winforms-btn"/)
  })

  it('renders Tier 2A embedded canvas player + desktop warning + clipboard bar AND Tier 2B RDS RemoteApp handoff view', () => {
    const tier2AHtml = renderToStaticMarkup(createElement(RemoteWinFormsModal, {
      session: {
        sessionId: 'sess-2a',
        mode: 'embedded-stream',
        availableModes: ['embedded-stream', 'rdp-remoteapp'],
        targetLabel: 'Remote: WIN-DEV-01',
        targetName: 'BigQuery Export Task',
        status: 'streaming',
        width: 960,
        height: 640,
        dpi: 144,
        dpiScale: 1.5,
        virtualOriginX: -1920,
        virtualOriginY: 0,
        frameCount: 12,
        hostDesktopVisibleWarning: 'The native WinForms dialog is currently visible on the interactive Windows host desktop.',
        pendingTiles: [],
        tilesRevision: 1
      },
      onSendInput: async () => ({ accepted: true, active: true }),
      onClipboard: async () => ({ ok: true, active: true, action: 'get' as const, text: '' }),
      onResize: async () => ({ resized: true, active: true, width: 960, height: 640 }),
      onCancel: async () => {},
      onClose: () => {}
    }))
    expect(tier2AHtml).toContain('ssis-rwf-canvas')
    expect(tier2AHtml).not.toMatch(/<canvas[^>]*\bwidth=/)
    expect(tier2AHtml).not.toMatch(/<canvas[^>]*\bheight=/)
    expect(tier2AHtml).toContain('Explicit Clipboard Bridge')
    expect(tier2AHtml).toContain('interactive Windows host desktop')
    expect(tier2AHtml).toContain('Tier 2A · PNG Tiles ≤ 192 KiB')
    expect(tier2AHtml).toContain('150% DPI')

    const tier2BHtml = renderToStaticMarkup(createElement(RemoteWinFormsModal, {
      session: {
        sessionId: 'sess-2b',
        mode: 'rdp-remoteapp',
        availableModes: ['rdp-remoteapp'],
        targetLabel: 'Remote: RDS-SQL-01',
        targetName: 'BigQuery Export Task',
        status: 'remoteapp-waiting',
        width: 960,
        height: 640,
        dpi: 96,
        dpiScale: 1,
        virtualOriginX: 0,
        virtualOriginY: 0,
        frameCount: 0,
        hostDesktopVisibleWarning: '',
        rdpHost: 'rds-sql-01.corp.local',
        rdpPort: 3389,
        remoteAppAlias: 'VariaSsisHost',
        rdpClientCommand: 'Windows App',
        statusMessage: 'Waiting for native WinForms dialog…',
        pendingTiles: [],
        tilesRevision: 0
      },
      onSendInput: async () => ({ accepted: false, active: false }),
      onClipboard: async () => ({ ok: false, active: false, action: 'get' as const }),
      onResize: async () => ({ resized: false, active: false, width: 960, height: 640 }),
      onCancel: async () => {},
      onClose: () => {}
    }))
    expect(tier2BHtml).toContain('Verified Windows Server RDS RemoteApp Handoff')
    expect(tier2BHtml).toContain('rds-sql-01.corp.local:3389')
    expect(tier2BHtml).toContain('VariaSsisHost')
    expect(tier2BHtml).toContain('Drives, Printers, Clipboard, COM ports')
  })

  it('H7: aborts Tier 2B mTLS await, unlinks .rdp, and rejects with actionable error naming RDP command on spawn ENOENT', async () => {
    let writtenRdpPath = ''
    let aborted = false
    const proc = new EventEmitter() as RdpProcessLike & EventEmitter
    proc.kill = () => true

    const fakeProvider: ISsisExecutionProvider = {
      targetId: 'remote:rds-spawn-err',
      kind: 'remoteWindows',
      label: 'Remote: RDS-SQL-01',
      shortLabel: 'RDS-SQL-01',
      supported: true,
      getCapabilities: async () => ({
        targetId: 'remote:rds-spawn-err',
        kind: 'remoteWindows',
        os: 'win32',
        arch: 'x64',
        supports32BitRuntime: false,
        supportsWindowsAuth: true,
        supportsMsdtc: false,
        supportsUnixOdbc: false,
        remoteWinFormsModes: ['rdp-remoteapp']
      }),
      runExecution: vi.fn() as never,
      resumeExecution: vi.fn() as never,
      stopExecution: vi.fn() as never,
      validatePackage: vi.fn() as never
    }
    const router = new SsisExecutionRouter()
    router.register(fakeProvider)

    const tempRoot = await mkdtemp(join(tmpdir(), 'varia-rwf-enoent-'))
    tempDirs.push(tempRoot)
    const deps: RemoteWinFormsClientDeps = {
      session: makeFakeSessionDeps([]),
      trust: { isTrusted: async () => true },
      router,
      registry: {
        getProfileView: () => undefined,
        createRemoteAppSession: async () => ({
          sessionId: 'OpaqueSpawnErrSession_01234567',
          expiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
          rdpHost: 'rds-sql-01.corp.local',
          rdpPort: 3389,
          remoteAppAlias: 'VariaSsisHost',
          pipeName: 'Varia.SsisRemoteHost.RemoteWinForms'
        }),
        awaitRemoteAppSession: (_hostId: string, _sid: string, opts?: { signal?: AbortSignal }) => new Promise((_res, rej) => {
          opts?.signal?.addEventListener('abort', () => {
            aborted = true
            rej(new Error('Remote host request cancelled.'))
          })
        })
      },
      tempRootDir: tempRoot,
      spawnRdpClient: (_cmd, args) => {
        writtenRdpPath = args[args.length - 1]!
        setTimeout(() => {
          const enoent = Object.assign(new Error('spawn xfreerdp3 ENOENT'), { code: 'ENOENT' })
          proc.emit('error', enoent)
        }, 10)
        return proc
      },
      platform: 'linux',
      rdpGraceUnlinkMs: 5000
    }

    const client = new RemoteWinFormsClient(deps)
    await expect(client.open({
      packageId: 'pkg-1',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:rds-spawn-err',
      mode: 'rdp-remoteapp'
    })).rejects.toThrow(/xfreerdp3/)
    expect(aborted).toBe(true)
    const deadline = Date.now() + 1000
    while (existsSync(writtenRdpPath) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    expect(existsSync(writtenRdpPath)).toBe(false)
    await client.cleanupAll()
  })

  it('forwards unlocked packagePassword over Tier 2B createRemoteAppSession mTLS payload without ever writing it into the .rdp file', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'varia-rwf-pwd-'))
    tempDirs.push(tempRoot)
    const secretPwd = 'Tier2B-Unlocked-Secret!99'

    const router = new SsisExecutionRouter()
    const rdsProvider: ISsisExecutionProvider = {
      targetId: 'remote:rds-pwd-host',
      kind: 'remoteWindows',
      label: 'Remote: RDS-PWD',
      shortLabel: 'RDS-PWD',
      supported: true,
      getCapabilities: async () => ({
        targetId: 'remote:rds-pwd-host',
        kind: 'remoteWindows',
        os: 'win32',
        arch: 'x64',
        supports32BitRuntime: false,
        supportsWindowsAuth: true,
        supportsMsdtc: false,
        supportsUnixOdbc: false,
        remoteWinFormsModes: ['rdp-remoteapp']
      }),
      runExecution: vi.fn() as never,
      resumeExecution: vi.fn() as never,
      stopExecution: vi.fn() as never,
      validatePackage: vi.fn() as never
    }
    router.register(rdsProvider)

    const createRemoteAppSession = vi.fn(async () => ({
      sessionId: 'OpaquePwdSession_0123456789',
      expiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
      rdpHost: 'rds-pwd.corp.local',
      rdpPort: 3389,
      remoteAppAlias: 'VariaSsisHost',
      pipeName: 'Varia.SsisRemoteHost.RemoteWinForms'
    }))

    let rdpFileContents = ''
    const fakeProc = new EventEmitter() as RdpProcessLike & EventEmitter
    const fakeSession = {
      ...makeFakeSessionDeps([]),
      resolvePackageTarget: () => ({
        packageId: 'pkg-1',
        projectId: 'proj-pwd-1',
        canonicalRoot: 'C:\\ws',
        canonicalPath: 'C:\\ws\\Pkg.dtsx',
        relativePath: 'Pkg.dtsx',
        solutionSessionId: 'sol-1',
        projectKey: 'Proj'
      }),
      getUnlockedProjectPassword: (pid: string) => (pid === 'proj-pwd-1' ? secretPwd : undefined)
    }

    const client = new RemoteWinFormsClient({
      session: fakeSession,
      trust: { isTrusted: async () => true },
      router,
      registry: {
        getProfileView: () => undefined,
        createRemoteAppSession,
        awaitRemoteAppSession: async () => ({
          changed: false,
          cancelled: true,
          dialogResult: 'Cancel'
        })
      },
      platform: 'linux',
      tempRootDir: tempRoot,
      rdpGraceUnlinkMs: 5000,
      spawnRdpClient: (_cmd, args) => {
        const rdpPath = args[args.length - 1]!
        rdpFileContents = readFileSync(rdpPath, 'utf8')
        queueMicrotask(() => fakeProc.emit('exit', 0))
        return fakeProc
      }
    })

    const res = await client.open({
      packageId: 'pkg-1',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:rds-pwd-host',
      mode: 'rdp-remoteapp'
    })
    expect(res.supported).toBe(true)
    expect(createRemoteAppSession).toHaveBeenCalledWith(
      'rds-pwd-host',
      expect.objectContaining({ packagePassword: secretPwd })
    )
    expect(rdpFileContents).toContain('full address:s:rds-pwd.corp.local:3389')
    expect(rdpFileContents).not.toContain(secretPwd)
    await client.cleanupAll()
  })

  it('routes UserKey packages on macOS/non-Windows to Tier 2B RDS RemoteApp, preserves DPAPI on save, and never leaks allowUserKey into .rdp', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'varia-rwf-uk2b-'))
    tempDirs.push(tempRoot)

    const userKeyXml = '<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="1"><DTS:Property DTS:Name="Secret"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>DPAPI_ORIG</CipherValue></CipherData></EncryptedData></DTS:Property></DTS:Executable>'
    const updatedUserKeyXml = userKeyXml.replace('DPAPI_ORIG', 'DPAPI_RDS_SAVED')

    const router = new SsisExecutionRouter()
    const openWinFormsSpy = vi.fn()
    const dualHostProvider: ISsisExecutionProvider = {
      targetId: 'remote:rds-dual-host',
      kind: 'remoteWindows',
      label: 'Remote: RDS-DUAL-01',
      shortLabel: 'RDS-DUAL-01',
      supported: true,
      getCapabilities: async () => ({
        targetId: 'remote:rds-dual-host',
        kind: 'remoteWindows',
        os: 'win32',
        arch: 'x64',
        supports32BitRuntime: false,
        supportsWindowsAuth: true,
        supportsMsdtc: false,
        supportsUnixOdbc: false,
        remoteWinFormsModes: ['embedded-stream', 'rdp-remoteapp']
      }),
      openWinForms: openWinFormsSpy as never,
      runExecution: vi.fn() as never,
      resumeExecution: vi.fn() as never,
      stopExecution: vi.fn() as never,
      validatePackage: vi.fn() as never
    }
    router.register(dualHostProvider)

    const readCalls: Record<string, unknown>[] = []
    const applyCalls: Record<string, unknown>[] = []
    const createRemoteAppSession = vi.fn(async () => ({
      sessionId: 'OpaqueUserKeySession_01234567',
      expiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
      rdpHost: 'rds-dual.corp.local',
      rdpPort: 3389,
      remoteAppAlias: 'VariaSsisHost',
      pipeName: 'Varia.SsisRemoteHost.RemoteWinForms'
    }))

    let rdpContents = ''
    const fakeProc = new EventEmitter() as RdpProcessLike & EventEmitter
    const client = new RemoteWinFormsClient({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-uk',
          projectId: 'proj-uk',
          canonicalRoot: '/Users/dev/etl',
          canonicalPath: '/Users/dev/etl/UserKey.dtsx',
          relativePath: 'UserKey.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend: vi.fn(async (method: string, params: Record<string, unknown>) => {
          if (method === 'ssisStudio.readPackageXml') {
            readCalls.push(params)
            if (!params.allowUserKeyForRemoteApp) {
              throw Object.assign(new Error('UserKey (DPAPI) encrypted packages require local Windows SSIS or Tier 2B RDS RemoteApp.'), {
                code: 'SSIS_UNSUPPORTED_PROTECTION_LEVEL'
              })
            }
            return {
              packageName: 'UserKey',
              protectionLevel: 'EncryptSensitiveWithUserKey',
              cleanGitMode: true,
              packageXml: userKeyXml
            }
          }
          if (method === 'ssisStudio.applyPackageXml') {
            applyCalls.push(params)
            return { saved: true, executableCount: 2, protectionLevel: 'EncryptSensitiveWithUserKey' }
          }
          throw new Error(`Unexpected method: ${method}`)
        }) as never,
        updatePackageMetadata: vi.fn()
      },
      trust: { isTrusted: async () => true },
      router,
      registry: {
        getProfileView: () => undefined,
        createRemoteAppSession,
        awaitRemoteAppSession: async () => ({
          changed: true,
          cancelled: false,
          dialogResult: 'OK',
          updatedXml: updatedUserKeyXml
        })
      },
      platform: 'darwin',
      tempRootDir: tempRoot,
      rdpGraceUnlinkMs: 5000,
      spawnRdpClient: (_cmd, args) => {
        const rdpPath = args[args.length - 1]!
        rdpContents = readFileSync(rdpPath, 'utf8')
        queueMicrotask(() => fakeProc.emit('exit', 0))
        return fakeProc
      }
    })

    // 'auto' mode on dual-mode host probes non-UserKey read first, detects UserKey, routes to Tier 2B (NEVER Tier 2A)!
    const res = await client.open({
      packageId: 'pkg-uk',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:rds-dual-host',
      mode: 'auto'
    })

    expect(res.supported).toBe(true)
    expect(res.mode).toBe('rdp-remoteapp')
    expect(res.changed).toBe(true)
    expect(openWinFormsSpy).not.toHaveBeenCalled()
    expect(readCalls).toHaveLength(2)
    expect(readCalls[0]?.allowUserKeyForRemoteApp).toBeUndefined()
    expect(readCalls[1]?.allowUserKeyForRemoteApp).toBe(true)
    expect(createRemoteAppSession).toHaveBeenCalledWith(
      'rds-dual-host',
      expect.objectContaining({ allowUserKey: true })
    )
    expect(applyCalls).toHaveLength(1)
    expect(applyCalls[0]?.allowUserKeyForRemoteApp).toBe(true)
    expect(applyCalls[0]?.packageXml).toContain('DPAPI_RDS_SAVED')
    expect(rdpContents).not.toContain('allowUserKey')
    expect(rdpContents).not.toContain('DPAPI_ORIG')
    await client.cleanupAll()
  })

  it('refuses Tier 2A fallback for UserKey packages (explicit embedded-stream and auto on Tier-2A-only host) and propagates DPAPI errors', async () => {
    const router = new SsisExecutionRouter()
    const openWinFormsSpy = vi.fn()
    const tier2AOnlyProvider: ISsisExecutionProvider = {
      targetId: 'remote:win-2a-only',
      kind: 'remoteWindows',
      label: 'Remote: WIN-2A-ONLY',
      shortLabel: 'WIN-2A-ONLY',
      supported: true,
      getCapabilities: async () => ({
        targetId: 'remote:win-2a-only',
        kind: 'remoteWindows',
        os: 'win32',
        arch: 'x64',
        supports32BitRuntime: false,
        supportsWindowsAuth: true,
        supportsMsdtc: false,
        supportsUnixOdbc: false,
        remoteWinFormsModes: ['embedded-stream']
      }),
      openWinForms: openWinFormsSpy as never,
      runExecution: vi.fn() as never,
      resumeExecution: vi.fn() as never,
      stopExecution: vi.fn() as never,
      validatePackage: vi.fn() as never
    }
    router.register(tier2AOnlyProvider)

    const readCalls: Record<string, unknown>[] = []
    const client = new RemoteWinFormsClient({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-uk',
          canonicalRoot: '/Users/dev/etl',
          canonicalPath: '/Users/dev/etl/OmittedDefault.dtsx',
          relativePath: 'OmittedDefault.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend: vi.fn(async (method: string, params: Record<string, unknown>) => {
          if (method === 'ssisStudio.readPackageXml') {
            readCalls.push(params)
            throw Object.assign(new Error('UserKey (DPAPI) encrypted packages cannot be edited.'), {
              code: 'SSIS_UNSUPPORTED_PROTECTION_LEVEL'
            })
          }
          throw new Error(`Unexpected method: ${method}`)
        }) as never,
        updatePackageMetadata: vi.fn()
      },
      trust: { isTrusted: async () => true },
      router,
      registry: {
        getProfileView: () => undefined,
        createRemoteAppSession: vi.fn(),
        awaitRemoteAppSession: vi.fn()
      },
      platform: 'darwin'
    })

    // 1. 'auto' on Tier-2A-only host MUST refuse UserKey fail-closed and NEVER call Tier 2A!
    await expect(client.open({
      packageId: 'pkg-uk',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:win-2a-only',
      mode: 'auto'
    })).rejects.toMatchObject({
      code: 'SSIS_UNSUPPORTED_PROTECTION_LEVEL',
      message: expect.stringMatching(/Tier 2B RDS RemoteApp/i)
    })

    // 2. Explicit 'embedded-stream' MUST ALSO refuse UserKey fail-closed and NEVER pass allowUserKeyForRemoteApp!
    await expect(client.open({
      packageId: 'pkg-uk',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:win-2a-only',
      mode: 'embedded-stream'
    })).rejects.toMatchObject({
      code: 'SSIS_UNSUPPORTED_PROTECTION_LEVEL',
      message: expect.stringMatching(/Tier 2A embedded WinForms streaming/i)
    })

    expect(openWinFormsSpy).not.toHaveBeenCalled()
    expect(readCalls.every(c => c.allowUserKeyForRemoteApp === undefined)).toBe(true)

    // 3. DPAPI decryption mismatch from RDS RemoteApp await propagates cleanly to client & emits sessionClosed error.
    const tempRoot = await mkdtemp(join(tmpdir(), 'varia-rwf-dpapi-err-'))
    tempDirs.push(tempRoot)
    const rdsErrProvider: ISsisExecutionProvider = {
      ...tier2AOnlyProvider,
      targetId: 'remote:rds-dpapi-err',
      getCapabilities: async () => ({
        targetId: 'remote:rds-dpapi-err',
        kind: 'remoteWindows',
        os: 'win32',
        arch: 'x64',
        supports32BitRuntime: false,
        supportsWindowsAuth: true,
        supportsMsdtc: false,
        supportsUnixOdbc: false,
        remoteWinFormsModes: ['rdp-remoteapp']
      })
    }
    router.register(rdsErrProvider)

    const closedEvents: SsisRemoteWinFormsEvent[] = []
    const dpapiErrClient = new RemoteWinFormsClient({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-uk',
          canonicalRoot: '/Users/dev/etl',
          canonicalPath: '/Users/dev/etl/UserKeyAll.dtsx',
          relativePath: 'UserKeyAll.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend: vi.fn(async () => ({
          packageName: 'UserKeyAll',
          protectionLevel: 'EncryptAllWithUserKey',
          cleanGitMode: false,
          packageXml: '<EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>DPAPI_OTHER_USER</CipherValue></CipherData></EncryptedData>'
        })) as never,
        updatePackageMetadata: vi.fn()
      },
      trust: { isTrusted: async () => true },
      router,
      registry: {
        getProfileView: () => undefined,
        createRemoteAppSession: vi.fn(async () => ({
          sessionId: 'OpaqueDpapiErrSession_0123456',
          expiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
          rdpHost: 'rds-err.corp.local',
          rdpPort: 3389,
          remoteAppAlias: 'VariaSsisHost',
          pipeName: 'Varia.SsisRemoteHost.RemoteWinForms'
        })),
        awaitRemoteAppSession: async () => {
          throw Object.assign(
            new Error('SSIS could not decrypt this UserKey (DPAPI) protected package on this Windows account (HRESULT 0x8009000B).'),
            { code: 'SSIS_UNSUPPORTED_PROTECTION_LEVEL' }
          )
        }
      },
      onEvent: ev => closedEvents.push(ev),
      platform: 'darwin',
      tempRootDir: tempRoot,
      rdpGraceUnlinkMs: 5000,
      spawnRdpClient: () => {
        const p = new EventEmitter() as RdpProcessLike & EventEmitter
        queueMicrotask(() => p.emit('exit', 0))
        return p
      }
    })

    await expect(dpapiErrClient.open({
      packageId: 'pkg-uk',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:rds-dpapi-err',
      mode: 'rdp-remoteapp'
    })).rejects.toMatchObject({
      code: 'SSIS_UNSUPPORTED_PROTECTION_LEVEL',
      message: expect.stringContaining('0x8009000B')
    })
    expect(closedEvents.some(e => e.type === 'winforms.sessionClosed' && e.error?.includes('0x8009000B'))).toBe(true)
    await dpapiErrClient.cleanupAll()
  })

  it('Round 2: enforces least-privilege save opt-in on non-UserKey Tier 2B, detects omitted-default ProtectionLevel, and bootstraps renderer modal from events', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'varia-rwf-r2-'))
    tempDirs.push(tempRoot)

    const router = new SsisExecutionRouter()
    const openWinFormsSpy = vi.fn()
    const dualProvider: ISsisExecutionProvider = {
      targetId: 'remote:rds-r2-host',
      kind: 'remoteWindows',
      label: 'Remote: RDS-R2-HOST',
      shortLabel: 'RDS-R2-HOST',
      supported: true,
      getCapabilities: async () => ({
        targetId: 'remote:rds-r2-host',
        kind: 'remoteWindows',
        os: 'win32',
        arch: 'x64',
        supports32BitRuntime: false,
        supportsWindowsAuth: true,
        supportsMsdtc: false,
        supportsUnixOdbc: false,
        remoteWinFormsModes: ['embedded-stream', 'rdp-remoteapp']
      }),
      openWinForms: openWinFormsSpy as never,
      runExecution: vi.fn() as never,
      resumeExecution: vi.fn() as never,
      stopExecution: vi.fn() as never,
      validatePackage: vi.fn() as never
    }
    router.register(dualProvider)

    // 1. Non-UserKey (ProtectionLevel="0") package opened over Tier 2B MUST NOT pass allowUserKey or allowUserKeyForRemoteApp!
    const plainXml = '<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="0" />'
    const updatedPlainXml = '<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="0"><!-- ok --></DTS:Executable>'
    const plainApplyCalls: Record<string, unknown>[] = []
    const createSessionPlain = vi.fn(async () => ({
      sessionId: 'OpaquePlainSession_012345678',
      expiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
      rdpHost: 'rds-r2.corp.local',
      rdpPort: 3389,
      remoteAppAlias: 'VariaSsisHost',
      pipeName: 'Varia.SsisRemoteHost.RemoteWinForms'
    }))

    const plainClient = new RemoteWinFormsClient({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-plain',
          canonicalRoot: '/Users/dev/etl',
          canonicalPath: '/Users/dev/etl/Plain.dtsx',
          relativePath: 'Plain.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend: vi.fn(async (method: string, params: Record<string, unknown>) => {
          if (method === 'ssisStudio.readPackageXml') {
            return { packageName: 'Plain', protectionLevel: 'DontSaveSensitive', cleanGitMode: true, packageXml: plainXml }
          }
          if (method === 'ssisStudio.applyPackageXml') {
            plainApplyCalls.push(params)
            return { saved: true, executableCount: 1, protectionLevel: 'DontSaveSensitive' }
          }
          throw new Error(`Unexpected method: ${method}`)
        }) as never,
        updatePackageMetadata: vi.fn()
      },
      trust: { isTrusted: async () => true },
      router,
      registry: {
        getProfileView: () => undefined,
        createRemoteAppSession: createSessionPlain,
        awaitRemoteAppSession: async () => ({ changed: true, cancelled: false, dialogResult: 'OK', updatedXml: updatedPlainXml })
      },
      platform: 'darwin',
      tempRootDir: tempRoot,
      rdpGraceUnlinkMs: 5000,
      spawnRdpClient: () => {
        const p = new EventEmitter() as RdpProcessLike & EventEmitter
        queueMicrotask(() => p.emit('exit', 0))
        return p
      }
    })

    const plainRes = await plainClient.open({
      packageId: 'pkg-plain',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:rds-r2-host',
      mode: 'rdp-remoteapp'
    })
    expect(plainRes.supported).toBe(true)
    expect(createSessionPlain).toHaveBeenCalledWith('rds-r2-host', expect.not.objectContaining({ allowUserKey: true }))
    expect(plainApplyCalls).toHaveLength(1)
    expect(plainApplyCalls[0]?.allowUserKeyForRemoteApp).toBeUndefined()
    await plainClient.cleanupAll()

    // 2. Omitted-default <DTS:Executable> (when protectionLevel is omitted from readPackageXml response)
    //    MUST be treated as UserKey: refused on Tier 2A, routed to Tier 2B with allowUserKey=true & allowUserKeyForRemoteApp=true!
    const omittedXml = '<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="OmittedDefault" />'
    const omittedApplyCalls: Record<string, unknown>[] = []
    const createSessionOmitted = vi.fn(async () => ({
      sessionId: 'OpaqueOmittedSession_1234567',
      expiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
      rdpHost: 'rds-r2.corp.local',
      rdpPort: 3389,
      remoteAppAlias: 'VariaSsisHost',
      pipeName: 'Varia.SsisRemoteHost.RemoteWinForms'
    }))

    const omittedClient = new RemoteWinFormsClient({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-omit',
          canonicalRoot: '/Users/dev/etl',
          canonicalPath: '/Users/dev/etl/Omitted.dtsx',
          relativePath: 'Omitted.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend: vi.fn(async (method: string, params: Record<string, unknown>) => {
          if (method === 'ssisStudio.readPackageXml') {
            return { packageName: 'Omitted', cleanGitMode: true, packageXml: omittedXml }
          }
          if (method === 'ssisStudio.applyPackageXml') {
            omittedApplyCalls.push(params)
            return { saved: true, executableCount: 1, protectionLevel: 'EncryptSensitiveWithUserKey' }
          }
          throw new Error(`Unexpected method: ${method}`)
        }) as never,
        updatePackageMetadata: vi.fn()
      },
      trust: { isTrusted: async () => true },
      router,
      registry: {
        getProfileView: () => undefined,
        createRemoteAppSession: createSessionOmitted,
        awaitRemoteAppSession: async () => ({ changed: true, cancelled: false, dialogResult: 'OK', updatedXml: omittedXml })
      },
      platform: 'darwin',
      tempRootDir: tempRoot,
      rdpGraceUnlinkMs: 5000,
      spawnRdpClient: () => {
        const p = new EventEmitter() as RdpProcessLike & EventEmitter
        queueMicrotask(() => p.emit('exit', 0))
        return p
      }
    })

    await expect(omittedClient.open({
      packageId: 'pkg-omit',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:rds-r2-host',
      mode: 'embedded-stream'
    })).rejects.toMatchObject({ code: 'SSIS_UNSUPPORTED_PROTECTION_LEVEL' })

    const omittedAutoRes = await omittedClient.open({
      packageId: 'pkg-omit',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:rds-r2-host',
      mode: 'auto'
    })
    expect(omittedAutoRes.supported).toBe(true)
    expect(omittedAutoRes.mode).toBe('rdp-remoteapp')
    expect(openWinFormsSpy).not.toHaveBeenCalled()
    expect(createSessionOmitted).toHaveBeenCalledWith('rds-r2-host', expect.objectContaining({ allowUserKey: true }))
    expect(omittedApplyCalls[0]?.allowUserKeyForRemoteApp).toBe(true)
    await omittedClient.cleanupAll()

    // 2b. Empty/whitespace Salt="" on <EncryptedData> MUST be treated as saltless DPAPI (matching C# string.IsNullOrWhiteSpace):
    const emptySaltXml = '<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="2"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#" Salt="   "><CipherData><CipherValue>DPAPI_EMPTY_SALT</CipherValue></CipherData></EncryptedData></DTS:Executable>'
    const emptySaltClient = new RemoteWinFormsClient({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-empty-salt',
          canonicalRoot: '/Users/dev/etl',
          canonicalPath: '/Users/dev/etl/EmptySalt.dtsx',
          relativePath: 'EmptySalt.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend: vi.fn(async () => ({
          packageName: 'EmptySalt',
          protectionLevel: 'EncryptSensitiveWithPassword',
          cleanGitMode: true,
          packageXml: emptySaltXml
        })) as never,
        updatePackageMetadata: vi.fn()
      },
      trust: { isTrusted: async () => true },
      router,
      registry: {
        getProfileView: () => undefined,
        createRemoteAppSession: vi.fn(),
        awaitRemoteAppSession: vi.fn()
      },
      platform: 'darwin'
    })
    await expect(emptySaltClient.open({
      packageId: 'pkg-empty-salt',
      targetKind: 'task',
      taskName: 'CustomTask',
      targetId: 'remote:rds-r2-host',
      mode: 'embedded-stream'
    })).rejects.toMatchObject({ code: 'SSIS_UNSUPPORTED_PROTECTION_LEVEL' })
    await emptySaltClient.cleanupAll()

    // 3. Renderer modal event bootstrap from null (when SsisWinFormsService routes into Tier 2A or Tier 2B):
    const readyEv: SsisRemoteWinFormsEvent = {
      type: 'winforms.sessionReady',
      sessionId: 'sess-boot-2a',
      mode: 'embedded-stream',
      targetLabel: 'Remote: WIN-2A',
      targetName: 'Execute SQL Task',
      width: 1024,
      height: 768,
      dpi: 96,
      dpiScale: 1,
      virtualOriginX: 0,
      virtualOriginY: 0,
      hostDesktopVisibleWarning: 'Visible on host desktop.'
    }
    const boot2A = bootstrapRemoteWinFormsSessionFromEvent(readyEv)
    expect(boot2A).not.toBeNull()
    expect(boot2A?.mode).toBe('embedded-stream')
    expect(boot2A?.status).toBe('streaming')
    expect(boot2A?.targetLabel).toBe('Remote: WIN-2A')
    expect(boot2A?.width).toBe(1024)

    // applyRemoteWinFormsEvent on existing session updates mode when winforms.sessionReady resolves mode!
    const existingAuto: RemoteWinFormsSessionView = {
      ...boot2A!,
      mode: 'rdp-remoteapp',
      status: 'connecting'
    }
    const transitioned = applyRemoteWinFormsEvent(existingAuto, readyEv)
    expect(transitioned?.mode).toBe('embedded-stream')
    expect(transitioned?.status).toBe('streaming')

    const launchedEv: SsisRemoteWinFormsEvent = {
      type: 'winforms.remoteAppLaunched',
      sessionId: 'sess-boot-2b',
      rdpHost: 'rds-2b.corp.local',
      rdpPort: 3389,
      remoteAppAlias: 'VariaSsisHost',
      expiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
      clientCommand: 'Windows App'
    }
    const boot2B = bootstrapRemoteWinFormsSessionFromEvent(launchedEv)
    expect(boot2B).not.toBeNull()
    expect(boot2B?.mode).toBe('rdp-remoteapp')
    expect(boot2B?.status).toBe('remoteapp-waiting')
    expect(boot2B?.rdpHost).toBe('rds-2b.corp.local')
    expect(boot2B?.rdpClientCommand).toBe('Windows App')

    // Non-bootstrap events (e.g., frame/closed) return null when no session is mounted.
    expect(bootstrapRemoteWinFormsSessionFromEvent({
      type: 'winforms.sessionClosed',
      sessionId: 'sess-missing',
      changed: false,
      cancelled: true,
      dialogResult: 'Cancel'
    })).toBeNull()
  })
})
