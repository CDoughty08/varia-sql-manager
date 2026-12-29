import type { VariaApi } from '../../../shared/contracts'
import type { BigQueryConnectionProfile } from '../../../shared/bigquery-connections'
import type { ConnectionProfile } from '../../../shared/connections'
import { bigQueryTargetOptions, connectionTargetOptions, type ConnectionTarget } from '../../../shared/connection-targets'
import { isKeptCustomKind } from '../../../shared/files/session'
import { liveGeneration, type BackendStateService } from './backend'
import { detailsOf, type ConnectionService } from './connections'
import { acceptConnectionReceipt } from './connection-receipts'
import { finishConnectionDetails, whenConnectionDocumentsIdle, type OpenedConnection } from './connection-opening'
import type { DocumentService } from './documents'
import type { StartupReconnectService } from './startup-reconnect'
import type { TargetService } from './targets'

export type ConnectProfileResult = { readonly ok: true; readonly connectionId: string } | { readonly ok: false; readonly error: string; readonly cancelled?: true }
export type SavedProfileConnectTarget =
  | { readonly kind: 'sql'; readonly profile: ConnectionProfile; readonly hasSavedPassword: boolean }
  | { readonly kind: 'bigquery'; readonly profile: BigQueryConnectionProfile }

export interface ConnectSavedProfileDeps {
  readonly api: Pick<VariaApi, 'connect' | 'acceptConnectionRequest' | 'cancelConnectionRequests'>
  readonly connections: ConnectionService
  readonly targets?: Pick<TargetService, 'rememberConnection' | 'attachTarget' | 'coalesceTarget'>
  readonly backend: Pick<BackendStateService, 'getSnapshot'>
  readonly documents: Pick<DocumentService, 'getSnapshot' | 'subscribe'>
  readonly startupReconnect?: Partial<Pick<StartupReconnectService, 'beginManual' | 'cancel'>>
  readonly signal?: AbortSignal
  /** Set false for bulk folder opens so queued offline Explorer reconnects are not preempted. */
  readonly pauseStartup?: boolean
}

/**
 * Connects a saved SQL Server or BigQuery profile directly without opening the Connect dialog
 * (used by Connect Folder for assigned profiles not yet open in Object Explorer, and by BigQuery Job History).
 */
export async function connectSavedProfile(
  { api, connections, targets, backend, documents, startupReconnect, signal = new AbortController().signal, pauseStartup = true }: ConnectSavedProfileDeps,
  entry: SavedProfileConnectTarget
): Promise<ConnectProfileResult> {
  if (signal.aborted) return { ok: false, error: 'The connection attempt was canceled.', cancelled: true }
  const options = entry.profile.options
  const wanted = JSON.stringify(entry.kind === 'bigquery' ? bigQueryTargetOptions(entry.profile.options) : connectionTargetOptions(entry.profile.options))
  const registry = connections.connectionTargets
  const matching = registry.getSnapshot().filter(target => JSON.stringify(target.options) === wanted)
  const existingLive = matching.find(target => target.lifecycle.state === 'connected')
  if (existingLive && existingLive.lifecycle.state === 'connected') {
    if (!existingLive.inExplorer) registry.reveal(existingLive.id)
    return { ok: true, connectionId: existingLive.lifecycle.handle.id }
  }
  if (matching.some(target => target.lifecycle.state === 'connecting' || target.lifecycle.state === 'disconnecting')) {
    return { ok: false, error: 'This connection is already changing.', cancelled: true }
  }
  // A server out of Object Explorer is connected again under its own target, which the queries on it follow, except when a
  // draft on it would then attach to an account nobody verified, or main would refuse the saved password for its account.
  const unusable = (target: ConnectionTarget) => entry.kind === 'sql' && !target.inExplorer && (target.expectedPrincipal
    ? !target.credential && entry.hasSavedPassword
    : documents.getSnapshot().documents.some(document => document.targetId === target.id && isKeptCustomKind(document.kind)))
  const prior = matching.find(target => ['disconnected', 'lost'].includes(target.lifecycle.state) && !unusable(target))
  const foreground = pauseStartup ? startupReconnect?.beginManual?.() : undefined
  if (prior) startupReconnect?.cancel?.(prior.id)
  const details = detailsOf(options, entry.profile.autoReconnect ?? 'inherit'), requestId = crypto.randomUUID()
  const attempt = connections.beginConnect(options, liveGeneration(backend.getSnapshot().state), prior?.id, details)
  if (!attempt) { foreground?.dispose(); return { ok: false, error: 'This connection is already changing. Try again once it has settled.' } }
  const onAbort = () => {
    connections.failAttempt(attempt, 'cancelled')
    void api.cancelConnectionRequests([requestId]).catch(() => {})
  }
  signal.addEventListener('abort', onAbort, { once: true })
  let opened: OpenedConnection | undefined
  try {
    if (signal.aborted) {
      connections.failAttempt(attempt, 'cancelled')
      return { ok: false, error: 'The connection attempt was canceled.', cancelled: true }
    }
    const result = await api.connect(options, {
      targetId: attempt.operation.targetId, mode: 'interactive', credentialPolicy: 'preserve', credentialIntent: 'preserve',
      autoReconnect: entry.profile.autoReconnect ?? 'inherit', requestId, selectedProfileId: entry.profile.id,
      ...(entry.kind === 'sql' && entry.hasSavedPassword ? { profileId: entry.profile.id } : {}),
      ...(prior?.expectedPrincipal ? { expectedPrincipal: prior.expectedPrincipal } : {}),
      ...(entry.kind === 'sql' && prior?.credential ? { credential: prior.credential } : {})
    })
    if (signal.aborted) {
      connections.failAttempt(attempt, 'cancelled')
      void api.cancelConnectionRequests([requestId]).catch(() => {})
      return { ok: false, error: 'The connection attempt was canceled.', cancelled: true }
    }
    if (!result.ok) {
      connections.failAttempt(attempt, result.code === 'CANCELLED' ? 'cancelled' : result.connectionFailure ?? 'unknown')
      return { ok: false, error: result.error, ...result.code === 'CANCELLED' ? { cancelled: true as const } : {} }
    }
    const changed = { ok: false as const, error: 'This connection changed while connecting.' }
    while (documents.getSnapshot().busy) {
      if (!await whenConnectionDocumentsIdle(documents, signal)) {
        connections.failAttempt(attempt, signal.aborted ? 'cancelled' : 'unknown')
        void api.cancelConnectionRequests([requestId]).catch(() => {})
        return signal.aborted ? { ...changed, cancelled: true } : changed
      }
    }
    if (signal.aborted) {
      connections.failAttempt(attempt, 'cancelled')
      void api.cancelConnectionRequests([requestId]).catch(() => {})
      return { ...changed, cancelled: true }
    }
    opened = await acceptConnectionReceipt({ api, connections, info: result.value, options, details, attempt, requestId, signal, current: () => !signal.aborted })
    if (!opened) return signal.aborted ? { ...changed, cancelled: true } : changed
    while (documents.getSnapshot().busy) if (!await whenConnectionDocumentsIdle(documents, signal)) return signal.aborted ? { ...changed, cancelled: true } : changed
    if (signal.aborted) return { ...changed, cancelled: true }
    const info = finishConnectionDetails(connections, opened, 'current')
    if (!info) return changed
    if (info.targetId) {
      if (opened.sourceTargetId && opened.sourceTargetId !== info.targetId) {
        targets?.coalesceTarget(opened.sourceTargetId, info.targetId, info.id, true)
        registry.removeFromExplorer(opened.sourceTargetId)
      }
      targets?.rememberConnection(info.id, info.targetId)
      targets?.attachTarget(info.targetId, info.id, true)
    }
    opened.association?.complete()
    return { ok: true, connectionId: info.id }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'The connection could not be opened.' }
  } finally {
    signal.removeEventListener('abort', onAbort)
    opened?.association?.abandon()
    connections.failAttempt(attempt)
    foreground?.dispose()
  }
}

/**
 * Connects a saved BigQuery connection by its id, with no Connect dialog (Show in Job History for a job whose project is
 * not connected; docs/bigquery.md, Job History). The connect is interactive, as Connect's is, so a sign-in it needs can
 * still be asked for; its target is the profile's own when one is disconnected, and main records it in that entry.
 */
export async function connectBigQueryProfile({ api, connections, targets, backend, documents, startupReconnect, signal }: {
  api: Pick<VariaApi, 'loadConnectionLibrary' | 'connect' | 'acceptConnectionRequest' | 'cancelConnectionRequests'>
  connections: ConnectionService
  targets: Pick<TargetService, 'rememberConnection' | 'attachTarget' | 'coalesceTarget'>
  backend: Pick<BackendStateService, 'getSnapshot'>
  documents: Pick<DocumentService, 'getSnapshot' | 'subscribe'>
  startupReconnect?: Pick<StartupReconnectService, 'beginManual' | 'cancel'>
  signal: AbortSignal
}, profileId: string): Promise<ConnectProfileResult> {
  const library = await api.loadConnectionLibrary().catch(() => undefined)
  if (!library?.ok) return { ok: false, error: library?.error ?? 'The saved BigQuery connections could not be read.' }
  const profile = library.value.bigQuery.profiles.find(item => item.id === profileId)
  if (!profile) return { ok: false, error: 'The saved BigQuery connection these jobs ran on was removed.' }
  return connectSavedProfile({ api, connections, targets, backend, documents, startupReconnect, signal }, { kind: 'bigquery', profile })
}
