// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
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
