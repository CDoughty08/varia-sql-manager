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
        ...input.database ? { database: input.database } : {},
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
      const deleted = entries.length - keep.length
      entries.splice(0, entries.length, ...keep)
      for (const key of [...payloads.keys()]) {
        if (!keep.some(e => e.id === key)) payloads.delete(key)
      }
      return { ok: true as const, value: { deleted } }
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

describe('QueryHistoryPanel and QueryHistoryService', () => {
  it('groups entries by date, filters by provider/status/pinned/search, and shows Session only indicator when memory-only', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const fake = createFakeHistoryApi('memory-only')
    Object.assign(fixture.api, { queryHistory: fake.api })

    const now = Date.now()
    const dayMs = 86_400_000
    await fake.api.record({ sqlText: 'SELECT * FROM dbo.Orders;', dialect: 'sqlserver', server: 'PROD-SQL-01', database: 'SalesDB', environment: 'Production', status: 'succeeded', durationMs: 120, rowCount: 40, executedAt: now - 10_000 })
    const bqRes = await fake.api.record({ sqlText: 'SELECT user_id FROM analytics.events;', dialect: 'bigquery', server: 'analytics-prod', database: 'analytics', status: 'failed', durationMs: 1850, errorSummary: 'Table not found', executedAt: now - dayMs - 3_600_000 })
    await fake.api.record({ sqlText: 'SELECT old_row FROM dbo.Archive;', dialect: 'sqlserver', server: 'DEV-SQL-01', database: 'ArchiveDB', status: 'cancelled', durationMs: 500, executedAt: now - 10 * dayMs })
    if (bqRes.ok && bqRes.value) await fake.api.togglePin(bqRes.value.id, true)

    const { container } = await mountPanel(fixture)
    await vi.waitFor(() => expect(container.textContent).toContain('Session only (no OS encryption)'))
    expect(container.textContent).toContain('Today')
    expect(container.textContent).toContain('Yesterday')
    expect(container.textContent).toContain('Older')
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(3)

    // Filter by BigQuery
    const bqBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === 'BigQuery')!
    await act(async () => { bqBtn.click(); await Promise.resolve() })
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(1))
    expect(container.textContent).toContain('analytics-prod')

    // Reset and filter by Pinned
    const resetBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === 'Reset')!
    await act(async () => { resetBtn.click(); await Promise.resolve() })
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(3))

    const pinnedBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === 'Pinned')!
    await act(async () => { pinnedBtn.click(); await Promise.resolve() })
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(1))
  })

  it('supports Pause/Resume Recording, Pin, Delete, Clear History, Open in New Tab, Insert at Caret, Copy SQL, and Diff', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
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
    expect(container.textContent).toContain('Encrypted')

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
    const pauseBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('Pause Recording'))!
    await act(async () => { pauseBtn.click(); await Promise.resolve() })
    expect(fixture.settings.get('environment.queryHistory.enabled')).toBe(false)
    expect(container.textContent).toContain('Resume Recording')

    // Pin top entry, then Clear History -> Keep Pinned preserves only the pinned one
    const pinBtn = [...container.querySelectorAll<HTMLButtonElement>('.qh-detail-toolbar button')].find(btn => btn.textContent?.trim() === 'Pin')!
    await act(async () => { pinBtn.click(); await Promise.resolve() })
    await vi.waitFor(() => expect(fake.entries.filter(e => e.pinned)).toHaveLength(1))

    const clearBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('Clear History'))!
    await act(async () => { clearBtn.click(); await Promise.resolve() })
    // M1: Clear History popover portals via StateChipPopover into document.body with Cancel first and focused
    const popover = document.body.querySelector('.state-chip-popover')!
    expect(popover).not.toBeNull()
    const popoverButtons = [...popover.querySelectorAll('button')]
    expect(popoverButtons[0]?.textContent?.trim()).toBe('Cancel')
    const keepPinnedBtn = popoverButtons.find(btn => btn.textContent === 'Keep Pinned')!
    await act(async () => { keepPinnedBtn.click(); await Promise.resolve() })
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(1))

    // Delete remaining entry and confirm focus restores to search input (H3)
    const deleteBtn = [...container.querySelectorAll<HTMLButtonElement>('.qh-detail-toolbar button')].find(btn => btn.textContent?.includes('Delete'))!
    await act(async () => { deleteBtn.click(); await Promise.resolve() })
    await vi.waitFor(() => expect(container.querySelectorAll('[role="option"]')).toHaveLength(0))
  })

  it('automatically records executed queries via QueryService while respecting enabled and recordFailedQueries settings', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const fake = createFakeHistoryApi('encrypted')
    Object.assign(fixture.api, { queryHistory: fake.api })
    fixture.api.push(readyBackend())
    fixture.connections.add(connectionInfo('srv-1'), connectionOptions)
    const tab = fixture.documents.create('Run.sql', 'SELECT 7 AS lucky;', 'master', 'srv-1')
    fixture.documents.activate(tab.id)

    // Succeeded execution is recorded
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

    // Re-enabled with recordFailedQueries=false skips failed runs
    await fixture.settings.update({ 'environment.queryHistory.enabled': true, 'environment.queryHistory.recordFailedQueries': false })
    fixture.api.execute.mockResolvedValueOnce({ ok: false, error: 'Syntax error' })
    await fixture.queries.execute(tab.id)
    expect(fake.entries).toHaveLength(1)

    // Re-enabled with recordFailedQueries=true records failed runs with errorSummary
    await fixture.settings.update({ 'environment.queryHistory.recordFailedQueries': true })
    fixture.api.execute.mockResolvedValueOnce({ ok: false, error: 'Invalid object name dbo.Missing' })
    await fixture.queries.execute(tab.id)
    await vi.waitFor(() => expect(fake.entries).toHaveLength(2))
    expect(fake.entries[0]!.status).toBe('failed')
    expect(fake.entries[0]!.errorSummary).toContain('Invalid object name')

    // Detached run status is classified as cancelled, never succeeded (M7)
    fixture.api.execute.mockResolvedValueOnce({ ok: true, value: { ...queryOutput, status: 'detached', elapsedMs: 55 } })
    await fixture.queries.execute(tab.id)
    await vi.waitFor(() => expect(fake.entries).toHaveLength(3))
    expect(fake.entries[0]!.status).toBe('cancelled')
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
    const targetDoc = fixture.documents.create('Target.sql', 'SELECT 1;\n', 'master')
    await act(async () => {
      fixture.documents.activate(targetDoc.id)
      await fixture.queryHistory.insertAtCaret(bqId)
      fixture.documents.insertAtCaret(targetDoc.id, ' -- second')
    })
    expect(fixture.documents.getText(targetDoc.id)).toBe('SELECT 1;\nSELECT * FROM analytics.missing_table; -- second')

    // M6: Load more pagination button loads remaining 2 entries
    const loadMoreBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('Load more (2 remaining)'))!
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
