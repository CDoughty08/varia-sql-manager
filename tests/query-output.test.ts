// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { workbenchFixture } from './fixtures/workbench'
import { outputBounds, outputGeometry } from '../src/renderer/src/results/QuerySplit'
import { revealRunGrid } from '../src/renderer/src/contributions/output'
import { stackReveals } from '../src/renderer/src/grid/result-picker'
import { argsFor } from '../src/renderer/src/menus/targets'
import { cellPreviewRequests } from '../src/renderer/src/results/cell-preview'
import { descriptor, summaryOf } from './fixtures/results'

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

function fixture() {
  const f = workbenchFixture()
  cleanups.push(f.dispose)
  const a = f.documents.create('same.sql', 'SELECT 1', 'master').id
  const b = f.documents.create('same.sql', 'SELECT 2', 'master').id
  f.editorGroups.update({ activeGroup: 'right', groups: [
    { id: 'left', active: a, documents: [a] }, { id: 'right', active: b, documents: [b] }
  ] })
  return { ...f, a, b }
}

describe('query output', () => {
  it('keeps Results toggles and menu checks with their editor across focus changes and reruns', async () => {
    const { commands, context, menus, documents, settings, results, output, a, b } = fixture()
    const update = vi.spyOn(settings, 'update')
    results.begin(a, 'first')
    results.finish(a, 'first', { summary: summaryOf([descriptor(1)]) })
    const tools = { kind: 'resultsTools', tabId: a, queryId: 'first' } as const
    const panel = { kind: 'columnProfile', tabId: a } as const
    await commands.execute('output.toggleColumnProfile', argsFor(tools), 'menu')
    await commands.execute('output.toggleProfileSelectedColumns', argsFor(panel), 'menu')
    await commands.execute('output.toggleRowSize', { tabId: a }, 'toolbar')
    await commands.execute('output.toggleResultsTabs', argsFor(tools), 'menu')
    await commands.execute('output.showSpaces', argsFor(tools), 'menu')
    await commands.execute('output.sortTextByChars', argsFor(tools), 'menu')
    expect(documents.active?.id).toBe(b)
    expect(context.getState()).toMatchObject({ resultsColumnProfile: false, resultsProfileSelectedOnly: false, resultsRowSize: true })
    const checked = (tabId: string) => menus.resolve('output.tools', { kind: 'resultsTools', tabId })
      .flatMap(item => item.kind === 'command' && item.checked ? [item.id] : [])
    expect(checked(a)).toContain('output.toggleColumnProfile')
    expect(checked(a)).not.toContain('output.toggleRowSize')
    expect(checked(b)).not.toContain('output.toggleColumnProfile')
    expect(checked(b)).toContain('output.toggleRowSize')
    expect(checked(a)).not.toContain('output.toggleResultsTabs')
    expect(checked(b)).toContain('output.toggleResultsTabs')
    for (const command of ['output.showSpaces', 'output.sortTextByChars']) {
      expect(checked(a)).toContain(command)
      expect(checked(b)).not.toContain(command)
    }
    expect(menus.resolve('output.profile.context', panel).find(item => item.kind === 'command' && item.id === 'output.toggleProfileSelectedColumns')).toMatchObject({ checked: true })
    documents.activate(a)
    results.begin(a, 'next')
    expect(context.getState()).toMatchObject({ resultsColumnProfile: true, resultsProfileSelectedOnly: true, resultsRowSize: false })
    expect(context.getState()).toMatchObject({ resultsTabs: false, resultsWhitespaceSpaces: true, resultsSortTextChars: true })
    expect(await commands.execute('output.toggleColumnProfile', argsFor(tools), 'menu')).toBe(false)
    expect(commands.isToggled('output.toggleColumnProfile')).toBe(true)
    documents.activate(b)
    await commands.execute('output.toggleColumnProfile', undefined, 'palette')
    await commands.execute('output.closeColumnProfile', argsFor(panel), 'menu')
    expect(context.getState().resultsColumnProfile).toBe(true)
    expect(commands.isToggled('output.toggleColumnProfile', { tabId: a })).toBe(false)
    expect(update).not.toHaveBeenCalled()
    await documents.close(a)
    expect(output.get(a).grid).toBeUndefined()
    expect(await commands.execute('output.toggleRowSize', { tabId: a }, 'toolbar')).toBe(false)
    expect(context.getState().resultsRowSize).toBe(true)
  })

  it('keeps Results in place while a query that showed it runs again, and turns to Messages once, at the end, when no rows came', () => {
    const { results, output, a } = fixture()
    const views = () => [output.get(a).view, ...output.get(a).available]
    results.begin(a, 'first')
    expect(views()).toEqual(['messages', 'messages'])
    results.finish(a, 'first', { summary: summaryOf([descriptor(1)]) })
    expect(views()).toEqual(['results', 'results', 'messages'])
    const seen: ReturnType<typeof views>[] = []
    const stop = output.subscribe(() => { seen.push(views()) })
    results.begin(a, 'again')
    results.addMessage(a, 'A note while it runs.')
    expect(views()).toEqual(['results', 'results', 'messages'])
    expect(seen.every(value => value[0] === 'results')).toBe(true)
    results.finish(a, 'again', { summary: summaryOf([]) })
    stop()
    // Ended without rows, it has no Results view, and the run after it does not either.
    expect(views()).toEqual(['messages', 'messages'])
    results.begin(a, 'third')
    expect(views()).toEqual(['messages', 'messages'])
  })
  it('stays on Messages when the query runs again from there, with Results still beside it', () => {
    const { results, output, a } = fixture()
    results.begin(a, 'first')
    results.finish(a, 'first', { summary: summaryOf([descriptor(1)]) })
    output.show(a, 'messages')
    results.begin(a, 'again')
    expect([output.get(a).view, ...output.get(a).available]).toEqual(['messages', 'results', 'messages'])
  })
  it('opens Execution plan after a run that returned only a plan, though the held Results tab was clicked while it ran', () => {
    const { results, output, a } = fixture()
    const plan = descriptor(1, { kind: 'executionPlan' })
    results.begin(a, 'first')
    results.finish(a, 'first', { summary: summaryOf([descriptor(1)]) })
    results.begin(a, 'again')
    output.show(a, 'results')
    expect(results.getSnapshot()[a]).toMatchObject({ view: 'results', manualView: true })
    results.finish(a, 'again', { summary: { ...summaryOf([]), planSets: [plan] } })
    expect(output.get(a).view).toBe('plan')
    expect(results.getSnapshot()[a].manualView).toBe(false)
  })
  it('holds no earlier Results view for Parse, which returns none, or a discarding run, which has a view of its own', () => {
    const { results, output, a } = fixture()
    const showResults = (queryId: string) => {
      results.begin(a, queryId)
      results.finish(a, queryId, { summary: summaryOf([descriptor(1)]) })
      expect(output.get(a).view).toBe('results')
    }
    showResults('first')
    results.begin(a, 'parse', undefined, { parseOnly: true })
    expect([output.get(a).view, ...output.get(a).available]).toEqual(['messages', 'messages'])
    expect(results.getSnapshot()[a].heldViews).toBeUndefined()
    showResults('second')
    results.begin(a, 'discarding', undefined, { discard: true })
    expect(output.get(a).available).toEqual(['results', 'messages'])
    expect(results.getSnapshot()[a].heldViews).toBeUndefined()
  })
  it('uses live defaults for untouched flags and opens a clicked cell only in its own query', async () => {
    const { commands, documents, settings, results, context, a, b } = fixture()
    await commands.execute('output.toggleRowSize', { tabId: a }, 'toolbar')
    await settings.choose('queryResults.grid.columnProfile', true)
    expect(commands.isToggled('output.toggleColumnProfile', { tabId: a })).toBe(true)
    await commands.execute('output.closeColumnProfile', { tabId: a }, 'toolbar')
    expect(context.getState().resultsColumnProfile).toBe(true)
    results.begin(a, 'first')
    results.finish(a, 'first', { summary: summaryOf([descriptor(1)]) })
    const entry = results.getSnapshot()[a].sets[0].key
    const cell = { entry, row: 0, column: 1 }
    expect(await commands.execute('output.previewCell', { tabId: a, cell }, 'toolbar')).toBe(true)
    expect(cellPreviewRequests.take(a)).toMatchObject(cell)
    expect(context.getState().resultsCellPreview).toBe(false)
    expect(commands.isToggled('output.toggleCellPreview', { tabId: a })).toBe(true)
    expect(commands.isToggled('output.toggleCellPreview', { tabId: b })).toBe(false)
    expect(commands.isToggled('output.toggleColumnProfile', { tabId: a })).toBe(false)
    documents.create('third.sql', '', 'master')
    expect(context.getState()).toMatchObject({ resultsRowSize: true, resultsColumnProfile: true, resultsCellPreview: false })
  })

  it.each(['tabs', 'stacked'])('rechecks an observed grid across reveal and delayed mount in %s', async layout => {
    const f = fixture()
    const { b, results, output } = f
    results.begin(b, 'one')
    await results.finish(b, 'one', { summary: summaryOf([descriptor(7, { index: 0 })]) })
    const make = () => ({ descriptor: { generation: 1, resultId: 7 }, handle: { getSnapshot: () => ({ state: 'complete' }) } })
    let entry = make(), current = true
    vi.spyOn(results, 'currentEntry').mockImplementation(() => entry as never)
    const focus = vi.spyOn(results, 'focusEntry').mockImplementation(() => {})
    const host = { ...f, settings: { getSnapshot: () => ({ values: { 'queryResults.grid.layout': layout } }) } } as never
    const reveal = () => revealRunGrid(host, b, 'entry', () => current)
    expect(reveal()).toBe(true)
    expect(focus).toHaveBeenCalledWith(b, 'entry')
    expect(stackReveals.take(b)).toBe(layout === 'stacked' ? 'entry' : undefined)
    expect(reveal()).toBe(true)
    current = false
    expect(stackReveals.take(b)).toBeUndefined()
    expect(reveal()).toBe(false)
    current = true
    vi.spyOn(output, 'reveal').mockImplementationOnce(() => { entry = make(); return true })
    expect(reveal()).toBe(false)
    expect(focus).toHaveBeenCalledTimes(2)
  })

  it('keeps automatic reveals, hidden changes and notes local, even when a different document is active', () => {
    const { documents, results, output, events, a, b } = fixture()
    expect(output.get(a).shown).toBe(false)
    results.begin(a, 'one')
    events.emit({ type: 'query.started', tabId: a, queryId: 'one' })
    expect(output.get(a)).toMatchObject({ view: 'messages', shown: true, unread: true })
    expect(output.get(b).shown).toBe(false)
    expect(documents.active?.id).toBe(b)
    cleanups.push(output.mount(a, document))
    expect(output.get(a).unread).toBe(false)
    output.hide(a)
    results.addMessage(a, 'same')
    expect(output.get(a)).toMatchObject({ unread: true, shown: false, error: false })
    output.show(a)
    output.hide(a)
    results.setStrip(a, true)
    expect(output.get(a).unread).toBe(false)
    results.addMessage(a, 'same')
    expect(output.get(a).unread).toBe(true)
    results.addMessage(a, 'refused', 'error', true)
    expect(output.get(a)).toMatchObject({ unread: false, shown: true, error: true, view: 'messages' })
    expect(documents.active?.id).toBe(b)
    output.hide(a)
    events.emit({ type: 'query.finished', tabId: a, queryId: 'obsolete' })
    expect(output.get(a).shown).toBe(false)
    events.emit({ type: 'query.finished', tabId: a, queryId: 'one' })
    expect(output.get(a).shown).toBe(true)
    expect(documents.active?.id).toBe(b)
  })

  it('does not reveal at either end of a restored job and forgets that intent on the next run', () => {
    const { results, output, events, a } = fixture()
    results.begin(a, 'restored')
    events.emit({ type: 'query.started', tabId: a, queryId: 'restored', passive: true })
    events.emit({ type: 'query.finished', tabId: a, queryId: 'restored' })
    expect(output.get(a)).toMatchObject({ shown: false, unread: true })
    results.begin(a, 'ordinary')
    events.emit({ type: 'query.started', tabId: a, queryId: 'ordinary' })
    expect(output.get(a).shown).toBe(true)
    output.hide(a)
    events.emit({ type: 'query.finished', tabId: a, queryId: 'restored' })
    expect(output.get(a).shown).toBe(false)
  })

  it('does not resurrect the statistics choice after reset or offer the first pending record', () => {
    const { queries: { statistics }, results, output, a } = fixture()
    results.addMessage(a, 'note')
    statistics.begin(a, 'first', 'c', 'master', false)
    expect(output.get(a).available).toEqual(['messages'])
    statistics.finish(a, 'first')
    expect(output.get(a).available).toEqual(['messages', 'statistics'])
    output.show(a, 'statistics')
    expect(output.get(a).view).toBe('statistics')
    statistics.reset(a)
    expect(output.get(a).view).toBe('messages')
    statistics.begin(a, 'second', 'c', 'master', false)
    statistics.finish(a, 'second')
    expect(output.get(a).view).toBe('messages')
    expect(results.getSnapshot()[a].manualView).toBe(false)
  })

  it('rejects stale unmounts and restores visibility without taking activation', () => {
    const { output, results, workspace, a, b } = fixture()
    results.addMessage(a, 'note')
    output.show(a)
    const stale = output.mount(a, document), current = output.mount(a, document)
    stale()
    expect(output.onScreen(a, 'messages')).toBe(true)
    workspace.switchTo('ssis')
    expect(output.onScreen(a)).toBe(false)
    results.addMessage(a, 'hidden')
    expect(output.get(a).unread).toBe(true)
    workspace.switchTo('sql')
    expect(output.get(a).unread).toBe(false)
    expect(output.onScreen(b)).toBe(false)
    current()
    expect(output.onScreen(a)).toBe(false)
  })

  it('keeps the other 63 query outputs idle when just one group gets a stream of notes', () => {
    const { results, output, documents, editorGroups, a, b } = fixture()
    const ids = [a, b, ...Array.from({ length: 62 }, (_, i) => documents.create('q' + i + '.sql', 'SELECT 1', 'master').id)]
    editorGroups.update({ activeGroup: 'g0', groups: ids.map((id, i) => ({ id: 'g' + i, active: id, documents: [id] })) })
    for (const id of ids) results.addMessage(id, 'ready')
    const idle = ids.slice(1).map(id => output.get(id))
    const find = vi.spyOn(editorGroups, 'groupOf')
    for (let i = 0; i < 200; ++i) results.addMessage(a, 'another')
    expect(ids.slice(1).map(id => output.get(id)).every((value, i) => value === idle[i])).toBe(true)
    expect(new Set(find.mock.calls.map(([id]) => id))).toEqual(new Set([a]))
    find.mockRestore()
  })

  it('checks a navigation guard again after activation and ignores absent targets', () => {
    const { output, documents, a, b } = fixture()
    expect(output.reveal('closed')).toBe(false)
    expect(documents.active?.id).toBe(b)
    expect(output.reveal(a, 'results', () => documents.active?.id === b)).toBe(false)
    expect(output.get(a).shown).toBe(false)
  })

  it('waits for popout styles and a measurable split before selecting an axis', () => {
    const split = document.createElement('div'), sash = document.createElement('div')
    split.append(sash, document.createElement('div'))
    document.body.append(split)
    cleanups.push(() => split.remove())
    split.style.cssText = 'display: block; flex-direction: row'
    Object.defineProperty(split, 'clientWidth', { value: 800 })
    expect(outputGeometry(sash)).toBeUndefined()
    split.style.display = 'flex'
    expect(outputGeometry(sash)?.axis).toBe('right')
    split.style.flexDirection = 'column'
    expect(outputGeometry(sash)).toBeUndefined()
    Object.defineProperty(split, 'clientHeight', { value: 500 })
    expect(outputGeometry(sash)?.axis).toBe('below')
  })

  it('reserves toolbar space before the editor yields and clamps both right columns', () => {
    expect(outputBounds(800, false, 30)).toEqual({ min: 100, max: 680 })
    expect(outputBounds(200, false, 60)).toEqual({ min: 80, max: 80 })
    expect(outputBounds(140, false, 60)).toEqual({ min: 60, max: 60 })
    expect(outputBounds(480, true, 28)).toEqual({ min: 240, max: 240 })
    expect(outputBounds(1024, true, 28)).toEqual({ min: 240, max: 784 })
  })
})
