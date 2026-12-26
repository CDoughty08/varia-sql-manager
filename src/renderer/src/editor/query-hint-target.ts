import type { editor } from 'monaco-editor'

/** The hint labels and alignment gaps drawn within a line of text. */
export const inlineHintSelector = '.query-hint-inline, .query-hint-gap'

/** A hint is never a definition link, even if it happens to sit next to one. */
export const queryHintTag = Symbol('Query hint')
export function isQueryHintHit(instance: editor.ICodeEditor, target: editor.IMouseTarget): boolean {
  // Monaco supplies attachedData on text hits but leaves the detail shape out of its public declarations.
  const detail = ('detail' in target ? target.detail : undefined) as { injectedText?: { options?: editor.InjectedTextOptions } } | undefined
  return detail?.injectedText?.options?.attachedData === queryHintTag
    || (queryHintViews.has(instance) && !!target.element?.closest?.(`${inlineHintSelector}, .query-hint-actions`))
}

// An editor can keep a model while parked. Retire its current presentation before it moves out of the slot.
export const queryHintViews = new WeakMap<editor.ICodeEditor, { dispose(): void }>()
