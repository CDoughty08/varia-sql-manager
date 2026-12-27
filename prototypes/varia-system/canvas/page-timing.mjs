// Runs the fixed paths and writes frame-times.json. In the workflow each path runs once for a second, only to see that the
// script ends. With --by-hand it runs for real: five rounds of 10 seconds each, in a maximized window on the real screen.
import { writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { app, powerMonitor, powerSaveBlocker, screen } from 'electron'

const byHand = process.env.VARIA_PROOF_BY_HAND === '1'
const rounds = byHand ? 5 : 1, seconds = byHand ? 10 : 1, attempts = 5
const paths = ['pan', 'pan from afar', 'zoom']
// Only a small square moves in these. Frames that are lost without the canvas do not come from it, so by hand that one
// runs at the start and at the end of each round.
const withoutCanvas = 'a square without the canvas', controls = ['a square over the still graph', withoutCanvas]
const plan = [...controls.map(path => ({ steps: 500, path })), ...(byHand ? [500, 100, 1000] : [500]).flatMap(steps => paths.map(path => ({ steps, path }))), ...byHand ? [{ steps: 500, path: withoutCanvas }] : []]

// Set before the first real run, and judged without a look at the frame times: a run counts as disturbed, and is made
// again, if other programs used more than this part of the processor, or if the window was not in front all the time.
export const limits = { others: 0.25, othersInOneSecond: 0.5 }
/** Why a run does not count, or nothing. It is only given what happened around the run. */
export const disturbed = ({ before, during, peak, blurred, hidden, locked }) => [
  before > limits.others && 'the processor was busy just before', during > limits.others && 'the processor was busy during the run', peak > limits.othersInOneSecond && 'the processor was very busy for a second',
  blurred && 'another window came to the front', hidden && 'the window was hidden', locked && 'the screen was locked'
].filter(Boolean).join(', ')

const sum = list => list.reduce((total, value) => total + value, 0)
const round = (value, digits = 1) => Number(value.toFixed(digits))
const wait = ms => new Promise(done => setTimeout(done, ms))

/** The part of all processor cores that programs other than this one used between two looks. */
function look() {
  const cores = cpus().map(core => core.times)
  return { idle: sum(cores.map(times => times.idle)), all: sum(cores.flatMap(times => Object.values(times))), own: sum(app.getAppMetrics().map(({ cpu }) => cpu.cumulativeCPUUsage ?? 0)) * 1000 }
}
const othersBetween = (a, b) => Math.max(0, (b.all - b.idle - (a.all - a.idle) - (b.own - a.own)) / (b.all - a.all || 1))

/** Middle, slowest 1 % and longest, and the frames that took longer than one refresh. Times come in steps of a refresh, so half of one more is the line between one and two. */
export function summarize(times, refresh) {
  const gaps = times.slice(1).map((time, at) => time - times[at]), sorted = gaps.toSorted((a, b) => a - b)
  if (!gaps.length) return { frames: 0 }
  return { frames: gaps.length, middle: round(sorted[sorted.length >> 1], 2), slowest1: round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.99) - 1)], 2), longest: round(sorted.at(-1), 2), long: gaps.filter(gap => gap > refresh * 1.5).length }
}

/** Collects what the browser itself writes down about its frames. The page only knows when it was asked for a frame, not whether that frame reached the screen. */
async function traced(contents, path, length, hold = 0) {
  const { debugger: tools } = contents, events = []
  let ended
  const listen = (_event, method, { value } = {}) => { if (method === 'Tracing.dataCollected') events.push(...value); else if (method === 'Tracing.tracingComplete') ended() }
  if (!tools.isAttached()) tools.attach('1.3')
  tools.on('message', listen)
  await tools.sendCommand('Tracing.start', { transferMode: 'ReportEvents', traceConfig: { recordMode: 'recordUntilFull', includedCategories: ['cc', 'benchmark', 'viz', 'blink.user_timing'] } })
  const result = await contents.executeJavaScript(`window.proof.measure(window.proof.canvas, ${JSON.stringify(path)}, ${length}, ${hold})`)
  const complete = new Promise(done => { ended = done })
  await tools.sendCommand('Tracing.end')
  await complete
  tools.off('message', listen)
  const mark = name => events.findLast(event => event.name === name)?.ts
  const start = mark('proof-start'), end = mark('proof-end')
  if (!start || !end) throw new Error('The trace has no start or no end.')
  const within = events.filter(({ ts }) => ts >= start && ts <= end)
  return {
    result,
    shown: within.filter(({ name, ph }) => name === 'SwapEndToPresentationCompositorFrame' && ph === 'e').map(({ ts }) => ts / 1000).toSorted((a, b) => a - b),
    dropped: within.filter(({ name, ph, args }) => name === 'PipelineReporter' && ph === 'b' && args.frame_reporter?.state === 'STATE_DROPPED').length
  }
}

export async function timePage({ open, load }) {
  const isLocked = () => powerMonitor.getSystemIdleState(60) === 'locked'
  if (byHand && isLocked()) throw new Error('The screen is locked. The frame times need a real window on a screen that is on.')
  const awake = byHand ? powerSaveBlocker.start('prevent-display-sleep') : undefined
  const window = await open({ steps: 100 })
  let blurred = false, hidden = false
  if (byHand) { window.maximize(); window.focus(); window.on('blur', () => { blurred = true }); for (const event of ['hide', 'minimize']) window.on(event, () => { hidden = true }) }
  const page = window.webContents, runs = []
  await page.executeJavaScript('window.proof.idle(60)')
  const { displayFrequency, size, scaleFactor } = screen.getDisplayMatching(window.getBounds())
  const machine = { processor: cpus()[0]?.model.trim(), cores: cpus().length, ...await page.executeJavaScript('window.proof.graphics()'), screen: size, scaleFactor, displayFrequency, electron: process.versions.electron, chrome: process.versions.chrome }
  // How long one refresh takes, from a page that does nothing.
  const quiet = await page.executeJavaScript('window.proof.frames(240)'), refresh = summarize(quiet, 1e9).middle
  console.log(`${machine.graphics}, ${size.width} x ${size.height} at ${displayFrequency} Hz, one refresh is ${refresh} ms, canvas ${machine.width} x ${machine.height}`)

  // One frame is held up on purpose. If the script did not see it, a clean result would mean nothing.
  const held = await traced(page, 'pan', 1, 100), heldPage = summarize(held.result.times, refresh), heldScreen = summarize(held.shown, refresh)
  console.log(`One frame held up for 100 ms: the page saw ${heldPage.long} long frames, the longest ${heldPage.longest} ms, and the screen ${heldScreen.long ?? 'nothing'}, the longest ${heldScreen.longest ?? 'nothing'} ms`)

  for (let number = 1; number <= rounds; number++) for (const { steps, path } of plan) for (let attempt = 1; attempt <= attempts; attempt++) {
    // The page starts anew each time, so nothing is ready from the run before.
    const opened = await load(window, steps)
    if (byHand) { window.focus(); page.focus(); await wait(1000) }
    blurred = byHand && !window.isFocused(); hidden = false
    const first = look()
    if (byHand) await wait(2000)
    const before = look(), seen = [before]
    const timer = setInterval(() => { seen.push(look()) }, 1000)
    const { result, shown, dropped } = await traced(page, path, seconds)
    clearInterval(timer)
    const after = look(), parts = seen.slice(1).map((next, at) => othersBetween(seen[at], next))
    const around = { before: othersBetween(first, before), during: othersBetween(before, after), peak: Math.max(0, ...parts), blurred, hidden, locked: byHand && isLocked() }
    const reason = byHand ? disturbed(around) : ''
    const isControl = controls.includes(path), late = result.waiting.reduce(({ now, most }, texts) => ({ now: texts ? now + 1 : 0, most: Math.max(most, texts ? now + 1 : 0) }), { now: 0, most: 0 }).most
    const work = result.work.toSorted((a, b) => a - b)
    const run = {
      round: number, attempt, steps, path, counts: !reason, ...reason && { reason }, opened: round(opened, 0), page: summarize(result.times, refresh), screen: summarize(shown, refresh), dropped,
      ...!isControl && { work: { middle: round(work[work.length >> 1], 2), slowest1: round(work[Math.ceil(work.length * 0.99) - 1], 2), longest: round(work.at(-1), 2) }, textsMissing: Math.max(...result.waiting), textsMissingFrames: late },
      draws: result.draws, canvases: result.canvases, still: result.still,
      others: { before: round(around.before * 100), during: round(around.during * 100), peak: round(around.peak * 100) }, times: result.times.map(time => round(time - result.times[0], 2)), shown: shown.map(time => round(time - shown[0], 2))
    }
    runs.push(run)
    console.log(line(run))
    if (!reason) break
  }
  window.destroy()
  if (awake !== undefined) powerSaveBlocker.stop(awake)
  writeFileSync(join(process.env.VARIA_PROOF_OUT, 'frame-times.json'), JSON.stringify({ limits, seconds, refresh, machine, runs }))

  const good = (path, steps = 500) => runs.filter(run => run.counts && run.path === path && run.steps === steps)
  const cases = [
    { name: 'the script ends and writes its file', passed: paths.every(path => runs.some(run => run.path === path && run.page.frames > 0)) },
    { name: 'each frame of a run drew the canvas', passed: runs.every(run => !run.work || run.draws >= run.times.length - 1), detail: runs.map(run => `${run.draws} of ${run.times.length}`).join(', ').slice(0, 300) },
    { name: 'the camera moves in each frame of a run', passed: runs.every(run => !run.work || run.still === 0), detail: runs.map(run => `${run.path}: ${run.still} still`).join(', ').slice(0, 300) },
    { name: 'a control draws nothing, and one of them has no canvas on its page', passed: controls.every(path => runs.some(run => run.path === path)) && runs.filter(run => controls.includes(run.path)).every(run => !run.draws && run.canvases === (run.path === withoutCanvas ? 0 : 1)), detail: runs.filter(run => controls.includes(run.path)).map(run => `${run.path}: ${run.draws} draws, ${run.canvases} canvases`).join(', ').slice(0, 300) }
  ]
  // Where no real screen is attached the browser may report nothing about it. 100 ms can be seen as five refreshes of 16.7
  // ms, which is 83, so the limit leaves room for one refresh less.
  cases.push({ name: 'a frame that is held up on purpose is seen', passed: heldPage.long > 0 && heldPage.longest >= 75 && (byHand ? heldScreen.long > 0 : !heldScreen.frames || heldScreen.longest > refresh), detail: `${heldPage.longest} ms in the page, ${heldScreen.longest ?? 'nothing'} on the screen` })
  if (byHand) {
    const pans = [...good('pan'), ...good('pan from afar')], bad = pans.filter(run => run.page.long || run.screen.long || run.dropped)
    cases.push({ name: 'panning 500 steps drops no frame', passed: pans.length === rounds * 2 && !bad.length, detail: `${pans.length} runs that count, ${bad.length} of them with a dropped frame` })
    cases.push({ name: 'the zoom over 500 steps is written down', passed: good('zoom').length === rounds, detail: `${good('zoom').length} runs that count` })
  }
  return cases
}

const part = ({ middle, slowest1, longest, long }) => `${middle} / ${slowest1} / ${longest} / ${long}`
const line = run => `| ${run.round}${run.attempt > 1 ? ` again ${run.attempt - 1}` : ''} | ${run.path === withoutCanvas ? '' : run.steps} | ${run.path} | ${run.page.frames} | ${part(run.page)} | ${run.screen.frames ? part(run.screen) : 'nothing'} | ${run.dropped} | ${run.work ? `${run.work.middle} / ${run.work.slowest1} / ${run.work.longest}` : ''} | ${run.work ? `${run.textsMissing}, ${run.textsMissingFrames}` : ''} | ${run.others.before} / ${run.others.during} / ${run.others.peak} | ${run.counts ? 'yes' : `no: ${run.reason}`} |`
