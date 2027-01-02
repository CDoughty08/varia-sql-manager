// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { QueryHistoryApi } from '../src/shared/contracts'
import {
  buildSqlPreview,
  redactCredentialDdl,
  type QueryHistoryEntry,
  type QueryHistoryListParams,
  type QueryHistoryPersistenceMode,
  type QueryHistoryRecordInput
} from '../src/shared/query-history'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import QueryHistoryPanel from '../src/renderer/src/history/QueryHistoryPanel'
import { QueryHistoryOptionsSection } from '../src/renderer/src/settings/QueryHistoryOptionsSection'
import { modifiedPane } from './fixtures/diff-pane'
import { deferred } from './fixtures/documents'
import { connectionInfo, connectionOptions, queryOutput, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function createFakeHistoryApi(initialMode: QueryHistoryPersistenceMode = 'encrypted') {
  const entries: QueryHistoryEntry[] = []
  const payloads = new Map<string, string>()
  let mode: QueryHistoryPersistenceMode = initialMode
  let reason: 'no-keyring' | undefined = initialMode === 'memory-only' ? 'no-keyring' : undefined
  let pinnedBudgetFull = false

  const statusOf = () => ({
    persistenceMode: mode,
    ...reason ? { persistenceReason: reason } : {},
    entryCount: entries.length,
    pinnedCount: entries.filter(e => e.pinned).length,
    totalPayloadBytes: entries.reduce((sum, e) => sum + e.payloadBytes, 0),
    maxEntries: 1000,
    maxPayloadBytes: 64 * 1024 * 1024,
    ...pinnedBudgetFull ? { pinnedBudgetFull: true } : {}
  })

  const api: QueryHistoryApi = {
    list: vi.fn(async (params?: QueryHistoryListParams) => {
      const needle = params?.search?.trim().toLowerCase()
      const filtered = entries.filter(entry => {
        if (params?.entryId && entry.id !== params.entryId) return false
        if (params?.dialect && entry.dialect !== params.dialect) return false
        if (params?.server && entry.server !== params.server) return false
        if (params?.environment && entry.environment !== params.environment) return false
        if (params?.status && entry.status !== params.status) return false
        if (params?.pinnedOnly && !entry.pinned) return false
        if (needle) {
          const sql = payloads.get(entry.id) ?? ''
          const hay = `${entry.server} ${entry.database ?? ''} ${entry.environment ?? ''} ${sql}`.toLowerCase()
          if (!hay.includes(needle)) return false
        }
        return true
      })
      const offset = params?.offset ?? 0
      const limit = params?.limit ?? filtered.length
      return {
        ok: true as const,
        value: {
          entries: filtered.slice(offset, offset + limit),
          total: filtered.length,
          servers: [...new Set(entries.map(e => e.server))].sort(),
          environments: [...new Set(entries.flatMap(e => e.environment ? [e.environment] : []))].sort(),
          status: statusOf()
        }
      }
    }),
    get: vi.fn(async (entryId: string) => {
      const entry = entries.find(e => e.id === entryId)
      const sqlText = payloads.get(entryId)
      if (!entry || sqlText === undefined) return { ok: true as const, value: null }
      return { ok: true as const, value: { ...entry, sqlText } }
    }),
    record: vi.fn(async (input: QueryHistoryRecordInput) => {
      const { sqlText, redacted } = redactCredentialDdl(input.sqlText, input.dialect)
      const id = crypto.randomUUID().toLowerCase()
      const entry: QueryHistoryEntry = {
        id,
        executedAt: input.executedAt ?? Date.now(),
        dialect: input.dialect,
        server: input.server,
        ...input.target ? { target: input.target } : {},
        ...input.database ? { database: input.database } : {},
        ...input.finalDatabase ? { finalDatabase: input.finalDatabase } : {},
        ...input.environment ? { environment: input.environment } : {},
        status: input.status,
        durationMs: input.durationMs,
        ...input.rowCount !== undefined ? { rowCount: input.rowCount } : {},
        ...input.bytesProcessed !== undefined ? { bytesProcessed: input.bytesProcessed } : {},
        ...input.errorSummary ? { errorSummary: input.errorSummary } : {},
        preview: buildSqlPreview(sqlText),
        charCount: sqlText.length,
        payloadBytes: Buffer.byteLength(sqlText, 'utf8'),
        pinned: false,
        redacted
      }
      entries.unshift(entry)
      entries.sort((a, b) => b.executedAt - a.executedAt)
      payloads.set(id, sqlText)
      return { ok: true as const, value: entry }
    }),
    togglePin: vi.fn(async (entryId: string, pinned?: boolean) => {
      const index = entries.findIndex(e => e.id === entryId)
      if (index < 0) return { ok: true as const, value: null }
      const next = { ...entries[index]!, pinned: pinned ?? !entries[index]!.pinned }
      entries[index] = next
      return { ok: true as const, value: next }
    }),
    delete: vi.fn(async (entryId: string) => {
      const index = entries.findIndex(e => e.id === entryId)
      if (index < 0) return { ok: true as const, value: false }
      entries.splice(index, 1)
      payloads.delete(entryId)
      return { ok: true as const, value: true }
    }),
    clear: vi.fn(async (options?: { readonly keepPinned?: boolean }) => {
      const keep = options?.keepPinned ? entries.filter(e => e.pinned) : []
      const deletedIds = entries.filter(e => !keep.includes(e)).map(e => e.id)
      const deleted = entries.length - keep.length
      entries.splice(0, entries.length, ...keep)
      for (const key of [...payloads.keys()]) {
        if (!keep.some(e => e.id === key)) payloads.delete(key)
      }
      return { ok: true as const, value: { deleted, ...options?.keepPinned && deleted ? { deletedIds } : {} } }
    }),
    status: vi.fn(async () => ({ ok: true as const, value: statusOf() }))
  }

  return {
    api,
    entries,
    setMode(nextMode: QueryHistoryPersistenceMode) {
      mode = nextMode
      reason = nextMode === 'memory-only' ? 'no-keyring' : undefined
    },
    setPinnedBudgetFull(full: boolean) {
      pinnedBudgetFull = full
    }
  }
}

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(fn => fn()) })

async function mountPanel(fixture: ReturnType<typeof workbenchFixture>): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => { root.unmount() })
    container.remove()
  })
  await act(async () => {
    fixture.queryHistory.open()
    root.render(
      createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(QueryHistoryPanel, { documentId: fixture.queryHistory.getSnapshot().documentId! })
      })
    )
    await Promise.resolve()
  })
  return { container, root }
}

async function delayedHistoryInsert(holds?: (tabId: string) => boolean) {
  const fixture = workbenchFixture(holds ? { holds } : {})
  cleanups.push(fixture.dispose)
  const { api } = createFakeHistoryApi()
  Object.assign(fixture.api, { queryHistory: api })
  const recorded = await api.record({ sqlText: 'SELECT 42;', dialect: 'bigquery', server: 'example', status: 'succeeded', durationMs: 5 })
  if (!recorded.ok || !recorded.value) throw new Error('Expected a query history entry')
  const sql = await api.get(recorded.value.id)
  const read = deferred<typeof sql>()
  vi.mocked(api.get).mockClear().mockReturnValue(read.promise)
  return { fixture, api, entryId: recorded.value.id, finish: () => read.resolve(sql) }
}

describe('exact saved entry navigation', () => {
  it('keeps all entries visible when Show all entries beats a pending search', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { api, entries } = createFakeHistoryApi()
    Object.assign(fixture.api, { queryHistory: api })
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    const input = { sqlText: 'SELECT 5', dialect: 'sqlserver', server: 'test', status: 'succeeded', durationMs: 20 } as const
    await api.record(input)
    await api.record({ ...input, sqlText: 'SELECT 6' })
    const { container } = await mountPanel(fixture)
    await act(async () => {
      expect(await fixture.queryHistory.openRecorded(entries[0].id, () => true)).toBe(true)
    })
    const search = container.querySelector<HTMLInputElement>('[aria-label="Filter Query History"]')!
    const showAll = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Show All Entries')!
    expect(fixture.queryHistory.getSnapshot().total).toBe(1)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'SELECT 5')
        search.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(container.querySelector<HTMLButtonElement>('[aria-label="Clear Search"]')!.disabled).toBe(false)
      await act(async () => { showAll.click() })
      await act(async () => { await vi.runOnlyPendingTimersAsync() })
      expect(search.value).toBe('')
      expect(fixture.queryHistory.getSnapshot()).toMatchObject({ total: 2, filters: { search: '' } })
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns only the ID with the panel closed and opens exactly the older saved entry on demand', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { api, entries } = createFakeHistoryApi()
    Object.assign(fixture.api, { queryHistory: api })
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    const receipt = vi.fn()
    const input = { sqlText: 'SELECT 5', dialect: 'sqlserver', server: 'test', status: 'succeeded', durationMs: 20 } as const
    await fixture.queryHistory.recordExecution(input, receipt)
    const id = entries[0].id
    await fixture.queryHistory.recordExecution({ ...input, sqlText: 'SELECT 6' })
    expect(receipt).toHaveBeenCalledExactlyOnceWith(id)
    expect(api.list).not.toHaveBeenCalled()
    expect(api.get).not.toHaveBeenCalled()
    expect(await fixture.queryHistory.openRecorded(id, () => true)).toBe(true)
    expect(api.list).toHaveBeenCalledExactlyOnceWith({ entryId: id, limit: 1 })
    expect(api.get).toHaveBeenCalledExactlyOnceWith(id)
    expect(fixture.queryHistory.getSnapshot()).toMatchObject({ selectedId: id, selectedSql: input.sqlText, filters: { entryId: id }, total: 1 })
    fixture.queryHistory.resetFilters()
    await vi.waitFor(() => expect(fixture.queryHistory.getSnapshot().total).toBe(2))
    await api.delete(id)
    expect(await fixture.queryHistory.openRecorded(id, () => true)).toBe(false)
  })

  it.each(['pause', 'edit', 'switch', 'switch back'])('checks access again after fetching the saved text on %s', async change => {
    const { fixture, api, entryId, finish } = await delayedHistoryInsert()
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    let current = true
    const open = fixture.queryHistory.openRecorded(entryId, () => current)
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledExactlyOnceWith(entryId))
    if (change === 'pause') await fixture.settings.update({ 'environment.queryHistory.enabled': false })
    if (change === 'edit') current = false
    if (change === 'switch' || change === 'switch back') {
      const previous = fixture.documents.getSnapshot().activeId
      fixture.documents.create('Other.sql', 'SELECT 1;', 'master')
      if (change === 'switch back') fixture.documents.activate(previous)
    }
    finish()
    expect(await open).toBe(false)
    expect(fixture.queryHistory.getSnapshot().documentId).toBeUndefined()
  })

  it('retires a saved link when a filtered refresh proves it has expired', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { api, entries } = createFakeHistoryApi()
    Object.assign(fixture.api, { queryHistory: api })
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    await fixture.queryHistory.recordExecution({ sqlText: 'SELECT 1', server: 'test', dialect: 'sqlserver', status: 'succeeded', durationMs: 1 })
    const id = entries[0].id
    expect(await fixture.queryHistory.openRecorded(id, () => true)).toBe(true)
    await api.delete(id)
    await fixture.queryHistory.refresh()
    expect(fixture.releaseHistoryReceipt).toHaveBeenCalledExactlyOnceWith(id)
    expect(fixture.queryHistory.getSnapshot().selectedSql).toBeUndefined()
  })

  it.each(['delete', 'expired'])('retires the single-entry SQL before a failed or stale refresh, %s', async reason => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { api } = createFakeHistoryApi()
    Object.assign(fixture.api, { queryHistory: api })
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    const saved = await api.record({ sqlText: 'SELECT 5', dialect: 'sqlserver', server: 'test', status: 'succeeded', durationMs: 1 })
    if (!saved.ok || !saved.value) throw new Error('Missing saved entry')
    const id = saved.value.id
    const history = fixture.queryHistory
    expect(await history.openRecorded(id, () => true)).toBe(true)
    expect(history.getSnapshot().selectedSql).toBe('SELECT 5')
    const old = await api.list({ entryId: id }), reply = deferred<typeof old>()
    vi.mocked(api.list).mockReturnValueOnce(reply.promise)
    const pending = history.refresh()
    if (reason === 'delete') {
      vi.mocked(api.list).mockResolvedValueOnce({ ok: false, error: 'Unavailable' })
      await history.deleteEntry(id)
      expect(history.getSnapshot().error).toBe('Unavailable')
    } else {
      await api.delete(id)
      expect(await history.openRecorded(id, () => true)).toBe(false)
    }
    reply.resolve(old)
    await pending
    expect(history.getSnapshot()).toMatchObject({ entries: [], selectedId: undefined, selectedSql: undefined, loading: false })
    expect(fixture.releaseHistoryReceipt).toHaveBeenCalledExactlyOnceWith(id)
  })

  it('withholds the link for a missing or mismatched recording receipt', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { api } = createFakeHistoryApi()
    Object.assign(fixture.api, { queryHistory: api })
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    const input = { sqlText: 'SELECT 1', dialect: 'sqlserver', server: 'test', database: 'a', status: 'succeeded', durationMs: 1, executedAt: 125 } as const
    const other = await api.record({ ...input, database: 'b' })
    vi.mocked(api.record).mockResolvedValueOnce(other).mockResolvedValueOnce({ ok: true, value: null })
    const receipt = vi.fn()
    await fixture.queryHistory.recordExecution(input, receipt)
    await fixture.queryHistory.recordExecution(input, receipt)
    expect(receipt).not.toHaveBeenCalled()
    expect(api.get).not.toHaveBeenCalled()
  })

  it.each(['list', 'get'] as const)('keeps a link available after a transient %s failure', async read => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { api, entries } = createFakeHistoryApi()
    Object.assign(fixture.api, { queryHistory: api })
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    await fixture.queryHistory.recordExecution({ sqlText: 'SELECT 1', server: 'test', dialect: 'sqlserver', status: 'succeeded', durationMs: 1 })
    const id = entries[0].id
    vi.mocked(api[read]).mockResolvedValueOnce({ ok: false, error: 'Unavailable' })
    expect(await fixture.queryHistory.openRecorded(id, () => true)).toBe(false)
    expect(fixture.releaseHistoryReceipt).not.toHaveBeenCalled()
    expect(fixture.queryHistory.getSnapshot().documentId).toBeUndefined()
    expect(await fixture.queryHistory.openRecorded(id, () => true)).toBe(true)
  })

  it('retires only the expired ID while two receipts are pending', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { api } = createFakeHistoryApi()
    Object.assign(fixture.api, { queryHistory: api })
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    const input = { sqlText: 'SELECT 8', dialect: 'bigquery', server: 'test', status: 'succeeded', durationMs: 2 } as const
    const expired = await api.record(input), live = await api.record(input)
    if (!expired.ok || !expired.value || !live.ok || !live.value) throw new Error('Missing saved entries')
    const first = deferred<typeof expired>(), second = deferred<typeof live>()
    vi.mocked(api.record).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const receipt = vi.fn()
    const pending = [fixture.queryHistory.recordExecution(input, receipt), fixture.queryHistory.recordExecution(input, receipt)]
    await api.delete(expired.value.id)
    expect(await fixture.queryHistory.openRecorded(expired.value.id, () => true)).toBe(false)
    expect(fixture.releaseHistoryReceipt).toHaveBeenCalledExactlyOnceWith(expired.value.id)
    expect(fixture.notifications.getSnapshot().visible.at(-1)?.message).toContain('no longer available')
    first.resolve(expired)
    second.resolve(live)
    await Promise.all(pending)
    expect(receipt).toHaveBeenCalledExactlyOnceWith(live.value.id)
  })

  it.each(['retry', 'deleted', 'stale'] as const)('rechecks just the ID after an unavailable payload, %s', async mode => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { api } = createFakeHistoryApi()
    Object.assign(fixture.api, { queryHistory: api })
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    const saved = await api.record({ sqlText: 'SELECT 5', dialect: 'sqlserver', server: 'test', status: 'succeeded', durationMs: 1 })
    if (!saved.ok || !saved.value) throw new Error('Missing saved entry')
    const entryId = saved.value.id
    let current = true
    const list = api.list
    vi.mocked(api.get).mockImplementationOnce(async () => {
      if (mode !== 'retry') await api.delete(entryId)
      if (mode === 'stale') api.list = async params => { current = false; return list(params) }
      return { ok: true as const, value: null }
    })
    expect(await fixture.queryHistory.openRecorded(entryId, () => current)).toBe(false)
    expect(vi.mocked(list).mock.calls).toEqual([[{ entryId, limit: 1 }], [{ entryId, limit: 1 }]])
    expect(api.get).toHaveBeenCalledExactlyOnceWith(entryId)
    expect(fixture.queryHistory.getSnapshot().documentId).toBeUndefined()
    if (mode === 'deleted') expect(fixture.releaseHistoryReceipt).toHaveBeenCalledExactlyOnceWith(entryId)
    else expect(fixture.releaseHistoryReceipt).not.toHaveBeenCalled()
    if (mode === 'retry') expect(await fixture.queryHistory.openRecorded(entryId, () => true)).toBe(true)
  })

  it('keeps pinned links and retires only deleted IDs, including pending receipts outside the visible page', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { api } = createFakeHistoryApi()
    Object.assign(fixture.api, { queryHistory: api })
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    const input = { sqlText: 'SELECT 5', dialect: 'sqlserver', server: 'test', status: 'succeeded', durationMs: 1 } as const
    const kept = await api.record(input), removed = await api.record(input)
    if (!kept.ok || !kept.value || !removed.ok || !removed.value) throw new Error('Missing saved entries')
    const pinned = kept.value.id, deleted = removed.value.id
    await api.togglePin(pinned, true)
    const first = deferred<typeof kept>(), second = deferred<typeof removed>()
    vi.mocked(api.record).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const receipt = vi.fn()
    const pending = [fixture.queryHistory.recordExecution(input, receipt), fixture.queryHistory.recordExecution(input, receipt)]
    expect(await fixture.queryHistory.openRecorded(pinned, () => true)).toBe(true)
    expect(await fixture.queryHistory.clearHistory(true)).toMatchObject({ deleted: 1 })
    expect(fixture.releaseHistoryReceipt).toHaveBeenCalledExactlyOnceWith(new Set([deleted]))
    expect(await fixture.queryHistory.clearHistory(true)).toMatchObject({ deleted: 0 })
    expect(fixture.releaseHistoryReceipt).toHaveBeenCalledTimes(1)
    fixture.queryHistory.resetFilters()
    await vi.waitFor(() => expect(fixture.queryHistory.getSnapshot().loading).toBe(false))
    fixture.queryHistory.setPanelVisible(true)
    second.resolve(removed)
    await pending[1]
    expect(fixture.queryHistory.getSnapshot().entries.map(entry => entry.id)).toEqual([pinned])
    fixture.queryHistory.setPanelVisible(false)
    first.resolve(kept)
    await Promise.all(pending)
    expect(receipt).toHaveBeenCalledExactlyOnceWith(pinned)
    expect(fixture.queryHistory.getSnapshot().selectedId).toBe(pinned)
    expect(api.get).toHaveBeenCalledExactlyOnceWith(pinned)

    const more = await api.record(input)
    if (!more.ok || !more.value) throw new Error('Missing saved entry')
    expect(await fixture.queryHistory.openRecorded(more.value.id, () => true)).toBe(true)
    vi.mocked(api.list).mockResolvedValueOnce({ ok: false, error: 'Unavailable' })
    await fixture.queryHistory.clearHistory(true)
    expect(fixture.queryHistory.getSnapshot()).toMatchObject({ entries: [], selectedSql: undefined, selectedId: undefined })
    expect(fixture.releaseHistoryReceipt).toHaveBeenLastCalledWith(new Set([more.value.id]))
  })

  it('does not deliver a pending receipt after pausing and resuming recording', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { api } = createFakeHistoryApi()
    Object.assign(fixture.api, { queryHistory: api })
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    const input = { sqlText: 'SELECT 8', dialect: 'bigquery', server: 'test', status: 'succeeded', durationMs: 2 } as const
    const saved = await api.record(input)
    const delay = deferred<typeof saved>()
    vi.mocked(api.record).mockReturnValueOnce(delay.promise)
    const receipt = vi.fn()
    const save = fixture.queryHistory.recordExecution(input, receipt)
    await fixture.settings.update({ 'environment.queryHistory.enabled': false })
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    delay.resolve(saved)
    await save
    expect(receipt).not.toHaveBeenCalled()
  })
})

describe('QueryHistoryPanel and QueryHistoryService', () => {
  it.each([
    'activate another query', 'activate Activity Monitor', 'switch tabs and back', 'close the target', 'edit the query',
    'switch to file view',
    'switch dialect panes', 'switch dialect panes and back', 'rename the tab', 'leave the target unchanged'
  ])('rechecks Insert at Caret after loading SQL — %s', async change => {
    const { fixture, entryId, finish } = await delayedHistoryInsert()
    const { documents, queryHistory } = fixture
    const other = documents.create('Other.sql', 'SELECT 2;', 'master')
    const target = change.startsWith('switch dialect panes') || change === 'switch to file view'
      ? documents.openMultiQuery({ mode: 'cross', targets: [], sql: 'SELECT 1;', bigQuerySql: 'SELECT 3;' })
      : documents.create('Target.sql', 'SELECT 1;', 'master')
    // Converting to File also rewrites the models. Hold the revision steady to test the view guard alone.
    if (change === 'switch to file view') vi.spyOn(documents, 'revision').mockReturnValue(documents.revision(target.id))
    const { container } = await mountPanel(fixture)
    expect(queryHistory.getSnapshot()).toMatchObject({ selectedSqlLoading: true, lastSqlDocumentId: target.id })
    const insert = vi.spyOn(queryHistory, 'insertAtCaret')
    const button = [...container.querySelectorAll('button')].find(item => item.textContent === 'Insert at Caret')!
    act(() => button.click())
    expect(insert).toHaveBeenCalledExactlyOnceWith(entryId)
    await act(async () => {
      if (change === 'activate another query') documents.activate(other.id)
      if (change === 'activate Activity Monitor') {
        const monitor = documents.openCustom('activityMonitor', 'Activity Monitor', undefined, 'master')
        documents.activate(monitor.id)
        expect(documents.getSnapshot().activeId).toBe(monitor.id)
        expect(queryHistory.getSnapshot().lastSqlDocumentId).toBe(target.id)
      }
      if (change === 'switch to file view') {
        const primary = documents.get(target.id)?.activePane
        expect(documents.setCrossView(target.id, 'file')).toEqual({ ok: true })
        expect(documents.get(target.id)?.activePane).toBe(primary)
      }
      if (change === 'switch tabs and back') {
        const historyTab = documents.getSnapshot().activeId
        documents.activate(other.id)
        documents.activate(target.id)
        documents.activate(historyTab)
      }
      if (change === 'rename the tab') expect(documents.rename(target.id, 'Renamed')).toBe(true)
      if (change === 'close the target') await documents.close(target.id)
      if (change === 'edit the query') documents.getModel(target.id)!.applyEdits([{
        range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, text: ' '
      }])
      if (change.startsWith('switch dialect panes')) documents.setActivePane(target.id, 'secondary')
      if (change === 'switch dialect panes and back') documents.setActivePane(target.id, 'primary')
    })
    const active = documents.getSnapshot().activeId
    const before = documents.getSnapshot().documents.map(doc => doc.id)
    const unchanged = change === 'leave the target unchanged' || change === 'rename the tab'
    const result = insert.mock.results[0].value
    await act(async () => { finish(); await result })
    expect(documents.getText(other.id)).toBe('SELECT 2;')
    expect(documents.getSnapshot().documents.map(doc => doc.id)).toEqual(before)
    if (documents.get(target.id)) expect(documents.getText(target.id).includes('SELECT 42;')).toBe(unchanged)
    expect(documents.getSnapshot().activeId).toBe(unchanged ? target.id : active)
    expect(await result).toBe(unchanged)
    if (!unchanged) expect(fixture.notifications.getSnapshot().visible.at(-1)?.message).toContain('Insert at Caret')
  })

  it('leaves a query waiting at its BigQuery cost prompt as it is: Insert at Caret goes to the prompt', async () => {
    let waiting: string | undefined
    const holds = vi.fn((tabId: string) => tabId === waiting)
    const { fixture, entryId, finish } = await delayedHistoryInsert(holds)
    const { documents, queryHistory } = fixture
    const target = documents.create('Target.sql', 'SELECT 1;', 'master')
    await mountPanel(fixture)
    // The prompt opens while the entry is read.
    const inserting = queryHistory.insertAtCaret(entryId)
    waiting = target.id
    finish()
    expect(await inserting).toBe(false)
    expect(holds).toHaveBeenCalledWith(target.id)
    expect(documents.getText(target.id)).toBe('SELECT 1;')
    // Answered: it inserts.
    waiting = undefined
    expect(await queryHistory.insertAtCaret(entryId)).toBe(true)
    expect(documents.getText(target.id)).toContain('SELECT 42;')
  })

  it.each([true, false])('opens a new query only if Insert at Caret still has no target (a query appeared: %s)', async appeared => {
    const { fixture, api, entryId, finish } = await delayedHistoryInsert()
    const { documents, queryHistory } = fixture
    const inserting = queryHistory.insertAtCaret(entryId)
    if (appeared) documents.create('Other.sql', 'SELECT 2;', 'master')
    finish()
    expect(await inserting).toBe(!appeared)
    expect(api.get).toHaveBeenCalledOnce()
    const { activeId, documents: tabs } = documents.getSnapshot()
    expect(tabs).toHaveLength(1)
    expect(documents.getText(activeId)).toBe(appeared ? 'SELECT 2;' : 'SELECT 42;')
    if (!appeared) expect(documents.get(activeId)?.provider).toBe('bigquery')
  })

  it('opens one new query when only non-query tabs changed during the read', async () => {
    const { fixture, api, entryId, finish } = await delayedHistoryInsert()
    const { documents, queryHistory, notifications } = fixture
    queryHistory.open()
    const history = documents.getSnapshot().activeId
    const inserting = queryHistory.insertAtCaret(entryId)
    const monitor = documents.openCustom('activityMonitor', 'Activity Monitor', undefined, 'master')
    documents.activate(monitor.id)
    documents.activate(history)
    finish()
    expect(await inserting).toBe(true)
    expect(api.get).toHaveBeenCalledOnce()
    expect(documents.getSnapshot().documents).toHaveLength(3)
    expect(documents.getText(documents.getSnapshot().activeId)).toBe('SELECT 42;')
    expect(notifications.getSnapshot().visible).toHaveLength(0)
  })

  it('shares a pending preview and two concurrent inserts, then permits a later deliberate insert', async () => {
    const { fixture, api, entryId, finish } = await delayedHistoryInsert()
    const { documents, queryHistory, notifications } = fixture
    const target = documents.create('Target.sql', 'SELECT 1;', 'master')
    await mountPanel(fixture)
    expect(queryHistory.getSnapshot().selectedSqlLoading).toBe(true)
    const first = queryHistory.insertAtCaret(entryId)
    const second = queryHistory.insertAtCaret(entryId)
    await act(async () => {
      finish()
      expect(await Promise.all([first, second])).toEqual([true, true])
    })
    expect(api.get).toHaveBeenCalledOnce()
    expect(documents.getText(target.id)).toBe('SELECT 1;SELECT 42;')
    expect(notifications.getSnapshot().visible).toHaveLength(0)
    await act(async () => { expect(await queryHistory.insertAtCaret(entryId)).toBe(true) })
    expect(documents.getText(target.id)).toBe('SELECT 1;SELECT 42;SELECT 42;')
  })

  it('honors a second explicit insert into a new target without a stale cancellation notice', async () => {
    const { fixture, api, entryId, finish } = await delayedHistoryInsert()
    const { documents, queryHistory, notifications } = fixture
    const first = documents.create('First.sql', 'SELECT 1;', 'master')
    const stale = queryHistory.insertAtCaret(entryId)
    const second = documents.create('Second.sql', 'SELECT 2;', 'master')
    const current = queryHistory.insertAtCaret(entryId)
    finish()
    expect(await Promise.all([stale, current])).toEqual([false, true])
    expect(documents.getText(first.id)).toBe('SELECT 1;')
    expect(documents.getText(second.id)).toBe('SELECT 2;SELECT 42;')
    expect(api.get).toHaveBeenCalledOnce()
    expect(notifications.getSnapshot().visible).toHaveLength(0)
  })

  it('reports a failed shared read only for the latest destination', async () => {
    const { fixture, api, entryId } = await delayedHistoryInsert()
    const { documents, queryHistory, notifications } = fixture
    vi.mocked(api.get).mockRejectedValueOnce(new Error('Read failed'))
    documents.create('First.sql', 'SELECT 1;', 'master')
    const stale = queryHistory.insertAtCaret(entryId)
    documents.create('Second.sql', 'SELECT 2;', 'master')
    const current = queryHistory.insertAtCaret(entryId)
    expect(await Promise.all([stale, current])).toEqual([false, false])
    expect(api.get).toHaveBeenCalledOnce()
    expect(notifications.getSnapshot().visible.map(toast => toast.message)).toEqual(['Could not load the SQL for this history entry.'])
  })

  it('shares an unfinished read across preview changes and ignores disposal', async () => {
    const { fixture, api, entryId, finish } = await delayedHistoryInsert()
    const { documents, queryHistory, notifications } = fixture
    queryHistory.select(entryId)
    queryHistory.select('another')
    queryHistory.select(entryId)
    const pending = queryHistory.insertAtCaret(entryId)
    queryHistory.dispose()
    finish()
    expect(await pending).toBe(false)
    expect(api.get).toHaveBeenCalledTimes(2)
    expect(documents.getSnapshot().documents).toHaveLength(0)
    expect(notifications.getSnapshot().visible).toHaveLength(0)
  })

  it('repairs a failed selected preview on a successful action retry', async () => {
    const { fixture, api, entryId, finish } = await delayedHistoryInsert()
    vi.mocked(api.get).mockRejectedValueOnce(new Error('Preview failed'))
    fixture.queryHistory.select(entryId)
    await vi.waitFor(() => expect(fixture.queryHistory.getSnapshot().selectedSqlError).toBe('Preview failed'))
    finish()
    expect(await fixture.queryHistory.insertAtCaret(entryId)).toBe(true)
    expect(fixture.queryHistory.getSnapshot()).toMatchObject({ selectedSql: 'SELECT 42;', selectedSqlLoading: false, selectedSqlError: undefined })
  })

  it('does not post a clipboard notice after disposal', async () => {
    const { fixture, entryId, finish } = await delayedHistoryInsert()
    const copied = deferred<Awaited<ReturnType<typeof fixture.api.writeClipboardText>>>()
    vi.mocked(fixture.api.writeClipboardText).mockReturnValueOnce(copied.promise)
    finish()
    const action = fixture.queryHistory.copySql(entryId)
    await vi.waitFor(() => expect(fixture.api.writeClipboardText).toHaveBeenCalledOnce())
    fixture.queryHistory.dispose()
    copied.resolve({ ok: true, value: undefined })
    expect(await action).toBe(false)
    expect(fixture.notifications.getSnapshot().visible).toHaveLength(0)
  })

  it('reports a rejected read without inserting and allows a retry', async () => {
    const { fixture, api, entryId, finish } = await delayedHistoryInsert()
    const { documents, queryHistory, notifications } = fixture
    vi.mocked(api.get).mockRejectedValueOnce(new Error('Read failed'))
    expect(await queryHistory.insertAtCaret(entryId)).toBe(false)
    expect(documents.getSnapshot().documents).toHaveLength(0)
    expect(notifications.getSnapshot().visible.at(-1)?.message).toContain('load')
    finish()
    expect(await queryHistory.insertAtCaret(entryId)).toBe(true)
    expect(api.get).toHaveBeenCalledTimes(2)
  })

  it('checks exactly the active status chip and separately checks Pinned in place of its pin', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    Object.assign(fixture.api, { queryHistory: createFakeHistoryApi().api })
    const { container } = await mountPanel(fixture)
    const filters = container.querySelector('[aria-label="Query History filters"]')!
    const statuses = [...filters.querySelectorAll<HTMLButtonElement>('[aria-label="Filter by status"] button')]
    const pinned = [...filters.querySelectorAll('button')].find(button => button.textContent === 'Pinned')!
    const checked = () => [...filters.querySelectorAll('[data-icon="check"]')].map(icon => icon.closest('button')?.textContent)
    expect(statuses.map(button => button.textContent)).toEqual(['Any Status', 'Succeeded', 'Failed', 'Canceled', 'Left running'])
    expect(checked()).toEqual(['Any Status'])
    expect(pinned.querySelector('[data-icon="pin"]')).not.toBeNull()
    await act(async () => { pinned.click() })
    expect(pinned.querySelector('[data-icon="pin"]')).toBeNull()
    for (const chip of [...statuses.slice(1), statuses[0]]) {
      await act(async () => { chip.click() })
      expect(statuses.filter(button => button.getAttribute('aria-pressed') === 'true')).toEqual([chip])
      expect(checked()).toEqual([chip.textContent, 'Pinned'])
    }
  })

  it('groups entries by date, filters by provider/status/pinned/search, and shows Session only indicator when memory-only', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const fake = createFakeHistoryApi('memory-only')
    Object.assign(fixture.api, { queryHistory: fake.api })

    // Local calendar days keep the intended groups stable near midnight and across clock changes.
    const today = new Date()
    const noon = (daysAgo: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysAgo, 12).getTime()
    await fake.api.record({ sqlText: 'SELECT * FROM dbo.Orders;', dialect: 'sqlserver', server: 'PROD-SQL-01', database: 'SalesDB', finalDatabase: 'tempdb', environment: 'Production', status: 'succeeded', durationMs: 120, rowCount: 40, executedAt: noon(0) })
    const bqRes = await fake.api.record({ sqlText: 'SELECT user_id FROM analytics.events;', dialect: 'bigquery', server: 'analytics-prod', database: 'analytics', status: 'failed', durationMs: 1850, errorSummary: 'Table not found', executedAt: noon(1) })
    await fake.api.record({ sqlText: 'SELECT old_row FROM dbo.Archive;', dialect: 'sqlserver', server: 'DEV-SQL-01', database: 'ArchiveDB', status: 'cancelled', durationMs: 500, executedAt: noon(10) })
    if (bqRes.ok && bqRes.value) await fake.api.togglePin(bqRes.value.id, true)

    const { container } = await mountPanel(fixture)
    const header = container.querySelector('header.document-header')!
    expect(header.querySelector('h1.document-title')?.textContent).toBe('Query History')
    const status = header.querySelector('.scroll-strip[role="group"][aria-label="Query History status"]')!
    await vi.waitFor(() => expect(status.textContent).toContain('Session only (no OS encryption)'))
    expect(status.textContent).toContain(`${(3).toLocaleString()} / ${(1000).toLocaleString()} ·`)
    expect(status.textContent).toContain(`${(1).toLocaleString()} pinned`)
    expect(container.textContent).toContain('Today')
    expect(container.textContent).toContain('Yesterday')
    expect(container.textContent).toContain('Older')
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(3)

    expect(container.querySelector('.qh-detail-target')?.textContent).toContain('SalesDB · Ended in tempdb')

    // Filter by BigQuery
    const engine = container.querySelector<HTMLSelectElement>('select[aria-label="Filter by Engine"]')!
    expect([...engine.options].map(option => option.textContent)).toEqual(['All engines', 'SQL Server', 'BigQuery'])
    await act(async () => { engine.value = 'bigquery'; engine.dispatchEvent(new Event('change', { bubbles: true })); await Promise.resolve() })
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(1))
    expect(container.textContent).toContain('analytics-prod')
    // A long name is cut in the details line, so each part has its own tooltip.
    expect([...container.querySelectorAll('.qh-detail-target > *')].map(part => part.getAttribute('title'))).toEqual(['analytics-prod', 'analytics'])

    // Reset and filter by Pinned
    const resetBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'Reset')!
    expect(resetBtn.disabled).toBe(false)
    await act(async () => { resetBtn.click(); await Promise.resolve() })
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(3))
    expect(resetBtn.disabled).toBe(true)
    expect(engine.value).toBe('')

    // These lists cut a long name too, so the chosen one is in the tooltip.
    for (const [label, chosen] of [['Filter by Server', 'PROD-SQL-01'], ['Filter by Environment', 'Production']]) {
      const list = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!
      await act(async () => { list.value = chosen; list.dispatchEvent(new Event('change', { bubbles: true })); await Promise.resolve() })
      expect(list.title, label).toBe(chosen)
    }
    await act(async () => { resetBtn.click(); await Promise.resolve() })
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(3))

    const pinnedBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === 'Pinned')!
    await act(async () => { pinnedBtn.click(); await Promise.resolve() })
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(1))
  })

  it('cancels a history comparison before releasing its SQL text models', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    const { api } = createFakeHistoryApi()
    Object.assign(fixture.api, { queryHistory: api })
    fixture.api.push(readyBackend())
    fixture.connections.add(connectionInfo('conn-1'), connectionOptions)
    const activeTab = fixture.documents.create('Working.sql', 'SELECT 0;', 'master', 'conn-1')
    fixture.documents.activate(activeTab.id)
    await api.record({ sqlText: 'SELECT 42;', dialect: 'sqlserver', server: 'localhost', status: 'succeeded', durationMs: 5 })

    const releases: string[] = []
    const view = { dispose: () => { releases.push('view') } }
    const setModel = vi.fn((value: unknown) => { if (value === null) releases.push('detach') })
    const options: unknown[] = []
    const editor = {
      createDiffEditor: (_host: HTMLElement, chosen: unknown) => (options.push(chosen), {
        createViewModel: () => view,
        setModel,
        updateOptions: vi.fn(),
        getModifiedEditor: () => modifiedPane().editor,
        getOriginalEditor: () => ({ updateOptions() {} }),
        dispose: () => { releases.push('editor') }
      }),
      createModel: (text: string) => ({
        getValue: () => text,
        setValue: (next: string) => { text = next },
        isDisposed: () => false,
        dispose: () => { releases.push(text) }
      })
    }
    Object.assign(fixture, { monaco: { editor } })
    const { container } = await mountPanel(fixture)
    const toggle = () => [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('Diff with Active Tab'))!
    await vi.waitFor(() => expect(toggle().disabled).toBe(false))
    await act(async () => { toggle().click() })
    expect(setModel.mock.calls[0]?.[0]).toBe(view)
    // It follows the pane's height as well as its width, in the layout the switch names.
    expect(options).toMatchObject([{ automaticLayout: true, renderSideBySide: true, useInlineViewWhenSpaceIsLimited: false }])
    expect(releases).toEqual([])
    await act(async () => { toggle().click() })
    expect(releases).toEqual(['detach', 'editor', 'view', 'SELECT 42;', 'SELECT 0;'])
  })

  it('replaces the recording notice when Query History resumes or pauses again', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    for (const state of ['paused', 'resumed', 'paused']) {
      await fixture.queryHistory.toggleRecording()
      expect(fixture.notifications.getSnapshot().visible.map(toast => toast.message)).toEqual([`Query history recording ${state}.`])
    }
  })

  it('opens the focused history entry with Enter or double-click and deletes it once with Delete', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    const fake = createFakeHistoryApi('encrypted')
    Object.assign(fixture.api, { queryHistory: fake.api })
    fixture.api.push(readyBackend())
    for (const sqlText of ['SELECT 1', 'SELECT 2']) {
      await fake.api.record({ sqlText, dialect: 'sqlserver', server: 'localhost', database: 'master', status: 'succeeded', durationMs: 5 })
    }
    const { container } = await mountPanel(fixture)
    const options = () => [...container.querySelectorAll<HTMLElement>('[data-qh-option]')]
    await vi.waitFor(() => expect(options()).toHaveLength(2))
    const open = vi.spyOn(fixture.queryHistory, 'openInNewTab').mockResolvedValue(true)
    const row = options()[1]!, id = row.dataset.qhOption
    const press = (key: string, extra: KeyboardEventInit = {}) => row.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...extra }))
    await act(async () => {
      row.focus()
      press(' ')
      press('Enter', { repeat: true })
      press('Delete', { ctrlKey: true })
      press('Delete', { repeat: true })
    })
    expect(open).not.toHaveBeenCalled()
    expect(options()).toHaveLength(2)
    expect(row.getAttribute('aria-selected')).toBe('true')
    await act(async () => {
      press('Enter')
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    expect(open.mock.calls).toEqual([[id], [id]])
    await act(async () => { press('Delete') })
    await vi.waitFor(() => expect(options()).toHaveLength(1))
    expect(options()[0]!.dataset.qhOption).not.toBe(id)
    await vi.waitFor(() => expect(document.activeElement).toBe(options()[0]))

    // A late response must not pull focus back from another control.
    let finish!: (id: string | undefined) => void
    const delayed = new Promise<string | undefined>(resolve => { finish = resolve })
    const pending = vi.spyOn(fixture.queryHistory, 'deleteEntry').mockReturnValueOnce(delayed)
    const other = container.querySelector<HTMLButtonElement>('header button:not(:disabled)')!
    await act(async () => {
      options()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
      other.focus()
      finish(options()[0]!.dataset.qhOption)
      await delayed
      const view = other.ownerDocument.defaultView
      if (view?.requestAnimationFrame) await new Promise(resolve => view.requestAnimationFrame(resolve))
    })
    expect(pending).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(other)
  })

  it('supports Pause/Resume Recording, Pin, Delete, Clear History, Open in New Tab, Insert at Caret, Copy SQL, and Diff', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    const fake = createFakeHistoryApi('encrypted')
    Object.assign(fixture.api, { queryHistory: fake.api })
    fixture.api.push(readyBackend())
    fixture.connections.add(connectionInfo('conn-1'), connectionOptions)

    // Create an active SQL tab first so Insert at Caret & Diff target it
    const activeTab = fixture.documents.create('Working.sql', 'SELECT 0;', 'master', 'conn-1')
    fixture.documents.activate(activeTab.id)

    await fake.api.record({ sqlText: 'SELECT 42 AS answer;', dialect: 'sqlserver', server: 'localhost', database: 'master', status: 'succeeded', durationMs: 22, rowCount: 1 })
    await fake.api.record({ sqlText: 'SELECT 99 AS other;', dialect: 'sqlserver', server: 'localhost', database: 'master', status: 'succeeded', durationMs: 33, rowCount: 1 })

    const { container } = await mountPanel(fixture)
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(2))
    expect(container.querySelector('header [aria-label="Query History status"]')?.textContent).toContain('Encrypted')
    const actions = container.querySelector('header [role="group"][aria-label="Query History actions"]')!
    expect([...actions.querySelectorAll('button')].map(button => button.textContent?.trim())).toEqual(['Pause Recording', 'Refresh', 'Clear History'])

    // Copy SQL
    const copyBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('Copy SQL'))!
    await act(async () => { copyBtn.click(); await Promise.resolve() })
    expect(fixture.api.writeClipboardText).toHaveBeenCalledWith(expect.stringContaining('SELECT'))

    // Diff with Active Tab
    const diffBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('Diff with Active Tab'))!
    await act(async () => { diffBtn.click(); await Promise.resolve() })
    expect(container.textContent).toContain('Working.sql')

    // Open in New Tab
    const beforeCount = fixture.documents.getSnapshot().documents.length
    const openBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('Open in New Tab'))!
    expect(openBtn.matches('.ui-button.primary')).toBe(true)
    await act(async () => { openBtn.click(); await Promise.resolve() })
    expect(fixture.documents.getSnapshot().documents.length).toBe(beforeCount + 1)

    // Insert at Caret into Working.sql
    const selectedId = fixture.queryHistory.getSnapshot().selectedId!
    await act(async () => {
      fixture.documents.activate(activeTab.id)
      await fixture.queryHistory.insertAtCaret(selectedId)
    })
    expect(fixture.documents.getText(activeTab.id)).toContain('SELECT')

    // Pause Recording & verify toggle updates setting
    const pauseBtn = [...actions.querySelectorAll('button')].find(btn => btn.textContent?.includes('Pause Recording'))!
    await act(async () => { pauseBtn.click(); await Promise.resolve() })
    expect(fixture.settings.get('environment.queryHistory.enabled')).toBe(false)
    expect(actions.textContent).toContain('Resume Recording')

    // Pin top entry, then Clear History -> Keep Pinned preserves only the pinned one
    const pinBtn = [...container.querySelectorAll<HTMLButtonElement>('.qh-detail-toolbar button')].find(btn => btn.textContent?.trim() === 'Pin')!
    await act(async () => { pinBtn.click(); await Promise.resolve() })
    await vi.waitFor(() => expect(fake.entries.filter(e => e.pinned)).toHaveLength(1))

    const clearBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('Clear History'))!
    expect(clearBtn.matches('.document-verb:not(.state-chip-trigger)')).toBe(true)
    await act(async () => { clearBtn.click(); await Promise.resolve() })
    // M1: Clear History popover portals via StateChipPopover into document.body with Cancel last and focused
    const popover = document.body.querySelector('.state-chip-popover')!
    expect(popover).not.toBeNull()
    const popoverButtons = [...popover.querySelectorAll('button')]
    expect(popoverButtons.at(-1)?.textContent?.trim()).toBe('Cancel')
    expect(document.activeElement).toBe(popoverButtons.at(-1))
    expect(popoverButtons.find(btn => btn.textContent === 'Clear All')?.matches('.ui-button.danger')).toBe(true)
    const keepPinnedBtn = popoverButtons.find(btn => btn.textContent === 'Keep Pinned')!
    await act(async () => { keepPinnedBtn.click(); await Promise.resolve() })
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(1))

    // Delete remaining entry and confirm focus restores to search input (H3)
    const deleteBtn = [...container.querySelectorAll<HTMLButtonElement>('.qh-detail-toolbar button')].find(btn => btn.textContent?.includes('Delete'))!
    await act(async () => { deleteBtn.click(); await Promise.resolve() })
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(0))
  })

  it('defaults to opt-in off, records succeeded/completedWithErrors/timedOut/failed/detached accurately, and respects recordFailedQueries', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const fake = createFakeHistoryApi('encrypted')
    Object.assign(fixture.api, { queryHistory: fake.api })
    fixture.api.push(readyBackend())
    fixture.connections.add(connectionInfo('srv-1'), connectionOptions)
    const tab = fixture.documents.create('Run.sql', 'SELECT 7 AS lucky;', 'master', 'srv-1')
    fixture.documents.activate(tab.id)

    // Default opt-in setting is false: executing a query must NOT record anything
    expect(fixture.settings.get('environment.queryHistory.enabled')).toBe(false)
    fixture.api.execute.mockResolvedValueOnce({ ok: true, value: { ...queryOutput, elapsedMs: 12 } })
    await fixture.queries.execute(tab.id)
    expect(fake.entries).toHaveLength(0)

    // Opt in: succeeded execution is recorded
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    fixture.api.execute.mockResolvedValueOnce({ ok: true, value: { ...queryOutput, elapsedMs: 18 } })
    await fixture.queries.execute(tab.id)
    await vi.waitFor(() => expect(fake.entries).toHaveLength(1))
    expect(fake.entries[0]!.status).toBe('succeeded')
    expect(fake.entries[0]!.preview).toContain('SELECT 7 AS lucky;')

    // Disabled recording skips new executions
    await fixture.settings.update({ 'environment.queryHistory.enabled': false })
    fixture.api.execute.mockResolvedValueOnce({ ok: true, value: { ...queryOutput, elapsedMs: 12 } })
    await fixture.queries.execute(tab.id)
    expect(fake.entries).toHaveLength(1)

    // Re-enabled with recordFailedQueries=false skips ok:false, completedWithErrors, and timedOut
    await fixture.settings.update({ 'environment.queryHistory.enabled': true, 'environment.queryHistory.recordFailedQueries': false })
    fixture.api.execute.mockResolvedValueOnce({ ok: false, error: 'Syntax error' })
    await fixture.queries.execute(tab.id)
    fixture.api.execute.mockResolvedValueOnce({
      ok: true,
      value: { ...queryOutput, status: 'completedWithErrors', error: { code: 'SQL_ERROR', message: "Invalid object name 'dbo.Missing'.", batchNumber: 1, iteration: 1 }, elapsedMs: 25 }
    })
    await fixture.queries.execute(tab.id)
    fixture.api.execute.mockResolvedValueOnce({
      ok: true,
      value: { ...queryOutput, status: 'timedOut', error: { code: 'TIMEOUT', message: 'Execution Timeout Expired.', batchNumber: 1, iteration: 1 }, elapsedMs: 30_000 }
    })
    await fixture.queries.execute(tab.id)
    expect(fake.entries).toHaveLength(1)

    // BigQuery "Leave it running" (detached) IS recorded as 'detached' even when recordFailedQueries is off
    fixture.api.execute.mockResolvedValueOnce({ ok: true, value: { ...queryOutput, status: 'detached', elapsedMs: 55 } })
    await fixture.queries.execute(tab.id)
    await vi.waitFor(() => expect(fake.entries).toHaveLength(2))
    expect(fake.entries[0]!.status).toBe('detached')

    // With recordFailedQueries=true: completedWithErrors, timedOut, and ok:false all record as 'failed' with errorSummary
    await fixture.settings.update({ 'environment.queryHistory.recordFailedQueries': true })
    fixture.api.execute.mockResolvedValueOnce({
      ok: true,
      value: { ...queryOutput, status: 'completedWithErrors', error: { code: 'SQL_ERROR', message: "Invalid object name 'dbo.Missing'.", batchNumber: 1, iteration: 1 }, elapsedMs: 22 }
    })
    await fixture.queries.execute(tab.id)
    await vi.waitFor(() => expect(fake.entries).toHaveLength(3))
    expect(fake.entries[0]!.status).toBe('failed')
    expect(fake.entries[0]!.errorSummary).toContain("Invalid object name 'dbo.Missing'.")

    fixture.api.execute.mockResolvedValueOnce({
      ok: true,
      value: { ...queryOutput, status: 'timedOut', error: { code: 'TIMEOUT', message: 'Execution Timeout Expired.', batchNumber: 1, iteration: 1 }, elapsedMs: 30_000 }
    })
    await fixture.queries.execute(tab.id)
    await vi.waitFor(() => expect(fake.entries).toHaveLength(4))
    expect(fake.entries[0]!.status).toBe('failed')
    expect(fake.entries[0]!.errorSummary).toContain('Execution Timeout Expired.')

    fixture.api.execute.mockResolvedValueOnce({ ok: false, error: 'Connection dropped' })
    await fixture.queries.execute(tab.id)
    await vi.waitFor(() => expect(fake.entries).toHaveLength(5))
    expect(fake.entries[0]!.status).toBe('failed')
    expect(fake.entries[0]!.errorSummary).toContain('Connection dropped')
  })

  it.each([
    ['master', 'USE [tempdb];', 'tempdb'],
    ['Sales', 'USE [tempdb];\nGO\nUSE [Archive];', 'Archive'],
    ['Sales', 'USE [tempdb];\nGO\nUSE [Sales];', 'Sales']
  ])('replays a script starting in %s even after later batches switch databases [%#]', async (database, switches, finalDatabase) => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const fake = createFakeHistoryApi()
    Object.assign(f.api, { queryHistory: fake.api })
    f.api.push(readyBackend())
    await f.settings.update({ 'environment.queryHistory.enabled': true })
    const connectionId = 'reports'
    f.connections.add({ ...connectionInfo(connectionId), authentication: { principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader-id' } } }, connectionOptions)
    const sql = `SELECT DB_NAME() AS StartedIn;\nGO\n${switches}\nGO\nSELECT DB_NAME() AS EndedIn;`
    const tab = f.documents.create('Context.sql', sql, database, connectionId)
    f.api.execute.mockResolvedValue({ ok: true, value: { ...queryOutput, database: finalDatabase } })
    await f.queries.execute(tab.id)
    expect(f.api.execute.mock.calls[0]![0]).toMatchObject({ sql, database, connectionId })
    expect(f.documents.get(tab.id)?.database).toBe(finalDatabase)
    await vi.waitFor(() => expect(fake.entries).toHaveLength(1))
    const entry = fake.entries[0]!
    expect(await f.queryHistory.openInNewTab(entry.id)).toBe(true)
    const replay = f.documents.active!
    expect(replay.id).not.toBe(tab.id)
    expect(replay).toMatchObject({ database, connectionId })
    expect(entry.database).toBe(database)
    expect(entry.finalDatabase).toBe(database === finalDatabase ? undefined : finalDatabase)
    expect(f.api.execute).toHaveBeenCalledTimes(1)
    await f.queries.execute(replay.id)
    expect(f.api.execute.mock.calls[1]![0]).toMatchObject({ sql, database, connectionId })
    expect(f.documents.get(replay.id)?.database).toBe(finalDatabase)
  })

  it('keeps a BigQuery dataset on replay without recording a SQL Server database change', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const fake = createFakeHistoryApi()
    Object.assign(f.api, { queryHistory: fake.api })
    f.api.push(readyBackend())
    await f.settings.update({ 'environment.queryHistory.enabled': true })
    const principal = { provider: 'bigquery' as const, project: 'bq-proj-1', principal: 'account-a' }
    f.connections.add({ ...connectionInfo('bq'), server: principal.project, providerId: 'bigquery', database: 'analytics', authentication: { principal } }, { provider: 'bigquery', project: principal.project, authentication: 'gcloud' })
    const tab = f.documents.create('Events.sql', 'SELECT 1', 'analytics', 'bq', false, undefined, undefined, 'bigquery')
    f.api.execute.mockResolvedValueOnce({ ok: true, value: { ...queryOutput, database: 'analytics' } })
    await f.queries.execute(tab.id)
    await vi.waitFor(() => expect(fake.entries).toHaveLength(1))
    const entry = fake.entries[0]!
    expect(entry).toMatchObject({ dialect: 'bigquery', database: 'analytics' })
    expect(entry.finalDatabase).toBeUndefined()
    await f.queryHistory.openInNewTab(entry.id)
    expect(f.documents.active).toMatchObject({ provider: 'bigquery', database: 'analytics', connectionId: 'bq' })
  })

  it('reopens the original verified target across duplicate labels and new handles, never a different server or account', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const fake = createFakeHistoryApi('encrypted')
    Object.assign(f.api, { queryHistory: fake.api })
    f.api.push(readyBackend())
    await f.settings.update({ 'environment.queryHistory.enabled': true })
    const principal = { provider: 'sqlserver' as const, authentication: 'sql' as const, id: 'reader-id' }
    const stage = { ...connectionInfo('stage'), displayName: 'Reports', server: 'sql-stage', environment: 'Staging', authentication: { principal, credential: { profileId: crypto.randomUUID(), revision: crypto.randomUUID() } } }
    f.connections.add({ ...stage, id: 'prod', server: 'sql-prod', environment: 'Production' }, connectionOptions)
    f.connections.add(stage, connectionOptions)
    const tab = f.documents.create('Reports.sql', 'SELECT 17', 'master', stage.id)
    f.api.execute.mockResolvedValueOnce({ ok: true, value: queryOutput })
    await f.queries.execute(tab.id)
    await vi.waitFor(() => expect(fake.entries).toHaveLength(1))
    const entry = fake.entries[0]!
    const reopen = async () => {
      expect(await f.queryHistory.openInNewTab(entry.id)).toBe(true)
      return f.documents.active?.connectionId
    }
    expect(await reopen()).toBe('stage')
    expect(entry.target).toEqual({ id: f.connections.get('stage')!.targetId, endpoint: 'sql-stage', principal })
    expect(JSON.stringify(entry)).not.toContain(stage.authentication.credential.profileId)
    const live = f.connections.get('stage')!
    const snapshot = vi.spyOn(f.connections, 'getSnapshot').mockReturnValueOnce([live, { ...live }])
    try { expect(await reopen()).toBeUndefined() } finally { snapshot.mockRestore() }
    f.connections.replace('stage', { ...stage, id: 'new-handle', displayName: 'Renamed' }, connectionOptions)
    expect(await reopen()).toBe('new-handle')
    f.connections.replace('new-handle', { ...stage, server: 'sql-prod' }, connectionOptions)
    expect(await reopen()).toBeUndefined()
    f.connections.replace('stage', { ...stage, authentication: { principal: { ...principal, id: 'another-id' } } }, connectionOptions)
    expect(await reopen()).toBeUndefined()
    f.connections.replace('stage', { ...stage, authentication: undefined }, connectionOptions)
    expect(await reopen()).toBeUndefined()
    f.connections.replace('stage', { ...stage, providerId: 'bigquery' }, connectionOptions)
    expect(await reopen()).toBeUndefined()
    expect(f.api.execute).toHaveBeenCalledTimes(1)
  })

  it('opens legacy history disconnected even when a single live server has the same name', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const fake = createFakeHistoryApi('encrypted')
    Object.assign(f.api, { queryHistory: fake.api })
    f.api.push(readyBackend())
    f.connections.add({ ...connectionInfo('prod'), displayName: 'Reports' }, connectionOptions)
    await fake.api.record({ sqlText: 'SELECT 1', dialect: 'sqlserver', server: 'Reports', database: 'Sales', status: 'succeeded', durationMs: 1 })
    await f.queryHistory.openInNewTab(fake.entries[0]!.id)
    expect(f.documents.active?.connectionId).toBeUndefined()
    expect(f.documents.active).toMatchObject({ lastServer: 'Reports', database: 'Sales' })
  })

  it('records a cancelled history entry when the query tab closes mid-flight', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    await fixture.settings.update({ 'environment.queryHistory.enabled': true, 'environment.queryHistory.recordFailedQueries': true })
    const fake = createFakeHistoryApi('encrypted')
    Object.assign(fixture.api, { queryHistory: fake.api })
    fixture.api.push(readyBackend())
    fixture.connections.add(connectionInfo('srv-close'), connectionOptions)
    const tab = fixture.documents.create('MidFlight.sql', 'SELECT 1 FROM dbo.LongRunning;', 'master', 'srv-close')
    fixture.documents.activate(tab.id)

    let resolveExec!: (value: { ok: true; value: typeof queryOutput }) => void
    fixture.api.execute.mockImplementationOnce(() => new Promise(resolve => { resolveExec = resolve }))

    const runPromise = fixture.queries.execute(tab.id)
    await vi.waitFor(() => expect(fixture.api.execute).toHaveBeenCalledTimes(1))

    // Close the tab while the query is still executing on the backend (tab closes after cancelSettleMs before execute resolves)
    await fixture.documents.close(tab.id)
    expect(fixture.documents.get(tab.id)).toBeUndefined()

    // Backend settles with cancelled after tab close
    resolveExec({ ok: true, value: { ...queryOutput, status: 'cancelled', elapsedMs: 420 } })
    await runPromise

    await vi.waitFor(() => expect(fake.entries).toHaveLength(1))
    expect(fake.entries[0]!.status).toBe('cancelled')
    expect(fake.entries[0]!.preview).toContain('dbo.LongRunning')
  })

  it('records Multi-Server and Cross-Engine executions with per-dialect splitting, (+N) labels, row/byte sums, partial failure, timeout, and cancel', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    await fixture.settings.update({ 'environment.queryHistory.enabled': true, 'environment.queryHistory.recordFailedQueries': true })
    const fake = createFakeHistoryApi('encrypted')
    Object.assign(fixture.api, { queryHistory: fake.api })
    fixture.api.push(readyBackend())

    const sqlA = { ...connectionInfo('sql-a'), displayName: 'SQL-A', server: 'sql-a.local', database: 'Sales', environment: 'Production', authentication: { principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' } } as const }
    const sqlB = { ...connectionInfo('sql-b'), displayName: 'SQL-B', server: 'sql-b.local', database: 'Sales', environment: 'Production' }
    const bqA = { ...connectionInfo('bq-a'), providerId: 'bigquery' as const, displayName: 'BQ-Analytics', server: 'bq-proj-1', database: 'analytics', environment: 'Staging', authentication: { principal: { provider: 'bigquery', project: 'bq-proj-1', principal: 'account-a' } } as const }
    fixture.connections.add(sqlA, connectionOptions)
    fixture.connections.add(sqlB, connectionOptions)
    fixture.connections.add(bqA, connectionOptions)

    // 1. Same-engine multi-target run: succeeded across 2 SQL Server targets
    const multiTab = fixture.documents.openMultiQuery({
      mode: 'same',
      name: 'Multi.sql',
      sql: 'SELECT * FROM dbo.Orders;',
      targets: [
        { targetId: 'sql-a', connectionId: 'sql-a', provider: 'sqlserver', database: 'Sales', enabled: true },
        { targetId: 'sql-b', connectionId: 'sql-b', provider: 'sqlserver', database: 'Sales', enabled: true }
      ]
    })
    const executeMultiMock = vi.fn()
    Object.assign(fixture.api, { executeMulti: executeMultiMock })

    executeMultiMock.mockResolvedValueOnce({
      ok: true,
      value: {
        status: 'completed',
        mode: 'fireAndForget',
        targets: [
          { targetKey: 'sql-a', provider: 'sqlserver', label: 'SQL-A', status: 'succeeded', batchesCompleted: 1, batchesTotal: 1, rowsAffected: -1, elapsedMs: 30, resultSetIds: [1] },
          { targetKey: 'sql-b', provider: 'sqlserver', label: 'SQL-B', status: 'succeeded', batchesCompleted: 1, batchesTotal: 1, rowsAffected: -1, elapsedMs: 40, resultSetIds: [2] }
        ],
        resultSets: [
          { resultId: 1, batchNumber: 1, iteration: 1, columns: [], rowsRead: 12, rowsAvailable: 12, truncated: false, memoryBytes: 100, rowBytes: 10 },
          { resultId: 2, batchNumber: 1, iteration: 1, columns: [], rowsRead: 8, rowsAvailable: 8, truncated: false, memoryBytes: 80, rowBytes: 10 }
        ],
        discardedResultSets: 0,
        messages: [],
        messagesTruncated: false,
        elapsedMs: 45,
        budget: { usedBytes: 0, globalBytes: 1000, queryBytes: 0, order: 1 },
        completedAt: new Date().toISOString()
      }
    })
    await fixture.queries.executeMulti(multiTab.id, { mode: 'fireAndForget' })
    await vi.waitFor(() => expect(fake.entries).toHaveLength(1))
    expect(fake.entries[0]!.dialect).toBe('sqlserver')
    expect(fake.entries[0]!.server).toBe('SQL-A (+1)')
    expect(fake.entries[0]!.target).toBeUndefined()
    expect(fake.entries[0]!.rowCount).toBe(20)
    expect(fake.entries[0]!.status).toBe('succeeded')

    // 2. Same-engine multi-target partial failure & multiSummary.status = timedOut
    executeMultiMock.mockResolvedValueOnce({
      ok: true,
      value: {
        status: 'partialFailure',
        mode: 'fireAndForget',
        targets: [
          { targetKey: 'sql-a', provider: 'sqlserver', label: 'SQL-A', status: 'succeeded', batchesCompleted: 1, batchesTotal: 1, rowsAffected: 5, elapsedMs: 20, resultSetIds: [] },
          { targetKey: 'sql-b', provider: 'sqlserver', label: 'SQL-B', status: 'failed', batchesCompleted: 0, batchesTotal: 1, rowsAffected: -1, elapsedMs: 25, resultSetIds: [], error: { code: 'SQL_ERROR', message: 'Permission denied on dbo.Orders' } }
        ],
        resultSets: [],
        discardedResultSets: 0,
        messages: [],
        messagesTruncated: false,
        elapsedMs: 25,
        budget: { usedBytes: 0, globalBytes: 1000, queryBytes: 0, order: 2 },
        completedAt: new Date().toISOString()
      }
    })
    await fixture.queries.executeMulti(multiTab.id, { mode: 'fireAndForget' })
    await vi.waitFor(() => expect(fake.entries).toHaveLength(2))
    expect(fake.entries[0]!.status).toBe('failed')
    expect(fake.entries[0]!.errorSummary).toContain('Permission denied')

    executeMultiMock.mockResolvedValueOnce({
      ok: true,
      value: {
        status: 'timedOut',
        mode: 'fireAndForget',
        targets: [
          { targetKey: 'sql-a', provider: 'sqlserver', label: 'SQL-A', status: 'timedOut', batchesCompleted: 0, batchesTotal: 1, rowsAffected: -1, elapsedMs: 30_000, resultSetIds: [] },
          { targetKey: 'sql-b', provider: 'sqlserver', label: 'SQL-B', status: 'timedOut', batchesCompleted: 0, batchesTotal: 1, rowsAffected: -1, elapsedMs: 30_000, resultSetIds: [] }
        ],
        resultSets: [],
        discardedResultSets: 0,
        messages: [],
        messagesTruncated: false,
        elapsedMs: 30_000,
        budget: { usedBytes: 0, globalBytes: 1000, queryBytes: 0, order: 3 },
        completedAt: new Date().toISOString()
      }
    })
    await fixture.queries.executeMulti(multiTab.id, { mode: 'fireAndForget' })
    await vi.waitFor(() => expect(fake.entries).toHaveLength(3))
    expect(fake.entries[0]!.status).toBe('failed')
    expect(fake.entries[0]!.errorSummary).toContain('timed out')

    // 3. Same-engine cancel
    executeMultiMock.mockResolvedValueOnce({ ok: false, code: 'CANCELLED', error: 'Canceled by user' })
    await fixture.queries.executeMulti(multiTab.id, { mode: 'fireAndForget' })
    await vi.waitFor(() => expect(fake.entries).toHaveLength(4))
    expect(fake.entries[0]!.status).toBe('cancelled')

    // 4. Cross-engine run (SQL Server + BigQuery): emits TWO entries, one per dialect, with independent statuses
    const crossTab = fixture.documents.openMultiQuery({
      mode: 'cross',
      name: 'Cross.sql',
      sql: 'SELECT 1;',
      targets: [
        { targetId: 'sql-a', connectionId: 'sql-a', provider: 'sqlserver', database: 'Sales', enabled: true },
        { targetId: 'bq-a', connectionId: 'bq-a', provider: 'bigquery', database: 'analytics', enabled: true }
      ]
    })
    executeMultiMock.mockResolvedValueOnce({
      ok: true,
      value: {
        status: 'partialFailure',
        mode: 'crossEngineReadOnly',
        targets: [
          { targetKey: 'sql-a', provider: 'sqlserver', label: 'SQL-A', status: 'succeeded', batchesCompleted: 1, batchesTotal: 1, rowsAffected: 7, elapsedMs: 15, resultSetIds: [] },
          { targetKey: 'bq-a', provider: 'bigquery', label: 'BQ-Analytics', status: 'failed', batchesCompleted: 0, batchesTotal: 1, rowsAffected: -1, elapsedMs: 60, resultSetIds: [], bytesProcessed: 4096, error: { code: 'BQ_ERR', message: 'Dataset not found' } }
        ],
        resultSets: [],
        discardedResultSets: 0,
        messages: [],
        messagesTruncated: false,
        elapsedMs: 60,
        budget: { usedBytes: 0, globalBytes: 1000, queryBytes: 0, order: 4 },
        completedAt: new Date().toISOString()
      }
    })
    await fixture.queries.executeMulti(crossTab.id, {
      mode: 'crossEngineReadOnly',
      scripts: { sqlserver: 'SELECT TOP 5 * FROM dbo.Users;', bigquery: 'SELECT * FROM analytics.users LIMIT 5;' }
    })
    await vi.waitFor(() => expect(fake.entries).toHaveLength(6))
    const latestTwo = fake.entries.slice(0, 2)
    const sqlEntry = latestTwo.find(e => e.dialect === 'sqlserver')!
    const bqEntry = latestTwo.find(e => e.dialect === 'bigquery')!
    expect(sqlEntry.server).toBe('SQL-A')
    expect(sqlEntry.target?.id).toBe(fixture.connections.get(sqlA.id)?.targetId)
    expect(bqEntry.target?.id).toBe(fixture.connections.get(bqA.id)?.targetId)
    expect(sqlEntry.status).toBe('succeeded')
    expect(sqlEntry.rowCount).toBe(7)
    expect(sqlEntry.preview).toContain('dbo.Users')
    expect(bqEntry.server).toBe('BQ-Analytics')
    expect(bqEntry.status).toBe('failed')
    expect(bqEntry.bytesProcessed).toBe(4096)
    expect(bqEntry.errorSummary).toContain('Dataset not found')
    expect(bqEntry.preview).toContain('analytics.users')

    // 5. Cross-engine cancel emits two cancelled entries
    executeMultiMock.mockResolvedValueOnce({ ok: false, code: 'CANCELLED', error: 'Canceled' })
    await fixture.queries.executeMulti(crossTab.id, {
      mode: 'crossEngineReadOnly',
      scripts: { sqlserver: 'SELECT 10;', bigquery: 'SELECT 20;' }
    })
    await vi.waitFor(() => expect(fake.entries).toHaveLength(8))
    expect(fake.entries.slice(0, 2).every(e => e.status === 'cancelled')).toBe(true)

    await fixture.queryHistory.openInNewTab(bqEntry.id)
    expect(fixture.documents.active).toMatchObject({ provider: 'bigquery', database: 'analytics', connectionId: bqA.id })
    fixture.connections.replace(bqA.id, { ...bqA, authentication: { principal: { ...bqA.authentication.principal, principal: 'Account-A' } } }, connectionOptions)
    await fixture.queryHistory.openInNewTab(bqEntry.id)
    expect(fixture.documents.active).toMatchObject({ provider: 'bigquery', database: 'analytics' })
    expect(fixture.documents.active?.connectionId).toBeUndefined()
  })

  it('skips background refresh while the Query History tab is hidden and refreshes on reveal', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    await fixture.settings.update({ 'environment.queryHistory.enabled': true })
    const fake = createFakeHistoryApi('encrypted')
    Object.assign(fixture.api, { queryHistory: fake.api })
    fixture.api.push(readyBackend())
    fixture.connections.add(connectionInfo('srv-vis'), connectionOptions)

    // Mount panel, then unmount it to simulate switching away to a SQL tab (EditorArea unmounts hidden custom panels)
    const mounted = await mountPanel(fixture)
    await vi.waitFor(() => expect(fake.api.list).toHaveBeenCalledTimes(1))
    act(() => { mounted.root.unmount() })
    mounted.container.remove()

    // Execute a query while Query History tab is open but hidden: must NOT trigger list() refresh
    const sqlTab = fixture.documents.create('Hidden.sql', 'SELECT 999;', 'master', 'srv-vis')
    fixture.documents.activate(sqlTab.id)
    fixture.api.execute.mockResolvedValueOnce({ ok: true, value: { ...queryOutput, elapsedMs: 10 } })
    await fixture.queries.execute(sqlTab.id)
    await vi.waitFor(() => expect(fake.entries).toHaveLength(1))
    expect(fake.api.list).toHaveBeenCalledTimes(1)

    // Re-reveal panel: deferred refresh runs once on mount
    const container2 = document.createElement('div')
    document.body.appendChild(container2)
    const root2 = createRoot(container2)
    cleanups.push(() => { act(() => { root2.unmount() }); container2.remove() })
    await act(async () => {
      root2.render(
        createElement(WorkbenchProvider, {
          workbench: fixture as unknown as Workbench,
          children: createElement(QueryHistoryPanel, { documentId: fixture.queryHistory.getSnapshot().documentId! })
        })
      )
      await Promise.resolve()
    })
    await vi.waitFor(() => expect(fake.api.list).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(container2.querySelectorAll('[role="option"]')).toHaveLength(1))
  })

  it('keeps zero-shift error chip popover, accessible non-nested listbox with arrow keys, BigQuery provider preservation, viewState cursor update, pagination, and single initial fetch (H2, H3, H4, M5, M6, L2, L3)', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const fake = createFakeHistoryApi('encrypted')
    fake.setPinnedBudgetFull(true)
    Object.assign(fixture.api, { queryHistory: fake.api })

    const now = Date.now()
    // Seed 202 entries so pagination triggers (defaultPageSize = 200)
    await fake.api.record({
      sqlText: 'SELECT * FROM analytics.missing_table;',
      dialect: 'bigquery',
      server: 'bq-disconnected-proj',
      database: 'analytics',
      status: 'failed',
      durationMs: 410,
      errorSummary: 'Not found: Table analytics.missing_table',
      executedAt: now
    })
    for (let i = 1; i <= 201; i++) {
      await fake.api.record({
        sqlText: `SELECT ${i} AS n;`,
        dialect: 'sqlserver',
        server: 'SQL-01',
        status: 'succeeded',
        durationMs: 10,
        executedAt: now - i * 1000
      })
    }

    const { container } = await mountPanel(fixture)
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(200))

    // L3: Opening panel + mount only fires one list() IPC call (not duplicate)
    expect(fake.api.list).toHaveBeenCalledTimes(1)

    // L2: Pinned limit reached pill renders when pinnedBudgetFull is true
    expect(container.textContent).toContain('Pinned limit reached')

    for (const row of ['.qh-filters', '.qh-detail-toolbar', '.qh-detail-meta']) {
      expect(container.querySelector(row + ' .scroll-strip-viewport .scroll-strip-content button')).toBeTruthy()
    }

    // H2: Zero conditional .qh-detail-error flex banner above editor; error sits inside .qh-detail-meta chip popover
    expect(container.querySelector('.qh-detail-error')).toBeNull()
    const errorTrigger = [...container.querySelectorAll<HTMLButtonElement>('.qh-detail-meta button')]
      .find(btn => btn.textContent?.includes('Error details'))!
    expect(errorTrigger).toBeDefined()
    await act(async () => { errorTrigger.click(); await Promise.resolve() })
    const errPopover = document.body.querySelector('.state-chip-popover')
    expect(errPopover?.textContent).toContain('Not found: Table analytics.missing_table')
    await act(async () => { errorTrigger.click(); await Promise.resolve() })

    // H3: Zero nested <button> inside [role="option"]; roving tabIndex + ArrowDown moves selection
    const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')]
    expect(options[0]!.querySelector('button')).toBeNull()
    expect(options[0]!.tabIndex).toBe(0)
    expect(options[1]!.tabIndex).toBe(-1)
    await act(async () => {
      options[0]!.focus()
      options[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      await Promise.resolve()
    })
    await vi.waitFor(() => expect(options[1]!.getAttribute('aria-selected')).toBe('true'))
    await act(async () => {
      options[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
      await Promise.resolve()
    })
    await vi.waitFor(() => expect(options[0]!.getAttribute('aria-selected')).toBe('true'))

    // H4: Open in New Tab for disconnected BigQuery entry preserves provider: 'bigquery'
    const bqId = fixture.queryHistory.getSnapshot().selectedId!
    await act(async () => { await fixture.queryHistory.openInNewTab(bqId) })
    const openedDoc = fixture.documents.getSnapshot().documents.find(doc => doc.provider === 'bigquery')
    expect(openedDoc).toBeDefined()

    // M5: insertAtCaret updates viewState cursor position so sequential inserts into an unmounted tab append at post-insert caret
    const targetDoc = await act(async () => fixture.documents.create('Target.sql', 'SELECT 1;\n', 'master'))
    await act(async () => {
      fixture.documents.activate(targetDoc.id)
      await fixture.queryHistory.insertAtCaret(bqId)
      fixture.documents.insertAtCaret(targetDoc.id, ' -- second')
    })
    expect(fixture.documents.getText(targetDoc.id)).toBe('SELECT 1;\nSELECT * FROM analytics.missing_table; -- second')

    // M6: Load more pagination button loads remaining 2 entries
    const loadMoreBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('Load More (2 remaining)'))!
    expect(loadMoreBtn).toBeDefined()
    await act(async () => { loadMoreBtn.click(); await Promise.resolve() })
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(202))

    // R2-L4: Changing filter keeps previous entries mounted while pending (no EmptyState flash) and resets limit to 200
    let resolvePending!: () => void
    const originalList = fake.api.list
    fake.api.list = vi.fn(async params => {
      await new Promise<void>(resolve => { resolvePending = resolve })
      return originalList(params)
    })
    await act(async () => {
      fixture.queryHistory.setFilter({ dialect: 'bigquery' })
      await Promise.resolve()
    })
    expect(container.querySelectorAll('[role="option"]').length).toBeGreaterThan(0)
    expect(container.textContent).not.toContain('No matching history entries')
    expect(fake.api.list).toHaveBeenCalledWith(expect.objectContaining({ limit: 200 }))
    await act(async () => { resolvePending(); await Promise.resolve() })
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(1))

    // R2-L3: clearHistory returns structured failure instead of masking error as 0 cleared
    fake.api.clear = vi.fn(async () => ({ ok: false as const, error: 'Storage temporarily locked.' }))
    const failedClear = await fixture.queryHistory.clearHistory(false)
    expect(failedClear).toEqual({ ok: false, deleted: 0, error: 'Storage temporarily locked.' })
  })
})

describe('Clear History in Options', () => {
  const open = async (pinned: boolean) => {
    const fake = createFakeHistoryApi()
    for (const sqlText of ['SELECT 1', 'SELECT 2']) await fake.api.record({ sqlText, dialect: 'sqlserver', server: 'server-a', status: 'succeeded', durationMs: 1 })
    if (pinned) await fake.api.togglePin(fake.entries[0]!.id, true)
    vi.stubGlobal('varia', { queryHistory: fake.api })
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => root.render(createElement(QueryHistoryOptionsSection)))
    const button = (name: string) => [...container.querySelectorAll('button')].find(item => item.textContent?.trim() === name)
    const click = (name: string) => act(async () => button(name)!.click())
    return { ...fake, container, button, click, close: async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() } }
  }

  it.each([false, true])('keeps the button in place while it asks, so a second click deletes nothing (pinned entries: %s)', async pinned => {
    const view = await open(pinned)
    try {
      const ask = view.button('Clear History…')!
      await view.click('Clear History…')
      const question = view.container.querySelector('[role="group"][aria-label="Confirm Clear History"]')!
      expect([...question.querySelectorAll('button')].map(item => item.textContent)).toEqual([...pinned ? ['Clear Unpinned Only'] : [], 'Confirm Clear All', 'Cancel'])
      expect(view.button('Clear History…')).toBe(ask)
      expect(ask.getAttribute('aria-disabled')).toBe('true')
      expect(ask.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      // The second click of a double-click: it leaves the focus on Cancel, too.
      expect(ask.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))).toBe(false)
      await view.click('Clear History…')
      expect(view.api.clear).not.toHaveBeenCalled()
      expect(document.activeElement?.textContent).toBe('Cancel')
    } finally { await view.close() }
  })

  it('returns the focus to the button that asked, however the question is answered', async () => {
    const view = await open(true)
    try {
      const ask = view.button('Clear History…')!
      await view.click('Clear History…'); await view.click('Cancel')
      expect(document.activeElement).toBe(ask)
      await view.click('Clear History…')
      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      await act(async () => { document.activeElement!.dispatchEvent(escape) })
      expect([escape.defaultPrevented, view.button('Cancel'), document.activeElement]).toEqual([true, undefined, ask])
      expect(view.api.clear).not.toHaveBeenCalled()
      await view.click('Clear History…'); await view.click('Clear Unpinned Only')
      expect(view.api.clear).toHaveBeenLastCalledWith({ keepPinned: true })
      expect(document.activeElement).toBe(ask)
      await view.click('Clear History…'); await view.click('Confirm Clear All')
      expect(view.api.clear).toHaveBeenLastCalledWith({ keepPinned: false })
      expect(view.container.textContent).toContain('Cleared 1 history entry.')
      // Nothing is left to clear, and the focus is still in the dialog.
      expect([document.activeElement, ask.getAttribute('aria-disabled')]).toEqual([ask, 'true'])
    } finally { await view.close() }
  })
})
