// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement, Fragment, StrictMode, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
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
import { nextFrame } from '../src/renderer/src/core/frame'
import { windows } from '../src/renderer/src/core/windows'
import { paneDrag, paneDragType } from '../src/renderer/src/popouts/drag'
import { ColumnLineageStore } from '../src/renderer/src/ssis-studio/properties/column-lineage-store'
import PaneKeyboard from '../src/renderer/src/ssis-studio/properties/PaneKeyboard'
import { useDataFlowLineagePane, type DataFlowLineagePane } from '../src/renderer/src/ssis-studio/properties/useDataFlowLineagePane'
import { stylesheetRules } from './fixtures/css-rules'
import { childWindow } from './fixtures/dock-child'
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
  deferProperties?: boolean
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
  const saveLayouts = vi.fn(async (_state: SsisLayoutState) => ({ ok: true as const, value: undefined }))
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

  const setHidden = (hidden: boolean) => act(() => {
    const shell = createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(DockShell<SsisPaneId, SsisPopoutPaneId, SsisWorkspaceLayout, SsisLayoutState>, {
        ref: handleRef,
        workspace: 'ssis',
        hidden,
        rootClass: 'ssis-studio-shell dock-shell',
        dockClassName: 'dock-workbench ssis-outer-dock',
        paneIds: ssisPaneIds,
        paneTitles: ssisPaneTitles,
        canPopOut: (id): id is SsisPopoutPaneId => !!options?.allowPopout && isSsisPopoutPane(id),
        emptyActionPanes: ['solutionExplorer'],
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
        defaultLayout: (w, h) => defaultSsisLayout(w, h, { includeProperties: !options?.deferProperties }),
        parseLayout: parseSsisLayout,
        withoutHeaderState: withoutSsisHeaderState,
        mergeHiddenPopoutLayout: mergeHiddenSsisPopoutLayout,
        hidesHeader: ssisHidesHeader,
        dockReference: ssisDockReference,
        loadLayouts,
        saveLayouts,
        importLayout: async () => ({ ok: true as const, value: null }),
        exportLayout: async () => ({ ok: true as const, value: false }),
        panelDefaults: (id, api, previous) => options?.deferProperties && id === 'properties' ? {
          minimumWidth: 260, minimumHeight: 100, initialWidth: 332,
          position: { referencePanel: 'editor', direction: previous?.position === 'left' ? 'left' : 'right' }
        } : ({
          minimumWidth: id === 'editor' ? 320 : 200,
          minimumHeight: id === 'editor' ? 180 : 160,
          initialWidth: id === 'solutionExplorer' ? 278 : undefined,
          initialHeight: id === 'variables' || id === 'search' ? 240 : undefined,
          position: id === 'search' && api.getPanel('variables')
            ? { referencePanel: 'variables', direction: 'within' }
            : api.getPanel('editor')
              ? { referencePanel: 'editor', direction: id === 'solutionExplorer' ? 'left' : 'below' }
              : undefined
        }),
        beforeClose: options?.beforeClose,
        onPublishVisibility: (_api, { showing, location, hasOuterTab }) => {
          const each = <T,>(read: (id: SsisPaneId) => T) => Object.fromEntries(ssisPaneIds.map(id => [id, read(id)])) as Record<SsisPaneId, T>
          f.ssisPanes.set(each(showing), each(location))
          f.ssisPanes.setOuterTabs?.(each(hasOuterTab))
        }
      })
    })
    root.render(options?.strict ? createElement(StrictMode, null, shell) : shell)
  })
  setHidden(false)
  return { f, host, handleRef, loadLayouts, saveLayouts, setHidden, unmount }
}

/** Gives each of `panes` a button to hold the keyboard. */
function paneButtons(host: HTMLElement, panes: Partial<Record<SsisPaneId, string>>) {
  return new Map(Object.entries(panes).map(([id, pane]) => {
    const button = document.createElement('button')
    host.querySelector(`[data-testid="${pane}"]`)!.append(button)
    return [id as SsisPaneId, button]
  }))
}
const drawFrames = async () => {
  await flushMicrotasks()
  for (let frame = 0; frame < 6; frame++) await act(() => new Promise<void>(done => { nextFrame(done) }))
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
      expect(primary()).toEqual(['Save Layout'])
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
      expect(primary()).toEqual(['Load Layout'])
      choose(saved[1].id)
      expect(field().value).toBe('')
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      await act(async () => { list().dispatchEvent(enter) })
      await flushMicrotasks()
      expect(enter.defaultPrevented).toBe(true)
      expect(notice()).toBe('Layout loaded.')
      expect(document.activeElement).toBe(list())
    })

    it('puts a deleted layout back at the place it had', async () => {
      const { saveLayouts } = await open('load', [...saved, { ...saved[0], id: crypto.randomUUID(), name: 'Third' }])
      const names = () => [...list().options].slice(1).map(option => option.textContent)
      const press = (label: string) => act(async () => { [...document.body.querySelectorAll<HTMLButtonElement>('.layout-dialog button')].find(button => button.textContent === label)!.click() })
      choose(saved[1].id)
      await press('Delete')
      await flushMicrotasks()
      expect(names()).toEqual(['First', 'Third'])
      await press('Undo')
      await flushMicrotasks()
      expect(names()).toEqual(['First', 'Second', 'Third'])
      expect(saveLayouts.mock.lastCall![0].saved.map(layout => layout.name)).toEqual(['First', 'Second', 'Third'])
    })

    it('starts at Import when there is nothing to load, and says how panels move', async () => {
      await open('load', [])
      expect(document.activeElement?.textContent).toBe('Import Layout…')
      expect(document.body.querySelector('.layout-dialog')?.textContent).toContain('Panel Tabs')
      expect(document.body.querySelector('.layout-dialog')?.textContent).not.toContain('headers')
    })
  })

  function observeDockResizes() {
    const observed = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class { constructor(private readonly callback: () => void) {} observe(element: Element) { observed.set(element, this.callback) } unobserve() {} disconnect() {} })
    cleanups.push(() => vi.unstubAllGlobals())
    return observed
  }

  it('resets the former side and width of Properties before revealing it from the empty Start Page', async () => {
    const { handleRef } = mountSsisDockShell({ deferProperties: true })
    await flushMicrotasks()
    const dock = handleRef.current!, api = dock.getApi()!
    const properties = () => api.getPanel('properties')!.group
    act(() => { api.layout(1440, 800); dock.reset(); dock.reveal('properties') })
    placePanels(api)
    act(() => { dock.dockAt('properties', 'left'); properties().api.setSize({ width: 400 }) })
    expect(properties().api.width).toBe(400)
    act(() => { dock.close('properties'); dock.reset() })
    expect(dock.location('properties')).toBe('closed')
    act(() => dock.reveal('properties'))
    expect(properties().api.width).toBe(332)
    expect(properties().element.getBoundingClientRect().left).toBeGreaterThan(api.getPanel('editor')!.group.element.getBoundingClientRect().left)
  })

  it('fits its panels into a window narrower than their least widths, and saves and gives back the widths they had', async () => {
    const observed = observeDockResizes()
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
    const saved = saveLayouts.mock.lastCall![0].current!.grid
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

  it('keeps the keyboard in a panel still shown as others close and open, or on the empty workspace\'s button', async () => {
    const { handleRef, host } = mountSsisDockShell()
    await flushMicrotasks()
    const handle = handleRef.current!, focusables = new Map<SsisPaneId, HTMLButtonElement>()
    for (const [id, pane] of [['solutionExplorer', 'se'], ['editor', 'ed'], ['variables', 'vars']] as const) {
      const button = document.createElement('button')
      host.querySelector(`[data-testid="${pane}"]`)!.append(button)
      focusables.set(id, button)
    }
    /** Focus once the step's panels are drawn: one that moves to its new place after the first try loses it again. */
    const run = async (step: () => void) => {
      act(step)
      await flushMicrotasks()
      for (let frame = 0; frame < 6; frame++) await act(() => new Promise<void>(done => { nextFrame(done) }))
      return document.activeElement
    }
    focusables.get('solutionExplorer')!.focus()
    expect(await run(() => handle.close('solutionExplorer'))).toBe(focusables.get('editor'))
    // Focus in a panel that stays is not moved.
    await run(() => handle.reveal('variables', { focus: true }))
    expect(document.activeElement).toBe(focusables.get('variables'))
    await run(() => handle.reveal('solutionExplorer'))
    expect(await run(() => handle.close('solutionExplorer'))).toBe(focusables.get('variables'))
    for (const id of ssisPaneIds) if (id !== 'editor' && id !== 'variables') await run(() => handle.close(id))
    focusables.get('editor')!.focus()
    expect(await run(() => handle.close('editor'))).toBe(focusables.get('variables'))
    await run(() => handle.close('variables'))
    const empty = () => host.querySelector<HTMLButtonElement>('.dock-empty button')
    await vi.waitFor(() => { expect(empty()).toBeTruthy(); expect(document.activeElement).toBe(empty()) })
    // Its button opens the panel and enters it.
    expect(await run(() => empty()!.click())).toBe(focusables.get('solutionExplorer'))
  })
  it.each([
    ['', false],
    [', once the dialog that brought them back has closed', true]
  ])('does not take the user out of another window as a panel closes from there, and has a place for them on the way back%s', async (_name, asked) => {
    const { f, handleRef, host } = mountSsisDockShell()
    await flushMicrotasks()
    act(() => handleRef.current!.reveal('properties'))
    const handle = handleRef.current!, buttons = paneButtons(host, { editor: 'ed', properties: 'props' }), other = childWindow(), focusMain = vi.spyOn(f.ssisEditorGroups, 'focusMain')
    const registered = windows.add(other.view, { workspace: 'ssis', popoutKind: 'editor' })
    cleanups.push(() => registered.dispose())
    const mainFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    other.state.front = true
    other.fire('pointerdown')
    buttons.get('properties')!.focus()
    act(() => handle.close('properties'))
    // As Chromium does with the focus of an element that is no longer drawn.
    buttons.get('properties')!.blur()
    await drawFrames()
    expect(handle.location('properties')).toBe('closed')
    expect(focusMain).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(document.body)
    // Back in the main window without a press.
    const dialog = document.createElement('div')
    dialog.setAttribute('aria-modal', 'true')
    if (asked) document.body.append(dialog)
    other.state.front = false
    mainFocus.mockReturnValue(true)
    window.dispatchEvent(new Event('focus'))
    await drawFrames()
    if (asked) {
      expect(focusMain).not.toHaveBeenCalled()
      window.dispatchEvent(new Event('keydown'))
      dialog.remove()
      await drawFrames()
    }
    expect(focusMain).toHaveBeenCalled()
    expect(document.activeElement).toBe(buttons.get('editor'))
  })
  it('keeps the keyboard in a panel that docks elsewhere, is tabbed with another or opens over the empty workspace', async () => {
    const { handleRef, host } = mountSsisDockShell()
    await flushMicrotasks()
    const handle = handleRef.current!, buttons = paneButtons(host, { solutionExplorer: 'se', editor: 'ed', variables: 'vars' })
    const run = async (step: () => void) => { act(step); await drawFrames(); return document.activeElement }
    buttons.get('solutionExplorer')!.focus()
    // Chromium takes the focus from an element that is moved in the page.
    const move = (step: () => void) => run(() => { step(); buttons.get('solutionExplorer')!.blur() })
    expect(await move(() => handle.dockAt('solutionExplorer', 'right'))).toBe(buttons.get('solutionExplorer'))
    expect(await move(() => handle.tabWith('solutionExplorer', 'editor'))).toBe(buttons.get('solutionExplorer'))
    // Raised only, it takes no focus from a panel that has it.
    expect(await run(() => handle.reveal('variables', { raise: true }))).toBe(buttons.get('solutionExplorer'))
    for (const id of ssisPaneIds) await run(() => handle.close(id))
    expect(document.activeElement).toBe(host.querySelector('.dock-empty button'))
    expect(await run(() => handle.reveal('variables', { raise: true }))).toBe(buttons.get('variables'))
    // One with nothing to press, as Column Lineage has without a Data Flow, takes it as a whole.
    await run(() => handle.close('variables'))
    const lineage = document.createElement('section')
    lineage.tabIndex = -1
    act(() => handle.reveal('columnLineage', { raise: true }))
    host.querySelector('[data-testid="lineage"]')!.append(lineage)
    await drawFrames()
    expect(document.activeElement).toBe(lineage)
  })
  it('keeps the keyboard in its panel, or one that shows, as a whole layout is reset or loaded', async () => {
    const layout = defaultSsisLayout(1280, 800), { solutionExplorer: _closed, ...panels } = layout.panels
    const editorOnly = { ...layout, panels: { editor: panels.editor }, activeGroup: undefined, grid: { ...layout.grid, root: { type: 'branch', size: 800, data: [{ type: 'leaf', size: 1280, data: { id: 'editor-group', views: ['editor'], activeView: 'editor' } }] } } } as unknown as SsisWorkspaceLayout
    const { handleRef, host } = mountSsisDockShell({ saved: [{ id: crypto.randomUUID(), name: 'Editor only', layout: editorOnly }] })
    await flushMicrotasks()
    const handle = handleRef.current!, buttons = paneButtons(host, { solutionExplorer: 'se', editor: 'ed' })
    const run = async (step: () => void) => { act(step); await drawFrames(); return document.activeElement }
    for (const id of ssisPaneIds) await run(() => handle.close(id))
    expect(document.activeElement).toBe(host.querySelector('.dock-empty button'))
    expect(await run(() => handle.reset())).toBe(buttons.get('editor'))
    // The panel that had it shows again: Chromium takes the focus from an element that is moved in the page.
    buttons.get('solutionExplorer')!.focus()
    expect(await run(() => { handle.reset(); buttons.get('solutionExplorer')!.blur() })).toBe(buttons.get('solutionExplorer'))
    // From the dialog, which has the focus until Done: the layout loaded closes the panel that had it before.
    const press = (name: string) => run(() => [...document.querySelectorAll<HTMLButtonElement>('.layout-dialog button')].find(button => button.textContent === name)!.click())
    await run(() => handle.manage('load'))
    await press('Load Layout')
    expect(handle.location('solutionExplorer')).toBe('closed')
    expect(document.activeElement?.closest('.layout-dialog')).toBeTruthy()
    await press('Done')
    expect(document.activeElement).toBe(buttons.get('editor'))
    // One that changes nothing for it gives the focus back.
    await run(() => handle.reveal('solutionExplorer', { focus: true }))
    await run(() => handle.manage('load'))
    await press('Done')
    expect(document.activeElement).toBe(buttons.get('solutionExplorer'))
  })
  describe('saving a popout while SSIS Studio is hidden', () => {
    async function hiddenSsisPopout() {
      const child = childWindow()
      vi.spyOn(window, 'open').mockReturnValue(child.view)
      const initialLayout: SsisWorkspaceLayout = {
        ...defaultSsisLayout(1000, 600, { includeProperties: true }),
        windows: [{ id: crypto.randomUUID(), panes: ['variables', 'search'], active: 'variables', bounds: { x: 100, y: 100, width: 600, height: 400 } }]
      }
      const { handleRef, saveLayouts, setHidden } = mountSsisDockShell({ allowPopout: true, initialLayout })
      await flushMicrotasks()
      const api = handleRef.current!.getApi()!
      act(() => api.layout(1000, 600))
      setHidden(true)
      const dock = handleRef.current!
      expect([dock.location('variables'), dock.location('search')]).toEqual(['window', 'window'])
      saveLayouts.mockClear()
      const saved = async (closing = false) => {
        await dock.flush(closing)
        expect(saveLayouts).toHaveBeenCalled()
        return parseSsisLayout(saveLayouts.mock.lastCall![0].current)
      }
      return { api, child, dock, initialLayout, saved, setHidden }
    }

    it.each(['normal', 'minimized', 'minimized across saves'])('persists both panels together below the editor when the window closes (%s)', async mode => {
      const observed = observeDockResizes()
      const { api, child, dock, initialLayout, saved } = await hiddenSsisPopout()
      if (mode !== 'normal') act(() => api.layout(0, 0))
      if (mode === 'minimized across saves') {
        act(() => dock.moveToMainWindow('variables'))
        await saved()
      }
      act(() => { child.state.closed = true; child.fire('pagehide') })
      expect([dock.location('variables'), dock.location('search')]).toEqual(['grid', 'grid'])
      const layout = await saved()
      expect(layout.windows).toBeUndefined()
      expect(layout.grid.root.data).toMatchObject([{}, { data: [{ size: 360 }, { size: 240, data: { views: ['variables', 'search'] } }] }, {}])
      const shell = document.querySelector('.ssis-studio-shell')!
      Object.defineProperties(shell, { clientWidth: { value: 1000 }, clientHeight: { value: 600 } })
      act(() => { api.layout(1000, 600); observed.get(shell)!() })
      expect(api.getPanel('variables')!.group.api.height).toBe(240)
      expect(Object.keys(layout.panels).sort()).toEqual([...Object.keys(initialLayout.panels), 'variables', 'search'].sort())
    })

    it.each(['quit', 'grow', 'squeeze and quit', 'squeeze and grow'])('keeps a changed column width when only the height is constrained (%s)', async action => {
      const observed = observeDockResizes()
      const { api, child, saved, setHidden } = await hiddenSsisPopout()
      const shell = document.querySelector('.ssis-studio-shell')!
      const resize = (height: number, width = 1000) => {
        Object.defineProperties(shell, { clientWidth: { value: width, configurable: true }, clientHeight: { value: height, configurable: true } })
        act(() => { api.layout(width, height); observed.get(shell)!() })
      }
      act(() => { api.layout(0, 0); child.state.closed = true; child.fire('pagehide') })
      await saved()
      resize(300)
      setHidden(false)
      await flushMicrotasks()
      const properties = api.getPanel('properties')!.group.api
      const squeezed = action.startsWith('squeeze'), grow = action.endsWith('grow')
      act(() => {
        if (!squeezed) return properties.setSize({ width: 300 })
        const sizes = Object.entries({ solutionExplorer: 400, editor: 320, properties: 280 })
        for (const [id, width] of [...sizes, ...sizes]) api.getPanel(id)!.group.api.setSize({ width })
      })
      if (action !== 'squeeze and quit') await flushMicrotasks()
      expect(properties.width).toBe(squeezed ? 280 : 300)
      if (grow) resize(600, 1300)
      const next = await saved(true)
      const right = squeezed && !grow ? { size: 280, data: { initialWidth: 332 } } : { size: squeezed ? 332 : 300 }
      expect(next.grid.root.data).toMatchObject([{}, { data: [{}, { size: 240 }] }, right])
      expect(properties.width).toBe(right.size)
    })

    it.each(['activate', 'move'])('saves a native %s in a short dock after a return', async action => {
      const { api, child, saved, setHidden } = await hiddenSsisPopout()
      act(() => { api.layout(1000, 300); child.state.closed = true; child.fire('pagehide') })
      const first = await saved()
      setHidden(false)
      await flushMicrotasks()
      const variables = api.getPanel('variables')!
      act(() => {
        if (action === 'activate') variables.api.setActive()
        else variables.api.moveTo({ group: api.getPanel('properties')!.group, position: 'center' })
      })
      const next = await saved(true)
      expect(next.grid).not.toEqual(first.grid)
      const bottom = action === 'activate' ? { activeView: 'variables' } : { views: ['search'] }
      const right = action === 'activate' ? {} : { views: ['properties', 'variables'] }
      expect(next.grid.root.data).toMatchObject([{}, { data: [{}, { data: bottom }] }, { data: right }])
    })

    it('persists one panel back in the grid and keeps the other active in its window', async () => {
      const { child, dock, initialLayout, saved } = await hiddenSsisPopout()
      act(() => dock.moveToMainWindow('variables'))
      expect([dock.location('variables'), dock.location('search')]).toEqual(['grid', 'window'])
      expect(child.state.closed).toBe(false)
      const layout = await saved()
      expect(layout.windows).toEqual([{ ...initialLayout.windows![0], panes: ['search'], active: 'search' }])
      expect(Object.keys(layout.panels).sort()).toEqual([...Object.keys(initialLayout.panels), 'variables'].sort())
    })

    it('keeps the saved grid when only the window size and tab selection change', async () => {
      const { api, child, dock, initialLayout, saved } = await hiddenSsisPopout()
      act(() => {
        api.layout(1200, 720)
        Object.assign(child.view, { innerWidth: 740 })
        child.fire('resize')
        dock.reveal('search')
      })
      expect(api.width).toBe(1200)
      const layout = await saved()
      expect(layout.windows).toMatchObject([{ active: 'search', panes: ['variables', 'search'], bounds: { width: 740 } }])
      expect(layout.grid).toEqual(initialLayout.grid)
    })
  })

  it('keeps the keyboard in a window whose panel closes beside another, and in the main window once a window is gone', async () => {
    const child = childWindow()
    vi.spyOn(window, 'open').mockReturnValue(child.view)
    const { handleRef, host } = mountSsisDockShell({ allowPopout: true, initialLayout: { ...defaultSsisLayout(1280, 800), windows: [{ id: crypto.randomUUID(), panes: ['variables', 'search'], active: 'variables', bounds: { x: 100, y: 100, width: 600, height: 400 } }] } })
    await flushMicrotasks()
    const handle = handleRef.current!, search = child.page.createElement('button')
    const buttons = paneButtons(host, { editor: 'ed' })
    child.page.querySelector('[data-testid="search"]')!.append(search)
    const run = async (step: () => void) => { act(step); await drawFrames() }
    await run(() => handle.close('variables'))
    expect(child.page.activeElement).toBe(search)
    // Its X: the panel docks again.
    await run(() => { child.state.closed = true; child.fire('pagehide') })
    expect(handle.location('search')).toBe('grid')
    expect(document.activeElement).toBe(search)
    // Its panel's Close, the last one there.
    child.state.closed = false
    await run(() => handle.moveToWindow('search'))
    expect(child.page.activeElement).toBe(search)
    buttons.get('editor')!.blur()
    await run(() => handle.close('search'))
    expect(document.activeElement).toBe(buttons.get('editor'))
  })
  it.each([
    ['gives a window its layout opened the keyboard once it is the one in use', false, 'button'],
    ['leaves the keyboard of a window its layout opened alone after a press there', true, 'body']
  ])('%s', async (_name, press, place) => {
    const child = childWindow()
    vi.spyOn(window, 'open').mockReturnValue(child.view)
    const main = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const { f, handleRef } = mountSsisDockShell({ allowPopout: true, initialLayout: { ...defaultSsisLayout(1280, 800), windows: [{ id: crypto.randomUUID(), panes: ['variables', 'search'], active: 'search', bounds: { x: 100, y: 100, width: 600, height: 400 } }] } })
    f.attachWindow.mockImplementation(((target: Window) => windows.add(target, { workspace: 'ssis', popoutKind: 'panel' })) as never)
    await flushMicrotasks()
    cleanups.push(() => { act(() => handleRef.current!.forceClose('variables')); act(() => handleRef.current!.forceClose('search')) })
    child.page.querySelector('[data-testid="search"]')!.append(child.page.createElement('button'))
    await drawFrames()
    // Behind the main window: no press or focus is taken from there.
    expect(child.page.activeElement).toBe(child.page.body)
    if (press) child.fire('keydown')
    main.mockReturnValue(false)
    child.state.front = true
    child.fire('focus')
    await drawFrames()
    expect(child.page.activeElement?.localName).toBe(place)
    expect(child.view.focus).not.toHaveBeenCalled()
  })
  it.each([
    ['behind the main window', false],
    ['in front of it', true]
  ])('gives a window that a layout loaded in the dialog opened %s the keyboard once the user comes to it', async (_name, opensInFront) => {
    const child = childWindow(), layout = defaultSsisLayout(1280, 800)
    vi.spyOn(window, 'open').mockReturnValue(child.view)
    const main = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const { f, handleRef } = mountSsisDockShell({ allowPopout: true, saved: [{ id: crypto.randomUUID(), name: 'Search beside', layout: { ...layout, windows: [{ id: crypto.randomUUID(), panes: ['search'], active: 'search', bounds: { x: 100, y: 100, width: 600, height: 400 } }] } }] })
    f.attachWindow.mockImplementation(((target: Window) => windows.add(target, { workspace: 'ssis', popoutKind: 'panel' })) as never)
    await flushMicrotasks()
    cleanups.push(() => act(() => handleRef.current!.forceClose('search')))
    const come = async (there: boolean) => { main.mockReturnValue(!there); child.state.front = there; if (there) child.fire('focus'); else window.dispatchEvent(new Event('focus')); await drawFrames() }
    const press = async (name: string) => { window.dispatchEvent(new Event('pointerdown')); act(() => [...document.querySelectorAll<HTMLButtonElement>('.layout-dialog button')].find(button => button.textContent === name)!.click()); await flushMicrotasks() }
    act(() => handleRef.current!.manage('load'))
    await press('Load Layout')
    child.page.querySelector('[data-testid="search"]')!.append(child.page.createElement('button'))
    await drawFrames()
    if (opensInFront) {
      await come(true)
      // The dialog holds this window too, and a press here is not yet the user's work in it.
      child.fire('pointerdown')
      await drawFrames()
      await come(false)
    }
    expect(document.querySelector('.layout-dialog')).toBeTruthy()
    expect(child.page.activeElement).toBe(child.page.body)
    await press('Done')
    await drawFrames()
    expect(child.page.activeElement).toBe(child.page.body)
    await come(true)
    expect(child.page.activeElement?.localName).toBe('button')
    expect(child.view.focus).not.toHaveBeenCalled()
  })
  it('keeps the keyboard in a window as the tab that had it closes or docks its panel', async () => {
    const child = childWindow()
    vi.spyOn(window, 'open').mockReturnValue(child.view)
    const { handleRef } = mountSsisDockShell({ allowPopout: true, beforeClose: async () => true, initialLayout: { ...defaultSsisLayout(1280, 800), windows: [{ id: crypto.randomUUID(), panes: ['variables', 'columnLineage', 'search'], active: 'variables', bounds: { x: 100, y: 100, width: 600, height: 400 } }] } })
    await flushMicrotasks()
    const button = (pane: string) => child.page.querySelector(`[data-testid="${pane}"]`)!.appendChild(child.page.createElement('button'))
    const tab = (pane: string) => child.page.querySelector<HTMLElement>(`[data-popout-tab="${pane}"]`)!
    const lineage = button('lineage'), search = button('search')
    // Its X has the focus after the press, and goes with the tab once the window is drawn again.
    const close = tab('variables').querySelector<HTMLElement>('.popout-tab-close')!
    close.focus()
    act(() => close.click())
    await drawFrames()
    expect([handleRef.current!.location('variables'), close.isConnected]).toEqual(['closed', false])
    expect(child.page.activeElement).toBe(lineage)
    // As after a choice in the tab's menu, which gives the focus back to the tab.
    tab('columnLineage').focus()
    act(() => handleRef.current!.moveToMainWindow('columnLineage'))
    await drawFrames()
    expect(handleRef.current!.location('columnLineage')).toBe('grid')
    expect(child.page.activeElement).toBe(search)
  })
  it('keeps the keyboard in a window as another of its panels comes up over the one that had it, without raising the window', async () => {
    const child = childWindow()
    vi.spyOn(window, 'open').mockReturnValue(child.view)
    const raisePopout = vi.fn(async () => {})
    vi.stubGlobal('varia', { raisePopout })
    cleanups.push(() => vi.unstubAllGlobals())
    const { handleRef } = mountSsisDockShell({ allowPopout: true, initialLayout: { ...defaultSsisLayout(1280, 800), windows: [{ id: crypto.randomUUID(), panes: ['variables', 'search'], active: 'variables', bounds: { x: 100, y: 100, width: 600, height: 400 } }] } })
    await flushMicrotasks()
    const button = (pane: string) => child.page.querySelector(`[data-testid="${pane}"]`)!.appendChild(child.page.createElement('button'))
    const search = button('search')
    button('vars').focus()
    vi.mocked(child.view.focus).mockClear()
    act(() => handleRef.current!.reveal('search', { raiseInactive: true }))
    await drawFrames()
    expect(child.page.activeElement).toBe(search)
    expect(raisePopout).toHaveBeenCalled()
    expect(child.view.focus).not.toHaveBeenCalled()
  })
  it('leaves focus where the user put it while a panel is still being drawn', async () => {
    const { handleRef, host } = mountSsisDockShell()
    await flushMicrotasks()
    const outside = document.body.appendChild(document.createElement('input')), frames: (() => void)[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.push(() => callback(0)); return frames.length })
    act(() => handleRef.current!.reveal('editor', { focus: true }))
    // Nothing in the panel can take the focus yet. A press comes before it does.
    outside.focus()
    window.dispatchEvent(new Event('pointerdown'))
    host.querySelector('[data-testid="ed"]')!.append(document.createElement('button'))
    act(() => { frames.splice(0).forEach(frame => frame()) })
    expect(document.activeElement).toBe(outside)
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
    const { f, handleRef } = mountSsisDockShell({ beforeClose, allowPopout: true })
    await flushMicrotasks()

    act(() => { handleRef.current?.reveal('variables') })
    act(() => { handleRef.current?.moveToWindow('variables') })
    // Its window always draws a tab with its name and Close, for Properties and Column Lineage to show none of their own.
    expect(f.ssisPanes.hasOuterTab('variables')).toBe(true)
    expect(handleRef.current?.location('variables')).toBe('window')
    expect(childDoc.querySelector('button[aria-label="Move Back into Main Window"] [data-icon]')?.getAttribute('data-icon')).toBe('window-return')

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
    const saveBtn = Array.from(document.body.querySelectorAll('button')).find(b => b.textContent === 'Save Layout')!
    await act(async () => { saveBtn.click(); await Promise.resolve() })
    expect(document.body.querySelector('.layout-notice')?.textContent).toContain('Layout saved.')

    const loadBtn = Array.from(document.body.querySelectorAll('button')).find(b => b.textContent === 'Load Layout')!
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
      return { host: shell.host, store, api, front, settle, pane: () => pane }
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

    it('leaves the keyboard to the designer: the user did not ask for the pane', async () => {
      const { host, store, front } = await mountWithLineage('properties'), toFront = vi.spyOn(window, 'focus')
      vi.spyOn(document, 'hasFocus').mockReturnValue(false)
      const lineage = paneButtons(host, { columnLineage: 'lineage' }).get('columnLineage')!
      expect(document.activeElement).toBe(document.body)
      act(() => store.show('a'))
      await drawFrames()
      expect(front()).toBe('columnLineage')
      expect(document.activeElement).not.toBe(lineage)
      expect(toFront).not.toHaveBeenCalled()
    })

    it('gives the keyboard to the document when it covers the panel that had it, or the pane that comes back does', async () => {
      const { host, store, api, front, settle } = await mountWithLineage('properties'), toFront = vi.spyOn(window, 'focus')
      const buttons = paneButtons(host, { editor: 'ed', properties: 'props', columnLineage: 'lineage', solutionExplorer: 'se' })
      vi.spyOn(document, 'hasFocus').mockReturnValue(true)
      // Chromium takes the focus from what is no longer drawn, at the end of the frame.
      const cover = async (pane: SsisPaneId, step: () => void) => {
        buttons.get(pane)!.focus()
        act(step)
        nextFrame(() => buttons.get(pane)!.blur())
        await drawFrames()
        return document.activeElement
      }
      expect(await cover('properties', () => store.show('a'))).toBe(buttons.get('editor'))
      expect(front()).toBe('columnLineage')
      await settle()
      expect(await cover('columnLineage', () => store.leave('a'))).toBe(buttons.get('editor'))
      expect(front()).toBe('properties')
      expect(toFront).not.toHaveBeenCalled()
      // A panel that stays in view keeps it.
      buttons.get('solutionExplorer')!.focus()
      act(() => store.show('a'))
      await drawFrames()
      expect(document.activeElement).toBe(buttons.get('solutionExplorer'))
      // Without the editor in view, the pane that came up has it.
      act(() => store.leave('a'))
      act(() => api.getPanel('editor')!.api.close())
      expect(await cover('properties', () => store.show('a'))).toBe(buttons.get('columnLineage'))
    })

    it('gives the keyboard to the document too when the focused property goes with its package in the same step', async () => {
      const { host, store, front } = await mountWithLineage('properties'), editor = paneButtons(host, { editor: 'ed' }).get('editor')!
      let turn!: (row: boolean) => void
      const Properties = () => {
        const [row, setRow] = useState(true)
        turn = setRow
        return createElement(Fragment, null, createElement(PaneKeyboard, { pane: 'properties' }), createElement('section', { tabIndex: -1 }, row && createElement('input')))
      }
      const root = createRoot(host.querySelector('[data-testid="props"]')!.appendChild(document.createElement('div')))
      cleanups.push(() => act(() => root.unmount()))
      act(() => root.render(createElement(Properties)))
      const section = host.querySelector<HTMLElement>('[data-testid="props"] section')!
      section.querySelector('input')!.focus()
      act(() => { flushSync(() => turn(false)); store.show('a') })
      expect(front()).toBe('columnLineage')
      // Chromium takes the focus from what is no longer drawn, at the end of the frame.
      nextFrame(() => section.blur())
      await drawFrames()
      expect(document.activeElement).toBe(editor)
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
        onWindowClosed: vi.fn(),
        onWindowRestored: () => ({ dispose: vi.fn() }),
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

  it('leaves a panel\'s name to its tab wherever that shows, and to its header where none does', async () => {
    const child = childWindow()
    vi.spyOn(window, 'open').mockReturnValue(child.view)
    const { handleRef, f, host } = mountSsisDockShell({ allowPopout: true })
    await flushMicrotasks()
    const handle = handleRef.current!
    // The headers as the panels draw them, in the elements the shell really places them in.
    const header = (pane: string, html: string, title: string) => {
      const drawn = document.createElement('div')
      drawn.innerHTML = html
      host.querySelector(`[data-testid="${pane}"]`)!.append(drawn)
      return drawn.querySelector<HTMLElement>(title)!
    }
    const explorer = header('se', '<div class="pane-header"><span class="pane-title">Solution Explorer</span></div>', '.pane-title')
    const properties = header('props', '<div class="pane-header"><span class="ssis-props-header-lines"><span class="pane-title">Properties</span></span></div>', '.pane-title')
    const hiding = stylesheetRules().filter(rule => !rule.at.length && rule.declarations.some(({ property, value }) => property === 'visibility' && value === 'hidden' || property === 'display' && value === 'none'))
    // Asked of a fresh copy: happy-dom keeps an element's first answer when only an ancestor's attribute changes.
    const named = (title: HTMLElement) => {
      title.dataset.asked = ''
      const copy = (title.ownerDocument.body.cloneNode(true) as HTMLElement).querySelector('[data-asked]')!
      delete title.dataset.asked
      return !hiding.some(rule => copy.matches(rule.selector))
    }
    const panelTabs = async (on: boolean) => { await act(async () => { await f.settings.update({ 'environment.layout.panelTabs': on }) }); await flushMicrotasks() }
    const run = async (step: () => void) => { act(step); await drawFrames() }
    await run(() => { handle.reveal('variables'); handle.reveal('properties') })
    const variables = header('vars', '<div class="ssis-dock-title-group"><strong class="ssis-dock-title">Package Variables</strong></div>', '.ssis-dock-title')

    expect([explorer, properties, variables].map(named)).toEqual([true, true, true])
    await panelTabs(true)
    expect([explorer, properties, variables].map(named)).toEqual([false, false, false])
    await panelTabs(false)
    expect([explorer, properties, variables].map(named)).toEqual([true, true, true])
    // Tabbed with another panel, and alone again.
    await run(() => handle.tabWith('variables', 'solutionExplorer'))
    expect([explorer, properties, variables].map(named)).toEqual([false, true, false])
    // In a window of its own its tab names it there; the panel it leaves has no tab any more.
    await run(() => handle.moveToWindow('variables'))
    expect(handle.location('variables')).toBe('window')
    expect([explorer, variables].map(named)).toEqual([true, false])
    // Docked beside the others, it says its name itself.
    await run(() => handle.dockAt('variables', 'bottom'))
    expect(handle.location('variables')).toBe('grid')
    expect([explorer, variables].map(named)).toEqual([true, true])
  })
})
