// @vitest-environment happy-dom
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { documentKinds } from '../src/shared/contracts'
import { documentMaxChars } from '../src/shared/files/session'
import {
  deadlockLimits,
  deadlocksGetRequestSchema,
  deadlocksGetResultSchema,
  deadlocksListRequestSchema,
  deadlocksListResultSchema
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
import DeadlockViewer from '../src/renderer/src/deadlocks/DeadlockViewer'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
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
            xml: sampleDeadlockXml,
            timestampUtc: '2026-12-13T10:15:01Z',
            sourceLabel: '.xdl file',
            onOpenXml
          })
        })
      )
    })

    expect(container.textContent).toContain('1 Victim')
    expect(container.textContent).toContain('2 Processes')
    expect(container.textContent).toContain('2 Resources')
    expect(container.textContent).toContain('SPID 54')
    expect(container.textContent).toContain('VICTIM')
    expect(container.textContent).toContain('EXEC dbo.usp_ReserveStock @OrderId = 9001;')
    expect(container.textContent).toContain('SalesDb.dbo.usp_ReserveStock')

    // Switch to Lock Matrix tab
    const matrixTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Lock Matrix'))!
    await act(async () => { matrixTab.click() })
    expect(container.querySelector('.deadlock-matrix')).not.toBeNull()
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

    await act(async () => { root.unmount() })
    fixture.dispose()
  })
})
