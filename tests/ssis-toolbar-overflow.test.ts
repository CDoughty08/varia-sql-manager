// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fitToolbar, overflowFigure, overflowMenuItem } from '../src/renderer/src/ssis-studio/ToolbarOverflow'

/** A toolbar `width` wide (its data-width) whose children are each `itemWidth` wide unless styled narrower; a folded child takes no width. */
function toolbar(width: number, html: string, itemWidth = 100): HTMLElement {
  const bar = document.createElement('div')
  bar.setAttribute('role', 'toolbar')
  bar.innerHTML = html
  document.body.append(bar)
  bar.dataset.width = String(width)
  Object.defineProperty(bar, 'clientWidth', { get: () => Number(bar.dataset.width) })
  const shown = (child: Element) => !child.hasAttribute('data-overflowed') && (child as HTMLElement).style.display !== 'none'
  // A probe or the More actions button has its own width; every other child is itemWidth. As in a real toolbar, scrollWidth
  // is never below clientWidth (a flexible spacer fills any room), which an allowance added to it would always exceed.
  Object.defineProperty(bar, 'scrollWidth', { get: () => Math.max(Number(bar.dataset.width), [...bar.children].filter(shown).reduce((sum, child) => sum + (Number.parseFloat((child as HTMLElement).style.width) || itemWidth), 0)) })
  return bar
}

describe('SSIS toolbar overflow', () => {
  it('folds marked buttons, last first, until the rest fit with room for More actions', () => {
    const bar = toolbar(320, '<button data-overflow-item>A</button><select></select><button data-overflow-item>B</button><button data-overflow-item>C</button>')
    expect(fitToolbar(bar).map(item => item.textContent)).toEqual(['B', 'C'])
    expect(bar.querySelectorAll('[data-overflowed]')).toHaveLength(2)
  })

  it('folds nothing, and unfolds everything, once the toolbar fits', () => {
    const bar = toolbar(320, '<button data-overflow-item>A</button><button data-overflow-item>B</button><button data-overflow-item>C</button><button data-overflow-item>D</button>')
    expect(fitToolbar(bar)).toHaveLength(2)
    bar.dataset.width = '400'
    expect(fitToolbar(bar)).toEqual([])
    expect(bar.querySelectorAll('[data-overflowed]')).toHaveLength(0)
  })

  // A flexible spacer keeps the toolbar's content exactly as wide as the toolbar; that is not overflow.
  it('folds nothing when the content exactly fills the toolbar', () => {
    const bar = toolbar(400, '<button data-overflow-item>A</button><button data-overflow-item>B</button><div class="spacer"></div><button data-overflow-item>C</button>', 100)
    expect(fitToolbar(bar)).toEqual([])
    expect(bar.querySelectorAll('span')).toHaveLength(0)
  })

  it('keeps the end padding, which scrollWidth says nothing about', () => {
    const bar = toolbar(400, '<button data-overflow-item>A</button><button data-overflow-item>B</button><span data-overflow-trigger style="display: contents"><button style="width: 30px">More</button></span><span style="position: absolute">For screen readers</span>', 100)
    const place = (element: Element, right: () => number) => { element.getBoundingClientRect = () => ({ right: right() }) as DOMRect }
    const [first, last, more] = bar.querySelectorAll('button')
    bar.style.paddingRight = '12px'
    place(bar, () => Number(bar.dataset.width))
    place(first!, () => 280)
    place(last!, () => last!.hasAttribute('data-overflowed') ? 0 : 390)
    place(more!, () => last!.hasAttribute('data-overflowed') ? 320 : more!.style.display === 'none' ? 0 : 430)
    place(bar.lastElementChild!, () => 1000)
    expect(fitToolbar(bar).map(item => item.textContent)).toEqual(['B'])
    bar.dataset.width = '402'
    expect(fitToolbar(bar)).toEqual([])
    last!.style.marginRight = '4px'
    expect(fitToolbar(bar).map(item => item.textContent)).toEqual(['B'])
  })

  it('counts the More actions button it always has', () => {
    const bar = toolbar(200, '<button data-overflow-item>A</button><button data-overflow-item>B</button><span data-overflow-trigger style="width: 30px"><button>More</button></span>')
    expect(fitToolbar(bar, true).map(item => item.textContent)).toEqual(['B'])
  })

  it('takes a text with room for less than a word away before any button folds', () => {
    const bar = toolbar(300, '<strong>Name</strong><span data-overflow-text>Execute SQL Task</span><button data-overflow-item>A</button><button data-overflow-item>B</button>')
    const text = bar.querySelector<HTMLElement>('[data-overflow-text]')!
    let room = 20, needs = 90
    Object.defineProperties(text, { clientWidth: { get: () => room }, scrollWidth: { get: () => needs } })
    expect(fitToolbar(bar)).toEqual([])
    expect(text.hasAttribute('data-overflowed')).toBe(true)
    // Cut short, or a short word that fits, it stays.
    bar.dataset.width = '400'
    for (const [width, content] of [[60, 90], [30, 30]] as const) {
      room = width
      needs = content
      expect(fitToolbar(bar)).toEqual([])
      expect(text.hasAttribute('data-overflowed')).toBe(false)
    }
  })

  it('takes a text that is cut to less than a word away once every button is folded', () => {
    const bar = toolbar(150, '<span data-overflow-text>Total</span><span data-overflow-text>Rows</span><button data-overflow-item>A</button>')
    const texts = [...bar.querySelectorAll<HTMLElement>('[data-overflow-text]')]
    // Whole while a button is shown, then the second one gives way.
    const room = (index: number) => bar.querySelector('button')!.hasAttribute('data-overflowed') && index === 1 ? 20 : 100
    texts.forEach((text, index) => { Object.defineProperty(text, 'clientWidth', { get: () => room(index) }); Object.defineProperty(text, 'scrollWidth', { get: () => 100 }) })
    fitToolbar(bar)
    expect(texts.map(text => text.hasAttribute('data-overflowed'))).toEqual([false, true])
    // A narrow button has room where the text was.
    bar.dataset.width = '180'
    bar.querySelector<HTMLElement>('button')!.style.width = '40px'
    texts[1]!.style.width = '60px'
    expect(fitToolbar(bar)).toEqual([])
    expect(texts.map(text => text.hasAttribute('data-overflowed'))).toEqual([false, true])
  })

  it('shows a figure whole or not at all, the last one going first', () => {
    const bar = toolbar(300, ['Total: 22ms', 'Critical Path: 22ms (96%)', 'Peak Parallelism: 2x'].map(text => `<span>${text}</span>`).join(''))
    const figures = [...bar.querySelectorAll<HTMLElement>('span')]
    for (const figure of figures) for (const [name, value] of Object.entries(overflowFigure)) figure.setAttribute(name, value)
    // Every figure that goes gives its room to the ones left, which share it.
    let room = 330
    const shown = () => figures.filter(figure => !figure.hasAttribute('data-overflowed'))
    for (const figure of figures) Object.defineProperties(figure, { clientWidth: { get: () => Math.min(120, Math.floor(room / shown().length)) }, scrollWidth: { get: () => 120 } })
    fitToolbar(bar)
    expect(shown().map(figure => figure.textContent)).toEqual(['Total: 22ms', 'Critical Path: 22ms (96%)'])
    room = 200
    fitToolbar(bar)
    expect(shown().map(figure => figure.textContent)).toEqual(['Total: 22ms'])
    room = 360
    fitToolbar(bar)
    expect(shown()).toHaveLength(3)
  })

  it('takes labels away a step at a time before it folds a button', () => {
    const bar = toolbar(500, '<b data-overflow-label="2">Stop</b><button data-overflow-item>A</button><b data-overflow-label="1">Output</b><b data-overflow-label="1">Problems</b><button data-overflow-item>B</button>')
    const gone = () => [...bar.querySelectorAll('[data-overflowed]')].map(item => item.textContent)
    expect(fitToolbar(bar)).toEqual([])
    expect(gone()).toEqual([])
    bar.dataset.width = '480'
    expect(fitToolbar(bar)).toEqual([])
    expect(gone()).toEqual(['Output', 'Problems'])
    bar.dataset.width = '200'
    expect(fitToolbar(bar)).toEqual([])
    expect(gone()).toEqual(['Stop', 'Output', 'Problems'])
    bar.dataset.width = '150'
    expect(fitToolbar(bar).map(item => item.textContent)).toEqual(['B'])
    bar.dataset.width = '500'
    expect(fitToolbar(bar)).toEqual([])
    expect(gone()).toEqual([])
  })

  it('takes the last labels only once every button is folded, which gives the buttons their place back', () => {
    const bar = toolbar(400, '<b data-overflow-label="last">Succeeded</b><i data-overflow-text="whole" style="width: 60px">95ms</i><button data-overflow-item>A</button><button data-overflow-item>B</button>')
    const label = bar.querySelector('b')!, time = bar.querySelector('i')!
    // The style sheet lets the time shrink only while every button is folded.
    let room = 60
    Object.defineProperties(time, { clientWidth: { get: () => label.hasAttribute('data-overflowed') || bar.querySelector('button:not([data-overflowed])') ? 60 : room }, scrollWidth: { get: () => 60 } })
    const gone = () => [...bar.querySelectorAll('[data-overflowed]')].map(item => item.textContent)
    const at = (width: number) => { bar.dataset.width = String(width); fitToolbar(bar); return gone() }
    expect(at(360)).toEqual([])
    expect(at(300)).toEqual(['B'])
    expect(at(195)).toEqual(['A', 'B'])
    // Nothing is left to fold.
    expect(at(180)).toEqual(['Succeeded', 'A', 'B'])
    // Without a wide label there is room for a button again.
    label.style.width = '180px'
    expect(at(200)).toEqual(['Succeeded', 'B'])
    // The time would be cut, though the bar itself has room.
    room = 50
    label.style.width = '100px'
    expect(at(195)).toEqual(['Succeeded', 'B'])
  })

  it('turns a row of choices into its list once every button is folded, which gives the buttons their place back', () => {
    const bar = toolbar(600, '<span data-overflow-choice style="width: 340px"><button aria-selected="true">All</button></span><select></select><button data-overflow-item>Copy</button><button data-overflow-item>Clear</button>')
    const choice = bar.querySelector('[data-overflow-choice]')!, list = bar.querySelector('select')!
    // The style sheet shows the list exactly where the row is gone.
    Object.defineProperty(list, 'style', { get: () => choice.hasAttribute('data-overflowed') ? {} : { display: 'none' } })
    expect(fitToolbar(bar)).toEqual([])
    bar.dataset.width = '400'
    expect(fitToolbar(bar).map(item => item.textContent)).toEqual(['Copy', 'Clear'])
    expect(choice.hasAttribute('data-overflowed')).toBe(false)
    bar.dataset.width = '350'
    expect(fitToolbar(bar)).toEqual([])
    expect(choice.hasAttribute('data-overflowed')).toBe(true)
    bar.dataset.width = '240'
    expect(fitToolbar(bar).map(item => item.textContent)).toEqual(['Clear'])
    bar.dataset.width = '600'
    fitToolbar(bar)
    expect(choice.hasAttribute('data-overflowed')).toBe(false)
  })

  it('turns a row of choices into its list before it folds the main button', () => {
    const bar = toolbar(600, '<span data-overflow-choice style="width: 340px"><button aria-selected="true">All</button></span><select></select><button data-overflow-item="main">Validate</button><button data-overflow-item>Clear</button>')
    const choice = bar.querySelector('[data-overflow-choice]')!, list = bar.querySelector('select')!
    Object.defineProperty(list, 'style', { get: () => choice.hasAttribute('data-overflowed') ? {} : { display: 'none' } })
    expect(fitToolbar(bar)).toEqual([])
    bar.dataset.width = '480'
    expect(fitToolbar(bar).map(item => item.textContent)).toEqual(['Clear'])
    expect(choice.hasAttribute('data-overflowed')).toBe(false)
    // The row alone would fit here, without the main button.
    for (const width of ['400', '240']) {
      bar.dataset.width = width
      expect(fitToolbar(bar).map(item => item.textContent), width).not.toContain('Validate')
      expect(choice.hasAttribute('data-overflowed')).toBe(true)
    }
  })

  it('never folds unmarked content', () => {
    const bar = toolbar(100, '<select></select><input><button>Save</button>')
    expect(fitToolbar(bar)).toEqual([])
  })

  it('reads a folded button and clicks it from the menu', () => {
    const bar = toolbar(100, '<button data-overflow-item aria-label="Timeline" aria-pressed="true" title="Toggle the timeline"><span class="codicon" data-icon="graph"></span><span>Timeline</span></button>')
    const button = bar.querySelector('button')!
    const click = vi.fn()
    button.addEventListener('click', click)
    const item = overflowMenuItem(button, 0)
    expect(item).toMatchObject({ label: 'Timeline', icon: 'graph', checked: true, disabled: false, title: 'Toggle the timeline' })
    item.onSelect()
    expect(click).toHaveBeenCalledOnce()
  })

  it('reads a folded checkbox label as a toggle', () => {
    const bar = toolbar(100, '<label data-overflow-item><input type="checkbox" checked disabled><span>Package Params</span></label>')
    expect(overflowMenuItem(bar.querySelector('label')!, 0)).toMatchObject({ label: 'Package Params', checked: true, disabled: true, icon: undefined })
  })
})

describe('SSIS toolbar overflow menu', () => {
  const proto = HTMLElement.prototype
  const saved = { client: Object.getOwnPropertyDescriptor(proto, 'clientWidth'), scroll: Object.getOwnPropertyDescriptor(proto, 'scrollWidth') }
  // Buttons are 100 wide, More actions (or the probe standing in for it) 30. The toolbar is wide enough for its first
  // button and More actions only, so a marked control folds. Set on the prototype: the fit runs before a parent's ref
  // callback could size the toolbar.
  let barWidth = 150
  beforeEach(() => {
    barWidth = 150
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const isBar = (element: HTMLElement) => element.getAttribute('role') === 'toolbar'
    Object.defineProperty(proto, 'clientWidth', { configurable: true, get(this: HTMLElement) { return isBar(this) ? barWidth : 0 } })
    Object.defineProperty(proto, 'scrollWidth', { configurable: true, get(this: HTMLElement) {
      if (!isBar(this)) return 0
      const small = (child: HTMLElement) => child.matches('.ssis-toolbar-overflow > *')
      const shown = [...this.querySelectorAll<HTMLElement>(':scope > button, :scope > label, :scope > [data-overflow-choice], .ssis-toolbar-overflow > *')].filter(child => !child.closest('[data-overflowed]') && child.style.display !== 'none')
      return Math.max(barWidth, shown.reduce((sum, child) => sum + (small(child) ? 30 : 100), 0))
    } })
  })
  afterEach(() => {
    if (saved.client) Object.defineProperty(proto, 'clientWidth', saved.client); else delete (proto as { clientWidth?: number }).clientWidth
    if (saved.scroll) Object.defineProperty(proto, 'scrollWidth', saved.scroll); else delete (proto as { scrollWidth?: number }).scrollWidth
    document.body.replaceChildren()
  })

  async function mount(toggle: (on: boolean, flip: () => void) => unknown, after?: unknown) {
    const { act, createElement, useState } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { default: ToolbarOverflow } = await import('../src/renderer/src/ssis-studio/ToolbarOverflow')
    function Bar() {
      const [on, setOn] = useState(false)
      return createElement('div', { role: 'toolbar' }, createElement('button', { type: 'button' }, 'Run'), toggle(on, () => setOn(value => !value)) as never, createElement(ToolbarOverflow), (after ?? null) as never)
    }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(Bar)) })
    const more = () => host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!
    const entry = () => document.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')!
    return { act, host, more, entry, unmount: () => act(async () => { root.unmount() }) }
  }

  // The menu read folded buttons during render, before the toolbar's new state reached them, so a toggle chosen from it
  // still showed its old state when the menu opened again.
  it('shows a folded toggle button in the state it was just set to', async () => {
    const { createElement } = await import('react')
    const { act, more, entry, unmount } = await mount((on, flip) => createElement('button', { type: 'button', 'data-overflow-item': '', 'aria-label': 'Timeline', 'aria-pressed': on, onClick: flip }, 'Timeline'))
    await act(async () => { more().click() })
    expect(entry().getAttribute('aria-checked')).toBe('false')
    await act(async () => { entry().click() })
    await act(async () => { more().click() })
    expect(entry().getAttribute('aria-checked')).toBe('true')
    await unmount()
  })

  // React sets a controlled checkbox's checked property, never its attribute, so no attribute mutation reports it.
  it('shows a folded checkbox toggle in the state it was just set to', async () => {
    const { createElement } = await import('react')
    const { act, more, entry, unmount } = await mount((on, flip) => createElement('label', { 'data-overflow-item': '' },
      createElement('input', { type: 'checkbox', checked: on, onChange: flip }), createElement('span', null, 'Package Params')))
    await act(async () => { more().click() })
    expect(entry().getAttribute('aria-checked')).toBe('false')
    await act(async () => { entry().click() })
    await act(async () => { more().click() })
    expect(entry().getAttribute('aria-checked')).toBe('true')
    await unmount()
  })
  // Choosing a folded Delete Handler removes it, the row fits again and More actions goes away while it holds focus;
  // focus went to the removed button, so it fell to the page.
  it('keeps focus in the toolbar when the chosen item removes itself', async () => {
    const { createElement } = await import('react')
    const { act, more, unmount } = await mount((on, flip) => on
      ? createElement('button', { type: 'button', 'aria-label': 'Create Handler' }, 'Create')
      : createElement('button', { type: 'button', 'data-overflow-item': '', 'aria-label': 'Delete Handler', onClick: flip }, 'Delete'))
    await act(async () => { more().click() })
    await act(async () => { document.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click() })
    expect(more()).toBeNull()
    // React reuses the folded button's node for Create; it must not stay folded.
    expect(document.querySelector('[data-overflowed]')).toBeNull()
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Create Handler')
    await unmount()
  })

  // The Timeline's tooltips change ten times a second during a run, and each fit measures the whole toolbar.
  it('does not fit again for a tooltip, unless it is one its menu shows', async () => {
    const { createElement } = await import('react')
    const { act, host, more, unmount } = await mount(() => [createElement('span', { key: 's', title: 'Total: 1s' }, '1s'),
      createElement('button', { key: 'a', type: 'button', 'data-overflow-item': '', title: 'Old' }, 'A')])
    const fits = vi.spyOn(host.querySelector('[role="toolbar"]')!, 'querySelectorAll')
    await act(async () => { host.querySelector('span')!.title = 'Total: 2s' })
    expect(fits).not.toHaveBeenCalled()
    await act(async () => { host.querySelector<HTMLElement>('[data-overflow-item]')!.title = 'New' })
    expect(fits).toHaveBeenCalled()
    fits.mockRestore()
    await act(async () => { more().click() })
    expect(document.querySelector<HTMLElement>('[role="menuitem"]')!.title).toBe('New')
    await unmount()
  })

  it('lists the actions that are only in the menu after the folded ones', async () => {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { default: ToolbarOverflow } = await import('../src/renderer/src/ssis-studio/ToolbarOverflow')
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const chosen = vi.fn()
    const render = (fold: boolean) => act(async () => { root.render(createElement('div', { role: 'toolbar' }, createElement('button', { type: 'button' }, 'Edit'),
      fold ? createElement('button', { type: 'button', 'data-overflow-item': '' }, 'Rename') : null, createElement(ToolbarOverflow, { items: [{ id: 'own', label: 'Copy', onSelect: chosen }] }))) })
    const labels = async () => {
      await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!.click() })
      return [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)
    }
    await render(true)
    expect(await labels()).toEqual(['Rename', 'Copy'])
    await act(async () => { document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[1]!.click() })
    expect(chosen).toHaveBeenCalledOnce()
    await render(false)
    expect(await labels()).toEqual(['Copy'])
    await act(async () => { root.unmount() })
  })

  // The fallback list (every control in the toolbar) came after the unfolded buttons, so focus went to the toolbar's last
  // control (Close) instead of the button just chosen.
  it('returns focus to the button that unfolded, not the toolbar\'s last control', async () => {
    const { createElement } = await import('react')
    const { act, more, unmount } = await mount((on, flip) => createElement('button', { type: 'button', 'data-overflow-item': '', 'aria-label': 'Toggle Properties', 'aria-pressed': on, onClick: () => { barWidth = 400; flip() } }, 'Properties'),
      createElement('button', { type: 'button', 'aria-label': 'Close' }, 'Close'))
    expect(more()).not.toBeNull()
    await act(async () => { more().click() })
    await act(async () => { document.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')!.click() })
    expect(more()).toBeNull()
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Toggle Properties')
    await unmount()
  })

  // With two buttons unfolding, focus went to the last of them rather than the one chosen.
  it('returns focus to the chosen button when several unfold', async () => {
    const { createElement } = await import('react')
    barWidth = 140
    const { act, more, unmount } = await mount((on, flip) => [
      createElement('button', { key: 'p', type: 'button', 'data-overflow-item': '', 'aria-label': 'Toggle Properties', 'aria-pressed': on, onClick: () => { barWidth = 400; flip() } }, 'Properties'),
      createElement('button', { key: 'd', type: 'button', 'data-overflow-item': '', 'aria-label': 'Data Viewers' }, 'Data Viewers')])
    await act(async () => { more().click() })
    await act(async () => { document.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')!.click() })
    expect(more()).toBeNull()
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Toggle Properties')
    await unmount()
  })

  it.each(['tab', 'radio'])('moves focus from the chosen %s to the list that stands in for the row, and back', async role => {
    const { createElement } = await import('react')
    const { default: BarChoice } = await import('../src/renderer/src/ssis-studio/BarChoice')
    const { default: Segmented } = await import('../src/renderer/src/kit/Segmented')
    barWidth = 400
    const choice = { label: 'Output event filters', value: 'errors', onChange: () => {} }
    const options = [{ value: 'all', label: 'All' }, { value: 'errors', label: 'Errors' }]
    const { act, host, unmount } = await mount(() => createElement(BarChoice, { ...choice, options, children: role === 'radio'
      ? createElement(Segmented, { ...choice, id: 'filters', segments: options })
      : options.map(option => createElement('button', { key: option.value, type: 'button', role, 'aria-selected': option.value === choice.value }, option.label)) }))
    const chosen = host.querySelector<HTMLButtonElement>('[aria-selected="true"], [aria-checked="true"]')!, list = host.querySelector('select')!
    const resize = (width: number) => act(async () => { barWidth = width; host.querySelector('button')!.className = `w${width}` })
    chosen.focus()
    await resize(150)
    expect(document.activeElement).toBe(list)
    await resize(400)
    expect(document.activeElement).toBe(chosen)
    await unmount()
  })

  // A refit that folds a different set closes the open menu; focus was inside it, outside the slot, and fell to the page.
  it('keeps keyboard focus on More actions when a refit closes the open menu', async () => {
    const { createElement } = await import('react')
    barWidth = 140
    const { act, host, more, unmount } = await mount(() => [
      createElement('button', { key: 'a', type: 'button', 'data-overflow-item': '', 'aria-label': 'A' }, 'A'),
      createElement('button', { key: 'b', type: 'button', 'data-overflow-item': '', 'aria-label': 'B' }, 'B')])
    await act(async () => { more().click() })
    expect(document.activeElement?.getAttribute('role')).toBe('menuitem')
    barWidth = 240
    await act(async () => { host.querySelector('button')!.className = 'wider' })
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(more())
    await unmount()
  })
})

describe('SSIS toolbar overflow with room and selection', () => {
  const proto = HTMLElement.prototype
  let room = 400
  const observers = new Set<{ readonly targets: Set<Element>; readonly callback: () => void }>()
  beforeEach(() => {
    room = 400
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    // A selection bar: as wide as what it holds, up to the room its parent has.
    const isBar = (element: HTMLElement) => element.hasAttribute('data-overflow-toolbar')
    const content = (bar: HTMLElement) => [...bar.querySelectorAll<HTMLElement>(':scope > button, .ssis-toolbar-overflow > *')]
      .filter(child => !child.closest('[data-overflowed]') && child.style.display !== 'none').reduce((sum, child) => sum + (child.matches('.ssis-toolbar-overflow > *') ? 30 : 100), 0)
    vi.spyOn(proto, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return isBar(this) ? Math.min(room, content(this)) : 0 })
    vi.spyOn(proto, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) { return isBar(this) ? content(this) : 0 })
    vi.stubGlobal('ResizeObserver', class {
      private readonly entry: { readonly targets: Set<Element>; readonly callback: () => void }
      constructor(callback: () => void) { this.entry = { targets: new Set(), callback }; observers.add(this.entry) }
      observe(target: Element) { this.entry.targets.add(target) }
      unobserve(target: Element) { this.entry.targets.delete(target) }
      disconnect() { observers.delete(this.entry) }
    })
  })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); observers.clear(); document.body.replaceChildren() })
  const resized = (target: Element) => { for (const { targets, callback } of [...observers]) if (targets.has(target)) callback() }

  async function mountBar(items?: readonly { readonly id: string; readonly label: string; readonly onSelect: () => void }[]) {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { default: ToolbarOverflow } = await import('../src/renderer/src/ssis-studio/ToolbarOverflow')
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    const render = (selectionKey: string) => act(async () => { root.render(createElement('div', { 'data-overflow-toolbar': '' }, createElement('button', { type: 'button' }, 'Edit'),
      createElement('button', { type: 'button', 'data-overflow-item': '' }, 'Rename'), createElement(ToolbarOverflow, { items, selectionKey }))) })
    await render('a')
    return {
      render, more: () => host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]'), folded: () => host.querySelectorAll('[data-overflowed]').length,
      open: () => act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!.click() }),
      resize: (width: number) => act(async () => { room = width; resized(host) }), unmount: () => act(async () => { root.unmount() })
    }
  }

  // The bar is only as wide as what it holds, so it never resizes itself when there is room again.
  it('unfolds when what holds the bar gets wider', async () => {
    const { resize, folded, more, unmount } = await mountBar()
    expect(folded()).toBe(0)
    await resize(140)
    expect(folded()).toBe(1)
    expect(more()).not.toBeNull()
    await resize(400)
    expect(folded()).toBe(0)
    expect(more()).toBeNull()
    await unmount()
  })

  it('leaves the focus on More actions where it stays after everything unfolds', async () => {
    const { resize, folded, more, unmount } = await mountBar([{ id: 'own', label: 'Copy', onSelect: vi.fn() }])
    await resize(140)
    more()!.focus()
    await resize(400)
    expect(folded()).toBe(0)
    expect(document.activeElement).toBe(more())
    await unmount()
  })

  it('closes the menu when another item is selected', async () => {
    const { open, render, unmount } = await mountBar([{ id: 'own', label: 'Copy', onSelect: vi.fn() }])
    await open()
    await render('a')
    expect(document.querySelector('[role="menu"]')).not.toBeNull()
    await render('b')
    expect(document.querySelector('[role="menu"]')).toBeNull()
    await unmount()
  })
})

describe('SSIS toolbar overflow item labels', () => {
  // A badge follows the text with no space between, which read "Data Viewers2".
  it('separates a count badge from text without an aria-label', () => {
    const bar = toolbar(100, '<button data-overflow-item><span>Data Viewers</span><span class="ssis-sub-tab-count">2</span></button>')
    expect(overflowMenuItem(bar.querySelector('button')!, 0).label).toBe('Data Viewers (2)')
  })
})

describe('SSIS toolbar overflow item ids', () => {
  // A count in the label changes while the menu is open; a key built from it would remount the focused entry.
  it('keys entries by position, not label', () => {
    const bar = toolbar(100, '<button data-overflow-item aria-label="Output"><span class="ssis-sub-tab-count" title="2 errors">2</span></button>')
    const button = bar.querySelector('button')!
    const first = overflowMenuItem(button, 0)
    button.querySelector('span')!.title = '3 errors'
    const second = overflowMenuItem(button, 0)
    expect(first.label).toBe('Output (2 errors)')
    expect(second.label).toBe('Output (3 errors)')
    expect(second.id).toBe(first.id)
  })
})
