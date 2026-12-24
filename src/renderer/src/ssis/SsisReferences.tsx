import { useEffect, useMemo, useRef, type KeyboardEvent } from 'react'
import { displayText } from '../../../shared/explorer/refs.ts'
import type { LocalTableData } from '../../../shared/results/local-table.ts'
import type { SsisProjectModel } from '../../../shared/ssis/schema.ts'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { LocalGrid, useGrownColumns } from '../grid/LocalGrid'
import Icon from '../Icon'
import InlineError from '../kit/InlineError'
import type { LiveRowActions } from '../menus/targets'
import type { GridViewState } from '../results/ResultsService'
import { formatCount } from '../results/status'
import { CatalogQuestion, freshEnterOnly, usePanelFocus } from './CatalogPanel'
import { alreadyReferenced, bindingName, environmentKey, lostByRemoving, referenceName, referenceTree, sameChoice, suppliedBy, suppliedByReference, unsupplied, type ReferenceChoice } from './references'
import { idleReferences } from './SsisPropertiesService'

/** The section's words, in one place for its tests. */
export const referencesText = {
  add: 'Add reference',
  remove: 'Remove',
  empty: 'This project references no environments. Add one to run its packages with an environment\'s variables.',
  bound: (count: number, cut = false) => `${cut ? 'At least ' : ''}${formatCount(count)} ${count === 1 ? 'parameter is' : 'parameters are'} bound to environment variables.`,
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
  partial: 'The project\'s read was cut short, so what other environments supply may be missing here.',
  chosenTaken: 'The project references this environment already.',
  taken: 'already referenced'
} as const

/** The list's rows as the page shows them (Copy and Save write this text). */
export function referencesTable(model: SsisProjectModel): LocalTableData {
  const variables = new Map(model.environments.map(environment => [environmentKey(environment.folder, environment.name), environment.variables]))
  return {
    columns: [{ name: 'Environment' }, { name: 'Environment folder' }, { name: 'Variables' }, { name: 'Supplies' }, { name: 'Validation status' }],
    rows: model.references.map(reference => {
      const folder = reference.type === 'R' ? model.folder : reference.folder ?? '', count = variables.get(environmentKey(folder, reference.environment))
      const supplied = suppliedByReference(model, reference)
      return [displayText(reference.environment), displayText(reference.type === 'R' ? '.' : reference.folder ?? ''), count === undefined ? '' : formatCount(count),
        supplied.length ? `${formatCount(supplied.length)} (${supplied.map(binding => displayText(bindingName(binding))).join(', ')})` : '', validationText(reference.validationStatus)]
    })
  }
}
const validationText = (code: string) => code === 'N' ? 'Not validated' : code
const choiceKey = (choice: ReferenceChoice) => `${choice.type}\u0000${choice.folder}\u0000${choice.environment}`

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
  useGrownColumns(table, gridState)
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
  // Closing the Add panel or the Remove question unmounts what had focus: it goes back to the button that
  // opened it, or to the toolbar and then Add reference once a write that disabled them has ended, so the keyboard never lands on the page's body.
  const barRef = useRef<HTMLDivElement>(null), addRef = useRef<HTMLButtonElement>(null), removeRef = useRef<HTMLButtonElement>(null)
  // The Remove question shows only while its reference is in the model (a refresh may drop it).
  const open = editor.adding || model.references.some(reference => reference.id === editor.removing)
  const wasOpen = useRef(open), wasRemoving = useRef(false)
  useEffect(() => {
    const doc = barRef.current?.ownerDocument ?? addRef.current?.ownerDocument ?? window.document
    const active = doc.activeElement
    const lost = !active || active === doc.body || !active.isConnected
    if (wasOpen.current && !open && lost) (!canEdit ? barRef.current : wasRemoving.current && removeRef.current && !removeRef.current.disabled ? removeRef.current : addRef.current)?.focus()
    else if (canEdit && active === barRef.current) addRef.current?.focus()
    wasOpen.current = open
    wasRemoving.current = editor.removing !== undefined
  }, [open, canEdit, editor.removing])
  return <div className="ssis-references">
    {editor.writing && <div className="ssis-notice" role="status"><Icon name="loading" spin /><span className="ssis-notice-text">{editor.writing.text}…</span></div>}
    {editor.notice?.tone === 'success' && <div className="ssis-notice" role="status"><Icon name="check" /><span className="ssis-notice-text">{editor.notice.text}</span>
      <button type="button" aria-label="Dismiss notice" onClick={() => service.dismissReferenceNotice(documentId)}><Icon name="close" /></button></div>}
    {editor.notice?.tone === 'error' && <InlineError message={editor.notice.text} code={editor.notice.code} context={`Changing the references of ${model.name}`}
      actions={[{ label: 'Dismiss', run: () => service.dismissReferenceNotice(documentId) }]} />}
    {model.bindings.length > 0 && <p className="ssis-references-summary">
      <span>{referencesText.bound(model.bindings.length, model.truncated)}</span>
      {model.truncated ? <span>{referencesText.partial}</span>
        : missing.length ? <span className="ssis-references-missing">{referencesText.unsupplied(missing.length)} {missing.map(binding => <code key={bindingName(binding)} className="ssis-chip warning" title={bindingName(binding)}>{displayText(binding.variable)}</code>)}</span>
        : <span>{referencesText.allSupplied}</span>}
    </p>}
    <div className="ssis-references-bar" role="toolbar" aria-label="References" tabIndex={-1} ref={barRef} {...freshEnterOnly}>
      <button type="button" ref={addRef} disabled={!canEdit} onClick={() => service.openAddReference(documentId)}><Icon name="add" />{referencesText.add}</button>
      <button type="button" ref={removeRef} disabled={!canEdit || selected === undefined} onClick={() => service.askRemoveReference(documentId)}><Icon name="trash" />{referencesText.remove}</button>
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
  const panelRef = usePanelFocus(documentId, editor.opened)
  const choice = editor.choice
  // Ids by position: names may hold any character, and two folder/environment pairs can spell the same text.
  const ids = useMemo(() => new Map(groups.flatMap((group, at) => group.items.map((item, index) => [choiceKey(item.choice), `${documentId}-ref-${at}-${index}`] as const))), [groups, documentId])
  const optionId = (item: ReferenceChoice) => ids.get(choiceKey(item))
  const taken = !!choice && alreadyReferenced(model, choice)
  const move = (step: number) => {
    if (!items.length) return
    const index = items.findIndex(item => sameChoice(item.choice, choice))
    const next = items[index < 0 ? (step > 0 ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, index + step))]
    service.chooseReference(documentId, next.choice)
    const id = optionId(next.choice)
    const doc = filterRef.current?.ownerDocument ?? window.document
    if (id) doc.getElementById(id)?.scrollIntoView?.({ block: 'nearest' })
  }
  const keys = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); move(event.key === 'ArrowDown' ? 1 : -1) }
    else if (event.key === 'Enter' && choice && !taken) { event.preventDefault(); void service.confirmAddReference(documentId) }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); service.closeReferencePanels(documentId) }
  }
  const supplied = choice ? suppliedBy(model, choice.folder, choice.environment) : []
  const covers = choice ? unsupplied(model, model.references).filter(binding => supplied.includes(binding)) : []
  const listId = `${documentId}-ref-list`
  return <div ref={element => { panelRef.current = element }} className="ssis-references-panel" data-catalog-panel role="group" aria-label="Add reference" {...freshEnterOnly} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); service.closeReferencePanels(documentId) } }}>
    <h3>Add reference</h3>
    <div className="ssis-references-field">
      <label htmlFor={`${documentId}-ref-filter`}>Environment</label>
      <div className="ssis-references-picker">
        <input ref={filterRef} id={`${documentId}-ref-filter`} type="search" placeholder="Filter environments" value={editor.filter} role="combobox" aria-expanded="true" aria-controls={listId}
          aria-activedescendant={choice ? optionId(choice) : undefined} aria-autocomplete="list" autoComplete="off" spellCheck={false}
          onChange={event => service.setReferenceFilter(documentId, event.target.value.slice(0, 256))} onKeyDown={keys} />
        <div id={listId} role="listbox" aria-label="Environments" className="ssis-references-options">
          {groups.length === 0 && <div className="ssis-references-empty">{referencesText.noMatch}</div>}
          {groups.map(group => group.items.length === 0
            ? <div key={group.id} className="ssis-references-heading" aria-hidden="true">{displayText(group.label)}</div>
            : <div key={group.id} role="group" aria-label={group.label} className={`ssis-references-group level-${group.level}`}>
            <div className="ssis-references-heading" aria-hidden="true" title={displayText(group.label)}>{displayText(group.label)}</div>
            {group.items.map(item => {
              const on = sameChoice(item.choice, choice)
              return <div key={item.choice.environment} id={optionId(item.choice)} role="option" aria-selected={on} aria-disabled={item.taken || undefined}
                className="ssis-references-option" onMouseDown={event => event.preventDefault()}
                onClick={() => { if (!item.taken) service.chooseReference(documentId, item.choice) }}
                onDoubleClick={() => { if (!item.taken) { service.chooseReference(documentId, item.choice); void service.confirmAddReference(documentId) } }}>
                <Icon name="symbol-variable" /><bdi className="ssis-references-name" title={displayText(item.choice.environment)}>{displayText(item.choice.environment)}</bdi>
                <span className="ssis-references-meta">{item.taken ? referencesText.taken : `${formatCount(item.variables)} ${item.variables === 1 ? 'variable' : 'variables'}`}</span>
              </div>
            })}
          </div>)}
        </div>
      </div>
    </div>
    <div className="ssis-references-field">
      <span className="ssis-references-label">Reference</span>
      <div className="ssis-references-value">{choice ? <><bdi className="ssis-references-path">{displayText(referenceName(choice))}</bdi><span className="ssis-properties-note">{choice.type === 'R' ? referencesText.relative(displayText(choice.environment)) : referencesText.absolute}</span></> : <span className="ssis-properties-note">—</span>}</div>
    </div>
    <div className="ssis-references-field">
      <span className="ssis-references-label">Effect</span>
      <div className="ssis-references-effect">{taken ? referencesText.chosenTaken : choice ? <>{referencesText.supplies(supplied.length)} {supplied.map(binding => displayText(bindingName(binding))).join(', ')}{covers.length ? ` ${referencesText.covers(covers.length)}` : ''}</>
        : <span className="ssis-properties-note">{referencesText.pick}</span>}
        {choice && model.truncated && <div className="ssis-properties-note">{referencesText.partial}</div>}</div>
    </div>
    <div className="ssis-references-actions">
      <button type="button" onClick={() => service.closeReferencePanels(documentId)}>Cancel</button>
      <button type="button" className="primary" disabled={!choice || taken || !service.canEditReferences(documentId)} onClick={() => void service.confirmAddReference(documentId)}>Add reference</button>
    </div>
  </div>
}

/** Remove's question, in the section: what the removal leaves unsupplied. The safe answer has focus, so a stray Enter removes nothing. */
function RemoveQuestion({ documentId, model, referenceId }: { readonly documentId: string; readonly model: SsisProjectModel; readonly referenceId: number }) {
  const { ssisProperties: service } = useWorkbench()
  const { documents } = useServiceSnapshot(service)
  const reference = model.references.find(item => item.id === referenceId)
  if (!reference) return null
  const lost = lostByRemoving(model, referenceId)
  return <CatalogQuestion documentId={documentId} label="Remove reference" opened={documents[documentId]?.references.opened} onClose={() => service.closeReferencePanels(documentId)}
    onSubmit={() => void service.confirmRemoveReference(documentId)} submitLabel="Remove reference" submitDisabled={!service.canEditReferences(documentId)}>
    <p><strong>{referencesText.removeQuestion(displayText(referenceName(reference)))}</strong></p>
    {lost.length ? <><p>{referencesText.removeLoses(lost.length)}</p><ul>{lost.map(binding => <li key={bindingName(binding)}><bdi>{displayText(bindingName(binding))}</bdi> (variable <code>{displayText(binding.variable)}</code>)</li>)}</ul><p>{referencesText.removeKeeps}</p></>
      : <p>{referencesText.removeSafe}</p>}
    {model.truncated && <p>{referencesText.partial}</p>}
    <p>{referencesText.jobSteps}</p>
  </CatalogQuestion>
}
