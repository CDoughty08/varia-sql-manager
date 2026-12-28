// Bridges the active Data Flow's lineage state to the outer `Column Lineage` dock pane, which shares SSIS Studio's
// right dock with Properties (tabbed by default, and draggable apart, split or popped out like any outer pane).
import type {
  SsisColumnTraceDto,
  SsisDataFlowComponentDto,
  SsisDataFlowDiagnosticDto,
  SsisSchemaPropagationPlanDto
} from '../../../../shared/ssis-studio/dataflow'
import { SnapshotStore } from '../../core/store'
import type { Disposable } from '../../core/types'

/** What the active Data Flow publishes for the Column Lineage pane (the old in-canvas rail's props). */
export interface ColumnLineageBinding {
  /** Identity of the publishing Data Flow view (`df:<packageId>:<taskId>`); only it may update or clear the binding. */
  readonly ownerKey: string
  readonly packageId: string
  readonly taskId: string
  readonly taskName: string
  readonly taskKey?: string
  /** The Data Flow has not arrived, or could not be read, so what follows is empty without meaning that it has no columns. */
  readonly unread?: 'loading' | 'failed'
  readonly components: readonly SsisDataFlowComponentDto[]
  readonly tracesByLineageId: Readonly<Record<string, SsisColumnTraceDto>>
  readonly diagnostics: readonly SsisDataFlowDiagnosticDto[]
  readonly activeLineageId: string | null
  readonly selectedComponentId: string | null
  readonly propagationPlan?: SsisSchemaPropagationPlanDto | null
  readonly onSelectLineage: (lineageId: string | null) => void
  readonly onFocusComponent: (componentId: string) => void
  readonly onOpenPropagationDrawer?: () => void
  readonly onDismissPropagationBanner?: () => void
}

export interface ColumnLineageSnapshot {
  readonly binding: ColumnLineageBinding | null
  /** Bumps when a Data Flow asks the shell to reveal the Column Lineage pane for the user (toolbar toggle). */
  readonly revealSeq: number
  /** Bumps when a Data Flow asks the shell to close the Column Lineage pane (toolbar toggle off). */
  readonly closeSeq: number
  /** Bumps when a Data Flow shows the pane by itself, without the user asking: when it becomes active, or a column is chosen in it. */
  readonly showSeq: number
  /** The packages whose active Data Flow the pane is shown for; empty once the last one is left. */
  readonly shownFor: readonly string[]
}

/** Owned by `SsisDocumentService` (`ssisDocuments.columnLineage`). */
export class ColumnLineageStore extends SnapshotStore<ColumnLineageSnapshot> implements Disposable {
  private disposed = false

  constructor() {
    super({ binding: null, revealSeq: 0, closeSeq: 0, showSeq: 0, shownFor: [] })
  }

  get binding(): ColumnLineageBinding | null { return this.getSnapshot().binding }

  /** Publishes (or replaces) the active Data Flow's lineage state. */
  bind(binding: ColumnLineageBinding): void {
    if (this.disposed) return
    this.publish({ ...this.getSnapshot(), binding })
  }

  /** Clears the binding only when `ownerKey` still owns it (a newer Data Flow may have taken over). */
  clear(ownerKey: string): void {
    const snap = this.getSnapshot()
    if (snap.binding?.ownerKey === ownerKey) this.publish({ ...snap, binding: null })
  }

  /** Forgets the packages that are gone, so none of them keeps the pane in front. */
  prune(packageIds: ReadonlySet<string>): void {
    const snap = this.getSnapshot()
    const binding = snap.binding && packageIds.has(snap.binding.packageId) ? snap.binding : null, shownFor = snap.shownFor.filter(id => packageIds.has(id))
    if (binding !== snap.binding || shownFor.length !== snap.shownFor.length) this.publish({ ...snap, binding, shownFor })
  }

  requestReveal(): void {
    if (this.disposed) return
    const snap = this.getSnapshot()
    this.publish({ ...snap, revealSeq: snap.revealSeq + 1 })
  }

  requestClose(): void {
    if (this.disposed) return
    const snap = this.getSnapshot()
    this.publish({ ...snap, closeSeq: snap.closeSeq + 1 })
  }

  /** Shows the pane for the active Data Flow until `leave`. */
  show(packageId: string): void {
    if (this.disposed) return
    const snap = this.getSnapshot()
    this.publish({ ...snap, showSeq: snap.showSeq + 1, shownFor: [...snap.shownFor.filter(id => id !== packageId), packageId] })
  }

  leave(packageId: string): void {
    if (this.disposed) return
    const snap = this.getSnapshot()
    if (snap.shownFor.includes(packageId)) this.publish({ ...snap, shownFor: snap.shownFor.filter(id => id !== packageId) })
  }

  disposeAll(): void {
    const snap = this.getSnapshot()
    if (snap.binding || snap.shownFor.length) this.publish({ ...snap, binding: null, shownFor: [] })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearListeners()
  }
}
