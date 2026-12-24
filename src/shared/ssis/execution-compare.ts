// Pure comparison engine for two SSISDB executions (QOL-22): summary header, Parameters & Overrides Diff
// (strictly redacting sensitive = 1 parameter values), Task Duration Delta Table & Bars, Data Flow Row-Count Deltas,
// and Markdown summary formatting. Erasable TypeScript (no enums), shared by renderer views and tests.
import { parameterObjectTypes, runCountTypes, succeededStatus } from './catalog.ts'
import { durationText, executionRunning, executionSeconds, statusLabel, statusTone } from './execution.ts'
import { containsSecretToken, isSensitiveOverrideName } from './presets.ts'
import type {
  SsisExecutionDataFlow,
  SsisExecutionModel,
  SsisExecutionOverview,
  SsisExecutionParameter,
  SsisExecutionTask,
  SsisPackageRun
} from './schema.ts'

/** Canonical parameter value source classification (honest labels backed by `catalog.execution_parameter_values`). */
export type ParameterSourceKind = 'Default' | 'Configured' | 'Set for this run'

export type CompareChangeKind = 'changed' | 'unchanged' | 'added' | 'removed'
export type TaskOutcome = 'succeeded' | 'failed' | 'running' | 'notRun' | 'missing'
export type TaskDeltaClassification = 'regression' | 'improvement' | 'unchanged' | 'added' | 'removed'
/** How a duration compares; `unknown` where it is not judged. */
export type DurationDirection = 'regression' | 'improvement' | 'same' | 'unknown'
export type TaskCompareSort = 'absDelta' | 'executionOrder' | 'regressionFirst' | 'name'
export type DataFlowDeltaKind = 'increased' | 'decreased' | 'unchanged' | 'added' | 'removed'

/** Minimum absolute (ms) and relative (%) change required to flag a duration regression or improvement (avoids ms jitter). */
export const DURATION_DELTA_MIN_MS = 100
export const DURATION_DELTA_MIN_PERCENT = 5
export const DURATION_DELTA_ZERO_BASELINE_MIN_MS = 500

/** Strict non-sensitive labels for `sensitive = 1` parameters (NEVER displays plaintext values). */
export const SENSITIVE_SOURCE_CHANGED_LABEL = 'Sensitive · source changed' as const
export const SENSITIVE_SOURCE_UNCHANGED_LABEL = 'Sensitive · source unchanged' as const

export interface ExecutionSideSummary {
  readonly id: number
  readonly status: number
  readonly statusLabel: string
  readonly statusTone: 'error' | 'warning' | 'muted' | undefined
  readonly running: boolean
  readonly folder: string
  readonly project: string
  readonly package: string
  readonly environment?: string
  readonly server?: string
  readonly machine?: string
  readonly caller: string
  readonly executedAs: string
  readonly started?: string
  readonly ended?: string
  readonly durationMs?: number
  readonly durationText: string
  readonly errors: number
  readonly warnings: number
  readonly totalRows: number
}

export interface ExecutionCompareHeader {
  readonly left: ExecutionSideSummary
  readonly right: ExecutionSideSummary
  readonly samePackage: boolean
  readonly environmentChanged: boolean
  readonly statusChanged: boolean
  readonly durationDeltaMs?: number
  readonly durationDeltaPercent?: number
  readonly durationDeltaText: string
  /** Slower or faster, only between two runs that finished: a failed run's short time is no improvement. */
  readonly durationDirection: DurationDirection
  readonly errorDelta: number
  readonly warningDelta: number
  readonly rowDelta: number
  readonly rowDeltaPercent?: number
}

export interface ParameterCompareRow {
  readonly key: string
  readonly objectType: number
  readonly scope: string
  readonly name: string
  readonly dataType: string
  readonly required: boolean
  readonly sensitive: boolean
  readonly protectionChanged?: boolean
  readonly leftSource?: ParameterSourceKind
  readonly rightSource?: ParameterSourceKind
  readonly leftSourceDetail?: string
  readonly rightSourceDetail?: string
  /** Strictly `undefined` whenever `sensitive === true`. */
  readonly leftValue?: string
  /** Strictly `undefined` whenever `sensitive === true`. */
  readonly rightValue?: string
  /** For `sensitive === true`, strictly `SENSITIVE_SOURCE_CHANGED_LABEL` or `SENSITIVE_SOURCE_UNCHANGED_LABEL`. */
  readonly sensitiveStatusLabel?: typeof SENSITIVE_SOURCE_CHANGED_LABEL | typeof SENSITIVE_SOURCE_UNCHANGED_LABEL
  readonly sourceChanged: boolean
  readonly valueChanged: boolean
  readonly status: CompareChangeKind
}

export interface TaskCompareRow {
  readonly key: string
  readonly name: string
  readonly path: string
  readonly depth: number
  readonly executableId?: string
  readonly leftDurationMs?: number
  readonly rightDurationMs?: number
  readonly deltaMs?: number
  readonly deltaPercent?: number
  readonly deltaText: string
  readonly leftRuns: number
  readonly rightRuns: number
  readonly leftStatus: TaskOutcome
  readonly rightStatus: TaskOutcome
  readonly statusChanged: boolean
  readonly classification: TaskDeltaClassification
  /** Slower or faster, only where the task finished on both sides. */
  readonly durationDirection: DurationDirection
  readonly leftOrder: number
  readonly rightOrder: number
}

export interface DataFlowCompareRow {
  readonly key: string
  readonly task: string
  readonly path: string
  readonly sourceComponent: string
  readonly destinationComponent: string
  readonly leftRows?: number
  readonly rightRows?: number
  readonly leftBuffers?: number
  readonly rightBuffers?: number
  readonly deltaRows: number
  readonly deltaPercent?: number
  readonly deltaText: string
  readonly status: DataFlowDeltaKind
}

export interface SsisExecutionComparison {
  readonly header: ExecutionCompareHeader
  readonly parameters: readonly ParameterCompareRow[]
  readonly changedParameterCount: number
  readonly sensitiveParameterCount: number
  readonly tasks: readonly TaskCompareRow[]
  readonly leftTasksTruncated: boolean
  readonly rightTasksTruncated: boolean
  readonly tasksTruncated: boolean
  readonly maxTaskDurationMs: number
  readonly regressionTaskCount: number
  readonly failedTaskCount: number
  readonly slowerTaskCount: number
  readonly improvementTaskCount: number
  readonly fasterTaskCount: number
  readonly dataFlows: readonly DataFlowCompareRow[]
  readonly changedDataFlowCount: number
}

const completedStatus = 9
const failedStatus = 4
/** Whether a run did all its work, so its duration can be judged. */
const runFinished = (status: number): boolean => status === succeededStatus || status === completedStatus

/**
 * Classifies a signed duration delta using both a relative threshold (>= 5%) and an absolute floor (>= 100 ms),
 * preventing sub-100 ms jitter (e.g. 10 -> 11 ms or 1 -> 2 ms) from firing as a regression or improvement.
 */
export function classifyDurationDelta(
  deltaMs: number | undefined,
  deltaPercent: number | undefined
): DurationDirection {
  if (deltaMs === undefined || !Number.isFinite(deltaMs)) return 'unknown'
  if (deltaPercent !== undefined && Number.isFinite(deltaPercent)) {
    if (deltaMs >= DURATION_DELTA_MIN_MS && deltaPercent >= DURATION_DELTA_MIN_PERCENT) return 'regression'
    if (deltaMs <= -DURATION_DELTA_MIN_MS && deltaPercent <= -DURATION_DELTA_MIN_PERCENT) return 'improvement'
    return 'same'
  }
  if (deltaMs >= DURATION_DELTA_ZERO_BASELINE_MIN_MS) return 'regression'
  if (deltaMs <= -DURATION_DELTA_ZERO_BASELINE_MIN_MS) return 'improvement'
  return 'same'
}

function parseIsoMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

/** Exact execution duration in milliseconds (preserving sub-second catalog precision when timestamps carry it). */
export function executionDurationMs(overview: SsisExecutionOverview): number | undefined {
  const start = parseIsoMs(overview.started)
  const endIso = overview.ended ?? (executionRunning(overview.status) ? overview.now : undefined)
  const end = parseIsoMs(endIso)
  if (start !== undefined && end !== undefined && end >= start) return end - start
  const sec = executionSeconds(overview)
  return sec === undefined ? undefined : sec * 1000
}

/** A duration as the other execution pages write it ("00:03:08"), with tenths under ten seconds ("00:00:00.4"), where a
 *  whole second would hide what the comparison is about. */
export function formatCompareDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—'
  const tenths = Math.max(0, Math.round(ms / 100))
  return tenths < 100 && tenths % 10 ? `${durationText(Math.floor(tenths / 10))}.${tenths % 10}` : durationText(Math.round(tenths / 10))
}

/** Signed duration delta string ("+00:00:14 / +38%", "−00:00:03.1 / −12%", "00:00:00"). */
export function formatSignedDurationDelta(deltaMs: number | undefined, deltaPercent: number | undefined): string {
  if (deltaMs === undefined || !Number.isFinite(deltaMs)) return '—'
  const text = formatCompareDuration(Math.abs(deltaMs))
  if (Math.round(Math.abs(deltaMs) / 100) === 0) return text
  const span = `${deltaMs > 0 ? '+' : '−'}${text}`
  if (deltaPercent === undefined || !Number.isFinite(deltaPercent)) return span
  const pct = Math.round(deltaPercent)
  const pctSign = pct > 0 ? '+' : pct < 0 ? '−' : ''
  return `${span} / ${pctSign}${Math.abs(pct)}%`
}

/** Signed integer row delta ("+12,400 (+8.5%)", "−500 (−2.0%)", "0"). */
export function formatSignedRowDelta(deltaRows: number, deltaPercent: number | undefined): string {
  if (deltaRows === 0) return '0'
  const sign = deltaRows > 0 ? '+' : '−'
  const base = `${sign}${Math.abs(deltaRows).toLocaleString('en-US')}`
  if (deltaPercent === undefined || !Number.isFinite(deltaPercent)) return base
  const rounded = Number(Math.abs(deltaPercent).toFixed(1))
  return `${base} (${sign}${rounded}%)`
}

function environmentLabel(overview: SsisExecutionOverview): string | undefined {
  if (!overview.environment) return undefined
  return overview.environmentFolder ? `${overview.environmentFolder}\\${overview.environment}` : overview.environment
}

function countByTypes(model: SsisExecutionModel, types: readonly number[]): number {
  let total = 0
  for (const item of model.counts) {
    if (types.includes(item.type)) total += item.count
  }
  return total
}

function summarizeSide(model: SsisExecutionModel): ExecutionSideSummary {
  const { overview } = model
  const durationMs = executionDurationMs(overview)
  const totalRows = (model.dataFlows ?? []).reduce((sum, flow) => sum + flow.rowsSent, 0)
  return {
    id: overview.id,
    status: overview.status,
    statusLabel: statusLabel(overview.status),
    statusTone: statusTone(overview.status),
    running: executionRunning(overview.status),
    folder: overview.folder,
    project: overview.project,
    package: overview.package,
    ...(environmentLabel(overview) ? { environment: environmentLabel(overview) } : {}),
    ...(overview.server ? { server: overview.server } : {}),
    ...(overview.machine ? { machine: overview.machine } : {}),
    caller: overview.caller,
    executedAs: overview.executedAs,
    ...(overview.started ? { started: overview.started } : {}),
    ...(overview.ended ? { ended: overview.ended } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    durationText: durationMs !== undefined ? durationText(Math.round(durationMs / 1000)) : '—',
    errors: countByTypes(model, runCountTypes.errors),
    warnings: countByTypes(model, runCountTypes.warnings),
    totalRows
  }
}

/** Classifies where an execution parameter's value came from using the exact flags `catalog.execution_parameter_values` records. */
export function classifyParameterSource(
  param: SsisExecutionParameter
): { readonly kind: ParameterSourceKind; readonly detail: string; readonly key: string } {
  if (param.runtimeOverride) {
    return { kind: 'Set for this run', detail: 'Set for this run', key: 'runtimeOverride' }
  }
  if (param.valueSet) {
    return { kind: 'Configured', detail: 'Configured', key: 'configured' }
  }
  return { kind: 'Default', detail: 'Default', key: 'default' }
}

function parameterScopeLabel(objectType: number): string {
  return parameterObjectTypes.find(type => type.code === objectType)?.label ?? `Type ${objectType}`
}

/**
 * Compares execution parameters across two runs.
 * SECURITY INVARIANT: Whenever `left.sensitive` or `right.sensitive` is true, plaintext `value` is NEVER read,
 * compared, copied, or returned. Only source metadata is compared and rendered strictly as
 * `Sensitive · source changed` or `Sensitive · source unchanged`.
 */
export function compareExecutionParameters(
  leftModel: Pick<SsisExecutionModel, 'overview' | 'parameters'>,
  rightModel: Pick<SsisExecutionModel, 'overview' | 'parameters'>
): readonly ParameterCompareRow[] {
  const mapKey = (p: SsisExecutionParameter) => `${p.objectType}:${p.name.trim().toLowerCase()}`
  const leftMap = new Map<string, SsisExecutionParameter>()
  const rightMap = new Map<string, SsisExecutionParameter>()
  const orderedKeys: string[] = []
  const seen = new Set<string>()

  for (const p of leftModel.parameters) {
    const k = mapKey(p)
    leftMap.set(k, p)
    if (!seen.has(k)) { seen.add(k); orderedKeys.push(k) }
  }
  for (const p of rightModel.parameters) {
    const k = mapKey(p)
    rightMap.set(k, p)
    if (!seen.has(k)) { seen.add(k); orderedKeys.push(k) }
  }

  const rows: ParameterCompareRow[] = []
  for (const key of orderedKeys) {
    const left = leftMap.get(key)
    const right = rightMap.get(key)
    const sample = right ?? left!
    const rawSensitive = Boolean(left?.sensitive || right?.sensitive)
    const protectionChanged = Boolean(left && right && left.sensitive !== right.sensitive)
    const sensitive = rawSensitive
      || isSensitiveOverrideName(sample.name)
      || containsSecretToken(left?.value ?? '')
      || containsSecretToken(right?.value ?? '')
    const leftSrc = left ? classifyParameterSource(left) : undefined
    const rightSrc = right ? classifyParameterSource(right) : undefined
    const rawSourceChanged = (leftSrc?.key ?? '') !== (rightSrc?.key ?? '')

    if (sensitive) {
      // Strictly never read, carry, or expose `left?.value` or `right?.value` for sensitive/secret-bearing parameters.
      const effectiveSourceChanged = rawSourceChanged || protectionChanged || !left || !right
      const status: CompareChangeKind = !left ? 'added' : !right ? 'removed' : effectiveSourceChanged ? 'changed' : 'unchanged'
      const sensitiveStatusLabel = effectiveSourceChanged
        ? SENSITIVE_SOURCE_CHANGED_LABEL
        : SENSITIVE_SOURCE_UNCHANGED_LABEL
      rows.push({
        key,
        objectType: sample.objectType,
        scope: parameterScopeLabel(sample.objectType),
        name: sample.name,
        dataType: sample.dataType,
        required: Boolean(left?.required || right?.required),
        sensitive: true,
        ...(protectionChanged ? { protectionChanged: true } : {}),
        ...(leftSrc ? { leftSource: leftSrc.kind, leftSourceDetail: leftSrc.detail } : {}),
        ...(rightSrc ? { rightSource: rightSrc.kind, rightSourceDetail: rightSrc.detail } : {}),
        sensitiveStatusLabel,
        sourceChanged: effectiveSourceChanged,
        valueChanged: false,
        status
      })
      continue
    }

    const leftVal = left?.value
    const rightVal = right?.value
    const valueChanged = (leftVal ?? '') !== (rightVal ?? '') || (leftVal === undefined) !== (rightVal === undefined)
    const sourceChanged = rawSourceChanged
    const status: CompareChangeKind = !left
      ? 'added'
      : !right
        ? 'removed'
        : (valueChanged || sourceChanged)
          ? 'changed'
          : 'unchanged'

    rows.push({
      key,
      objectType: sample.objectType,
      scope: parameterScopeLabel(sample.objectType),
      name: sample.name,
      dataType: sample.dataType,
      required: Boolean(left?.required || right?.required),
      sensitive: false,
      ...(leftSrc ? { leftSource: leftSrc.kind, leftSourceDetail: leftSrc.detail } : {}),
      ...(rightSrc ? { rightSource: rightSrc.kind, rightSourceDetail: rightSrc.detail } : {}),
      ...(leftVal !== undefined ? { leftValue: leftVal } : {}),
      ...(rightVal !== undefined ? { rightValue: rightVal } : {}),
      sourceChanged,
      valueChanged,
      status
    })
  }

  // Show changed/added/removed parameters first, then scope order (Project -> Package -> System), then name.
  const rank = (status: CompareChangeKind) => status === 'unchanged' ? 1 : 0
  return rows.sort((a, b) =>
    rank(a.status) - rank(b.status)
    || a.objectType - b.objectType
    || a.name.localeCompare(b.name)
  )
}

function normalizeId(raw: string | undefined): string {
  return raw ? raw.trim().replace(/^\{|\}$/g, '').toLowerCase() : ''
}

function normalizePath(raw: string | undefined): string {
  return raw ? raw.trim().replace(/^\\+|\\+$/g, '').toLowerCase() : ''
}

function normalizeName(raw: string | undefined): string {
  return raw ? raw.trim().toLowerCase() : ''
}

function taskOutcomeOf(task: SsisExecutionTask | undefined, runOpen: boolean): TaskOutcome {
  if (!task) return 'missing'
  if (task.failed) return 'failed'
  if (task.running && runOpen) return 'running'
  if (task.started === undefined && task.durationMs === undefined && task.runs === 0) return 'notRun'
  return 'succeeded'
}

/** Whether a task's two durations are of the same work: it succeeded on both sides, in runs that finished or that another task
 *  failed (there, as many times: a loop cut short is quicker). A run stopped or still open may have cut it short. */
function taskJudged(left: SsisExecutionTask, right: SsisExecutionTask, outcomes: readonly TaskOutcome[], runs: readonly number[]): boolean {
  if (outcomes.some(outcome => outcome !== 'succeeded')) return false
  return runs.every(runFinished) || (runs.every(status => runFinished(status) || status === failedStatus) && left.runs === right.runs)
}

/** Matches executables/tasks between two runs by `executableGuid` (DTSID), then normalized `package_path`, then unambiguous name. */
export function compareExecutionTasks(
  leftModel: Pick<SsisExecutionModel, 'overview' | 'tasks'> & { readonly tasksTruncated?: boolean },
  rightModel: Pick<SsisExecutionModel, 'overview' | 'tasks'> & { readonly tasksTruncated?: boolean }
): {
  readonly rows: readonly TaskCompareRow[]
  readonly leftTasksTruncated: boolean
  readonly rightTasksTruncated: boolean
  readonly tasksTruncated: boolean
  readonly maxDurationMs: number
  readonly regressionCount: number
  readonly failedCount: number
  readonly slowerCount: number
  readonly improvementCount: number
  readonly fasterCount: number
} {
  const leftTasks = leftModel.tasks
  const rightTasks = rightModel.tasks
  const leftTruncated = Boolean(leftModel.tasksTruncated)
  const rightTruncated = Boolean(rightModel.tasksTruncated)
  const leftOpen = executionRunning(leftModel.overview.status)
  const rightOpen = executionRunning(rightModel.overview.status)

  const matchedLeftToRight = new Map<number, number>()
  const matchedRightIndices = new Set<number>()

  const pushBucket = (map: Map<string, number[]>, key: string, idx: number) => {
    if (!key) return
    let list = map.get(key)
    if (!list) { list = []; map.set(key, list) }
    list.push(idx)
  }

  const takeFirstUnmatched = (map: Map<string, number[]>, key: string): number | undefined => {
    if (!key) return undefined
    const list = map.get(key)
    if (!list) return undefined
    for (const idx of list) {
      if (!matchedRightIndices.has(idx)) {
        matchedRightIndices.add(idx)
        return idx
      }
    }
    return undefined
  }

  // Pass 1: Exact normalized GUID (`catalog.executables.executable_guid`).
  const rightByGuid = new Map<string, number[]>()
  rightTasks.forEach((task, idx) => pushBucket(rightByGuid, normalizeId(task.executableGuid), idx))
  leftTasks.forEach((leftTask, leftIdx) => {
    const guid = normalizeId(leftTask.executableGuid)
    const rightIdx = takeFirstUnmatched(rightByGuid, guid)
    if (rightIdx !== undefined) matchedLeftToRight.set(leftIdx, rightIdx)
  })

  // Pass 2: Exact normalized package_path across remaining unmatched tasks.
  const rightByPath = new Map<string, number[]>()
  rightTasks.forEach((task, idx) => {
    if (!matchedRightIndices.has(idx)) pushBucket(rightByPath, normalizePath(task.path), idx)
  })
  leftTasks.forEach((leftTask, leftIdx) => {
    if (matchedLeftToRight.has(leftIdx)) return
    const pathKey = normalizePath(leftTask.path)
    const rightIdx = takeFirstUnmatched(rightByPath, pathKey)
    if (rightIdx !== undefined) matchedLeftToRight.set(leftIdx, rightIdx)
  })

  // Pass 3: Normalized name ONLY when unambiguous (count === 1 among remaining unmatched left AND right tasks).
  const remainingLeftByName = new Map<string, number[]>()
  const remainingRightByName = new Map<string, number[]>()
  leftTasks.forEach((task, idx) => {
    if (!matchedLeftToRight.has(idx)) pushBucket(remainingLeftByName, normalizeName(task.name), idx)
  })
  rightTasks.forEach((task, idx) => {
    if (!matchedRightIndices.has(idx)) pushBucket(remainingRightByName, normalizeName(task.name), idx)
  })
  for (const [nameKey, leftIndices] of remainingLeftByName) {
    if (leftIndices.length !== 1) continue
    const rightIndices = remainingRightByName.get(nameKey)
    if (!rightIndices || rightIndices.length !== 1) continue
    const leftIdx = leftIndices[0]!
    const rightIdx = rightIndices[0]!
    matchedLeftToRight.set(leftIdx, rightIdx)
    matchedRightIndices.add(rightIdx)
  }

  const pairs: { readonly left?: SsisExecutionTask; readonly leftOrder: number; readonly right?: SsisExecutionTask; readonly rightOrder: number }[] = []
  leftTasks.forEach((leftTask, leftIdx) => {
    const rightIdx = matchedLeftToRight.get(leftIdx)
    if (rightIdx !== undefined) {
      pairs.push({ left: leftTask, leftOrder: leftIdx, right: rightTasks[rightIdx], rightOrder: rightIdx })
    } else {
      pairs.push({ left: leftTask, leftOrder: leftIdx, rightOrder: Number.MAX_SAFE_INTEGER })
    }
  })

  rightTasks.forEach((rightTask, rightIdx) => {
    if (!matchedRightIndices.has(rightIdx)) {
      pairs.push({ leftOrder: Number.MAX_SAFE_INTEGER, right: rightTask, rightOrder: rightIdx })
    }
  })

  let maxDurationMs = 0
  let regressionCount = 0
  let failedCount = 0
  let slowerCount = 0
  let improvementCount = 0
  let fasterCount = 0

  const rows: TaskCompareRow[] = pairs.map((pair, idx) => {
    const sample = pair.right ?? pair.left!
    const leftMs = pair.left?.durationMs
    const rightMs = pair.right?.durationMs
    if (leftMs !== undefined && leftMs > maxDurationMs) maxDurationMs = leftMs
    if (rightMs !== undefined && rightMs > maxDurationMs) maxDurationMs = rightMs

    const leftStatus = taskOutcomeOf(pair.left, leftOpen)
    const rightStatus = taskOutcomeOf(pair.right, rightOpen)
    const unmatchedDueToTruncation = (!pair.left && leftTruncated) || (!pair.right && rightTruncated)
    const statusChanged = !unmatchedDueToTruncation && leftStatus !== rightStatus

    const deltaMs = leftMs !== undefined && rightMs !== undefined ? rightMs - leftMs : undefined
    const deltaPercent = deltaMs !== undefined && leftMs !== undefined && leftMs > 0
      ? Math.round((deltaMs / leftMs) * 1000) / 10
      : undefined

    const statusFailed = Boolean(pair.left && pair.right && rightStatus === 'failed' && leftStatus !== 'failed')
    const statusRecovered = Boolean(pair.left && pair.right && leftStatus === 'failed' && rightStatus === 'succeeded')
    const durationDirection = pair.left && pair.right && taskJudged(pair.left, pair.right, [leftStatus, rightStatus], [leftModel.overview.status, rightModel.overview.status])
      ? classifyDurationDelta(deltaMs, deltaPercent) : 'unknown'

    let classification: TaskDeltaClassification
    if (!pair.left) classification = leftTruncated ? 'unchanged' : 'added'
    else if (!pair.right) classification = rightTruncated ? 'unchanged' : 'removed'
    else if (statusFailed) classification = 'regression'
    else if (statusRecovered) classification = 'improvement'
    else {
      classification = durationDirection === 'regression' ? 'regression' : durationDirection === 'improvement' ? 'improvement' : 'unchanged'
    }

    if (classification === 'regression') regressionCount++
    else if (classification === 'improvement') improvementCount++
    if (statusFailed) failedCount++
    else if (classification === 'regression') slowerCount++
    if (durationDirection === 'improvement') fasterCount++

    const depth = Math.max(0, sample.path.split('\\').filter(Boolean).length - 1)
    const executableId = pair.right?.executableGuid ?? pair.left?.executableGuid
    const deltaText = !pair.left
      ? (leftTruncated ? 'Unmatched (baseline truncated)' : 'Only in target')
      : !pair.right
        ? (rightTruncated ? 'Unmatched (target truncated)' : 'Only in baseline')
        : formatSignedDurationDelta(deltaMs, deltaPercent)
    return {
      key: `${normalizeId(executableId) || normalizePath(sample.path) || normalizeName(sample.name)}:${idx}`,
      name: sample.name,
      path: sample.path,
      depth,
      ...(executableId ? { executableId } : {}),
      ...(leftMs !== undefined ? { leftDurationMs: leftMs } : {}),
      ...(rightMs !== undefined ? { rightDurationMs: rightMs } : {}),
      ...(deltaMs !== undefined ? { deltaMs } : {}),
      ...(deltaPercent !== undefined ? { deltaPercent } : {}),
      deltaText,
      leftRuns: pair.left?.runs ?? 0,
      rightRuns: pair.right?.runs ?? 0,
      leftStatus,
      rightStatus,
      statusChanged,
      classification,
      durationDirection,
      leftOrder: pair.leftOrder,
      rightOrder: pair.rightOrder
    }
  })

  return {
    rows,
    leftTasksTruncated: leftTruncated,
    rightTasksTruncated: rightTruncated,
    tasksTruncated: leftTruncated || rightTruncated,
    maxDurationMs,
    regressionCount,
    failedCount,
    slowerCount,
    improvementCount,
    fasterCount
  }
}

function regressionPriority(row: TaskCompareRow): number {
  if (row.classification === 'regression' && row.rightStatus === 'failed' && row.leftStatus !== 'failed') return 0
  if (row.classification === 'regression') return 1
  if (row.classification === 'added' || row.classification === 'removed') return 3
  if (row.statusChanged) return 2
  if (row.classification === 'unchanged') return 4
  return 5
}

/** Sorts task delta rows according to the chosen mode without mutating the input array. */
export function sortTaskCompareRows(rows: readonly TaskCompareRow[], mode: TaskCompareSort): readonly TaskCompareRow[] {
  const copy = rows.slice()
  switch (mode) {
    case 'executionOrder':
      return copy.sort((a, b) =>
        Math.min(a.leftOrder, a.rightOrder) - Math.min(b.leftOrder, b.rightOrder)
        || a.name.localeCompare(b.name)
      )
    case 'regressionFirst':
      return copy.sort((a, b) => {
        const rankDiff = regressionPriority(a) - regressionPriority(b)
        if (rankDiff !== 0) return rankDiff
        const aHas = a.deltaMs !== undefined
        const bHas = b.deltaMs !== undefined
        if (aHas !== bHas) return aHas ? -1 : 1
        if (aHas && bHas && b.deltaMs! !== a.deltaMs!) return b.deltaMs! - a.deltaMs!
        return a.name.localeCompare(b.name) || a.path.localeCompare(b.path)
      })
    case 'name':
      return copy.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
    case 'absDelta':
    default:
      return copy.sort((a, b) => {
        const aAbs = a.deltaMs !== undefined ? Math.abs(a.deltaMs) : -1
        const bAbs = b.deltaMs !== undefined ? Math.abs(b.deltaMs) : -1
        if (bAbs !== aAbs) return bAbs - aAbs
        if (a.statusChanged !== b.statusChanged) return a.statusChanged ? -1 : 1
        return Math.min(a.leftOrder, a.rightOrder) - Math.min(b.leftOrder, b.rightOrder)
      })
  }
}

/** Compares `catalog.execution_data_statistics` row counts across two executions. */
export function compareExecutionDataFlows(
  leftFlows: readonly SsisExecutionDataFlow[] | undefined,
  rightFlows: readonly SsisExecutionDataFlow[] | undefined
): readonly DataFlowCompareRow[] {
  interface AggFlow {
    readonly key: string
    readonly task: string
    readonly path: string
    readonly sourceComponent: string
    readonly destinationComponent: string
    rowsSent: number
    buffers: number
  }
  const aggregate = (list: readonly SsisExecutionDataFlow[] | undefined): Map<string, AggFlow> => {
    const map = new Map<string, AggFlow>()
    for (const item of list ?? []) {
      const key = [item.task, item.path, item.sourceComponent, item.destinationComponent]
        .map(s => s.trim().toLowerCase())
        .join('\0')
      const existing = map.get(key)
      if (existing) {
        existing.rowsSent += item.rowsSent
        existing.buffers += item.buffers
      } else {
        map.set(key, {
          key,
          task: item.task,
          path: item.path,
          sourceComponent: item.sourceComponent,
          destinationComponent: item.destinationComponent,
          rowsSent: item.rowsSent,
          buffers: item.buffers
        })
      }
    }
    return map
  }

  const leftMap = aggregate(leftFlows)
  const rightMap = aggregate(rightFlows)
  const allKeys = [...new Set([...leftMap.keys(), ...rightMap.keys()])]

  const rows: DataFlowCompareRow[] = allKeys.map(key => {
    const left = leftMap.get(key)
    const right = rightMap.get(key)
    const sample = right ?? left!
    const leftRows = left?.rowsSent
    const rightRows = right?.rowsSent
    const deltaRows = (rightRows ?? 0) - (leftRows ?? 0)
    const deltaPercent = leftRows !== undefined && rightRows !== undefined && leftRows > 0
      ? Math.round((deltaRows / leftRows) * 1000) / 10
      : undefined

    const status: DataFlowDeltaKind = !left
      ? 'added'
      : !right
        ? 'removed'
        : deltaRows > 0
          ? 'increased'
          : deltaRows < 0
            ? 'decreased'
            : 'unchanged'

    return {
      key,
      task: sample.task,
      path: sample.path,
      sourceComponent: sample.sourceComponent,
      destinationComponent: sample.destinationComponent,
      ...(leftRows !== undefined ? { leftRows, leftBuffers: left!.buffers } : {}),
      ...(rightRows !== undefined ? { rightRows, rightBuffers: right!.buffers } : {}),
      deltaRows,
      ...(deltaPercent !== undefined ? { deltaPercent } : {}),
      deltaText: !left ? `+${(rightRows ?? 0).toLocaleString('en-US')} (new)` : !right ? `−${(leftRows ?? 0).toLocaleString('en-US')} (removed)` : formatSignedRowDelta(deltaRows, deltaPercent),
      status
    }
  })

  return rows.sort((a, b) =>
    Math.abs(b.deltaRows) - Math.abs(a.deltaRows)
    || a.task.localeCompare(b.task)
    || a.sourceComponent.localeCompare(b.sourceComponent)
  )
}

/** Builds a complete structured comparison between Left (baseline) and Right (target) executions. */
export function compareSsisExecutions(leftModel: SsisExecutionModel, rightModel: SsisExecutionModel): SsisExecutionComparison {
  const left = summarizeSide(leftModel)
  const right = summarizeSide(rightModel)

  const durationDeltaMs = left.durationMs !== undefined && right.durationMs !== undefined
    ? right.durationMs - left.durationMs
    : undefined
  const durationDeltaPercent = durationDeltaMs !== undefined && left.durationMs !== undefined && left.durationMs > 0
    ? Math.round((durationDeltaMs / left.durationMs) * 1000) / 10
    : undefined
  const durationDirection = runFinished(left.status) && runFinished(right.status) ? classifyDurationDelta(durationDeltaMs, durationDeltaPercent) : 'unknown'

  const rowDelta = right.totalRows - left.totalRows
  const rowDeltaPercent = left.totalRows > 0
    ? Math.round((rowDelta / left.totalRows) * 1000) / 10
    : undefined

  const header: ExecutionCompareHeader = {
    left,
    right,
    samePackage: left.folder.toLowerCase() === right.folder.toLowerCase()
      && left.project.toLowerCase() === right.project.toLowerCase()
      && left.package.toLowerCase() === right.package.toLowerCase(),
    environmentChanged: (left.environment ?? '').toLowerCase() !== (right.environment ?? '').toLowerCase(),
    statusChanged: left.status !== right.status,
    ...(durationDeltaMs !== undefined ? { durationDeltaMs } : {}),
    ...(durationDeltaPercent !== undefined ? { durationDeltaPercent } : {}),
    durationDeltaText: formatSignedDurationDelta(durationDeltaMs, durationDeltaPercent),
    durationDirection,
    errorDelta: right.errors - left.errors,
    warningDelta: right.warnings - left.warnings,
    rowDelta,
    ...(rowDeltaPercent !== undefined ? { rowDeltaPercent } : {})
  }

  const parameters = compareExecutionParameters(leftModel, rightModel)
  const {
    rows: tasks,
    leftTasksTruncated,
    rightTasksTruncated,
    tasksTruncated,
    maxDurationMs: maxTaskDurationMs,
    regressionCount: regressionTaskCount,
    failedCount: failedTaskCount,
    slowerCount: slowerTaskCount,
    improvementCount: improvementTaskCount,
    fasterCount: fasterTaskCount
  } = compareExecutionTasks(leftModel, rightModel)
  const dataFlows = compareExecutionDataFlows(leftModel.dataFlows, rightModel.dataFlows)

  return {
    header,
    parameters,
    changedParameterCount: parameters.filter(p => p.status !== 'unchanged').length,
    sensitiveParameterCount: parameters.filter(p => p.sensitive).length,
    tasks,
    leftTasksTruncated,
    rightTasksTruncated,
    tasksTruncated,
    maxTaskDurationMs,
    regressionTaskCount,
    failedTaskCount,
    slowerTaskCount,
    improvementTaskCount,
    fasterTaskCount,
    dataFlows,
    changedDataFlowCount: dataFlows.filter(f => f.status !== 'unchanged').length
  }
}

/** Finds the nearest previous succeeded (or completed) run in `runs` (newest first) for "Compare with Previous Succeeded Run". */
export function findPreviousSucceededRun(
  runs: readonly SsisPackageRun[],
  currentExecutionId: number
): SsisPackageRun | undefined {
  const isSucceeded = (run: SsisPackageRun) => runFinished(run.status)
  const currentIdx = runs.findIndex(run => run.id === currentExecutionId)
  if (currentIdx >= 0) {
    for (let i = currentIdx + 1; i < runs.length; i++) {
      if (isSucceeded(runs[i]!)) return runs[i]
    }
    return undefined
  }
  return runs.find(run => run.id < currentExecutionId && isSucceeded(run))
}

/**
 * Formats a clean Markdown comparison report for Copy Comparison Summary.
 * SECURITY INVARIANT: Sensitive parameter values are never emitted; only `Sensitive · source changed/unchanged`.
 */
export function formatComparisonSummaryMarkdown(comparison: SsisExecutionComparison): string {
  const { header, parameters, tasks, dataFlows } = comparison
  const flatten = (v: string) => v.replace(/\r?\n/g, ' ')
  const inlineCode = (v: string): string => {
    const clean = flatten(v)
    let longestRun = 0
    for (const match of clean.matchAll(/`+/g)) {
      if (match[0].length > longestRun) longestRun = match[0].length
    }
    const fence = '`'.repeat(longestRun + 1)
    const needsPad = clean.startsWith('`') || clean.endsWith('`') || (clean.startsWith(' ') && clean.endsWith(' ') && clean.trim().length > 0)
    return needsPad ? `${fence} ${clean} ${fence}` : `${fence}${clean}${fence}`
  }
  const escInline = (v: string | undefined): string =>
    flatten(v ?? '—').replace(/([\\`*_[\]<>|~])/g, '\\$1')
  const esc = (v: string | undefined): string =>
    flatten(v ?? '—').replace(/\|/g, '\\|').replace(/`/g, '\\`')
  const lines: string[] = []
  lines.push(`# SSISDB Execution Comparison: #${header.left.id} vs #${header.right.id}`)
  lines.push('')
  if (header.samePackage) {
    lines.push(`- **Package:** ${inlineCode(`${header.right.folder}\\${header.right.project}\\${header.right.package}`)}`)
  } else {
    lines.push(`- **Baseline Package:** ${inlineCode(`${header.left.folder}\\${header.left.project}\\${header.left.package}`)}`)
    lines.push(`- **Target Package:** ${inlineCode(`${header.right.folder}\\${header.right.project}\\${header.right.package}`)}`)
  }
  if (header.right.server || header.left.server) {
    lines.push(`- **Server:** ${escInline(header.right.server ?? header.left.server)}`)
  }
  lines.push(`- **Baseline (#${header.left.id}):** ${escInline(header.left.statusLabel)} · ${formatCompareDuration(header.left.durationMs)}${header.left.environment ? ` · Environment: ${escInline(header.left.environment)}` : ''}`)
  lines.push(`- **Target (#${header.right.id}):** ${escInline(header.right.statusLabel)} · ${formatCompareDuration(header.right.durationMs)}${header.right.environment ? ` · Environment: ${escInline(header.right.environment)}` : ''}`)
  lines.push(`- **Duration Delta:** ${header.durationDeltaText}`)
  if (header.left.totalRows > 0 || header.right.totalRows > 0) {
    lines.push(`- **Total Rows:** ${header.left.totalRows.toLocaleString('en-US')} -> ${header.right.totalRows.toLocaleString('en-US')} (${formatSignedRowDelta(header.rowDelta, header.rowDeltaPercent)})`)
  }
  if (comparison.tasksTruncated) {
    lines.push('- **Note:** Task lists were truncated at the catalog cap; unmatched tasks are not classified as added or removed.')
  }
  lines.push('')

  const changedParams = parameters.filter(p => p.status !== 'unchanged')
  if (changedParams.length > 0) {
    lines.push(`## Changed Parameters (${changedParams.length})`)
    lines.push('| Scope | Parameter | Baseline | Target | Source |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const p of changedParams) {
      const sourceText = `${esc(p.leftSourceDetail)} -> ${esc(p.rightSourceDetail)}`
      if (p.sensitive) {
        const label = esc(p.sensitiveStatusLabel ?? SENSITIVE_SOURCE_CHANGED_LABEL)
        lines.push(`| ${esc(p.scope)} | ${esc(p.name)} | ${label} | ${label} | ${sourceText} |`)
      } else {
        lines.push(`| ${esc(p.scope)} | ${esc(p.name)} | ${esc(p.leftValue)} | ${esc(p.rightValue)} | ${sourceText} |`)
      }
    }
    lines.push('')
  }

  const MARKDOWN_MAX_TASKS = 15
  const statusChangedTasks = sortTaskCompareRows(tasks.filter(t => t.statusChanged), 'regressionFirst')
  const remainingTasks = sortTaskCompareRows(tasks.filter(t => !t.statusChanged), 'absDelta')
  const shownStatusChanged = statusChangedTasks.slice(0, MARKDOWN_MAX_TASKS)
  const hiddenStatusChangedCount = statusChangedTasks.length - shownStatusChanged.length
  const topTasks = [
    ...shownStatusChanged,
    ...remainingTasks.slice(0, Math.max(0, MARKDOWN_MAX_TASKS - shownStatusChanged.length))
  ]
  if (topTasks.length > 0) {
    lines.push(`## Top Task Duration Deltas (${tasks.length} total)`)
    lines.push('| Task | Baseline | Target | Delta | Status |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const t of topTasks) {
      const statusStr = t.statusChanged ? `${t.leftStatus} -> ${t.rightStatus}` : t.rightStatus
      lines.push(`| ${esc(t.name)} | ${esc(formatCompareDuration(t.leftDurationMs))} | ${esc(formatCompareDuration(t.rightDurationMs))} | ${esc(t.deltaText)} | ${esc(statusStr)} |`)
    }
    if (hiddenStatusChangedCount > 0) {
      lines.push('')
      lines.push(`_… and ${hiddenStatusChangedCount.toLocaleString('en-US')} more status-changed tasks._`)
    }
    lines.push('')
  }

  if (dataFlows.length > 0) {
    lines.push(`## Data Flow Row-Count Deltas (${dataFlows.length})`)
    lines.push('| Task | Path | Baseline Rows | Target Rows | Delta |')
    lines.push('| --- | --- | ---: | ---: | ---: |')
    for (const f of dataFlows.slice(0, 20)) {
      const pathDesc = `${f.sourceComponent} -> ${f.destinationComponent}`
      lines.push(`| ${esc(f.task)} | ${esc(pathDesc)} | ${f.leftRows?.toLocaleString('en-US') ?? '—'} | ${f.rightRows?.toLocaleString('en-US') ?? '—'} | ${esc(f.deltaText)} |`)
    }
    lines.push('')
  }

  return lines.join('\n').trimEnd() + '\n'
}
