import { createElement, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { focusQueryPrompt, isElement, promptLayerOf, promptOnScreen, returnFocusTo } from './core/focus'
import { useOptionalWorkbench } from './core/WorkbenchContext'
import { mainDocument } from './core/windows'
import { overflowWidgetsWithin } from './editor/overflow-widgets'

/** The live region a window's query prompts speak into: one per window, drawn as its first query is (`QuerySplit`) and
 *  kept, so words are said into a region already there. One drawn with its words in it (a tab coming into view with its
 *  prompt) is not read. */
export function promptStatusOf(doc: Document): HTMLElement {
  let region = doc.body.querySelector<HTMLElement>(':scope > [data-query-prompt-status]')
  if (!region) {
    region = doc.createElement('div')
    region.className = 'visually-hidden'
    region.setAttribute('role', 'status')
    region.setAttribute('aria-live', 'polite')
    // Each query's words are read as they are added, not with every other query's still there (a status is atomic).
    region.setAttribute('aria-atomic', 'false')
    region.setAttribute('data-query-prompt-status', '')
    doc.body.append(region)
  }
  return region
}

/** Whether focus is with this query (its editor group: the editor, its output, or a popover its output opened, such as a
 *  column's filter, or its editor's widgets or Peek card; of the group's tabs only its own, `onTab`) in a window the user
 *  is in. */
function focusIsWith(host: HTMLElement | null, tabId: string, userIn: boolean, onTab: boolean, peekAnchor?: Element): boolean {
  const doc = host?.ownerDocument
  if (!host || !doc || !userIn) return false
  const active = doc.activeElement
  return !isElement(active) || active === doc.body || focusedInQuery(host, tabId, onTab, peekAnchor)
}

/** Whether `active` is in what this query's editor drew at its window's body (a hover, the rename box, a Peek card
 *  opened from it): set aside or closed as the prompt shows, so focus there is the editor's. */
function inEditorOverlay(host: HTMLElement, active: Element, peekAnchor?: Element): boolean {
  if (overflowWidgetsWithin(host).some(node => node.contains(active))) return true
  return !!active.closest('[data-peek-card]') && !!peekAnchor && host.contains(peekAnchor)
}

/** Whether its window's focused element is this query's (as `focusIsWith`), whether or not the user is in that window. Not
 *  its group's tab strip: arrowing through the tabs onto a waiting query stays in the strip (Ctrl+Tab, Go to Query and
 *  Show focus the query itself). Its own tab counts with `onTab`: the run asked about started while the query was in view,
 *  for example when the user reached its tab with the keyboard and clicked Execute. */
function focusedInQuery(host: HTMLElement, tabId: string, onTab: boolean, peekAnchor?: Element): boolean {
  const active = host.ownerDocument.activeElement
  if (!isElement(active) || active === host.ownerDocument.body) return false
  if (active.closest('.dv-tabs-and-actions-container, .dv-tab')) return onTab && !!active.closest('.dv-tab')?.querySelector(`[data-tab-id="${CSS.escape(tabId)}"]`)
  if (inEditorOverlay(host, active, peekAnchor)) return true
  if (active.closest('[data-output-owner]')?.getAttribute('data-output-owner') === tabId) return true
  return !!(host.closest('.dv-groupview') ?? host.closest('.query-document') ?? host).contains(active)
}

/**
 * Sets aside the popovers this query's output opened outside its editor area (a column's filter, Compare), and those in
 * the top layer inside it (Output progress) and its editor's widgets, which would otherwise draw over its prompt: hidden
 * and inert while it asks, then back as they were (a column's value list asked about is still there to use). Returns the
 * restore.
 */
function setAsideOverlays(host: HTMLElement, tabId: string, more: readonly HTMLElement[] = []): () => void {
  const outside = [...host.ownerDocument.querySelectorAll<HTMLElement>('[data-output-owner]')]
    .filter(element => element.getAttribute('data-output-owner') === tabId && !host.contains(element))
  // A popover inside it (Output progress) draws in the top layer, above the prompt whatever its stacking; its editor's
  // widgets (a hover opened from the keyboard) draw at the body of its window.
  const inside = [...host.querySelectorAll<HTMLElement>('.query-split [popover]'), ...overflowWidgetsWithin(host)]
  const aside = [...outside, ...inside, ...more].filter(element => !element.hasAttribute('data-prompt-aside'))
  for (const element of aside) {
    element.setAttribute('data-prompt-aside', element.inert ? 'inert' : '')
    element.inert = true
  }
  return () => {
    for (const element of aside) {
      if (element.getAttribute('data-prompt-aside') !== 'inert') element.inert = false
      element.removeAttribute('data-prompt-aside')
    }
  }
}

/** `target`, or what stands in for a control that is unavailable while its query asks, and so cannot take the focus as the
 *  prompt closes: its popover, or its output's shown tab. Null when neither is there (the editor then takes it). */
function focusableAgain(target: HTMLElement): HTMLElement | null {
  if (!target.matches(':disabled')) return target
  const owner = target.closest<HTMLElement>('[data-output-owner]')
  // The output itself takes the focus too, but shows no ring: its tab goes first. A popover has none.
  return owner?.querySelector<HTMLElement>('[data-output-tab][aria-selected="true"]') ?? (owner?.hasAttribute('tabindex') ? owner : null)
}

/** What a query's prompt queue keeps for its open prompts (`TabPromptQueue`, `CostPromptService`): whether focus was in
 *  one (so the query, drawn again in another window, takes it back), whether the query was focused before it was drawn,
 *  and where it is drawn (for the notice one out of sight gets). */
export interface QueryPromptFocusMemory {
  noteFocus?(id: number, inPrompt: boolean): void
  hadFocus?(id: number): boolean
  takeFocusRequest?(id: number): boolean
  present?(tabId: string, onScreen: () => boolean): () => void
  shownFor?(tabId: string): unknown
}

export interface QueryPromptFocusOptions {
  readonly tabId: string
  /** The query's `.query-split-host`, whose `.query-split` the caller makes inert while a prompt shows. */
  readonly host: RefObject<HTMLElement | null>
  /** Its editor group, whose editor it is drawn with. */
  readonly place?: string
  /** The id of the prompt shown for this query, if any. */
  readonly shownId: number | undefined
  /** What a screen reader hears when the prompt opens while focus is elsewhere. */
  readonly announce: () => string
  readonly memory: QueryPromptFocusMemory | undefined
  /** The key of the notice an out-of-sight prompt raises (`watchPromptNotices`), dismissed once focus finds the prompt. */
  readonly noticeKey: string
}

/**
 * Focus, announcement and overlays for a query's own prompt (its cost, safety or Run Mode prompt), drawn over its editor
 * and output in whichever window holds it (docs/popout-windows.md, Query output travels with its tab). It is not a modal:
 * it takes focus when focus is with this query (its own tab too, for a run started from there), or nowhere in the window the user is in (or was in this prompt before the
 * query moved to another window); otherwise it waits on screen, is announced, and takes focus when the user comes back to
 * the query (`SqlEditorHost.focusText`). One that opens out of sight is told in the window the user is in
 * (`watchPromptNotices`). Focus goes back to where it was in the query when the prompt closes, only if it was in the
 * prompt. Returns what the caller draws: the words for its window's status region.
 */
export function useQueryPromptFocus({ tabId, host, place, shownId, announce, memory, noticeKey }: QueryPromptFocusOptions): ReactNode {
  const workbench = useOptionalWorkbench()
  const documents = workbench?.documents, notifications = workbench?.notifications
  const workbenchPeek = useRef(workbench?.peek)
  workbenchPeek.current = workbench?.peek
  const page = useRef(workbench?.live?.page)
  page.current = workbench?.live?.page
  // Whether the user is in `doc`'s window. The main window's page reports itself visible and focused while it is
  // minimized with query windows open: LiveService's page knows (`onMainWindowHidden`).
  const userInWindow = (doc: Document) => doc.hasFocus() && !(doc === mainDocument() && !!page.current?.hidden())
  const returnFocus = useRef<HTMLElement | null>(null)
  // The prompt whose focus is decided, and whether it takes focus.
  const decided = useRef<number | undefined>(undefined)
  // The run and the prompt already there as this query came into view.
  const arrived = useRef<{ readonly tabId: string; readonly run?: string; readonly prompt?: number }>(undefined)
  const running = () => workbench?.queries?.getSnapshot()[tabId]?.running?.queryId
  if (arrived.current?.tabId !== tabId) arrived.current = { tabId, run: running(), prompt: shownId }
  const takes = useRef(false)
  // Taking focus in a window the user is not in: it moves there for when they come back, without raising the window.
  const quiet = useRef(false)
  // Whether focus is in this prompt: closing gives focus back only then, never when another query's prompt closes.
  const focusIn = useRef(false)
  const [spoken, setSpoken] = useState<{ readonly id: number; readonly text: string }>()
  // Said after a commit, into the status region already there: a region drawn with its words in it (the tab coming into
  // view) is not read.
  const toSay = useRef<{ readonly id: number; readonly text: string }>(undefined)
  const [status, setStatus] = useState<HTMLElement>()
  if (shownId === undefined) decided.current = undefined
  const decide = () => {
    if (shownId === undefined || decided.current === shownId) return
    const element = host.current
    if (!element) return
    const first = decided.current === undefined
    decided.current = shownId
    const doc = element.ownerDocument, active = doc.activeElement, userIn = userInWindow(doc)
    const inPrompt = isElement(active) && !!promptLayerOf(element)?.contains(active)
    const requested = !!memory?.takeFocusRequest?.(shownId)
    const peekAnchor = workbenchPeek.current?.getSnapshot().open?.anchor?.element
    // The first prompt: focus is with this query, or was in this prompt before the query moved to another window, or the
    // query was focused before its prompt was drawn (Show, Ctrl+Tab to its tab: its window may not have the keyboard yet).
    // The next one in this query's queue: focus is still in the prompt, or nowhere.
    // In a window the user is not in (another application, or another of Varia's windows), focus that was with this query
    // would otherwise go nowhere as its editor turns inert: it waits in the prompt for when the user comes back.
    const onTab = shownId !== arrived.current?.prompt && (arrived.current?.run === undefined || running() !== arrived.current.run)
    const away = !userIn && (focusedInQuery(element, tabId, onTab, peekAnchor) || inPrompt)
    const withQuery = away || requested || focusIsWith(element, tabId, userIn, onTab, peekAnchor)
    takes.current = first
      ? withQuery || (!!memory?.hadFocus?.(shownId) && userIn)
      : away || userIn && (inPrompt || !isElement(active) || active === doc.body)
    quiet.current = away && !requested
    // Back to where focus was in this query, once answered; not to other work in a window it moved to (taken back there
    // for focus it had in the old one: its editor then), nor to a widget or card set aside or closed as it shows.
    if (first) returnFocus.current = takes.current && withQuery && isElement(active) && active !== doc.body && !inPrompt && !inEditorOverlay(element, active, peekAnchor) ? active : null
    // Each prompt that opens without focus is announced, a queued one too (keyed by its id, so the same words speak again),
    // as is the next of its queue that takes the place of one focus is in: focus stays in the prompt, which says nothing new.
    // Not one hidden where it is drawn (its workspace behind SSIS Studio, a modal over it): its out-of-sight toast tells it.
    if ((!takes.current || quiet.current || !first && inPrompt) && !element.closest('[inert], [aria-hidden="true"], [hidden]')) toSay.current = { id: shownId, text: announce() }
  }
  // Read while rendering, before the inert editor gives focus up. A query drawn again (in another window) decides once
  // its host is there: the caller's ref is set only after this component's layout effects, so in a passive effect.
  decide()
  useEffect(() => {
    if (host.current && status?.ownerDocument !== host.current.ownerDocument) setStatus(promptStatusOf(host.current.ownerDocument))
    decide()
    if (!toSay.current) return
    setSpoken(toSay.current)
    toSay.current = undefined
  })
  // Whether a prompt drawn here is seen now, for the notice a prompt out of sight gets in the window the user is in.
  useLayoutEffect(() => memory?.present?.(tabId, () => promptOnScreen(host.current) && userInWindow(host.current!.ownerDocument)), [memory, tabId, host])
  // Remember whether focus is in the prompt, so a query moved to another window while it asks keeps it there.
  useEffect(() => {
    const element = host.current
    if (shownId === undefined || !element) return
    const doc = element.ownerDocument, view = doc.defaultView
    // The user found it: a notice that it was waiting out of sight has done its work. Not for focus it took quietly in a
    // window the user is not in (the notice is how they hear of it); once they come to that window, it has: its focus, or
    // for the main window its page showing again (which may follow the focus).
    const found = () => {
      if (promptOnScreen(element) && userInWindow(doc) && promptLayerOf(element)?.contains(doc.activeElement)) notifications?.dismissByKey?.(noticeKey, { silent: true })
    }
    const into = (event: FocusEvent) => {
      if (!promptLayerOf(element)?.contains(event.target as Node)) return
      focusIn.current = true
      memory?.noteFocus?.(shownId, true)
      found()
    }
    let live = true
    const forget = () => {
      focusIn.current = false
      memory?.noteFocus?.(shownId, false)
    }
    const out = (event: FocusEvent) => {
      const next = event.relatedTarget as Node | null
      if (!promptLayerOf(element)?.contains(event.target as Node) || promptLayerOf(element)?.contains(next)) return
      if (next) return forget()
      // Nowhere: the window losing focus keeps it (the user comes back to it); focus dropping to the body within the window
      // (a press on something that takes none) means the user moved on.
      queueMicrotask(() => {
        if (live && doc.hasFocus() && !promptLayerOf(element)?.contains(doc.activeElement)) forget()
      })
    }
    element.addEventListener('focusin', into)
    element.addEventListener('focusout', out)
    view?.addEventListener('focus', found)
    const stopPage = doc === mainDocument() ? page.current?.subscribe(found) : undefined
    return () => {
      live = false
      view?.removeEventListener('focus', found)
      stopPage?.()
      element.removeEventListener('focusin', into)
      element.removeEventListener('focusout', out)
      // Drawn no more while it asks, with focus in it (its tab hidden, or the query moving to another window): the memory
      // is for the query drawn again elsewhere, so focus going anywhere in this window first means the user moved on.
      if (memory?.hadFocus?.(shownId)) doc.addEventListener('focusin', () => { memory.noteFocus?.(shownId, false) }, { capture: true, once: true })
    }
  }, [shownId, host, memory, notifications, noticeKey])
  useEffect(() => {
    if (shownId === undefined || !takes.current) return
    // Noted as focus arrives (`into`): a dialog closing over the query may hold it back for a moment. The next prompt in
    // the queue finds focus already in it (the same control), where no focus event says so.
    focusQueryPrompt(host.current, { raise: !quiet.current })
    const doc = host.current?.ownerDocument
    if (doc && promptLayerOf(host.current)?.contains(doc.activeElement)) {
      focusIn.current = true
      memory?.noteFocus?.(shownId, true)
    }
  }, [shownId, host, memory])
  const open = shownId !== undefined
  // Declared before the focus return below, so a popover set aside is back before focus goes back to it.
  useEffect(() => {
    const element = host.current
    if (!open || !element) return
    // A Peek card opened from its editor (Alt+F12) would draw over the prompt and act on a query that waits: it closes,
    // unless it asks its own cost question (Load definition) on screen: it is set aside, its question left to its answer.
    const peek = workbenchPeek.current
    const card = !!peek && element.contains(peek.getSnapshot().open?.anchor?.element ?? null)
    const keep = card && !!peek.asking
    if (card && !keep) peek.close()
    return setAsideOverlays(element, tabId, keep ? [...element.ownerDocument.querySelectorAll<HTMLElement>('[data-peek-card]')] : [])
    // `place`: its editor group. Moved to another group, the query is drawn with that group's editor: its widgets are set
    // aside, and the old group's editor (now another tab's) gets its own back.
  }, [open, host, tabId, place])
  useEffect(() => {
    if (!open) return
    const element = host.current
    return () => {
      // Still asking: its query is hidden or moving to another window (this goes with it), or React is replaying effects
      // (development), after which the same prompt carries on with what it knew.
      if (memory?.shownFor?.(tabId)) return
      setSpoken(undefined)
      const target = returnFocus.current, wasIn = focusIn.current
      returnFocus.current = null
      focusIn.current = false
      // Back to where the user was, only when focus was in this prompt as it closed (it was answered, not left for other
      // work). In a window the user is not in (it closed unanswered), there for their return, without bringing it forward.
      const doc = element?.ownerDocument
      if (!wasIn || !element?.isConnected || !doc) return
      const active = doc.activeElement
      if (isElement(active) && active !== doc.body) return
      const raise = userInWindow(doc)
      const back = target?.isConnected && target.ownerDocument === doc ? focusableAgain(target) : null
      if (back) returnFocusTo(back, undefined, { raise })
      else documents?.editorOf?.(tabId)?.focus()
    }
  }, [open, host, documents, tabId, memory])
  return spoken && status ? createPortal(createElement('span', { key: spoken.id, 'data-query-prompt-tab': tabId }, spoken.text), status) : null
}
