// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQueryEditor, monacoDefinitionLink } from '../src/renderer/src/editor/create-editor'
import { overflowWidgetsWithin } from '../src/renderer/src/editor/overflow-widgets'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createQueryEditor in popout documents', () => {
  it('uses container.ownerDocument.defaultView.MutationObserver and ignores main editor pane visibility', () => {
    const childDoc = document.implementation.createHTMLDocument('Popout')
    const container = childDoc.createElement('div')
    childDoc.body.append(container)

    const childObserved: Element[] = []
    let childDisconnected = false
    class ChildMutationObserver {
      observe(target: Element) { childObserved.push(target) }
      disconnect() { childDisconnected = true }
    }
    const globalObserved: Element[] = []
    vi.spyOn(globalThis, 'MutationObserver').mockImplementation(class {
      observe(target: Element) { globalObserved.push(target) }
      disconnect() {}
    } as never)
    Object.defineProperty(childDoc, 'defaultView', { value: { MutationObserver: ChildMutationObserver }, configurable: true })

    const editorNode = childDoc.createElement('div')
    editorNode.className = 'monaco-editor vs-dark'
    const instance = {
      getContribution: (id: string) => (id === monacoDefinitionLink ? { dispose: () => {} } : null),
      createContextKey: () => {},
      getContainerDomNode: () => container,
      dispose: () => {},
      getId: () => 'popout-ed-1',
      getDomNode: () => editorNode,
      onDidChangeModel: () => ({ dispose: () => {} })
    }
    let paneListener: (() => void) | undefined
    const workbench = {
      monaco: { editor: { create: () => instance } },
      editorOptions: { monacoOptions: () => ({}), bindEditor: () => ({ dispose: () => {} }) },
      panes: {
        getSnapshot: () => ({ editor: false }),
        subscribe: (listener: () => void) => { paneListener = listener; return () => {} }
      }
    }

    const created = createQueryEditor(workbench as never, container)
    try {
      const overflow = childDoc.body.querySelector('.editor-overflow-widgets') as HTMLElement
      expect(overflow).not.toBeNull()
      // Main window's editor pane is closed, yet the popout overflow widgets stay visible.
      expect(overflow.hidden).toBe(false)
      expect(paneListener).toBeUndefined()
      // Uses child window's MutationObserver, never main window's.
      expect(childObserved).toEqual([editorNode])
      expect(globalObserved).toEqual([])
      expect(overflow.className).toBe('monaco-editor vs-dark editor-overflow-widgets')
      // Found from what covers the editor (its query's cost prompt sets them aside).
      expect(overflowWidgetsWithin(childDoc.body)).toEqual([overflow])

      created.setVisible(false)
      expect(overflow.hidden).toBe(true)
      created.setVisible(true)
      expect(overflow.hidden).toBe(false)
    } finally {
      created.dispose()
      expect(childDisconnected).toBe(true)
      expect(overflowWidgetsWithin(childDoc.body)).toEqual([])
    }
  })
})
