// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  ssisApplySchemaPropagationSchema,
  ssisPlanSchemaPropagationSchema,
  ssisSchemaColumnSnapshotSchema,
  type SsisDataFlowComponentDto,
  type SsisDataFlowGraphDto,
  type SsisDataFlowPathDto,
  type SsisSchemaPropagationPlanDto
} from '../src/shared/ssis-studio/dataflow'
import type { SsisCanvasLayoutDto } from '../src/shared/ssis-studio/graph'
import {
  applySsisSchemaPropagation,
  planSsisSchemaPropagation
} from '../src/main/ssis-studio/dataflow'
import {
  DataFlowHistory,
  addDataFlowComponentFromToolbox,
  applyPropagationSnapshotToModel,
  rekeyDataFlowComponentIds,
  renameDataFlowComponent,
  type DataFlowModelState
} from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import ColumnLineagePanel from '../src/renderer/src/ssis-studio/canvas/ColumnLineagePanel'
import SchemaPropagationDrawer, {
  buildDefaultSelectedChangeIds,
  groupChangesByHop
} from '../src/renderer/src/ssis-studio/SchemaPropagationDrawer'

function makeSamplePlan(): SsisSchemaPropagationPlanDto {
  return {
    refreshedComponentId: 'Package\\DFT\\OLE DB Source',
    refreshedComponentName: 'OLE DB Source',
    changes: [
      {
        changeId: 'syncInputColumn:sort:in:c1',
        hopOrder: 1,
        componentId: 'Package\\DFT\\Sort',
        componentName: 'Sort Customers',
        componentKind: 'Sort',
        componentRole: 'Transform',
        changeKind: 'syncInputColumn',
        severity: 'safe',
        defaultSelected: true,
        canApply: true,
        lineageId: '101',
        columnName: 'FullName',
        targetCollection: 'inputColumn',
        targetEndpointId: 'in-1',
        targetEndpointName: 'Sort Input',
        targetColumnId: 'c1',
        beforeName: 'FullName',
        afterName: 'FullName',
        beforeType: 'wstr(50)',
        afterType: 'wstr(200)',
        summary: "Sync input column 'FullName' cached metadata (wstr(50) -> wstr(200))"
      },
      {
        changeId: 'scriptRebuildWarning:script:script:s1',
        hopOrder: 2,
        componentId: 'Package\\DFT\\Script',
        componentName: 'Normalize Name Script',
        componentKind: 'ScriptComponent',
        componentRole: 'Transform',
        changeKind: 'scriptRebuildWarning',
        severity: 'warning',
        defaultSelected: false,
        canApply: false,
        lineageId: '',
        columnName: 'Normalize Name Script',
        targetCollection: 'none',
        summary: "Rebuild Script Component 'Normalize Name Script' to refresh BufferWrapper.g.cs",
        detail: 'Input column schema changed. Rebuild the Script Component to refresh BufferWrapper.g.cs.'
      },
      {
        changeId: 'typeNarrowing:dest:ext:e1',
        hopOrder: 3,
        componentId: 'Package\\DFT\\Dest',
        componentName: 'OLE DB Destination',
        componentKind: 'OleDbDestination',
        componentRole: 'Destination',
        changeKind: 'typeNarrowing',
        severity: 'warning',
        defaultSelected: false,
        canApply: true,
        lineageId: '101',
        columnName: 'FullName',
        targetCollection: 'externalMetadataColumn',
        targetEndpointId: 'dest-in',
        targetEndpointName: 'OLE DB Destination Input',
        targetColumnId: 'e1',
        beforeType: 'wstr(100)',
        afterType: 'wstr(200)',
        summary: "Destination column 'FullName' (wstr(100)) is narrower than incoming 'FullName' (wstr(200))"
      },
      {
        changeId: 'breakingRemovedColumn:dest:in:c2',
        hopOrder: 3,
        componentId: 'Package\\DFT\\Dest',
        componentName: 'OLE DB Destination',
        componentKind: 'OleDbDestination',
        componentRole: 'Destination',
        changeKind: 'breakingRemovedColumn',
        severity: 'breaking',
        defaultSelected: false,
        canApply: false,
        lineageId: '199',
        columnName: 'LegacyCode',
        targetCollection: 'none',
        targetEndpointId: 'dest-in',
        targetEndpointName: 'OLE DB Destination Input',
        targetColumnId: 'c2',
        beforeType: 'str(10)',
        afterType: 'removed',
        summary: "Input column 'LegacyCode' references removed lineageId '199'",
        detail: 'Breaking removal: this input column will not be silently deleted.'
      }
    ],
    safeCount: 1,
    warningCount: 2,
    breakingCount: 1,
    totalCount: 4,
    hasCycles: false,
    cycleComponentIds: [],
    warnings: []
  }
}

describe('SSIS Studio Downstream Schema Propagation (PR 7A)', () => {
  it('enforces strict zod schemas and bounds for plan & apply requests', () => {
    const pkgId = '11111111-1111-4111-8111-111111111111'
    expect(ssisSchemaColumnSnapshotSchema.safeParse({
      lineageId: '101',
      name: 'FullName',
      dataType: 'wstr',
      length: 50
    }).success).toBe(true)
    expect(ssisSchemaColumnSnapshotSchema.safeParse({
      lineageId: '',
      name: 'FullName'
    }).success).toBe(false)

    expect(ssisPlanSchemaPropagationSchema.safeParse({
      packageId: pkgId,
      taskId: 'Package\\DFT',
      refreshedComponentId: 'Package\\DFT\\Source'
    }).success).toBe(true)
    expect(ssisPlanSchemaPropagationSchema.safeParse({
      packageId: 'not-a-uuid',
      taskId: 'Package\\DFT'
    }).success).toBe(false)
    expect(ssisPlanSchemaPropagationSchema.safeParse({
      packageId: pkgId,
      taskId: 'Package\\DFT',
      unknownField: true
    }).success).toBe(false)

    expect(ssisApplySchemaPropagationSchema.safeParse({
      packageId: pkgId,
      taskId: 'Package\\DFT',
      selectedChangeIds: ['chg-1']
    }).success).toBe(true)
    expect(ssisApplySchemaPropagationSchema.safeParse({
      packageId: pkgId,
      taskId: 'Package\\DFT',
      selectedChangeIds: ['']
    }).success).toBe(false)

    // Partial in-memory edits (components without paths or paths without components) must be rejected
    expect(ssisPlanSchemaPropagationSchema.safeParse({
      packageId: pkgId,
      taskId: 'Package\\DFT',
      components: []
    }).success).toBe(false)
    expect(ssisPlanSchemaPropagationSchema.safeParse({
      packageId: pkgId,
      taskId: 'Package\\DFT',
      paths: []
    }).success).toBe(false)
    expect(ssisApplySchemaPropagationSchema.safeParse({
      packageId: pkgId,
      taskId: 'Package\\DFT',
      selectedChangeIds: ['chg-1'],
      components: []
    }).success).toBe(false)
    expect(ssisApplySchemaPropagationSchema.safeParse({
      packageId: pkgId,
      taskId: 'Package\\DFT',
      selectedChangeIds: ['chg-1'],
      paths: []
    }).success).toBe(false)
    expect(ssisPlanSchemaPropagationSchema.safeParse({
      packageId: pkgId,
      taskId: 'Package\\DFT',
      components: [],
      paths: []
    }).success).toBe(true)
  })

  it('routes planSsisSchemaPropagation and applySsisSchemaPropagation through main-only backend RPCs without disk writes', async () => {
    const pkgId = '22222222-2222-4222-8222-222222222222'
    const projId = '33333333-3333-4333-8333-333333333333'
    const plan = makeSamplePlan()
    const backendGraph = {
      packageName: 'Orders',
      taskId: 'Package\\DFT',
      taskRefId: 'Package\\DFT',
      taskName: 'DFT',
      protectionLevel: 'DontSaveSensitive' as const,
      components: [],
      paths: [],
      tracesByLineageId: {},
      diagnostics: [],
      hasCycles: false,
      cycleComponentIds: [],
      taskLayout: { nodes: {}, annotations: [] },
      layout: {
        schemaVersion: 1 as const,
        packageName: 'Orders',
        seededFromDesignTime: false,
        controlFlow: { nodes: {}, annotations: [] },
        dataFlows: {},
        eventHandlers: {}
      }
    }

    const invokeBackend = vi.fn(async (method: string) => {
      if (method === 'ssisStudio.planSchemaPropagation') {
        return { plan, dataFlow: backendGraph }
      }
      return {
        appliedCount: 1,
        skippedCount: 0,
        appliedChangeIds: ['syncInputColumn:sort:in:c1'],
        warnings: [],
        savedToDisk: false,
        remainingPlan: { ...plan, changes: plan.changes.slice(1), safeCount: 0, totalCount: 3 },
        dataFlow: backendGraph
      }
    })

    const session = {
      resolvePackageTarget: vi.fn(() => ({
        packageId: pkgId,
        projectId: projId,
        solutionSessionId: 'sess-1',
        projectKey: 'proj-1',
        canonicalRoot: '/repo',
        canonicalPath: '/repo/Orders.dtsx'
      })),
      invokeBackend
    } as never

    const planned = await planSsisSchemaPropagation(session, {
      packageId: pkgId,
      taskId: 'Package\\DFT',
      refreshedComponentId: 'Package\\DFT\\OLE DB Source'
    })
    expect(planned.plan.totalCount).toBe(4)
    expect(planned.dataFlow.packageId).toBe(pkgId)
    expect(planned.dataFlow.projectId).toBe(projId)
    expect(invokeBackend).toHaveBeenCalledWith('ssisStudio.planSchemaPropagation', expect.objectContaining({
      rootPath: '/repo',
      packagePath: '/repo/Orders.dtsx',
      taskId: 'Package\\DFT'
    }), undefined)

    const applied = await applySsisSchemaPropagation(session, {
      packageId: pkgId,
      taskId: 'Package\\DFT',
      selectedChangeIds: ['syncInputColumn:sort:in:c1']
    })
    expect(applied.savedToDisk).toBe(false)
    expect(applied.appliedCount).toBe(1)
    expect(applied.remainingPlan.safeCount).toBe(0)
    expect(applied.dataFlow.packageId).toBe(pkgId)
  })

  it('pushes schema propagation as a single atomic DataFlowHistory Undo/Redo step preserving unsaved edits', () => {
    const layout: SsisCanvasLayoutDto = {
      nodes: { 'Package\\DFT\\Dest': { x: 420, y: 80, width: 246, height: 110 } },
      annotations: []
    }
    const baseComp: SsisDataFlowComponentDto = {
      id: 'dest-1',
      refId: 'Package\\DFT\\Dest',
      name: 'OLE DB Destination',
      componentClassId: 'Microsoft.OLEDBDestination',
      kind: 'OleDbDestination',
      role: 'Destination',
      displayLabel: 'OLE DB Destination',
      inputs: [{ id: 'in-1', refId: 'in-1', name: 'In', isErrorOut: false, columnCount: 1 }],
      outputs: [],
      columns: [
        {
          lineageId: '101',
          name: 'FullName',
          dataType: 'wstr',
          length: 50,
          formattedType: 'wstr(50)',
          componentId: 'dest-1',
          componentName: 'OLE DB Destination',
          originComponentId: 'src-1',
          originComponentName: 'OLE DB Source',
          isErrorColumn: false,
          isRenamed: false,
          hasBrokenLineage: false
        }
      ]
    }
    const paths: readonly SsisDataFlowPathDto[] = []
    const initial: DataFlowModelState = {
      components: [baseComp],
      paths,
      layout,
      tracesByLineageId: {},
      diagnostics: [{ code: 'TYPE_NARROWING', severity: 'warning', message: 'Before propagation' }]
    }

    const history = new DataFlowHistory(initial)

    // Step 1: User makes an unsaved rename edit BEFORE propagating schema
    const afterUnsavedRename = renameDataFlowComponent(history.current, 'dest-1', 'Customer Dest Unsaved')
    history.pushLogical(afterUnsavedRename)
    expect(history.isLogicalDirty).toBe(true)
    expect(history.current.components[0]?.name).toBe('Customer Dest Unsaved')

    // Step 2: Apply downstream schema propagation as ONE atomic snapshot (preserving unsaved rename & layout!)
    const propagatedGraph: Pick<SsisDataFlowGraphDto, 'components' | 'paths' | 'tracesByLineageId' | 'diagnostics'> = {
      components: [
        {
          ...afterUnsavedRename.components[0]!,
          columns: [
            {
              ...afterUnsavedRename.components[0]!.columns[0]!,
              length: 200,
              formattedType: 'wstr(200)'
            }
          ]
        }
      ],
      paths,
      tracesByLineageId: {},
      diagnostics: []
    }
    const afterPropagation = applyPropagationSnapshotToModel(history.current, propagatedGraph)
    history.pushLogical(afterPropagation)

    expect(history.current.components[0]?.name).toBe('Customer Dest Unsaved')
    expect(history.current.components[0]?.columns[0]?.formattedType).toBe('wstr(200)')
    expect(history.current.layout).toBe(afterUnsavedRename.layout)
    expect(history.current.layout.nodes['Package\\DFT\\Customer Dest Unsaved']).toEqual(layout.nodes['Package\\DFT\\Dest'])
    expect(history.current.diagnostics).toHaveLength(0)

    // 1-click Undo reverts ONLY the propagation while keeping the unsaved rename intact!
    const undone = history.undo()
    expect(undone).not.toBeNull()
    expect(undone!.components[0]?.name).toBe('Customer Dest Unsaved')
    expect(undone!.components[0]?.columns[0]?.formattedType).toBe('wstr(50)')
    expect(history.isLogicalDirty).toBe(true)

    // 1-click Redo restores the full propagated snapshot!
    const redone = history.redo()
    expect(redone).not.toBeNull()
    expect(redone!.components[0]?.columns[0]?.formattedType).toBe('wstr(200)')
    expect(redone!.diagnostics).toHaveLength(0)
  })

  it('leaves a component renamed before the snapshot the id the package has it under', () => {
    const flow = ['Email', 'Load'].reduce((state, name) => {
      const { state: next, created } = addDataFlowComponentFromToolbox(state, 'Sort', { x: 0, y: 0 }, 'Package\\DFT')
      const renamed = renameDataFlowComponent(next, created.id, name)
      return rekeyDataFlowComponentIds(renamed, [[created.id, `Package\\DFT\\${name}`]])
    }, { components: [], paths: [], layout: { nodes: {}, annotations: [] } } as DataFlowModelState)
    const renamed = renameDataFlowComponent(flow, 'Package\\DFT\\Email', 'Clean')
    const answer = (names: readonly string[]) => ({ components: names.map(name => ({ ...renamed.components[0]!, id: `Package\\DFT\\${name}`, refId: `Package\\DFT\\${name}`, name })), paths: [], tracesByLineageId: {}, diagnostics: [{ code: 'X', severity: 'info' as const, message: '', componentId: 'Package\\DFT\\Clean' }] })
    const ids = (state: DataFlowModelState) => state.components.map(({ id, name }) => [name, id.split('\\').at(-1)])
    const next = applyPropagationSnapshotToModel(renamed, answer(['Clean', 'Load']))
    expect(ids(next)).toEqual([['Clean', 'Email'], ['Load', 'Load']])
    expect(next.diagnostics![0]!.componentId).toBe('Package\\DFT\\Email')
    // A blueprint can bring a component with the name that is free now.
    expect(ids(applyPropagationSnapshotToModel(renamed, answer(['Clean', 'Load', 'Email'])))).toEqual([['Clean', 'Email'], ['Load', 'Load'], ['Email', 'Clean']])
  })

  it('auto-selects only safe changes by default, groups per hop, and renders banner & drawer with zero inline <svg>', () => {
    const plan = makeSamplePlan()
    const defaults = buildDefaultSelectedChangeIds(plan)
    expect([...defaults]).toEqual(['syncInputColumn:sort:in:c1'])

    const hops = groupChangesByHop(plan.changes)
    expect(hops.map(h => h.hopOrder)).toEqual([1, 2, 3])
    expect(hops[2]?.changes).toHaveLength(2)

    const bannerHtml = renderToStaticMarkup(createElement(ColumnLineagePanel, {
      components: [],
      tracesByLineageId: {},
      diagnostics: [],
      activeLineageId: null,
      selectedComponentId: null,
      onSelectLineage: () => {},
      onFocusComponent: () => {},
      propagationPlan: plan,
      onOpenPropagationDrawer: () => {},
      onDismissPropagationBanner: () => {}
    }))
    expect(bannerHtml).toContain('4 downstream schema changes detected')
    expect(bannerHtml).toContain('Review &amp; Propagate')
    expect(bannerHtml).toContain('1 safe')
    expect(bannerHtml).toContain('2 warnings')
    expect(bannerHtml).toContain('1 breaking')
    expect(bannerHtml).not.toContain('<svg')

    const drawerHtml = renderToStaticMarkup(createElement(SchemaPropagationDrawer, {
      plan,
      applying: false,
      error: '',
      onApply: () => {},
      onClose: () => {},
      onFocusComponent: () => {}
    }))
    expect(drawerHtml).toContain('Downstream Schema Propagation')
    expect(drawerHtml).toContain('Hop 1')
    expect(drawerHtml).toContain('Hop 2')
    expect(drawerHtml).toContain('Hop 3')
    expect(drawerHtml).toContain('Apply Selected (1)')
    expect(drawerHtml).toContain('BufferWrapper.g.cs')
    expect(drawerHtml).toContain('Manual fix required')
    expect(drawerHtml).toContain('wstr(50)')
    expect(drawerHtml).toContain('wstr(200)')
    expect(drawerHtml).not.toContain('<svg')

    // Singular "1 warning" grammar check
    const singleWarnPlan: SsisSchemaPropagationPlanDto = { ...plan, warningCount: 1 }
    const singleBannerHtml = renderToStaticMarkup(createElement(ColumnLineagePanel, {
      components: [],
      tracesByLineageId: {},
      diagnostics: [],
      activeLineageId: null,
      selectedComponentId: null,
      onSelectLineage: () => {},
      onFocusComponent: () => {},
      propagationPlan: singleWarnPlan,
      onOpenPropagationDrawer: () => {}
    }))
    expect(singleBannerHtml).toContain('1 warning')
    expect(singleBannerHtml).not.toContain('1 warnings')

    const singleDrawerHtml = renderToStaticMarkup(createElement(SchemaPropagationDrawer, {
      plan: singleWarnPlan,
      applying: false,
      error: '',
      onApply: () => {},
      onClose: () => {},
      onFocusComponent: () => {}
    }))
    expect(singleDrawerHtml).toContain('1 warning')
    expect(singleDrawerHtml).not.toContain('1 warnings')
  })
  it.each([true, false])('keeps the focus in the drawer while it asks about hidden changes and goes back (some shown: %s)', async shown => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const sample = makeSamplePlan(), first = sample.changes[0]!
    const plan: SsisSchemaPropagationPlanDto = { ...sample, changes: [first, { ...first, changeId: 'second', severity: 'warning' }] }
    const onApply = vi.fn(), host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => root.render(createElement(SchemaPropagationDrawer, { plan, applying: false, error: '', onApply, onClose: () => {}, onFocusComponent: () => {} })))
    const button = (name: RegExp) => [...host.querySelectorAll('button')].find(item => name.test(item.textContent ?? ''))!
    const click = (name: RegExp) => act(async () => { const target = button(name); target.focus(); target.click() })
    try {
      await click(/^Warnings?\b/)
      const box = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!
      if (shown) await act(async () => box.click())
      await click(/^Apply Selected/)
      expect([!!button(/^Apply Visible Only/), document.activeElement?.textContent]).toEqual([shown, 'Back'])
      // The second click of a double-click lands on whatever took the button's place.
      for (const name of [/^Apply Visible Only/, /^Confirm Apply All/]) await act(async () => { button(name)?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })) })
      expect(onApply).not.toHaveBeenCalled()
      await click(/^Back$/)
      expect(document.activeElement).toBe(button(/^Apply Selected/))
      // A check box that takes the question back keeps the focus.
      await click(/^Apply Selected/)
      await act(async () => { box.focus(); box.click() })
      expect([button(/^Back$/), document.activeElement]).toEqual([undefined, box])
      expect(onApply).not.toHaveBeenCalled()
      if (!shown) return
      await act(async () => box.click())
      await click(/^Apply Selected/)
      await click(/^Confirm Apply All/)
      expect(onApply.mock.calls).toEqual([[[first.changeId, 'second']]])
    } finally { await act(async () => root.unmount()); host.remove() }
  })
})
