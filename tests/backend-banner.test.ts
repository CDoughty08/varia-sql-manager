// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import BackendBanner from '../src/renderer/src/BackendBanner'
import QuerySizeWarning from '../src/renderer/src/QuerySizeWarning'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { BackendStateService } from '../src/renderer/src/services/backend'
import { ConnectionService } from '../src/renderer/src/services/connections'
import { EditorStatusService } from '../src/renderer/src/services/editor-status'
import { CommandService } from '../src/renderer/src/core/commands'
import { contextRecord } from '../src/shared/commands/context-keys'
import { backendApi, readyBackend } from './fixtures/workbench'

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
    expect(host.textContent).toBe('')

    // Manual restart with a lost connection shows Reconnect/Dismiss, never Copy details.
    await act(async () => {
      api.push({ status: 'restarting', generation: 1, retryInMs: 0, lost: { generation: 1, reason: 'manual', connections: 1, queries: 0 } })
      api.push(readyBackend(2))
    })
    expect(host.textContent).toContain('The SQL backend was restarted.')
    expect([...host.querySelectorAll('button')].map(btn => btn.textContent)).toEqual(['Dismiss'])
    await act(async () => { backend.dismiss() })

    // Single unexpected crash attaches details, surviving recovery to ready, and offers Copy details.
    const crashDetails = 'Status: restarting (crash)\nLast loss: generation 2, crash\nBackend diagnostics (stderr):\n  varia-backend: boom'
    await act(async () => {
      api.push({ status: 'restarting', generation: 2, retryInMs: 0, lost: { generation: 2, reason: 'crash', connections: 1, queries: 1 }, details: crashDetails })
      api.push(readyBackend(3))
    })
    const copyButton = [...host.querySelectorAll('button')].find(btn => btn.textContent === 'Copy details')
    expect(copyButton).toBeDefined()
    await act(async () => { copyButton!.click() })
    expect(writeClipboardText).toHaveBeenCalledWith(crashDetails)
    expect([...host.querySelectorAll('button')].some(btn => btn.textContent === 'Copied')).toBe(true)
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
    expect(host.querySelector('.query-size-warning')).toBeNull()

    // Exceed execute limit (1M chars).
    docLength = 1_200_000
    await act(async () => { contentListeners.forEach(fn => fn()) })
    let banner = host.querySelector('.query-size-warning')
    expect(banner?.getAttribute('data-tone')).toBe('warning')
    expect(banner?.textContent).toContain('1,000,000-character execute limit')

    // Non-empty selection exceeding 1M chars.
    selLength = 1_050_000
    await act(async () => { editorListeners.get('selection')?.forEach(fn => fn()) })
    banner = host.querySelector('.query-size-warning')
    expect(banner?.getAttribute('data-kind')).toBe('selection-execute-exceeded')
    expect(banner?.textContent).toContain('selected text')

    // Exceed 5M save cap.
    docLength = 5_000_001
    selLength = 0
    await act(async () => {
      contentListeners.forEach(fn => fn())
      editorListeners.get('selection')?.forEach(fn => fn())
    })
    banner = host.querySelector('.query-size-warning')
    expect(banner?.getAttribute('data-tone')).toBe('error')
    expect(banner?.getAttribute('data-kind')).toBe('save-exceeded')
    expect(banner?.textContent).toContain('5,000,000-character save limit')
  })
})
