// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DocumentFrameView, DocumentHeader, type HeaderVerb } from '../src/renderer/src/kit/DocumentFrame'
import { ObjectInspectorFrameView } from '../src/renderer/src/kit/ObjectInspectorFrame'
import { dropDisabledFocus } from './fixtures/focus'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLElement, root: Root
beforeEach(() => { host = document.body.appendChild(document.createElement('div')); root = createRoot(host) })
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren() })

const verb = (command: string, index: number, more: Partial<HeaderVerb> = {}): HeaderVerb => ({ key: `${command}-${index}`, command: command as HeaderVerb['command'], label: command, title: command, disabled: false, run: () => {}, ...more })
const refresh = (disabled = false) => verb('databaseProperties.refresh', 0, { disabled }), apply = (disabled = false) => verb('databaseProperties.apply', 1, { emphasis: 'primary', disabled })
const stop = (run = () => {}) => verb('databaseProperties.stop', 0, { emphasis: 'danger', run })
const draw = (verbs: readonly HeaderVerb[]) => act(async () => root.render(createElement(DocumentHeader, { id: 'd', title: 'AppData', verbs, tools: createElement('button', { className: 'document-verb', id: 'tool' }, 'Vitals') })))
const button = (command: string) => host.querySelector<HTMLButtonElement>(`[data-command="${command}"]`)!
const focused = () => (document.activeElement as HTMLElement | null)?.dataset.command

describe('focus in a header whose buttons change for a run', () => {
  it('goes to Stop as the run starts, and to the primary button once it ends, turned off or not', async () => {
    await draw([refresh(), apply()])
    act(() => button('databaseProperties.apply').focus())
    await draw([stop()])
    expect(focused()).toBe('databaseProperties.stop')
    // Apply reads the database again, and then has nothing left to apply: it keeps the focus through both.
    await draw([refresh(true), apply(true)])
    expect(focused()).toBe('databaseProperties.apply')
    expect(button('databaseProperties.apply').disabled).toBe(false)
    expect(button('databaseProperties.apply').getAttribute('aria-disabled')).toBe('true')
    await draw([refresh(), apply(true)])
    expect(focused()).toBe('databaseProperties.apply')
    act(() => button('databaseProperties.refresh').focus())
    expect(button('databaseProperties.apply').disabled).toBe(true)
  })
  it('stays with a button that is only drawn in another place', async () => {
    await draw([refresh(), apply()])
    act(() => button('databaseProperties.refresh').focus())
    await draw([stop(), { ...refresh(), key: 'databaseProperties.refresh-1' }])
    expect(focused()).toBe('databaseProperties.refresh')
  })
  it('goes to the primary button after a run on a page with tabs too, not to the selected tab', async () => {
    const page = (verbs: readonly HeaderVerb[]) => act(async () => root.render(createElement(ObjectInspectorFrameView, { id: 'd', title: 'Orders', verbs, tabs: [{ id: 'overview', title: 'Overview', layout: 'flow', content: 'Rows' }], activeTab: 'overview', onSelectTab: () => {} })))
    await page([refresh(), apply()])
    act(() => button('databaseProperties.apply').focus())
    await page([stop()])
    expect(focused()).toBe('databaseProperties.stop')
    await page([refresh(true), apply(true)])
    expect(focused()).toBe('databaseProperties.apply')
    await page([refresh(), apply(true)])
    expect(focused()).toBe('databaseProperties.apply')
  })
  it('leaves someone who is elsewhere there', async () => {
    const field = document.body.appendChild(document.createElement('input'))
    await draw([refresh(), apply()])
    act(() => { button('databaseProperties.apply').focus(); field.focus() })
    await draw([stop()])
    expect(document.activeElement).toBe(field)
    act(() => host.querySelector<HTMLElement>('#tool')!.focus())
    await draw([refresh(), apply()])
    expect(document.activeElement?.id).toBe('tool')
  })
  it('does not press Stop with the Enter that is still down from the button before it', async () => {
    await draw([stop(vi.fn())])
    const press = (repeat: boolean) => { const event = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true }); button('databaseProperties.stop').dispatchEvent(event); return event.defaultPrevented }
    expect(press(true)).toBe(true)
    expect(press(false)).toBe(false)
  })
})

describe('focus in a page that turns its fields off for a run', () => {
  const ok = (disabled = false) => verb('newDatabase.ok', 0, { emphasis: 'primary', disabled })
  const page = (busy: boolean, verbs: readonly HeaderVerb[] = []) => act(async () => root.render(createElement(DocumentFrameView, { id: 'd', title: 'New Database', verbs, children: createElement('input', { id: 'name', disabled: busy }) })))
  /** Enter in the name starts the run, whose Stop is then the only button. */
  const run = async () => {
    await page(false, [ok()])
    const field = host.querySelector<HTMLInputElement>('#name')!
    act(() => field.focus())
    await page(true, [stop()])
    return field
  }
  it('is on Stop during a run begun in a field, and goes back to the field after it, however the buttons change back', async () => {
    let field = await run()
    expect(focused()).toBe('databaseProperties.stop')
    await page(false, [ok()])
    expect(document.activeElement).toBe(field)
    // OK is back before the fields are.
    field = await run()
    await page(true, [ok(true)])
    await page(true, [ok()])
    await page(false, [ok()])
    expect(document.activeElement).toBe(field)
  })
  it('leaves someone who goes elsewhere from that Stop there', async () => {
    await run()
    const other = document.body.appendChild(document.createElement('input'))
    act(() => other.focus())
    await page(false, [ok()])
    expect(document.activeElement).toBe(other)
  })
  it('goes back to the field once it is on again', async () => {
    await page(false)
    const field = host.querySelector<HTMLInputElement>('#name')!
    act(() => field.focus())
    await page(true)
    act(() => { dropDisabledFocus() })
    expect(document.activeElement).toBe(document.body)
    await page(false)
    expect(document.activeElement).toBe(field)
  })
})
