import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { domFocusAdapter, focusFirst, focusToReturn, focusWindowOf, isNode, returnFocusTo } from '../src/renderer/src/core/focus'
import { focusWhenDrawn } from '../src/renderer/src/core/modal'
import { windows } from '../src/renderer/src/core/windows'
import { fakeDocument, FakeElement } from './fixtures/elements'

afterEach(() => { vi.unstubAllGlobals() })

/** The DOM focus adapter over fake elements: a title bar, a toolbar button, and `queries` open queries with an editor. */
function setup(queries: number) {
  const doc = fakeDocument(), body = new FakeElement(doc, 'body')
  vi.stubGlobal('HTMLElement', FakeElement)
  vi.stubGlobal('document', Object.assign(doc, { body, querySelector: () => null, querySelectorAll: () => [] }))
  const file = new FakeElement(doc, 'button', { attributes: { 'data-menu': 'file' } }), field = new FakeElement(doc, 'input')
  body.append(new FakeElement(doc, 'nav', { className: 'title-bar-menus' }).append(file), field)
  const editor = { focusCalls: 0, focus() { this.focusCalls++ } }
  // DocumentService.focusActive: the query editor here (a table designer's grid is documents.test.ts').
  const documents = { getSnapshot: () => ({ documents: Array.from({ length: queries }, (_, index) => ({ id: String(index) })) }), focusActive: () => editor.focus() }
  return { doc, file, field, editor, focus: domFocusAdapter(documents as unknown as Parameters<typeof domFocusAdapter>[0]) }
}

describe('DOM focus adapter', () => {
  it('captures focus outside the menus and returns it there, or else to the query editor', () => {
    const { doc, file, field, editor, focus } = setup(1)
    field.focus()
    expect(focus.capture()).toBe(field)
    file.focus()
    expect(focus.capture()).toBeUndefined()
    focus.restore(field)
    expect(doc.activeElement).toBe(field)
    file.focus()
    field.isConnected = false
    focus.restore(field)
    expect(editor.focusCalls).toBe(1)
  })
  it('falls back when the element it came from cannot take focus any more', () => {
    const { file, field, editor, focus } = setup(1)
    // A hidden element (a closed query's editor) ignores focus().
    field.focus = () => {}
    file.focus()
    focus.restore(field)
    expect(editor.focusCalls).toBe(1)
  })
  it('takes focus off a menubar button before the document takes it, as one that waits for the next frame leaves it to the menus', () => {
    const { doc, file, field, editor, focus } = setup(1), at: unknown[] = []
    editor.focus = () => { at.push(doc.activeElement) }
    file.focus()
    field.isConnected = false
    focus.restore(field)
    expect(at).toEqual([null])
  })
  it('takes focus off a menubar button when there is no query to return to', () => {
    const { doc, file, field, editor, focus } = setup(0)
    file.focus()
    focus.restore(undefined)
    expect([doc.activeElement, editor.focusCalls]).toEqual([null, 0])
    // Focus anywhere else stays where it is.
    field.focus()
    focus.restore(undefined)
    expect(doc.activeElement).toBe(field)
  })
  it('does not raise a popped-out query window or focus SQL documents from SSIS Studio on fallback restore', () => {
    const doc = fakeDocument(), body = new FakeElement(doc, 'body')
    const popDoc = fakeDocument()
    const mainWin = { closed: false, document: Object.assign(doc, { body, querySelector: () => null, querySelectorAll: () => [], hasFocus: () => true }) }
    const popWin = { closed: false, document: Object.assign(popDoc, { hasFocus: () => false }) }
    Object.assign(doc, { defaultView: mainWin })
    Object.assign(popDoc, { defaultView: popWin })
    vi.stubGlobal('HTMLElement', FakeElement)
    vi.stubGlobal('document', mainWin.document)
    const file = new FakeElement(doc, 'button', { attributes: { 'data-menu': 'file' } })
    body.append(new FakeElement(doc, 'nav', { className: 'title-bar-menus' }).append(file))
    const mainEditorNode = new FakeElement(doc, 'div')
    const popEditorNode = new FakeElement(popDoc, 'div')
    let editorNode: FakeElement = popEditorNode
    const focusActive = vi.fn()
    const documents = {
      getSnapshot: () => ({ documents: [{ id: 'q1' }], activeId: 'q1' }),
      focusActive,
      editorOf: () => ({ getContainerDomNode: () => editorNode })
    }
    const activeSpy = vi.spyOn(windows, 'active').mockReturnValue(mainWin as unknown as Window)
    const wsSpy = vi.spyOn(windows, 'workspaceOf')
    let mainWs: 'sql' | 'ssis' = 'sql'
    const clearWs = windows.setMainWorkspace(() => mainWs)
    wsSpy.mockImplementation(() => mainWs)
    try {
      // Popped-out query editor in another window: fallback does not call focusActive().
      const focus = domFocusAdapter(documents as unknown as Parameters<typeof domFocusAdapter>[0])
      file.focus()
      focus.restore(undefined)
      expect(focusActive).not.toHaveBeenCalled()
      expect(doc.activeElement).toBeNull()

      // Same-window SQL editor, but Main is in SSIS Studio: fallback does not focus SQL documents.
      editorNode = mainEditorNode
      mainWs = 'ssis'
      file.focus()
      focus.restore(undefined)
      expect(focusActive).not.toHaveBeenCalled()
      expect(doc.activeElement).toBeNull()

      // Same-window SQL editor in SQL Workbench, but isActiveInWindow returns false (e.g. non-Monaco popped-out doc): suppressed.
      mainWs = 'sql'
      const guarded = domFocusAdapter(documents as unknown as Parameters<typeof domFocusAdapter>[0], () => false)
      file.focus()
      guarded.restore(undefined)
      expect(focusActive).not.toHaveBeenCalled()
      expect(doc.activeElement).toBeNull()

      // When in SQL Workbench and in the same window, fallback focuses the active SQL document.
      const allowed = domFocusAdapter(documents as unknown as Parameters<typeof domFocusAdapter>[0], () => true)
      file.focus()
      allowed.restore(undefined)
      expect(focusActive).toHaveBeenCalledTimes(1)
    } finally {
      clearWs.dispose()
      wsSpy.mockRestore()
      activeSpy.mockRestore()
    }
  })
})

describe('focusWhenDrawn', () => {
  /** A document's control, the palette's input, a menu item and a dialog's field, and the frames waiting to run. */
  function page() {
    const doc = fakeDocument(), body = new FakeElement(doc, 'body')
    const control = new FakeElement(doc, 'button', { attributes: { 'data-activity-focus': '' } }), palette = new FakeElement(doc, 'input', { attributes: { role: 'combobox' } })
    const item = new FakeElement(doc, 'div', { attributes: { role: 'menuitem' } }), menubar = new FakeElement(doc, 'button', { attributes: { 'data-menu': 'view' } })
    const field = new FakeElement(doc, 'input'), dialog = new FakeElement(doc, 'form', { attributes: { 'aria-modal': 'true' } }).append(field)
    body.append(control, new FakeElement(doc, 'div', { className: 'quick-input' }).append(palette), new FakeElement(doc, 'div', { className: 'menu-layer' }).append(item),
      new FakeElement(doc, 'nav', { className: 'title-bar-menus' }).append(menubar))
    let modal: FakeElement | null = null
    vi.stubGlobal('document', Object.assign(doc, { body, querySelector: (selector: string) => selector === '[aria-modal="true"]' ? modal : body.querySelector(selector), querySelectorAll: (selector: string) => selector === '[aria-modal="true"]' && modal ? [modal] : [] }))
    const frames: (() => void)[] = []
    const later = (options?: { preserveUserInput?: boolean }) => focusWhenDrawn(callback => frames.push(callback), () => control.focus(), options)
    const drawn = () => { for (const frame of frames.splice(0)) frame() }
    return { doc, control, palette, item, menubar, field, later, drawn, openDialog: () => { modal = dialog; field.focus() } }
  }
  it('focuses the document once drawn, from wherever focus was', () => {
    const { doc, control, field, later, drawn } = page()
    later()
    expect(control.focusCalls).toBe(0)
    drawn()
    expect(doc.activeElement).toBe(control)
    // A plain field outside any dialog holds nothing.
    field.focus()
    later(); drawn()
    expect(doc.activeElement).toBe(control)
  })
  it('leaves focus in the palette, a menu or a dialog that took it before the frame came', () => {
    // F1 just after View › Activity Monitor: a throttled frame came after the palette opened, and moving focus closed it.
    const { doc, control, palette, item, menubar, field, later, drawn, openDialog } = page()
    for (const holder of [palette, item, menubar]) {
      later()
      holder.focus()
      drawn()
      expect(doc.activeElement).toBe(holder)
    }
    later()
    openDialog()
    drawn()
    expect([doc.activeElement, control.focusCalls]).toEqual([field, 0])
  })
  it('lets a Connect focus request yield to newer input, including input in a popout', () => {
    const { doc, control, field, later, drawn } = page()
    const input = new EventTarget()
    const view = { closed: false, document: { ...doc, hasFocus: () => false },
      addEventListener: (type: string, listener: EventListener) => input.addEventListener(type, listener),
      removeEventListener: (type: string, listener: EventListener) => input.removeEventListener(type, listener) }
    const registered = windows.add(view as unknown as Window)
    try {
      // Dialog cleanup can restore an editor automatically; without newer input the requested focus still transfers.
      later({ preserveUserInput: true })
      field.focus()
      drawn()
      expect(doc.activeElement).toBe(control)
      for (const type of ['pointerdown', 'keydown']) {
        later({ preserveUserInput: true })
        field.focus()
        input.dispatchEvent(new Event(type))
        drawn()
        expect(doc.activeElement).toBe(field)
      }
      expect(control.focusCalls).toBe(1)
    } finally { registered.dispose() }
  })
})

describe('deferred focus in the workbench', () => {
  it('goes only through focusWhenDrawn, so no document takes focus from the palette, a menu or a dialog', () => {
    // A document service that focused itself through nextFrame and modalOpen alone pulled focus out of the palette.
    const source = readFileSync(new URL('../src/renderer/src/core/workbench.ts', import.meta.url), 'utf8')
    expect(source.match(/nextFrame\(\(\) =>[^\n]*/g) ?? []).toEqual([])
    // A pending pin, Join or group-focus frame must go through focusWhenDrawn so a newly opened quick input stays in control.
    const groups = readFileSync(new URL('../src/renderer/src/editor-groups/EditorArea.tsx', import.meta.url), 'utf8')
    expect(groups.match(/requestAnimationFrame\([^\n]*focus/g) ?? []).toEqual([])
    const files = readFileSync(new URL('../src/renderer/src/contributions/files.ts', import.meta.url), 'utf8')
    expect(files.match(/nextFrame\(\(\) =>[^\n]*focus/g) ?? []).toEqual([])
  })
})

describe('focus returned by dialogs', () => {
  /** An element in a window, recording who took focus. */
  function element(view: { closed: boolean; focus(): void }, log: string[], name: string) {
    return { nodeType: 1, isConnected: true, closest: () => null, focus: () => { log.push(name) }, ownerDocument: { defaultView: view } }
  }
  it('takes the focused element of the window the user is in, and gives focus back there, bringing a popout forward', () => {
    const log: string[] = []
    const main = { closed: false, focus: () => { log.push('main window') } }, popout = { closed: false, focus: () => { log.push('popout window') } }
    const grid = element(popout, log, 'grid'), editor = element(main, log, 'editor')
    expect(focusToReturn({ activeElement: () => grid as unknown as Element })).toBe(grid)
    expect(focusToReturn({ activeElement: () => null })).toBeNull()
    returnFocusTo(grid as unknown as HTMLElement, main as unknown as Window)
    returnFocusTo(editor as unknown as HTMLElement, main as unknown as Window)
    expect(log).toEqual(['popout window', 'grid', 'editor'])
    // Gone with its window: nothing to give focus to.
    returnFocusTo({ ...grid, isConnected: false } as unknown as HTMLElement, main as unknown as Window)
    expect(log).toHaveLength(3)
  })
})

describe('cross-realm isNode', () => {
  it('accepts cross-realm element and text nodes while rejecting non-nodes', () => {
    expect(isNode({ nodeType: 1, contains: () => false })).toBe(true)
    expect(isNode({ nodeType: 3, contains: () => false })).toBe(true)
    expect(isNode(null)).toBe(false)
    expect(isNode(undefined)).toBe(false)
    expect(isNode({})).toBe(false)
    expect(isNode({ nodeType: 1 })).toBe(false)
    const workbench = readFileSync(new URL('../src/renderer/src/core/workbench.ts', import.meta.url), 'utf8')
    expect(workbench).toMatch(/editorContains: target => \{\s+if \(!isNode\(target\)\) return false\s+const element = target\.nodeType === 1/)
  })
})

describe('focusWindowOf', () => {
  it('foregrounds an unfocused or non-active open window and skips active focused or closed ones', () => {
    const calls: string[] = []
    const makeView = (name: string, options: { focused?: boolean; closed?: boolean } = {}) => ({
      closed: options.closed ?? false,
      focus: () => { calls.push(name) },
      document: { hasFocus: () => options.focused ?? false }
    }) as unknown as Window
    const main = makeView('main', { focused: true })
    const popout = makeView('popout', { focused: false })
    const closed = makeView('closed', { closed: true })
    const registry = { active: () => main }

    focusWindowOf({ ownerDocument: { defaultView: main } } as unknown as Node, registry)
    expect(calls).toEqual([])

    focusWindowOf({ ownerDocument: { defaultView: popout } } as unknown as Node, registry)
    expect(calls).toEqual(['popout'])

    focusWindowOf({ ownerDocument: { defaultView: closed } } as unknown as Node, registry)
    expect(calls).toEqual(['popout'])

    const unfocusedMain = makeView('unfocusedMain', { focused: false })
    focusWindowOf({ ownerDocument: { defaultView: unfocusedMain } } as unknown as Node, { active: () => unfocusedMain })
    expect(calls).toEqual(['popout', 'unfocusedMain'])

    focusWindowOf(null, registry)
    expect(calls).toEqual(['popout', 'unfocusedMain'])

    // Document nodes (nodeType === 9, ownerDocument === null) resolve via defaultView.
    const popDoc = { nodeType: 9, ownerDocument: null, defaultView: popout } as unknown as Document
    focusWindowOf(popDoc, registry)
    expect(calls).toEqual(['popout', 'unfocusedMain', 'popout'])
  })
})

describe('focusFirst', () => {
  it('tries the candidates in their order and passes over what cannot take focus', () => {
    const calls: string[] = [], doc: { activeElement: unknown } = { activeElement: null }
    const element = (name: string, focusable: boolean) => ({ isConnected: true, ownerDocument: doc, closest: () => null, focus() { calls.push(name); if (focusable) doc.activeElement = this } }) as unknown as HTMLElement
    const pane = element('pane', false), hidden = element('hidden', false)
    expect(focusFirst([pane, hidden, element('button', true), element('later', true)])).toBe(true)
    expect(calls).toEqual(['pane', 'hidden', 'button'])
    expect(focusFirst([])).toBe(false)
  })
})
