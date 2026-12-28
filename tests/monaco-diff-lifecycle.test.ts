// @vitest-environment happy-dom
import { setImmediate } from 'node:timers/promises'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ownDiffEditor, updateDiffLayout } from '../src/renderer/src/diff/own-diff-editor'
import { loadMonaco } from './fixtures/monaco-runtime'

// Load internals only after the fixture has initialized the renderer's Monaco instance.
const load = (specifier: string) => import(/* @vite-ignore */ specifier)

async function setup() {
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
  onTestFinished(() => {
    window.removeEventListener('unhandledrejection', rejected)
    process.off('unhandledRejection', rejected)
    vi.restoreAllMocks()
    host.remove()
  })
  const errors = vi.spyOn(errorHandler, 'unexpectedErrorHandler')
  const provider = vi.spyOn(WorkerBasedDocumentDiffProvider.prototype, 'computeDiff')
  const worker = vi.spyOn(StandaloneServices.get(IEditorWorkerService), 'computeDiff')
  // happy-dom has no canvas context for the overview ruler.
  const diff = monaco.editor.createDiffEditor(host, { renderOverviewRuler: false, overviewRulerLanes: 0, minimap: { enabled: false } })
  const createView = vi.spyOn(diff, 'createViewModel')
  const currentView = () => {
    const created = createView.mock.results.at(-1)
    if (created?.type !== 'return') throw new Error('Expected a Monaco diff view model')
    return created.value
  }
  const mount = (original: string, modified: string) =>
    ownDiffEditor(diff, () => monaco.editor.createModel(original), () => monaco.editor.createModel(modified))
  return { mount, currentView, diff, errors, rejected, provider, worker }
}

it.each(['initial comparison', 'swap'])('cancels the real Monaco diff on close during %s', async phase => {
  const { mount, currentView, errors, rejected, provider, worker } = await setup()
  let release!: (result: null) => void
  const pending = new Promise<null>(resolve => { release = resolve })
  let models: ReturnType<typeof ownDiffEditor> | undefined
  try {
    if (phase === 'swap') worker.mockResolvedValueOnce({ changes: [], moves: [], identical: false, quitEarly: false })
    worker.mockReturnValue(pending)
    models = mount('SELECT 1', 'SELECT 2')
    if (phase === 'swap') {
      await currentView().waitForDiff()
      const disposeInitial = vi.spyOn(currentView(), 'dispose')
      models.replaceContents('SELECT 2', 'SELECT 1')
      expect(disposeInitial).toHaveBeenCalledOnce()
    }
    const dispose = vi.spyOn(currentView(), 'dispose')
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
  }
}, 120_000)

it('discards a late insertion after Swap Sides shrinks the modified model to one line', async () => {
  const { mount, currentView, diff, errors, rejected, provider, worker } = await setup()
  const { DetailedLineRangeMapping } = await load('monaco-editor/editor/common/diff/rangeMapping.js')
  const { LineRange } = await load('monaco-editor/editor/common/core/ranges/lineRange.js')
  const left = '-- create dbo.Orders'
  const right = left + '\n-- server-b'
  const insertion = new DetailedLineRangeMapping(new LineRange(2, 2), new LineRange(2, 3))
  const reply = (change: unknown) => ({ changes: [change], moves: [], identical: false, quitEarly: false })
  let release!: (result: ReturnType<typeof reply> | null) => void
  const pending = new Promise<ReturnType<typeof reply> | null>(resolve => { release = resolve })
  let models: ReturnType<typeof ownDiffEditor> | undefined
  try {
    worker.mockReturnValueOnce(pending).mockResolvedValue(reply(insertion.flip()))
    models = mount(left, right)
    expect(worker).toHaveBeenCalledOnce()
    const initial = provider.mock.results[0].value
    models.replaceContents(right, left)
    // Monaco 0.58 otherwise applies the old [2, 3) insertion against the new one-line model.
    release(reply(insertion))
    await expect(initial).resolves.toMatchObject({ quitEarly: true, changes: [] })
    await currentView().waitForDiff()
    await setImmediate()
    expect(diff.getLineChanges()).toMatchObject([{ originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedEndLineNumber: 0 }])
    expect(errors).not.toHaveBeenCalled()
    expect(rejected).not.toHaveBeenCalled()
  } finally {
    models?.dispose()
    release(null)
  }
}, 120_000)

it('wraps both sides again each time an inline comparison goes side by side', async () => {
  const { mount, diff } = await setup()
  const { EditorOption } = (await loadMonaco()).monaco.editor
  const models = mount('SELECT 1', 'SELECT 2')
  const wraps = () => [diff.getOriginalEditor(), diff.getModifiedEditor()].map(side => side.getOption(EditorOption.wordWrapOverride2))
  try {
    diff.updateOptions({ wordWrap: 'on' })
    for (let turn = 0; turn < 2; turn++) {
      updateDiffLayout(diff, false)
      expect(wraps()).toEqual(['off', 'inherit'])
      updateDiffLayout(diff, true)
      expect(wraps()).toEqual(['inherit', 'inherit'])
    }
  } finally {
    models.dispose()
  }
}, 120_000)
