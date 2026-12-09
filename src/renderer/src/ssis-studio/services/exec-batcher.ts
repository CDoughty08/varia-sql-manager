import type { SsisExecutionEvent } from '../../../../shared/ssis-studio/execution'
import type { SsisRecentView, SsisWorkspaceSnapshot } from '../../../../shared/ssis-studio/contracts'
import type { SsisWinFormsActiveSession } from '../../../../shared/ssis-studio/winforms'
import { applyRemoteWinFormsEvent, bootstrapRemoteWinFormsSessionFromEvent } from '../RemoteWinFormsModal'
import type { SsisExecutionEventReducer } from './execution-reducer'
import type { SsisStudioConfirmApi, SsisStudioSnapshot } from './types'

/**
 * Coalesces high-frequency SSIS execution events (`nodeStatus`, `rowCounts`, `log`) onto animation
 * frames while synchronously draining on any snapshot read or state patch.
 */
export class SsisExecutionEventBatcher {
  private readonly pending: SsisExecutionEvent[] = []
  private flushHandle: { readonly kind: 'raf' | 'timeout'; readonly id: number | ReturnType<typeof setTimeout> } | null = null
  private pendingNotify = false
  private shadow: SsisStudioSnapshot | null = null

  constructor(
    private readonly reducer: SsisExecutionEventReducer,
    private readonly rawGetSnapshot: () => SsisStudioSnapshot,
    private readonly publishSnapshot: (next: SsisStudioSnapshot) => void,
    private readonly isDisposed: () => boolean
  ) {}

  readSnapshot(): SsisStudioSnapshot {
    if (this.pending.length > 0 && !this.isDisposed()) {
      const base = this.shadow ?? this.rawGetSnapshot()
      this.shadow = this.reducer.reduceExecutionEventBatch(base, this.pending.splice(0))
      this.pendingNotify = true
      this.scheduleFlush()
    }
    return this.shadow ?? this.rawGetSnapshot()
  }

  drainBase(): SsisStudioSnapshot {
    const base = this.shadow ?? this.rawGetSnapshot()
    if (this.pending.length === 0) return base
    return this.reducer.reduceExecutionEventBatch(base, this.pending.splice(0))
  }

  resetPending(): void {
    this.shadow = null
    this.pendingNotify = false
    this.cancelFlush()
  }

  cancelFlush(): void {
    if (!this.flushHandle) return
    const handle = this.flushHandle
    this.flushHandle = null
    if (handle.kind === 'raf' && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle.id as number)
    else clearTimeout(handle.id as ReturnType<typeof setTimeout>)
  }

  private scheduleFlush(): void {
    if (this.flushHandle || this.isDisposed()) return
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(() => { this.flushHandle = null; this.flush() })
      this.flushHandle = { kind: 'raf', id }
    } else {
      const id = setTimeout(() => { this.flushHandle = null; this.flush() }, 16)
      this.flushHandle = { kind: 'timeout', id }
    }
  }

  flush(): void {
    if (this.isDisposed()) return
    this.cancelFlush()
    if (this.pending.length === 0 && !this.pendingNotify) return
    const next = this.drainBase()
    this.shadow = null
    this.pendingNotify = false
    this.publishSnapshot(next)
  }

  enqueue(event: SsisExecutionEvent): void {
    if (this.isDisposed()) return
    this.pending.push(event)
    if (event.type === 'nodeStatus' || event.type === 'rowCounts' || event.type === 'log') this.scheduleFlush()
    else this.flush()
  }

  applyImmediate(event: SsisExecutionEvent): void {
    if (this.isDisposed()) return
    const committed = this.rawGetSnapshot()
    const base = this.drainBase()
    this.resetPending()
    const next = this.reducer.reduceExecutionEventBatch(base, [event])
    if (next !== committed) this.publishSnapshot(next)
  }

  dispose(): void {
    this.cancelFlush()
    this.pending.length = 0
    this.shadow = null
    this.pendingNotify = false
  }
}

export function subscribeSsisStudioApiEvents(
  api: SsisStudioConfirmApi,
  handlers: {
    readonly isDisposed: () => boolean
    readonly getSnapshot: () => SsisStudioSnapshot
    readonly applyWorkspace: (ws: SsisWorkspaceSnapshot) => void
    readonly patch: (update: Partial<SsisStudioSnapshot>) => void
    readonly onRecent: (recent: readonly SsisRecentView[]) => void
    readonly onWinForms: (session: SsisWinFormsActiveSession | null) => void
    readonly onExecutionEvent: (event: SsisExecutionEvent) => void
    readonly onExecutionTargets: (targets: NonNullable<SsisStudioSnapshot['executionTargets']>) => void
    readonly onRemoteHosts: (hosts: SsisStudioSnapshot['remoteHosts']) => void
  }
): (() => void)[] {
  const unsubs: (() => void)[] = []
  const ssis = api.ssisStudio
  if (!ssis) return unsubs
  unsubs.push(ssis.onWorkspaceChanged(next => { if (!handlers.isDisposed()) handlers.applyWorkspace(next) }))
  unsubs.push(ssis.onRecentChanged(recent => { if (!handlers.isDisposed()) handlers.onRecent(recent) }))
  if (ssis.onWinFormsChanged) unsubs.push(ssis.onWinFormsChanged(session => { if (!handlers.isDisposed()) handlers.onWinForms(session) }))
  if (ssis.onExecutionEvent) unsubs.push(ssis.onExecutionEvent(event => { if (!handlers.isDisposed()) handlers.onExecutionEvent(event) }))
  if (ssis.onExecutionTargetsChanged) unsubs.push(ssis.onExecutionTargetsChanged(targets => { if (!handlers.isDisposed()) handlers.onExecutionTargets(targets) }))
  if (ssis.onRemoteHostsChanged) unsubs.push(ssis.onRemoteHostsChanged(hosts => { if (!handlers.isDisposed()) handlers.onRemoteHosts(hosts) }))
  if (ssis.onRemoteWinFormsEvent) {
    unsubs.push(ssis.onRemoteWinFormsEvent(event => {
      if (handlers.isDisposed()) return
      const cur = handlers.getSnapshot().remoteWinFormsSession
      if (!cur) {
        const bootstrapped = bootstrapRemoteWinFormsSessionFromEvent(event)
        if (bootstrapped) handlers.patch({ remoteWinFormsSession: bootstrapped })
        return
      }
      handlers.patch({ remoteWinFormsSession: applyRemoteWinFormsEvent(cur, event) })
    }))
  }
  return unsubs
}
