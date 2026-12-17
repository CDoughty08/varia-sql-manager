import { formatBytes, formatDollars } from '../../../shared/bigquery/cost'
import { incompleteText, pricedBytes, type CostPrompt } from '../../../shared/bigquery/dry-run'
import type { SettingKey, SettingValue } from '../../../shared/settings/catalog'
import { SnapshotStore } from '../core/store'
import { isQueryDocument } from '../documents'
import type { DocumentService } from './documents'
import type { CostOptOutScope, CostPromptAnswer, CostPromptRequest } from './bigquery-cost'

type IncompleteWarningSettings = { get<K extends SettingKey>(key: K): SettingValue<K> }

const pendingIncompleteOff = new WeakMap<object, number>()

/** Whether BigQuery incomplete-estimate warnings are currently enabled, accounting for any in-flight opt-out write on `settings`. */
export function isIncompleteWarningEnabled(settings: IncompleteWarningSettings): boolean {
  return settings.get('queryExecution.bigQuery.incompleteEstimateWarning') && !(pendingIncompleteOff.get(settings) ?? 0)
}

/** Synchronously suppresses incomplete-estimate warnings for `settings` while `persist()` writes the setting, so queued prompts see the opt-out immediately. */
export function disableIncompleteWarning(settings: object, persist: () => Promise<unknown>): Promise<unknown> {
  const next = (pendingIncompleteOff.get(settings) ?? 0) + 1
  pendingIncompleteOff.set(settings, next)
  let run: Promise<unknown>
  try {
    run = Promise.resolve(persist())
  } catch (error) {
    run = Promise.reject(error)
  }
  return run.finally(() => {
    const current = (pendingIncompleteOff.get(settings) ?? 1) - 1
    if (current <= 0) pendingIncompleteOff.delete(settings)
    else pendingIncompleteOff.set(settings, current)
  })
}

/** One BigQuery target flagged in a multi-project (Cross-Engine) cost prompt. */
export interface MultiProjectCostEntry {
  readonly connectionId: string
  readonly label: string
  readonly dataset?: string
  readonly environment?: string
  readonly prompt: CostPrompt
  readonly thresholdBytes: number
  /** True when the threshold came from the connection's Advanced Properties rather than Tools › Options. */
  readonly ownThreshold?: true
  /** The cap the job will carry (the connection's, else Options'), in bytes. */
  readonly cap?: number
}

/** A single aggregated cost prompt listing every BigQuery project exceeding its threshold or with an incomplete estimate. */
export interface MultiProjectCostPromptRequest {
  readonly kind: 'multi'
  readonly projects: readonly MultiProjectCostEntry[]
  readonly prices: boolean
  readonly totalBytes: number
  /** Total BigQuery targets in the run (may exceed `projects.length` when some targets are below threshold). */
  readonly totalProjectCount?: number
  /** The run is a query tab's: Don't ask again offers "in this tab" beside the projects' connections. */
  readonly tabScope?: true
  /** The query tab the run is for: the prompt shows over that query's editor, in its window. */
  readonly tabId?: string
}

/** Whether a prompt still asks; `onScreen`: it is on screen now (a recheck), when only whether it asks at all matters (the
 *  threshold, cap and prices it shows are drawn live), not whether what it was built from changed. */
export type StillAsks = (onScreen: boolean) => boolean

interface Pending {
  readonly id: number
  readonly request: CostPromptRequest
  readonly resolve: (answer: CostPromptAnswer) => void
  readonly stillAsks?: StillAsks
  readonly onAnswer?: (answer: CostPromptAnswer) => void
}

interface PendingMulti {
  readonly id: number
  readonly request: MultiProjectCostPromptRequest
  readonly resolve: (answer: CostPromptAnswer) => void
  readonly stillAsks?: StillAsks
  readonly onAnswer?: (answer: CostPromptAnswer) => void
}

/** A prompt shown or waiting: a query tab's (`tabId`, shown over that query's editor) or one that belongs to no tab. */
export type QueuedCostPrompt = ({ readonly kind: 'single' } & Pending) | ({ readonly kind: 'multi' } & PendingMulti)
type QueueItem = QueuedCostPrompt & { readonly tabId?: string }

const noTabs: ReadonlyMap<string, QueuedCostPrompt> = new Map()

export interface CostPromptSnapshot {
  /** The prompt that belongs to no tab (Script As, a definition, the index's billed build), shown over the main window. */
  readonly pending?: Pending
  readonly pendingMulti?: PendingMulti
  /** Each query tab's own prompt, shown over that query's editor in whichever window holds it (`QueryCostPrompt`). */
  readonly tabs: ReadonlyMap<string, QueuedCostPrompt>
}

/** The Don't ask again choice drawn on an open prompt, kept here so it survives the prompt's editor moving to another window. */
export interface CostPromptDraft {
  readonly checked: boolean
  readonly scope: CostOptOutScope
}

export type ModalPromptOwner = 'cost' | 'multi' | 'safety'

/**
 * Non-preemptive turn coordinator shared by `BigQueryCostPrompt` and `MultiExecuteDialog` so whichever modal is
 * already open stays mounted uninterrupted until its current prompt queue drains (never unmounting an open dialog
 * mid-interaction when a background prompt of the other kind arrives). A query tab's own cost prompt is drawn over its
 * editor, not as a modal, and takes no turn.
 */
export class PromptTurnLock extends SnapshotStore<ModalPromptOwner | undefined> {
  private readonly waiting = new Set<ModalPromptOwner>()
  constructor() { super(undefined) }

  /** Requests ownership for `owner` while it has a pending prompt. Returns true if `owner` now holds the turn. */
  claim(owner: ModalPromptOwner): boolean {
    const current = this.getSnapshot()
    if (current === owner) return true
    if (current === undefined) {
      this.waiting.delete(owner)
      this.publish(owner)
      return true
    }
    this.waiting.add(owner)
    return false
  }

  /** Releases ownership (or cancels a waiting claim) for `owner` and grants the turn to any waiting peer. */
  release(owner: ModalPromptOwner): void {
    this.waiting.delete(owner)
    if (this.getSnapshot() !== owner) return
    const next = this.waiting.values().next().value as ModalPromptOwner | undefined
    if (next) this.waiting.delete(next)
    this.publish(next)
  }

  reset(): void {
    this.waiting.clear()
    if (this.getSnapshot() !== undefined) this.publish(undefined)
    this.clearListeners()
  }
}

const turnLocks = new WeakMap<CostPromptService, PromptTurnLock>()

/** Returns the non-preemptive modal turn lock associated with a `CostPromptService` instance. */
export function promptTurnLockFor(costPrompts: CostPromptService): PromptTurnLock {
  let lock = turnLocks.get(costPrompts)
  if (!lock) {
    lock = new PromptTurnLock()
    turnLocks.set(costPrompts, lock)
  }
  return lock
}

export interface CostPromptServiceOptions {
  /** Whether a query tab can show its own prompt (it is an open query document); otherwise its prompt shows as one that
   *  belongs to no tab, over the main window, so it is never left where nothing draws it. */
  readonly hostsTab?: (tabId: string) => boolean
}

/**
 * The cost prompts waiting for an answer (docs/bigquery.md, Cost). Each query tab has its own queue, shown one at a time
 * over that query's editor in whichever window holds it, so tabs in different windows ask side by side and a run in one
 * never hides or replaces another's prompt. Prompts that belong to no tab share one more queue, which BigQueryCostPrompt
 * shows over the main window, one at a time (it is modal). Within a queue a later prompt waits its turn rather than
 * replacing the one on screen, so an answer always goes to the query it was shown for; a waiting prompt's run can still be
 * cancelled. Single-project and multi-project (Cross-Engine) prompts share a tab's queue so they never stack.
 */
export class CostPromptService extends SnapshotStore<CostPromptSnapshot> {
  private readonly windowQueue: QueueItem[] = []
  private readonly tabQueues = new Map<string, QueueItem[]>()
  private readonly drafts = new Map<number, CostPromptDraft>()
  private readonly focused = new Set<number>()
  private readonly focusRequests = new Set<number>()
  private readonly hostsTab: (tabId: string) => boolean
  private readonly presenters = new Map<string, Set<() => boolean>>()
  private next = 0
  private disposed = false
  /** The scope last chosen for Don't ask again, which the next prompt's dropdown starts on (this session only). */
  lastScope: CostOptOutScope = 'tab'
  constructor(options: CostPromptServiceOptions = {}) {
    super({ tabs: noTabs })
    this.hostsTab = options.hostsTab ?? (() => true)
  }
  /** Shows a single-project prompt (after any shown before it in its tab, or with no tab, in the main window); `signal`
   *  (Cancel, or the tab closing) closes it as Cancel would.
   *  `stillAsks` is checked again when a waiting prompt's turn comes, and for a prompt on screen when another prompt's
   *  answer opts out (Don't ask again) or a cost setting changes (`recheck`; with `onScreen` true): that may have made it
   *  moot, and it then resolves `moot` without showing
   *  (the caller works out what to ask, if anything). `onAnswer` applies an answer (its Don't ask again) before any other
   *  prompt is checked, so that check sees it. */
  ask(request: CostPromptRequest, signal?: AbortSignal, stillAsks?: StillAsks, onAnswer?: (answer: CostPromptAnswer) => void): Promise<CostPromptAnswer> {
    if (this.disposed || signal?.aborted) return Promise.resolve({ run: false })
    return this.enqueue(signal, (id, resolve) => ({ kind: 'single', id, request, resolve, ...this.owner(request.tabId), ...stillAsks ? { stillAsks } : {}, ...onAnswer ? { onAnswer } : {} }))
  }
  /** Shows a single multi-project prompt listing all flagged BigQuery projects together (never stacking N modals). */
  askMulti(request: MultiProjectCostPromptRequest, signal?: AbortSignal, stillAsks?: StillAsks, onAnswer?: (answer: CostPromptAnswer) => void): Promise<CostPromptAnswer> {
    if (this.disposed || signal?.aborted || !request.projects.length) return Promise.resolve({ run: false })
    return this.enqueue(signal, (id, resolve) => ({ kind: 'multi', id, request, resolve, ...this.owner(request.tabId), ...stillAsks ? { stillAsks } : {}, ...onAnswer ? { onAnswer } : {} }))
  }
  /** The prompt shown for this query tab, if any. */
  shownFor(tabId: string): QueuedCostPrompt | undefined { return this.getSnapshot().tabs.get(tabId) }
  /** Every prompt on screen, oldest first: the tabs' and the one that belongs to no tab. */
  shown(): readonly QueuedCostPrompt[] {
    const { pending, pendingMulti, tabs } = this.getSnapshot()
    const windowHead = this.windowQueue[0]
    const all: QueuedCostPrompt[] = [...tabs.values()]
    if (windowHead && (pending ?? pendingMulti)?.id === windowHead.id) all.push(windowHead)
    return all.sort((a, b) => a.id - b.id)
  }
  /** Answers the prompt with this id, only while it is on screen: a second click or Enter never answers the next one. */
  answer(id: number, answer: CostPromptAnswer): void {
    const active = this.shown().find(item => item.id === id) as QueueItem | undefined
    if (!active) return
    if (answer.run && answer.dontAskAgain && answer.scope) this.lastScope = answer.scope
    // An opt-out may make another tab's prompt on screen moot: it is checked again, as a waiting one is.
    this.settle(active, answer, answer.run && !!answer.dontAskAgain)
  }
  /** The Don't ask again choice drawn on the open prompt with this id, if it was changed. */
  draft(id: number): CostPromptDraft | undefined { return this.drafts.get(id) }
  setDraft(id: number, draft: CostPromptDraft): void {
    if (this.shown().some(item => item.id === id)) this.drafts.set(id, draft)
  }
  /** Notes whether focus is in the open prompt with this id, so its query, drawn again in another window, takes it back. */
  noteFocus(id: number, inPrompt: boolean): void {
    if (inPrompt && this.shown().some(item => item.id === id)) this.focused.add(id)
    else this.focused.delete(id)
  }
  hadFocus(id: number): boolean { return this.focused.has(id) }
  /** The query was focused while its prompt asks but before it is drawn (its tab just came into view): the prompt takes
   *  focus as it is drawn (`takeFocusRequest`), though its window may not have the keyboard yet. */
  requestFocus(tabId: string): void {
    const shown = this.shownFor(tabId)
    if (shown) this.focusRequests.add(shown.id)
  }
  takeFocusRequest(id: number): boolean { return this.focusRequests.delete(id) }
  /** A query drawn in a window registers whether its prompt would be seen there now (`onScreen`): the query is in view, in
   *  the window the user is in. Returns the unregister. */
  present(tabId: string, onScreen: () => boolean): () => void {
    let set = this.presenters.get(tabId)
    if (!set) this.presenters.set(tabId, set = new Set())
    const own = set
    own.add(onScreen)
    return () => {
      own.delete(onScreen)
      if (!own.size && this.presenters.get(tabId) === own) this.presenters.delete(tabId)
    }
  }
  /** Whether this query's prompt would be seen where it is drawn: false for a tab not in view, a window the user is not
   *  in, or the main window showing SSIS Studio (`watchCostPromptNotices` then tells the user where they are). */
  onScreen(tabId: string): boolean {
    for (const check of this.presenters.get(tabId) ?? []) if (safe(check, false)) return true
    return false
  }
  /** Checks every prompt on screen again, after something other than an answer may have made it moot: Don't ask again
   *  turned off for a tab or a connection elsewhere, or a cost setting changed in Tools › Options. */
  recheck(): void {
    if (!this.disposed) this.show(true)
  }
  /** True while the published head of the main window's prompts (those that belong to no tab) still satisfies its
   *  `stillAsks` predicate (e.g. before mounting after waiting on `PromptTurnLock`). */
  headStillValid(): boolean {
    const head = this.windowQueue[0]
    return !!head && (!head.stillAsks || safe(() => head.stillAsks!(false)))
  }
  /** Re-checks the main window's head prompt's `stillAsks` predicate (e.g. when `PromptTurnLock` grants the turn after
   *  another modal closed), resolving moot prompts and advancing the queue without flashing them on screen. */
  revalidate(): void {
    const head = this.windowQueue[0]
    if (!head || !head.stillAsks || safe(() => head.stillAsks!(false))) return
    this.windowQueue.shift()
    this.forget(head.id)
    head.resolve({ run: true, moot: true })
    this.show()
  }
  /** Moves the prompts of a tab that can no longer show them (it closed, or stopped being a query, before its run was
   *  stopped) to the main window, after any stop the same change makes, so no prompt waits where nothing draws it. */
  rehome(): void {
    if (this.disposed || !this.tabQueues.size) return
    queueMicrotask(() => {
      if (this.disposed) return
      let moved = false
      for (const [tabId, queue] of [...this.tabQueues]) {
        if (safe(() => this.hostsTab(tabId), false)) continue
        this.tabQueues.delete(tabId)
        this.windowQueue.push(...queue)
        moved ||= queue.length > 0
      }
      if (moved) this.show()
    })
  }
  private forget(id: number): void { this.drafts.delete(id); this.focused.delete(id); this.focusRequests.delete(id) }
  private owner(tabId: string | undefined): { readonly tabId?: string } {
    return tabId && safe(() => this.hostsTab(tabId), false) ? { tabId } : {}
  }
  private enqueue(signal: AbortSignal | undefined, make: (id: number, resolve: (answer: CostPromptAnswer) => void) => QueueItem): Promise<CostPromptAnswer> {
    return new Promise(resolve => {
      const item = make(++this.next, resolve)
      signal?.addEventListener('abort', () => this.settle(item, { run: false }), { once: true })
      this.queueOf(item.tabId, true)!.push(item)
      this.show()
    })
  }
  private queueOf(tabId: string | undefined, create = false): QueueItem[] | undefined {
    if (tabId === undefined) return this.windowQueue
    let queue = this.tabQueues.get(tabId)
    if (!queue && create) this.tabQueues.set(tabId, queue = [])
    return queue
  }
  /** The queue that holds `item`: its tab's, or the main window's (it started there, or its tab went away). */
  private queueHolding(item: QueueItem): QueueItem[] | undefined {
    const own = this.queueOf(item.tabId)
    if (own?.includes(item)) return own
    return this.windowQueue.includes(item) ? this.windowQueue : undefined
  }
  private settle(item: QueueItem, answer: CostPromptAnswer, recheckShown = false): void {
    const queue = this.queueHolding(item)
    const index = queue?.indexOf(item) ?? -1
    if (!queue || index < 0) return
    queue.splice(index, 1)
    this.forget(item.id)
    try { item.onAnswer?.(answer) } catch { /* The answer still stands. */ }
    item.resolve(answer)
    this.show(recheckShown)
  }
  /** Publishes each queue's head. A head about to show (and, after an opt-out, one already on screen) whose `stillAsks`
   *  fails resolves `moot` instead, without showing. */
  private show(recheckShown = false): void {
    const snapshot = this.getSnapshot()
    const shownIds = new Set<number>([...snapshot.tabs.values()].map(item => item.id))
    const windowShown = snapshot.pending?.id ?? snapshot.pendingMulti?.id
    if (windowShown !== undefined) shownIds.add(windowShown)
    const advance = (queue: QueueItem[]) => {
      let head = queue[0]
      while (head && (recheckShown || !shownIds.has(head.id)) && head.stillAsks && !safe(() => head!.stillAsks!(shownIds.has(head!.id)))) {
        queue.shift()
        this.forget(head.id)
        head.resolve({ run: true, moot: true })
        head = queue[0]
      }
      return head
    }
    const tabs = new Map<string, QueuedCostPrompt>()
    for (const [tabId, queue] of [...this.tabQueues]) {
      const head = advance(queue)
      if (head) tabs.set(tabId, head)
      else this.tabQueues.delete(tabId)
    }
    const windowHead = advance(this.windowQueue)
    const sameTabs = tabs.size === snapshot.tabs.size && [...tabs].every(([tabId, item]) => snapshot.tabs.get(tabId) === item)
    if (sameTabs && windowHead?.id === windowShown) return
    this.publish({
      tabs: sameTabs ? snapshot.tabs : tabs.size ? tabs : noTabs,
      ...windowHead?.kind === 'single' ? { pending: windowHead } : windowHead?.kind === 'multi' ? { pendingMulti: windowHead } : {}
    })
  }
  dispose(): void {
    this.disposed = true
    const items = [...this.windowQueue.splice(0), ...[...this.tabQueues.values()].flatMap(queue => queue.splice(0))]
    this.tabQueues.clear()
    this.drafts.clear()
    this.focused.clear()
    this.presenters.clear()
    for (const item of items) item.resolve({ run: false })
    this.publish({ tabs: noTabs })
    this.clearListeners()
    turnLocks.get(this)?.reset()
  }
}

const safe = (check: () => boolean, fallback = true) => { try { return check() } catch { return fallback } }

/** "1.41 TiB (about $8.81 on demand)", or the bytes alone without prices. */
const figure = (bytes: number, prices: boolean) => prices ? `${formatBytes(bytes)} (about ${formatDollars(bytes)} on demand)` : formatBytes(bytes)

/** Don't ask again's two scopes in a tab's threshold prompt: the dropdown's words and the note under the row. */
export interface CostOptOutScopes {
  readonly tab: string
  readonly connection: string
  readonly notes: Readonly<Record<CostOptOutScope, string>>
}
const optOutScopes = (connection: string, plural = false): CostOptOutScopes => ({
  tab: 'in this tab', connection,
  notes: {
    tab: 'Until this tab closes or changes connection. Other tabs still ask.',
    connection: plural ? 'Saved with each connection. Their Advanced Properties turn the prompt back on.' : 'Saved with the connection. Its Advanced Properties turn the prompt back on.'
  }
})

/** The prompt's text (docs/bigquery.md, Cost): its title, sentence, the note under it, and the opt-out's label, with its
 *  scopes when a tab's threshold prompt offers "in this tab". */
export function costPromptText(request: CostPromptRequest): { readonly title: string; readonly sentence: string; readonly note: string; readonly optOut: string; readonly scopes?: CostOptOutScopes } {
  const { prompt, prices } = request
  const cap = request.cap === undefined ? 'No maximum bytes billed is set for this query.' : `BigQuery will not bill more than ${formatBytes(request.cap)} for it (its maximum bytes billed).`
  const estimate = 'Estimate from a free dry run.' + (prices ? ' Projects that use reserved capacity are not billed per byte.' : '')
  // A Job History Re-run names the job it runs again.
  const job = request.rerunOf === undefined ? undefined : request.rerunOf.length > 40 ? request.rerunOf.slice(0, 39) + '…' : request.rerunOf
  const title = job ? 'Re-run this job?' : 'Run this query?'
  if (prompt.kind === 'threshold')
    return { title, sentence: `${job ? `Re-running job ${job}` : 'This query'} will process ${figure(prompt.bytes, prices)}, more than the ${formatBytes(request.thresholdBytes)} threshold. Run it?`,
      note: `${estimate} ${cap}${request.ownThreshold ? ' The threshold is this connection\'s own, set in its Advanced Properties (Prompt above).' : ''}`,
      ...request.tabScope ? { optOut: "Don't ask again", scopes: optOutScopes(`for ${request.connection}`) } : { optOut: `Don't ask again for ${request.connection}` } }
  return { title, sentence: `The estimate for ${job ? `re-running job ${job}` : 'this query'}, ${figure(prompt.bytes, prices)}, may be low. ${incompleteText[prompt.reason]} Run it?`,
    note: `${estimate} ${cap}`, optOut: "Don't warn me about incomplete estimates again" }
}

export interface MultiCostPromptRow {
  readonly connectionId: string
  readonly label: string
  readonly dataset?: string
  readonly environment?: string
  readonly figure: string
  readonly detail: string
  readonly exceedsCap: boolean
  readonly capText?: string
}

export interface MultiCostPromptText {
  readonly title: string
  readonly sentence: string
  readonly rows: readonly MultiCostPromptRow[]
  readonly totalText: string
  readonly note: string
  readonly optOut: string
  readonly scopes?: CostOptOutScopes
}

/** Formatted copy and per-project rows for a multi-project (Cross-Engine) BigQuery cost prompt. */
export function multiCostPromptText(request: MultiProjectCostPromptRequest): MultiCostPromptText {
  const { projects, prices, totalBytes, totalProjectCount } = request
  const count = projects.length
  const thresholdProjects = projects.filter(entry => entry.prompt.kind === 'threshold')
  const title = count === 1 ? 'Run this query?' : `Run across ${count} BigQuery projects?`
  const sentence = thresholdProjects.length > 0
    ? count === 1
      ? `${projects[0]!.label} will process ${figure(projects[0]!.prompt.bytes, prices)}, more than its ${formatBytes(projects[0]!.thresholdBytes)} threshold. Run it?`
      : `${count} BigQuery projects require cost confirmation (total ${figure(totalBytes, prices)}). Run the query?`
    : count === 1
      ? `The estimate for ${projects[0]!.label}, ${figure(projects[0]!.prompt.bytes, prices)}, may be low. ${incompleteText[projects[0]!.prompt.kind === 'incomplete' ? projects[0]!.prompt.reason : 'unknown']} Run it?`
      : `Estimates for ${count} BigQuery projects may be low (total ${figure(totalBytes, prices)}). Run the query?`

  const rows: MultiCostPromptRow[] = projects.map(entry => {
    const exceedsCap = entry.cap !== undefined && entry.prompt.bytes > entry.cap
    const detail = entry.prompt.kind === 'threshold'
      ? `Exceeds ${entry.ownThreshold ? 'connection ' : ''}threshold (${formatBytes(entry.thresholdBytes)})`
      : incompleteText[entry.prompt.reason]
    const capText = entry.cap === undefined
      ? undefined
      : exceedsCap
        ? `Exceeds maximum bytes billed (${formatBytes(entry.cap)})`
        : `Maximum bytes billed: ${formatBytes(entry.cap)}`
    return {
      connectionId: entry.connectionId,
      label: entry.label,
      ...entry.dataset ? { dataset: entry.dataset } : {},
      ...entry.environment ? { environment: entry.environment } : {},
      figure: pricedBytes(entry.prompt.bytes, prices),
      detail,
      exceedsCap,
      ...capText ? { capText } : {}
    }
  })

  const scopeSuffix = totalProjectCount && totalProjectCount > count
    ? ` (${count} of ${totalProjectCount} BigQuery projects flagged)`
    : ''
  const totalText = `Total across ${count} ${count === 1 ? 'project' : 'projects'}${scopeSuffix}: ${figure(totalBytes, prices)}`
  const note = 'Estimates from free dry runs.' + (prices ? ' Projects that use reserved capacity are not billed per byte.' : '')
  const projectsScope = thresholdProjects.length === 1 ? `for ${thresholdProjects[0]!.label}` : `for these ${thresholdProjects.length} projects`
  if (thresholdProjects.length && request.tabScope)
    return { title, sentence, rows, totalText, note, optOut: "Don't ask again", scopes: optOutScopes(projectsScope, thresholdProjects.length > 1) }
  const optOut = thresholdProjects.length ? `Don't ask again ${projectsScope}` : "Don't warn me about incomplete estimates again"

  return { title, sentence, rows, totalText, note, optOut }
}

/**
 * The workbench's cost prompts: a query tab shows its own while it is an open query document, and a tab's waiting prompts
 * move to the main window when it stops being one (it closed, or became another kind, before its run stopped).
 */
export function createCostPrompts(documents: Pick<DocumentService, 'get' | 'subscribe'>): { readonly costPrompts: CostPromptService; readonly dispose: () => void } {
  const costPrompts = new CostPromptService({ hostsTab: tabId => isQueryDocument(documents.get(tabId)) })
  const homes = documents.subscribe(() => { costPrompts.rehome() })
  return { costPrompts, dispose: () => { homes() } }
}
