// @vitest-environment happy-dom
// Drawings that the forced-colors rules of the style sheet cannot reach: each takes the system colors itself while forced
// colors are on, and the theme's again once they are off.
import { act, createElement, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { deadlockCanvasColors, deadlockSystemColors, type DeadlockCanvasColors } from '../src/renderer/src/deadlocks/DeadlockCanvas'
import DeadlockViewer from '../src/renderer/src/deadlocks/DeadlockViewer'
import QueryStoreChart from '../src/renderer/src/query-store/QueryStoreChart'
import ControlFlowCanvasView from '../src/renderer/src/ssis-studio/canvas/ControlFlowCanvasView'
import type { ControlFlowScene } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { ssisSystemColors, ssisThemeColors } from '../src/renderer/src/ssis-studio/canvas/canvas-colors'
import type { SsisCanvasColors } from '../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine'
import type { DeadlockGraph } from '../src/shared/deadlocks/schema'
import type { QueryStorePlanDto } from '../src/shared/query-store/schema'
import type { SsisExecutableDto, SsisPrecedenceConstraintDto } from '../src/shared/ssis-studio/graph'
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

it('draws an SSIS canvas in the system colors while forced colors are on, and names the outcomes that color told apart', async () => {
  const task = (name: string) => ({
    id: name, dtsId: name, refId: `Package\\${name}`, objectName: name, kind: 'ExecuteSql', creationName: 'Microsoft.ExecuteSQLTask', isContainer: false, disabled: false, delayValidation: false,
    hasDataFlow: false, dataFlowComponentCount: 0, executables: [], precedenceConstraints: [], eventHandlers: [], propertyExpressions: []
  }) as SsisExecutableDto
  const after = (value: SsisPrecedenceConstraintDto['value'], to: string) => ({
    id: value, dtsId: value, refId: `Package.PrecedenceConstraints[${value}]`, objectName: value, fromId: 'Load', toId: to, fromRefId: 'Package\\Load', toRefId: `Package\\${to}`, value, evalOp: 'Constraint', logicalAnd: true, disabled: false
  }) as SsisPrecedenceConstraintDto
  const theme = { subscribe: () => () => {}, getSnapshot: () => state }, state = { active: dark }, none = new Set<string>(), nothing = () => {}
  draw(createElement(WorkbenchProvider, {
    workbench: { platform: 'win32', gestures: { mod: 'Ctrl', isMod: () => false }, theme, menuTargets: { register: () => nothing } } as unknown as Workbench,
    children: createElement(ControlFlowCanvasView, {
      packageId: 'p', scopeKey: 'Package', executables: ['Load', 'Next', 'Report', 'Clean'].map(task), precedenceConstraints: [after('Success', 'Next'), after('Failure', 'Report'), after('Completion', 'Clean')],
      layout: { nodes: {}, annotations: [] }, selectedNodes: none, selectedConstraints: none, interactionMode: 'select', showMinimap: false, active: true, onInteractionModeChange: nothing, onSelectNodes: nothing,
      onSelectConstraint: nothing, onToggleContainerCollapse: nothing, onCommitDrag: nothing, onConnect: nothing, onDropToolboxItem: nothing, onDoubleClickNode: nothing, onDoubleClickConstraint: nothing, onViewportChanged: nothing
    })
  }))
  // The canvas opens once its host is laid out.
  await act(async () => {})
  const words = () => Object.fromEntries((ssis.scene as ControlFlowScene).constraints.map(({ constraint, badgeText }) => [constraint.value, badgeText]))
  expect(ssis.colors).toEqual(ssisThemeColors(dark))
  expect(words()).toEqual({ Success: '', Failure: '', Completion: '' })
  force(true)
  expect(ssis.colors).toEqual(ssisSystemColors(system))
  expect(words()).toEqual({ Success: '', Failure: 'Failure', Completion: 'Completion' })
  force(false)
  expect(ssis.colors).toEqual(ssisThemeColors(dark))
  expect(words()).toEqual({ Success: '', Failure: '', Completion: '' })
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
