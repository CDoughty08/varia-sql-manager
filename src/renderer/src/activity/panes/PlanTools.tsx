import { useWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import type { MonitorState } from '../ActivityMonitorService'
import type { SessionRows } from './useSessionRows'

const plans = [
  { action: 'viewLivePlan', label: 'Live Plan', icon: 'execution-plan', title: 'View Live Plan (sys.dm_exec_query_statistics_xml) for the selected session' },
  { action: 'viewCachedPlan', label: 'Cached Plan', icon: 'file-code', title: 'View Cached Plan (sys.dm_exec_query_plan) for the selected session' }
] as const

/** Live Plan and Cached Plan for the row selected in a pane's grid; while they cannot run, their tooltips say what to do. */
export default function PlanTools({ state, rows }: { readonly state: MonitorState; readonly rows: SessionRows }) {
  const { activity } = useWorkbench()
  const why = activity.stoppedReason(state.id) ?? (rows.hasSelection ? undefined : 'Select a session first.')
  return <>
    {plans.map(({ action, label, icon, title }) => <button key={action} type="button" className="activity-tool" disabled={!!why || !!state.planBusy}
      onMouseDown={event => event.preventDefault()} onClick={() => rows.rows.run(action)} title={why ? `${title}\n${why}` : title}>
      <Icon name={icon} /><span>{label}</span>
    </button>)}
  </>
}
