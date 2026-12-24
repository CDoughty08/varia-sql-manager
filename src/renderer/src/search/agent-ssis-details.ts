import { alertKindLabels, notifyEmail, notifyNetSend, notifyPager, type AgentAlertDocumentModel } from '../../../shared/actions/agent-alert.ts'
import type { AgentJobDocumentModel } from '../../../shared/actions/agent-job.ts'
import type { AgentOperatorDocumentModel } from '../../../shared/actions/agent-operator.ts'
import type { AgentProxyDocumentModel } from '../../../shared/actions/agent-proxy.ts'
import type { AgentSchedulesModel } from '../../../shared/actions/agent-schedule.ts'
import { lastRunOutcomes, stepActions, subsystems } from '../../../shared/agent/catalog.ts'
import { scheduleSentence } from '../../../shared/agent/schedule.ts'
import type { ObjectSearchHit } from '../../../shared/explorer/search.ts'
import type { LocalTableData } from '../../../shared/results/local-table.ts'
import { operationStatuses, validationStatuses } from '../../../shared/ssis/catalog.ts'
import type { SsisEnvironmentModel, SsisModel, SsisPackageRunsModel, SsisParameter, SsisProjectModel } from '../../../shared/ssis/schema.ts'
import type { FactItem } from '../kit/FactGrid'
import { dateText } from '../properties/fields'

/** Masked display placeholder for sensitive SSIS parameters and environment variables. */
export const sensitiveMask = '••••••••'

export type DetailsTable = LocalTableData

const subsystemLabel = (id: string | undefined): string => {
  if (!id) return ''
  return subsystems.find(item => item.id.toLowerCase() === id.toLowerCase())?.label ?? id
}

const stepActionLabel = (code: number | undefined, targetStep?: number): string => {
  if (code === undefined) return ''
  if (code === 4 && targetStep) return `Go to step ${targetStep}`
  return stepActions.find(item => item.code === code)?.label ?? String(code)
}

const outcomeLabel = (code: number | undefined): string => {
  if (code === undefined) return ''
  return lastRunOutcomes.find(item => item.code === code)?.label ?? ''
}

const operationStatusLabel = (code: number): string => operationStatuses.find(item => item.code === code)?.label ?? String(code)
const validationLabel = (code: string | undefined): string => {
  if (!code) return ''
  return validationStatuses.find(item => item.code === code)?.label ?? code
}
const sameName = (left: string | undefined, right: string | undefined): boolean =>
  !!left && !!right && left.toLowerCase() === right.toLowerCase()

const notifyMethodsLabel = (bits: number): string => {
  const methods = [bits & notifyEmail ? 'E-mail' : '', bits & notifyPager ? 'Pager' : '', bits & notifyNetSend ? 'Net send' : ''].filter(Boolean)
  return methods.join(', ')
}

/** A date as the other hits show theirs (`dateText`). Agent's are the server's own local time, with no offset; one with an offset (SSISDB's) shows in this computer's time. */
const formatTimestamp = (value: string | undefined): string => {
  const parsed = value && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN
  return dateText(Number.isFinite(parsed) ? new Date(parsed - new Date(parsed).getTimezoneOffset() * 60_000).toISOString() : value)
}

const formatDuration = (started?: string, ended?: string): string => {
  if (!started || !ended) return ''
  const ms = Date.parse(ended) - Date.parse(started)
  if (!Number.isFinite(ms) || ms < 0) return ''
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60), rem = sec % 60
  return min < 60 ? `${min}m ${rem}s` : `${Math.floor(min / 60)}h ${min % 60}m`
}

const compactFacts = (rows: readonly (FactItem | undefined)[]): FactItem[] => rows.filter((row): row is FactItem => !!row && row.value !== '')

export function agentJobFacts(model: AgentJobDocumentModel): FactItem[] {
  const job = model.job
  if (!job) return []
  const last = job.lastRun ? [formatTimestamp(job.lastRun), outcomeLabel(job.lastOutcome)].filter(Boolean).join(' · ') : ''
  const description = job.description && job.description.trim().toLowerCase() !== 'no description available.' ? job.description.trim() : ''
  return compactFacts([
    { id: 'aj-status', label: 'Status', value: job.enabled ? 'Enabled' : 'Disabled' },
    { id: 'aj-category', label: 'Category', value: job.category },
    { id: 'aj-owner', label: 'Owner', value: job.owner, mono: true },
    { id: 'aj-steps', label: 'Steps', value: String(model.steps.length) },
    { id: 'aj-schedules', label: 'Schedules', value: String(model.schedules?.length ?? 0) },
    last ? { id: 'aj-last', label: 'Last run', value: last } : undefined,
    job.modified ? { id: 'aj-mod', label: 'Last modified', value: formatTimestamp(job.modified) } : undefined,
    description ? { id: 'aj-desc', label: 'Description', value: description } : undefined
  ])
}

export function agentJobStepFacts(model: AgentJobDocumentModel, stepName: string): FactItem[] {
  const step = model.steps.find(item => item.name === stepName) ?? model.steps.find(item => item.name.toLowerCase() === stepName.toLowerCase())
  if (!step) return []
  const proxyName = step.proxyId ? model.proxies?.find(proxy => proxy.id === step.proxyId)?.name : undefined
  return compactFacts([
    { id: 'as-id', label: 'Step', value: `#${step.id}` },
    { id: 'as-type', label: 'Subsystem', value: subsystemLabel(step.subsystem) },
    step.databaseName ? { id: 'as-db', label: 'Database', value: step.databaseName, mono: true } : undefined,
    proxyName ? { id: 'as-proxy', label: 'Run as', value: proxyName, mono: true } : undefined,
    step.onSuccessAction ? { id: 'as-ok', label: 'On success', value: stepActionLabel(step.onSuccessAction, step.onSuccessStepId) } : undefined,
    step.onFailAction ? { id: 'as-fail', label: 'On failure', value: stepActionLabel(step.onFailAction, step.onFailStepId) } : undefined,
    step.retryAttempts ? { id: 'as-retry', label: 'Retries', value: `${step.retryAttempts} (every ${step.retryInterval ?? 0} min)` } : undefined
  ])
}

export function agentJobStepsTable(model: AgentJobDocumentModel): DetailsTable {
  return {
    columns: [{ name: '#', kind: 'number' }, { name: 'Step' }, { name: 'Type' }, { name: 'Database' }, { name: 'On success' }],
    rows: model.steps.map(step => [String(step.id), step.name, subsystemLabel(step.subsystem), step.databaseName || null, stepActionLabel(step.onSuccessAction, step.onSuccessStepId) || null])
  }
}

export function agentJobSchedulesTable(model: AgentJobDocumentModel): DetailsTable {
  return {
    columns: [{ name: 'Schedule' }, { name: 'Status' }, { name: 'Frequency' }],
    rows: (model.schedules ?? []).map(schedule => [schedule.name, schedule.enabled ? 'Enabled' : 'Disabled', scheduleSentence(schedule)])
  }
}

export function agentScheduleDetails(model: AgentSchedulesModel, name: string): { readonly facts: FactItem[]; readonly jobsTable?: DetailsTable } {
  const exact = model.schedules.filter(item => item.name === name)
  const matches = exact.length ? exact : model.schedules.filter(item => sameName(item.name, name))
  const schedule = matches[0]
  if (!schedule) return { facts: [] }
  const facts = compactFacts([
    { id: 'sc-status', label: 'Status', value: schedule.enabled ? 'Enabled' : 'Disabled' },
    { id: 'sc-when', label: 'Frequency', value: scheduleSentence(schedule) },
    schedule.owner ? { id: 'sc-owner', label: 'Owner', value: schedule.owner, mono: true } : undefined,
    { id: 'sc-jobs', label: 'Attached jobs', value: String(schedule.jobCount) },
    matches.length > 1 ? { id: 'sc-dups', label: 'Same-name schedules', value: `${matches.length} schedules share this name (showing first)` } : undefined,
    schedule.modified ? { id: 'sc-mod', label: 'Last modified', value: formatTimestamp(schedule.modified) } : undefined
  ])
  if (!model.links || !model.jobs) return { facts }
  const jobById = new Map(model.jobs.map(job => [job.id.toLowerCase(), job]))
  const attached = model.links
    .filter(link => link.scheduleId === schedule.id)
    .map(link => jobById.get(link.jobId.toLowerCase()))
    .filter((job): job is NonNullable<typeof job> => !!job)
  return {
    facts,
    jobsTable: {
      columns: [{ name: 'Job' }, { name: 'Status' }, { name: 'Owner' }],
      rows: attached.map(job => [job.name, job.enabled ? 'Enabled' : 'Disabled', job.owner])
    }
  }
}

export function agentAlertDetails(model: AgentAlertDocumentModel): { readonly facts: FactItem[]; readonly notificationsTable: DetailsTable } {
  const alert = model.alert
  const trigger = !alert ? '' : alert.kind === 'performance' ? alert.condition.replaceAll('|', ' · ')
    : alert.kind === 'wmi' ? `${alert.wmiNamespace}: ${alert.wmiQuery}`
    : alert.messageId > 0 ? `Error ${alert.messageId}` : alert.severity > 0 ? `Severity ${alert.severity}` : ''
  const facts = !alert ? [] : compactFacts([
    { id: 'aa-status', label: 'Status', value: alert.enabled ? 'Enabled' : 'Disabled' },
    { id: 'aa-kind', label: 'Alert type', value: alertKindLabels[alert.kind] },
    trigger ? { id: 'aa-trigger', label: 'Trigger', value: trigger } : undefined,
    alert.database ? { id: 'aa-db', label: 'Database', value: alert.database, mono: true } : undefined,
    alert.jobName ? { id: 'aa-job', label: 'Response job', value: alert.jobName, mono: true } : undefined,
    { id: 'aa-count', label: 'Occurrences', value: String(alert.occurrences) },
    alert.lastOccurred ? { id: 'aa-last', label: 'Last occurred', value: formatTimestamp(alert.lastOccurred) } : undefined,
    alert.message ? { id: 'aa-msg', label: 'Notification', value: alert.message } : undefined
  ])
  return {
    facts,
    notificationsTable: {
      columns: [{ name: 'Operator' }, { name: 'Methods' }],
      rows: model.notifications.map(row => [row.operator, notifyMethodsLabel(row.methods)])
    }
  }
}

export function agentOperatorDetails(model: AgentOperatorDocumentModel): { readonly facts: FactItem[]; readonly jobsTable?: DetailsTable } {
  const operator = model.operator
  const facts = !operator ? [] : compactFacts([
    { id: 'ao-status', label: 'Status', value: operator.enabled ? 'Enabled' : 'Disabled' },
    operator.email ? { id: 'ao-email', label: 'E-mail', value: operator.email, mono: true } : undefined,
    operator.pager ? { id: 'ao-pager', label: 'Pager', value: operator.pager, mono: true } : undefined,
    operator.netSend ? { id: 'ao-net', label: 'Net send', value: operator.netSend, mono: true } : undefined,
    operator.lastEmail ? { id: 'ao-last', label: 'Last e-mailed', value: formatTimestamp(operator.lastEmail) } : undefined
  ])
  if (!model.jobs) return { facts }
  const notified = !operator ? [] : model.jobs.flatMap(job => {
    const methods = [
      sameName(job.email, operator.name) ? 'E-mail' : '',
      sameName(job.page, operator.name) ? 'Pager' : '',
      sameName(job.netSend, operator.name) ? 'Net send' : ''
    ].filter(Boolean)
    return methods.length ? [[job.name, methods.join(', ')] as const] : []
  })
  return {
    facts,
    jobsTable: {
      columns: [{ name: 'Job' }, { name: 'Methods' }],
      rows: notified
    }
  }
}

export function agentProxyDetails(model: AgentProxyDocumentModel): { readonly facts: FactItem[]; readonly referencesTable?: DetailsTable } {
  const proxy = model.proxy
  const subsystemNames = !proxy ? [] : proxy.subsystems.map(id => model.subsystems.find(sub => sub.id === id)?.name ?? String(id))
  const facts = !proxy ? [] : compactFacts([
    { id: 'ap-status', label: 'Status', value: proxy.enabled ? 'Enabled' : 'Disabled' },
    { id: 'ap-cred', label: 'Credential', value: proxy.credentialIdentity ? `${proxy.credential} (${proxy.credentialIdentity})` : proxy.credential, mono: true },
    subsystemNames.length ? { id: 'ap-subs', label: 'Subsystems', value: subsystemNames.join(', ') } : undefined,
    { id: 'ap-princ', label: 'Principals', value: String(proxy.principals.length) },
    proxy.description ? { id: 'ap-desc', label: 'Description', value: proxy.description } : undefined
  ])
  if (!model.references) return { facts }
  return {
    facts,
    referencesTable: {
      columns: [{ name: 'Job' }, { name: '#', kind: 'number' }, { name: 'Step' }, { name: 'Subsystem' }],
      rows: model.references.map(ref => [ref.job, String(ref.stepId), ref.step, subsystemLabel(ref.subsystem)])
    }
  }
}

function formatParameterValue(param: SsisParameter): string {
  if (param.sensitive) return sensitiveMask
  if (param.valueType === 'R' && param.variable) return `→ ${param.variable}`
  return param.value ?? param.designDefault ?? ''
}

export function ssisModelFacts(model: SsisModel, hit: ObjectSearchHit): FactItem[] {
  const { object } = hit
  if (object.kind === 'ssisParameter' && (model.view === 'project' || model.view === 'package')) {
    const param = model.parameters.find(item => item.name === object.name) ?? model.parameters.find(item => item.name.toLowerCase() === (object.name ?? '').toLowerCase())
    if (!param) return []
    return compactFacts([
      { id: 'sp-type', label: 'Data type', value: param.dataType, mono: true },
      { id: 'sp-sens', label: 'Sensitive', value: param.sensitive ? 'Yes' : 'No' },
      { id: 'sp-req', label: 'Required', value: param.required ? 'Yes' : 'No' },
      { id: 'sp-val', label: param.valueType === 'R' ? 'Bound variable' : 'Value', value: formatParameterValue(param), mono: !param.sensitive },
      param.description ? { id: 'sp-desc', label: 'Description', value: param.description } : undefined
    ])
  }
  if (object.kind === 'ssisEnvironmentVariable' && model.view === 'environment') {
    const variable = model.variables.find(item => item.name === object.name) ?? model.variables.find(item => item.name.toLowerCase() === (object.name ?? '').toLowerCase())
    if (!variable) return []
    return compactFacts([
      { id: 'sv-type', label: 'Data type', value: variable.type, mono: true },
      { id: 'sv-sens', label: 'Sensitive', value: variable.sensitive ? 'Yes' : 'No' },
      { id: 'sv-val', label: 'Value', value: variable.sensitive ? sensitiveMask : (variable.value ?? ''), mono: !variable.sensitive },
      variable.description ? { id: 'sv-desc', label: 'Description', value: variable.description } : undefined
    ])
  }
  if (model.view === 'folder') {
    return compactFacts([
      { id: 'sf-by', label: 'Created by', value: model.createdBy, mono: true },
      { id: 'sf-at', label: 'Created', value: formatTimestamp(model.created) },
      { id: 'sf-proj', label: 'Projects', value: String(model.projects) },
      { id: 'sf-env', label: 'Environments', value: String(model.environments) },
      model.description ? { id: 'sf-desc', label: 'Description', value: model.description } : undefined
    ])
  }
  if (model.view === 'project') {
    return compactFacts([
      { id: 'spj-by', label: 'Deployed by', value: model.deployedBy, mono: true },
      { id: 'spj-at', label: 'Last deployed', value: formatTimestamp(model.deployed) },
      { id: 'spj-pkg', label: 'Packages', value: String(model.packages.length) },
      { id: 'spj-par', label: 'Parameters', value: String(model.parameters.length) },
      { id: 'spj-ref', label: 'References', value: String(model.references.length) },
      model.validationStatus ? { id: 'spj-val', label: 'Validation', value: validationLabel(model.validationStatus) } : undefined,
      model.description ? { id: 'spj-desc', label: 'Description', value: model.description } : undefined
    ])
  }
  if (model.view === 'package') {
    return compactFacts([
      { id: 'spk-ver', label: 'Version', value: model.version, mono: true },
      { id: 'spk-par', label: 'Parameters', value: String(model.parameters.length) },
      model.validationStatus ? { id: 'spk-val', label: 'Validation', value: validationLabel(model.validationStatus) } : undefined,
      model.description ? { id: 'spk-desc', label: 'Description', value: model.description } : undefined
    ])
  }
  if (model.view === 'environment') {
    return compactFacts([
      { id: 'se-by', label: 'Created by', value: model.createdBy, mono: true },
      { id: 'se-at', label: 'Created', value: formatTimestamp(model.created) },
      { id: 'se-vars', label: 'Variables', value: String(model.variables.length) },
      model.description ? { id: 'se-desc', label: 'Description', value: model.description } : undefined
    ])
  }
  return []
}

export function ssisParametersTable(parameters: readonly SsisParameter[]): DetailsTable {
  return {
    columns: [{ name: 'Parameter' }, { name: 'Type' }, { name: 'Required' }, { name: 'Value' }],
    rows: parameters.map(param => [param.name, param.dataType, param.required ? 'Yes' : 'No', formatParameterValue(param) || null])
  }
}

export function ssisPackagesTable(project: SsisProjectModel): DetailsTable {
  return {
    columns: [{ name: 'Package' }, { name: 'Role' }, { name: 'Version' }, { name: 'Description' }],
    rows: project.packages.map(pkg => [pkg.name, pkg.entryPoint ? 'Entry point' : 'Child', pkg.version, pkg.description ?? null])
  }
}

export function ssisReferencesTable(project: SsisProjectModel): DetailsTable {
  return {
    columns: [{ name: 'Environment' }, { name: 'Folder' }, { name: 'Type' }, { name: 'Validation' }],
    rows: project.references.map(ref => [ref.environment, ref.folder ?? project.folder, ref.type === 'A' ? 'Absolute' : 'Relative', validationLabel(ref.validationStatus) || null])
  }
}

export function ssisVariablesTable(environment: SsisEnvironmentModel): DetailsTable {
  return {
    columns: [{ name: 'Variable' }, { name: 'Type' }, { name: 'Sensitive' }, { name: 'Value' }, { name: 'Description' }],
    rows: environment.variables.map(variable => [variable.name, variable.type, variable.sensitive ? 'Yes' : 'No', variable.sensitive ? sensitiveMask : (variable.value ?? null), variable.description ?? null])
  }
}

export function ssisRunsTable(runs: SsisPackageRunsModel): DetailsTable {
  return {
    columns: [{ name: 'Execution', kind: 'number' }, { name: 'Status' }, { name: 'Started' }, { name: 'Duration' }, { name: 'Errors', kind: 'number' }, { name: 'Warnings', kind: 'number' }],
    rows: runs.runs.map(run => [String(run.id), operationStatusLabel(run.status), formatTimestamp(run.started ?? run.created) || null, formatDuration(run.started, run.ended) || null, String(run.errors ?? 0), String(run.warnings ?? 0)])
  }
}
