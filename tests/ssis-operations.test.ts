import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { compileWhen, evaluateWhen } from '../src/shared/commands/when'
import { liveProbes } from '../src/shared/live/catalog'
import { liveArgsSchemas } from '../src/shared/live/schema'
import { operationStatuses, operationTiles, ssisLimits } from '../src/shared/ssis/catalog'
import { operationStatusOrder, operationStoppable, operationsFilterSubtitle, operationsPresetSpecs, operationsWindows, windowLabel } from '../src/shared/ssis/operations'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import SsisOperations from '../src/renderer/src/ssis/SsisOperations'
import type { LiveGrid, LiveGridSnapshot } from '../src/renderer/src/live/LiveGrid'
import type { LiveSnapshot } from '../src/renderer/src/live/LiveService'
import { probePillStatus } from '../src/renderer/src/live/status'
import type { ExplorerMenuNode } from '../src/renderer/src/menus/targets'
import {
  emptyDetail, filtered, operationsArgs, operationsText, stopNotice, tilePressed, toggleKind, toggleStatus, toggleTile, withText, type SsisOperationsFilters
} from '../src/renderer/src/ssis/SsisOperationsService'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { SsisOperationsArgs } from '../src/shared/ssis/schema'
import { deferred } from './fixtures/documents'
import { showInSeparateGroups } from './fixtures/ssis-split'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'
import type { FakeLiveHandle } from './fixtures/live-handle'

const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const base: SsisOperationsFilters = { windowHours: 24, limit: 1000 }
const finished = (id: number, caller: string) => ({
  overview: {
    id, status: 7, folder: 'Finance', project: 'Loads', package: 'Daily.dtsx', executedAs: 'etl', caller, use32bit: false,
    now: '2026-05-01T10:00:05Z', started: '2026-05-01T10:00:00Z', ended: '2026-05-01T10:00:05Z'
  },
  counts: [], messages: [], truncated: false, tasks: [], tasksTruncated: false, parameters: [], runs: [], dataFlows: []
})
const ssisdb = (connectionId: string, lost = false): ExplorerMenuNode => ({
  id: 9, lost, kind: 'ssisCatalog', connectionId, label: 'SSISDB', ref: { type: 'object', object: { kind: 'ssisCatalog', name: 'SSISDB' } }
})

/** A LiveGrid stand-in whose active row is one operation: its cells as the grid stores them (labels for codes). */
class FakeGrid extends SnapshotStore<LiveGridSnapshot> {
  copy = vi.fn(async (_headers: boolean) => ({ ok: true as const, value: { rows: 1, bytes: 1, truncatedCells: 0, partial: false } }))
  cells: string[] = []
  cleared = 0
  /** The state its owner keeps for it, where a real grid notes that nothing is selected. */
  state?: { cleared?: boolean }
  clearSelection() {
    this.cleared++
    if (this.state) this.state.cleared = true
    this.publish({ ...this.getSnapshot(), activeKey: undefined, selection: undefined })
  }
  setKey(activeKey?: string) { this.publish({ ...this.getSnapshot(), activeKey }) }
  snapshot(key: string, left?: string, read?: Promise<void>, known = true, type = 'Create and start execution') {
    const cells = [key, type, 'Running', 'F', 'P', 'Load.dtsx', '']
    const table = { mode: 'snapshot', descriptor: { rowsAvailable: 2, truncated: true }, handle: { getWindow: async () => { await read; return { count: 1, text: cells } } },
      ...left ? { tracked: { keys: [left], rows: [-1] } } : {} }
    this.publish({ ...known ? { activeKey: key } : {}, selection: { active: { row: 1 } }, table } as unknown as LiveGridSnapshot)
  }
  /** A revision whose active row's key the grid has yet to read. */
  unread(key: string) { this.snapshot(key, undefined, undefined, false) }
  /** Another row of the same revision becomes the active one, its key yet to be read. */
  move(key: string) {
    const { table } = this.getSnapshot()
    Object.assign(table!.handle, { getWindow: async () => ({ count: 1, text: [key, 'Create and start execution', 'Running', 'F', 'P', 'Load.dtsx', ''] }) })
    this.publish({ ...this.getSnapshot(), activeKey: undefined, selection: { active: { row: 2 } } } as unknown as LiveGridSnapshot)
  }
  /** With `read`, the cells arrive only when the test resolves it, as a worker round trip would. */
  select(key: string | undefined, cells: string[] = [], read?: Promise<void>) {
    this.cells = cells
    const handle = { getWindow: async () => { await read; return { first: 0, count: 1, colStart: 0, colEnd: 7, text: cells, flags: new Uint8Array(7) } } }
    this.publish({ newRows: 0, following: true, lost: false, ...key === undefined ? {} : { activeKey: key, selection: { entry: 'live', active: { row: 3, col: 1 }, anchor: { row: 3, col: 1 }, blocks: [] }, table: { handle } } } as unknown as LiveGridSnapshot)
  }
}

function operations(settings: Record<string, unknown> = {}) {
  const fixture = workbenchFixture({ settings })
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('c1'))
  const handle = () => fixture.live.handles.at(-1) as FakeLiveHandle
  return { ...fixture, handle }
}

describe('Integration Services Operations filters', () => {
  it('send only what filters, with the window and limit always', () => {
    expect(operationsArgs(base)).toEqual({ windowHours: 24, limit: 1000 })
    expect(operationsArgs({ ...base, folder: '', prefix: true, kinds: [], statuses: [] })).toEqual({ windowHours: 24, limit: 1000 })
    expect(operationsArgs({ ...base, folder: 'Fin', prefix: true, caller: 'CORP\\etl', kinds: ['execution'], statuses: [2] }))
      .toEqual({ kinds: ['execution'], statuses: [2], folder: 'Fin', prefix: true, caller: 'CORP\\etl', windowHours: 24, limit: 1000 })
    // Whatever the filters, the args pass main's schema for the source.
    for (const filters of [base, { ...base, folder: 'x'.repeat(ssisLimits.name), package: 'p'.repeat(ssisLimits.packageName), prefix: true, windowHours: ssisLimits.operationsWindowHours, limit: ssisLimits.operationsRows }]) {
      expect(liveArgsSchemas['ssis.operations'].safeParse(operationsArgs(filters)).success).toBe(true)
    }
    expect(filtered(base)).toBe(false)
    expect(filtered({ ...base, caller: 'sa' })).toBe(true)
  })
  it('pass main\'s schema exactly where the backend accepts them (the args fixture both suites read)', () => {
    const fixture = JSON.parse(readFileSync('tests/fixtures/live/ssis-operations-args.json', 'utf8')) as { accepted: unknown[]; refused: unknown[] }
    const schema = liveArgsSchemas['ssis.operations']
    expect(fixture.accepted.length).toBeGreaterThanOrEqual(3)
    expect(fixture.refused.length).toBeGreaterThanOrEqual(20)
    expect(fixture.accepted.filter(args => !schema.safeParse(args).success)).toEqual([])
    expect(fixture.refused.filter(args => schema.safeParse(args).success)).toEqual([])
  })
  it('toggle chips, where every value on is no filter, and cut names to the source\'s bounds', () => {
    const one = toggleKind(base, 'deploy')
    expect(one.kinds).toEqual(['deploy'])
    expect(toggleKind(one, 'deploy').kinds).toBeUndefined()
    const all = ['execution', 'validation', 'deploy'].reduce((filters, kind) => toggleKind(filters, kind as 'execution'), base)
    expect(all.kinds).toEqual(['execution', 'validation', 'deploy'])
    expect(toggleKind(all, 'other').kinds).toBeUndefined()
    expect(toggleStatus(toggleStatus(base, 4), 2).statuses).toEqual([2, 4])
    expect(withText(base, 'folder', 'f'.repeat(300)).folder).toHaveLength(ssisLimits.name)
    expect(withText({ ...base, folder: 'x' }, 'folder', '')).toEqual(base)
  })
  it('press a tile for its statuses, and its hours when it counts a window; pressing again shows every status', () => {
    const [running, , failed] = operationTiles
    const pressed = toggleTile({ ...base, windowHours: 168 }, failed)
    expect(pressed).toEqual({ ...base, statuses: [4, 6] })
    expect(tilePressed(pressed, failed)).toBe(true)
    expect(tilePressed(pressed, running)).toBe(false)
    expect(toggleTile(pressed, failed)).toEqual(base)
    expect(toggleTile({ ...base, windowHours: 168 }, running)).toEqual({ ...base, windowHours: 168, statuses: [2] })
  })
  it('selects the entire tile when status chips match but Kind or the time window still restricts the list', () => {
    const [running, , failed] = operationTiles
    const filtered = { ...base, statuses: [2], kinds: ['validation'] as const, folder: 'Finance', caller: 'etl' }
    expect(tilePressed(filtered, running)).toBe(false)
    expect(operationsArgs(toggleTile(filtered, running))).toEqual({ ...base, statuses: [2], folder: 'Finance', caller: 'etl' })
    const short = { ...base, statuses: [6, 4], windowHours: 1 }
    expect(tilePressed(short, failed)).toBe(false)
    expect(toggleTile(short, failed)).toEqual({ ...base, statuses: [4, 6] })
  })
  it('order the status chips as the tiles are, open statuses first, naming every status once', () => {
    expect(operationStatusOrder.slice(0, 2)).toEqual(operationTiles.slice(0, 2).flatMap(tile => tile.statuses))
    expect([...operationStatusOrder].sort((a, b) => a - b)).toEqual(operationStatuses.map(status => status.code))
    expect(operationStatusOrder.indexOf(4)).toBeLessThan(operationStatusOrder.indexOf(7))
    expect(operationStatusOrder.indexOf(7)).toBeLessThan(operationStatusOrder.indexOf(3))
  })
  it('offer the windows D-ssis names, and word others', () => {
    expect(operationsWindows.map(choice => choice.hours)).toEqual([1, 24, 168, 720, ssisLimits.operationsWindowHours])
    expect(windowLabel(24)).toBe('Last 24 hours')
    expect(windowLabel(36)).toBe('Last 36 hours')
  })
  it('stop only running or pending executions and validations', () => {
    expect(operationStoppable(200, 2)).toBe(true)
    expect(operationStoppable(301, 5)).toBe(true)
    expect(operationStoppable(200, 1)).toBe(false)
    expect(operationStoppable(200, 8)).toBe(false)
    expect(operationStoppable(101, 2)).toBe(false)
    expect(operationStoppable(undefined, 2)).toBe(false)
  })
  it('derives the Operations subtitle from active kind/status filters so Clear Filters shows All Operations', () => {
    expect(operationsFilterSubtitle(base)).toBe('All Operations')
    expect(operationsFilterSubtitle({ ...base, statuses: [1, 2, 5, 8] })).toBe('Active Operations')
    expect(operationsFilterSubtitle(withText({ ...base, statuses: [8, 5, 2, 1] }, 'folder', 'Finance'))).toBe('Active Operations')
    expect(operationsFilterSubtitle({ ...base, kinds: ['execution'] })).toBe('All Executions')
    expect(operationsFilterSubtitle({ ...base, kinds: ['validation'] })).toBe('All Validations')
    expect(operationsFilterSubtitle({ ...base, statuses: [4] })).toBeUndefined()
    expect(operationsFilterSubtitle({ ...base, kinds: ['execution'], statuses: [2] })).toBeUndefined()
  })
})

describe('Integration Services Operations documents', () => {
  it('binds Enter only in the Operations list grid, leaving the run and preview grids alone', () => {
    const binding = commandDescriptor('ssis.openExecution').keybindings?.[0]
    expect(binding?.key).toBe('enter')
    const when = compileWhen(binding!.when!)
    const list = { activeDocumentIsSsisOperations: true, liveGridFocus: true, ssisPlace: 'list' }
    expect(evaluateWhen(when, list)).toBe(true)
    expect(evaluateWhen(when, { ...list, liveGridFocus: false })).toBe(false)
    expect(evaluateWhen(when, { ...list, ssisPlace: 'execution' })).toBe(false)
    expect(evaluateWhen(when, { ...list, activeDocumentIsSsisOperations: false })).toBe(false)
  })
  it.each([
    { action: 'Open', running: false }, { action: 'Enter', running: false },
    { action: 'Open', running: true }, { action: 'Enter', running: true }
  ])('$action keeps the preview model, grid and user pause in place (running: $running)', async ({ action, running }) => {
    const { operations: service, api, commands, ssisPlaces, live } = operations()
    const model = finished(81, 'original')
    if (running) model.overview.status = 2
    api.executionSsis.mockResolvedValue({ ok: true, value: { model, elapsedMs: 1 } })
    const id = service.open('c1', 'executions')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select('81', ['81', 'Create and start execution', running ? 'Running' : 'Succeeded', 'Finance', 'Loads', 'Daily.dtsx', ''])
    service.preview(id, 81)
    await settled()
    service.setRunView(id, 'details')
    const preview = service.get(id)!.preview!
    const read = ssisPlaces.run(preview.key)!
    expect(read.model?.overview.id).toBe(81)
    service.executionGridState(id, preview.key).topRow = 17
    const handle = service.executionHandle(id)
    if (running) {
      service.focusPreview(id, true)
      service.togglePause(id)
      expect(handle?.getSnapshot().pausedBy).toBe('user')
    }
    if (action === 'Open') service.go(id, preview)
    else {
      service.focusPreview(id, false)
      await commands.execute('ssis.openExecution', undefined, 'keybinding')
    }
    const page = service.place(id)!
    expect(page).toMatchObject({ kind: 'execution', executionId: 81, view: 'details' })
    expect(service.get(id)?.preview).toBeUndefined()
    expect(ssisPlaces.run(page.key)?.model).toBe(read.model)
    expect(ssisPlaces.run(page.key)?.loading).toBe(false)
    expect(service.executionGridState(id, page.key).topRow).toBe(17)
    expect(api.executionSsis).toHaveBeenCalledTimes(1)
    if (running) {
      expect(service.executionHandle(id)).toBe(handle)
      expect(service.paused(id)).toBe(true)
      expect(live.open).toHaveBeenCalledTimes(2) // The list and its original preview.
    }
    // Previewing that row again must not give the cache ownership of the Forward entry.
    service.step(id, -1)
    service.preview(id, 81)
    expect(service.detailPlace(id)?.key).not.toBe(page.key)
    service.step(id, 1)
    expect(ssisPlaces.run(page.key)?.model).toBe(read.model)
    if (running) expect(live.handles.at(-1)?.spec.paused).toBe(true)
  })
  it('keeps the pending preview read when a double-click opens the row before it finishes', async () => {
    const { operations: service, api, ssisPlaces } = operations()
    const gate = deferred<void>()
    api.executionSsis.mockImplementation(async ({ executionId }) => {
      await gate.promise
      return { ok: true, value: { model: finished(executionId, 'original'), elapsedMs: 1 } }
    })
    const id = service.open('c1', 'executions')
    service.preview(id, 81)
    service.go(id, { kind: 'execution', executionId: 81 })
    const key = service.place(id)!.key
    expect(ssisPlaces.run(key)?.loading).toBe(true)
    gate.resolve()
    await settled()
    expect(ssisPlaces.run(key)?.model?.overview.id).toBe(81)
    expect(api.executionSsis).toHaveBeenCalledTimes(1)
  })
  it('seeds Compare from a finished preview before releasing it and reads only the other side', async () => {
    const { operations: service, api, ssisPlaces } = operations()
    api.executionSsis.mockImplementation(async ({ executionId }) => ({ ok: true, value: { model: finished(executionId, 'original'), elapsedMs: 1 } }))
    const id = service.open('c1', 'executions')
    service.preview(id, 103)
    const key = service.detailPlace(id)!.key
    await vi.waitFor(() => expect(ssisPlaces.run(key)?.model?.overview.id).toBe(103))
    service.go(id, { kind: 'compare', leftExecutionId: 102, rightExecutionId: 103 })
    await vi.waitFor(() => expect(ssisPlaces.compare(service.place(id)!.key)?.model?.right.overview.id).toBe(103))
    expect(ssisPlaces.run(key)).toBeUndefined()
    expect(api.executionSsis.mock.calls.map(([args]) => [args.executionId, args.summaryOnly])).toEqual([[103, undefined], [102, true]])
  })
  it('reuses a finished tab in a comparison only within the same connection generation', async () => {
    const fixture = operations()
    showInSeparateGroups(fixture)
    const { operations: service, api, ssisPlaces, connections } = fixture
    let caller = 'original'
    api.executionSsis.mockImplementation(async ({ executionId }) => ({ ok: true, value: { model: finished(executionId, caller), elapsedMs: 1 } }))
    // Operations follows the replacement first, while the old fixed tab is still in the shared cache.
    const list = service.open('c1', 'executions')
    const fixed = service.openRunTab('c1', 103)
    const runKey = service.place(fixed)!.key
    await vi.waitFor(() => expect(ssisPlaces.run(runKey)?.model?.overview.caller).toBe('original'))
    service.go(fixed, { kind: 'compare', leftExecutionId: 102, rightExecutionId: 103 })
    const key = service.place(list)!.key
    await vi.waitFor(() => expect(ssisPlaces.compare(key)?.model?.right.overview.caller).toBe('original'))
    expect(api.executionSsis.mock.calls.map(([args]) => args.executionId)).toEqual([103, 102])

    caller = 'restored'
    connections.replace('c1', connectionInfo('c1', 2), connectionOptions)
    await vi.waitFor(() => expect(ssisPlaces.compare(key)?.model?.left.overview.caller).toBe('restored'))
    await vi.waitFor(() => expect(ssisPlaces.run(runKey)?.model?.overview.caller).toBe('restored'))
    expect(ssisPlaces.compare(key)?.model?.right.overview.caller).toBe('restored')
  })
  it('keeps grid state across preview visits but drops retained snapshots on a same-id reconnect', async () => {
    const { operations: service, api, ssisPlaces, connections } = operations()
    let caller = 'original'
    api.executionSsis.mockImplementation(async ({ executionId }) => ({ ok: true, value: { model: finished(executionId, caller), elapsedMs: 1 } }))
    const id = service.open('c1', 'executions')
    service.preview(id, 81)
    const key = service.detailPlace(id)!.key
    await vi.waitFor(() => expect(ssisPlaces.run(key)?.model?.overview.caller).toBe('original'))
    const grids = ssisPlaces.run(key)!.grids
    service.closePreview(id)
    service.preview(id, 81)
    await vi.waitFor(() => expect(ssisPlaces.run(key)?.model?.overview.caller).toBe('original'))
    expect(ssisPlaces.run(key)?.grids).toBe(grids)
    service.preview(id, 82)
    const current = service.detailPlace(id)!.key
    await vi.waitFor(() => expect(ssisPlaces.run(current)?.model?.overview.caller).toBe('original'))
    expect(ssisPlaces.run(key)?.generation).toBe(1)

    caller = 'restored'
    connections.replace('c1', connectionInfo('c1', 2), connectionOptions)
    await vi.waitFor(() => expect(ssisPlaces.run(current)?.model?.overview.caller).toBe('restored'))
    expect(ssisPlaces.run(key)).toBeUndefined()
    service.preview(id, 81)
    await vi.waitFor(() => expect(ssisPlaces.run(key)?.model?.overview.caller).toBe('restored'))
    expect(ssisPlaces.run(key)?.generation).toBe(2)
    expect(ssisPlaces.run(key)?.grids).not.toBe(grids)
  })
  it('measures a run\'s messages again where it opens with other room than its preview had, keeping the columns the user sized', async () => {
    const { operations: service, api, ssisPlaces } = operations()
    api.executionSsis.mockImplementation(async ({ executionId }) => ({ ok: true, value: { model: finished(executionId, 'etl'), elapsedMs: 1 } }))
    const id = service.open('c1', 'executions')
    service.preview(id, 81)
    const preview = service.detailPlace(id)!, { key } = preview
    await vi.waitFor(() => expect(ssisPlaces.run(key)?.model).toBeDefined())
    const { messages } = ssisPlaces.run(key)!.grids, live = service.executionGridState(id, key), userSized = new Set([2])
    Object.assign(messages, { sized: true, userSized })
    live.sized = true
    // Another run previewed between, and back.
    service.preview(id, 82)
    service.preview(id, 81)
    expect(ssisPlaces.run(key)!.grids.messages).toBe(messages)
    expect([messages.sized, live.sized]).toEqual([false, false])
    messages.sized = live.sized = true
    service.go(id, { kind: 'execution', executionId: 81 })
    expect(service.place(id)!.key).toBe(key)
    expect([messages.sized, live.sized, messages.userSized]).toEqual([false, false, userSized])
    messages.sized = live.sized = true
    const tab = service.openRunTab('c1', 81), own = service.place(tab)!.key
    expect(ssisPlaces.run(own)!.grids.messages).toBe(messages)
    expect([messages.sized, service.executionGridState(tab, own).sized]).toEqual([false, false])
  })
  it('cancels an in-flight read when moving to a fixed tab and ignores its late result', async () => {
    const { operations: service, api, ssisPlaces } = operations()
    const pending = deferred<Awaited<ReturnType<typeof api.executionSsis>>>()
    api.executionSsis.mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ok: true, value: { model: finished(103, 'fresh'), elapsedMs: 1 } })
    const list = service.openExecution('c1', 103)
    const original = service.place(list)!.key
    const [request] = api.executionSsis.mock.calls[0]!
    const fixed = service.openRunTab('c1', 103)
    const key = service.place(fixed)!.key
    expect(api.cancelSsis).toHaveBeenCalledExactlyOnceWith([request.requestId])
    await vi.waitFor(() => expect(ssisPlaces.run(key)?.model?.overview.caller).toBe('fresh'))
    pending.resolve({ ok: true, value: { model: finished(103, 'stale'), elapsedMs: 1 } })
    await settled()
    expect(ssisPlaces.get(original)).toBeUndefined()
    expect(ssisPlaces.run(key)?.model?.overview.caller).toBe('fresh')
  })
  it('open one document per connection, subscribed with the preset\'s filters and the settings\' window, limit and interval', () => {
    const { operations: service, documents, handle, live } = operations({ 'integrationServices.operationsWindowHours': 48, 'integrationServices.operationsLimit': 500, 'integrationServices.operationsRefreshSeconds': 5 })
    const id = service.open('c1', 'active')
    expect(documents.active).toMatchObject({ id, kind: 'ssisOperations', name: 'Operations - c1.example', connectionId: 'c1', database: 'SSISDB', dirty: false })
    expect(live.open).toHaveBeenCalledTimes(1)
    expect(handle().spec).toEqual({ connectionId: 'c1', source: 'ssis.operations', args: { statuses: [1, 2, 5, 8], windowHours: 48, limit: 500 }, probes: [{ probe: 'ssis.operations.list', intervalMs: 5000 }] })
    expect(handle().owner.key).toBe('tab:' + id)
    expect(service.get(id)).toMatchObject({ preset: 'active', server: 'c1.example', label: 'c1.example', stopping: [] })
    // All Executions on the same connection shows the open document with its own filters, and reads the window again.
    documents.newQuery()
    expect(service.open('c1', 'executions')).toBe(id)
    expect(documents.active?.id).toBe(id)
    expect(live.open).toHaveBeenCalledTimes(1)
    expect(handle().args).toEqual([{ kinds: ['execution'], windowHours: 48, limit: 500 }])
    expect(service.get(id)?.preset).toBe('executions')
    expect(() => service.open('nope', 'operations')).toThrow('Connect to the server first.')
  })
  it('requests all operation kinds when drilling into Running and Succeeded from All Executions', () => {
    const { operations: service, handle } = operations({ 'integrationServices.operationsWindowHours': 48, 'integrationServices.operationsLimit': 500 })
    for (const tile of [operationTiles[0], operationTiles[3]]) {
      const id = service.open('c1', 'executions')
      expect(service.get(id)?.filters.kinds).toEqual(['execution'])
      service.update(id, filters => toggleTile(filters, tile))
      expect(handle().args.at(-1)).toEqual({ windowHours: tile.lastHours ?? 48, limit: 500, statuses: tile.statuses })
      expect(tilePressed(service.get(id)!.filters, tile)).toBe(true)
    }
  })
  it('keeps the tiles\' counts from each sample, follows the interval setting, and clears filters but the window', async () => {
    const { operations: service, handle, settings } = operations()
    const id = service.open('c1', 'operations')
    handle().deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'ssis.operations.list', costMs: 1, effectiveIntervalMs: 2000, metrics: [3, 0, 2, 40, null] }] })
    expect(service.get(id)?.counts).toEqual([3, 0, 2, 40, null])
    await settings.update({ 'integrationServices.operationsRefreshSeconds': 10 })
    expect(handle().probes.at(-1)).toEqual({ probe: 'ssis.operations.list', patch: { intervalMs: 10_000 } })
    expect(handle().args).toEqual([])
    service.update(id, filters => toggleKind(withText(filters, 'caller', 'sa'), 'deploy'))
    expect(handle().args.at(-1)).toEqual({ kinds: ['deploy'], caller: 'sa', windowHours: 24, limit: 1000 })
    // The same args again send nothing.
    service.update(id, filters => ({ ...filters }))
    expect(handle().args).toHaveLength(1)
    service.clearFilters(id)
    expect(handle().args.at(-1)).toEqual({ windowHours: 24, limit: 1000 })
    // Filter updates pass { refresh: true } so paused or load-guarded views refresh immediately (P1-15).
    expect(handle().refreshes).toBe(2)
  })
  it('grays Refresh while the list is paused, and says so when its filters wait for the resume', () => {
    const { operations: service, handle, commands } = operations()
    const id = service.open('c1', 'executions')
    handle().set({ status: 'live' })
    const states = () => [commands.isEnabled('ssis.refreshOperations'), commands.unavailableReason('ssis.refreshOperations'), service.filtersWait(id)]
    expect(states()).toEqual([true, undefined, false])
    service.togglePause(id)
    expect(states()).toEqual([false, operationsText.resumeFirst, false])
    // On their way to the backend, new filters do not wait: rows it holds may answer them. Those they cannot do.
    service.update(id, filters => ({ ...filters, statuses: [4] }))
    expect(states()).toEqual([false, operationsText.resumeFirst, false])
    service.update(id, filters => ({ ...filters, kinds: ['validation'] }))
    handle().argsWait('ssis.operations.list', true)
    expect(states()).toEqual([false, operationsText.resumeFirst, true])
    service.togglePause(id)
    expect(states()).toEqual([true, undefined, false])
  })
  it('says why an empty window may be empty: names match whole unless Names start with is on', () => {
    expect(emptyDetail(base)).toBe(operationsText.permissions)
    expect(emptyDetail({ ...base, statuses: [4], caller: 'sa' })).toBe(operationsText.permissions)
    for (const field of ['folder', 'project', 'package'] as const) {
      expect(emptyDetail(withText(base, field, 'Slow'))).toBe(`${operationsText.wholeNames} ${operationsText.permissions}`)
      expect(emptyDetail({ ...withText(base, field, 'Slow'), prefix: true })).toBe(operationsText.permissions)
    }
  })
  it('previews a click at 90 ms, cancelling a pending keyboard selection and ignoring a context click', async () => {
    const { operations: service, api } = operations()
    const id = service.open('c1', 'executions')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    vi.useFakeTimers()
    try {
      grid.snapshot('81')
      service.choosePreview(id)
      await vi.advanceTimersByTimeAsync(100)
      grid.snapshot('82')
      service.choosePreview(id, 'click')
      await vi.advanceTimersByTimeAsync(89)
      expect(api.executionSsis).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(service.get(id)?.preview?.executionId).toBe(82)
      grid.snapshot('83')
      service.choosePreview(id, 'context')
      await vi.advanceTimersByTimeAsync(400)
      expect(api.executionSsis).toHaveBeenCalledTimes(1)
      expect(service.get(id)?.preview?.executionId).toBe(82)
    } finally { vi.useRealTimers() }
  })
  it('brings the run already previewed back over the list a narrow tab shows only for a click or Space on its row, and not while it has its own tab', async () => {
    const { operations: service, documents } = operations()
    const id = service.open('c1', 'executions')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    vi.useFakeTimers()
    try {
      grid.snapshot('81')
      service.choosePreview(id, 'click')
      await vi.advanceTimersByTimeAsync(100)
      expect(service.get(id)?.preview?.executionId).toBe(81)
      for (const again of [() => service.clickedRow(id), () => service.choosePreview(id, 'keyboard', true)]) {
        service.showList(id, true)
        // A right press, a press that may become a selection of cells, and a key that only moves along the row.
        for (const gesture of ['context', 'click', 'keyboard'] as const) {
          service.choosePreview(id, gesture)
          await vi.advanceTimersByTimeAsync(400)
          expect([gesture, service.get(id)?.listShown]).toEqual([gesture, true])
        }
        again()
        await vi.advanceTimersByTimeAsync(400)
        expect(service.get(id)?.listShown).toBeUndefined()
      }
      // A click on another run does not put off the preview its press asked for.
      service.showList(id, true)
      grid.snapshot('82')
      service.choosePreview(id, 'click')
      await vi.advanceTimersByTimeAsync(60)
      service.clickedRow(id)
      await vi.advanceTimersByTimeAsync(30)
      expect(service.get(id)?.preview?.executionId).toBe(82)
      grid.snapshot('81')
      service.choosePreview(id, 'click')
      await vi.advanceTimersByTimeAsync(100)
      expect(service.get(id)?.preview?.executionId).toBe(81)
      const fixed = service.openRunTab('c1', 81)
      service.showList(id, true)
      service.clickedRow(id)
      await vi.advanceTimersByTimeAsync(400)
      expect(service.get(id)?.listShown).toBe(true)
      // The second click of a double-click goes to that tab, which closes before the click's own preview is due.
      service.clickedRow(id)
      await vi.advanceTimersByTimeAsync(20)
      await documents.close(fixed)
      await vi.advanceTimersByTimeAsync(400)
      expect(service.get(id)?.listShown).toBe(true)
      service.closePreview(id)
      expect(service.get(id)?.listShown).toBeUndefined()
    } finally { vi.useRealTimers() }
  })
  it('moves through rows that are no execution without a word: only Open says why it opens nothing', async () => {
    const { operations: service, notifications } = operations()
    const id = service.open('c1', 'executions')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    vi.useFakeTimers()
    try {
      for (const [key, how] of [['44', 'click'], ['45', undefined]] as const) {
        grid.snapshot(key, undefined, undefined, true, 'Validate project')
        service.choosePreview(id, how)
        await vi.advanceTimersByTimeAsync(400)
        expect(service.get(id)?.selected?.id).toBe(Number(key))
      }
      expect(service.get(id)?.preview).toBeUndefined()
      expect(notifications.getSnapshot().visible).toEqual([])
      await service.selectedExecution(id)
      expect(notifications.getSnapshot().visible.at(-1)?.message).toContain('Operation 45')
    } finally { vi.useRealTimers() }
  })
  it('coalesces keyboard steps at 300 ms and reads only the final row after settling', async () => {
    const { operations: service, api } = operations()
    const id = service.open('c1', 'executions')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    vi.useFakeTimers()
    try {
      for (const key of ['81', '82', '83', '84']) {
        grid.snapshot(key)
        service.choosePreview(id)
        await vi.advanceTimersByTimeAsync(300)
      }
      await vi.advanceTimersByTimeAsync(49)
      expect(api.executionSsis).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(api.executionSsis).toHaveBeenCalledTimes(1)
      expect(service.get(id)?.preview?.executionId).toBe(84)
    } finally { vi.useRealTimers() }
  })
  it('waits for a late key on the same revision, and cancels a preview still queued when closing', async () => {
    const { operations: service, panes } = operations()
    panes.set({ ...panes.getSnapshot(), editor: true })
    const id = service.open('c1', 'executions')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    vi.useFakeTimers()
    try {
      grid.snapshot('42')
      service.choosePreview(id, 'click')
      grid.setKey()
      await vi.advanceTimersByTimeAsync(100)
      expect(service.get(id)?.preview).toBeUndefined()
      grid.setKey('42')
      await vi.advanceTimersByTimeAsync(90)
      expect(service.get(id)?.preview?.executionId).toBe(42)
      grid.snapshot('43')
      service.choosePreview(id)
      await vi.advanceTimersByTimeAsync(20)
      service.closePreview(id)
      await vi.advanceTimersByTimeAsync(350)
      expect(service.get(id)?.preview).toBeUndefined()
    } finally { vi.useRealTimers() }
  })

  it("highlights nothing once the user's own filters took the chosen row away, and leaves a refresh's neighbour to be chosen", async () => {
    const { operations: service, handle, commands, context } = operations()
    const id = service.open('c1', 'operations')
    handle().set({ status: 'live' })
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    /** The grid takes the revision the view holds; `answers`: it was read under the filters shown. */
    const revision = (key: string, answers = true) => {
      if (answers) handle().applyArgs('ssis.operations.list')
      grid.snapshot(key)
    }
    vi.spyOn(handle(), 'table').mockImplementation(() => grid.getSnapshot().table)
    const open = () => commands.isEnabled('ssis.openExecution')
    revision('108')
    expect(open()).toBe(true)
    // A row that leaves in a refresh hands its highlight to a neighbour nobody chose: Open waits until Enter or a menu chooses it.
    revision('107')
    expect([grid.cleared, open()]).toEqual([0, false])
    await commands.execute('ssis.openExecution', undefined, 'keybinding')
    await vi.waitFor(() => expect(service.place(id)).toMatchObject({ kind: 'execution', executionId: 107 }))
    service.step(id, -1)
    service.attachGrid(id, grid as unknown as LiveGrid)
    revision('106')
    expect(open()).toBe(false)
    service.menuOpens({ kind: 'ssisOperations', tabId: id })
    expect([open(), context.getState().ssisOperationStoppable]).toEqual([true, true])
    // A menu opened before the row is read offers both, and they wait for the read.
    revision('105')
    grid.unread('104')
    expect([open(), context.getState().ssisOperationStoppable]).toEqual([false, false])
    service.chooseHighlighted(id)
    expect([open(), context.getState().ssisOperationStoppable]).toEqual([true, true])
    revision('106')
    service.chooseHighlighted(id)
    // The Failed tile: a read already under way ends first with the old filters' rows, which settle nothing.
    service.setFilters(id, { ...service.get(id)!.filters, statuses: [4] })
    revision('106', false)
    expect([grid.cleared, open()]).toEqual([0, true])
    revision('103')
    expect(grid.cleared).toBe(1)
    expect(grid.getSnapshot().selection).toBeUndefined()
    expect([open(), service.get(id)?.selected]).toEqual([false, undefined])
    // Nor is there a row to copy, until the user chooses one.
    const copies = ['ssis.copyOperations', 'ssis.copyOperationsWithHeaders'] as const
    const target = { target: { kind: 'ssisOperations', tabId: id } } as const
    expect(copies.map(command => [commands.isEnabled(command, target), commands.unavailableReason(command, target)])).toEqual(copies.map(() => [false, operationsText.copyNothing]))
    grid.snapshot('103')
    expect(copies.map(command => commands.isEnabled(command, target))).toEqual([true, true])
  })
  it('acts on whatever row the user selects next, by any key or a column header, and still on none a refresh moved to', async () => {
    for (const preset of ['operations', 'executions'] as const) {
      const { operations: service, handle, commands, context } = operations()
      const id = service.open('c1', preset)
      handle().set({ status: 'live' })
      const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
      grid.state = service.gridState(id)
      service.attachGrid(id, grid as unknown as LiveGrid)
      vi.spyOn(handle(), 'table').mockImplementation(() => grid.getSnapshot().table)
      const offered = () => [commands.isEnabled('ssis.openExecution'), context.getState().ssisOperationStoppable]
      /** Left or Right, Select All or a header's press: the grid selects, and nothing else tells the service. */
      const select = (key: string) => { grid.state!.cleared = undefined; grid.move(key) }
      vi.useFakeTimers()
      try {
        grid.snapshot('103')
        service.choosePreview(id, 'context')
        await vi.advanceTimersByTimeAsync(10)
        service.setFilters(id, { ...service.get(id)!.filters, statuses: [2] })
        handle().applyArgs('ssis.operations.list')
        grid.snapshot('108')
        expect([grid.cleared, grid.getSnapshot().selection, offered()]).toEqual([1, undefined, [false, false]])
        select('108')
        expect(offered()).toEqual([true, true])
        grid.setKey('108')
        await vi.advanceTimersByTimeAsync(400)
        expect([service.get(id)?.selected?.id, offered()]).toEqual([108, [true, true]])
        // In a list that previews the chosen run, this one is previewed as after any other key.
        expect(service.get(id)?.preview?.executionId).toBe(preset === 'executions' ? 108 : undefined)
        // It stays chosen through a refresh; a row the refresh moves to instead is not chosen, until the user goes to another.
        grid.snapshot('108')
        expect(offered()).toEqual([true, true])
        grid.snapshot('107')
        expect(offered()).toEqual([false, false])
        select('105')
        grid.setKey('105')
        await vi.advanceTimersByTimeAsync(400)
        expect([service.get(id)?.selected?.id, offered()]).toEqual([105, [true, true]])
        // Selected, but not read before the next refresh put another row in its place.
        select('104')
        grid.unread('102')
        await vi.advanceTimersByTimeAsync(10)
        grid.setKey('102')
        expect(offered()).toEqual([false, false])
      } finally { vi.useRealTimers() }
    }
  })
  it('grays Stop Operation and Open in an open row menu once the row turns out to be one they do not fit', async () => {
    const { operations: service, handle, commands, menus } = operations()
    const id = service.open('c1', 'operations')
    handle().set({ status: 'live' })
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    const target = { kind: 'ssisOperations', tabId: id } as const, args = { target, tabId: id }
    const states = () => (['ssis.stopOperation', 'ssis.openExecution'] as const).map(command => menus.resolve('ssis.operation.context', target).flatMap(item => item.kind === 'command' && item.id === command ? [item.enabled] : []))
    expect(service.readMenuTarget(target)).toBeUndefined()
    // A finished validation, whose cells take a moment: everything is offered until they are there.
    let arrive!: () => void
    grid.select('103', ['103', 'Validate package', 'Failed', 'F', 'P', 'Load.dtsx', ''], new Promise<void>(resolve => { arrive = resolve }))
    const read = service.readMenuTarget(target)
    expect([states(), commands.unavailableReason('ssis.stopOperation', args)]).toEqual([[[true], [true]], undefined])
    arrive()
    expect(await read).toBe(target)
    expect(states()).toEqual([[false], [false]])
    expect(commands.unavailableReason('ssis.stopOperation', args)).toBe(operationsText.notStoppable(103))
    expect(service.readMenuTarget(target)).toBeUndefined()
  })
  it('keeps a choice through a refresh of the list while its row is still the active one, and never moves it to another', async () => {
    const { operations: service, panes } = operations()
    panes.set({ ...panes.getSnapshot(), editor: true })
    const id = service.open('c1', 'executions')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    const previewed = () => service.get(id)?.preview?.executionId
    vi.useFakeTimers()
    try {
      // The list is replaced between the press and its timer, and again before the preview is due.
      grid.snapshot('81')
      service.choosePreview(id, 'click')
      grid.snapshot('82')
      service.choosePreview(id, 'click')
      grid.snapshot('82')
      await vi.advanceTimersByTimeAsync(40)
      grid.snapshot('82')
      await vi.advanceTimersByTimeAsync(60)
      expect(previewed()).toBe(82)
      // The key is still unread when the list is replaced: the revision pressed says which operation it was.
      for (const [pressed, next, before, after] of [['83', '83', 82, 83], ['84', '85', 83, 83]] as const) {
        grid.unread(pressed)
        service.choosePreview(id, 'click')
        grid.setKey()
        grid.unread(next)
        await vi.advanceTimersByTimeAsync(200)
        expect(previewed()).toBe(before)
        grid.setKey(next)
        await vi.advanceTimersByTimeAsync(400)
        expect(previewed()).toBe(after)
      }
      expect(service.get(id)?.selected).toBeUndefined()
      // The chosen revision's rows are gone before the row could be read: the next one reads it for the same choice.
      const gone = Promise.reject(Object.assign(new Error('These results were closed.'), { code: 'RESULT_RELEASED' }))
      gone.catch(() => {})
      grid.snapshot('86', undefined, gone)
      service.choosePreview(id, 'click')
      await vi.advanceTimersByTimeAsync(400)
      expect(previewed()).toBe(83)
      grid.snapshot('86')
      await vi.advanceTimersByTimeAsync(20)
      expect(previewed()).toBe(86)
      // Another row took its place before the timer: no preview, then or when the chosen row is back.
      grid.snapshot('87')
      service.choosePreview(id, 'click')
      grid.snapshot('88')
      await vi.advanceTimersByTimeAsync(400)
      grid.snapshot('87')
      await vi.advanceTimersByTimeAsync(400)
      expect(previewed()).toBe(86)
    } finally { vi.useRealTimers() }
  })
  it('opens the run a double-click chose when a refresh replaces the list between its presses, and never another row\'s', async () => {
    const { operations: service, panes, commands } = operations()
    panes.set({ ...panes.getSnapshot(), editor: true })
    const id = service.open('c1', 'operations')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    const open = () => { let answer: unknown = 'waiting'; void service.selectedExecution(id).then(value => { answer = value?.executionId }); return () => answer }
    vi.useFakeTimers()
    try {
      // The first press chose 102; the next sample is in, its keys still to be read, when the second press asks to open it.
      grid.snapshot('102')
      service.choosePreview(id, 'click')
      await vi.advanceTimersByTimeAsync(10)
      grid.unread('102')
      expect(service.get(id)?.selected).toBeUndefined()
      expect(service.executionSelected(id)).toBe(true)
      const opened = open()
      await vi.advanceTimersByTimeAsync(30)
      expect(opened()).toBe('waiting')
      grid.setKey('102')
      await vi.advanceTimersByTimeAsync(30)
      expect(opened()).toBe(102)
      // Another row took the place of the one chosen.
      grid.unread('103')
      const displaced = open()
      grid.setKey('103')
      await vi.advanceTimersByTimeAsync(30)
      expect(displaced()).toBeUndefined()
      expect(service.executionSelected(id)).toBe(false)
      // Open was asked for on 102, still being read, when another row was chosen: it never opens that one.
      let read = () => {}
      grid.snapshot('102', undefined, new Promise(resolve => { read = resolve }))
      service.choosePreview(id, 'click')
      const asked = open()
      service.choosePreview(id, 'click')
      grid.move('103')
      await vi.advanceTimersByTimeAsync(10)
      read()
      await vi.advanceTimersByTimeAsync(10)
      expect(asked()).toBe('waiting')
      grid.setKey('103')
      await vi.advanceTimersByTimeAsync(30)
      expect(service.get(id)?.selected?.id).toBe(103)
      expect(asked()).toBeUndefined()
      // A press more on the same row, as a third click is, still opens it.
      let again = () => {}
      grid.snapshot('102', undefined, new Promise(resolve => { again = resolve }))
      service.choosePreview(id, 'click')
      await vi.advanceTimersByTimeAsync(10)
      const same = open()
      service.choosePreview(id, 'click')
      await vi.advanceTimersByTimeAsync(10)
      again()
      await vi.advanceTimersByTimeAsync(30)
      expect(same()).toBe(102)
      // One that is never read opens nothing late.
      grid.snapshot('104')
      service.choosePreview(id, 'click')
      await vi.advanceTimersByTimeAsync(10)
      grid.unread('104')
      const late = open()
      await vi.advanceTimersByTimeAsync(2100)
      expect(late()).toBeUndefined()
      // Enter, or the row's menu, before the refreshed list says where the chosen row went: it stands for that choice too,
      // whether its operation was read before the refresh or not.
      for (const known of [true, false]) {
        if (known) grid.snapshot('102')
        else grid.unread('102')
        service.choosePreview(id, 'click')
        if (known) await vi.advanceTimersByTimeAsync(10)
        grid.unread('103')
        service.menuOpens({ kind: 'ssisOperations', tabId: id })
        void commands.execute('ssis.openExecution', undefined, 'keybinding')
        await vi.advanceTimersByTimeAsync(10)
        grid.setKey('103')
        await vi.advanceTimersByTimeAsync(30)
        expect([service.place(id)?.kind, service.get(id)?.selected]).toEqual(['list', undefined])
      }
      // Where the row stayed, Enter opens it.
      grid.snapshot('102')
      service.choosePreview(id, 'click')
      await vi.advanceTimersByTimeAsync(10)
      grid.unread('102')
      void commands.execute('ssis.openExecution', undefined, 'keybinding')
      grid.setKey('102')
      await vi.advanceTimersByTimeAsync(30)
      expect(service.place(id)).toMatchObject({ kind: 'execution', executionId: 102 })
    } finally { vi.useRealTimers() }
  })
  it('never promotes a displaced row to preview or Stop while the selected execution leaves the grid', async () => {
    const { operations: service, api, panes } = operations({ 'integrationServices.confirmStop': false })
    panes.set({ ...panes.getSnapshot(), editor: true })
    // Hold the detail read. The row can leave the list before the catalog returns a run.
    api.executionSsis.mockImplementation(() => new Promise(() => {}))
    const id = service.open('c1', 'executions')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.snapshot('42')
    await settled()
    service.preview(id, 42)
    service.choosePreview(id)
    grid.snapshot('43', '42')
    grid.snapshot('43')
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(service.get(id)?.selected).toBeUndefined()
    expect(service.previewNote(id)).toBe('Not in current results')
    expect(service.detailPlace(id)).toMatchObject({ executionId: 42 })
    await service.requestStop(id)
    expect(api.executeSsis).not.toHaveBeenCalled()
    service.choosePreview(id)
    await vi.waitFor(() => expect(service.get(id)?.selected?.id).toBe(43))
  })

  it('keeps a list Stop through an unrelated preview failure and withdraws a preview Stop on contradictory identity', async () => {
    const { operations: service, api, panes, ssisPlaces, notifications } = operations({ 'integrationServices.confirmStop': true })
    panes.set({ ...panes.getSnapshot(), editor: true })
    const pending = deferred<Awaited<ReturnType<typeof api.executionSsis>>>()
    api.executionSsis.mockReturnValueOnce(pending.promise)
    const id = service.open('c1', 'executions')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select('42', ['42', 'Create and start execution', 'Running', 'Finance', 'Loads', 'Daily.dtsx', ''])
    service.preview(id, 81)
    const key = service.detailPlace(id)!.key
    expect(ssisPlaces.run(key)?.loading).toBe(true)
    expect(service.stoppable(id)).toBe(true)
    expect(service.stoppable(id, true)).toBe(false)
    await service.requestStop(id)
    const listQuestion = service.get(id)?.confirm
    const expectedExecution = { folder: 'Finance', project: 'Loads', package: 'Daily.dtsx' }
    expect(listQuestion).toMatchObject({ id: 42, expectedExecution })
    pending.resolve({ ok: false, code: 'TIMEOUT', error: 'Preview timed out' })
    await vi.waitFor(() => expect(ssisPlaces.run(key)?.error?.code).toBe('TIMEOUT'))
    expect(service.get(id)?.confirm).toBe(listQuestion)
    service.answerStop(id, true, listQuestion)
    expect(api.executeSsis).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'c1', action: { verb: 'stopOperation', operationId: 42, expectedExecution }
    }))
    await vi.waitFor(() => expect(service.get(id)?.stopping).toEqual([]))

    const previewPath = { folder: 'Sales', project: 'Reports', package: 'Weekly.dtsx' }
    const run = (executionId: number) => ({
      overview: { id: executionId, status: 2, ...previewPath, now: '2026-05-01T10:00:05Z', caller: 'etl', executedAs: 'etl', use32bit: false },
      counts: [], messages: [], truncated: false, tasks: [], tasksTruncated: false, parameters: [], runs: [], dataFlows: []
    })
    service.focusPreview(id, true)
    api.executionSsis.mockResolvedValueOnce({ ok: true, value: { model: run(81), elapsedMs: 1 } })
    service.refreshPlace(id)
    await vi.waitFor(() => expect(ssisPlaces.run(key)?.model?.overview.id).toBe(81))
    service.focusPreview(id, false)
    expect(service.actionPlace(id)?.kind).toBe('list')
    expect(service.stoppable(id, true)).toBe(true)
    service.focusPreview(id, true)
    expect(service.actionPlace(id)?.key).toBe(key)
    await service.requestStop(id)
    const previewQuestion = service.get(id)?.confirm
    expect(previewQuestion).toMatchObject({ id: 81, expectedExecution: previewPath })
    api.executionSsis.mockResolvedValueOnce({ ok: true, value: { model: run(82), elapsedMs: 1 } })
    service.refreshPlace(id)
    await vi.waitFor(() => expect(service.get(id)?.confirm).toBeUndefined())
    expect(notifications.getSnapshot().visible.at(-1)?.message).toBe(`${service.get(id)!.label} · ${operationsText.stopSkipped(81)}`)
    expect(service.get(id)?.selected?.id).toBe(42)
    expect(service.stoppable(id)).toBe(false)
    service.answerStop(id, true, previewQuestion)
    expect(api.executeSsis).toHaveBeenCalledTimes(1)
  })

  it('reads the selected operation from the grid and stops it after asking, saying what the catalog answered', async () => {
    const { operations: service, handle, api, context, commands, notifications } = operations()
    const id = service.open('c1', 'active')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select('42', ['42', 'Create and start execution', 'Running', 'Finance', 'Loads', 'Daily.dtsx', ''])
    await settled()
    const expectedExecution = { folder: 'Finance', project: 'Loads', package: 'Daily.dtsx' }
    expect(service.get(id)?.selected).toEqual({ id: 42, type: 200, status: 2, name: 'Daily.dtsx', expectedExecution })
    // Compare With uses the same package path as Stop to list other runs of this package.
    expect(await service.selectedExecution(id)).toEqual({ connectionId: 'c1', executionId: 42, ...expectedExecution })
    expect(context.getState().ssisOperationStoppable).toBe(true)
    expect(evaluateWhen(compileWhen(commandDescriptor('ssis.stopOperation').precondition!), context.getState())).toBe(true)
    await commands.execute('ssis.stopOperation', undefined, 'api')
    expect(service.get(id)?.confirm).toMatchObject({ id: 42, type: 200, status: 2, name: 'Daily.dtsx', expectedExecution, connectionId: 'c1' })
    expect(operationsText.stopQuestion('Daily.dtsx')).toBe('Stop Daily.dtsx? It stops after its current work.')
    // Keep Running: nothing is sent.
    service.answerStop(id, false)
    expect(api.executeSsis).not.toHaveBeenCalled()
    await service.requestStop(id)
    service.answerStop(id, true)
    expect(service.get(id)?.stopping).toEqual([42])
    expect(context.getState().ssisOperationStoppable).toBe(false)
    await settled()
    expect(api.executeSsis).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'c1', action: { verb: 'stopOperation', operationId: 42, expectedExecution } }))
    expect(service.get(id)?.stopping).toEqual([])
    expect(notifications.getSnapshot().visible.at(-1)?.message).toContain(operationsText.stopSent(42))
    // The row turns Stopping on the next sample; reading at once shows it sooner.
    expect(handle().refreshes).toBe(1)
    // A created, a stopping or a finished operation is not offered.
    grid.select('43', ['43', 'Create and start execution', 'Stopping', 'Finance', 'Loads', 'Daily.dtsx', ''])
    await settled()
    expect(service.stoppable(id)).toBe(false)
    grid.select('44', ['44', 'Deploy project', 'Running', '', '', '', 'Loads'])
    await settled()
    expect(service.get(id)?.selected).toEqual({ id: 44, type: 101, status: 2, name: 'Loads' })
    expect(service.stoppable(id)).toBe(false)
    grid.select(undefined)
    expect(service.get(id)?.selected).toBeUndefined()
  })
  it('treats nothing left to stop as information and a refusal as an error, and stops at once when Options says not to ask', async () => {
    const { operations: service, api, notifications } = operations({ 'integrationServices.confirmStop': false })
    const id = service.open('c1', 'active')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select('7', ['7', 'Validate project', 'Pending', '', '', '', 'Loads'])
    await settled()
    api.executeSsis.mockResolvedValueOnce({ ok: true, value: { steps: [], elapsedMs: 1, error: { code: 'ALREADY_FINAL', message: 'Operation 7 has already ended.', retryable: false } } })
    await service.requestStop(id)
    expect(service.get(id)?.confirm).toBeUndefined()
    await settled()
    expect(notifications.getSnapshot().visible.at(-1)?.message).toContain('Operation 7 has already ended.')
    const operation = { id: 7, name: 'Loads' }
    expect(stopNotice(operation, { ok: true, value: { steps: [], elapsedMs: 1, error: { code: 'NOT_STARTED', message: 'Never started.', retryable: false } } })).toMatchObject({ tone: 'info', code: 'NOT_STARTED' })
    expect(stopNotice(operation, { ok: true, value: { steps: [], elapsedMs: 1, error: { code: 'WINDOWS_AUTH_REQUIRED', message: 'Use Windows authentication.', retryable: false } } }))
      .toEqual({ tone: 'error', text: 'Stop Operation failed: Use Windows authentication.', code: 'WINDOWS_AUTH_REQUIRED' })
    expect(stopNotice(operation, { ok: false, error: 'The backend restarted.', code: 'BACKEND_LOST' })).toEqual({ tone: 'error', text: 'Stop Operation failed: The backend restarted.', code: 'BACKEND_LOST' })
  })
  it('offers Stop Operation while the chosen row is read, and decides once its cells are there', async () => {
    const { operations: service, context, api, notifications } = operations()
    const id = service.open('c1', 'operations')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    // A right-click on another row opens the menu at once: the verb must not be greyed while the row is read.
    let release!: () => void
    grid.select('105', ['105', 'Create and start execution', 'Canceled', 'Finance', 'Loads', 'Hourly.dtsx', ''], new Promise(resolve => { release = resolve }))
    expect(service.get(id)?.selected).toEqual({ id: 105, name: 'operation 105', pending: true })
    expect(context.getState().ssisOperationStoppable).toBe(true)
    const asked = service.requestStop(id)
    release()
    await asked
    // Canceled: nothing to stop, said as information; nothing is asked or sent.
    expect(service.get(id)?.selected).toMatchObject({ id: 105, status: 3 })
    expect(notifications.getSnapshot().visible.at(-1)?.message).toContain(operationsText.notStoppable(105))
    expect(service.get(id)?.confirm).toBeUndefined()
    expect(api.executeSsis).not.toHaveBeenCalled()
    expect(context.getState().ssisOperationStoppable).toBe(false)
  })
  it('lets a confirmed stop finish when its document closes, and withdraws one still on its way only when the app closes', async () => {
    const { operations: service, handle, api, documents } = operations({ 'integrationServices.confirmStop': false })
    const id = service.open('c1', 'active')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select('8', ['8', 'Create and start execution', 'Running', 'F', 'P', 'Long.dtsx', ''])
    await settled()
    let answer!: (value: Awaited<ReturnType<typeof api.executeSsis>>) => void
    api.executeSsis.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    await service.requestStop(id)
    await settled()
    // Stop Operation waits for locks as SSMS does, so it may be on its way a while; closing the tab never withdraws it.
    await documents.close(id)
    expect(api.cancelSsis).not.toHaveBeenCalled()
    expect(handle().disposed).toBe(true)
    expect(service.get(id)).toBeUndefined()
    answer({ ok: true, value: { steps: [{ status: 'done', title: 'Stop the operation' }], elapsedMs: 1 } })
    await settled()
    expect(service.get(id)).toBeUndefined()
    // The app closing withdraws a stop still on its way, rather than leave it with nothing to say how it ended.
    const next = service.open('c1', 'active')
    const other = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(next, other as unknown as LiveGrid)
    other.select('9', ['9', 'Create and start execution', 'Running', 'F', 'P', 'Long.dtsx', ''])
    await settled()
    api.executeSsis.mockReturnValueOnce(new Promise(() => {}))
    await service.requestStop(next)
    await settled()
    const requestId = api.executeSsis.mock.calls[1][0].requestId
    service.dispose()
    expect(api.cancelSsis).toHaveBeenCalledWith([requestId])
  })
  it('cancels an in-flight Stop Operation request per operation id and surfaces CANCELLED as an info notice', async () => {
    const fixture = operations({ 'integrationServices.confirmStop': false })
    const { operations: service, api } = fixture
    const id = service.open('c1', 'active')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select('42', ['42', 'Create and start execution', 'Running', 'Finance', 'Loads', 'Daily.dtsx', ''])
    await settled()

    let resolveStop!: (value: Awaited<ReturnType<typeof api.executeSsis>>) => void
    api.executeSsis.mockReturnValueOnce(new Promise(resolve => { resolveStop = resolve }))
    await service.requestStop(id)
    expect(service.get(id)?.stopping).toEqual([42])
    expect(service.canCancelStop(id, 42)).toBe(true)
    expect(service.canCancelStop(id, 99)).toBe(false)

    const workbench = { ...fixture, platform: 'win32' } as unknown as Workbench
    // Avoid mounting LiveGridPane under renderToStaticMarkup (its grid needs a browser).
    fixture.handle().set({ status: 'live', probes: { 'ssis.operations.list': { state: 'unavailable', intervalMs: 2000, effectiveIntervalMs: 2000, reason: 'NOT_SUPPORTED', note: 'n/a' } } })
    const markup = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: createElement(SsisOperations, { documentId: id }) }))
    // In the header, whose popover holds Cancel (ssis-run-render.test.ts).
    expect(markup.slice(0, markup.indexOf('</header>'))).toContain(operationsText.stoppingOperation(42))
    fixture.handle().set({ status: 'live', probes: {} })

    const requestId = api.executeSsis.mock.calls[0][0].requestId
    service.cancelStop(id, 42)
    expect(api.cancelSsis).toHaveBeenCalledWith([requestId])

    const cancelMessage = 'The action was stopped at "Stop the operation"; SQL Server canceled that statement. SQL Server rolled back the stop, but the SSIS Catalog may list the Stop operation it had recorded as Running until SQL Server restarts.'
    resolveStop({ ok: true, value: { steps: [{ title: 'Stop the operation', status: 'cancelled' }], elapsedMs: 50, error: { code: 'CANCELLED', message: cancelMessage, retryable: true } } })
    await settled()
    expect(service.get(id)?.stopping).toEqual([])
    expect(service.canCancelStop(id, 42)).toBe(false)
    expect(fixture.notifications.getSnapshot().visible.at(-1)?.message).toContain(cancelMessage)
    expect(stopNotice({ id: 42, name: 'Daily.dtsx' }, { ok: false, error: 'The operation was canceled.', code: 'CANCELLED' }))
      .toEqual({ tone: 'info', text: 'The operation was canceled.', code: 'CANCELLED' })
  })
  it('says when the server has no catalog, offering neither Refresh nor Pause, and opens again once there may be one', async () => {
    const { operations: service, handle, context, commands } = operations()
    const id = service.open('c1', 'operations')
    expect(commands.isEnabled('ssis.refreshOperations')).toBe(true)
    expect(commands.isEnabled('ssis.pauseOperations')).toBe(true)
    const missing = 'This server has no SSIS Catalog (it may have been deleted).'
    handle().set({ status: 'ended', ended: { ended: 'failed', code: 'CATALOG_MISSING', message: missing, ticks: 0, elapsedMs: 1 }, error: { code: 'CATALOG_MISSING', message: missing } })
    expect(service.ended(id)).toEqual({ code: 'CATALOG_MISSING', message: operationsText.noCatalog, missing: true })
    expect(context.getState()).toMatchObject({ ssisOperationsRefreshable: false, ssisOperationsPausable: false })
    expect(commands.isEnabled('ssis.refreshOperations')).toBe(false)
    expect(commands.isEnabled('ssis.pauseOperations')).toBe(false)
    // SSISDB › All Executions again (the catalog may exist now): the document subscribes again with the preset's filters.
    expect(service.open('c1', 'executions')).toBe(id)
    expect(handle().args.at(-1)).toEqual({ kinds: ['execution'], windowHours: 24, limit: 1000 })
    expect(handle().refreshes).toBe(1)
    handle().set({ status: 'live', ended: undefined, error: undefined })
    expect(service.ended(id)).toBeUndefined()
    expect(commands.isEnabled('ssis.refreshOperations')).toBe(true)
  })
  it('offers Refresh for a view that failed, and subscribes again on Refresh or new filters', async () => {
    const { operations: service, handle, commands } = operations()
    const id = service.open('c1', 'active')
    handle().set({ status: 'ended', ended: { ended: 'failed', code: 'PERMISSION_DENIED', message: 'This login cannot read the SSIS Catalog.', ticks: 0, elapsedMs: 1 }, error: { code: 'PERMISSION_DENIED', message: 'This login cannot read the SSIS Catalog.' } })
    expect(service.ended(id)).toEqual({ code: 'PERMISSION_DENIED', message: 'This login cannot read the SSIS Catalog.', missing: false })
    expect(commands.isEnabled('ssis.refreshOperations')).toBe(true)
    expect(commands.isEnabled('ssis.pauseOperations')).toBe(false)
    await commands.execute('ssis.refreshOperations', undefined, 'api')
    expect(handle().refreshes).toBe(1)
    service.update(id, filters => toggleKind(filters, 'deploy'))
    expect(handle().args.at(-1)).toMatchObject({ kinds: ['deploy'] })
    expect(handle().refreshes).toBe(2)
    // A refused subscription (main's BUSY) is a failure too; a disconnect is not (a Reconnect resumes the view).
    handle().set({ status: 'ended', ended: undefined, error: { code: 'BUSY', message: 'Too many live views.' } })
    expect(service.ended(id)).toMatchObject({ code: 'BUSY', missing: false })
    handle().set({ status: 'ended', ended: { ended: 'disconnected', ticks: 1, elapsedMs: 1 }, error: undefined })
    expect(service.ended(id)).toBeUndefined()
    expect(commands.isEnabled('ssis.refreshOperations')).toBe(false)
  })
  it('gives filters that change without the server to the view a Reconnect resumes, and reads nothing for them', () => {
    const { operations: service, connections, handle } = operations()
    const id = service.open('c1', 'operations')
    connections.remove('c1')
    expect(service.connected(id)).toBe(false)
    service.update(id, filters => ({ ...filters, folder: 'Finance' }))
    expect(handle().args.at(-1)).toMatchObject({ folder: 'Finance' })
    expect(handle().refreshes).toBe(0)
  })
  it('logs nothing when the rows a selected operation is read from are gone, only what went wrong otherwise', async () => {
    const { operations: service, connections } = operations()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    cleanups.push(() => log.mockRestore())
    const id = service.open('c1', 'operations')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    const fail = async (error: Error, meanwhile?: () => void) => {
      const read = deferred<void>()
      grid.select(String(80 + log.mock.calls.length), [], read.promise.then(() => { throw error }))
      meanwhile?.()
      read.resolve()
      await settled()
    }
    await fail(Object.assign(new Error('These results were closed.'), { code: 'RESULT_RELEASED' }))
    expect(service.get(id)!.selected).toBeUndefined()
    expect(log).not.toHaveBeenCalled()
    await fail(new Error('broken'))
    expect(log).toHaveBeenCalledTimes(1)
    // The disconnect that closed them answers for the read too.
    await fail(new Error('closed'), () => connections.remove('c1'))
    expect(log).toHaveBeenCalledTimes(1)
  })
  it('pauses and resumes, and copies the selected rows', async () => {
    const { operations: service, handle, context, commands, notifications } = operations()
    const id = service.open('c1', 'operations')
    handle().set({ status: 'live' })
    await commands.execute('ssis.pauseOperations', undefined, 'api')
    expect(handle().paused).toEqual([true])
    expect(context.getState().ssisOperationsPaused).toBe(true)
    await commands.execute('ssis.pauseOperations', undefined, 'api')
    expect(handle().paused).toEqual([true, false])
    expect(context.getState().ssisOperationsPaused).toBe(false)
    await commands.execute('ssis.refreshOperations', undefined, 'api')
    expect(handle().refreshes).toBe(1)
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.snapshot('108')
    await commands.execute('ssis.copyOperationsWithHeaders', undefined, 'api')
    expect(grid.copy).toHaveBeenCalledWith(true)
    grid.copy.mockResolvedValueOnce({ ok: false, error: 'This live view stopped; its rows are no longer available.', code: 'RESULT_RELEASED' } as never)
    await commands.execute('ssis.copyOperations', undefined, 'api')
    expect(notifications.getSnapshot().visible.at(-1)).toMatchObject({ severity: 'error', message: `${service.get(id)!.label} · Could not copy the rows: This live view stopped; its rows are no longer available.` })
  })
  it('copies with a header row when the copy column headers setting is on', async () => {
    const { operations: service, handle, commands, settings } = operations()
    const id = service.open('c1', 'operations')
    handle().set({ status: 'live' })
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.snapshot('108')
    await commands.execute('ssis.copyOperations', undefined, 'api')
    expect(grid.copy).toHaveBeenLastCalledWith(false)
    await settings.update({ 'queryResults.grid.copyColumnHeaders': true })
    await commands.execute('ssis.copyOperations', undefined, 'api')
    expect(grid.copy).toHaveBeenLastCalledWith(true)
  })
  it('opens from the SSISDB node with its preset, from View on the selection\'s or active document\'s server, and never on a lost one', async () => {
    const fixture = operations()
    const { operations: service, commands, documents, handle } = fixture
    for (const preset of ['active', 'executions', 'validations', 'operations'] as const) {
      const command = operationsPresetSpecs[preset].command
      expect(commands.isEnabled(command, { target: { kind: 'explorer', node: ssisdb('c1', true) } })).toBe(false)
      await commands.execute(command, { target: { kind: 'explorer', node: ssisdb('c1') } }, 'api')
      expect(service.get(documents.getSnapshot().activeId)?.preset).toBe(preset)
    }
    expect(handle().args.map(args => { const value = args as SsisOperationsArgs; return value.kinds ?? value.statuses ?? 'all' })).toEqual([['execution'], ['validation'], 'all'])
    // From View with one connected server, and none once it is lost.
    await commands.execute('ssis.allOperations', undefined, 'api')
    expect(documents.getSnapshot().documents.filter(document => document.kind === 'ssisOperations')).toHaveLength(1)
    fixture.api.push(readyBackend(2))
    expect(commands.isEnabled('ssis.allOperations')).toBe(false)
    expect(service.stoppable(documents.getSnapshot().activeId)).toBe(false)
  })
  it('refuses server-name-only reconnect and leaves Stop Operation disabled', async () => {
    const { operations: service, connections, targets, api } = operations()
    const id = service.open('c1', 'active')
    const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select('42', ['42', 'Create and start execution', 'Running', 'Finance', 'Loads', 'Daily.dtsx', ''])
    await settled()
    expect(service.stoppable(id)).toBe(true)
    connections.markLostBefore(2)
    connections.replace('c1', { ...connectionInfo('c2', 2), server: 'C1.EXAMPLE', login: 'another-account' }, connectionOptions)
    targets.retarget('c1', 'c2')
    expect(service.get(id)?.connectionId).toBe('c1')
    expect(service.stoppable(id)).toBe(false)
    await service.requestStop(id)
    expect(api.executeSsis).not.toHaveBeenCalled()
  })
  it('applies a new Show at most to open documents at once', async () => {
    const { operations: service, handle, settings } = operations()
    const id = service.open('c1', 'executions')
    await settings.update({ 'integrationServices.operationsLimit': 5000 })
    expect(service.get(id)?.filters.limit).toBe(5000)
    expect(handle().args.at(-1)).toEqual({ kinds: ['execution'], windowHours: 24, limit: 5000 })
  })
  it('H7: sends refresh only when Operations filters widen past the fetched window or the window is truncated', () => {
    const { operations: service, handle } = operations()
    const id = service.open('c1', 'operations')
    const h = handle()
    const setArgs = vi.spyOn(h, 'setArgs')
    // Seed an untruncated table so the fetched superset (unfiltered 24h) is known in memory.
    h.tables.set('ssis.operations.list:0', { descriptor: { rowsAvailable: 3, truncated: false, columns: [] } } as never)
    h.deliver({ type: 'live.tick', seq: 1, sampledAt: 1000, samples: [{ probe: 'ssis.operations.list', costMs: 1, effectiveIntervalMs: 2000 }] })
    // Narrowing by kind, status or shorter window omits { refresh: true } so the backend recomputes in memory.
    service.update(id, current => ({ ...current, kinds: ['execution'], statuses: [4], windowHours: 1 }))
    expect(setArgs).toHaveBeenLastCalledWith({ kinds: ['execution'], statuses: [4], windowHours: 1, limit: 1000 }, undefined)
    // Clearing back within the fetched 24h superset also omits { refresh: true }.
    service.clearFilters(id)
    expect(setArgs).toHaveBeenLastCalledWith({ windowHours: 1, limit: 1000 }, undefined)
    // Changing a collation-sensitive text filter or widening past the fetched 24h window passes { refresh: true }.
    service.update(id, current => ({ ...current, folder: 'Finance' }))
    expect(setArgs).toHaveBeenLastCalledWith({ folder: 'Finance', windowHours: 1, limit: 1000 }, { refresh: true })
    service.update(id, current => ({ ...current, windowHours: 168 }))
    expect(setArgs).toHaveBeenLastCalledWith({ folder: 'Finance', windowHours: 168, limit: 1000 }, { refresh: true })
    // When the table is truncated, even narrowing passes { refresh: true }.
    h.tables.set('ssis.operations.list:0', { descriptor: { rowsAvailable: 1000, truncated: 'rowLimit', columns: [] } } as never)
    h.deliver({ type: 'live.tick', seq: 2, sampledAt: 2000, samples: [{ probe: 'ssis.operations.list', costMs: 1, effectiveIntervalMs: 2000 }] })
    service.update(id, current => ({ ...current, statuses: [4] }))
    expect(setArgs).toHaveBeenLastCalledWith({ statuses: [4], folder: 'Finance', windowHours: 168, limit: 1000 }, { refresh: true })
    // When an untruncated narrowed window later hits the row limit on a non-resorted tick (backend switched SQL to narrowed filters),
    // fetchedFilters updates to the narrowed filters so widening back passes { refresh: true }.
    service.clearFilters(id)
    service.update(id, current => ({ ...current, windowHours: 24 }))
    h.tables.set('ssis.operations.list:0', { descriptor: { rowsAvailable: 5, truncated: false, columns: [] } } as never)
    h.deliver({ type: 'live.tick', seq: 3, sampledAt: 3000, samples: [{ probe: 'ssis.operations.list', costMs: 1, effectiveIntervalMs: 2000 }] })
    service.update(id, current => ({ ...current, statuses: [4] }))
    expect(setArgs).toHaveBeenLastCalledWith({ statuses: [4], windowHours: 24, limit: 1000 }, undefined)
    // Now the table hits the limit (1000 rows), then a subsequent untruncated narrowed SQL tick arrives with 100 rows.
    h.tables.set('ssis.operations.list:0', { descriptor: { rowsAvailable: 1000, truncated: false, columns: [] } } as never)
    h.deliver({ type: 'live.tick', seq: 4, sampledAt: 4000, samples: [{ probe: 'ssis.operations.list', costMs: 1, effectiveIntervalMs: 2000 }] })
    h.tables.set('ssis.operations.list:0', { descriptor: { rowsAvailable: 100, truncated: false, columns: [] } } as never)
    h.deliver({ type: 'live.tick', seq: 5, sampledAt: 5000, samples: [{ probe: 'ssis.operations.list', costMs: 1, effectiveIntervalMs: 2000 }] })
    // Widening back via Clear Filters MUST pass { refresh: true } because fetchedFilters is now { statuses: [4] }.
    service.clearFilters(id)
    expect(setArgs).toHaveBeenLastCalledWith({ windowHours: 24, limit: 1000 }, { refresh: true })
  })
  it('keeps Move beside valid when returning to a narrow Operations preview clears previewFocused, and rejects if the preview changes', () => {
    const { operations: service, documents, editorGroups, notifications } = operations()
    const id = service.open('c1', 'executions')
    const query = documents.newQuery().id
    const sync = (left: string[], right: string[], activeGroup = 'left') => editorGroups.update({
      activeGroup,
      groups: [
        { id: 'left', documents: left, active: left.includes(documents.active?.id ?? '') ? documents.active!.id : left[0] },
        { id: 'right', documents: right, active: right.includes(documents.active?.id ?? '') ? documents.active!.id : right[0] }
      ]
    })
    const host = editorGroups.attach({
      move: (tabId, to) => {
        if (!('group' in to)) return
        const snap = editorGroups.getSnapshot().groups
        const left = snap[0]!.documents.filter(doc => doc !== tabId)
        const right = snap[1]!.documents.filter(doc => doc !== tabId)
        if (to.group === 'right') right.unshift(tabId)
        else left.unshift(tabId)
        sync(left, right, to.group)
      },
      focusGroup: vi.fn(), join: vi.fn(), capture: vi.fn(), restore: vi.fn(), focusedDocument: vi.fn(), focusTab: vi.fn()
    })
    cleanups.push(() => host.dispose())
    const stopDocs = documents.subscribe(() => {
      const snap = editorGroups.getSnapshot().groups
      if (!snap.length) return
      const left = [...snap[0]!.documents], right = [...snap[1]!.documents]
      for (const doc of documents.getSnapshot().documents) {
        if (!left.includes(doc.id) && !right.includes(doc.id)) left.unshift(doc.id)
      }
      sync(left, right, editorGroups.getSnapshot().activeGroup)
    })
    cleanups.push(stopDocs)
    documents.activate(id)
    sync([id], [query])
    service.preview(id, 103)
    service.focusPreview(id, true)
    const runId = service.openRunTab('c1', 103, id)
    expect(editorGroups.groupOf(runId)?.id).toBe('left')
    const moveAction = notifications.getSnapshot().visible.at(-1)?.actions?.find(action => action.label === 'Move beside')
    expect(moveAction).toBeDefined()
    // Returning to narrow Operations clears previewFocused while keeping preview on execution 103.
    documents.activate(id)
    service.focusPreview(id, false, false)
    expect(service.actionPlace(id)?.kind).toBe('list')
    moveAction!.run()
    expect(editorGroups.groupOf(runId)?.id).toBe('right')

    // Changing the preview to a different run invalidates a pending Move beside offer.
    const second = service.open('c1', 'executions')
    expect(second).toBe(id)
    documents.activate(id)
    service.preview(id, 104)
    service.focusPreview(id, true)
    const run104 = service.openRunTab('c1', 104, id)
    expect(editorGroups.groupOf(run104)?.id).toBe('left')
    const staleMove = notifications.getSnapshot().visible.at(-1)?.actions?.find(action => action.label === 'Move beside')
    expect(staleMove).toBeDefined()
    documents.activate(id)
    service.preview(id, 105)
    staleMove!.run()
    expect(editorGroups.groupOf(run104)?.id).toBe('left')
  })
  it('preserves first-owner precedence and notifies subscribers when disconnected standalone tabs coalesce onto one target', () => {
    const { operations: service, connections } = operations()
    const accept = (targetId: string, id: string, server: string) => {
      const opts = { ...connectionOptions, server }
      const attempt = connections.beginConnect(opts, 1, targetId)!
      expect(connections.accept(
        { ...connectionInfo(id), server },
        opts,
        targetId,
        { principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' } },
        attempt
      ).status).toBe('accepted')
    }
    const target1 = '11111111-1111-4111-8111-111111111111'
    const target2 = '22222222-2222-4222-8222-222222222222'
    const conn1 = '33333333-3333-4333-8333-333333333333'
    const conn2 = '44444444-4444-4444-8444-444444444444'
    accept(target1, conn1, 'one.example')
    accept(target2, conn2, 'two.example')
    const first = service.openRunTab(conn1, 103)
    const second = service.openRunTab(conn2, 103)
    connections.remove(conn1)
    connections.remove(conn2)
    expect([service.shadowed(first), service.shadowed(second)]).toEqual([false, false])
    const updates = vi.fn()
    const stop = service.subscribe(updates)
    cleanups.push(stop)
    expect(service.coalesceTarget(second, target2, target1)).toBe(true)
    expect(updates).toHaveBeenCalledTimes(1)
    expect([service.shadowed(first), service.shadowed(second)]).toEqual([false, true])
    // A live later standalone tab takes precedence over an earlier disconnected tab coalesced onto its target.
    const target3 = '55555555-5555-4555-8555-555555555555'
    const conn3 = '66666666-6666-4666-8666-666666666666'
    accept(target3, conn3, 'three.example')
    const liveLater = service.openRunTab(conn3, 103)
    expect(service.coalesceTarget(first, target1, target3)).toBe(true)
    expect([service.shadowed(first), service.shadowed(liveLater)]).toEqual([true, false])
  })
})

describe('Integration Services Operations document view', () => {
  const cleanups: (() => void)[] = []
  afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
  function view() {
    const fixture = operations()
    const workbench = { ...fixture, platform: 'win32' } as unknown as Workbench
    const id = fixture.operations.open('c1', 'operations')
    const html = () => renderToStaticMarkup(createElement(WorkbenchProvider, { workbench, children: createElement(SsisOperations, { documentId: id }) }))
    return { ...fixture, id, html }
  }
  // The grid itself needs a browser, so these draw the document where it shows no rows: a server that cannot run it, or a view that stopped.
  it('names the server and SSISDB before a short title, labels its chip rows, and says so where its rows would be when the server cannot run it', () => {
    const { html, handle } = view()
    handle().set({ status: 'live', probes: { 'ssis.operations.list': { state: 'unavailable', intervalMs: 2000, effectiveIntervalMs: 2000, reason: 'NOT_SUPPORTED', note: 'The SSIS Catalog is not supported on SQL Server on Linux.' } } })
    const markup = html()
    expect(markup).toContain('Operations are not available')
    expect(markup).toContain('The SSIS Catalog is not supported on SQL Server on Linux.')
    expect(markup).toMatch(/<h1 class="document-title"[^>]*>Operations<\/h1>/)
    expect(markup).toContain('title="c1.example"')
    expect(markup).not.toContain('Integration Services Catalogs')
    expect(markup).toContain('aria-label="Operation counts"')
    expect(markup).toMatch(/<span class="ssis-filter-label" aria-hidden="true">Kind<\/span><div class="chip-group" role="group" aria-label="Kind">/)
    expect(markup).toMatch(/<span class="ssis-filter-label" aria-hidden="true">Status<\/span>/)
    // While the view is not out of date, no age badge takes the header's room.
    expect(markup).not.toContain('stale-badge')
  })
  it('replaces its tiles, filters and rows with why it stopped: no catalog, or a failure with Refresh', () => {
    const { html, handle } = view()
    const missing = 'This server has no SSIS Catalog (it may have been deleted).'
    handle().set({ status: 'ended', ended: { ended: 'failed', code: 'CATALOG_MISSING', message: missing, ticks: 0, elapsedMs: 1 }, error: { code: 'CATALOG_MISSING', message: missing } })
    let markup = html()
    expect(markup).toContain('No SSIS Catalog')
    expect(markup).toContain(operationsText.noCatalog)
    expect(markup).not.toContain('aria-label="Operation counts"')
    expect(markup).not.toContain('aria-label="Filters"')
    const centred = () => markup.slice(markup.indexOf('ssis-catalog-problem'))
    expect(centred()).not.toContain('<button')
    expect(markup).not.toContain('Waiting for data')
    handle().set({ ended: { ended: 'failed', code: 'PERMISSION_DENIED', message: 'This login cannot read the SSIS Catalog.', ticks: 0, elapsedMs: 1 }, error: { code: 'PERMISSION_DENIED', message: 'This login cannot read the SSIS Catalog.' } })
    markup = html()
    expect(markup).toContain('This login cannot read the SSIS Catalog.')
    // The header's word for the same command.
    expect(centred()).toMatch(/<button[^>]*>Refresh<\/button>/)
    expect(markup).not.toContain('Retry')
    expect(markup).not.toContain('aria-label="Operation counts"')
    // No catalog and no access are the same centred view, each with its own title.
    expect(markup).toMatch(/<div class="ssis-catalog-problem"><div class="empty-state">.*No access to the SSIS Catalog/)
  })
})

describe('live pill status', () => {
  const snapshot = (patch: Partial<LiveSnapshot>): LiveSnapshot => ({ status: 'live', connectionId: 'c', probes: { 'ssis.operations.list': { state: 'fresh', intervalMs: 2000, effectiveIntervalMs: 2000, series: [] } as never }, ...patch })
  it('maps a view\'s snapshot to the kit\'s states', () => {
    const probe = 'ssis.operations.list', fallback = liveProbes[probe].intervalMs.default
    expect(probePillStatus(snapshot({}), probe, fallback)).toEqual({ state: 'live', intervalMs: 2000 })
    expect(probePillStatus(snapshot({ probes: { [probe]: { state: 'fresh', intervalMs: 2000, effectiveIntervalMs: 4000 } as never } }), probe, fallback)).toEqual({ state: 'slowed', intervalMs: 2000, effectiveMs: 4000 })
    expect(probePillStatus(snapshot({ status: 'paused', pausedBy: 'hidden' }), probe, fallback)).toEqual({ state: 'paused', intervalMs: 2000, pausedBy: 'hidden' })
    expect(probePillStatus(snapshot({ status: 'ended', ended: { ended: 'failed', ticks: 0, elapsedMs: 1 } }), probe, fallback)).toEqual({ state: 'ended', intervalMs: 2000, ended: 'failed' })
    expect(probePillStatus({ status: 'connecting', connectionId: 'c', probes: {} }, probe, fallback)).toEqual({ state: 'connecting', intervalMs: 2000 })
    expect(probePillStatus(snapshot({ status: 'dormant' }), probe, fallback).state).toBe('dormant')
  })
})
