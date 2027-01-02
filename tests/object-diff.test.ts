// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { defaultScriptingOptions, type ScriptingOptions } from '../src/shared/scripting/options'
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
import type { ExplorerMenuNode, ObjectMenuNode } from '../src/renderer/src/menus/targets'
import { QuickInputService } from '../src/renderer/src/quickinput/QuickInputService'
import { NotificationService } from '../src/renderer/src/core/notifications'
import { argsFor } from '../src/renderer/src/menus/targets'
import { searchHitTarget } from '../src/renderer/src/search/hit-actions'
import { modifiedPane } from './fixtures/diff-pane'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'
import { cpuNow } from './fixtures/cpu-clock'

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
  const billedGate = 'billedGate' in apiOverrides
    ? apiOverrides.billedGate as (connectionId: string, estimate: { bytesProcessed: number; incomplete?: string }, signal: AbortSignal) => Promise<{ run: boolean; maximumBytesBilled?: number }> | undefined
    : vi.fn(async () => ({ run: true }))
  const scriptingOptions = 'scriptingOptions' in apiOverrides
    ? apiOverrides.scriptingOptions as { getSnapshot(): { readonly options: ScriptingOptions }; subscribe(listener: () => void): () => void }
    : { getSnapshot: () => ({ options: defaultScriptingOptions }), subscribe: () => () => {} }
  const focus = typeof apiOverrides.focus === 'function' ? apiOverrides.focus as (id: string) => void : undefined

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
    scriptingOptions,
    notifications,
    focusQueryEditor,
    ...(billedGate ? { billedGate: billedGate as never } : {}),
    ...(focus ? { focus } : {})
  })
  cleanups.push(() => { service.dispose(); quickInput.dispose(); notifications.dispose() })

  return { service, api, billedGate, connections, documents, docs, openedQueries, notifications, quickInput, focusQueryEditor, closeDoc: (id: string) => providerHolder.provider?.closed(id) }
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

    // Completely divergent >maxMyersHalfSteps input falls back cleanly without throwing or excessive memory.
    const hugeLeft = Array.from({ length: 2200 }, (_, i) => `LEFT_${i}`).join('\n') + '\n'
    const hugeRight = Array.from({ length: 2200 }, (_, i) => `RIGHT_${i}`).join('\n') + '\n'
    const fallback = buildUnifiedDiff(hugeLeft, hugeRight, { leftLabel: 'L', rightLabel: 'R' })
    expect(fallback.identical).toBe(false)
    expect(fallback.removed).toBe(2200)
    expect(fallback.added).toBe(2200)
    expect(fallback.unified).toContain('@@ -1,2200 +1,2200 @@')
  })

  it('handles 12,000-line scripts with two far-apart edits accurately without tripping a premature span cap', () => {
    const leftLines = Array.from({ length: 12_000 }, (_, i) => `  col_${i} INT NOT NULL,`)
    const rightLines = [...leftLines]
    rightLines[50] = '  col_50 BIGINT NOT NULL,'
    rightLines[11_950] = '  col_11950 NVARCHAR(200) NULL,'
    const result = buildUnifiedDiff(leftLines.join('\n') + '\n', rightLines.join('\n') + '\n', { leftLabel: 'L', rightLabel: 'R' })
    expect(result.identical).toBe(false)
    expect(result.removed).toBe(2)
    expect(result.added).toBe(2)
    expect(result.unified.length).toBeLessThan(2000)
  })

  it('computes optimal diff for n=4,000 at 40% churn and preserves anchors on partially similar files above the half-step cap', () => {
    // 4,000 lines with deterministic 40% churn (~1,600 changed lines, D≈3,200 <= 8,192 -> exact Myers).
    const left4k = Array.from({ length: 4000 }, (_, i) => `line_${i}`)
    const right4k = left4k.map((line, i) => (i % 5 < 2 ? `changed_${i}` : line))
    const res4k = buildUnifiedDiff(left4k.join('\n') + '\n', right4k.join('\n') + '\n', { leftLabel: 'L', rightLabel: 'R' })
    expect(res4k.removed).toBe(1600)
    expect(res4k.added).toBe(1600)

    // 12,000 lines with 5,000 replaced lines (D=10,000 > 2 * maxMyersHalfSteps = 8,192):
    // Patience unique-line anchors must keep exact 5,000/5,000 instead of collapsing to -12000 +12000.
    const leftAbove = Array.from({ length: 12_000 }, (_, i) => `row_${i}`)
    const rightAbove = leftAbove.map((line, i) => (i % 12 < 5 ? `alt_${i}` : line))
    const resAbove = buildUnifiedDiff(leftAbove.join('\n') + '\n', rightAbove.join('\n') + '\n', { leftLabel: 'L', rightLabel: 'R' })
    expect(resAbove.removed).toBe(5000)
    expect(resAbove.added).toBe(5000)
  })

  it('diffs a 10,000-line pair at 20% churn with exact counts and bounded latency', () => {
    const left10k = Array.from({ length: 10_000 }, (_, i) => `  col_${i} INT NOT NULL,`)
    const right10k = left10k.map((line, i) => (i % 5 === 0 ? `  col_${i} BIGINT NULL,` : line))
    const t0 = cpuNow()
    const result = buildUnifiedDiff(left10k.join('\n') + '\n', right10k.join('\n') + '\n', { leftLabel: 'L', rightLabel: 'R' })
    const elapsedMs = cpuNow() - t0
    expect(result.identical).toBe(false)
    expect(result.removed).toBe(2000)
    expect(result.added).toBe(2000)
    expect(elapsedMs).toBeLessThan(2000)
  })

  it('handles >70,000-line divergent hunks without RangeError stack overflow', () => {
    const n = 70_000
    const left = Array.from({ length: n }, (_, i) => `L_${i}`).join('\n') + '\n'
    const right = Array.from({ length: n }, (_, i) => `R_${i}`).join('\n') + '\n'
    const result = buildUnifiedDiff(left, right, { leftLabel: 'L', rightLabel: 'R' })
    expect(result.identical).toBe(false)
    expect(result.removed).toBe(n)
    expect(result.added).toBe(n)
    expect(result.unified).toContain(`@@ -1,${n} +1,${n} @@`)
  })

  it('handles trailing newline differences consistently with Monaco and emits No newline markers', () => {
    const missingVsPresent = buildUnifiedDiff('a', 'a\n', { leftLabel: 'L', rightLabel: 'R' })
    expect(missingVsPresent.identical).toBe(false)
    expect(missingVsPresent.removed).toBe(1)
    expect(missingVsPresent.added).toBe(1)
    expect(missingVsPresent.unified).toContain('-a\n\\ No newline at end of file\n+a\n')

    expect(buildUnifiedDiff('a', 'a', { leftLabel: 'L', rightLabel: 'R' })).toEqual({
      unified: '',
      added: 0,
      removed: 0,
      identical: true
    })

    const appended = buildUnifiedDiff('a\nb', 'a\nb\nc\n', { leftLabel: 'L', rightLabel: 'R' })
    expect(appended.identical).toBe(false)
    expect(appended.unified).toContain(' a\n-b\n\\ No newline at end of file\n+b\n+c\n')

    // Canonical delete-before-insert hunk ordering when trailing lines are deleted and EOF newline changes (M2).
    const trimmedWithNl = buildUnifiedDiff('a\nb\n', 'a', { leftLabel: 'L', rightLabel: 'R' })
    expect(trimmedWithNl.identical).toBe(false)
    expect(trimmedWithNl.removed).toBe(2)
    expect(trimmedWithNl.added).toBe(1)
    expect(trimmedWithNl.unified).toContain('@@ -1,2 +1 @@\n-a\n-b\n+a\n\\ No newline at end of file\n')

    const trimmedNoNl = buildUnifiedDiff('a\nb', 'a', { leftLabel: 'L', rightLabel: 'R' })
    expect(trimmedNoNl.identical).toBe(false)
    expect(trimmedNoNl.removed).toBe(2)
    expect(trimmedNoNl.added).toBe(1)
    expect(trimmedNoNl.unified).toContain('@@ -1,2 +1 @@\n-a\n-b\n\\ No newline at end of file\n+a\n\\ No newline at end of file\n')

    // Canonical delete-before-insert hunk ordering even when trailing newline state matches on both sides.
    const sameNoNl = buildUnifiedDiff('a\nb', 'a ', { leftLabel: 'L', rightLabel: 'R' })
    expect(sameNoNl.identical).toBe(false)
    expect(sameNoNl.removed).toBe(2)
    expect(sameNoNl.added).toBe(1)
    expect(sameNoNl.unified).toContain('@@ -1,2 +1 @@\n-a\n-b\n\\ No newline at end of file\n+a \n\\ No newline at end of file\n')

    const sameWithNl = buildUnifiedDiff('a\nb\n', 'a \n', { leftLabel: 'L', rightLabel: 'R' })
    expect(sameWithNl.identical).toBe(false)
    expect(sameWithNl.removed).toBe(2)
    expect(sameWithNl.added).toBe(1)
    expect(sameWithNl.unified).toContain('@@ -1,2 +1 @@\n-a\n-b\n+a \n')
  })

  it('bounds cumulative Myers work on adversarial multi-gap inputs (80 anchors x 4,100 divergent lines per gap)', () => {
    const anchors = 80
    const gap = 4100
    const leftLines: string[] = []
    const rightLines: string[] = []
    for (let a = 0; a < anchors; a++) {
      const anchor = `-- ANCHOR_${a}`
      leftLines.push(anchor)
      rightLines.push(anchor)
      for (let g = 0; g < gap; g++) {
        leftLines.push(`L_${a}_${g}`)
        rightLines.push(`R_${a}_${g}`)
      }
    }
    const leftText = leftLines.join('\n') + '\n'
    const rightText = rightLines.join('\n') + '\n'
    const t0 = cpuNow()
    const result = buildUnifiedDiff(leftText, rightText, { leftLabel: 'L', rightLabel: 'R' })
    const elapsedMs = cpuNow() - t0
    expect(result.identical).toBe(false)
    expect(result.removed).toBe(anchors * gap)
    expect(result.added).toBe(anchors * gap)
    expect(result.unified).toContain(' -- ANCHOR_0\n')
    expect(result.unified).toContain(` -- ANCHOR_${anchors - 1}\n`)
    // Unbounded Myers took >10.4 s here.
    expect(elapsedMs).toBeLessThan(4000)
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
    const sameServer = createHarness([{ ...prod, login: 'reader' }, { ...prod, id: stage.id, login: 'owner' }], { languageLookup, explorerSearch: undefined })
    const matches = await sameServer.service.findSameObjectMatches(left)
    expect(matches.items.map(item => item.serverLabel)).toEqual(['sql-prod (owner)', 'sql-prod (reader)'])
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
    const { service, api, billedGate } = createHarness([bqProd, bqStage], { bigQueryProperties })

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
      expect(view.left.source).toBe('bigQueryProperties')
      expect(view.right.source).toBe('bigQueryProperties')
      expect(view.right.truncated).toBe(true)
      expect(view.left.text).toBe('SELECT 1 AS a')
      expect(view.right.text).toBe('SELECT 1 AS a, 2 AS b')
    }
    expect(api.scriptObjects).not.toHaveBeenCalled()
    expect(billedGate).not.toHaveBeenCalled()
    expect(bigQueryProperties).toHaveBeenCalledTimes(6)
  })

  it('routes BigQuery table billed DDL through shared billedGate (cancel, confirm with cap, and refresh)', async () => {
    const bqProd = bqConnection('77777777-7777-4777-8777-777777777777', 'proj-prod', 'sales', 'Production')
    const bqStage = bqConnection('88888888-8888-4888-8888-888888888888', 'proj-stage', 'sales', 'Staging')
    let billedCalls = 0
    const scriptObjects = vi.fn(async (req: { connectionId: string; estimateOnly?: boolean; maximumBytesBilled?: number; options: ScriptingOptions }) => {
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
    const billedGate = vi.fn(async () => ({ run: false as boolean, maximumBytesBilled: undefined as number | undefined }))
    const { service, notifications } = createHarness([bqProd, bqStage], { scriptObjects, billedGate })

    const left: DiffObjectTarget = {
      connectionId: bqProd.id, provider: 'bigquery', serverLabel: 'proj-prod', environment: 'Production', database: 'proj-prod.sales',
      ref: { kind: 'bqTable', project: 'proj-prod', dataset: 'sales', name: 'orders' }, displayName: 'proj-prod.sales.orders'
    }
    const right: DiffObjectTarget = {
      connectionId: bqStage.id, provider: 'bigquery', serverLabel: 'proj-stage', environment: 'Staging', database: 'proj-stage.sales',
      ref: { kind: 'bqTable', project: 'proj-stage', dataset: 'sales', name: 'orders' }, displayName: 'proj-stage.sales.orders'
    }

    // 1. Decline path on initial open: estimateOnly runs, billedGate declines on first side -> cancelled, zero billed runs.
    const cancelledId = service.openDiff(left, right)
    await flush()
    expect(service.view(cancelledId)?.status).toBe('cancelled')
    expect(billedGate).toHaveBeenCalledTimes(1)
    expect(billedGate).toHaveBeenCalledWith(bqProd.id, { bytesProcessed: 10 * 1024 * 1024 }, expect.any(AbortSignal))
    expect(billedCalls).toBe(0)
    // Both estimateOnly calls stripped scriptUseDatabase and includeHeaders.
    expect(scriptObjects.mock.calls.every(([arg]) => arg.options.scriptUseDatabase === false && arg.options.includeHeaders === false)).toBe(true)

    // 2. Approve path on initial open: billedGate runs per side and passes returned maximumBytesBilled cap.
    billedGate.mockClear()
    billedGate.mockResolvedValue({ run: true, maximumBytesBilled: 50 * 1024 * 1024 })
    const confirmedId = service.openDiff(left, right)
    await flush()
    expect(billedGate).toHaveBeenCalledTimes(2)
    expect(billedCalls).toBe(2)
    const ready = service.view(confirmedId)!
    expect(ready.status).toBe('ready')
    expect(ready.left.text).toContain('proj-prod.sales.orders')
    expect(ready.right.text).toContain('note STRING')
    const nonEstimateCalls = scriptObjects.mock.calls.filter(([arg]) => !arg.estimateOnly)
    expect(nonEstimateCalls.every(([arg]) => arg.maximumBytesBilled === 50 * 1024 * 1024)).toBe(true)

    // 3. Refresh still routes through billedGate; declining preserves existing loaded DDL and notifies user.
    billedGate.mockResolvedValueOnce({ run: false, maximumBytesBilled: undefined })
    await service.refresh(confirmedId)
    expect(service.view(confirmedId)?.status).toBe('ready')
    expect(service.view(confirmedId)?.refreshing).toBe(false)
    expect(service.view(confirmedId)?.left.text).toContain('proj-prod.sales.orders')
    expect(billedCalls).toBe(2)
    expect(notifications.getSnapshot().visible.some(n => n.message.includes('no BigQuery bytes were billed'))).toBe(true)
  })

  it('fetches free BigQuery view while gating a paired BigQuery table through billedGate (cancel preserves mixed refresh)', async () => {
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
    const billedGate = vi.fn(async () => ({ run: true }))
    const { service } = createHarness([bq], { bigQueryProperties, scriptObjects, billedGate })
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
    expect(billedGate).toHaveBeenCalledTimes(1)
    expect(billedRuns).toBe(1)
    expect(service.view(docId)?.status).toBe('ready')
    expect(service.view(docId)?.left.source).toBe('bigQueryProperties')
    expect(service.view(docId)?.right.source).toBe('script')

    // Declining billedGate on mixed-side Refresh must NOT overwrite the pre-refresh free side.
    bigQueryProperties.mockResolvedValueOnce({
      ok: true as const,
      value: { name: 'v_orders', type: 'VIEW', groups: [], elapsedMs: 4, definition: 'SELECT id, new_col FROM `proj-a.analytics.orders`' }
    })
    billedGate.mockResolvedValueOnce({ run: false })
    await service.refresh(docId)
    expect(service.view(docId)?.left.text).toBe('SELECT id FROM `proj-a.analytics.orders`')
    expect(billedRuns).toBe(1)

    // Approving a mixed-side Refresh commits BOTH the newly fetched free view and the newly scripted billed table.
    bigQueryProperties.mockResolvedValueOnce({
      ok: true as const,
      value: { name: 'v_orders', type: 'VIEW', groups: [], elapsedMs: 4, definition: 'SELECT id, confirmed_col FROM `proj-a.analytics.orders`' }
    })
    billedGate.mockResolvedValueOnce({ run: true })
    await service.refresh(docId)
    expect(billedRuns).toBe(2)
    expect(service.view(docId)?.left.text).toBe('SELECT id, confirmed_col FROM `proj-a.analytics.orders`')
  })

  it('skips billedGate and billed execution when the paired free side already failed', async () => {
    const sqlProd = sqlConnection('12121212-1212-4121-8121-121212121212', 'sql-prod', 'AppData')
    const bq = bqConnection('13131313-1313-4131-8131-131313131313', 'proj-a', 'analytics')
    let bqBilledRuns = 0
    const scriptObjects = vi.fn(async (req: { connectionId: string; estimateOnly?: boolean }) => {
      if (req.connectionId === sqlProd.id) {
        return { ok: false as const, error: 'Login failed for user sa.' }
      }
      if (req.estimateOnly) {
        return { ok: true as const, value: { warnings: [], estimate: { bytesProcessed: 10 * 1024 * 1024 } } }
      }
      bqBilledRuns++
      return { ok: true as const, value: { text: 'CREATE TABLE ...;', database: 'analytics', warnings: [] } }
    })
    const billedGate = vi.fn(async () => ({ run: true }))
    const { service } = createHarness([sqlProd, bq], { scriptObjects, billedGate })

    const docId = service.openDiff(
      { connectionId: sqlProd.id, provider: 'sqlserver', serverLabel: 'sql-prod', database: 'AppData', ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, displayName: 'dbo.Orders' },
      { connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a.analytics', ref: { kind: 'bqTable', project: 'proj-a', dataset: 'analytics', name: 'orders' }, displayName: 'proj-a.analytics.orders' }
    )
    await flush()
    expect(billedGate).not.toHaveBeenCalled()
    expect(bqBilledRuns).toBe(0)
    expect(service.view(docId)?.status).toBe('error')
    expect(service.view(docId)?.error).toContain('Login failed')
  })

  it('aborts an open billedGate prompt immediately when its BigQuery connection disconnects', async () => {
    const bq = bqConnection('13131313-1313-4131-8131-131313131314', 'proj-live', 'analytics')
    let billedRuns = 0
    const scriptObjects = vi.fn(async (req: { estimateOnly?: boolean }) => {
      if (req.estimateOnly) {
        return { ok: true as const, value: { warnings: [], estimate: { bytesProcessed: 10 * 1024 * 1024 } } }
      }
      billedRuns++
      return { ok: true as const, value: { text: 'CREATE TABLE ...;', database: 'analytics', warnings: [] } }
    })
    let capturedSignal: AbortSignal | undefined
    const billedGate = vi.fn((_connId: string, _estimate: unknown, signal: AbortSignal) => {
      capturedSignal = signal
      return new Promise<{ run: boolean }>(resolve => {
        signal.addEventListener('abort', () => resolve({ run: false }), { once: true })
      })
    })
    const { service, connections } = createHarness([bq], { scriptObjects, billedGate })

    const docId = service.openDiff(
      { connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-live', database: 'proj-live.analytics', ref: { kind: 'bqTable', project: 'proj-live', dataset: 'analytics', name: 'orders' }, displayName: 'proj-live.analytics.orders' },
      { connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-live', database: 'proj-live.analytics', ref: { kind: 'bqTable', project: 'proj-live', dataset: 'analytics', name: 'orders_2' }, displayName: 'proj-live.analytics.orders_2' }
    )
    await flush()
    expect(billedGate).toHaveBeenCalledTimes(1)
    expect(capturedSignal?.aborted).toBe(false)

    // Disconnecting aborts the open prompt's signal and transitions the view cleanly without running billed SQL.
    connections.disconnect(bq.id)
    expect(capturedSignal?.aborted).toBe(true)
    await flush()
    expect(billedRuns).toBe(0)
    expect(service.view(docId)?.status).toBe('error')
    expect(service.view(docId)?.error).toContain('disconnected')

    // Disconnecting a targetId-rebound side mid-flight attributes the error to that exact side.
    const reconnectedLeft = { ...bqConnection('13131313-1313-4131-8131-131313131315', 'proj-rebound', 'analytics'), targetId: 'target-rebound' }
    const otherRight = sqlConnection('13131313-1313-4131-8131-131313131316', 'sql-other', 'AppData')
    let reboundSignal: AbortSignal | undefined
    const reboundHarness = createHarness([reconnectedLeft, otherRight], {
      scriptObjects: vi.fn(async (req: { connectionId: string; estimateOnly?: boolean }) => {
        if (req.estimateOnly) return { ok: true as const, value: { warnings: [], estimate: { bytesProcessed: 10 * 1024 * 1024 } } }
        return { ok: true as const, value: { text: 'CREATE TABLE dbo.T (Id INT);\n', database: 'AppData', warnings: [] } }
      }),
      billedGate: vi.fn((_connId: string, _est: unknown, signal: AbortSignal) => {
        reboundSignal = signal
        return new Promise<{ run: boolean }>(resolve => {
          signal.addEventListener('abort', () => resolve({ run: false }), { once: true })
        })
      })
    })
    const reboundDoc = reboundHarness.service.openDiff(
      { connectionId: 'stale-old-conn-id', targetId: 'target-rebound', provider: 'bigquery', serverLabel: 'proj-rebound', database: 'proj-rebound.analytics', ref: { kind: 'bqTable', project: 'proj-rebound', dataset: 'analytics', name: 'orders' }, displayName: 'proj-rebound.analytics.orders' },
      { connectionId: otherRight.id, provider: 'sqlserver', serverLabel: 'sql-other', database: 'AppData', ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'T' }, displayName: 'dbo.T' }
    )
    await flush()
    reboundHarness.connections.disconnect(reconnectedLeft.id)
    expect(reboundSignal?.aborted).toBe(true)
    await flush()
    const reboundView = reboundHarness.service.view(reboundDoc)!
    expect(reboundView.status).toBe('error')
    expect(reboundView.left.status).toBe('error')
    expect(reboundView.left.error).toContain('proj-rebound')
    expect(reboundView.right.status).not.toBe('error')
  })

  it('fails closed for non-free BigQuery kinds, handles missing estimate as incomplete, and includes routine header metadata', async () => {
    const bq = bqConnection('99999999-9999-4999-8999-999999999998', 'proj-a', 'analytics')
    let billedCalls = 0
    const scriptObjects = vi.fn(async (req: { targets: readonly { name?: string }[]; estimateOnly?: boolean }) => {
      if (req.estimateOnly) {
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
    const billedGate = vi.fn(async () => ({ run: true }))
    const { service } = createHarness([bq], { scriptObjects, bigQueryProperties, billedGate })

    // Non-free BigQuery kind (e.g. bqModel) with absent estimate passes { bytesProcessed: 0, incomplete: 'unknown' } to billedGate.
    const modelLeft: DiffObjectTarget = {
      connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a.analytics',
      ref: { kind: 'bqTable', project: 'proj-a', dataset: 'analytics', name: 't_known' }, displayName: 'proj-a.analytics.t_known'
    }
    const modelRight: DiffObjectTarget = {
      connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a.analytics',
      ref: { kind: 'bqModel', project: 'proj-a', dataset: 'analytics', name: 'm_unknown' }, displayName: 'proj-a.analytics.m_unknown'
    }
    service.openDiff(modelLeft, modelRight)
    await flush()
    expect(billedGate).toHaveBeenCalledTimes(2)
    expect(billedGate).toHaveBeenNthCalledWith(1, bq.id, { bytesProcessed: 10 * 1024 * 1024 }, expect.any(AbortSignal))
    expect(billedGate).toHaveBeenNthCalledWith(2, bq.id, { bytesProcessed: 0, incomplete: 'unknown' }, expect.any(AbortSignal))
    expect(billedCalls).toBe(2)

    // Without a billedGate configured, billed BigQuery kinds fail closed with zero scriptObjects execution.
    const noGate = createHarness([bq], { scriptObjects, billedGate: undefined })
    const noGateDoc = noGate.service.openDiff(modelLeft, modelRight)
    await flush()
    expect(noGate.service.view(noGateDoc)?.status).toBe('error')
    expect(billedCalls).toBe(2)

    // BigQuery routine header metadata (signature, returnType, language, determinism) is prepended above definition.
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

    // Swap during in-flight billedGate + billed script execution (BigQuery view + BigQuery table).
    const bq = bqConnection('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1', 'proj-a', 'analytics')
    let resolveGate!: (answer: { run: boolean }) => void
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
    const bqGate = vi.fn(() => new Promise<{ run: boolean }>(resolve => { resolveGate = resolve }))
    const bqHarness = createHarness([bq], { scriptObjects: bqScript, bigQueryProperties: bqProps, billedGate: bqGate })
    const bqDoc = bqHarness.service.openDiff(
      { connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a.analytics', ref: { kind: 'bqView', project: 'proj-a', dataset: 'analytics', name: 'v_orders' }, displayName: 'proj-a.analytics.v_orders' },
      { connectionId: bq.id, provider: 'bigquery', serverLabel: 'proj-a', database: 'proj-a.analytics', ref: { kind: 'bqTable', project: 'proj-a', dataset: 'analytics', name: 'orders' }, displayName: 'proj-a.analytics.orders' }
    )
    await flush()
    resolveGate({ run: true })
    await flush()
    bqHarness.service.swapSides(bqDoc)
    resolveBilled()
    await flush()
    const bqView = bqHarness.service.view(bqDoc)!
    expect(bqView.left.target.ref.kind).toBe('bqTable')
    expect(bqView.left.text).toBe('TABLE_DDL_BODY')
    expect(bqView.right.target.ref.kind).toBe('bqView')
    expect(bqView.right.text).toBe('VIEW_DDL_BODY')
  })

  it('strips scriptUseDatabase and includeHeaders when scripting so identical objects across databases compare as identical', async () => {
    const prod = sqlConnection('14141414-1414-4141-8141-141414141414', 'sql-prod', 'Sales')
    const dev = sqlConnection('15151515-1515-4151-8151-151515151515', 'sql-dev', 'Sales_Dev')
    let callIdx = 0
    // Realistic SMO-like mock that honors scriptUseDatabase and includeHeaders (with a per-second timestamp).
    const scriptObjects = vi.fn(async (req: { targets: readonly { database?: string }[]; options: ScriptingOptions }) => {
      callIdx++
      const db = req.targets[0]?.database ?? 'Sales'
      const parts: string[] = []
      if (req.options.scriptUseDatabase) parts.push(`USE [${db}]\nGO`)
      if (req.options.includeHeaders) parts.push(`/****** Object:  Table [dbo].[Orders]    Script Date: 2026-12-13 04:00:0${callIdx} ******/`)
      parts.push('CREATE TABLE [dbo].[Orders] ([Id] INT NOT NULL);\nGO\n')
      return { ok: true as const, value: { text: parts.join('\n'), database: db, warnings: [] } }
    })
    // Confirm default scripting options have both scriptUseDatabase and includeHeaders enabled.
    expect(defaultScriptingOptions.scriptUseDatabase).toBe(true)
    expect(defaultScriptingOptions.includeHeaders).toBe(true)

    const { service } = createHarness([prod, dev], { scriptObjects })
    const docId = service.openDiff(
      { connectionId: prod.id, provider: 'sqlserver', serverLabel: 'sql-prod', database: 'Sales', ref: { kind: 'table', database: 'Sales', schema: 'dbo', name: 'Orders' }, displayName: 'dbo.Orders' },
      { connectionId: dev.id, provider: 'sqlserver', serverLabel: 'sql-dev', database: 'Sales_Dev', ref: { kind: 'table', database: 'Sales_Dev', schema: 'dbo', name: 'Orders' }, displayName: 'dbo.Orders' }
    )
    await flush()

    expect(scriptObjects).toHaveBeenCalledTimes(2)
    for (const [req] of scriptObjects.mock.calls) {
      expect(req.options.scriptUseDatabase).toBe(false)
      expect(req.options.includeHeaders).toBe(false)
    }
    const diff = service.computeDiff(docId)
    expect(diff?.identical).toBe(true)
    expect(service.view(docId)?.left.text).not.toContain('USE [Sales]')
    expect(service.view(docId)?.left.text).not.toContain('Script Date:')
  })

  it('retains previous DDL and marks side stale on partial refresh failure, and blocks Copy Diff on error sides', async () => {
    const prod = sqlConnection('16161616-1616-4161-8161-161616161616', 'sql-prod', 'AppData')
    const dev = sqlConnection('17171717-1717-4171-8171-171717171717', 'sql-dev', 'AppData')
    let refreshAttempt = false
    const scriptObjects = vi.fn(async (req: { connectionId: string }) => {
      if (refreshAttempt && req.connectionId === prod.id) {
        return { ok: false as const, error: 'Timeout expired' }
      }
      return {
        ok: true as const,
        value: {
          text: req.connectionId === prod.id
            ? 'CREATE TABLE dbo.Orders (Id INT);\n'
            : refreshAttempt
              ? 'CREATE TABLE dbo.Orders (Id INT, Note NVARCHAR(50));\n'
              : 'CREATE TABLE dbo.Orders (Id INT);\n',
          database: 'AppData',
          warnings: []
        }
      }
    })
    const { service, api, notifications } = createHarness([prod, dev], { scriptObjects })
    const left: DiffObjectTarget = {
      connectionId: prod.id, provider: 'sqlserver', serverLabel: 'sql-prod', database: 'AppData',
      ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, displayName: 'dbo.Orders'
    }
    const right: DiffObjectTarget = {
      connectionId: dev.id, provider: 'sqlserver', serverLabel: 'sql-dev', database: 'AppData',
      ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, displayName: 'dbo.Orders'
    }

    const docId = service.openDiff(left, right)
    await flush()
    expect(service.computeDiff(docId)?.identical).toBe(true)

    // Partial refresh error: left times out while right succeeds -> left keeps its loaded DDL, marked stale.
    refreshAttempt = true
    await service.refresh(docId)
    const afterRefresh = service.view(docId)!
    expect(afterRefresh.status).toBe('ready')
    expect(afterRefresh.left.status).toBe('ready')
    expect(afterRefresh.left.stale).toBe(true)
    expect(afterRefresh.left.error).toBe('Timeout expired')
    expect(afterRefresh.left.text).toBe('CREATE TABLE dbo.Orders (Id INT);\n')
    expect(afterRefresh.right.status).toBe('ready')
    expect(afterRefresh.right.stale).toBeUndefined()
    expect(afterRefresh.right.text).toContain('Note NVARCHAR(50)')
    expect(notifications.getSnapshot().visible.some(n => n.severity === 'warning' && n.message.includes('Timeout expired'))).toBe(true)

    // Copy Diff diffs retained left vs new right (not a whole-object add from empty string).
    expect(await service.copyDiff(docId)).toBe(true)
    expect(api.writeClipboardText).toHaveBeenCalledWith(expect.stringContaining('-CREATE TABLE dbo.Orders (Id INT);'))

    // Initial load with one hard-error side: computeDiff returns undefined and copyDiff refuses to emit a false whole-object diff.
    api.writeClipboardText.mockClear()
    const initialErrDoc = service.openDiff(left, right)
    await flush()
    expect(service.view(initialErrDoc)?.status).toBe('ready')
    expect(service.view(initialErrDoc)?.left.status).toBe('error')
    expect(service.computeDiff(initialErrDoc)).toBeUndefined()
    expect(await service.copyDiff(initialErrDoc)).toBe(false)
    expect(api.writeClipboardText).not.toHaveBeenCalled()

    // copyDiff catches synchronous exceptions from computeDiff and surfaces an error toast instead of rejecting.
    notifications.clear()
    vi.spyOn(service, 'computeDiff').mockImplementationOnce(() => { throw new RangeError('Diff exploded') })
    expect(await service.copyDiff(docId)).toBe(false)
    expect(notifications.getSnapshot().visible.some(n => n.severity === 'error' && n.message.includes('Diff exploded'))).toBe(true)

    // Refresh where both previously-ready sides now return NOT_FOUND keeps loaded DDL and marks both sides stale (L1).
    scriptObjects.mockImplementation(async () => ({
      ok: true as const,
      value: { warnings: [], error: { code: 'NOT_FOUND' as const, message: 'Object was dropped.' } }
    }) as never)
    await service.refresh(docId)
    const afterMissing = service.view(docId)!
    expect(afterMissing.status).toBe('ready')
    expect(afterMissing.left.stale).toBe(true)
    expect(afterMissing.left.error).toContain('Object was dropped')
    expect(afterMissing.right.stale).toBe(true)
    expect(afterMissing.right.error).toContain('Object was dropped')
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

describe('Object diff layout', () => {
  it('shows its toolbar as icons in a narrow pane, and keeps the headers one height in both layouts', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toMatch(/\n\.object-diff-document \{ container: object-diff \/ inline-size;/)
    expect(css).toMatch(/\n@container object-diff \(max-width: 900px\) \{[^@]*\n {2}\.object-diff-wide \{ position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset\(50%\);/)
    // Only buttons whose words fold away get narrower: a job comparison's, in the same container, keep theirs.
    const narrow = css.match(/\n@container object-diff \(max-width: 900px\) \{([^@]*?)\n\}/)![1]
    expect(narrow).toContain('\n  .object-diff-toolbar .object-diff-btn { position: relative; padding: 0 4px; }')
    expect(narrow).not.toMatch(/\n\s*\.object-diff-btn\b/)
    expect(css).toMatch(/\n\.object-diff-headers\[data-layout="split"\] \{ grid-template-columns: minmax\(0, var\(--object-diff-left, calc\(\(100% - 30px\) \/ 2\)\)\) minmax\(0, 1fr\); \}/)
    // Two lines of 18 px and 2 px between them: 12 px of padding beside each other, 8 px in one column.
    expect(css).toMatch(/\n\.object-diff-headers\[data-layout="inline"\] \{ grid-template-columns: minmax\(0, 1fr\);[^}]*row-gap: 2px; padding: 4px /)
    expect(css).toMatch(/\n\.object-diff-side-header \{[^}]*gap: 2px;[^}]*padding: 6px /)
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

    const createdModels: Array<{
      value: string
      disposed: boolean
      getValue: ReturnType<typeof vi.fn>
      setValue: ReturnType<typeof vi.fn>
      dispose: ReturnType<typeof vi.fn>
      isDisposed: () => boolean
      updateOptions: ReturnType<typeof vi.fn>
    }> = []
    const teardownOrder: string[] = []
    const setModelCalls: unknown[] = []
    const createViewModel = vi.fn((_models: { original: unknown; modified: unknown }) => ({
      dispose: vi.fn(() => { teardownOrder.push('view.cancelDiff') })
    }))
    const updateOptions = vi.fn()
    const disposeDiffEditor = vi.fn(() => { teardownOrder.push('diff.dispose') })
    let diffUpdateCb: (() => void) | undefined
    const getLineChanges = vi.fn(() => [{ originalStartLineNumber: 1, originalEndLineNumber: 1, modifiedStartLineNumber: 1, modifiedEndLineNumber: 2 }])
    const modified = modifiedPane()
    let leftWidth = 560, laidOut: (() => void) | undefined
    const createDiffEditor = vi.fn(() => ({
      createViewModel,
      getModifiedEditor: () => modified.editor,
      getOriginalEditor: () => ({ updateOptions: vi.fn(), getLayoutInfo: () => ({ width: leftWidth }), onDidLayoutChange: (listener: () => void) => { laidOut = listener; return { dispose: vi.fn() } } }),
      setModel: vi.fn((model: unknown) => {
        setModelCalls.push(model)
        if (model === null) teardownOrder.push('diff.setModel(null)')
      }),
      updateOptions,
      getLineChanges,
      onDidUpdateDiff: vi.fn((cb: () => void) => { diffUpdateCb = cb; return { dispose: vi.fn() } }),
      dispose: disposeDiffEditor
    }))
    const createModel = vi.fn((initialValue: string) => {
      const m = {
        value: initialValue,
        disposed: false,
        getValue: vi.fn(() => m.value),
        setValue: vi.fn((next: string) => { m.value = next }),
        updateOptions: vi.fn(),
        isDisposed: () => m.disposed,
        dispose: vi.fn(() => {
          m.disposed = true
          teardownOrder.push('model.dispose')
        })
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
    expect(createDiffEditor).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ selectionClipboard: false, useInlineViewWhenSpaceIsLimited: false }))
    // Every action and the status sit in the scrolling strip, so a pane narrower than the icons still reaches them all.
    const strip = container.querySelector('.object-diff-toolbar[role="toolbar"] > .scroll-strip-viewport > .scroll-strip-content')!
    expect([strip.querySelectorAll('button').length, !!strip.querySelector('.object-diff-toolbar-status')]).toEqual([7, true])
    // Each header covers its own editor, also after the divider moves; inline, they are one header over the one editor.
    const headers = container.querySelector<HTMLElement>('.object-diff-headers')!
    const split = () => [headers.dataset.layout, headers.style.getPropertyValue('--object-diff-left')]
    expect(split()).toEqual(['split', '560px'])
    leftWidth = 310
    laidOut!()
    expect(split()).toEqual(['split', '310px'])
    // Inline is one toggle whose name and icon stay, so pressing it moves none of the buttons beside it.
    const inline = container.querySelector<HTMLButtonElement>('button[aria-label="Inline"]')!
    const face = inline.innerHTML
    expect([inline.textContent, inline.getAttribute('aria-pressed'), inline.className]).toEqual(['Inline', 'false', 'object-diff-btn'])
    await act(async () => { inline.click() })
    expect(headers.dataset.layout).toBe('inline')
    expect([inline.getAttribute('aria-label'), inline.innerHTML, inline.getAttribute('aria-pressed'), inline.className]).toEqual(['Inline', face, 'true', 'object-diff-btn object-diff-btn-active'])
    await act(async () => { inline.click() })
    expect(headers.dataset.layout).toBe('split')
    // The overview keeps its slider only while there is something to scroll.
    const pane = container.querySelector('.object-diff-monaco-host')!
    expect(pane.hasAttribute('data-fits')).toBe(true)
    modified.resize(20)
    expect(pane.hasAttribute('data-fits')).toBe(false)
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

    // A failed summary read must not break subsequent updates or prevent cleanup.
    const failure = new Error('summary unavailable')
    getLineChanges.mockImplementationOnce(() => { throw failure })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await act(async () => { diffUpdateCb?.() })
      expect(log).toHaveBeenCalledWith('Unexpected workbench error', failure)
    } finally {
      log.mockRestore()
    }

    // Trigger onDidUpdateDiff with empty line changes -> Identical pill.
    getLineChanges.mockReturnValueOnce([])
    await act(async () => { diffUpdateCb?.() })
    expect(container.textContent).toContain('Identical')

    // Swap updates the existing models in place (no model churn or Monaco deferred-disposal race)
    // and updates Monaco's ariaLabel to reflect the swapped side order.
    await act(async () => { fixture.objectDiff.swapSides(docId) })
    expect(createdModels).toHaveLength(2)
    expect(createdModels[0]!.disposed).toBe(false)
    expect(createdModels[1]!.disposed).toBe(false)
    expect(createdModels[0]!.value).toContain('Id BIGINT')
    expect(createdModels[1]!.value).toContain('CREATE TABLE dbo.T (Id INT);')
    expect(updateOptions).toHaveBeenLastCalledWith(expect.objectContaining({
      ariaLabel: 'Schema diff: dbo.T_stage vs dbo.T'
    }))

    expect(createViewModel).toHaveBeenCalledTimes(2)
    expect(createViewModel.mock.calls[0]![0].original).toBe(createdModels[0])
    expect(createViewModel.mock.calls[0]![0].modified).toBe(createdModels[1])
    const [initial, swapped] = createViewModel.mock.results.map(result => result.value)
    expect(setModelCalls).toEqual([initial, null, swapped])
    expect(initial.dispose).toHaveBeenCalledExactlyOnceWith()
    expect(swapped.dispose).not.toHaveBeenCalled()
    expect(teardownOrder.splice(0)).toEqual(['diff.setModel(null)', 'view.cancelDiff'])

    // Monaco cancels the pending diff when its view model is disposed. Both text models must still be live.
    await act(async () => {
      root?.unmount()
    })
    container.remove()

    expect(modified.listeners.size).toBe(0)
    expect(setModelCalls).toHaveLength(4)
    expect(setModelCalls[3]).toBeNull()
    expect(swapped.dispose).toHaveBeenCalledTimes(1)
    expect(createdModels[0]!.disposed).toBe(true)
    expect(createdModels[1]!.disposed).toBe(true)
    expect(disposeDiffEditor).toHaveBeenCalledTimes(1)
    expect(teardownOrder).toEqual(['diff.setModel(null)', 'diff.dispose', 'view.cancelDiff', 'model.dispose', 'model.dispose'])
  })

  it('renders scripting warnings, stale pill, and disables Copy Diff when a side is in error', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    fixture.api.push(readyBackend())
    const prod = { ...connectionInfo('prod-w'), server: 'sql-prod', database: 'AppData' }
    const stage = { ...connectionInfo('stage-w'), server: 'sql-stage', database: 'AppData' }
    fixture.connections.add(prod, { ...connectionOptions, server: 'sql-prod', database: 'AppData' })
    fixture.connections.add(stage, { ...connectionOptions, server: 'sql-stage', database: 'AppData' })

    const viewDefWarning = 'You do not have VIEW DEFINITION permission on dbo.Warned; parts you cannot see may be missing.'
    let failStage = false
    vi.mocked(fixture.api.scriptObjects).mockImplementation(async req => {
      if (req.connectionId === 'stage-w' && failStage) {
        return { ok: false, error: 'Stage timeout' }
      }
      return {
        ok: true,
        value: {
          text: req.connectionId === 'prod-w' ? 'CREATE TABLE dbo.Warned (Id INT);\n' : 'CREATE TABLE dbo.Warned (Id INT, X INT);\n',
          database: 'AppData',
          warnings: req.connectionId === 'prod-w' ? [viewDefWarning] : []
        }
      }
    })

    const docId = fixture.objectDiff.openDiff(
      { connectionId: 'prod-w', provider: 'sqlserver', serverLabel: 'sql-prod', database: 'AppData', ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Warned' }, displayName: 'dbo.Warned' },
      { connectionId: 'stage-w', provider: 'sqlserver', serverLabel: 'sql-stage', database: 'AppData', ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Warned' }, displayName: 'dbo.Warned' }
    )
    await flush()

    // Warning toast was emitted on load.
    expect(fixture.notifications.getSnapshot().visible.some(n => n.severity === 'warning' && n.message.includes('VIEW DEFINITION'))).toBe(true)

    const workbench = {
      ...fixture,
      monaco: {
        ...fixture.monaco,
        Uri: { parse: (s: string) => ({ toString: () => s }) },
        editor: {
          ...fixture.monaco.editor,
          createDiffEditor: vi.fn(() => ({
            getModifiedEditor: () => modifiedPane().editor,
            getOriginalEditor: () => ({ updateOptions: vi.fn(), getLayoutInfo: () => ({ width: 0 }), onDidLayoutChange: () => ({ dispose: vi.fn() }) }),
            createViewModel: vi.fn(() => ({ dispose: vi.fn() })),
            setModel: vi.fn(),
            updateOptions: vi.fn(),
            getLineChanges: vi.fn(() => []),
            onDidUpdateDiff: vi.fn(() => ({ dispose: vi.fn() })),
            dispose: vi.fn()
          })),
          createModel: vi.fn((initialValue: string) => {
            let value = initialValue
            return {
              getValue: () => value,
              setValue: (next: string) => { value = next },
              updateOptions: vi.fn(),
              isDisposed: () => false,
              dispose: vi.fn()
            }
          })
        }
      }
    }

    const container = document.createElement('div')
    document.body.append(container)
    let root: Root | undefined
    await act(async () => {
      root = createRoot(container)
      root.render(React.createElement(WorkbenchProvider, { workbench: workbench as never, children: React.createElement(ObjectDiffDocument, { documentId: docId }) }))
    })

    // Warning StatusPill renders in left SideMetadataHeader with full warning text in title.
    const leftHeader = container.querySelector('[data-diff-side="left"]')!
    const warningPill = [...leftHeader.querySelectorAll('[title]')].find(el => el.getAttribute('title')?.includes('VIEW DEFINITION'))
    expect(warningPill).toBeDefined()
    expect(warningPill?.textContent).toContain('Warning')

    // Partial refresh error renders Stale StatusPill on the retained side.
    failStage = true
    await act(async () => { await fixture.objectDiff.refresh(docId) })
    const rightHeader = container.querySelector('[data-diff-side="right"]')!
    const stalePill = [...rightHeader.querySelectorAll('[title]')].find(el => el.getAttribute('title')?.includes('Stage timeout'))
    expect(stalePill).toBeDefined()
    expect(stalePill?.textContent).toContain('Stale')

    // Initial load with an error side disables Copy Diff button.
    const errDocId = fixture.objectDiff.openDiff(
      { connectionId: 'prod-w', provider: 'sqlserver', serverLabel: 'sql-prod', database: 'AppData', ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Warned' }, displayName: 'dbo.Warned' },
      { connectionId: 'stage-w', provider: 'sqlserver', serverLabel: 'sql-stage', database: 'AppData', ref: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Warned' }, displayName: 'dbo.Warned' }
    )
    await flush()
    await act(async () => {
      root!.render(React.createElement(WorkbenchProvider, { workbench: workbench as never, children: React.createElement(ObjectDiffDocument, { documentId: errDocId }) }))
    })
    const copyBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Copy Diff"]')!
    expect(copyBtn.disabled).toBe(true)

    await act(async () => { root?.unmount() })
    container.remove()
  })

  it('routes explorer.compareWith for searchHit targets and wires billedGate & focus cleanly', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    fixture.api.push(readyBackend())
    const prod = { ...connectionInfo('prod-cmd'), server: 'sql-prod', database: 'Sales' }
    fixture.connections.add(prod, { ...connectionOptions, server: 'sql-prod', database: 'Sales' })

    const searchTarget = searchHitTarget(
      fixture.explorer,
      'prod-cmd',
      'search-1',
      0,
      {
        object: { kind: 'table', database: 'Sales', schema: 'dbo', name: 'Orders' },
        folder: 'tables',
        label: 'dbo.Orders'
      },
      false
    )
    const searchArgs = argsFor(searchTarget)
    expect(fixture.commands.isEnabled('explorer.compareWith', searchArgs)).toBe(true)
    expect(await fixture.commands.execute('explorer.compareWith', searchArgs, 'menu')).toBe(true)
    await flush()
    expect(fixture.quickInput.getSnapshot().visible).toBe(true)
    expect(fixture.quickInput.getSnapshot().title).toBe('Compare dbo.Orders (sql-prod) With…')

    // An Agent job has a comparison of its own: this one is off on it, wherever it is run from, and says which to use.
    const node = (kind: 'agentJob' | 'view', name: string) => argsFor({ kind: 'explorer', node: {
      id: 9, lost: false, engine: 'box', connectionId: 'prod-cmd', kind, label: name, ref: { type: 'object', object: { kind, name, ...kind === 'view' ? { database: 'Sales', schema: 'dbo' } : {} } }
    } as unknown as ExplorerMenuNode })
    // Both kinds can be scripted as CREATE, which is all the catalogue asks of the selection.
    const keys = fixture.explorer.context.getSnapshot()
    vi.spyOn(fixture.explorer.context, 'getSnapshot').mockReturnValue({ ...keys, explorerScriptCreate: 'enabled' })
    expect(fixture.commands.isEnabled('explorer.compareWith', node('view', 'Totals'))).toBe(true)
    expect(fixture.commands.isEnabled('explorer.compareWith', node('agentJob', 'Nightly'))).toBe(false)
    expect(fixture.commands.unavailableReason('explorer.compareWith', node('agentJob', 'Nightly'))).toBe('Choose Compare Job… to compare a SQL Server Agent job.')

    // Workbench fixture wires ObjectDiffService.billedGate -> bigQueryCost.beforeScript.
    const bqInfo = { ...connectionInfo('bq-cmd'), server: 'proj-prod', database: 'sales', providerId: 'bigquery' as const }
    fixture.connections.add(bqInfo, { provider: 'bigquery', project: 'proj-prod', dataset: 'sales', authentication: 'gcloud' })
    vi.mocked(fixture.api.scriptObjects).mockImplementation(async req => {
      if (req.estimateOnly) return { ok: true, value: { warnings: [], estimate: { bytesProcessed: 10 * 1024 * 1024 } } }
      return { ok: true, value: { text: 'CREATE TABLE ...;', database: 'sales', warnings: [] } }
    })
    fixture.objectDiff.openDiff(
      { connectionId: 'bq-cmd', provider: 'bigquery', serverLabel: 'proj-prod', database: 'proj-prod.sales', ref: { kind: 'bqTable', project: 'proj-prod', dataset: 'sales', name: 'orders' }, displayName: 'proj-prod.sales.orders' },
      { connectionId: 'bq-cmd', provider: 'bigquery', serverLabel: 'proj-prod', database: 'proj-prod.sales', ref: { kind: 'bqTable', project: 'proj-prod', dataset: 'sales', name: 'orders_2' }, displayName: 'proj-prod.sales.orders_2' }
    )
    await flush()
    expect(fixture.bigQueryCost.beforeScript).toHaveBeenCalledTimes(2)

    // ObjectDiffService.focus delegates to the injected focus callback.
    const focusSpy = vi.fn()
    const h = createHarness([sqlConnection('18181818-1818-4181-8181-181818181818', 'sql-a')], { focus: focusSpy })
    h.service.focus('diff-doc-1')
    expect(focusSpy).toHaveBeenCalledWith('diff-doc-1')
  })
})
