// @vitest-environment happy-dom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import {
  canCompareObject,
  diffTargetFromNode,
  isBigQueryBilledDdlKind,
  isBigQueryFreeMetadataKind,
  ObjectDiffService,
  type DiffObjectTarget
} from '../src/renderer/src/diff/ObjectDiffService'
import { buildUnifiedDiff } from '../src/renderer/src/diff/unified-diff'
import ObjectDiffDocument from '../src/renderer/src/diff/ObjectDiffDocument'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import type { ObjectMenuNode } from '../src/renderer/src/menus/targets'
import { QuickInputService } from '../src/renderer/src/quickinput/QuickInputService'
import { NotificationService } from '../src/renderer/src/core/notifications'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
afterEach(() => { cleanups.splice(0).forEach(fn => fn()) })

function sqlConnection(id: string, server: string, database = 'AppData', environment?: string): LiveConnection {
  return {
    id,
    generation: 1,
    server,
    database,
    serverVersion: '16.0',
    displayName: server,
    ...(environment ? { environment } : {}),
    options: { server, database, authentication: 'sql', username: 'sa', trustServerCertificate: true }
  }
}

function bqConnection(id: string, project: string, dataset = 'analytics', environment?: string): LiveConnection {
  return {
    id,
    generation: 1,
    server: project,
    database: dataset,
    serverVersion: 'BigQuery',
    providerId: 'bigquery',
    displayName: project,
    ...(environment ? { environment } : {}),
    options: { provider: 'bigquery', project, dataset, authentication: 'gcloud' }
  }
}

function createHarness(initialConnections: readonly LiveConnection[], apiOverrides: Record<string, unknown> = {}) {
  const conns = [...initialConnections]
  const liveIds = new Set(conns.map(c => c.id))
  const listeners = new Set<() => void>()
  const connections = {
    getSnapshot: () => conns,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    get: (id: string) => conns.find(c => c.id === id),
    isLive: (id: string) => liveIds.has(id),
    live: () => conns.filter(c => liveIds.has(c.id)),
    disconnect: (id: string) => { liveIds.delete(id); listeners.forEach(fn => fn()) }
  }

  const docs = new Map<string, { id: string; kind: string; name: string; connectionId?: string; database: string }>()
  let docSeq = 0
  const openedQueries: Array<{ sql: string; name?: string; connectionId: string | null; database?: string; unsaved: boolean; provider?: string }> = []
  const providerHolder: { provider?: { closed(id: string): void } } = {}
  const documents = {
    openCustom: vi.fn((kind: string, name: string, connectionId: string | undefined, database: string) => {
      const id = `diff-doc-${++docSeq}`
      const doc = { id, kind, name, connectionId, database }
      docs.set(id, doc)
      return doc as never
    }),
    registerProvider: vi.fn((provider: { closed(id: string): void }) => {
      providerHolder.provider = provider
      return { dispose: () => { providerHolder.provider = undefined } }
    }),
    update: vi.fn((id: string, patch: { name?: string }) => {
      const existing = docs.get(id)
      if (existing && patch.name !== undefined) existing.name = patch.name
    }),
    get: vi.fn((id: string) => docs.get(id) as never),
    newQuery: vi.fn((sql: string, name: string | undefined, connectionId: string | null, database: string | undefined, unsaved: boolean, provider?: string) => {
      openedQueries.push({ sql, name, connectionId, database, unsaved, provider })
      return { id: `q-${openedQueries.length}` } as never
    }),
    focusActive: vi.fn()
  }

  const notifications = new NotificationService()
  const quickInput = new QuickInputService({ capture: () => undefined, restore: () => {} })
  const focusQueryEditor = vi.fn()

  const api = {
    scriptObjects: vi.fn(async () => ({ ok: true as const, value: { text: 'CREATE TABLE dbo.Orders (Id INT);\n', database: 'AppData', warnings: [] } })),
    cancelScripting: vi.fn(async () => ({ ok: true as const, value: undefined })),
    bigQueryProperties: vi.fn(async () => ({
      ok: true as const,
      value: { name: 'v_orders', type: 'VIEW', groups: [], elapsedMs: 12, definition: 'SELECT * FROM `p.analytics.orders`' }
    })),
    languageLookup: vi.fn(async () => ({ ok: true as const, value: { index: 'ready' as const, answers: [] } })),
    explorerSearch: vi.fn(async () => ({ ok: true as const, value: { hits: [], total: 0, partial: false, elapsedMs: 1, index: { state: 'ready' as const, databases: 1, indexed: 1, objects: 0, modules: 0, cut: 0, skipped: [], definitions: false } } })),
    explorerCancel: vi.fn(async () => ({ ok: true as const, value: undefined })),
    writeClipboardText: vi.fn(async () => ({ ok: true as const, value: undefined })),
    ...apiOverrides
  }

  const service = new ObjectDiffService({
    api: api as never,
    documents: documents as never,
    connections,
    quickInput,
    notifications,
    focusQueryEditor,
    ...(typeof apiOverrides.maximumBytesBilledFor === 'function' ? { maximumBytesBilledFor: apiOverrides.maximumBytesBilledFor as (id: string) => number | undefined } : {})
  })
  cleanups.push(() => { service.dispose(); quickInput.dispose(); notifications.dispose() })

  return { service, api, connections, documents, docs, openedQueries, notifications, quickInput, focusQueryEditor, closeDoc: (id: string) => providerHolder.provider?.closed(id) }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

describe('unified diff generator', () => {
  it('treats identical text (including CRLF vs LF) as identical with empty unified diff', () => {
    const result = buildUnifiedDiff('CREATE VIEW dbo.V AS\r\nSELECT 1;\r\n', 'CREATE VIEW dbo.V AS\nSELECT 1;\n', {
      leftLabel: 'prod / dbo.V',
      rightLabel: 'staging / dbo.V'
    })
    expect(result).toEqual({ unified: '', added: 0, removed: 0, identical: true })
  })

  it('produces standard unified diff headers, hunks, and accurate line counts', () => {
    const left = 'CREATE TABLE dbo.Orders (\n  Id INT NOT NULL,\n  Total DECIMAL(10, 2)\n);\n'
    const right = 'CREATE TABLE dbo.Orders (\n  Id INT NOT NULL,\n  Total DECIMAL(18, 2),\n  Currency CHAR(3)\n);\n'
    const result = buildUnifiedDiff(left, right, {
      leftLabel: 'prod / AppData / dbo.Orders',
      rightLabel: 'staging / AppData / dbo.Orders'
    })
    expect(result.identical).toBe(false)
    expect(result.removed).toBe(1)
    expect(result.added).toBe(2)
    expect(result.unified).toContain('--- prod / AppData / dbo.Orders\n+++ staging / AppData / dbo.Orders\n')
    expect(result.unified).toContain('@@ -1,4 +1,5 @@')
    expect(result.unified).toContain('-  Total DECIMAL(10, 2)')
    expect(result.unified).toContain('+  Total DECIMAL(18, 2),')
    expect(result.unified).toContain('+  Currency CHAR(3)')
  })

  it('respects ignoreWhitespace when comparing trimmed lines', () => {
    const left = 'SELECT\n  Id,\n  Name\nFROM dbo.Orders;\n'
    const right = 'SELECT\n    Id,  \n\tName\nFROM dbo.Orders;\n'
    expect(buildUnifiedDiff(left, right, { leftLabel: 'L', rightLabel: 'R', ignoreWhitespace: false }).identical).toBe(false)
    expect(buildUnifiedDiff(left, right, { leftLabel: 'L', rightLabel: 'R', ignoreWhitespace: true })).toEqual({
      unified: '',
      added: 0,
      removed: 0,
      identical: true
    })
  })

  it('computes exact multi-hunk diffs in linear space and falls back cleanly on huge divergent inputs (H1)', () => {
    // 1,500 lines with scattered inserts, deletes, and replacements.
    const leftLines = Array.from({ length: 1500 }, (_, i) => `  col_${i} INT NOT NULL,`)
    const rightLines = [...leftLines]
    rightLines[10] = '  col_10 BIGINT NOT NULL,'
    rightLines.splice(500, 3)
    rightLines.splice(1000, 0, '  extra_a NVARCHAR(50),', '  extra_b DATETIME2,')
    const result = buildUnifiedDiff(leftLines.join('\n') + '\n', rightLines.join('\n') + '\n', { leftLabel: 'L', rightLabel: 'R' })
    expect(result.identical).toBe(false)
    expect(result.removed).toBe(4)
    expect(result.added).toBe(3)
    expect(result.unified).toContain('-  col_10 INT NOT NULL,')
    expect(result.unified).toContain('+  col_10 BIGINT NOT NULL,')
    expect(result.unified).toContain('+  extra_a NVARCHAR(50),')

    // Completely divergent >maxMyersD input falls back cleanly without throwing or excessive memory.
    const hugeLeft = Array.from({ length: 2200 }, (_, i) => `LEFT_${i}`).join('\n') + '\n'
    const hugeRight = Array.from({ length: 2200 }, (_, i) => `RIGHT_${i}`).join('\n') + '\n'
    const fallback = buildUnifiedDiff(hugeLeft, hugeRight, { leftLabel: 'L', rightLabel: 'R' })
    expect(fallback.identical).toBe(false)
    expect(fallback.removed).toBe(2200)
    expect(fallback.added).toBe(2200)
    expect(fallback.unified).toContain('@@ -1,2200 +1,2200 @@')
  })
})

describe('ObjectDiffService classification helpers', () => {
  it('classifies scriptable vs non-scriptable kinds and BigQuery free vs billed kinds', () => {
    expect(canCompareObject({ kind: 'table', ref: { type: 'object', object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' } } })).toBe(true)
    expect(canCompareObject({ kind: 'bqTable', ref: { type: 'object', object: { kind: 'bqTable', project: 'p', dataset: 'd', name: 't' } } })).toBe(true)
    expect(canCompareObject({ kind: 'bqView', ref: { type: 'object', object: { kind: 'bqView', project: 'p', dataset: 'd', name: 'v' } } })).toBe(true)
    expect(canCompareObject({ kind: 'bqRoutine', subtype: 'procedure', ref: { type: 'object', object: { kind: 'bqRoutine', project: 'p', dataset: 'd', name: 'sp' } } })).toBe(true)
    expect(canCompareObject({ kind: 'folder', ref: { type: 'folder', owner: { kind: 'database', name: 'AppData' }, folder: 'tables' } })).toBe(false)
    expect(canCompareObject({ kind: 'server', ref: { type: 'object', object: { kind: 'server' } } })).toBe(false)
    expect(canCompareObject({ kind: 'column', ref: { type: 'object', object: { kind: 'column', database: 'AppData', parent: { kind: 'table', schema: 'dbo', name: 'Orders' }, name: 'Id' } } })).toBe(false)
    expect(canCompareObject({ kind: 'table', subtype: 'ledgerHistory', ref: { type: 'object', object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'H' } } })).toBe(false)
    expect(canCompareObject({ kind: 'bqDataset', ref: { type: 'object', object: { kind: 'bqDataset', project: 'p', name: 'd' } } })).toBe(false)
    expect(canCompareObject({ kind: 'bqModel', ref: { type: 'object', object: { kind: 'bqModel', project: 'p', dataset: 'd', name: 'm' } } })).toBe(false)

    expect(isBigQueryFreeMetadataKind('bqView')).toBe(true)
    expect(isBigQueryFreeMetadataKind('bqMaterializedView')).toBe(true)
    expect(isBigQueryFreeMetadataKind('bqRoutine')).toBe(true)
    expect(isBigQueryFreeMetadataKind('bqTable')).toBe(false)
    expect(isBigQueryBilledDdlKind('bqTable')).toBe(true)
    expect(isBigQueryBilledDdlKind('bqExternalTable')).toBe(true)
    expect(isBigQueryBilledDdlKind('bqView')).toBe(false)
  })
})

describe('ObjectDiffService IndexLookup matching & Quick-Picker', () => {
  it('defaults to same-name objects across connected SQL Servers and databases via language.lookup, prioritizing other servers', async () => {
    const prod = sqlConnection('11111111-1111-4111-8111-111111111111', 'sql-prod', 'Sales', 'Production')
    const stage = sqlConnection('22222222-2222-4222-8222-222222222222', 'sql-stage', 'Sales', 'Staging')
    const languageLookup = vi.fn(async (req: { connectionId: string; requests: readonly { path: readonly string[]; prefix?: string }[] }) => {
      if (req.requests[0]?.path.length === 0) {
        return {
          ok: true as const,
          value: {
            index: 'ready' as const,
            answers: [{
              state: 'ready' as const,
              path: [],
              truncated: false,
              items: req.connectionId === prod.id
                ? [{ name: 'Sales', kind: 'database' }, { name: 'SalesArchive', kind: 'database' }]
                : [{ name: 'Sales', kind: 'database' }]
            }]
          }
        }
      }
      return {
        ok: true as const,
        value: {
          index: 'ready' as const,
          answers: req.requests.map(r => ({
            state: 'ready' as const,
            path: [...r.path],
            truncated: false,
            items: [{ name: 'Orders', kind: 'table' }]
          }))
        }
      }
    })
    const { service } = createHarness([prod, stage], { languageLookup, explorerSearch: undefined })
    const left = diffTargetFromNode({
      connectionId: prod.id,
      kind: 'table',
      ref: { type: 'object', object: { kind: 'table', database: 'Sales', schema: 'dbo', name: 'Orders' } }
    }, prod)!

    const { items } = await service.findSameObjectMatches(left)
    expect(items).toHaveLength(2)
    // Other connected server (sql-stage) ranks first; same-server different DB (SalesArchive) ranks second; source (prod/Sales) is excluded.
    expect(items[0]).toMatchObject({ connectionId: stage.id, serverLabel: 'sql-stage', environment: 'Staging', database: 'Sales', displayName: 'dbo.Orders' })
    expect(items[1]).toMatchObject({ connectionId: prod.id, serverLabel: 'sql-prod', database: 'SalesArchive', displayName: 'dbo.Orders' })
  })

  it('finds same-name BigQuery objects across projects via language.lookup jump mode and allows searching arbitrary objects', async () => {
    const bqProd = bqConnection('33333333-3333-4333-8333-333333333333', 'proj-prod', 'analytics', 'Production')
    const bqDev = bqConnection('44444444-4444-4444-8444-444444444444', 'proj-dev', 'analytics', 'Development')
    const languageLookup = vi.fn(async (req: { connectionId: string }) => ({
      ok: true as const,
      value: {
        index: 'ready' as const,
        answers: [{
          state: 'ready' as const,
          path: [],
          truncated: false,
          items: req.connectionId === bqDev.id
            ? [{ name: 'v_revenue', kind: 'bqView', project: 'proj-dev', dataset: 'analytics' }]
            : [{ name: 'v_revenue', kind: 'bqView', project: 'proj-prod', dataset: 'analytics' }]
        }]
      }
    }))
    const explorerSearch = vi.fn(async (req: { connectionId: string; text: string }) => ({
      ok: true as const,
      value: {
        hits: req.connectionId === bqDev.id && req.text.includes('legacy')
          ? [{ object: { kind: 'bqView' as const, project: 'proj-dev', dataset: 'legacy', name: 'v_revenue_legacy' }, folder: 'bqViews' as const, label: 'legacy.v_revenue_legacy' }]
          : [],
        total: 1,
        partial: false,
        elapsedMs: 2,
        index: { state: 'ready' as const, databases: 1, indexed: 1, objects: 1, modules: 0, cut: 0, skipped: [], definitions: false }
      }
    }))
    const { service, quickInput } = createHarness([bqProd, bqDev], { languageLookup, explorerSearch })
    const sourceNode: ObjectMenuNode = {
      connectionId: bqProd.id,
      kind: 'bqView',
      label: 'v_revenue',
      lost: false,
      ref: { type: 'object', object: { kind: 'bqView', project: 'proj-prod', dataset: 'analytics', name: 'v_revenue' } }
    }

    service.pickAndCompare(sourceNode)
    await flush()
    const view = quickInput.getSnapshot()
    expect(view.visible).toBe(true)
    expect(view.rows.map(r => r.item.label)).toEqual(['proj-dev.analytics.v_revenue'])

    // Typing a query searches other scriptable objects across connected servers.
    const candidates = await service.searchCandidates(diffTargetFromNode(sourceNode, bqProd)!, 'legacy')
    expect(candidates).toHaveLength(1)
    expect(candidates[0]!.displayName).toBe('proj-dev.legacy.v_revenue_legacy')
  })

  it('expands BigQuery subtype variant kinds in explorerSearch and caps text at objectSearchLimits.text (H3)', async () => {
    const bqProd = bqConnection('33333333-3333-4333-8333-333333333334', 'proj-prod', 'analytics')
    const bqDev = bqConnection('44444444-4444-4444-8444-444444444445', 'proj-dev', 'analytics')
    const explorerSearch = vi.fn(async (req: { connectionId: string; kinds?: readonly string[] }) => ({
      ok: true as const,
      value: {
        hits: req.connectionId === bqDev.id
          ? [{
              object: req.kinds?.includes('bqRoutine:procedure')
                ? { kind: 'bqRoutine' as const, project: 'proj-dev', dataset: 'analytics', name: 'sp_refresh' }
                : { kind: 'bqTable' as const, project: 'proj-dev', dataset: 'analytics', name: 'orders_snap' },
              subtype: req.kinds?.includes('bqRoutine:procedure') ? 'procedure' : 'snapshot',
              folder: req.kinds?.includes('bqRoutine:procedure') ? 'bqRoutines' as const : 'bqTables' as const,
              label: 'match'
            }]
          : [],
        total: 1,
        partial: false,
        elapsedMs: 1,
        index: { state: 'ready' as const, databases: 1, indexed: 1, objects: 1, modules: 0, cut: 0, skipped: [], definitions: false }
      }
    }))
    const { service } = createHarness([bqProd, bqDev], { languageLookup: undefined, explorerSearch })

    const procTarget = diffTargetFromNode({
      connectionId: bqProd.id,
      kind: 'bqRoutine',
      subtype: 'procedure',
      ref: { type: 'object', object: { kind: 'bqRoutine', project: 'proj-prod', dataset: 'analytics', name: 'sp_refresh' } }
    }, bqProd)!
    const procMatches = await service.findSameObjectMatches(procTarget)
    expect(procMatches.items).toHaveLength(1)
    expect(explorerSearch).toHaveBeenCalledWith(expect.objectContaining({
      kinds: ['bqRoutine', 'bqRoutine:procedure', 'bqRoutine:tableValued']
    }))

    const snapTarget = diffTargetFromNode({
      connectionId: bqProd.id,
      kind: 'bqTable',
      subtype: 'snapshot',
      ref: { type: 'object', object: { kind: 'bqTable', project: 'proj-prod', dataset: 'analytics', name: 'orders_snap' } }
    }, bqProd)!
    const snapMatches = await service.findSameObjectMatches(snapTarget)
    expect(snapMatches.items).toHaveLength(1)
    expect(explorerSearch).toHaveBeenCalledWith(expect.objectContaining({
      kinds: ['bqTable', 'bqTable:snapshot', 'bqTable:clone']
    }))

    // >1,000 char search text does not call explorerSearch (respects objectSearchLimits.text).
    explorerSearch.mockClear()
    const oversized = 'a'.repeat(1001)
    expect(await service.searchCandidates(procTarget, oversized)).toEqual([])
    expect(explorerSearch).not.toHaveBeenCalled()
  })

  it('reports unindexedServers for schema-less SQL Server objects when languageLookup does not run (M4)', async () => {
    const prod = sqlConnection('11111111-1111-4111-8111-111111111119', 'sql-prod', 'master')
    const stage = sqlConnection('22222222-2222-4222-8222-222222222229', 'sql-stage', 'master')
    const explorerSearch = vi.fn(async (req: { connectionId: string }) => ({
      ok: true as const,
      value: {
        hits: [],
        total: 0,
        partial: false,
        elapsedMs: 1,
        index: { state: req.connectionId === stage.id ? 'none' as const : 'ready' as const, databases: 1, indexed: 0, objects: 0, modules: 0, cut: 0, skipped: [], definitions: false }
      }
    }))
    const { service } = createHarness([prod, stage], { explorerSearch })
    const loginTarget: DiffObjectTarget = {
      connectionId: prod.id, provider: 'sqlserver', serverLabel: 'sql-prod', database: 'master',
      ref: { kind: 'login', name: 'app_user' }, displayName: 'app_user'
    }
    const result = await service.findSameObjectMatches(loginTarget)
    expect(result.unindexedServers).toBe(1)
  })

  it('clears Quick-Picker busy state on search rejection and restores empty-matches hint on clear (L1)', async () => {
    const prod = sqlConnection('11111111-1111-4111-8111-111111111120', 'sql-prod', 'AppData')
    const { service, quickInput } = createHarness([prod], {
      languageLookup: vi.fn(async () => ({ ok: true as const, value: { index: 'ready' as const, answers: [] } })),
      explorerSearch: vi.fn(async () => ({ ok: true as const, value: { hits: [], total: 0, partial: false, elapsedMs: 1, index: { state: 'ready' as const, databases: 1, indexed: 1, objects: 0, modules: 0, cut: 0, skipped: [], definitions: false } } }))
    })
    const sourceNode: ObjectMenuNode = {
      connectionId: prod.id,
      kind: 'table',
      label: 'Orders',
      lost: false,
      ref: { type: 'object', object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' } }
    }
    service.pickAndCompare(sourceNode)
    await flush()
    expect(quickInput.getSnapshot().message?.text).toContain('No other connected server or database')

    // Rejecting searchCandidates clears busy and shows an error message.
    const spy = vi.spyOn(service, 'searchCandidates').mockRejectedValueOnce(new Error('network blip'))
    quickInput.filter('foo')
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(spy).toHaveBeenCalled()
    expect(quickInput.getSnapshot().busy).toBe(false)
    expect(quickInput.getSnapshot().message?.severity).toBe('error')

    // Clearing the input restores the cached empty-matches hint.
    quickInput.filter('')
    expect(quickInput.getSnapshot().message?.text).toContain('No other connected server or database')
  })
})

describe('ObjectDiffService BigQuery zero-surprise-billing guard', () => {
  it('uses free bigquery.properties for BigQuery views, materialized views, and routines with zero scripting.script calls', async () => {
    const bqProd = bqConnection('55555555-5555-4555-8555-555555555555', 'proj-prod', 'analytics', 'Production')
    const bqStage = bqConnection('66666666-6666-4666-8666-666666666666', 'proj-stage', 'analytics', 'Staging')
    const bigQueryProperties = vi.fn(async (req: { connectionId: string; kind: string }) => ({
      ok: true as const,
      value: {
        name: 'obj',
        type: req.kind,
        groups: [],
        elapsedMs: 5,
        definition: req.connectionId === bqProd.id ? 'SELECT 1 AS a' : 'SELECT 1 AS a, 2 AS b',
        definitionCut: req.connectionId === bqStage.id
      }
    }))
    const { service, api } = createHarness([bqProd, bqStage], { bigQueryProperties })

    for (const kind of ['bqView', 'bqMaterializedView', 'bqRoutine'] as const) {
      const left: DiffObjectTarget = {
        connectionId: bqProd.id, provider: 'bigquery', serverLabel: 'proj-prod', environment: 'Production', database: 'proj-prod.analytics',
        ref: { kind, project: 'proj-prod', dataset: 'analytics', name: 'my_obj' }, displayName: 'proj-prod.analytics.my_obj'
      }
      const right: DiffObjectTarget = {
        connectionId: bqStage.id, provider: 'bigquery', serverLabel: 'proj-stage', environment: 'Staging', database: 'proj-stage.analytics',
        ref: { kind, project: 'proj-stage', dataset: 'analytics', name: 'my_obj' }, displayName: 'proj-stage.analytics.my_obj'
      }
      const docId = service.openDiff(left, right)
      await flush()
      const view = service.view(docId)!
      expect(view.status).toBe('ready')
      expect(view.costConfirmation).toBeUndefined()
      expect(view.left.source).toBe('bigQueryProperties')
      expect(view.right.source).toBe('bigQueryProperties')
      expect(view.right.truncated).toBe(true)
      expect(view.left.text).toBe('SELECT 1 AS a')
      expect(view.right.text).toBe('SELECT 1 AS a, 2 AS b')
    }
    expect(api.scriptObjects).not.toHaveBeenCalled()
    expect(bigQueryProperties).toHaveBeenCalledTimes(6)
  })

  it('guards BigQuery table billed DDL with dry-run estimate + explicit confirmation (cancel and confirm paths, including refresh)', async () => {
    const bqProd = bqConnection('77777777-7777-4777-8777-777777777777', 'proj-prod', 'sales', 'Production')
    const bqStage = bqConnection('88888888-8888-4888-8888-888888888888', 'proj-stage', 'sales', 'Staging')
    let billedCalls = 0
    const scriptObjects = vi.fn(async (req: { connectionId: string; estimateOnly?: boolean; maximumBytesBilled?: number }) => {
      if (req.estimateOnly) {
        return {
          ok: true as const,
          value: { warnings: [], estimate: { bytesProcessed: 10 * 1024 * 1024 } }
        }
      }
      billedCalls++
      return {
        ok: true as const,
        value: {
          text: req.connectionId === bqProd.id
            ? 'CREATE TABLE `proj-prod.sales.orders` (id INT64);\n'
            : 'CREATE TABLE `proj-stage.sales.orders` (id INT64, note STRING);\n',
          database: 'sales',
          warnings: []
        }
      }
    })
    const maximumBytesBilledFor = vi.fn(() => 50 * 1024 * 1024)
    const { service, notifications } = createHarness([bqProd, bqStage], { scriptObjects, maximumBytesBilledFor })

    const left: DiffObjectTarget = {
      connectionId: bqProd.id, provider: 'bigquery', serverLabel: 'proj-prod', environment: 'Production', database: 'proj-prod.sales',
      ref: { kind: 'bqTable', project: 'proj-prod', dataset: 'sales', name: 'orders' }, displayName: 'proj-prod.sales.orders'
    }
    const right: DiffObjectTarget = {
      connectionId: bqStage.id, provider: 'bigquery', serverLabel: 'proj-stage', environment: 'Staging', database: 'proj-stage.sales',
      ref: { kind: 'bqTable', project: 'proj-stage', dataset: 'sales', name: 'orders' }, displayName: 'proj-stage.sales.orders'
    }

    // 1. Cancel path on initial open: dry-run runs, zero billed queries run.
    const cancelledId = service.openDiff(left, right)
    await flush()
    const awaiting = service.view(cancelledId)!
    expect(awaiting.status).toBe('confirming')
    expect(awaiting.costConfirmation?.mode).toBe('initial')
    expect(awaiting.costConfirmation?.items).toHaveLength(2)
    expect(awaiting.costConfirmation?.totalBytes).toBe(20 * 1024 * 1024)
    expect(billedCalls).toBe(0)

    service.cancelBilledDdl(cancelledId)
    expect(service.view(cancelledId)?.status).toBe('cancelled')
    expect(service.view(cancelledId)?.costConfirmation).toBeUndefined()
    expect(billedCalls).toBe(0)

    // 2. Confirm path on initial open: executes billed DDL with maximumBytesBilled cap.
    const confirmedId = service.openDiff(left, right)
    await flush()
    expect(service.view(confirmedId)?.status).toBe('confirming')
    await service.confirmBilledDdl(confirmedId)
    expect(billedCalls).toBe(2)
    const ready = service.view(confirmedId)!
    expect(ready.status).toBe('ready')
    expect(ready.left.text).toContain('proj-prod.sales.orders')
    expect(ready.right.text).toContain('note STRING')
    const nonEstimateCalls = scriptObjects.mock.calls.filter(([arg]) => !arg.estimateOnly)
    expect(nonEstimateCalls.every(([arg]) => arg.maximumBytesBilled === 50 * 1024 * 1024)).toBe(true)

    // 3. Refresh still requires BigQuery table cost confirmation; cancelling keeps existing DDL intact.
    const refreshPromise = service.refresh(confirmedId)
    await refreshPromise
    expect(service.view(confirmedId)?.costConfirmation?.mode).toBe('refresh')
    expect(billedCalls).toBe(2)

    service.cancelBilledDdl(confirmedId)
    expect(service.view(confirmedId)?.status).toBe('ready')
    expect(service.view(confirmedId)?.left.text).toContain('proj-prod.sales.orders')
    expect(billedCalls).toBe(2)
    expect(notifications.getSnapshot().visible.some(n => n.message.includes('no BigQuery bytes were billed'))).toBe(true)
  })

  it('fetches free BigQuery view immediately while guarding a paired BigQuery table behind cost confirmation', async () => {
    const bq = bqConnection('99999999-9999-4999-8999-999999999999', 'proj-a', 'analytics')
    const bigQueryProperties = vi.fn(async () => ({
      ok: true as const,
      value: { name: 'v_orders', type: 'VIEW', groups: [], elapsedMs: 4, definition: 'SELECT id FROM `proj-a.analytics.orders`' }
    }))
    let billedRuns = 0
    const scriptObjects = vi.fn(async (req: { estimateOnly?: boolean }) => {
      if (req.estimateOnly) return { ok: true as const, value: { warnings: [], estimate: { bytesProcessed: 10 * 1024 * 1024 } } }
      billedRuns++
      return { ok: true as const, value: { text: 'CREATE TABLE `proj-a.analytics.orders` (id INT64);', database: 'analytics', warnings: [] } }
    })
    const { service } = createHarness([bq], { bigQueryProperties, scriptObjects })
    const left: DiffObjectTarget = {
      connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a.analytics',
      ref: { kind: 'bqView', project: 'proj-a', dataset: 'analytics', name: 'v_orders' }, displayName: 'proj-a.analytics.v_orders'
    }
    const right: DiffObjectTarget = {
      connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a.analytics',
      ref: { kind: 'bqTable', project: 'proj-a', dataset: 'analytics', name: 'orders' }, displayName: 'proj-a.analytics.orders'
    }
    const docId = service.openDiff(left, right)
    await flush()
    const confirming = service.view(docId)!
    expect(confirming.status).toBe('confirming')
    expect(confirming.left.status).toBe('ready')
    expect(confirming.left.source).toBe('bigQueryProperties')
    expect(confirming.costConfirmation?.items.map(i => i.side)).toEqual(['right'])
    expect(billedRuns).toBe(0)

    await service.confirmBilledDdl(docId)
    expect(billedRuns).toBe(1)
    expect(service.view(docId)?.status).toBe('ready')
    expect(service.view(docId)?.left.source).toBe('bigQueryProperties')
    expect(service.view(docId)?.right.source).toBe('script')

    // M2: Mixed-side Refresh must NOT mutate the pre-refresh free side if the user cancels billed confirmation.
    bigQueryProperties.mockResolvedValueOnce({
      ok: true as const,
      value: { name: 'v_orders', type: 'VIEW', groups: [], elapsedMs: 4, definition: 'SELECT id, new_col FROM `proj-a.analytics.orders`' }
    })
    await service.refresh(docId)
    expect(service.view(docId)?.costConfirmation?.mode).toBe('refresh')
    expect(service.view(docId)?.left.text).toBe('SELECT id FROM `proj-a.analytics.orders`')
    service.cancelBilledDdl(docId)
    expect(service.view(docId)?.left.text).toBe('SELECT id FROM `proj-a.analytics.orders`')
    expect(billedRuns).toBe(1)

    // Confirming a mixed-side Refresh commits BOTH the newly fetched free view and the newly scripted billed table.
    bigQueryProperties.mockResolvedValueOnce({
      ok: true as const,
      value: { name: 'v_orders', type: 'VIEW', groups: [], elapsedMs: 4, definition: 'SELECT id, confirmed_col FROM `proj-a.analytics.orders`' }
    })
    await service.refresh(docId)
    await service.confirmBilledDdl(docId)
    expect(billedRuns).toBe(2)
    expect(service.view(docId)?.left.text).toBe('SELECT id, confirmed_col FROM `proj-a.analytics.orders`')
  })

  it('fails closed for non-free BigQuery kinds (M1), includes routine header metadata, and marks partial unknown estimates (L3)', async () => {
    const bq = bqConnection('99999999-9999-4999-8999-999999999998', 'proj-a', 'analytics')
    let billedCalls = 0
    const scriptObjects = vi.fn(async (req: { targets: readonly { name?: string }[]; estimateOnly?: boolean }) => {
      if (req.estimateOnly) {
        // First target has byte estimate; second target has no estimate -> partial unknown total.
        const hasEstimate = req.targets[0]?.name === 't_known'
        return {
          ok: true as const,
          value: { warnings: [], ...(hasEstimate ? { estimate: { bytesProcessed: 10 * 1024 * 1024 } } : {}) }
        }
      }
      billedCalls++
      return { ok: true as const, value: { text: 'CREATE TABLE ...;', database: 'analytics', warnings: [] } }
    })
    const bigQueryProperties = vi.fn(async () => ({
      ok: true as const,
      value: {
        name: 'fn_tax',
        type: 'ROUTINE',
        groups: [],
        elapsedMs: 3,
        definition: 'RETURN amount * 0.1;',
        routine: { routineType: 'SCALAR_FUNCTION', language: 'SQL', determinism: 'DETERMINISTIC', signature: '(amount NUMERIC)', returnType: 'NUMERIC' }
      }
    }))
    const { service } = createHarness([bq], { scriptObjects, bigQueryProperties })

    // M1: Non-free BigQuery kind (e.g. bqModel) fails closed into cost confirmation instead of running executeScriptDdl unguarded.
    const modelLeft: DiffObjectTarget = {
      connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a.analytics',
      ref: { kind: 'bqTable', project: 'proj-a', dataset: 'analytics', name: 't_known' }, displayName: 'proj-a.analytics.t_known'
    }
    const modelRight: DiffObjectTarget = {
      connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a.analytics',
      ref: { kind: 'bqModel', project: 'proj-a', dataset: 'analytics', name: 'm_unknown' }, displayName: 'proj-a.analytics.m_unknown'
    }
    const docId = service.openDiff(modelLeft, modelRight)
    await flush()
    const confirming = service.view(docId)!
    expect(confirming.status).toBe('confirming')
    expect(confirming.costConfirmation?.items).toHaveLength(2)
    expect(confirming.costConfirmation?.hasUnknownEstimate).toBe(true)
    expect(confirming.costConfirmation?.totalBytesText).toContain('+ unknown')
    expect(confirming.costConfirmation?.totalCostText).toMatch(/\+$/)
    expect(billedCalls).toBe(0)

    // L3: BigQuery routine header metadata (signature, returnType, language, determinism) is prepended above definition.
    const routineLeft: DiffObjectTarget = {
      connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a.analytics',
      ref: { kind: 'bqRoutine', project: 'proj-a', dataset: 'analytics', name: 'fn_tax' }, displayName: 'proj-a.analytics.fn_tax'
    }
    const routineRight: DiffObjectTarget = {
      connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a.analytics',
      ref: { kind: 'bqRoutine', project: 'proj-a', dataset: 'analytics', name: 'fn_tax_v2' }, displayName: 'proj-a.analytics.fn_tax_v2'
    }
    const rDocId = service.openDiff(routineLeft, routineRight)
    await flush()
    expect(service.view(rDocId)?.left.text).toContain('-- Type: SCALAR_FUNCTION | Language: SQL | Determinism: DETERMINISTIC')
    expect(service.view(rDocId)?.left.text).toContain('-- Signature: (amount NUMERIC)')
    expect(service.view(rDocId)?.left.text).toContain('-- Returns: NUMERIC')
    expect(service.view(rDocId)?.left.text).toContain('RETURN amount * 0.1;')
  })
})

describe('ObjectDiffService actions & error handling', () => {
  it('supports Swap Sides, Open Left/Right in Query, Ignore Whitespace, Side-by-Side toggle, and Copy Diff', async () => {
    const prod = sqlConnection('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'sql-prod', 'AppData', 'Production')
    const dev = sqlConnection('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'sql-dev', 'AppData', 'Development')
    const scriptObjects = vi.fn(async (req: { connectionId: string }) => ({
      ok: true as const,
      value: {
        text: req.connectionId === prod.id
          ? 'CREATE PROCEDURE dbo.usp_Run AS\nSELECT 1;\n'
          : 'CREATE PROCEDURE dbo.usp_Run AS\n  SELECT 1;\nSELECT 2;\n',
        database: 'AppData',
        warnings: []
      }
    }))
    const { service, api, docs, openedQueries, focusQueryEditor } = createHarness([prod, dev], { scriptObjects })
    const left: DiffObjectTarget = {
      connectionId: prod.id, provider: 'sqlserver', serverLabel: 'sql-prod', environment: 'Production', database: 'AppData',
      ref: { kind: 'procedure', database: 'AppData', schema: 'dbo', name: 'usp_Run' }, displayName: 'dbo.usp_Run'
    }
    const right: DiffObjectTarget = {
      connectionId: dev.id, provider: 'sqlserver', serverLabel: 'sql-dev', environment: 'Development', database: 'AppData',
      ref: { kind: 'procedure', database: 'AppData', schema: 'dbo', name: 'usp_Run_v2' }, displayName: 'dbo.usp_Run_v2'
    }

    const docId = service.openDiff(left, right)
    await flush()
    expect(docs.get(docId)?.name).toBe('Diff: dbo.usp_Run ↔ dbo.usp_Run_v2')

    // Copy Diff copies clean unified diff.
    expect(await service.copyDiff(docId)).toBe(true)
    expect(api.writeClipboardText).toHaveBeenCalledWith(expect.stringContaining('+SELECT 2;'))

    // Swap Sides reverses left/right targets, DDL, and updates tab title.
    service.swapSides(docId)
    const swapped = service.view(docId)!
    expect(swapped.left.target.serverLabel).toBe('sql-dev')
    expect(swapped.right.target.serverLabel).toBe('sql-prod')
    expect(swapped.left.text).toContain('SELECT 2;')
    expect(docs.get(docId)?.name).toBe('Diff: dbo.usp_Run_v2 ↔ dbo.usp_Run')

    // Toggle Ignore Whitespace & Side-by-Side.
    service.toggleIgnoreWhitespace(docId)
    service.toggleSideBySide(docId)
    expect(service.view(docId)?.ignoreWhitespace).toBe(true)
    expect(service.view(docId)?.sideBySide).toBe(false)

    // Open Left & Open Right in Query bind to each side's connection and database.
    expect(service.openInQuery(docId, 'left')).toBe(true)
    expect(service.openInQuery(docId, 'right')).toBe(true)
    expect(openedQueries[0]).toMatchObject({ connectionId: dev.id, database: 'AppData', sql: expect.stringContaining('SELECT 2;') })
    expect(openedQueries[1]).toMatchObject({ connectionId: prod.id, database: 'AppData', sql: expect.not.stringContaining('SELECT 2;') })
    expect(focusQueryEditor).toHaveBeenCalledTimes(2)
  })

  it('handles disconnected targets, missing target object (NOT_FOUND), and tab close cleanly', async () => {
    const prod = sqlConnection('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'sql-prod', 'AppData')
    const dev = sqlConnection('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'sql-dev', 'AppData')
    const scriptObjects = vi.fn(async (req: { connectionId: string }) => {
      if (req.connectionId === dev.id) {
        return { ok: true as const, value: { warnings: [], error: { code: 'NOT_FOUND' as const, message: 'Object not found on sql-dev.' } } }
      }
      return { ok: true as const, value: { text: 'CREATE TABLE dbo.NewOnly (Id INT);\n', database: 'AppData', warnings: [] } }
    })
    const { service, connections, closeDoc } = createHarness([prod, dev], { scriptObjects })
    const left: DiffObjectTarget = {
      connectionId: prod.id, provider: 'sqlserver', serverLabel: 'sql-prod', database: 'AppData',
      ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'NewOnly' }, displayName: 'dbo.NewOnly'
    }
    const right: DiffObjectTarget = {
      connectionId: dev.id, provider: 'sqlserver', serverLabel: 'sql-dev', database: 'AppData',
      ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'NewOnly' }, displayName: 'dbo.NewOnly'
    }

    // Missing object on one side still renders the loaded side against empty text with notFound status.
    const docId = service.openDiff(left, right)
    await flush()
    const view = service.view(docId)!
    expect(view.status).toBe('ready')
    expect(view.left.status).toBe('ready')
    expect(view.right.status).toBe('notFound')
    expect(view.right.text).toBe('')

    // Disconnecting both servers and opening a new diff reports a clean error state.
    connections.disconnect(prod.id)
    connections.disconnect(dev.id)
    const errDocId = service.openDiff(left, right)
    await flush()
    expect(service.view(errDocId)?.status).toBe('error')
    expect(service.view(errDocId)?.error).toContain('disconnected')

    // Closing the tab cleans up the view.
    closeDoc(docId)
    expect(service.view(docId)).toBeUndefined()
  })

  it('keeps side bindings race-free when swapSides runs during in-flight loadBoth or confirmBilledDdl (H2)', async () => {
    const prod = sqlConnection('cccccccc-cccc-4ccc-8ccc-ccccccccccc1', 'sql-prod', 'AppData')
    const dev = sqlConnection('dddddddd-dddd-4ddd-8ddd-ddddddddddd1', 'sql-dev', 'AppData')
    let resolveProd!: () => void
    let resolveDev!: () => void
    const scriptObjects = vi.fn((req: { connectionId: string }) => new Promise(resolve => {
      if (req.connectionId === prod.id) {
        resolveProd = () => resolve({ ok: true as const, value: { text: 'LEFT_PROD_DDL', database: 'AppData', warnings: [] } })
      } else {
        resolveDev = () => resolve({ ok: true as const, value: { text: 'RIGHT_DEV_DDL', database: 'AppData', warnings: [] } })
      }
    }))
    const { service } = createHarness([prod, dev], { scriptObjects })
    const left: DiffObjectTarget = {
      connectionId: prod.id, provider: 'sqlserver', serverLabel: 'sql-prod', database: 'AppData',
      ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, displayName: 'dbo.Orders'
    }
    const right: DiffObjectTarget = {
      connectionId: dev.id, provider: 'sqlserver', serverLabel: 'sql-dev', database: 'AppData',
      ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, displayName: 'dbo.Orders'
    }

    const docId = service.openDiff(left, right)
    // Swap while loadBoth is still awaiting both responses.
    service.swapSides(docId)
    resolveProd()
    resolveDev()
    await flush()
    const afterLoadSwap = service.view(docId)!
    expect(afterLoadSwap.left.target.serverLabel).toBe('sql-dev')
    expect(afterLoadSwap.left.text).toBe('RIGHT_DEV_DDL')
    expect(afterLoadSwap.right.target.serverLabel).toBe('sql-prod')
    expect(afterLoadSwap.right.text).toBe('LEFT_PROD_DDL')

    // Swap during in-flight confirmBilledDdl (BigQuery view + BigQuery table).
    const bq = bqConnection('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1', 'proj-a', 'analytics')
    let resolveBilled!: () => void
    const bqScript = vi.fn((req: { estimateOnly?: boolean }) => {
      if (req.estimateOnly) {
        return Promise.resolve({ ok: true as const, value: { warnings: [], estimate: { bytesProcessed: 10 * 1024 * 1024 } } })
      }
      return new Promise(resolve => {
        resolveBilled = () => resolve({ ok: true as const, value: { text: 'TABLE_DDL_BODY', database: 'analytics', warnings: [] } })
      })
    })
    const bqProps = vi.fn(async () => ({
      ok: true as const,
      value: { name: 'v_orders', type: 'VIEW', groups: [], elapsedMs: 2, definition: 'VIEW_DDL_BODY' }
    }))
    const bqHarness = createHarness([bq], { scriptObjects: bqScript, bigQueryProperties: bqProps })
    const bqDoc = bqHarness.service.openDiff(
      { connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a.analytics', ref: { kind: 'bqView', project: 'proj-a', dataset: 'analytics', name: 'v_orders' }, displayName: 'proj-a.analytics.v_orders' },
      { connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a.analytics', ref: { kind: 'bqTable', project: 'proj-a', dataset: 'analytics', name: 'orders' }, displayName: 'proj-a.analytics.orders' }
    )
    await flush()
    const confirmPromise = bqHarness.service.confirmBilledDdl(bqDoc)
    bqHarness.service.swapSides(bqDoc)
    resolveBilled()
    await confirmPromise
    const bqView = bqHarness.service.view(bqDoc)!
    expect(bqView.left.target.ref.kind).toBe('bqTable')
    expect(bqView.left.text).toBe('TABLE_DDL_BODY')
    expect(bqView.right.target.ref.kind).toBe('bqView')
    expect(bqView.right.text).toBe('VIEW_DDL_BODY')
  })

  it('opens disconnected BigQuery sides with provider=bigquery and empty database (M3), skips anonymous datasets, and rebinds by targetId (L3)', async () => {
    const bq = { ...bqConnection('ffffffff-ffff-4fff-8fff-fffffffffff1', 'proj-a', '_anon'), targetId: 'target-bq-a' }
    const bqReconnected = { ...bqConnection('ffffffff-ffff-4fff-8fff-fffffffffff2', 'proj-a', 'analytics'), targetId: 'target-bq-a' }
    const bigQueryProperties = vi.fn(async () => ({
      ok: true as const,
      value: { name: 'v_orders', type: 'VIEW', groups: [], elapsedMs: 3, definition: 'SELECT 1' }
    }))
    const { service, connections, openedQueries } = createHarness([bq], { bigQueryProperties })
    const left: DiffObjectTarget = {
      connectionId: bq.id, targetId: 'target-bq-a', provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a._anon',
      ref: { kind: 'bqView', project: 'proj-a', dataset: '_anon', name: 'v_orders' }, displayName: 'proj-a._anon.v_orders'
    }
    const right: DiffObjectTarget = {
      connectionId: bq.id, targetId: 'target-bq-a', provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a._anon',
      ref: { kind: 'bqView', project: 'proj-a', dataset: '_anon', name: 'v_orders_2' }, displayName: 'proj-a._anon.v_orders_2'
    }
    const docId = service.openDiff(left, right)
    await flush()

    // Connected with `_`-prefixed anonymous dataset skips the anonymous dataset name.
    expect(service.openInQuery(docId, 'left')).toBe(true)
    expect(openedQueries[0]).toMatchObject({ connectionId: bq.id, database: '', provider: 'bigquery' })

    // Disconnected BigQuery passes connectionId=null, database='', and provider='bigquery' (never SQL Server 'master').
    connections.disconnect(bq.id)
    expect(service.openInQuery(docId, 'left')).toBe(true)
    expect(openedQueries[1]).toMatchObject({ connectionId: null, database: '', provider: 'bigquery' })

    // Reconnecting with a new connectionId but the same targetId rebinds on Refresh and openInQuery.
    ;(connections.getSnapshot() as LiveConnection[]).push(bqReconnected)
    // Mark reconnected id live via a fresh harness check:
    const h2 = createHarness([bqReconnected], { bigQueryProperties })
    const docId2 = h2.service.openDiff(left, right)
    await flush()
    expect(h2.service.view(docId2)?.status).toBe('ready')
    expect(h2.service.view(docId2)?.left.target.connectionId).toBe(bqReconnected.id)
    expect(h2.service.openInQuery(docId2, 'left')).toBe(true)
    expect(h2.openedQueries[0]).toMatchObject({ connectionId: bqReconnected.id, database: 'analytics', provider: 'bigquery' })
  })
})

describe('ObjectDiffDocument Monaco lifecycle', () => {
  it('mounts Monaco Diff Editor and cleanly disposes models and editor on unmount with zero leaks', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    fixture.api.push(readyBackend())
    const prod = { ...connectionInfo('prod-1'), server: 'sql-prod', database: 'AppData', environment: 'Production' }
    const stage = { ...connectionInfo('stage-1'), server: 'sql-stage', database: 'AppData', environment: 'Staging' }
    fixture.connections.add(prod, { ...connectionOptions, server: 'sql-prod', database: 'AppData' })
    fixture.connections.add(stage, { ...connectionOptions, server: 'sql-stage', database: 'AppData' })

    const createdModels: Array<{ disposed: boolean; dispose: ReturnType<typeof vi.fn>; isDisposed: () => boolean; updateOptions: ReturnType<typeof vi.fn> }> = []
    const setModelCalls: unknown[] = []
    const updateOptions = vi.fn()
    const disposeDiffEditor = vi.fn()
    let diffUpdateCb: (() => void) | undefined
    const getLineChanges = vi.fn(() => [{ originalStartLineNumber: 1, originalEndLineNumber: 1, modifiedStartLineNumber: 1, modifiedEndLineNumber: 2 }])
    const createDiffEditor = vi.fn(() => ({
      setModel: vi.fn((model: unknown) => { setModelCalls.push(model) }),
      updateOptions,
      getLineChanges,
      onDidUpdateDiff: vi.fn((cb: () => void) => { diffUpdateCb = cb; return { dispose: vi.fn() } }),
      dispose: disposeDiffEditor
    }))
    const createModel = vi.fn(() => {
      const m = {
        disposed: false,
        updateOptions: vi.fn(),
        isDisposed: () => m.disposed,
        dispose: vi.fn(() => { m.disposed = true })
      }
      createdModels.push(m)
      return m
    })

    const workbench = {
      ...fixture,
      monaco: {
        ...fixture.monaco,
        Uri: { parse: (s: string) => ({ toString: () => s }) },
        editor: {
          ...fixture.monaco.editor,
          createDiffEditor,
          createModel
        }
      }
    }

    vi.mocked(fixture.api.scriptObjects).mockImplementation(async req => ({
      ok: true,
      value: {
        text: req.connectionId === 'prod-1' ? 'CREATE TABLE dbo.T (Id INT);\n' : 'CREATE TABLE dbo.T (Id BIGINT);\n',
        database: 'AppData',
        warnings: []
      }
    }))

    const docId = fixture.objectDiff.openDiff(
      { connectionId: 'prod-1', provider: 'sqlserver', serverLabel: 'sql-prod', environment: 'Production', database: 'AppData', ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'T' }, displayName: 'dbo.T' },
      { connectionId: 'stage-1', provider: 'sqlserver', serverLabel: 'sql-stage', environment: 'Staging', database: 'AppData', ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'T_stage' }, displayName: 'dbo.T_stage' }
    )
    await flush()

    const container = document.createElement('div')
    document.body.append(container)
    let root: Root | undefined
    await act(async () => {
      root = createRoot(container)
      root.render(React.createElement(WorkbenchProvider, { workbench: workbench as never, children: React.createElement(ObjectDiffDocument, { documentId: docId }) }))
    })

    expect(createDiffEditor).toHaveBeenCalledTimes(1)
    expect(createDiffEditor).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ selectionClipboard: false }))
    expect(createdModels).toHaveLength(2)
    expect(container.textContent).toContain('sql-prod')
    expect(container.textContent).toContain('sql-stage')
    expect(container.textContent).toContain('PROD')
    expect(container.textContent).toContain('STAGING')
    expect(container.textContent).toContain('Swap Sides')
    expect(container.textContent).toContain('Copy Diff')
    // H1: Summary pill derives counts from Monaco's onDidUpdateDiff / getLineChanges (+2 −1).
    expect(container.textContent).toContain('+2 −1')
    expect(container.querySelector('button[aria-label="Swap Sides"]')).not.toBeNull()

    // Trigger onDidUpdateDiff with empty line changes -> Identical pill.
    getLineChanges.mockReturnValueOnce([])
    await act(async () => { diffUpdateCb?.() })
    expect(container.textContent).toContain('Identical')

    // L3: An exception disposing previous models during swap does NOT dispose the newly attached active models,
    // and Monaco's ariaLabel updates to reflect the swapped side order.
    createdModels[0]!.dispose.mockImplementationOnce(() => { throw new Error('old dispose failed') })
    await act(async () => { fixture.objectDiff.swapSides(docId) })
    expect(createdModels).toHaveLength(4)
    expect(createdModels[2]!.disposed).toBe(false)
    expect(createdModels[3]!.disposed).toBe(false)
    expect(updateOptions).toHaveBeenLastCalledWith(expect.objectContaining({
      ariaLabel: 'Schema diff: dbo.T_stage vs dbo.T'
    }))

    // Unmount detaches models via setModel(null), disposes active models, then disposes the diff editor.
    await act(async () => {
      root?.unmount()
    })
    container.remove()

    expect(setModelCalls.at(-1)).toBeNull()
    expect(createdModels[2]!.disposed).toBe(true)
    expect(createdModels[3]!.disposed).toBe(true)
    expect(disposeDiffEditor).toHaveBeenCalledTimes(1)
  })
})
