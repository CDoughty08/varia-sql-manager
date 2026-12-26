// Maintenance "Suspend & Restore" Snapshots for SQL Server Agent jobs (QOL-19, docs/sql-server-agent.md).
// Persists ONLY non-secret job-enable state per durable server identity in `<userData>/agent-suspend-snapshots.json`.
// Connection credentials, server passwords, usernames, tokens and connection strings are NEVER stored here; `.strict()`
// schemas reject unknown properties on every read and write.
import { z } from 'zod'
import { boundedRecord } from '../zod-bounds.ts'
import { agentLimits } from './catalog.ts'

export const suspendSnapshotLimits = {
  /** Maximum active snapshots retained on disk; new suspends past this cap are refused rather than evicting active records. */
  maxSnapshots: 20,
  /** Maximum JSON file size on disk (512 KiB). */
  fileBytes: 512 * 1024,
  /** Maximum length of the user-facing snapshot label. */
  labelChars: 120,
  /** Maximum length of the durable server target identifier. */
  serverTargetIdChars: 128,
  /** Maximum length of the optional display server label stored for offline/global listing. */
  serverLabelChars: 128,
  /** Maximum job IDs in either list of a single snapshot (bounded by the bulk disable cap). */
  maxJobsPerList: agentLimits.startJobs,
  /** Maximum characters per optional job display name. */
  jobNameChars: agentLimits.nameChars
} as const

export const suspendSnapshotErrors = {
  capReached: `Cannot save maintenance suspend snapshot: maximum of ${suspendSnapshotLimits.maxSnapshots} active snapshots reached. Restore or dismiss an existing snapshot first.`,
  tooLarge: `Agent suspend snapshots exceed their size limit of ${suspendSnapshotLimits.fileBytes / 1024} KiB. Restore or dismiss an existing snapshot first.`
} as const

// Reject control, formatting and line/paragraph separator characters in persisted labels and identifiers.
// Keep `hiddenChars` non-global for `.test()` and use `hiddenCharsGlobal` for `.replace()`.
const hiddenChars = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
const hiddenCharsGlobal = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu
const utf8Encoder = new TextEncoder()

const safeString = (max: number, name: string) => z.string().trim().min(1, `${name} is required.`).max(max, `${name} must be at most ${max} characters.`)
  .refine(value => !hiddenChars.test(value), `${name} cannot contain control or formatting characters.`)

const normalizedGuid = z.guid().transform(id => id.toLowerCase())
const uniqueGuidList = z.array(normalizedGuid).max(suspendSnapshotLimits.maxJobsPerList)
  .refine(ids => new Set(ids).size === ids.length, 'Job IDs in a snapshot list must be unique.')

const jobNamesSchema = boundedRecord(z.record(
  z.guid(),
  z.string().trim().min(1).max(suspendSnapshotLimits.jobNameChars).refine(value => !hiddenChars.test(value), 'Job name cannot contain control characters.')
), suspendSnapshotLimits.maxJobsPerList * 2, 'Too many job names in snapshot.')
  .transform(record => Object.fromEntries(Object.entries(record).map(([id, name]) => [id.toLowerCase(), name])))

export const suspendSnapshotSchema = z.object({
  id: z.uuid(),
  serverTargetId: safeString(suspendSnapshotLimits.serverTargetIdChars, 'Server target ID'),
  serverLabel: safeString(suspendSnapshotLimits.serverLabelChars, 'Server label').optional(),
  createdAt: z.iso.datetime({ offset: true }),
  label: safeString(suspendSnapshotLimits.labelChars, 'Snapshot label'),
  originallyEnabledJobIds: uniqueGuidList,
  alreadyDisabledJobIds: uniqueGuidList,
  jobNames: jobNamesSchema.optional()
}).strict().superRefine((snapshot, context) => {
  if (snapshot.originallyEnabledJobIds.length === 0) {
    context.addIssue({ code: 'custom', path: ['originallyEnabledJobIds'], message: 'A suspend snapshot must record at least one originally enabled job.' })
  }
  const enabledSet = new Set(snapshot.originallyEnabledJobIds)
  for (const id of snapshot.alreadyDisabledJobIds) {
    if (enabledSet.has(id)) {
      context.addIssue({ code: 'custom', path: ['alreadyDisabledJobIds'], message: 'A job ID cannot appear in both originallyEnabledJobIds and alreadyDisabledJobIds.' })
      break
    }
  }
})

export type SuspendSnapshot = z.infer<typeof suspendSnapshotSchema>

export const suspendSnapshotFileSchema = z.object({
  version: z.literal(1),
  snapshots: z.array(suspendSnapshotSchema).max(suspendSnapshotLimits.maxSnapshots)
    .refine(list => new Set(list.map(item => item.id)).size === list.length, 'Snapshot IDs must be unique.')
}).strict()

export type SuspendSnapshotFile = z.infer<typeof suspendSnapshotFileSchema>

export interface SuspendSnapshotLoad {
  readonly snapshots: readonly SuspendSnapshot[]
  readonly warning?: string
}

export interface SuspendSnapshotSaveResult {
  readonly snapshot: SuspendSnapshot
  readonly snapshots: readonly SuspendSnapshot[]
  readonly pruned: number
}

/** Minimal job record used by Suspend planning and Restore diffing. */
export interface SuspendCandidateJob {
  readonly id: string
  readonly name: string
  readonly enabled: boolean
}

export interface SuspendPlan {
  /** Jobs currently enabled that will be disabled and recorded in `originallyEnabledJobIds`. */
  readonly originallyEnabled: readonly SuspendCandidateJob[]
  /** Jobs already disabled that are NOT touched during suspend and NEVER enabled on restore. */
  readonly alreadyDisabled: readonly SuspendCandidateJob[]
}

/** Strips all hidden/control/bidi characters and trims a snapshot label, returning empty string if nothing remains. */
export function cleanSuspendLabel(raw: string): string {
  return raw.replace(hiddenCharsGlobal, '').trim().slice(0, suspendSnapshotLimits.labelChars).trim()
}

/** Sanitizes a snapshot label for persistence, falling back to `'Maintenance suspend'` when blank. */
export function sanitizeSuspendLabel(raw: string): string {
  return cleanSuspendLabel(raw) || 'Maintenance suspend'
}

/** Validates a user-entered snapshot label up front before any disable runs. */
export function validateSuspendLabel(raw: string): { readonly ok: true; readonly label: string } | { readonly ok: false; readonly error: string } {
  const cleaned = cleanSuspendLabel(raw)
  if (!cleaned) return { ok: false, error: 'Snapshot label is required.' }
  return { ok: true, label: cleaned }
}

/**
 * Splits a selected set of jobs into `originallyEnabled` (the only jobs to disable) and `alreadyDisabled`
 * (recorded so Restore never accidentally enables them). Deduplicates by lowercase job ID preserving order.
 */
export function planSuspendJobs(jobs: readonly SuspendCandidateJob[]): SuspendPlan {
  const seen = new Set<string>()
  const originallyEnabled: SuspendCandidateJob[] = []
  const alreadyDisabled: SuspendCandidateJob[] = []
  for (const job of jobs) {
    const id = job.id.trim().toLowerCase()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const entry: SuspendCandidateJob = { id, name: job.name, enabled: job.enabled === true }
    if (entry.enabled) originallyEnabled.push(entry)
    else alreadyDisabled.push(entry)
  }
  return { originallyEnabled, alreadyDisabled }
}

/** Builds a validated, non-secret `SuspendSnapshot` record from the jobs planned/actually disabled and those already disabled. */
export function buildSuspendSnapshot(input: {
  readonly id: string
  readonly serverTargetId: string
  readonly serverLabel?: string
  readonly createdAt: string
  readonly label: string
  readonly disabledJobs: readonly Pick<SuspendCandidateJob, 'id' | 'name'>[]
  readonly alreadyDisabledJobs: readonly Pick<SuspendCandidateJob, 'id' | 'name'>[]
}): SuspendSnapshot {
  const names: Record<string, string> = {}
  const originallyEnabledJobIds: string[] = []
  const seen = new Set<string>()
  for (const job of input.disabledJobs) {
    if (originallyEnabledJobIds.length >= suspendSnapshotLimits.maxJobsPerList) break
    const id = job.id.trim().toLowerCase()
    if (!id || seen.has(id)) continue
    seen.add(id)
    originallyEnabledJobIds.push(id)
    const cleanName = job.name.replace(hiddenCharsGlobal, '').trim().slice(0, suspendSnapshotLimits.jobNameChars).trim()
    if (cleanName && !hiddenChars.test(cleanName)) names[id] = cleanName
  }
  const alreadyDisabledJobIds: string[] = []
  for (const job of input.alreadyDisabledJobs) {
    if (alreadyDisabledJobIds.length >= suspendSnapshotLimits.maxJobsPerList) break
    const id = job.id.trim().toLowerCase()
    if (!id || seen.has(id)) continue
    seen.add(id)
    alreadyDisabledJobIds.push(id)
    const cleanName = job.name.replace(hiddenCharsGlobal, '').trim().slice(0, suspendSnapshotLimits.jobNameChars).trim()
    if (cleanName && !hiddenChars.test(cleanName)) names[id] = cleanName
  }
  const cleanTargetId = input.serverTargetId.replace(hiddenCharsGlobal, '').trim().slice(0, suspendSnapshotLimits.serverTargetIdChars).trim() || 'sqlserver:unknown'
  const cleanServerLabel = input.serverLabel?.replace(hiddenCharsGlobal, '').trim().slice(0, suspendSnapshotLimits.serverLabelChars).trim()
  const trimmedLabel = sanitizeSuspendLabel(input.label)
  return suspendSnapshotSchema.parse({
    id: input.id,
    serverTargetId: cleanTargetId,
    ...(cleanServerLabel ? { serverLabel: cleanServerLabel } : {}),
    createdAt: input.createdAt,
    label: trimmedLabel,
    originallyEnabledJobIds,
    alreadyDisabledJobIds,
    ...(Object.keys(names).length > 0 ? { jobNames: names } : {})
  })
}

export interface RestoreJobEntry {
  readonly id: string
  readonly name: string
  /** True when the job is no longer listed on the server. */
  readonly deleted?: boolean
}

export interface SuspendRestoreDiff {
  /** Still-disabled jobs from `originallyEnabledJobIds` — the ONLY jobs Restore will enable. */
  readonly toRestore: readonly RestoreJobEntry[]
  /** Jobs from `originallyEnabledJobIds` that are already enabled on the live server. */
  readonly alreadyEnabled: readonly RestoreJobEntry[]
  /** Jobs from `originallyEnabledJobIds` that no longer exist on the live server. */
  readonly deleted: readonly RestoreJobEntry[]
  /** Jobs from `alreadyDisabledJobIds` that Restore deliberately leaves untouched. */
  readonly stayingDisabled: readonly RestoreJobEntry[]
}

/**
 * Diffs a persisted `SuspendSnapshot` against the server's current live job list.
 * Guarantees that `alreadyDisabledJobIds` NEVER appear in `toRestore`, deleted jobs are reported cleanly,
 * already-re-enabled jobs are skipped, and renamed live jobs use their current server name for `actions.execute`.
 */
export function diffSuspendSnapshot(snapshot: SuspendSnapshot, liveJobs: readonly SuspendCandidateJob[]): SuspendRestoreDiff {
  const byId = new Map<string, SuspendCandidateJob>()
  for (const job of liveJobs) byId.set(job.id.toLowerCase(), job)

  const toRestore: RestoreJobEntry[] = []
  const alreadyEnabled: RestoreJobEntry[] = []
  const deleted: RestoreJobEntry[] = []
  const stayingDisabled: RestoreJobEntry[] = []

  for (const rawId of snapshot.originallyEnabledJobIds) {
    const id = rawId.toLowerCase()
    const live = byId.get(id)
    if (!live) {
      deleted.push({ id, name: snapshot.jobNames?.[id] ?? id, deleted: true })
    } else if (live.enabled) {
      alreadyEnabled.push({ id, name: live.name })
    } else {
      toRestore.push({ id, name: live.name })
    }
  }

  for (const rawId of snapshot.alreadyDisabledJobIds) {
    const id = rawId.toLowerCase()
    const live = byId.get(id)
    stayingDisabled.push({
      id,
      name: live?.name ?? snapshot.jobNames?.[id] ?? id,
      ...(live ? {} : { deleted: true })
    })
  }

  return { toRestore, alreadyEnabled, deleted, stayingDisabled }
}

/**
 * Computes the remaining snapshot after a partial Restore run: removes every job that was restored, already enabled,
 * or deleted, returning `undefined` when nothing remains to restore (snapshot can be removed).
 */
export function remainingSnapshotAfterRestore(snapshot: SuspendSnapshot, restoredOrSettledIds: ReadonlySet<string>): SuspendSnapshot | undefined {
  const remaining = snapshot.originallyEnabledJobIds.filter(id => !restoredOrSettledIds.has(id.toLowerCase()))
  if (remaining.length === 0) return undefined
  return suspendSnapshotSchema.parse({
    ...snapshot,
    originallyEnabledJobIds: remaining
  })
}

/** Serializes the snapshot file in compact JSON and returns its exact UTF-8 byte length. */
export function serializeSuspendSnapshotFile(snapshots: readonly SuspendSnapshot[]): { readonly json: string; readonly bytes: number } {
  const file: SuspendSnapshotFile = { version: 1, snapshots: [...snapshots] }
  const json = JSON.stringify(file)
  return { json, bytes: utf8Encoder.encode(json).byteLength }
}

/** Sorts snapshots newest first (by `createdAt` descending, then `id` tie-breaker). */
export function sortSnapshots(snapshots: readonly SuspendSnapshot[]): SuspendSnapshot[] {
  return [...snapshots].sort((a, b) => {
    const cmp = b.createdAt.localeCompare(a.createdAt)
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id)
  })
}

/** Sorts snapshots newest first and bounds to `maxSnapshots` (used when sanitizing loaded files). */
export function boundSnapshots(snapshots: readonly SuspendSnapshot[]): { readonly kept: readonly SuspendSnapshot[]; readonly pruned: number } {
  const sorted = sortSnapshots(snapshots)
  const kept = sorted.slice(0, suspendSnapshotLimits.maxSnapshots)
  return { kept, pruned: Math.max(0, sorted.length - kept.length) }
}

export type UpsertSnapshotResult =
  | { readonly ok: true; readonly snapshots: readonly SuspendSnapshot[]; readonly json: string; readonly bytes: number; readonly pruned: 0 }
  | { readonly ok: false; readonly reason: 'capReached' | 'tooLarge'; readonly error: string }

/**
 * Upserts a validated snapshot by `id`, sorts newest-first, and enforces BOTH the 20-snapshot cap (never evicting an
 * active snapshot with unrestored jobs) and the 512 KiB compact-JSON byte cap.
 */
export function upsertSnapshot(existing: readonly SuspendSnapshot[], incoming: SuspendSnapshot): UpsertSnapshotResult {
  const hasExisting = existing.some(item => item.id === incoming.id)
  if (!hasExisting && existing.length >= suspendSnapshotLimits.maxSnapshots) {
    return { ok: false, reason: 'capReached', error: suspendSnapshotErrors.capReached }
  }
  const without = hasExisting ? existing.filter(item => item.id !== incoming.id) : existing
  const next = sortSnapshots([incoming, ...without])
  const { json, bytes } = serializeSuspendSnapshotFile(next)
  if (bytes > suspendSnapshotLimits.fileBytes) {
    return { ok: false, reason: 'tooLarge', error: suspendSnapshotErrors.tooLarge }
  }
  return { ok: true, snapshots: next, json, bytes, pruned: 0 }
}

/** Normalizes a SQL Server connection address for durable identity matching across reconnects and saved entries. */
export function normalizeServerIdentity(server: string): string {
  let normalized = server.replace(hiddenCharsGlobal, '').trim().toLowerCase()
  if (normalized.startsWith('tcp:')) normalized = normalized.slice(4).trim()
  normalized = normalized.replace(/,\s*1433$/, '').trim()
  return normalized
}

/**
 * Durable server identity for Maintenance Suspend snapshots.
 * Keys on the normalized SQL Server address (so snapshots survive Remove from Explorer + `pruneUnreferenced`
 * and match across multiple saved entries for the same server), falling back to `targetId` only when server is blank.
 */
export function durableServerTargetId(connection: { readonly serverName?: string; readonly server: string; readonly targetId?: string }): string {
  const server = normalizeServerIdentity(connection.serverName || connection.server)
  if (server) return `sqlserver:${server}`.slice(0, suspendSnapshotLimits.serverTargetIdChars).trim()
  const targetId = connection.targetId?.replace(hiddenCharsGlobal, '').trim()
  if (targetId && targetId.length <= suspendSnapshotLimits.serverTargetIdChars && !hiddenChars.test(targetId)) return targetId
  return 'sqlserver:unknown'
}

export interface ServerSnapshotMatch {
  readonly serverTargetId?: string
  readonly server?: string
  readonly serverName?: string
  readonly targetId?: string
}

/** Returns true when `snapshot` belongs to the given server (matching durable normalized identity or legacy `targetId`). */
export function snapshotMatchesServer(snapshot: SuspendSnapshot, identity: string | ServerSnapshotMatch | undefined): boolean {
  if (!identity) return false
  if (typeof identity === 'string') return snapshot.serverTargetId === identity
  const durable = (identity.serverName || identity.server)
    ? durableServerTargetId({ serverName: identity.serverName, server: identity.server ?? '', targetId: identity.targetId })
    : identity.serverTargetId
  if (durable && snapshot.serverTargetId === durable) return true
  if (identity.serverTargetId && snapshot.serverTargetId === identity.serverTargetId) return true
  if (identity.targetId && snapshot.serverTargetId === identity.targetId) return true
  return false
}

/** Formats a human-readable display name for a snapshot's server when no live connection is attached. */
export function snapshotServerDisplay(snapshot: SuspendSnapshot): string {
  if (snapshot.serverLabel) return snapshot.serverLabel
  if (snapshot.serverTargetId.startsWith('sqlserver:')) return snapshot.serverTargetId.slice('sqlserver:'.length)
  return snapshot.serverTargetId
}

/** Formats a concise human summary of a Restore diff's four counts. */
export function formatRestoreDiffSummary(diff: SuspendRestoreDiff): string {
  const parts: string[] = [
    `${diff.toRestore.length} to restore`
  ]
  if (diff.alreadyEnabled.length > 0) parts.push(`${diff.alreadyEnabled.length} already enabled`)
  if (diff.deleted.length > 0) parts.push(`${diff.deleted.length} deleted`)
  if (diff.stayingDisabled.length > 0) parts.push(`${diff.stayingDisabled.length} staying disabled`)
  return parts.join(' · ')
}

const two = (value: number): string => String(value).padStart(2, '0')
/** When a snapshot was taken, in this computer's time and as the job monitors write a time: yyyy-MM-dd HH:mm:ss. */
export function snapshotTimeText(iso: string): string {
  const at = new Date(iso)
  return Number.isNaN(at.getTime()) ? iso
    : `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`
}
