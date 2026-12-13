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
    // Monaco can defer releasing the editor's reference after detach. Explicitly dispose
    // our view model to cancel pending comparisons while both text models still exist.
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
    viewModel = diff.createViewModel({ original, modified })
    diff.setModel(viewModel)
    return { original, modified, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}
