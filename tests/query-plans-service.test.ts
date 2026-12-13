import { describe, expect, it, vi } from 'vitest'
import { maxRetainedLivePlans, QueryPlansService } from '../src/renderer/src/plans/QueryPlansService'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { PaneService } from '../src/renderer/src/services/panes'
import type { QuerySnapshot } from '../src/renderer/src/services/queries'
import type { ResultsService, TabResults } from '../src/renderer/src/results/ResultsService'
import type { AppliedTick, LiveHandle, LiveOwner, LiveService, LiveSnapshot } from '../src/renderer/src/live/LiveService'
import type { LivePlanFrame } from '../src/shared/plans'
import type { QueryResult } from '../src/shared/contracts'
import { documentFixture } from './fixtures/documents'
import { descriptor, fakeResultClient } from './fixtures/results'

class Store<T> extends SnapshotStore<T> { set(value: T) { this.publish(value) } }
const frame: LivePlanFrame = { batch: 1, iteration: 1, revision: 1, document: { version: '', build: '', notices: [], statements: [
  { id: 's0', statementId: '1', text: 'SELECT 1', type: 'SELECT', estimatedCost: 1, warnings: [], nodes: [
    { id: 'n1', nodeId: '0', parentId: null, physicalOp: 'Scan', logicalOp: '', object: '', estimatedRows: 100, estimatedCost: 1, actualRows: 10, elapsedMs: null, cpuMs: null, executions: 1, warnings: [], properties: [] }
  ] }
] }, counters: [{ id: 'n1', rows: 10, elapsedMs: null, cpuMs: null, executions: 1 }] }

function fixture() {
  const docs = documentFixture(), tab = docs.documents.create('Live.sql', 'SELECT 1', 'master', 'connection')
  const queries = new Store<QuerySnapshot>({}), results = new Store<ReturnType<ResultsService['getSnapshot']>>({}), panes = new PaneService()
  const hosts = new Store<Record<string, 'main' | 'behind-ssis' | 'popout' | 'minimized'>>({})
  panes.bindOutput({
    subscribe: hosts.subscribe,
    hostVisible: id => !!hosts.getSnapshot()[id] && hosts.getSnapshot()[id] !== 'minimized',
    onScreen: id => ['main', 'popout'].includes(hosts.getSnapshot()[id]),
    popout: id => ['popout', 'minimized'].includes(hosts.getSnapshot()[id])
  })
  const handles: { state: Store<LiveSnapshot>; owner: LiveOwner; dispose: ReturnType<typeof vi.fn>; tick(plan?: LivePlanFrame): void; pending(): () => void }[] = []
  const live = { open: vi.fn<LiveService['open']>((_spec, owner) => {
    const state = new Store<LiveSnapshot>({ connectionId: 'connection', status: 'live', probes: {} })
    const ticks = new Set<(tick: AppliedTick) => void>(), dispose = vi.fn()
    let change!: () => void
    const tick = (plan = frame, listeners = [...ticks]) => {
      for (const listener of listeners) listener({ subscriptionId: 'subscription', tick: { type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'query.plan.operators', costMs: 1, effectiveIntervalMs: 1000, plan }] } })
    }
    // The source can have captured both listeners before the subscription is disposed.
    const pending = () => {
      const listeners = [...ticks]
      return () => { tick(frame, listeners); change() }
    }
    handles.push({ state, owner, dispose, tick, pending })
    return { getSnapshot: state.getSnapshot, subscribe: (listener: () => void) => { change = listener; return state.subscribe(listener) },
      dispose, onTick: (listener: (tick: AppliedTick) => void) => { ticks.add(listener); return { dispose: () => ticks.delete(listener) } } } as unknown as LiveHandle
  }) }
  const service = new QueryPlansService(live, docs.documents, queries, panes, results)
  const reserve = (queryId: string, id = tab.id) => {
    const livePlan = { queryId, connectionId: 'connection' }
    queries.set({ ...queries.getSnapshot(), [id]: { running: { ...livePlan, startedAt: 1 }, livePlan } })
  }
  const begin = (queryId: string, id = tab.id) => results.set({ ...results.getSnapshot(), [id]: { queryId, status: 'running' } as TabResults })
  const start = (queryId: string, id = tab.id) => { reserve(queryId, id); begin(queryId, id) }
  const finish = (id = tab.id) => {
    const snapshot = queries.getSnapshot()
    queries.set({ ...snapshot, [id]: { livePlan: snapshot[id].livePlan, summary: { status: 'completed' } as QueryResult } })
  }
  return { ...docs, tab, queries, results, panes, hosts, handles, service, reserve, begin, start, finish }
}

describe('query plan lifecycle', () => {
  it('does not open live sampling for an estimate that retains the preceding execution identity', () => {
    const f = fixture()
    f.begin('old-run')
    f.queries.set({ [f.tab.id]: { livePlan: { queryId: 'old-run', connectionId: 'connection' }, running: { queryId: 'estimate', connectionId: 'connection', startedAt: 1, kind: 'estimate' } } })
    expect(f.handles).toHaveLength(0)
    expect(f.service.getSnapshot()[f.tab.id]).toBeUndefined()
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
  })
  it('reports a completed script with batch errors as completed, rather than stopped', () => {
    const f = fixture()
    f.start('run')
    f.handles[0].tick()
    f.queries.set({ [f.tab.id]: { livePlan: { queryId: 'run', connectionId: 'connection' }, summary: { status: 'completedWithErrors' } as QueryResult } })
    expect(f.service.getSnapshot()[f.tab.id].note).toMatch(/^Execution completed with errors\./)
    expect(f.handles[0].dispose).toHaveBeenCalledOnce()
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
  })
  it('samples each selected plan behind SSIS and follows it between windows', () => {
    const f = fixture()
    f.start('run')
    const { owner } = f.handles[0], changed = vi.fn()
    const stop = owner.subscribe(changed)
    f.hosts.set({ [f.tab.id]: 'behind-ssis' })
    f.panes.showPlan(f.tab.id, 'live', 'run')
    const old = f.panes.selectLivePlan(f.tab.id, 'old')
    expect(owner.visible()).toBe(false)
    const current = f.panes.selectLivePlan(f.tab.id, 'run')
    old()
    expect(owner.visible()).toBe(true)
    expect(owner.popout?.()).toBe(false)
    expect(f.panes.planOnScreen(f.tab.id, 'live', 'run')).toBe(false)
    f.hosts.set({ [f.tab.id]: 'popout' })
    expect(f.panes.planOnScreen(f.tab.id, 'live', 'run')).toBe(true)
    expect(owner.popout?.()).toBe(true)
    expect(owner.visible()).toBe(true)
    changed.mockClear()
    f.hosts.set({ [f.tab.id]: 'minimized' })
    expect(changed).toHaveBeenCalledOnce()
    expect(owner.visible()).toBe(false)
    const handle = f.handles[0]
    handle.state.set({ ...handle.state.getSnapshot(), status: 'paused' })
    expect(f.service.getSnapshot()[f.tab.id].note).toContain('paused')
    f.hosts.set({ [f.tab.id]: 'popout' })
    expect(owner.visible()).toBe(true)
    handle.state.set({ ...handle.state.getSnapshot(), status: 'live' })
    expect(f.service.getSnapshot()[f.tab.id].note).toBe('Waiting for the next live sample.')
    f.hosts.set({ [f.tab.id]: 'behind-ssis' })
    expect(owner.popout?.()).toBe(false)
    expect(owner.visible()).toBe(true)
    current()
    expect(owner.visible()).toBe(false)
    stop()
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
  })
  it('samples two visible queries independently of activation, minimization and the main workspace', () => {
    const f = fixture()
    const a = f.tab.id, b = f.documents.create('Live.sql', 'SELECT 2', 'master', 'connection').id
    f.start('first', a)
    f.start('second', b)
    f.panes.selectLivePlan(a, 'first')
    f.panes.selectLivePlan(b, 'second')
    const visibility = () => f.handles.map(({ owner }) => [owner.visible(), owner.popout?.()])
    f.hosts.set({ [a]: 'behind-ssis', [b]: 'popout' })
    expect(visibility()).toEqual([[true, false], [true, true]])
    f.hosts.set({ [a]: 'main', [b]: 'minimized' })
    expect(visibility()).toEqual([[true, false], [false, true]])
    f.documents.activate(a)
    f.hosts.set({ [b]: 'popout' })
    expect(visibility()).toEqual([[false, false], [true, true]])
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
  })

  it('keeps its last sample while hidden and stops its subscription on completion', () => {
    const f = fixture()
    f.start('run')
    const handle = f.handles[0]
    expect(handle.owner.visible()).toBe(false)
    f.hosts.set({ [f.tab.id]: 'main' })
    expect(handle.owner.visible()).toBe(false)
    f.panes.selectLivePlan(f.tab.id, 'run')
    expect(handle.owner.visible()).toBe(true)
    handle.tick()
    f.documents.create('Other.sql', '', 'master', 'connection')
    expect(handle.owner.visible()).toBe(true)
    f.hosts.set({})
    expect(handle.owner.visible()).toBe(false)
    expect(f.service.getSnapshot()[f.tab.id].model.statements).toHaveLength(1)
    f.queries.set({ [f.tab.id]: { livePlan: { queryId: 'run', connectionId: 'connection' }, error: 'Cancelled' } })
    expect(handle.dispose).toHaveBeenCalledOnce()
    const ended = f.service.getSnapshot()[f.tab.id]
    expect(ended.running).toBe(false)
    expect(ended.model.statements[0].nodes[0].liveActivity).toBe(false)
    expect(ended.note).toContain('partial')
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
  })
  it('preserves partial data but clears activity on backend loss, then releases it when results close', () => {
    const f = fixture()
    f.start('run')
    f.handles[0].tick()
    f.handles[0].state.set({ status: 'lost', connectionId: 'connection', probes: {}, error: { code: 'BACKEND_LOST', message: 'The backend stopped.' } })
    const lost = f.service.getSnapshot()[f.tab.id]
    expect(lost.note).toBe('The backend stopped.')
    expect(lost.model.statements[0].nodes[0]).toMatchObject({ actualRows: 10, liveActivity: false })
    f.results.set({ [f.tab.id]: { queryId: 'run', status: 'closed' } as TabResults })
    expect(f.service.getSnapshot()[f.tab.id]).toBeUndefined()
    expect(f.handles[0].dispose).toHaveBeenCalledOnce()
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
  })
  it('replaces run ownership and ignores ticks from the previous query', () => {
    const f = fixture()
    f.start('first')
    const late = f.handles[0].pending()
    f.handles[0].tick()
    f.start('second')
    expect(f.handles[0].dispose).toHaveBeenCalledOnce()
    late()
    expect(f.service.getSnapshot()[f.tab.id]).toMatchObject({ queryId: 'second', model: { statements: [] } })
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
    expect(f.handles[1].dispose).toHaveBeenCalledOnce()
  })
  it('keeps the unavailable/permission reason after the query ends', () => {
    const f = fixture()
    f.start('run')
    f.handles[0].state.set({ status: 'ended', connectionId: 'connection', probes: {}, error: { code: 'PERMISSION_DENIED', message: 'Live Plan requires server performance state.' } })
    f.queries.set({ [f.tab.id]: { livePlan: { queryId: 'run', connectionId: 'connection' } } })
    expect(f.service.getSnapshot()[f.tab.id].note).toContain('Live Plan requires server performance state.')
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
  })
  it('keeps the previous snapshot through a declined safety prompt and switches at Results.begin', () => {
    const f = fixture()
    f.start('first')
    f.handles[0].tick()
    f.finish()
    const previous = f.queries.getSnapshot(), plan = f.service.getSnapshot()[f.tab.id]
    f.reserve('declined')
    expect(f.service.getSnapshot()[f.tab.id]).toBe(plan)
    f.queries.set(previous)
    expect(f.service.getSnapshot()[f.tab.id]).toBe(plan)
    f.reserve('accepted')
    expect(f.handles).toHaveLength(1)
    f.begin('accepted')
    expect(f.handles).toHaveLength(2)
    expect(f.service.getSnapshot()[f.tab.id]).toMatchObject({ queryId: 'accepted', model: { statements: [] } })
    f.finish()
    f.queries.set({ [f.tab.id]: { running: { queryId: 'ordinary', connectionId: 'connection', startedAt: 3 } } })
    expect(f.service.getSnapshot()[f.tab.id].queryId).toBe('accepted')
    f.begin('ordinary')
    expect(f.service.getSnapshot()).toEqual({})
    expect(f.handles).toHaveLength(2)
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
  })

  it('does not attach a stale subscription when Results closes during the initial publish', () => {
    const f = fixture()
    f.service.subscribe(() => {
      if (f.service.getSnapshot()[f.tab.id]) f.results.set({ [f.tab.id]: { queryId: 'first', status: 'closed' } as TabResults })
    })
    f.start('first')
    expect(f.service.getSnapshot()).toEqual({})
    expect(f.handles).toHaveLength(0)
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
  })

  it('does not reopen a closed tab while the query store still names its running query', async () => {
    const f = fixture()
    f.start('first')
    const late = f.handles[0].pending()
    await f.documents.runTask(() => f.documents.close(f.tab.id))
    late()
    expect(f.handles).toHaveLength(1)
    expect(f.service.getSnapshot()).toEqual({})
    expect(f.handles[0].dispose).toHaveBeenCalledOnce()
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
  })

  it.each([
    { tier: 'finished off screen in the active tab', finished: [0, 7], visible: [0], victim: 7 },
    { tier: 'newer finished off screen before older on screen', finished: [0, 1], visible: [0], victim: 1 },
    { tier: 'finished on screen before running off screen', finished: [7], visible: [7], victim: 7 },
    { tier: 'running off screen', finished: [], visible: [0, 7], victim: 1 },
    { tier: 'oldest running on screen', finished: [], visible: [0, 1, 2, 3, 4, 5, 6, 7, 8], victim: 7 },
    { tier: 'incoming running off screen', finished: [], visible: [0, 1, 2, 3, 4, 5, 6, 7], victim: 8 }
  ])('releases the $tier snapshot on the ninth sample', ({ finished, visible, victim }) => {
    const f = fixture()
    const ids = [f.tab.id, ...Array.from({ length: 8 }, () => f.documents.create('Run.sql', 'SELECT 1', 'master', 'connection').id)]
    const onScreen = vi.spyOn(f.panes, 'planOnScreen').mockImplementation((id, kind, queryId) =>
      kind === 'live' && visible.some(i => ids[i] === id && queryId === 'run-' + i))
    ids.forEach((id, i) => f.start('run-' + i, id))
    const peak: number[] = []
    const states = () => Object.values(f.service.getSnapshot())
    f.service.subscribe(() => peak.push(states().filter(state => state.model.statements.length).length))
    // A waiting subscription does not occupy a slot. Run 7 sampled first and counter updates do not move it.
    const counts = { ...frame, document: undefined }
    f.handles[8].tick(counts)
    for (const i of [7, 0, 1, 2, 3, 4, 5, 6]) f.handles[i].tick()
    f.handles[7].tick(counts)
    for (const i of finished) f.finish(ids[i])
    f.documents.activate(ids[7])
    expect(onScreen).not.toHaveBeenCalled()
    const id = ids[victim], snapshot = () => f.service.getSnapshot()[id]
    const plan = descriptor(42)
    const actual = { capturedPlan: true as const, key: 'plan', number: 1, descriptor: plan, handle: fakeResultClient().open(plan) }
    const runs = f.results.getSnapshot()
    f.results.set({ ...runs, [id]: { ...runs[id], planSets: [actual] } })
    const late = f.handles[victim].pending()
    f.handles[8].tick()
    expect(Math.max(...peak)).toBe(maxRetainedLivePlans)
    const released = () => states().filter(state => !state.model.statements.length).map(state => state.queryId)
    expect(released()).toEqual(['run-' + victim])
    expect(snapshot()).toMatchObject({ running: !finished.includes(victim), released: true })
    expect(snapshot().note).toContain('released')
    expect(f.handles[victim].dispose).toHaveBeenCalledOnce()
    const releasedPlan = snapshot()
    f.handles[victim].state.set({ status: 'paused', connectionId: 'connection', probes: {} })
    late()
    expect(snapshot()).toBe(releasedPlan)
    f.finish(id)
    late()
    expect(snapshot()).toMatchObject({ running: false, released: true, model: { statements: [] } })
    expect(snapshot().note).toContain('released')
    expect(f.results.getSnapshot()[id].planSets[0]).toBe(actual)
    expect(actual.handle.close).not.toHaveBeenCalled()
    expect(f.handles).toHaveLength(9)
    expect(f.handles[victim].dispose).toHaveBeenCalledOnce()
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
  })

  it('keeps an estimate separate but drops an old snapshot when parse replaces the result run', () => {
    const f = fixture()
    f.start('first')
    f.handles[0].tick()
    f.finish()
    const previous = f.queries.getSnapshot()[f.tab.id], plan = f.service.getSnapshot()[f.tab.id]
    for (const kind of ['estimate', 'parse'] as const) {
      f.queries.set({ [f.tab.id]: { ...previous, running: { kind, queryId: kind, connectionId: 'connection', startedAt: 2 } } })
      expect(f.service.getSnapshot()[f.tab.id]).toBe(plan)
      if (kind === 'parse') f.begin(kind)
    }
    expect(f.service.getSnapshot()[f.tab.id]).toBeUndefined()
    expect(f.handles).toHaveLength(1)
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
  })

  it('does not restore a closed snapshot when the pending run is cancelled', () => {
    const f = fixture()
    f.start('first')
    f.handles[0].tick()
    f.finish()
    const previous = f.queries.getSnapshot()
    f.reserve('declined')
    f.results.set({ [f.tab.id]: { queryId: 'first', status: 'closed' } as TabResults })
    f.queries.set(previous)
    expect(f.service.getSnapshot()).toEqual({})
    expect(f.handles).toHaveLength(1)
    f.service.dispose(); f.documents.dispose(); f.panes.dispose()
  })

  it('bounds retained live snapshots across many completed query tabs', () => {
    const f = fixture()
    for (let index = 0; index <= maxRetainedLivePlans; index++) {
      const tab = f.documents.create('Run.sql', 'SELECT 1', 'master', 'connection')
      f.start('run-' + index, tab.id)
      f.handles.at(-1)!.tick()
      f.finish(tab.id)
    }
    const retained = Object.values(f.service.getSnapshot())
    expect(retained.filter(s => s.model.statements.length)).toHaveLength(maxRetainedLivePlans)
    expect(retained[0].model.statements).toHaveLength(0)
    f.service.dispose()
    expect(f.service.getSnapshot()).toEqual({})
    f.documents.dispose(); f.panes.dispose()
  })
})
