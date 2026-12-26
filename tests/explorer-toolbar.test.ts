// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { ExplorerToolbar, type Tool } from '../src/renderer/src/explorer/ExplorerPane'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); document.body.replaceChildren() })

async function toolbar() {
  const workbench = {
    commands: { isEnabled: () => true, onDidChangeHandlers: () => ({ dispose() {} }) },
    context: { subscribe: () => () => {} },
    keybindings: { getRevision: () => 0, subscribe: () => () => {}, lookup: () => undefined }
  } as unknown as Workbench
  const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
  cleanups.push(() => act(() => root.unmount()))
  const tools = async (tools: readonly Tool[]) => act(async () => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ExplorerToolbar, { tools }) })))
  const draw = (offline: boolean) => tools([
    { id: 'connection.connect', icon: 'plug', label: 'Connect' },
    offline ? { id: 'connection.reconnect', icon: 'plug', label: 'Reconnect' } : { id: 'connection.disconnect', icon: 'debug-disconnect', label: 'Disconnect' }
  ])
  await draw(false)
  return { container, draw, tools }
}

describe('Explorer toolbar connection lifecycle', () => {
  it('keeps the toolbar focus in its connection slot when Disconnect becomes Reconnect', async () => {
    const { container, draw } = await toolbar()
    const disconnect = container.querySelector<HTMLButtonElement>('button[aria-label="Disconnect"]')!
    await act(async () => disconnect.focus())
    expect(document.activeElement).toBe(disconnect)
    await draw(true)
    expect(document.activeElement).toBe(container.querySelector('button[aria-label="Reconnect"]'))
    await draw(false)
    expect(document.activeElement).toBe(container.querySelector('button[aria-label="Disconnect"]'))
  })
  it('keeps every button and the focus in place when one comes or goes at the start', async () => {
    const { container, tools } = await toolbar(), button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
    const kept: Tool[] = [{ id: 'connection.connect', icon: 'plug', label: 'Connect' }, { id: 'explorer.refresh', icon: 'refresh', label: 'Refresh' }]
    await tools(kept)
    const connect = button('Connect')!
    await act(async () => connect.focus())
    await tools([{ id: 'connection.reconnectAll', icon: 'debug-restart', label: 'Reconnect All' }, ...kept])
    expect([button('Connect'), document.activeElement, connect.tabIndex, button('Reconnect All')!.tabIndex]).toEqual([connect, connect, 0, -1])
    await act(async () => { connect.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })) })
    expect(document.activeElement).toBe(button('Reconnect All'))
    await act(async () => { button('Reconnect All')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
    expect(document.activeElement).toBe(button('Refresh'))
    await tools(kept)
    expect(document.activeElement).toBe(button('Refresh'))
    // Reconnect All goes once it has run: its focus moves on to Connect, not to the page.
    await tools([{ id: 'connection.reconnectAll', icon: 'debug-restart', label: 'Reconnect All' }, ...kept])
    await act(async () => button('Reconnect All')!.focus())
    await tools(kept)
    expect(document.activeElement).toBe(button('Connect'))
  })
  it('leaves focus where the user moved it while the connection state changed', async () => {
    const { container, draw } = await toolbar()
    const input = document.body.appendChild(document.createElement('input'))
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Disconnect"]')!.focus(); input.focus() })
    await draw(true)
    expect(document.activeElement).toBe(input)
  })
})
