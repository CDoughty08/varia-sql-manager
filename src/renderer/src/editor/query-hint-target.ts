import type { editor } from 'monaco-editor'

/** A hint is never a definition link, even if it happens to sit next to one. */
export const queryHintTag = Symbol('Query hint')
export function isQueryHintHit(instance: editor.ICodeEditor, target: editor.IMouseTarget): boolean {
  // Monaco supplies attachedData on text hits but leaves the detail shape out of its public declarations.
  const detail = ('detail' in target ? target.detail : undefined) as { injectedText?: { options?: editor.InjectedTextOptions } } | undefined
  return detail?.injectedText?.options?.attachedData === queryHintTag
    || (queryHintViews.has(instance) && !!target.element?.closest?.('.query-hint-inline, .query-hint-gap, .query-hint-actions'))
}

// An editor can keep a model while parked. Retire its current presentation before it moves out of the slot.
export const queryHintViews = new WeakMap<editor.ICodeEditor, { dispose(): void }>()
