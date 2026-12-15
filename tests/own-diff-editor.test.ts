import type { editor } from 'monaco-editor'
import { describe, expect, it, vi } from 'vitest'
import { ownDiffEditor } from '../src/renderer/src/diff/own-diff-editor'

function setup() {
  const releases: string[] = []
  const model = (name: string) => {
    let text = name
    return {
      dispose: () => { releases.push(name) },
      isDisposed: () => false,
      getValue: () => text,
      setValue: (next: string) => { text = next }
    } as editor.ITextModel
  }
  const view = { dispose: () => { releases.push('view') } }
  const diff = {
    createViewModel: vi.fn(() => view),
    setModel: vi.fn((value: unknown) => { if (value === null) releases.push('detach') }),
    dispose: () => { releases.push('editor') }
  }
  const mount = (createModified = () => model('modified')) =>
    ownDiffEditor(diff as unknown as editor.IStandaloneDiffEditor, () => model('original'), createModified)
  return { releases, diff, mount }
}

describe('Monaco diff ownership', () => {
  it('releases the first model if the second cannot be created', () => {
    const { releases, mount } = setup()
    expect(() => mount(() => { throw new Error('modified failed') })).toThrow('modified failed')
    expect(releases).toEqual(['detach', 'editor', 'original'])
  })

  it('releases both models when view creation fails', () => {
    const { releases, diff, mount } = setup()
    diff.createViewModel.mockImplementationOnce(() => { throw new Error('view failed') })
    expect(() => mount()).toThrow('view failed')
    expect(releases).toEqual(['detach', 'editor', 'original', 'modified'])
  })

  it('cancels the comparison on a failed attachment before releasing either model', () => {
    const { releases, diff, mount } = setup()
    diff.setModel.mockImplementationOnce(() => { throw new Error('attachment failed') })
    expect(() => mount()).toThrow('attachment failed')
    expect(releases).toEqual(['detach', 'editor', 'view', 'original', 'modified'])
  })

  it('retries a failed replacement with the same text and leaves unchanged comparisons alone', () => {
    const { releases, diff, mount } = setup()
    const models = mount()
    diff.setModel.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('attachment failed') })
    expect(() => models.replaceContents('original', 'short')).toThrow('attachment failed')
    expect(releases).toEqual(['view', 'detach', 'view'])
    models.replaceContents('original', 'short')
    models.replaceContents('original', 'short')
    expect(diff.createViewModel).toHaveBeenCalledTimes(3)
    models.dispose()
  })

  it('reports a detach failure and still releases each resource exactly once', () => {
    const { releases, diff, mount } = setup()
    const models = mount()
    const failure = new Error('detach failed')
    diff.setModel.mockImplementationOnce(() => { throw failure })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      models.dispose()
      models.dispose()
      expect(log).toHaveBeenCalledWith('Unexpected workbench error', failure)
      expect(releases).toEqual(['editor', 'view', 'original', 'modified'])
    } finally {
      log.mockRestore()
    }
  })
})
