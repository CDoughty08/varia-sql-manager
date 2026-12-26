// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { dropVerdict, listNames, mergeTargets, planDrop, ServerDropService, verdicts, type IncomingTarget, type ServerDrag } from '../src/renderer/src/editor-groups/server-drop'
import type { MultiDocumentTarget } from '../src/renderer/src/documents'
import ServerDropLayer, { placeOf } from '../src/renderer/src/editor-groups/ServerDropLayer'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(fn => fn())
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

const drag: ServerDrag = { connectionId: 'reporting', label: 'REPORTING-SQL', server: 'REPORTING-SQL' }
const databaseDrag: ServerDrag = { ...drag, database: 'AppData', label: 'AppData' }
const rect = { left: 10, top: 10, width: 80, height: 24 }
const idle = { running: false, live: true, busy: false }

interface Doc { id: string; name: string; kind?: string; connectionId?: string; database: string }
function setup(options: { running?: boolean; cancel?: boolean; live?: boolean } = {}) {
  const docs = new Map<string, Doc>([['q1', { id: 'q1', name: 'Orders.sql', connectionId: 'sales', database: 'Sales' }], ['am', { id: 'am', name: 'Activity Monitor', kind: 'activityMonitor', connectionId: 'sales', database: 'master' }]])
  const connections = new Map([['sales', { id: 'sales', server: 'SALES', database: 'master' }], ['reporting', { id: 'reporting', server: 'REPORTING-SQL', database: 'master', ...options.live === false ? { lost: true } : {} }]])
  const documents = {
    get: (id: string) => docs.get(id),
    activate: vi.fn(),
    newQuery: vi.fn(),
    getSnapshot: () => ({ busy: false })
  }
  const targets = {
    changeConnection: vi.fn(async (id: string, connectionId?: string) => { if (!options.cancel) docs.set(id, { ...docs.get(id)!, connectionId, database: 'master' }) }),
    changeDatabase: vi.fn((id: string, database: string) => { docs.set(id, { ...docs.get(id)!, database }) })
  }
  const service = new ServerDropService({ documents, queries: { isRunning: () => !!options.running }, targets, connections: { get: (id: string) => connections.get(id) } } as never)
  return { service, docs, documents, targets }
}

describe('dropVerdict', () => {
  it('moves a query on another server, and refuses the rest with the reason the card shows', () => {
    const query = { connectionId: 'sales', database: 'Sales' }
    expect(dropVerdict(query, drag, idle)).toBe(verdicts.move)
    expect(dropVerdict({ ...query, kind: 'activityMonitor' } as never, drag, idle)).toBe(verdicts.notQuery)
    expect(dropVerdict(undefined, drag, idle)).toBe(verdicts.notQuery)
    expect(dropVerdict(query, drag, { ...idle, running: true })).toBe(verdicts.running)
    expect(dropVerdict(query, drag, { ...idle, live: false })).toBe(verdicts.disconnected)
    expect(dropVerdict(query, drag, { ...idle, busy: true })).toBe(verdicts.busy)
    expect(dropVerdict({ connectionId: 'reporting', database: 'master' }, drag, idle)).toBe(verdicts.same)
  })
  it('changes only the database when a database row on the query\'s own server is dropped', () => {
    expect(dropVerdict({ connectionId: 'reporting', database: 'master' }, databaseDrag, idle)).toBe(verdicts.database)
    expect(dropVerdict({ connectionId: 'reporting', database: 'AppData' }, databaseDrag, idle)).toBe(verdicts.same)
    expect(dropVerdict({ connectionId: 'sales', database: 'Sales' }, databaseDrag, idle)).toBe(verdicts.move)
  })
  it('enforces the 32-target cap against enabled targets and matches detached targets by dragTargetId', () => {
    const thirtyOneEnabled = Array.from({ length: 31 }, (_, i) => ({
      connectionId: `sql-${i}`, provider: 'sqlserver' as const, database: 'master', enabled: true
    }))
    const withOneDisabled = {
      database: '',
      multiMode: 'same' as const,
      multiTargets: [
        ...thirtyOneEnabled,
        { connectionId: 'sql-disabled', provider: 'sqlserver' as const, database: 'master', enabled: false }
      ]
    }
    // 31 enabled + 1 disabled = 32 stored entries: still accepts adding a 32nd enabled target.
    expect(dropVerdict(withOneDisabled, drag, idle, { dragProvider: 'sqlserver' })).toBe(verdicts.addTarget)

    // 32 enabled entries: refuses a brand-new target, but allows re-attaching an already-enabled detached target via dragTargetId.
    const thirtyTwoEnabled = {
      database: '',
      multiMode: 'same' as const,
      multiTargets: [
        ...thirtyOneEnabled,
        { targetId: 'target-rep', provider: 'sqlserver' as const, database: 'master', enabled: true }
      ]
    }
    expect(dropVerdict(thirtyTwoEnabled, drag, idle, { dragProvider: 'sqlserver' })).toBe(verdicts.targetLimit)
    expect(dropVerdict(thirtyTwoEnabled, drag, idle, { dragProvider: 'sqlserver', dragTargetId: 'target-rep' })).toBe(verdicts.addTarget)
  })
})

// Three selected servers dragged together, REPORTING-SQL (the row under the pointer) first.
const selection: ServerDrag = {
  ...drag, label: '3 SQL Servers',
  members: [{ connectionId: 'reporting', server: 'REPORTING-SQL' }, { connectionId: 'sales', server: 'SALES' }, { connectionId: 'audit', server: 'AUDIT' }]
}
const sqlTarget = (connectionId: string, more: Partial<MultiDocumentTarget> = {}): MultiDocumentTarget => ({ connectionId, database: 'master', enabled: true, provider: 'sqlserver', ...more })
const incoming = (connectionId: string, more: Partial<IncomingTarget> = {}): IncomingTarget => ({ connectionId, provider: 'sqlserver', defaultDatabase: 'master', ...more })

describe('mergeTargets', () => {
  it('adds new servers, skips ones already targeted, and enables an unchecked one again', () => {
    const merge = mergeTargets([sqlTarget('sales'), sqlTarget('audit', { enabled: false, database: 'Audit' })], [incoming('reporting', { server: 'REPORTING-SQL' }), incoming('sales'), incoming('audit')])
    expect(merge.added).toEqual(['reporting', 'audit'])
    expect(merge.duplicate).toEqual(['sales'])
    expect(merge.targets).toEqual([sqlTarget('sales'), sqlTarget('audit', { database: 'Audit' }), sqlTarget('reporting', { lastServer: 'REPORTING-SQL' })])
  })
  it('matches a detached target by its durable identity, and takes a dragged database', () => {
    const merge = mergeTargets([{ targetId: 't-rep', database: 'Old', enabled: true, provider: 'sqlserver' }, sqlTarget('sales')],
      [incoming('reporting', { targetId: 't-rep' }), incoming('sales', { database: 'Sales' })])
    expect(merge.added).toEqual(['reporting'])
    expect(merge.updated).toEqual(['sales'])
    expect(merge.targets).toEqual([{ targetId: 't-rep', attachWanted: true, connectionId: 'reporting', database: 'Old', enabled: true, provider: 'sqlserver' }, sqlTarget('sales', { database: 'Sales' })])
  })
  it('never adds the same dropped server twice', () => {
    expect(mergeTargets([], [incoming('sales'), incoming('sales')])).toMatchObject({ added: ['sales'], duplicate: ['sales'] })
  })
  it('adds up to 32 enabled targets, unchecked ones making room, and lists the rest as over the limit', () => {
    const thirty = Array.from({ length: 30 }, (_, i) => sqlTarget(`sql-${i}`))
    const merge = mergeTargets([...thirty, sqlTarget('off', { enabled: false }), sqlTarget('off-2', { enabled: false })], [incoming('a'), incoming('b'), incoming('c')])
    expect(merge.added).toEqual(['a', 'b'])
    expect(merge.overLimit).toEqual(['c'])
    expect(merge.targets).toHaveLength(32)
    expect(merge.targets.every(target => target.enabled)).toBe(true)
  })
})

describe('planDrop with several servers', () => {
  const query = { connectionId: 'sales', database: 'Sales' }
  it('replaces a single-server query\'s server with the dragged ones, in the order dragged', () => {
    const plan = planDrop(query, selection, idle, { databaseOf: () => 'master' })
    expect(plan.verdict).toBe(verdicts.replace)
    expect(plan.merge!.targets.map(target => target.connectionId)).toEqual(['reporting', 'sales', 'audit'])
    expect(plan.merge!.targets.find(target => target.connectionId === 'sales')!.database).toBe('master')
  })
  it('keeps the query\'s server and adds the dragged ones with Shift', () => {
    const plan = planDrop({ ...query, targetId: 't-sales' }, selection, idle, { shift: true })
    expect(plan.verdict).toBe(verdicts.upgrade)
    expect(plan.merge!.targets.map(target => target.connectionId)).toEqual(['sales', 'reporting', 'audit'])
    expect(plan.merge!.targets[0]).toEqual({ targetId: 't-sales', attachWanted: true, connectionId: 'sales', database: 'Sales', enabled: true, provider: 'sqlserver' })
    expect(plan.merge!.duplicate).toEqual(['sales'])
  })
  it('makes a 2-server query from one server dropped with Shift, and does a plain drop\'s work for the query\'s own server', () => {
    expect(planDrop(query, drag, idle, { shift: true }).verdict).toBe(verdicts.upgrade)
    expect(planDrop(query, drag, idle).verdict).toBe(verdicts.move)
    expect(planDrop({ connectionId: 'reporting', database: 'master' }, drag, idle, { shift: true }).verdict).toBe(verdicts.same)
    expect(planDrop({ connectionId: 'reporting', database: 'master' }, databaseDrag, idle, { shift: true }).verdict).toBe(verdicts.database)
    // A disconnected query has no server to keep: Shift moves it as a plain drop does.
    expect(planDrop({ database: 'Sales' }, drag, idle, { shift: true }).verdict).toBe(verdicts.move)
  })
  it('merges the dragged servers into a multi-server query, refusing only when none would be added', () => {
    const multi = { database: '', multiMode: 'same' as const, multiTargets: [sqlTarget('sales')] }
    const plan = planDrop(multi, selection, idle)
    expect(plan.verdict).toBe(verdicts.addTarget)
    expect(plan.merge).toMatchObject({ added: ['reporting', 'audit'], duplicate: ['sales'] })
    // Shift changes nothing on a multi-server query.
    expect(planDrop(multi, selection, idle, { shift: true }).verdict).toBe(verdicts.addTarget)
    const all = { ...multi, multiTargets: [sqlTarget('sales'), sqlTarget('reporting'), sqlTarget('audit')] }
    expect(planDrop(all, selection, idle).verdict).toBe(verdicts.same)
    const full = { ...multi, multiTargets: Array.from({ length: 32 }, (_, i) => sqlTarget(`sql-${i}`)) }
    expect(planDrop(full, selection, idle).verdict).toBe(verdicts.targetLimit)
  })
  it('refuses a running query, another engine\'s multi-server query, and keeping a server of the other engine', () => {
    expect(planDrop(query, selection, { ...idle, running: true }).verdict).toBe(verdicts.running)
    expect(planDrop({ database: '', multiMode: 'same', provider: 'bigquery', multiTargets: [] }, selection, idle).verdict).toBe(verdicts.wrongEngine)
    expect(planDrop({ connectionId: 'bq', database: 'events', provider: 'bigquery' }, selection, idle, { shift: true }).verdict).toBe(verdicts.wrongEngine)
    // Replacing moves the query to the dragged engine, as Change Connection does.
    expect(planDrop({ connectionId: 'bq', database: 'events', provider: 'bigquery' }, selection, idle).verdict).toBe(verdicts.replace)
  })
  it('names up to three servers', () => {
    expect([listNames(['A']), listNames(['A', 'B']), listNames(['A', 'B', 'C']), listNames(['A', 'B', 'C', 'D', 'E'])]).toEqual(['A', 'A and B', 'A, B and C', 'A, B, C and 2 more'])
  })
})

describe('ServerDropService with several servers', () => {
  function multiSetup(options: { converted?: boolean; multi?: boolean } = {}) {
    const docs = new Map<string, Record<string, unknown>>([['q1', options.multi
      ? { id: 'q1', name: 'Fleet.sql', database: '', multiMode: 'same', multiTargets: [sqlTarget('sales')] }
      : { id: 'q1', name: 'Orders.sql', connectionId: 'sales', database: 'Sales' }]])
    const connections = new Map(['sales', 'reporting', 'audit'].map(id => [id, { id, server: id.toUpperCase(), database: 'master' }]))
    const order: string[] = []
    const results = { getSnapshot: () => ({ q1: {} }), release: vi.fn(() => { order.push('release') }), addMessage: vi.fn() }
    const documents = {
      get: (id: string) => docs.get(id), activate: vi.fn(), newQuery: vi.fn(), openMultiQuery: vi.fn(), getSnapshot: () => ({ busy: false }),
      setMultiTargets: vi.fn((id: string, multiTargets: MultiDocumentTarget[]) => { docs.set(id, { ...docs.get(id), multiTargets }) })
    }
    const targets = {
      changeConnection: vi.fn(), changeDatabase: vi.fn(),
      toMultiServer: vi.fn(async (id: string, multiTargets: readonly MultiDocumentTarget[], ended?: () => void) => {
        if (options.converted === false) return false
        ended?.()
        order.push('switch')
        docs.set(id, { ...docs.get(id), connectionId: undefined, multiMode: 'same', multiTargets })
        return true
      })
    }
    const notify = vi.fn()
    const service = new ServerDropService({ documents, queries: { isRunning: () => false }, targets, connections: { get: (id: string) => connections.get(id) }, results, notify } as never)
    return { service, docs, documents, targets, results, order, notify }
  }
  it('makes the query multi-server, releasing its results once its session has ended, then plays the landing', async () => {
    const { service, targets, results, order, documents } = multiSetup()
    service.start(selection)
    expect(await service.moveQuery('q1', rect)).toBe(true)
    expect(targets.toMultiServer.mock.calls[0]![1].map((target: MultiDocumentTarget) => target.connectionId)).toEqual(['reporting', 'sales', 'audit'])
    expect(order).toEqual(['release', 'switch'])
    expect(results.addMessage).toHaveBeenCalledWith('q1', 'Orders.sql now targets 3 SQL Servers. Its session on SALES ended and its results were closed.', 'info', true)
    expect(documents.activate).toHaveBeenCalledWith('q1')
    expect(service.getSnapshot().landing).toMatchObject({ arrived: true, label: '3 SQL Servers' })
  })
  it('keeps the query\'s server with Shift', async () => {
    const { service, targets } = multiSetup()
    service.start(selection)
    expect(await service.moveQuery('q1', rect, undefined, undefined, undefined, true)).toBe(true)
    expect(targets.toMultiServer.mock.calls[0]![1].map((target: MultiDocumentTarget) => target.connectionId)).toEqual(['sales', 'reporting', 'audit'])
  })
  it('leaves the query and its results as they were when the transaction prompt is cancelled', async () => {
    const { service, results } = multiSetup({ converted: false })
    service.start(selection)
    expect(await service.moveQuery('q1', rect)).toBe(false)
    expect(results.release).not.toHaveBeenCalled()
    expect(service.getSnapshot().landing).toBeUndefined()
  })
  it('adds the new servers to a multi-server query and says which were already there', async () => {
    const { service, docs, targets, notify } = multiSetup({ multi: true })
    service.start(selection)
    expect(await service.moveQuery('q1', rect)).toBe(true)
    expect((docs.get('q1')!.multiTargets as MultiDocumentTarget[]).map(target => target.connectionId)).toEqual(['sales', 'reporting', 'audit'])
    expect(targets.toMultiServer).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith('Added 2 of 3 servers to Fleet.sql: SALES was already targeted.')
  })
  it('opens a new multi-server query on a tab strip', () => {
    const { service, documents } = multiSetup()
    service.start(selection)
    expect(service.openQuery()).toBe(true)
    expect(documents.newQuery).not.toHaveBeenCalled()
    expect(documents.openMultiQuery).toHaveBeenCalledWith({ mode: 'same', provider: 'sqlserver', targets: [
      sqlTarget('reporting', { lastServer: 'REPORTING-SQL' }), sqlTarget('sales', { lastServer: 'SALES' }), sqlTarget('audit', { lastServer: 'AUDIT' })
    ] })
  })
})

describe('ServerDropService', () => {
  it('moves the query through Change Connection, then plays the landing once it has arrived', async () => {
    const { service, targets, documents } = setup()
    service.start(drag)
    const moved = service.moveQuery('q1', rect)
    expect(service.getSnapshot()).toMatchObject({ landing: { tabId: 'q1', arrived: false, label: 'REPORTING-SQL' } })
    expect(service.getSnapshot().drag).toBeUndefined()
    expect(await moved).toBe(true)
    expect(targets.changeConnection).toHaveBeenCalledWith('q1', 'reporting', true)
    expect(targets.changeDatabase).not.toHaveBeenCalled()
    expect(documents.activate).toHaveBeenCalledWith('q1')
    const landing = service.getSnapshot().landing!
    expect(landing.arrived).toBe(true)
    service.finishLanding(landing.seq)
    expect(service.getSnapshot().landing).toBeUndefined()
  })
  it('moves to a database row\'s server and then its database', async () => {
    const { service, targets, docs } = setup()
    service.start(databaseDrag)
    expect(await service.moveQuery('q1', rect)).toBe(true)
    expect(targets.changeConnection).toHaveBeenCalledWith('q1', 'reporting', true)
    expect(targets.changeDatabase).toHaveBeenCalledWith('q1', 'AppData')
    expect(docs.get('q1')).toMatchObject({ connectionId: 'reporting', database: 'AppData' })
  })
  it('drops the landing when the transaction prompt is cancelled', async () => {
    const { service, documents } = setup({ cancel: true })
    service.start(drag)
    expect(await service.moveQuery('q1', rect)).toBe(false)
    expect(service.getSnapshot().landing).toBeUndefined()
    expect(documents.activate).not.toHaveBeenCalled()
  })
  it('never moves a running query, a non-query, or onto a lost server', async () => {
    for (const [options, tab] of [[{ running: true }, 'q1'], [{}, 'am'], [{ live: false }, 'q1']] as const) {
      const { service, targets } = setup(options)
      service.start(drag)
      expect(await service.moveQuery(tab, rect)).toBe(false)
      expect(targets.changeConnection).not.toHaveBeenCalled()
      expect(service.getSnapshot()).toEqual({})
    }
  })
  it('opens a new query on the server, in the database a database row names', () => {
    const { service, documents } = setup()
    service.start(drag)
    expect(service.openQuery()).toBe(true)
    service.start(databaseDrag)
    expect(service.openQuery()).toBe(true)
    expect(documents.newQuery.mock.calls).toEqual([['', undefined, 'reporting', 'master'], ['', undefined, 'reporting', 'AppData']])
    expect(service.getSnapshot()).toEqual({})
  })
  it('publishes a hover only when it changes, and ignores hovers without a drag', () => {
    const { service } = setup()
    const listener = vi.fn()
    service.subscribe(listener)
    service.hover({ place: 'tab', tabId: 'q1', verdict: verdicts.move, insert: false, rect })
    expect(listener).not.toHaveBeenCalled()
    service.start(drag)
    service.hover({ place: 'tab', tabId: 'q1', verdict: service.verdict('q1'), insert: false, rect })
    service.hover({ place: 'tab', tabId: 'q1', verdict: service.verdict('q1'), insert: false, rect: { ...rect } })
    service.hover({ place: 'editor', tabId: 'q1', verdict: service.verdict('q1'), insert: true, rect })
    expect(listener).toHaveBeenCalledTimes(3)
  })
  it('prunes a disabled multi-target slot when adding past 32 stored entries and re-attaches detached targets by targetId', async () => {
    const thirtyOne = Array.from({ length: 31 }, (_, i) => ({
      connectionId: `sql-${i}`, provider: 'sqlserver' as const, database: 'master', enabled: true
    }))
    let multiTargets: { connectionId?: string; targetId?: string; attachWanted?: boolean; provider: 'sqlserver' | 'bigquery'; database: string; enabled: boolean }[] = [
      ...thirtyOne,
      { connectionId: 'sql-old-disabled', provider: 'sqlserver', database: 'master', enabled: false }
    ]
    const connections = new Map([
      ['reporting', { id: 'reporting', targetId: 'target-rep', server: 'REPORTING-SQL', database: 'Sales' }]
    ])
    const documents = {
      get: (id: string) => id === 'm1' ? { id: 'm1', name: 'Multi.sql', database: '', multiMode: 'same' as const, multiTargets } : undefined,
      activate: vi.fn(),
      newQuery: vi.fn(),
      getSnapshot: () => ({ busy: false }),
      setMultiTargets: vi.fn((_id: string, next: typeof multiTargets) => { multiTargets = next }),
      updateMultiTarget: vi.fn((_id: string, index: number, patch: (item: typeof multiTargets[number]) => typeof multiTargets[number]) => {
        multiTargets = multiTargets.map((item, i) => i === index ? patch(item) : item)
      })
    }
    const targets = {
      changeConnection: vi.fn(),
      changeDatabase: vi.fn(),
      targetForConnection: (id: string) => connections.get(id)?.targetId
    }
    const service = new ServerDropService({ documents, queries: { isRunning: () => false }, targets, connections: { get: (id: string) => connections.get(id) } } as never)

    service.start(drag)
    expect(service.verdict('m1')).toBe(verdicts.addTarget)
    expect(await service.moveQuery('m1', rect)).toBe(true)
    expect(multiTargets).toHaveLength(32)
    expect(multiTargets.some(t => t.connectionId === 'sql-old-disabled')).toBe(false)
    expect(multiTargets.at(-1)).toMatchObject({ connectionId: 'reporting', targetId: 'target-rep', attachWanted: true, enabled: true, database: 'Sales' })

    // Now detach 'reporting' (leaving 32 enabled targets) and drop again: verdict + moveQuery match by targetId identically.
    multiTargets = multiTargets.map(t => t.targetId === 'target-rep' ? { targetId: 'target-rep', provider: 'sqlserver', database: 'Sales', enabled: true } : t)
    service.start(databaseDrag)
    expect(service.verdict('m1')).toBe(verdicts.addTarget)
    expect(await service.moveQuery('m1', rect)).toBe(true)
    expect(multiTargets).toHaveLength(32)
    expect(multiTargets.find(t => t.targetId === 'target-rep')).toMatchObject({ connectionId: 'reporting', attachWanted: true, enabled: true, database: 'AppData' })
  })
})

describe('placeOf', () => {
  it('finds the tab, the strip\'s empty space and the query editor under a drag', () => {
    document.body.innerHTML = `<div id="root"><div class="dv-tabs-and-actions-container"><div class="dv-tab"><div data-tab-id="q1"><span id="name">Orders</span></div></div><button id="more">⋯</button><span id="void"></span></div>
      <div class="editor-container" data-document-id="q1"><div id="line"></div></div><div id="other"></div></div><div id="outside"></div>`
    const root = document.getElementById('root')!, at = (id: string) => placeOf(root, document.getElementById(id))
    expect(at('name')).toMatchObject({ place: 'tab', tabId: 'q1' })
    expect(at('void')).toMatchObject({ place: 'strip' })
    expect(at('more')).toBeUndefined()
    expect(at('line')).toMatchObject({ place: 'editor', tabId: 'q1' })
    expect(at('other')).toBeUndefined()
    expect(at('outside')).toBeUndefined()
  })
})

describe('ServerDropLayer DropCard preview', () => {
  it('R5 D2 #1: previews existing multi-target database/dataset on addTarget by connectionId or targetId, while letting drag.database override', async () => {
    const connectionsStore = new SnapshotStore([
      { id: 'sql-1', targetId: 'target-sql-1', server: 'SQL-01', database: 'master', options: {} },
      { id: 'sql-2', targetId: 'target-sql-2', server: 'SQL-02', database: 'SalesDefault', options: {} },
      { id: 'bq-1', targetId: 'target-bq-1', providerId: 'bigquery', server: 'bq-proj', database: 'analytics_default', options: { provider: 'bigquery' } }
    ])
    const docs = new Map([
      ['m1', {
        id: 'm1',
        name: 'Multi.sql',
        database: '',
        multiMode: 'cross' as const,
        multiTargets: [
          { connectionId: 'sql-1', targetId: 'target-sql-1', provider: 'sqlserver' as const, database: 'BillingDB', enabled: false },
          { targetId: 'target-sql-2', provider: 'sqlserver' as const, database: 'ArchiveDB', enabled: true },
          { targetId: 'target-bq-1', provider: 'bigquery' as const, database: '', enabled: false }
        ]
      }]
    ])
    class TestDropStore<T> extends SnapshotStore<T> {
      set(next: T) { this.publish(next) }
    }
    const serverDrop = new TestDropStore<{
      drag?: ServerDrag
      hover?: { place: 'tab'; tabId: string; verdict: typeof verdicts.addTarget; insert: boolean; rect: typeof rect }
    }>({})
    const workbench = {
      serverDrop, queries: new SnapshotStore({}),
      documents: { get: (id: string) => docs.get(id) },
      connections: connectionsStore,
      gestures: { modifiers: () => '', phrase: () => '' }
    } as unknown as Workbench

    const areaRoot = document.body.appendChild(document.createElement('div'))
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove(); areaRoot.remove() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ServerDropLayer, { root: areaRoot }) }))
    })

    const hoverWith = async (nextDrag: ServerDrag) => {
      await act(async () => {
        serverDrop.set({
          drag: nextDrag,
          hover: { place: 'tab', tabId: 'm1', verdict: verdicts.addTarget, insert: false, rect }
        })
      })
      return document.body.querySelector<HTMLElement>('.server-drop-card .server-drop-note')!.textContent
    }

    // 1. Existing disabled entry matched by connectionId -> previews preserved 'BillingDB' instead of connection's 'master'.
    expect(await hoverWith({ connectionId: 'sql-1', label: 'SQL-01', server: 'SQL-01' })).toContain('Database: BillingDB.')

    // 2. Existing detached entry matched by to.targetId -> previews preserved 'ArchiveDB' instead of connection's 'SalesDefault'.
    expect(await hoverWith({ connectionId: 'sql-2', label: 'SQL-02', server: 'SQL-02' })).toContain('Database: ArchiveDB.')

    // 3. Explicit drag.database overrides existing entry's database.
    expect(await hoverWith({ connectionId: 'sql-1', database: 'AppData', label: 'AppData', server: 'SQL-01' })).toContain('Database: AppData.')

    // 4. Existing BigQuery entry with empty dataset ('') preserves 'none' instead of connection's 'analytics_default'.
    expect(await hoverWith({ connectionId: 'bq-1', label: 'bq-proj', server: 'bq-proj' })).toContain('Default dataset: none.')
  })

  it('says what an unsent run waits for, and that a query is executing only once it is sent', async () => {
    class TestStore<T> extends SnapshotStore<T> {
      set(next: T) { this.publish(next) }
    }
    const queries = new TestStore<Record<string, unknown>>({}), safety = new TestStore<{ tabs: Map<string, unknown> }>({ tabs: new Map() })
    const serverDrop = new SnapshotStore({ drag: { connectionId: 'sql-1', label: 'SQL-01', server: 'SQL-01' }, hover: { place: 'tab', tabId: 'q1', verdict: verdicts.running, insert: false, rect } })
    const workbench = {
      serverDrop, queries, safetyPrompts: safety,
      documents: { get: () => ({ id: 'q1', name: 'Orders.sql', database: 'master' }) },
      connections: new SnapshotStore([]),
      gestures: { modifiers: () => '', phrase: () => '' }
    } as unknown as Workbench
    const areaRoot = document.body.appendChild(document.createElement('div')), host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove(); areaRoot.remove() })
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ServerDropLayer, { root: areaRoot }) })) })
    const title = async (change: () => void) => { await act(async () => change()); return document.body.querySelector('.server-drop-title')!.textContent }
    expect(await title(() => queries.set({ q1: { running: { gated: true } } }))).toBe('Orders.sql is being checked. Cancel the run to change its servers.')
    expect(await title(() => safety.set({ tabs: new Map([['q1', {}]]) }))).toBe('Orders.sql is waiting for your answer. Answer or cancel its prompt to change its servers.')
    expect(await title(() => { safety.set({ tabs: new Map() }); queries.set({ q1: { running: {} } }) })).toBe('Orders.sql is executing. Stop the query to change its servers.')
  })

  it('R6 #2: insert-modifier hint says "add this target instead" on multi-server tabs and "move the query instead" on single-server tabs', async () => {
    const connectionsStore = new SnapshotStore([
      { id: 'sql-1', targetId: 'target-sql-1', server: 'SQL-01', database: 'master', options: {} }
    ])
    const docs = new Map([
      ['m1', { id: 'm1', name: 'Multi.sql', database: '', multiMode: 'same' as const, multiTargets: [] }],
      ['s1', { id: 's1', name: 'Single.sql', database: 'master' }]
    ])
    class TestDropStore<T> extends SnapshotStore<T> {
      set(next: T) { this.publish(next) }
    }
    const serverDrop = new TestDropStore<{
      drag?: ServerDrag
      hover?: { place: 'editor'; tabId: string; verdict: typeof verdicts.addTarget | typeof verdicts.move; insert: boolean; rect: typeof rect }
    }>({})
    const workbench = {
      serverDrop, queries: new SnapshotStore({}),
      documents: { get: (id: string) => docs.get(id) },
      connections: connectionsStore,
      gestures: { modifiers: () => '', phrase: () => '' }
    } as unknown as Workbench

    const areaRoot = document.body.appendChild(document.createElement('div'))
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove(); areaRoot.remove() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ServerDropLayer, { root: areaRoot }) }))
    })

    const drag: ServerDrag = { connectionId: 'sql-1', label: 'SQL-01', server: 'SQL-01' }
    await act(async () => {
      serverDrop.set({ drag, hover: { place: 'editor', tabId: 'm1', verdict: verdicts.addTarget, insert: true, rect } })
    })
    expect(document.body.querySelector('.server-drop-insert .server-drop-card')?.textContent)
      .toBe('Insert the name at the caret · release the key to add this target instead')

    await act(async () => {
      serverDrop.set({ drag, hover: { place: 'editor', tabId: 's1', verdict: verdicts.move, insert: true, rect } })
    })
    expect(document.body.querySelector('.server-drop-insert .server-drop-card')?.textContent)
      .toBe('Insert the name at the caret · release the key to move the query instead')
  })

  it('scopes DropHover and DropLanding overlays by windowId across Main and OS query popout windows', async () => {
    const connectionsStore = new SnapshotStore([
      { id: 'sql-1', targetId: 'target-sql-1', server: 'SQL-01', database: 'master', options: {} }
    ])
    const docs = new Map([
      ['s1', { id: 's1', name: 'Single.sql', database: 'master' }]
    ])
    class TestDropStore<T> extends SnapshotStore<T> {
      set(next: T) { this.publish(next) }
      finishLanding = vi.fn()
    }
    const serverDrop = new TestDropStore<{
      drag?: ServerDrag
      hover?: { place: 'tab'; tabId: string; verdict: typeof verdicts.move; insert: boolean; rect: typeof rect; windowId?: string }
      landing?: { seq: number; tabId: string; from: typeof rect; label: string; connectionId: string; arrived: boolean; windowId?: string }
    }>({})
    const workbench = {
      serverDrop, queries: new SnapshotStore({}),
      documents: { get: (id: string) => docs.get(id) },
      connections: connectionsStore,
      gestures: { modifiers: () => '', phrase: () => '' }
    } as unknown as Workbench

    const areaRoot = document.body.appendChild(document.createElement('div'))
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove(); areaRoot.remove() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ServerDropLayer, { root: areaRoot, windowId: 'popout-1' }) }))
    })

    const drag: ServerDrag = { connectionId: 'sql-1', label: 'SQL-01', server: 'SQL-01' }
    // Hovering a different window ('main') does not render a card inside 'popout-1'.
    await act(async () => {
      serverDrop.set({ drag, hover: { place: 'tab', tabId: 's1', verdict: verdicts.move, insert: false, rect, windowId: 'main' } })
    })
    expect(document.body.querySelector('.server-drop-card')).toBeNull()

    // Hovering 'popout-1' renders the card.
    await act(async () => {
      serverDrop.set({ drag, hover: { place: 'tab', tabId: 's1', verdict: verdicts.move, insert: false, rect, windowId: 'popout-1' } })
    })
    expect(document.body.querySelector('.server-drop-card')).not.toBeNull()

    // If a landing arrives for 'popout-1' after the tab has moved out of 'popout-1', finishLanding cleans it up.
    await act(async () => {
      serverDrop.set({ landing: { seq: 7, tabId: 's1', from: rect, label: 'SQL-01', connectionId: 'sql-1', arrived: true, windowId: 'popout-1' } })
    })
    expect(serverDrop.finishLanding).toHaveBeenCalledWith(7)

    // If popout-1 itself closed before landing arrived, Main's ServerDropLayer finishes the orphaned landing.
    const mainWorkbench = {
      ...workbench,
      editorGroups: { windowOf: () => undefined }
    } as unknown as Workbench
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: mainWorkbench, children: createElement(ServerDropLayer, { root: areaRoot }) }))
    })
    await act(async () => {
      serverDrop.set({ landing: { seq: 8, tabId: 's1', from: rect, label: 'SQL-01', connectionId: 'sql-1', arrived: true, windowId: 'popout-1' } })
    })
    expect(serverDrop.finishLanding).toHaveBeenCalledWith(8)
  })
})
