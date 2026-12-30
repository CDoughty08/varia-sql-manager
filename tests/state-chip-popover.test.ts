// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import StateChipPopover from '../src/renderer/src/kit/StateChipPopover'
import {
  getStatePopoverStackOffset,
  registerStatePopover,
  updateStatePopoverHeight
} from '../src/renderer/src/kit/state-popover-coordinator'
import NotificationBell from '../src/renderer/src/kit/NotificationBell'
import Toasts from '../src/renderer/src/kit/Toasts'
import { windows } from '../src/renderer/src/core/windows'
import { keepToastsClear, toastOffset, useToastClearance } from '../src/renderer/src/kit/toast-clearance'
import { NotificationService } from '../src/renderer/src/core/notifications'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { minimapVisibilityStore, registerVisibleMinimap } from '../src/renderer/src/ssis-studio/canvas/minimap-visibility'
import { settle } from './fixtures/settle'
import { manualTimers, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(fn => fn())
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function mountIn(doc: Document, element: ReturnType<typeof createElement>) {
  const host = doc.createElement('div')
  doc.body.append(host)
  const root = createRoot(host)
  const dispose = () => {
    act(() => { root.unmount() })
    host.remove()
  }
  cleanups.push(dispose)
  act(() => { root.render(element) })
  return { host, root, dispose }
}

/** Presses Tab: whether the page took the key, and what has the focus after it. */
const tab = (shiftKey: boolean) => {
  const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
  act(() => { document.activeElement!.dispatchEvent(event) })
  return [event.defaultPrevented, document.activeElement!.textContent]
}

describe('state-popover-coordinator', () => {
  it('isolates transient mutual exclusion per ownerDocument and stacks pinned popovers on the same edge', () => {
    const docA = document.implementation.createHTMLDocument('window-a')
    const docB = document.implementation.createHTMLDocument('window-b')

    const closeA1 = vi.fn()
    const closeA2 = vi.fn()
    const closeB1 = vi.fn()
    const unA1 = registerStatePopover(docA, { id: 'a1', pinned: false, placement: 'above', edge: 'end', close: closeA1, notify: vi.fn() })
    const unB1 = registerStatePopover(docB, { id: 'b1', pinned: false, placement: 'above', edge: 'end', close: closeB1, notify: vi.fn() })
    // Opening in docB must NOT close transient popover in docA.
    expect(closeA1).not.toHaveBeenCalled()

    // Opening a second transient popover in docA closes the first transient popover in docA, but leaves docB open.
    const unA2 = registerStatePopover(docA, { id: 'a2', pinned: false, placement: 'above', edge: 'end', close: closeA2, notify: vi.fn() })
    expect(closeA1).toHaveBeenCalledTimes(1)
    expect(closeB1).not.toHaveBeenCalled()
    unA1(); unA2(); unB1()

    // Pinned popovers on the same edge compute vertical stack offsets and notify peers on height updates and unmount.
    const notifyP1 = vi.fn()
    const notifyP2 = vi.fn()
    const unP1 = registerStatePopover(docA, { id: 'p1', pinned: true, placement: 'above', edge: 'start', close: vi.fn(), notify: notifyP1 })
    const unP2 = registerStatePopover(docA, { id: 'p2', pinned: true, placement: 'above', edge: 'start', close: vi.fn(), notify: notifyP2 })
    updateStatePopoverHeight(docA, 'p1', 80)
    expect(getStatePopoverStackOffset(docA, 'p1')).toBe(0)
    expect(getStatePopoverStackOffset(docA, 'p2')).toBe(88)
    expect(notifyP2).toHaveBeenCalled()

    unP1()
    expect(getStatePopoverStackOffset(docA, 'p2')).toBe(0)
    unP2()
  })
})

describe('StateChipPopover', () => {
  it('lets a toolbar trigger use ordinary button metrics without inheriting chip styles', () => {
    const { host } = mountIn(document, createElement(StateChipPopover, {
      open: false, onOpenChange: vi.fn(), tone: 'info', triggerButton: { variant: 'secondary', size: 'dense' },
      triggerClassName: 'toolbar-action', triggerContent: 'Rename', children: null
    }))
    const trigger = host.querySelector('button')!
    expect(trigger.matches('.ui-button.toolbar-action[data-control-size="dense"][data-control-variant="secondary"]')).toBe(true)
    expect(trigger.classList.contains('state-chip-trigger')).toBe(false)
  })

  it('belongs to the output its chip or control is in, and to none elsewhere', () => {
    const popover = (label: string) => document.querySelector(`[aria-label="${label}"]`)!
    const props = { open: true, onOpenChange: vi.fn(), tone: 'info', dismissOnOutsideClick: false } as const
    const { host } = mountIn(document, createElement('div', null,
      createElement('section', { 'data-output-owner': 't1' },
        createElement(StateChipPopover, { ...props, triggerContent: 'chip', popoverAriaLabel: 'of a chip', children: 'text' }),
        createElement('button', { id: 'verb' })),
      createElement(StateChipPopover, { ...props, anchor: () => document.getElementById('verb'), popoverAriaLabel: 'of a control', children: 'text' }),
      createElement(StateChipPopover, { ...props, triggerContent: 'chip', popoverAriaLabel: 'elsewhere', children: 'text' })))
    expect(host.contains(popover('of a chip'))).toBe(false)
    expect(['of a chip', 'of a control', 'elsewhere'].map(label => popover(label).getAttribute('data-output-owner'))).toEqual(['t1', 't1', null])
  })

  it('closes a transient popover and hides a pinned one when another workspace covers its trigger, restoring the pinned popover on return', async () => {
    const layer = document.body.appendChild(document.createElement('div'))
    layer.className = 'workspace-layer'
    const open = { transient: true, pinned: true }
    const popover = (kind: 'transient' | 'pinned') => createElement(function Harness() {
      const [shown, setShown] = useState(true)
      open[kind] = shown
      return createElement(StateChipPopover, {
        open: shown,
        onOpenChange: setShown,
        tone: 'info',
        dismissOnOutsideClick: kind === 'transient',
        triggerContent: kind,
        popoverClassName: `layer-${kind}`,
        children: kind
      })
    })
    const host = layer.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    act(() => root.render([popover('pinned'), popover('transient')].map((element, key) => createElement('div', { key }, element))))
    expect(open).toEqual({ transient: true, pinned: true })
    expect(document.body.querySelector('.layer-pinned')).not.toBeNull()
    expect(document.body.querySelector('.layer-transient')).not.toBeNull()

    await act(async () => { layer.dataset.workspaceHidden = 'false'; await settle() })
    expect(open).toEqual({ transient: true, pinned: true })
    expect(document.body.querySelector('.layer-pinned')).not.toBeNull()

    await act(async () => { layer.dataset.workspaceHidden = 'true'; await settle() })
    expect(open).toEqual({ transient: false, pinned: true })
    expect(document.body.querySelector('.layer-transient')).toBeNull()
    expect(document.body.querySelector('.layer-pinned')).toBeNull()

    await act(async () => { delete layer.dataset.workspaceHidden; await settle() })
    expect(open).toEqual({ transient: false, pinned: true })
    expect(document.body.querySelector('.layer-transient')).toBeNull()
    expect(document.body.querySelector('.layer-pinned')).not.toBeNull()
  })

  it('says on its chip what is drawn, and leaves the focus alone when a hidden pinned popover is shown again', async () => {
    const layer = document.body.appendChild(document.createElement('div'))
    layer.className = 'workspace-layer'
    const host = layer.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))
    act(() => {
      root.render(createElement(StateChipPopover, {
        open: true, onOpenChange: vi.fn(), tone: 'warning', dismissOnOutsideClick: false, dismissOnModal: false, autoFocusPopover: true,
        triggerContent: 'Paused', popoverClassName: 'focused-pinned', children: createElement('button', null, 'Resume')
      }))
    })
    const chip = host.querySelector('button')!, drawn = () => document.body.querySelector('.focused-pinned')
    expect(drawn()!.contains(document.activeElement)).toBe(true)
    expect([chip.getAttribute('aria-expanded'), chip.getAttribute('aria-controls')]).toEqual(['true', drawn()!.id])

    await act(async () => { layer.dataset.workspaceHidden = 'true'; await settle() })
    expect(drawn()).toBeNull()
    expect([chip.getAttribute('aria-expanded'), chip.getAttribute('aria-controls')]).toEqual(['false', null])
    const elsewhere = document.body.appendChild(document.createElement('input'))
    elsewhere.focus()

    await act(async () => { delete layer.dataset.workspaceHidden; await settle() })
    expect([chip.getAttribute('aria-expanded'), chip.getAttribute('aria-controls')]).toEqual(['true', drawn()!.id])
    expect(document.activeElement).toBe(elsewhere)
  })

  it('does not draw a pinned popover opened while its workspace layer is already hidden, then shows it on return', async () => {
    const layer = document.body.appendChild(document.createElement('div'))
    layer.className = 'workspace-layer'
    layer.dataset.workspaceHidden = 'true'
    const host = layer.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))

    act(() => {
      root.render(createElement(StateChipPopover, {
        open: true,
        onOpenChange: vi.fn(),
        tone: 'warning',
        placement: 'below',
        align: 'end',
        dismissOnOutsideClick: false,
        dismissOnModal: false,
        triggerContent: 'Paused',
        popoverClassName: 'pre-hidden-pinned',
        children: 'Host PID 1234'
      }))
    })
    expect(document.body.querySelector('.pre-hidden-pinned')).toBeNull()

    await act(async () => { delete layer.dataset.workspaceHidden; await settle() })
    expect(document.body.querySelector('.pre-hidden-pinned')).not.toBeNull()
  })

  it('hides a pinned popover without positioning at fallback coordinates when its tab detaches or loses client rects, and restores it on return', async () => {
    const watching: { run: () => void; targets: Element[] }[] = []
    const Observer = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      readonly targets: Element[] = []
      constructor(run: () => void) { watching.push({ run, targets: this.targets }) }
      observe(target: Element) { this.targets.push(target) }
      unobserve() {}
      disconnect() { this.targets.length = 0 }
    } as unknown as typeof ResizeObserver
    cleanups.push(() => { globalThis.ResizeObserver = Observer })

    const layer = document.body.appendChild(document.createElement('div'))
    layer.className = 'workspace-layer'
    const panel = layer.appendChild(document.createElement('div'))
    let openState = true
    const root = createRoot(panel)
    cleanups.push(() => act(() => root.unmount()))

    act(() => {
      root.render(createElement(function Harness() {
        const [open, setOpen] = useState(true)
        openState = open
        return createElement(StateChipPopover, {
          open,
          onOpenChange: setOpen,
          tone: 'warning',
          placement: 'below',
          align: 'end',
          dismissOnOutsideClick: false,
          dismissOnModal: false,
          triggerContent: 'Paused',
          popoverClassName: 'tab-pinned-pop',
          children: 'Resume / Stop'
        })
      }))
    })

    const trigger = panel.querySelector<HTMLButtonElement>('button')!
    trigger.getBoundingClientRect = () => new DOMRect(600, 80, 72, 24)
    const rects = vi.spyOn(trigger, 'getClientRects').mockReturnValue([new DOMRect(600, 80, 72, 24)] as unknown as DOMRectList)
    act(() => { window.dispatchEvent(new Event('resize')) })
    const initialPop = document.body.querySelector<HTMLElement>('.tab-pinned-pop')!
    expect(initialPop).not.toBeNull()
    expect(initialPop.style.top).toBe('110px')

    // Simulate Dockview onlyWhenVisible detaching the package panel when switching to another package tab.
    panel.remove()
    rects.mockReturnValue([] as unknown as DOMRectList)
    trigger.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
    act(() => { for (const { run, targets } of [...watching]) if (targets.includes(trigger)) run() })
    expect(openState).toBe(true)
    expect(document.body.querySelector('.tab-pinned-pop')).toBeNull()

    // Re-attach the panel when returning to the paused package tab.
    layer.appendChild(panel)
    rects.mockReturnValue([new DOMRect(600, 80, 72, 24)] as unknown as DOMRectList)
    trigger.getBoundingClientRect = () => new DOMRect(600, 80, 72, 24)
    act(() => { for (const { run, targets } of [...watching]) if (targets.includes(trigger)) run() })
    const restoredPop = document.body.querySelector<HTMLElement>('.tab-pinned-pop')!
    expect(restoredPop).not.toBeNull()
    expect(restoredPop.style.top).toBe('110px')

    // Still on the page but no longer laid out (display: none around it), it hides as well. A scroll that comes first leaves it where it is.
    rects.mockReturnValue([] as unknown as DOMRectList)
    trigger.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
    act(() => { window.dispatchEvent(new Event('scroll')) })
    expect(restoredPop.style.top).toBe('110px')
    act(() => { for (const { run, targets } of [...watching]) if (targets.includes(trigger)) run() })
    expect(trigger.isConnected).toBe(true)
    expect(openState).toBe(true)
    expect(document.body.querySelector('.tab-pinned-pop')).toBeNull()

    rects.mockReturnValue([new DOMRect(600, 80, 72, 24)] as unknown as DOMRectList)
    trigger.getBoundingClientRect = () => new DOMRect(600, 80, 72, 24)
    act(() => { for (const { run, targets } of [...watching]) if (targets.includes(trigger)) run() })
    expect(document.body.querySelector<HTMLElement>('.tab-pinned-pop')?.style.top).toBe('110px')

    // Docked elsewhere, it follows what is laid out anew around it there.
    const dock = layer.appendChild(document.createElement('div'))
    dock.appendChild(panel)
    act(() => { for (const { run, targets } of [...watching]) if (targets.includes(trigger)) run() })
    trigger.getBoundingClientRect = () => new DOMRect(600, 180, 72, 24)
    act(() => { for (const { run, targets } of [...watching]) if (targets.includes(dock)) run() })
    expect(document.body.querySelector<HTMLElement>('.tab-pinned-pop')?.style.top).toBe('210px')

    // Workspace-layer observer must still be wired after re-attachment.
    await act(async () => { layer.dataset.workspaceHidden = 'true'; await settle() })
    expect(document.body.querySelector('.tab-pinned-pop')).toBeNull()
    await act(async () => { delete layer.dataset.workspaceHidden; await settle() })
    expect(document.body.querySelector('.tab-pinned-pop')).not.toBeNull()
  })

  it('neither takes the focus nor closes another popover when it opens while its trigger is not laid out', () => {
    const closeOther = vi.fn()
    cleanups.push(registerStatePopover(document, { id: 'other', pinned: false, placement: 'below', edge: 'start', close: closeOther, notify: vi.fn() }))
    const elsewhere = document.body.appendChild(document.createElement('input'))
    const changes = { pinned: vi.fn(), transient: vi.fn() }
    const render = (kind: 'pinned' | 'transient', open: boolean) => createElement(StateChipPopover, {
      open, onOpenChange: changes[kind], tone: 'info', placement: 'below', dismissOnOutsideClick: kind === 'transient', dismissOnModal: false, autoFocusPopover: true,
      triggerContent: kind, popoverClassName: `unlaid-${kind}`, children: createElement('button', null, 'Resume')
    })
    for (const kind of ['pinned', 'transient'] as const) {
      const { host, root } = mountIn(document, render(kind, false))
      vi.spyOn(host.querySelector('button')!, 'getClientRects').mockReturnValue([] as unknown as DOMRectList)
      elsewhere.focus()
      act(() => { root.render(render(kind, true)) })
      expect(document.activeElement).toBe(elsewhere)
      expect(closeOther).not.toHaveBeenCalled()
    }
    expect(document.body.querySelector('.unlaid-pinned')).toBeNull()
    expect(changes.pinned).not.toHaveBeenCalled()
    expect(changes.transient.mock.calls).toEqual([[false, undefined]])
  })

  it('never mounts popover content when an already-mounted trigger opens while its workspace is hidden, and respects visible={false}', async () => {
    const layer = document.body.appendChild(document.createElement('div'))
    layer.className = 'workspace-layer'
    const host = layer.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.push(() => act(() => root.unmount()))

    const childMounts = vi.fn()
    function ProbeChild() {
      useEffect(() => { childMounts() }, [])
      return createElement('span', null, 'Paused details')
    }

    const render = (open: boolean, visible = true) => createElement(StateChipPopover, {
      open,
      onOpenChange: vi.fn(),
      tone: 'warning',
      placement: 'below',
      dismissOnOutsideClick: false,
      dismissOnModal: false,
      visible,
      triggerContent: 'Paused',
      popoverClassName: 'already-mounted-pinned',
      children: createElement(ProbeChild)
    })

    // Mounted while visible with open=false, then workspace hides, then open transitions false -> true.
    act(() => { root.render(render(false)) })
    layer.dataset.workspaceHidden = 'true'
    act(() => { root.render(render(true)) })
    expect(document.body.querySelector('.already-mounted-pinned')).toBeNull()
    expect(childMounts).not.toHaveBeenCalled()

    // Returning to the workspace mounts and reveals it once.
    await act(async () => { delete layer.dataset.workspaceHidden; await settle() })
    expect(document.body.querySelector('.already-mounted-pinned')).not.toBeNull()
    expect(childMounts).toHaveBeenCalledTimes(1)

    // Setting visible=false hides it without losing open state, and visible=true restores it.
    act(() => { root.render(render(true, false)) })
    expect(document.body.querySelector('.already-mounted-pinned')).toBeNull()
    act(() => { root.render(render(true, true)) })
    expect(document.body.querySelector('.already-mounted-pinned')).not.toBeNull()

    // Detaching while visible=false (setting triggerHidden=true via mount/detach) then re-attaching and flipping visible=true
    // must restore the popover synchronously without needing a synthetic resize event.
    host.remove()
    act(() => { root.render(render(true, false)) })
    expect(document.body.querySelector('.already-mounted-pinned')).toBeNull()
    layer.appendChild(host)
    act(() => { root.render(render(true, true)) })
    expect(document.body.querySelector('.already-mounted-pinned')).not.toBeNull()

    // A transient popover opening while both visible=false and workspace-hidden must call onOpenChange(false) exactly once.
    const transientClose = vi.fn()
    await act(async () => {
      layer.dataset.workspaceHidden = 'true'
      await settle()
    })
    const tHost = layer.appendChild(document.createElement('div')), tRoot = createRoot(tHost)
    cleanups.push(() => act(() => tRoot.unmount()))
    act(() => {
      tRoot.render(createElement(StateChipPopover, {
        open: true,
        onOpenChange: transientClose,
        tone: 'info',
        dismissOnOutsideClick: true,
        visible: false,
        triggerContent: 'Transient',
        children: 'Details'
      }))
    })
    expect(transientClose).toHaveBeenCalledTimes(1)
    expect(transientClose).toHaveBeenCalledWith(false, undefined)
  })

  it('migrates a pinned popover portal to a popout ownerDocument on adoption and stays visible when main workspace hides', async () => {
    const layer = document.body.appendChild(document.createElement('div'))
    layer.className = 'workspace-layer'
    const panel = layer.appendChild(document.createElement('div'))
    const root = createRoot(panel)
    cleanups.push(() => act(() => root.unmount()))

    act(() => {
      root.render(createElement(StateChipPopover, {
        open: true,
        onOpenChange: vi.fn(),
        tone: 'warning',
        placement: 'above',
        dismissOnOutsideClick: false,
        dismissOnModal: false,
        triggerContent: 'Paused',
        popoverClassName: 'adopted-pinned-pop',
        children: 'Adopted details'
      }))
    })
    expect(document.body.querySelector('.adopted-pinned-pop')).not.toBeNull()

    const popoutDoc = document.implementation.createHTMLDocument('popout-ssis')
    // Drawn anew in the other window, it still keeps that window's toasts clear.
    const toasts = popoutDoc.body.appendChild(popoutDoc.createElement('section'))
    for (const [name, at] of Object.entries({ offsetLeft: 1048, offsetTop: 820, offsetWidth: 380, offsetHeight: 44 })) {
      Object.defineProperty(toasts, name, { get: () => name === 'offsetTop' ? at - (parseFloat(toasts.style.getPropertyValue('--toast-up')) || 0) : at })
      const popoverAt = { offsetLeft: 968, offsetTop: 805, offsetWidth: 472, offsetHeight: 71 }[name]!
      const size = vi.spyOn(HTMLElement.prototype, name as 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('adopted-pinned-pop') ? popoverAt : 0 })
      cleanups.push(() => size.mockRestore())
    }
    cleanups.push(keepToastsClear(toasts))
    const output = popoutDoc.body.appendChild(popoutDoc.createElement('section'))
    output.dataset.outputOwner = 'q2'
    output.appendChild(popoutDoc.adoptNode(panel))
    act(() => { windows.adopted() })
    expect(document.body.querySelector('.adopted-pinned-pop')).toBeNull()
    expect(popoutDoc.body.querySelector('.adopted-pinned-pop')).not.toBeNull()
    // Keys in it are those of the output its trigger is in now.
    expect(popoutDoc.body.querySelector('.adopted-pinned-pop')!.getAttribute('data-output-owner')).toBe('q2')
    expect(toasts.style.getPropertyValue('--toast-up')).toBe(`${864 - 797}px`)

    // Hiding the main window's workspace layer must not hide the popped-out pinned popover.
    await act(async () => { layer.dataset.workspaceHidden = 'true'; await settle() })
    expect(popoutDoc.body.querySelector('.adopted-pinned-pop')).not.toBeNull()
  })

  it('closes one drawn beside another control exactly once when that control goes out of sight, and stays through a resize that leaves it', () => {
    let open = true
    const onOpenChange = vi.fn()
    const control = document.body.appendChild(document.createElement('button'))
    mountIn(document, createElement(function Harness() {
      const [shown, setShown] = useState(true)
      open = shown
      return createElement(StateChipPopover, {
        open: shown,
        onOpenChange: (next, pressed) => { onOpenChange(next, pressed); setShown(next) },
        tone: 'warning',
        anchor: () => control,
        children: 'question'
      })
    }))
    const rects = vi.spyOn(control, 'getClientRects').mockReturnValue([new DOMRect(0, 0, 80, 24)] as unknown as DOMRectList)
    act(() => { window.dispatchEvent(new Event('resize')) })
    expect(open).toBe(true)
    expect(onOpenChange).not.toHaveBeenCalled()
    rects.mockReturnValue([] as unknown as DOMRectList)
    // Several watchers can report it before the closed popover is drawn anew.
    act(() => { window.dispatchEvent(new Event('resize')); window.dispatchEvent(new Event('resize')); windows.adopted() })
    expect(open).toBe(false)
    expect(onOpenChange).toHaveBeenCalledTimes(1)
  })

  it('closes a transient popover when its content moves to another window', () => {
    const onOpenChange = vi.fn()
    mountIn(document, createElement(StateChipPopover, { open: true, onOpenChange, tone: 'info', triggerContent: 'chip', children: 'text' }))
    expect(onOpenChange).not.toHaveBeenCalled()
    act(() => { windows.adopted() })
    expect(onOpenChange.mock.calls).toEqual([[false, undefined]])
  })

  it('stays beside its control when the page around it is laid out anew, which moves the control at its own size', () => {
    const watching: { run: () => void; targets: Element[] }[] = []
    const Observer = globalThis.ResizeObserver
    globalThis.ResizeObserver = class { readonly targets: Element[] = []; constructor(run: () => void) { watching.push({ run, targets: this.targets }) } observe(target: Element) { this.targets.push(target) } unobserve() {} disconnect() { this.targets.length = 0 } } as unknown as typeof ResizeObserver
    cleanups.push(() => { globalThis.ResizeObserver = Observer })
    const pane = document.body.appendChild(document.createElement('div')), control = pane.appendChild(document.createElement('button'))
    let left = 600
    control.getBoundingClientRect = () => new DOMRect(left, 100, 80, 24)
    mountIn(document, createElement(StateChipPopover, { open: true, onOpenChange: () => {}, tone: 'warning', placement: 'below', anchor: () => control, popoverRole: 'alertdialog', children: 'question' }))
    const popover = document.querySelector<HTMLElement>('[role="alertdialog"]')!
    expect(popover.style.left).toBe('600px')
    left = 200
    act(() => { for (const { run, targets } of watching) if (targets.includes(pane)) run() })
    expect(popover.style.left).toBe('200px')
  })

  it('keeps one drawn beside a control over that control\'s document, not the one beside it', () => {
    const frame = document.body.appendChild(document.createElement('div')), preview = frame.appendChild(document.createElement('div')), control = preview.appendChild(document.createElement('button'))
    frame.dataset.documentFrame = 'restore'
    preview.dataset.documentFrame = 'preview'
    let page = new DOMRect(500, 0, 500, 700), at = new DOMRect(512, 60, 80, 24)
    frame.getBoundingClientRect = () => page
    control.getBoundingClientRect = () => at
    const box = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(400)
    cleanups.push(() => box.mockRestore())
    const popover = (align: 'start' | 'end') => {
      const { dispose } = mountIn(document, createElement(StateChipPopover, { open: true, onOpenChange: () => {}, tone: 'warning', placement: 'below', align, anchor: () => control, popoverRole: 'alertdialog', children: 'question' }))
      const { style } = document.querySelector<HTMLElement>('[role="alertdialog"]')!, placed = [style.left, style.getPropertyValue('--document-room')]
      dispose()
      return placed
    }
    // Under a verb at the document's left, it would reach over the left document; under one at its right, over the right one.
    expect(popover('end')).toEqual(['508px', '484px'])
    page = new DOMRect(0, 0, 500, 700)
    at = new DOMRect(400, 60, 80, 24)
    expect(popover('start')).toEqual(['92px', '484px'])
    // Where it fits, it lines up with its control.
    expect(popover('end')).toEqual(['80px', '484px'])
  })

  it('keeps Tab among the controls of one drawn beside another control, which has no place of its own in the tab order', () => {
    const control = document.body.appendChild(document.createElement('button'))
    mountIn(document, createElement(StateChipPopover, {
      open: true, onOpenChange: () => {}, tone: 'warning', anchor: () => control, autoFocusPopover: true, popoverRole: 'alertdialog',
      children: ['Stop', 'Keep Running'].map(name => createElement('button', { key: name, ...name === 'Stop' ? {} : { 'data-autofocus': '' } }, name))
    }))
    expect(document.activeElement!.textContent).toBe('Keep Running')
    // Between two of its controls the browser moves the focus.
    expect(tab(true)).toEqual([false, 'Keep Running'])
    expect(tab(false)).toEqual([true, 'Stop'])
    expect(tab(true)).toEqual([true, 'Keep Running'])
    // From its own text, which a press focuses, it goes to the first or the last.
    const popover = document.querySelector<HTMLElement>('[role="alertdialog"]')!
    act(() => popover.focus())
    expect(tab(true)).toEqual([true, 'Keep Running'])
    act(() => popover.focus())
    expect(tab(false)).toEqual([false, popover.textContent])
  })

  it('returns to its trigger by Tab past either end where asked to, never to the title bar or the status bar', () => {
    let open = true
    mountIn(document, createElement(function Harness() {
      const [shown, setShown] = useState(false)
      open = shown
      return createElement(StateChipPopover, { open: shown, onOpenChange: setShown, tone: 'info', autoFocusOnKeyboard: true, tabCloses: true, triggerContent: 'Filters', children: ['First', 'Last'].map(name => createElement('button', { key: name }, name)) })
    }))
    const trigger = document.querySelector<HTMLButtonElement>('.state-chip-trigger')!
    for (const shiftKey of [true, false]) {
      act(() => trigger.click())
      expect(document.activeElement!.textContent).toBe('First')
      if (!shiftKey) {
        expect(tab(false)).toEqual([false, 'First'])
        ;[...document.querySelectorAll<HTMLElement>('.state-chip-popover button')].at(-1)!.focus()
      }
      expect(tab(shiftKey)).toEqual([true, 'Filters'])
      expect(open).toBe(false)
    }
  })

  it('leaves Tab to the browser in a date field, which has parts of its own, and closes once it moves past either end', () => {
    let open = true
    mountIn(document, createElement(function Harness() {
      const [shown, setShown] = useState(false)
      open = shown
      return createElement(StateChipPopover, { open: shown, onOpenChange: setShown, tone: 'info', autoFocusPopover: true, tabCloses: true, triggerContent: 'Range',
        children: ['from', 'to'].map(id => createElement('input', { key: id, id, type: 'datetime-local' })) })
    }))
    const trigger = document.querySelector<HTMLButtonElement>('.state-chip-trigger')!
    for (const [id, shiftKey, edge] of [['from', true, 0], ['to', false, -1]] as const) {
      act(() => trigger.click())
      expect(document.activeElement!.id).toBe('from')
      document.getElementById(id)!.focus()
      expect([tab(shiftKey)[0], open]).toEqual([false, true])
      // What the browser focuses next, once it has left the field's last part.
      const edges = [...document.querySelectorAll<HTMLElement>('.state-chip-popover > [data-popover-edge]')], popover = document.querySelector('.state-chip-popover')!
      expect([edges.length, edges[0] === popover.firstElementChild, edges[1] === popover.lastElementChild]).toEqual([2, true, true])
      act(() => edges.at(edge)!.focus())
      expect([open, document.activeElement]).toEqual([false, trigger])
    }
  })

  it('portals directly into a secondary ownerDocument without flashing into main document.body and positions/handles clicks in that document', () => {
    const popoutDoc = document.implementation.createHTMLDocument('popout')
    let openState = true
    function Harness() {
      const [open, setOpen] = useState(true)
      openState = open
      return createElement(StateChipPopover, {
        open,
        onOpenChange: setOpen,
        tone: 'warning',
        placement: 'above',
        align: 'end',
        dismissOnOutsideClick: true,
        dismissOnModal: true,
        triggerClassName: 'popout-chip',
        triggerContent: 'Limit warning',
        popoverClassName: 'popout-popover',
        children: createElement('button', { type: 'button', className: 'inside-btn' }, 'Inside action')
      })
    }

    const { host } = mountIn(popoutDoc, createElement(Harness))
    // Zero flash or leftover popover in main document.body; live popover sits in popoutDoc.body with positioning applied.
    expect(document.body.querySelector('.popout-popover')).toBeNull()
    const popover = popoutDoc.body.querySelector<HTMLElement>('.popout-popover')
    expect(popover).not.toBeNull()
    expect(popover!.style.left).toMatch(/^\d+px$/)
    expect(popover!.style.bottom).toMatch(/^\d+px$/)
    // Fragment return: trigger is a direct child of host (no wrapper element).
    expect(host.firstElementChild?.classList.contains('popout-chip')).toBe(true)

    // Clicking inside the portaled popover keeps it open.
    const insideBtn = popover!.querySelector<HTMLButtonElement>('.inside-btn')!
    act(() => { insideBtn.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
    expect(openState).toBe(true)

    // Clicking outside in popoutDoc closes the transient popover.
    act(() => { popoutDoc.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
    expect(openState).toBe(false)
    expect(popoutDoc.body.querySelector('.popout-popover')).toBeNull()
  })

  it.each(['Enter', ' '])('focuses a keyboard opening (%s) after a canceled pointer press', key => {
    const render = (open: boolean) => createElement(StateChipPopover, {
      open, onOpenChange: vi.fn(), tone: 'info', autoFocusOnKeyboard: true, dismissOnModal: false,
      triggerContent: 'Report', children: createElement('div', null, 'Details')
    })
    const { host, root } = mountIn(document, render(false))
    const trigger = host.querySelector('button')!
    act(() => {
      trigger.focus()
      trigger.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      document.body.dispatchEvent(new Event('pointerup', { bubbles: true }))
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      trigger.click()
      root.render(render(true))
    })
    expect(document.activeElement).toBe(document.querySelector('[role="dialog"]'))
  })

  it('keeps interactive popovers in their owning modal and restores the trigger on Escape', () => {
    const onDialogKey = vi.fn()
    const { host } = mountIn(document, createElement('div', { 'aria-modal': 'true', onKeyDown: onDialogKey }, createElement(StateChipPopover, {
      open: true, onOpenChange: vi.fn(), tone: 'info', dismissOnModal: false, autoFocusPopover: true,
      triggerContent: 'Rename', children: createElement('input')
    })))
    const field = host.querySelector('input')!
    expect(field.closest('[aria-modal="true"]')).toBe(host.firstElementChild)
    expect(document.activeElement).toBe(field)
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    act(() => { field.dispatchEvent(enter) })
    expect(onDialogKey).not.toHaveBeenCalled()
    expect(enter.defaultPrevented).toBe(false)
    act(() => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(document.activeElement).toBe(host.querySelector('button'))
  })

  it('hands its focus to its chip when a press outside closes it, for what is pressed to take or leave', () => {
    const Harness = () => {
      const [open, setOpen] = useState(true)
      return createElement('div', null, createElement(StateChipPopover, { open, onOpenChange: setOpen, tone: 'info', dismissOnModal: false, triggerContent: 'Filters', children: createElement('input') }), createElement('button', { className: 'tool' }))
    }
    const { host } = mountIn(document, createElement(Harness))
    const [trigger, tool] = host.querySelectorAll('button')
    const press = () => act(() => { tool!.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
    act(() => document.querySelector('input')!.focus())
    press()
    expect(document.querySelector('input')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    // A focus that is not in it stays.
    act(() => trigger!.click())
    tool!.focus()
    press()
    expect(document.querySelector('input')).toBeNull()
    expect(document.activeElement).toBe(tool)
  })

  it('hands on the focus it or its popover had when it goes away by itself, and leaves a focus elsewhere alone', async () => {
    const next = document.createElement('button')
    document.body.append(next)
    const onFocusLost = vi.fn(() => next.focus())
    const chip = createElement(StateChipPopover, { open: true, onOpenChange: () => {}, tone: 'warning', triggerContent: 'Chip', onFocusLost, children: createElement('button', { type: 'button' }, 'Inside') })
    for (const focused of ['Chip', 'Inside', '']) {
      onFocusLost.mockClear()
      const { root } = mountIn(document, chip), other = document.createElement('input')
      document.body.append(other)
      const target = focused ? [...document.querySelectorAll('button')].find(button => button.textContent === focused)! : other
      target.focus()
      expect(document.activeElement).toBe(target)
      act(() => { root.render(null) })
      await settle()
      expect([onFocusLost.mock.calls.length, document.activeElement === (focused ? next : other)], focused).toEqual([focused ? 1 : 0, true])
    }
  })

  it('respects pinned vs transient outside-click, partial-mock menus.controller, modalOpen, and focus-safe Escape', () => {
    const menuListeners = new Set<() => void>()
    const menuState = { levels: [] as unknown[], menubar: { open: null as string | null } }
    const partialWorkbench = {
      menus: {
        controller: {
          get view() { return menuState },
          subscribe: (fn: () => void) => { menuListeners.add(fn); return () => menuListeners.delete(fn) }
        }
      }
    } as unknown as Workbench

    let transientOpen = true
    let pinnedOpen = true
    function Harness() {
      const [tOpen, setTOpen] = useState(true)
      const [pOpen, setPOpen] = useState(true)
      transientOpen = tOpen
      pinnedOpen = pOpen
      return createElement('div', null,
        createElement(StateChipPopover, {
          open: tOpen,
          onOpenChange: setTOpen,
          tone: 'info',
          dismissOnOutsideClick: true,
          dismissOnModal: true,
          triggerClassName: 'transient-trigger',
          triggerContent: 'Transient',
          popoverClassName: 'transient-pop',
          children: createElement('button', { type: 'button', className: 'transient-inner' }, 'Inner')
        }),
        createElement(StateChipPopover, {
          open: pOpen,
          onOpenChange: setPOpen,
          tone: 'error',
          dismissOnOutsideClick: false,
          dismissOnModal: false,
          triggerClassName: 'pinned-trigger',
          triggerContent: 'Pinned',
          popoverClassName: 'pinned-pop',
          children: createElement('button', { type: 'button', className: 'pinned-inner' }, 'Keep')
        })
      )
    }

    const { host } = mountIn(document, createElement(WorkbenchProvider, { workbench: partialWorkbench, children: createElement(Harness) }))
    expect(document.body.querySelector('.transient-pop')).not.toBeNull()
    expect(document.body.querySelector('.pinned-pop')).not.toBeNull()

    // Partial mock menus.controller opening closes transient popover without throwing, while pinned stays open.
    act(() => {
      menuState.levels = [{ id: 'ctx' }]
      menuListeners.forEach(fn => fn())
    })
    expect(transientOpen).toBe(false)
    expect(pinnedOpen).toBe(true)

    // Re-open transient popover, focus its inner button, and press Escape -> restores focus to trigger.
    menuState.levels = []
    const trigger = host.querySelector<HTMLButtonElement>('.transient-trigger')!
    act(() => { trigger.click() })
    expect(transientOpen).toBe(true)
    const inner = document.body.querySelector<HTMLButtonElement>('.transient-inner')!
    act(() => { inner.focus() })
    act(() => { inner.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(transientOpen).toBe(false)
    expect(document.activeElement).toBe(trigger)

    // Outside click never closes pinned popover, and opening a modal keeps pinned open while closing transient.
    act(() => { trigger.click() })
    expect(transientOpen).toBe(true)
    const modal = document.createElement('div')
    modal.setAttribute('aria-modal', 'true')
    document.body.append(modal)
    act(() => {
      // Simulate outside pointerdown
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })
    expect(transientOpen).toBe(false)
    expect(pinnedOpen).toBe(true)
    modal.remove()
  })
})

describe('toasts beside an open popover', () => {
  const box = (left: number, top: number, width: number, height: number) => ({ left, top, right: left + width, bottom: top + height })
  const stack = box(1048, 820, 380, 44)
  it('go above it, beside one as tall as the window, and never off the window', () => {
    expect(toastOffset(stack, [])).toEqual({ up: 0, left: 0 })
    expect(toastOffset(stack, [box(100, 600, 380, 270)])).toEqual({ up: 0, left: 0 })
    expect(toastOffset(stack, [box(958, 627, 416, 251)])).toEqual({ up: 864 - 619, left: 0 })
    // Raised over one popover, the stack may meet the next.
    expect(toastOffset(stack, [box(900, 520, 200, 80), box(958, 627, 416, 251)])).toEqual({ up: 864 - 512, left: 0 })
    expect(toastOffset(stack, [box(958, 10, 416, 868)])).toEqual({ up: 0, left: 1428 - 950 })
    expect(toastOffset(box(248, 620, 380, 44), [box(200, 10, 416, 668)])).toEqual({ up: 612, left: 0 })
    // Taller than the window, it stays where it is unless a popover is in its column.
    for (const tall of [box(20, 4, 380, 300), box(20, -60, 380, 300)]) for (const popovers of [[], [box(410, 10, 200, 260)]]) expect(toastOffset(tall, popovers)).toEqual({ up: 0, left: 0 })
    expect(toastOffset(box(20, -60, 380, 300), [box(100, 10, 200, 200)])).toEqual({ up: 0, left: 0 })
  })
  it('move when it opens or closes', () => {
    const place = (element: HTMLElement, { left, top, right, bottom }: ReturnType<typeof box>) => {
      for (const [name, at] of Object.entries({ offsetLeft: left, offsetTop: top, offsetWidth: right - left, offsetHeight: bottom - top })) Object.defineProperty(element, name, { configurable: true, get: () => at })
    }
    const toasts = document.createElement('section'), popover = document.createElement('section')
    place(toasts, stack)
    place(popover, box(958, 627, 416, 251))
    document.body.append(toasts, popover)
    const up = () => toasts.style.getPropertyValue('--toast-up')
    cleanups.push(keepToastsClear(toasts))
    function Popover({ open }: { readonly open: boolean }) {
      useToastClearance({ current: popover }, open)
      return null
    }
    const { root } = mountIn(document, createElement(Popover, { open: true }))
    expect(up()).toBe('245px')
    place(toasts, box(1048, 575, 380, 44))
    act(() => { root.render(createElement(Popover, { open: false })) })
    expect(up()).toBe('0px')
  })
  it('stay under a press that closes it until the press has made its click', () => {
    vi.useFakeTimers()
    cleanups.push(() => { vi.useRealTimers() })
    const toasts = document.body.appendChild(document.createElement('section')), popover = document.body.appendChild(document.createElement('section'))
    const button = toasts.appendChild(document.createElement('button'))
    const shift = (): number => parseFloat(toasts.style.getPropertyValue('--toast-up')) || 0
    for (const [element, rest, moves] of [[toasts, box(1048, 820, 380, 44), shift], [popover, box(958, 627, 416, 251), () => 0]] as const) {
      for (const [name, at] of Object.entries<() => number>({ offsetLeft: () => rest.left, offsetTop: () => rest.top - moves(), offsetWidth: () => rest.right - rest.left, offsetHeight: () => rest.bottom - rest.top })) Object.defineProperty(element, name, { get: at })
    }
    cleanups.push(keepToastsClear(toasts))
    function Popover({ open }: { readonly open: boolean }) {
      useToastClearance({ current: popover }, open)
      return null
    }
    const { root } = mountIn(document, createElement(Popover, { open: true }))
    const show = (open: boolean) => act(() => { root.render(createElement(Popover, { open })) })
    const pointer = (type: string, target: Element, pointerType = 'mouse') => { target.dispatchEvent(new PointerEvent(type, { bubbles: true, composed: true, pointerType })) }
    for (const [pointerType, wait] of [['mouse', 0], ['touch', 300]] as const) {
      show(true)
      expect(shift()).toBe(245)
      pointer('pointerdown', button, pointerType)
      show(false)
      window.dispatchEvent(new Event('resize'))
      expect(shift()).toBe(245)
      // Released anywhere, also after leaving the stack.
      pointer('pointerup', document.body, pointerType)
      vi.advanceTimersByTime(Math.max(0, wait - 1))
      expect(shift()).toBe(pointerType === 'mouse' ? 0 : 245)
      vi.advanceTimersByTime(1)
      expect(shift()).toBe(0)
    }
    show(true)
    pointer('pointerdown', document.body)
    show(false)
    expect(shift()).toBe(0)
  })
  it('move with a popover that keeps its size, also when they were there before it', () => {
    const toasts = document.body.appendChild(document.createElement('section')), rest = box(1048, 820, 380, 44)
    const shift = (): number => parseFloat(toasts.style.getPropertyValue('--toast-up')) || 0
    for (const [name, at] of Object.entries({ offsetLeft: () => rest.left, offsetTop: () => rest.top - shift(), offsetWidth: () => 380, offsetHeight: () => 44 } satisfies Record<string, () => number>)) Object.defineProperty(toasts, name, { get: at })
    // Their listener for the window's size comes first, before the popover has its new place.
    cleanups.push(keepToastsClear(toasts))
    const control = document.body.appendChild(document.createElement('button'))
    let left = 383
    control.getBoundingClientRect = () => new DOMRect(left, 878, 120, 20)
    mountIn(document, createElement(StateChipPopover, { open: true, onOpenChange: () => {}, tone: 'warning', anchor: () => control, popoverRole: 'alertdialog', children: 'question' }))
    const popover = document.querySelector<HTMLElement>('[role="alertdialog"]')!
    for (const [name, at] of Object.entries<() => number>({ offsetLeft: () => parseFloat(popover.style.left), offsetTop: () => 822, offsetWidth: () => 380, offsetHeight: () => 50 })) Object.defineProperty(popover, name, { get: at })
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1440)
    const resized = () => act(() => { window.dispatchEvent(new Event('resize')) })
    resized()
    expect([popover.style.left, shift()]).toEqual(['383px', 0])
    left = 799
    resized()
    expect([popover.style.left, shift()]).toEqual(['799px', 864 - 814])
  })
  it('stay clear of a question docked in a pane by its place in the window, also as it is scrolled or goes to another window', () => {
    const toasts = document.body.appendChild(document.createElement('section')), rest = box(1048, 820, 380, 44)
    const shift = (): number => parseFloat(toasts.style.getPropertyValue('--toast-up')) || 0
    for (const [name, at] of Object.entries({ offsetLeft: () => rest.left, offsetTop: () => rest.top - shift(), offsetWidth: () => 380, offsetHeight: () => 44 } satisfies Record<string, () => number>)) Object.defineProperty(toasts, name, { get: at })
    cleanups.push(keepToastsClear(toasts))
    const pane = document.body.appendChild(document.createElement('div')), question = pane.appendChild(document.createElement('div'))
    // Its offsets count from the pane, and say nothing about the window.
    for (const [name, at] of Object.entries({ offsetLeft: 0, offsetTop: 600, offsetWidth: 472, offsetHeight: 71 })) Object.defineProperty(question, name, { get: () => at })
    let top = 805
    question.getBoundingClientRect = () => new DOMRect(968, top, 472, 71)
    function Question({ open }: { readonly open: boolean }) {
      useToastClearance({ current: question }, open, 'docked')
      return null
    }
    const { root } = mountIn(document, createElement(Question, { open: true }))
    expect(shift()).toBe(864 - 797)
    top = 700
    pane.dispatchEvent(new Event('scroll'))
    expect(shift()).toBe(0)
    top = 805
    pane.dispatchEvent(new Event('scroll'))
    expect(shift()).toBe(864 - 797)
    // Closed, and asked again.
    act(() => { root.render(createElement(Question, { open: false })) })
    expect(shift()).toBe(0)
    act(() => { root.render(createElement(Question, { open: true })) })
    expect(shift()).toBe(864 - 797)
    const other = document.implementation.createHTMLDocument('popout'), otherToasts = other.body.appendChild(other.createElement('section'))
    for (const [name, at] of Object.entries({ offsetLeft: 1048, offsetTop: 820, offsetWidth: 380, offsetHeight: 44 })) Object.defineProperty(otherToasts, name, { get: () => at })
    cleanups.push(keepToastsClear(otherToasts))
    other.body.append(other.adoptNode(pane))
    act(() => { windows.adopted() })
    expect([shift(), otherToasts.style.getPropertyValue('--toast-up')]).toEqual([0, `${864 - 797}px`])
  })
})

describe('NotificationBell, Toasts unmount hold, notifications.focus, and minimapVisibilityStore', () => {
  it('keeps its place when empty, and the focus with nowhere to hand it on, shows count and highest tone, and toggles tucked state', () => {
    const { notifications } = { notifications: new NotificationService({ timers: manualTimers().timers }) }
    const workbench = { notifications } as unknown as Workbench
    const { host } = mountIn(document, createElement(WorkbenchProvider, { workbench, children: createElement(NotificationBell) }))
    const bell = host.querySelector<HTMLButtonElement>('.notification-bell')!
    const quiet = () => {
      expect([bell.getAttribute('aria-label'), bell.getAttribute('aria-disabled'), bell.getAttribute('aria-pressed'), bell.getAttribute('data-tone'), bell.textContent]).toEqual(['No notifications', 'true', null, null, ''])
      act(() => { bell.click() })
      expect(notifications.getSnapshot().tucked).toBe(false)
    }
    quiet()
    bell.focus()

    act(() => {
      notifications.notify({ severity: 'info', message: 'Info.' })
      notifications.notify({ severity: 'warning', message: 'Warn.' })
    })
    expect(host.querySelector('.notification-bell')).toBe(bell)
    expect(bell.getAttribute('aria-disabled')).toBeNull()
    expect(bell.getAttribute('data-tone')).toBe('warning')
    expect(bell.getAttribute('aria-pressed')).toBe('true')
    expect(bell.textContent).toBe('2')

    act(() => { bell.click() })
    expect(notifications.getSnapshot().tucked).toBe(true)
    expect(bell.getAttribute('aria-pressed')).toBe('false')

    act(() => { notifications.notify({ severity: 'error', message: 'Err.' }) })
    expect(notifications.getSnapshot().tucked).toBe(false)
    expect(bell.getAttribute('data-tone')).toBe('error')
    expect(bell.textContent).toBe('3')

    act(() => { notifications.clear() })
    quiet()
    expect(document.activeElement).toBe(bell)
    notifications.dispose()
  })

  it('hands on the focus the bell had when its last notification leaves', async () => {
    const notifications = new NotificationService({ timers: manualTimers().timers }), onFocusLost = vi.fn()
    cleanups.push(() => notifications.dispose())
    const { host } = mountIn(document, createElement(WorkbenchProvider, { workbench: { notifications } as unknown as Workbench, children: createElement(NotificationBell, { onFocusLost }) }))
    const come = () => { let id = 0; act(() => { id = notifications.notify({ severity: 'info', message: 'Info.' })! }); return id }
    const leave = (id: number) => act(async () => { notifications.dismiss(id) })
    // Without the focus the bell just goes quiet.
    await leave(come())
    expect(onFocusLost).not.toHaveBeenCalled()
    const id = come()
    act(() => { host.querySelector<HTMLButtonElement>('.notification-bell')!.focus() })
    await leave(id)
    expect(host.querySelector('.notification-bell')?.getAttribute('aria-disabled')).toBe('true')
    expect(onFocusLost).toHaveBeenCalledOnce()
    // With another application in front, placing the focus could raise the window: it waits for the user to come back.
    const away = come(), front = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    act(() => { host.querySelector<HTMLButtonElement>('.notification-bell')!.focus() })
    await leave(away)
    expect(onFocusLost).toHaveBeenCalledOnce()
    front.mockReturnValue(true)
    act(() => { window.dispatchEvent(new Event('focus')) })
    expect(onFocusLost).toHaveBeenCalledTimes(2)
  })

  it('releases active hold on ToastView unmount and untucks via notifications.focus', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const timers = manualTimers()
    const notifications = new NotificationService({ timers: timers.timers })
    cleanups.push(() => notifications.dispose())

    const id = notifications.notify({ severity: 'info', message: 'Hold release check.' })
    const holdSpy = vi.spyOn(notifications, 'hold')
    const { root } = mountIn(document, createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications }))
    const toastEl = document.body.querySelector<HTMLElement>('.toast')!
    act(() => { toastEl.focus() })
    expect(holdSpy).toHaveBeenCalledWith(id, true)
    act(() => { root.unmount() })
    expect(holdSpy).toHaveBeenCalledWith(id, false)

    // notifications.focus untucks a tucked stack and focuses the newest toast on rAF.
    const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(cb => { cb(0); return 1 })
    fixture.notifications.notify({ severity: 'info', message: 'Untuck focus me.' })
    fixture.notifications.setTucked(true)
    function LiveToasts() {
      const [snap, setSnap] = useState(() => fixture.notifications.getSnapshot())
      useEffect(() => fixture.notifications.subscribe(() => setSnap(fixture.notifications.getSnapshot())), [])
      return createElement(Toasts, { snapshot: snap, notifications: fixture.notifications })
    }
    mountIn(document, createElement(LiveToasts))
    expect(document.body.querySelector('.toast-stack')).toBeNull()
    await act(async () => { await fixture.commands.execute('notifications.focus', undefined, 'palette') })
    expect(fixture.notifications.getSnapshot().tucked).toBe(false)
    expect(document.body.querySelector('.toast-stack .toast')).not.toBeNull()
    raf.mockRestore()
  })

  it('ref-counts minimapVisibilityStore with idempotent cleanup', () => {
    expect(minimapVisibilityStore.getSnapshot()).toBe(0)
    const releaseA = registerVisibleMinimap()
    const releaseB = registerVisibleMinimap()
    expect(minimapVisibilityStore.getSnapshot()).toBe(2)
    releaseA()
    releaseA() // Idempotent double-release must not decrement twice.
    expect(minimapVisibilityStore.getSnapshot()).toBe(1)
    releaseB()
    expect(minimapVisibilityStore.getSnapshot()).toBe(0)
  })

  it('keeps DataFlow Review & Propagate toast action alive across propagationPlan null -> plan and drops on clear, !active, task switch, or unmount', () => {
    const notifications = new NotificationService({ timers: manualTimers().timers })
    cleanups.push(() => notifications.dispose())
    const key = 'ssis:df-refresh:pkg-1'

    let setPlan!: (plan: { readonly totalCount: number } | null) => void
    let setActive!: (active: boolean) => void
    let setTaskId!: (taskId: string) => void

    function DataFlowRefreshLifecycle() {
      const [active, setA] = useState(true)
      const [taskId, setT] = useState('df-1')
      const [propagationPlan, setP] = useState<{ readonly totalCount: number } | null>(null)
      setPlan = setP
      setActive = setA
      setTaskId = setT

      // Mirrors the exact two-effect split in DataFlowView.tsx.
      useEffect(() => {
        if (!active || !propagationPlan || propagationPlan.totalCount === 0) {
          notifications.dropActions(key)
        }
      }, [active, propagationPlan])

      useEffect(() => () => {
        notifications.dropActions(key)
      }, [taskId])

      return null
    }

    const { root } = mountIn(document, createElement(DataFlowRefreshLifecycle))

    // Verify DataFlowView.tsx splits condition-only dropActions from lifecycle cleanup (never coupling propagationPlan into cleanup deps).
    const dfSrc = readFileSync(join('src', 'renderer', 'src', 'ssis-studio', 'canvas', 'DataFlowView.tsx'), 'utf8')
    expect(dfSrc).toMatch(/useEffect\(\(\) => \{\s*if \(!active \|\| !propagationPlan \|\| propagationPlan\.totalCount === 0\) \{\s*notifications\?\.dropActions\(`ssis:df-refresh:\$\{packageGraph\.packageId\}`\)\s*\}\s*\}, \[active, notifications, packageGraph\.packageId, propagationPlan\]\)/)
    expect(dfSrc).toMatch(/useEffect\(\(\) => \{\s*const key = `ssis:df-refresh:\$\{packageGraph\.packageId\}`\s*return \(\) => \{\s*notifications\?\.dropActions\(key\)\s*\}\s*\}, \[notifications, packageGraph\.packageId, resolvedTaskId\]\)/)

    // Simulate metadata refresh: setPropagationPlan(detectedPlan) + notifications.notify(...) in the same batch.
    act(() => {
      setPlan({ totalCount: 3 })
      notifications.notify({
        key,
        severity: 'success',
        message: 'Refreshed metadata — 3 downstream schema changes detected.',
        actions: [{ label: 'Review & propagate (3)', run: vi.fn() }]
      })
    })
    expect(notifications.getSnapshot().visible[0]?.actions?.map(a => a.label)).toEqual(['Review & propagate (3)'])

    // Clearing propagationPlan drops the action button.
    act(() => { setPlan(null) })
    expect(notifications.getSnapshot().visible[0]?.actions).toEqual([])

    // Re-publish with action, then deactivate -> drops action.
    act(() => {
      setPlan({ totalCount: 2 })
      notifications.notify({
        key,
        severity: 'success',
        message: 'Refreshed again.',
        actions: [{ label: 'Review & propagate (2)', run: vi.fn() }]
      })
    })
    expect(notifications.getSnapshot().visible[0]?.actions).toHaveLength(1)
    act(() => { setActive(false) })
    expect(notifications.getSnapshot().visible[0]?.actions).toEqual([])

    // Re-activate & publish, then switch Data Flow task -> drops action.
    act(() => {
      setActive(true)
      setPlan({ totalCount: 1 })
      notifications.notify({
        key,
        severity: 'success',
        message: 'Task 1 refreshed.',
        actions: [{ label: 'Review & propagate (1)', run: vi.fn() }]
      })
    })
    expect(notifications.getSnapshot().visible[0]?.actions).toHaveLength(1)
    act(() => { setTaskId('df-2') })
    expect(notifications.getSnapshot().visible[0]?.actions).toEqual([])

    // Re-publish, then unmount -> drops action.
    act(() => {
      notifications.notify({
        key,
        severity: 'success',
        message: 'Before unmount.',
        actions: [{ label: 'Review & propagate (1)', run: vi.fn() }]
      })
    })
    expect(notifications.getSnapshot().visible[0]?.actions).toHaveLength(1)
    act(() => { root.unmount() })
    expect(notifications.getSnapshot().visible[0]?.actions).toEqual([])
  })
})
