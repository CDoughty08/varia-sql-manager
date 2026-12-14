import { expect, it } from 'vitest'
import { layoutDeadlockGraph } from '../../src/renderer/src/deadlocks/layout'
import { parseDeadlockXml } from '../../src/shared/deadlocks/parser'
import { deadlockLimits } from '../../src/shared/deadlocks/schema'
import { percentile, record } from './harness'

/** Builds a cap-sized deadlock XML document (256 processes, 512 resources, 2,048 edges, ~3.3M chars). */
function buildCapDeadlockXml(): string {
  const parts: string[] = ['<deadlock-list><deadlock victim="proc0"><victim-list><victimProcess id="proc0"/></victim-list><process-list>']
  const sqlPad = 'SELECT col_a, col_b, col_c FROM dbo.BenchmarkOrders WHERE Status = 1 AND Region = \'US-WEST\'; -- ' + 'x'.repeat(5_600)
  for (let i = 0; i < deadlockLimits.maxProcesses; i++) {
    parts.push(
      `<process id="proc${i}" spid="${50 + i}" loginname="bench_login_${i}" hostname="HOST-${i}" clientapp="BenchApp" isolationlevel="read committed (2)" currentdbname="SalesDb" waittime="${100 + i}" logused="4096" trancount="1">` +
      `<executionStack><frame procname="SalesDb.dbo.usp_Bench${i}" line="42" stmtstart="0" stmtend="256">${sqlPad}</frame></executionStack>` +
      `<inputbuf>${sqlPad}</inputbuf>` +
      '</process>'
    )
  }
  parts.push('</process-list><resource-list>')
  // 512 resources × 4 edges each (2 owners + 2 waiters) = 2,048 edges (exact caps)
  for (let r = 0; r < deadlockLimits.maxResources; r++) {
    const p0 = r % deadlockLimits.maxProcesses
    const p1 = (r + 1) % deadlockLimits.maxProcesses
    const p2 = (r + 2) % deadlockLimits.maxProcesses
    const p3 = (r + 3) % deadlockLimits.maxProcesses
    parts.push(
      `<keylock hobtid="${72057594043105280 + r}" dbid="7" objectname="SalesDb.dbo.Table_${r}" indexname="PK_Table_${r}" mode="X">` +
      `<owner-list><owner id="proc${p0}" mode="X"/><owner id="proc${p1}" mode="IX"/></owner-list>` +
      `<waiter-list><waiter id="proc${p2}" mode="U" requestType="wait"/><waiter id="proc${p3}" mode="S" requestType="wait"/></waiter-list>` +
      '</keylock>'
    )
  }
  parts.push('</resource-list></deadlock></deadlock-list>')
  return parts.join('')
}

it('measures deadlock XML parsing and bipartite layout at the caps', () => {
  const xml = buildCapDeadlockXml()
  expect(xml.length).toBeGreaterThan(3_000_000)
  expect(xml.length).toBeLessThan(deadlockLimits.xmlChars)

  const parseSamples: number[] = []
  let graph
  for (let iteration = 0; iteration < 18; iteration++) {
    const start = performance.now()
    const parsed = parseDeadlockXml(xml)
    const elapsed = performance.now() - start
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error(parsed.error)
    graph = parsed.graph
    if (iteration >= 3) parseSamples.push(elapsed)
  }
  expect(graph!.processes).toHaveLength(deadlockLimits.maxProcesses)
  expect(graph!.resources).toHaveLength(deadlockLimits.maxResources)
  expect(graph!.edges).toHaveLength(deadlockLimits.maxEdges)

  const layoutSamples: number[] = []
  for (let iteration = 0; iteration < 35; iteration++) {
    const start = performance.now()
    const layout = layoutDeadlockGraph(graph!)
    const elapsed = performance.now() - start
    expect(layout.nodes).toHaveLength(deadlockLimits.maxProcesses + deadlockLimits.maxResources)
    expect(layout.edges).toHaveLength(deadlockLimits.maxEdges)
    if (iteration >= 5) layoutSamples.push(elapsed)
  }

  record(
    { id: 'node.deadlock.parseCapP95Ms', value: percentile(parseSamples, 95), unit: 'ms', detail: `256 processes, 512 resources, 2,048 edges (${xml.length.toLocaleString('en-US')} chars); 15 warm runs` },
    { id: 'node.deadlock.layoutCapP95Ms', value: percentile(layoutSamples, 95), unit: 'ms', detail: '256 processes, 512 resources, 2,048 edges; 30 warm runs' }
  )
})
