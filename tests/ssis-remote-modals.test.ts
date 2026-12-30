// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handlesSelectAll } from '../src/renderer/src/menus/targets'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import RemoteExtensionEditorModal from '../src/renderer/src/ssis-studio/RemoteExtensionEditorModal'
import RemoteHostsModal from '../src/renderer/src/ssis-studio/RemoteHostsModal'
import RemoteWinFormsModal, { type RemoteWinFormsSessionView } from '../src/renderer/src/ssis-studio/RemoteWinFormsModal'
import type { SsisRemoteExtensionInspectResponse, SsisRemoteHostsSnapshot } from '../src/shared/ssis-studio/remote-hosts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const activeRoots: Root[] = []

function mount(element: ReturnType<typeof createElement>): { host: HTMLDivElement; root: Root } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  activeRoots.push(root)
  act(() => { root.render(element) })
  return { host, root }
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

afterEach(() => {
  while (activeRoots.length > 0) {
    const root = activeRoots.pop()!
    act(() => { root.unmount() })
  }
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('RemoteWinFormsModal interactive fixes (P0-17)', () => {
  const baseSession = (overrides: Partial<RemoteWinFormsSessionView> = {}): RemoteWinFormsSessionView => ({
    sessionId: 'sess-rwf-1',
    mode: 'embedded-stream',
    availableModes: ['embedded-stream'],
    targetLabel: 'Remote: WIN-DEV-01',
    targetName: 'Vendor Task',
    status: 'streaming',
    width: 800,
    height: 600,
    dpi: 96,
    dpiScale: 1,
    virtualOriginX: 0,
    virtualOriginY: 0,
    frameCount: 1,
    hostDesktopVisibleWarning: 'Visible on host desktop.',
    pendingTiles: [],
    tilesRevision: 1,
    ...overrides
  })

  it('stabilizes ResizeObserver across session dimension clamps, captures window mouseup, ignores horizontal wheel, forwards AltGr/Option/Tab, and avoids double onCancel', async () => {
    vi.useFakeTimers()
    const observerConstructs = vi.fn()
    let observerCallback: ResizeObserverCallback | null = null
    const origResizeObserver = globalThis.ResizeObserver
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerConstructs()
        observerCallback = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = FakeResizeObserver

    try {
      const onSendInput = vi.fn(async () => ({ accepted: true, active: true }))
      const onClipboard = vi.fn(async () => ({ ok: true, active: true, action: 'get' as const, text: '' }))
      const onResize = vi.fn(async () => ({ resized: true, active: true, width: 900, height: 650 }))
      const onCancel = vi.fn(async () => {})
      const onClose = vi.fn()

      const { host, root } = mount(createElement(RemoteWinFormsModal, {
        session: baseSession(),
        onSendInput,
        onClipboard,
        onResize,
        onCancel,
        onClose
      }))

      expect(host.querySelector('#ssis-rwf-title')?.textContent).toBe('Remote Windows SSIS Editor - Vendor Task')
      expect(host.querySelector('[aria-label="Close Remote Windows SSIS Editor"]')).not.toBeNull()

      // 1. Canvas omits React width/height attributes
      const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="ssis-rwf-canvas"]')!
      expect(canvas.hasAttribute('width')).toBe(false)
      expect(canvas.hasAttribute('height')).toBe(false)

      // 2. ResizeObserver stays subscribed once even when session.width/height change from host clamping
      expect(observerConstructs).toHaveBeenCalledTimes(1)
      act(() => {
        observerCallback?.([{ contentRect: { width: 1000, height: 700 } } as ResizeObserverEntry], {} as ResizeObserver)
      })
      act(() => { vi.advanceTimersByTime(200) })
      expect(onResize).toHaveBeenCalledTimes(1)
      expect(onResize).toHaveBeenCalledWith({ sessionId: 'sess-rwf-1', width: 1000, height: 700 })

      // Host responds clamped to 900x650 -> ResizeObserver must NOT reconstruct or trigger infinite loop
      act(() => {
        root.render(createElement(RemoteWinFormsModal, {
          session: baseSession({ width: 900, height: 650 }),
          onSendInput,
          onClipboard,
          onResize,
          onCancel,
          onClose
        }))
      })
      expect(observerConstructs).toHaveBeenCalledTimes(1)
      act(() => {
        observerCallback?.([{ contentRect: { width: 1000, height: 700 } } as ResizeObserverEntry], {} as ResizeObserver)
      })
      act(() => { vi.advanceTimersByTime(200) })
      expect(onResize).toHaveBeenCalledTimes(1)

      // 3. Window mouseup capture releases drag started on canvas even if released on document.body
      onSendInput.mockClear()
      act(() => { canvas.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 20, clientY: 20 })) })
      act(() => { document.body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: 400, clientY: 300 })) })
      expect(onSendInput).toHaveBeenCalledWith(expect.objectContaining({ kind: 'mouseDown', button: 'left' }))
      expect(onSendInput).toHaveBeenCalledWith(expect.objectContaining({ kind: 'mouseUp', button: 'left' }))

      // 4. Horizontal wheel (deltaY === 0) is ignored; vertical wheel forwards
      onSendInput.mockClear()
      act(() => { canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaX: 50, deltaY: 0 })) })
      expect(onSendInput).not.toHaveBeenCalled()
      act(() => { canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -100 })) })
      expect(onSendInput).toHaveBeenCalledWith(expect.objectContaining({ kind: 'mouseWheel', deltaY: 120 }))

      // 5. Windows AltGr printable key sends textInput (and suppresses keyUp); Tab sends keyDown/keyUp with keyCode 9; Ctrl+C sends keyDown
      onSendInput.mockClear()
      act(() => {
        canvas.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: '@', ctrlKey: true, altKey: true }))
        canvas.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: '@', ctrlKey: true, altKey: true }))
      })
      expect(onSendInput).toHaveBeenCalledTimes(1)
      expect(onSendInput).toHaveBeenCalledWith(expect.objectContaining({ kind: 'textInput', text: '@' }))

      onSendInput.mockClear()
      act(() => {
        canvas.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Tab', shiftKey: true }))
        canvas.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Tab', shiftKey: true }))
      })
      expect(onSendInput).toHaveBeenNthCalledWith(1, expect.objectContaining({ kind: 'keyDown', keyCode: 9, shift: true }))
      expect(onSendInput).toHaveBeenNthCalledWith(2, expect.objectContaining({ kind: 'keyUp', keyCode: 9, shift: true }))

      // 6. Clicking Cancel Session + unmounting calls onCancel() ONLY ONCE
      const cancelBtn = host.querySelector<HTMLButtonElement>('[data-testid="ssis-rwf-cancel-btn"]')!
      await act(async () => {
        cancelBtn.click()
        await Promise.resolve()
      })
      expect(onCancel).toHaveBeenCalledTimes(1)
      expect(onClose).toHaveBeenCalledTimes(1)
      act(() => { root.unmount() })
      activeRoots.pop()
      expect(onCancel).toHaveBeenCalledTimes(1)
    } finally {
      ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = origResizeObserver
    }
  })

  it('forwards macOS Option printable characters as textInput on darwin', () => {
    const onSendInput = vi.fn(async () => ({ accepted: true, active: true }))
    const { host } = mount(createElement(WorkbenchProvider, {
      workbench: { platform: 'darwin' } as never,
      children: createElement(RemoteWinFormsModal, {
        session: baseSession(),
        onSendInput,
        onClipboard: vi.fn(async () => ({ ok: true, active: true, action: 'get' as const })),
        onResize: vi.fn(async () => ({ resized: true, active: true, width: 800, height: 600 })),
        onCancel: vi.fn(async () => {}),
        onClose: vi.fn()
      })
    }))

    const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="ssis-rwf-canvas"]')!
    act(() => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: '™', altKey: true }))
      canvas.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: '™', altKey: true }))
    })
    expect(onSendInput).toHaveBeenCalledTimes(1)
    expect(onSendInput).toHaveBeenCalledWith(expect.objectContaining({ kind: 'textInput', text: '™' }))
    // Select All's key goes to the remote editor too, not to Varia.
    expect(handlesSelectAll(canvas)).toBe(true)
  })
})

describe('RemoteExtensionEditorModal fixes (P2-01 & P2-19)', () => {
  const makeData = (targetName: string, projectIdVal: string): SsisRemoteExtensionInspectResponse => ({
    supported: true,
    targetId: 'remote:dev-01',
    targetLabel: 'Remote: WIN-DEV-01',
    isRemote: true,
    remoteWinFormsModes: ['embedded-stream'],
    inspect: {
      ok: true,
      status: 'succeeded',
      targetKind: 'task',
      targetName,
      creationName: 'Vendor.BigQueryTask',
      reflectionMode: 'managedDts',
      categories: ['General', 'Security'],
      properties: [
        {
          name: 'SqlQuery',
          displayName: 'BigQuery SQL',
          category: 'Query & Script',
          clrType: 'System.String',
          editorKind: 'code',
          codeLanguage: 'googlesql',
          value: 'SELECT 1',
          readOnly: false,
          isSensitive: false
        },
        {
          name: 'ProjectId',
          displayName: 'Project Id',
          category: 'General',
          clrType: 'System.String',
          editorKind: 'text',
          value: projectIdVal,
          readOnly: false,
          isSensitive: false
        },
        {
          name: 'ApiToken',
          displayName: 'API Token',
          category: 'Security',
          clrType: 'System.String',
          editorKind: 'password',
          value: '',
          hasSecretValue: true,
          readOnly: false,
          isSensitive: true
        }
      ]
    }
  })

  it('focuses filter input (not Save), filters across tabs & code props with empty state, resyncs on data change, scrubs secrets on save, and wires Monaco overflow/ResizeObserver/options', async () => {
    const optionListeners: (() => void)[] = []
    const updateOptionsSpy = vi.fn()
    const layoutSpy = vi.fn()
    const createEditorSpy = vi.fn((_container: HTMLElement, _opts: Record<string, unknown>) => ({
      updateOptions: updateOptionsSpy,
      layout: layoutSpy,
      dispose: vi.fn()
    }))
    let monacoResizeCb: ResizeObserverCallback | null = null
    const origRO = globalThis.ResizeObserver
    class MockRO {
      constructor(cb: ResizeObserverCallback) { monacoResizeCb = cb }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = MockRO

    try {
      const fakeWorkbench = {
        platform: 'win32',
        monaco: {
          Uri: { parse: (s: string) => ({ toString: () => s }) },
          editor: {
            createModel: (val: string) => {
              let v = val
              return {
                getValue: () => v,
                setValue: (next: string) => { v = next },
                onDidChangeContent: () => ({ dispose: () => {} }),
                dispose: vi.fn()
              }
            },
            setModelLanguage: vi.fn(),
            create: createEditorSpy
          }
        },
        editorOptions: {
          monacoOptions: () => ({ fontSize: 16, wordWrap: 'off' }),
          subscribe: (cb: () => void) => { optionListeners.push(cb); return () => {} }
        }
      }

      const onApply = vi.fn(async () => ({ ok: true, message: 'Applied', diagnostics: [] }))
      const onClose = vi.fn()
      const data1 = makeData('BQ Task A', 'analytics-a')

      const { host, root } = mount(createElement(WorkbenchProvider, {
        workbench: fakeWorkbench as never,
        children: createElement(RemoteExtensionEditorModal, {
          data: data1,
          busy: false,
          onApply,
          onClose
        })
      }))

      // 1. Default focus is on safe filter input, NOT destructive Save & Validate button
      const filterInput = host.querySelector<HTMLInputElement>('input[aria-label="Filter Extension Properties"]')!
      const saveBtn = host.querySelector<HTMLButtonElement>('[data-testid="ssis-ext-save-btn"]')!
      expect(document.activeElement).toBe(filterInput)
      expect(document.activeElement).not.toBe(saveBtn)

      // 2. MonacoExtensionCodePane passes overflowWidgetsDomNode, reacts to editorOptionsService & ResizeObserver
      expect(createEditorSpy).toHaveBeenCalledTimes(1)
      const createOpts = createEditorSpy.mock.calls[0]![1]
      expect(createOpts.overflowWidgetsDomNode).toBeInstanceOf(HTMLElement)
      act(() => { optionListeners.forEach(fn => fn()) })
      expect(updateOptionsSpy).toHaveBeenCalledWith(expect.objectContaining({ fontSize: 16, wordWrap: 'on' }))
      act(() => { monacoResizeCb?.([], {} as ResizeObserver) })
      expect(layoutSpy).toHaveBeenCalled()

      // 3. Filtering while on 'Query & Script' tab finds 'Project Id' from 'General' tab and 'API Token' from 'Security' tab
      act(() => { setInputValue(filterInput, 'Project Id') })
      expect(host.querySelector('#ssis-ext-prop-ProjectId')).not.toBeNull()
      expect(host.querySelector('[data-testid="ssis-ext-monaco-pane"]')).toBeNull()

      // Filtering for a code prop finds 'BigQuery SQL'
      act(() => { setInputValue(filterInput, 'BigQuery') })
      expect(host.querySelector('[data-testid="ssis-ext-monaco-pane"]')).not.toBeNull()

      // Filtering with zero matches shows empty state and Clear filter restores view
      act(() => { setInputValue(filterInput, 'no-such-prop-xyz') })
      const emptyState = host.querySelector('[data-testid="ssis-ext-empty-filter"]')!
      expect(emptyState).not.toBeNull()
      act(() => { emptyState.querySelector('button')!.click() })
      expect(filterInput.value).toBe('')

      // 4. Typing a sensitive secret & saving scrubs the plaintext draft immediately on ok
      act(() => { setInputValue(filterInput, 'API Token') })
      const secretInput = host.querySelector<HTMLInputElement>('#ssis-ext-prop-ApiToken')!
      act(() => { setInputValue(secretInput, 'SUPER_SECRET_TOKEN_99') })
      expect(secretInput.value).toBe('SUPER_SECRET_TOKEN_99')

      await act(async () => {
        saveBtn.click()
        await Promise.resolve()
      })
      expect(onApply).toHaveBeenCalledWith([
        { name: 'ApiToken', value: 'SUPER_SECRET_TOKEN_99', isSensitive: true }
      ])
      expect(secretInput.value).toBe('')

      // 5. Changing `data` prop resyncs drafts and clears previous state
      const data2 = makeData('BQ Task B', 'analytics-b')
      act(() => {
        root.render(createElement(WorkbenchProvider, {
          workbench: fakeWorkbench as never,
          children: createElement(RemoteExtensionEditorModal, {
            data: data2,
            busy: false,
            onApply,
            onClose
          })
        }))
      })
      const generalTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('General'))!
      act(() => { generalTab.click() })
      const projInput = host.querySelector<HTMLInputElement>('#ssis-ext-prop-ProjectId')!
      expect(projInput.value).toBe('analytics-b')
    } finally {
      ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = origRO
    }
  })
})

describe('RemoteHostsModal fixes (P2-01 & P2-19)', () => {
  const emptySnapshot: SsisRemoteHostsSnapshot = {
    secretStorageAvailable: true,
    hosts: []
  }

  it('disables submit on invalid URI, surfaces refresh errors, scrubs secrets on close, and guards unmounted async updates', async () => {
    const onRefresh = vi.fn(async () => { throw new Error('Network unreachable') })
    const sampleProfile = {
      id: 'h1',
      targetId: 'remote:h1',
      label: 'WIN-ETL-01',
      host: '10.0.1.25',
      port: 47921,
      transport: 'mtls' as const,
      serverFingerprintSha256: 'a'.repeat(64),
      clientThumbprintSha256: 'b'.repeat(64),
      pairedAtUtc: new Date().toISOString(),
      certExpiresAtUtc: new Date(Date.now() + 86400000).toISOString(),
      status: 'connected' as const
    }
    const onPair = vi.fn(async () => sampleProfile)
    const onTest = vi.fn(async () => ({ ok: true, hostId: 'h1', latencyMs: 5, status: 'connected' as const, message: 'ok' }))
    const onProbe = vi.fn(async () => sampleProfile)
    const onRenew = vi.fn(async () => sampleProfile)
    const onRemove = vi.fn(async () => {})
    const onClose = vi.fn()

    const { host, root } = mount(createElement(RemoteHostsModal, {
      snapshot: emptySnapshot,
      busy: false,
      onRefresh,
      onPair,
      onTest,
      onProbe,
      onRenew,
      onRemove,
      onClose
    }))

    expect([...host.querySelectorAll('[role="tab"]')].map(tab => tab.textContent)).toEqual(['Paired Hosts 0', 'Pair New Host'])

    // 1. Clicking Refresh when onRefresh rejects displays error banner cleanly
    const refreshBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Refresh'))!
    await act(async () => {
      refreshBtn.click()
      await Promise.resolve()
    })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Network unreachable')

    // 2. Switch to Pair New Host tab: submit is disabled when URI is empty or invalid, enabled on valid URI
    const pairTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Pair New Host'))!
    act(() => { pairTab.click() })
    const submitBtn = host.querySelector<HTMLButtonElement>('[data-testid="ssis-remote-hosts-submit-pair"]')!
    expect(submitBtn.disabled).toBe(true)

    const uriInput = host.querySelector<HTMLInputElement>('#ssis-pair-uri')!
    act(() => { setInputValue(uriInput, 'not-a-valid-uri') })
    expect(submitBtn.disabled).toBe(true)

    const validUri = `varia-pair://10.0.1.25:47921?fp=${'a'.repeat(64)}&token=secret-token-123456`
    act(() => { setInputValue(uriInput, validUri) })
    expect(submitBtn.disabled).toBe(false)

    // 3. Closing scrubs pairingUri secret before calling onClose
    const closeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Close')!
    act(() => { closeBtn.click() })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(uriInput.value).toBe('')

    // 4. Unmounting while an async refresh is in flight does not throw or log React warnings
    let rejectSlowRefresh: ((err: Error) => void) | null = null
    const slowRefresh = vi.fn(() => new Promise<void>((_res, rej) => { rejectSlowRefresh = rej }))
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const second = mount(createElement(RemoteHostsModal, {
      snapshot: emptySnapshot,
      busy: false,
      onRefresh: slowRefresh,
      onPair,
      onTest,
      onProbe,
      onRenew,
      onRemove,
      onClose: vi.fn()
    }))
    const refreshBtn2 = [...second.host.querySelectorAll('button')].find(b => b.textContent?.includes('Refresh'))!
    act(() => { refreshBtn2.click() })
    act(() => { second.root.unmount() })
    activeRoots.pop()
    await act(async () => {
      rejectSlowRefresh!(new Error('late error'))
      await Promise.resolve()
    })
    expect(errSpy).not.toHaveBeenCalled()
    act(() => { root.unmount() })
    activeRoots.pop()
  })
})
