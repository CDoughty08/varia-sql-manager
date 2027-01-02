import { z } from 'zod'
import type { LineEnding, SqlFile } from '../contracts'
import type { ProviderId } from '../providers'
import type { RestoredJob } from '../bigquery/jobs'
import {
  connectionDetailsSchema, expectedConnectionPrincipalSchema, isBigQueryTarget,
  principalFits, sqlServerTargetOptionsSchema, type PersistedConnectionTarget
} from '../connection-targets'
import type { KeptDocumentKind } from './session'

/**
 * AutoRecover (Tools › Options › Environment › AutoRecover). Main keeps one record a query in `<userData>/WorkbenchProfile-v2/WorkbenchAutoRecover/`,
 * readable only by the user; the renderer names records by uuid and never sees a path it did not already show.
 */
export const recoveryLimits = {
  /** Records kept at once, and their bytes on disk in all. */
  records: 64,
  totalBytes: 256 * 1024 * 1024,
  /** One record, read or written: a 5,000,000-character query is at most 30 MB as JSON. */
  recordBytes: 32 * 1024 * 1024,
  nameChars: 512,
  pathChars: 4096,
  serverChars: 256,
  databaseChars: 128,
  /** A BigQuery query's dataset (its `database`), on BigQuery records only. */
  datasetChars: 1024,
  /** Ids in one discard. */
  discardIds: 256,
  /** Target hints kept on a multi-server or cross-engine query copy. */
  multiTargets: 32
} as const
/** Why a write was refused at the caps; a fixed sentence, as the banner shows it. */
export const recoveryCapMessage = 'AutoRecover keeps at most 64 documents (256 MB).'

/** One target hint of a multi-server or cross-engine query kept by AutoRecover (never `targetId`, `attachWanted`, `connectionId` or `jobKey`). */
export interface MultiTargetRecoveryEntry {
  readonly database: string
  readonly enabled: boolean
  readonly provider: ProviderId
  readonly lastServer?: string
}

/**
 * Non-secret SQL Server target registration kept alongside `targetId` on AutoRecover copies of SQL Server Agent
 * documents and Table Designer drafts, so crash recovery can still identify the server and account when the server was
 * added since the last clean quit. Never carries passwords, credential references, tokens or connection strings.
 */
export const recoveryTargetSchema = z.object({
  options: sqlServerTargetOptionsSchema,
  details: connectionDetailsSchema.optional(),
  profileId: z.uuid().optional(),
  expectedPrincipal: expectedConnectionPrincipalSchema.optional()
}).strict()
  .refine(value => !value.expectedPrincipal || principalFits(value.expectedPrincipal, value.options), 'The expected account must use the target authentication mode.')
  .readonly()
export type RecoveryTarget = z.infer<typeof recoveryTargetSchema>

/** Extracts strictly non-secret SQL Server target registration metadata from a workspace target, or undefined for BigQuery. */
export function recoveryTargetOf(target: Pick<PersistedConnectionTarget, 'options' | 'details' | 'profileId' | 'expectedPrincipal'> | undefined): RecoveryTarget | undefined {
  if (!target || isBigQueryTarget(target.options)) return undefined
  return recoveryTargetSchema.parse({
    options: target.options,
    details: target.details,
    ...target.profileId ? { profileId: target.profileId } : {},
    ...target.expectedPrincipal ? { expectedPrincipal: target.expectedPrincipal } : {}
  })
}

/** What the renderer asks main to keep for one query: main adds the file's path from its own registration. `provider` is
 *  the query's engine (absent: SQL Server); a BigQuery query's `database` is its dataset. A SQL Server Agent document (AG-6g)
 *  keeps its state as `text` (shared/agent/kept.ts), never a file, provider or job key. */
export interface RecoveryWrite {
  readonly id: string
  readonly name: string
  readonly kind: KeptDocumentKind
  readonly fileId?: string
  readonly eol: LineEnding
  readonly server?: string
  readonly database?: string
  readonly provider?: ProviderId
  /** A BigQuery query's job key, so a recovered copy re-attaches to its jobs. */
  readonly jobKey?: string
  /** An existing association, never a live handle. A query can only compare it with its restored tab's target. */
  readonly targetId?: string
  /** Non-secret SQL Server target registration for `targetId` (kept custom documents only; never passwords or tokens). */
  readonly target?: RecoveryTarget
  readonly text: string
  readonly multiMode?: 'same' | 'cross'
  readonly multiTargets?: readonly MultiTargetRecoveryEntry[]
  readonly crossView?: 'split' | 'file'
}
/** A kept query as the Recover dialog lists it: no text. `savedAt` is an ISO time; `path` is the file it was saved to. */
export interface RecoveryEntry {
  readonly id: string
  readonly name: string
  readonly kind: KeptDocumentKind
  readonly path?: string
  readonly savedAt: string
  readonly characters: number
  readonly server?: string
  readonly database?: string
}
/** A kept query taken to open again; `file` is its original file, registered again when it still exists. */
export interface RecoveredDocument {
  readonly text: string
  readonly name: string
  readonly kind: KeptDocumentKind
  readonly eol: LineEnding
  readonly file?: SqlFile
  /** Last destination shown in Recover. These hints alone cannot attach a connection. */
  readonly server?: string
  readonly database?: string
  /** The query's engine as kept (absent: SQL Server). */
  readonly provider?: ProviderId
  /** Its job key, and the jobs main still has records of under it (docs/bigquery.md, Re-attaching to jobs). */
  readonly jobKey?: string
  readonly jobs?: readonly RestoredJob[]
  /** A kept document's connection target, as kept. */
  readonly targetId?: string
  /** Non-secret SQL Server target registration for `targetId`, when kept. */
  readonly target?: RecoveryTarget
  readonly multiMode?: 'same' | 'cross'
  readonly multiTargets?: readonly MultiTargetRecoveryEntry[]
  readonly crossView?: 'split' | 'file'
}

/** The crash, hang and reload prompts' details: AutoRecover's wording once it has kept this page's queries. */
export interface LossDetails { readonly stopped: string; readonly unresponsive: string; readonly reload: string }
/** BigQuery's case (docs/bigquery.md, Re-attaching to jobs): jobs carry on and re-attach; an idle session's transaction
 *  is rolled back (bigquery.endIdleSessions aborts it); a session holding a job keeps its transaction until it ends. */
export const bigQueryLoss = 'Running BigQuery jobs carry on in BigQuery and are re-attached in kept tabs; a BigQuery session running a job keeps its transaction open until the session ends.'
export function lossDetails(autoRecover: { readonly enabled: boolean; readonly minutes: number; readonly saved: boolean }, restores?: 'pins' | 'session', bigQuery = false): LossDetails {
  const keepsPins = restores === 'pins'
  const pinned = keepsPins ? 'Pinned tabs reopen with their text. ' : ''
  const stoppedConnections = 'Connections were closed and uncommitted transactions were rolled back.' + (bigQuery ? ' ' + bigQueryLoss : '')
  const retrySession = restores === 'session' ? `Reload retries opening the saved tabs. ${stoppedConnections}` : undefined
  const connections = 'Connections are closed and uncommitted transactions are rolled back.' + (bigQuery ? ' ' + bigQueryLoss : '')
  const reloadSession = restores === 'session' ? `Kept queries reopen; tabs outside the session limits may be lost. ${connections}` : undefined
  if (!autoRecover.enabled || !autoRecover.saved) {
    return {
      stopped: retrySession ?? `${pinned}${keepsPins ? 'Unsaved changes in unpinned queries may have been lost.' : 'Unsaved queries were lost.'} ${stoppedConnections}`,
      unresponsive: 'The workbench is not responding. Unsaved queries will be lost.',
      reload: reloadSession ?? `${pinned}${keepsPins ? 'Unsaved changes in unpinned queries will be lost.' : 'Unsaved queries will be lost.'} ${connections}`
    }
  }
  const minutes = autoRecover.minutes === 1 ? 'minute' : `${autoRecover.minutes} minutes`
  return {
    stopped: retrySession ?? `${pinned}Queries saved by AutoRecover can be recovered after reloading; changes from the last ${minutes} may be lost. ${stoppedConnections}`,
    unresponsive: 'The workbench is not responding. Changes since the last AutoRecover save will be lost; the rest is offered when Varia SQL Manager starts again.',
    reload: reloadSession ?? `${pinned}${keepsPins ? 'Changes in unpinned queries since the last AutoRecover save will be lost.' : 'Changes since the last AutoRecover save will be lost.'} ${connections}`
  }
}
