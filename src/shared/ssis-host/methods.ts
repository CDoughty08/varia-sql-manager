// Dedicated Protocol v2 method, policy, and SensitiveMethods table for the isolated Windows Varia.SsisHost sidecar.
// Varia.SsisHost methods NEVER appear in Varia.Backend's src/shared/ipc/methods.ts, requestSchemas, or portRequestSchema.

import type { SsisDiagnosticSurface } from '../ssis-studio/diagnostics'

const KiB = 1024
const MiB = 1024 * KiB

export type SsisHostTargetBand = '15.0' | '16.0' | '17.0'

export const ssisHostTargetBands = ['15.0', '16.0', '17.0'] as const satisfies readonly SsisHostTargetBand[]

export const ssisHostStageLimits = {
  maxChunkBytes: 2 * MiB,
  maxTotalBytes: 256 * MiB,
  maxChunks: 512,
  maxConcurrentStages: 8
} as const

export const ssisHostDpapiLimits = {
  maxPlaintextBytes: MiB,
  maxCiphertextBytes: 2 * MiB,
  maxEntropyBytes: KiB
} as const

export const ssisHostHybridLimits = {
  maxVariableOverrides: 256,
  maxParameterOverrides: 256,
  maxOverrideNameChars: 128,
  maxOverrideDataTypeChars: 64,
  maxOverrideValueChars: 65_536,
  maxReturnedVariableMutations: 256,
  maxHostOriginChars: 160
} as const

export interface SsisVariableOverrideValue {
  readonly dataType: string
  readonly value?: string | number | boolean | null
}

export const ssisHostErrorCodes = [
  'INVALID_REQUEST', 'INVALID_PARAMS', 'METHOD_NOT_FOUND', 'BUSY', 'CANCELLED', 'TIMEOUT',
  'TOO_LARGE', 'RESPONSE_TOO_LARGE', 'NOT_FOUND', 'DPAPI_ERROR', 'BACKEND_ERROR', 'BACKEND_CRASH',
  'PROTOCOL_ERROR', 'PROTOCOL_UNSUPPORTED', 'HOST_LOST', 'HOST_UNAVAILABLE', 'TOO_MANY_REQUESTS',
  'STREAM_PROTOCOL', 'UNSUPPORTED_PLATFORM', 'SSIS_HOST_BAND_BUSY'
] as const
export type SsisHostErrorCode = typeof ssisHostErrorCodes[number]

export interface SsisHostBandProbe {
  readonly band: SsisHostTargetBand
  readonly sqlVersion: '2019' | '2022' | '2025'
  readonly installed: boolean
  readonly assemblyVersion?: string
  readonly location?: string
}

export interface SsisHostSupportedProbe {
  readonly supported: true
  readonly arch: 'x64' | 'x86' | 'arm64'
  readonly runtime: string
  readonly dpapiAvailable: boolean
  readonly staReady: boolean
  readonly bands: readonly SsisHostBandProbe[]
}

export interface SsisHostUnsupportedProbe {
  readonly supported: false
  readonly reason: 'windows-only'
}

export type SsisHostProbeResult = SsisHostSupportedProbe | SsisHostUnsupportedProbe

export interface SsisHostExtensionTaskInfo {
  readonly id: string
  readonly name: string
  readonly creationName: string
  readonly description?: string
  readonly uiTypeName?: string
  readonly taskContact?: string
  readonly isThirdParty: boolean
  readonly vendor?: string
  readonly iconDataUrl?: string
}

export interface SsisHostExtensionComponentInfo {
  readonly id: string
  readonly name: string
  readonly creationName: string
  readonly role: 'source' | 'transform' | 'destination'
  readonly description?: string
  readonly uiTypeName?: string
  readonly isThirdParty: boolean
  readonly vendor?: string
  readonly iconDataUrl?: string
}

export interface SsisHostExtensionConnectionInfo {
  readonly id: string
  readonly name: string
  readonly creationName: string
  readonly connectionType?: string
  readonly description?: string
  readonly uiTypeName?: string
  readonly isThirdParty: boolean
  readonly vendor?: string
  readonly iconDataUrl?: string
}

export interface SsisHostExtensionsListResult {
  readonly supported: true
  readonly installed: boolean
  readonly band?: SsisHostTargetBand
  readonly sqlVersion?: '2019' | '2022' | '2025'
  readonly tasks: readonly SsisHostExtensionTaskInfo[]
  readonly components: readonly SsisHostExtensionComponentInfo[]
  readonly connections: readonly SsisHostExtensionConnectionInfo[]
  readonly truncated: boolean
  readonly message?: string
}

export const ssisExtensionPropertyEditorKinds = [
  'text',
  'multiline',
  'code',
  'number',
  'boolean',
  'enum',
  'password',
  'readonly'
] as const
export type SsisExtensionPropertyEditorKind = typeof ssisExtensionPropertyEditorKinds[number]

export const ssisExtensionCodeLanguages = [
  'sql',
  'googlesql',
  'csharp',
  'powershell',
  'json',
  'xml',
  'expression',
  'plaintext'
] as const
export type SsisExtensionCodeLanguage = typeof ssisExtensionCodeLanguages[number]

export interface SsisExtensionPropertyLayoutHint {
  readonly tab?: string
  readonly section?: string
  readonly order?: number
  readonly rowSpan?: number
  readonly controlHint?: string
}

export interface SsisExtensionPropertyDescriptor {
  readonly name: string
  readonly displayName: string
  readonly category: string
  readonly description?: string
  readonly clrType: string
  readonly editorKind: SsisExtensionPropertyEditorKind
  readonly codeLanguage?: SsisExtensionCodeLanguage
  readonly value?: string | number | boolean
  readonly readOnly: boolean
  readonly isSensitive: boolean
  readonly hasSecretValue?: boolean
  readonly isCustomProperty?: boolean
  readonly expressionSupported?: boolean
  readonly standardValues?: readonly string[]
  readonly standardValuesExclusive?: boolean
  readonly multiline?: boolean
  readonly layoutHint?: SsisExtensionPropertyLayoutHint
}

export interface SsisExtensionInspectResult {
  readonly ok: boolean
  readonly status: 'succeeded' | 'failed' | 'unsupported'
  readonly targetKind: 'task' | 'component'
  readonly targetName: string
  readonly creationName?: string
  readonly typeName?: string
  readonly uiTypeName?: string
  readonly usesAceCodeEditor?: boolean
  readonly reflectionMode: 'managedDts' | 'xmlFallback'
  readonly categories: readonly string[]
  readonly properties: readonly SsisExtensionPropertyDescriptor[]
  readonly warnings?: readonly string[]
  readonly message?: string
  readonly code?: string
}

export interface SsisExtensionApplyDiagnostic {
  readonly code: string
  readonly severity: 'error' | 'warning' | 'info'
  readonly message: string
  readonly propertyName?: string
}

export interface SsisExtensionApplyResult {
  readonly ok: boolean
  readonly status: 'succeeded' | 'failed' | 'unsupported'
  readonly changed: boolean
  readonly changedCount: number
  readonly updatedXml?: string
  readonly validationOk: boolean
  readonly diagnostics: readonly SsisExtensionApplyDiagnostic[]
  readonly message: string
  readonly code?: string
}

export interface SsisHostMethods {
  'ssisHost.probe': {
    params: Record<string, never>
    result: SsisHostSupportedProbe
  }
  'ssisHost.stage.begin': {
    params: { kind: 'package' | 'project'; totalBytes: number; expectedChunks: number; targetBand?: SsisHostTargetBand }
    result: { stageId: string; maxChunkBytes: number; maxTotalBytes: number }
  }
  'ssisHost.stage.chunk': {
    params: { stageId: string; index: number; dataBase64: string }
    result: { stageId: string; index: number; receivedChunks: number; receivedBytes: number }
  }
  'ssisHost.stage.commit': {
    params: { stageId: string; sha256?: string }
    result: { stageId: string; committed: true; bytes: number; sha256: string }
  }
  'ssisHost.stage.abort': {
    params: { stageId: string }
    result: { stageId: string; aborted: boolean }
  }
  'ssisHost.dpapi.protect': {
    params: { dataBase64: string; entropyBase64?: string }
    result: { protectedBase64: string }
  }
  'ssisHost.dpapi.unprotect': {
    params: { protectedBase64: string; entropyBase64?: string }
    result: { dataBase64: string }
  }
  'ssisHost.connection.test': {
    params: {
      readonly creationName: string
      readonly connectionString: string
      readonly timeoutSeconds?: number
      readonly targetBand?: SsisHostTargetBand
      readonly workspaceRoot?: string
    }
    result: {
      readonly ok: boolean
      readonly status: 'succeeded' | 'failed' | 'unsupported'
      readonly elapsedMs: number
      readonly message: string
      readonly details?: string
      readonly code?: string
    }
  }
  'ssisHost.winforms.open': {
    params: {
      readonly sessionId?: string
      readonly targetKind: 'task' | 'component'
      readonly targetBand: SsisHostTargetBand
      readonly stageId?: string
      readonly packageId?: string
      readonly packageXmlBase64?: string
      readonly packagePassword?: string
      readonly allowUserKey?: boolean
      readonly taskId?: string
      readonly taskRefId?: string
      readonly taskName?: string
      readonly componentId?: string
      readonly componentName?: string
      readonly stream?: boolean
      readonly viewportWidth?: number
      readonly viewportHeight?: number
      readonly clientDpiScale?: number
      readonly ownerBounds?: {
        readonly x: number
        readonly y: number
        readonly width: number
        readonly height: number
      }
    }
    result: {
      readonly changed: boolean
      readonly cancelled: boolean
      readonly dialogResult: string
      readonly wasForegroundAtClose?: boolean
      readonly updatedXml?: string
      readonly warnings?: readonly string[]
      readonly errors?: readonly string[]
    }
  }
  'ssisHost.winforms.bringToFront': {
    params: {
      readonly sessionId?: string
    }
    result: {
      readonly focused: boolean
      readonly active: boolean
      readonly hasWindow: boolean
    }
  }
  'ssisHost.winforms.input': {
    params: {
      readonly sessionId: string
      readonly kind: 'mouseMove' | 'mouseDown' | 'mouseUp' | 'mouseWheel' | 'keyDown' | 'keyUp' | 'textInput'
      readonly x?: number
      readonly y?: number
      readonly button?: 'left' | 'right' | 'middle'
      readonly deltaY?: number
      readonly keyCode?: number
      readonly text?: string
      readonly ctrl?: boolean
      readonly alt?: boolean
      readonly shift?: boolean
    }
    result: {
      readonly accepted: boolean
      readonly active: boolean
      readonly screenX?: number
      readonly screenY?: number
    }
  }
  'ssisHost.winforms.clipboard': {
    params: {
      readonly sessionId: string
      readonly action: 'get' | 'set'
      readonly text?: string
    }
    result: {
      readonly ok: boolean
      readonly active: boolean
      readonly action: 'get' | 'set'
      readonly text?: string
      readonly truncated?: boolean
    }
  }
  'ssisHost.winforms.resize': {
    params: {
      readonly sessionId: string
      readonly width: number
      readonly height: number
    }
    result: {
      readonly resized: boolean
      readonly active: boolean
      readonly width: number
      readonly height: number
    }
  }
  'ssisHost.metadata.refresh': {
    params: {
      readonly trusted: boolean
      readonly taskId: string
      readonly componentId?: string
      readonly stageId?: string
      readonly packageXmlBase64?: string
      readonly packagePassword?: string
      readonly allowUserKey?: boolean
      readonly targetBand?: SsisHostTargetBand
      readonly timeoutSeconds?: number
    }
    result: {
      readonly ok: boolean
      readonly status: 'succeeded' | 'failed' | 'unsupported'
      readonly elapsedMs: number
      readonly message: string
      readonly componentId?: string
      readonly componentName?: string
      readonly columns: readonly {
        readonly name: string
        readonly lineageId?: string
        readonly dataType?: string
        readonly length?: number
        readonly precision?: number
        readonly scale?: number
        readonly codePage?: number
      }[]
      readonly code?: string
    }
  }
  'ssisHost.exec.run': {
    params: {
      readonly trusted: boolean
      readonly runId: string
      readonly kind?: 'package' | 'project'
      readonly scope: 'package' | 'container' | 'subset'
      readonly stageId?: string
      readonly packageXmlBase64?: string
      readonly packageEntryName?: string
      readonly packagePassword?: string
      readonly allowUserKey?: boolean
      readonly targetBand?: SsisHostTargetBand
      readonly targetExecutableId?: string
      readonly selectedExecutableIds?: readonly string[]
      readonly pauseAtStart?: boolean
      readonly workspaceRoot?: string
      readonly requireWorkspacePluginPin?: boolean
      readonly variableOverrides?: Readonly<Record<string, SsisVariableOverrideValue>>
      readonly parameterOverrides?: Readonly<Record<string, SsisVariableOverrideValue>>
      readonly hybridMode?: {
        readonly remoteHostLabel: string
        readonly remoteTargetNodeIds: readonly string[]
      }
      readonly dataViewers?: readonly {
        readonly viewerId: string
        readonly taskId: string
        readonly pathId: string
        readonly pathName?: string
        readonly startId?: string
        readonly endId?: string
        readonly startPaused?: boolean
      }[]
    }
    result: {
      readonly ok: boolean
      readonly status: 'succeeded' | 'failed' | 'cancelled' | 'unsupported'
      readonly elapsedMs: number
      readonly ssisHostPid: number
      readonly scriptProxyPid?: number
      readonly errorCount: number
      readonly warningCount: number
      readonly droppedEvents: number
      readonly skippedExecutableIds: readonly string[]
      readonly message: string
      readonly code?: string
      readonly spans?: readonly {
        readonly spanId: string
        readonly nodeId: string
        readonly parentNodeId?: string
        readonly executableId?: string
        readonly executableName: string
        readonly executablePath?: string
        readonly kind: string
        readonly status: 'succeeded' | 'failed' | 'cancelled'
        readonly startedAtMs: number
        readonly endedAtMs: number
        readonly durationMs: number
        readonly iterationIndex: number
        readonly rowsProcessed?: number
        readonly rowsPerSec?: number
        readonly hostOrigin?: string
      }[]
      readonly nodeStats?: readonly {
        readonly nodeId: string
        readonly parentNodeId?: string
        readonly executableId?: string
        readonly executableName: string
        readonly executablePath?: string
        readonly kind: string
        readonly status: 'succeeded' | 'failed' | 'cancelled'
        readonly minStartMs: number
        readonly maxEndMs: number
        readonly totalDurationMs: number
        readonly executionCount: number
        readonly rowsProcessed?: number
        readonly rowsPerSec?: number
        readonly hostOrigin?: string
      }[]
      readonly spansTruncated?: boolean
      readonly totalSpanCount?: number
      readonly variableMutations?: Readonly<Record<string, SsisVariableOverrideValue>>
    }
  }
  'ssisHost.exec.resume': {
    params: {
      readonly runId: string
    }
    result: {
      readonly runId: string
      readonly resumed: boolean
      readonly found: boolean
    }
  }
  'ssisHost.exec.stop': {
    params: {
      readonly runId: string
    }
    result: {
      readonly runId: string
      readonly stopped: boolean
      readonly found: boolean
    }
  }
  'ssisHost.exec.viewerControl': {
    params: {
      readonly runId: string
      readonly viewerId: string
      readonly action: 'pause' | 'resume' | 'stepBuffer' | 'detach'
    }
    result: {
      readonly runId: string
      readonly viewerId: string
      readonly action: 'pause' | 'resume' | 'stepBuffer' | 'detach'
      readonly applied: boolean
      readonly found: boolean
      readonly state: string
    }
  }
  'ssisHost.exec.validate': {
    params: {
      readonly trusted: boolean
      readonly kind?: 'package' | 'project'
      readonly stageId?: string
      readonly packageXmlBase64?: string
      readonly packageEntryName?: string
      readonly packagePassword?: string
      readonly allowUserKey?: boolean
      readonly targetBand?: SsisHostTargetBand
    }
    result: {
      readonly ok: boolean
      readonly status: 'succeeded' | 'failed' | 'cancelled' | 'unsupported'
      readonly mode: 'package' | 'project'
      readonly elapsedMs: number
      readonly errorCount: number
      readonly warningCount: number
      readonly infoCount: number
      readonly truncated: boolean
      readonly diagnostics: readonly {
        readonly code: string
        readonly severity: 'error' | 'warning' | 'info'
        readonly source: 'validate'
        readonly message: string
        readonly nodeId?: string
        readonly refId?: string
        readonly objectName?: string
        readonly surface?: SsisDiagnosticSurface
        readonly parentTaskId?: string
        readonly subComponent?: string
        readonly errorCode?: number
      }[]
      readonly message: string
      readonly code?: string
    }
  }
  'ssisHost.extensions.list': {
    params: {
      readonly targetBand?: SsisHostTargetBand
      readonly includeBuiltIn?: boolean
    }
    result: SsisHostExtensionsListResult
  }
  'ssisHost.extensions.inspect': {
    params: {
      readonly trusted: boolean
      readonly kind?: 'package' | 'project'
      readonly targetKind: 'task' | 'component'
      readonly targetBand?: SsisHostTargetBand
      readonly stageId?: string
      readonly packageXmlBase64?: string
      readonly packageEntryName?: string
      readonly packagePassword?: string
      readonly allowUserKey?: boolean
      readonly taskId?: string
      readonly taskRefId?: string
      readonly taskName?: string
      readonly componentId?: string
      readonly componentName?: string
    }
    result: SsisExtensionInspectResult
  }
  'ssisHost.extensions.applyAndValidate': {
    params: {
      readonly trusted: boolean
      readonly kind?: 'package' | 'project'
      readonly targetKind: 'task' | 'component'
      readonly targetBand?: SsisHostTargetBand
      readonly stageId?: string
      readonly packageXmlBase64?: string
      readonly packageEntryName?: string
      readonly packagePassword?: string
      readonly allowUserKey?: boolean
      readonly taskId?: string
      readonly taskRefId?: string
      readonly taskName?: string
      readonly componentId?: string
      readonly componentName?: string
      readonly updates: readonly {
        readonly name: string
        readonly value?: string | number | boolean
        readonly isSensitive?: boolean
      }[]
    }
    result: SsisExtensionApplyResult
  }
}

export type SsisHostMethod = keyof SsisHostMethods

export interface SsisHostMethodPolicy {
  readonly kind: 'unary'
  readonly deadlineMs: number
  /** Request carries sensitive payload (package snapshot chunk or DPAPI secret): wire frame is zeroed on both sides. */
  readonly sensitive?: boolean
  /** Response carries sensitive plaintext (e.g. DPAPI unprotect): response frame body is zeroed on both sides. */
  readonly sensitiveResponse?: boolean
  /** Streamed EVENT frames for this request carry sensitive row data (e.g. Data Viewer batches): event frame bodies are zeroed on both sides. */
  readonly sensitiveEvents?: boolean
}

const backstopGraceMs = 5000

export const ssisHostMethodPolicies: { readonly [M in SsisHostMethod]: SsisHostMethodPolicy } = {
  'ssisHost.probe': { kind: 'unary', deadlineMs: 10_000 },
  'ssisHost.stage.begin': { kind: 'unary', deadlineMs: 10_000 },
  'ssisHost.stage.chunk': { kind: 'unary', deadlineMs: 30_000, sensitive: true },
  'ssisHost.stage.commit': { kind: 'unary', deadlineMs: 15_000 },
  'ssisHost.stage.abort': { kind: 'unary', deadlineMs: 10_000 },
  'ssisHost.dpapi.protect': { kind: 'unary', deadlineMs: 10_000, sensitive: true },
  'ssisHost.dpapi.unprotect': { kind: 'unary', deadlineMs: 10_000, sensitive: true, sensitiveResponse: true },
  'ssisHost.connection.test': { kind: 'unary', deadlineMs: 45_000, sensitive: true },
  'ssisHost.winforms.open': { kind: 'unary', deadlineMs: 0, sensitive: true, sensitiveResponse: true, sensitiveEvents: true },
  'ssisHost.winforms.bringToFront': { kind: 'unary', deadlineMs: 5_000 },
  'ssisHost.winforms.input': { kind: 'unary', deadlineMs: 5_000, sensitive: true },
  'ssisHost.winforms.clipboard': { kind: 'unary', deadlineMs: 10_000, sensitive: true, sensitiveResponse: true },
  'ssisHost.winforms.resize': { kind: 'unary', deadlineMs: 5_000 },
  'ssisHost.metadata.refresh': { kind: 'unary', deadlineMs: 60_000, sensitive: true },
  'ssisHost.exec.run': { kind: 'unary', deadlineMs: 0, sensitive: true, sensitiveEvents: true },
  'ssisHost.exec.resume': { kind: 'unary', deadlineMs: 10_000 },
  'ssisHost.exec.stop': { kind: 'unary', deadlineMs: 10_000 },
  'ssisHost.exec.viewerControl': { kind: 'unary', deadlineMs: 10_000 },
  'ssisHost.exec.validate': { kind: 'unary', deadlineMs: 60_000, sensitive: true },
  'ssisHost.extensions.list': { kind: 'unary', deadlineMs: 30_000 },
  'ssisHost.extensions.inspect': { kind: 'unary', deadlineMs: 45_000, sensitive: true, sensitiveResponse: true },
  'ssisHost.extensions.applyAndValidate': { kind: 'unary', deadlineMs: 60_000, sensitive: true, sensitiveResponse: true }
}

/** Every method Varia.SsisHost must announce in its HELLO frame. */
export const ssisHostMethods = Object.keys(ssisHostMethodPolicies) as readonly SsisHostMethod[]

/** Sensitive sidecar request methods (mirrored by SsisHostDispatcher.SensitiveMethods in backend/Varia.SsisHost/SsisHostDispatcher.cs). */
export const ssisHostSensitiveMethods = ssisHostMethods.filter(method => ssisHostMethodPolicies[method].sensitive === true)

/** Sensitive sidecar response methods (mirrored by IsSensitiveResponse => true handlers in backend/Varia.SsisHost/Handlers/). */
export const ssisHostSensitiveResponseMethods = ssisHostMethods.filter(method => ssisHostMethodPolicies[method].sensitiveResponse === true)

export function isSsisHostMethod(method: string): method is SsisHostMethod {
  return Object.hasOwn(ssisHostMethodPolicies, method)
}

export function ssisHostDeadlineFor(method: SsisHostMethod): { deadlineMs: number; backstopMs: number } {
  const deadlineMs = ssisHostMethodPolicies[method].deadlineMs
  return { deadlineMs, backstopMs: deadlineMs === 0 ? 0 : deadlineMs + backstopGraceMs }
}

export type SsisHostLossReason = 'exit' | 'protocol' | 'helloTimeout' | 'crash' | 'incompatible' | 'spawn' | 'closed'

export type SsisHostState =
  | { readonly status: 'standby' }
  | { readonly status: 'unsupported'; readonly reason: 'windows-only' }
  | { readonly status: 'starting'; readonly generation: number; readonly targetBand?: SsisHostTargetBand }
  | { readonly status: 'ready'; readonly generation: number; readonly pid: number; readonly runtime: string; readonly platform: string; readonly arch: string; readonly targetBand?: SsisHostTargetBand }
  | { readonly status: 'unresponsive'; readonly generation: number; readonly silentMs: number }
  | { readonly status: 'failed'; readonly reason: 'crashLoop' | 'spawn' | 'incompatible'; readonly message: string; readonly details: string }
  | { readonly status: 'stopped' }
