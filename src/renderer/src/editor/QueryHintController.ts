import type { editor } from 'monaco-editor/editor/editor.api.js'
import type { IndexChangedEvent } from '../../../shared/contracts'
import type { ProviderId } from '../../../shared/providers'
import { queryHintCatalog, queryHintSample } from '../../../shared/query-hints/catalog'
import type { QueryHintsResult } from '../../../shared/query-hints/ipc'
import { describeLimits } from '../../../shared/query-hints/describe'
import { requestsHint, resolveHintMode, showsHint, type HintView } from '../../../shared/query-hints/visibility'
import type { SettingsValues } from '../../../shared/settings/catalog'
import { activeHintIds, activeHintSettings, hintModeKey, hintModeLabels, minimumHintTypingPause, supportsActiveHint, type ActiveHintId, type HintMode } from '../../../shared/settings/query-hints'
import { Emitter } from '../core/events'
import type { KeyDownEvent } from '../core/keybindings'
import type { Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { isQueryDocument } from '../documents'
import type { BigQueryEstimateEvidence } from '../services/bigquery-estimate-evidence'
import type { QueryRunEvidence, QueryRunEvidenceService } from '../services/query-run-evidence'
import type { DescribeOutputService, DescribeOwner } from '../languages/DescribeOutputService'
import { monacoEscapeContextKeys, peekCardContextKey } from '../languages/EditorPeekService'
import { hasHintText, QueryHintsService, type QueryHintDemand } from '../languages/QueryHintsService'
import { hintLayoutBytes, limitHintLabels, type QueryHintAppearance, type QueryHintLabel } from './query-hint-layout'
import { queryHintActions, type QueryHintAction } from './query-hint-actions'
import { batchResults, isRunHint, runLabels, runOptions, runLinks, runOverlay } from './query-hint-runs'
import { StatementReview } from './QueryRunReview'
import { reviewAndRun, type RunTools } from './query-hint-execution'
import { reviewCte } from './query-hint-cte'
import { activeScope, projectionLabels } from './query-hint-projections'
import { estimateLabels, estimateOverlay, estimateStatement } from './query-hint-estimates'
import { mergeOutputSchema, withObservedSchema } from './query-hint-output-schema'
import { inspectionLabels, inspectionReason } from './query-hint-inspection'
import { activateInspection } from './query-hint-inspection-actions'
import { WildcardHints } from './query-hint-wildcards'
import { bigQueryStarSession } from './sql-quick-fixes'
import { hasWideStarAction, wideStarActions } from './query-hint-wide-stars'
import { QueryHintTrace } from './query-hint-trace-view'
import { renderQueryHints, type QueryHintView } from './query-hint-renderer'
import { parameterOverlay } from './query-hint-parameters'
import type { ParameterProof } from '../bigquery/parameter-proof'

type Dependencies = Pick<Workbench, 'monaco' | 'documents' | 'connections' | 'backend' | 'sqlLanguage' | 'objectSearch'
  | 'settings' | 'quickInput' | 'editorPeek' | 'editorGroups' | 'panes' | 'workspace' | 'queries' | 'events' | 'notifications'>
  & {
    commands: () => Workbench['commands']
    sqlQuickFixes: Workbench['sqlQuickFixes']
    describeOutput: DescribeOutputService
    runs?: QueryRunEvidenceService
    execution?: RunTools
    bigQueryCost?: Workbench['bigQueryCost']
    hygiene?: Workbench['bigQueryCostHygiene']
    parameters?: Pick<Workbench['bigQueryParameters'], 'parameterRevision' | 'describeHintParameters' | 'onDidChangeParameters'>
  }
type Editor = editor.IStandaloneCodeEditor
type Model = editor.ITextModel
type Timer = ReturnType<typeof setTimeout>
type Demand = ReturnType<QueryHintDemand['read']>

interface Tab {
  readonly provider: ProviderId
  readonly modes: Partial<Record<ActiveHintId, HintMode>>
  muted: boolean
  cteRevision?: number
  runRevision: number
}

interface Binding {
  readonly id: string
  readonly model: Model
  readonly provider: ProviderId
  readonly unverifiedDefaults: boolean
  readonly connected: boolean
  readonly key: string
}

/** The evidence besides the analysis that supplied the types in the labels. */
interface Sources {
  readonly run?: QueryRunEvidence
  readonly estimate?: BigQueryEstimateEvidence
  /** Reserved in the cache once their owners have let go of them. */
  carried?: boolean
}

interface Slot {
  readonly editor: Editor
  readonly page: Document
  readonly trace: QueryHintTrace
  readonly dispose: () => void
  visible: boolean
  composing: boolean
  binding?: Binding
  place?: string
  watch?: Disposable
  demand?: Demand
  tracePolicy?: string
  view?: QueryHintView
  facts?: QueryHintsResult
  parameters?: { version: number; executions: QueryHintsResult['executions']; proof?: ParameterProof; verified: ReadonlySet<number> }
  run?: QueryRunEvidence
  sources?: Sources
  canRun?: boolean
  clock?: Timer
  frame?: number
  cursor?: string
  pendingInspection?: { finish?: () => void }
  navigationRevision: number
  hold?: Timer
  held: boolean
  reveal: boolean
  picker?: number
  batchPicker?: { run: QueryRunEvidence, current(): boolean }
  inspection?: { session: number, local: boolean }
  labels?: readonly QueryHintLabel[]
  layoutLimited?: boolean
  /** The resting labels stay until the BigQuery run ends: its facts so far know too little to replace them. */
  waitsForRun?: boolean
  /** The actions at the end of a line were left out until the BigQuery run ends, which has its SQL analyzed again. */
  holdsActions?: boolean
  cteAtCaret?: { current(): boolean, run: QueryHintAction }
  stars?: WildcardHints
  wideApproval?: object
}

// Compare the effective mode only. An override for another provider cannot invalidate this trace.
const traceOptions = activeHintSettings.definitions.filter(({ key }) =>
  key.startsWith('textEditor.queryHints.trace.') && !key.endsWith('.mode'))
const tracePolicy = (values: SettingsValues, view: HintView) =>
  JSON.stringify([resolveHintMode(values, 'trace', view).mode, ...traceOptions.map(({ key }) => values[key])])

const appearance = (values: SettingsValues): QueryHintAppearance => ({
  align: values['textEditor.queryHints.appearance.align'],
  maxGap: values['textEditor.queryHints.appearance.maxGap'],
  labels: values['textEditor.queryHints.appearance.labels'],
  actionCap: values['textEditor.queryHints.appearance.actionCap'],
  fontSize: values['textEditor.queryHints.appearance.fontSize'],
  maxWidth: values['textEditor.queryHints.appearance.maxWidth'],
  hideCaret: values['textEditor.queryHints.appearance.hideCaret'],
  style: values['textEditor.queryHints.appearance.style'],
  overrides: values,
  opacity: values['textEditor.queryHints.appearance.opacity'],
  hover: values['textEditor.queryHints.appearance.hover']
})

const sameBinding = (a?: Binding, b?: Binding) => a?.model === b?.model && a?.key === b?.key
const withinStatement = (model: Model, offset: number, { start, end }: { start: number, end: number }) =>
  start <= offset && (offset < end || offset === end && (end === model.getValueLength() || /[\s;]/.test(model.getValue()[end])))
const coversStatement = (facts: QueryHintsResult, model: Model, offset: number) =>
  facts.items.some(item => item.kind === 'scope' && item.parent === undefined && withinStatement(model, offset, item.span))

// A late history receipt replaces the summary but preserves its immutable list of results.
const sameBatchResults = (opened: QueryRunEvidence, live?: QueryRunEvidence) =>
  live?.kind === 'batch' && live.queryId === opened.queryId && live.provider === opened.provider &&
  !!opened.parts && live.parts === opened.parts
const sameLabels = (items: readonly QueryHintLabel[], previous?: readonly QueryHintLabel[]) =>
  previous?.length === items.length && items.every((label, i) => {
    const old = previous[i]
    return old.kind === label.kind && old.line === label.line && old.column === label.column && old.label === label.label &&
      old.evidence === label.evidence && old.priority === label.priority && old.projection === label.projection &&
      old.statementScope === label.statementScope && old.statement === label.statement && old.action === label.action && old.icon === label.icon
  })
const heldKeys = (event: KeyDownEvent, gesture: SettingsValues['textEditor.queryHints.hold']) =>
  !event.metaKey && event.altKey && !event.getModifierState?.('AltGraph') &&
  (gesture === 'altShift' ? event.shiftKey && !event.ctrlKey : gesture === 'ctrlAlt' && event.ctrlKey && !event.shiftKey)

// Monaco's scoped service is outside the standalone API. Leave Escape to the editor when its context is unknown.
function hintEscapeFree(editor: Editor): boolean {
  const keys = (editor as unknown as { contextKeyService?: { getContextKeyValue(key: string): unknown } }).contextKeyService
  const selections = editor.getSelections()
  return !!keys && selections?.length === 1 && selections[0].isEmpty() && !keys.getContextKeyValue(peekCardContextKey)
    && !keys.getContextKeyValue('editorHoverVisible') && !monacoEscapeContextKeys.some(key => keys.getContextKeyValue(key))
}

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
  private runIntent?: { slot: Slot; current(): boolean; stop: AbortController }
  private focused?: Slot
  private runAction?: { id: string; kind: ActiveHintId }
  private menuOwner?: Slot
  private disposed = false

  constructor(private readonly deps: Dependencies) {
    const { sqlLanguage, documents, connections, backend, objectSearch, settings, editorGroups, panes, workspace, events, queries } = deps
    this.service = new QueryHintsService(sqlLanguage, documents, connections, backend, {
      read: id => this.read(id),
      subscribe: listener => {
        const registration = this.demandChanged.subscribe(listener)
        return () => registration.dispose()
      }
    }, objectSearch, deps.describeOutput)
    const bus = events.subscribe(event => {
      if (event.type === 'documents.closed') {
        this.tabs.delete(event.tabId)
        this.sessions.delete(event.tabId)
      } else if (event.type === 'session.ended' || event.type === 'query.finished') {
        if (documents.get(event.tabId)) this.sessions.set(event.tabId, (this.sessions.get(event.tabId) ?? 0) + 1)
      } else return
      this.sync()
    })
    const params = deps.parameters?.onDidChangeParameters(id => {
      // A parameter edit retires the binding without a Monaco content event. Record the
      // pause before sync reacquires the shared watch as if it were an idle editor.
      const models = new Set<Model>()
      for (const { binding } of this.slots.values()) {
        if (binding?.id === id && binding.provider === 'bigquery') models.add(binding.model)
      }
      for (const model of models) this.service.noteEdit(model)
      deps.runs?.invalidate(id)
      this.sync(id)
    })
    let previous = settings.getSnapshot()
    const hygiene = deps.hygiene
    let advisory = hygiene?.getSnapshot()
    let session = 0
    this.stops = [
      () => params?.dispose(),
      deps.runs?.subscribe(id => {
        for (const slot of this.slots.values()) {
          if (slot.binding?.id !== id) continue
          if (!sameBinding(slot.binding, this.binding(slot))) return this.sync()
          this.present(slot)
        }
      }) ?? (() => {}),
      deps.bigQueryCost?.subscribeHintEvidence(id => this.refreshEstimates(id)) ?? (() => {}),
      () => bus.dispose(),
      hygiene?.subscribe(() => {
        const before = advisory
        advisory = hygiene.getSnapshot()
        for (const slot of this.slots.values()) {
          const { binding, facts } = slot
          if (binding?.provider !== 'bigquery' || !slot.demand?.families.includes('starAction')) continue
          const next = advisory.get(binding.id)
          if (before?.get(binding.id) === next) continue
          // An offered shortcut owns its publication even if the next advisory is empty.
          // Otherwise leave open inspections alone unless a fallback can actually appear.
          if (!slot.wideApproval) {
            const { values } = settings.getSnapshot()
            if (!next?.hints.some(hint => hint.starSite) || !facts || slot.stars?.resolving ||
              facts.reasons.includes('budget') || facts.items.length > values['textEditor.queryHints.maxItems'] ||
              !hasWideStarAction(hygiene, {
                id: binding.id, model: binding.model, editor: slot.editor, settings: values, view: this.view(slot, binding),
                unverifiedDefaults: binding.unverifiedDefaults, existing: span => !!slot.stars?.hasExpansion(span)
              })) continue
          }
          slot.wideApproval = undefined
          slot.cursor = undefined
          this.refreshEvidence(slot, slot.run)
        }
      }) ?? (() => {}),
      deps.describeOutput.subscribe(() => {
        for (const slot of this.slots.values()) {
          if (slot.binding?.provider !== 'sqlserver') continue
          slot.cursor = undefined
          this.queue(slot)
        }
      }),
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
        // A timing change only retimes queued work in sync. Current labels and their actions stay valid.
        const changed = activeHintSettings.definitions.filter(({ key }) => previous.values[key] !== next.values[key] &&
          key !== 'textEditor.queryHints.typingPause' && key !== 'textEditor.queryHints.appearance.hideEditing')
        const reconfigure = changed.some(({ page }) => page !== 'textEditor.queryHints.appearance')
        const estimates = previous.values['queryExecution.bigQuery.costThreshold'] !== next.values['queryExecution.bigQuery.costThreshold'] ||
          previous.values['queryExecution.bigQuery.showCost'] !== next.values['queryExecution.bigQuery.showCost'] ||
          previous.values['textEditor.googleSql.dryRunDiagnostics'] !== next.values['textEditor.googleSql.dryRunDiagnostics']
        if (previous.values['textEditor.queryHints.hold'] !== next.values['textEditor.queryHints.hold']) {
          for (const slot of this.slots.values()) this.release(slot)
        }
        previous = next
        // Retire old buttons immediately, without losing a pinned trace or its
        // wildcard evidence when only the label presentation changed.
        if (changed.length && !reconfigure) {
          for (const slot of this.slots.values()) if (slot.binding) this.refreshLabels(slot)
        } else if (estimates && !reconfigure) this.refreshEstimates()
        this.sync(reconfigure)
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
    const state = this.deps.backend.getSnapshot().state
    if (event.reason !== 'attached' && state.status === 'ready' && event.generation === state.generation) {
      for (const slot of this.slots.values()) {
        const binding = slot.binding
        if (!binding || this.deps.documents.get(binding.id)?.connectionId !== event.connectionId) continue
        if (binding.provider === 'bigquery') this.deps.bigQueryCost?.invalidateHintEvidence(binding.id)
        else if (event.reason === 'invalidated') this.deps.describeOutput.invalidate(slot.editor)
      }
    }
    this.service.indexChanged(event)
  }

  /** Custom menus borrow focus until MenuService restores it or activates the chosen command. */
  trackMenus(menus: Pick<Workbench['menus'], 'controller' | 'surfaceDocument'>): Disposable {
    let root: string | undefined
    const stop = menus.controller.subscribe(() => {
      const { source, levels } = menus.controller.view
      const menu = source === 'context' ? levels[0] : undefined
      if (root === menu?.id) return
      root = menu?.id
      if (this.menuOwner) this.focusLost(this.menuOwner)
      this.menuOwner = undefined
      const slot = this.focused, id = slot?.binding?.id
      if (!menu || !slot?.reveal || !id || slot.page !== menus.surfaceDocument()) return
      if (menu.items.some(item => item.kind === 'command' && item.args?.target?.kind === 'editor' && item.args.target.tabId === id)) this.menuOwner = slot
    })
    return { dispose: () => { stop(); this.menuOwner = undefined } }
  }

  bindEditor(instance: Editor): Disposable & { setVisible(visible: boolean): void } {
    this.slots.get(instance)?.dispose()
    if (this.disposed) return { dispose() {}, setVisible() {} }
    const page = instance.getContainerDomNode().ownerDocument
    const sync = () => this.sync()
    const release = () => {
      if (this.slots.get(instance) !== slot) return
      this.slots.delete(instance)
      if (this.runIntent?.slot === slot) this.runIntent.stop.abort()
      if (this.focused === slot) this.focused = undefined
      page.removeEventListener('visibilitychange', sync)
      for (const item of subscriptions) item.dispose()
      this.unbind(slot)
      if (!this.disposed) this.demandChanged.emit()
    }
    const slot: Slot = {
      editor: instance, page, dispose: release, visible: false, composing: false, held: false, reveal: false, navigationRevision: 0,
      trace: new QueryHintTrace(instance, this.deps.quickInput, (graph, ownerOnly) => !!slot.binding &&
        this.deps.documents.getSnapshot().activeId === slot.binding.id && this.target(slot.binding.id) === slot &&
        slot.binding.model.getVersionId() === graph.version && (slot.stars && !ownerOnly
          ? slot.stars.current(graph, this.service.get(slot.binding.model, slot))
          : this.service.get(slot.binding.model, slot) === graph))
    }
    this.slots.set(instance, slot)
    const refresh = () => {
      if (!slot.stars) return
      this.queue(slot)
    }
    const subscriptions = [
      instance.onDidScrollChange(refresh), instance.onDidChangeHiddenAreas(refresh), instance.onDidLayoutChange(refresh),
      instance.onDidDispose(release),
      instance.onWillChangeModel(() => { slot.composing = false; this.unbind(slot) }),
      instance.onDidChangeModel(sync),
      instance.onDidChangeModelLanguage(sync),
      instance.onDidChangeModelContent(() => this.edited(slot)),
      instance.onDidChangeCursorSelection(({ selection, secondarySelections }) => {
        if (slot.binding) {
          slot.navigationRevision++
          const { model } = slot.binding
          if (slot.pendingInspection) this.cancelInspection(slot)
          else if (secondarySelections.length || !slot.trace.movingTo(selection))
            this.service.focusChanged(model, secondarySelections.length ? undefined : model.getOffsetAt(selection.getPosition()), slot)
        }
        if (slot.wideApproval) {
          // A round trip before the next frame needs a fresh action, even at the original caret.
          slot.wideApproval = undefined
          slot.cursor = undefined
        }
        slot.trace.selectionChanged(selection, secondarySelections.length > 0)
        if (slot.batchPicker && !slot.batchPicker.current()) this.closePicker(slot)
        this.queue(slot)
      }),
      instance.onDidCompositionStart(() => { slot.composing = true; sync() }),
      instance.onDidCompositionEnd(() => { slot.composing = false; sync() }),
      instance.onDidFocusEditorText(() => {
        this.focused = slot
        if (this.runIntent && this.runIntent.slot !== slot) this.runIntent.stop.abort()
      }),
      // Find takes text focus without leaving the editor widget or opening Quick Input.
      instance.onDidBlurEditorText(() => this.cancelPendingInspectors(slot)),
      instance.onDidBlurEditorWidget(() => this.focusLost(slot))
    ]
    page.addEventListener('visibilitychange', sync)
    return { dispose: release, setVisible: visible => { slot.visible = visible; sync() } }
  }

  /** The query in this editor and its target. Unlike the binding, a run leaves it as it was. */
  private place(slot: Slot) {
    const { documents, editorGroups, workspace, panes, sqlLanguage, backend, settings } = this.deps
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
    const provider = binding.context.providerId
    const bqMode = doc.bigQueryMode ?? prefs.values['queryExecution.bigQuery.queryMode']
    const key = JSON.stringify([id, group.id, doc.targetId, binding.key, state.generation,
      provider === 'bigquery' && [bqMode, this.deps.parameters?.parameterRevision(id)]])
    return { id, model, provider, doc, bqMode, epoch: binding.epoch, connected: !!binding.context.connectionId, key }
  }

  private binding(slot: Slot, execution?: number, place = this.place(slot)): Binding | undefined {
    if (!place) return
    const { queries } = this.deps
    const { id, model, provider, doc, bqMode, connected } = place
    const query = queries.getSnapshot()[id]
    if (query?.running?.kind === 'preview' || query?.resettingBigQuery || query?.transaction?.actionInFlight) return
    const bq = query?.bigQuerySession?.info
    // Cost hygiene uses the configured project and dataset, which a session can override or
    // shadow with a temporary table.
    const unverifiedDefaults = provider === 'bigquery' && !bigQueryStarSession(queries, id, bqMode).implicit
    // Do not key on query progress, returned data, user names or parameter values.
    const key = JSON.stringify([place.key, place.epoch,
      this.sessions.get(id), query?.session?.spid, doc.sessionNotice, execution ?? queries.executionVersion(id),
      provider === 'bigquery' && [queries.sessionLocation(id),
        bq?.defaultProject, bq?.defaultProjectSet, bq?.defaultDataset, bq?.tempTableCount, bq?.transaction, unverifiedDefaults]])
    return { id, model, provider, connected, key, unverifiedDefaults }
  }

  /** Whether a job of this BigQuery query runs. Its session answers nothing else meanwhile, so an analysis knows only what
   *  the SQL itself says. */
  private jobRuns(binding: Binding): boolean {
    const running = this.bigQueryRun(binding)
    return !!running && !running.gated
  }

  /** The run of this BigQuery query, its checks and prompts included. */
  private bigQueryRun({ id, provider }: Binding) {
    return provider === 'bigquery' ? this.deps.queries.getSnapshot()[id]?.running : undefined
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

  runLinks(id: string) {
    const doc = this.deps.documents.get(id), prefs = this.deps.settings.getSnapshot()
    if (this.disposed || !doc || !isQueryDocument(doc) || doc.multiMode || prefs.revision <= 0) return {}
    const provider = doc.provider ?? 'sqlserver', tab = this.tabs.get(id)
    return runLinks(prefs.values, tab?.provider === provider ? tab : { provider })
  }

  private refreshEstimates(id?: string) {
    for (const slot of this.slots.values()) {
      const binding = slot.binding
      if (!binding?.connected || binding.provider !== 'bigquery' || id !== undefined && binding.id !== id) continue
      this.refreshEvidence(slot, slot.run)
    }
  }

  /** Expire actions immediately, retaining local navigation while the analysis is unchanged.
   * Keep the graph identity so a subsequent eviction still retires the trace before paint. */
  private refreshEvidence(slot: Slot, run: QueryRunEvidence | undefined) {
    const facts = slot.facts
    this.clearLabels(slot, 'localInspection', true)
    slot.facts = facts
    slot.run = run
    this.queue(slot)
  }

  /** Called only by the existing dry-run scheduler. No setting or editor action starts a request here. */
  estimateOptions(id: string) {
    const values = this.deps.settings.getSnapshot().values
    let schema = false, cost = false
    if (!this.disposed && values['textEditor.googleSql.dryRunDiagnostics']) {
      for (const slot of this.slots.values()) {
        const binding = slot.binding
        if (binding?.id !== id || binding.provider !== 'bigquery' || !binding.connected || !sameBinding(binding, this.binding(slot))) continue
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
      if (id === 'describeSchema' && (!this.deps.documents.get(binding.id)?.connectionId || binding.model.getValueLength() > describeLimits.characters)) return false
      if ((id === 'implicitConversion' || id === 'narrowing') && !values['textEditor.queryHints.localInference']) return false
      const { mode } = resolveHintMode(values, id, view)
      if (id === 'run') return requestsHint(mode, view.reveal) && !!this.deps.execution && !!this.deps.runs?.executionContext(binding.id)
      if (id === 'ctePreview') return requestsHint(mode, view.reveal) && !!this.deps.execution && !!this.deps.runs
      if (id !== 'trace') return requestsHint(mode, view.reveal)
      if (slot.trace.explicit) return requestsHint(mode, true)
      return values['textEditor.queryHints.trace.trigger'] !== 'command' && requestsHint(mode, view.reveal)
    })
    // The local binder returns grouped statement extents only in the ordinal pass. Their
    // visibility remains independent of requesting this prerequisite for an estimate.
    if (binding.provider === 'bigquery' && !families.includes('ordinal') && this.estimateOptions(binding.id).enabled) families.push('ordinal')
    if (!families.length) return
    const typingPause = values['textEditor.queryHints.appearance.hideEditing'] ? values['textEditor.queryHints.typingPause'] : minimumHintTypingPause
    return { families, settingsRevision: revision, typingPause, analysisKey: binding.key }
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
    if (this.runIntent && !this.runIntent.current()) this.runIntent.stop.abort()
    let changed = false
    for (const slot of this.slots.values()) {
      const place = this.place(slot), next = this.binding(slot, undefined, place)
      // A run changes the binding, not the SQL or its target. Its labels stay in the text until new facts replace them.
      const hold = !!place && place.key === slot.place
      slot.place = place?.key
      if (next?.id !== this.deps.documents.getSnapshot().activeId) {
        this.closePicker(slot)
        slot.trace.closePicker()
        slot.stars?.closePicker()
      }
      if (!sameBinding(slot.binding, next)) {
        this.unbind(slot, hold)
        slot.binding = next
        changed = true
      } else if (!next && !hold && slot.view) this.clearView(slot)
      if (next && resolveHintMode(this.deps.settings.getSnapshot().values, 'describeSchema', this.view(slot, next)).mode === 'off')
        this.deps.describeOutput.invalidate(slot.editor)
      const reconfigure = repaint === true || repaint === next?.id
      if (next && (reconfigure || slot.tracePolicy === undefined)) {
        const { values } = this.deps.settings.getSnapshot()
        const policy = tracePolicy(values, this.view(slot, next))
        if (slot.tracePolicy !== policy || (slot.facts?.items.length ?? 0) > values['textEditor.queryHints.maxItems']) this.resetTrace(slot)
        slot.tracePolicy = policy
      }
      const previous = slot.demand
      slot.demand = next && this.requested(slot, next)
      if (next?.provider === 'bigquery') this.deps.bigQueryCost?.reconcileHintOptions(next.id)
      const familiesChanged = previous?.families.join() !== slot.demand?.families.join()
      if (familiesChanged || previous?.typingPause !== slot.demand?.typingPause) changed = true
      if (previous?.families.includes('trace') && !slot.demand?.families.includes('trace')) this.resetTrace(slot)
      if (!slot.demand) {
        if (next && slot.watch) this.service.focusChanged(next.model, undefined, slot)
        slot.watch?.dispose()
        slot.watch = undefined
      }
      if ((reconfigure || repaint === slot) && previous?.families.includes('trace') && slot.demand?.families.includes('trace')) {
        // Changing the requested families can evict this graph synchronously in demandChanged.
        if (familiesChanged) slot.trace.suspendPin()
        else if (reconfigure && slot.stars && slot.facts) {
          // Rebuilding the wildcard view also replaces its stitched graph. Save the
          // route while it still owns the view and re-prove it after resolution.
          slot.trace.suspendPin({ previous: slot.facts, next: slot.facts })
        }
        if (reconfigure) {
          // A setting can revoke a pending expansion without changing the requested families.
          slot.stars?.dispose()
          slot.stars = undefined
        }
        // Reveal can hide an action without changing the graph. Retire its grant before the next frame.
        this.closeInspection(slot)
        slot.labels = undefined
        slot.wideApproval = undefined
        slot.cursor = undefined
        this.queue(slot)
      } else if (reconfigure || repaint === slot) this.clearView(slot)
    }
    if (changed) this.demandChanged.emit()
    for (const slot of this.slots.values()) {
      if (!slot.binding) continue
      if (slot.demand) slot.watch ??= this.service.watch(slot.binding.model)
      this.present(slot)
      // The run ended. The analysis that follows is asked for a moment later (query.finished), so look again before the next paint.
      if (slot.frame === undefined && (slot.waitsForRun && !this.jobRuns(slot.binding) || slot.holdsActions && !this.bigQueryRun(slot.binding))) {
        slot.frame = slot.page.defaultView?.requestAnimationFrame(() => {
          slot.frame = slot.waitsForRun = slot.holdsActions = slot.cursor = undefined
          this.present(slot)
          this.queue(slot)
        })
      }
      // A document task can disable Execute without changing the editor binding or the SQL.
      // Keep its facts and repaint Run on both sides of the task.
      if (slot.facts && (slot.demand?.families.includes('describeSchema') ||
        slot.facts.executions && slot.canRun !== this.deps.queries.canExecute(slot.binding.id))) this.queue(slot)
    }
  }

  private unbind(slot: Slot, hold = false) {
    const prior = slot.binding
    if (this.menuOwner === slot) this.menuOwner = undefined
    this.release(slot)
    slot.trace.reset()
    slot.tracePolicy = undefined
    slot.binding = slot.demand = undefined
    slot.pendingInspection = undefined
    if (prior) this.service.focusChanged(prior.model, undefined, slot)
    this.deps.describeOutput.invalidate(slot.editor)
    if (prior?.provider === 'bigquery') this.deps.bigQueryCost?.reconcileHintOptions(prior.id)
    slot.reveal = false
    this.clearView(slot, hold)
    this.closePicker(slot)
    slot.watch?.dispose()
    slot.watch = undefined
  }

  // A newer review supersedes pending result navigation and any previous resolution
  // or dispatch approval, even if the new review is cancelled.
  private async reviewExecution(slot: Slot, current: () => boolean, review: (signal: AbortSignal) => Promise<void>) {
    this.runAction = undefined
    const previous = this.runIntent
    const intent = { slot, current, stop: new AbortController() }
    this.runIntent = intent
    previous?.stop.abort()
    try {
      if (!intent.stop.signal.aborted) await review(intent.stop.signal)
    } finally {
      if (this.runIntent === intent) this.runIntent = undefined
    }
  }

  private edited(slot: Slot) {
    if (this.runIntent?.slot === slot) this.runIntent.stop.abort()
    const model = slot.editor.getModel()
    if (model) this.service.noteEdit(model)
    if (slot.binding) {
      this.release(slot)
      slot.trace.reset()
      slot.reveal = false
      this.closePicker(slot)
      this.clearView(slot)
    }
    this.sync()
    // Direct model edits (including undo/redo) can notify the editor before the parameter
    // owner advances its revision. Reconcile only a still-mounted, newly stale binding.
    const { binding } = slot, params = this.deps.parameters
    if (binding?.provider === 'bigquery' && params) {
      const revision = params.parameterRevision(binding.id)
      queueMicrotask(() => {
        if (slot.binding === binding && params.parameterRevision(binding.id) !== revision) this.sync()
      })
    }
  }

  private clearView(slot: Slot, hold = false) {
    if (!hold) this.dropSources(slot)
    slot.parameters = undefined
    slot.wideApproval = undefined
    slot.stars?.dispose()
    slot.stars = undefined
    slot.trace.retire()
    this.clearLabels(slot, undefined, hold)
  }

  private dropSources(slot: Slot) {
    if (slot.sources?.carried) this.deps.describeOutput.hintBudget.release(slot.sources)
    slot.sources = undefined
  }

  // Starting a run retires the observed and estimated types before the run can report them again. Use the previous ones
  // for the same SQL until it ends, in free cache space only, so their labels do not leave and come back.
  private sourcesOf(slot: Slot, id: string, run?: QueryRunEvidence, estimate?: BigQueryEstimateEvidence): Sources {
    const prior = this.deps.queries.getSnapshot()[id]?.running ? slot.sources : undefined
    const next: Sources = { run: run ?? prior?.run, estimate: estimate ?? prior?.estimate }
    if (prior?.carried && prior.run === next.run && prior.estimate === next.estimate) return prior
    this.dropSources(slot)
    const retired = { run: run ? undefined : next.run, estimate: estimate ? undefined : next.estimate }
    if (retired.run || retired.estimate) {
      next.carried = this.deps.describeOutput.hintBudget.reserveLayout(next, 2 * JSON.stringify(retired).length, () => {
        if (slot.sources === next) slot.sources = undefined
      })
      if (!next.carried) return slot.sources = { run, estimate }
    }
    return slot.sources = next
  }

  private clearLabels(slot: Slot, keep?: 'localInspection' | 'pendingFrame', hold = false) {
    if (keep !== 'localInspection' || !slot.inspection?.local) this.closeInspection(slot)
    if (keep !== 'pendingFrame' && slot.frame !== undefined) {
      slot.page.defaultView?.cancelAnimationFrame(slot.frame)
      slot.frame = undefined
    }
    clearTimeout(slot.clock)
    slot.clock = undefined
    if (!hold || !slot.view?.rest()) {
      slot.view?.dispose()
      slot.view = slot.waitsForRun = undefined
    }
    slot.facts = slot.labels = slot.run = undefined
    slot.layoutLimited = slot.holdsActions = false
    slot.cteAtCaret = undefined
  }

  // Expire old actions immediately, keeping the graph identity so that a subsequent
  // eviction still retires any trace and wildcard mappings before paint.
  private refreshLabels(slot: Slot, evicted = false) {
    const { facts, run } = slot
    // A pending frame also reconciles the trace after a caret move or wildcard eviction.
    this.clearLabels(slot, evicted ? 'pendingFrame' : undefined)
    slot.facts = facts
    slot.run = run
    slot.cursor = undefined
    if (evicted) {
      // Keep independently charged facts and mappings, but never retry in the eviction loop.
      slot.wideApproval = undefined
      slot.layoutLimited = true
      slot.stars?.closePicker()
      return
    }
    this.queue(slot)
  }

  private present(slot: Slot) {
    const graph = slot.binding && slot.demand && slot.watch && this.service.get(slot.binding.model, slot)
    const run = slot.binding && this.deps.runs?.evidence(slot.binding.id, slot.binding.model)
    if (slot.batchPicker && (!sameBatchResults(slot.batchPicker.run, run) || !slot.batchPicker.current())) this.closePicker(slot)
    // Old labels rest only for facts on their way. A failed analysis, or one nobody asks for now, brings none.
    // The end of a BigQuery run has its SQL analyzed again.
    if (slot.binding && slot.demand && slot.view?.resting && !graph && this.jobRuns(slot.binding)) slot.waitsForRun = true
    const awaited = !!slot.demand && (!slot.watch || slot.waitsForRun || !!slot.binding && this.service.pending(slot.binding.model))
    if (slot.binding && slot.view?.resting && !graph && !awaited) this.clearView(slot)
    if (slot.facts === graph && slot.run === run || (graph || run) && slot.frame !== undefined && !slot.facts && !slot.run) return
    if (graph && slot.facts === graph) return this.refreshEvidence(slot, run)
    // An attachment recheck or a focused inspection can replace the graph without an invalidation.
    if (!graph || slot.pendingInspection?.finish) slot.pendingInspection = undefined
    if (slot.facts && graph) slot.trace.suspendPin({ previous: slot.facts, next: graph })
    this.clearView(slot, !!graph || awaited)
    if (graph || run) this.queue(slot)
  }

  /** Coalesce selection and caret changes. Scrolling, wrapping, folds and font changes belong to the view. */
  private queue(slot: Slot) {
    if (!slot.binding || slot.frame !== undefined) return
    if (!slot.run && !this.service.get(slot.binding.model, slot) && !this.deps.runs?.evidence(slot.binding.id, slot.binding.model)) return
    slot.frame = slot.page.defaultView?.requestAnimationFrame(() => {
      slot.frame = undefined
      this.paint(slot)
      if (!slot.stars?.resolving) slot.pendingInspection?.finish?.()
    })
  }

  private paint(slot: Slot) {
    const { binding, editor } = slot
    if (!binding || !sameBinding(binding, this.binding(slot))) return
    const { model, id } = binding
    const version = model.getVersionId(), position = editor.getPosition()
    const facts = slot.demand && this.service.get(model, slot), runs = this.deps.runs
    const run = runs?.evidence(id, model)
    if (!position || !facts && !run || facts && facts.version !== version) { this.clearView(slot); return }
    const { settings, monaco, quickInput, editorPeek } = this.deps
    const values = settings.getSnapshot().values
    const selections = (editor.getSelections() ?? []).map(range => ({
      start: model.getOffsetAt(range.getStartPosition()), end: model.getOffsetAt(range.getEndPosition())
    }))
    const caret = model.getOffsetAt(position)
    const view = this.view(slot, binding)
    // Adding Command-only trace to demand invalidates the inspected page. Give the
    // same command one chance to recover it if the new whole-script pass is capped.
    const command = slot.trace.pendingCommand
    if (command?.focus === 'recover' && facts) {
      const request = facts.reasons.includes('budget') && facts.items.length <= values['textEditor.queryHints.maxItems'] &&
        slot.demand?.families.includes('trace') && this.target(id) === slot && this.service.get(model) === facts &&
        !coversStatement(facts, model, caret) && this.service.requestFocus(model, caret, slot)
      command.focus = request ? 'pending' : undefined
      if (request) void request.then(() => {
        if (slot.trace.pendingCommand !== command) return
        command.focus = undefined
        this.queue(slot)
      })
    }
    const owner = this.describeOwner(slot, binding)
    const describe = this.deps.describeOutput
    const canDescribe = slot.demand?.families.includes('describeSchema') && describe.available(owner)
    const canRun = !!facts?.executions && this.deps.queries.canExecute(id)
    slot.canRun = canRun
    const incomplete = !!slot.demand && (!facts || facts.isIncomplete)
    // The end of the run retires the actions again, so those drawn from what it leaves unknown would come and go twice.
    const holdsActions = incomplete && !!this.bigQueryRun(binding)
    const cursor = JSON.stringify([caret, selections, canDescribe, canRun, holdsActions])
    const mappings = slot.demand?.families.some(id => id === 'insertTarget' || id === 'setMapping' || id === 'lineage' ||
      id === 'trace' || id === 'implicitConversion' || id === 'narrowing')
    if (facts && (mappings || slot.demand?.families.some(id => id === 'starPreview' || id === 'starCount' || id === 'starAction')) &&
      facts.items.length <= values['textEditor.queryHints.maxItems'] && facts.items.some(node => node.kind === 'star')) {
      if (!slot.stars) {
        const stars: WildcardHints = new WildcardHints({
          editor, model, facts, resolver: this.deps.sqlQuickFixes, quickInput, budget: describe.hintBudget,
          current: () => slot.stars === stars && slot.binding === binding && sameBinding(binding, this.binding(slot)) &&
            this.service.get(model, slot) === facts && model.getVersionId() === facts.version,
          beforeRefresh: () => slot.trace.suspendPin({ previous: facts, next: facts }),
          repaint: () => { slot.cursor = undefined; this.queue(slot) }
        })
        slot.stars = stars
      }
      // Normal scrolling and reflow are handled by the view. Replacing unchanged actions
      // would retire an open reference or schema list for the same editor and facts.
      if (slot.stars.refresh(mappings ? values['textEditor.queryHints.maxItems'] : undefined)) slot.cursor = undefined
    }
    const graph = slot.stars?.graph ?? facts
    // Keep a command waiting for the same snapshot's visible wildcard resolutions.
    if (slot.stars?.resolving || command?.focus === 'pending') slot.trace.retire()
    else if (graph && slot.demand?.families.includes('trace')) slot.trace.update(graph, values, view, facts)
    // Swap the resting labels once, for all of the new ones. Those of a wildcard take a moment longer than the facts.
    // Nor for what a BigQuery run leaves unknown while it runs, which would take labels away until it ends.
    const waitsForRun = incomplete && this.jobRuns(binding)
    if (slot.view?.resting && (slot.stars?.resolving || waitsForRun || !facts && slot.demand && this.service.pending(model))) {
      if (facts) { slot.facts = facts; slot.run = run }
      slot.waitsForRun = waitsForRun
      return
    }
    const unchanged = slot.facts === facts && slot.run === run && slot.cursor === cursor
    if (unchanged && slot.labels) {
      describe.hintBudget.touch(slot.labels)
      return
    }
    slot.cursor = cursor
    const actions: QueryHintAction[] = []
    const text = model.getValue()
    const cost = binding.provider === 'bigquery' && binding.connected ? this.deps.bigQueryCost : undefined
    const limit = values['textEditor.queryHints.maxItems']
    const estimate = facts && facts.items.length <= limit ? cost?.hintEvidence(binding.id, model) : undefined
    const root = facts && estimate && estimateStatement(facts, estimate.span, text)
    const sources = this.sourcesOf(slot, id, run, estimate)
    const estimated = estimate ? root : facts && sources.estimate && estimateStatement(facts, sources.estimate.span, text)
    const schema = facts && binding.provider === 'sqlserver' && values['textEditor.queryHints.describedSchema'] &&
      values['textEditor.queryHints.describeSchema.inline'] && describe.evidence(owner)
    const observed = facts && facts.items.length <= limit && sources.run && values['textEditor.queryHints.resultSchema'] ? runOverlay(facts, sources.run) : undefined
    const verified = withObservedSchema(facts && schema ? mergeOutputSchema(facts, { ...schema, provider: 'sqlserver', evidence: 'described' })
      : facts && sources.estimate && estimated && values['textEditor.queryHints.estimatedSchema']
        ? estimateOverlay(facts, estimated.id, sources.estimate) : undefined, observed)
    const params = binding.provider === 'bigquery' && facts && facts.items.length <= limit &&
      (facts.executions?.length || slot.demand?.families.includes('outputType') && facts.items.some(item => item.kind === 'output')) &&
      /[@?]/.test(text) ? this.deps.parameters : undefined
    if (!params || !facts) slot.parameters = undefined
    else if (slot.parameters?.version !== version || slot.parameters.executions !== facts.executions) {
      const executions = facts.executions
      slot.parameters = { version, executions, ...params.describeHintParameters(id, text, executions?.map(item => item.span) ?? []) }
    }
    const overlay = params && facts ? parameterOverlay(facts, slot.parameters?.proof, verified) : verified
    const context = { text, caret, selections, settings: values, view, overlay }
    const items: QueryHintLabel[] = graph ? projectionLabels(graph, context).map(({ id: kind, anchor, label, evidence, projection, statementScope, priority }) => {
      const { lineNumber, column } = model.getPositionAt(anchor)
      return { kind, line: lineNumber, column, label, evidence, statementScope, ...projection !== undefined && { projection }, priority }
    }) : []
    const current = () => slot.labels === items && slot.binding === binding && sameBinding(binding, this.binding(slot)) &&
      model.getVersionId() === version && slot.run === run && (!slot.demand || this.service.get(model, slot) === facts)
    const samePosition = () => {
      if (!editor.getPosition()?.equals(position)) return false
      // Selection eligibility can change before the next animation frame.
      const live = editor.getSelections() ?? []
      return live.length === selections.length && live.every((range, i) =>
        model.getOffsetAt(range.getStartPosition()) === selections[i].start && model.getOffsetAt(range.getEndPosition()) === selections[i].end)
    }
    const activeSelection = () => this.deps.documents.getSnapshot().activeId === binding.id &&
      this.target(binding.id) === slot && samePosition()
    const authorized = () => current() && activeSelection()
    const localInspectionCurrent = () => !!facts && slot.facts === facts && slot.binding === binding &&
      sameBinding(binding, this.binding(slot)) && this.service.get(model, slot) === facts && model.getVersionId() === facts.version &&
      activeSelection()
    if (slot.stars) items.push(...slot.stars.labels(values, view, caret, selections, actions))
    const hygiene = this.deps.hygiene
    if (hygiene && !holdsActions && binding.provider === 'bigquery' && facts && slot.demand?.families.includes('starAction') && !slot.stars?.resolving &&
      !facts.reasons.includes('budget') && facts.items.length <= limit) {
      // The command still requires the current rendered label. After that click a clock
      // tick may repaint it while the user reviews the column count. The grant ends on
      // a view, policy, graph or advisory change, independently of label identity.
      const approval = slot.wideApproval ?? {}
      const wide = wideStarActions(hygiene, {
        id, model, editor, settings: values, view, caret, selections, actions,
        unverifiedDefaults: binding.unverifiedDefaults,
        current: () => slot.wideApproval === approval && slot.binding === binding && sameBinding(binding, this.binding(slot)) &&
          model.getVersionId() === version && this.service.get(model, slot) === facts && this.view(slot, binding).reveal === view.reveal &&
          !this.isMuted(id) && !!slot.demand?.families.includes('starAction') && activeSelection(),
        existing: span => !!slot.stars?.hasExpansion(span)
      })
      slot.wideApproval = wide.length ? approval : undefined
      items.push(...wide)
    }
    if (facts) for (const { id: kind, anchor, label, evidence, priority, action, icon } of inspectionLabels(facts, context)) {
      const { lineNumber, column } = model.getPositionAt(anchor)
      const index = action && actions.push(() => activateInspection(action, {
        // Once opened, a local schema or references picker depends only on this same graph and
        // selection. An unrelated dry-run completion can replace the estimate labels meanwhile.
        editor, model, provider: binding.provider, current: action.kind === 'peek' ? authorized : localInspectionCurrent,
        picker: session => { slot.inspection = session === undefined ? undefined : { session, local: true } }
      }, this.deps)) - 1
      items.push({ kind, line: lineNumber, column, statement: true, label, evidence, priority, action: index, icon })
    }
    const holdInspection = estimate && root && cost && estimate.kind === 'statement'
      ? () => cost.holdStatementEstimate(binding.id, model, estimate) : undefined
    if (facts && estimate && root && cost) items.push(...estimateLabels(estimate, {
      settings: values, view, span: root.span, anchor: model.getPositionAt(root.span.start), selections,
      current: activeScope(facts.items.filter(item => item.kind === 'scope').filter(item => item.parent === undefined), caret) === root.id,
      thresholdGiB: cost.thresholdFor(binding.id),
      inspect: details => actions.push(() => {
        // Repaint already retires the action on relevant settings changes. Other preferences
        // can replace the settings object without changing this view.
        if (cost.hintEvidence(binding.id, model) !== estimate) return
        const release = holdInspection?.()
        quickInput.show({
          purpose: 'queryHints', ariaLabel: 'BigQuery estimate', title: 'BigQuery estimate', placeholder: 'Filter details',
          items: details.map((label, index) => ({ id: String(index), label })), sort: 'none', noun: 'details',
          onDidAccept: () => { if (sameBinding(binding, this.binding(slot))) editor.focus() },
          onDidHide: () => { slot.inspection = undefined; release?.() }
        })
        slot.inspection = { session: quickInput.getSnapshot().session, local: false }
      }) - 1
    }))
    if (canDescribe && facts && facts.items.length <= limit) {
      const statement = facts.items.find(item => item.kind === 'scope' && item.describeCandidate && item.returnsRows && item.parent === undefined)
      if (statement) {
        const { start, end } = statement.span
        // Only a single SELECT can be a candidate, so no following scope can own its end.
        const current = caret >= start && caret <= end
        if (showsHint(values, 'describeSchema', view, { current, smart: current, selected: false, hasSelection: false })) {
          const { lineNumber, column } = model.getPositionAt(start)
          const full = values['textEditor.queryHints.appearance.statementDensity'] === 'full'
          const details = values['textEditor.queryHints.describeSchema.detail'] === 'detailed'
          items.push({
            kind: 'describeSchema',
            line: lineNumber, column, statement: true, priority: values['textEditor.queryHints.describeSchema.priority'],
            icon: values['textEditor.queryHints.appearance.icons'] ? 'symbol-structure' : undefined,
            label: (full ? 'Describe Output Schema' : 'Describe Schema') + (details ? ' · SQL Server' : '') + '…',
            evidence: 'Ask before sending the entire document to SQL Server for output metadata',
            action: actions.push(() => describe.describe(owner)) - 1
          })
        }
      }
    }
    let refresh: number | undefined
    if (run && runs && (!facts || facts.items.length <= limit)) items.push(...runLabels(run, {
      settings: values, view, caret, selections, length: text.length, after: text[run.span.end], anchor: model.getPositionAt(run.span.start),
      refresh: delay => { refresh = delay },
      afterAt: offset => text[offset],
      positionAt: offset => model.getPositionAt(offset),
      action: (kind, target) => actions.push(async () => {
        if (runs.evidence(id, model) !== run) return
        const jobPlan = kind === 'viewPlan' && run.provider === 'bigquery'
        const action = { id, kind }
        this.runAction = action
        const mode = this.mode(id, kind), revision = settings.getSnapshot().revision
        const navigationRevision = slot.navigationRevision
        this.runIntent?.stop.abort()
        // Opening the destination can park the editor. Keep the newest click through that
        // transition and clock repaints, but never revive a dismissed reveal or selection.
        const ownsClick = () => action === this.runAction && slot.navigationRevision === navigationRevision
        const allowed = () => ownsClick() && !this.disposed && !this.isMuted(id) && this.mode(id, kind) === mode &&
          settings.getSnapshot().revision === revision && !model.isDisposed() && model.getVersionId() === version &&
          (slot.binding ? slot.binding === binding && sameBinding(binding, this.binding(slot)) &&
            this.view(slot, binding).reveal === view.reveal && samePosition()
            : !jobPlan || this.deps.documents.getSnapshot().activeId !== id)
        if (kind === 'viewResults' && run.kind === 'batch' && target === undefined) {
          if (allowed()) this.pickBatchResult(slot, binding, runs, run, ownsClick)
          return
        }
        const open = async (part?: number) => {
          if (!allowed() || runs.evidence(id, model) !== run) return
          const args: [] | [number] = part === undefined ? [] : [part]
          let opened = false
          try {
            if (kind === 'viewHistory') opened = await runs.openHistory(id, run.queryId, allowed)
            else if (jobPlan) opened = await runs.openJobPlan(id, run.queryId, allowed)
            else if (kind === 'viewPlan') opened = typeof target === 'string' && runs.openPlan(id, run.queryId, target, allowed)
            else opened = await (kind === 'viewResults' ? runs.openGrid(id, run.queryId, allowed, ...args) : runs.openJob(id, run.queryId, allowed, ...args))
          } catch { /* Never expose an underlying provider message or identifiers. */ }
          // Only the BigQuery plan viewer can distinguish a dismissed lookup from an unavailable plan.
          // History reports expiry even when timing or results are still available.
          if (!opened && !jobPlan && allowed() && this.deps.documents.getSnapshot().activeId === id && runs.current(id, run.queryId) &&
            (kind !== 'viewHistory' || runs.evidence(id, model)?.historyId === run.historyId)) this.deps.notifications.notify({ severity: 'info',
            message: kind === 'viewHistory' ? 'Could not open this query history entry. Try again.'
              : kind === 'viewPlan' ? 'This plan is unavailable. Close any active Plan History comparison and try again.'
              : kind === 'viewResults' ? 'These results are no longer available.' : 'This BigQuery job is unavailable in Job History.' })
        }
        await open(typeof target === 'number' ? target : undefined)
      }) - 1
    }))
    const tools = this.deps.execution
    if (tools && facts?.executions && facts.items.length <= limit && runs?.executionContext(id) &&
      canRun && selections.length === 1 && selections[0].start === selections[0].end) {
      const active = facts.executions.find(({ span }) => span.start <= caret && caret < span.end)
        ?? facts.executions.find(({ span }) => caret === span.end && (caret === text.length || /[\s;]/.test(text[caret])))
      for (const anchor of facts.executions) {
        const { start } = anchor.span
        const isActive = active === anchor
        if (values['textEditor.queryHints.run.readsOnly'] && !anchor.verifiedRead ||
          !showsHint(values, 'run', view, { smart: isActive, current: isActive,
            hasSelection: false, selected: false })) continue
        const { lineNumber: line, column } = model.getPositionAt(start)
        // Prove just the selected statement when an unrelated statement has unset bindings or
        // the whole script exceeds the wire limit. Never renumber a partial selection.
        if (params && slot.parameters && !slot.parameters.proof && !slot.parameters.verified.has(start)) continue
        const mode = values['textEditor.queryHints.run.label']
        const kind = anchor.kind.toUpperCase()
        const label = mode === 'short' ? 'Run' : mode === 'statement' ? 'Run This Statement' : 'Run ' + kind
        const detailed = values['textEditor.queryHints.run.detail'] === 'detailed'
        items.push({ kind: 'run', line, column, statement: true, label: detailed ? label + ' · column ' + column : label,
          evidence: 'Review ' + kind + ' at line ' + line + ', column ' + column + ' before execution',
          icon: values['textEditor.queryHints.appearance.icons'] ? 'play' : undefined,
          priority: values['textEditor.queryHints.run.priority'],
          action: actions.push(() => {
            const revision = this.tabs.get(id)?.runRevision ?? 0, execution = this.deps.queries.executionVersion(id)
            const owned = () => this.slots.get(editor) === slot && sameBinding(binding, this.binding(slot, execution)) &&
              (this.tabs.get(id)?.runRevision ?? 0) === revision &&
              resolveHintMode(this.deps.settings.getSnapshot().values, 'run', this.view(slot, binding)).mode !== 'off'
            return this.reviewExecution(slot, owned, signal => reviewAndRun(this.deps, tools, this.runReview,
              runs, id, binding.provider, editor, model, anchor, owned, signal))
          }) - 1 })
      }
    }
    let atCaret: QueryHintAction | undefined
    if (tools && runs && facts?.ctePreviews && facts.items.length <= limit) {
      const mode = this.mode(id, 'ctePreview'), revision = this.tabs.get(id)?.cteRevision
      const hasSelection = selections.some(s => s.start !== s.end)
      for (const anchor of facts.ctePreviews) {
        const { start, end } = anchor.span
        const inside = caret >= start && caret < end
        const selected = selections.some(s => s.start !== s.end && s.start < end && s.end > start)
        const current = anchor.statement.start <= caret && (caret < anchor.statement.end ||
          caret === anchor.statement.end && (caret === text.length || /[\s;]/.test(text[caret])))
        if (!showsHint(values, 'ctePreview', view, { smart: inside, current, hasSelection, selected })) continue
        const { lineNumber: line, column } = model.getPositionAt(start)
        const rows = values['textEditor.queryHints.ctePreview.rows']
        const detail = values['textEditor.queryHints.ctePreview.detail'] === 'detailed'
        const label: QueryHintLabel = {
          kind: 'ctePreview',
          line, column, statement: true, label: 'Preview CTE ' + anchor.name + (detail ? ' · up to ' + rows + (rows === 1 ? ' row' : ' rows') : ''),
          evidence: 'Review the generated SQL for ' + anchor.name + ' without running it',
          priority: values['textEditor.queryHints.ctePreview.priority'],
          icon: values['textEditor.queryHints.appearance.icons'] ? 'eye' : undefined,
          action: actions.push(() => {
            const owned = (execution: number) => this.slots.get(editor) === slot && sameBinding(binding, this.binding(slot, execution)) &&
              this.mode(id, 'ctePreview') === mode && this.tabs.get(id)?.cteRevision === revision &&
              this.deps.documents.getSnapshot().activeId === id && !this.disposed && !this.isMuted(id)
            const execution = this.deps.queries.executionVersion(id)
            return this.reviewExecution(slot, () => owned(execution), signal => reviewCte(this.deps, tools, this.runReview,
              runs, id, binding.provider, editor, model, anchor, owned, signal))
          }) - 1
        }
        // Trimming the combined list below recreates action labels with new indices.
        if (inside && label.action !== undefined) atCaret = actions[label.action]
        items.push(label)
      }
    }
    if (holdsActions) {
      items.splice(0, items.length, ...items.filter(item => !item.statement))
      actions.length = 0
    }
    limitHintLabels(items, actions, limit)
    const same = !actions.length && slot.facts === facts && slot.run === run && sameLabels(items, slot.labels)
    // Retire callbacks with the old selection immediately, but swap the visible labels in place.
    const retained = !same && items.length ? slot.view?.retainSurface() : undefined
    if (!same) {
      this.clearLabels(slot, unchanged ? 'localInspection' : undefined)
      slot.facts = facts
      slot.run = run
      // The array is unique to this paint, even for split editors on the same model.
      if (items.length && !describe.hintBudget.reserveLayout(items, hintLayoutBytes(items), () => this.refreshLabels(slot, true))) {
        retained?.discard()
        slot.wideApproval = undefined
        slot.layoutLimited = true
        return
      }
    }
    slot.holdsActions = holdsActions
    // Repaint only at the next relative-time boundary. Do not close a picker while it owns focus.
    if (refresh !== undefined && !slot.clock && items.length) slot.clock = setTimeout(() => {
      slot.clock = undefined
      slot.cursor = undefined
      if (!quickInput.visible) this.queue(slot)
    }, refresh)
    if (same) {
      if (slot.labels) describe.hintBudget.touch(slot.labels)
      return
    }
    slot.labels = items
    if (!items.length) return
    if (atCaret && actions.includes(atCaret)) slot.cteAtCaret = { current: authorized, run: atCaret }
    const render = () => renderQueryHints(monaco, editor, quickInput, {
      current, holdInspection,
      activate: index => {
        if (actions[index]) void queryHintActions.execute(this.deps.commands(), id, authorized, actions[index])
      },
      subscribe: listener => {
        const stop = this.service.subscribe(listener)
        return () => {
          stop()
          describe.hintBudget.release(items)
          clearTimeout(slot.clock)
          slot.view = slot.facts = slot.labels = slot.run = slot.clock = undefined
          slot.cteAtCaret = undefined
        }
      },
      cancelHover: () => editorPeek.cancelHover()
    }, items, appearance(values), retained?.surface)
    let adopted = false
    try {
      const view = render()
      adopted = !!view
      if (slot.labels === items) slot.view = view
      else view?.dispose()
    } finally {
      if (!adopted) retained?.discard()
      // A detached, composing or invalid editor may have refused the view before subscribing.
      if (!slot.view || slot.labels !== items) describe.hintBudget.release(items)
      if (!slot.view && slot.labels === items) {
        clearTimeout(slot.clock)
        slot.clock = slot.labels = slot.cteAtCaret = undefined
      }
    }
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
      tab = { provider: binding.provider, muted: false, modes: {}, runRevision: 0 }
      this.tabs.set(binding.id, tab)
    }
    return tab
  }

  private describeOwner(slot: Slot, binding: Binding): DescribeOwner {
    return {
      editor: slot.editor, id: binding.id,
      current: () => slot.binding === binding && sameBinding(binding, this.binding(slot)) &&
        resolveHintMode(this.deps.settings.getSnapshot().values, 'describeSchema', this.view(slot, binding)).mode !== 'off'
    }
  }

  canDescribe(id: string) {
    const slot = this.target(id)
    return !!slot?.binding && this.deps.describeOutput.available(this.describeOwner(slot, slot.binding))
  }

  async describe(id: string) {
    const slot = this.target(id)
    if (slot?.binding) await this.deps.describeOutput.describe(this.describeOwner(slot, slot.binding))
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
    if (this.runAction?.id === id) this.runAction = undefined
    tab.cteRevision = (tab.cteRevision ?? 0) + 1
    tab.runRevision++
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
    const revealed = slot.reveal || slot.held
    slot.reveal = !slot.reveal
    this.release(slot)
    if (revealed !== slot.reveal) this.revealChanged(slot)
    return true
  }

  // F1 can restore focus to Results. Hand it to the editor on invocation, never
  // when an asynchronous answer arrives. Focus listeners may change the target.
  private focusForInspection(slot: Slot, binding: Binding) {
    const { documents, quickInput } = this.deps
    const { id, model } = binding
    if (documents.getSnapshot().activeId !== id || quickInput.visible) return false
    const revision = slot.navigationRevision, version = model.getVersionId()
    slot.editor.focus()
    return slot.editor.hasTextFocus() && slot.binding === binding && this.target(id) === slot &&
      documents.getSnapshot().activeId === id && !quickInput.visible && slot.navigationRevision === revision &&
      model.getVersionId() === version && !this.isMuted(id)
  }

  inspect(id: string, onMissing?: (reason?: string) => void) {
    const slot = this.target(id)
    if (!slot?.binding || this.isMuted(id)) return false
    const { binding, editor } = slot
    if (slot.pendingInspection?.finish && slot.stars?.resolving) return true
    slot.pendingInspection = undefined
    const facts = slot.demand && this.service.get(binding.model, slot)
    const caret = editor.getPosition()
    // An ordinary move retires the page. Trace navigation keeps it for the return
    // hop, so never replace it to look for an action that might not exist.
    if (caret && facts?.reasons.includes('budget') && this.service.get(binding.model) === facts &&
      editor.getSelections()?.length === 1 &&
      facts.items.length <= this.deps.settings.getSnapshot().values['textEditor.queryHints.maxItems']) {
      // The projection, Run links and previews have separate limits. A root alone
      // does not prove that the matching statement actions made it into this response.
      const offset = binding.model.getOffsetAt(caret)
      const covered = coversStatement(facts, binding.model, offset)
      const lastPreview = facts.ctePreviews?.at(-1)
      const missingPreview = lastPreview && offset >= lastPreview.statement.end && !withinStatement(binding.model, offset, lastPreview.statement)
      const missingRun = slot.demand?.families.includes('run') && !facts.executions
      if (!covered || missingPreview || missingRun) {
        if (!editor.hasTextFocus() && (!this.focusForInspection(slot, binding) || this.service.get(binding.model, slot) !== facts)) return false
        const request = this.service.requestFocus(binding.model, offset, slot)
        if (request) {
          this.inspectAfterFocus(slot, binding, facts, request, onMissing)
          return true
        }
      }
    }
    this.flushView(slot)
    return this.inspectView(slot, onMissing)
  }

  private inspectAfterFocus(slot: Slot, binding: Binding, original: QueryHintsResult, request: Promise<boolean>,
    onMissing?: (reason?: string) => void) {
    const { navigationRevision, editor } = slot
    const { settings, quickInput } = this.deps
    const { id, model } = binding
    const revision = settings.getSnapshot().revision
    const session = quickInput.getSnapshot().session
    const intent: NonNullable<Slot['pendingInspection']> = {}
    slot.pendingInspection = intent
    void request.then(found => {
      if (slot.pendingInspection !== intent) return
      const expected = this.service.get(model, slot)
      const finish = () => {
        if (slot.pendingInspection !== intent) return
        if (slot.binding !== binding || this.target(id) !== slot || !editor.hasTextFocus() ||
          this.deps.documents.getSnapshot().activeId !== id || slot.navigationRevision !== navigationRevision ||
          settings.getSnapshot().revision !== revision || quickInput.visible || quickInput.getSnapshot().session !== session ||
          this.isMuted(id) || model.getVersionId() !== original.version || this.service.get(model) !== original ||
          !expected || expected !== this.service.get(model, slot) || found !== (expected !== original)) return this.cancelInspection(slot)
        slot.pendingInspection = undefined
        this.inspectView(slot, onMissing)
      }
      this.flushView(slot)
      // The wildcard resolver publishes through the next paint, including an empty reply.
      if (slot.stars?.resolving) intent.finish = finish
      else finish()
    })
  }

  private flushView(slot: Slot) {
    if (slot.frame !== undefined) {
      slot.page.defaultView?.cancelAnimationFrame(slot.frame)
      slot.frame = undefined
      this.paint(slot)
    } else if (slot.layoutLimited) this.paint(slot)
  }

  private inspectView(slot: Slot, onMissing?: (reason?: string) => void) {
    const view = slot.view
    const { binding, facts } = slot
    const current = binding && facts && facts === this.service.get(binding.model, slot) && facts.version === binding.model.getVersionId()
    const limited = current && facts.items.length > this.deps.settings.getSnapshot().values['textEditor.queryHints.maxItems']
    const reason = current ? facts.reasons[0] : undefined
    const analysis = limited ? 'This analysis exceeds Maximum Items to Display in Query Hints options.' : reason && inspectionReason[reason]
    const message = binding && this.deps.runs?.unverifiedSession(binding.id)
      ? [analysis, 'After-run hints are unavailable because an earlier command may have changed this SQL session. Run the query in a new tab to start a fresh session.'].filter(Boolean).join(' ')
      : analysis
    if (!view?.inspect()) {
      onMissing?.(slot.layoutLimited ? 'The query hint cache is full. Close another editor and try again.' : message)
      return false
    }
    const { quickInput } = this.deps
    if (message && view === slot.view && quickInput.purpose === 'queryHints')
      quickInput.setMessage({ severity: 'info', text: message })
    return true
  }

  private caretPreview(id: string) {
    const action = this.target(id)?.cteAtCaret
    if (action?.current() && !this.isMuted(id)) return action.run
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
  canClearTrace(id: string) { return !!this.target(id)?.trace.canClear }
  canStepTrace(id: string) { return !!this.target(id)?.trace.navigable }
  trace(id: string, onMissing?: () => void) { return this.requestTrace(id, false, onMissing) }
  inspectTrace(id: string, onMissing?: () => void) { return this.requestTrace(id, true, onMissing) }
  stepTrace(id: string, delta: 1 | -1) { return !!this.target(id)?.trace.step(delta) }
  returnTrace(id: string) { return !!this.target(id)?.trace.returnToOrigin() }

  private requestTrace(id: string, inspect: boolean, onMissing?: () => void) {
    const slot = this.target(id)
    if (!slot?.binding) return false
    const binding = slot.binding
    const active = inspect && slot.trace.visible
    if (!active && (!this.canTrace(id) || !hasHintText(binding.model))) return false
    if (inspect && !slot.editor.hasTextFocus()) {
      if (!this.focusForInspection(slot, binding) || !active && !this.canTrace(id)) return false
    }
    if (active) return slot.trace.inspect()
    // An action supplement shares its items with the ordinary graph, but adding
    // trace can push that same projection past the graph limit on refresh.
    const focused = !!slot.trace.pendingCommand?.focus || !slot.demand?.families.includes('trace') &&
      this.service.get(binding.model, slot) !== this.service.get(binding.model)
    const command = slot.trace.request(inspect)
    if (!command) return false
    if (focused) command.focus = 'recover'
    slot.cursor = undefined
    this.sync()
    if (slot.binding !== binding) return false
    if (this.service.get(binding.model, slot)) {
      this.paint(slot)
      if (!slot.trace.feedbackCurrent(command)) return true
      // A repeated command can also join a focused request still in progress.
      if (slot.stars?.resolving || command.focus) {
        command.onMissing = onMissing
        return true
      }
      return slot.trace.visible
    }
    // Cached failures are reported by the caller. A pending command owns its deferred feedback.
    command.onMissing = onMissing
    this.service.requestMissing(binding.model)
    return true
  }

  private resetTrace(slot: Slot, dismiss = false) {
    const active = slot.trace.canClear
    slot.trace.reset(dismiss)
    // Clearing while visiting a definition ends the exception for that hop.
    if (active && slot.binding && !slot.pendingInspection) {
      const { model } = slot.binding, position = slot.editor.getPosition()
      this.service.focusChanged(model, position ? model.getOffsetAt(position) : undefined, slot)
    }
  }

  clearTrace(id: string) {
    const slot = this.target(id)
    if (!slot?.trace.canClear) return false
    this.resetTrace(slot, true)
    this.sync()
    return true
  }

  setMode(id: string, hint: ActiveHintId, mode: HintMode) {
    const slot = this.target(id)
    if (!slot?.binding || !activeHintIds.includes(hint) || !supportsActiveHint(hint, slot.binding.provider) || !Object.hasOwn(hintModeLabels, mode)) return false
    const tab = this.tab(slot.binding)
    if (hint === 'ctePreview' && mode !== this.mode(id, hint)) tab.cteRevision = (tab.cteRevision ?? 0) + 1
    if (hint === 'run' && this.mode(id, hint) !== mode) tab.runRevision++
    if (this.runAction?.id === id && this.runAction.kind === hint && this.mode(id, hint) !== mode) this.runAction = undefined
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
    if (tab.modes.run) tab.runRevision++
    if (this.runAction?.id === id && tab.modes[this.runAction.kind]) this.runAction = undefined
    for (const hint of activeHintIds) delete tab.modes[hint]
    this.deps.runs?.optionsChanged(id)
    this.sync(id)
    return true
  }

  configure(id: string, hint?: ActiveHintId) {
    const slot = this.target(id)
    if (!slot) return false
    if (!hint) return this.pickKind(slot, 'Configure query hint', selected => this.configure(id, selected))
    if (!slot.binding || !activeHintIds.includes(hint) || !supportsActiveHint(hint, slot.binding.provider)) return false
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

  // A retained run can paint before the local graph arrives after returning from history.
  // The picker owns that exact run and selection independently of later label repaints.
  private pickBatchResult(slot: Slot, binding: Binding, runs: QueryRunEvidenceService, run: QueryRunEvidence, ownsClick: () => boolean) {
    const { id, model } = binding
    const { settings, documents, notifications } = this.deps
    const { values, revision } = settings.getSnapshot()
    const mode = this.mode(id, 'viewResults'), revealed = this.isRevealed(id)
    const selections = slot.editor.getSelections(), version = model.getVersionId()
    if (!selections) return
    const current = () => {
      if (!ownsClick() || this.disposed || slot.binding !== binding || documents.getSnapshot().activeId !== id || this.target(id) !== slot ||
        model.getVersionId() !== version || settings.getSnapshot().revision !== revision || this.isMuted(id) ||
        this.mode(id, 'viewResults') !== mode || this.isRevealed(id) !== revealed) return false
      const live = slot.editor.getSelections()
      return live?.length === selections.length && live.every((range, i) => range.equalsSelection(selections[i]))
    }
    const choices = batchResults(run, values).map(part => {
      const at = model.getPositionAt(part.span.start)
      return { id: String(part.index), label: 'Result ' + (part.index + 1) + (part.truncated ? ' · truncated' : ''),
        description: 'Line ' + at.lineNumber + ', column ' + at.column }
    })
    const open = async (choice: string) => {
      if (!current() || !sameBatchResults(run, runs.evidence(id, model))) return
      try { if (await runs.openGrid(id, run.queryId, current, Number(choice))) return } catch { /* No provider details. */ }
      if (current() && runs.current(id, run.queryId)) notifications.notify({ severity: 'info', message: 'These results are no longer available.' })
    }
    if (this.pick(slot, 'View Results from This Run', choices, open)) slot.batchPicker = { run, current }
  }

  private pickKind(slot: Slot, title: string, choose: (id: ActiveHintId) => void) {
    const provider = slot.binding?.provider
    if (!provider) return false
    const items = activeHintIds.filter(id => supportsActiveHint(id, provider)).map(id => ({
      id, label: queryHintCatalog[id].label, description: queryHintSample(id, provider)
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
      onDidHide: () => { slot.picker = undefined; slot.batchPicker = undefined }
    })
    slot.picker = quickInput.getSnapshot().session
    return true
  }

  private closeInspection(slot: Slot) {
    const { quickInput } = this.deps
    if (slot.inspection && quickInput.getSnapshot().session === slot.inspection.session) quickInput.hide('blur')
    slot.inspection = undefined
  }

  private closePicker(slot: Slot) {
    this.closeInspection(slot)
    const { quickInput } = this.deps
    if (slot.picker !== undefined && quickInput.getSnapshot().session === slot.picker) quickInput.hide('blur')
    slot.picker = undefined
    slot.batchPicker = undefined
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
      const active = this.focused === slot && this.deps.documents.getSnapshot().activeId === slot.binding.id
      if (active && this.menuOwner === slot && slot.reveal) return
      if (picker.visible && (picker.session === slot.picker || active && (purpose === 'queryHints' || purpose === 'commands'))) return
      this.clearReveal(slot)
    })
  }

  private revealChanged(slot: Slot) {
    slot.navigationRevision++
    this.sync(slot)
  }

  private cancelInspection(slot: Slot) {
    // Retire the request or a slice still waiting for wildcard resolution. Once the
    // inspector takes focus its intent is cleared and dismissal keeps the slice.
    if (!slot.pendingInspection) return
    slot.pendingInspection = undefined
    if (slot.binding) this.service.focusChanged(slot.binding.model, undefined, slot)
  }

  private cancelPendingInspectors(slot: Slot) {
    // Leaving the editor cancels the deferred picker even if focus returns before
    // the graph arrives. The trace itself can still supply highlights.
    const command = slot.trace.pendingCommand
    if (command?.inspect) command.feedbackSession = undefined
    this.cancelInspection(slot)
  }

  private clearReveal(slot: Slot) {
    this.cancelPendingInspectors(slot)
    const repaint = slot.reveal || slot.held
    this.release(slot)
    slot.reveal = false
    if (repaint) this.revealChanged(slot)
  }

  blur(owner?: Window) {
    for (const slot of this.slots.values()) if (!owner || owner === slot.page.defaultView) {
      this.closePicker(slot)
      slot.trace.closePicker()
      slot.stars?.closePicker()
      this.clearReveal(slot)
    }
  }

  handleKeyDown(event: KeyDownEvent, owner?: Window) {
    const gesture = this.deps.settings.get('textEditor.queryHints.hold')
    const modifier = event.key === 'Control' || event.key === 'Shift' || event.key === 'Alt'
    for (const slot of this.slots.values()) {
      if (!slot.binding || owner && owner !== slot.page.defaultView) continue
      const focused = slot.editor.hasTextFocus() && !this.deps.quickInput.visible
      if (focused && event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229 &&
        !event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey && hintEscapeFree(slot.editor)) {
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
        if (!slot.reveal) this.revealChanged(slot)
      }, 300)
    }
  }

  handleKeyUp(event: KeyDownEvent, owner?: Window) {
    if (heldKeys(event, this.deps.settings.get('textEditor.queryHints.hold'))) return
    for (const slot of this.slots.values()) if (!owner || owner === slot.page.defaultView) this.endHold(slot)
  }

  private endHold(slot: Slot) {
    const repaint = slot.held && !slot.reveal
    this.release(slot)
    if (repaint) this.revealChanged(slot)
  }

  dispose() {
    this.runReview.cancel()
    if (this.disposed) return
    this.disposed = true
    for (const stop of this.stops) stop()
    for (const slot of this.slots.values()) slot.dispose()
    this.service.dispose()
    this.deps.describeOutput.dispose()
    this.demandChanged.dispose()
    this.tabs.clear()
    this.sessions.clear()
  }
}
