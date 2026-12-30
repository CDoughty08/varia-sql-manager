// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { packageLinks } from './fixtures/package-links'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { decodeControl, encodeControl } from '../src/shared/ipc/wire/msgpack'
import {
  ssisGraphLimits,
  ssisSavePackageGraphSchema,
  type SsisExecutableDto,
  type SsisLayoutSidecarDto,
  type SsisPackageGraphDto
} from '../src/shared/ssis-studio/graph'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { ColumnLineageStore } from '../src/renderer/src/ssis-studio/properties/column-lineage-store'
import { SsisPropertiesStore } from '../src/renderer/src/ssis-studio/properties/properties-store'
import PackageDesignerTab from '../src/renderer/src/ssis-studio/canvas/PackageDesignerTab'
import DataFlowView from '../src/renderer/src/ssis-studio/canvas/DataFlowView'
import { getSsisCanvasController } from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import { addDataFlowComponentFromToolbox, addDataFlowPath, buildDataFlowScene, replaceDataFlowComponent, type DataFlowModelState } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import { PackageDesignerSessionStore } from '../src/renderer/src/ssis-studio/canvas/PackageDesignerSessionStore'
import { ssisNotSavedMessage } from '../src/shared/ssis-studio/package-files'
import type { SsisDataFlowGraphDto } from '../src/shared/ssis-studio/dataflow'

vi.mock('../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine', () => {
  class FakeSsisCanvasEngine {
    constructor(opts: { onInitialized?: () => void }) {
      queueMicrotask(() => { opts.onInitialized?.() })
    }
    isReady() { return true }
    canDraw() { return true }
    colors() {}
    getCamera() { return { x: 0, y: 0, scale: 1 } }
    getViewportSize() { return { width: 960, height: 600 } }
    setCamera() {}
    zoomToFit() {}
    update() {}
    updateDataFlow() {}
    redraw() {}
    setRunActive() {}
    setColors() {}
    setSurface() {}
    dispose() {}
  }
  return { SsisCanvasEngine: FakeSsisCanvasEngine }
})

function buildDeepPackageGraph(depth: number): {
  readonly executables: SsisExecutableDto[]
  readonly layout: SsisLayoutSidecarDto
  readonly deepestRefId: string
  readonly longAttrKey: string
} {
  const longAttrKey = `CustomLongXmlAttr_${'K'.repeat(280)}`
  const longAttrVal = `LongXmlValue_${'V'.repeat(400)}`
  const nodes: Record<string, { x: number; y: number; width: number; height: number }> = {}
  const dataFlows: Record<string, { nodes: Record<string, { x: number; y: number; width: number; height: number }>; annotations: [] }> = {}

  let refPath = 'Package'
  const buildLevel = (level: number): SsisExecutableDto => {
    const name = `SequenceContainer_Level${String(level).padStart(2, '0')}_EnterprisePipeline`
    refPath = `${refPath}\\${name}`
    const currentRef = refPath
    nodes[currentRef] = { x: level * 20, y: level * 15, width: 220, height: 80 }
    if (level === depth) {
      const dfRef = `${currentRef}\\DataFlow_LoadWarehouse`
      nodes[dfRef] = { x: 40, y: 40, width: 180, height: 48 }
      dataFlows[dfRef] = { nodes: { [`${dfRef}\\OLE DB Source`]: { x: 10, y: 10, width: 140, height: 42 } }, annotations: [] }
      return {
        id: `{00000000-0000-4000-8000-${String(level).padStart(12, '0')}}`,
        refId: currentRef,
        dtsId: `{00000000-0000-4000-8000-${String(level).padStart(12, '0')}}`,
        objectName: name,
        creationName: 'STOCK:SEQUENCE',
        kind: 'Sequence',
        isContainer: true,
        disabled: false,
        delayValidation: false,
        hasDataFlow: false,
        dataFlowComponentCount: 0,
        propertyExpressions: [{ name: 'Description', expression: `"Level ${level}"` }],
        executables: [{
          id: `{00000000-0000-4000-9000-${String(level).padStart(12, '0')}}`,
          refId: dfRef,
          dtsId: `{00000000-0000-4000-9000-${String(level).padStart(12, '0')}}`,
          objectName: 'DataFlow_LoadWarehouse',
          creationName: 'Microsoft.Pipeline',
          kind: 'DataFlow',
          isContainer: false,
          disabled: false,
          delayValidation: false,
          hasDataFlow: true,
          dataFlowComponentCount: 1,
          propertyExpressions: [],
          executables: [],
          precedenceConstraints: [],
          eventHandlers: [],
          attributes: { [longAttrKey]: longAttrVal }
        }],
        precedenceConstraints: [],
        eventHandlers: [],
        attributes: { [longAttrKey]: longAttrVal }
      }
    }
    const child = buildLevel(level + 1)
    return {
      id: `{00000000-0000-4000-8000-${String(level).padStart(12, '0')}}`,
      refId: currentRef,
      dtsId: `{00000000-0000-4000-8000-${String(level).padStart(12, '0')}}`,
      objectName: name,
      creationName: 'STOCK:SEQUENCE',
      kind: 'Sequence',
      isContainer: true,
      disabled: false,
      delayValidation: false,
      hasDataFlow: false,
      dataFlowComponentCount: 0,
      propertyExpressions: [],
      executables: [child],
      precedenceConstraints: [],
      eventHandlers: [],
      attributes: { [longAttrKey]: longAttrVal }
    }
  }

  const rootExec = buildLevel(1)
  const deepestRefId = `${refPath}\\DataFlow_LoadWarehouse`
  return {
    executables: [rootExec],
    layout: {
      schemaVersion: 1,
      packageName: 'LargeSimulatedPackage',
      seededFromDesignTime: true,
      controlFlow: { nodes, annotations: [] },
      dataFlows,
      eventHandlers: {}
    },
    deepestRefId,
    longAttrKey
  }
}

describe('large SSIS package limits, wire round-trip, and PackageDesignerTab error actions', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('UI-018: makes room for hundreds of cards that grow at once without looking at the whole Data Flow for each', () => {
    const task = 'Package\\Load', count = 400, perRow = 20
    const empty: DataFlowModelState = { components: [], paths: [], layout: { nodes: {}, annotations: [] } }
    const { state: first, created: source } = addDataFlowComponentFromToolbox(empty, 'OleDbSource', { x: 40, y: 40 }, task), [output, errors] = source.outputDetails!
    const start = replaceDataFlowComponent(first, { ...source, outputDetails: [{ ...output!, outputColumns: Array.from({ length: 20 }, (_, index) => ({ name: `Col${index}`, lineageId: `${output!.refId}.Columns[Col${index}]`, dataType: 'i4' })) }, errors!] })
    const cast = addDataFlowComponentFromToolbox(empty, 'Multicast', { x: 0, y: 0 }, task).created, castText = JSON.stringify(cast)
    const casts = Array.from({ length: count }, (_, index) => JSON.parse(castText.replaceAll('\\\\Multicast', `\\\\Cast ${index}`).replace('"name":"Multicast"', `"name":"Cast ${index}"`)) as typeof cast)
    const paths = casts.slice(1).map((target, index) => {
      const from = casts[index]!, out = from.outputs[0]!, into = target.inputs[0]!
      return { id: `p${index}`, refId: '', name: `p${index}`, startId: out.refId, endId: into.refId, sourceComponentId: from.id, sourceOutputId: out.id, sourceOutputName: out.name, targetComponentId: target.id, targetInputId: into.id, targetInputName: into.name, isErrorOutput: false, carriedLineageIds: [] }
    })
    // Rows that have room for the cards only as they are.
    const nodes = Object.fromEntries(casts.map((item, index) => [item.refId, { x: 40 + (index % perRow) * 382, y: 240 + Math.floor(index / perRow) * 100, width: 246, height: 56 }]))
    const before: DataFlowModelState = { ...start, components: [...start.components, ...casts], paths, layout: { nodes: { ...start.layout.nodes, ...nodes }, annotations: [] } }
    const sceneOf = (state: DataFlowModelState) => buildDataFlowScene(state.components, state.paths, state.layout).components

    // Each pair of cards that is compared takes a few of these.
    const min = Math.min
    let compared = 0
    Math.min = (...values) => { compared++; return min(...values) }
    let after: DataFlowModelState
    try { after = addDataFlowPath(before, source.id, false, casts[0]!.id, task).state } finally { Math.min = min }
    expect(compared).toBeLessThan(40 * count * count)

    const cards = sceneOf(after)
    expect(cards.every(card => card.height > 56)).toBe(true)
    // What is drawn is free of the others.
    const overlapping = cards.filter((a, index) => cards.some((b, other) => other > index && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height))
    expect(overlapping).toEqual([])
    expect(cards.filter(card => nodes[card.refId] && (nodes[card.refId]!.x !== card.x || nodes[card.refId]!.y !== card.y)).length).toBeGreaterThan(count / 2)
  })

  it('encodes, decodes, and zod-validates deeply nested SSIS graphs with >500-byte refId keys and >280-byte XML attributes', () => {
    const built = buildDeepPackageGraph(24)
    expect(built.deepestRefId.length).toBeGreaterThan(1000)
    expect(built.longAttrKey.length).toBeGreaterThan(280)

    const payload = {
      packageId: '11111111-1111-4111-8111-111111111111',
      executables: built.executables,
      precedenceConstraints: [],
      eventHandlers: [],
      layout: built.layout
    }

    const parsed = ssisSavePackageGraphSchema.safeParse(payload)
    expect(parsed.success).toBe(true)

    const wireBytes = encodeControl({ result: payload })
    const decoded = decodeControl(wireBytes) as { result: typeof payload }
    expect(decoded.result.layout.controlFlow.nodes[built.deepestRefId]).toEqual({ x: 40, y: 40, width: 180, height: 48 })
    expect(decoded.result.layout.dataFlows[built.deepestRefId]).toBeDefined()

    // Exceeding maxNestingDepth is still rejected cleanly by zod.
    const tooDeep = buildDeepPackageGraph(ssisGraphLimits.maxNestingDepth + 2)
    expect(ssisSavePackageGraphSchema.safeParse({
      packageId: '11111111-1111-4111-8111-111111111111',
      executables: tooDeep.executables,
      precedenceConstraints: [],
      eventHandlers: []
    }).success).toBe(false)
  })

  it('shows Retry and Copy diagnostics actions on PackageDesignerTab load failure and recovers on Retry', async () => {
    const pkgId = '22222222-2222-4222-8222-222222222222'
    const okGraph: SsisPackageGraphDto = {
      packageId: pkgId,
      packageName: 'Taco',
      relativePath: 'Taco.dtsx',
      dtsId: '{22222222-2222-4222-8222-222222222222}',
      refId: 'Package',
      protectionLevel: 'DontSaveSensitive',
      packageProperties: {
        objectName: 'Taco',
        dtsId: '{22222222-2222-4222-8222-222222222222}',
        protectionLevel: 'DontSaveSensitive',
        delayValidation: false,
        disableEventHandlers: false,
        propertyExpressions: []
      },
      executables: [],
      precedenceConstraints: [],
      eventHandlers: [],
      layout: {
        schemaVersion: 1,
        packageName: 'Taco',
        seededFromDesignTime: false,
        controlFlow: { nodes: {}, annotations: [] },
        dataFlows: {},
        eventHandlers: {}
      }
    }

    const loadError = Object.assign(new Error('The SSIS Studio backend operation failed.'), { code: 'BACKEND_ERROR' })
    const loadPackageGraph = vi.fn<() => Promise<SsisPackageGraphDto>>()
      .mockRejectedValueOnce(loadError)
      .mockResolvedValueOnce(okGraph)
    const executeCommand = vi.fn().mockResolvedValue(true)

    const ssisSnapshot = {
      workspace: {
        kind: 'standalone',
        name: 'Taco.dtsx',
        displayLocation: 'Taco.dtsx',
        trusted: true,
        projects: [],
        hostState: { supported: false, state: { status: 'unsupported', reason: 'windows-only' } }
      },
      packageReloadSeqByPackage: {},
      extensions: null,
      extensionsTargetKey: null,
      extensionsLoading: false,
      extensionsError: '',
      winFormsSession: null,
      executionsByPackage: {},
      attachedViewersByPackage: {},
      liveViewersByPackage: {},
      diagnosticsByPackage: {},
      executionTargets: { selectedTargetId: 'auto', targets: [] },
      perfByPackage: {},
      heatMapEnabledByPackage: {},
      portabilityByPackage: {},
      sharedScripts: [],
      blueprints: [],
      connectionsByProject: {},
      busy: false
    }

    const properties = new SsisPropertiesStore()
    const emptyConnections: readonly never[] = []
    const ssisBase: Record<string, unknown> = {
      packageLinks: packageLinks(),
      getSnapshot: () => ssisSnapshot,
      subscribe: () => () => {},
      loadPackageGraph,
      lintPackage: vi.fn().mockResolvedValue(undefined),
      analyzePortability: vi.fn().mockResolvedValue(undefined),
      markDocumentClean: vi.fn(),
      markDocumentDirty: vi.fn(),
      detachActiveDataViewers: vi.fn(),
      scrubDataViewers: vi.fn(),
      registerActiveDocumentSaveHandler: vi.fn(() => () => {})
    }
    const ssisProxy = new Proxy(ssisBase, {
      get(target, prop) {
        if (prop in target) return target[prop as string]
        return vi.fn().mockResolvedValue(undefined)
      }
    })

    const themeSnap = { active: { type: 'dark', colors: new Proxy({}, { get: () => '#888888' }) } }
    const workbench = {
      platform: 'win32',
      commands: { execute: executeCommand },
      theme: {
        getSnapshot: () => themeSnap,
        subscribe: () => () => {}
      },
      connections: {
        getSnapshot: () => emptyConnections,
        subscribe: () => () => {}
      },
      gestures: {
        getSnapshot: () => ({}),
        subscribe: () => () => {},
        onGesture: () => () => {}
      },
      menuTargets: {
        register: () => () => {}
      },
      ssisPanes: {
        getSnapshot: () => ({}),
        subscribe: () => () => {},
        location: () => 'grid'
      },
      ssisDocuments: {
        properties,
        columnLineage: new ColumnLineageStore()
      },
      ssisStudio: ssisProxy
    } as unknown as Workbench

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(createElement(
        WorkbenchProvider,
        {
          workbench,
          children: createElement(PackageDesignerTab, { packageId: pkgId, packageName: 'Taco.dtsx' })
        }
      ))
      await Promise.resolve()
      await Promise.resolve()
    })

    const alert = container.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('The SSIS Studio backend operation failed.')
    expect(alert?.textContent).toContain('Error code: BACKEND_ERROR')
    // The Properties pane learns of it too, or it would wait for this designer for good.
    expect(properties.loadFailure(pkgId)).toBe('The SSIS Studio backend operation failed.')

    const buttons = [...container.querySelectorAll('button')]
    const copyBtn = buttons.find(b => b.textContent?.includes('Copy diagnostics'))
    const retryBtn = buttons.find(b => b.textContent?.includes('Retry'))
    expect(copyBtn).toBeDefined()
    expect(retryBtn).toBeDefined()

    await act(async () => {
      copyBtn!.click()
      await Promise.resolve()
    })
    expect(executeCommand).toHaveBeenCalledWith('help.copyDiagnostics', undefined, 'toolbar')

    await act(async () => {
      retryBtn!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(loadPackageGraph).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect([properties.loadFailure(pkgId), properties.hasLivePackage(pkgId)]).toEqual([undefined, true])

    await act(async () => { root.unmount() })
  })

  it('says a native editor save the user declined did not happen, and shows listed connections while another project loads', async () => {
    const pkgId = '55555555-5555-4555-8555-555555555555', taskId = '{66666666-6666-4666-8666-666666666666}'
    const { executables: [first], layout } = buildDeepPackageGraph(1)
    const graph = {
      packageId: pkgId, packageName: 'Taco', relativePath: 'Taco.dtsx', dtsId: `{${pkgId}}`, refId: 'Package', protectionLevel: 'DontSaveSensitive',
      packageProperties: { objectName: 'Taco', dtsId: `{${pkgId}}`, protectionLevel: 'DontSaveSensitive', delayValidation: false, disableEventHandlers: false, propertyExpressions: [] },
      executables: [{ ...first!, id: taskId, dtsId: taskId, refId: 'Package\\Run', objectName: 'Run', kind: 'ExecuteSql', isContainer: false, executables: [] }], precedenceConstraints: [], eventHandlers: [], layout
    } as SsisPackageGraphDto
    const snapshot = {
      workspace: { kind: 'standalone', name: 'Taco.dtsx', displayLocation: 'Taco.dtsx', trusted: true, projects: [], hostState: { supported: true, status: 'standby' } },
      packageReloadSeqByPackage: {}, extensions: null, extensionsTargetKey: null, extensionsLoading: false, extensionsError: '', winFormsSession: null, executionsByPackage: {},
      attachedViewersByPackage: {}, liveViewersByPackage: {}, diagnosticsByPackage: {}, executionTargets: { selectedTargetId: 'auto', targets: [] }, perfByPackage: {}, heatMapEnabledByPackage: {},
      portabilityByPackage: {}, sharedScripts: [], blueprints: [], connectionsByProject: { [pkgId]: [] }, connectionsLoading: true, testResults: {}, testingConnectionIds: [], busy: false
    }
    const openWinFormsEditor = vi.fn(async () => ({ supported: true, changed: false, cancelled: false, dialogResult: 'OK', outsideChange: { answer: 'cancel' } }))
    const studio: Record<string, unknown> = { packageLinks: packageLinks(), getSnapshot: () => snapshot, subscribe: () => () => {}, loadPackageGraph: async () => graph, openWinFormsEditor, registerActiveDocumentSaveHandler: () => () => {} }
    const theme = { active: { type: 'dark', colors: new Proxy({}, { get: () => '#888888' }) } }, connections: readonly never[] = [], panes = {}
    const notify = vi.fn(), subscribe = () => () => {}
    const workbench = {
      platform: 'win32', commands: { execute: vi.fn() }, notifications: { notify, dismissByKey: vi.fn() }, theme: { getSnapshot: () => theme, subscribe }, connections: { getSnapshot: () => connections, subscribe },
      gestures: { getSnapshot: () => panes, subscribe, onGesture: subscribe }, menuTargets: { register: subscribe }, ssisPanes: { getSnapshot: () => panes, subscribe, location: () => 'grid' },
      ssisDocuments: { properties: new SsisPropertiesStore(), columnLineage: new ColumnLineageStore() },
      ssisStudio: new Proxy(studio, { get: (target, key) => key in target ? target[key as string] : vi.fn().mockResolvedValue(undefined) })
    } as unknown as Workbench
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(PackageDesignerTab, { packageId: pkgId, packageName: 'Taco.dtsx' }) })) })
    expect(container.querySelector('.ssis-conn-tray-empty')?.textContent).not.toContain('Loading')

    await act(async () => { getSsisCanvasController()!.openWinFormsEditor!(taskId); await vi.waitFor(() => expect(openWinFormsEditor).toHaveBeenCalled()) })
    expect(notify.mock.calls).toEqual([[expect.objectContaining({ severity: 'info', message: ssisNotSavedMessage })]])
    await act(async () => { root.unmount() })
  })

  it.each([false, true])('shows Retry and Copy diagnostics actions on DataFlowView load failure, recovers on Retry and saves against the version it loaded (session store: %s)', async keptInStore => {
    const pkgId = '33333333-3333-4333-8333-333333333333'
    const taskId = '{44444444-4444-4444-8444-444444444444}'
    const dfExec: SsisExecutableDto = {
      id: taskId,
      refId: 'Package\\DFT Load',
      dtsId: taskId,
      objectName: 'DFT Load',
      creationName: 'Microsoft.Pipeline',
      kind: 'DataFlow',
      isContainer: false,
      disabled: false,
      delayValidation: false,
      hasDataFlow: true,
      dataFlowComponentCount: 0,
      propertyExpressions: [],
      executables: [],
      precedenceConstraints: [],
      eventHandlers: []
    }
    const pkgGraph: SsisPackageGraphDto = {
      packageId: pkgId,
      packageName: 'Taco',
      relativePath: 'Taco.dtsx',
      dtsId: '{33333333-3333-4333-8333-333333333333}',
      refId: 'Package',
      protectionLevel: 'DontSaveSensitive',
      packageProperties: {
        objectName: 'Taco',
        dtsId: '{33333333-3333-4333-8333-333333333333}',
        protectionLevel: 'DontSaveSensitive',
        delayValidation: false,
        disableEventHandlers: false,
        propertyExpressions: []
      },
      executables: [dfExec],
      precedenceConstraints: [],
      eventHandlers: [],
      layout: {
        schemaVersion: 1,
        packageName: 'Taco',
        seededFromDesignTime: false,
        controlFlow: { nodes: {}, annotations: [] },
        dataFlows: {},
        eventHandlers: {}
      }
    }
    const okDf: SsisDataFlowGraphDto = {
      packageId: pkgId,
      packageName: 'Taco',
      taskId,
      taskRefId: 'Package\\DFT Load',
      taskName: 'DFT Load',
      protectionLevel: 'DontSaveSensitive',
      components: [],
      paths: [],
      tracesByLineageId: {},
      diagnostics: [],
      hasCycles: false,
      cycleComponentIds: [],
      layout: pkgGraph.layout,
      taskLayout: { nodes: {}, annotations: [] },
      fileSha256: 'a'.repeat(64)
    }

    const loadDfError = Object.assign(new Error('The SSIS Studio backend operation failed.'), { code: 'BACKEND_ERROR' })
    const loadDataFlow = vi.fn<() => Promise<SsisDataFlowGraphDto>>()
      .mockRejectedValueOnce(loadDfError)
      .mockResolvedValueOnce(okDf)
    const saveDataFlow = vi.fn(async () => ({ saved: true, layoutSaved: true, componentCount: 0, dataFlow: { ...okDf, fileSha256: 'b'.repeat(64) } }))
    const executeCommand = vi.fn().mockResolvedValue(true)

    const ssisSnapshot = {
      workspace: {
        kind: 'standalone',
        name: 'Taco.dtsx',
        displayLocation: 'Taco.dtsx',
        trusted: true,
        projects: [],
        hostState: { supported: false, state: { status: 'unsupported', reason: 'windows-only' } }
      },
      packageReloadSeqByPackage: {},
      extensions: null,
      extensionsTargetKey: null,
      extensionsLoading: false,
      extensionsError: '',
      winFormsSession: null,
      executionsByPackage: {},
      attachedViewersByPackage: {},
      liveViewersByPackage: {},
      diagnosticsByPackage: {},
      executionTargets: { selectedTargetId: 'auto', targets: [] },
      perfByPackage: {},
      heatMapEnabledByPackage: {},
      portabilityByPackage: {},
      sharedScripts: [],
      blueprints: [],
      connectionsByProject: {},
      busy: false
    }
    const emptyConnections: readonly never[] = []
    const themeSnap = { active: { type: 'dark', colors: new Proxy({}, { get: () => '#888888' }) } }
    const ssisProxy = new Proxy<Record<string, unknown>>({
      packageLinks: packageLinks(),
      isLinking: () => false,
      afterLink: (_packageId: string, write: () => Promise<void>) => write(),
      getSnapshot: () => ssisSnapshot,
      subscribe: () => () => {},
      loadDataFlow,
      saveDataFlow,
      markDocumentClean: vi.fn(),
      markDocumentDirty: vi.fn(),
      registerActiveDocumentSaveHandler: vi.fn(() => () => {})
    }, {
      get(target, prop) {
        if (prop in target) return target[prop as string]
        return vi.fn().mockResolvedValue(undefined)
      }
    })
    const packages = keptInStore ? new PackageDesignerSessionStore(ssisProxy as never) : undefined
    const workbench = {
      platform: 'win32',
      commands: { execute: executeCommand },
      theme: { getSnapshot: () => themeSnap, subscribe: () => () => {} },
      connections: { getSnapshot: () => emptyConnections, subscribe: () => () => {} },
      gestures: { getSnapshot: () => ({}), subscribe: () => () => {}, onGesture: () => () => {} },
      menuTargets: { register: () => () => {} },
      ssisPanes: {
        getSnapshot: () => ({}),
        subscribe: () => () => {},
        location: () => 'grid'
      },
      ssisDocuments: {
        properties: new SsisPropertiesStore(),
        columnLineage: new ColumnLineageStore(),
        packages
      },
      ssisStudio: ssisProxy
    } as unknown as Workbench

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(DataFlowView, {
          packageGraph: pkgGraph,
          dataFlowTasks: [dfExec],
          activeTaskId: taskId,
          onSelectTask: vi.fn(),
          getAuthoritativeSidecar: () => pkgGraph.layout,
          onSidecarLayoutUpdated: vi.fn()
        })
      }))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    const alert = container.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('The SSIS Studio backend operation failed.')
    expect(alert?.textContent).toContain('Error code: BACKEND_ERROR')

    const buttons = [...container.querySelectorAll('button')]
    const copyBtn = buttons.find(b => b.textContent?.includes('Copy diagnostics'))
    const retryBtn = buttons.find(b => b.textContent?.includes('Retry'))
    expect(copyBtn).toBeDefined()
    expect(retryBtn).toBeDefined()

    await act(async () => {
      copyBtn!.click()
      await Promise.resolve()
    })
    expect(executeCommand).toHaveBeenCalledWith('help.copyDiagnostics', undefined, 'toolbar')

    await act(async () => {
      retryBtn!.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(loadDataFlow).toHaveBeenCalledTimes(2)
    expect(container.querySelector('.ssis-canvas-fallback.is-error')).toBeNull()

    // A save with nothing to compare would replace another program's changes unasked.
    await act(async () => { getSsisCanvasController()!.save!(); await vi.waitFor(() => expect(saveDataFlow).toHaveBeenCalled()) })
    expect(saveDataFlow).toHaveBeenCalledWith(expect.objectContaining({ taskId, baseSha256: 'a'.repeat(64) }))

    await act(async () => { root.unmount() })
  })
})
