import { commandDescriptor } from '../../../../shared/commands/catalog'
import { useWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import type { MonitorState } from '../ActivityMonitorService'
import type { SessionRows } from './useSessionRows'

const plans = [
  { action: 'viewLivePlan', label: 'Live Plan', title: 'View Live Plan (sys.dm_exec_query_statistics_xml) for the selected session' },
  { action: 'viewCachedPlan', label: 'Cached Plan', title: 'View Cached Plan (sys.dm_exec_query_plan) for the selected session' }
] as const
/** A plan command's icon, the same in every toolbar and menu. */
export const planIcon = (action: 'viewLivePlan' | 'viewCachedPlan') => commandDescriptor(`activity.${action}`).icon!

/** Live Plan and Cached Plan for the row selected in a pane's grid; while they cannot run, their tooltips say what to do. */
export default function PlanTools({ state, rows }: { readonly state: MonitorState; readonly rows: SessionRows }) {
  const { activity } = useWorkbench()
  const why = activity.stoppedReason(state.id) ?? (rows.hasSelection ? undefined : 'Select a session first.')
  return <>
    {plans.map(({ action, label, title }) => <button key={action} type="button" className="activity-tool" disabled={!!why || !!state.planBusy}
      onMouseDown={event => event.preventDefault()} onClick={() => rows.rows.run(action)} title={why ? `${title}\n${why}` : title}>
      <Icon name={planIcon(action)} /><span>{label}</span>
    </button>)}
  </>
}
