// @vitest-environment happy-dom
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import PlanDocument from '../src/renderer/src/plans/PlanDocument'
import { planLimits } from '../src/shared/plans'

const retainedPlans = { getSnapshot: () => ({ entries: [] }), subscribe: () => () => {} }
const captured = vi.hoisted(() => ({ viewer: vi.fn() }))
vi.mock('../src/renderer/src/plans/PlanViewer', () => ({ default: (props: unknown) => { captured.viewer(props); return null } }))
const follows = { onDidScrollChange: () => ({ dispose() {} }), onDidChangeCursorSelection: () => ({ dispose() {} }) }

it('waits for a new XML document to finish filling before mapping the caret back to an operator', async () => {
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div'), root = createRoot(host)
  document.body.append(host)
  let filling = true, text = '<ShowPlanXML', revision = 1, changed: (() => void) | undefined, position = { lineNumber: 1, column: 1 }
  let range: { startColumn: number; endColumn: number } | undefined
  const select = vi.fn((value: { startColumn: number; endColumn: number }) => { range = value; position = { lineNumber: 1, column: value.endColumn } })
  const model = { getValue: () => text, getVersionId: () => revision, getPositionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 }), getOffsetAt: (value: typeof position) => value.column - 1,
    onDidChangeContent: (callback: () => void) => { changed = callback; return { dispose() {} } } }
  const workbench = { retainedPlans, documents: { getModel: () => model, isFilling: () => filling, editorOf: () => ({ ...follows, setSelection: select, revealRangeInCenter() {}, focus() {}, getPosition: () => position,
    getSelection: () => range ? { startLineNumber: 1, startColumn: range.startColumn, endColumn: range.endColumn, isEmpty: () => false } : undefined }) },
    planPreparation: { takeXml: () => ({ statement: 0, operator: 1, nodeId: '1' }), watchDocument() {} } } as unknown as Workbench
  function Document() { const [source, setSource] = useState(false); return createElement(PlanDocument, { documentId: 'new', source, onSource: setSource }) }
  try {
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Document) })))
    const graph = host.querySelector<HTMLButtonElement>('button')!
    expect(graph.disabled).toBe(true)
    expect(select).not.toHaveBeenCalled()
    text = '<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><StmtSimple><RelOp NodeId="0"><RelOp NodeId="1" /></RelOp></StmtSimple></ShowPlanXML>'
    filling = false; revision++
    await act(async () => { changed?.(); await vi.advanceTimersByTimeAsync(150) })
    expect(graph.disabled).toBe(false)
    expect(select).toHaveBeenCalledOnce()
    expect(text.slice(range!.startColumn - 1)).toMatch(/^<RelOp NodeId="1"/)
    await act(async () => graph.click())
    expect(captured.viewer.mock.lastCall?.[0].xmlNavigation).toMatchObject({ statement: 0, operator: 1, nodeId: '1' })
    // Ordinary view switches leave XML's selection/scroll and graph's selection independent.
    const xml = host.querySelectorAll<HTMLButtonElement>('button')[1]
    select.mockClear()
    await act(async () => xml.click())
    expect(select).not.toHaveBeenCalled()
    await act(async () => graph.click())
    expect(captured.viewer.mock.lastCall?.[0].xmlNavigation).toBeUndefined()
    // Moving the XML caret still intentionally navigates the graph.
    await act(async () => xml.click())
    range = undefined; position = { lineNumber: 1, column: text.indexOf('<RelOp NodeId="0"') + 2 }
    await act(async () => graph.click())
    expect(captured.viewer.mock.lastCall?.[0].xmlNavigation).toMatchObject({ statement: 0, operator: 0, nodeId: '0' })
    // Explicit navigation targets XML even when the graph was already prepared.
    await act(async () => captured.viewer.mock.lastCall?.[0].navigateXml({ statement: 0, operator: 1, nodeId: '1' }))
    expect(select).toHaveBeenCalledOnce()
    await act(async () => graph.click())
    expect(captured.viewer.mock.lastCall?.[0].xmlNavigation).toMatchObject({ statement: 0, operator: 1, nodeId: '1' })
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers() }
})

it('keeps the XML caret independent of graph selection across a document tab round trip', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div'), root = createRoot(host)
  document.body.append(host)
  const text = '<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><StmtSimple><RelOp NodeId="0"><RelOp NodeId="1" /></RelOp></StmtSimple></ShowPlanXML>'
  let position = { lineNumber: 1, column: text.indexOf('<RelOp NodeId="1"') + 2 }
  const model = { getValue: () => text, getVersionId: () => 1, getPositionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 }), getOffsetAt: (value: typeof position) => value.column - 1,
    onDidChangeContent: () => ({ dispose() {} }) }
  const workbench = { retainedPlans, documents: { getModel: () => model, isFilling: () => false, editorOf: () => ({ ...follows, setSelection() {}, revealRangeInCenter() {}, focus() {}, getPosition: () => position, getSelection: () => undefined }) },
    planPreparation: { takeXml: () => undefined, watchDocument() {} } } as unknown as Workbench
  // The editor area keeps the Graph/XML mode with the document panel and unmounts the document while its tab is hidden.
  let source = false
  const draw = (shown: boolean) => root.render(createElement(WorkbenchProvider, { workbench,
    children: shown ? createElement(PlanDocument, { documentId: 'saved', source, onSource: value => { source = value; draw(true) } }) : null }))
  const render = (shown: boolean) => act(async () => draw(shown))
  const buttons = () => host.querySelectorAll<HTMLButtonElement>('button')
  try {
    await render(true)
    captured.viewer.mockClear()
    await act(async () => buttons()[1].click())
    expect(source).toBe(true)
    await render(false)
    await render(true)
    expect(buttons()[1].getAttribute('aria-checked')).toBe('true')
    await act(async () => buttons()[0].click())
    expect(captured.viewer).toHaveBeenCalled()
    expect(captured.viewer.mock.lastCall?.[0].xmlNavigation).toBeUndefined()
    // After another round trip, a moved caret still navigates the graph.
    await act(async () => buttons()[1].click())
    await render(false)
    await render(true)
    position = { lineNumber: 1, column: text.indexOf('<RelOp NodeId="0"') + 2 }
    await act(async () => buttons()[0].click())
    expect(captured.viewer.mock.lastCall?.[0].xmlNavigation).toMatchObject({ statement: 0, operator: 0, nodeId: '0' })
  } finally { await act(async () => root.unmount()); host.remove() }
})

it('reads the XML once per revision across Go to XML and caret-to-graph navigation', async () => {
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div'), root = createRoot(host)
  document.body.append(host)
  const plan = (first: string, second: string) => `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><StmtSimple><RelOp NodeId="${first}"><RelOp NodeId="${second}" /></RelOp></StmtSimple></ShowPlanXML>`
  let text = plan('0', '1'), revision = 1, reads = 0, changed: (() => void) | undefined
  let position = { lineNumber: 1, column: 1 }
  const model = { getValue: () => { reads++; return text }, getVersionId: () => revision, getPositionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 }), getOffsetAt: (value: typeof position) => value.column - 1,
    onDidChangeContent: (callback: () => void) => { changed = callback; return { dispose() {} } } }
  const workbench = { retainedPlans, documents: { getModel: () => model, isFilling: () => false, editorOf: () => ({ ...follows, setSelection() {}, revealRangeInCenter() {}, focus() {}, getPosition: () => position, getSelection: () => undefined }) },
    planPreparation: { takeXml: () => undefined, watchDocument() {} } } as unknown as Workbench
  function Document() { const [source, setSource] = useState(false); return createElement(PlanDocument, { documentId: 'indexed', source, onSource: setSource }) }
  const buttons = () => host.querySelectorAll<HTMLButtonElement>('button')
  try {
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Document) })))
    expect(reads).toBe(0)
    await act(async () => captured.viewer.mock.lastCall?.[0].navigateXml({ statement: 0, operator: 1, nodeId: '1' }))
    expect(reads).toBe(1)
    position = { lineNumber: 1, column: text.indexOf('<RelOp NodeId="0"') + 2 }
    await act(async () => buttons()[0].click())
    expect(captured.viewer.mock.lastCall?.[0].xmlNavigation).toMatchObject({ statement: 0, operator: 0, nodeId: '0' })
    expect(reads).toBe(1)
    // An edit makes the next navigation read the new XML instead of reusing stale operator locations.
    await act(async () => buttons()[1].click())
    text = plan('5', '6'); revision++
    await act(async () => { changed?.(); await vi.advanceTimersByTimeAsync(150) })
    position = { lineNumber: 1, column: text.indexOf('<RelOp NodeId="6"') + 2 }
    await act(async () => buttons()[0].click())
    expect(captured.viewer.mock.lastCall?.[0].xmlNavigation).toMatchObject({ statement: 0, operator: 1, nodeId: '6' })
    expect(reads).toBe(2)
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers() }
})

it('measures an editor its tab hid and draws a long line as far as the element Go to XML names', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div'), root = createRoot(host)
  document.body.append(host)
  let operators = 0
  const relOp = () => `<RelOp NodeId="${operators++}" />`
  const text = `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><StmtSimple>${relOp()}${`<Filler Value="${'x'.repeat(200)}" />`.repeat(80)}${relOp()}</StmtSimple></ShowPlanXML>`
  const model = { getValue: () => text, getVersionId: () => 1, getPositionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 }), getOffsetAt: (value: { column: number }) => value.column - 1,
    onDidChangeContent: () => ({ dispose() {} }) }
  const calls: string[] = []
  let range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } | undefined
  const editor = { ...follows, resetLineWidthCaches: () => { calls.push('reset') }, layout: () => { calls.push('layout') }, updateOptions: (options: { stopRenderingLineAfter: number }) => { calls.push(`draw ${options.stopRenderingLineAfter}`) },
    setSelection: (value: typeof range) => { range = value }, revealRangeInCenter: (value: typeof range) => { calls.push(`reveal ${value!.startColumn}`) }, focus() {}, getPosition: () => ({ lineNumber: 1, column: 1 }),
    getSelection: () => range && { ...range, isEmpty: () => false } }
  const workbench = { retainedPlans, documents: { getModel: () => model, isFilling: () => false, editorOf: () => editor }, planPreparation: { takeXml: () => undefined, watchDocument() {} } } as unknown as Workbench
  // The editor area keeps the view with the tab, and draws the document only while its tab shows.
  let show!: (shown: boolean) => void
  function Document() {
    const [source, setSource] = useState(false), [shown, setShown] = useState(true)
    show = setShown
    return shown ? createElement(PlanDocument, { documentId: 'oneline', source, onSource: setSource }) : null
  }
  const go = (operator: number) => act(async () => captured.viewer.mock.lastCall?.[0].navigateXml({ statement: 0, operator, nodeId: String(operator) }))
  try {
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Document) })))
    expect(calls).toEqual([])
    // Line widths read while the editor was hidden are 0, which would leave the reveal nowhere to scroll.
    await go(0)
    const first = text.indexOf('<RelOp NodeId="0"') + 1
    expect(calls).toEqual(['reset', 'layout', `reveal ${first}`])
    await act(async () => host.querySelectorAll<HTMLButtonElement>('button')[0].click())
    calls.length = 0
    await go(1)
    const start = text.indexOf('<RelOp NodeId="1"') + 1, end = start + '<RelOp NodeId="1" />'.length
    expect(end).toBeGreaterThan(10_000)
    expect(calls).toEqual(['reset', 'layout', `draw ${end + 1_000}`, `reveal ${start}`])
    // The editor's other documents get Monaco's own limit back.
    calls.length = 0
    await act(async () => host.querySelectorAll<HTMLButtonElement>('button')[0].click())
    expect(calls).toEqual(['draw 10000'])
    // Back in XML, and back from another tab, the kept selection is drawn and in view again.
    calls.length = 0
    await act(async () => host.querySelectorAll<HTMLButtonElement>('button')[1].click())
    const shown = ['reset', 'layout', `draw ${end + 1_000}`, `reveal ${start}`]
    expect(calls).toEqual(shown)
    await act(async () => show(false))
    expect(calls.at(-1)).toBe('draw 10000')
    calls.length = 0
    await act(async () => show(true))
    expect(calls).toEqual(shown)
  } finally { await act(async () => root.unmount()); host.remove() }
})

it('sets up the editor of the group a plan moves to and gives the old one its limit back', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div'), root = createRoot(host)
  document.body.append(host)
  const text = `<ShowPlanXML>${'x'.repeat(12_000)}</ShowPlanXML>`, model = { getValue: () => text, getVersionId: () => 1, onDidChangeContent: () => ({ dispose() {} }) }
  const calls: string[] = [], place = { startLineNumber: 1, startColumn: 11_000, endLineNumber: 1, endColumn: 11_020 }
  const editor = (name: string) => ({ ...follows, layout: () => { calls.push(`${name} layout`) }, updateOptions: (options: { stopRenderingLineAfter: number }) => { calls.push(`${name} draw ${options.stopRenderingLineAfter}`) },
    revealRangeInCenter: (value: typeof place) => { calls.push(`${name} reveal ${value.startColumn}`) }, getSelection: () => place })
  const editors: Record<string, ReturnType<typeof editor>> = { left: editor('left'), right: editor('right') }
  let group = 'left'
  const workbench = { retainedPlans, documents: { getModel: () => model, isFilling: () => false, editorOf: () => editors[group] }, planPreparation: { takeXml: () => undefined, watchDocument() {} } } as unknown as Workbench
  const show = (value: string) => act(async () => { group = value; root.render(createElement(WorkbenchProvider, { workbench, children: createElement(PlanDocument, { documentId: 'moved', place: value, source: true, onSource() {} }) })) })
  try {
    await show('left')
    expect(calls).toEqual(['left layout', 'left draw 12020', 'left reveal 11000'])
    calls.length = 0
    await show('right')
    expect(calls).toEqual(['left draw 10000', 'right layout', 'right draw 12020', 'right reveal 11000'])
    // However far along the line the place is, only so much of the line is drawn.
    calls.length = 0
    Object.assign(place, { startColumn: 300_000, endColumn: 300_020 })
    await show('left')
    expect(calls).toEqual(['right draw 10000', 'left layout', 'left draw 250000', 'left reveal 300000'])
  } finally { await act(async () => root.unmount()); host.remove() }
})

it('comes back to where the XML was scrolled, and to its selection when that changed meanwhile', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div'), root = createRoot(host)
  document.body.append(host)
  const text = `<ShowPlanXML>${'x'.repeat(30_000)}</ShowPlanXML>`, other = {}
  const model = { getValue: () => text, getVersionId: () => 1, onDidChangeContent: () => ({ dispose() {} }) }
  const range = (startColumn: number) => ({ startLineNumber: 1, startColumn, endLineNumber: 1, endColumn: startColumn + 20, equalsRange: (value: { startColumn: number }) => value.startColumn === startColumn })
  // As Monaco does, it scrolls no farther than the width it knows, and forgets a long line's width with another limit.
  let shown: object = model, place = range(5_000), limit = 10_000, known = 0, left = 0, top = 0, width = 800
  const listeners = new Set<() => void>(), calls: string[] = []
  const listen = (listener: () => void) => { listeners.add(listener); return { dispose: () => { listeners.delete(listener) } } }
  const scroll = (scrollLeft: number) => { left = Math.min(scrollLeft, known); for (const listener of [...listeners]) listener() }
  const editor = { resetLineWidthCaches: () => { known = 0 }, layout: () => scroll(left), getModel: () => shown, getSelection: () => place, onDidScrollChange: listen, onDidChangeCursorSelection: listen,
    updateOptions: (options: { stopRenderingLineAfter: number }) => { limit = options.stopRenderingLineAfter; known = 0; scroll(left) },
    getVisibleRanges: () => [{ startLineNumber: 1, endLineNumber: 1 }], getWidthOfLine: () => known = limit,
    getOffsetForColumn: (_line: number, column: number) => column, getTopForLineNumber: () => 0, getLayoutInfo: () => ({ contentWidth: width, height: 400 }),
    getScrollLeft: () => left, getScrollTop: () => top, setScrollPosition: (value: { scrollLeft?: number; scrollTop?: number }) => { top = value.scrollTop ?? top; if (value.scrollLeft !== undefined) scroll(value.scrollLeft) },
    revealRangeInCenter: (value: typeof place) => { calls.push(`reveal ${value.startColumn}`); editor.getWidthOfLine(); scroll(value.startColumn) } }
  const workbench = { retainedPlans, documents: { getModel: () => model, isFilling: () => false, editorOf: () => editor }, planPreparation: { takeXml: () => undefined, watchDocument() {} } } as unknown as Workbench
  const show = (visible: boolean, source = true) => act(async () => root.render(createElement(WorkbenchProvider, { workbench,
    children: visible ? createElement(PlanDocument, { documentId: 'read', source, onSource() {} }) : null })))
  try {
    // A place Monaco draws by itself is kept too, though it returns to the caret of a line it has not measured.
    await show(true)
    editor.getWidthOfLine(); scroll(3_000)
    shown = other; scroll(0)
    await show(false)
    shown = model
    await show(true)
    expect([left, calls]).toEqual([3_000, []])
    await show(false)
    place = range(6_000)
    await show(true)
    expect(calls).toEqual(['reveal 6000'])
    calls.length = 0
    await show(false)
    place = range(20_000)
    await show(true)
    expect(calls).toEqual(['reveal 20000'])
    calls.length = 0
    // Read on, away from the selected operator, then to another tab, whose document scrolls the same editor.
    scroll(18_000)
    shown = other; scroll(0)
    await show(false)
    expect(listeners.size).toBe(0)
    shown = model
    await show(true)
    expect([left, calls]).toEqual([18_000, []])
    // The same from the graph.
    scroll(17_000)
    await show(true, false)
    expect(left).toBe(0)
    await show(true)
    expect([left, calls]).toEqual([17_000, []])
    // A caret put near the start does not cut the line shorter where the person reads.
    place = range(5); scroll(19_500)
    await show(false)
    await show(true)
    expect([left, calls]).toEqual([19_500, []])
    // In a narrower editor, a selection that was in view is kept in view.
    place = range(16_250); scroll(16_100)
    await show(false)
    width = 100
    await show(true)
    expect([left, calls]).toEqual([16_250, ['reveal 16250']])
    calls.length = 0
    // A place chosen while another tab showed is where to go.
    await show(false)
    place = range(15_000)
    await show(true)
    expect(calls).toEqual(['reveal 15000'])
  } finally { await act(async () => root.unmount()); host.remove() }
})

it('gives the focus the graph had to the XML of a plan that proves too large for a graph, and takes it from nothing else', async () => {
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  for (const other of [false, true]) {
    const host = document.createElement('div'), root = createRoot(host), elsewhere = document.createElement('button')
    document.body.append(host, elsewhere)
    let filling = true, length = 10, changed: (() => void) | undefined
    const model = { getValue: () => '', getValueLength: () => length, getVersionId: () => length, onDidChangeContent: (callback: () => void) => { changed = callback; return { dispose() {} } } }
    const focusActive = vi.fn(), snapshot = { activeId: 'big', documents: [] }
    const editor = { ...follows, getContainerDomNode: () => host, layout() {}, resetLineWidthCaches() {}, getModel: () => model, getSelection: () => undefined, getPosition: () => undefined }
    const workbench = { retainedPlans, documents: { getModel: () => model, isFilling: () => filling, editorOf: () => editor, getSnapshot: () => snapshot, subscribe: () => () => {}, focusActive }, planPreparation: { takeXml: () => undefined, watchDocument() {} } } as unknown as Workbench
    function Document() { const [source, setSource] = useState(false); return createElement(PlanDocument, { documentId: 'big', source, onSource: setSource }) }
    try {
      await act(async () => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Document) })))
      expect(focusActive).not.toHaveBeenCalled()
      if (other) elsewhere.focus()
      filling = false; length = planLimits.characters + 1
      await act(async () => { changed?.(); await vi.advanceTimersByTimeAsync(150) })
      expect(focusActive).toHaveBeenCalledTimes(other ? 0 : 1)
    } finally { await act(async () => root.unmount()); host.remove(); elsewhere.remove() }
  }
  vi.useRealTimers()
})
