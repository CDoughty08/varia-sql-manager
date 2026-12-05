// Node-only Protocol v2 mock sidecar for testing SsisHostSupervisor cross-platform without .NET (keeps the docs CI lane .NET-free).
import { createHash, randomUUID } from 'node:crypto'
import { FrameKind, FrameParser, encodeFrame } from '../../src/shared/ipc/wire/frames.ts'
import { decodeControl, encodeControl } from '../../src/shared/ipc/wire/msgpack.ts'
import { PROTOCOL_VERSION, limits } from '../../src/shared/ipc/wire/protocol.ts'
import { ssisHostMethods, ssisHostStageLimits } from '../../src/shared/ssis-host/methods.ts'

const mode = process.argv[2] ?? 'ok'
const arg = process.argv[3]
const parser = new FrameParser({ maxBody: limits.requestBody, direction: 'toBackend' })
const stages = new Map()
const committedStages = new Map()
const abortedIds = []
let activeWinFormsSessionId = null
let generation = 0
let helloSent = false

function send(kind, id, frameArg, body) {
  process.stdout.write(encodeFrame(kind, id, frameArg, body ? encodeControl(body) : new Uint8Array()))
}

function respondOk(id, result) {
  send(FrameKind.RESPONSE, id, 0, { result })
}

function respondErr(id, code, message) {
  send(FrameKind.RESPONSE, id, 0, { error: { code, message } })
}

function handleRequest(id, envelope) {
  const { method, params } = envelope
  if (mode === 'crash-on-request') {
    process.stderr.write(`mock-ssishost: simulated crash on ${method}\n`)
    process.exit(1)
  }
  if (mode === 'hang') {
    return
  }
  switch (method) {
    case 'ssisHost.probe': {
      const targetBand = process.env.VARIA_SSIS_TARGET_BAND
      respondOk(id, {
        supported: true,
        arch: 'x64',
        runtime: `.NET Framework 4.8 (mock${targetBand ? `:${targetBand}` : ''})`,
        dpapiAvailable: true,
        staReady: true,
        bands: [
          { band: '15.0', sqlVersion: '2019', installed: mode !== 'no-bands' && targetBand === '15.0' },
          { band: '16.0', sqlVersion: '2022', installed: mode !== 'no-bands', assemblyVersion: '16.0.0.0' },
          { band: '17.0', sqlVersion: '2025', installed: mode !== 'no-bands' && targetBand === '17.0' }
        ]
      })
      return
    }
    case 'ssisHost.stage.begin': {
      const stageId = randomUUID()
      stages.set(stageId, {
        kind: params.kind,
        totalBytes: params.totalBytes,
        expectedChunks: params.expectedChunks,
        chunks: new Array(params.expectedChunks).fill(null),
        receivedChunks: 0,
        receivedBytes: 0
      })
      respondOk(id, {
        stageId,
        maxChunkBytes: ssisHostStageLimits.maxChunkBytes,
        maxTotalBytes: ssisHostStageLimits.maxTotalBytes
      })
      return
    }
    case 'ssisHost.stage.chunk': {
      if (mode === 'fail-chunk' && params.index === Number(arg ?? 1)) {
        respondErr(id, 'BACKEND_ERROR', 'Simulated chunk failure.')
        return
      }
      const entry = stages.get(params.stageId)
      if (!entry) return respondErr(id, 'NOT_FOUND', 'Stage not found.')
      const bytes = Buffer.from(params.dataBase64, 'base64')
      if (bytes.length > ssisHostStageLimits.maxChunkBytes) return respondErr(id, 'TOO_LARGE', 'Chunk too large.')
      entry.chunks[params.index] = bytes
      entry.receivedChunks++
      entry.receivedBytes += bytes.length
      respondOk(id, {
        stageId: params.stageId,
        index: params.index,
        receivedChunks: entry.receivedChunks,
        receivedBytes: entry.receivedBytes
      })
      return
    }
    case 'ssisHost.stage.commit': {
      const entry = stages.get(params.stageId)
      if (!entry) return respondErr(id, 'NOT_FOUND', 'Stage not found.')
      const full = Buffer.concat(entry.chunks)
      const sha256 = createHash('sha256').update(full).digest('hex')
      if (params.sha256 && params.sha256 !== sha256) {
        stages.delete(params.stageId)
        return respondErr(id, 'INVALID_PARAMS', 'SHA-256 mismatch.')
      }
      if (mode === 'bad-commit-sha') {
        respondOk(id, {
          stageId: params.stageId,
          committed: true,
          bytes: full.length,
          sha256: '0'.repeat(64)
        })
        return
      }
      committedStages.set(params.stageId, full)
      respondOk(id, {
        stageId: params.stageId,
        committed: true,
        bytes: full.length,
        sha256
      })
      return
    }
    case 'ssisHost.stage.abort': {
      committedStages.delete(params.stageId)
      const existed = stages.delete(params.stageId)
      if (existed) {
        abortedIds.push(params.stageId)
        process.stderr.write(`mock-ssishost: aborted ${params.stageId}\n`)
      }
      respondOk(id, { stageId: params.stageId, aborted: existed })
      return
    }
    case 'ssisHost.dpapi.protect': {
      const entropy = params.entropyBase64 ?? ''
      const wrapped = Buffer.from(`dpapi:${entropy}:${params.dataBase64}`, 'utf8').toString('base64')
      respondOk(id, { protectedBase64: wrapped })
      return
    }
    case 'ssisHost.dpapi.unprotect': {
      const decoded = Buffer.from(params.protectedBase64, 'base64').toString('utf8')
      const prefix = `dpapi:${params.entropyBase64 ?? ''}:`
      if (!decoded.startsWith(prefix)) return respondErr(id, 'DPAPI_ERROR', 'DPAPI unprotect failed.')
      respondOk(id, { dataBase64: decoded.slice(prefix.length) })
      return
    }
    case 'ssisHost.connection.test': {
      respondOk(id, {
        ok: true,
        status: 'succeeded',
        elapsedMs: 9,
        message: `Mock host verified ${params.creationName} connection.`
      })
      return
    }
    case 'ssisHost.winforms.open': {
      let xml = ''
      if (params.stageId) {
        const buf = committedStages.get(params.stageId)
        if (!buf) return respondErr(id, 'NOT_FOUND', 'Committed stage not found.')
        xml = buf.toString('utf8')
        committedStages.delete(params.stageId)
        stages.delete(params.stageId)
      } else if (params.packageXmlBase64) {
        xml = Buffer.from(params.packageXmlBase64, 'base64').toString('utf8')
      } else {
        return respondErr(id, 'INVALID_PARAMS', 'stageId or packageXmlBase64 required.')
      }

      if (mode === 'winforms-hang') {
        activeWinFormsSessionId = params.sessionId ?? 'active'
        process.stderr.write(`mock-ssishost: winforms open hanging (${activeWinFormsSessionId})\n`)
        return
      }
      if (mode === 'winforms-cancel') {
        respondOk(id, {
          changed: false,
          cancelled: true,
          dialogResult: 'Cancel'
        })
        return
      }
      const updatedXml = xml.replace('</DTS:Executable>', '<!-- winforms-edited --></DTS:Executable>')
      respondOk(id, {
        changed: true,
        cancelled: false,
        dialogResult: 'OK',
        updatedXml
      })
      return
    }
    case 'ssisHost.winforms.bringToFront': {
      const active = activeWinFormsSessionId !== null && (!params?.sessionId || params.sessionId === activeWinFormsSessionId)
      respondOk(id, {
        focused: active,
        active,
        hasWindow: active
      })
      return
    }
    default:
      respondErr(id, 'METHOD_NOT_FOUND', `Unknown method ${method}`)
  }
}

process.stdin.on('data', chunk => {
  for (const frame of parser.push(chunk)) {
    if (frame.kind === FrameKind.HELLO && !helloSent) {
      const hello = decodeControl(frame.body)
      generation = hello.generation
      helloSent = true
      const methods = mode === 'bad-hello' ? ssisHostMethods.slice(0, -1) : [...ssisHostMethods]
      send(FrameKind.HELLO, 0, 0, {
        version: PROTOCOL_VERSION,
        generation,
        pid: process.pid,
        runtime: '.NET Framework 4.8 (mock)',
        platform: 'Windows 11 (mock)',
        arch: 'x64',
        maxFrameBytes: limits.requestBody,
        methods
      })
      continue
    }
    if (frame.kind === FrameKind.PING) {
      if (mode !== 'silent') send(FrameKind.PONG, 0, frame.arg)
      continue
    }
    if (frame.kind === FrameKind.CANCEL) {
      respondErr(frame.id, 'CANCELLED', 'Cancelled by main.')
      continue
    }
    if (frame.kind === FrameKind.REQUEST) {
      handleRequest(frame.id, decodeControl(frame.body))
    }
  }
})

process.stdin.on('end', () => {
  if (mode === 'slow-exit') {
    setTimeout(() => process.exit(0), 60)
    return
  }
  process.exit(0)
})
