// Cross-Server SQL Server Agent Job Compare & Copy/Promote (QOL-20, docs/sql-server-agent.md).
// Pure, React-free domain logic:
// - Structured cross-server job diff (General, Steps with metadata + command text, Schedules, Notifications & Alerts)
// - Cross-server New Job promotion draft builder (proxy-name remapping, local schedule copy, safe disabled default)
// - Destination Preflight engine strictly validating platform subsystem compatibility via `platformSubsystems`
//   and feature gates via `agentGateOpen`, plus missing databases, proxies, operators, categories, SSISDB packages,
//   and name collisions before Save/Script.
// - Command catalogue entries for `agent.compareJob` and `agent.copyJobToServer`.
import {
  agentJobFieldLabels, agentJobFieldText, initialAgentJobDraft, notifyLevelLabel, uncategorizedCategory,
  type AgentJobAlert, type AgentJobDocumentModel, type AgentJobDraft, type AgentJobField, type AgentJobOperator, type AgentJobStep, type AgentNotifyLevel
} from '../actions/agent-job.ts'
import { initialJobSchedules, scheduleFieldsOf, type AgentScheduleRecord, type JobScheduleEntry } from '../actions/agent-schedule.ts'
import { environmentPreset } from '../environments.ts'
import {
  agentGateOpen, agentLimits, platformSubsystems, stepFlags, subsystems, type AgentPlatform, type SubsystemId
} from './catalog.ts'
import { copiedScheduleKey } from './create-from.ts'
import { flowNeverRuns, stepsFlow } from './flow.ts'
import { formatDate, formatTime, freq, scheduleSentence } from './schedule.ts'
import { parseSsisCommand, ssisPackagePath } from './ssis-step.ts'
import { newStepKey, stepActionLabel, stepDraftOf, stepTypeShort, type AgentStepDraft, type AgentStepsDraft, type StepAction } from './steps.ts'

export const agentPlatformLabels: { readonly [P in AgentPlatform]: string } = {
  windows: 'SQL Server on Windows',
  linux: 'SQL Server on Linux',
  managedInstance: 'Azure SQL Managed Instance'
}

export const agentPlatformShortLabels: { readonly [P in AgentPlatform]: string } = {
  windows: 'Windows',
  linux: 'Linux',
  managedInstance: 'Azure SQL MI'
}

// --- Cross-Server Job Compare (Structured Diff) ------------------------------------------------------------------------

export interface JobDiffFieldRow {
  readonly id: string
  readonly label: string
  readonly left: string
  readonly right: string
  readonly changed: boolean
}

export type JobDiffStatus = 'same' | 'modified' | 'leftOnly' | 'rightOnly'

export interface JobStepDiffItem {
  readonly key: string
  readonly status: JobDiffStatus
  readonly left?: AgentJobStep
  readonly right?: AgentJobStep
  readonly title: string
  readonly moved: boolean
  readonly commandChanged: boolean
  readonly leftCommandTruncated: boolean
  readonly rightCommandTruncated: boolean
  readonly commandTruncated: boolean
  readonly leftCommand: string
  readonly rightCommand: string
  readonly monacoLanguage: 'sql' | 'powershell' | 'plaintext'
  readonly metadataRows: readonly JobDiffFieldRow[]
  readonly metadataChanges: number
}

export interface JobScheduleDiffItem {
  readonly key: string
  readonly status: JobDiffStatus
  readonly name: string
  readonly left?: AgentScheduleRecord
  readonly right?: AgentScheduleRecord
  readonly rows: readonly JobDiffFieldRow[]
  readonly changes: number
}

export interface JobAlertDiffItem {
  readonly key: string
  readonly status: JobDiffStatus
  readonly name: string
  readonly left?: AgentJobAlert
  readonly right?: AgentJobAlert
  readonly leftSummary: string
  readonly rightSummary: string
}

export interface JobDiffReport {
  readonly general: readonly JobDiffFieldRow[]
  readonly steps: readonly JobStepDiffItem[]
  readonly schedules: readonly JobScheduleDiffItem[]
  readonly notifications: readonly JobDiffFieldRow[]
  readonly alerts: readonly JobAlertDiffItem[]
  readonly generalDifferences: number
  readonly stepDifferences: number
  readonly scheduleDifferences: number
  readonly notificationDifferences: number
  readonly alertDifferences: number
  readonly totalDifferences: number
  readonly identical: boolean
  /** True when either job exceeded `agentLimits.stepsPerJob` (50) or any step command was cut at `agentLimits.stepCommandChars`; `identical` is never true when set. */
  readonly truncated: boolean
  readonly leftStepsTruncated: boolean
  readonly rightStepsTruncated: boolean
  readonly stepCommandsTruncated: boolean
}

const emptyText = '(none)'
const normalizeEol = (text: string | undefined): string => (text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
const canonicalSubsystem = (stored: string): string => subsystems.find(entry => entry.id.toLowerCase() === stored.toLowerCase())?.id ?? stored

function monacoLanguageForSubsystem(subsystem: string | undefined): 'sql' | 'powershell' | 'plaintext' {
  const canonical = canonicalSubsystem(subsystem ?? '')
  if (canonical === 'TSQL') return 'sql'
  if (canonical === 'PowerShell') return 'powershell'
  return 'plaintext'
}

function proxyNameOf(model: AgentJobDocumentModel | undefined, proxyId: number | undefined): string {
  const id = proxyId ?? 0
  if (id === 0) return 'SQL Server Agent Service Account'
  return model?.proxies?.find(proxy => proxy.id === id)?.name ?? `Proxy #${id}`
}

function startStepLabel(model: AgentJobDocumentModel): string {
  const startId = model.job?.startStepId
  if (startId === undefined || model.steps.length === 0) return emptyText
  const found = model.steps.find(step => step.id === startId)
  return found ? `${found.id} · ${found.name}` : `Step ${startId}`
}

function stepFlowSummary(steps: readonly AgentJobStep[], actionCode: number | undefined, targetStepId: number | undefined, fallbackCode: 1 | 2): string {
  const code: StepAction = actionCode === 1 || actionCode === 2 || actionCode === 3 || actionCode === 4 ? actionCode : fallbackCode
  if (code !== 4) return stepActionLabel(code)
  const target = steps.find(item => item.id === targetStepId)
  return target ? `Go to step ${target.id} (${target.name})` : targetStepId ? `Go to step ${targetStepId}` : stepActionLabel(4)
}

function stepFlagsSummary(flags: number | undefined): string {
  const value = flags ?? 0
  if (value === 0) return 'Default (0)'
  const parts: string[] = []
  if (value & stepFlags.appendOutputFile) parts.push('Append output file')
  if (value & stepFlags.includeStepOutputInHistory) parts.push('Include output in history')
  if (value & stepFlags.logToTable) parts.push('Log to table')
  if (value & stepFlags.logToTableAppend) parts.push('Log to table (append)')
  const extra = value & ~(stepFlags.appendOutputFile | stepFlags.includeStepOutputInHistory | stepFlags.logToTable | stepFlags.logToTableAppend)
  if (extra) parts.push(`Other flags (${extra})`)
  return parts.join(', ')
}

function scheduleActiveWindow(schedule: AgentScheduleRecord): string {
  const start = `${formatDate(schedule.activeStartDate)} ${formatTime(schedule.activeStartTime)}`
  const endDate = schedule.activeEndDate >= 99991231 ? 'No end date' : formatDate(schedule.activeEndDate)
  const end = `${endDate} ${formatTime(schedule.activeEndTime)}`
  return `${start} – ${end}`
}

function alertSummary(alert: AgentJobAlert): string {
  const cond = alert.messageId ? `Error ${alert.messageId}` : `Severity ${alert.severity}`
  return `${alert.enabled ? 'Enabled' : 'Disabled'} · ${cond}`
}

function makeRow(id: string, label: string, left: string, right: string): JobDiffFieldRow {
  return { id, label, left: left || emptyText, right: right || emptyText, changed: left !== right }
}

/**
 * Aligns steps between two jobs deterministically:
 * 1. Exact case-insensitive name matches (1-to-1 in order).
 * 2. Remaining unmatched steps paired by step id when both sides have an unmatched step at that id.
 * 3. Remaining unmatched steps marked as leftOnly or rightOnly.
 */
function alignSteps(
  leftSteps: readonly AgentJobStep[],
  rightSteps: readonly AgentJobStep[]
): readonly { readonly left?: AgentJobStep; readonly right?: AgentJobStep }[] {
  const leftOrdered = [...leftSteps].sort((a, b) => a.id - b.id)
  const rightOrdered = [...rightSteps].sort((a, b) => a.id - b.id)
  const usedRight = new Set<number>()
  const pairForLeft = new Map<number, number>()

  // Pass 1: unique / ordered name match (case-insensitive)
  const rightByName = new Map<string, number[]>()
  rightOrdered.forEach((step, idx) => {
    const norm = step.name.trim().toLowerCase()
    const bucket = rightByName.get(norm)
    if (bucket) bucket.push(idx)
    else rightByName.set(norm, [idx])
  })
  leftOrdered.forEach((step, lIdx) => {
    const bucket = rightByName.get(step.name.trim().toLowerCase())
    if (bucket && bucket.length > 0) {
      const rIdx = bucket.shift()!
      pairForLeft.set(lIdx, rIdx)
      usedRight.add(rIdx)
    }
  })

  // Pass 2: remaining unmatched steps paired by exact step id
  leftOrdered.forEach((step, lIdx) => {
    if (pairForLeft.has(lIdx)) return
    const rIdx = rightOrdered.findIndex((cand, idx) => !usedRight.has(idx) && cand.id === step.id)
    if (rIdx >= 0) {
      pairForLeft.set(lIdx, rIdx)
      usedRight.add(rIdx)
    }
  })

  // Merge in readable order: emit any unmatched right steps before the next matched right index.
  const pairs: { readonly left?: AgentJobStep; readonly right?: AgentJobStep }[] = []
  let nextUnmatchedRight = 0
  const flushRightBefore = (limitRightIdx: number) => {
    while (nextUnmatchedRight < limitRightIdx) {
      if (!usedRight.has(nextUnmatchedRight)) {
        pairs.push({ right: rightOrdered[nextUnmatchedRight]! })
        usedRight.add(nextUnmatchedRight)
      }
      nextUnmatchedRight++
    }
  }

  leftOrdered.forEach((leftStep, lIdx) => {
    const rIdx = pairForLeft.get(lIdx)
    if (rIdx !== undefined) {
      flushRightBefore(rIdx)
      pairs.push({ left: leftStep, right: rightOrdered[rIdx]! })
    } else {
      pairs.push({ left: leftStep })
    }
  })
  flushRightBefore(rightOrdered.length)
  return pairs
}

function buildStepDiffItem(
  index: number,
  leftModel: AgentJobDocumentModel,
  rightModel: AgentJobDocumentModel,
  left?: AgentJobStep,
  right?: AgentJobStep
): JobStepDiffItem {
  const leftCommand = left?.command ?? ''
  const rightCommand = right?.command ?? ''
  const commandChanged = normalizeEol(leftCommand) !== normalizeEol(rightCommand)
  const leftCommandTruncated = !!left?.commandTruncated
  const rightCommandTruncated = !!right?.commandTruncated
  const commandTruncated = leftCommandTruncated || rightCommandTruncated
  const leftSub = left ? canonicalSubsystem(left.subsystem) : ''
  const rightSub = right ? canonicalSubsystem(right.subsystem) : ''

  const metadataRows: JobDiffFieldRow[] = [
    makeRow('id', 'Step #', left ? String(left.id) : '', right ? String(right.id) : ''),
    makeRow('name', 'Step name', left?.name ?? '', right?.name ?? ''),
    makeRow('subsystem', 'Subsystem', left ? stepTypeShort(leftSub) : '', right ? stepTypeShort(rightSub) : ''),
    makeRow('database', 'Database', left?.databaseName ?? '', right?.databaseName ?? ''),
    makeRow('proxy', 'Run as', left ? proxyNameOf(leftModel, left.proxyId) : '', right ? proxyNameOf(rightModel, right.proxyId) : ''),
    makeRow('dbUser', 'Database user', left?.databaseUserName ?? '', right?.databaseUserName ?? ''),
    makeRow('onSuccess', 'On success', left ? stepFlowSummary(leftModel.steps, left.onSuccessAction, left.onSuccessStepId, 1) : '', right ? stepFlowSummary(rightModel.steps, right.onSuccessAction, right.onSuccessStepId, 1) : ''),
    makeRow('onFail', 'On failure', left ? stepFlowSummary(leftModel.steps, left.onFailAction, left.onFailStepId, 2) : '', right ? stepFlowSummary(rightModel.steps, right.onFailAction, right.onFailStepId, 2) : ''),
    makeRow('retries', 'Retries', left ? `${left.retryAttempts ?? 0} attempts, ${left.retryInterval ?? 0} min` : '', right ? `${right.retryAttempts ?? 0} attempts, ${right.retryInterval ?? 0} min` : ''),
    makeRow('output', 'Output file', left?.outputFileName ?? '', right?.outputFileName ?? ''),
    makeRow('flags', 'Logging flags', left ? stepFlagsSummary(left.flags) : '', right ? stepFlagsSummary(right.flags) : ''),
    makeRow('exitCode', 'CmdExec exit code', left ? String(left.cmdexecSuccessCode ?? 0) : '', right ? String(right.cmdexecSuccessCode ?? 0) : ''),
    ...(left?.server || right?.server ? [makeRow('server', 'Server', left?.server ?? '', right?.server ?? '')] : [])
  ]

  const metadataChanges = metadataRows.filter(row => row.changed).length
  const status: JobDiffStatus = !left ? 'rightOnly' : !right ? 'leftOnly' : (commandChanged || metadataChanges > 0 ? 'modified' : 'same')
  const moved = !!left && !!right && left.id !== right.id
  const displayName = left?.name || right?.name || `Step ${left?.id ?? right?.id ?? index + 1}`
  const title = left && right
    ? (moved ? `Step ${left.id} → ${right.id} · ${displayName}` : `Step ${left.id} · ${displayName}`)
    : left
      ? `Step ${left.id} · ${displayName}`
      : `Step ${right!.id} · ${displayName}`

  return {
    key: `step:${index}:${left?.id ?? 'x'}:${right?.id ?? 'x'}`,
    status,
    ...(left ? { left } : {}),
    ...(right ? { right } : {}),
    title,
    moved,
    commandChanged,
    leftCommandTruncated,
    rightCommandTruncated,
    commandTruncated,
    leftCommand,
    rightCommand,
    monacoLanguage: monacoLanguageForSubsystem(leftSub || rightSub),
    metadataRows,
    metadataChanges
  }
}

function diffSchedules(
  leftSchedules: readonly AgentScheduleRecord[],
  rightSchedules: readonly AgentScheduleRecord[]
): readonly JobScheduleDiffItem[] {
  const usedRight = new Set<number>()
  const items: JobScheduleDiffItem[] = []

  const buildItem = (idx: number, left?: AgentScheduleRecord, right?: AgentScheduleRecord): JobScheduleDiffItem => {
    const rows: JobDiffFieldRow[] = [
      makeRow('name', 'Name', left?.name ?? '', right?.name ?? ''),
      makeRow('enabled', 'Enabled', left ? (left.enabled ? 'Enabled' : 'Disabled') : '', right ? (right.enabled ? 'Enabled' : 'Disabled') : ''),
      makeRow('frequency', 'Frequency', left ? scheduleSentence(left) : '', right ? scheduleSentence(right) : ''),
      makeRow('active', 'Active window', left ? scheduleActiveWindow(left) : '', right ? scheduleActiveWindow(right) : ''),
      ...(left?.owner || right?.owner ? [makeRow('owner', 'Owner', left?.owner ?? '', right?.owner ?? '')] : [])
    ]
    const changes = rows.filter(row => row.changed).length
    const status: JobDiffStatus = !left ? 'rightOnly' : !right ? 'leftOnly' : (changes > 0 ? 'modified' : 'same')
    const name = left?.name || right?.name || `Schedule ${idx + 1}`
    return { key: `sched:${idx}:${name.toLowerCase()}`, status, name, ...(left ? { left } : {}), ...(right ? { right } : {}), rows, changes }
  }

  leftSchedules.forEach((left, lIdx) => {
    const rIdx = rightSchedules.findIndex((cand, idx) => !usedRight.has(idx) && cand.name.trim().toLowerCase() === left.name.trim().toLowerCase())
    if (rIdx >= 0) {
      usedRight.add(rIdx)
      items.push(buildItem(lIdx, left, rightSchedules[rIdx]!))
    } else {
      items.push(buildItem(lIdx, left, undefined))
    }
  })

  rightSchedules.forEach((right, rIdx) => {
    if (!usedRight.has(rIdx)) {
      items.push(buildItem(leftSchedules.length + rIdx, undefined, right))
    }
  })

  return items
}

function diffAlerts(leftAlerts: readonly AgentJobAlert[], rightAlerts: readonly AgentJobAlert[]): readonly JobAlertDiffItem[] {
  const usedRight = new Set<number>()
  const items: JobAlertDiffItem[] = []

  leftAlerts.forEach((left, idx) => {
    const rIdx = rightAlerts.findIndex((cand, i) => !usedRight.has(i) && cand.name.trim().toLowerCase() === left.name.trim().toLowerCase())
    if (rIdx >= 0) {
      usedRight.add(rIdx)
      const right = rightAlerts[rIdx]!
      const ls = alertSummary(left), rs = alertSummary(right)
      items.push({ key: `alert:${idx}:${left.name.toLowerCase()}`, status: ls === rs ? 'same' : 'modified', name: left.name, left, right, leftSummary: ls, rightSummary: rs })
    } else {
      items.push({ key: `alert:${idx}:${left.name.toLowerCase()}`, status: 'leftOnly', name: left.name, left, leftSummary: alertSummary(left), rightSummary: emptyText })
    }
  })

  rightAlerts.forEach((right, idx) => {
    if (!usedRight.has(idx)) {
      items.push({ key: `alert:${leftAlerts.length + idx}:${right.name.toLowerCase()}`, status: 'rightOnly', name: right.name, right, leftSummary: emptyText, rightSummary: alertSummary(right) })
    }
  })

  return items
}

/** Computes a complete structured diff between two described SQL Server Agent jobs. */
export function diffAgentJobs(left: AgentJobDocumentModel, right: AgentJobDocumentModel): JobDiffReport {
  const leftDraft = initialAgentJobDraft(left)
  const rightDraft = initialAgentJobDraft(right)

  const general: JobDiffFieldRow[] = [
    makeRow('name', agentJobFieldLabels.name, leftDraft.name, rightDraft.name),
    makeRow('enabled', agentJobFieldLabels.enabled, agentJobFieldText(leftDraft, 'enabled'), agentJobFieldText(rightDraft, 'enabled')),
    makeRow('owner', agentJobFieldLabels.owner, leftDraft.owner, rightDraft.owner),
    makeRow('category', agentJobFieldLabels.category, leftDraft.category, rightDraft.category),
    makeRow('description', agentJobFieldLabels.description, leftDraft.description, rightDraft.description),
    makeRow('startStep', 'Start step', startStepLabel(left), startStepLabel(right))
  ]

  const notifications: JobDiffFieldRow[] = [
    makeRow('email', agentJobFieldLabels.email, agentJobFieldText(leftDraft, 'email'), agentJobFieldText(rightDraft, 'email')),
    makeRow('page', agentJobFieldLabels.page, agentJobFieldText(leftDraft, 'page'), agentJobFieldText(rightDraft, 'page')),
    makeRow('netSend', agentJobFieldLabels.netSend, agentJobFieldText(leftDraft, 'netSend'), agentJobFieldText(rightDraft, 'netSend')),
    makeRow('eventLog', agentJobFieldLabels.eventLog, agentJobFieldText(leftDraft, 'eventLog'), agentJobFieldText(rightDraft, 'eventLog')),
    makeRow('delete', agentJobFieldLabels.delete, agentJobFieldText(leftDraft, 'delete'), agentJobFieldText(rightDraft, 'delete'))
  ]

  const steps = alignSteps(left.steps, right.steps).map((pair, idx) =>
    buildStepDiffItem(idx, left, right, pair.left, pair.right)
  )
  const schedules = diffSchedules(left.schedules ?? [], right.schedules ?? [])
  const alerts = diffAlerts(left.alerts ?? [], right.alerts ?? [])

  const leftStepsTruncated = !!left.stepsTruncated
  const rightStepsTruncated = !!right.stepsTruncated
  const stepCommandsTruncated = steps.some(step => step.commandTruncated)
  const truncated = leftStepsTruncated || rightStepsTruncated || stepCommandsTruncated

  const generalDifferences = general.filter(row => row.changed).length
  const stepDifferences = steps.filter(step => step.status !== 'same').length
  const scheduleDifferences = schedules.filter(sched => sched.status !== 'same').length
  const notificationDifferences = notifications.filter(row => row.changed).length
  const alertDifferences = alerts.filter(alert => alert.status !== 'same').length
  const totalDifferences = generalDifferences + stepDifferences + scheduleDifferences + notificationDifferences + alertDifferences

  return {
    general,
    steps,
    schedules,
    notifications,
    alerts,
    generalDifferences,
    stepDifferences,
    scheduleDifferences,
    notificationDifferences,
    alertDifferences,
    totalDifferences,
    identical: totalDifferences === 0 && !truncated,
    truncated,
    leftStepsTruncated,
    rightStepsTruncated,
    stepCommandsTruncated
  }
}

/** Formats a clean Markdown/plain-text summary of a structured job comparison for Copy Diff Summary. */
export function formatJobDiffSummary(
  leftLabel: string,
  rightLabel: string,
  diff: JobDiffReport
): string {
  const stepsCut = diff.leftStepsTruncated || diff.rightStepsTruncated
  const cmdCut = diff.stepCommandsTruncated
  const truncationDetail = stepsCut && cmdCut
    ? `steps truncated at ${agentLimits.stepsPerJob} and step commands cut at ${agentLimits.stepCommandChars.toLocaleString('en-US')} chars; differences may exist past the cut`
    : stepsCut
      ? `steps truncated at ${agentLimits.stepsPerJob}; differences may exist after step ${agentLimits.stepsPerJob}`
      : `step command was cut at ${agentLimits.stepCommandChars.toLocaleString('en-US')} chars; differences may exist past the cut`
  const summaryText = diff.truncated
    ? diff.totalDifferences === 0
      ? `Incomplete comparison (${truncationDetail})`
      : `${diff.totalDifferences} ${diff.totalDifferences === 1 ? 'difference' : 'differences'} (${truncationDetail})`
    : diff.identical
      ? 'Identical (0 differences)'
      : `${diff.totalDifferences} ${diff.totalDifferences === 1 ? 'difference' : 'differences'}`
  const lines: string[] = [
    `# SQL Server Agent Job Diff`,
    `Left:  ${leftLabel}`,
    `Right: ${rightLabel}`,
    `Summary: ${summaryText}`
  ]
  if (diff.identical || (diff.truncated && diff.totalDifferences === 0 && !cmdCut)) return lines.join('\n')

  const changedGeneral = diff.general.filter(row => row.changed)
  if (changedGeneral.length > 0) {
    lines.push('', '## General')
    for (const row of changedGeneral) lines.push(`- ${row.label}: ${row.left} → ${row.right}`)
  }

  const listedSteps = diff.steps.filter(step => step.status !== 'same' || step.commandTruncated)
  if (listedSteps.length > 0) {
    lines.push('', '## Steps')
    for (const step of listedSteps) {
      const badge = step.status === 'leftOnly'
        ? '[Left only]'
        : step.status === 'rightOnly'
          ? '[Right only]'
          : step.status === 'modified'
            ? '[Modified]'
            : '[Truncated]'
      lines.push(`- ${badge} ${step.title}`)
      if (step.status === 'modified') {
        for (const row of step.metadataRows.filter(r => r.changed)) {
          lines.push(`    • ${row.label}: ${row.left} → ${row.right}`)
        }
        if (step.commandChanged) lines.push(`    • Command text differs`)
      }
      if (step.commandTruncated) {
        lines.push(`    • Command was cut (only the first ${agentLimits.stepCommandChars.toLocaleString('en-US')} characters were compared)`)
      }
    }
  }

  const changedSchedules = diff.schedules.filter(sched => sched.status !== 'same')
  if (changedSchedules.length > 0) {
    lines.push('', '## Schedules')
    for (const sched of changedSchedules) {
      const badge = sched.status === 'leftOnly' ? '[Left only]' : sched.status === 'rightOnly' ? '[Right only]' : '[Modified]'
      lines.push(`- ${badge} ${sched.name}`)
      if (sched.status === 'modified') {
        for (const row of sched.rows.filter(r => r.changed)) {
          lines.push(`    • ${row.label}: ${row.left} → ${row.right}`)
        }
      }
    }
  }

  const changedNotifications = diff.notifications.filter(row => row.changed)
  const changedAlerts = diff.alerts.filter(alert => alert.status !== 'same')
  if (changedNotifications.length > 0 || changedAlerts.length > 0) {
    lines.push('', '## Notifications & Alerts')
    for (const row of changedNotifications) lines.push(`- ${row.label}: ${row.left} → ${row.right}`)
    for (const alert of changedAlerts) {
      const badge = alert.status === 'leftOnly' ? '[Left only]' : alert.status === 'rightOnly' ? '[Right only]' : '[Modified]'
      lines.push(`- Alert ${badge} ${alert.name}: ${alert.leftSummary} → ${alert.rightSummary}`)
    }
  }

  return lines.join('\n')
}

// --- Copy Job to Server & Destination Preflight ------------------------------------------------------------------------

export type PromoteSsisStatus =
  | { readonly state: 'checking' }
  | { readonly state: 'found' }
  | { readonly state: 'missing'; readonly reason?: string }

export interface PromoteContext {
  /** Whether this promotion creates a new job on destination (default) or updates an existing job on destination. */
  readonly mode?: 'create' | 'update'
  readonly sourceConnectionId: string
  readonly sourceServer: string
  readonly sourceEnvironment?: string
  /** Destination server environment tag (e.g. `Production`), used to gate destructive update-mode preflight checks. */
  readonly destinationEnvironment?: string
  readonly sourcePlatform: AgentPlatform
  readonly sourceJobName: string
  readonly sourceModel: AgentJobDocumentModel
  /** Original source proxy names keyed by draft step `key` (for steps where source `proxyId > 0`). */
  readonly sourceProxyNames: Readonly<Record<string, string>>
  /** Original destination proxy names keyed by draft step `key` in update mode (so a matched destination proxy is never silently cleared to the Agent Service Account). */
  readonly destinationProxyNames?: Readonly<Record<string, string>>
  /** Original source SSIS `/ENVREFERENCE` IDs keyed by draft step `key`, so selecting or confirming a destination environment resolves the warning. */
  readonly sourceSsisEnvRefs?: Readonly<Record<string, number>>
  /** Step keys where the user explicitly accepted running under the Agent Service Account. */
  readonly acceptedServiceAccountKeys?: readonly string[]
  /** Step keys whose SSIS environment reference has been edited or confirmed for the destination server. */
  readonly confirmedSsisEnvKeys?: readonly string[]
  /** Destination step IDs whose deletion in update mode has been explicitly confirmed by the user. */
  readonly confirmedRemovedStepIds?: readonly number[]
  /** Step keys of destination-only steps explicitly kept in an update-mode draft via Keep destination step. */
  readonly keptDestinationStepKeys?: readonly string[]
}

/** Destination steps that an update-mode save will delete (`planAgentSteps` deletes every destination step not claimed via `step.from`). */
export function removedDestinationSteps(
  destination: AgentJobDocumentModel,
  draft: AgentJobDraft
): readonly AgentJobStep[] {
  if (destination.stepsTruncated) return []
  const keptIds = new Set(draft.steps.steps.map(step => step.from).filter((id): id is number => id !== undefined))
  return [...destination.steps]
    .filter(step => !keptIds.has(step.id))
    .sort((a, b) => a.id - b.id)
}

/**
 * Inserts a kept destination-only step into an update-mode draft at its destination position and restores the
 * destination flow (predecessor next-step / go-to edges and start step when applicable) without ever orphaning
 * previously reachable steps in the draft.
 */
export function insertKeptDestinationStep(
  draftSteps: AgentStepsDraft,
  destination: AgentJobDocumentModel,
  destStepId: number
): { readonly steps: AgentStepsDraft; readonly keptKey: string } | undefined {
  if (draftSteps.steps.some(step => step.from === destStepId)) return undefined
  const destSteps = [...destination.steps].sort((a, b) => a.id - b.id)
  const destIdx = destSteps.findIndex(step => step.id === destStepId)
  if (destIdx < 0) return undefined
  const destStep = destSteps[destIdx]!
  const keptBase = stepDraftOf(destStep)
  const keptKey = draftSteps.steps.some(step => step.key === keptBase.key) ? newStepKey(draftSteps.steps) : keptBase.key

  const flowBefore = stepsFlow(draftSteps)
  const reachableBefore = draftSteps.steps
    .filter((_, idx) => flowBefore.reachable[idx])
    .map(step => step.key)
  const keepsAllReachable = (candidate: AgentStepsDraft): boolean => {
    const flowAfter = stepsFlow(candidate)
    const reachableAfter = new Set(candidate.steps.filter((_, idx) => flowAfter.reachable[idx]).map(step => step.key))
    return reachableBefore.every(key => reachableAfter.has(key))
  }
  const reachesKey = (candidate: AgentStepsDraft, key: string): boolean => {
    const idx = candidate.steps.findIndex(step => step.key === key)
    return idx >= 0 && !!stepsFlow(candidate).reachable[idx]
  }

  // Find the nearest preceding destination step present in the draft and check whether it flows sequentially
  // through only-removed intermediate destination steps into `destStepId`.
  const draftFromIds = new Set(draftSteps.steps.map(step => step.from).filter((id): id is number => id !== undefined))
  let seqSuccessPredId: number | undefined
  let seqFailPredId: number | undefined
  let chainIntact = true
  for (let j = destIdx - 1; j >= 0; j--) {
    const cand = destSteps[j]!
    if (draftFromIds.has(cand.id)) {
      if (chainIntact && cand.onSuccessAction === 3) seqSuccessPredId = cand.id
      if (chainIntact && cand.onFailAction === 3) seqFailPredId = cand.id
      break
    }
    if (cand.onSuccessAction !== 3) chainIntact = false
  }

  const destById = new Map(destSteps.map(step => [step.id, step]))
  const buildCandidate = (insertAt: number): AgentStepsDraft => {
    const isLast = insertAt === draftSteps.steps.length
    const kept: AgentStepDraft = {
      ...keptBase,
      key: keptKey,
      ...(isLast && keptBase.onSuccess === 3 ? { onSuccess: 1 as const } : {}),
      ...(isLast && keptBase.onFail === 3 ? { onFail: 2 as const } : {})
    }
    const combined = [...draftSteps.steps]
    combined.splice(insertAt, 0, kept)
    let current: AgentStepsDraft = {
      steps: combined,
      ...(draftSteps.startKey ?? keptKey ? { startKey: draftSteps.startKey ?? keptKey } : {})
    }

    for (let idx = 0; idx < current.steps.length; idx++) {
      if (idx === insertAt) continue
      const step = current.steps[idx]!
      if (step.from === undefined) continue
      const orig = destById.get(step.from)
      if (!orig) continue

      const tryPatch = (patch: Partial<Pick<AgentStepDraft, 'onSuccess' | 'onSuccessTarget' | 'onFail' | 'onFailTarget'>>) => {
        const updatedSteps = current.steps.map((item, at) => {
          if (at !== idx) return item
          const merged = { ...item, ...patch }
          const { onSuccessTarget, onFailTarget, ...rest } = merged
          return {
            ...rest,
            ...(merged.onSuccess === 4 && onSuccessTarget ? { onSuccessTarget } : {}),
            ...(merged.onFail === 4 && onFailTarget ? { onFailTarget } : {})
          }
        })
        const trial: AgentStepsDraft = { ...current, steps: updatedSteps }
        if (keepsAllReachable(trial)) current = trial
      }

      if (orig.onSuccessAction === 4 && orig.onSuccessStepId === destStepId) {
        tryPatch({ onSuccess: 4, onSuccessTarget: keptKey })
      } else if (step.from === seqSuccessPredId && idx === insertAt - 1) {
        tryPatch({ onSuccess: 3, onSuccessTarget: undefined })
      }

      if (orig.onFailAction === 4 && orig.onFailStepId === destStepId) {
        tryPatch({ onFail: 4, onFailTarget: keptKey })
      } else if (step.from === seqFailPredId && idx === insertAt - 1) {
        tryPatch({ onFail: 3, onFailTarget: undefined })
      }
    }

    return current
  }

  let preferredInsertAt = draftSteps.steps.length
  let placed = false
  for (let j = destIdx - 1; j >= 0; j--) {
    const predIdx = draftSteps.steps.findIndex(step => step.from === destSteps[j]!.id)
    if (predIdx >= 0) {
      preferredInsertAt = predIdx + 1
      placed = true
      break
    }
  }
  if (!placed) {
    for (let j = destIdx + 1; j < destSteps.length; j++) {
      const succIdx = draftSteps.steps.findIndex(step => step.from === destSteps[j]!.id)
      if (succIdx >= 0) {
        preferredInsertAt = succIdx
        break
      }
    }
  }

  const destStartId = destination.job?.startStepId ?? destSteps[0]?.id
  const withStartRestored = (candidate: AgentStepsDraft): AgentStepsDraft => {
    if (destStepId === destStartId && candidate.startKey !== keptKey) {
      const trial: AgentStepsDraft = { ...candidate, startKey: keptKey }
      if (keepsAllReachable(trial)) return trial
    }
    return candidate
  }

  const primary = withStartRestored(buildCandidate(preferredInsertAt))
  const primaryOk = keepsAllReachable(primary)
  const primaryReaches = reachesKey(primary, keptKey)
  if (primaryOk && primaryReaches) return { steps: primary, keptKey }

  // Fallback: when inserting at the destination position would orphan later reachable steps (e.g. newly added or
  // reordered promoted steps) or leave the kept step unreachable, append at the end and chain a trailing quit-success
  // step when the kept step was reached via on-success flow on destination.
  const appendAt = draftSteps.steps.length
  let appended = withStartRestored(buildCandidate(appendAt))
  const reachedOnSuccessInDest = (destIdx > 0 && destSteps[destIdx - 1]!.onSuccessAction === 3)
    || destSteps.some(step => step.id !== destStepId && step.onSuccessAction === 4 && step.onSuccessStepId === destStepId)
  if (reachedOnSuccessInDest && keepsAllReachable(appended) && !reachesKey(appended, keptKey) && appendAt > 0) {
    const prevLast = appended.steps[appendAt - 1]!
    if (prevLast.onSuccess === 1) {
      const chained: AgentStepsDraft = {
        ...appended,
        steps: appended.steps.map((step, idx) => idx === appendAt - 1 ? { ...step, onSuccess: 3 as const } : step)
      }
      if (keepsAllReachable(chained)) appended = chained
    }
  }

  const appendedOk = keepsAllReachable(appended)
  const appendedReaches = reachesKey(appended, keptKey)
  if (!primaryOk && appendedOk) return { steps: appended, keptKey }
  if (primaryOk && !primaryReaches && appendedOk && appendedReaches) return { steps: appended, keptKey }
  return { steps: primary, keptKey }
}

/**
 * Builds a New Job draft bound to `destination` copied from `source` on another server.
 * - Keeps the job name (trimmed to `agentLimits.nameChars`), description, category, notifications, and step flow.
 * - Defaults `enabled: false` so promoted jobs never execute unexpectedly before review.
 * - Remaps step `proxyId` by proxy name (not server-local numeric id) when destination has an active proxy granted
 *   for that subsystem; otherwise clears `proxyId` to 0 and records the original proxy name in `sourceProxyNames`
 *   so Destination Preflight flags it loudly.
 * - Records source SSIS `/ENVREFERENCE` IDs in `sourceSsisEnvRefs` so preflight flags them until remapped/confirmed.
 * - Converts source schedules into new destination schedules (never referencing source server's `schedule_id`).
 */
export function buildPromoteDraft(
  source: AgentJobDocumentModel,
  destination: AgentJobDocumentModel
): {
  readonly draft: AgentJobDraft
  readonly sourceProxyNames: Readonly<Record<string, string>>
  readonly sourceSsisEnvRefs: Readonly<Record<string, number>>
} {
  const from = initialAgentJobDraft(source)
  const sourceProxyNames: Record<string, string> = {}
  const sourceSsisEnvRefs: Record<string, number> = {}
  const proxiesSupported = agentGateOpen('proxies', destination.platform)

  const steps: AgentStepDraft[] = from.steps.steps.map(({ from: _from, ...step }) => {
    const canonical = canonicalSubsystem(step.subsystem)
    if (canonical === 'SSIS') {
      const parsed = parseSsisCommand(step.command)
      if (parsed?.environmentReference !== undefined) sourceSsisEnvRefs[step.key] = parsed.environmentReference
    }
    let proxyId = 0
    if (step.proxyId > 0) {
      const sourceProxy = source.proxies?.find(item => item.id === step.proxyId)
      const proxyLabel = sourceProxy?.name ?? `Proxy #${step.proxyId}`
      sourceProxyNames[step.key] = proxyLabel
      if (proxiesSupported && destination.proxies) {
        const matched = destination.proxies.find(item =>
          item.name.toLowerCase() === proxyLabel.toLowerCase()
          && item.enabled
          && item.subsystems.some(sub => canonicalSubsystem(sub) === canonical)
        )
        if (matched) proxyId = matched.id
      }
    }
    return { ...step, subsystem: canonical, proxyId }
  })

  // Match owner if destination sysadmin and owner exists in destination owners list (when listed); else default to destination login.
  let owner = destination.login
  if (destination.sysadmin && from.owner.trim()) {
    if (!destination.owners) {
      owner = from.owner
    } else {
      const matchedOwner = destination.owners.find(candidate => candidate.toLowerCase() === from.owner.toLowerCase())
      if (matchedOwner) owner = matchedOwner
    }
  }

  // Match category casing if present on destination; otherwise preserve source category so preflight highlights it.
  const matchedCategory = destination.categories.find(cat => cat.toLowerCase() === from.category.toLowerCase())
  const category = matchedCategory ?? (from.category || uncategorizedCategory)

  // Match operator casing if present on destination; otherwise preserve so preflight flags missing operators.
  const matchOperator = (name: string): string => {
    if (!name) return ''
    return destination.operators?.find(op => op.name.toLowerCase() === name.toLowerCase())?.name ?? name
  }

  // Schedules are always created as new schedules on destination (server-local schedule IDs cannot transfer).
  const schedules: JobScheduleEntry[] = (source.schedules ?? []).map(record => ({
    key: copiedScheduleKey(record.id),
    fields: scheduleFieldsOf(record)
  }))

  const draft: AgentJobDraft = {
    name: from.name.trim().slice(0, agentLimits.nameChars),
    owner,
    category,
    description: from.description,
    enabled: false,
    emailLevel: from.emailLevel,
    emailOperator: from.emailLevel ? matchOperator(from.emailOperator) : '',
    pageLevel: from.pageLevel,
    pageOperator: from.pageLevel ? matchOperator(from.pageOperator) : '',
    netSendLevel: from.netSendLevel,
    netSendOperator: from.netSendLevel ? matchOperator(from.netSendOperator) : '',
    eventLogLevel: from.eventLogLevel,
    deleteLevel: from.deleteLevel,
    removeAlerts: [],
    steps: { steps, ...(from.steps.startKey ? { startKey: from.steps.startKey } : {}) },
    schedules
  }

  return { draft, sourceProxyNames, sourceSsisEnvRefs }
}

/**
 * Builds an update draft on an existing `destination` job (`destination.job` present) with `source`'s values applied.
 * - Keeps destination's `name` (so Save updates this job in place with its `version`/`modified` STALE guard), `owner`
 *   (preserving the destination security context), `enabled` state (never silently flipping an existing job's enabled state),
 *   notification/cleanup settings (`email*`, `page*`, `netSend*`, `eventLogLevel`, `deleteLevel`, so DEV without alerting
 *   never silently disables Production failure alerting), and existing `schedules` (never detaching shared schedules).
 * - Matches source steps to destination steps by name so unchanged/edited steps keep their `from` id (`key = s<from>`) for minimal
 *   `sp_update_jobstep` plans, assigns `n<k>` to unmatched source steps, remaps go-to targets, `startKey`, `sourceProxyNames`,
 *   `destinationProxyNames`, and `sourceSsisEnvRefs` onto the rekeyed step keys, and preserves a matched destination step's active
 *   proxy by default when the source step ran without a proxy.
 */
export function buildPromoteUpdateDraft(
  source: AgentJobDocumentModel,
  destination: AgentJobDocumentModel
): {
  readonly draft: AgentJobDraft
  readonly sourceProxyNames: Readonly<Record<string, string>>
  readonly destinationProxyNames: Readonly<Record<string, string>>
  readonly sourceSsisEnvRefs: Readonly<Record<string, number>>
  readonly stepKeyMap: Readonly<Record<string, string>>
} {
  const from = initialAgentJobDraft(source)
  const destBase = initialAgentJobDraft(destination)
  const sourceProxyNames: Record<string, string> = {}
  const destinationProxyNames: Record<string, string> = {}
  const sourceSsisEnvRefs: Record<string, number> = {}
  const stepKeyMap: Record<string, string> = {}
  const proxiesSupported = agentGateOpen('proxies', destination.platform)

  const usedDestStepIds = new Set<number>()
  const destStepsByName = destination.steps
  let nextNewKey = 1

  const rawSteps: readonly AgentStepDraft[] = destination.stepsTruncated
    ? destBase.steps.steps
    : from.steps.steps.map(({ from: _from, ...step }) => {
        const canonical = canonicalSubsystem(step.subsystem)
        const matchedDest = destStepsByName.find(cand =>
          !usedDestStepIds.has(cand.id) && cand.name.trim().toLowerCase() === step.name.trim().toLowerCase()
        )
        if (matchedDest) usedDestStepIds.add(matchedDest.id)
        const nextKey = matchedDest ? `s${matchedDest.id}` : `n${nextNewKey++}`
        stepKeyMap[step.key] = nextKey

        if (canonical === 'SSIS') {
          const parsed = parseSsisCommand(step.command)
          if (parsed?.environmentReference !== undefined) sourceSsisEnvRefs[nextKey] = parsed.environmentReference
        }

        let proxyId = 0
        if (canonical !== 'TSQL') {
          const destProxyId = matchedDest?.proxyId ?? 0
          if (destProxyId > 0) {
            const destProxy = destination.proxies?.find(item => item.id === destProxyId)
            destinationProxyNames[nextKey] = destProxy?.name ?? `Proxy #${destProxyId}`
          }
          if (step.proxyId > 0) {
            const sourceProxy = source.proxies?.find(item => item.id === step.proxyId)
            const proxyLabel = sourceProxy?.name ?? `Proxy #${step.proxyId}`
            sourceProxyNames[nextKey] = proxyLabel
            if (proxiesSupported && destination.proxies) {
              const matched = destination.proxies.find(item =>
                item.name.toLowerCase() === proxyLabel.toLowerCase()
                && item.enabled
                && item.subsystems.some(sub => canonicalSubsystem(sub) === canonical)
              )
              if (matched) proxyId = matched.id
            }
          } else if (destProxyId > 0 && proxiesSupported) {
            // Preserve the matched destination step's proxy by default when the source step has no proxy
            // (typical DEV-without-proxies -> PROD-with-least-privilege-proxies promotion), as long as it is valid for this subsystem.
            if (!destination.proxies) {
              if (canonicalSubsystem(matchedDest!.subsystem) === canonical) proxyId = destProxyId
            } else {
              const destProxy = destination.proxies.find(item =>
                item.id === destProxyId
                && item.enabled
                && item.subsystems.some(sub => canonicalSubsystem(sub) === canonical)
              )
              if (destProxy) proxyId = destProxy.id
            }
          }
        }

        return {
          ...step,
          key: nextKey,
          ...(matchedDest ? { from: matchedDest.id } : {}),
          subsystem: canonical,
          proxyId
        }
      })

  const usedKeys = new Set(rawSteps.map(step => step.key))
  const destStepKeys = new Set(destination.steps.map(step => `s${step.id}`))
  const remapTarget = (code: StepAction, target: string | undefined, quit: StepAction): [StepAction, string | undefined] => {
    if (code !== 4 || !target) return [code, undefined]
    const mapped = stepKeyMap[target]
    if (mapped) return [4, mapped]
    // Keep a genuinely dangling source target only when no remapped draft step or destination step id claims that key; otherwise quit (matching rebaseSteps).
    return !usedKeys.has(target) && !destStepKeys.has(target) ? [4, target] : [quit, undefined]
  }
  const steps: readonly AgentStepDraft[] = destination.stepsTruncated
    ? rawSteps
    : rawSteps.map(step => {
        const [onSuccess, onSuccessTarget] = remapTarget(step.onSuccess, step.onSuccessTarget, 1)
        const [onFail, onFailTarget] = remapTarget(step.onFail, step.onFailTarget, 2)
        const { onSuccessTarget: _s, onFailTarget: _f, ...rest } = step
        return {
          ...rest,
          onSuccess,
          onFail,
          ...(onSuccessTarget ? { onSuccessTarget } : {}),
          ...(onFailTarget ? { onFailTarget } : {})
        }
      })

  const remappedStartKey = from.steps.startKey
    ? (stepKeyMap[from.steps.startKey] ?? steps[0]?.key)
    : steps[0]?.key

  const matchedCategory = destination.categories.find(cat => cat.toLowerCase() === from.category.toLowerCase())
  const category = matchedCategory ?? (from.category || uncategorizedCategory)

  const draft: AgentJobDraft = {
    name: destBase.name,
    owner: destBase.owner,
    category,
    description: from.description,
    enabled: destBase.enabled,
    emailLevel: destBase.emailLevel,
    emailOperator: destBase.emailOperator,
    pageLevel: destBase.pageLevel,
    pageOperator: destBase.pageOperator,
    netSendLevel: destBase.netSendLevel,
    netSendOperator: destBase.netSendOperator,
    eventLogLevel: destBase.eventLogLevel,
    deleteLevel: destBase.deleteLevel,
    removeAlerts: [],
    steps: destination.stepsTruncated
      ? destBase.steps
      : { steps, ...(remappedStartKey ? { startKey: remappedStartKey } : {}) },
    schedules: initialJobSchedules(destination.schedules)
  }

  return { draft, sourceProxyNames, destinationProxyNames, sourceSsisEnvRefs, stepKeyMap }
}

export type PromotePreflightCategory = 'subsystem' | 'platform' | 'name' | 'database' | 'proxy' | 'operator' | 'category' | 'ssis' | 'schedule' | 'alerts' | 'steps'
export type PromotePreflightSeverity = 'error' | 'warning' | 'info'

export interface PromotePreflightFinding {
  readonly id: string
  readonly category: PromotePreflightCategory
  readonly severity: PromotePreflightSeverity
  /** The AgentJobField this maps to for JobDocument error gating. */
  readonly field: AgentJobField
  readonly title: string
  readonly message: string
  readonly remediation: string
  readonly stepKey?: string
  readonly stepNumber?: number
  readonly removedStepId?: number
  readonly missingName?: string
  readonly notifyKind?: 'email' | 'page' | 'netSend' | 'eventLog'
  readonly ssisPath?: string
}

export interface PromotePreflightReport {
  readonly destinationPlatform: AgentPlatform
  readonly findings: readonly PromotePreflightFinding[]
  readonly blockingCount: number
  readonly warningCount: number
  readonly infoCount: number
  readonly ready: boolean
}

const notifyKindLabels = {
  email: 'E-mail',
  page: 'Page',
  netSend: 'Net send',
  eventLog: 'Windows Application event log'
} as const

/** Returns a suggested non-colliding copy name when destination already has a job with `name`. */
export function suggestedPromoteJobName(name: string, existingJobs: readonly string[]): string {
  const existing = new Set(existingJobs.map(item => item.trim().toLowerCase()))
  const base = name.trim() || 'New Job'
  const withSuffix = (suffix: string): string => {
    const head = base.slice(0, Math.max(0, agentLimits.nameChars - suffix.length)).trimEnd()
    return `${head}${suffix}`.slice(0, agentLimits.nameChars)
  }
  const first = withSuffix(' (Copy)')
  if (!existing.has(first.toLowerCase())) return first
  for (let n = 2; n < 1000; n++) {
    const candidate = withSuffix(` (Copy ${n})`)
    if (!existing.has(candidate.toLowerCase())) return candidate
  }
  return first
}

/**
 * Runs all Destination Preflight checks for Copy Job to Server.
 * - Platform subsystem compatibility is validated STRICTLY against `platformSubsystems` (`src/shared/agent/catalog.ts`).
 * - Platform feature gates are validated strictly against `agentGateOpen` (`src/shared/agent/catalog.ts`).
 * - Missing destination databases, proxies, operators, categories, SSISDB packages, job name collisions, and update-mode step deletions are surfaced clearly.
 */
export function runPromotePreflight(input: {
  readonly context: PromoteContext
  readonly destination: AgentJobDocumentModel
  readonly draft: AgentJobDraft
  readonly destinationServer?: string
  readonly destinationProduction?: boolean
  readonly ssisPackages?: Readonly<Record<string, PromoteSsisStatus>>
}): PromotePreflightReport {
  const { context, destination, draft, destinationServer, ssisPackages } = input
  const isProduction = input.destinationProduction ?? environmentPreset(context.destinationEnvironment) === 'Production'
  const platform = destination.platform
  const platformLabel = agentPlatformLabels[platform]
  const allowedByPlatform: readonly SubsystemId[] = platformSubsystems[platform]
  const serverSubsystems = destination.subsystems ? new Set(destination.subsystems.map(canonicalSubsystem)) : undefined
  const acceptedServiceKeys = new Set(context.acceptedServiceAccountKeys ?? [])
  const confirmedSsisEnvKeys = new Set(context.confirmedSsisEnvKeys ?? [])
  const confirmedRemovedStepIds = new Set(context.confirmedRemovedStepIds ?? [])
  const keptDestinationStepKeys = new Set(context.keptDestinationStepKeys ?? [])
  const splitHostPort = (raw: string): { readonly host: string; readonly port?: string } => {
    const match = /^(.*?),\s*(\d+)$/.exec(raw.trim())
    return match ? { host: match[1]!.trim().toLowerCase(), port: match[2]! } : { host: raw.trim().toLowerCase() }
  }
  const hostsMatch = (left: string, right: string): boolean => {
    const a = splitHostPort(left), b = splitHostPort(right)
    if (!a.host || !b.host || a.host !== b.host) return false
    return a.port !== undefined && b.port !== undefined ? a.port === b.port : true
  }
  const findings: PromotePreflightFinding[] = []

  // 1. Source/destination truncation check
  if (context.sourceModel.stepsTruncated) {
    findings.push({
      id: 'source:truncated',
      category: 'subsystem',
      severity: 'error',
      field: 'steps',
      title: 'Source job steps were truncated',
      message: `The source job has more than ${agentLimits.stepsPerJob} steps and could not be read whole.`,
      remediation: 'Use Script Job as CREATE to copy jobs with more than 50 steps.'
    })
  }
  if (context.mode === 'update' && destination.stepsTruncated) {
    findings.push({
      id: 'destination:truncated',
      category: 'subsystem',
      severity: 'error',
      field: 'steps',
      title: 'Destination job steps were truncated',
      message: `The destination job has more than ${agentLimits.stepsPerJob} steps, so its steps cannot be updated here.`,
      remediation: 'Use Script Job as CREATE or msdb.dbo.sp_update_jobstep in a query window to update jobs with more than 50 steps.'
    })
  }

  // 2. Destination job name collision (when updating an existing job, its own current name is not a collision)
  const trimmedName = draft.name.trim()
  const ownDestName = context.mode === 'update' ? destination.job?.name.trim().toLowerCase() : undefined
  if (
    trimmedName
    && trimmedName.toLowerCase() !== ownDestName
    && destination.jobs?.some(existing => existing.trim().toLowerCase() === trimmedName.toLowerCase())
  ) {
    findings.push({
      id: 'name:collision',
      category: 'name',
      severity: 'error',
      field: 'name',
      title: `Job "${trimmedName}" already exists on destination`,
      message: `A SQL Server Agent job named "${trimmedName}" already exists on the destination server.`,
      remediation: 'Rename this draft to create a new copy, or update the existing destination job instead.',
      missingName: trimmedName
    })
  }

  // 3. Per-step checks: platform subsystem compatibility (platformSubsystems), server subsystems, databases, proxies, SSISDB packages
  const destDatabases = destination.databases
  const destDatabaseSet = destDatabases ? new Set(destDatabases.map(db => db.toLowerCase())) : undefined
  const proxiesSupported = agentGateOpen('proxies', platform)

  draft.steps.steps.forEach((step, index) => {
    const stepNumber = index + 1
    const canonical = canonicalSubsystem(step.subsystem)
    const stepLabel = `Step ${stepNumber} '${step.name || `Step ${stepNumber}`}'`

    // 3a. Platform subsystem compatibility STRICTLY via `platformSubsystems`
    if (!(allowedByPlatform as readonly string[]).includes(canonical)) {
      findings.push({
        id: `subsystem:platform:${step.key}`,
        category: 'subsystem',
        severity: 'error',
        field: 'steps',
        title: `${stepLabel}: ${stepTypeShort(canonical)} is not supported on ${agentPlatformShortLabels[platform]}`,
        message: `${stepLabel} uses subsystem ${canonical} (${stepTypeShort(canonical)}), which ${platformLabel} cannot run. Supported on ${agentPlatformShortLabels[platform]}: ${allowedByPlatform.join(', ')}.`,
        remediation: `Edit ${stepLabel} to switch to a supported subsystem (${allowedByPlatform.join(', ')}) and rewrite its command, or remove the step before saving.`,
        stepKey: step.key,
        stepNumber,
        missingName: canonical
      })
    } else if (serverSubsystems && serverSubsystems.size > 0 && !serverSubsystems.has(canonical)) {
      findings.push({
        id: `subsystem:server:${step.key}`,
        category: 'subsystem',
        severity: 'error',
        field: 'steps',
        title: `${stepLabel}: ${stepTypeShort(canonical)} is not registered on destination`,
        message: `${stepLabel} uses ${canonical}, which is not listed in msdb.dbo.syssubsystems on the destination server.`,
        remediation: `Install/register the ${canonical} subsystem on destination or convert ${stepLabel} to an available step type.`,
        stepKey: step.key,
        stepNumber,
        missingName: canonical
      })
    }

    // 3b. Missing destination database (T-SQL steps or any step naming a database)
    const dbName = step.databaseName.trim()
    if (dbName && destDatabaseSet && destDatabaseSet.size > 0 && !destDatabaseSet.has(dbName.toLowerCase())) {
      findings.push({
        id: `database:missing:${step.key}`,
        category: 'database',
        severity: 'warning',
        field: 'steps',
        title: `${stepLabel}: database "${dbName}" not found on destination`,
        message: `Destination server does not list database "${dbName}". Saving this step will fail with msdb error 14262 unless the database exists or is remapped.`,
        remediation: `Select an existing destination database for ${stepLabel} or create "${dbName}" first.`,
        stepKey: step.key,
        stepNumber,
        missingName: dbName
      })
    }

    // 3c. Proxy compatibility / missing or cleared destination proxy (T-SQL steps never run under Agent proxies)
    if (canonical !== 'TSQL') {
      const sourceProxyName = context.sourceProxyNames[step.key]
      const destProxyName = context.destinationProxyNames?.[step.key] ?? (
        context.mode === 'update' && step.from !== undefined
          ? (() => {
              const orig = destination.steps.find(item => item.id === step.from)
              if (!orig?.proxyId) return undefined
              return destination.proxies?.find(item => item.id === orig.proxyId)?.name ?? `Proxy #${orig.proxyId}`
            })()
          : undefined
      )
      if (!proxiesSupported && (sourceProxyName || destProxyName || step.proxyId > 0)) {
        if (!acceptedServiceKeys.has(step.key)) {
          const proxyLabel = sourceProxyName ?? destProxyName ?? `Proxy #${step.proxyId}`
          findings.push({
            id: `proxy:unsupported:${step.key}`,
            category: 'platform',
            severity: 'error',
            field: 'steps',
            title: `${stepLabel}: Agent Proxies are not supported on ${agentPlatformShortLabels[platform]}`,
            message: `${stepLabel} ran under proxy "${proxyLabel}" on ${context.sourceServer}, but ${platformLabel} does not support SQL Server Agent proxies. Falling back to the SQL Server Agent Service Account requires explicit confirmation to prevent unintended privilege elevation.`,
            remediation: 'Confirm running this step under the SQL Server Agent Service Account, or adjust the step before saving.',
            stepKey: step.key,
            stepNumber,
            missingName: proxyLabel
          })
        }
      } else if (proxiesSupported && step.proxyId === 0 && !acceptedServiceKeys.has(step.key)) {
        if (sourceProxyName) {
          const sameName = destination.proxies?.find(item => item.name.toLowerCase() === sourceProxyName.toLowerCase())
          const eligible = !!sameName && sameName.enabled && sameName.subsystems.some(sub => canonicalSubsystem(sub) === canonical)
          const detail = eligible
            ? `Proxy "${sameName.name}" is available on destination for ${canonical}, but this step is set to the SQL Server Agent Service Account.`
            : sameName
              ? !sameName.enabled
                ? `Proxy "${sameName.name}" exists on destination but is disabled.`
                : `Proxy "${sameName.name}" exists on destination but is not granted to the ${canonical} subsystem.`
              : `Proxy "${sourceProxyName}" was not found on the destination server.`
          findings.push({
            id: `proxy:missing:${step.key}`,
            category: 'proxy',
            severity: 'error',
            field: 'steps',
            title: eligible
              ? `${stepLabel}: proxy "${sameName.name}" cleared to Agent Service Account`
              : `${stepLabel}: proxy "${sourceProxyName}" unavailable on destination`,
            message: `${detail} Falling back to the SQL Server Agent Service Account requires explicit confirmation to prevent unintended privilege elevation.`,
            remediation: 'Map this step to an active destination proxy, create the proxy on destination, or explicitly confirm running as the Agent Service Account.',
            stepKey: step.key,
            stepNumber,
            missingName: sourceProxyName
          })
        } else if (destProxyName) {
          findings.push({
            id: `proxy:cleared:${step.key}`,
            category: 'proxy',
            severity: 'error',
            field: 'steps',
            title: `${stepLabel}: destination proxy "${destProxyName}" would be cleared`,
            message: `This step currently runs under proxy "${destProxyName}" on destination, but this draft would move it to the SQL Server Agent Service Account. Clearing a least-privilege proxy requires explicit confirmation.`,
            remediation: 'Map this step to an active destination proxy or explicitly confirm running as the Agent Service Account.',
            stepKey: step.key,
            stepNumber,
            missingName: destProxyName
          })
        }
      } else if (proxiesSupported && step.proxyId > 0 && context.mode === 'update' && destProxyName) {
        const chosenProxyName = destination.proxies?.find(item => item.id === step.proxyId)?.name ?? `Proxy #${step.proxyId}`
        if (chosenProxyName.toLowerCase() !== destProxyName.toLowerCase()) {
          findings.push({
            id: `proxy:changed:${step.key}`,
            category: 'proxy',
            severity: 'info',
            field: 'steps',
            title: `${stepLabel}: proxy changes from "${destProxyName}" to "${chosenProxyName}"`,
            message: `On destination, ${stepLabel} currently runs under proxy "${destProxyName}", and this update maps it to "${chosenProxyName}".`,
            remediation: 'Verify that the mapped proxy has the intended privileges on destination, or change Run as on this step before saving.',
            stepKey: step.key,
            stepNumber,
            missingName: destProxyName
          })
        }
      }
    }

    // 3d. Destination SSISDB package verification, server targeting & environment reference checks (when destination supports SSIS)
    if (canonical === 'SSIS' && (allowedByPlatform as readonly string[]).includes('SSIS')) {
      const parsed = parseSsisCommand(step.command)
      if (parsed) {
        const path = ssisPackagePath(parsed)
        const lookupKey = `${parsed.folder}\\${parsed.project}\\${parsed.package}`
        const status = ssisPackages?.[lookupKey]
        if (status?.state === 'checking') {
          findings.push({
            id: `ssis:checking:${step.key}`,
            category: 'ssis',
            severity: 'info',
            field: 'steps',
            title: `${stepLabel}: checking SSISDB package…`,
            message: `Checking whether ${path} exists in SSISDB on the destination server.`,
            remediation: 'Wait for destination SSISDB verification to finish.',
            stepKey: step.key,
            stepNumber,
            ssisPath: path
          })
        } else if (status?.state === 'missing') {
          findings.push({
            id: `ssis:missing:${step.key}`,
            category: 'ssis',
            severity: 'warning',
            field: 'steps',
            title: `${stepLabel}: SSISDB package not found on destination`,
            message: `${path} could not be found in SSISDB on destination${status.reason ? ` (${status.reason})` : ''}.`,
            remediation: `Deploy ${parsed.project} to destination SSISDB or change the package on ${stepLabel}.`,
            stepKey: step.key,
            stepNumber,
            missingName: path,
            ssisPath: path
          })
        }

        const parsedServer = parsed.server.trim()
        const destServer = destinationServer?.trim() ?? ''
        const isLocalServer = !parsedServer || parsedServer === '.' || parsedServer.toLowerCase() === 'localhost' || parsedServer.toLowerCase() === '(local)'
        const matchesDestServer = !!destServer && hostsMatch(parsedServer, destServer)
        if (!isLocalServer && !matchesDestServer) {
          findings.push({
            id: `ssis:server:${step.key}`,
            category: 'ssis',
            severity: 'warning',
            field: 'steps',
            title: `${stepLabel}: SSIS command targets server "${parsedServer}"`,
            message: `${stepLabel} specifies /SERVER "${parsedServer}", which does not match destination server${destServer ? ` "${destServer}"` : ''}.`,
            remediation: `Update /SERVER on ${stepLabel} to "${destServer || '.'}" (or localhost) so the package executes on destination.`,
            stepKey: step.key,
            stepNumber,
            missingName: parsedServer,
            ssisPath: path
          })
        }

        const sourceEnvRef = context.sourceSsisEnvRefs?.[step.key]
        if (sourceEnvRef !== undefined && parsed.environmentReference !== undefined && parsed.environmentReference === sourceEnvRef && !confirmedSsisEnvKeys.has(step.key)) {
          findings.push({
            id: `ssis:envref:${step.key}`,
            category: 'ssis',
            severity: 'warning',
            field: 'steps',
            title: `${stepLabel}: SSIS environment reference #${parsed.environmentReference} is server-local`,
            message: `${stepLabel} references /ENVREFERENCE ${parsed.environmentReference}. SSISDB environment reference IDs are server-local IDENTITY values and must be remapped on destination.`,
            remediation: `Edit ${stepLabel} to select the destination SSISDB environment, clear the environment reference, or confirm if destination uses ID #${parsed.environmentReference}.`,
            stepKey: step.key,
            stepNumber,
            ssisPath: path
          })
        }
      } else {
        findings.push({
          id: `ssis:unparsed:${step.key}`,
          category: 'ssis',
          severity: 'warning',
          field: 'steps',
          title: `${stepLabel}: SSIS command could not be parsed for automatic verification`,
          message: `${stepLabel} uses an SSIS command format that could not be parsed for automatic destination SSISDB verification.`,
          remediation: `Review ${stepLabel}'s SSIS command, /SERVER target, and package path manually before saving.`,
          stepKey: step.key,
          stepNumber
        })
      }
    }
  })

  // 3e. Update-mode destination-only step deletions (blocking on Production until confirmed)
  if (context.mode === 'update' && !destination.stepsTruncated) {
    for (const destStep of removedDestinationSteps(destination, draft)) {
      const confirmed = confirmedRemovedStepIds.has(destStep.id)
      if (confirmed) {
        findings.push({
          id: `step:removed:confirmed:${destStep.id}`,
          category: 'steps',
          severity: 'info',
          field: 'steps',
          title: `Confirmed removal: destination step ${destStep.id} '${destStep.name}'`,
          message: `Destination step ${destStep.id} '${destStep.name}' will be deleted when you save this update.`,
          remediation: 'Keep the destination step if you changed your mind before saving.',
          stepNumber: destStep.id,
          removedStepId: destStep.id,
          missingName: destStep.name
        })
      } else {
        findings.push({
          id: `step:removed:${destStep.id}`,
          category: 'steps',
          severity: isProduction ? 'error' : 'warning',
          field: 'steps',
          title: `Destination step ${destStep.id} '${destStep.name}' will be deleted`,
          message: `Step ${destStep.id} '${destStep.name}' exists on the destination job but is not matched by any step in this update draft. Saving will delete it from ${isProduction ? 'Production' : 'the destination job'}.`,
          remediation: `Confirm removing '${destStep.name}', or keep the destination step in this draft before saving.`,
          stepNumber: destStep.id,
          removedStepId: destStep.id,
          missingName: destStep.name
        })
      }
    }

    if (keptDestinationStepKeys.size > 0) {
      const flow = stepsFlow(draft.steps)
      const sourceSteps = initialAgentJobDraft(context.sourceModel).steps
      const sourceFlow = stepsFlow(sourceSteps)
      const sourceUnreachableNames = new Set(
        sourceSteps.steps
          .filter((_, idx) => flowNeverRuns(sourceFlow, idx))
          .map(step => step.name.trim().toLowerCase())
      )
      draft.steps.steps.forEach((step, index) => {
        if (!flowNeverRuns(flow, index)) return
        const isKept = keptDestinationStepKeys.has(step.key)
        if (!isKept && sourceUnreachableNames.has(step.name.trim().toLowerCase())) return
        const stepNumber = index + 1
        const stepLabel = `Step ${stepNumber} '${step.name || `Step ${stepNumber}`}'`
        findings.push({
          id: `step:kept:unreachable:${step.key}`,
          category: 'steps',
          severity: isProduction ? 'error' : 'warning',
          field: 'steps',
          title: isKept
            ? `${stepLabel}: kept destination step never runs`
            : `${stepLabel}: step never runs after keeping destination step`,
          message: isKept
            ? `${stepLabel} was kept from the destination job, but no reachable step flows to it, so it will be skipped on every scheduled run.`
            : `${stepLabel} is unreachable after keeping a destination step, so it will be skipped on every scheduled run.`,
          remediation: `Update a preceding step's On success or On failure action to reach ${stepLabel}, or make it the Start step.`,
          stepKey: step.key,
          stepNumber,
          missingName: step.name
        })
      })
    }
  }

  // 4. Missing destination category
  if (draft.category.trim() && destination.categories.length > 0 && !destination.categories.some(cat => cat.toLowerCase() === draft.category.trim().toLowerCase())) {
    findings.push({
      id: 'category:missing',
      category: 'category',
      severity: 'warning',
      field: 'category',
      title: `Category "${draft.category}" not found on destination`,
      message: `Job category "${draft.category}" does not exist on the destination server.`,
      remediation: `Map to an existing category (such as ${uncategorizedCategory}) or create the category on destination first.`,
      missingName: draft.category
    })
  }

  // 5. Missing destination operators & platform-unsupported notification channels
  const operators: readonly AgentJobOperator[] | undefined = destination.operators
  const checkNotify = (kind: 'email' | 'page' | 'netSend', level: AgentNotifyLevel, operatorName: string, gate: 'emailNotifications' | 'pagerNotifications' | 'netSendNotifications') => {
    if (level === 0) return
    if (!agentGateOpen(gate, platform)) {
      findings.push({
        id: `notify:platform:${kind}`,
        category: 'platform',
        severity: 'warning',
        field: kind,
        title: `${notifyKindLabels[kind]} notifications are not available on ${agentPlatformShortLabels[platform]}`,
        message: `This job has ${notifyKindLabels[kind]} notification enabled (${notifyLevelLabel(level)}), which ${platformLabel} does not support.`,
        remediation: `Set ${notifyKindLabels[kind]} notification to Never before saving.`,
        notifyKind: kind
      })
      return
    }
    const trimmedOp = operatorName.trim()
    if (trimmedOp && operators && !operators.some(op => op.name.toLowerCase() === trimmedOp.toLowerCase())) {
      findings.push({
        id: `operator:missing:${kind}`,
        category: 'operator',
        severity: 'warning',
        field: kind,
        title: `${notifyKindLabels[kind]} operator "${trimmedOp}" not found on destination`,
        message: `Operator "${trimmedOp}" does not exist on the destination server.`,
        remediation: `Map ${notifyKindLabels[kind]} notification to an existing destination operator, create "${trimmedOp}", or set to Never.`,
        missingName: trimmedOp,
        notifyKind: kind
      })
    }
  }
  checkNotify('email', draft.emailLevel, draft.emailOperator, 'emailNotifications')
  checkNotify('page', draft.pageLevel, draft.pageOperator, 'pagerNotifications')
  checkNotify('netSend', draft.netSendLevel, draft.netSendOperator, 'netSendNotifications')

  if (draft.eventLogLevel !== 0 && !agentGateOpen('eventLogNotifications', platform)) {
    findings.push({
      id: 'notify:platform:eventLog',
      category: 'platform',
      severity: 'warning',
      field: 'eventLog',
      title: `Windows event log notifications are not available on ${agentPlatformShortLabels[platform]}`,
      message: `Write to Windows Application event log is set (${notifyLevelLabel(draft.eventLogLevel)}), which ${platformLabel} does not support.`,
      remediation: 'Set Windows Application event log notification to Never.',
      notifyKind: 'eventLog'
    })
  }

  // 6. Schedule platform gate (CPU idle schedules are not available on Managed Instance)
  if (!agentGateOpen('cpuIdleSchedules', platform)) {
    for (const entry of draft.schedules) {
      if (!entry.remove && entry.fields.freqType === freq.idle) {
        findings.push({
          id: `schedule:cpuIdle:${entry.key}`,
          category: 'schedule',
          severity: 'error',
          field: 'schedules',
          title: `Schedule "${entry.fields.name || 'Unnamed'}" uses CPU idle trigger`,
          message: `"Start whenever the CPUs become idle" schedules are not supported on ${platformLabel}.`,
          remediation: 'Change this schedule to a supported frequency (Daily, Weekly, Monthly, One time) or remove it.'
        })
      }
    }
  }

  // 7. Alerts notice (alerts belong to a single job and are not available on Linux / Managed Instance)
  const sourceAlerts = context.sourceModel.alerts ?? []
  if (sourceAlerts.length > 0) {
    const alertsSupported = agentGateOpen('alerts', platform)
    findings.push({
      id: 'alerts:notCopied',
      category: 'alerts',
      severity: alertsSupported ? 'info' : 'warning',
      field: 'alerts',
      title: alertsSupported
        ? `${sourceAlerts.length} source ${sourceAlerts.length === 1 ? 'alert' : 'alerts'} not copied automatically`
        : `${sourceAlerts.length} source ${sourceAlerts.length === 1 ? 'alert' : 'alerts'} unsupported on ${agentPlatformShortLabels[platform]}`,
      message: alertsSupported
        ? `Alerts (${sourceAlerts.map(a => a.name).join(', ')}) are server-specific and are not copied automatically.`
        : `${platformLabel} does not support SQL Server Agent Alerts (${sourceAlerts.map(a => a.name).join(', ')} will not be copied).`,
      remediation: alertsSupported
        ? 'After creating the job on destination, attach or recreate alerts from Notifications & Alerts.'
        : 'Use Azure Monitor or external alerting for equivalent triggers on this platform.'
    })
  }

  const blockingCount = findings.filter(item => item.severity === 'error').length
  const warningCount = findings.filter(item => item.severity === 'warning').length
  const infoCount = findings.filter(item => item.severity === 'info').length

  return {
    destinationPlatform: platform,
    findings,
    blockingCount,
    warningCount,
    infoCount,
    ready: blockingCount === 0
  }
}

// --- Commands ----------------------------------------------------------------------------------------------------------

export type JobPromoteCommandId = 'agent.compareJob' | 'agent.copyJobToServer'

export interface JobPromoteCommandEntry {
  readonly title: string
  readonly category: 'SQL Server Agent'
  readonly icon: 'git-compare' | 'export'
  readonly keywords: readonly string[]
  readonly precondition: string
  readonly unavailableHint: string
  readonly menus?: readonly {
    readonly menu: 'explorer.context' | 'agent.jobs.context'
    readonly title?: string
    readonly group: string
    readonly order: number
    readonly mnemonic?: string
    readonly when?: string
  }[]
}

export function jobPromoteCommandEntries(): { readonly [K in JobPromoteCommandId]: JobPromoteCommandEntry } {
  return {
    'agent.compareJob': {
      title: 'Compare Job Across Servers…',
      category: 'SQL Server Agent',
      icon: 'git-compare',
      keywords: ['agent', 'job', 'compare', 'diff', 'server', 'servers', 'steps', 'schedules', 'promote', 'sqlserveragent'],
      precondition: 'backendReady && hasConnection',
      unavailableHint: 'Connect to an Agent-capable SQL Server first.',
      menus: [
        {
          menu: 'explorer.context',
          title: 'Compare Job…',
          group: '2_job',
          order: 10,
          mnemonic: 'o',
          when: "explorerNode == 'agentJob' && !explorerServerLost && !explorerMultiSelected"
        },
        {
          menu: 'agent.jobs.context',
          title: 'Compare Job…',
          group: '1_open',
          order: 3,
          mnemonic: 'm'
        }
      ]
    },
    'agent.copyJobToServer': {
      title: 'Copy Job to Server…',
      category: 'SQL Server Agent',
      icon: 'export',
      keywords: ['agent', 'job', 'copy', 'promote', 'deploy', 'migrate', 'transfer', 'server', 'sqlserveragent'],
      precondition: 'backendReady && hasConnection',
      unavailableHint: 'Connect to an Agent-capable SQL Server first.',
      menus: [
        {
          menu: 'explorer.context',
          title: 'Copy Job to Server…',
          group: '2_job',
          order: 11,
          mnemonic: 'y',
          when: "explorerNode == 'agentJob' && !explorerServerLost && !explorerMultiSelected"
        },
        {
          menu: 'agent.jobs.context',
          title: 'Copy Job to Server…',
          group: '1_open',
          order: 4,
          mnemonic: 'y'
        }
      ]
    }
  }
}
