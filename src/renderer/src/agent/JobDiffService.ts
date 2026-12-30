// Cross-Server SQL Server Agent Job Compare service (QOL-20, docs/sql-server-agent.md).
// Zero new backend RPCs: composes `actions.describe` (`dialog: 'agentJob'`) across any two connected
// Agent-capable servers (`agentPlatform()`-gated via `isFleetEligibleConnection`), computes structured
// General / Steps / Schedules / Notifications & Alerts diffs, and hands off to Copy Job to Right Server.
import type { AgentJobDocumentModel } from '../../../shared/actions/agent-job.ts'
import { isFleetEligibleConnection } from '../../../shared/agent/fleet.ts'
import { diffAgentJobs, formatJobDiffSummary, type JobDiffReport } from '../../../shared/agent/job-promote.ts'
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import { displayText } from '../../../shared/explorer/refs.ts'
import { onUnexpectedError } from '../core/errors'
import { findInWindows } from '../core/focus'
import type { NotificationService } from '../core/notifications'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { QuickInputService, QuickPickItem } from '../quickinput/QuickInputService'
import type { LiveConnection } from '../services/connections'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'

export interface JobDiffTarget {
  readonly connectionId: string
  readonly targetId?: string
  readonly serverLabel: string
  readonly environment?: string
  readonly jobName: string
}

export type JobDiffSideStatus = 'loading' | 'ready' | 'notFound' | 'error'

export interface JobDiffSideState {
  readonly target: JobDiffTarget
  readonly status: JobDiffSideStatus
  readonly model?: AgentJobDocumentModel
  readonly error?: string
  readonly stale?: boolean
}

export type JobDiffSection = 'general' | 'steps' | 'schedules' | 'notifications'
export type JobDiffStatus = 'loading' | 'ready' | 'error'

export interface JobDiffView {
  readonly id: string
  readonly left: JobDiffSideState
  readonly right: JobDiffSideState
  readonly status: JobDiffStatus
  readonly refreshing: boolean
  readonly section: JobDiffSection
  readonly selectedStepKey?: string
  readonly differencesOnly: boolean
  readonly sideBySide: boolean
  readonly ignoreWhitespace: boolean
  readonly diff?: JobDiffReport
  readonly error?: string
  readonly version: number
}

export interface JobDiffSnapshot {
  readonly views: Readonly<Record<string, JobDiffView>>
}

/** Puts the focus in a comparison: on its section's tab, or on a header button while there is nothing to compare. */
export function focusJobDiff(id: string): void {
  const root = findInWindows(`[data-agent-job-diff="${CSS.escape(id)}"]`)
  ;(root?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]:not(:disabled)') ?? root?.querySelector<HTMLElement>('button:not(:disabled)'))?.focus()
}

export interface JobDiffServiceOptions {
  readonly api: Pick<VariaApi, 'describeObject' | 'cancelObjectActions' | 'writeClipboardText'>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'update' | 'get' | 'activate'>
  readonly connections: ExternalStore<readonly LiveConnection[]> & {
    get(id: string): LiveConnection | undefined
    live(): LiveConnection[]
  }
  readonly quickInput: Pick<QuickInputService, 'show' | 'setMessage'>
  readonly notifications?: Pick<NotificationService, 'notify'>
  readonly onPromote?: (sourceConnectionId: string, sourceJobName: string, destConnectionId: string, sourceModel?: AgentJobDocumentModel, updateDestJobName?: string) => void
  readonly focus?: (id: string) => void
  readonly newId?: () => string
}

interface JobCandidatePickItem extends QuickPickItem {
  readonly connectionId: string
  readonly jobName: string
}

interface ActiveFlight {
  readonly token: number
  readonly requestIds: Set<string>
  swapped: boolean
  aborted: boolean
}

const sameNameGroup = 'Same job on other servers'
const otherJobsGroup = 'Other jobs on connected Agent servers'
/** Bounds concurrent New Job describes when the Compare picker scans a large fleet. */
export const maxPickerDescribeConcurrency = 4

async function mapConcurrent<T, R>(items: readonly T[], limit: number, signal: AbortSignal, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (!signal.aborted) {
      const idx = next++
      if (idx >= items.length) return
      results[idx] = await run(items[idx]!)
    }
  })
  await Promise.all(workers)
  return results
}

function serverLabelOf(connection: LiveConnection): string {
  return displayText(connection.displayName || connection.server)
}

function targetFromConnection(connection: LiveConnection, jobName: string): JobDiffTarget {
  return {
    connectionId: connection.id,
    ...(connection.targetId ? { targetId: connection.targetId } : {}),
    serverLabel: serverLabelOf(connection),
    ...(connection.environment ? { environment: connection.environment } : {}),
    jobName
  }
}

function tabTitleFor(left: JobDiffTarget, right: JobDiffTarget): string {
  if (left.jobName.toLowerCase() === right.jobName.toLowerCase()) {
    return `Job Diff: ${left.jobName}`
  }
  return `Job Diff: ${left.jobName} ↔ ${right.jobName}`
}

function defaultStepKey(diff: JobDiffReport | undefined, current?: string): string | undefined {
  if (!diff || diff.steps.length === 0) return undefined
  if (current && diff.steps.some(step => step.key === current)) return current
  return diff.steps.find(step => step.status !== 'same')?.key ?? diff.steps[0]?.key
}

async function settled<T>(promise: Promise<ApiResult<T>>): Promise<ApiResult<T>> {
  try { return await promise }
  catch (error) { return { ok: false, error: error instanceof Error && error.message ? error.message : 'The request failed.' } }
}

/**
 * Owns `agentJobDiff` custom documents and the Cross-Server Job Compare Quick-Picker.
 * Composes `actions.describe` (`dialog: 'agentJob'`) exclusively — zero custom backend RPCs.
 */
export class JobDiffService extends SnapshotStore<JobDiffSnapshot> implements CustomDocumentProvider, Disposable {
  readonly kind = 'agentJobDiff' as const
  readonly inSaveAll = false
  readonly saves = false
  private readonly newId: () => string
  private readonly registration: Disposable
  private readonly flights = new Map<string, ActiveFlight>()
  private nextFlightToken = 0
  private disposed = false

  constructor(private readonly o: JobDiffServiceOptions) {
    super({ views: {} })
    this.newId = o.newId ?? (() => crypto.randomUUID())
    this.registration = o.documents.registerProvider(this)
  }

  view(id: string): JobDiffView | undefined { return this.getSnapshot().views[id] }

  /** Connected SQL Servers whose engine edition passes `agentPlatform()` (Standard, Enterprise, Developer, Personal, MI). */
  eligibleConnections(): LiveConnection[] {
    return this.o.connections.live().filter(isFleetEligibleConnection)
  }

  /** Lists all job names visible to the login on a single Agent-capable connection using `actions.describe`. */
  async listJobNames(connectionId: string, signal?: AbortSignal): Promise<readonly string[]> {
    const requestId = this.newId()
    const onAbort = () => { void this.o.api.cancelObjectActions([requestId]).catch(() => {}) }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await settled(this.o.api.describeObject({ connectionId, requestId, dialog: 'agentJob', target: { kind: 'agent' } }))
      if (signal?.aborted || !result.ok || result.value.error) return []
      return result.value.agentJobDocument?.jobs ?? []
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Opens the Quick-Picker for comparing `left` with another job across connected Agent-capable servers.
   * Defaults to same-name jobs on other servers first while listing all jobs across connected Agent servers.
   */
  pickAndCompare(left: { readonly connectionId: string; readonly jobName: string }): void {
    if (this.disposed) return
    const sourceConn = this.o.connections.get(left.connectionId)
    if (!sourceConn || !isFleetEligibleConnection(sourceConn)) {
      this.o.notifications?.notify({ severity: 'warning', message: 'Connect to an Agent-capable SQL Server before comparing jobs.' })
      return
    }
    const leftLabel = serverLabelOf(sourceConn)
    const eligible = this.eligibleConnections()

    this.o.quickInput.show<JobCandidatePickItem>({
      ariaLabel: `Compare job ${left.jobName} across servers`,
      title: `Compare "${left.jobName}" (${leftLabel}) With…`,
      placeholder: 'Select a matching job on another server, or filter any job on connected Agent servers…',
      noun: 'jobs',
      sort: 'grouped',
      matchOnDescription: true,
      items: async signal => {
        const results = await mapConcurrent(eligible, maxPickerDescribeConcurrency, signal, async conn => ({
          conn,
          jobs: await this.listJobNames(conn.id, signal)
        }))
        if (signal.aborted) return []

        const sameItems: JobCandidatePickItem[] = []
        const otherItems: JobCandidatePickItem[] = []
        const needle = left.jobName.trim().toLowerCase()

        for (const { conn, jobs } of results) {
          const srv = serverLabelOf(conn)
          const env = conn.environment ? ` [${conn.environment}]` : ''
          const desc = `${srv}${env}`
          for (const name of jobs) {
            if (conn.id === left.connectionId && name.trim().toLowerCase() === needle) continue
            const isSameNameOtherServer = conn.id !== left.connectionId && name.trim().toLowerCase() === needle
            const item: JobCandidatePickItem = {
              id: `${conn.id}:${name}`,
              label: name,
              description: desc,
              icon: 'agent-job',
              group: isSameNameOtherServer ? sameNameGroup : otherJobsGroup,
              connectionId: conn.id,
              jobName: name
            }
            if (isSameNameOtherServer) sameItems.push(item)
            else otherItems.push(item)
          }
        }

        sameItems.sort((a, b) => (a.description ?? '').localeCompare(b.description ?? ''))
        otherItems.sort((a, b) => {
          const aOther = a.connectionId !== left.connectionId ? 0 : 1
          const bOther = b.connectionId !== left.connectionId ? 0 : 1
          return aOther - bOther || a.label.localeCompare(b.label) || (a.description ?? '').localeCompare(b.description ?? '')
        })

        const combined = [...sameItems, ...otherItems]
        if (sameItems.length === 0 && eligible.length < 2) {
          this.o.quickInput.setMessage({
            text: 'Connect to another Agent-capable SQL Server to compare jobs across servers, or choose another job on this server.',
            severity: 'info'
          })
        } else if (sameItems.length === 0 && combined.length > 0) {
          this.o.quickInput.setMessage({
            text: `No other connected server has a job named "${left.jobName}". Pick any job in the list to compare.`,
            severity: 'info'
          })
        }
        return combined
      },
      onDidAccept: item => {
        if (!item.connectionId || !item.jobName) return
        try {
          this.focus(this.openDiff(left, { connectionId: item.connectionId, jobName: item.jobName }))
        } catch (error) {
          this.o.notifications?.notify({ severity: 'warning', message: error instanceof Error ? error.message : 'Could not compare jobs.' })
        }
      }
    })
  }

  /** Opens a structured Cross-Server Job Compare tab for `left` and `right` and describes both via `actions.describe`. */
  openDiff(
    left: { readonly connectionId: string; readonly jobName: string },
    right: { readonly connectionId: string; readonly jobName: string }
  ): string {
    const leftConn = this.o.connections.get(left.connectionId)
    const rightConn = this.o.connections.get(right.connectionId)
    if (!leftConn || !rightConn) throw new Error('Both servers must be connected to compare jobs.')
    if (!isFleetEligibleConnection(leftConn) || !isFleetEligibleConnection(rightConn)) {
      throw new Error('Both servers must support SQL Server Agent to compare jobs.')
    }
    const leftTarget = targetFromConnection(leftConn, left.jobName)
    const rightTarget = targetFromConnection(rightConn, right.jobName)
    const doc = this.o.documents.openCustom('agentJobDiff', tabTitleFor(leftTarget, rightTarget), leftTarget.connectionId, 'msdb')
    const initial: JobDiffView = {
      id: doc.id,
      left: { target: leftTarget, status: 'loading' },
      right: { target: rightTarget, status: 'loading' },
      status: 'loading',
      refreshing: false,
      section: 'general',
      differencesOnly: false,
      sideBySide: true,
      ignoreWhitespace: false,
      version: 1
    }
    this.setView(doc.id, initial)
    void this.loadBoth(doc.id, 'initial')
    return doc.id
  }

  async refresh(id: string): Promise<void> {
    const view = this.view(id)
    if (this.disposed || !view) return
    await this.loadBoth(id, view.status === 'ready' ? 'refresh' : 'initial')
  }

  swapSides(id: string): void {
    const view = this.view(id)
    if (!view) return
    const flight = this.flights.get(id)
    if (flight) flight.swapped = !flight.swapped
    const nextLeft = view.right
    const nextRight = view.left
    const diff = nextLeft.model && nextRight.model ? diffAgentJobs(nextLeft.model, nextRight.model) : undefined
    const { diff: _staleDiff, selectedStepKey: _staleSelectedStepKey, ...baseView } = view
    this.setView(id, {
      ...baseView,
      left: nextLeft,
      right: nextRight,
      ...(diff ? { diff, selectedStepKey: defaultStepKey(diff) } : {}),
      version: view.version + 1
    })
    if (this.o.documents.get(id)) {
      try { this.o.documents.update(id, { name: tabTitleFor(nextLeft.target, nextRight.target) }) } catch (error) { onUnexpectedError(error) }
    }
  }

  setSection(id: string, section: JobDiffSection): void {
    const view = this.view(id)
    if (!view || view.section === section) return
    this.setView(id, { ...view, section })
  }

  selectStep(id: string, key: string): void {
    const view = this.view(id)
    if (!view || view.selectedStepKey === key) return
    this.setView(id, { ...view, selectedStepKey: key })
  }

  toggleDifferencesOnly(id: string): void {
    const view = this.view(id)
    if (!view) return
    this.setView(id, { ...view, differencesOnly: !view.differencesOnly })
  }

  setSideBySide(id: string, sideBySide: boolean): void {
    const view = this.view(id)
    if (!view) return
    this.setView(id, { ...view, sideBySide })
  }

  toggleIgnoreWhitespace(id: string): void {
    const view = this.view(id)
    if (!view) return
    this.setView(id, { ...view, ignoreWhitespace: !view.ignoreWhitespace })
  }

  async copyDiffSummary(id: string): Promise<boolean> {
    const view = this.view(id)
    if (!view?.diff) {
      this.o.notifications?.notify({ severity: 'warning', message: 'Job comparison is not ready yet.' })
      return false
    }
    const leftLabel = `${view.left.target.serverLabel} / ${view.left.target.jobName}`
    const rightLabel = `${view.right.target.serverLabel} / ${view.right.target.jobName}`
    const summary = formatJobDiffSummary(leftLabel, rightLabel, view.diff)
    const written = await settled(this.o.api.writeClipboardText(summary))
    if (!written.ok) {
      this.o.notifications?.notify({ severity: 'error', message: `Could not copy diff summary: ${written.error}` })
      return false
    }
    this.o.notifications?.notify({ severity: 'info', message: 'Job diff summary copied to clipboard.' })
    return true
  }

  promoteLeftToRight(id: string): void {
    const view = this.view(id)
    if (!view || !this.o.onPromote) return
    const leftConn = this.resolveLiveConnection(view.left.target)
    const rightConn = this.resolveLiveConnection(view.right.target)
    if (!rightConn) {
      this.o.notifications?.notify({ severity: 'warning', message: `Reconnect to ${view.right.target.serverLabel} before copying this job there.` })
      return
    }
    if (!leftConn && !view.left.model) {
      this.o.notifications?.notify({ severity: 'warning', message: `Reconnect to ${view.left.target.serverLabel} to read the source job.` })
      return
    }
    const updateExisting = view.right.status === 'ready'
      && !!view.right.model?.job
      && view.left.target.jobName.trim().toLowerCase() === view.right.target.jobName.trim().toLowerCase()
    try {
      this.o.onPromote(
        leftConn?.id ?? view.left.target.connectionId,
        view.left.target.jobName,
        rightConn.id,
        view.left.model,
        updateExisting ? view.right.target.jobName : undefined
      )
    } catch (error) {
      this.o.notifications?.notify({ severity: 'error', message: error instanceof Error ? error.message : 'Could not open Copy Job to Server.' })
    }
  }

  // --- CustomDocumentProvider ------------------------------------------------------------------------------------------

  save(): Promise<boolean> { return Promise.resolve(false) }
  canClose(): string | undefined { return undefined }
  revision(): number { return 0 }
  focus(id: string): void { this.o.focus?.(id) }
  follows(): boolean { return false }

  closed(id: string): void {
    this.stopFlight(id)
    if (!this.view(id)) return
    const { [id]: _removed, ...views } = this.getSnapshot().views
    this.publish({ views })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const id of [...this.flights.keys()]) this.stopFlight(id)
    this.registration.dispose()
    this.clearListeners()
  }

  // --- Internals -------------------------------------------------------------------------------------------------------

  private resolveLiveConnection(target: JobDiffTarget): LiveConnection | undefined {
    const direct = this.o.connections.get(target.connectionId)
    if (direct && isFleetEligibleConnection(direct)) return direct
    if (target.targetId) {
      return this.eligibleConnections().find(conn => conn.targetId === target.targetId)
    }
    return undefined
  }

  private async loadBoth(id: string, mode: 'initial' | 'refresh'): Promise<void> {
    const initialView = this.view(id)
    if (!initialView) return
    this.stopFlight(id)
    const flight: ActiveFlight = { token: ++this.nextFlightToken, requestIds: new Set(), swapped: false, aborted: false }
    this.flights.set(id, flight)

    this.setView(id, {
      ...initialView,
      status: mode === 'refresh' ? 'ready' : 'loading',
      refreshing: mode === 'refresh',
      error: undefined,
      left: mode === 'refresh' ? initialView.left : { target: initialView.left.target, status: 'loading' },
      right: mode === 'refresh' ? initialView.right : { target: initialView.right.target, status: 'loading' }
    })

    const describeSide = async (target: JobDiffTarget, previous: JobDiffSideState): Promise<JobDiffSideState> => {
      const conn = this.resolveLiveConnection(target)
      if (!conn) {
        if (mode === 'refresh' && previous.model) return { ...previous, stale: true, error: `${target.serverLabel} is disconnected.` }
        return { target, status: 'error', error: `${target.serverLabel} is disconnected.` }
      }
      const requestId = this.newId()
      flight.requestIds.add(requestId)
      const result = await settled(this.o.api.describeObject({
        connectionId: conn.id,
        requestId,
        dialog: 'agentJob',
        target: { kind: 'agentJob', name: target.jobName }
      }))
      flight.requestIds.delete(requestId)
      if (flight.aborted) return previous

      const updatedTarget: JobDiffTarget = targetFromConnection(conn, target.jobName)
      if (!result.ok) {
        if (mode === 'refresh' && previous.model) return { ...previous, target: updatedTarget, stale: true, error: result.error }
        return { target: updatedTarget, status: 'error', error: result.error }
      }
      if (result.value.error) {
        const notFound = result.value.error.code === 'NOT_FOUND'
        if (mode === 'refresh' && previous.model && !notFound) {
          return { ...previous, target: updatedTarget, stale: true, error: result.value.error.message }
        }
        return { target: updatedTarget, status: notFound ? 'notFound' : 'error', error: result.value.error.message }
      }
      const model = result.value.agentJobDocument
      if (!model?.job) {
        return { target: updatedTarget, status: 'notFound', error: `Job "${target.jobName}" was not found on ${updatedTarget.serverLabel}.` }
      }
      return { target: updatedTarget, status: 'ready', model }
    }

    const [rawLeft, rawRight] = await Promise.all([
      describeSide(initialView.left.target, initialView.left),
      describeSide(initialView.right.target, initialView.right)
    ])

    if (this.disposed || flight.aborted || this.flights.get(id)?.token !== flight.token) return
    this.flights.delete(id)
    const current = this.view(id)
    if (!current) return

    const left = flight.swapped ? rawRight : rawLeft
    const right = flight.swapped ? rawLeft : rawRight
    const bothLoaded = !!left.model && !!right.model
    const diff = bothLoaded ? diffAgentJobs(left.model!, right.model!) : undefined
    const failedError = !bothLoaded
      ? [left.error && `Left (${left.target.serverLabel}): ${left.error}`, right.error && `Right (${right.target.serverLabel}): ${right.error}`].filter(Boolean).join(' · ')
      : undefined

    this.setView(id, {
      ...current,
      left,
      right,
      status: bothLoaded ? 'ready' : 'error',
      refreshing: false,
      ...(diff ? { diff, selectedStepKey: defaultStepKey(diff, current.selectedStepKey) } : { diff: undefined }),
      ...(failedError ? { error: failedError } : { error: undefined }),
      version: current.version + 1
    })
  }

  private stopFlight(id: string): void {
    const flight = this.flights.get(id)
    if (!flight) return
    flight.aborted = true
    this.flights.delete(id)
    if (flight.requestIds.size > 0) {
      void this.o.api.cancelObjectActions([...flight.requestIds]).catch(() => {})
      flight.requestIds.clear()
    }
  }

  private setView(id: string, view: JobDiffView): void {
    this.publish({ views: { ...this.getSnapshot().views, [id]: view } })
  }
}
