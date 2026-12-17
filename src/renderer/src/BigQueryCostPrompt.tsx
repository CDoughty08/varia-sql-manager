import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { gibibytes } from '../../shared/bigquery/dry-run'
import { focusQueryCostPrompt, focusToReturn, isElement, promptLayerOf, promptOnScreen, returnFocusTo } from './core/focus'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import SubDialog from './dialogs/SubDialog'
import EnvironmentTag from './EnvironmentTag'
import type { CostOptOutScope, CostPromptRequest } from './services/bigquery-cost'
import { costPromptNoticeKey } from './services/cost-prompt-notices'
import { overflowWidgetsWithin } from './editor/overflow-widgets'
import { costPromptText, multiCostPromptText, promptTurnLockFor, type CostOptOutScopes, type CostPromptSnapshot, type MultiProjectCostPromptRequest, type QueuedCostPrompt } from './services/bigquery-cost-prompt'

const noopSubscribe = () => () => {}
const noopSnapshot = () => undefined

type ActiveCostPrompt =
  | { readonly kind: 'single'; readonly id: number; readonly request: CostPromptRequest }
  | { readonly kind: 'multi'; readonly id: number; readonly request: MultiProjectCostPromptRequest }

/** Don't ask again: a checkbox, and for a query tab's threshold prompt a scope dropdown (in this tab, or the connection's)
 *  that waits for the box, with a note saying how long the chosen scope lasts. */
function OptOut({ label, scopes, checked, scope, onChecked, onScope }: {
  readonly label: string; readonly scopes: CostOptOutScopes | undefined; readonly checked: boolean; readonly scope: CostOptOutScope
  readonly onChecked: (checked: boolean) => void; readonly onScope: (scope: CostOptOutScope) => void
}) {
  const noteId = useId()
  const described = scopes ? { 'aria-describedby': noteId } : {}
  const box = <label className="checkbox-label"><input type="checkbox" checked={checked} onChange={event => onChecked(event.target.checked)} {...described} /> <span>{label}</span></label>
  if (!scopes) return box
  return <>
    <div className="bigquery-cost-opt-out">
      {box}
      <select aria-label="Where Don't ask again applies" aria-describedby={noteId} disabled={!checked} value={scope} onChange={event => onScope(event.target.value === 'connection' ? 'connection' : 'tab')}>
        <option value="tab">{scopes.tab}</option>
        <option value="connection">{scopes.connection}</option>
      </select>
    </div>
    <p id={noteId} className="field-note bigquery-cost-opt-out-note">{scopes.notes[scope]}</p>
  </>
}

function focusCandidate(): HTMLElement | null {
  const candidate = focusToReturn()
  return candidate && candidate !== candidate.ownerDocument.body && !candidate.closest('[aria-modal="true"]') ? candidate : null
}

const noPrompts = { subscribe: noopSubscribe, getSnapshot: noopSnapshot }

/** The cost prompt shown for this query tab, if any (`QueryCostPrompt` draws it; the tab and its editor wait behind it). */
export function useTabCostPrompt(tabId: string): QueuedCostPrompt | undefined {
  const { costPrompts } = useWorkbench()
  return useServiceSelector<CostPromptSnapshot | undefined, QueuedCostPrompt | undefined>(costPrompts ?? noPrompts, snapshot => snapshot?.tabs?.get(tabId))
}

const activeOf = (item: QueuedCostPrompt): ActiveCostPrompt => item.kind === 'single'
  ? { kind: 'single', id: item.id, request: item.request }
  : { kind: 'multi', id: item.id, request: item.request }

/**
 * The cost prompt for BigQuery work that belongs to no query tab (docs/bigquery.md, Cost): Script As, a definition, the
 * index's billed build. It shows over the main window, as a modal. A query tab's prompt is `QueryCostPrompt`, over its
 * own editor. Supports both single-project prompts and aggregated multi-project Cross-Engine prompts so multiple projects
 * never stack N sequential modals. Opens with focus on Cancel and is announced as an alert dialog; Cost settings… opens
 * Tools › Options there.
 */
export default function BigQueryCostPrompt() {
  const { costPrompts } = useWorkbench()
  const { pending, pendingMulti } = useServiceSnapshot(costPrompts)
  const turnLock = promptTurnLockFor(costPrompts)
  const turnOwner = useServiceSnapshot(turnLock)
  const active: ActiveCostPrompt | undefined = pending
    ? { kind: 'single', id: pending.id, request: pending.request }
    : pendingMulti
      ? { kind: 'multi', id: pendingMulti.id, request: pendingMulti.request }
      : undefined
  const hasPending = !!active
  const returnFocus = useRef<HTMLElement | null>(null)
  const wasOpen = useRef(false)
  const needsRevalidate = !wasOpen.current && hasPending && turnOwner === 'cost' && !costPrompts.headStillValid()
  const isOpen = hasPending && turnOwner === 'cost' && !needsRevalidate
  if (isOpen && !wasOpen.current) {
    // Ignore elements inside a closing modal (e.g. MultiExecuteDialog unmounting in the same render);
    // ActivePrompt re-captures focus via onBeforeInitialFocus once the closing modal's cleanup restores it.
    returnFocus.current = focusCandidate()
  }
  wasOpen.current = isOpen

  useLayoutEffect(() => {
    if (needsRevalidate) costPrompts.revalidate()
  }, [costPrompts, needsRevalidate, active?.id])

  useEffect(() => {
    if (!isOpen) return
    return () => {
      const target = returnFocus.current
      returnFocus.current = null
      returnFocusTo(target)
    }
  }, [isOpen])

  // Declared after returnFocus cleanup so focus returns to the underlying surface before handing the turn to a waiting peer.
  useEffect(() => {
    if (hasPending) {
      turnLock.claim('cost')
      return () => { turnLock.release('cost') }
    }
    turnLock.release('cost')
    return undefined
  }, [turnLock, hasPending])

  if (!isOpen || !active) return null
  return (
    <ActivePrompt
      active={active}
      onBeforeInitialFocus={() => {
        if (!returnFocus.current?.isConnected) {
          const candidate = focusCandidate()
          if (candidate) returnFocus.current = candidate
        }
      }}
    />
  )
}

/** The live region a window's query prompts speak into: one per window, drawn as its first query is (`QuerySplit`) and
 *  kept, so words are said into a region already there. One drawn with its words in it (a tab coming into view with its
 *  prompt) is not read. */
export function promptStatusOf(doc: Document): HTMLElement {
  let region = doc.body.querySelector<HTMLElement>(':scope > [data-cost-prompt-status]')
  if (!region) {
    region = doc.createElement('div')
    region.className = 'visually-hidden'
    region.setAttribute('role', 'status')
    region.setAttribute('aria-live', 'polite')
    // Each query's words are read as they are added, not with every other query's still there (a status is atomic).
    region.setAttribute('aria-atomic', 'false')
    region.setAttribute('data-cost-prompt-status', '')
    doc.body.append(region)
  }
  return region
}

/** Whether focus is with this query (its editor group: the editor, its output, or a popover its output opened, such as a
 *  column's filter, or its editor's widgets or Peek card; not the group's tabs) in a window the user is in. */
function focusIsWith(host: HTMLElement | null, tabId: string, peekAnchor?: Element): boolean {
  const doc = host?.ownerDocument
  if (!host || !doc || !doc.hasFocus()) return false
  const active = doc.activeElement
  return !isElement(active) || active === doc.body || focusedInQuery(host, tabId, peekAnchor)
}

/** Whether `active` is in what this query's editor drew at its window's body (a hover, the rename box, a Peek card
 *  opened from it): set aside or closed as the prompt shows, so focus there is the editor's. */
function inEditorOverlay(host: HTMLElement, active: Element, peekAnchor?: Element): boolean {
  if (overflowWidgetsWithin(host).some(node => node.contains(active))) return true
  return !!active.closest('[data-peek-card]') && !!peekAnchor && host.contains(peekAnchor)
}

/** Whether its window's focused element is this query's (as `focusIsWith`), whether or not the user is in that window. Not
 *  its group's tab strip: arrowing through the tabs onto a waiting query stays in the strip (Ctrl+Tab, Go to Query and
 *  Show focus the query itself). */
function focusedInQuery(host: HTMLElement, tabId: string, peekAnchor?: Element): boolean {
  const active = host.ownerDocument.activeElement
  if (!isElement(active) || active === host.ownerDocument.body) return false
  if (active.closest('.dv-tabs-and-actions-container, .dv-tab')) return false
  if (inEditorOverlay(host, active, peekAnchor)) return true
  if (active.closest('[data-output-owner]')?.getAttribute('data-output-owner') === tabId) return true
  return !!(host.closest('.dv-groupview') ?? host.closest('.query-document') ?? host).contains(active)
}

/**
 * Sets aside the popovers this query's output opened outside its editor area (a column's filter, Compare), and those in
 * the top layer inside it (Output progress) and its editor's widgets, which would otherwise draw over its prompt: hidden and inert while it asks, then back as they were (a column's value list asked
 * about is still there to use). Returns the restore.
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

/**
 * A query tab's cost prompt (docs/bigquery.md, Cost), drawn over that query's editor and output in whichever window holds
 * it (main, or an OS query window), so it always shows with its query and each query asks on its own. It is not a modal:
 * the rest of the window, other queries and other windows stay usable, and the Query Bar's Cancel stops the run. It takes
 * focus when focus is with this query, or nowhere in the window the user is in (or was in this prompt before the query
 * moved to another window); otherwise it waits on screen, is announced, and takes focus when the user comes back to the
 * query (`SqlEditorHost.focusText`). One that opens out of sight is told in the window the user is in
 * (`watchCostPromptNotices`). `host` is the query's `.query-split-host`, whose `.query-split` the caller makes inert
 * while a prompt shows.
 */
export function QueryCostPrompt({ tabId, name, host, place }: { readonly tabId: string; readonly name: string; readonly host: RefObject<HTMLElement | null>; readonly place?: string }) {
  const { documents, costPrompts, notifications, peek } = useWorkbench()
  const workbenchPeek = useRef(peek)
  workbenchPeek.current = peek
  const shown = useTabCostPrompt(tabId)
  const returnFocus = useRef<HTMLElement | null>(null)
  // The prompt whose focus is decided, and whether it takes focus.
  const decided = useRef<number | undefined>(undefined)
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
  if (!shown) decided.current = undefined
  const decide = () => {
    if (!shown || decided.current === shown.id) return
    const element = host.current
    if (!element) return
    const first = decided.current === undefined
    decided.current = shown.id
    const doc = element.ownerDocument, active = doc.activeElement
    const inPrompt = isElement(active) && !!promptLayerOf(element)?.contains(active)
    const requested = !!costPrompts.takeFocusRequest?.(shown.id)
    const peekAnchor = workbenchPeek.current?.getSnapshot().open?.anchor?.element
    // The first prompt: focus is with this query, or was in this prompt before the query moved to another window, or the
    // query was focused before its prompt was drawn (Show, Ctrl+Tab to its tab: its window may not have the keyboard yet).
    // The next one in this query's queue: focus is still in the prompt, or nowhere.
    // In a window the user is not in (another application, or another of Varia's windows), focus that was with this query
    // would otherwise go nowhere as its editor turns inert: it waits on Cancel for when the user comes back.
    const away = !doc.hasFocus() && (focusedInQuery(element, tabId, peekAnchor) || inPrompt)
    const withQuery = away || requested || focusIsWith(element, tabId, peekAnchor)
    takes.current = first
      ? withQuery || (!!costPrompts.hadFocus?.(shown.id) && doc.hasFocus())
      : away || doc.hasFocus() && (inPrompt || !isElement(active) || active === doc.body)
    quiet.current = away && !requested
    // Back to where focus was in this query, once answered; not to other work in a window it moved to (taken back there
    // for focus it had in the old one: its editor then), nor to a widget or card set aside or closed as it shows.
    if (first) returnFocus.current = takes.current && withQuery && isElement(active) && active !== doc.body && !inPrompt && !inEditorOverlay(element, active, peekAnchor) ? active : null
    // Each prompt that opens without focus is announced, a queued one too (keyed by its id, so the same words speak again),
    // as is the next of its queue that takes the place of one focus is in: focus stays on its Cancel, which says nothing new.
    // Not one hidden where it is drawn (its workspace behind SSIS Studio, a modal over it): its out-of-sight toast tells it.
    if ((!takes.current || quiet.current || !first && inPrompt) && !element.closest('[inert], [aria-hidden="true"], [hidden]')) toSay.current = ({ id: shown.id, text: `${name}: ${shown.kind === 'single' ? costPromptText(shown.request).title : multiCostPromptText(shown.request).title} Waiting for cost confirmation.` })
  }
  // Read while rendering, before the inert editor gives focus up. A query drawn again (in another window) decides once
  // its host is there: the caller's ref is set only after this component's layout effects, so in a passive effect.
  decide()
  useEffect(() => {
    // The caller's ref is set only after this component's layout effects.
    if (host.current && status?.ownerDocument !== host.current.ownerDocument) setStatus(promptStatusOf(host.current.ownerDocument))
    decide()
    if (!toSay.current) return
    setSpoken(toSay.current)
    toSay.current = undefined
  })
  // Whether a prompt drawn here is seen now, for the notice a prompt out of sight gets in the window the user is in.
  useLayoutEffect(() => costPrompts.present?.(tabId, () => promptOnScreen(host.current)), [costPrompts, tabId, host])
  const shownId = shown?.id
  // Remember whether focus is in the prompt, so a query moved to another window while it asks keeps it there.
  useEffect(() => {
    const element = host.current
    if (shownId === undefined || !element) return
    const doc = element.ownerDocument, view = doc.defaultView
    // The user found it: a notice that it was waiting out of sight has done its work. Not for focus it took quietly in a
    // window the user is not in (the notice is how they hear of it); once they come to that window, it has.
    const found = () => {
      if (promptOnScreen(element) && promptLayerOf(element)?.contains(doc.activeElement)) notifications?.dismissByKey?.(costPromptNoticeKey(tabId), { silent: true })
    }
    const into = (event: FocusEvent) => {
      if (!promptLayerOf(element)?.contains(event.target as Node)) return
      focusIn.current = true
      costPrompts.noteFocus?.(shownId, true)
      found()
    }
    let live = true
    const forget = () => {
      focusIn.current = false
      costPrompts.noteFocus?.(shownId, false)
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
    return () => {
      live = false
      view?.removeEventListener('focus', found)
      element.removeEventListener('focusin', into)
      element.removeEventListener('focusout', out)
      // Drawn no more while it asks, with focus in it (its tab hidden, or the query moving to another window): the memory
      // is for the query drawn again elsewhere, so focus going anywhere in this window first means the user moved on.
      if (costPrompts.hadFocus?.(shownId)) doc.addEventListener('focusin', () => { costPrompts.noteFocus?.(shownId, false) }, { capture: true, once: true })
    }
  }, [shownId, host, tabId, costPrompts, notifications])
  useEffect(() => {
    if (shownId === undefined || !takes.current) return
    // Noted as focus arrives (`into`): a dialog closing over the query may hold it back for a moment. The next prompt in
    // the queue finds focus already on Cancel (the same button), where no focus event says so.
    focusQueryCostPrompt(host.current, { raise: !quiet.current })
    const doc = host.current?.ownerDocument
    if (doc && promptLayerOf(host.current)?.contains(doc.activeElement)) {
      focusIn.current = true
      costPrompts.noteFocus?.(shownId, true)
    }
  }, [shownId, host, costPrompts])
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
      if (costPrompts.shownFor?.(tabId)) return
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
      const raise = doc.hasFocus()
      if (target?.isConnected && target.ownerDocument === doc) returnFocusTo(target, undefined, { raise })
      else documents?.editorOf?.(tabId)?.focus()
    }
  }, [open, host, documents, tabId, costPrompts])
  return <>
    {spoken && status && createPortal(<span key={spoken.id} data-cost-prompt-tab={tabId}>{spoken.text}</span>, status)}
    {shown && <ActivePrompt active={activeOf(shown)} inline takeFocus={false} labelPrefix={name} onBeforeInitialFocus={() => {}} />}
  </>
}

/** Keeps one SubDialog mounted across back-to-back queued prompts so focus never drops to document.body between items.
 *  `inline`: a query tab's prompt, drawn over its editor (`QueryCostPrompt`). */
function ActivePrompt({ active, onBeforeInitialFocus, inline, takeFocus = true, labelPrefix }: { readonly active: ActiveCostPrompt; readonly onBeforeInitialFocus: () => void; readonly inline?: boolean; readonly takeFocus?: boolean; readonly labelPrefix?: string }) {
  const workbench = useWorkbench()
  const { costPrompts, commands, dialogWindows } = workbench
  const settingsSnap = useSyncExternalStore(
    workbench.settings?.subscribe ?? noopSubscribe,
    workbench.settings ? () => workbench.settings.getSnapshot() : noopSnapshot,
    workbench.settings ? () => workbench.settings.getSnapshot() : noopSnapshot
  )
  const connectionsSnap = useSyncExternalStore(
    workbench.connections?.subscribe ?? noopSubscribe,
    workbench.connections ? () => workbench.connections.getSnapshot() : noopSnapshot,
    workbench.connections ? () => workbench.connections.getSnapshot() : noopSnapshot
  )
  const costSnap = useSyncExternalStore(
    workbench.bigQueryCost?.subscribe ?? noopSubscribe,
    workbench.bigQueryCost ? () => workbench.bigQueryCost.getSnapshot() : noopSnapshot,
    workbench.bigQueryCost ? () => workbench.bigQueryCost.getSnapshot() : noopSnapshot
  )
  // The dropdown starts on the scope chosen last (this session), else "in this tab". The choice is kept by the service, so
  // a query's prompt keeps it when the query moves to another window (its editor is drawn again there).
  const [draft, setDraft] = useState(() => ({ id: active.id, checked: costPrompts.draft?.(active.id)?.checked ?? false, scope: costPrompts.draft?.(active.id)?.scope ?? costPrompts.lastScope }))
  const current = draft.id === active.id ? draft : { id: active.id, checked: costPrompts.draft?.(active.id)?.checked ?? false, scope: costPrompts.draft?.(active.id)?.scope ?? costPrompts.lastScope }
  const dontAsk = current.checked
  const scope = current.scope
  const change = (next: { readonly checked: boolean; readonly scope: CostOptOutScope }) => {
    setDraft({ id: active.id, ...next })
    costPrompts.setDraft?.(active.id, next)
  }
  const optOutProps = (label: string, scopes: CostOptOutScopes | undefined) => ({
    label, scopes, checked: dontAsk, scope,
    onChecked: (checked: boolean) => change({ checked, scope }),
    onScope: (next: CostOptOutScope) => change({ checked: dontAsk, scope: next })
  })
  const runAnswer = (scopes: CostOptOutScopes | undefined) => ({ run: true, dontAskAgain: dontAsk, ...dontAsk && scopes ? { scope } : {} })
  const describedBy = useId()
  const bodyRef = useRef<HTMLDivElement>(null)

  const liveActive = useMemo<ActiveCostPrompt>(() => {
    if (!settingsSnap) return active
    const livePrices = settingsSnap.values['queryExecution.bigQuery.showCost'] !== 'bytes'
    const defaultCap = gibibytes(settingsSnap.values['queryExecution.bigQuery.maximumBytesBilled'])
    const globalThresholdGiB = settingsSnap.values['queryExecution.bigQuery.costThreshold']
    const resolveTarget = (
      connectionId: string | undefined,
      prompt: CostPromptRequest['prompt'],
      fallbackThreshold: number,
      fallbackOwn: true | undefined
    ) => {
      const connection = connectionId ? workbench.connections?.get(connectionId) : undefined
      const ownCap = connection?.options.provider === 'bigquery' ? connection.options.maximumBytesBilled : undefined
      const cap = connectionId ? (ownCap ?? defaultCap) : defaultCap
      const ownThresholdGiB = connection && workbench.costOptOut ? workbench.costOptOut.threshold(connection) : undefined
      const liveThreshold = connection ? (gibibytes(ownThresholdGiB ?? globalThresholdGiB) ?? 0) : (fallbackOwn ? fallbackThreshold : (gibibytes(globalThresholdGiB) ?? fallbackThreshold))
      const liveOwn = connection ? (ownThresholdGiB !== undefined ? true as const : undefined) : fallbackOwn
      // Never produce mathematically false "X > Y" copy if Options raised threshold above prompt.bytes while already open.
      const keepOriginalThreshold = prompt.kind === 'threshold' && liveThreshold >= prompt.bytes
      const thresholdBytes = keepOriginalThreshold ? fallbackThreshold : liveThreshold
      const ownThreshold = keepOriginalThreshold ? fallbackOwn : liveOwn
      return { cap, thresholdBytes, ownThreshold }
    }
    if (active.kind === 'single') {
      const resolved = resolveTarget(active.request.connectionId, active.request.prompt, active.request.thresholdBytes, active.request.ownThreshold)
      const { cap: _oldCap, ownThreshold: _oldOwn, ...rest } = active.request
      return {
        kind: 'single',
        id: active.id,
        request: {
          ...rest,
          prices: livePrices,
          thresholdBytes: resolved.thresholdBytes,
          ...resolved.ownThreshold ? { ownThreshold: true as const } : {},
          ...resolved.cap !== undefined ? { cap: resolved.cap } : {}
        }
      }
    }
    return {
      kind: 'multi',
      id: active.id,
      request: {
        ...active.request,
        prices: livePrices,
        projects: active.request.projects.map(project => {
          const resolved = resolveTarget(project.connectionId, project.prompt, project.thresholdBytes, project.ownThreshold)
          const { cap: _oldCap, ownThreshold: _oldOwn, ...rest } = project
          return {
            ...rest,
            thresholdBytes: resolved.thresholdBytes,
            ...resolved.ownThreshold ? { ownThreshold: true as const } : {},
            ...resolved.cap !== undefined ? { cap: resolved.cap } : {}
          }
        })
      }
    }
  }, [active, settingsSnap, connectionsSnap, costSnap, workbench.connections, workbench.costOptOut])

  // Move focus back to Cancel whenever a queued prompt advances to a new id. A query's own prompt leaves focus to
  // QueryCostPrompt, which never takes it from other work.
  useEffect(() => {
    if (inline) return
    const form = bodyRef.current?.closest('form')
    const buttons = form ? [...form.querySelectorAll<HTMLButtonElement>('.dialog-footer button[type="button"]')] : []
    buttons.at(-1)?.focus()
  }, [active.id, inline])

  const settings = () => {
    const doc = bodyRef.current?.ownerDocument ?? document
    flushSync(() => { costPrompts.answer(active.id, { run: false }) })
    const source = dialogWindows || doc.querySelector('[aria-modal="true"]') ? 'api' : 'toolbar'
    void commands.execute('preferences.options', { setting: 'queryExecution.bigQuery.costPrompt' }, source)
  }

  if (liveActive.kind === 'single') {
    const text = costPromptText(liveActive.request)
    return <SubDialog title={text.title} okLabel="Run" alert describedBy={describedBy} className="bigquery-cost-prompt"
      manageReturnFocus={false} onBeforeInitialFocus={onBeforeInitialFocus} inline={inline} takeFocus={takeFocus} labelPrefix={labelPrefix}
      onOk={() => costPrompts.answer(active.id, runAnswer(text.scopes))} onCancel={() => costPrompts.answer(active.id, { run: false })}
      status={<button type="button" className="link-button" onClick={settings}>Cost settings…</button>}>
      <div id={describedBy} ref={bodyRef}>
        <p className="bigquery-cost-sentence">{text.sentence}</p>
        <p className="field-note">{text.note}</p>
      </div>
      {!liveActive.request.hideOptOut && <OptOut {...optOutProps(text.optOut, text.scopes)} />}
    </SubDialog>
  }

  const text = multiCostPromptText(liveActive.request)
  return <SubDialog title={text.title} okLabel="Run" alert describedBy={describedBy} className="bigquery-cost-prompt bigquery-cost-prompt-multi"
    manageReturnFocus={false} onBeforeInitialFocus={onBeforeInitialFocus} inline={inline} takeFocus={takeFocus} labelPrefix={labelPrefix}
    onOk={() => costPrompts.answer(active.id, runAnswer(text.scopes))} onCancel={() => costPrompts.answer(active.id, { run: false })}
    status={<button type="button" className="link-button" onClick={settings}>Cost settings…</button>}>
    <div id={describedBy} ref={bodyRef}>
      <p className="bigquery-cost-sentence">{text.sentence}</p>
      <ul className="bigquery-cost-project-list" aria-label="BigQuery project cost breakdown">
        {text.rows.map(row => <li key={row.connectionId} className="bigquery-cost-project-row">
          <div className="bigquery-cost-project-head">
            <span className="bigquery-cost-project-name">
              <strong>{row.label}</strong>
              {row.dataset && <span className="bigquery-cost-project-dataset"> ({row.dataset})</span>}
              {row.environment && <EnvironmentTag environment={row.environment} place="list" about={row.label} />}
            </span>
            <span className="bigquery-cost-project-figure">{row.figure}</span>
          </div>
          <div className="bigquery-cost-project-detail field-note">{row.detail}</div>
          {row.capText && <div className={row.exceedsCap ? 'bigquery-cost-project-cap is-exceeded' : 'bigquery-cost-project-cap field-note'}>{row.capText}</div>}
        </li>)}
      </ul>
      <p className="bigquery-cost-total">{text.totalText}</p>
      <p className="field-note">{text.note}</p>
    </div>
    <OptOut {...optOutProps(text.optOut, text.scopes)} />
  </SubDialog>
}
