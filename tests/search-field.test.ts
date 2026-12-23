// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs'
import { act, createElement, useState, type KeyboardEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SearchField from '../src/renderer/src/kit/SearchField'
import { stylesheetRules } from './fixtures/css-rules'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

function mount(initial: string, props: { disabled?: boolean; onBlur?: () => void; onKeyDown?: (event: KeyboardEvent) => void } = {}) {
  const outer = vi.fn(), changed = vi.fn()
  function Holder() {
    const [text, setText] = useState(initial)
    return createElement('div', { onKeyDown: (event: KeyboardEvent) => outer(event.key) },
      createElement(SearchField, { label: 'Filter jobs', value: text, onChange: next => { changed(next); setText(next) }, ...props }))
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(createElement(Holder)))
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  const input = host.querySelector('input')!
  return { host, input, outer, changed, clear: () => host.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]'),
    press: (init: KeyboardEventInit) => { const event = new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }); act(() => { input.dispatchEvent(event) }); return event } }
}

describe('SearchField', () => {
  it('is a named search box with the magnifier inside and one clear button while it holds text', () => {
    const view = mount('or')
    expect([view.input.type, view.input.getAttribute('aria-label')]).toEqual(['search', 'Filter jobs'])
    expect(view.host.querySelector('.search-field > [data-icon="search"]')).not.toBeNull()
    expect(view.host.querySelectorAll('button')).toHaveLength(1)
    act(() => view.clear()!.click())
    expect(view.changed.mock.calls).toEqual([['']])
    expect(document.activeElement).toBe(view.input)
    expect(view.clear()).toBeNull()
  })

  it('clears on Escape before the surface around it sees the key, and passes Escape on once empty', () => {
    const view = mount('or')
    expect(view.press({ key: 'Escape' }).defaultPrevented).toBe(true)
    expect(view.input.value).toBe('')
    expect(view.outer).not.toHaveBeenCalled()
    expect(view.press({ key: 'Escape' }).defaultPrevented).toBe(false)
    expect(view.outer.mock.calls).toEqual([['Escape']])
  })

  it('leaves an Escape its owner kept, or that ends a composition, alone', () => {
    const kept = mount('or', { onKeyDown: event => event.preventDefault() })
    kept.press({ key: 'Escape' })
    expect([kept.input.value, kept.outer.mock.calls.length]).toEqual(['or', 1])
    const composing = mount('or')
    composing.press({ key: 'Escape', isComposing: true })
    expect(composing.input.value).toBe('or')
  })

  it('keeps the focus when the clear button is pressed, so text sent on leaving the box is not sent first', () => {
    const left = vi.fn(), view = mount('draft', { onBlur: left })
    act(() => view.input.focus())
    const press = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true })
    act(() => { view.clear()!.dispatchEvent(press) })
    expect(press.defaultPrevented).toBe(true)
    expect(left).not.toHaveBeenCalled()
  })

  it('offers no clear button while disabled', () => {
    expect(mount('or', { disabled: true }).clear()).toBeNull()
  })

  it('is the only search input, so every search box has its height, ring and clear button', () => {
    const root = 'src/renderer/src'
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).map(name => name.replace(/\\/g, '/')).filter(name => name.endsWith('.tsx'))
    expect(files.filter(name => /<input\b(?:(?!\/>)[\s\S])*?type="search"/.test(readFileSync(`${root}/${name}`, 'utf8')))).toEqual(['kit/SearchField.tsx'])
    const rules = stylesheetRules(), value = (selector: string, property: string) => rules.find(rule => rule.selector === selector)?.declarations.find(item => item.property === property)?.value
    expect(value('.search-field', 'height')).toBe('var(--varia-control)')
    expect(value('.search-field', 'font-size')).toBe('var(--varia-size-sm)')
    expect(value('.search-field input::-webkit-search-cancel-button', 'display')).toBe('none')
    expect(value('.search-field > input.ui-field:focus-visible', 'outline')).toBe('none')
  })
})
