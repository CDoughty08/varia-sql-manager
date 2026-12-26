import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { Disposable } from '../core/types'
import { inlineHintSelector } from './query-hint-target'

type PressedEditor = Pick<Monaco.editor.ICodeEditor, 'getContainerDomNode' | 'onDidDispose' | 'render'>

/**
 * Monaco looks a mouse press up twice, and the first look paints any change still waiting for its frame (a paste's last
 * redraw, new hints). When that replaces the pressed line's elements, the second look finds the press outside the text and
 * drops it: the caret stays where it was. So each editor paints before Monaco sees the press, and a press whose element
 * went away is given the one now drawn there. The listener is the container's first, so the others there see it too.
 * A hint drawn under a press on the text does not take the press: its line does, and the caret lands beside the hint.
 */
export function keepPressTargets(monaco: { editor: { onDidCreateEditor(listener: (editor: PressedEditor) => void): Disposable } }): Disposable {
  return monaco.editor.onDidCreateEditor(editor => {
    const container = editor.getContainerDomNode()
    const press = (event: MouseEvent) => {
      const pressed = event.target as Element
      editor.render()
      if (pressed.isConnected) return
      const drawn = container.ownerDocument.elementFromPoint(event.clientX, event.clientY)
      if (!drawn || !container.contains(drawn)) return
      const line = pressed.closest(inlineHintSelector) ? null : drawn.closest(inlineHintSelector)?.closest('.view-line')
      Object.defineProperty(event, 'target', { value: line ?? drawn, configurable: true })
    }
    container.addEventListener('mousedown', press, true)
    editor.onDidDispose(() => container.removeEventListener('mousedown', press, true))
  })
}
