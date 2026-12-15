import type { editor, IRange, Selection } from 'monaco-editor/editor/editor.api.js'
import type { QueryHintsResult } from '../../../shared/query-hints/ipc'
import type { HintView } from '../../../shared/query-hints/visibility'
import type { SettingsValues } from '../../../shared/settings/catalog'
import { monacoEscapeContextKeys, peekCardContextKey } from '../languages/EditorPeekService'
import type { QuickInputService } from '../quickinput/QuickInputService'
import { columnTrace, type ColumnTrace } from './query-hint-trace'

type Editor = editor.IStandaloneCodeEditor
interface Active extends ColumnTrace {
  graph: QueryHintsResult
  origin: Selection
  cursor: Selection
  index: number
  pinned: boolean
  navigation: boolean
  detailed: boolean
  ranges: IRange[]
}

// Monaco exposes this scoped service on CodeEditorWidget, outside the standalone API's declared surface.
// Missing context is not enough evidence to override a widget's Escape.
export function traceEscapeFree(editor: Editor): boolean {
  const keys = (editor as unknown as { contextKeyService?: { getContextKeyValue(key: string): unknown } }).contextKeyService
  const selections = editor.getSelections()
  return !!keys && selections?.length === 1 && selections[0].isEmpty() && !keys.getContextKeyValue(peekCardContextKey)
    && !monacoEscapeContextKeys.some(key => keys.getContextKeyValue(key))
}

/** One trace and its keyboard navigation belong to exactly one editor, even for a shared model. */
export class QueryHintTrace {
  private decorations?: editor.IEditorDecorationsCollection
  private picker?: number
  private active?: Active
  private pending?: { origin: Selection; inspect: boolean }
  private dismissed?: Selection
  private requested = false

  constructor(private readonly editor: Editor, private readonly quickInput: QuickInputService,
    private readonly current: (graph: QueryHintsResult) => boolean) {}

  get explicit() { return this.requested }
  get visible() { return this.valid(this.active) }
  get navigable() { return this.visible && !!this.active?.navigation }

  private valid(trace?: Active): trace is Active {
    const selections = this.editor.getSelections()
    return !!trace && trace === this.active && selections?.length === 1 && this.current(trace.graph)
      && (trace.pinned || trace.cursor.equalsSelection(selections[0]))
  }

  request(inspect: boolean) {
    const origin = this.editor.getSelection()
    if (!origin || this.editor.getSelections()?.length !== 1) return false
    this.reset()
    this.requested = true
    this.pending = { origin, inspect }
    return true
  }

  /** Retire a graph, but preserve a command waiting for its first analysis. */
  retire() {
    this.active = undefined
    this.decorations?.clear()
    this.decorations = undefined
    this.closePicker()
  }

  closePicker() {
    if (this.picker !== undefined && this.quickInput.getSnapshot().session === this.picker) this.quickInput.hide('blur')
    this.picker = undefined
  }

  reset(dismiss = false) {
    this.requested = false
    this.pending = undefined
    this.dismissed = dismiss ? this.editor.getSelection() ?? undefined : undefined
    this.retire()
  }

  update(graph: QueryHintsResult, settings: SettingsValues, view: HintView) {
    const model = this.editor.getModel(), origin = this.editor.getSelection()
    if (!model || !origin || this.editor.getSelections()?.length !== 1) { this.retire(); return }
    if (this.active?.graph === graph && this.valid(this.active)) return
    this.retire()
    if (this.dismissed?.equalsSelection(origin)) return
    this.dismissed = undefined
    const command = this.pending
    this.pending = undefined
    if (command && !command.origin.equalsSelection(origin)) return
    const trace = columnTrace(graph, {
      settings, view, explicit: !!command, caret: model.getOffsetAt(origin.getPosition()),
      selection: { start: model.getOffsetAt(origin.getStartPosition()), end: model.getOffsetAt(origin.getEndPosition()) }
    })
    if (!trace) return
    const ranges = trace.hops.map(({ span }) => {
      const start = model.getPositionAt(span.start), end = model.getPositionAt(span.end)
      return { startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column }
    })
    const style = settings['textEditor.queryHints.trace.style']
    this.active = {
      ...trace, graph, origin, cursor: origin, index: 0, ranges,
      pinned: settings['textEditor.queryHints.trace.pin'], navigation: settings['textEditor.queryHints.trace.navigation'],
      detailed: settings['textEditor.queryHints.trace.detail'] === 'detailed'
    }
    this.decorations = this.editor.createDecorationsCollection(ranges.map((range, index) => ({
      range, options: { className: 'query-hint-trace-' + style + (index ? '' : ' query-hint-trace-origin') }
    })))
    if (command?.inspect && this.editor.hasTextFocus() && !this.quickInput.visible) this.inspect()
  }

  step(delta: 1 | -1) {
    const trace = this.active
    return !!trace?.navigation && this.go(trace, (trace.index + delta + trace.hops.length) % trace.hops.length)
  }

  returnToOrigin() {
    return !!this.active && this.go(this.active, 0)
  }

  private go(trace: Active, index: number) {
    if (!this.valid(trace)) return false
    const range = index ? trace.ranges[index] : trace.origin
    trace.index = index
    if (!index) this.editor.setSelection(trace.origin)
    else this.editor.setPosition({ lineNumber: range.startLineNumber, column: range.startColumn })
    const cursor = this.editor.getSelection()
    if (!cursor || this.active !== trace || !this.current(trace.graph)) return false
    trace.cursor = cursor
    this.editor.revealRangeInCenterIfOutsideViewport(range)
    this.editor.focus()
    return true
  }

  inspect() {
    const trace = this.active
    if (!this.valid(trace)) return false
    this.editor.focus()
    if (!this.valid(trace)) return false
    const title = trace.truncated ? 'Inspect column trace (limited)' : 'Inspect column trace'
    this.quickInput.show({
      purpose: 'queryHints', ariaLabel: title, title, placeholder: 'Filter by source or destination', noun: 'locations',
      sort: 'none', matchOnDescription: true, activeId: String(trace.index),
      items: trace.hops.map(({ label, depth, evidence }, index) => {
        const range = trace.ranges[index]
        const location = 'Line ' + range.startLineNumber + ', column ' + range.startColumn
        const detail = !index ? ' · Origin' : trace.detailed ? ' · Hop ' + depth + ' · ' + evidence : ''
        return { id: String(index), label, description: location + detail, index }
      }),
      onDidAccept: item => { this.go(trace, item.index) },
      onDidHide: () => { this.picker = undefined }
    })
    this.picker = this.quickInput.getSnapshot().session
    return true
  }
}
