// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type RefObject } from 'react'
import { createRoot } from 'react-dom/client'
import { createDockview, DockviewApi, type IContentRenderer } from 'dockview-react'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import DockWorkspace, { type WorkspaceHandle } from '../src/renderer/src/DockWorkspace'
import { DockingGuides } from '../src/renderer/src/docking-guides'
import { paneDrag } from '../src/renderer/src/popouts/drag'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { defaultWorkspaceLayout, paneTitles, parseWorkspaceLayout, type WorkspaceLayout } from '../src/shared/layouts'
import type { LayoutLoad, LayoutState } from '../src/shared/layouts'
import type { ApiResult } from '../src/shared/contracts'
import { workbenchFixture } from './fixtures/workbench'
import { deferred } from './fixtures/documents'
import { childWindow } from './fixtures/dock-child'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function editorOnly(): WorkspaceLayout {
  const layout = defaultWorkspaceLayout(1200, 700)
  delete layout.panels.explorer
  if (Array.isArray(layout.grid.root.data)) layout.grid.root.data.shift()
  return parseWorkspaceLayout(layout)
}

function mountWorkspace(current: WorkspaceLayout | null, options: { load?: () => Promise<ApiResult<LayoutLoad>>; pending?: LayoutLoad['pending'] } = {}) {
  const f = Object.assign(workbenchFixture(), {
    attachWindow: () => ({ dispose: vi.fn() }),
    theme: new SnapshotStore({ active: { id: 'varia-dark', type: 'dark' as const } })
  })
  cleanups.push(f.dispose)
  const loadLayouts = options.load ?? (async () => ({ ok: true, value: { state: { version: 4, current, saved: [] }, pending: options.pending } }))
  const saveLayouts = vi.fn(async (_state: LayoutState) => ({ ok: true, value: undefined }))
  const acknowledgeLayoutUpgrade = vi.fn(async () => ({ ok: true, value: undefined }))
  ;(window as unknown as { varia: unknown }).varia = { ...f.api, loadLayouts, saveLayouts, acknowledgeLayoutUpgrade }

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
        ref: handleRef, hidden,
        explorer: createElement('div', null, 'Explorer'),
        editor: createElement('div', null, 'Editor')
      })
    }))
  })
  setHidden(false)
  return { f, host, handleRef, saveLayouts, setHidden, acknowledgeLayoutUpgrade }
}

async function flushMicrotasks() {
  await act(async () => { await Promise.resolve() })
}

const button = (text: string) => Array.from(document.querySelectorAll('button')).find(button => button.textContent === text)

describe('SQL workspace layout startup', () => {
  it('preserves logical editor selection for sampling behind SSIS and reports changes while occluded', async () => {
    const { f, handleRef, setHidden } = mountWorkspace(null)
    await flushMicrotasks()
    expect(f.panes.getSnapshot()).toEqual({ editor: true, explorer: true })
    setHidden(true)
    expect(f.panes.getSnapshot()).toEqual({ editor: false, explorer: false })
    expect(f.panes.editorSelected()).toBe(true)
    act(() => handleRef.current!.close('editor'))
    expect(f.panes.editorSelected()).toBe(false)
    act(() => handleRef.current!.reveal('editor'))
    expect(f.panes.editorSelected()).toBe(true)
    setHidden(false)
    expect(f.panes.getSnapshot().editor).toBe(true)
  })

  it('focuses the active document when revealing Query Editor, even with multiple nested focus targets', async () => {
    const { f, host, handleRef } = mountWorkspace(null)
    await flushMicrotasks()
    f.documents.create('A.sql', 'SELECT 1', 'master')
    const focus = vi.spyOn(f.documents, 'focusActive')
    const nested = document.createElement('button')
    nested.dataset.paneFocus = 'selected'
    host.querySelector('[data-pane="editor"]')!.append(nested)
    act(() => handleRef.current!.reveal('editor', { focus: true }))
    expect(focus).toHaveBeenCalledOnce()
    expect(document.activeElement).not.toBe(nested)
  })

  it('matches the default Dockview arrangement and handles zero and small viewports', () => {
    const el = document.body.appendChild(document.createElement('div'))
    const api = createDockview(el, {
      createComponent: (): IContentRenderer => ({ element: document.createElement('div'), init: () => {} })
    })
    cleanups.push(() => { api.dispose(); el.remove() })
    api.layout(1200, 700)
    api.addPanel({ id: 'editor', title: paneTitles.editor, component: 'workbench', renderer: 'always', minimumWidth: 320, minimumHeight: 180 })
    api.addPanel({ id: 'explorer', title: paneTitles.explorer, component: 'workbench', renderer: 'always', minimumWidth: 200, minimumHeight: 100, initialWidth: 278, position: { referencePanel: 'editor', direction: 'left' } })
    api.getPanel('editor')!.api.setActive()
    expect(defaultWorkspaceLayout(1200, 700)).toEqual(parseWorkspaceLayout(api.toJSON()))
    for (const [w, h] of [[0, 0], [500, 320], [1920, 1080]] as const) {
      const built = defaultWorkspaceLayout(w, h)
      expect(Object.keys(built.panels).sort()).toEqual(['editor', 'explorer'])
      expect(built.activeGroup).toBe('1')
    }
  })

  it('applies a saved layout directly without creating a closed default panel', async () => {
    const addPanel = vi.spyOn(DockviewApi.prototype, 'addPanel')
    const fromJSON = vi.spyOn(DockviewApi.prototype, 'fromJSON')
    const { host, handleRef } = mountWorkspace(editorOnly())
    await flushMicrotasks()
    expect(addPanel).not.toHaveBeenCalled()
    expect(fromJSON).toHaveBeenCalledOnce()
    expect(handleRef.current?.location('editor')).toBe('grid')
    expect(handleRef.current?.location('explorer')).toBe('closed')
    expect(host.querySelector('div[hidden]')?.contains(host.querySelector('[data-pane="explorer"]'))).toBe(true)
    expect(host.querySelector('[data-pane-tab="explorer"]')).toBeNull()
    expect(host.querySelector('[data-pane-tab="editor"]')).not.toBeNull()
    expect(host.querySelectorAll('[data-pane]')).toHaveLength(2)
  })

  it.each(['editor', 'explorer'] as const)('restores only the chosen %s panel from the empty dock', async id => {
    const empty = editorOnly()
    empty.grid.root.data = []
    empty.panels = {}
    delete empty.activeGroup
    const { handleRef, host } = mountWorkspace(empty)
    await flushMicrotasks()
    expect(handleRef.current?.location('editor')).toBe('closed')
    expect(handleRef.current?.location('explorer')).toBe('closed')
    expect(host.textContent).toContain('All panels are closed')
    expect(button('Open Query Editor')).toBeDefined()
    expect(button('Open Object Explorer')).toBeDefined()
    act(() => button('Open ' + paneTitles[id])!.click())
    expect(handleRef.current?.location(id)).toBe('grid')
    expect(handleRef.current?.location(id === 'editor' ? 'explorer' : 'editor')).toBe('closed')
  })

  it('mounts the two defaults on a fresh profile and supports both reset paths', async () => {
    const addPanel = vi.spyOn(DockviewApi.prototype, 'addPanel')
    const fromJSON = vi.spyOn(DockviewApi.prototype, 'fromJSON')
    const fresh = mountWorkspace(null)
    await flushMicrotasks()
    expect(addPanel).not.toHaveBeenCalled()
    expect(fromJSON).toHaveBeenCalledOnce()
    expect(fresh.f.notifications.getSnapshot().visible).toEqual([])
    for (const id of ['explorer', 'editor'] as const) {
      expect(fresh.handleRef.current?.location(id)).toBe('grid')
      expect(fresh.host.querySelector(`[data-pane-tab="${id}"]`)).not.toBeNull()
    }

    const saved = mountWorkspace(editorOnly())
    await flushMicrotasks()
    expect(saved.handleRef.current?.location('explorer')).toBe('closed')
    act(() => saved.handleRef.current?.reset())
    expect(saved.handleRef.current?.location('explorer')).toBe('grid')
    act(() => saved.handleRef.current?.close('explorer'))
    expect(saved.handleRef.current?.location('explorer')).toBe('closed')
    act(() => saved.handleRef.current?.manage('load'))
    expect(document.querySelector('.layout-dialog')?.closest('.modal-backdrop')?.parentElement).toBe(document.body)
    expect(document.querySelector('#layout-title')?.textContent).toBe('Window layouts')
    await act(async () => button('Reset window layout')!.click())
    expect(saved.handleRef.current?.location('explorer')).toBe('grid')
    expect(document.querySelector('.layout-notice')?.textContent).toContain('Default layout restored.')
  })

  it('reports a failed layout application and restores defaults', async () => {
    const corrupt = { grid: { width: 1200, height: 700, orientation: 'HORIZONTAL', root: { type: 'branch', data: [] } }, panels: { editor: { id: 'editor' } } } as unknown as WorkspaceLayout
    const { f, handleRef } = mountWorkspace(corrupt)
    await flushMicrotasks()
    expect(f.notifications.getSnapshot().visible).toContainEqual(expect.objectContaining({
      key: 'global:layout', severity: 'error', message: expect.stringContaining('Could not restore the saved window layout')
    }))
    expect(handleRef.current?.location('editor')).toBe('grid')
    expect(handleRef.current?.location('explorer')).toBe('grid')
  })

  it.each([[1000, 600, false], [0, 600, false], [1000, 0, false], [0, 0, false], [1000, 600, true]] as const)('remembers Explorer when redocked behind SSIS at %i × %i (minimize after return: %s)', async (width, height, minimize) => {
    const fromJSON = vi.spyOn(DockviewApi.prototype, 'fromJSON')
    const child = childWindow()
    vi.spyOn(window, 'open').mockReturnValue(child.view)
    const { handleRef, setHidden, saveLayouts } = mountWorkspace(defaultWorkspaceLayout(1000, 600))
    await flushMicrotasks()
    const api = fromJSON.mock.contexts[0] as DockviewApi
    const shell = handleRef.current!
    act(() => { api.layout(1000, 600); api.getPanel('explorer')!.group.api.setSize({ width: 350 }); shell.moveToWindow('explorer') })
    await shell.flush()
    const last = () => saveLayouts.mock.calls.at(-1)![0].current!
    expect(last().windows?.[0].panes).toEqual(['explorer'])
    expect(Object.keys(last().panels)).toEqual(['editor'])
    setHidden(true)
    act(() => api.layout(width, height))
    const host = [api.width, api.height]
    act(() => shell.moveToMainWindow('explorer'))
    expect(shell.location('explorer')).toBe('grid')
    expect([api.width, api.height]).toEqual(host)
    if (minimize) act(() => api.layout(0, 0))
    const before = [api.width, api.height]
    await shell.flush(true)

    expect([api.width, api.height]).toEqual(before)
    const saved = parseWorkspaceLayout(last())
    expect(saved.grid.root.data).toMatchObject([{ size: 350 }, { size: 650 }])
    expect(saved.windows).toBeUndefined()
    expect(Object.keys(saved.panels).sort()).toEqual(['editor', 'explorer'])
    expect(saved.grid.width).toBeGreaterThan(0)
    expect(saved.grid.height).toBeGreaterThan(0)
    const restarted = mountWorkspace(saved)
    await flushMicrotasks()
    expect(restarted.handleRef.current!.location('explorer')).toBe('grid')
    expect(restarted.handleRef.current!.location('editor')).toBe('grid')
    expect(window.open).toHaveBeenCalledTimes(1)
  })

  it.each(['right', 'tab', 'drop'] as const)('remembers the final %s placement when minimized before saving', async placement => {
    const fromJSON = vi.spyOn(DockviewApi.prototype, 'fromJSON')
    vi.spyOn(window, 'open').mockReturnValue(childWindow().view)
    const { handleRef, setHidden, saveLayouts } = mountWorkspace({
      ...editorOnly(), windows: [{ id: crypto.randomUUID(), panes: ['explorer'], active: 'explorer', bounds: { x: 100, y: 100, width: 600, height: 400 } }]
    })
    await flushMicrotasks()
    const shell = handleRef.current!, api = fromJSON.mock.contexts[0] as DockviewApi
    if (placement === 'drop') {
      vi.spyOn(DockingGuides.prototype, 'dragDrop').mockReturnValue({ group: api.getPanel('editor')!.group, position: 'right' })
      const transfer = new DataTransfer()
      paneDrag.start('explorer', transfer)
      try {
        act(() => { document.querySelector('.dock-shell')!.dispatchEvent(Object.assign(new Event('drop'), { dataTransfer: transfer })) })
      } finally { paneDrag.end() }
    } else setHidden(true)
    act(() => api.layout(0, 0))
    await flushMicrotasks()
    if (placement !== 'drop') act(() => placement === 'tab' ? shell.tabWith('explorer', 'editor') : shell.dockAt('explorer', 'right'))
    await shell.flush()
    await flushMicrotasks()
    // A visible but minimized dock can send a new geometry event after its first save. A second
    // save must settle without another temporary resize, or the autosave itself triggers a loop.
    const resize = vi.spyOn(api, 'layout')
    const writes = saveLayouts.mock.calls.length
    await shell.flush()
    expect(resize).not.toHaveBeenCalled()
    expect(saveLayouts).toHaveBeenCalledTimes(writes)
    const saved = saveLayouts.mock.calls.at(-1)![0].current!
    expect(saved.windows).toBeUndefined()
    const leaf = (...views: string[]) => ({ type: 'leaf', data: { views } })
    expect(saved.grid.root.data).toMatchObject(placement === 'tab' ? [leaf('editor', 'explorer')] : [leaf('editor'), leaf('explorer')])
  })

  it.each(['reset', 'cancel close', 'cancel after pagehide'] as const)('saves a returned panel after %s even if SQL stays hidden until exit', async route => {
    const child = childWindow()
    vi.spyOn(window, 'open').mockReturnValue(child.view)
    const { handleRef, setHidden, saveLayouts } = mountWorkspace({
      ...editorOnly(), windows: [{ id: crypto.randomUUID(), panes: ['explorer'], active: 'explorer', bounds: { x: 100, y: 100, width: 600, height: 400 } }]
    })
    await flushMicrotasks()
    const shell = handleRef.current!
    if (route === 'reset') {
      act(() => shell.reset())
      setHidden(true)
    } else {
      setHidden(true)
      await shell.flush(true)
      const writes = saveLayouts.mock.calls.length
      act(() => {
        if (route === 'cancel close') shell.moveToMainWindow('explorer')
        else child.fire('pagehide')
      })
      expect(saveLayouts).toHaveBeenCalledTimes(writes)
      act(() => shell.closeCancelled())
    }
    expect(shell.location('explorer')).toBe('grid')
    await shell.flush(true)
    const saved = saveLayouts.mock.calls.at(-1)![0].current!
    expect(saved.windows).toBeUndefined()
    expect(saved.panels.explorer?.id).toBe('explorer')
  })

  it('writes a return to the same group even while its earlier popout save is pending', async () => {
    vi.spyOn(window, 'open').mockReturnValue(childWindow().view)
    const fromJSON = vi.spyOn(DockviewApi.prototype, 'fromJSON')
    const layout = defaultWorkspaceLayout(1000, 600)
    layout.panels.explorer!.tabComponent = 'props.defaultTabComponent'
    const { handleRef, setHidden, saveLayouts } = mountWorkspace(layout)
    await flushMicrotasks()
    const shell = handleRef.current!
    const api = fromJSON.mock.contexts[0] as DockviewApi
    act(() => { api.layout(1000, 600); shell.tabWith('explorer', 'editor') })
    await shell.flush()
    const original = saveLayouts.mock.calls.at(-1)![0].current!
    const pending = deferred<{ ok: boolean; value: undefined }>()
    saveLayouts.mockImplementationOnce(() => pending.promise)
    act(() => shell.moveToWindow('explorer'))
    const detached = shell.flush()
    setHidden(true)
    act(() => shell.moveToMainWindow('explorer'))
    const quit = shell.flush(true)
    pending.resolve({ ok: true, value: undefined })
    await Promise.all([detached, quit])
    expect(saveLayouts.mock.calls.at(-1)![0].current).toEqual(original)
  })

  it('keeps a hidden popout close distinct from returning its panel to the grid', async () => {
    const child = childWindow()
    vi.spyOn(window, 'open').mockReturnValue(child.view)
    const layout = editorOnly()
    const { handleRef, setHidden, saveLayouts } = mountWorkspace({
      ...layout, windows: [{ id: crypto.randomUUID(), panes: ['explorer'], active: 'explorer', bounds: { x: 100, y: 100, width: 600, height: 400 } }]
    })
    await flushMicrotasks()
    const shell = handleRef.current!
    setHidden(true)
    act(() => shell.close('explorer'))
    await shell.flush(true)
    expect(saveLayouts.mock.calls.at(-1)![0].current).toEqual(layout)
    expect(shell.location('explorer')).toBe('closed')
  })

  it('preserves the loaded layout across hidden workspace switches without writing it', async () => {
    const { saveLayouts, setHidden, handleRef } = mountWorkspace(editorOnly())
    await flushMicrotasks()
    setHidden(true)
    await handleRef.current?.flush()
    setHidden(false)
    await flushMicrotasks()
    expect(saveLayouts).not.toHaveBeenCalled()
    expect(handleRef.current?.location('editor')).toBe('grid')
    expect(handleRef.current?.location('explorer')).toBe('closed')
  })

  it.each(['failed', 'readOnly'] as const)('holds the layout manager until loaded and blocks writes after a %s load', async mode => {
    const pending = deferred<ApiResult<LayoutLoad>>()
    const { f, handleRef, saveLayouts } = mountWorkspace(null, { load: () => pending.promise })
    act(() => handleRef.current?.manage('save'))
    await handleRef.current?.flush()
    expect(document.querySelector('.layout-dialog')).toBeNull()
    expect(saveLayouts).not.toHaveBeenCalled()

    await act(async () => {
      pending.resolve(mode === 'failed' ? { ok: false, error: 'Load failed.' } : {
        ok: true, value: { readOnly: true, state: { version: 4, current: editorOnly(), saved: [{ id: crypto.randomUUID(), name: 'Keep', layout: editorOnly() }] }, warning: 'Read only.' }
      })
    })
    expect(handleRef.current?.location('explorer')).toBe(mode === 'failed' ? 'grid' : 'closed')
    expect(f.notifications.getSnapshot().visible[0]?.message).toContain(mode === 'failed' ? 'Load failed.' : 'Read only.')
    expect(document.querySelector('.layout-dialog')?.textContent).toContain('Window layouts cannot be saved this session.')
    expect(button('Save layout')?.disabled).toBe(true)
    expect(button('Delete')?.disabled).toBe(true)
    expect(button('Load layout')?.disabled).toBe(mode === 'failed')
    act(() => handleRef.current?.close('editor'))
    await handleRef.current?.flush(true)
    expect(saveLayouts).not.toHaveBeenCalled()
  })

  it('seeds independently, then acknowledges a visible report only after it reaches the screen', async () => {
    const id = crypto.randomUUID()
    const names = Array.from({ length: 20 }, (_, i) => String(i).padStart(64, '界'))
    const pending = { id, seed: 0.42, report: { dropped: names, outputMoved: true } }
    const { f, acknowledgeLayoutUpgrade, handleRef } = mountWorkspace(null, { pending })
    const seed = vi.spyOn(f.output.splitDefaults, 'seedBelow').mockReturnValue(true)
    const queue = [1, 2, 3].map(n => f.notifications.notify({ severity: 'info', message: String(n), autoHide: false }))
    await flushMicrotasks()
    expect(seed).toHaveBeenCalledWith(0.42)
    expect(acknowledgeLayoutUpgrade.mock.calls).toEqual([[{ id, part: 'seed' }]])
    expect(f.notifications.getSnapshot().queued).toBe(1)
    await handleRef.current?.flush()
    f.notifications.dismiss(queue[0])
    const toast = f.notifications.getSnapshot().visible.find(item => item.key === 'global:layout-upgrade')!
    expect(toast.message).toContain('workspace-layouts.json')
    expect(toast.message).toContain('20 saved layouts')
    expect(toast.message).not.toContain(names[0])
    expect(acknowledgeLayoutUpgrade).toHaveBeenCalledOnce()

    const card = document.body.appendChild(document.createElement('div'))
    let observer!: IntersectionObserverCallback
    const saved = window.IntersectionObserver
    Object.defineProperty(window, 'IntersectionObserver', { configurable: true, value: class {
      constructor(callback: IntersectionObserverCallback) { observer = callback }
      observe() {}
      disconnect() {}
    } })
    cleanups.push(() => Object.defineProperty(window, 'IntersectionObserver', { configurable: true, value: saved }))
    const entered = (isIntersecting: boolean) => observer([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver)
    const stop = toast.onMount!(card)
    entered(false)
    expect(acknowledgeLayoutUpgrade).toHaveBeenCalledOnce()
    entered(true)
    entered(true)
    stop?.()
    expect(acknowledgeLayoutUpgrade.mock.calls).toEqual([[{ id, part: 'seed' }], [{ id, part: 'report' }]])
    const details = toast.actions!.find(action => action.label === 'Details')!
    act(() => f.notifications.run(toast.id, details))
    expect(Array.from(document.querySelectorAll('[role="dialog"] li'), item => item.textContent)).toEqual(names)
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Window › Toggle Output Position')
    expect(button('Results guide')).toBeDefined()
    act(() => button('Close')!.click())
    expect(acknowledgeLayoutUpgrade).toHaveBeenCalledTimes(2)
  })

  it('does not acknowledge failed storage or a report evicted while queued', async () => {
    const pending = { id: crypto.randomUUID(), seed: 0.45, report: { dropped: ['Test'], outputMoved: false } }
    const { f, acknowledgeLayoutUpgrade } = mountWorkspace(null, { pending })
    const seed = vi.spyOn(f.output.splitDefaults, 'seedBelow').mockReturnValue(false)
    for (let n = 0; n < 3; n++) f.notifications.notify({ severity: 'info', message: String(n) })
    await flushMicrotasks()
    expect(seed).toHaveBeenCalledOnce()
    for (let n = 3; n < 27; n++) f.notifications.notify({ severity: 'info', message: String(n) })
    f.notifications.clear()
    expect(acknowledgeLayoutUpgrade).not.toHaveBeenCalled()
  })
})
