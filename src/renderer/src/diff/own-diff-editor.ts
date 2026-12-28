import type { editor } from 'monaco-editor'
import { onUnexpectedError } from '../core/errors'

/** Takes ownership of the editor and both text models, including on partial setup. */
export function ownDiffEditor(
  diff: editor.IStandaloneDiffEditor,
  createOriginal: () => editor.ITextModel,
  createModified: () => editor.ITextModel,
  options?: editor.ITextModelUpdateOptions
) {
  let original: editor.ITextModel | undefined
  let modified: editor.ITextModel | undefined
  let viewModel: editor.IDiffEditorViewModel | undefined
  let disposed = false

  function dispose() {
    if (disposed) return
    disposed = true
    // Monaco 0.58 never disposes the view model behind setModel, even when it created it.
    // Dispose it after the editor to cancel comparisons before either text model is released.
    for (const release of [
      () => diff.setModel(null),
      () => diff.dispose(),
      () => viewModel?.dispose(),
      () => { if (original && !original.isDisposed()) original.dispose() },
      () => { if (modified && !modified.isDisposed()) modified.dispose() }
    ]) {
      try { release() } catch (error) { onUnexpectedError(error) }
    }
  }

  try {
    original = createOriginal()
    modified = createModified()
    if (options) {
      original.updateOptions(options)
      modified.updateOptions(options)
    }
    const pair = { original, modified }
    function attach() {
      viewModel = diff.createViewModel(pair)
      diff.setModel(viewModel)
    }
    function replaceContents(left: string, right: string) {
      if (disposed || pair.original.isDisposed() || pair.modified.isDisposed()) return
      const changeLeft = pair.original.getValue() !== left
      const changeRight = pair.modified.getValue() !== right
      if (!changeLeft && !changeRight && viewModel) return
      // An in-flight Monaco comparison can apply its old line ranges to shorter replacement
      // text. Cancel it before changing either side, retaining the editor and both text models.
      diff.setModel(null)
      viewModel?.dispose()
      viewModel = undefined
      if (changeLeft) pair.original.setValue(left)
      if (changeRight) pair.modified.setValue(right)
      try { attach() } catch (error) {
        // A failed reattachment must not make the next identical update look up to date.
        const failed = viewModel as editor.IDiffEditorViewModel | undefined
        viewModel = undefined
        try { diff.setModel(null) } catch (detachError) { onUnexpectedError(detachError) }
        try { failed?.dispose() } catch (disposeError) { onUnexpectedError(disposeError) }
        throw error
      }
    }
    attach()
    return { ...pair, replaceContents, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}

/**
 * Applies `options` and shows `diff` side by side or inline. Monaco turns off wrapping in the hidden left editor of an inline
 * view and never turns it on again, so the old text would be cut at the divider while the new text wraps.
 */
export function updateDiffLayout(diff: editor.IStandaloneDiffEditor, sideBySide: boolean, options?: editor.IDiffEditorOptions) {
  diff.updateOptions({ ...options, renderSideBySide: sideBySide })
  if (sideBySide) diff.getOriginalEditor().updateOptions({ wordWrapOverride2: 'inherit' })
}

/** Marks `host` while the whole comparison fits its pane: with nothing to scroll, the overview shows only the change marks, not a gray block. */
export function markWhenItFits(diff: editor.IStandaloneDiffEditor, host: HTMLElement) {
  const modified = diff.getModifiedEditor()
  const update = () => { host.toggleAttribute('data-fits', modified.getScrollHeight() <= modified.getLayoutInfo().height) }
  const listeners = [modified.onDidScrollChange(update), modified.onDidLayoutChange(update)]
  update()
  return { dispose: () => { for (const listener of listeners) listener.dispose() } }
}
