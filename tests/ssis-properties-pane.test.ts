// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { packageLinks } from './fixtures/package-links'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { SsisConnectionManagerView } from '../src/shared/ssis-studio/connections'
import { ssisGraphLimits, type SsisExecutableDto, type SsisPackageGraphDto, type SsisPackagePropertiesDto } from '../src/shared/ssis-studio/graph'
import { registerExpressionEditorHook, type SsisExpressionEditorRequest } from '../src/shared/ssis-studio/expression-hook'
import { buildExecutablePropertyDescriptors, buildPackagePropertyDescriptors, type SsisProjectPropertiesDto } from '../src/shared/ssis-studio/properties'
import {
  ControlFlowHistory,
  type PackageDesignerModel
} from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { createDataFlowLivePropertySource } from '../src/renderer/src/ssis-studio/canvas/dataflow-properties'
import {
  createPackageLivePropertySource,
  shouldPublishPackagePropertySelection
} from '../src/renderer/src/ssis-studio/properties/package-live-source'
import {
  liveSourceKeyForDataFlow,
  liveSourceKeyForPackage,
  propertiesDirtyDocId,
  SsisPropertiesStore,
  type SsisLivePropertySource
} from '../src/renderer/src/ssis-studio/properties/properties-store'
import SsisPropertiesPane from '../src/renderer/src/ssis-studio/properties/SsisPropertiesPane'
import SsisPropertyGrid from '../src/renderer/src/ssis-studio/properties/SsisPropertyGrid'
import ProjectParamsTab from '../src/renderer/src/ssis-studio/ProjectParamsTab'
import { SsisConnectionsAndPackagesController } from '../src/renderer/src/ssis-studio/services/connections-and-packages'
import { SsisDirtyAndPanelsController } from '../src/renderer/src/ssis-studio/services/dirty-and-panels'
import { emptySsisWorkspace, initialSsisStudioSnapshot, type DirtyEntry, type SsisServiceHost } from '../src/renderer/src/ssis-studio/services/types'
import { SsisDocumentService } from '../src/renderer/src/ssis-studio/SsisDocumentService'
import { EditorGroupService } from '../src/renderer/src/services/editor-groups'
import { compileWhen } from '../src/shared/commands/when'
import { KeybindingService } from '../src/renderer/src/core/keybindings'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'

// The stores behind the package name in the header: no documents are open.
const never = () => () => {}, noDocumentsSnapshot = { documents: [], activeId: '', busy: false }, noGroupsSnapshot = { groups: [], activeGroup: '' }, noPanesSnapshot = {}
const noDocuments = { subscribe: never, getSnapshot: () => noDocumentsSnapshot }, noGroups = { subscribe: never, getSnapshot: () => noGroupsSnapshot }
const noPanes = { subscribe: never, getSnapshot: () => noPanesSnapshot, location: () => 'grid' }
const noKeys = { subscribe: never, getRevision: () => 0, lookup: () => undefined, lookupWorkbench: () => undefined }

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

  it('commits live Package, Multi-Select, Constraint, and Event Handler edits into ControlFlowHistory with Undo/Redo', async () => {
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
    const saveSpy = vi.fn().mockResolvedValue(true)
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

    // Why a value would not be taken, asked before it is applied.
    const execTarget = { kind: 'executable' as const, packageId: 'pkg-1', projectId: 'proj-1', executableId: 'exec-1', executableName: '' }
    history.pushLogical({ ...history.current, executables: history.current.executables.map(item => item.id === 'exec-1' ? { ...item, kind: 'SendMail' as const, creationName: 'Microsoft.SendMailTask' } : item) })
    expect(source.valueProblem!(execTarget, 'task:MessageSource', 'x'.repeat(ssisGraphLimits.maxObjectDataXmlChars))).toMatch(/^Too long/)
    expect(source.valueProblem!(execTarget, 'task:MessageSource', 'x')).toBeNull()
    expect(source.valueProblem!(multiTarget, 'exec:description', 'x')).toBeNull()
    const own = history.current.executables[0]!.objectName, sibling = history.current.executables[1]!.objectName
    const nameProblem = (name: string) => source.valueProblem!(execTarget, 'exec:objectName', name)
    expect(nameProblem(sibling.toUpperCase())).toBe(`An item named "${sibling.toUpperCase()}" already exists in this scope.`)
    expect(nameProblem('Bad/name: [x]')).toMatch(/^Name cannot contain/)
    expect(nameProblem(' ')).toBe('Name cannot be empty.')
    for (const name of [own, ` ${own} `, own.toUpperCase(), 'Free']) expect(nameProblem(name)).toBeNull()
    // The tasks of an event handler are a scope of their own.
    const inHandler = ['Log', 'Mail'].map(name => ({ ...history.current.executables[1]!, id: name, dtsId: name, refId: `${history.current.eventHandlers[0]!.refId}\\${name}`, objectName: name }))
    history.pushLogical({ ...history.current, eventHandlers: history.current.eventHandlers.map(handler => ({ ...handler, executables: inHandler })) })
    const handlerProblem = (name: string) => source.valueProblem!({ ...execTarget, executableId: 'Log' }, 'exec:objectName', name)
    expect(handlerProblem('mail')).toBe('An item named "mail" already exists in this scope.')
    for (const name of ['Log', own, sibling]) expect(handlerProblem(name)).toBeNull()
    expect(nameProblem('Mail')).toBeNull()
    history.undo()

    // An expression stands where its item does, by the RefId the backend knows scopes by.
    expect([{ kind: 'executable', packageId: 'pkg-1', executableId: 'exec-1', executableName: '' } as const, pcTarget, ehTarget, pkgTarget].map(item => source.expressionScopeId!(item)))
      .toEqual(['Package\\Exec SQL A', 'Package', history.current.eventHandlers[0]!.refId, undefined])

    // 5. Object Picker entries include Package, tasks, constraints, event handlers
    const objects = source.objects()
    expect(objects.map(o => o.target.kind)).toEqual(['package', 'executable', 'executable', 'constraint', 'eventHandler'])
    await expect(source.save()).resolves.toBe(true)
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
      detectExternalChanges: () => true,
      getSnapshot: () => snapshot,
      patch: vi.fn(),
      packageLinks: packageLinks()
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

function mountPane(store: SsisPropertiesStore, tabs?: { documents: SsisDocumentService; groups: EditorGroupService }, keybindings: KeybindingService | typeof noKeys = noKeys) {
  const snapshot = initialSsisStudioSnapshot()
  const workbench = {
    ssisStudio: { packageLinks: packageLinks(), getSnapshot: () => snapshot, subscribe: never, activeProjectId: () => undefined, setActivePanel: vi.fn() }, ssisDocuments: tabs?.documents ?? { properties: store, ...noDocuments }, ssisPanes: noPanes, ssisEditorGroups: tabs?.groups ?? noGroups,
    keybindings, panes: { location: () => 'grid' }, notifications: { notify: vi.fn() }, menuTargets: { register: () => {} },
    menus: { menuFor: { getSnapshot: () => null, subscribe: never }, register: () => ({ dispose: () => {} }), openForElement: vi.fn() }
  }
  return mount(createElement(WorkbenchProvider, { workbench: workbench as never, children: createElement(SsisPropertiesPane, { onRequestClose: vi.fn() }) }))
}

describe('SsisPropertiesPane & ProjectParamsTab integration', () => {
  const bindings = (platform: 'win32' | 'darwin') => {
    const keys = new KeybindingService({ platform, commands: { execute: async () => true }, context: { get: () => ({}) as never }, modalOpen: () => false, editorHasTextFocus: () => false })
    cleanups.push(() => keys.dispose())
    return keys
  }

  it('keeps the Properties Save hint separate from a long name and follows a remap or removal', () => {
    const packageName = 'Sales'.repeat(28), packageId = 'sales', store = new SsisPropertiesStore(), keys = bindings('darwin')
    store.registerLiveSource({
      key: liveSourceKeyForPackage(packageId), packageId, packageName, revision: () => 1, subscribe: never, describe: () => [], labelOf: () => packageName,
      supportsCustomAttributes: () => false, objects: () => [], apply: () => false, applyExpression: () => false, isDirty: () => false, save: vi.fn()
    })
    store.select({ kind: 'package', packageId, packageName })
    const { host } = mountPane(store, undefined, keys)
    const status = host.querySelector<HTMLElement>('.ssis-props-footer-text')!
    const hint = () => host.querySelector('.ssis-props-footer-key')?.textContent
    expect([status.textContent, status.title, hint()]).toEqual([`Synced with ${packageName}.dtsx`, `Synced with ${packageName}.dtsx`, ' · ⌘S to save'])
    const binding = keys.getRules().find(rule => rule.command === 'file.save')!
    act(() => keys.setRules([{ ...binding, chords: ['meta+shift+s'] }]))
    expect(hint()).toBe(' · ⇧⌘S to save')
    const canvasOnly = { ...binding, when: compileWhen('ssisCanvasFocus'), whenSource: 'ssisCanvasFocus' }
    act(() => keys.setRules([canvasOnly]))
    expect(hint()).toBeUndefined()
    act(() => keys.setRules([canvasOnly, { ...binding, chords: ['meta+shift+s'] }]))
    expect(hint()).toBe(' · ⇧⌘S to save')
    act(() => keys.setRules([]))
    expect(hint()).toBeUndefined()
    expect(host.querySelector('.ssis-props-footer')!.textContent).toBe(status.title)
  })

  it('keeps the Properties shortcut but only offers a live Save away from that package designer', () => {
    const snapshot = initialSsisStudioSnapshot()
    const documents = new SsisDocumentService({ ssisStudio: { getSnapshot: () => snapshot, subscribe: never, markDocumentClean: vi.fn() }, monaco: {} } as never)
    const groups = new EditorGroupService(documents)
    cleanups.push(() => documents.dispose(), () => groups.dispose())
    const store = documents.properties, packageName = 'LoadSales'
    const current = documents.openPackage({ id: 'one', name: 'LoadSales.dtsx' })
    const other = documents.openPackage({ id: 'two', name: 'LoadSales.dtsx', activate: false })
    const register = (packageId: string, taskId?: string) => {
      const save = vi.fn(async () => true)
      store.registerLiveSource({
        key: taskId ? liveSourceKeyForDataFlow(packageId, taskId) : liveSourceKeyForPackage(packageId),
        packageId, packageName, revision: () => 1, subscribe: never, describe: () => [], labelOf: () => packageName,
        supportsCustomAttributes: () => false, objects: () => [], apply: () => false, applyExpression: () => false, isDirty: () => true, save
      })
      return save
    }
    const firstSave = register('one'), flowSave = register('one', 'Load'), otherSave = register('two')
    store.select({ kind: 'package', packageId: 'one', packageName })
    const { host } = mountPane(store, { documents, groups }, bindings('win32'))
    const footer = host.querySelector('.ssis-props-footer')!
    const save = () => footer.querySelector('button')
    const shortcutOnly = () => {
      expect(footer.textContent).toBe('Unsaved changes in LoadSales.dtsx · Ctrl+S to save')
      expect(save()).toBeNull()
      expect(store.activeTargetSaveDescriptor()).toEqual({ livePackageId: 'one' })
    }
    shortcutOnly()
    act(() => store.select({ kind: 'dfComponent', packageId: 'one', taskId: 'Load', componentId: 'sort', componentName: 'Sort' }))
    shortcutOnly()
    act(() => documents.activate(other.id))
    expect(save()?.textContent).toBe('Save')
    expect(save()?.dataset.controlVariant).toBe('secondary')
    expect(save()?.classList.contains('primary')).toBe(false)
    act(() => save()!.click())
    expect(flowSave).toHaveBeenCalledOnce()
    act(() => documents.activate(current.id))
    shortcutOnly()
    act(() => store.select({ kind: 'package', packageId: 'two', packageName }))
    act(() => save()!.click())
    expect(otherSave).toHaveBeenCalledOnce()
    expect(firstSave).not.toHaveBeenCalled()
    act(() => documents.activate(other.id))
    expect(save()).toBeNull()
    // The selected tab is in a popout. Properties still belongs to the main window.
    act(() => groups.update({ activeGroup: 'pop', groups: [
      { id: 'main', documents: [current.id], active: current.id },
      { id: 'pop', documents: [other.id], active: other.id, windowId: 'w' }
    ] }))
    expect(save()?.textContent).toBe('Save')
    act(() => groups.update({ activeGroup: '', groups: [] }))
    expect(save()).toBeNull()
    act(() => { documents.openOverview(undefined, 'Overview') })
    expect(save()?.textContent).toBe('Save')
  })

  it('says why a component of a Data Flow does not take a name, once, and goes back to the one it has', () => {
    const component = (id: string) => ({ id, refId: `Package\\Load\\${id}`, name: id, componentClassId: 'Microsoft.Sort', kind: 'Sort', role: 'Transform', displayLabel: 'Sort', inputs: [], outputs: [], columns: [] }) as const
    const model = { components: [component('Sort'), component('Other')], paths: [], layout: { nodes: {}, annotations: [] } }
    const commitLogical = vi.fn()
    const { source } = createDataFlowLivePropertySource({
      packageId: 'pkg-1', packageName: 'LoadSales', taskId: 'task-1', getModel: () => model, getAttachedViewerPathIds: () => new Set(), isDirty: () => false, commitLogical, toggleLiveDataViewer: vi.fn(), save: vi.fn(), openComponentEditor: vi.fn()
    })
    const store = new SsisPropertiesStore()
    store.registerLiveSource(source)
    store.open({ kind: 'dfComponent', packageId: 'pkg-1', taskId: 'task-1', componentId: 'Sort', componentName: 'Sort' })
    const { host } = mountPane(store)
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Name"]')!
    for (const [name, message] of [['Other', 'Name: An item named "Other" already exists in this scope.'], ['', 'Name cannot be empty.']] as const) {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, name)
        field.dispatchEvent(new Event('input', { bubbles: true }))
      })
      act(() => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
      expect([field.value, host.querySelector('[role="alert"]')?.textContent]).toEqual(['Sort', message])
    }
    expect(commitLogical).not.toHaveBeenCalled()
  })

  it('says why a name is refused only until the item is renamed elsewhere', () => {
    const grid = (value: string) => createElement(SsisPropertyGrid, {
      descriptors: [{ id: 'exec:objectName', xmlKey: 'DTS:ObjectName', label: 'Name', category: 'General', type: 'string', value, description: '' }], targetKey: 't1', onChange: vi.fn(), checkValue: () => 'Taken.'
    })
    const { host, rerender } = mount(grid('Old'))
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Name"]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Other')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect([field.value, host.querySelector('[role="alert"]')?.textContent]).toEqual(['Old', 'Name: Taken.'])
    rerender(grid('Free'))
    expect([field.value, host.querySelector('[role="alert"]')]).toEqual(['Free', null])
  })

  it('keeps the keyboard as the focused property goes with the target, and at the row whose Reset goes', () => {
    const store = new SsisPropertiesStore(), listeners = new Set<() => void>()
    let maxConcurrentExecutables = 4, revision = 1
    store.registerLiveSource({
      key: liveSourceKeyForPackage('pkg-1'), packageId: 'pkg-1', packageName: 'LoadSales', revision: () => revision, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
      describe: (target: { kind: string }) => target.kind === 'package' ? buildPackagePropertyDescriptors({ ...samplePackageProps(), maxConcurrentExecutables }) : buildExecutablePropertyDescriptors(sampleModel().executables[0]),
      labelOf: () => 'LoadSales', supportsCustomAttributes: () => false, isDirty: () => false, objects: () => [], expressionScopeId: () => undefined, valueProblem: () => null,
      apply: () => { maxConcurrentExecutables = -1; revision++; for (const listener of [...listeners]) listener() }
    } as unknown as SsisLivePropertySource)
    const select = (target: object) => act(() => { store.select(target as Parameters<typeof store.select>[0]) })
    const onPackage = { kind: 'package', packageId: 'pkg-1', packageName: 'LoadSales' }, onTask = { kind: 'executable', packageId: 'pkg-1', executableId: 'exec-1' }
    select(onPackage)
    const snapshot = initialSsisStudioSnapshot()
    const workbench = {
      ssisStudio: { packageLinks: packageLinks(), getSnapshot: () => snapshot, subscribe: never, activeProjectId: () => undefined, setActivePanel: vi.fn() }, ssisDocuments: { properties: store, ...noDocuments }, ssisPanes: noPanes, ssisEditorGroups: noGroups,
      keybindings: noKeys, panes: { location: () => 'grid' }, notifications: { notify: vi.fn() }, menuTargets: { register: () => {} },
      menus: { menuFor: { getSnapshot: () => null, subscribe: never }, register: () => ({ dispose: () => {} }), openForElement: vi.fn() }
    }
    const { host } = mount(createElement(WorkbenchProvider, { workbench: workbench as never, children: createElement(SsisPropertiesPane, { onRequestClose: vi.fn() }) }))
    Object.assign(host.dataset, { pane: 'properties', paneWorkspace: 'ssis' })
    const control = (name: string) => host.querySelector<HTMLElement>(`.ssis-props-row [aria-label="${name}"]`)
    // Its Reset goes with the change; the row stays.
    act(() => control('Reset MaxConcurrentExecutables')!.focus())
    act(() => control('Reset MaxConcurrentExecutables')!.click())
    expect(control('Reset MaxConcurrentExecutables')).toBeNull()
    expect(document.activeElement).toBe(control('MaxConcurrentExecutables'))
    // A task has no such row.
    act(() => control('VersionBuild')!.focus())
    select(onTask)
    expect(control('VersionBuild')).toBeNull()
    expect(document.activeElement).toBe(host.querySelector('.ssis-properties-pane'))
    // Focus elsewhere is left alone.
    const elsewhere = document.body.appendChild(document.createElement('button'))
    elsewhere.focus()
    select(onPackage)
    expect(document.activeElement).toBe(elsewhere)
  })

  it('edits the expression of an Expression Task as an assignment, and a property expression as a value', async () => {
    const requests: SsisExpressionEditorRequest[] = [], apply = vi.fn()
    let accepted = false
    cleanups.push(registerExpressionEditorHook(async request => { requests.push(request); return { accepted, expression: '@[User::X] = 2' } }))
    const executable = {
      id: 't1', refId: 'Package\\Set', dtsId: '{T1}', objectName: 'Set', creationName: 'Microsoft.ExpressionTask', kind: 'ExpressionTask', isContainer: false, disabled: false, delayValidation: false, hasDataFlow: false,
      dataFlowComponentCount: 0, propertyExpressions: [], executables: [], precedenceConstraints: [], eventHandlers: [], objectDataXml: '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><ExpressionTask Expression="@[User::X] = 1" /></DTS:ObjectData>'
    } satisfies SsisExecutableDto
    const store = new SsisPropertiesStore(), target = { kind: 'executable' as const, packageId: 'pkg-1', executableId: 't1' }
    const descriptors = buildExecutablePropertyDescriptors(executable)
    store.registerLiveSource({
      key: liveSourceKeyForPackage('pkg-1'), packageId: 'pkg-1', packageName: 'Nightly', revision: () => 1, subscribe: never, describe: () => descriptors, labelOf: () => 'Set', supportsCustomAttributes: () => false,
      isDirty: () => false, objects: () => [], apply, expressionScopeId: () => 'Package\\Set', valueProblem: () => 'Too long.'
    } as unknown as SsisLivePropertySource)
    store.select(target as Parameters<typeof store.select>[0])
    const { host } = mountPane(store)
    for (const name of ['Expression', 'Description']) {
      await act(async () => { [...host.querySelectorAll('button')].find(item => item.getAttribute('aria-label')?.endsWith(` for ${name}`))!.click(); await Promise.resolve() })
    }
    expect(requests.map(request => [request.propertyName, request.allowAssignment, request.scopeId])).toEqual([['Expression', true, 'Package\\Set'], ['Description', undefined, 'Package\\Set']])

    // What the package cannot take is said, however it was typed.
    accepted = true
    await act(async () => { [...host.querySelectorAll('button')].find(item => item.getAttribute('aria-label') === 'Edit Expression for Expression')!.click(); await Promise.resolve() })
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Expression: Too long.')
    const field = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Expression"]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, 'longer')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })) })
    expect(field.value).toBe('@[User::X] = 1')
    expect(apply).not.toHaveBeenCalled()
    store.dispose()
  })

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

    const saveProjectProperties = vi.fn().mockImplementation(async input => ({
      properties: { ...projectDto, protectionLevel: input.protectionLevel ?? projectDto.protectionLevel, requiresPassword: true },
      cascadedPackages: 2,
      cascadedConnections: 1,
      cascadedProjectParams: true,
      passwordChanged: true,
      protectionChanged: true
    }))
    const registerDirtyDocument = vi.fn().mockReturnValue({ dispose: vi.fn() })
    const markDocumentClean = vi.fn()
    const notify = vi.fn()

    const store = new SsisPropertiesStore({
      saveProjectProperties,
      registerDirtyDocument,
      markDocumentClean,
      notify
    })
    store.select({ kind: 'project', projectId: 'proj-1', projectName: 'SalesEtl' })

    const studioSnap = {
      ...initialSsisStudioSnapshot(),
      vault: { available: true, entries: [] }
    }
    const listeners = new Set<() => void>()
    const fakeWorkbench = {
      ssisStudio: {
        packageLinks: packageLinks(),
        getSnapshot: () => studioSnap,
        subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) },
        activeProjectId: () => 'proj-1',
        setActivePanel: vi.fn(),
        getProjectProperties: vi.fn().mockResolvedValue(projectDto),
        saveProjectProperties,
        registerDirtyDocument,
        markDocumentClean
      },
      ssisDocuments: { properties: store, ...noDocuments },
      ssisPanes: noPanes,
      ssisEditorGroups: noGroups,
      panes: { location: () => 'grid' },
      notifications: { notify },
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
    expect([...host.querySelectorAll<HTMLButtonElement>('.ssis-props-footer button')].map(b => [b.textContent, b.dataset.controlVariant, b.classList.contains('primary')]))
      .toEqual([['Revert', 'secondary', false], ['Save', 'secondary', false]])
    act(() => { saveBtn.click() })

    // Upgrading to password-encrypted mode must open the write-only password prompt modal portaled to document.body
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('Set Project Encryption Password')
    const savePasswords = [...dialog.querySelectorAll('label')].find(label => label.textContent?.includes('connection passwords'))?.querySelector('input')
    expect(savePasswords?.checked).toBe(false)
    act(() => { savePasswords!.click() })

    // Client-side validation rejects NUL character before calling backend
    const pwdInputs = dialog.querySelectorAll('input[type="password"]')
    act(() => {
      setFieldValue(pwdInputs[0] as HTMLInputElement, 'bad\0pwd')
      setFieldValue(pwdInputs[1] as HTMLInputElement, 'bad\0pwd')
    })
    const encryptBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent?.includes('Encrypt & Save'))!
    act(() => { encryptBtn.click() })
    expect(dialog.querySelector('[role="alert"]')?.textContent).toMatch(/NUL/i)
    expect(saveProjectProperties).not.toHaveBeenCalled()

    // Valid password submits cleanly
    act(() => {
      setFieldValue(pwdInputs[0] as HTMLInputElement, 'S3cretPass!')
      setFieldValue(pwdInputs[1] as HTMLInputElement, 'S3cretPass!')
    })
    await act(async () => { encryptBtn.click(); await Promise.resolve() })

    expect(saveProjectProperties).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'proj-1',
      protectionLevel: 'EncryptSensitiveWithPassword',
      cascadeProtectionLevel: true,
      includeSessionPasswords: true,
      password: 'S3cretPass!'
    }))
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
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


describe('PR 2 round-1 review regression guards', () => {
  it('guards cascading ProtectionLevel save against dirty open member packages (#1)', async () => {
    const saveProjectPropertiesApi = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        properties: { projectId: 'proj-1', name: 'SalesEtl' },
        cascadedPackages: 1,
        cascadedConnections: 0,
        cascadedProjectParams: true
      }
    })
    const dirtyMap = new Map<string, DirtyEntry>([
      ['pkg:pkg-1', { doc: { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 }, onSave: async () => true }],
      ['ssis-params:proj-1', { doc: { id: 'ssis-params:proj-1', name: 'Project.params', projectId: 'proj-1', revision: 1 }, onSave: async () => true }]
    ])
    const confirmDirtyDocs = vi.fn().mockResolvedValue(false)
    const snapshot = {
      ...initialSsisStudioSnapshot(),
      workspace: emptySsisWorkspace(),
      openPackages: [{ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1' }]
    }
    const host = {
      api: { confirmClose: vi.fn(), ssisStudio: { saveProjectProperties: saveProjectPropertiesApi } },
      dirtyMap,
      isDisposed: () => false,
      getSnapshot: () => snapshot,
      patch: vi.fn(),
      projectById: (id: string) => id === 'proj-1' ? {
        id: 'proj-1',
        name: 'SalesEtl',
        packages: [{ id: 'pkg-1', name: 'LoadSales.dtsx' }],
        connectionManagers: []
      } : undefined,
      confirmDirtyDocs,
      packageLinks: packageLinks(),
      raisePackageReload: vi.fn(),
      refreshConnections: vi.fn()
    } as unknown as SsisServiceHost

    const ctrl = new SsisConnectionsAndPackagesController(host)
    await expect(ctrl.saveProjectProperties({
      projectId: 'proj-1',
      protectionLevel: 'EncryptSensitiveWithPassword',
      cascadeProtectionLevel: true
    })).rejects.toThrow(/unsaved member packages/i)
    expect(confirmDirtyDocs).toHaveBeenCalledTimes(1)
    expect(confirmDirtyDocs.mock.calls[0]![0].map((d: { readonly id: string }) => d.id)).toEqual([
      'pkg:pkg-1',
      'ssis-params:proj-1'
    ])
    expect(saveProjectPropertiesApi).not.toHaveBeenCalled()

    // Confirming allows cascade and triggers open package reload bump
    confirmDirtyDocs.mockResolvedValueOnce(true)
    await expect(ctrl.saveProjectProperties({
      projectId: 'proj-1',
      protectionLevel: 'EncryptSensitiveWithPassword',
      cascadeProtectionLevel: true
    })).resolves.toMatchObject({ cascadedPackages: 1 })
    expect(saveProjectPropertiesApi).toHaveBeenCalledTimes(1)
    expect(host.raisePackageReload).toHaveBeenCalledWith(['pkg-1'])
  })

  it('keeps drafts, write-only passwords, dirty registrations, and unmounted close-save durable in SsisPropertiesStore (#2, #7)', async () => {
    const connBase: SsisConnectionManagerView = {
      id: 'conn-1',
      projectId: 'proj-1',
      projectName: 'SalesEtl',
      dtsId: '{55555555-5555-5555-5555-555555555555}',
      scope: 'project',
      name: 'SalesDb',
      creationName: 'OLEDB',
      kind: 'oledb',
      delayValidation: false,
      retainSameConnection: false,
      sanitizedConnectionString: 'Data Source=.;Initial Catalog=Sales;',
      parsedFields: {},
      isSqlServerTarget: true,
      secretSlotOwnerId: 'slot-1',
      hasPassword: false,
      propertyExpressions: []
    }
    const projectBase: SsisProjectPropertiesDto = {
      projectId: 'proj-1',
      projectKey: 'SalesEtl',
      name: 'SalesEtl',
      projectGuid: '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}',
      productVersion: '16.0',
      schemaVersion: '2.0',
      description: 'Desc',
      deploymentModel: 'Project',
      targetServerVersion: 'SQLServer2022',
      activeConfiguration: 'Development',
      configurations: [{ name: 'Development', targetServerVersion: 'SQLServer2022', protectionLevel: 'EncryptSensitiveWithPassword' }],
      protectionLevel: 'EncryptSensitiveWithPassword',
      requiresPassword: true,
      locked: false,
      packageCount: 1,
      connectionCount: 1,
      properties: {}
    }

    const registered = new Map<string, () => Promise<boolean>>()
    const saveConnection = vi.fn().mockResolvedValue({ ...connBase, hasPassword: true })
    const saveProjectProperties = vi.fn().mockResolvedValue({
      properties: { ...projectBase, protectionLevel: 'EncryptAllWithPassword' },
      cascadedPackages: 1,
      cascadedConnections: 1,
      cascadedProjectParams: true
    })
    const markDocumentClean = vi.fn((id: string) => { registered.delete(id) })

    const store = new SsisPropertiesStore({
      saveConnection,
      saveProjectProperties,
      registerDirtyDocument: (doc, onSave) => {
        registered.set(doc.id, onSave)
        return { dispose: () => { registered.delete(doc.id) } }
      },
      markDocumentClean
    })

    // 1. Write-only connection password is never serialized into snapshots and saves even without a mounted pane
    const connTarget = { kind: 'connection' as const, projectId: 'proj-1', connectionId: 'conn-1', connectionName: 'SalesDb' }
    const connKey = 'conn:proj-1:conn-1'
    store.setDraft({ targetKey: connKey, target: connTarget, label: 'SalesDb.conmgr', base: connBase, value: connBase, dirty: false, saving: false })
    store.setPendingConnectionPassword(connKey, 'TopSecretConn#1')
    expect(store.hasPendingConnectionPassword(connKey)).toBe(true)
    expect(JSON.stringify(store.getSnapshot())).not.toContain('TopSecretConn#1')
    expect(registered.has(propertiesDirtyDocId(connKey))).toBe(true)

    const savedOk = await registered.get(propertiesDirtyDocId(connKey))!()
    expect(savedOk).toBe(true)
    expect(saveConnection).toHaveBeenCalledWith(expect.objectContaining({ name: 'SalesDb' }), 'TopSecretConn#1')
    expect(store.hasPendingConnectionPassword(connKey)).toBe(false)
    expect(registered.has(propertiesDirtyDocId(connKey))).toBe(false)

    // 2. Switching EncryptSensitiveWithPassword -> EncryptAllWithPassword cascades directly without re-prompting (#7)
    const projTarget = { kind: 'project' as const, projectId: 'proj-1', projectName: 'SalesEtl' }
    const projKey = 'project:proj-1'
    store.setDraft({
      targetKey: projKey,
      target: projTarget,
      label: 'SalesEtl.dtproj',
      base: projectBase,
      value: { ...projectBase, protectionLevel: 'EncryptAllWithPassword' },
      dirty: true,
      saving: false
    })
    expect(await store.saveDraft(projKey)).toBe(true)
    expect(store.getSnapshot().passwordPrompt).toBeNull()
    expect(saveProjectProperties).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'proj-1',
      protectionLevel: 'EncryptAllWithPassword',
      cascadeProtectionLevel: true
    }))

    // 3. Unmounted close-save upgrading unencrypted -> password mode reveals pane and opens passwordPrompt (#2c)
    const unencBase: SsisProjectPropertiesDto = { ...projectBase, protectionLevel: 'DontSaveSensitive', requiresPassword: false }
    store.setDraft({
      targetKey: projKey,
      target: projTarget,
      label: 'SalesEtl.dtproj',
      base: unencBase,
      value: { ...unencBase, protectionLevel: 'EncryptSensitiveWithPassword' },
      dirty: true,
      saving: false
    })
    const prevReveal = store.getSnapshot().revealSeq
    expect(await store.saveDraft(projKey)).toBe(false)
    expect(store.getSnapshot().revealSeq).toBe(prevReveal + 1)
    expect(store.getSnapshot().passwordPrompt?.projectId).toBe('proj-1')

    // 4. discardByDirtyDocId reverts draft and clears passwordPrompt & dirty registration (#2d)
    store.discardByDirtyDocId(propertiesDirtyDocId(projKey))
    expect(store.draft(projKey)?.dirty).toBe(false)
    expect(store.getSnapshot().passwordPrompt).toBeNull()
    expect(registered.has(propertiesDirtyDocId(projKey))).toBe(false)

    // 5. prune disposes dirty registrations for removed projects (zero leaks, #2b)
    store.setDraft({
      targetKey: projKey,
      target: projTarget,
      label: 'SalesEtl.dtproj',
      base: unencBase,
      value: { ...unencBase, description: 'Dirty' },
      dirty: true,
      saving: false
    })
    expect(registered.has(propertiesDirtyDocId(projKey))).toBe(true)
    store.prune({ projectIds: new Set(), packageIds: new Set() })
    expect(registered.size).toBe(0)
    store.dispose()
  })

  it('guards closed-package dirty drafts on confirmDirty, openPackage, and routes Ctrl+S for ssis-properties-dock (#3, #11)', async () => {
    const dirtyMap = new Map<string, DirtyEntry>()
    let snap = { ...initialSsisStudioSnapshot(), workspace: emptySsisWorkspace() }
    const confirmClose = vi.fn().mockResolvedValue({ ok: true, value: 'cancel' })
    const host = {
      api: { confirmClose },
      dirtyMap,
      isDisposed: () => false,
      getSnapshot: () => snap,
      patch: (update: Partial<typeof snap>) => { snap = { ...snap, ...update } },
      syncDirtyList: () => { snap = { ...snap, dirtyDocuments: [...dirtyMap.values()].map(e => e.doc) } },
      solutionForProject: () => undefined,
      solutionForPackage: () => undefined,
      detachActiveDataViewers: vi.fn(),
      scrubDataViewers: vi.fn(),
      packageLinks: packageLinks()
    } as unknown as SsisServiceHost

    const ctrl = new SsisDirtyAndPanelsController(host, vi.fn(), vi.fn())
    const discarded: string[] = []
    ctrl.onDidDiscardDirtyDocument(id => discarded.push(id))

    const saveClosedPkg = vi.fn().mockResolvedValue(true)
    ctrl.registerDirtyDocument(
      { id: 'ssis-props:package:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 },
      saveClosedPkg
    )

    // 1. confirmDirty with packageIds catches closed-package draft
    expect(await ctrl.confirmDirty(undefined, { packageIds: new Set(['pkg-1']) })).toBe(false)
    expect(confirmClose).toHaveBeenCalledWith('LoadSales.dtsx')

    // 2. openPackage blocks when user cancels confirmDirtyDocument
    ctrl.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1' })
    await Promise.resolve()
    expect(snap.openPackages).toHaveLength(0)

    // 3. When activePanelId is ssis-properties-dock, saveActive routes to the active Properties target (#11)
    ctrl.setActivePanel('ssis-properties-dock')
    ctrl.registerActivePropertiesTargetProvider(() => ({ dirtyDocId: 'ssis-props:package:pkg-1' }))
    expect(ctrl.canSaveActive()).toBe(true)
    expect(await ctrl.saveActive()).toBe(true)
    expect(saveClosedPkg).toHaveBeenCalledTimes(1)

    // 4. Discarding emits onDidDiscardDirtyDocument so SsisPropertiesStore reverts cleanly
    ctrl.registerDirtyDocument(
      { id: 'ssis-props:package:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 2 },
      saveClosedPkg
    )
    confirmClose.mockResolvedValueOnce({ ok: true, value: 'discard' })
    ctrl.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1' })
    await Promise.resolve()
    await Promise.resolve()
    expect(discarded).toContain('ssis-props:package:pkg-1')
    expect(snap.openPackages.map(p => p.id)).toEqual(['pkg-1'])

    // 5. A package that has a tab, which a restored one has unknown to `openPackages`, comes to the front unasked, its edit kept
    snap = { ...snap, openPackages: [], activePackageId: null }
    ctrl.registerDirtyDocument({ id: 'ssis-props:package:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 3 }, saveClosedPkg)
    ctrl.registerPackageTabProvider(id => id === 'pkg-1')
    const asked = confirmClose.mock.calls.length, activations = snap.packageActivationSeq
    ctrl.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1' })
    expect([confirmClose.mock.calls.length, snap.activePackageId, snap.packageActivationSeq]).toEqual([asked, 'pkg-1', activations + 1])
    expect(dirtyMap.has('ssis-props:package:pkg-1')).toBe(true)
  })

  it('keeps the properties of the file until the designer has loaded the package, and says an object is gone only then', async () => {
    const target = { kind: 'package' as const, packageId: 'pkg-1', packageName: 'LoadSales.dtsx' }
    const snapshot = { ...initialSsisStudioSnapshot(), workspace: emptySsisWorkspace() }
    const reads: ((value: unknown) => void)[] = [], notify = vi.fn(), shownBeforeRead: (string | undefined)[] = []
    const ssisStudio = {
      packageLinks: packageLinks(),
      getSnapshot: () => snapshot, subscribe: never, activeProjectId: () => undefined, setActivePanel: vi.fn(), markDocumentClean: vi.fn(),
      getPackageProperties: () => new Promise(resolve => { shownBeforeRead.push(document.querySelector('.ssis-props-body')?.textContent ?? undefined); reads.push(resolve) })
    }
    const documents = new SsisDocumentService({ ssisStudio, monaco: {} } as never), store = documents.properties
    // As a tab restored at startup opens: the studio service's own list of opened packages does not have it.
    const openTab = () => act(() => { documents.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', activate: false }) })
    const workbench = {
      keybindings: noKeys, ssisStudio, ssisDocuments: documents, ssisPanes: noPanes, ssisEditorGroups: noGroups, panes: { location: () => 'grid' }, notifications: { notify }, menuTargets: { register: () => {} },
      menus: { menuFor: { getSnapshot: () => null, subscribe: never }, register: () => ({ dispose: () => {} }), openForElement: vi.fn() }
    }
    const { host } = mount(createElement(WorkbenchProvider, { workbench: workbench as never, children: createElement(SsisPropertiesPane, { onRequestClose: vi.fn() }) }))
    // Everything the pane says on its way, not only what is left at the end.
    const said = new Set<string>()
    const look = () => {
      said.add(host.querySelector('.ssis-props-body .empty-state')?.textContent ?? 'properties')
      if (/Synced with package\.dtsx/.test(host.textContent!)) said.add('a made-up name')
    }
    const observer = new MutationObserver(look)
    observer.observe(host, { childList: true, subtree: true, characterData: true })
    cleanups.push(() => observer.disconnect())
    const saidSince = () => { const all = [...said]; said.clear(); return all }

    act(() => store.select(target))
    expect(host.textContent).toContain('Loading LoadSales')
    await act(async () => { reads.shift()!({ packageName: 'LoadSales', properties: samplePackageProps() }); await Promise.resolve() })
    const description = () => host.querySelector<HTMLInputElement>('[aria-label="Description"]')
    expect(description()?.value).toBe('Initial package description')
    saidSince()

    // Opened, not loaded yet: the same field stays, and does not take what could not be saved.
    openTab()
    const field = description()!
    act(() => { setFieldValue(field, 'Typed too early') })
    act(() => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Description: Not changed: the designer was still opening this package.')
    expect(store.draft('package:pkg-1')?.dirty).toBe(false)

    // Once the designer has failed, nothing is opening: the file's properties can only be read, and an object inside the package is not awaited.
    const task = { kind: 'executable' as const, packageId: 'pkg-1', executableId: 'nowhere', executableName: 'Prepare' }
    let failed!: { dispose(): void }
    act(() => { failed = store.registerLoadFailure('pkg-1', 'The package is not valid XML.') })
    expect([description()!.readOnly || description()!.disabled, host.querySelector('.ssis-props-footer')!.textContent]).toEqual([true, 'The designer could not open LoadSales.dtsx'])
    act(() => store.select(task))
    expect(host.querySelector('.ssis-props-body')!.textContent).toBe('Could not load propertiesThe package is not valid XML.')
    // Its Retry starts over.
    act(() => failed.dispose())
    expect(host.querySelector('.ssis-props-body')!.textContent).toContain('Loading Prepare')
    act(() => store.select(target))
    expect(description()!.readOnly || description()!.disabled).toBe(false)
    saidSince()

    const history = new ControlFlowHistory(sampleModel())
    const source = createPackageLivePropertySource({
      packageId: 'pkg-1', getModel: () => history.current, getGraphMeta: () => ({ packageName: 'LoadSales', relativePath: 'LoadSales.dtsx', dtsId: '{1}', refId: 'Package', protectionLevel: 'DontSaveSensitive', packageProperties: samplePackageProps() }),
      getAuthoritativeDataFlows: () => ({}), getProjectProtectionLevel: () => undefined, getRevision: () => 1, subscribe: never, commitModel: next => { history.pushLogical(next) }, isDirty: () => history.isLogicalDirty, save: async () => true
    })
    let registration!: { dispose(): void }
    await act(async () => { registration = store.registerLiveSource(source); await Promise.resolve() })
    expect(host.textContent).toContain('Synced with LoadSales.dtsx')
    expect(store.draft('package:pkg-1')).toBeUndefined()
    expect(saidSince()).toEqual(['properties'])

    // Without properties to keep, loading is all it says; an object that a loaded package does not hold is gone.
    await act(async () => { registration.dispose(); store.select(task); await Promise.resolve() })
    expect(host.querySelector('.ssis-props-body')!.textContent).toContain('Loading Prepare')
    await act(async () => { registration = store.registerLiveSource(source); await Promise.resolve() })
    expect(host.querySelector('.ssis-props-body')!.textContent).toContain('Selected object is no longer available')

    // Closing it goes back to the file, which is loading again from the first moment.
    act(() => store.select(target))
    act(() => registration.dispose())
    expect(shownBeforeRead).toEqual(['Loading LoadSales.dtsx…', 'Loading LoadSales.dtsx…'])
    documents.dispose()
  })

  it('never writes the file of a package a restored tab has open, and hands an edit made before to its designer', async () => {
    const savePackageProperties = vi.fn(async (_input: unknown) => ({ saved: true, packageName: 'LoadSales', dtsId: '{1}', refId: 'Package', properties: samplePackageProps() })), dirty = new Map<string, () => Promise<boolean>>(), key = 'package:pkg-1'
    const shown = new Map<string, string>(), notify = vi.fn((toast: { key: string; message: string }) => { shown.set(toast.key, toast.message) }), dismissNotice = (shownKey: string) => { shown.delete(shownKey) }
    const refusal = 'LoadSales.dtsx is open in a designer. Change its properties there, or close its tab to save them here.', says = () => [...shown.values()]
    let hasTab!: (packageId: string) => boolean
    const ssisStudio = {
      packageLinks: packageLinks(),
      getSnapshot: initialSsisStudioSnapshot, subscribe: never, savePackageProperties, registerPackageTabProvider: (provider: typeof hasTab) => { hasTab = provider; return { dispose: () => {} } },
      registerDirtyDocument: (doc: { id: string }, save: () => Promise<boolean>) => { dirty.set(doc.id, save); return { dispose: () => { dirty.delete(doc.id) } } }, markDocumentClean: (id: string) => { dirty.delete(id) }
    }
    const documents = new SsisDocumentService({ ssisStudio, monaco: {}, notify, dismissNotice } as never), store = documents.properties
    cleanups.push(() => documents.dispose())
    const read = { packageName: 'LoadSales', properties: samplePackageProps() }
    const edit = { ...read, properties: { ...read.properties, description: 'Typed before the tab was back' } }
    const draft = { targetKey: key, target: { kind: 'package' as const, packageId: 'pkg-1', packageName: 'LoadSales.dtsx' }, label: 'LoadSales.dtsx', base: read, value: edit, dirty: true, saving: false }
    store.setDraft(draft)
    documents.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', activate: false })
    // The studio, which asks before it opens a package with such an edit, learns of the tab.
    expect([hasTab('pkg-1'), hasTab('pkg-2')]).toEqual([true, false])

    // Still loading, or never loaded: the edit stays, and saving says why it did not happen.
    expect(await dirty.get(propertiesDirtyDocId(key))!()).toBe(false)
    expect(savePackageProperties).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error', message: refusal }))
    expect(store.draft(key)?.dirty).toBe(true)

    // Closing the tab, as it says, takes the message back and keeps the edit, which can now be saved.
    expect(await documents.close('ssis-pkg:pkg-1')).toBe(true)
    expect([says(), store.draft(key)?.dirty, hasTab('pkg-1')]).toEqual([[], true, false])
    expect(await store.saveDraft(key)).toBe(true)
    expect([savePackageProperties.mock.calls.length, says()]).toEqual([1, ['Saved LoadSales.dtsx properties.']])

    // So does a revert; and a failure of another kind stays until its save succeeds, whatever happens to a tab.
    shown.clear()
    store.setDraft(draft)
    documents.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', activate: false })
    await store.saveDraft(key)
    expect(says()).toEqual([refusal])
    store.revertDraft(key, { silent: true })
    expect(says()).toEqual([])
    await documents.close('ssis-pkg:pkg-1')
    store.setDraft(draft)
    savePackageProperties.mockRejectedValueOnce(new Error('The file is read-only.'))
    expect(await store.saveDraft(key)).toBe(false)
    documents.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', activate: false })
    await documents.close('ssis-pkg:pkg-1')
    expect(says()).toEqual(['The file is read-only.'])
    expect(await store.saveDraft(key)).toBe(true)
    expect(says()).toEqual(['Saved LoadSales.dtsx properties.'])

    shown.clear()
    store.setDraft(draft)
    documents.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', activate: false })
    await store.saveDraft(key)
    expect(says()).toEqual([refusal])

    // Loaded: the edit is the designer's, as one step beside what the file has by now, and nothing of it is left behind.
    const model = sampleModel(), history = new ControlFlowHistory({ ...model, packageProperties: { ...samplePackageProps(), localeId: 1031 } }), save = vi.fn(async () => true)
    const source = createPackageLivePropertySource({
      packageId: 'pkg-1', getModel: () => history.current, getGraphMeta: () => ({ packageName: 'LoadSales', relativePath: 'LoadSales.dtsx', dtsId: '{1}', refId: 'Package', protectionLevel: 'DontSaveSensitive', packageProperties: samplePackageProps() }),
      getAuthoritativeDataFlows: () => ({}), getProjectProtectionLevel: () => undefined, getRevision: () => 1, subscribe: never, commitModel: next => { history.pushLogical(next) }, isDirty: () => history.isLogicalDirty, save
    })
    store.registerLiveSource(source)
    const inDesigner = () => [history.current.packageProperties?.description, history.current.packageProperties?.localeId]
    expect(inDesigner()).toEqual(['Typed before the tab was back', 1031])
    expect([store.draft(key), dirty.size, history.isLogicalDirty, says()]).toEqual([undefined, 0, true, []])
    history.undo()
    expect(inDesigner()).toEqual(['Initial package description', 1031])

    // A save under way when the designer came, and failed since, does not report the designer's save as its own.
    store.setDraft(draft)
    expect(await store.saveDraft(key)).toBe(true)
    expect([inDesigner(), save.mock.calls.length, store.draft(key)]).toEqual([['Typed before the tab was back', 1031], 1, undefined])
  })

  it('refreshes clean project/connection drafts on unlock/reload, opens fx editor on pc:expression, and lists Data Flow objects for parent task (#5, #6, #9, #10)', async () => {
    // #6: Background model updates must not hijack away from a Project or Connection Manager
    const emptyNodes = new Set<string>()
    const emptyConstraints = new Set<string>()
    const prevSel = { active: true, subTab: 'controlFlow', nodes: emptyNodes, constraints: emptyConstraints, handlerId: null }
    const sameSel = { active: true, subTab: 'controlFlow', nodes: emptyNodes, constraints: emptyConstraints, handlerId: null }
    const pkgTarget = { kind: 'package' as const, packageId: 'pkg-1', projectId: 'proj-1', packageName: 'LoadSales' }
    const projTarget = { kind: 'project' as const, projectId: 'proj-1', projectName: 'SalesEtl' }
    expect(shouldPublishPackagePropertySelection(prevSel, sameSel, projTarget, pkgTarget)).toBe(false)
    expect(shouldPublishPackagePropertySelection(prevSel, sameSel, pkgTarget, pkgTarget)).toBe(true)
    expect(shouldPublishPackagePropertySelection(prevSel, { ...sameSel, nodes: new Set() }, projTarget, pkgTarget)).toBe(true)

    // #5 + #9 + #10: Mounted SsisPropertiesPane integration
    const lockedProj: SsisProjectPropertiesDto = {
      projectId: 'proj-1',
      projectKey: 'SalesEtl',
      name: 'SalesEtl',
      projectGuid: '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}',
      productVersion: '16.0',
      schemaVersion: '2.0',
      description: 'Locked view',
      deploymentModel: 'Project',
      targetServerVersion: 'SQLServer2022',
      activeConfiguration: 'Development',
      configurations: [{ name: 'Development', targetServerVersion: 'SQLServer2022', protectionLevel: 'EncryptSensitiveWithPassword' }],
      protectionLevel: 'EncryptSensitiveWithPassword',
      requiresPassword: true,
      locked: true,
      packageCount: 1,
      connectionCount: 1,
      properties: {}
    }
    const unlockedProj: SsisProjectPropertiesDto = { ...lockedProj, locked: false, description: 'Unlocked view' }
    const getProjectProperties = vi.fn()
      .mockResolvedValueOnce(lockedProj)
      .mockResolvedValueOnce(unlockedProj)

    let studioSnap = {
      ...initialSsisStudioSnapshot(),
      activePackageId: 'pkg-1',
      workspace: {
        ...emptySsisWorkspace(),
        kind: 'solution' as const,
        solutionId: 'sol-1',
        projects: [{
          id: 'proj-1',
          name: 'SalesEtl',
          relativePath: 'SalesEtl/SalesEtl.dtproj',
          state: 'locked' as 'locked' | 'loaded',
          protectionLevel: 'EncryptSensitiveWithPassword' as const,
          targetServerVersion: 'SQLServer2022' as const,
          trusted: true,
          packages: [],
          connectionManagers: [],
          scripts: []
        }]
      }
    }
    const studioListeners = new Set<() => void>()
    const store = new SsisPropertiesStore()
    store.select(projTarget)

    const fakeWorkbench = {
      keybindings: noKeys,
      ssisStudio: {
        packageLinks: packageLinks(),
        getSnapshot: () => studioSnap,
        subscribe: (fn: () => void) => { studioListeners.add(fn); return () => studioListeners.delete(fn) },
        activeProjectId: () => 'proj-1',
        setActivePanel: vi.fn(),
        getProjectProperties
      },
      ssisDocuments: { properties: store, ...noDocuments },
      ssisPanes: noPanes,
      ssisEditorGroups: noGroups,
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
    await act(async () => { await Promise.resolve() })
    expect(host.textContent).toContain('Unlock…')

    // Flip project state locked -> loaded; clean draft must re-fetch unlocked properties (#5)
    studioSnap = {
      ...studioSnap,
      workspace: {
        ...studioSnap.workspace,
        projects: [{ ...studioSnap.workspace.projects[0]!, state: 'loaded' }]
      }
    }
    await act(async () => {
      for (const fn of studioListeners) fn()
      await Promise.resolve()
    })
    expect(getProjectProperties).toHaveBeenCalledTimes(2)
    expect(host.textContent).not.toContain('Unlock…')

    // #10: Inspecting parent Data Flow Task includes Data Flow components in Object Picker
    const history = new ControlFlowHistory(sampleModel())
    const pkgMeta: Pick<SsisPackageGraphDto, 'packageName' | 'relativePath' | 'dtsId' | 'refId' | 'protectionLevel' | 'packageProperties'> = {
      packageName: 'LoadSales',
      relativePath: 'LoadSales.dtsx',
      dtsId: '{00000000-0000-0000-0000-000000000001}',
      refId: 'Package',
      protectionLevel: 'DontSaveSensitive',
      packageProperties: samplePackageProps()
    }
    const pkgLive = createPackageLivePropertySource({
      packageId: 'pkg-1',
      projectId: 'proj-1',
      getModel: () => history.current,
      getGraphMeta: () => pkgMeta,
      getAuthoritativeDataFlows: () => history.current.layout.dataFlows,
      getProjectProtectionLevel: () => 'DontSaveSensitive',
      getRevision: () => 1,
      subscribe: () => () => {},
      commitModel: next => { history.pushLogical(next) },
      isDirty: () => history.isLogicalDirty,
      save: async () => true
    })
    const dfLive: SsisLivePropertySource = {
      key: liveSourceKeyForDataFlow('pkg-1', 'exec-1'),
      packageId: 'pkg-1',
      packageName: 'LoadSales',
      projectId: 'proj-1',
      revision: () => 1,
      subscribe: () => () => {},
      describe: () => null,
      labelOf: () => '',
      apply: () => false,
      applyExpression: () => false,
      supportsCustomAttributes: () => false,
      objects: () => [{
        key: 'dfc:pkg-1:exec-1:comp-1',
        target: { kind: 'dfComponent', packageId: 'pkg-1', projectId: 'proj-1', taskId: 'exec-1', componentId: 'comp-1', componentName: 'OLE DB Source' },
        label: 'OLE DB Source',
        kindLabel: 'Component',
        icon: 'ssis-dataflow'
      }],
      isDirty: () => false,
      save: async () => true,
      selectOnSurface: vi.fn()
    }
    let dispPkg!: { dispose(): void }
    let dispDf!: { dispose(): void }
    act(() => {
      dispPkg = store.registerLiveSource(pkgLive)
      dispDf = store.registerLiveSource(dfLive)
      store.select({ kind: 'executable', packageId: 'pkg-1', projectId: 'proj-1', executableId: 'exec-1', executableName: 'Exec SQL A' })
    })
    const pickerSelect = host.querySelector('select[aria-label="Inspected SSIS Object"]') as HTMLSelectElement
    expect([...pickerSelect.options].some(o => o.textContent?.includes('OLE DB Source'))).toBe(true)
    // Choosing one there tells the open designer to select it too, but not while pinned.
    const choose = (value: string) => act(() => { pickerSelect.value = value; pickerSelect.dispatchEvent(new Event('change', { bubbles: true })) })
    choose('dfc:pkg-1:exec-1:comp-1')
    expect(dfLive.selectOnSurface).toHaveBeenCalledExactlyOnceWith(dfLive.objects()[0]!.target)
    act(() => { store.setPinned(true) })
    choose([...pickerSelect.options].find(option => option.textContent?.includes('(Package)'))!.value)
    expect([store.target?.kind, vi.mocked(dfLive.selectOnSurface!).mock.calls.length]).toEqual(['package', 1])
    act(() => { store.setPinned(false) })

    // #9: Clicking fx on precedence constraint Expression opens Expression Editor and commits pc.expression
    const disposeFx = registerExpressionEditorHook(async req => {
      expect(req.propertyName).toBe('Expression')
      return { accepted: true, expression: '@[User::Rows] > 0' }
    })
    cleanups.push(disposeFx)
    act(() => {
      store.select({ kind: 'constraint', packageId: 'pkg-1', projectId: 'proj-1', constraintId: 'pc-1', constraintName: 'Constraint' })
    })
    const fxBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Edit Expression for Expression"]')!
    expect(fxBtn).not.toBeNull()
    await act(async () => { fxBtn.click(); await Promise.resolve() })
    expect(history.current.precedenceConstraints[0]!.expression).toBe('@[User::Rows] > 0')

    act(() => {
      dispDf.dispose()
      dispPkg.dispose()
      store.dispose()
    })
  })
})
