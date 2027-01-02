import type { DocumentKind, LineEnding, SqlFile } from '../contracts'
import type { EditorGroupsLayout } from '../editor-groups'
import type { ConnectionWorkspace } from '../connection-targets'
import type { ProviderId } from '../providers'
import type { RestoredJob } from '../bigquery/jobs'
import { keptAgentKinds, keptAgentLimits } from '../agent/kept'
import { keptDesignerLimits } from '../designer/kept'
import { deadlockLimits } from '../deadlocks/schema'
import { planLimits } from '../plans'
import type { WorkspaceId } from '../workspace'

/** Kinds of SSIS Studio workspaces persisted by lightweight Hot Exit restore. */
export const ssisSessionKinds = ['solution', 'project', 'standalone'] as const
export type SsisSessionKind = typeof ssisSessionKinds[number]

/** Persistable SSIS Studio document tab kinds (ephemeral views such as `semanticDiff` are omitted). */
export const ssisSessionDocumentKinds = ['overview', 'package', 'script', 'projectParams', 'envMatrix', 'connections'] as const
export type SsisSessionDocumentKind = typeof ssisSessionDocumentKinds[number]

/** Normalizes separators in an SSIS relative path before strict validation. */
export function normalizeSsisRelativePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
}

/** Strict relative-path validator for `session.json` v5 SSIS entries (no leading slash, drive, `:`, `..`, `.`, empty segment, `\0`, or control chars). */
export function isValidSsisRelativePath(value: string): boolean {
  if (!value || value.length > sessionLimits.ssisRelativePathChars) return false
  if (value.startsWith('/') || value.startsWith('\\')) return false
  if (value.includes(':') || /[\u0000-\u001f\u007f]/.test(value)) return false
  const segments = value.split(/[/\\]/)
  if (segments.length === 0) return false
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return false
  }
  return true
}

/** Custom document kinds kept by hot exit and AutoRecover (SQL Server Agent documents and Table Designer drafts). */
export const keptCustomKinds = [...keptAgentKinds, 'tableDesigner'] as const
export type KeptCustomKind = typeof keptCustomKinds[number]
export const isKeptCustomKind = (kind: string | undefined): kind is KeptCustomKind => !!kind && (keptCustomKinds as readonly string[]).includes(kind)
export const keptCustomMaxChars = (kind: KeptCustomKind): number => kind === 'tableDesigner' ? keptDesignerLimits.stateChars : keptAgentLimits.stateChars

/** What a kept tab is: a text document's kind, or a kept custom document whose `text` is its bounded JSON state. */
export type KeptDocumentKind = DocumentKind | KeptCustomKind

/**
 * Hot exit (Tools › Options › Environment › Documents › Restore open queries on startup), as VS Code has it: a normal
 * close keeps the open text tabs in `<userData>/WorkbenchProfile-v2/WorkbenchSession/session.json`, readable only by the user, instead of asking to
 * save them, and the next start reopens them. Only text and nonsecret connection targets: never results or live handles.
 */
/** Maximum character length of a script accepted by `query.execute` / `query.executeMulti`. */
export const maxScriptCharacters = 1_000_000
/** Maximum character length each text document kind can keep in files, AutoRecover and hot exit. */
export const documentMaxChars: Readonly<Record<DocumentKind, number>> = {
  sql: 5_000_000,
  xml: 4_194_304,
  json: 4_194_304,
  sqlplan: planLimits.characters,
  xdl: deadlockLimits.xmlChars
}

export const sessionLimits = {
  /** Tabs kept at once; tabs past it are asked about as without hot exit. */
  documents: 64,
  /** The session file's bytes. The page budgets its tabs to fit, with `slackBytes` to spare for main's own fields. */
  totalBytes: 64 * 1024 * 1024,
  slackBytes: 512 * 1024,
  nameChars: 512,
  pathChars: 4096,
  serverChars: 256,
  databaseChars: 128,
  /** A BigQuery tab's dataset (its `database`): BigQuery's 1,024 characters, on BigQuery tabs only. */
  datasetChars: 1024,
  /** Targets kept on a multi-server or cross-engine query tab. */
  multiTargets: 32,
  /** Maximum open SSIS Studio solutions/projects/standalone files persisted in `session.json` v5. */
  ssisWorkspaces: 12,
  /** Maximum open SSIS Studio document tabs persisted in `session.json` v5. */
  ssisDocuments: 64,
  /** Maximum length of a project- or workspace-relative path stored for an SSIS Studio document tab. */
  ssisRelativePathChars: 512
} as const

/** A tab name the user chose (Rename Tab): trimmed, at most this many characters. */
export const tabNameChars = 128
/** The name a rename keeps: trimmed, line breaks and other control characters dropped, at most `tabNameChars`. */
export function cleanTabName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, tabNameChars).trim()
}

/** One target of a multi-server or cross-engine query tab kept for Hot Exit (never `connectionId` or `jobKey`). */
export interface MultiTargetSessionEntry {
  readonly targetId?: string
  readonly database: string
  readonly enabled: boolean
  readonly provider: ProviderId
  readonly attachWanted?: boolean
  readonly lastServer?: string
}

/** One-based model coordinates only. Never persist a selection, editor contributions or visible text here. */
export interface QueryPosition {
  readonly line: number
  readonly column: number
  readonly firstLine: number
}
export interface QueryPositions {
  readonly position?: QueryPosition
  /** The GoogleSQL pane of a split Cross-Engine query. */
  readonly secondaryPosition?: QueryPosition
}

/**
 * One tab as the page asks main to keep it. `name` is what the tab shows; `baseName` is the name it would show without
 * the user's rename (absent when not renamed). `text` is absent only for a clean tab with a file, which reopens from its
 * file; main adds the path from its own registration of `fileId`. `server` and `database` are where the query was
 * connected, as a legacy display hint. `targetId` is the exact durable association; `attachWanted` remembers whether
 * reconnecting that target should attach the query. Every associated query keeps its own database. `provider` is the
 * tab's engine (absent: SQL Server, as in every 0.9.0 record); a BigQuery tab's `database` is its dataset, and `jobKey` the
 * key its jobs are recorded under (docs/bigquery.md, Re-attaching to jobs), so the restored tab re-attaches to them. A SQL Server Agent
 * document (AG-6g) keeps its state as `text`, with its connection target, and never a file, provider or job key.
 */
export interface SessionDocumentWrite extends QueryPositions {
  /** Stable identity for this tab's AutoRecover copy, even if the timer hasn't fired yet. */
  readonly recoveryId?: string
  readonly name: string
  readonly baseName?: string
  readonly kind: KeptDocumentKind
  readonly eol: LineEnding
  readonly dirty: boolean
  readonly pinned?: boolean
  readonly fileId?: string
  readonly server?: string
  readonly database?: string
  readonly targetId?: string
  readonly attachWanted?: boolean
  readonly provider?: ProviderId
  readonly jobKey?: string
  readonly text?: string
  readonly multiMode?: 'same' | 'cross'
  readonly multiTargets?: readonly MultiTargetSessionEntry[]
  readonly crossView?: 'split' | 'file'
}
/** Compare the saved file's destination to the old checkpoint. Never install a new association from this data. */
export type SessionQueryBinding = Pick<SessionDocumentWrite, 'provider' | 'targetId' | 'attachWanted' | 'database' | 'jobKey' | 'multiMode' | 'multiTargets'>
/**
 * Opaque renderer → Main reference for an open SSIS Studio document tab.
 * Main resolves every UUID handle and `scriptSessionId` synchronously into validated relative paths;
 * the renderer never supplies filesystem paths.
 */
export interface SsisSessionDocumentWrite {
  readonly solutionId: string
  readonly kind: SsisSessionDocumentKind
  readonly projectId?: string
  readonly packageId?: string
  readonly scriptSessionId?: string
  readonly pinned?: boolean
}

/**
 * The tabs in group order (each group's tabs in strip order), the active one's index (-1 when none of them is active),
 * and the editor groups they are in, by index; without `groups`, one group holds them all.
 */
export interface SessionWrite {
  readonly documents: readonly SessionDocumentWrite[]
  readonly activeIndex: number
  readonly groups?: EditorGroupsLayout
  readonly workspace?: ConnectionWorkspace
  readonly activeWorkspace?: WorkspaceId
  /** Opaque renderer-selected active SSIS solution UUID resolved synchronously against Main's open sessions. */
  readonly ssisActiveSolutionId?: string
  readonly ssisDocuments?: readonly SsisSessionDocumentWrite[]
  readonly ssisActiveIndex?: number
  readonly ssisGroups?: EditorGroupsLayout
  /** Fail-closed flag set ONLY when Hot Exit is ON; absent/false restricts Main to solutions referenced by pinned `ssisDocuments`. */
  readonly keepAllSsisWorkspaces?: boolean
}

/** A one-use Reload Window snapshot and each eligible tab's AutoRecover id, in the same order as the tabs. */
export interface ReloadPins { readonly session: SessionWrite; readonly recoveryIds: readonly (string | null)[] }

/** A kept tab reopened: its text (read again from its file when it was clean), and its file when that still opens. */
export interface RestoredDocument extends QueryPositions {
  readonly name: string
  readonly baseName?: string
  readonly kind: KeptDocumentKind
  readonly eol: LineEnding
  readonly dirty: boolean
  readonly pinned?: boolean
  readonly recoveryId?: string
  /** A pending copy must remain untouched until the user decides. */
  readonly recoveryState?: 'new' | 'current' | 'pending'
  readonly text: string
  readonly file?: SqlFile
  readonly server?: string
  readonly database?: string
  readonly targetId?: string
  readonly attachWanted?: boolean
  /** The tab's engine as kept (absent: SQL Server); a query reopens in its language without its connection. */
  readonly provider?: ProviderId
  /** A BigQuery tab's job key, and the jobs main still has records of under it, to re-attach to once it connects. */
  readonly jobKey?: string
  readonly jobs?: readonly RestoredJob[]
  readonly multiMode?: 'same' | 'cross'
  readonly multiTargets?: readonly MultiTargetSessionEntry[]
  readonly crossView?: 'split' | 'file'
}
/** Opaque validated SSIS workspace entry handed from Main to Renderer on Hot Exit restore (never a filesystem path). */
export interface RestoredSsisWorkspace {
  readonly token: string
  readonly name: string
  readonly kind: SsisSessionKind
}

/** Restorable SSIS document tab handed from Main to Renderer after `resolveContainedPath` validation. */
export interface RestoredSsisDocument {
  readonly workspaceIndex: number
  readonly kind: SsisSessionDocumentKind
  readonly projectRelativePath?: string
  readonly relativePath?: string
  /** Only a lookup hint. Inspect the reopened package and check that the target still owns this source. */
  readonly scriptTarget?: { readonly packageRelativePath: string; readonly targetId: string }
  readonly pinned?: boolean
}

/** What the next start reopens; `problems` are fixed sentences about tabs that could not reopen (their file is gone). */
export interface RestoredSession {
  readonly documents: readonly RestoredDocument[]
  readonly activeIndex: number
  /** The editor groups as they were, by the restored documents' places. */
  readonly groups?: EditorGroupsLayout
  readonly workspace?: ConnectionWorkspace
  readonly activeWorkspace?: WorkspaceId
  /** Opaque one-time handle minted by Main after safely validating the first previously open SSIS solution/project/package. */
  readonly ssisRestoreToken?: string
  /** Safe display basename (never a filesystem path) for the first SSIS workspace being restored, if any. */
  readonly ssisRestoreName?: string
  /** Ordered validated SSIS workspaces to restore (one-time opaque tokens, never filesystem paths). */
  readonly ssisWorkspaces?: readonly RestoredSsisWorkspace[]
  readonly ssisActiveWorkspaceIndex?: number
  /** Validated SSIS document tabs referencing `ssisWorkspaces` by index. */
  readonly ssisDocuments?: readonly RestoredSsisDocument[]
  readonly ssisActiveIndex?: number
  /** Remapped SSIS editor groups layout by `ssisDocuments` index. */
  readonly ssisGroups?: EditorGroupsLayout
  /** Concise item labels for SSIS workspaces or tabs Main could not reopen, combined with renderer skips into one notice. */
  readonly ssisProblems?: readonly string[]
  readonly problems: readonly string[]
  /** The checkpoint is released once this page has reopened its tabs. */
  readonly restoreGeneration?: number
}
