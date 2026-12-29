// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import DisconnectDialog from '../src/renderer/src/disconnect/DisconnectDialog'
import { DisconnectPromptService, type DisconnectPromptRequest, type DisconnectPromptServer } from '../src/renderer/src/disconnect/DisconnectPromptService'
import { windows } from '../src/renderer/src/core/windows'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const production: DisconnectPromptServer = { targetId: 'target-a', name: 'Production', tabs: [
  { id: 'query-a', name: 'Deployment.sql', dirty: true, running: false },
  { id: 'query-b', name: 'Report.sql', dirty: false, running: true }
] }
const development: DisconnectPromptServer = { targetId: 'target-b', name: 'Development', tabs: [{ id: 'query-c', name: 'Draft.sql', dirty: false, running: false }] }
const request: DisconnectPromptRequest = { servers: [production] }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(clean => clean()); vi.restoreAllMocks() })

async function mount(asked = request) {
  const service = new DisconnectPromptService(), host = document.createElement('div'), origin = document.createElement('button')
  document.body.append(origin, host)
  origin.focus()
  const root = createRoot(host)
  await act(async () => { root.render(createElement(DisconnectDialog, { service })) })
  let result!: ReturnType<DisconnectPromptService['request']>
  await act(async () => { result = service.request(asked) })
  cleanups.push(() => { act(() => { service.dispose(); root.unmount() }); origin.remove(); host.remove() })
  const dialog = () => document.querySelector<HTMLDivElement>('[role="dialog"]')!
  const button = (name: string) => [...dialog().querySelectorAll('button')].find(item => item.textContent === name)!
  const press = (key: string, target: HTMLElement = dialog(), shiftKey = false) => act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }))
  })
  return { service, origin, result, dialog, button, press }
}

describe('disconnect prompt service', () => {
  it('serializes immutable requests and rejects a stale dialog answer', async () => {
    const service = new DisconnectPromptService()
    const first = service.request(request), initial = service.getSnapshot()!
    const second = service.request({ servers: [development] })
    expect(service.getSnapshot()).toBe(initial)
    expect(Object.isFrozen(initial.servers[0]!.tabs[0])).toBe(true)
    expect(service.answer(initial.promptId, 'keep-tabs')).toBe(true)
    expect(await first).toBe('keep-tabs')
    const next = service.getSnapshot()!
    expect(next.servers[0]!.name).toBe('Development')
    expect(service.answer(initial.promptId, 'close-query-tabs')).toBe(false)
    expect(service.getSnapshot()).toBe(next)
    service.answer(next.promptId, 'cancel')
    expect(await second).toBe('cancel')
    service.dispose()
  })
  it('resolves active, queued and later requests to Cancel when disposed', async () => {
    const service = new DisconnectPromptService()
    const first = service.request(request), second = service.request(request)
    service.dispose()
    expect(service.getSnapshot()).toBeUndefined()
    expect(await Promise.all([first, second, service.request(request)])).toEqual(['cancel', 'cancel', 'cancel'])
  })
})

describe('disconnect dialog', () => {
  it('names the affected tabs and says in one line each what the choices and the running queries do', async () => {
    const view = await mount(), text = () => [...view.dialog().querySelectorAll('p')].map(line => line.textContent)
    expect(view.dialog().querySelector('h2')?.textContent).toBe('Disconnect Production?')
    expect([...view.dialog().querySelectorAll('[aria-label="Affected query tabs"] > li')].map(item => item.textContent)).toEqual(['Deployment.sql — unsaved changes', 'Report.sql — running'])
    const lines = ['Keep Tabs leaves query tabs open with their text and results.', 'Close Query Tabs asks about unsaved changes first.']
    expect(text()).toEqual(['These query tabs use the connection:', ...lines, 'Running queries are canceled once you confirm. Statements that already completed may have taken effect.', 'You will be asked about open transactions.'])
    // Keeping the tabs loses nothing, so it leads; the focus stays on Cancel.
    expect([...view.dialog().querySelectorAll('button.primary')]).toEqual([view.button('Disconnect and Keep Tabs')])
    expect(document.activeElement).toBe(view.button('Cancel'))
    await act(async () => { void view.service.request({ servers: [development] }); view.button('Cancel').click() })
    expect(text()).toEqual(['This query tab uses the connection:', ...lines, 'You will be asked about open transactions.'])
  })
  it('asks once for a whole folder, or several selected servers, listing each server with its tabs', async () => {
    const idle: DisconnectPromptServer = { targetId: 'target-c', name: 'Reports', tabs: [] }
    const view = await mount({ servers: [production, development, idle], folder: 'Finance' })
    expect(view.dialog().querySelector('h2')?.textContent).toBe('Disconnect 3 connections in Finance?')
    const servers = [...view.dialog().querySelectorAll('[aria-label="Affected connections"] > li')]
    expect(servers.map(item => item.firstChild?.textContent)).toEqual(['Production', 'Development', 'Reports'])
    expect(servers.map(item => [...item.querySelectorAll('li')].map(tab => tab.textContent))).toEqual([['Deployment.sql — unsaved changes', 'Report.sql — running'], ['Draft.sql'], []])
    expect(servers[2]!.textContent).toBe('Reports — no query tabs')
    await act(async () => { void view.service.request({ servers: [production, development] }); view.button('Cancel').click() })
    expect(view.dialog().querySelector('h2')?.textContent).toBe('Disconnect 2 connections?')
  })
  it('lists the multi-server tabs that use a server apart from its own, and says they stay open', async () => {
    const shared = { id: 'query-m', name: 'Everywhere.sql', dirty: false, running: false }
    const view = await mount({ servers: [{ ...development, targetOf: [shared, { ...shared, id: 'query-x', name: 'Cross.sql', running: true }] }] })
    const list = (name: string) => [...view.dialog().querySelectorAll(`[aria-label="${name}"] > li`)].map(item => item.textContent)
    expect(list('Affected query tabs')).toEqual(['Draft.sql'])
    expect(list('Multi-server query tabs')).toEqual(['Everywhere.sql', 'Cross.sql — running'])
    expect(view.dialog().textContent).toContain('These multi-server tabs use it and stay open:')
    // Its run ends with the disconnect, so the question says so.
    expect(view.dialog().textContent).toContain('Running queries are canceled once you confirm.')
    await act(async () => { void view.service.request({ servers: [production, { ...development, tabs: [], targetOf: [shared] }] }); view.button('Cancel').click() })
    expect(list('Multi-server query tabs that use Development')).toEqual(['Everywhere.sql'])
    expect(view.dialog().textContent).toContain('Development — no query tabs of its ownThis multi-server tab uses it and stays open:')
  })
  it('says that a query which waits at a prompt is not sent yet, not that it runs', async () => {
    const view = await mount({ servers: [{ ...production, tabs: [{ id: 'query-a', name: 'Deployment.sql', dirty: false, running: false, unsent: true }] }] }), text = view.dialog().textContent!
    expect(text).toContain('Deployment.sql — not sent yet')
    expect(text).toContain('nothing of them runs')
    expect(text).not.toContain('running')
  })
  it('says what becomes of a running BigQuery job: asked next, or as remembered, never that it is canceled when it may be left running', async () => {
    const jobs: DisconnectPromptServer = { targetId: 'target-q', name: 'varia-emulator', tabs: [{ id: 'query-q', name: 'Scan.sql', dirty: false, running: true, job: true }] }
    const ask = 'You choose next whether to cancel a running BigQuery job or leave it running.', canceled = 'Running queries are canceled once you confirm.'
    const view = await mount({ servers: [jobs] }), text = () => view.dialog().textContent!
    expect(text()).toContain('Scan.sql — running')
    expect(text()).toContain(ask)
    expect(text()).not.toContain(canceled)
    // Its transaction goes with the job, so nothing else is asked.
    expect(text()).not.toContain('open transactions')
    const next = async (asked: DisconnectPromptRequest) => act(async () => { void view.service.request(asked); view.button('Cancel').click() })
    await next({ servers: [jobs], jobs: 'leave' })
    expect(text()).toContain('Running BigQuery jobs are left running, as you chose before.')
    await next({ servers: [jobs], jobs: 'cancel' })
    expect(text()).toContain('Running BigQuery jobs are canceled, as you chose before.')
    // Beside another running query the next box asks whatever was remembered.
    await next({ servers: [production, jobs], jobs: 'leave' })
    expect(text()).toContain(canceled)
    expect(text()).toContain(ask)
    expect(text()).toContain('open transactions')
  })
  it.each(['Escape', 'Enter'])('focuses Cancel, cancels safely on %s and restores origin focus', async key => {
    const view = await mount()
    expect(document.activeElement).toBe(view.button('Cancel'))
    view.press(key)
    expect(await view.result).toBe('cancel')
    expect(view.dialog()).toBeNull()
    expect(document.activeElement).toBe(view.origin)
  })
  it.each([
    ['Disconnect and Keep Tabs', 'keep-tabs'], ['Disconnect and Close Query Tabs', 'close-query-tabs']
  ] as const)('returns the explicit %s choice', async (label, answer) => {
    const view = await mount()
    await act(async () => { view.button(label).click() })
    expect(await view.result).toBe(answer)
    expect(view.dialog()).toBeNull()
  })
  it('traps keyboard focus among its three choices', async () => {
    const view = await mount()
    for (const button of view.dialog().querySelectorAll('button')) vi.spyOn(button, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
    view.press('Tab', view.button('Cancel'))
    expect(document.activeElement).toBe(view.button('Disconnect and Keep Tabs'))
    view.press('Tab', view.button('Disconnect and Keep Tabs'), true)
    expect(document.activeElement).toBe(view.button('Cancel'))
  })
  it('keeps Cancel focused for the next queued prompt and returns to the original focus after both', async () => {
    const view = await mount()
    let next!: ReturnType<DisconnectPromptService['request']>
    await act(async () => { next = view.service.request({ servers: [development] }); view.button('Cancel').click() })
    expect(view.dialog().textContent).toContain('Disconnect Development?')
    expect(document.activeElement).toBe(view.button('Cancel'))
    await act(async () => { view.button('Cancel').click() })
    expect(await next).toBe('cancel')
    expect(document.activeElement).toBe(view.origin)
  })
  it('brings the originating popout forward before returning focus', async () => {
    const popout = document.implementation.createHTMLDocument(), raised = vi.fn(), focused = vi.fn()
    Object.defineProperty(popout, 'defaultView', { value: { closed: false, focus: raised } })
    const origin = popout.createElement('button')
    popout.body.append(origin)
    vi.spyOn(origin, 'focus').mockImplementation(focused)
    vi.spyOn(windows, 'activeElement').mockReturnValue(origin)
    const view = await mount()
    await act(async () => { view.button('Cancel').click() })
    expect(raised).toHaveBeenCalledTimes(1)
    expect(focused).toHaveBeenCalledTimes(1)
    expect(raised.mock.invocationCallOrder[0]).toBeLessThan(focused.mock.invocationCallOrder[0]!)
  })
})
