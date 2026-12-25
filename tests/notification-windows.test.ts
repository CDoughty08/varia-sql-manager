// @vitest-environment happy-dom
import { Window as HappyWindow } from 'happy-dom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { NotificationService, notificationLimits } from '../src/renderer/src/core/notifications'
import { WindowRegistry } from '../src/renderer/src/core/windows'
import Toasts, { focusToastOwner, toastDocument, watchToastWindow } from '../src/renderer/src/kit/Toasts'
import { manualTimers } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const children: Window[] = []
function popout() {
  const view = new HappyWindow() as unknown as Window
  children.push(view)
  view.document.body.innerHTML = '<div class="popout-root"><div class="popout-window"><button class="popout-dock"></button></div></div>'
  return view
}
afterEach(() => {
  for (const child of children.splice(0)) child.close()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

it('moves toasts between visible workbench windows without needing another focus event, then detaches all listeners', () => {
  const registry = new WindowRegistry(undefined)
  const active = popout(), dialog = popout()
  dialog.document.body.innerHTML = '<div class="dialog-window-root"></div>'
  const editor = registry.add(active, { popoutKind: 'editor' })
  registry.add(dialog)
  vi.spyOn(registry, 'activeDocument').mockReturnValue(active.document)
  const visibility = (view: Window, value: DocumentVisibilityState) => {
    Object.defineProperty(view.document, 'visibilityState', { configurable: true, value })
    view.document.dispatchEvent(new Event('visibilitychange'))
  }
  let mainHidden = false, changeMain = () => {}
  const page = { hidden: () => mainHidden, subscribe: (fn: () => void) => { changeMain = fn; return () => { changeMain = () => {} } } }
  const target = () => toastDocument(registry, document, page)
  const sync = vi.fn(target)
  const dispose = watchToastWindow(registry, page, sync)
  expect(target()).toBe(active.document)
  visibility(active, 'hidden')
  expect(sync.mock.lastCall).toBeDefined()
  expect(sync.mock.results.at(-1)?.value).toBe(document)
  mainHidden = true
  changeMain()
  expect(sync.mock.results.at(-1)?.value).toBe(document)
  const ssis = popout()
  const fallback = registry.add(ssis, { workspace: 'ssis', popoutKind: 'editor' })
  expect(sync.mock.results.at(-1)?.value).toBe(ssis.document)
  visibility(ssis, 'hidden')
  expect(sync.mock.results.at(-1)?.value).toBe(document)
  visibility(ssis, 'visible')
  expect(sync.mock.results.at(-1)?.value).toBe(ssis.document)
  fallback.dispose()
  expect(sync.mock.results.at(-1)?.value).toBe(document)
  sync.mockClear()
  visibility(ssis, 'hidden')
  expect(sync).not.toHaveBeenCalled()
  visibility(active, 'visible')
  expect(sync.mock.results.at(-1)?.value).toBe(active.document)
  dispose()
  sync.mockClear()
  changeMain()
  visibility(active, 'hidden')
  editor.dispose()
  expect(sync).not.toHaveBeenCalled()
})

it.each(['main', 'SSIS popout'])('dismissal in %s with no prior focus never raises the minimized SQL popout', host => {
  const sql = popout()
  const editor = { getContainerDomNode: () => sql.document.body, focus: vi.fn() }
  const owner = host === 'main' ? document : popout().document
  const local = owner.createElement('button')
  local.setAttribute('data-pane-focus', 'selected')
  owner.body.append(local)
  const holder = owner.createElement('div')
  owner.body.append(holder)
  const root = createRoot(holder)
  const notifications = new NotificationService()
  notifications.notify({ severity: 'error', message: 'Save failed.' })
  try {
    act(() => root.render(createElement(Toasts, {
      notifications, snapshot: notifications.getSnapshot(), focusFallback: () => focusToastOwner(owner, editor)
    })))
    const button = holder.querySelector<HTMLButtonElement>('.toast-close')!
    act(() => { button.focus(); button.click() })
    expect(notifications.getSnapshot().visible).toHaveLength(0)
    expect(editor.focus).not.toHaveBeenCalled()
    expect(owner.activeElement).toBe(local)
  } finally { act(() => root.unmount()); notifications.dispose() }
})

it.each(['main', 'SSIS popout'])('Clear all in %s empties the stack and returns focus to where it came from', host => {
  const owner = host === 'main' ? document : popout().document
  const origin = owner.createElement('button')
  owner.body.append(origin)
  const holder = owner.createElement('div')
  owner.body.append(holder)
  const root = createRoot(holder)
  const notifications = new NotificationService()
  const dismissed = vi.fn()
  notifications.notify({ severity: 'warning', message: 'Formatting skipped 2 regions.', onDismiss: dismissed })
  notifications.notify({ severity: 'error', message: 'Save failed.' })
  const render = () => act(() => root.render(createElement(Toasts, { notifications, snapshot: notifications.getSnapshot(), focusFallback: vi.fn() })))
  const stop = notifications.subscribe(render)
  try {
    render()
    expect(holder.querySelector('.toast-stack-count')?.textContent).toBe('2 notifications')
    // Focus arrives in the stack from the button, as Focus Notifications moves it there.
    act(() => { origin.focus(); holder.querySelector<HTMLElement>('.toast:last-of-type')!.focus() })
    const clear = holder.querySelector<HTMLButtonElement>('.toast-clear-all')!
    act(() => { clear.focus(); clear.click() })
    expect(notifications.getSnapshot()).toMatchObject({ visible: [], queued: 0 })
    expect(dismissed).toHaveBeenCalledOnce()
    expect(holder.querySelector('.toast-stack')).toBeNull()
    expect(owner.activeElement).toBe(origin)
  } finally { stop(); act(() => root.unmount()); notifications.dispose() }
})

it.each(['main', 'SSIS popout'])('keeps focus in the stack in %s when the header goes while Clear all has it', host => {
  const owner = host === 'main' ? document : popout().document
  const holder = owner.createElement('div')
  owner.body.append(holder)
  const root = createRoot(holder)
  const timers = manualTimers()
  const notifications = new NotificationService({ timers: timers.timers })
  notifications.notify({ severity: 'error', message: 'Save failed.' })
  notifications.notify({ severity: 'info', message: 'Formatted the script.' })
  const focusFallback = vi.fn()
  const render = () => act(() => root.render(createElement(Toasts, { notifications, snapshot: notifications.getSnapshot(), focusFallback })))
  const stop = notifications.subscribe(render)
  try {
    render()
    // Focus Notifications lands on the newest toast; Shift+Tab walks back to Clear all, which releases the info toast's hold.
    act(() => holder.querySelector<HTMLElement>('.toast:last-of-type')!.focus())
    act(() => holder.querySelector<HTMLButtonElement>('.toast-clear-all')!.focus())
    act(() => timers.advance(notificationLimits.autoHideMs))
    expect(holder.querySelector('.toast-stack-header')).toBeNull()
    const left = holder.querySelectorAll<HTMLElement>('.toast')
    expect([...left].map(toast => toast.textContent)).toEqual([expect.stringContaining('Save failed.')])
    expect(owner.activeElement).toBe(left[0])
    expect(focusFallback).not.toHaveBeenCalled()
    // The last toast going sends focus back out of the stack, as before.
    act(() => left[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(holder.querySelector('.toast-stack')).toBeNull()
    expect(focusFallback).toHaveBeenCalledOnce()
  } finally { stop(); act(() => root.unmount()); notifications.dispose() }
})

it('moves focus from a dismissed toast to a neighbouring toast, past the stack header and the waiting count', () => {
  const holder = document.createElement('div')
  document.body.append(holder)
  const root = createRoot(holder)
  const notifications = new NotificationService()
  for (const message of ['First failed.', 'Second failed.', 'Third failed.', 'Fourth failed.']) notifications.notify({ severity: 'error', message })
  const focusFallback = vi.fn()
  const render = () => act(() => root.render(createElement(Toasts, { notifications, snapshot: notifications.getSnapshot(), focusFallback })))
  const stop = notifications.subscribe(render)
  const toastOf = (message: string) => [...holder.querySelectorAll<HTMLElement>('.toast')].find(toast => toast.textContent?.includes(message))!
  const dismiss = (toast: HTMLElement) => act(() => { toast.focus(); toast.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  try {
    render()
    // The newest shown toast sits above the waiting count, and the oldest below the header.
    const stack = holder.querySelector('.toast-stack')!
    expect(stack.firstElementChild?.className).toBe('toast-stack-header')
    expect(stack.lastElementChild?.className).toBe('toast-more')
    dismiss(toastOf('Third failed.'))
    expect(document.activeElement).toBe(toastOf('Second failed.'))
    dismiss(toastOf('First failed.'))
    expect(document.activeElement).toBe(toastOf('Second failed.'))
    expect(focusFallback).not.toHaveBeenCalled()
    // An action goes back to the work it is about, past the toasts that stay.
    const work = document.createElement('button')
    holder.before(work)
    act(() => { notifications.notify({ severity: 'info', message: 'Deleted.', actions: [{ label: 'Undo', run: () => {} }] }) })
    work.focus()
    const undo = [...toastOf('Deleted.').querySelectorAll('button')].find(button => button.textContent === 'Undo')!
    undo.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: work }))
    undo.focus()
    act(() => undo.click())
    expect(toastOf('Second failed.')).toBeDefined()
    expect(document.activeElement).toBe(work)
    work.remove()
  } finally { stop(); act(() => root.unmount()); notifications.dispose() }
})

it('returns to the local SQL editor only while its workspace is visible', () => {
  const node = document.createElement('div')
  document.body.append(node)
  const editor = { getContainerDomNode: () => node, focus: vi.fn() }
  node.setAttribute('inert', '')
  focusToastOwner(document, editor)
  expect(editor.focus).not.toHaveBeenCalled()
  node.removeAttribute('inert')
  focusToastOwner(document, editor)
  expect(editor.focus).toHaveBeenCalledOnce()
})

it('copies the whole of an error whose sentence is cut on screen', async () => {
  const notifications = new NotificationService({ timers: manualTimers().timers })
  const message = `${'The step failed. '.repeat(50)}Completed before the failure: Rename. The rest was rolled back.`
  notifications.notify({ severity: 'error', message, report: { code: 'SQL_ERROR' } })
  const copied: string[] = [], host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications, writeClipboard: async text => { copied.push(text); return { ok: true } } })) })
  expect(host.querySelector('.toast-message')!.textContent).toHaveLength(notificationLimits.message)
  await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === 'Copy details')!.click() })
  expect(copied).toEqual([`Code: SQL_ERROR\nMessage: ${message}`])
  await act(async () => { root.unmount() })
})
