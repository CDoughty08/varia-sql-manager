/** The new side's editor as `markWhenItFits` reads it: `height` px of pane over `scrollHeight` px of script, `resize` telling its listeners. */
export function modifiedPane(scrollHeight = 40, height = 200) {
  const listeners = new Set<() => void>()
  const listen = (listener: () => void) => { listeners.add(listener); return { dispose: () => { listeners.delete(listener) } } }
  return {
    listeners,
    editor: { getScrollHeight: () => scrollHeight, getLayoutInfo: () => ({ height }), onDidScrollChange: listen, onDidLayoutChange: listen },
    resize: (nextHeight: number) => { height = nextHeight; listeners.forEach(listener => listener()) }
  }
}
