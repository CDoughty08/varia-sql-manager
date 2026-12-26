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
import type { DeadlockGraph } from '../src/shared/deadlocks/schema'
import type { QueryStorePlanDto } from '../src/shared/query-store/schema'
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
