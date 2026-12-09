// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { SsisPackageGraphDto, SsisPackagePropertiesDto } from '../src/shared/ssis-studio/graph'
import type { SsisProjectPropertiesDto } from '../src/shared/ssis-studio/properties'
import {
  ControlFlowHistory,
  type PackageDesignerModel
} from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { createPackageLivePropertySource } from '../src/renderer/src/ssis-studio/properties/package-live-source'
import { SsisPropertiesStore } from '../src/renderer/src/ssis-studio/properties/properties-store'
import SsisPropertiesPane from '../src/renderer/src/ssis-studio/properties/SsisPropertiesPane'
import ProjectParamsTab from '../src/renderer/src/ssis-studio/ProjectParamsTab'
import { SsisConnectionsAndPackagesController } from '../src/renderer/src/ssis-studio/services/connections-and-packages'
import { emptySsisWorkspace, initialSsisStudioSnapshot, type DirtyEntry, type SsisServiceHost } from '../src/renderer/src/ssis-studio/services/types'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  act(() => { root.render(element) })
  return { host, rerender: (next: ReturnType<typeof createElement>) => act(() => { root.render(next) }) }
}

function setFieldValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

function samplePackageProps(): SsisPackagePropertiesDto {
  return {
    objectName: 'LoadSales',
    description: 'Initial package description',
    localeId: 1033,
    versionBuild: 1,
    protectionLevel: 'DontSaveSensitive',
    delayValidation: false,
    disableEventHandlers: false,
    maxConcurrentExecutables: -1,
    propertyExpressions: [],
    attributes: {}
  }
}

function sampleModel(): PackageDesignerModel {
  return {
    packageProperties: samplePackageProps(),
    executables: [
      {
        id: 'exec-1',
        refId: 'Package\\Exec SQL A',
        dtsId: '{11111111-1111-1111-1111-111111111111}',
        objectName: 'Exec SQL A',
        creationName: 'Microsoft.ExecuteSQLTask',
        kind: 'ExecuteSql',
        isContainer: false,
        disabled: false,
        delayValidation: false,
        hasDataFlow: false,
        dataFlowComponentCount: 0,
        executables: [],
        precedenceConstraints: [],
        eventHandlers: [],
        propertyExpressions: [],
        attributes: {}
      },
      {
        id: 'exec-2',
        refId: 'Package\\Exec SQL B',
        dtsId: '{22222222-2222-2222-2222-222222222222}',
        objectName: 'Exec SQL B',
        creationName: 'Microsoft.ExecuteSQLTask',
        kind: 'ExecuteSql',
        isContainer: false,
        disabled: false,
        delayValidation: true,
        hasDataFlow: false,
        dataFlowComponentCount: 0,
        executables: [],
        precedenceConstraints: [],
        eventHandlers: [],
        propertyExpressions: [],
        attributes: {}
      }
    ],
    precedenceConstraints: [
      {
        id: 'pc-1',
        refId: 'Package.PrecedenceConstraints[Constraint]',
        dtsId: '{44444444-4444-4444-4444-444444444444}',
        objectName: 'Constraint',
        fromRefId: 'Package\\Exec SQL A',
        toRefId: 'Package\\Exec SQL B',
        value: 'Success',
        evalOp: 'Constraint',
        logicalAnd: true,
        disabled: false
      }
    ],
    eventHandlers: [
      {
        id: 'eh-1',
        refId: 'Package.EventHandlers[OnError]',
        dtsId: '{33333333-3333-3333-3333-333333333333}',
        eventName: 'OnError',
        disabled: false,
        delayValidation: false,
        propertyExpressions: [],
        attributes: {},
        executables: [],
        precedenceConstraints: []
      }
    ],
    layout: {
      schemaVersion: 1,
      packageName: 'LoadSales',
      seededFromDesignTime: false,
      controlFlow: { nodes: {}, annotations: [] },
      dataFlows: {},
      eventHandlers: {}
    }
  }
}

describe('SSIS Properties Store & Live Package Source', () => {
  it('honors pin on selection changes and breaks pin on explicit open', () => {
    const store = new SsisPropertiesStore()
    const pkgTarget = { kind: 'package' as const, packageId: 'pkg-1', projectId: 'proj-1', packageName: 'LoadSales' }
    const execTarget = { kind: 'executable' as const, packageId: 'pkg-1', projectId: 'proj-1', executableId: 'exec-1', executableName: 'Exec SQL A' }

    store.select(pkgTarget)
    expect(store.target).toEqual(pkgTarget)
    store.setPinned(true)
    store.select(execTarget, 'selection')
    expect(store.target).toEqual(pkgTarget)

    store.open(execTarget)
    expect(store.target).toEqual(execTarget)
    expect(store.pinned).toBe(false)
    expect(store.getSnapshot().revealSeq).toBe(1)

    store.prune({ projectIds: new Set(['proj-1']), packageIds: new Set() })
    expect(store.target).toBeNull()
    store.dispose()
  })

  it('commits live Package, Multi-Select, Constraint, and Event Handler edits into ControlFlowHistory with Undo/Redo', () => {
    const history = new ControlFlowHistory(sampleModel())
    const meta: Pick<SsisPackageGraphDto, 'packageName' | 'relativePath' | 'dtsId' | 'refId' | 'protectionLevel' | 'packageProperties'> = {
      packageName: 'LoadSales',
      relativePath: 'LoadSales.dtsx',
      dtsId: '{00000000-0000-0000-0000-000000000001}',
      refId: 'Package',
      protectionLevel: 'DontSaveSensitive',
      packageProperties: samplePackageProps()
    }
    let rev = 0
    const listeners = new Set<() => void>()
    const saveSpy = vi.fn()
    const source = createPackageLivePropertySource({
      packageId: 'pkg-1',
      projectId: 'proj-1',
      getModel: () => history.current,
      getGraphMeta: () => meta,
      getAuthoritativeDataFlows: () => history.current.layout.dataFlows,
      getProjectProtectionLevel: () => 'DontSaveSensitive',
      getRevision: () => rev,
      subscribe: fn => { listeners.add(fn); return () => { listeners.delete(fn) } },
      commitModel: next => {
        history.pushLogical(next)
        rev += 1
        for (const fn of listeners) fn()
      },
      isDirty: () => history.isLogicalDirty,
      save: saveSpy
    })

    // 1. Package root property edit + Undo/Redo
    const pkgTarget = { kind: 'package' as const, packageId: 'pkg-1', projectId: 'proj-1', packageName: 'LoadSales' }
    expect(source.apply(pkgTarget, 'attr:DTS:MaxErrorCount', '5')).toBe(true)
    expect(history.current.packageProperties?.attributes?.['DTS:MaxErrorCount']).toBe('5')
    expect(history.isLogicalDirty).toBe(true)
    history.undo()
    expect(history.current.packageProperties?.attributes?.['DTS:MaxErrorCount']).toBeUndefined()
    expect(history.isLogicalDirty).toBe(false)
    history.redo()
    expect(history.current.packageProperties?.attributes?.['DTS:MaxErrorCount']).toBe('5')

    // 2. Multi-select batch edit applies as a single undoable snapshot
    const multiTarget = { kind: 'multiExecutable' as const, packageId: 'pkg-1', projectId: 'proj-1', executableIds: ['exec-1', 'exec-2'] }
    const multiDescs = source.describe(multiTarget)!
    expect(multiDescs.find(d => d.id === 'exec:delayValidation')?.isMixed).toBe(true)
    expect(source.apply(multiTarget, 'exec:delayValidation', 'True')).toBe(true)
    expect(history.current.executables.every(e => e.delayValidation)).toBe(true)
    history.undo()
    expect(history.current.executables[0]!.delayValidation).toBe(false)
    expect(history.current.executables[1]!.delayValidation).toBe(true)

    // 3. Constraint edit
    const pcTarget = { kind: 'constraint' as const, packageId: 'pkg-1', projectId: 'proj-1', constraintId: 'pc-1', constraintName: 'Constraint' }
    expect(source.apply(pcTarget, 'pc:value', 'Completion')).toBe(true)
    expect(history.current.precedenceConstraints[0]!.value).toBe('Completion')

    // 4. Event handler edit + custom attribute
    const ehTarget = { kind: 'eventHandler' as const, packageId: 'pkg-1', projectId: 'proj-1', eventHandlerId: 'eh-1', eventName: 'OnError' }
    expect(source.apply(ehTarget, 'eh:disabled', 'True')).toBe(true)
    expect(history.current.eventHandlers[0]!.disabled).toBe(true)
    expect(source.addCustomAttribute?.(ehTarget, 'DTS:CustomTag', 'abc')).toBeNull()
    expect(history.current.eventHandlers[0]!.attributes?.['DTS:CustomTag']).toBe('abc')

    // 5. Object Picker entries include Package, tasks, constraints, event handlers
    const objects = source.objects()
    expect(objects.map(o => o.target.kind)).toEqual(['package', 'executable', 'executable', 'constraint', 'eventHandler'])
    source.save()
    expect(saveSpy).toHaveBeenCalledTimes(1)
  })
})

describe('savePackageProperties open-designer guard (carry-over #23)', () => {
  function makeController(openPackages: readonly { readonly id: string; readonly name: string }[], dirtyIds: readonly string[] = []) {
    const savePackagePropertiesApi = vi.fn().mockResolvedValue({
      ok: true,
      value: { saved: true, packageId: 'pkg-1', packageName: 'LoadSales', dtsId: '{1}', refId: 'Package', properties: samplePackageProps() }
    })
    const snapshot = {
      ...initialSsisStudioSnapshot(),
      workspace: emptySsisWorkspace(),
      openPackages: openPackages.map(p => ({ id: p.id, name: p.name }))
    }
    const dirtyMap = new Map<string, DirtyEntry>()
    for (const id of dirtyIds) {
      dirtyMap.set(id, { doc: { id, name: id, revision: 1 }, onSave: async () => true })
    }
    const host = {
      api: { confirmClose: vi.fn(), ssisStudio: { savePackageProperties: savePackagePropertiesApi } },
      dirtyMap,
      isDisposed: () => false,
      getSnapshot: () => snapshot,
      patch: vi.fn()
    } as unknown as SsisServiceHost
    return { ctrl: new SsisConnectionsAndPackagesController(host), savePackagePropertiesApi }
  }

  it('refuses savePackageProperties when package is open in a designer or dirty', async () => {
    const open = makeController([{ id: 'pkg-1', name: 'LoadSales.dtsx' }])
    await expect(open.ctrl.savePackageProperties({
      packageId: 'pkg-1',
      packageProperties: samplePackageProps()
    })).rejects.toThrow(/open in a designer/i)
    expect(open.savePackagePropertiesApi).not.toHaveBeenCalled()

    const dirty = makeController([], ['pkg:pkg-1'])
    await expect(dirty.ctrl.savePackageProperties({
      packageId: 'pkg-1',
      packageProperties: samplePackageProps()
    })).rejects.toThrow(/open in a designer/i)
    expect(dirty.savePackagePropertiesApi).not.toHaveBeenCalled()

    const closed = makeController([])
    await expect(closed.ctrl.savePackageProperties({
      packageId: 'pkg-1',
      packageProperties: samplePackageProps()
    })).resolves.toMatchObject({ saved: true, packageName: 'LoadSales' })
    expect(closed.savePackagePropertiesApi).toHaveBeenCalledTimes(1)
  })
})

describe('SsisPropertiesPane & ProjectParamsTab integration', () => {
  it('loads .dtproj properties, prompts for write-only password when upgrading ProtectionLevel, and cascades on save', async () => {
    const projectDto: SsisProjectPropertiesDto = {
      projectId: 'proj-1',
      projectKey: 'SalesEtl',
      name: 'SalesEtl',
      projectGuid: '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}',
      productVersion: '16.0',
      schemaVersion: '2.0',
      description: 'Initial ETL project',
      deploymentModel: 'Project',
      targetServerVersion: 'SQLServer2022',
      activeConfiguration: 'Development',
      configurations: [{ name: 'Development', targetServerVersion: 'SQLServer2022', protectionLevel: 'DontSaveSensitive' }],
      protectionLevel: 'DontSaveSensitive',
      requiresPassword: false,
      locked: false,
      packageCount: 2,
      connectionCount: 1,
      properties: {}
    }

    const store = new SsisPropertiesStore()
    store.select({ kind: 'project', projectId: 'proj-1', projectName: 'SalesEtl' })

    const saveProjectProperties = vi.fn().mockImplementation(async input => ({
      properties: { ...projectDto, protectionLevel: input.protectionLevel ?? projectDto.protectionLevel, requiresPassword: true },
      cascadedPackages: 2,
      cascadedConnections: 1,
      cascadedProjectParams: true,
      passwordChanged: true,
      protectionChanged: true
    }))

    const studioSnap = {
      ...initialSsisStudioSnapshot(),
      vault: { available: true, entries: [] }
    }
    const listeners = new Set<() => void>()
    const fakeWorkbench = {
      ssisStudio: {
        getSnapshot: () => studioSnap,
        subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) },
        activeProjectId: () => 'proj-1',
        getProjectProperties: vi.fn().mockResolvedValue(projectDto),
        saveProjectProperties,
        registerDirtyDocument: vi.fn().mockReturnValue({ dispose: vi.fn() }),
        markDocumentClean: vi.fn()
      },
      ssisDocuments: { properties: store },
      ssisPanes: { location: () => 'grid' },
      panes: { location: () => 'grid' },
      notifications: { notify: vi.fn() },
      menuTargets: { register: () => {} },
      menus: {
        menuFor: { getSnapshot: () => null, subscribe: () => () => {} },
        register: () => ({ dispose: () => {} }),
        openForElement: vi.fn()
      }
    }

    const { host } = mount(
      createElement(WorkbenchProvider, {
        workbench: fakeWorkbench as never,
        children: createElement(SsisPropertiesPane, { onRequestClose: vi.fn() })
      })
    )

    // Flush async getProjectProperties promise
    await act(async () => { await Promise.resolve() })

    const protectionSelect = host.querySelector('select[aria-label="ProtectionLevel"]') as HTMLSelectElement
    expect(protectionSelect).not.toBeNull()
    act(() => { setFieldValue(protectionSelect, 'EncryptSensitiveWithPassword') })

    // Footer should now show Revert and Save buttons
    const saveBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Save')!
    expect(saveBtn).toBeDefined()
    act(() => { saveBtn.click() })

    // Upgrading to password-encrypted mode must open the write-only password prompt modal
    const dialog = host.querySelector('[role="dialog"]') as HTMLElement
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('Set Project Encryption Password')

    const pwdInputs = dialog.querySelectorAll('input[type="password"]')
    act(() => {
      setFieldValue(pwdInputs[0] as HTMLInputElement, 'S3cretPass!')
      setFieldValue(pwdInputs[1] as HTMLInputElement, 'S3cretPass!')
    })
    const encryptBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent?.includes('Encrypt & Save'))!
    await act(async () => { encryptBtn.click(); await Promise.resolve() })

    expect(saveProjectProperties).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'proj-1',
      protectionLevel: 'EncryptSensitiveWithPassword',
      cascadeProtectionLevel: true,
      password: 'S3cretPass!'
    }))
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    store.dispose()
  })

  it('renders Protection Level in ProjectParamsTab as a clickable pill opening Project Properties instead of a select', async () => {
    const openProps = vi.fn()
    const { host } = mount(createElement(ProjectParamsTab, {
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      loadParams: vi.fn().mockResolvedValue({
        projectId: 'proj-1',
        projectName: 'SalesEtl',
        protectionLevel: 'DontSaveSensitive',
        locked: false,
        parameters: []
      }),
      saveParams: vi.fn(),
      setSecret: vi.fn(),
      onOpenProjectProperties: openProps
    }))

    await act(async () => { await Promise.resolve() })

    expect(host.querySelector('select[aria-label="Project Protection Level"]')).toBeNull()
    const pillBtn = host.querySelector('button[aria-label*="Protection Level: DontSaveSensitive"]') as HTMLButtonElement
    expect(pillBtn).not.toBeNull()
    act(() => { pillBtn.click() })
    expect(openProps).toHaveBeenCalledTimes(1)
  })
})
