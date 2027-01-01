import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CommandId } from '../src/shared/commands/catalog'
import { platforms } from '../src/shared/commands/keybindings'
import type { ApiResult, DatabaseInfo } from '../src/shared/contracts'
import { databaseItems, noDefaultDataset } from '../src/renderer/src/contributions/query'
import { CommandHistory, historyKey } from '../src/renderer/src/quickinput/history'
import { registerSsisCanvasController, type SsisCanvasCommandHandler } from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import { QuickInputService, quickInputLimits, type QuickPickItem, type QuickPickOptions } from '../src/renderer/src/quickinput/QuickInputService'
import { objectRow, seeAllObjects } from '../src/renderer/src/contributions/palette'
import { quickSearchHits, quickSearchId } from '../src/renderer/src/search/ObjectSearchService'
import type { ObjectSearchHit } from '../src/shared/explorer/search'
import { quickInputKeyAction, resultStatus, type QuickInputKeyEvent } from '../src/renderer/src/quickinput/view-model'
import { deferred, TestEditor } from './fixtures/documents'
import { connectionInfo, connectionOptions, fakeFocus, manualTimers, memoryStorage, readyBackend, workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); vi.restoreAllMocks(); vi.unstubAllGlobals() })
const settle = () => new Promise(resolve => setImmediate(resolve))
/** Waits for a search's answer: it is asked after the service's pause in typing, on real timers, so the wait is generous. */
const landed = (check: () => void) => vi.waitFor(check, { timeout: 15_000 })

function controller(focused: unknown = 'editor') {
  const focus = fakeFocus(focused), clock = manualTimers()
  const service = new QuickInputService(focus.adapter, clock.timers)
  cleanups.push(() => service.dispose())
  const view = () => service.getSnapshot()
  const labels = () => view().rows.map(row => row.item.label)
  const active = () => view().rows[view().activeIndex]?.item.id
  return { service, focus: focus.state, clock, view, labels, active }
}
const items = (...labels: string[]): QuickPickItem[] => labels.map(label => ({ id: label, label }))
function options(overrides: Partial<QuickPickOptions<QuickPickItem>> = {}): QuickPickOptions<QuickPickItem> {
  return { ariaLabel: 'Pick', placeholder: 'Type', noun: 'items', items: items('alpha', 'beta', 'gamma'), onDidAccept: () => {}, ...overrides }
}

describe('quick input sessions', () => {
  it('returns focus on accept and cancel, before the accept runs, and not on blur', () => {
    const { service, focus } = controller(), log: string[] = []
    const show = () => {
      focus.focused = 'editor'
      service.show(options({ onDidAccept: item => { log.push(`accept ${item.id} in ${String(focus.focused)}`) }, onDidHide: reason => { log.push(`hide ${reason}`) } }))
      // The view focuses its input.
      focus.focused = 'quick input'
    }
    show()
    service.accept()
    expect(log).toEqual(['hide accept', 'accept alpha in editor'])
    show()
    service.hide('cancel')
    expect(focus.focused).toBe('editor')
    show()
    service.hide('blur')
    expect(focus.focused).toBe('quick input')
    expect(focus.restored).toEqual(['editor', 'editor'])
    expect(log.slice(2)).toEqual(['hide cancel', 'hide blur'])
    expect(service.visible).toBe(false)
    service.hide('cancel')
    expect(log).toHaveLength(4)
  })
  it('replaces an open picker but still returns focus to where it was before the first', () => {
    const { service, focus, view } = controller('grid'), hidden: string[] = []
    service.show(options({ ariaLabel: 'First', onDidHide: reason => { hidden.push(`first ${reason}`) } }))
    focus.focused = 'quick input'
    service.show(options({ ariaLabel: 'Second', onDidHide: reason => { hidden.push(`second ${reason}`) } }))
    expect(hidden).toEqual(['first replace'])
    expect(view()).toMatchObject({ visible: true, ariaLabel: 'Second' })
    service.hide('cancel')
    expect(focus.restored).toEqual(['grid'])
    expect(hidden).toEqual(['first replace', 'second cancel'])
  })
  it('shows a provider\'s own matches after the filtered rows, unfiltered and in its order, and keeps the active row as they land', () => {
    const { service, view, labels, active } = controller(), accepted: string[] = []
    service.show(options({ sort: 'grouped', items: [{ id: 'alpha', label: 'alpha', group: 'letters' }, { id: 'beta', label: 'beta', group: 'letters' }], onDidAccept: item => { accepted.push(item.id) } }))
    service.filter('a')
    service.move('next')
    expect(active()).toBe('beta')
    service.setAnswer({ busy: true, message: { text: 'Indexing', severity: 'info' }, items: [
      { id: 'x', label: 'zzz', group: 'found', ranges: [[1, 2], [2, 9]] }, { id: 'y', label: 'yyy', group: 'found' }, { label: 'no id' } as unknown as QuickPickItem] })
    // Not matched against "a", after the filtered rows, under their own group; a range past the label is dropped.
    expect(view().rows.map(row => [row.group, row.item.label, row.ranges])).toEqual([['letters', 'alpha', [[0, 1]]], [undefined, 'beta', [[3, 4]]], ['found', 'zzz', [[1, 2]]], [undefined, 'yyy', []]])
    expect(view()).toMatchObject({ busy: true, message: { text: 'Indexing', severity: 'info' } })
    expect(active()).toBe('beta')
    // They stay through typing until the provider replaces them, and the filter's first row is active again.
    service.filter('al')
    expect(labels()).toEqual(['alpha', 'zzz', 'yyy'])
    service.move('last')
    service.setAnswer({ items: [{ id: 'y', label: 'yyy', group: 'found' }] })
    expect(labels()).toEqual(['alpha', 'yyy'])
    expect(active()).toBe('y')
    expect(view()).toMatchObject({ busy: false, message: undefined })
    // An answered row that is active only as the first row gives way to a new first row.
    service.filter('zz')
    expect(active()).toBe('y')
    service.setAnswer({ items: [{ id: 'x', label: 'zzz', group: 'found' }, { id: 'y', label: 'yyy', group: 'found' }] })
    expect(active()).toBe('x')
    service.accept()
    expect(accepted).toEqual(['x'])
    // The next picker starts without them, and with none open there is nothing to answer.
    service.setAnswer({ items: [{ id: 'x', label: 'zzz' }] })
    service.show(options())
    expect(labels()).toEqual(['alpha', 'beta', 'gamma'])
  })
  it('moves through rows with wrapping, paging, first, and last', () => {
    const { service, active } = controller()
    service.show(options({ items: items('a', 'b', 'c', 'd', 'e', 'f'), sort: 'none' }))
    expect(active()).toBe('a')
    service.move('previous'); expect(active()).toBe('f')
    service.move('next'); expect(active()).toBe('a')
    service.move('next'); expect(active()).toBe('b')
    service.move('pageNext', 3); expect(active()).toBe('d')
    service.move('pageNext', 3); expect(active()).toBe('f')
    service.move('pagePrevious', 4); expect(active()).toBe('c')
    service.move('pagePrevious', 4); expect(active()).toBe('a')
    service.move('last'); expect(active()).toBe('f')
    service.move('first'); expect(active()).toBe('a')
    service.setActive(99); expect(active()).toBe('f')
    service.filter('zzz')
    service.move('next')
    expect(service.getSnapshot().activeIndex).toBe(-1)
  })
  it('shows the hint of a disabled row and stays open', () => {
    const { service, view } = controller(), accept = vi.fn()
    service.show(options({ items: [{ id: 'x', label: 'Execute', disabled: true, disabledHint: 'Connect first.' }, { id: 'y', label: 'Other', disabled: true }, { id: 'z', label: 'Fine' }], sort: 'none', onDidAccept: accept }))
    service.accept()
    expect(view().message).toEqual({ text: 'Execute · Connect first.', severity: 'info' })
    // A click on another disabled row makes it the active one, so the reason and the highlight are about the same row.
    service.accept(1)
    expect(view()).toMatchObject({ activeIndex: 1, message: { text: '“Other” is not available right now.' } })
    service.move('next')
    expect(view().message).toBeUndefined()
    expect(view().visible).toBe(true)
    expect(accept).not.toHaveBeenCalled()
    service.accept(2)
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({ id: 'z' }))
  })
  it('ignores an accept that began in an earlier picker', () => {
    const { service, view } = controller(), picked = vi.fn()
    service.show(options({ onDidAccept: () => service.show(options({ items: items('server-a'), onDidAccept: picked })) }))
    const first = view().session
    service.accept(0, first)
    expect(view()).toMatchObject({ visible: true, rows: [{ item: { id: 'server-a' } }] })
    // The second click of a double-click, or a press that began in the first picker.
    service.accept(0, first)
    expect(picked).not.toHaveBeenCalled()
    expect(service.visible).toBe(true)
    service.accept(0, view().session)
    expect(picked).toHaveBeenCalledOnce()
  })
  it('reports failing callbacks without breaking the widget', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { service } = controller()
    service.show(options({ onDidAccept: () => { throw new Error('sync') }, onDidHide: () => { throw new Error('hide') }, onDidChangeValue: () => { throw new Error('value') } }))
    service.filter('a')
    service.accept()
    service.show(options({ onDidAccept: async () => { throw new Error('async') } }))
    service.accept()
    await settle()
    expect(error.mock.calls.map(call => (call[1] as Error).message)).toEqual(['value', 'hide', 'sync', 'async'])
    expect(service.visible).toBe(false)
  })
  it('writes the input only when asked, and keeps a typed mode switch as it is', () => {
    const { service, view } = controller()
    service.show(options({ value: '>', prefix: '>' }))
    const opened = view().input
    expect(opened).toMatchObject({ value: '>', selection: 'end' })
    service.filter('>al')
    expect(view().input).toBe(opened)
    service.setValue('>al', 'afterPrefix')
    expect(view().input).toMatchObject({ value: '>al', selection: 'afterPrefix', version: opened.version + 1 })
    // A provider switch that keeps the typed value leaves the input alone.
    const typed = view().input
    service.show(options({ value: '>al', prefix: '>' }))
    expect(view().input).toBe(typed)
    service.show(options({ value: '' }))
    expect(view().input).toMatchObject({ value: '', selection: 'end', version: typed.version + 1 })
    service.setValue('x'.repeat(300), 'all')
    expect(view().input.value).toHaveLength(256)
    expect(service.value).toHaveLength(256)
  })
  it('resolves pick with the accepted item, or undefined', async () => {
    const { service } = controller(), hidden = vi.fn()
    const picked = service.pick({ ariaLabel: 'Pick', placeholder: '', noun: 'items', items: items('one', 'two'), onDidHide: hidden })
    service.move('next')
    service.accept()
    await expect(picked).resolves.toMatchObject({ id: 'two' })
    const cancelled = service.pick({ ariaLabel: 'Pick', placeholder: '', noun: 'items', items: items('one') })
    service.hide('cancel')
    await expect(cancelled).resolves.toBeUndefined()
    expect(hidden).toHaveBeenCalledWith('accept')
  })
  it('hides on dispose without returning focus, and ignores later requests', async () => {
    const { service, focus } = controller(), hidden = vi.fn()
    let signal: AbortSignal | undefined
    service.show(options({ items: value => { signal = value; return new Promise(() => {}) }, onDidHide: hidden }))
    service.dispose()
    expect(hidden).toHaveBeenCalledWith('cancel')
    expect(signal?.aborted).toBe(true)
    expect(focus.restored).toEqual([])
    service.show(options())
    expect(service.visible).toBe(false)
    await expect(service.pick(options())).resolves.toBeUndefined()
  })
  it('publishes visibility separately, only when the widget opens or closes', () => {
    const { service } = controller(), changes = vi.fn()
    service.visibility.subscribe(changes)
    service.show(options())
    service.filter('a'); service.move('next'); service.show(options())
    expect(changes).toHaveBeenCalledTimes(1)
    expect(service.visibility.getSnapshot().visible).toBe(true)
    service.hide('blur')
    expect(changes).toHaveBeenCalledTimes(2)
    expect(service.visibility.getSnapshot().visible).toBe(false)
  })
})

describe('quick input titles', () => {
  it('name every picker, except quick access, whose box says what it searches', async () => {
    const { service, view } = controller()
    service.show(options({ ariaLabel: 'Change Database' }))
    expect(view().title).toBe('Change Database')
    service.show(options({ ariaLabel: 'Change Database', title: 'Pick one' }))
    expect(view().title).toBe('Pick one')
    service.show(options({ ariaLabel: 'Go to Query', prefix: '' }))
    expect(view().title).toBeUndefined()
  })
})

describe('quick input keys', () => {
  const press = (key: string, modifiers: Partial<QuickInputKeyEvent> = {}): QuickInputKeyEvent =>
    ({ key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, repeat: false, isComposing: false, keyCode: 0, ...modifiers })
  it.each(platforms)('maps list navigation keys on %s', platform => {
    const mac = platform === 'darwin', action = (event: QuickInputKeyEvent) => quickInputKeyAction(event, platform)
    expect(action(press('ArrowDown'))).toEqual({ handled: true, move: 'next' })
    expect(action(press('ArrowUp'))).toEqual({ handled: true, move: 'previous' })
    expect(action(press('PageDown'))).toEqual({ handled: true, move: 'pageNext' })
    expect(action(press('PageUp'))).toEqual({ handled: true, move: 'pagePrevious' })
    // ⌘↓ and ⌘↑ go to the ends of the list on macOS; elsewhere Meta+Arrow is the system's.
    expect(action(press('ArrowDown', { metaKey: true }))).toEqual(mac ? { handled: true, move: 'last' } : { handled: false })
    expect(action(press('ArrowUp', { metaKey: true }))).toEqual(mac ? { handled: true, move: 'first' } : { handled: false })
    // Ctrl+Home and Ctrl+End do that on Windows and Linux; on macOS they, like Home and End, stay with the caret.
    expect(action(press('Home', { ctrlKey: true }))).toEqual(mac ? { handled: false } : { handled: true, move: 'first' })
    expect(action(press('End', { ctrlKey: true }))).toEqual(mac ? { handled: false } : { handled: true, move: 'last' })
    for (const key of ['Home', 'End']) expect(action(press(key)), key).toEqual({ handled: false })
    // Modified arrows select text or move the caret.
    for (const modifier of ['shiftKey', 'altKey', 'ctrlKey'] as const) expect(action(press('ArrowDown', { [modifier]: true })), modifier).toEqual({ handled: false })
  })
  it.each(platforms)('accepts on a single plain Enter, cancels on Escape, keeps Tab, and leaves IME keys alone on %s', platform => {
    const action = (event: QuickInputKeyEvent) => quickInputKeyAction(event, platform)
    expect(action(press('Enter'))).toEqual({ handled: true, accept: true })
    expect(action(press('Enter', { repeat: true }))).toEqual({ handled: true })
    for (const modifier of ['shiftKey', 'altKey', 'ctrlKey', 'metaKey'] as const) expect(action(press('Enter', { [modifier]: true })), modifier).toEqual({ handled: false })
    expect(action(press('Escape'))).toEqual({ handled: true, cancel: true })
    expect(action(press('Tab'))).toEqual({ handled: true })
    expect(action(press('Tab', { shiftKey: true }))).toEqual({ handled: true })
    for (const event of [press('Enter', { isComposing: true }), press('Enter', { keyCode: 229 }), press('Escape', { isComposing: true }), press('ArrowDown', { keyCode: 229 })]) {
      expect(action(event)).toEqual({ handled: false })
    }
    expect(action(press('a'))).toEqual({ handled: false })
    expect(action(press('Backspace'))).toEqual({ handled: false })
  })
  it('announces the number of rows, or no match, and leaves a failed load to its message', () => {
    const row = { item: { id: 'a', label: 'a' }, ranges: [], descriptionRanges: [] }
    expect(resultStatus({ rows: [row], loading: false, noun: 'databases' })).toBe('1 result')
    expect(resultStatus({ rows: Array.from({ length: 1200 }, () => row), loading: false, noun: 'databases' })).toBe('1,200 results')
    expect(resultStatus({ rows: [], loading: false, noun: 'databases' })).toBe('No matching databases')
    expect(resultStatus({ rows: [], loading: true, noun: 'databases' })).toBe('')
    expect(resultStatus({ rows: [], loading: false, noun: 'databases', message: { text: 'Could not load databases: Timeout.', severity: 'error' } })).toBe('')
    expect(resultStatus({ rows: [], loading: false, noun: 'items', message: { text: 'Only the first 50,000 items can be searched', severity: 'info' } })).toBe('No matching items')
  })
})

describe('quick input loading', () => {
  it('shows busy only after 150 ms, then the loaded rows with the requested active row', async () => {
    const { service, clock, view, labels, active } = controller(), load = deferred<readonly QuickPickItem[]>()
    service.show(options({ items: () => load.promise, activeId: 'beta' }))
    expect(view()).toMatchObject({ loading: true, busy: false, rows: [] })
    service.accept()
    clock.advance(149)
    expect(view().busy).toBe(false)
    clock.advance(1)
    expect(view().busy).toBe(true)
    load.resolve(items('alpha', 'beta'))
    await settle()
    expect(view()).toMatchObject({ loading: false, busy: false })
    expect(labels()).toEqual(['alpha', 'beta'])
    expect(active()).toBe('beta')
    expect(clock.pending.size).toBe(0)
  })
  it('filters loaded rows with what was typed while loading', async () => {
    const { service, labels } = controller(), load = deferred<readonly QuickPickItem[]>()
    service.show(options({ items: () => load.promise }))
    service.filter('ga')
    load.resolve(items('alpha', 'gamma'))
    await settle()
    expect(labels()).toEqual(['gamma'])
  })
  it('aborts on hide and drops results that arrive after a hide or a replace', async () => {
    const { service, view, labels } = controller(), first = deferred<readonly QuickPickItem[]>(), second = deferred<readonly QuickPickItem[]>()
    let signal: AbortSignal | undefined
    service.show(options({ items: value => { signal = value; return first.promise } }))
    service.hide('cancel')
    expect(signal?.aborted).toBe(true)
    first.resolve(items('late'))
    await settle()
    expect(view()).toMatchObject({ visible: false, rows: [] })
    service.show(options({ items: () => second.promise }))
    service.show(options({ items: items('current') }))
    second.resolve(items('stale'))
    await settle()
    expect(labels()).toEqual(['current'])
  })
  it('reports a timeout, a rejection, or a throwing provider as a message with no rows, and Enter does nothing', async () => {
    const { service, clock, view } = controller(), accept = vi.fn(), late = deferred<readonly QuickPickItem[]>()
    service.show(options({ noun: 'databases', items: () => late.promise, onDidAccept: accept }))
    clock.advance(30_000)
    expect(view()).toMatchObject({ loading: false, busy: false, rows: [], activeIndex: -1, message: { text: 'Could not load databases: It took longer than 30 seconds.', severity: 'error' } })
    late.resolve(items('late'))
    await settle()
    expect(view().rows).toEqual([])
    service.accept()
    service.filter('anything')
    expect(view()).toMatchObject({ visible: true, rows: [] })
    service.show(options({ noun: 'databases', items: async () => { throw new Error('Login failed for user.') }, onDidAccept: accept }))
    await settle()
    expect(view().message).toEqual({ text: 'Could not load databases: Login failed for user.', severity: 'error' })
    service.show(options({ noun: 'servers', items: () => { throw new Error('Boom.') } }))
    await settle()
    expect(view().message?.text).toBe('Could not load servers: Boom.')
    service.accept()
    expect(accept).not.toHaveBeenCalled()
  })
  it('drops malformed provider rows, and reports a result it cannot read as a failed load', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { service, clock, view } = controller()
    const malformed = [{ id: 'a', label: null }, { id: 'b', label: 'Sales', description: 7 }, { id: 3, label: 'x' }, null, { id: 'c', label: 'Ok', description: 'fine' }] as unknown as QuickPickItem[]
    service.show(options({ noun: 'databases', items: async () => malformed }))
    await settle()
    expect(view().rows.map(row => [row.item.id, row.item.description])).toEqual([['b', undefined], ['c', 'fine']])
    expect(view()).toMatchObject({ loading: false, message: undefined })
    const unreadable = { id: 'x', get label(): string { throw new Error('Unreadable row.') } }
    service.show(options({ noun: 'databases', items: async () => [unreadable] }))
    await settle()
    clock.advance(31_000)
    expect(view()).toMatchObject({ visible: true, loading: false, busy: false, rows: [], message: { text: 'Could not load databases: Unreadable row.', severity: 'error' } })
    service.show(options({ items: [unreadable] }))
    expect(view()).toMatchObject({ visible: true, rows: [], message: { text: 'Could not load items: Unreadable row.', severity: 'error' } })
    expect(error).toHaveBeenCalledTimes(2)
    service.filter('x')
    expect(view()).toMatchObject({ visible: true, rows: [] })
  })
  it('caps labels and descriptions, and accepts the original item', () => {
    const { service, view } = controller(), accept = vi.fn()
    const long = [{ id: '0', label: 'x'.repeat(600), description: 'd'.repeat(300) }]
    service.show(options({ items: long, onDidAccept: accept }))
    expect(view().rows[0].item.label).toHaveLength(512)
    expect(view().rows[0].item.description).toHaveLength(256)
    service.accept()
    expect(accept.mock.calls[0][0]).toBe(long[0])
  })
  it('shows at most 5,000 rows but filters every item, so typing reaches the last', () => {
    const { service, view, labels } = controller(), accept = vi.fn()
    const many = [...Array.from({ length: 5000 }, (_, index) => ({ id: String(index), label: `tenant_${String(index).padStart(5, '0')}` })), { id: 'master', label: 'master' }]
    service.show(options({ noun: 'databases', items: many, onDidAccept: accept }))
    expect(view().rows).toHaveLength(quickInputLimits.rows)
    expect(view().message).toEqual({ text: 'Showing 5,000 of 5,001 databases; type to narrow the list', severity: 'info' })
    service.filter('master')
    expect(labels()).toEqual(['master'])
    expect(view().message).toBeUndefined()
    service.accept()
    expect(accept).toHaveBeenCalledWith(many[5000])
    // The message is there only while rows are cut.
    service.show(options({ noun: 'databases', items: many }))
    service.filter('tenant')
    expect(view()).toMatchObject({ message: undefined })
    expect(view().rows).toHaveLength(5000)
    service.filter('t')
    expect(view().message?.text).toBe('Showing 5,000 of 5,001 databases; type to narrow the list')
    // Beyond what a picker keeps at all, the list says so.
    const huge = Array.from({ length: quickInputLimits.items + 1 }, (_, index) => ({ id: String(index), label: `row ${index}` }))
    service.show(options({ items: huge }))
    expect(view().message?.text).toBe('Only the first 50,000 items can be searched')
    service.filter(`row ${quickInputLimits.items - 1}`)
    expect(labels()).toEqual([`row ${quickInputLimits.items - 1}`])
  })
  it('lists system databases first, so the rows shown at once always include them', () => {
    const tenants = Array.from({ length: 6000 }, (_, index): DatabaseInfo => ({ name: `tenant_${index}`, isSystem: false, isSnapshot: false }))
    const system = ['master', 'model', 'msdb', 'tempdb'].map((name): DatabaseInfo => ({ name, isSystem: true, isSnapshot: false }))
    const rows = databaseItems([...tenants, { name: 'tenant_snap', isSystem: false, isSnapshot: true }, ...system])
    expect(rows.slice(0, 5).map(row => [row.label, row.group])).toEqual([['master', 'System databases'], ['model', 'System databases'], ['msdb', 'System databases'], ['tempdb', 'System databases'], ['tenant_0', 'Databases']])
    expect(rows.at(-1)).toMatchObject({ label: 'tenant_snap', group: 'Database snapshots' })
    const { service, labels } = controller()
    service.show(options({ noun: 'databases', items: rows }))
    expect(labels().slice(0, 4)).toEqual(['master', 'model', 'msdb', 'tempdb'])
    // A BigQuery query's datasets keep BigQuery's order, after no default dataset, which clears the query's.
    const datasets = databaseItems([{ name: 'sales', isSystem: false, isSnapshot: false }, { name: 'archive', isSystem: false, isSnapshot: false }], true)
    expect(datasets.map(row => [row.id, row.label])).toEqual([['', noDefaultDataset], ['sales', 'sales'], ['archive', 'archive']])
  })
})

describe('quick input filtering', () => {
  it('narrows incrementally to the same rows as a full filter', () => {
    const words = ['save', 'execute', 'query', 'file', 'layout', 'reset', 'database', 'change', 'server', 'connect', 'Cancel', 'next', 'Word', 'wrap']
    let seed = 7
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    const pool = Array.from({ length: 300 }, (_, index) => ({ id: String(index), label: Array.from({ length: 1 + Math.floor(random() * 4) }, () => words[Math.floor(random() * words.length)]).join(index % 3 ? ' ' : ': '), keywords: index % 5 ? [] : ['go'], description: `server ${index}` }))
    for (const typed of ['exe', 'sa q', 'change data', 'go', 'cw', 'res lay', 'ser 1', 'qq']) for (const matchOnDescription of [false, true]) {
      const incremental = controller(), full = controller()
      incremental.service.show(options({ items: pool, matchOnDescription }))
      for (let length = 1; length <= typed.length; length++) incremental.service.filter(typed.slice(0, length))
      full.service.show(options({ items: pool, matchOnDescription }))
      full.service.filter(typed)
      expect(incremental.view().rows, typed).toEqual(full.view().rows)
      // Deleting a character widens the search again.
      incremental.service.filter(typed.slice(0, -1)); full.service.filter(typed.slice(0, -1))
      expect(incremental.view().rows, typed).toEqual(full.view().rows)
    }
  })
  it('orders by score, or keeps the provided order and its groups', () => {
    const { service, labels, view } = controller()
    const list: QuickPickItem[] = [{ id: '1', label: 'Cancel Executing Query', group: 'query' }, { id: '2', label: 'Execute', group: 'query' }, { id: '3', label: 'Save', group: 'file' }, { id: '4', label: 'Save As', group: 'file' }]
    service.show(options({ items: list }))
    expect(view().rows.map(row => row.group)).toEqual(['query', undefined, 'file', undefined])
    service.filter('exe')
    expect(labels()).toEqual(['Execute', 'Cancel Executing Query'])
    expect(view().rows[0].ranges).toEqual([[0, 3]])
    // Ranked rows would repeat group labels, so they go.
    expect(view().rows.map(row => row.group)).toEqual([undefined, undefined])
    service.show(options({ items: list, sort: 'none' }))
    service.filter('e')
    expect(labels()).toEqual(['Cancel Executing Query', 'Execute', 'Save', 'Save As'])
    expect(view().rows.map(row => row.group)).toEqual(['query', undefined, 'file', undefined])
  })
  it('keeps the groups in provided order and ranks within each, with their labels, when grouped', () => {
    const { service, labels, view } = controller()
    const list: QuickPickItem[] = [{ id: '1', label: 'Save As', group: 'file' }, { id: '2', label: 'Execute', group: 'query' }, { id: '3', label: 'Cancel Executing Query', group: 'query' }, { id: '4', label: 'Save', group: 'file' }]
    service.show(options({ items: list, sort: 'grouped' }))
    expect(labels()).toEqual(['Save As', 'Save', 'Execute', 'Cancel Executing Query'])
    expect(view().rows.map(row => row.group)).toEqual(['file', undefined, 'query', undefined])
    service.filter('e')
    // The file group first, as its first item came first; the best match leads each group.
    expect(labels()).toEqual(['Save', 'Save As', 'Execute', 'Cancel Executing Query'])
    expect(view().rows.map(row => row.group)).toEqual(['file', undefined, 'query', undefined])
    service.filter('exe')
    expect(labels()).toEqual(['Execute', 'Cancel Executing Query'])
    expect(view().rows.map(row => row.group)).toEqual(['query', undefined])
  })
  it('leaves out an item matched only by scattered letters when it asks for that, and lists what cannot run last in its group', () => {
    const { service, labels } = controller()
    const list: QuickPickItem[] = [
      { id: '1', label: 'Copy Operations with Headers', group: 'commands', skipScattered: true }, { id: '2', label: 'Order Tabs', group: 'commands', disabled: true, skipScattered: true },
      { id: '3', label: 'Recent Orders', group: 'commands', skipScattered: true }, { id: '4', label: 'Only Reader Seats', group: 'queries' }
    ]
    service.show(options({ items: list, sort: 'grouped' }))
    service.filter('order')
    expect(labels()).toEqual(['Recent Orders', 'Order Tabs', 'Only Reader Seats'])
    service.filter('orders')
    expect(labels()).toEqual(['Recent Orders', 'Only Reader Seats'])
    // Another word can still make it a match, as when the whole filter is typed at once.
    service.filter('orders head')
    expect(labels()).toEqual(['Copy Operations with Headers'])
  })
  it('puts recently used rows first while the filter is empty, and prefers them on ties', () => {
    const { service, labels, view } = controller()
    service.show(options({ noun: 'commands', items: items('Load Layout', 'Reset Layout', 'Save Layout', 'Zoom'), recentIds: ['Zoom', 'Save Layout', 'gone', 'Zoom'] }))
    expect(labels()).toEqual(['Zoom', 'Save Layout', 'Load Layout', 'Reset Layout'])
    expect(view().rows.map(row => row.group)).toEqual(['Recently used', undefined, 'Other commands', undefined])
    service.filter('layout')
    expect(labels()).toEqual(['Save Layout', 'Load Layout', 'Reset Layout'])
    expect(view().rows.every(row => row.group === undefined)).toBe(true)
    service.show(options({ items: items('b', 'a'), recentIds: ['none'] }))
    expect(view().rows.map(row => [row.item.label, row.group])).toEqual([['b', undefined], ['a', undefined]])
  })
  it('matches descriptions when asked, below label matches', () => {
    const { service, view } = controller()
    const list = [{ id: '1', label: 'SQLQuery1.sql', description: 'server-a · AppData' }, { id: '2', label: 'AppData.sql', description: 'server-b · master' }]
    service.show(options({ items: list }))
    service.filter('appdata')
    expect(view().rows.map(row => row.item.id)).toEqual(['2'])
    service.show(options({ items: list, matchOnDescription: true }))
    service.filter('appdata')
    expect(view().rows.map(row => [row.item.id, row.ranges, row.descriptionRanges])).toEqual([['2', [[0, 7]], []], ['1', [], [[11, 18]]]])
  })
  it('filters after the prefix, makes the first row active, and reports the active item', () => {
    const { service, active } = controller(), changes: (string | undefined)[] = []
    service.show(options({ prefix: '>', value: '>', activeId: 'gamma', onDidChangeActive: item => { changes.push(item?.id) } }))
    expect(active()).toBe('gamma')
    service.filter('>a')
    expect(active()).toBe('alpha')
    service.move('next')
    service.filter('>zz')
    service.filter('>zzz')
    expect(changes).toEqual(['gamma', 'alpha', 'beta', undefined])
  })
})

describe('command history', () => {
  it('reads only valid, known, unique ids within the limits', () => {
    const read = (value: string) => new CommandHistory(memoryStorage({ [historyKey]: value })).ids
    expect(read(JSON.stringify(['file.new', 'nope', 'layout.reset', 'file.new', 42, '__proto__']))).toEqual(['file.new', 'layout.reset'])
    expect(read('{not json')).toEqual([])
    expect(read(JSON.stringify({ 0: 'file.new' }))).toEqual([])
    expect(read(JSON.stringify(['file.new', ...'x'.repeat(4100).split('')]))).toEqual([])
    expect(read(JSON.stringify(Array.from({ length: 60 }, (_, index) => index % 2 ? 'file.new' : 'file.open')))).toEqual(['file.open', 'file.new'])
    expect(new CommandHistory(undefined).ids).toEqual([])
    expect(new CommandHistory({ getItem: () => { throw new Error('blocked') }, setItem: () => {} }).ids).toEqual([])
  })
  it('records the latest first, keeps 50, and survives a failing write', () => {
    const storage = memoryStorage(), history = new CommandHistory(storage)
    history.record('file.new'); history.record('layout.reset'); history.record('file.new')
    history.record('bogus' as CommandId)
    expect(history.ids).toEqual(['file.new', 'layout.reset'])
    expect(JSON.parse(storage.values.get(historyKey)!)).toEqual(['file.new', 'layout.reset'])
    const failing = new CommandHistory({ getItem: () => null, setItem: () => { throw new Error('quota') } })
    failing.record('file.save')
    expect(failing.ids).toEqual(['file.save'])
    expect(new CommandHistory(storage).ids).toEqual(['file.new', 'layout.reset'])
  })
})

function palette(options: Parameters<typeof workbenchFixture>[0] = {}) {
  const fixture = workbenchFixture(options)
  cleanups.push(fixture.dispose)
  const view = () => fixture.quickInput.getSnapshot()
  const labels = () => view().rows.map(row => row.item.label)
  const row = (label: string) => view().rows.find(entry => entry.item.label === label)
  const key = (id: CommandId) => fixture.commands.execute(id, undefined, 'keybinding')
  return { ...fixture, view, labels, row, key }
}

describe('command palette', () => {
  it('requires a shown package for SSIS canvas commands and routes Execute and Stop to that package only (UI-658)', async () => {
    const { key, view, workspace, ssisStudio, ssisDocuments, commands, quickInput } = palette()
    workspace.switchTo('ssis')
    vi.spyOn(ssisStudio.context, 'getSnapshot').mockReturnValue({ solutionOpen: true, trusted: true, hasDirty: false })
    vi.spyOn(ssisStudio, 'activeProjectId').mockReturnValue('proj')
    vi.spyOn(ssisStudio, 'projectById').mockReturnValue({ id: 'proj', state: 'loaded' } as ReturnType<typeof ssisStudio.projectById>)
    // Another group's controller can still be mounted and running when Project.params has focus.
    const otherStop = vi.fn()
    cleanups.push(registerSsisCanvasController({ packageId: 'other', isRunning: () => true, stopExecution: otherStop } as unknown as SsisCanvasCommandHandler))
    ssisDocuments.openProjectParams('proj', 'Project', 'sol')
    await key('workbench.showCommands')
    const item = (id: CommandId) => view().rows.find(row => row.item.id === id)?.item
    const canvas = view().rows.filter(row => row.item.id.startsWith('ssisCanvas.'))
    expect(canvas.length).toBeGreaterThanOrEqual(14)
    for (const { item } of canvas) expect(item, item.id).toMatchObject({ disabled: true, disabledHint: 'Open a package first.' })
    for (const id of ['ssisStudio.newPackage', 'ssisStudio.addExistingPackage'] as const) {
      expect(item(id)).toBeDefined()
      expect(item(id)?.disabled).toBeFalsy()
    }
    quickInput.hide('cancel')
    expect(await key('ssisCanvas.stopExecution')).toBe(false)
    expect(otherStop).not.toHaveBeenCalled()

    let running = false
    const runPackage = vi.fn(() => { running = true }), stopExecution = vi.fn(() => { running = false })
    ssisDocuments.openPackage({ id: 'pkg', name: 'Load.dtsx' })
    const unavailable = registerSsisCanvasController({
      packageId: 'pkg', isReady: () => false, isRunning: () => running, runPackage, stopExecution
    } as unknown as SsisCanvasCommandHandler)
    try {
      await key('workbench.showCommands')
      expect(item('ssisCanvas.runPackage')).toMatchObject({ disabled: true, disabledHint: 'The package designer is unavailable.' })
      quickInput.hide('cancel')
      expect(await key('ssisCanvas.runPackage')).toBe(false)
      expect(runPackage).not.toHaveBeenCalled()
      running = true
      expect(await key('ssisCanvas.stopExecution')).toBe(true)
      expect(running).toBe(false)
    } finally { unavailable() }
    for (const packageId of ['pkg', 'df:pkg']) {
      const unregister = registerSsisCanvasController({ packageId, isRunning: () => running, runPackage, stopExecution } as unknown as SsisCanvasCommandHandler)
      try {
        await key('workbench.showCommands')
        expect(item('ssisCanvas.runPackage')?.disabled).toBeFalsy()
        expect(item('ssisCanvas.stopExecution')).toMatchObject({ disabled: true, disabledHint: 'The active package is not running.' })
        quickInput.hide('cancel')
        expect(await key('ssisCanvas.runPackage')).toBe(true)
        expect(running).toBe(true)
        expect(commands.isEnabled('ssisCanvas.runPackage')).toBe(false)
        expect(await key('ssisCanvas.stopExecution')).toBe(true)
        expect(running).toBe(false)
        expect(otherStop).not.toHaveBeenCalled()
      } finally { unregister() }
    }
  })

  it('names tab navigation and its disabled hints for the active workspace (UI-661)', async () => {
    const { key, row, quickInput, workspace, ssisDocuments } = palette()
    workspace.switchTo('ssis')
    await key('workbench.showCommands')
    expect(row('View: Go to Tab 1')?.item.disabledHint).toBe('Open a tab first.')
    expect(row('View: Go to Last Tab')?.item.disabledHint).toBe('Open a tab first.')
    quickInput.hide('cancel')
    ssisDocuments.openProjectParams('proj', 'Project', 'sol')
    await key('workbench.showCommands')
    for (const title of ['Next Tab', 'Previous Tab', 'Move Tab Left', 'Move Tab Right']) {
      expect(row('View: ' + title)?.item.disabledHint).toBe('Open a second tab first.')
    }
    expect(row('View: Go to Tab 1')?.item.disabled).toBeFalsy()
    expect(row('View: Go to Tab 8')?.item.disabledHint).toBe('Open 8 tabs first.')
    quickInput.hide('cancel')
    workspace.switchTo('sql')
    await key('workbench.showCommands')
    expect(row('View: Go to Query 1')?.item.disabledHint).toBe('Open a query first.')
    expect(row('View: Move Query Right')?.item.disabledHint).toBe('Open a second query first.')
  })

  it('opens on F1 with every palette command, its key, and why it is unavailable', async () => {
    const { key, view, labels, row, context, quickInput } = palette()
    expect(context.getState().quickInputVisible).toBe(false)
    await key('workbench.showCommands')
    expect(view()).toMatchObject({ visible: true, ariaLabel: 'Command Palette', placeholder: 'Type the name of a command to run', prefix: '>', input: { value: '>', selection: 'end' } })
    expect(context.getState().quickInputVisible).toBe(true)
    // What can run now comes first, each part by name.
    const usable = view().rows.filter(row => !row.item.disabled).length, byName = (values: string[]) => [...values].sort((a, b) => a.localeCompare(b, 'en'))
    expect(usable).toBeGreaterThan(12)
    expect(view().rows.slice(0, usable).every(row => !row.item.disabled)).toBe(true)
    expect(labels()).toEqual([...byName(labels().slice(0, usable)), ...byName(labels().slice(usable))])
    expect(labels()).not.toContain('Show All Commands')
    expect(labels()).not.toContain('Close Window')
    expect(row('File: New Query')?.item).toMatchObject({ id: 'file.new', icon: 'new-file', keybinding: { text: 'Ctrl+N', aria: 'Control+N' } })
    expect(row('File: New Query')?.item.disabled).toBeUndefined()
    expect(row('Edit: Comment Selection')?.item.keybinding?.parts).toEqual(['Ctrl+K', 'Ctrl+C'])
    expect(row('Query: Execute')?.item).toMatchObject({ disabled: true, disabledHint: 'Open a query, wait for its running query to finish, and reconnect a lost connection.' })
    expect(row('Query: Change Connection…')?.item).toMatchObject({ disabled: true, disabledHint: undefined })
    quickInput.accept(view().rows.findIndex(entry => entry.item.label === 'Query: Change Connection…'))
    expect(view().message?.text).toBe('“Query: Change Connection…” is not available right now.')
    expect(row('Go to Query…')?.item).toMatchObject({ disabled: true, disabledHint: 'No queries are open.', keybinding: { text: 'Ctrl+P' } })
  })
  it('offers Toggle Developer Tools in the palette and in View, as every build does', async () => {
    const { key, labels, menus, commands } = palette()
    await key('workbench.showCommands')
    expect(labels()).toContain('Developer: Toggle Developer Tools')
    expect(labels()).toContain('Developer: Reload Window')
    const view = menus.resolve('view').flatMap(item => item.kind === 'command' ? [item.id] : [])
    expect(view).toEqual(expect.arrayContaining(['developer.reloadWindow', 'developer.toggleDevTools']))
    expect(commands.isEnabled('developer.toggleDevTools')).toBe(true)
  })
  it('runs the accepted command from the palette after returning focus, and remembers it', async () => {
    const { key, quickInput, documents, history, focus, commands } = palette()
    const sources: string[] = []
    commands.onWillExecute(event => sources.push(`${event.id} ${event.source} focus ${String(focus.focused)}`))
    focus.focused = 'grid'
    await key('workbench.showCommands')
    focus.focused = 'quick input'
    quickInput.filter('>new query')
    expect(quickInput.getSnapshot().rows[0].item.label).toBe('File: New Query')
    quickInput.accept()
    await settle()
    expect(documents.getSnapshot().documents).toHaveLength(1)
    expect(quickInput.visible).toBe(false)
    expect(history.ids).toEqual(['file.new'])
    expect(sources).toEqual(['workbench.showCommands keybinding focus grid', 'file.new palette focus grid'])
  })
  it('finds Pin Object and Unpin Object by their former Server Favorites names', async () => {
    const { key, quickInput, view, row } = palette()
    await key('workbench.showCommands')
    const pin = { id: 'explorer.pinObject', label: 'Object Explorer: Pin Object' }
    const unpin = { id: 'explorer.unpinObject', label: 'Object Explorer: Unpin Object' }
    expect(row('Object Explorer: Clear Pinned Objects')?.item.id).toBe('explorer.clearPinnedObjects')
    quickInput.filter('>Pin to Server Favorites')
    expect(view().rows[0]?.item).toMatchObject(pin)
    quickInput.filter('>Unpin from Server Favorites')
    expect(view().rows[0]?.item).toMatchObject(unpin)
    quickInput.filter('>Server Favorites')
    expect(row(pin.label)?.item.id).toBe(pin.id)
    expect(row(unpin.label)?.item.id).toBe(unpin.id)
  })
  it('titles Select Top Rows in the palette with the Options value, and in custom menus too', async () => {
    const { key, quickInput, menus, api, connect, explorer } = palette({ settings: { 'objectExplorer.selectTopRows': 50 } })
    await key('workbench.showCommands')
    quickInput.filter('>select top')
    expect(quickInput.getSnapshot().rows[0].item.label).toBe('Object Explorer: Select Top 50 Rows')
    // A table's menu, as a right-click on dbo.Orders opens it (it selects the row first).
    api.push(readyBackend())
    connect(connectionInfo('server-a'))
    const find = async (label: string) => { let id: number | undefined; await vi.waitFor(() => { id = explorer.getSnapshot().rows.nodes.find(node => node?.label === label)?.id; expect(id).toBeDefined() }); return id! }
    for (const label of ['Databases', 'AppData', 'Tables']) explorer.expand(await find(label))
    const orders = await find('dbo.Orders')
    explorer.select(orders)
    const table = menus.resolve('explorer.context', { kind: 'explorer', node: explorer.menuNode(orders)! })
    expect(table.flatMap(item => item.kind === 'command' && item.id === 'explorer.selectTopRows' ? [item.title] : [])).toEqual(['Select Top 50 Rows'])
  })
  it('switches mode by prefix, keeping the value, and returns to Go to Query when the prefix is deleted', async () => {
    const { key, quickInput, view, labels, documents, focus } = palette()
    documents.create('a.sql', '', 'master')
    await key('workbench.showCommands')
    focus.focused = 'quick input'
    quickInput.filter('')
    expect(view()).toMatchObject({ ariaLabel: 'Go to Query', prefix: '' })
    expect(labels()).toEqual(['a.sql'])
    quickInput.filter('?')
    expect(view()).toMatchObject({ ariaLabel: 'Quick Access Help', prefix: '?' })
    expect(view().rows.map(row => [row.item.label, row.item.description, row.item.keybinding?.text])).toEqual([['…', 'Go to Query', 'Ctrl+P'], ['>', 'Run Command', 'Ctrl+Shift+P']])
    // Screen readers hear the key too, as the row shows it.
    expect(view().rows.map(row => row.item.ariaLabel)).toEqual(['Go to Query, type a query name, Control+P', 'Run Command, type > and a command name, Control+Shift+P'])
    quickInput.move('next')
    quickInput.accept()
    expect(view()).toMatchObject({ visible: true, ariaLabel: 'Command Palette', input: { value: '>', selection: 'end' } })
    quickInput.filter('?')
    quickInput.accept()
    expect(view()).toMatchObject({ visible: true, ariaLabel: 'Go to Query', input: { value: '' } })
    quickInput.filter('@sales')
    expect(view()).toMatchObject({ ariaLabel: 'Go to Query', rows: [] })
    quickInput.hide('cancel')
    // Every switch kept the original focus target.
    expect(focus.restored).toEqual(['editor'])
  })
  it('selects in place when its own key is pressed again, and switches modes with the other key', async () => {
    const { key, quickInput, view, documents } = palette()
    documents.create('a.sql', '', 'master')
    await key('workbench.showCommands')
    const session = view().session
    quickInput.filter('>exe')
    await key('workbench.showCommands')
    expect(view()).toMatchObject({ session, input: { value: '>exe', selection: 'afterPrefix' } })
    await key('workbench.quickOpen')
    expect(view()).toMatchObject({ ariaLabel: 'Go to Query', input: { value: '', selection: 'end' } })
    quickInput.filter('a.s')
    const goTo = view().session
    await key('workbench.quickOpen')
    expect(view()).toMatchObject({ session: goTo, input: { value: 'a.s', selection: 'all' } })
    await key('workbench.showCommands')
    expect(view()).toMatchObject({ ariaLabel: 'Command Palette', input: { value: '>' } })
  })
  it('closes before any other command runs, returning focus first', async () => {
    const { key, quickInput, focus, documents, commands, events } = palette()
    let focusWhenRun: unknown
    events.subscribe(event => { if (event.type === 'documents.activated') focusWhenRun = focus.focused })
    focus.focused = 'editor'
    await key('workbench.showCommands')
    focus.focused = 'quick input'
    await key('file.new')
    expect(quickInput.visible).toBe(false)
    expect(focusWhenRun).toBe('editor')
    expect(focus.restored).toEqual(['editor'])
    expect(documents.getSnapshot().documents).toHaveLength(1)
    await key('workbench.showCommands')
    await commands.execute('layout.reset', undefined, 'menu')
    expect(quickInput.visible).toBe(false)
  })
  it.each(platforms)('stays open for Undo and Redo from the menu on %s, so they act on its input and not the editor', async platform => {
    const { key, quickInput, focus, commands, documents } = palette({ platform })
    // shell.ts reads the DOM focus: the quick input's <input>, or Monaco's text area once focus returns to the editor.
    class FakeElement { isContentEditable = false; constructor(readonly inEditor: boolean) {} matches(selector: string) { return selector === 'input, textarea' } closest(selector: string) { return this.inEditor && selector === '.monaco-editor' ? this : null } }
    const field = new FakeElement(false), editorText = new FakeElement(true), execCommand = vi.fn()
    vi.stubGlobal('HTMLElement', FakeElement)
    vi.stubGlobal('document', { get activeElement() { return focus.focused === 'quick input' ? field : editorText }, execCommand, querySelector: () => null })
    documents.create('a.sql', 'SELECT 7;', 'master')
    await key('workbench.showCommands')
    focus.focused = 'quick input'
    quickInput.filter('>abc')
    // ⌘Z in the input on macOS, or Edit › Undo clicked while the input keeps focus.
    await expect(commands.execute('edit.undo', undefined, 'menu')).resolves.toBe(true)
    await expect(commands.execute('edit.redo', undefined, 'menu')).resolves.toBe(true)
    expect(quickInput.visible).toBe(true)
    expect(focus.restored).toEqual([])
    expect(execCommand.mock.calls).toEqual([['undo'], ['redo']])
    await commands.execute('layout.reset', undefined, 'menu')
    expect(quickInput.visible).toBe(false)
  })
  it.each(platforms)('stays open for Select All and Delete from the menu on %s, which then act on its input', async platform => {
    const { key, quickInput, focus, commands, documents, api } = palette({ platform })
    documents.create('a.sql', 'SELECT 7;', 'master')
    await key('workbench.showCommands')
    focus.focused = 'quick input'
    quickInput.filter('>abc')
    // ⌘A in the input on macOS arrives as the menu bar's Select All, and Edit › Delete runs from there too.
    await expect(commands.execute('edit.selectAll', undefined, 'menu')).resolves.toBe(true)
    await expect(commands.execute('edit.delete', undefined, 'menu')).resolves.toBe(true)
    expect(quickInput.visible).toBe(true)
    expect(focus.restored).toEqual([])
    // The editor does not have focus, so Electron's roles act on the focused input.
    expect(api.runRole.mock.calls).toEqual([['selectAll'], ['delete']])
  })
  it('runs Undo and Redo behind an open dialog only on its text fields, never on the editor behind it', async () => {
    const { commands, documents } = palette({ platform: 'darwin' })
    // The menu (⌘Z on macOS) runs them while a dialog is open; shell.ts reads the DOM focus and whether a dialog is open.
    class FakeElement { isContentEditable = false; constructor(readonly text: boolean, readonly inDialog: boolean) {} matches(selector: string) { return this.text && selector === 'input, textarea' } closest(selector: string) { return this.inDialog && selector === '[aria-modal="true"]' ? this : null } }
    const execCommand = vi.fn(), state = { focused: new FakeElement(false, true), modal: true }
    vi.stubGlobal('HTMLElement', FakeElement)
    vi.stubGlobal('document', { get activeElement() { return state.focused }, execCommand, querySelector: (selector: string) => state.modal && selector === '[aria-modal="true"]' ? {} : null })
    documents.create('a.sql', 'SELECT 42;', 'master')
    const editor = Object.assign(new TestEditor(), { focus: vi.fn(), trigger: vi.fn() })
    documents.bindEditor(editor.asEditor())
    const run = async () => { for (const id of ['edit.undo', 'edit.redo'] as const) await expect(commands.execute(id, undefined, 'menu')).resolves.toBe(true) }
    // The dialog's Cancel button, the page behind it (after a click on the dialog's background), then a field outside it.
    for (const focused of [new FakeElement(false, true), new FakeElement(false, false), new FakeElement(true, false)]) { state.focused = focused; await run() }
    expect(editor.focus).not.toHaveBeenCalled()
    expect(editor.trigger).not.toHaveBeenCalled()
    expect(execCommand).not.toHaveBeenCalled()
    state.focused = new FakeElement(true, true)
    await run()
    expect(execCommand.mock.calls).toEqual([['undo'], ['redo']])
    state.modal = false
    state.focused = new FakeElement(false, false)
    await run()
    expect(editor.trigger.mock.calls).toEqual([['menu', 'undo', null], ['menu', 'redo', null]])
    expect(editor.focus).toHaveBeenCalledTimes(2)
  })
  it('does not open behind a modal dialog', async () => {
    let modal = true
    const { key, quickInput } = palette({ modal: () => modal })
    await expect(key('workbench.showCommands')).resolves.toBe(false)
    expect(quickInput.visible).toBe(false)
    modal = false
    await expect(key('workbench.showCommands')).resolves.toBe(true)
  })
  it('lists recently used commands first, newest first, at most ten', async () => {
    const recent: CommandId[] = ['layout.reset', 'file.new', 'window.results', 'window.editor', 'window.explorer', 'layout.save', 'layout.load', 'edit.undo', 'edit.redo', 'file.open', 'document.next']
    const { key, view, quickInput, history } = palette({ storage: memoryStorage({ [historyKey]: JSON.stringify(recent) }) })
    await key('workbench.showCommands')
    const rows = view().rows
    expect(rows.slice(0, 10).map(row => row.item.id)).toEqual(recent.slice(0, 10))
    expect(rows.map(row => row.group).filter(Boolean)).toEqual(['Recently used', 'Other commands'])
    expect(rows[10].group).toBe('Other commands')
    quickInput.filter('>layout')
    expect(view().rows.map(row => row.item.id)).toEqual(['layout.reset', 'layout.save', 'layout.load'])
    quickInput.filter('>reset layout')
    quickInput.accept()
    await settle()
    expect(history.ids[0]).toBe('layout.reset')
  })
})

describe('Go to Query', () => {
  it('lists open queries most recent first with the previous one active, so Enter switches back', async () => {
    const { key, quickInput, view, documents, connections } = palette()
    connections.add({ ...connectionInfo('server-a'), displayName: 'Production' }, connectionOptions)
    const a = documents.create('a.sql', 'SELECT 1', 'AppData', 'server-a', true), b = documents.create('b.sql', '', 'master', undefined, false, { id: 'f', name: 'b.sql', path: '/tmp/b.sql', encoding: 'utf8', readOnly: false })
    const c = documents.create('c.sql', '', 'master')
    documents.activate(a.id)
    await key('workbench.quickOpen')
    expect(view().rows.map(row => [row.item.label, row.item.description, row.item.tooltip])).toEqual([
      ['a.sql', 'unsaved · Production · AppData', undefined], ['c.sql', 'Disconnected · master', undefined], ['b.sql', 'Disconnected · master', '/tmp/b.sql']])
    expect(view().rows[view().activeIndex].item.id).toBe(c.id)
    quickInput.accept()
    expect(documents.getSnapshot().activeId).toBe(c.id)
    await key('workbench.quickOpen')
    expect(view().rows[view().activeIndex].item.id).toBe(a.id)
    quickInput.filter('produc')
    expect(view().rows.map(row => row.item.id)).toEqual([a.id])
    quickInput.hide('cancel')
    // Closing the active query activates its neighbour, which becomes the most recent.
    await documents.runTask(() => documents.close(c.id))
    await key('workbench.quickOpen')
    expect(view().rows.map(row => row.item.id)).toEqual([b.id, a.id])
  })
})

describe('Search', () => {
  it('omits connection state for Query History but keeps it for an unconnected query without a database', async () => {
    const { key, quickInput, documents, row } = palette()
    documents.create('histor.sql', '', '')
    await key('view.queryHistory')
    await key('workbench.search')
    quickInput.filter('histor')
    expect(row('Query History')?.item.description).toBe('')
    expect(row('histor.sql')?.item.description).toBe('Disconnected')
  })

  it('finds open queries and commands itself and asks Search Objects for the objects, loaded in the tree or not, and reveals a found one', async () => {
    const { key, quickInput, view, labels, documents, explorer, api, connect, host, objectSearch } = palette()
    const a = documents.create('Orders report.sql', '', 'master')
    documents.create('b.sql', '', 'master')
    documents.activate(a.id)
    api.push(readyBackend())
    connect(connectionInfo('server-a'))
    const orders: ObjectSearchHit = { object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, folder: 'tables', label: 'dbo.Orders', range: [4, 6] }
    api.explorerSearch.mockImplementation(async params => {
      const hits = params.text === 'orders' ? [orders] : []
      return { ok: true, value: { hits, total: hits.length * 75, partial: false, elapsedMs: 0, index: { state: 'ready', databases: 1, indexed: 1, objects: 1, modules: 0, cut: 0, skipped: [], definitions: true } } }
    })
    await key('workbench.search')
    expect(view()).toMatchObject({ visible: true, ariaLabel: 'Search', prefix: '' })
    // The previous query is active, as in Go to Query.
    expect(view().rows[view().activeIndex].item.label).toBe('b.sql')
    // Nothing is asked before there is text, and the tree, which has loaded no table, is not what is searched.
    expect(api.explorerSearch).not.toHaveBeenCalled()
    expect(explorer.getSnapshot().rows.nodes.some(node => node?.label === 'dbo.Orders')).toBe(false)
    quickInput.filter('orders')
    // Not the commands that only have o-r-d-e-r-s spread through them, such as Clear Saved Search Indexes.
    const local = [['Open queries', 'Orders report.sql']]
    // The query is there at once, with the way to Search Objects; the progress bar runs until the servers answer.
    expect(view().rows.map(row => [row.group, row.item.label])).toEqual([...local, ['Objects', seeAllObjects]])
    expect(view().busy).toBe(true)
    await landed(() => expect(view().rows.map(row => [row.group, row.item.label])).toEqual([...local, ['Objects', 'dbo.Orders'], [undefined, seeAllObjects]]))
    // Search Objects' own search: names only, approximately too, a few hits from each server.
    expect(api.explorerSearch.mock.calls.at(-1)![0]).toMatchObject({ text: 'orders', in: 'names', match: 'fuzzy', limit: quickSearchHits })
    expect(view().busy).toBe(false)
    // The row shows what the search matched, not what the widget's own matcher would.
    expect(view().rows[1]).toMatchObject({ item: { icon: 'table', description: 'server-a.example › AppData' }, ranges: [[4, 10]] })
    expect(view().rows[2].item.description).toBe('Showing 1 of 75 objects')
    // A BigQuery object's row names it as Search Objects does, without its dataset, which follows its project in the description.
    const bigQuery: ObjectSearchHit = { object: { kind: 'bqTable', project: 'varia-alpha', dataset: 'sales', name: 'orders' }, folder: 'bqTables', label: 'sales.orders', range: [6, 6] }
    expect(objectRow(bigQuery, 'BigQuery')).toEqual({ label: 'orders', description: 'BigQuery › varia-alpha › sales', ranges: [[0, 6]] })
    // New text takes the hits away at once: they answered the text before, and Enter must not reveal one of them.
    quickInput.filter('new query')
    expect(view().rows[0]).toMatchObject({ group: 'Commands', item: { label: 'File: New Query' } })
    expect(labels()).not.toContain('dbo.Orders')
    expect(view().busy).toBe(true)
    await landed(() => expect(view().rows.filter(row => row.item.group === 'Objects').map(row => row.item.label)).toEqual([seeAllObjects]))
    quickInput.filter('orders')
    await landed(() => expect(view().rows[1]?.item.label).toBe('dbo.Orders'))
    // Past the query, to the object.
    quickInput.move('next')
    quickInput.accept()
    // Reveal in Object Explorer: its folders load and open, it is selected, and Object Explorer comes forward with focus, as F8 brings it.
    await landed(() => { const { selected, rows } = explorer.getSnapshot(); expect(rows.nodes.find(node => node?.id === selected)?.label).toBe('dbo.Orders') })
    expect(vi.mocked(host.reveal).mock.calls.at(-1)).toEqual(['explorer', { focus: true }])
    expect(labels()).toEqual([])
    // The search ends with the widget.
    expect(objectSearch.getSnapshot().documents[quickSearchId]).toBeUndefined()
    // The last row takes the text to a Search Objects tab.
    await key('workbench.search')
    quickInput.filter('orders')
    await landed(() => expect(view().rows[1]?.item.label).toBe('dbo.Orders'))
    quickInput.move('previous')
    expect(view().rows[view().activeIndex].item.label).toBe(seeAllObjects)
    quickInput.accept()
    // With Fuzzy Match on, as the rows were found, so the tab's hits include them.
    expect(objectSearch.getSnapshot().documents[documents.getSnapshot().activeId]).toMatchObject({ text: 'orders', scope: 'all', fuzzy: true })
  })
  it('makes a table active by its name, not a command with the same letters spread through it, and lists commands that cannot run last', async () => {
    const { key, quickInput, view, labels, api, connect } = palette()
    api.push(readyBackend())
    connect(connectionInfo('server-a'))
    const orders: ObjectSearchHit = { object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, folder: 'tables', label: 'dbo.Orders', range: [4, 6] }
    api.explorerSearch.mockImplementation(async () => ({ ok: true, value: { hits: [orders], total: 1, partial: false, elapsedMs: 0, index: { state: 'ready', databases: 1, indexed: 1, objects: 1, modules: 0, cut: 0, skipped: [], definitions: true } } }))
    await key('workbench.search')
    quickInput.filter('orders')
    await landed(() => expect(view().rows[view().activeIndex].item.label).toBe('dbo.Orders'))
    expect(labels()).toEqual(['dbo.Orders', seeAllObjects])
    // Real matches stay, the ones that can run first.
    quickInput.filter('order')
    const commands = view().rows.filter(row => row.item.group === 'Commands').map(row => !!row.item.disabled)
    expect(commands).toContain(true)
    expect(commands).toEqual([...commands].sort((a, b) => Number(a) - Number(b)))
    // F1 still finds a command by its letters.
    quickInput.filter('>orders')
    expect(labels()).toContain('Object Explorer: Clear Saved Search Indexes')
  })
  it('switches to commands by prefix and back, and Go to Query or F1 take over', async () => {
    const { key, quickInput, view, documents } = palette()
    documents.create('a.sql', '', 'master')
    await key('workbench.search')
    quickInput.filter('>')
    expect(view()).toMatchObject({ ariaLabel: 'Command Palette', prefix: '>' })
    quickInput.filter('')
    expect(view()).toMatchObject({ ariaLabel: 'Search', prefix: '' })
    quickInput.filter('?')
    expect(view().rows.map(row => [row.item.label, row.item.description])).toEqual([['…', 'Search'], ['>', 'Run Command']])
    quickInput.filter('a.s')
    const session = view().session
    await key('workbench.search')
    expect(view()).toMatchObject({ session, input: { value: 'a.s', selection: 'all' } })
    await key('workbench.quickOpen')
    expect(view()).toMatchObject({ ariaLabel: 'Go to Query', input: { value: '' } })
    quickInput.hide('cancel')
    // F1 on its own deletes back to Go to Query, not Search.
    await key('workbench.showCommands')
    quickInput.filter('')
    expect(view()).toMatchObject({ ariaLabel: 'Go to Query' })
  })
  it('searches objects only in Search with a server connected, and stops when the mode changes', async () => {
    const { key, quickInput, view, labels, api, connect, objectSearch, documents } = palette()
    documents.create('a.sql', '', 'master')
    // No server: queries and commands only.
    await key('workbench.search')
    quickInput.filter('a.s')
    expect(labels()).toEqual(['a.sql'])
    expect(objectSearch.getSnapshot().documents[quickSearchId]).toBeUndefined()
    quickInput.hide('cancel')
    api.push(readyBackend())
    connect(connectionInfo('server-a'))
    // Go to Query and the command palette never ask.
    await key('workbench.quickOpen')
    quickInput.filter('a.s')
    expect(objectSearch.getSnapshot().documents[quickSearchId]).toBeUndefined()
    await key('workbench.search')
    quickInput.filter('a.s')
    expect(objectSearch.getSnapshot().documents[quickSearchId]).toMatchObject({ text: 'a.s', allServers: true, scope: 'names', fuzzy: true })
    expect(labels()).toEqual(['a.sql', seeAllObjects])
    // Emptying the box takes the object rows away at once.
    quickInput.filter('')
    expect(labels()).not.toContain(seeAllObjects)
    quickInput.filter('a.s')
    quickInput.filter('>a.s')
    expect(view()).toMatchObject({ ariaLabel: 'Command Palette' })
    expect(objectSearch.getSnapshot().documents[quickSearchId]).toBeUndefined()
    expect(labels()).not.toContain(seeAllObjects)
    // Back in Search, the text is searched again.
    quickInput.filter('a.s')
    expect(objectSearch.getSnapshot().documents[quickSearchId]).toMatchObject({ text: 'a.s' })
    quickInput.hide('cancel')
    expect(objectSearch.getSnapshot().documents[quickSearchId]).toBeUndefined()
  })
  it('says when a server could not be searched, once: the same message is not announced again with each answer', async () => {
    const { key, quickInput, view, api, connect } = palette()
    api.push(readyBackend())
    connect(connectionInfo('server-a'))
    api.explorerSearch.mockImplementation(async () => ({ ok: false, error: 'The search failed.' }))
    await key('workbench.search')
    quickInput.filter('orders')
    await landed(() => expect(view().message).toEqual({ text: 'server-a.example: The search failed.', severity: 'error' }))
    expect(view().busy).toBe(false)
    const said = view().message
    quickInput.filter('orderz')
    await landed(() => { expect(api.explorerSearch.mock.calls.at(-1)![0].text).toBe('orderz'); expect(view().busy).toBe(false) })
    // The live region keys its text by the message object.
    expect(view().message).toBe(said)
  })
  it('never builds an index, and names a server that has none', async () => {
    const { key, quickInput, view, labels, api, connect, settings } = palette()
    const get = settings.get.bind(settings)
    vi.spyOn(settings, 'get').mockImplementation((key => key === 'objectExplorer.search.indexOnConnect' ? false : get(key)) as typeof settings.get)
    api.push(readyBackend())
    connect(connectionInfo('server-a'))
    api.explorerSearch.mockImplementation(async () => ({ ok: true, value: { hits: [], total: 0, partial: false, elapsedMs: 0, index: { state: 'none', databases: 0, indexed: 0, objects: 0, modules: 0, cut: 0, skipped: [], definitions: true } } }))
    await key('workbench.search')
    quickInput.filter('zzqq')
    await landed(() => expect(view().message).toEqual({ text: `server-a.example has no search index: Rebuild Search Index builds it`, severity: 'info' }))
    expect(api.explorerIndex).not.toHaveBeenCalled()
    // The row to the tab builds none either: the tab offers Build index.
    expect(labels()).toEqual([seeAllObjects])
    quickInput.accept()
    expect(api.explorerIndex).not.toHaveBeenCalled()
  })
  it('keeps the active row on its object when a server that lists first answers later', async () => {
    const { key, quickInput, view, api, connect } = palette()
    api.push(readyBackend())
    connect(connectionInfo('server-a'))
    connect(connectionInfo('server-b'))
    const table = (name: string): ObjectSearchHit => ({ object: { kind: 'table', database: 'AppData', schema: 'dbo', name }, folder: 'tables', label: 'dbo.' + name })
    const answer = (hits: ObjectSearchHit[]) => ({ ok: true as const, value: { hits, total: hits.length, partial: false, elapsedMs: 0, index: { state: 'ready' as const, databases: 1, indexed: 1, objects: 1, modules: 0, cut: 0, skipped: [], definitions: true } } })
    const slow = deferred<ReturnType<typeof answer>>()
    api.explorerSearch.mockImplementation(async params => params.connectionId === 'server-a' ? slow.promise : answer([table('B1'), table('B2')]))
    await key('workbench.search')
    quickInput.filter('zzqq')
    const objects = () => view().rows.filter(row => row.item.description?.includes('.example')).map(row => [row.item.label, row.item.description])
    await landed(() => expect(objects()).toEqual([['dbo.B1', 'server-b.example › AppData'], ['dbo.B2', 'server-b.example › AppData']]))
    const active = () => { const { item } = view().rows[view().activeIndex]; return [item.label, item.description] }
    // Until the user moves, the first row is the active one, though the row to the tab was there first.
    expect(active()).toEqual(['dbo.B1', 'server-b.example › AppData'])
    quickInput.move('next')
    expect(active()).toEqual(['dbo.B2', 'server-b.example › AppData'])
    // The same object may be on both servers: each is its own row.
    slow.resolve(answer([table('A1'), table('B2'), table('A3')]))
    await landed(() => expect(objects()).toHaveLength(5))
    expect(objects().slice(0, 3).map(([, server]) => server)).toEqual(Array(3).fill('server-a.example › AppData'))
    expect(active()).toEqual(['dbo.B2', 'server-b.example › AppData'])
  })
  it('searches a server that connects while the box already has text', async () => {
    const { key, quickInput, labels, api, connect } = palette()
    await key('workbench.search')
    quickInput.filter('zzqq')
    expect(labels()).toEqual([])
    api.push(readyBackend())
    connect(connectionInfo('server-a'))
    await landed(() => expect(api.explorerSearch.mock.calls.at(-1)?.[0]).toMatchObject({ text: 'zzqq' }))
    expect(labels()).toEqual([seeAllObjects])
  })
  it('drops down from the search box it was opened from, in every mode, and opens where F1 does from a key', async () => {
    const { key, commands, quickInput, view } = palette()
    const box = { getBoundingClientRect: () => ({ left: 400, right: 840, bottom: 33 }) } as unknown as Element
    await key('workbench.search')
    expect(view().anchor).toBeUndefined()
    quickInput.hide('cancel')
    await commands.execute('workbench.search', { anchor: box }, 'toolbar')
    expect(view()).toMatchObject({ ariaLabel: 'Search', anchor: box })
    quickInput.filter('>')
    expect(view()).toMatchObject({ ariaLabel: 'Command Palette', anchor: box })
    quickInput.hide('cancel')
    await key('workbench.showCommands')
    expect(view().anchor).toBeUndefined()
  })
})

describe('server and database pickers', () => {
  it('delegates a picked server with a running query to the disconnect preflight without cancelling its query', async () => {
    const { commands, quickInput, view, connections, documents, queries, startQuery, host } = palette()
    connections.add({ ...connectionInfo('server-a'), displayName: 'Production' }, connectionOptions); connections.add(connectionInfo('server-b'), connectionOptions)
    const tab = documents.create('a.sql', 'SELECT 1', 'master', 'server-a')
    const running = startQuery()
    await commands.execute('connection.disconnect', undefined, 'menu')
    expect(view()).toMatchObject({ ariaLabel: 'Disconnect from Server', noun: 'servers' })
    expect(view().rows.map(row => [row.item.label, row.item.description, row.item.icon, row.item.disabled])).toEqual([
      ['Production', 'server-a.example · 17.0', 'server', undefined], ['server-b.example', '17.0', 'server', undefined]])
    quickInput.accept()
    expect(host.disconnect).toHaveBeenCalledWith('server-a')
    expect(view().visible).toBe(false)
    expect(queries.isRunning(tab.id)).toBe(true)
    await commands.execute('connection.disconnect', undefined, 'menu')
    quickInput.move('next')
    quickInput.accept()
    expect(host.disconnect).toHaveBeenCalledWith('server-b')
    await running.finish()
  })
  it('moves the active query to another server or to Disconnected', async () => {
    const { commands, quickInput, view, connections, documents, api } = palette()
    connections.add(connectionInfo('server-a'), connectionOptions); connections.add({ ...connectionInfo('server-b'), database: 'Sales' }, connectionOptions)
    const tab = documents.create('a.sql', '', 'AppData', 'server-a')
    await commands.execute('query.changeConnection', undefined, 'palette')
    expect(view().rows.map(row => row.item.label)).toEqual(['Disconnected', 'server-a.example', 'server-b.example'])
    expect(view().rows[view().activeIndex].item.id).toBe('server-a')
    // Enter on the current server keeps the query's session (and any open transaction).
    quickInput.accept()
    await settle()
    expect(api.closeQuerySession).not.toHaveBeenCalled()
    expect(documents.get(tab.id)).toMatchObject({ connectionId: 'server-a', database: 'AppData' })
    await commands.execute('query.changeConnection', undefined, 'palette')
    quickInput.filter('server-b')
    quickInput.accept()
    await settle()
    expect(api.closeQuerySession).toHaveBeenCalledWith(tab.id)
    expect(documents.get(tab.id)).toMatchObject({ connectionId: 'server-b', database: 'Sales' })
    await commands.execute('query.changeConnection', undefined, 'palette')
    expect(view().rows[view().activeIndex].item.id).toBe('server-b')
    quickInput.accept(0)
    await settle()
    expect(documents.get(tab.id)?.connectionId).toBeUndefined()
  })
  it('changes the database from a grouped list loaded from the server', async () => {
    const { commands, quickInput, view, connections, documents, api } = palette()
    const databases: DatabaseInfo[] = [{ name: 'master', isSystem: true, isSnapshot: false }, { name: 'AppData', isSystem: false, isSnapshot: false },
      { name: 'AppData_snap', isSystem: false, isSnapshot: true }, { name: 'Sales', isSystem: false, isSnapshot: false }]
    api.databases.mockResolvedValue({ ok: true, value: databases })
    connections.add(connectionInfo('server-a'), connectionOptions)
    const tab = documents.create('a.sql', '', 'master', 'server-a')
    const done = commands.execute('query.changeDatabase', undefined, 'keybinding')
    expect(view()).toMatchObject({ ariaLabel: 'Change Database', loading: true })
    await done
    await settle()
    expect(api.databases).toHaveBeenCalledWith('server-a')
    expect(view().rows.map(row => [row.item.label, row.group])).toEqual([['master', 'System databases'], ['AppData', 'Databases'], ['Sales', undefined], ['AppData_snap', 'Database snapshots']])
    expect(view().rows[view().activeIndex].item.label).toBe('master')
    quickInput.filter('AppD')
    expect(view().rows.map(row => row.item.label)).toEqual(['AppData', 'AppData_snap'])
    quickInput.accept()
    expect(documents.get(tab.id)?.database).toBe('AppData')
  })
  it("clears a BigQuery tab's default dataset when <no default dataset> is picked", async () => {
    const { commands, quickInput, view, connections, documents, api } = palette()
    api.databases.mockResolvedValue({ ok: true, value: [{ name: 'sales', isSystem: false, isSnapshot: false }] })
    connections.add({ ...connectionInfo('bq-a'), serverVersion: 'BigQuery', providerId: 'bigquery' }, { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' })
    const tab = documents.create('a.sql', '', 'sales', 'bq-a')
    await commands.execute('query.changeDatabase', undefined, 'keybinding')
    await settle()
    expect(view()).toMatchObject({ placeholder: 'Select a default dataset for this query' })
    expect(view().rows[0].item.label).toBe(noDefaultDataset)
    quickInput.filter('no default')
    quickInput.accept()
    expect(documents.get(tab.id)?.database).toBe('')
  })
  it('ignores a database picked after the query moved, and reports a failed load', async () => {
    const { commands, quickInput, view, connections, documents, api, targets } = palette()
    api.databases.mockResolvedValue({ ok: true, value: [{ name: 'Sales', isSystem: false, isSnapshot: false }] })
    connections.add(connectionInfo('server-a'), connectionOptions); connections.add(connectionInfo('server-b'), connectionOptions)
    const tab = documents.create('a.sql', '', 'master', 'server-a')
    await commands.execute('query.changeDatabase', undefined, 'keybinding')
    await settle()
    targets.update(tab.id, { connectionId: 'server-b' })
    quickInput.accept()
    expect(documents.get(tab.id)?.database).toBe('master')
    // A connection whose list is not cached yet reports the backend failure.
    api.databases.mockResolvedValue({ ok: false, error: 'The server went away.' })
    connections.add(connectionInfo('server-c'), connectionOptions)
    targets.update(tab.id, { connectionId: 'server-c' })
    await commands.execute('query.changeDatabase', undefined, 'keybinding')
    await settle()
    expect(view()).toMatchObject({ rows: [], message: { text: 'Could not load databases: The server went away.', severity: 'error' } })
  })
  it('uses cached databaseList immediately on Ctrl+U and honours AbortSignal when cancelled mid-load', async () => {
    const { commands, quickInput, view, connections, documents, api } = palette()
    let resolvePending!: (result: ApiResult<DatabaseInfo[]>) => void
    api.databases.mockImplementationOnce(() => new Promise(resolve => { resolvePending = resolve }))
    connections.add(connectionInfo('server-a'), connectionOptions)
    documents.create('a.sql', '', 'master', 'server-a')
    // Opening Ctrl+U while initial load is still in flight coalesces onto that load (1 call, not 2).
    await commands.execute('query.changeDatabase', undefined, 'keybinding')
    expect(view()).toMatchObject({ ariaLabel: 'Change Database', loading: true })
    expect(api.databases).toHaveBeenCalledTimes(1)
    // Cancelling the picker aborts the waiter without leaving it open when the load later finishes.
    quickInput.hide('cancel')
    expect(view().visible).toBe(false)
    resolvePending({ ok: true, value: [{ name: 'master', isSystem: true, isSnapshot: false }, { name: 'AppData', isSystem: false, isSnapshot: false }] })
    await settle()
    expect(view().visible).toBe(false)
    // Now cached: subsequent Ctrl+U opens synchronously with zero loading spinner and zero extra backend round-trips.
    await commands.execute('query.changeDatabase', undefined, 'keybinding')
    expect(view()).toMatchObject({ visible: true, loading: false })
    expect(view().rows.map(row => row.item.label)).toEqual(['master', 'AppData'])
    expect(api.databases).toHaveBeenCalledTimes(1)
  })
  it('uses cached BigQuery datasets immediately on Ctrl+U with <no default dataset> and refuses disconnecting cache', async () => {
    const { commands, quickInput, view, connections, documents, api } = palette()
    api.databases.mockResolvedValue({ ok: true, value: [{ name: 'analytics', isSystem: false, isSnapshot: false }] })
    connections.add({ ...connectionInfo('bq-cached'), serverVersion: 'BigQuery', providerId: 'bigquery' }, { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' })
    await settle()
    expect(api.databases).toHaveBeenCalledTimes(1)
    const tab = documents.create('bq.sql', '', 'analytics', 'bq-cached')
    await commands.execute('query.changeDatabase', undefined, 'keybinding')
    expect(view()).toMatchObject({ visible: true, loading: false })
    expect(view().rows.map(row => row.item.label)).toEqual([noDefaultDataset, 'analytics'])
    expect(api.databases).toHaveBeenCalledTimes(1)
    quickInput.hide('cancel')

    // A disconnecting SQL handle still holds its rollback cache in databaseList, but Ctrl+U and ensure() must not serve it.
    const targetId = '00000000-0000-4000-8000-000000000022', connId = '00000000-0000-4000-8000-000000000072'
    const attempt = connections.beginConnect(connectionOptions, 1, targetId)!
    connections.accept(connectionInfo(connId), connectionOptions, targetId, { principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' } }, attempt)
    await settle()
    documents.update(tab.id, { connectionId: connId, database: 'master' })
    connections.connectionTargets.beginDisconnect(targetId, crypto.randomUUID())
    expect(await commands.execute('query.changeDatabase', undefined, 'keybinding')).toBe(false)
    expect(view().visible).toBe(false)
  })
})
