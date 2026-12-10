// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fitToolbar, overflowMenuItem } from '../src/renderer/src/ssis-studio/ToolbarOverflow'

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
  // A toolbar wide enough for its first button and More actions only, so the marked control folds. Set on the prototype:
  // the fit runs before a parent's ref callback could size the toolbar.
  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const isBar = (element: HTMLElement) => element.getAttribute('role') === 'toolbar'
    Object.defineProperty(proto, 'clientWidth', { configurable: true, get(this: HTMLElement) { return isBar(this) ? 140 : 0 } })
    Object.defineProperty(proto, 'scrollWidth', { configurable: true, get(this: HTMLElement) {
      if (!isBar(this)) return 0
      const shown = [...this.querySelectorAll<HTMLElement>(':scope > button, :scope > label, [style*="width"]')].filter(child => !child.closest('[data-overflowed]') && child.style.display !== 'none')
      return Math.max(140, shown.length * 100)
    } })
  })
  afterEach(() => {
    if (saved.client) Object.defineProperty(proto, 'clientWidth', saved.client); else delete (proto as { clientWidth?: number }).clientWidth
    if (saved.scroll) Object.defineProperty(proto, 'scrollWidth', saved.scroll); else delete (proto as { scrollWidth?: number }).scrollWidth
    document.body.replaceChildren()
  })

  async function mount(toggle: (on: boolean, flip: () => void) => unknown) {
    const { act, createElement, useState } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { default: ToolbarOverflow } = await import('../src/renderer/src/ssis-studio/ToolbarOverflow')
    function Bar() {
      const [on, setOn] = useState(false)
      return createElement('div', { role: 'toolbar' }, createElement('button', { type: 'button' }, 'Run'), toggle(on, () => setOn(value => !value)) as never, createElement(ToolbarOverflow))
    }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(Bar)) })
    const more = () => host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!
    const entry = () => document.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')!
    return { act, more, entry, unmount: () => act(async () => { root.unmount() }) }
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
