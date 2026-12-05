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

const maxExtensionNameChars = 260
const maxExtensionCreationNameChars = 512
const maxExtensionDescriptionChars = 4096
const maxExtensionUiTypeChars = 512
const maxExtensionVendorChars = 120
const validExtensionRoles = new Set<SsisExtensionComponentRole>(['source', 'transform', 'destination'])

function readBoundedOptionalString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLen) return undefined
  return trimmed
}

/**
 * Strictly validates and sanitizes a serialized Control Flow extension drag-drop payload
 * so malformed external drag sources cannot inject oversized or invalid fields into graph state.
 */
export function parseExtensionTaskDragPayload(raw: string): SsisExtensionTaskView | null {
  if (!raw || raw.length > 8192) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>

  const name = readBoundedOptionalString(obj.name, maxExtensionNameChars)
  const creationName = readBoundedOptionalString(obj.creationName, maxExtensionCreationNameChars)
  if (!name || !creationName) return null

  const id = readBoundedOptionalString(obj.id, maxExtensionNameChars) ?? creationName
  const description = readBoundedOptionalString(obj.description, maxExtensionDescriptionChars)
  const uiTypeName = readBoundedOptionalString(obj.uiTypeName, maxExtensionUiTypeChars)
  const taskContact = readBoundedOptionalString(obj.taskContact, maxExtensionUiTypeChars)
  const vendor = readBoundedOptionalString(obj.vendor, maxExtensionVendorChars)
  const isThirdParty = typeof obj.isThirdParty === 'boolean' ? obj.isThirdParty : true

  return {
    id,
    name,
    creationName,
    ...(description ? { description } : {}),
    ...(uiTypeName ? { uiTypeName } : {}),
    ...(taskContact ? { taskContact } : {}),
    isThirdParty,
    ...(vendor ? { vendor } : {})
  }
}

/**
 * Strictly validates and sanitizes a serialized Data Flow extension drag-drop payload
 * so malformed external drag sources cannot inject oversized or invalid fields into pipeline state.
 */
export function parseExtensionComponentDragPayload(raw: string): SsisExtensionComponentView | null {
  if (!raw || raw.length > 8192) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>

  const name = readBoundedOptionalString(obj.name, maxExtensionNameChars)
  const creationName = readBoundedOptionalString(obj.creationName, maxExtensionCreationNameChars)
  if (!name || !creationName) return null
  if (typeof obj.role !== 'string' || !validExtensionRoles.has(obj.role as SsisExtensionComponentRole)) return null

  const id = readBoundedOptionalString(obj.id, maxExtensionNameChars) ?? creationName
  const description = readBoundedOptionalString(obj.description, maxExtensionDescriptionChars)
  const uiTypeName = readBoundedOptionalString(obj.uiTypeName, maxExtensionUiTypeChars)
  const vendor = readBoundedOptionalString(obj.vendor, maxExtensionVendorChars)
  const isThirdParty = typeof obj.isThirdParty === 'boolean' ? obj.isThirdParty : true

  return {
    id,
    name,
    creationName,
    role: obj.role as SsisExtensionComponentRole,
    ...(description ? { description } : {}),
    ...(uiTypeName ? { uiTypeName } : {}),
    isThirdParty,
    ...(vendor ? { vendor } : {})
  }
}
