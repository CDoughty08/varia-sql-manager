// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { createDockview, type IContentRenderer } from 'dockview-react'
import { defaultWorkspaceLayout, parseLayoutState } from '../src/shared/legacy-sql-layouts'
import { defaultSsisLayout, ssisLayoutFile } from '../src/shared/ssis-studio/layouts'
import { parseSqlLayoutFile, upgradeSqlLayoutState } from '../src/shared/sql-layout-upgrade'
import { defaultSqlLayout, emptySqlLayoutState, parseSqlLayout, parseSqlLayoutState, sqlLayoutFile, type SqlWorkspaceLayout } from '../src/shared/sql-layouts-v4'

const leaf = (id: string, size?: number, views = [id], activeView = views[0]) =>
  ({ type: 'leaf', size, data: { id, views, activeView, hideHeader: true } })
const branch = (size: number | undefined, ...data: unknown[]) => ({ type: 'branch', size, data })
const explorer = leaf('explorer', 300)
const editor = leaf('editor', 500)
const results = leaf('results', 300)
const position = { left: 20, top: 20, width: 500, height: 300 }
const bounds = { x: -1280, y: 70, width: 600, height: 400 }
const windowId = crypto.randomUUID()
const popout = (...panes: string[]) => ({ id: windowId, panes, active: panes[0], bounds })
const grid = (orientation: 'HORIZONTAL' | 'VERTICAL', ...nodes: unknown[]) =>
  ({ orientation, width: 1200, height: 800, root: branch(orientation === 'HORIZONTAL' ? 800 : 1200, ...nodes) })
const layout = (grid: unknown, ids: string[], extra = {}) =>
  ({ grid, panels: Object.fromEntries(ids.map(id => [id, { id }])), ...extra })
const file = (version: number, layout: unknown) => ({ kind: 'varia-workspace-layout', version, layout })
const upgrade = (current: unknown, saved: unknown[] = [], version = 3) => upgradeSqlLayoutState({ version, current, saved })
const named = (name: string, layout: unknown) => ({ id: crypto.randomUUID(), name, layout })
const sizes = (layout: SqlWorkspaceLayout) => {
  const root = layout.grid.root.data
  if (!Array.isArray(root)) throw new Error('Expected a split root.')
  return root.map(child => {
    if (Array.isArray(child.data)) throw new Error('Expected a leaf.')
    expect(child.data).not.toHaveProperty('hideHeader')
    return [child.data.id, child.size, child.visible !== false]
  })
}
function roundTrip(layout: SqlWorkspaceLayout) {
  const element = document.createElement('div')
  document.body.append(element)
  const api = createDockview(element, {
    disableFloatingGroups: true,
    createComponent: (): IContentRenderer => ({ element: document.createElement('div'), init() {} })
  })
  try {
    api.fromJSON(layout)
    api.layout(1200, 800)
    for (const group of api.groups) {
      expect(Number.isFinite(group.api.width)).toBe(true)
      expect(Number.isFinite(group.api.height)).toBe(true)
    }
    const actual = parseSqlLayout({ ...api.toJSON(), windows: layout.windows })
    expect(Object.keys(actual.panels).sort()).toEqual(Object.keys(layout.panels).sort())
    expect(actual.windows).toEqual(layout.windows)
    return actual
  } finally {
    api.dispose()
    element.remove()
  }
}

describe('SQL workspace layout v4', () => {
  it('defaults to Explorer and the editor and keeps the old SQL and SSIS formats separate', () => {
    const current = defaultSqlLayout(1200, 800)
    expect(sizes(current)).toEqual([['2', 278, true], ['1', 922, true]])
    expect(current.panels.editor).toMatchObject({ title: 'Query Editor', renderer: 'always', minimumWidth: 320 })
    expect(current.panels.explorer).toMatchObject({ title: 'Object Explorer', renderer: 'always' })
    expect(defaultSqlLayout(0, NaN).grid).toMatchObject({ width: 800, height: 600 })
    expect(sqlLayoutFile(current)).toEqual(file(4, current))
    expect(parseSqlLayoutFile(file(4, current))).toEqual(current)
    const legacyTitle = { ...current, panels: { ...current.panels, editor: { ...current.panels.editor, title: 'Query editor' } } }
    expect(parseSqlLayout(legacyTitle)).toEqual(current)
    expect(roundTrip(current).activeGroup).toBe('1')
    const state = { version: 4, current, saved: [named('Analysis', current)] }
    expect(parseSqlLayoutState(state)).toEqual(state)
    expect(() => parseLayoutState(state)).toThrow()
    expect(() => parseSqlLayoutFile(ssisLayoutFile(defaultSsisLayout(1200, 800)))).toThrow()
    expect(() => parseSqlLayoutState({ ...state, version: 3 })).toThrow()
    expect(() => parseSqlLayoutState({ ...state, pending: { seed: 0.3 } })).toThrow()
    expect(() => parseSqlLayoutState({ ...state, current: defaultWorkspaceLayout(1200, 800) })).toThrow()
    expect(() => parseSqlLayoutFile(file(4, defaultWorkspaceLayout(1200, 800)))).toThrow()
    expect(() => sqlLayoutFile(defaultWorkspaceLayout(1200, 800) as SqlWorkspaceLayout)).toThrow()
    expect(() => parseSqlLayoutFile(file(5, current))).toThrow()
    expect(() => parseSqlLayoutFile({ ...file(4, current), pending: {} })).toThrow()
  })

  it('reads v1–3 with their own validation, removes the old panels and seeds only the current layout', () => {
    for (const [version, output] of [[1, 'output'], [2, 'results'], [3, 'plan']] as const) {
      const input = layout(grid('HORIZONTAL', explorer, branch(900, editor, leaf(output, 300))), ['explorer', 'editor', output], { activeGroup: output })
      const unchanged = JSON.stringify(input)
      const { state, report, seed } = upgrade(input, [], version)
      expect(report).toBeUndefined()
      expect(seed).toBe(0.375)
      expect(state.current?.activeGroup).toBe('editor')
      expect(Object.keys(state.current!.panels)).toEqual(['explorer', 'editor'])
      expect(sizes(state.current!)).toEqual([['explorer', 300, true], ['editor', 900, true]])
      expect(parseSqlLayoutFile(file(version, input))).toEqual(state.current)
      expect(upgrade(null, [named('Named', input)], version)).toEqual({
        state: { version: 4, current: null, saved: [{ id: expect.any(String), name: 'Named', layout: state.current }] }, fits: true
      })
      expect(JSON.stringify(input)).toBe(unchanged)
    }
    const wrong = layout(grid('HORIZONTAL', results), ['results'])
    expect(() => parseSqlLayoutFile(file(1, wrong))).toThrow()
    expect(() => parseSqlLayoutFile(file(3, { ...wrong, panels: { results: { id: 'results', params: { query: 'secret' } } } }))).toThrow()
    expect(() => parseSqlLayoutFile(file(3, { ...wrong, windows: [popout('results')] }))).toThrow()
  })

  it('preserves remaining tabs and group settings, repairs selection and strips old header state', () => {
    for (const active of ['explorer', 'results']) {
      const mixed = leaf('mixed', 1200, ['results', 'editor', 'explorer'], active)
      const group = { ...mixed, data: { ...mixed.data, locked: true } }
      const input = layout(grid('HORIZONTAL', group), ['editor', 'explorer', 'results'], { activeGroup: 'mixed' })
      const { state, seed, report } = upgrade(input)
      expect(state.current?.grid.root.data).toEqual([{
        type: 'leaf', size: 1200, data: { id: 'mixed', views: ['editor', 'explorer'], activeView: active === 'results' ? 'editor' : 'explorer', locked: true }
      }])
      expect(seed).toBeUndefined()
      expect(report?.outputMoved).toBe(true)
      expect(roundTrip(state.current!).activeGroup).toBe('mixed')
    }
  })

  it('keeps the restored tab and skips seeding when Explorer covers the editor above output', () => {
    for (const [views, activeView, selected] of [
      [['editor', 'explorer'], 'explorer', 'explorer'],
      [['editor', 'explorer'], 'editor', 'editor'],
      [['editor', 'explorer'], undefined, 'explorer'],
      [['explorer', 'editor'], undefined, 'editor']
    ] as const) {
      const mixed = { type: 'leaf', size: 500, data: { id: 'mixed', views, activeView } }
      const input = layout(grid('VERTICAL', mixed, results), ['editor', 'explorer', 'results'])
      const { state, seed, report } = upgrade(input)
      expect(report?.outputMoved).toBe(true)
      expect(seed).toBe(selected === 'editor' ? 0.375 : undefined)
      expect(roundTrip(state.current!).grid.root.data).toMatchObject([{ data: { activeView: selected } }])
      const original = parseSqlLayout(layout(grid('VERTICAL', mixed), ['editor', 'explorer']))
      expect(roundTrip(original).grid.root.data).toMatchObject([{ data: { activeView: selected } }])
    }
  })

  it('hoists a full-width bottom split and keeps its ratio without confusing it with default placement', () => {
    const input = layout(grid('VERTICAL', branch(500, explorer, leaf('editor', 900)), results), ['explorer', 'editor', 'results'])
    const { state, seed, report } = upgrade(input)
    expect(state.current?.grid).toMatchObject({ orientation: 'HORIZONTAL', root: { size: 800 } })
    expect(sizes(state.current!)).toEqual([['explorer', 300, true], ['editor', 900, true]])
    expect(seed).toBe(0.375)
    expect(report?.outputMoved).toBe(true)
    expect(sizes(roundTrip(state.current!))).toEqual(sizes(state.current!))
  })

  it('collapses output-only and three-level splits, scaling the surviving axis at its original proportions', () => {
    const split = branch(800, leaf('editor', 600), leaf('explorer', 200))
    const remaining = branch(800, split, leaf('plan', 0))
    const removed = branch(400, results, branch(500, leaf('messages', 100), leaf('statistics', 300)))
    const input = layout(grid('HORIZONTAL', removed, remaining), ['editor', 'explorer', 'results', 'plan', 'messages', 'statistics'])
    const { state, seed, report } = upgrade(input)
    expect(state.current?.grid.orientation).toBe('HORIZONTAL')
    expect(sizes(state.current!)).toEqual([['editor', 900, true], ['explorer', 300, true]])
    expect(seed).toBeUndefined()
    expect(report?.outputMoved).toBe(true)
    expect(sizes(roundTrip(state.current!))).toEqual(sizes(state.current!))
  })

  it('infers a missing size using the original nested width before the split expands', () => {
    const split = branch(500, explorer, leaf('editor'))
    const remaining = branch(900, split, results)
    const input = layout(grid('HORIZONTAL', remaining, leaf('plan', 300)), ['editor', 'explorer', 'results', 'plan'])
    expect(sizes(upgrade(input).state.current!)).toEqual([['explorer', 400, true], ['editor', 800, true]])
  })

  it('redistributes visible space on opposite edges and never combines two lower output groups into a seed', () => {
    const edges = layout(grid('HORIZONTAL', leaf('messages', 100), explorer, editor, results), ['messages', 'explorer', 'editor', 'results'])
    expect(sizes(upgrade(edges).state.current!)).toEqual([['explorer', 450, true], ['editor', 750, true]])
    const split = layout(grid('VERTICAL', editor, branch(300, leaf('results', 800), leaf('statistics', 400))), ['editor', 'results', 'statistics'])
    const { state, seed, report } = upgrade(split)
    expect(sizes(state.current!)).toEqual([['editor', 800, true]])
    expect(seed).toBeUndefined()
    expect(report?.outputMoved).toBe(true)
  })

  it('keeps zero allocations and hidden ancestry while filling omitted sizes', () => {
    const hidden = { ...branch(300, explorer, results), visible: false }
    const input = layout(grid('HORIZONTAL', hidden, leaf('editor'), leaf('plan', 200)), ['editor', 'explorer', 'results', 'plan'])
    const current = upgrade(input).state.current!
    expect(sizes(current)).toEqual([['explorer', 300, false], ['editor', 1200, true]])
    expect(sizes(roundTrip(current))[0][2]).toBe(false)
    for (const visible of [true, false]) {
      const zero = layout(grid('HORIZONTAL', { ...leaf('explorer', 0), visible }, editor, results), ['explorer', 'editor', 'results'])
      expect(sizes(upgrade(zero).state.current!)).toEqual([['explorer', 0, visible], ['editor', 1200, true]])
    }
    const unsized = layout(grid('HORIZONTAL', leaf('explorer'), leaf('editor'), leaf('results')), ['explorer', 'editor', 'results'])
    expect(sizes(upgrade(unsized).state.current!)).toEqual([['explorer', 600, true], ['editor', 600, true]])
    expect(sizes(roundTrip(upgrade(unsized).state.current!))).toEqual([['explorer', 600, true], ['editor', 600, true]])
  })

  it('skips hidden, misplaced, unsized, zero-sized and ambiguous output when seeding', () => {
    const ids = ['editor', 'results']
    for (const invalid of [
      layout(grid('VERTICAL', results, editor), ids),
      layout(grid('HORIZONTAL', editor, results), ids),
      layout(grid('VERTICAL', editor, { ...results, visible: false }), ids),
      layout(grid('VERTICAL', { ...editor, visible: false }, results), ids),
      layout(grid('VERTICAL', editor, leaf('results')), ids),
      layout(grid('VERTICAL', leaf('editor', 0), results), ids),
      layout(grid('HORIZONTAL', branch(0, editor, results), leaf('explorer', 1200)), [...ids, 'explorer']),
      layout(grid('VERTICAL', editor, explorer, results), [...ids, 'explorer']),
      layout(grid('VERTICAL', editor, results, leaf('statistics', 200)), [...ids, 'statistics']),
      layout(grid('VERTICAL', editor, results), ids, { windows: [popout('plan')] })
    ]) {
      const { state, seed } = upgrade(invalid)
      expect(state.current).not.toBeNull()
      expect(seed).toBeUndefined()
    }
    const local = layout(grid('VERTICAL', leaf('explorer', 200), leaf('editor', 400), leaf('results', 200)), [...ids, 'explorer'])
    expect(upgrade(local).seed).toBe(1 / 3)
  })

  it('normalizes both floating shapes without mistaking inferred dimensions for a seed', () => {
    for (const floating of [
      { data: results.data, position },
      { grid: grid('VERTICAL', results), position }
    ]) {
      const input = layout(grid('VERTICAL', editor), ['editor', 'results'], { floatingGroups: [floating] })
      const { state, seed, report } = upgrade(input)
      expect(seed).toBeUndefined()
      expect(report?.outputMoved).toBe(true)
      expect(state.current).not.toHaveProperty('floatingGroups')
      expect(sizes(state.current!)).toEqual([['editor', 800, true]])
    }
    const zero = layout(grid('HORIZONTAL', leaf('explorer', 0), editor), ['editor', 'explorer', 'results'], {
      floatingGroups: [{ data: results.data, position }]
    })
    expect(sizes(upgrade(zero).state.current!)).toEqual([['explorer', 0, true], ['editor', 1200, true]])
    const nested = { ...branch(300, explorer), visible: false }
    const input = layout(grid('HORIZONTAL', leaf('editor', 900)), ['editor', 'explorer', 'results'], {
      floatingGroups: [{ grid: grid('VERTICAL', nested), position }, { data: results.data, position }]
    })
    expect(sizes(upgrade(input).state.current!)).toEqual([['editor', 1200, true], ['explorer', 300, false]])
  })

  it('keeps empty docks, closed editors and a sole Explorer popout, even after filtering every docked view', () => {
    const empty = layout(grid('HORIZONTAL'), [])
    expect(upgrade(empty).state.current).toEqual(empty)
    const mixed = layout(grid('HORIZONTAL', results), ['results'], {
      activeGroup: 'results', windows: [popout('messages', 'explorer', 'statistics'), { ...popout('plan'), id: crypto.randomUUID() }]
    })
    const { state, report, seed } = upgrade(mixed)
    expect(seed).toBeUndefined()
    expect(report?.outputMoved).toBe(true)
    expect(state.current).toEqual({ ...empty, windows: [popout('explorer')] })
    expect(roundTrip(state.current!).windows).toEqual([popout('explorer')])
    expect(parseSqlLayoutFile(sqlLayoutFile(state.current!))).toEqual(state.current)
    // 240x160 screen DIPs is 200x133 CSS pixels with the view at 120 %.
    const small = { ...popout('explorer'), bounds: { ...bounds, width: 200, height: 133 } }
    expect(parseSqlLayout({ ...empty, windows: [small] }).windows).toEqual([small])
    expect(() => parseSqlLayout({ ...empty, windows: [{ ...small, bounds: { ...bounds, width: 40 } }] })).toThrow()
    expect(() => parseSqlLayout({ ...empty, windows: [popout('editor')] })).toThrow()
    expect(() => parseSqlLayout({ ...empty, windows: [popout('results')] })).toThrow()
    expect(() => parseSqlLayout({ ...defaultSqlLayout(1200, 800), windows: [popout('explorer')] })).toThrow()
    const closed = layout(grid('HORIZONTAL', explorer, results), ['explorer', 'results'], { activeGroup: 'results' })
    expect(upgrade(closed).state.current?.activeGroup).toBe('explorer')
  })
})

describe('SQL layout upgrade recovery', () => {
  const valid = defaultWorkspaceLayout(1200, 800)
  it('checks metadata strictly before salvaging any body', () => {
    const first = { ...named('New', valid), id: 'abcdaaaa-1234-4321-8abc-0123456789ab' }
    for (const value of [
      { version: 4, current: valid, saved: [] },
      { version: 3, current: valid, saved: [], other: 1 },
      { version: 3, saved: [] },
      ...[
        [first, named(' NEW ', valid)],
        [first, { ...named('Second', valid), id: first.id.toUpperCase() }],
        [{ ...first, id: 'invalid' }], [{ ...first, extra: 1 }], [named(' ', valid)], [named('x'.repeat(65), valid)],
        Array.from({ length: 21 }, (_, index) => named(String(index), valid))
      ].map(saved => ({ version: 3, current: valid, saved }))
    ]) {
      expect(upgradeSqlLayoutState(value)).toEqual({
        state: emptySqlLayoutState(), fits: true, report: { reset: 'all', dropped: [], outputMoved: false }
      })
    }
  })

  it('salvages 19 valid layouts next to one deeply nested body, independently of a broken current layout', () => {
    const saved = Array.from({ length: 20 }, (_, index) => named(String(index).padStart(64, '名'), valid))
    let invalid: unknown = {}
    for (let i = 0; i < 20_000; i++) invalid = [invalid]
    const mixed = saved.map((entry, index) => index === 9 ? { ...entry, layout: invalid } : entry)
    const { state, report, seed, fits } = upgrade({ broken: true }, mixed)
    expect(fits).toBe(true)
    expect(state.current).toBeNull()
    expect(seed).toBeUndefined()
    expect(state.saved.map(item => [item.id, item.name])).toEqual(saved.filter((_, i) => i !== 9).map(item => [item.id, item.name]))
    expect(report).toEqual({ reset: 'current', dropped: [saved[9].name], outputMoved: false })
    expect(parseSqlLayoutState(state)).toEqual(state)
    const all = upgrade(null, saved)
    expect(all.report).toBeUndefined()
    expect(all.state.saved).toHaveLength(20)
  })

  it('treats a missing saved body as a single loss and rejects a giant array before inspecting its entries', () => {
    const missing = { id: crypto.randomUUID(), name: 'Missing' }
    const other = named('Available', valid)
    const { report, state } = upgrade(valid, [missing, other])
    expect(report).toEqual({ dropped: ['Missing'], outputMoved: false })
    expect(state.saved.map(item => item.id)).toEqual([other.id])
    const tooMany = Array(500_000)
    expect(upgrade(valid, tooMany).report?.reset).toBe('all')
  })

  it('retains the converted state if the pretty-printed UTF-8 write exceeds the available byte budget', () => {
    const input = { version: 3, current: valid, saved: [named('名'.repeat(64), valid)] }
    const result = upgradeSqlLayoutState(input)
    const bytes = Buffer.byteLength(JSON.stringify(result.state, null, 2) + '\n')
    expect(upgradeSqlLayoutState(input, bytes)).toEqual(result)
    expect(upgradeSqlLayoutState(input, bytes - 1)).toEqual({ ...result, fits: false })
  })

  it('reports every dropped name, rejects instead of salvaging explicit imports and keeps a valid seed', () => {
    const invalid = { ...valid, grid: { ...valid.grid, width: 32_001 } }
    const saved = Array.from({ length: 20 }, (_, index) => named(String(index).padStart(64, '名'), invalid))
    const { report, state, seed } = upgrade(valid, saved)
    expect(state.saved).toEqual([])
    expect(seed).toBe(0.34)
    expect(report).toEqual({ dropped: saved.map(item => item.name), outputMoved: false })
    expect(() => parseSqlLayoutFile(file(3, invalid))).toThrow()
  })
})
