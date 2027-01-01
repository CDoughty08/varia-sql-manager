// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { actsOnTab } from '../src/shared/commands/catalog'
import { contextMenuLabel } from '../src/renderer/src/menus/targets'
import { domFocusAdapter } from '../src/renderer/src/core/focus'
import { MenuService } from '../src/renderer/src/menus/MenuService'
import { KeybindingService } from '../src/renderer/src/core/keybindings'
import { windows } from '../src/renderer/src/core/windows'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import WorkbenchEditorArea from '../src/renderer/src/editor-groups/WorkbenchEditorArea'
import CanvasSelectionOverflow from '../src/renderer/src/ssis-studio/canvas/CanvasSelectionOverflow'
import ConnectionManagersTray from '../src/renderer/src/ssis-studio/ConnectionManagersTray'
import { createSsisTabAdapter, SsisShellActionsContext, type SsisShellActions } from '../src/renderer/src/ssis-studio/SsisDocumentPanels'
import { workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(fn => fn())
  document.body.innerHTML = ''
})

function stubShellActions(overrides: Partial<SsisShellActions> = {}): SsisShellActions {
  return {
    active: true,
    recentStartEntries: [],
    liveConnectionCount: 0,
    statusNotice: '',
    dismissNotice: vi.fn(),
    openSolution: vi.fn(),
    newProject: vi.fn(),
    importSsisdb: vi.fn(),
    openStandalone: vi.fn(),
    openRecent: vi.fn(),
    pinRecent: vi.fn(),
    removeRecent: vi.fn(),
    closeSolution: vi.fn(),
    loadProject: vi.fn(),
    unloadProject: vi.fn(),
    openUnlockModal: vi.fn(),
    setStartupProject: vi.fn(),
    trustWorkspace: vi.fn(),
    manageVault: vi.fn(),
    openOverview: vi.fn(),
    openConnections: vi.fn(),
    openProjectParams: vi.fn(),
    openEnvMatrix: vi.fn(),
    openPackageVariables: vi.fn(),
    openPackage: vi.fn(),
    openScript: vi.fn(),
    openDeployModal: vi.fn(),
    openSemanticDiff: vi.fn(),
    ...overrides
  }
}

function mountHost(): { readonly host: HTMLDivElement; readonly root: Root } {
  const host = document.createElement('div')
  host.setAttribute('data-workspace', 'ssis')
  host.style.width = '1280px'
  host.style.height = '800px'
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => {
    act(() => { root.unmount() })
    host.remove()
  })
  return { host, root }
}

function manualFrames() {
  let id = 0
  const pending = new Map<number, FrameRequestCallback>()
  const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(frame => {
    pending.set(++id, frame)
    return id
  })
  const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(handle => { pending.delete(handle) })
  cleanups.push(() => { request.mockRestore(); cancel.mockRestore() })
  return () => act(async () => {
    // As in a browser, animation callbacks that request another frame wait for the next draw.
    // Draining a live queue here can otherwise keep a renderer running forever inside act().
    const now = performance.now()
    for (const handle of [...pending.keys()]) {
      const frame = pending.get(handle)
      pending.delete(handle)
      frame?.(now)
    }
  })
}

describe('PR 4 — SSIS WorkbenchEditorArea, unified tab commands, shortcuts & menus', () => {
  it('hands the keyboard from Start Page to Overview and then to the package canvas', async () => {
    const fx = workbenchFixture({ platform: 'win32' })
    cleanups.push(fx.dispose)
    fx.workspace.switchTo('ssis')
    const front = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    cleanups.push(() => front.mockRestore())
    const studio = fx.ssisStudio.getSnapshot()
    const pkg = { id: 'pkg-1', name: 'Load.dtsx', relativePath: 'Load.dtsx', entryPoint: true, protectionLevel: 'DontSaveSensitive' as const, executableCount: 0, hasLayoutSidecar: false }
    const workspace = { ...studio.workspace, solutionId: 'sol-1', kind: 'standalone' as const, standalonePackage: pkg }
    const actions = stubShellActions({
      openSolution: () => {
        vi.spyOn(fx.ssisStudio, 'getSnapshot').mockReturnValue({ ...studio, workspace, workspaces: [workspace] })
        fx.ssisDocuments.openOverview('sol-1', 'Overview')
      },
      openPackage: input => { fx.ssisDocuments.openPackage(input) }
    })
    vi.spyOn(fx.ssisStudio, 'loadPackageGraph').mockResolvedValue({
      ...pkg, packageId: pkg.id, packageName: pkg.name, refId: 'Package', dtsId: '{pkg-1}',
      packageProperties: { objectName: pkg.name, dtsId: '{pkg-1}', protectionLevel: pkg.protectionLevel, delayValidation: false, disableEventHandlers: false, propertyExpressions: [] },
      executables: [], precedenceConstraints: [], eventHandlers: [],
      layout: { schemaVersion: 1, packageName: pkg.name, seededFromDesignTime: false, controlFlow: { nodes: {}, annotations: [] }, dataFlows: {}, eventHandlers: {} }
    } as never)
    const wb = { ...fx, theme: { getSnapshot: () => fx.theme.state, subscribe: () => () => {}, accent: (color?: string) => color } } as unknown as Workbench
    const { host, root } = mountHost()
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb,
        children: createElement(SsisShellActionsContext.Provider, { value: actions }, createElement(WorkbenchEditorArea, { adapter: createSsisTabAdapter(wb) }))
      }))
    })
    const click = (text: string) => act(async () => {
      const button = [...host.querySelectorAll('button')].find(item => item.textContent?.trim().startsWith(text))!
      button.focus()
      button.click()
    })
    const draw = manualFrames()
    await click('Open Solution / Project')
    await draw()
    const overview = host.querySelector('[aria-label="SSIS Solution Overview"]')!
    expect(overview.contains(document.activeElement)).toBe(true)
    await click('Open Control Flow Designer')
    await draw()
    expect(document.activeElement?.matches('.ssis-canvas-surface')).toBe(true)
  })

  it('closes all SSIS tabs down to 0 without leaving any stuck tab and renders StartPage watermark', async () => {
    const fx = workbenchFixture({ platform: 'win32' })
    cleanups.push(fx.dispose)
    fx.workspace.switchTo('ssis')
    const overview = fx.ssisDocuments.openOverview('sol-1', 'Overview')
    const diff = fx.ssisDocuments.openSemanticDiff({ initialMode: 'localFile' })
    expect(diff.name).toBe('Git Diff')
    const wb = {
      ...fx,
      theme: {
        getSnapshot: () => fx.theme.state,
        subscribe: () => () => {},
        accent: (color?: string) => color
      }
    } as unknown as Workbench
    const adapter = createSsisTabAdapter(wb)
    const actions = stubShellActions()
    const { host, root } = mountHost()

    await act(async () => {
      root.render(
        createElement(WorkbenchProvider, {
          workbench: wb,
          children: createElement(SsisShellActionsContext.Provider, { value: actions },
            createElement(WorkbenchEditorArea, { adapter })
          )
        })
      )
    })

    // Both tabs render inside the unified SSIS documents tablist with visible Close buttons.
    const tablist = host.querySelector('[role="tablist"][aria-label="SSIS documents"]')
    expect(tablist).not.toBeNull()
    expect(host.querySelectorAll('[data-tab-id]').length).toBe(2)

    // Close the first tab via its Close button -> 1 tab left, tablist & Close button MUST remain visible (never hidden!).
    const closeDiff = host.querySelector<HTMLButtonElement>(`[data-tab-id="${CSS.escape(diff.id)}"] .tab-close`)
    expect(closeDiff).not.toBeNull()
    await act(async () => { closeDiff!.click() })
    expect(fx.ssisDocuments.getSnapshot().documents.map(d => d.id)).toEqual([overview.id])

    const remainingClose = host.querySelector<HTMLButtonElement>(`[data-tab-id="${CSS.escape(overview.id)}"] .tab-close`)
    expect(remainingClose).not.toBeNull()
    expect(host.querySelector('[role="tablist"][aria-label="SSIS documents"]')).not.toBeNull()

    // Close the LAST tab -> 0 tabs left, StartPage watermark renders cleanly with zero stuck tabs, and its first action has the keyboard.
    const draw = manualFrames()
    let frames = 0
    const animate = () => { if (++frames < 2) window.requestAnimationFrame(animate) }
    window.requestAnimationFrame(animate)
    await act(async () => { remainingClose!.click() })
    await draw()
    expect(frames).toBe(1)
    expect(fx.ssisDocuments.getSnapshot().documents).toHaveLength(0)
    expect(host.querySelectorAll('[data-tab-id]').length).toBe(0)
    expect(host.querySelector('[aria-label="SSIS Studio Start Page"]')).not.toBeNull()
    expect(document.activeElement?.querySelector('.ssis-start-card-title')?.textContent).toBe('Open Solution / Project')

    // With a solution open its overview comes first.
    const studio = fx.ssisStudio.getSnapshot(), solution = { ...studio.workspace, kind: 'solution' as const, solutionId: 'sol-1', solutionName: 'Contoso', projects: [] }
    vi.spyOn(fx.ssisStudio, 'getSnapshot').mockReturnValue({ ...studio, workspace: solution, workspaces: [solution] })
    await act(async () => { fx.ssisDocuments.openOverview('sol-1', 'Overview') })
    host.querySelector<HTMLElement>('.dv-tab')!.focus()
    await act(async () => { host.querySelector<HTMLButtonElement>('.tab-close')!.click() })
    await draw()
    expect(frames).toBe(2)
    expect(document.activeElement?.textContent).toBe('Solution Overview')
  })

  it('holds the focus on a package only until something in it can take it', async () => {
    const fx = workbenchFixture({ platform: 'win32' })
    cleanups.push(fx.dispose)
    fx.workspace.switchTo('ssis')
    const graphs: ((failure: Error) => void)[] = []
    vi.spyOn(fx.ssisStudio, 'loadPackageGraph').mockImplementation(() => new Promise((_, reject) => { graphs.push(reject) }))
    const doc = fx.ssisDocuments.openPackage({ id: 'pkg-1', name: 'Load.dtsx' })
    const wb = { ...fx, theme: { getSnapshot: () => fx.theme.state, subscribe: () => () => {}, accent: (color?: string) => color } } as unknown as Workbench
    const adapter = createSsisTabAdapter(wb), { host, root } = mountHost()
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb,
        children: createElement(SsisShellActionsContext.Provider, { value: stubShellActions() }, createElement(WorkbenchEditorArea, { adapter }))
      }))
    })
    const panel = host.querySelector<HTMLElement>('[data-ssis-doc-panel]')!, retry = () => [...panel.querySelectorAll('button')].find(button => button.textContent === 'Retry')!
    const fail = () => act(async () => { graphs.at(-1)!(new Error('Not read.')); await Promise.resolve() })
    expect(panel.textContent).toContain('Loading Load.dtsx')
    adapter.focusDocument(doc.id)
    expect(document.activeElement).toBe(panel)
    await fail()
    await vi.waitFor(() => expect(document.activeElement).toBe(retry()))

    // Nor does it take the focus from where the user has put it meanwhile.
    await act(async () => { retry().click() })
    adapter.focusDocument(doc.id)
    expect(document.activeElement).toBe(panel)
    const other = document.body.appendChild(document.createElement('input'))
    other.focus()
    await fail()
    expect(retry()).toBeTruthy()
    expect(document.activeElement).toBe(other)
    // A press on the blank part of what is drawn leaves it there.
    panel.focus()
    await act(async () => { panel.append(document.createElement('span')) })
    expect(document.activeElement).toBe(panel)
  })

  it('takes the keyboard to the next document with Ctrl+Tab and Go to Query, but not from a panel beside the documents', async () => {
    const fx = workbenchFixture({ platform: 'win32' })
    cleanups.push(fx.dispose)
    fx.workspace.switchTo('ssis')
    vi.spyOn(fx.ssisStudio, 'loadPackageGraph').mockImplementation(() => new Promise(() => {}))
    const [first, second] = ['pkg-1', 'pkg-2'].map(id => fx.ssisDocuments.openPackage({ id, name: `${id}.dtsx` }))
    const wb = { ...fx, theme: { getSnapshot: () => fx.theme.state, subscribe: () => () => {}, accent: (color?: string) => color } } as unknown as Workbench
    const { host, root } = mountHost()
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb,
        children: createElement(SsisShellActionsContext.Provider, { value: stubShellActions() }, createElement(WorkbenchEditorArea, { adapter: createSsisTabAdapter(wb) }))
      }))
    })
    const panel = (id: string) => host.querySelector<HTMLElement>(`[data-ssis-doc-panel="${CSS.escape(id)}"]`)
    const run = (command: 'document.next' | 'document.goToQuery2') => act(async () => { await fx.commands.execute(command, undefined, 'keybinding') })
    panel(second.id)!.focus()
    await run('document.next')
    expect(fx.ssisDocuments.getSnapshot().activeId).toBe(first.id)
    expect(document.activeElement).toBe(panel(first.id))
    await run('document.goToQuery2')
    expect(document.activeElement).toBe(panel(second.id))
    // Nowhere before, it is in the document after.
    panel(second.id)!.blur()
    await run('document.next')
    expect(document.activeElement).toBe(panel(first.id))
    const property = document.body.appendChild(document.createElement('input'))
    property.focus()
    await run('document.next')
    expect(fx.ssisDocuments.getSnapshot().activeId).toBe(second.id)
    expect(document.activeElement).toBe(property)
  })

  it('takes the keyboard along from what a package has open in the page\'s body, and closes its menus', async () => {
    const fx = workbenchFixture({ platform: 'win32' })
    cleanups.push(fx.dispose)
    fx.workspace.switchTo('ssis')
    const saved = (y: number) => ({ x: 60, y, width: 228, height: 64 })
    const graph = (packageId: string) => ({
      packageId, packageName: packageId, relativePath: `${packageId}.dtsx`, dtsId: `{${packageId}}`, refId: 'Package', protectionLevel: 'DontSaveSensitive',
      packageProperties: { objectName: packageId, dtsId: `{${packageId}}`, protectionLevel: 'DontSaveSensitive', delayValidation: false, disableEventHandlers: false, propertyExpressions: [] },
      executables: [], precedenceConstraints: [], eventHandlers: [],
      layout: { schemaVersion: 1, packageName: packageId, seededFromDesignTime: false, controlFlow: { nodes: { Package: saved(80) }, annotations: [] }, dataFlows: {}, eventHandlers: {} }
    }) as never
    vi.spyOn(fx.ssisStudio, 'loadPackageGraph').mockImplementation(async id => graph(id))
    const studio = fx.ssisStudio.getSnapshot()
    const paused = { ...studio, executionsByPackage: { 'pkg-1': { runId: 'run-1', status: 'paused', ssisHostPid: 4242, nodeStatuses: {}, logs: [] } } } as unknown as typeof studio
    vi.spyOn(fx.ssisStudio, 'getSnapshot').mockReturnValue(paused)
    const [first, second] = ['pkg-1', 'pkg-2'].map(id => fx.ssisDocuments.openPackage({ id, name: `${id}.dtsx` }))
    const wb = { ...fx, theme: { getSnapshot: () => fx.theme.state, subscribe: () => () => {}, accent: (color?: string) => color } } as unknown as Workbench
    const { host, root } = mountHost()
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb,
        children: createElement(SsisShellActionsContext.Provider, { value: stubShellActions() }, createElement(WorkbenchEditorArea, { adapter: createSsisTabAdapter(wb) }))
      }))
    })
    const panel = (id: string) => host.querySelector<HTMLElement>(`[data-ssis-doc-panel="${CSS.escape(id)}"]`)
    const show = (id: string) => act(async () => { fx.ssisDocuments.activate(id) })
    const targetMenu = () => document.body.querySelector<HTMLElement>('[data-testid="ssis-target-selector-menu"]')
    const openTargets = async () => {
      const button = panel(first.id)!.querySelector<HTMLButtonElement>('[data-testid="ssis-target-selector-btn"]')!
      button.getBoundingClientRect = () => new DOMRect(300, 80, 140, 26)
      await act(async () => { button.click() })
      expect(targetMenu()).not.toBeNull()
    }
    const next = async () => {
      await act(async () => { await fx.commands.execute('document.next', undefined, 'keybinding') })
      expect(fx.ssisDocuments.getSnapshot().activeId).toBe(second.id)
      expect(panel(second.id)!.contains(document.activeElement)).toBe(true)
    }
    await show(first.id)
    await vi.waitFor(() => expect(panel(first.id)?.querySelector('[data-testid="ssis-target-selector-btn"]')).toBeTruthy())

    // Shown some other way than from the keyboard, which moves no focus, another package still closes the menu.
    await openTargets()
    await show(second.id)
    expect(targetMenu()).toBeNull()

    await show(first.id)
    await openTargets()
    targetMenu()!.querySelector<HTMLElement>('[role="menuitemradio"]')!.focus()
    await next()
    expect(targetMenu()).toBeNull()

    await show(first.id)
    const resume = [...document.body.querySelectorAll<HTMLButtonElement>('.ssis-attach-banner button')].find(button => button.textContent?.includes('Resume'))!
    resume.focus()
    expect(document.activeElement).toBe(resume)
    await next()
    expect(document.body.querySelector('.ssis-attach-banner')).toBeNull()

    await show(first.id)
    // A bar draws this menu only once it lacks the room for its tools.
    const bar = panel(first.id)!.appendChild(document.createElement('div')), barRoot = createRoot(bar)
    cleanups.push(() => { act(() => { barRoot.unmount() }) })
    act(() => { barRoot.render(createElement(CanvasSelectionOverflow, { selectionKey: 'bar', items: [{ id: 'delete', label: 'Delete', onSelect: vi.fn() }] })) })
    await act(async () => { bar.querySelector('button')!.click() })
    const more = document.body.querySelector('.ssis-selection-overflow')!
    expect(more.contains(document.activeElement)).toBe(true)
    await next()
    expect(document.body.querySelector('.ssis-selection-overflow')).toBeNull()
  })

  it('gives the shown document the keyboard when a tab\'s menu closes and nothing had it before the right-click', async () => {
    const fx = workbenchFixture({ platform: 'win32' })
    cleanups.push(fx.dispose)
    fx.workspace.switchTo('ssis')
    vi.spyOn(fx.ssisStudio, 'loadPackageGraph').mockImplementation(() => new Promise(() => {}))
    const [first, second] = ['pkg-1', 'pkg-2'].map(id => fx.ssisDocuments.openPackage({ id, name: `${id}.dtsx` }))
    const menus = new MenuService({
      platform: 'win32', commands: fx.commands, context: fx.context, keybindings: fx.keybindings, theme: fx.theme, targets: fx.menuTargets, modalOpen: () => false,
      focus: domFocusAdapter(fx.documents), focusBeside: ({ id }) => { fx.ssisEditorGroups.focusDocument(id) }
    })
    cleanups.push(() => menus.dispose(), () => attached.dispose())
    const attached = menus.attach(window)
    const wb = { ...fx, menus, theme: { getSnapshot: () => fx.theme.state, subscribe: () => () => {}, accent: (color?: string) => color } } as unknown as Workbench
    const { host, root } = mountHost()
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb,
        children: createElement(SsisShellActionsContext.Provider, { value: stubShellActions() }, createElement(WorkbenchEditorArea, { adapter: createSsisTabAdapter(wb) }))
      }))
    })
    const tab = host.querySelector(`[data-tab-id="${CSS.escape(first.id)}"]`)!.closest<HTMLElement>('.dv-tab')!
    const layer = document.body.appendChild(document.createElement('div')), item = layer.appendChild(document.createElement('button'))
    layer.className = 'menu-layer'
    // The drawn menu takes the focus from the tab; one that closes before that leaves it there.
    for (const drawn of [true, false]) {
      ;(document.activeElement as HTMLElement | null)?.blur()
      expect(document.activeElement).toBe(document.body)
      await act(async () => {
        tab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2 }))
        tab.focus()
        tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))
      })
      expect([menus.menuTab(), document.activeElement === tab]).toEqual([first.id, true])
      if (drawn) item.focus()
      await act(async () => { menus.close('escape') })
      expect(fx.ssisDocuments.getSnapshot().activeId).toBe(second.id)
      expect(document.activeElement).toBe(host.querySelector(`[data-ssis-doc-panel="${CSS.escape(second.id)}"]`))
    }
  })

  it('closes an offline SemanticDiffView via file.close even when no SSIS solution is open', async () => {
    const fx = workbenchFixture({ platform: 'win32' })
    cleanups.push(fx.dispose)
    fx.workspace.switchTo('ssis')

    expect(fx.context.getState('ssis').ssisSolutionOpen).toBe(false)
    expect(fx.context.getState('ssis').hasActiveDocument).toBe(false)
    expect(fx.commands.isEnabled('file.close')).toBe(false)

    const diff = fx.ssisDocuments.openSemanticDiff({ name: 'Offline Diff', initialMode: 'localFile' })
    expect(fx.context.getState('ssis').ssisSolutionOpen).toBe(false)
    expect(fx.context.getState('ssis').hasActiveDocument).toBe(true)
    expect(fx.commands.isEnabled('file.close')).toBe(true)

    expect(await fx.commands.execute('file.close', undefined, 'keybinding')).toBe(true)
    expect(fx.ssisDocuments.get(diff.id)).toBeUndefined()
    expect(fx.ssisDocuments.getSnapshot().documents).toHaveLength(0)
    expect(fx.context.getState('ssis').hasActiveDocument).toBe(false)
  })

  it('supports document.pin, document.moveLeft/Right, document.next/previous, goToQuery1..9, file.closeToRight, file.closeOthers, and file.closeAll in SSIS without mutating SQL Workbench', async () => {
    const fx = workbenchFixture({ platform: 'win32' })
    cleanups.push(fx.dispose)

    // Open 2 SQL tabs first to verify complete SQL isolation.
    const sql1 = fx.documents.create('Query1.sql', 'SELECT 1', 'master')
    const sql2 = fx.documents.create('Query2.sql', 'SELECT 2', 'master')

    fx.workspace.switchTo('ssis')
    const t1 = fx.ssisDocuments.openOverview('sol-1', 'Overview')
    const t2 = fx.ssisDocuments.openConnections('proj-1', 'SalesEtl', 'sol-1')
    const t3 = fx.ssisDocuments.openProjectParams('proj-1', 'SalesEtl', 'sol-1')
    const t4 = fx.ssisDocuments.openEnvMatrix('proj-1', 'SalesEtl', 'sol-1')

    expect(fx.context.getState('ssis').multipleDocuments).toBe(true)
    expect(fx.context.getState('ssis').hasActiveDocument).toBe(true)

    // Go to Query 1..4 / Last Query and Next/Previous tab cycling in SSIS.
    expect(await fx.commands.execute('document.goToQuery1', undefined, 'keybinding')).toBe(true)
    expect(fx.ssisDocuments.getSnapshot().activeId).toBe(t1.id)
    expect(await fx.commands.execute('document.next', undefined, 'keybinding')).toBe(true)
    expect(fx.ssisDocuments.getSnapshot().activeId).toBe(t2.id)
    expect(await fx.commands.execute('document.previous', undefined, 'keybinding')).toBe(true)
    expect(fx.ssisDocuments.getSnapshot().activeId).toBe(t1.id)
    expect(await fx.commands.execute('document.goToLastQuery', undefined, 'keybinding')).toBe(true)
    expect(fx.ssisDocuments.getSnapshot().activeId).toBe(t4.id)

    // Move tab left/right in SSIS.
    expect(await fx.commands.execute('document.moveLeft', { tabId: t4.id }, 'menu')).toBe(true)
    expect(fx.ssisDocuments.getSnapshot().documents.map(d => d.id)).toEqual([t1.id, t2.id, t4.id, t3.id])
    expect(await fx.commands.execute('document.moveRight', { tabId: t4.id }, 'menu')).toBe(true)
    expect(fx.ssisDocuments.getSnapshot().documents.map(d => d.id)).toEqual([t1.id, t2.id, t3.id, t4.id])

    // Pin tab toggles pinned state and updates dynamic title Pin Tab -> Unpin Tab.
    expect(fx.commands.titleFor('document.pin', { tabId: t3.id })).toBe('Pin Tab')
    expect(await fx.commands.execute('document.pin', { tabId: t3.id }, 'menu')).toBe(true)
    expect(fx.ssisDocuments.get(t3.id)?.pinned).toBe(true)
    expect(fx.commands.titleFor('document.pin', { tabId: t3.id })).toBe('Unpin Tab')

    // Close to the Right on t1 closes unpinned tabs to its right (t2, t4) while sparing pinned t3!
    expect(await fx.commands.execute('file.closeToRight', { tabId: t1.id }, 'menu')).toBe(true)
    expect(fx.ssisDocuments.getSnapshot().documents.map(d => d.id)).toEqual([t1.id, t3.id])

    // Close Others on t3 closes unpinned t1, leaving pinned t3.
    expect(await fx.commands.execute('file.closeOthers', { tabId: t3.id }, 'menu')).toBe(true)
    expect(fx.ssisDocuments.getSnapshot().documents.map(d => d.id)).toEqual([t3.id])

    // Unpin t3 and Close All -> 0 SSIS tabs.
    expect(await fx.commands.execute('document.pin', { tabId: t3.id }, 'menu')).toBe(true)
    expect(fx.ssisDocuments.get(t3.id)?.pinned).toBe(false)
    expect(await fx.commands.execute('file.closeAll', undefined, 'menu')).toBe(true)
    expect(fx.ssisDocuments.getSnapshot().documents).toHaveLength(0)

    // SQL Workbench documents & activeId are 100% untouched!
    expect(fx.documents.getSnapshot().documents.map(d => d.id)).toEqual([sql1.id, sql2.id])
    expect(fx.documents.getSnapshot().activeId).toBe(sql2.id)
  })

  it('supports splitting SSIS tabs into editor groups and file.closeToRight scoped to the target group', async () => {
    const fx = workbenchFixture({ platform: 'win32' })
    cleanups.push(fx.dispose)
    fx.workspace.switchTo('ssis')
    const a = fx.ssisDocuments.openOverview('sol-1', 'Overview')
    const b = fx.ssisDocuments.openConnections('proj-1', 'SalesEtl', 'sol-1')
    const c = fx.ssisDocuments.openProjectParams('proj-1', 'SalesEtl', 'sol-1')
    const d = fx.ssisDocuments.openEnvMatrix('proj-1', 'SalesEtl', 'sol-1')

    const moves: unknown[] = []
    const hostSub = fx.ssisEditorGroups.attach({
      move: (id, to) => moves.push([id, to]),
      focusGroup: vi.fn(),
      join: vi.fn(),
      capture: () => undefined,
      restore: () => {},
      focusedDocument: () => b.id,
      focusTab: vi.fn()
    })
    cleanups.push(() => hostSub.dispose())

    fx.ssisEditorGroups.update({
      groups: [
        { id: 'g1', documents: [a.id, b.id, c.id], active: b.id },
        { id: 'g2', documents: [d.id], active: d.id }
      ],
      activeGroup: 'g1'
    })

    expect(fx.context.getState('ssis').multipleEditorGroups).toBe(true)
    expect(await fx.commands.execute('editor.splitRight', { tabId: b.id }, 'menu')).toBe(true)
    expect(moves).toEqual([[b.id, { split: 'right', beside: 'g1' }]])

    // file.closeToRight on a in group g1 closes b and c (in g1), leaving d (in g2) untouched!
    expect(await fx.commands.execute('file.closeToRight', { tabId: a.id }, 'menu')).toBe(true)
    expect(fx.ssisDocuments.getSnapshot().documents.map(doc => doc.id)).toEqual([a.id, d.id])

    // Neither has a tab beside it in its own group, so there are no others to close.
    fx.ssisEditorGroups.update({ groups: [{ id: 'g1', documents: [a.id], active: a.id }, { id: 'g2', documents: [d.id], active: d.id }], activeGroup: 'g1' })
    expect(fx.commands.isEnabled('file.closeOthers', { tabId: a.id })).toBe(false)
    const e = fx.ssisDocuments.openConnections('proj-1', 'SalesEtl', 'sol-1')
    fx.ssisEditorGroups.update({ groups: [{ id: 'g1', documents: [a.id, e.id], active: e.id }, { id: 'g2', documents: [d.id], active: d.id }], activeGroup: 'g1' })
    expect(await fx.commands.execute('file.closeOthers', { tabId: a.id }, 'menu')).toBe(true)
    expect(fx.ssisDocuments.getSnapshot().documents.map(doc => doc.id)).toEqual([a.id, d.id])
  })

  it('resolves documentTab.context with SSIS label/items (excluding SQL-only items) while preserving SQL Query tab menu', () => {
    const fx = workbenchFixture({ platform: 'win32' })
    cleanups.push(fx.dispose)

    const sqlDoc = fx.documents.create('Query1.sql', 'SELECT 1', 'master')
    const sqlTarget = { kind: 'documentTab' as const, tabId: sqlDoc.id, workspace: 'sql' as const }
    expect(contextMenuLabel('documentTab.context', sqlTarget)).toBe('Query tab')
    const sqlItems = fx.menus.resolve('documentTab.context', sqlTarget)
      .flatMap(item => item.kind === 'command' ? [item.id] : [])
    expect(sqlItems).toContain('file.saveAs')
    expect(sqlItems).toContain('file.reopenClosed')
    expect(sqlItems).toContain('document.rename')
    expect(sqlItems).toContain('file.closeToRight')
    expect(sqlItems).toContain('document.pin')

    fx.workspace.switchTo('ssis')
    const ssisDoc = fx.ssisDocuments.openOverview('sol-1', 'Overview')
    const ssisTarget = { kind: 'documentTab' as const, tabId: ssisDoc.id, workspace: 'ssis' as const }
    expect(contextMenuLabel('documentTab.context', ssisTarget)).toBe('Document tab')
    const ssisResolved = fx.menus.resolve('documentTab.context', ssisTarget)
    const ssisItems = ssisResolved
      .flatMap(item => item.kind === 'command' ? [item.id] : [])
    expect(ssisResolved.find(item => item.kind === 'command' && item.id === 'document.pin')).toMatchObject({ title: 'Pin Tab' })
    fx.ssisDocuments.setPinned(ssisDoc.id, true)
    expect(fx.menus.resolve('documentTab.context', ssisTarget).find(item => item.kind === 'command' && item.id === 'document.pin')).toMatchObject({ title: 'Unpin Tab' })
    fx.ssisDocuments.setPinned(ssisDoc.id, false)
    expect(ssisItems).toEqual([
      'file.save',
      'file.close',
      'file.closeOthers',
      'file.closeToRight',
      'file.closeAll',
      'document.pin',
      'document.moveLeft',
      'document.moveRight',
      'editor.increaseTabRows',
      'editor.decreaseTabRows',
      'editor.splitRight',
      'editor.splitDown',
      'editor.moveToNextGroup',
      'editor.moveToPreviousGroup',
      'editor.moveToNewWindow'
    ])
    expect(ssisItems).not.toContain('file.saveAs')
    expect(ssisItems).not.toContain('file.reopenClosed')
    expect(ssisItems).not.toContain('file.copyPath')
    expect(ssisItems).not.toContain('file.revealInFolder')
    expect(ssisItems).not.toContain('document.rename')
    expect(actsOnTab('file.closeToRight')).toBe(true)
    expect(actsOnTab('document.pin')).toBe(true)
  })

  it('routes KeybindingService keyArgs to focused SSIS tab and lets Ctrl+K chords pass into ScriptEditorTab Monaco', async () => {
    const fx = workbenchFixture({ platform: 'win32' })
    cleanups.push(fx.dispose)
    fx.workspace.switchTo('ssis')
    const a = fx.ssisDocuments.openOverview('sol-1', 'Overview')
    const b = fx.ssisDocuments.openConnections('proj-1', 'SalesEtl', 'sol-1')

    const hostSub = fx.ssisEditorGroups.attach({
      move: vi.fn(),
      focusGroup: vi.fn(),
      join: vi.fn(),
      capture: () => undefined,
      restore: () => {},
      focusedDocument: () => a.id,
      focusTab: vi.fn()
    })
    cleanups.push(() => hostSub.dispose())

    // Simulate Delete on a focused SSIS tab -> keyArgs passes { tabId: a.id }, closing `a` even though `b` is active!
    const tabEl = document.createElement('div')
    tabEl.dataset.documentTab = ''
    document.body.append(tabEl)
    const kb = new KeybindingService({
      platform: 'win32',
      commands: fx.commands,
      context: { get: () => ({ ...fx.context.getState('ssis'), documentTabFocus: true }) },
      modalOpen: () => false,
      workspace: () => 'ssis',
      keyArgs: cmd => actsOnTab(cmd) ? { tabId: fx.ssisEditorGroups.focusedDocument()! } : undefined,
      editorHasTextFocus: () => fx.ssisDocuments.scripts.hasEditorTextFocus(document),
      editorContains: target => !!target && fx.ssisDocuments.scripts.containsTarget(target as Node)
    })
    cleanups.push(() => kb.dispose())

    expect(fx.ssisDocuments.getSnapshot().activeId).toBe(b.id)
    const delEvent = new KeyboardEvent('keydown', { key: 'Delete', code: 'Delete', cancelable: true })
    Object.defineProperty(delEvent, 'target', { value: tabEl })
    kb.handleKeyDown(delEvent)
    await vi.waitFor(() => expect(fx.ssisDocuments.get(a.id)).toBeUndefined())
    expect(fx.ssisDocuments.get(b.id)).toBeDefined()

    // Register a live ScriptEditorTab Monaco editor in ScriptSessionStore: Ctrl+K must pass through to Monaco (not eaten by workbench).
    const monacoHost = document.createElement('div')
    document.body.append(monacoHost)
    const fakeEditor = {
      getContainerDomNode: () => monacoHost,
      hasTextFocus: () => true,
      focus: vi.fn()
    }
    const edReg = fx.ssisDocuments.scripts.registerEditor(fakeEditor as never)
    cleanups.push(() => edReg.dispose())

    const ctrlK = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, cancelable: true })
    Object.defineProperty(ctrlK, 'target', { value: monacoHost })
    kb.handleKeyDown(ctrlK)
    expect(ctrlK.defaultPrevented).toBe(false)
  })

  it('supports collapsible ConnectionManagersTray (controlled & uncontrolled) and CSS height/hide rules', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toContain('.ssis-conn-tray.is-collapsed { height: 30px; }')
    expect(css).toContain('.ssis-conn-tray.is-collapsed .ssis-conn-tray-body { display: none; }')
    expect(css).not.toContain('.ssis-pkg-tab')
    expect(css).not.toContain('.ssis-doc-tabstrip')

    const shellLines = readFileSync('src/renderer/src/ssis-studio/Shell.tsx', 'utf8').split('\n').length
    expect(shellLines).toBeLessThan(500)
    const shellSrc = readFileSync('src/renderer/src/ssis-studio/Shell.tsx', 'utf8')
    for (const removed of ['syncSinglePanelHeaders', 'SsisPackageTab', 'SsisScriptTab', 'SsisProjectParamsTab', 'SsisStartPanel', 'SsisCenterSurface', 'ssis-doc-tabstrip']) {
      expect(shellSrc).not.toContain(removed)
    }

    const onToggle = vi.fn()
    const { host, root } = mountHost()
    const baseProps = {
      projectName: 'SalesEtl',
      connections: [],
      testResults: {},
      testingIds: new Set<string>(),
      trusted: true,
      loading: false,
      onOpenStudioTab: vi.fn(),
      onNewConnection: vi.fn(),
      onEditConnection: vi.fn(),
      onTestConnection: vi.fn(),
      onTestAll: vi.fn(),
      onOpenExpression: vi.fn(),
      onOpenInSqlWorkbench: vi.fn()
    }

    act(() => {
      root.render(createElement(ConnectionManagersTray, { ...baseProps, collapsed: false, onToggleCollapse: onToggle }))
    })
    const section = host.querySelector('section.ssis-conn-tray')!
    expect(section.classList.contains('is-collapsed')).toBe(false)
    expect(section.querySelector('.ssis-conn-tray-body')?.hasAttribute('hidden')).toBe(false)
    const toggleBtn = host.querySelector<HTMLButtonElement>('.ssis-conn-tray-toggle')!
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
    act(() => { toggleBtn.click() })
    expect(onToggle).toHaveBeenCalledTimes(1)

    act(() => {
      root.render(createElement(ConnectionManagersTray, { ...baseProps, collapsed: true, onToggleCollapse: onToggle }))
    })
    expect(section.classList.contains('is-collapsed')).toBe(true)
    expect(section.querySelector('.ssis-conn-tray-body')?.hasAttribute('hidden')).toBe(true)
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
  })

  it('closes SSIS tab via adapter even while a SQL popout holds OS focus, and focuses popout/empty panels cleanly', async () => {
    const fx = workbenchFixture({ platform: 'win32' })
    cleanups.push(fx.dispose)
    const sqlDoc = fx.documents.create('Query1.sql', 'SELECT 1', 'master')
    fx.workspace.switchTo('ssis')
    const ssisDoc1 = fx.ssisDocuments.openOverview('sol-1', 'Overview')
    const ssisDoc2 = fx.ssisDocuments.openConnections('proj-1', 'SalesEtl', 'sol-1')

    const adapter = createSsisTabAdapter({
      commands: fx.commands,
      ssisDocuments: fx.ssisDocuments,
      ssisEditorGroups: fx.ssisEditorGroups,
      ssisStudio: fx.ssisStudio
    } as unknown as Workbench)

    // Register a focused SQL popout window so windows.activeWorkspace() reports 'sql' while Main is in SSIS.
    const fakeSqlPopout = {
      closed: false,
      document: { hasFocus: () => true, querySelector: () => null },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn()
    } as unknown as Window
    const regSqlPopout = windows.add(fakeSqlPopout, { workspace: 'sql', popoutKind: 'editor' })
    cleanups.push(() => regSqlPopout.dispose())
    expect(windows.activeWorkspace()).toBe('sql')

    // Closing an SSIS tab through the adapter must still close SSIS (not misfire into SQL FileService).
    adapter.close(ssisDoc2.id, 'toolbar')
    await vi.waitFor(() => expect(fx.ssisDocuments.get(ssisDoc2.id)).toBeUndefined())
    expect(fx.ssisDocuments.get(ssisDoc1.id)).toBeDefined()
    expect(fx.documents.get(sqlDoc.id)).toBeDefined()

    // focusDocument falls back to the focusable [data-ssis-doc-panel][tabindex="-1"] host when no child controls exist.
    const emptyPanel = document.createElement('div')
    emptyPanel.className = 'document-view ssis-doc-panel'
    emptyPanel.dataset.ssisDocPanel = ssisDoc1.id
    emptyPanel.tabIndex = -1
    document.body.append(emptyPanel)
    const emptyFocusSpy = vi.spyOn(emptyPanel, 'focus')
    adapter.focusDocument(ssisDoc1.id)
    expect(emptyFocusSpy).toHaveBeenCalledTimes(1)

    // A package drawn there takes it on its canvas, though the designer's bar comes first; never on a canvas that is hidden.
    emptyPanel.innerHTML = '<button class="ssis-sub-tab"></button><div hidden><div class="ssis-canvas-surface" tabindex="0"></div></div><div class="ssis-canvas-surface" tabindex="0" id="shown-canvas"></div>'
    adapter.focusDocument(ssisDoc1.id)
    expect(document.activeElement?.id).toBe('shown-canvas')

    // focusDocument finds panels hosted in an SSIS popout window, raises that window, and focuses its panel.
    const popoutPanel = document.createElement('div')
    popoutPanel.className = 'document-view ssis-doc-panel'
    popoutPanel.dataset.ssisDocPanel = 'ssis-popout-doc'
    popoutPanel.tabIndex = -1
    const popoutFocusSpy = vi.spyOn(popoutPanel, 'focus')
    const fakeSsisPopout = {
      closed: false,
      document: {
        hasFocus: () => false,
        querySelector: (selector: string) => selector.includes('ssis-popout-doc') ? popoutPanel : null
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn()
    } as unknown as Window
    const regSsisPopout = windows.add(fakeSsisPopout, { workspace: 'ssis', popoutKind: 'editor' })
    cleanups.push(() => regSsisPopout.dispose())

    adapter.focusDocument('ssis-popout-doc')
    expect(fakeSsisPopout.focus).toHaveBeenCalledTimes(1)
    expect(popoutFocusSpy).toHaveBeenCalledTimes(1)
  })
})
