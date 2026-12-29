import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { isIconId } from '../src/shared/icons'
import type { SsisDataFlowComponentDto, SsisDataFlowPathDto } from '../src/shared/ssis-studio/dataflow'
import type { SsisPropertyTarget } from '../src/shared/ssis-studio/properties'
import {
  DataFlowHistory,
  type DataFlowModelState
} from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import {
  createDataFlowLivePropertySource,
  resolveDataFlowOpenPropertiesTarget,
  resolveDataFlowPropertySelection
} from '../src/renderer/src/ssis-studio/canvas/dataflow-properties'
import {
  SsisPropertiesStore,
  liveSourceKeyForDataFlow
} from '../src/renderer/src/ssis-studio/properties/properties-store'

function makeSampleModel(): DataFlowModelState {
  const components: SsisDataFlowComponentDto[] = [
    {
      id: 'comp-1',
      refId: 'Package\\DFT Load\\OLE DB Source',
      name: 'OLE DB Source',
      description: 'Reads customers',
      componentClassId: 'Microsoft.OLEDBSource',
      kind: 'OleDbSource',
      role: 'Source',
      displayLabel: 'OLE DB Source',
      properties: [
        { name: 'SqlCommand', value: 'SELECT Id FROM dbo.Customers', dataType: 'System.String' },
        { name: 'CommandTimeout', value: '30', dataType: 'System.Int32' },
        { name: 'AlwaysUseDefaultCodePage', value: 'false', dataType: 'System.Boolean' },
        { name: 'ReadOnlyFlag', value: 'locked', dataType: 'System.String', isReadOnly: true },
        { name: 'Password', value: '', dataType: 'System.String', isSensitive: true }
      ],
      inputs: [],
      outputs: [
        { id: 'Package\\DFT Load\\OLE DB Source.Outputs[Out]', refId: 'Package\\DFT Load\\OLE DB Source.Outputs[Out]', name: 'OLE DB Source Output', isErrorOut: false, columnCount: 1 }
      ],
      columns: []
    },
    {
      id: 'comp-2',
      refId: 'Package\\DFT Load\\OLE DB Destination',
      name: 'OLE DB Destination',
      componentClassId: 'Microsoft.OLEDBDestination',
      kind: 'OleDbDestination',
      role: 'Destination',
      displayLabel: 'OLE DB Destination',
      properties: [],
      inputs: [
        { id: 'Package\\DFT Load\\OLE DB Destination.Inputs[In]', refId: 'Package\\DFT Load\\OLE DB Destination.Inputs[In]', name: 'OLE DB Destination Input', isErrorOut: false, columnCount: 1 }
      ],
      outputs: [],
      columns: []
    }
  ]
  const paths: SsisDataFlowPathDto[] = [
    {
      id: 'path-1',
      refId: 'Package\\DFT Load.Paths[Source to Dest]',
      name: 'Source to Dest',
      startId: 'Package\\DFT Load\\OLE DB Source.Outputs[Out]',
      endId: 'Package\\DFT Load\\OLE DB Destination.Inputs[In]',
      sourceComponentId: 'comp-1',
      sourceOutputId: 'Package\\DFT Load\\OLE DB Source.Outputs[Out]',
      sourceOutputName: 'OLE DB Source Output',
      targetComponentId: 'comp-2',
      targetInputId: 'Package\\DFT Load\\OLE DB Destination.Inputs[In]',
      targetInputName: 'OLE DB Destination Input',
      isErrorOutput: false,
      carriedLineageIds: ['10']
    }
  ]
  return {
    components,
    paths,
    layout: {
      nodes: {
        'Package\\DFT Load\\OLE DB Source': { x: 40, y: 40, width: 246, height: 96 },
        'Package\\DFT Load\\OLE DB Destination': { x: 380, y: 40, width: 246, height: 96 }
      },
      annotations: []
    }
  }
}

describe('Data Flow unified properties helpers & live source', () => {
  it('resolves selection publishing targets (component, path, parent task on empty, null on multi-select)', () => {
    const model = makeSampleModel()
    const base = {
      packageId: 'pkg-1',
      projectId: 'proj-1',
      taskId: 'task-df-1',
      taskName: 'DFT Load',
      model
    }

    expect(resolveDataFlowPropertySelection({
      ...base,
      selectedComponents: new Set(['comp-1']),
      selectedPaths: new Set()
    })).toEqual({
      kind: 'dfComponent',
      packageId: 'pkg-1',
      projectId: 'proj-1',
      taskId: 'task-df-1',
      componentId: 'comp-1',
      componentName: 'OLE DB Source'
    })

    expect(resolveDataFlowPropertySelection({
      ...base,
      selectedComponents: new Set(),
      selectedPaths: new Set(['path-1'])
    })).toEqual({
      kind: 'dfPath',
      packageId: 'pkg-1',
      projectId: 'proj-1',
      taskId: 'task-df-1',
      pathId: 'path-1',
      pathName: 'Source to Dest'
    })

    // Empty selection (background click) targets the parent Data Flow Task executable.
    expect(resolveDataFlowPropertySelection({
      ...base,
      selectedComponents: new Set(),
      selectedPaths: new Set()
    })).toEqual({
      kind: 'executable',
      packageId: 'pkg-1',
      projectId: 'proj-1',
      executableId: 'task-df-1',
      executableName: 'DFT Load'
    })

    // Multi-select leaves the current Properties target unchanged (returns null).
    expect(resolveDataFlowPropertySelection({
      ...base,
      selectedComponents: new Set(['comp-1', 'comp-2']),
      selectedPaths: new Set()
    })).toBeNull()

    expect(resolveDataFlowPropertySelection({
      ...base,
      selectedComponents: new Set(['comp-1']),
      selectedPaths: new Set(['path-1'])
    })).toBeNull()

    // Missing taskId returns null.
    expect(resolveDataFlowPropertySelection({
      ...base,
      taskId: null,
      selectedComponents: new Set(),
      selectedPaths: new Set()
    })).toBeNull()
  })

  it('resolves openProperties(nodeId?, constraintId?) in priority order: explicit node -> explicit path -> single selection -> parent task', () => {
    const model = makeSampleModel()
    const base = {
      packageId: 'pkg-1',
      projectId: 'proj-1',
      taskId: 'task-df-1',
      taskName: 'DFT Load',
      model,
      selectedComponents: new Set(['comp-1']),
      selectedPaths: new Set<string>()
    }

    // Explicit nodeId overrides current selection.
    expect(resolveDataFlowOpenPropertiesTarget(base, 'comp-2')).toEqual({
      kind: 'dfComponent',
      packageId: 'pkg-1',
      projectId: 'proj-1',
      taskId: 'task-df-1',
      componentId: 'comp-2',
      componentName: 'OLE DB Destination'
    })

    // Explicit constraintId (by id or refId) resolves to dfPath.
    expect(resolveDataFlowOpenPropertiesTarget(base, undefined, 'Package\\DFT Load.Paths[Source to Dest]')).toEqual({
      kind: 'dfPath',
      packageId: 'pkg-1',
      projectId: 'proj-1',
      taskId: 'task-df-1',
      pathId: 'path-1',
      pathName: 'Source to Dest'
    })

    // No explicit args uses current single component selection.
    expect(resolveDataFlowOpenPropertiesTarget(base)).toEqual({
      kind: 'dfComponent',
      packageId: 'pkg-1',
      projectId: 'proj-1',
      taskId: 'task-df-1',
      componentId: 'comp-1',
      componentName: 'OLE DB Source'
    })

    // No explicit args + single path selection uses dfPath.
    expect(resolveDataFlowOpenPropertiesTarget({
      ...base,
      selectedComponents: new Set(),
      selectedPaths: new Set(['path-1'])
    })).toEqual({
      kind: 'dfPath',
      packageId: 'pkg-1',
      projectId: 'proj-1',
      taskId: 'task-df-1',
      pathId: 'path-1',
      pathName: 'Source to Dest'
    })

    // Multi-select or empty selection falls back to parent Data Flow Task.
    expect(resolveDataFlowOpenPropertiesTarget({
      ...base,
      selectedComponents: new Set(['comp-1', 'comp-2']),
      selectedPaths: new Set()
    })).toEqual({
      kind: 'executable',
      packageId: 'pkg-1',
      projectId: 'proj-1',
      executableId: 'task-df-1',
      executableName: 'DFT Load'
    })
  })

  it('registers a live Data Flow property source with undoable edits, rename cascading, live Data Viewer toggle, objects, save and editRich', () => {
    const history = new DataFlowHistory(makeSampleModel())
    const attachedViewers = new Set<string>()
    const saveSpy = vi.fn()
    const editRichSpy = vi.fn()

    const handle = createDataFlowLivePropertySource({
      packageId: 'pkg-1',
      packageName: 'LoadSales',
      projectId: 'proj-1',
      taskId: 'task-df-1',
      getModel: () => history.current,
      getAttachedViewerPathIds: () => attachedViewers,
      isDirty: () => history.isLogicalDirty,
      commitLogical: transform => {
        const prev = history.current
        const next = transform(prev)
        if (next !== prev) history.pushLogical(next)
      },
      toggleLiveDataViewer: pathId => {
        const path = history.current.paths.find(p => p.id === pathId)
        const key = path?.refId || pathId
        if (attachedViewers.has(key)) attachedViewers.delete(key)
        else attachedViewers.add(key)
      },
      save: saveSpy,
      openComponentEditor: editRichSpy
    })

    const store = new SsisPropertiesStore()
    const disp = store.registerLiveSource(handle.source)

    const compTarget: SsisPropertyTarget = {
      kind: 'dfComponent',
      packageId: 'pkg-1',
      projectId: 'proj-1',
      taskId: 'task-df-1',
      componentId: 'comp-1',
      componentName: 'OLE DB Source'
    }
    const pathTarget: SsisPropertyTarget = {
      kind: 'dfPath',
      packageId: 'pkg-1',
      projectId: 'proj-1',
      taskId: 'task-df-1',
      pathId: 'path-1',
      pathName: 'Source to Dest'
    }

    expect(handle.source.key).toBe(liveSourceKeyForDataFlow('pkg-1', 'task-df-1'))
    expect(store.liveSourceFor(compTarget)).toBe(handle.source)
    expect(store.liveSourceFor(pathTarget)).toBe(handle.source)
    expect(handle.source.applyExpression(compTarget, 'Name', '"X"')).toBe(false)
    expect(handle.source.supportsCustomAttributes(compTarget)).toBe(false)
    expect(handle.source.isDirty()).toBe(false)

    // objects() lists components and paths with valid registry icons.
    const objects = handle.source.objects()
    expect(objects.map(o => `${o.kindLabel}:${o.label}`)).toEqual([
      'Component:OLE DB Source',
      'Component:OLE DB Destination',
      'Path:Source to Dest'
    ])
    for (const opt of objects) {
      expect(isIconId(opt.icon)).toBe(true)
    }

    // Subscribing receives notifications and revision() bumps on edits.
    const listener = vi.fn()
    const unsub = handle.source.subscribe(listener)
    const rev0 = handle.source.revision()

    // Edit component property as ONE undoable logical step.
    expect(handle.source.apply(compTarget, 'dfProp:CommandTimeout', '60')).toBe(true)
    expect(handle.source.isDirty()).toBe(true)
    expect(handle.source.revision()).toBeGreaterThan(rev0)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(handle.source.describe(compTarget)?.find(d => d.id === 'dfProp:CommandTimeout')?.value).toBe('60')

    // No-op edits, readOnly props, and sensitive props return false without pushing an undo step.
    const revAfterEdit = handle.source.revision()
    expect(handle.source.apply(compTarget, 'dfProp:CommandTimeout', '60')).toBe(false)
    expect(handle.source.apply(compTarget, 'dfProp:ReadOnlyFlag', 'changed')).toBe(false)
    expect(handle.source.apply(compTarget, 'dfProp:Password', 'secret')).toBe(false)
    expect(handle.source.revision()).toBe(revAfterEdit)

    // Duplicate sibling rename & invalid SSIS characters are rejected cleanly.
    expect(handle.source.apply(compTarget, 'dfComp:name', 'ole db destination')).toBe(false)
    expect(handle.source.apply(compTarget, 'dfComp:name', 'Bad/Name')).toBe(false)
    const nameProblem = (name: string) => handle.source.valueProblem!(compTarget, 'dfComp:name', name)
    expect(nameProblem('ole db destination')).toBe('An item named "ole db destination" already exists in this scope.')
    expect(nameProblem('Bad/Name')).toMatch(/^Name cannot contain/)
    expect(nameProblem(' ')).toBe('Name cannot be empty.')
    for (const name of ['OLE DB Source', 'ole db source', 'Customers Source']) expect(nameProblem(name)).toBeNull()
    expect(handle.source.valueProblem!(compTarget, 'dfProp:CommandTimeout', 'Bad/Name')).toBeNull()
    expect(handle.source.valueProblem!({ ...compTarget, taskId: 'another' }, 'dfComp:name', 'Bad/Name')).toBeNull()

    // Valid component rename cascades refId onto outputs, paths, and layout in one logical step.
    expect(handle.source.apply(compTarget, 'dfComp:name', 'Customers Source')).toBe(true)
    expect(handle.source.labelOf(compTarget)).toBe('Customers Source')
    expect(history.current.components[0]?.refId).toBe('Package\\DFT Load\\Customers Source')
    expect(history.current.paths[0]?.startId).toBe('Package\\DFT Load\\Customers Source.Outputs[Out]')
    expect(history.current.layout.nodes['Package\\DFT Load\\Customers Source']).toBeDefined()

    // Edit path name as ONE undoable logical step.
    expect(handle.source.apply(pathTarget, 'dfPath:name', 'Customers to Dest')).toBe(true)
    expect(handle.source.labelOf(pathTarget)).toBe('Customers to Dest')
    expect(handle.source.describe(pathTarget)?.find(d => d.id === 'dfPath:name')?.value).toBe('Customers to Dest')

    // Undo reverses path rename -> component rename -> CommandTimeout edit -> clean!
    expect(history.undo()?.paths[0]?.name).toBe('Source to Dest')
    expect(history.undo()?.components[0]?.name).toBe('OLE DB Source')
    expect(history.undo()?.components[0]?.properties?.find(p => p.name === 'CommandTimeout')?.value).toBe('30')
    expect(handle.source.isDirty()).toBe(false)

    // Redo re-applies cleanly.
    expect(history.redo()?.components[0]?.properties?.find(p => p.name === 'CommandTimeout')?.value).toBe('60')
    expect(handle.source.isDirty()).toBe(true)

    // Live Data Viewer descriptor & toggle (does not push a logical .dtsx edit).
    const revBeforeViewer = history.logicalRevision
    expect(handle.source.describe(pathTarget)?.find(d => d.id === 'dfPath:liveDataViewer')?.value).toBe('False')
    expect(handle.source.apply(pathTarget, 'dfPath:liveDataViewer', 'True')).toBe(true)
    expect(handle.source.describe(pathTarget)?.find(d => d.id === 'dfPath:liveDataViewer')?.value).toBe('True')
    expect(handle.source.apply(pathTarget, 'dfPath:liveDataViewer', 'True')).toBe(false)
    expect(handle.source.apply(pathTarget, 'dfPath:liveDataViewer', undefined)).toBe(true)
    expect(handle.source.describe(pathTarget)?.find(d => d.id === 'dfPath:liveDataViewer')?.value).toBe('False')
    expect(history.logicalRevision).toBe(revBeforeViewer)

    // save() and editRich() delegate cleanly.
    handle.source.save()
    expect(saveSpy).toHaveBeenCalledTimes(1)
    handle.source.editRich?.(compTarget)
    expect(editRichSpy).toHaveBeenCalledWith('comp-1')
    handle.source.editRich?.(pathTarget)
    expect(editRichSpy).toHaveBeenCalledTimes(1)

    unsub()
    disp.dispose()
    store.dispose()
  })

  it('wires DataFlowView to outer Column Lineage pane, live Properties source, selection publishing, controller openProperties, and HUD button', () => {
    const dfSrc = readFileSync('src/renderer/src/ssis-studio/canvas/DataFlowView.tsx', 'utf8')

    // Local right ColumnLineagePanel rail and useFlexPanes lineage entry are removed.
    expect(dfSrc).not.toContain('<ColumnLineagePanel')
    expect(dfSrc).not.toContain('DF_LINEAGE_BOUNDS')
    expect(dfSrc).not.toContain("storageKey: 'ssis.df.lineage'")

    // Bridges to outer Column Lineage dock pane & tracks its pane location.
    expect(dfSrc).toContain('ssisDocuments.columnLineage.bind(')
    expect(dfSrc).toContain('ssisDocuments.columnLineage.clear(')
    expect(dfSrc).toContain('ssisDocuments.columnLineage.requestReveal()')
    expect(dfSrc).toContain('ssisDocuments.columnLineage.requestClose()')
    expect(dfSrc).toContain("ssisPanes.location('columnLineage')")

    // Registers live source, publishes selection, opens Properties via controller & Selection HUD.
    expect(dfSrc).toContain('ssisDocuments.properties.registerLiveSource(')
    expect(dfSrc).toContain('ssisDocuments.properties.select(')
    expect(dfSrc).toContain('ssisDocuments.properties.open(')
    expect(dfSrc).toContain('openProperties: (nodeId, constraintId) => controllerActionsRef.current.handleOpenProperties(nodeId, constraintId)')
    expect(dfSrc).toContain('<span>Properties</span>')
  })
})
