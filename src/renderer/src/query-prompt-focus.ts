import { useEffect, useRef, useState, type RefObject } from 'react'
import { focusWindowOf, isElement, returnFocusTo } from './core/focus'
import { useOptionalWorkbench } from './core/WorkbenchContext'

/** A query's own prompt layer (its cost, safety or Run Mode prompt), drawn in its `.query-split-host` (`QuerySplit`). */
export const promptLayerOf = (host: Element | null | undefined): HTMLElement | null => host?.querySelector<HTMLElement>(':scope > .document-prompt-layer') ?? null

/** Puts focus in the query's prompt, bringing its window forward as a focus on its editor would: on the control the prompt
 *  marks `data-prompt-focus` (the Run Mode prompt's chosen mode, as its modal does), else on its Cancel, which a stray
 *  Enter cannot turn into Run. False when no prompt is drawn in `host`. */
export function focusQueryPrompt(host: Element | null | undefined): boolean {
  const layer = promptLayerOf(host)
  const target = layer?.querySelector<HTMLElement>('[data-prompt-focus]:not(:disabled)')
    ?? (layer ? [...layer.querySelectorAll<HTMLButtonElement>('.dialog-footer button[type="button"]')].at(-1) : undefined)
  if (!target?.isConnected) return false
  focusWindowOf(target)
  target.focus()
  // Not yet focusable (its layer still hidden and inert behind another workspace): the caller tries again later.
  return target.ownerDocument.activeElement === target
}

/** Whether focus is with this query (its editor group: the editor, its output, its tab, or a popover its output opened,
 *  such as a column's filter) in a window the user is in. */
function focusIsWith(host: HTMLElement | null, tabId: string): boolean {
  const doc = host?.ownerDocument
  if (!host || !doc || !doc.hasFocus()) return false
  const active = doc.activeElement
  if (!isElement(active) || active === doc.body) return true
  if (active.closest('[data-output-owner]')?.getAttribute('data-output-owner') === tabId) return true
  return !!(host.closest('.dv-groupview') ?? host.closest('.query-document') ?? host).contains(active)
}

/** Where a prompt queue remembers that focus was in its open prompt, so the query, drawn again in another window, takes
 *  it back (`CostPromptService`, `TabPromptQueue`). */
export interface QueryPromptFocusMemory {
  noteFocus?(id: number, inPrompt: boolean): void
  hadFocus?(id: number): boolean
  /** Whether the user asked for this prompt (its notice's Show query), so it takes focus when drawn. */
  focusRequested?(id: number): boolean
  spendFocusRequest?(id: number): void
}

/**
 * Back to a query that waits at its own prompt (switching back from SSIS Studio, say): focus goes to the prompt, not to
 * the inert editor or the Query Bar control remembered from before. False when `remembered` is not in such a query.
 */
export function focusWaitingQueryOf(remembered: Element): boolean {
  const host = remembered.closest('.query-document')?.querySelector<HTMLElement>('.query-split-host')
  const layer = promptLayerOf(host)
  // A control of the prompt itself (its typed name, say) is where the user was: the caller restores it.
  return !!layer && !layer.contains(remembered) && focusQueryPrompt(host)
}

export interface QueryPromptFocusOptions {
  readonly tabId: string
  /** The query's `.query-split-host`, whose `.query-split` the caller makes inert while a prompt shows. */
  readonly host: RefObject<HTMLElement | null>
  /** The id of the prompt shown for this query, if any. */
  readonly shownId: number | undefined
  /** What a screen reader hears when the prompt opens while focus is elsewhere. */
  readonly announce: () => string
  readonly memory: QueryPromptFocusMemory | undefined
}

/**
 * Focus for a query's own prompt, drawn over its editor and output (docs/architecture.md, Feedback and layout stability).
 * The prompt is not a modal: it takes focus when focus is with this query (or was in this prompt before the query moved to
 * another window); otherwise it waits on screen, is announced, and takes focus when the user comes back to the query
 * (`SqlEditorHost.focusText`). Focus goes back to where it was when the prompt closes, only if it went with the prompt.
 * Returns the text for the caller's polite status region.
 */
export function useQueryPromptFocus({ tabId, host, shownId, announce, memory }: QueryPromptFocusOptions): string {
  const documents = useOptionalWorkbench()?.documents
  const returnFocus = useRef<HTMLElement | null>(null)
  // The prompt whose focus is decided, and whether it takes focus.
  const decided = useRef<number | undefined>(undefined)
  const takes = useRef(false)
  const [spoken, setSpoken] = useState('')
  if (shownId === undefined) decided.current = undefined
  const decide = () => {
    if (shownId === undefined || decided.current === shownId) return
    const element = host.current
    if (!element) return
    const first = decided.current === undefined
    decided.current = shownId
    const doc = element.ownerDocument, active = doc.activeElement
    const inPrompt = isElement(active) && !!promptLayerOf(element)?.contains(active)
    // The first prompt: focus is with this query, or was in this prompt before the query moved to another window, or the
    // user asked for it (Show query). The next one in this query's queue: focus is still in the prompt, or nowhere.
    takes.current = first
      ? focusIsWith(element, tabId) || (!!memory?.hadFocus?.(shownId) && doc.hasFocus()) || !!memory?.focusRequested?.(shownId)
      : doc.hasFocus() && (inPrompt || !isElement(active) || active === doc.body)
    if (first) returnFocus.current = takes.current && isElement(active) && active !== doc.body && !inPrompt ? active : null
    if (first && !takes.current) setSpoken(announce())
  }
  // Read while rendering, before the inert editor gives focus up. A query drawn again (in another window) decides once
  // its host is there: the caller's ref is set only after this component's layout effects, so in a passive effect.
  decide()
  useEffect(decide)
  // Remember whether focus is in the prompt, so a query moved to another window while it asks keeps it there.
  useEffect(() => {
    const element = host.current
    if (shownId === undefined || !element) return
    const into = (event: FocusEvent) => { if (promptLayerOf(element)?.contains(event.target as Node)) memory?.noteFocus?.(shownId, true) }
    const out = (event: FocusEvent) => {
      const next = event.relatedTarget as Node | null
      if (next && promptLayerOf(element)?.contains(event.target as Node) && !promptLayerOf(element)?.contains(next)) memory?.noteFocus?.(shownId, false)
    }
    element.addEventListener('focusin', into)
    element.addEventListener('focusout', out)
    return () => { element.removeEventListener('focusin', into); element.removeEventListener('focusout', out) }
  }, [shownId, host, memory])
  useEffect(() => {
    if (shownId === undefined) return
    const taken = takes.current && focusQueryPrompt(host.current)
    memory?.spendFocusRequest?.(shownId)
    if (taken) memory?.noteFocus?.(shownId, true)
  }, [shownId, host, memory])
  const open = shownId !== undefined
  useEffect(() => {
    if (!open) return
    const element = host.current
    return () => {
      setSpoken('')
      // Back to where the user was, only when focus went with the prompt (it was answered, not left for other work).
      const target = returnFocus.current
      returnFocus.current = null
      const doc = element?.ownerDocument
      if (!element?.isConnected || !doc?.hasFocus()) return
      const active = doc.activeElement
      if (isElement(active) && active !== doc.body && !active.closest('.document-prompt-layer')) return
      if (target?.isConnected) returnFocusTo(target)
      else documents?.editorOf?.(tabId)?.focus()
    }
  }, [open, host, documents, tabId])
  return spoken
}
