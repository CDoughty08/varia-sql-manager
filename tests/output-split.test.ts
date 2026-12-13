import { describe, expect, it, vi } from 'vitest'
import { OutputSplitDefaults } from '../src/renderer/src/results/output-split'

const prefix = 'varia.split.queryOutput.'
function fixture(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial).map(([field, value]) => [prefix + field, value]))
  const storage = {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { values.set(key, value) })
  }
  return { storage, values, open: () => new OutputSplitDefaults(() => storage) }
}
function fail(): never { throw new Error('Storage unavailable') }

describe('query output split defaults', () => {
  it('takes position on first show and each fraction on first use, keeping choices per query', () => {
    const { open, values } = fixture()
    const defaults = open(), a = defaults.forQuery(), b = defaults.forQuery(), c = defaults.forQuery()
    expect(a.show()).toBe('below')
    expect(a.fraction('below')).toBe(0.34)
    expect(values.size).toBe(0)
    b.choose('right')
    b.commit('right', 0.61)
    expect(c.show()).toBe('right')
    expect(a.show()).toBe('below')
    expect(a.fraction('right')).toBe(0.61)
    a.choose('below')
    expect(b.show()).toBe('right')
    b.reset('right')
    expect(c.fraction('right')).toBe(0.5)
    expect(a.fraction('right')).toBe(0.61)
    c.commit('below', 0.48)
    expect(a.fraction('below')).toBe(0.34)
    expect(b.fraction('below')).toBe(0.48)
    expect(Object.fromEntries(values)).toEqual({
      [prefix + 'position']: 'below', [prefix + 'right']: '0.5', [prefix + 'below']: '0.48'
    })
    const restored = open().forQuery()
    expect(restored.show()).toBe('below')
    expect(restored.fraction('below')).toBe(0.48)
    restored.reset('below')
    expect(open().forQuery().fraction('below')).toBe(0.34)
  })

  it('keeps the preferred side during a fallback and leaves it alone in a Cross-Engine query', () => {
    const { open, storage } = fixture({ position: 'right', right: '0.47' })
    const defaults = open(), normal = defaults.forQuery(), cross = defaults.forQuery(true)
    expect(normal.show()).toBe('right')
    normal.commit('below', 0.44)
    expect(normal.show()).toBe('right')
    expect(normal.fraction('right')).toBe(0.47)
    expect(cross.show()).toBe('below')
    expect(cross.fraction('below')).toBe(0.44)
    cross.choose('right')
    cross.reset('right')
    expect(cross.show()).toBe('below')
    expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(prefix + 'below', '0.44')
    expect(open().forQuery().show()).toBe('right')
  })

  it.each(['', '0', '1', '1.1', '-1', 'NaN', '1e999', '"0.4"', 'null', '[]', 'true', '0.4px'])('ignores invalid fields independently (%j)', bad => {
    const { open, storage } = fixture({ position: 'right', below: bad, right: '0.66' })
    const defaults = open(), query = defaults.forQuery()
    expect(query.show()).toBe('right')
    expect(query.fraction('right')).toBe(0.66)
    expect(query.fraction('below')).toBe(0.34)
    for (const invalid of [0, 1, -1, NaN, Infinity]) {
      query.commit('right', invalid)
      expect(defaults.seedBelow(invalid)).toBe(false)
    }
    expect(query.fraction('right')).toBe(0.66)
    expect(storage.setItem).not.toHaveBeenCalled()
    expect(defaults.seedBelow(0.29)).toBe(true)
    expect(open().forQuery().fraction('below')).toBe(0.29)
  })

  it('skips a valid Below value, even after restart before acknowledgement', () => {
    const { open, storage } = fixture({ position: 'left', right: '0.72' })
    const defaults = open(), query = defaults.forQuery()
    expect(defaults.seedBelow(0.39)).toBe(true)
    expect(query.show()).toBe('below')
    expect(query.fraction('below')).toBe(0.39)
    expect(query.fraction('right')).toBe(0.72)
    const restarted = open()
    expect(restarted.seedBelow(0.22)).toBe(true)
    expect(restarted.forQuery().fraction('below')).toBe(0.39)
    expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(prefix + 'below', '0.39')
  })

  it('keeps memory defaults when the browser blocks localStorage and retries without replacing a stored split', () => {
    const { storage } = fixture({ below: '0.42' })
    let blocked = true
    const defaults = new OutputSplitDefaults(() => blocked ? fail() : storage)
    const a = defaults.forQuery()
    expect(defaults.seedBelow(0.25)).toBe(false)
    expect(a.fraction('below')).toBe(0.34)
    a.choose('right')
    a.commit('right', 0.57)
    blocked = false
    expect(defaults.seedBelow(0.25)).toBe(true)
    const b = defaults.forQuery()
    expect(b.show()).toBe('right')
    expect(b.fraction('right')).toBe(0.57)
    expect(b.fraction('below')).toBe(0.42)
    expect(a.fraction('below')).toBe(0.34)
    expect(storage.setItem).not.toHaveBeenCalled()
  })

  it('distinguishes a failed read from missing data and holds a failed write for retry', () => {
    const { open, storage } = fixture({ position: 'right', right: '0.63' })
    const defaults = open()
    storage.getItem.mockImplementationOnce(fail)
    expect(defaults.seedBelow(0.3)).toBe(false)
    expect(storage.setItem).not.toHaveBeenCalled()
    storage.setItem.mockImplementationOnce(fail)
    expect(defaults.seedBelow(0.3)).toBe(false)
    expect(defaults.forQuery().fraction('below')).toBe(0.3)
    storage.setItem.mockImplementationOnce(() => {})
    expect(defaults.seedBelow(0.3)).toBe(false)
    expect(defaults.seedBelow(0.3)).toBe(true)
    const restored = open().forQuery()
    expect(restored.fraction('below')).toBe(0.3)
    expect(restored.fraction('right')).toBe(0.63)
    expect(restored.show()).toBe('right')
  })

  it('preserves a later manual resize if the seed and the resize both failed to persist', () => {
    const { open, storage } = fixture()
    const defaults = open()
    storage.setItem.mockImplementationOnce(fail).mockImplementationOnce(fail)
    expect(defaults.seedBelow(0.3)).toBe(false)
    defaults.forQuery().commit('below', 0.43)
    expect(defaults.seedBelow(0.3)).toBe(true)
    expect(open().forQuery().fraction('below')).toBe(0.43)
  })
})
