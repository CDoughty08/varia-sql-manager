import { requestFrame } from './windows'

/**
 * Runs `callback` on the next animation frame of any open workbench window, or after 50 ms when frames are throttled: a
 * hidden window (the smoke tests') gets about one frame a second, which would hold every grid update back that long.
 * Returns a cancel function.
 */
export function nextFrame(callback: () => void): () => void {
  let done = false
  const run = () => { if (done) return; done = true; clearTimeout(timer); callback() }
  const timer = setTimeout(run, 50)
  requestFrame(run)
  return () => { done = true; clearTimeout(timer) }
}
