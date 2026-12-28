import { useState } from 'react'
import { displayText } from '../../../shared/explorer/refs.ts'
import { ssisLimits } from '../../../shared/ssis/catalog.ts'
import {
  catalogPropertiesScript, catalogPropertiesTabName, catalogPropertiesText, catalogPropertiesTitle, catalogPropertyRows, catalogPropertyText, customizedLevelChoice, initialCatalogDraft,
  loggingLevelChoice, serverLoggingLevels, type CatalogPropertyRow
} from '../../../shared/ssis/catalog-properties.ts'
import DocumentState from '../agent/DocumentState'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import DocumentFrame, { type FrameSection, type Verb } from '../kit/DocumentFrame'
import InlineError from '../kit/InlineError'
import PropertyField, { FieldHints, FieldHintStrip, fieldAria } from '../kit/PropertyField'
import Skeleton from '../kit/Skeleton'
import { noScriptNotice } from '../../../shared/actions/database.ts'
import Segmented from '../kit/Segmented'
import StatusPill from '../kit/StatusPill'
import Switch from '../kit/Switch'
import { CatalogPanel, freshEnterOnly, usePanelToolbar } from './CatalogPanel'
import CatalogProblem from './CatalogProblem'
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
  // As Database Properties' options: a choice of four or fewer is a segmented control, labelled by the row's label.
  const segmented = editor.kind === 'choice' && editor.choices.length <= 4 && editor.choices.some(choice => String(choice.code) === value)
  return <PropertyField id={id} label={spec.label} changed={changed} labelFor={!segmented} {...text}>
    {editor.kind === 'boolean' && <Switch id={id} checked={value === 'TRUE'} disabled={disabled} changed={changed} states={{ on: 'True', off: 'False' }} {...aria}
      onChange={checked => service.setValue(state.id, row.name, checked ? 'TRUE' : 'FALSE')} />}
    {editor.kind === 'integer' && <input id={id} className="property-input" type="number" step={1} min={editor.min} max={editor.max} value={value} disabled={disabled} data-changed={changed || undefined} {...aria}
      onChange={event => service.setValue(state.id, row.name, event.target.value)} />}
    {segmented && editor.kind === 'choice' && <Segmented id={id} labelledBy={`${id}-label`} segments={editor.choices.map(choice => ({ value: String(choice.code), label: choice.label }))} value={value} disabled={disabled}
      changed={changed} {...aria} onChange={next => service.setValue(state.id, row.name, next)} />}
    {!segmented && editor.kind === 'choice' && <select id={id} className="property-input" value={value} disabled={disabled} data-changed={changed || undefined} {...aria} onChange={event => service.setValue(state.id, row.name, event.target.value)}>
      {!editor.choices.some(choice => String(choice.code) === value) && <option value={value} disabled>{value || '—'}</option>}
      {editor.choices.map(choice => <option key={choice.code} value={String(choice.code)}>{choice.label}</option>)}
    </select>}
    {editor.kind === 'loggingLevel' && <LoggingLevelSelect id={id} value={value} disabled={disabled} changed={changed} aria={aria} customizedLevels={customizedLevels}
      onChange={choice => service.setLoggingLevel(state.id, choice)} />}
  </PropertyField>
}

/**
 * The logging level list: the levels, then the catalog's customized levels. SSISDB compares level names without case, so a stored
 * name matches its level whatever its case; a stored value the list does not offer (Custom with no level set, or a level deleted
 * since) shows as a disabled choice rather than as another level.
 */
function LoggingLevelSelect({ id, value, disabled, changed, aria, customizedLevels, onChange }: {
  readonly id: string; readonly value: string; readonly disabled: boolean; readonly changed: boolean; readonly aria: Record<string, unknown>
  readonly customizedLevels: readonly string[]; readonly onChange: (choice: string) => void
}) {
  const stored = value.startsWith('custom:') ? value.slice('custom:'.length) : undefined
  const choiceOf = (name: string) => customizedLevelChoice(stored !== undefined && name.localeCompare(stored, undefined, { sensitivity: 'accent' }) === 0 ? stored : name)
  const offered = serverLoggingLevels.some(level => String(level.code) === value) || customizedLevels.some(name => choiceOf(name) === value)
  return <select id={id} className="property-input" value={value} disabled={disabled} data-changed={changed || undefined} {...aria} onChange={event => onChange(event.target.value)}>
    {!offered && <option value={value} disabled>{stored ?? (value === '100' ? 'Custom (no level chosen)' : value || '—')}</option>}
    {serverLoggingLevels.map(level => <option key={level.code} value={String(level.code)}>{level.label}</option>)}
    {customizedLevels.length > 0 && <optgroup label="Customized logging levels">
      {customizedLevels.map(name => <option key={name} value={choiceOf(name)}>{name}</option>)}
    </optgroup>}
  </select>
}

/**
 * Catalog Properties (SSISDB › Properties) as a document, as Database Properties is: the header (where SSISDB is, Refresh, Discard
 * Changes and Apply), what the last Apply did, the catalog's properties by section, and the Script drawer with the calls Apply makes.
 * CatalogPropertiesService keeps every state; this only draws it.
 */
export default function CatalogProperties({ documentId }: { readonly documentId: string }) {
  const { ssisCatalogProperties: service } = useWorkbench()
  const { documents } = useServiceSnapshot(service)
  const [newFolderName, setNewFolderName] = useState('')
  const state = documents[documentId]
  // Counts the openings, so choosing New folder… again focuses the open panel again, with what was typed.
  const [folderOpened, setFolderOpened] = useState(0)
  const { barRef, triggerRef } = usePanelToolbar(!!state?.creatingFolder, !!state && service.canEdit(state.id) && !state.creatingFolderBusy)
  if (!state) return <div className="ssis-catalog-properties" />
  const { model } = state
  const editable = service.canEdit(state.id), problems = service.problems(state.id), changes = service.changes(state.id)
  const readOnly = service.readOnly(state.id)
  const args = { tabId: state.id }
  // As Database Properties: Refresh, Discard Changes and Apply, and only Stop while the changes are applied.
  const verbs: Verb[] = state.phase === 'applying'
    ? [{ command: 'ssisCatalogProperties.stop', args, label: 'Stop', emphasis: 'danger' }]
    : [{ command: 'ssisCatalogProperties.refresh', args, label: 'Refresh' }, { command: 'ssisCatalogProperties.discard', args, label: 'Discard Changes' },
      { command: 'ssisCatalogProperties.apply', args, label: 'Apply', emphasis: 'primary' }]
  const groups = model ? catalogPropertyRows(model) : []
  const customizedLevels = model?.customizedLevels ?? []
  const problemSections = new Set(groups.filter(group => group.rows.some(row => problems[row.name])).map(group => group.section))
  const sections: FrameSection[] = model
    ? groups.map(group => ({
      id: group.section, title: group.title, problem: problemSections.has(group.section),
      content: <div className="properties-fields ssis-catalog-fields">
        {group.rows.map(row => <PropertyRow key={row.name} state={state} row={row} editable={editable} problems={problems} customizedLevels={customizedLevels} service={service} />)}
        {group.section === 'general' && <div className="ssis-references ssis-folder-actions">
          <div className="ssis-references-bar" role="toolbar" aria-label="Catalog actions" tabIndex={-1} ref={barRef} {...freshEnterOnly}>
            <button type="button" ref={triggerRef} disabled={!editable || !!state.creatingFolderBusy}
              onClick={() => { setFolderOpened(count => count + 1); service.setCreatingFolder(state.id, true) }}>
              <Icon name="folder-library" />New folder…
            </button>
          </div>
          {state.creatingFolder && <CatalogPanel documentId={state.id} label="New folder" title="New SSISDB folder" opened={folderOpened}
            onClose={() => { setNewFolderName(''); service.setCreatingFolder(state.id, false) }} onSubmit={() => void service.createFolder(state.id, newFolderName).then(ok => { if (ok) setNewFolderName('') })}
            submitLabel="Create folder" submitDisabled={!editable || !!state.creatingFolderBusy || newFolderName.trim().length === 0} cancelDisabled={!!state.creatingFolderBusy}>
            <div className="ssis-references-field">
              <label htmlFor={`${state.id}-catalog-new-folder`}>Folder name</label>
              <input id={`${state.id}-catalog-new-folder`} className="property-input" type="text" maxLength={ssisLimits.name} spellCheck={false}
                value={newFolderName} onChange={event => setNewFolderName(event.target.value)} />
            </div>
          </CatalogPanel>}
        </div>}
        {group.section === 'log' && <p className="field-note"><Icon name="info" />{catalogPropertiesText.maintenance}</p>}
      </div>
    }))
    : []
  const phaseLabel = state.phase === 'loading' ? 'Reading the catalog…' : state.phase === 'applying' ? 'Applying the changes…' : undefined
  // The way out the message names, as Database Properties': Refresh (over a stale read it keeps the changes), or Discard Changes
  // where changes stop a Refresh.
  const reread = state.stale || state.phase === 'loadFailed' || state.error?.code === 'NOT_FOUND'
  const recovery = reread && service.canRefresh(state.id) ? [{ label: 'Refresh', run: () => service.refresh(state.id) }]
    : reread && service.canDiscard(state.id) ? [{ label: 'Discard Changes', run: () => service.discard(state.id) }] : []
  const report = state.error && { message: state.error.message, code: state.error.code, details: state.error.details, context: `${catalogPropertiesTabName(displayText(model?.name ?? state.target.name ?? ''))} on ${state.serverLabel}` }
  const notConnected = state.disconnected ? `${state.serverLabel} is not connected. Connect to it again to change these properties.` : undefined
  // A catalog that was never read says why where its properties would be, not above an empty page.
  const unread = !model && state.phase !== 'loading'
  const banner = <>
    {report && !unread && <InlineError {...report} role={report.code === 'CANCELLED' ? 'status' : 'alert'} tone={report.code === 'CANCELLED' ? 'warning' : 'error'} actions={recovery} />}
    {!state.error && state.notice && <p className="document-status" role="status"><Icon name="pass" />{state.notice}</p>}
    {readOnly && <p className="document-status"><Icon name="lock" />{readOnly}</p>}
    {notConnected && (!unread || report) && <p className="document-status" role="status"><Icon name="lock" />{notConnected}</p>}
    {state.stale && !state.disconnected && state.error?.code !== 'CONFLICT' && <p className="document-status"><Icon name="warning" />{catalogPropertiesText.stale}</p>}
  </>
  const name = displayText(model?.name ?? state.target.name ?? '')
  // Only what is worth saying: the catalog is shown as it was last read, and nothing about it is "online" beyond that.
  const pill = state.disconnected ? { tone: 'warning' as const, label: 'Disconnected' } : undefined
  // What says why the fields can or cannot change; the schema is in General. While the catalog is read each is a dash in its place.
  const facts = model || state.phase === 'loading' ? [
    { label: 'Folders', value: model?.folders.toLocaleString() ?? '—', reserve: '00' },
    { label: 'Signed in with', value: !model ? '—' : model.profile.auth === 'sql' ? 'SQL Server authentication' : model.profile.auth === 'entra' ? 'Microsoft Entra ID' : 'Windows authentication', reserve: 'Windows authentication' },
    { label: 'Role', value: !model ? '—' : model.profile.roles.sysadmin ? 'sysadmin' : model.profile.roles.ssisAdmin ? 'ssis_admin' : 'no SSIS admin role' }
  ] : undefined
  // As Database Properties: nothing to script, or a value to fix first, is a message rather than a script.
  const scriptText = Object.keys(problems).length ? undefined : catalogPropertiesScript(changes)
  const scriptContent = Object.keys(problems).length ? { state: 'idle' as const, message: catalogPropertiesText.fixFirst } : scriptText ? { state: 'ready' as const, text: scriptText } : { state: 'idle' as const, message: noScriptNotice }
  const body = !model && state.phase === 'loading' ? <Skeleton rows={6} label="Reading the catalog" /> : undefined
  return <FieldHints resetKey={state.frame.section}>
    <DocumentFrame id={`ssis-catalog-${state.id}`} title={name} subtitle={catalogPropertiesTitle} crumbs={[{ label: state.serverLabel }, { label: 'Integration Services Catalogs' }]}
      state={<DocumentState progress={phaseLabel}>{pill && <StatusPill tone={pill.tone} label={pill.label} size="small" />}</DocumentState>} verbs={verbs} facts={facts} banner={banner}
      {...sections.length ? { sections, frame: state.frame, onFrame: frame => service.setFrame(state.id, frame) } : { body }}
      attributes={{ 'data-ssis-catalog': state.id }}
      {...readOnly && !model?.properties ? {} : { script: { content: scriptContent, notice: state.scriptNotice, onDeliver: destination => void service.deliver(state.id, destination) } }}
      hint={<FieldHintStrip />}>
      {unread && <CatalogProblem {...report ?? { message: notConnected ?? 'The catalog could not be read.' }} role={!report || report.code === 'CANCELLED' ? 'status' : 'alert'} {...service.canRefresh(state.id) ? { onRefresh: () => service.refresh(state.id) } : {}} />}
    </DocumentFrame>
  </FieldHints>
}
