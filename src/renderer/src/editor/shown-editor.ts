import type { editor } from 'monaco-editor'

/**
 * Measures an editor whose hidden container has just been shown, before anything scrolls to a place in it. While hidden,
 * Monaco can lay out for no width and remember long lines as 0 px wide, so it would never scroll sideways. Its reset of
 * those widths is missing from the public types.
 */
export function measureShownEditor(shown: editor.ICodeEditor | undefined): void {
  if (!shown) return
  const caches = shown as editor.ICodeEditor & { resetLineWidthCaches?(): void }
  caches.resetLineWidthCaches?.()
  shown.layout?.()
}
