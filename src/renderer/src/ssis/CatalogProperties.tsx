import { displayText } from '../../../shared/explorer/refs.ts'
import {
  catalogPropertiesScript, catalogPropertiesText, catalogPropertiesTitle, catalogPropertyRows, catalogPropertyText, customizedLevelChoice, initialCatalogDraft, loggingLevelChoice,
  serverLoggingLevels, type CatalogPropertyRow
} from '../../../shared/ssis/catalog-properties.ts'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import DocumentFrame, { type FrameSection, type Verb } from '../kit/DocumentFrame'
import InlineError from '../kit/InlineError'
import PropertyField, { FieldHints, FieldHintStrip, fieldAria } from '../kit/PropertyField'
import Skeleton from '../kit/Skeleton'
import StatusPill from '../kit/StatusPill'
import Switch from '../kit/Switch'
import type { CatalogPropertiesService, CatalogPropertiesState } from './CatalogPropertiesService'

const fieldId = (documentId: string, name: string) => `ssis-catalog-${documentId}-${name}`

interface RowProps {
  readonly state: CatalogPropertiesState
  readonly row: CatalogPropertyRow
  readonly editable: boolean
  readonly problems: Readonly<Record<string, string>>
  readonly customizedLevels: readonly string[]
  readonly service: CatalogPropertiesService
}

/** One property: an editor for a writable one, else its value as read-only text with why it cannot change. */
function PropertyRow({ state, row, editable, problems, customizedLevels, service }: RowProps) {
  const id = fieldId(state.id, row.name), spec = row.spec, draft = state.draft ?? {}
  const customized = state.model?.properties?.find(item => item.name === 'SERVER_CUSTOMIZED_LOGGING_LEVEL')?.value
  if (!spec?.writable) {
    const description = spec?.description ?? 'A catalog property Varia does not know; shown as the catalog keeps it.'
    return <PropertyField id={id} label={spec?.label ?? row.name} labelFor={false} description={description} note={spec?.locked}>
      <span id={id} className="property-value" role="textbox" aria-readonly="true" tabIndex={0} aria-labelledby={`${id}-label`} {...fieldAria(id, { description, note: spec?.locked })}>
        {catalogPropertyText(row, customized) || '—'}
      </span>
    </PropertyField>
  }
  const editor = spec.editor
  const value = editor.kind === 'loggingLevel' ? loggingLevelChoice(draft) : draft[row.name] ?? ''
  const read = initialCatalogDraft(state.model ?? {})
  const changed = value !== (editor.kind === 'loggingLevel' ? loggingLevelChoice(read) : read[row.name] ?? '')
  const text = { description: spec.description, error: problems[row.name] }
  const aria = fieldAria(id, { ...text, changed }), disabled = !editable
  return <PropertyField id={id} label={spec.label} changed={changed} {...text}>
    {editor.kind === 'boolean' && <Switch id={id} checked={value === 'TRUE'} disabled={disabled} changed={changed} states={{ on: 'True', off: 'False' }} {...aria}
      onChange={checked => service.setValue(state.id, row.name, checked ? 'TRUE' : 'FALSE')} />}
    {editor.kind === 'integer' && <span className="ssis-catalog-number">
      <input id={id} className="property-input" type="number" step={1} min={editor.min} max={editor.max} value={value} disabled={disabled} data-changed={changed || undefined} {...aria}
        onChange={event => service.setValue(state.id, row.name, event.target.value)} />
      {editor.unit && <span className="field-note">{editor.unit}</span>}
    </span>}
    {editor.kind === 'choice' && <select id={id} className="property-input" value={value} disabled={disabled} data-changed={changed || undefined} {...aria} onChange={event => service.setValue(state.id, row.name, event.target.value)}>
      {editor.choices.map(choice => <option key={choice.code} value={String(choice.code)}>{choice.label}</option>)}
    </select>}
    {editor.kind === 'loggingLevel' && <select id={id} className="property-input" value={value} disabled={disabled} data-changed={changed || undefined} {...aria} onChange={event => service.setLoggingLevel(state.id, event.target.value)}>
      {serverLoggingLevels.map(level => <option key={level.code} value={String(level.code)}>{level.label}</option>)}
      {customizedLevels.length > 0 && <optgroup label="Customized logging levels">
        {customizedLevels.map(name => <option key={name} value={customizedLevelChoice(name)}>{name}</option>)}
      </optgroup>}
    </select>}
  </PropertyField>
}

/**
 * Catalog Properties (SSISDB › Properties) as a document, as Database Properties is: the header (where SSISDB is, Refresh, Discard
 * Changes and Apply), what the last Apply did, the catalog's properties by section, and the Script drawer with the calls Apply makes.
 * CatalogPropertiesService keeps every state; this only draws it.
 */
export default function CatalogProperties({ documentId }: { readonly documentId: string }) {
  const { ssisCatalogProperties: service } = useWorkbench()
  const { documents } = useServiceSnapshot(service)
  const state = documents[documentId]
  if (!state) return <div className="ssis-catalog-properties" />
  const { model } = state
  const editable = service.canEdit(state.id), problems = service.problems(state.id), changes = service.changes(state.id)
  const readOnly = service.readOnly(state.id)
  const args = { tabId: state.id }
  const verbs: Verb[] = [
    { command: 'ssisCatalogProperties.refresh', args, label: 'Refresh' },
    { command: 'ssisCatalogProperties.discard', args, label: 'Discard Changes' },
    { command: 'ssisCatalogProperties.apply', args, label: changes.length ? `Apply · ${changes.length}` : 'Apply', emphasis: 'primary' }
  ]
  const groups = model ? catalogPropertyRows(model) : []
  const customizedLevels = model?.customizedLevels ?? []
  const problemSections = new Set(groups.filter(group => group.rows.some(row => problems[row.name])).map(group => group.section))
  const changedSections = new Set(groups.filter(group => group.rows.some(row => changes.some(change => change.name === row.name || (row.name === 'SERVER_LOGGING_LEVEL' && change.name === 'SERVER_CUSTOMIZED_LOGGING_LEVEL')))).map(group => group.section))
  const sections: FrameSection[] = model
    ? groups.map(group => ({
      id: group.section, title: group.title, problem: problemSections.has(group.section),
      ...changedSections.has(group.section) ? { aside: <span className="property-field-changed">Changed</span> } : {},
      content: <div className="properties-fields ssis-catalog-fields">
        {group.rows.map(row => <PropertyRow key={row.name} state={state} row={row} editable={editable} problems={problems} customizedLevels={customizedLevels} service={service} />)}
        {group.section === 'log' && <p className="field-note"><Icon name="info" />{catalogPropertiesText.maintenance}</p>}
      </div>
    }))
    : []
  const phaseLabel = state.phase === 'loading' ? 'Reading the catalog…' : state.phase === 'applying' ? 'Applying the changes…' : undefined
  const recovery = state.error?.code === 'CONFLICT' ? [{ label: 'Discard and Refresh', run: () => { service.discard(state.id); service.refresh(state.id) } }]
    : state.error?.retryable && service.canRefresh(state.id) ? [{ label: 'Retry', run: () => service.refresh(state.id) }] : []
  const steps = state.steps?.length ? <ul className="ssis-catalog-steps" aria-label="What Apply did">
    {state.steps.map(step => <li key={step.title} data-status={step.status}><Icon name={step.status === 'done' ? 'pass' : step.status === 'failed' ? 'error' : 'circle-slash'} />{step.title}{step.status !== 'done' ? ` (${step.status})` : ''}</li>)}
  </ul> : undefined
  const banner = <>
    {phaseLabel && <p className="document-status" role="status"><Icon name="loading" spin />{phaseLabel}</p>}
    {state.error && <InlineError message={state.error.message} code={state.error.code} details={state.error.details} context={`${catalogPropertiesTitle} on ${state.serverLabel}`} actions={recovery} />}
    {!state.error && state.notice && <p className="document-status" role="status"><Icon name="pass" />{state.notice}</p>}
    {steps}
    {readOnly && <p className="document-status"><Icon name="lock" />{readOnly}</p>}
    {state.disconnected && <p className="document-status" role="status"><Icon name="lock" />{`${state.serverLabel} is not connected. Connect to it again to change these properties.`}</p>}
  </>
  const name = displayText(model?.name ?? state.target.name ?? '')
  const value = (property: string) => model?.properties?.find(item => item.name === property)?.value
  const facts = model ? [
    ...value('SCHEMA_VERSION') ? [{ label: 'Schema', value: value('SCHEMA_VERSION')! }] : [],
    ...value('SCHEMA_BUILD') ? [{ label: 'Build', value: value('SCHEMA_BUILD')! }] : [],
    { label: 'Folders', value: model.folders.toLocaleString() },
    { label: 'Signed in with', value: model.profile.auth === 'sql' ? 'SQL Server authentication' : model.profile.auth === 'entra' ? 'Microsoft Entra ID' : 'Windows authentication' },
    { label: 'Role', value: model.profile.roles.sysadmin ? 'sysadmin' : model.profile.roles.ssisAdmin ? 'ssis_admin' : 'no SSIS admin role' }
  ] : undefined
  const script = Object.keys(problems).length ? catalogPropertiesText.fixFirst : catalogPropertiesScript(changes) || catalogPropertiesText.noChanges
  const body = !model ? (state.phase === 'loading' ? <Skeleton rows={6} label="Reading the catalog" /> : <p className="field-note">Nothing to show: the catalog could not be read.</p>) : undefined
  return <FieldHints resetKey={state.frame.section}>
    <DocumentFrame id={`ssis-catalog-${state.id}`} title={name} subtitle={catalogPropertiesTitle} crumbs={[{ label: state.serverLabel }, { label: 'Integration Services Catalogs' }]}
      state={model ? <StatusPill tone="success" label="Online" size="small" /> : undefined} verbs={verbs} facts={facts} banner={banner}
      {...sections.length ? { sections, frame: state.frame, onFrame: frame => service.setFrame(state.id, frame) } : { body }}
      attributes={{ 'data-ssis-catalog': state.id }}
      {...readOnly && !model?.properties ? {} : { script: { content: { state: 'ready', text: script }, notice: state.scriptNotice, onDeliver: destination => void service.deliver(state.id, destination) } }}
      hint={<FieldHintStrip />} />
  </FieldHints>
}
