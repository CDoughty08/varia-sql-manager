import type { ApiResult, ReloadPins, RestoredSession, SessionDocumentWrite, SessionWrite, SqlFile, SsisSessionDocumentWrite, VariaApi } from '../../../shared/contracts'
import { documentMaxChars, isKeptCustomKind, keptCustomMaxChars, sessionLimits, type MultiTargetSessionEntry } from '../../../shared/files/session'
import { withExplorerExpansion } from '../../../shared/connection-targets'
import { keptAgentText } from '../../../shared/agent/kept'
import { keptDesignerText } from '../../../shared/designer/kept'
import type { WorkspaceId } from '../../../shared/workspace'
import { isCustomKind, type QueryDocument } from '../documents'
import type { SsisDocumentSnapshot } from '../ssis-studio/SsisDocumentService'
import type { RestoredSsisSessionPayload } from '../ssis-studio/services/session-restore'
import type { DocumentService } from './documents'
import type { FileService } from './files'
import type { EditorGroupService } from './editor-groups'
import type { ConnectionTargetService } from './connection-targets'

/** Narrow read-only view of SSIS Studio's open document tabs for opaque Hot Exit v5 capture. */
export interface KeptSsisDocumentsSource {
  getSnapshot(): SsisDocumentSnapshot
  scriptSessionIdOf?: (scriptKey: string) => string | undefined
}

/** What hot exit keeps of the open tabs, and the tabs it keeps: a tab left out is asked about as without hot exit. */
export interface KeptSession {
  readonly session: SessionWrite
  readonly kept: ReadonlySet<string>
  /** Revalidate after main writes: a background connect or changed target details must not leave an older checkpoint. */
  readonly checkpointCurrent: () => boolean
}
export function requireKeptPins(documents: readonly QueryDocument[], kept: ReadonlySet<string>): void {
  const missing = documents.find(tab => tab.pinned && !kept.has(tab.id))
  if (missing) throw new Error(`Pinned tab “${missing.name}” could not fit in the session restore limits. Unpin or close some tabs, or save large queries, and try again.`)
}
/** Cached per-tab entry shared between the first look and final write of one window close. */
export type KeptSessionCacheEntry =
  | { readonly key: string; readonly tooLarge: true }
  | { readonly key: string; readonly tooLarge?: false; readonly entry: SessionDocumentWrite; readonly size: number }
export type KeptSessionCache = Map<string, KeptSessionCacheEntry>

const unwrap = <T>(result: ApiResult<T>): T => { if (!result.ok) throw new Error(result.error); return result.value }
/** Exact UTF-8 byte length of a string (matching `TextEncoder.encode(text).length`) with zero heap allocations. */
export function utf8ByteLength(text: string): number {
  let total = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) total += 1
    else if (code < 0x800) total += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) { total += 4; i++ }
      else total += 3
    } else total += 3
  }
  return total
}
/** Exact UTF-8 byte length of `JSON.stringify(text)` without allocating a serialized copy or `Uint8Array`. */
export function jsonStringUtf8Bytes(text: string): number {
  let total = 2
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x0c || code === 0x0a || code === 0x0d || code === 0x09) total += 2
      else if (code < 0x20) total += 6
      else total += 1
    } else if (code < 0x800) total += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) { total += 4; i++ }
      else total += 6
    } else if (code >= 0xdc00 && code <= 0xdfff) total += 6
    else total += 3
  }
  return total
}
const jsonUtf8Bytes = (value: unknown) => utf8ByteLength(JSON.stringify(value))
// `meta` always has at least `name`, `kind`, `eol` and `dirty`, so adding `"text":...` adds `,"text":` (8 bytes) plus the JSON-encoded text.
const entryUtf8Bytes = (meta: SessionDocumentWrite, text: string | undefined) => jsonUtf8Bytes(meta) + (text !== undefined ? 8 + jsonStringUtf8Bytes(text) : 0)
const associations = (documents: readonly QueryDocument[]) => JSON.stringify(documents.map(document => [
  document.id, document.targetId, document.database, document.attachWanted, document.connectionId,
  document.multiMode, document.crossView,
  document.multiTargets?.map(target => [target.targetId, target.database, target.attachWanted, target.connectionId, target.enabled, target.provider])
]))

/**
 * The open text tabs as hot exit keeps them, in strip order, within its caps: 64 tabs and 64 MB as main writes them (the
 * file's path, which main adds, counted too). An untitled tab or one with unsaved changes keeps its text; a clean tab with
 * a file keeps only the file. Database Properties, monitors and other custom tabs are not kept (one with unsaved changes
 * asks as before), while dirty SQL Server Agent documents and Table Designer drafts are kept; neither is a value still
 * being appended or a tab past the caps.
 * With editor groups, the documents are in group order, and the groups they are in are kept by each one's place.
 */
export function keptSession(documents: Pick<DocumentService, 'getSnapshot' | 'getModel' | 'isFilling'> & Partial<Pick<DocumentService, 'getText' | 'keepCustom' | 'closeRefusal' | 'editRevision' | 'queryPositions'>>, server: (connectionId: string) => string | undefined,
  { budget = sessionLimits.totalBytes - sessionLimits.slackBytes, pinnedOnly = false, groups, connectionTargets, explorerExpansion, assertConnectionsReady, cache, recoveryId, activeWorkspace, ssisActiveSolutionId, ssisDocuments, ssisGroups, hasOpenSsisWorkspaces }: {
    recoveryId?: (tabId: string) => string | undefined
    budget?: number; pinnedOnly?: boolean; groups?: Pick<EditorGroupService, 'capture'>; connectionTargets?: Pick<ConnectionTargetService, 'exportWorkspace'>
    /** Object Explorer's expanded nodes per target (`ExplorerService.savedExpansion`), kept with the workspace for the next start. */
    explorerExpansion?: () => ReadonlyMap<string, readonly string[] | null>
    assertConnectionsReady?: () => void
    /** Optional per-close entry cache shared from the first look (`hotExit(false)`) to the final capture (`hotExit(true)`). */
    cache?: KeptSessionCache
    /** Active main-window workspace (`'sql' | 'ssis'`) kept for lightweight Hot Exit restore. */
    activeWorkspace?: WorkspaceId
    /** Opaque renderer-selected active SSIS solution UUID resolved synchronously by Main. */
    ssisActiveSolutionId?: string
    /** Open SSIS Studio document tabs for opaque Hot Exit v5 capture. */
    ssisDocuments?: KeptSsisDocumentsSource
    /** SSIS Studio editor groups layout for split/popout persistence. */
    ssisGroups?: Pick<EditorGroupService, 'capture'>
    /** Whether any SSIS Studio solution/project/standalone workspace is open (sets `keepAllSsisWorkspaces: true` ONLY when Hot Exit is ON). */
    hasOpenSsisWorkspaces?: boolean
  } = {}): KeptSession {
  assertConnectionsReady?.()
  const { documents: tabs, activeId } = documents.getSnapshot(), written: SessionDocumentWrite[] = [], kept = new Set<string>()
  // The close's checkpoint compares the targets alone: the tree's expansion may change meanwhile without changing a target.
  const targetsNow = connectionTargets?.exportWorkspace(), capturedWorkspace = JSON.stringify(targetsNow)
  const workspace = targetsNow && explorerExpansion ? withExplorerExpansion(targetsNow, explorerExpansion()) : targetsNow, targetIds = new Set(workspace?.targets.map(target => target.id))
  const capturedAssociations = associations(tabs)

  // Capture opaque SSIS Studio tabs + split layout and reserve Main's worst-case SSIS serialization budget before allocating SQL tabs.
  const ssisWritten: SsisSessionDocumentWrite[] = []
  const ssisPlaces = new Map<string, number>()
  let ssisActiveIndex = -1
  if (ssisDocuments) {
    const ssisSnap = ssisDocuments.getSnapshot()
    for (const tab of ssisSnap.documents) {
      if (ssisWritten.length >= sessionLimits.ssisDocuments) break
      if (pinnedOnly && !tab.pinned) continue
      if (tab.kind === 'semanticDiff') continue
      if (!tab.solutionId) continue
      let entry: SsisSessionDocumentWrite | undefined
      if (tab.kind === 'overview') {
        entry = { solutionId: tab.solutionId, kind: 'overview', ...(tab.pinned ? { pinned: true } : {}) }
      } else if (tab.kind === 'package') {
        if (!tab.packageId) continue
        entry = {
          solutionId: tab.solutionId,
          kind: 'package',
          ...(tab.projectId ? { projectId: tab.projectId } : {}),
          packageId: tab.packageId,
          ...(tab.pinned ? { pinned: true } : {})
        }
      } else if (tab.kind === 'script') {
        const scriptSessionId = tab.scriptKey ? ssisDocuments.scriptSessionIdOf?.(tab.scriptKey) : undefined
        if (!tab.projectId || !scriptSessionId) continue
        entry = {
          solutionId: tab.solutionId,
          kind: 'script',
          projectId: tab.projectId,
          scriptSessionId,
          ...(tab.pinned ? { pinned: true } : {})
        }
      } else if (tab.kind === 'projectParams' || tab.kind === 'envMatrix') {
        if (!tab.projectId) continue
        entry = {
          solutionId: tab.solutionId,
          kind: tab.kind,
          projectId: tab.projectId,
          ...(tab.pinned ? { pinned: true } : {})
        }
      } else if (tab.kind === 'connections') {
        entry = {
          solutionId: tab.solutionId,
          kind: 'connections',
          ...(tab.projectId ? { projectId: tab.projectId } : {}),
          ...(tab.pinned ? { pinned: true } : {})
        }
      }
      if (!entry) continue
      if (tab.id === ssisSnap.activeId) ssisActiveIndex = ssisWritten.length
      ssisPlaces.set(tab.id, ssisWritten.length)
      ssisWritten.push(entry)
    }
  }
  const ssisLayout = ssisWritten.length > 0 ? ssisGroups?.capture(id => ssisPlaces.get(id)) : undefined
  const keepAllSsisWorkspaces = !pinnedOnly && Boolean(hasOpenSsisWorkspaces)
  const ssisBudgetBytes = (ssisWritten.length > 0
    ? jsonUtf8Bytes(ssisWritten) + ssisWritten.length * (sessionLimits.ssisRelativePathChars * 2 + 96)
    : 0)
    + (ssisLayout ? jsonUtf8Bytes(ssisLayout) + 32 : 0)
    + (keepAllSsisWorkspaces || ssisWritten.length > 0
      ? sessionLimits.ssisWorkspaces * (sessionLimits.pathChars + 48) + 128
      : 0)

  let used = (workspace ? jsonUtf8Bytes(workspace) : 0) + ssisBudgetBytes, activeIndex = -1
  for (const document of tabs) {
    const model = documents.getModel(document.id)
    if (written.length >= sessionLimits.documents) break
    if (pinnedOnly && !document.pinned) continue
    // A kept custom document (SQL Server Agent document or Table Designer draft) with unsaved changes keeps its state, without secrets, on its
    // connection target; one whose target is not kept, or whose state is past its limit, is left out and asked about. One still saving is left out too.
    if (isKeptCustomKind(document.kind)) {
      const targetId = document.targetId && targetIds.has(document.targetId) ? document.targetId : undefined
      if (!document.dirty || !targetId || documents.closeRefusal?.(document.id)) continue
      const copy = recoveryId?.(document.id)
      const meta: SessionDocumentWrite = {
        name: document.name.slice(0, sessionLimits.nameChars), kind: document.kind, eol: 'lf', dirty: true,
        ...copy ? { recoveryId: copy } : {},
        ...document.pinned ? { pinned: true } : {},
        targetId, attachWanted: true, database: document.database.slice(0, sessionLimits.databaseChars)
      }
      const cacheKey = cache && documents.editRevision ? JSON.stringify(['custom', documents.editRevision(document.id), meta]) : undefined
      const hit = cacheKey ? cache!.get(document.id) : undefined
      let entry: SessionDocumentWrite
      let size: number
      if (hit && hit.key === cacheKey) {
        if (hit.tooLarge) continue
        entry = hit.entry
        size = hit.size
      } else {
        const state = documents.keepCustom?.(document.id)
        if (state === undefined || state.length > keptCustomMaxChars(document.kind)) {
          if (cacheKey) cache!.set(document.id, { key: cacheKey, tooLarge: true })
          continue
        }
        entry = { ...meta, text: state }
        size = entryUtf8Bytes(meta, state) + 2
        if (cacheKey) cache!.set(document.id, { key: cacheKey, entry, size })
      }
      if (used + size > budget) continue
      used += size
      if (document.id === activeId) activeIndex = written.length
      written.push(entry)
      kept.add(document.id)
      continue
    }
    if (!model || isCustomKind(document.kind) || documents.isFilling(document.id)) continue
    const kind = document.kind && !isCustomKind(document.kind) ? document.kind : 'sql'
    const needsText = !document.file || document.dirty
    let meta: SessionDocumentWrite
    if (kind === 'sql' && document.multiMode) {
      const seenTargetIds = new Set<string>()
      const multiTargets: MultiTargetSessionEntry[] = []
      for (const target of document.multiTargets ?? []) {
        if (multiTargets.length >= sessionLimits.multiTargets) break
        if (target.targetId !== undefined) {
          if (!targetIds.has(target.targetId)) throw new Error('A query connection target could not be kept. Try again after the connection workspace is ready.')
          if (seenTargetIds.has(target.targetId)) continue
          seenTargetIds.add(target.targetId)
        }
        const serverName = target.connectionId ? server(target.connectionId) ?? target.lastServer : target.lastServer
        const trimmedServer = serverName ? serverName.slice(0, sessionLimits.serverChars) : undefined
        const dbLimit = target.provider === 'bigquery' ? sessionLimits.datasetChars : sessionLimits.databaseChars
        multiTargets.push({
          ...target.targetId !== undefined ? { targetId: target.targetId, attachWanted: target.attachWanted ?? !!target.connectionId } : {},
          provider: target.provider,
          database: target.database.slice(0, dbLimit),
          enabled: target.enabled,
          ...trimmedServer ? { lastServer: trimmedServer } : {}
        })
      }
      const sameBigQuery = document.multiMode === 'same' && document.provider === 'bigquery'
      meta = {
        name: document.name.slice(0, sessionLimits.nameChars),
        ...document.baseName ? { baseName: document.baseName.slice(0, sessionLimits.nameChars) } : {},
        kind,
        eol: model.getEOL() === '\r\n' ? 'crlf' : 'lf',
        dirty: document.dirty,
        ...document.file ? { fileId: document.file.id } : {},
        ...document.pinned ? { pinned: true } : {},
        ...sameBigQuery ? { provider: 'bigquery' as const } : {},
        multiMode: document.multiMode,
        multiTargets,
        ...document.multiMode === 'cross' ? { crossView: document.crossView ?? 'split' } : {}
      }
    } else {
      const connected = document.connectionId ? server(document.connectionId) : document.lastServer
      const at = kind === 'sql' && connected ? connected.slice(0, sessionLimits.serverChars) : undefined
      const targetId = kind === 'sql' && document.targetId && targetIds.has(document.targetId) ? document.targetId : undefined
      if (kind === 'sql' && document.targetId && !targetId) throw new Error('A query connection target could not be kept. Try again after the connection workspace is ready.')
      // A BigQuery query keeps its engine, and its dataset at BigQuery's length; SQL Server is the absence of one.
      const bigQuery = kind === 'sql' && document.provider === 'bigquery'
      meta = {
        name: document.name.slice(0, sessionLimits.nameChars), ...document.baseName ? { baseName: document.baseName.slice(0, sessionLimits.nameChars) } : {}, kind,
        eol: model.getEOL() === '\r\n' ? 'crlf' : 'lf', dirty: document.dirty, ...document.file ? { fileId: document.file.id } : {},
        ...document.pinned ? { pinned: true } : {},
        ...at ? { server: at } : {}, ...(targetId || at) && document.database !== undefined ? { database: document.database.slice(0, bigQuery ? sessionLimits.datasetChars : sessionLimits.databaseChars) } : {},
        ...targetId ? { targetId, attachWanted: document.attachWanted ?? !!document.connectionId } : {}, ...bigQuery ? { provider: 'bigquery' as const, ...document.jobKey ? { jobKey: document.jobKey } : {} } : {}
      }
    }
    const copy = recoveryId?.(document.id)
    if (copy) meta = { ...meta, recoveryId: copy }
    const cacheKey = cache && documents.editRevision ? JSON.stringify(['text', documents.editRevision(document.id), needsText, document.file?.path ?? '', meta]) : undefined
    const hit = cacheKey ? cache!.get(document.id) : undefined
    let entry: SessionDocumentWrite
    let size: number
    if (hit && hit.key === cacheKey) {
      if (hit.tooLarge) continue
      entry = hit.entry
      size = hit.size
    } else {
      const text = needsText ? (documents.getText ? documents.getText(document.id) : model.getValue()) : undefined
      if (text !== undefined && text.length > documentMaxChars[kind]) {
        if (cacheKey) cache!.set(document.id, { key: cacheKey, tooLarge: true })
        continue
      }
      entry = text !== undefined ? { ...meta, text } : meta
      size = entryUtf8Bytes(meta, text) + (document.file ? jsonStringUtf8Bytes(document.file.path) : 0) + 2
      if (cacheKey) cache!.set(document.id, { key: cacheKey, entry, size })
    }
    if (used + size > budget) continue
    used += size
    if (document.id === activeId) activeIndex = written.length
    written.push(entry)
    kept.add(document.id)
  }
  const places = new Map([...kept].map((id, index) => [id, index]))
  // Positions can change without edits during a close prompt. Keep them outside the cached text and
  // spend only the remaining budget, so a position can never displace a tab.
  for (const [id, index] of places) {
    const entry = written[index]!
    const positions = entry.kind === 'sql' && documents.queryPositions?.(id)
    if (!positions) continue
    const size = jsonUtf8Bytes(positions) - 1 // Replace the two braces with a leading comma.
    if (used + size > budget) continue
    written[index] = { ...entry, ...positions }
    used += size
  }
  const layout = groups?.capture(id => places.get(id))
  const checkpointCurrent = () => {
    try { assertConnectionsReady?.(); return associations(documents.getSnapshot().documents) === capturedAssociations && JSON.stringify(connectionTargets?.exportWorkspace()) === capturedWorkspace }
    catch { return false }
  }
  return {
    session: {
      documents: written,
      activeIndex,
      ...layout ? { groups: layout } : {},
      ...workspace ? { workspace } : {},
      ...activeWorkspace ? { activeWorkspace } : {},
      ...ssisActiveSolutionId && (keepAllSsisWorkspaces || ssisWritten.length > 0) ? { ssisActiveSolutionId } : {},
      ...ssisWritten.length ? { ssisDocuments: ssisWritten, ssisActiveIndex } : {},
      ...ssisLayout ? { ssisGroups: ssisLayout } : {},
      ...keepAllSsisWorkspaces ? { keepAllSsisWorkspaces: true } : {}
    },
    kept,
    checkpointCurrent
  }
}

/** Reload uses the same eligibility as hot exit and takes its last checkpoint as the old page unloads. */
export function reloadSession(documents: Parameters<typeof keptSession>[0], server: (connectionId: string) => string | undefined,
  { restoreQueries, recoveryId, hasSsisWorkspace, ...options }: Parameters<typeof keptSession>[2] & {
    restoreQueries: boolean; recoveryId: (tabId: string) => string | undefined; hasSsisWorkspace?: boolean
  }): ReloadPins | undefined {
  const { documents: tabs, busy } = documents.getSnapshot()
  if (busy) throw new Error('Wait for the current document operation to finish before reloading.')
  const kept = keptSession(documents, server, { ...options, pinnedOnly: !restoreQueries })
  requireKeptPins(tabs, kept.kept)
  if (
    !kept.session.documents.length
    && !kept.session.workspace?.targets.length
    && kept.session.activeWorkspace !== 'ssis'
    && !hasSsisWorkspace
    && !kept.session.ssisDocuments?.length
  ) return
  return { session: kept.session, recoveryIds: [...kept.kept].map(id => recoveryId(id) ?? null) }
}

export interface SessionRestoreOptions {
  readonly api: Pick<VariaApi, 'hotExit' | 'takeSession' | 'finishSessionRestore'>
  readonly documents: Pick<DocumentService, 'getSnapshot' | 'reopen' | 'activate' | 'setPinned'> & Partial<Pick<DocumentService, 'reopenKept' | 'restorePassively'>>
  readonly files: Pick<FileService, 'later' | 'release' | 'reportError'> & Partial<Pick<FileService, 'deferSessionCapture'>>
  /** Where the reopened tabs go back into their editor groups. */
  readonly groups?: Pick<EditorGroupService, 'restore'>
  readonly connectionTargets?: Pick<ConnectionTargetService, 'restore'>
  readonly resumeRecovery?: (tabId: string, recoveryId: string, state?: RestoredSession['documents'][number]['recoveryState']) => void
  /** A reopened BigQuery tab's jobs, to re-attach to once it connects (QueryService.restoreJobs). */
  readonly restoredJobs?: (tabId: string, jobs: NonNullable<RestoredSession['documents'][number]['jobs']>) => void
  /** Restores the previously active main-window workspace (`'sql' | 'ssis'`). */
  readonly restoreWorkspace?: (workspace: WorkspaceId) => void
  /** Restores the previously open SSIS Studio solution/project/package via its opaque main-validated token (legacy singular callback). */
  readonly restoreSsisWorkspace?: (token: string, displayName?: string) => void | Promise<void>
  /** Restores multi-solution SSIS workspaces and split/pinned SSIS document tabs from Main-validated tokens. */
  readonly restoreSsisSession?: (payload: RestoredSsisSessionPayload) => void | Promise<void>
  /** Runs inside the restore's own file task when it reopened nothing (also when it failed): the welcome query, which
   *  must come before a file the command line hands over meanwhile, since that open waits for this task. */
  readonly otherwise?: () => void
}
/**
 * The start's restore: the tabs the last close kept, in order, with the active one active again. A file already open in
 * a tab (one a second instance handed over first) is not opened twice. Resolves with how many tabs it opened; a failure
 * goes to the file banner, and files that are gone are named there as a warning.
 */
/** How many tabs the restore reopened, or -1 when it failed. */
export async function restoreSession({ api, documents, files, groups, connectionTargets, resumeRecovery, restoredJobs, restoreWorkspace, restoreSsisWorkspace, restoreSsisSession, otherwise }: SessionRestoreOptions): Promise<number> {
  if (!api.hotExit) return 0
  let opened = 0, failed = false
  await files.later(async () => {
    try { await restore() } catch (error) { failed = true; throw error } finally { if (!opened) otherwise?.() }
  })
  // -1: the restore failed (shown in the file banner), so the tabs it would reopen may still come back from previous.json.
  return failed ? -1 : opened
  async function restore(): Promise<void> {
    let restored: RestoredSession
    try { restored = unwrap(await api.takeSession()) } catch (error) { throw new Error(`The queries open when Varia SQL Manager last closed could not be reopened: ${error instanceof Error ? error.message : 'The operation failed.'}`) }
    const registered: SqlFile[] = [], ids: (string | undefined)[] = [], problems = [...restored.problems]
    let active: string | undefined
    try {
      if (restored.workspace && connectionTargets && !connectionTargets.restore(restored.workspace)) throw new Error('The connection workspace cannot be restored while a connection is active.')
      const install = () => {
        for (const [index, document] of restored.documents.entries()) {
          // A kept custom document (Agent document or Table Designer) reopens through its own service; one that cannot is named.
          if (isKeptCustomKind(document.kind)) {
            const text = document.kind === 'tableDesigner' ? keptDesignerText : keptAgentText
            if (!documents.reopenKept) { problems.push(text.notReopened(document.name)); continue }
            let id: string
            try { id = documents.reopenKept(document.kind, { name: document.name, state: document.text, targetId: document.targetId, database: document.database }).id } catch { problems.push(text.unreadable(document.name)); continue }
            if (document.pinned) documents.setPinned(id, true)
            if (document.recoveryId) resumeRecovery?.(id, document.recoveryId, document.recoveryState)
            opened++
            ids[index] = id
            if (index === restored.activeIndex) active = id
            continue
          }
          if (document.file) registered.push(document.file)
          const open = document.file ? documents.getSnapshot().documents.find(tab => tab.file?.id === document.file?.id) : undefined
          const id = open?.id ?? documents.reopen(document).id
          if (open && document.pinned) documents.setPinned(id, true)
          if (!open && document.recoveryId) resumeRecovery?.(id, document.recoveryId, document.recoveryState)
          if (!open && document.jobs?.length) restoredJobs?.(id, document.jobs)
          if (!open) opened++
          ids[index] = id
          if (index === restored.activeIndex) active = id
        }
        // The groups first, then the active tab, which also makes its group the active one.
        if (restored.groups && groups) groups.restore(restored.groups, place => ids[place])
        if (active) documents.activate(active)
      }
      if (documents.restorePassively) documents.restorePassively(install)
      else install()
      if (restored.activeWorkspace) restoreWorkspace?.(restored.activeWorkspace)
      const finish = async () => {
        if (restored.restoreGeneration !== undefined) unwrap(await api.finishSessionRestore(restored.restoreGeneration))
      }
      const restoreSsis = async () => {
        if (restoreSsisSession) {
          await restoreSsisSession({
            ...(restored.ssisWorkspaces?.length ? { ssisWorkspaces: restored.ssisWorkspaces } : {}),
            ...(restored.ssisActiveWorkspaceIndex !== undefined ? { ssisActiveWorkspaceIndex: restored.ssisActiveWorkspaceIndex } : {}),
            ...(restored.ssisDocuments?.length ? { ssisDocuments: restored.ssisDocuments } : {}),
            ...(restored.ssisActiveIndex !== undefined ? { ssisActiveIndex: restored.ssisActiveIndex } : {}),
            ...(restored.ssisGroups ? { ssisGroups: restored.ssisGroups } : {}),
            ...(restored.ssisProblems?.length ? { ssisProblems: restored.ssisProblems } : {}),
            ...(restored.ssisRestoreToken ? { ssisRestoreToken: restored.ssisRestoreToken } : {}),
            ...(restored.ssisRestoreName ? { ssisRestoreName: restored.ssisRestoreName } : {})
          })
        } else if (restored.ssisRestoreToken) {
          await restoreSsisWorkspace?.(restored.ssisRestoreToken, restored.ssisRestoreName)
        }
      }
      if (restored.ssisWorkspaces?.length || restored.ssisRestoreToken || restored.ssisProblems?.length) {
        // Main keeps the original checkpoint through page replacement. Don't hold the SQL file task across first paint.
        const ready = restoreSsis().catch(() => files.reportError('Some SSIS Studio items could not be reopened.', 'warning')).then(finish)
        if (files.deferSessionCapture) files.deferSessionCapture(ready)
        else await ready
      } else await finish()
    } finally { await files.release(registered) }
    if (problems.length) files.reportError(problems.join(' '), 'warning')
  }
}
