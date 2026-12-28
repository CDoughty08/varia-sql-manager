// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement, StrictMode, type RefObject } from 'react'
import { createRoot } from 'react-dom/client'
import type { DockviewApi } from 'dockview-react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultSsisLayout, emptySsisLayoutState, isSsisPopoutPane, mergeHiddenSsisPopoutLayout, parseSsisLayout, ssisDockReference, ssisHidesHeader, ssisPaneIds, ssisPaneTitles, withoutSsisHeaderState, type SsisLayoutState, type SsisPaneId, type SsisPopoutPaneId, type SsisWorkspaceLayout } from '../src/shared/ssis-studio/layouts'
import { windowCloseContribution, type LayoutCloseHost } from '../src/renderer/src/contributions/shell'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import DockShell, { type WorkspaceShellHandle } from '../src/renderer/src/dock/DockShell'
import { DockPopoutManager } from '../src/renderer/src/dock/DockPopoutManager'
import { paneDrag, paneDragType } from '../src/renderer/src/popouts/drag'
import { ColumnLineageStore } from '../src/renderer/src/ssis-studio/properties/column-lineage-store'
import { useDataFlowLineagePane, type DataFlowLineagePane } from '../src/renderer/src/ssis-studio/properties/useDataFlowLineagePane'
import { workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  paneDrag.end()
  while (cleanups.length) cleanups.pop()!()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

async function flushMicrotasks() {
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

function mountSsisDockShell(options?: {
  strict?: boolean
  beforeClose?: (id: SsisPaneId) => boolean | Promise<boolean>
  allowPopout?: boolean
  initialLayout?: SsisWorkspaceLayout | null
  saved?: readonly { id: string; name: string; layout: SsisWorkspaceLayout }[]
}) {
  const f = Object.assign(workbenchFixture(), {
    theme: new SnapshotStore({ active: { id: 'varia-dark', type: 'dark' as const } }),
    attachWindow: vi.fn(() => ({ dispose: vi.fn() }))
  })
  cleanups.push(f.dispose)
  const saveLayouts = vi.fn(async () => ({ ok: true as const, value: undefined }))
  const loadLayouts = vi.fn(async () => ({
    ok: true as const,
    value: { state: { version: 1 as const, current: options?.initialLayout ?? null, saved: [...(options?.saved ?? [])] } }
  }))

  const handleRef: RefObject<WorkspaceShellHandle<SsisPaneId> | null> = { current: null }
  const host = document.body.appendChild(document.createElement('div'))
  host.style.width = '1280px'
  host.style.height = '800px'
  const root = createRoot(host)
  let unmounted = false
  const unmount = () => {
    if (unmounted) return
    unmounted = true
    act(() => root.unmount())
    host.remove()
  }
  cleanups.push(unmount)

  act(() => {
    const shell = createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(DockShell<SsisPaneId, SsisPopoutPaneId, SsisWorkspaceLayout, SsisLayoutState>, {
        ref: handleRef,
        workspace: 'ssis',
        rootClass: 'ssis-studio-shell dock-shell',
        dockClassName: 'dock-workbench ssis-outer-dock',
        paneIds: ssisPaneIds,
        paneTitles: ssisPaneTitles,
        canPopOut: (id): id is SsisPopoutPaneId => !!options?.allowPopout && isSsisPopoutPane(id),
        emptyActionLabel: 'Open Solution Explorer',
        emptyActionPane: 'solutionExplorer',
        layoutManagerTitle: 'SSIS Studio layouts',
        layoutManagerPlaceholder: 'e.g. Package debugging',
        panes: {
          solutionExplorer: createElement('div', { 'data-testid': 'se' }, 'Solution Explorer'),
          editor: createElement('div', { className: 'ssis-inner-dock', 'data-testid': 'ed' }, 'SSIS Editor'),
          variables: createElement('div', { 'data-testid': 'vars' }, 'Variables'),
          search: createElement('div', { 'data-testid': 'search' }, 'Search'),
          properties: createElement('div', { 'data-testid': 'props' }, 'Properties'),
          columnLineage: createElement('div', { 'data-testid': 'lineage' }, 'Column Lineage')
        },
        emptyState: emptySsisLayoutState,
        defaultLayout: defaultSsisLayout,
        parseLayout: parseSsisLayout,
        withoutHeaderState: withoutSsisHeaderState,
        mergeHiddenPopoutLayout: mergeHiddenSsisPopoutLayout,
        hidesHeader: ssisHidesHeader,
        dockReference: ssisDockReference,
        loadLayouts,
        saveLayouts,
        importLayout: async () => ({ ok: true as const, value: null }),
        exportLayout: async () => ({ ok: true as const, value: false }),
        panelDefaults: (id, api) => ({
          minimumWidth: id === 'editor' ? 320 : 200,
          minimumHeight: id === 'editor' ? 180 : 160,
          initialWidth: id === 'solutionExplorer' ? 278 : undefined,
          initialHeight: id === 'variables' || id === 'search' ? 240 : undefined,
          position: api.getPanel('editor')
            ? { referencePanel: 'editor', direction: id === 'solutionExplorer' ? 'left' : 'below' }
            : undefined
        }),
        beforeClose: options?.beforeClose,
        onPublishVisibility: (_api, { showing, location }) => {
          const each = <T,>(read: (id: SsisPaneId) => T) => Object.fromEntries(ssisPaneIds.map(id => [id, read(id)])) as Record<SsisPaneId, T>
          f.ssisPanes.set(each(showing), each(location))
        }
      })
    })
    root.render(options?.strict ? createElement(StrictMode, null, shell) : shell)
  })
  return { f, host, handleRef, loadLayouts, saveLayouts, unmount }
}

/** Nothing is laid out here: each docked group is where the sizes in the dock put it now, and all else is the whole dock. */
function placePanels(api: DockviewApi) {
  type Node = ReturnType<DockviewApi['toJSON']>['grid']['root']
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const dock = new DOMRect(0, 0, api.width, api.height), wanted = api.groups.find(group => group.element === this)
    if (!wanted) return dock
    const { root, orientation } = api.toJSON().grid
    let found = dock
    const place = (node: Node, x: number, y: number, across: boolean): { width: number; height: number } => {
      if (node.type === 'leaf') {
        const group = api.groups.find(({ id }) => id === (node.data as { id: string }).id)!, { width, height } = group.api
        if (group === wanted) found = new DOMRect(x, y, width, height)
        return { width, height }
      }
      let along = 0, size = { width: 0, height: 0 }
      for (const child of node.data as Node[]) {
        size = place(child, across ? x + along : x, across ? y : y + along, !across)
        along += across ? size.width : size.height
      }
      return across ? { width: along, height: size.height } : { width: size.width, height: along }
    }
    place(root, 0, 0, orientation === 'HORIZONTAL')
    return found
  })
}

describe('DockShell shared outer dock', () => {
  it('finishes loading in Strict Mode and releases the dock on real unmount', async () => {
    const first = mountSsisDockShell({ strict: true })
    await flushMicrotasks()
    expect(first.loadLayouts).toHaveBeenCalledOnce()
    const handle = first.handleRef.current!
    expect(handle.location('editor')).toBe('grid')
    const api = handle.getApi()
    expect(api).toBeTruthy()
    first.unmount()
    expect(handle.getApi()).toBeNull()
    const second = mountSsisDockShell({ strict: true })
    await flushMicrotasks()
    expect(second.handleRef.current?.getApi()).not.toBe(api)
    expect(second.handleRef.current?.location('editor')).toBe('grid')
  })

  describe('the layout dialog', () => {
    const saved = ['First', 'Second'].map(name => ({ id: crypto.randomUUID(), name, layout: defaultSsisLayout(1280, 800) }))
    const field = () => document.body.querySelector<HTMLInputElement>('#layout-name')!
    const list = () => document.body.querySelector<HTMLSelectElement>('#saved-layout')!
    const primary = () => [...document.body.querySelectorAll('.layout-dialog .ui-button.primary')].map(button => button.textContent)
    const notice = () => document.body.querySelector('.layout-dialog [role="status"]')?.textContent
    const type = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value)
      field().dispatchEvent(new Event('input', { bubbles: true }))
    })
    const choose = (id: string) => act(() => { list().value = id; list().dispatchEvent(new Event('change', { bubbles: true })) })
    async function open(mode: 'save' | 'load', layouts = saved) {
      const mounted = mountSsisDockShell({ saved: layouts })
      await flushMicrotasks()
      act(() => { mounted.handleRef.current?.manage(mode) })
      return mounted
    }

    it('saves: starts in the name, saves with Enter and keeps the keyboard there', async () => {
      const { saveLayouts } = await open('save')
      expect(document.activeElement).toBe(field())
      expect(field().value).toBe('')
      expect(primary()).toEqual(['Save layout'])
      type('First')
      expect(document.body.querySelector('#layout-replaces')?.textContent).toContain('replaces')
      type('Third')
      expect(document.body.querySelector('#layout-replaces')?.textContent).toBe('')
      saveLayouts.mockClear()
      await act(async () => { field().form!.requestSubmit() })
      await flushMicrotasks()
      expect(saveLayouts).toHaveBeenCalled()
      expect(notice()).toBe('Layout saved.')
      expect(document.activeElement).toBe(field())
      // Choosing a layout to replace fills its name in.
      choose(saved[1].id)
      expect(field().value).toBe('Second')
    })

    it('loads: starts in the list with no name filled in, and loads with Enter', async () => {
      await open('load')
      expect(document.activeElement).toBe(list())
      expect(list().value).toBe(saved[0].id)
      expect(primary()).toEqual(['Load layout'])
      choose(saved[1].id)
      expect(field().value).toBe('')
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      await act(async () => { list().dispatchEvent(enter) })
      await flushMicrotasks()
      expect(enter.defaultPrevented).toBe(true)
      expect(notice()).toBe('Layout loaded.')
      expect(document.activeElement).toBe(list())
    })

    it('starts at Import when there is nothing to load, and says how panels move', async () => {
      await open('load', [])
      expect(document.activeElement?.textContent).toBe('Import layout…')
      expect(document.body.querySelector('.layout-dialog')?.textContent).toContain('Panel Tabs')
      expect(document.body.querySelector('.layout-dialog')?.textContent).not.toContain('headers')
    })
  })

  it('fits its panels into a window narrower than their least widths, and saves and gives back the widths they had', async () => {
    const observed = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class { constructor(private readonly callback: () => void) {} observe(element: Element) { observed.set(element, this.callback) } unobserve() {} disconnect() {} })
    cleanups.push(() => vi.unstubAllGlobals())
    const { host, handleRef, saveLayouts } = mountSsisDockShell()
    await flushMicrotasks()
    const dock = handleRef.current!, api = dock.getApi()!, shell = host.querySelector('.ssis-studio-shell')!
    const widths = () => ['solutionExplorer', 'editor', 'properties'].flatMap(id => api.getPanel(id)?.group.api.width ?? []), all = () => widths().reduce((sum, width) => sum + width, 0)
    api.layout(1440, 800)
    dock.reset()
    await flushMicrotasks()
    const own = widths()
    expect([own.length, all()]).toEqual([3, 1440])
    const resize = (width: number) => {
      Object.defineProperty(shell, 'clientWidth', { configurable: true, value: width })
      act(() => observed.get(shell)!())
    }
    resize(711)
    expect([api.width, all()]).toEqual([711, 711])
    await dock.flush()
    const saved = (saveLayouts.mock.calls.at(-1) as unknown as [SsisLayoutState])[0].current!.grid
    expect((saved.root.data as { data: { initialWidth?: number } }[]).map(({ data }) => data.initialWidth)).toEqual([own[0], undefined, own[2]])
    expect(saved.width).toBe(711)
    resize(1440)
    expect(widths()).toEqual(own)
    // Without Properties the others fit, each with its own least width again.
    resize(711)
    const least = () => ['solutionExplorer', 'editor'].map(id => api.getPanel(id)!.group.minimumWidth)
    expect(least()).toEqual([182, 291])
    dock.forceClose('properties')
    await flushMicrotasks()
    expect([least(), all()]).toEqual([[200, 320], 711])
    resize(1440)
    expect(widths()).toEqual([own[0], 1440 - own[0]])
    // Closed or reopened while narrow, a panel still has its own width once there is room.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1440)
    dock.reset()
    placePanels(api)
    for (const reopenAt of [1440, 868, 711]) {
      resize(868)
      await flushMicrotasks()
      expect(widths()[2]).toBeLessThan(own[2]!)
      dock.forceClose('properties')
      await flushMicrotasks()
      resize(reopenAt)
      await flushMicrotasks()
      act(() => dock.reveal('properties'))
      await flushMicrotasks()
      expect([reopenAt, all()]).toEqual([reopenAt, reopenAt])
      resize(1440)
      await flushMicrotasks()
      expect([reopenAt, widths()]).toEqual([reopenAt, own])
    }
    dock.forceClose('properties')
    await flushMicrotasks()
    // A layout loaded into a narrow window fits at once.
    api.layout(500, 800)
    dock.reset()
    expect([widths().length, all()]).toEqual([2, 500])
  })

  it('uncovers the outer editor when a sibling was maximized before reveal', async () => {
    const { handleRef } = mountSsisDockShell()
    await flushMicrotasks()
    const dock = handleRef.current!, api = dock.getApi()!
    act(() => { api.getPanel('solutionExplorer')!.group.api.maximize() })
    expect(api.hasMaximizedGroup()).toBe(true)
    act(() => { dock.reveal('editor') })
    expect(api.hasMaximizedGroup()).toBe(false)
    expect(api.activePanel?.id).toBe('editor')
    expect(api.getPanel('editor')!.group.api.isVisible).toBe(true)
  })

  it('reveals, tabs, closes, and resets SSIS outer panes while tracking ssisPanes visibility', async () => {
    const { f, host, handleRef } = mountSsisDockShell()
    await flushMicrotasks()

    expect(host.querySelector('.ssis-studio-shell.dock-shell')).not.toBeNull()
    expect(handleRef.current?.location('solutionExplorer')).toBe('grid')
    expect(handleRef.current?.location('editor')).toBe('grid')
    expect(handleRef.current?.location('variables')).toBe('closed')
    expect(handleRef.current?.location('search')).toBe('closed')
    expect(f.ssisPanes.location('solutionExplorer')).toBe('grid')

    act(() => { handleRef.current?.reveal('variables') })
    expect(handleRef.current?.location('variables')).toBe('grid')
    expect(f.ssisPanes.location('variables')).toBe('grid')

    act(() => { handleRef.current?.reveal('search') })
    expect(handleRef.current?.location('search')).toBe('grid')

    act(() => { handleRef.current?.close('solutionExplorer') })
    expect(handleRef.current?.location('solutionExplorer')).toBe('closed')

    act(() => { handleRef.current?.reset() })
    expect(handleRef.current?.location('solutionExplorer')).toBe('grid')
    expect(handleRef.current?.location('editor')).toBe('grid')
    expect(handleRef.current?.location('variables')).toBe('closed')
    expect(handleRef.current?.location('search')).toBe('closed')
  })

  it('guards close(), PaneTab closeActionOverride, PopoutFrame close, and reset()/apply() with async re-entrancy-guarded beforeClose', async () => {
    const gate = deferred<boolean>()
    const beforeClose = vi.fn(() => gate.promise)
    const { host, handleRef } = mountSsisDockShell({ beforeClose })
    await flushMicrotasks()

    act(() => { handleRef.current?.reveal('variables') })
    expect(handleRef.current?.location('variables')).toBe('grid')

    // 1. Rapid double close() invokes beforeClose only once while in-flight; cancel keeps pane open.
    act(() => {
      handleRef.current?.close('variables')
      handleRef.current?.close('variables')
    })
    expect(beforeClose).toHaveBeenCalledTimes(1)
    expect(beforeClose).toHaveBeenCalledWith('variables')

    await act(async () => { gate.resolve(false); await Promise.resolve() })
    await flushMicrotasks()
    expect(handleRef.current?.location('variables')).toBe('grid')

    // 2. reset() invokes beforeClose for dropped open pane ('variables'); cancel keeps layout intact, confirm resets.
    beforeClose.mockReset()
    beforeClose.mockResolvedValueOnce(false)
    act(() => { handleRef.current?.reset() })
    await flushMicrotasks()
    expect(beforeClose).toHaveBeenCalledWith('variables')
    expect(handleRef.current?.location('variables')).toBe('grid')

    // 3. PaneTab close button invokes beforeClose; confirming closes the pane.
    beforeClose.mockReset()
    beforeClose.mockResolvedValueOnce(true)
    const closeTabBtn = host.querySelector<HTMLButtonElement>('[data-pane-tab="variables"] button')
    expect(closeTabBtn).not.toBeNull()
    act(() => { closeTabBtn!.click() })
    await flushMicrotasks()
    expect(beforeClose).toHaveBeenCalledWith('variables')
    expect(handleRef.current?.location('variables')).toBe('closed')

    // 4. Reopen variables and confirm reset() now drops variables when beforeClose resolves true.
    act(() => { handleRef.current?.reveal('variables') })
    expect(handleRef.current?.location('variables')).toBe('grid')
    beforeClose.mockReset()
    beforeClose.mockResolvedValueOnce(true)
    act(() => { handleRef.current?.reset() })
    await flushMicrotasks()
    expect(beforeClose).toHaveBeenCalledWith('variables')
    expect(handleRef.current?.location('variables')).toBe('closed')
  })

  it('guards PopoutFrame tab close through beforeClose when a pane is popped out', async () => {
    const childDoc = document.implementation.createHTMLDocument('Popout')
    let isClosed = false
    const childWin = {
      document: childDoc,
      get closed() { return isClosed },
      innerWidth: 600,
      innerHeight: 400,
      screenX: 100,
      screenY: 100,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      close: vi.fn(() => { isClosed = true }),
      focus: vi.fn()
    } as unknown as Window
    Object.defineProperty(childDoc, 'defaultView', { value: childWin, configurable: true })
    vi.spyOn(window, 'open').mockReturnValue(childWin)

    const beforeClose = vi.fn<(_id: SsisPaneId) => Promise<boolean>>(async () => false)
    const { handleRef } = mountSsisDockShell({ beforeClose, allowPopout: true })
    await flushMicrotasks()

    act(() => { handleRef.current?.reveal('variables') })
    act(() => { handleRef.current?.moveToWindow('variables') })
    expect(handleRef.current?.location('variables')).toBe('window')
    expect(childDoc.querySelector('button[aria-label="Move back into main window"] [data-icon]')?.getAttribute('data-icon')).toBe('window-return')

    const popoutCloseBtn = childDoc.querySelector<HTMLButtonElement>('.popout-tab-close')
    expect(popoutCloseBtn).not.toBeNull()
    act(() => { popoutCloseBtn!.click() })
    await flushMicrotasks()
    expect(beforeClose).toHaveBeenCalledWith('variables')
    expect(handleRef.current?.location('variables')).toBe('window')

    beforeClose.mockResolvedValueOnce(true)
    act(() => { popoutCloseBtn!.click() })
    await flushMicrotasks()
    expect(handleRef.current?.location('variables')).toBe('closed')
  })

  it('leaves every panel its size when a panel cannot move into a window of its own', async () => {
    const { handleRef } = mountSsisDockShell({ allowPopout: true })
    await flushMicrotasks()
    const dock = handleRef.current!, api = dock.getApi()!
    act(() => { api.layout(1440, 800); dock.reset(); dock.reveal('variables') })
    const sizes = () => Object.fromEntries(api.panels.map(({ id, group }) => [id, [group.api.width, group.api.height]]).sort())
    const before = sizes()
    expect(before).toMatchObject({ solutionExplorer: [278, 800], variables: [830, 240], properties: [332, 800] })
    placePanels(api)
    // The editor never leaves the main window, so nothing closes.
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    act(() => { dock.moveToWindow('editor') })
    expect([open.mock.calls.length, sizes()]).toEqual([0, before])
    // The system refuses the window: the panel docks again where it was.
    for (const id of ['solutionExplorer', 'variables', 'properties'] as const) {
      act(() => { dock.moveToWindow(id) })
      expect([id, dock.location(id), sizes()]).toEqual([id, 'grid', before])
    }
    expect(open).toHaveBeenCalledTimes(3)
  })

  it.each<[string, (dock: WorkspaceShellHandle<SsisPaneId>) => void, Partial<Record<SsisPaneId, readonly unknown[]>>]>([
    ['closes', dock => dock.close('solutionExplorer'), { editor: [1108, 560], variables: [1108, 240], properties: [332, 800] }],
    ['tabs with another', dock => dock.tabWith('solutionExplorer', 'properties'), { editor: [1108, 560], variables: [1108, 240], properties: [332, 800], solutionExplorer: [332, 800] }],
    ['docks elsewhere', dock => dock.dockAt('solutionExplorer', 'right'), { editor: [830, 560], variables: [1108, 240], properties: [332, 800], solutionExplorer: [278, 560] }]
  ])('leaves the other panels their sizes when one %s', async (_change, change, expected) => {
    const { handleRef } = mountSsisDockShell()
    await flushMicrotasks()
    const dock = handleRef.current!, api = dock.getApi()!
    const sizes = () => Object.fromEntries(api.panels.map(({ id, group }) => [id, [group.api.width, group.api.height]]))
    act(() => { api.layout(1440, 800); dock.reset(); dock.reveal('variables') })
    expect(sizes()).toEqual({ solutionExplorer: [278, 800], editor: [830, 560], variables: [830, 240], properties: [332, 800] })
    placePanels(api)
    act(() => { change(dock) })
    expect(sizes()).toEqual(expected)
  })

  it.each<[string, (dock: WorkspaceShellHandle<SsisPaneId>) => void]>([
    ['docks on the other side', dock => dock.dockAt('solutionExplorer', 'right')],
    ['was tabbed with another', dock => { dock.tabWith('solutionExplorer', 'properties'); dock.dockAt('solutionExplorer', 'left') }],
    ['was left alone and closed', dock => {
      for (const id of ['properties', 'variables', 'editor', 'solutionExplorer'] as const) dock.close(id)
      dock.reveal('editor')
      dock.reveal('solutionExplorer')
    }]
  ])('gives a panel the width its divider was dragged to when it %s', async (_change, change) => {
    const { handleRef } = mountSsisDockShell()
    await flushMicrotasks()
    const dock = handleRef.current!, api = dock.getApi()!, width = () => api.getPanel('solutionExplorer')!.group.api.width
    act(() => { api.layout(1440, 800); dock.reset(); dock.reveal('variables') })
    placePanels(api)
    // Not its default, which a panel whose width was lost would get.
    act(() => { api.getPanel('solutionExplorer')!.group.api.setSize({ width: 400 }) })
    expect(width()).toBe(400)
    act(() => { change(dock) })
    expect(width()).toBe(400)
  })

  it('scopes paneDrag by workspace and disables pointer events on nested docks while .dock-dragging', () => {
    const types: string[] = []
    const transfer = {
      effectAllowed: '',
      types,
      setData: (type: string) => { if (!types.includes(type)) types.push(type) }
    } as unknown as DataTransfer

    paneDrag.start('explorer', transfer, 'sql')
    expect(types).toContain(paneDragType)
    expect(paneDrag.carried(transfer, 'sql')).toBe('explorer')
    expect(paneDrag.carried(transfer, 'ssis')).toBeUndefined()

    paneDrag.start('variables', transfer, 'ssis')
    expect(paneDrag.carried(transfer, 'ssis')).toBe('variables')
    expect(paneDrag.carried(transfer, 'sql')).toBeUndefined()
    paneDrag.end()
    expect(paneDrag.carried(transfer, 'ssis')).toBeUndefined()

    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toContain('.dock-shell.dock-dragging .editor-groups-root')
    expect(css).toContain('.dock-shell.dock-dragging .ssis-inner-dock')
  })

  it('flushes all attached LayoutCloseHosts in parallel and cancels all of them if window.close aborts', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const hosts = new Set<LayoutCloseHost>()
    const composite: LayoutCloseHost = {
      flushLayout: async () => { await Promise.allSettled([...hosts].map(h => h.flushLayout())) },
      layoutCloseCancelled: () => { for (const h of [...hosts]) h.layoutCloseCancelled() }
    }
    const sqlHost: LayoutCloseHost = { flushLayout: vi.fn(async () => { throw new Error('disk full') }), layoutCloseCancelled: vi.fn() }
    const ssisHost: LayoutCloseHost = { flushLayout: vi.fn(async () => {}), layoutCloseCancelled: vi.fn() }
    hosts.add(sqlHost)
    hosts.add(ssisHost)

    // Register window.close on a fresh command service using the fixture's files (stubbing closeWindow to simulate cancel).
    const files = {
      exiting: false,
      closeWindow: vi.fn(async (beforeClose: () => Promise<void>) => { await beforeClose() })
    }
    const commands = new Map<string, { run: () => Promise<void> }>()
    const reg = windowCloseContribution({
      commands: { register: (id: string, handler: { run: () => Promise<void> }) => { commands.set(id, handler); return { dispose: () => { commands.delete(id) } } } } as unknown as Workbench['commands'],
      files: files as unknown as Workbench['files'],
      longRuns: { closeRefusal: () => undefined } as unknown as Workbench['longRuns'],
      startupReconnect: { beginManual: () => ({ dispose: vi.fn() }), whenActiveSettled: async () => {} } as unknown as Workbench['startupReconnect']
    }, () => composite)
    cleanups.push(() => reg.dispose())

    await commands.get('window.close')!.run()
    expect(sqlHost.flushLayout).toHaveBeenCalledTimes(1)
    expect(ssisHost.flushLayout).toHaveBeenCalledTimes(1)
    expect(sqlHost.layoutCloseCancelled).toHaveBeenCalledTimes(1)
    expect(ssisHost.layoutCloseCancelled).toHaveBeenCalledTimes(1)
  })

  it('blocks concurrent zero-drop applyAsync, re-checks mid-prompt opened panes, and bails safely on unmount', async () => {
    const firstGate = deferred<boolean>()
    const secondGate = deferred<boolean>()
    const prompts: SsisPaneId[] = []
    const beforeClose = vi.fn((id: SsisPaneId) => {
      prompts.push(id)
      return id === 'variables' ? firstGate.promise : secondGate.promise
    })
    const { handleRef } = mountSsisDockShell({
      beforeClose,
      saved: [{ id: crypto.randomUUID(), name: 'AllOpen', layout: defaultSsisLayout(1280, 800) }]
    })
    await flushMicrotasks()

    // Reveal both variables and search, save a 4-pane layout snapshot so loading it drops 0 panes.
    act(() => { handleRef.current?.reveal('variables') })
    expect(handleRef.current?.location('variables')).toBe('grid')

    // Start reset() which prompts for 'variables'.
    act(() => { handleRef.current?.reset() })
    expect(prompts).toEqual(['variables'])

    // Open a second pane ('search') while the prompt is pending, save a 4-pane layout (0 dropped panes), and try to Load it.
    act(() => { handleRef.current?.reveal('search') })
    act(() => { handleRef.current?.manage('save') })
    const nameInput = document.body.querySelector<HTMLInputElement>('#layout-name')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, 'AllFour')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveBtn = Array.from(document.body.querySelectorAll('button')).find(b => b.textContent === 'Save layout')!
    await act(async () => { saveBtn.click(); await Promise.resolve() })
    expect(document.body.querySelector('.layout-notice')?.textContent).toContain('Layout saved.')

    const loadBtn = Array.from(document.body.querySelectorAll('button')).find(b => b.textContent === 'Load layout')!
    expect(loadBtn.disabled).toBe(false)
    await act(async () => { loadBtn.click(); await Promise.resolve() })
    // Concurrent zero-drop applyAsync returns false while first reset is still in flight (no 'Layout loaded.' notice).
    expect(document.body.querySelector('.layout-notice')).toBeNull()
    expect(prompts).toEqual(['variables'])

    // Resolving 'variables' must now re-check and prompt for the newly opened 'search' pane before applying.
    firstGate.resolve(true)
    await flushMicrotasks()
    expect(prompts).toEqual(['variables', 'search'])
    expect(handleRef.current?.location('search')).toBe('grid')

    secondGate.resolve(true)
    await flushMicrotasks()
    expect(handleRef.current?.location('variables')).toBe('closed')
    expect(handleRef.current?.location('search')).toBe('closed')

    // Unmounting while beforeClose is pending must bail out cleanly without throwing.
    const unmountGate = deferred<boolean>()
    const mounted2 = mountSsisDockShell({ beforeClose: () => unmountGate.promise })
    await flushMicrotasks()
    act(() => { mounted2.handleRef.current?.reveal('variables') })
    act(() => { mounted2.handleRef.current?.reset() })
    mounted2.unmount()
    unmountGate.resolve(true)
    await flushMicrotasks()
  })

  describe('the Column Lineage pane a Data Flow brings up', () => {
    async function mountWithLineage(inFront: 'properties' | 'columnLineage') {
      const shell = mountSsisDockShell()
      await flushMicrotasks()
      act(() => { for (const pane of ['properties', 'columnLineage'] as const) shell.handleRef.current!.reveal(pane) })
      const store = new ColumnLineageStore()
      let pane!: DataFlowLineagePane
      const Probe = () => { pane = useDataFlowLineagePane(shell.handleRef, store); return null }
      const root = createRoot(document.body.appendChild(document.createElement('div')))
      act(() => root.render(createElement(Probe)))
      cleanups.push(() => act(() => root.unmount()))
      const api = shell.handleRef.current!.getApi()!
      act(() => {
        api.getPanel('columnLineage')!.api.moveTo({ group: api.getPanel('properties')!.group })
        api.getPanel(inFront)!.api.setActive()
      })
      const listener = api.onDidLayoutChange(() => pane.layoutChanged())
      cleanups.push(() => listener.dispose())
      const front = () => api.getPanel('columnLineage')!.group.activePanel!.id
      // Dockview reports layout changes a task later.
      const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve)); await Promise.resolve() })
      await settle()
      return { store, api, front, settle, pane: () => pane }
    }

    it('gives its place back when the Data Flow is left', async () => {
      const { store, api, front, settle } = await mountWithLineage('properties')
      expect(front()).toBe('properties')
      act(() => store.show('a'))
      expect(front()).toBe('columnLineage')
      await settle()
      // From one Data Flow to another it stays.
      act(() => { store.show('b'); store.leave('a') })
      await settle()
      expect(front()).toBe('columnLineage')
      // The user works in the designer, so its group stays the active one.
      const designer = api.getPanel('editor')!
      act(() => designer.api.setActive())
      await settle()
      expect(designer.group).not.toBe(api.getPanel('properties')!.group)
      act(() => store.leave('b'))
      expect(front()).toBe('properties')
      expect(api.activeGroup).toBe(designer.group)
      act(() => store.show('a'))
      expect(front()).toBe('columnLineage')
    })

    it('gives its place back too after a column was chosen in the Data Flow', async () => {
      const { store, api, front, settle } = await mountWithLineage('properties')
      act(() => store.show('a'))
      await settle()
      // The pane is in front already, so nothing new is covered.
      act(() => store.show('a'))
      await settle()
      act(() => store.leave('a'))
      expect(front()).toBe('properties')

      // From behind the tab the user went back to, a column brings it up again, also for that visit only.
      act(() => store.show('a'))
      await settle()
      act(() => { api.getPanel('properties')!.api.setActive() })
      await settle()
      act(() => store.show('a'))
      await settle()
      expect(front()).toBe('columnLineage')
      act(() => store.leave('a'))
      expect(front()).toBe('properties')
    })

    it('stays where the user put it', async () => {
      const { store, api, front, settle, pane } = await mountWithLineage('properties')
      act(() => store.show('a'))
      await settle()
      // Asked for by a command or a toggle while the Data Flow is open.
      act(() => pane().chosen())
      act(() => store.leave('a'))
      expect(front()).toBe('columnLineage')

      act(() => { api.getPanel('properties')!.api.setActive() })
      act(() => store.show('a'))
      await settle()
      act(() => { api.getPanel('properties')!.api.setActive() })
      await settle()
      act(() => { api.getPanel('columnLineage')!.api.setActive() })
      await settle()
      act(() => store.leave('a'))
      expect(front()).toBe('columnLineage')
    })

    it('stays when it was in front all along', async () => {
      const { store, front, settle } = await mountWithLineage('columnLineage')
      expect(front()).toBe('columnLineage')
      act(() => store.show('a'))
      await settle()
      act(() => store.leave('a'))
      expect(front()).toBe('columnLineage')
    })
  })

  it('computes screen-DIP panel popout coordinates under 120% zoom while keeping CSS-pixel size', async () => {
    const childDoc = document.implementation.createHTMLDocument('Popout')
    let isClosed = false
    const childWin = {
      document: childDoc,
      get closed() { return isClosed },
      innerWidth: 300,
      innerHeight: 400,
      screenX: 2000,
      screenY: 160,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      close: vi.fn(() => { isClosed = true }),
      focus: vi.fn()
    } as unknown as Window
    Object.defineProperty(childDoc, 'defaultView', { value: childWin, configurable: true })
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(childWin)
    const previousVaria = (window as unknown as { varia?: unknown }).varia
    const prevScreenX = Object.getOwnPropertyDescriptor(window, 'screenX')
    const prevScreenY = Object.getOwnPropertyDescriptor(window, 'screenY')
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1.2 }
    Object.defineProperty(window, 'screenX', { value: 2000, configurable: true })
    Object.defineProperty(window, 'screenY', { value: 100, configurable: true })
    try {
      const { handleRef } = mountSsisDockShell({ allowPopout: true })
      await flushMicrotasks()
      act(() => { handleRef.current?.reveal('variables') })
      const panel = handleRef.current!.getApi()!.getPanel('variables')!
      vi.spyOn(panel.group.element, 'getBoundingClientRect').mockReturnValue({ x: 50, y: 100, width: 320, height: 420, top: 100, left: 50, right: 370, bottom: 520, toJSON: () => ({}) })
      act(() => { handleRef.current?.moveToWindow('variables') })
      // screenX (2000) + box.x (50) * 1.2 = 2060; screenY (100) + box.y (100) * 1.2 = 220; CSS size stays 320x420.
      expect(openSpy.mock.calls[0]?.[2]).toBe('left=2060,top=220,width=320,height=420')

      // Drag tear-off (`at` in screen DIPs) subtracts grab offset directly without dividing by zoom, and snapshot/openWindow round-trip saved bounds.
      const hosts = { variables: document.createElement('div') } as unknown as Record<SsisPaneId, HTMLElement>
      const parking = document.createElement('div')
      const manager = new DockPopoutManager<SsisPaneId, SsisPopoutPaneId>({
        workspace: 'ssis',
        paneTitles: ssisPaneTitles,
        canPopOut: isSsisPopoutPane,
        windowTitle: id => ssisPaneTitles[id],
        hosts,
        parking: () => parking,
        attachWindow: () => ({ dispose: vi.fn() }),
        undock: vi.fn(),
        reveal: vi.fn(),
        onRecordsChanged: vi.fn(),
        onChanged: vi.fn(),
        onVisibilityChanged: vi.fn(),
        onError: vi.fn()
      })
      const fakeGroupEl = document.createElement('div')
      vi.spyOn(fakeGroupEl, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, width: 340, height: 500, top: 0, left: 0, right: 340, bottom: 500, toJSON: () => ({}) })
      const fakeApi = { getPanel: (id: string) => id === 'variables' ? { id, group: { element: fakeGroupEl, activePanel: { id } } } : undefined } as unknown as DockviewApi
      openSpy.mockClear()
      expect(manager.popOut(fakeApi, true, ['variables'], { x: 2400, y: 300 })).toBe(true)
      expect(openSpy.mock.calls[0]?.[2]).toBe('left=2320,top=284,width=340,height=500')
      const roundTripped = manager.snapshot()[0]
      expect(roundTripped.bounds).toEqual({ x: 2000, y: 160, width: 300, height: 400 })
      manager.disposeAll()
      openSpy.mockClear()
      expect(manager.openWindow(roundTripped, true)).toBe(true)
      expect(openSpy.mock.calls[0]?.[2]).toBe('left=2000,top=160,width=300,height=400')
      manager.disposeAll()

      // A window at its 240x160 DIP minimum has fewer CSS pixels when zoomed in, and reopens at the same size.
      isClosed = false
      Object.assign(childWin, { innerWidth: 200, innerHeight: 133, outerWidth: 256, outerHeight: 199 })
      const narrow = { ...roundTripped, bounds: { x: 2000, y: 160, width: 200, height: 133 } }
      openSpy.mockClear()
      expect(manager.openWindow(narrow, true)).toBe(true)
      expect(openSpy.mock.calls[0]?.[2]).toBe('left=2000,top=160,width=200,height=133')
      expect(manager.snapshot()[0].bounds).toEqual(narrow.bounds)
      // The page grows by a menu bar or display scaling's rounding while the window opens: the saved size stands.
      Object.assign(childWin, { innerHeight: 155, outerHeight: 225 })
      expect(manager.snapshot()[0].bounds).toEqual(narrow.bounds)
      manager.disposeAll()
      // At 100 % the request is raised to the minimum, which main would refuse to go under.
      isClosed = false
      ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1 }
      openSpy.mockClear()
      expect(manager.openWindow(narrow, true)).toBe(true)
      expect(openSpy.mock.calls[0]?.[2]).toBe('left=2000,top=160,width=240,height=160')
      manager.disposeAll()
    } finally {
      ;(window as unknown as { varia?: unknown }).varia = previousVaria
      if (prevScreenX) Object.defineProperty(window, 'screenX', prevScreenX)
      if (prevScreenY) Object.defineProperty(window, 'screenY', prevScreenY)
    }
  })
})
