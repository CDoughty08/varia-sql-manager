import { describe, expect, it } from 'vitest'
import { ReadQueue, type ReadOptions } from '../src/renderer/src/results/read-queue'

function fixture(limit: number, speculative?: number) {
  const queue = new ReadQueue(limit, speculative)
  const started: string[] = []
  const running = new Map<string, () => void>()
  const source = {}
  const enqueue = (name: string, options: Partial<ReadOptions> = {}) => queue.run({ source, ...options }, () => {
    started.push(name)
    return new Promise<void>(done => running.set(name, done))
  })
  const finish = async (name: string) => {
    const done = running.get(name)!
    running.delete(name)
    done()
    await Promise.resolve()
  }
  return { queue, source, started, running, enqueue, finish }
}

describe('read scheduling across grids', () => {
  it('rotates through waiting grids before refilling the same wide grid, preserving each grid\'s order', async () => {
    const { started, enqueue, finish } = fixture(1)
    const a = {}, b = {}, c = {}
    const first = enqueue('active')
    const reads = [enqueue('a1', { grid: a }), enqueue('a2', { grid: a }), enqueue('b1', { grid: b }), enqueue('b2', { grid: b }), enqueue('c1', { grid: c })]
    expect(started).toEqual(['active'])
    await finish('active')
    reads.push(enqueue('a3', { grid: a }))
    for (const name of ['a1', 'b1', 'c1', 'a2', 'b2', 'a3']) {
      expect(started.at(-1)).toBe(name)
      await finish(name)
    }
    await Promise.all([first, ...reads])
  })

  it('shares four slots across a grid\'s current and replacement sources while another grid proceeds', async () => {
    const { started, enqueue, finish } = fixture(16)
    const grid = {}
    const reads = Array.from({ length: 4 }, (_, i) => enqueue(String(i), { grid }))
    reads.push(enqueue('swap', { grid, source: {} }), enqueue('other', { grid: {} }))
    expect(started).toEqual(['0', '1', '2', '3', 'other'])
    await finish('2')
    expect(started.at(-1)).toBe('swap')
    for (const name of ['0', '1', '3', 'other', 'swap']) await finish(name)
    await Promise.all(reads)
  })

  it('reserves capacity for newly visible grids and promotes a waiting tile without starting a second read', async () => {
    const { queue, started, enqueue, finish } = fixture(3, 1)
    const grid = {}, signal = new AbortController().signal
    const reads = [
      enqueue('pages', { speculative: true }), enqueue('ring', { grid, speculative: true, signal }),
      enqueue('later', { speculative: true }), enqueue('visible', { grid: {} })
    ]
    expect(started).toEqual(['pages', 'visible'])
    queue.promote(grid, signal)
    queue.promote(grid, signal)
    expect(started).toEqual(['pages', 'visible', 'ring'])
    await finish('visible')
    expect(started).toHaveLength(3)
    await finish('pages')
    expect(started.at(-1)).toBe('later')
    await finish('ring')
    await finish('later')
    await Promise.all(reads)
  })

  it('puts even older speculation behind waiting visible reads', async () => {
    const { started, enqueue, finish } = fixture(1)
    const reads = [enqueue('a'), enqueue('later', { speculative: true }), enqueue('b', { grid: {} })]
    await finish('a')
    expect(started).toEqual(['a', 'b'])
    await finish('b')
    await finish('later')
    await Promise.all(reads)
  })

  it('withdraws queued reads on abort, result replacement and shutdown without forgetting issued work', async () => {
    const { queue, started, enqueue, finish } = fixture(1)
    const first = enqueue('a')
    const grid = {}, source = {}, abort = new AbortController()
    const hidden = enqueue('hidden', { grid, signal: abort.signal })
    const stale = enqueue('stale', { grid, source })
    const kept = enqueue('kept', { grid })
    abort.abort()
    await expect(hidden).rejects.toMatchObject({ name: 'AbortError' })
    await expect(enqueue('already hidden', { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' })
    queue.reject(new Error('released'), source)
    await expect(stale).rejects.toThrow('released')
    expect(started).toEqual(['a'])
    await finish('a')
    expect(started).toEqual(['a', 'kept'])
    const last = enqueue('last')
    queue.reject(new Error('stopped'))
    await expect(last).rejects.toThrow('stopped')
    await finish('kept')
    await Promise.all([first, kept])
    expect(started).toEqual(['a', 'kept'])
  })

  it('defers a request created inside a dispatch until the current dispatch returns', async () => {
    const { queue, source } = fixture(2)
    const events: string[] = []
    let next!: Promise<void>
    const first = queue.run({ source }, async () => {
      events.push('first')
      next = queue.run({ source }, async () => { events.push('next') })
      events.push('sent')
    })
    await Promise.all([first, next])
    expect(events).toEqual(['first', 'sent', 'next'])
  })

  it('drains a burst of synchronously invalidated requests without recursing into each completion', async () => {
    const { queue, source, enqueue, finish, started } = fixture(1)
    const first = enqueue('active')
    const error = new Error('stale')
    const burst = Array.from({ length: 4096 }, () => queue.run({ source }, () => { throw error }).catch(reason => reason))
    const last = enqueue('last')
    await finish('active')
    expect(started).toEqual(['active', 'last'])
    await finish('last')
    await Promise.all([first, last])
    expect((await Promise.all(burst)).every(reason => reason === error)).toBe(true)
  })

  it('returns capacity on synchronous and asynchronous failures', async () => {
    const { queue, source, enqueue, finish, started } = fixture(1)
    await expect(queue.run({ source }, () => { throw new Error('gone') })).rejects.toThrow('gone')
    const failure = queue.run({ source }, async () => { throw new Error('busy') })
    const next = enqueue('next')
    await expect(failure).rejects.toThrow('busy')
    expect(started).toEqual(['next'])
    await finish('next')
    await next
  })
})
