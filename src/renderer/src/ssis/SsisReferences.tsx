import { useEffect, useMemo, useRef, type KeyboardEvent } from 'react'
import { displayText } from '../../../shared/explorer/refs.ts'
import type { LocalTableData } from '../../../shared/results/local-table.ts'
import type { SsisProjectModel } from '../../../shared/ssis/schema.ts'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { LocalGrid } from '../grid/LocalGrid'
import Icon from '../Icon'
import InlineError from '../kit/InlineError'
import type { LiveRowActions } from '../menus/targets'
import type { GridViewState } from '../results/ResultsService'
import { formatCount } from '../results/status'
import { bindingName, lostByRemoving, referenceName, referenceTree, sameChoice, suppliedBy, suppliedByReference, unsupplied, type ReferenceChoice } from './references'
import { idleReferences } from './SsisPropertiesService'

/** The section's words, in one place for its tests. */
export const referencesText = {
  add: 'Add reference',
  remove: 'Remove',
  empty: 'This project references no environments. Add one to run its packages with an environment\'s variables.',
  relativeTitle: (folder: string) => `The project's own folder (now ${folder}): the reference follows the project if it is deployed to another folder.`,
  bound: (count: number) => `${formatCount(count)} ${count === 1 ? 'parameter is' : 'parameters are'} bound to environment variables.`,
  allSupplied: 'Every binding has a variable in a referenced environment.',
  unsupplied: (count: number) => `${formatCount(count)} with no variable in any reference:`,
  pick: 'Pick an environment to see which bound parameters it supplies.',
  relative: (environment: string) => `The environment named ${environment} in the project's own folder, wherever the project is deployed.`,
  absolute: 'Always this folder\'s environment.',
  supplies: (count: number) => count === 0 ? 'Supplies none of this project\'s bound parameters.' : `Supplies ${formatCount(count)} bound ${count === 1 ? 'parameter' : 'parameters'}:`,
  covers: (count: number) => `Covers ${formatCount(count)} ${count === 1 ? 'binding' : 'bindings'} no reference supplies now.`,
  removeQuestion: (name: string) => `Remove the reference to ${name}?`,
  removeLoses: (count: number) => `${formatCount(count)} ${count === 1 ? 'parameter' : 'parameters'} would be left bound to a variable no remaining reference provides:`,
  removeKeeps: 'They keep the binding: a run or validation without a reference that supplies it fails.',
  removeSafe: 'Every parameter it supplies is supplied by another reference too.',
  jobSteps: 'SQL Server Agent job steps that name this reference stop working.',
  noMatch: 'No environment matches.',
  taken: 'already referenced'
} as const

/** The list's rows as the page shows them (Copy and Save write this text). */
export function referencesTable(model: SsisProjectModel): LocalTableData {
  const variables = new Map(model.environments.map(environment => [`${environment.folder}\u0000${environment.name}`, environment.variables]))
  return {
    columns: [{ name: 'Environment' }, { name: 'Environment folder' }, { name: 'Variables' }, { name: 'Supplies' }, { name: 'Validation status' }],
    rows: model.references.map(reference => {
      const folder = reference.type === 'R' ? model.folder : reference.folder ?? '', count = variables.get(`${folder}\u0000${reference.environment}`)
      const supplied = suppliedByReference(model, reference)
      return [displayText(reference.environment), displayText(reference.type === 'R' ? '.' : reference.folder ?? ''), count === undefined ? '' : formatCount(count),
        supplied.length ? `${formatCount(supplied.length)} (${supplied.map(binding => displayText(bindingName(binding))).join(', ')})` : '', validationText(reference.validationStatus)]
    })
  }
}
const validationText = (code: string) => code === 'N' ? 'Not validated' : code

/**
 * Project Properties › References, editable in place (no modal): the bindings summary, Add reference and Remove above the list,
 * the Add panel (SSMS's Browse Environments tree, and what the choice supplies) and the Remove question (what the removal
 * leaves unsupplied), and the list. Each change is one write, then the project is read again.
 */
export default function SsisReferences({ documentId, model, state: gridState }: { readonly documentId: string; readonly model: SsisProjectModel; readonly state: GridViewState }) {
  const { ssisProperties: service } = useWorkbench()
  const { documents } = useServiceSnapshot(service)
  const document = documents[documentId]
  const editor = document?.references ?? idleReferences
  const readOnly = service.referencesReadOnly(documentId)
  const canEdit = service.canEditReferences(documentId)
  const table = useMemo(() => referencesTable(model), [model])
  const missing = useMemo(() => unsupplied(model, model.references), [model])
  const selected = model.references.some(reference => reference.id === editor.selected) ? editor.selected : undefined
  // The list's menu (Add Reference…, Remove Reference…) acts on this document.
  const latest = useRef({ canEdit, selected })
  latest.current = { canEdit, selected }
  const rows = useMemo<LiveRowActions>(() => ({
    kind: 'ssisReference',
    can: action => latest.current.canEdit && (action === 'addReference' || latest.current.selected !== undefined),
    run: action => { if (action === 'addReference') service.openAddReference(documentId); else if (action === 'removeReference') service.askRemoveReference(documentId) }
  }), [service, documentId])
  return <div className="ssis-references">
    {editor.writing && <div className="ssis-notice" role="status"><Icon name="loading" /><span className="ssis-notice-text">{editor.writing.text}…</span></div>}
    {editor.notice?.tone === 'success' && <div className="ssis-notice" role="status"><Icon name="check" /><span className="ssis-notice-text">{editor.notice.text}</span>
      <button type="button" aria-label="Dismiss notice" onClick={() => service.dismissReferenceNotice(documentId)}><Icon name="close" /></button></div>}
    {editor.notice?.tone === 'error' && <InlineError message={editor.notice.text} code={editor.notice.code} context={`Changing the references of ${model.name}`}
      actions={[{ label: 'Dismiss', run: () => service.dismissReferenceNotice(documentId) }]} />}
    {model.bindings.length > 0 && <p className="ssis-references-summary">
      <span>{referencesText.bound(model.bindings.length)}</span>
      {missing.length ? <span className="ssis-references-missing">{referencesText.unsupplied(missing.length)} {missing.map(binding => <code key={bindingName(binding)} className="ssis-chip warning" title={bindingName(binding)}>{displayText(binding.variable)}</code>)}</span>
        : <span>{referencesText.allSupplied}</span>}
    </p>}
    <div className="ssis-references-bar" role="toolbar" aria-label="References">
      <button type="button" disabled={!canEdit} onClick={() => service.openAddReference(documentId)}><Icon name="add" />{referencesText.add}</button>
      <button type="button" disabled={!canEdit || selected === undefined} onClick={() => service.askRemoveReference(documentId)}><Icon name="trash" />{referencesText.remove}</button>
      {readOnly && <span className="ssis-properties-note">{readOnly}</span>}
    </div>
    {editor.adding && <AddPanel documentId={documentId} model={model} />}
    {editor.removing !== undefined && <RemoveQuestion documentId={documentId} model={model} referenceId={editor.removing} />}
    {model.references.length === 0 ? <p className="ssis-properties-note">{referencesText.empty}</p>
      : <div className="ssis-properties-grid">
        <LocalGrid table={table} label="References" preset="page" fit maxRows={Infinity} suggestedName={`${displayText(model.name)}-References`} state={gridState} rows={rows}
          onActiveRow={row => service.selectReference(documentId, row === undefined ? undefined : model.references[row]?.id)} />
      </div>}
  </div>
}

/** Add reference: the tree to pick from, what the pick is, what it supplies, then Add or Cancel. */
function AddPanel({ documentId, model }: { readonly documentId: string; readonly model: SsisProjectModel }) {
  const { ssisProperties: service } = useWorkbench()
  const { documents } = useServiceSnapshot(service)
  const editor = documents[documentId]?.references ?? idleReferences
  const groups = useMemo(() => referenceTree(model, editor.filter), [model, editor.filter])
  const items = groups.flatMap(group => group.items.filter(item => !item.taken))
  const filterRef = useRef<HTMLInputElement>(null)
  useEffect(() => { filterRef.current?.focus(); filterRef.current?.closest('.ssis-references')?.scrollIntoView?.({ block: 'nearest' }) }, [])
  const choice = editor.choice
  const optionId = (item: ReferenceChoice) => `${documentId}-ref-${item.type}-${encodeURIComponent(item.folder)}-${encodeURIComponent(item.environment)}`
  const move = (step: number) => {
    if (!items.length) return
    const index = items.findIndex(item => sameChoice(item.choice, choice))
    const next = items[index < 0 ? (step > 0 ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, index + step))]
    service.chooseReference(documentId, next.choice)
    window.document.getElementById(optionId(next.choice))?.scrollIntoView?.({ block: 'nearest' })
  }
  const keys = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); move(event.key === 'ArrowDown' ? 1 : -1) }
    else if (event.key === 'Enter' && choice) { event.preventDefault(); void service.confirmAddReference(documentId) }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); service.closeReferencePanels(documentId) }
  }
  const supplied = choice ? suppliedBy(model, choice.folder, choice.environment) : []
  const covers = choice ? unsupplied(model, model.references).filter(binding => supplied.includes(binding)) : []
  const listId = `${documentId}-ref-list`
  return <div className="ssis-references-panel" role="group" aria-label="Add reference" onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); service.closeReferencePanels(documentId) } }}>
    <h3>Add reference</h3>
    <div className="ssis-references-field">
      <label htmlFor={`${documentId}-ref-filter`}>Environment</label>
      <div className="ssis-references-picker">
        <input ref={filterRef} id={`${documentId}-ref-filter`} type="search" placeholder="Filter environments" value={editor.filter} role="combobox" aria-expanded="true" aria-controls={listId}
          aria-activedescendant={choice ? optionId(choice) : undefined} aria-autocomplete="list" autoComplete="off" spellCheck={false}
          onChange={event => service.setReferenceFilter(documentId, event.target.value.slice(0, 256))} onKeyDown={keys} />
        <div id={listId} role="listbox" aria-label="Environments" className="ssis-references-options">
          {groups.length === 0 && <div className="ssis-references-empty">{referencesText.noMatch}</div>}
          {groups.map(group => <div key={group.id} role="group" aria-label={group.label} className={`ssis-references-group level-${group.level}`}>
            <div className="ssis-references-heading" aria-hidden="true">{displayText(group.label)}</div>
            {group.items.map(item => {
              const on = sameChoice(item.choice, choice)
              return <div key={item.choice.environment} id={optionId(item.choice)} role="option" aria-selected={on} aria-disabled={item.taken || undefined}
                className="ssis-references-option" onMouseDown={event => event.preventDefault()}
                onClick={() => { if (!item.taken) service.chooseReference(documentId, item.choice) }}
                onDoubleClick={() => { if (!item.taken) { service.chooseReference(documentId, item.choice); void service.confirmAddReference(documentId) } }}>
                <Icon name="symbol-variable" /><bdi>{displayText(item.choice.environment)}</bdi>
                <span className="ssis-references-meta">{item.taken ? referencesText.taken : `${formatCount(item.variables)} ${item.variables === 1 ? 'variable' : 'variables'}`}</span>
              </div>
            })}
          </div>)}
        </div>
      </div>
    </div>
    <div className="ssis-references-field">
      <span className="ssis-references-label">Reference</span>
      <div>{choice ? <><code>{displayText(referenceName(choice))}</code> {choice.type === 'R' ? referencesText.relative(displayText(choice.environment)) : referencesText.absolute}</> : <span className="ssis-properties-note">—</span>}</div>
    </div>
    <div className="ssis-references-field">
      <span className="ssis-references-label">Effect</span>
      <div role="status">{choice ? <>{referencesText.supplies(supplied.length)} {supplied.map(binding => displayText(bindingName(binding))).join(', ')}{covers.length ? ` ${referencesText.covers(covers.length)}` : ''}</>
        : <span className="ssis-properties-note">{referencesText.pick}</span>}</div>
    </div>
    <div className="ssis-references-actions">
      <button type="button" onClick={() => service.closeReferencePanels(documentId)}>Cancel</button>
      <button type="button" className="primary" disabled={!choice || !service.canEditReferences(documentId)} onClick={() => void service.confirmAddReference(documentId)}>Add reference</button>
    </div>
  </div>
}

/** Remove's question, in the section: what the removal leaves unsupplied. The safe answer has focus, so a stray Enter removes nothing. */
function RemoveQuestion({ documentId, model, referenceId }: { readonly documentId: string; readonly model: SsisProjectModel; readonly referenceId: number }) {
  const { ssisProperties: service } = useWorkbench()
  const reference = model.references.find(item => item.id === referenceId)
  const cancelRef = useRef<HTMLButtonElement>(null)
  useEffect(() => { cancelRef.current?.focus() }, [referenceId])
  if (!reference) return null
  const lost = lostByRemoving(model, referenceId)
  const textId = `${documentId}-ref-remove`
  return <div className="ssis-confirm ssis-references-remove" role="alertdialog" aria-label="Remove reference" aria-describedby={textId}
    onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); service.closeReferencePanels(documentId) } }}>
    <div id={textId}>
      <p><strong>{referencesText.removeQuestion(displayText(referenceName(reference)))}</strong></p>
      {lost.length ? <><p>{referencesText.removeLoses(lost.length)}</p><ul>{lost.map(binding => <li key={bindingName(binding)}><bdi>{displayText(bindingName(binding))}</bdi> (variable <code>{displayText(binding.variable)}</code>)</li>)}</ul><p>{referencesText.removeKeeps}</p></>
        : <p>{referencesText.removeSafe}</p>}
      <p>{referencesText.jobSteps}</p>
    </div>
    <button type="button" ref={cancelRef} onClick={() => service.closeReferencePanels(documentId)}>Cancel</button>
    <button type="button" className="danger" onClick={() => void service.confirmRemoveReference(documentId)}>Remove reference</button>
  </div>
}
