// Node-only Protocol v2 mock sidecar for testing SsisHostSupervisor cross-platform without .NET (keeps the docs CI lane .NET-free).
import { createHash, randomUUID } from 'node:crypto'
import { writeSync } from 'node:fs'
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
const activeExecutions = new Map()
const loadedScripts = new Map()
const initialDirectory = process.cwd()
let activeWinFormsSessionId = null
let mockClipboardText = 'SELECT 1 AS MockRemoteClip'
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
    writeSync(2, `mock-ssishost: simulated crash on ${method}\n`)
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
          { band: '15.0', sqlVersion: '2019', installed: mode !== 'no-bands' && mode !== '17-only' && targetBand === '15.0' },
          { band: '16.0', sqlVersion: '2022', installed: mode !== 'no-bands' && mode !== '17-only', assemblyVersion: '16.0.0.0' },
          { band: '17.0', sqlVersion: '2025', installed: mode === '17-only' || (mode !== 'no-bands' && targetBand === '17.0') }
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
        send(FrameKind.EVENT, id, 0, {
          type: 'winforms.windowReady',
          sessionId: activeWinFormsSessionId
        })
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
      if (params.stream) {
        const sid = params.sessionId ?? 'stream-session'
        activeWinFormsSessionId = sid
        const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
        send(FrameKind.EVENT, id, 0, {
          type: 'winforms.sessionReady',
          sessionId: sid,
          width: params.viewportWidth ?? 800,
          height: params.viewportHeight ?? 600,
          dpi: 96,
          dpiScale: 1,
          virtualOriginX: 0,
          virtualOriginY: 0,
          hostDesktopVisibleWarning: 'The Windows SSIS editor is currently visible on the interactive Windows host desktop.'
        })
        send(FrameKind.EVENT, id, 0, {
          type: 'winforms.frame',
          sessionId: sid,
          seq: 1,
          fullFrame: true,
          width: params.viewportWidth ?? 800,
          height: params.viewportHeight ?? 600,
          dpi: 96,
          dpiScale: 1,
          virtualOriginX: 0,
          virtualOriginY: 0,
          tiles: [{ x: 0, y: 0, width: 1, height: 1, format: 'png', dataBase64: tinyPngBase64 }]
        })
        if (mode === 'winforms-stream-hold') {
          return
        }
        activeWinFormsSessionId = null
      }
      send(FrameKind.EVENT, id, 0, {
        type: 'winforms.windowReady',
        sessionId: params.sessionId ?? 'active'
      })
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
    case 'ssisHost.winforms.input': {
      const active = activeWinFormsSessionId !== null && params?.sessionId === activeWinFormsSessionId
      respondOk(id, {
        accepted: active,
        active,
        screenX: Math.round(params?.x ?? 0),
        screenY: Math.round(params?.y ?? 0)
      })
      return
    }
    case 'ssisHost.winforms.clipboard': {
      const active = activeWinFormsSessionId !== null && params?.sessionId === activeWinFormsSessionId
      if (params?.action === 'set') {
        if (active && typeof params.text === 'string') mockClipboardText = params.text
        respondOk(id, { ok: active, active, action: 'set' })
      } else {
        respondOk(id, { ok: active, active, action: 'get', ...(active ? { text: mockClipboardText, truncated: false } : {}) })
      }
      return
    }
    case 'ssisHost.winforms.resize': {
      const active = activeWinFormsSessionId !== null && params?.sessionId === activeWinFormsSessionId
      respondOk(id, {
        resized: active,
        active,
        width: params?.width ?? 800,
        height: params?.height ?? 600
      })
      return
    }
    case 'ssisHost.exec.run': {
      if (!params?.trusted) {
        respondErr(id, 'SSIS_UNTRUSTED_WORKSPACE', 'Local SSIS execution is blocked in Restricted (Untrusted) Mode.')
        return
      }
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

      if (params.variableOverrides && typeof params.variableOverrides === 'object') {
        for (const k of Object.keys(params.variableOverrides)) {
          if (k.toLowerCase().startsWith('system::')) {
            return respondErr(id, 'INVALID_PARAMS', `Overriding System:: variable '${k}' is not permitted.`)
          }
        }
      }

      const sensitiveVarPattern = /(password|passwd|(?<![a-z])pwd(?![a-z])|secret|token|key|connection\s*string|connstr|credential|bearer)/i
      const computeMockVariableMutations = () => {
        if (!params.variableOverrides || typeof params.variableOverrides !== 'object') return undefined
        const out = {}
        for (const [k, spec] of Object.entries(params.variableOverrides)) {
          if (!k.toLowerCase().startsWith('user::')) continue
          if (sensitiveVarPattern.test(k)) continue
          if (!spec || typeof spec !== 'object') continue
          out[k] = {
            dataType: typeof spec.dataType === 'string' ? spec.dataType : 'String',
            ...(spec.value !== undefined ? { value: spec.value } : {})
          }
        }
        return Object.keys(out).length > 0 ? out : undefined
      }

      const runId = params.runId ?? randomUUID()
      const scope = params.scope ?? 'package'
      const targetBand = params.targetBand ?? '16.0'
      const skipped = []
      const execTags = [...xml.matchAll(/<DTS:Executable\b([^>]*)>/g)]
      const executables = []
      for (const m of execTags) {
        const attrs = m[1] ?? ''
        const typeMatch = /DTS:ExecutableType="([^"]+)"/.exec(attrs)
        const nameMatch = /DTS:ObjectName="([^"]+)"/.exec(attrs)
        const idMatch = /DTS:DTSID="([^"]+)"/.exec(attrs)
        const type = typeMatch?.[1] ?? ''
        const name = nameMatch?.[1] ?? ''
        if (!name || type === 'Microsoft.Package') continue
        const isContainer = type.startsWith('STOCK:')
        executables.push({ name, dtsId: idMatch?.[1], isContainer })
      }
      const leafTasks = executables.filter(e => !e.isContainer)
      const taskNames = leafTasks.length > 0
        ? leafTasks.map(e => e.name)
        : (executables.length > 0 ? executables.map(e => e.name) : ['Prepare Staging', 'Load FactSales', 'Archive Batch'])
      const firstContainer = executables.find(e => e.isContainer)

      const emitEvent = body => send(FrameKind.EVENT, id, 0, body)
      const state = { id, runId, cancelled: false, paused: false, resumeTimer: null, finishTimer: null }
      activeExecutions.set(runId, state)

      emitEvent({
        type: 'execution.started',
        runId,
        scope,
        targetBand,
        ssisHostPid: process.pid,
        skippedExecutableIds: skipped
      })

      if (mode === 'script-runtime') {
        // Model ManagedDTS loading the first assembly under a project name for this process.
        // The fixture uses short action names as the decoded contents of its fake assemblies.
        const script = /<ScriptProject Name="([^"]+)"><BinaryItem>([^<]+)<\/BinaryItem>/.exec(xml)
        if (script && !loadedScripts.has(script[1])) loadedScripts.set(script[1], Buffer.from(script[2], 'base64').toString())
        const action = script && loadedScripts.get(script[1])
        const dirty = process.env.VARIA_MOCK_SCRIPT_STATE === 'dirty' || process.cwd() !== initialDirectory
        if (action === 'Mutate') {
          process.env.VARIA_MOCK_SCRIPT_STATE = 'dirty'
          process.chdir('tests')
        }
        const failed = action === 'Failure' || dirty
        activeExecutions.delete(runId)
        respondOk(id, {
          ok: !failed, status: failed ? 'failed' : 'succeeded', elapsedMs: 1, ssisHostPid: process.pid,
          errorCount: failed ? 1 : 0, warningCount: 0, droppedEvents: 0, skippedExecutableIds: skipped,
          message: dirty ? 'Inherited script state' : action || 'No script'
        })
        return
      }

      const runTasks = () => {
        if (state.cancelled) return
        let seq = 10
        const first = taskNames[0] ?? 'Prepare Staging'
        const second = taskNames[1] ?? 'Load FactSales'
        emitEvent({
          type: 'execution.nodeStatus',
          runId,
          updates: [{ name: first, status: 'running' }]
        })
        emitEvent({
          type: 'execution.log',
          runId,
          entries: [{
            seq: seq++,
            timestamp: new Date().toISOString(),
            level: 'info',
            source: first,
            message: `Executing '${first}' in-memory via ManagedDTS ${targetBand}.`
          }]
        })

        state.finishTimer = setTimeout(() => {
          if (state.cancelled) return
          emitEvent({
            type: 'execution.nodeStatus',
            runId,
            updates: [
              { name: first, status: 'succeeded', durationMs: 42 },
              ...(second !== first ? [{ name: second, status: 'succeeded', durationMs: 118 }] : [])
            ]
          })
          emitEvent({
            type: 'execution.rowCounts',
            runId,
            updates: [
              { pathName: 'Source -> Lookup', sourceName: 'OLE DB Source', destName: 'Lookup DimCustomer', rows: 142800, active: false },
              { pathName: 'Lookup -> FactSales', sourceName: 'Lookup DimCustomer', destName: 'OLE DB Destination', rows: 142764, active: false }
            ]
          })
          emitEvent({
            type: 'execution.log',
            runId,
            entries: [
              { seq: seq++, timestamp: new Date().toISOString(), level: 'rows', source: second, message: `"OLE DB Source" wrote 142,800 rows.`, rows: 142800 },
              { seq: seq++, timestamp: new Date().toISOString(), level: 'info', source: 'Package', message: 'Local SSIS execution completed cleanly.' }
            ]
          })
          activeExecutions.delete(runId)
          const mockMutations = computeMockVariableMutations()
          respondOk(id, {
            ok: true,
            status: 'succeeded',
            elapsedMs: 160,
            ssisHostPid: process.pid,
            errorCount: 0,
            warningCount: 0,
            droppedEvents: 0,
            skippedExecutableIds: skipped,
            message: 'Local SSIS execution succeeded.',
            ...(mockMutations ? { variableMutations: mockMutations } : {}),
            ...(mode === 'exec-with-perf' ? {
              spans: [
                {
                  spanId: `span-${runId}-1`,
                  nodeId: leafTasks[0]?.dtsId ?? first,
                  executableId: leafTasks[0]?.dtsId ?? first,
                  executableName: first,
                  executablePath: `Package\\${first}`,
                  kind: 'ExecuteSql',
                  status: 'succeeded',
                  startedAtMs: 0,
                  endedAtMs: 84,
                  durationMs: 84,
                  iterationIndex: 1
                },
                {
                  spanId: `span-${runId}-2`,
                  nodeId: leafTasks[1]?.dtsId ?? second,
                  executableId: leafTasks[1]?.dtsId ?? second,
                  executableName: second,
                  executablePath: `Package\\${second}`,
                  kind: 'DataFlow',
                  status: 'succeeded',
                  startedAtMs: 85,
                  endedAtMs: 160,
                  durationMs: 75,
                  iterationIndex: 1,
                  rowsProcessed: 142800,
                  rowsPerSec: 1904000
                }
              ],
              nodeStats: [
                {
                  nodeId: leafTasks[0]?.dtsId ?? first,
                  executableId: leafTasks[0]?.dtsId ?? first,
                  executableName: first,
                  executablePath: `Package\\${first}`,
                  kind: 'ExecuteSql',
                  status: 'succeeded',
                  minStartMs: 0,
                  maxEndMs: 84,
                  totalDurationMs: 84,
                  executionCount: 1
                },
                {
                  nodeId: leafTasks[1]?.dtsId ?? second,
                  executableId: leafTasks[1]?.dtsId ?? second,
                  executableName: second,
                  executablePath: `Package\\${second}`,
                  kind: 'DataFlow',
                  status: 'succeeded',
                  minStartMs: 85,
                  maxEndMs: 160,
                  totalDurationMs: 75,
                  executionCount: 1,
                  rowsProcessed: 142800,
                  rowsPerSec: 1904000
                }
              ],
              spansTruncated: false,
              totalSpanCount: 2
            } : {})
          })
        }, mode === 'exec-slow' ? 500 : 15)
      }

      if (params.pauseAtStart) {
        state.paused = true
        const proxyPid = process.pid + 2552
        // In exec-showcase mode (used for visual inspection), show an active paused run with live progress badges & logs.
        if (mode === 'exec-showcase') {
          const first = leafTasks[0]?.name ?? taskNames[0] ?? 'Prepare Staging'
          const second = leafTasks[1]?.name ?? taskNames[1] ?? 'Load FactSales'
          const firstId = leafTasks[0]?.dtsId
          const secondId = leafTasks[1]?.dtsId
          emitEvent({
            type: 'execution.nodeStatus',
            runId,
            updates: [
              { ...(firstId ? { executableId: firstId } : {}), name: first, status: 'succeeded', durationMs: 84 },
              ...(firstContainer ? [{ ...(firstContainer.dtsId ? { executableId: firstContainer.dtsId } : {}), name: firstContainer.name, status: 'running' }] : []),
              ...(second !== first ? [{ ...(secondId ? { executableId: secondId } : {}), name: second, status: 'running' }] : [])
            ]
          })
          emitEvent({
            type: 'execution.rowCounts',
            runId,
            updates: [
              { pathName: 'stg.SalesRaw -> DimCustomer', sourceName: 'OLE DB Source', destName: 'Lookup DimCustomer', rows: 142800, active: true },
              { pathName: 'Derived Column -> dw.FactSales', sourceName: 'Derived Column', destName: 'OLE DB Destination', rows: 142764, active: true }
            ]
          })
          emitEvent({
            type: 'execution.log',
            runId,
            entries: [
              { seq: 1, timestamp: new Date().toISOString(), level: 'info', source: 'Varia.SsisHost', message: `Loaded package strictly in memory via ManagedDTS ${targetBand} (0 temp files).` },
              { seq: 2, timestamp: new Date().toISOString(), level: 'info', source: first, message: `Finished '${first}' (succeeded, 84 ms).` },
              { seq: 3, timestamp: new Date().toISOString(), level: 'rows', source: second, message: '"OLE DB Source" wrote 142,800 rows to Lookup DimCustomer.', rows: 142800 },
              { seq: 4, timestamp: new Date().toISOString(), level: 'warning', source: second, message: '36 unmatched customer keys routed to ErrorRows.csv.' },
              { seq: 5, timestamp: new Date().toISOString(), level: 'info', source: 'Varia.SsisHost', message: `Paused at start — Varia.SsisHost PID ${process.pid}, .NET Script Proxy PID ${proxyPid}. Attach debugger and click Resume.` }
            ]
          })
        } else {
          emitEvent({
            type: 'execution.log',
            runId,
            entries: [{
              seq: 1,
              timestamp: new Date().toISOString(),
              level: 'info',
              source: 'Varia.SsisHost',
              message: `Paused at start — Varia.SsisHost PID ${process.pid}, .NET Script Proxy PID ${proxyPid}.`
            }]
          })
        }
        emitEvent({
          type: 'execution.paused',
          runId,
          ssisHostPid: process.pid,
          scriptProxyPid: proxyPid,
          targetBand,
          scope,
          message: `Paused at start — attach debugger to Varia.SsisHost (PID ${process.pid}) or .NET Script Proxy (PID ${proxyPid}).`
        })
        state.onResume = () => {
          state.paused = false
          emitEvent({ type: 'execution.resumed', runId, ssisHostPid: process.pid })
          runTasks()
        }
        return
      }

      runTasks()
      return
    }
    case 'ssisHost.exec.resume': {
      const state = activeExecutions.get(params.runId)
      if (!state || !state.paused || state.cancelled) {
        respondOk(id, { runId: params.runId, resumed: false, found: Boolean(state) })
        return
      }
      respondOk(id, { runId: params.runId, resumed: true, found: true })
      state.onResume?.()
      return
    }
    case 'ssisHost.exec.stop': {
      const state = activeExecutions.get(params.runId)
      if (!state) {
        respondOk(id, { runId: params.runId, stopped: false, found: false })
        return
      }
      state.cancelled = true
      if (state.finishTimer) clearTimeout(state.finishTimer)
      activeExecutions.delete(params.runId)
      respondOk(id, { runId: params.runId, stopped: true, found: true })
      respondOk(state.id, {
        ok: false,
        status: 'cancelled',
        elapsedMs: 10,
        ssisHostPid: process.pid,
        errorCount: 0,
        warningCount: 0,
        droppedEvents: 0,
        skippedExecutableIds: [],
        message: 'Local SSIS execution was canceled.'
      })
      return
    }
    case 'ssisHost.extensions.list': {
      const band = params?.targetBand
      if (mode === 'no-bands' || (mode === 'only-17' && band && band !== '17.0')) {
        respondOk(id, {
          supported: true,
          installed: false,
          ...(band ? { band } : {}),
          tasks: [],
          components: [],
          connections: [],
          truncated: false,
          message: `ManagedDTS ${band ?? 'runtime'} is not installed.`
        })
        return
      }
      const resolvedBand = band ?? (mode === 'only-17' ? '17.0' : '17.0')
      const sqlVersion = resolvedBand === '15.0' ? '2019' : resolvedBand === '16.0' ? '2022' : '2025'
      // Tiny valid 1x1 blue PNG for exercising component-registered icon rendering in mock tests.
      const mockPngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
      respondOk(id, {
        supported: true,
        installed: true,
        band: resolvedBand,
        sqlVersion,
        tasks: [
          {
            id: 'Microsoft.SqlServer.IntegrationService.ExtensibleFileTask.ExtensibleFileTask',
            name: 'Flexible File Task',
            creationName: 'Microsoft.SqlServer.IntegrationService.ExtensibleFileTask.ExtensibleFileTask, Microsoft.SqlServer.IntegrationService.Cloud.ExtensibleFileTask, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
            description: 'Performs file system operations on Azure Blob Storage and ADLS Gen2.',
            uiTypeName: 'Microsoft.SqlServer.IntegrationService.ExtensibleFileTask.UI.ExtensibleFileTaskUI, Microsoft.SqlServer.IntegrationService.Cloud.ExtensibleFileTask.UI, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
            taskContact: 'Extensible File Task; Microsoft Corporation',
            isThirdParty: true,
            vendor: 'Azure Feature Pack',
            iconDataUrl: mockPngDataUrl
          },
          {
            id: 'Microsoft.SqlServer.IntegrationService.DwTasks.CopyToDwTask',
            name: 'Azure Synapse Analytics Task',
            creationName: 'Microsoft.SqlServer.IntegrationService.DwTasks.CopyToDwTask, Microsoft.SqlServer.IntegrationService.Cloud.DwTasks, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
            description: 'Copy data to Azure Synapse Analytics dedicated SQL pool.',
            uiTypeName: 'Microsoft.SqlServer.IntegrationService.DwTasks.UI.CopyToDwTaskUI, Microsoft.SqlServer.IntegrationService.Cloud.DwTasks.UI, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
            isThirdParty: true,
            vendor: 'Azure Feature Pack'
          }
        ],
        components: [
          {
            id: 'Microsoft.SqlServer.IntegrationService.ExtensibleFileComponents.Source.ExtensibleFileSource',
            name: 'Flexible File Source',
            creationName: 'Microsoft.SqlServer.IntegrationService.ExtensibleFileComponents.Source.ExtensibleFileSource, Microsoft.SqlServer.IntegrationService.Cloud.ExtensibleFileComponents, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
            role: 'source',
            description: 'Extracts data from Text, Avro, Orc, and Parquet files in Azure Storage.',
            uiTypeName: 'Microsoft.SqlServer.IntegrationService.ExtensibleFileComponents.UI.ExtensibleFileSrcUI, Microsoft.SqlServer.IntegrationService.Cloud.ExtensibleFileComponents.UI, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
            isThirdParty: true,
            vendor: 'Azure Feature Pack',
            iconDataUrl: mockPngDataUrl
          },
          {
            id: 'Microsoft.SqlServer.IntegrationService.CloudComponents.Destination.AzBlobDest',
            name: 'Azure Blob Destination',
            creationName: 'Microsoft.SqlServer.IntegrationService.CloudComponents.Destination.AzBlobDest, Microsoft.SqlServer.IntegrationService.CloudComponents, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
            role: 'destination',
            description: 'Loads data into a blob in Azure Storage.',
            uiTypeName: 'Microsoft.SqlServer.IntegrationService.CloudComponents.UI.AzureBlob.AzBlobDestnUI, Microsoft.SqlServer.IntegrationService.CloudComponents.UI, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
            isThirdParty: true,
            vendor: 'Azure Feature Pack'
          }
        ],
        connections: [
          {
            id: 'Microsoft.SqlServer.IntegrationService.CloudConnections.AzureStorageCM.AzureStorageConnMgr',
            name: 'SSIS Connection Manager for Azure Storage',
            creationName: 'Microsoft.SqlServer.IntegrationService.CloudConnections.AzureStorageCM.AzureStorageConnMgr, Microsoft.SqlServer.IntegrationService.CloudConnections, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
            connectionType: 'AzureStorage',
            description: 'Connection manager for Azure Storage account',
            isThirdParty: true,
            vendor: 'Azure Feature Pack'
          }
        ],
        truncated: false
      })
      return
    }
    case 'ssisHost.exec.validate': {
      if (!params.trusted) {
        return respondErr(id, 'SSIS_UNTRUSTED_WORKSPACE', 'Validation blocked in Restricted Mode.')
      }
      const kind = params.kind ?? 'package'
      if (kind === 'project' && !params.packageEntryName) {
        return respondErr(id, 'INVALID_PARAMS', 'Project validation requires packageEntryName.')
      }
      const staged = params.stageId ? committedStages.get(params.stageId) : undefined
      if (params.stageId && !staged) {
        return respondErr(id, 'NOT_FOUND', 'Staged payload not found.')
      }
      if (params.stageId) committedStages.delete(params.stageId)
      if (mode === 'validate-fail') {
        respondOk(id, {
          ok: false,
          status: 'failed',
          mode: kind,
          elapsedMs: 42,
          errorCount: 1,
          warningCount: 1,
          infoCount: 0,
          truncated: false,
          diagnostics: [
            {
              code: '0xC001000E',
              severity: 'error',
              source: 'validate',
              message: 'Connection manager Stage_SQL could not be acquired.',
              nodeId: '{22222222-2222-2222-2222-222222222221}',
              refId: 'Package\\Prepare Staging',
              objectName: 'Prepare Staging'
            },
            {
              code: '0x80040E14',
              severity: 'warning',
              source: 'validate',
              message: 'Truncation may occur due to inserting data flow column.',
              nodeId: '{22222222-2222-2222-2222-222222222222}',
              refId: 'Package\\Load FactSales',
              objectName: 'Load FactSales',
              surface: 'dataFlow',
              parentTaskId: '{22222222-2222-2222-2222-222222222222}'
            }
          ],
          message: 'Package validation reported errors.',
          code: 'VALIDATION_FAILED'
        })
        return
      }
      respondOk(id, {
        ok: true,
        status: 'succeeded',
        mode: kind,
        elapsedMs: 18,
        errorCount: 0,
        warningCount: 0,
        infoCount: 0,
        truncated: false,
        diagnostics: [],
        message: 'Package validation succeeded with no errors.'
      })
      return
    }
    case 'ssisHost.extensions.inspect': {
      if (!params?.trusted) {
        return respondErr(id, 'SSIS_UNTRUSTED_WORKSPACE', 'Extension inspection blocked in Restricted Mode.')
      }
      if (params.stageId) {
        const staged = committedStages.get(params.stageId)
        if (!staged) return respondErr(id, 'NOT_FOUND', 'Staged payload not found.')
        committedStages.delete(params.stageId)
        stages.delete(params.stageId)
      }
      const targetName = params.componentName ?? params.taskName ?? 'Custom Extension'
      respondOk(id, {
        ok: true,
        status: 'succeeded',
        targetKind: params.targetKind ?? 'task',
        targetName,
        creationName: 'Vendor.BigQueryTask, Vendor.Ssis, Version=1.0.0.0',
        typeName: 'Vendor.Ssis.BigQueryQueryTask',
        uiTypeName: 'Vendor.Ssis.UI.Ace.CodeEditor.BigQueryTaskUI',
        usesAceCodeEditor: true,
        reflectionMode: 'managedDts',
        categories: ['Query & Script', 'General', 'Execution', 'Security'],
        properties: [
          {
            name: 'QueryText',
            displayName: 'Query Text',
            category: 'Query & Script',
            description: 'GoogleSQL query executed on BigQuery (Ace.CodeEditor field).',
            clrType: 'System.String',
            editorKind: 'code',
            codeLanguage: 'googlesql',
            value: 'SELECT customer_id, SUM(net_amount) AS revenue\nFROM `analytics.prod.fact_orders`\nWHERE order_date >= CURRENT_DATE() - 30\nGROUP BY 1',
            readOnly: false,
            isSensitive: false,
            isCustomProperty: true,
            expressionSupported: true,
            multiline: true,
            layoutHint: { tab: 'Query & Script', section: 'Query & Script', order: 0, rowSpan: 8, controlHint: 'Ace.CodeEditor' }
          },
          {
            name: 'ProjectId',
            displayName: 'Project Id',
            category: 'General',
            description: 'Target GCP billing project.',
            clrType: 'System.String',
            editorKind: 'text',
            value: 'analytics-prod-2026',
            readOnly: false,
            isSensitive: false,
            isCustomProperty: true,
            expressionSupported: true,
            multiline: false,
            layoutHint: { tab: 'Properties', section: 'General', order: 1, rowSpan: 1, controlHint: 'TextBox' }
          },
          {
            name: 'ExecutionMode',
            displayName: 'Execution Mode',
            category: 'Execution',
            description: 'Job execution priority.',
            clrType: 'Vendor.Ssis.ExecutionMode',
            editorKind: 'enum',
            value: 'Interactive',
            readOnly: false,
            isSensitive: false,
            isCustomProperty: true,
            expressionSupported: false,
            standardValues: ['Interactive', 'Batch'],
            standardValuesExclusive: true,
            multiline: false,
            layoutHint: { tab: 'Properties', section: 'Execution', order: 2, rowSpan: 1, controlHint: 'ComboBox' }
          },
          {
            name: 'TimeoutSeconds',
            displayName: 'Timeout Seconds',
            category: 'Execution',
            description: 'Maximum query timeout in seconds.',
            clrType: 'System.Int32',
            editorKind: 'number',
            value: 120,
            readOnly: false,
            isSensitive: false,
            isCustomProperty: true,
            expressionSupported: true,
            multiline: false,
            layoutHint: { tab: 'Properties', section: 'Execution', order: 3, rowSpan: 1, controlHint: 'NumericUpDown' }
          },
          {
            name: 'DryRun',
            displayName: 'Dry Run',
            category: 'Execution',
            description: 'Validate query bytes without executing.',
            clrType: 'System.Boolean',
            editorKind: 'boolean',
            value: false,
            readOnly: false,
            isSensitive: false,
            isCustomProperty: true,
            expressionSupported: false,
            multiline: false,
            layoutHint: { tab: 'Properties', section: 'Execution', order: 4, rowSpan: 1, controlHint: 'CheckBox' }
          },
          {
            name: 'ServiceAccountSecret',
            displayName: 'Service Account Secret',
            category: 'Security',
            description: 'Sensitive credential redacted on inspection.',
            clrType: 'System.String',
            editorKind: 'password',
            readOnly: false,
            isSensitive: true,
            hasSecretValue: true,
            isCustomProperty: true,
            expressionSupported: false,
            multiline: false,
            layoutHint: { tab: 'Security', section: 'Security', order: 5, rowSpan: 1, controlHint: 'PasswordBox' }
          }
        ]
      })
      return
    }
    case 'ssisHost.extensions.applyAndValidate': {
      if (!params?.trusted) {
        return respondErr(id, 'SSIS_UNTRUSTED_WORKSPACE', 'Extension update blocked in Restricted Mode.')
      }
      let xml = ''
      if (params.stageId) {
        const staged = committedStages.get(params.stageId)
        if (!staged) return respondErr(id, 'NOT_FOUND', 'Staged payload not found.')
        xml = staged.toString('utf8')
        committedStages.delete(params.stageId)
        stages.delete(params.stageId)
      } else if (params.packageXmlBase64) {
        xml = Buffer.from(params.packageXmlBase64, 'base64').toString('utf8')
      }
      const count = Array.isArray(params.updates) ? params.updates.length : 0
      respondOk(id, {
        ok: true,
        status: 'succeeded',
        changed: count > 0,
        changedCount: count,
        ...(count > 0 ? { updatedXml: xml || '<DTS:Executable />' } : {}),
        validationOk: true,
        diagnostics: [],
        message: `Applied ${count} property update${count === 1 ? '' : 's'} cleanly.`
      })
      return
    }
    case 'ssisHost.exec.viewerControl': {
      const action = params?.action ?? 'pause'
      const state = action === 'pause' ? 'paused'
        : action === 'resume' ? 'streaming'
          : action === 'stepBuffer' ? 'stepping'
            : 'detached'
      respondOk(id, {
        runId: params?.runId ?? '',
        viewerId: params?.viewerId ?? '',
        action,
        applied: true,
        found: true,
        state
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
      for (const [runId, st] of activeExecutions) {
        if (st.id === frame.id) {
          st.cancelled = true
          if (st.finishTimer) clearTimeout(st.finishTimer)
          activeExecutions.delete(runId)
          break
        }
      }
      respondErr(frame.id, 'CANCELLED', 'Canceled by main.')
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
