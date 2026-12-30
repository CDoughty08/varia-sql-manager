// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisStudioApi } from '../src/shared/contracts'
import type { SsisDataFlowComponentDto } from '../src/shared/ssis-studio/dataflow'
import { hasRemoteWinFormsSupport, type SsisWinFormsActiveSession } from '../src/shared/ssis-studio/winforms'
import { commandCatalog } from '../src/shared/commands/catalog'
import { CommandService } from '../src/renderer/src/core/commands'
import { ssisStudioContribution } from '../src/renderer/src/contributions/ssis-studio'
import { SsisStudioService, emptySsisWorkspace } from '../src/renderer/src/ssis-studio/SsisStudioService'
import WinFormsOverlay from '../src/renderer/src/ssis-studio/WinFormsOverlay'
import { WinFormsOverlayPortal } from '../src/renderer/src/ssis-studio/SsisStudioModals'
import SsisEditorModal from '../src/renderer/src/ssis-studio/editors/SsisEditorModal'
import { windows } from '../src/renderer/src/core/windows'

const cleanups: (() => void)[] = []
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  return host
}

const sampleTaskSession: SsisWinFormsActiveSession = {
  sessionId: 'wf-session-1',
  packageId: 'pkg-1',
  packageName: 'DimCustomerLoad.dtsx',
  targetKind: 'task',
  targetName: 'Execute SQL — Truncate Staging',
  targetTypeLabel: 'Execute SQL Task',
  targetBand: '16.0',
  startedAt: '2026-12-04T19:00:00.000Z',
  state: 'open'
}

const sampleCompSession: SsisWinFormsActiveSession = {
  sessionId: 'wf-session-2',
  packageId: 'pkg-2',
  packageName: 'FactOrdersLoad.dtsx',
  targetKind: 'component',
  targetName: 'OLE DB Source — Customers',
  targetTypeLabel: 'OLE DB Source',
  targetBand: '17.0',
  startedAt: '2026-12-04T19:01:00.000Z',
  state: 'opening'
}

describe('WinFormsOverlay non-blocking chip/popover & SsisStudioService WinForms state', () => {
  it('renders a non-blocking floating chip without stealing focus or mounting an aria-modal backdrop, and expands to per-session controls', async () => {
    const existingInput = document.createElement('input')
    document.body.appendChild(existingInput)
    existingInput.focus()
    expect(document.activeElement).toBe(existingInput)

    const onBringToFront = vi.fn(async () => ({ focused: true, active: true, hasWindow: true }))
    const onForceClose = vi.fn(async () => ({ closed: true, hadActiveSession: true }))

    const host = mount(createElement(WinFormsOverlay, {
      sessions: [sampleTaskSession],
      onBringToFront,
      onForceClose
    }))

    // Option C + #1728: NEVER renders a blocking modal backdrop and NEVER steals focus on mount!
    expect(host.querySelector('.ssis-winforms-backdrop')).toBeNull()
    expect(host.querySelector('[aria-modal="true"]')).toBeNull()
    expect(document.activeElement).toBe(existingInput)

    const chipBtn = host.querySelector<HTMLButtonElement>('.ssis-winforms-chip')
    expect(chipBtn).not.toBeNull()
    expect(chipBtn?.textContent).toContain('Execute SQL — Truncate Staging')
    expect(chipBtn?.getAttribute('aria-expanded')).toBe('false')

    // Click the chip to expand the non-blocking session popover.
    act(() => { chipBtn!.click() })
    expect(chipBtn?.getAttribute('aria-expanded')).toBe('true')
    const popover = host.querySelector('[data-ssis-winforms-popover="true"]')
    expect(popover).not.toBeNull()
    expect(popover?.textContent).toContain('Windows SSIS Editor Active')
    expect(popover?.textContent).toContain('Execute SQL — Truncate Staging')
    expect(popover?.textContent).toContain('Execute SQL Task')
    expect(popover?.textContent).toContain('SQL Server 2022 (16.0)')
    expect(popover?.textContent).toContain('DimCustomerLoad.dtsx')
    expect(popover?.textContent).toContain('Control Flow Task (IDtsTaskUI)')

    const buttons = [...popover!.querySelectorAll('button')]
    const bringBtn = buttons.find(b => b.textContent?.includes('Bring Dialog to Front'))
    const forceBtn = buttons.find(b => b.textContent?.includes('Force-Close Windows SSIS Editor'))
    expect(bringBtn).toBeDefined()
    expect(forceBtn).toBeDefined()

    // Clicking Bring Dialog to Front calls callback with exact sessionId and shows confirmation status.
    await act(async () => { bringBtn!.click() })
    expect(onBringToFront).toHaveBeenCalledWith('wf-session-1')
    expect(popover?.textContent).toContain('Brought the Windows SSIS editor to the foreground.')

    // Clicking Force-Close invokes callback with exact sessionId.
    await act(async () => { forceBtn!.click() })
    expect(onForceClose).toHaveBeenCalledWith('wf-session-1')
  })

  it('auto-expands the collapsed chip popover when quick Bring Dialog to Front fails so warning and Force-Close surface immediately', async () => {
    const onBringToFront = vi.fn(async () => ({ focused: false, active: true, hasWindow: false }))
    const onForceClose = vi.fn(async () => ({ closed: true, hadActiveSession: true }))

    const host = mount(createElement(WinFormsOverlay, {
      sessions: [sampleTaskSession],
      onBringToFront,
      onForceClose
    }))

    expect(host.querySelector('[data-ssis-winforms-popover="true"]')).toBeNull()
    const quickBring = host.querySelector<HTMLButtonElement>('.ssis-winforms-chip-action')
    expect(quickBring).not.toBeNull()
    await act(async () => { quickBring!.click() })
    expect(onBringToFront).toHaveBeenCalledWith('wf-session-1')

    const popover = host.querySelector('[data-ssis-winforms-popover="true"]')
    expect(popover).not.toBeNull()
    expect(popover?.textContent).toContain('still initializing')
    expect(popover?.textContent).toContain('Force-Close Windows SSIS Editor')
  })

  it('renders multiple concurrent package sessions side by side with per-session controls and Force-Close All', async () => {
    const onBringToFront = vi.fn(async () => ({ focused: true, active: true, hasWindow: true }))
    const onForceClose = vi.fn(async () => ({ closed: true, hadActiveSession: true }))

    const host = mount(createElement(WinFormsOverlay, {
      sessions: [sampleTaskSession, sampleCompSession],
      onBringToFront,
      onForceClose,
      defaultExpanded: true
    }))

    expect(host.textContent).toContain('2 Windows SSIS Editors')
    expect(host.textContent).toContain('OLE DB Source — Customers')
    expect(host.textContent).toContain('Data Flow Component (IDtsComponentUI)')
    expect(host.textContent).toContain('SQL Server 2025 (17.0)')
    expect(host.textContent).toContain('Starting host')

    const compCard = host.querySelector('[data-ssis-winforms-session="wf-session-2"]')!
    const compBring = [...compCard.querySelectorAll('button')].find(b => b.textContent?.includes('Bring Dialog to Front'))!
    await act(async () => { compBring.click() })
    expect(onBringToFront).toHaveBeenCalledWith('wf-session-2')

    const forceAll = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Force-Close All Host Editors'))!
    await act(async () => { forceAll.click() })
    expect(onForceClose).toHaveBeenCalledWith(undefined)
  })

  it('syncs single and multi-session WinForms payloads in SsisStudioService and clears only the closed session on per-session forceClose', async () => {
    let winFormsListener: ((payload: SsisWinFormsActiveSession | readonly SsisWinFormsActiveSession[] | null) => void) | undefined
    const forceCloseSpy = vi.fn(async (_sessionId?: string) => ({ ok: true as const, value: { closed: true, hadActiveSession: true } }))
    const bringSpy = vi.fn(async (_sessionId?: string) => ({ ok: true as const, value: { focused: true, active: true, hasWindow: true } }))

    const mockApi: Partial<SsisStudioApi> = {
      getWorkspace: async () => ({ ok: true, value: emptySsisWorkspace('win32') }),
      listRecent: async () => ({ ok: true, value: [] }),
      listVault: async () => ({ ok: true, value: { available: false, entries: [] } }),
      getWinFormsState: async () => ({ ok: true, value: [] }),
      forceCloseWinFormsHost: forceCloseSpy,
      bringWinFormsToFront: bringSpy,
      onWorkspaceChanged: () => () => {},
      onRecentChanged: () => () => {},
      onWinFormsChanged: cb => {
        winFormsListener = cb
        return () => { winFormsListener = undefined }
      }
    }

    const service = new SsisStudioService({
      platform: 'win32',
      confirmClose: async () => ({ ok: true, value: 'discard' }),
      ssisStudio: mockApi as SsisStudioApi
    })
    cleanups.push(() => service.dispose())

    expect(service.getSnapshot().winFormsSession).toBeNull()
    expect(service.getSnapshot().winFormsSessions).toEqual([])

    // Legacy single-session payload normalizes cleanly.
    winFormsListener?.(sampleTaskSession)
    expect(service.getSnapshot().winFormsSession).toEqual(sampleTaskSession)
    expect(service.getSnapshot().winFormsSessions).toEqual([sampleTaskSession])

    // Multi-session array payload updates winFormsSessions and keeps winFormsSession as latest.
    winFormsListener?.([sampleTaskSession, sampleCompSession])
    expect(service.getSnapshot().winFormsSessions).toEqual([sampleTaskSession, sampleCompSession])
    expect(service.getSnapshot().winFormsSession).toEqual(sampleCompSession)

    const btf = await service.bringWinFormsToFront('wf-session-1')
    expect(bringSpy).toHaveBeenCalledWith('wf-session-1')
    expect(btf).toEqual({ focused: true, active: true, hasWindow: true })

    // Per-session force-close clears ONLY wf-session-1 locally, preserving wf-session-2.
    const forced = await service.forceCloseWinFormsHost('wf-session-1')
    expect(forceCloseSpy).toHaveBeenCalledWith('wf-session-1')
    expect(forced).toEqual({ closed: true, hadActiveSession: true })
    expect(service.getSnapshot().winFormsSessions).toEqual([sampleCompSession])
    expect(service.getSnapshot().winFormsSession).toEqual(sampleCompSession)

    // Full force-close clears remaining sessions.
    await service.forceCloseWinFormsHost()
    expect(service.getSnapshot().winFormsSessions).toEqual([])
    expect(service.getSnapshot().winFormsSession).toBeNull()
  })

  it('disables per-session Force-Close and Bring to Front during saving/closing', async () => {
    const onBringToFront = vi.fn(async () => ({ focused: true, active: true, hasWindow: true }))
    const onForceClose = vi.fn(async () => ({ closed: true, hadActiveSession: true }))

    for (const state of ['saving', 'closing'] as const) {
      const host = mount(createElement(WinFormsOverlay, {
        sessions: [{ ...sampleTaskSession, state }],
        onBringToFront,
        onForceClose,
        defaultExpanded: true
      }))

      const popover = host.querySelector('[data-ssis-winforms-popover="true"]')!
      const buttons = [...popover.querySelectorAll('button')]
      const forceBtn = buttons.find(b => b.textContent?.includes('Force-Close Windows SSIS Editor'))
      const bringBtn = buttons.find(b => b.textContent?.includes('Bring Dialog to Front'))
      expect(forceBtn?.disabled).toBe(true)
      expect(bringBtn?.disabled).toBe(true)

      await act(async () => { forceBtn!.click() })
      expect(onForceClose).not.toHaveBeenCalled()
    }
  })

  it('portals non-blocking WinFormsOverlay outside a hidden/inert [data-workspace="ssis"] host into active popout body with pagehide fallback', () => {
    const ssisLayer = document.createElement('div')
    ssisLayer.setAttribute('data-workspace', 'ssis')
    ssisLayer.setAttribute('inert', '')
    ssisLayer.style.visibility = 'hidden'
    document.body.appendChild(ssisLayer)

    const popoutDoc = document.implementation.createHTMLDocument('SSIS Popout')
    const popoutListeners = new Map<string, Set<() => void>>()
    const fakePopout = {
      closed: false,
      document: popoutDoc,
      addEventListener: (event: string, fn: () => void) => {
        const set = popoutListeners.get(event) ?? new Set()
        set.add(fn)
        popoutListeners.set(event, set)
      },
      removeEventListener: (event: string, fn: () => void) => {
        popoutListeners.get(event)?.delete(fn)
      }
    } as unknown as Window

    vi.spyOn(windows, 'active').mockReturnValue(fakePopout)

    const root = createRoot(ssisLayer)
    act(() => {
      root.render(createElement(WinFormsOverlayPortal, {
        sessions: [sampleTaskSession],
        onBringToFront: async () => ({ focused: true, active: true, hasWindow: true }),
        onForceClose: async () => ({ closed: true, hadActiveSession: true })
      }))
    })
    cleanups.push(() => { act(() => { root.unmount() }); ssisLayer.remove() })

    expect(ssisLayer.querySelector('[data-ssis-winforms-chip="true"]')).toBeNull()
    expect(popoutDoc.body.querySelector('[data-ssis-winforms-chip="true"]')).not.toBeNull()

    ;(fakePopout as { closed: boolean }).closed = true
    act(() => {
      for (const fn of popoutListeners.get('pagehide') ?? []) fn()
    })
    expect(popoutDoc.body.querySelector('[data-ssis-winforms-chip="true"]')).toBeNull()
    expect(document.body.querySelector(':scope > .ssis-winforms-dock [data-ssis-winforms-chip="true"]')).not.toBeNull()
  })
})

describe('Data Flow component WinForms trigger, deferred opening handshake, and Remote Windows host support (#1727, #1736, #1765)', () => {
  const sampleComponent: SsisDataFlowComponentDto = {
    id: '101',
    refId: 'Package\\Data Flow Task\\OLE DB Source',
    name: 'OLE DB Source',
    kind: 'OleDbSource',
    role: 'Source',
    displayLabel: 'OLE DB Source',
    componentClassId: 'Microsoft.OLEDBSource',
    inputs: [],
    outputs: [],
    columns: [],
    properties: []
  }

  it('exposes Open Windows SSIS Editor in SsisEditorModal for Data Flow components and defers close until opening handshake starts', async () => {
    let signalHandshake: (() => void) | undefined
    let resolveOpen!: () => void
    const onClose = vi.fn()
    const onOpenWinForms = vi.fn((hooks?: { readonly onOpeningStarted?: () => void }) => {
      signalHandshake = hooks?.onOpeningStarted
      return new Promise<void>(resolve => { resolveOpen = resolve })
    })

    const host = mount(createElement(SsisEditorModal, {
      target: {
        kind: 'component',
        component: sampleComponent,
        upstreamColumns: [],
        onApply: vi.fn()
      },
      packageId: 'pkg-df',
      connections: [],
      onOpenWinForms,
      onClose
    }))

    const wfBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Open Windows SSIS Editor'))
    expect(wfBtn).toBeDefined()
    expect(wfBtn?.disabled).toBe(false)

    // Click starts async open: modal stays mounted with spinning "Opening Windows SSIS Editor…" and blocks duplicate clicks.
    act(() => { wfBtn!.click() })
    expect(onOpenWinForms).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    expect(host.textContent).toContain('Opening Windows SSIS Editor…')
    expect(wfBtn?.disabled).toBe(true)

    // Duplicate click while opening is ignored.
    act(() => { wfBtn!.click() })
    expect(onOpenWinForms).toHaveBeenCalledTimes(1)

    // Once opening handshake begins, modal closes cleanly!
    act(() => { signalHandshake?.() })
    expect(onClose).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveOpen()
      await Promise.resolve()
    })
  })

  it('passes ignoreDirtyDocId on dirty SsisEditorModal Discard & Open and preserves dirty state if launch cancels before onOpeningStarted', async () => {
    let capturedHooks: { readonly onOpeningStarted?: () => void; readonly ignoreDirtyDocId?: string } | undefined
    let resolveLaunch!: () => void
    const onClose = vi.fn()
    const onOpenWinForms = vi.fn((hooks?: { readonly onOpeningStarted?: () => void; readonly ignoreDirtyDocId?: string }) => {
      capturedHooks = hooks
      return new Promise<void>(resolve => { resolveLaunch = resolve })
    })

    const host = mount(createElement(SsisEditorModal, {
      target: {
        kind: 'component',
        component: sampleComponent,
        upstreamColumns: [],
        forceGeneric: true,
        onApply: vi.fn()
      },
      packageId: 'pkg-df-dirty',
      connections: [],
      onOpenWinForms,
      onClose
    }))

    // Make modal dirty via Name field edit.
    const nameInput = host.querySelector<HTMLInputElement>('input[type="text"]')!
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      nativeSetter.call(nameInput, 'OLE DB Source Renamed')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
      nameInput.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(host.textContent).toContain('Unsaved')

    // Click Open Windows SSIS Editor -> shows in-footer confirmation first.
    const wfBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Open Windows SSIS Editor'))!
    act(() => { wfBtn.click() })
    expect(onOpenWinForms).not.toHaveBeenCalled()

    // Click Discard & Open -> launches with ignoreDirtyDocId so parent skips duplicate dirty-editor prompt!
    const discardBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Discard & Open'))!
    act(() => { discardBtn.click() })
    expect(onOpenWinForms).toHaveBeenCalledTimes(1)
    expect(capturedHooks?.ignoreDirtyDocId).toBe('ssis-editor:pkg-df-dirty:comp:101')
    expect(onClose).not.toHaveBeenCalled()

    // If parent save is canceled before onOpeningStarted fires, modal stays open with its Unsaved pill intact!
    await act(async () => {
      resolveLaunch()
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(host.textContent).toContain('Unsaved')

    // On a subsequent confirmed open where onOpeningStarted DOES fire, modal closes cleanly.
    act(() => { wfBtn.click() })
    const discardBtn2 = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Discard & Open'))!
    act(() => { discardBtn2.click() })
    act(() => { capturedHooks?.onOpeningStarted?.() })
    expect(onClose).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolveLaunch()
      await Promise.resolve()
    })
  })

  it('computes remote WinForms availability accurately and gates ssisCanvas.openWinFormsEditor per-package and for Data Flow components', () => {
    expect(hasRemoteWinFormsSupport(null, null)).toBe(false)
    expect(hasRemoteWinFormsSupport({
      selectedTargetId: 'auto',
      resolvedTargetId: 'remote:win-1',
      targets: [{
        targetId: 'remote:win-1',
        kind: 'remoteWindows',
        label: 'Windows Host',
        shortLabel: 'WIN',
        available: true,
        capabilities: {
          targetId: 'remote:win-1',
          kind: 'remoteWindows',
          os: 'win32',
          arch: 'x64',
          remoteWinFormsModes: ['embedded-stream']
        }
      }]
    }, null)).toBe(true)

    // Context menu catalog now permits Data Flow components (no !ssisCanvasIsDataFlow exclusion).
    expect(commandCatalog['ssisCanvas.openWinFormsEditor'].menus?.[0]?.when).toBe("ssisCanvasTargetKind == 'task' && !ssisCanvasMultiSelected")

    // Command `when` predicate enables on non-Windows when a paired Remote Windows host advertises WinForms,
    // blocks ONLY pkg-1 (active session), and allows pkg-2 and Data Flow (df:pkg-2) side by side!
    const commands = new CommandService()
    const snapshot = {
      workspace: { ...emptySsisWorkspace('darwin'), trusted: true, hostState: { supported: false, status: 'unsupported' as const, reason: 'windows-only' as const } },
      workspaces: [],
      winFormsSession: sampleTaskSession,
      winFormsSessions: [sampleTaskSession],
      executionTargets: {
        selectedTargetId: 'auto',
        resolvedTargetId: 'remote:win-1',
        targets: [{
          targetId: 'remote:win-1',
          kind: 'remoteWindows' as const,
          label: 'Remote Windows',
          shortLabel: 'WIN',
          available: true,
          capabilities: {
            targetId: 'remote:win-1',
            kind: 'remoteWindows' as const,
            os: 'win32' as const,
            arch: 'x64',
            remoteWinFormsModes: ['rdp-remoteapp' as const]
          }
        }]
      },
      remoteHosts: { hosts: [], secretStorageAvailable: true }
    }
    const fakeStudio = {
      getSnapshot: () => snapshot,
      solutionForPackage: () => snapshot.workspace
    } as unknown as SsisStudioService
    const registered = ssisStudioContribution({
      commands,
      ssisStudio: fakeStudio,
      ssisDocuments: {} as never
    })
    cleanups.push(() => registered.dispose())

    // Same package (pkg-1) is blocked while its native WinForms editor is open.
    expect(commands.canRun('ssisCanvas.openWinFormsEditor', {
      target: { kind: 'ssisCanvas', packageId: 'pkg-1', scopeKey: 'ControlFlow', targetKind: 'task', nodeId: 't1' }
    })).toBe(false)

    // Different package (pkg-2) and its Data Flow (df:pkg-2) are ALLOWED side by side on macOS with paired remote host!
    expect(commands.canRun('ssisCanvas.openWinFormsEditor', {
      target: { kind: 'ssisCanvas', packageId: 'pkg-2', scopeKey: 'ControlFlow', targetKind: 'task', nodeId: 't2' }
    })).toBe(true)
    expect(commands.canRun('ssisCanvas.openWinFormsEditor', {
      target: { kind: 'ssisCanvas', packageId: 'df:pkg-2', scopeKey: 'DataFlow', targetKind: 'task', nodeId: 'c1', isDataFlow: true }
    })).toBe(true)
  })
})
