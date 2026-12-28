// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ssisProjectNameProblem } from '../src/shared/ssis-studio/project-name'
import { ssisCreateProjectSchema } from '../src/shared/ssis-studio/schemas'
import type { SsisProjectSummary, SsisVaultListResult, SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import { guardModals } from '../src/renderer/src/core/modal-guard'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import NewProjectModal from '../src/renderer/src/ssis-studio/NewProjectModal'
import SolutionExplorer from '../src/renderer/src/ssis-studio/SolutionExplorer'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import TrustBanner from '../src/renderer/src/ssis-studio/TrustBanner'
import UnlockModal from '../src/renderer/src/ssis-studio/UnlockModal'
import VaultModal from '../src/renderer/src/ssis-studio/VaultModal'
import { workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  return host
}

const sampleProjects: readonly SsisProjectSummary[] = [
  {
    id: 'proj-startup',
    name: 'EnterpriseWarehouse',
    projectKey: '11111111-1111-1111-1111-111111111111',
    relativePath: 'EnterpriseWarehouse\\EnterpriseWarehouse.dtproj',
    isExternal: false,
    trusted: false,
    state: 'loaded',
    vaultUnlocked: false,
    startup: true,
    deploymentModel: 'Project',
    targetServerVersion: 'SQLServer2022',
    protectionLevel: 'DontSaveSensitive',
    requiresPassword: false,
    hasProjectParams: true,
    projectParamCount: 4,
    sensitiveParamCount: 1,
    packages: [{ id: 'pkg-1', name: 'LoadSales.dtsx', relativePath: 'LoadSales.dtsx', entryPoint: true, protectionLevel: 'DontSaveSensitive', executableCount: 5, hasLayoutSidecar: true }],
    connectionManagers: [{ id: 'cm-1', name: 'DW_Target.conmgr', relativePath: 'DW_Target.conmgr', creationName: 'OLEDB', hasSensitive: true }],
    externalScripts: [{ id: 'sc-1', name: 'CleanseRows.cs', relativePath: 'Scripts\\CleanseRows.cs', packageName: 'LoadSales.dtsx', taskName: 'SCR Cleanse' }],
    variaLayouts: [{ id: 'ly-1', name: 'LoadSales.varia.json', relativePath: '.varia\\LoadSales.varia.json' }]
  },
  {
    id: 'proj-vaulted',
    name: 'FinanceSecure',
    projectKey: '22222222-2222-2222-2222-222222222222',
    relativePath: 'FinanceSecure\\FinanceSecure.dtproj',
    isExternal: false,
    trusted: false,
    state: 'loaded',
    vaultUnlocked: true,
    startup: false,
    deploymentModel: 'Project',
    targetServerVersion: 'SQLServer2022',
    protectionLevel: 'EncryptSensitiveWithPassword',
    requiresPassword: true,
    hasProjectParams: true,
    projectParamCount: 2,
    sensitiveParamCount: 2,
    packages: [{ id: 'pkg-2', name: 'PostLedger.dtsx', relativePath: 'PostLedger.dtsx', entryPoint: true, protectionLevel: 'EncryptSensitiveWithPassword', executableCount: 3, hasLayoutSidecar: false }],
    connectionManagers: [],
    externalScripts: [],
    variaLayouts: []
  },
  {
    id: 'proj-locked',
    name: 'PayrollEncrypted',
    projectKey: '33333333-3333-3333-3333-333333333333',
    relativePath: 'PayrollEncrypted\\PayrollEncrypted.dtproj',
    isExternal: false,
    trusted: false,
    state: 'locked',
    vaultUnlocked: false,
    startup: false,
    deploymentModel: 'Project',
    targetServerVersion: 'SQLServer2025',
    protectionLevel: 'EncryptAllWithPassword',
    requiresPassword: true,
    hasProjectParams: false,
    projectParamCount: 0,
    sensitiveParamCount: 0,
    packages: [],
    connectionManagers: [],
    externalScripts: [],
    variaLayouts: []
  },
  {
    id: 'proj-unloaded',
    name: 'LegacyArchive',
    projectKey: '44444444-4444-4444-4444-444444444444',
    relativePath: 'LegacyArchive\\LegacyArchive.dtproj',
    isExternal: false,
    trusted: false,
    state: 'unloaded',
    vaultUnlocked: false,
    startup: false,
    deploymentModel: 'Package',
    targetServerVersion: 'SQLServer2019',
    protectionLevel: 'DontSaveSensitive',
    requiresPassword: false,
    hasProjectParams: false,
    projectParamCount: 0,
    sensitiveParamCount: 0,
    packages: [],
    connectionManagers: [],
    externalScripts: [],
    variaLayouts: []
  }
]

const sampleWorkspace: SsisWorkspaceSnapshot = {
  kind: 'solution',
  solutionId: 'sol-1',
  name: 'ContosoAnalytics',
  displayLocation: 'Repos\\ContosoAnalytics.sln',
  format: 'sln',
  trusted: false,
  startupProjectId: 'proj-startup',
  projects: sampleProjects,
  vaultAvailable: true,
  hostState: { supported: true, status: 'standby', installedBands: ['16.0'] }
}

const sampleVault: SsisVaultListResult = {
  available: true,
  entries: [{ id: 'v-1', projectName: 'FinanceSecure', projectKey: '22222222-2222-2222-2222-222222222222', savedAt: '2026-12-04T12:00:00.000Z' }]
}

describe('SSIS Studio PR 2A UI & Dirty Close Guard', () => {
  it('renders SolutionExplorer with Startup, Vault, Locked, Unloaded states, TrustBanner, and non-blocking Unlock/Load/Unload actions', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const onUnlock = vi.fn()
    const onLoad = vi.fn()
    const onUnload = vi.fn()
    const onTrust = vi.fn()

    const host = mount(createElement(
      WorkbenchProvider,
      {
        workbench: fixture as unknown as Workbench,
        children: createElement(SolutionExplorer, {
          workspace: sampleWorkspace,
          recent: [],
          vault: sampleVault,
          filter: '',
          selectedNodeKey: null,
          busy: false,
          onFilterChange: vi.fn(),
          onSelectNode: vi.fn(),
          onOpenSolution: vi.fn(),
          onNewProject: vi.fn(),
          onImportSsisdb: vi.fn(),
          onOpenRecent: vi.fn(),
          onCloseSolution: vi.fn(),
          onLoadProject: onLoad,
          onUnloadProject: onUnload,
          onUnlockProject: onUnlock,
          onTrustWorkspace: onTrust,
          onManageVault: vi.fn()
        })
      }
    ))

    expect(host.textContent).toContain('ContosoAnalytics')
    expect(host.textContent).toContain('Restricted Mode')
    expect(host.textContent).toContain('1 encrypted project locked')
    expect(host.textContent).toContain('EnterpriseWarehouse')
    expect(host.textContent).toContain('FinanceSecure')
    expect(host.textContent).toContain('Vault')
    expect(host.textContent).toContain('PayrollEncrypted')
    expect(host.textContent).toContain('LegacyArchive')
    expect(host.textContent).toContain('LoadSales.dtsx')
    expect(host.textContent).toContain('Project.params')
    expect(host.textContent).toContain('Externalized Scripts')
    expect(host.textContent).toContain('.varia/')

    // Click Trust Folder
    const trustBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Trust Folder'))!
    act(() => { trustBtn.click() })
    expect(onTrust).toHaveBeenCalledOnce()

    // Click inline Unlock on PayrollEncrypted
    const lockedRow = host.querySelector('[data-ssis-project-id="proj-locked"]')!
    const unlockBtn = [...lockedRow.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Unlock PayrollEncrypted')!
    act(() => { unlockBtn.click() })
    expect(onUnlock).toHaveBeenCalledWith('proj-locked')

    // Click inline Load on LegacyArchive
    const unloadedRow = host.querySelector('[data-ssis-project-id="proj-unloaded"]')!
    const loadBtn = [...unloadedRow.querySelectorAll('button')].find(b => b.textContent?.includes('Load'))!
    act(() => { loadBtn.click() })
    expect(onLoad).toHaveBeenCalledWith('proj-unloaded')

    // Click inline Unload on EnterpriseWarehouse
    const startupRow = host.querySelector('[data-ssis-project-id="proj-startup"]')!
    expect(startupRow.className).toContain('is-startup')
    const unloadBtn = [...startupRow.querySelectorAll('button')].find(b => b.title === 'Unload Project')!
    act(() => { unloadBtn.click() })
    expect(onUnload).toHaveBeenCalledWith('proj-startup')
  })

  it('renders UnlockModal, VaultModal, NewProjectModal, and TrustBanner with accessible modal semantics', async () => {
    const onUnlock = vi.fn(async () => {})
    const onUnload = vi.fn(async () => {})
    const onClose = vi.fn()
    const host = mount(createElement(UnlockModal, {
      project: sampleProjects[2],
      otherLockedCount: 2,
      vaultAvailable: true,
      onUnlock,
      onUnloadInstead: onUnload,
      onClose
    }))

    const dialog = host.querySelector('[role="dialog"]')!
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(host.textContent).toContain('Also try this password on 2 other locked projects')
    expect(host.textContent).toContain('Remember in Varia encrypted storage')

    // Show/Hide toggles password input type
    const input = host.querySelector<HTMLInputElement>('#ssis-unlock-password')!
    expect(input.type).toBe('password')
    const toggle = host.querySelector<HTMLButtonElement>('.ssis-password-toggle')!
    act(() => { toggle.click() })
    expect(input.type).toBe('text')

    // VaultModal renders entries and Forget & Lock / Forget All
    const onForget = vi.fn(async () => {})
    const onForgetAll = vi.fn(async () => {})
    const vaultHost = mount(createElement(VaultModal, {
      vault: sampleVault,
      busy: false,
      onForget,
      onForgetAll,
      onClose: vi.fn()
    }))
    expect(vaultHost.textContent).toContain('FinanceSecure')
    const forgetBtn = [...vaultHost.querySelectorAll('button')].find(b => b.textContent?.includes('Forget & Lock'))!
    await act(async () => { forgetBtn.click() })
    expect(onForget).toHaveBeenCalledWith('v-1')
    const forgetAllBtn = [...vaultHost.querySelectorAll('button')].find(b => b.textContent?.includes('Forget All'))!
    await act(async () => { forgetAllBtn.click() })
    expect(onForgetAll).not.toHaveBeenCalled()
    const confirmForgetAllBtn = [...vaultHost.querySelectorAll('button')].find(b => b.textContent?.includes('Confirm Forget All'))!
    await act(async () => { confirmForgetAllBtn.click() })
    expect(onForgetAll).toHaveBeenCalledOnce()

    // NewProjectModal shows Clean-Git, SQL 2019/2022/2025, and Add to Open Solution toggle
    const newHost = mount(createElement(NewProjectModal, {
      initialMode: 'newSolution',
      canAddToSolution: true,
      openSolutionName: 'ContosoAnalytics',
      vaultAvailable: true,
      onPickFolder: vi.fn(async () => ({ locationId: 'loc-1', displayPath: 'C:\\Work' })),
      onCreate: vi.fn(async () => {}),
      onClose: vi.fn()
    }))
    expect(newHost.textContent).toContain('Add to ContosoAnalytics')
    expect(newHost.textContent).toContain('SQL Server 2025 (v17.0)')
    expect(newHost.textContent).toContain('Enable Clean-Git defaults')

    // TrustBanner standalone
    const onTrust = vi.fn()
    const trustHost = mount(createElement(TrustBanner, { folderLabel: 'ContosoAnalytics', onTrust }))
    expect(trustHost.textContent).toContain('ContosoAnalytics')
    // The second click of a double-click whose first one moved the banner under the pointer trusts nothing.
    const trustButton = [...trustHost.querySelectorAll('button')].find(b => b.textContent === 'Trust Folder')!
    act(() => { trustButton.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })) })
    expect(onTrust).not.toHaveBeenCalled()
    act(() => { trustButton.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    expect(onTrust).toHaveBeenCalledTimes(1)
  })

  it('shows each New SSIS Project error under its field, focuses the first one, and refuses a bad name before the backend does', async () => {
    const onCreate = vi.fn(async (_input: unknown): Promise<void> => { throw new Error('The folder is read-only.') })
    const onPickFolder = vi.fn(async () => ({ locationId: '6f9619ff-8b86-4d01-b42d-00cf4fc964ff', displayPath: 'C:\\Work' }))
    const scrolled: Element[] = []
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { scrolled.push(this) })
    const host = mount(createElement(NewProjectModal, { initialMode: 'newSolution', canAddToSolution: false, vaultAvailable: true, onPickFolder, onCreate, onClose: vi.fn() }))
    const field = (id: string) => host.querySelector<HTMLInputElement>(`#${id}`)!
    const messageOf = (id: string) => host.querySelector(`#${field(id).getAttribute('aria-describedby')}`)?.textContent
    const type = (id: string, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(id), value)
      field(id).dispatchEvent(new Event('input', { bubbles: true }))
    })
    const create = () => act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })

    type('ssis-new-project-name', 'bad/name*?')
    await create()
    expect(onCreate).not.toHaveBeenCalled()
    expect(messageOf('ssis-new-project-name')).toBe('Name cannot contain \\ / : * ? " < > or |.')
    expect(field('ssis-new-project-name').getAttribute('aria-invalid')).toBe('true')
    expect(field('ssis-new-solution-name').hasAttribute('aria-invalid')).toBe(false)
    expect(field('ssis-new-location').getAttribute('aria-invalid')).toBe('true')
    expect(messageOf('ssis-new-location-browse')).toBe('Choose a destination folder using Browse.')
    expect(document.activeElement).toBe(field('ssis-new-project-name'))
    expect(scrolled.at(-1)).toBe(field('ssis-new-project-name').closest('.ssis-form-field'))
    expect(host.querySelector('.connect-error')).toBeNull()

    // The message follows the name as it is typed, and goes when the name is right.
    type('ssis-new-project-name', 'nul')
    expect(messageOf('ssis-new-project-name')).toBe('Name uses a reserved Windows device name.')
    type('ssis-new-project-name', 'SalesEtl')
    expect(field('ssis-new-project-name').hasAttribute('aria-invalid')).toBe(false)

    await create()
    expect(document.activeElement).toBe(field('ssis-new-location-browse'))
    await act(async () => { field('ssis-new-location-browse').click() })
    expect(field('ssis-new-location').hasAttribute('aria-invalid')).toBe(false)

    // A failure no field can answer for comes into view above the buttons, and the button pressed, disabled meanwhile, has the focus again.
    const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!
    submit.focus()
    onCreate.mockImplementationOnce(async () => {
      // What the browser does once the button is disabled.
      submit.blur()
      expect(document.activeElement).toBe(document.body)
      throw new Error('The folder is read-only.')
    })
    await create()
    expect(document.activeElement).toBe(submit)
    expect(onCreate).toHaveBeenCalledTimes(1)
    expect(host.querySelector('.connect-error')!.textContent).toBe('The folder is read-only.')
    expect(scrolled.at(-1)).toBe(host.querySelector('.connect-error'))

    // The window's guard can answer the lost focus first, once the buttons are enabled again: that must not leave it on Close.
    const guard = guardModals(document), frames: FrameRequestCallback[] = [], answered: (Element | null)[] = []
    cleanups.push(() => guard.dispose())
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback))
    vi.mocked(Element.prototype.scrollIntoView).mockImplementation(() => {
      for (const frame of frames.splice(0)) { frame(0); answered.push(document.activeElement) }
    })
    onCreate.mockImplementationOnce(async () => { submit.blur(); throw new Error('The folder is read-only.') })
    await create()
    expect(answered).toEqual([host.querySelector('form')])
    expect(document.activeElement).toBe(submit)

    // The form and the request it sends refuse the same names.
    const accepts = (projectName: string) => ssisCreateProjectSchema.safeParse({ mode: 'addToSolution', projectName, deploymentModel: 'Project', targetServerVersion: 'SQLServer2022', protectionLevel: 'DontSaveSensitive', cleanGitMode: true }).success
    for (const name of ['Sales Etl', 'a'.repeat(128), 'a'.repeat(129), '', 'a.', '..', 'a:b', 'a\u0001b', 'com1.x', '.git', 'comet'])
      expect([name, accepts(name)]).toEqual([name, ssisProjectNameProblem(name) === undefined])
  })

  it('guards window close when dirty SSIS Studio documents exist (cancel, save, and discard)', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)

    const onSave = vi.fn(async () => true)
    const reg = fixture.ssisStudio.registerDirtyDocument(
      { id: 'dtsx:1', name: 'LoadSales.dtsx', revision: 1, projectId: 'proj-startup' },
      onSave
    )

    // Cancel keeps the window open
    fixture.api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    await fixture.commands.execute('window.close', undefined, 'menu')
    expect(fixture.api.confirmClose).toHaveBeenCalledWith('LoadSales.dtsx')
    expect(fixture.api.closeWindow).not.toHaveBeenCalled()

    // Save invokes onSave, clears dirty flag, and closes the window
    fixture.api.confirmClose.mockResolvedValueOnce({ ok: true, value: 'save' })
    await fixture.commands.execute('window.close', undefined, 'menu')
    expect(onSave).toHaveBeenCalledOnce()
    expect(fixture.api.closeWindow).toHaveBeenCalledOnce()
    reg.dispose()
  })

  it('confirmDirty saves and closes solution cleanly, and detects concurrent edits during save', async () => {
    const closeSpy = vi.fn(async () => ({
      ok: true as const,
      value: {
        kind: 'none' as const,
        name: '',
        displayLocation: '',
        trusted: false,
        projects: [],
        vaultAvailable: true,
        hostState: { supported: true, status: 'standby' as const }
      }
    }))
    const confirmClose = vi.fn<(...args: [string]) => Promise<{ ok: true; value: 'save' | 'discard' | 'cancel' }>>()
    const ssisService = new SsisStudioService({
      platform: 'win32',
      confirmClose,
      ssisStudio: {
        getWorkspace: vi.fn(async () => ({ ok: true as const, value: sampleWorkspace })),
        openSolutionDialog: vi.fn(),
        openStandaloneDialog: vi.fn(),
        pickProjectFolder: vi.fn(),
        createProject: vi.fn(),
        closeSolution: closeSpy,
        loadProject: vi.fn(),
        unloadProject: vi.fn(),
        unlockProject: vi.fn(),
        setStartupProject: vi.fn(),
        trustWorkspace: vi.fn(),
        revokeTrust: vi.fn(),
        listVault: vi.fn(async () => ({ ok: true as const, value: sampleVault })),
        forgetProjectPassword: vi.fn(),
        clearVault: vi.fn(),
        listRecent: vi.fn(async () => ({ ok: true as const, value: [] })),
        openRecent: vi.fn(),
        pinRecent: vi.fn(),
        removeRecent: vi.fn(),
        probeHost: vi.fn(),
        setSecret: vi.fn(),
        getProjectParams: vi.fn(),
        saveProjectParams: vi.fn(),
        getPackageVariables: vi.fn(),
        savePackageVariables: vi.fn(),
        evaluateExpression: vi.fn(),
        cancel: vi.fn(),
        loadPackageGraph: vi.fn(),
        savePackageGraph: vi.fn(),
        savePackageLayout: vi.fn(),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {}
      }
    })
    cleanups.push(() => ssisService.dispose())
    await Promise.resolve()
    await Promise.resolve()

    // 1. Normal save-and-close via closeSolution(): onSave returns true -> dirty flag cleared, closeSolution succeeds without false error.
    const onSaveOk = vi.fn(async () => true)
    ssisService.registerDirtyDocument(
      { id: 'dtsx:clean-save', name: 'CleanSave.dtsx', revision: 1, projectId: 'proj-startup' },
      onSaveOk
    )
    confirmClose.mockResolvedValueOnce({ ok: true, value: 'save' })
    await ssisService.closeSolution()
    expect(onSaveOk).toHaveBeenCalledOnce()
    expect(closeSpy).toHaveBeenCalledOnce()
    expect(ssisService.getSnapshot().error).toBe('')
    expect(ssisService.dirtyCloseGuard.dirtyDocuments()).toEqual([])

    // 1b. closePackageGuarded prompts before closing a dirty package tab (cancel keeps open; save saves and closes)
    ssisService.openPackage({ id: 'pkg-dirty', name: 'DirtyPkg.dtsx', projectId: 'proj-startup' })
    const onSavePkg = vi.fn(async () => true)
    ssisService.registerDirtyDocument(
      { id: 'pkg:pkg-dirty', name: 'DirtyPkg.dtsx', revision: 1, projectId: 'proj-startup' },
      onSavePkg
    )
    confirmClose.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    await expect(ssisService.closePackageGuarded('pkg-dirty')).resolves.toBe(false)
    expect(ssisService.getSnapshot().openPackages.some(p => p.id === 'pkg-dirty')).toBe(true)
    expect(onSavePkg).not.toHaveBeenCalled()

    confirmClose.mockResolvedValueOnce({ ok: true, value: 'save' })
    await expect(ssisService.closePackageGuarded('pkg-dirty')).resolves.toBe(true)
    expect(onSavePkg).toHaveBeenCalledOnce()
    expect(ssisService.getSnapshot().openPackages.some(p => p.id === 'pkg-dirty')).toBe(false)

    // 2. Concurrent edit during saveDocument(): newer dirty revision is NOT deleted and closeSolution reports conflict.
    let workspaceListener: ((ws: SsisWorkspaceSnapshot) => void) | undefined
    const ssisService2 = new SsisStudioService({
      platform: 'win32',
      confirmClose,
      ssisStudio: {
        getWorkspace: vi.fn(async () => ({ ok: true as const, value: sampleWorkspace })),
        openSolutionDialog: vi.fn(),
        openStandaloneDialog: vi.fn(),
        pickProjectFolder: vi.fn(),
        createProject: vi.fn(),
        closeSolution: closeSpy,
        loadProject: vi.fn(),
        unloadProject: vi.fn(),
        unlockProject: vi.fn(),
        setStartupProject: vi.fn(),
        trustWorkspace: vi.fn(),
        revokeTrust: vi.fn(),
        listVault: vi.fn(async () => ({ ok: true as const, value: sampleVault })),
        forgetProjectPassword: vi.fn(),
        clearVault: vi.fn(),
        listRecent: vi.fn(async () => ({ ok: true as const, value: [] })),
        openRecent: vi.fn(),
        pinRecent: vi.fn(),
        removeRecent: vi.fn(),
        probeHost: vi.fn(),
        setSecret: vi.fn(),
        getProjectParams: vi.fn(),
        saveProjectParams: vi.fn(),
        getPackageVariables: vi.fn(),
        savePackageVariables: vi.fn(),
        evaluateExpression: vi.fn(),
        cancel: vi.fn(),
        loadPackageGraph: vi.fn(),
        savePackageGraph: vi.fn(),
        savePackageLayout: vi.fn(),
        onWorkspaceChanged: listener => { workspaceListener = listener; return () => {} },
        onRecentChanged: () => () => {}
      }
    })
    cleanups.push(() => ssisService2.dispose())
    workspaceListener?.(sampleWorkspace)

    let resolveSave!: (ok: boolean) => void
    let markSaveStarted!: () => void
    const saveStarted = new Promise<void>(resolve => { markSaveStarted = resolve })
    ssisService2.registerDirtyDocument(
      { id: 'dtsx:race', name: 'Race.dtsx', revision: 1, projectId: 'proj-startup' },
      () => {
        markSaveStarted()
        return new Promise<boolean>(resolve => { resolveSave = resolve })
      }
    )
    confirmClose.mockResolvedValueOnce({ ok: true, value: 'save' })
    const closePromise = ssisService2.closeSolution()
    await saveStarted
    const newerReg = ssisService2.registerDirtyDocument(
      { id: 'dtsx:race', name: 'Race.dtsx', revision: 2, projectId: 'proj-startup' },
      async () => true
    )
    resolveSave(true)
    await closePromise
    expect(closeSpy).toHaveBeenCalledOnce()
    expect(ssisService2.dirtyCloseGuard.documentRevision('dtsx:race')).toBe(2)
    expect(ssisService2.getSnapshot().error).toContain('changed while saving')
    newerReg.dispose()
  })
})
