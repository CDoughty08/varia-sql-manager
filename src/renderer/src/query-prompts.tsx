import type { RefObject } from 'react'
import { QueryCostPrompt, useTabCostPrompt } from './BigQueryCostPrompt'
import { useServiceSelector, useWorkbench } from './core/WorkbenchContext'
import { QueryRunModePrompt, useTabRunModePrompt } from './dialogs/MultiExecuteDialog'
import { checkingRun } from './results/query-status'
import { QuerySafetyPrompt, useTabSafetyPrompt } from './safety/SafetyGuardDialog'

function useTabPrompts(tabId: string) {
  const safety = useTabSafetyPrompt(tabId)
  const runMode = useTabRunModePrompt(tabId)
  const cost = useTabCostPrompt(tabId)
  return { safety, runMode, cost }
}

/**
 * What this query's run is waiting for, if it waits at one of its own prompts (docs/popout-windows.md, Query output
 * travels with its tab): the label of the tab's mark, and while it is set the query's editor and output wait, inert,
 * behind the prompt. A run asks for safety confirmation first, then its Run Mode or its cost.
 */
export function useQueryPromptWaiting(tabId: string): string | undefined {
  const { safety, runMode, cost } = useTabPrompts(tabId)
  return safety ? 'Waiting for safety confirmation' : runMode ? 'Waiting for Run Mode choice' : cost ? 'Waiting for cost confirmation' : undefined
}

/** What a reserved run waits for while nothing of it has been sent, a prompt's answer or the checks around it (`checkingRun`):
 *  the bars then show no running color or time. A cost prompt can also open beside a run that was sent, which goes on running. */
export function useUnsentRunWaiting(tabId: string): string | undefined {
  const { queries } = useWorkbench()
  const waiting = useQueryPromptWaiting(tabId)
  const unsent = useServiceSelector(queries, snapshot => !!snapshot[tabId]?.running?.gated)
  return unsent ? waiting ?? checkingRun : undefined
}

/** A query's own prompts, drawn over its editor and output in its `.query-split-host` (`host`). */
export function QueryPrompts({ tabId, name, host, place }: { readonly tabId: string; readonly name: string; readonly host: RefObject<HTMLElement | null>; readonly place?: string }) {
  // An estimate for a previous result can come back while a new run asks for safety or Run Mode. Draw only
  // the prompt the tab names, so clicks and keyboard focus agree. Keep idle presenters mounted so their
  // queues know where this tab is visible before deciding whether to notify the user.
  const { safety, runMode, cost } = useTabPrompts(tabId)
  return <>
    <QuerySafetyPrompt tabId={tabId} name={name} host={host} place={place} />
    {(!runMode || !safety) && <QueryRunModePrompt tabId={tabId} name={name} host={host} place={place} />}
    {(!cost || !safety && !runMode) && <QueryCostPrompt tabId={tabId} name={name} host={host} place={place} />}
  </>
}
