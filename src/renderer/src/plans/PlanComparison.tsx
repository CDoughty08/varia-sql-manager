import { useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type RefObject } from 'react'
import { ComparisonNavigation } from './PlanHistoryService'
import { usePlanReservation } from './usePlanReservation'
import EmptyState from '../kit/EmptyState'
import { useFocusLost } from '../kit/focus-lost'
import { formatDateClock } from '../kit/format'
import Icon from '../Icon'
import { windows } from '../core/windows'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { comparisonChoices, documentInput, snapshotInput, type ComparisonInput } from './comparison-inputs'
import type { ComparisonIndex } from './comparison.worker'
import ComparisonDetails from './ComparisonDetails'
import PlanViewer, { type PlanViewerHandle } from './PlanViewer'
import { resolvePlanSqlConnectionId } from './missing-index-script'
import { plural, runStatusWords } from '../results/status'
import { union, type PlanCamera } from './geometry'
import type { PreparedPlans } from './sources'
import './comparison.css'

interface Comparison { runId: string; prepared: [PreparedPlans, PreparedPlans]; pairs: ComparisonIndex[] }
interface ComparisonControls { readonly linked: boolean; readonly details: boolean; readonly pairing: boolean; readonly statements: boolean; readonly provenance: [boolean, boolean] }
interface LocalRun { readonly id: string; readonly owner: string; readonly seat?: undefined; readonly navigation: ComparisonNavigation; readonly inputs: [ComparisonInput, ComparisonInput]; readonly scopes: [string, string] }
const defaultControls: ComparisonControls = { linked: true, details: false, pairing: false, statements: false, provenance: [false, false] }
const emptyPlanHistorySnapshot: { readonly picks?: [string, string]; readonly run?: undefined; readonly controls?: ComparisonControls; readonly failure?: string } = {}
const emptyPlanHistoryStore = { subscribe: () => () => {}, getSnapshot: () => emptyPlanHistorySnapshot }
const pageSize = 50
const sideNames = ['Left', 'Right'] as const
const inputLabels = ['Left Plan', 'Right Plan'] as const
const openedLabels = ['Left input details', 'Right input details'] as const
const pairingLabels: Record<ComparisonIndex['status'], string> = { paired: 'Paired', ambiguous: 'Ambiguous', 'left-only': 'Left plan only', 'right-only': 'Right plan only' }
const mark = (operator: ComparisonIndex['operators'][number]) => operator.status !== 'paired' ? pairingLabels[operator.status] : [operator.structural ? 'Structure changed' : operator.structureUnknown ? 'Parent relationship unavailable' : '', operator.propertiesChanged ? 'Properties changed' : operator.propertiesUnverified ? 'Property equality unverified (shortened fields)' : ''].filter(Boolean).join(' · ') || 'Paired'

/** Plan History owns the immutable inputs (or standalone `initialInputs` owns its own local run). While mounted, each frozen input keeps one preparation scope for as long as it is held, so a swap
 * (a new matching generation, `run.id`) reuses its parse, pending or finished, and its layouts. Replacing the inputs
 * or unmounting drops the scopes. Hiding detaches readers and releases cached models while in-flight parses settle. */
export default function PlanComparison({ initialInputs, active: selectedView = true, close, documentId, firstInputRef, onCloseFocusLost }: {
  initialInputs?: readonly [ComparisonInput, ComparisonInput]; active?: boolean; close(): void
  /** The comparison's own tab, when it has one. */
  documentId?: string
  /** Optional ref attached to the Left plan list so Plan History can move focus here when opening a comparison. */
  firstInputRef?: RefObject<HTMLSelectElement | null>
  /** Called when the Close comparison button unmounts while holding focus, so Plan History can move focus back. */
  onCloseFocusLost?: () => void
}) {
  const closeButtonRef = useFocusLost<HTMLButtonElement>(onCloseFocusLost)
  const container = useRef<HTMLElement>(null)
  const [hidden, setHidden] = useState(false)
  // Also release the pair when its owner document hides before the workbench unmounts the tab.
  useLayoutEffect(() => {
    const element = container.current!
    let page = element.ownerDocument
    const update = () => setHidden(page.hidden)
    const bind = () => {
      page.removeEventListener('visibilitychange', update)
      page = element.ownerDocument
      page.addEventListener('visibilitychange', update)
      update()
    }
    bind()
    const adoption = windows.onDidAdopt(bind)
    return () => { adoption.dispose(); page.removeEventListener('visibilitychange', update) }
  }, [])
  const active = selectedView && !hidden
  const { commands, retainedPlans, planHistory, documents, planPreparation, connections } = useWorkbench()
  const history = useServiceSnapshot(retainedPlans), docs = useServiceSnapshot(documents)
  const standalone = !!initialInputs
  const initialChoices = useMemo(() => initialInputs ? [
    { id: 'initial:0', label: initialInputs[0].label, detail: initialInputs[0].provenance },
    { id: 'initial:1', label: initialInputs[1].label, detail: initialInputs[1].provenance }
  ] : [], [initialInputs])
  const choices = useMemo(() => [...initialChoices, ...comparisonChoices(history.entries, docs.documents)], [initialChoices, history.entries, docs.documents])
  const serviceState = useServiceSnapshot(planHistory ?? emptyPlanHistoryStore)
  const [localPicks, setLocalPicks] = useState<[string, string]>(() => initialInputs ? ['initial:0', 'initial:1'] : ['', ''])
  const [localRun, setLocalRun] = useState<LocalRun | undefined>(() => {
    if (!initialInputs) return undefined
    const id = 'comparison:' + crypto.randomUUID()
    return { id, owner: id, navigation: new ComparisonNavigation(), inputs: [initialInputs[0], initialInputs[1]], scopes: [id + ':input:0', id + ':input:1'] }
  })
  const [localControls, setLocalControls] = useState<ComparisonControls>(defaultControls)
  const [localFailure, setLocalFailure] = useState<string>()
  const picks = standalone ? localPicks : (serviceState.picks ?? ['', ''])
  const run = standalone ? localRun : serviceState.run
  const controls = standalone ? localControls : serviceState.controls
  const failure = standalone ? localFailure : serviceState.failure
  const { seat, paused } = usePlanReservation(run?.id ?? '', run?.seat)
  const navigation = useMemo(() => run?.navigation ?? new ComparisonNavigation(), [run])
  const { lastSide, cameras: camerasRef, sides: sideViews } = navigation
  const [matched, setComparison] = useState<Comparison>()
  const comparison = active && !paused && matched?.runId === run?.id ? matched : undefined
  // React keeps the previous render's state. Once a pair is discarded, retire that last
  // reference as well, even if the user leaves the comparison hidden indefinitely.
  const hadMatch = useRef(false)
  const [, retire] = useReducer((value: number) => value + 1, 0)
  useLayoutEffect(() => {
    if (!matched && hadMatch.current) retire()
    hadMatch.current = !!matched
  }, [matched])
  const [captureError, setCaptureError] = useState('')
  const error = captureError || failure
  const { linked = true, details, pairing, statements = false, provenance = [false, false] } = controls ?? {}
  const [selected, setSelected] = useState<[string, string]>(['', ''])
  const [pairIndex, setPairIndex] = useState(0), [operatorIndex, setOperatorIndex] = useState(-1), [page, setPage] = useState(0)
  const linkedRef = useRef(linked)
  const leftViewer = useRef<PlanViewerHandle>(null)
  const rightViewer = useRef<PlanViewerHandle>(null)
  const viewerRefs = [leftViewer, rightViewer] as const
  linkedRef.current = linked
  /** Shows the other viewer what `side` shows. Only `side` stays fitted: a fitted statement is a place in its own plan. */
  const followCamera = (side: number, camera: PlanCamera) => {
    const { x, y, scale } = camera
    const followed = { x, y: camera.fitted === 'opening' ? camera.linkedY ?? y : y, scale }
    camerasRef.current[side] = camera
    camerasRef.current[1 - side] = followed
    viewerRefs[1 - side].current?.restoreCamera(followed)
  }
  const captureLocal = (id: string): ComparisonInput => {
    if (id === 'initial:0' && initialInputs) return initialInputs[0]
    if (id === 'initial:1' && initialInputs) return initialInputs[1]
    if (id.startsWith('snapshot:')) {
      const entry = history.entries.find(entry => 'snapshot:' + entry.id === id)
      if (entry) return snapshotInput(entry)
    } else if (id.startsWith('document:')) {
      const document = docs.documents.find(document => 'document:' + document.id === id), model = document && documents.getModel(document.id)
      if (document && model && !documents.isFilling(document.id)) return documentInput(document, model)
    }
    throw new Error('The selected input is unavailable or still loading. Select a retained snapshot or an open plan document.')
  }
  const configure = (patch: Partial<ComparisonControls>) => {
    if (standalone) setLocalControls(prev => ({ ...prev, ...patch }))
    else planHistory.configure(patch)
  }
  const pickSide = (index: number, value: string): boolean => {
    if (!standalone) return planHistory.pick(index, value)
    if (localPicks[index] === value || !choices.some(choice => choice.id === value)) return false
    setLocalPicks(index === 0 ? [value, localPicks[1]] : [localPicks[0], value])
    setLocalRun(undefined)
    setLocalFailure(undefined)
    return true
  }
  const swap = () => {
    if (!standalone) { planHistory.swap(); return }
    setLocalPicks([localPicks[1], localPicks[0]])
    setLocalFailure(undefined)
    setLocalRun(prev => prev && {
      id: 'comparison:' + crypto.randomUUID(), owner: prev.owner, navigation: new ComparisonNavigation(),
      inputs: [prev.inputs[1], prev.inputs[0]], scopes: [prev.scopes[1], prev.scopes[0]]
    })
  }
  const start = () => {
    try {
      if (!standalone) planHistory.compare()
      else {
        const id = 'comparison:' + crypto.randomUUID()
        const left = captureLocal(localPicks[0]), same = localPicks[0] === localPicks[1]
        const right = same ? left : captureLocal(localPicks[1])
        setLocalFailure(undefined)
        setLocalRun({ id, owner: id, navigation: new ComparisonNavigation(), inputs: [left, right], scopes: [id + ':input:0', id + (same ? ':input:0' : ':input:1')] })
      }
      setComparison(undefined); setCaptureError('')
    }
    catch (error) { setCaptureError(error instanceof Error ? error.message : 'The inputs could not be acquired.') }
  }
  const owner = run?.owner
  const localOwnerScopes = useRef<readonly [string, string] | undefined>(undefined)
  if (standalone) localOwnerScopes.current = localRun?.scopes
  // A hidden document drops its models but can rejoin submitted parses. Only the service knows
  // when the frozen inputs have been replaced or closed. Swapping keeps the same owner and scopes.
  useLayoutEffect(() => {
    const scopes = standalone ? localOwnerScopes.current : undefined
    return () => {
      if (standalone) {
        if (scopes) for (const scope of new Set(scopes)) planPreparation.close(scope)
      } else {
        const held = planHistory.getSnapshot().run
        if (held && held.owner === owner) for (const scope of held.scopes) planPreparation.evict(scope)
      }
    }
  }, [standalone, owner, planPreparation, planHistory])
  useLayoutEffect(() => {
    setSelected(navigation.selected); setPairIndex(0); setOperatorIndex(-1); setPage(0)
  }, [navigation])
  useLayoutEffect(() => {
    setComparison(undefined)
    seat.active = active
    if (!run || failure) return
    if (!active || paused) { for (const scope of run.scopes) planPreparation.evict(scope); return }
    const stop = new AbortController(), scopes = run.scopes
    let worker: Worker | undefined
    // Leaving a generation only detaches from the shared preparations; a failure also drops them so a retry starts clean.
    const detach = () => {
      stop.abort()
      seat.requested = false
      seat.release()
      if (worker) {
        worker.onmessage = worker.onerror = worker.onmessageerror = null
        worker.terminate()
      }
    }
    const fail = (message: string) => {
      if (stop.signal.aborted) return
      clearTimeout(timer); detach()
      if (standalone) {
        for (const scope of new Set(scopes)) planPreparation.close(scope)
        setLocalFailure(message)
      } else {
        planHistory.fail(run.id, message)
      }
    }
    const timer = setTimeout(() => fail('Comparison preparation exceeded 35 seconds. Choose inputs and compare again.'), 35_000)
    const parse = (xml: string) => window.varia.parsePlan(xml)
    const load = (side: number) => planPreparation.load(scopes[side], [run.inputs[side].source], parse, stop.signal)
    const left = load(0)
    void Promise.all([left, scopes[0] === scopes[1] ? left : load(1)]).then(([a, b]) => {
      if (stop.signal.aborted || !seat.reserve([a.statements], [b.statements])) return
      const label = (source: PreparedPlans, input: ComparisonInput) => ({ ...source,
        statements: source.statements.map(statement => ({ ...statement, captureLabel: input.provenance })) })
      const first = label(a, run.inputs[0])
      const prepared: [PreparedPlans, PreparedPlans] = [first, a === b ? first : label(b, run.inputs[1])]
      worker = new Worker(new URL('./comparison.worker.ts', import.meta.url), { type: 'module' })
      const failed = () => fail('The comparison worker could not match these plans. Choose inputs and compare again.')
      worker.onerror = failed; worker.onmessageerror = failed
      worker.onmessage = (event: MessageEvent<{ ok: boolean; pairs: ComparisonIndex[]; error?: string }>) => {
        worker?.terminate(); clearTimeout(timer)
        if (stop.signal.aborted || seat.isPaused()) return
        if (!event.data.ok) { fail(event.data.error || 'The plans could not be compared.'); return }
        const { pairs } = event.data
        const { statement, operator } = navigation
        const index = statement ? pairs.findIndex(pair => pair.left === statement[0] && pair.right === statement[1]) : -1
        const operators = pairs[index]?.operators ?? []
        setPairIndex(Math.max(0, index))
        setOperatorIndex(operator ? operators.findIndex(op => op.left === operator[0] && op.right === operator[1]) : -1)
        setPage(Math.min(navigation.page, Math.max(0, Math.ceil(operators.length / pageSize) - 1)))
        setComparison({ runId: run.id, prepared, pairs })
      }
      worker.postMessage({ left: prepared[0].statements, right: prepared[1].statements })
    }).catch(error => fail(error instanceof Error && error.message ? error.message : 'Comparison preparation failed.'))
    return () => { clearTimeout(timer); detach() }
  }, [run, active, standalone, planPreparation, planHistory, seat, paused, failure, navigation])
  const indexes = useMemo(() => comparison?.prepared.map(prepared => ({ statements: new Map(prepared.statements.map(s => [s.id, s])),
    nodes: new Map(prepared.statements.flatMap(s => s.nodes.map(node => [node.id, node] as const))) })), [comparison])
  const lookup = useMemo(() => {
    const result = [new Map<string, { statement: number; operator: number }>(), new Map<string, { statement: number; operator: number }>()]
    comparison?.pairs.forEach((pair, statement) => pair.operators.forEach((operator, index) => {
      if (operator.left) result[0].set(operator.left, { statement, operator: index })
      if (operator.right) result[1].set(operator.right, { statement, operator: index })
    }))
    return result
  }, [comparison])
  const marks = useMemo(() => {
    const result = [new Map<string, string>(), new Map<string, string>()]
    comparison?.pairs.forEach(pair => pair.operators.forEach(operator => {
      if (operator.left) result[0].set(operator.left, mark(operator))
      if (operator.right) result[1].set(operator.right, mark(operator))
    }))
    return result
  }, [comparison])
  const select = (side: number, id: string) => {
    lastSide.current = side
    const found = lookup[side].get(id)
    if (!found || !comparison) return
    setPairIndex(found.statement); setOperatorIndex(found.operator); setPage(Math.floor(found.operator / pageSize))
    const operator = comparison.pairs[found.statement].operators[found.operator]
    setSelected(previous => linked ? [operator.left ?? '', operator.right ?? ''] : side === 0 ? [id, previous[1]] : [previous[0], id])
  }
  const selectStatement = (index: number) => { setPairIndex(index); setOperatorIndex(-1); setPage(0); if (linked) setSelected(['', '']) }
  const pair = comparison?.pairs[pairIndex], operator = pair?.operators[operatorIndex]
  useLayoutEffect(() => {
    if (!comparison) return
    navigation.statement = pair && [pair.left, pair.right]
    navigation.operator = operator && [operator.left, operator.right]
    navigation.page = page
    navigation.selected = selected
  }, [navigation, comparison, pair, operator, page, selected])
  /** What a linked comparison opens on: the chosen pair's statement in both plans, which are seldom at the same height in each. A
   *  pair without operators, as of SET or DECLARE, gives way to the next one with some. */
  const openingTarget = (side: number) => {
    const pairs = comparison?.pairs ?? [], shown = [...pairs.slice(pairIndex), ...pairs.slice(0, pairIndex)].find(pair => pair.operators.length)
    const areas = [shown?.left, shown?.right].flatMap((id, side) => (id && viewerRefs[side].current?.statementArea(id)) || [])
    const roots = areas.flatMap(area => area.root ?? [])
    if (!areas.length) return undefined
    return roots.length ? { ...union(areas), root: roots[side] ?? roots[0], linkedRoot: roots.length > 1 ? roots[1 - side] : undefined } : union(areas)
  }
  /** While the views are as they opened, shows the pair chosen now. The one that is fitted leads, unless its Statement SQL hides its graph. */
  const openAgain = () => {
    const side = linkedRef.current ? camerasRef.current.findIndex(camera => camera?.fitted === 'opening') : -1
    if (side >= 0) viewerRefs[viewerRefs[side].current?.drawsGraph() ? side : 1 - side].current?.openAgain()
  }
  // A clicked operator is in view already, so only a pair chosen by itself moves the plans.
  useEffect(() => { if (!selected[0] && !selected[1]) openAgain() }, [comparison, linked, pair])
  const inputsId = useId()
  const unmatchedStatement = (side: number) => !!pair && !(side === 0 ? pair.left : pair.right)
  const counts = useMemo(() => {
    const operators = comparison?.pairs.flatMap(pair => pair.operators) ?? []
    const ambiguous = operators.filter(op => op.status === 'ambiguous').length, unmatched = operators.filter(op => op.status === 'left-only' || op.status === 'right-only').length
    const count = (n: number, noun: string) => n ? `${n} ${plural(n, noun)}` : ''
    return [
      count(comparison?.pairs.filter(pair => pair.status === 'paired').length ?? 0, 'paired statement'),
      count(operators.filter(op => op.status === 'paired').length, 'paired operator'),
      count(ambiguous, 'ambiguous operator'), count(unmatched, 'unmatched operator')
    ].filter(Boolean).join(' · ') || 'No matching statements'
  }, [comparison])
  return <section ref={container} className="plan-comparison" data-plan-comparison={documentId} aria-label="Plan comparison">
    <div className="comparison-controls">
      {sideNames.map((side, index) => <label key={side}>{side} Plan <select ref={index === 0 ? firstInputRef : undefined} className="ui-field" aria-label={inputLabels[index]} value={picks[index]} title={choices.find(choice => choice.id === picks[index])?.detail}
        aria-description={choices.find(choice => choice.id === picks[index])?.detail} onChange={event => {
        if (pickSide(index, event.target.value)) { setComparison(undefined); setCaptureError('') }
      }}>
        {!choices.some(choice => choice.id === picks[index]) && <option value={picks[index]} disabled>{picks[index] ? 'Input unavailable' : 'Choose a plan'}</option>}
        {choices.map(choice => <option key={choice.id} value={choice.id} title={choice.detail}>{choice.label}</option>)}
      </select></label>)}
      <button type="button" className="ui-button primary" onClick={start} disabled={!picks.every(pick => choices.some(choice => choice.id === pick))}>Compare Selected Plans</button>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => {
        swap(); setCaptureError(''); setComparison(undefined)
      }}>Swap Plans</button>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => { void commands.execute('file.open', undefined, 'toolbar') }} disabled={docs.busy}>Open Saved Plan…</button>
      <button ref={closeButtonRef} type="button" className="ui-button" data-control-variant="secondary" onClick={close}>Close Comparison</button>
      <label><input type="checkbox" checked={linked} onChange={event => {
        configure({ linked: event.target.checked })
        if (event.target.checked) {
          const side = lastSide.current, found = lookup[side].get(selected[side])
          const operator = found && comparison?.pairs[found.statement].operators[found.operator]
          setSelected([operator?.left ?? '', operator?.right ?? ''])
          const target = camerasRef.current[side] ?? viewerRefs[side].current?.getCamera()
          if (target) followCamera(side, target)
        }
      }} />Link selection, zoom and pan</label>
      <button type="button" className="ui-button" data-control-variant="secondary" aria-pressed={details} onClick={() => configure({ details: !details })}>Differences</button>
      <button type="button" className="ui-button" data-control-variant="secondary" aria-pressed={pairing} onClick={() => configure({ pairing: !pairing })}>Pairing List</button>
    </div>
    {!run && <EmptyState icon="execution-plan" title="No comparison yet" detail="Choose two plans to compare." />}
    {error && <p className="comparison-note" role="alert">{error}</p>}
    {run && <div className="comparison-provenance"><div className="comparison-inputs">
      {run.inputs.map((input, side) => <button key={side} type="button" className="comparison-input" aria-expanded={provenance[side]} aria-controls={provenance[side] ? `${inputsId}-${side}` : undefined}
        onClick={() => configure({ provenance: side === 0 ? [!provenance[0], provenance[1]] : [provenance[0], !provenance[1]] })}
        title={(unmatchedStatement(side) ? 'The selected statement has no counterpart in this plan. The plan remains available to inspect.\n' : '') + input.provenance}><Icon name={provenance[side] ? 'chevron-down' : 'chevron-right'} /><span>{sideNames[side]} · {unmatchedStatement(side) && 'No statement counterpart · '}{input.snapshot
      ? `${input.snapshot.captureType === 'actual' ? 'Actual' : input.snapshot.captureType === 'estimated' ? 'Estimated' : 'SQL-returned (unspecified)'} · ${input.snapshot.context.estimateMode ?? 'Mode unavailable'} · ${runStatusWords[input.snapshot.outcome.status]}${input.snapshot.partialExecution ? ' · Partial execution' : ''}`
      : input.document
        ? `${input.label} · revision ${input.document.revision}${input.document.dirty ? ' · Unsaved edits included' : ''}`
        : `${input.label} · ${input.provenance}`}</span></button>)}
      <div className="comparison-controls comparison-pair">
        {!paused && (comparison || !error) && <span className="comparison-counts" role="status" title={comparison && counts}>{comparison ? counts : 'Preparing comparison…'}</span>}
        {comparison && <label>Statement Pair <select className="ui-field" aria-label="Comparison Statement Pair" value={pairIndex} onChange={event => selectStatement(Number(event.target.value))}>
          {comparison.pairs.map((pair, index) => <option key={index} value={index}>{index + 1}. {pairingLabels[pair.status]} · {(indexes?.[0].statements.get(pair.left ?? '')?.text ?? indexes?.[1].statements.get(pair.right ?? '')?.text)?.slice(0, 72)}</option>)}
        </select></label>}
      </div>
    </div>
    {/* After the row, so no line moves when one opens and Tab leaves the row before it gets here. */}
    {provenance.some(Boolean) && <div className="comparison-inputs-opened">{run.inputs.map((input, side) => provenance[side] && <div key={side} id={`${inputsId}-${side}`} role="group" aria-label={openedLabels[side]}>
      <p>{input.provenance}</p>
      {input.snapshot && <dl><dt>Execution</dt><dd>{input.snapshot.context.executionId} · {runStatusWords[input.snapshot.outcome.status]}</dd><dt>Estimation mode</dt><dd>{input.snapshot.context.estimateMode ?? 'Unavailable'}</dd>
        <dt>Session</dt><dd>{input.snapshot.outcome.spid ?? 'Unavailable'} · {input.snapshot.outcome.login ?? 'Login unavailable'}</dd>
        <dt>Ended</dt><dd>{formatDateClock(input.snapshot.outcome.endedAt)} · {input.snapshot.outcome.elapsedMs === undefined ? 'Elapsed unavailable' : `${input.snapshot.outcome.elapsedMs} ms`}</dd>
        <dt>SQL context</dt><dd>{input.snapshot.context.sqlScope}, line {input.snapshot.context.startLine} · requested database {input.snapshot.context.database} · final database {input.snapshot.outcome.database ?? 'Unavailable'}</dd>
        <dt>Execution error</dt><dd>{input.snapshot.outcome.error ?? 'None reported'}</dd></dl>}
      <button type="button" aria-label={`Open Frozen XML (${sideNames[side]})`} onClick={() => {
        documents.openText({ name: `${sideNames[side]} comparison.sqlplan`, text: input.xml, kind: 'sqlplan' }); documents.focusActive()
      }}>Open Frozen XML</button>
      <p>{input.document ? 'Compare again to include later edits.' : 'Frozen comparison input. Capture outcome and XML completeness are independent. Diagnostic omissions and parser notices remain visible in each viewer.'}</p>
    </div>)}</div>}
    </div>}
    {run && paused && <div className="plan-paused">
      <EmptyState icon="execution-plan" title="Comparison paused to free memory"
        detail={<span role="status"><span className="visually-hidden">Comparison paused to free memory. Choose Load comparison to resume. </span>Loading both sides may pause another view.</span>}
        actions={[{ label: 'Load comparison', primary: true, run: () => {
          container.current?.querySelector<HTMLSelectElement>('select')?.focus()
          seat.load()
        } }]} />
    </div>}
    {comparison && run && <>
      {pairing && pair && <div className="comparison-pairing" role="region" aria-label="Operator pairing list">
        <div className="comparison-controls"><button type="button" className="ui-button" data-control-variant="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous Operators</button>
          <span>{pair.operators.length === 0 ? 'No operators' : pair.operators.length === 1 ? '1 entry' : `${page * pageSize + 1}–${Math.min((page + 1) * pageSize, pair.operators.length)} of ${pair.operators.length} entries`}</span>
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={(page + 1) * pageSize >= pair.operators.length} onClick={() => setPage(page + 1)}>Next Operators</button></div>
        {pair.operators.slice(page * pageSize, (page + 1) * pageSize).map((op, offset) => <button type="button" key={page * pageSize + offset} aria-pressed={operatorIndex === page * pageSize + offset}
          onClick={() => select(op.left ? 0 : 1, op.left ?? op.right!)}>{mark(op)} · L: {op.left ? indexes?.[0].nodes.get(op.left)?.physicalOp : 'Unmatched'} · R: {op.right ? indexes?.[1].nodes.get(op.right)?.physicalOp : 'Unmatched'} · {op.reason}</button>)}
      </div>}
      <div className="comparison-viewers">{sideNames.map((side, index) => {
        const snapshot = run.inputs[index].snapshot
        const sideConnectionId = snapshot ? resolvePlanSqlConnectionId(snapshot.context.connectionId, connections) : undefined
        const sideDatabase = snapshot ? (snapshot.outcome.database || snapshot.context.database || undefined) : undefined
        return <section key={side} aria-label={side + ' plan view'}>
        <PlanViewer key={run.id + side} controllerRef={viewerRefs[index]} sources={[run.inputs[index].source]} identity={run.id + ':' + side} scope={run.scopes[index]} visible={active} compact transient
          connectionId={sideConnectionId} database={sideDatabase}
          pairedView={sideViews[index]} prepared={comparison.prepared[index]} marks={marks[index]} navigation={{ selected: selected[index], camera: camerasRef.current[index], statement: linked ? (index === 0 ? pair?.left : pair?.right) ?? '' : undefined,
            openingTarget: linked ? () => openingTarget(index) : undefined, layoutChanged: openAgain,
            select: id => select(index, id), selectStatement: id => {
              lastSide.current = index
              const next = comparison.pairs.findIndex(pair => (index === 0 ? pair.left : pair.right) === id)
              if (next >= 0) { setPairIndex(next); setOperatorIndex(-1); setPage(0); setSelected(previous => linked ? ['', ''] : index === 0 ? ['', previous[1]] : [previous[0], '']) }
            }, cameraChanged: (camera, resized) => {
              camerasRef.current[index] = camera
              if (!resized) lastSide.current = index
              if (!linkedRef.current) return
              // Resized panes keep what is in their middle, unless one is fitted: that one alone is fitted again, and the other follows it.
              // A fitted plan behind its Statement SQL has no graph to fit, so the other pane goes by itself until it is back.
              const lead = resized ? camerasRef.current.findIndex((entry, side) => entry?.fitted !== undefined && viewerRefs[side].current?.drawsGraph()) : index
              if (lead >= 0) followCamera(lead, camerasRef.current[lead]!)
            } }} />
      </section>
      })}</div>
      {details && <ComparisonDetails statements={statements} toggleStatements={() => configure({ statements: !statements })}
        left={indexes?.[0].nodes.get(operator?.left ?? '')} right={indexes?.[1].nodes.get(operator?.right ?? '')}
        leftStatement={indexes?.[0].statements.get(pair?.left ?? '')} rightStatement={indexes?.[1].statements.get(pair?.right ?? '')}
        reason={operator && `${mark(operator)} · ${operator.reason}`} statementReason={pair?.reason} empty={!pair?.operators.length} />}
    </>}
  </section>
}
