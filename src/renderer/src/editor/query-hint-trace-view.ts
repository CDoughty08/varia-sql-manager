import type { editor, IRange, Selection } from 'monaco-editor/editor/editor.api.js'
import type { QueryHintsResult } from '../../../shared/query-hints/ipc'
import type { HintView } from '../../../shared/query-hints/visibility'
import type { SettingsValues } from '../../../shared/settings/catalog'
import type { QuickInputService } from '../quickinput/QuickInputService'
import { columnTrace, type ColumnTrace } from './query-hint-trace'

type Editor = editor.IStandaloneCodeEditor
type Span = ColumnTrace['hops'][number]['span']
const sameSpan = (a: Span, b: Span) => a.start === b.start && a.end === b.end

interface TraceRequest {
  origin: Selection
  inspect: boolean
  feedbackSession?: number
  focus?: 'recover' | 'pending'
  onMissing?: () => void
}
interface Active extends ColumnTrace {
  graph: QueryHintsResult
  owner: QueryHintsResult
  origin: Selection
  cursor: Selection
  index: number
  pinned: boolean
  navigation: boolean
  detailed: boolean
  ranges: IRange[]
}

/** One trace and its keyboard navigation belong to exactly one editor, even for a shared model. */
export class QueryHintTrace {
  private decorations?: editor.IEditorDecorationsCollection
  private picker?: number
  private active?: Active
  private moving?: Active
  private pending?: TraceRequest
  private pin?: { version: number; origin: Selection; root: Span; hop: Span; refresh?: WeakRef<QueryHintsResult>; cursor?: Selection }
  private dismissed?: Selection
  private requested = false

  constructor(private readonly editor: Editor, private readonly quickInput: QuickInputService,
    private readonly current: (graph: QueryHintsResult, ownerOnly?: boolean) => boolean) {}

  get explicit() { return this.requested }
  get pendingCommand() { return this.pending }
  get visible() { return this.valid(this.active) }
  get canClear() { return this.visible || this.explicit || !!this.pin }
  get navigable() { return this.visible && !!this.active?.navigation }

  // Monaco reports the selection synchronously, before go can finish revealing an
  // offscreen hop. Exempt only that exact movement from ordinary focus retirement.
  movingTo(selection: Selection) {
    const trace = this.moving
    if (!trace || trace !== this.active) return false
    if (!trace.index) return trace.origin.equalsSelection(selection)
    const range = trace.ranges[trace.index]
    return selection.isEmpty() && selection.startLineNumber === range.startLineNumber && selection.startColumn === range.startColumn
  }

  private valid(trace?: Active): trace is Active {
    const selections = this.editor.getSelections()
    return !!trace && trace === this.active && selections?.length === 1 && this.current(trace.graph)
      && (trace.pinned || trace.cursor.equalsSelection(selections[0]))
  }

  request(inspect: boolean): TraceRequest | undefined {
    const origin = this.editor.getSelection()
    if (!origin || this.editor.getSelections()?.length !== 1) return
    this.reset()
    this.requested = true
    this.pending = { origin, inspect, feedbackSession: this.quickInput.getSnapshot().session }
    return this.pending
  }

  // A newer picker supersedes this command's UI even when Escape has already
  // restored editor focus. The analysis can still supply highlights.
  feedbackCurrent(command: TraceRequest) {
    return command.feedbackSession === this.quickInput.getSnapshot().session && !this.quickInput.visible
  }

  // An intermediate move can disappear before the next animation frame or analysis result.
  selectionChanged(selection: Selection, multiple: boolean) {
    if (this.pending && (multiple || !this.pending.origin.equalsSelection(selection))) this.pending = undefined
  }

  /** Never retain the previous analysis. A direct refresh must still own the cache at the next paint. */
  suspendPin(refresh?: { previous: QueryHintsResult; next: QueryHintsResult }) {
    const trace = this.active
    if (!trace) return
    if (refresh) {
      const { previous, next } = refresh, selections = this.editor.getSelections()
      if (trace.owner !== previous || trace.graph.version !== next.version ||
        selections?.length !== 1 || !this.current(next, true)) return
      if (previous === next) {
        // A viewport refresh only changes the visible wildcard set.
        if (!this.valid(trace)) return
      } else if (!trace.pinned) {
        // Focused inspection can add actions without replacing the underlying analysis.
        // Keep an explicit command only at the same hop and re-prove it on the next paint.
        if (!this.requested || !trace.cursor.equalsSelection(selections[0]) ||
          previous.items !== next.items || previous.edges !== next.edges || previous.projections !== next.projections ||
          previous.attachSequence !== next.attachSequence ||
          previous.executions === next.executions && previous.ctePreviews === next.ctePreviews) return
      }
    } else if (!trace.pinned || !this.valid(trace)) return
    this.pin = {
      version: trace.graph.version, origin: trace.origin, root: trace.hops[0].span, hop: trace.hops[trace.index].span,
      refresh: refresh && new WeakRef(refresh.next), cursor: !trace.pinned ? trace.cursor : undefined
    }
    this.retire()
  }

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
    this.pending = this.pin = undefined
    this.dismissed = dismiss ? this.editor.getSelection() ?? undefined : undefined
    this.retire()
  }

  update(graph: QueryHintsResult, settings: SettingsValues, view: HintView, owner = graph) {
    const model = this.editor.getModel(), cursor = this.editor.getSelection()
    const pin = this.pin, command = this.pending
    this.pin = this.pending = undefined
    if (!model || !cursor || this.editor.getSelections()?.length !== 1) { this.retire(); return }
    if (this.active?.graph === graph && this.valid(this.active)) return
    this.retire()
    if (pin && ((pin.cursor ? !pin.cursor.equalsSelection(cursor) : !settings['textEditor.queryHints.trace.pin']) ||
      graph.version !== pin.version ||
      pin.refresh && pin.refresh.deref() !== owner || !this.current(graph))) return
    const origin = pin?.origin ?? cursor
    if (this.dismissed?.equalsSelection(origin)) return
    this.dismissed = undefined
    if (command && (!command.origin.equalsSelection(origin) || !this.current(graph))) return
    const trace = columnTrace(graph, {
      settings, view, explicit: !!command || !!pin && this.requested, caret: model.getOffsetAt(origin.getPosition()),
      selection: { start: model.getOffsetAt(origin.getStartPosition()), end: model.getOffsetAt(origin.getEndPosition()) }
    })
    if (!trace) {
      if (command?.onMissing && this.feedbackCurrent(command) && this.editor.hasTextFocus()) command.onMissing()
      return
    }
    if (pin && !sameSpan(trace.hops[0].span, pin.root)) return
    const index = pin ? trace.hops.findIndex(hop => sameSpan(hop.span, pin.hop)) : 0
    if (index < 0) return
    const ranges = trace.hops.map(({ span }) => {
      const start = model.getPositionAt(span.start), end = model.getPositionAt(span.end)
      return { startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column }
    })
    const style = settings['textEditor.queryHints.trace.style']
    this.active = {
      ...trace, graph, owner, origin, cursor, index, ranges,
      pinned: settings['textEditor.queryHints.trace.pin'], navigation: settings['textEditor.queryHints.trace.navigation'],
      detailed: settings['textEditor.queryHints.trace.detail'] === 'detailed'
    }
    this.decorations = this.editor.createDecorationsCollection(ranges.map((range, index) => ({
      range, options: { className: 'query-hint-trace-' + style + (index ? '' : ' query-hint-trace-origin') }
    })))
    if (command?.inspect && this.feedbackCurrent(command)) this.inspect()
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
    this.moving = trace
    try {
      if (!index) this.editor.setSelection(trace.origin)
      else this.editor.setPosition({ lineNumber: range.startLineNumber, column: range.startColumn })
    } finally { this.moving = undefined }
    const cursor = this.editor.getSelection()
    if (!cursor || this.active !== trace || !this.current(trace.graph)) return false
    trace.cursor = cursor
    this.editor.revealRangeInCenterIfOutsideViewport(range)
    this.editor.focus()
    return true
  }

  inspect() {
    const trace = this.active
    if (!this.editor.hasTextFocus() || this.quickInput.visible || !this.valid(trace)) return false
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
