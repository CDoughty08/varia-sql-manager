import { focusQueryPrompt, focusWindowOf, pendingFocusedWindow, waitingQueryOf } from '../core/focus'
import { focusHeld } from '../core/modal'
import { requestFrame, windows } from '../core/windows'
import type { Workbench } from '../core/workbench'
import { isQueryDocument } from '../documents'
import { stackReveals } from '../grid/result-picker'
import { isSummaryActive, selectedEntry, summaryEntryKey } from '../results/ResultsService'

type FocusHost = Pick<Workbench, 'documents' | 'queries' | 'results' | 'output'> & Partial<Pick<Workbench, 'editorGroups'>>
type Destination = 'tab' | 'fallback' | 'content' | { readonly entry: string }

/** Portal roots carry the same owner as the output section in the query document. */
export function focusedOutputOwner(active = pendingFocusedWindow()?.document.activeElement ?? windows.activeElement()): string | undefined {
  return active?.closest?.('[data-output-owner]')?.getAttribute('data-output-owner') ?? undefined
}

export function queryOwnsFocus(documents: Workbench['documents'], id: string): boolean {
  const active = pendingFocusedWindow()?.document.activeElement ?? windows.activeElement()
  return documents.getSnapshot().activeId === id && !!active && (documents.editorContaining(active)?.tabId === id ||
    active.closest('[data-query-bar]')?.getAttribute('data-tab-id') === id || focusedOutputOwner(active) === id)
}

/**
 * Follows the user from the start of a run of query `id`: whether a refusal may still take the caret and the focus there.
 * Yes while that query is the active one and they are in it, or have done nothing since: Execute leaves the focus where it
 * was, in Object Explorer for one, and pressing it is not leaving the query.
 */
export function followUser(documents: Workbench['documents'], id: string): () => boolean {
  const view = windows.active(), revision = windows.inputRevision
  return () => documents.getSnapshot().activeId === id
    && (queryOwnsFocus(documents, id) || windows.inputRevision === revision && windows.active() === view && !focusHeld())
}

export function dismissOutput(root?: HTMLElement): void {
  const Event = root?.ownerDocument.defaultView?.Event
  if (Event) root.dispatchEvent(new Event('varia-dismiss-output'))
}

// A command can cross a document activation, a window restore and several virtual stack frames. Keep one pending
// focus per workbench. A newer request, execution, move or user interaction supersedes it even in a different window.
const pending = new WeakMap<Workbench['output'], object>()
export function focusGuard({ documents, editorGroups, queries, results, output }: FocusHost, tabId: string): () => boolean {
  const token = {}, group = editorGroups?.groupOf(tabId), revision = windows.inputRevision
  const version = queries.executionVersion(tabId), run = results.getSnapshot()[tabId]?.queryId
  pending.set(output, token)
  return () => pending.get(output) === token && windows.inputRevision === revision && !focusHeld()
    && documents.getSnapshot().activeId === tabId && isQueryDocument(documents.get(tabId))
    && version === queries.executionVersion(tabId) && run === results.getSnapshot()[tabId]?.queryId
    && (!group || group.id === editorGroups?.groupOf(tabId)?.id && group.windowId === editorGroups?.windowOf(tabId))
}

function waitForMount(current: () => boolean, apply: (last: boolean) => boolean): void {
  let left = 24
  const attempt = () => {
    if (current() && !apply(left === 0) && left-- > 0) requestFrame(attempt)
  }
  attempt()
}

function usable(node: HTMLElement | undefined | null): node is HTMLElement {
  return !!node && node.isConnected && node.checkVisibility({ visibilityProperty: true }) && node.offsetWidth > 0 && node.offsetHeight > 0
}

function takeFocus(node: HTMLElement | undefined | null): boolean {
  if (!usable(node)) return false
  focusWindowOf(node)
  node.focus({ preventScroll: true })
  return node.contains(node.ownerDocument.activeElement)
}

/** Focus the correct Cross-Engine pane, never an editor or canvas nested in output. */
export function focusQuery(host: FocusHost, tabId: string): void {
  const { documents } = host
  const current = focusGuard(host, tabId)
  waitForMount(current, () => {
    if (!usable(documents.editorOf(tabId)?.getContainerDomNode())) return false
    documents.focusActive()
    return true
  })
}

/** `wanted` can call the focus off while the output takes its frames to show what gets it. */
export function focusOutput(host: FocusHost, tabId: string, target: Destination = 'content', wanted: () => boolean = () => true): void {
  const { results, output } = host, view = output.get(tabId).view
  const guard = focusGuard(host, tabId), current = () => guard() && wanted()
  const tab = results.getSnapshot()[tabId]
  const key = typeof target === 'object' ? target.entry : !tab || view !== 'results' || target === 'tab' || target === 'fallback'
    ? undefined : isSummaryActive(tab) ? summaryEntryKey : selectedEntry(tab)?.key
  const captured = key && key !== summaryEntryKey ? results.currentEntry(tabId, key)?.handle : undefined
  let revealed = false
  waitForMount(current, last => {
    const root = output.root(tabId), state = output.get(tabId)
    if (!state.shown || state.view !== view) return true
    if (!root || !output.onScreen(tabId) || root.getAttribute('data-output-panel') !== view && view !== undefined) return false
    // The output waits, inert, behind its query's own prompt: the prompt takes the focus.
    if (focusQueryPrompt(waitingQueryOf(root))) return true
    const fallback = () => takeFocus(root.querySelector<HTMLElement>('[data-output-tab][aria-selected="true"]'))
      || takeFocus(root.querySelector<HTMLElement>('[data-output-hide]'))
    if (target === 'fallback') {
      const page = root.ownerDocument, active = page.activeElement
      if (active && active !== page.body && active.isConnected && !active.closest('[hidden]')) return true
      return fallback()
    }
    if (target === 'tab' || !view) return fallback()
    let candidate: HTMLElement | null = null
    switch (view) {
      case 'messages': candidate = root.querySelector('[data-pane-focus="messages"]:not([data-messages-strip] *)'); break
      case 'plan': candidate = root.querySelector('.plan-canvas, .bq-plan-canvas-host, .bq-plan-script-chooser button, .bq-plan-fallback-card'); break
      case 'statistics': candidate = root.querySelector('.client-statistics [data-output-view="live"]'); break
      case 'results': {
        if (!key) return fallback()
        if (key === summaryEntryKey) {
          candidate = root.querySelector('[data-multi-summary], .rs-multi-summary-toggle')
          break
        }
        if (!captured || results.currentEntry(tabId, key)?.handle !== captured) return fallback()
        if (!revealed && root.querySelector('.rs-stack')) {
          revealed = true
          stackReveals.request(tabId, key, undefined, () => current() && output.onScreen(tabId, view) && results.currentEntry(tabId, key)?.handle === captured)
          return false
        }
        candidate = root.querySelector('[data-result-grid][data-result-entry="' + CSS.escape(key) + '"]')
        if (candidate && (candidate.dataset.resultGeneration !== String(captured.key.generation) || candidate.dataset.resultId !== String(captured.key.resultId))) candidate = null
        break
      }
    }
    return takeFocus(candidate) || last && fallback()
  })
}
