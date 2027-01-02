// @vitest-environment happy-dom
// QOL-12: Cross-Tab Result Comparison & Pinned Baselines — baseline lifecycle, bounded cap & errors, backend restart
// cleanup, cross-tab/baseline diff owner routing, REMOTE_RESULT gating, ComparePopover & PinBaselinePopover UI,
// Memory Popover Baselines visibility & management, and RPC schema/port ownership checks.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, Profiler, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import type { ResultColumn, ResultMemoryDetail, ResultsJobProgress, VariaApi } from '../src/shared/contracts'
import type { ProviderId } from '../src/shared/providers'
import type { PortMessage } from '../src/shared/ipc/port-messages'
import { validateRequest, validateResult } from '../src/main/validation'
import { baselineRequestFor, checkBaselineOwnership, ResultsPortHost, settleBaselineOwnership, type PortMainLike, type ResultsBackend } from '../src/main/backend/results-port'
import { dismissOutput } from '../src/renderer/src/contributions/output-focus'
import { EventBus } from '../src/renderer/src/core/events'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { windows } from '../src/renderer/src/core/windows'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import ComparePopover from '../src/renderer/src/results/ComparePopover'
import { CompareService, maxPinnedBaselines } from '../src/renderer/src/results/CompareService'
import { DerivedJobs } from '../src/renderer/src/results/derived-jobs'
import OutputPane from '../src/renderer/src/results/OutputPane'
import { ResultClient, type PortMessageEvent, type WindowLike, type WorkerLike } from '../src/renderer/src/results/ResultClient'
import { ResultsService } from '../src/renderer/src/results/ResultsService'
import type { WorkerRequest, WorkerResponse } from '../src/renderer/src/results/worker-protocol'
import { PinnedBaselinesSection, NerdDetails } from '../src/renderer/src/results/NerdMetrics'
import { nerdMetrics } from '../src/renderer/src/results/memory-details'
import { descriptor, fakeResultClient, summaryOf, type FakeHandle } from './fixtures/results'
import { deferred } from './fixtures/documents'
import { manualTimers, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const col = (name: string, dataType = 'int'): ResultColumn => ({ name, dataType, wire: 'text', nullable: false })

const drawnFixtures = new Set<() => void>()
afterEach(() => { for (const unmount of drawnFixtures) unmount(); drawnFixtures.clear() })

function makeFixture() {
  const client = fakeResultClient()
  const events = new EventBus()
  const timers = manualTimers()
  const progress = new Set<(value: ResultsJobProgress) => void>()
  let nextBaselineId = 500
  const pinBaseline = vi.fn<VariaApi['pinBaseline']>(async (args) => {
    const id = nextBaselineId++
    const label = args.label ?? `Baseline ${id}`
    return {
      ok: true,
      value: {
        descriptor: descriptor(id, {
          generation: args.generation ?? 1,
          index: 0,
          name: label,
          columns: [col('Id'), col('Name', 'nvarchar')],
          rowsRead: 42,
          rowsStored: 42,
          rowsAvailable: 42,
          bytesStored: 4096
        }),
        label,
        createdAt: 1797184800000,
        sourceResultId: args.resultId,
        baselineUsedBytes: 4096,
        baselineLimitBytes: 64 * 1024 * 1024
      }
    }
  })
  const unpinBaseline = vi.fn<VariaApi['unpinBaseline']>(async () => ({
    ok: true,
    value: { unpinned: true, usedBytes: 0, baselineUsedBytes: 0, baselineLimitBytes: 64 * 1024 * 1024 }
  }))
  const renameBaseline = vi.fn<VariaApi['renameBaseline']>(async (args) => ({
    ok: true,
    value: { resultId: args.resultId, label: args.label.trim() }
  }))
  const remoteQuery = vi.fn<NonNullable<VariaApi['remoteQuery']>>(async () => ({
    ok: false, code: 'TOO_LARGE', error: 'Not enough result memory to load this BigQuery result.'
  }))
  const api = {
    copyResults: vi.fn<VariaApi['copyResults']>(),
    saveResults: vi.fn<VariaApi['saveResults']>(),
    cancelResultsJob: vi.fn<VariaApi['cancelResultsJob']>(),
    onResultsJob: vi.fn<VariaApi['onResultsJob']>(listener => { progress.add(listener); return () => { progress.delete(listener) } }),
    remoteQuery,
    pinBaseline,
    unpinBaseline,
    renameBaseline
  }
  const results = new ResultsService({ client, api, events, frame: callback => callback(), timers: timers.timers, newId: () => crypto.randomUUID() })
  const tabNames = new Map<string, string>([['t1', 'Orders.sql'], ['t2', 'Staging.sql'], ['t3', 'BigQuery.sql']])
  const tabProviders = new Map<string, ProviderId>([['t1', 'sqlserver'], ['t2', 'sqlserver'], ['t3', 'bigquery']])
  const compare = new CompareService(results, {
    jobs: new DerivedJobs({ timers: timers.timers }),
    api,
    client,
    documentName: tabId => tabNames.get(tabId),
    documentProvider: tabId => tabProviders.get(tabId)
  })
  const loadTab = (tabId: string, queryId: string, sets: ReturnType<typeof descriptor>[]) => {
    results.begin(tabId, queryId)
    for (const value of sets) client.emit(queryId, { type: 'resultSet.opened', descriptor: value })
    void results.finish(tabId, queryId, { summary: summaryOf(sets) })
    return results.getSnapshot()[tabId].sets.map(set => set.key)
  }
  return { client, api, results, compare, tabNames, tabProviders, loadTab, pinBaseline, unpinBaseline, renameBaseline, remoteQuery }
}

function pickerWorkbench({ results, compare }: ReturnType<typeof makeFixture>) {
  return {
    results, compare,
    documents: { getSnapshot: () => ({ activeId: 't1' }), get: () => ({ kind: 'sql' }) },
    queries: { executionVersion: () => 1 },
    output: { onScreen: () => true },
    notifications: { notify: vi.fn() }
  } as unknown as Workbench
}

function pinFixture(local = [descriptor(1), descriptor(2)]) {
  const f = makeFixture()
  const [key] = f.loadTab('t1', 'q1', local)
  f.compare.openPinPicker('t1', key, 'toolbar')
  const workbench = pickerWorkbench(f)
  const container = document.body.appendChild(document.createElement('div'))
  container.dataset.outputOwner = 't1'
  const trigger = container.appendChild(document.createElement('button'))
  trigger.className = 'results-pin-baseline'
  trigger.getBoundingClientRect = () => new DOMRect(700, 10, 30, 24)
  const main = container.appendChild(document.createElement('div'))
  const root = createRoot(main)
  drawnFixtures.add(() => {
    act(() => { root.unmount(); container.remove() })
    f.compare.dispose()
  })
  act(() => {
    root.render(createElement(StrictMode, null, createElement(WorkbenchProvider, {
      workbench, children: createElement(ComparePopover, { tabId: 't1', tab: f.results.getSnapshot().t1 })
    })))
  })
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Pin as Baseline"]')
  const submit = () => dialog()!.querySelector<HTMLButtonElement>('button[type="submit"]')!
  const delayPin = (success = true) => {
    const gate = deferred<void>()
    const pin = f.pinBaseline.getMockImplementation()!
    f.pinBaseline.mockImplementationOnce(async args => {
      await gate.promise
      return success ? pin(args) : { ok: false, code: 'TOO_LARGE', error: 'Earlier request failed.' }
    })
    act(() => submit().click())
    expect(f.pinBaseline).toHaveBeenCalledOnce()
    return () => act(async () => { gate.resolve() })
  }
  return { ...f, key, container, main, trigger, dialog, submit, delayPin, output: workbench.output, toast: workbench.notifications.notify }
}


/** The query's `.query-split-host` around `output` (in its `.query-split`, inert while the query waits), with its BigQuery cost
 *  prompt's layer drawn beside it; returns the prompt's Cancel and a way to answer it (the split no longer inert). */
function promptBeside(output: HTMLElement): HTMLButtonElement & { answer(): void } {
  const host = document.body.appendChild(document.createElement('div'))
  host.className = 'query-split-host'
  const split = host.appendChild(document.createElement('div'))
  split.className = 'query-split'
  split.inert = true
  split.append(output)
  const layer = host.appendChild(document.createElement('div'))
  layer.className = 'document-prompt-layer'
  const cancel = layer.appendChild(document.createElement('button'))
  return Object.assign(cancel, { answer: () => { split.inert = false } })
}

describe('Comparison picker ownership', () => {
  it('does not re-render a closed picker for another tab’s results or result memory updates', () => {
    const f = makeFixture()
    f.loadTab('t1', 'q1', [descriptor(1)])
    f.loadTab('t2', 'q2', [descriptor(2)])
    const resultMemory = new class extends SnapshotStore<number> {
      change() { this.publish(this.getSnapshot() + 1) }
    }(0)
    const workbench = { ...pickerWorkbench(f), resultMemory } as unknown as Workbench
    const root = createRoot(document.createElement('div'))
    drawnFixtures.add(() => { act(() => root.unmount()); f.compare.dispose() })
    const onRender = vi.fn()
    act(() => root.render(createElement(WorkbenchProvider, {
      workbench, children: createElement(Profiler, {
        id: 'closed', onRender, children: createElement(ComparePopover, { tabId: 't1', tab: f.results.getSnapshot().t1 })
      })
    })))
    expect(onRender).toHaveBeenCalledOnce()
    onRender.mockClear()
    act(() => f.results.notify('t2', 'Copied'))
    act(() => resultMemory.change())
    expect(onRender).not.toHaveBeenCalled()
  })

  it("keeps Pin as Baseline open while its query's BigQuery cost prompt asks: its taking focus, presses anywhere, the window losing focus", () => {
    const f = pinFixture()
    f.dialog()!.querySelector<HTMLElement>('input, button')!.focus()
    const cancel = promptBeside(f.container)
    act(() => { cancel.focus() })
    act(() => { cancel.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    act(() => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    act(() => { window.dispatchEvent(new Event('blur')) })
    expect(f.compare.getSnapshot().pinPicker).toBeDefined()
    // Answered: a press outside closes it again.
    cancel.answer()
    act(() => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    expect(f.compare.getSnapshot().pinPicker).toBeUndefined()
    cancel.closest('.query-split-host')!.remove()
  })

  it('replaces an initially open pin form with a visible, focused Compare dialog in the same output', () => {
    const f = pinFixture()
    act(() => {
      const [other] = f.loadTab('t2', 'q2', [descriptor(3)])
      f.compare.open('t2', other)
    })
    expect(f.dialog()).not.toBeNull()
    act(() => f.compare.open('t1', f.key))
    const compare = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Compare"]')
    expect(compare).not.toBeNull()
    expect(compare?.contains(document.activeElement)).toBe(true)
    expect(f.compare.getSnapshot().pinPicker).toBeUndefined()
    expect(f.dialog()).toBeNull()
    expect(f.compare.getSnapshot().pickers.t2).toBeDefined()
  })

  it.each(['loadable', 'expired'])('focuses an available action when the only BigQuery peer is %s', async state => {
    const f = pinFixture([descriptor(1)])
    act(() => {
      const [remote] = f.loadTab('t3', 'q3', [descriptor(2, { residence: 'remote', rowsStored: 0 })])
      if (state === 'expired') f.results.markExpired('t3', remote)
      f.compare.open('t1', f.key)
    })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Compare"]')!
    expect(dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true)
    expect(document.activeElement).toBe(dialog.querySelector(state === 'expired' ? 'button[aria-label="Close Compare"]' : '.compare-load-remote'))
    expect(document.activeElement?.closest('[aria-disabled="true"]')).toBeNull()
    if (state === 'expired') return
    const gate = deferred<Awaited<ReturnType<typeof f.remoteQuery>>>()
    f.remoteQuery.mockReturnValueOnce(gate.promise)
    const load = dialog.querySelector<HTMLButtonElement>('.compare-load-remote')!
    act(() => load.click())
    expect(load.disabled).toBe(true)
    expect(document.activeElement).toBe(dialog.querySelector('button[aria-label="Close Compare"]'))
    await act(async () => { gate.resolve({ ok: false, error: 'Insufficient memory.' }) })
    expect(dialog.querySelector('[role="status"]')?.textContent).toContain('Insufficient memory.')
  })

  it('keeps a late load error out of a new Compare dialog on the same result', async () => {
    const f = pinFixture([descriptor(1)])
    const gate = deferred<Awaited<ReturnType<typeof f.remoteQuery>>>()
    f.remoteQuery.mockReturnValueOnce(gate.promise)
    act(() => {
      f.loadTab('t3', 'q3', [descriptor(2, { residence: 'remote', rowsStored: 0 })])
      f.compare.open('t1', f.key)
    })
    act(() => document.querySelector<HTMLButtonElement>('.compare-load-remote')!.click())
    expect(f.remoteQuery).toHaveBeenCalledOnce()
    act(() => {
      f.compare.openPinPicker('t1', f.key)
      f.compare.open('t1', f.key)
    })
    await act(async () => { gate.resolve({ ok: false, error: 'Earlier request failed.' }) })
    expect(document.querySelector('[aria-label="Compare"] [role="status"]')?.textContent).toBe('')
  })

  it.each(['success', 'failure'])('ignores a late %s in a new pin form for the same result', async outcome => {
    const f = pinFixture()
    const name = f.dialog()!.querySelector('input')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, '  Friday orders  ')
      name.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const finish = f.delayPin(outcome === 'success')
    // A command can replace the picker without React committing an intermediate closed state.
    act(() => {
      f.compare.closePinPicker()
      f.compare.openPinPicker('t1', f.key, 'toolbar')
    })
    const replacement = f.compare.getSnapshot().pinPicker
    const input = f.dialog()!.querySelector('input')!
    expect(f.submit().disabled).toBe(false)
    expect(f.submit().hasAttribute('aria-disabled')).toBe(false)
    await finish()
    expect(f.compare.getSnapshot().baselines).toHaveLength(outcome === 'success' ? 1 : 0)
    expect(f.compare.getSnapshot().pinPicker).toBe(replacement)
    if (outcome === 'success') expect(f.toast).not.toHaveBeenCalled()
    else expect(f.toast).toHaveBeenCalledExactlyOnceWith({ severity: 'error', message: 'Could not pin baseline “Friday orders”. Earlier request failed.', whole: true })
    expect(f.results.getSnapshot().t1.jobNotice).toBe('')
    expect(f.dialog()?.querySelector('[role="status"]')?.textContent).toBe('')
    expect(document.activeElement).toBe(input)
  })

  it('reports a late refusal in a toast without changing the replacement Compare dialog', async () => {
    const f = pinFixture()
    const finish = f.delayPin(false)
    act(() => f.compare.open('t1', f.key))
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Compare"]')!
    const active = document.activeElement
    expect(dialog.contains(active)).toBe(true)
    await finish()
    expect(f.toast).toHaveBeenCalledExactlyOnceWith({ severity: 'error', message: expect.stringContaining('Earlier request failed.'), whole: true })
    expect(f.results.getSnapshot().t1.jobNotice).toBe('')
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe('')
    expect(document.activeElement).toBe(active)
  })

  it.each(['hidden output', 'replaced query', 'closed results', 'closed tab'])('reports a late pin failure once in a toast (%s)', async reason => {
    const f = pinFixture()
    const notice = vi.spyOn(f.results, 'notify')
    const finish = f.delayPin(false)
    act(() => {
      if (reason === 'hidden output') {
        vi.spyOn(f.output, 'onScreen').mockReturnValue(false)
        f.compare.closePinPicker()
      } else if (reason === 'replaced query') f.loadTab('t1', 'q2', [descriptor(3)])
      else if (reason === 'closed results') f.results.closeResults('t1')
      else f.results.release('t1')
    })
    expect(f.dialog()).toBeNull()
    await finish()
    const label = f.pinBaseline.mock.calls[0][0].label
    expect(f.toast).toHaveBeenCalledExactlyOnceWith({ severity: 'error', message: `Could not pin baseline “${label}”. Earlier request failed.`, whole: true })
    expect(notice).not.toHaveBeenCalled()
  })

  it('does not give focus back to the toolbar after the user opens another dialog while pinning', async () => {
    const f = pinFixture()
    const finish = f.delayPin()
    const palette = f.container.appendChild(document.createElement('div'))
    palette.setAttribute('role', 'dialog')
    const input = palette.appendChild(document.createElement('input'))
    act(() => input.focus())
    await finish()
    expect(f.dialog()).toBeNull()
    expect(document.activeElement).toBe(input)
  })

  it('restores focus after Shift+Tab to Cancel during a successful pin', async () => {
    const f = pinFixture()
    const submit = f.submit(), cancel = f.dialog()!.querySelector<HTMLButtonElement>('.compare-foot button[type="button"]')!
    act(() => submit.focus())
    const finish = f.delayPin()
    act(() => {
      submit.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }))
      cancel.focus()
    })
    expect(document.activeElement).toBe(cancel)
    await finish()
    expect(f.dialog()).toBeNull()
    expect(document.activeElement).toBe(f.trigger)
  })

  it('restores focus if pressing the hint leaves focus on the document body during a pin', async () => {
    const f = pinFixture()
    const submit = f.submit()
    act(() => submit.focus())
    const finish = f.delayPin()
    act(() => {
      f.dialog()!.querySelector('.pin-baseline-hint')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      submit.blur()
    })
    expect(document.activeElement).toBe(document.body)
    await finish()
    expect(f.dialog()).toBeNull()
    expect(document.activeElement).toBe(f.trigger)
  })

  it('restores focus when the palette returns focus to the form before a pin finishes', async () => {
    const f = pinFixture()
    const finish = f.delayPin()
    const palette = f.container.appendChild(document.createElement('div'))
    palette.setAttribute('role', 'dialog')
    const input = palette.appendChild(document.createElement('input'))
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F1' }))
      input.focus()
      palette.remove()
      f.submit().focus()
    })
    expect(document.activeElement).toBe(f.submit())
    await finish()
    expect(f.dialog()).toBeNull()
    expect(document.activeElement).toBe(f.trigger)
  })

  it('keeps the submit button focused through a delayed refusal and Escape restores the toolbar', async () => {
    const f = pinFixture()
    const submit = f.submit(), input = f.dialog()!.querySelector('input')!
    act(() => submit.focus())
    const finish = f.delayPin(false)
    expect(submit.disabled).toBe(false)
    expect(submit.getAttribute('aria-disabled')).toBe('true')
    expect(input.readOnly).toBe(true)
    act(() => submit.click())
    expect(f.pinBaseline).toHaveBeenCalledOnce()
    await finish()
    expect(f.dialog()?.querySelector('[role="status"]')?.textContent).toContain('Earlier request failed.')
    expect(f.results.getSnapshot().t1.jobNotice).toBe('')
    expect(f.toast).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(submit)
    expect(submit.hasAttribute('aria-disabled')).toBe(false)
    expect(input.readOnly).toBe(false)
    act(() => { submit.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(f.dialog()).toBeNull()
    expect(document.activeElement).toBe(f.trigger)
  })

  it('keeps the pin form inside its window on resize and follows the anchor on scroll', () => {
    const width = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(900)
    try {
      const f = pinFixture()
      expect(f.dialog()?.style.left).toBe('390px')
      width.mockReturnValue(400)
      act(() => { window.dispatchEvent(new Event('resize')) })
      expect(f.dialog()?.style.left).toBe('52px')
      f.trigger.getBoundingClientRect = () => new DOMRect(350, 40, 30, 24)
      act(() => { f.container.dispatchEvent(new Event('scroll')) })
      expect(f.dialog()?.style.left).toBe('40px')
      expect(f.dialog()?.style.top).toBe('68px')
    } finally { width.mockRestore() }
  })

  it('foregrounds the owner and dismisses only when that output moves to a different window', () => {
    const focus = vi.spyOn(window, 'focus')
    const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    try {
      const f = pinFixture()
      expect(focus).toHaveBeenCalled()
      act(() => windows.adopted())
      expect(f.dialog()).not.toBeNull()
      const other = document.implementation.createHTMLDocument('popout')
      act(() => { other.body.append(f.container); windows.adopted() })
      expect(f.dialog()).toBeNull()
      expect(f.compare.getSnapshot().pinPicker).toBeUndefined()
    } finally { focus.mockRestore(); focused.mockRestore() }
  })

  it('repositions when an editor group resizes and its toolbar subsequently folds the trigger', () => {
    const callbacks = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly resize: () => void) {}
      observe(target: Element) { callbacks.set(target, this.resize) }
      disconnect() { for (const [element, callback] of callbacks) if (callback === this.resize) callbacks.delete(element) }
    })
    try {
      const f = pinFixture()
      f.trigger.getBoundingClientRect = () => new DOMRect(450, 10, 30, 24)
      act(() => callbacks.get(f.container)?.())
      expect(f.dialog()?.style.left).toBe('140px')
      f.trigger.getBoundingClientRect = () => new DOMRect()
      f.main.getBoundingClientRect = () => new DOMRect(10, 90, 450, 200)
      act(() => callbacks.get(f.trigger)?.())
      expect(f.dialog()?.style.left).toBe('108px')
      expect(f.dialog()?.style.top).toBe('94px')
      act(() => f.compare.closePinPicker())
      expect(callbacks.size).toBe(0)
    } finally { vi.unstubAllGlobals() }
  })

  it('dismisses the pin form as soon as its own output hides', async () => {
    const f = workbenchFixture()
    const tab = f.documents.create('Orders.sql', 'SELECT 1', 'master')
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const release = f.output.mount(tab.id, document)
    drawnFixtures.add(() => {
      act(() => { root.unmount(); container.remove() })
      release()
      f.dispose()
    })
    f.results.begin(tab.id, 'q1')
    await f.results.finish(tab.id, 'q1', { summary: summaryOf([descriptor(1)]) })
    f.output.show(tab.id, 'results')
    act(() => {
      root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench,
        children: createElement(OutputPane, { tabId: tab.id, name: tab.name, cross: false, axis: 'below', activate: () => {} }) }))
    })
    const key = f.results.getSnapshot()[tab.id].sets[0].key
    act(() => f.compare.openPinPicker(tab.id, key))
    act(() => dismissOutput(document.body))
    expect(f.compare.getSnapshot().pinPicker).toBeDefined()
    act(() => dismissOutput(container.querySelector<HTMLElement>('[data-output-owner]')!))
    expect(f.compare.getSnapshot().pinPicker).toBeUndefined()
  })
})

describe('QOL-12: Pinned Baselines & Cross-Tab Comparison', () => {
  it('pins, renames, unpins, enforces the 8-baseline cap, and clears baselines on backend restart', async () => {
    const f = makeFixture()
    const [k1] = f.loadTab('t1', 'q1', [descriptor(1, { columns: [col('Id'), col('Name', 'nvarchar')], name: 'Before' })])

    expect(f.compare.canPinBaseline('t1', k1)).toMatchObject({ ok: true })
    const pinned = await f.compare.pinBaseline('t1', k1, 'Pre-Migration Snapshot')
    expect('baseline' in pinned).toBe(true)
    if (!('baseline' in pinned)) return
    expect(pinned.baseline.label).toBe('Pre-Migration Snapshot')
    expect(f.compare.getSnapshot().baselines).toHaveLength(1)
    expect(f.compare.hasBaseline(pinned.baseline.resultId)).toBe(true)

    const renamed = await f.compare.renameBaseline(pinned.baseline.resultId, 'Baseline v2')
    expect(renamed).toEqual({ label: 'Baseline v2' })
    expect(f.compare.getSnapshot().baselines[0].label).toBe('Baseline v2')

    // Fill up to the 8-baseline cap and verify the 9th is refused immediately.
    for (let i = 1; i < maxPinnedBaselines; i++) {
      const next = await f.compare.pinBaseline('t1', k1, `Snap ${i + 1}`)
      expect('baseline' in next).toBe(true)
    }
    expect(f.compare.getSnapshot().baselines).toHaveLength(maxPinnedBaselines)
    const ninth = await f.compare.pinBaseline('t1', k1, 'Snap 9')
    expect('error' in ninth && ninth.error).toContain(`Maximum of ${maxPinnedBaselines}`)

    // Unpinning one frees a slot.
    const firstId = f.compare.getSnapshot().baselines[0].resultId
    expect(await f.compare.unpinBaseline(firstId)).toBe(true)
    expect(f.compare.getSnapshot().baselines).toHaveLength(maxPinnedBaselines - 1)
    expect(f.compare.hasBaseline(firstId)).toBe(false)

    // Backend restart (new generation) clears all stale baselines automatically.
    f.client.lose()
    expect(f.compare.getSnapshot().baselines).toHaveLength(0)
    f.compare.dispose()
  })

  it('surfaces TOO_LARGE cleanly when BaselineBudget rejects a large pin', async () => {
    const f = makeFixture()
    const [k1] = f.loadTab('t1', 'q1', [descriptor(1, { columns: [col('Id'), col('Name', 'nvarchar')] })])
    f.pinBaseline.mockResolvedValueOnce({ ok: false, code: 'TOO_LARGE', error: 'Baseline memory limit exceeded.' })

    const outcome = await f.compare.pinBaseline('t1', k1, 'Huge Table')
    expect(outcome).toEqual({ error: 'Baseline memory limit exceeded.', code: 'TOO_LARGE' })
    expect(f.compare.getSnapshot().baselines).toHaveLength(0)
    f.compare.dispose()
  })

  it('gates Pin Baseline and Cross-Tab Compare on windowed BigQuery results (REMOTE_RESULT)', () => {
    const f = makeFixture()
    const [k1] = f.loadTab('t1', 'q1', [descriptor(1, { columns: [col('Id'), col('Name', 'nvarchar')] })])
    const [kRemote] = f.loadTab('t3', 'q3', [descriptor(3, { columns: [col('Id'), col('Name', 'nvarchar')], residence: 'remote', rowsStored: 0, rowsAvailable: 5000 })])

    expect(f.compare.canPinBaseline('t3', kRemote)).toEqual({ ok: false, remote: true, reason: 'Load result into memory first.' })
    expect(f.compare.otherTabTargetsOf('t1', k1)).toHaveLength(0)
    const remotes = f.compare.remoteOtherTabTargetsOf('t1', k1)
    expect(remotes).toHaveLength(1)
    expect(remotes[0].tabId).toBe('t3')
    expect(remotes[0].tabName).toBe('BigQuery.sql')
    f.compare.dispose()
  })

  it('routes cross-tab and baseline diffs with explicit owner set to the local tab handle (never charging BaselineBudget)', async () => {
    const f = makeFixture()
    const [k1] = f.loadTab('t1', 'q1', [descriptor(1, { columns: [col('Id'), col('Name', 'nvarchar')], name: 'Local' })])
    const [k2] = f.loadTab('t2', 'q2', [descriptor(2, { columns: [col('Id'), col('Name', 'nvarchar')], name: 'Other' })])

    // Cross-tab compare: Tab 1 (new) vs Tab 2 (old)
    const otherTargets = f.compare.otherTabTargetsOf('t1', k1)
    expect(otherTargets).toHaveLength(1)
    f.compare.open('t1', k1)
    f.compare.pick('t1', otherTargets[0].id)
    const localHandle = f.results.getSnapshot().t1.sets[0].handle as FakeHandle
    const otherHandle = f.results.getSnapshot().t2.sets[0].handle as FakeHandle

    await f.compare.run('t1')
    expect(otherHandle.diff).toHaveBeenCalledTimes(1)
    const crossArgs = vi.mocked(otherHandle.diff).mock.calls[0]
    expect(crossArgs[0]).toBe(localHandle)
    expect(crossArgs[1]?.owner).toBe(localHandle)

    // Pin a baseline from Tab 2, then compare Tab 1 (new) vs Pinned Baseline (old)
    const pinned = await f.compare.pinBaseline('t2', k2, 'Saved Baseline')
    expect('baseline' in pinned).toBe(true)
    if (!('baseline' in pinned)) return
    const baselineTargets = f.compare.baselineTargetsOf('t1', k1)
    expect(baselineTargets).toHaveLength(1)
    f.compare.open('t1', k1)
    f.compare.pick('t1', baselineTargets[0].id)
    await f.compare.run('t1')
    const baseHandle = pinned.baseline.handle as FakeHandle
    expect(baseHandle.diff).toHaveBeenCalledTimes(1)
    // Owner MUST be the local tab's handle so working memory & diff output are charged to Tab 1, never BaselineBudget!
    expect(vi.mocked(baseHandle.diff).mock.calls[0][1]?.owner).toBe(localHandle)

    // Verify closedReason updates when the baseline is unpinned
    const compKey = f.results.getSnapshot().t1.comparisons[1].key
    expect(f.compare.closedReason('t1', compKey)).toBeUndefined()
    await f.compare.unpinBaseline(pinned.baseline.resultId)
    expect(f.compare.closedReason('t1', compKey)).toContain('Saved Baseline')
    f.compare.dispose()
  })

  it('renders ComparePopover with This tab, Pinned baselines (N) with inline Rename/Unpin, and Open results from other tabs including Load into Memory action', async () => {
    const f = makeFixture()
    const [k1, k2] = f.loadTab('t1', 'q1', [
      descriptor(1, { index: 0, columns: [col('Id'), col('Name', 'nvarchar')], name: 'Before' }),
      descriptor(2, { index: 1, columns: [col('Id'), col('Name', 'nvarchar')], name: 'After' })
    ])
    f.loadTab('t2', 'q2', [descriptor(3, { index: 0, columns: [col('Id'), col('Name', 'nvarchar')], name: 'Prod' })])
    f.loadTab('t3', 'q3', [descriptor(4, { index: 0, columns: [col('Id'), col('Name', 'nvarchar')], residence: 'remote', rowsStored: 0, rowsAvailable: 2000 })])
    const pinRes = await f.compare.pinBaseline('t1', k1, 'Release 1.0')
    expect('baseline' in pinRes).toBe(true)

    const loadIntoMemory = vi.fn(async () => true)
    ;(f.results as unknown as { loadIntoMemory: typeof loadIntoMemory }).loadIntoMemory = loadIntoMemory
    f.compare.open('t1', k2)

    const workbench = pickerWorkbench(f)
    const container = document.createElement('div')
    container.setAttribute('data-output-owner', 't1')
    document.body.append(container)
    const root = createRoot(container)
    const unmount = () => { if (!drawnFixtures.delete(unmount)) return; act(() => { root.unmount(); container.remove() }) }
    drawnFixtures.add(unmount)
    const draw = () => act(() => { root.render(createElement(StrictMode, null, createElement(WorkbenchProvider, { workbench, children: createElement(ComparePopover, { tabId: 't1', tab: f.results.getSnapshot().t1 }) }))) })
    draw()

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Compare"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('This tab')
    expect(dialog.textContent).toContain('Pinned baselines (1)')
    expect(dialog.textContent).toContain('Release 1.0')
    expect(dialog.textContent).toContain('Open results from other tabs')
    expect(dialog.textContent).toContain('Staging · Prod')
    expect(dialog.textContent).toContain('Windowed BigQuery')
    // As in This tab, the rows end the name's line, with no second line when every column pairs.
    for (const name of ['Release 1.0', 'Staging · Prod']) {
      const target = [...dialog.querySelectorAll('.compare-target-body')].find(body => body.querySelector('.compare-target-name')?.textContent === name)!
      expect(target.querySelector('.compare-target-line > small')?.textContent, name).toMatch(/^[\d,]+ rows?$/)
      expect(target.querySelector('.compare-target-meta'), name).toBeNull()
    }

    const loadBtn = dialog.querySelector<HTMLButtonElement>('.compare-load-remote')!
    expect(loadBtn.textContent).toBe('Load result into memory first')
    act(() => { loadBtn.click() })
    expect(loadIntoMemory).toHaveBeenCalledWith('t3', f.results.getSnapshot().t3.sets[0].key, { returnFailure: true })

    // Inline unpin removes the baseline cleanly
    const unpinBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Unpin Baseline Release 1.0"]')!
    await act(async () => { unpinBtn.click() })
    expect(f.unpinBaseline).toHaveBeenCalledTimes(1)
    expect(f.compare.getSnapshot().baselines).toHaveLength(0)

    // Opening Pin as Baseline popover renders inside .state-chip-popover.pin-baseline-popover,
    // preserves typed custom label across backend errors, and restores focus to the trigger/grid after submit unmounts it
    const pinTrigger = document.createElement('button')
    pinTrigger.type = 'button'
    pinTrigger.className = 'results-pin-baseline'
    pinTrigger.getBoundingClientRect = () => ({ left: 100, top: 10, right: 130, bottom: 34, width: 30, height: 24, x: 100, y: 10, toJSON: () => ({}) })
    container.append(pinTrigger)
    act(() => { f.compare.openPinPicker('t1', k2, 'toolbar') })
    draw()
    const pinDialog = document.querySelector<HTMLElement>('.state-chip-popover.pin-baseline-popover[role="dialog"]')!
    expect(pinDialog).not.toBeNull()
    const pinInput = pinDialog.querySelector<HTMLInputElement>('.pin-baseline-input')!
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setValue.call(pinInput, 'Custom Label')
      pinInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    f.pinBaseline.mockResolvedValueOnce({ ok: false, code: 'TOO_LARGE', error: 'Over baseline budget.' })
    const pinSubmit = pinDialog.querySelector<HTMLButtonElement>('button[type="submit"]')!
    await act(async () => { pinSubmit.click(); await Promise.resolve() })
    expect(pinDialog.querySelector('[role="status"]')?.textContent).toContain('Over baseline budget.')
    expect(pinInput.value).toBe('Custom Label')

    // A successful submission closes its own form and restores focus to the trigger.
    await act(async () => { pinSubmit.click(); await Promise.resolve() })
    expect(f.pinBaseline).toHaveBeenCalledTimes(3)
    expect(document.querySelector('.pin-baseline-popover')).toBeNull()
    expect(document.activeElement).toBe(pinTrigger)

    unmount()
    f.compare.dispose()
  })

  it('displays every pinned baseline in Memory Popover PinnedBaselinesSection independently of Largest, with Rename, Release, and Release All', () => {
    // 8 large live results fill `largest` completely; small pinned baselines are NOT in `largest`, yet MUST appear in `baselines`!
    const detail: ResultMemoryDetail = {
      logicalBytes: 80_000_000,
      storedBytes: 80_000_000,
      compressedBytes: 0,
      packedLogicalBytes: 0,
      cacheBytes: 0,
      windowCacheBytes: 0,
      baselineUsedBytes: 2048,
      baselineLimitBytes: 64 * 1024 * 1024,
      codec: { name: 'zstd', level: 2, pagesPacked: 0, pagesUnpacked: 0, packInputBytes: 0, packMicroseconds: 0, unpackOutputBytes: 0, unpackMicroseconds: 0, cacheHits: 0, cacheLookups: 0, lastUnpackMicroseconds: 0 },
      heap: { committedBytes: 100_000_000, freeBytes: 20_000_000 },
      largest: Array.from({ length: 8 }, (_, i) => ({
        resultId: i + 1,
        logicalBytes: 10_000_000,
        storedBytes: 10_000_000,
        state: 'raw' as const
      })),
      baselines: [
        { resultId: 901, label: 'Tiny Baseline A', rows: 12, logicalBytes: 1024, storedBytes: 1024, state: 'raw', createdAt: 1797184200000 },
        { resultId: 902, label: 'Tiny Baseline B', rows: 25, logicalBytes: 2048, storedBytes: 1024, state: 'packed', createdAt: 1797184500000 }
      ]
    }
    const model = nerdMetrics(detail, id => ({ result: `Result ${id}` }))
    expect(model.biggest.some(row => row.resultId === 901 || row.resultId === 902)).toBe(false)
    expect(model.baselines).toHaveLength(2)
    expect(model.baselines[0].label).toBe('Tiny Baseline A')
    expect(model.baselines[1].stateLabel).toBe('Packed')

    const onRename = vi.fn()
    const onRelease = vi.fn()
    const onReleaseAll = vi.fn()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const unmount = () => { if (!drawnFixtures.delete(unmount)) return; act(() => { root.unmount(); container.remove() }) }
    drawnFixtures.add(unmount)
    act(() => {
      root.render(createElement(NerdDetails, {
        model,
        onRenameBaseline: onRename,
        onReleaseBaseline: onRelease,
        onReleaseAllBaselines: onReleaseAll
      }))
    })
    expect(container.textContent).toContain('Pinned baselines')
    expect(container.textContent).toContain('Tiny Baseline A')
    expect(container.textContent).toContain('Tiny Baseline B')

    const releaseBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Release Baseline Tiny Baseline A"]')!
    act(() => { releaseBtn.click() })
    expect(onRelease).toHaveBeenCalledWith(901)

    const releaseAllBtn = [...container.querySelectorAll<HTMLButtonElement>('.memory-close-all')].find(b => b.textContent === 'Release All')!
    act(() => { releaseAllBtn.click() })
    expect(onReleaseAll).toHaveBeenCalledWith([901, 902])

    // Verify PinnedBaselinesSection hides cleanly when empty
    act(() => { root.render(createElement(PinnedBaselinesSection, { baselines: [] })) })
    expect(container.querySelector('.memory-baselines-group')).toBeNull()
    unmount()
  })

  it('validates baseline RPC params/results and enforces ResultsPortHost ownership & owner forwarding on cross-budget diffs', async () => {
    expect(validateRequest('results.pinBaseline', { resultId: 5, label: 'My Baseline', generation: 1 })).toEqual({ resultId: 5, label: 'My Baseline', generation: 1 })
    expect(validateRequest('results.unpinBaseline', { resultId: 5, generation: 1 })).toEqual({ resultId: 5, generation: 1 })
    expect(validateRequest('results.renameBaseline', { resultId: 5, label: 'New Name', generation: 1 })).toEqual({ resultId: 5, label: 'New Name', generation: 1 })
    expect(() => validateRequest('results.renameBaseline', { resultId: 5, label: '   ' })).toThrow()
    expect(validateResult('results.unpinBaseline', { unpinned: true, usedBytes: 0, baselineUsedBytes: 0, baselineLimitBytes: 1024 })).toEqual({ unpinned: true, usedBytes: 0, baselineUsedBytes: 0, baselineLimitBytes: 1024 })
    expect(validateResult('results.renameBaseline', { resultId: 5, label: 'New Name' })).toEqual({ resultId: 5, label: 'New Name' })

    const diffCalls: Array<{ generation: number; params: unknown }> = []
    const posted: PortMessage[] = []
    const messageListeners: Array<(event: { data: unknown }) => void> = []
    const fakePort: PortMainLike = {
      postMessage: msg => { posted.push(structuredClone(msg) as PortMessage) },
      on: ((event: 'message' | 'close', fn: (event: { data: unknown }) => void) => {
        if (event === 'message') messageListeners.push(fn)
        return fakePort
      }) as PortMainLike['on'],
      start: () => {},
      close: () => {}
    }
    const backend = {
      readyGeneration: () => 1,
      diff: (generation: number, params: unknown) => {
        diffCalls.push({ generation, params })
        return {
          done: Promise.resolve({
            descriptor: descriptor(77, { kind: 'diff' }),
            match: { mode: 'auto' as const, columns: ['Id'] }, same: 1, changed: 0, added: 0, removed: 0, soft: 0,
            approximate: false, leftOnly: [], rightOnly: [], repeated: 0, possible: 0, possibleSkipped: false,
            nothingPaired: false, columnChanges: [], trailingHidden: 0, overview: [], units: 0, layout: 'unified' as const
          }),
          cancel: () => {}
        }
      },
      close: vi.fn(async () => ({ closed: 0 }))
    } as unknown as ResultsBackend
    const host = new ResultsPortHost({
      backend,
      createChannel: () => ({ port1: fakePort, port2: {} })
    })
    host.backendState({ status: 'ready', generation: 1, pid: 10, runtime: 'test', platform: 'test' })
    host.open({ postMessage: () => {} })
    host.own([descriptor(10), descriptor(20)])
    expect(host.owns(1, 10)).toBe(true)

    for (const fn of messageListeners) fn({ data: { t: 'diff', rid: 1, generation: 1, resultId: 10, right: 20, exact: false, context: -1, owner: 20 } })
    await new Promise(resolve => setImmediate(resolve))
    expect(diffCalls).toHaveLength(1)
    expect(diffCalls[0].params).toMatchObject({ left: 10, right: 20, owner: 20 })

    // Invalid owner (neither left nor right) is rejected with INVALID_REQUEST
    for (const fn of messageListeners) fn({ data: { t: 'diff', rid: 2, generation: 1, resultId: 10, right: 20, exact: false, context: -1, owner: 30 } })
    await new Promise(resolve => setImmediate(resolve))
    expect(posted.some(m => m.t === 'end' && m.rid === 2 && !m.ok && m.code === 'INVALID_REQUEST')).toBe(true)

    // Disowned baseline/result is rejected with RESULT_UNAVAILABLE
    host.disownResult(1, 10)
    expect(host.owns(1, 10)).toBe(false)
    for (const fn of messageListeners) fn({ data: { t: 'diff', rid: 3, generation: 1, resultId: 10, right: 20, exact: false, context: -1, owner: 20 } })
    await new Promise(resolve => setImmediate(resolve))
    expect(posted.some(m => m.t === 'end' && m.rid === 3 && !m.ok && m.code === 'RESULT_UNAVAILABLE')).toBe(true)

    // L1: Raw string upper bound (>512 chars of padded whitespace) is rejected before trim
    expect(() => validateRequest('results.pinBaseline', { resultId: 5, generation: 1, label: ' '.repeat(520) + 'A' })).toThrow()
    expect(() => validateRequest('results.renameBaseline', { resultId: 5, generation: 1, label: ' '.repeat(520) + 'A' })).toThrow()
  })

  it('H3/H4: inline baseline rename does not nest inside label, avoids duplicate commits, restores focus on Escape, and surfaces remote load refusals & expiry', async () => {
    const f = makeFixture()
    const [k1] = f.loadTab('t1', 'q1', [descriptor(1, { index: 0, columns: [col('Id'), col('Name', 'nvarchar')], name: 'OnlyLocal' })])
    f.loadTab('t3', 'q3', [descriptor(4, { index: 0, columns: [col('Id'), col('Name', 'nvarchar')], residence: 'remote', rowsStored: 0, rowsAvailable: 2000 })])

    // H4: canPick is true even when ONLY a windowed BigQuery result in another tab shares columns
    expect(f.compare.canPick('t1', k1)).toBe(true)
    f.compare.open('t1', k1)
    expect(f.compare.getSnapshot().pickers.t1?.target).toBeUndefined()

    // Pin a baseline so we can also test H3 inline rename in ComparePopover
    await f.compare.pinBaseline('t1', k1, 'Orig')
    f.compare.open('t1', k1)

    // Real ResultsService.loadIntoMemory: default returns undefined on backend error (no double-announce),
    // while { returnFailure: true } (used by ComparePopover) returns the refusal string!
    const remoteKey = f.results.getSnapshot().t3.sets[0].key
    expect(await f.results.loadIntoMemory('t3', remoteKey)).toBeUndefined()
    expect(f.remoteQuery).toHaveBeenCalledTimes(1)

    const workbench = { results: f.results, compare: f.compare } as unknown as Workbench
    const container = document.createElement('div')
    container.setAttribute('data-output-owner', 't1')
    document.body.append(container)
    const root = createRoot(container)
    const unmount = () => { if (!drawnFixtures.delete(unmount)) return; act(() => { root.unmount(); container.remove() }) }
    drawnFixtures.add(unmount)
    const draw = () => act(() => { root.render(createElement(StrictMode, null, createElement(WorkbenchProvider, { workbench, children: createElement(ComparePopover, { tabId: 't1', tab: f.results.getSnapshot().t1 }) }))) })
    draw()

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Compare"]')!
    // H3: Clicking Rename renders input OUTSIDE <label>, commits once on Enter + blur, and surfaces errors
    const renameBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Rename Baseline Orig"]')!
    act(() => { renameBtn.click() })
    const input = dialog.querySelector<HTMLInputElement>('.compare-baseline-rename')!
    expect(input).not.toBeNull()
    expect(input.closest('label')).toBeNull()

    // Escape cancels rename and restores focus without dismissing ComparePopover
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(document.querySelector('[role="dialog"][aria-label="Compare"]')).not.toBeNull()
    expect(dialog.querySelector('.compare-baseline-rename')).toBeNull()
    expect(document.activeElement).toBe(dialog.querySelector('button[aria-label="Rename Baseline Orig"]'))

    // Enter + blur commits ONLY ONCE and displays backend error in status region
    f.renameBaseline.mockResolvedValueOnce({ ok: false, error: 'Duplicate baseline name.' })
    act(() => { dialog.querySelector<HTMLButtonElement>('button[aria-label="Rename Baseline Orig"]')!.click() })
    const input2 = dialog.querySelector<HTMLInputElement>('.compare-baseline-rename')!
    await act(async () => {
      input2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      input2.blur()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(f.renameBaseline).toHaveBeenCalledTimes(1)
    expect(dialog.querySelector('[role="status"]')?.textContent).toContain('Duplicate baseline name.')

    // H1/H4: Clicking Load result into memory calls REAL ResultsService.loadIntoMemory({ returnFailure: true })
    // and surfaces backend TOO_LARGE error in the popover status region
    const loadBtn = dialog.querySelector<HTMLButtonElement>('.compare-load-remote')!
    await act(async () => { loadBtn.click(); await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(f.remoteQuery).toHaveBeenCalledTimes(2)
    expect(dialog.querySelector('[role="status"]')?.textContent).toContain('Not enough result memory to load this BigQuery result.')

    // H1/H4: Marking the remote target expired via real ResultsService.markExpired disables and labels it Expired in BigQuery
    act(() => { f.results.markExpired('t3', remoteKey) })
    draw()
    const expiredBtn = dialog.querySelector<HTMLButtonElement>('.compare-load-remote')!
    expect(expiredBtn.disabled).toBe(true)
    expect(expiredBtn.textContent).toBe('Expired in BigQuery')

    unmount()
    f.compare.dispose()
  })

  it('M1/M2: refuses lost handles on racing backend restart, returns only succeeded IDs from unpinAllBaselines, and handles Escape/errors in PinnedBaselinesSection', async () => {
    const f = makeFixture()
    const [k1] = f.loadTab('t1', 'q1', [descriptor(1, { columns: [col('Id'), col('Name', 'nvarchar')] })])

    // M2: Racing backend restart marks newly opened baseline handle as lost -> refused & disposed, never published
    const origOpen = f.client.open
    f.client.open = vi.fn((desc) => {
      const h = origOpen(desc) as FakeHandle
      h.snapshot = { ...h.snapshot, state: 'lost' }
      return h
    })
    const lostOutcome = await f.compare.pinBaseline('t1', k1, 'Race Baseline')
    expect(lostOutcome).toEqual({ error: 'The SQL backend stopped.' })
    expect(f.compare.getSnapshot().baselines).toHaveLength(0)
    f.client.open = origOpen

    // M1: unpinAllBaselines returns only successfully unpinned IDs
    const p1 = await f.compare.pinBaseline('t1', k1, 'B1')
    const p2 = await f.compare.pinBaseline('t1', k1, 'B2')
    if (!('baseline' in p1) || !('baseline' in p2)) throw new Error('expected baselines')
    f.unpinBaseline.mockResolvedValueOnce({ ok: true, value: { unpinned: true, usedBytes: 0, baselineUsedBytes: 0, baselineLimitBytes: 1024 } })
    f.unpinBaseline.mockResolvedValueOnce({ ok: false, error: 'Backend busy.' })
    const removed = await f.compare.unpinAllBaselines()
    expect(removed).toEqual([p1.baseline.resultId])
    expect(f.compare.getSnapshot().baselines).toHaveLength(1)

    // M1: PinnedBaselinesSection calls preventDefault+stopPropagation on Escape, restores focus, and shows rename errors
    const onRename = vi.fn(async () => ({ error: 'Invalid baseline label.' }))
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const unmount = () => { if (!drawnFixtures.delete(unmount)) return; act(() => { root.unmount(); container.remove() }) }
    drawnFixtures.add(unmount)
    act(() => {
      root.render(createElement(PinnedBaselinesSection, {
        baselines: [{ resultId: 901, label: 'Alpha', rows: '10 rows', logical: '1 KB', stored: '1 KB', state: 'raw', stateLabel: 'Raw', createdAt: 1797184200000, createdLabel: '12:00' }],
        onRename
      }))
    })
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Rename Baseline Alpha"]')!.click() })
    const editInput = container.querySelector<HTMLInputElement>('.memory-baseline-input')!
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => { editInput.dispatchEvent(esc); await Promise.resolve() })
    expect(esc.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(container.querySelector('button[aria-label="Rename Baseline Alpha"]'))

    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Rename Baseline Alpha"]')!.click() })
    await act(async () => {
      container.querySelector<HTMLFormElement>('.memory-baseline-edit')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(container.querySelector('.memory-baseline-error')?.textContent).toContain('Invalid baseline label.')

    // M1: Keyboard Release moves focus to next remaining row's Release button, and Release-last / Release-all calls onFocusFallback
    const onFocusFallback = vi.fn()
    let rows = [
      { resultId: 901, label: 'Alpha', rows: '10 rows', logical: '1 KB', stored: '1 KB', state: 'raw' as const, stateLabel: 'Raw', createdAt: 1797184200000, createdLabel: '12:00' },
      { resultId: 902, label: 'Beta', rows: '20 rows', logical: '2 KB', stored: '2 KB', state: 'raw' as const, stateLabel: 'Raw', createdAt: 1797184300000, createdLabel: '12:01' }
    ]
    const renderRows = () => act(() => {
      root.render(createElement(PinnedBaselinesSection, {
        baselines: rows,
        onFocusFallback,
        onRelease: (id: number) => { rows = rows.filter(r => r.resultId !== id); renderRows(); return true },
        onReleaseAll: () => { rows = []; renderRows(); return true }
      }))
    })
    renderRows()
    const firstRelease = container.querySelector<HTMLButtonElement>('button[aria-label="Release Baseline Alpha"]')!
    firstRelease.focus()
    act(() => { firstRelease.click() })
    expect(document.activeElement).toBe(container.querySelector('button[aria-label="Release Baseline Beta"]'))
    expect(onFocusFallback).not.toHaveBeenCalled()

    // Releasing the last remaining baseline invokes onFocusFallback across N -> 0 transition
    const lastRelease = container.querySelector<HTMLButtonElement>('button[aria-label="Release Baseline Beta"]')!
    lastRelease.focus()
    act(() => { lastRelease.click() })
    expect(onFocusFallback).toHaveBeenCalledTimes(1)

    // Release all invokes onFocusFallback too
    rows = [
      { resultId: 903, label: 'Gamma', rows: '5 rows', logical: '1 KB', stored: '1 KB', state: 'raw' as const, stateLabel: 'Raw', createdAt: 1797184400000, createdLabel: '12:02' }
    ]
    renderRows()
    const releaseAllBtn = container.querySelector<HTMLButtonElement>('.memory-close-all')!
    releaseAllBtn.focus()
    act(() => { releaseAllBtn.click() })
    expect(onFocusFallback).toHaveBeenCalledTimes(2)
    unmount()
    f.compare.dispose()
  })

  it('defaults Exact text ON for cross-engine pairs across tabs and baselines (SQL Server vs BigQuery)', async () => {
    const f = makeFixture()
    // Tab 1: SQL Server, Tab 2: SQL Server, Tab 3: BigQuery (in-memory residence)
    const ordinary = { ...col('Name', 'nvarchar'), collation: { lcid: 1033, sortId: 52, codePage: 1252, utf8: false, options: 25 } }
    const [kSql1] = f.loadTab('t1', 'q1', [descriptor(1, { columns: [col('Id'), ordinary], name: 'SqlA' })])
    f.loadTab('t2', 'q2', [descriptor(2, { columns: [col('Id'), ordinary], name: 'SqlB' })])
    const [kBq] = f.loadTab('t3', 'q3', [descriptor(3, { columns: [col('Id'), col('Name', 'STRING')], name: 'BqOrders', residence: 'memory', rowsAvailable: 10, rowsStored: 10 })])

    // Opening Compare on SQL Server tab 1 against BigQuery tab 3 when BigQuery is the picked target defaults exact = true
    const otherTargets = f.compare.otherTabTargetsOf('t1', kSql1)
    const sql2Target = otherTargets.find(t => t.tabId === 't2')!
    const bqTarget = otherTargets.find(t => t.tabId === 't3')!
    expect(sql2Target).toBeDefined()
    expect(bqTarget).toBeDefined()

    f.compare.open('t1', kSql1)
    // Default target is t2 (same engine: SQL Server vs SQL Server) -> exact defaults false
    expect(f.compare.getSnapshot().pickers.t1.exact).toBe(false)
    // Picking BigQuery tab flips exact default ON
    f.compare.pick('t1', bqTarget.id)
    expect(f.compare.getSnapshot().pickers.t1.exact).toBe(true)
    // Picking SQL Server tab again flips exact default back OFF (user did not explicitly toggle Exact)
    f.compare.pick('t1', sql2Target.id)
    expect(f.compare.getSnapshot().pickers.t1.exact).toBe(false)
    f.compare.close('t1')

    // Opening Compare on BigQuery tab 3 when only SQL Server tabs are available defaults exact = true right in open()
    f.compare.open('t3', kBq)
    expect(f.compare.getSnapshot().pickers.t3.exact).toBe(true)
    f.compare.close('t3')

    // Pinning BigQuery result as a baseline records provider='bigquery'; comparing it from SQL Server tab defaults exact = true
    const bqPinned = await f.compare.pinBaseline('t3', kBq, 'BQ Snapshot')
    expect('baseline' in bqPinned).toBe(true)
    if (!('baseline' in bqPinned)) return
    expect(bqPinned.baseline.provider).toBe('bigquery')

    f.compare.open('t1', kSql1)
    // First target in open() is now the pinned BigQuery baseline -> exact defaults true
    expect(f.compare.getSnapshot().pickers.t1.exact).toBe(true)
    // User explicitly overrides Exact to false -> respected across subsequent pick()
    f.compare.setExact('t1', false)
    f.compare.pick('t1', bqTarget.id)
    expect(f.compare.getSnapshot().pickers.t1.exact).toBe(false)
    f.compare.close('t1')

    // Pinning SQL Server result as a baseline records provider='sqlserver'; comparing from BigQuery tab defaults exact = true
    const sqlPinned = await f.compare.pinBaseline('t1', kSql1, 'SQL Snapshot')
    expect('baseline' in sqlPinned).toBe(true)
    if (!('baseline' in sqlPinned)) return
    expect(sqlPinned.baseline.provider).toBe('sqlserver')
    const bqBaselineTarget = f.compare.baselineTargetsOf('t3', kBq).find(b => b.baseline.resultId === bqPinned.baseline.resultId)!
    const sqlBaselineTarget = f.compare.baselineTargetsOf('t3', kBq).find(b => b.baseline.resultId === sqlPinned.baseline.resultId)!
    f.compare.open('t3', kBq)
    f.compare.pick('t3', bqBaselineTarget.id)
    expect(f.compare.getSnapshot().pickers.t3.exact).toBe(false)
    f.compare.pick('t3', sqlBaselineTarget.id)
    expect(f.compare.getSnapshot().pickers.t3.exact).toBe(true)

    // M1: ComparePopover renders .compare-cross-collation for cross-tab AND pinned-baseline SQL Server <-> BigQuery pairs
    // (both with Exact ON and when user toggles Exact OFF), and hides it for same-engine pairs.
    const workbench = { results: f.results, compare: f.compare, platform: 'linux' } as unknown as Workbench
    const container = document.createElement('div')
    container.setAttribute('data-output-owner', 't1')
    document.body.append(container)
    const root = createRoot(container)
    const unmount = () => { if (!drawnFixtures.delete(unmount)) return; act(() => { root.unmount(); container.remove() }) }
    drawnFixtures.add(unmount)
    const draw = (tabId: string) => act(() => {
      root.render(createElement(StrictMode, null, createElement(WorkbenchProvider, { workbench, children: createElement(ComparePopover, { tabId, tab: f.results.getSnapshot()[tabId] }) })))
    })

    // Cross-tab SQL Server (t1) vs BigQuery (t3): banner renders with Exact ON and with Exact toggled OFF
    f.compare.close('t3')
    f.compare.open('t1', kSql1)
    f.compare.pick('t1', bqTarget.id)
    f.compare.setExact('t1', true)
    draw('t1')
    let dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Compare"]')!
    expect(dialog.querySelector('.compare-cross-collation')?.textContent).toContain('defaults to Exact text')
    act(() => { f.compare.setExact('t1', false) })
    draw('t1')
    expect(dialog.querySelector('.compare-cross-collation')?.textContent).toContain('Collation comparison follows the left')

    // Same-engine SQL Server (t1) vs SQL Server (t2): no cross-engine banner
    act(() => { f.compare.pick('t1', sql2Target.id) })
    draw('t1')
    expect(dialog.querySelector('.compare-cross-collation')).toBeNull()
    // UI-729: local ICU equality can also differ for two SQL Server inputs.
    expect(dialog.querySelector('.compare-local-collation')?.textContent).toMatch(/ICU.*SQL Server.*Exact text/)
    act(() => { f.compare.setExact('t1', true) })
    draw('t1')
    expect(dialog.querySelector('.compare-local-collation')).toBeNull()

    // Pinned BigQuery baseline vs SQL Server (t1): banner renders for both Exact ON and Exact OFF
    act(() => { f.compare.pick('t1', bqBaselineTarget.id); f.compare.setExact('t1', true) })
    draw('t1')
    dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Compare"]')!
    expect(dialog.querySelector('.compare-cross-collation')?.textContent).toContain('defaults to Exact text')
    act(() => { f.compare.setExact('t1', false) })
    draw('t1')
    expect(dialog.querySelector('.compare-cross-collation')?.textContent).toContain('Collation comparison follows the left')

    unmount()
    f.compare.dispose()
  })

  it('surfaces failed unpin errors in ComparePopover status region and shows the independent-budget note in Memory popover', async () => {
    const f = makeFixture()
    const [k1] = f.loadTab('t1', 'q1', [descriptor(1, { index: 0, columns: [col('Id'), col('Name', 'nvarchar')], name: 'Orders' })])
    const pinRes = await f.compare.pinBaseline('t1', k1, 'Keep Me')
    expect('baseline' in pinRes).toBe(true)
    f.compare.open('t1', k1)

    const workbench = { results: f.results, compare: f.compare } as unknown as Workbench
    const container = document.createElement('div')
    container.setAttribute('data-output-owner', 't1')
    document.body.append(container)
    const root = createRoot(container)
    const unmount = () => { if (!drawnFixtures.delete(unmount)) return; act(() => { root.unmount(); container.remove() }) }
    drawnFixtures.add(unmount)
    act(() => {
      root.render(createElement(StrictMode, null, createElement(WorkbenchProvider, { workbench, children: createElement(ComparePopover, { tabId: 't1', tab: f.results.getSnapshot().t1 }) })))
    })

    // Failed unpin keeps baseline listed AND shows the backend error in status region (not silently dropped)
    f.unpinBaseline.mockResolvedValueOnce({ ok: false, error: 'Baseline could not be released.' })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Compare"]')!
    const unpinBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Unpin Baseline Keep Me"]')!
    await act(async () => { unpinBtn.click(); await Promise.resolve() })
    expect(f.compare.getSnapshot().baselines).toHaveLength(1)
    expect(dialog.querySelector('[role="status"]')?.textContent).toContain('Baseline could not be released.')

    // Memory popover PinnedBaselinesSection explains conservative independent budget accounting
    act(() => {
      root.render(createElement(PinnedBaselinesSection, {
        baselines: [{ resultId: 500, label: 'Keep Me', rows: '42 rows', logical: '4 KB', stored: '4 KB', state: 'raw', stateLabel: 'Raw', createdAt: 1797184200000, createdLabel: '12:00' }]
      }))
    })
    expect(container.querySelector('.memory-baseline-note')?.textContent).toBe('A baseline reserves its full size on its own; while its source result is still open, those rows are counted twice.')
    unmount()
    f.compare.dispose()
  })

  it('enforces main-side ownership gate for baseline RPCs and owns/disowns baseline descriptors (src/main/index.ts)', () => {
    const port1: PortMainLike = { postMessage: vi.fn(), on: vi.fn(), start: vi.fn(), close: vi.fn() }
    const backend = {} as unknown as ResultsBackend
    const host = new ResultsPortHost({ backend, createChannel: () => ({ port1, port2: {} }) })
    host.backendState({ status: 'ready', generation: 3, pid: 1234, runtime: '11.0', platform: 'win32' })
    host.own([{ generation: 3, resultId: 10, columns: [col('Id')] }])

    // Unowned resultId or wrong generation fails the main ownership gate for all three baseline RPCs
    for (const method of ['results.pinBaseline', 'results.unpinBaseline', 'results.renameBaseline'] as const) {
      const unowned = baselineRequestFor(method, { generation: 3, resultId: 999 })!
      expect(checkBaselineOwnership(host, unowned)).toBe(false)
      const wrongGen = baselineRequestFor(method, { generation: 2, resultId: 10 })!
      expect(checkBaselineOwnership(host, wrongGen)).toBe(false)
      const owned = baselineRequestFor(method, { generation: 3, resultId: 10 })!
      expect(checkBaselineOwnership(host, owned)).toBe(true)
    }
    expect(baselineRequestFor('results.diff', { generation: 3, resultId: 10 })).toBeUndefined()

    // Settling results.pinBaseline stamps generation and registers the new baseline descriptor as owned
    const pinReq = baselineRequestFor('results.pinBaseline', { generation: 3, resultId: 10 })!
    expect(host.owns(3, 55)).toBe(false)
    const settledPin = settleBaselineOwnership(host, pinReq, {
      descriptor: { ...descriptor(55, { generation: 0 }), columns: [col('Id')] },
      label: 'Base 55', createdAt: 1797184800000, sourceResultId: 10, baselineUsedBytes: 4096, baselineLimitBytes: 65536
    }) as { descriptor: { generation: number; resultId: number } }
    expect(settledPin.descriptor.generation).toBe(3)
    expect(host.owns(3, 55)).toBe(true)

    // Settling results.unpinBaseline disowns the released baseline id
    const unpinReq = baselineRequestFor('results.unpinBaseline', { generation: 3, resultId: 55 })!
    settleBaselineOwnership(host, unpinReq, { unpinned: true, usedBytes: 0, baselineUsedBytes: 0, baselineLimitBytes: 65536 })
    expect(host.owns(3, 55)).toBe(false)

    // Verify src/main/index.ts invokes the ownership gate BEFORE backend.request and settles ownership AFTER
    const mainSource = readFileSync(join(__dirname, '..', 'src', 'main', 'index.ts'), 'utf8')
    const gateAt = mainSource.indexOf("if (baselineReq && !checkBaselineOwnership(results, baselineReq)) return failure(new BackendError('RESULT_UNAVAILABLE'")
    const requestAt = mainSource.indexOf('result = await backend.request(method as RpcMethod')
    const settleAt = mainSource.indexOf('if (baselineReq) result = settleBaselineOwnership(results, baselineReq, result)')
    expect(gateAt).toBeGreaterThan(0)
    expect(requestAt).toBeGreaterThan(gateAt)
    expect(settleAt).toBeGreaterThan(requestAt)
  })

  it('preserves rolledBackPreview banner on comparisons against a rolled-back baseline or a rolled-back other-tab result (addSet and replaceComparison)', async () => {
    const f = makeFixture()
    const [kClean] = f.loadTab('t1', 'q1', [descriptor(1, { columns: [col('Id'), col('Name', 'nvarchar')], name: 'LiveTab' })])
    const [kRolledOther] = f.loadTab('t2', 'q2', [descriptor(2, { columns: [col('Id'), col('Name', 'nvarchar')], name: 'RolledTab', rolledBackPreview: true })])

    // 1. Cross-tab comparison against a rolled-back other-tab result inherits rolledBackPreview on addSet AND replaceComparison
    const otherTargets = f.compare.otherTabTargetsOf('t1', kClean)
    expect(otherTargets).toHaveLength(1)
    f.compare.open('t1', kClean)
    f.compare.pick('t1', otherTargets[0].id)
    await f.compare.run('t1')
    const crossCompKey = f.results.getSnapshot().t1.comparisons[0].key
    expect(f.results.getSnapshot().t1.sets.find(entry => entry.key === crossCompKey)?.descriptor.rolledBackPreview).toBe(true)

    // Replace in place (swap sides & toggle Exact) MUST keep rolledBackPreview = true
    await f.compare.replace('t1', crossCompKey, { swap: true, exact: true })
    expect(f.results.getSnapshot().t1.sets.find(entry => entry.key === crossCompKey)?.descriptor.rolledBackPreview).toBe(true)

    // 2. Baseline comparison against a rolled-back pinned baseline inherits rolledBackPreview on addSet AND replaceComparison
    f.pinBaseline.mockResolvedValueOnce({
      ok: true,
      value: {
        descriptor: descriptor(555, {
          generation: 1,
          index: 0,
          name: 'Rolled Baseline',
          columns: [col('Id'), col('Name', 'nvarchar')],
          rowsRead: 10,
          rowsStored: 10,
          rowsAvailable: 10,
          bytesStored: 1024,
          rolledBackPreview: true
        }),
        label: 'Rolled Baseline',
        createdAt: 1797184800000,
        sourceResultId: 2,
        baselineUsedBytes: 1024,
        baselineLimitBytes: 64 * 1024 * 1024
      }
    })
    const pinned = await f.compare.pinBaseline('t2', kRolledOther, 'Rolled Baseline')
    expect('baseline' in pinned).toBe(true)
    if (!('baseline' in pinned)) return
    expect(pinned.baseline.descriptor.rolledBackPreview).toBe(true)

    const baseTarget = f.compare.baselineTargetsOf('t1', kClean).find(t => t.baseline.resultId === pinned.baseline.resultId)!
    f.compare.open('t1', kClean)
    f.compare.pick('t1', baseTarget.id)
    await f.compare.run('t1')
    const baseCompKey = f.results.getSnapshot().t1.comparisons[1].key
    expect(f.results.getSnapshot().t1.sets.find(entry => entry.key === baseCompKey)?.descriptor.rolledBackPreview).toBe(true)

    // Replace in place (swap sides) MUST keep rolledBackPreview = true
    await f.compare.replace('t1', baseCompKey, { swap: true })
    expect(f.results.getSnapshot().t1.sets.find(entry => entry.key === baseCompKey)?.descriptor.rolledBackPreview).toBe(true)

    // 3. Control: comparing two non-rolled-back results across tabs leaves rolledBackPreview unset
    f.loadTab('t3', 'q3', [descriptor(3, { columns: [col('Id'), col('Name', 'nvarchar')], name: 'CleanOther', residence: 'memory', rowsAvailable: 2, rowsStored: 2 })])
    const cleanOtherTarget = f.compare.otherTabTargetsOf('t1', kClean).find(t => t.tabId === 't3')!
    f.compare.open('t1', kClean)
    f.compare.pick('t1', cleanOtherTarget.id)
    await f.compare.run('t1')
    const cleanCompKey = f.results.getSnapshot().t1.comparisons[2].key
    expect(f.results.getSnapshot().t1.sets.find(entry => entry.key === cleanCompKey)?.descriptor.rolledBackPreview).toBeFalsy()

    f.compare.dispose()
  })

  it('forgets the unpinned baseline in ResultClient so trackedResults returns to its earlier value', async () => {
    const posted: WorkerRequest[] = []
    const worker: WorkerLike = {
      postMessage: message => { posted.push(message) },
      addEventListener: (_type: 'message' | 'error' | 'messageerror', _listener: (event: { data: WorkerResponse }) => void) => {},
      terminate: () => {}
    }
    const winListeners = new Set<(event: PortMessageEvent) => void>()
    const win: WindowLike = {
      addEventListener: (_type, listener) => { winListeners.add(listener) },
      removeEventListener: (_type, listener) => { winListeners.delete(listener) }
    }
    const realClient = new ResultClient({
      api: { openResultsPort: async () => ({ ok: true, value: undefined }) },
      createWorker: () => worker,
      window: win,
      schedule: callback => callback()
    })
    const events = new EventBus()
    const timers = manualTimers()
    const pinBaseline = vi.fn<VariaApi['pinBaseline']>(async (args) => ({
      ok: true,
      value: {
        descriptor: descriptor(701, { generation: args.generation ?? 1, index: 0, name: args.label ?? 'Tracked Base', columns: [col('Id'), col('Name', 'nvarchar')] }),
        label: args.label ?? 'Tracked Base',
        createdAt: 1797184800000,
        sourceResultId: args.resultId,
        baselineUsedBytes: 1024,
        baselineLimitBytes: 64 * 1024 * 1024
      }
    }))
    const unpinBaseline = vi.fn<VariaApi['unpinBaseline']>(async () => ({
      ok: true,
      value: { unpinned: true, usedBytes: 0, baselineUsedBytes: 0, baselineLimitBytes: 64 * 1024 * 1024 }
    }))
    const api = {
      copyResults: vi.fn<VariaApi['copyResults']>(),
      saveResults: vi.fn<VariaApi['saveResults']>(),
      cancelResultsJob: vi.fn<VariaApi['cancelResultsJob']>(),
      onResultsJob: vi.fn<VariaApi['onResultsJob']>(() => () => {}),
      pinBaseline,
      unpinBaseline,
      renameBaseline: vi.fn<VariaApi['renameBaseline']>()
    }
    const results = new ResultsService({ client: realClient, api, events, frame: callback => callback(), timers: timers.timers, newId: () => crypto.randomUUID() })
    const compare = new CompareService(results, { jobs: new DerivedJobs({ timers: timers.timers }), api, client: realClient })

    const srcDesc = descriptor(1, { columns: [col('Id'), col('Name', 'nvarchar')], name: 'Source' })
    results.begin('t1', 'q1')
    void results.finish('t1', 'q1', { summary: summaryOf([srcDesc]) })
    const key = results.getSnapshot().t1.sets[0].key
    const beforeTracked = realClient.trackedResults
    expect(beforeTracked).toBe(1)

    const pinned = await compare.pinBaseline('t1', key, 'Tracked Base')
    expect('baseline' in pinned).toBe(true)
    if (!('baseline' in pinned)) return
    expect(realClient.trackedResults).toBe(beforeTracked + 1)

    expect(await compare.unpinBaseline(pinned.baseline.resultId)).toBe(true)
    expect(realClient.trackedResults).toBe(beforeTracked)
    expect(posted.some(msg => msg.type === 'forget' && msg.generation === 1 && msg.resultIds.includes(701))).toBe(true)
    expect(posted.some(msg => msg.type === 'close')).toBe(false)

    // Unpinning a non-baseline / unknown ID returning { unpinned: false } must NOT call forget or untrack live results.
    const forgetCountBefore = posted.filter(msg => msg.type === 'forget').length
    unpinBaseline.mockResolvedValueOnce({ ok: true, value: { unpinned: false, usedBytes: 0, baselineUsedBytes: 0, baselineLimitBytes: 64 * 1024 * 1024 } })
    expect(await compare.unpinBaseline(1, 1)).toBe(false)
    expect(realClient.trackedResults).toBe(beforeTracked)
    expect(posted.filter(msg => msg.type === 'forget')).toHaveLength(forgetCountBefore)

    compare.dispose()
    realClient.dispose()
  })
})
