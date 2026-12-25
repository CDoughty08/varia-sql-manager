import Icon from '../Icon'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'

/** Opens Plan History: by name beside a plan document's views, as a tool of a query's plan toolbar (`tool`). */
export default function PlanHistoryButton({ tool = false }: { readonly tool?: boolean }) {
  const { commands, retainedPlans } = useWorkbench()
  const count = useServiceSelector(retainedPlans, snapshot => snapshot.entries.length)
  const label = `Plan history (${count})`, open = () => void commands.execute('window.planHistory', undefined, 'toolbar')
  return tool
    ? <button type="button" className="icon-button" aria-label={label} title={label} onClick={open}><Icon name="plan-history" /></button>
    : <button type="button" onClick={open}>{label}</button>
}
