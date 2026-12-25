import type { ComponentProps } from 'react'
import Icon from '../Icon'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import EmptyState, { type EmptyAction } from '../kit/EmptyState'

/** Opens Plan History: by name beside a plan document's views, as a tool of a query's plan toolbar (`tool`). */
export default function PlanHistoryButton({ tool = false }: { readonly tool?: boolean }) {
  const { label, run } = usePlanHistory()
  return tool
    ? <button type="button" className="icon-button" aria-label={label} title={label} onClick={run}><Icon name="plan-history" /></button>
    : <button type="button" onClick={run}>{label}</button>
}

/** The empty view of a query's plan that is not drawn: its toolbar is away, so Plan History, which may keep a copy, is here. */
export function PlanHistoryEmptyState({ actions = [], ...view }: ComponentProps<typeof EmptyState>) {
  return <EmptyState {...view} actions={[...actions, usePlanHistory()]} />
}

function usePlanHistory(): EmptyAction {
  const { commands, retainedPlans } = useWorkbench()
  const count = useServiceSelector(retainedPlans, snapshot => snapshot.entries.length)
  return { label: `Plan history (${count})`, run: () => void commands.execute('window.planHistory', undefined, 'toolbar') }
}
