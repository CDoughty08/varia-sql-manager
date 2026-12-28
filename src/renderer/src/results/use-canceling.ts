import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'

/** Whether the tab's run was asked to stop and has not ended yet (`RunningQuery.canceling`). `queryId` names one run: an
 *  estimate can be running, and stopping, while the results shown are of the run before it. */
export function useCanceling(tabId: string, queryId?: string): boolean {
  const { queries } = useWorkbench()
  return useServiceSelector(queries, snapshot => {
    const running = snapshot[tabId]?.running
    return !!running?.canceling && (queryId === undefined || running.queryId === queryId)
  })
}
