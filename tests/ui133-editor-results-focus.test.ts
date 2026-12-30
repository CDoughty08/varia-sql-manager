// @vitest-environment happy-dom
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../src/renderer/src/core/events'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { guardModals } from '../src/renderer/src/core/modal-guard'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { BigQueryPlanService } from '../src/renderer/src/bigquery/BigQueryPlanService'
import BigQueryPlanDocument from '../src/renderer/src/bigquery/BigQueryPlanDocument'
import { clearBigQueryPlanCache, writeBigQueryPlanCache } from '../src/renderer/src/bigquery/BigQueryPlanCache'
import SubDialog from '../src/renderer/src/dialogs/SubDialog'
import FilterDialog from '../src/renderer/src/explorer/FilterDialog'
import PeekCard from '../src/renderer/src/explorer/PeekCard'
import { PeekService } from '../src/renderer/src/explorer/PeekService'
import QueryHistoryPanel from '../src/renderer/src/history/QueryHistoryPanel'
import StateChipPopover from '../src/renderer/src/kit/StateChipPopover'
import ResultPlans from '../src/renderer/src/plans/ResultPlans'
import QueryBar from '../src/renderer/src/QueryBar'
import QuerySizeWarning from '../src/renderer/src/QuerySizeWarning'
import RecoveryDialog from '../src/renderer/src/RecoveryDialog'
import MessagesView from '../src/renderer/src/results/MessagesView'
import { QuickInputService } from '../src/renderer/src/quickinput/QuickInputService'
import { EditorStatusService } from '../src/renderer/src/services/editor-status'
import { SafetyGuardService, safetyReadOnlyMarkerOwner } from '../src/renderer/src/services/safety-guard'
import { SafetyPromptService } from '../src/renderer/src/services/safety-prompts'
import { WorkspaceService } from '../src/renderer/src/services/workspace'
import { Sheet } from '../src/renderer/src/settings/shortcuts/ConflictSheet'
import ThemeNotice from '../src/renderer/src/ThemeNotice'
import { trapFocus } from '../src/renderer/src/trap-focus'
import { folderSpecs } from '../src/shared/explorer/catalog'
import type { BigQueryJobPlan } from '../src/shared/bigquery/plan'
import { defaultSettings } from '../src/shared/settings/catalog'
import type { ClassifiedStatement } from '../src/shared/safety/guardrails'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { documentFixture } from './fixtures/documents'
import { connectionInfo, queryOutput, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(cleanup => cleanup())
  document.body.replaceChildren()
  clearBigQueryPlanCache()
  vi.restoreAllMocks()
})

const rectList = [{ x: 0, y: 0, width: 80, height: 24 }] as unknown as DOMRectList
function giveRect(el: HTMLElement): HTMLElement {
  el.getClientRects = () => rectList
  return el
}

const makeStatement = (): ClassifiedStatement => ({
  category: 'dmlUnscoped',
  kind: 'DELETE (no WHERE)',
  startLine: 1,
  startColumn: 1,
  endLine: 1,
  endColumn: 24,
  batchNumber: 1,
  tempOnly: false,
  readOnlyAllowed: false,
  summary: 'DELETE FROM dbo.Orders',
  readOnlyReason: 'DELETE is not allowed in Read-Only mode.'
})

const samplePlan: BigQueryJobPlan = {
  project: 'demo-proj',
  jobId: 'bq_job_retained',
  location: 'US',
  statementType: 'SELECT',
  state: 'done',
  stages: [{
    id: '0',
    name: 'S00: Input',
    status: 'COMPLETE',
    recordsRead: 100,
    recordsWritten: 100,
    shuffleOutputBytes: 0,
    shuffleOutputBytesSpilled: 0,
    slotMs: 100,
    waitMsAvg: 1,
    waitMsMax: 2,
    readMsAvg: 1,
    readMsMax: 2,
    computeMsAvg: 1,
    computeMsMax: 2,
    writeMsAvg: 1,
    writeMsMax: 2,
    waitRatioAvg: 0.1,
    waitRatioMax: 0.1,
    readRatioAvg: 0.1,
    readRatioMax: 0.1,
    computeRatioAvg: 0.1,
    computeRatioMax: 0.1,
    writeRatioAvg: 0.1,
    writeRatioMax: 0.1,
    parallelInputs: 1,
    completedParallelInputs: 1,
    inputStages: [],
    steps: [{ kind: 'READ', substeps: ['FROM demo.orders'] }]
  }],
  timeline: []
}

describe('UI-535 (#1763): SQL focus fallback, BigQuery provenance, and safety-guard marker cleanup', () => {
  it('falls back to documents.focusActive() in App.tsx when remembered SQL node does not accept focus', () => {
    const appSrc = readFileSync(join('src', 'renderer', 'src', 'App.tsx'), 'utf8')
    expect(appSrc).toContain("if (workspace === 'sql' && (!layer || !layer.contains(document.activeElement))) documents.focusActive()")
  })

  it('uses BigQuery run provenance in MessagesView and OutputPane even after the tab switches to SQL Server', async () => {
    const fx = workbenchFixture()
    cleanups.push(() => fx.dispose())
    const bqConn = { id: '11111111-1111-4111-8111-111111111111', server: 'bq-proj', database: 'analytics', serverVersion: 'BigQuery', login: 'analyst@example.com', providerId: 'bigquery' as const, generation: 1 }
    const sqlConn = { ...connectionInfo('sql-srv'), id: '22222222-2222-4222-8222-222222222222', database: 'master', providerId: 'sqlserver' as const }
    fx.connections.add(bqConn, { provider: 'bigquery', project: 'bq-proj', authentication: 'gcloud', dataset: 'analytics' })
    fx.connect(sqlConn)

    const doc = fx.documents.create('bq.sql', 'SELECT 1', 'analytics', bqConn.id)
    fx.results.begin(doc.id, 'q-bq-1')
    await fx.results.finish(doc.id, 'q-bq-1', {
      summary: {
        ...queryOutput,
        elapsedMs: 120,
        database: 'analytics',
        job: {
          jobId: 'job_prov_1',
          project: 'bq-proj',
          location: 'US',
          statementType: 'SELECT',
          endedAt: Date.now() - 10_000,
          destination: { project: 'bq-proj', dataset: 'analytics', table: 'orders', temporary: false }
        }
      }
    })
    // Record provenance matching the completed BigQuery run, then switch the tab to SQL Server.
    ;(fx.queries as unknown as { publish(next: unknown): void }).publish({
      [doc.id]: {
        provenance: { queryId: 'q-bq-1', connectionId: bqConn.id, generation: bqConn.generation, database: 'analytics' }
      }
    })
    fx.documents.update(doc.id, { connectionId: sqlConn.id, database: 'master' })

    const openObject = vi.fn()
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { ...fx, bigQueryProperties: { openObject } } as unknown as Workbench,
        children: createElement(MessagesView, { tabId: doc.id, tab: fx.results.getSnapshot()[doc.id]! })
      }))
    })

    // Destination table link stays enabled and opens via originating BigQuery connection bqConn.id (not sqlConn.id).
    const tableLink = host.querySelector<HTMLButtonElement>('.bq-job-table-link')!
    expect(tableLink).not.toBeNull()
    expect(tableLink.disabled).toBe(false)
    await act(async () => { tableLink.click() })
    expect(openObject).toHaveBeenCalledWith(bqConn.id, { kind: 'bqTable', project: 'bq-proj', dataset: 'analytics', name: 'orders' })

    // OutputPane resolves provenance connectionId for BigQueryPlanViewer too.
    const outputPaneSrc = readFileSync(join('src', 'renderer', 'src', 'results', 'OutputPane.tsx'), 'utf8')
    expect(outputPaneSrc).toContain('connectionId={bigQueryConnectionId}')
    expect(outputPaneSrc).toContain('run && tab && run.queryId === tab.queryId ? run.connectionId : undefined')
  })

  it('clears varia-safety-readonly markers and content listeners when a tab is removed from queries snapshot', () => {
    const events = new EventBus()
    const docFx = documentFixture()
    const markers: { owner: string; count: number }[] = []
    const monaco = {
      MarkerSeverity: { Error: 8 },
      editor: {
        setModelMarkers: (_model: unknown, owner: string, next: readonly unknown[]) => {
          markers.push({ owner, count: next.length })
        }
      }
    } as never
    const queryStore = new SnapshotStore<Record<string, { readOnlyBlocked?: { statements: readonly ClassifiedStatement[] } }>>({})
    const safetyPrompts = new SafetyPromptService()
    const guard = new SafetyGuardService({
      api: {},
      monaco,
      documents: docFx.documents,
      connections: { get: () => undefined },
      queries: {
        getSnapshot: () => queryStore.getSnapshot() as never,
        subscribe: listener => queryStore.subscribe(listener),
        clearReadOnlyBlocked: vi.fn()
      },
      settings: { getSnapshot: () => ({ values: defaultSettings }) },
      safetyPrompts,
      events
    })
    cleanups.push(() => { guard.dispose(); safetyPrompts.dispose(); docFx.documents.dispose() })

    const tab = docFx.documents.newQuery('DELETE FROM dbo.Orders;', 'Blocked.sql')
    ;(queryStore as unknown as { publish(next: unknown): void }).publish({
      [tab.id]: { readOnlyBlocked: { statements: [makeStatement()] } }
    })
    expect(markers.at(-1)).toEqual({ owner: safetyReadOnlyMarkerOwner, count: 1 })

    // Remove the tab from queries snapshot without firing documents.closed (e.g. forget/reset).
    ;(queryStore as unknown as { publish(next: unknown): void }).publish({})
    expect(markers.at(-1)).toEqual({ owner: safetyReadOnlyMarkerOwner, count: 0 })
    // Verify internal sets/maps have zero leaked entries.
    expect((guard as unknown as { markedTabs: Set<string> }).markedTabs.size).toBe(0)
    expect((guard as unknown as { contentSubs: Map<string, unknown> }).contentSubs.size).toBe(0)
  })
})

describe('UI-552 (#1780): EntryNoticeBars below ResultGrid (no in-flow banners above viewports)', () => {
  it('mounts EntryNoticeBars after ResultGrid in ResultsTabs and ResultsStack, with no in-flow banners in ProblemsPanel', () => {
    const tabsSrc = readFileSync(join('src', 'renderer', 'src', 'grid', 'ResultsTabs.tsx'), 'utf8')
    expect(tabsSrc.indexOf('<EntryNoticeBars')).toBeGreaterThan(tabsSrc.indexOf('<ResultGrid'))

    const stackSrc = readFileSync(join('src', 'renderer', 'src', 'grid', 'ResultsStack.tsx'), 'utf8')
    const stackItemIdx = stackSrc.indexOf('className="rs-item"')
    expect(stackSrc.indexOf('<EntryNoticeBars', stackItemIdx)).toBeGreaterThan(stackSrc.indexOf('<ResultGrid', stackItemIdx))

    const problemsSrc = readFileSync(join('src', 'renderer', 'src', 'ssis-studio', 'ProblemsPanel.tsx'), 'utf8')
    expect(problemsSrc).not.toContain('ssis-problems-banners')
  })
})

describe('UI-553 (#1781): persistent popover dismissal across tab switches and QuickInput auto-dismiss', () => {
  it('keeps dismissed ReadOnlyLockChip popover closed across QueryBar unmount/remount and prunes on tab close', async () => {
    const fx = workbenchFixture()
    cleanups.push(() => fx.dispose())
    const info = connectionInfo('srv-ro')
    fx.connect(info)
    const q1 = fx.documents.create('ro1.sql', 'DELETE FROM t', 'master', info.id)
    fx.documents.update(q1.id, { readOnlyLock: true })
    const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: () => undefined }
    const wb = { ...fx, theme } as unknown as Workbench

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(QueryBar, { tabId: q1.id }) }))
    })
    await act(async () => { fx.queries.setReadOnlyBlocked(q1.id, [makeStatement()], 'DELETE blocked', true) })
    expect(document.querySelector('.safety-readonly-popover')).not.toBeNull()

    // Dismiss the popover via trigger click, then unmount/remount QueryBar (tab switch).
    await act(async () => { host.querySelector<HTMLButtonElement>('button.query-lock-button')!.click() })
    expect(document.querySelector('.safety-readonly-popover')).toBeNull()

    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: wb, children: null })) })
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(QueryBar, { tabId: q1.id }) })) })
    expect(document.querySelector('.safety-readonly-popover')).toBeNull()

    // A newer blocked attempt opens it again.
    await act(async () => { fx.queries.setReadOnlyBlocked(q1.id, [makeStatement()], 'DELETE blocked again', true) })
    expect(document.querySelector('.safety-readonly-popover')).not.toBeNull()

    // Switching tabId in place on a mounted QueryBar to Tab B (no open popover or previously dismissed) must close lockPopoverOpen.
    const q2 = fx.documents.create('ro2.sql', 'DELETE FROM t2', 'master', info.id)
    fx.documents.update(q2.id, { readOnlyLock: true })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(QueryBar, { tabId: q2.id }) }))
    })
    expect(document.querySelector('.safety-readonly-popover')).toBeNull()

    // Block and dismiss on q2, switch in place to q1 (which reopens via a new block), then switch back in place to q2: q2 must remain closed.
    await act(async () => { fx.queries.setReadOnlyBlocked(q2.id, [makeStatement()], 'q2 blocked', true) })
    expect(document.querySelector('.safety-readonly-popover')).not.toBeNull()
    await act(async () => { host.querySelector<HTMLButtonElement>('button.query-lock-button')!.click() })
    expect(document.querySelector('.safety-readonly-popover')).toBeNull()

    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(QueryBar, { tabId: q1.id }) }))
    })
    await act(async () => { fx.queries.setReadOnlyBlocked(q1.id, [makeStatement()], 'q1 blocked third time', true) })
    expect(document.querySelector('.safety-readonly-popover')).not.toBeNull()
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(QueryBar, { tabId: q2.id }) }))
    })
    expect(document.querySelector('.safety-readonly-popover')).toBeNull()
  })

  it('keeps dismissed QuerySizeWarning popover closed across unmount/remount', async () => {
    const fx = workbenchFixture()
    cleanups.push(() => fx.dispose())
    const status = new EditorStatusService(cb => cb())
    cleanups.push(() => status.dispose())
    const bigSql = 'A'.repeat(1_000_005)
    const q1 = fx.documents.create('big.sql', bigSql, 'master')
    const wb = { ...fx, editorStatus: status } as unknown as Workbench

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(QuerySizeWarning, { tabId: q1.id, status }) }))
    })
    expect(document.querySelector('.query-size-warning')).not.toBeNull()

    // Dismiss, unmount (tab switch), and remount: must stay closed.
    await act(async () => { host.querySelector<HTMLButtonElement>('.editor-status-size-warning')!.click() })
    expect(document.querySelector('.query-size-warning')).toBeNull()

    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: wb, children: null })) })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(QuerySizeWarning, { tabId: q1.id, status }) }))
    })
    expect(document.querySelector('.query-size-warning')).toBeNull()
  })

  it('automatically closes transient StateChipPopover when QuickInput opens', async () => {
    const quickInput = new QuickInputService({ capture: () => undefined, restore: () => {} })
    cleanups.push(() => quickInput.dispose())

    function Demo() {
      const [open, setOpen] = useState(true)
      return createElement(StateChipPopover, {
        open,
        onOpenChange: setOpen,
        tone: 'info',
        dismissOnOutsideClick: true,
        triggerContent: 'Chip',
        popoverClassName: 'transient-test-popover',
        children: createElement('span', null, 'Popover body')
      })
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { quickInput } as unknown as Workbench,
        children: createElement(Demo)
      }))
    })
    expect(document.querySelector('.transient-test-popover')).not.toBeNull()

    // Opening QuickInput must close the transient StateChipPopover automatically.
    await act(async () => {
      void quickInput.pick({ title: 'Commands', ariaLabel: 'Commands', noun: 'command', placeholder: 'Type…', items: [{ id: 'a', label: 'A' }] })
    })
    expect(quickInput.visibility.getSnapshot().visible).toBe(true)
    expect(document.querySelector('.transient-test-popover')).toBeNull()
  })
})

describe('UI-554 (#1782): QueryHistoryPanel Monaco stability & BigQueryPlanDocument tab retention', () => {
  it('overlays Decrypting SQL without recreating Monaco, preserves diff sideBySide, and disables Refresh while loading', async () => {
    const createEditor = vi.fn(() => ({
      dispose: vi.fn(),
      updateOptions: vi.fn(),
      getModel: vi.fn(),
      setModel: vi.fn(),
      layout: vi.fn()
    }))
    const updateOptions = vi.fn()
    const createDiffEditor = vi.fn(() => ({
      dispose: vi.fn(),
      updateOptions,
      setModel: vi.fn(),
      createViewModel: vi.fn(() => ({ dispose: vi.fn(), waitForDiff: async () => {} })),
      onDidUpdateDiff: vi.fn(() => ({ dispose: () => {} })),
      getLineChanges: vi.fn(() => []),
      getOriginalEditor: () => ({ updateOptions: vi.fn(), getScrollHeight: () => 100, getLayoutInfo: () => ({ height: 200 }), onDidScrollChange: () => ({ dispose: () => {} }), onDidContentSizeChange: () => ({ dispose: () => {} }), onDidLayoutChange: () => ({ dispose: () => {} }) }),
      getModifiedEditor: () => ({ updateOptions: vi.fn(), getScrollHeight: () => 100, getLayoutInfo: () => ({ height: 200 }), onDidScrollChange: () => ({ dispose: () => {} }), onDidContentSizeChange: () => ({ dispose: () => {} }), onDidLayoutChange: () => ({ dispose: () => {} }) })
    }))
    const makeFakeModel = (text: string) => {
      let value = text
      return {
        getValue: () => value,
        setValue: (next: string) => { value = next },
        getLanguageId: () => 'sql',
        isDisposed: () => false,
        dispose: vi.fn()
      }
    }
    const monaco = {
      editor: {
        create: createEditor,
        createDiffEditor,
        createModel: vi.fn((text: string) => makeFakeModel(text)),
        setModelLanguage: vi.fn()
      }
    }
    const entry1 = {
      id: 'h1',
      executedAt: Date.now(),
      server: 'srv-1',
      database: 'Sales',
      dialect: 'sqlserver' as const,
      status: 'completed' as const,
      durationMs: 12,
      charCount: 8,
      pinned: false,
      preview: 'SELECT 1'
    }
    const entry2 = { ...entry1, id: 'h2', preview: 'SELECT 2' }
    const historyStore = new SnapshotStore({
      entries: [entry1, entry2],
      servers: ['srv-1'],
      databases: ['Sales'],
      environments: [],
      total: 2,
      hasMore: false,
      loading: true,
      recordingEnabled: true,
      filters: { search: '', server: '', database: '', dialect: 'all', status: 'all', pinnedOnly: false, dateRange: 'all' },
      selectedId: 'h1',
      selectedSql: 'SELECT 1',
      selectedSqlLoading: false,
      selectedSqlError: undefined,
      diffMode: true,
      lastSqlDocumentId: 'doc-1',
      status: { entryCount: 2, recordingEnabled: true, maxEntries: 5000, retentionDays: 90, totalBytes: 100 }
    })
    const queryHistory = Object.assign(historyStore, {
      setPanelVisible: vi.fn(),
      refresh: vi.fn(async () => {}),
      selectEntry: vi.fn(),
      targetSqlDocument: () => ({ id: 'doc-1', name: 'Query1.sql', text: 'SELECT 0' }),
      setDiffMode: vi.fn(),
      toggleRecording: vi.fn(async () => {}),
      togglePin: vi.fn(async () => {}),
      deleteEntry: vi.fn(async () => {}),
      clearHistory: vi.fn(async () => {}),
      loadMore: vi.fn(async () => {}),
      setFilters: vi.fn()
    })
    const documents = new SnapshotStore({ documents: [{ id: 'doc-1', name: 'Query1.sql' }], activeId: 'doc-1', busy: false })
    Object.assign(documents, { onDidChangeContent: () => ({ dispose: () => {} }), getModel: () => undefined })
    const editorOptions = new SnapshotStore({ fontSize: 13 })

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const wb = { queryHistory, documents, notifications: { notify: vi.fn() }, monaco, editorOptions } as unknown as Workbench

    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(QueryHistoryPanel, { documentId: 'qh-1' }) }))
    })
    expect(createDiffEditor).toHaveBeenCalledTimes(1)
    // Refresh button must be disabled while state.loading === true.
    const refreshBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Refresh'))!
    expect(refreshBtn.disabled).toBe(true)

    // Switch diff layout from Side by side to Inline.
    const inlineRadio = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(r => r.textContent === 'Inline')!
    await act(async () => { inlineRadio.click() })
    expect(inlineRadio.getAttribute('aria-checked')).toBe('true')

    // Simulate clicking entry2 while SQL is decrypting: Monaco diff editor must NOT unmount/recreate and Inline must persist.
    await act(async () => {
      ;(historyStore as unknown as { publish(next: unknown): void }).publish({
        ...historyStore.getSnapshot(),
        loading: false,
        selectedId: 'h2',
        selectedSqlLoading: true
      })
    })
    expect(host.querySelector('.qh-loading')?.textContent).toContain('Decrypting SQL')
    expect(createDiffEditor).toHaveBeenCalledTimes(1)
    expect([...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(r => r.textContent === 'Inline')?.getAttribute('aria-checked')).toBe('true')

    await act(async () => {
      ;(historyStore as unknown as { publish(next: unknown): void }).publish({
        ...historyStore.getSnapshot(),
        selectedSql: 'SELECT 2',
        selectedSqlLoading: false
      })
    })
    expect(host.querySelector('.qh-loading')).toBeNull()
    expect(createDiffEditor).toHaveBeenCalledTimes(1)
    expect([...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(r => r.textContent === 'Inline')?.getAttribute('aria-checked')).toBe('true')
  })

  it('retains open BigQuery statement plan tabs across LRU eviction until closed', async () => {
    const connectionId = crypto.randomUUID()
    let activeId = 'query-1'
    let nextTab = 1
    const listeners = new Set<() => void>()
    const documents = {
      openCustom: vi.fn((_kind: string, name: string) => {
        const id = `plan-${nextTab++}`
        activeId = id
        listeners.forEach(fn => fn())
        return { id, name }
      }),
      registerProvider: () => ({ dispose: () => {} }),
      activate: vi.fn((id: string) => { activeId = id; listeners.forEach(fn => fn()) }),
      subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) },
      getSnapshot: () => ({ activeId })
    }
    const bigQueryJobPlan = vi.fn(async () => ({ ok: true as const, value: samplePlan }))
    const service = new BigQueryPlanService(documents as never, { targetIdOf: () => undefined, api: { bigQueryJobPlan } })
    cleanups.push(() => service.dispose())

    const job = { connectionId, project: samplePlan.project, jobId: samplePlan.jobId, location: 'US' }
    expect(await service.openOwnPlan(job, 'SELECT', () => true)).toBe(true)
    const tabId = 'plan-1'

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryPlans: service } as unknown as Workbench,
        children: createElement(BigQueryPlanDocument, { documentId: tabId })
      }))
    })
    expect(host.textContent).toContain('S00: Input')

    // Evict from shared BigQueryPlanCache by writing 30 unrelated plans, then unmount/remount tab.
    for (let i = 0; i < 30; i++) {
      writeBigQueryPlanCache(`other-${i}`, connectionId, { ...samplePlan, jobId: `other-${i}` })
    }
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { bigQueryPlans: service } as unknown as Workbench, children: null })) })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { bigQueryPlans: service } as unknown as Workbench,
        children: createElement(BigQueryPlanDocument, { documentId: tabId })
      }))
    })
    expect(host.textContent).toContain('S00: Input')
    expect(host.textContent).not.toContain('Plan no longer cached')

    // Closing the tab releases its retained plan.
    const reveal = service.get(tabId)!.reveal!
    act(() => { service.closed(tabId) })
    expect(service.statementPlan(reveal, tabId)).toBeUndefined()
  })
})

describe('UI-555 (#1783): ConflictSheet portal, SubDialog/OptionsDialog Enter, trapFocus, RecoveryDialog & ThemeNotice focus', () => {
  it('portals ConflictSheet (Sheet) to ownerDocument.body so directRoots modal-guard inerts outer OptionsDialog', async () => {
    const app = document.createElement('div')
    app.className = 'app'
    const outerBackdrop = document.createElement('div')
    outerBackdrop.className = 'modal-backdrop'
    const outerDialog = document.createElement('div')
    outerDialog.setAttribute('role', 'dialog')
    outerDialog.setAttribute('aria-modal', 'true')
    const sheetMount = document.createElement('div')
    outerDialog.append(sheetMount)
    outerBackdrop.append(outerDialog)
    app.append(outerBackdrop)
    document.body.append(app)
    cleanups.push(() => app.remove())

    const guard = guardModals(document, { directRoots: [document.body, app], subtreeRoots: [] })
    cleanups.push(() => guard.dispose())

    const root = createRoot(sheetMount)
    cleanups.push(() => { act(() => root.unmount()) })
    await act(async () => {
      root.render(createElement(Sheet, {
        title: 'Conflict',
        onCancel: vi.fn(),
        children: createElement('button', { type: 'button', autoFocus: true }, 'Reassign')
      }))
    })

    const scrim = document.body.querySelector('.shortcuts-scrim')!
    expect(scrim).not.toBeNull()
    expect(scrim.parentElement).toBe(document.body)
    expect(outerDialog.contains(scrim)).toBe(false)
    await vi.waitFor(() => expect(outerBackdrop.hasAttribute('inert')).toBe(true))
  })

  it('does not intercept Enter on textarea or anchor links in SubDialog and exempts links in OptionsDialog', async () => {
    const onOk = vi.fn()
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    await act(async () => {
      root.render(createElement(SubDialog, {
        title: 'Edit Note',
        onOk,
        onCancel: vi.fn(),
        children: createElement('div', null,
          createElement('textarea', { id: 'sub-ta' }),
          createElement('a', { id: 'sub-link', href: '#help' }, 'Help')
        )
      }))
    })

    const ta = document.getElementById('sub-ta')!
    const link = document.getElementById('sub-link')!
    const taEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    const linkEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(async () => { ta.dispatchEvent(taEnter); link.dispatchEvent(linkEnter) })
    expect(taEnter.defaultPrevented).toBe(false)
    expect(linkEnter.defaultPrevented).toBe(false)
    expect(onOk).not.toHaveBeenCalled()

    const optionsSrc = readFileSync(join('src', 'renderer', 'src', 'settings', 'OptionsDialog.tsx'), 'utf8')
    expect(optionsSrc).toContain("target.tagName === 'A'")
  })

  it('filters disabled fieldsets, closed details, and duplicate radio-group stops in trapFocus', () => {
    const dialog = document.createElement('div')
    const first = giveRect(document.createElement('button'))
    first.textContent = 'First'

    const disabledFs = document.createElement('fieldset')
    disabledFs.disabled = true
    disabledFs.setAttribute('disabled', '')
    const legend = document.createElement('legend')
    const legendBtn = giveRect(document.createElement('button'))
    legendBtn.textContent = 'LegendBtn'
    legend.append(legendBtn)
    const disabledInput = giveRect(document.createElement('input'))
    disabledFs.append(legend, disabledInput)

    const closedDetails = document.createElement('details')
    const summary = giveRect(document.createElement('summary'))
    summary.textContent = 'More'
    const hiddenInsideDetails = giveRect(document.createElement('button'))
    hiddenInsideDetails.textContent = 'InsideClosed'
    closedDetails.append(summary, hiddenInsideDetails)

    const radio1 = giveRect(document.createElement('input')) as HTMLInputElement
    radio1.type = 'radio'
    radio1.name = 'mode'
    radio1.checked = true
    const radio2 = giveRect(document.createElement('input')) as HTMLInputElement
    radio2.type = 'radio'
    radio2.name = 'mode'

    dialog.append(first, disabledFs, closedDetails, radio1, radio2)
    document.body.append(dialog)
    cleanups.push(() => dialog.remove())

    // Tab from checked radio1 (last real tab stop, since radio2 is unchecked in the same group) must wrap to first.
    radio1.focus()
    let prevented = false
    trapFocus({
      key: 'Tab',
      shiftKey: false,
      currentTarget: dialog,
      preventDefault: () => { prevented = true }
    } as never)
    expect(prevented).toBe(true)
    expect(document.activeElement).toBe(first)

    // Shift+Tab from first must wrap to radio1 (skipping radio2, hiddenInsideDetails, and disabledInput).
    first.focus()
    prevented = false
    trapFocus({
      key: 'Tab',
      shiftKey: true,
      currentTarget: dialog,
      preventDefault: () => { prevented = true }
    } as never)
    expect(prevented).toBe(true)
    expect(document.activeElement).toBe(radio1)
  })

  it('restores opener focus in RecoveryDialog (respecting active workspace) and fires onFocusLost in ThemeNotice', async () => {
    const opener = document.createElement('button')
    opener.textContent = 'SSIS Opener'
    document.body.append(opener)
    opener.focus()
    cleanups.push(() => opener.remove())

    const workspace = new WorkspaceService({ initial: 'ssis' })
    const focusActive = vi.fn()
    const recovery = Object.assign(
      new SnapshotStore({ entries: [{ id: 'r1', name: 'Query1.sql', savedAt: new Date().toISOString() }] }),
      { closeDialog: vi.fn(), recover: vi.fn(), discard: vi.fn() }
    )
    cleanups.push(() => workspace.dispose())

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { recovery, documents: { focusActive }, workspace } as unknown as Workbench,
        children: createElement(RecoveryDialog)
      }))
    })
    const laterBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Later')!
    await act(async () => { laterBtn.click() })
    expect(recovery.closeDialog).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(opener)
    expect(focusActive).not.toHaveBeenCalled()

    // ThemeNotice forwards onFocusLost to StateChipPopover so Dismiss returns focus.
    const onFocusLost = vi.fn()
    const theme = Object.assign(
      new SnapshotStore({ fallback: true, noticeId: 1, notice: 'Theme failed', problems: [], problemsOmitted: 0 }),
      { openFolder: vi.fn(async () => {}), reload: vi.fn(async () => ({ fallback: false, noticeId: 2, problems: [], problemsOmitted: 0 })), state: { fallback: false, noticeId: 2, problems: [], problemsOmitted: 0 } }
    )
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { theme, notifications: { notify: vi.fn() } } as unknown as Workbench,
        children: createElement(ThemeNotice, { onFocusLost })
      }))
    })
    const dismissBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Dismiss')!
    dismissBtn.focus()
    await act(async () => { dismissBtn.click() })
    expect(onFocusLost).toHaveBeenCalledTimes(1)
  })
})

describe('UI-565 (#1793): FilterDialog select Enter, ExplorerFooter ResizeObserver, PeekCard Ctrl+Tab/IME, and ResultPlans subscription', () => {
  it('does not hijack Enter on <select> operator dropdowns in FilterDialog', async () => {
    const setFilter = vi.fn()
    const explorer = {
      node: () => ({ id: 1, label: 'Tables' }),
      filterProperties: () => folderSpecs.tables.filter!,
      filter: () => undefined,
      setFilter,
      closeFilter: vi.fn(),
      getSnapshot: () => ({ selected: 1 }),
      menuNode: () => ({ id: 1 }),
      select: vi.fn()
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { explorer } as unknown as Workbench,
        children: createElement(FilterDialog, { folderId: 1 })
      }))
    })
    const select = host.querySelector<HTMLSelectElement>('select')!
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(async () => { select.dispatchEvent(enter) })
    expect(enter.defaultPrevented).toBe(false)
    expect(setFilter).not.toHaveBeenCalled()
  })

  it('ignores Ctrl+Tab and IME composing Escape/Tab in PeekCard and uses ResizeObserver in ExplorerFooter', async () => {
    const paneSrc = readFileSync(join('src', 'renderer', 'src', 'explorer', 'ExplorerPane.tsx'), 'utf8')
    expect(paneSrc).toContain('observeResize(element, measure)')
    expect(paneSrc).toContain('footerWidth < 300')

    const fx = workbenchFixture()
    cleanups.push(() => fx.dispose())
    const conn = { ...connectionInfo('srv-peek'), database: 'Sales' }
    fx.connect(conn)
    const peek = new PeekService({
      api: {
        explorerPeek: vi.fn(async () => ({ ok: true as const, value: { facts: { schema: 'dbo' }, elapsedMs: 1 } })),
        explorerCancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } })),
        scriptObjects: vi.fn(() => new Promise<never>(() => {})),
        cancelScripting: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } })),
        writeClipboardText: vi.fn(async () => ({ ok: true as const, value: undefined }))
      } as never,
      connections: fx.connections,
      scriptingOptions: { getSnapshot: () => ({ options: {} as never }), subscribe: () => () => {} },
      timers: { setTimeout: () => 1, clearTimeout: () => {} },
      newId: () => 'peek-id'
    })
    cleanups.push(() => peek.dispose())
    const closeSpy = vi.spyOn(peek, 'close')
    await act(async () => {
      peek.peek({
        id: 1,
        connectionId: conn.id,
        kind: 'table',
        label: 'Orders',
        lost: false,
        ref: { type: 'object', object: { kind: 'table', database: 'Sales', schema: 'dbo', name: 'Orders' } }
      }, 'keyboard')
    })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { ...fx, peek, menus: { registerTarget: () => ({ dispose: () => {} }) } } as unknown as Workbench,
        children: createElement(PeekCard)
      }))
    })
    const card = document.querySelector<HTMLElement>('[data-peek-card]')!
    expect(card).not.toBeNull()

    // Ctrl+Tab must NOT be prevented by PeekCard.
    const ctrlTab = new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, bubbles: true, cancelable: true })
    await act(async () => { card.dispatchEvent(ctrlTab) })
    expect(ctrlTab.defaultPrevented).toBe(false)

    // IME composing Escape must NOT close PeekCard.
    const composingEsc = new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })
    await act(async () => { card.dispatchEvent(composingEsc) })
    expect(closeSpy).not.toHaveBeenCalled()

    // Plain Escape closes PeekCard.
    const plainEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => { card.dispatchEvent(plainEsc) })
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('subscribes to entry.handle.subscribe in ResultPlans so backend loss updates immediately', async () => {
    const resultPlansSrc = readFileSync(join('src', 'renderer', 'src', 'plans', 'ResultPlans.tsx'), 'utf8')
    expect(resultPlansSrc).toContain('const noopSubscribe = () => () => {}')
    expect(resultPlansSrc).toContain('entry.handle.subscribe(listener)')

    const fx = workbenchFixture()
    cleanups.push(() => fx.dispose())
    const handleStore = new SnapshotStore({ state: 'ready' as 'ready' | 'lost', rowsAvailable: 1 })
    const entry = {
      key: 'plan-entry-1',
      number: 1,
      capturedPlan: true,
      descriptor: { generation: 1, resultId: 1, batchNumber: 1, iteration: 1 },
      handle: {
        subscribe: (listener: () => void) => handleStore.subscribe(listener),
        getSnapshot: () => handleStore.getSnapshot(),
        getCell: vi.fn(async () => ({ text: '<ShowPlanXML />', isNull: false, truncated: false, error: false }))
      }
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const theme = new SnapshotStore({ active: resolveBuiltin('dark') })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { ...fx, theme } as unknown as Workbench,
        children: createElement(ResultPlans, { queryId: 'q1', tabId: 't1', plans: [entry] as never, visible: true })
      }))
    })
    // Transition handle state to 'lost' without changing parent props: ResultPlans must re-render reactively.
    await act(async () => {
      ;(handleStore as unknown as { publish(next: unknown): void }).publish({ state: 'lost', rowsAvailable: 1 })
    })
    // When all plan handles are lost, sources becomes empty and PlanViewer renders the empty state.
    expect(host.textContent).not.toContain('Plan 1')
  })
})
