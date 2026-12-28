import { useEffect, useState } from 'react'
import { motion } from '../../../shared/theme/metrics'
import { browserTimers } from '../core/timers'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { useQueryPromptWaiting } from '../query-prompts'
import { useCanceling } from './use-canceling'

/**
 * Whether the tab's run is to be seen running: Cancel's word, color and time, the status bars' running color, the tab's
 * mark. It waits as a loading placeholder does (`--varia-motion-delay`, counted from when the run was asked for), so a quick
 * query never flashes them. Only the look waits: Cancel works and the bar's controls refuse input from the start. Pressing
 * Cancel, or a prompt that asks something, shows at once.
 */
export function useRunningLook(tabId: string): boolean {
  const { queries } = useWorkbench()
  const askedAt = useServiceSelector(queries, snapshot => {
    const running = snapshot[tabId]?.running
    return running && (running.requestedAt ?? running.startedAt)
  })
  const canceling = useCanceling(tabId), asking = !!useQueryPromptWaiting(tabId)
  const [due, setDue] = useState<number>()
  useEffect(() => {
    if (askedAt === undefined) return
    const wait = Math.min(motion.delay.ms, askedAt + motion.delay.ms - Date.now())
    if (wait <= 0) return
    const handle = browserTimers.setTimeout(() => setDue(askedAt), wait)
    return () => browserTimers.clearTimeout(handle)
  }, [askedAt])
  return askedAt !== undefined && (canceling || asking || due === askedAt || Date.now() - askedAt >= motion.delay.ms)
}
