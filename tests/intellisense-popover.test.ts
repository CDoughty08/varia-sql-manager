// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import EditorStatus from '../src/renderer/src/EditorStatus'
import { keepToastsClear } from '../src/renderer/src/kit/toast-clearance'
import type { MemoryUsage } from '../src/renderer/src/results/memory'
import type { IndexEntry, ObjectSearchSnapshot } from '../src/renderer/src/search/ObjectSearchService'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import type { LanguageLookupAnswer } from '../src/shared/language-lookup'
import { computed } from './fixtures/css-cascade'
import { workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const watchers: EventTarget[] = []
;(globalThis as { CloseWatcher?: unknown }).CloseWatcher = class extends EventTarget {
  constructor() { super(); watchers.push(this) }
  destroy() { const i = watchers.indexOf(this); if (i >= 0) watchers.splice(i, 1) }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(clean => clean())
  watchers.length = 0
  document.body.innerHTML = ''
})

interface PopoverHarnessOptions {
  readonly isBigQuery: boolean
  readonly entra?: boolean
  readonly disconnected?: boolean
  readonly sqlText?: string
  readonly indexEntry?: IndexEntry
  readonly starred?: readonly string[]
  readonly memory?: MemoryUsage
  readonly language?: { readonly label: string; readonly detail: string }
  readonly issues?: { readonly label: string; readonly detail: string }
  readonly lookupAnswers?: readonly LanguageLookupAnswer[]
  readonly lookupPromise?: Promise<readonly LanguageLookupAnswer[]>
  readonly setStarredResult?: { readonly ok: true } | { readonly ok: false; readonly error: string }
}

function mountEditorStatus(options: PopoverHarnessOptions) {
  const connId = options.isBigQuery ? 'bq-1' : 'sql-1'
  const connection: LiveConnection = options.isBigQuery
    ? {
        id: connId,
        providerId: 'bigquery',
        generation: 1,
        server: 'analytics-prod',
        database: 'sales',
        serverVersion: 'BigQuery',
        principalId: 'alice@example.com',
        authentication: { principal: { provider: 'bigquery', principal: 'alice@example.com' } },
        options: { provider: 'bigquery', project: 'analytics-prod', dataset: 'sales', authentication: 'gcloud' }
      } as unknown as LiveConnection
    : {
        id: connId,
        providerId: 'sqlserver',
        generation: 1,
        server: options.entra ? 'contoso.database.windows.net' : 'sql01',
        database: 'SalesDB',
        serverVersion: '16.0',
        ...options.entra ? { principalId: 'entra:00000000-0000-4000-8000-000000000001:11111111-1111-4111-8111-111111111111' } : {},
        options: { provider: 'sqlserver', server: options.entra ? 'contoso.database.windows.net' : 'sql01', database: 'SalesDB', authentication: options.entra ? 'entraInteractive' : 'windows', trustServerCertificate: false }
      } as unknown as LiveConnection

  const searchStore = new SnapshotStore<ObjectSearchSnapshot>({
    indexes: options.indexEntry ? { [connId]: options.indexEntry } : {},
    documents: {},
    paneFocus: 0
  })
  const refreshBigQuery = vi.fn()
  const build = vi.fn()
  const ensureIndex = vi.fn()
  const objectSearch = Object.assign(searchStore, { refreshBigQuery, build, ensureIndex })

  const memoryStore = new SnapshotStore<MemoryUsage>(options.memory ?? { usedBytes: 64 * 1024 * 1024, globalBytes: 512 * 1024 * 1024 })
  const starredStore = new SnapshotStore<{ readonly byPrincipal: Readonly<Record<string, readonly string[]>> }>({
    byPrincipal: { 'alice@example.com': options.starred ?? [] }
  })
  const setStarred = vi.fn(async () => options.setStarredResult ?? { ok: true as const })
  const bigQueryStarred = Object.assign(starredStore, { setStarred })
  const reportError = vi.fn()
  const lookupDocument = vi.fn(() => options.lookupPromise ?? Promise.resolve(options.lookupAnswers ?? []))

  const fixture = workbenchFixture()
  cleanups.push(fixture.dispose)
  const tab = fixture.documents.create('Query1.sql', options.sqlText ?? '', options.disconnected ? '' : (options.isBigQuery ? 'sales' : 'SalesDB'), options.disconnected ? undefined : connId)
  const reportErrorSpy = vi.spyOn(fixture.commands, 'reportError').mockImplementation(reportError)
  vi.spyOn(fixture.commands, 'execute').mockResolvedValue(true)
  const wb = {
    ...fixture,
    editorStatus: new SnapshotStore({ line: 1, column: 1, character: 1, eol: 'lf' }),
    inputMode: new SnapshotStore({ mode: 'insert', available: true }),
    connections: Object.assign(new SnapshotStore([connection]), {
      get: (id: string) => id === connId ? connection : undefined,
      liveBigQuery: () => options.isBigQuery ? [connection] : []
    }),
    sqlLanguage: Object.assign(new SnapshotStore({}), {
      availability: () => !options.isBigQuery ? (options.language ?? { label: 'IntelliSense', detail: 'Active' }) : undefined
    }),
    sqlDiagnostics: Object.assign(new SnapshotStore({}), {
      status: () => !options.isBigQuery ? options.issues : undefined
    }),
    indexCompletion: Object.assign(new SnapshotStore({}), {
      availability: () => options.isBigQuery ? (options.language ?? { label: 'IntelliSense', detail: 'Active' }) : undefined,
      lookupDocument
    }),
    bigQueryCost: Object.assign(new SnapshotStore(new Map()), {
      status: () => options.isBigQuery ? options.issues : undefined
    }),
    objectSearch,
    indexMemory: memoryStore,
    bigQueryStarred
  } as unknown as Workbench
  void reportErrorSpy
  void tab

  const host = document.createElement('div')
  const trailingButton = document.createElement('button')
  trailingButton.textContent = 'Memory'
  document.body.append(host, trailingButton)
  const root = createRoot(host)
  cleanups.push(() => { act(() => { root.unmount() }); host.remove(); trailingButton.remove() })
  act(() => { root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(EditorStatus) })) })
  const trigger = host.querySelector<HTMLButtonElement>('.editor-status-sql')!
  return { host, trigger, trailingButton, reportError, setStarred, refreshBigQuery, build, ensureIndex, lookupDocument }
}

describe('IntelliSensePopover accessibility, badges, Star action, and memory bar', () => {
  it('uses list/listitem ARIA roles, moves focus into the dialog on keyboard activation, bridges Tab stops, and restores focus on Escape', async () => {
    const h = mountEditorStatus({
      isBigQuery: true,
      sqlText: 'SELECT * FROM `other-proj.web.sessions` s',
      lookupAnswers: [{ state: 'absent', path: ['other-proj', 'web', 'sessions'], items: [], truncated: false }]
    })

    // Keyboard activation (detail === 0) opens dialog and moves focus to its first focusable control.
    await act(async () => { h.trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 })) })
    const dialog = document.body.querySelector<HTMLElement>('.intellisense-popover')!
    expect(dialog).toBeTruthy()
    expect(dialog.querySelectorAll('[role="listbox"], [role="option"]')).toHaveLength(0)
    expect(dialog.querySelectorAll('[role="list"]').length).toBeGreaterThanOrEqual(2)
    expect(dialog.querySelectorAll('[role="listitem"]').length).toBeGreaterThanOrEqual(4)
    const closeBtn = dialog.querySelector<HTMLButtonElement>('.intellisense-popover-close')!
    expect(document.activeElement).toBe(closeBtn)

    // Focus sentinel right after trigger routes Tab into dialog; leading sentinel routes Shift+Tab back to trigger.
    const enterSentinel = h.host.querySelector<HTMLElement>('[data-focus-sentinel="enter"]')!
    const startSentinel = dialog.querySelector<HTMLElement>('[data-focus-sentinel="start"]')!
    expect(enterSentinel).toBeTruthy()
    act(() => { startSentinel.focus() })
    expect(document.activeElement).toBe(h.trigger)
    act(() => { enterSentinel.focus() })
    expect(document.activeElement).toBe(closeBtn)

    // Escape via CloseWatcher closes the dialog and restores focus to the trigger.
    act(() => { watchers.at(-1)?.dispatchEvent(new Event('close')) })
    expect(document.body.querySelector('.intellisense-popover')).toBeNull()
    expect(document.activeElement).toBe(h.trigger)
  })

  it('keeps the toasts clear of the panel while it is open', async () => {
    const h = mountEditorStatus({ isBigQuery: false }), toasts = document.body.appendChild(document.createElement('section'))
    const box = (name: 'offsetLeft' | 'offsetTop' | 'offsetWidth' | 'offsetHeight', panel: number, stack: number) =>
      vi.spyOn(HTMLElement.prototype, name, 'get').mockImplementation(function (this: HTMLElement) { return this === toasts ? stack : this.classList.contains('intellisense-popover') ? panel : 0 })
    const spies = [box('offsetLeft', 958, 1048), box('offsetTop', 627, 820), box('offsetWidth', 416, 380), box('offsetHeight', 251, 44)]
    cleanups.push(() => spies.forEach(spy => spy.mockRestore()), keepToastsClear(toasts))
    const up = () => parseFloat(toasts.style.getPropertyValue('--toast-up')) || 0
    await act(async () => { h.trigger.click() })
    expect(up()).toBe(864 - 619)
    await act(async () => { h.trigger.click() })
    expect(up()).toBe(0)
  })

  it('shows accurate SQL Server status badges when index is unbuilt, building, ready, paused, or Microsoft Entra ID', async () => {
    const unbuilt = mountEditorStatus({ isBigQuery: false, indexEntry: undefined })
    await act(async () => { unbuilt.trigger.click() })
    const unbuiltBadge = document.body.querySelector('.intellisense-popover-header .intellisense-popover-pill')!
    expect(unbuiltBadge.textContent).toBe('ScriptDom · No index')
    expect(document.body.querySelectorAll('.intellisense-popover [role="listbox"], .intellisense-popover [role="option"]')).toHaveLength(0)
    expect(document.body.querySelectorAll('.intellisense-popover [role="listitem"]')).toHaveLength(3)
    const buildBtn = document.body.querySelector<HTMLButtonElement>('.intellisense-popover-inline-action')!
    expect(buildBtn.textContent).toContain('Build index')
    act(() => { buildBtn.click() })
    expect(unbuilt.build).toHaveBeenCalledWith('sql-1')
    expect(unbuilt.ensureIndex).not.toHaveBeenCalled()
    act(() => { unbuilt.trigger.click() })

    const leftOut = mountEditorStatus({
      isBigQuery: false,
      indexEntry: {
        connectionId: 'sql-1', done: 2, total: 2, objects: 120,
        status: { state: 'ready', databases: 2, indexed: 2, objects: 120, modules: 0, cut: 0, skipped: [{ database: 'BigDb', code: 'CHILDREN_LEFT_OUT', message: 'Left out' }], definitions: true }
      }
    })
    await act(async () => { leftOut.trigger.click() })
    const refreshIdxBtn = document.body.querySelector<HTMLButtonElement>('.intellisense-popover-inline-action')!
    expect(refreshIdxBtn.textContent).toContain('Refresh index')
    act(() => { refreshIdxBtn.click() })
    expect(leftOut.build).toHaveBeenCalledWith('sql-1')
    expect(leftOut.ensureIndex).not.toHaveBeenCalled()
    act(() => { leftOut.trigger.click() })

    const paused = mountEditorStatus({
      isBigQuery: false,
      issues: { label: 'SQL analysis paused', detail: 'Paused by user' },
      indexEntry: {
        connectionId: 'sql-1', done: 2, total: 2, objects: 120,
        status: { state: 'ready', databases: 2, indexed: 2, objects: 120, modules: 0, cut: 0, skipped: [], definitions: true }
      }
    })
    await act(async () => { paused.trigger.click() })
    const pausedBadge = document.body.querySelector('.intellisense-popover-header .intellisense-popover-pill')!
    expect(pausedBadge.textContent).toBe('ScriptDom + Index · Analysis paused')
    expect(pausedBadge.getAttribute('data-tone')).toBe('neutral')
    act(() => { paused.trigger.click() })

    const entra = mountEditorStatus({
      isBigQuery: false,
      entra: true,
      issues: { label: 'SQL: no issues', detail: 'Analysis does not execute the query.' },
      indexEntry: {
        connectionId: 'sql-1', done: 2, total: 2, objects: 180,
        status: { state: 'ready', databases: 2, indexed: 2, objects: 180, modules: 0, cut: 0, skipped: [], definitions: true }
      }
    })
    expect(entra.trigger.textContent).toContain('SQL: no issues')
    await act(async () => { entra.trigger.click() })
    const entraBadge = document.body.querySelector('.intellisense-popover-header .intellisense-popover-pill')!
    expect(entraBadge.textContent).toBe('ScriptDom + Index')
    expect(entraBadge.getAttribute('data-tone')).toBe('success')
    const entraPills = [...document.body.querySelectorAll('.intellisense-popover-rows .intellisense-popover-pill')].map(el => el.textContent)
    expect(entraPills).toEqual(['ScriptDom + Index', 'ScriptDom + Index'])
    expect(document.body.querySelector('.intellisense-popover')?.textContent).not.toContain('SQL Tools Service')
    expect(document.body.querySelector('.intellisense-popover')?.textContent).not.toContain('Unavailable on Entra ID')
    act(() => { entra.trigger.click() })

    // The script's own problems color their line, never the badge: IntelliSense itself works.
    const line = () => { const issue = document.body.querySelector('.intellisense-popover-issue')!; return [issue.textContent, issue.getAttribute('data-tone')] }
    for (const [label, tone] of [['SQL: 1 error, 2 warnings', 'error'], ['SQL: 2 warnings', 'warning'], ['SQL analysis incomplete', 'warning']] as const) {
      const found = mountEditorStatus({
        isBigQuery: false,
        issues: { label, detail: 'Alt+F8 goes to the next issue.' },
        indexEntry: {
          connectionId: 'sql-1', done: 2, total: 2, objects: 180,
          status: { state: 'ready', databases: 2, indexed: 2, objects: 180, modules: 0, cut: 0, skipped: [], definitions: true }
        }
      })
      await act(async () => { found.trigger.click() })
      expect([...document.body.querySelectorAll('.intellisense-popover-pill')].map(pill => [pill.textContent, pill.getAttribute('data-tone')])).toEqual(['success', 'success', label === 'SQL analysis incomplete' ? 'warning' : 'success'].map(pill => ['ScriptDom + Index', pill]))
      expect(line()).toEqual([label, tone])
      act(() => { found.trigger.click() })
    }
    for (const tone of ['error', 'warning']) expect(computed(['.intellisense-popover-issue', `[data-tone="${tone}"]`]).get('color')).toBe(`var(--varia-${tone}Foreground)`)
    const bigQuery = mountEditorStatus({
      isBigQuery: true,
      issues: { label: 'SQL: 1 error', detail: 'Unrecognized name.' },
      indexEntry: { connectionId: 'bq-1', done: 1, total: 1, objects: 12, status: { state: 'ready', databases: 1, indexed: 1, objects: 12, modules: 0, cut: 0, skipped: [], definitions: true } }
    })
    await act(async () => { bigQuery.trigger.click() })
    expect(document.body.querySelector('.intellisense-popover-header .intellisense-popover-pill')!.getAttribute('data-tone')).toBe('success')
    expect(line()).toEqual(['SQL: 1 error', 'error'])
    act(() => { bigQuery.trigger.click() })

    const disconnectedErrors = mountEditorStatus({
      isBigQuery: false,
      disconnected: true,
      issues: { label: 'SQL: 1 error', detail: 'Syntax error.' }
    })
    await act(async () => { disconnectedErrors.trigger.click() })
    const disconnectedBadge = document.body.querySelector('.intellisense-popover-header .intellisense-popover-pill')!
    expect(disconnectedBadge.textContent).toBe('Disconnected')
    expect(disconnectedBadge.getAttribute('data-tone')).toBe('neutral')
  })

  it('shows Not built / Pending / Indexing for BigQuery Wave 3a/3b before the index is ready and guards NaN memory usage', async () => {
    const unbuilt = mountEditorStatus({
      isBigQuery: true,
      starred: ['dw-shared'],
      indexEntry: undefined,
      memory: { usedBytes: Number.NaN, globalBytes: 512 * 1024 * 1024 }
    })
    await act(async () => { unbuilt.trigger.click() })
    const pills = [...document.body.querySelectorAll('.intellisense-popover-rows .intellisense-popover-pill')].map(el => el.textContent)
    expect(pills).toEqual(['Not built', 'Not built', 'Not built'])
    expect(document.body.querySelector('.intellisense-popover-memory-value')?.textContent).toBe('Unavailable')
    expect(document.body.querySelector('.intellisense-popover-bar')?.getAttribute('aria-valuenow')).toBe('0')
    act(() => { unbuilt.trigger.click() })

    const building = mountEditorStatus({
      isBigQuery: true,
      starred: ['dw-shared'],
      indexEntry: { connectionId: 'bq-1', requestId: 'r1', phase: 'names', done: 1, total: 5, objects: 0 },
      memory: { usedBytes: 100, globalBytes: Number.POSITIVE_INFINITY }
    })
    await act(async () => { building.trigger.click() })
    const buildingPills = [...document.body.querySelectorAll('.intellisense-popover-rows .intellisense-popover-pill')].map(el => el.textContent)
    expect(buildingPills).toEqual(['Indexing', 'Pending', 'Pending'])
    expect(document.body.querySelector('.intellisense-popover-bar')?.getAttribute('aria-valuenow')).toBe('0')
  })

  it('reports Star errors via commands.reportError and triggers objectSearch.refreshBigQuery on success', async () => {
    const failing = mountEditorStatus({
      isBigQuery: true,
      sqlText: 'SELECT * FROM `other-proj.web.sessions` s',
      lookupAnswers: [{ state: 'absent', path: ['other-proj', 'web', 'sessions'], items: [], truncated: false }],
      setStarredResult: { ok: false, error: 'Could not save starred project.' }
    })
    await act(async () => { failing.trigger.click() })
    const starBtnFail = document.body.querySelector<HTMLButtonElement>('.intellisense-popover-inline-action')!
    await act(async () => { starBtnFail.click() })
    expect(failing.reportError).toHaveBeenCalledWith('Could not save starred project.')
    expect(failing.refreshBigQuery).not.toHaveBeenCalled()
    act(() => { failing.trigger.click() })

    const ok = mountEditorStatus({
      isBigQuery: true,
      sqlText: 'SELECT * FROM `other-proj.web.sessions` s',
      lookupAnswers: [{ state: 'absent', path: ['other-proj', 'web', 'sessions'], items: [], truncated: false }],
      setStarredResult: { ok: true }
    })
    await act(async () => { ok.trigger.click() })
    const starBtnOk = document.body.querySelector<HTMLButtonElement>('.intellisense-popover-inline-action')!
    await act(async () => { starBtnOk.click() })
    expect(ok.reportError).not.toHaveBeenCalled()
    expect(ok.refreshBigQuery).toHaveBeenCalledWith('bq-1', { scope: { project: 'other-proj' } })
  })

  it('M22: shows Loading and suppresses the Star action while BigQuery lookupDocument is in flight, then updates on resolve', async () => {
    let resolveLookup!: (answers: readonly LanguageLookupAnswer[]) => void
    const lookupPromise = new Promise<readonly LanguageLookupAnswer[]>(resolve => { resolveLookup = resolve })
    const mounted = mountEditorStatus({
      isBigQuery: true,
      sqlText: 'SELECT * FROM `other-proj.web.sessions` s',
      lookupPromise
    })
    await act(async () => { mounted.trigger.click() })
    const pills = () => [...document.body.querySelectorAll('.intellisense-popover-sources .intellisense-popover-pill')].map(el => ({ text: el.textContent, tone: el.getAttribute('data-tone') }))
    expect(pills()).toEqual([{ text: 'Loading', tone: 'running' }])
    expect(document.body.querySelector('.intellisense-popover-sources .intellisense-popover-inline-action')).toBeNull()

    await act(async () => {
      resolveLookup([{ state: 'ready', path: ['other-proj', 'web', 'sessions'], object: { name: 'sessions', kind: 'bqTable', detailed: true }, items: [{ name: 'id', kind: 'bqColumn' }], truncated: false }])
      await Promise.resolve()
    })
    expect(pills()).toEqual([{ text: 'Indexed', tone: 'success' }])
    expect(document.body.querySelector('.intellisense-popover-sources .intellisense-popover-inline-action')).toBeNull()
  })
})
