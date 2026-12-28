import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { motion } from '../../../shared/theme/metrics'
import { browserTimers } from '../core/timers'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { useQueryPromptWaiting, useUnsentRunWaiting } from '../query-prompts'
import { checkingRun } from './query-status'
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

/** How the tab's run looks (`useRunLook`). */
export interface RunLook {
  /** Something of the run is to be seen: that it runs, or what it waits for. */
  readonly shown: boolean
  /** It is to be seen running: Cancel's color and time, the status bars' running color, the output's status line, the tab's mark. */
  readonly running: boolean
  /** What the run is shown waiting for, before it is seen running: a prompt's answer, or the checks around it. */
  readonly waiting?: string
}

/** The prompt a run last showed, and when it was answered. */
interface Prompted { readonly run: string; readonly words: string; readonly answeredAt?: number }

/**
 * How the tab's run looks. Its signs wait as a loading placeholder does (`--varia-motion-delay`), so a quick query never
 * flashes them: that it runs shows once it has run that long since it was sent, and that it is checked once that has taken
 * as long. A prompt that asks something, and pressing Cancel, show at once. A run that was seen waiting keeps that quiet look
 * until it is seen running, so an answered prompt goes straight to a quick query's outcome. Only the look waits: Cancel
 * works and the bar's controls refuse input from the start.
 */
export function useRunLook(tabId: string): RunLook {
  const { queries } = useWorkbench()
  const askedAt = useServiceSelector(queries, snapshot => {
    const running = snapshot[tabId]?.running
    return running && (running.requestedAt ?? running.startedAt)
  })
  // A re-attach asks for a job that started before it.
  const sentAt = useServiceSelector(queries, snapshot => {
    const running = snapshot[tabId]?.running
    return running && !running.gated ? Math.max(running.requestedAt ?? 0, running.startedAt) : undefined
  })
  const canceling = useCanceling(tabId), unsent = useUnsentRunWaiting(tabId)
  const asking = !!useQueryPromptWaiting(tabId) && unsent !== undefined
  const run = askedAt === undefined ? undefined : `${askedAt} ${tabId}`
  const [last, setLast] = useState<Prompted>()
  const prompted = last && last.run === run ? last : undefined
  // Set while rendering, so that no frame is drawn between a prompt's answer and what is shown after it.
  if (asking) { if (prompted?.words !== unsent || prompted.answeredAt !== undefined) setLast({ run: run!, words: unsent }) }
  else if (prompted) { if (prompted.answeredAt === undefined) setLast({ ...prompted, answeredAt: Date.now() }) }
  else if (last) setLast(undefined)
  const longAsked = useLongEnough(askedAt), longSent = useLongEnough(sentAt), longAnswered = useLongEnough(prompted?.answeredAt)
  if (askedAt === undefined) return { shown: false, running: false }
  if (sentAt !== undefined && (canceling || longSent)) return { shown: true, running: true }
  const waiting = asking ? unsent
    : prompted ? (sentAt === undefined ? longAnswered : sentAt - (prompted.answeredAt ?? sentAt) >= motion.delay.ms) ? checkingRun : prompted.words
      : (sentAt === undefined ? longAsked : sentAt - askedAt >= motion.delay.ms) ? checkingRun : undefined
  return { shown: waiting !== undefined, running: false, waiting }
}

/** Whether the tab has a run of which nothing is to be seen yet. A bar marks itself with it (`data-run-starting`), so that
 *  the controls the run turned off do not gray before its other signs show (styles.css). */
export function useRunStarting(tabId: string): boolean {
  const { queries } = useWorkbench()
  const running = useServiceSelector(queries, snapshot => !!snapshot[tabId]?.running), { shown } = useRunLook(tabId)
  return running && !shown
}

/** The same for the output, which a run changes only once it is sent, also after a prompt or checks that were seen. */
export function useOutputStarting(tabId: string): boolean {
  const { queries } = useWorkbench()
  const sent = useServiceSelector(queries, snapshot => { const running = snapshot[tabId]?.running; return !!running && !running.gated })
  const { running } = useRunLook(tabId)
  return sent && !running
}

/** What a surface says of the tab's runs: while one is only `starting`, what it said before (nothing, the first time), so
 *  that a quick run changes it once, to its outcome. */
export function useSaidBefore<T>(tabId: string, starting: boolean, saying: T): T | undefined {
  const said = useRef<{ readonly tabId: string; readonly saying: T }>(undefined)
  useLayoutEffect(() => { if (!starting) said.current = { tabId, saying } })
  return !starting ? saying : said.current?.tabId === tabId ? said.current.saying : undefined
}
