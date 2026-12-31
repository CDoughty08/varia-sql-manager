// Dedicated Protocol v2 method and policy table for the isolated Varia.Ssis.ScriptLangHost (.NET 11 Roslyn) sidecar.
// ScriptLangHost methods NEVER appear in Varia.Backend's src/shared/ipc/methods.ts, requestSchemas, or portRequestSchema.

export const scriptLangLimits = {
  maxSessions: 16,
  maxFilesPerSession: 128,
  maxSharedLibraries: 16,
  maxFileChars: 1_000_000,
  maxTotalChars: 8_000_000,
  maxDiagnostics: 256,
  maxCompletions: 200,
  maxRelativePathChars: 512,
  maxProjectIdChars: 128,
  maxProjectNameChars: 128,
  maxAllowlistedReferencePaths: 64
} as const

export const scriptLangErrorCodes = [
  'INVALID_REQUEST', 'INVALID_PARAMS', 'METHOD_NOT_FOUND', 'BUSY', 'CANCELLED', 'TIMEOUT',
  'TOO_LARGE', 'RESPONSE_TOO_LARGE', 'NOT_FOUND', 'LIMIT_EXCEEDED', 'SCRIPT_DIRECTIVE_FORBIDDEN',
  'PATH_VIOLATION', 'REFERENCE_FORBIDDEN', 'BACKEND_ERROR', 'BACKEND_CRASH',
  'PROTOCOL_ERROR', 'PROTOCOL_UNSUPPORTED', 'HOST_LOST', 'HOST_UNAVAILABLE', 'TOO_MANY_REQUESTS',
  'STREAM_PROTOCOL'
] as const
export type ScriptLangErrorCode = typeof scriptLangErrorCodes[number]

export interface ScriptLangFileInput {
  readonly relativePath: string
  readonly content: string
  readonly readOnly?: boolean
}

export interface ScriptLangSharedLibraryInput {
  readonly projectId: string
  readonly name: string
  readonly rootRelativePath: string
  readonly files: readonly ScriptLangFileInput[]
}

export interface ScriptLangDiagnosticItem {
  readonly projectId: string
  readonly relativePath: string
  readonly id: string
  readonly severity: 'error' | 'warning' | 'info'
  readonly message: string
  readonly startLine: number
  readonly startColumn: number
  readonly endLine: number
  readonly endColumn: number
}

export interface ScriptLangCompletionItem {
  readonly label: string
  readonly kind: string
  readonly detail?: string
  readonly documentation?: string
  readonly insertText?: string
  readonly sortOrder: number
}

export interface ScriptLangMethods {
  'scriptLang.health': {
    params: Record<string, never>
    result: {
      readonly runtime: string
      readonly roslynVersion: string
      readonly activeSessions: number
      readonly maxSessions: number
      readonly analyzersEnabled: boolean
    }
  }
  'scriptLang.openSession': {
    params: {
      readonly sessionId?: string
      readonly projectName: string
      readonly targetFramework?: string
      readonly tier?: 'tierA' | 'tierB'
      readonly targetServerVersion?: string
      readonly files: readonly ScriptLangFileInput[]
      readonly sharedLibraries?: readonly ScriptLangSharedLibraryInput[]
      readonly allowlistedReferencePaths?: readonly string[]
      readonly optionalReferences?: boolean
    }
    result: {
      readonly sessionId: string
      readonly version: number
      readonly fileCount: number
      readonly sharedLibraryCount: number
      readonly referenceCount: number
      readonly referenceNames: readonly string[]
    }
  }
  'scriptLang.updateDocument': {
    params: {
      readonly sessionId: string
      readonly projectId: string
      readonly relativePath: string
      readonly content: string
    }
    result: {
      readonly sessionId: string
      readonly version: number
      readonly fileCount: number
    }
  }
  'scriptLang.diagnostics': {
    params: {
      readonly sessionId: string
      readonly projectId?: string
      readonly relativePath?: string
    }
    result: {
      readonly sessionId: string
      readonly version: number
      readonly items: readonly ScriptLangDiagnosticItem[]
      readonly truncated: boolean
    }
  }
  'scriptLang.complete': {
    params: {
      readonly sessionId: string
      readonly projectId: string
      readonly relativePath: string
      readonly line: number
      readonly column: number
      readonly triggerCharacter?: string
    }
    result: {
      readonly sessionId: string
      readonly version: number
      readonly items: readonly ScriptLangCompletionItem[]
      readonly isIncomplete: boolean
    }
  }
  'scriptLang.hover': {
    params: {
      readonly sessionId: string
      readonly projectId: string
      readonly relativePath: string
      readonly line: number
      readonly column: number
    }
    result: {
      readonly sessionId: string
      readonly version: number
      readonly found: boolean
      readonly signature?: string
      readonly symbolKind?: string
      readonly containingSymbol?: string
      readonly documentation?: string
      readonly startLine: number
      readonly startColumn: number
      readonly endLine: number
      readonly endColumn: number
    }
  }
  'scriptLang.definition': {
    params: {
      readonly sessionId: string
      readonly projectId: string
      readonly relativePath: string
      readonly line: number
      readonly column: number
    }
    result: {
      readonly sessionId: string
      readonly version: number
      readonly found: boolean
      readonly projectId?: string
      readonly relativePath?: string
      readonly symbolName?: string
      readonly startLine: number
      readonly startColumn: number
      readonly endLine: number
      readonly endColumn: number
    }
  }
  'scriptLang.closeSession': {
    params: { readonly sessionId: string }
    result: { readonly sessionId: string; readonly closed: boolean }
  }
  'scriptLang.migrateTierB': {
    params: {
      readonly kind: 'scriptTask' | 'scriptComponent'
      readonly componentRole?: 'transform' | 'source' | 'destination'
      readonly files: readonly ScriptLangFileInput[]
      readonly readOnlyVariables?: readonly string[]
      readonly readWriteVariables?: readonly string[]
    }
    result: {
      readonly canMigrate: boolean
      readonly blockers: readonly {
        readonly relativePath: string
        readonly line: number
        readonly symbol: string
        readonly message: string
      }[]
      readonly warnings: readonly {
        readonly relativePath: string
        readonly line: number
        readonly symbol: string
        readonly message: string
      }[]
      readonly changes: readonly string[]
      readonly files: readonly {
        readonly relativePath: string
        readonly originalContent: string
        readonly migratedContent: string
        readonly changed: boolean
      }[]
    }
  }
}

export type ScriptLangMethod = keyof ScriptLangMethods

export interface ScriptLangMethodPolicy {
  readonly kind: 'unary'
  readonly deadlineMs: number
}

const backstopGraceMs = 5000

export const scriptLangMethodPolicies: { readonly [M in ScriptLangMethod]: ScriptLangMethodPolicy } = {
  'scriptLang.health': { kind: 'unary', deadlineMs: 10_000 },
  'scriptLang.openSession': { kind: 'unary', deadlineMs: 15_000 },
  'scriptLang.updateDocument': { kind: 'unary', deadlineMs: 10_000 },
  'scriptLang.diagnostics': { kind: 'unary', deadlineMs: 15_000 },
  'scriptLang.complete': { kind: 'unary', deadlineMs: 10_000 },
  'scriptLang.hover': { kind: 'unary', deadlineMs: 10_000 },
  'scriptLang.definition': { kind: 'unary', deadlineMs: 10_000 },
  'scriptLang.closeSession': { kind: 'unary', deadlineMs: 10_000 },
  'scriptLang.migrateTierB': { kind: 'unary', deadlineMs: 15_000 }
}

/** Every method Varia.Ssis.ScriptLangHost must announce in its HELLO frame. */
export const scriptLangMethods = Object.keys(scriptLangMethodPolicies) as readonly ScriptLangMethod[]

export function isScriptLangMethod(method: string): method is ScriptLangMethod {
  return Object.hasOwn(scriptLangMethodPolicies, method)
}

export function scriptLangDeadlineFor(method: ScriptLangMethod): { deadlineMs: number; backstopMs: number } {
  const deadlineMs = scriptLangMethodPolicies[method].deadlineMs
  return { deadlineMs, backstopMs: deadlineMs === 0 ? 0 : deadlineMs + backstopGraceMs }
}

export type ScriptLangLossReason = 'exit' | 'protocol' | 'helloTimeout' | 'crash' | 'incompatible' | 'spawn' | 'closed'

export type ScriptLangState =
  | { readonly status: 'standby' }
  | { readonly status: 'starting'; readonly generation: number }
  | { readonly status: 'ready'; readonly generation: number; readonly pid: number; readonly runtime: string; readonly platform: string }
  | { readonly status: 'unresponsive'; readonly generation: number; readonly silentMs: number }
  | { readonly status: 'failed'; readonly reason: 'crashLoop' | 'spawn' | 'incompatible'; readonly message: string; readonly details: string }
  | { readonly status: 'stopped' }
