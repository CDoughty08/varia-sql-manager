// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement, forwardRef, useImperativeHandle, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { contextRecord } from '../src/shared/commands/context-keys'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { isNode } from '../src/renderer/src/core/focus'
import { windows } from '../src/renderer/src/core/windows'
import { CommandService } from '../src/renderer/src/core/commands'
import { windowCloseContribution } from '../src/renderer/src/contributions/shell'
import { QueryRunReview, StatementReview } from '../src/renderer/src/editor/QueryRunReview'
import QuickInput from '../src/renderer/src/quickinput/QuickInput'
import { QuickInputService } from '../src/renderer/src/quickinput/QuickInputService'
import { WorkspaceService } from '../src/renderer/src/services/workspace'
import { SsisPaneService } from '../src/renderer/src/services/panes'
import SsisStudioShell from '../src/renderer/src/ssis-studio/Shell'
import { ssisPaneIds } from '../src/shared/ssis-studio/layouts'
import { fakeFocus, manualTimers, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/renderer/src/dock/DockShell', () => ({
  default: forwardRef(function MockDockShell(_props: { readonly panes: Readonly<Record<string, ReactNode>> }, ref) {
    useImperativeHandle(ref, () => ({ reveal: () => {}, getApi: () => undefined, close: () => {}, forceClose: () => {} }))
    return null
  })
}))
vi.mock('../src/renderer/src/ssis-studio/SsisStudioModals', () => ({ default: () => null }))

function makeFakePopout(hasFocus = () => false) {
  const doc = document.implementation.createHTMLDocument('Popout')
  doc.hasFocus = hasFocus
  const listeners = new Map<string, Set<EventListener>>()
  const win = {
    document: doc,
    closed: false,
    innerWidth: 900,
    innerHeight: 700,
    addEventListener: (type: string, listener: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(listener)
    },
    removeEventListener: (type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener)
    },
    dispatchEvent: (event: Event) => {
      for (const listener of [...listeners.get(event.type) ?? []]) listener(event)
      return true
    },
    focus: vi.fn()
  } as unknown as Window
  Object.defineProperty(doc, 'defaultView', { value: win, configurable: true })
  return { win, doc }
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))

describe('Wave 2 Batch C regressions (UI-531, UI-534, UI-536)', () => {
  let root: Root
  let host: HTMLDivElement
  const cleanups: (() => void)[] = []

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    cleanups.splice(0).reverse().forEach(fn => fn())
    vi.restoreAllMocks()
  })

  describe('#1759 (UI-531): Popout QueryRunReview portal and cross-window isNode checks', () => {
    it('portals QueryRunReview into the owning popout tab ownerDocument.body, focuses it, and cancels on popout pagehide', async () => {
      const popout = makeFakePopout(() => false)
      const editorDom = popout.doc.createElement('div')
      popout.doc.body.append(editorDom)
      const reg = windows.add(popout.win)
      cleanups.push(() => reg.dispose())

      const service = new StatementReview()
      const workbench = {
        documents: {
          getSnapshot: () => ({ activeId: 'tab-main' }),
          editorOf: (id: string) => id === 'tab-popout' ? { getContainerDomNode: () => editorDom } : undefined
        }
      } as unknown as Workbench

      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench, children: createElement(QueryRunReview, { service }) }))
      })

      let decision!: Promise<boolean>
      await act(async () => {
        decision = service.ask({
          tabId: 'tab-popout',
          title: 'Review SELECT',
          target: 'SQL Server · srv / db',
          detail: 'Line 1, column 1',
          sql: 'SELECT 1',
          expanded: false,
          action: 'Run statement'
        })
      })

      expect(popout.doc.body.querySelector('.query-run-review')).not.toBeNull()
      expect(document.body.querySelector('.query-run-review')).toBeNull()
      expect(popout.win.focus).toHaveBeenCalled()

      // Closing the popout window cancels the review so StatementReview never strands open.
      await act(async () => { popout.win.dispatchEvent(new Event('pagehide')) })
      await expect(decision).resolves.toBe(false)
      expect(service.getSnapshot()).toBeUndefined()
      expect(popout.doc.body.querySelector('.query-run-review')).toBeNull()
    })

    it('cancels QueryRunReview immediately if the owning popout window is already closed', async () => {
      const popout = makeFakePopout(() => false)
      const editorDom = popout.doc.createElement('div')
      popout.doc.body.append(editorDom)
      ;(popout.win as { closed: boolean }).closed = true

      const service = new StatementReview()
      const workbench = {
        documents: {
          getSnapshot: () => ({ activeId: 'tab-popout' }),
          editorOf: () => ({ getContainerDomNode: () => editorDom })
        }
      } as unknown as Workbench

      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench, children: createElement(QueryRunReview, { service }) }))
      })

      let decision!: Promise<boolean>
      await act(async () => {
        decision = service.ask({
          tabId: 'tab-popout',
          title: 'Review SELECT',
          target: 'SQL Server · srv / db',
          detail: 'Line 1, column 1',
          sql: 'SELECT 1',
          expanded: false,
          action: 'Run statement'
        })
      })

      await expect(decision).resolves.toBe(false)
      expect(document.body.querySelector('.query-run-review')).toBeNull()
      expect(popout.doc.body.querySelector('.query-run-review')).toBeNull()
    })

    it('recognizes foreign-realm DOM nodes with isNode() and uses isNode() in ExplorerTree and ConnectDialog onDragLeave', () => {
      // Simulate a node from another window realm where `relatedTarget instanceof window.Node` is false.
      const foreignNode = Object.assign(Object.create(null), { nodeType: 1, contains: () => false })
      expect(foreignNode instanceof Node).toBe(false)
      expect(isNode(foreignNode)).toBe(true)
      expect(isNode(null)).toBe(false)
      expect(isNode({})).toBe(false)

      const explorerSource = readFileSync('src/renderer/src/explorer/ExplorerTree.tsx', 'utf8')
      const connectSource = readFileSync('src/renderer/src/ConnectDialog.tsx', 'utf8')
      expect(explorerSource).not.toContain('instanceof Node')
      expect(explorerSource).toContain('isNode(event.relatedTarget) && event.currentTarget.contains(event.relatedTarget)')
      expect(connectSource).not.toContain('instanceof Node')
      expect(connectSource).toContain('isNode(event.relatedTarget) && event.currentTarget.contains(event.relatedTarget)')
    })
  })

  describe('#1762 (UI-534): Custom-menu window.close arms main close state via varia:begin-close', () => {
    it('awaits beginClose before files.closeWindow, coalesces concurrent closes, and cancels cleanly if beginClose rejects', async () => {
      const order: string[] = []
      const commands = new CommandService({ state: () => contextRecord('win32', {}) })
      const pausedDispose = vi.fn()
      const startupReconnect = {
        beginManual: vi.fn(() => ({ dispose: pausedDispose })),
        whenActiveSettled: vi.fn(() => Promise.resolve())
      }
      const layoutCloseCancelled = vi.fn()
      const closeCancelled = vi.fn()
      const closeWindowCancelled = vi.fn()
      let releaseBegin!: () => void
      const beginClose = vi.fn(() => new Promise<void>(resolve => {
        order.push('beginClose:start')
        releaseBegin = () => { order.push('beginClose:done'); resolve() }
      }))
      const files = {
        exiting: false,
        closeWindow: vi.fn(async () => {
          order.push('files.closeWindow')
          closeWindowCancelled()
        })
      }

      const reg = windowCloseContribution({
        commands,
        files: files as never,
        longRuns: { closeRefusal: () => undefined } as never,
        startupReconnect: startupReconnect as never,
        editorGroups: { prepareClose: vi.fn(), closeCancelled } as never,
        api: { beginClose, closeWindowCancelled }
      }, () => ({ flushLayout: async () => {}, layoutCloseCancelled }))
      cleanups.push(() => reg.dispose())

      // Two concurrent window.close runs coalesce into a single beginClose + closeWindow sequence.
      const first = commands.execute('window.close', undefined, 'menu')
      const second = commands.execute('window.close', undefined, 'menu')
      expect(beginClose).toHaveBeenCalledTimes(1)
      expect(files.closeWindow).not.toHaveBeenCalled()
      releaseBegin()
      await Promise.all([first, second])
      expect(order).toEqual(['beginClose:start', 'beginClose:done', 'files.closeWindow'])
      expect(closeWindowCancelled).toHaveBeenCalledTimes(1)
      expect(pausedDispose).toHaveBeenCalledTimes(1)
      expect(layoutCloseCancelled).toHaveBeenCalledTimes(1)
      expect(closeCancelled).toHaveBeenCalledTimes(1)

      // If beginClose rejects before entering files.closeWindow, cleanup and closeWindowCancelled still run.
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      beginClose.mockRejectedValueOnce(new Error('ipc failed'))
      await commands.execute('window.close', undefined, 'menu')
      expect(files.closeWindow).toHaveBeenCalledTimes(1)
      expect(closeWindowCancelled).toHaveBeenCalledTimes(2)
      expect(pausedDispose).toHaveBeenCalledTimes(2)
      expect(errorSpy).toHaveBeenCalled()
    })

    it('wires varia:begin-close through preload and main with trusted(event) and preserves existing closePending intent', () => {
      const preload = readFileSync('src/preload/index.ts', 'utf8')
      const main = readFileSync('src/main/index.ts', 'utf8')
      expect(preload).toContain("beginClose: () => ipcRenderer.invoke('varia:begin-close'),")
      const idx = main.indexOf("ipcMain.handle('varia:begin-close'")
      expect(idx).toBeGreaterThan(-1)
      const handler = main.slice(idx, idx + 260)
      expect(handler).toContain('if (!trusted(event)) return')
      expect(handler).toContain('if (closeApproved || !rendererReady || closePending) return')
      expect(handler).toContain("armClose('quit')")
      expect(main).toContain('function requestClose(intent: CloseIntent): void {\n  armClose(intent)')
    })
  })

  describe('#1764 (UI-536): QuickInput action-link keyboard exit, WorkspaceService guard rejection, and SsisStudioShell ssisPanes cleanup', () => {
    it('cycles Tab cleanly between input and .quick-input-message-link, closes on Escape from the link, and dismisses on blur from the link', async () => {
      vi.spyOn(document, 'hasFocus').mockReturnValue(true)
      const focus = fakeFocus('editor')
      const clock = manualTimers()
      const quickInput = new QuickInputService(focus.adapter, clock.timers)
      cleanups.push(() => quickInput.dispose())

      const workbench = { quickInput, platform: 'win32' } as unknown as Workbench
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench, children: createElement(QuickInput) }))
      })

      const actionRun = vi.fn()
      const openWithAction = async () => {
        await act(async () => {
          quickInput.show({
            ariaLabel: 'Command Palette',
            placeholder: 'Type a command',
            noun: 'commands',
            items: [{ id: 'a', label: 'Alpha' }],
            onDidAccept: () => {}
          })
          quickInput.setMessage({ text: 'Need help? ', severity: 'info', action: { label: 'Open Options', run: actionRun } })
        })
      }

      await openWithAction()
      const input = document.body.querySelector<HTMLInputElement>('.quick-input input')!
      const link = document.body.querySelector<HTMLButtonElement>('.quick-input-message-link')!
      expect(link).not.toBeNull()
      expect(document.activeElement).toBe(input)

      // Modified Ctrl/Alt/Meta+Tab must NOT cycle focus away from input.
      await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(input)
      await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', altKey: true, bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(input)
      await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', metaKey: true, bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(input)

      // Tab moves focus from input to action link without closing QuickInput.
      await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(link)
      expect(quickInput.visible).toBe(true)

      // Replacing view.message with a new message that also has an action remounts the button; focus restores to input (never stranded on body) so Escape still works.
      await act(async () => {
        quickInput.setMessage({ text: 'Updated hint ', severity: 'info', action: { label: 'Retry', run: actionRun } })
      })
      const updatedLink = document.body.querySelector<HTMLButtonElement>('.quick-input-message-link')!
      expect(updatedLink).not.toBe(link)
      expect(document.activeElement).toBe(input)

      // Tab cycles to updated link and back to input.
      await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(updatedLink)
      await act(async () => { updatedLink.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(input)

      // Move back to action link, then press Escape -> closes QuickInput.
      await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(updatedLink)
      await act(async () => { updatedLink.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
      expect(quickInput.visible).toBe(false)

      // Re-open with action link, focus link, blur outside QuickInput -> closes QuickInput.
      await openWithAction()
      const link2 = document.body.querySelector<HTMLButtonElement>('.quick-input-message-link')!
      const outside = document.createElement('button')
      document.body.append(outside)
      cleanups.push(() => outside.remove())
      await act(async () => { link2.focus() })
      expect(document.activeElement).toBe(link2)
      await act(async () => { outside.focus() })
      expect(quickInput.visible).toBe(false)
    })

    it('reverts ssisStudio.enabled and reports error when ssisDeactivateGuard rejects or throws synchronously (including sync update throws)', async () => {
      let stored = true
      const listeners = new Set<() => void>()
      const update = vi.fn(async (patch: Partial<{ 'ssisStudio.enabled': boolean }>) => {
        if (patch['ssisStudio.enabled'] !== undefined) {
          stored = patch['ssisStudio.enabled']
          for (const fn of listeners) fn()
        }
      })
      const fakeSettings = {
        getSnapshot: () => ({ values: { 'ssisStudio.enabled': stored } }),
        subscribe: (fn: () => void) => {
          listeners.add(fn)
          return () => { listeners.delete(fn) }
        },
        update
      }
      const onDeactivateError = vi.fn()
      const ws = new WorkspaceService({ settings: fakeSettings as never, onDeactivateError })
      cleanups.push(() => ws.dispose())
      ws.switchTo('ssis')

      // Async rejection
      const boom = new Error('guard failed')
      ws.setSsisDeactivateGuard(async () => { throw boom })
      stored = false
      for (const fn of listeners) fn()
      await flush()

      expect(onDeactivateError).toHaveBeenCalledWith(boom)
      expect(update).toHaveBeenCalledWith({ 'ssisStudio.enabled': true })
      expect(stored).toBe(true)
      expect(ws.getSnapshot()).toEqual({ active: 'ssis', ssisEnabled: true })

      // Synchronous throw + synchronous throw from settings.update revert
      const syncBoom = new Error('sync guard failed')
      const revertBoom = new Error('sync update failed')
      update.mockImplementationOnce(() => { throw revertBoom })
      ws.setSsisDeactivateGuard(() => { throw syncBoom })
      stored = false
      for (const fn of listeners) fn()
      await flush()

      expect(onDeactivateError).toHaveBeenCalledWith(syncBoom)
      expect(onDeactivateError).toHaveBeenCalledWith(revertBoom)
      expect(update).toHaveBeenCalledTimes(2)
      expect(ws.getSnapshot()).toEqual({ active: 'ssis', ssisEnabled: true })
    })

    it('resets ssisPanes visibility, locations, and outer tabs when SsisStudioShell unmounts', async () => {
      const fixture = workbenchFixture({ settings: { 'ssisStudio.enabled': true } })
      cleanups.push(() => fixture.dispose())
      const ssisPanes = fixture.ssisPanes as SsisPaneService
      const wb = { ...fixture, platform: 'win32' } as unknown as Workbench

      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(SsisStudioShell, { active: true }) }))
        await flush()
      })

      act(() => {
        ssisPanes.setOuterTabs({ solutionExplorer: true, editor: true, variables: true, search: false, properties: false, columnLineage: false })
        ssisPanes.set(
          { solutionExplorer: true, editor: true, variables: true, search: false, properties: false, columnLineage: false },
          { solutionExplorer: 'grid', editor: 'grid', variables: 'window', search: 'closed', properties: 'closed', columnLineage: 'closed' }
        )
      })
      expect(ssisPanes.location('variables')).toBe('window')
      expect(ssisPanes.hasOuterTab('variables')).toBe(true)
      expect(ssisPanes.getSnapshot().variables).toBe(true)

      // Unmount SsisStudioShell (e.g. when SSIS Studio is disabled).
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: wb, children: null }))
      })

      for (const id of ssisPaneIds) {
        expect(ssisPanes.getSnapshot()[id], `${id} visible`).toBe(false)
        expect(ssisPanes.location(id), `${id} location`).toBe('closed')
        expect(ssisPanes.hasOuterTab(id), `${id} outerTab`).toBe(false)
      }
    })
  })
})
