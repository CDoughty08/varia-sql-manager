import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  ssisDataFlowToolbox,
  ssisLoadDataFlowSchema,
  ssisRefreshMetadataSchema,
  ssisSaveDataFlowSchema,
  type SsisColumnTraceDto,
  type SsisDataFlowComponentDto,
  type SsisDataFlowDiagnosticDto,
  type SsisDataFlowPathDto
} from '../src/shared/ssis-studio/dataflow'
import type { SsisCanvasLayoutDto } from '../src/shared/ssis-studio/graph'
import {
  DF_CARD_WIDTH,
  DF_MAX_VISIBLE_PILLS,
  DataFlowHistory,
  addDataFlowComponentFromToolbox,
  addDataFlowPath,
  autoLayoutDataFlowOnly,
  buildDataFlowScene,
  buildLineageHighlightSets,
  componentsInMarquee,
  deleteDataFlowSelection,
  hitTestDataFlowScene,
  placePathPill,
  moveComponentsLayoutOnly,
  renameDataFlowComponent,
  toComponentEdits,
  type DataFlowModelState
} from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import ColumnLineagePanel from '../src/renderer/src/ssis-studio/canvas/ColumnLineagePanel'
import { SsisHostMetadataClient } from '../src/main/ssis-host/metadata-client'
import { refreshSsisMetadata } from '../src/main/ssis-studio/dataflow'
import { targetKeys } from '../src/renderer/src/menus/targets'
import { commandCatalog } from '../src/shared/commands/catalog'
import { contextRecord } from '../src/shared/commands/context-keys'
import { evaluateWhen, parseWhen } from '../src/shared/commands/when'
import { stylesheetRules } from './fixtures/css-rules'

function makeSampleComponents(): readonly SsisDataFlowComponentDto[] {
  return [
    {
      id: '1',
      refId: 'Package\\DFT Load\\OLE DB Source',
      name: 'OLE DB Source',
      componentClassId: 'Microsoft.OLEDBSource',
      kind: 'OleDbSource',
      role: 'Source',
      displayLabel: 'OLE DB Source',
      sqlCommand: 'SELECT CustomerId, FullName FROM dbo.Customers',
      inputs: [],
      outputs: [
        { id: '101', refId: '101', name: 'OLE DB Source Output', isErrorOut: false, columnCount: 2 },
        { id: '102', refId: '102', name: 'OLE DB Source Error Output', isErrorOut: true, columnCount: 3 }
      ],
      columns: [
        { lineageId: '10', name: 'CustomerId', dataType: 'i4', formattedType: 'i4', componentId: '1', componentName: 'OLE DB Source', originComponentId: '1', originComponentName: 'OLE DB Source', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false },
        { lineageId: '11', name: 'FullName', dataType: 'wstr', length: 100, formattedType: 'wstr(100)', componentId: '1', componentName: 'OLE DB Source', originComponentId: '1', originComponentName: 'OLE DB Source', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false },
        { lineageId: '12', name: 'Email', dataType: 'wstr', length: 200, formattedType: 'wstr(200)', componentId: '1', componentName: 'OLE DB Source', originComponentId: '1', originComponentName: 'OLE DB Source', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false },
        { lineageId: '13', name: 'City', dataType: 'wstr', length: 80, formattedType: 'wstr(80)', componentId: '1', componentName: 'OLE DB Source', originComponentId: '1', originComponentName: 'OLE DB Source', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false },
        { lineageId: '14', name: 'State', dataType: 'wstr', length: 10, formattedType: 'wstr(10)', componentId: '1', componentName: 'OLE DB Source', originComponentId: '1', originComponentName: 'OLE DB Source', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false },
        { lineageId: '15', name: 'Zip', dataType: 'str', length: 16, formattedType: 'str(16)', componentId: '1', componentName: 'OLE DB Source', originComponentId: '1', originComponentName: 'OLE DB Source', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false },
        { lineageId: '16', name: 'Country', dataType: 'wstr', length: 40, formattedType: 'wstr(40)', componentId: '1', componentName: 'OLE DB Source', originComponentId: '1', originComponentName: 'OLE DB Source', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false }
      ]
    },
    {
      id: '2',
      refId: 'Package\\DFT Load\\Derived Column',
      name: 'Derived Column',
      componentClassId: 'Microsoft.DerivedColumn',
      kind: 'DerivedColumn',
      role: 'Transform',
      displayLabel: 'Derived Column',
      inputs: [{ id: '200', refId: '200', name: 'Derived Column Input', isErrorOut: false, columnCount: 2 }],
      outputs: [
        { id: '201', refId: '201', name: 'Derived Column Output', isErrorOut: false, synchronousInputId: '200', columnCount: 1 },
        { id: '202', refId: '202', name: 'Derived Column Error Output', isErrorOut: true, synchronousInputId: '200', columnCount: 2 }
      ],
      columns: [
        { lineageId: '11', name: 'CustomerFullName', originalName: 'FullName', dataType: 'wstr', length: 100, formattedType: 'wstr(100)', componentId: '2', componentName: 'Derived Column', originComponentId: '1', originComponentName: 'OLE DB Source', isErrorColumn: false, isRenamed: true, hasBrokenLineage: false },
        { lineageId: '30', name: 'DisplayName', dataType: 'wstr', length: 100, formattedType: 'wstr(100)', componentId: '2', componentName: 'Derived Column', originComponentId: '2', originComponentName: 'Derived Column', expression: 'UPPER([FullName])', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false }
      ]
    },
    {
      id: '3',
      refId: 'Package\\DFT Load\\OLE DB Destination',
      name: 'OLE DB Destination',
      componentClassId: 'Microsoft.OLEDBDestination',
      kind: 'OleDbDestination',
      role: 'Destination',
      displayLabel: 'OLE DB Destination',
      inputs: [{ id: '300', refId: '300', name: 'OLE DB Destination Input', isErrorOut: false, columnCount: 2 }],
      outputs: [],
      columns: [
        { lineageId: '10', name: 'CustomerId', dataType: 'i4', formattedType: 'i4', componentId: '3', componentName: 'OLE DB Destination', originComponentId: '1', originComponentName: 'OLE DB Source', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false },
        { lineageId: '30', name: 'DisplayName', dataType: 'wstr', length: 100, formattedType: 'wstr(100)', componentId: '3', componentName: 'OLE DB Destination', originComponentId: '2', originComponentName: 'Derived Column', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false }
      ]
    },
    {
      id: '4',
      refId: 'Package\\DFT Load\\Error Log File',
      name: 'Error Log File',
      componentClassId: 'Microsoft.FlatFileDestination',
      kind: 'FlatFileDestination',
      role: 'Destination',
      displayLabel: 'Flat File Destination',
      inputs: [{ id: '400', refId: '400', name: 'Flat File Destination Input', isErrorOut: false, columnCount: 2 }],
      outputs: [],
      columns: [
        { lineageId: '10', name: 'CustomerId', dataType: 'i4', formattedType: 'i4', componentId: '4', componentName: 'Error Log File', originComponentId: '1', originComponentName: 'OLE DB Source', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false },
        { lineageId: '901', name: 'ErrorCode', dataType: 'i4', formattedType: 'i4', componentId: '4', componentName: 'Error Log File', originComponentId: '2', originComponentName: 'Derived Column', isErrorColumn: true, isRenamed: false, hasBrokenLineage: false }
      ]
    }
  ]
}

function makeSamplePaths(): readonly SsisDataFlowPathDto[] {
  return [
    {
      id: 'p1',
      refId: 'Package\\DFT Load.Paths[p1]',
      name: 'Source to Derived',
      startId: '101',
      endId: '200',
      sourceComponentId: '1',
      sourceOutputId: '101',
      sourceOutputName: 'OLE DB Source Output',
      targetComponentId: '2',
      targetInputId: '200',
      targetInputName: 'Derived Column Input',
      isErrorOutput: false,
      carriedLineageIds: ['10', '11']
    },
    {
      id: 'p2',
      refId: 'Package\\DFT Load.Paths[p2]',
      name: 'Derived to Destination',
      startId: '201',
      endId: '300',
      sourceComponentId: '2',
      sourceOutputId: '201',
      sourceOutputName: 'Derived Column Output',
      targetComponentId: '3',
      targetInputId: '300',
      targetInputName: 'OLE DB Destination Input',
      isErrorOutput: false,
      carriedLineageIds: ['10', '11', '30']
    },
    {
      id: 'p3',
      refId: 'Package\\DFT Load.Paths[p3]',
      name: 'Derived Error to Log',
      startId: '202',
      endId: '400',
      sourceComponentId: '2',
      sourceOutputId: '202',
      sourceOutputName: 'Derived Column Error Output',
      targetComponentId: '4',
      targetInputId: '400',
      targetInputName: 'Flat File Destination Input',
      isErrorOutput: true,
      carriedLineageIds: ['10', '901']
    }
  ]
}

function makeSampleTrace(): SsisColumnTraceDto {
  return {
    lineageId: '11',
    columnName: 'FullName',
    formattedType: 'wstr(100)',
    originComponentId: '1',
    originComponentName: 'OLE DB Source',
    upstreamComponentIds: ['1'],
    downstreamComponentIds: ['2', '3'],
    highlightedComponentIds: ['1', '2', '3'],
    highlightedPathIds: ['p1', 'p2'],
    errorBranchPathIds: [],
    highlightedLineageIds: ['11', '30'],
    hops: [
      {
        componentId: '1',
        componentName: 'OLE DB Source',
        componentRole: 'Source',
        componentKind: 'OleDbSource',
        hopKind: 'origin',
        direction: 'selected',
        lineageId: '11',
        columnName: 'FullName',
        dataType: 'wstr(100)',
        isErrorBranch: false
      },
      {
        componentId: '2',
        componentName: 'Derived Column',
        componentRole: 'Transform',
        componentKind: 'DerivedColumn',
        hopKind: 'transform',
        direction: 'downstream',
        lineageId: '30',
        columnName: 'DisplayName',
        dataType: 'wstr(100)',
        expression: 'UPPER([FullName])',
        isErrorBranch: false
      },
      {
        componentId: '3',
        componentName: 'OLE DB Destination',
        componentRole: 'Destination',
        componentKind: 'OleDbDestination',
        hopKind: 'destination',
        direction: 'downstream',
        lineageId: '30',
        columnName: 'DisplayName',
        dataType: 'wstr(100)',
        isErrorBranch: false
      }
    ],
    diagnostics: []
  }
}

const emptyLayout: SsisCanvasLayoutDto = { nodes: {}, annotations: [] }

describe('SSIS Data Flow canvas, lineage engine & metadata refresh (PR 3B)', () => {
  it('puts a path label that does not fit between its components clear of them, and finds it there', () => {
    const source = { x: 0, y: 0, width: 246, height: 120 }, target = { x: 310, y: 0, width: 246, height: 90 }, mid = { x: 278, y: 28 }
    const covers = (pill: { x: number; y: number; width: number; height: number }) => [source, target].some(card => pill.x < card.x + card.width && pill.x + pill.width > card.x && pill.y < card.y + card.height && pill.y + pill.height > card.y)
    expect(placePathPill([source, target], mid, 60, 18)).toEqual({ x: 248, y: 19, width: 60, height: 18 })
    const lifted = placePathPill([source, target], mid, 90, 18)
    expect(covers(lifted)).toBe(false)
    expect(lifted.y + lifted.height).toBeLessThan(0)
    // A second path between the same components, and one whose way up is closed by another component.
    const second = placePathPill([source, target], { x: 278, y: 40 }, 90, 18, [lifted])
    expect(covers(second)).toBe(false)
    expect(second.y + second.height).toBeLessThan(lifted.y)
    expect(placePathPill([source, target, { x: 200, y: -200, width: 246, height: 196 }], mid, 90, 18).y).toBeGreaterThan(120)
    const scene = {
      components: [], paths: [{ id: 'p1', mid, badgeText: '', samples: [], bounds: { x: 0, y: 0, width: 0, height: 0 } }]
    } as unknown as Parameters<typeof hitTestDataFlowScene>[0]
    expect(hitTestDataFlowScene(scene, lifted.x + 5, lifted.y + 5, new Map([['p1', lifted]]))).toEqual({ kind: 'path', pathId: 'p1' })
    expect(hitTestDataFlowScene(scene, mid.x, mid.y, new Map([['p1', lifted]]))).toEqual({ kind: 'canvas' })
  })

  it('validates Data Flow IPC schemas strictly and rejects extra fields', () => {
    const pkgId = crypto.randomUUID()
    expect(ssisLoadDataFlowSchema.safeParse({ packageId: pkgId, taskId: 'Package\\DFT' }).success).toBe(true)
    expect(ssisLoadDataFlowSchema.safeParse({ packageId: 'not-a-uuid', taskId: 'Package\\DFT' }).success).toBe(false)
    expect(ssisLoadDataFlowSchema.safeParse({ packageId: pkgId, taskId: 'Package\\DFT', extra: true }).success).toBe(false)

    expect(ssisSaveDataFlowSchema.safeParse({
      packageId: pkgId,
      taskId: 'Package\\DFT',
      components: [],
      paths: [],
      taskLayout: emptyLayout,
      cleanGitMode: true
    }).success).toBe(true)
    expect(ssisSaveDataFlowSchema.safeParse({ packageId: '', taskId: 't', components: [], paths: [] }).success).toBe(false)

    const validRefresh = {
      packageId: pkgId,
      taskId: 'Package\\DFT',
      componentId: '1',
      connectionId: crypto.randomUUID(),
      sqlCommand: 'SELECT 1'
    }
    expect(ssisRefreshMetadataSchema.safeParse(validRefresh).success).toBe(true)
    expect(ssisRefreshMetadataSchema.safeParse({ ...validRefresh, connectionId: 'not-a-uuid' }).success).toBe(false)
    expect(ssisRefreshMetadataSchema.safeParse({ ...validRefresh, trusted: true }).success).toBe(false)
    expect(ssisDataFlowToolbox.length).toBeGreaterThanOrEqual(12)
  })

  it.each([
    ['AdoNetSource', 'Source', 'Microsoft.DataReaderSourceAdapter'],
    ['AdoNetDestination', 'Destination', 'Microsoft.ADONETDestination']
  ] as const)('saves %s toolbox drops with the SSIS managed adapter identity and legal names', (kind, role, type) => {
    const task = 'Package\\Flow'
    const model = { components: [], paths: [], layout: emptyLayout }
    const first = addDataFlowComponentFromToolbox(model, kind, { x: 0, y: 0 }, task)
    const second = addDataFlowComponentFromToolbox(first.state, kind, { x: 0, y: 200 }, task)
    const edits = toComponentEdits(second.state.components)
    expect(first.created.displayLabel).toBe('ADO.NET ' + role)
    expect(edits.map(c => c.name)).toEqual(['ADO NET ' + role, 'ADO NET ' + role + ' 1'])
    for (const edit of edits) {
      expect(edit.refId).toBe(task + '\\' + edit.name)
      expect(edit.componentClassId).toBe('Microsoft.ManagedComponentHost')
      expect(edit.properties).toContainEqual({ name: 'UserComponentTypeName', value: type, dataType: 'System.String' })
      expect(edit.inputDetails?.map(port => port.name)).toEqual(role === 'Source' ? [] : ['ADO NET Destination Input'])
      expect(edit.outputDetails?.map(port => port.name)).toEqual(role === 'Source'
        ? ['ADO NET Source Output', 'ADO NET Source Error Output']
        : ['ADO NET Destination Error Output'])
    }
  })

  it('builds topological Data Flow scene with column pills, overflow badge, dual ports, and accurate hit-testing', () => {
    const components = makeSampleComponents()
    const paths = makeSamplePaths()
    const scene = buildDataFlowScene(components, paths, emptyLayout)

    expect(scene.components).toHaveLength(4)
    expect(scene.paths).toHaveLength(3)

    const src = scene.componentById.get('1')!
    const derived = scene.componentById.get('2')!
    const dest = scene.componentById.get('3')!
    const errDest = scene.componentById.get('4')!

    // Topological left-to-right ordering: Source < Transform < Destination
    expect(src.x).toBeLessThan(derived.x)
    expect(derived.x).toBeLessThan(dest.x)
    expect(src.width).toBe(DF_CARD_WIDTH)

    // Source has 7 columns -> renders DF_MAX_VISIBLE_PILLS + 1 overflow pill
    expect(src.pills).toHaveLength(DF_MAX_VISIBLE_PILLS + 1)
    expect(src.pills.at(-1)?.isOverflowBadge).toBe(true)
    expect(src.pills.at(-1)?.label).toBe('+1 more')

    // Dual output ports on Source & Transform; input-only on Destinations
    expect(src.inputPort).toBeNull()
    expect(src.dataOutputPort).not.toBeNull()
    expect(src.errorOutputPort).not.toBeNull()
    expect(dest.inputPort).not.toBeNull()
    expect(dest.dataOutputPort).toBeNull()
    expect(errDest.inputPort).not.toBeNull()

    // Error Output path starts from Derived Column's errorOutputPort
    const errPath = scene.pathById.get('p3')!
    expect(errPath.path.isErrorOutput).toBe(true)
    expect(errPath.p0).toEqual(derived.errorOutputPort)

    // Hit-test priority: column pill (including +N more overflow pill) -> port -> card -> path -> canvas
    const firstPill = src.pills[0]!
    expect(hitTestDataFlowScene(scene, firstPill.rect.x + 4, firstPill.rect.y + 4)).toEqual({
      kind: 'columnPill',
      componentId: '1',
      lineageId: '10'
    })
    const overflowPill = src.pills.at(-1)!
    expect(overflowPill.isOverflowBadge).toBe(true)
    expect(hitTestDataFlowScene(scene, overflowPill.rect.x + 4, overflowPill.rect.y + 4)).toEqual({
      kind: 'columnPill',
      componentId: '1',
      lineageId: '__overflow__'
    })
    expect(hitTestDataFlowScene(scene, src.dataOutputPort!.x, src.dataOutputPort!.y)).toEqual({
      kind: 'port',
      componentId: '1',
      port: 'dataOut'
    })
    expect(hitTestDataFlowScene(scene, src.errorOutputPort!.x, src.errorOutputPort!.y)).toEqual({
      kind: 'port',
      componentId: '1',
      port: 'errorOut'
    })
    expect(hitTestDataFlowScene(scene, src.x + 12, src.y + 12)).toEqual({
      kind: 'component',
      componentId: '1'
    })
    expect(hitTestDataFlowScene(scene, errPath.mid.x, errPath.mid.y)).toEqual({
      kind: 'path',
      pathId: 'p3'
    })
    expect(hitTestDataFlowScene(scene, -500, -500)).toEqual({ kind: 'canvas' })

    // Marquee selection
    const marqueeHits = componentsInMarquee(scene, {
      x: src.x - 10,
      y: src.y - 10,
      width: derived.x + derived.width - src.x + 20,
      height: 400
    })
    expect(marqueeHits).toContain('1')
    expect(marqueeHits).toContain('2')
  })

  it('keeps Clean-Git layout moves out of logical dirty state and supports Undo/Redo + mutations', () => {
    const initial: DataFlowModelState = {
      components: makeSampleComponents(),
      paths: makeSamplePaths(),
      layout: emptyLayout
    }
    const history = new DataFlowHistory(initial)
    expect(history.isLogicalDirty).toBe(false)
    expect(history.isLayoutDirty).toBe(false)

    // Layout-only move MUST NOT dirty .dtsx!
    const movedLayout = moveComponentsLayoutOnly(initial.components, initial.paths, initial.layout, new Set(['1']), 40, 25)
    history.pushLayout({ ...initial, layout: movedLayout })
    expect(history.isLayoutDirty).toBe(true)
    expect(history.isLogicalDirty).toBe(false)

    // Auto-layout is also layout-only
    const autoLayout = autoLayoutDataFlowOnly(initial.components, initial.paths, movedLayout)
    history.pushLayout({ ...initial, layout: autoLayout })
    expect(history.isLogicalDirty).toBe(false)

    // Adding a component IS a logical change
    const added = addDataFlowComponentFromToolbox(history.current, 'Sort', { x: 400, y: 200 }, 'Package\\DFT Load')
    history.pushLogical(added.state)
    expect(history.isLogicalDirty).toBe(true)
    expect(history.current.components).toHaveLength(5)

    // Connecting a path + renaming + deleting
    const connected = addDataFlowPath(history.current, '1', false, added.created.id, 'Package\\DFT Load')
    expect(connected.created).toBeDefined()
    history.pushLogical(connected.state)

    const renamed = renameDataFlowComponent(history.current, added.created.id, 'Sort Customers')
    expect(renamed.components.find(c => c.id === added.created.id)?.name).toBe('Sort Customers')
    history.pushLogical(renamed)

    const deleted = deleteDataFlowSelection(history.current, new Set([added.created.id]), new Set())
    expect(deleted.components).toHaveLength(4)
    expect(deleted.paths.some(p => p.targetComponentId === added.created.id)).toBe(false)

    // Undo back to before logical edits -> isLogicalDirty returns false!
    history.undo()
    history.undo()
    history.undo()
    expect(history.isLogicalDirty).toBe(false)
    expect(history.canRedo).toBe(true)

    const sets = buildLineageHighlightSets(makeSampleTrace())
    expect(sets?.components.has('1')).toBe(true)
    expect(sets?.components.has('3')).toBe(true)
    expect(sets?.lineageIds.has('30')).toBe(true)
  })

  it('SsisHostMetadataClient enforces trust, uses inline <= 2 MiB and chunked stageSnapshot > 2 MiB', async () => {
    const stageSnapshot = vi.fn(async () => ({ stageId: 'stage-big-1', generation: 1, bytes: 2_200_000, sha256: 'abc' }))
    const request = vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      elapsedMs: 14,
      message: 'Refreshed 2 columns',
      columns: [{ name: 'CustomerId', dataType: 'i4' }]
    }))
    let nextBytes: Uint8Array = new TextEncoder().encode('<DTS:Executable />')
    const client = new SsisHostMetadataClient({
      host: { supported: true, stageSnapshot, request },
      readPackageBytes: async () => new Uint8Array(nextBytes)
    })

    // 1. Untrusted workspace MUST fail closed before touching supervisor
    const untrusted = await client.refreshMetadata({
      trusted: false,
      canonicalPackagePath: 'C:\\ws\\Pkg.dtsx',
      taskId: 'Package\\DFT Load'
    })
    expect(untrusted.ok).toBe(false)
    expect(untrusted.code).toBe('SSIS_UNTRUSTED_WORKSPACE')
    expect(stageSnapshot).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()

    // 2. Small package (<= 2 MiB) uses inline base64 without staging
    const smallRes = await client.refreshMetadata({
      trusted: true,
      canonicalPackagePath: 'C:\\ws\\Pkg.dtsx',
      taskId: 'Package\\DFT Load',
      componentId: '1'
    })
    expect(smallRes.ok).toBe(true)
    expect(stageSnapshot).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledWith('ssisHost.metadata.refresh', expect.objectContaining({
      trusted: true,
      taskId: 'Package\\DFT Load',
      componentId: '1',
      packageXmlBase64: expect.any(String)
    }), expect.any(Object))

    // 3. Large package (> 2 MiB) transfers in memory via chunked stageSnapshot (zero temp files)
    nextBytes = new TextEncoder().encode('<DTS:Executable>' + 'A'.repeat(2 * 1024 * 1024 + 128) + '</DTS:Executable>')
    const bigRes = await client.refreshMetadata({
      trusted: true,
      canonicalPackagePath: 'C:\\ws\\BigPkg.dtsx',
      taskId: 'Package\\DFT Load',
      componentId: '1'
    })
    expect(bigRes.ok).toBe(true)
    expect(stageSnapshot).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenLastCalledWith('ssisHost.metadata.refresh', expect.objectContaining({
      trusted: true,
      stageId: 'stage-big-1'
    }), expect.any(Object))
  })

  it('Main refreshSsisMetadata enforces Workspace Trust, Providers.cs BigQuery refusal, and Host->Backend fallback', async () => {
    const pkgId = crypto.randomUUID()
    const invokeBackend = vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      engine: 'sp_describe_first_result_set' as const,
      elapsedMs: 12,
      componentId: '1',
      componentName: 'OLE DB Source',
      updatedColumnCount: 2,
      savedToDisk: false,
      message: 'Refreshed via SQL Server',
      warnings: []
    }))
    const session = {
      resolvePackageTarget: vi.fn(() => ({
        packageId: pkgId,
        projectId: 'proj-1',
        solutionSessionId: 'sess-1',
        projectKey: 'proj-key',
        canonicalRoot: 'C:\\ws',
        canonicalPath: 'C:\\ws\\Pkg.dtsx'
      })),
      resolveConnectionProject: vi.fn(() => ({
        isStandalone: false,
        canonicalPath: 'C:\\ws\\Proj.dtproj',
        targetServerVersion: 'SQLServer2022' as const
      })),
      invokeBackend
    }
    const trust = { isTrusted: vi.fn(async () => false) }
    const deps = {
      session,
      trust,
      providerOfConnection: (id: string) => (id === 'bq-1' ? 'bigquery' as const : 'sqlserver' as const)
    } as never

    // 1. Untrusted workspace refused in Main BEFORE backend or host
    const untrusted = await refreshSsisMetadata(deps, {
      packageId: pkgId,
      taskId: 'Package\\DFT',
      componentId: '1'
    })
    expect(untrusted.ok).toBe(false)
    expect(untrusted.status).toBe('untrusted')
    expect(untrusted.code).toBe('SSIS_UNTRUSTED_WORKSPACE')
    expect(invokeBackend).not.toHaveBeenCalled()

    // 2. Trusted workspace, but BigQuery connectionId -> refused via Providers.cs parity!
    trust.isTrusted.mockResolvedValue(true)
    const bqRefused = await refreshSsisMetadata(deps, {
      packageId: pkgId,
      taskId: 'Package\\DFT',
      componentId: '1',
      connectionId: 'bq-1'
    })
    expect(bqRefused.ok).toBe(false)
    expect(bqRefused.code).toBe('UNSUPPORTED_PROVIDER')
    expect(invokeBackend).not.toHaveBeenCalled()

    // 3. Trusted workspace + SQL Server connectionId -> forwards to backend with trusted: true
    const ok = await refreshSsisMetadata(deps, {
      packageId: pkgId,
      taskId: 'Package\\DFT',
      componentId: '1',
      connectionId: 'sql-1',
      sqlCommand: 'SELECT 1'
    })
    expect(ok.ok).toBe(true)
    expect(ok.engine).toBe('sp_describe_first_result_set')
    expect(invokeBackend).toHaveBeenCalledWith('ssisStudio.refreshMetadata', expect.objectContaining({
      trusted: true,
      connectionId: 'sql-1'
    }), undefined)
  })

  it('renders ColumnLineagePanel hops, broken diagnostics, and component column pills', () => {
    const trace = makeSampleTrace()
    const diagnostics: readonly SsisDataFlowDiagnosticDto[] = [
      {
        code: 'BROKEN_LINEAGE_ID',
        severity: 'error',
        message: 'Input column GhostCol references unknown lineageId 99999.',
        componentId: '2',
        lineageId: '99999'
      }
    ]
    const onSelectLineage = vi.fn()
    const onFocusComponent = vi.fn()

    const html = renderToStaticMarkup(createElement(ColumnLineagePanel, {
      components: makeSampleComponents(),
      tracesByLineageId: { '11': trace },
      diagnostics,
      activeLineageId: '11',
      selectedComponentId: '1',
      onSelectLineage,
      onFocusComponent
    }))

    expect(html).toContain('FullName')
    expect(html).toContain('UPPER([FullName])')
    expect(html).toContain('OLE DB Source')
    expect(html).toContain('OLE DB Destination')
    expect(html).toContain('Diagnostics')
    expect(html).toContain('Column Lineage')
    expect(html).toContain('Untraced')
    const panelSrc = readFileSync('src/renderer/src/ssis-studio/canvas/ColumnLineagePanel.tsx', 'utf8').replace(/\/\/.*/g, '')
    expect(panelSrc).not.toMatch(/<svg[\s>]/i)
  })

  it('keeps types, flags and highlighted component counts together in both lineage lists', () => {
    const destination = makeSampleComponents()[3]!
    const trace = makeSampleTrace()
    const longType = 'numeric(38,18) with precision'
    const columns = [{ ...destination.columns[0]!, formattedType: longType }, destination.columns[1]!,
      { ...destination.columns[1]!, name: 'ErrorColumn', lineageId: '902' }]
    const tracesByLineageId = Object.fromEntries(columns.map(col => [col.lineageId, {
      ...trace, columnName: col.name, formattedType: col.formattedType, lineageId: col.lineageId,
      // The number of highlighted components can differ from the number of hops.
      highlightedComponentIds: col.isErrorColumn ? [destination.id] : trace.highlightedComponentIds
    }]))
    const html = renderToStaticMarkup(createElement(ColumnLineagePanel, {
      components: [{ ...destination, columns }], tracesByLineageId, diagnostics: [], activeLineageId: null,
      selectedComponentId: destination.id, onSelectLineage: vi.fn(), onFocusComponent: vi.fn()
    }))
    const lists = html.split('class="ssis-lineage-list"').slice(1)
    expect(lists).toHaveLength(2)
    for (const list of lists) {
      expect(list.match(/>1 component</g)).toHaveLength(2)
      expect(list).toContain('>3 components<')
      expect(list).not.toContain(' hops')
      expect(list.match(/class="ssis-lineage-item-meta"/g)).toHaveLength(3)
      expect(list).toContain(`title="${longType}"`)
    }
    expect(lists[0]!.match(/>Error<\/span>/g)).toHaveLength(2)
    const rules = stylesheetRules().filter(rule => !rule.at.length)
    const properties = (selector: string) => Object.fromEntries(rules.find(rule => rule.selector === selector)!.declarations.map(({ property, value }) => [property, value]))
    expect(properties('.ssis-lineage-item-main').flex).toMatch(/^1 /)
    expect(properties('.ssis-lineage-item')['flex-wrap']).toBe('wrap')
    expect(properties('.ssis-lineage-item-meta')).toMatchObject({ 'justify-content': 'flex-end', 'flex-wrap': 'wrap' })
    expect(properties('.ssis-lineage-col-type')).toMatchObject({ overflow: 'hidden', 'text-overflow': 'ellipsis' })
  })

  it('enforces PixiJS CSP unsafe-eval, canvas-only Minimap, and never auto-triggers Metadata Refresh on load', () => {
    const engineSrc = readFileSync('src/renderer/src/ssis-studio/canvas/SsisCanvasEngine.ts', 'utf8')
    expect(engineSrc).toContain('PixiCanvasHost')
    const pixiBaseSrc = readFileSync('src/renderer/src/core/pixi-canvas.ts', 'utf8')
    expect(pixiBaseSrc).toContain("import 'pixi.js/unsafe-eval'")

    const minimapSrc = readFileSync('src/renderer/src/ssis-studio/canvas/Minimap.tsx', 'utf8')
    expect(minimapSrc).toContain('<canvas')
    expect(minimapSrc).not.toContain('<svg')

    const dfViewSrc = readFileSync('src/renderer/src/ssis-studio/canvas/DataFlowView.tsx', 'utf8')
    // Ensure refreshMetadata is ONLY called inside handleRunMetadataRefresh (user click), never inside loadDataFlow effect
    const loadEffectIdx = dfViewSrc.indexOf('ssisStudio.loadDataFlow')
    const refreshCallIdx = dfViewSrc.indexOf('ssisStudio.refreshMetadata')
    expect(loadEffectIdx).toBeGreaterThan(-1)
    expect(refreshCallIdx).toBeGreaterThan(loadEffectIdx)
    const loadBlock = dfViewSrc.slice(loadEffectIdx - 120, loadEffectIdx + 600)
    expect(loadBlock).not.toContain('refreshMetadata')
  })

  it('routes multi-row forward transitions cleanly through the inter-row corridor and keeps back-edges underneath', () => {
    const components = makeSampleComponents().slice(0, 2)
    const path: SsisDataFlowPathDto = {
      id: 'wrap-path',
      refId: 'Package\\DFT Load.Paths[wrap]',
      name: 'Row 0 Right to Row 1 Left',
      startId: '101',
      endId: '200',
      sourceComponentId: '1',
      sourceOutputId: '101',
      sourceOutputName: 'Output',
      targetComponentId: '2',
      targetInputId: '200',
      targetInputName: 'Input',
      isErrorOutput: false,
      carriedLineageIds: ['10', '11']
    }
    const multiRowLayout: SsisCanvasLayoutDto = {
      nodes: {
        '1': { x: 640, y: 48, width: DF_CARD_WIDTH, height: 120 },
        '2': { x: 48, y: 280, width: DF_CARD_WIDTH, height: 120 }
      },
      annotations: []
    }
    const scene = buildDataFlowScene(components, [path], multiRowLayout)
    const src = scene.componentById.get('1')!
    const dst = scene.componentById.get('2')!
    const edge = scene.pathById.get('wrap-path')!
    expect(edge.routedViaSamples).toBe(true)
    expect(edge.mid.y).toBeGreaterThan(src.y + src.height)
    expect(edge.mid.y).toBeLessThan(dst.y)
    expect(edge.endAngle).toBe(0)

    // True horizontal back-edge overlapping vertically still routes underneath (not via inter-row corridor)
    const backLayout: SsisCanvasLayoutDto = {
      nodes: {
        '1': { x: 420, y: 60, width: DF_CARD_WIDTH, height: 120 },
        '2': { x: 60, y: 80, width: DF_CARD_WIDTH, height: 120 }
      },
      annotations: []
    }
    const backScene = buildDataFlowScene(components, [path], backLayout)
    const backEdge = backScene.pathById.get('wrap-path')!
    expect(backEdge.routedViaSamples).toBeUndefined()
    expect(backEdge.mid.y).toBeGreaterThan(Math.max(backScene.componentById.get('1')!.y + backScene.componentById.get('1')!.height, backScene.componentById.get('2')!.y + backScene.componentById.get('2')!.height) - 20)
  })

  it('pre-checks file size before reading in SsisHostMetadataClient and falls through on host INVALID_PASSWORD', async () => {
    const readPackageBytes = vi.fn(async () => new Uint8Array([1, 2, 3]))
    const stageSnapshot = vi.fn()
    const request = vi.fn()
    const oversizedClient = new SsisHostMetadataClient({
      host: { supported: true, stageSnapshot, request },
      statPackageSize: async () => 256 * 1024 * 1024 + 1,
      readPackageBytes
    })
    const tooLarge = await oversizedClient.refreshMetadata({
      trusted: true,
      canonicalPackagePath: 'C:\\ws\\Huge.dtsx',
      taskId: 'Package\\DFT'
    })
    expect(tooLarge.ok).toBe(false)
    expect(tooLarge.code).toBe('TOO_LARGE')
    expect(readPackageBytes).not.toHaveBeenCalled()

    // Main refreshSsisMetadata falls through to Backend when host returns INVALID_PASSWORD (unlocked project path),
    // while still failing closed immediately on SSIS_UNSUPPORTED_PROTECTION_LEVEL.
    const pkgId = crypto.randomUUID()
    const invokeBackend = vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      engine: 'sp_describe_first_result_set' as const,
      elapsedMs: 10,
      componentId: '1',
      componentName: 'OLE DB Source',
      updatedColumnCount: 1,
      savedToDisk: false,
      message: 'Backend decrypted and refreshed',
      warnings: []
    }))
    const hostMetadata = {
      supported: true,
      refreshMetadata: vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 'failed' as const, code: 'INVALID_PASSWORD', elapsedMs: 2, message: 'Password required', columns: [] })
        .mockResolvedValueOnce({ ok: false, status: 'failed' as const, code: 'SSIS_UNSUPPORTED_PROTECTION_LEVEL', elapsedMs: 2, message: 'UserKey refused', columns: [] })
    }
    const deps = {
      session: {
        resolvePackageTarget: () => ({
          packageId: pkgId,
          projectId: 'proj-1',
          solutionSessionId: 'sess-1',
          projectKey: 'proj-key',
          canonicalRoot: 'C:\\ws',
          canonicalPath: 'C:\\ws\\Pkg.dtsx'
        }),
        resolveConnectionProject: () => ({
          isStandalone: false,
          canonicalPath: 'C:\\ws\\Proj.dtproj',
          targetServerVersion: 'SQLServer2022' as const
        }),
        invokeBackend
      },
      trust: { isTrusted: async () => true },
      hostMetadata,
      providerOfConnection: () => 'sqlserver' as const
    } as never

    const fellThrough = await refreshSsisMetadata(deps, {
      packageId: pkgId,
      taskId: 'Package\\DFT',
      componentId: '1'
    })
    expect(fellThrough.ok).toBe(true)
    expect(hostMetadata.refreshMetadata).toHaveBeenCalledTimes(1)
    expect(invokeBackend).toHaveBeenCalledTimes(1)

    const userKeyBlocked = await refreshSsisMetadata(deps, {
      packageId: pkgId,
      taskId: 'Package\\DFT',
      componentId: '1'
    })
    expect(userKeyBlocked.ok).toBe(false)
    expect(userKeyBlocked.code).toBe('SSIS_UNSUPPORTED_PROTECTION_LEVEL')
    expect(hostMetadata.refreshMetadata).toHaveBeenCalledTimes(2)
    expect(invokeBackend).toHaveBeenCalledTimes(1)
  })

  it('hides Control-Flow-only context menu actions on Data Flow targets via ssisCanvasIsDataFlow', () => {
    const dfTaskKeys = targetKeys({
      kind: 'ssisCanvas',
      packageId: 'df:pkg-1',
      scopeKey: 'Package\\DFT Load',
      targetKind: 'task',
      nodeId: '1',
      isDataFlow: true
    })
    expect(dfTaskKeys.ssisCanvasIsDataFlow).toBe(true)

    const dfTaskCtx = contextRecord('win32', { ssisStudioEnabled: true, ssisSolutionOpen: true, ...dfTaskKeys })
    expect(evaluateWhen(parseWhen(commandCatalog['ssisCanvas.rename'].menus[0]!.when), dfTaskCtx)).toBe(true)
    expect(evaluateWhen(parseWhen(commandCatalog['ssisCanvas.delete'].menus[0]!.when), dfTaskCtx)).toBe(true)
    expect(evaluateWhen(parseWhen(commandCatalog['ssisCanvas.disable'].menus[0]!.when), dfTaskCtx)).toBe(false)
    expect(evaluateWhen(parseWhen(commandCatalog['ssisCanvas.openEventHandlers'].menus[0]!.when), dfTaskCtx)).toBe(false)

    const dfPathCtx = contextRecord('win32', {
      ssisStudioEnabled: true,
      ssisSolutionOpen: true,
      ...targetKeys({
        kind: 'ssisCanvas',
        packageId: 'df:pkg-1',
        scopeKey: 'Package\\DFT Load',
        targetKind: 'constraint',
        constraintId: 'p1',
        isDataFlow: true
      })
    })
    expect(evaluateWhen(parseWhen(commandCatalog['ssisCanvas.delete'].menus[0]!.when), dfPathCtx)).toBe(true)
    expect(evaluateWhen(parseWhen(commandCatalog['ssisCanvas.constraintSuccess'].menus[0]!.when), dfPathCtx)).toBe(false)
    expect(evaluateWhen(parseWhen(commandCatalog['ssisCanvas.constraintLogicalOr'].menus[0]!.when), dfPathCtx)).toBe(false)

    // Control Flow targets (isDataFlow omitted/false) still show Disable / Event Handlers / Constraint items!
    const cfTaskCtx = contextRecord('win32', {
      ssisStudioEnabled: true,
      ssisSolutionOpen: true,
      ...targetKeys({
        kind: 'ssisCanvas',
        packageId: 'pkg-1',
        scopeKey: 'ControlFlow',
        targetKind: 'task',
        nodeId: 't1'
      })
    })
    expect(evaluateWhen(parseWhen(commandCatalog['ssisCanvas.disable'].menus[0]!.when), cfTaskCtx)).toBe(true)
    expect(evaluateWhen(parseWhen(commandCatalog['ssisCanvas.openEventHandlers'].menus[0]!.when), cfTaskCtx)).toBe(true)
  })

  it('de-overlaps compact vertical SSDT Data Flow layouts and routes downward edges cleanly without bottom U-loops', () => {
    const components = makeSampleComponents()
    const paths = makeSamplePaths()
    // Compact SSDT top-to-bottom layout (150x42 cards spaced 75px apart vertically) with mixed casing keys
    const ssdtVerticalLayout: SsisCanvasLayoutDto = {
      nodes: {
        'package\\dft load\\ole db source': { x: 180, y: 30, width: 150, height: 42 },
        'package\\dft load\\derived column': { x: 180, y: 105, width: 150, height: 42 },
        'package\\dft load\\ole db destination': { x: 180, y: 180, width: 150, height: 42 }
      },
      annotations: []
    }

    const scene = buildDataFlowScene(components, paths, ssdtVerticalLayout)
    const src = scene.componentById.get('1')!
    const trf = scene.componentById.get('2')!
    const dst = scene.componentById.get('3')!

    // Cards must have zero vertical overlap after expanding to Varia's column-pill card height
    expect(trf.y).toBeGreaterThanOrEqual(src.y + src.height + 20)
    expect(dst.y).toBeGreaterThanOrEqual(trf.y + trf.height + 20)
    // Moved cards shift their column pill rects in lockstep
    for (const pill of trf.pills) {
      expect(pill.rect.y).toBeGreaterThan(trf.y)
      expect(pill.rect.y + pill.rect.height).toBeLessThanOrEqual(trf.y + trf.height)
    }

    // Forward data paths route vertically downward directly from src bottom to dst top (no bottom U-loop!)
    const p1 = scene.pathById.get('p1')!
    const p2 = scene.pathById.get('p2')!
    expect(p1.p0.y).toBe(src.y + src.height)
    expect(p1.p3.y).toBe(trf.y)
    expect(p1.mid.y).toBeGreaterThan(src.y + src.height)
    expect(p1.mid.y).toBeLessThan(trf.y)
    expect(Math.abs(p1.endAngle - Math.PI / 2)).toBeLessThan(0.25)

    expect(p2.p0.y).toBe(trf.y + trf.height)
    expect(p2.p3.y).toBe(dst.y)
    expect(p2.mid.y).toBeGreaterThan(trf.y + trf.height)
    expect(p2.mid.y).toBeLessThan(dst.y)
  })

  it('opens cramped SSDT side-branch error destinations cleanly without backward S-loop folding and keeps vertical downward paths centered', () => {
    const baseComps = makeSampleComponents()
    const rejectDest: SsisDataFlowComponentDto = {
      id: '4',
      refId: 'Package\\DFT Load\\Reject Rows Flat File',
      name: 'Reject Rows Flat File',
      componentClassId: 'Microsoft.FlatFileDestination',
      kind: 'FlatFileDestination',
      displayLabel: 'Flat File Destination',
      role: 'Destination',
      description: 'Error rows',
      connections: [],
      inputs: [{ id: '40', refId: 'Package\\DFT Load\\Reject Rows Flat File.Inputs[In]', name: 'Flat File Destination Input', isErrorOut: false, columnCount: 1 }],
      outputs: [],
      columns: []
    }
    const components = [...baseComps, rejectDest]
    const paths: SsisDataFlowPathDto[] = [
      ...makeSamplePaths(),
      {
        id: 'pErr',
        refId: 'Package\\DFT Load.Paths[Error Output]',
        name: 'Lookup Error Output',
        startId: 'Package\\DFT Load\\Derived Column.Outputs[Lookup Error Output]',
        endId: 'Package\\DFT Load\\Reject Rows Flat File.Inputs[In]',
        sourceComponentId: '2',
        sourceOutputId: '22',
        sourceOutputName: 'Lookup Error Output',
        targetComponentId: '4',
        targetInputId: '40',
        targetInputName: 'Flat File Destination Input',
        isErrorOutput: true,
        carriedLineageIds: ['101']
      }
    ]
    // Compact SSDT layout where Lookup sits at x=180 (width expands to 246 -> right edge 426) and Reject sits at x=440 (only 14px gap!)
    const crampedLayout: SsisCanvasLayoutDto = {
      nodes: {
        'Package\\DFT Load\\OLE DB Source': { x: 180, y: 30, width: 150, height: 42 },
        'Package\\DFT Load\\Derived Column': { x: 180, y: 120, width: 150, height: 42 },
        'Package\\DFT Load\\OLE DB Destination': { x: 180, y: 210, width: 150, height: 42 },
        'Package\\DFT Load\\Reject Rows Flat File': { x: 440, y: 120, width: 150, height: 42 }
      },
      annotations: []
    }

    const scene = buildDataFlowScene(components, paths, crampedLayout)
    const lookup = scene.componentById.get('2')!
    const reject = scene.componentById.get('4')!
    const pDown = scene.pathById.get('p2')!
    const pErr = scene.pathById.get('pErr')!

    // Side-branch error destination must have generous horizontal clearance (>= 56px)
    expect(reject.x - (lookup.x + lookup.width)).toBeGreaterThanOrEqual(56)
    // Side error Bézier control points must NEVER fold backward (cp1.x <= cp2.x)
    expect(pErr.p0.x).toBe(lookup.x + lookup.width)
    expect(pErr.cp1.x).toBeLessThanOrEqual(pErr.cp2.x)
    expect(pErr.cp2.x).toBeLessThanOrEqual(pErr.p3.x)
    // Downward vertical path from Lookup exits dead-center since its error output is a side branch
    expect(pDown.p0.x).toBe(Math.round(lookup.x + lookup.width * 0.5))
  })

  it('Main refreshSsisMetadata gates allowUserKey on localWindows router provider and omits it on remoteWindows', async () => {
    const pkgId = crypto.randomUUID()
    const refreshMetadata = vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      columns: [{ name: 'Id', dataType: 'i4' }],
      elapsedMs: 5,
      message: 'ok'
    }))
    const invokeBackend = vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      engine: 'ssishost' as const,
      elapsedMs: 5,
      componentId: '1',
      componentName: 'Src',
      updatedColumnCount: 1,
      savedToDisk: false,
      message: 'ok',
      warnings: []
    }))
    const baseDeps = {
      session: {
        resolvePackageTarget: () => ({
          packageId: pkgId,
          canonicalRoot: '/ws',
          canonicalPath: '/ws/Pkg.dtsx',
          projectId: 'proj-1'
        }),
        resolveConnectionProject: () => ({ canonicalPath: '/ws/Proj.dtproj', isStandalone: false }),
        getUnlockedProjectPassword: () => undefined,
        invokeBackend
      } as never,
      trust: { isTrusted: vi.fn(async () => true) },
      hostMetadata: { supported: true, supportsMetadataRefresh: true, refreshMetadata }
    }

    // Remote Windows provider selected -> must NOT pass allowUserKey
    await refreshSsisMetadata({
      ...baseDeps,
      router: { resolveExecutableProvider: () => ({ kind: 'remoteWindows' }) as never }
    }, { packageId: pkgId, taskId: 'Package\\DFT', componentId: '1' })
    expect(refreshMetadata).toHaveBeenLastCalledWith(expect.not.objectContaining({ allowUserKey: true }))

    // Local Windows provider selected -> passes allowUserKey: true
    await refreshSsisMetadata({
      ...baseDeps,
      router: { resolveExecutableProvider: () => ({ kind: 'localWindows' }) as never }
    }, { packageId: pkgId, taskId: 'Package\\DFT', componentId: '1' })
    expect(refreshMetadata).toHaveBeenLastCalledWith(expect.objectContaining({ allowUserKey: true }))
  })

  it('supports case-only Data Flow component renames, rejects sibling duplicates/invalid chars, and mounts zero-shift floating HUD & inline rename inside the canvas shell', () => {
    const baseState: DataFlowModelState = {
      components: makeSampleComponents(),
      paths: makeSamplePaths(),
      layout: { nodes: {}, annotations: [] }
    }
    // Case-only rename commits cleanly
    const caseRenamed = renameDataFlowComponent(baseState, '1', 'ole db source')
    expect(caseRenamed).not.toBe(baseState)
    expect(caseRenamed.components.find(c => c.id === '1')?.name).toBe('ole db source')

    // Duplicate sibling name (case-insensitive) and invalid SSIS path chars are rejected
    expect(renameDataFlowComponent(baseState, '1', 'derived column')).toBe(baseState)
    expect(renameDataFlowComponent(baseState, '1', 'Bad/Source')).toBe(baseState)

    // Structural zero-shift verification: DataFlowView mounts no flow-level .ssis-selection-bar and renders CanvasInlineRename + floating HUD inside .ssis-canvas-shell.
    const dfSource = readFileSync('src/renderer/src/ssis-studio/canvas/DataFlowView.tsx', 'utf8')
    expect(dfSource).not.toContain('ssis-selection-bar')
    expect(dfSource).toContain('ssis-canvas-hud-top')
    expect(dfSource).toContain('<CanvasInlineRename')
    expect(dfSource).toContain('fitTopInset: CANVAS_TOP_INSET')
  })
})
