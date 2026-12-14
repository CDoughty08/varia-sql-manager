// @vitest-environment happy-dom
import { setImmediate } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { ownDiffEditor } from '../src/renderer/src/diff/own-diff-editor'
import { loadMonaco } from './fixtures/monaco-runtime'

// Load internals only after the fixture has initialized the renderer's Monaco instance.
const load = (specifier: string) => import(/* @vite-ignore */ specifier)

it.each(['initial comparison', 'swap'])('cancels the real Monaco diff on close during %s', async phase => {
  const { monaco } = await loadMonaco()
  const { StandaloneServices } = await load('monaco-editor/editor/standalone/browser/standaloneServices.js')
  const { IEditorWorkerService } = await load('monaco-editor/editor/common/services/editorWorker.js')
  const { WorkerBasedDocumentDiffProvider } = await load('monaco-editor/editor/browser/widget/diffEditor/diffProviderFactoryService.js')
  const { errorHandler } = await load('monaco-editor/base/common/errors.js')
  const host = document.createElement('div')
  document.body.append(host)
  const rejected = vi.fn()
  window.addEventListener('unhandledrejection', rejected)
  process.on('unhandledRejection', rejected)
  let release!: (result: null) => void
  const pending = new Promise<null>(resolve => { release = resolve })
  let models: ReturnType<typeof ownDiffEditor> | undefined
  try {
    const errors = vi.spyOn(errorHandler, 'unexpectedErrorHandler')
    const provider = vi.spyOn(WorkerBasedDocumentDiffProvider.prototype, 'computeDiff')
    const worker = vi.spyOn(StandaloneServices.get(IEditorWorkerService), 'computeDiff')
    if (phase === 'swap') worker.mockResolvedValueOnce({ changes: [], moves: [], identical: false, quitEarly: false })
    worker.mockReturnValue(pending)

    // happy-dom has no canvas context for the overview ruler.
    const diff = monaco.editor.createDiffEditor(host, { renderOverviewRuler: false, overviewRulerLanes: 0, minimap: { enabled: false } })
    const createView = vi.spyOn(diff, 'createViewModel')
    models = ownDiffEditor(diff, () => monaco.editor.createModel('SELECT 1'), () => monaco.editor.createModel('SELECT 2'))
    const created = createView.mock.results[0]
    if (created?.type !== 'return') throw new Error('Expected a Monaco diff view model')
    const view = created.value
    const dispose = vi.spyOn(view, 'dispose')
    if (phase === 'swap') {
      await view.waitForDiff()
      models.original.setValue('SELECT 2')
      models.modified.setValue('SELECT 1')
    }
    await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(phase === 'swap' ? 2 : 1), { timeout: 10_000 })
    const comparison = provider.mock.results.at(-1)!.value
    models.dispose()
    // A real worker no longer sees the removed models and replies with null. The provider must
    // process the reply as cancellation before it considers a missing result an error.
    release(null)
    await expect(comparison).resolves.toMatchObject({ quitEarly: true, changes: [] })
    await setImmediate()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(errors).not.toHaveBeenCalled()
    expect(rejected).not.toHaveBeenCalled()
  } finally {
    models?.dispose()
    release(null)
    window.removeEventListener('unhandledrejection', rejected)
    process.off('unhandledRejection', rejected)
    vi.restoreAllMocks()
    host.remove()
  }
}, 120_000)
