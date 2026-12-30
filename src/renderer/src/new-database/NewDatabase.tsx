import { useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react'
import { useDomRowCopy } from '../grid/row-copy'
import { actionLimits, dialogSpecs, type PageId } from '../../../shared/actions/catalog.ts'
import { autogrowthText, fileTypeLabel, notApplicable, optionDef, type Growth } from '../../../shared/actions/database.ts'
import { databaseNameNeeded, newDatabaseBaseline, newDatabaseOptionKeys, newDatabaseScopedKeys, primaryFilegroup, type NewDatabaseProblem, type NewFilegroupType, type NewFileType } from '../../../shared/actions/new-database.ts'
import type { DatabasePropertiesModel } from '../../../shared/actions/schema.ts'
import { displayText, type ObjectRef } from '../../../shared/explorer/refs.ts'
import DocumentState, { NoticeChip } from '../agent/DocumentState'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { findInWindows } from '../core/focus'
import type { DatabaseDraft } from '../dialogs/database-properties'
import { greyNotes, optionGroups } from '../dialogs/database-properties'
import SubDialog from '../dialogs/SubDialog'
import Icon from '../Icon'
import DocumentFrame, { type FrameSection, type Verb } from '../kit/DocumentFrame'
import EndInput from '../kit/EndInput'
import InlineError from '../kit/InlineError'
import FactGrid from '../kit/FactGrid'
import PropertyField, { FieldHints, FieldHintStrip, fieldAria } from '../kit/PropertyField'
import Segmented from '../kit/Segmented'
import Skeleton from '../kit/Skeleton'
import StepList from '../kit/StepList'
import Switch from '../kit/Switch'
import { OptionField, SelectOwner } from '../properties/DatabaseProperties'
import ServerState, { useDisconnected } from '../properties/Disconnected'
import { filegroupsFor, fileTypesFor, newDatabaseKey, newDatabaseMessages, newDatabaseShownProblems, newDatabaseStateProblems, rowFileName, type NewDatabaseService, type NewDatabaseState, type NewFileRow, type NewGroupRow } from './NewDatabaseService'

const fieldId = (documentId: string, key: string) => `new-database-${documentId}-${key}`
/** SSMS's header fields above the other options; Collation and Containment type are CREATE DATABASE's own. */
const headerOptionKeys = ['recoveryModel', 'compatibilityLevel']

/**
 * Where the caret goes after Add or Remove changes a list (a removed row's focused Remove would otherwise drop it on the
 * page): the row's first field, found by its key once the list has drawn it, or `fallback` (Add) when no row is left.
 */
function useFocusAfter(container: () => HTMLElement | null) {
  const pending = useRef<{ readonly key?: number; readonly fallback?: HTMLElement | null }>(undefined)
  useLayoutEffect(() => {
    const target = pending.current
    if (!target) return
    const field = target.key === undefined ? undefined
      : container()?.querySelector<HTMLElement>(`[data-row-key="${target.key}"] input:not(:disabled), [data-row-key="${target.key}"] select:not(:disabled)`)
    if (field || target.key === undefined) { pending.current = undefined; (field ?? target.fallback)?.focus() }
  })
  return (key: number | undefined, fallback?: HTMLElement | null) => { pending.current = { ...key === undefined ? {} : { key }, fallback } }
}
/** The row the caret goes to after one is removed: the next, or the previous when the last went. */
const neighbour = (keys: readonly number[], removed: number): number | undefined => { const at = keys.indexOf(removed); return keys[at + 1] ?? keys[at - 1] }
const groupTables: readonly { readonly type: NewFilegroupType; readonly title: string }[] = [
  { type: 'rows', title: 'Rows' }, { type: 'filestream', title: 'FILESTREAM' }, { type: 'memoryOptimized', title: 'Memory Optimized Data' }
]

/** The section each problem marks in the list: the name, owner and files on General, the filegroups on Filegroups, the rest on Options. */
export const newDatabaseProblemSection = (problem: NewDatabaseProblem): PageId =>
  problem.field === 'name' || problem.field === 'owner' || problem.field === 'files' ? 'general' : problem.field === 'filegroups' ? 'filegroups' : 'options'

interface SectionProps {
  readonly state: NewDatabaseState
  readonly editable: boolean
  readonly problems: readonly NewDatabaseProblem[]
  /** Those of rows still being filled in: only their room is kept. */
  readonly waiting: readonly NewDatabaseProblem[]
  readonly service: NewDatabaseService
}

/** The problems of a table's rows. A row still being filled in keeps its problem's room, so nothing moves under the click that leaves it. */
function RowProblems({ id, label, problems, waiting }: { readonly id: string; readonly label: string; readonly problems: readonly NewDatabaseProblem[]; readonly waiting: readonly NewDatabaseProblem[] }) {
  if (problems.length + waiting.length === 0) return null
  return <ul className="new-database-problems" aria-label={label} aria-hidden={problems.length === 0 || undefined}>
    {problems.map((problem, index) => <li key={index} id={`${id}-${index}`} className="property-field-error"><Icon name="error" />{problem.message}</li>)}
    {waiting.map((problem, index) => <li key={`waiting-${index}`} className="property-field-note property-field-reserve" data-reserve={problem.message} aria-hidden="true" />)}
  </ul>
}
/** What a name field with a problem says to a screen reader: the problem in the list with this id. */
const problemAria = (id: string, index: number) => index < 0 ? {} : { 'aria-invalid': true as const, 'aria-describedby': `${id}-${index}` }
/** Whether the focus left the field for another: a window that loses it keeps it here. */
const leftField = (event: FocusEvent<HTMLElement>) => event.currentTarget.ownerDocument.activeElement !== event.currentTarget

/** SSMS's Change Autogrowth: Enable Autogrowth, File Growth in percent or megabytes, and Maximum File Size, limited or unlimited. */
export function ChangeAutogrowth({ file, onOk, onCancel }: { readonly file: NewFileRow; onOk(growth: Growth): void; onCancel(): void }) {
  const initial = file.growth
  const [enabled, setEnabled] = useState(initial.enabled)
  const [unit, setUnit] = useState<'mb' | 'percent'>(initial.enabled ? initial.unit : 'mb')
  const [by, setBy] = useState(String(initial.enabled ? initial.by : 64))
  const [limited, setLimited] = useState(initial.enabled && initial.maxMb !== undefined)
  const [max, setMax] = useState(String(initial.enabled && initial.maxMb !== undefined ? initial.maxMb : file.sizeMb ?? 1))
  const ceiling = file.type === 'log' ? actionLimits.logFileMb : actionLimits.dataFileMb
  const whole = (text: string, low: number, high: number) => /^[0-9]{1,10}$/.test(text) && Number(text) >= low && Number(text) <= high
  const growthOk = !enabled || whole(by, 1, unit === 'mb' ? actionLimits.growthMb : actionLimits.growthPercent)
  const maxOk = !enabled || !limited || whole(max, file.sizeMb ?? 1, ceiling)
  // SQL Server refuses a growth in MB larger than the maximum (5169).
  const fitsOk = !enabled || !limited || unit !== 'mb' || !growthOk || !maxOk || Number(by) <= Number(max)
  const growth = (): Growth => enabled ? { enabled: true, unit, by: Number(by), ...limited ? { maxMb: Number(max) } : {} } : { enabled: false }
  return <SubDialog title={`Change Autogrowth for ${file.name || 'the file'}`} okDisabled={!growthOk || !maxOk || !fitsOk} onOk={() => onOk(growth())} onCancel={onCancel} className="new-database-autogrowth">
    <label className="new-database-check"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />Enable autogrowth</label>
    <fieldset className="new-database-fieldset" disabled={!enabled}>
      <legend>File growth</legend>
      <label className="new-database-check"><input type="radio" name="growth-unit" checked={unit === 'percent'} onChange={() => setUnit('percent')} />In Percent</label>
      <label className="new-database-check"><input type="radio" name="growth-unit" checked={unit === 'mb'} onChange={() => setUnit('mb')} />In Megabytes</label>
      <input className="property-input" type="number" step={1} min={1} max={unit === 'mb' ? actionLimits.growthMb : actionLimits.growthPercent} aria-label={unit === 'mb' ? 'File Growth in Megabytes' : 'File Growth in Percent'}
        aria-invalid={!growthOk || undefined} value={by} onChange={event => setBy(event.target.value)} />
    </fieldset>
    <fieldset className="new-database-fieldset" disabled={!enabled}>
      <legend>Maximum file size</legend>
      <label className="new-database-check"><input type="radio" name="growth-max" checked={limited} onChange={() => setLimited(true)} />Limited to (MB)</label>
      <input className="property-input" type="number" step={1} min={file.sizeMb ?? 1} max={ceiling} aria-label="Maximum File Size in Megabytes" disabled={!limited} aria-invalid={!maxOk || undefined}
        value={max} onChange={event => setMax(event.target.value)} />
      <label className="new-database-check"><input type="radio" name="growth-max" checked={!limited} onChange={() => setLimited(false)} />Unlimited</label>
    </fieldset>
    {!growthOk && <p className="property-field-error" role="alert"><Icon name="error" />{unit === 'mb' ? `File growth is a whole number of MB from 1 to ${actionLimits.growthMb.toLocaleString()}.` : 'File growth in percent is a whole number from 1 to 100.'}</p>}
    {growthOk && !maxOk && <p className="property-field-error" role="alert"><Icon name="error" />{`The maximum is a whole number of MB from the initial size to ${ceiling.toLocaleString()}.`}</p>}
    {!fitsOk && <p className="property-field-error" role="alert"><Icon name="error" />File growth cannot be larger than the maximum file size.</p>}
  </SubDialog>
}

/** A number field's text as the design keeps it: blank as none, otherwise the number (a fraction is a problem, not lost). */
const numberOf = (text: string): number | undefined => text.trim() === '' ? undefined : Number(text)

/** General: the database's name and owner, and its files (SSMS's grid, editable in place). */
function GeneralSection({ state, editable, problems, waiting, service }: SectionProps) {
  const copyRow = useDomRowCopy()
  const model = state.model!
  const [choosing, setChoosing] = useState(false)
  const [autogrowth, setAutogrowth] = useState<number>()
  const [selected, setSelected] = useState<number>()
  const nameId = fieldId(state.id, 'name'), ownerId = fieldId(state.id, 'owner')
  const nameError = problems.find(problem => problem.field === 'name')?.message
  const ownerError = problems.find(problem => problem.field === 'owner')?.message
  const fileProblems = problems.filter(problem => problem.field === 'files'), fileProblemsId = fieldId(state.id, 'file-problem')
  const cellError = (index: number, column: NewDatabaseProblem['column']) => fileProblems.some(problem => problem.file === index && problem.column === column) || undefined
  const growing = state.files.find(row => row.key === autogrowth)
  const removable = service.removable(state.id, selected)
  const selectedIndex = state.files.findIndex(row => row.key === selected)
  const selectedLabel = selectedIndex < 0 ? undefined : state.files[selectedIndex].name || `File ${selectedIndex + 1}`
  const root = useRef<HTMLDivElement>(null), add = useRef<HTMLButtonElement>(null)
  const focusAfter = useFocusAfter(() => root.current)
  const remove = () => {
    if (selected === undefined || !removable) return
    const next = neighbour(state.files.map(row => row.key), selected)
    service.removeFile(state.id, selected)
    setSelected(next)
    focusAfter(next, add.current)
  }
  return <div className="new-database-general" ref={root}>
    <div className="properties-fields">
      <PropertyField id={nameId} label="Database Name" error={nameError} reserve={databaseNameNeeded} onLeave={() => service.leaveName(state.id, 'name')}>
        <input id={nameId} className="property-input" type="text" maxLength={128} spellCheck={false} autoComplete="off" value={state.name} disabled={!editable} data-new-database-focus
          {...fieldAria(nameId, { error: nameError })} onChange={event => service.setName(state.id, event.target.value)} />
      </PropertyField>
      <PropertyField id={ownerId} label="Owner" error={ownerError} description="The login that owns the database. <default> is the login that creates it.">
        <span className="properties-owner">
          <input id={ownerId} className="property-input" type="text" list={`${ownerId}-logins`} maxLength={128} spellCheck={false} placeholder="<default>" value={state.owner} disabled={!editable}
            {...fieldAria(ownerId, { error: ownerError, description: 'The login that owns the database. <default> is the login that creates it.' })} onChange={event => service.setOwner(state.id, event.target.value)} />
          <datalist id={`${ownerId}-logins`}>{model.model.logins.map(login => <option key={login} value={login} />)}</datalist>
          <button type="button" className="property-browse" aria-label="Browse for the Owner" title="Browse for the Owner" disabled={!editable || model.model.logins.length === 0} onClick={() => setChoosing(true)}>…</button>
        </span>
      </PropertyField>
    </div>
    <FactGrid facts={[{ label: 'Use full-text indexing', value: 'Always on (since SQL Server 2008)' }]} />
    <h3 className="properties-group-title" id={`${state.id}-new-files`}>Database files</h3>
    <div className="properties-table new-database-files">
      <table onCopy={copyRow} className="object-dialog-grid" aria-labelledby={`${state.id}-new-files`}>
        <thead><tr>
          <th scope="col">Logical Name</th><th scope="col" data-wrap="never">File Type</th><th scope="col">Filegroup</th><th scope="col" data-wrap="never">Initial Size (MB)</th>
          <th scope="col">Autogrowth / Maxsize</th><th scope="col">Path</th><th scope="col">File Name</th>
        </tr></thead>
        <tbody>{state.files.map((row, index) => {
          const primary = index === 0, label = row.name || `File ${index + 1}`, defaultName = rowFileName(state, { ...row, fileName: undefined })
          return <tr key={row.key} data-file-row={index} data-row-key={row.key} data-selected={selected === row.key || undefined} onFocus={() => setSelected(row.key)} onClick={() => setSelected(row.key)}>
            <td><EndInput className="new-database-cell new-database-name" type="text" maxLength={128} spellCheck={false} aria-label={`Logical Name of ${label}`} value={row.name} title={row.name || undefined} disabled={!editable}
              {...problemAria(fileProblemsId, fileProblems.findIndex(problem => problem.file === index && problem.column === 'name'))} onChange={event => service.setFile(state.id, row.key, { name: event.target.value })}
              onBlur={event => { if (leftField(event)) service.leaveName(state.id, row.key) }} /></td>
            <td data-wrap="never">{primary ? fileTypeLabel.rows
              : <select className="new-database-cell new-database-type" aria-label={`File Type of ${label}`} value={row.type} disabled={!editable} onChange={event => service.setFile(state.id, row.key, { type: event.target.value as NewFileType })}>
                {fileTypesFor(state, row).map(type => <option key={type} value={type}>{fileTypeLabel[type]}</option>)}
              </select>}</td>
            <td>{row.type === 'log' ? notApplicable : primary ? primaryFilegroup
              : <select className="new-database-cell new-database-filegroup" aria-label={`Filegroup of ${label}`} value={row.filegroup ?? ''} disabled={!editable} aria-invalid={cellError(index, 'filegroup')}
                onChange={event => service.setFile(state.id, row.key, { filegroup: event.target.value })}>
                {row.filegroup === undefined && <option value="">&nbsp;</option>}
                {filegroupsFor(state, row.type).map(group => <option key={group.key} value={group.name}>{displayText(group.name) || '(unnamed)'}</option>)}
              </select>}</td>
            <td data-wrap="never">{row.type === 'filestream' ? <span className="new-database-muted">Unlimited</span>
              : <input className="new-database-cell new-database-number" type="number" step={1} min={1} max={row.type === 'log' ? actionLimits.logFileMb : actionLimits.dataFileMb} aria-label={`Initial Size (MB) of ${label}`}
                value={row.sizeMb ?? ''} disabled={!editable} aria-invalid={cellError(index, 'size')} onChange={event => service.setFile(state.id, row.key, { sizeMb: numberOf(event.target.value) })} />}</td>
            <td><span className="new-database-browse">
              <span className="new-database-growth">{autogrowthText(row.growth, row.type)}</span>
              {row.type !== 'filestream' && <button type="button" className="property-browse" aria-label={`Change Autogrowth of ${label}`} title="Change Autogrowth" disabled={!editable} aria-invalid={cellError(index, 'growth')}
                onClick={() => setAutogrowth(row.key)}>…</button>}
            </span></td>
            <td data-wrap="anywhere"><span className="new-database-browse">
              <EndInput className="new-database-cell new-database-path" type="text" spellCheck={false} maxLength={actionLimits.serverPath} aria-label={`Path of ${label}`} value={row.path} title={row.path || undefined} disabled={!editable}
                aria-invalid={cellError(index, 'path')} onChange={event => service.setFile(state.id, row.key, { path: event.target.value })} />
              <button type="button" className="property-browse" aria-label={`Browse for the Path of ${label}`} title="Browse the server's folders" disabled={!editable} onClick={() => void service.choosePath(state.id, row.key)}>…</button>
            </span></td>
            <td><EndInput className="new-database-cell new-database-file-name" type="text" spellCheck={false} maxLength={actionLimits.serverPath} aria-label={`File Name of ${label}`} placeholder={defaultName}
              title={row.fileName ?? defaultName} value={row.fileName ?? ''} disabled={!editable} aria-invalid={cellError(index, 'fileName')} onChange={event => service.setFile(state.id, row.key, { fileName: event.target.value })} /></td>
          </tr>
        })}</tbody>
      </table>
    </div>
    <div className="new-database-grid-bar">
      <button ref={add} type="button" disabled={!editable || state.files.length >= actionLimits.newDatabaseFiles} onClick={() => { const key = service.addFile(state.id); setSelected(key); focusAfter(key) }}>Add</button>
      {/* Named after the row it removes: the selection's fill is all that shows it otherwise. */}
      <button type="button" disabled={!editable || !removable} aria-label={removable && selectedLabel ? `Remove ${selectedLabel}` : undefined} onClick={remove}>Remove</button>
      <span className="field-note">{`${state.files.length} of ${actionLimits.newDatabaseFiles} files · paths are on the server ${state.server}`}</span>
    </div>
    <RowProblems id={fileProblemsId} label="Problems with the files" problems={fileProblems} waiting={waiting.filter(problem => problem.field === 'files')} />
    {choosing && <SelectOwner logins={model.model.logins} current={state.owner} onCancel={() => setChoosing(false)} onOk={login => { setChoosing(false); service.setOwner(state.id, login) }} />}
    {growing && <ChangeAutogrowth file={growing} onCancel={() => setAutogrowth(undefined)} onOk={growth => { setAutogrowth(undefined); service.setFile(state.id, growing.key, { growth }) }} />}
  </div>
}

/** The model the Options section's fields compare with: model's values (the baseline), as a database that is neither
 *  read-only nor a system one, the options a new database cannot be read with (none: it is new), and its containment. */
function optionModel(state: NewDatabaseState, baseline: { readonly options: Readonly<Record<string, string>>; readonly scoped: Readonly<Record<string, string>> }): DatabasePropertiesModel {
  const model = state.model!.model
  const { readOnlyReason: _readOnly, ...rest } = model
  return { ...rest, server: { ...model.server, sysadmin: true }, options: { ...baseline.options, containmentType: state.containment }, scoped: { ...baseline.scoped } }
}

/** Options: Collation, Recovery model, Compatibility level, Containment type and Ledger, then the options New Database sets. */
function OptionsSection({ state, editable, problems, service, baseline }: SectionProps & { readonly baseline: { readonly options: Readonly<Record<string, string>>; readonly scoped: Readonly<Record<string, string>> } }) {
  const model = optionModel(state, baseline), server = state.model!
  const draft: DatabaseDraft = { options: state.options, scoped: state.scoped, owner: state.owner }
  const target: ObjectRef = { kind: 'database', name: state.name || 'new' }
  const errors = new Map(problems.filter(problem => problem.field === 'options' && problem.key).map(problem => [problem.key!, problem.message]))
  const fields = { documentId: state.id, idPrefix: 'new-database', model, draft, target, editable, errors, onDraft: (next: DatabaseDraft) => service.setOptions(state.id, next) }
  const keys = new Set([...newDatabaseOptionKeys, ...newDatabaseScopedKeys])
  const collationId = fieldId(state.id, 'collation'), containmentId = fieldId(state.id, 'containment'), ledgerId = fieldId(state.id, 'ledger')
  const containmentError = problems.find(problem => problem.field === 'containment')?.message
  const ledgerError = problems.find(problem => problem.field === 'ledger')?.message
  const containmentGrey = !server.model.server.containedAuthentication && state.containment !== 'PARTIAL'
  const general = problems.filter(problem => problem.field === 'options' && !problem.key)
  return <div className="properties-options">
    <div className="properties-fields">
      <PropertyField id={collationId} label="Collation" changed={state.collation !== ''} description={optionDef('collation')?.description}>
        <select id={collationId} className="property-input" value={state.collation} disabled={!editable} data-changed={state.collation !== '' || undefined}
          {...fieldAria(collationId, { description: optionDef('collation')?.description, changed: state.collation !== '' })} onChange={event => service.setCollation(state.id, event.target.value)}>
          <option value="">{`<server default> (${server.serverCollation})`}</option>
          {server.model.collations.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      </PropertyField>
      {headerOptionKeys.map(key => optionDef(key)!).map(def => <OptionField key={def.key} def={def} {...fields} />)}
      <PropertyField id={containmentId} label="Containment Type" labelFor={false} changed={state.containment !== (server.model.options.containmentType === 'PARTIAL' ? 'PARTIAL' : 'NONE')}
        note={containmentGrey ? greyNotes.containment : undefined} error={containmentError}>
        <Segmented id={containmentId} labelledBy={`${containmentId}-label`} segments={[{ value: 'NONE', label: 'None' }, { value: 'PARTIAL', label: 'Partial' }]} value={state.containment}
          disabled={!editable || containmentGrey} {...fieldAria(containmentId, { error: containmentError, note: containmentGrey ? greyNotes.containment : undefined })}
          onChange={value => service.setContainment(state.id, value === 'PARTIAL' ? 'PARTIAL' : 'NONE')} />
      </PropertyField>
      {server.model.server.level >= 16 && <PropertyField id={ledgerId} label="Ledger database" changed={state.ledger} error={ledgerError}
        description="Every table is a ledger table, and the database can never stop being one.">
        <Switch id={ledgerId} checked={state.ledger} disabled={!editable} changed={state.ledger} states={{ on: 'True', off: 'False' }}
          {...fieldAria(ledgerId, { error: ledgerError, changed: state.ledger, description: 'Every table is a ledger table, and the database can never stop being one.' })} onChange={checked => service.setLedger(state.id, checked)} />
      </PropertyField>}
    </div>
    {optionGroups(model).map(group => ({ ...group, defs: group.defs.filter(def => keys.has(def.key)) })).filter(group => group.defs.length > 0).map(group => {
      const heading = `${state.id}-new-options-${group.category.replaceAll(' ', '-')}`
      return <div key={group.category} className="properties-group" role="group" aria-labelledby={heading}>
        <h3 className="properties-group-title" id={heading}>{group.category}</h3>
        <div className="properties-fields">{group.defs.map(def => <OptionField key={def.key} def={def} {...fields} />)}</div>
      </div>
    })}
    {general.map((problem, index) => <p key={index} className="property-field-error"><Icon name="error" />{problem.message}</p>)}
  </div>
}

/** Filegroups: SSMS's Rows, FILESTREAM and Memory Optimized Data lists, each with Add Filegroup and Remove. */
function FilegroupsSection({ state, editable, problems, waiting, service }: SectionProps) {
  const copyRow = useDomRowCopy()
  const server = state.model!
  const [selected, setSelected] = useState<number>()
  const level = server.model.server.level
  const about = (type: NewFilegroupType) => (problem: NewDatabaseProblem) => problem.field === 'filegroups' && problem.filegroup !== undefined && state.filegroups[problem.filegroup]?.type === type
  const general = problems.filter(problem => problem.field === 'filegroups' && problem.filegroup === undefined)
  const filesIn = (group: NewGroupRow) => state.files.filter(row => row.filegroup !== undefined && row.filegroup.toLowerCase() === group.name.toLowerCase()).length
  const root = useRef<HTMLDivElement>(null), adds = useRef(new Map<NewFilegroupType, HTMLButtonElement | null>())
  const focusAfter = useFocusAfter(() => root.current)
  const table = ({ type, title }: typeof groupTables[number]) => {
    const id = `${state.id}-new-filegroups-${type}`
    const rows = state.filegroups.map((group, index) => ({ group, index })).filter(({ group }) => group.type === type)
    const unavailable = type === 'filestream' ? server.linux ? 'SQL Server on Linux has no FILESTREAM.' : server.model.server.filestreamLevel === 0 ? greyNotes.filestream : undefined : undefined
    const canAdd = editable && !unavailable && state.filegroups.length < actionLimits.newDatabaseFilegroups && !(type === 'memoryOptimized' && rows.length > 0)
    const own = problems.filter(about(type)), problemsId = `${id}-problem`
    const chosen = rows.find(({ group }) => group.key === selected && state.filegroups[0]?.key !== group.key)
    const flag = (group: NewGroupRow, index: number, key: 'readOnly' | 'isDefault' | 'autogrowAllFiles', label: string, disabled: boolean) =>
      <td data-wrap="never"><input type="checkbox" aria-label={`${label} of ${group.name || `filegroup ${index + 1}`}`} checked={group[key]} disabled={!editable || disabled}
        onChange={event => service.setFilegroup(state.id, group.key, { [key]: event.target.checked })} /></td>
    const remove = () => {
      if (!chosen) return
      const next = neighbour(rows.filter(({ index }) => index > 0).map(({ group }) => group.key), chosen.group.key)
      service.removeFilegroup(state.id, chosen.group.key)
      // A filegroup that still holds files stays (the service says why), and so does the caret.
      if (state.files.some(row => row.filegroup === chosen.group.name)) return
      setSelected(next)
      focusAfter(next, adds.current.get(type))
    }
    // A group per list, so its Add Filegroup and Remove are told apart by more than their place.
    return <div className="properties-filegroups-group" key={type} role="group" aria-labelledby={id}>
      <h3 className="properties-group-title" id={id}>{title}</h3>
      {unavailable && <p className="field-note">{unavailable}</p>}
      {rows.length > 0 && <div className="properties-table">
        <table onCopy={copyRow} className="object-dialog-grid" aria-labelledby={id}>
          <thead><tr>
            <th scope="col">Name</th><th scope="col" data-wrap="never">{type === 'rows' ? 'Files' : 'FILESTREAM Files'}</th>
            {type !== 'memoryOptimized' && <>{type === 'rows' && <th scope="col">Read-Only</th>}<th scope="col">Default</th></>}
            {type === 'rows' && level >= 13 && <th scope="col">Autogrow All Files</th>}
          </tr></thead>
          <tbody>{rows.map(({ group, index }) => {
            const primary = index === 0
            return <tr key={group.key} data-row-key={group.key} data-selected={selected === group.key || undefined} onFocus={() => setSelected(group.key)} onClick={() => setSelected(group.key)}>
              <td>{primary ? primaryFilegroup : <input className="new-database-cell new-database-name" type="text" maxLength={128} spellCheck={false} aria-label={`Name of Filegroup ${index + 1}`} value={group.name}
                title={group.name || undefined} disabled={!editable} {...problemAria(problemsId, own.findIndex(problem => problem.filegroup === index))}
                onChange={event => service.setFilegroup(state.id, group.key, { name: event.target.value })} onBlur={event => { if (leftField(event)) service.leaveName(state.id, group.key) }} />}</td>
              <td data-wrap="never">{filesIn(group)}</td>
              {type === 'rows' && flag(group, index, 'readOnly', 'Read-Only', primary)}
              {type !== 'memoryOptimized' && flag(group, index, 'isDefault', 'Default', false)}
              {type === 'rows' && level >= 13 && flag(group, index, 'autogrowAllFiles', 'Autogrow All Files', false)}
            </tr>
          })}</tbody>
        </table>
      </div>}
      <RowProblems id={problemsId} label={`Problems with the ${title} filegroups`} problems={own} waiting={waiting.filter(about(type))} />
      <div className="new-database-grid-bar">
        <button ref={button => { adds.current.set(type, button) }} type="button" disabled={!canAdd} aria-label={`Add Filegroup to ${title}`}
          onClick={() => { const key = service.addFilegroup(state.id, type); setSelected(key); focusAfter(key) }}>Add Filegroup</button>
        <button type="button" disabled={!editable || !chosen} aria-label={chosen ? `Remove Filegroup ${chosen.group.name || chosen.index + 1}` : `Remove from ${title}`} onClick={remove}>Remove</button>
      </div>
    </div>
  }
  return <div className="properties-filegroups" ref={root}>
    {groupTables.map(table)}
    <RowProblems id={fieldId(state.id, 'filegroup-problem')} label="Problems with the filegroups" problems={general} waiting={[]} />
  </div>
}

/**
 * New Database as a document (D1b, mock-up M5): the header (where it goes, what it is doing, OK and Cancel), SSMS's General,
 * Options and Filegroups pages as sections, under them what the last OK said and the steps it took, and the Script drawer,
 * which previews what OK runs. Its service keeps the design, so switching tabs loses nothing.
 */
export default function NewDatabase({ documentId }: { documentId: string }) {
  const { newDatabase, commands } = useWorkbench()
  const { documents } = useServiceSnapshot(newDatabase)
  const state = documents[documentId]
  const disconnected = useDisconnected(documentId, newDatabase)
  if (!state) return <div className="new-database" />
  const editable = newDatabase.canEdit(state.id), forbidden = !!state.model && !state.model.canCreate
  const { shown: problems, waiting } = state.model ? newDatabaseShownProblems(state) : { shown: [], waiting: [] }
  const allProblems = state.model ? newDatabaseStateProblems(state) : []
  const blockingProblem = allProblems.find(problem => problem.file === undefined && problem.filegroup === undefined)
  const marked = new Set(problems.map(newDatabaseProblemSection))
  const args = { tabId: state.id }
  const verbs: Verb[] = state.phase === 'creating'
    ? [{ command: 'newDatabase.stop', args, emphasis: 'danger' }]
    : [{ command: 'newDatabase.ok', args, label: 'OK', emphasis: 'primary', reason: disconnected ? newDatabaseMessages.disconnected : forbidden ? newDatabaseMessages.cannotCreate : blockingProblem?.message }, { command: 'newDatabase.cancel', args, label: 'Cancel' }]
  const context = `New Database on ${state.server}`
  const progress = state.phase === 'loading' ? 'Reading the server…' : state.phase === 'creating' ? 'Creating the database…' : undefined
  const content = (page: PageId) => {
    if (!state.model) return state.phase === 'loading' ? <Skeleton rows={4} label="Reading the server" />
      : state.error && page === 'general' ? <InlineError message={state.error.message} code={state.error.code} context={context} actions={[{ label: 'Retry', run: () => newDatabase.retry(state.id) }]} />
      : <p className="field-note">Nothing to show: the server could not be read.</p>
    const props: SectionProps = { state, editable, problems, waiting, service: newDatabase }
    switch (page) {
      case 'general': return <GeneralSection {...props} />
      case 'options': return <OptionsSection {...props} baseline={newDatabaseBaseline(state.model.model)} />
      case 'filegroups': return <FilegroupsSection {...props} />
      default: return null
    }
  }
  const sections: FrameSection[] = dialogSpecs.newDatabase.pages.map(page => ({ id: page.id, title: page.title, problem: marked.has(page.id), content: content(page.id) }))
  const stopped = state.error?.code === 'CANCELLED'
  // Dismiss goes with what it dismisses: the focus goes to the page, as it is scrolled, not nowhere.
  const dismiss = () => {
    findInWindows(`[data-new-database="${state.id}"]`)?.querySelector<HTMLElement>('.document-sections')?.focus({ preventScroll: true })
    newDatabase.dismissError(state.id)
  }
  const outcome = state.model && state.error && <>
    <InlineError message={state.error.message} code={state.error.code} role={stopped ? 'status' : 'alert'} tone={stopped ? 'warning' : 'error'} context={context}
      actions={state.phase === 'ready' ? [{ label: 'Dismiss', run: dismiss }] : []} />
    {/* One step has no list, as the message says how it went; a failed step's own text is the message, so the list has the titles. */}
    {state.steps && state.steps.length > 1 && <StepList labelledBy={`${state.id}-new-steps`} steps={state.steps.map(step => ({ state: step.status, text: step.detail ? `${step.title}: ${step.detail}` : step.title }))} />}
    <span id={`${state.id}-new-steps`} className="visually-hidden">Steps</span>
  </>
  // SSMS's dialog keys: Enter outside a grid presses OK and Escape cancels, here as the document's own (the keybinding service runs
  // the catalogue's keys; these belong to this document's focus only, as a dialog's do).
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return
    const verb = newDatabaseKey(event.key, event.target as HTMLElement)
    if (!verb || (verb === 'cancel' ? state.phase === 'creating' : !editable)) return
    event.preventDefault()
    void commands.execute(verb === 'ok' ? 'newDatabase.ok' : 'newDatabase.cancel', args, 'toolbar')
  }
  const scriptBlocked = newDatabase.scriptBlocked(state.id)
  return <FieldHints><DocumentFrame id={`new-database-${state.id}`} title={state.title} onKeyDown={onKeyDown}
    crumbs={[{ label: state.server, title: state.login ? `${state.server} (${state.login})` : state.server }, { label: 'Databases' }]}
    state={<DocumentState progress={progress}><ServerState documentId={state.id} disconnected={disconnected} server={state.server} text={newDatabaseMessages.disconnected}>
      {forbidden && <NoticeChip label="No permission" about="No permission to create a database" text={newDatabaseMessages.cannotCreate} icon="lock" />}
    </ServerState></DocumentState>} verbs={verbs} outcome={outcome} sections={sections} frame={state.frame} onFrame={frame => newDatabase.setFrame(state.id, frame)} attributes={{ 'data-new-database': state.id }}
    script={{ content: state.script, notice: state.scriptNotice, canDeliver: !scriptBlocked, disabledReason: scriptBlocked, onDeliver: destination => void newDatabase.deliver(state.id, destination) }} hint={<FieldHintStrip />} /></FieldHints>
}
