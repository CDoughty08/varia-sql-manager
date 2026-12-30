// The SQL Server Agent alert document (AG-7, docs/sql-server-agent.md › Alerts): one screen of When / Then / Options, the alert's history
// in the header, the counter's current values beside a performance condition, and operator chips with an inline new operator.
// AlertOperatorDocumentService keeps every state; this only draws it.
import { useRef, useState } from 'react'
import {
  alertComparators, alertKindLabels, alertKindsOffered, agentAlertText, blankInstanceRefused, changedAgentAlertFields, notifyEmail, notifyNetSend, notifyPager,
  type AgentAlertDocumentModel, type AgentAlertDraft, type AgentAlertField, type AgentAlertKind, type AgentAlertProblem, type AgentComparator
} from '../../../shared/actions/agent-alert.ts'
import { agentLimits } from '../../../shared/agent/catalog.ts'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { resizeScript, saveVerbLabel, setScriptOpen, worstProblem } from '../kit/document-frame'
import { type Verb } from '../kit/DocumentFrame'
import FactGrid from '../kit/FactGrid'
import { useFocusNext, useFocusWhenRead } from '../kit/held-focus'
import InlineError from '../kit/InlineError'
import ObjectInspectorFrame, { type InspectorTab } from '../kit/ObjectInspectorFrame'
import PropertyField, { FieldHints, FieldHintStrip, fieldAria } from '../kit/PropertyField'
import Segmented from '../kit/Segmented'
import Skeleton from '../kit/Skeleton'
import StatusPill from '../kit/StatusPill'
import Switch from '../kit/Switch'
import { agentDocumentArgs } from './document-args'
import { errorInDocument } from './document-feedback'
import ReloadQuestion from './ReloadQuestion'
import DocumentState, { keptNotice, unreadNotice, useDocumentLive } from './DocumentState'
import { type AgentObjectState, type AlertDocumentService } from './AlertOperatorDocumentService'

type State = AgentObjectState<AgentAlertDocumentModel, AgentAlertDraft>
interface Props {
  readonly state: State
  readonly model: AgentAlertDocumentModel
  readonly draft: AgentAlertDraft
  readonly editable: boolean
  readonly problems: readonly AgentAlertProblem[]
  readonly changed: ReadonlySet<AgentAlertField>
  readonly service: AlertDocumentService
}
const fieldId = (documentId: string, key: string) => `agent-alert-${documentId}-${key}`
function fieldText(field: AgentAlertField, problems: readonly AgentAlertProblem[]): { error?: string; note?: string } {
  const own = problems.filter(problem => problem.field === field)
  const error = own.find(problem => problem.severity === 'error')?.message
  const warnings = own.filter(problem => problem.severity === 'warning').map(problem => problem.message)
  return { ...error ? { error } : {}, ...warnings.length ? { note: warnings.join(' ') } : {} }
}
export const methodChoices = [{ bit: notifyEmail, label: 'E-mail', short: 'E' }, { bit: notifyPager, label: 'Pager', short: 'P' }, { bit: notifyNetSend, label: 'Net send', short: 'N' }] as const

function WhenSection({ state, model, draft, editable, problems, changed, service }: Props) {
  const update = (patch: Partial<AgentAlertDraft>) => service.updateDraft(state.id, current => ({ ...current, ...patch }))
  const ids = { name: fieldId(state.id, 'name'), kind: fieldId(state.id, 'kind'), when: fieldId(state.id, 'when'), database: fieldId(state.id, 'database'), keyword: fieldId(state.id, 'keyword'), enabled: fieldId(state.id, 'enabled') }
  const kinds: AgentAlertKind[] = model.alert ? [model.alert.kind] : alertKindsOffered(model.platform)
  const wmi = draft.kind === 'wmi', roomy = !model.alert || state.created
  const isChanged = (field: AgentAlertField) => changed.has(field)
  const name = { description: 'The alert\'s name, unique on this server.', ...fieldText('name', problems) }
  const database = { description: 'Only events in this database; all databases when empty.', ...fieldText('database', problems) }
  const keyword = { description: 'Only events whose message contains this text.', ...fieldText('keyword', problems) }
  const when = { description: draft.kind === 'performance' ? agentAlertText.countersHint : 'The error number or the severity the alert raises on.', ...fieldText('when', problems), ...wmi ? { note: agentAlertText.wmiReadOnly } : {} }
  const objects = [...new Set((model.counters ?? []).map(counter => counter.object))]
  const counters = (model.counters ?? []).filter(counter => counter.object === draft.object).map(counter => counter.counter)
  const reading = state.counters?.key === `${draft.object}|${draft.counter}` ? state.counters : undefined
  return <div className="properties-fields agent-alert-when">
    <PropertyField id={ids.name} label="Name" changed={isChanged('name')} {...name} onLeave={() => service.leaveField(state.id, 'name')} {...roomy ? { reserve: agentAlertText.nameRequired } : {}}>
      <input id={ids.name} className="property-input" type="text" maxLength={agentLimits.nameChars} spellCheck={false} value={draft.name} disabled={!editable} data-agent-object-focus={!model.alert || undefined}
        data-changed={isChanged('name') || undefined} {...fieldAria(ids.name, { ...name, changed: isChanged('name') })} onChange={event => update({ name: event.target.value })} />
    </PropertyField>
    <PropertyField id={ids.enabled} label="Enabled" changed={isChanged('enabled')} description="A disabled alert does not respond to its event.">
      <Switch id={ids.enabled} checked={draft.enabled} states={{ on: 'Enabled', off: 'Disabled' }} disabled={!editable} changed={isChanged('enabled')} onChange={checked => update({ enabled: checked })} />
    </PropertyField>
    <PropertyField id={ids.kind} label="Type" description={model.alert ? agentAlertText.kindFixed : 'What the alert watches.'}>
      <select id={ids.kind} className="property-input" value={draft.kind} disabled={!editable || !!model.alert} onChange={event => update({ kind: event.target.value as AgentAlertKind })}>
        {kinds.map(kind => <option key={kind} value={kind}>{alertKindLabels[kind]}</option>)}
      </select>
    </PropertyField>
    {draft.kind === 'event' && <>
      <PropertyField id={ids.when} label="Raise On" labelFor={false} changed={isChanged('when')} {...when} onLeave={() => service.leaveField(state.id, 'errorNumber')} {...roomy && draft.raiseOn === 'message' ? { reserve: agentAlertText.messageRequired } : {}}>
        <div className="agent-field-stack">
          <span className="agent-alert-raise">
            <Segmented id={ids.when} labelledBy={`${ids.when}-label`} segments={[{ value: 'severity', label: 'Severity' }, { value: 'message', label: 'Error Number' }]} value={draft.raiseOn} disabled={!editable}
              onChange={value => update({ raiseOn: value as 'message' | 'severity' })} {...draft.raiseOn === 'severity' ? fieldAria(ids.when, { ...when, changed: isChanged('when') }) : {}} />
            {draft.raiseOn === 'severity'
              ? <select className="property-input" aria-label="Severity" value={draft.severity} disabled={!editable} data-changed={isChanged('when') || undefined} onChange={event => update({ severity: Number(event.target.value) })}>
                {Array.from({ length: 25 }, (_, index) => index + 1).map(severity => <option key={severity} value={severity}>{String(severity).padStart(3, '0')}</option>)}
              </select>
              : <input className="property-input" type="text" inputMode="numeric" aria-label="Error Number" maxLength={10} value={draft.messageId} disabled={!editable} data-changed={isChanged('when') || undefined} {...fieldAria(ids.when, { ...when, changed: isChanged('when') })} onChange={event => update({ messageId: event.target.value })} />}
          </span>
          {draft.raiseOn === 'message' && model.messageText && draft.messageId.trim() === String(model.alert?.messageId) && <p className="field-note">{model.messageText}</p>}
        </div>
      </PropertyField>
      <PropertyField id={ids.database} label="Database" changed={isChanged('database')} {...database}>
        <select id={ids.database} className="property-input" value={draft.database} disabled={!editable} data-changed={isChanged('database') || undefined} {...fieldAria(ids.database, { ...database, changed: isChanged('database') })} onChange={event => update({ database: event.target.value })}>
          <option value="">(All databases)</option>
          {(model.databases.includes(draft.database) || !draft.database ? model.databases : [draft.database, ...model.databases]).map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      </PropertyField>
      <PropertyField id={ids.keyword} label="Message Contains" changed={isChanged('keyword')} {...keyword}>
        <input id={ids.keyword} className="property-input" type="text" maxLength={agentLimits.alertKeywordChars + 1} value={draft.keyword} disabled={!editable} data-changed={isChanged('keyword') || undefined} {...fieldAria(ids.keyword, { ...keyword, changed: isChanged('keyword') })} onChange={event => update({ keyword: event.target.value })} />
      </PropertyField>
    </>}
    {draft.kind === 'performance' && <PropertyField id={ids.when} label="Condition" changed={isChanged('when')} {...when} {...!model.counters ? { note: agentAlertText.countersTyped } : {}}
      onLeave={() => service.leaveField(state.id, 'condition')} {...roomy ? { reserve: agentAlertText.objectRequired } : {}}>
      <div className="agent-field-stack">
        <span className="agent-alert-condition">
          <input id={ids.when} className="property-input" type="text" list={`${ids.when}-objects`} data-changed={isChanged('when') || undefined} {...fieldAria(ids.when, { ...when, changed: isChanged('when') })} aria-label="Object" placeholder="Object" maxLength={128} value={draft.object} disabled={!editable} onChange={event => update({ object: event.target.value, counter: '' })} />
          <datalist id={`${ids.when}-objects`}>{objects.map(object => <option key={object} value={object} />)}</datalist>
          <input className="property-input" type="text" list={`${ids.when}-counters`} {...fieldAria(ids.when, when)} aria-label="Counter" placeholder="Counter" maxLength={128} value={draft.counter} disabled={!editable} onChange={event => update({ counter: event.target.value })} />
          <datalist id={`${ids.when}-counters`}>{counters.map(counter => <option key={counter} value={counter} />)}</datalist>
          <input className="property-input" type="text" list={`${ids.when}-instances`} aria-label="Instance" placeholder="Instance" maxLength={128} value={draft.instance} disabled={!editable} onChange={event => update({ instance: event.target.value })} />
          <datalist id={`${ids.when}-instances`}>{(reading?.result?.values ?? []).map(value => <option key={value.instance} value={value.instance} />)}</datalist>
          <select className="property-input" aria-label="Comparison" value={draft.comparator} disabled={!editable} onChange={event => update({ comparator: event.target.value as AgentComparator })}>
            {alertComparators.map(entry => <option key={entry.value} value={entry.value}>{entry.label}</option>)}
          </select>
          <input className="property-input" type="text" inputMode="decimal" {...fieldAria(ids.when, when)} aria-label="Value" placeholder="Value" maxLength={32} value={draft.value} disabled={!editable} onChange={event => update({ value: event.target.value })} />
        </span>
        {blankInstanceRefused(draft.instance, reading?.result?.error ? undefined : reading?.result?.values) && <p className="field-note">{agentAlertText.instanceNeeded}</p>}
        <CounterValues state={state} draft={draft} service={service} />
      </div>
    </PropertyField>}
    {wmi && model.alert && <PropertyField id={ids.when} label="WMI Query" labelFor={false} {...when}>
      <pre className="agent-alert-wmi">{`${model.alert.wmiNamespace}\n${model.alert.wmiQuery}`}</pre>
    </PropertyField>}
  </div>
}

/** The counter's current values, read on demand (agent.counterValues). */
function CounterValues({ state, draft, service }: Pick<Props, 'state' | 'draft' | 'service'>) {
  const key = `${draft.object}|${draft.counter}`
  const reading = state.counters?.key === key ? state.counters : undefined
  const values = reading?.result?.values ?? []
  return <div className="agent-alert-counter-values" aria-live="polite">
    <button type="button" disabled={!draft.object.trim() || !draft.counter.trim() || reading?.loading || !service.live(state.id)} onClick={() => void service.readCounter(state.id, draft.object, draft.counter)}>
      <Icon name="refresh" />{reading?.loading ? 'Reading…' : 'Current Values'}
    </button>
    {reading?.result?.error && <p className="property-field-error" role="alert"><Icon name="error" />{reading.result.error.message}</p>}
    {reading?.result && !reading.result.error && (values.length === 0 ? <p className="field-note">No instance of this counter on the server.</p>
      : <table className="agent-table" aria-label="Current values">
        <thead><tr><th scope="col">Instance</th><th scope="col" className="num">Value</th></tr></thead>
        <tbody>{values.map(value => <tr key={value.instance} data-selected={value.instance === draft.instance || undefined}><td>{value.instance || '(none)'}</td><td className="num">{value.value.toLocaleString()}</td></tr>)}</tbody>
      </table>)}
    {reading?.result?.truncated && <p className="field-note">Only the first {agentLimits.counterInstances} instances are shown.</p>}
    {reading?.result?.readAt && <p className="field-note">Read at <span className="agent-mono">{reading.result.readAt.replace('T', ' ')}</span> on the server.</p>}
  </div>
}

function ThenSection({ state, model, draft, editable, problems, changed, service }: Props) {
  const update = (patch: Partial<AgentAlertDraft>) => service.updateDraft(state.id, current => ({ ...current, ...patch }))
  const [adding, setAdding] = useState<{ name: string; email: string; pager: string } | undefined>()
  // New operator goes while its fields show: the focus passes to their Name, and back to it when they close.
  const newName = useRef<HTMLInputElement>(null), newOperator = useRef<HTMLButtonElement>(null)
  const focusNext = useFocusNext()
  const openNew = () => { focusNext(() => newName.current); setAdding({ name: '', email: '', pager: '' }) }
  const closeNew = () => { focusNext(() => newOperator.current); setAdding(undefined) }
  const ids = { job: fieldId(state.id, 'job'), notify: fieldId(state.id, 'notify') }
  const notify = { description: 'Who hears about it, and how. Save adds, changes and removes the notifications.', ...fieldText('notify', problems) }
  const known = new Set([...(model.operators ?? []).map(operator => operator.name), ...draft.newOperators.map(operator => operator.name)])
  const offered = [...known].filter(name => !draft.notify.some(entry => entry.operator === name))
  const setMethods = (operator: string, methods: number) => update({ notify: methods > 0 ? draft.notify.map(entry => entry.operator === operator ? { operator, methods } : entry) : draft.notify.filter(entry => entry.operator !== operator), newOperators: methods > 0 ? draft.newOperators : draft.newOperators.filter(entry => entry.name !== operator) })
  const jobs = model.jobs ?? []
  return <div className="properties-fields agent-alert-then">
    <PropertyField id={ids.job} label="Run Job" changed={changed.has('job')} description="A job SQL Server Agent starts when the alert fires." {...fieldText('job', problems)}>
      <select id={ids.job} className="property-input" value={draft.jobId.toLowerCase()} disabled={!editable || !model.jobs} data-changed={changed.has('job') || undefined} onChange={event => update({ jobId: event.target.value })}>
        <option value="">(No job)</option>
        {model.alert?.jobId && !jobs.some(job => job.id.toLowerCase() === model.alert!.jobId.toLowerCase()) && <option value={model.alert.jobId.toLowerCase()}>{model.alert.jobName || model.alert.jobId}</option>}
        {state.preset?.jobId && !jobs.some(job => job.id.toLowerCase() === state.preset!.jobId!.toLowerCase()) && <option value={state.preset.jobId.toLowerCase()}>{state.preset.jobName ?? state.preset.jobId}</option>}
        {jobs.map(job => <option key={job.id} value={job.id.toLowerCase()}>{job.name}</option>)}
      </select>
    </PropertyField>
    <PropertyField id={ids.notify} label="Notify Operators" labelFor={false} changed={changed.has('notify')} {...notify}>
      <div className="agent-field-stack">
        <div className="agent-alert-chips">
          <span className="agent-alert-chip-list" role="list" aria-label="Operators notified">{draft.notify.map(entry => {
            const pending = draft.newOperators.some(item => item.name === entry.operator)
            return <span key={entry.operator} className="agent-alert-chip" role="listitem" data-new={pending || undefined}>
              <Icon name="agent-operator" /><span>{entry.operator}{pending && ' (new)'}</span>
              {methodChoices.map(choice => <button key={choice.bit} type="button" className="agent-alert-method" aria-pressed={(entry.methods & choice.bit) !== 0} aria-label={`${choice.label} ${entry.operator}`} title={choice.label}
                disabled={!editable} onClick={() => setMethods(entry.operator, entry.methods ^ choice.bit)}>{choice.short}</button>)}
              <button type="button" aria-label={`Remove ${entry.operator}`} disabled={!editable} onClick={() => setMethods(entry.operator, 0)}><Icon name="close" /></button>
            </span>
          })}</span>
          {(offered.length > 0 || (!adding && model.sysadmin)) && <span className="agent-alert-add">
            {offered.length > 0 && <select className="property-input" aria-label="Add an Operator" value="" disabled={!editable || draft.notify.length >= agentLimits.notificationChanges}
              onChange={event => { if (event.target.value) update({ notify: [...draft.notify, { operator: event.target.value, methods: notifyEmail }] }) }}>
              <option value="">Add an Operator…</option>
              {offered.map(name => <option key={name} value={name}>{name}</option>)}
            </select>}
            {!adding && model.sysadmin && <button type="button" ref={newOperator} disabled={!editable || draft.newOperators.length >= agentLimits.newOperators} onClick={openNew}><Icon name="add" />New Operator</button>}
          </span>}
        </div>
        {adding && <div className="agent-alert-new-operator" role="group" aria-label="New operator">
          <input ref={newName} className="property-input" type="text" aria-label="New Operator Name" placeholder="Name" maxLength={agentLimits.nameChars} value={adding.name} onChange={event => setAdding({ ...adding, name: event.target.value })} />
          <input className="property-input" type="email" aria-label="New Operator E-mail Address" placeholder="E-mail Address" maxLength={agentLimits.addressChars} value={adding.email} onChange={event => setAdding({ ...adding, email: event.target.value })} />
          <input className="property-input" type="text" aria-label="New Operator Pager Address" placeholder="Pager Address" maxLength={agentLimits.addressChars} value={adding.pager} onChange={event => setAdding({ ...adding, pager: event.target.value })} />
          <button type="button" className="primary" disabled={!adding.name.trim() || known.has(adding.name.trim())} onClick={() => {
            const name = adding.name.trim()
            update({ newOperators: [...draft.newOperators, { name, email: adding.email.trim(), pager: adding.pager.trim() }], notify: [...draft.notify, { operator: name, methods: adding.pager.trim() && !adding.email.trim() ? notifyPager : notifyEmail }] })
            closeNew()
          }}>Add</button>
          <button type="button" onClick={closeNew}>Cancel</button>
          <p className="field-note">{agentAlertText.newOperatorHint}</p>
        </div>}
        {model.operatorsTruncated && <p className="field-note">Only the first {agentLimits.operatorRows} operators are offered.</p>}
      </div>
    </PropertyField>
  </div>
}

function OptionsSection({ state, model, draft, editable, problems, changed, service }: Props) {
  const update = (patch: Partial<AgentAlertDraft>) => service.updateDraft(state.id, current => ({ ...current, ...patch }))
  const ids = { includeIn: fieldId(state.id, 'includeIn'), message: fieldId(state.id, 'message'), delay: fieldId(state.id, 'delay'), count: fieldId(state.id, 'count') }
  const message = { description: 'Sent with every notification.', ...fieldText('message', problems) }
  const delay = { description: agentAlertText.delayHint, ...fieldText('delay', problems) }
  return <div className="properties-fields agent-alert-options">
    <PropertyField id={ids.includeIn} label="Include the Error Text In" labelFor={false} changed={changed.has('includeIn')} description="Which notifications carry the error's own message." {...fieldText('includeIn', problems)}>
      <span className="agent-alert-include" id={ids.includeIn} role="group" aria-labelledby={`${ids.includeIn}-label`}>
        {methodChoices.map(choice => <label key={choice.bit}><input type="checkbox" checked={(draft.includeIn & choice.bit) !== 0} disabled={!editable} onChange={() => update({ includeIn: draft.includeIn ^ choice.bit })} /> {choice.label}</label>)}
      </span>
    </PropertyField>
    <PropertyField id={ids.message} label="Additional Message" changed={changed.has('message')} {...message}>
      <textarea id={ids.message} className="property-input" rows={3} maxLength={agentLimits.alertMessageChars + 1} value={draft.message} disabled={!editable} data-changed={changed.has('message') || undefined} {...fieldAria(ids.message, { ...message, changed: changed.has('message') })} onChange={event => update({ message: event.target.value })} />
    </PropertyField>
    <PropertyField id={ids.delay} label="Delay Between Responses (seconds)" changed={changed.has('delay')} {...delay}>
      <input id={ids.delay} className="property-input" type="number" min={0} max={agentLimits.alertDelaySeconds} step={1} value={draft.delay} disabled={!editable} data-changed={changed.has('delay') || undefined} {...fieldAria(ids.delay, { ...delay, changed: changed.has('delay') })}
        onChange={event => update({ delay: Math.max(0, Math.round(Number(event.target.value) || 0)) })} />
    </PropertyField>
    {model.alert && <PropertyField id={ids.count} label="Occurrence Count" labelFor={false} changed={changed.has('count')} description={draft.resetCount ? agentAlertText.resetPending : model.sysadmin ? 'How many times the alert has fired since its count was reset.' : agentAlertText.resetSysadmin} {...fieldText('count', problems)}>
      <span className="agent-alert-count">
        <strong className="agent-mono">{draft.resetCount ? 0 : model.alert.occurrences.toLocaleString()}</strong>
        {model.alert.countReset && <span className="field-note">since <span className="agent-mono">{model.alert.countReset.replace('T', ' ')}</span></span>}
        <button type="button" id={ids.count} aria-pressed={draft.resetCount} disabled={!editable || !model.sysadmin || model.alert.occurrences === 0 && !draft.resetCount} onClick={() => update({ resetCount: !draft.resetCount })}>{draft.resetCount ? 'Keep Count' : 'Reset Count'}</button>
      </span>
    </PropertyField>}
  </div>
}

/** The longest a fired alert usually says, for the header to keep its room. */
const stateRoom = 'Last fired 2026-10-20 20:00:00 · 99 times'

/** The header's history: last occurred and how often, or that it has never fired. */
function History({ model }: { readonly model: AgentAlertDocumentModel }) {
  const alert = model.alert
  if (!alert) return <StatusPill tone="neutral" label="Not saved yet" />
  if (!alert.enabled) return <StatusPill tone="neutral" label="Disabled" />
  return <StatusPill tone={alert.occurrences ? 'warning' : 'success'} label={alert.lastOccurred ? `Last fired ${alert.lastOccurred.replace('T', ' ')} · ${alert.occurrences.toLocaleString()} times` : 'Never fired'} />
}

export default function AlertDocument({ documentId }: { documentId: string }) {
  const { alertDocuments, documents: openDocuments } = useWorkbench()
  const { documents } = useServiceSnapshot(alertDocuments)
  const live = useDocumentLive(alertDocuments, documentId)
  const state = documents[documentId]
  useFocusWhenRead(openDocuments, documentId, !!state?.model)
  if (!state) return <div className="agent-alert-document" />
  const { model, draft } = state
  const editable = alertDocuments.canEdit(state.id), problems = alertDocuments.shownProblems(state.id) as readonly AgentAlertProblem[]
  const changed = model?.alert && state.base && draft ? new Set<AgentAlertField>(changedAgentAlertFields(state.base, draft)) : new Set<AgentAlertField>()
  const args = agentDocumentArgs(state.id, 'activeDocumentIsAgentAlert')
  const verbs: Verb[] = [{ command: 'agentAlert.reload', args, label: 'Reload' }, { command: 'agentAlert.save', args, ...saveVerbLabel(!!model?.alert || (!model && state.target.kind === 'agentAlert'), state.changes), reason: alertDocuments.saveBlocked(state.id), emphasis: 'primary' }]
  const flowContent = !model || !draft
    ? state.phase === 'loading' ? <Skeleton rows={4} label="Reading the alert" /> : <p className="field-note">{state.phase === 'loadFailed' ? 'Nothing to show: the alert could not be read.' : ''}</p>
    : (() => {
      const props: Props = { state, model, draft, editable, problems, changed, service: alertDocuments }
      return <div className="agent-object-flow agent-alert-flow">
        <h2 className="agent-eyebrow">When</h2>
        <WhenSection {...props} />
        <h2 className="agent-eyebrow">Then</h2>
        <ThenSection {...props} />
        <h2 className="agent-eyebrow">Options</h2>
        <OptionsSection {...props} />
        {model.alert && <>
          <h2 className="agent-eyebrow">Activity</h2>
          <FactGrid facts={[
            { id: 'lastOccurred', label: 'Last Occurred', value: model.alert.lastOccurred?.replace('T', ' ') ?? 'Never', mono: !!model.alert.lastOccurred },
            { id: 'lastResponse', label: 'Last Response', value: model.alert.lastResponse?.replace('T', ' ') ?? 'Never', mono: !!model.alert.lastResponse }
          ]} />
        </>}
      </div>
    })()
  const tabs: InspectorTab[] = [{
    id: 'alert', title: 'Alert', layout: 'flow',
    modified: state.changes > 0,
    problem: worstProblem(...alertDocuments.markedProblems(state.id).map(problem => problem.severity)),
    content: flowContent
  }]
  const saved = state.target.kind === 'agentAlert', name = model?.alert?.name ?? (saved ? state.target.name : undefined) ?? (draft?.name || 'New Alert')
  const phaseLabel = state.phase === 'loading' ? 'Reading the alert…' : state.phase === 'saving' ? 'Saving the alert…' : undefined
  const recovery = state.phase === 'loadFailed' || state.unread || state.error?.code === 'NOT_FOUND' ? [{ label: 'Reload', run: () => alertDocuments.reload(state.id) }] : []
  const failure = errorInDocument(state)
  const banner = <>
    {failure && <InlineError message={failure.message} code={failure.code} context={`Alert ${name} on ${state.server}`} actions={recovery} />}
  </>
  const scriptBlocked = alertDocuments.scriptBlocked(state.id)
  return <FieldHints resetKey="alert"><ObjectInspectorFrame id={`agent-alert-${state.id}`} surface="full" title={name} subtitle={model?.alert || saved ? 'Alert Properties' : 'New Alert'}
    crumbs={[{ label: state.server, title: state.login ? `${state.server} (${state.login})` : state.server }, { label: 'SQL Server Agent' }, { label: 'Alerts' }]}
    state={<DocumentState progress={phaseLabel} readOnly={model?.readOnly} unread={unreadNotice(state)} live={live} kept={keptNotice(state, 'alert', live)} keptTarget={{ documentId, server: state.server, noun: 'alert', isLive: () => alertDocuments.live(documentId) }} {...saved ? { room: stateRoom } : {}}>{model && <History model={model} />}</DocumentState>} verbs={verbs} banner={banner} tabs={tabs} activeTab="alert" onSelectTab={() => {}}
    attributes={{ 'data-agent-alert': state.id }}
    script={{ content: state.script, notice: state.scriptNotice, canDeliver: !scriptBlocked, disabledReason: scriptBlocked, onDeliver: destination => void alertDocuments.deliver(state.id, destination) }}
    scriptOpen={state.frame.scriptOpen} scriptSize={state.frame.scriptSize}
    onScriptToggle={() => alertDocuments.setFrame(state.id, setScriptOpen(state.frame, !state.frame.scriptOpen))}
    onScriptResize={size => alertDocuments.setFrame(state.id, resizeScript(state.frame, size))}
    hint={<FieldHintStrip />} /><ReloadQuestion state={state} service={alertDocuments} noun="alert" /></FieldHints>
}
