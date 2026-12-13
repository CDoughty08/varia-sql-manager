// @vitest-environment happy-dom
// QOL-12: Cross-Tab Result Comparison & Pinned Baselines — baseline lifecycle, bounded cap & errors, backend restart
// cleanup, cross-tab/baseline diff owner routing, REMOTE_RESULT gating, ComparePopover & PinBaselinePopover UI,
// Memory Popover Baselines visibility & management, and RPC schema/port ownership checks.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import type { ResultColumn, ResultMemoryDetail, ResultsJobProgress, VariaApi } from '../src/shared/contracts'
import type { PortMessage } from '../src/shared/ipc/port-messages'
import { validateRequest, validateResult } from '../src/main/validation'
import { ResultsPortHost, type PortMainLike, type ResultsBackend } from '../src/main/backend/results-port'
import { EventBus } from '../src/renderer/src/core/events'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import ComparePopover from '../src/renderer/src/results/ComparePopover'
import { CompareService, maxPinnedBaselines } from '../src/renderer/src/results/CompareService'
import { DerivedJobs } from '../src/renderer/src/results/derived-jobs'
import { ResultsService } from '../src/renderer/src/results/ResultsService'
import { PinnedBaselinesSection, NerdDetails } from '../src/renderer/src/results/NerdMetrics'
import { nerdMetrics } from '../src/renderer/src/results/memory-details'
import { descriptor, fakeResultClient, summaryOf, type FakeHandle } from './fixtures/results'
import { manualTimers } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const col = (name: string, dataType = 'int'): ResultColumn => ({ name, dataType, wire: 'text', nullable: false })

const drawnFixtures = new Set<() => void>()
afterEach(() => { for (const unmount of drawnFixtures) unmount(); drawnFixtures.clear() })

function makeFixture() {
  const client = fakeResultClient()
  const events = new EventBus()
  const timers = manualTimers()
  const progress = new Set<(value: ResultsJobProgress) => void>()
  let nextBaselineId = 500
  const pinBaseline = vi.fn<VariaApi['pinBaseline']>(async (args) => {
    const id = nextBaselineId++
    const label = args.label ?? `Baseline ${id}`
    return {
      ok: true,
      value: {
        descriptor: descriptor(id, {
          generation: args.generation ?? 1,
          index: 0,
          name: label,
          columns: [col('Id'), col('Name', 'nvarchar')],
          rowsRead: 42,
          rowsStored: 42,
          rowsAvailable: 42,
          bytesStored: 4096
        }),
        label,
        createdAt: 1797184800000,
        sourceResultId: args.resultId,
        baselineUsedBytes: 4096,
        baselineLimitBytes: 64 * 1024 * 1024
      }
    }
  })
  const unpinBaseline = vi.fn<VariaApi['unpinBaseline']>(async () => ({
    ok: true,
    value: { unpinned: true, usedBytes: 0, baselineUsedBytes: 0, baselineLimitBytes: 64 * 1024 * 1024 }
  }))
  const renameBaseline = vi.fn<VariaApi['renameBaseline']>(async (args) => ({
    ok: true,
    value: { resultId: args.resultId, label: args.label.trim() }
  }))
  const api = {
    copyResults: vi.fn<VariaApi['copyResults']>(),
    saveResults: vi.fn<VariaApi['saveResults']>(),
    cancelResultsJob: vi.fn<VariaApi['cancelResultsJob']>(),
    onResultsJob: vi.fn<VariaApi['onResultsJob']>(listener => { progress.add(listener); return () => { progress.delete(listener) } }),
    pinBaseline,
    unpinBaseline,
    renameBaseline
  }
  const results = new ResultsService({ client, api, events, frame: callback => callback(), timers: timers.timers, newId: () => crypto.randomUUID() })
  const tabNames = new Map<string, string>([['t1', 'Orders.sql'], ['t2', 'Staging.sql'], ['t3', 'BigQuery.sql']])
  const compare = new CompareService(results, {
    jobs: new DerivedJobs({ timers: timers.timers }),
    api,
    client,
    documentName: tabId => tabNames.get(tabId)
  })
  const loadTab = (tabId: string, queryId: string, sets: ReturnType<typeof descriptor>[]) => {
    results.begin(tabId, queryId)
    for (const value of sets) client.emit(queryId, { type: 'resultSet.opened', descriptor: value })
    void results.finish(tabId, queryId, { summary: summaryOf(sets) })
    return results.getSnapshot()[tabId].sets.map(set => set.key)
  }
  return { client, api, results, compare, tabNames, loadTab, pinBaseline, unpinBaseline, renameBaseline }
}

describe('QOL-12: Pinned Baselines & Cross-Tab Comparison', () => {
  it('pins, renames, unpins, enforces the 8-baseline cap, and clears baselines on backend restart', async () => {
    const f = makeFixture()
    const [k1] = f.loadTab('t1', 'q1', [descriptor(1, { columns: [col('Id'), col('Name', 'nvarchar')], name: 'Before' })])

    expect(f.compare.canPinBaseline('t1', k1)).toMatchObject({ ok: true })
    const pinned = await f.compare.pinBaseline('t1', k1, 'Pre-Migration Snapshot')
    expect('baseline' in pinned).toBe(true)
    if (!('baseline' in pinned)) return
    expect(pinned.baseline.label).toBe('Pre-Migration Snapshot')
    expect(f.compare.getSnapshot().baselines).toHaveLength(1)
    expect(f.compare.hasBaseline(pinned.baseline.resultId)).toBe(true)

    const renamed = await f.compare.renameBaseline(pinned.baseline.resultId, 'Baseline v2')
    expect(renamed).toEqual({ label: 'Baseline v2' })
    expect(f.compare.getSnapshot().baselines[0].label).toBe('Baseline v2')

    // Fill up to the 8-baseline cap and verify the 9th is refused immediately.
    for (let i = 1; i < maxPinnedBaselines; i++) {
      const next = await f.compare.pinBaseline('t1', k1, `Snap ${i + 1}`)
      expect('baseline' in next).toBe(true)
    }
    expect(f.compare.getSnapshot().baselines).toHaveLength(maxPinnedBaselines)
    const ninth = await f.compare.pinBaseline('t1', k1, 'Snap 9')
    expect('error' in ninth && ninth.error).toContain(`Maximum of ${maxPinnedBaselines}`)

    // Unpinning one frees a slot.
    const firstId = f.compare.getSnapshot().baselines[0].resultId
    expect(await f.compare.unpinBaseline(firstId)).toBe(true)
    expect(f.compare.getSnapshot().baselines).toHaveLength(maxPinnedBaselines - 1)
    expect(f.compare.hasBaseline(firstId)).toBe(false)

    // Backend restart (new generation) clears all stale baselines automatically.
    f.client.lose()
    expect(f.compare.getSnapshot().baselines).toHaveLength(0)
    f.compare.dispose()
  })

  it('surfaces TOO_LARGE cleanly when BaselineBudget rejects a large pin', async () => {
    const f = makeFixture()
    const [k1] = f.loadTab('t1', 'q1', [descriptor(1, { columns: [col('Id'), col('Name', 'nvarchar')] })])
    f.pinBaseline.mockResolvedValueOnce({ ok: false, code: 'TOO_LARGE', error: 'Baseline memory limit exceeded.' })

    const outcome = await f.compare.pinBaseline('t1', k1, 'Huge Table')
    expect(outcome).toEqual({ error: 'Baseline memory limit exceeded.', code: 'TOO_LARGE' })
    expect(f.compare.getSnapshot().baselines).toHaveLength(0)
    f.compare.dispose()
  })

  it('gates Pin Baseline and Cross-Tab Compare on windowed BigQuery results (REMOTE_RESULT)', () => {
    const f = makeFixture()
    const [k1] = f.loadTab('t1', 'q1', [descriptor(1, { columns: [col('Id'), col('Name', 'nvarchar')] })])
    const [kRemote] = f.loadTab('t3', 'q3', [descriptor(3, { columns: [col('Id'), col('Name', 'nvarchar')], residence: 'remote', rowsStored: 0, rowsAvailable: 5000 })])

    expect(f.compare.canPinBaseline('t3', kRemote)).toEqual({ ok: false, remote: true, reason: 'Load result into memory first.' })
    expect(f.compare.otherTabTargetsOf('t1', k1)).toHaveLength(0)
    const remotes = f.compare.remoteOtherTabTargetsOf('t1', k1)
    expect(remotes).toHaveLength(1)
    expect(remotes[0].tabId).toBe('t3')
    expect(remotes[0].tabName).toBe('BigQuery.sql')
    f.compare.dispose()
  })

  it('routes cross-tab and baseline diffs with explicit owner set to the local tab handle (never charging BaselineBudget)', async () => {
    const f = makeFixture()
    const [k1] = f.loadTab('t1', 'q1', [descriptor(1, { columns: [col('Id'), col('Name', 'nvarchar')], name: 'Local' })])
    const [k2] = f.loadTab('t2', 'q2', [descriptor(2, { columns: [col('Id'), col('Name', 'nvarchar')], name: 'Other' })])

    // Cross-tab compare: Tab 1 (new) vs Tab 2 (old)
    const otherTargets = f.compare.otherTabTargetsOf('t1', k1)
    expect(otherTargets).toHaveLength(1)
    f.compare.open('t1', k1)
    f.compare.pick('t1', otherTargets[0].id)
    const localHandle = f.results.getSnapshot().t1.sets[0].handle as FakeHandle
    const otherHandle = f.results.getSnapshot().t2.sets[0].handle as FakeHandle

    await f.compare.run('t1')
    expect(otherHandle.diff).toHaveBeenCalledTimes(1)
    const crossArgs = vi.mocked(otherHandle.diff).mock.calls[0]
    expect(crossArgs[0]).toBe(localHandle)
    expect(crossArgs[1]?.owner).toBe(localHandle)

    // Pin a baseline from Tab 2, then compare Tab 1 (new) vs Pinned Baseline (old)
    const pinned = await f.compare.pinBaseline('t2', k2, 'Saved Baseline')
    expect('baseline' in pinned).toBe(true)
    if (!('baseline' in pinned)) return
    const baselineTargets = f.compare.baselineTargetsOf('t1', k1)
    expect(baselineTargets).toHaveLength(1)
    f.compare.open('t1', k1)
    f.compare.pick('t1', baselineTargets[0].id)
    await f.compare.run('t1')
    const baseHandle = pinned.baseline.handle as FakeHandle
    expect(baseHandle.diff).toHaveBeenCalledTimes(1)
    // Owner MUST be the local tab's handle so working memory & diff output are charged to Tab 1, never BaselineBudget!
    expect(vi.mocked(baseHandle.diff).mock.calls[0][1]?.owner).toBe(localHandle)

    // Verify closedReason updates when the baseline is unpinned
    const compKey = f.results.getSnapshot().t1.comparisons[1].key
    expect(f.compare.closedReason('t1', compKey)).toBeUndefined()
    await f.compare.unpinBaseline(pinned.baseline.resultId)
    expect(f.compare.closedReason('t1', compKey)).toContain('Saved Baseline')
    f.compare.dispose()
  })

  it('renders ComparePopover with This tab, Pinned Baselines (N) with inline Rename/Unpin, and Open Results from Other Tabs including Load into Memory action', async () => {
    const f = makeFixture()
    const [k1, k2] = f.loadTab('t1', 'q1', [
      descriptor(1, { index: 0, columns: [col('Id'), col('Name', 'nvarchar')], name: 'Before' }),
      descriptor(2, { index: 1, columns: [col('Id'), col('Name', 'nvarchar')], name: 'After' })
    ])
    f.loadTab('t2', 'q2', [descriptor(3, { index: 0, columns: [col('Id'), col('Name', 'nvarchar')], name: 'Prod' })])
    f.loadTab('t3', 'q3', [descriptor(4, { index: 0, columns: [col('Id'), col('Name', 'nvarchar')], residence: 'remote', rowsStored: 0, rowsAvailable: 2000 })])
    const pinRes = await f.compare.pinBaseline('t1', k1, 'Release 1.0')
    expect('baseline' in pinRes).toBe(true)

    const loadIntoMemory = vi.fn(async () => true)
    ;(f.results as unknown as { loadIntoMemory: typeof loadIntoMemory }).loadIntoMemory = loadIntoMemory
    f.compare.open('t1', k2)

    const workbench = { results: f.results, compare: f.compare } as unknown as Workbench
    const container = document.createElement('div')
    container.setAttribute('data-pane', 'results')
    document.body.append(container)
    const root = createRoot(container)
    const unmount = () => { if (!drawnFixtures.delete(unmount)) return; act(() => { root.unmount(); container.remove() }) }
    drawnFixtures.add(unmount)
    const draw = () => act(() => { root.render(createElement(StrictMode, null, createElement(WorkbenchProvider, { workbench, children: createElement(ComparePopover, { tabId: 't1', tab: f.results.getSnapshot().t1 }) }))) })
    draw()

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Compare"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('This tab')
    expect(dialog.textContent).toContain('Pinned Baselines (1)')
    expect(dialog.textContent).toContain('Release 1.0')
    expect(dialog.textContent).toContain('Open Results from Other Tabs')
    expect(dialog.textContent).toContain('Staging · Prod')
    expect(dialog.textContent).toContain('Windowed BigQuery')

    const loadBtn = dialog.querySelector<HTMLButtonElement>('.compare-load-remote')!
    expect(loadBtn.textContent).toBe('Load result into memory first')
    act(() => { loadBtn.click() })
    expect(loadIntoMemory).toHaveBeenCalledWith('t3', f.results.getSnapshot().t3.sets[0].key)

    // Inline unpin removes the baseline cleanly
    const unpinBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Unpin baseline Release 1.0"]')!
    await act(async () => { unpinBtn.click() })
    expect(f.unpinBaseline).toHaveBeenCalledTimes(1)
    expect(f.compare.getSnapshot().baselines).toHaveLength(0)

    // Opening Pin as Baseline popover renders inside .state-chip-popover.pin-baseline-popover
    act(() => { f.compare.openPinPicker('t1', k2, 'toolbar') })
    draw()
    const pinDialog = document.querySelector<HTMLElement>('.state-chip-popover.pin-baseline-popover[role="dialog"]')!
    expect(pinDialog).not.toBeNull()
    const pinSubmit = pinDialog.querySelector<HTMLButtonElement>('button[type="submit"]')!
    await act(async () => { pinSubmit.click() })
    expect(f.pinBaseline).toHaveBeenCalledTimes(2)

    unmount()
    f.compare.dispose()
  })

  it('displays every pinned baseline in Memory Popover PinnedBaselinesSection independently of Largest, with Rename, Release, and Release All', () => {
    // 8 large live results fill `largest` completely; small pinned baselines are NOT in `largest`, yet MUST appear in `baselines`!
    const detail: ResultMemoryDetail = {
      logicalBytes: 80_000_000,
      storedBytes: 80_000_000,
      compressedBytes: 0,
      packedLogicalBytes: 0,
      cacheBytes: 0,
      windowCacheBytes: 0,
      baselineUsedBytes: 2048,
      baselineLimitBytes: 64 * 1024 * 1024,
      codec: { name: 'zstd', level: 2, pagesPacked: 0, pagesUnpacked: 0, packInputBytes: 0, packMicroseconds: 0, unpackOutputBytes: 0, unpackMicroseconds: 0, cacheHits: 0, cacheLookups: 0, lastUnpackMicroseconds: 0 },
      heap: { committedBytes: 100_000_000, freeBytes: 20_000_000 },
      largest: Array.from({ length: 8 }, (_, i) => ({
        resultId: i + 1,
        logicalBytes: 10_000_000,
        storedBytes: 10_000_000,
        state: 'raw' as const
      })),
      baselines: [
        { resultId: 901, label: 'Tiny Baseline A', rows: 12, logicalBytes: 1024, storedBytes: 1024, state: 'raw', createdAt: 1797184200000 },
        { resultId: 902, label: 'Tiny Baseline B', rows: 25, logicalBytes: 2048, storedBytes: 1024, state: 'packed', createdAt: 1797184500000 }
      ]
    }
    const model = nerdMetrics(detail, id => ({ result: `Result ${id}` }))
    expect(model.biggest.some(row => row.resultId === 901 || row.resultId === 902)).toBe(false)
    expect(model.baselines).toHaveLength(2)
    expect(model.baselines[0].label).toBe('Tiny Baseline A')
    expect(model.baselines[1].stateLabel).toBe('Packed')

    const onRename = vi.fn()
    const onRelease = vi.fn()
    const onReleaseAll = vi.fn()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const unmount = () => { if (!drawnFixtures.delete(unmount)) return; act(() => { root.unmount(); container.remove() }) }
    drawnFixtures.add(unmount)
    act(() => {
      root.render(createElement(NerdDetails, {
        model,
        onRenameBaseline: onRename,
        onReleaseBaseline: onRelease,
        onReleaseAllBaselines: onReleaseAll
      }))
    })
    expect(container.textContent).toContain('Pinned baselines')
    expect(container.textContent).toContain('Tiny Baseline A')
    expect(container.textContent).toContain('Tiny Baseline B')

    const releaseBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Release baseline Tiny Baseline A"]')!
    act(() => { releaseBtn.click() })
    expect(onRelease).toHaveBeenCalledWith(901)

    const releaseAllBtn = [...container.querySelectorAll<HTMLButtonElement>('.memory-close-all')].find(b => b.textContent === 'Release all')!
    act(() => { releaseAllBtn.click() })
    expect(onReleaseAll).toHaveBeenCalledWith([901, 902])

    // Verify PinnedBaselinesSection hides cleanly when empty
    act(() => { root.render(createElement(PinnedBaselinesSection, { baselines: [] })) })
    expect(container.querySelector('.memory-baselines-group')).toBeNull()
    unmount()
  })

  it('validates baseline RPC params/results and enforces ResultsPortHost ownership & owner forwarding on cross-budget diffs', async () => {
    expect(validateRequest('results.pinBaseline', { resultId: 5, label: 'My Baseline', generation: 1 })).toEqual({ resultId: 5, label: 'My Baseline', generation: 1 })
    expect(validateRequest('results.unpinBaseline', { resultId: 5, generation: 1 })).toEqual({ resultId: 5, generation: 1 })
    expect(validateRequest('results.renameBaseline', { resultId: 5, label: 'New Name', generation: 1 })).toEqual({ resultId: 5, label: 'New Name', generation: 1 })
    expect(() => validateRequest('results.renameBaseline', { resultId: 5, label: '   ' })).toThrow()
    expect(validateResult('results.unpinBaseline', { unpinned: true, usedBytes: 0, baselineUsedBytes: 0, baselineLimitBytes: 1024 })).toEqual({ unpinned: true, usedBytes: 0, baselineUsedBytes: 0, baselineLimitBytes: 1024 })
    expect(validateResult('results.renameBaseline', { resultId: 5, label: 'New Name' })).toEqual({ resultId: 5, label: 'New Name' })

    const diffCalls: Array<{ generation: number; params: unknown }> = []
    const posted: PortMessage[] = []
    const messageListeners: Array<(event: { data: unknown }) => void> = []
    const fakePort: PortMainLike = {
      postMessage: msg => { posted.push(structuredClone(msg) as PortMessage) },
      on: ((event: 'message' | 'close', fn: (event: { data: unknown }) => void) => {
        if (event === 'message') messageListeners.push(fn)
        return fakePort
      }) as PortMainLike['on'],
      start: () => {},
      close: () => {}
    }
    const backend = {
      readyGeneration: () => 1,
      diff: (generation: number, params: unknown) => {
        diffCalls.push({ generation, params })
        return {
          done: Promise.resolve({
            descriptor: descriptor(77, { kind: 'diff' }),
            match: { mode: 'auto' as const, columns: ['Id'] }, same: 1, changed: 0, added: 0, removed: 0, soft: 0,
            approximate: false, leftOnly: [], rightOnly: [], repeated: 0, possible: 0, possibleSkipped: false,
            nothingPaired: false, columnChanges: [], trailingHidden: 0, overview: [], units: 0, layout: 'unified' as const
          }),
          cancel: () => {}
        }
      },
      close: vi.fn(async () => ({ closed: 0 }))
    } as unknown as ResultsBackend
    const host = new ResultsPortHost({
      backend,
      createChannel: () => ({ port1: fakePort, port2: {} })
    })
    host.backendState({ status: 'ready', generation: 1, pid: 10, runtime: 'test', platform: 'test' })
    host.open({ postMessage: () => {} })
    host.own([descriptor(10), descriptor(20)])
    expect(host.owns(1, 10)).toBe(true)

    for (const fn of messageListeners) fn({ data: { t: 'diff', rid: 1, generation: 1, resultId: 10, right: 20, exact: false, context: -1, owner: 20 } })
    await new Promise(resolve => setImmediate(resolve))
    expect(diffCalls).toHaveLength(1)
    expect(diffCalls[0].params).toMatchObject({ left: 10, right: 20, owner: 20 })

    // Invalid owner (neither left nor right) is rejected with INVALID_REQUEST
    for (const fn of messageListeners) fn({ data: { t: 'diff', rid: 2, generation: 1, resultId: 10, right: 20, exact: false, context: -1, owner: 30 } })
    await new Promise(resolve => setImmediate(resolve))
    expect(posted.some(m => m.t === 'end' && m.rid === 2 && !m.ok && m.code === 'INVALID_REQUEST')).toBe(true)

    // Disowned baseline/result is rejected with RESULT_UNAVAILABLE
    host.disownResult(1, 10)
    expect(host.owns(1, 10)).toBe(false)
    for (const fn of messageListeners) fn({ data: { t: 'diff', rid: 3, generation: 1, resultId: 10, right: 20, exact: false, context: -1, owner: 20 } })
    await new Promise(resolve => setImmediate(resolve))
    expect(posted.some(m => m.t === 'end' && m.rid === 3 && !m.ok && m.code === 'RESULT_UNAVAILABLE')).toBe(true)
  })
})
