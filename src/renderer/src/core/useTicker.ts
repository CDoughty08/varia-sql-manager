import { useEffect, useState } from 'react'
import { browserTimers } from './timers'

/** The time, re-rendering at `intervalMs` while `running`: elapsed times in the output pane and query status bar. `since` is
 *  when what is timed started: the ticks then come on its whole intervals, so every clock of one run changes together. */
export function useTicker(running: boolean, intervalMs = 1000, since?: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    let handle: unknown
    const tick = () => {
      const at = Date.now()
      setNow(at)
      handle = browserTimers.setTimeout(tick, since === undefined || at < since ? intervalMs : intervalMs - (at - since) % intervalMs)
    }
    tick()
    return () => browserTimers.clearTimeout(handle)
  }, [running, intervalMs, since])
  return now
}
