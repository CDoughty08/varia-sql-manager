import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import AgentRun from '../src/renderer/src/agent/AgentRun'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { agentLimits } from '../src/shared/agent/catalog'
import { agentHistoryProbe as probe, historyRunKeyText } from '../src/shared/agent/history'
import { fixedJobHistoryArgs, ssisExecutionId } from '../src/shared/agent/job-history'
import { liveProbes } from '../src/shared/live/catalog'
import type { LiveTable } from '../src/renderer/src/live/LiveService'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'
import type { FakeLiveHandle } from './fixtures/live-handle'

const job = 'f9ed485b-52da-4147-a535-f2a6894ddc34'
const other = 'abf3841b-9a83-4ca8-8b8e-3e7bcc366eda'
const key = (instance: number) => ({ job, instance })
const name = 'Nightly load'
const date = '2026-11-20 02:30:00'
const clip = 'a'.repeat(agentLimits.gridMessageChars - 1) + '…'
const full = clip.slice(0, -1) + 'beyond the clipped text'
const settle = () => new Promise<void>(resolve => setImmediate(resolve))
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

type Row = Record<string, string>
function run(instance: number, count: number, running = false): Row {
  return {
    runJobId: job, runJob: name, runKey: historyRunKeyText(key(instance)), runDate: date, runSteps: String(count),
    runOutcome: running ? 'In progress' : 'Succeeded', runTone: running ? 'running' : '', runDuration: running ? '' : '00:00:10'
  }
}
function step(owner: number, instance: number, stepId: number, patch: Row = {}): Row {
  return {
    stepInstance: String(instance), stepJobId: job, stepRunKey: historyRunKeyText(key(owner)), stepId: String(stepId),
    stepName: stepId ? 'Load' : '(Job outcome)', stepStarted: date, stepOutcome: 'Succeeded', stepMessage: 'ok', ...patch
  }
}
function table(index: number, rows: Row[], revision: number, truncated: boolean): LiveTable {
  const columns = liveProbes[probe].tables![index].columns.map(column => column.id)
  const text = rows.flatMap(row => columns.map(column => row[column] ?? ''))
  return {
    probe, index, revision, mode: 'snapshot',
    descriptor: { resultId: crypto.randomUUID(), generation: 1, rowsAvailable: rows.length, truncated },
    handle: { getWindow: async () => ({ count: rows.length, text }) }
  } as unknown as LiveTable
}
function opened(instance = 40, selected?: number) {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('c1'))
  fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
  const { agentRuns } = fixture
  const id = agentRuns.open('c1', key(instance), name, selected)
  const handles = () => (fixture.live.handles as FakeLiveHandle[]).filter(handle => handle.spec.source === 'agent.history')
  const current = () => handles().at(-1)!
  let seq = 0
  function deliver(head: Row[], members: Row[], options: { cut?: number; omit?: number; target?: FakeLiveHandle; gate?: Promise<void>; partial?: boolean } = {}) {
    const handle = options.target ?? current()
    const revision = ++seq
    const tables = [0, 1, 3].filter(index => options.omit !== index).map(index => {
      const rows = index === 0 ? head : index === 1 ? members : [{ usualStep: '0', usualSeconds: '60', usualRuns: '5' }]
      const value = table(index, rows, revision, index === options.cut)
      if (index === 1 && (options.gate || options.partial)) {
        const get = value.handle.getWindow
        vi.spyOn(value.handle, 'getWindow').mockImplementation(async (...args) => {
          await options.gate
          const page = await get(...args)
          return options.partial ? { ...page, flags: new Uint8Array([8]) } : page
        })
      }
      handle.tables.set(`${probe}:${index}`, value)
      return { table: index, revision, descriptor: value.descriptor }
    })
    handle.deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [{ probe, costMs: 1, effectiveIntervalMs: 15000, tables }] })
    return settle()
  }
  const markup = () => renderToStaticMarkup(createElement(WorkbenchProvider, {
    workbench: fixture as unknown as Workbench, children: createElement(AgentRun, { documentId: id })
  }))
  return { ...fixture, id, handles, current, deliver, markup, state: () => agentRuns.get(id)! }
}

describe('a fixed SQL Server Agent run', () => {
  it('keeps step and outcome aliases after promotion, drops final handles and never follows the next run', async () => {
    const { id, agentRuns, documents, state, deliver, current, handles } = opened()
    const handle = current()
    expect(handle.spec.args).toEqual(fixedJobHistoryArgs(key(40)))
    expect(agentRuns.open('c1', { job: job.toUpperCase(), instance: 40 }, name)).toBe(id)
    expect(handles()).toHaveLength(1)
    await deliver([run(40, 1, true)], [step(40, 40, 1)])
    expect(state()).toMatchObject({ status: 'running', run: key(40), selected: 40 })
    await deliver([run(42, 2)], [step(42, 40, 1), step(42, 41, 2), step(42, 42, 0)])
    expect(state()).toMatchObject({ status: 'finished', run: key(42), selected: 40, detail: { usual: { job: 60 } } })
    expect(handle.disposed).toBe(true)
    expect(documents.get(id)?.name).toContain('#42')
    expect(agentRuns.open('c1', key(42), name)).toBe(id)
    expect(agentRuns.find('c1', key(40))?.id).toBe(id)
    expect(agentRuns.find('c1', key(43))).toBeUndefined()
    agentRuns.refresh(id)
    expect(current().spec.args).toEqual(fixedJobHistoryArgs(key(40)))
    await deliver([run(43, 1)], [step(43, 40, 1), step(43, 43, 0)])
    expect(state()).toMatchObject({ status: 'unavailable', run: key(42) })
    expect(state().detail).toBeUndefined()
  })

  it('does not substitute another step when history no longer includes the chosen step', async () => {
    const { state, deliver } = opened(44, 42)
    await deliver([run(44, 1)], [step(44, 43, 2), step(44, 44, 0)])
    expect(state().status).toBe('unavailable')
    expect(state().message).toBeUndefined()
  })

  it('keeps the chosen step when opening a run, then respects the existing tab on a repeat open', async () => {
    const { id, agentRuns, state, deliver, documents } = opened(44, 42)
    await deliver([run(44, 2)], [
      step(44, 42, 1), step(44, 43, 2, { stepTone: 'error', stepOutcome: 'Failed' }), step(44, 44, 0)
    ])
    expect(state().selected).toBe(42)
    expect(agentRuns.open('c1', key(44), name, 43)).toBe(id)
    expect(state().selected).toBe(42)
    expect(documents.get(id)?.name).toContain(state().detail!.run.started)
  })

  it('opens an outcome-only row by its own key and renders the failed step of a different run independently', async () => {
    const { id, agentRuns, state, deliver, documents } = opened()
    await deliver([run(40, 0)], [step(40, 40, 0)])
    expect(state()).toMatchObject({ status: 'finished', selected: 40, message: { text: 'ok' } })
    const next = agentRuns.open('c1', key(44), name)
    expect(next).not.toBe(id)
    expect(state().detail).toBeUndefined()
    await deliver([{ ...run(44, 2), runOutcome: 'Failed', runTone: 'error' }], [
      step(44, 42, 1), step(44, 43, 2, { stepTone: 'error', stepOutcome: 'Failed', stepMessage: 'failed' }),
      step(44, 44, 0, { stepTone: 'error', stepOutcome: 'Failed' })
    ])
    expect(agentRuns.get(next)).toMatchObject({ status: 'finished', selected: 43, message: { text: 'failed' } })
    documents.activate(id)
    expect(state().status).toBe('loading')
    expect(state().selected).toBe(40)
  })

  it('retains an existing destination on collision, exposes Focus run and preserves aliases when the source closes', async () => {
    const { id, agentRuns, documents, state, deliver } = opened()
    const destination = agentRuns.open('c1', key(41), name)
    documents.activate(id)
    await deliver([run(41, 1)], [step(41, 40, 1), step(41, 41, 0)])
    expect(state()).toMatchObject({ status: 'duplicate', ownerId: destination })
    expect(documents.getSnapshot().activeId).toBe(id)
    agentRuns.focusRun(id)
    expect(documents.getSnapshot().activeId).toBe(destination)
    await documents.close(id)
    expect(agentRuns.open('c1', key(40), name)).toBe(destination)
  })

  it('follows both visible groups and drops only the group hidden by maximization', async () => {
    const { id, agentRuns, editorGroups, state, deliver, current } = opened()
    const right = agentRuns.open('c1', key(44), name)
    const second = current()
    const split = (hidden: boolean) => editorGroups.update({
      activeGroup: 'two', groups: [
        { id: 'one', documents: [id], active: id, hidden }, { id: 'two', documents: [right], active: right }
      ]
    })
    split(false)
    const first = current()
    expect(first).not.toBe(second)
    expect(first.owner.visible()).toBe(true)
    expect(second.owner.visible()).toBe(true)
    await deliver([run(40, 1, true)], [step(40, 40, 1)], { target: first })
    await deliver([run(44, 1, true)], [step(44, 44, 1)], { target: second })
    expect(state().detail?.run.key).toEqual(key(40))
    expect(agentRuns.get(right)?.detail?.run.key).toEqual(key(44))
    split(true)
    expect(first.disposed).toBe(true)
    expect(second.disposed).toBe(false)
    expect(state().detail).toBeUndefined()
    split(false)
    expect(current().spec.args).toEqual(fixedJobHistoryArgs(key(40)))
    expect(second.disposed).toBe(false)
  })

  it('keeps run details read only and offers Refresh and View Activity when the live budget is exhausted', async () => {
    const { id, agentRuns, state, markup, deliver, current, jobActivity } = opened()
    await deliver([run(40, 1, true)], [step(40, 40, 1, { stepMessage: 'Data loaded' })])
    const rendered = markup()
    expect(rendered).toContain('Run #40')
    expect(rendered).toContain('Data loaded')
    expect(rendered).toContain('Pause')
    expect(rendered).not.toMatch(/Stop Job|Start Job|>Stop</)
    current().deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [], errors: [
      { probe, code: 'BUDGET', message: 'Memory budget reached.', retryInMs: 1000, terminal: false, tables: [1] }
    ] })
    expect(current().disposed).toBe(true)
    expect(state().status).toBe('unavailable')
    expect(markup()).toContain('Memory budget reached.')
    expect(markup()).toContain('View Activity')
    const view = vi.spyOn(jobActivity, 'viewRunActivity').mockReturnValue('activity')
    agentRuns.viewActivity(id)
    expect(view).toHaveBeenCalledWith('c1', job, name)
    agentRuns.refresh(id)
    expect(current().disposed).toBe(false)
    expect(current().spec.args).toEqual(fixedJobHistoryArgs(key(40)))
    current().set({ probes: { [probe]: { state: 'stale', effectiveIntervalMs: 15000, intervalMs: 15000 } } })
    expect(state().status).toBe('unavailable')
    expect(markup()).toContain('Refresh')
  })

  it('says Disconnected as a chip that opens Reconnect once its server is gone', async () => {
    const { markup, deliver, connections } = opened()
    await deliver([run(40, 1)], [step(40, 40, 1, { stepMessage: 'Data loaded' })])
    const chip = /<button[^>]*state-chip-trigger[^>]*>.*?Disconnected/
    expect(markup()).not.toMatch(chip)
    connections.markLostBefore(2)
    expect(markup()).toMatch(chip)
    expect(markup()).toContain('Reconnect to read this run')
  })

  it('isolates the same identity on other targets and stops on connection loss', async () => {
    const { id, agentRuns, connect, connections, current } = opened()
    connect(connectionInfo('c2'))
    const second = agentRuns.open('c2', key(40), name)
    expect(second).not.toBe(id)
    expect(agentRuns.find('c1', key(40))?.id).toBe(id)
    expect(agentRuns.find('c2', key(40))?.id).toBe(second)
    const handle = current()
    connections.markLostBefore(2)
    expect(handle.disposed).toBe(true)
    expect(agentRuns.get(second)?.status).toBe('disconnected')
    expect(agentRuns.find('c2', key(40))).toBeUndefined()
    expect(() => agentRuns.open('c2', key(40), name)).toThrow()
  })

  it('releases hidden, paused and closed views and reacquires only on resume or reveal', async () => {
    const { id, agentRuns, state, documents, deliver, current, handles } = opened()
    const first = current()
    await deliver([run(40, 1, true)], [step(40, 40, 1)])
    agentRuns.togglePause(id)
    expect(first.disposed).toBe(true)
    expect(state().status).toBe('paused')
    agentRuns.refresh(id)
    expect(handles()).toHaveLength(1)
    agentRuns.togglePause(id)
    expect(handles()).toHaveLength(2)
    const second = current()
    documents.newQuery()
    expect(second.disposed).toBe(true)
    expect(state().detail).toBeUndefined()
    documents.activate(id)
    expect(current().spec.args).toEqual(fixedJobHistoryArgs(key(40)))
    expect(current().disposed).toBe(false)
    await documents.close(id)
    expect(current().disposed).toBe(true)
    expect(agentRuns.get(id)).toBeUndefined()
  })

  it.each([
    ['no history', [], []],
    ['deleted sentinel', [run(0, 0)], [step(0, 0, 0)]],
    ['missing original step', [run(41, 0)], [step(41, 41, 0)]],
    ['missing outcome', [run(41, 1)], [step(41, 40, 1)]],
    ['ambiguous match', [run(40, 0), run(41, 0)], [step(40, 40, 0)]],
    ['duplicate instance', [run(40, 1)], [step(40, 40, 1), step(40, 40, 0)]],
    ['foreign run', [{ ...run(40, 0), runJobId: other }], [step(40, 40, 0)]],
    ['foreign member', [run(40, 0)], [step(40, 40, 0, { stepJobId: other })]],
    ['wrong run key', [run(40, 0)], [step(41, 40, 0)]],
    ['contradictory outcomes', [run(40, 0)], [step(40, 40, 0, { stepOutcome: 'Failed' })]],
    ['bad count', [run(40, 2)], [step(40, 40, 0)]],
    ['replacement in progress', [run(41, 2, true)], [step(41, 40, 1), step(41, 41, 2)]]
  ] as const)('fails closed on %s', async (_why, runs, steps) => {
    const { deliver, state, current } = opened()
    await deliver([...runs], [...steps])
    expect(state().status).toBe('unavailable')
    expect(state().detail).toBeUndefined()
    expect(current().disposed).toBe(true)
  })

  it.each([{ cut: 0 }, { cut: 1 }, { omit: 0 }, { omit: 1 }, { partial: true }])('requires both current, uncut tables %o', async options => {
    const { state, deliver } = opened()
    await deliver([run(40, 1, true)], [step(40, 40, 1)])
    await deliver([run(41, 1)], [step(41, 40, 1), step(41, 41, 0)], options)
    expect(state()).toMatchObject({ status: 'unavailable', run: key(40) })
    expect(state().detail).toBeUndefined()
  })

  it('ignores older argument revisions and windows that complete after a newer tick', async () => {
    const { current, deliver, state } = opened()
    const handle = current()
    handle.holdArgsApplied = true
    handle.setArgs(fixedJobHistoryArgs(key(40)))
    await deliver([run(40, 0)], [step(40, 40, 0)])
    expect(state().status).toBe('loading')
    handle.applyArgs(probe)
    let unblock!: () => void
    const gate = new Promise<void>(resolve => { unblock = resolve })
    await deliver([run(40, 0)], [step(40, 40, 0)], { gate })
    await deliver([run(41, 1)], [step(41, 40, 1), step(41, 41, 0)])
    unblock()
    await settle()
    expect(state()).toMatchObject({ status: 'finished', run: key(41) })
  })

  it('rejects a recycled history instance even after dropping the hidden payload', async () => {
    const { id, documents, state, deliver } = opened()
    await deliver([run(40, 1, true)], [step(40, 40, 1)])
    documents.newQuery()
    documents.activate(id)
    await deliver([run(40, 0)], [step(40, 40, 0)])
    expect(state().status).toBe('unavailable')
    expect(state().detail).toBeUndefined()
  })

  it('reads an SSIS reference beyond a grid cut just before a surrogate pair', async () => {
    const { id, api, agentRuns, state, deliver } = opened()
    const prefix = 'x'.repeat(agentLimits.gridMessageChars - 2)
    const message = prefix + '😀 Package execution on IS Server failed. Execution ID: 42, Execution Status:4.'
    api.agentHistoryMessage.mockResolvedValueOnce({ ok: true, value: { message, elapsedMs: 1 } })
    await deliver([run(40, 2, true)], [step(40, 40, 1, { stepMessage: prefix + '…' }), step(40, 41, 2)])
    agentRuns.selectStep(id, 40)
    await settle()
    expect(state().message).toMatchObject({ state: 'ready', text: message })
    expect(ssisExecutionId(state().message?.text ?? '')).toBe(42)
  })

  it('cancels superseded whole-message reads, reuses unchanged rows, and verifies message ownership', async () => {
    const { id, api, agentRuns, state, deliver } = opened()
    let resolve!: () => void
    api.agentHistoryMessage.mockImplementationOnce(() => new Promise(done => {
      resolve = () => done({ ok: true, value: { message: full, elapsedMs: 1 } })
    }))
    const rows = [step(40, 40, 1, { stepMessage: clip }), step(40, 41, 2)]
    await deliver([run(40, 2, true)], rows)
    agentRuns.selectStep(id, 40)
    expect(api.agentHistoryMessage).toHaveBeenCalledWith(expect.objectContaining({ jobId: job, instanceId: 40, stepId: 1, runDate: 20261120 }))
    await deliver([run(40, 2, true)], rows)
    expect(api.agentHistoryMessage).toHaveBeenCalledTimes(1)
    agentRuns.selectStep(id, 41)
    expect(api.cancelObjectActions).toHaveBeenCalledWith([api.agentHistoryMessage.mock.calls[0][0].requestId])
    resolve()
    await settle()
    expect(state().message).toMatchObject({ instance: 41, text: 'ok' })
    api.agentHistoryMessage.mockResolvedValueOnce({ ok: true, value: { message: 'foreign text', elapsedMs: 1 } })
    agentRuns.selectStep(id, 40)
    await settle()
    expect(state().message).toMatchObject({ state: 'failed', text: clip })
    api.agentHistoryMessage.mockResolvedValueOnce({ ok: true, value: { message: full, elapsedMs: 1 } })
    agentRuns.selectStep(id, 40)
    await settle()
    await agentRuns.copyMessage(id)
    expect(api.writeClipboardText).toHaveBeenCalledWith(full)
  })
})
