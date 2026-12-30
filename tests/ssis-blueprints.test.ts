// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  parseBlueprintDragPayload,
  parseSharedScriptDragPayload,
  ssisBlueprintCheckUpdatesSchema,
  ssisBlueprintInstantiateSchema,
  ssisBlueprintPreviewReapplySchema,
  ssisBlueprintReapplySchema,
  ssisBlueprintSaveSchema,
  ssisInsertSharedScriptSchema,
  type SsisBlueprintInstanceUpdateView,
  type SsisBlueprintPreviewReapplyResult,
  type SsisBlueprintReapplyResult,
  type SsisBlueprintSummaryView
} from '../src/shared/ssis-studio/blueprints'
import type { SsisConnectionManagerView } from '../src/shared/ssis-studio/connections'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import type { SsisSharedScriptIndexEntry } from '../src/shared/ssis-studio/scripts'
import {
  ControlFlowHistory,
  addLibraryScriptTaskToScope,
  mergeBlueprintIntoControlFlowScope,
  type PackageDesignerModel
} from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import {
  DataFlowHistory,
  addLibraryScriptComponentToDataFlow,
  type DataFlowModelState
} from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import Toolbox, {
  SSIS_TOOLBOX_BLUEPRINT_MIME,
  SSIS_TOOLBOX_SHARED_SCRIPT_MIME
} from '../src/renderer/src/ssis-studio/canvas/Toolbox'
import DataFlowToolbox, {
  SSIS_DF_TOOLBOX_BLUEPRINT_MIME,
  SSIS_DF_TOOLBOX_SHARED_SCRIPT_MIME
} from '../src/renderer/src/ssis-studio/canvas/DataFlowToolbox'
import SolutionExplorer from '../src/renderer/src/ssis-studio/SolutionExplorer'
import SaveBlueprintModal, { validateBlueprintFolderName } from '../src/renderer/src/ssis-studio/SaveBlueprintModal'
import BlueprintInstantiateModal, { type UpstreamColumnOption } from '../src/renderer/src/ssis-studio/BlueprintInstantiateModal'
import BlueprintUpdateModal from '../src/renderer/src/ssis-studio/BlueprintUpdateModal'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function mount(element: ReturnType<typeof createElement>): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  cleanups.push(() => { act(() => { root.unmount() }) })
  return host
}

const sampleCfBlueprint: SsisBlueprintSummaryView = {
  name: 'AuditLogSequence',
  relativePath: 'blueprints/AuditLogSequence',
  description: 'Standard audit logging sequence container with OnError handler',
  kind: 'controlFlow',
  version: '1.1.0',
  nodeCount: 3,
  edgeCount: 2,
  slots: {
    connections: [{
      name: 'AuditDb',
      originalId: '{11111111-1111-1111-1111-111111111111}',
      originalRefId: 'Project.ConnectionManagers[AuditDb]',
      creationName: 'OLEDB',
      required: true
    }],
    parameters: [{
      name: 'BatchName',
      originalRef: '$Project::BatchName',
      required: true
    }],
    variables: [{
      name: 'RunTag',
      originalRef: 'User::RunTag',
      required: false
    }],
    inputColumns: []
  },
  scripts: []
}

const sampleDfBlueprint: SsisBlueprintSummaryView = {
  name: 'CleanseCustomerFlow',
  relativePath: 'blueprints/CleanseCustomerFlow',
  description: 'Normalizes customer email and hashes PII columns',
  kind: 'dataFlow',
  version: '2.0.0',
  nodeCount: 2,
  edgeCount: 1,
  slots: {
    connections: [],
    parameters: [],
    variables: [],
    inputColumns: [{
      name: 'Email',
      originalLineageId: 'Package\\DFT\\Src.Outputs[Out].Columns[Email]',
      dataType: 'wstr',
      length: 200,
      required: true
    }]
  },
  scripts: [{
    targetKey: 'Package\\DFT\\HashScript',
    kind: 'scriptComponent',
    sharedSourcePath: 'shared-scripts/PiiHasher',
    tier: 'tierA'
  }]
}

const sampleSharedTask: SsisSharedScriptIndexEntry = {
  name: 'AuditLogger',
  sourcePath: 'shared-scripts/AuditLogger',
  kind: 'scriptTask',
  tier: 'tierA',
  manifestIsShared: true,
  packageCount: 3,
  projectCount: 2,
  usageSummary: 'Used by 3 packages across 2 projects',
  contract: { inputs: [], outputs: [], inputColumns: [], outputColumns: [] },
  usages: []
}

const sampleSharedComp: SsisSharedScriptIndexEntry = {
  name: 'PiiHasher',
  sourcePath: 'shared-scripts/PiiHasher',
  kind: 'scriptComponent',
  tier: 'tierB',
  manifestIsShared: true,
  packageCount: 2,
  projectCount: 1,
  usageSummary: 'Used by 2 packages across 1 project',
  contract: { inputs: [], outputs: [], inputColumns: [], outputColumns: [] },
  usages: []
}

const sampleConnections: readonly SsisConnectionManagerView[] = [
  {
    id: 'conn-1',
    dtsId: '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}',
    projectId: 'proj-1',
    projectName: 'Analytics',
    scope: 'project',
    name: 'ProdAuditDb',
    creationName: 'OLEDB',
    kind: 'oledb',
    delayValidation: false,
    retainSameConnection: false,
    sanitizedConnectionString: 'Data Source=sql01;Initial Catalog=Audit;',
    hasPassword: false,
    secretSlotOwnerId: 'conn-1',
    parsedFields: { server: 'sql01', database: 'Audit' },
    propertyExpressions: [],
    isSqlServerTarget: true
  }
]

describe('PR 6B Blueprint schemas, drag payloads & validation', () => {
  it('validates save, instantiate, and insertSharedScript zod schemas strictly', () => {
    expect(ssisBlueprintSaveSchema.safeParse({
      packageId: 'pkg-1',
      kind: 'controlFlow',
      name: 'AuditSequence',
      selectedIds: ['{11111111-1111-1111-1111-111111111111}']
    }).success).toBe(true)

    expect(ssisBlueprintSaveSchema.safeParse({
      packageId: 'pkg-1',
      kind: 'controlFlow',
      name: 'AuditSequence',
      selectedIds: []
    }).success).toBe(false)

    expect(ssisBlueprintInstantiateSchema.safeParse({
      packageId: 'pkg-1',
      blueprintName: 'AuditSequence',
      dropX: 120,
      dropY: 80,
      connectionBindings: {
        AuditDb: {
          connectionManagerId: '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}',
          connectionManagerRefId: 'Project.ConnectionManagers[ProdAuditDb]'
        }
      },
      parameterBindings: { BatchName: '$Project::ProdBatch' }
    }).success).toBe(true)

    expect(ssisInsertSharedScriptSchema.safeParse({
      packageId: 'pkg-1',
      kind: 'scriptTask',
      sharedSourcePath: 'shared-scripts/AuditLogger',
      mode: 'linked'
    }).success).toBe(true)

    expect(ssisInsertSharedScriptSchema.safeParse({
      packageId: 'pkg-1',
      kind: 'scriptTask',
      sharedSourcePath: 'shared-scripts/AuditLogger',
      mode: 'invalid'
    }).success).toBe(false)
  })

  it('parses Solution Library drag payloads safely', () => {
    const parsedScript = parseSharedScriptDragPayload(JSON.stringify({
      name: 'AuditLogger',
      sourcePath: 'shared-scripts/AuditLogger',
      kind: 'scriptTask',
      tier: 'tierA',
      mode: 'copy'
    }))
    expect(parsedScript).toEqual({
      name: 'AuditLogger',
      sourcePath: 'shared-scripts/AuditLogger',
      kind: 'scriptTask',
      tier: 'tierA',
      mode: 'copy'
    })
    expect(parseSharedScriptDragPayload('not-json')).toBeNull()

    const parsedBp = parseBlueprintDragPayload(JSON.stringify({
      name: 'AuditLogSequence',
      kind: 'controlFlow',
      version: '1.1.0'
    }))
    expect(parsedBp).toEqual({
      name: 'AuditLogSequence',
      kind: 'controlFlow',
      version: '1.1.0'
    })
    expect(parseBlueprintDragPayload(JSON.stringify({ name: '', kind: 'controlFlow' }))).toBeNull()
  })

  it('refuses unsafe blueprint folder names in SaveBlueprintModal validator', () => {
    expect(validateBlueprintFolderName('AuditSequence')).toBeNull()
    expect(validateBlueprintFolderName('../escape')).toBeTruthy()
    expect(validateBlueprintFolderName('a/b')).toBeTruthy()
    expect(validateBlueprintFolderName('CON')).toBeTruthy()
    expect(validateBlueprintFolderName('.git')).toBeTruthy()
    expect(validateBlueprintFolderName('bad.')).toBeTruthy()
  })
})

describe('PR 6B Single-step Undo/Redo graph helpers', () => {
  it('merges Control Flow blueprint and shared script insertion as single undoable history steps', () => {
    const initial: PackageDesignerModel = {
      executables: [],
      precedenceConstraints: [],
      eventHandlers: [],
      layout: {
        schemaVersion: 1,
        packageName: 'Main',
        seededFromDesignTime: false,
        controlFlow: { nodes: {}, annotations: [] },
        dataFlows: {},
        eventHandlers: {}
      }
    }
    const hist = new ControlFlowHistory(initial)

    const merged = mergeBlueprintIntoControlFlowScope(
      { executables: initial.executables, precedenceConstraints: initial.precedenceConstraints, layout: initial.layout.controlFlow },
      [{
        id: '{1}', refId: 'Package\\Step A', dtsId: '{1}', objectName: 'Step A',
        creationName: 'Microsoft.ExecuteSQLTask', kind: 'ExecuteSql', isContainer: false,
        disabled: false, delayValidation: false, hasDataFlow: false, dataFlowComponentCount: 0,
        propertyExpressions: [], executables: [], precedenceConstraints: [], eventHandlers: []
      }, {
        id: '{2}', refId: 'Package\\Step B', dtsId: '{2}', objectName: 'Step B',
        creationName: 'Microsoft.ExecuteSQLTask', kind: 'ExecuteSql', isContainer: false,
        disabled: false, delayValidation: false, hasDataFlow: false, dataFlowComponentCount: 0,
        propertyExpressions: [], executables: [], precedenceConstraints: [], eventHandlers: []
      }],
      [{
        id: '{3}', refId: 'Package.PrecedenceConstraints[C1]', dtsId: '{3}', objectName: 'C1',
        fromRefId: 'Package\\Step A', toRefId: 'Package\\Step B', value: 'Success',
        evalOp: 'Constraint', logicalAnd: true, disabled: false
      }],
      { 'Package\\Step A': { x: 100, y: 100, width: 228, height: 64 } },
      null
    )
    hist.pushLogical({
      ...initial,
      executables: merged.executables,
      precedenceConstraints: merged.precedenceConstraints,
      layout: { ...initial.layout, controlFlow: merged.layout }
    })
    expect(hist.current.executables).toHaveLength(2)
    expect(hist.current.precedenceConstraints).toHaveLength(1)
    expect(hist.isLogicalDirty).toBe(true)

    const afterUndo = hist.undo()
    expect(afterUndo?.executables).toHaveLength(0)
    expect(hist.isLogicalDirty).toBe(false)

    const scriptAdded = addLibraryScriptTaskToScope(
      { executables: [], precedenceConstraints: [], layout: { nodes: {}, annotations: [] } },
      { dtsId: '{9}', displayName: 'AuditLogger', objectDataXml: '<DTS:ObjectData />' },
      { x: 120, y: 90 },
      null
    )
    expect(scriptAdded.createdId).toBe('{9}')
    expect(scriptAdded.state.executables[0]?.kind).toBe('ScriptTask')
    expect(scriptAdded.state.layout.nodes['Package\\AuditLogger']).toBeDefined()
  })

  it('adds Data Flow shared script component as a single undoable DataFlowHistory step', () => {
    const initial: DataFlowModelState = {
      components: [],
      paths: [],
      layout: { nodes: {}, annotations: [] }
    }
    const hist = new DataFlowHistory(initial)
    const { state, created } = addLibraryScriptComponentToDataFlow(
      initial,
      { displayName: 'PiiHasher', vstaProjectName: 'SC_1234567890abcdef1234567890abcdef' },
      { x: 200, y: 140 },
      'Package\\DFT'
    )
    hist.pushLogical(state)
    expect(created.kind).toBe('ScriptComponent')
    expect(hist.current.components).toHaveLength(1)
    expect(hist.undo()?.components).toHaveLength(0)
  })
})

describe('PR 6B UI — Solution Library Toolboxes, SolutionExplorer Blueprints & Modals', () => {
  it('renders Solution Library in Control Flow Toolbox with Link default, Shift-drag Copy, and mode popover', () => {
    const onInsertSharedScript = vi.fn()
    const onInsertBlueprint = vi.fn()

    const host = mount(createElement(Toolbox, {
      onInsert: vi.fn(),
      onInsertSharedScript,
      onInsertBlueprint,
      sharedScripts: [sampleSharedTask, sampleSharedComp],
      blueprints: [sampleCfBlueprint, sampleDfBlueprint]
    }))

    expect(host.textContent).toContain('Solution Library')
    expect(host.textContent).toContain('AuditLogger')
    expect(host.textContent).not.toContain('PiiHasher') // Data Flow script filtered out of Control Flow Toolbox
    expect(host.textContent).toContain('AuditLogSequence')
    expect(host.textContent).not.toContain('CleanseCustomerFlow')

    // Drag defaults to Linked; Shift-drag switches to Copy!
    const scriptRow = host.querySelector<HTMLElement>('[data-ssis-toolbox-shared-script="shared-scripts/AuditLogger"]')!
    expect(scriptRow).not.toBeNull()

    const dragData = new Map<string, string>()
    const dt = {
      setData: (k: string, v: string) => { dragData.set(k, v) },
      effectAllowed: 'none'
    }
    act(() => {
      const ev = new Event('dragstart', { bubbles: true }) as unknown as DragEvent
      Object.defineProperty(ev, 'dataTransfer', { value: dt })
      Object.defineProperty(ev, 'shiftKey', { value: false })
      scriptRow.dispatchEvent(ev)
    })
    expect(parseSharedScriptDragPayload(dragData.get(SSIS_TOOLBOX_SHARED_SCRIPT_MIME) ?? '')?.mode).toBe('linked')

    dragData.clear()
    act(() => {
      const ev = new Event('dragstart', { bubbles: true }) as unknown as DragEvent
      Object.defineProperty(ev, 'dataTransfer', { value: dt })
      Object.defineProperty(ev, 'shiftKey', { value: true })
      scriptRow.dispatchEvent(ev)
    })
    expect(parseSharedScriptDragPayload(dragData.get(SSIS_TOOLBOX_SHARED_SCRIPT_MIME) ?? '')?.mode).toBe('copy')

    // Quick mode popover offers Insert Linked and Insert as Copy (Template)
    const modeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Insert Mode for AuditLogger"]')!
    act(() => { modeBtn.click() })
    const copyOpt = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Insert as Copy (Template)'))!
    expect(copyOpt).toBeTruthy()
    act(() => { copyOpt.click() })
    expect(onInsertSharedScript).toHaveBeenCalledWith(sampleSharedTask, 'copy')

    // Blueprint drag sets SSIS_TOOLBOX_BLUEPRINT_MIME
    const bpRow = host.querySelector<HTMLElement>('[data-ssis-toolbox-blueprint="AuditLogSequence"]')!
    dragData.clear()
    act(() => {
      const ev = new Event('dragstart', { bubbles: true }) as unknown as DragEvent
      Object.defineProperty(ev, 'dataTransfer', { value: dt })
      bpRow.dispatchEvent(ev)
    })
    expect(parseBlueprintDragPayload(dragData.get(SSIS_TOOLBOX_BLUEPRINT_MIME) ?? '')?.name).toBe('AuditLogSequence')
  })

  it('renders Solution Library in Data Flow Toolbox with scriptComponent & dataFlow blueprints', () => {
    const onInsertSharedScript = vi.fn()
    const onInsertBlueprint = vi.fn()

    const host = mount(createElement(DataFlowToolbox, {
      onInsert: vi.fn(),
      onInsertSharedScript,
      onInsertBlueprint,
      sharedScripts: [sampleSharedTask, sampleSharedComp],
      blueprints: [sampleCfBlueprint, sampleDfBlueprint]
    }))

    expect(host.textContent).toContain('Solution Library')
    expect(host.textContent).toContain('PiiHasher')
    expect(host.textContent).not.toContain('AuditLogger')
    expect(host.textContent).toContain('CleanseCustomerFlow')
    expect(host.textContent).not.toContain('AuditLogSequence')

    const dragData = new Map<string, string>()
    const dt = { setData: (k: string, v: string) => { dragData.set(k, v) }, effectAllowed: 'none' }
    const scriptRow = host.querySelector<HTMLElement>('[data-ssis-df-toolbox-shared-script="shared-scripts/PiiHasher"]')!
    act(() => {
      const ev = new Event('dragstart', { bubbles: true }) as unknown as DragEvent
      Object.defineProperty(ev, 'dataTransfer', { value: dt })
      Object.defineProperty(ev, 'shiftKey', { value: true })
      scriptRow.dispatchEvent(ev)
    })
    expect(parseSharedScriptDragPayload(dragData.get(SSIS_DF_TOOLBOX_SHARED_SCRIPT_MIME) ?? '')?.mode).toBe('copy')

    const bpRow = host.querySelector<HTMLElement>('[data-ssis-df-toolbox-blueprint="CleanseCustomerFlow"]')!
    dragData.clear()
    act(() => {
      const ev = new Event('dragstart', { bubbles: true }) as unknown as DragEvent
      Object.defineProperty(ev, 'dataTransfer', { value: dt })
      bpRow.dispatchEvent(ev)
    })
    expect(parseBlueprintDragPayload(dragData.get(SSIS_DF_TOOLBOX_BLUEPRINT_MIME) ?? '')?.name).toBe('CleanseCustomerFlow')
  })

  it('renders top-level Blueprints section in SolutionExplorer with CF/DF pills and Insert action', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const onInsertBlueprint = vi.fn()
    const workspace: SsisWorkspaceSnapshot = {
      kind: 'solution',
      solutionId: 'sol-1',
      name: 'EnterpriseEtl.sln',
      displayLocation: 'C:\\src\\EnterpriseEtl.sln',
      trusted: true,
      projects: [],
      vaultAvailable: true,
      hostState: { supported: true, status: 'standby' }
    }

    const host = mount(createElement(WorkbenchProvider, {
      workbench: fixture as unknown as Workbench,
      children: createElement(SolutionExplorer, {
        workspace,
        recent: [],
        vault: { available: true, entries: [] },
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
        onLoadProject: vi.fn(),
        onUnloadProject: vi.fn(),
        onUnlockProject: vi.fn(),
        onTrustWorkspace: vi.fn(),
        onManageVault: vi.fn(),
        sharedScripts: [sampleSharedTask],
        blueprints: [sampleCfBlueprint, sampleDfBlueprint],
        onInsertBlueprint
      })
    }))

    expect(host.textContent).toContain('Blueprints')
    expect(host.textContent).toContain('AuditLogSequence')
    expect(host.textContent).toContain('CleanseCustomerFlow')
    expect(host.textContent).toContain('CF')
    expect(host.textContent).toContain('DF')

    const insertBtn = [...host.querySelectorAll('button')].find(b => b.title.includes('Insert AuditLogSequence'))!
    expect(insertBtn).toBeTruthy()
    act(() => { insertBtn.click() })
    expect(onInsertBlueprint).toHaveBeenCalledWith(sampleCfBlueprint)
  })

  it('binds Control Flow & Data Flow blueprint slots cleanly in BlueprintInstantiateModal', async () => {
    const onInstantiateCf = vi.fn().mockResolvedValue(undefined)
    const cfHost = mount(createElement(BlueprintInstantiateModal, {
      blueprint: sampleCfBlueprint,
      connections: sampleConnections,
      availableParameters: ['$Project::ProdBatch'],
      availableVariables: ['User::RunTag'],
      onInstantiate: onInstantiateCf,
      onClose: vi.fn()
    }))

    expect(cfHost.textContent).toContain('AuditLogSequence')
    expect(cfHost.textContent).toContain('Connection managers (1)')
    expect(cfHost.textContent).toContain('Parameters (1)')

    const form = cfHost.querySelector('form')!
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(onInstantiateCf).toHaveBeenCalledTimes(1)
    expect(onInstantiateCf.mock.calls[0]?.[0]?.connectionBindings?.AuditDb).toEqual({
      connectionManagerId: '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}',
      connectionManagerRefId: 'Project.ConnectionManagers[ProdAuditDb]'
    })

    const upstreamCols: readonly UpstreamColumnOption[] = [{
      key: 'src::out::lid-email',
      componentId: 'src',
      componentName: 'CustomerSource',
      outputId: 'Package\\DFT\\CustomerSource.Outputs[Out]',
      outputName: 'Out',
      lineageId: 'Package\\DFT\\CustomerSource.Outputs[Out].Columns[Email]',
      columnName: 'Email',
      dataType: 'wstr',
      length: 200
    }]
    const onInstantiateDf = vi.fn().mockResolvedValue(undefined)
    const dfHost = mount(createElement(BlueprintInstantiateModal, {
      blueprint: sampleDfBlueprint,
      connections: sampleConnections,
      upstreamColumns: upstreamCols,
      onInstantiate: onInstantiateDf,
      onClose: vi.fn()
    }))

    expect(dfHost.textContent).toContain('Input columns (1)')
    expect(dfHost.textContent).toContain('CustomerSource.Email')
    const dfForm = dfHost.querySelector('form')!
    await act(async () => {
      dfForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(onInstantiateDf).toHaveBeenCalledTimes(1)
    expect(onInstantiateDf.mock.calls[0]?.[0]?.inputColumnBindings?.Email?.lineageId).toBe(
      'Package\\DFT\\CustomerSource.Outputs[Out].Columns[Email]'
    )
  })

  it('keeps a blueprint dialog open for the second press of the double-click that opened it, which lands on its backdrop', () => {
    const dialogs = (onClose: () => void) => [
      createElement(BlueprintInstantiateModal, { blueprint: sampleCfBlueprint, connections: [], onInstantiate: vi.fn(), onClose }),
      createElement(SaveBlueprintModal, { kind: 'controlFlow', selectedLabels: [], onSave: vi.fn(), onClose }),
      createElement(BlueprintUpdateModal, { connectionsByProject: {}, onCheckUpdates: () => new Promise<never>(() => {}), onPreviewReapply: vi.fn(), onReapply: vi.fn(), onClose })
    ]
    const onClose = vi.fn()
    for (const [index, dialog] of dialogs(onClose).entries()) {
      const backdrop = mount(dialog).querySelector('.ssis-bp-backdrop')!
      const press = (target: Element, detail: number) => act(() => { target.dispatchEvent(new MouseEvent('click', { bubbles: true, detail })) })
      press(backdrop, 2)
      press(backdrop.querySelector('[role="dialog"]')!, 1)
      expect(onClose).toHaveBeenCalledTimes(index)
      press(backdrop, 1)
      expect(onClose).toHaveBeenCalledTimes(index + 1)
    }
  })

  it('submits valid blueprint metadata from SaveBlueprintModal and shows secret-stripping note', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    const host = mount(createElement(SaveBlueprintModal, {
      kind: 'controlFlow',
      selectedLabels: ['Audit Sequence', 'Log Start'],
      defaultName: 'AuditSequence',
      onSave,
      onClose: vi.fn()
    }))

    expect(host.textContent).toContain('Sensitive="1"')
    expect(host.textContent).toContain('<EncryptedData>')

    const form = host.querySelector('form')!
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(onSave).toHaveBeenCalledWith({
      name: 'AuditSequence',
      version: '1.0.0',
      description: ''
    })
  })

  it('binds disambiguated $Project:: and $Package:: parameter slots independently in BlueprintInstantiateModal', async () => {
    const collidingBp: SsisBlueprintSummaryView = {
      ...sampleCfBlueprint,
      name: 'DualParamBlueprint',
      slots: {
        connections: [],
        parameters: [
          { name: '$Project::BatchId', originalRef: '$Project::BatchId', required: true },
          { name: '$Package::BatchId', originalRef: '$Package::BatchId', required: true }
        ],
        variables: [],
        inputColumns: []
      }
    }
    const onInstantiate = vi.fn().mockResolvedValue(undefined)
    const host = mount(createElement(BlueprintInstantiateModal, {
      blueprint: collidingBp,
      connections: sampleConnections,
      availableParameters: ['$Project::BatchId', '$Package::BatchId'],
      onInstantiate,
      onClose: vi.fn()
    }))

    expect(host.textContent).toContain('Parameters (2)')
    const form = host.querySelector('form')!
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(onInstantiate).toHaveBeenCalledTimes(1)
    expect(onInstantiate.mock.calls[0]?.[0]?.parameterBindings).toEqual({
      '$Project::BatchId': '$Project::BatchId',
      '$Package::BatchId': '$Package::BatchId'
    })
  })
})

describe('PR 8D Opt-in Blueprint Update Check, Semantic Diff Preview & Re-apply', () => {
  const emptySlots = { connections: [], parameters: [], variables: [], inputColumns: [] }

  const outdatedWithLocalEdits: SsisBlueprintInstanceUpdateView = {
    packageId: 'pkg-etl-1',
    packageName: 'LoadSales.dtsx',
    projectId: 'proj-1',
    instanceId: 'bp_inst_audit_1',
    blueprintName: 'AuditLogSequence',
    kind: 'controlFlow',
    status: 'updateAvailable',
    installedVersion: '1.0.0',
    latestVersion: '1.1.0',
    installedContentHash: 'a'.repeat(64),
    latestContentHash: 'b'.repeat(64),
    hasLocalEdits: true,
    namePrefix: 'Sales_',
    slotBindings: {
      'connection:AuditDb': 'Project.ConnectionManagers[ProdAuditDb]',
      'parameter:BatchName': '$Project::ProdBatch'
    },
    memberIds: ['{10000000-0000-0000-0000-000000000001}'],
    missingRequiredSlots: emptySlots
  }

  const upToDateInstance: SsisBlueprintInstanceUpdateView = {
    packageId: 'pkg-etl-2',
    packageName: 'LoadCustomers.dtsx',
    projectId: 'proj-1',
    instanceId: 'bp_inst_df_2',
    blueprintName: 'CleanseCustomerFlow',
    kind: 'dataFlow',
    status: 'upToDate',
    installedVersion: '2.0.0',
    latestVersion: '2.0.0',
    installedContentHash: 'c'.repeat(64),
    latestContentHash: 'c'.repeat(64),
    hasLocalEdits: false,
    slotBindings: {},
    memberIds: ['Package\\DFT\\Cleanse'],
    missingRequiredSlots: emptySlots
  }

  const samplePreview: SsisBlueprintPreviewReapplyResult = {
    instanceId: 'bp_inst_audit_1',
    blueprintName: 'AuditLogSequence',
    kind: 'controlFlow',
    installedVersion: '1.0.0',
    latestVersion: '1.1.0',
    hasLocalEdits: true,
    canApply: true,
    warnings: ['Local edits detected in AuditLogSequence (LoadSales.dtsx).'],
    missingRequiredSlots: emptySlots,
    preservedSlotBindings: {
      'connection:AuditDb': 'Project.ConnectionManagers[ProdAuditDb]',
      'parameter:BatchName': '$Project::ProdBatch'
    },
    semanticDiff: {
      fileKind: 'dtsx',
      fileStatus: 'modified',
      hintsLoaded: false,
      wasEncrypted: false,
      locked: false,
      lockedCode: null,
      lockedMessage: null,
      addedCount: 1,
      modifiedCount: 1,
      removedCount: 0,
      items: [
        {
          id: 'exec:log-start',
          category: 'executable',
          name: 'Sales_Log Start',
          changeKind: 'modified',
          objectType: 'ExecuteSql',
          parentId: null,
          canvasNodeId: '{10000000-0000-0000-0000-000000000001}',
          dataFlowTaskId: null,
          summary: '1 property changed',
          properties: [{
            path: 'ObjectData.SqlTaskData.SqlStatementSource',
            label: 'SQL Statement',
            changeKind: 'modified',
            beforeValue: 'EXEC dbo.AuditStart @v = 1',
            afterValue: 'EXEC dbo.AuditStart @v = 2, @strict = 1',
            language: 'sql',
            isSensitive: false,
            isCodeLike: true
          }]
        },
        {
          id: 'exec:log-metrics',
          category: 'executable',
          name: 'Sales_Log Metrics',
          changeKind: 'added',
          objectType: 'ExecuteSql',
          parentId: null,
          canvasNodeId: '{10000000-0000-0000-0000-000000000002}',
          dataFlowTaskId: null,
          summary: 'Added ExecuteSql',
          properties: []
        }
      ],
      controlFlowCanvas: null,
      dataFlowCanvases: [],
      codeDocument: null
    },
    updatedMemberIds: ['{10000000-0000-0000-0000-000000000001}', '{10000000-0000-0000-0000-000000000002}'],
    updatedContentHash: 'b'.repeat(64),
    updatedInstanceSnapshotHash: 'd'.repeat(64)
  }

  it('validates checkUpdates, previewReapply, and reapply Zod schemas strictly', () => {
    expect(ssisBlueprintCheckUpdatesSchema.safeParse({}).success).toBe(true)
    expect(ssisBlueprintCheckUpdatesSchema.safeParse({ packageId: 'pkg-1', blueprintName: 'AuditLogSequence' }).success).toBe(true)
    expect(ssisBlueprintCheckUpdatesSchema.safeParse({ unknownKey: 1 }).success).toBe(false)

    expect(ssisBlueprintPreviewReapplySchema.safeParse({
      packageId: 'pkg-1',
      instanceId: 'bp_inst_1',
      parameterBindingOverrides: { NewParam: '$Project::ProdTag' }
    }).success).toBe(true)
    expect(ssisBlueprintPreviewReapplySchema.safeParse({ packageId: '', instanceId: 'bp_inst_1' }).success).toBe(false)

    expect(ssisBlueprintReapplySchema.safeParse({
      packageId: 'pkg-1',
      instanceId: 'bp_inst_1',
      cleanGitMode: true
    }).success).toBe(true)
  })

  it('renders BlueprintUpdateModal with status pills, local-edit warning, semantic diff preview, and explicit apply action', async () => {
    const onCheckUpdates = vi.fn().mockResolvedValue({
      instances: [upToDateInstance, outdatedWithLocalEdits]
    })
    const onPreviewReapply = vi.fn().mockResolvedValue(samplePreview)
    const reapplyResult: SsisBlueprintReapplyResult = {
      applied: true,
      instanceId: 'bp_inst_audit_1',
      blueprintName: 'AuditLogSequence',
      kind: 'controlFlow',
      previousVersion: '1.0.0',
      appliedVersion: '1.1.0',
      hasLocalEdits: true,
      warnings: [],
      slotBindings: outdatedWithLocalEdits.slotBindings,
      memberIds: samplePreview.updatedMemberIds,
      contentHash: 'b'.repeat(64),
      instanceSnapshotHash: 'd'.repeat(64),
      executableCount: 4,
      semanticDiff: samplePreview.semanticDiff
    }
    const onReapply = vi.fn().mockResolvedValue(reapplyResult)
    const onClose = vi.fn()

    const host = mount(createElement(BlueprintUpdateModal, {
      connectionsByProject: { 'proj-1': sampleConnections },
      onCheckUpdates,
      onPreviewReapply,
      onReapply,
      onClose
    }))

    // Flush async checkUpdates + auto previewReapply for first sorted outdated instance
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(onCheckUpdates).toHaveBeenCalledTimes(1)
    expect(onPreviewReapply).toHaveBeenCalledWith({
      packageId: 'pkg-etl-1',
      instanceId: 'bp_inst_audit_1'
    })
    // Never auto-applies!
    expect(onReapply).not.toHaveBeenCalled()

    // Status pills, local-edits warning, preserved slot bindings, and Semantic Diff preview visible
    expect(host.textContent).toContain('Update available')
    expect(host.textContent).toContain('Up to date')
    expect(host.textContent).toContain('Local edits warning')
    expect(host.textContent).toContain('Preserved slot bindings')
    expect(host.textContent).toContain('Project.ConnectionManagers[ProdAuditDb]')
    expect(host.textContent).toContain('Sales_Log Start')
    expect(host.textContent).toContain('Sales_Log Metrics')
    expect(host.textContent).toContain('EXEC dbo.AuditStart @v = 2, @strict = 1')

    // The status shares the wrapping action bar with both long Re-apply buttons.
    const footer = host.querySelector('.dialog-footer.is-wrap')!
    expect(footer.querySelector('.ssis-bp-update-footer-note')).toBeTruthy()
    expect(footer.querySelectorAll('button')).toHaveLength(3)

    // Explicit click on Re-apply Selected Blueprint invokes onReapply
    const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Re-apply Selected Blueprint'))!
    expect(applyBtn).toBeTruthy()
    expect(applyBtn.disabled).toBe(false)

    await act(async () => {
      applyBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onReapply).toHaveBeenCalledWith({
      packageId: 'pkg-etl-1',
      instanceId: 'bp_inst_audit_1'
    })

    // Escape closes modal cleanly via React onKeyDown
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!
    act(() => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('blocks apply and renders new required slot picker when updated blueprint adds an unbound required slot', async () => {
    const newSlotInstance: SsisBlueprintInstanceUpdateView = {
      ...outdatedWithLocalEdits,
      hasLocalEdits: false,
      missingRequiredSlots: {
        connections: [],
        parameters: [{ name: 'EnvironmentTag', originalRef: '$Project::EnvironmentTag', required: true }],
        variables: [],
        inputColumns: []
      }
    }
    const blockedPreview: SsisBlueprintPreviewReapplyResult = {
      ...samplePreview,
      hasLocalEdits: false,
      canApply: false,
      missingRequiredSlots: newSlotInstance.missingRequiredSlots,
      semanticDiff: { ...samplePreview.semanticDiff, addedCount: 0, modifiedCount: 0, items: [] }
    }
    const onCheckUpdates = vi.fn().mockResolvedValue({ instances: [newSlotInstance] })
    const onPreviewReapply = vi.fn().mockResolvedValue(blockedPreview)
    const onReapply = vi.fn()

    const host = mount(createElement(BlueprintUpdateModal, {
      onCheckUpdates,
      onPreviewReapply,
      onReapply,
      onClose: vi.fn()
    }))

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(host.textContent).toContain('Bind new required slots')
    const slotInput = host.querySelector<HTMLInputElement>('input[aria-label="Bind New Parameter Slot EnvironmentTag"]')
    expect(slotInput).not.toBeNull()
    const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Re-apply Selected Blueprint'))!
    expect(applyBtn.disabled).toBe(true)
  })

  it('exposes Check Updates action on SolutionExplorer Blueprints section', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const onCheckBlueprintUpdates = vi.fn()
    const workspace: SsisWorkspaceSnapshot = {
      kind: 'solution',
      solutionId: 'sol-1',
      name: 'EnterpriseEtl.sln',
      displayLocation: 'C:\\src\\EnterpriseEtl.sln',
      trusted: true,
      projects: [],
      vaultAvailable: true,
      hostState: { supported: true, status: 'standby' }
    }

    const host = mount(createElement(WorkbenchProvider, {
      workbench: fixture as unknown as Workbench,
      children: createElement(SolutionExplorer, {
        workspace,
        recent: [],
        vault: { available: true, entries: [] },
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
        onLoadProject: vi.fn(),
        onUnloadProject: vi.fn(),
        onUnlockProject: vi.fn(),
        onTrustWorkspace: vi.fn(),
        onManageVault: vi.fn(),
        blueprints: [sampleCfBlueprint],
        onCheckBlueprintUpdates
      })
    }))

    const checkBpBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Check Updates for AuditLogSequence"]')!
    expect(checkBpBtn).not.toBeNull()
    act(() => { checkBpBtn.click() })
    expect(onCheckBlueprintUpdates).toHaveBeenCalledWith({ blueprintName: 'AuditLogSequence', solutionId: 'sol-1' })
  })

  it('keeps new required slot inputs mounted while typing and passes the complete override on apply', async () => {
    vi.useFakeTimers()
    try {
      const newSlotInstance: SsisBlueprintInstanceUpdateView = {
        ...outdatedWithLocalEdits,
        hasLocalEdits: false,
        missingRequiredSlots: {
          connections: [],
          parameters: [{ name: 'EnvironmentTag', originalRef: '$Project::EnvironmentTag', required: true }],
          variables: [],
          inputColumns: []
        }
      }
      const onCheckUpdates = vi.fn().mockResolvedValue({ instances: [newSlotInstance] })
      const onPreviewReapply = vi.fn().mockImplementation(async (input: { parameterBindingOverrides?: Record<string, string> }) => {
        const bound = Boolean(input.parameterBindingOverrides?.EnvironmentTag?.trim())
        return {
          ...samplePreview,
          hasLocalEdits: false,
          canApply: bound,
          missingRequiredSlots: bound ? emptySlots : newSlotInstance.missingRequiredSlots,
          semanticDiff: { ...samplePreview.semanticDiff, addedCount: 0, modifiedCount: 0, items: [] }
        }
      })
      const onReapply = vi.fn().mockResolvedValue({
        applied: true,
        instanceId: 'bp_inst_audit_1',
        blueprintName: 'AuditLogSequence',
        kind: 'controlFlow',
        previousVersion: '1.0.0',
        appliedVersion: '1.1.0',
        hasLocalEdits: false,
        warnings: [],
        slotBindings: outdatedWithLocalEdits.slotBindings,
        memberIds: samplePreview.updatedMemberIds,
        contentHash: 'b'.repeat(64),
        instanceSnapshotHash: 'd'.repeat(64),
        executableCount: 4,
        semanticDiff: samplePreview.semanticDiff
      })

      const host = mount(createElement(BlueprintUpdateModal, {
        onCheckUpdates,
        onPreviewReapply,
        onReapply,
        onClose: vi.fn()
      }))

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      const slotInput = host.querySelector<HTMLInputElement>('input[aria-label="Bind New Parameter Slot EnvironmentTag"]')!
      expect(slotInput).not.toBeNull()
      const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!

      // Type first character: after debounce, preview returns missingRequiredSlots empty & canApply: true.
      // The input MUST remain mounted so the user can finish typing the full reference!
      await act(async () => {
        setNativeValue.call(slotInput, '$')
        slotInput.dispatchEvent(new Event('input', { bubbles: true }))
        vi.advanceTimersByTime(260)
        await Promise.resolve()
        await Promise.resolve()
      })
      const sameInputAfterFirstKeystroke = host.querySelector<HTMLInputElement>('input[aria-label="Bind New Parameter Slot EnvironmentTag"]')
      expect(sameInputAfterFirstKeystroke).toBe(slotInput)
      expect(host.textContent).toContain('Bound')

      // Finish typing the full parameter reference
      await act(async () => {
        setNativeValue.call(slotInput, '$Project::ProdEnvTag')
        slotInput.dispatchEvent(new Event('input', { bubbles: true }))
        vi.advanceTimersByTime(260)
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(slotInput.value).toBe('$Project::ProdEnvTag')

      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Re-apply Selected Blueprint'))!
      expect(applyBtn.disabled).toBe(false)
      await act(async () => {
        applyBtn.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(onReapply).toHaveBeenCalledWith({
        packageId: 'pkg-etl-1',
        instanceId: 'bp_inst_audit_1',
        parameterBindingOverrides: { EnvironmentTag: '$Project::ProdEnvTag' }
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('focuses the dialog on mount so pressing Escape closes BlueprintUpdateModal immediately', async () => {
    const onCheckUpdates = vi.fn().mockResolvedValue({ instances: [upToDateInstance] })
    const onClose = vi.fn()

    const host = mount(createElement(BlueprintUpdateModal, {
      onCheckUpdates,
      onPreviewReapply: vi.fn(),
      onReapply: vi.fn(),
      onClose
    }))

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(document.activeElement).toBe(dialog)

    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
    // Flush initial checkUpdates promise cleanly before unmount to avoid act() warnings
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  })

  it('refuses blueprint re-apply when target package has unsaved edits and bumps packageReloadSeq on apply', async () => {
    const reapplyApi = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        applied: true,
        instanceId: 'bp_inst_audit_1',
        blueprintName: 'AuditLogSequence',
        kind: 'controlFlow',
        previousVersion: '1.0.0',
        appliedVersion: '1.1.0',
        hasLocalEdits: false,
        warnings: [],
        slotBindings: {},
        memberIds: ['{1}'],
        contentHash: 'b'.repeat(64),
        instanceSnapshotHash: 'd'.repeat(64),
        executableCount: 1,
        semanticDiff: samplePreview.semanticDiff
      }
    })
    const svc = new SsisStudioService({
      platform: 'win32',
      ssisStudio: {
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        getWorkspace: vi.fn().mockResolvedValue({ ok: false, error: 'unused' }),
        listRecent: vi.fn().mockResolvedValue({ ok: true, value: [] }),
        listVault: vi.fn().mockResolvedValue({ ok: true, value: { available: false, entries: [] } }),
        reapplyBlueprint: reapplyApi,
        listBlueprints: vi.fn().mockResolvedValue({ ok: true, value: { blueprints: [] } }),
        listSharedScripts: vi.fn().mockResolvedValue({ ok: true, value: { scripts: [] } })
      }
    } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
    cleanups.push(() => svc.dispose())

    // Dirty Control Flow canvas blocks re-apply without calling IPC
    svc.registerDirtyDocument({ id: 'pkg:pkg-etl-1', name: 'LoadSales.dtsx', revision: 1 }, async () => true)
    await expect(svc.reapplyBlueprint({ packageId: 'pkg-etl-1', instanceId: 'bp_inst_audit_1' }))
      .rejects.toThrow(/Save or discard unsaved changes/)
    expect(reapplyApi).not.toHaveBeenCalled()

    // Clearing Control Flow dirty flag, dirty Data Flow canvas still blocks re-apply
    svc.markDocumentClean('pkg:pkg-etl-1')
    svc.registerDirtyDocument({ id: 'df:pkg-etl-1:dft-1', name: 'LoadSales.dtsx — Data Flow', revision: 1 }, async () => true)
    await expect(svc.reapplyBlueprint({ packageId: 'pkg-etl-1', instanceId: 'bp_inst_audit_1' }))
      .rejects.toThrow(/Save or discard unsaved changes/)
    expect(reapplyApi).not.toHaveBeenCalled()

    // Clearing Data Flow dirty flag, dirty Variables editor still blocks re-apply
    svc.markDocumentClean('df:pkg-etl-1:dft-1')
    svc.registerDirtyDocument({ id: 'ssis-vars:pkg-etl-1', name: 'LoadSales.dtsx — Variables', revision: 1 }, async () => true)
    await expect(svc.reapplyBlueprint({ packageId: 'pkg-etl-1', instanceId: 'bp_inst_audit_1' }))
      .rejects.toThrow(/Save or discard unsaved changes/)
    expect(reapplyApi).not.toHaveBeenCalled()

    // Once clean, re-apply runs and increments packageReloadSeqByPackage['pkg-etl-1']
    svc.markDocumentClean('ssis-vars:pkg-etl-1')
    expect(svc.getSnapshot().packageReloadSeqByPackage['pkg-etl-1']).toBeUndefined()
    const applied = await svc.reapplyBlueprint({ packageId: 'pkg-etl-1', instanceId: 'bp_inst_audit_1' })
    expect(applied.applied).toBe(true)
    expect(reapplyApi).toHaveBeenCalledTimes(1)
    expect(svc.getSnapshot().packageReloadSeqByPackage['pkg-etl-1']).toBe(1)
  })

  it('debounces BlueprintUpdateModal previewReapply across rapid keystrokes, keeps prior diff visible while refreshing, and formats Data Flow project connections with :external', async () => {
    vi.useFakeTimers()
    try {
      const dfOutdated: SsisBlueprintInstanceUpdateView = {
        ...outdatedWithLocalEdits,
        instanceId: 'bp_inst_df_update',
        blueprintName: 'CleanseCustomerFlow',
        kind: 'dataFlow',
        missingRequiredSlots: {
          connections: [{ name: 'DestDb', originalId: '{2222}', originalRefId: 'Project.ConnectionManagers[DestDb]', creationName: 'OLEDB', required: true }],
          parameters: [{ name: 'EnvironmentTag', originalRef: '$Project::EnvironmentTag', required: true }],
          variables: [],
          inputColumns: []
        }
      }

      const resolvers: Array<(res: SsisBlueprintPreviewReapplyResult) => void> = []
      const onPreviewReapply = vi.fn().mockImplementation(
        () => new Promise<SsisBlueprintPreviewReapplyResult>(resolve => { resolvers.push(resolve) })
      )

      const host = mount(createElement(BlueprintUpdateModal, {
        connectionsByProject: { 'proj-1': sampleConnections },
        onCheckUpdates: vi.fn().mockResolvedValue({ instances: [dfOutdated] }),
        onPreviewReapply,
        onReapply: vi.fn(),
        onClose: vi.fn()
      }))

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(onPreviewReapply).toHaveBeenCalledTimes(1)
      await act(async () => {
        resolvers[0]!(samplePreview)
        await Promise.resolve()
      })
      expect(host.textContent).toContain('Sales_Log Start')

      // Rapidly type 5 characters into parameter override -> zero extra IPC calls before debounce, prior diff stays visible!
      const slotInput = host.querySelector<HTMLInputElement>('input[aria-label="Bind New Parameter Slot EnvironmentTag"]')!
      const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      for (const partial of ['$', '$P', '$Pr', '$Pro', '$Project::Tag']) {
        await act(async () => {
          setVal.call(slotInput, partial)
          slotInput.dispatchEvent(new Event('input', { bubbles: true }))
          vi.advanceTimersByTime(25)
        })
        expect(host.textContent).toContain('Sales_Log Start')
      }
      expect(onPreviewReapply).toHaveBeenCalledTimes(1)

      // Bind Data Flow project connection too, then advance past 250ms debounce -> single debounced IPC with :external!
      const connSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Bind New Connection Slot DestDb"]')!
      await act(async () => {
        connSelect.value = 'conn-1'
        connSelect.dispatchEvent(new Event('change', { bubbles: true }))
        vi.advanceTimersByTime(260)
        await Promise.resolve()
      })
      expect(onPreviewReapply).toHaveBeenCalledTimes(2)
      expect(onPreviewReapply).toHaveBeenLastCalledWith(expect.objectContaining({
        connectionBindingOverrides: {
          DestDb: {
            connectionManagerId: '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}:external',
            connectionManagerRefId: 'Project.ConnectionManagers[ProdAuditDb]'
          }
        },
        parameterBindingOverrides: { EnvironmentTag: '$Project::Tag' }
      }))
      // Prior diff STILL visible with Refreshing indicator while 2nd IPC is in flight!
      expect(host.textContent).toContain('Sales_Log Start')
      expect(host.textContent).toContain('Refreshing…')
    } finally {
      vi.useRealTimers()
    }
  })

  it('resets overrides before previewing when switching instances in BlueprintUpdateModal without leaking stale overrides or debouncing initial preview', async () => {
    vi.useFakeTimers()
    try {
      const instA: SsisBlueprintInstanceUpdateView = {
        ...outdatedWithLocalEdits,
        instanceId: 'bp_inst_switch_a',
        blueprintName: 'AuditLogSequence',
        packageName: 'LoadSalesA.dtsx',
        missingRequiredSlots: {
          connections: [],
          parameters: [{ name: 'EnvTag', originalRef: '$Project::EnvTag', required: true }],
          variables: [],
          inputColumns: []
        }
      }
      const instB: SsisBlueprintInstanceUpdateView = {
        ...outdatedWithLocalEdits,
        instanceId: 'bp_inst_switch_b',
        blueprintName: 'AuditLogSequence',
        packageName: 'LoadSalesB.dtsx',
        missingRequiredSlots: {
          connections: [],
          parameters: [{ name: 'EnvTag', originalRef: '$Project::EnvTag', required: true }],
          variables: [],
          inputColumns: []
        }
      }

      const onPreviewReapply = vi.fn().mockResolvedValue(samplePreview)
      const host = mount(createElement(BlueprintUpdateModal, {
        connectionsByProject: { 'proj-1': sampleConnections },
        onCheckUpdates: vi.fn().mockResolvedValue({ instances: [instA, instB] }),
        onPreviewReapply,
        onReapply: vi.fn(),
        onClose: vi.fn()
      }))

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(onPreviewReapply).toHaveBeenCalledTimes(1)
      expect(onPreviewReapply).toHaveBeenLastCalledWith({
        packageId: instA.packageId,
        instanceId: instA.instanceId
      })

      // Type a parameter override on Instance A and let its debounced preview run
      const slotInput = host.querySelector<HTMLInputElement>('input[aria-label="Bind New Parameter Slot EnvTag"]')!
      const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      await act(async () => {
        setVal.call(slotInput, '$Project::OnlyForA')
        slotInput.dispatchEvent(new Event('input', { bubbles: true }))
        vi.advanceTimersByTime(260)
        await Promise.resolve()
      })
      expect(onPreviewReapply).toHaveBeenCalledTimes(2)
      expect(onPreviewReapply).toHaveBeenLastCalledWith(expect.objectContaining({
        instanceId: instA.instanceId,
        parameterBindingOverrides: { EnvTag: '$Project::OnlyForA' }
      }))

      // Switch to Instance B: MUST NOT fire with A's stale override, and MUST fire immediately (0ms timer) with clean overrides
      const instBButton = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('LoadSalesB.dtsx'))!
      await act(async () => {
        instBButton.click()
        await Promise.resolve()
      })
      const callsForB = onPreviewReapply.mock.calls.filter(c => c[0]?.instanceId === instB.instanceId)
      expect(callsForB).toHaveLength(1)
      expect(callsForB[0]![0]).toEqual({
        packageId: instB.packageId,
        instanceId: instB.instanceId
      })
      expect(callsForB[0]![0].parameterBindingOverrides).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves user bindings across parent re-renders in BlueprintInstantiateModal, formats Data Flow :external IDs, focuses dialog for Escape, and shows inline validation in both BlueprintInstantiateModal & SaveBlueprintModal', async () => {
    const dfBpWithConn: SsisBlueprintSummaryView = {
      ...sampleDfBlueprint,
      slots: {
        ...sampleDfBlueprint.slots,
        connections: [{
          name: 'DestDb',
          originalId: '{22222222-2222-2222-2222-222222222222}',
          originalRefId: 'Project.ConnectionManagers[DestDb]',
          creationName: 'OLEDB',
          required: true
        }],
        inputColumns: []
      }
    }
    const secondConn: SsisConnectionManagerView = {
      ...sampleConnections[0]!,
      id: 'conn-2',
      dtsId: '{99999999-9999-9999-9999-999999999999}',
      name: 'AnalyticsDestDb',
      scope: 'project'
    }

    const onInstantiate = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }) })

    act(() => {
      root.render(createElement(BlueprintInstantiateModal, {
        blueprint: dfBpWithConn,
        connections: [sampleConnections[0]!, secondConn],
        onInstantiate,
        onClose
      }))
    })

    // Dialog focused on mount so Escape works immediately
    const form = host.querySelector('form')!
    expect(document.activeElement).toBe(form)

    // User changes connection to secondConn; parent re-renders with new array/object references -> selection MUST be preserved!
    const connSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Bind Connection DestDb"]')!
    act(() => {
      connSelect.value = 'conn-2'
      connSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    act(() => {
      root.render(createElement(BlueprintInstantiateModal, {
        blueprint: { ...dfBpWithConn },
        connections: [{ ...sampleConnections[0]! }, { ...secondConn }],
        onInstantiate,
        onClose
      }))
    })
    expect((host.querySelector<HTMLSelectElement>('select[aria-label="Bind Connection DestDb"]')!).value).toBe('conn-2')

    // Submitting Data Flow blueprint emits :external for project-scoped connectionManagerId
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(onInstantiate).toHaveBeenCalledWith(expect.objectContaining({
      connectionBindings: {
        DestDb: {
          connectionManagerId: '{99999999-9999-9999-9999-999999999999}:external',
          connectionManagerRefId: 'Project.ConnectionManagers[AnalyticsDestDb]'
        }
      }
    }))

    // BlueprintInstantiateModal: missing required slot keeps Submit enabled & renders inline validation error
    const onInstantiateMissing = vi.fn()
    const missingHost = mount(createElement(BlueprintInstantiateModal, {
      blueprint: dfBpWithConn,
      connections: [],
      onInstantiate: onInstantiateMissing,
      onClose: vi.fn()
    }))
    const instSubmitBtn = missingHost.querySelector<HTMLButtonElement>('.connection-footer.dialog-footer button[type="submit"]')!
    expect(instSubmitBtn.textContent).toContain('Insert Blueprint')
    expect(instSubmitBtn.disabled).toBe(false)
    await act(async () => {
      missingHost.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(onInstantiateMissing).not.toHaveBeenCalled()
    expect(missingHost.querySelector('[role="alert"]')?.textContent).toContain('Bind all required slots before inserting')

    // SaveBlueprintModal: invalid/empty name keeps Submit clickable & displays inline validation error
    const onSave = vi.fn()
    const saveHost = mount(createElement(SaveBlueprintModal, {
      kind: 'controlFlow',
      selectedLabels: ['Task 1'],
      defaultName: '',
      onSave,
      onClose: vi.fn()
    }))
    const saveSubmitBtn = saveHost.querySelector<HTMLButtonElement>('.connection-footer.dialog-footer button[type="submit"]')!
    expect(saveSubmitBtn.disabled).toBe(false)
    await act(async () => {
      saveHost.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(onSave).not.toHaveBeenCalled()
    expect(saveHost.querySelector('[role="alert"]')?.textContent).toContain('Enter a blueprint name.')
  })
})
