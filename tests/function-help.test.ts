// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { createQueryEditor } from '../src/renderer/src/editor/create-editor'
import { placeFunctionHelp } from '../src/renderer/src/editor/function-help'
import { stylesheetRules } from './fixtures/css-rules'
import { loadMonaco } from './fixtures/monaco-runtime'

const above = 1, below = 2
type Place = { position: { lineNumber: number; column: number }; preference: number[] } | null
interface Widget { getId(): string; getDomNode(): HTMLElement; getPosition(): Place }

/** An editor whose top is at `top` in a 700 px window, its caret line `line` px down, and Monaco's card of `height` px. */
function setup(top = 116) {
  const state = { line: 16, height: 62, shown: true, top, list: undefined as number | undefined, listHeight: 200 }
  const boxed = (box: () => object) => { const node = document.createElement('div'); node.getBoundingClientRect = () => box() as DOMRect; return node }
  let scrolled!: () => void
  const added = vi.fn(), layoutContentWidget = vi.fn((widget: Widget) => { widget.getPosition() })
  const editorNode = boxed(() => ({ top: state.top, height: 400 })), host = document.createElement('div')
  const instance = {
    addContentWidget: added, layoutContentWidget, getDomNode: () => editorNode,
    getScrolledVisiblePosition: () => ({ top: state.line, left: 60, height: 18 }),
    onDidScrollChange: (listener: () => void) => { scrolled = listener; return { dispose: vi.fn() } }
  }
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 })
  placeFunctionHelp(instance as never, host)
  const widget = (id: string): Widget => {
    const node = boxed(() => ({ height: state.height }))
    return { getId: () => id, getDomNode: () => node, getPosition: () => state.shown ? { position: { lineNumber: 1, column: 14 }, preference: [above, below] } : null }
  }
  const card = widget('editor.widget.parameterHintsWidget'), hover = widget('editor.contrib.resizableContentHoverWidget'), other = widget('editor.contrib.modesGlyphHoverWidget')
  instance.addContentWidget(card as never)
  instance.addContentWidget(hover as never)
  instance.addContentWidget(other as never)
  const listNode = boxed(() => ({ height: state.listHeight }))
  const list: Widget = { getId: () => 'editor.widget.suggestWidget', getDomNode: () => listNode, getPosition: () => state.list ? { position: { lineNumber: 1, column: 14 }, preference: [state.list] } : null }
  instance.addContentWidget(list as never)
  /** Monaco places the open list on `side`, or closes it, and asks each widget for its place. */
  const showList = (side: number | undefined) => { state.list = side; list.getPosition(); return card.getPosition()!.preference[0] }
  return { state, card, hover, other, list, showList, added, layoutContentWidget, scroll: () => scrolled(), room: () => host.style.getPropertyValue('--function-help-room') }
}

describe('function help', () => {
  it('opens below the line where the editor has no room above, and moves the suggestion list under it', () => {
    const f = setup()
    expect(f.added.mock.calls.map(call => call[0])).toEqual([f.card, f.hover, f.other, f.list])
    expect(f.card.getPosition()).toEqual({ position: { lineNumber: 1, column: 14 }, preference: [below, above] })
    expect(f.room()).toBe('62px')
    // Hover cards near the top open below the line so the query bar stays clickable; lower lines stay above.
    expect(f.hover.getPosition()).toEqual({ position: { lineNumber: 1, column: 14 }, preference: [below, above] })
    // Other widgets keep Monaco's place.
    expect(f.other.getPosition()!.preference).toEqual([above, below])
    expect(stylesheetRules().find(rule => rule.selector === '.editor-overflow-widgets .suggest-widget')?.declarations.find(item => item.property === 'margin-top')?.value).toBe('var(--function-help-room, 0)')
    f.state.shown = false
    expect(f.card.getPosition()).toBeNull()
    expect(f.hover.getPosition()).toBeNull()
    expect(f.room()).toBe('')
  })

  it('stays above where the card fits over earlier lines, or the window has no room below for it', () => {
    const f = setup()
    f.state.line = 142
    expect(f.card.getPosition()!.preference).toEqual([above, below])
    expect(f.hover.getPosition()!.preference).toEqual([above, below])
    expect(f.room()).toBe('')
    // A lower group of a short window: 20 px under the line.
    const short = setup(646)
    expect(short.card.getPosition()!.preference).toEqual([above, below])
    expect(short.hover.getPosition()!.preference).toEqual([above, below])
    // Not measured yet: Monaco asks again once the card has its text.
    const empty = setup()
    empty.state.height = 0
    expect(empty.card.getPosition()!.preference).toEqual([above, below])
    expect(empty.hover.getPosition()!.preference).toEqual([above, below])
  })

  it('opens below in a lower group too, and goes above only while a list there needs the room', () => {
    // 700 px less the line's bottom at 454 leaves 246 px: room for the card, and not for it and a 200 px list.
    const f = setup(420)
    expect(f.card.getPosition()!.preference[0]).toBe(below)
    expect(f.room()).toBe('62px')
    expect(f.showList(below)).toBe(above)
    expect(f.room()).toBe('')
    // Typing shortens the list: the card stays put until the list closes.
    f.state.listHeight = 40
    expect(f.showList(below)).toBe(above)
    expect(f.showList(undefined)).toBe(below)
    // A short list fits under the card, and one Monaco puts above the line takes none of its room.
    expect(f.showList(below)).toBe(below)
    expect(f.room()).toBe('62px')
    f.state.listHeight = 200
    expect(f.showList(undefined)).toBe(below)
    expect(f.showList(above)).toBe(below)
    expect(f.room()).toBe('')
  })

  it('changes sides when scrolling takes the room above away, and only then', () => {
    const f = setup()
    f.state.line = 142
    f.card.getPosition()
    f.state.line = 100
    f.scroll()
    expect(f.layoutContentWidget).not.toHaveBeenCalled()
    f.state.line = 40
    f.scroll()
    f.scroll()
    expect(f.layoutContentWidget).toHaveBeenCalledOnce()
    expect(f.room()).toBe('62px')
  })

  it('is placed in every query editor, by the id Monaco gives its card', async () => {
    const { monaco } = await loadMonaco(), host = document.body.appendChild(document.createElement('div'))
    // Monaco asks for the help only once the editor's own text has the focus.
    const provider = monaco.languages.registerSignatureHelpProvider('sql', {
      signatureHelpTriggerCharacters: ['('],
      provideSignatureHelp: () => ({ value: { signatures: [{ label: 'ROUND(value, length)', parameters: [{ label: 'value' }] }], activeSignature: 0, activeParameter: 0 }, dispose() {} })
    })
    const settings = { monacoOptions: () => ({ overviewRulerLanes: 0 }), bindEditor: () => ({ dispose() {} }) }, panes = { getSnapshot: () => ({ editor: true }), subscribe: () => () => {} }
    const created = createQueryEditor({ monaco, editorOptions: settings, panes } as never, host), model = monaco.editor.createModel('SELECT ROUND(', 'sql')
    try {
      created.instance.setModel(model)
      created.instance.setPosition({ lineNumber: 1, column: 14 })
      created.instance.focus()
      created.instance.getScrolledVisiblePosition = () => ({ top: 16, left: 60, height: 18 })
      const overflow = document.querySelector<HTMLElement>('.editor-overflow-widgets')!
      const measured = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return { top: 116, height: this.classList.contains('parameter-hints-widget') ? 62 : 400 } as DOMRect })
      created.instance.trigger('test', 'editor.action.triggerParameterHints', {})
      await vi.waitFor(() => expect(overflow.style.getPropertyValue('--function-help-room')).toBe('62px'))
      expect(overflow.querySelector('.parameter-hints-widget')?.textContent).toContain('ROUND')
      measured.mockRestore()
    } finally {
      provider.dispose()
      created.dispose()
      model.dispose()
      host.remove()
    }
  }, 120_000)
})
