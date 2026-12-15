import type { editor } from 'monaco-editor/editor/editor.api.js'
import type { IndexChangedEvent } from '../../../shared/contracts'
import type { ProviderId } from '../../../shared/providers'
import { queryHintCatalog } from '../../../shared/query-hints/catalog'
import type { QueryHintsResult } from '../../../shared/query-hints/ipc'
import { requestsHint, resolveHintMode, showsHint, type HintView } from '../../../shared/query-hints/visibility'
import type { SettingsValues } from '../../../shared/settings/catalog'
import { activeHintIds, activeHintSettings, hintModeKey, hintModeLabels, supportsHint, type ActiveHintId, type HintMode } from '../../../shared/settings/query-hints'
import { Emitter } from '../core/events'
import type { KeyDownEvent } from '../core/keybindings'
import type { Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { isQueryDocument } from '../documents'
import type { HintCacheBudget } from '../languages/HintCacheBudget'
import type { QueryRunEvidence, QueryRunEvidenceService } from '../services/query-run-evidence'
import { QueryHintsService, type QueryHintDemand } from '../languages/QueryHintsService'
import type { QueryHintAppearance, QueryHintLabel } from './query-hint-layout'
import { queryHintActions, type QueryHintAction } from './query-hint-actions'
import { isRunHint, runLabels, runOptions, runOverlay } from './query-hint-runs'
import { StatementReview } from './QueryRunReview'
import { reviewAndRun, type RunTools } from './query-hint-execution'
import { reviewCte } from './query-hint-cte'
import { projectionLabels } from './query-hint-projections'
import { QueryHintTrace, traceEscapeFree } from './query-hint-trace-view'
import { estimateLabels, estimateOverlay, estimateStatement } from './query-hint-estimates'
import { renderQueryHints, type QueryHintView } from './query-hint-renderer'

type Dependencies = Pick<Workbench, 'monaco' | 'documents' | 'connections' | 'backend' | 'sqlLanguage' | 'objectSearch'
  | 'settings' | 'quickInput' | 'editorPeek' | 'editorGroups' | 'panes' | 'workspace' | 'queries' | 'events' | 'notifications'>
  & { commands: () => Workbench['commands'], hintBudget: HintCacheBudget, runs?: QueryRunEvidenceService, bigQueryCost?: Workbench['bigQueryCost'], execution?: RunTools }
type Editor = editor.IStandaloneCodeEditor
type Model = editor.ITextModel
type Timer = ReturnType<typeof setTimeout>
type Demand = ReturnType<QueryHintDemand['read']>

interface Tab {
  readonly provider: ProviderId
  readonly modes: Partial<Record<ActiveHintId, HintMode>>
  muted: boolean
  cteRevision?: number
}

interface Binding {
  readonly id: string
  readonly model: Model
  readonly provider: ProviderId
  readonly key: string
}

interface Slot {
  readonly editor: Editor
  readonly page: Document
  readonly trace: QueryHintTrace
  readonly dispose: () => void
  visible: boolean
  composing: boolean
  binding?: Binding
  watch?: Disposable
  demand?: Demand
  view?: QueryHintView
  facts?: QueryHintsResult
  run?: QueryRunEvidence
  clock?: Timer
  frame?: number
  cursor?: string
  hold?: Timer
  held: boolean
  reveal: boolean
  picker?: number
  labels?: readonly QueryHintLabel[]
  cteAtCaret?: QueryHintAction
}

const appearance = (values: SettingsValues): QueryHintAppearance => ({
  align: values['textEditor.queryHints.appearance.align'],
  maxGap: values['textEditor.queryHints.appearance.maxGap'],
  labels: values['textEditor.queryHints.appearance.labels'],
  actionCap: values['textEditor.queryHints.appearance.actionCap'],
  fontSize: values['textEditor.queryHints.appearance.fontSize'],
  maxWidth: values['textEditor.queryHints.appearance.maxWidth'],
  hideCaret: values['textEditor.queryHints.appearance.hideCaret'],
  brackets: values['textEditor.queryHints.appearance.brackets'],
  opacity: values['textEditor.queryHints.appearance.opacity'],
  hover: values['textEditor.queryHints.appearance.hover']
})

const sameBinding = (a?: Binding, b?: Binding) => a?.model === b?.model && a?.key === b?.key
const sameLabels = (items: readonly QueryHintLabel[], previous?: readonly QueryHintLabel[]) =>
  previous?.length === items.length && items.every((label, i) => {
    const old = previous[i]
    return old.line === label.line && old.column === label.column && old.label === label.label &&
      old.evidence === label.evidence && old.priority === label.priority && old.projection === label.projection &&
      old.statement === label.statement && old.action === label.action && old.icon === label.icon
  })
const heldKeys = (event: KeyDownEvent, gesture: SettingsValues['textEditor.queryHints.hold']) =>
  !event.metaKey && event.altKey && !event.getModifierState?.('AltGraph') &&
  (gesture === 'altShift' ? event.shiftKey && !event.ctrlKey : gesture === 'ctrlAlt' && event.ctrlKey && !event.shiftKey)

/** The scheduler shares facts by model. A view owns its reveal state and its Monaco decorations. */
export class QueryHintController implements Disposable {
  readonly runReview = new StatementReview()
  private readonly service: QueryHintsService
  private readonly demandChanged = new Emitter<void>()
  private readonly slots = new Map<Editor, Slot>()
  private readonly tabs = new Map<string, Tab>()
  private readonly sessions = new Map<string, number>()
  private readonly suspended = new WeakMap<Model, number>()
  private readonly stops: (() => void)[]
  private focused?: Slot
  private disposed = false

  constructor(private readonly deps: Dependencies) {
    const { sqlLanguage, documents, connections, backend, objectSearch, settings, editorGroups, panes, workspace, events, queries } = deps
    this.service = new QueryHintsService(sqlLanguage, documents, connections, backend, {
      read: id => this.read(id),
      subscribe: listener => {
        const registration = this.demandChanged.subscribe(listener)
        return () => registration.dispose()
      }
    }, objectSearch, deps)
    const bus = events.subscribe(event => {
      if (event.type === 'documents.closed') {
        this.tabs.delete(event.tabId)
        this.sessions.delete(event.tabId)
      } else if (event.type === 'session.ended' || event.type === 'query.finished') {
        if (documents.get(event.tabId)) this.sessions.set(event.tabId, (this.sessions.get(event.tabId) ?? 0) + 1)
      } else return
      this.sync()
    })
    let previous = settings.getSnapshot()
    let session = 0
    this.stops = [
      deps.runs?.subscribe(id => {
        for (const slot of this.slots.values()) if (slot.binding?.id === id) this.present(slot)
      }) ?? (() => {}),
      deps.bigQueryCost?.subscribeHintEvidence(id => {
        for (const slot of this.slots.values()) if (slot.binding?.id === id) {
          this.closePicker(slot)
          this.clearView(slot)
          this.queue(slot)
        }
      }) ?? (() => {}),
      () => bus.dispose(),
      ...[documents, connections, backend, sqlLanguage, editorGroups, panes, workspace, queries].map(store => store.subscribe(() => this.sync())),
      deps.quickInput.subscribe(() => {
        const next = deps.quickInput.visible ? deps.quickInput.getSnapshot().session : 0
        if (session === next) return
        session = next
        if (!next) for (const slot of this.slots.values()) if (slot.run && !slot.cursor) this.queue(slot)
        if (this.focused && (this.focused.reveal || this.focused.held)) this.focusLost(this.focused)
      }),
      settings.subscribe(() => {
        const next = settings.getSnapshot()
        const repaint = activeHintSettings.definitions.some(({ key }) => previous.values[key] !== next.values[key]) ||
          previous.values['queryExecution.bigQuery.costThreshold'] !== next.values['queryExecution.bigQuery.costThreshold'] ||
          previous.values['queryExecution.bigQuery.showCost'] !== next.values['queryExecution.bigQuery.showCost'] ||
          previous.values['textEditor.googleSql.dryRunDiagnostics'] !== next.values['textEditor.googleSql.dryRunDiagnostics']
        if (repaint) for (const slot of this.slots.values()) if (slot.binding?.provider === 'bigquery') this.closePicker(slot)
        if (previous.values['textEditor.queryHints.hold'] !== next.values['textEditor.queryHints.hold']) {
          for (const slot of this.slots.values()) this.release(slot)
        }
        previous = next
        this.sync(repaint)
      }),
      this.service.subscribe(() => {
        for (const slot of this.slots.values()) this.present(slot)
      })
    ]
  }

  /** Called only by the isolated editor proof. A fixture never shares a real analysis or view. */
  suspendFixture(model: Model): Disposable {
    this.suspended.set(model, (this.suspended.get(model) ?? 0) + 1)
    this.sync()
    let done = false
    return { dispose: () => {
      if (done) return
      done = true
      const remaining = (this.suspended.get(model) ?? 1) - 1
      if (remaining) this.suspended.set(model, remaining)
      else this.suspended.delete(model)
      this.sync()
    } }
  }

  indexChanged(event: IndexChangedEvent) {
    for (const slot of this.slots.values()) {
      if (slot.binding?.provider === 'bigquery' && this.deps.documents.get(slot.binding.id)?.connectionId === event.connectionId) {
        this.deps.bigQueryCost?.invalidateHintEvidence(slot.binding.id)
      }
    }
    this.service.indexChanged(event)
  }

  bindEditor(instance: Editor): Disposable & { setVisible(visible: boolean): void } {
    this.slots.get(instance)?.dispose()
    if (this.disposed) return { dispose() {}, setVisible() {} }
    const page = instance.getContainerDomNode().ownerDocument
    const sync = () => this.sync()
    const release = () => {
      if (this.slots.get(instance) !== slot) return
      this.slots.delete(instance)
      if (this.focused === slot) this.focused = undefined
      page.removeEventListener('visibilitychange', sync)
      for (const item of subscriptions) item.dispose()
      this.unbind(slot)
      if (!this.disposed) this.demandChanged.emit()
    }
    const slot: Slot = {
      editor: instance, page, dispose: release, visible: false, composing: false, held: false, reveal: false,
      trace: new QueryHintTrace(instance, this.deps.quickInput, graph => !!slot.binding &&
        this.deps.documents.getSnapshot().activeId === slot.binding.id && this.target(slot.binding.id) === slot &&
        slot.binding.model.getVersionId() === graph.version && this.service.get(slot.binding.model) === graph)
    }
    this.slots.set(instance, slot)
    const subscriptions = [
      instance.onDidDispose(release),
      instance.onWillChangeModel(() => { slot.composing = false; this.unbind(slot) }),
      instance.onDidChangeModel(sync),
      instance.onDidChangeModelLanguage(sync),
      instance.onDidChangeModelContent(() => this.edited(slot)),
      instance.onDidChangeCursorSelection(() => this.queue(slot)),
      instance.onDidCompositionStart(() => { slot.composing = true; sync() }),
      instance.onDidCompositionEnd(() => { slot.composing = false; sync() }),
      instance.onDidFocusEditorText(() => { this.focused = slot }),
      instance.onDidBlurEditorWidget(() => this.focusLost(slot))
    ]
    page.addEventListener('visibilitychange', sync)
    return { dispose: release, setVisible: visible => { slot.visible = visible; sync() } }
  }

  private binding(slot: Slot, execution?: number): Binding | undefined {
    const { documents, editorGroups, workspace, panes, sqlLanguage, backend, settings, queries } = this.deps
    const { editor, page } = slot
    const prefs = settings.getSnapshot()
    if (this.disposed || !slot.visible || slot.composing || page.hidden || !page.defaultView || prefs.revision <= 0 ||
      !prefs.values['textEditor.queryHints.enabled'] || editor.inComposition) return
    if (page === document && (!panes.getSnapshot().editor || workspace.sqlHidden.hidden())) return
    const model = editor.getModel()
    if (!model || model.isDisposed() || this.suspended.has(model)) return
    const container = editor.getContainerDomNode()
    if (container.ownerDocument !== page || !container.isConnected) return
    const state = backend.getSnapshot().state
    if (state.status !== 'ready') return
    const binding = sqlLanguage.hintBinding(model)
    if (!binding || binding.generation !== undefined && binding.generation !== state.generation) return
    const id = binding.documentId, doc = documents.get(id), group = editorGroups.groupOf(id)
    if (!doc || !isQueryDocument(doc) || doc.multiMode || group?.active !== id || group.hidden ||
      !documents.activeEditors(id).includes(editor)) return
    const query = queries.getSnapshot()[id]
    if (query?.running?.kind === 'preview' || query?.resettingBigQuery || query?.transaction?.actionInFlight) return
    const provider = binding.context.providerId
    const bq = query?.bigQuerySession?.info
    // Do not key on query progress, returned data, user names or parameter values.
    const key = JSON.stringify([id, group.id, doc.targetId, binding.key, binding.epoch, state.generation,
      this.sessions.get(id), query?.session?.spid, doc.sessionNotice, execution ?? queries.executionVersion(id),
      provider === 'bigquery' && [doc.bigQueryMode ?? prefs.values['queryExecution.bigQuery.queryMode'], queries.sessionLocation(id),
        bq?.defaultProject, bq?.defaultProjectSet, bq?.defaultDataset, bq?.tempTableCount, bq?.transaction]])
    return { id, model, provider, key }
  }

  private view(slot: Slot, binding: Binding): HintView {
    const tab = this.tabs.get(binding.id)
    return { provider: binding.provider, muted: tab?.muted, modes: tab?.modes, reveal: slot.reveal || slot.held }
  }

  /** The source tab may be parked during execution or when Job History takes focus. Eligibility
   * follows the document and its settings. Display and invocation still require an active editor. */
  runOptions(id: string) {
    const doc = this.deps.documents.get(id), prefs = this.deps.settings.getSnapshot()
    if (this.disposed || !doc || !isQueryDocument(doc) || doc.multiMode || prefs.revision <= 0) return { enabled: false, schema: false }
    const provider = doc.provider ?? 'sqlserver', tab = this.tabs.get(id)
    return runOptions(prefs.values, tab?.provider === provider ? tab : { provider })
  }

  /** Called only by the existing dry-run scheduler. No setting or editor action starts a request here. */
  estimateOptions(id: string) {
    const values = this.deps.settings.getSnapshot().values
    let schema = false, cost = false
    if (!this.disposed && values['textEditor.googleSql.dryRunDiagnostics']) {
      for (const slot of this.slots.values()) {
        const binding = slot.binding
        if (binding?.id !== id || binding.provider !== 'bigquery' || !sameBinding(binding, this.binding(slot))) continue
        const view = this.view(slot, binding)
        const wants = (hint: ActiveHintId) => requestsHint(resolveHintMode(values, hint, view).mode, view.reveal)
        schema ||= values['textEditor.queryHints.estimatedSchema'] && (wants('outputType') || wants('nullability'))
        cost ||= wants('scanBytes') || wants('estimateDetails') || values['queryExecution.bigQuery.showCost'] !== 'bytes' && wants('scanCost')
      }
    }
    return { enabled: schema || cost, schema }
  }

  private requested(slot: Slot, binding: Binding): Demand {
    const { values, revision } = this.deps.settings.getSnapshot()
    const view = this.view(slot, binding)
    const families = activeHintIds.filter(id => {
      if (isRunHint(id) || id === 'scanBytes' || id === 'scanCost' || id === 'estimateDetails') return false
      if (id === 'run' && (!this.deps.execution || !this.deps.runs?.executionContext(binding.id))) return false
      if (id === 'ctePreview' && (!this.deps.execution || !this.deps.runs)) return false
      const { mode } = resolveHintMode(values, id, view)
      if (id !== 'trace') return requestsHint(mode, view.reveal)
      if (slot.trace.explicit) return requestsHint(mode, true)
      return values['textEditor.queryHints.trace.trigger'] !== 'command' && requestsHint(mode, view.reveal)
    })
    // Cost data comes from the dry-run owner. Only ask the local binder for the statement extent.
    if (!families.length && binding.provider === 'bigquery' && this.estimateOptions(binding.id).enabled) families.push('ordinal')
    if (!families.length) return
    return { families, settingsRevision: revision, typingPause: values['textEditor.queryHints.typingPause'], analysisKey: binding.key }
  }

  private read(id: string): Demand {
    let demand: Demand
    for (const slot of this.slots.values()) {
      if (!slot.demand || slot.binding?.id !== id) continue
      demand = demand ? { ...demand, families: [...new Set([...demand.families, ...slot.demand.families])] } : slot.demand
    }
    return demand
  }

  private sync(repaint: boolean | string | Slot = false) {
    if (this.disposed) return
    for (const [id, tab] of this.tabs) {
      const doc = this.deps.documents.get(id)
      if (!doc || doc.multiMode || (doc.provider ?? 'sqlserver') !== tab.provider) this.tabs.delete(id)
    }
    let changed = false
    for (const slot of this.slots.values()) {
      const next = this.binding(slot)
      if (next?.id !== this.deps.documents.getSnapshot().activeId) {
        this.closePicker(slot)
        slot.trace.closePicker()
      }
      if (repaint === true || repaint === next?.id) slot.trace.reset()
      if (!sameBinding(slot.binding, next)) {
        this.unbind(slot)
        slot.binding = next
        changed = true
      }
      const previous = slot.demand
      slot.demand = next && this.requested(slot, next)
      if (next?.provider === 'bigquery' && !this.estimateOptions(next.id).enabled) this.deps.bigQueryCost?.invalidateHintEvidence(next.id)
      if (previous?.families.join() !== slot.demand?.families.join() || previous?.typingPause !== slot.demand?.typingPause) changed = true
      if (!slot.demand) {
        slot.watch?.dispose()
        slot.watch = undefined
      }
      if (repaint === true || repaint === slot || repaint === next?.id) this.clearView(slot)
    }
    if (changed) this.demandChanged.emit()
    for (const slot of this.slots.values()) {
      if (!slot.binding) continue
      if (slot.demand) slot.watch ??= this.service.watch(slot.binding.model)
      this.present(slot)
    }
  }

  private unbind(slot: Slot) {
    const prior = slot.binding
    this.release(slot)
    slot.trace.reset()
    slot.binding = slot.demand = undefined
    if (prior?.provider === 'bigquery' && !this.estimateOptions(prior.id).enabled) this.deps.bigQueryCost?.invalidateHintEvidence(prior.id)
    slot.reveal = false
    this.clearView(slot)
    this.closePicker(slot)
    slot.watch?.dispose()
    slot.watch = undefined
  }

  private edited(slot: Slot) {
    if (!slot.binding) { this.sync(); return }
    this.release(slot)
    slot.trace.reset()
    slot.reveal = false
    this.closePicker(slot)
    this.clearView(slot)
    this.sync()
  }

  private clearView(slot: Slot) {
    slot.trace.retire()
    this.clearLabels(slot)
  }

  private clearLabels(slot: Slot) {
    if (slot.frame !== undefined) slot.page.defaultView?.cancelAnimationFrame(slot.frame)
    slot.frame = undefined
    clearTimeout(slot.clock)
    slot.clock = undefined
    slot.view?.dispose()
    slot.view = slot.facts = slot.labels = slot.run = undefined
    slot.cteAtCaret = undefined
  }

  private present(slot: Slot) {
    const graph = slot.binding && slot.demand && slot.watch && this.service.get(slot.binding.model)
    const run = slot.binding && this.deps.runs?.evidence(slot.binding.id, slot.binding.model)
    if (slot.facts === graph && slot.run === run || (graph || run) && slot.frame !== undefined && !slot.facts && !slot.run) return
    this.clearView(slot)
    if (graph || run) this.queue(slot)
  }

  /** Coalesce selection and caret changes. Scrolling, wrapping, folds and font changes belong to the view. */
  private queue(slot: Slot) {
    if (!slot.binding || slot.frame !== undefined) return
    if (!slot.run && !this.service.get(slot.binding.model) && !this.deps.runs?.evidence(slot.binding.id, slot.binding.model)) return
    slot.frame = slot.page.defaultView?.requestAnimationFrame(() => {
      slot.frame = undefined
      this.paint(slot)
    })
  }

  private paint(slot: Slot) {
    const { binding, editor } = slot
    if (!binding || !sameBinding(binding, this.binding(slot))) return
    const { model, id } = binding
    const version = model.getVersionId(), position = editor.getPosition()
    const facts = slot.demand && this.service.get(model), runs = this.deps.runs
    const run = runs?.evidence(id, model)
    if (!position || !facts && !run || facts && facts.version !== version) { this.clearView(slot); return }
    const { settings, monaco, quickInput, editorPeek } = this.deps
    const values = settings.getSnapshot().values
    const selections = (editor.getSelections() ?? []).map(range => ({
      start: model.getOffsetAt(range.getStartPosition()), end: model.getOffsetAt(range.getEndPosition())
    }))
    const caret = model.getOffsetAt(position)
    const cursor = JSON.stringify([caret, selections])
    const view = this.view(slot, binding)
    // A jump and a manual move can finish at the last painted position within one frame.
    if (facts && slot.demand?.families.includes('trace')) slot.trace.update(facts, values, view)
    if (slot.facts === facts && slot.run === run && slot.cursor === cursor) return
    slot.cursor = cursor
    const actions: QueryHintAction[] = []
    const text = model.getValue()
    const cost = binding.provider === 'bigquery' ? this.deps.bigQueryCost : undefined
    const estimate = cost?.hintEvidence(binding.id, model)
    const root = facts && estimate && estimateStatement(facts, estimate.span, text)
    const estimated = facts && estimate && root && values['textEditor.queryHints.estimatedSchema']
      ? estimateOverlay(facts, root.id, estimate, values['textEditor.queryHints.outputType.depth']) : undefined
    const limit = values['textEditor.queryHints.maxItems']
    const overlay = facts && run && values['textEditor.queryHints.resultSchema'] ? runOverlay(facts, run) ?? estimated : estimated
    const items: QueryHintLabel[] = facts ? projectionLabels(facts, {
      text, caret, selections, settings: values, view, overlay
    }).map(({ anchor, label, evidence, projection, priority }) => {
      const { lineNumber, column } = model.getPositionAt(anchor)
      return { line: lineNumber, column, label, evidence, projection, priority }
    }) : []
    if (estimate && root && cost) items.push(...estimateLabels(estimate, {
      settings: values, view, span: root.span, anchor: model.getPositionAt(root.span.start), selections, caret,
      thresholdGiB: cost.thresholdFor(binding.id),
      inspect: details => actions.push(() => {
        if (cost.hintEvidence(binding.id, model) !== estimate || this.deps.settings.getSnapshot().values !== values) return
        quickInput.show({
          purpose: 'queryHints', ariaLabel: 'BigQuery estimate', title: 'BigQuery estimate', placeholder: 'Filter details',
          items: details.map((label, index) => ({ id: String(index), label })), sort: 'none', noun: 'details',
          onDidAccept: () => { if (sameBinding(binding, this.binding(slot))) editor.focus() },
          onDidHide: () => { slot.picker = undefined }
        })
        slot.picker = quickInput.getSnapshot().session
      }) - 1
    }))
    let refresh: number | undefined
    if (run && runs && (!facts || facts.items.length <= limit)) items.push(...runLabels(run, {
      settings: values, view, caret, selections, length: model.getValueLength(), anchor: model.getPositionAt(run.span.start),
      refresh: delay => { refresh = delay },
      action: kind => actions.push(async () => {
        if (runs.evidence(id, model) !== run || slot.frame !== undefined) return
        const mode = this.mode(id, kind), revision = settings.getSnapshot().revision
        // Opening Job History may park this editor. Retain its permission only for the original
        // tab and preferences. The run owner independently checks the model and result identity.
        const allowed = () => !this.disposed && !this.isMuted(id) && this.mode(id, kind) === mode &&
          settings.getSnapshot().revision === revision &&
          (!slot.binding || slot.binding === binding && slot.labels === items && slot.frame === undefined)
        let opened = false
        try { opened = await (kind === 'viewResults' ? runs.openGrid(id, run.queryId, allowed) : runs.openJob(id, run.queryId, allowed)) }
        catch { /* Never expose an underlying provider message or identifiers. */ }
        if (!opened && allowed() && runs.current(id, run.queryId)) this.deps.notifications.notify({ severity: 'info',
          message: kind === 'viewResults' ? 'These results are no longer available.' : 'This BigQuery job is unavailable in Job History.' })
      }) - 1
    }))
    const tools = this.deps.execution
    if (tools && facts?.executions && facts.items.length <= limit && runs?.executionContext(id) &&
      this.deps.queries.canExecute(id) && selections.length === 1 && selections[0].start === selections[0].end) {
      for (const anchor of facts.executions) {
        const { start, end } = anchor.span
        if (values['textEditor.queryHints.run.readsOnly'] && !anchor.verifiedRead ||
          !showsHint(values, 'run', view, { smart: true, current: start <= caret && (caret < end || caret === end && end === text.length),
            hasSelection: false, selected: false })) continue
        const { lineNumber: line, column } = model.getPositionAt(start)
        const mode = values['textEditor.queryHints.run.label']
        const kind = anchor.kind.toUpperCase()
        const label = mode === 'short' ? 'Run' : mode === 'statement' ? 'Run this statement' : 'Run ' + kind
        const detailed = values['textEditor.queryHints.run.detail'] === 'detailed'
        items.push({ line, column, statement: true, label: detailed ? label + ' · column ' + column : label,
          evidence: 'Review ' + kind + ' at line ' + line + ', column ' + column + ' before execution',
          icon: values['textEditor.queryHints.appearance.icons'] ? 'play' : undefined,
          priority: values['textEditor.queryHints.run.priority'],
          action: actions.push(() => reviewAndRun(this.deps, tools, this.runReview, runs, id, binding.provider, editor, model,
            anchor, execution => sameBinding(binding, this.binding(slot, execution)) &&
              resolveHintMode(this.deps.settings.getSnapshot().values, 'run', this.view(slot, binding)).mode !== 'off')) - 1 })
      }
    }
    let atCaret: QueryHintLabel | undefined
    if (tools && runs && facts?.ctePreviews && facts.items.length <= limit) {
      const mode = this.mode(id, 'ctePreview'), revision = this.tabs.get(id)?.cteRevision
      const hasSelection = selections.some(s => s.start !== s.end)
      for (const anchor of facts.ctePreviews) {
        const { start, end } = anchor.span
        const inside = caret >= start && caret < end
        const selected = selections.some(s => s.start !== s.end && s.start < end && s.end > start)
        const current = anchor.statement.start <= caret && (caret < anchor.statement.end || caret === text.length && caret === anchor.statement.end)
        if (!showsHint(values, 'ctePreview', view, { smart: inside, current, hasSelection, selected })) continue
        const { lineNumber: line, column } = model.getPositionAt(start)
        const rows = values['textEditor.queryHints.ctePreview.rows']
        const detail = values['textEditor.queryHints.ctePreview.detail'] === 'detailed'
        const label: QueryHintLabel = {
          line, column, statement: true, label: 'Preview CTE ' + anchor.name + (detail ? ' · up to ' + rows + (rows === 1 ? ' row' : ' rows') : ''),
          evidence: 'Review the generated SQL for ' + anchor.name + ' without running it',
          priority: values['textEditor.queryHints.ctePreview.priority'],
          icon: values['textEditor.queryHints.appearance.icons'] ? 'eye' : undefined,
          action: actions.push(() => reviewCte(this.deps, tools, this.runReview, runs, id, binding.provider, editor, model,
            anchor, execution => sameBinding(binding, this.binding(slot, execution)) &&
              this.mode(id, 'ctePreview') === mode && this.tabs.get(id)?.cteRevision === revision &&
              !this.disposed && !this.isMuted(id))) - 1
        }
        if (inside) atCaret = label
        items.push(label)
      }
    }
    if (items.length > limit) {
      items.sort((a, b) => (b.priority ?? 50) - (a.priority ?? 50))
      items.length = limit
    }
    const same = slot.facts === facts && slot.run === run && sameLabels(items, slot.labels)
    if (!same) this.clearLabels(slot)
    // Repaint only at the next relative-time boundary. Do not close a picker while it owns focus.
    if (refresh !== undefined && !slot.clock && items.length) slot.clock = setTimeout(() => {
      slot.clock = undefined
      slot.cursor = undefined
      if (!quickInput.visible) this.queue(slot)
    }, refresh)
    const cteAtCaret = atCaret?.action !== undefined && items.includes(atCaret) ? actions[atCaret.action] : undefined
    if (same) { slot.cteAtCaret = cteAtCaret; return }
    slot.cteAtCaret = cteAtCaret
    slot.labels = items
    slot.facts = facts
    slot.run = run
    const current = () => slot.labels === items && slot.binding === binding && sameBinding(binding, this.binding(slot)) &&
      model.getVersionId() === version && slot.run === run && (!slot.demand || this.service.get(model) === facts)
    slot.view = renderQueryHints(monaco, editor, quickInput, {
      current,
      activate: index => {
        if (actions[index]) void queryHintActions.execute(this.deps.commands(), binding.id, current, actions[index])
      },
      subscribe: listener => {
        const stop = this.service.subscribe(listener)
        return () => {
          stop()
          clearTimeout(slot.clock)
          slot.view = slot.facts = slot.labels = slot.run = slot.clock = undefined
          slot.cteAtCaret = undefined
        }
      },
      cancelHover: () => editorPeek.cancelHover()
    }, items, appearance(values))
  }

  private target(id: string) {
    let first: Slot | undefined
    for (const slot of this.slots.values()) {
      if (slot.binding?.id !== id || !sameBinding(slot.binding, this.binding(slot))) continue
      if (slot.editor.hasTextFocus()) return slot
      if (this.focused === slot || !first) first = slot
    }
    return first
  }

  private tab(binding: Binding) {
    let tab = this.tabs.get(binding.id)
    if (!tab) {
      tab = { provider: binding.provider, muted: false, modes: {} }
      this.tabs.set(binding.id, tab)
    }
    return tab
  }

  available(id: string) { return !!this.target(id) }
  isMuted(id: string) { return this.tabs.get(id)?.muted ?? false }
  isRevealed(id: string) {
    const slot = this.target(id)
    return !!slot && (slot.reveal || slot.held)
  }
  mode(id: string, hint: ActiveHintId) { return this.tabs.get(id)?.modes[hint] ?? 'inherit' }

  toggleMute(id: string) {
    const slot = this.target(id)
    if (!slot?.binding) return false
    const tab = this.tab(slot.binding)
    tab.muted = !tab.muted
    tab.cteRevision = (tab.cteRevision ?? 0) + 1
    for (const other of this.slots.values()) if (other.binding?.id === id) {
      this.release(other)
      other.reveal = false
      this.closePicker(other)
    }
    this.deps.runs?.optionsChanged(id)
    this.sync(id)
    return true
  }

  toggleReveal(id: string) {
    const slot = this.target(id)
    if (!slot || this.isMuted(id)) return false
    slot.reveal = !slot.reveal
    this.release(slot)
    this.sync(slot)
    return true
  }

  inspect(id: string) {
    const slot = this.target(id)
    if (!slot || this.isMuted(id)) return false
    if (slot.frame !== undefined) {
      slot.page.defaultView?.cancelAnimationFrame(slot.frame)
      slot.frame = undefined
      this.paint(slot)
    }
    return slot.view?.inspect() ?? false
  }

  private caretPreview(id: string) {
    const slot = this.target(id)
    if (!slot?.binding || !slot.facts || slot.frame !== undefined || this.isMuted(id) ||
      slot.facts.version !== slot.binding.model.getVersionId() || this.service.get(slot.binding.model) !== slot.facts) return
    return slot.cteAtCaret
  }

  canPreviewCte(id: string) { return !!this.caretPreview(id) }
  previewCte(id: string) { return this.caretPreview(id)?.() }

  canTrace(id: string) {
    const slot = this.target(id)
    if (!slot?.binding || slot.editor.getSelections()?.length !== 1) return false
    const values = this.deps.settings.getSnapshot().values
    return requestsHint(resolveHintMode(values, 'trace', this.view(slot, slot.binding)).mode, true)
      && (values['textEditor.queryHints.trace.scope'] !== 'selection' || !slot.editor.getSelection()?.isEmpty())
  }

  hasTrace(id: string) { return !!this.target(id)?.trace.visible }
  canStepTrace(id: string) { return !!this.target(id)?.trace.navigable }
  trace(id: string) { return this.requestTrace(id, false) }
  inspectTrace(id: string) { return this.target(id)?.trace.inspect() || this.requestTrace(id, true) }
  stepTrace(id: string, delta: 1 | -1) { return !!this.target(id)?.trace.step(delta) }
  returnTrace(id: string) { return !!this.target(id)?.trace.returnToOrigin() }

  private requestTrace(id: string, inspect: boolean) {
    const slot = this.target(id)
    if (!slot?.binding || !this.canTrace(id) || !slot.trace.request(inspect)) return false
    slot.cursor = undefined
    this.sync()
    if (slot.binding && this.service.get(slot.binding.model)) {
      this.paint(slot)
      return slot.trace.visible
    }
    return true
  }

  clearTrace(id: string) {
    const slot = this.target(id)
    if (!slot || !(slot.trace.visible || slot.trace.explicit)) return false
    slot.trace.reset(true)
    this.sync()
    return true
  }

  setMode(id: string, hint: ActiveHintId, mode: HintMode) {
    const slot = this.target(id)
    if (!slot?.binding || !activeHintIds.includes(hint) || !supportsHint(hint, slot.binding.provider) || !Object.hasOwn(hintModeLabels, mode)) return false
    const tab = this.tab(slot.binding)
    if (hint === 'ctePreview' && mode !== this.mode(id, hint)) tab.cteRevision = (tab.cteRevision ?? 0) + 1
    if (mode === 'inherit') delete tab.modes[hint]
    else tab.modes[hint] = mode
    this.deps.runs?.optionsChanged(id)
    this.sync(id)
    return true
  }

  restoreModes(id: string) {
    const slot = this.target(id)
    if (!slot?.binding) return false
    const tab = this.tab(slot.binding)
    if (tab.modes.ctePreview) tab.cteRevision = (tab.cteRevision ?? 0) + 1
    for (const hint of activeHintIds) delete tab.modes[hint]
    this.deps.runs?.optionsChanged(id)
    this.sync(id)
    return true
  }

  configure(id: string, hint?: ActiveHintId) {
    const slot = this.target(id)
    if (!slot) return false
    if (!hint) return this.pickKind(slot, 'Configure query hint', selected => this.configure(id, selected))
    if (!slot.binding || !activeHintIds.includes(hint) || !supportsHint(hint, slot.binding.provider)) return false
    this.deps.settings.openDialog(undefined, hintModeKey(hint))
    return true
  }

  chooseMode(id: string, fixed?: 'off') {
    const slot = this.target(id)
    if (!slot) return false
    if (fixed === 'off') return this.pickKind(slot, 'Hide this kind of hint for this tab', hint => this.setMode(id, hint, fixed))
    return this.pickKind(slot, 'Change query hint visibility for this tab', hint => {
      const items = (Object.keys(hintModeLabels) as HintMode[]).map(mode => ({
        id: mode, label: hintModeLabels[mode], description: mode === this.mode(id, hint) ? 'Current tab setting' : undefined
      }))
      this.pick(slot, queryHintCatalog[hint].label + ' for this tab', items, mode => this.setMode(id, hint, mode))
    })
  }

  private pickKind(slot: Slot, title: string, choose: (id: ActiveHintId) => void) {
    const provider = slot.binding?.provider
    if (!provider) return false
    const items = activeHintIds.filter(id => supportsHint(id, provider)).map(id => ({
      id, label: queryHintCatalog[id].label, description: queryHintCatalog[id].sample
    }))
    return this.pick(slot, title, items, choose)
  }

  private pick<T extends string>(slot: Slot, title: string, items: { id: T; label: string; description?: string }[], choose: (id: T) => void) {
    const binding = slot.binding
    if (!binding) return false
    const { quickInput } = this.deps
    const version = binding.model.getVersionId()
    slot.editor.focus()
    if (slot.binding !== binding) return false
    quickInput.show({
      ariaLabel: title, title, placeholder: 'Filter choices', noun: 'choices', sort: 'none', items,
      onDidAccept: item => {
        if (slot.binding === binding && this.deps.documents.getSnapshot().activeId === binding.id
          && this.target(binding.id) === slot && binding.model.getVersionId() === version) choose(item.id)
      },
      onDidHide: () => { slot.picker = undefined }
    })
    slot.picker = quickInput.getSnapshot().session
    return true
  }

  private closePicker(slot: Slot) {
    const { quickInput } = this.deps
    if (slot.picker !== undefined && quickInput.getSnapshot().session === slot.picker) quickInput.hide('blur')
    slot.picker = undefined
  }

  private release(slot: Slot) {
    clearTimeout(slot.hold)
    slot.hold = undefined
    slot.held = false
  }

  private focusLost(slot: Slot) {
    queueMicrotask(() => {
      if (!slot.binding || slot.editor.hasTextFocus()) return
      const picker = this.deps.quickInput.getSnapshot()
      const purpose = this.deps.quickInput.purpose
      if (picker.visible && (picker.session === slot.picker || this.focused === slot &&
        (purpose === 'queryHints' || purpose === 'commands') && this.deps.documents.getSnapshot().activeId === slot.binding.id)) return
      this.clearReveal(slot)
    })
  }

  private clearReveal(slot: Slot) {
    const repaint = slot.reveal || slot.held
    this.release(slot)
    slot.reveal = false
    if (repaint) this.sync(slot)
  }

  blur(owner?: Window) {
    for (const slot of this.slots.values()) if (!owner || owner === slot.page.defaultView) {
      this.closePicker(slot)
      slot.trace.closePicker()
      this.clearReveal(slot)
    }
  }

  handleKeyDown(event: KeyDownEvent, owner?: Window) {
    const gesture = this.deps.settings.get('textEditor.queryHints.hold')
    const modifier = event.key === 'Control' || event.key === 'Shift' || event.key === 'Alt'
    for (const slot of this.slots.values()) {
      if (!slot.binding || owner && owner !== slot.page.defaultView) continue
      const focused = slot.editor.hasTextFocus() && !this.deps.quickInput.visible
      if (focused && event.key === 'Escape' && !event.defaultPrevented && !event.isComposing &&
        !event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey && traceEscapeFree(slot.editor)) {
        this.clearTrace(slot.binding.id)
        this.clearReveal(slot)
      }
      if (!modifier || !focused || event.defaultPrevented || event.isComposing || event.keyCode === 229 || !heldKeys(event, gesture)) {
        if (slot.held || slot.hold !== undefined) this.endHold(slot)
        continue
      }
      if (event.repeat || slot.held || slot.hold !== undefined || this.isMuted(slot.binding.id)) continue
      slot.hold = setTimeout(() => {
        slot.hold = undefined
        if (!slot.binding || !slot.editor.hasTextFocus() || this.deps.quickInput.visible || this.isMuted(slot.binding.id)) return
        slot.held = true
        this.sync(slot)
      }, 300)
    }
  }

  handleKeyUp(event: KeyDownEvent, owner?: Window) {
    if (heldKeys(event, this.deps.settings.get('textEditor.queryHints.hold'))) return
    for (const slot of this.slots.values()) if (!owner || owner === slot.page.defaultView) this.endHold(slot)
  }

  private endHold(slot: Slot) {
    const repaint = slot.held
    this.release(slot)
    if (repaint) this.sync(slot)
  }

  dispose() {
    this.runReview.cancel()
    if (this.disposed) return
    this.disposed = true
    for (const stop of this.stops) stop()
    for (const slot of this.slots.values()) slot.dispose()
    this.service.dispose()
    this.demandChanged.dispose()
    this.tabs.clear()
    this.sessions.clear()
  }
}
