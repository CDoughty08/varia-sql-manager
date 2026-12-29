// Live views' lifecycle in the renderer (docs/ipc.md, Live subscriptions): each view subscribes through LiveService, which
// keeps the subscription in step with what the user can see. The backend schedules every sample and the renderer never
// polls; the only timers here are the hidden-view hysteresis, the 150 ms settings debounce, the moment a probe turns stale
// and the back-off before an update the backend refused for now is sent again. Every frame is applied synchronously and
// only then acknowledged, so the next one can come.
import type { ApiResult, ResultDescriptor, VariaApi } from '../../../shared/contracts'
import { limits, type ErrorCode } from '../../../shared/ipc/wire/protocol'
import { liveProbes, liveSources, type LiveProbeId, type LiveProbeSpec, type LiveSourceId, type LiveSourceSpec } from '../../../shared/live/catalog'
import type { LiveArgs, LiveEnd, LiveErrorCode, LiveEvent, LiveFilter, LiveOpenedEvent, LiveProbeError, LiveProbePatch, LiveSort, LiveSubscribeParams, LiveTick, LiveUpdateResult } from '../../../shared/live/schema'
import type { SettingsValues } from '../../../shared/settings/catalog'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import { browserTimers, type Timers } from '../core/timers'
import type { Disposable, ExternalStore } from '../core/types'
import type { LivePatch, LiveStream, ResultClient, ResultHandle } from '../results/ResultClient'
import type { ResultKey } from '../results/worker-protocol'
import type { DocumentService } from '../services/documents'
import type { PaneService } from '../services/panes'
import type { EditorGroupService } from '../services/editor-groups'
import { MetricRing, ringBytesPerSample, ringGap, ringMaxCapacity, ringReset } from './ring'

const MiB = 1024 * 1024
export const liveServiceLimits = {
  /** Open handles in a window: main runs at most this many live streams on the results port. */
  handles: limits.live.portStreams,
  /** Background views (Object Explorer's status chips) holding a slot at once. They take only slots no other view wants:
   *  they give theirs up to a view that opens when every slot of the window is taken, or that the backend refuses (BUSY)
   *  at its caps of 32 a server and 128 a backend, and wait when the backend refuses them. A view that ended, or stopped
   *  while hidden, holds no slot; a hidden, paused view lends its slot to a background view that waits for one. */
  background: 16,
  /** Hidden views that keep their status probes running (a source's `hidden: 'statusOnly'`). */
  statusOnly: 4,
  /** A status-only view samples at most this often: the catalogue's hidden interval, which docs/live.md states. */
  statusOnlyIntervalMs: limits.live.hiddenIntervalMs,
  ringBytesPerHandle: 4 * MiB,
  ringBytes: 32 * MiB,
  settingsDebounceMs: 150,
  /** An update refused for now (too many requests, busy, timed out) is sent again after 1 s, doubling to 30 s. */
  retryMs: { first: 1000, max: 30_000 },
  /** Track lists kept per table for the samples that answer them: well above what one sample can span (a list per row
   *  of a held arrow key, one update in flight at a time, samples of at most 5 s). */
  trackHistory: 64
} as const

/** What a live view belongs to: its visibility pauses the view, and its end ends it. */
export interface LiveOwner {
  readonly key: string
  visible(): boolean
  /** Its content is in a popout window: the main window being minimized or hidden does not pause it. */
  popout?(): boolean
  /** Called whenever visibility, the connection ID or generation, or closed() may have changed. */
  subscribe(listener: () => void): () => void
  /** The connection the owner now follows: a Reconnect moves a tab to the new connection, and the view follows it.
   *  Undefined: the owner lost its connection, and the view ends. */
  connectionId?(): string | undefined
  /** Opt in to restarting on a reused ID after a backend change or an intervening loss. */
  connectionGeneration?(): number | undefined
  /** The owner is gone (its tab closed): the view ends and its handle is disposed. */
  closed?(): boolean
}
/** Whether the window can be seen: minimized and hidden windows on every platform, occluded ones on macOS. */
export interface PageVisibility { hidden(): boolean; subscribe(listener: () => void): () => void; workspaceHidden?(): boolean }
export interface LiveSettingsSource { getSnapshot(): { readonly values: SettingsValues }; subscribe(listener: () => void): () => void }
export interface LiveCatalog {
  readonly sources: Readonly<Record<string, LiveSourceSpec>>
  readonly probes: Readonly<Record<string, LiveProbeSpec>>
}

export interface LiveProbeOptions { intervalMs?: number; paused?: boolean; sort?: LiveSort[]; view?: string; filter?: LiveFilter }
export interface LiveSpec {
  connectionId: string
  source: LiveSourceId
  args?: LiveArgs
  probes: readonly ({ probe: LiveProbeId } & LiveProbeOptions)[]
  /** Hidden, keep the probes without tables running at 30 s or slower instead of pausing, where the source allows it
   *  (an SSIS execution this window started, so its end is still seen). At most 4 such views a window; others pause. */
  whileHidden?: 'statusOnly'
  /** A background view: it runs only in a slot nobody else wants (at most liveServiceLimits.background of them), waits
   *  for one when none is free or the backend refuses it (BUSY), and gives its slot up, newest first, to a view that opens
   *  when every slot is taken, or that the backend refuses on the same server. */
  background?: true
  /** Opens paused by the user, as setUserPaused(true) would, but before it subscribes: every probe goes paused, so no
   *  sample runs until setUserPaused(false). A view that pauses after open could sample first. */
  paused?: boolean
}

export type LiveStatus = 'connecting' | 'live' | 'paused' | 'dormant' | 'lost' | 'ended'
export type LiveProbeState = 'fresh' | 'stale' | 'failing' | 'limited' | 'unavailable' | 'paused'
export interface LiveProbeSnapshot {
  readonly state: LiveProbeState
  /** The interval the view asked for, and the one the backend runs (longer when it backs off). */
  readonly intervalMs: number
  readonly effectiveIntervalMs: number
  /** A longer interval we requested ourselves, until the backend accepts or refuses a return to normal. */
  readonly requestedIntervalMs?: number
  /** The newest sample's time (the backend's clock, Unix ms). */
  readonly lastSampleAt?: number
  /** How long after its last sample the probe is late, when a changed interval makes that another time than twice the effective one. */
  readonly lateAfterMs?: number
  readonly costMs?: number
  readonly error?: LiveProbeError
  /** Why the backend opened the probe limited or unavailable, and its note. */
  readonly reason?: LiveErrorCode
  readonly note?: string
  /** The rows shown do not answer the args in force, and only the probe's next read will: a paused one makes none until it resumes.
   *  Never set for args the backend answers from the rows it holds, nor before it has said which way it answers them. */
  readonly argsWait?: true
}
export interface LiveSnapshot {
  readonly status: LiveStatus
  readonly pausedBy?: 'hidden' | 'user'
  /** Hidden, but its probes without tables keep running (LiveSpec.whileHidden). */
  readonly hiddenMode?: 'statusOnly'
  /** A view waiting for a free slot (status dormant): it runs nothing until one frees. */
  readonly waiting?: true
  /** The live views reading its server, while its last sample had to wait its turn there (the backend's tick `shared`). */
  readonly shared?: number
  readonly probes: Readonly<Record<string, LiveProbeSnapshot>>
  readonly connectionId: string
  /** The running subscription's id: a new one each time the view subscribes again. */
  readonly subscriptionId?: string
  readonly spid?: number
  /** How the last subscription ended (status ended). */
  readonly ended?: LiveEnd
  /** Why the view cannot run (status ended or lost), or why its last settings change failed. */
  readonly error?: { readonly code: ErrorCode | LiveErrorCode; readonly message: string }
}
/** A table of a probe's latest sample: an ordinary stored result. */
export interface LiveTable {
  readonly probe: LiveProbeId
  readonly index: number
  readonly mode: 'snapshot' | 'append'
  readonly descriptor: ResultDescriptor
  readonly handle: ResultHandle
  readonly revision?: number
  readonly segment?: number
  readonly diff?: { readonly added: number; readonly removed: number; readonly changed: number }
  /** Where each tracked key went (-1: gone), in the order of the track list with this seq; `keys` is that list when the
   *  view still knows it (every list since the newest one answered), so a grid can map its rows without asking again. */
  readonly tracked?: { readonly seq: number; readonly rows: readonly number[]; readonly keys?: readonly string[] }
  /** Rows of this revision that left the source and stay one revision because they were tracked (LiveGrid mutes them). */
  readonly departed?: readonly number[]
  /** Append: the segment this one rolled on from, and whether the table started again (a new filter or args). */
  readonly rolledFrom?: number
  readonly restarted?: boolean
}
export interface AppliedTick { readonly subscriptionId: string; readonly tick: LiveTick }
export interface LiveFrames {
  readonly events: number; readonly ticks: number; readonly lastSeq: number; readonly updates: number; readonly lastPatch?: LivePatch; readonly subscriptions: number
  /** The view's next subscription waits for the end of a stream that has not arrived: one it stopped (a Reconnect), or the
   *  one whose slot it takes (restart, through startAfter, claimSlot or a BUSY retry). */
  readonly awaitingEnd: boolean
}

export interface LiveHandle extends ExternalStore<LiveSnapshot>, Disposable {
  /** Stable for the view's life; each subscription it makes has its own id (LiveSnapshot.subscriptionId). */
  readonly id: string
  readonly source: LiveSourceId
  readonly ownerKey: string
  /** Changes a probe's settings; multiple synchronous calls coalesce into one update. A member present as undefined drops that
   *  setting (sort, view, filter) or restores the default interval. */
  setProbe(probe: LiveProbeId, patch: LiveProbeOptions): void
  /** Replaces the source's arguments (live.update `args`): the subscription, its history and its state carry on, and a
   *  later subscription (out of dormancy, after a Reconnect) uses them. With `options.refresh`, the same update also carries
   *  `refresh: true` so a SQL-reading change runs in one round-trip without waiting on load-guard slowdowns. A refusal is reported on the view. */
  setArgs(args: LiveArgs, options?: { readonly refresh?: boolean }): void
  /** Pause / Resume: no SQL while paused, whatever the view's visibility. */
  setUserPaused(paused: boolean): void
  /** Refresh now: every running probe samples at once. A dormant view subscribes again, and so does one whose subscription
   *  failed or was refused (Retry) while its owner still has the connection; one that was disconnected, cancelled or whose
   *  source ended stays ended. */
  refresh(): void
  /** A probe's settings as the view wants them (what setProbe last set), read only; undefined for a probe it does not run. */
  probeOptions(probe: LiveProbeId): Readonly<LiveProbeOptions> | undefined
  /** Follows rows of a keyed snapshot table across revisions (each key: the key columns' cell texts joined with U+001F).
   *  `linger`: how many of the first keys (the selected rows) stay one revision when they leave; all of them by default. */
  track(probe: LiveProbeId, keys: readonly string[], table?: number, linger?: number): void
  /** A metrics probe's history, for charts; read only. */
  ring(probe: LiveProbeId): MetricRing | undefined
  table(probe: LiveProbeId, index?: number): LiveTable | undefined
  /** The latest setArgs sequence number (`seq`) and the highest one already reflected in `probe`'s table (`appliedSeq`),
   *  so a pane can tell whether the rows on screen predate a filter change without clearing on an unrelated in-flight tick. */
  argsState?(probe: LiveProbeId): { readonly seq: number; readonly appliedSeq: number }
  /** The highest setArgs sequence number a sample of `probe` has answered, one that stored no table included: whether a sample's
   *  status values are of the args the view asks for now. */
  sampledSeq?(probe: LiveProbeId): number
  /** Each applied tick, synchronously, before it is acknowledged. */
  onTick(listener: (tick: AppliedTick) => void): Disposable
  /** The service resized this view's rings (the history setting, the memory all views share, an interval change), which
   *  no tick announces: a chart of a paused or ended view redraws from what the ring still holds. */
  onRings(listener: () => void): Disposable
}
export interface LiveHandleSummary { readonly id: string; readonly source: LiveSourceId; readonly connectionId: string; readonly ownerKey: string; readonly status: LiveStatus }
export interface LiveServiceSnapshot { readonly handles: readonly LiveHandleSummary[] }
/** An open view's state as `peek` reports it: `stale` unless every probe is fresh and running. */
export interface LivePeek { readonly id: string; readonly connectionId: string; readonly snapshot: LiveSnapshot; readonly stale: boolean }

/** Live visibility follows the selected tab in each group. The main page and workspace are handled separately. */
export function documentOwner(tabId: string, documents: Pick<DocumentService, 'getSnapshot' | 'get' | 'subscribe'>,
  panes: Pick<PaneService, 'getSnapshot' | 'subscribe'> & Partial<Pick<PaneService, 'editorSelected' | 'subscribeLiveVisibility'>>,
  groups?: Pick<EditorGroupService, 'getSnapshot' | 'subscribe'>): LiveOwner {
  const editorSelected = () => panes.editorSelected?.() ?? panes.getSnapshot().editor
  return {
    key: 'tab:' + tabId,
    visible: () => {
      const list = groups?.getSnapshot().groups
      if (!list?.length) return documents.getSnapshot().activeId === tabId && editorSelected()
      return list.some(group => group.active === tabId && !group.hidden && (!!group.windowId || editorSelected()))
    },
    popout: () => !!groups?.getSnapshot().groups.some(group => !!group.windowId && group.documents.includes(tabId)),
    connectionId: () => documents.get(tabId)?.connectionId,
    closed: () => !documents.get(tabId),
    subscribe: listener => {
      const stopDocuments = documents.subscribe(listener), stopGroups = groups?.subscribe(listener)
      const stopPanes = panes.subscribeLiveVisibility?.(listener) ?? panes.subscribe(listener)
      return () => { stopDocuments(); stopPanes(); stopGroups?.() }
    }
  }
}
/** Hidden while any of `pages` is: the document's visibility and, while popouts keep it reporting visible, main's word. */
export function eitherHidden(...pages: readonly PageVisibility[]): PageVisibility {
  return {
    hidden: () => pages.some(page => page.hidden()),
    subscribe: listener => {
      const stops = pages.map(page => page.subscribe(listener))
      return () => { for (const stop of stops) stop() }
    }
  }
}
/** Main's word on whether the main window is minimized or hidden: while popouts are open main stops background
 *  throttling, so the document reports visible however the window is. Shown until main says otherwise. */
export function mainWindowPage(api: Pick<VariaApi, 'onMainWindowHidden'>): PageVisibility {
  let hidden = false
  const listeners = new Set<() => void>()
  api.onMainWindowHidden(value => {
    if (value === hidden) return
    hidden = value
    for (const listener of [...listeners]) listener()
  })
  return { hidden: () => hidden, subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } } }
}
/** The page's own visibility (document.visibilityState). */
export function documentPage(target: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>): PageVisibility {
  return {
    hidden: () => target.visibilityState !== 'visible',
    subscribe: listener => {
      target.addEventListener('visibilitychange', listener)
      return () => target.removeEventListener('visibilitychange', listener)
    }
  }
}

const tooMany = 'Too many live views are open in this window. Close one and retry.'
const invalidSpec = 'This live view names probes its source does not have.'
export const sameSort = (left?: readonly LiveSort[], right?: readonly LiveSort[]) => (left?.length ?? 0) === (right?.length ?? 0) && (left ?? []).every((key, at) => key.column === right![at].column && key.descending === right![at].descending && key.table === right![at].table)
const sameFilter = (left?: LiveFilter, right?: LiveFilter) => left === right || (!!left && !!right && left.text === right.text && (left.columns ?? []).join('\u001f') === (right.columns ?? []).join('\u001f') && !!left.columns === !!right.columns)
const lostCodes: ReadonlySet<ErrorCode> = new Set(['BACKEND_LOST', 'RESULT_UNAVAILABLE', 'BACKEND_UNAVAILABLE'])
const transientResultCodes: ReadonlySet<string> = new Set(['RESULT_RELEASED', 'RESULT_UNAVAILABLE', 'RESULT_NOT_FOUND', 'PORT_CLOSED', 'BACKEND_LOST', 'BACKEND_UNAVAILABLE'])
/** Whether a live table `getWindow` rejection is a transient revision-retirement, disconnect, or abort error rather than a bug. */
export function isTransientResultError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : undefined
  return (code !== undefined && transientResultCodes.has(code)) || (error instanceof Error && error.name === 'AbortError')
}
/** Errors of an update to a stream that is ending: its end reports what happened. Updates wait for live.opened, so a
 *  subscription the backend has not registered yet never answers NOT_FOUND. */
const endingCodes: ReadonlySet<ErrorCode> = new Set(['NOT_FOUND', 'CANCELLED'])
/** Refusals that may pass: the update is sent again after a back-off. Any other is not, until the view changes again. */
const retryCodes: ReadonlySet<ErrorCode> = new Set(['TOO_MANY_REQUESTS', 'BUSY', 'TIMEOUT', 'BACKEND_UNAVAILABLE'])

interface ProbeSettings { intervalMs: number; paused: boolean; sort?: LiveSort[]; view?: string; filter?: LiveFilter }
interface Wanted { paused: boolean; probes: Map<LiveProbeId, ProbeSettings> }
/** What the backend runs: the subscription's settings, then each update it accepted. `virtual`: a subscription made while
 *  paused pauses every probe instead (subscribe has no subscription-wide pause), so resuming unpauses the probes. */
interface Sent extends Wanted { virtual: boolean; args: LiveArgs | undefined }
interface StreamRecord {
  readonly live: LiveStream
  readonly subscriptionId: string
  readonly connectionId: string
  sent: Sent
  /** The tracked keys' seq the backend accepted, by probe/table. */
  readonly tracked: Map<string, number>
  opened: boolean
  /** True once live.opened arrives, false if the stream ends or is stopped first. The backend registers a subscription
   *  just before live.opened, so every update waits for it rather than being refused NOT_FOUND. */
  readonly ready: Promise<boolean>
  becameReady(opened: boolean): void
  /** Its end arrived: a new subscription may take its place in main's and the backend's counts. */
  settled: boolean
  /** The backend refused the last update and has not accepted one since: the view shows what still runs. */
  refused?: { code: ErrorCode; message: string }
  /** Every result this stream delivered that no later sample retired, by result id: an append table's older segments are
   *  not the table the view shows, but a finished source may keep them too, and closing the view must release them. */
  readonly results: Map<number, ResultKey>
}
interface ProbeRuntime {
  opened?: { state: 'ok' | 'limited' | 'unavailable'; reason?: LiveErrorCode; note?: string; minIntervalMs: number; maxIntervalMs: number }
  effectiveIntervalMs?: number
  lastSampleAt?: number
  /** When the probe last delivered, opened or resumed, on this side's clock: what stale counts from. */
  since?: number
  /** How long after `since` it is late, while that is not twice its interval: an interval chosen since then (`retime`). */
  lateAfterMs?: number
  costMs?: number
  error?: LiveProbeError
}

export class LiveService extends SnapshotStore<LiveServiceSnapshot> implements Disposable {
  readonly timers: Timers
  readonly now: () => number
  readonly catalog: LiveCatalog
  private readonly handles = new Map<string, Handle>()
  private readonly schedule: (callback: () => void) => void
  private readonly stopSettings: () => void
  private readonly stopPage: () => void
  private readonly stopWorkspace?: () => void
  private pageOverride: boolean | undefined
  private readonly pageListeners = new Set<() => void>()
  /** The window's visibility as live views see it, test mode's override included: charts stop drawing while it is hidden. */
  readonly page: PageVisibility = {
    hidden: () => this.pageHidden(),
    workspaceHidden: () => this.workspaceHidden(),
    subscribe: listener => { this.pageListeners.add(listener); return () => { this.pageListeners.delete(listener) } }
  }
  private flushing = false
  private disposed = false
  statusOnly = 0

  constructor(readonly o: {
    client: Pick<ResultClient, 'live' | 'open' | 'release'>
    settings: LiveSettingsSource
    page: PageVisibility
    /** Whether the main window's SQL workspace is hidden behind another workspace (SSIS Studio): docked SQL views
     *  throttle immediately to `limits.live.hiddenIntervalMs` (30 s) while popped-out live windows stay active. */
    workspaceHidden?: PageVisibility
    timers?: Timers
    now?: () => number
    /** Coalesces snapshot notifications: an animation frame in the app. */
    schedule?: (callback: () => void) => void
    catalog?: LiveCatalog
    /** The server a connection reaches, as the user typed it: a view the backend refuses at its per-server cap takes a
     *  background view's slot on that server. Without it, only one on the same connection. */
    serverOf?: (connectionId: string) => string | undefined
  }) {
    super({ handles: [] })
    this.timers = o.timers ?? browserTimers
    this.now = o.now ?? (() => Date.now())
    this.schedule = o.schedule ?? (callback => queueMicrotask(callback))
    this.catalog = o.catalog ?? { sources: liveSources, probes: liveProbes }
    let values = o.settings.getSnapshot().values
    this.stopSettings = o.settings.subscribe(() => {
      const next = o.settings.getSnapshot().values
      if (next === values) return
      const history = next['liveData.historyMinutes'] !== values['liveData.historyMinutes']
      const delays = next['liveData.pauseAfterSeconds'] !== values['liveData.pauseAfterSeconds'] || next['liveData.stopAfterHiddenMinutes'] !== values['liveData.stopAfterHiddenMinutes']
      values = next
      for (const handle of [...this.handles.values()]) {
        // Views already hidden take the new delays too, counted from when they hid.
        if (delays) handle.hiddenDelaysChanged()
        handle.visibilityChanged()
      }
      if (history) this.rebalance()
    })
    this.stopPage = o.page.subscribe(() => this.pageChanged())
    this.stopWorkspace = o.workspaceHidden?.subscribe(() => this.workspaceChanged())
  }

  get client() { return this.o.client }
  get settings(): SettingsValues { return this.o.settings.getSnapshot().values }
  /** Whether hidden views pause: the setting, and nothing else. */
  get pauseWhenHidden(): boolean { return this.settings['liveData.pauseWhenHidden'] }
  pageHidden(): boolean { return this.pageOverride ?? this.o.page.hidden() }
  /** Whether the main window's SQL workspace is hidden behind SSIS Studio. */
  workspaceHidden(): boolean { return !!this.o.workspaceHidden?.hidden() }

  /** Test mode: the window counts as hidden (or visible) whatever it is; undefined goes back to the real state. Smoke runs
   *  keep their window visible to the page (background throttling is off), so only this can hide it. */
  setPageHidden(hidden: boolean | undefined): void {
    this.pageOverride = hidden
    this.pageChanged()
  }

  /** Opens a live view; it subscribes at once. A view that cannot run (too many in this window, or probes its source does
   *  not have) is a handle that has ended with the reason: never an exception. */
  open(spec: LiveSpec, owner: LiveOwner): LiveHandle {
    const source = this.catalog.sources[spec.source]
    const valid = !!source && spec.probes.length >= 1 && spec.probes.length <= limits.live.probes && new Set(spec.probes.map(probe => probe.probe)).size === spec.probes.length &&
      spec.probes.every(probe => this.catalog.probes[probe.probe]?.source === spec.source)
    let failure: { code: ErrorCode; message: string } | undefined = this.disposed ? { code: 'PORT_CLOSED', message: 'The workbench closed.' } : !valid ? { code: 'INVALID_PARAMS', message: invalidSpec } : undefined
    // Every slot taken: a background view waits for one, and any other view takes the newest background view's slot once
    // that view's stream has ended (main counts a stream until its end arrives).
    let wait = false, yielded = false, after: StreamRecord | undefined
    if (!failure && spec.background) {
      wait = this.holding() >= liveServiceLimits.handles || this.holding(true) >= liveServiceLimits.background
      // A full window: a hidden view that only pauses lends its slot, and subscribes again when it shows.
      const lender = wait && this.holding(true) < liveServiceLimits.background ? this.lender() : undefined
      if (lender) { after = lender.lend(); wait = false; yielded = true }
    } else if (!failure && this.holding() >= liveServiceLimits.handles) {
      // An ended background view is not taken over: its owner disposes it, which frees its slot.
      const victim = [...this.handles.values()].reverse().find(handle => handle.background && handle.holdsSlot() && handle.status !== 'ended' && handle.status !== 'lost')
      if (victim) { after = victim.yieldSlot(); yielded = true } else failure = { code: 'TOO_MANY_REQUESTS', message: tooMany }
    }
    const handle = new Handle(this, spec, owner, failure)
    if (failure) return handle
    this.handles.set(handle.id, handle)
    if (wait) handle.queue()
    else if (yielded) handle.startAfter(after)
    else handle.start()
    this.changed()
    this.rebalance()
    return handle
  }

  /** Open views that hold a slot (all but background views waiting for one); with `background`, background views only. */
  private holding(background = false): number {
    let count = 0
    for (const handle of this.handles.values()) if (handle.holdsSlot() && (!background || handle.background)) count++
    return count
  }

  /** A view closed or ended: the oldest view waiting for a slot takes it, once the closed view's stream has ended. A view
   *  that waits since it showed again goes before background views. */
  private slotFreed(after: StreamRecord | undefined): void {
    const waiting = [...this.handles.values()].filter(handle => !handle.holdsSlot())
    for (const handle of [...waiting.filter(handle => !handle.background), ...waiting.filter(handle => handle.background)]) {
      if (this.holding() >= liveServiceLimits.handles || (handle.background && this.holding(true) >= liveServiceLimits.background)) return
      if (handle.claimSlot(after)) after = undefined
    }
  }

  /** A view's stream ended by itself (it holds no slot now): a view waiting for one takes it. */
  slotReleased(): void { if (!this.disposed) this.slotFreed(undefined) }

  /** The hidden view that lends its slot: the one hidden and paused longest is the oldest, so the first. */
  private lender(): Handle | undefined { return [...this.handles.values()].find(handle => handle.canLend()) }

  /** A view that stopped while hidden shows again: it starts in a free slot, else takes a background view's or a hidden
   *  view's, else waits for one (and says so). */
  reenter(handle: Handle): void {
    if (this.holding() < liveServiceLimits.handles) { handle.startAfter(undefined); return }
    const victim = [...this.handles.values()].reverse().find(other => other.background && other.holdsSlot() && other.status !== 'ended' && other.status !== 'lost') ?? this.lender()
    if (victim) handle.startAfter(victim.background ? victim.yieldSlot() : victim.lend())
    else handle.waitShown()
    this.changed()
  }

  /** The backend refused `requester` (BUSY) at its caps: the newest running background view on the same server gives its
   *  slot up. Returns the stream whose end the requester waits for (undefined when it has ended), or false when no
   *  background view runs there, since one on another server would free nothing the server's cap counts. */
  yieldOnServer(requester: Handle): StreamRecord | undefined | false {
    const serverOf = this.o.serverOf, server = serverOf?.(requester.connectionId)
    const same = (handle: Handle) => server !== undefined ? serverOf?.(handle.connectionId) === server : handle.connectionId === requester.connectionId
    // A dormant view holds no subscription the backend counts.
    const victim = [...this.handles.values()].reverse().find(handle => handle !== requester && handle.background && handle.holdsSlot() && (handle.status === 'connecting' || handle.status === 'live' || handle.status === 'paused') && same(handle))
    return victim ? victim.yieldSlot() : false
  }

  /** Open views of a source, as they are: it never subscribes, so a badge or summary that reads it starts no sampling of
   *  its own, and a paused or hidden view reads as stale. */
  peek(source: LiveSourceId, connectionId?: string): readonly LivePeek[] {
    return [...this.handles.values()].filter(handle => handle.source === source && (connectionId === undefined || handle.connectionId === connectionId)).map(handle => {
      const snapshot = handle.getSnapshot()
      return { id: handle.id, connectionId: handle.connectionId, snapshot, stale: snapshot.status !== 'live' || !!snapshot.hiddenMode || Object.values(snapshot.probes).some(probe => probe.state !== 'fresh') }
    })
  }

  get(id: string): LiveHandle | undefined { return this.handles.get(id) }
  /** Test mode's frame counters. */
  frames(id: string): LiveFrames | undefined { return this.handles.get(id)?.frames() }

  /** Fits every ring in memory: each handle's in 4 MiB, all of them in 32 MiB, never more than the history setting asks. */
  rebalance(): void {
    const handles = [...this.handles.values()]
    const wanted = handles.map(handle => handle.wantedRings())
    let total = 0
    const capped = wanted.map(rings => {
      const bytes = rings.reduce((sum, ring) => sum + ring.capacity * ringBytesPerSample(ring.ring.series), 0)
      const scale = Math.min(1, liveServiceLimits.ringBytesPerHandle / Math.max(1, bytes))
      const sized = rings.map(ring => ({ ring: ring.ring, capacity: Math.floor(ring.capacity * scale) }))
      total += sized.reduce((sum, ring) => sum + ring.capacity * ringBytesPerSample(ring.ring.series), 0)
      return sized
    })
    const scale = Math.min(1, liveServiceLimits.ringBytes / Math.max(1, total))
    capped.forEach((rings, at) => {
      let resized = false
      for (const { ring, capacity } of rings) {
        const before = ring.capacity
        ring.resize(Math.floor(capacity * scale))
        resized ||= ring.capacity !== before
      }
      if (resized) handles[at].ringsResized()
    })
  }

  /** A handle's state changed: the service's list is published with the next frame. */
  changed(): void {
    if (this.flushing || this.disposed) return
    this.flushing = true
    this.schedule(() => {
      this.flushing = false
      if (this.disposed) return
      this.publish({ handles: [...this.handles.values()].map(handle => ({ id: handle.id, source: handle.source, connectionId: handle.connectionId, ownerKey: handle.ownerKey, status: handle.status })) })
    })
  }
  defer(callback: () => void): void { this.schedule(callback) }

  /** A status-only slot came free: hidden views that paused only because the slots were full take it, oldest first. */
  statusOnlyFreed(): void {
    for (const handle of [...this.handles.values()]) {
      if (this.statusOnly >= liveServiceLimits.statusOnly) return
      handle.claimStatusOnly()
    }
  }

  removed(handle: Handle): void {
    if (this.handles.get(handle.id) !== handle) return
    this.handles.delete(handle.id)
    if (!this.disposed) this.slotFreed(handle.pendingEnd())
    this.changed()
    this.rebalance()
  }

  private pageChanged(): void {
    for (const handle of [...this.handles.values()]) handle.visibilityChanged()
    for (const listener of [...this.pageListeners]) {
      try { listener() } catch (error) { onUnexpectedError(error) }
    }
  }

  private workspaceChanged(): void {
    for (const handle of [...this.handles.values()]) handle.visibilityChanged()
    for (const listener of [...this.pageListeners]) {
      try { listener() } catch (error) { onUnexpectedError(error) }
    }
  }

  dispose(): void {
    if (this.disposed) return
    for (const handle of [...this.handles.values()]) handle.dispose()
    this.disposed = true
    this.stopSettings()
    this.stopPage()
    this.stopWorkspace?.()
    this.clearListeners()
    this.pageListeners.clear()
  }
}

class Handle implements LiveHandle {
  readonly id = crypto.randomUUID()
  readonly source: LiveSourceId
  readonly ownerKey: string
  connectionId: string
  status: LiveStatus = 'connecting'
  private readonly listeners = new Set<() => void>()
  private readonly tickListeners = new Set<(tick: AppliedTick) => void>()
  private readonly ringListeners = new Set<() => void>()
  private readonly settings = new Map<LiveProbeId, ProbeSettings>()
  private readonly runtime = new Map<LiveProbeId, ProbeRuntime>()
  private readonly rings = new Map<LiveProbeId, MetricRing>()
  private readonly tables = new Map<LiveProbeId, Map<number, LiveTable>>()
  private readonly tracks = new Map<string, { probe: LiveProbeId; table: number; keys: string[]; seq: number; linger?: number }>()
  /** The track lists sent per table since the newest one a sample answered, by seq: a sample names the list it answers by
   *  seq alone, and while one sample runs the grid may send many (each active row of a held Down arrow). */
  private readonly trackHistory = new Map<string, { seq: number; keys: readonly string[] }[]>()
  private args: LiveArgs | undefined
  private argsSeq = 0
  private argsAckSeq = 0
  private argsInFlightSeq = 0
  private readonly probeArgsApplied = new Map<LiveProbeId, number>()
  private readonly probeArgsSampled = new Map<LiveProbeId, number>()
  /** The newest args the backend took that only a read of the probe answers (`rereads`: what the samples that do so reach). */
  private readonly probeArgsUnread = new Map<LiveProbeId, { readonly seq: number; readonly rereads: number }>()
  /** The `answers` of the rows each probe shows; absent until its subscription's first. */
  private readonly probeAnswers = new Map<LiveProbeId, number>()
  private refreshOnArgs = false
  private refreshArgsSeq = 0
  private readonly whileHidden: 'statusOnly' | undefined
  readonly background: boolean
  /** A background view without a slot: dormant until LiveService gives it one. */
  private waiting = false
  /** This view, refused BUSY, already took a background view's slot: a second refusal ends it. Cleared once it opens. */
  private busyRetried = false
  private snapshot: LiveSnapshot
  private stream: StreamRecord | undefined
  /** The last subscription this view stopped: the next one waits for its end (see restart). */
  private previous: StreamRecord | undefined
  private pendingStart = false
  private kept: ResultKey[] = []
  private resume: string | undefined
  private ended: LiveEnd | undefined
  private error: { code: ErrorCode | LiveErrorCode; message: string } | undefined
  /** The error is a refused update's (a later accepted one clears it), not the stream's end. */
  private updateError = false
  private spid: number | undefined
  private userPaused = false
  private hidden = false
  private workspaceThrottled = false
  /** The tick's `shared`: the views reading its server while its samples wait their turn there. */
  private shared: number | undefined
  private hiddenPaused = false
  private statusOnly = false
  private pauseTimer: unknown
  private dormantTimer: unknown
  private staleTimer: unknown
  private retryTimer: unknown
  private retries = 0
  /** When the pending hidden timers started, so a change of their delays counts from then. */
  private pauseArmedAt: number | undefined
  private dormantArmedAt: number | undefined
  private ownerConnection: string | undefined
  private ownerGeneration: number | undefined
  /** The owner had a connection and no longer has one: the view never subscribes again until it has one. */
  private ownerLost = false
  private readonly stopOwner: () => void
  private chain: Promise<void> = Promise.resolve()
  private syncQueued = false
  private trackSeq = 0
  private counts = { events: 0, ticks: 0, lastSeq: -1, updates: 0, subscriptions: 0, lastPatch: undefined as LivePatch | undefined }
  private notifyQueued = false
  private disposed = false

  constructor(private readonly service: LiveService, spec: LiveSpec, private readonly owner: LiveOwner, failure?: { code: ErrorCode; message: string }) {
    this.source = spec.source
    this.ownerKey = owner.key
    this.connectionId = spec.connectionId
    this.args = spec.args
    this.whileHidden = spec.whileHidden
    this.background = !!spec.background
    this.userPaused = !!spec.paused
    for (const probe of spec.probes) {
      const catalogue = service.catalog.probes[probe.probe]
      const interval = catalogue?.intervalMs ?? { default: limits.live.intervalMs.min, min: limits.live.intervalMs.min, max: limits.live.intervalMs.max }
      this.settings.set(probe.probe, { intervalMs: clamp(probe.intervalMs ?? interval.default, interval.min, interval.max), paused: !!probe.paused, ...probe.sort ? { sort: probe.sort } : {}, ...probe.view ? { view: probe.view } : {}, ...probe.filter ? { filter: probe.filter } : {} })
      this.runtime.set(probe.probe, {})
    }
    if (failure) {
      this.status = 'ended'
      this.error = failure
      this.disposed = true
      this.stopOwner = () => {}
      this.snapshot = this.build()
      return
    }
    this.ownerConnection = owner.connectionId?.()
    this.ownerGeneration = owner.connectionGeneration?.()
    this.stopOwner = owner.subscribe(() => this.ownerChanged())
    this.hidden = this.computeHidden()
    this.workspaceThrottled = this.computeWorkspaceThrottled()
    this.snapshot = this.build()
  }

  getSnapshot = (): LiveSnapshot => this.snapshot
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  // ---- Lifecycle -------------------------------------------------------------------------------------------------

  /** Subscribes with the view's current settings: its first time, out of dormancy, and after a Reconnect. */
  start(): void {
    if (this.disposed) return
    const desired = this.desired()
    const subscriptionId = this.counts.subscriptions === 0 ? this.id : crypto.randomUUID()
    this.counts.subscriptions++
    const probes = [...this.settings.keys()].map(probe => {
      const wanted = desired.probes.get(probe)!
      return { probe, intervalMs: wanted.intervalMs, ...(desired.paused || wanted.paused ? { paused: true } : {}), ...wanted.sort ? { sort: wanted.sort } : {}, ...wanted.view ? { view: wanted.view } : {}, ...wanted.filter ? { filter: wanted.filter } : {} }
    })
    const args = this.args
    const params: LiveSubscribeParams = { subscriptionId, connectionId: this.connectionId, source: this.source, probes, ...args ? { args } : {}, ...this.resume ? { resume: this.resume } : {} }
    const sent: Sent = { paused: desired.paused, virtual: desired.paused, args, probes: new Map([...desired.probes].map(([probe, settings]) => [probe, { ...settings }])) }
    let becameReady!: (opened: boolean) => void
    const ready = new Promise<boolean>(resolve => { becameReady = resolve })
    let record!: StreamRecord
    const live = this.service.client.live(params, (event, bytes) => this.applyEvent(record, event, bytes))
    record = { live, subscriptionId, connectionId: this.connectionId, sent, tracked: new Map(), opened: false, ready, becameReady, settled: false, results: new Map() }
    this.stream = record
    this.refreshOnArgs = false
    this.ended = undefined
    this.error = undefined
    this.updateError = false
    this.retries = 0
    this.clearTimer('retryTimer')
    this.status = this.runningStatus(record)
    const now = this.service.now()
    for (const runtime of this.runtime.values()) { runtime.opened = undefined; runtime.since = now; if (!sent.paused) runtime.lateAfterMs = undefined }
    void live.done.then(result => {
      record.settled = true
      record.becameReady(false)
      this.streamEnded(record, result)
    })
    // Subscribed while hidden (at launch, or after a Reconnect): the hysteresis runs from now.
    if (this.hidden) { this.clearTimer('pauseTimer'); this.clearTimer('dormantTimer'); this.startHiddenTimers() }
    // The new subscription follows the same rows: each tracked table goes again with a new seq once it opens.
    if (this.tracks.size > 0) {
      for (const track of this.tracks.values()) track.seq = ++this.trackSeq
      this.queueSync()
    }
    this.changed()
  }

  /** Subscribes again once the subscription this view last stopped has ended: main and the backend count a cancelled
   *  stream until its end arrives, so a Reconnect with every slot taken would otherwise be refused its own slot. */
  private restart(): void {
    const previous = this.previous
    if (!previous || previous.settled) { this.start(); return }
    this.status = 'connecting'
    this.changed()
    if (this.pendingStart) return
    this.pendingStart = true
    void previous.live.done.then(() => {
      this.pendingStart = false
      if (!this.disposed && !this.stream && this.status === 'connecting') this.start()
    })
  }

  /** Subscribes once `after` (the stream whose slot this view takes) has ended. */
  startAfter(after: StreamRecord | undefined): void {
    if (after) this.previous = after
    this.restart()
  }

  /** Whether the view counts against the window's slots: it runs, starts, or waits for the stream it stopped to end. One that
   *  ended or stopped while hidden runs nothing (main has counted its stream out), so it holds none until it starts again. */
  holdsSlot(): boolean {
    if (this.waiting) return false
    if (this.stream || this.pendingStart || this.status === 'connecting' || this.status === 'live' || this.status === 'paused') return true
    return !!this.pendingEnd()
  }

  /** A hidden view that only pauses, so it can lend its slot: it stops now and subscribes again when it shows. */
  canLend(): boolean { return !this.background && this.hidden && !this.statusOnly && !!this.stream && (this.status === 'paused' || this.hiddenPaused) }

  /** Lends this hidden view's slot to a view that waits for one: it stops (as the hidden stop delay would) and returns the
   *  stream whose end the borrower waits for. */
  lend(): StreamRecord | undefined {
    this.clearTimer('dormantTimer')
    this.goDormant()
    return this.pendingEnd()
  }
  /** The stream this view stopped whose end has not arrived: whoever takes its slot waits for it. */
  pendingEnd(): StreamRecord | undefined { return this.previous && !this.previous.settled ? this.previous : undefined }

  /** A background view opened with no slot free: dormant, running nothing, until LiveService gives it one. */
  queue(): void {
    this.waiting = true
    this.status = 'dormant'
    this.changed()
  }

  /** The backend refused this background view (BUSY at its caps): it waits, running nothing, until a view closes. */
  private waitForSlot(): void {
    this.waiting = true
    this.status = 'dormant'
    this.clearTimer('staleTimer')
    this.leaveStatusOnly()
    this.changed()
  }

  /** Another view needs this background view's slot: it stops (its history stays) and waits for one. Returns the stream
   *  whose end the other view waits for. */
  yieldSlot(): StreamRecord | undefined {
    this.stop()
    this.waiting = true
    this.status = 'dormant'
    this.clearTimer('staleTimer')
    this.leaveStatusOnly()
    this.changed()
    return this.pendingEnd()
  }

  /** No window slot when this view showed again: it waits, dormant, until one frees (LiveService.slotFreed). */
  waitShown(): void {
    this.waiting = true
    this.status = 'dormant'
    this.changed()
  }

  /** A slot came free: subscribe again once `after` has ended, or, while hidden, stay dormant until shown. */
  claimSlot(after: StreamRecord | undefined): boolean {
    // A waiting view whose owner lost its connection has ended: it takes no slot.
    if (this.disposed || !this.waiting || this.status !== 'dormant') return false
    this.waiting = false
    if (after) this.previous = after
    if (this.hidden) this.changed()
    else this.restart()
    return true
  }

  /** Ends the running subscription, if any, without reporting its end: the view moves on (dormant, or a new
   *  subscription). Its results are released by the backend; the view's tables then read released. */
  private stop(): void {
    const record = this.stream
    this.stream = undefined
    this.shared = undefined
    this.clearTimer('retryTimer')
    if (!record) return
    this.previous = record
    record.becameReady(false)
    record.live.cancel()
  }

  private applyEvent(record: StreamRecord, event: LiveEvent, bytes: number): void {
    if (record !== this.stream) { record.live.ack(bytes); return }
    this.counts.events++
    this.counts.lastSeq = event.seq
    if (event.type === 'live.opened') this.applyOpened(record, event)
    else this.applyTick(record, event)
    record.live.ack(bytes)
    this.armStale()
    this.changed()
  }

  private applyOpened(record: StreamRecord, event: LiveOpenedEvent): void {
    record.opened = true
    this.busyRetried = false
    this.spid = event.spid
    const now = this.service.now()
    let rings = false
    for (const probe of event.probes) {
      const runtime = this.runtime.get(probe.probe)
      if (!runtime) continue
      runtime.opened = { state: probe.state, reason: probe.reason, note: probe.note, minIntervalMs: probe.minIntervalMs, maxIntervalMs: probe.maxIntervalMs }
      this.retime(record, probe.probe, runtime, probe.intervalMs)
      runtime.since = now
      const series = this.service.catalog.probes[probe.probe]?.series?.length ?? 0
      if (series > 0 && !this.rings.has(probe.probe)) { this.rings.set(probe.probe, new MetricRing(2, series)); rings = true }
    }
    if (this.status === 'connecting') this.status = this.runningStatus(record)
    const taken = this.filtersMatch(record.sent)
    if (taken) this.argsAckSeq = Math.max(this.argsAckSeq, this.argsSeq)
    // A new subscription holds no rows to answer them from, and counts anew.
    this.probeAnswers.clear()
    for (const probe of this.settings.keys()) this.probeArgsUnread.set(probe, { seq: taken ? this.argsAckSeq : this.probeArgsUnread.get(probe)?.seq ?? 0, rereads: 0 })
    if (rings) this.service.rebalance()
    record.becameReady(true)
  }

  private applyTick(record: StreamRecord, tick: LiveTick): void {
    this.counts.ticks++
    if (tick.spid !== undefined) this.spid = tick.spid
    if (tick.resume !== undefined) this.resume = tick.resume
    this.shared = tick.shared
    const now = this.service.now()
    for (const sample of tick.samples) {
      const runtime = this.runtime.get(sample.probe)
      if (!runtime) continue
      // A re-sort only reorders the newest rows: the probe was not sampled, so its time, cost and error stay.
      // An in-memory recompute that stores tables successfully clears a prior BUDGET error on those tables.
      if (!sample.resorted) {
        runtime.lastSampleAt = tick.sampledAt
        runtime.since = now
        runtime.lateAfterMs = undefined
        runtime.costMs = sample.costMs
        runtime.effectiveIntervalMs = sample.effectiveIntervalMs
        runtime.error = undefined
      } else if (runtime.error?.code === 'BUDGET' && sample.tables?.length) {
        if (!runtime.error.tables?.length) runtime.error = undefined
        else {
          const delivered = new Set(sample.tables.map(table => table.table))
          const remaining = runtime.error.tables.filter(table => !delivered.has(table))
          runtime.error = remaining.length ? { ...runtime.error, tables: remaining } : undefined
        }
      }
      const ring = this.rings.get(sample.probe)
      if (ring && sample.metrics) ring.push(tick.sampledAt, sample.metrics, sample.gap === 'reset' ? ringGap | ringReset : sample.gap ? ringGap : 0)
      for (const entry of [...sample.tables ?? [], ...sample.append ?? []]) {
        for (const retired of entry.retired ?? []) record.results.delete(retired)
        record.results.set(entry.descriptor.resultId, { generation: entry.descriptor.generation, resultId: entry.descriptor.resultId })
      }
      for (const entry of sample.tables ?? []) {
        const keys = entry.tracked && this.answered(sample.probe + '/' + entry.table, entry.tracked.seq)
        this.setTable(sample.probe, {
          probe: sample.probe, index: entry.table, mode: 'snapshot', descriptor: entry.descriptor, handle: this.service.client.open(entry.descriptor), revision: entry.revision,
          ...entry.diff ? { diff: entry.diff } : {}, ...entry.tracked ? { tracked: { ...entry.tracked, ...keys ? { keys } : {} } } : {}, ...entry.departed ? { departed: entry.departed } : {}
        })
      }
      // Rows read before the update, or only sorted again since, do not answer it, though they come after it.
      const answers = sample.answers ?? 0, answered = answers >= (this.probeArgsUnread.get(sample.probe)?.rereads ?? 0)
      if (!sample.resorted && answered) this.probeArgsSampled.set(sample.probe, this.argsAckSeq)
      if (sample.tables?.length || sample.append?.length) {
        this.probeAnswers.set(sample.probe, answers)
        const applied = sample.resorted && this.argsInFlightSeq > 0 ? this.argsInFlightSeq : this.argsAckSeq
        if (answered && applied > (this.probeArgsApplied.get(sample.probe) ?? 0)) this.probeArgsApplied.set(sample.probe, applied)
      }
      for (const entry of sample.append ?? []) {
        this.setTable(sample.probe, {
          probe: sample.probe, index: entry.table, mode: 'append', descriptor: entry.descriptor, handle: this.service.client.open(entry.descriptor), segment: entry.segment,
          ...entry.rolledFrom !== undefined ? { rolledFrom: entry.rolledFrom } : {}, ...entry.restarted ? { restarted: true } : {}
        })
      }
    }
    for (const error of tick.errors ?? []) {
      const runtime = this.runtime.get(error.probe)
      if (runtime) runtime.error = error
    }
    const applied: AppliedTick = { subscriptionId: record.subscriptionId, tick }
    for (const listener of [...this.tickListeners]) {
      try { listener(applied) } catch (error) { onUnexpectedError(error) }
    }
  }

  private setTable(probe: LiveProbeId, table: LiveTable): void {
    const tables = this.tables.get(probe) ?? new Map<number, LiveTable>()
    tables.set(table.index, table)
    this.tables.set(probe, tables)
  }

  private streamEnded(record: StreamRecord, result: ApiResult<LiveEnd>): void {
    if (record !== this.stream || this.disposed) return
    this.stream = undefined
    this.clearTimer('retryTimer')
    this.updateError = false
    // The backend refused the subscription at its caps (32 a server, 128 a backend). A background view waits for a slot
    // rather than end; another view takes a background view's slot on the same server, once.
    if (!result.ok && result.code === 'BUSY' && !record.opened) {
      if (this.background) { this.waitForSlot(); return }
      const after = this.busyRetried ? false : this.service.yieldOnServer(this)
      if (after !== false) {
        this.busyRetried = true
        this.previous = after
        this.restart()
        return
      }
    }
    if (result.ok) {
      const end = result.value
      if (end.resume !== undefined) this.resume = end.resume
      if (end.ended === 'sourceEnded') {
        const kept = new Set(end.kept ?? [])
        this.kept = [...kept].flatMap(resultId => record.results.get(resultId) ?? [])
      }
      this.ended = end
      this.error = end.ended === 'failed' && end.code && end.message ? { code: end.code, message: end.message } : undefined
      this.status = 'ended'
    } else {
      const code = result.code ?? 'BACKEND_ERROR'
      this.error = { code, message: result.error }
      this.status = lostCodes.has(code) ? 'lost' : 'ended'
    }
    this.clearTimer('staleTimer')
    // An ended view runs nothing, so its status-only slot goes to a hidden view waiting for one, and its window slot to a
    // view waiting for one.
    this.leaveStatusOnly()
    this.changed()
    this.service.slotReleased()
  }

  /** The owner moved (a Reconnect), lost its connection, closed, or showed or hid. */
  private ownerChanged(): void {
    if (this.disposed) return
    if (this.owner.closed?.()) { this.dispose(); return }
    const connection = this.owner.connectionId?.()
    const generation = this.owner.connectionGeneration?.()
    if (connection !== this.ownerConnection || generation !== this.ownerGeneration) {
      const reattached = !!this.owner.connectionGeneration && (this.ownerLost || generation !== this.ownerGeneration)
      this.ownerConnection = connection
      this.ownerGeneration = generation
      this.ownerLost = connection === undefined
      if (connection !== undefined && (connection !== this.connectionId || reattached)) {
        this.connectionId = connection
        this.stop()
        if (this.status !== 'dormant') this.restart()
        this.changed()
      } else if (connection === undefined && (this.stream || this.pendingStart || this.status === 'dormant')) {
        // The owner no longer has a connection (its tab was disconnected): the view ends as if the server had, and a
        // dormant one never subscribes again on the connection it no longer has.
        this.stop()
        this.ended = { ended: 'disconnected', ticks: this.counts.ticks, elapsedMs: 0 }
        this.status = 'ended'
        this.leaveStatusOnly()
        this.changed()
      }
    }
    this.visibilityChanged()
  }

  private computeHidden(): boolean {
    return this.service.pauseWhenHidden && ((this.service.pageHidden() && !this.owner.popout?.()) || !this.owner.visible())
  }

  private computeWorkspaceThrottled(): boolean {
    return this.service.workspaceHidden() && !this.owner.popout?.()
  }

  visibilityChanged(): void {
    if (this.disposed) return
    const throttled = this.computeWorkspaceThrottled()
    const throttledChanged = throttled !== this.workspaceThrottled
    this.workspaceThrottled = throttled
    const hidden = this.computeHidden()
    if (hidden === this.hidden) {
      if (throttledChanged) this.resumeRunning()
      return
    }
    this.hidden = hidden
    if (hidden) {
      this.startHiddenTimers()
      if (throttledChanged) this.resumeRunning()
      return
    }
    this.clearTimer('pauseTimer')
    this.clearTimer('dormantTimer')
    this.hiddenPaused = false
    this.leaveStatusOnly()
    // Back in view: a dormant view subscribes again (its history continues, with a gap); a paused one resumes at once. A
    // background view waiting for a slot stays dormant until it gets one.
    if (this.status === 'dormant') { if (!this.waiting) this.service.reenter(this) }
    else this.resumeRunning()
  }

  private startHiddenTimers(): void {
    if (this.statusOnly) return
    const now = this.service.now()
    this.armPause(now)
    this.armDormant(now)
  }

  private armPause(from: number): void {
    this.clearTimer('pauseTimer')
    this.pauseArmedAt = from
    const due = from + this.service.settings['liveData.pauseAfterSeconds'] * 1000
    this.pauseTimer = this.service.timers.setTimeout(() => { this.pauseTimer = undefined; this.pauseArmedAt = undefined; this.hiddenLong() }, Math.max(0, due - this.service.now()))
  }

  private armDormant(from: number): void {
    this.clearTimer('dormantTimer')
    this.dormantArmedAt = from
    const due = from + this.service.settings['liveData.stopAfterHiddenMinutes'] * 60_000
    this.dormantTimer = this.service.timers.setTimeout(() => { this.dormantTimer = undefined; this.dormantArmedAt = undefined; this.goDormant() }, Math.max(0, due - this.service.now()))
  }

  /** The pause or stop delay changed: the hidden timers still pending run to the new delay from when they started. */
  hiddenDelaysChanged(): void {
    if (this.disposed || !this.hidden) return
    if (this.pauseArmedAt !== undefined) this.armPause(this.pauseArmedAt)
    if (this.dormantArmedAt !== undefined) this.armDormant(this.dormantArmedAt)
  }

  private statusOnlyAllowed(): boolean {
    return this.whileHidden === 'statusOnly' && this.service.catalog.sources[this.source]?.hidden === 'statusOnly'
  }

  /** Hidden for the pause delay: pause, or keep only the status probes where the view and its source allow it. */
  private hiddenLong(): void {
    if (this.disposed || !this.hidden || this.statusOnly || this.hiddenPaused) return
    if (this.statusOnlyAllowed() && !this.userPaused && this.service.statusOnly < liveServiceLimits.statusOnly) this.enterStatusOnly()
    else this.hiddenPaused = true
    this.resumeRunning()
  }

  /** A slot came free: a hidden view that paused only because every slot was taken keeps its status probes after all. */
  claimStatusOnly(): void {
    if (this.disposed || !this.hidden || this.statusOnly || !this.hiddenPaused || this.userPaused || !this.statusOnlyAllowed() || !this.stream) return
    if (this.service.statusOnly >= liveServiceLimits.statusOnly) return
    this.hiddenPaused = false
    this.enterStatusOnly()
    this.resumeRunning()
  }

  private enterStatusOnly(): void {
    this.statusOnly = true
    this.service.statusOnly++
    this.clearTimer('dormantTimer')
  }

  /** Hidden for the stop delay: the subscription ends, and what the backend held with it; the view keeps its history. */
  private goDormant(): void {
    if (this.disposed || !this.hidden || this.statusOnly) return
    if (this.status !== 'connecting' && this.status !== 'live' && this.status !== 'paused') return
    this.stop()
    this.status = 'dormant'
    this.clearTimer('staleTimer')
    this.changed()
  }

  private leaveStatusOnly(): void {
    if (!this.statusOnly) return
    this.statusOnly = false
    this.service.statusOnly--
    this.service.statusOnlyFreed()
  }

  /** Pause, resume or settings: the running subscription is told the difference. */
  private resumeRunning(): void {
    if (this.stream) {
      this.restatus(this.stream)
      this.queueSync()
    }
    this.armStale()
    this.changed()
  }

  /** A running view's status follows what it shows (shown()); coming out of a pause, its probes count stale from now. */
  private restatus(record: StreamRecord): void {
    if (this.status !== 'live' && this.status !== 'paused' && this.status !== 'connecting') return
    const before = this.status
    this.status = this.runningStatus(record)
    if (before === 'paused' && this.status !== 'paused') {
      const now = this.service.now()
      for (const runtime of this.runtime.values()) { runtime.since = now; runtime.lateAfterMs = undefined }
    }
  }

  private runningStatus(record: StreamRecord): LiveStatus {
    return this.shown(record).paused ? 'paused' : record.opened ? 'live' : 'connecting'
  }

  private pausedNow(): boolean { return this.userPaused || this.hiddenPaused }

  // ---- What the backend runs -------------------------------------------------------------------------------------

  private desired(): Wanted {
    const statusOnly = this.statusOnly && !this.userPaused
    const workspaceThrottled = this.workspaceThrottled && !this.userPaused
    const probes = new Map<LiveProbeId, ProbeSettings>()
    for (const [probe, settings] of this.settings) {
      if (statusOnly) {
        const tables = (this.service.catalog.probes[probe]?.tables?.length ?? 0) > 0
        const interval = this.service.catalog.probes[probe]?.intervalMs.max ?? limits.live.intervalMs.max
        probes.set(probe, tables ? { ...settings, paused: true } : { ...settings, intervalMs: Math.min(interval, Math.max(liveServiceLimits.statusOnlyIntervalMs, settings.intervalMs)) })
      } else if (workspaceThrottled) {
        const interval = this.service.catalog.probes[probe]?.intervalMs.max ?? limits.live.intervalMs.max
        probes.set(probe, { ...settings, intervalMs: Math.min(interval, Math.max(limits.live.hiddenIntervalMs, settings.intervalMs)) })
      } else {
        probes.set(probe, settings)
      }
    }
    return { paused: !statusOnly && this.pausedNow(), probes }
  }

  /** What the view shows: what it wants, or, while the backend refuses the change, what the backend still runs. A refused
   *  pause never reads Paused while the server is still sampled. */
  private shown(record = this.stream): Wanted {
    if (!record?.refused) return this.desired()
    const sent = record.sent
    return { paused: sent.paused, probes: new Map([...sent.probes].map(([probe, settings]) => [probe, sent.virtual ? { ...settings, paused: true } : settings])) }
  }

  /** The update that takes the backend from `sent` to `wanted`, or undefined when they already agree. */
  private patchFor(sent: Sent, wanted: Wanted): LivePatch | undefined {
    const patch: LivePatch = {}
    const probes: LiveProbePatch[] = []
    const unpause = sent.virtual && !wanted.paused
    if (!sent.virtual && sent.paused !== wanted.paused) patch.paused = wanted.paused
    for (const [probe, want] of wanted.probes) {
      const had = sent.probes.get(probe)!
      const entry: LiveProbePatch = { probe }
      const clear: ('sort' | 'view' | 'filter')[] = []
      if (want.intervalMs !== had.intervalMs) entry.intervalMs = want.intervalMs
      // Subscribed while paused: every probe was paused, so resuming unpauses each one the view runs.
      const hadPaused = sent.virtual ? true : had.paused
      if (unpause || !sent.virtual) { if (want.paused !== hadPaused) entry.paused = want.paused }
      if (!sameSort(want.sort, had.sort)) { if (want.sort) entry.sort = want.sort; else clear.push('sort') }
      if (want.view !== had.view) { if (want.view) entry.view = want.view; else clear.push('view') }
      if (!sameFilter(want.filter, had.filter)) { if (want.filter) entry.filter = want.filter; else clear.push('filter') }
      if (clear.length) entry.clear = clear
      if (Object.keys(entry).length > 1) probes.push(entry)
    }
    if (probes.length) patch.probes = probes
    if (this.args !== sent.args && this.args) patch.args = this.args
    return Object.keys(patch).length ? patch : undefined
  }

  /** Whether every source arg and probe view/filter currently wanted already matches what the backend accepted. */
  private filtersMatch(sent: Sent): boolean {
    if (this.args !== sent.args) return false
    for (const [probe, want] of this.settings) {
      const had = sent.probes.get(probe)
      if (!had || want.view !== had.view || !sameFilter(want.filter, had.filter)) return false
    }
    return true
  }

  /** Brings the backend to what the view wants, one update at a time, each from what the backend last accepted. */
  private queueSync(): void {
    if (this.syncQueued) return
    this.syncQueued = true
    this.enqueue(async () => {
      this.syncQueued = false
      for (;;) {
        const record = this.stream
        if (!record || this.disposed) return
        const ready = await record.ready
        if (record !== this.stream || this.disposed) continue
        if (!ready) return
        const wanted = this.desired()
        const patch = this.patchFor(record.sent, wanted)
        const argsSeq = this.argsSeq
        const refreshSeq = this.refreshArgsSeq
        const wantRefresh = this.refreshOnArgs && !!patch?.args && !this.pausedNow()
        const merged = wantRefresh ? { ...patch, refresh: true as const } : patch
        const tracks = [...this.tracks].filter(([key, track]) => record.tracked.get(key) !== track.seq).slice(0, limits.live.probes)
        const update: LivePatch | undefined = tracks.length ? { ...merged, track: tracks.map(([, track]) => ({ probe: track.probe, table: track.table, seq: track.seq, keys: [...track.keys], ...track.linger !== undefined ? { linger: track.linger } : {} })) } : merged
        for (const [key, track] of tracks) this.remember(key, track.seq, track.keys)
        if (!update) {
          if (this.refreshArgsSeq === refreshSeq) this.refreshOnArgs = false
          if (this.filtersMatch(record.sent) && !record.refused) this.argsAckSeq = Math.max(this.argsAckSeq, argsSeq)
          // The view came back to what the backend runs: a refusal no longer matters.
          if (record.refused) this.accepted(record)
          return
        }
        const sent: Sent = { paused: wanted.paused, virtual: record.sent.virtual && wanted.paused, args: this.args, probes: new Map([...wanted.probes].map(([probe, settings]) => [probe, { ...settings }])) }
        this.counts.updates++
        this.counts.lastPatch = update
        const tracksFilterOrArgs = !!patch?.args || !!patch?.probes?.some(entry =>
          'view' in entry || 'filter' in entry || !!entry.clear?.some(item => item === 'view' || item === 'filter')
        )
        if (tracksFilterOrArgs) this.argsInFlightSeq = argsSeq
        const result = await record.live.update(update)
        if (this.argsInFlightSeq === argsSeq) this.argsInFlightSeq = 0
        if (record !== this.stream) continue
        if (!result.ok) { this.refused(record, result); return }
        if (tracksFilterOrArgs) {
          if (patch?.args && this.refreshArgsSeq === refreshSeq) this.refreshOnArgs = false
          this.argsAckSeq = Math.max(this.argsAckSeq, argsSeq)
          for (const { probe, rereads } of result.value.probes) if (rereads) this.unread(probe, argsSeq, rereads)
        }
        record.sent = sent
        for (const [key, track] of tracks) record.tracked.set(key, track.seq)
        this.accepted(record, result.value)
      }
    })
  }

  /** The update of args `seq` needs a read of `probe`, which a sample that came before the update's answer may already hold. */
  private unread(probe: LiveProbeId, seq: number, rereads: number): void {
    this.probeArgsUnread.set(probe, { seq, rereads })
    const applied = this.probeArgsApplied.get(probe) ?? 0
    if ((this.probeAnswers.get(probe) ?? 0) >= rereads) {
      this.probeArgsApplied.set(probe, Math.max(applied, seq))
      this.probeArgsSampled.set(probe, Math.max(this.probeArgsSampled.get(probe) ?? 0, seq))
    } else if (applied >= seq) this.probeArgsApplied.set(probe, seq - 1) // Held rows sorted again meanwhile had passed for the answer.
  }

  /** A probe's new interval says when its next sample is late, never that the last one was: a shorter one counts from now,
   *  and one chosen while the probe is paused waits for the probe to run. */
  private retime(record: StreamRecord, probe: LiveProbeId, runtime: ProbeRuntime, intervalMs: number): void {
    const before = runtime.effectiveIntervalMs
    runtime.effectiveIntervalMs = intervalMs
    if (before === undefined || before === intervalMs) return
    const lateAfter = runtime.lateAfterMs ?? 2 * before
    if (record.sent.paused || record.sent.probes.get(probe)?.paused) runtime.lateAfterMs = lateAfter
    else runtime.lateAfterMs = intervalMs < before && runtime.since !== undefined ? Math.min(lateAfter, this.service.now() - runtime.since + 2 * intervalMs) : undefined
  }

  /** The backend took an update (or no longer needs the refused one): the view shows what it wants again. */
  private accepted(record: StreamRecord, result?: LiveUpdateResult): void {
    for (const probe of result?.probes ?? []) {
      const runtime = this.runtime.get(probe.probe)
      if (runtime) this.retime(record, probe.probe, runtime, probe.effectiveIntervalMs)
    }
    record.refused = undefined
    this.retries = 0
    this.clearTimer('retryTimer')
    if (this.updateError) { this.error = undefined; this.updateError = false }
    this.restatus(record)
    this.armStale()
    this.changed()
  }

  /** The backend refused an update: the view shows what it still runs and why, and one refused for now goes again after
   *  a back-off. The update to a stream that is ending says nothing; its end will. */
  private refused(record: StreamRecord, result: { error: string; code?: ErrorCode }): void {
    if (result.code !== undefined && endingCodes.has(result.code)) return
    const code = result.code ?? 'BACKEND_ERROR'
    record.refused = { code, message: result.error }
    this.reportUpdateError(code, result.error)
    if (retryCodes.has(code)) {
      this.clearTimer('retryTimer')
      const delay = Math.min(liveServiceLimits.retryMs.max, liveServiceLimits.retryMs.first * 2 ** this.retries++)
      this.retryTimer = this.service.timers.setTimeout(() => { this.retryTimer = undefined; this.queueSync() }, delay)
    }
    this.restatus(record)
    this.armStale()
    this.changed()
  }

  private reportUpdateError(code: ErrorCode, message: string): void {
    this.error = { code, message }
    this.updateError = true
    this.changed()
  }

  /** Updates go one at a time, in order: a resume never overtakes the pause before it. */
  private enqueue(task: () => Promise<void> | void): void {
    this.chain = this.chain.then(task).catch(onUnexpectedError)
  }

  // ---- The handle's API ------------------------------------------------------------------------------------------

  setProbe(probe: LiveProbeId, patch: LiveProbeOptions): void {
    const settings = this.settings.get(probe)
    if (!settings || this.disposed) return
    const catalogue = this.service.catalog.probes[probe]?.intervalMs
    const next: ProbeSettings = { ...settings }
    if ('intervalMs' in patch) next.intervalMs = clamp(patch.intervalMs ?? catalogue?.default ?? settings.intervalMs, catalogue?.min ?? limits.live.intervalMs.min, catalogue?.max ?? limits.live.intervalMs.max)
    if ('paused' in patch) next.paused = !!patch.paused
    for (const key of ['sort', 'view', 'filter'] as const) {
      if (!(key in patch)) continue
      if (patch[key] === undefined) delete next[key]
      else Object.assign(next, { [key]: patch[key] })
    }
    const interval = next.intervalMs !== settings.intervalMs
    const unpaused = settings.paused && !next.paused
    const filterOrView = next.view !== settings.view || !sameFilter(next.filter, settings.filter)
    const discrete = next.paused !== settings.paused || !sameSort(next.sort, settings.sort) || filterOrView
    this.settings.set(probe, next)
    if (filterOrView) this.argsSeq++
    if (interval) this.service.rebalance()
    if (!interval && !discrete) return
    if (unpaused) {
      const runtime = this.runtime.get(probe)
      if (runtime && runtime.since !== undefined) { runtime.since = this.service.now(); runtime.lateAfterMs = undefined }
    }
    this.armStale()
    // Reflect the updated probe state immediately in snapshots so discrete controls (interval pickers, sort headers, rank chips, view tiles) do not lag behind clicks.
    this.changed()
    this.queueSync()
  }

  setArgs(args: LiveArgs, options?: { readonly refresh?: boolean }): void {
    if (this.disposed) return
    this.args = args
    this.argsSeq++
    if (options?.refresh) { this.refreshOnArgs = true; this.refreshArgsSeq++ }
    this.queueSync()
  }

  setUserPaused(paused: boolean): void {
    if (this.disposed || this.userPaused === paused) return
    this.userPaused = paused
    // A hidden view the user pauses stays paused when they resume it until it shows again, and goes dormant in time.
    if (paused && this.statusOnly) {
      this.hiddenPaused = true
      this.leaveStatusOnly()
      this.armDormant(this.service.now())
    }
    this.resumeRunning()
  }

  refresh(): void {
    if (this.disposed || this.waiting) return
    if (this.status === 'dormant' || this.retryable()) { this.restart(); return }
    const record = this.stream
    if (!record || this.pausedNow()) return
    this.enqueue(async () => {
      if (!await record.ready || record !== this.stream) return
      this.counts.updates++
      this.counts.lastPatch = { refresh: true }
      const result = await record.live.update({ refresh: true })
      if (record !== this.stream) return
      if (!result.ok) { if (result.code === undefined || !endingCodes.has(result.code)) this.reportUpdateError(result.code ?? 'BACKEND_ERROR', result.error) }
      else if (this.updateError && !record.refused) { this.error = undefined; this.updateError = false; this.changed() }
    })
  }

  /** Ended by a failure (the backend's, or main's refusal) rather than by a disconnect, a cancel or its source's end, with
   *  the owner still on a connection: subscribing again may succeed (access granted, the server back). */
  private retryable(): boolean {
    if (this.status !== 'ended' || this.stream || this.pendingStart) return false
    if (this.ownerLost) return false
    return this.ended ? this.ended.ended === 'failed' : this.error !== undefined
  }

  probeOptions(probe: LiveProbeId): Readonly<LiveProbeOptions> | undefined {
    const settings = this.settings.get(probe)
    return settings && { ...settings, ...settings.sort ? { sort: settings.sort.map(key => ({ ...key })) } : {} }
  }

  track(probe: LiveProbeId, keys: readonly string[], table = 0, linger?: number): void {
    if (this.disposed || !this.settings.has(probe)) return
    // A key too long to send is left out, and so is its place among the lingering ones.
    const fits = (key: string) => key.length <= limits.live.keyCharacters
    const list = keys.filter(fits).slice(0, limits.live.trackedKeys)
    const lingering = linger === undefined ? undefined : Math.min(list.length, keys.slice(0, Math.max(0, linger)).filter(fits).length)
    this.tracks.set(probe + '/' + table, { probe, table, keys: list, seq: ++this.trackSeq, ...lingering !== undefined ? { linger: lingering } : {} })
    this.queueSync()
  }

  /** Keeps a track list as it is sent, for the samples that answer it by seq: every list since the newest answered one
   *  (answered), at most liveServiceLimits.trackHistory per table. */
  private remember(key: string, seq: number, keys: readonly string[]): void {
    const history = this.trackHistory.get(key) ?? []
    // A list sent again (after a refusal) is the same list.
    if (history.at(-1)?.seq === seq) return
    history.push({ seq, keys })
    if (history.length > liveServiceLimits.trackHistory) history.shift()
    this.trackHistory.set(key, history)
  }
  /** The keys of the list a sample answers. The backend accepts lists in seq order and answers the one it held when the
   *  sample came due, so once a sample answers a seq, no later sample answers an older one: those lists go. */
  private answered(key: string, seq: number): readonly string[] | undefined {
    const history = this.trackHistory.get(key)
    const index = history?.findIndex(item => item.seq === seq) ?? -1
    if (!history || index < 0) return undefined
    history.splice(0, index)
    return history[0].keys
  }

  ring(probe: LiveProbeId): MetricRing | undefined { return this.rings.get(probe) }
  table(probe: LiveProbeId, index = 0): LiveTable | undefined { return this.tables.get(probe)?.get(index) }
  argsState(probe: LiveProbeId): { readonly seq: number; readonly appliedSeq: number } {
    return { seq: this.argsSeq, appliedSeq: this.probeArgsApplied.get(probe) ?? 0 }
  }
  sampledSeq(probe: LiveProbeId): number { return this.probeArgsSampled.get(probe) ?? 0 }

  onTick(listener: (tick: AppliedTick) => void): Disposable {
    this.tickListeners.add(listener)
    return { dispose: () => { this.tickListeners.delete(listener) } }
  }

  onRings(listener: () => void): Disposable {
    this.ringListeners.add(listener)
    return { dispose: () => { this.ringListeners.delete(listener) } }
  }

  /** The service resized at least one of this view's rings. */
  ringsResized(): void {
    for (const listener of [...this.ringListeners]) {
      try { listener() } catch (error) { onUnexpectedError(error) }
    }
  }

  frames(): LiveFrames {
    const { lastPatch, ...counts } = this.counts
    return { ...counts, awaitingEnd: this.pendingStart, ...lastPatch ? { lastPatch } : {} }
  }

  /** The rings this handle wants for the history setting and each probe's interval (before memory caps). */
  wantedRings(): { ring: MetricRing; capacity: number }[] {
    const minutes = this.service.settings['liveData.historyMinutes']
    return [...this.rings].map(([probe, ring]) => {
      const runtime = this.runtime.get(probe), settings = this.settings.get(probe)
      const interval = Math.max(limits.live.intervalMs.min, clamp(settings?.intervalMs ?? limits.live.intervalMs.min, runtime?.opened?.minIntervalMs ?? 0, runtime?.opened?.maxIntervalMs ?? limits.live.intervalMs.max))
      return { ring, capacity: Math.min(ringMaxCapacity, Math.ceil(minutes * 60_000 / interval)) }
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopOwner()
    this.stop()
    for (const timer of ['pauseTimer', 'dormantTimer', 'staleTimer', 'retryTimer'] as const) this.clearTimer(timer)
    // A finished source's last tables were kept for the view; nothing reads them now.
    if (this.kept.length) void this.service.client.release(this.kept)
    this.kept = []
    this.tickListeners.clear()
    this.ringListeners.clear()
    if (this.status !== 'lost') this.status = 'ended'
    this.snapshot = this.build()
    for (const listener of [...this.listeners]) {
      try { listener() } catch (error) { onUnexpectedError(error) }
    }
    this.listeners.clear()
    this.service.removed(this)
    // After it left the service's list, so the slot goes to another view.
    this.leaveStatusOnly()
  }

  // ---- Snapshots -------------------------------------------------------------------------------------------------

  /** The stale deadline closest ahead: a probe that delivered nothing for twice its interval turns stale then. */
  private armStale(): void {
    this.clearTimer('staleTimer')
    if (this.disposed || !this.stream) return
    const shown = this.shown()
    if (shown.paused) return
    const now = this.service.now()
    let next = Number.POSITIVE_INFINITY
    for (const [probe, runtime] of this.runtime) {
      const deadline = this.staleAt(probe, runtime, shown)
      if (deadline !== undefined && deadline > now) next = Math.min(next, deadline)
    }
    if (next !== Number.POSITIVE_INFINITY) this.staleTimer = this.service.timers.setTimeout(() => { this.staleTimer = undefined; this.changed(); this.armStale() }, next - now)
  }

  private staleAt(probe: LiveProbeId, runtime: ProbeRuntime, shown: Wanted): number | undefined {
    const want = shown.probes.get(probe)
    if (runtime.since === undefined || !want || want.paused || runtime.opened?.state === 'unavailable') return undefined
    return runtime.since + (runtime.lateAfterMs ?? 2 * (runtime.effectiveIntervalMs ?? want.intervalMs))
  }

  private build(): LiveSnapshot {
    const now = this.service.now()
    const shown = this.shown()
    const running = !!this.stream && (this.status === 'live' || this.status === 'connecting' || this.status === 'paused')
    const probes: Record<string, LiveProbeSnapshot> = {}
    for (const [probe, settings] of this.settings) {
      const runtime = this.runtime.get(probe)!
      const want = shown.probes.get(probe)!
      const requested = this.stream?.sent.probes.get(probe)?.intervalMs
      const stale = this.staleAt(probe, runtime, shown)
      const state: LiveProbeState = runtime.opened?.state === 'unavailable' ? 'unavailable'
        : !running || shown.paused || want.paused ? 'paused'
          : runtime.error ? 'failing'
            : stale !== undefined && now >= stale ? 'stale'
              : runtime.opened?.state === 'limited' ? 'limited' : 'fresh'
      probes[probe] = {
        state, intervalMs: settings.intervalMs, effectiveIntervalMs: runtime.effectiveIntervalMs ?? want.intervalMs,
        ...requested !== undefined && requested > settings.intervalMs && !this.stream?.refused ? { requestedIntervalMs: requested } : {},
        ...runtime.lastSampleAt !== undefined ? { lastSampleAt: runtime.lastSampleAt } : {}, ...runtime.lateAfterMs !== undefined ? { lateAfterMs: runtime.lateAfterMs } : {}, ...runtime.costMs !== undefined ? { costMs: runtime.costMs } : {},
        ...runtime.error ? { error: runtime.error } : {}, ...runtime.opened?.reason ? { reason: runtime.opened.reason } : {}, ...runtime.opened?.note ? { note: runtime.opened.note } : {},
        ...(this.probeArgsUnread.get(probe)?.seq ?? 0) > (this.probeArgsApplied.get(probe) ?? 0) ? { argsWait: true as const } : {}
      }
    }
    // A pause the backend has not taken back (a refused resume) is nobody's wish: it reads Paused, with the error.
    const pausedBy = this.status === 'dormant' ? (this.userPaused ? 'user' : this.waiting ? undefined : 'hidden')
      : this.status === 'paused' ? (this.userPaused ? 'user' : this.hiddenPaused ? 'hidden' : undefined) : undefined
    return {
      status: this.status, ...pausedBy ? { pausedBy } : {}, ...this.statusOnly && !this.userPaused && this.stream ? { hiddenMode: 'statusOnly' as const } : {}, ...this.waiting ? { waiting: true as const } : {},
      ...this.shared !== undefined && running ? { shared: this.shared } : {}, probes, connectionId: this.connectionId,
      ...this.stream ? { subscriptionId: this.stream.subscriptionId } : {}, ...this.spid !== undefined && this.stream ? { spid: this.spid } : {},
      ...this.ended ? { ended: this.ended } : {}, ...this.error ? { error: this.error } : {}
    }
  }

  /** Listeners hear of changes once a frame; the service's list follows. */
  private changed(): void {
    if (this.notifyQueued || this.disposed) { this.service.changed(); return }
    this.notifyQueued = true
    this.service.defer(() => {
      this.notifyQueued = false
      if (this.disposed) return
      this.snapshot = this.build()
      for (const listener of [...this.listeners]) {
        try { listener() } catch (error) { onUnexpectedError(error) }
      }
      // The list follows once this view's snapshot is current, so a reader of both (Object Explorer's footer) sees it.
      this.service.changed()
    })
  }

  private clearTimer(name: 'pauseTimer' | 'dormantTimer' | 'staleTimer' | 'retryTimer'): void {
    if (name === 'pauseTimer') this.pauseArmedAt = undefined
    if (name === 'dormantTimer') this.dormantArmedAt = undefined
    if (this[name] === undefined) return
    this.service.timers.clearTimeout(this[name])
    this[name] = undefined
  }
}

function clamp(value: number, min: number, max: number): number { return Math.min(max, Math.max(min, Math.round(value))) }
