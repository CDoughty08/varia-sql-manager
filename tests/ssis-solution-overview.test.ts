// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisProjectSummary, SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import SolutionOverviewTab from '../src/renderer/src/ssis-studio/SolutionOverviewTab'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn() })

const project = (id: string, name: string, state: SsisProjectSummary['state'], extra: Partial<SsisProjectSummary> = {}): SsisProjectSummary => ({
  id, projectKey: id, name, relativePath: `${name}/${name}.dtproj`, isExternal: false, trusted: true, state, vaultUnlocked: false, startup: false,
  deploymentModel: 'Project', targetServerVersion: 'SQLServer2022', protectionLevel: 'DontSaveSensitive', requiresPassword: false,
  hasProjectParams: state === 'loaded', projectParamCount: 0, sensitiveParamCount: 0,
  packages: state === 'loaded' ? [{ id: `${id}-pkg`, name: 'LoadSales.dtsx', relativePath: 'LoadSales.dtsx', protectionLevel: 'DontSaveSensitive', executableCount: 1, entryPoint: true, hasLayoutSidecar: false }] : [],
  connectionManagers: [], externalScripts: [], variaLayouts: [], ...extra
})
const solution = (projects: readonly SsisProjectSummary[], trusted = true): SsisWorkspaceSnapshot => ({
  kind: 'solution', solutionId: 'sln-1', name: 'Retail', format: 'sln', displayLocation: 'Retail/Retail.sln', trusted, vaultAvailable: true,
  hostState: { supported: true, status: 'standby', installedBands: ['16.0'] }, projects: [...projects]
})

function setup(initial: SsisWorkspaceSnapshot) {
  const studio = new SsisStudioService({ platform: 'win32' } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
  const publish = (workspace: SsisWorkspaceSnapshot, busy = false) =>
    (studio as unknown as { publish(next: unknown): void }).publish({ ...studio.getSnapshot(), workspace, workspaces: [workspace], activeSolutionId: 'sln-1', busy })
  publish(initial)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => { root.unmount() }); host.remove(); studio.dispose() })
  const emptySnapshot = {}
  const workbench = {
    platform: 'win32', ssisStudio: studio, ssisDocuments: { properties: { select: vi.fn(), open: vi.fn() } },
    theme: { subscribe: () => () => {}, getSnapshot: () => emptySnapshot, accent: (color?: string) => color }
  } as unknown as Workbench
  const calls = { load: vi.fn(), unload: vi.fn(), unlock: vi.fn(), startup: vi.fn(), favorite: vi.fn() }
  act(() => {
    root.render(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(SolutionOverviewTab, {
        solutionId: 'sln-1', onCloseSolution: vi.fn(), onLoadProject: calls.load, onUnloadProject: calls.unload, onOpenUnlockModal: calls.unlock,
        onSetStartupProject: calls.startup, onTrustWorkspace: vi.fn(), onManageVault: vi.fn(), onOpenProjectParams: vi.fn(), onOpenEnvMatrix: vi.fn(),
        onOpenConnections: vi.fn(), onOpenPackageVariables: vi.fn(), onOpenPackage: vi.fn(), onOpenDeployModal: vi.fn(), onOpenSemanticDiff: vi.fn(),
        onToggleFavorite: calls.favorite, onEditAppearance: vi.fn()
      })
    }))
  })
  const buttons = (scope: string) => [...host.querySelectorAll<HTMLButtonElement>(`${scope} button`)]
  const card = (name: string) => [...host.querySelectorAll<HTMLElement>('.ssis-project-card')].find(item => item.querySelector('strong')?.textContent === name)!
  const cardButton = (name: string, label: string) => [...card(name).querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === label)!
  return { host, calls, buttons, card, cardButton, publish: (ws: SsisWorkspaceSnapshot, busy = false) => act(() => { publish(ws, busy) }) }
}
const labels = (items: readonly HTMLElement[]) => items.map(item => item.textContent)

describe('SSIS solution overview', () => {
  it('adds and removes the solution stripe without indenting the overview header', () => {
    const workspace = solution([project('a', 'Sales', 'loaded')])
    const ui = setup(workspace)
    const header = ui.host.querySelector<HTMLElement>('.ssis-overview-header')!
    const stripe = () => header.querySelector<HTMLElement>('.ssis-overview-stripe')
    expect(stripe()).toBeNull()
    ui.publish({ ...workspace, color: '#009966' })
    expect(stripe()?.style.background).toBeTruthy()
    expect(stripe()?.getAttribute('aria-hidden')).toBe('true')
    expect(header.style.borderLeft).toBe('')
    expect(header.style.paddingLeft).toBe('')
    ui.publish(workspace)
    expect(stripe()).toBeNull()
  })

  it('keeps the Favorite label and focus while toggling its star and pressed state', () => {
    const workspace = solution([project('a', 'Sales', 'loaded')])
    const ui = setup(workspace), actions = () => ui.buttons('.ssis-overview-actions')
    const favorite = actions()[0]!, before = labels(actions())
    expect(before.slice(0, 2)).toEqual(['Favorite', 'Color & Alias…'])
    favorite.focus()
    for (const next of [true, false]) {
      act(() => { favorite.click() })
      expect(ui.calls.favorite).toHaveBeenLastCalledWith({ solutionId: 'sln-1', favorite: next })
      ui.publish({ ...workspace, favorite: !next }, true)
      favorite.blur()
      ui.publish({ ...workspace, favorite: next })
      expect(labels(actions())).toEqual(before)
      expect(favorite.getAttribute('aria-pressed')).toBe(String(next))
      expect(favorite.title).toBe(next ? 'Remove from Favorites' : 'Add to Favorites')
      expect(favorite.querySelector('[data-icon]')?.getAttribute('data-icon')).toBe(next ? 'star-full' : 'star-empty')
      expect(document.activeElement).toBe(favorite)
    }
  })

  it('keeps every button in place when a project is unloaded, disabled with the reason, and counts what is loaded', () => {
    const loaded = solution([project('a', 'Sales', 'loaded', { startup: true }), project('b', 'Secure', 'locked')])
    const unloaded = solution([project('a', 'Sales', 'unloaded', { startup: true }), project('b', 'Secure', 'locked')])
    const ui = setup(loaded)
    const header = labels(ui.buttons('.ssis-overview-actions'))
    const inCard = labels([...ui.card('Sales').querySelectorAll('button')])
    expect(ui.host.querySelector('[aria-label="Solution summary"]')?.textContent).toContain('1 of 2 loaded · 1 locked')
    expect(ui.host.querySelector('.ssis-conn-tray-title')?.textContent).toContain('Sales')

    ui.publish(unloaded)
    expect(labels(ui.buttons('.ssis-overview-actions'))).toEqual(header)
    for (const label of ['Find in Solution', 'Build & Deploy…']) {
      const button = ui.buttons('.ssis-overview-actions').find(item => item.textContent === label)!
      expect(button.disabled, label).toBe(true)
      expect(button.title, label).toBe('Load a project first.')
    }
    const after = [...ui.card('Sales').querySelectorAll('button')]
    expect(after).toHaveLength(inCard.length)
    expect(labels(after).filter((label, index) => label !== inCard[index])).toEqual(['Open Package'])
    expect(after.filter(item => !item.disabled).map(item => item.textContent)).toEqual(['Load Project'])
    expect(after.slice(2).every(item => item.title === 'Load this project first.')).toBe(true)
    expect(ui.host.querySelector('[aria-label="Solution summary"]')?.textContent).toContain('0 of 2 loaded · 1 locked')
    // The tray stays on the project it showed, and says why it is empty.
    expect(ui.host.querySelector('.ssis-conn-tray-title')?.textContent).toContain('Sales')
    expect(ui.host.querySelector('.ssis-conn-tray-body')?.textContent).toBe('Load Sales to see its connection managers.')
  })

  it('draws the same buttons in a card whatever state its project is in, with or without a Project.params', () => {
    const ui = setup(solution([project('b', 'Secure', 'locked')]))
    const shown = () => [...ui.card('Secure').querySelectorAll<HTMLButtonElement>('button')]
    const names = () => labels(shown()).map(label => label!.replace(/^(Unlock Project…|Load Project)$/, 'Unlock or load').replace(/^Open .*/, 'Open'))
    const locked = names()
    expect(locked.slice(0, 4)).toEqual(['Unlock or load', 'Unload', 'Open', 'Project.params'])
    for (const [state, enabled] of [['loaded', 'Unload'], ['unloaded', 'Load Project'], ['error', undefined]] as const) {
      ui.publish(solution([project('b', 'Secure', state, { hasProjectParams: false })]))
      expect(names(), state).toEqual(locked)
      expect(shown().find(item => !item.disabled)?.textContent, state).toBe(enabled)
      expect(shown().filter(item => item.disabled && !item.title).map(item => item.textContent), state).toEqual([])
    }
    ui.publish(solution([project('b', 'Secure', 'loaded', { hasProjectParams: false })]))
    expect(ui.cardButton('Secure', 'Project.params').title).toBe('This project has no Project.params file.')
  })

  it('keeps focus on the card whose button was pressed', () => {
    const unloadedSales = project('a', 'Sales', 'unloaded'), loadedSales = project('a', 'Sales', 'loaded'), secure = project('b', 'Secure', 'locked')
    const ui = setup(solution([loadedSales, secure]))
    const press = (name: string, label: string, next: SsisWorkspaceSnapshot, before: SsisWorkspaceSnapshot) => {
      const button = ui.cardButton(name, label)
      button.focus()
      act(() => { button.click() })
      ui.publish(before, true)
      // A browser drops focus from a button that is disabled while its action runs.
      ;(document.activeElement as HTMLElement | null)?.blur()
      ui.publish(next, true)
      ui.publish(next)
    }
    press('Sales', 'Unload', solution([unloadedSales, secure]), solution([loadedSales, secure]))
    expect(ui.calls.unload).toHaveBeenCalledWith('a')
    expect(document.activeElement).toBe(ui.cardButton('Sales', 'Load Project'))
    press('Sales', 'Load Project', solution([loadedSales, secure]), solution([unloadedSales, secure]))
    expect(ui.calls.load).toHaveBeenCalledWith('a')
    expect(document.activeElement).toBe(ui.cardButton('Sales', 'Unload'))
    press('Sales', 'Set as Startup', solution([{ ...loadedSales, startup: true }, secure]), solution([loadedSales, secure]))
    expect(ui.calls.startup).toHaveBeenCalledWith('a')
    expect(document.activeElement).toBe(ui.cardButton('Sales', 'Unload'))
    press('Secure', 'Unload', solution([loadedSales, project('b', 'Secure', 'unloaded')]), solution([loadedSales, secure]))
    expect(document.activeElement).toBe(ui.cardButton('Secure', 'Load Project'))
    ui.publish(solution([loadedSales, secure]))
    // Unlocking runs in its dialog, which never makes the page busy.
    const unlock = ui.cardButton('Secure', 'Unlock Project…')
    unlock.focus()
    act(() => { unlock.click() })
    ui.publish(solution([loadedSales, project('b', 'Secure', 'loaded')]))
    expect(ui.calls.unlock).toHaveBeenCalledWith('b')
    expect(document.activeElement).toBe(ui.cardButton('Secure', 'Unload'))
  })

  it('keeps the tray on the project it showed when the last one is unloaded, even one that is not first', () => {
    const ui = setup(solution([project('a', 'Sales', 'unloaded'), project('b', 'Finance', 'loaded')]))
    const title = () => ui.host.querySelector('.ssis-conn-tray-title')?.textContent
    expect(title()).toContain('Finance')
    ui.publish(solution([project('a', 'Sales', 'unloaded'), project('b', 'Finance', 'unloaded')]))
    expect(title()).toContain('Finance')
  })

  it('tells the folder\'s trust in its tile alone, so trusting it moves nothing on the page', () => {
    const projects = [project('a', 'Sales', 'loaded')]
    const ui = setup(solution(projects, false))
    const main = ui.host.querySelector('main')!
    const shape = () => [...main.querySelectorAll('*')].map(item => item.tagName).join()
    const before = shape()
    expect(main.textContent!.match(/Restricted/g)).toHaveLength(1)
    expect(ui.host.querySelector('[aria-label="Solution summary"]')?.textContent).toContain('Workspace trustRestricted')
    expect(ui.host.querySelector('[aria-label="Workspace trust notice"]')).toBeNull()
    ui.publish(solution(projects))
    expect(main.textContent!.match(/Trusted/g)).toHaveLength(1)
    expect(shape()).toBe(before)
  })

  it('fills one button at most: Build & Deploy, and not while the folder is restricted', () => {
    const projects = [project('a', 'Sales', 'loaded'), project('b', 'Secure', 'locked'), project('c', 'Old', 'unloaded')]
    const ui = setup(solution(projects))
    const filled = () => labels([...ui.host.querySelectorAll<HTMLElement>('button.primary')])
    expect(filled()).toEqual(['Build & Deploy…'])
    ui.publish(solution(projects, false))
    expect(filled()).toEqual([])
  })
})
