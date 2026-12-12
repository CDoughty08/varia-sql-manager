import { describe, expect, it, vi } from 'vitest'
import { PaneService } from '../src/renderer/src/services/panes'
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

function dock() {
  const documents = signal(), settings = signal(), page = signal(), child = new EventTarget()
  const panes = new PaneService()
  const state = { activeId: 'a', layout: 'tabs' as ResultsLayout, popped: false, childHidden: false, mainHidden: false, ssis: false }
  // The output panel may be beside Messages. The dock owns its visibility and knows where it lives.
  panes.bindSelector(() => {}, () => state.popped ? !state.childHidden : !state.mainHidden && !state.ssis)
  panes.set({ ...panes.getSnapshot(), results: true, messages: true })
  const host = pivotFollowHost({
    documents: { ...documents, getSnapshot: () => state }, settings: { ...settings, get: () => state.layout }, panes, page
  })
  const changed = vi.fn(), dispose = host.onLayout(changed)
  const attached = host.watchPanel({ document: child } as unknown as Window)
  const visibilityChanged = () => child.dispatchEvent(new Event('visibilitychange'))
  const showing = () => ['a', 'b'].filter(tabId => host.resultsShowing(tabId))
  return { documents, settings, page, panes, visibilityChanged, attached, state, changed, showing, dispose, host }
}

describe('Pivot refresh in the Results dock', () => {
  it('allows only the query on screen, without scheduling a follow pass for every edit', () => {
    const f = dock()
    expect(f.showing()).toEqual(['a'])
    for (let edit = 0; edit < 100; edit++) f.documents.emit()
    f.settings.emit()
    expect(f.changed).not.toHaveBeenCalled()
    f.state.activeId = 'b'
    f.documents.emit()
    expect(f.changed).toHaveBeenCalledOnce()
    expect(f.showing()).toEqual(['b'])
    f.panes.set({ ...f.panes.getSnapshot(), results: false })
    expect(f.showing()).toEqual([])
    expect(f.changed).toHaveBeenCalledTimes(2)
    f.dispose()
  })

  it('follows a popout over SSIS, even with no grids mounted in the stacked viewport', () => {
    const f = dock()
    f.state.mainHidden = true
    f.page.emit()
    expect(f.changed).toHaveBeenCalledOnce()
    expect(f.showing()).toEqual([])
    f.state.layout = 'stacked'
    f.state.popped = true
    f.settings.emit()
    expect(f.showing()).toEqual(['a'])
    f.state.mainHidden = false
    f.state.ssis = true
    f.page.emit()
    expect(f.showing()).toEqual(['a'])
    f.changed.mockClear()
    f.state.childHidden = true
    f.visibilityChanged()
    expect(f.changed).toHaveBeenCalledOnce()
    expect(f.showing()).toEqual([])
    f.state.childHidden = false
    f.visibilityChanged()
    expect(f.changed).toHaveBeenCalledTimes(2)
    expect(f.showing()).toEqual(['a'])
    f.attached.dispose()
    f.changed.mockClear()
    f.visibilityChanged()
    expect(f.changed).not.toHaveBeenCalled()
    f.state.popped = false
    expect(f.showing()).toEqual([])
    f.state.ssis = false
    f.page.emit()
    expect(f.showing()).toEqual(['a'])
    f.dispose()
  })

  it('subscribes to the layout and releases every source on disposal', () => {
    const f = dock()
    f.state.layout = 'stacked'
    f.settings.emit()
    expect(f.host.layout()).toBe('stacked')
    expect(f.changed).toHaveBeenCalledOnce()
    f.dispose()
    expect([f.documents.count(), f.settings.count(), f.page.count()]).toEqual([0, 0, 0])
    f.state.activeId = 'b'
    f.documents.emit()
    f.visibilityChanged()
    f.attached.dispose()
    f.page.emit()
    f.panes.set({ ...f.panes.getSnapshot(), results: false })
    expect(f.changed).toHaveBeenCalledOnce()
  })
})
