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
  moveComponentsLayoutOnly,
  renameDataFlowComponent,
  type DataFlowModelState
} from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import ColumnLineagePanel from '../src/renderer/src/ssis-studio/canvas/ColumnLineagePanel'
import { SsisHostMetadataClient } from '../src/main/ssis-host/metadata-client'
import { refreshSsisMetadata } from '../src/main/ssis-studio/dataflow'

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

    // Hit-test priority: column pill -> port -> card -> path -> canvas
    const firstPill = src.pills[0]!
    expect(hitTestDataFlowScene(scene, firstPill.rect.x + 4, firstPill.rect.y + 4)).toEqual({
      kind: 'columnPill',
      componentId: '1',
      lineageId: '10'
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
    const panelSrc = readFileSync('src/renderer/src/ssis-studio/canvas/ColumnLineagePanel.tsx', 'utf8').replace(/\/\/.*/g, '')
    expect(panelSrc).not.toMatch(/<svg[\s>]/i)
  })

  it('enforces PixiJS CSP unsafe-eval, canvas-only Minimap, and never auto-triggers Metadata Refresh on load', () => {
    const engineSrc = readFileSync('src/renderer/src/ssis-studio/canvas/SsisCanvasEngine.ts', 'utf8')
    expect(engineSrc).toContain("import 'pixi.js/unsafe-eval'")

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
})
