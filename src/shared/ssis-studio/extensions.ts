// Shared contracts & strict zod schemas for discovered installed 3rd-party / Feature Pack SSIS extensions (PR 3C-5).
// Erasable TypeScript where imported by Node scripts.

import { z } from 'zod'
import { ssisHostTargetBands, type SsisHostTargetBand } from '../ssis-host/methods.ts'

export type SsisExtensionComponentRole = 'source' | 'transform' | 'destination'

export interface SsisExtensionTaskView {
  readonly id: string
  readonly name: string
  readonly creationName: string
  readonly description?: string
  readonly uiTypeName?: string
  readonly taskContact?: string
  readonly isThirdParty: boolean
  readonly vendor?: string
}

export interface SsisExtensionComponentView {
  readonly id: string
  readonly name: string
  readonly creationName: string
  readonly role: SsisExtensionComponentRole
  readonly description?: string
  readonly uiTypeName?: string
  readonly isThirdParty: boolean
  readonly vendor?: string
}

export interface SsisExtensionConnectionView {
  readonly id: string
  readonly name: string
  readonly creationName: string
  readonly connectionType?: string
  readonly description?: string
  readonly uiTypeName?: string
  readonly isThirdParty: boolean
  readonly vendor?: string
}

export interface SsisExtensionsCatalogResult {
  readonly supported: boolean
  readonly installed: boolean
  readonly band?: SsisHostTargetBand
  readonly sqlVersion?: '2019' | '2022' | '2025'
  readonly tasks: readonly SsisExtensionTaskView[]
  readonly components: readonly SsisExtensionComponentView[]
  readonly connections: readonly SsisExtensionConnectionView[]
  readonly truncated: boolean
  readonly cached: boolean
  readonly scannedAtMs?: number
  readonly message?: string
  readonly reason?: 'windows-only' | 'host-unavailable' | 'not-installed'
}

export interface SsisListExtensionsInput {
  readonly projectId?: string
  readonly targetBand?: SsisHostTargetBand
  readonly forceRefresh?: boolean
  readonly includeBuiltIn?: boolean
}

export const ssisListExtensionsSchema = z.object({
  projectId: z.uuid().optional(),
  targetBand: z.enum(ssisHostTargetBands).optional(),
  forceRefresh: z.boolean().optional(),
  includeBuiltIn: z.boolean().optional()
}).strict().optional()
