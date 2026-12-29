import type { editor as MonacoEditor } from 'monaco-editor'
import type { ResultColumn } from '../../../shared/contracts'
import { onUnexpectedError } from '../core/errors'
import { gridLimits as g } from '../grid/constants'
import { PreviewPool } from './PreviewPool'
import type { PreviewLanguage } from './cell-preview'
import type { FormatRefusal } from './doc-format'
import type { CellValue, ResultHandle } from './ResultClient'
import type { EntryKey } from './ResultsService'
import type { CellCapLimits } from './status'

export interface TargetCell { readonly entry: EntryKey; readonly row: number; readonly column: number }
/** What formatting a value as `lang` gave: its text, or why there is none (`failed`: the value could not be read for it). */
export interface PrettyCache { readonly lang: 'json' | 'xml'; readonly text: string; readonly formatted: boolean; readonly refused?: FormatRefusal; readonly failed?: boolean }
export interface PinnedSnapshot {
  readonly base: ResultHandle
  readonly revision: number
  readonly cell: TargetCell
  readonly column: ResultColumn
  readonly raw: CellValue
  readonly pretty?: PrettyCache
  readonly cellCaps?: CellCapLimits
}

export interface PreviewOptions {
  readonly explicit?: { readonly cell: TargetCell; readonly baseSig: string; readonly source: string }
  readonly language?: { readonly row: number; readonly column: number; readonly source: string; readonly choice: PreviewLanguage }
  readonly formatMode?: 'pretty' | 'raw'
  readonly wordWrap?: boolean
  readonly showWhitespace?: boolean
}
interface Saved extends PreviewOptions { readonly base: ResultHandle; readonly revision: number }
interface State {
  readonly options: ReadonlyMap<EntryKey, Saved>
  readonly pinned?: PinnedSnapshot
  readonly notice?: 'released' | 'refused'
}
export interface PreviewViewState {
  readonly viewState: MonacoEditor.ICodeEditorViewState | null
  readonly scrollTop: number
  readonly scrollLeft: number
}
interface SavedView {
  readonly queryId: string
  readonly entry: EntryKey
  readonly key: string
  readonly state: PreviewViewState
}
interface Session {
  readonly queryId: string
  state: State
  unsubscribe?: () => void
  lastSeen: number
}

const empty: State = { options: new Map() }
const units = (pin?: PinnedSnapshot) => pin ? pin.raw.text.length + (pin.pretty?.text.length ?? 0) : 0
const held = (base: ResultHandle, revision: number) => {
  const snapshot = base.getSnapshot()
  return snapshot.state !== 'lost' && snapshot.state !== 'released' && (snapshot.revision ?? 0) === revision
}

/** Shared across the workbench and its popouts. Only pins can keep cell text while a drawer is absent. */
export class CellPreviews {
  readonly pool = new PreviewPool()
  private readonly sessions = new Map<string, Session>()
  private readonly views = new Map<string, SavedView>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly visible = new Map<string, Map<symbol, string>>()
  private sequence = 0
  private used = 0

  constructor(private readonly current?: (tabId: string, queryId: string, entry: EntryKey) => ResultHandle | undefined,
    private readonly limit: number = g.uiCacheUnits) {}

  subscribe(tabId: string, listener: () => void): () => void {
    const set = this.listeners.get(tabId) ?? new Set()
    this.listeners.set(tabId, set)
    set.add(listener)
    return () => {
      set.delete(listener)
      if (!set.size) this.listeners.delete(tabId)
    }
  }

  /** The drawn view is a separate snapshot. Waking its listeners need not change any saved choices. */
  drawnChanged(tabId: string): void { this.notify(tabId) }

  get(tabId: string, queryId: string): State {
    const session = this.sessions.get(tabId)
    return session?.queryId === queryId ? session.state : empty
  }

  // A transfer may mount the new panel before the previous one has finished unmounting.
  show(tabId: string, queryId: string): () => void {
    const owners = this.visible.get(tabId) ?? new Map<symbol, string>()
    this.visible.set(tabId, owners)
    const owner = Symbol()
    owners.set(owner, queryId)
    return () => {
      if (!owners.delete(owner)) return
      if (!owners.size) this.visible.delete(tabId)
      const session = this.sessions.get(tabId)
      if (session?.queryId === queryId) session.lastSeen = ++this.sequence
    }
  }

  private acquire(tabId: string, queryId: string, entry: EntryKey, base: ResultHandle, revision: number): Session | undefined {
    if ((this.current && this.current(tabId, queryId, entry) !== base) || !held(base, revision)) return
    const existing = this.sessions.get(tabId)
    if (existing?.queryId === queryId) return existing
    if (existing) this.drop(existing)
    const session = { queryId, state: empty, lastSeen: ++this.sequence }
    this.sessions.set(tabId, session)
    return session
  }

  change(tabId: string, queryId: string, entry: EntryKey, base: ResultHandle, revision: number, change: PreviewOptions): void {
    const session = this.acquire(tabId, queryId, entry, base, revision)
    if (!session) return
    const options = new Map(session.state.options)
    const saved = options.get(entry)
    const previous = saved?.base === base && saved.revision === revision ? saved : { base, revision }
    options.set(entry, { ...previous, ...change })
    if (change.explicit) this.drop(session)
    session.state = { ...session.state, options, ...change.explicit ? { notice: undefined } : {} }
    this.notify(tabId)
  }

  pin(tabId: string, queryId: string, pin: PinnedSnapshot): void {
    const session = this.acquire(tabId, queryId, pin.cell.entry, pin.base, pin.revision)
    if (!session) return
    let needed = this.used - units(session.state.pinned) + units(pin) - this.limit
    const victims: [string, Session][] = []
    if (needed > 0) {
      const hidden = [...this.sessions].filter(([id, other]) => other !== session && units(other.state.pinned) > 0 &&
        ![...this.visible.get(id)?.values() ?? []].includes(other.queryId))
      hidden.sort((a, b) => a[1].lastSeen - b[1].lastSeen)
      for (const candidate of hidden) {
        victims.push(candidate)
        needed -= units(candidate[1].state.pinned)
        if (needed <= 0) break
      }
      if (needed > 0) {
        session.state = { ...session.state, notice: 'refused' }
        this.notify(tabId)
        return
      }
    }
    // Commit all changes before publishing. A failed request must leave every existing pin intact.
    for (const [, other] of victims) {
      this.drop(other)
      other.state = { ...other.state, notice: 'released' }
    }
    this.drop(session)
    this.used += units(pin)
    const options = new Map(session.state.options)
    // Follow selection must work even if the user moved to a different grid while pinned.
    for (const [key, saved] of options) if (saved.explicit) options.set(key, { ...saved, explicit: undefined })
    session.state = { options, pinned: pin }
    session.lastSeen = ++this.sequence
    session.unsubscribe = pin.base.subscribe(() => {
      if (session.state.pinned === pin && !held(pin.base, pin.revision)) this.release(tabId, pin.cell.entry, pin.base)
    })
    for (const [id] of victims) this.notify(id)
    this.notify(tabId)
  }

  // Check the pin in the store so a hidden React tree never subscribes to the snapshot's strings.
  // During a window transfer the outgoing drawer can still have the previous result's entry.
  validatePin(tabId: string, queryId: string, lookup: (entry: EntryKey) => ResultHandle | undefined): void {
    const pin = this.get(tabId, queryId).pinned
    if (!pin) return
    const base = this.current ? this.current(tabId, queryId, pin.cell.entry) : lookup(pin.cell.entry)
    if (base !== pin.base || !held(pin.base, pin.revision)) this.unpin(tabId, pin)
  }

  unpin(tabId: string, pin: PinnedSnapshot): void {
    const session = this.sessions.get(tabId)
    if (session?.state.pinned !== pin) return
    this.drop(session)
    this.notify(tabId)
  }

  takeNotice(tabId: string, queryId: string): State['notice'] {
    const session = this.sessions.get(tabId)
    if (session?.queryId !== queryId || !session.state.notice) return
    const notice = session.state.notice
    session.state = { ...session.state, notice: undefined }
    this.notify(tabId)
    return notice
  }

  release(tabId: string, entry: EntryKey, base: ResultHandle): void {
    if (this.views.get(tabId)?.entry === entry) this.views.delete(tabId)
    const session = this.sessions.get(tabId)
    if (!session) return
    const { pinned, options } = session.state
    const removePin = pinned?.base === base && pinned.cell.entry === entry
    const removeOptions = options.get(entry)?.base === base
    if (!removePin && !removeOptions) return
    if (removePin) this.drop(session)
    if (removeOptions) {
      const next = new Map(options)
      next.delete(entry)
      session.state = { ...session.state, options: next }
    }
    this.notify(tabId)
  }

  /** Keeps the preview editor's scroll and view state across hide/show and tab switches without retaining cell text.
   *  An editor also goes away after its tab closed or its result was released: nothing comes back to that position. */
  saveViewState(tabId: string, queryId: string, entry: EntryKey, key: string, state: PreviewViewState): void {
    if (this.current && !this.current(tabId, queryId, entry)) return
    this.views.set(tabId, { queryId, entry, key, state })
  }

  getViewState(tabId: string, queryId: string, key: string): PreviewViewState | undefined {
    const saved = this.views.get(tabId)
    return saved && saved.queryId === queryId && saved.key === key ? saved.state : undefined
  }

  clearViewState(tabId: string): void {
    this.views.delete(tabId)
  }

  clear(tabId: string): void {
    this.views.delete(tabId)
    const session = this.sessions.get(tabId)
    if (!session) return
    this.drop(session)
    this.sessions.delete(tabId)
    this.notify(tabId)
  }

  reset(): void {
    this.views.clear()
    for (const tabId of [...this.sessions.keys()]) this.clear(tabId)
  }

  private drop(session: Session): void {
    if (!session.state.pinned) return
    this.used -= units(session.state.pinned)
    session.state = { options: session.state.options }
    session.unsubscribe?.()
    session.unsubscribe = undefined
  }

  private notify(tabId: string): void {
    for (const listener of [...this.listeners.get(tabId) ?? []]) {
      try { listener() } catch (error) { onUnexpectedError(error) }
    }
  }
}
