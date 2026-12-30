// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisStudioApi } from '../src/shared/contracts'
import type { SsisWinFormsActiveSession } from '../src/shared/ssis-studio/winforms'
import { SsisStudioService, emptySsisWorkspace } from '../src/renderer/src/ssis-studio/SsisStudioService'
import WinFormsOverlay from '../src/renderer/src/ssis-studio/WinFormsOverlay'
import { WinFormsOverlayPortal } from '../src/renderer/src/ssis-studio/SsisStudioModals'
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

describe('WinFormsOverlay & SsisStudioService WinForms state', () => {
  it('renders task metadata, SQL Server band, Bring Dialog to Front, and Force-Close Windows SSIS Editor buttons', async () => {
    const onBringToFront = vi.fn(async () => ({ focused: true, active: true, hasWindow: true }))
    const onForceClose = vi.fn(async () => ({ closed: true, hadActiveSession: true }))

    const host = mount(createElement(WinFormsOverlay, {
      session: sampleTaskSession,
      onBringToFront,
      onForceClose
    }))

    const dialog = host.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(host.textContent).toContain('Windows SSIS Editor Active')
    expect(host.textContent).toContain('Execute SQL — Truncate Staging')
    expect(host.textContent).toContain('Execute SQL Task')
    expect(host.textContent).toContain('SQL Server 2022 (16.0)')
    expect(host.textContent).toContain('DimCustomerLoad.dtsx')
    expect(host.textContent).toContain('Control Flow Task (IDtsTaskUI)')

    const buttons = [...host.querySelectorAll('button')]
    const bringBtn = buttons.find(b => b.textContent?.includes('Bring Dialog to Front'))
    const forceBtn = buttons.find(b => b.textContent?.includes('Force-Close Windows SSIS Editor'))
    expect(bringBtn).toBeDefined()
    expect(forceBtn).toBeDefined()

    // Clicking Bring Dialog to Front calls callback and shows confirmation status.
    await act(async () => { bringBtn!.click() })
    expect(onBringToFront).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('Brought the Windows SSIS editor to the foreground.')

    // Clicking Force-Close Windows SSIS Editor invokes destructive recovery callback.
    await act(async () => { forceBtn!.click() })
    expect(onForceClose).toHaveBeenCalledTimes(1)
  })

  it('renders Data Flow component (IDtsComponentUI) and SQL 2019/2025 band labels cleanly', () => {
    const compSession: SsisWinFormsActiveSession = {
      ...sampleTaskSession,
      targetKind: 'component',
      targetName: 'OLE DB Source — Customers',
      targetTypeLabel: 'OLE DB Source',
      targetBand: '17.0',
      state: 'opening'
    }
    const host = mount(createElement(WinFormsOverlay, {
      session: compSession,
      onBringToFront: async () => ({ focused: false, active: true, hasWindow: false }),
      onForceClose: async () => ({ closed: true, hadActiveSession: true })
    }))

    expect(host.textContent).toContain('OLE DB Source — Customers')
    expect(host.textContent).toContain('Data Flow Component (IDtsComponentUI)')
    expect(host.textContent).toContain('SQL Server 2025 (17.0)')
    expect(host.textContent).toContain('Starting Host')
  })

  it('syncs winFormsSession through SsisStudioService onWinFormsChanged and clears overlay on forceCloseWinFormsHost', async () => {
    let winFormsListener: ((session: SsisWinFormsActiveSession | null) => void) | undefined
    const forceCloseSpy = vi.fn(async () => ({ ok: true as const, value: { closed: true, hadActiveSession: true } }))

    const mockApi: Partial<SsisStudioApi> = {
      getWorkspace: async () => ({ ok: true, value: emptySsisWorkspace('win32') }),
      listRecent: async () => ({ ok: true, value: [] }),
      listVault: async () => ({ ok: true, value: { available: false, entries: [] } }),
      getWinFormsState: async () => ({ ok: true, value: null }),
      forceCloseWinFormsHost: forceCloseSpy,
      bringWinFormsToFront: async () => ({ ok: true, value: { focused: true, active: true, hasWindow: true } }),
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
    winFormsListener?.(sampleTaskSession)
    expect(service.getSnapshot().winFormsSession).toEqual(sampleTaskSession)

    const btf = await service.bringWinFormsToFront()
    expect(btf).toEqual({ focused: true, active: true, hasWindow: true })

    const forced = await service.forceCloseWinFormsHost()
    expect(forceCloseSpy).toHaveBeenCalledTimes(1)
    expect(forced).toEqual({ closed: true, hadActiveSession: true })
    expect(service.getSnapshot().winFormsSession).toBeNull()
  })

  it('disables Force-Close during saving/closing and stops pointerdown propagation on backdrop', async () => {
    const onBringToFront = vi.fn(async () => ({ focused: true, active: true, hasWindow: true }))
    const onForceClose = vi.fn(async () => ({ closed: true, hadActiveSession: true }))
    const parentPointerDown = vi.fn()

    for (const state of ['saving', 'closing'] as const) {
      const host = mount(createElement(
        'div',
        { onPointerDown: parentPointerDown },
        createElement(WinFormsOverlay, {
          session: { ...sampleTaskSession, state },
          onBringToFront,
          onForceClose
        })
      ))

      const buttons = [...host.querySelectorAll('button')]
      const forceBtn = buttons.find(b => b.textContent?.includes('Force-Close Windows SSIS Editor'))
      const bringBtn = buttons.find(b => b.textContent?.includes('Bring Dialog to Front'))
      expect(forceBtn?.disabled).toBe(true)
      expect(bringBtn?.disabled).toBe(true)

      await act(async () => { forceBtn!.click() })
      expect(onForceClose).not.toHaveBeenCalled()

      const backdrop = host.querySelector('.ssis-winforms-backdrop')!
      act(() => {
        backdrop.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      })
      expect(parentPointerDown).not.toHaveBeenCalled()
    }
  })

  it('portals WinFormsOverlay outside a hidden/inert [data-workspace="ssis"] host into the active window body with pagehide fallback', () => {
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
        session: sampleTaskSession,
        onBringToFront: async () => ({ focused: true, active: true, hasWindow: true }),
        onForceClose: async () => ({ closed: true, hadActiveSession: true })
      }))
    })
    cleanups.push(() => { act(() => { root.unmount() }); ssisLayer.remove() })

    // Overlay is NOT trapped inside the hidden/inert SSIS layer; it lives directly in the active popout body.
    expect(ssisLayer.querySelector('[role="dialog"]')).toBeNull()
    expect(popoutDoc.body.querySelector('[role="dialog"]')).not.toBeNull()

    // When the invoking popout closes, the portal falls back to Main Window's document.body so recovery controls stay reachable.
    ;(fakePopout as { closed: boolean }).closed = true
    act(() => {
      for (const fn of popoutListeners.get('pagehide') ?? []) fn()
    })
    expect(popoutDoc.body.querySelector('[role="dialog"]')).toBeNull()
    expect(document.body.querySelector(':scope > .ssis-winforms-backdrop [role="dialog"]')).not.toBeNull()
  })
})
