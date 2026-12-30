// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import BackendBanner, { type BackendBannerProps } from '../src/renderer/src/BackendBanner'
import QuerySizeWarning, { useQuerySizeWarning } from '../src/renderer/src/QuerySizeWarning'
import { measureQueryLengths } from '../src/renderer/src/editor/size-warning'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { BackendStateService } from '../src/renderer/src/services/backend'
import { ConnectionService } from '../src/renderer/src/services/connections'
import { EditorStatusService } from '../src/renderer/src/services/editor-status'
import { CommandService } from '../src/renderer/src/core/commands'
import { contextRecord } from '../src/shared/commands/context-keys'
import { focusFirst } from '../src/renderer/src/core/focus'
import { focusDocumentAfter } from '../src/renderer/src/kit/focus-lost'
import { backendApi, connectionInfo, readyBackend } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(clean => clean()); vi.restoreAllMocks() })

describe('BackendBanner single-crash Copy details', () => {
  it('offers Copy details after a single unexpected backend crash and omits it on manual restart', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const api = backendApi(readyBackend(1))
    const connections = new ConnectionService()
    const backend = new BackendStateService(api, connections)
    const commands = new CommandService({ state: () => contextRecord('win32', {}), modalOpen: () => false })
    const workbench = { backend, commands, context: { subscribe: () => () => {} } } as unknown as Workbench
    const writeClipboardText = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const originalVaria = Object.getOwnPropertyDescriptor(window, 'varia')
    Object.defineProperty(window, 'varia', { configurable: true, value: { writeClipboardText } })
    const root = createRoot(host)
    cleanups.push(() => {
      act(() => { root.unmount() })
      backend.dispose(); commands.dispose(); host.remove()
      if (originalVaria) Object.defineProperty(window, 'varia', originalVaria)
      else delete (window as { varia?: unknown }).varia
    })

    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(BackendBanner) })) })
    expect(host.textContent).toBe('Ready')
    expect(host.querySelector('span.backend-status')).not.toBeNull()
    expect(host.querySelector('button.backend-status')).toBeNull()
    expect(document.body.querySelector('.backend-banner')).toBeNull()
    // Beside the active query's own state it is only its dot, and no green light next to a query that is not connected.
    const dot = async (props: BackendBannerProps) => {
      await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(BackendBanner, props) })) })
      return [host.querySelector('.status-dot')!.className, host.querySelector('.visually-hidden')?.textContent]
    }
    expect(await dot({ compact: true })).toEqual(['status-dot online', 'Ready'])
    expect(await dot({ compact: true, idle: true })).toEqual(['status-dot', 'Ready'])
    expect(await dot({})).toEqual(['status-dot online', undefined])

    // Manual restart with a lost connection shows Reconnect/Dismiss in the portaled popover, never Copy details.
    await act(async () => {
      api.push({ status: 'restarting', generation: 1, retryInMs: 0, lost: { generation: 1, reason: 'manual', connections: 1, queries: 0 } })
      api.push(readyBackend(2))
    })
    expect(host.querySelector('button.backend-status')?.textContent).toBe('Ready')
    expect(host.querySelector('button.backend-status')?.getAttribute('data-has-notice')).toBe('true')
    let popover = document.body.querySelector('.backend-banner')
    expect(popover?.textContent).toContain('The SQL backend was restarted.')
    expect([...popover!.querySelectorAll('button')].map(btn => btn.textContent)).toEqual(['Dismiss'])
    await act(async () => { backend.dismiss() })
    expect(document.body.querySelector('.backend-banner')).toBeNull()

    // Single unexpected crash attaches details, surviving recovery to ready, and offers Copy details.
    const crashDetails = 'Status: restarting (crash)\nLast loss: generation 2, crash\nBackend diagnostics (stderr):\n  varia-backend: boom'
    await act(async () => {
      api.push({ status: 'restarting', generation: 2, retryInMs: 0, lost: { generation: 2, reason: 'crash', connections: 1, queries: 1 }, details: crashDetails })
      api.push(readyBackend(3))
    })
    popover = document.body.querySelector('.backend-banner')
    const copyButton = [...popover!.querySelectorAll('button')].find(btn => btn.textContent === 'Copy details')
    expect(copyButton).toBeDefined()
    await act(async () => { copyButton!.click() })
    expect(writeClipboardText).toHaveBeenCalledWith(crashDetails)
    expect([...popover!.querySelectorAll('button')].some(btn => btn.textContent === 'Copied')).toBe(true)
  })

  it('gets out of the way once every connection is back, keeps its chip, and gives up the focus with its buttons', async () => {
    const host = document.createElement('div'), editor = document.createElement('textarea')
    document.body.append(host, editor)
    const api = backendApi(readyBackend(1)), connections = new ConnectionService(), backend = new BackendStateService(api, connections)
    let reconnectable = true
    const contextListeners = new Set<() => void>()
    const commands = new CommandService({ state: () => contextRecord('win32', { hasReconnectableConnection: true, hasLostConnection: reconnectable, backendReady: true }), modalOpen: () => false })
    const reconnectAll = vi.fn(), reconnect = vi.fn()
    commands.register('connection.reconnectAll', { run: reconnectAll })
    commands.register('connection.reconnect', { run: reconnect })
    const workbench = { backend, commands, context: { subscribe: (listener: () => void) => { contextListeners.add(listener); return () => { contextListeners.delete(listener) } } } } as unknown as Workbench
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); backend.dispose(); commands.dispose(); connections.dispose(); host.remove(); editor.remove() })
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(BackendBanner, { onFocusLost: () => { editor.focus() } }) })) })
    const popover = () => document.body.querySelector<HTMLElement>('.backend-banner'), chip = () => host.querySelector<HTMLButtonElement>('button.backend-status')
    const button = (name: string) => [...popover()!.querySelectorAll('button')].find(item => item.textContent === name)!
    const press = (name: string) => act(async () => { button(name).focus(); button(name).click() })
    const options = { server: 'a', database: '', authentication: 'windows' as const, trustServerCertificate: false }
    await act(async () => {
      connections.add(connectionInfo('server-a', 1), options)
      api.push({ status: 'restarting', generation: 1, retryInMs: 0, lost: { generation: 1, reason: 'crash', connections: 1, queries: 0 }, details: 'boom' })
      api.push(readyBackend(2))
    })
    expect([popover()?.dataset.tone, chip()?.dataset.tone]).toEqual(['warning', 'warning'])
    await press('Reconnect All')
    expect(reconnectAll).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(editor)
    expect(popover()).not.toBeNull()
    // Reconnect… asks that the focus stay out of Object Explorer, and gives it up as it goes while its server connects.
    await press('Reconnect…')
    expect(reconnect.mock.calls[0]?.[0]).toMatchObject({ keepFocus: true })
    await act(async () => { reconnectable = false; for (const listener of contextListeners) listener() })
    expect([!!popover(), button('Reconnect…'), document.activeElement]).toEqual([true, undefined, editor])
    // A button still focused as the last connection comes back does not leave the focus on the page.
    act(() => { button('Copy details').focus() })
    await act(async () => { connections.replace('server-a', connectionInfo('server-a2', 2), options) })
    expect(popover()).toBeNull()
    expect(document.activeElement).toBe(editor)
    expect(chip()?.getAttribute('data-has-notice')).toBe('true')
    // The report stays behind the chip until it is dismissed.
    await act(async () => { chip()!.click() })
    expect(popover()?.textContent).toContain('This connection no longer needs reconnecting.')
    // The notice's icon stands where the dot was, not beside it, so the text and the segments after it do not move.
    expect([!!chip()!.querySelector('.backend-status-notice-icon'), !!chip()!.querySelector('.status-dot')]).toEqual([true, false])
    await press('Dismiss')
    expect([popover(), chip()]).toEqual([null, null])
    expect(document.activeElement).toBe(editor)
    // The dot shows the notice's severity.
    await act(async () => { api.push({ status: 'unresponsive', generation: 2, silentMs: 15_000 }) })
    expect([popover()?.dataset.tone, chip()?.querySelector('.status-dot')?.className]).toEqual(['warning', 'status-dot warning'])
    // Another state's notice is another one: a focus on this one's button does not pass to a button that does something else.
    act(() => { button('Restart now').focus() })
    await act(async () => { api.push({ status: 'failed', reason: 'crashLoop', message: 'm', details: 'd' }) })
    expect([document.activeElement, !!button('Restart SQL Backend')]).toEqual([editor, true])
    expect([popover()?.dataset.tone, chip()?.querySelector('.status-dot')?.className]).toEqual(['error', 'status-dot error'])
  })

  it('gives the focus back when the page in front takes none of its own, as Query Store', async () => {
    const layer = document.createElement('div'), banner = document.body.appendChild(document.createElement('button'))
    layer.innerHTML = '<button id="first"></button><div class="dv-tab" tabindex="0"><span data-tab-id="store"></span></div><button hidden style="display: none"></button><button id="row"></button><textarea></textarea>'
    document.body.append(layer)
    cleanups.push(() => { layer.remove(); banner.remove() })
    const tab = layer.querySelector<HTMLElement>('.dv-tab')!, row = layer.querySelector<HTMLElement>('#row')!, editor = layer.querySelector('textarea')!
    const lose = async (remembered?: HTMLElement, focusActive = () => {}) => {
      banner.focus()
      focusDocumentAfter(() => layer, { getSnapshot: () => ({ activeId: 'store' }) as never, focusActive }, () => remembered)
      await vi.waitFor(() => expect(document.activeElement).not.toBe(banner))
      return document.activeElement
    }
    expect(await lose()).toBe(tab)
    expect(await lose(row)).toBe(row)
    // What was focused before is gone, or hidden.
    expect(await lose(document.createElement('button'))).toBe(tab)
    expect(await lose(row, () => editor.focus())).toBe(editor)
    // A candidate that takes no focus is passed over, whatever had the focus before.
    banner.focus()
    const span = layer.querySelector<HTMLElement>('span')!
    span.focus = () => {}
    expect(focusFirst([span, row])).toBe(true)
    expect(document.activeElement).toBe(row)
  })
})

describe('QuerySizeWarning component', () => {
  it('shows execute-limit and save-limit warnings reactively as content length and selection change', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    let docLength = 500
    let selLength = 0
    const contentListeners = new Set<() => void>()
    const editorListeners = new Map<string, Set<() => void>>()
    const onEditor = (name: string) => (fn: () => void) => {
      const set = editorListeners.get(name) ?? new Set(); set.add(fn); editorListeners.set(name, set)
      return { dispose: () => { set.delete(fn) } }
    }
    const model = {
      uri: { toString: () => 'varia-sql://query/tab-1' },
      getLineContent: () => 'SELECT 1',
      getOptions: () => ({ tabSize: 4 }),
      getEOL: () => '\n',
      getValueLength: () => docLength,
      getValueLengthInRange: () => selLength
    }
    const editorStatus = new EditorStatusService(cb => cb())
    const editorBinding = editorStatus.bindEditor({
      getModel: () => model,
      getPosition: () => ({ lineNumber: 1, column: 1 }),
      getSelection: () => selLength > 0 ? { startLineNumber: 1, endLineNumber: 5, endColumn: 2, isEmpty: () => false } : null,
      onDidChangeCursorPosition: onEditor('cursor'),
      onDidChangeCursorSelection: onEditor('selection'),
      onDidChangeModel: onEditor('model'),
      onDidChangeModelContent: onEditor('content'),
      onDidChangeModelOptions: onEditor('options')
    } as unknown as Parameters<EditorStatusService['bindEditor']>[0])
    const documents = {
      getSnapshot: () => ({ documents: [{ id: 'tab-1', name: 'SQLQuery1.sql', dirty: true, savedVersionId: 1, database: 'master' }], activeId: 'tab-1', busy: false }),
      subscribe: () => () => {},
      getModel: (id: string) => id === 'tab-1' ? model : undefined,
      getSecondaryModel: () => undefined,
      onDidChangeContent: (_id: string, fn: () => void) => { contentListeners.add(fn); return { dispose: () => { contentListeners.delete(fn) } } }
    }
    const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(cb => { cb(0); return 1 })
    const workbench = { documents, editorStatus } as unknown as Workbench
    const root = createRoot(host)
    cleanups.push(() => {
      act(() => { root.unmount() })
      editorBinding.dispose(); editorStatus.dispose(); raf.mockRestore(); host.remove()
    })

    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(QuerySizeWarning, { tabId: 'tab-1' }) })) })
    expect(host.querySelector('.editor-status-size-warning')).toBeNull()
    expect(document.body.querySelector('.query-size-warning')).toBeNull()

    // Exceed execute limit (1M chars): chip renders in status group, portaled popover carries live count, aria-live stays stable across keystrokes.
    docLength = 1_200_000
    await act(async () => { contentListeners.forEach(fn => fn()) })
    const chip = () => host.querySelector('.editor-status-size-warning')
    const popoverEl = () => document.body.querySelector('.query-size-warning')
    const liveStatus = () => host.querySelector('[role="status"][aria-live="polite"]')?.textContent
    expect(chip()?.textContent).toContain('Exceeds execute limit')
    expect(popoverEl()?.getAttribute('role')).toBe('dialog')
    expect(popoverEl()?.getAttribute('data-tone')).toBe('warning')
    expect(popoverEl()?.textContent).toContain('1,200,000 characters')
    const announcementBefore = liveStatus()
    expect(announcementBefore).toContain('1,000,000-character execute limit')
    expect(announcementBefore).not.toContain('1,200,000')
    docLength = 1_200_001
    await act(async () => { contentListeners.forEach(fn => fn()) })
    expect(popoverEl()?.textContent).toContain('1,200,001 characters')
    expect(liveStatus()).toBe(announcementBefore)

    // Non-empty selection exceeding 1M chars.
    selLength = 1_050_000
    await act(async () => { editorListeners.get('selection')?.forEach(fn => fn()) })
    expect(popoverEl()?.getAttribute('data-kind')).toBe('selection-execute-exceeded')
    expect(popoverEl()?.textContent).toContain('selected text')
    expect(liveStatus()).not.toBe(announcementBefore)

    // Exceed 5M save cap.
    docLength = 5_000_001
    selLength = 0
    await act(async () => {
      contentListeners.forEach(fn => fn())
      editorListeners.get('selection')?.forEach(fn => fn())
    })
    expect(popoverEl()?.getAttribute('data-tone')).toBe('error')
    expect(popoverEl()?.getAttribute('data-kind')).toBe('save-exceeded')
    expect(popoverEl()?.textContent).toContain('5,000,000-character save limit')
    expect(liveStatus()).toContain('5,000,000-character save limit')
    expect(liveStatus()).not.toContain('5,000,001')
  })

  it('agrees between QuerySizeWarning and useQuerySizeWarning (EditorStatus) in Cross-Engine split mode', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    let primaryLen = 100
    let secondaryLen = 1_100_000
    const contentListeners = new Set<() => void>()
    const documents = {
      getSnapshot: () => ({ documents: [{ id: 'cross-1', name: 'Cross.sql', dirty: true, savedVersionId: 1, database: 'master', multiMode: 'cross' as const, crossView: 'split' as const }], activeId: 'cross-1', busy: false }),
      subscribe: () => () => {},
      getModel: (id: string) => id === 'cross-1' ? { getValueLength: () => primaryLen } : undefined,
      getSecondaryModel: (id: string) => id === 'cross-1' ? { getValueLength: () => secondaryLen } : undefined,
      onDidChangeContent: (_id: string, fn: () => void) => { contentListeners.add(fn); return { dispose: () => { contentListeners.delete(fn) } } }
    }
    expect(measureQueryLengths(documents, 'cross-1', true)).toEqual({ documentChars: 1_100_148, executeChars: 1_100_000 })
    const editorStatus = new EditorStatusService(cb => cb())
    const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(cb => { cb(0); return 1 })
    const workbench = { documents, editorStatus } as unknown as Workbench
    let statusHookLabel: string | undefined
    function Harness() {
      const warning = useQuerySizeWarning('cross-1', editorStatus, primaryLen)
      statusHookLabel = warning?.label
      return createElement(QuerySizeWarning, { tabId: 'cross-1', status: editorStatus })
    }
    const root = createRoot(host)
    cleanups.push(() => {
      act(() => { root.unmount() })
      editorStatus.dispose(); raf.mockRestore(); host.remove()
    })

    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Harness) })) })
    // Unfocused secondary pane exceeds 1M -> both QuerySizeWarning and EditorStatus hook report execute-exceeded.
    expect(document.body.querySelector('.query-size-warning')?.getAttribute('data-kind')).toBe('execute-exceeded')
    expect(statusHookLabel).toBe('Exceeds execute limit')

    // Combined panes exceed 5M save cap (3M + 2.5M) -> both report save-exceeded.
    primaryLen = 3_000_000
    secondaryLen = 2_500_000
    await act(async () => { contentListeners.forEach(fn => fn()) })
    expect(document.body.querySelector('.query-size-warning')?.getAttribute('data-kind')).toBe('save-exceeded')
    expect(statusHookLabel).toBe('Exceeds 5 MB save limit')
  })
})
