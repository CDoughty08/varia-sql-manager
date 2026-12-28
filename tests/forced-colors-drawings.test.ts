// @vitest-environment happy-dom
// Drawings that the forced-colors rules of the style sheet cannot reach: each takes the system colors itself while forced
// colors are on, and the theme's again once they are off.
import { act, createElement, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { windows } from '../src/renderer/src/core/windows'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { deadlockCanvasColors, deadlockSystemColors, type DeadlockCanvasColors } from '../src/renderer/src/deadlocks/DeadlockCanvas'
import DeadlockViewer from '../src/renderer/src/deadlocks/DeadlockViewer'
import QueryStoreChart from '../src/renderer/src/query-store/QueryStoreChart'
import SemanticDiffView from '../src/renderer/src/ssis-studio/SemanticDiffView'
import ControlFlowCanvasView from '../src/renderer/src/ssis-studio/canvas/ControlFlowCanvasView'
import { buildControlFlowScene, type ControlFlowScene } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import Minimap from '../src/renderer/src/ssis-studio/canvas/Minimap'
import { ssisSystemColors, ssisThemeColors } from '../src/renderer/src/ssis-studio/canvas/canvas-colors'
import type { SsisCanvasColors } from '../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine'
import type { DeadlockGraph } from '../src/shared/deadlocks/schema'
import type { QueryStorePlanDto } from '../src/shared/query-store/schema'
import type { SsisSemanticDiffResultDto } from '../src/shared/ssis-studio/diff'
import type { SsisExecutableDto, SsisPrecedenceConstraintDto } from '../src/shared/ssis-studio/graph'
import { emptySsisWorkspace } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { resolveBuiltin } from '../src/shared/theme/resolve'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const canvas = vi.hoisted(() => ({ colors: undefined as unknown }))
vi.mock('../src/renderer/src/deadlocks/DeadlockCanvas', async load => ({
  ...await load<typeof import('../src/renderer/src/deadlocks/DeadlockCanvas')>(),
  DeadlockCanvas: class {
    constructor({ colors }: { readonly colors: DeadlockCanvasColors }) { canvas.colors = colors }
    setColors(colors: DeadlockCanvasColors) { canvas.colors = colors }
    setData() {}
    select() {}
    dispose() {}
  }
}))

const ssis = vi.hoisted(() => ({ colors: undefined as unknown, scene: undefined as unknown }))
vi.mock('../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine', () => ({
  SsisCanvasEngine: class {
    constructor({ colors, scene }: { readonly colors: SsisCanvasColors; readonly scene: ControlFlowScene }) { ssis.colors = colors; ssis.scene = scene }
    colors(colors: SsisCanvasColors) { ssis.colors = colors }
    update(scene: ControlFlowScene) { ssis.scene = scene }
    isReady() { return true }
    getCamera() { return { x: 0, y: 0, scale: 1 } }
    getViewportSize() { return { width: 960, height: 600 } }
    getViewportCenterWorld() { return { x: 0, y: 0 } }
    setCamera() {}
    updateDataFlow() {}
    setRunActive() {}
    zoomToFit() {}
    syncSurface() {}
    dispose() {}
  }
}))

const dark = resolveBuiltin('dark')
const system = { text: 'rgb(1, 1, 1)', canvas: 'rgb(2, 2, 2)', gray: 'rgb(3, 3, 3)', highlight: 'rgb(4, 4, 4)' }
const listeners = new Set<() => void>()
let forced = false, cleanup = () => {}

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return query === '(forced-colors: active)' && forced },
    addEventListener: (_: string, listener: () => void) => { listeners.add(listener) },
    removeEventListener: (_: string, listener: () => void) => { listeners.delete(listener) }
  }))
  const style = document.createElement('style')
  style.textContent = `.live-chart-system { color: ${system.text}; background-color: ${system.canvas}; border-top-color: ${system.gray}; outline-color: ${system.highlight}; }`
  document.head.append(style)
})
afterEach(() => { cleanup(); cleanup = () => {}; forced = false; document.head.replaceChildren(); vi.unstubAllGlobals() })

function force(on: boolean) { forced = on; act(() => { for (const listener of [...listeners]) listener() }) }
function draw(element: ReactElement) {
  const host = document.createElement('div'), root = createRoot(host)
  document.body.append(host)
  const render = (next: ReactElement) => act(() => { root.render(next) })
  render(element)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }
  return { host, render }
}

const process = { id: 'p1', spid: 54, isVictim: true, frames: [], inputBuffer: '' } as unknown as DeadlockGraph['processes'][number]
const graph = (processes: DeadlockGraph['processes']) => ({ processes, resources: [], edges: [], notices: [] }) as unknown as DeadlockGraph
const viewer = (processes: DeadlockGraph['processes']) => createElement(DeadlockViewer, { graph: graph(processes) })

it('draws the deadlock graph in the system colors while forced colors are on', () => {
  draw(viewer([process]))
  expect(canvas.colors).toEqual(deadlockCanvasColors(dark.colors))
  force(true)
  expect(canvas.colors).toEqual(deadlockSystemColors(system))
  force(false)
  expect(canvas.colors).toEqual(deadlockCanvasColors(dark.colors))
})

it('draws a deadlock chosen after an empty one in the system colors too', () => {
  forced = true
  const { host, render } = draw(viewer([]))
  expect(host.textContent).toContain('Empty deadlock graph')
  render(viewer([process]))
  expect(canvas.colors).toEqual(deadlockSystemColors(system))
})

it('keys the Query Store chart\'s plans by the dashes of its lines while forced colors are on', () => {
  const plan = (planId: number) => ({ planId, isForcedPlan: false, executions: 1, avgDurationMs: 1 }) as QueryStorePlanDto
  const theme = { subscribe: () => () => {}, getSnapshot: () => state }, state = { active: dark }
  const { host } = draw(createElement(WorkbenchProvider, {
    workbench: { theme } as unknown as Workbench,
    children: createElement(QueryStoreChart, { plans: [plan(1), plan(2)], intervals: [], metric: 'duration', onSelectPlan: () => {} })
  }))
  const keys = () => ({ colors: host.querySelectorAll('.qs-legend-swatch').length, dashes: [...host.querySelectorAll('.live-chart-swatch line')].map(line => line.getAttribute('stroke-dasharray')) })
  expect(keys()).toEqual({ colors: 2, dashes: [] })
  force(true)
  expect(keys().colors).toBe(0)
  expect(new Set(keys().dashes).size).toBe(2)
  force(false)
  expect(keys()).toEqual({ colors: 2, dashes: [] })
})

it('takes the colors of another contrast theme once a window of Varia has the focus again, a popped-out one too', () => {
  forced = true
  draw(viewer([process]))
  const popout = new EventTarget(), registered = windows.add(Object.assign(popout, { closed: false, document: { hasFocus: () => false } }) as unknown as Window)
  try {
    for (const [target, highlight] of [[window, 'rgb(5, 5, 5)'], [popout, 'rgb(6, 6, 6)']] as const) {
      document.head.querySelector('style')!.textContent = `.live-chart-system { color: ${system.text}; background-color: ${system.canvas}; border-top-color: ${system.gray}; outline-color: ${highlight}; }`
      act(() => { target.dispatchEvent(new Event('focus')) })
      expect(canvas.colors).toEqual(deadlockSystemColors({ ...system, highlight }))
    }
  } finally { registered.dispose() }
})

const task = (name: string, disabled = false) => ({
  id: name, dtsId: name, refId: `Package\\${name}`, objectName: name, kind: 'ExecuteSql', creationName: 'Microsoft.ExecuteSQLTask', isContainer: false, disabled, delayValidation: false,
  hasDataFlow: false, dataFlowComponentCount: 0, executables: [], precedenceConstraints: [], eventHandlers: [], propertyExpressions: []
}) as SsisExecutableDto
const words = () => Object.fromEntries((ssis.scene as ControlFlowScene).constraints.map(({ constraint, badgeText }) => [constraint.value, badgeText]))

it('draws an SSIS canvas in the system colors while forced colors are on, and names the outcomes that color told apart', async () => {
  const after = (value: SsisPrecedenceConstraintDto['value'], to: string) => ({
    id: value, dtsId: value, refId: `Package.PrecedenceConstraints[${value}]`, objectName: value, fromId: 'Load', toId: to, fromRefId: 'Package\\Load', toRefId: `Package\\${to}`, value, evalOp: 'Constraint', logicalAnd: true, disabled: false
  }) as SsisPrecedenceConstraintDto
  const theme = { subscribe: () => () => {}, getSnapshot: () => state }, state = { active: dark }, none = new Set<string>(), nothing = () => {}
  draw(createElement(WorkbenchProvider, {
    workbench: { platform: 'win32', gestures: { mod: 'Ctrl', isMod: () => false }, theme, menuTargets: { register: () => nothing } } as unknown as Workbench,
    children: createElement(ControlFlowCanvasView, {
      packageId: 'p', scopeKey: 'Package', executables: ['Load', 'Next', 'Report', 'Clean'].map(name => task(name)), precedenceConstraints: [after('Success', 'Next'), after('Failure', 'Report'), after('Completion', 'Clean')],
      layout: { nodes: {}, annotations: [] }, selectedNodes: none, selectedConstraints: none, interactionMode: 'select', showMinimap: false, active: true, onInteractionModeChange: nothing, onSelectNodes: nothing,
      onSelectConstraint: nothing, onToggleContainerCollapse: nothing, onCommitDrag: nothing, onConnect: nothing, onDropToolboxItem: nothing, onDoubleClickNode: nothing, onDoubleClickConstraint: nothing, onViewportChanged: nothing
    })
  }))
  // The canvas opens once its host is laid out.
  await act(async () => {})
  expect(ssis.colors).toEqual(ssisThemeColors(dark))
  expect(words()).toEqual({ Success: '', Failure: '', Completion: '' })
  force(true)
  expect(ssis.colors).toEqual(ssisSystemColors(system))
  expect(words()).toEqual({ Success: '', Failure: 'Failure', Completion: 'Completion' })
  force(false)
  expect(ssis.colors).toEqual(ssisThemeColors(dark))
  expect(words()).toEqual({ Success: '', Failure: '', Completion: '' })
})

it('draws the package comparison in the system colors while forced colors are on, and names the outcomes there too', async () => {
  const node = (id: string) => ({ id, name: id, kind: 'ExecuteSQL', creationName: 'SQL', isContainer: false, parentId: null, disabled: false, diffStatus: 'unchanged' })
  const edge = (value: string, toId: string) => ({ id: value, fromId: 'Load', toId, value, evalOp: 'Constraint', logicalAnd: true, diffStatus: 'unchanged' })
  const result = {
    hasChanges: false, addedCount: 0, modifiedCount: 0, removedCount: 0, relativePath: 'Load.dtsx', beforeLabel: 'HEAD', afterLabel: 'Working Tree', items: [], dataFlowCanvases: [], codeDocument: null,
    controlFlowCanvas: { nodes: ['Load', 'Next', 'Report', 'Clean'].map(node), edges: [edge('Success', 'Next'), edge('Failure', 'Report'), edge('Completion', 'Clean')], overlays: {} }
  } as unknown as SsisSemanticDiffResultDto
  ssis.colors = ssis.scene = undefined
  draw(createElement(SemanticDiffView, {
    workspace: { ...emptySsisWorkspace(), kind: 'project', name: 'Orders', trusted: true },
    initialContext: { isGitRepo: true, trusted: true, gitAvailable: true, ghAvailable: false, refs: [], remotes: [], changedFiles: [] }, initialResult: result
  }))
  await vi.waitFor(async () => { await act(async () => {}); expect(ssis.scene).toBeDefined() })
  expect(ssis.colors).toEqual(ssisThemeColors(dark))
  expect(words()).toEqual({ Success: '', Failure: '', Completion: '' })
  force(true)
  expect(ssis.colors).toEqual(ssisSystemColors(system))
  expect(words()).toEqual({ Success: '', Failure: 'Failure', Completion: 'Completion' })
  force(false)
  expect(ssis.colors).toEqual(ssisThemeColors(dark))
  expect(words()).toEqual({ Success: '', Failure: '', Completion: '' })
})

it('fills only the selected task of the SSIS minimap with the selection\'s color, also a disabled one, and a disabled one beside it with the gray', () => {
  const fills: [string, number][] = []
  const nothing = () => {}, context = {
    fillStyle: '', strokeStyle: '', globalAlpha: 1, lineWidth: 1,
    save: nothing, restore: nothing, scale: nothing, clearRect: nothing, strokeRect: nothing, beginPath: nothing, moveTo: nothing, lineTo: nothing, bezierCurveTo: nothing, stroke: nothing, setLineDash: nothing,
    fillRect() { fills.push([context.fillStyle, context.globalAlpha]) }
  }
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as null)
  try {
    // A Data Flow task is one that the theme gives its accent or another color of its own.
    const tasks = [task('Chosen', true), task('Off', true), task('On'), { ...task('Flow'), kind: 'DataFlow' } as SsisExecutableDto]
    draw(createElement(Minimap, { scene: buildControlFlowScene(tasks, [], { nodes: {}, annotations: [] }), selectedNodes: new Set(['Chosen']), colors: ssisSystemColors(system), onNavigate: nothing }))
    // The background comes first and the frame of the visible part last.
    expect(fills.slice(1, 1 + tasks.length)).toEqual([[system.highlight, 0.85], [system.gray, 0.85], [system.text, 0.85], [system.text, 0.85]])
    expect(fills[0][0]).toBe(system.canvas)
  } finally { getContext.mockRestore() }
})

it('gives an SSIS canvas only system colors: text on the background, the selection alone in the selection\'s, a disabled part in the gray', () => {
  const { isDark, faded, ...colors } = ssisSystemColors(system)
  expect(isDark).toBe(false)
  expect(ssisSystemColors({ ...system, text: 'rgb(255, 255, 255)', canvas: 'rgb(0, 0, 0)' }).isDark).toBe(true)
  const named = (color: string) => Object.entries(colors).filter(([, value]) => value === color).map(([name]) => name).sort()
  expect(named(system.canvas)).toEqual(['accentSurface', 'canvas', 'card', 'cardHeader', 'containerBg', 'overlay', 'selection'])
  expect([named(system.highlight), named(system.gray)]).toEqual([['accent'], ['dots']])
  expect(named(system.text)).toHaveLength(Object.keys(colors).length - 9)
  expect([faded!.text, faded!.border, faded!.error, faded!.card]).toEqual([system.gray, system.gray, system.gray, system.canvas])
})
