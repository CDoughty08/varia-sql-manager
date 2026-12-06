import type { ApiResult, ProviderConnectionOptions } from '../../../shared/contracts'
import type { ConnectionDetails } from '../../../shared/connection-targets'
import { adoptConnection, whenConnectionDocumentsIdle, type OpenedConnection } from './connection-opening'
import type { ConnectionAttempt, ConnectionService, TargetConnectionInfo } from './connections'
import type { DocumentService } from './documents'

interface ConnectionReceiptApi {
  acceptConnectionRequest(requestId: string): Promise<ApiResult<{ readonly accepted: boolean; readonly retained: boolean }>>
  cancelConnectionRequests(requestIds: string[]): Promise<unknown>
}

/** Main retains transport ownership until this receipt is accepted. Renderer cancellation never closes a handle. */
export async function acceptConnectionReceipt({ api, connections, info, options, details, attempt, requestId, current = () => true, explicitlyCancelled = () => false, onAdopted, onDeclined, signal }: {
  api: ConnectionReceiptApi
  connections: ConnectionService
  info: TargetConnectionInfo & { readonly credentialUpdated?: true }
  options: ProviderConnectionOptions
  details: ConnectionDetails
  attempt: ConnectionAttempt
  requestId: string
  current?: () => boolean
  /** The picker's Stop/close intent, distinct from a foreground lease aborting background work. */
  explicitlyCancelled?: () => boolean
  /** Synchronous canonical ownership notification, before main's asynchronous receipt acknowledgement. */
  onAdopted?: (connection: OpenedConnection) => void
  /** Main declined this current request. Notify its owner before marking an unretained handle lost. */
  onDeclined?: () => void
  signal?: AbortSignal
}): Promise<OpenedConnection | undefined> {
  const release = () => api.cancelConnectionRequests([requestId]).catch(() => {})
  if (!current() || signal?.aborted || !info.targetId || !info.authentication) {
    connections.failAttempt(attempt, 'cancelled')
    await release()
    return
  }
  const abort = () => association.abandon(explicitlyCancelled())
  const association = connections.beginAssociationHandoff(attempt, { id: info.id, generation: info.generation, targetId: info.targetId }, () => signal?.removeEventListener('abort', abort))
  signal?.addEventListener('abort', abort, { once: true })
  let transferred = false
  try {
    let adopted: OpenedConnection | undefined
    try { adopted = adoptConnection(connections, info, options, details, attempt) }
    finally { association.adopted(info.targetId) }
    if (!adopted) { connections.failAttempt(attempt); await release(); return }
    const opened = { ...adopted, association }
    if (signal?.aborted) { association.abandon(explicitlyCancelled()); await release(); return }
    if (info.credentialUpdated && !connections.connectionTargets.reconcileAuthentication({ id: info.id, generation: info.generation }, info.authentication)) {
      await release()
      return
    }
    onAdopted?.(opened)
    const accepted = await api.acceptConnectionRequest(requestId)
    // A failed IPC says nothing about shared transport ownership. Only main's explicit retained:false is proof of loss.
    if (!accepted.ok) throw new Error(accepted.error)
    if ((!accepted.value.accepted || !accepted.value.retained) && !signal?.aborted && current() && association.current()) onDeclined?.()
    if (!accepted.value.retained) {
      const registry = connections.connectionTargets, target = opened.targetId ? registry.get(opened.targetId) : undefined
      const state = target?.lifecycle
      if (explicitlyCancelled() && target && state?.state === 'connected' && state.handle.id === info.id && state.handle.generation === info.generation) {
        // Main proved nobody retained this transport. Persist Stop without changing any joined caller's connection.
        const operation = registry.beginDisconnect(target.id, crypto.randomUUID())
        if (operation) registry.completeDisconnect(operation)
        if (attempt.created && attempt.operation.targetId === target.id) registry.removeFromExplorer(target.id)
      } else registry.markHandleLost({ id: info.id, generation: info.generation }, 'cancelled')
    }
    if (!accepted.value.accepted || !accepted.value.retained || !current() || signal?.aborted) return
    const connection = connections.get(opened.targetId ?? opened.id)
    if (!connection || !connections.isLive(connection.id) || connection.id !== opened.id || connection.generation !== opened.generation) return
    if (connections.bindingRevision(connection) !== opened.bindingRevision) return
    transferred = true
    return opened
  } finally {
    if (!transferred) association.abandon(explicitlyCancelled())
  }
}

export const interactiveConnectChangedMessage = 'This connection changed while connecting. Select it again to reconnect.'

/**
 * Completes an interactive Connect receipt: waits for any active main-window document task (Open, Save As, close prompt)
 * to finish before adopting the receipt so the newly opened connection is not silently discarded, while Stop still aborts
 * immediately through `signal`.
 */
export async function acceptInteractiveConnection({ api, connections, documents, info, options, details, attempt, requestId, signal }: {
  api: ConnectionReceiptApi
  connections: ConnectionService
  documents: Pick<DocumentService, 'getSnapshot' | 'subscribe'>
  info: TargetConnectionInfo & { readonly credentialUpdated?: true }
  options: ProviderConnectionOptions
  details: ConnectionDetails
  attempt: ConnectionAttempt
  requestId: string
  signal: AbortSignal
}): Promise<OpenedConnection | undefined> {
  while (documents.getSnapshot().busy) {
    if (!await whenConnectionDocumentsIdle(documents, signal)) {
      connections.failAttempt(attempt, signal.aborted ? 'cancelled' : 'unknown')
      await api.cancelConnectionRequests([requestId]).catch(() => {})
      return undefined
    }
  }
  if (signal.aborted) {
    connections.failAttempt(attempt, 'cancelled')
    await api.cancelConnectionRequests([requestId]).catch(() => {})
    return undefined
  }
  const opened = await acceptConnectionReceipt({
    api, connections, info, options, details, attempt, requestId,
    current: () => !signal.aborted,
    explicitlyCancelled: () => signal.aborted,
    signal
  })
  if (!opened) return undefined
  while (documents.getSnapshot().busy) {
    if (!await whenConnectionDocumentsIdle(documents, signal)) {
      opened.association?.abandon(true)
      return undefined
    }
  }
  if (signal.aborted) {
    opened.association?.abandon(true)
    return undefined
  }
  if (opened.association?.current() === false) {
    opened.association.abandon(false)
    return undefined
  }
  const connection = connections.get(opened.targetId ?? opened.id)
  if (!connection || !connections.isLive(connection.id) || connection.id !== opened.id || connection.generation !== opened.generation || connections.bindingRevision(connection) !== opened.bindingRevision) {
    opened.association?.abandon(false)
    return undefined
  }
  return opened
}
