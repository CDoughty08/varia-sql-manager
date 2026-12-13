import { describe, expect, it, vi } from 'vitest'
import { planLimits, type PlanDocument } from '../src/shared/plans'
import { MountedPlans, PlanReservation, mountedLimits } from '../src/renderer/src/plans/mounted-plans'
import { PlanPreparationCache, preparationLimits } from '../src/renderer/src/plans/preparation'
import { LabelPool } from '../src/renderer/src/plans/labels'
import { layoutPlans } from '../src/renderer/src/plans/layout'
import { card, intersects, SpatialIndex } from '../src/renderer/src/plans/geometry'
import { planTopology } from '../src/renderer/src/plans/live-model'
import { loadPlanSources, type PlanSource } from '../src/renderer/src/plans/sources'
import { largePlan } from './fixtures/plans/large'

const document: PlanDocument = { version: '', build: '', notices: [], statements: [{ id: 's', text: 'SELECT 1', type: 'SELECT', estimatedCost: null, warnings: [], nodes: [
  { id: 'n', parentId: null, nodeId: '0', physicalOp: 'Scan', logicalOp: 'Scan', object: '', estimatedRows: 1, estimatedCost: null, actualRows: null, elapsedMs: null, cpuMs: null, executions: null, warnings: [], properties: [] }
] }] }
const signal = () => new AbortController().signal
const source = (key = '1:7:0') => ({ key, result: { generation: 1, resultId: 7 }, label: 'Plan', read: vi.fn(async () => '<ShowPlanXML/>') })
const parser = () => vi.fn(async () => ({ ok: true as const, value: document }))

describe('mounted plan memory', () => {
  const sample = (count: number) => [{ ...document.statements[0], nodes: Array(count).fill(document.statements[0].nodes[0]) }]

  it('charges shared models once, reserves each graph and yields an inactive viewer before a visible one', () => {
    const pool = new MountedPlans(), model = sample(8_000)
    const first = new PlanReservation(pool), hidden = new PlanReservation(pool), next = new PlanReservation(pool)
    first.active = next.active = true
    expect(first.reserve([model])).toBe(true)
    expect(hidden.reserve([model])).toBe(true)
    expect(pool.stats).toMatchObject({ nodes: 8_000, layoutNodes: 16_000, viewers: 2 })
    expect(next.reserve([sample(6_000)])).toBe(true)
    expect(hidden.isPaused()).toBe(true)
    expect(first.isPaused()).toBe(false)
    expect(pool.stats).toMatchObject({ nodes: 14_000, layoutNodes: 14_000 })
    // A late request for a paused viewer does not restart or displace its neighbor.
    expect(hidden.reserve([model])).toBe(false)
    expect(next.isPaused()).toBe(false)
  })

  it('keeps the small hidden view when displacing one large view is sufficient', () => {
    const pool = new MountedPlans(), visible = new PlanReservation(pool), incoming = new PlanReservation(pool)
    const small = new PlanReservation(pool), large = new PlanReservation(pool)
    visible.active = incoming.active = true
    visible.reserve([sample(5_000)])
    small.reserve([sample(10)])
    large.reserve([sample(9_000)])
    expect(incoming.reserve([sample(8_000)])).toBe(true)
    expect(large.isPaused()).toBe(true)
    expect(small.isPaused()).toBe(false)
    expect(pool.stats.nodes).toBe(13_010)
  })

  it('restores a tentative victim that did not contribute to the exhausted allowance', () => {
    const pool = new MountedPlans(), big = new PlanReservation(pool), text = new PlanReservation(pool)
    const incoming = new PlanReservation(pool), hugeText = sample(1)
    pool.measure(hugeText, mountedLimits.units)
    big.reserve([sample(9_000)])
    text.reserve([hugeText])
    const added = sample(3)
    pool.measure(added, 1)
    incoming.active = true
    expect(incoming.reserve([added])).toBe(true)
    expect(text.isPaused()).toBe(true)
    expect(big.isPaused()).toBe(false)
    expect(pool.stats).toMatchObject({ nodes: 9_003, units: 1 })
  })

  it('charges only accepted XML when the second document exceeds the combined limit', async () => {
    const cache = new PlanPreparationCache()
    const value = { ...document, statements: sample(6_000) }
    const loaded = await cache.load('tab', [source('a'), source('b')], async () => ({ ok: true as const, value }), signal())
    expect(loaded.notices.join(' ')).toContain('combined operator')
    expect(cache.mounted.measure(loaded.statements)).toMatchObject({ nodes: 6_000, units: JSON.stringify(value).length })
    cache.dispose()
  })

  it('never evicts a smaller view in vain and grants both maximum-size comparison sides on explicit load', () => {
    const pool = new MountedPlans(), main = new PlanReservation(pool), inactive = new PlanReservation(pool)
    const compare = new PlanReservation(pool), views = [sample(planLimits.nodes), sample(planLimits.nodes)]
    main.active = compare.active = true
    main.reserve([sample(6_000)])
    inactive.reserve([sample(10)])
    expect(compare.reserve([views[0]], [views[1]])).toBe(false)
    expect(pool.stats.nodes).toBe(6_010)
    expect(inactive.isPaused()).toBe(false)
    compare.load()
    expect(compare.reserve([views[0]], [views[1]])).toBe(true)
    expect(pool.stats).toMatchObject({ nodes: 20_000, layoutNodes: 20_000, viewers: 1 })
    expect(inactive.isPaused()).toBe(true)
    expect(main.isPaused()).toBe(true)
    compare.release()
    expect(pool.stats.nodes).toBe(0)
  })

  it('bounds text even for tiny plans and allows a single valid multi-source view to run alone', () => {
    const pool = new MountedPlans(), large = new PlanReservation(pool), small = new PlanReservation(pool)
    const statements = sample(1)
    pool.measure(statements, mountedLimits.units + 1)
    large.active = small.active = true
    expect(large.reserve([statements])).toBe(true)
    expect(small.reserve([sample(1)])).toBe(false)
    large.release()
    small.load()
    expect(small.reserve([sample(1)])).toBe(true)
    expect(pool.stats.nodes).toBe(1)
  })
})

describe('bounded plan preparation', () => {
  it('bounds whole partial models and cancels an assembly before it starts reading', async () => {
    const cache = new PlanPreparationCache(), parse = parser()
    let resolve!: (xml: string) => void
    const wait = new Promise<string>(done => { resolve = done })
    const active = [1, 2].map(i => cache.load('busy' + i, [source('first'), { ...source('held'), read: () => wait }], parse, signal()))
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(2))
    const blocked = source('queued')
    const later = cache.load('queued', [blocked], parse, signal())
    expect(cache.stats.pending).toBe(2)
    const cancelled = expect(later).rejects.toMatchObject({ name: 'AbortError' })
    cache.close('queued')
    await cancelled
    expect(blocked.read).not.toHaveBeenCalled()
    resolve('<ShowPlanXML/>')
    await Promise.all(active)
    expect(cache.mounted.stats.nodes).toBe(0)
    cache.dispose()
  })
  it('reuses reads and parses across viewer remounts and streaming appends', async () => {
    const cache = new PlanPreparationCache(), parse = parser(), first = source(), second = source('1:8:0')
    const load = (sources = [first]) => loadPlanSources(sources, parse, signal(), (source, signal) => cache.prepare('tab', source, parse, signal))
    const original = await load()
    expect(await load()).toEqual(original)
    expect((await load([first, second])).statements).toHaveLength(2)
    expect(first.read).toHaveBeenCalledTimes(1)
    expect(second.read).toHaveBeenCalledTimes(1)
    expect(parse).toHaveBeenCalledTimes(2)
    cache.dispose()
  })
  it('shares an in-flight parse and only cancels its read when every viewer leaves', async () => {
    const cache = new PlanPreparationCache(), parse = parser(), input = source()
    let finish!: (xml: string) => void
    input.read.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const a = new AbortController(), b = new AbortController()
    const first = cache.prepare('tab', input, parse, a.signal), second = cache.prepare('tab', input, parse, b.signal)
    const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' })
    a.abort(); finish('xml')
    await rejected
    expect((await second).document).toBe(document)
    expect(parse).toHaveBeenCalledTimes(1)
    expect(cache.stats.pending).toBe(0)
    cache.dispose()
  })
  it('reuses an uncancellable backend parse when the last viewer hides and returns before it completes', async () => {
    const cache = new PlanPreparationCache(), input = source(), controller = new AbortController()
    let finish!: (result: { ok: true; value: PlanDocument }) => void
    const pending = new Promise<{ ok: true; value: PlanDocument }>(resolve => { finish = resolve })
    const parse = vi.fn(() => pending)
    const first = cache.prepare('tab', input, parse, controller.signal)
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(1))
    const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    const returned = cache.prepare('tab', input, parse, signal())
    finish({ ok: true, value: document })
    await rejected
    expect((await returned).document).toBe(document)
    expect(input.read).toHaveBeenCalledTimes(1)
    expect(parse).toHaveBeenCalledTimes(1)
    cache.dispose()
  })
  it('keeps a submitted viewer parse cached when it finishes during a switch to XML', async () => {
    const cache = new PlanPreparationCache(), input = source(), viewer = new AbortController()
    let finish!: (result: { ok: true; value: PlanDocument }) => void
    const pending = new Promise<{ ok: true; value: PlanDocument }>(resolve => { finish = resolve })
    const parse = vi.fn(() => pending)
    const load = cache.load('tab', [input], parse, viewer.signal)
    await vi.waitFor(() => expect(parse).toHaveBeenCalledOnce())
    const cancelled = expect(load).rejects.toMatchObject({ name: 'AbortError' })
    viewer.abort()
    await cancelled
    finish({ ok: true, value: document })
    await vi.waitFor(() => expect(cache.stats.pending).toBe(0))
    expect((await cache.load('tab', [input], parse, signal())).statements).toHaveLength(1)
    expect(input.read).toHaveBeenCalledOnce()
    expect(parse).toHaveBeenCalledOnce()
    cache.dispose()
  })
  it('bounds active and queued sources, dropping obsolete reads but counting submitted parses until settlement', async () => {
    const cache = new PlanPreparationCache(), inputs = Array.from({ length: preparationLimits.entries }, (_, i) => source(String(i)))
    let finish!: (result: { ok: true; value: PlanDocument }) => void
    const pending = new Promise<{ ok: true; value: PlanDocument }>(resolve => { finish = resolve })
    const parse = vi.fn(() => pending)
    const settled = Promise.allSettled(inputs.map(input => cache.prepare('tab', input, parse, signal())))
    await expect(cache.prepare('extra', source(), parse, signal())).rejects.toThrow('already in progress')
    expect(parse).toHaveBeenCalledTimes(2)
    expect(cache.stats.pending).toBe(preparationLimits.entries)
    cache.clear()
    expect(cache.stats.pending).toBe(2)
    const next = source('extra')
    const replacement = cache.prepare('next', next, parse, signal())
    await Promise.resolve()
    expect(next.read).not.toHaveBeenCalled()
    finish({ ok: true, value: document })
    expect((await settled).every(result => result.status === 'rejected' && result.reason.name === 'AbortError')).toBe(true)
    expect(inputs.filter(input => input.read.mock.calls.length)).toEqual(inputs.slice(0, 2))
    expect((await replacement).document).toBe(document)
    expect(parse).toHaveBeenCalledTimes(3)
    expect(cache.stats.pending).toBe(0)
    cache.dispose()
  })
  it('queues before XML reads, shares a waiting source and drops the budget of a departed viewer', async () => {
    const cache = new PlanPreparationCache(), parse = parser()
    let finish!: (xml: string) => void
    const held = new Promise<string>(resolve => { finish = resolve })
    const blocker = { ...source(), read: () => held }
    const busy = ['a', 'b'].map(scope => cache.prepare(scope, blocker, parse, signal()))
    const shared = source('shared'), left = new AbortController(), skipped = source('hidden')
    const large = cache.prepare('tab', shared, parse, left.signal)
    const small = cache.prepare('tab', shared, parse, signal(), 1)
    const hidden = cache.prepare('tab', skipped, parse, left.signal)
    const cancelled = Promise.allSettled([large, hidden])
    const limited = expect(small).rejects.toThrow('combined input budget')
    left.abort()
    expect(shared.read).not.toHaveBeenCalled()
    expect(cache.stats.pending).toBe(3)
    finish('xml')
    await limited
    await Promise.all(busy)
    expect((await cancelled).map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(skipped.read).not.toHaveBeenCalled()
    expect(shared.read).toHaveBeenCalledOnce()
    expect(parse).toHaveBeenCalledTimes(2)
    cache.dispose()
  })
  it('does not advance to another source after a queued document closes', async () => {
    const cache = new PlanPreparationCache(), parse = parser()
    let finish!: (xml: string) => void
    const held = new Promise<string>(resolve => { finish = resolve })
    const busy = ['a', 'b'].map(scope => cache.prepare(scope, { ...source(), read: () => held }, parse, signal()))
    const inputs = [source('first'), source('second')]
    const load = cache.load('old', inputs, parse, signal())
    cache.close('old')
    finish('xml')
    await expect(load).rejects.toMatchObject({ name: 'AbortError' })
    await Promise.all(busy)
    for (const input of inputs) expect(input.read).not.toHaveBeenCalled()
    expect(parse).toHaveBeenCalledTimes(2)
    cache.dispose()
  })
  it.each(['close', 'clear', 'release', 'edit', 'other'])('checks invalidation after a warm cache hit on %s', async action => {
    const cache = new PlanPreparationCache(), first = source(), second = source('second'), parse = parser()
    await cache.prepare('old', first, parse, signal())
    const load = cache.load('old', [first, second], parse, signal())
    if (action === 'release') cache.release([first.result])
    else if (action === 'clear') cache.clear()
    else if (action === 'edit') cache.forgetScope('old')
    else cache.close(action === 'other' ? 'other' : 'old')
    if (action === 'other') {
      expect((await load).statements).toHaveLength(2)
      expect(second.read).toHaveBeenCalledOnce()
    } else {
      await expect(load).rejects.toMatchObject({ name: 'AbortError' })
      expect(second.read).not.toHaveBeenCalled()
      expect(cache.stats.parsed.entries).toBe(0)
    }
    cache.dispose()
  })
  it('allows a larger reader to prepare when a budget failure is awaiting delivery', async () => {
    const cache = new PlanPreparationCache(), input = source(), parse = parser()
    const limited = expect(cache.prepare('tab', input, parse, signal(), 1)).rejects.toThrow('combined input budget')
    await Promise.resolve()
    const larger = cache.prepare('tab', input, parse, signal(), 100)
    await limited
    expect((await larger).document).toBe(document)
    expect(parse).toHaveBeenCalledOnce()
    cache.dispose()
  })
  it('admits distinct waiting sources in arrival order even when the first parse fails', async () => {
    const cache = new PlanPreparationCache(), order: string[] = []
    const parse = vi.fn(async (xml: string) => {
      if (xml === '0') throw new Error('Bad XML')
      return { ok: true as const, value: document }
    })
    const runs = Array.from({ length: 8 }, (_, index) => {
      const key = String(index)
      return cache.prepare(key, { key, label: key, read: async () => { order.push(key); return key } }, parse, signal())
    })
    const settled = Promise.allSettled(runs)
    expect(order).toEqual(['0', '1'])
    const outcomes = await settled
    expect(outcomes.filter(result => result.status === 'rejected')).toHaveLength(1)
    expect(order).toEqual(['0', '1', '2', '3', '4', '5', '6', '7'])
    expect(parse).toHaveBeenCalledTimes(8)
    expect(cache.stats.pending).toBe(0)
    cache.dispose()
  })
  it.each([2, 3, 4])('rejects invalidation before delivery, across %s completion microtasks', async depth => {
    for (const valid of [true, false]) {
      const cache = new PlanPreparationCache()
      const parse = valid ? parser() : async () => ({ ok: false as const, error: 'Malformed XML' })
      const prepared = cache.prepare('tab', source(), parse, signal())
      const invalidate = (remaining: number) => queueMicrotask(() => remaining > 1 ? invalidate(remaining - 1) : cache.clear())
      invalidate(depth)
      await expect(prepared).rejects.toMatchObject({ name: 'AbortError' })
      expect(cache.stats.parsed.entries).toBe(0)
      cache.dispose()
    }
  })
  it('invalidates result releases, generations, revisions and document edits, including late replies', async () => {
    const cache = new PlanPreparationCache(), parse = parser(), input = source()
    const prepare = () => cache.prepare('tab', input, parse, signal())
    await prepare()
    cache.rememberLayout('tab', 'topology', layoutPlans([largePlan(5)]), [input])
    cache.release([{ generation: 2, resultId: 7 }])
    expect(cache.stats.parsed.entries).toBe(1)
    cache.release([input.result])
    expect(cache.stats.parsed.entries).toBe(0)
    expect(cache.layout('tab', 'topology')).toBeUndefined()
    await prepare(); cache.clear(); await prepare()
    expect(parse).toHaveBeenCalledTimes(3)
    await cache.prepare('tab', { ...input, revision: 2 }, parse, signal())
    expect(parse).toHaveBeenCalledTimes(4)
    let changed!: () => void
    const dispose = vi.fn()
    cache.watchDocument('tab', callback => { changed = callback; return { dispose } })
    changed()
    expect(cache.stats.parsed.entries).toBe(0)
    const epoch = cache.epoch
    let finish!: (xml: string) => void
    input.read.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const pending = prepare(), rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    cache.close('tab'); finish('xml')
    await rejected
    cache.rememberLayout('tab', 'late', layoutPlans([largePlan(1)]), [], epoch)
    expect(cache.stats.parsed.entries).toBe(0)
    expect(cache.stats.layouts.entries).toBe(0)
    expect(dispose).toHaveBeenCalledTimes(1)
    cache.dispose()
  })
  it('bounds entries, node counts, text units and layouts independently from source lifetime', async () => {
    const cache = new PlanPreparationCache(), parse = parser()
    for (let index = 0; index < preparationLimits.entries + 1; index++) await cache.prepare('tab', source(String(index)), parse, signal())
    expect(cache.stats.parsed.entries).toBe(preparationLimits.entries)
    await cache.prepare('tab', source('0'), parse, signal())
    expect(parse).toHaveBeenCalledTimes(preparationLimits.entries + 2)
    const big = { ...document, statements: [{ ...document.statements[0], nodes: Array(10_000).fill(document.statements[0].nodes[0]) }] }
    for (let index = 0; index < 3; index++) await cache.prepare('tab', source('big' + index), async () => ({ ok: true, value: big }), signal())
    expect(cache.stats.parsed.nodes).toBeLessThanOrEqual(preparationLimits.nodes)
    const text = { ...document, notices: ['x'.repeat(preparationLimits.units + 1)] }
    await cache.prepare('tab', source('text'), async () => ({ ok: true, value: text }), signal())
    expect(cache.stats.parsed.units).toBeLessThanOrEqual(preparationLimits.units)
    const layout = layoutPlans([largePlan(10_000)])
    for (let index = 0; index < 40; index++) cache.rememberLayout('tab', String(index), layout, [])
    expect(cache.stats.layouts.nodes).toBeLessThanOrEqual(preparationLimits.layoutNodes)
    expect(cache.stats.layouts.entries).toBeLessThanOrEqual(preparationLimits.layouts)
    cache.dispose()
    expect(cache.stats.parsed.entries).toBe(0)
  })
  it('keeps the layout of the largest plan a document may hold, so hiding and showing it never lays it out again', () => {
    const cache = new PlanPreparationCache()
    for (const shape of ['wide', 'balanced', 'chain'] as const) {
      const layout = layoutPlans([largePlan(planLimits.nodes, shape)])
      cache.rememberLayout('tab', shape, layout, [])
      expect(cache.layout('tab', shape)).toBe(layout)
      cache.clear()
    }
    cache.dispose()
  })
  it('uses exact ordered topology, omitting counters while distinguishing changed parentage and order', () => {
    const statement = { ...document.statements[0], sourceKey: 'source' }
    const topology = planTopology([statement])
    expect(planTopology([{ ...statement, nodes: statement.nodes.map(n => ({ ...n, actualRows: 100 })) }])).toBe(topology)
    expect(planTopology([{ ...statement, nodes: [...statement.nodes, { ...statement.nodes[0], id: 'child', parentId: 'n' }] }])).not.toBe(topology)
    expect(planTopology([{ ...statement, id: 's:x', nodes: [{ ...statement.nodes[0], id: 'n>parent', parentId: null }] }]))
      .not.toBe(planTopology([{ ...statement, id: 's:x', nodes: [{ ...statement.nodes[0], id: 'n', parentId: 'parent>null' }] }]))
  })
  it('charges cached XML lengths against the combined input budget before parsing the next document', async () => {
    const cache = new PlanPreparationCache(), parse = parser()
    const sources = ['a', 'b', 'c', 'd'].map(key => ({ key, label: key, read: vi.fn(async () => 'x'.repeat(planLimits.characters)) }))
    const load = () => loadPlanSources(sources, parse, signal(), (source, signal, remaining) => cache.prepare('tab', source, parse, signal, remaining))
    expect((await load()).statements).toHaveLength(2)
    expect(parse).toHaveBeenCalledTimes(2)
    expect(sources[3].read).not.toHaveBeenCalled()
    expect((await load()).notices[0]).toContain('combined input budget')
    expect(parse).toHaveBeenCalledTimes(2)
    cache.dispose()
  })
  it('keeps each reader’s combined input budget independent when sharing preparation', async () => {
    const cache = new PlanPreparationCache(), parse = parser(), input = source()
    const small = cache.prepare('tab', input, parse, signal(), 1)
    const rejected = expect(small).rejects.toThrow('combined input budget')
    const large = cache.prepare('tab', input, parse, signal(), 100)
    await rejected
    expect((await large).document).toBe(document)
    expect(input.read).toHaveBeenCalledTimes(1)
    expect(parse).toHaveBeenCalledTimes(1)
    cache.dispose()
  })
  it.each([false, true])('charges malformed XML to the combined budget (cache enabled: %s)', async cached => {
    const cache = new PlanPreparationCache()
    const inputs = ['valid', 'bad', 'overflow', 'unread'].map(key => ({ key, label: key, read: vi.fn(async () => key.padEnd(planLimits.characters, 'x')) }))
    const parse = vi.fn(async (xml: string) => xml.startsWith('valid') ? { ok: true as const, value: document } : { ok: false as const, error: 'Malformed XML' })
    const prepared = cached ? (source: PlanSource, signal: AbortSignal, remaining: number) => cache.prepare('tab', source, parse, signal, remaining) : undefined
    const loaded = await loadPlanSources(inputs, parse, signal(), prepared)
    expect(loaded.statements).toHaveLength(1)
    expect(parse).toHaveBeenCalledTimes(2)
    expect(inputs[3].read).not.toHaveBeenCalled()
    cache.dispose()
  })
})

describe('ordered tree layout', () => {
  it.each(['wide', 'balanced', 'chain'] as const)('places every operator and edge of a 10,000-node %s tree without overlaps', shape => {
    const statement = largePlan(10_000, shape), layout = layoutPlans([statement]), index = new SpatialIndex(layout.nodes)
    expect(layout.nodes).toHaveLength(10_000)
    expect(layout.edges).toHaveLength(9_999)
    const nodes = new Map(layout.nodes.map(node => [node.id, node]))
    for (const node of statement.nodes) {
      const placed = nodes.get(node.id)!
      expect(index.query({ x: placed.x + 1, y: placed.y + 1, width: placed.width - 2, height: placed.height - 2 })).toEqual([placed])
      if (node.parentId) expect(placed.x - nodes.get(node.parentId)!.x).toBe(card.width + card.layerGap)
    }
    for (const edge of layout.edges) {
      expect(edge.points.every(point => Number.isFinite(point.x) && Number.isFinite(point.y))).toBe(true)
      expect(edge.points[0].x).toBeLessThan(edge.points.at(-1)!.x)
    }
  })
  it('preserves SQL child order with unsorted ids, out-of-order parents, forests and empty statements', () => {
    const statement = { id: 's', nodes: [{ id: 'z', parentId: 'root' }, { id: 'a', parentId: 'root' }, { id: 'root', parentId: null }, { id: 'forest', parentId: null }] }
    const layout = layoutPlans([statement, { id: 'empty', nodes: [] }])
    expect(layout.nodes[0].y).toBeLessThan(layout.nodes[1].y)
    expect(layout.nodes[1].y).toBeLessThan(layout.nodes[3].y)
    expect(intersects(layout.statements[0], layout.statements[1])).toBe(false)
    expect(layoutPlans([]).nodes).toEqual([])
  })
  it('routes exact parent/input ports without crossing cards in irregular ordered forests', () => {
    let random = 719
    const next = () => { random = Math.imul(random, 1664525) + 1013904223 | 0; return random >>> 0 }
    for (let sample = 0; sample < 25; sample++) {
      const nodes = Array.from({ length: 200 }, (_, index) => ({ id: String(index), parentId: index % 19 === 0 ? null : String(next() % index) }))
      for (let index = nodes.length - 1; index > 0; index--) { const other = next() % (index + 1); [nodes[index], nodes[other]] = [nodes[other], nodes[index]] }
      const layout = layoutPlans([{ id: String(sample), nodes }]), positions = new Map(layout.nodes.map(node => [node.id, node])), index = new SpatialIndex(layout.nodes)
      for (const parent of nodes) {
        const inputs = nodes.filter(node => node.parentId === parent.id).map(node => positions.get(node.id)!)
        for (let at = 1; at < inputs.length; at++) expect(inputs[at].y).toBeGreaterThan(inputs[at - 1].y)
      }
      const inputs = nodes.filter(node => node.parentId !== null)
      for (let at = 0; at < layout.edges.length; at++) {
        const edge = layout.edges[at], child = positions.get(inputs[at].id)!, parent = positions.get(inputs[at].parentId!)!
        expect(edge.points[0]).toEqual({ x: parent.x + parent.width, y: parent.y + parent.height / 2 })
        expect(edge.points.at(-1)).toEqual({ x: child.x, y: child.y + child.height / 2 })
        for (let point = 1; point < edge.points.length; point++) {
          const a = edge.points[point - 1], b = edge.points[point]
          expect(a.x === b.x || a.y === b.y).toBe(true)
          const hits = index.query({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) })
          expect(hits.filter(node => node !== parent && node !== child)).toEqual([])
        }
      }
    }
  })
  it.each([
    [{ id: 'a', parentId: 'missing' }], [{ id: 'a', parentId: 'a' }],
    [{ id: 'a', parentId: 'b' }, { id: 'b', parentId: 'a' }], [{ id: 'a', parentId: null }, { id: 'a', parentId: null }]
  ])('rejects invalid graphs instead of silently losing edges: %j', (...nodes) => {
    expect(() => layoutPlans([{ id: 'invalid', nodes }])).toThrow()
  })
})

it('keeps label sprites attached to identities when visible query order changes and destroys surplus textures', () => {
  let created = 0
  const destroyed: number[] = [], pool = new LabelPool(() => ++created, () => {}, value => destroyed.push(value), 2)
  pool.begin()
  const original = new Map(['a:op', 'a:caption', 'b:op', 'section:s'].map(key => [key, pool.get(key)]))
  pool.end(); pool.begin()
  expect(pool.get('b:op')).toBe(original.get('b:op'))
  expect(pool.get('section:s')).toBe(original.get('section:s'))
  pool.get('new:op'); pool.end()
  expect(pool.stats).toEqual({ active: 3, spare: 2 })
  pool.begin(); expect(pool.end()).toBe(3)
  expect(pool.stats).toEqual({ active: 0, spare: 2 })
  expect(destroyed).toHaveLength(3)
  pool.dispose()
  expect(new Set(destroyed).size).toBe(created)
})
