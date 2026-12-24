import { describe, expect, it, vi } from 'vitest'
import { QueryOutputService } from '../src/renderer/src/services/query-output'
import { pivotFollowHost } from '../src/renderer/src/results/pivot-follow-host'
import type { ResultsLayout } from '../src/renderer/src/results/PivotService'

function signal() {
  const listeners = new Set<() => void>()
  return {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    emit: () => { for (const listener of listeners) listener() },
    count: () => listeners.size
  }
}

describe('Pivot refresh follows each displayed Results view', () => {
  it('follows both windows and stops for a minimized or hidden owner even without mounted grids', () => {
    const views = signal(), settings = signal(), visible = new Set(['a', 'b'])
    let layout: ResultsLayout = 'tabs'
    const initial = new QueryOutputService().get('b')
    const host = pivotFollowHost({
      output: { ...views, get: id => id === 'a' ? { ...initial, grid: { layout: 'tabs' } } : initial, onScreen: (id, view) => view === 'results' && visible.has(id) },
      settings: { ...settings, get: () => layout }
    })
    const changed = vi.fn(), stop = host.onLayout(changed)
    const showing = () => ['a', 'b'].filter(id => host.resultsShowing(id))
    expect(showing()).toEqual(['a', 'b'])
    settings.emit()
    expect(changed).not.toHaveBeenCalled()
    layout = 'stacked'
    settings.emit()
    expect(host.layout('a')).toBe('tabs')
    expect(host.layout('b')).toBe('stacked')
    visible.delete('a')
    views.emit()
    expect(showing()).toEqual(['b'])
    visible.delete('b')
    views.emit()
    expect(showing()).toEqual([])
    visible.add('a')
    views.emit()
    expect(showing()).toEqual(['a'])
    expect(changed).toHaveBeenCalledTimes(4)
    stop()
    expect([settings.count(), views.count()]).toEqual([0, 0])
  })
})
