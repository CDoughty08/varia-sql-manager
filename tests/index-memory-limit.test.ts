import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { BackendState } from '../src/shared/contracts'
import { IndexMemoryLimit, indexMemoryLimitParams, stampIndexMemoryLimit } from '../src/main/backend/index-memory'
import { indexMemoryLimitSchema } from '../src/main/validation'
import { mainOnlyMethods, methodPolicies } from '../src/shared/ipc/methods'
import { settingDef } from '../src/shared/settings/catalog'

const ready = (generation: number): BackendState => ({ status: 'ready', generation, pid: 1, runtime: 'test', platform: 'test' })

function harness(initial: unknown = 512) {
  let value = initial
  const listeners = new Set<(state: BackendState) => void>()
  const sent: { limitMiB: number; generation: number }[] = []
  const pending: ((ok: boolean) => void)[] = []
  const limit = new IndexMemoryLimit({
    request: (params, generation) => new Promise((resolve, reject) => {
      sent.push({ ...params, generation })
      pending.push(ok => ok ? resolve({}) : reject(new Error('lost')))
    }),
    onState: listener => { listeners.add(listener); return () => listeners.delete(listener) },
    read: () => value
  })
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
  return {
    limit, sent,
    state: (state: BackendState) => { for (const listener of listeners) listener(state) },
    set: (next: unknown) => { value = next; limit.settingsChanged() },
    answer: async (ok = true) => { pending.shift()?.(ok); await flush() },
    requests: () => [...sent],
    flush
  }
}

describe('index memory limit (explorer.index.setMemoryLimit)', () => {
  it('enforces the 512 MiB minimum and applies immediately', () => {
    expect(settingDef('objectExplorer.search.memoryLimitMiB')).toMatchObject({ applies: 'immediately', min: 512, max: 16384, default: 512 })
  })

  it('is a main-only control method with a strict 512 to 16,384 MiB schema', () => {
    expect(mainOnlyMethods).toContain('explorer.index.setMemoryLimit')
    expect(methodPolicies['explorer.index.setMemoryLimit']).toMatchObject({ kind: 'unary', lane: 'control', deadlineMs: 10_000, providers: ['sqlserver', 'bigquery'] })
    for (const limitMiB of [512, 1024, 16384]) expect(indexMemoryLimitSchema.parse({ limitMiB })).toEqual({ limitMiB })
    for (const params of [{ limitMiB: 0 }, { limitMiB: 64 }, { limitMiB: 511 }, { limitMiB: 16385 }, { limitMiB: 512.5 }, { limitMiB: '512' }, { limitMiB: Number.NaN }, {}, { limitMiB: 512, extra: 1 }])
      expect(indexMemoryLimitSchema.safeParse(params).success, JSON.stringify(params)).toBe(false)
    expect(indexMemoryLimitParams(1024)).toEqual({ limitMiB: 1024 })
    expect(indexMemoryLimitParams(32768)).toEqual({ limitMiB: 16384 })
    for (const value of [64, 511, 0, -1, 512.5, Number.NaN, '1024', undefined, null])
      expect(indexMemoryLimitParams(value), String(value)).toEqual({ limitMiB: 512 })
  })

  it('sends the limit as each backend generation becomes ready, and not again while it stays ready', async () => {
    const h = harness(1024)
    h.state({ status: 'starting', generation: 1 })
    expect(h.requests()).toEqual([])
    h.state(ready(1))
    expect(h.requests()).toEqual([{ limitMiB: 1024, generation: 1 }])
    await h.answer()
    h.state({ status: 'unresponsive', generation: 1, silentMs: 9000 })
    h.state(ready(1))
    expect(h.requests()).toHaveLength(1)
    h.state({ status: 'restarting', generation: 1, retryInMs: 500 })
    h.state(ready(2))
    expect(h.requests()).toEqual([{ limitMiB: 1024, generation: 1 }, { limitMiB: 1024, generation: 2 }])
  })

  it('sends the limit when the setting changes, coalescing while a request is in flight', async () => {
    const h = harness(512)
    h.state(ready(1))
    h.set(1024)
    h.set(2048)
    expect(h.requests()).toEqual([{ limitMiB: 512, generation: 1 }])
    await h.answer()
    expect(h.requests()).toEqual([{ limitMiB: 512, generation: 1 }, { limitMiB: 2048, generation: 1 }])
    await h.answer()
    h.set(2048)
    await h.flush()
    expect(h.requests()).toHaveLength(2)
  })

  it('retries after failure on recovery or change, and sends nothing after dispose', async () => {
    const h = harness(512)
    h.state(ready(1))
    await h.answer()
    h.set(1024)
    h.state({ status: 'unresponsive', generation: 1, silentMs: 9000 })
    await h.answer(false)
    expect(h.requests()).toHaveLength(2)
    h.state(ready(1))
    expect(h.requests().at(-1)).toEqual({ limitMiB: 1024, generation: 1 })
    await h.answer()
    h.limit.dispose()
    h.set(2048)
    await h.flush()
    expect(h.requests()).toHaveLength(3)
  })

  it('is wired in main for settings load and change', () => {
    const source = readFileSync(join(__dirname, '../src/main/index.ts'), 'utf8')
    expect(source).toMatch(/settings\.onDidLoad\(\(\) => indexMemoryLimit\.settingsChanged\(\)\)/)
    expect(source).toMatch(/settings\.onDidChange\([^]*?indexMemoryLimit\.settingsChanged\(\)/)
  })

  it('stamps main authoritative memoryLimitMiB onto explorer.index so stale renderer values never revert setMemoryLimit', () => {
    // Stale renderer request captured 512 MiB before Options raised the limit to 2048 MiB.
    const stamped = stampIndexMemoryLimit({ connectionId: 'c1', requestId: 'r1', memoryLimitMiB: 512, definitions: true }, 2048)
    expect(stamped).toEqual({ connectionId: 'c1', requestId: 'r1', memoryLimitMiB: 2048, definitions: true })
    // Out-of-bounds or missing setting still clamps to valid bounds (never falls back to stale renderer param).
    expect(stampIndexMemoryLimit({ connectionId: 'c1', memoryLimitMiB: 4096 }, 64).memoryLimitMiB).toBe(512)
    expect(stampIndexMemoryLimit({ connectionId: 'c1', memoryLimitMiB: 512 }, 32768).memoryLimitMiB).toBe(16384)
    const mainSource = readFileSync(join(__dirname, '../src/main/index.ts'), 'utf8')
    expect(mainSource).toMatch(/if \(method === 'explorer\.index'\)\s*\{[^}]*stampIndexMemoryLimit\(/s)
    const rendererSource = readFileSync(join(__dirname, '../src/renderer/src/search/ObjectSearchService.ts'), 'utf8')
    expect(rendererSource).toMatch(/const send = \(billed: BigQueryBulkIndex \| undefined\) => \{[^]*?this\.o\.settings\.get\('objectExplorer\.search\.memoryLimitMiB'\)/s)
  })
})
