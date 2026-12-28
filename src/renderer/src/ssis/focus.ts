export interface SsisFocusHost {
  /** The document's frame, while it is the one shown. */
  readonly root: (id: string) => HTMLElement | null | undefined
  readonly activeElement: () => Element | null
  /** The page itself, where focus falls when the element that had it goes (a menu item, say). */
  readonly body: () => Element | null
  /** A modal dialog, the quick input or a menu has focus, and keeps it (focusHeld). */
  readonly focusHeld: () => boolean
  /** Whether the request being made leaves the focus with what has it by the next frame (focusYields). */
  readonly yields?: () => boolean
  /** Counts the user's clicks and keys (windows.inputRevision). */
  readonly input: () => number
  /** Runs the callback after React has drawn the latest state (the next frame); returns a cancel function. */
  readonly frame: (callback: () => void) => () => void
}
interface Documents { get(id: string): { readonly loading: boolean } | undefined; subscribe(listener: () => void): () => void }

/** A catalog form's or question's first control: its first field (a radio group's chosen option, as Tab enters it), else a question's safe answer, never the button that acts. */
export function panelTarget(panel: HTMLElement): HTMLElement | null {
  const field = panel.querySelector<HTMLElement>(':is(input, select, textarea):not(:disabled)')
  return (field?.matches('[type="radio"]') ? panel.querySelector<HTMLElement>('input[type="radio"]:checked') : null) ?? field ?? panel.querySelector<HTMLElement>('button[data-safe-answer]') ?? panel.querySelector<HTMLElement>('button:not(:disabled)')
}
const panelUses = new WeakMap<Element, number>()
let lastUse = 0
/** Notes that a form or question was opened, or that focus went into it. */
export const panelUsed = (panel: Element): void => { panelUses.set(panel, ++lastUse) }
/**
 * Where focus belongs while a document has a form or question open: where it is if already in it, else its first control. A
 * command that opens one in a document already on screen also shows the document, whose own first control must not win. Two
 * sections of one page may each have one open (Edit binding and Add reference): the last one opened or used is meant.
 */
export function openPanelTarget(root: HTMLElement, active: Element | null): HTMLElement | null {
  const use = (panel: HTMLElement) => panelUses.get(panel) ?? 0
  const panel = [...root.querySelectorAll<HTMLElement>('[data-catalog-panel]')].sort((a, b) => use(b) - use(a))[0]
  return panel ? panel.contains(active) ? active as HTMLElement : panelTarget(panel) : null
}

/** A document's first control: its open form's, else its current section in the list, else its header's first enabled button (Refresh). */
const target = (root: HTMLElement, active: Element | null) => openPanelTarget(root, active) ?? root.querySelector<HTMLElement>('.document-nav-item[tabindex="0"]') ?? root.querySelector<HTMLElement>('.document-actions button:not(:disabled)')

/**
 * Focuses a properties document as it opens or is shown. While its first read runs it has neither a section list nor an
 * enabled Refresh, so it takes focus when that read ends instead, provided focus is still where it was then (the tree or
 * the page, where the menu that opened it left it): someone who moved on meanwhile keeps their place, also within the tree,
 * which is one focused element whichever row they are on. F5 then refreshes the document they just opened rather than the
 * tree. One wait at a time; a newer request replaces it.
 */
export function ssisFocuser(documents: Documents, host: SsisFocusHost): { readonly focus: (id: string) => void; readonly dispose: () => void } {
  let waiting: (() => void) | undefined
  let cancelFrame: (() => void) | undefined
  const stop = () => { waiting?.(); waiting = undefined; cancelFrame?.(); cancelFrame = undefined }
  const attempt = (id: string, input: number, yields: boolean, from?: Element | null) => {
    cancelFrame = host.frame(() => {
      cancelFrame = undefined
      if (host.focusHeld()) return
      const root = host.root(id)
      if (!root) return
      const active = host.activeElement()
      if (yields && active !== host.body() && active !== null) return
      // A later attempt focuses only if nothing else took focus, and the user did nothing where it was, meanwhile.
      if (from !== undefined && active !== host.body() && active !== null && (active !== from || host.input() !== input)) return
      const control = target(root, active)
      if (control) { control.focus(); return }
      if (from !== undefined || !documents.get(id)?.loading) return
      const unsubscribe = documents.subscribe(() => {
        const state = documents.get(id)
        if (state?.loading) return
        stop()
        if (state) attempt(id, input, false, active)
      })
      waiting = unsubscribe
    })
  }
  return { focus: id => { stop(); attempt(id, host.input(), !!host.yields?.()) }, dispose: stop }
}
