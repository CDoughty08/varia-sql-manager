// @vitest-environment happy-dom
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Application, CanvasTextMetrics, Container, GraphicsContext } from 'pixi.js'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { documentKinds } from '../src/shared/contracts'
import { documentMaxChars } from '../src/shared/files/session'
import {
  deadlockGraphSchema,
  deadlockLimits,
  deadlocksGetRequestSchema,
  deadlocksGetResultSchema,
  deadlocksListRequestSchema,
  deadlocksListResultSchema,
  type DeadlocksGetResult,
  type DeadlocksListResult
} from '../src/shared/deadlocks/schema'
import {
  formatDeadlockSummary,
  isDeadlockXml,
  parseDeadlockXml,
  summarizeDeadlockGraph
} from '../src/shared/deadlocks/parser'
import { methodPolicies } from '../src/shared/ipc/methods'
import { requestSchemas, resultSchemas } from '../src/main/validation'
import { fileKinds, saveFileSchema, SqlFileStore } from '../src/main/sql-files'
import { droppedFileExtensions } from '../src/main/launch-files'
import { recoveryWriteSchema } from '../src/main/recovery-store'
import { layoutDeadlockGraph } from '../src/renderer/src/deadlocks/layout'
import { contrast, hexColor } from '../src/shared/theme/color'
import { DeadlockCanvas, deadlockCanvasColors } from '../src/renderer/src/deadlocks/DeadlockCanvas'
import { PixiCanvasHost } from '../src/renderer/src/core/pixi-canvas'
import { fit, viewport } from '../src/renderer/src/plans/geometry'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import DeadlockDocument from '../src/renderer/src/deadlocks/DeadlockDocument'
import { DeadlockService } from '../src/renderer/src/deadlocks/DeadlockService'
import DeadlockViewer from '../src/renderer/src/deadlocks/DeadlockViewer'
import type { ConnectionService } from '../src/renderer/src/services/connections'
import type { DocumentService } from '../src/renderer/src/services/documents'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { stylesheetRules } from './fixtures/css-rules'
import { workbenchFixture } from './fixtures/workbench'

const sampleDeadlockXml = `<deadlock-list>
  <deadlock victim="process1a">
    <victim-list>
      <victimProcess id="process1a" />
    </victim-list>
    <process-list>
      <process id="process1a" taskpriority="0" logused="2048" waitresource="KEY: 7:72057594043105280 (a1b2c3)" waittime="1420" ownerId="1001" transactionname="user_transaction" lasttranstarted="2026-12-13T10:15:01.100" lockMode="U" status="suspended" spid="54" ecid="0" priority="0" trancount="2" clientapp="OrderService" hostname="APP-WEST-01" hostpid="4210" loginname="app_orders" isolationlevel="read committed (2)" currentdb="7" currentdbname="SalesDb">
        <executionStack>
          <frame procname="SalesDb.dbo.usp_ReserveStock" line="28" stmtstart="410" stmtend="780">UPDATE dbo.Inventory SET Qty = Qty - 1 WHERE SkuId = @SkuId;</frame>
          <frame procname="adhoc" line="1">EXEC dbo.usp_ReserveStock @OrderId = 9001;</frame>
        </executionStack>
        <inputbuf>EXEC dbo.usp_ReserveStock @OrderId = 9001;</inputbuf>
      </process>
      <process id="process2b" taskpriority="0" logused="4096" waitresource="KEY: 7:72057594043170816 (d4e5f6)" waittime="980" ownerId="1002" transactionname="nightly_reconcile" lasttranstarted="2026-12-13T10:15:00.800" lockMode="X" status="suspended" spid="61" ecid="0" priority="0" trancount="1" clientapp="ReconcileJob" hostname="BATCH-02" hostpid="8812" loginname="svc_batch" isolationlevel="serializable (4)" currentdb="7" currentdbname="SalesDb">
        <executionStack>
          <frame procname="SalesDb.dbo.usp_ReconcileOrders" line="19">UPDATE dbo.Orders SET Status = 'Settled' WHERE OrderId = @Id;</frame>
        </executionStack>
        <inputbuf>EXEC dbo.usp_ReconcileOrders @BatchId = 44;</inputbuf>
      </process>
    </process-list>
    <resource-list>
      <keylock hobtid="72057594043105280" dbid="7" objectname="SalesDb.dbo.Inventory" indexname="PK_Inventory" id="lock1" mode="X">
        <owner-list>
          <owner id="process2b" mode="X" />
        </owner-list>
        <waiter-list>
          <waiter id="process1a" mode="U" requestType="wait" />
        </waiter-list>
      </keylock>
      <keylock hobtid="72057594043170816" dbid="7" objectname="SalesDb.dbo.Orders" indexname="PK_Orders" id="lock2" mode="X">
        <owner-list>
          <owner id="process1a" mode="X" />
        </owner-list>
        <waiter-list>
          <waiter id="process2b" mode="X" requestType="convert" />
        </waiter-list>
      </keylock>
    </resource-list>
  </deadlock>
</deadlock-list>`

describe('deadlock XML parser & XXE hardening', () => {
  it('parses standard .xdl <deadlock-list> XML with victims, stacks, input buffers, resources, and edges', () => {
    expect(isDeadlockXml(sampleDeadlockXml)).toBe(true)
    const result = parseDeadlockXml(sampleDeadlockXml)
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const { graph } = result
    expect(graph.victimIds).toEqual(['process1a'])
    expect(graph.processes).toHaveLength(2)
    expect(graph.processes[0]).toMatchObject({
      id: 'process1a',
      spid: 54,
      isVictim: true,
      loginName: 'app_orders',
      hostName: 'APP-WEST-01',
      clientApp: 'OrderService',
      waitTimeMs: 1420,
      isolationLevel: 'read committed (2)',
      transactionName: 'user_transaction',
      currentDbName: 'SalesDb',
      inputBuffer: 'EXEC dbo.usp_ReserveStock @OrderId = 9001;'
    })
    expect(graph.processes[0].frames).toHaveLength(2)
    expect(graph.processes[0].frames[0]).toMatchObject({
      procName: 'SalesDb.dbo.usp_ReserveStock',
      line: 28
    })
    expect(graph.processes[1].isVictim).toBe(false)
    expect(graph.resources).toHaveLength(2)
    expect(graph.resources[0]).toMatchObject({
      kind: 'keylock',
      objectName: 'SalesDb.dbo.Inventory',
      indexName: 'PK_Inventory',
      displayName: 'SalesDb.dbo.Inventory (PK_Inventory)'
    })
    expect(graph.edges).toHaveLength(4)
    expect(graph.edges.filter(e => e.kind === 'owner')).toHaveLength(2)
    expect(graph.edges.filter(e => e.kind === 'waiter')).toHaveLength(2)

    expect(summarizeDeadlockGraph(graph)).toContain('SPID 54 (victim) vs SPID 61')
    const summary = formatDeadlockSummary(graph, '2026-12-13T10:15:01Z')
    expect(summary).toContain('# Deadlock Graph Summary')
    expect(summary).toContain('SPID 54 [VICTIM]')
    expect(summary).toContain('WAITS (U / wait)')
  })

  it('unwraps Extended Events <event name="xml_deadlock_report"> envelopes cleanly', () => {
    const xeXml = `<event name="xml_deadlock_report" timestamp="2026-12-13T10:15:01.500Z"><data name="xml_report"><value>${sampleDeadlockXml}</value></data></event>`
    const parsed = parseDeadlockXml(xeXml)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.graph.processes).toHaveLength(2)
      expect(parsed.graph.resources).toHaveLength(2)
    }
  })

  it('strictly prohibits DOCTYPE and ENTITY declarations (XXE / Billion Laughs) and enforces size/depth caps', () => {
    const xxe = `<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><deadlock><process-list><process id="p1"><inputbuf>&xxe;</inputbuf></process></process-list></deadlock>`
    expect(isDeadlockXml(xxe)).toBe(false)
    const r1 = parseDeadlockXml(xxe)
    expect(r1.ok).toBe(false)
    if (!r1.ok) expect(r1.error).toMatch(/DOCTYPE|entity/i)

    const billionLaughs = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]><deadlock/>`
    expect(parseDeadlockXml(billionLaughs).ok).toBe(false)

    const deep = '<a>'.repeat(deadlockLimits.maxDepth + 10) + '<deadlock/>' + '</a>'.repeat(deadlockLimits.maxDepth + 10)
    const rDeep = parseDeadlockXml(deep)
    expect(rDeep.ok).toBe(false)
    if (!rDeep.ok) expect(rDeep.error).toMatch(/depth/i)

    const huge = '<deadlock>' + ' '.repeat(deadlockLimits.xmlChars + 10) + '</deadlock>'
    const rHuge = parseDeadlockXml(huge)
    expect(rHuge.ok).toBe(false)
    if (!rHuge.ok) expect(rHuge.error).toMatch(/limit/i)

    expect(parseDeadlockXml('<not-a-deadlock/>').ok).toBe(false)
    expect(parseDeadlockXml('<deadlock><unclosed>').ok).toBe(false)
  })
})

describe('deadlock graph layout geometry', () => {
  it('lays out classic 2-process ring and multi-process bipartite graphs with finite bounds', () => {
    const parsed = parseDeadlockXml(sampleDeadlockXml)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const layout = layoutDeadlockGraph(parsed.graph)
    expect(layout.nodes).toHaveLength(4)
    expect(layout.processes.map(p => p.title)).toEqual(['SPID 54', 'SPID 61'])
    expect(layout.edges).toHaveLength(4)
    expect(layout.bounds.width).toBeGreaterThan(500)
    expect(layout.bounds.height).toBeGreaterThan(200)
    // Victim process placed on left, survivor on right, resources in middle column.
    const victim = layout.nodes.find(n => n.id === 'process1a')!
    const survivor = layout.nodes.find(n => n.id === 'process2b')!
    const res0 = layout.nodes.find(n => n.id === 'res-0')!
    expect(victim.x).toBeLessThan(res0.x)
    expect(res0.x).toBeLessThan(survivor.x)
  })

  it('fits a 24-process intra-query parallelism graph completely and centered inside a 950x600 viewport', () => {
    const n = 24
    const processes = Array.from({ length: n }, (_, i) => ({
      id: `proc${i}`,
      spid: 50 + i,
      ecid: i,
      isVictim: i === 0,
      frames: []
    }))
    const resources = Array.from({ length: n }, (_, i) => ({
      id: `res-${i}`,
      kind: 'exchangelock' as const,
      rawKind: 'exchangeEvent',
      displayName: `Exchange Node ${i}`
    }))
    const edges = Array.from({ length: n }, (_, i) => ([
      { id: `e-own-${i}`, kind: 'owner' as const, processId: `proc${i}`, resourceId: `res-${i}`, mode: 'X' },
      { id: `e-wait-${i}`, kind: 'waiter' as const, processId: `proc${(i + 1) % n}`, resourceId: `res-${i}`, mode: 'S' }
    ])).flat()
    const graph = { victimIds: ['proc0'], processes, resources, edges, notices: [] }
    const layout = layoutDeadlockGraph(graph)

    const root = document.createElement('div')
    Object.defineProperty(root, 'clientWidth', { value: 950, configurable: true })
    Object.defineProperty(root, 'clientHeight', { value: 600, configurable: true })
    document.body.append(root)

    const canvas = new DeadlockCanvas({
      root,
      graph,
      layout,
      colors: deadlockCanvasColors(resolveBuiltin('dark').colors),
      select: () => {},
      cameraChanged: () => {},
      failed: () => {}
    })
    try {
      canvas.fit()
      const cam = canvas.getCamera()
      // The layout's bounds have the margin around the cards.
      const expected = fit(layout.bounds, 950, 600, 0)
      expect(cam.scale).toBeCloseTo(expected.scale, 6)
      expect(cam.scale).toBeLessThan(0.15)

      const view = viewport(cam, 950, 600)
      for (const node of layout.nodes) {
        expect(node.x).toBeGreaterThanOrEqual(view.x - 1)
        expect(node.x + node.width).toBeLessThanOrEqual(view.x + view.width + 1)
        expect(node.y).toBeGreaterThanOrEqual(view.y - 1)
        expect(node.y + node.height).toBeLessThanOrEqual(view.y + view.height + 1)
      }

      const centerX = (layout.bounds.x + layout.bounds.width / 2) * cam.scale + cam.x
      const centerY = (layout.bounds.y + layout.bounds.height / 2) * cam.scale + cam.y
      expect(centerX).toBeCloseTo(950 / 2, 1)
      expect(centerY).toBeCloseTo(600 / 2, 1)
    } finally {
      canvas.dispose()
      root.remove()
    }
  })
})

describe('.xdl file wiring, recovery, and RPC contracts', () => {
  let tempDir: string | undefined
  afterEach(async () => {
    if (tempDir) { await rm(tempDir, { recursive: true, force: true }); tempDir = undefined }
  })

  it('registers .xdl across documentKinds, documentMaxChars, fileKinds, droppedFileExtensions, saveFileSchema, and recoveryWriteSchema', () => {
    expect(documentKinds).toContain('xdl')
    expect(documentMaxChars.xdl).toBe(deadlockLimits.xmlChars)
    expect(fileKinds.xdl.filters.map(f => f.extensions)).toEqual([['xdl'], ['xml']])
    expect(droppedFileExtensions.has('.xdl')).toBe(true)
    expect(saveFileSchema.safeParse({ name: 'graph.xdl', content: sampleDeadlockXml, saveAs: true, kind: 'xdl' }).success).toBe(true)
    expect(recoveryWriteSchema.safeParse({
      id: crypto.randomUUID(),
      name: 'graph.xdl',
      kind: 'xdl',
      eol: 'lf',
      text: sampleDeadlockXml
    }).success).toBe(true)
  })

  it('reads .xdl and deadlock .xml files via SqlFileStore with kind="xdl"', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'varia-xdl-'))
    const xdlPath = join(tempDir, 'capture.xdl')
    const xmlPath = join(tempDir, 'exported.xml')
    await writeFile(xdlPath, sampleDeadlockXml, 'utf8')
    await writeFile(xmlPath, sampleDeadlockXml, 'utf8')
    const store = new SqlFileStore()
    expect(await store.read(xdlPath)).toMatchObject({ kind: 'xdl', content: sampleDeadlockXml })
    expect(await store.read(xmlPath)).toMatchObject({ kind: 'xdl', content: sampleDeadlockXml })
  })

  it('wires deadlocks.list and deadlocks.get on SQL Server live lane with strict schemas', () => {
    expect(methodPolicies['deadlocks.list']).toEqual({ kind: 'unary', lane: 'live', deadlineMs: 20_000 })
    expect(methodPolicies['deadlocks.get']).toEqual({ kind: 'unary', lane: 'live', deadlineMs: 20_000 })
    expect(Object.keys(requestSchemas)).toEqual(expect.arrayContaining(['deadlocks.list', 'deadlocks.get']))
    expect(Object.keys(resultSchemas)).toEqual(expect.arrayContaining(['deadlocks.list', 'deadlocks.get']))

    const reqId = crypto.randomUUID()
    const connId = crypto.randomUUID()
    expect(deadlocksListRequestSchema.safeParse({ requestId: reqId, connectionId: connId, limit: 25 }).success).toBe(true)
    expect(deadlocksListRequestSchema.safeParse({ requestId: reqId, connectionId: connId, limit: 100 }).success).toBe(false)
    expect(deadlocksGetRequestSchema.safeParse({ requestId: reqId, connectionId: connId, deadlockId: 'xel:8192:abcd' }).success).toBe(true)
    expect(deadlocksGetRequestSchema.safeParse({ requestId: reqId, connectionId: connId, deadlockId: 'bad\nid' }).success).toBe(false)
    expect(deadlocksListResultSchema.safeParse({ state: 'unsupported', entries: [], note: 'Azure SQL DB', elapsedMs: 1 }).success).toBe(true)
    expect(deadlocksListResultSchema.safeParse({ state: 'ok', entries: [], sourceUsed: 'both', truncated: true, ringBufferTruncated: true, coverageLost: false, elapsedMs: 5 }).success).toBe(true)
    expect(deadlocksListResultSchema.safeParse({ state: 'ok', entries: [], sourceUsed: 'ring_buffer', truncated: true, ringBufferTruncated: true, coverageLost: true, elapsedMs: 5 }).success).toBe(true)
    expect(deadlocksGetResultSchema.safeParse({ state: 'notFound', deadlockId: 'rb:123', elapsedMs: 1 }).success).toBe(true)
  })
})

describe('DeadlockViewer UI rendering', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('renders victim/survivor chips, process inspector SQL, execution stack, Lock Matrix, and Copy Summary / Open XML actions', async () => {
    const parsed = parseDeadlockXml(sampleDeadlockXml)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const fixture = workbenchFixture()
    const writeClipboardText = vi.fn(async () => ({ ok: true as const, value: undefined }))
    ;(window as unknown as { varia: unknown }).varia = { writeClipboardText }
    const onOpenXml = vi.fn()

    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(
        createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children:
          createElement(DeadlockViewer, {
            graph: parsed.graph,
            timestampUtc: '2026-12-13T10:15:01Z',
            sourceLabel: '.xdl file',
            onOpenXml
          })
        })
      )
    })

    expect(container.textContent).toContain('1 Victim')
    expect(container.querySelector('.deadlock-toolbar-summary')?.textContent).toContain('.xdl file')
    expect(container.textContent).toContain('2 Processes')
    expect(container.textContent).toContain('2 Resources')
    expect(container.textContent).toContain('SPID 54')
    expect(container.textContent).toContain('VICTIM')
    expect(container.textContent).toContain('EXEC dbo.usp_ReserveStock @OrderId = 9001;')
    expect(container.textContent).toContain('SalesDb.dbo.usp_ReserveStock')
    // One badge for the victim, wherever it is named: a red pill with its icon.
    const victims = () => [...container.querySelectorAll('.status-pill')].filter(pill => pill.textContent === 'VICTIM')
    expect(victims().length).toBeGreaterThan(1)
    const everyVictimIsCritical = () => expect(victims().every(pill => pill.getAttribute('data-tone') === 'critical' && pill.querySelector('.codicon-error'))).toBe(true)
    everyVictimIsCritical()

    // A resource's owners and waiters, and the cards shown without WebGL, say which process is the victim.
    const pillOf = (row: Element) => { const pill = [...row.querySelectorAll('.status-pill')].find(item => /^(VICTIM|SURVIVOR)$/.test(item.textContent!)); return pill && [pill.textContent, pill.getAttribute('data-tone')] }
    await act(async () => { [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(chip => chip.textContent?.includes('Inventory'))!.click() })
    const named = [...container.querySelectorAll('.deadlock-edge-link')].map(row => [row.querySelector('.deadlock-edge-target')!.textContent!.includes('SPID 54'), pillOf(row)])
    expect(named).toHaveLength(2)
    expect(named).toEqual(expect.arrayContaining([[true, ['VICTIM', 'critical']], [false, undefined]]))
    everyVictimIsCritical()
    await act(async () => { await vi.waitFor(() => expect(container.querySelector('.deadlock-fallback')).not.toBeNull()) })
    const cards = [...container.querySelectorAll('.deadlock-fallback-card')].flatMap(card => { const pill = pillOf(card); return pill ? [[card.querySelector('strong')!.textContent!.includes('SPID 54'), ...pill]] : [] })
    expect(cards).toHaveLength(2)
    expect(cards).toEqual(expect.arrayContaining([[true, 'VICTIM', 'critical'], [false, 'SURVIVOR', expect.not.stringMatching('critical')]]))

    // Switch to Lock Matrix tab
    const matrixTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Lock Matrix'))!
    expect(matrixTab.textContent).toMatch(/^Lock Matrix \d+$/)
    await act(async () => { matrixTab.click() })
    expect(container.querySelector('.deadlock-matrix')).not.toBeNull()
    expect(container.querySelector('.deadlock-matrix .status-pill[data-tone="critical"]')).not.toBeNull()
    everyVictimIsCritical()
    expect(container.textContent).toContain('SalesDb.dbo.Inventory (PK_Inventory)')

    // Click Open XML and Copy Summary
    const openXmlBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Open XML'))!
    const copyBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Copy Summary'))!
    await act(async () => {
      openXmlBtn.click()
      copyBtn.click()
    })
    expect(onOpenXml).toHaveBeenCalledTimes(1)
    expect(writeClipboardText).toHaveBeenCalledWith(expect.stringContaining('# Deadlock Graph Summary'))

    // L1: Roving tabIndex on role="option" buttons (listbox container itself has no tabIndex)
    const listbox = container.querySelector('[role="listbox"]')!
    expect(listbox.getAttribute('tabindex')).toBeNull()
    const options = [...listbox.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    expect(options.filter(o => o.tabIndex === 0)).toHaveLength(1)
    expect(options.filter(o => o.tabIndex === -1)).toHaveLength(options.length - 1)

    await act(async () => { root.unmount() })
    fixture.dispose()
  })

  it('distinguishes parallel workers on chips, cards, the lock matrix and the copied summary', async () => {
    const parsed = parseDeadlockXml(sampleDeadlockXml.replace('spid="61" ecid="0"', 'spid="54" ecid="2"'))
    if (!parsed.ok) throw new Error('The parallel sample did not parse.')
    const titles = ['SPID 54 (ECID 0)', 'SPID 54 (ECID 2)']
    expect(layoutDeadlockGraph(parsed.graph).processes.map(p => p.title)).toEqual(titles)
    expect(summarizeDeadlockGraph(parsed.graph)).toContain(titles.join(' (victim) vs '))
    const summary = formatDeadlockSummary(parsed.graph)
    for (const title of titles) expect(summary.split('## Lock Matrix')[1]).toContain(title)
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const fixture = workbenchFixture(), container = document.createElement('div'), root = createRoot(container)
    document.body.append(container)
    try {
      await act(async () => root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench,
        children: createElement(DeadlockViewer, { graph: parsed.graph }) })))
      const labels = (selector: string) => [...container.querySelectorAll(selector)].map(el => el.textContent)
      expect(labels('.deadlock-node-chip-label').slice(0, 2)).toEqual(titles)
      await vi.waitFor(() => expect(labels('.deadlock-fallback-card strong').slice(0, 2)).toEqual(titles))
      const matrix = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent?.includes('Lock Matrix'))!
      await act(async () => { matrix.click() })
      for (const title of titles) expect(container.querySelector('.deadlock-inspector-body')?.textContent).toContain(title)
    } finally {
      await act(async () => root.unmount())
      container.remove()
      fixture.dispose()
    }
  })

  it('keeps its notices behind a chip in the toolbar', async () => {
    const parsed = parseDeadlockXml(sampleDeadlockXml)
    if (!parsed.ok) throw new Error('The sample did not parse.')
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const fixture = workbenchFixture(), container = document.createElement('div'), root = createRoot(container), notice = 'Showing the first of 3 deadlocks.'
    document.body.append(container)
    try {
      await act(async () => root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench,
        children: createElement(DeadlockViewer, { graph: { ...parsed.graph, notices: [notice] } }) })))
      const chip = container.querySelector<HTMLButtonElement>('.deadlock-toolbar > .scroll-strip-end button[aria-label="1 Deadlock Notice"]')!
      expect(chip.dataset.tone).toBe('info')
      expect(document.body.textContent).not.toContain(notice)
      await act(async () => chip.click())
      expect(document.querySelector('[aria-label="Deadlock notices"]')?.textContent).toBe(notice)
      // Part of the deadlock is missing from the graph: a warning, not a remark.
      const process = /<process [\s\S]*?<\/process>/.exec(sampleDeadlockXml)![0]
      const capped = parseDeadlockXml(sampleDeadlockXml.replace(process, Array.from({ length: deadlockLimits.maxProcesses + 1 }, (_, index) => process.replace(/ id="[^"]*"/, ` id="many${index}"`)).join('')))
      if (!capped.ok) throw new Error('The capped sample did not parse.')
      expect(capped.graph.notices).toEqual([expect.stringContaining('Process list capped')])
      await act(async () => root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench,
        children: createElement(DeadlockViewer, { graph: capped.graph }) })))
      expect(container.querySelector<HTMLElement>('.deadlock-toolbar button[aria-label="1 Deadlock Notice, warning"]')?.dataset.tone).toBe('warning')
    } finally { await act(async () => root.unmount()); fixture.dispose() }
  })

  it('L3: DeadlockDocument checks model.getValueLength() and skips getValue() when showing XML source or oversized files', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const getValue = vi.fn(() => sampleDeadlockXml)
    const getValueLength = vi.fn(() => deadlockLimits.xmlChars + 10)
    const fakeModel = {
      getVersionId: () => 1,
      getValue,
      getValueLength,
      onDidChangeContent: () => ({ dispose: () => {} })
    }
    const fixture = workbenchFixture()
    vi.spyOn(fixture.documents, 'getModel').mockReturnValue(fakeModel as never)
    vi.spyOn(fixture.documents, 'isFilling').mockReturnValue(false)
    const measured: string[] = []
    vi.spyOn(fixture.documents, 'editorOf').mockReturnValue({ resetLineWidthCaches: () => measured.push('reset'), layout: () => measured.push('layout') } as never)
    const onSource = vi.fn()

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const show = (place: string) => act(async () => {
      root.render(
        createElement(WorkbenchProvider, {
          workbench: fixture as unknown as Workbench,
          children: createElement(DeadlockDocument, { documentId: 'doc-1', place, source: true, onSource })
        })
      )
    })
    await show('left')
    // The editor was hidden behind the graph, where a one-line report's width reads as 0.
    expect(measured).toEqual(['reset', 'layout'])
    // Another editor group shows it in an editor of its own.
    await show('right')
    expect(measured).toEqual(['reset', 'layout', 'reset', 'layout'])
    expect(getValueLength).toHaveBeenCalled()
    expect(getValue).not.toHaveBeenCalled()

    await act(async () => { root.unmount() })
    fixture.dispose()
  })
})

describe('Round 1 review regressions (H3, H4, M2, M5)', () => {
  it('M2 & H4: skips <action>/non-xml_report <data>, blocks nested entity-escaped <event>, drops whitespace edge ids, and bounds integers', () => {
    const withActionAndBadIds = `<event name="xml_deadlock_report" timestamp="2026-12-13T10:15:01Z">
      <action name="tsql_stack"><value><frames><frame /></frames></value></action>
      <data name="other"><value>&lt;foo/&gt;</value></data>
      <data name="xml_report"><value><deadlock>
        <process-list>
          <process id="p1" spid="99999" ecid="-1" priority="5000" waittime="-5" trancount="-1" currentdb="-2">
            <executionStack><frame procname="dbo.p" line="-1" stmtstart="-2" stmtend="-3">SELECT 1;</frame></executionStack>
          </process>
        </process-list>
        <resource-list>
          <keylock dbid="-7" objectname="dbo.T" mode="X">
            <owner-list><owner id="   " mode="X" /><owner id="p1" mode="X" /></owner-list>
            <waiter-list><waiter id="  " mode="U" /></waiter-list>
          </keylock>
        </resource-list>
      </deadlock></value></data>
    </event>`
    const res = parseDeadlockXml(withActionAndBadIds)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.graph.processes[0].spid).toBeUndefined()
    expect(res.graph.processes[0].priority).toBeUndefined()
    expect(res.graph.processes[0].waitTimeMs).toBeUndefined()
    expect(res.graph.processes[0].frames[0].line).toBeUndefined()
    expect(res.graph.resources[0].dbId).toBeUndefined()
    expect(res.graph.edges).toHaveLength(1)
    expect(res.graph.edges[0].processId).toBe('p1')
    expect(deadlockGraphSchema.safeParse(res.graph).success).toBe(true)

    // Nested entity-escaped <event> must not unwrap recursively
    const doubleWrapped = `<event name="xml_deadlock_report"><data name="xml_report"><value>&lt;event name="xml_deadlock_report"&gt;&lt;data name="xml_report"&gt;&lt;value&gt;&lt;deadlock/&gt;&lt;/value&gt;&lt;/data&gt;&lt;/event&gt;</value></data></event>`
    const nested = parseDeadlockXml(doubleWrapped)
    expect(nested.ok).toBe(false)
  })

  it('H3 & M5: DeadlockService splits list/get in-flight tracking, cancels pending get before cache hits, prunes cache on refresh, and cancels on disconnect', async () => {
    const parsed = parseDeadlockXml(sampleDeadlockXml)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    let connList: Array<{ id: string; server: string; displayName?: string; lost?: boolean }> = [{ id: 'c1', server: 'SQL1' }]
    const connListeners = new Set<() => void>()
    const fakeConnections = {
      getSnapshot: () => connList,
      subscribe: (fn: () => void) => { connListeners.add(fn); return () => connListeners.delete(fn) }
    } as unknown as ConnectionService

    const fakeDocs = {
      registerProvider: () => ({ dispose: () => {} }),
      openCustom: () => ({ id: 'tab-1' }),
      activate: () => {}
    } as unknown as DocumentService

    const cancelled: string[] = []
    let resolveFirstGet: ((v: { ok: true; value: DeadlocksGetResult }) => void) | undefined
    let listCall = 0
    const fakeApi = {
      cancelActivity: vi.fn(async (ids: readonly string[]) => { cancelled.push(...ids); return { ok: true as const, value: undefined } }),
      deadlocksList: vi.fn(async () => {
        listCall++
        const value: DeadlocksListResult = listCall === 1
          ? {
            state: 'ok',
            elapsedMs: 5,
            sourceUsed: 'xel',
            entries: [
              { id: 'xel:100:aaaa', timestampUtc: '2026-12-13T10:15:01Z', source: 'xel', processCount: 2, resourceCount: 2, summary: 'A' },
              { id: 'xel:200:bbbb', timestampUtc: '2026-12-13T10:14:00Z', source: 'xel', processCount: 2, resourceCount: 2, summary: 'B' }
            ]
          }
          : {
            state: 'ok',
            elapsedMs: 5,
            sourceUsed: 'xel',
            entries: [
              { id: 'xel:300:cccc', timestampUtc: '2026-12-13T10:20:00Z', source: 'xel', processCount: 2, resourceCount: 2, summary: 'C' }
            ]
          }
        return { ok: true as const, value }
      }),
      deadlocksGet: vi.fn(async (req: { deadlockId: string }) => {
        if (req.deadlockId === 'xel:200:bbbb') {
          return await new Promise<{ ok: true; value: DeadlocksGetResult }>(resolve => { resolveFirstGet = resolve })
        }
        return {
          ok: true as const,
          value: {
            state: 'present' as const,
            deadlockId: req.deadlockId,
            source: 'xel' as const,
            xml: sampleDeadlockXml,
            xmlBytes: sampleDeadlockXml.length,
            graph: parsed.graph,
            elapsedMs: 2
          }
        }
      })
    }

    const service = new DeadlockService(fakeDocs, fakeConnections, fakeApi as never, undefined, () => undefined)
    const tabId = service.open('c1')
    // Wait for initial refresh + auto-select of xel:100:aaaa to complete and populate cache
    await vi.waitFor(() => expect(service.get(tabId)?.detail?.result?.deadlockId).toBe('xel:100:aaaa'))
    expect(service.get(tabId)?.loading).toBe(false)

    // Start slow select(B), then immediately select cached A: B's in-flight get MUST be cancelled BEFORE cache hit!
    const slowB = service.select(tabId, 'xel:200:bbbb')
    await service.select(tabId, 'xel:100:aaaa')
    expect(cancelled.length).toBe(1)
    expect(service.get(tabId)?.selectedId).toBe('xel:100:aaaa')
    expect(service.get(tabId)?.detail?.result?.deadlockId).toBe('xel:100:aaaa')

    // Now resolve the stale B response: it MUST NOT overwrite selected A!
    resolveFirstGet?.({
      ok: true,
      value: { state: 'present', deadlockId: 'xel:200:bbbb', source: 'xel', xml: sampleDeadlockXml, graph: parsed.graph, elapsedMs: 50 }
    })
    await slowB
    expect(service.get(tabId)?.selectedId).toBe('xel:100:aaaa')
    expect(service.get(tabId)?.detail?.result?.deadlockId).toBe('xel:100:aaaa')

    // Second refresh drops xel:100:aaaa and xel:200:bbbb from entries -> prunes cache; selecting xel:100:aaaa later must refetch
    await service.refresh(tabId)
    await vi.waitFor(() => expect(service.get(tabId)?.detail?.result?.deadlockId).toBe('xel:300:cccc'))
    const getCallsBefore = fakeApi.deadlocksGet.mock.calls.length
    await service.select(tabId, 'xel:100:aaaa')
    expect(fakeApi.deadlocksGet.mock.calls.length).toBe(getCallsBefore + 1)

    // Disconnect while a get is in-flight cancels it and clears detail.loading
    const slowDisconnect = service.select(tabId, 'xel:200:bbbb')
    expect(service.get(tabId)?.detail?.loading).toBe(true)
    connList = [{ id: 'c1', server: 'SQL1', lost: true }]
    for (const fn of connListeners) fn()
    expect(service.get(tabId)?.detail?.loading).toBe(false)
    expect(cancelled.length).toBe(2)
    resolveFirstGet?.({ ok: true, value: { state: 'notFound', deadlockId: 'xel:200:bbbb', elapsedMs: 1 } })
    await slowDisconnect

    service.dispose()
  })

  it('Round 2 M2: disconnecting during initial deadlocks.list sets error instead of showing empty state', async () => {
    let connList: Array<{ id: string; server: string; lost?: boolean }> = [{ id: 'c1', server: 'SQL1' }]
    const connListeners = new Set<() => void>()
    const fakeConnections = {
      getSnapshot: () => connList,
      subscribe: (fn: () => void) => { connListeners.add(fn); return () => connListeners.delete(fn) }
    } as unknown as ConnectionService
    const fakeDocs = {
      registerProvider: () => ({ dispose: () => {} }),
      openCustom: () => ({ id: 'tab-1' }),
      activate: () => {}
    } as unknown as DocumentService

    let resolveList: ((v: { ok: true; value: DeadlocksListResult }) => void) | undefined
    const fakeApi = {
      cancelActivity: vi.fn(async () => ({ ok: true as const, value: undefined })),
      deadlocksList: vi.fn(async () => await new Promise<{ ok: true; value: DeadlocksListResult }>(resolve => { resolveList = resolve })),
      deadlocksGet: vi.fn()
    }

    const service = new DeadlockService(fakeDocs, fakeConnections, fakeApi as never, undefined, () => undefined)
    const tabId = service.open('c1')
    expect(service.get(tabId)?.loading).toBe(true)

    connList = [{ id: 'c1', server: 'SQL1', lost: true }]
    for (const fn of connListeners) fn()

    expect(service.get(tabId)?.loading).toBe(false)
    expect(service.get(tabId)?.error).toBe('Connection closed.')
    resolveList?.({ ok: true, value: { state: 'empty', entries: [], elapsedMs: 1 } })
    service.dispose()
  })

  it('Round 2 H3 & M1 & L1: DeadlockViewer mounts canvas after empty->non-empty transition, preserves shared selection across graph swaps, and navigates chips in visual order', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const parsedA = parseDeadlockXml(sampleDeadlockXml)
    expect(parsedA.ok).toBe(true)
    if (!parsedA.ok) return
    const parsedB = parseDeadlockXml(sampleDeadlockXml.replace('SPID', 'SPID2').replace('SalesDb.dbo.Inventory', 'SalesDb.dbo.Ledger'))
    expect(parsedB.ok).toBe(true)
    if (!parsedB.ok) return

    const emptyGraph = { victimIds: [], processes: [], resources: [], edges: [], notices: [] }
    const fixture = workbenchFixture()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)

    // Start empty: renders EmptyState (neither canvas host nor WebGL fallback)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(DeadlockViewer, { graph: emptyGraph }) }))
    })
    expect(container.querySelector('.deadlock-canvas-host')).toBeNull()
    expect(container.querySelector('.deadlock-fallback')).toBeNull()

    // Transition empty -> non-empty: canvas lifecycle effect runs (in headless happy-dom, Pixi init triggers fallback cleanly)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(DeadlockViewer, { graph: parsedA.graph }) }))
    })
    expect(container.querySelector('.deadlock-canvas-host, .deadlock-fallback')).not.toBeNull()

    // Select res-0 chip, then swap graph to parsedB (which also has res-0): selection remains on res-0
    const resChip = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(b => b.textContent?.includes('Inventory'))!
    await act(async () => { resChip.click() })
    expect(resChip.getAttribute('aria-selected')).toBe('true')

    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(DeadlockViewer, { graph: parsedB.graph }) }))
    })
    const ledgerChip = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(b => b.textContent?.includes('Ledger'))!
    expect(ledgerChip.getAttribute('aria-selected')).toBe('true')
    expect(container.querySelector('.deadlock-inspector')?.textContent).toContain('SalesDb.dbo.Ledger')

    // ArrowRight from first option steps to second rendered option (visual chip order)
    const options = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    await act(async () => { options[0].click() })
    await act(async () => {
      options[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(options[1].getAttribute('aria-selected')).toBe('true')

    await act(async () => { root.unmount() })
    fixture.dispose()
  })

  it('reports multi-deadlock <deadlock-list> count via notice and parses any requested index', () => {
    const multiXml = `<deadlock-list>
      <deadlock><victim-list><victimProcess id="p1"/></victim-list><process-list><process id="p1" spid="51"/><process id="p2" spid="91"/></process-list><resource-list/></deadlock>
      <deadlock><victim-list><victimProcess id="p3"/></victim-list><process-list><process id="p3" spid="62"/><process id="p4" spid="92"/></process-list><resource-list/></deadlock>
      <deadlock><victim-list><victimProcess id="p5"/></victim-list><process-list><process id="p5" spid="73"/></process-list><resource-list/></deadlock>
    </deadlock-list>`

    const first = parseDeadlockXml(multiXml)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.deadlockCount).toBe(3)
    expect(first.deadlockIndex).toBe(0)
    expect(first.graph.processes.map(p => p.spid)).toEqual([51, 91])
    expect(first.graph.truncated).toBeUndefined()
    expect(first.graph.notices.some(n => n.includes('3 deadlocks') && n.includes('first'))).toBe(true)

    const second = parseDeadlockXml(multiXml, 1)
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.deadlockCount).toBe(3)
    expect(second.deadlockIndex).toBe(1)
    expect(second.graph.processes.map(p => p.spid)).toEqual([62, 92])
    expect(second.graph.notices.some(n => n.includes('3 deadlocks') && n.includes('2 of 3'))).toBe(true)

    const third = parseDeadlockXml(multiXml, 99)
    expect(third.ok).toBe(true)
    if (!third.ok) return
    expect(third.deadlockIndex).toBe(2)
    expect(third.graph.processes.map(p => p.spid)).toEqual([73])
  })

  it('parses an 800-deadlock <deadlock-list> with >20,000 total elements across siblings while enforcing the 20k cap per selected deadlock and XXE across all siblings', () => {
    // Each <deadlock> has ~25 elements (deadlock, victim-list, victimProcess, process-list, 2x process + executionStack + 3 frames + inputbuf, resource-list, keylock, owner-list, owner, waiter-list, waiter = ~19 elements -> add 6 frames => 25 elements).
    // 800 * 25 = 20,000+ elements total, ~0.95M chars (well under 4 MiB character cap).
    const parts: string[] = ['<deadlock-list>']
    for (let i = 0; i < 800; i++) {
      parts.push(
        `<deadlock><victim-list><victimProcess id="p${i}a"/></victim-list>` +
        `<process-list>` +
        `<process id="p${i}a" spid="${1000 + i}" loginname="u${i}"><executionStack>` +
        `<frame line="1">SELECT ${i};</frame><frame line="2">SELECT ${i};</frame><frame line="3">SELECT ${i};</frame>` +
        `<frame line="4">SELECT ${i};</frame><frame line="5">SELECT ${i};</frame><frame line="6">SELECT ${i};</frame>` +
        `<frame line="7">SELECT ${i};</frame><frame line="8">SELECT ${i};</frame>` +
        `</executionStack><inputbuf>EXEC dbo.p${i};</inputbuf></process>` +
        `<process id="p${i}b" spid="${2000 + i}"><executionStack><frame line="1">UPDATE t SET x=${i};</frame></executionStack><inputbuf>UPDATE t SET x=${i};</inputbuf></process>` +
        `</process-list>` +
        `<resource-list><keylock objectname="dbo.T${i}" mode="X"><owner-list><owner id="p${i}b" mode="X"/></owner-list><waiter-list><waiter id="p${i}a" mode="U"/></waiter-list></keylock></resource-list>` +
        `</deadlock>`
      )
    }
    parts.push('</deadlock-list>')
    const xml = parts.join('')
    expect(xml.length).toBeLessThan(deadlockLimits.xmlChars)

    const first = parseDeadlockXml(xml, 0)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.deadlockCount).toBe(800)
    expect(first.deadlockIndex).toBe(0)
    expect(first.graph.processes[0].spid).toBe(1000)

    const last = parseDeadlockXml(xml, 799)
    expect(last.ok).toBe(true)
    if (!last.ok) return
    expect(last.deadlockCount).toBe(800)
    expect(last.deadlockIndex).toBe(799)
    expect(last.graph.processes[0].spid).toBe(1799)

    const clamped = parseDeadlockXml(xml, 9999)
    expect(clamped.ok).toBe(true)
    if (!clamped.ok) return
    expect(clamped.deadlockCount).toBe(800)
    expect(clamped.deadlockIndex).toBe(799)
    expect(clamped.graph.processes[0].spid).toBe(1799)

    // Single deadlock exceeding 20,000 elements is still rejected.
    const overSingle = `<deadlock-list><deadlock><process-list><process id="p1"><executionStack>${'<frame/>'.repeat(deadlockLimits.maxElements + 5)}</executionStack></process></process-list><resource-list/></deadlock></deadlock-list>`
    const overRes = parseDeadlockXml(overSingle, 0)
    expect(overRes.ok).toBe(false)
    if (!overRes.ok) expect(overRes.error).toMatch(/20,000-element/i)

    // XXE inside a skipped sibling is still rejected.
    const xxeSibling = `<deadlock-list><deadlock><process-list><process id="p1" spid="51"/></process-list><resource-list/></deadlock><deadlock><!ENTITY bad "x"/><process-list/></deadlock></deadlock-list>`
    expect(parseDeadlockXml(xxeSibling, 0).ok).toBe(false)
  })

  it('scopes <deadlock-list> spans per element so a preceding decoy <deadlock-list> never contaminates the real xml_report list', () => {
    const twoListsXml = `<event name="xml_deadlock_report" timestamp="2026-12-13T10:00:00Z">
      <data name="other"><value><deadlock-list>
        <deadlock><process-list><process id="decoy1" spid="11"/></process-list><resource-list/></deadlock>
        <deadlock><process-list><process id="decoy2" spid="12"/></process-list><resource-list/></deadlock>
      </deadlock-list></value></data>
      <data name="xml_report"><value><deadlock-list>
        <deadlock><victim-list><victimProcess id="real1"/></victim-list><process-list><process id="real1" spid="101"/></process-list><resource-list/></deadlock>
        <deadlock><victim-list><victimProcess id="real2"/></victim-list><process-list><process id="real2" spid="102"/></process-list><resource-list/></deadlock>
        <deadlock><victim-list><victimProcess id="real3"/></victim-list><process-list><process id="real3" spid="103"/></process-list><resource-list/></deadlock>
      </deadlock-list></value></data>
    </event>`

    const first = parseDeadlockXml(twoListsXml, 0)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.deadlockCount).toBe(3)
    expect(first.deadlockIndex).toBe(0)
    expect(first.graph.processes[0].spid).toBe(101)

    const third = parseDeadlockXml(twoListsXml, 2)
    expect(third.ok).toBe(true)
    if (!third.ok) return
    expect(third.deadlockCount).toBe(3)
    expect(third.deadlockIndex).toBe(2)
    expect(third.graph.processes[0].spid).toBe(103)

    const clamped = parseDeadlockXml(twoListsXml, 99)
    expect(clamped.ok).toBe(true)
    if (!clamped.ok) return
    expect(clamped.deadlockCount).toBe(3)
    expect(clamped.deadlockIndex).toBe(2)
    expect(clamped.graph.processes[0].spid).toBe(103)
  })

  // Mounting and removing all 2,048 rows in happy-dom can take over 20 seconds on a busy macOS runner.
  it('renders the 2,048-edge Lock Matrix at the caps cleanly and records React render time', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const processes = Array.from({ length: deadlockLimits.maxProcesses }, (_, i) => ({
      id: `proc${i}`,
      spid: 50 + i,
      isVictim: i === 0,
      loginName: `login_${i}`,
      frames: []
    }))
    const resources = Array.from({ length: deadlockLimits.maxResources }, (_, r) => ({
      id: `res-${r}`,
      kind: 'keylock' as const,
      rawKind: 'keylock',
      displayName: `SalesDb.dbo.Table_${r} (PK_Table_${r})`
    }))
    const edges = Array.from({ length: deadlockLimits.maxResources }, (_, r) => ([
      { id: `edge-${r * 4}`, kind: 'owner' as const, processId: `proc${r % deadlockLimits.maxProcesses}`, resourceId: `res-${r}`, mode: 'X' },
      { id: `edge-${r * 4 + 1}`, kind: 'owner' as const, processId: `proc${(r + 1) % deadlockLimits.maxProcesses}`, resourceId: `res-${r}`, mode: 'IX' },
      { id: `edge-${r * 4 + 2}`, kind: 'waiter' as const, processId: `proc${(r + 2) % deadlockLimits.maxProcesses}`, resourceId: `res-${r}`, mode: 'U', requestType: 'wait' },
      { id: `edge-${r * 4 + 3}`, kind: 'waiter' as const, processId: `proc${(r + 3) % deadlockLimits.maxProcesses}`, resourceId: `res-${r}`, mode: 'S', requestType: 'wait' }
    ])).flat()
    expect(edges).toHaveLength(deadlockLimits.maxEdges)

    const graph = { victimIds: ['proc0'], processes, resources, edges, notices: [] }
    const initSpy = vi.spyOn(Application.prototype, 'init').mockImplementation(() => new Promise(() => {}))
    const fixture = workbenchFixture()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: fixture as unknown as Workbench,
          children: createElement(DeadlockViewer, { graph })
        }))
      })
      const matrixTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Lock Matrix'))!
      const t0 = performance.now()
      await act(async () => { matrixTab.click() })
      const renderMs = performance.now() - t0
      const rows = container.querySelectorAll('.deadlock-matrix tbody tr')
      expect(rows).toHaveLength(deadlockLimits.maxEdges)

      // Wheel zoom updates only ZoomButton via its external store subscriber (zero DeadlockViewer/LockMatrix render).
      const host = container.querySelector<HTMLDivElement>('.deadlock-canvas-host')!
      const zoomBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Reset Zoom to 100%"]')!
      const tZoom = performance.now()
      await act(async () => {
        host.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: 100, clientY: 100, bubbles: true }))
      })
      const zoomMs = performance.now() - tZoom
      expect(zoomBtn.textContent).toBe('112%')

      // Selecting another node updates only the affected memoized chips and Lock Matrix row attributes.
      const nodeChips = container.querySelectorAll<HTMLButtonElement>('[role="option"]')
      expect(nodeChips).toHaveLength(deadlockLimits.maxProcesses + deadlockLimits.maxResources)
      const tSelect = performance.now()
      await act(async () => { nodeChips[1].click() })
      const selectMs = performance.now() - tSelect
      expect(nodeChips[1].getAttribute('aria-selected')).toBe('true')
      expect(container.querySelectorAll('.deadlock-matrix tbody tr[data-selected]').length).toBeGreaterThan(0)
      console.log(`Lock Matrix React render (happy-dom, 2,048 rows): initial=${renderMs.toFixed(1)} ms, wheelZoom=${zoomMs.toFixed(1)} ms, selection=${selectMs.toFixed(1)} ms`)
    } finally {
      initSpy.mockRestore()
      await act(async () => { root.unmount() })
      container.remove()
      fixture.dispose()
    }
  }, 60_000)

  it('updates the zoom indicator through its subscriber on wheel zoom and reset without tearing down LockMatrix', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const parsed = parseDeadlockXml(sampleDeadlockXml)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    // Keep PixiCanvasHost from failing WebGL init in happy-dom so DeadlockCanvas stays mounted for wheel/zoom events.
    const initSpy = vi.spyOn(Application.prototype, 'init').mockImplementation(() => new Promise(() => {}))
    const origSetCamera = DeadlockCanvas.prototype.setCamera
    let cameraCalls = 0
    const setCameraSpy = vi.spyOn(DeadlockCanvas.prototype, 'setCamera').mockImplementation(function (this: DeadlockCanvas, cam) {
      cameraCalls++
      origSetCamera.call(this, cam)
    })

    const fixture = workbenchFixture()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: fixture as unknown as Workbench,
          children: createElement(DeadlockViewer, { graph: parsed.graph })
        }))
      })
      const matrixTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Lock Matrix'))!
      await act(async () => { matrixTab.click() })
      const matrixEl = container.querySelector('.deadlock-matrix')!
      expect(matrixEl).not.toBeNull()

      const zoomBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Reset Zoom to 100%"]')!
      expect(zoomBtn.textContent).toBe('100%')

      const host = container.querySelector<HTMLDivElement>('.deadlock-canvas-host')
      expect(host).not.toBeNull()
      await act(async () => {
        host!.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: 100, clientY: 100, bubbles: true }))
      })
      expect(cameraCalls).toBe(1)
      expect(zoomBtn.textContent).toBe('112%')

      await act(async () => {
        host!.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: 100, clientY: 100, bubbles: true }))
      })
      expect(cameraCalls).toBe(2)
      expect(zoomBtn.textContent).toBe('125%')

      await act(async () => { zoomBtn.click() })
      expect(zoomBtn.textContent).toBe('100%')
      expect(container.querySelector('.deadlock-matrix')).toBe(matrixEl)
    } finally {
      setCameraSpy.mockRestore()
      initSpy.mockRestore()
      await act(async () => { root.unmount() })
      container.remove()
      fixture.dispose()
    }
  })
})

describe('deadlock graph colors', () => {
  it('uses the same tile for Light process and resource cards without overriding a distinct input fill', () => {
    const theme = resolveBuiltin('light').colors
    const colors = deadlockCanvasColors(theme)
    expect(colors.resourceCard).toBe(theme['tile.background'])
    expect(colors.card).toBe(colors.resourceCard)
    expect(deadlockCanvasColors({ ...theme, 'input.background': '#aaaaaa' }).card).toBe('#aaaaaa')
  })

  it('draws the victim badge\'s icon on the victim\'s card alone, and the outline of a survivor\'s badge on the others', () => {
    const parsed = parseDeadlockXml(sampleDeadlockXml)
    if (!parsed.ok) throw new Error('The sample did not parse.')
    const spies = [vi.spyOn(Application.prototype, 'init').mockImplementation(() => new Promise(() => {})),
      vi.spyOn(CanvasTextMetrics, 'measureText').mockImplementation(text => ({ width: text.length * 7 }) as CanvasTextMetrics)]
    const stage = new Container(), app = { stage, renderer: { resolution: 1, render() {} } } as unknown as Application
    const root = document.createElement('div'), colors = { ...deadlockCanvasColors(resolveBuiltin('dark').colors), victimPillFg: '#123456', survivorBorder: '#654321' }
    Object.defineProperty(root, 'clientWidth', { value: 1200 }); Object.defineProperty(root, 'clientHeight', { value: 800 })
    const strokes = vi.spyOn(GraphicsContext.prototype, 'stroke')
    const drawn = (graph: typeof parsed.graph) => {
      const canvas = new DeadlockCanvas({ root, graph, layout: layoutDeadlockGraph(graph), colors, select() {}, cameraChanged() {}, failed() {} })
      const { host, draw } = canvas as unknown as { host: { options: { onReady(app: Application): void } }; draw(): void }
      const ready = vi.spyOn(PixiCanvasHost.prototype, 'app', 'get').mockReturnValue(app)
      try {
        host.options.onReady(app)
        canvas.setCamera({ x: 0, y: 0, scale: 1 })
        strokes.mockClear()
        draw.call(canvas)
        return ['#123456', '#654321'].map(color => strokes.mock.calls.filter(([style]) => (style as { color?: string } | undefined)?.color === color).length)
      } finally { ready.mockRestore(); canvas.dispose() }
    }
    try {
      expect(parsed.graph.processes.map(process => process.isVictim)).toEqual([true, false])
      expect(drawn(parsed.graph)).toEqual([1, 1])
      expect(drawn({ ...parsed.graph, processes: parsed.graph.processes.map(process => ({ ...process, isVictim: false })) })).toEqual([0, 2])
    } finally { strokes.mockRestore(); for (const spy of spies) spy.mockRestore() }
  })
  it.each(['dark', 'light'] as const)('keeps red for the victim, and its badge readable on its header, in the %s theme', type => {
    const theme = resolveBuiltin(type).colors, colors = deadlockCanvasColors(theme)
    expect(colors.waiterEdge).toBe(theme.warningForeground)
    expect(colors.waiterEdge).not.toBe(theme.errorForeground)
    // The legend names the lines by the same colors.
    expect(stylesheetRules().filter(rule => rule.selector === '.deadlock-legend-line[data-kind="waiter"]' && !rule.at.length).flatMap(rule => rule.declarations).map(item => item.value).join()).toContain('var(--varia-warningForeground)')
    expect(colors.victimPillFg).toBe(theme['statusPill.criticalForeground'])
    expect(contrast(hexColor(colors.victimPillFg), hexColor(colors.victimPillBg))).toBeGreaterThanOrEqual(4.5)
    expect(contrast(hexColor(colors.victimFg), hexColor(colors.victimBg))).toBeGreaterThanOrEqual(4.5)
    expect(colors.victimPillBg).not.toBe(colors.victimBg)
  })
})
