// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { PlanViewerProps } from '../src/renderer/src/plans/PlanViewer'

const viewers = vi.hoisted(() => ({ mounts: [] as string[], props: new Map<string, unknown>() }))
vi.mock('../src/renderer/src/plans/PlanViewer', async () => {
  const { createElement, useEffect } = await import('react')
  return { default: (props: PlanViewerProps) => {
    viewers.props.set(props.identity, props)
    useEffect(() => { viewers.mounts.push(props.identity) }, [props.identity])
    return createElement('section', { className: 'plan-viewer' }, props.identity)
  } }
})
import PlanStage, { type StagedPlan } from '../src/renderer/src/query-store/PlanStage'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); viewers.mounts.length = 0; viewers.props.clear() })
const plan = (key: string): StagedPlan => ({ key, sources: [] })

function stage() {
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  return {
    draw: (shown: StagedPlan | undefined, waiting = false) => act(async () => root.render(createElement(PlanStage, { plan: shown, waiting, viewer: {} }))),
    ready: (key: string) => act(async () => (viewers.props.get(key) as PlanViewerProps).onReady!()),
    pause: (key: string) => act(async () => { (viewers.props.get(key) as PlanViewerProps).onPause!() }),
    layers: () => [...host.querySelectorAll<HTMLElement>('.qs-plan-layer')].map(layer => `${layer.textContent}${layer.hasAttribute('inert') ? ' (previous)' : ''}`),
    text: () => host.textContent
  }
}

it('keeps the previous plan, out of reach, until the next one is drawn, and mounts each viewer once', async () => {
  const fx = stage()
  await fx.draw(undefined, true)
  expect(fx.text()).toContain('Loading execution plan…')
  await fx.draw(plan('a')); await fx.ready('a')
  await fx.draw(undefined, true)
  expect(fx.layers()).toEqual(['a (previous)'])
  expect(fx.text()).not.toContain('No plan XML')
  await fx.draw(plan('b'))
  expect(fx.layers()).toEqual(['a (previous)', 'b'])
  // Another choice before b was drawn: a still stands in.
  await fx.draw(plan('c'))
  expect(fx.layers()).toEqual(['a (previous)', 'c'])
  await fx.ready('c')
  expect(fx.layers()).toEqual(['c'])
  expect(viewers.mounts).toEqual(['a', 'b', 'c'])
})

it('says there is no plan only once nothing more can come, and forgets the previous one then', async () => {
  const fx = stage()
  await fx.draw(plan('a')); await fx.ready('a')
  await fx.draw(undefined, false)
  expect([fx.layers(), fx.text()]).toEqual([[], expect.stringContaining('No plan XML available')])
  await fx.draw(undefined, true)
  expect(fx.layers()).toEqual([])
})

it('starts a plan again that found no room beside the previous one', async () => {
  const fx = stage()
  await fx.draw(plan('a')); await fx.ready('a')
  await fx.draw(plan('b')); await fx.pause('b')
  expect(fx.layers()).toEqual(['b'])
  expect(viewers.mounts).toEqual(['a', 'b', 'b'])
  expect((viewers.props.get('b') as PlanViewerProps).onPause).toBeUndefined()
  // Nor does it stay paused when that happens to it again.
  await fx.draw(plan('a')); await fx.ready('a')
  await fx.draw(plan('b')); await fx.pause('b')
  expect(fx.layers()).toEqual(['b'])
  expect(viewers.mounts).toEqual(['a', 'b', 'b', 'a', 'b', 'b'])
})
