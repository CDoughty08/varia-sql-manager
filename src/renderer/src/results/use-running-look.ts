import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { motion } from '../../../shared/theme/metrics'
import { browserTimers } from '../core/timers'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { useQueryPromptWaiting } from '../query-prompts'
import { useCanceling } from './use-canceling'

/** Whether what began at `since` has gone on for as long as a loading placeholder waits (`--varia-motion-delay`). */
export function useLongEnough(since: number | undefined): boolean {
  const [due, setDue] = useState<number>()
  useEffect(() => {
    if (since === undefined) return
    const wait = Math.min(motion.delay.ms, since + motion.delay.ms - Date.now())
    // The time can pass between the render and here (a slow commit), and nothing else would render it.
    if (wait <= 0) { setDue(since); return }
    const handle = browserTimers.setTimeout(() => setDue(since), wait)
    return () => browserTimers.clearTimeout(handle)
  }, [since])
  return since !== undefined && (due === since || Date.now() - since >= motion.delay.ms)
}

/**
 * Whether the tab's run is to be seen running: Cancel's word, color and time, the status bars' running color, the output's
 * status line, the tab's mark. It waits as a loading placeholder does (`--varia-motion-delay`, counted from when the run was
 * asked for), so a quick query never flashes them. Only the look waits: Cancel works and the bar's controls refuse input
 * from the start. Pressing Cancel, or a prompt that asks something, shows at once.
 */
export function useRunningLook(tabId: string): boolean {
  const { queries } = useWorkbench()
  const askedAt = useServiceSelector(queries, snapshot => {
    const running = snapshot[tabId]?.running
    return running && (running.requestedAt ?? running.startedAt)
  })
  const canceling = useCanceling(tabId), asking = !!useQueryPromptWaiting(tabId)
  const long = useLongEnough(askedAt)
  return askedAt !== undefined && (canceling || asking || long)
}

/** Whether the tab's run has started but is not to be seen running yet. A bar marks itself with it (`data-run-starting`), so
 *  that the controls the run turned off do not gray before its other signs show (styles.css). */
export function useRunStarting(tabId: string): boolean {
  const { queries } = useWorkbench()
  const running = useServiceSelector(queries, snapshot => !!snapshot[tabId]?.running), shown = useRunningLook(tabId)
  return running && !shown
}

/** What a surface says of the tab's runs: while one is only `starting`, what it said before (nothing, the first time), so
 *  that a quick run changes it once, to its outcome. */
export function useSaidBefore<T>(tabId: string, starting: boolean, saying: T): T | undefined {
  const said = useRef<{ readonly tabId: string; readonly saying: T }>(undefined)
  useLayoutEffect(() => { if (!starting) said.current = { tabId, saying } })
  return !starting ? saying : said.current?.tabId === tabId ? said.current.saying : undefined
}
