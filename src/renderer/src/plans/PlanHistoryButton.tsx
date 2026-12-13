import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'

export default function PlanHistoryButton() {
  const { commands, retainedPlans } = useWorkbench()
  const count = useServiceSelector(retainedPlans, snapshot => snapshot.entries.length)
  return <button type="button" onClick={() => void commands.execute('window.planHistory', undefined, 'toolbar')}>Plan history ({count})</button>
}
