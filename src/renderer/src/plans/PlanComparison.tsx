import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { SavedPlanView } from './preparation'
import { usePlanReservation } from './usePlanReservation'
import EmptyState from '../kit/EmptyState'
import { windows } from '../core/windows'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { comparisonChoices, snapshotInput, documentInput, type ComparisonInput } from './comparison-inputs'
import type { ComparisonIndex } from './comparison.worker'
import ComparisonDetails from './ComparisonDetails'
import PlanViewer, { type PlanViewerHandle } from './PlanViewer'
import { resolvePlanSqlConnectionId } from './missing-index-script'
import type { Camera } from './geometry'
import type { SourceStatement } from './sources'
import './comparison.css'

type Prepared = { statements: SourceStatement[]; notices: string[] }
interface Comparison { prepared: [Prepared, Prepared]; pairs: ComparisonIndex[] }
const pageSize = 50
const sideNames = ['Left', 'Right'] as const
const inputLabels = ['Left comparison input', 'Right comparison input'] as const
const mark = (operator: ComparisonIndex['operators'][number]) => operator.status !== 'paired' ? operator.status : [operator.structural ? 'Structure changed' : operator.structureUnknown ? 'Parent relationship unavailable' : '', operator.propertiesChanged ? 'Properties changed' : operator.propertiesUnverified ? 'Property equality unverified (shortened fields)' : ''].filter(Boolean).join(' · ') || 'Paired'

/** Owns exactly two immutable inputs. Each frozen input keeps one preparation scope for as long as it is held, so a swap
 * (a new matching generation, `run.id`) reuses its parse, pending or finished, and its layouts. Replacing the inputs
 * or unmounting drops the scopes. Hiding detaches readers and releases cached models while in-flight parses settle. */
export default function PlanComparison({ initialSnapshot, initialDocument, initialInputs, active: selectedView = true, close }: {
  initialSnapshot?: string; initialDocument?: string; initialInputs?: readonly [ComparisonInput, ComparisonInput]; active?: boolean; close(): void
}) {
  const container = useRef<HTMLElement>(null)
  const [hidden, setHidden] = useState(false)
  // A selected comparison in a minimized popout is not a visible owner of both graphs.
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
  const { retainedPlans, documents, planPreparation, files, connections } = useWorkbench()
  const history = useServiceSnapshot(retainedPlans), docs = useServiceSnapshot(documents)
  const initialChoices = useMemo(() => initialInputs ? [
    { id: 'initial:0', label: initialInputs[0].label, detail: initialInputs[0].provenance },
    { id: 'initial:1', label: initialInputs[1].label, detail: initialInputs[1].provenance }
  ] : [], [initialInputs])
  const choices = useMemo(() => [...initialChoices, ...comparisonChoices(history.entries, docs.documents)], [initialChoices, history.entries, docs.documents])
  const initial = initialInputs ? 'initial:0' : initialSnapshot ? 'snapshot:' + initialSnapshot : initialDocument ? 'document:' + initialDocument : choices[0]?.id ?? ''
  const [picks, setPicks] = useState<[string, string]>(() =>
    initialInputs ? ['initial:0', 'initial:1'] : [initial, choices.find(choice => choice.id !== initial)?.id ?? initial]
  )
  const [run, setRun] = useState<{ id: string; owner: string; inputs: [ComparisonInput, ComparisonInput]; scopes: [string, string] } | undefined>(() => {
    if (!initialInputs) return undefined
    const id = 'comparison:' + crypto.randomUUID()
    return { id, owner: id, inputs: [initialInputs[0], initialInputs[1]], scopes: [id + ':input:0', id + ':input:1'] }
  })
  const { seat, paused } = usePlanReservation(run?.id ?? '')
  const sideViews = useMemo(() => sideNames.map(() => ({ current: undefined as SavedPlanView | undefined })), [run])
  const [matched, setComparison] = useState<Comparison>()
  const comparison = active && !paused ? matched : undefined
  // React keeps the previous render's state. Once a pair is discarded, retire that last
  // reference as well, even if the user leaves the comparison hidden indefinitely.
  const hadMatch = useRef(false)
  const [, retire] = useReducer((value: number) => value + 1, 0)
  useLayoutEffect(() => {
    if (!matched && hadMatch.current) retire()
    hadMatch.current = !!matched
  }, [matched])
  const [error, setError] = useState('')
  const [linked, setLinked] = useState(true)
  const [selected, setSelected] = useState<[string, string]>(['', ''])
  const [pairIndex, setPairIndex] = useState(0), [operatorIndex, setOperatorIndex] = useState(-1), [page, setPage] = useState(0)
  const [details, setDetails] = useState(false), [pairing, setPairing] = useState(false)
  const linkedRef = useRef(linked)
  const lastSide = useRef(0)
  const camerasRef = useRef<[Camera | undefined, Camera | undefined]>([undefined, undefined])
  const leftViewer = useRef<PlanViewerHandle>(null)
  const rightViewer = useRef<PlanViewerHandle>(null)
  const viewerRefs = [leftViewer, rightViewer] as const
  linkedRef.current = linked
  const capture = (id: string): ComparisonInput => {
    if (id === 'initial:0' && initialInputs) return initialInputs[0]
    if (id === 'initial:1' && initialInputs) return initialInputs[1]
    if (id.startsWith('snapshot:')) {
      const entry = history.entries.find(entry => 'snapshot:' + entry.id === id)
      if (entry) return snapshotInput(entry)
    } else {
      const document = docs.documents.find(document => 'document:' + document.id === id), model = document && documents.getModel(document.id)
      if (document && model && !documents.isFilling(document.id)) return documentInput(document, model)
    }
    throw new Error('The selected input is unavailable or still loading. Select a retained snapshot or an open plan document.')
  }
  const start = () => {
    setComparison(undefined); setError('')
    try {
      const id = 'comparison:' + crypto.randomUUID()
      const left = capture(picks[0]), same = picks[0] === picks[1]
      setRun({ id, owner: id, inputs: [left, same ? left : capture(picks[1])], scopes: [id + ':input:0', id + (same ? ':input:0' : ':input:1')] })
    }
    catch (error) { setRun(undefined); setError(error instanceof Error ? error.message : 'The inputs could not be acquired.') }
  }
  const owner = run?.owner
  useEffect(() => {
    if (!owner) return
    return () => { for (const side of [0, 1]) planPreparation.close(`${owner}:input:${side}`) }
  }, [owner, planPreparation])
  useLayoutEffect(() => {
    setSelected(['', '']); camerasRef.current = [undefined, undefined]; setPairIndex(0); setOperatorIndex(-1); setPage(0)
  }, [run])
  useLayoutEffect(() => {
    setComparison(undefined)
    seat.active = active
    if (!run) return
    if (!active || paused) { for (const scope of run.scopes) planPreparation.evict(scope); return }
    setError('')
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
    const release = () => { detach(); for (const scope of scopes) planPreparation.close(scope) }
    const timer = setTimeout(() => { release(); setError('Comparison preparation exceeded 35 seconds. Choose inputs and compare again.') }, 35_000)
    const parse = (xml: string) => window.varia.parsePlan(xml)
    const load = (side: number) => planPreparation.load(scopes[side], [run.inputs[side].source], parse, stop.signal)
    const left = load(0)
    void Promise.all([left, scopes[0] === scopes[1] ? left : load(1)]).then(([a, b]) => {
      if (stop.signal.aborted || !seat.reserve([a.statements], [b.statements])) return
      const label = (source: Prepared, input: ComparisonInput) => ({ ...source,
        statements: source.statements.map(statement => ({ ...statement, captureLabel: input.provenance })) })
      const first = label(a, run.inputs[0])
      const prepared: [Prepared, Prepared] = [first, a === b ? first : label(b, run.inputs[1])]
      worker = new Worker(new URL('./comparison.worker.ts', import.meta.url), { type: 'module' })
      const failed = () => { if (!stop.signal.aborted) { clearTimeout(timer); release(); setError('The comparison worker could not match these plans. Choose inputs and compare again.') } }
      worker.onerror = failed; worker.onmessageerror = failed
      worker.onmessage = (event: MessageEvent<{ ok: boolean; pairs: ComparisonIndex[]; error?: string }>) => {
        worker?.terminate(); clearTimeout(timer)
        if (stop.signal.aborted || seat.isPaused()) return
        if (event.data.ok) setComparison({ prepared, pairs: event.data.pairs })
        else { release(); setError(event.data.error ?? 'The plans could not be compared.') }
      }
      worker.postMessage({ left: prepared[0].statements, right: prepared[1].statements })
    }).catch(error => { if (!stop.signal.aborted) { clearTimeout(timer); release(); setError(error instanceof Error ? error.message : 'Comparison preparation failed.') } })
    return () => { clearTimeout(timer); detach() }
  }, [run, active, planPreparation, seat, paused])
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
  const counts = useMemo(() => {
    const operators = comparison?.pairs.flatMap(pair => pair.operators) ?? []
    return `${comparison?.pairs.filter(pair => pair.status === 'paired').length ?? 0} paired statements · ${operators.filter(op => op.status === 'paired').length} paired operators · ${operators.filter(op => op.status === 'ambiguous').length} ambiguous entries · ${operators.filter(op => op.status === 'left-only' || op.status === 'right-only').length} unmatched entries`
  }, [comparison])
  return <section ref={container} className="plan-comparison" aria-label="Plan comparison">
    <div className="comparison-controls">
      {sideNames.map((side, index) => <label key={side}>{side} plan <select aria-label={inputLabels[index]} value={picks[index]} title={choices.find(choice => choice.id === picks[index])?.detail}
        aria-description={choices.find(choice => choice.id === picks[index])?.detail} onChange={event => {
        setRun(undefined); setComparison(undefined); setError(''); setPicks(previous => index === 0 ? [event.target.value, previous[1]] : [previous[0], event.target.value])
      }}>
        {!choices.some(choice => choice.id === picks[index]) && <option value={picks[index]}>Input unavailable</option>}
        {choices.map(choice => <option key={choice.id} value={choice.id} title={choice.detail}>{choice.label}</option>)}
      </select></label>)}
      <button type="button" onClick={start} disabled={!picks.every(pick => choices.some(choice => choice.id === pick))}>Compare selected plans</button>
      <button type="button" onClick={() => {
        setPicks([picks[1], picks[0]]); setError(''); setComparison(undefined)
        if (run) setRun({ id: 'comparison:' + crypto.randomUUID(), owner: run.owner, inputs: [run.inputs[1], run.inputs[0]], scopes: [run.scopes[1], run.scopes[0]] })
      }}>Swap plans</button>
      <button type="button" onClick={() => { void files.open() }} disabled={docs.busy}>Open saved plan…</button>
      <button type="button" onClick={close}>Close comparison</button>
      <label><input type="checkbox" checked={linked} onChange={event => {
        setLinked(event.target.checked)
        if (event.target.checked) {
          const side = lastSide.current, found = lookup[side].get(selected[side])
          const operator = found && comparison?.pairs[found.statement].operators[found.operator]
          setSelected([operator?.left ?? '', operator?.right ?? ''])
          const target = camerasRef.current[side] ?? viewerRefs[side].current?.getCamera()
          if (target) {
            camerasRef.current = [target, target]
            viewerRefs[1 - side].current?.restoreCamera(target)
          }
        }
      }} />Link selection, zoom and pan</label>
      <button type="button" aria-pressed={details} onClick={() => setDetails(!details)}>Differences</button>
      <button type="button" aria-pressed={pairing} onClick={() => setPairing(!pairing)}>Pairing list</button>
    </div>
    {!run && <p className="comparison-note">Choose two retained snapshots or open .sqlplan documents. Compare freezes the current XML, including unsaved edits. Later edits, saves, source closure and history removal do not alter these inputs. Compare again to use new contents. Saved XML has no retained capture provenance.</p>}
    {error && <p className="comparison-note" role="alert">{error}</p>}
    {run && <div className="comparison-provenance">{run.inputs.map((input, side) => <details key={side}><summary title={input.provenance}>{sideNames[side]} · {input.snapshot
      ? `${input.snapshot.captureType === 'actual' ? 'Actual' : input.snapshot.captureType === 'estimated' ? 'Estimated' : 'SQL-returned (unspecified)'} · ${input.snapshot.context.estimateMode ?? 'Mode unavailable'} · ${input.snapshot.outcome.status}${input.snapshot.partialExecution ? ' · Partial execution' : ''}`
      : input.document
        ? `${input.label} · revision ${input.document.revision} · Capture provenance unavailable`
        : `${input.label} · ${input.provenance}`}</summary>
      <p>{input.provenance}</p>
      {input.snapshot && <dl><dt>Execution</dt><dd>{input.snapshot.context.executionId} · {input.snapshot.outcome.status}</dd><dt>Estimation mode</dt><dd>{input.snapshot.context.estimateMode ?? 'Unavailable'}</dd>
        <dt>Session</dt><dd>{input.snapshot.outcome.spid ?? 'Unavailable'} · {input.snapshot.outcome.login ?? 'Login unavailable'}</dd>
        <dt>Ended</dt><dd>{new Date(input.snapshot.outcome.endedAt).toLocaleString()} · {input.snapshot.outcome.elapsedMs === undefined ? 'Elapsed unavailable' : `${input.snapshot.outcome.elapsedMs} ms`}</dd>
        <dt>SQL context</dt><dd>{input.snapshot.context.sqlScope}, line {input.snapshot.context.startLine} · requested database {input.snapshot.context.database} · final database {input.snapshot.outcome.database ?? 'Unavailable'}</dd>
        <dt>Execution error</dt><dd>{input.snapshot.outcome.error ?? 'None reported'}</dd></dl>}
      <button type="button" aria-label={`Open ${sideNames[side].toLowerCase()} comparison XML`} onClick={() => {
        documents.openText({ name: `${sideNames[side]} comparison.sqlplan`, text: input.xml, kind: 'sqlplan' }); documents.focusActive()
      }}>Open frozen XML</button>
      <p>Frozen comparison input. Capture outcome and XML completeness are independent. Diagnostic omissions and parser notices remain visible in each viewer.</p>
    </details>)}</div>}
    {run && paused && <div className="plan-paused">
      <EmptyState icon="execution-plan" title="Comparison paused to free memory"
        detail={<span role="status"><span className="visually-hidden">Comparison paused to free memory. Choose Load comparison to resume. </span>Loading both sides may pause another view.</span>}
        actions={[{ label: 'Load comparison', primary: true, run: () => {
          container.current?.querySelector<HTMLSelectElement>('select')?.focus({ preventScroll: true })
          seat.load()
        } }]} />
    </div>}
    {run && !paused && !comparison && !error && <p className="comparison-note" role="status">Preparing comparison…</p>}
    {comparison && run && <>
      <div className="comparison-controls"><span role="status">{counts}</span>
        <label>Statement pair <select aria-label="Comparison statement pair" value={pairIndex} onChange={event => selectStatement(Number(event.target.value))}>
          {comparison.pairs.map((pair, index) => <option key={index} value={index}>{index + 1}. {pair.status} · {(indexes?.[0].statements.get(pair.left ?? '')?.text ?? indexes?.[1].statements.get(pair.right ?? '')?.text)?.slice(0, 72)}</option>)}
        </select></label>
      </div>
      {pairing && pair && <div className="comparison-pairing" role="region" aria-label="Operator pairing list">
        <div className="comparison-controls"><button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous operators</button>
          <span>{pair.operators.length ? page * pageSize + 1 : 0}–{Math.min((page + 1) * pageSize, pair.operators.length)} of {pair.operators.length} entries</span>
          <button type="button" disabled={(page + 1) * pageSize >= pair.operators.length} onClick={() => setPage(page + 1)}>Next operators</button></div>
        {pair.operators.slice(page * pageSize, (page + 1) * pageSize).map((op, offset) => <button type="button" key={page * pageSize + offset} aria-pressed={operatorIndex === page * pageSize + offset}
          onClick={() => select(op.left ? 0 : 1, op.left ?? op.right!)}>{mark(op)} · L: {op.left ? indexes?.[0].nodes.get(op.left)?.physicalOp : 'Unmatched'} · R: {op.right ? indexes?.[1].nodes.get(op.right)?.physicalOp : 'Unmatched'} · {op.reason}</button>)}
      </div>}
      <div className="comparison-viewers">{sideNames.map((side, index) => {
        const snapshot = run.inputs[index].snapshot
        const sideConnectionId = snapshot ? resolvePlanSqlConnectionId(snapshot.context.connectionId, connections) : undefined
        const sideDatabase = snapshot ? (snapshot.outcome.database || snapshot.context.database || undefined) : undefined
        return <section key={side} aria-label={side + ' plan view'}>
        <div className="comparison-side-note">{side} · {(index === 0 ? pair?.left : pair?.right) ? 'Statement in selected pair' : 'No statement counterpart; the input remains available to inspect'}</div>
        <PlanViewer key={run.id + side} controllerRef={viewerRefs[index]} sources={[run.inputs[index].source]} identity={run.id + ':' + side} scope={run.scopes[index]} visible={active} compact transient
          connectionId={sideConnectionId} database={sideDatabase}
          pairedView={sideViews[index]} prepared={comparison.prepared[index]} marks={marks[index]} navigation={{ selected: selected[index], camera: camerasRef.current[index], statement: linked ? (index === 0 ? pair?.left : pair?.right) ?? '' : undefined,
            select: id => select(index, id), selectStatement: id => {
              lastSide.current = index
              const next = comparison.pairs.findIndex(pair => (index === 0 ? pair.left : pair.right) === id)
              if (next >= 0) { setPairIndex(next); setOperatorIndex(-1); setPage(0); setSelected(previous => linked ? ['', ''] : index === 0 ? ['', previous[1]] : [previous[0], '']) }
            }, cameraChanged: camera => {
              lastSide.current = index
              camerasRef.current[index] = camera
              if (linkedRef.current) {
                camerasRef.current[1 - index] = camera
                viewerRefs[1 - index].current?.restoreCamera(camera)
              }
            } }} />
      </section>
      })}</div>
      {details && <ComparisonDetails left={indexes?.[0].nodes.get(operator?.left ?? '')} right={indexes?.[1].nodes.get(operator?.right ?? '')}
        leftStatement={indexes?.[0].statements.get(pair?.left ?? '')} rightStatement={indexes?.[1].statements.get(pair?.right ?? '')}
        reason={operator ? `${mark(operator)} · ${operator.reason}` : pair?.reason} />}
    </>}
  </section>
}
