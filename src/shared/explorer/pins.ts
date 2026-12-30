// Object Explorer per-server Pinned Objects (Favorites): pure types, strict Zod schemas, durable server-target key
// helpers (connection-free, never ephemeral connectionId), and immutable pin/unpin/reorder/prune operations.
import { z } from 'zod'
import { authenticationModes, showsIdentity, type AuthenticationMode } from '../auth.ts'
import type { ProviderId } from '../providers.ts'
import { boundedRecord } from '../zod-bounds.ts'
import { explorerIcons, nodeSubtypes, type ExplorerIcon, type NodeSubtype } from './catalog.ts'
import { refKey, type ExplorerNodeRef, type ObjectRef } from './refs.ts'
import { objectRefSchema } from './schema.ts'

export const explorerPinsLimits = {
  version: 1,
  maxServers: 256,
  maxPinsPerServer: 64,
  maxServerKeyChars: 512,
  maxPinKeyChars: 1024,
  maxLabelChars: 256,
  maxSublabelChars: 256,
  fileBytes: 8 * 1024 * 1024
} as const

const forbiddenRecordKeys: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
const hiddenChars = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
const hiddenCharsGlobal = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu
const authModeSet: ReadonlySet<string> = new Set(authenticationModes)
const isIdentityAuth = (mode: string | undefined): boolean => !!mode && authModeSet.has(mode) && showsIdentity(mode as AuthenticationMode)

export const isSafeRecordKey = (key: string): boolean => key.length > 0 && !forbiddenRecordKeys.has(key)

export function hasForbiddenOwnRecordKey(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  for (const key of Object.keys(value)) {
    if (forbiddenRecordKeys.has(key)) return true
  }
  return false
}

const serverKeySchema = z.string().min(1).max(explorerPinsLimits.maxServerKeyChars)
  .refine(value => isSafeRecordKey(value) && !hiddenChars.test(value), 'Invalid server target key.')

const explorerIconSet: ReadonlySet<string> = new Set(explorerIcons)
// Older pin files used the references glyph for foreign keys and their columns. Keep the new id within its byte budget.
const pinIconSchema = z.string().min(1).max(64)
  .transform(value => value === 'references' ? 'key-arrow' : value)
  .refine((value): value is ExplorerIcon => explorerIconSet.has(value), 'Unknown explorer icon id.')

/** Durable connection-free object path key (reuses `refKey` with an empty connectionId). */
export function pinObjectPathKey(object: ObjectRef): string {
  return refKey('', { type: 'object', object })
}

/** Whether an Object Explorer node ref can be pinned (live object nodes beneath a server, never the server root or folders). */
export function isPinnableObjectRef(ref: ExplorerNodeRef | undefined): ref is { readonly type: 'object'; readonly object: ObjectRef } {
  return !!ref && ref.type === 'object' && ref.object.kind !== 'server'
}

export interface ServerTargetKeyOptions {
  readonly provider?: ProviderId
  readonly server?: string
  readonly project?: string
  readonly authentication?: string
  readonly username?: string
  readonly keyFile?: string
  readonly impersonateServiceAccount?: string
}

export interface ServerTargetKeyInput {
  readonly options?: ServerTargetKeyOptions
  readonly targetId?: string
  readonly server?: string
  readonly provider?: ProviderId
  readonly authentication?: string
  readonly username?: string
  readonly keyFile?: string
}

function sanitizeKeySegment(value: string | undefined, preserveCase = false): string {
  if (!value) return ''
  const cleaned = value.trim().replace(hiddenCharsGlobal, '')
  const normalized = preserveCase ? cleaned : cleaned.toLowerCase()
  return normalized.replace(/%/g, '%25').replace(/\|/g, '%7c')
}

/**
 * Computes a durable, non-secret, connection-free server target identity key (never ephemeral `connectionId`).
 * Prefers normalized connection target identity (`provider`, `server`/`project`, `authentication`, `username`/keyFile/impersonation)
 * so pins and connection folders survive reconnects, restarts, and re-opening saved connections, falling back to `targetId`.
 */
export function serverTargetKey(input: ServerTargetKeyInput): string {
  let raw = ''
  if (input.options) {
    const { options } = input
    if (options.provider === 'bigquery') {
      const project = sanitizeKeySegment(options.project)
      const auth = sanitizeKeySegment(options.authentication)
      const impersonate = sanitizeKeySegment(options.impersonateServiceAccount)
      const keyFile = sanitizeKeySegment(options.keyFile, true)
      if (project) {
        if (keyFile) raw = `bigquery:${project}|${auth}|${impersonate}|${keyFile}`
        else if (impersonate) raw = `bigquery:${project}|${auth}|${impersonate}`
        else raw = `bigquery:${project}|${auth}`
      }
    } else {
      const server = sanitizeKeySegment(options.server)
      const auth = sanitizeKeySegment(options.authentication)
      const user = isIdentityAuth(options.authentication) ? '' : sanitizeKeySegment(options.username)
      if (server) raw = user ? `sqlserver:${server}|${auth}|${user}` : `sqlserver:${server}|${auth}`
    }
  } else if (input.server) {
    const provider = input.provider === 'bigquery' ? 'bigquery' : 'sqlserver'
    const server = sanitizeKeySegment(input.server)
    const auth = sanitizeKeySegment(input.authentication)
    if (provider === 'bigquery') {
      const keyFile = sanitizeKeySegment(input.keyFile, true)
      if (server) raw = keyFile ? `bigquery:${server}|${auth}||${keyFile}` : `bigquery:${server}|${auth}`
    } else {
      const user = isIdentityAuth(input.authentication) ? '' : sanitizeKeySegment(input.username)
      if (server) raw = user ? `${provider}:${server}|${auth}|${user}` : `${provider}:${server}|${auth}`
    }
  }
  if (!raw && input.targetId) {
    const id = sanitizeKeySegment(input.targetId)
    if (id) raw = `target:${id}`
  }
  if (!raw || forbiddenRecordKeys.has(raw)) return ''
  return raw.length > explorerPinsLimits.maxServerKeyChars ? raw.slice(0, explorerPinsLimits.maxServerKeyChars) : raw
}

export const pinnedExplorerObjectSchema = z.object({
  key: z.string().min(1).max(explorerPinsLimits.maxPinKeyChars),
  ref: objectRefSchema.refine(value => value.kind !== 'server', 'Server roots cannot be pinned.'),
  label: z.string().min(1).max(explorerPinsLimits.maxLabelChars),
  icon: pinIconSchema,
  subtype: z.enum(nodeSubtypes).optional(),
  sublabel: z.string().min(1).max(explorerPinsLimits.maxSublabelChars).optional(),
  pinnedAt: z.iso.datetime()
}).strict().refine(value => value.key === pinObjectPathKey(value.ref), 'Pinned object key must match its object ref.')

export type PinnedExplorerObject = z.infer<typeof pinnedExplorerObjectSchema>

export const explorerPinsStateSchema = z.object({
  version: z.literal(explorerPinsLimits.version),
  byServer: z.custom<unknown>(value => !hasForbiddenOwnRecordKey(value), 'Invalid server target key.').pipe(boundedRecord(z.record(serverKeySchema, z.array(pinnedExplorerObjectSchema).max(explorerPinsLimits.maxPinsPerServer)), explorerPinsLimits.maxServers, `At most ${explorerPinsLimits.maxServers} servers.`)),
  collapsed: z.custom<unknown>(value => !hasForbiddenOwnRecordKey(value), 'Invalid server target key.').pipe(boundedRecord(z.record(serverKeySchema, z.boolean()), explorerPinsLimits.maxServers, `At most ${explorerPinsLimits.maxServers} servers.`)).optional()
}).strict().superRefine((value, context) => {
  for (const [serverKey, pins] of Object.entries(value.byServer)) {
    const seen = new Set<string>()
    for (let index = 0; index < pins.length; index++) {
      const pinKey = pins[index].key
      if (seen.has(pinKey)) {
        context.addIssue({ code: 'custom', path: ['byServer', serverKey, index, 'key'], message: 'Duplicate pinned object key.' })
      }
      seen.add(pinKey)
    }
  }
})

export type ExplorerPinsState = {
  readonly version: 1
  readonly byServer: Readonly<Record<string, readonly PinnedExplorerObject[]>>
  readonly collapsed?: Readonly<Record<string, boolean>>
}

export type ExplorerPinsFile = ExplorerPinsState

export interface ExplorerPinsLoad {
  readonly state: ExplorerPinsState
  readonly warning?: string
}

export interface PinObjectInput {
  readonly ref: ObjectRef
  readonly label: string
  readonly icon: ExplorerIcon
  readonly subtype?: NodeSubtype
  readonly sublabel?: string
}

function cloneByServer(source: Readonly<Record<string, readonly PinnedExplorerObject[]>>): Record<string, PinnedExplorerObject[]> {
  const copy: Record<string, PinnedExplorerObject[]> = Object.create(null)
  for (const [serverKey, pins] of Object.entries(source)) {
    if (!isSafeRecordKey(serverKey) || !pins.length) continue
    copy[serverKey] = pins.map(pin => ({ ...pin }))
  }
  return copy
}

function shallowCopyByServer(source: Readonly<Record<string, readonly PinnedExplorerObject[]>>): Record<string, readonly PinnedExplorerObject[]> {
  const copy: Record<string, readonly PinnedExplorerObject[]> = Object.create(null)
  for (const [serverKey, pins] of Object.entries(source)) {
    if (!isSafeRecordKey(serverKey) || !pins.length) continue
    copy[serverKey] = pins
  }
  return copy
}

function cloneCollapsed(source: Readonly<Record<string, boolean>> | undefined): Record<string, boolean> {
  const copy: Record<string, boolean> = Object.create(null)
  if (!source) return copy
  for (const [serverKey, value] of Object.entries(source)) {
    if (!isSafeRecordKey(serverKey) || !value) continue
    copy[serverKey] = true
  }
  return copy
}

function buildState(byServer: Readonly<Record<string, readonly PinnedExplorerObject[]>>, collapsed: Record<string, boolean>): ExplorerPinsState {
  const hasCollapsed = Object.keys(collapsed).length > 0
  return hasCollapsed ? { version: 1, byServer, collapsed } : { version: 1, byServer }
}

const utf8Encoder = new TextEncoder()
const utf8Bytes = (text: string): number => utf8Encoder.encode(text).length
const pinListBytesCache = new WeakMap<readonly PinnedExplorerObject[], number>()
function pinListBytes(pins: readonly PinnedExplorerObject[]): number {
  let cached = pinListBytesCache.get(pins)
  if (cached === undefined) {
    cached = utf8Bytes(JSON.stringify(pins))
    pinListBytesCache.set(pins, cached)
  }
  return cached
}

/** Exact UTF-8 byte length of compact JSON serialization written to `<userData>/explorer-pins.json`. */
export function serializedExplorerPinsBytes(state: ExplorerPinsState): number {
  return utf8Bytes(JSON.stringify(state) + '\n')
}

function fitsExplorerPinsFileBytes(state: ExplorerPinsState): boolean {
  // Upper-bound estimate assuming every pinned server could also be collapsed (`"collapsed":{<key>:true,...}`).
  let estimated = 64
  for (const [serverKey, pins] of Object.entries(state.byServer)) {
    estimated += utf8Bytes(JSON.stringify(serverKey)) * 2 + pinListBytes(pins) + 10
  }
  if (estimated <= explorerPinsLimits.fileBytes - 1024) return true
  const allCollapsed: Record<string, boolean> = Object.create(null)
  for (const key of Object.keys(state.byServer)) allCollapsed[key] = true
  return serializedExplorerPinsBytes({ version: 1, byServer: state.byServer, collapsed: allCollapsed }) <= explorerPinsLimits.fileBytes
}

export function emptyExplorerPinsState(): ExplorerPinsState {
  return { version: 1, byServer: Object.create(null) }
}

export function parseExplorerPinsState(value: unknown): ExplorerPinsState {
  const parsed = explorerPinsStateSchema.parse(value)
  const byServer = cloneByServer(parsed.byServer)
  const collapsed = cloneCollapsed(parsed.collapsed)
  // Drop collapsed flags for servers that have no pins left.
  for (const key of Object.keys(collapsed)) if (!Object.hasOwn(byServer, key)) delete collapsed[key]
  return buildState(byServer, collapsed)
}

export function parseExplorerPinsFile(value: unknown): ExplorerPinsState {
  return parseExplorerPinsState(value)
}

export function explorerPinsFile(state: ExplorerPinsState): ExplorerPinsFile {
  return parseExplorerPinsState(state)
}

const emptyPinList: readonly PinnedExplorerObject[] = []

export function pinsForServer(state: ExplorerPinsState, serverKey: string | undefined): readonly PinnedExplorerObject[] {
  if (!serverKey || !isSafeRecordKey(serverKey)) return emptyPinList
  return Object.hasOwn(state.byServer, serverKey) ? state.byServer[serverKey]! : emptyPinList
}

export function isPinnedFolderCollapsed(state: ExplorerPinsState, serverKey: string | undefined): boolean {
  if (!serverKey || !isSafeRecordKey(serverKey) || !state.collapsed) return false
  return Object.hasOwn(state.collapsed, serverKey) && state.collapsed[serverKey] === true
}

export function isObjectPinned(state: ExplorerPinsState, serverKey: string | undefined, refOrKey: ObjectRef | string): boolean {
  if (!serverKey || !isSafeRecordKey(serverKey)) return false
  const targetKey = typeof refOrKey === 'string' ? refOrKey : pinObjectPathKey(refOrKey)
  return pinsForServer(state, serverKey).some(pin => pin.key === targetKey)
}

export type PinLimitReason = 'maxPinsPerServer' | 'maxServers' | 'fileBytes'

export function pinObject(
  state: ExplorerPinsState,
  serverKey: string,
  input: PinObjectInput,
  now: () => Date = () => new Date()
): { readonly state: ExplorerPinsState; readonly added: boolean; readonly limitReached?: boolean; readonly limitReason?: PinLimitReason } {
  if (!serverKey || !isSafeRecordKey(serverKey) || serverKey.length > explorerPinsLimits.maxServerKeyChars || hiddenChars.test(serverKey)) {
    return { state, added: false }
  }
  if (input.ref.kind === 'server') return { state, added: false }
  const key = pinObjectPathKey(input.ref)
  if (!key || key.length > explorerPinsLimits.maxPinKeyChars) return { state, added: false }
  const existing = pinsForServer(state, serverKey)
  if (existing.some(pin => pin.key === key)) return { state, added: false }
  if (existing.length >= explorerPinsLimits.maxPinsPerServer) return { state, added: false, limitReached: true, limitReason: 'maxPinsPerServer' }
  const byServer = shallowCopyByServer(state.byServer)
  if (!Object.hasOwn(byServer, serverKey) && Object.keys(byServer).length >= explorerPinsLimits.maxServers) {
    return { state, added: false, limitReached: true, limitReason: 'maxServers' }
  }
  const label = input.label.slice(0, explorerPinsLimits.maxLabelChars)
  const sublabel = input.sublabel ? input.sublabel.slice(0, explorerPinsLimits.maxSublabelChars) : undefined
  const parsed = pinnedExplorerObjectSchema.safeParse({
    key,
    ref: input.ref,
    label,
    icon: input.icon,
    ...(input.subtype ? { subtype: input.subtype } : {}),
    ...(sublabel ? { sublabel } : {}),
    pinnedAt: now().toISOString()
  })
  if (!parsed.success) return { state, added: false }
  byServer[serverKey] = [...(byServer[serverKey] ?? []), parsed.data]
  const nextState = buildState(byServer, cloneCollapsed(state.collapsed))
  if (!fitsExplorerPinsFileBytes(nextState)) {
    return { state, added: false, limitReached: true, limitReason: 'fileBytes' }
  }
  return { state: nextState, added: true }
}

export function unpinObject(state: ExplorerPinsState, serverKey: string, pinKey: string): { readonly state: ExplorerPinsState; readonly removed: boolean } {
  if (!serverKey || !isSafeRecordKey(serverKey)) return { state, removed: false }
  const existing = pinsForServer(state, serverKey)
  if (!existing.some(pin => pin.key === pinKey)) return { state, removed: false }
  const byServer = shallowCopyByServer(state.byServer)
  const collapsed = cloneCollapsed(state.collapsed)
  const next = existing.filter(pin => pin.key !== pinKey)
  if (next.length) byServer[serverKey] = next
  else {
    delete byServer[serverKey]
    delete collapsed[serverKey]
  }
  return { state: buildState(byServer, collapsed), removed: true }
}

export function reorderPinnedObject(state: ExplorerPinsState, serverKey: string, pinKey: string, toIndex: number): { readonly state: ExplorerPinsState; readonly moved: boolean } {
  if (!serverKey || !isSafeRecordKey(serverKey) || !Number.isFinite(toIndex)) return { state, moved: false }
  const existing = pinsForServer(state, serverKey)
  const from = existing.findIndex(pin => pin.key === pinKey)
  if (from < 0) return { state, moved: false }
  const clamped = Math.max(0, Math.min(existing.length - 1, Math.trunc(toIndex)))
  if (clamped === from) return { state, moved: false }
  const byServer = shallowCopyByServer(state.byServer)
  const list = [...byServer[serverKey]!]
  const [item] = list.splice(from, 1)
  list.splice(clamped, 0, item)
  byServer[serverKey] = list
  return { state: buildState(byServer, cloneCollapsed(state.collapsed)), moved: true }
}

export function clearServerPins(state: ExplorerPinsState, serverKey: string): { readonly state: ExplorerPinsState; readonly cleared: number } {
  if (!serverKey || !isSafeRecordKey(serverKey)) return { state, cleared: 0 }
  const existing = pinsForServer(state, serverKey)
  if (!existing.length) return { state, cleared: 0 }
  const byServer = shallowCopyByServer(state.byServer)
  const collapsed = cloneCollapsed(state.collapsed)
  delete byServer[serverKey]
  delete collapsed[serverKey]
  return { state: buildState(byServer, collapsed), cleared: existing.length }
}

export function setPinnedFolderCollapsed(state: ExplorerPinsState, serverKey: string, collapsedValue: boolean): ExplorerPinsState {
  if (!serverKey || !isSafeRecordKey(serverKey) || !pinsForServer(state, serverKey).length) return state
  const current = isPinnedFolderCollapsed(state, serverKey)
  if (current === collapsedValue) return state
  const collapsed = cloneCollapsed(state.collapsed)
  if (collapsedValue) collapsed[serverKey] = true
  else delete collapsed[serverKey]
  return buildState(state.byServer, collapsed)
}

/** Updates the collapsed flag for multiple servers in a single immutable transition (used by Collapse All). */
export function setPinnedFoldersCollapsed(state: ExplorerPinsState, serverKeys: readonly string[], collapsedValue: boolean): ExplorerPinsState {
  if (!serverKeys.length) return state
  let collapsed: Record<string, boolean> | undefined
  for (const serverKey of serverKeys) {
    if (!serverKey || !isSafeRecordKey(serverKey) || !pinsForServer(state, serverKey).length) continue
    const current = collapsed ? Object.hasOwn(collapsed, serverKey) && collapsed[serverKey] === true : isPinnedFolderCollapsed(state, serverKey)
    if (current === collapsedValue) continue
    collapsed ??= cloneCollapsed(state.collapsed)
    if (collapsedValue) collapsed[serverKey] = true
    else delete collapsed[serverKey]
  }
  return collapsed ? buildState(state.byServer, collapsed) : state
}

/** Removes pins on `serverKey` that fail `keep`, returning how many were pruned. */
export function pruneServerPins(
  state: ExplorerPinsState,
  serverKey: string,
  keep: (pin: PinnedExplorerObject) => boolean
): { readonly state: ExplorerPinsState; readonly removed: number } {
  if (!serverKey || !isSafeRecordKey(serverKey)) return { state, removed: 0 }
  const existing = pinsForServer(state, serverKey)
  if (!existing.length) return { state, removed: 0 }
  const kept = existing.filter(keep)
  const removed = existing.length - kept.length
  if (removed === 0) return { state, removed: 0 }
  const byServer = shallowCopyByServer(state.byServer)
  const collapsed = cloneCollapsed(state.collapsed)
  if (kept.length) byServer[serverKey] = kept
  else {
    delete byServer[serverKey]
    delete collapsed[serverKey]
  }
  return { state: buildState(byServer, collapsed), removed }
}

/** Whether `pinRef` is `target` or a child object owned by `target` (e.g. a table inside a deleted database, or a column of a deleted table). */
export function isObjectAffectedByDelete(pinRef: ObjectRef, target: ObjectRef): boolean {
  if (pinObjectPathKey(pinRef) === pinObjectPathKey(target)) return true
  if (target.kind === 'database' && target.name !== undefined && pinRef.database === target.name) return true
  if ((target.kind === 'table' || target.kind === 'view') && target.name !== undefined && pinRef.parent
    && pinRef.database === target.database && pinRef.parent.kind === target.kind && pinRef.parent.schema === target.schema && pinRef.parent.name === target.name) {
    return true
  }
  return false
}

/** Prunes pins on `serverKey` that match a deleted object (or its descendants). */
export function pruneDeletedObjectPins(
  state: ExplorerPinsState,
  serverKey: string,
  target: ObjectRef
): { readonly state: ExplorerPinsState; readonly removed: number } {
  return pruneServerPins(state, serverKey, pin => !isObjectAffectedByDelete(pin.ref, target))
}

/** Updates pins on `serverKey` after an object rename (including descendants of a renamed database or table/view). */
export function renamePinnedObjects(
  state: ExplorerPinsState,
  serverKey: string,
  oldRef: ObjectRef,
  newName: string
): { readonly state: ExplorerPinsState; readonly updated: number } {
  if (!serverKey || !isSafeRecordKey(serverKey) || !newName) return { state, updated: 0 }
  const existing = pinsForServer(state, serverKey)
  if (!existing.length) return { state, updated: 0 }
  const oldKey = pinObjectPathKey(oldRef)
  let updated = 0
  const nextList: PinnedExplorerObject[] = []
  const seen = new Set<string>()
  for (const pin of existing) {
    let nextRef: ObjectRef = pin.ref
    let nextLabel = pin.label
    let nextSublabel = pin.sublabel
    let changed = false
    if (pin.key === oldKey) {
      nextRef = { ...pin.ref, name: newName }
      nextLabel = (pin.ref.schema && !pin.ref.parent ? `${pin.ref.schema}.${newName}` : newName).slice(0, explorerPinsLimits.maxLabelChars)
      changed = true
    } else if (oldRef.kind === 'database' && oldRef.name !== undefined && pin.ref.database === oldRef.name) {
      nextRef = { ...pin.ref, database: newName }
      if (pin.sublabel === `(${oldRef.name})`) nextSublabel = `(${newName})`.slice(0, explorerPinsLimits.maxSublabelChars)
      changed = true
    } else if ((oldRef.kind === 'table' || oldRef.kind === 'view') && oldRef.name !== undefined && pin.ref.parent
      && pin.ref.database === oldRef.database && pin.ref.parent.kind === oldRef.kind && pin.ref.parent.schema === oldRef.schema && pin.ref.parent.name === oldRef.name) {
      nextRef = { ...pin.ref, parent: { ...pin.ref.parent, name: newName } }
      changed = true
    }
    if (!changed) {
      if (!seen.has(pin.key)) { seen.add(pin.key); nextList.push(pin) }
      continue
    }
    const nextKey = pinObjectPathKey(nextRef)
    if (!nextKey || nextKey.length > explorerPinsLimits.maxPinKeyChars || seen.has(nextKey)) {
      updated++
      continue
    }
    const parsed = pinnedExplorerObjectSchema.safeParse({
      key: nextKey,
      ref: nextRef,
      label: nextLabel,
      icon: pin.icon,
      ...(pin.subtype ? { subtype: pin.subtype } : {}),
      ...(nextSublabel ? { sublabel: nextSublabel } : {}),
      pinnedAt: pin.pinnedAt
    })
    if (!parsed.success) {
      if (!seen.has(pin.key)) { seen.add(pin.key); nextList.push(pin) }
      continue
    }
    seen.add(parsed.data.key)
    nextList.push(parsed.data)
    updated++
  }
  if (!updated) return { state, updated: 0 }
  const byServer = shallowCopyByServer(state.byServer)
  const collapsed = cloneCollapsed(state.collapsed)
  if (nextList.length) byServer[serverKey] = nextList
  else {
    delete byServer[serverKey]
    delete collapsed[serverKey]
  }
  const nextState = buildState(byServer, collapsed)
  if (!fitsExplorerPinsFileBytes(nextState)) return { state, updated: 0 }
  return { state: nextState, updated }
}
