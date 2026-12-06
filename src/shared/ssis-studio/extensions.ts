// Shared contracts, strict zod schemas, and icon lookup helpers for discovered 3rd-party / Feature Pack SSIS extensions (PR 3C-5 + PR 3C-6).
// Erasable TypeScript where imported by Node scripts.

import { z } from 'zod'
import { ssisHostTargetBands, type SsisHostTargetBand } from '../ssis-host/methods.ts'

export type SsisExtensionComponentRole = 'source' | 'transform' | 'destination'

export const maxExtensionIconDataUrlChars = 24_576
export const maxTotalExtensionIconDataUrlChars = 512 * 1024
const extensionIconDataUrlPrefix = 'data:image/png;base64,'
// Enforce the 8-byte PNG signature (89 50 4E 47 0D 0A 1A 0A -> base64 prefix iVBORw0KGg[opqr]) at TS/Zod boundaries too.
const extensionIconDataUrlPattern = /^data:image\/png;base64,iVBORw0KGg[opqr][A-Za-z0-9+/=]+$/

export const ssisExtensionIconDataUrlSchema = z.string()
  .min(extensionIconDataUrlPrefix.length + 12)
  .max(maxExtensionIconDataUrlChars)
  .regex(extensionIconDataUrlPattern, 'Extension icon must be a valid PNG data URI.')

export function isValidExtensionIconDataUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length < extensionIconDataUrlPrefix.length + 12 || value.length > maxExtensionIconDataUrlChars) return false
  return extensionIconDataUrlPattern.test(value)
}

export function sanitizeExtensionIconDataUrl(value: unknown): string | undefined {
  return isValidExtensionIconDataUrl(value) ? value : undefined
}

export interface SsisExtensionTaskView {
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

export interface SsisExtensionComponentView {
  readonly id: string
  readonly name: string
  readonly creationName: string
  readonly role: SsisExtensionComponentRole
  readonly description?: string
  readonly uiTypeName?: string
  readonly isThirdParty: boolean
  readonly vendor?: string
  readonly iconDataUrl?: string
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
  readonly iconDataUrl?: string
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

// ============================================================================
// Extension Icon Lookup Index (Control Flow, Data Flow, Connection Managers)
// ============================================================================

export interface SsisExtensionIconIndex {
  readonly taskIcons: ReadonlyMap<string, string>
  readonly componentIcons: ReadonlyMap<string, string>
  readonly connectionIcons: ReadonlyMap<string, string>
}

const emptyExtensionIconIndex: SsisExtensionIconIndex = {
  taskIcons: new Map(),
  componentIcons: new Map(),
  connectionIcons: new Map()
}

function normalizedTypeKeys(raw: string | undefined): string[] {
  if (!raw) return []
  const trimmed = raw.trim()
  if (!trimmed) return []
  const lower = trimmed.toLowerCase()
  const keys = [lower]
  const comma = lower.indexOf(',')
  if (comma > 0) {
    const shortType = lower.slice(0, comma).trim()
    if (shortType && shortType !== lower) keys.push(shortType)
  } else {
    // Strip trailing COM version suffix (e.g. "dtsadapter.odbcsource.3" -> "dtsadapter.odbcsource")
    const versionless = lower.replace(/\.\d+$/, '')
    if (versionless && versionless !== lower) keys.push(versionless)
  }
  return keys
}

function registerKeys(map: Map<string, string>, keys: readonly string[], iconDataUrl: string): void {
  for (const key of keys) {
    if (key && !map.has(key)) map.set(key, iconDataUrl)
  }
}

/**
 * Builds case-insensitive lookup maps from a discovered extensions catalog so Toolbox items,
 * PixiJS Control Flow / Data Flow nodes, and Connection Managers can resolve component-registered
 * icons in O(1) while preserving Varia's Calm Pro built-in icons for core SSIS components.
 */
export function buildExtensionIconIndex(catalog: SsisExtensionsCatalogResult | null | undefined): SsisExtensionIconIndex {
  if (!catalog || !catalog.installed) return emptyExtensionIconIndex

  const taskIcons = new Map<string, string>()
  for (const task of catalog.tasks) {
    const valid = sanitizeExtensionIconDataUrl(task.iconDataUrl)
    if (!valid) continue
    registerKeys(taskIcons, [
      ...normalizedTypeKeys(task.creationName),
      ...normalizedTypeKeys(task.id),
      ...normalizedTypeKeys(task.uiTypeName)
    ], valid)
  }

  const componentIcons = new Map<string, string>()
  for (const comp of catalog.components) {
    const valid = sanitizeExtensionIconDataUrl(comp.iconDataUrl)
    if (!valid) continue
    registerKeys(componentIcons, [
      ...normalizedTypeKeys(comp.creationName),
      ...normalizedTypeKeys(comp.id),
      ...normalizedTypeKeys(comp.uiTypeName)
    ], valid)
  }

  const connectionIcons = new Map<string, string>()
  for (const conn of catalog.connections) {
    const valid = sanitizeExtensionIconDataUrl(conn.iconDataUrl)
    if (!valid) continue
    registerKeys(connectionIcons, [
      ...normalizedTypeKeys(conn.creationName),
      ...normalizedTypeKeys(conn.connectionType),
      ...normalizedTypeKeys(conn.id)
    ], valid)
  }

  return { taskIcons, componentIcons, connectionIcons }
}

function lookupKeys(map: ReadonlyMap<string, string>, candidates: readonly (string | undefined)[]): string | undefined {
  if (map.size === 0) return undefined
  for (const candidate of candidates) {
    for (const key of normalizedTypeKeys(candidate)) {
      const hit = map.get(key)
      if (hit) return hit
    }
  }
  return undefined
}

export function resolveExtensionTaskIcon(
  index: SsisExtensionIconIndex,
  task: { readonly creationName?: string; readonly executableType?: string; readonly uiTypeName?: string }
): string | undefined {
  return lookupKeys(index.taskIcons, [task.creationName, task.executableType, task.uiTypeName])
}

export function resolveExtensionComponentIcon(
  index: SsisExtensionIconIndex,
  comp: {
    readonly componentClassId?: string
    readonly uiTypeName?: string
    readonly properties?: readonly { readonly name: string; readonly value?: string }[]
  }
): string | undefined {
  const userType = comp.properties?.find(p => p.name === 'UserComponentTypeName')?.value
  return lookupKeys(index.componentIcons, [userType, comp.componentClassId, comp.uiTypeName])
}

export function resolveExtensionConnectionIcon(
  index: SsisExtensionIconIndex,
  conn: { readonly creationName?: string }
): string | undefined {
  return lookupKeys(index.connectionIcons, [conn.creationName])
}
