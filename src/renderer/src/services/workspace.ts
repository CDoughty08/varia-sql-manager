import { defaultWorkspace, type WorkspaceId } from '../../../shared/workspace'
import type { SettingsValues } from '../../../shared/settings/catalog'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { PageVisibility } from '../live/LiveService'

export interface WorkspaceSnapshot {
  readonly active: WorkspaceId
  readonly ssisEnabled: boolean
}

export interface WorkspaceServiceOptions {
  readonly settings?: ExternalStore<{ readonly values: SettingsValues }>
  readonly initial?: WorkspaceId
}

/**
 * Tracks the active main-window workspace (`'sql'` or `'ssis'`) and exposes a `PageVisibility` view of whether the
 * SQL Workbench root is hidden, so `LiveService`, `ResultVisibilityService`, and PixiJS canvases react cleanly without
 * unmounting or collapsing Dockview.
 */
export class WorkspaceService extends SnapshotStore<WorkspaceSnapshot> implements Disposable {
  private readonly stopSettings?: () => void
  private readonly sqlHiddenListeners = new Set<() => void>()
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
    this.stopSettings = options.settings?.subscribe(() => {
      const enabled = options.settings!.getSnapshot().values['ssisStudio.enabled']
      const current = this.getSnapshot()
      if (enabled === current.ssisEnabled) return
      const nextActive: WorkspaceId = !enabled && current.active === 'ssis' ? 'sql' : current.active
      const activeChanged = nextActive !== current.active
      this.publish({ active: nextActive, ssisEnabled: enabled })
      if (activeChanged) this.notifySqlHidden()
    })
  }

  get active(): WorkspaceId { return this.getSnapshot().active }
  get ssisEnabled(): boolean { return this.getSnapshot().ssisEnabled }

  switchTo(workspace: WorkspaceId): boolean {
    const current = this.getSnapshot()
    if (workspace === 'ssis' && !current.ssisEnabled) return false
    if (current.active === workspace) return true
    this.publish({ ...current, active: workspace })
    this.notifySqlHidden()
    return true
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
    this.stopSettings?.()
    this.sqlHiddenListeners.clear()
    this.clearListeners()
  }
}
