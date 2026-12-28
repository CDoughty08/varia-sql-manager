// @vitest-environment happy-dom
// The output's own signs of a run wait as the Query Bar's do (useRunLook): its status line and its tools go from one
// outcome to the next when a query is over at once.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { QueryResult } from '../src/shared/contracts'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import OutputPane from '../src/renderer/src/results/OutputPane'
import { deferred } from './fixtures/documents'
import { descriptor } from './fixtures/results'
import { connectionInfo, connectionOptions, queryOutput, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(clean => clean())
  document.body.replaceChildren()
  vi.useRealTimers()
})

async function output() {
  vi.useFakeTimers()
  const f = workbenchFixture(), none = { entries: [] }
  cleanups.push(f.dispose)
  f.connections.add(connectionInfo('server-a'), connectionOptions)
  const tab = f.documents.create('query.sql', 'SELECT 1', 'master', 'server-a')
  cleanups.push(f.output.mount(tab.id, document))
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  cleanups.push(() => act(() => root.unmount()))
  const workbench = { ...f, retainedPlans: { subscribe: () => () => {}, getSnapshot: () => none } } as unknown as Workbench
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  /** Starts a run; what it returns ends it with one result of `rows` rows. */
  const start = async () => {
    const answer = deferred<{ ok: true; value: QueryResult }>()
    f.api.execute.mockReturnValueOnce(answer.promise)
    let run!: Promise<unknown>
    await act(async () => { run = f.queries.execute(tab.id) })
    return (rows: number) => act(async () => {
      answer.resolve({ ok: true, value: { ...queryOutput, resultSets: [descriptor(rows, { rowsRead: rows, rowsStored: rows, rowsAvailable: rows })] } })
      await vi.advanceTimersByTimeAsync(0)
      await run
    })
  }
  const line = () => host.querySelector<HTMLElement>('.run-status')!
  const said = () => [line().querySelector('.run-outcome')?.textContent, line().querySelector('.run-fact')?.textContent, line().dataset.tone]
  const tools = () => host.querySelector<HTMLElement>('.results-toolbar')!
  const draw = () => act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(OutputPane, { tabId: tab.id, name: tab.name, axis: 'below', cross: false, activate: () => {} }) })) })
  return { ...f, tab, host, draw, pass, start, line, said, tools }
}

describe('the output while a query only just runs', () => {
  it('keeps its last outcome and does not gray its tools for a query that is over at once', async () => {
    const { draw, pass, start, line, said, tools } = await output()
    await (await start())(3)
    await draw()
    expect(said()).toEqual(['Completed', ' · 3 rows', 'success'])
    const end = await start()
    expect(line().dataset.status).toBe('running')
    expect(said()).toEqual(['Completed', ' · 3 rows', 'success'])
    // The tools refuse input at once, and gray only with the line (styles.css).
    expect([tools().dataset.runStarting, tools().querySelector<HTMLInputElement>('.results-search input')!.readOnly, tools().querySelector<HTMLButtonElement>('.results-choice-trigger')!.disabled]).toEqual(['', true, true])
    await pass(299)
    expect(said()).toEqual(['Completed', ' · 3 rows', 'success'])
    await end(5)
    expect(said()).toEqual(['Completed', ' · 5 rows', 'success'])
    expect([tools().dataset.runStarting, line().dataset.runStarting]).toEqual([undefined, undefined])
  })

  it('says that a longer one runs, and its cancel at once', async () => {
    const { api, queries, tab, draw, pass, start, said, line, tools } = await output()
    await (await start())(3)
    await draw()
    const end = await start()
    await pass(300)
    expect(said()).toEqual(['Executing', ' · 0 rows', 'running'])
    expect([tools().dataset.runStarting, line().dataset.runStarting]).toEqual([undefined, undefined])
    await end(4)
    await start()
    expect(said()[0]).toBe('Completed')
    api.cancel.mockResolvedValueOnce({ ok: true, value: { cancelled: true } } as never)
    await act(async () => { void queries.cancel(tab.id) })
    expect(said()).toEqual(['Canceling…', ' · 0 rows', 'running'])
  })

  it('counts the seconds from the start of the run, not from when it is first seen', async () => {
    const { queries, tab, draw, pass, start, line } = await output()
    await start()
    await draw()
    const seconds = () => [...line().querySelectorAll('.run-fact')].at(-1)?.textContent
    const taken = () => Date.now() - queries.getSnapshot()[tab.id]!.running!.startedAt
    await pass(300)
    expect(seconds()).toBe(' · 00:00:00')
    await pass(1000 - taken())
    expect(seconds()).toBe(' · 00:00:01')
    await pass(1000)
    expect(seconds()).toBe(' · 00:00:02')
  })

  it('keeps its last outcome also for a query that is over at once after a prompt or its checks', async () => {
    const { queries, draw, pass, start, said, tools } = await output()
    await (await start())(3)
    await draw()
    const gate = deferred<{ allowed: true }>()
    queries.setSafetyGate(() => gate.promise)
    const end = await start()
    await pass(5_000)
    // Nothing was sent: the tools still work, and nothing holds their look back.
    expect([tools().dataset.runStarting, said()[0]]).toEqual([undefined, 'Completed'])
    await act(async () => { gate.resolve({ allowed: true }); await vi.advanceTimersByTimeAsync(0) })
    expect([tools().dataset.runStarting, tools().querySelector<HTMLButtonElement>('.results-choice-trigger')!.disabled]).toEqual(['', true])
    await pass(299)
    expect(said()).toEqual(['Completed', ' · 3 rows', 'success'])
    await end(5)
    expect(said()).toEqual(['Completed', ' · 5 rows', 'success'])
  })

  it('is blank until a first run is seen running', async () => {
    const { draw, pass, start, said } = await output()
    await start()
    await draw()
    expect(said()).toEqual([undefined, undefined, undefined])
    await pass(300)
    expect(said()[0]).toBe('Executing')
  })
})
