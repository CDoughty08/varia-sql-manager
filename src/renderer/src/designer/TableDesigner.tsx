import { memo, useCallback, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { columnPropertySpecs, designerCommandEntries, designerStrings, designerToolbar, tablePropertySpecs, type DesignerCommandId } from '../../../shared/designer/catalog.ts'
import { keptDesignerText } from '../../../shared/designer/kept.ts'
import { identityAllowed, parseTypeText } from '../../../shared/designer/type-text.ts'
import { emptyConnections, emptyDocuments, KeptRebindPopoverContent } from '../agent/DocumentState'
import { keptCandidates, noCandidates } from '../agent/kept-documents'
import { useCommandsEnabled, useKeybindingLabel } from '../core/useCommand'
import { useOptionalWorkbench, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import SubDialog from '../dialogs/SubDialog'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import { DocumentHeader } from '../kit/DocumentFrame'
import InlineError from '../kit/InlineError'
import { followPointerDrag } from '../kit/pointer-drag'
import StateChipPopover from '../kit/StateChipPopover'
import PropertyGrid, { type GridGroup, type GridRow } from '../settings/PropertyGrid'
import DesignerGrid, { typeChoices } from './DesignerGrid'
import { parameterRows, type DesignerRow, type DesignerState, type TableDesignerService } from './TableDesignerService'

const yesNo = [{ value: 'Yes', label: 'Yes' }, { value: 'No', label: 'No' }] as const
const typeChoiceItems = typeChoices.map(choice => ({ value: choice, label: choice }))
const commands = designerCommandEntries()
const spec = (id: string) => columnPropertySpecs.find(item => item.id === id)!
const tableSpec = (id: string) => tablePropertySpecs.find(item => item.id === id)!

/** The parameter a type text holds, as typed, while it names no type yet (Length shows what is being typed). */
function parameter(row: DesignerRow, property: 'length' | 'precision' | 'scale', hasPrecision: boolean): string {
  const type = row.type
  if (type) return property === 'length' ? type.max ? 'MAX' : String(type.length ?? '') : String(type[property] ?? '')
  const inside = /\(([^)]*)\)?\s*$/.exec(row.typeText)?.[1]?.split(',') ?? []
  if (property === 'scale' && hasPrecision) return (inside[1] ?? '').trim()
  return (inside[0] ?? '').trim()
}

/** Column Properties for a row: General, then Table Designer's Identity Specification, as SSMS groups them. */
export function columnGroups(state: Pick<DesignerState, 'identityExpanded'>, row: DesignerRow | undefined, editable: boolean, locked: boolean): GridGroup[] {
  if (!row) return []
  const system = row.type?.system ?? /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(row.typeText)?.[1]?.toLowerCase()
  // While the text names no type (a length being typed), the name it starts with still decides the parameter rows.
  const named = system ? parseTypeText(system) : undefined
  const params = parameterRows(row.type ?? (named && 'type' in named ? named.type : undefined))
  const base = (id: string, control: GridRow['control'], value: string, disabled = !editable, extra: Partial<GridRow> = {}): GridRow =>
    ({ key: id, label: spec(id).label, description: spec(id).description, control, value, changed: false, disabled, ...spec(id).parent ? { parent: spec(id).parent } : {}, ...extra })
  const identityOk = !!row.type && identityAllowed(row.type)
  const general = [
    base('name', 'text', row.name),
    base('allowNulls', 'choice', row.allowNulls ? 'Yes' : 'No', !editable || locked, { choices: yesNo }),
    base('dataType', 'combo', row.typeText, !editable, { choices: typeChoiceItems }),
    ...params.length ? [base('length', 'text', parameter(row, 'length', params.precision))] : [],
    ...params.precision ? [base('precision', 'text', parameter(row, 'precision', params.precision))] : [],
    ...params.scale ? [base('scale', 'text', parameter(row, 'scale', params.precision))] : []
  ]
  const identity = [
    base('identitySpecification', 'readonly', row.identity ? 'Yes' : 'No', true, { expanded: state.identityExpanded }),
    base('isIdentity', 'choice', row.identity ? 'Yes' : 'No', !editable || (!identityOk && !row.identity), { choices: yesNo }),
    base('identityIncrement', 'text', row.identity?.increment ?? '', !editable || !row.identity),
    base('identitySeed', 'text', row.identity?.seed ?? '', !editable || !row.identity)
  ]
  return [{ label: 'General', rows: general }, { label: 'Table Designer', rows: identity }]
}

/** Why the design is as it is, for as long as it is: the table exists already, or the design waits for its server. */
function StateChip({ label, icon, detail, restored }: {
  label: string
  icon: 'lock' | 'history'
  detail: string
  restored?: { readonly documentId: string; readonly server: string; readonly isLive: () => boolean; readonly onRetry?: () => void }
}) {
  const [open, setOpen] = useState(false)
  const workbench = useOptionalWorkbench()
  const list = useServiceSnapshot(workbench?.connections ?? emptyConnections)
  useServiceSnapshot(workbench?.documents ?? emptyDocuments)
  const live = restored ? restored.isLive() : false
  const { connections: candidates } = restored && !live ? keptCandidates(workbench, list, restored.server, restored.documentId) : noCandidates
  const attachText = (count: number) => keptDesignerText.restoredAttach(restored?.server ?? '', count)
  const triggerTitle = restored ? (live ? keptDesignerText.notReread : candidates.length > 0 ? attachText(candidates.length) : detail) : detail
  return <StateChipPopover open={open} onOpenChange={setOpen} tone="info" placement="below" align="end" triggerClassName="table-designer-chip" triggerTitle={triggerTitle} popoverAriaLabel={label}
    autoFocusOnKeyboard={!!restored} onFocusLost={restored ? () => workbench?.documents.focusAfterRead(restored.documentId) : undefined}
    triggerContent={<><Icon name={icon} /><span>{label}</span></>}>
    {dismiss => restored
      ? <>
          <KeptRebindPopoverContent documentId={restored.documentId} server={restored.server} isLive={restored.isLive}
            disconnectedText={detail} connectedText={keptDesignerText.notReread} attachText={attachText} dismiss={dismiss} />
          {live && restored.onRetry && <div className="agent-suspend-pop-actions">
            <button type="button" className="ui-button" data-control-size="dense" data-control-variant="primary" onClick={() => { dismiss(); restored.onRetry!() }}>Retry</button>
          </div>}
        </>
      : <p className="table-designer-chip-detail">{detail}</p>}
  </StateChipPopover>
}

const Toolbar = memo(function Toolbar({ id, propertiesVisible, phase, notice, server, restored, restoreFailed }: { id: string; propertiesVisible: boolean; phase: DesignerState['phase']; notice?: string; server: string; restored?: boolean; restoreFailed?: boolean }) {
  const { commands: service, designers } = useWorkbench()
  // Its buttons say what works in this designer, also while a document in another group is the active one.
  const args = { tabId: id, judgedBy: id }
  const removable = useCommandsEnabled([{ id: 'tableDesigner.removePrimaryKey', args }])[0]
  const ids: DesignerCommandId[] = designerToolbar.map(cmd => cmd === 'tableDesigner.setPrimaryKey' && removable ? 'tableDesigner.removePrimaryKey' : cmd)
  const enabled = useCommandsEnabled(ids.map(cmd => ({ id: cmd, args })))
  const properties = useKeybindingLabel('tableDesigner.properties')
  return <div className="table-designer-toolbar" role="toolbar" aria-label="Table Designer">
    {ids.map((cmd, index) => <button key={cmd} className="icon-button" aria-label={commands[cmd].title} title={commands[cmd].title} disabled={!enabled[index]}
      onClick={() => void service.execute(cmd, args, 'toolbar')}>{commands[cmd].icon && <Icon name={commands[cmd].icon} />}</button>)}
    <span className="toolbar-divider" />
    <button className="icon-button" aria-label="Properties" aria-pressed={propertiesVisible} title={properties ? `Properties (${properties.text})` : 'Properties'}
      onClick={() => void service.execute('tableDesigner.properties', { tabId: id }, 'toolbar')}><Icon name="settings-gear" /></button>
    <span className="table-designer-status" role="status">{phase === 'loading' ? designerStrings.reading : phase === 'saving' ? designerStrings.savingStatus : ''}</span>
    {phase === 'saving' && <button className="ui-button" data-control-size="dense" data-control-variant="secondary"
      onClick={() => { void service.execute('tableDesigner.stop', { tabId: id }, 'toolbar'); designers.focus(id) }}>Stop</button>}
    {notice && <StateChip label={phase === 'saved' ? designerStrings.savedChip : designerStrings.restoredChip} icon={phase === 'saved' ? 'lock' : 'history'} detail={notice}
      restored={phase !== 'saved' && restored ? { documentId: id, server, isLive: () => designers.live(id), ...restoreFailed ? { onRetry: () => designers.retryRestoredRefresh(id) } : {} } : undefined} />}
  </div>
})

/**
 * A table designer document: the toolbar strip with what is running and the design's state, the column grid, the splitter,
 * Column Properties, and the Properties panel (F4) on the right. Outcomes are notifications, so nothing moves the grid. Choose Name and Save Change Script open over it.
 */
export default function TableDesigner({ documentId }: { documentId: string }) {
  const workbench = useWorkbench()
  const service = workbench.designers
  const { designers } = useServiceSnapshot(service)
  const state = designers[documentId]
  const split = state?.split ?? 0.55
  const [focusedProperty, setFocusedProperty] = useState<string>()
  const [focusedTableProperty, setFocusedTableProperty] = useState<string>()
  const content = useRef<HTMLDivElement | null>(null)
  const hasState = !!state
  const row = state ? state.rows[state.current.row] : undefined
  const editable = !!state && service.canEdit(state.id)
  const locked = !!state && !!row && service.nullsLocked(state, row)
  const identityExpanded = state?.identityExpanded ?? true
  const columnRows = useMemo(() => hasState ? columnGroups({ identityExpanded }, row, editable, locked) : [], [hasState, identityExpanded, row, editable, locked])
  const identityColumn = useMemo(() => state?.rows.find(item => item.identity)?.name ?? '', [state?.rows])
  const tableName = state?.name ?? ''
  const databaseName = state?.database ?? ''
  const schemaName = state?.schema ?? ''
  const serverName = state?.server ?? ''
  const tableModel = state?.model
  const tableGroups = useMemo<GridGroup[]>(() => !hasState ? [] : [
    { label: '(Identity)', rows: [
      { key: 'tableName', label: tableSpec('tableName').label, description: tableSpec('tableName').description, control: 'text', value: tableName, changed: false, disabled: !editable },
      { key: 'databaseName', label: tableSpec('databaseName').label, description: tableSpec('databaseName').description, control: 'readonly', value: databaseName, changed: false, disabled: true },
      { key: 'schema', label: tableSpec('schema').label, description: tableSpec('schema').description, control: 'choice', value: schemaName, changed: false, disabled: !editable || !tableModel,
        choices: (tableModel?.schemas.includes(schemaName) ? tableModel.schemas : [schemaName, ...tableModel?.schemas ?? []]).map(schema => ({ value: schema, label: schema })) },
      { key: 'serverName', label: tableSpec('serverName').label, description: tableSpec('serverName').description, control: 'readonly', value: serverName, changed: false, disabled: true }
    ] },
    { label: 'Table Designer', rows: [
      { key: 'identityColumn', label: tableSpec('identityColumn').label, description: tableSpec('identityColumn').description, control: 'readonly', value: identityColumn, changed: false, disabled: true },
      { key: 'dataSpace', label: tableSpec('dataSpace').label, description: tableSpec('dataSpace').description, control: 'readonly', value: tableModel?.defaultFilegroup ?? '', changed: false, disabled: true }
    ] }
  ], [hasState, tableName, databaseName, schemaName, serverName, tableModel, identityColumn, editable])
  const currentRowRef = useRef(state?.current.row ?? 0)
  currentRowRef.current = state?.current.row ?? 0
  const toggleIdentity = useCallback(() => service.toggleIdentity(documentId), [service, documentId])
  const changeColumnProperty = useCallback(
    (key: string, text: string) => service.setColumnProperty(documentId, currentRowRef.current, key as Parameters<TableDesignerService['setColumnProperty']>[2], text),
    [service, documentId]
  )
  const changeTableProperty = useCallback(
    (key: string, text: string) => service.setTableProperty(documentId, key as 'tableName' | 'schema', text),
    [service, documentId]
  )
  if (!state) return <div className="table-designer" />
  const drag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const box = content.current?.getBoundingClientRect()
    if (!box || event.button !== 0) return
    // No text selection starts under the drag, as with the other splitters.
    event.preventDefault()
    followPointerDrag(event.currentTarget, event.pointerId, moved => service.setSplit(state.id, (moved.clientY - box.top) / box.height))
  }
  const splitterKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      const current = service.get(state.id)?.split ?? split
      service.setSplit(state.id, current + (event.key === 'ArrowUp' ? -0.05 : 0.05))
    }
  }
  const prompt = state.prompt
  return <div className="table-designer" data-designer={state.id}>
    <DocumentHeader id={state.id} title={tableName || 'Table Designer'}
      crumbs={[serverName, databaseName, schemaName].filter(Boolean).map(label => ({ label }))} />
    <Toolbar id={state.id} propertiesVisible={state.propertiesVisible} phase={state.phase} notice={state.notice} server={state.server} restored={state.restored} restoreFailed={state.restoreFailed} />
    <div className="table-designer-main">
      <div className="table-designer-content" ref={content}>
        <div className="table-designer-top" style={{ flexBasis: `${split * 100}%` }}>
          {state.phase === 'loadFailed'
            ? <div className="table-designer-problem"><InlineError message={state.error ?? designerStrings.loadFailed} /></div>
            : <DesignerGrid state={state} service={service} editable={editable} />}
        </div>
        <div className="table-designer-splitter" role="separator" aria-orientation="horizontal" aria-label="Resize Column Properties" aria-valuenow={Math.round(split * 100)} aria-valuemin={15} aria-valuemax={85}
          tabIndex={0} onPointerDown={drag} onKeyDown={splitterKey} />
        <section className="table-designer-column-properties" aria-label="Column Properties">
          <div className="table-designer-section-head">
            <span>Column Properties</span>
            <button className="icon-button" aria-label="Categorized" aria-pressed={state.order === 'categorized'} title="Categorized" onClick={() => service.setOrder(state.id, 'categorized')}><Icon name="list-tree" /></button>
            <button className="icon-button" aria-label="Alphabetical" aria-pressed={state.order === 'alphabetical'} title="Alphabetical" onClick={() => service.setOrder(state.id, 'alphabetical')}><Icon name="case-sensitive" /></button>
          </div>
          {row ? <PropertyGrid label="Column Properties" groups={columnRows} order={state.order} idPrefix={`${state.id}-column-`} focused={focusedProperty} onFocusRow={setFocusedProperty}
            onToggle={toggleIdentity} onChange={changeColumnProperty} />
            : <EmptyState icon="list-tree" title="No column selected" detail="Select a column to see its properties." />}
          {focusedProperty && row && <p className="table-designer-description">{columnPropertySpecs.find(item => item.id === focusedProperty)?.description}</p>}
        </section>
      </div>
      {state.propertiesVisible && <aside className="table-designer-properties" aria-label="Properties">
        <div className="table-designer-section-head"><span>Properties</span></div>
        <PropertyGrid label="Properties" groups={tableGroups} idPrefix={`${state.id}-table-`} focused={focusedTableProperty} onFocusRow={setFocusedTableProperty} onChange={changeTableProperty} />
        {focusedTableProperty && <p className="table-designer-description">{tablePropertySpecs.find(item => item.id === focusedTableProperty)?.description}</p>}
      </aside>}
    </div>
    {prompt?.kind === 'chooseName' && <ChooseName state={state} service={service} value={prompt.value} error={prompt.error} />}
    {prompt?.kind === 'script' && <SubDialog title={designerStrings.changeScriptTitle} okLabel="Yes" cancelLabel="No" onOk={() => void service.answerScript(state.id, true)} onCancel={() => void service.answerScript(state.id, false)}>
      <p>{designerStrings.changeScriptPrompt}</p>
      {prompt.warnings.map(warning => <p key={warning} className="table-designer-warning">{warning}</p>)}
      <textarea className="table-designer-script" readOnly value={prompt.text} aria-label="Change Script" spellCheck={false} rows={14} />
    </SubDialog>}
  </div>
}

function ChooseName({ state, service, value, error }: { state: DesignerState; service: TableDesignerService; value: string; error?: string }) {
  const [text, setText] = useState(value)
  const inputId = `${state.id}-choose-name`
  return <SubDialog title={designerStrings.chooseNameTitle} onOk={() => service.answerName(state.id, text)} onCancel={() => service.answerName(state.id, undefined)} initialFocus={inputId}>
    <label htmlFor={inputId}>{designerStrings.chooseNameLabel}</label>
    <input id={inputId} value={text} onChange={event => setText(event.target.value)} aria-invalid={error ? true : undefined} aria-errormessage={error ? inputId + '-error' : undefined}
      onFocus={event => event.currentTarget.select()} spellCheck={false} />
    {error && <span className="options-field-error" id={inputId + '-error'}>{error}</span>}
  </SubDialog>
}
