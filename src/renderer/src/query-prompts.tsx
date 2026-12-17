import type { RefObject } from 'react'
import { QueryCostPrompt, useTabCostPrompt } from './BigQueryCostPrompt'
import { QueryRunModePrompt, useTabRunModePrompt } from './dialogs/MultiExecuteDialog'
import { QuerySafetyPrompt, useTabSafetyPrompt } from './safety/SafetyGuardDialog'

/**
 * What this query's run is waiting for, if it waits at one of its own prompts (docs/popout-windows.md, Query output
 * travels with its tab): the label of the tab's mark, and while it is set the query's editor and output wait, inert,
 * behind the prompt. A run asks for safety confirmation first, then its Run Mode or its cost.
 */
export function useQueryPromptWaiting(tabId: string): string | undefined {
  const safety = useTabSafetyPrompt(tabId)
  const runMode = useTabRunModePrompt(tabId)
  const cost = useTabCostPrompt(tabId)
  return safety ? 'Waiting for safety confirmation' : runMode ? 'Waiting for Run Mode choice' : cost ? 'Waiting for cost confirmation' : undefined
}

/** A query's own prompts, drawn over its editor and output in its `.query-split-host` (`host`). */
export function QueryPrompts({ tabId, name, host, place }: { readonly tabId: string; readonly name: string; readonly host: RefObject<HTMLElement | null>; readonly place?: string }) {
  return <>
    <QuerySafetyPrompt tabId={tabId} name={name} host={host} place={place} />
    <QueryRunModePrompt tabId={tabId} name={name} host={host} place={place} />
    <QueryCostPrompt tabId={tabId} name={name} host={host} place={place} />
  </>
}
