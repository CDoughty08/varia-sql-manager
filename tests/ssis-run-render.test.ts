// @vitest-environment happy-dom
import { act, createElement, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import SsisOperations from '../src/renderer/src/ssis/SsisOperations'
import type { FakeLiveHandle } from './fixtures/live-handle'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const cleanups: (() => void)[] = []
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose() })

function setup() {
  const f = workbenchFixture()
  f.api.push(readyBackend())
  f.connect(connectionInfo('source'))
  // Exercise the document and place subscriptions without mounting twenty message grids.
  f.api.executionSsis.mockResolvedValue({ ok: false, code: 'TIMEOUT', error: 'Timed out' })
  const host = document.createElement('div')
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); f.dispose() })
  const rendered = new Set<string>()
  const mount = async (ids: string[]) => {
    await act(async () => root.render(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: ids.map(id => createElement(Profiler, {
        key: id, id, onRender: () => { rendered.add(id) }, children: createElement(SsisOperations, { documentId: id })
      }))
    })))
  }
  return { ...f, host, mount, rendered }
}

it('shows the fixed owner in Operations and lets Focus run activate it', async () => {
  const { operations, documents, host, mount } = setup()
  const id = operations.openExecution('source', 11)
  await operations.openSelectedTab(id)
  const fixed = documents.active!.id
  expect(fixed).not.toBe(id)
  documents.activate(id)
  await mount([id])
  expect(host.textContent).toContain('This execution is open in its own tab.')
  const focus = [...host.querySelectorAll('button')].find(button => button.textContent === 'Focus run')
  expect(focus).toBeDefined()
  await act(async () => focus!.click())
  expect(documents.active?.id).toBe(fixed)
})

it('offers Refresh, the header\'s word, above operations whose read keeps failing', async () => {
  const { operations, live, host, mount } = setup()
  const id = operations.open('source', 'operations')
  await mount([id])
  const handle = live.handles.at(-1) as FakeLiveHandle
  await act(async () => handle.set({ status: 'live', probes: { 'ssis.operations.list': { state: 'failing', intervalMs: 2000, effectiveIntervalMs: 2000, error: { probe: 'ssis.operations.list', code: 'TIMEOUT', message: 'The catalog did not answer in time.', retryInMs: 1000, terminal: false } } } }))
  const banner = host.querySelector('.inline-error')!
  expect(banner.textContent).toContain('The catalog did not answer in time.')
  expect([...banner.querySelectorAll('button')].map(button => button.textContent)).toContain('Refresh')
  expect(banner.textContent).not.toContain('Retry')
})

it('limits renders to the changed document when patching a tab or refreshing its place', async () => {
  const { operations, ssisPlaces, mount, rendered } = setup()
  const ids = Array.from({ length: 20 }, (_, i) => operations.openRunTab('source', i + 1))
  const id = ids[4]!
  await mount(ids)
  expect(rendered.size).toBe(ids.length)
  rendered.clear()
  await act(async () => operations.setRunView(id, 'details'))
  expect([...rendered]).toEqual([id])
  rendered.clear()
  await act(async () => ssisPlaces.refresh(operations.place(id)!.key))
  expect([...rendered]).toEqual([id])
})
