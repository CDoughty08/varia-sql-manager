// @vitest-environment happy-dom
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { bindDefinitionPointer } from '../src/renderer/src/editor/create-editor'
import { hintColumn, hintOpacity, hintRows, inlineLabel, limitHintLabels, prepareHints, type QueryHintAppearance, type QueryHintLabel } from '../src/renderer/src/editor/query-hint-layout'
import { queryHintTag, queryHintViews } from '../src/renderer/src/editor/query-hint-target'
import { renderQueryHints } from '../src/renderer/src/editor/query-hint-renderer'
import { queryHintTestHook } from '../src/renderer/src/editor/query-hint-test'
import { QuickInputService } from '../src/renderer/src/quickinput/QuickInputService'
import { alpha, composite, contrast, hexColor } from '../src/shared/theme/color'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { loadMonaco, type LoadedMonaco } from './fixtures/monaco-runtime'

const appearance: QueryHintAppearance = {
  align: true, maxGap: 20, brackets: true, labels: 3, actionCap: 2, maxWidth: 280, hideCaret: false,
  fontSize: 11, opacity: 85, hover: true
}
const label = (line: number, column = 2, name = 'int'): QueryHintLabel =>
  ({ line, column, label: name, projection: 1, evidence: 'Declared type' })
const viewport = {
  ranges: [{ startLineNumber: 1, endLineNumber: 101 }], width: 780, spaceWidth: 8, wrappingColumn: -1,
  text: (line: number) => ['a,', 'b AS [字], -- output', ', c'][line - 1] ?? 'x',
  offset: (_: number, column: number) => (column - 1) * 8
}

describe('query hint layout', () => {
  it('uses measured positions after a trailing comma, stays before comments and keeps leading commas with their own expression', () => {
    const items = [label(1), label(2, 9), label(3, 4)]
    expect(items.map(item => hintColumn(viewport.text(item.line), item))).toEqual([3, 10, 4])
    expect(hintColumn('a \t, -- note', items[0])).toBe(5)
    expect(hintColumn('a -- ,', items[0])).toBe(2)
    expect(hintColumn('a /* , */', items[0])).toBe(2)
    const view = { ...viewport, offset: (line: number, column: number) => viewport.offset(line, column) + (line === 2 ? 8 : 0) }
    expect(hintRows(items, appearance, view).map(row => row.gap)).toEqual([64, 0, 56])
    for (const override of [{ width: 160 }, { wrappingColumn: 60 }, { text: () => '\titem' }]) {
      expect(hintRows(items, appearance, { ...view, ...override }).map(row => row.gap)).toEqual([0, 0, 0])
    }
    expect(hintRows(items, { ...appearance, maxGap: 3 }, view).map(row => row.gap)).toEqual([0, 0, 0])
    expect(hintRows([items[0], { ...items[1], projection: 2 }, items[2]], appearance, view).map(row => row.gap)).toEqual([0, 0, 0])
    expect(hintRows([items[0], label(2), ...items.slice(1)], appearance, view).map(row => row.gap)).toEqual([0, 0, 0])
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
      { ...label(1, 1, 'Describe'), statement: true, icon: 'symbol-structure' },
      { ...label(1, 11, 'Result'), statement: true, icon: 'icon onclick' as never }
    ]
    const view = renderQueryHints(monaco, editor, input, owner, items, appearance)!
    const buttons = root.querySelectorAll<HTMLButtonElement>('.query-hint-action')
    expect(buttons[0].textContent).toBe('Describe')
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
    expect(action.textContent).toBe('<b>Results</b>')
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
