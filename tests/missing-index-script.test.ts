// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { planDocumentSchema, type PlanDocument as PlanDocModel } from '../src/shared/plans'
import {
  buildMissingIndexName,
  collectPlanMissingIndexes,
  formatMissingIndexImpact,
  generateMissingIndexBatchScript,
  generateMissingIndexScript,
  quoteSqlIdentifier,
  resolveMissingIndexBatchDatabase,
  sanitizeIndexNameSegment,
  stripControlChars,
  unquoteShowplanIdentifier,
  type PlanMissingIndex
} from '../src/renderer/src/plans/missing-index-script'
import { PlanProperties } from '../src/renderer/src/plans/PlanProperties'
import PlanViewer, { type PlanViewerProps } from '../src/renderer/src/plans/PlanViewer'
import PlanDocument from '../src/renderer/src/plans/PlanDocument'
import EstimatedPlans from '../src/renderer/src/plans/EstimatedPlans'
import ResultPlans from '../src/renderer/src/plans/ResultPlans'
import RetainedPlans from '../src/renderer/src/plans/RetainedPlans'
import { RetainedPlansService } from '../src/renderer/src/plans/RetainedPlansService'
import { PlanPreparationCache } from '../src/renderer/src/plans/preparation'
import { layoutPlans, type LayoutStatement } from '../src/renderer/src/plans/layout'
import type { PlanSource } from '../src/renderer/src/plans/sources'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { defaultSettings } from '../src/shared/settings/catalog'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { connectionInfo, workbenchFixture } from './fixtures/workbench'
import { descriptor } from './fixtures/results'
import { deferred } from './fixtures/documents'

const canvasMocks = vi.hoisted(() => ({
  observeViewer: undefined as ((visible: boolean) => void) | undefined,
  observeCanvas: undefined as ((visible: boolean) => void) | undefined
}))

vi.mock('../src/renderer/src/plans/PlanCanvas', () => ({
  PlanCanvas: class {
    select() {}
    preferences() {}
    setFilter() {}
    setLayout() {}
    update() {}
    colors() {}
    dispose() {}
    restoreCamera() {}
    openingTargetChanged() {}
  }
}))

vi.mock('../src/renderer/src/core/windows', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/renderer/src/core/windows')>()
  return {
    ...actual,
    observeIntersection: (element: Element, callback: (entries: { isIntersecting: boolean }[]) => void) => {
      const fn = (visible: boolean) => callback([{ isIntersecting: visible }])
      if (element.getAttribute('aria-label') === 'Query plan canvas') canvasMocks.observeCanvas = fn
      else canvasMocks.observeViewer = fn
      return { dispose() {} }
    }
  }
})

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

describe('missing-index-script generator', () => {
  it('unquotes Showplan XML [brackets] first and escapes ] as ]] without double-bracketing', () => {
    expect(unquoteShowplanIdentifier('[SalesDB]')).toBe('SalesDB')
    expect(unquoteShowplanIdentifier('[dbo]')).toBe('dbo')
    expect(unquoteShowplanIdentifier('[Order]]Details]')).toBe('Order]Details')
    expect(unquoteShowplanIdentifier('[Order]Date]')).toBe('Order]Date')
    expect(unquoteShowplanIdentifier('[[db]]]')).toBe('[db]')
    expect(quoteSqlIdentifier('Order]Date')).toBe('[Order]]Date]')
    expect(quoteSqlIdentifier('[db]')).toBe('[[db]]]')

    const generated = generateMissingIndexScript({
      database: '[SalesDB]',
      schema: '[dbo]',
      table: '[Order]]Details]',
      impact: 87.4234,
      columns: [
        { usage: 'INEQUALITY', name: '[Order]]Date]' },
        { usage: 'EQUALITY', name: '[CustomerId]' },
        { usage: 'INCLUDE', name: '[LineTotal]' }
      ]
    })

    expect(generated.database).toBe('SalesDB')
    expect(generated.schema).toBe('dbo')
    expect(generated.table).toBe('Order]Details')
    expect(generated.indexName).toMatch(/^[A-Za-z0-9_]+$/)
    expect(generated.sql).not.toContain('[[SalesDB]]]')
    expect(generated.sql).not.toContain('[[dbo]]]')
    expect(generated.sql).not.toMatch(/^\s*USE\s+/im)
    expect(generated.sql).toContain('-- Database: SalesDB')
    expect(generated.sql).toContain('-- Estimated Impact: 87.42%')
    expect(generated.sql).toContain('CREATE NONCLUSTERED INDEX [IX_Order_Details_CustomerId_Order_Date]')
    expect(generated.sql).toContain('ON [SalesDB].[dbo].[Order]]Details] ([CustomerId], [Order]]Date])')
    expect(generated.sql).toContain('INCLUDE ([LineTotal]);')
  })

  it.each([
    ['[Sales]]2026.Q1]', '', '[Sales]]2026.Q1]..[Orders]'],
    ['', '[dbo]', '[dbo].[Orders]'],
    ['', '', '[Orders]']
  ])('keeps the target unambiguous for database "%s" and schema "%s"', (database, schema, target) => {
    const script = generateMissingIndexScript({
      database, schema, table: '[Orders]', impact: 25, columns: [{ usage: 'EQUALITY', name: '[Id]' }]
    })
    expect(script.sql).toContain('ON ' + target + ' ([Id]);')
    expect(script.sql).not.toMatch(/^\s*USE\s+/im)
  })

  it('keeps unqualified entries in the plan database even when a sibling specifies a database', () => {
    const entries = [{ database: 'SalesDB' }, { database: '' }]
    expect(resolveMissingIndexBatchDatabase(entries, 'AnalyticsDB')).toBe('AnalyticsDB')
    expect(resolveMissingIndexBatchDatabase(entries.reverse(), 'AnalyticsDB')).toBe('AnalyticsDB')
    expect(resolveMissingIndexBatchDatabase(entries)).toBeUndefined()
  })

  it('orders EQUALITY before INEQUALITY, places INCLUDE separately, and avoids duplicate key/include columns', () => {
    const generated = generateMissingIndexScript({
      database: '[AppDB]',
      schema: '[sales]',
      table: '[Invoices]',
      impact: 42,
      columns: [
        { usage: 'INCLUDE', name: '[CustomerId]' },
        { usage: 'INCLUDE', name: '[Notes]' },
        { usage: 'INEQUALITY', name: '[CreatedAt]' },
        { usage: 'EQUALITY', name: '[TenantId]' },
        { usage: 'EQUALITY', name: '[CustomerId]' },
        { usage: 'INEQUALITY', name: '[CreatedAt]' },
        { usage: 'INCLUDE', name: '[Notes]' }
      ]
    })

    expect(generated.equalityColumns).toEqual(['TenantId', 'CustomerId'])
    expect(generated.inequalityColumns).toEqual(['CreatedAt'])
    expect(generated.includeColumns).toEqual(['Notes'])
    expect(generated.sql).toContain('ON [AppDB].[sales].[Invoices] ([TenantId], [CustomerId], [CreatedAt])\nINCLUDE ([Notes]);')
  })

  it('strips control characters including C1 and Bidi controls and sanitizes index names strictly to [A-Za-z0-9_]', () => {
    expect(stripControlChars('ab\r\ncd\t\0ef\u0085\u202e\u2028gh')).toBe('abcdefgh')
    expect(sanitizeIndexNameSegment('[Order\r\n -- Date!@# 2026]')).toBe('Order_Date_2026')

    const generated = generateMissingIndexScript({
      database: '[Bad\r\nUSE [master];\u202e\nDB]',
      schema: '[dbo\u0007\u009b]',
      table: '[My-Table\tName!]',
      impact: null,
      columns: [
        { usage: 'EQUALITY', name: '[[col]]]' },
        { usage: 'INEQUALITY', name: '[---]' }
      ]
    })

    expect(generated.indexName).toMatch(/^[A-Za-z0-9_]+$/)
    expect(generated.indexName).toBe('IX_My_TableName_col_Col')
    expect(generated.sql).not.toContain('\r')
    expect(generated.sql).toContain('-- Database: BadUSE [master];DB')
    expect(generated.sql).toContain('-- Estimated Impact: Unavailable')
    expect(generated.sql).not.toMatch(/^\s*USE\s+/im)
    expect(generated.sql).toContain('ON [BadUSE [master]];DB].[dbo].[My-TableName!] ([[col]]], [---]);')
  })

  it('truncates index names to <= 128 chars, trims trailing underscores before suffixes, and deduplicates deterministically with _2, _3', () => {
    const longTable = '[' + 'VeryLongTableNameSegment'.repeat(6) + ']'
    const longCol1 = '[' + 'ExtremelyLongEqualityColumn'.repeat(4) + ']'
    const longCol2 = '[' + 'ExtremelyLongInequalityColumn'.repeat(4) + ']'
    const baseItem: PlanMissingIndex = {
      database: '[DB]',
      schema: '[dbo]',
      table: longTable,
      impact: 55.5,
      columns: [
        { usage: 'EQUALITY', name: longCol1 },
        { usage: 'INEQUALITY', name: longCol2 }
      ]
    }
    // Construct a 128-char name whose char 126 is '_' so truncation before '_2' would double-underscore without trimming.
    const boundaryItem: PlanMissingIndex = {
      database: '[DB]',
      schema: '[dbo]',
      table: '[' + 'A'.repeat(122) + '_B' + ']',
      impact: 10,
      columns: [{ usage: 'EQUALITY', name: '[C]' }]
    }
    const batch = generateMissingIndexBatchScript([
      baseItem,
      baseItem,
      { ...baseItem, table: longTable.toLowerCase(), columns: [{ usage: 'EQUALITY', name: longCol1 }, { usage: 'INEQUALITY', name: longCol2 }, { usage: 'INCLUDE', name: '[Extra]' }] },
      boundaryItem,
      boundaryItem
    ])

    const names = [...batch.matchAll(/CREATE NONCLUSTERED INDEX \[([^\]]+)\]/g)].map(match => match[1])
    expect(names).toHaveLength(5)
    for (const name of names) {
      expect(name.length).toBeLessThanOrEqual(128)
      expect(name).toMatch(/^[A-Za-z0-9_]+$/)
    }
    expect(new Set(names.map(n => n.toLowerCase())).size).toBe(5)
    expect(names[1]).toMatch(/_2$/)
    expect(names[2]).toMatch(/_3$/)
    expect(names[4]).toMatch(/[^_]_2$/)
  })

  it('handles missing key columns and empty columns: [] without crashing or emitting empty ON ()', () => {
    const generated = generateMissingIndexScript({
      database: '',
      schema: '',
      table: '[Events]',
      impact: 0.0042,
      columns: [{ usage: 'INCLUDE', name: '[Payload]' }]
    })
    expect(formatMissingIndexImpact(0.0042)).toBe('0.0042%')
    expect(generated.sql).not.toContain('-- Database:')
    expect(generated.sql).toContain('ON [Events] (/* specify key column(s) */)')
    expect(generated.sql).toContain('INCLUDE ([Payload]);')

    const emptyCols = generateMissingIndexScript({
      database: '[SalesDB]',
      schema: '[dbo]',
      table: '[EmptyCols]',
      impact: 12,
      columns: []
    })
    expect(emptyCols.indexName).toBe('IX_EmptyCols')
    expect(emptyCols.sql).toContain('-- Warning: No EQUALITY or INEQUALITY key columns were specified in the execution plan.')
    expect(emptyCols.sql).toContain('ON [SalesDB].[dbo].[EmptyCols] (/* specify key column(s) */);')
  })

  it('collects and deduplicates missing index names across multiple plan statements', () => {
    const doc = planDocumentSchema.parse({
      version: '1.0',
      build: '16.0',
      notices: [],
      statements: [
        {
          id: 's1', type: 'SELECT', text: 'SELECT 1', estimatedCost: 1, warnings: [], nodes: [],
          diagnostics: {
            degreeOfParallelism: 1, memoryGrant: [], warnings: [], parameters: [],
            missingIndexes: [{ database: '[DB]', schema: '[dbo]', table: '[Orders]', impact: 40, columns: [{ usage: 'EQUALITY', name: '[CustomerId]' }] }]
          }
        },
        {
          id: 's2', type: 'SELECT', text: 'SELECT 2', estimatedCost: 1, warnings: [], nodes: [],
          diagnostics: {
            degreeOfParallelism: 1, memoryGrant: [], warnings: [], parameters: [],
            missingIndexes: [{ database: '[ArchiveDB]', schema: '[dbo]', table: '[Orders]', impact: 30, columns: [{ usage: 'EQUALITY', name: '[CustomerId]' }, { usage: 'INCLUDE', name: '[Total]' }] }]
          }
        }
      ]
    })
    const entries = collectPlanMissingIndexes(doc.statements)
    expect(entries.map(e => e.indexName)).toEqual(['IX_Orders_CustomerId', 'IX_Orders_CustomerId_2'])
    const batch = generateMissingIndexBatchScript(entries.map(entry => entry.missingIndex))
    expect(batch).toBe(entries.map(entry => entry.sql).join('\n\n'))
    expect(batch).toContain('ON [DB].[dbo].[Orders] ([CustomerId]);')
    expect(batch).toContain('ON [ArchiveDB].[dbo].[Orders] ([CustomerId])')
    expect(batch).not.toMatch(/^\s*USE\s+/im)
    expect(buildMissingIndexName(doc.statements[0].diagnostics!.missingIndexes[0])).toBe('IX_Orders_CustomerId')
  })
})

describe('PlanProperties & PlanViewer missing index UI actions and zero-shift popover', () => {
  let host: HTMLDivElement
  let root: Root
  const cleanups: (() => void)[] = []

  const makeModel = (missingIndexes: PlanMissingIndex[]): PlanDocModel => ({
    version: '1.0',
    build: '16.0',
    notices: [],
    statements: [{
      id: 'stmt-1',
      type: 'SELECT',
      text: 'SELECT * FROM dbo.Orders WHERE CustomerId = 1',
      estimatedCost: 1,
      warnings: [],
      nodes: [{
        id: 'n1', parentId: null, nodeId: '0', physicalOp: 'Clustered Index Scan', logicalOp: 'Clustered Index Scan',
        object: '[SalesDB].[dbo].[Orders]', estimatedRows: 100, estimatedCost: 1, actualRows: null, elapsedMs: null, cpuMs: null, executions: null,
        warnings: [], properties: []
      }],
      diagnostics: {
        degreeOfParallelism: 1,
        memoryGrant: [],
        warnings: [],
        parameters: [],
        missingIndexes
      }
    }]
  })

  const twoIndexes: PlanMissingIndex[] = [
    {
      database: '[SalesDB]', schema: '[dbo]', table: '[Orders]', impact: 85.25,
      columns: [
        { usage: 'EQUALITY', name: '[CustomerId]' },
        { usage: 'INEQUALITY', name: '[OrderDate]' },
        { usage: 'INCLUDE', name: '[TotalAmount]' }
      ]
    },
    {
      database: '[SalesDB]', schema: '[dbo]', table: '[Orders]', impact: 24.5,
      columns: [{ usage: 'EQUALITY', name: '[CustomerId]' }, { usage: 'INCLUDE', name: '[Status]' }]
    }
  ]

  const planEntry = {
    key: '1:1',
    number: 1,
    capturedPlan: true,
    descriptor: descriptor(1, { kind: 'executionPlan', generation: 1, batchNumber: 1, iteration: 1 }),
    handle: {
      getSnapshot: () => ({ state: 'ready' as const, rowsAvailable: 1 }),
      getCell: async () => ({ text: '<ShowPlanXML/>', isNull: false, truncated: false, error: false, formatted: false })
    }
  }

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    cleanups.splice(0).forEach(fn => fn())
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each([
    ['[SalesDB]', 'SalesDB'],
    ['[ArchiveDB]', 'master']
  ])('opens and copies single and batch scripts in PlanProperties with a second target in %s', async (secondDatabase, batchDatabase) => {
    const writeClipboardText = vi.fn(async (_text: string) => ({ ok: true as const, value: undefined }))
    Object.assign(window, { varia: { writeClipboardText } })
    const newQuery = vi.fn((_sql: string, _name?: string, _connectionId?: string | null, _database?: string, _unsaved?: boolean) => ({}))
    const focusActive = vi.fn()
    const notify = vi.fn()
    const workbench = {
      menuTargets: { register() {} },
      documents: { newQuery, focusActive },
      connections: { get: () => ({ id: 'conn-1', lost: undefined }) },
      notifications: { notify }
    } as unknown as Workbench

    const model = makeModel([twoIndexes[0], { ...twoIndexes[1], database: secondDatabase }])
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(PlanProperties, {
          statement: { ...model.statements[0], sourceKey: 's1' },
          node: model.statements[0].nodes[0],
          connectionId: 'conn-1',
          database: 'master'
        })
      }))
    })

    const button = (text: string, index = 0) => Array.from(host.querySelectorAll('button')).filter(b => b.textContent === text)[index]
    expect(button('Copy All')).toBeDefined()
    expect(button('Open All in Query')).toBeDefined()
    expect(button('Script Missing Index…', 0)).toBeDefined()
    expect(button('Copy Script', 0)).toBeDefined()
    expect(host.textContent).toContain('SalesDB.dbo.Orders')

    await act(async () => button('Copy Script', 0).click())
    expect(writeClipboardText).toHaveBeenCalledTimes(1)
    expect(writeClipboardText.mock.calls[0][0]).toContain('CREATE NONCLUSTERED INDEX [IX_Orders_CustomerId_OrderDate]')
    expect(writeClipboardText.mock.calls[0][0]).toContain('ON [SalesDB].[dbo].[Orders] ([CustomerId], [OrderDate])')
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'info', message: 'Missing index script copied to the clipboard.' }))

    await act(async () => button('Script Missing Index…', 0).click())
    expect(newQuery).toHaveBeenCalledWith(
      writeClipboardText.mock.calls[0][0],
      'IX_Orders_CustomerId_OrderDate.sql',
      'conn-1',
      'SalesDB',
      false
    )
    expect(focusActive).toHaveBeenCalledTimes(1)

    await act(async () => button('Copy All').click())
    expect(writeClipboardText).toHaveBeenCalledTimes(2)
    const copiedBatch = writeClipboardText.mock.calls[1][0]
    expect(copiedBatch).toContain('[IX_Orders_CustomerId]')
    expect(copiedBatch).toContain('ON [SalesDB].[dbo].[Orders] ([CustomerId], [OrderDate])')
    expect(copiedBatch).toContain('ON ' + secondDatabase + '.[dbo].[Orders] ([CustomerId])')
    expect(copiedBatch).not.toMatch(/^\s*USE\s+/im)
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'Copied 2 missing index scripts to the clipboard.' }))

    await act(async () => button('Open All in Query').click())
    expect(newQuery).toHaveBeenCalledTimes(2)
    expect(newQuery.mock.calls[1][0]).toBe(copiedBatch)
    expect(newQuery.mock.calls[1][1]).toBe('Missing Indexes.sql')
    expect(newQuery.mock.calls[1][2]).toBe('conn-1')
    expect(newQuery.mock.calls[1][3]).toBe(batchDatabase)
  })

  it('shows No key columns specified for empty columns: [] in PlanProperties and PlanViewer popover and moves focus into popover on open', async () => {
    const cache = new PlanPreparationCache()
    cleanups.push(() => cache.dispose())
    const emptyModel = makeModel([{ database: '[SalesDB]', schema: '[dbo]', table: '[NoCols]', impact: 15, columns: [] }])
    Object.assign(window, { varia: { parsePlan: vi.fn(async () => ({ ok: true, value: emptyModel })), writeClipboardText: vi.fn(async () => ({ ok: true as const, value: undefined })) } })
    vi.stubGlobal('Worker', class {
      onmessage?: (event: { data: unknown }) => void
      postMessage(data: { id: number; statements: LayoutStatement[] }) {
        queueMicrotask(() => this.onmessage?.({ data: { id: data.id, ok: true, layout: layoutPlans(data.statements) } }))
      }
      terminate() {}
    })

    const theme = { active: resolveBuiltin('dark') }
    const settings = { values: { ...defaultSettings, 'queryResults.plan.properties': true } }
    const workbench = {
      menuTargets: { register() {} },
      planPreparation: cache,
      theme: { getSnapshot: () => theme, subscribe: () => () => {} },
      settings: { getSnapshot: () => settings, subscribe: () => () => {}, toggle: vi.fn() },
      resultClient: { backendGeneration: 1, onGeneration: () => ({ dispose() {} }) }
    } as unknown as Workbench

    const source: PlanSource = { key: 'doc-empty', revision: 1, label: 'Plan', read: async () => '<ShowPlanXML/>' }
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(PlanViewer, {
          sources: [source],
          identity: 'viewer-empty-cols',
          scope: 'viewer-empty-cols',
          visible: true
        })
      }))
    })
    await act(async () => { canvasMocks.observeViewer?.(true); canvasMocks.observeCanvas?.(true) })
    expect(host.querySelector('.plan-properties-pane')?.textContent).toContain('No key columns specified')

    const chip = host.querySelector<HTMLButtonElement>('button.plan-missing-index-chip')!
    chip.focus()
    await act(async () => chip.click())
    const popover = document.body.querySelector<HTMLElement>('.state-chip-popover.plan-missing-index-popover')!
    expect(popover.textContent).toContain('No key columns specified')
    expect(popover.contains(document.activeElement)).toBe(true)
    const buttons = Array.from(popover.querySelectorAll('button'))
    expect(buttons.length).toBeGreaterThanOrEqual(3)
    expect(buttons.every(b => b.tabIndex >= 0)).toBe(true)

    await act(async () => {
      popover.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.activeElement).toBe(chip)
  })

  it('renders a zero-shift Missing Index (N) toolbar chip and .state-chip-popover in PlanViewer with Escape focus restoration', async () => {
    const cache = new PlanPreparationCache()
    cleanups.push(() => cache.dispose())
    const writeClipboardText = vi.fn(async (_text: string) => ({ ok: true as const, value: undefined }))
    const model = makeModel([twoIndexes[0], { ...twoIndexes[1], database: '[ArchiveDB]' }])
    Object.assign(window, { varia: { parsePlan: vi.fn(async () => ({ ok: true, value: model })), writeClipboardText } })
    vi.stubGlobal('Worker', class {
      onmessage?: (event: { data: unknown }) => void
      postMessage(data: { id: number; statements: LayoutStatement[] }) {
        queueMicrotask(() => this.onmessage?.({ data: { id: data.id, ok: true, layout: layoutPlans(data.statements) } }))
      }
      terminate() {}
    })

    const notify = vi.fn()
    const openQueryTab = vi.fn()
    const theme = { active: resolveBuiltin('dark') }
    const settings = { values: { ...defaultSettings } }
    const workbench = {
      menuTargets: { register() {} },
      planPreparation: cache,
      theme: { getSnapshot: () => theme, subscribe: () => () => {} },
      settings: { getSnapshot: () => settings, subscribe: () => () => {}, toggle: vi.fn() },
      resultClient: { backendGeneration: 1, onGeneration: () => ({ dispose() {} }) },
      notifications: { notify }
    } as unknown as Workbench

    const source: PlanSource = { key: 'doc-1', revision: 1, label: 'Plan', read: async () => '<ShowPlanXML/>' }
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(PlanViewer, {
          sources: [source],
          identity: 'viewer-missing-idx',
          scope: 'viewer-missing-idx',
          visible: true,
          connectionId: 'conn-42',
          database: 'master',
          openQueryTab
        } satisfies PlanViewerProps)
      }))
    })
    await act(async () => { canvasMocks.observeViewer?.(true); canvasMocks.observeCanvas?.(true) })

    const chip = host.querySelector<HTMLButtonElement>('button.plan-missing-index-chip')!
    expect(chip).not.toBeNull()
    expect(chip.textContent).toContain('Missing Index (2)')
    expect(chip.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.querySelector('.state-chip-popover.plan-missing-index-popover')).toBeNull()

    await act(async () => chip.click())
    const popover = document.body.querySelector<HTMLElement>('.state-chip-popover.plan-missing-index-popover')!
    expect(popover).not.toBeNull()
    expect(chip.getAttribute('aria-expanded')).toBe('true')
    expect(popover.textContent).toContain('SalesDB.dbo.Orders')
    expect(popover.textContent).toContain('Equality: CustomerId')
    expect(popover.textContent).toContain('Inequality: OrderDate')
    expect(popover.textContent).toContain('Include: TotalAmount')

    const action = (label: string) => Array.from(document.body.querySelectorAll<HTMLButtonElement>('.plan-missing-index-popover button')).find(b => b.textContent === label)!
    const copyBtn = action('Copy Script')
    await act(async () => copyBtn.click())
    expect(writeClipboardText.mock.calls[0][0]).toContain('ON [SalesDB].[dbo].[Orders]')
    copyBtn.focus()
    expect(document.activeElement).toBe(copyBtn)

    await act(async () => {
      popover.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.body.querySelector('.state-chip-popover.plan-missing-index-popover')).toBeNull()
    expect(document.activeElement).toBe(chip)

    await act(async () => chip.click())
    const openPopover = document.body.querySelector<HTMLElement>('.state-chip-popover.plan-missing-index-popover')!
    const scriptBtn = Array.from(openPopover.querySelectorAll('button')).find(b => b.textContent === 'Script Missing Index…')!
    await act(async () => scriptBtn.click())

    expect(openQueryTab).toHaveBeenCalledWith(
      writeClipboardText.mock.calls[0][0],
      { connectionId: 'conn-42', database: 'SalesDB', title: 'IX_Orders_CustomerId_OrderDate.sql' }
    )
    expect(document.body.querySelector('.state-chip-popover.plan-missing-index-popover')).toBeNull()

    await act(async () => chip.click())
    await act(async () => action('Copy All').click())
    const copiedBatch = writeClipboardText.mock.calls[1][0]
    expect(copiedBatch).toContain('ON [SalesDB].[dbo].[Orders]')
    expect(copiedBatch).toContain('ON [ArchiveDB].[dbo].[Orders]')
    expect(copiedBatch).not.toMatch(/^\s*USE\s+/im)
    await act(async () => action('Open All in Query').click())
    expect(openQueryTab).toHaveBeenLastCalledWith(copiedBatch, { connectionId: 'conn-42', database: 'master', title: 'Missing Indexes.sql' })
  })

  it('threads connectionId, database, and openQueryTab through PlanDocument, EstimatedPlans, ResultPlans, and RetainedPlans', async () => {
    const model = makeModel([twoIndexes[0]])
    Object.assign(window, { varia: { parsePlan: vi.fn(async () => ({ ok: true, value: model })) } })
    vi.stubGlobal('Worker', class {
      onmessage?: (event: { data: unknown }) => void
      postMessage(data: { id: number; statements: LayoutStatement[] }) {
        queueMicrotask(() => this.onmessage?.({ data: { id: data.id, ok: true, layout: layoutPlans(data.statements) } }))
      }
      terminate() {}
    })

    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const cache = new PlanPreparationCache()
    cleanups.push(() => cache.dispose())
    const retainedPlans = new RetainedPlansService()
    cleanups.push(() => retainedPlans.dispose())
    const darkTheme = { active: resolveBuiltin('dark') }
    const planWorkbench = {
      ...fixture,
      planPreparation: cache,
      retainedPlans,
      theme: { getSnapshot: () => darkTheme, subscribe: () => () => {} },
      resultClient: { backendGeneration: 1, onGeneration: () => ({ dispose() {} }) }
    } as unknown as Workbench
    fixture.connect({ ...connectionInfo('c-live'), server: 'prod-sql' })
    const queryTab = fixture.documents.create('Query.sql', 'SELECT 1', 'AnalyticsDB', 'c-live')

    const openSpy = vi.fn()
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: planWorkbench,
        children: createElement(EstimatedPlans, {
          state: { requestId: 'est-1', connectionId: 'c-live', mode: 'isolated', result: { database: 'AnalyticsDB', plans: [{ xml: '<ShowPlanXML/>', batchNumber: 1, iteration: 1 }] } },
          tabId: queryTab.id,
          visible: true,
          openQueryTab: openSpy
        })
      }))
    })
    await act(async () => { canvasMocks.observeViewer?.(true); canvasMocks.observeCanvas?.(true) })
    await act(async () => host.querySelector<HTMLButtonElement>('button.plan-missing-index-chip')!.click())
    const estScriptBtn = Array.from(document.body.querySelectorAll('.plan-missing-index-popover button')).find(b => b.textContent === 'Script Missing Index…') as HTMLButtonElement
    await act(async () => estScriptBtn.click())
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('CREATE NONCLUSTERED INDEX [IX_Orders_CustomerId_OrderDate]'),
      expect.objectContaining({ connectionId: 'c-live', database: 'SalesDB' })
    )

    openSpy.mockClear()
    await act(async () => { await fixture.queries.execute(queryTab.id) })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: planWorkbench,
        children: createElement(ResultPlans, {
          queryId: fixture.queries.getSnapshot()[queryTab.id].provenance!.queryId,
          tabId: queryTab.id,
          plans: [planEntry as never],
          visible: true,
          openQueryTab: openSpy
        })
      }))
    })
    await act(async () => { canvasMocks.observeViewer?.(true); canvasMocks.observeCanvas?.(true) })
    await act(async () => host.querySelector<HTMLButtonElement>('button.plan-missing-index-chip')!.click())
    const resScriptBtn = Array.from(document.body.querySelectorAll('.plan-missing-index-popover button')).find(b => b.textContent === 'Script Missing Index…') as HTMLButtonElement
    await act(async () => resScriptBtn.click())
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('CREATE NONCLUSTERED INDEX [IX_Orders_CustomerId_OrderDate]'),
      expect.objectContaining({ connectionId: 'c-live', database: 'SalesDB' })
    )

    await retainedPlans.capture(
      {
        executionId: 'ex-1', tabId: queryTab.id, name: 'Query.sql', connectionId: 'c-live', server: 'prod-sql',
        database: 'AnalyticsDB', sql: 'SELECT 1', startLine: 1, sqlScope: 'document', startedAt: 100,
        includeActualPlan: true, includeLivePlan: false
      },
      { status: 'completed', endedAt: 200, database: 'AnalyticsDB' },
      [{ key: '1:1:0', label: 'Plan 1', captureType: 'actual', batchNumber: 1, iteration: 1, read: async () => ({ text: '<ShowPlanXML/>' }) }]
    )
    openSpy.mockClear()
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: planWorkbench,
        children: createElement(RetainedPlans, { active: true, openQueryTab: openSpy })
      }))
    })
    await act(async () => { canvasMocks.observeViewer?.(true); canvasMocks.observeCanvas?.(true) })
    await act(async () => host.querySelector<HTMLButtonElement>('button.plan-missing-index-chip')!.click())
    const retScriptBtn = Array.from(document.body.querySelectorAll('.plan-missing-index-popover button')).find(b => b.textContent === 'Script Missing Index…') as HTMLButtonElement
    await act(async () => retScriptBtn.click())
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('CREATE NONCLUSTERED INDEX [IX_Orders_CustomerId_OrderDate]'),
      expect.objectContaining({ connectionId: 'c-live', database: 'SalesDB' })
    )

    // When the retained plan's connection is later disconnected, connectionId clears while database remains bound.
    openSpy.mockClear()
    await act(async () => { fixture.connections.remove('c-live') })
    await act(async () => host.querySelector<HTMLButtonElement>('button.plan-missing-index-chip')!.click())
    const retDisconnectedBtn = Array.from(document.body.querySelectorAll('.plan-missing-index-popover button')).find(b => b.textContent === 'Script Missing Index…') as HTMLButtonElement
    await act(async () => retDisconnectedBtn.click())
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('CREATE NONCLUSTERED INDEX [IX_Orders_CustomerId_OrderDate]'),
      expect.objectContaining({ connectionId: undefined, database: 'SalesDB' })
    )

    openSpy.mockClear()
    await act(async () => {
      const planDoc = fixture.documents.openText({ name: 'Saved.sqlplan', text: '<ShowPlanXML/>', kind: 'sqlplan' })
      root.render(createElement(WorkbenchProvider, {
        workbench: planWorkbench,
        children: createElement(PlanDocument, { documentId: planDoc.id, source: false, onSource: () => {}, openQueryTab: openSpy })
      }))
    })
    await act(async () => { canvasMocks.observeViewer?.(true); canvasMocks.observeCanvas?.(true) })
    await act(async () => host.querySelector<HTMLButtonElement>('button.plan-missing-index-chip')!.click())
    const docScriptBtn = Array.from(document.body.querySelectorAll('.plan-missing-index-popover button')).find(b => b.textContent === 'Script Missing Index…') as HTMLButtonElement
    await act(async () => docScriptBtn.click())
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('CREATE NONCLUSTERED INDEX [IX_Orders_CustomerId_OrderDate]'),
      expect.objectContaining({ connectionId: undefined, database: 'SalesDB' })
    )
  })

  function setupPlanConnections() {
    const model = makeModel([twoIndexes[0]])
    const parsePlan = vi.fn(async () => ({ ok: true, value: model }))
    Object.assign(window, { varia: { parsePlan } })
    vi.stubGlobal('Worker', class {
      onmessage?: (event: { data: unknown }) => void
      postMessage(data: { id: number; statements: LayoutStatement[] }) {
        queueMicrotask(() => this.onmessage?.({ data: { id: data.id, ok: true, layout: layoutPlans(data.statements) } }))
      }
      terminate() {}
    })

    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const cache = new PlanPreparationCache()
    cleanups.push(() => cache.dispose())
    const retainedPlans = new RetainedPlansService()
    cleanups.push(() => retainedPlans.dispose())
    const darkTheme = { active: resolveBuiltin('dark') }
    const planWorkbench = {
      ...fixture,
      planPreparation: cache,
      retainedPlans,
      theme: { getSnapshot: () => darkTheme, subscribe: () => () => {} },
      resultClient: { backendGeneration: 1, onGeneration: () => ({ dispose() {} }) }
    } as unknown as Workbench

    fixture.connect({ ...connectionInfo('c-orig'), server: 'orig-sql' })
    fixture.connect({ ...connectionInfo('c-other'), server: 'other-sql' })
    fixture.connect({ ...connectionInfo('c-bq'), providerId: 'bigquery', server: 'bq-proj' })
    const queryTab = fixture.documents.create('Query.sql', 'SELECT 1', 'AnalyticsDB', 'c-orig')

    return { fixture, planWorkbench, queryTab, parsePlan }
  }

  it('keeps the estimate target after switching servers and opens disconnected scripts without inheriting another live server', async () => {
    const { fixture, planWorkbench, queryTab, parsePlan } = setupPlanConnections()
    // The estimate has no explicit target database. Only its returned database is authoritative.
    parsePlan.mockResolvedValueOnce({ ok: true, value: makeModel([{ ...twoIndexes[0], database: '' }]) })
    fixture.api.estimatePlan.mockResolvedValueOnce({
      ok: true, value: { database: 'EstimateDB', plans: [{ xml: '<ShowPlanXML/>', batchNumber: 1, iteration: 1 }] }
    })
    await fixture.queries.estimate(queryTab.id)
    const state = fixture.queries.getSnapshot()[queryTab.id].estimated!
    expect(state.connectionId).toBe('c-orig')
    fixture.documents.update(queryTab.id, { connectionId: 'c-other', database: 'OtherDB' })
    const openScript = async () => {
      await act(async () => { fixture.documents.activate(queryTab.id) })
      expect(fixture.documents.active?.connectionId).toBe('c-other')
      await act(async () => { canvasMocks.observeViewer?.(true); canvasMocks.observeCanvas?.(true) })
      await act(async () => host.querySelector<HTMLButtonElement>('button.plan-missing-index-chip')!.click())
      const script = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.plan-missing-index-popover button'))
        .find(button => button.textContent === 'Script Missing Index…')!
      await act(async () => script.click())
      const tab = fixture.documents.active!
      expect(tab.name).toBe('IX_Orders_CustomerId_OrderDate.sql')
      return tab
    }

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: planWorkbench,
        children: createElement(EstimatedPlans, { state, tabId: queryTab.id, visible: true })
      }))
    })
    expect(await openScript()).toMatchObject({ connectionId: 'c-orig', database: 'EstimateDB' })
    await act(async () => { fixture.connections.remove('c-orig') })
    const disconnected = await openScript()
    expect(disconnected.connectionId).toBeUndefined()
    expect(disconnected.database).toBe('EstimateDB')

    await act(async () => {
      const planDoc = fixture.documents.openText({ name: 'Saved.sqlplan', text: '<ShowPlanXML/>', kind: 'sqlplan' })
      root.render(createElement(WorkbenchProvider, {
        workbench: planWorkbench,
        children: createElement(PlanDocument, { documentId: planDoc.id, source: false, onSource: () => {} })
      }))
    })
    const saved = await openScript()
    expect(saved.connectionId).toBeUndefined()
    expect(saved.database).toBe('SalesDB')
  })

  it('keeps a delayed actual plan disconnected while another run awaits safety checks or the origin is missing', async () => {
    const { fixture, planWorkbench, queryTab, parsePlan } = setupPlanConnections()
    await fixture.queries.execute(queryTab.id)
    const queryId = fixture.queries.getSnapshot()[queryTab.id].provenance!.queryId
    const parsed = deferred<Awaited<ReturnType<typeof parsePlan>>>()
    parsePlan.mockReturnValueOnce(parsed.promise)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: planWorkbench,
        children: createElement(ResultPlans, { queryId, tabId: queryTab.id, plans: [planEntry as never], visible: true })
      }))
    })
    await act(async () => { canvasMocks.observeViewer?.(true); canvasMocks.observeCanvas?.(true) })
    expect(parsePlan).toHaveBeenCalledOnce()
    // The new run has reserved the tab, but its safety gate leaves the prior results visible.
    const gate = deferred<{ allowed: false }>()
    fixture.queries.setSafetyGate(() => gate.promise)
    let run!: Promise<void>
    await act(async () => {
      fixture.documents.update(queryTab.id, { connectionId: 'c-other', database: 'OtherDB' })
      run = fixture.queries.execute(queryTab.id)
      parsed.resolve({ ok: true, value: makeModel([{ ...twoIndexes[0], database: '' }]) })
    })
    expect(fixture.queries.isGated(queryTab.id)).toBe(true)
    const open = async () => {
      await act(async () => { fixture.documents.activate(queryTab.id) })
      expect(fixture.documents.active?.connectionId).toBe('c-other')
      await act(async () => host.querySelector<HTMLButtonElement>('button.plan-missing-index-chip')!.click())
      const script = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.plan-missing-index-popover button'))
        .find(button => button.textContent === 'Script Missing Index…')!
      await act(async () => script.click())
      expect(fixture.documents.active?.name).toBe('IX_Orders_CustomerId_OrderDate.sql')
      return fixture.documents.active!
    }
    expect(await open()).toMatchObject({ connectionId: undefined, database: 'master' })
    await act(async () => { gate.resolve({ allowed: false }); await run })
    expect(await open()).toMatchObject({ connectionId: 'c-orig', database: 'AnalyticsDB' })
    await act(async () => { fixture.queries.forget(queryTab.id) })
    expect(await open()).toMatchObject({ connectionId: undefined, database: 'master' })
  })

  it('never falls back across provenance connections, never binds lost/disconnecting/BigQuery connections, and clears dead PlanDocument connections', async () => {
    const { fixture, planWorkbench, queryTab } = setupPlanConnections()
    // Record provenance for q-switch on c-orig, then move the tab to c-other and remove c-orig.
    const provenanceSnap = { [queryTab.id]: { provenance: { queryId: 'q-switch', connectionId: 'c-orig', generation: 1, database: 'AnalyticsDB' } } }
    const provenanceStore = {
      getSnapshot: () => provenanceSnap,
      subscribe: () => () => {}
    }
    const switchedWorkbench = { ...planWorkbench, queries: provenanceStore } as unknown as Workbench
    fixture.documents.update(queryTab.id, { connectionId: 'c-other' })
    fixture.connections.remove('c-orig')

    const openSpy = vi.fn()
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: switchedWorkbench,
        children: createElement(ResultPlans, {
          queryId: 'q-switch',
          tabId: queryTab.id,
          plans: [planEntry as never],
          visible: true,
          openQueryTab: openSpy
        })
      }))
    })
    await act(async () => { canvasMocks.observeViewer?.(true); canvasMocks.observeCanvas?.(true) })
    await act(async () => host.querySelector<HTMLButtonElement>('button.plan-missing-index-chip')!.click())
    await act(async () => (Array.from(document.body.querySelectorAll('.plan-missing-index-popover button')).find(b => b.textContent === 'Script Missing Index…') as HTMLButtonElement).click())
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ connectionId: undefined, database: 'SalesDB' })
    )

    // BigQuery connection must never bind to T-SQL missing-index script tabs.
    openSpy.mockClear()
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: planWorkbench,
        children: createElement(PlanViewer, {
          sources: [{ key: 'bq-plan', revision: 1, label: 'Plan', read: async () => '<ShowPlanXML/>' }],
          identity: 'viewer-bq',
          scope: 'viewer-bq',
          visible: true,
          connectionId: 'c-bq',
          database: 'dataset1',
          openQueryTab: openSpy
        })
      }))
    })
    await act(async () => { canvasMocks.observeViewer?.(true); canvasMocks.observeCanvas?.(true) })
    await act(async () => host.querySelector<HTMLButtonElement>('button.plan-missing-index-chip')!.click())
    await act(async () => (Array.from(document.body.querySelectorAll('.plan-missing-index-popover button')).find(b => b.textContent === 'Script Missing Index…') as HTMLButtonElement).click())
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ connectionId: undefined, database: 'SalesDB' })
    )

    // PlanDocument with a lost/disconnected connectionId must not bind to that dead connection.
    openSpy.mockClear()
    const planDoc = fixture.documents.openText({ name: 'Attached.sqlplan', text: '<ShowPlanXML/>', kind: 'sqlplan' })
    fixture.documents.update(planDoc.id, { connectionId: 'c-other', database: 'AnalyticsDB' })
    fixture.connections.markLostBefore(2)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: planWorkbench,
        children: createElement(PlanDocument, { documentId: planDoc.id, source: false, onSource: () => {}, openQueryTab: openSpy })
      }))
    })
    await act(async () => { canvasMocks.observeViewer?.(true); canvasMocks.observeCanvas?.(true) })
    await act(async () => host.querySelector<HTMLButtonElement>('button.plan-missing-index-chip')!.click())
    await act(async () => (Array.from(document.body.querySelectorAll('.plan-missing-index-popover button')).find(b => b.textContent === 'Script Missing Index…') as HTMLButtonElement).click())
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ connectionId: undefined, database: 'SalesDB' })
    )
  })
})
