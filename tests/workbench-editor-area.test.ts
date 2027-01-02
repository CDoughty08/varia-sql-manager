// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { editorPopoutLimits } from '../src/shared/popouts'
import type { WorkspaceId } from '../src/shared/workspace'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { windows } from '../src/renderer/src/core/windows'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { EditorAreaController } from '../src/renderer/src/editor-groups/EditorAreaController'
import { openEditorPopoutWindow, popoutBounds, popoutBoundsAt } from '../src/renderer/src/editor-groups/popout-window-host'
import type { TabDocumentAdapter, TabDocumentItem, TabDocumentSnapshot } from '../src/renderer/src/editor-groups/tab-document-host'
import WorkbenchEditorArea from '../src/renderer/src/editor-groups/WorkbenchEditorArea'
import { documentDrag, documentDragType } from '../src/renderer/src/popouts/drag'
import { EditorGroupService, type EditorGroupHost } from '../src/renderer/src/services/editor-groups'
import { placeRunTab } from '../src/renderer/src/services/run-tab-placement'
import { workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

class GenericDocStore extends SnapshotStore<TabDocumentSnapshot> {
  set(next: TabDocumentSnapshot): void { this.publish(next) }
}

function makeDoc(id: string, name: string, extra: Partial<TabDocumentItem> = {}): TabDocumentItem {
  return {
    id,
    name,
    dirty: false,
    pinned: false,
    icon: 'file',
    iconLabel: 'SSIS Package',
    tooltip: `${name} — Solution A`,
    ariaDescription: 'Solution A package',
    canPin: true,
    canRename: false,
    canPopOut: true,
    ...extra
  }
}

function createAdapterFixture(workspace: WorkspaceId = 'ssis', initialDocs: readonly TabDocumentItem[] = []) {
  const fx = workbenchFixture({ platform: 'win32' })
  const store = new GenericDocStore({
    documents: [...initialDocs],
    activeId: initialDocs[0]?.id ?? ''
  })
  const editorGroups = new EditorGroupService(
    {
      getSnapshot: () => ({ documents: store.getSnapshot().documents, activeId: store.getSnapshot().activeId }),
      get: id => store.getSnapshot().documents.find(doc => doc.id === id),
      move: () => {},
      canPopOut: id => !!store.getSnapshot().documents.find(doc => doc.id === id)?.canPopOut
    },
    { globalEditorWindowCount: () => windows.popoutCount('editor') }
  )
  const closed: { id: string; source: 'toolbar' | 'keybinding' }[] = []
  const focused: string[] = []
  const adapter: TabDocumentAdapter = {
    workspace,
    tablistLabel: workspace === 'ssis' ? 'SSIS documents' : 'Query documents',
    overflowNoun: workspace === 'ssis' ? 'SSIS' : 'query',
    editorGroups,
    store,
    get: id => store.getSnapshot().documents.find(doc => doc.id === id),
    activate: id => {
      const snap = store.getSnapshot()
      if (snap.activeId !== id) store.set({ ...snap, activeId: id })
    },
    reorder: ids => {
      const snap = store.getSnapshot()
      const byId = new Map(snap.documents.map(doc => [doc.id, doc]))
      const next = ids.map(id => byId.get(id)).filter((doc): doc is TabDocumentItem => doc !== undefined)
      if (next.length === snap.documents.length && next.every((doc, i) => doc.id === snap.documents[i].id)) return
      store.set({ ...snap, documents: next })
    },
    close: (id, source) => {
      closed.push({ id, source })
      const snap = store.getSnapshot()
      const remaining = snap.documents.filter(doc => doc.id !== id)
      const activeId = snap.activeId === id ? (remaining[0]?.id ?? '') : snap.activeId
      store.set({ ...snap, documents: remaining, activeId })
    },
    setPinned: (id, pinned) => {
      const snap = store.getSnapshot()
      if (!snap.documents.some(doc => doc.id === id)) return false
      store.set({
        ...snap,
        documents: snap.documents.map(doc => doc.id === id ? { ...doc, pinned } : doc)
      })
      return true
    },
    focusDocument: id => { focused.push(id) },
    canPopOut: id => !!store.getSnapshot().documents.find(doc => doc.id === id)?.canPopOut,
    contextMenuTarget: (id, popout) => store.getSnapshot().documents.some(doc => doc.id === id)
      ? { kind: 'documentTab', tabId: id, workspace, ...popout ? { popout: true } : {} }
      : null,
    popoutWindowTitle: doc => doc ? `${doc.dirty ? '* ' : ''}${doc.name} — SSIS Studio` : 'SSIS Studio',
    popoutRootAttributes: windowId => ({ 'data-workspace': 'ssis-popout', 'data-editor-popout': windowId }),
    renderPanel: id => createElement('div', { className: 'test-generic-panel', 'data-panel-doc': id }, `Panel ${id}`),
    renderWatermark: ({ restored }) => restored
      ? createElement('div', { className: 'test-watermark', 'data-watermark': workspace }, 'Empty watermark')
      : null
  }
  const attachWindow = vi.fn((target: Window, scope: WorkspaceId = 'sql', popoutKind?: 'panel' | 'editor') =>
    windows.add(target, { workspace: scope, ...(popoutKind ? { popoutKind } : {}) })
  )
  const themeSnapshot = { active: { type: 'dark' as const } }
  const workbench = {
    ...fx,
    attachWindow,
    theme: {
      getSnapshot: () => themeSnapshot,
      subscribe: () => () => {},
      accent: (color?: string) => color
    }
  } as unknown as Workbench
  return { fx, store, editorGroups, adapter, closed, focused, attachWindow, workbench }
}

function fakeChildWindow(): Window {
  const childDoc = document.implementation.createHTMLDocument('Editor popout')
  const listeners = new Map<string, Set<EventListener>>()
  const win = {
    document: childDoc,
    closed: false,
    screenX: 120,
    screenY: 120,
    innerWidth: 800,
    innerHeight: 600,
    screen: { availLeft: 0, availTop: 0, availWidth: 1920, availHeight: 1080 },
    focus: vi.fn(),
    close: vi.fn(() => { win.closed = true }),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number,
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    addEventListener: (type: string, fn: EventListener) => {
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener: (type: string, fn: EventListener) => { listeners.get(type)?.delete(fn) },
    dispatchEvent: (event: Event) => {
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event)
      return true
    }
  }
  Object.defineProperty(childDoc, 'defaultView', { value: win, configurable: true })
  return win as unknown as Window
}

describe('WorkbenchEditorArea, GenericDocumentTab, and EditorPopoutCoordinator', () => {
  let host: HTMLDivElement
  let root: Root
  const cleanups: (() => void)[] = []

  beforeEach(() => {
    host = document.createElement('div')
    host.style.width = '900px'
    host.style.height = '600px'
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    documentDrag.end()
    act(() => root.unmount())
    host.remove()
    cleanups.splice(0).forEach(fn => fn())
    vi.restoreAllMocks()
  })

  it('renders watermark at 0 tabs, keeps tab header + close button on last tab, and stamps data-document-tab', async () => {
    const f = createAdapterFixture('ssis', [])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(WorkbenchEditorArea, { adapter: f.adapter })
      }))
    })

    // The tabs follow Options' Editor Tab settings, as SQL Workbench's do.
    const area = host.querySelector<HTMLElement>('.editor-groups')!
    expect(area.dataset.tabStyle).toBe('abCombined')
    await act(async () => { await f.workbench.settings.update({ 'textEditor.editorTab.activeTabEmphasis': 'leftBar' }) })
    expect(area.dataset.tabStyle).toBe('leftBar')

    // 0 tabs -> watermark visible.
    expect(host.querySelector('[data-watermark="ssis"]')).not.toBeNull()

    // Open two SSIS documents -> tab strip shows both with workspace tablistLabel & data-document-tab.
    await act(async () => {
      f.store.set({
        documents: [makeDoc('pkg-1', 'Extract.dtsx', { accentColor: '#3b82f6' }),
          makeDoc('pkg-2', 'Env Matrix — SalesEtl', { tabLabel: 'Env Matrix', subtitle: 'SalesEtl' })],
        activeId: 'pkg-1'
      })
    })
    expect(host.querySelector('[data-watermark="ssis"]')).toBeNull()
    const strip = host.querySelector<HTMLElement>('.dv-tabs-container')!
    expect(strip.getAttribute('aria-label')).toBe('SSIS documents')
    const dvTabs = [...host.querySelectorAll<HTMLElement>('.dv-tab')]
    expect(dvTabs).toHaveLength(2)
    for (const tab of dvTabs) expect(tab.dataset.documentTab).toBe('')
    expect(dvTabs[0].title).toBe('Extract.dtsx — Solution A')
    expect(dvTabs[1].querySelector('.tab-name')?.textContent).toBe('Env Matrix')
    expect(dvTabs[1].querySelector('.tab-metadata')?.textContent).toBe('SalesEtl')
    expect(dvTabs[1].title).toContain('Env Matrix — SalesEtl')
    expect(dvTabs[0].getAttribute('aria-description')).toBe('Solution A package')
    f.focused.length = 0
    await act(async () => {
      dvTabs[0].dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      dvTabs[0].dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, detail: 1 }))
    })
    expect(f.focused.at(-1)).toBe('pkg-1')
    expect(host.querySelector<HTMLElement>('[data-tab-id="pkg-1"]')?.style.getPropertyValue('--tab-accent')).toBe('#3b82f6')

    // Close first tab -> single remaining tab STILL shows its header and close button (never hidden).
    const closeFirst = host.querySelector<HTMLButtonElement>('[data-tab-id="pkg-1"] .tab-close')!
    await act(async () => { closeFirst.click() })
    expect(f.closed).toEqual([{ id: 'pkg-1', source: 'toolbar' }])
    expect(host.querySelectorAll('.dv-tab')).toHaveLength(1)
    const lastClose = host.querySelector<HTMLButtonElement>('[data-tab-id="pkg-2"] .tab-close')
    expect(lastClose).not.toBeNull()

    // Closing the last tab cleanly reveals the watermark.
    await act(async () => { lastClose!.click() })
    expect(host.querySelectorAll('.dv-tab')).toHaveLength(0)
    expect(host.querySelector('[data-watermark="ssis"]')).not.toBeNull()
  })

  it('adds multiple inactive documents sequentially into one Dockview group in order when activeId is empty (Hot Exit v5)', async () => {
    const f = createAdapterFixture('ssis', [])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(WorkbenchEditorArea, { adapter: f.adapter })
      }))
    })

    const docs = [
      makeDoc('pkg-1', 'LoadSales.dtsx'),
      makeDoc('ov-1', 'OverviewFinance Prod'),
      makeDoc('ov-2', 'OverviewOps Staging'),
      makeDoc('pkg-2', 'RefreshOps.dtsx')
    ]
    for (let i = 1; i <= docs.length; i++) {
      await act(async () => {
        f.store.set({ documents: docs.slice(0, i), activeId: '' })
      })
    }

    expect(host.querySelectorAll('.dv-groupview')).toHaveLength(1)
    expect([...host.querySelectorAll<HTMLElement>('.dv-tab [data-tab-id]')].map(tab => tab.dataset.tabId)).toEqual(docs.map(d => d.id))
    expect(f.editorGroups.getSnapshot().groups).toHaveLength(1)
    expect(f.editorGroups.getSnapshot().groups[0].documents).toEqual(docs.map(d => d.id))
  })

  it('scopes tab-pin focus restoration to the enclosing .editor-groups-root when multiple workspaces are mounted', async () => {
    const f = createAdapterFixture('ssis', [makeDoc('shared-id', 'Main.dtsx')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })

    // Mount a decoy SQL editor-groups-root BEFORE the SSIS root with the exact same data-tab-id.
    const decoyRoot = document.createElement('div')
    decoyRoot.className = 'editor-groups-root'
    decoyRoot.innerHTML = '<div class="editor-groups"><div class="dv-tab" tabindex="-1"><div data-tab-id="shared-id"></div></div></div>'
    document.body.prepend(decoyRoot)
    cleanups.push(() => decoyRoot.remove())
    const decoyTab = decoyRoot.querySelector<HTMLElement>('.dv-tab')!
    const decoyFocusSpy = vi.spyOn(decoyTab, 'focus')

    const origRaf = window.requestAnimationFrame
    const queued: FrameRequestCallback[] = []
    window.requestAnimationFrame = (cb: FrameRequestCallback) => { queued.push(cb); return queued.length }
    cleanups.push(() => { window.requestAnimationFrame = origRaf })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(WorkbenchEditorArea, { adapter: f.adapter })
      }))
    })
    const ssisTab = host.querySelector<HTMLElement>('.dv-tab')!
    const ssisFocusSpy = vi.spyOn(ssisTab, 'focus')
    const pinBtn = host.querySelector<HTMLButtonElement>('[data-tab-id="shared-id"] .tab-pin')!

    await act(async () => { pinBtn.click() })
    for (const cb of queued.splice(0)) cb(performance.now())

    expect(f.store.getSnapshot().documents[0].pinned).toBe(true)
    expect(decoyFocusSpy).not.toHaveBeenCalled()
    expect(ssisFocusSpy).toHaveBeenCalledTimes(1)
  })

  it('marks the tab of a running document and lets you pin it meanwhile', async () => {
    const f = createAdapterFixture('ssis', [makeDoc('pkg-1', 'Load.dtsx', { busy: true })])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: f.workbench, children: createElement(WorkbenchEditorArea, { adapter: f.adapter }) })) })
    const pin = host.querySelector<HTMLButtonElement>('[data-tab-id="pkg-1"] .tab-pin')!
    expect(host.querySelector('[data-tab-id="pkg-1"] .tab-running')).not.toBeNull()
    expect(pin.disabled).toBe(false)
    await act(async () => { pin.click() })
    expect(f.store.getSnapshot().documents[0].pinned).toBe(true)
  })

  it('returns undefined from paneForWindowName("main") when the workspace is inactive and rejects cross-workspace documentDrag', async () => {
    const f = createAdapterFixture('ssis', [makeDoc('pkg-1', 'Pkg1.dtsx')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    const controller = new EditorAreaController(f.workbench, f.adapter)

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(WorkbenchEditorArea, { adapter: f.adapter, controller })
      }))
    })

    // Main workspace starts on 'sql' -> SSIS coordinator must refuse 'main' as a drop target.
    expect(f.fx.workspace.active).toBe('sql')
    expect(controller.popoutCoordinator.paneForWindowName('main')).toBeUndefined()
    const crossHost = controller.popoutCoordinator.buildCrossWindowHost('varia-editor-other')
    expect(crossHost.dragOverWindow('main', ['pkg-1'], 100, 100)).toBe(false)

    // Switch active workspace to 'ssis' -> now 'main' resolves to SSIS's Main pane.
    f.fx.workspace.switchTo('ssis')
    const mainPane = controller.paneFor(undefined)!
    expect(controller.popoutCoordinator.paneForWindowName('main')).toBe(mainPane)

    // Switching workspace away from 'ssis' mid-drag must still clear Main's docking-guides overlay via dragLeaveWindow('main'),
    // while dragOverWindow('main') and dropOnWindow('main') remain rejected.
    const leaveSpy = vi.spyOn(mainPane.guides, 'dragLeave')
    f.fx.workspace.switchTo('sql')
    expect(controller.popoutCoordinator.paneForWindowName('main')).toBeUndefined()
    expect(crossHost.dragOverWindow('main', ['pkg-1'], 100, 100)).toBe(false)
    crossHost.dragLeaveWindow('main')
    expect(leaveSpy).toHaveBeenCalledTimes(1)
    f.fx.workspace.switchTo('ssis')

    // Cross-workspace documentDrag isolation: SQL drag is invisible to SSIS and vice versa.
    const types: string[] = []
    const transfer = {
      effectAllowed: '',
      dropEffect: '',
      types,
      setData: (type: string) => { if (!types.includes(type)) types.push(type) }
    } as unknown as DataTransfer
    documentDrag.start('sql-win-1', transfer, 'sql')
    expect(documentDrag.carried(transfer, 'sql')).toBe('sql-win-1')
    expect(documentDrag.carried(transfer, 'ssis')).toBeUndefined()
    expect(types).toContain(documentDragType)

    // Dispatching dragover with a SQL popout drag onto the SSIS editor root is ignored.
    const editorRoot = host.querySelector<HTMLElement>('.editor-groups-root')!
    const dragOver = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent
    Object.defineProperty(dragOver, 'dataTransfer', { value: transfer })
    editorRoot.dispatchEvent(dragOver)
    expect(dragOver.defaultPrevented).toBe(false)
  })

  it('honors explicit main groups for run documents even when another group is active', async () => {
    const f = createAdapterFixture('sql', [makeDoc('q1', 'First.sql'), makeDoc('q2', 'Second.sql')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench, children: createElement(WorkbenchEditorArea, { adapter: f.adapter })
      }))
    })
    await act(async () => { f.editorGroups.split('q2', 'right') })
    const left = f.editorGroups.groupOf('q1')!
    expect(f.editorGroups.getSnapshot().activeGroup).toBe(f.editorGroups.groupOf('q2')!.id)
    let accept: (() => void) | undefined
    await act(async () => {
      placeRunTab({
        groups: f.editorGroups, sourceId: 'q1', activate: f.adapter.activate, valid: () => true,
        notify: toast => { accept = toast.actions?.[0].run },
        create: () => {
          f.store.set({
            documents: [...f.store.getSnapshot().documents, makeDoc('run', 'Execution #17', { canPopOut: false })],
            activeId: 'run'
          })
          return 'run'
        }
      })
    })
    expect(f.editorGroups.groupOf('run')).toMatchObject({ id: left.id, active: 'run' })
    expect(f.editorGroups.groupOf('q2')!.documents).toEqual(['q2'])
    expect(f.editorGroups.canPopOut('run')).toBe(false)
    expect(accept).toBeTypeOf('function')
    await act(async () => { accept!() })
    expect(f.editorGroups.groupOf('q1')).toMatchObject({ id: left.id, active: 'q1' })
    expect(f.editorGroups.groupOf('q2')).toMatchObject({ active: 'run', documents: ['q2', 'run'] })
    expect(f.store.getSnapshot().activeId).toBe('run')
  })

  it.each([
    { target: 'main', canPopOut: false, destination: 'q2' },
    { target: 'popout', canPopOut: false, destination: 'q1' },
    { target: 'popout', canPopOut: true, destination: 'q2' }
  ])('routes a new document to a $target target group with canPopOut=$canPopOut', async ({ target, canPopOut, destination }) => {
    const f = createAdapterFixture('sql', [makeDoc('q1', 'First.sql'), makeDoc('q2', 'Second.sql')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    const controller = new EditorAreaController(f.workbench, f.adapter)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(WorkbenchEditorArea, { adapter: f.adapter, controller })
      }))
    })
    vi.spyOn(window, 'open').mockImplementation(() => fakeChildWindow())
    await act(async () => {
      if (target === 'popout') f.editorGroups.popOut('q2')
      else f.editorGroups.split('q2', 'right')
    })
    // The requested group differs from the active one, so falling back to it cannot pass by coincidence.
    vi.spyOn(windows, 'active').mockReturnValue(window)
    const main = controller.paneFor(undefined)!.api
    await act(async () => { main.getPanel('q1')!.api.setActive() })
    expect(main.activePanel?.id).toBe('q1')
    const requested = f.editorGroups.groupOf('q2')!
    expect(!!requested.windowId).toBe(target === 'popout')
    expect(requested.id).not.toBe(f.editorGroups.groupOf('q1')?.id)
    const expected = f.editorGroups.groupOf(destination)!
    await act(async () => {
      f.editorGroups.withTargetGroup(requested.id, () => f.store.set({
        documents: [...f.store.getSnapshot().documents, makeDoc('new', 'New tab', { canPopOut })], activeId: 'new'
      }))
    })
    expect(f.editorGroups.groupOf('new')?.id).toBe(expected.id)
    expect(controller.popoutCoordinator.ownerOf('new')).toBe(expected.windowId)
  })

  it('returns focus from an unmoved tab on Escape unless another control took it', async () => {
    const f = createAdapterFixture('sql', [makeDoc('q1', 'First.sql')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    const controller = new EditorAreaController(f.workbench, f.adapter)
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(frame => frames.push(frame))
    const draw = () => act(async () => { for (const frame of frames.splice(0)) frame(performance.now()) })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: f.workbench, children: createElement(WorkbenchEditorArea, { adapter: f.adapter, controller }) }))
    })
    await draw()
    const pane = controller.paneFor(undefined)!
    const tab = host.querySelector<HTMLElement>('.dv-tab')!
    const input = document.createElement('input')
    host.append(input)
    for (const when of ['before', 'after', 'never']) {
      tab.focus()
      f.focused.length = 0
      pane.guides['start'](pane.api.getPanel('q1')!, new PointerEvent('pointerdown', { pointerId: 1 }))
      if (when === 'before') input.focus()
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      if (when === 'after') input.focus()
      await draw()
      expect(f.focused).toEqual(when === 'never' ? ['q1'] : [])
    }
  })

  it('moves the keyboard to the empty area\'s first action when the last tab closes under it, and leaves it alone otherwise', async () => {
    const f = createAdapterFixture('sql', [makeDoc('q1', 'First.sql')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    f.adapter.renderWatermark = () => createElement('div', { className: 'empty-state' }, createElement('div', { className: 'empty-state-actions' }, createElement('button', { type: 'button' }, 'New query')))
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(frame => frames.push(frame))
    const draw = () => act(async () => { for (let turn = 0; turn < 3; turn++) for (const frame of frames.splice(0)) frame(performance.now()) })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: f.workbench, children: createElement(WorkbenchEditorArea, { adapter: f.adapter }) }))
    })
    host.querySelector<HTMLElement>('.dv-tab')!.focus()
    await act(async () => { f.store.set({ documents: [], activeId: '' }) })
    await draw()
    expect(document.activeElement?.textContent).toBe('New query')
    // Closed from elsewhere (another panel has the keyboard): the focus stays there.
    await act(async () => { f.store.set({ documents: [makeDoc('q2', 'Second.sql')], activeId: 'q2' }) })
    const elsewhere = document.createElement('button')
    document.body.append(elsewhere)
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    await act(async () => { f.store.set({ documents: [], activeId: '' }) })
    await draw()
    expect(document.activeElement).toBe(elsewhere)
  })

  it('has one row of tabs in a popout window: its Move window back button stands at the right end of the top right strip', async () => {
    const f = createAdapterFixture('ssis', [makeDoc('q1', 'First.dtsx'), makeDoc('q2', 'Second.dtsx')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    const controller = new EditorAreaController(f.workbench, f.adapter)
    vi.spyOn(window, 'open').mockImplementation(() => fakeChildWindow())
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: f.workbench, children: createElement(WorkbenchEditorArea, { adapter: f.adapter, controller }) }))
    })
    await act(async () => { f.editorGroups.popOut('q1', { wholeGroup: true }) })
    const record = controller.popoutCoordinator.records[0], page = record.root
    const handles = () => [...page.querySelectorAll<HTMLElement>('[data-query-popout-drag-handle]')]
    expect(page.querySelector('.popout-header')).toBeNull()
    // Its tabs have the style chosen in Options, as the main window's do.
    await act(async () => { await f.workbench.settings.update({ 'textEditor.editorTab.activeTabEmphasis': 'leftBar', 'textEditor.editorTab.inactiveTabOpacity': 70 }) })
    const look = (scope: ParentNode, selector: string) => { const { dataset, style } = scope.querySelector<HTMLElement>(selector)!; return [dataset.tabStyle, dataset.unfocusedMode, dataset.focusMode, style.getPropertyValue('--tab-inactive-opacity')] }
    for (const selector of ['.editor-groups-root', '.editor-groups']) {
      expect(look(page, selector)).toEqual(look(host, selector))
      expect(look(page, selector)).toEqual(['leftBar', expect.any(String), expect.any(String), '0.70'])
    }
    expect(handles()).toHaveLength(1)
    const back = handles()[0]
    expect(back.closest('.dv-tabs-and-actions-container')).not.toBeNull()
    expect([back.tagName, back.getAttribute('aria-label'), back.getAttribute('draggable')]).toEqual(['BUTTON', 'Move Window Back into Main Window', 'true'])
    expect(back.querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('window-return')
    const { api } = controller.paneFor(record.id)!
    const box = (left: number) => ({ left, right: left + 400, top: 0, bottom: 600, width: 400, height: 600, x: left, y: 0, toJSON: () => ({}) })
    page.querySelector<HTMLElement>('.editor-groups-root')!.getBoundingClientRect = () => ({ ...box(0), right: 800, width: 800 })
    api.getPanel('q1')!.group.element.getBoundingClientRect = () => box(0)
    // A popout without a size yet gains one with no change of layout.
    await act(async () => { api.layout(400, 600) })
    expect(handles()).toHaveLength(0)
    api.getPanel('q1')!.group.element.getBoundingClientRect = () => box(400)
    await act(async () => { api.layout(800, 600) })
    expect(handles()).toHaveLength(1)
    await act(async () => { handles()[0].click() })
    expect(controller.popoutCoordinator.records).toHaveLength(0)
    expect(f.editorGroups.groupOf('q1')!.windowId).toBeUndefined()
  })

  it('reports the covered group as hidden only while its sibling is maximized', async () => {
    const f = createAdapterFixture('sql', [makeDoc('q1', 'First.sql'), makeDoc('q2', 'Second.sql')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    const controller = new EditorAreaController(f.workbench, f.adapter)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(WorkbenchEditorArea, { adapter: f.adapter, controller })
      }))
    })
    await act(async () => { f.editorGroups.split('q2', 'right') })
    const { api } = controller.paneFor(undefined)!
    expect(api.groups).toHaveLength(2)
    const visible = () => f.editorGroups.getSnapshot().groups.filter(group => !group.hidden).map(group => group.active)
    expect(visible()).toEqual(['q1', 'q2'])
    await act(async () => { api.getPanel('q1')!.group.api.maximize() })
    expect(visible()).toEqual(['q1'])
    // Passive layout updates preserve maximization. Explicitly revealing the covered query uncovers it.
    await act(async () => {
      f.adapter.activate('q2')
      f.editorGroups.revealDocument('q2')
    })
    expect(api.hasMaximizedGroup()).toBe(false)
    expect(visible()).toEqual(['q1', 'q2'])
  })

  it('raises the owning window for an unselected query before its output has mounted', async () => {
    const f = createAdapterFixture('sql', [makeDoc('q1', 'First.sql'), makeDoc('q2', 'Second.sql')])
    const controller = new EditorAreaController(f.workbench, f.adapter)
    const child = fakeChildWindow()
    vi.spyOn(window, 'open').mockReturnValue(child)
    const original = Object.getOwnPropertyDescriptor(window, 'varia')
    const raisePopout = vi.fn().mockResolvedValue({ ok: true })
    Object.defineProperty(window, 'varia', { configurable: true, value: { raisePopout } })
    cleanups.push(() => {
      if (original) Object.defineProperty(window, 'varia', original)
      else delete (window as { varia?: unknown }).varia
      f.editorGroups.dispose()
      f.fx.dispose()
    })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(WorkbenchEditorArea, { adapter: f.adapter, controller })
      }))
    })
    await act(async () => { f.editorGroups.popOut('q1', { wholeGroup: true }) })
    const record = controller.popoutCoordinator.records[0]
    // Detached from the main CSS, the new root must have a definite height before Dockview measures it.
    expect(record.root.querySelector<HTMLElement>('.editor-groups-root')?.style.height).toBe('0px')
    expect(host.querySelector<HTMLElement>('.editor-groups-root')?.style.height).toBe('')
    expect(f.editorGroups.groupOf('q2')).toMatchObject({ windowId: record.id, active: 'q1' })
    vi.spyOn(windows, 'active').mockReturnValue(window)
    vi.mocked(child.focus).mockClear()
    await act(async () => {
      Object.defineProperty(child.document, 'visibilityState', { configurable: true, value: 'hidden' })
      child.document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(raisePopout).not.toHaveBeenCalled()
    expect(child.focus).not.toHaveBeenCalled()
    await act(async () => {
      f.adapter.activate('q2')
      expect(f.editorGroups.revealDocument('q2')).toBe(true)
    })
    expect(f.editorGroups.groupOf('q2')).toMatchObject({ active: 'q2' })
    expect(raisePopout).toHaveBeenCalledExactlyOnceWith(record.name, { activateEditor: true })
    expect(child.focus).toHaveBeenCalled()
    expect(f.editorGroups.revealDocument('q1')).toBe(false)
    expect(raisePopout).toHaveBeenCalledOnce()
    // A visible popout behind Main also needs native activation. Foreground reveals keep native focus.
    await act(async () => {
      Object.defineProperty(child.document, 'visibilityState', { configurable: true, value: 'visible' })
      child.document.dispatchEvent(new Event('visibilitychange'))
      f.editorGroups.revealDocument('q2')
    })
    expect(raisePopout).toHaveBeenCalledTimes(2)
    vi.mocked(windows.active).mockReturnValue(child)
    Object.defineProperty(child.document, 'hasFocus', { configurable: true, value: () => true })
    expect(f.editorGroups.revealDocument('q2')).toBe(true)
    expect(raisePopout).toHaveBeenCalledTimes(2)
  })

  it('asks before a tab with edits that would be lost goes to another window, and moves it only then', async () => {
    const f = createAdapterFixture('ssis', [makeDoc('pkg-1', 'Pkg1.dtsx'), makeDoc('pkg-2', 'Pkg2.dtsx')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    let holding = false, answer: ((confirmed: boolean) => void) | undefined
    const asked = vi.fn((ids: readonly string[], gone?: boolean) => holding && ids.includes('pkg-1')
      ? new Promise<boolean>(resolve => { answer = confirmed => { if (confirmed) holding = false; resolve(confirmed) } }) : (void gone, undefined))
    const adapter: TabDocumentAdapter = { ...f.adapter, confirmMoveToWindow: asked }
    const controller = new EditorAreaController(f.workbench, adapter)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: f.workbench, children: createElement(WorkbenchEditorArea, { adapter, controller }) }))
    })
    const children: Window[] = []
    vi.spyOn(window, 'open').mockImplementation(() => { const child = fakeChildWindow(); children.push(child); return child })
    const reply = async (confirmed: boolean) => { const give = answer!; answer = undefined; await act(async () => { give(confirmed) }) }
    const popped = () => !!f.editorGroups.windowOf('pkg-1')

    /** Each way between windows stays put until the answer, asks once however often it is tried, and goes on when confirmed. */
    const waits = async (move: () => void, from: boolean) => {
      holding = true
      asked.mockClear()
      await act(async () => { move(); move() })
      expect(asked.mock.results.filter(result => result.value).length).toBe(1)
      expect(popped()).toBe(from)
      await reply(false)
      expect(popped()).toBe(from)
      await act(async () => { move() })
      await reply(true)
      expect(popped()).toBe(!from)
    }
    const popOut = () => f.editorGroups.popOut('pkg-1')
    await waits(popOut, false)
    await waits(() => f.editorGroups.moveToMainWindow('pkg-1'), true)
    await waits(popOut, false)
    await waits(() => controller.moveWindowToMain(f.editorGroups.windowOf('pkg-1')!), true)
    await waits(popOut, false)
    await waits(() => f.editorGroups.moveAllToMainWindow(), true)

    // Closing the window itself: the close is held.
    await waits(popOut, false)
    const close = () => { const event = new Event('beforeunload', { cancelable: true }); children.at(-1)!.dispatchEvent(event); return event.defaultPrevented }
    const held: boolean[] = []
    await waits(() => { held.push(close()) }, true)
    expect(held).toEqual([true, true, true])
    await act(async () => { popOut() })
    expect(close()).toBe(false)

    // Gone before it could be held: the edits are applied, then its tab docks.
    holding = true
    asked.mockClear()
    await act(async () => { children.at(-1)!.dispatchEvent(new Event('pagehide')); controller.pollPopouts() })
    expect(asked.mock.calls.filter(([, gone]) => gone)).toHaveLength(1)
    expect(popped()).toBe(true)
    await reply(true)
    expect(popped()).toBe(false)
  })

  it('tags popped-out editor windows with workspace + "editor" kind and enforces the global 16-window cap', async () => {
    const f = createAdapterFixture('ssis', [makeDoc('pkg-1', 'Pkg1.dtsx'), makeDoc('pkg-2', 'Pkg2.dtsx')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    const controller = new EditorAreaController(f.workbench, f.adapter)

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(WorkbenchEditorArea, { adapter: f.adapter, controller })
      }))
    })

    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => fakeChildWindow())

    // Pop out 1 SSIS document -> attachWindow receives ('ssis', 'editor') and WindowRegistry counts it globally.
    await act(async () => {
      f.editorGroups.popOut('pkg-1')
      expect(f.editorGroups.groupOf('pkg-1')).toMatchObject({ windowId: expect.any(String), hidden: true })
    })
    expect(f.editorGroups.groupOf('pkg-1')?.hidden).toBeFalsy()
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(f.attachWindow).toHaveBeenCalledWith(expect.anything(), 'ssis', 'editor')
    expect(windows.popoutCount('editor')).toBe(1)
    const openedRecord = controller.popoutCoordinator.records[0]
    expect(openedRecord.root.dataset.pane).toBe('editor')
    expect(openedRecord.root.dataset.paneWorkspace).toBe('ssis')
    expect(openedRecord.root.getAttribute('data-workspace')).toBe('ssis-popout')
    expect(openedRecord.root.getAttribute('data-editor-popout')).toBe(openedRecord.id)

    const page = openedRecord.root.ownerDocument
    const visibility = (value: DocumentVisibilityState) => act(() => {
      Object.defineProperty(page, 'visibilityState', { configurable: true, value })
      page.dispatchEvent(new Event('visibilitychange'))
    })
    visibility('hidden')
    expect(f.editorGroups.groupOf('pkg-1')?.hidden).toBe(true)
    expect(f.editorGroups.groupOf('pkg-2')?.hidden).toBeFalsy()
    visibility('visible')
    expect(f.editorGroups.groupOf('pkg-1')?.hidden).toBeFalsy()

    // Register 15 more editor popouts from the SQL workspace to hit the global 16-window cap.
    const extraDisposables: { dispose(): void }[] = []
    cleanups.push(() => extraDisposables.forEach(d => d.dispose()))
    for (let i = 0; i < editorPopoutLimits.maxWindows - 1; i++) {
      extraDisposables.push(windows.add(fakeChildWindow(), { workspace: 'sql', popoutKind: 'editor' }))
    }
    expect(windows.popoutCount('editor')).toBe(editorPopoutLimits.maxWindows)

    // Both EditorGroupService.canPopOut and coordinator.popOutIds must refuse opening a 17th window.
    expect(f.editorGroups.canPopOut('pkg-2')).toBe(false)
    openSpy.mockClear()
    controller.popoutCoordinator.popOutIds(['pkg-2'], 'pkg-2')
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('routes documentTab menu targets with workspace scope and invokes prepareClose/closeCancelled on both SQL and SSIS editorGroups', async () => {
    const f = createAdapterFixture('ssis', [makeDoc('pkg-1', 'Pkg1.dtsx')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })

    // Menu target carries workspace: 'ssis' and MenuService stamps activeWorkspace on resolved args.
    const target = f.adapter.contextMenuTarget('pkg-1', true)
    expect(target).toEqual({ kind: 'documentTab', tabId: 'pkg-1', workspace: 'ssis', popout: true })
    expect(f.fx.workspace.active).toBe('sql')
    const resolved = f.fx.menus.resolve('documentTab.context', target!)
    const commandItem = resolved.find(item => item.kind === 'command')
    expect(commandItem).toBeDefined()
    if (commandItem?.kind === 'command') {
      expect(commandItem.args?.state?.activeWorkspace).toBe('ssis')
    }

    // windowCloseContribution calls prepareClose & closeCancelled on both editorGroups and ssisEditorGroups.
    const sqlPrepare = vi.fn(), sqlCancel = vi.fn()
    const ssisPrepare = vi.fn(), ssisCancel = vi.fn()
    const makeHost = (prepareClose: () => void, closeCancelled: () => void): EditorGroupHost => ({
      move: () => {}, focusGroup: () => {}, join: () => {}, capture: () => undefined, restore: () => {},
      focusedDocument: () => undefined, focusTab: () => {}, prepareClose, closeCancelled
    })
    f.fx.editorGroups.attach(makeHost(sqlPrepare, sqlCancel))
    f.fx.ssisEditorGroups.attach(makeHost(ssisPrepare, ssisCancel))
    // Fail api.closeWindow after beforeClose so prepareClose runs and closeCancelled fires on both.
    f.fx.api.closeWindow.mockRejectedValueOnce(new Error('aborted'))

    await f.fx.commands.execute('window.close', undefined, 'menu')
    expect(sqlPrepare).toHaveBeenCalledTimes(1)
    expect(ssisPrepare).toHaveBeenCalledTimes(1)
    expect(sqlCancel).toHaveBeenCalledTimes(1)
    expect(ssisCancel).toHaveBeenCalledTimes(1)
  })

  describe('closing with a tab\'s X', () => {
    async function mounted(docs = [makeDoc('a', 'A.dtsx'), makeDoc('b', 'B.dtsx')]) {
      const f = createAdapterFixture('ssis', docs)
      f.adapter.renderPanel = id => createElement('textarea', { 'data-text': id })
      cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
      const queued: FrameRequestCallback[] = []
      const origRaf = window.requestAnimationFrame
      window.requestAnimationFrame = callback => { queued.push(callback); return queued.length }
      cleanups.push(() => { window.requestAnimationFrame = origRaf })
      const mainWindow = windows.add(window)
      cleanups.push(() => mainWindow.dispose())
      const controller = new EditorAreaController(f.workbench, f.adapter)
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: f.workbench, children: createElement(WorkbenchEditorArea, { adapter: f.adapter, controller }) }))
      })
      const draw = () => act(async () => { for (let frame = queued.shift(); frame; frame = queued.shift()) frame(performance.now()) })
      /** What the mouse does: the press moves the keyboard to the button unless it is prevented. */
      const press = async (id: string) => {
        const close = host.querySelector<HTMLButtonElement>(`[data-tab-id="${id}"] .tab-close`)!
        close.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
        if (close.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))) close.focus()
        await act(async () => { close.click() })
        await draw()
      }
      const text = (id: string) => host.querySelector<HTMLTextAreaElement>(`[data-text="${id}"]`)!
      return { ...f, controller, press, draw, text }
    }

    it('leaves the keyboard where it is when another tab closes', async () => {
      const { press, text, focused } = await mounted()
      const box = text('a')
      box.focus()
      await press('b')
      expect(document.activeElement).toBe(box)
      expect(focused).toEqual([])
    })

    it('leaves the keyboard where it is when a split above, below or beside it closes with its last tab', async () => {
      const { press, text, focused, editorGroups, controller, store } = await mounted()
      vi.spyOn(window, 'open').mockImplementation(() => fakeChildWindow())
      const split = async (to: 'down' | 'right') => {
        if (!store.getSnapshot().documents.some(doc => doc.id === 'b')) await act(async () => { store.set({ documents: [makeDoc('a', 'A.dtsx'), makeDoc('b', 'B.dtsx')], activeId: 'a' }) })
        await act(async () => { editorGroups.split('a', to) })
        const { api } = controller.paneFor(undefined)!
        expect(api.groups).toHaveLength(2)
        text('a').focus()
        focused.length = 0
        return api
      }
      for (const to of ['down', 'right'] as const) {
        const api = await split(to)
        await press('b')
        expect([api.groups.length, document.activeElement === text('a'), focused], to).toEqual([1, true, []])
      }
      // The other tab goes to a window of its own: the keyboard waits here for the user's return.
      const api = await split('down')
      await act(async () => { editorGroups.popOut('b') })
      expect([api.groups.length, document.activeElement === text('a')]).toEqual([1, true])
    })

    it('hands the keyboard from the closed document to the one shown next', async () => {
      const { press, text, focused } = await mounted()
      text('a').focus()
      await press('a')
      expect(focused).toEqual(['b'])
    })

    it('leaves the keyboard outside the editor area when the shown document closes', async () => {
      const { press, focused } = await mounted()
      const outside = document.createElement('input')
      document.body.append(outside)
      cleanups.push(() => outside.remove())
      outside.focus()
      await press('a')
      expect(document.activeElement).toBe(outside)
      expect(focused).toEqual([])
    })

    it('moves the keyboard from a tab to the shown document', async () => {
      const { press, focused, store } = await mounted([makeDoc('a', 'A.dtsx'), makeDoc('b', 'B.dtsx'), makeDoc('c', 'C.dtsx')])
      const tab = (id: string) => host.querySelector(`[data-tab-id="${id}"]`)!.closest<HTMLElement>('.dv-tab')!
      tab('a').focus()
      expect(document.activeElement).toBe(tab('a'))
      await press('b')
      expect(focused).toContain('a')
      tab('a').focus()
      await press('a')
      expect(store.getSnapshot().activeId).toBe('c')
      expect(focused.at(-1)).toBe('c')
    })

    it('passes the keyboard on from a wrapper around the area, where a press on a divider leaves it', async () => {
      const { adapter, press, draw, focused, store } = await mounted([makeDoc('a', 'A.dtsx'), makeDoc('b', 'B.dtsx'), makeDoc('c', 'C.dtsx')])
      adapter.renderWatermark = () => createElement('button', { type: 'button', 'data-empty-focus': true }, 'Open')
      host.tabIndex = -1
      const wrapper = () => { host.focus(); expect(document.activeElement).toBe(host); focused.length = 0 }
      // Another tab: the shown document takes it.
      wrapper()
      await press('b')
      expect([store.getSnapshot().activeId, focused.at(-1)]).toEqual(['a', 'a'])
      wrapper()
      await press('a')
      expect([store.getSnapshot().activeId, focused.at(-1)]).toEqual(['c', 'c'])
      // Closed from a menu, which gives the focus back to where it was.
      wrapper()
      await act(async () => { store.set({ documents: [makeDoc('d', 'D.dtsx')], activeId: 'd' }) })
      await draw()
      expect(focused.at(-1)).toBe('d')
      wrapper()
      await act(async () => { store.set({ documents: [], activeId: '' }) })
      await draw()
      expect(document.activeElement?.textContent).toBe('Open')
    })

    it('keeps to its own window while the active document is in another one', async () => {
      const { adapter, press, text, focused, controller, editorGroups, store } = await mounted(['a', 'b', 'c', 'd', 'e'].map(id => makeDoc(id, `${id}.dtsx`)))
      vi.spyOn(window, 'open').mockImplementation(() => fakeChildWindow())
      await act(async () => { editorGroups.popOut('a') })
      const popout = controller.popoutCoordinator.records[0].window
      /** The user typed in the popout, then came back to the main window, where nothing had the keyboard or a text did. */
      const back = async (to?: HTMLElement) => {
        await act(async () => { controller.activateWindow(controller.popoutCoordinator.records[0].id) })
        expect(store.getSnapshot().activeId).toBe('a')
        if (to) to.focus()
        else (document.activeElement as HTMLElement | null)?.blur()
        await act(async () => { store.set({ ...store.getSnapshot(), activeId: 'a' }) })
        vi.mocked(popout.focus).mockClear()
        focused.length = 0
      }
      const shown = () => controller.paneFor(undefined)!.api.activePanel?.id
      const first = shown()!, others = ['b', 'c', 'd', 'e'].filter(id => id !== first)
      await back()
      await press(others[0])
      expect([store.getSnapshot().activeId, new Set(focused), vi.mocked(popout.focus).mock.calls.length]).toEqual([first, new Set([first]), 0])
      // The shown one, with its text still focused: the next one there takes over.
      await back(text(first))
      await press(first)
      const second = shown()!
      expect([others.includes(second), store.getSnapshot().activeId, focused.at(-1), vi.mocked(popout.focus).mock.calls.length]).toEqual([true, second, second, 0])
      // Closed with a key while its tab has the keyboard: the tab shown next gets it.
      const tab = (id: string) => host.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)!.closest<HTMLElement>('.dv-tab')!
      await back(tab(second))
      await act(async () => { adapter.close(second, 'keybinding') })
      expect([shown() === second, store.getSnapshot().activeId, document.activeElement, vi.mocked(popout.focus).mock.calls.length]).toEqual([false, shown(), tab(shown()!), 0])
    })

    it('closes on a middle-click too, with the modifier Shortcuts gives it, and never from the rename box or another button', async () => {
      const { text, closed, workbench, store } = await mounted([makeDoc('a', 'A.dtsx'), makeDoc('b', 'B.dtsx'), makeDoc('c', 'C.dtsx')])
      const box = text('a')
      box.focus()
      const inTab = (id: string, part: string) => host.querySelector<HTMLElement>(`[data-tab-id="${id}"] ${part}`)!
      /** The press and the release; whether the press would have moved the keyboard to the tab or started autoscroll. */
      const middle = async (target: HTMLElement, init: MouseEventInit = {}) => {
        const free = target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 1, ...init }))
        await act(async () => { target.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1, ...init })) })
        return free
      }
      expect(await middle(inTab('b', '.tab-name'))).toBe(false)
      expect(closed).toEqual([{ id: 'b', source: 'toolbar' }])
      expect(document.activeElement).toBe(box)

      expect(await middle(inTab('c', '.tab-name'), { button: 2 })).toBe(true)
      const rename = document.createElement('input')
      rename.className = 'tab-rename'
      inTab('c', '.tab-title').append(rename)
      expect(await middle(rename)).toBe(true)
      expect(closed).toHaveLength(1)

      workbench.gestures.setModifiers({ 'documentTabs.close': 'mod' })
      expect(await middle(inTab('c', '.tab-name'))).toBe(false)
      expect(closed).toHaveLength(1)
      await act(async () => { store.set({ ...store.getSnapshot(), busy: true }) })
      await middle(inTab('c', '.tab-name'), { ctrlKey: true })
      expect(closed).toHaveLength(1)
      await act(async () => { store.set({ ...store.getSnapshot(), busy: false }) })
      await middle(inTab('c', '.tab-name'), { ctrlKey: true })
      expect(closed.map(entry => entry.id)).toEqual(['b', 'c'])
    })
  })

  it('stamps explicit workspace on DockingGuides layer and preserves focus when an aria-modal dialog is open', async () => {
    const f = createAdapterFixture('ssis', [makeDoc('pkg-1', 'Pkg1.dtsx'), makeDoc('pkg-2', 'Pkg2.dtsx')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    const controller = new EditorAreaController(f.workbench, f.adapter)

    const origRaf = window.requestAnimationFrame
    const queued: FrameRequestCallback[] = []
    window.requestAnimationFrame = (cb: FrameRequestCallback) => { queued.push(cb); return queued.length }
    cleanups.push(() => { window.requestAnimationFrame = origRaf })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(WorkbenchEditorArea, { adapter: f.adapter, controller })
      }))
    })

    // Even without an ancestor [data-workspace="ssis"], DockingGuides tags its layer with adapter.workspace.
    const guideLayer = document.body.querySelector<HTMLElement>('.docking-guides[data-pane-workspace="ssis"]')
    expect(guideLayer).not.toBeNull()

    // While a generic [aria-modal="true"] dialog is open, focusGroup does not steal focus via focusDocument.
    const modal = document.createElement('div')
    modal.setAttribute('aria-modal', 'true')
    document.body.append(modal)
    cleanups.push(() => modal.remove())

    const firstGroupId = f.editorGroups.getSnapshot().groups[0].id
    controller.focusGroup(firstGroupId)
    for (const cb of queued.splice(0)) cb(performance.now())
    expect(f.focused).toEqual([])

    // Removing modal and disposing before the frame runs must also suppress focusDocument.
    modal.remove()
    controller.focusGroup(firstGroupId)
    controller.dispose()
    for (const cb of queued.splice(0)) cb(performance.now())
    expect(f.focused).toEqual([])
  })

  it('focuses Main for a main-only document only when the active popout belongs to the same workspace', async () => {
    const f = createAdapterFixture('sql', [makeDoc('q-1', 'Query1.sql')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    const controller = new EditorAreaController(f.workbench, f.adapter)

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(WorkbenchEditorArea, { adapter: f.adapter, controller })
      }))
    })

    const focusSpy = vi.spyOn(window, 'focus').mockImplementation(() => {})
    cleanups.push(() => focusSpy.mockRestore())

    // Register an SSIS popout and simulate it having OS focus (opposite workspace to SQL).
    const ssisPopout = fakeChildWindow()
    const ssisReg = windows.add(ssisPopout, { workspace: 'ssis', popoutKind: 'editor' })
    cleanups.push(() => ssisReg.dispose())
    const activeSpy = vi.spyOn(windows, 'active').mockReturnValue(ssisPopout)
    cleanups.push(() => activeSpy.mockRestore())

    await act(async () => {
      f.store.set({
        documents: [makeDoc('q-1', 'Query1.sql'), makeDoc('designer-1', 'Table1', { canPopOut: false })],
        activeId: 'designer-1'
      })
    })
    expect(focusSpy).not.toHaveBeenCalled()

    // Register a SQL popout and simulate it having OS focus (same workspace as SQL).
    const sqlPopout = fakeChildWindow()
    const sqlReg = windows.add(sqlPopout, { workspace: 'sql', popoutKind: 'panel' })
    cleanups.push(() => sqlReg.dispose())
    activeSpy.mockReturnValue(sqlPopout)

    await act(async () => {
      f.store.set({
        documents: [
          makeDoc('q-1', 'Query1.sql'),
          makeDoc('designer-1', 'Table1', { canPopOut: false }),
          makeDoc('designer-2', 'Table2', { canPopOut: false })
        ],
        activeId: 'designer-2'
      })
    })
    expect(focusSpy).toHaveBeenCalledTimes(1)
  })

  it('activates the main window\'s shown document on the first pointer press or key outside dialogs, never on focus or dialog input', async () => {
    const f = createAdapterFixture('sql', [makeDoc('q-1', 'SQLQuery1.sql'), makeDoc('q-2', 'SQLQuery2.sql'), makeDoc('q-3', 'SQLQuery3.sql')])
    const onPaneStateChanged = vi.fn()
    f.adapter.onPaneStateChanged = onPaneStateChanged
    const activations: { id: string; reveal?: boolean }[] = []
    const origActivate = f.adapter.activate
    f.adapter.activate = (id, options) => { activations.push({ id, reveal: options?.reveal }); origActivate(id, options) }
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    if (!windows.has(window)) windows.add(window)
    vi.spyOn(window, 'open').mockImplementation(() => fakeChildWindow())

    const controller = new EditorAreaController(f.workbench, f.adapter)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(WorkbenchEditorArea, { adapter: f.adapter, controller })
      }))
    })
    // Pop q-1 out to a query window, leaving q-2 and q-3 in main.
    await act(async () => { f.editorGroups.popOut('q-1') })
    const popId = controller.popoutCoordinator.records[0].id
    const shownMain = () => controller.paneFor(undefined)!.api.activePanel?.id
    expect(shownMain()).toBeTruthy()
    const mainDocId = shownMain()!

    const activatePopout = async () => {
      await act(async () => { controller.activateWindow(popId) })
      expect(f.store.getSnapshot().activeId).toBe('q-1')
    }

    // 1. Focus event alone in main does NOT steal activation from the popout (dialogs/scripts can move focus).
    await activatePopout()
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(f.store.getSnapshot().activeId).toBe('q-1')

    // 2. Pointer press and key inside an open modal dialog (or its backdrop) do NOT activate main's document.
    const backdrop = document.createElement('div')
    const modal = document.createElement('div')
    modal.setAttribute('aria-modal', 'true')
    const modalInput = document.createElement('input')
    modal.append(modalInput)
    backdrop.append(modal)
    document.body.append(backdrop)
    cleanups.push(() => backdrop.remove())
    await act(async () => {
      modalInput.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      modalInput.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 's', ctrlKey: true }))
    })
    expect(f.store.getSnapshot().activeId).toBe('q-1')
    backdrop.remove()

    // 3. Non-modal dialog (role="dialog" / role="alertdialog") does NOT steal activation either.
    const nonModal = document.createElement('div')
    nonModal.setAttribute('role', 'dialog')
    const dialogBtn = document.createElement('button')
    nonModal.append(dialogBtn)
    document.body.append(nonModal)
    cleanups.push(() => nonModal.remove())
    await act(async () => {
      dialogBtn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      dialogBtn.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }))
    })
    expect(f.store.getSnapshot().activeId).toBe('q-1')
    nonModal.remove()

    // 4. Clicking outside the editor (e.g. Object Explorer) in main activates main's shown document passively (reveal: false).
    const explorer = document.createElement('div')
    explorer.className = 'explorer-tree'
    document.body.append(explorer)
    cleanups.push(() => explorer.remove())
    activations.length = 0
    await act(async () => {
      explorer.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    })
    expect(f.store.getSnapshot().activeId).toBe(mainDocId)
    expect(activations).toEqual([{ id: mainDocId, reveal: false }])

    // 5. Subsequent inputs while main's shown document is already active are a no-op (no onPaneStateChanged churn).
    onPaneStateChanged.mockClear()
    await act(async () => {
      explorer.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      explorer.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }))
    })
    expect(onPaneStateChanged).not.toHaveBeenCalled()

    // 6. Bare modifier keys (Alt/Meta/Control/Shift) do NOT steal activation, while a real key press in main activates
    //    main's shown document BEFORE a later capture-phase keydown listener (KeybindingService).
    await activatePopout()
    await act(async () => {
      for (const key of ['Alt', 'Meta', 'Control', 'Shift']) {
        explorer.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key }))
      }
    })
    expect(f.store.getSnapshot().activeId).toBe('q-1')
    let activeDuringKeybinding: string | undefined
    const laterKeyListener = () => { activeDuringKeybinding = f.store.getSnapshot().activeId }
    window.addEventListener('keydown', laterKeyListener, true)
    cleanups.push(() => window.removeEventListener('keydown', laterKeyListener, true))
    await act(async () => {
      explorer.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 's', ctrlKey: true }))
    })
    expect(activeDuringKeybinding).toBe(mainDocId)
    expect(f.store.getSnapshot().activeId).toBe(mainDocId)

    // 7. Leaving this workspace via WorkspaceSwitcher (primary click on opposite tab, or unmodified ArrowRight/End/Enter/Space)
    //    does NOT steal activation; shortcuts (Ctrl+S) pressed even on the opposite tab after a canceled press DO activate.
    await activatePopout()
    const switcher = document.createElement('div')
    switcher.className = 'workspace-switcher'
    const sqlTab = document.createElement('button')
    sqlTab.id = 'workspace-tab-sql'
    sqlTab.setAttribute('role', 'tab')
    const ssisTab = document.createElement('button')
    ssisTab.id = 'workspace-tab-ssis'
    ssisTab.setAttribute('role', 'tab')
    switcher.append(sqlTab, ssisTab)
    document.body.append(switcher)
    cleanups.push(() => switcher.remove())
    await act(async () => {
      ssisTab.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      ssisTab.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }))
      ssisTab.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: ' ' }))
      sqlTab.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }))
      sqlTab.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'End' }))
    })
    expect(f.store.getSnapshot().activeId).toBe('q-1')
    // Shortcut pressed on #workspace-tab-ssis (e.g. after a canceled click left focus there), right-click on it,
    // click on switcher padding, and Home on #workspace-tab-sql all activate main's shown document passively.
    await act(async () => {
      ssisTab.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 's', ctrlKey: true }))
    })
    expect(f.store.getSnapshot().activeId).toBe(mainDocId)
    await activatePopout()
    await act(async () => { ssisTab.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 2 })) })
    expect(f.store.getSnapshot().activeId).toBe(mainDocId)
    await activatePopout()
    await act(async () => { switcher.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })) })
    expect(f.store.getSnapshot().activeId).toBe(mainDocId)
    await activatePopout()
    await act(async () => { sqlTab.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Home' })) })
    expect(f.store.getSnapshot().activeId).toBe(mainDocId)
    switcher.remove()

    // 8. When the opposite workspace is active in main, input in main does NOT activate this hidden workspace's document;
    //    switching back to SQL in the active main window immediately activates main's shown document passively.
    await activatePopout()
    await act(async () => { f.workbench.workspace.switchTo('ssis') })
    await act(async () => {
      explorer.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      explorer.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 's', ctrlKey: true }))
    })
    expect(f.store.getSnapshot().activeId).toBe('q-1')
    const activeWinSpy = vi.spyOn(windows, 'active').mockReturnValue(window)
    cleanups.push(() => activeWinSpy.mockRestore())
    activations.length = 0
    await act(async () => { f.workbench.workspace.switchTo('sql') })
    expect(f.store.getSnapshot().activeId).toBe(mainDocId)
    expect(activations).toEqual([{ id: mainDocId, reveal: false }])
    activeWinSpy.mockRestore()

    // 8b. activateMainWindow() (used before native macOS menu commands without prior renderer input) activates main's
    //     shown document passively when main is the active OS window, and stays a no-op while a popout is active.
    const popWin = controller.popoutCoordinator.records[0].window
    await activatePopout()
    const popActiveSpy = vi.spyOn(windows, 'active').mockReturnValue(popWin)
    cleanups.push(() => popActiveSpy.mockRestore())
    await act(async () => { f.editorGroups.activateMainWindow() })
    expect(f.store.getSnapshot().activeId).toBe('q-1')
    popActiveSpy.mockReturnValue(window)
    activations.length = 0
    await act(async () => { f.editorGroups.activateMainWindow() })
    expect(f.store.getSnapshot().activeId).toBe(mainDocId)
    expect(activations).toEqual([{ id: mainDocId, reveal: false }])
    popActiveSpy.mockRestore()

    // 9. A key press in the popout window activates the popout's shown document before a later keydown listener,
    //    unless a main-window [aria-modal="true"] dialog is open (main modals hold popouts too).
    const mainModal = document.createElement('div')
    mainModal.setAttribute('aria-modal', 'true')
    document.body.append(mainModal)
    cleanups.push(() => mainModal.remove())
    await act(async () => {
      popWin.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'F6' }))
    })
    expect(f.store.getSnapshot().activeId).toBe(mainDocId)
    mainModal.remove()

    let activeDuringPopKey: string | undefined
    const laterPopKey = () => { activeDuringPopKey = f.store.getSnapshot().activeId }
    popWin.addEventListener('keydown', laterPopKey, true)
    cleanups.push(() => popWin.removeEventListener('keydown', laterPopKey, true))
    await act(async () => {
      popWin.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'F6' }))
    })
    expect(activeDuringPopKey).toBe('q-1')
    expect(f.store.getSnapshot().activeId).toBe('q-1')

    // 10. Split groups in main: primary click in Group 2 activates Group 2 directly (normal reveal); right-click or
    //     .tab-close in Group 2 keeps Group 1 as main's active group.
    await act(async () => { f.editorGroups.split('q-3', 'right') })
    const mainPane = controller.paneFor(undefined)!
    expect(mainPane.api.groups).toHaveLength(2)
    const group1 = mainPane.api.groups.find(g => g.panels.some(p => p.id === 'q-2'))!
    const group2 = mainPane.api.groups.find(g => g.panels.some(p => p.id === 'q-3'))!
    await act(async () => { group1.api.setActive() })
    expect(shownMain()).toBe('q-2')
    await activatePopout()
    const g2Close = group2.element.querySelector<HTMLElement>('.tab-close')!
    await act(async () => {
      g2Close.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    })
    expect(f.store.getSnapshot().activeId).toBe('q-2')
    expect(mainPane.api.activeGroup).toBe(group1)

    await activatePopout()
    await act(async () => {
      group2.element.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 2 }))
    })
    expect(f.store.getSnapshot().activeId).toBe('q-2')
    expect(mainPane.api.activeGroup).toBe(group1)

    await activatePopout()
    activations.length = 0
    const g2Content = group2.element.querySelector<HTMLElement>('.content-container') ?? group2.element
    await act(async () => {
      g2Content.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    })
    expect(f.store.getSnapshot().activeId).toBe('q-3')
    expect(mainPane.api.activeGroup).toBe(group2)
    expect(activations).toEqual([{ id: 'q-3', reveal: undefined }])

    // 11. Adapter keepsActiveDocument() (SSIS Variables, Properties, Column Lineage panes) keeps the popped-out
    //     document active on both pointer/key input and activateMainWindow() while focus is inside the follower pane.
    const followerPane = document.createElement('section')
    followerPane.setAttribute('data-follower-pane', '')
    const followerInput = document.createElement('input')
    followerPane.append(followerInput)
    document.body.append(followerPane)
    cleanups.push(() => followerPane.remove())
    const adapterWithKeep = f.adapter as TabDocumentAdapter & { keepsActiveDocument?: (target: Element) => boolean }
    adapterWithKeep.keepsActiveDocument = target => !!target.closest('[data-follower-pane]')
    cleanups.push(() => { adapterWithKeep.keepsActiveDocument = undefined })
    await activatePopout()
    await act(async () => {
      followerInput.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      followerInput.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 's', ctrlKey: true }))
    })
    expect(f.store.getSnapshot().activeId).toBe('q-1')
    followerInput.focus()
    const mainActiveSpy = vi.spyOn(windows, 'active').mockReturnValue(window)
    cleanups.push(() => mainActiveSpy.mockRestore())
    await act(async () => { f.editorGroups.activateMainWindow() })
    expect(f.store.getSnapshot().activeId).toBe('q-1')
    // Main's shown document and tab-scoped join still report Main's split groups while the popped-out document is active.
    expect(f.editorGroups.mainShownDocument()).toBe('q-3')
    expect(f.editorGroups.canJoin()).toBe(false)
    expect(f.editorGroups.canJoin('q-3')).toBe(true)
    // Forced activation (used by Window > Split / Join commands) switches to Main's shown document even if focus was in a follower pane.
    await act(async () => { f.editorGroups.activateMainWindow({ force: true }) })
    expect(f.store.getSnapshot().activeId).toBe('q-3')
    // Joining with Main's shown tabId while the popped-out document is active merges Main's split groups, making Main splittable again.
    await activatePopout()
    await act(async () => { f.editorGroups.join('q-3') })
    expect(mainPane.api.groups).toHaveLength(1)
    expect(f.editorGroups.canSplit('q-1')).toBe(false)
    expect(f.editorGroups.canSplit('q-3')).toBe(true)
    mainActiveSpy.mockRestore()
    await act(async () => {
      explorer.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    })
    expect(f.store.getSnapshot().activeId).toBe('q-3')
    followerPane.remove()

    // 12. With 0 open tabs in main (all popped out), input in main is a safe no-op leaving the popout active.
    await act(async () => { f.editorGroups.moveToWindow('q-2', popId); f.editorGroups.moveToWindow('q-3', popId) })
    expect(mainPane.api.activePanel).toBeUndefined()
    expect(f.store.getSnapshot().activeId).toBe('q-3')
    await act(async () => {
      explorer.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      explorer.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 's', ctrlKey: true }))
    })
    expect(f.store.getSnapshot().activeId).toBe('q-3')
  })

  it('keeps editor popout x/y in screen DIPs and scales only width/height under 120% zoom', () => {
    const previousVaria = (window as unknown as { varia?: unknown }).varia
    const prevScreenX = Object.getOwnPropertyDescriptor(window, 'screenX')
    const prevScreenY = Object.getOwnPropertyDescriptor(window, 'screenY')
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1.2 }
    Object.defineProperty(window, 'screenX', { value: 2000, configurable: true })
    Object.defineProperty(window, 'screenY', { value: 100, configurable: true })
    const source = document.createElement('div')
    document.body.append(source)
    cleanups.push(() => {
      source.remove()
      ;(window as unknown as { varia?: unknown }).varia = previousVaria
      if (prevScreenX) Object.defineProperty(window, 'screenX', prevScreenX)
      if (prevScreenY) Object.defineProperty(window, 'screenY', prevScreenY)
    })
    vi.spyOn(source, 'getBoundingClientRect').mockReturnValue({ x: 50, y: 80, width: 700, height: 500, top: 80, left: 50, right: 750, bottom: 580, toJSON: () => ({}) })
    const prevScreen = Object.getOwnPropertyDescriptor(window, 'screen')
    Object.defineProperty(window, 'screen', { value: { availLeft: 1920, availTop: 0, availWidth: 2560, availHeight: 1440 }, configurable: true })
    cleanups.push(() => { if (prevScreen) Object.defineProperty(window, 'screen', prevScreen) })

    // screenX (2000) + box.x (50) * 1.2 + 28 = 2088; screenY (100) + box.y (80) * 1.2 + 28 = 224; CSS size stays 700x500.
    expect(popoutBounds(source)).toEqual({ x: 2088, y: 224, width: 700, height: 500 })
    // Tear-off at screen-DIP point (2400, 300) subtracts 80x16 DIPs directly without dividing by zoom.
    expect(popoutBoundsAt(source, { x: 2400, y: 300 })).toEqual({ x: 2320, y: 284, width: 700, height: 500 })

    // openEditorPopoutWindow retryWithNudge nudges in screen DIPs (24, grabHeight+24, grabWidth) without dividing by zoom.
    const childDoc = document.implementation.createHTMLDocument('')
    const fakeWin = {
      document: childDoc,
      closed: false,
      innerWidth: 700,
      innerHeight: 500,
      screenX: 2320,
      screenY: 308,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      close: vi.fn()
    } as unknown as Window
    let attempt = 0
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => (++attempt === 1 ? null : fakeWin))
    const opened = openEditorPopoutWindow({
      id: 'w-nudge',
      name: `varia-editor-${crypto.randomUUID()}`,
      initialTitle: 'Nudge',
      workspace: 'sql',
      openRect: { x: 2320, y: 284, width: 700, height: 500 },
      retryWithNudge: { sourceRoot: source },
      attachWindow: () => ({ dispose: vi.fn() })
    })
    expect(opened).toBeDefined()
    expect(openSpy.mock.calls[0]?.[2]).toBe('left=2320,top=284,width=700,height=500')
    expect(openSpy.mock.calls[1]?.[2]).toBe('left=2320,top=308,width=700,height=500')
    expect(opened!.finalRect).toEqual({ x: 2320, y: 308, width: 700, height: 500 })
    opened!.frame.dispose()
    opened!.status.dispose()
    openSpy.mockRestore()
  })

  it('keeps popOutIds and openRestoredPopout x/y in screen DIPs across zoom 1.2 and zoom 0.8', async () => {
    const f = createAdapterFixture('sql', [makeDoc('q1', 'SQLQuery1.sql'), makeDoc('q2', 'SQLQuery2.sql')])
    cleanups.push(() => { f.editorGroups.dispose(); f.fx.dispose() })
    if (!windows.has(window)) windows.add(window)
    const previousVaria = (window as unknown as { varia?: unknown }).varia
    cleanups.push(() => { ;(window as unknown as { varia?: unknown }).varia = previousVaria })

    const controller = new EditorAreaController(f.workbench, f.adapter)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f.workbench,
        children: createElement(WorkbenchEditorArea, { adapter: f.adapter, controller })
      }))
    })

    // Tear off at screen-DIP (2400, 300) at 120% zoom: dipBounds keeps x/y unscaled (2320, 284) and scales only width/height.
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1.2 }
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => fakeChildWindow())
    await act(async () => { f.editorGroups.popOut('q2', { at: { x: 2400, y: 300 } }) })
    const torn = controller.popoutCoordinator.records[0]
    expect(torn).toBeDefined()
    expect(torn.bounds.x).toBe(2320)
    expect(torn.bounds.y).toBe(284)
    expect(openSpy.mock.calls[0]?.[2]).toMatch(/^left=2320,top=284,width=\d+,height=\d+$/)
    await act(async () => { controller.popoutCoordinator.resetForRestore() })

    // Restore saved screen-DIP bounds at 120% zoom and at 80% zoom: x/y pass straight through without zoom division.
    for (const [zoom, expectedW, expectedH] of [[1.2, 800, 500], [0.8, 1200, 750]] as const) {
      ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => zoom }
      openSpy.mockClear()
      openSpy.mockImplementation(() => fakeChildWindow())
      const ok = controller.popoutCoordinator.openRestoredPopout({
        id: `restored-${zoom}`,
        bounds: { x: -1200, y: 140, width: 960, height: 600 },
        documents: ['q2'],
        active: 'q2',
        json: { grid: { root: { type: 'branch', data: [{ type: 'leaf', data: { id: '1', views: ['q2'], activeView: 'q2' }, size: 600 }], size: 600 }, width: 800, height: 600, orientation: 'HORIZONTAL' as never }, panels: {}, activeGroup: '1' }
      }, false)
      expect(ok).toBe(true)
      expect(openSpy.mock.calls[0]?.[2]).toBe(`left=-1200,top=140,width=${expectedW},height=${expectedH}`)
      await act(async () => { controller.popoutCoordinator.resetForRestore() })
    }

    // A window near its 420x280 DIP minimum reopens as it was, and pixels gained while opening are not saved.
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1.2 }
    openSpy.mockClear()
    const small = fakeChildWindow()
    Object.assign(small, { innerWidth: 379, innerHeight: 272, outerWidth: 471, outerHeight: 365 })
    openSpy.mockImplementation(() => small)
    const bounds = { x: 100, y: 140, width: 450, height: 300 }
    const json = { grid: { root: { type: 'branch' as const, data: [{ type: 'leaf' as const, data: { id: '1', views: ['q2'], activeView: 'q2' }, size: 600 }], size: 600 }, width: 800, height: 600, orientation: 'HORIZONTAL' as never }, panels: {}, activeGroup: '1' }
    expect(controller.popoutCoordinator.openRestoredPopout({ id: 'restored-small', bounds, documents: ['q2'], active: 'q2', json }, false)).toBe(true)
    expect(openSpy.mock.calls[0]?.[2]).toBe('left=100,top=140,width=375,height=250')
    controller.popoutCoordinator.pollPopouts()
    expect(controller.popoutCoordinator.records[0].bounds).toMatchObject({ width: 450, height: 300 })
    await act(async () => { controller.popoutCoordinator.resetForRestore() })
  })
})
