// Outer `Column Lineage` dock pane: renders the active Data Flow's lineage and diagnostics (published through
// `ssisDocuments.columnLineage`) in SSIS Studio's right dock, tabbed with Properties by default.
import { useServiceSelector, useWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import EmptyState from '../../kit/EmptyState'
import PaneMenuButton from '../../PaneMenuButton'
import ColumnLineagePanel from '../canvas/ColumnLineagePanel'
import PaneKeyboard from './PaneKeyboard'
import PanePackageName from './PanePackageName'
import './ssis-properties.css'

export default function SsisColumnLineagePane({ onRequestClose }: { readonly onRequestClose?: () => void }) {
  const { ssisDocuments, ssisPanes } = useWorkbench()
  const binding = useServiceSelector(ssisDocuments.columnLineage, s => s.binding)
  const hasOuterTab = useServiceSelector(ssisPanes, () => ssisPanes.hasOuterTab?.('columnLineage') ?? false)
  const header = !hasOuterTab ? <div className="explorer-header pane-header" role="toolbar" aria-label="Column Lineage toolbar">
    <span className="ssis-props-header-lines">
      <span className="pane-title">Column Lineage</span>
      {binding && <span className="ssis-lineage-package"><PanePackageName pane="columnLineage" packageId={binding.packageId} /></span>}
    </span>
    {onRequestClose && <button
      type="button"
      className="ui-button icon-button"
      aria-label="Close Column Lineage"
      title="Close Column Lineage"
      onClick={onRequestClose}
    >
      <Icon name="close" />
    </button>}
    <PaneMenuButton workspace="ssis" pane="columnLineage" />
  </div> : <div className="ssis-lineage-tab-bar" role="toolbar" aria-label="Column Lineage toolbar">
    {binding
      ? <div className="ssis-lineage-package"><Icon name="ssis-package" /><PanePackageName pane="columnLineage" packageId={binding.packageId} /></div>
      : <span className="ssis-lineage-package" />}
    <PaneMenuButton workspace="ssis" pane="columnLineage" />
  </div>

  if (!binding) {
    return <><PaneKeyboard pane="columnLineage" /><section className="ssis-column-lineage-pane" aria-label="Column Lineage" tabIndex={-1}>
      {header}
      <EmptyState
        className="ssis-column-lineage-empty"
        icon="type-hierarchy"
        title="No Data Flow active"
        detail="Open a Data Flow Task to trace columns and review diagnostics."
      />
    </section></>
  }
  return <><PaneKeyboard pane="columnLineage" /><section className="ssis-column-lineage-pane" aria-label="Column Lineage" data-ssis-package-id={binding.packageId} tabIndex={-1}>
    {header}
    <ColumnLineagePanel
      taskKey={binding.taskKey ?? binding.ownerKey}
      unread={binding.unread}
      components={binding.components}
      tracesByLineageId={binding.tracesByLineageId}
      diagnostics={binding.diagnostics}
      activeLineageId={binding.activeLineageId}
      selectedComponentId={binding.selectedComponentId}
      onSelectLineage={binding.onSelectLineage}
      onFocusComponent={binding.onFocusComponent}
      propagationPlan={binding.propagationPlan ?? null}
      {...(binding.onOpenPropagationDrawer ? { onOpenPropagationDrawer: binding.onOpenPropagationDrawer } : {})}
      {...(binding.onDismissPropagationBanner ? { onDismissPropagationBanner: binding.onDismissPropagationBanner } : {})}
    />
  </section></>
}
