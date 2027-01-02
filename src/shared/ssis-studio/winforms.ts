// Shared contracts & strict zod schemas for Windows WinForms IDtsTaskUI / IDtsComponentUI hosting (PR 3C-2).
import { z } from 'zod'
import type { SsisStudioCompiledScriptRef } from './deploy.ts'
import type { SsisHostTargetBandView } from './contracts.ts'
import type { SsisOutsideChange } from './package-files.ts'

import type { SsisExecutionTargetsSnapshot } from './portability.ts'
import type { SsisRemoteHostsSnapshot } from './remote-hosts.ts'

export const ssisWinFormsTargetKinds = ['task', 'component'] as const
export type SsisWinFormsTargetKind = typeof ssisWinFormsTargetKinds[number]

export const ssisWinFormsLimits = {
  maxIdChars: 260,
  maxSessionIdChars: 64,
  maxRefIdChars: 4096,
  maxNameChars: 260,
  maxTypeLabelChars: 260,
  maxDiagnostics: 128,
  maxDiagnosticChars: 2048
} as const

export interface SsisWinFormsActiveSession {
  readonly sessionId: string
  readonly packageId: string
  readonly packageName: string
  readonly targetKind: SsisWinFormsTargetKind
  readonly targetName: string
  readonly targetTypeLabel: string
  readonly targetBand: SsisHostTargetBandView
  readonly startedAt: string
  readonly state: 'opening' | 'open' | 'saving' | 'closing'
}

export type SsisWinFormsStatePayload =
  | SsisWinFormsActiveSession
  | readonly SsisWinFormsActiveSession[]
  | null

/** Normalizes single-session or multi-session WinForms state payloads into a readonly array. */
export function normalizeWinFormsSessions(
  value: SsisWinFormsStatePayload | undefined
): readonly SsisWinFormsActiveSession[] {
  if (!value) return []
  return Array.isArray(value) ? value : [value as SsisWinFormsActiveSession]
}

/** Whether at least one paired Remote Windows execution target/host currently advertises WinForms capability. */
export function hasRemoteWinFormsSupport(
  executionTargets: SsisExecutionTargetsSnapshot | null | undefined,
  remoteHosts: SsisRemoteHostsSnapshot | null | undefined
): boolean {
  if (executionTargets?.targets.some(t =>
    (t.kind === 'remoteWindows' || t.kind === 'hybridSplit')
    && t.available
    && (t.capabilities.remoteWinFormsModes?.length ?? 0) > 0
  )) {
    return true
  }
  if (remoteHosts?.hosts.some(h =>
    h.status !== 'revoked'
    && h.status !== 'offline'
    && (h.capabilities?.remoteWinFormsModes?.length ?? 0) > 0
  )) {
    return true
  }
  return false
}

export interface SsisOpenWinFormsInput {
  readonly packageId: string
  readonly targetKind: SsisWinFormsTargetKind
  readonly taskId?: string
  readonly taskRefId?: string
  readonly taskName: string
  readonly targetTypeLabel: string
  readonly componentId?: string
  readonly componentName?: string
  readonly cleanGitMode?: boolean
}

export type SsisWinFormsOpenResult =
  | {
      readonly supported: false
      readonly reason: 'windows-only' | 'runtime-missing' | 'host-unavailable'
      readonly message: string
    }
  | {
      readonly supported: true
      readonly changed: boolean
      readonly cancelled: boolean
      readonly forced?: boolean
      readonly dialogResult: string
      readonly executableCount?: number
      /** Set when another program had changed the file, with what the user answered. */
      readonly outsideChange?: SsisOutsideChange
      readonly warnings?: readonly string[]
      readonly errors?: readonly string[]
    }

export interface SsisWinFormsBringToFrontResult {
  readonly focused: boolean
  readonly active: boolean
  readonly hasWindow: boolean
}

export interface SsisWinFormsForceCloseResult {
  readonly closed: boolean
  readonly hadActiveSession: boolean
}

export const ssisWinFormsSessionActionSchema = z.object({
  sessionId: z.string().min(1).max(ssisWinFormsLimits.maxSessionIdChars).optional()
}).strict().optional()

export const ssisOpenWinFormsSchema = z.object({
  packageId: z.string().min(1).max(ssisWinFormsLimits.maxIdChars),
  targetKind: z.enum(ssisWinFormsTargetKinds),
  taskId: z.string().min(1).max(ssisWinFormsLimits.maxIdChars).optional(),
  taskRefId: z.string().min(1).max(ssisWinFormsLimits.maxRefIdChars).optional(),
  taskName: z.string().min(1).max(ssisWinFormsLimits.maxNameChars),
  targetTypeLabel: z.string().min(1).max(ssisWinFormsLimits.maxTypeLabelChars),
  componentId: z.string().min(1).max(ssisWinFormsLimits.maxIdChars).optional(),
  componentName: z.string().min(1).max(ssisWinFormsLimits.maxNameChars).optional(),
  cleanGitMode: z.boolean().optional()
}).strict().superRefine((value, ctx) => {
  if (value.targetKind === 'component' && !value.componentId && !value.componentName) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Component targets require componentId or componentName.',
      path: ['componentId']
    })
  }
})

/** Main-only Varia.Backend RPC shapes for canonical package XML transfer around WinForms editing. */
export interface SsisStudioWinFormsMainMethods {
  'ssisStudio.readPackageXml': {
    params: {
      readonly compiledScripts?: readonly SsisStudioCompiledScriptRef[]
      readonly forLocalDotNet?: boolean
      readonly useConnectionPasswords?: boolean
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly rootPath: string
      readonly packagePath: string
      readonly allowUserKeyForLocalHost?: boolean
      readonly allowUserKeyForRemoteApp?: boolean
    }
    result: {
      readonly packageName: string
      readonly protectionLevel: string
      readonly cleanGitMode: boolean
      readonly packageXml: string
      readonly fileSha256?: string
      readonly requiresIsolatedWindowsHost?: boolean
    }
  }
  'ssisStudio.applyPackageXml': {
    params: {
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly rootPath: string
      readonly packagePath: string
      readonly packageXml?: string
      readonly packageXmlGzipBase64?: string
      readonly cleanGitMode?: boolean
      readonly allowUserKeyForLocalHost?: boolean
      readonly allowUserKeyForRemoteApp?: boolean
      readonly baseSha256?: string
      readonly confirmedPasswordRemoval?: string
    }
    result: {
      readonly saved: boolean
      readonly executableCount: number
      readonly protectionLevel: string
      readonly fileSha256?: string
    }
  }
}
