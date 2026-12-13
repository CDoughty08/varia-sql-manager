import { describe, expect, it, vi } from 'vitest'
import { CellPreviews, type PinnedSnapshot } from '../src/renderer/src/results/CellPreviews'
import type { ResultHandle } from '../src/renderer/src/results/ResultClient'

function source() {
  let snapshot = { revision: 0, state: 'complete' }
  const listeners = new Set<() => void>()
  const base = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  } as unknown as ResultHandle
  return {
    base, listeners,
    update(state: string, revision = 0) {
      snapshot = { state, revision }
      listeners.forEach(listener => listener())
    }
  }
}

function pin(text: string, formatted?: string, base = source().base): PinnedSnapshot {
  return {
    base, revision: 0, cell: { entry: 'e', row: 0, column: 0 },
    column: { name: 'payload', dataType: 'json', role: 'json', wire: 'text', nullable: true },
    raw: { text, isNull: false, truncated: false, error: false, formatted: false },
    pretty: formatted === undefined ? undefined : { lang: 'json', text: formatted, formatted: true }
  }
}

describe('shared Cell Preview pins', () => {
  it('counts UTF-16 units in both forms, reclaims the oldest hidden pin first, and announces the loss only to its owner', () => {
    const store = new CellPreviews(undefined, 9)
    const a = source(), b = source(), c = source()
    store.pin('a', 'q', pin('🌍', 'A', a.base))
    store.pin('b', 'q', pin('B', 'BB', b.base))
    store.pin('c', 'q', pin('C', 'CC', c.base))
    const hide = store.show('a', 'q')
    hide()
    const notify = vi.fn(() => ({ newest: store.get('d', 'q').pinned?.raw.text, released: store.get('b', 'q').pinned }))
    const unsubscribe = store.subscribe('b', notify)
    store.pin('d', 'q', pin('abc'))
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveReturnedWith({ newest: 'abc', released: undefined })
    expect(store.get('b', 'q').notice).toBe('released')
    expect(store.get('b', 'other').notice).toBeUndefined()
    expect(b.listeners.size).toBe(0)
    expect(a.listeners.size).toBe(1)
    expect(c.listeners.size).toBe(1)
    unsubscribe()
    expect(store.takeNotice('b', 'q')).toBe('released')
    expect(store.get('b', 'q').notice).toBeUndefined()
    expect(notify).toHaveBeenCalledTimes(1)
    store.pin('d', 'q', pin('1234567'))
    expect(store.get('c', 'q').pinned).toBeUndefined()
    expect(store.get('a', 'q').pinned).toBeUndefined()
    expect(store.get('d', 'q').pinned?.raw.text).toBe('1234567')
  })

  it('keeps zero-cost pins and removes old explicit overrides when a pin takes control of another grid', () => {
    const store = new CellPreviews(undefined, 2)
    const blank = pin(''), a = source()
    store.pin('blank', 'q', blank)
    store.change('t', 'q', 'previous', a.base, 0, {
      wordWrap: false, explicit: { cell: { entry: 'previous', row: 1, column: 0 }, baseSig: '', source: 'old' }
    })
    store.pin('t', 'q', pin('aa'))
    store.pin('new', 'q', pin('bb'))
    expect(store.get('blank', 'q').pinned).toBe(blank)
    expect(store.get('blank', 'q').notice).toBeUndefined()
    expect(store.get('t', 'q').pinned).toBeUndefined()
    const previous = store.get('t', 'q').options.get('previous')
    expect(previous?.wordWrap).toBe(false)
    expect(previous?.explicit).toBeUndefined()
  })

  it('protects a visible pin through overlapping owners and refuses atomically when all hidden pins together cannot make room', () => {
    const store = new CellPreviews(undefined, 6)
    const a = pin('abc'), b = pin('def')
    const main = store.show('a', 'q')
    store.pin('a', 'q', a)
    const child = store.show('a', 'q')
    main()
    main()
    store.pin('b', 'q', b)
    store.pin('c', 'q', pin('1234'))
    expect(store.get('a', 'q').pinned).toBe(a)
    expect(store.get('b', 'q').pinned).toBe(b)
    expect(store.get('b', 'q').notice).toBeUndefined()
    expect(store.get('c', 'q').notice).toBe('refused')
    child()
    store.pin('c', 'q', pin('1234567'))
    expect(store.get('b', 'q').pinned).toBe(b)
    store.pin('c', 'q', pin('123456'))
    expect(store.get('c', 'q').pinned?.raw.text).toBe('123456')
    expect(store.get('c', 'q').notice).toBeUndefined()
    expect(store.get('b', 'q').pinned).toBeUndefined()
    expect(store.get('a', 'q').pinned).toBeUndefined()
  })

  it.each([['complete', 1], ['lost', 0], ['released', 0]] as const)('drops unmounted owners on %s revision %d without waiting for another read', (status, revision) => {
    const store = new CellPreviews(undefined, 3)
    const a = source()
    store.change('a', 'q', 'e', a.base, 0, { wordWrap: false })
    store.pin('a', 'q', pin('abc', undefined, a.base))
    a.update('open')
    expect(store.get('a', 'q').pinned).toBeDefined()
    a.update(status, revision)
    expect(a.listeners.size).toBe(0)
    expect(store.get('a', 'q').pinned).toBeUndefined()
    expect(store.get('a', 'q').options.size).toBe(0)
    store.pin('a', 'q', pin('old', undefined, a.base))
    expect(store.get('a', 'q').pinned).toBeUndefined()
    store.pin('b', 'q', pin('new'))
    expect(store.get('b', 'q').pinned).toBeDefined()
  })

  it('ignores stale callbacks, releases, pin writes and option changes after a same-key replacement', () => {
    const first = source(), second = source()
    let current = first
    const store = new CellPreviews((_, id) => id === 'q' ? current.base : undefined, 3)
    const a = pin('abc', undefined, first.base)
    store.pin('t', 'q', a)
    const [late] = first.listeners
    current = second
    const b = pin('def', undefined, second.base)
    store.pin('t', 'q', b)
    store.change('t', 'q', 'e', second.base, 0, { wordWrap: false })
    store.change('t', 'q', 'e', first.base, 0, { wordWrap: true })
    store.pin('t', 'q', a)
    store.pin('t', 'old', a)
    store.unpin('t', a)
    store.release('t', 'e', first.base)
    first.update('lost')
    late()
    expect(first.listeners.size).toBe(0)
    expect(store.get('t', 'q').pinned).toBe(b)
    expect(store.get('t', 'q').options.get('e')?.wordWrap).toBe(false)
    store.reset()
    expect(second.listeners.size).toBe(0)
    expect(store.get('t', 'q').pinned).toBeUndefined()
    expect(store.get('t', 'q').options.size).toBe(0)
  })
})
