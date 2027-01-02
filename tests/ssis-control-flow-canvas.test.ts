import { resolveExecutableEditorRoute } from '../src/renderer/src/ssis-studio/editors/editor-router'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  classifyExecutableKind,
  ssisControlFlowToolbox,
  ssisLoadPackageGraphSchema,
  ssisSavePackageGraphSchema,
  ssisSavePackageLayoutSchema,
  type SsisCanvasLayoutDto,
  type SsisExecutableDto,
  type SsisLayoutSidecarDto,
  type SsisPrecedenceConstraintDto
} from '../src/shared/ssis-studio/graph'
import {
  CONTAINER_COLLAPSED_HEIGHT,
  CONTAINER_COLLAPSED_WIDTH,
  ControlFlowHistory,
  addExecutableFromToolbox,
  addPrecedenceConstraint,
  autoLayoutCanvasOnly,
  buildControlFlowScene,
  constraintBadgeText,
  constraintOutcomeText,
  createEventHandler,
  deleteGraphSelection,
  findAncestorContainerIds,
  findContainerAtPoint,
  findSiblingExecutableNames,
  hitTestScene,
  listEventHandlerTargets,
  moveNodesLayoutOnly,
  nodesInMarquee,
  rekeySidecarLayoutsOnRename,
  renameExecutable,
  replaceConstraintInScope,
  toggleContainerCollapsedLayoutOnly,
  toggleExecutablesDisabled,
  updatePrecedenceConstraint,
  type GraphScopeState,
  type PackageDesignerModel
} from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { computeSafeRenamePan, validateCanvasInlineRename } from '../src/renderer/src/ssis-studio/canvas/CanvasInlineRename'
import { computeFitCamera } from '../src/renderer/src/ssis-studio/canvas/canvas-overlays'

function makeTask(id: string, name: string, kind: SsisExecutableDto['kind'] = 'ExecuteSql', parentRef = 'Package'): SsisExecutableDto {
  return {
    id,
    refId: `${parentRef}\\${name}`,
    dtsId: id,
    objectName: name,
    creationName: kind === 'DataFlow' ? 'Microsoft.Pipeline' : kind === 'ScriptTask' ? 'Microsoft.ScriptTask' : 'Microsoft.ExecuteSQLTask',
    kind,
    isContainer: false,
    disabled: false,
    delayValidation: false,
    hasDataFlow: kind === 'DataFlow',
    dataFlowComponentCount: kind === 'DataFlow' ? 4 : 0,
    propertyExpressions: [],
    executables: [],
    precedenceConstraints: [],
    eventHandlers: []
  }
}

function makeContainer(
  id: string,
  name: string,
  kind: 'Sequence' | 'ForLoop' | 'ForEachLoop',
  children: readonly SsisExecutableDto[],
  constraints: readonly SsisPrecedenceConstraintDto[] = [],
  parentRef = 'Package'
): SsisExecutableDto {
  return {
    id,
    refId: `${parentRef}\\${name}`,
    dtsId: id,
    objectName: name,
    creationName: kind === 'Sequence' ? 'STOCK:SEQUENCE' : kind === 'ForLoop' ? 'STOCK:FORLOOP' : 'STOCK:FOREACHLOOP',
    kind,
    isContainer: true,
    disabled: false,
    delayValidation: false,
    hasDataFlow: false,
    dataFlowComponentCount: 0,
    propertyExpressions: [],
    executables: children,
    precedenceConstraints: constraints,
    eventHandlers: []
  }
}

function makeConstraint(
  id: string,
  fromRefId: string,
  toRefId: string,
  overrides: Partial<SsisPrecedenceConstraintDto> = {}
): SsisPrecedenceConstraintDto {
  return {
    id,
    refId: `Package.PrecedenceConstraints[${id}]`,
    dtsId: id,
    objectName: id,
    fromRefId,
    toRefId,
    value: 'Success',
    evalOp: 'Constraint',
    logicalAnd: true,
    disabled: false,
    ...overrides
  }
}

const emptyLayout: SsisCanvasLayoutDto = { nodes: {}, annotations: [] }

describe('SSIS Control Flow graph engine (PR 3A)', () => {
  it('opens SSIS 17 and legacy Execute Process tasks with the toolbox icon and named editor', () => {
    for (const [creationName, executableType] of [
      ['Microsoft.ExecuteProcess', 'Microsoft.ExecuteProcess'],
      ['', 'Microsoft.ExecuteProcess'],
      ['STOCK:ExecuteProcessTask', ''],
      ['Microsoft.SqlServer.Dts.Tasks.ExecuteProcess.ExecuteProcess, Microsoft.SqlServer.ExecProcTask, Version=17.0.0.0', '']
    ]) {
      const kind = classifyExecutableKind(creationName, executableType)
      expect(kind).toBe('ExecuteProcess')
      expect(resolveExecutableEditorRoute({ kind, creationName, hasDataFlow: false, objectName: 'Generate' }))
        .toMatchObject({ title: 'Execute Process Task Properties', subtitle: 'Generate', icon: 'step-cmdexec' })
    }
    expect(classifyExecutableKind('Microsoft.ExecuteProcessCustom')).toBe('Other')
    for (const item of ssisControlFlowToolbox) expect(classifyExecutableKind(item.creationName, item.executableType)).toBe(item.kind)
  })

  it('classifies standard SSIS executables and containers deterministically', () => {
    expect(classifyExecutableKind('Microsoft.Pipeline')).toBe('DataFlow')
    expect(classifyExecutableKind('Microsoft.ExecuteSQLTask')).toBe('ExecuteSql')
    expect(classifyExecutableKind('Microsoft.ScriptTask')).toBe('ScriptTask')
    expect(classifyExecutableKind('STOCK:SEQUENCE')).toBe('Sequence')
    expect(classifyExecutableKind('STOCK:FORLOOP')).toBe('ForLoop')
    expect(classifyExecutableKind('STOCK:FOREACHLOOP')).toBe('ForEachLoop')
    expect(classifyExecutableKind('Microsoft.FileSystemTask')).toBe('FileSystem')
    expect(classifyExecutableKind('Microsoft.FtpTask')).toBe('Ftp')
    expect(classifyExecutableKind('Microsoft.ExecutePackageTask')).toBe('ExecutePackage')
    expect(classifyExecutableKind('ThirdParty.CustomTask')).toBe('Other')
    expect(ssisControlFlowToolbox.length).toBeGreaterThanOrEqual(10)
  })

  it('auto-sizes nested Sequence & ForEach containers to enclose all descendants and collapses cleanly', () => {
    const t1 = makeTask('{T1}', 'Load Staging', 'DataFlow', 'Package\\Extract Sequence\\Loop Files')
    const t2 = makeTask('{T2}', 'Archive File', 'FileSystem', 'Package\\Extract Sequence\\Loop Files')
    const innerEdge = makeConstraint('{C-INNER}', t1.refId, t2.refId, { value: 'Success' })
    const forEach = makeContainer('{FE1}', 'Loop Files', 'ForEachLoop', [t1, t2], [innerEdge], 'Package\\Extract Sequence')
    const seq = makeContainer('{SEQ1}', 'Extract Sequence', 'Sequence', [forEach], [], 'Package')
    const doneTask = makeTask('{T3}', 'Log Completion', 'ExecuteSql', 'Package')
    const outerEdge = makeConstraint('{C-OUTER}', seq.refId, doneTask.refId, {
      value: 'Completion',
      evalOp: 'ExpressionAndConstraint',
      expression: '@[User::Rows] > 0',
      logicalAnd: false
    })

    const scene = buildControlFlowScene([seq, doneTask], [outerEdge], emptyLayout)
    expect(scene.nodes.map(n => n.id)).toEqual(['{SEQ1}', '{FE1}', '{T1}', '{T2}', '{T3}'])
    expect(scene.constraints).toHaveLength(2)

    const placedSeq = scene.nodeById.get('{SEQ1}')!
    const placedFe = scene.nodeById.get('{FE1}')!
    const placedT1 = scene.nodeById.get('{T1}')!
    const placedT2 = scene.nodeById.get('{T2}')!

    // Expanded containers strictly enclose their children
    expect(placedFe.x).toBeLessThan(placedT1.x)
    expect(placedFe.x + placedFe.width).toBeGreaterThan(placedT2.x + placedT2.width)
    expect(placedFe.y + placedFe.height).toBeGreaterThan(placedT2.y + placedT2.height)
    expect(placedSeq.x).toBeLessThan(placedFe.x)
    expect(placedSeq.y + placedSeq.height).toBeGreaterThan(placedFe.y + placedFe.height)

    // Constraint badge reflects fx + OR
    const placedOuter = scene.constraintById.get('{C-OUTER}')!
    expect(placedOuter.badgeText).toBe('fx · OR')
    expect(constraintBadgeText({ evalOp: 'Expression', logicalAnd: true, value: 'Failure' })).toBe('fx')
    expect(constraintBadgeText({ evalOp: 'Constraint', logicalAnd: false, value: 'Failure' })).toBe('OR')
    expect(constraintBadgeText({ evalOp: 'Constraint', logicalAnd: true, value: 'Failure' })).toBe('')
    // Where color cannot tell the outcome, the badge says it, and Success is the arrow without a word.
    expect(constraintBadgeText({ evalOp: 'Constraint', logicalAnd: true, value: 'Failure' }, true)).toBe('Failure')
    expect(constraintBadgeText({ evalOp: 'Expression', logicalAnd: false, value: 'Completion' }, true)).toBe('Completion · fx · OR')
    expect(constraintBadgeText({ evalOp: 'Expression', logicalAnd: true, value: 'Success' }, true)).toBe('fx')
    expect((['Constraint', 'Expression', 'ExpressionAndConstraint', 'ExpressionOrConstraint'] as const).map(evalOp => constraintOutcomeText({ evalOp, value: 'Success' })))
      .toEqual(['Success', 'Expression', 'Success · fx', 'Success · fx'])

    // Collapse the outer Sequence container (pure layout-only mutation!)
    const collapsedLayout = toggleContainerCollapsedLayoutOnly([seq, doneTask], [outerEdge], emptyLayout, '{SEQ1}')
    expect(collapsedLayout.nodes[seq.refId]?.collapsed).toBe(true)

    const collapsedScene = buildControlFlowScene([seq, doneTask], [outerEdge], collapsedLayout)
    expect(collapsedScene.nodes.map(n => n.id)).toEqual(['{SEQ1}', '{T3}'])
    const collapsedSeq = collapsedScene.nodeById.get('{SEQ1}')!
    expect(collapsedSeq.collapsed).toBe(true)
    expect(collapsedSeq.width).toBe(CONTAINER_COLLAPSED_WIDTH)
    expect(collapsedSeq.height).toBe(CONTAINER_COLLAPSED_HEIGHT)
    expect(collapsedSeq.descendantCount).toBe(3)
    // Internal constraint hidden while outer constraint stays routed to collapsed container
    expect(collapsedScene.constraints.map(c => c.id)).toEqual(['{C-OUTER}'])
  })

  it('hit-tests collapse buttons, ports, child tasks, constraints, containers, and marquee selection accurately', () => {
    const t1 = makeTask('{T1}', 'Truncate Staging', 'ExecuteSql', 'Package\\Load Seq')
    const t2 = makeTask('{T2}', 'Load Fact', 'DataFlow', 'Package\\Load Seq')
    const edge = makeConstraint('{C1}', t1.refId, t2.refId, { value: 'Failure' })
    const seq = makeContainer('{SEQ1}', 'Load Seq', 'Sequence', [t1, t2], [edge])

    const scene = buildControlFlowScene([seq], [], emptyLayout)
    const placedSeq = scene.nodeById.get('{SEQ1}')!
    const placedT1 = scene.nodeById.get('{T1}')!
    const placedEdge = scene.constraintById.get('{C1}')!

    // Collapse button hit
    const btn = placedSeq.collapseButtonRect!
    expect(hitTestScene(scene, btn.x + btn.width / 2, btn.y + btn.height / 2)).toEqual({
      kind: 'collapseButton',
      nodeId: '{SEQ1}'
    })

    // Output port hit
    expect(hitTestScene(scene, placedT1.outputPort.x, placedT1.outputPort.y)).toEqual({
      kind: 'port',
      nodeId: '{T1}',
      port: 'out'
    })

    // Task inside container wins over parent container
    expect(hitTestScene(scene, placedT1.x + 20, placedT1.y + 20)).toEqual({
      kind: 'node',
      nodeId: '{T1}',
      isContainer: false
    })

    // Constraint curve hit inside container wins over container background
    expect(hitTestScene(scene, placedEdge.mid.x, placedEdge.mid.y)).toEqual({
      kind: 'constraint',
      constraintId: '{C1}'
    })

    // Container body hit away from children
    expect(hitTestScene(scene, placedSeq.x + placedSeq.width - 8, placedSeq.y + 8)).toEqual({
      kind: 'node',
      nodeId: '{SEQ1}',
      isContainer: true
    })

    // Empty canvas hit
    expect(hitTestScene(scene, -500, -500)).toEqual({ kind: 'canvas' })

    // Container drop lookup
    expect(findContainerAtPoint(scene, placedSeq.x + 12, placedSeq.y + 40)?.id).toBe('{SEQ1}')

    // Marquee selection
    const hits = nodesInMarquee(scene, { x: placedT1.x - 4, y: placedT1.y - 4, width: placedT1.width + 8, height: placedT1.height + 8 })
    expect(hits).toContain('{T1}')
    expect(hits).toContain('{SEQ1}')
    expect(hits).not.toContain('{T2}')
  })

  it('takes a click anywhere on a constraint\'s badge, also where it is wider than its straight line, and before another line under it', () => {
    const load = makeTask('{A}', 'Load'), next = makeTask('{B}', 'Next')
    const layout = { nodes: { [load.refId]: { x: 100, y: 0, width: 228, height: 64 }, [next.refId]: { x: 100, y: 200, width: 228, height: 64 } }, annotations: [] }
    const edge = (id: string, overrides: Partial<SsisPrecedenceConstraintDto>) => makeConstraint(id, load.refId, next.refId, overrides)
    for (const [overrides, reach] of [[{ value: 'Failure' }, 32], [{ value: 'Completion' }, 42], [{ value: 'Completion', evalOp: 'Expression', logicalAnd: false }, 77]] as const) {
      const scene = buildControlFlowScene([load, next], [edge('{C}', overrides)], layout, 'Package', undefined, true)
      const { mid, bounds } = scene.constraintById.get('{C}')!
      for (const side of [-1, 1]) {
        expect(hitTestScene(scene, mid.x + side * reach, mid.y), `${overrides.value} ${side * reach}`).toEqual({ kind: 'constraint', constraintId: '{C}' })
        expect(hitTestScene(scene, mid.x + side * (reach + 2), mid.y)).toEqual({ kind: 'canvas' })
      }
      // What is out of the visible part is told by these bounds.
      expect([bounds.x <= mid.x - reach, bounds.x + bounds.width >= mid.x + reach]).toEqual([true, true])
    }
    // Two constraints between the same tasks run side by side, so the word of the first lies over the line of the second.
    const both = buildControlFlowScene([load, next], [edge('{C}', { value: 'Completion' }), edge('{E}', {})], layout, 'Package', undefined, true)
    const under = both.constraintById.get('{E}')!.mid
    expect(hitTestScene(both, under.x, under.y)).toEqual({ kind: 'constraint', constraintId: '{C}' })
    // A short badge leaves the line beside it alone.
    const short = buildControlFlowScene([load, next], [edge('{C}', { evalOp: 'Expression' }), edge('{E}', {})], layout)
    expect(hitTestScene(short, under.x, under.y)).toEqual({ kind: 'constraint', constraintId: '{E}' })
  })

  it('keeps the collapse toggle under the pointer when a container collapses and expands', () => {
    const wide = makeTask('{T1}', 'Far Right', 'ExecuteSql', 'Package\\Batch')
    const seq = makeContainer('{SEQ1}', 'Batch', 'Sequence', [wide])
    // The children reach further than the saved box on every side, so the box on screen is not the saved one.
    const saved: SsisCanvasLayoutDto = { annotations: [], nodes: { [seq.refId]: { x: 200, y: 200, width: 280, height: 128 }, [wide.refId]: { x: 150, y: 170, width: 700, height: 64 } } }
    for (const layout of [emptyLayout, saved]) {
      const open = buildControlFlowScene([seq], [], layout), openBox = open.nodeById.get('{SEQ1}')!
      const collapsedLayout = toggleContainerCollapsedLayoutOnly([seq], [], layout, '{SEQ1}')
      const closed = buildControlFlowScene([seq], [], collapsedLayout), closedBox = closed.nodeById.get('{SEQ1}')!
      expect(closedBox.collapsed).toBe(true)
      expect(closedBox.width).toBeLessThan(openBox.width)
      expect(closedBox.collapseButtonRect).toEqual(openBox.collapseButtonRect)
      const button = openBox.collapseButtonRect!
      expect(hitTestScene(closed, button.x + button.width / 2, button.y + button.height / 2)).toEqual({ kind: 'collapseButton', nodeId: '{SEQ1}' })
      // Collapsed, the box is the header alone and the toggle is in its middle.
      expect(button.y + button.height / 2 - closedBox.y).toBe(closedBox.height / 2)
      expect(buildControlFlowScene([seq], [], toggleContainerCollapsedLayoutOnly([seq], [], collapsedLayout, '{SEQ1}')).nodeById.get('{SEQ1}')!.collapseButtonRect).toEqual(button)
    }
  })

  it('moves container descendants rigidly on layout-only drag and cascades refIds on rename', () => {
    const t1 = makeTask('{T1}', 'Step A', 'ExecuteSql', 'Package\\Batch')
    const t2 = makeTask('{T2}', 'Step B', 'ScriptTask', 'Package\\Batch')
    const edge = makeConstraint('{C1}', t1.refId, t2.refId)
    const seq = makeContainer('{SEQ1}', 'Batch', 'Sequence', [t1, t2], [edge])

    const beforeScene = buildControlFlowScene([seq], [], emptyLayout)
    const beforeT1 = beforeScene.nodeById.get('{T1}')!
    const movedLayout = moveNodesLayoutOnly([seq], [], emptyLayout, new Set(['{SEQ1}']), 120, 80)
    const afterScene = buildControlFlowScene([seq], [], movedLayout)
    const afterT1 = afterScene.nodeById.get('{T1}')!

    expect(afterT1.x - beforeT1.x).toBe(120)
    expect(afterT1.y - beforeT1.y).toBe(80)

    // Rename parent container cascades RefIds to descendants, constraints, and layout keys
    const renamed = renameExecutable({ executables: [seq], precedenceConstraints: [], layout: movedLayout }, '{SEQ1}', 'Nightly Batch')
    const renamedSeq = renamed.executables[0]!
    expect(renamedSeq.refId).toBe('Package\\Nightly Batch')
    expect(renamedSeq.executables[0]!.refId).toBe('Package\\Nightly Batch\\Step A')
    expect(renamedSeq.precedenceConstraints[0]!.fromRefId).toBe('Package\\Nightly Batch\\Step A')
    expect(renamedSeq.precedenceConstraints[0]!.toRefId).toBe('Package\\Nightly Batch\\Step B')
    expect(renamed.layout.nodes['Package\\Nightly Batch\\Step A']).toBeDefined()
    expect(renamed.layout.nodes['Package\\Batch\\Step A']).toBeUndefined()

    // Duplicate sibling rename is refused so DTS:refId never collides
    const dupAttempt = renameExecutable(renamed, '{T1}', 'step b')
    expect(dupAttempt.executables[0]!.executables[0]!.objectName).toBe('Step A')

    // Re-keying eventHandlers & dataFlows sidecar layouts preserves geometry after rename
    const sidecarBefore: SsisLayoutSidecarDto = {
      schemaVersion: 1,
      packageName: 'Demo',
      seededFromDesignTime: false,
      controlFlow: movedLayout,
      dataFlows: {
        'Package\\Batch\\Step A': { nodes: { Src: { x: 10, y: 20, width: 180, height: 50 } }, annotations: [] }
      },
      eventHandlers: {
        'Package\\Batch.EventHandlers[OnError]': {
          nodes: { 'Package\\Batch.EventHandlers[OnError]\\Log': { x: 40, y: 60, width: 228, height: 64 } },
          annotations: []
        }
      }
    }
    const sidecarAfter = rekeySidecarLayoutsOnRename(sidecarBefore, 'Package\\Batch', 'Package\\Nightly Batch')
    expect(sidecarAfter.dataFlows['Package\\Nightly Batch\\Step A']).toBeDefined()
    expect(sidecarAfter.dataFlows['Package\\Batch\\Step A']).toBeUndefined()
    expect(sidecarAfter.eventHandlers['Package\\Nightly Batch.EventHandlers[OnError]']?.nodes['Package\\Nightly Batch.EventHandlers[OnError]\\Log']).toBeDefined()

    // autoLayoutCanvasOnly respects collapsed containers and lays them out at collapsed bounds without huge gaps
    const tAfter = makeTask('{TA}', 'After Batch', 'ExecuteSql', 'Package')
    const afterEdge = makeConstraint('{CA}', seq.refId, tAfter.refId)
    const collapsedLayout = toggleContainerCollapsedLayoutOnly([seq, tAfter], [afterEdge], emptyLayout, '{SEQ1}')
    const autoCollapsed = autoLayoutCanvasOnly([seq, tAfter], [afterEdge], collapsedLayout)
    expect(autoCollapsed.nodes[seq.refId]?.collapsed).toBe(true)
    expect(autoCollapsed.nodes[seq.refId]?.width).toBe(CONTAINER_COLLAPSED_WIDTH)
    expect(autoCollapsed.nodes[seq.refId]?.height).toBe(CONTAINER_COLLAPSED_HEIGHT)
    expect(autoCollapsed.nodes[tAfter.refId]!.y).toBeLessThan(autoCollapsed.nodes[seq.refId]!.y + CONTAINER_COLLAPSED_HEIGHT + 120)
  })

  it('supports toolbox insertion, constraint wiring, toggle disable, delete, and auto-layout', () => {
    let state: GraphScopeState = { executables: [], precedenceConstraints: [], layout: emptyLayout }
    const addedSeq = addExecutableFromToolbox(state, 'Sequence', { x: 80, y: 60 }, null)
    state = addedSeq.state
    const addedA = addExecutableFromToolbox(state, 'ExecuteSql', { x: 110, y: 110 }, addedSeq.created.id)
    state = addedA.state
    const addedB = addExecutableFromToolbox(state, 'DataFlow', { x: 110, y: 220 }, addedSeq.created.id)
    state = addedB.state

    expect(state.executables).toHaveLength(1)
    expect(state.executables[0]!.executables).toHaveLength(2)

    // Wire constraint inside container
    const wired = addPrecedenceConstraint(state, addedA.created.id, addedB.created.id, 'Success')
    expect(wired.created).toBeDefined()
    state = wired.state

    // Duplicate constraint is ignored
    const dup = addPrecedenceConstraint(state, addedA.created.id, addedB.created.id, 'Failure')
    expect(dup.created).toBeUndefined()

    // Update constraint to Failure + Expression + OR
    state = updatePrecedenceConstraint(state, wired.created!.id, {
      value: 'Failure',
      evalOp: 'ExpressionOrConstraint',
      expression: '@[User::Retry] == True',
      logicalAnd: false
    })
    const updatedPc = state.executables[0]!.precedenceConstraints[0]!
    expect(updatedPc.value).toBe('Failure')
    expect(updatedPc.evalOp).toBe('ExpressionOrConstraint')
    expect(updatedPc.logicalAnd).toBe(false)

    // Toggle disabled
    state = toggleExecutablesDisabled(state, new Set([addedA.created.id]))
    expect(state.executables[0]!.executables[0]!.disabled).toBe(true)

    // Auto-layout preserves nodes without touching logical tree
    const laidOut = autoLayoutCanvasOnly(state.executables, state.precedenceConstraints, state.layout)
    expect(Object.keys(laidOut.nodes).length).toBe(3)

    // Delete task removes attached constraints cleanly
    const deleted = deleteGraphSelection(state, new Set([addedA.created.id]), new Set())
    expect(deleted.executables[0]!.executables).toHaveLength(1)
    expect(deleted.executables[0]!.precedenceConstraints).toHaveLength(0)
  })

  it('changes the join of a destination in one undo step and inherits it on the next connection', () => {
    const left = makeTask('{Left}', 'Left')
    const right = makeTask('{Right}', 'Right')
    const third = makeTask('{Third}', 'Third')
    const target = makeTask('{Target}', 'Target')
    const other = makeTask('{Other}', 'Other')
    const a = makeConstraint('a', left.refId, target.refId)
    const b = makeConstraint('b', right.refId, target.refId)
    const unrelated = makeConstraint('c', right.refId, other.refId)
    const scope: GraphScopeState = {
      executables: [left, right, third, target, other], precedenceConstraints: [a, unrelated, b], layout: emptyLayout
    }
    const history = new ControlFlowHistory({
      executables: scope.executables, precedenceConstraints: scope.precedenceConstraints, eventHandlers: [],
      layout: { schemaVersion: 1, packageName: 'Orders', seededFromDesignTime: false, controlFlow: emptyLayout, dataFlows: {}, eventHandlers: {} }
    })
    // Apply in the constraint editor and changing a property both replace the edited line.
    const edited = replaceConstraintInScope(scope, { ...b, logicalAnd: false, value: 'Failure' })
    history.pushLogical({ ...history.current, precedenceConstraints: edited.precedenceConstraints })
    expect(history.current.precedenceConstraints).toEqual([{ ...a, logicalAnd: false }, unrelated, { ...b, logicalAnd: false, value: 'Failure' }])
    expect(history.undo()?.precedenceConstraints).toEqual([a, unrelated, b])
    expect(history.canUndo).toBe(false)
    expect(history.redo()?.precedenceConstraints).toEqual(edited.precedenceConstraints)

    const wired = addPrecedenceConstraint(edited, third.id, target.id)
    expect(wired.created?.logicalAnd).toBe(false)
    const menu = updatePrecedenceConstraint(wired.state, a.id, { logicalAnd: true, disabled: true })
    expect(menu.precedenceConstraints.map(pc => pc.logicalAnd)).toEqual([true, true, true, true])
    expect(menu.precedenceConstraints.filter(pc => pc.disabled)).toEqual([{ ...a, disabled: true }])
    expect(menu.precedenceConstraints[2]?.value).toBe('Failure')
  })

  it('keeps the join local to a nested container and recognizes both task IDs and refIds', () => {
    const left = makeTask('{L}', 'Left')
    const right = makeTask('{R}', 'Right')
    const target = makeTask('{T}', 'Target')
    const a = makeConstraint('a', left.refId, target.id, { logicalAnd: false })
    const box = makeContainer('Box', 'Box', 'Sequence', [left, right, target], [a])
    const root = makeConstraint('root', 'Left', target.id, { logicalAnd: false })
    const scope: GraphScopeState = { executables: [box], precedenceConstraints: [root], layout: emptyLayout }
    const wired = addPrecedenceConstraint(scope, right.id, target.id)
    expect(wired.created?.logicalAnd).toBe(false)
    const edited = updatePrecedenceConstraint(wired.state, wired.created!.id, { logicalAnd: true })
    expect(edited.executables[0]?.precedenceConstraints.map(pc => pc.logicalAnd)).toEqual([true, true])
    expect(edited.precedenceConstraints).toEqual([root])
  })

  it('separates logical .dtsx dirty state from layout-only .varia.json changes across Undo/Redo', () => {
    const sidecar: SsisLayoutSidecarDto = {
      schemaVersion: 1,
      packageName: 'DailyLoad',
      seededFromDesignTime: false,
      controlFlow: emptyLayout,
      dataFlows: {},
      eventHandlers: {}
    }
    const t1 = makeTask('{T1}', 'Init Audit', 'ExecuteSql')
    const initial: PackageDesignerModel = {
      executables: [t1],
      precedenceConstraints: [],
      eventHandlers: [],
      layout: sidecar
    }

    const history = new ControlFlowHistory(initial)
    expect(history.isLogicalDirty).toBe(false)
    expect(history.isLayoutDirty).toBe(false)

    // 1. Layout-only move: .varia.json dirty, .dtsx strictly CLEAN!
    const movedLayout = moveNodesLayoutOnly([t1], [], emptyLayout, new Set(['{T1}']), 60, 40)
    history.pushLayout({ ...initial, layout: { ...sidecar, controlFlow: movedLayout } })
    expect(history.isLayoutDirty).toBe(true)
    expect(history.isLogicalDirty).toBe(false)

    // 2. Logical mutation (add OnError event handler): marks .dtsx dirty
    const onError = createEventHandler('Package', 'OnError')
    const withHandler: PackageDesignerModel = {
      ...history.current,
      eventHandlers: [onError]
    }
    history.pushLogical(withHandler)
    expect(history.isLogicalDirty).toBe(true)
    expect(history.canUndo).toBe(true)

    // 3. Undo logical change restores Clean .dtsx state!
    const undone = history.undo()!
    expect(undone.eventHandlers).toHaveLength(0)
    expect(history.isLogicalDirty).toBe(false)
    expect(history.canRedo).toBe(true)

    // 4. Redo restores logical change & dirty state; markLogicalSaved clears it
    const redone = history.redo()!
    expect(redone.eventHandlers).toHaveLength(1)
    expect(history.isLogicalDirty).toBe(true)
    history.markLogicalSaved()
    expect(history.isLogicalDirty).toBe(false)

    // Event handler target listing includes Package + nested executables
    const targets = listEventHandlerTargets('DailyLoad', 'Package', redone.eventHandlers, redone.executables)
    expect(targets.map(t => t.targetId)).toEqual(['__package__', '{T1}'])
    expect(targets[0]!.eventHandlers[0]!.eventName).toBe('OnError')
  })

  it('enforces strict zod schemas on package graph & layout IPC payloads', () => {
    const pkgId = crypto.randomUUID()
    expect(ssisLoadPackageGraphSchema.safeParse({ packageId: pkgId }).success).toBe(true)
    expect(ssisLoadPackageGraphSchema.safeParse({ packageId: 'not-a-uuid' }).success).toBe(false)
    expect(ssisLoadPackageGraphSchema.safeParse({ packageId: pkgId, rootPath: 'C:\\evil' }).success).toBe(false)

    const validLayout: SsisLayoutSidecarDto = {
      schemaVersion: 1,
      packageName: 'Orders',
      seededFromDesignTime: false,
      controlFlow: { nodes: { 'Package\\Task': { x: 10, y: 20, width: 228, height: 64 } }, annotations: [] },
      dataFlows: {},
      eventHandlers: {}
    }
    expect(ssisSavePackageLayoutSchema.safeParse({ packageId: pkgId, layout: validLayout }).success).toBe(true)
    expect(ssisSavePackageLayoutSchema.safeParse({
      packageId: pkgId,
      layout: { ...validLayout, controlFlow: { nodes: { x: { x: Number.NaN, y: 0, width: 10, height: 10 } }, annotations: [] } }
    }).success).toBe(false)
    expect(ssisSavePackageGraphSchema.safeParse({
      packageId: pkgId,
      executables: [],
      precedenceConstraints: [],
      eventHandlers: [],
      layout: validLayout
    }).success).toBe(true)
  })

  it('preserves strict CSP, <canvas> minimap (no <svg>), and workspaceHidden zero-resize guards', () => {
    const engineSrc = readFileSync('src/renderer/src/ssis-studio/canvas/SsisCanvasEngine.ts', 'utf8')
    expect(engineSrc).toContain('PixiCanvasHost')
    expect(engineSrc).toContain('ignoreZeroSize: true')
    expect(engineSrc).toContain('this.host.syncSurface()')

    const pixiBaseSrc = readFileSync('src/renderer/src/core/pixi-canvas.ts', 'utf8')
    expect(pixiBaseSrc).toContain("import 'pixi.js/unsafe-eval'")
    expect(pixiBaseSrc).toContain('registerPixiSurface')
    expect(pixiBaseSrc).toContain('workspaceSurface.sync()')
    expect(pixiBaseSrc).toContain('if (this.options.ignoreZeroSize && (clientW <= 0 || clientH <= 0)) return')

    const minimapSrc = readFileSync('src/renderer/src/ssis-studio/canvas/Minimap.tsx', 'utf8')
    expect(minimapSrc).toContain('<canvas')
    expect(minimapSrc).not.toMatch(/<svg\b/)
  })

  it('de-overlaps compact SSDT 150x42 cards inside nested containers and resolves layout keys case-insensitively', () => {
    const t1 = makeTask('{T1}', 'Extract A', 'ExecuteSql', 'Package\\Outer Seq\\Inner Seq')
    const t2 = makeTask('{T2}', 'Transform B', 'DataFlow', 'Package\\Outer Seq\\Inner Seq')
    const edge = makeConstraint('{C1}', t1.refId, t2.refId)
    const inner = makeContainer('{INNER}', 'Inner Seq', 'Sequence', [t1, t2], [edge], 'Package\\Outer Seq')
    const outer = makeContainer('{OUTER}', 'Outer Seq', 'Sequence', [inner], [], 'Package')
    const sibling = makeTask('{T3}', 'Finalize', 'ExecuteSql', 'Package')
    const outerEdge = makeConstraint('{C2}', outer.refId, sibling.refId)

    // Pre-translated SSDT absolute coords where 150x42 tasks are only 54px apart vertically (overlapping once expanded to 64px),
    // and casing differs slightly from DTS:refId.
    const ssdtLayout: SsisCanvasLayoutDto = {
      nodes: {
        'package\\outer seq': { x: 100, y: 80, width: 320, height: 220 },
        'package\\outer seq\\inner seq': { x: 120, y: 138, width: 220, height: 140 },
        'package\\outer seq\\inner seq\\extract a': { x: 136, y: 196, width: 150, height: 42 },
        'package\\outer seq\\inner seq\\transform b': { x: 136, y: 250, width: 150, height: 42 },
        'package\\finalize': { x: 100, y: 310, width: 150, height: 42 }
      },
      annotations: []
    }

    const scene = buildControlFlowScene([outer, sibling], [outerEdge], ssdtLayout)
    const placedOuter = scene.nodeById.get('{OUTER}')!
    const placedInner = scene.nodeById.get('{INNER}')!
    const placedT1 = scene.nodeById.get('{T1}')!
    const placedT2 = scene.nodeById.get('{T2}')!
    const placedT3 = scene.nodeById.get('{T3}')!

    // Child tasks inside Inner Seq must not overlap each other after expanding to 64px height
    expect(placedT2.y).toBeGreaterThanOrEqual(placedT1.y + placedT1.height)
    // Containers strictly enclose their children
    expect(placedInner.x).toBeLessThan(placedT1.x)
    expect(placedInner.y).toBeLessThan(placedT1.y)
    expect(placedInner.y + placedInner.height).toBeGreaterThan(placedT2.y + placedT2.height)
    expect(placedOuter.x).toBeLessThan(placedInner.x)
    expect(placedOuter.y + placedOuter.height).toBeGreaterThan(placedInner.y + placedInner.height)
    // Top-level sibling pushed cleanly below expanded Outer Seq without overlapping
    expect(placedT3.y).toBeGreaterThanOrEqual(placedOuter.y + placedOuter.height)
    // Constraints routed cleanly from final positions
    expect(scene.constraintById.get('{C1}')!.p0.y).toBe(placedT1.outputPort.y)
    expect(scene.constraintById.get('{C1}')!.p3.y).toBe(placedT2.inputPort.y)
  })

  it('keeps container-scoped SSDT annotations strictly inside expanded containers without colliding with children or arrows, and hides them when collapsed', () => {
    const t1 = makeTask('{T1}', 'Extract A', 'ExecuteSql', 'Package\\Outer Seq\\Inner Seq')
    const t2 = makeTask('{T2}', 'Transform B', 'DataFlow', 'Package\\Outer Seq\\Inner Seq')
    const edge = makeConstraint('{C1}', t1.refId, t2.refId)
    const inner = makeContainer('{INNER}', 'Inner Seq', 'Sequence', [t1, t2], [edge], 'Package\\Outer Seq')
    const outer = makeContainer('{OUTER}', 'Outer Seq', 'Sequence', [inner], [], 'Package')
    const after = makeTask('{T3}', 'Log Batch Completion', 'ExecuteSql', 'Package')
    const outerEdge = makeConstraint('{C2}', outer.refId, after.refId)

    // Annotation seeded inside Package\Outer Seq at y=240 (which collides once Inner Seq expands to fit Varia 64px cards).
    const ssdtLayout: SsisCanvasLayoutDto = {
      nodes: {
        'Package\\Outer Seq': { x: 40, y: 40, width: 320, height: 260 },
        'Package\\Outer Seq\\Inner Seq': { x: 64, y: 88, width: 220, height: 150 },
        'Package\\Outer Seq\\Inner Seq\\Extract A': { x: 80, y: 136, width: 150, height: 42 },
        'Package\\Outer Seq\\Inner Seq\\Transform B': { x: 80, y: 192, width: 150, height: 42 },
        'Package\\Log Batch Completion': { x: 40, y: 330, width: 180, height: 42 }
      },
      annotations: [
        {
          id: 'ann-outer',
          text: 'Container-scoped nightly ETL pipeline note',
          x: 64,
          y: 240,
          width: 240,
          height: 52,
          parentId: 'Package\\Outer Seq'
        }
      ]
    }

    const scene = buildControlFlowScene([outer, after], [outerEdge], ssdtLayout)
    const placedOuter = scene.nodeById.get('{OUTER}')!
    const placedInner = scene.nodeById.get('{INNER}')!
    const placedAfter = scene.nodeById.get('{T3}')!
    const ann = scene.annotations!.find(a => a.id === 'ann-outer')!

    expect(ann).toBeDefined()
    // Annotation shifted cleanly below expanded Inner Seq (no overlap!)
    expect(ann.y).toBeGreaterThanOrEqual(placedInner.y + placedInner.height + 14)
    // Outer Seq strictly encloses the annotation with bottom padding
    expect(ann.x).toBeGreaterThanOrEqual(placedOuter.x)
    expect(ann.x + ann.width).toBeLessThanOrEqual(placedOuter.x + placedOuter.width)
    expect(ann.y + ann.height).toBeLessThanOrEqual(placedOuter.y + placedOuter.height)
    // Following top-level task & arrow sit strictly below Outer Seq (never crossing the annotation!)
    expect(placedAfter.y).toBeGreaterThanOrEqual(placedOuter.y + placedOuter.height)
    const c2 = scene.constraintById.get('{C2}')!
    expect(c2.p0.y).toBe(placedOuter.y + placedOuter.height)
    expect(c2.p0.y).toBeGreaterThan(ann.y + ann.height)

    // When Outer Seq is collapsed, its scoped annotation is hidden
    const collapsedScene = buildControlFlowScene([outer, after], [outerEdge], ssdtLayout, 'Package', new Set(['{OUTER}']))
    expect(collapsedScene.annotations!.find(a => a.id === 'ann-outer')).toBeUndefined()
  })

  it('computes sibling names, ancestor containers, case-only renames, validation errors, and safe-margin auto-pan for inline rename', () => {
    const childA = makeTask('{C1}', 'Extract A', 'ExecuteSql', 'Package\\Outer Seq\\Inner Seq')
    const childB = makeTask('{C2}', 'Extract B', 'ExecuteSql', 'Package\\Outer Seq\\Inner Seq')
    const inner = makeContainer('{INNER}', 'Inner Seq', 'Sequence', [childA, childB], [], 'Package\\Outer Seq')
    const outer = makeContainer('{OUTER}', 'Outer Seq', 'Sequence', [inner], [], 'Package')
    const top = makeTask('{T1}', 'Extract A', 'ExecuteSql', 'Package')

    // Sibling scope is parent-specific and excludes the renaming node itself.
    expect([...findSiblingExecutableNames([outer, top], '{C1}')]).toEqual(['extract b'])
    expect([...findSiblingExecutableNames([outer, top], '{T1}')]).toEqual(['outer seq'])
    expect(findAncestorContainerIds([outer, top], '{C1}')).toEqual(['{OUTER}', '{INNER}'])
    expect(findAncestorContainerIds([outer, top], '{T1}')).toEqual([])

    // Live validation matches ControlFlowGraph rules: empty -> invalid chars -> duplicate sibling -> valid (including case-only).
    const siblings = findSiblingExecutableNames([outer, top], '{C1}')
    expect(validateCanvasInlineRename('   ', siblings)).toBe('Name cannot be empty.')
    expect(validateCanvasInlineRename('Bad\\Name', siblings)).toContain('SSIS path characters')
    expect(validateCanvasInlineRename('extract b', siblings)).toContain('already exists in this scope')
    expect(validateCanvasInlineRename('EXTRACT A', siblings)).toBeNull()

    // Case-only rename commits cleanly in ControlFlowGraph.
    const renamed = renameExecutable({ executables: [outer, top], precedenceConstraints: [], layout: emptyLayout }, '{T1}', 'EXTRACT A')
    expect(renamed.executables[1]!.objectName).toBe('EXTRACT A')
    expect(renamed.executables[1]!.refId).toBe('Package\\EXTRACT A')

    // Safe-margin minimal auto-pan: already visible node returns null; top-clipped under HUD nudges down; bottom-clipped nudges up.
    const vp = { width: 960, height: 600 }
    expect(computeSafeRenamePan({ x: 200, y: 120, width: 176, height: 22 }, { x: 0, y: 0, scale: 1 }, vp)).toBeNull()
    const topPan = computeSafeRenamePan({ x: 200, y: 12, width: 176, height: 22 }, { x: 0, y: 0, scale: 1 }, vp)
    expect(topPan).toEqual({ x: 0, y: 44, scale: 1 })
    const bottomPan = computeSafeRenamePan({ x: 200, y: 560, width: 176, height: 22 }, { x: 0, y: 0, scale: 1 }, vp)
    expect(bottomPan).toEqual({ x: 0, y: -34, scale: 1 })

    // Opt-in fitTopInset shifts zoom-to-fit vertically by topInset/2 on tall viewports (>180px), stays 0 by default, and skips short viewports (<=180px).
    const bounds = { x: 0, y: 0, width: 300, height: 200 }
    const defaultFit = computeFitCamera(bounds, 960, 600)
    const insetFit = computeFitCamera(bounds, 960, 600, { top: 48 })
    expect(insetFit.scale).toBe(defaultFit.scale)
    expect(insetFit.x).toBe(defaultFit.x)
    expect(insetFit.y - defaultFit.y).toBe(24)
    expect(computeFitCamera(bounds, 960, 160, { top: 48 })).toEqual(computeFitCamera(bounds, 960, 160))
  })
})
