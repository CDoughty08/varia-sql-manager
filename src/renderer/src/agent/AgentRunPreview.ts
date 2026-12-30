// Job Activity Monitor has one drawer. A list sample supplies the last outcome for free. Only an
// explicit Current run or a previously inspected occurrence absent from the list needs agent.history.
import { agentHistoryProbe as probe, parseHistoryRunKey, type HistoryRunKey } from '../../../shared/agent/history'
import { runIsInProgress, type JobHistoryStep } from '../../../shared/agent/job-history'
import { agentJobsProbe } from '../../../shared/agent/jobs'
import { liveProbes } from '../../../shared/live/catalog'
import { limits } from '../../../shared/ipc/wire/protocol'
import type { AppliedTick, LiveHandle, LiveTable } from '../live/LiveService'
import { fixedDetail, sampleTable } from './AgentRunService'
import { cells, jobHistoryText, runOf } from './JobHistoryService'

export interface DrawerPreview {
  readonly run?: HistoryRunKey
  readonly steps: readonly JobHistoryStep[]
  readonly truncated?: boolean
  readonly running?: boolean
  readonly idle?: boolean
  readonly note?: string
  readonly error?: string
}

const last = liveProbes[agentJobsProbe].tables![1]
const columns = Object.fromEntries(last.columns.map((column, index) => [column.id, index]))
const jobs = liveProbes[probe].tables![2]
const jobId = jobs.columns.findIndex(column => column.id === 'jobId')
const running = jobs.columns.findIndex(column => column.id === 'jobRunning')
const unavailable = 'This run could not be verified in SQL Server Agent history.'
const cut = 'The history limit prevented verification of this run.'

/** The grid and message share one immutable sample. A new list result cannot move either one. */
export async function lastRunPreview(table: LiveTable, job: string): Promise<DrawerPreview> {
  const count = Math.min(table.descriptor.rowsAvailable, last.rowCap!)
  const cols = last.columns.length
  const page = count ? await table.handle.getWindow(0, count, { colStart: 0, colEnd: cols, display: false }) : undefined
  if (page && (page.text.length !== page.count * cols || page.flags.some(flag => (flag & ~1) !== 0))) return { steps: [], error: cut }
  const steps: JobHistoryStep[] = []
  const instances = new Set<number>()
  let run: HistoryRunKey | undefined
  for (let row = 0; page && row < page.count; row++) {
    const cell = (name: string) => {
      const index = row * cols + columns[name]
      return page.flags[index] & 1 ? '' : page.text[index] ?? ''
    }
    const key = parseHistoryRunKey(`${job}:${cell('runInstance')}`)
    const id = cell('runStep')
    if (!key || instances.has(key.instance) || !/^\d+$/.test(id) || Number(id) > 2147483647
      || (Number(id) === 0 && (run || !cell('runOutcome') || cell('runTone') === 'running')))
      return { steps: [], error: unavailable }
    if (Number(id) === 0) run = key
    instances.add(key.instance)
    steps.push({
      instance: key.instance, stepId: Number(id), name: cell('runStepName'), outcome: cell('runOutcome'),
      started: cell('runStarted'), duration: cell('runDuration'), message: cell('runMessage'), tone: cell('runTone'), retries: 0
    })
  }
  const truncated = !!table.descriptor.truncated || steps.length !== table.descriptor.rowsAvailable
  return { steps, truncated, run: truncated ? undefined : run }
}

/** Read job id and running flag from the sample that grouped the runs. Filtered jobs may
 * not be in the monitor's grid. A timestamp, a start request and the latest outcome prove nothing. */
async function jobRunning(table: LiveTable, job: string): Promise<string | undefined> {
  const count = Math.min(table.descriptor.rowsAvailable, jobs.rowCap!)
  for (let first = 0; first < count; first += limits.worker.windowRows) {
    const n = Math.min(limits.worker.windowRows, count - first)
    const page = await table.handle.getWindow(first, n, { colStart: jobId, colEnd: running + 1, display: false })
    const width = running - jobId + 1
    if (page.count !== n || page.text.length !== page.count * width || page.flags.some(flag => (flag & ~1) !== 0)) return
    for (let row = 0; row < page.count; row++) {
      if (page.text[row * width]?.toLowerCase() === job) return page.text[row * width + width - 1]
    }
  }
}

/** Discover the first step key, then use the same exact membership proof as a fixed tab. The
 * discovery key alone never enables Open in tab. Dispose as soon as a terminal sample is accepted. */
export function watchRunPreview(handle: LiveHandle, job: string, requested: HistoryRunKey | undefined,
  discover: (key: HistoryRunKey) => void, update: (preview: DrawerPreview) => void): () => void {
  let ended = false, seq = 0
  const stop = () => {
    if (ended) return
    ended = true
    stopStatus()
    ticks.dispose()
    handle.dispose()
  }
  const fail = (error: string) => {
    if (!ended) { stop(); update({ steps: [], error }) }
  }
  const status = () => {
    const snapshot = handle.getSnapshot(), history = snapshot.probes[probe]
    if (snapshot.status === 'ended' || snapshot.status === 'lost' || history?.error || snapshot.error || history?.state === 'unavailable'
      || history?.state === 'stale' || (history?.state === 'limited' && (history.reason === 'BUSY' || history.reason === 'BUDGET'))) {
      fail(snapshot.ended?.message ?? history?.error?.message ?? snapshot.error?.message ?? history?.note
        ?? (history?.state === 'stale' ? 'The run has stopped updating. Refresh to check again.' : jobHistoryText.failed))
    } else if (snapshot.waiting) update({ steps: [], note: 'Waiting for a live view to become available…' })
  }
  const read = async ({ subscriptionId, tick }: AppliedTick) => {
    const active = handle.getSnapshot().subscriptionId
    if (ended || (active && active !== subscriptionId)) return
    const error = tick.errors?.find(item => item.probe === probe)
    if (error) { fail(error.message); return }
    if (!tick.samples.some(item => item.probe === probe)) return
    const current = ++seq, args = handle.argsState?.(probe)
    if (args && args.appliedSeq !== args.seq) return
    const index = requested ? 1 : 2
    const runs = sampleTable(handle, tick, 0), other = sampleTable(handle, tick, index)
    // Discovery needs only the newest key. The subsequent fixed read validates its lower boundary.
    if (!runs || !other || other.descriptor.truncated
      || (runs.descriptor.truncated && (requested || runs.descriptor.truncated !== 'rowLimit'))) { fail(cut); return }
    const valid = () => {
      if (ended || current !== seq) return false
      const active = handle.getSnapshot().subscriptionId, revision = handle.argsState?.(probe)
      return (!active || active === subscriptionId) && revision?.seq === args?.seq && revision?.seq === revision?.appliedSeq
        && handle.table(probe, 0) === runs && handle.table(probe, index) === other
    }
    try {
      if (requested) {
        const detail = await fixedDetail({ requested, run: requested }, runs, other)
        if (!valid()) return
        if (!detail) { fail(unavailable); return }
        const running = runIsInProgress(detail.run)
        if (!running) stop()
        update({ run: detail.run.key, steps: detail.steps, running })
        return
      }
      const [flag, head] = await Promise.all([jobRunning(other, job), cells(runs, 0, 1)])
      if (!valid()) return
      const row = head.rows[0], run = row && runOf(row)
      if (head.incomplete) fail(cut)
      else if (flag === 'No') update({ steps: [], idle: true, note: 'This job is not running.' })
      else if (flag !== 'Yes') fail('The current job status is unavailable.')
      else if (!run || !runIsInProgress(run)) update({ steps: [], note: 'Waiting for the first history row' })
      else if (run.key.job !== job || row('runJobId').toLowerCase() !== job) fail(unavailable)
      else { stop(); discover(run.key) }
    } catch {
      if (valid()) fail(jobHistoryText.failed)
    }
  }
  const ticks = handle.onTick(applied => { void read(applied) })
  const stopStatus = handle.subscribe(status)
  status()
  return stop
}
