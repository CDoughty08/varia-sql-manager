import { defaultWorkspace, type WorkspaceId } from '../../../shared/workspace'
import type { SettingsValues } from '../../../shared/settings/catalog'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { EditorGroupService } from './editor-groups'
import type { PageVisibility } from '../live/LiveService'

export interface WorkspaceSnapshot {
  readonly active: WorkspaceId
  readonly ssisEnabled: boolean
}

export interface WorkspaceSettingsStore extends ExternalStore<{ readonly values: SettingsValues }> {
  update?(patch: Partial<SettingsValues>): Promise<unknown>
}

export interface WorkspaceServiceOptions {
  readonly settings?: WorkspaceSettingsStore
  readonly initial?: WorkspaceId
  readonly onDeactivateError?: (error: unknown) => void
}

/**
 * Tracks the active main-window workspace (`'sql'` or `'ssis'`) and exposes a `PageVisibility` view of whether the
 * SQL Workbench root is hidden, so `LiveService`, `ResultVisibilityService`, and PixiJS canvases react cleanly without
 * unmounting or collapsing Dockview.
 */
export class WorkspaceService extends SnapshotStore<WorkspaceSnapshot> implements Disposable {
  private readonly stopSettings?: () => void
  private readonly sqlHiddenListeners = new Set<() => void>()
  private ssisDeactivateGuard?: () => Promise<boolean>
  private disableSeq = 0
  private disposed = false
  private returnFocus?: () => boolean
  /** Whether the main window's SQL Workbench root is currently hidden behind SSIS Studio. */
  readonly sqlHidden: PageVisibility = {
    hidden: () => this.getSnapshot().active !== 'sql',
    subscribe: listener => {
      this.sqlHiddenListeners.add(listener)
      return () => { this.sqlHiddenListeners.delete(listener) }
    }
  }

  constructor(options: WorkspaceServiceOptions = {}) {
    const ssisEnabled = options.settings ? options.settings.getSnapshot().values['ssisStudio.enabled'] : true
    const active: WorkspaceId = options.initial === 'ssis' && ssisEnabled ? 'ssis' : defaultWorkspace
    super({ active, ssisEnabled })
    const reportDeactivateError = (error: unknown) => {
      if (options.onDeactivateError) options.onDeactivateError(error)
      else onUnexpectedError(error)
    }
    this.stopSettings = options.settings?.subscribe(() => {
      const enabled = options.settings!.getSnapshot().values['ssisStudio.enabled']
      const current = this.getSnapshot()
      if (enabled === current.ssisEnabled) {
        if (enabled) this.disableSeq++
        return
      }
      if (!enabled && this.ssisDeactivateGuard) {
        const seq = ++this.disableSeq
        const guard = this.ssisDeactivateGuard
        const handleFailure = (error: unknown) => {
          if (this.disposed || seq !== this.disableSeq) return
          reportDeactivateError(error)
          if (!options.settings!.getSnapshot().values['ssisStudio.enabled']) {
            try {
              const reverting = options.settings!.update?.({ 'ssisStudio.enabled': true })
              if (reverting) void Promise.resolve(reverting).catch(reportDeactivateError)
            } catch (revertError) {
              reportDeactivateError(revertError)
            }
          }
        }
        let pending: Promise<boolean>
        try { pending = Promise.resolve(guard()) } catch (error) { handleFailure(error); return }
        void pending.then(allowed => {
          if (this.disposed || seq !== this.disableSeq) return
          if (!allowed) return
          if (options.settings!.getSnapshot().values['ssisStudio.enabled']) return
          const latest = this.getSnapshot()
          if (!latest.ssisEnabled) return
          const nextActive: WorkspaceId = latest.active === 'ssis' ? 'sql' : latest.active
          const activeChanged = nextActive !== latest.active
          this.publish({ active: nextActive, ssisEnabled: false })
          if (activeChanged) this.notifySqlHidden()
        }, handleFailure)
        return
      }
      this.disableSeq++
      const nextActive: WorkspaceId = !enabled && current.active === 'ssis' ? 'sql' : current.active
      const activeChanged = nextActive !== current.active
      this.publish({ active: nextActive, ssisEnabled: enabled })
      if (activeChanged) this.notifySqlHidden()
    })
  }

  /** Registers an async guard invoked before disabling SSIS Studio so unsaved edits can be confirmed and sessions reset. */
  setSsisDeactivateGuard(guard: (() => Promise<boolean>) | undefined): () => void {
    this.ssisDeactivateGuard = guard
    return () => { if (this.ssisDeactivateGuard === guard) this.ssisDeactivateGuard = undefined }
  }

  get active(): WorkspaceId { return this.getSnapshot().active }
  get ssisEnabled(): boolean { return this.getSnapshot().ssisEnabled }

  /**
   * `focus` is where focus goes when the switch is drawn (App runs it before restoring the workspace's last focus): a
   * query prompt's notice (Show) asks for its prompt there. It is dropped by the next switch.
   */
  switchTo(workspace: WorkspaceId, options: { readonly focus?: () => boolean } = {}): boolean {
    const current = this.getSnapshot()
    if (workspace === 'ssis' && !current.ssisEnabled) return false
    // Nothing is drawn for the workspace already shown, so a focus kept here would wait for some later switch.
    this.returnFocus = current.active === workspace ? undefined : options.focus
    if (current.active === workspace) return true
    this.publish({ ...current, active: workspace })
    this.notifySqlHidden()
    return true
  }

  /** The focus the last switch asked for, once (`switchTo`'s `focus`). */
  takeReturnFocus(): (() => boolean) | undefined {
    const focus = this.returnFocus
    this.returnFocus = undefined
    return focus
  }

  toggle(): WorkspaceId {
    const current = this.getSnapshot()
    if (!current.ssisEnabled) return 'sql'
    const next: WorkspaceId = current.active === 'sql' ? 'ssis' : 'sql'
    this.switchTo(next)
    return next
  }

  private notifySqlHidden(): void {
    for (const listener of [...this.sqlHiddenListeners]) listener()
  }

  dispose(): void {
    this.disposed = true
    this.disableSeq++
    this.ssisDeactivateGuard = undefined
    this.stopSettings?.()
    this.sqlHiddenListeners.clear()
    this.clearListeners()
  }
}

/** A SQL popout can be active while SSIS hides the main query area. Leave other popouts independent. */
export function revealQueryWorkspace(
  workspace: Pick<WorkspaceService, 'active' | 'switchTo'> | undefined,
  groups: Pick<EditorGroupService, 'isPoppedOut'> | undefined,
  id: string
): void {
  if (workspace?.active === 'ssis' && !groups?.isPoppedOut(id)) workspace.switchTo('sql')
}

/** Wraps a SQL-only document opener so invoking it from SSIS Studio switches to SQL Workbench first. */
export function withSqlWorkspace<T extends unknown[], R>(
  workspace: Pick<WorkspaceService, 'active' | 'switchTo'>,
  open: (...args: T) => R
): (...args: T) => R {
  return (...args) => {
    if (workspace.active !== 'sql') workspace.switchTo('sql')
    return open(...args)
  }
}

export interface UnloadGuardState {
  readonly exiting: boolean
  readonly unsavedFill: boolean
  readonly hasDirtySqlDocuments: boolean
  readonly liveConnectionCount: number
  readonly dirtySsisDocumentCount: number
  readonly activeLongRunCount: number
  readonly reloadPinRefreshError?: string
}

/** Returns true when `beforeunload` must block reload so main can show the confirmation prompt. */
export function shouldPreventWorkbenchUnload(state: UnloadGuardState): boolean {
  if (state.exiting) return false
  if (state.reloadPinRefreshError) return true
  return (
    state.unsavedFill
    || state.hasDirtySqlDocuments
    || state.liveConnectionCount > 0
    || state.dirtySsisDocumentCount > 0
    || state.activeLongRunCount > 0
  )
}
