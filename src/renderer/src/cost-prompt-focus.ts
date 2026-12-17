import { focusWindowOf } from './core/focus'

/** A query's BigQuery cost prompt layer, drawn in its `.query-split-host` (`QueryCostPrompt`). */
export const promptLayerOf = (host: Element | null | undefined): HTMLElement | null => host?.querySelector<HTMLElement>(':scope > .document-prompt-layer') ?? null

/** Puts focus on the query's cost prompt's Cancel, which a stray Enter cannot turn into Run, bringing its window forward
 *  as a focus on its editor would. False when no prompt is drawn in `host`. */
export function focusQueryCostPrompt(host: Element | null | undefined): boolean {
  const layer = promptLayerOf(host)
  const cancel = layer ? [...layer.querySelectorAll<HTMLButtonElement>('.dialog-footer button[type="button"]')].at(-1) : undefined
  if (!cancel?.isConnected) return false
  focusWindowOf(cancel)
  cancel.focus()
  return true
}
