// Node-only Protocol v2 mock sidecar for testing ScriptLangSupervisor cross-platform without .NET
// (preserves the .NET-free docs CI lane and tests/idle-waits.test.ts).
import { randomUUID } from 'node:crypto'
import { FrameKind, FrameParser, encodeFrame } from '../../src/shared/ipc/wire/frames.ts'
import { decodeControl, encodeControl } from '../../src/shared/ipc/wire/msgpack.ts'
import { PROTOCOL_VERSION, limits } from '../../src/shared/ipc/wire/protocol.ts'
import { scriptLangMethods } from '../../src/shared/ssis-lang-host/methods.ts'

const mode = process.argv[2] ?? 'ok'
const parser = new FrameParser({ maxBody: limits.requestBody, direction: 'toBackend' })
const sessions = new Map()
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
    process.stderr.write(`mock-scriptlang: simulated crash on ${method}\n`)
    process.exit(1)
  }
  if (mode === 'hang') return

  switch (method) {
    case 'scriptLang.health':
      respondOk(id, {
        runtime: '.NET 11.0 (mock)',
        roslynVersion: '5.0.0.0-mock',
        activeSessions: sessions.size,
        maxSessions: 16,
        analyzersEnabled: false
      })
      return
    case 'scriptLang.openSession': {
      const files = Array.isArray(params.files) ? params.files : []
      for (const file of files) {
        if (/^\s*#(r|load)\b/m.test(file.content ?? '')) {
          return respondErr(id, 'SCRIPT_DIRECTIVE_FORBIDDEN', 'C# scripting directives (#r / #load) are forbidden.')
        }
      }
      const sharedLibs = Array.isArray(params.sharedLibraries) ? params.sharedLibraries : []
      const sessionId = params.sessionId || randomUUID()
      const fileMap = new Map()
      for (const file of files) fileMap.set(`primary::${file.relativePath}`, file.content ?? '')
      for (const lib of sharedLibs) {
        for (const file of lib.files ?? []) fileMap.set(`${lib.projectId}::${file.relativePath}`, file.content ?? '')
      }
      sessions.set(sessionId, { version: 1, files: fileMap, sharedLibs })
      respondOk(id, {
        sessionId,
        version: 1,
        fileCount: fileMap.size,
        sharedLibraryCount: sharedLibs.length,
        referenceCount: 12,
        referenceNames: ['System.Private.CoreLib.dll', 'System.Runtime.dll']
      })
      return
    }
    case 'scriptLang.updateDocument': {
      const session = sessions.get(params.sessionId)
      if (!session) return respondErr(id, 'NOT_FOUND', 'Session not found.')
      if (/^\s*#(r|load)\b/m.test(params.content ?? '')) {
        return respondErr(id, 'SCRIPT_DIRECTIVE_FORBIDDEN', 'C# scripting directives (#r / #load) are forbidden.')
      }
      session.files.set(`${params.projectId}::${params.relativePath}`, params.content ?? '')
      session.version++
      respondOk(id, {
        sessionId: params.sessionId,
        version: session.version,
        fileCount: session.files.size
      })
      return
    }
    case 'scriptLang.diagnostics': {
      const session = sessions.get(params.sessionId)
      if (!session) return respondErr(id, 'NOT_FOUND', 'Session not found.')
      const items = []
      for (const [key, content] of session.files.entries()) {
        const [projectId, relativePath] = key.split('::')
        if (content.includes('undefinedSymbol')) {
          items.push({
            projectId,
            relativePath,
            id: 'CS0103',
            severity: 'error',
            message: "The name 'undefinedSymbol' does not exist in the current context",
            startLine: 1,
            startColumn: 1,
            endLine: 1,
            endColumn: 16
          })
        }
      }
      respondOk(id, { sessionId: params.sessionId, version: session.version, items, truncated: false })
      return
    }
    case 'scriptLang.complete': {
      const session = sessions.get(params.sessionId)
      if (!session) return respondErr(id, 'NOT_FOUND', 'Session not found.')
      respondOk(id, {
        sessionId: params.sessionId,
        version: session.version,
        items: [
          { label: 'ComputeTax', kind: 'method', detail: 'decimal TaxCalculator.ComputeTax(decimal netAmount)', insertText: 'ComputeTax', sortOrder: 20 },
          { label: 'StandardRate', kind: 'constant', detail: 'const decimal TaxCalculator.StandardRate', insertText: 'StandardRate', sortOrder: 15 }
        ],
        isIncomplete: false
      })
      return
    }
    case 'scriptLang.hover': {
      const session = sessions.get(params.sessionId)
      if (!session) return respondErr(id, 'NOT_FOUND', 'Session not found.')
      respondOk(id, {
        sessionId: params.sessionId,
        version: session.version,
        found: true,
        signature: 'public static decimal SharedAnalytics.TaxCalculator.ComputeTax(decimal netAmount)',
        symbolKind: 'Method',
        containingSymbol: 'SharedAnalytics.TaxCalculator',
        documentation: 'Computes tax amount for a net margin value.',
        startLine: params.line,
        startColumn: params.column,
        endLine: params.line,
        endColumn: params.column + 10
      })
      return
    }
    case 'scriptLang.definition': {
      const session = sessions.get(params.sessionId)
      if (!session) return respondErr(id, 'NOT_FOUND', 'Session not found.')
      const targetLib = session.sharedLibs[0]
      respondOk(id, {
        sessionId: params.sessionId,
        version: session.version,
        found: true,
        projectId: targetLib?.projectId ?? 'primary',
        relativePath: targetLib?.files?.[0]?.relativePath ?? 'ScriptMain.cs',
        symbolName: 'ComputeTax',
        startLine: 7,
        startColumn: 26,
        endLine: 7,
        endColumn: 36
      })
      return
    }
    case 'scriptLang.closeSession': {
      const closed = sessions.delete(params.sessionId)
      respondOk(id, { sessionId: params.sessionId, closed })
      return
    }
    case 'scriptLang.migrateTierB': {
      const files = Array.isArray(params.files) ? params.files : []
      const migrated = files.map(file => {
        const orig = file.content ?? ''
        const next = orig.replace('VSTARTScriptObjectModelBase', 'VariaScriptTask')
        return {
          relativePath: file.relativePath,
          originalContent: orig,
          migratedContent: next,
          changed: next !== orig
        }
      })
      respondOk(id, {
        canMigrate: true,
        blockers: [],
        warnings: [],
        changes: migrated.some(f => f.changed) ? ['ScriptMain.cs: changed base class'] : [],
        files: migrated
      })
      return
    }
    default:
      respondErr(id, 'METHOD_NOT_FOUND', `Unknown method ${method}`)
  }
}

process.stdin.on('data', chunk => {
  let frames
  try { frames = parser.push(chunk) } catch { process.exit(64) }
  for (const frame of frames) {
    if (frame.kind === FrameKind.HELLO && !helloSent) {
      helloSent = true
      const hello = decodeControl(frame.body)
      generation = hello.generation
      if (mode === 'crash-immediately') {
        process.stderr.write('mock-scriptlang: crash before HELLO\n')
        process.exit(70)
      }
      if (mode === 'missing-method') {
        send(FrameKind.HELLO, 0, 0, {
          version: PROTOCOL_VERSION,
          generation,
          pid: process.pid,
          runtime: '.NET 11.0 (mock)',
          platform: process.platform,
          maxFrameBytes: limits.requestBody,
          methods: scriptLangMethods.filter(m => m !== 'scriptLang.definition')
        })
        continue
      }
      send(FrameKind.HELLO, 0, 0, {
        version: PROTOCOL_VERSION,
        generation,
        pid: process.pid,
        runtime: '.NET 11.0 (mock)',
        platform: process.platform,
        maxFrameBytes: limits.requestBody,
        methods: [...scriptLangMethods]
      })
    } else if (frame.kind === FrameKind.PING) {
      send(FrameKind.PONG, 0, frame.arg)
    } else if (frame.kind === FrameKind.REQUEST) {
      handleRequest(frame.id, decodeControl(frame.body))
    }
  }
})

process.stdin.on('end', () => {
  process.exit(0)
})
