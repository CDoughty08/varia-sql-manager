// User-named Connection Folders for Connect Dialog and Object Explorer: pure types, strict Zod schemas,
// prototype-pollution guards, CRUD, reorder, and deterministic grouping helpers.
import { z } from 'zod'
import { advancedDefaults } from './connections.ts'
import type { AdvancedConnectionOptions } from './contracts'
import { hasForbiddenOwnRecordKey, isSafeRecordKey, serverTargetKey, type ServerTargetKeyInput, type ServerTargetKeyOptions } from './explorer/pins.ts'
import { boundedRecord } from './zod-bounds.ts'

export const connectionFolderLimits = {
  version: 1,
  maxFolders: 64,
  maxNameChars: 80,
  maxAssignments: 500,
  maxItemsPerFolder: 200,
  maxMemberKeyChars: 512,
  fileBytes: 1024 * 1024
} as const

const hiddenChars = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

export const connectionFolderNameSchema = z.string()
  .trim()
  .min(1, 'Enter a folder name.')
  .max(connectionFolderLimits.maxNameChars, `Folder names cannot exceed ${connectionFolderLimits.maxNameChars} characters.`)
  .refine(value => !hiddenChars.test(value), 'A folder name cannot contain control or formatting characters.')

const memberKeySchema = z.string()
  .min(1)
  .max(connectionFolderLimits.maxMemberKeyChars)
  .refine(value => isSafeRecordKey(value) && !hiddenChars.test(value), 'Invalid connection key.')

const folderIdKeySchema = z.uuid().refine(value => isSafeRecordKey(value), 'Invalid folder id.')

export const connectionFolderSchema = z.object({
  id: z.uuid(),
  name: connectionFolderNameSchema,
  collapsed: z.boolean().optional()
}).strict()

export type ConnectionFolder = z.infer<typeof connectionFolderSchema>

export const connectionFoldersStateSchema = z.object({
  version: z.literal(connectionFolderLimits.version),
  folders: z.array(connectionFolderSchema).max(connectionFolderLimits.maxFolders),
  assignments: z.custom<unknown>(value => !hasForbiddenOwnRecordKey(value), 'Invalid connection key.').pipe(boundedRecord(z.record(memberKeySchema, z.uuid()), connectionFolderLimits.maxAssignments, `At most ${connectionFolderLimits.maxAssignments} connection folder assignments.`)),
  itemOrder: z.custom<unknown>(value => !hasForbiddenOwnRecordKey(value), 'Invalid folder id.').pipe(boundedRecord(z.record(folderIdKeySchema, z.array(memberKeySchema).max(connectionFolderLimits.maxItemsPerFolder)), connectionFolderLimits.maxFolders, `At most ${connectionFolderLimits.maxFolders} folder item orders.`)).optional()
}).strict().superRefine((value, context) => {
  const ids = new Set<string>()
  const names = new Set<string>()
  for (let index = 0; index < value.folders.length; index++) {
    const folder = value.folders[index]
    if (ids.has(folder.id)) {
      context.addIssue({ code: 'custom', path: ['folders', index, 'id'], message: 'Duplicate folder id.' })
    }
    ids.add(folder.id)
    const lower = folder.name.toLowerCase()
    if (names.has(lower)) {
      context.addIssue({ code: 'custom', path: ['folders', index, 'name'], message: 'Duplicate folder name.' })
    }
    names.add(lower)
  }
  for (const [memberKey, folderId] of Object.entries(value.assignments)) {
    if (!ids.has(folderId)) {
      context.addIssue({ code: 'custom', path: ['assignments', memberKey], message: 'Unknown folder id.' })
    }
  }
  if (value.itemOrder) {
    for (const [folderId, items] of Object.entries(value.itemOrder)) {
      if (!ids.has(folderId)) {
        context.addIssue({ code: 'custom', path: ['itemOrder', folderId], message: 'Unknown folder id.' })
      }
      const seen = new Set<string>()
      for (let index = 0; index < items.length; index++) {
        const key = items[index]
        if (seen.has(key)) {
          context.addIssue({ code: 'custom', path: ['itemOrder', folderId, index], message: 'Duplicate connection key in folder order.' })
        }
        seen.add(key)
      }
    }
  }
})

export type ConnectionFoldersState = {
  readonly version: 1
  readonly folders: readonly ConnectionFolder[]
  readonly assignments: Readonly<Record<string, string>>
  readonly itemOrder?: Readonly<Record<string, readonly string[]>>
}

export type ConnectionFoldersFile = ConnectionFoldersState

export interface ConnectionFoldersLoad {
  readonly state: ConnectionFoldersState
  readonly warning?: string
}

const hiddenCharsGlobal = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

function sanitizeMemberSegment(value: string | undefined, preserveCase = false): string {
  if (!value) return ''
  const cleaned = value.trim().replace(hiddenCharsGlobal, '')
  const normalized = preserveCase ? cleaned : cleaned.toLowerCase()
  return normalized.replace(/%/g, '%25').replace(/\|/g, '%7c').replace(/;/g, '%3b').replace(/=/g, '%3d')
}

function hashMemberKey(value: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

function canonicalAdvancedSegment(advanced: Partial<AdvancedConnectionOptions> | undefined): string {
  if (!advanced) return ''
  const entries: string[] = []
  const keys = Object.keys(advanced).sort() as (keyof AdvancedConnectionOptions)[]
  for (const key of keys) {
    const value = advanced[key]
    if (value === undefined) continue
    if (key !== 'commandTimeout' && value === advancedDefaults[key]) continue
    entries.push(`${key}=${sanitizeMemberSegment(String(value))}`)
  }
  return entries.join(',')
}

export interface ConnectionFolderMemberKeyOptions extends ServerTargetKeyOptions {
  readonly database?: string
  readonly encrypt?: string
  readonly trustServerCertificate?: boolean
  readonly hostNameInCertificate?: string
  readonly advanced?: Partial<AdvancedConnectionOptions>
  readonly displayName?: string
  readonly dataset?: string
  readonly location?: string
  readonly maximumBytesBilled?: number
}

export interface ConnectionFolderMemberKeyInput extends Omit<ServerTargetKeyInput, 'options'> {
  readonly options?: ConnectionFolderMemberKeyOptions
}

/**
 * Durable per-profile member key shared across Connect Dialog profiles and Object Explorer live connections.
 * Extends `serverTargetKey` with profile-distinguishing fields (database, TLS/encrypt, non-default advanced options,
 * alias/displayName, and BigQuery dataset/location/maximumBytesBilled) so distinct profiles on the same server have
 * independent folder membership and ordering while still matching their live Object Explorer root.
 */
export function connectionFolderMemberKey(input: ConnectionFolderMemberKeyInput): string {
  const base = serverTargetKey(input)
  if (!base) return ''
  const qualifiers: string[] = []
  const options = input.options
  if (options) {
    if (options.provider === 'bigquery') {
      const dataset = sanitizeMemberSegment(options.dataset)
      const location = sanitizeMemberSegment(options.location)
      const alias = sanitizeMemberSegment(options.displayName)
      if (dataset) qualifiers.push(`ds=${dataset}`)
      if (location) qualifiers.push(`loc=${location}`)
      if (options.maximumBytesBilled !== undefined) qualifiers.push(`mbb=${options.maximumBytesBilled}`)
      if (alias) qualifiers.push(`alias=${alias}`)
    } else {
      const database = sanitizeMemberSegment(options.database)
      const encrypt = sanitizeMemberSegment(options.encrypt)
      const hostName = sanitizeMemberSegment(options.hostNameInCertificate)
      const advanced = canonicalAdvancedSegment(options.advanced)
      const alias = sanitizeMemberSegment(options.displayName)
      if (database) qualifiers.push(`db=${database}`)
      if (encrypt && encrypt !== 'mandatory') qualifiers.push(`enc=${encrypt}`)
      if (options.trustServerCertificate) qualifiers.push('tsc=1')
      if (hostName) qualifiers.push(`hnc=${hostName}`)
      if (advanced) qualifiers.push(`adv=${advanced}`)
      if (alias) qualifiers.push(`alias=${alias}`)
    }
  }
  const raw = qualifiers.length ? `${base};${qualifiers.join(';')}` : base
  if (raw.length <= connectionFolderLimits.maxMemberKeyChars) return raw
  const hash = hashMemberKey(raw)
  return `${raw.slice(0, connectionFolderLimits.maxMemberKeyChars - hash.length - 1)}#${hash}`
}

function cloneAssignments(source: Readonly<Record<string, string>>, validFolderIds: ReadonlySet<string>): Record<string, string> {
  const copy: Record<string, string> = Object.create(null)
  for (const [memberKey, folderId] of Object.entries(source)) {
    if (!isSafeRecordKey(memberKey) || !validFolderIds.has(folderId)) continue
    copy[memberKey] = folderId
  }
  return copy
}

function cloneItemOrder(
  source: Readonly<Record<string, readonly string[]>> | undefined,
  validFolderIds: ReadonlySet<string>,
  assignments: Readonly<Record<string, string>>
): Record<string, string[]> {
  const copy: Record<string, string[]> = Object.create(null)
  if (!source) return copy
  for (const [folderId, list] of Object.entries(source)) {
    if (!isSafeRecordKey(folderId) || !validFolderIds.has(folderId)) continue
    const kept: string[] = []
    const seen = new Set<string>()
    for (const memberKey of list) {
      if (!isSafeRecordKey(memberKey) || seen.has(memberKey)) continue
      if (Object.hasOwn(assignments, memberKey) && assignments[memberKey] === folderId) {
        seen.add(memberKey)
        kept.push(memberKey)
      }
    }
    if (kept.length) copy[folderId] = kept
  }
  return copy
}

function buildState(folders: ConnectionFolder[], assignments: Record<string, string>, itemOrder: Record<string, string[]>): ConnectionFoldersState {
  const hasOrder = Object.keys(itemOrder).length > 0
  return hasOrder ? { version: 1, folders, assignments, itemOrder } : { version: 1, folders, assignments }
}

const folderUtf8Encoder = new TextEncoder()
/** Exact UTF-8 byte length of compact JSON serialization written to `<userData>/connection-folders.json`. */
export function serializedConnectionFoldersBytes(state: ConnectionFoldersState): number {
  return folderUtf8Encoder.encode(JSON.stringify(state) + '\n').length
}

function fitsConnectionFoldersFileBytes(state: ConnectionFoldersState): boolean {
  return serializedConnectionFoldersBytes(state) <= connectionFolderLimits.fileBytes
}

export function emptyConnectionFoldersState(): ConnectionFoldersState {
  return { version: 1, folders: [], assignments: Object.create(null) }
}

export function parseConnectionFoldersState(value: unknown): ConnectionFoldersState {
  const parsed = connectionFoldersStateSchema.parse(value)
  const folders = parsed.folders.map(folder => folder.collapsed ? { id: folder.id, name: folder.name, collapsed: true } : { id: folder.id, name: folder.name })
  const validIds = new Set(folders.map(folder => folder.id))
  const assignments = cloneAssignments(parsed.assignments, validIds)
  const itemOrder = cloneItemOrder(parsed.itemOrder, validIds, assignments)
  return buildState(folders, assignments, itemOrder)
}

export function parseConnectionFoldersFile(value: unknown): ConnectionFoldersState {
  return parseConnectionFoldersState(value)
}

export function connectionFoldersFile(state: ConnectionFoldersState): ConnectionFoldersFile {
  return parseConnectionFoldersState(state)
}

export type FolderMutationResult<T = Record<never, never>> =
  | ({ readonly ok: true; readonly state: ConnectionFoldersState } & T)
  | { readonly ok: false; readonly error: string }

/** Why a folder's name is refused. */
export const connectionFolderNameErrors = {
  taken: 'A folder with this name already exists.',
  tooMany: `At most ${connectionFolderLimits.maxFolders} connection folders are supported.`,
  tooLarge: 'Connection folders reached their storage size limit.'
} as const

export function createConnectionFolder(
  state: ConnectionFoldersState,
  name: string,
  id: string = crypto.randomUUID()
): FolderMutationResult<{ readonly folder: ConnectionFolder }> {
  if (state.folders.length >= connectionFolderLimits.maxFolders) {
    return { ok: false, error: connectionFolderNameErrors.tooMany }
  }
  const parsedName = connectionFolderNameSchema.safeParse(name)
  if (!parsedName.success) return { ok: false, error: parsedName.error.issues[0]?.message ?? 'Enter a valid folder name.' }
  const parsedId = z.uuid().safeParse(id)
  if (!parsedId.success) return { ok: false, error: 'Invalid folder id.' }
  if (state.folders.some(folder => folder.id === parsedId.data)) return { ok: false, error: 'A folder with this id already exists.' }
  const lower = parsedName.data.toLowerCase()
  if (state.folders.some(folder => folder.name.toLowerCase() === lower)) {
    return { ok: false, error: connectionFolderNameErrors.taken }
  }
  const folder: ConnectionFolder = { id: parsedId.data, name: parsedName.data }
  const folders = [...state.folders.map(item => ({ ...item })), folder]
  const validIds = new Set(folders.map(item => item.id))
  const assignments = cloneAssignments(state.assignments, validIds)
  const itemOrder = cloneItemOrder(state.itemOrder, validIds, assignments)
  const nextState = buildState(folders, assignments, itemOrder)
  if (!fitsConnectionFoldersFileBytes(nextState)) return { ok: false, error: connectionFolderNameErrors.tooLarge }
  return { ok: true, state: nextState, folder }
}

export function renameConnectionFolder(
  state: ConnectionFoldersState,
  folderId: string,
  name: string
): FolderMutationResult<{ readonly folder: ConnectionFolder }> {
  const index = state.folders.findIndex(folder => folder.id === folderId)
  if (index < 0) return { ok: false, error: 'Folder not found.' }
  const parsedName = connectionFolderNameSchema.safeParse(name)
  if (!parsedName.success) return { ok: false, error: parsedName.error.issues[0]?.message ?? 'Enter a valid folder name.' }
  const lower = parsedName.data.toLowerCase()
  if (state.folders.some((folder, at) => at !== index && folder.name.toLowerCase() === lower)) {
    return { ok: false, error: connectionFolderNameErrors.taken }
  }
  const existing = state.folders[index]
  const updated: ConnectionFolder = existing.collapsed ? { id: existing.id, name: parsedName.data, collapsed: true } : { id: existing.id, name: parsedName.data }
  const folders = state.folders.map((folder, at) => at === index ? updated : { ...folder })
  const validIds = new Set(folders.map(item => item.id))
  const assignments = cloneAssignments(state.assignments, validIds)
  const itemOrder = cloneItemOrder(state.itemOrder, validIds, assignments)
  const nextState = buildState(folders, assignments, itemOrder)
  if (!fitsConnectionFoldersFileBytes(nextState)) return { ok: false, error: connectionFolderNameErrors.tooLarge }
  return { ok: true, state: nextState, folder: updated }
}

export function deleteConnectionFolder(state: ConnectionFoldersState, folderId: string): { readonly state: ConnectionFoldersState; readonly removed: boolean } {
  if (!state.folders.some(folder => folder.id === folderId)) return { state, removed: false }
  const folders = state.folders.filter(folder => folder.id !== folderId).map(folder => ({ ...folder }))
  const validIds = new Set(folders.map(item => item.id))
  const assignments = cloneAssignments(state.assignments, validIds)
  const itemOrder = cloneItemOrder(state.itemOrder, validIds, assignments)
  return { state: buildState(folders, assignments, itemOrder), removed: true }
}

/** A folder with its place and members, as `restoreConnectionFolder` puts it back. */
export interface RemovedConnectionFolder {
  readonly folder: ConnectionFolder
  readonly index: number
  readonly members: readonly string[]
  readonly order: readonly string[]
}
/** What deleting `folderId` takes away; undefined when there is no such folder. */
export function removedConnectionFolder(state: ConnectionFoldersState, folderId: string): RemovedConnectionFolder | undefined {
  const index = state.folders.findIndex(folder => folder.id === folderId)
  if (index < 0) return undefined
  return {
    folder: state.folders[index], index,
    members: Object.keys(state.assignments).filter(key => state.assignments[key] === folderId),
    order: state.itemOrder && Object.hasOwn(state.itemOrder, folderId) ? state.itemOrder[folderId]! : []
  }
}
/** Undoes a delete. A member put in another folder since stays there. */
export function restoreConnectionFolder(state: ConnectionFoldersState, removed: RemovedConnectionFolder): FolderMutationResult {
  const { folder } = removed
  if (state.folders.some(item => item.id === folder.id)) return { ok: false, error: 'A folder with this id already exists.' }
  if (state.folders.length >= connectionFolderLimits.maxFolders) return { ok: false, error: connectionFolderNameErrors.tooMany }
  if (state.folders.some(item => item.name.toLowerCase() === folder.name.toLowerCase())) return { ok: false, error: connectionFolderNameErrors.taken }
  const folders = state.folders.map(item => ({ ...item }))
  folders.splice(Math.min(removed.index, folders.length), 0, { ...folder })
  const validIds = new Set(folders.map(item => item.id))
  const assignments = cloneAssignments(state.assignments, validIds)
  let room = connectionFolderLimits.maxAssignments - Object.keys(assignments).length
  for (const key of removed.members) {
    if (room <= 0) break
    if (!isSafeRecordKey(key) || Object.hasOwn(assignments, key)) continue
    assignments[key] = folder.id
    room--
  }
  const nextState = buildState(folders, assignments, cloneItemOrder({ ...state.itemOrder, [folder.id]: removed.order }, validIds, assignments))
  if (!fitsConnectionFoldersFileBytes(nextState)) return { ok: false, error: connectionFolderNameErrors.tooLarge }
  return { ok: true, state: nextState }
}

export function setConnectionFolderCollapsed(state: ConnectionFoldersState, folderId: string, collapsed: boolean): ConnectionFoldersState {
  const index = state.folders.findIndex(folder => folder.id === folderId)
  if (index < 0) return state
  const current = !!state.folders[index].collapsed
  if (current === collapsed) return state
  const folders = state.folders.map((folder, at) => at === index
    ? (collapsed ? { id: folder.id, name: folder.name, collapsed: true } : { id: folder.id, name: folder.name })
    : { ...folder })
  const validIds = new Set(folders.map(item => item.id))
  const assignments = cloneAssignments(state.assignments, validIds)
  const itemOrder = cloneItemOrder(state.itemOrder, validIds, assignments)
  return buildState(folders, assignments, itemOrder)
}

export function reorderConnectionFolder(state: ConnectionFoldersState, folderId: string, toIndex: number): { readonly state: ConnectionFoldersState; readonly moved: boolean } {
  if (!Number.isFinite(toIndex)) return { state, moved: false }
  const from = state.folders.findIndex(folder => folder.id === folderId)
  if (from < 0) return { state, moved: false }
  const clamped = Math.max(0, Math.min(state.folders.length - 1, Math.trunc(toIndex)))
  if (clamped === from) return { state, moved: false }
  const folders = state.folders.map(folder => ({ ...folder }))
  const [moved] = folders.splice(from, 1)
  folders.splice(clamped, 0, moved)
  const validIds = new Set(folders.map(item => item.id))
  const assignments = cloneAssignments(state.assignments, validIds)
  const itemOrder = cloneItemOrder(state.itemOrder, validIds, assignments)
  return { state: buildState(folders, assignments, itemOrder), moved: true }
}

export type AssignFolderLimitReason = 'maxAssignments' | 'maxItemsPerFolder'

export function assignConnectionToFolder(
  state: ConnectionFoldersState,
  memberKey: string,
  folderId: string | undefined,
  atIndex?: number,
  visibleKeys?: readonly string[]
): { readonly state: ConnectionFoldersState; readonly changed: boolean; readonly limitReached?: AssignFolderLimitReason } {
  if (!memberKey || !isSafeRecordKey(memberKey) || memberKey.length > connectionFolderLimits.maxMemberKeyChars || hiddenChars.test(memberKey)) {
    return { state, changed: false }
  }
  const folders = state.folders.map(folder => ({ ...folder }))
  const validIds = new Set(folders.map(item => item.id))
  if (folderId !== undefined && !validIds.has(folderId)) return { state, changed: false }
  const currentFolder = Object.hasOwn(state.assignments, memberKey) ? state.assignments[memberKey] : undefined
  const assignments = cloneAssignments(state.assignments, validIds)
  const itemOrder = cloneItemOrder(state.itemOrder, validIds, assignments)

  if (folderId === undefined) {
    if (currentFolder === undefined) return { state, changed: false }
    delete assignments[memberKey]
    if (Object.hasOwn(itemOrder, currentFolder)) {
      const filtered = itemOrder[currentFolder]!.filter(key => key !== memberKey)
      if (filtered.length) itemOrder[currentFolder] = filtered
      else delete itemOrder[currentFolder]
    }
    return { state: buildState(folders, assignments, itemOrder), changed: true }
  }

  if (currentFolder === undefined && Object.keys(assignments).length >= connectionFolderLimits.maxAssignments) {
    return { state, changed: false, limitReached: 'maxAssignments' }
  }

  let membersInTarget = 0
  for (const [key, assignedFolder] of Object.entries(assignments)) {
    if (assignedFolder === folderId && key !== memberKey) membersInTarget++
  }
  if (membersInTarget >= connectionFolderLimits.maxItemsPerFolder) {
    return { state, changed: false, limitReached: 'maxItemsPerFolder' }
  }

  // Remove from previous folder's order if moving across folders.
  if (currentFolder !== undefined && currentFolder !== folderId && Object.hasOwn(itemOrder, currentFolder)) {
    const filtered = itemOrder[currentFolder]!.filter(key => key !== memberKey)
    if (filtered.length) itemOrder[currentFolder] = filtered
    else delete itemOrder[currentFolder]
  }

  assignments[memberKey] = folderId
  const list = (itemOrder[folderId] ?? []).filter(key => key !== memberKey)
  if (visibleKeys !== undefined && atIndex !== undefined && Number.isFinite(atIndex)) {
    // Seed any visible siblings assigned to this folder that are not yet recorded in persisted itemOrder,
    // then map the visible drop slot into the full persisted itemOrder without displacing hidden saved-only members.
    const seen = new Set(list)
    for (const key of visibleKeys) {
      if (key === memberKey || seen.has(key) || assignments[key] !== folderId) continue
      if (list.length >= connectionFolderLimits.maxItemsPerFolder - 1) break
      seen.add(key)
      list.push(key)
    }
    if (list.length < connectionFolderLimits.maxItemsPerFolder) {
      const visibleSet = new Set(visibleKeys.filter(key => key !== memberKey))
      const visibleSlots: number[] = []
      for (let i = 0; i < list.length; i++) if (visibleSet.has(list[i])) visibleSlots.push(i)
      const slot = Math.max(0, Math.min(visibleSlots.length, Math.trunc(atIndex)))
      const insertAt = visibleSlots.length === 0
        ? list.length
        : slot < visibleSlots.length
          ? visibleSlots[slot]
          : visibleSlots[visibleSlots.length - 1] + 1
      list.splice(insertAt, 0, memberKey)
    }
  } else if (list.length < connectionFolderLimits.maxItemsPerFolder) {
    const target = atIndex !== undefined && Number.isFinite(atIndex) ? Math.max(0, Math.min(list.length, Math.trunc(atIndex))) : list.length
    list.splice(target, 0, memberKey)
  }
  itemOrder[folderId] = list

  const previousOrder = state.itemOrder?.[folderId] ?? []
  const orderChanged = previousOrder.length !== list.length || previousOrder.some((value, idx) => value !== list[idx])
  if (currentFolder === folderId && !orderChanged) return { state, changed: false }
  const nextState = buildState(folders, assignments, itemOrder)
  if (!fitsConnectionFoldersFileBytes(nextState)) return { state, changed: false, limitReached: 'maxAssignments' }
  return { state: nextState, changed: true }
}

/** Removes persisted folder assignments (and order entries) whose member key is no longer in `validKeys`. */
export function pruneConnectionFolderAssignments(
  state: ConnectionFoldersState,
  validKeys: ReadonlySet<string>
): { readonly state: ConnectionFoldersState; readonly removed: number } {
  let removed = 0
  for (const key of Object.keys(state.assignments)) {
    if (!validKeys.has(key)) removed++
  }
  if (removed === 0) return { state, removed: 0 }
  const folders = state.folders.map(folder => ({ ...folder }))
  const validIds = new Set(folders.map(item => item.id))
  const assignments: Record<string, string> = Object.create(null)
  for (const [memberKey, folderId] of Object.entries(state.assignments)) {
    if (!validKeys.has(memberKey) || !isSafeRecordKey(memberKey) || !validIds.has(folderId)) continue
    assignments[memberKey] = folderId
  }
  const itemOrder = cloneItemOrder(state.itemOrder, validIds, assignments)
  return { state: buildState(folders, assignments, itemOrder), removed }
}

export function reorderConnectionInFolder(
  state: ConnectionFoldersState,
  folderId: string,
  memberKey: string,
  toIndex: number,
  currentKeys?: readonly string[]
): { readonly state: ConnectionFoldersState; readonly moved: boolean } {
  if (!Number.isFinite(toIndex) || !isSafeRecordKey(memberKey)) return { state, moved: false }
  if (!state.folders.some(folder => folder.id === folderId)) return { state, moved: false }
  if (!Object.hasOwn(state.assignments, memberKey) || state.assignments[memberKey] !== folderId) return { state, moved: false }
  const folders = state.folders.map(folder => ({ ...folder }))
  const validIds = new Set(folders.map(item => item.id))
  const assignments = cloneAssignments(state.assignments, validIds)
  const itemOrder = cloneItemOrder(state.itemOrder, validIds, assignments)
  // Seed order from existing itemOrder + any currently displayed keys assigned to this folder.
  const base = [...(itemOrder[folderId] ?? [])]
  const seen = new Set(base)
  for (const key of currentKeys ?? Object.keys(assignments)) {
    if (seen.has(key) || assignments[key] !== folderId) continue
    if (base.length >= connectionFolderLimits.maxItemsPerFolder) break
    seen.add(key)
    base.push(key)
  }
  if (currentKeys !== undefined) {
    const visibleSet = new Set(currentKeys)
    const slots: number[] = []
    const visible: string[] = []
    for (let i = 0; i < base.length; i++) {
      if (visibleSet.has(base[i])) {
        slots.push(i)
        visible.push(base[i])
      }
    }
    const visibleFrom = visible.indexOf(memberKey)
    if (visibleFrom < 0) return { state, moved: false }
    const visibleTo = Math.max(0, Math.min(visible.length - 1, Math.trunc(toIndex)))
    if (visibleTo === visibleFrom) return { state, moved: false }
    const [item] = visible.splice(visibleFrom, 1)
    visible.splice(visibleTo, 0, item)
    for (let i = 0; i < slots.length; i++) base[slots[i]] = visible[i]
    itemOrder[folderId] = base
    return { state: buildState(folders, assignments, itemOrder), moved: true }
  }
  const from = base.indexOf(memberKey)
  if (from < 0) return { state, moved: false }
  const clamped = Math.max(0, Math.min(base.length - 1, Math.trunc(toIndex)))
  if (clamped === from) return { state, moved: false }
  const [item] = base.splice(from, 1)
  base.splice(clamped, 0, item)
  itemOrder[folderId] = base
  return { state: buildState(folders, assignments, itemOrder), moved: true }
}

/** Which half of a row a drag is over: its upper half drops before the row, its lower half after it. */
export type DropEdge = 'before' | 'after'

/**
 * The slot among `keys` with `dragged` left out that a drop lands in, for `reorderConnectionInFolder`,
 * `assignConnectionToFolder` and `reorderConnectionFolder`: before or after `target`, or last when there is no target
 * (the space below the last row). Undefined for a drop on the dragged entry itself, which moves nothing.
 */
export function connectionDropSlot<T>(keys: readonly T[], dragged: T, target?: { readonly key: T; readonly edge: DropEdge }): number | undefined {
  const others = keys.filter(key => key !== dragged)
  if (!target) return others.length
  if (target.key === dragged) return undefined
  const at = others.indexOf(target.key)
  return at < 0 ? others.length : at + (target.edge === 'after' ? 1 : 0)
}

export function folderIdOfConnection(state: ConnectionFoldersState, memberKey: string | undefined): string | undefined {
  if (!memberKey || !isSafeRecordKey(memberKey)) return undefined
  const folderId = Object.hasOwn(state.assignments, memberKey) ? state.assignments[memberKey] : undefined
  return folderId && state.folders.some(folder => folder.id === folderId) ? folderId : undefined
}

export function folderOfConnection(state: ConnectionFoldersState, memberKey: string | undefined): ConnectionFolder | undefined {
  const id = folderIdOfConnection(state, memberKey)
  return id ? state.folders.find(folder => folder.id === id) : undefined
}

export interface GroupedConnections<T> {
  readonly groups: readonly { readonly folder: ConnectionFolder; readonly items: readonly T[] }[]
  readonly ungrouped: readonly T[]
}

/**
 * Partitions `items` into user folders (preserving `state.folders` order and per-folder `itemOrder`)
 * plus ungrouped items in their original order.
 */
export function groupConnectionsByFolder<T>(
  state: ConnectionFoldersState,
  items: readonly T[],
  keyOf: (item: T) => string
): GroupedConnections<T> {
  if (!state.folders.length) return { groups: [], ungrouped: [...items] }
  const buckets = new Map<string, { item: T; key: string; index: number }[]>()
  for (const folder of state.folders) buckets.set(folder.id, [])
  const ungrouped: T[] = []
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    const key = keyOf(item)
    const folderId = folderIdOfConnection(state, key)
    if (folderId && buckets.has(folderId)) buckets.get(folderId)!.push({ item, key, index })
    else ungrouped.push(item)
  }
  const groups = state.folders.map(folder => {
    const order = state.itemOrder && Object.hasOwn(state.itemOrder, folder.id) ? state.itemOrder[folder.id]! : []
    const rank = new Map(order.map((key, at) => [key, at]))
    const entries = buckets.get(folder.id)!
    entries.sort((left, right) => {
      const a = rank.get(left.key), b = rank.get(right.key)
      if (a !== undefined && b !== undefined) return a - b || left.index - right.index
      if (a !== undefined) return -1
      if (b !== undefined) return 1
      return left.index - right.index
    })
    return { folder, items: entries.map(entry => entry.item) }
  })
  return { groups, ungrouped }
}
