// @vitest-environment happy-dom
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { bindDefinitionPointer } from '../src/renderer/src/editor/create-editor'
import { hintColumn, hintOpacity, hintRows, inlineLabel, limitHintLabels, prepareHints, wrappedCells, type QueryHintAppearance, type QueryHintLabel } from '../src/renderer/src/editor/query-hint-layout'
import { queryHintTag, queryHintViews } from '../src/renderer/src/editor/query-hint-target'
import { renderQueryHints } from '../src/renderer/src/editor/query-hint-renderer'
import { queryHintTestHook } from '../src/renderer/src/editor/query-hint-test'
import { QuickInputService } from '../src/renderer/src/quickinput/QuickInputService'
import { alpha, composite, contrast, hexColor } from '../src/shared/theme/color'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { editorHintAppearance, formatHint, queryHintColors, resolveHintAppearance } from '../src/shared/theme/query-hints'
import { hintStyles, type HintAppearanceId, type HintStyle } from '../src/shared/settings/query-hint-appearance'
import { loadMonaco, type LoadedMonaco } from './fixtures/monaco-runtime'

const appearance: QueryHintAppearance = {
  align: 'projection', maxGap: 20, style: 'brackets', labels: 3, actionCap: 2, maxWidth: 280, hideCaret: false,
  fontSize: 11, opacity: 85, hover: true
}
const label = (line: number, column = 2, name = 'int'): QueryHintLabel =>
  ({ line, column, label: name, projection: 1, evidence: 'Declared type' })
const viewport = {
  ranges: [{ startLineNumber: 1, endLineNumber: 101 }], width: 780, spaceWidth: 8, wrappingColumn: -1,
  text: (line: number) => ['a,', 'b AS [字], -- output', ', c'][line - 1] ?? 'x',
  offset: (_: number, column: number) => (column - 1) * 8,
  labelWidth: (item: QueryHintLabel) => (item.label.length + 2) * 7,
  leadingWidth: (_: QueryHintLabel) => 7, wrapRoom: () => Infinity, hashComments: false
}

describe('query hint layout', () => {
  it.each(['light', 'dark'] as const)('keeps all default %s labels readable over their Soft fill', type => {
    const { colors } = resolveBuiltin(type)
    const canvas = hexColor(colors['editor.background'])
    for (const kind of Object.keys(queryHintColors) as HintAppearanceId[]) {
      const defaults = resolveHintAppearance(kind, {})
      expect(defaults).toMatchObject({ style: 'softFill', fontSize: 12, opacity: 85 })
      const ink = hexColor(colors[`editorHint.${kind}`])
      expect(ink).toEqual(hexColor(queryHintColors[kind][type]))
      const fill = composite(alpha(ink, 9), canvas)
      expect(contrast(alpha(ink, defaults.opacity), fill), kind).toBeGreaterThanOrEqual(4.5)
      for (const key of ['editor.background', 'editor.lineHighlightBackground'] as const) {
        const surface = composite(hexColor(colors[key]), canvas)
        expect(contrast(alpha(ink, defaults.opacity), surface), kind).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('inherits size, opacity and style independently and rejects CSS in a colour slot', () => {
    const values = {
      'textEditor.queryHints.appearance.style': 'middleDot',
      'textEditor.queryHints.appearance.fontSize': 16,
      'textEditor.queryHints.appearance.opacity': 91,
      'textEditor.queryHints.outputType.appearance.style': 'angleMarks',
      'textEditor.queryHints.outputType.appearance.fontSize': '13',
      'textEditor.queryHints.outputType.appearance.darkColor': '#aedce8',
      'textEditor.queryHints.outputType.appearance.lightColor': '#ecdded}body{display:none}'
    } as const
    expect(resolveHintAppearance('outputType', values)).toMatchObject({
      fontSize: 13, opacity: 91, style: 'angleMarks', darkColor: '#aedce8', lightColor: queryHintColors.outputType.light
    })
    const ink = editorHintAppearance('outputType', values).color
    expect(ink).not.toContain('body')
    expect(ink).toContain('#aedce8')
    expect(ink).toContain('var(--varia-editorHint-outputType')
    expect(resolveHintAppearance('ordinal', values)).toMatchObject({ style: 'middleDot', opacity: 91, fontSize: 16 })
    expect((Object.keys(hintStyles) as HintStyle[]).map(style => formatHint('int', style)))
      .toEqual(['int', '· int', '⟨int⟩', 'int', '[int]'])
  })

  it('uses measured positions after a trailing comma, stays before comments and keeps leading commas with their own expression', () => {
    const items = [label(1), label(2, 9), label(3, 4)]
    expect(items.map(item => hintColumn(viewport.text(item.line), item))).toEqual([3, 10, 4])
    expect(hintColumn('a \t, -- note', items[0])).toBe(5)
    expect(hintColumn('a -- ,', items[0])).toBe(2)
    expect(hintColumn('a /* , */', items[0])).toBe(2)
    expect(hintColumn('a, /* note */ -- more', items[0])).toBe(3)
    expect(hintColumn('a, # note', items[0], true)).toBe(3)
    const view = { ...viewport, offset: (line: number, column: number) => viewport.offset(line, column) + (line === 2 ? 8 : 0) }
    expect(hintRows(items, appearance, view).map(row => row.gap)).toEqual([72, 8, 64])
    expect(hintRows(items, { ...appearance, maxGap: 8 }, view).map(row => row.gap)).toEqual([64, 0, 56])
    for (const override of [{ width: 54 }, { wrappingColumn: 60, wrapRoom: () => 0 }]) {
      expect(hintRows(items, appearance, { ...view, ...override }).map(row => row.gap)).toEqual([0, 0, 0])
    }
    expect(hintRows(items, appearance, { ...view, width: 110 }).map(row => row.gap)).toEqual([16, 0, 8])
    expect(hintRows(items, { ...appearance, maxGap: 3 }, view).map(row => row.gap)).toEqual([16, 0, 8])
    expect(hintRows([items[0], { ...items[1], projection: 2 }, items[2]], appearance, view).map(row => row.gap)).toEqual([0, 0, 0])
    expect(hintRows([items[0], label(2), ...items.slice(1)], appearance, view).map(row => row.gap)).toEqual([0, 0, 0])
  })

  it('keeps a label beside its own value, before the separator, when more SQL follows on the line', () => {
    const sql = 'SELECT SUBSTRING(o.name, 1, 3) AS short_name'
    const argument = (value: string): QueryHintLabel => ({ line: 1, column: sql.indexOf(value) + value.length + 1, label: 'x', kind: 'argument', evidence: '' })
    const drawn = [argument('1'), argument('3')].reverse().reduce((text, item) => {
      const at = hintColumn(sql, item) - 1
      return `${text.slice(0, at)} [x]${text.slice(at)}`
    }, sql)
    expect(drawn).toBe('SELECT SUBSTRING(o.name, 1 [x], 3 [x]) AS short_name')
    const [ordinal, output]: QueryHintLabel[] = [{ ...label(1), kind: 'ordinal', projection: undefined }, label(1)]
    for (const item of [ordinal, output]) {
      expect(hintColumn('1; SELECT 2', item)).toBe(2)
      expect(hintColumn('1, 2', item)).toBe(2)
      expect(hintColumn('1, # 2', item)).toBe(2)
    }
  })

  it.each(['statement', 'editor'] as const)('keeps the largest fitting %s column despite short, long and offscreen outliers', align => {
    const lengths = [2, 6, 21, 25, 23, 50, 100]
    const items = lengths.map((column, i) => ({ ...label(i + 1, column), statementScope: 0, projection: 0 }))
    const view = { ...viewport, text: (line: number) => 'x'.repeat(lengths[line - 1] - 1) + ',' }
    const settings = { ...appearance, align, maxGap: 6 }
    const all = hintRows(items, settings, view)
    expect(all.map(row => row.gap)).toEqual([0, 0, 40, 8, 24, 0, 0])
    expect(hintRows(items, settings, { ...view, ranges: [{ startLineNumber: 3, endLineNumber: 4 }] })).toEqual(all.slice(2, 4))
  })

  it('uses visual tab stops and caps both label columns at the space left before wrapping', () => {
    const lines = ['\ta,\t-- id', '    amount,', '\tz -- long comment']
    const items = [3, 11, 3].flatMap((column, i): QueryHintLabel[] => [
      { ...label(i + 1, column, i === 1 ? 'bigint' : 'int'), kind: 'outputType', statementScope: 0 },
      { ...label(i + 1, column, 'nullable'), kind: 'nullability', statementScope: 0 }
    ])
    const view = {
      ...viewport, text: (line: number) => lines[line - 1],
      offset: (line: number, column: number) => wrappedCells(lines[line - 1].slice(0, column - 1), 4, 2) * 8,
      wrappingColumn: 40, wrapRoom: (text: string) => text === lines[2] ? 0 : 48
    }
    const settings = { ...appearance, align: 'statement' } as const
    const rows = hintRows(items, settings, view)
    expect(rows.map(row => row.gap)).toEqual([48, 8, 0])
    expect(rows[0].spaces[1]).toBeUndefined()
    expect(hintRows(items, settings, { ...view, wrappingColumn: -1 })[0].spaces[1]).toBe(21)
  })

  it('aligns consecutive outputs that share an anchor with nullability, never the separate ORDER BY', () => {
    const items = [
      label(1, 2, 'tinyint'), label(2, 2, 'varchar(64)'), label(2, 2, 'nullable'),
      label(3, 4, 'decimal(12,2)'), label(3, 4, 'nullable'), { ...label(4, 11, 'b'), projection: undefined }
    ]
    const view = { ...viewport, text: (line: number) => ['a,', 'b,', 'cde', 'ORDER BY 2'][line - 1] }
    const rows = hintRows(items, appearance, view)
    expect(rows.map(row => row.gap)).toEqual([16, 16, 8, 0])
    expect(rows.map(row => row.labels.length)).toEqual([1, 2, 2, 1])
    expect(hintRows(items, { ...appearance, align: 'off' }, view).map(row => row.gap)).toEqual([0, 0, 0, 0])
    const mixed = items.map((item, i) => i === 2 ? { ...item, projection: 2 } : item)
    expect(hintRows(mixed, appearance, view).map(row => row.gap)).toEqual([0, 0, 0, 0])
  })

  it.each(['projection', 'statement', 'editor'] as const)('checks every inline owner before the %s label cap', align => {
    const settings = { ...appearance, align, labels: 1 }
    const view = { ...viewport, text: (line: number) => line === 1 ? 'amount,' : 'a;' }
    const first: QueryHintLabel = { ...label(1, 7), kind: 'outputType', statementScope: 0 }
    const second: QueryHintLabel = { ...label(2), kind: 'outputType', statementScope: 0, priority: 90 }
    const operand: QueryHintLabel = { ...label(2), kind: 'implicitConversion', projection: undefined, priority: 10 }
    expect(hintColumn('a;', operand)).toBe(2)
    expect(hintColumn('a;', second)).toBe(3)
    expect(hintRows([first, second], settings, view).map(row => row.gap)).toEqual([8, 48])
    for (const peer of [operand, { ...operand, projection: 1 }, { ...operand, statementScope: 0 }]) {
      const rows = hintRows([first, second, peer], settings, view)
      expect(rows.map(row => row.gap)).toEqual([0, 0])
      expect(rows[1].labels).toEqual([second])
      expect(rows[1].overflow).toEqual([peer])
    }
    const argument: QueryHintLabel = { ...operand, kind: 'argument', column: 6 }
    const call = { ...second, column: 7 }
    const rows = hintRows([first, argument, call], settings, { ...view, text: line => line === 1 ? 'amount,' : 'ABS(1)' })
    expect(rows.map(row => row.gap)).toEqual([0, 0])
    expect(rows[1].overflow).toEqual([argument])
  })

  it('keeps a pair of hints compact when alignment would push the second one offscreen', () => {
    const items = [label(1, 31, 'varchar(64)'), label(1, 31, 'nullable'), label(2, 41)]
    const settings = { ...appearance, maxWidth: 100 }
    const narrow = { ...viewport, width: 440, text: (line: number) => 'a'.repeat(line === 1 ? 30 : 40) }
    expect(hintRows(items, settings, narrow).map(row => row.gap)).toEqual([0, 0])
    expect(hintRows(items, { ...settings, labels: 1 }, narrow).map(row => row.gap)).toEqual([88, 8])
    expect(hintRows(items, settings, { ...narrow, width: 510 }).map(row => row.gap)).toEqual([88, 8])
  })

  it('aligns the first drawable label and ignores sites whose labels all overflow', () => {
    const settings = { ...appearance, align: 'statement', style: 'softFill', maxWidth: 40 } as const
    const items: QueryHintLabel[] = [
      { ...label(1, 31), kind: 'outputType', statementScope: 0 },
      { ...label(2), kind: 'outputType', statementScope: 0 },
      { ...label(2, 2, '?'), kind: 'nullability', statementScope: 0 },
      { ...label(3, 11, 'b'), kind: 'ordinal', projection: undefined, statementScope: 0 }
    ]
    const leadingWidth = (item: QueryHintLabel) => item.kind === 'outputType' ? 18 : 6
    const view = {
      ...viewport, text: (line: number) => ['a'.repeat(30) + ',', 'b', 'ORDER BY 2'][line - 1], leadingWidth,
      labelWidth: (item: QueryHintLabel) => {
        const width = leadingWidth(item)
        const text = inlineLabel(item.label, settings, value => value.length * width)
        return text ? (text.length + 2) * width : 0
      }
    }
    const rows = hintRows(items, settings, view)
    expect(rows.map(row => row.labels)).toEqual([[], [items[2]], [items[3]]])
    expect(rows.map(row => row.overflow)).toEqual([[items[0]], [items[1]], []])
    expect(rows.map(row => row.gap)).toEqual([0, 80, 8])
    expect(hintRows(items.slice(0, 3), settings, view).every(row => !row.gap)).toBe(true)
  })

  it('keeps a statement at the gap threshold stable when a fractional cell scrolls out of view', () => {
    const items = [label(1, 4), label(2, 6), label(3, 8)].map(item => ({ ...item, statementScope: 0 }))
    const settings = { ...appearance, align: 'statement', maxGap: 4 } as const
    const view = {
      ...viewport, text: (line: number) => 'a'.repeat(2 * line + 1), spaceWidth: 7.5,
      offset: (_: number, column: number, visible: boolean) =>
        visible ? Math.round((column - 1) * 7.5) : (column - 1) * 7.5
    }
    const before = hintRows(items, settings, view)
    const after = hintRows(items, settings, { ...view, ranges: [{ startLineNumber: 2, endLineNumber: 3 }] })
    expect(before[1].gap).toBe(15)
    expect(after).toEqual(before.slice(1))
  })

  it('never shifts a following expression with no hint, and keeps punctuation next to SQL', () => {
    const items: QueryHintLabel[] = [
      { ...label(1, 2), statementScope: 0 }, { ...label(2, 5), statementScope: 0 },
      { ...label(3, 11), kind: 'ordinal', projection: undefined, statementScope: 0 }
    ]
    const settings = { ...appearance, align: 'statement' } as const
    const gaps = (lines: string[]) => hintRows(items, settings, { ...viewport, text: line => lines[line - 1] }).map(row => row.gap)
    expect(gaps(['a, 2,', 'cost', 'ORDER BY 1, x'])).toEqual([0, 0, 0])
    expect(gaps(['a, /* note */ 2,', 'cost', 'ORDER BY 1 DESC'])).toEqual([0, 0, 0])
    expect(gaps(['a, /* note */', 'cost -- note', 'ORDER BY 1;'])).toEqual([80, 64, 8])
    expect(hintColumn('ORDER BY 1;', items[2])).toBe(12)
  })

  it('allows hash comments only in GoogleSQL and accounts for the font of each leading space', () => {
    const items = [label(1, 2), label(2, 7)].map(item => ({ ...item, statementScope: 0 }))
    const settings = { ...appearance, align: 'statement' } as const
    const view = { ...viewport, text: (line: number) => line === 1 ? '1, # id' : '123456',
      leadingWidth: (item: QueryHintLabel) => item.line === 1 ? 6 : 11 }
    expect(hintRows(items, settings, view).map(row => row.gap)).toEqual([0, 0])
    const [first, second] = hintRows(items, settings, { ...view, hashComments: true })
    expect(first.gap + 16 + 6).toBe(second.gap + 48 + 11)
  })

  it('aligns two columns across one statement or the editor without painting offscreen rows', () => {
    const type = (line: number, column: number, text: string, statementScope = 0): QueryHintLabel =>
      ({ ...label(line, column, text), statementScope, kind: 'outputType' })
    const nullable = (line: number, column: number): QueryHintLabel =>
      ({ ...type(line, column, 'nullable'), kind: 'nullability' })
    const items: QueryHintLabel[] = [
      type(1, 2, 'tinyint'), type(2, 2, 'varchar(64)'), nullable(2, 2),
      type(3, 4, 'decimal(12,2)'), nullable(3, 4),
      { ...label(5, 11, 'b'), kind: 'ordinal', projection: undefined, statementScope: 0 },
      type(7, 15, 'money', 12)
    ]
    const view = { ...viewport, text: (line: number) => ['a,', 'b,', 'cde', 'FROM dbo.SampleOrders', 'ORDER BY 2', '', 'SELECT balance'][line - 1] }
    const statement = hintRows(items, { ...appearance, align: 'statement' }, view)
    expect(statement.map(row => row.gap)).toEqual([72, 72, 64, 8, 0])
    // The maximum label width is a ceiling. Short labels fit even in a split editor.
    const split = { ...view, width: 380 }
    expect(hintRows(items, { ...appearance, align: 'statement', maxWidth: 400 }, split)).toEqual(statement)
    expect(statement[1].spaces[1]).toBe(14)
    expect(statement[2].spaces[1]).toBeUndefined()
    const all = hintRows(items, { ...appearance, align: 'editor' }, view)
    expect(all.map(row => row.gap)).toEqual([104, 104, 96, 40, 8])
    const scrolled = { ...view, ranges: [{ startLineNumber: 1, endLineNumber: 2 }] }
    expect(hintRows(items, { ...appearance, align: 'editor' }, scrolled)).toEqual(all.slice(0, 2))
    expect(hintRows(items, { ...appearance, align: 'statement' }, scrolled)).toEqual(statement.slice(0, 2))
    const capped = hintRows(items, { ...appearance, align: 'statement', maxGap: 9 }, view)
    expect(capped[1].spaces[1]).toBeUndefined()
    expect(hintRows(items, { ...appearance, align: 'off' }, view).every(row => !row.gap && !row.spaces.length)).toBe(true)
  })

  it.each(['light', 'dark'] as const)('keeps muted text readable over the %s editor, current line and selection', type => {
    const { colors } = resolveBuiltin(type)
    const editor = hexColor(colors['editor.background'])
    for (const background of ['editor.background', 'editor.lineHighlightBackground', 'editor.selectionBackground'] as const) {
      const surface = composite(hexColor(colors[background]), editor)
      for (const percent of [60, appearance.opacity, 100]) {
        expect(contrast(alpha(hexColor(colors.foreground), hintOpacity(percent)), surface)).toBeGreaterThanOrEqual(4.5)
      }
    }
    expect(hintOpacity(appearance.opacity)).toBe(appearance.opacity)
  })

  it('limits paint to visible lines, skipping folds, the hidden caret line and rows beyond the cap', () => {
    const items = Array.from({ length: 200 }, (_, i) => label(i + 1))
    expect(hintRows(items, appearance, viewport)).toHaveLength(100)
    const ranges = [{ startLineNumber: 20, endLineNumber: 21 }, { startLineNumber: 150, endLineNumber: 151 }]
    expect(hintRows(items, appearance, { ...viewport, ranges, hiddenLine: 20 }).map(row => row.line)).toEqual([21, 150, 151])
  })

  it('keeps highest priorities and combines overflow without collapsing same-line statement identities', () => {
    const a = { ...label(1), priority: 10 }, b = { ...label(1, 4), priority: 90 }
    const actions = [1, 2, 3].map(column => ({ ...label(1, column, 'Results'), statement: true }))
    const [row] = hintRows([a, ...actions, b], { ...appearance, labels: 1 }, viewport)
    expect(row.labels).toEqual([b])
    expect(row.actions.map(action => action.column)).toEqual([1, 2])
    expect(row.overflow).toEqual([a, actions[2]])
  })

  it('shares the display cap across action and projection labels and preserves the chosen callback', () => {
    const low = vi.fn(), high = vi.fn()
    const actions = [low, high]
    const mixed: QueryHintLabel[] = [
      { ...label(1), action: 0, priority: 10 }, ...Array.from({ length: 100 }, (_, i) => label(i + 2)),
      { ...label(102), action: 1, priority: 90 }
    ]
    limitHintLabels(mixed, actions, 100)
    expect(mixed).toHaveLength(100)
    expect(mixed.at(-1)).toMatchObject({ line: 102, action: 0 })
    expect(actions).toEqual([high])
    actions[mixed.at(-1)!.action!]()
    expect(high).toHaveBeenCalledOnce()
    expect(low).not.toHaveBeenCalled()
    const maximum = Array.from({ length: 2001 }, (_, i) => label(i + 1))
    limitHintLabels(maximum, [], 2000)
    expect(maximum).toHaveLength(2000)
    expect(maximum.at(-1)?.line).toBe(2000)
  })

  it('keeps exactly 256 KiB of complete labels and skips a Unicode entry that does not fit', () => {
    const full = { ...label(1, 1, '列'.repeat(170)), evidence: 'OK' }
    const items = Array(511).fill(full) as QueryHintLabel[]
    items.push({ ...full, label: full.label + '列' }, full)
    limitHintLabels(items, [], 2000)
    expect(items).toHaveLength(512)
    expect(items.at(-1)).toBe(full)
    expect(prepareHints({ getLineCount: () => 1, getLineContent: () => 'x' }, items)).toHaveLength(512)
  })

  it('rejects unsafe labels, invalid positions, and unbounded inputs; clips whole Unicode code points', () => {
    const model = { getLineCount: () => 1, getLineContent: () => '😀' }
    const valid = label(1, 3, '<b>$(run)</b>')
    expect(prepareHints(model, [valid, label(0), label(1, 2), label(2), label(1, 4), label(1, 1, '\u202eSQL'),
      { ...valid, evidence: '\r' }, label(1, 3, '\ud800'), label(1, 3, 'x'.repeat(513))])).toEqual([valid])
    expect(prepareHints(model, Array(2001).fill(valid))).toEqual([])
    expect(prepareHints(model, Array(600).fill(label(1, 1, '列'.repeat(200))))).toEqual([])
    expect(inlineLabel('A😀BCDE', { ...appearance, maxWidth: 40 }, text => Array.from(text).length * 8)).toBe('[A😀…]')
    expect(inlineLabel('smallint', { ...appearance, maxWidth: 40 }, text => text.length * 19)).toBe('')
    expect(inlineLabel('tinyint', { ...appearance, maxWidth: 60 }, text => text.length * 7, 'softFill')).toBe('tinyi…')
    expect(inlineLabel('tinyint', { ...appearance, maxWidth: 60 }, text => text.length * 7, 'plain')).toBe('tinyint')
  })
})

let monaco: LoadedMonaco['monaco']
beforeAll(async () => { monaco = (await loadMonaco()).monaco }, 120_000)

function fixture() {
  const root = document.createElement('div')
  document.body.append(root)
  const model = monaco.editor.createModel('SELECT 1; SELECT 2', 'sql')
  const create = () => {
    const host = document.createElement('div')
    root.append(host)
    return monaco.editor.create(host, { model, dimension: { width: 640, height: 200 }, overviewRulerLanes: 0, minimap: { enabled: false } })
  }
  const editor = create(), sibling = create()
  const input = new QuickInputService({ capture: () => null, restore: vi.fn() })
  let current = true, listener: (() => void) | undefined
  const owner = {
    current: () => current, cancelHover: vi.fn(),
    subscribe: (notify: () => void) => { listener = notify; return () => { listener = undefined } }
  }
  const retire = () => { current = false; listener?.() }
  onTestFinished(() => {
    editor.dispose()
    sibling.dispose()
    model.dispose()
    input.dispose()
    root.remove()
    vi.restoreAllMocks()
  })
  return { root, model, editor, sibling, input, owner, retire }
}

describe('pinned Monaco hint rendering', () => {
  it('leaves a press on a label or a gap to the editor and keeps the SQL hover away', () => {
    const { editor, owner, input } = fixture()
    renderQueryHints(monaco, editor, input, owner, [label(1, 9)], appearance)
    const container = editor.getContainerDomNode(), seen = vi.fn()
    for (const name of ['query-hint-inline', 'query-hint-gap']) {
      const node = document.createElement('span')
      node.className = name
      node.addEventListener('mousedown', seen)
      node.addEventListener('mousemove', seen)
      container.append(node)
      owner.cancelHover.mockClear()
      seen.mockClear()
      const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
      node.dispatchEvent(press)
      expect(seen).toHaveBeenCalledExactlyOnceWith(press)
      expect(press.defaultPrevented).toBe(false)
      node.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))
      expect(seen).toHaveBeenCalledOnce()
      expect(owner.cancelHover).toHaveBeenCalledTimes(2)
      node.remove()
    }
  })

  it('excludes an earlier retiring label when aligning a new anchor on the same line', () => {
    const { editor, model, input, owner } = fixture()
    model.setValue('SELECT id, 1,\n       22\nFROM t')
    const literals = [label(1, 13), label(2, 10)]
    const previous = renderQueryHints(monaco, editor, input, owner, [label(1, 10), ...literals], appearance)!
    const retained = previous.retainSurface()!
    previous.dispose()
    vi.spyOn(editor, 'getOffsetForColumn').mockImplementation((line, column) => line === 1 ? 550 : (column - 1) * 8)
    renderQueryHints(monaco, editor, input, owner, literals, appearance, retained.surface)
    const padded = model.getAllDecorations().filter(d => d.options.before?.attachedData === queryHintTag)
    expect(padded.map(d => d.range.startLineNumber)).toEqual([1, 2])
  })

  it.each([['googlesql', 10], ['sql', 9]] as const)('draws a label where a # comment follows the comma as %s reads it', (language, column) => {
    const { editor, model, input, owner } = fixture()
    if (!monaco.languages.getLanguages().some(item => item.id === language)) monaco.languages.register({ id: language })
    monaco.editor.setModelLanguage(model, language)
    model.setValue('SELECT 1, # note')
    renderQueryHints(monaco, editor, input, owner, [label(1, 9)], appearance)
    const drawn = model.getAllDecorations().filter(d => d.options.after?.attachedData === queryHintTag)
    expect(drawn.map(d => d.range.endColumn)).toEqual([column])
  })

  it.each([false, true])('aligns short tab-indented outputs without changing line heights (wrap %s)', wrap => {
    const { editor, model, input, owner } = fixture()
    const text = 'SELECT\n\ta,\n    amount,\n\tb --' + 'x'.repeat(27) + '\nFROM t'
    model.setValue(text)
    model.updateOptions({ tabSize: 4 })
    editor.updateOptions({ wordWrap: wrap ? 'wordWrapColumn' : 'off', wordWrapColumn: 40, fontSize: 16 })
    editor.render(true)
    const top = editor.getTopForLineNumber(5)
    const items = [3, 11, 3].map((column, index): QueryHintLabel => ({
      ...label(index + 2, column), kind: 'outputType', projection: 0, statementScope: 0
    }))
    renderQueryHints(monaco, editor, input, owner, items, { ...appearance, align: 'statement', style: 'softFill', fontSize: 12 })
    editor.render(true)
    const padded = model.getAllDecorations().filter(d => d.options.before?.attachedData === queryHintTag)
    expect(padded.map(d => d.range.startLineNumber)).toEqual(wrap ? [2, 3] : [2, 3, 4])
    expect(editor.getTopForLineNumber(5)).toBe(top)
    expect(model.getValue()).toBe(text)
  })

  it('separates open labels from compact SQL without doubling spaces at a shared anchor', () => {
    const { editor, model, input, owner, root } = fixture()
    const show = (text: string, first: HintStyle, second?: HintStyle, column = 9) => {
      model.setValue(text)
      const items: QueryHintLabel[] = [{ ...label(1, column), kind: 'outputType' }]
      if (second) items.push({ ...label(1, column, 'nullable'), kind: 'nullability' })
      renderQueryHints(monaco, editor, input, owner, items, { ...appearance, overrides: {
        'textEditor.queryHints.outputType.appearance.style': first,
        'textEditor.queryHints.nullability.appearance.style': second ?? 'inherit'
      } })
      editor.render(true)
      expect(model.getValue()).toBe(text)
      return Array.from(root.querySelectorAll('.query-hint-inline'), node => node.textContent).join('').replaceAll('\u00a0', ' ')
    }
    for (const prefix of ['SELECT CAST(1 AS int)', 'SELECT 1 AS [n]']) {
      const sql = prefix + 'UNION ALL SELECT 2'
      expect(show(sql, 'plain', undefined, prefix.length + 1)).toBe(' int ')
      expect(show(sql, 'middleDot', 'plain', prefix.length + 1)).toBe(' · int nullable ')
      expect(show(prefix + ' UNION ALL SELECT 2', 'plain', undefined, prefix.length + 1)).toBe(' int')
    }
    // A separator before more SQL already parts the two: the label goes ahead of it, beside its own value.
    expect(show('SELECT 1,2', 'middleDot')).toBe(' · int')
    expect(show('SELECT 1;SELECT 2', 'plain')).toBe(' int')
    expect(show('SELECT 1,--n', 'middleDot')).toBe(' · int ')
    expect(show('SELECT 1;--n', 'plain')).toBe(' int ')
    expect(show('SELECT 1, 2', 'plain')).toBe(' int')
    expect(show('SELECT 1;', 'middleDot')).toBe(' · int')
    expect(show('SELECT 1,--n', 'plain', 'middleDot')).toBe(' int · nullable ')
    expect(show('SELECT 1,--n', 'middleDot', 'brackets')).toBe(' · int [nullable]')
    expect(show('SELECT 1,--n', 'plain', 'softFill')).toBe(' int nullable ')
  })

  it('reserves the final separator when a peer overflows and reuses it when both hints fit', () => {
    const { editor, model, input, owner } = fixture()
    editor.updateOptions({ wordWrap: 'wordWrapColumn', wordWrapColumn: 40, fontSize: 16 })
    const show = (room: number, items: QueryHintLabel[]) => {
      const line = 'SELECT 1,--'.padEnd(40 - room, '2')
      model.setValue(line + '\nFROM t')
      editor.render(true)
      const top = editor.getTopForLineNumber(2)
      renderQueryHints(monaco, editor, input, owner, items, { ...appearance, style: 'plain' })
      editor.render(true)
      expect(editor.getTopForLineNumber(2)).toBe(top)
      return model.getAllDecorations().flatMap(({ options }) =>
        options.after?.attachedData === queryHintTag ? [options.after.content.replaceAll('\u00a0', ' ')] : [])
    }
    const type = label(1, 9), nullable = label(1, 9, '?')
    expect(show(4, [type])).toEqual([])
    expect(show(5, [type, nullable])).toEqual([' int '])
    expect(show(7, [type, nullable])).toEqual([' int', ' ? '])
  })

  it('preserves both ends of adjacent labels when Monaco splits a long secondary hint', () => {
    const { editor, input, owner, root } = fixture()
    const long = 'c'.repeat(55)
    const items: QueryHintLabel[] = ['a', long, 'b'].map(text => ({ ...label(1, 19, text), kind: 'lineage' }))
    renderQueryHints(monaco, editor, input, owner, items, { ...appearance, style: 'softFill', maxWidth: 800 })
    editor.render(true)
    const pieces = [...root.querySelectorAll<HTMLElement>('.query-hint-inline')]
    expect(pieces.map(node => node.textContent).join('').replaceAll('\u00a0', ' ')).toBe(` a  ${long}  b `)
    // On an ASCII model Monaco splits a token at 50 characters. No margin or clip belongs at that boundary.
    expect(pieces).toHaveLength(4)
    const values = (key: string) => pieces.map(node => getComputedStyle(node).getPropertyValue(key))
    expect(values('--hint-left-inset')).toEqual(['', '', '0px', ''])
    expect(values('--hint-right-inset')).toEqual(['', '0px', '', ''])
    expect(values('--hint-left-radius')[2]).toBe('0px')
    expect(values('--hint-right-radius')[1]).toBe('0px')
  })

  it('applies independent text styles to adjacent labels and actions without changing model text', async () => {
    const { editor, input, owner, root, model } = fixture()
    const text = model.getValue()
    const items: QueryHintLabel[] = [
      { ...label(1, 9, 'int'), kind: 'outputType' },
      { ...label(1, 19, 'nullable'), kind: 'nullability' },
      { ...label(1, 1, 'View Results'), kind: 'viewResults', statement: true }
    ]
    renderQueryHints(monaco, editor, input, owner, items, { ...appearance, overrides: {
      'textEditor.queryHints.outputType.appearance.style': 'angleMarks',
      'textEditor.queryHints.nullability.appearance.style': 'middleDot',
      'textEditor.queryHints.viewResults.appearance.style': 'brackets',
      'textEditor.queryHints.viewResults.appearance.fontSize': '13'
    } })
    await vi.waitFor(() => expect(Array.from(root.querySelectorAll('.query-hint-inline'), node =>
      node.textContent?.trim().replaceAll('\u00a0', ' '))).toEqual(['⟨int⟩', '· nullable']))
    const action = root.querySelector<HTMLButtonElement>('.query-hint-action')!
    expect(action.textContent).toBe('[View Results]')
    expect(action.getAttribute('aria-label')).toBe('View Results')
    expect(action.style.fontSize).toBe('13px')
    expect(model.getValue()).toBe(text)
    const rules = () => editor.getContainerDomNode().querySelector('style')?.textContent
    expect(rules()).not.toContain('::before')
    editor.setSelection(model.getFullModelRange())
    await vi.waitFor(() => expect(rules()).toContain('::before'))
    expect(editor.getSelection()?.equalsRange(model.getFullModelRange())).toBe(true)
    editor.setPosition({ lineNumber: 1, column: 1 })
    await vi.waitFor(() => expect(rules()).not.toContain('::before'))
  })

  it('masks only selected anchors and their spacers across reversed and secondary selections', () => {
    const { editor, model, input, owner, sibling } = fixture()
    model.setValue('a,\nlongName,\nc\nFROM sample')
    editor.setSelections([new monaco.Selection(4, 1, 3, 2), new monaco.Selection(1, 2, 2, 1)])
    const items = [label(1, 2), label(2, 9), label(3, 2)]
    renderQueryHints(monaco, editor, input, owner, items, { ...appearance, style: 'softFill' })
    const injected = () => model.getAllDecorations().filter(d => d.options.after?.attachedData === queryHintTag)
    const ids = injected().map(d => d.id)
    const masked = () => {
      const rules = editor.getContainerDomNode().querySelector('style')!.textContent
      return injected().map(({ options }) => {
        const key = options.after!.inlineClassName!.match(/query-hint-\d+-\d+/)![0]
        if (options.before) expect(options.before.inlineClassName).toContain(key)
        return rules.includes('.' + key + '::before')
      })
    }
    expect(injected().some(d => d.options.before)).toBe(true)
    expect(masked()).toEqual([true, false, true])
    sibling.setSelection(model.getFullModelRange())
    expect(masked()).toEqual([true, false, true])
    editor.setSelection(new monaco.Selection(2, 1, 2, 10))
    expect(masked()).toEqual([false, false, false])
    editor.setSelection(new monaco.Selection(2, 1, 3, 1))
    expect(masked()).toEqual([false, true, false])
    editor.setPosition({ lineNumber: 3, column: 1 })
    expect(masked()).toEqual([false, false, false])
    expect(injected().map(d => d.id)).toEqual(ids)
  })

  it.each([
    ["SELECT abc, N'" + 'e\u0301'.repeat(12) + "'", 'int'],
    ['SELECT abc,\t123456789012345678901', 'int'],
    ['SELECT abc, 123456789012345678901', '文字列']
  ])('preserves a wrapped viewport when an injection would change the line width of %s', (line, type) => {
    const { model, editor, input, owner } = fixture()
    model.setValue(line + '\nFROM t')
    model.updateOptions({ tabSize: 4 })
    editor.updateOptions({ wordWrap: 'wordWrapColumn', wordWrapColumn: 40, fontSize: 16 })
    editor.render(true)
    const top = editor.getTopForLineNumber(2), height = editor.getContentHeight()
    const view = renderQueryHints(monaco, editor, input, owner, [label(1, 11, type)], appearance)!
    editor.render(true)
    expect(model.getAllDecorations().some(item => item.options.after?.attachedData === queryHintTag)).toBe(false)
    expect(editor.getTopForLineNumber(2)).toBe(top)
    expect(editor.getContentHeight()).toBe(height)
    expect(view.inspect()).toBe(true)
    expect(input.getSnapshot().rows[0].item.label).toBe(type)
    view.dispose()
    editor.updateOptions({ wordWrapColumn: 60 })
    renderQueryHints(monaco, editor, input, owner, [label(1, 11, type)], appearance)
    expect(model.getAllDecorations().some(item => item.options.after?.attachedData === queryHintTag)).toBe(true)
  })

  it('recalculates wrapped line space when the model tab size changes in place', async () => {
    const { model, editor, input, owner } = fixture()
    const line = 'SELECT\t' + 'x'.repeat(25)
    model.setValue(line + '\nFROM t')
    model.updateOptions({ tabSize: 4 })
    editor.updateOptions({ wordWrap: 'wordWrapColumn', wordWrapColumn: 40, fontSize: 16 })
    editor.render(true)
    const view = renderQueryHints(monaco, editor, input, owner, [label(1, line.length + 1)], appearance)!
    const injected = () => model.getAllDecorations().some(item => item.options.after?.attachedData === queryHintTag)
    expect(injected()).toBe(true)
    model.updateOptions({ tabSize: 12 })
    await vi.waitFor(() => expect(injected()).toBe(false))
    expect(view.inspect()).toBe(true)
  })

  it('isolates shared-model views, leaves the text and undo stack clean and retires only the hidden owner', () => {
    const { model, editor, sibling, input, owner, retire } = fixture()
    const version = model.getVersionId(), text = model.getValue(), selections = editor.getSelections()
    const view = renderQueryHints(monaco, editor, input, owner, [label(1, 9, 't1')], appearance)!
    const other = renderQueryHints(monaco, sibling, input, { ...owner, subscribe: () => () => {} }, [label(1, 19, 't2')], appearance)!
    editor.render(true)
    sibling.render(true)
    const painted = (editor: typeof sibling) => editor.getDomNode()!.querySelector('.query-hint-inline')?.textContent?.trim()
    expect(painted(editor)).toBe('[t1]')
    expect(painted(sibling)).toBe('[t2]')
    expect(editor.getContribution('css.editor.codeLens')).toBeNull()
    expect(editor.getContribution('editor.contrib.InlayHints')).toBeNull()
    expect(view.inspect()).toBe(true)
    retire()
    expect(input.visible).toBe(false)
    expect(view.inspect()).toBe(false)
    expect(queryHintViews.has(editor)).toBe(false)
    expect(other.rendered).toBe(1)
    editor.render(true)
    sibling.render(true)
    expect(painted(editor)).toBeUndefined()
    expect(painted(sibling)).toBe('[t2]')
    expect(model.getValue()).toBe(text)
    expect(model.getVersionId()).toBe(version)
    expect(model.canUndo()).toBe(false)
    expect(editor.getSelections()).toEqual(selections)
  })

  it('inspects as plain text and navigates to each distinct anchor; a stale picker cannot move a replacement model', () => {
    const { model, editor, input, owner } = fixture()
    const labels = [label(1, 1, '<img>$(run)'), label(1, 11, '<img>$(run)')].map(item => ({ ...item, statement: true }))
    const view = renderQueryHints(monaco, editor, input, owner, labels, appearance)!
    expect(view.inspect()).toBe(true)
    expect(input.getSnapshot().rows.map(row => row.item.description)).toEqual(['Line 1, column 1 · Declared type', 'Line 1, column 11 · Declared type'])
    input.move('next')
    input.accept()
    expect(editor.getPosition()?.column).toBe(11)
    expect(view.inspect()).toBe(true)
    const session = input.getSnapshot().session
    editor.setModel(null)
    const uri = model.uri
    model.dispose()
    const replacement = monaco.editor.createModel('SELECT 1; SELECT 2', 'sql', uri)
    try {
      editor.setModel(replacement)
      input.accept(1, session)
      expect(input.visible).toBe(false)
      expect(view.inspect()).toBe(false)
      expect(editor.getPosition()?.column).toBe(1)
      expect(replacement.getAllDecorations().some(item => item.options.after?.attachedData === queryHintTag)).toBe(false)
    } finally { replacement.dispose() }
  })

  it('clears synchronously on edit without erasing a replacement picker', () => {
    const { model, editor, input, owner } = fixture()
    const view = renderQueryHints(monaco, editor, input, owner, [label(1)], appearance)!
    expect(view.inspect()).toBe(true)
    input.show({ ariaLabel: 'Other', placeholder: 'Other', noun: 'rows', items: [], onDidAccept: vi.fn() })
    model.setValue('SELECT 3')
    expect(view.rendered).toBe(0)
    expect(input.getSnapshot()).toMatchObject({ visible: true, ariaLabel: 'Other' })
    expect(view.inspect()).toBe(false)
  })

  it('keeps keyboard column selection growing across hint updates in every view of the model', () => {
    const { editor, sibling, model, input, owner } = fixture()
    model.setValue('SELECT 1;\nSELECT 2;\nSELECT 3;\nSELECT 4;')
    editor.setPosition({ lineNumber: 1, column: 2 })
    sibling.setPosition({ lineNumber: 4, column: 3 })
    const extend = (count: number) => {
      editor.trigger('keyboard', 'cursorColumnSelectDown', {})
      sibling.trigger('keyboard', 'cursorColumnSelectUp', {})
      expect(editor.getSelections()).toHaveLength(count)
      expect(sibling.getSelections()).toHaveLength(count)
    }
    extend(2)
    const view = renderQueryHints(monaco, editor, input, owner, [label(2, 9)], appearance)!
    expect(view.rendered).toBe(1)
    extend(3)
    view.dispose()
    extend(4)
    editor.trigger('keyboard', 'cursorColumnSelectUp', {})
    editor.trigger('keyboard', 'cursorColumnSelectRight', {})
    expect(editor.getSelections()?.map(range => model.getValueInRange(range))).toEqual(['E', 'E', 'E'])
    renderQueryHints(monaco, editor, input, owner, [label(3, 9)], appearance)
    editor.trigger('keyboard', 'cursorColumnSelectDown', {})
    editor.trigger('keyboard', 'type', { text: 'X' })
    expect(model.getValue()).toBe('SXLECT 1;\nSXLECT 2;\nSXLECT 3;\nSXLECT 4;')
  })

  it.each(['add', 'clear'])('preserves the SQL column when hints to the left of a rectangle change (%s)', change => {
    const { editor, model, input, owner } = fixture()
    const lines = ['SELECT 1, abcdef;', 'SELECT 2, abcdef;', 'SELECT 3, abcdef;']
    model.setValue(lines.join('\n'))
    const show = () => renderQueryHints(monaco, editor, input, owner, lines.map((_, i) => label(i + 1, 9)), appearance)!
    const before = change === 'clear' ? show() : undefined
    if (before) expect(before.rendered).toBe(3)
    editor.setPosition({ lineNumber: 1, column: 14 })
    editor.trigger('keyboard', 'cursorColumnSelectDown', {})
    editor.trigger('keyboard', 'cursorColumnSelectRight', {})
    if (before) before.dispose()
    else show()
    editor.trigger('keyboard', 'cursorColumnSelectDown', {})
    expect(editor.getSelections()?.map(range => model.getValueInRange(range))).toEqual(['d', 'd', 'd'])
    editor.trigger('keyboard', 'type', { text: 'X' })
    expect(model.getValue()).toBe(lines.map(line => line.replace('d', 'X')).join('\n'))
  })

  it('restores deferred hints when the column selection ends', async () => {
    const { editor, model, input, owner } = fixture()
    model.setValue('SELECT 1, abcdef;\nSELECT 2, abcdef;')
    editor.setPosition({ lineNumber: 2, column: 14 })
    editor.trigger('keyboard', 'cursorColumnSelectUp', {})
    const view = renderQueryHints(monaco, editor, input, owner, [label(1, 9)], appearance)!
    expect(view.rendered).toBe(0)
    editor.setPosition({ lineNumber: 1, column: 1 })
    await vi.waitFor(() => expect(view.rendered).toBe(1))
  })

  it('protects the original multi-cursor edit and leaves composition alone', () => {
    const { editor, model, input, owner } = fixture()
    editor.setSelections([new monaco.Selection(1, 9, 1, 9), new monaco.Selection(1, 19, 1, 19)])
    const before = editor.getSelections()
    const mount = () => renderQueryHints(monaco, editor, input, owner, [label(1, 9), label(1, 19)], appearance)
    const view = mount()!
    expect(editor.getSelections()).toEqual(before)
    expect(view.rendered).toBe(2)
    editor.trigger('keyboard', 'compositionStart', {})
    expect(view.rendered).toBe(0)
    expect(mount()).toBeUndefined()
    editor.trigger('keyboard', 'compositionEnd', {})
    const fresh = mount()!
    editor.trigger('keyboard', 'type', { text: '0' })
    expect(model.getValue()).toBe('SELECT 10; SELECT 20')
    expect(fresh.rendered).toBe(0)
  })

  it('uses only registered action icons and keeps the action name accessible', () => {
    const { editor, input, owner, root } = fixture()
    const items: QueryHintLabel[] = [
      { ...label(1, 1, 'Describe'), kind: 'describeSchema', statement: true, icon: 'symbol-structure' },
      { ...label(1, 11, 'Result'), kind: 'viewResults', statement: true, icon: 'icon onclick' as never }
    ]
    const view = renderQueryHints(monaco, editor, input, owner, items, appearance)!
    const buttons = root.querySelectorAll<HTMLButtonElement>('.query-hint-action')
    expect(buttons[0].textContent).toBe('[Describe]')
    expect(buttons[0].getAttribute('aria-label')).toBe('Describe')
    expect(buttons[0].querySelector('[data-icon="symbol-structure"]')?.getAttribute('aria-hidden')).toBe('true')
    expect(buttons[1].childElementCount).toBe(0)
    view.dispose()
  })

  it('keeps keyboard focus, accessible descriptions and disabled tooltips on layout changes', async () => {
    const { editor, input, owner, root } = fixture()
    const items = [label(1, 1, 'First'), label(1, 11, 'Second')].map(item => ({ ...item, statement: true }))
    renderQueryHints(monaco, editor, input, owner, items, { ...appearance, actionCap: 1, hover: false })
    const button = () => root.querySelector<HTMLButtonElement>('.query-hint-overflow')!
    const old = button()
    expect(old.title).toBe('')
    expect(old.getAttribute('aria-label')).toBe('Inspect 1 more hint')
    const action = root.querySelector<HTMLButtonElement>('.query-hint-action')!
    expect(action.title).toBe('')
    expect(action.getAttribute('aria-description')).toContain('Declared type')
    old.focus()
    editor.layout({ width: 620, height: 210 })
    await vi.waitFor(() => expect(button()).not.toBe(old))
    expect(document.activeElement).toBe(button())
  })

  it('uses inert text for the action and takes the exact second statement from overflow', () => {
    const { editor, input, owner, root } = fixture()
    const items = [label(1, 1, '<b>Results</b>'), label(1, 11, 'Results')].map(item => ({ ...item, statement: true }))
    const view = renderQueryHints(monaco, editor, input, owner, items, { ...appearance, actionCap: 1 })!
    const action = root.querySelector<HTMLButtonElement>('.query-hint-action')!
    const more = root.querySelector<HTMLButtonElement>('.query-hint-overflow')!
    expect(action.textContent).toBe('[<b>Results</b>]')
    expect(action.getAttribute('aria-label')).toBe('<b>Results</b>')
    expect(action.childElementCount).toBe(0)
    expect(more.textContent).toBe('+1')
    more.click()
    expect(input.getSnapshot().rows).toHaveLength(1)
    input.accept()
    expect(editor.getPosition()?.column).toBe(11)
    view.dispose()
    more.click()
    expect(input.visible).toBe(false)
  })

  it('retires the smoke binding on target, workspace or pane change even with the model still mounted', () => {
    const { editor, input } = fixture()
    const listeners = new Set<() => void>()
    const subscribe = (f: () => void) => { listeners.add(f); return () => listeners.delete(f) }
    const changed = () => { for (const listener of listeners) listener() }
    let visible = true, sql = true, targetId = 'a'
    const resume = vi.fn()
    const hook = queryHintTestHook({
      queryHints: { suspendFixture: () => ({ dispose: resume }) },
      monaco, quickInput: input, editorPeek: { cancelHover: vi.fn() },
      documents: { subscribe, getSnapshot: () => ({ activeId: 'q' }), editorOf: () => editor, get: () => ({ targetId }),
        languageContext: () => ({ documentId: 'q', provider: 'sqlserver', database: 'master' }) },
      editorGroups: { subscribe, groupOf: () => ({ id: 'group', active: 'q' }) }, connections: { subscribe },
      panes: { subscribe, getSnapshot: () => ({ editor: visible }) }, workspace: { subscribe, sqlHidden: { hidden: () => !sql } }
    } as never)
    for (const change of [() => { targetId = 'b' }, () => { visible = false }, () => { sql = false }]) {
      visible = sql = true
      expect(hook.mount([label(1, 9)])).toBe(true)
      resume.mockClear()
      expect(hook.snapshot()?.rendered).toBe(1)
      expect(hook.inspect()).toBe(true)
      change()
      changed()
      expect(resume).toHaveBeenCalledOnce()
      expect(hook.snapshot()?.rendered).toBe(0)
      expect(hook.inspect()).toBe(false)
      expect(input.visible).toBe(false)
      expect(listeners.size).toBe(0)
    }
  })

  it.each([{ ctrlKey: true }, { metaKey: true, shiftKey: true }])('does not turn a tagged hover or click into a definition lookup (%o)', browserEvent => {
    const execute = vi.fn(), hover = vi.fn(), cancelHover = vi.fn(), matches = vi.fn(() => true)
    const onMouseMove = vi.fn(), onMouseUp = vi.fn()
    bindDefinitionPointer({ monaco, commands: { execute } as never, editorPeek: { hover, cancelHover } as never, gestures: { matches } as never }, {
      onMouseMove, onMouseUp, onMouseLeave: vi.fn(), getModel: () => ({}), getContribution: () => null
    } as never)
    const target = { type: monaco.editor.MouseTargetType.CONTENT_TEXT, position: { lineNumber: 1, column: 1 },
      detail: { injectedText: { options: { attachedData: queryHintTag } } } }
    const event = { target, event: { browserEvent, leftButton: true, detail: 1 } }
    onMouseMove.mock.calls[0][0](event)
    onMouseUp.mock.calls[0][0](event)
    expect(cancelHover).toHaveBeenCalledTimes(2)
    expect(matches).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(hover).not.toHaveBeenCalled()
  })
})
