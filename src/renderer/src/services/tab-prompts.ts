import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

/** A prompt on screen: its id (answers name it) and what it asks. */
export interface TabPrompt<TRequest> {
  readonly id: number
  readonly request: TRequest
}

export interface TabPromptSnapshot<TRequest> {
  /** The prompt shown over the main window, as a modal: one whose tab cannot show it (it is not an open query). */
  readonly pending?: TabPrompt<TRequest>
  /** Each query tab's own prompt, shown over that query's editor in whichever window holds it. */
  readonly tabs: ReadonlyMap<string, TabPrompt<TRequest>>
}

export interface TabPromptQueueOptions {
  /** Whether a query tab can show its own prompt (it is an open query document); otherwise its prompt shows over the
   *  main window, so it is never left where nothing draws it. Every tab can when this is left out. */
  readonly hostsTab?: (tabId: string) => boolean
}

interface Queued<TRequest, TAnswer> extends TabPrompt<TRequest> {
  readonly tabId?: string
  readonly resolve: (answer: TAnswer) => void
  readonly stillValid?: () => boolean
}

const noTabs: ReadonlyMap<string, never> = new Map<string, never>()
const safe = (check: () => boolean, fallback = true) => { try { return check() } catch { return fallback } }

/** Where each query is drawn, and whether its prompt would be seen there now: a query drawn in a window registers a check
 *  (`present`), which a prompt queue's `onScreen` asks (docs/popout-windows.md, Query output travels with its tab). */
export class PromptPresenters {
  private readonly presenters = new Map<string, Set<() => boolean>>()
  /** Registers whether this query's prompt is seen where it is drawn now. Returns the unregister. */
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
  /** Whether any window that draws this query would show its prompt now. */
  onScreen(tabId: string): boolean {
    for (const check of this.presenters.get(tabId) ?? []) if (safe(check, false)) return true
    return false
  }
  clear(): void { this.presenters.clear() }
}

/**
 * The prompts a query's run waits on before it starts (the safety guardrail confirmation, the Run Mode prompt), queued per
 * query tab (docs/popout-windows.md): each tab's prompts show one at a time over that query's editor, in whichever window
 * holds it, so queries in different windows ask side by side and a run in one never hides another's prompt. A prompt
 * whose tab cannot show it waits in one more queue, shown over the main window as a modal. Within a queue a later prompt
 * waits its turn rather than replacing the one on screen, so an answer always goes to the run it was shown for; a waiting
 * prompt's run can still be cancelled (`signal`). `stillValid` is checked again when a waiting prompt's turn comes, and a
 * prompt no longer valid resolves as declined without showing.
 */
export class TabPromptQueue<TRequest extends { readonly tabId: string }, TAnswer> extends SnapshotStore<TabPromptSnapshot<TRequest>> implements Disposable {
  private readonly windowQueue: Queued<TRequest, TAnswer>[] = []
  private readonly tabQueues = new Map<string, Queued<TRequest, TAnswer>[]>()
  private readonly drafts = new Map<number, unknown>()
  private readonly focused = new Set<number>()
  private readonly focusRequests = new Set<number>()
  private readonly presenters = new PromptPresenters()
  private readonly hostsTab: (tabId: string) => boolean
  private next = 0
  private disposed = false

  /** `declined` answers a prompt that is cancelled, no longer valid, or still waiting when the queue is disposed. */
  constructor(private readonly declined: TAnswer, options: TabPromptQueueOptions = {}) {
    super({ tabs: noTabs })
    this.hostsTab = options.hostsTab ?? (() => true)
  }

  ask(request: TRequest, signal?: AbortSignal, stillValid?: () => boolean): Promise<TAnswer> {
    if (this.disposed || signal?.aborted) return Promise.resolve(this.declined)
    return new Promise(resolve => {
      const tabId = safe(() => this.hostsTab(request.tabId), false) ? request.tabId : undefined
      const item: Queued<TRequest, TAnswer> = { id: ++this.next, request, resolve, ...tabId !== undefined ? { tabId } : {}, ...stillValid ? { stillValid } : {} }
      signal?.addEventListener('abort', () => this.settle(item, this.declined), { once: true })
      this.queueOf(tabId, true)!.push(item)
      this.show()
    })
  }

  /** Answers the prompt with this id, only while it is on screen: a second click or Enter never answers the next one. */
  answer(id: number, answer: TAnswer): boolean {
    const item = this.shownItems().find(shown => shown.id === id)
    if (!item) return false
    this.settle(item, answer)
    return true
  }

  cancel(id: number): boolean { return this.answer(id, this.declined) }

  /** The prompt shown for this query tab, if any. */
  shownFor(tabId: string): TabPrompt<TRequest> | undefined { return this.getSnapshot().tabs.get(tabId) }

  /** True while the main window's head prompt is still valid (checked before it mounts after waiting for its turn). */
  headStillValid(): boolean {
    const head = this.windowQueue[0]
    return !!head && (!head.stillValid || safe(head.stillValid))
  }

  /** Drops the main window's head prompt if it is no longer valid, without flashing it on screen. */
  revalidate(): void {
    const head = this.windowQueue[0]
    if (!head || !head.stillValid || safe(head.stillValid)) return
    this.windowQueue.shift()
    this.forget(head.id)
    head.resolve(this.declined)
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

  /** What the user has entered in the open prompt with this id (a typed name, or a Run Mode choice with its finished dry
   *  runs), kept here so it survives the prompt being drawn again: its tab hidden and shown, or its query moved to
   *  another window. */
  draft<T>(id: number): T | undefined { return this.drafts.get(id) as T | undefined }
  setDraft(id: number, value: unknown): void {
    if (this.shownItems().some(item => item.id === id)) this.drafts.set(id, value)
  }

  /** Notes whether focus is in the open prompt with this id, so its query, drawn again in another window, takes it back. */
  noteFocus(id: number, inPrompt: boolean): void {
    if (inPrompt && this.shownItems().some(item => item.id === id)) this.focused.add(id)
    else this.focused.delete(id)
  }
  hadFocus(id: number): boolean { return this.focused.has(id) }
  /** The query was focused while its prompt asks but before it is drawn (its tab just came into view, or its notice's
   *  Show): the prompt takes focus as it is drawn (`takeFocusRequest`), though its window may not have the keyboard yet. */
  requestFocus(tabId: string): void {
    const shown = this.shownFor(tabId)
    if (shown) this.focusRequests.add(shown.id)
  }
  takeFocusRequest(id: number): boolean { return this.focusRequests.delete(id) }
  /** A query drawn in a window registers whether its prompt would be seen there now. Returns the unregister. */
  present(tabId: string, onScreen: () => boolean): () => void { return this.presenters.present(tabId, onScreen) }
  /** Whether this query's prompt would be seen where it is drawn: false for a tab not in view, a window the user is not
   *  in, or the main window showing SSIS Studio (`watchPromptNotices` then tells the user where they are). */
  onScreen(tabId: string): boolean { return this.presenters.onScreen(tabId) }

  /** Every prompt on screen: the tabs' and the main window's. */
  private shownItems(): Queued<TRequest, TAnswer>[] {
    const { pending, tabs } = this.getSnapshot()
    const shown = new Set<number>([...tabs.values()].map(item => item.id))
    if (pending) shown.add(pending.id)
    return [...this.windowQueue.slice(0, 1), ...[...this.tabQueues.values()].map(queue => queue[0]!)].filter(item => item && shown.has(item.id))
  }

  private forget(id: number): void { this.drafts.delete(id); this.focused.delete(id); this.focusRequests.delete(id) }

  private queueOf(tabId: string | undefined, create = false): Queued<TRequest, TAnswer>[] | undefined {
    if (tabId === undefined) return this.windowQueue
    let queue = this.tabQueues.get(tabId)
    if (!queue && create) this.tabQueues.set(tabId, queue = [])
    return queue
  }

  private settle(item: Queued<TRequest, TAnswer>, answer: TAnswer): void {
    // Its tab's queue, or the main window's (it started there, or its tab went away).
    const own = this.queueOf(item.tabId)
    const queue = own?.includes(item) ? own : this.windowQueue.includes(item) ? this.windowQueue : undefined
    const index = queue?.indexOf(item) ?? -1
    if (!queue || index < 0) return
    queue.splice(index, 1)
    this.forget(item.id)
    item.resolve(answer)
    this.show()
  }

  /** Publishes each queue's head. A head about to show that is no longer valid resolves as declined instead. */
  private show(): void {
    const snapshot = this.getSnapshot()
    const shownIds = new Set<number>([...snapshot.tabs.values()].map(item => item.id))
    if (snapshot.pending) shownIds.add(snapshot.pending.id)
    const advance = (queue: Queued<TRequest, TAnswer>[]) => {
      let head = queue[0]
      while (head && !shownIds.has(head.id) && head.stillValid && !safe(head.stillValid)) {
        queue.shift()
        this.forget(head.id)
        head.resolve(this.declined)
        head = queue[0]
      }
      return head
    }
    const tabs = new Map<string, TabPrompt<TRequest>>()
    for (const [tabId, queue] of [...this.tabQueues]) {
      const head = advance(queue)
      if (!head) { this.tabQueues.delete(tabId); continue }
      const current = snapshot.tabs.get(tabId)
      tabs.set(tabId, current?.id === head.id ? current : { id: head.id, request: head.request })
    }
    const windowHead = advance(this.windowQueue)
    const sameTabs = tabs.size === snapshot.tabs.size && [...tabs].every(([tabId, item]) => snapshot.tabs.get(tabId) === item)
    if (sameTabs && windowHead?.id === snapshot.pending?.id) return
    this.publish({
      tabs: sameTabs ? snapshot.tabs : tabs.size ? tabs : noTabs,
      ...windowHead ? { pending: snapshot.pending?.id === windowHead.id ? snapshot.pending : { id: windowHead.id, request: windowHead.request } } : {}
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const items = [...this.windowQueue.splice(0), ...[...this.tabQueues.values()].flatMap(queue => queue.splice(0))]
    this.tabQueues.clear()
    this.drafts.clear()
    this.focused.clear()
    this.focusRequests.clear()
    this.presenters.clear()
    this.publish({ tabs: noTabs })
    for (const item of items) item.resolve(this.declined)
    this.clearListeners()
  }
}
