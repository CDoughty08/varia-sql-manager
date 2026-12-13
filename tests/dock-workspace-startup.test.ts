// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type RefObject } from 'react'
import { createRoot } from 'react-dom/client'
import { createDockview, DockviewApi, type IContentRenderer } from 'dockview-react'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import DockWorkspace, { type WorkspaceHandle } from '../src/renderer/src/DockWorkspace'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { defaultWorkspaceLayout, paneTitles, parseWorkspaceLayout, type WorkspaceLayout } from '../src/shared/layouts'
import { QueryPlansService } from '../src/renderer/src/plans/QueryPlansService'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function savedTwoPaneLayout(): WorkspaceLayout {
  return parseWorkspaceLayout({
    grid: {
      width: 1200,
      height: 700,
      orientation: 'VERTICAL',
      root: {
        type: 'branch',
        size: 1200,
        data: [
          { type: 'leaf', size: 460, data: { id: 'g-editor', views: ['editor'], activeView: 'editor' } },
          { type: 'leaf', size: 240, data: { id: 'g-results', views: ['results'], activeView: 'results' } }
        ]
      }
    },
    panels: {
      editor: { id: 'editor', title: paneTitles.editor, contentComponent: 'workbench', tabComponent: 'props.defaultTabComponent', renderer: 'always', minimumWidth: 320, minimumHeight: 180 },
      results: { id: 'results', title: paneTitles.results, contentComponent: 'workbench', tabComponent: 'props.defaultTabComponent', renderer: 'always', minimumWidth: 200, minimumHeight: 100 }
    },
    activeGroup: 'g-editor'
  })
}

function mountWorkspace(currentLayout: WorkspaceLayout | null, saveLayouts = vi.fn(async () => ({ ok: true as const, value: undefined }))) {
  const f = Object.assign(workbenchFixture(), {
    attachWindow: () => ({ dispose: vi.fn() }),
    theme: new SnapshotStore({ active: { id: 'varia-dark', type: 'dark' as const } })
  })
  cleanups.push(f.dispose)
  const loadLayouts = vi.fn(async () => ({ ok: true as const, value: { state: { version: 3 as const, current: currentLayout, saved: [] } } }))
  ;(window as unknown as { varia: unknown }).varia = { ...f.api, loadLayouts, saveLayouts }

  const handleRef: RefObject<WorkspaceHandle | null> = { current: null }
  const host = document.body.appendChild(document.createElement('div'))
  host.style.width = '1200px'
  host.style.height = '700px'
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })

  const setHidden = (hidden: boolean) => act(() => {
    root.render(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(DockWorkspace, {
        ref: handleRef,
        hidden,
        explorer: createElement('div', null, 'Explorer'),
        editor: createElement('div', null, 'Editor'),
        results: createElement('div', null, 'Results'),
        messages: createElement('div', null, 'Messages'),
        plan: createElement('div', null, 'Plan'),
        statistics: createElement('div', null, 'Stats')
      })
    }))
  })
  setHidden(false)
  return { f, host, handleRef, saveLayouts, setHidden }
}

async function flushMicrotasks() {
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
}

describe('DockWorkspace M28: zero startup 5-panel churn', () => {
  it('preserves dock selection behind SSIS and reports changes while the workspace stays hidden', async () => {
    const { f, handleRef, setHidden } = mountWorkspace(null)
    await flushMicrotasks()
    const stop = f.panes.selectLivePlan('a', 'run')
    const sampling = () => f.panes.livePlanVisible('a', 'run')
    act(() => { handleRef.current!.reveal('plan') })
    await flushMicrotasks()
    expect(sampling()).toBe(true)
    setHidden(true)
    expect(f.panes.getSnapshot()).toMatchObject({ editor: false, plan: false })
    expect(f.panes.editorSelected()).toBe(true)
    expect(sampling()).toBe(true)
    act(() => { handleRef.current!.reveal('messages') })
    await flushMicrotasks()
    expect(sampling()).toBe(false)
    act(() => { handleRef.current!.reveal('plan') })
    await flushMicrotasks()
    expect(sampling()).toBe(true)
    act(() => f.panes.select('messages'))
    expect(sampling()).toBe(false)
    act(() => f.panes.select('plan'))
    expect(sampling()).toBe(true)
    stop()
  })

  it('follows the plan popout behind SSIS through minimize, restore and docking back', async () => {
    const page = document.implementation.createHTMLDocument('Plan')
    let visibility: DocumentVisibilityState = 'visible'
    const child = Object.assign(new EventTarget(), {
      document: page, closed: false, screenX: 100, screenY: 100, innerWidth: 600, innerHeight: 400,
      focus: vi.fn(), close() { this.closed = true }
    })
    Object.defineProperties(page, { defaultView: { value: child, configurable: true }, visibilityState: { get: () => visibility, configurable: true } })
    vi.spyOn(window, 'open').mockReturnValue(child as unknown as Window)
    const { f, handleRef, setHidden } = mountWorkspace(null)
    await flushMicrotasks()
    const plans = new QueryPlansService(f.liveViews, f.documents, f.queries, f.panes, f.results)
    cleanups.push(() => plans.dispose())
    let run!: ReturnType<typeof f.startQuery>
    await act(async () => {
      f.api.push(readyBackend())
      f.connect(connectionInfo('one'))
      const tab = f.documents.create('Plan.sql', 'SELECT 1', 'master', 'one')
      f.documents.update(tab.id, { includeLivePlan: true })
      run = f.startQuery()
    })
    const id = f.documents.active!.id, queryId = plans.getSnapshot()[id].queryId
    cleanups.push(f.panes.selectLivePlan(id, queryId))
    const { owner } = f.liveViews.last
    const changed = vi.fn(() => owner.visible())
    cleanups.push(owner.subscribe(changed))
    act(() => { handleRef.current!.reveal('plan') })
    act(() => { handleRef.current!.moveToWindow('plan') })
    act(() => { f.workspace.switchTo('ssis') })
    setHidden(true)
    await flushMicrotasks()
    expect(f.panes.getSnapshot().editor).toBe(false)
    expect(f.workspace.sqlHidden.hidden()).toBe(true)
    expect(owner.popout?.()).toBe(true)
    expect(owner.visible()).toBe(true)

    const setVisibility = (state: DocumentVisibilityState) => {
      visibility = state
      changed.mockClear()
      act(() => { page.dispatchEvent(new Event('visibilitychange')) })
    }
    setVisibility('hidden')
    expect(f.panes.livePlanVisible(id, queryId)).toBe(false)
    expect(changed).toHaveLastReturnedWith(false)
    setVisibility('visible')
    expect(f.panes.livePlanVisible(id, queryId)).toBe(true)
    expect(changed).toHaveLastReturnedWith(true)

    act(() => { handleRef.current!.moveToMainWindow('plan') })
    await flushMicrotasks()
    expect(owner.popout?.()).toBe(false)
    expect(owner.visible()).toBe(true)
    setVisibility('hidden')
    expect(changed).not.toHaveBeenCalled()
    await act(async () => { await run.finish() })
  })

  it('matches the exact Dockview arrangement produced by the 5 default panels and handles zero/small viewports', () => {
    const el = document.body.appendChild(document.createElement('div'))
    const api = createDockview(el, {
      createComponent: (): IContentRenderer => ({ element: document.createElement('div'), init: () => {} })
    })
    cleanups.push(() => { api.dispose(); el.remove() })
    api.layout(1200, 700)
    api.addPanel({ id: 'editor', title: paneTitles.editor, component: 'workbench', renderer: 'always', minimumWidth: 320, minimumHeight: 180 })
    api.addPanel({ id: 'explorer', title: paneTitles.explorer, component: 'workbench', renderer: 'always', minimumWidth: 200, minimumHeight: 100, initialWidth: 278, position: { referencePanel: 'editor', direction: 'left' } })
    api.addPanel({ id: 'results', title: paneTitles.results, component: 'workbench', renderer: 'always', minimumWidth: 200, minimumHeight: 100, initialHeight: Math.max(180, Math.round(api.height * 0.34)), position: { referencePanel: 'editor', direction: 'below' } })
    for (const id of ['messages', 'plan'] as const) api.addPanel({ id, title: paneTitles[id], component: 'workbench', renderer: 'always', minimumWidth: 200, minimumHeight: 100, inactive: true, position: { referencePanel: 'results', direction: 'within' } })
    api.getPanel('results')!.api.setActive()
    api.getPanel('editor')!.api.setActive()
    const legacyJson = parseWorkspaceLayout(api.toJSON())

    expect(defaultWorkspaceLayout(1200, 700)).toEqual(legacyJson)

    // Unmeasured (0x0) and narrow viewports produce valid positive-sized layouts.
    for (const [w, h] of [[0, 0], [500, 320], [1920, 1080]] as const) {
      const built = defaultWorkspaceLayout(w, h)
      expect(Object.keys(built.panels).sort()).toEqual(['editor', 'explorer', 'messages', 'plan', 'results'])
      expect(built.activeGroup).toBe('1')
    }
  })

  it('applies a saved layout directly on startup with 0 addPanel calls and never mounts closed default panels', async () => {
    const addPanelSpy = vi.spyOn(DockviewApi.prototype, 'addPanel')
    const fromJsonSpy = vi.spyOn(DockviewApi.prototype, 'fromJSON')
    const { host, handleRef } = mountWorkspace(savedTwoPaneLayout())
    await flushMicrotasks()

    expect(addPanelSpy).toHaveBeenCalledTimes(0)
    expect(fromJsonSpy).toHaveBeenCalledTimes(1)
    expect(handleRef.current?.location('editor')).toBe('grid')
    expect(handleRef.current?.location('results')).toBe('grid')
    expect(handleRef.current?.location('explorer')).toBe('closed')
    expect(handleRef.current?.location('messages')).toBe('closed')
    expect(handleRef.current?.location('plan')).toBe('closed')
    // Closed panels remain parked inside the hidden parking container and never mount into a dock slot or dock tab.
    const parking = host.querySelector('div[hidden]')
    expect(parking).not.toBeNull()
    expect(parking!.contains(host.querySelector('[data-pane="explorer"]'))).toBe(true)
    expect(parking!.contains(host.querySelector('[data-pane="messages"]'))).toBe(true)
    expect(parking!.contains(host.querySelector('[data-pane="plan"]'))).toBe(true)
    expect(host.querySelector('[data-pane-tab="explorer"]')).toBeNull()
    expect(host.querySelector('[data-pane-tab="editor"]')).not.toBeNull()
    expect(host.querySelector('[data-pane-tab="results"]')).not.toBeNull()
  })

  it('mounts the 5-panel default arrangement on a fresh profile and supports both reset() and Layout Manager reset', async () => {
    const addPanelSpy = vi.spyOn(DockviewApi.prototype, 'addPanel')
    const fromJsonSpy = vi.spyOn(DockviewApi.prototype, 'fromJSON')
    const fresh = mountWorkspace(null)
    await flushMicrotasks()

    expect(addPanelSpy).toHaveBeenCalledTimes(0)
    expect(fromJsonSpy).toHaveBeenCalledTimes(1)
    for (const id of ['explorer', 'editor', 'results', 'messages', 'plan'] as const) {
      expect(fresh.handleRef.current?.location(id)).toBe('grid')
      expect(fresh.host.querySelector(`[data-pane-tab="${id}"]`)).not.toBeNull()
    }
    expect(fresh.handleRef.current?.location('statistics')).toBe('closed')

    // Starting from a saved 2-panel layout, reset() restores all 5 default panels cleanly.
    const saved = mountWorkspace(savedTwoPaneLayout())
    await flushMicrotasks()
    expect(saved.handleRef.current?.location('explorer')).toBe('closed')
    act(() => { saved.handleRef.current?.reset() })
    for (const id of ['explorer', 'editor', 'results', 'messages', 'plan'] as const) {
      expect(saved.handleRef.current?.location(id)).toBe('grid')
    }

    // Closing explorer again and using Layout Manager's "Reset default layout" button also restores all 5 panels.
    // Workspace Layouts modal is portaled into document.body (H24) so guardModals inerts .app behind it.
    act(() => { saved.handleRef.current?.close('explorer') })
    expect(saved.handleRef.current?.location('explorer')).toBe('closed')
    act(() => { saved.handleRef.current?.manage('load') })
    expect(document.body.querySelector('.layout-dialog')?.closest('.modal-backdrop')?.parentElement).toBe(document.body)
    const resetButton = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent === 'Reset default layout')
    expect(resetButton).toBeDefined()
    await act(async () => { resetButton!.click(); await Promise.resolve() })
    expect(saved.handleRef.current?.location('explorer')).toBe('grid')
    expect(document.body.querySelector('.layout-notice')?.textContent).toContain('Default layout restored.')
  })

  it('falls back to the default 5-panel layout with a layout error notification when the saved layout cannot be applied', async () => {
    const corrupt = { grid: { width: 1200, height: 700, orientation: 'HORIZONTAL', root: { type: 'branch', data: [] } }, panels: { editor: { id: 'editor' } } } as unknown as WorkspaceLayout
    const { f, handleRef } = mountWorkspace(corrupt)
    await flushMicrotasks()

    const layoutToast = f.notifications.getSnapshot().visible.find(toast => toast.key === 'global:layout')
    expect(layoutToast?.severity).toBe('error')
    expect(layoutToast?.message).toContain('Could not restore the saved workspace layout')
    for (const id of ['explorer', 'editor', 'results', 'messages', 'plan'] as const) {
      expect(handleRef.current?.location(id)).toBe('grid')
    }
  })

  it('preserves a loaded v3 workspace-layouts.json without writes across hidden workspace switches', async () => {
    const saved = savedTwoPaneLayout()
    const saveLayouts = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const f = Object.assign(workbenchFixture(), {
      theme: new SnapshotStore({ active: { id: 'varia-dark', type: 'dark' as const } })
    })
    cleanups.push(f.dispose)
    const loadLayouts = vi.fn(async () => ({ ok: true as const, value: { state: { version: 3 as const, current: saved, saved: [] } } }))
    ;(window as unknown as { varia: unknown }).varia = { ...f.api, loadLayouts, saveLayouts }

    const handleRef: RefObject<WorkspaceHandle | null> = { current: null }
    const host = document.body.appendChild(document.createElement('div'))
    host.style.width = '1200px'
    host.style.height = '700px'
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    const renderWith = (hidden: boolean) => act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f as unknown as Workbench,
        children: createElement(DockWorkspace, {
          ref: handleRef,
          hidden,
          explorer: createElement('div', null, 'Explorer'),
          editor: createElement('div', null, 'Editor'),
          results: createElement('div', null, 'Results'),
          messages: createElement('div', null, 'Messages'),
          plan: createElement('div', null, 'Plan'),
          statistics: createElement('div', null, 'Stats')
        })
      }))
    })
    renderWith(false)
    await flushMicrotasks()
    saveLayouts.mockClear()

    renderWith(true)
    await handleRef.current?.flush()
    renderWith(false)
    await flushMicrotasks()

    expect(saveLayouts).not.toHaveBeenCalled()
    expect(handleRef.current?.location('editor')).toBe('grid')
    expect(handleRef.current?.location('results')).toBe('grid')
    expect(handleRef.current?.location('explorer')).toBe('closed')
  })
})
