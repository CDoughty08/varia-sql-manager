import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ActionStep } from '../../../shared/actions/schema.ts'
import { displayText } from '../../../shared/explorer/refs.ts'
import type { LocalTableData } from '../../../shared/results/local-table.ts'
import {
  ssisEnvironmentVariableDataTypes,
  ssisLimits,
  ssisParameterDataTypes,
  type SsisEnvironmentVariableDataType,
  type SsisParameterDataType
} from '../../../shared/ssis/catalog.ts'
import {
  cloneEnvironmentMaxPayloadBytes,
  estimateCloneEnvironmentBytes,
  type SsisAction,
  type SsisCloneEnvironmentVariable,
  type SsisEnvironmentModel,
  type SsisFolderModel,
  type SsisPackageModel,
  type SsisParameter,
  type SsisProjectModel
} from '../../../shared/ssis/schema.ts'
import { ssisValueNote, ssisValueProblem, ssisValueRule } from '../../../shared/ssis/values.ts'
import { useOptionalWorkbench, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { GrownGrid } from '../grid/LocalGrid'
import Icon from '../Icon'
import { fieldAria } from '../kit/PropertyField'
import StateChipPopover from '../kit/StateChipPopover'
import { stepWords } from '../kit/StepList'
import type { LiveRowActions } from '../menus/targets'
import type { GridViewState } from '../results/ResultsService'
import { CatalogPanel, CatalogQuestion, freshEnterOnly, usePanelToolbar } from './CatalogPanel'
import { sensitiveMask } from './properties-view'
import { idleCatalogEditor, idleEnvironmentDraft, type CatalogWriteNotice, type SsisEnvironmentDraft } from './SsisPropertiesService'

const normalizeBool = (value: string): 'True' | 'False' =>
  /^(true|1|-1)$/i.test(value.trim()) ? 'True' : 'False'

const asEnvDataType = (value: string): SsisEnvironmentVariableDataType =>
  (ssisEnvironmentVariableDataTypes as readonly string[]).includes(value) ? value as SsisEnvironmentVariableDataType : 'String'

const asParamDataType = (value: string): SsisParameterDataType =>
  (ssisParameterDataTypes as readonly string[]).includes(value) ? value as SsisParameterDataType : 'String'

/** What is wrong with a typed value, once there is one: an empty field is not refused before anything was typed. */
const typedProblem = (dataType: string, value: string) => value ? ssisValueProblem(dataType, value) : undefined
const sensitiveNotice = 'Sensitive values are cleared when you leave this tab.'
const valueAria = (id: string, dataType: string, value: string, sensitive = false) => {
  const error = typedProblem(dataType, value)
  return fieldAria(id, { description: sensitive ? sensitiveNotice : undefined, ...error ? { error } : { note: ssisValueRule(dataType) } })
}

function SensitiveValueChoice({ id, dataType, value, onChange }: {
  readonly id: string; readonly dataType: string; readonly value: string | undefined; readonly onChange: (value: string | undefined) => void
}) {
  const isString = dataType === 'String'
  return <div className="ssis-sensitive-choice">
    <p id={`${id}-description`} className="ssis-properties-note">{sensitiveNotice} {isString ? 'Enter a value or choose an empty string.' : 'Enter the value again when you return.'}</p>
    {isString && <label className="checkbox-label">
      <input id={`${id}-empty`} type="checkbox" checked={value === ''} disabled={!!value} onChange={event => onChange(event.target.checked ? '' : undefined)} />
      <span>Use an empty string</span>
    </label>}
  </div>
}
const longestValueNote = ssisEnvironmentVariableDataTypes.map(type => ssisValueNote(type) ?? '').reduce((longest, note) => note.length > longest.length ? note : longest)
/** Under a typed value's field, what it must be: a note that turns into the error, so typing moves nothing. `listed`: the field is
 *  a list of its values. `reserve` keeps the longest note's room, where the type can still be changed: another type moves nothing either. */
function ValueRule({ id, dataType, value, listed, reserve }: { readonly id: string; readonly dataType: string; readonly value: string; readonly listed: boolean; readonly reserve?: boolean }) {
  const rule = listed ? undefined : ssisValueRule(dataType), note = ssisValueNote(dataType), wrong = !!typedProblem(dataType, value)
  const line = rule && <p className={wrong ? 'property-field-error' : 'property-field-note'} id={`${id}-${wrong ? 'error' : 'note'}`} title={note === rule ? undefined : rule}>
    <Icon name={wrong ? 'error' : 'info'} />{note === rule ? rule : <><span aria-hidden="true">{note}</span><span className="visually-hidden">{rule}</span></>}
  </p>
  if (!reserve) return line || null
  return <div className="ssis-value-rule">{line}<p className="property-field-note property-field-reserve" data-reserve={longestValueNote} aria-hidden="true" /></div>
}

/** Per-step status list rendered after multi-step SSISDB writes (no outer transaction). */
function StepResultsList({ steps }: { readonly steps: readonly ActionStep[] }) {
  if (steps.length === 0) return null
  return <ul className="ssis-env-steps" aria-label="Step results">
    {steps.map((step, index) => {
      const icon = step.status === 'done' ? 'pass' : step.status === 'failed' ? 'error' : step.status === 'cancelled' ? 'warning' : 'circle-outline'
      return <li key={`${index}-${step.title}`} className={`ssis-env-step is-${step.status}`}>
        <Icon name={icon} />
        <span className="ssis-env-step-title">{displayText(step.title)}</span>
        <span className="ssis-env-step-status">{stepWords[step.status]}</span>
        {step.message && <span className="ssis-env-step-msg">{step.message}</span>}
      </li>
    })}
  </ul>
}

/** Whether an ended write left steps to look at: a Clone Environment's, or a target it left incomplete. */
const hasSteps = (notice: CatalogWriteNotice | undefined) => (notice?.steps?.length ?? 0) > 1 || !!notice?.partialCloneTarget

function writeLabel(writing: NonNullable<WriteStatusProps['writing']>): string {
  if (writing.stopping) return 'Stopping…'
  switch (writing.verb) {
    case undefined: return `${writing.text}…`
    case 'createFolder': case 'createEnvironment': case 'createEnvironmentVariable': return 'Creating…'
    case 'deleteEnvironment': case 'deleteEnvironmentVariable': return 'Deleting…'
    case 'cloneEnvironment': return 'Cloning…'
    case 'clearObjectParameterValue': return 'Clearing…'
    default: return 'Saving…'
  }
}

/**
 * A catalog toolbar's place for what a write is doing: a status chip with a floating popover, for a write in flight (with
 * Stop) and for the steps of a Clone Environment (with optional cleanup of a partial clone target). The place is there from
 * the start, so a write that starts under an open form never wraps the toolbar and moves the form; words that do not fit are
 * cut, and whole in the popover. Outcomes themselves go to NotificationService toasts only, never in-flow above the toolbar
 * or grid.
 */
export function CatalogWriteStatus({ readOnly, ...props }: WriteStatusProps & { readonly readOnly?: string }) {
  if (readOnly && !props.writing && !hasSteps(props.notice)) return <span className="ssis-properties-note">{readOnly}</span>
  return <div className="ssis-env-status"><CatalogWriteStatusChip {...props} /></div>
}

interface WriteStatusProps {
  readonly documentId: string
  readonly notice?: CatalogWriteNotice
  readonly writing?: { readonly requestId: string; readonly verb?: SsisAction['verb']; readonly text: string; readonly stopping?: boolean }
  readonly canWrite: boolean
  readonly stoppable?: boolean
}

function CatalogWriteStatusChip({ documentId, notice, writing, canWrite, stoppable = true }: WriteStatusProps) {
  const { ssisProperties: service } = useWorkbench()
  const [open, setOpen] = useState(false)
  const summary = hasSteps(notice)
  useEffect(() => {
    if (!writing && !summary) setOpen(false)
  }, [writing, summary])

  if (writing) {
    const label = writeLabel(writing)
    return <>
      <StateChipPopover
        open={open}
        onOpenChange={setOpen}
        tone="info"
        placement="below"
        align="end"
        autoFocusOnKeyboard
        triggerClassName="ssis-tool ssis-env-status-chip"
        triggerAriaLabel={writing.verb || writing.stopping ? `${label} ${writing.text}` : `Catalog write in progress: ${writing.text}`}
        triggerContent={<><Icon name="loading" spin /><span className="ssis-env-status-text">{label}</span></>}
        popoverAriaLabel="Catalog write status"
      >
        <div className="ssis-env-status-popover">
          <p className="ssis-properties-note">{writing.stopping ? 'Canceling request in SQL Server…' : `${writing.text}…`}</p>
        </div>
      </StateChipPopover>
      {stoppable && <button type="button" className="danger" disabled={writing.stopping} onClick={() => service.stopCatalogAction(documentId)}>
        <Icon name="debug-stop" />Stop
      </button>}
    </>
  }

  if (!notice || !summary) return null
  const steps = notice.steps ?? []
  const doneCount = steps.filter(step => step.status === 'done').length
  const label = notice.tone === 'success'
    ? `Clone complete (${steps.length} steps)`
    : `Clone incomplete (${doneCount}/${steps.length})`

  return <StateChipPopover
    open={open}
    onOpenChange={setOpen}
    tone={notice.tone === 'error' ? 'error' : 'success'}
    placement="below"
    align="end"
    autoFocusOnKeyboard
    triggerClassName="ssis-tool ssis-env-status-chip"
    triggerAriaLabel={label}
    triggerContent={<><Icon name={notice.tone === 'error' ? 'error' : 'pass'} /><span className="ssis-env-status-text">{label}</span></>}
    popoverAriaLabel="Catalog write step results"
  >
    <div className="ssis-env-status-popover">
      <p className="ssis-properties-note">{notice.text}</p>
      <StepResultsList steps={steps} />
      <div className="ssis-references-actions">
        {notice.partialCloneTarget && <button type="button" className="danger" disabled={!canWrite}
          onClick={() => {
            const target = notice.partialCloneTarget!
            setOpen(false)
            void service.runCatalogAction(
              documentId,
              { verb: 'deleteEnvironment', folder: target.folder, environment: target.environment },
              `Delete partial target ${target.folder}\\${target.environment}`
            )
          }}>
          <Icon name="trash" />Delete partial target
        </button>}
        <button type="button" onClick={() => { setOpen(false); service.dismissCatalogNotice(documentId) }}>Dismiss</button>
      </div>
    </div>
  </StateChipPopover>
}

export interface SsisEnvironmentEditorProps {
  /** One active panel and Script preview, whether opened from the document header or from Variables. */
  readonly children: (tools: ReactNode, lead: ReactNode, variables: ReactNode) => ReactNode
  readonly documentId: string
  readonly model: SsisEnvironmentModel
  readonly label: string
  readonly table: LocalTableData
  readonly empty: string
  readonly suggestedName: string
  readonly state: GridViewState
}

/**
 * Environment Properties › Variables editor: inline variable CRUD (create, edit value, edit Description via
 * set_environment_variable_property or Sensitive via set_environment_variable_protection, delete), Delete Environment
 * with confirmation, and Clone Environment… with explicit sensitive-variable handling and per-step results.
 */
export default function SsisEnvironmentEditor({ documentId, model, label, table, empty, suggestedName, state: gridState, children }: SsisEnvironmentEditorProps) {
  const { ssisProperties: service } = useWorkbench()
  const { documents } = useServiceSnapshot(service)
  const doc = documents[documentId]
  const editor = doc?.catalogEditor ?? idleCatalogEditor
  const draft = editor.envDraft ?? idleEnvironmentDraft
  const canWrite = service.canWriteCatalog(documentId)

  // Non-secret drafts persist in SsisPropertiesService across tab switches; sensitive values stay strictly local.
  // Only the active Add or Edit form can supply a secret. Undefined means missing, '' is an explicit choice.
  // Only a public selection can be restored. Any password edit (even clearing
  // and retyping the same text) discards it together with the previous input.
  const [secretInput, setSecretInput] = useState<{ value?: string; publicBoolean?: 'True' | 'False' }>({})
  const variableSecret = secretInput.value
  const setVariableSecret = (value: string | undefined) => setSecretInput({ value })
  const [secretCloneValues, setSecretCloneValues] = useState<ReadonlyMap<string, string>>(() => new Map())
  const setCloneValue = (name: string, value: string) => {
    setSecretCloneValues(previous => {
      const next = new Map(previous)
      if (value) next.set(name, value)
      else next.delete(name)
      return next
    })
  }

  const patchDraft = (change: Partial<SsisEnvironmentDraft> | ((prev: SsisEnvironmentDraft) => SsisEnvironmentDraft)) => {
    service.updateEnvironmentDraft(documentId, prev => typeof change === 'function' ? change(prev) : { ...prev, ...change })
  }

  const {
    selectedName, panel, opened,
    newName, newType, newSensitive, newDescription,
    editPropName, editPropValue,
    cloneFolder, cloneName, cloneDescription
  } = draft
  const newValue = newSensitive ? variableSecret ?? '' : draft.newValue
  const editValue = panel.kind === 'editValue' && panel.sensitive ? variableSecret ?? '' : draft.editValue
  const cloneVars = useMemo(
    () => draft.cloneVars.map(item => item.sensitive ? { ...item, value: secretCloneValues.get(item.name) ?? '' } : item),
    [draft.cloneVars, secretCloneValues]
  )

  const setNewValue = (value: string) => {
    if (newSensitive) setVariableSecret(value || undefined)
    else patchDraft({ newValue: value })
  }
  const setEditValue = (value: string) => {
    if (panel.kind === 'editValue' && panel.sensitive) setVariableSecret(value || undefined)
    else patchDraft({ editValue: value })
  }

  const environmentOpen = panel.kind === 'cloneEnv' || panel.kind === 'deleteEnv'
  const header = usePanelToolbar(environmentOpen, canWrite)
  const { barRef, triggerRef } = usePanelToolbar(!environmentOpen && panel.kind !== 'none', canWrite)
  const rowKeys = useMemo(() => model.variables.map(item => item.name), [model.variables])
  const selectionSeq = useRef(0)
  const [selectRow, setSelectRow] = useState<{ key: string; seq: number; focus: boolean }>()
  const selectedVar = selectedName !== undefined && rowKeys.includes(selectedName)

  // A refresh can replace a sensitive variable with a plain one of the same name. Never render or script
  // a replacement password against changed metadata, even for one render before the form closes.
  const panelVar = useMemo(
    () => 'variableName' in panel
      ? model.variables.find(item => item.name === panel.variableName && item.type === panel.type && item.sensitive === panel.sensitive)
      : undefined,
    [model.variables, panel]
  )

  const closePanel = () => {
    // Returning from a row command must find that variable in the current sort order, even after a refresh.
    const bar = barRef.current, active = bar?.ownerDocument.activeElement
    if (panelVar && !triggerRef.current && bar && (!active || active === bar.ownerDocument.body || bar.parentElement?.querySelector('[data-catalog-panel]')?.contains(active))) {
      setSelectRow({ key: panelVar.name, seq: ++selectionSeq.current, focus: true })
    }
    patchDraft({ panel: { kind: 'none' }, newValue: '', editValue: '', cloneVars: [] })
    setVariableSecret(undefined)
    setSecretCloneValues(new Map())
    service.setScriptPreview(documentId, undefined)
  }

  // A removed or redefined variable can no longer accept the current draft.
  useEffect(() => {
    if ('variableName' in panel && !panelVar) {
      service.updateEnvironmentDraft(documentId, prev => ({ ...prev, panel: { kind: 'none' }, newValue: '', editValue: '' }))
      setVariableSecret(undefined)
      setSelectRow(undefined)
      service.setScriptPreview(documentId, undefined)
    }
  }, [panel, panelVar, service, documentId])

  const openAddVar = (button: HTMLButtonElement | null) => {
    triggerRef.current = button
    if (panel.kind !== 'addVar') {
      setVariableSecret(undefined)
      patchDraft(prev => ({
        ...prev,
        panel: { kind: 'addVar' },
        opened: prev.opened + 1,
        newName: '',
        newType: 'String',
        newValue: '',
        newSensitive: false,
        newDescription: ''
      }))
      return
    }
    patchDraft(prev => ({ ...prev, opened: prev.opened + 1 }))
  }

  const openVariable = (kind: 'editValue' | 'editProperty' | 'deleteVar', name: string | undefined, button: HTMLButtonElement | null) => {
    const variable = model.variables.find(item => item.name === name)
    if (!variable || !service.canWriteCatalog(documentId)) return false
    triggerRef.current = button
    if (!button && variable.name !== selectedName) setSelectRow({ key: variable.name, seq: ++selectionSeq.current, focus: false })
    // Reopening the same form just focuses it, preserving the draft. Sensitive values are always write-only.
    const sameForm = panel.kind === kind && panelVar === variable
    if (!sameForm) setVariableSecret(undefined)
    patchDraft(prev => ({
      ...prev,
      panel: { kind, variableName: variable.name, type: variable.type, sensitive: variable.sensitive },
      opened: prev.opened + 1,
      ...sameForm ? {} : {
        editValue: kind !== 'editValue' || variable.sensitive ? '' : variable.type === 'Boolean' ? normalizeBool(variable.value ?? '') : variable.value ?? '',
        ...kind === 'editProperty' ? { editPropName: 'Description' as const, editPropValue: variable.description ?? '' } : {}
      }
    }))
    return true
  }
  const rows: LiveRowActions = {
    kind: 'ssisVariable',
    can: (action, key) => (action === 'editVariableValue' || action === 'editVariableProperty' || action === 'deleteVariable')
      && key !== undefined && rowKeys.includes(key) && service.canWriteCatalog(documentId),
    run: (action, key) => {
      if (action === 'editVariableValue') openVariable('editValue', key, null)
      else if (action === 'editVariableProperty') openVariable('editProperty', key, null)
      else if (action === 'deleteVariable') openVariable('deleteVar', key, null)
    }
  }

  const openClone = (button: HTMLButtonElement | null) => {
    header.triggerRef.current = button
    if (panel.kind !== 'cloneEnv') {
      setVariableSecret(undefined)
      setSecretCloneValues(new Map())
      patchDraft(prev => ({
        ...prev,
        panel: { kind: 'cloneEnv' },
        opened: prev.opened + 1,
        cloneFolder: model.folder,
        cloneName: `${model.name}_Copy`.slice(0, ssisLimits.name),
        cloneDescription: model.description ?? '',
        cloneVars: model.variables.map((item, idx) => ({
          name: item.name,
          dataType: asEnvDataType(item.type),
          sensitive: item.sensitive,
          description: item.description,
          include: idx < ssisLimits.cloneVariables,
          skipSensitive: item.sensitive && idx >= ssisLimits.cloneVariables,
          value: item.sensitive ? '' : (item.type === 'Boolean' ? normalizeBool(item.value ?? '') : item.value ?? '')
        }))
      }))
      return
    }
    patchDraft(prev => ({ ...prev, opened: prev.opened + 1 }))
  }

  useEffect(() => {
    if (editor.pendingPanel !== 'cloneEnv') return
    service.consumePendingPanel(documentId)
    openClone(header.opener('cloneEnv'))
  }, [editor.pendingPanel, service, documentId])

  const includedCloneCount = cloneVars.filter(item => item.include && !(item.sensitive && item.skipSensitive)).length
  const overCloneCap = includedCloneCount > ssisLimits.cloneVariables

  // Build current preview action for the live Script drawer.
  const preview = useMemo((): { readonly action?: SsisAction; readonly skipped?: readonly string[] } => {
    if (panel.kind === 'addVar' && newName.trim().length > 0) {
      if (newType === 'Boolean' && !newSensitive && !newValue) return {}
      return {
        action: {
          verb: 'createEnvironmentVariable',
          folder: model.folder,
          environment: model.name,
          variableName: newName.trim(),
          dataType: newType,
          sensitive: newSensitive,
          value: newValue,
          ...newDescription.trim() ? { description: newDescription.trim() } : {}
        }
      }
    }
    if (panel.kind === 'editValue' && panelVar) {
      const effectiveValue = panelVar.type === 'Boolean' && !panelVar.sensitive ? normalizeBool(editValue) : editValue
      return {
        action: {
          verb: 'setEnvironmentVariableValue',
          folder: model.folder,
          environment: model.name,
          variableName: panelVar.name,
          dataType: asEnvDataType(panelVar.type),
          value: effectiveValue,
          sensitive: panelVar.sensitive
        }
      }
    }
    if (panel.kind === 'editProperty' && panelVar) {
      if (editPropName === 'Sensitive') {
        return {
          action: {
            verb: 'setEnvironmentVariableProtection',
            folder: model.folder,
            environment: model.name,
            variableName: panelVar.name,
            sensitive: editPropValue === 'True'
          }
        }
      }
      return {
        action: {
          verb: 'setEnvironmentVariableProperty',
          folder: model.folder,
          environment: model.name,
          variableName: panelVar.name,
          propertyName: 'Description',
          propertyValue: editPropValue
        }
      }
    }
    if (panel.kind === 'deleteVar' && panelVar) {
      return {
        action: {
          verb: 'deleteEnvironmentVariable',
          folder: model.folder,
          environment: model.name,
          variableName: panelVar.name
        }
      }
    }
    if (panel.kind === 'deleteEnv') {
      return {
        action: {
          verb: 'deleteEnvironment',
          folder: model.folder,
          environment: model.name
        }
      }
    }
    if (panel.kind === 'cloneEnv' && cloneFolder.trim().length > 0 && cloneName.trim().length > 0 && !overCloneCap) {
      const skipped: string[] = []
      const included: SsisCloneEnvironmentVariable[] = []
      for (const item of cloneVars) {
        if (item.sensitive && (item.skipSensitive || !item.include)) {
          skipped.push(item.name)
          continue
        }
        if (!item.include) continue
        included.push({
          name: item.name,
          dataType: item.dataType,
          sensitive: item.sensitive,
          value: item.dataType === 'Boolean' && !item.sensitive ? normalizeBool(item.value) : item.value,
          ...item.description ? { description: item.description } : {}
        })
      }
      return {
        action: {
          verb: 'cloneEnvironment',
          targetFolder: cloneFolder.trim(),
          targetEnvironment: cloneName.trim(),
          ...cloneDescription.trim() ? { description: cloneDescription.trim() } : {},
          variables: included
        },
        skipped
      }
    }
    return {}
  }, [panel, panelVar, model, newName, newType, newSensitive, newValue, newDescription, editValue, editPropName, editPropValue, cloneFolder, cloneName, cloneDescription, cloneVars, overCloneCap])

  useEffect(() => {
    service.setScriptPreview(documentId, preview.action, preview.skipped)
  }, [service, documentId, preview])
  useEffect(() => () => service.setScriptPreview(documentId, undefined), [service, documentId])

  const sensitiveCloneItems = cloneVars.filter(item => item.sensitive)
  const missingSensitiveClone = sensitiveCloneItems.filter(item => item.include && !item.skipSensitive && item.value.length === 0)
  const wrongSensitiveClone = sensitiveCloneItems.find(item => item.include && !item.skipSensitive && typedProblem(item.dataType, item.value))
  const skippedSensitiveClone = sensitiveCloneItems.filter(item => item.skipSensitive || !item.include)
  const estimatedCloneBytes = useMemo(
    () => preview.action?.verb === 'cloneEnvironment' ? estimateCloneEnvironmentBytes(preview.action) : 0,
    [preview.action]
  )
  const overClonePayloadLimit = estimatedCloneBytes > cloneEnvironmentMaxPayloadBytes
  const variables = (count: number, kind = '') => `${count} ${kind}variable${count === 1 ? '' : 's'}`
  const cloneStatus = overCloneCap ? `Select at most ${ssisLimits.cloneVariables} variables before cloning (currently ${includedCloneCount}).`
    : overClonePayloadLimit ? `Estimated request payload (${(estimatedCloneBytes / (1024 * 1024)).toFixed(2)} MiB) exceeds the 4 MiB request frame limit; deselect variables or shorten values before cloning.`
    : wrongSensitiveClone ? `${displayText(wrongSensitiveClone.name)}: ${ssisValueRule(wrongSensitiveClone.dataType)}`
    : missingSensitiveClone.length > 0 ? `Enter values for ${variables(missingSensitiveClone.length, 'sensitive ')} or mark them Skip before cloning.`
    : `${variables(includedCloneCount)} will be copied${skippedSensitiveClone.length > 0 ? `; ${variables(skippedSensitiveClone.length, 'sensitive ')} will be skipped` : ''}.`

  const newProblem = ssisValueProblem(newType, newValue)
  const editProblem = !panelVar || (panelVar.type === 'Boolean' && !panelVar.sensitive) ? undefined : ssisValueProblem(panelVar.type, editValue)

  const submitAction = async (action: SsisAction | undefined, title: string) => {
    if (!action) return
    const result = await service.runCatalogAction(documentId, action, title)
    if (result && !result.error) closePanel()
  }

  const tools = <div className="ssis-environment-actions" ref={header.barRef} tabIndex={-1} {...freshEnterOnly}>
    <button type="button" className="document-verb" data-opens="cloneEnv" disabled={!canWrite} onClick={event => openClone(event.currentTarget)}><Icon name="copy" />Clone Environment…</button>
    <button type="button" className="document-verb danger" disabled={!canWrite} onClick={event => {
      header.triggerRef.current = event.currentTarget
      setVariableSecret(undefined)
      patchDraft(prev => ({ ...prev, panel: { kind: 'deleteEnv' }, opened: prev.opened + 1 }))
    }}><Icon name="trash" />Delete Environment</button>
  </div>
  const lead = environmentOpen ? <>
    {panel.kind === 'deleteEnv' && <CatalogQuestion documentId={documentId} label="Delete Environment" opened={opened}
      onClose={closePanel} onSubmit={() => void submitAction(preview.action, `Delete environment ${model.name}`)} submitLabel="Delete Environment" submitDisabled={!canWrite}>
      <p><strong>Delete environment {displayText(model.folder)}\{displayText(model.name)}?</strong></p>
      <p>This permanently deletes the environment and all {model.variables.length} of its variables from SSISDB.</p>
    </CatalogQuestion>}

    {panel.kind === 'cloneEnv' && <CatalogPanel documentId={documentId} label="Clone environment" title="Clone environment" opened={opened}
      onClose={closePanel} onSubmit={() => void submitAction(preview.action, `Clone environment to ${cloneFolder.trim()}\\${cloneName.trim()}`)} submitLabel="Clone Environment" submitDisabled={!canWrite || cloneFolder.trim().length === 0 || cloneName.trim().length === 0 || missingSensitiveClone.length > 0 || !!wrongSensitiveClone || overCloneCap || overClonePayloadLimit}>
      <p className="ssis-properties-note">Creates a new environment and copies variables step by step without an outer transaction; per-step outcomes are reported after execution.</p>
      {model.truncated && <p className="ssis-properties-note">
        This environment has more than {ssisLimits.rows.toLocaleString('en-US')} variables and was truncated on read; only the loaded variables can be cloned from this tab.
      </p>}
      {sensitiveCloneItems.length > 0 && <p className="ssis-properties-note">
        SSISDB never returns sensitive variable values (<code>sensitive = 1</code>). Provide a new value for each sensitive variable below, or choose Skip to omit it from the clone.
      </p>}
      {model.variables.length > ssisLimits.cloneVariables && <p className="ssis-properties-note">
        At most {ssisLimits.cloneVariables} variables can be copied in one clone ({includedCloneCount} / {ssisLimits.cloneVariables} selected).
      </p>}
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-clone-folder`}>Target Folder</label>
        <input id={`${documentId}-clone-folder`} className="property-input" type="text" maxLength={ssisLimits.name} spellCheck={false}
          value={cloneFolder} onChange={event => patchDraft({ cloneFolder: event.target.value })} />
      </div>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-clone-name`}>Target Environment</label>
        <input id={`${documentId}-clone-name`} className="property-input" type="text" maxLength={ssisLimits.name} spellCheck={false}
          value={cloneName} onChange={event => patchDraft({ cloneName: event.target.value })} />
      </div>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-clone-desc`}>Description</label>
        <input id={`${documentId}-clone-desc`} className="property-input" type="text" maxLength={ssisLimits.description}
          value={cloneDescription} onChange={event => patchDraft({ cloneDescription: event.target.value })} />
      </div>
      {cloneVars.length > 0 && <div className="properties-table ssis-exec-table-wrap">
        <table className="object-dialog-grid ssis-exec-table" aria-label="Variables to clone">
          <thead>
            <tr>
              <th scope="col" data-wrap="never" data-column="word">Copy</th>
              <th scope="col">Variable</th>
              <th scope="col" data-wrap="never" data-column="word">Type</th>
              <th scope="col">Value</th>
              <th scope="col" data-wrap="never" data-column="handling">Sensitive Handling</th>
            </tr>
          </thead>
          <tbody>
            {cloneVars.map((item, idx) => <tr key={item.name}>
              <td data-wrap="never">
                <input type="checkbox" aria-label={`Copy ${item.name}`} checked={item.include && !item.skipSensitive}
                  onChange={event => {
                    const checked = event.target.checked
                    if (item.sensitive && !checked) setCloneValue(item.name, '')
                    patchDraft(prev => ({
                      ...prev,
                      cloneVars: prev.cloneVars.map((v, i) => i === idx ? { ...v, include: checked, skipSensitive: item.sensitive ? !checked : false } : v)
                    }))
                  }} />
              </td>
              <td><div className="ssis-exec-name"><bdi>{displayText(item.name)}</bdi>{item.sensitive && <span className="ssis-exec-badge"><Icon name="lock" />Sensitive</span>}</div></td>
              <td data-wrap="never">{item.dataType}</td>
              <td>
                {item.sensitive
                  ? (item.skipSensitive || !item.include
                      ? <span className="ssis-properties-note">Skipped (not created in clone)</span>
                      : <input type="password" className="property-input ssis-exec-input" autoComplete="off" spellCheck={false}
                          maxLength={ssisLimits.value} aria-label={`Sensitive Value for ${item.name}`} aria-invalid={!!typedProblem(item.dataType, item.value) || undefined} title={typedProblem(item.dataType, item.value)}
                          placeholder="Enter sensitive value" value={item.value}
                          onChange={event => setCloneValue(item.name, event.target.value)} />)
                  : <span className="ssis-properties-note">{displayText(item.value)}</span>}
              </td>
              <td data-wrap="never">
                {item.sensitive
                  ? <label className="checkbox-label">
                      <input type="checkbox" checked={item.skipSensitive}
                        onChange={event => {
                          const skip = event.target.checked
                          if (skip) setCloneValue(item.name, '')
                          patchDraft(prev => ({
                            ...prev,
                            cloneVars: prev.cloneVars.map((v, i) => i === idx ? { ...v, skipSensitive: skip, include: !skip } : v)
                          }))
                        }} />
                      <span>Skip</span>
                    </label>
                  : '—'}
              </td>
            </tr>)}
          </tbody>
        </table>
      </div>}
      {/* Always one line, so neither Skip nor the last value moves the buttons. The rows say which variables it is about. */}
      {cloneVars.length > 0 && <p className="ssis-properties-note">{cloneStatus}</p>}
    </CatalogPanel>}
  </> : undefined

  const variablesView = <div className="ssis-references ssis-env-editor">
    <div className="ssis-references-bar" role="toolbar" aria-label="Variable actions" data-sticky-toolbar tabIndex={-1} ref={barRef} {...freshEnterOnly}>
      <button type="button" disabled={!canWrite} onClick={event => openAddVar(event.currentTarget)}><Icon name="add" />Add Variable</button>
      <button type="button" disabled={!canWrite || !selectedVar} onClick={event => openVariable('editValue', selectedName, event.currentTarget)}><Icon name="edit" />Edit Value</button>
      <button type="button" disabled={!canWrite || !selectedVar} onClick={event => openVariable('editProperty', selectedName, event.currentTarget)}><Icon name="settings-gear" />Edit Property</button>
      <button type="button" className="danger" disabled={!canWrite || !selectedVar} onClick={event => openVariable('deleteVar', selectedName, event.currentTarget)}><Icon name="trash" />Delete Variable</button>
    </div>

    {panel.kind === 'addVar' && <CatalogPanel documentId={documentId} label="Add environment variable" title="Add environment variable" opened={opened}
      onClose={closePanel} onSubmit={() => void submitAction(preview.action, `Create variable ${newName.trim()}`)} submitLabel="Create Variable" submitDisabled={!canWrite || newName.trim().length === 0 || (newSensitive && variableSecret === undefined) || !!newProblem}>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-var-name`}>Name</label>
        <input id={`${documentId}-var-name`} className="property-input" type="text" maxLength={ssisLimits.name} spellCheck={false}
          value={newName} onChange={event => {
            if (variableSecret === '') setVariableSecret(undefined)
            patchDraft({ newName: event.target.value })
          }} />
      </div>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-var-type`}>Data Type</label>
        <select id={`${documentId}-var-type`} className="property-input" value={newType}
          onChange={event => {
            const next = event.target.value as SsisEnvironmentVariableDataType
            if (newSensitive) setVariableSecret(variableSecret || undefined)
            patchDraft(prev => ({
              ...prev,
              newType: next,
              ...next === 'Boolean' && !prev.newSensitive
                ? { newValue: ssisValueProblem(next, prev.newValue) ? '' : normalizeBool(prev.newValue) }
                : {}
            }))
          }}>
          {ssisEnvironmentVariableDataTypes.map(type => <option key={type} value={type}>{type}</option>)}
        </select>
      </div>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-var-value`}>Value</label>
        {newType === 'Boolean' && !newSensitive
          ? <select id={`${documentId}-var-value`} className="property-input" required value={newValue} onChange={event => setNewValue(event.target.value)}>
              <option value="" disabled>Choose True or False</option>
              <option value="True">True</option>
              <option value="False">False</option>
            </select>
          : <input id={`${documentId}-var-value`} className="property-input" type={newSensitive ? 'password' : 'text'}
              autoComplete="off" spellCheck={false} maxLength={ssisLimits.value}
              placeholder={newSensitive ? 'Enter sensitive value (write-only)' : ''}
              {...valueAria(`${documentId}-var-value`, newType, newValue, newSensitive)} value={newValue} onChange={event => setNewValue(event.target.value)} />}
        <ValueRule id={`${documentId}-var-value`} dataType={newType} value={newValue} listed={newType === 'Boolean' && !newSensitive} reserve />
      </div>
      <div className="ssis-references-field">
        <span className="ssis-references-label">Sensitive</span>
        <label className="checkbox-label">
          <input type="checkbox" checked={newSensitive} onChange={event => {
            const nextSensitive = event.target.checked
            if (nextSensitive) {
              setSecretInput({
                value: draft.newValue || undefined,
                publicBoolean: newType === 'Boolean' && (draft.newValue === 'True' || draft.newValue === 'False') ? draft.newValue : undefined
              })
              patchDraft(prev => ({ ...prev, newSensitive: true, newValue: '' }))
            } else {
              setVariableSecret(undefined)
              patchDraft({ newSensitive: false, newValue: newType === 'Boolean' ? secretInput.publicBoolean ?? '' : '' })
            }
          }} />
          <span>Encrypt value in SSISDB (write-only; never read back or echoed in scripts)</span>
        </label>
        {newSensitive && <SensitiveValueChoice id={`${documentId}-var-value`} dataType={newType} value={variableSecret} onChange={setVariableSecret} />}
      </div>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-var-desc`}>Description</label>
        <input id={`${documentId}-var-desc`} className="property-input" type="text" maxLength={ssisLimits.description}
          value={newDescription} onChange={event => patchDraft({ newDescription: event.target.value })} />
      </div>
    </CatalogPanel>}

    {panel.kind === 'editValue' && panelVar && <CatalogPanel documentId={documentId} label="Edit variable value" title={<>Edit value: {displayText(panelVar.name)} ({panelVar.type})</>} opened={opened}
      onClose={closePanel} onSubmit={() => void submitAction(preview.action, `Set value of ${panelVar.name}`)} submitLabel="Save Value" submitDisabled={!canWrite || (panelVar.sensitive && variableSecret === undefined) || !!editProblem}>
      {panelVar.sensitive && <p className="ssis-properties-note">This variable is sensitive. SSISDB never returns its current value; entering a new value replaces it without echoing it into scripts or logs.</p>}
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-edit-val`}>New Value</label>
        {panelVar.type === 'Boolean' && !panelVar.sensitive
          ? <select id={`${documentId}-edit-val`} className="property-input" value={normalizeBool(editValue)} onChange={event => setEditValue(event.target.value)}>
              <option value="True">True</option>
              <option value="False">False</option>
            </select>
          : <input id={`${documentId}-edit-val`} className="property-input" type={panelVar.sensitive ? 'password' : 'text'}
              autoComplete="off" spellCheck={false} maxLength={ssisLimits.value}
              placeholder={panelVar.sensitive ? 'Enter replacement sensitive value' : ''}
              {...valueAria(`${documentId}-edit-val`, panelVar.type, editValue, panelVar.sensitive)} value={editValue} onChange={event => setEditValue(event.target.value)} />}
        <ValueRule id={`${documentId}-edit-val`} dataType={panelVar.type} value={editValue} listed={panelVar.type === 'Boolean' && !panelVar.sensitive} />
        {panelVar.sensitive && <SensitiveValueChoice id={`${documentId}-edit-val`} dataType={panelVar.type} value={variableSecret} onChange={setVariableSecret} />}
      </div>
    </CatalogPanel>}

    {panel.kind === 'editProperty' && panelVar && <CatalogPanel documentId={documentId} label="Edit variable property" title={<>Edit property: {displayText(panelVar.name)}</>} opened={opened}
      onClose={closePanel} onSubmit={() => void submitAction(preview.action, `Update ${editPropName} on ${panelVar.name}`)} submitLabel="Save Property" submitDisabled={!canWrite}>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-prop-name`}>Property</label>
        <select id={`${documentId}-prop-name`} className="property-input" value={editPropName}
          onChange={event => {
            const next = event.target.value as 'Description' | 'Sensitive'
            patchDraft({
              editPropName: next,
              editPropValue: next === 'Sensitive' ? (panelVar.sensitive ? 'True' : 'False') : (panelVar.description ?? '')
            })
          }}>
          <option value="Description">Description</option>
          <option value="Sensitive">Sensitive</option>
        </select>
      </div>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-prop-val`}>Value</label>
        {editPropName === 'Sensitive'
          ? <select id={`${documentId}-prop-val`} className="property-input" value={editPropValue === 'True' ? 'True' : 'False'}
              onChange={event => patchDraft({ editPropValue: event.target.value })}>
              <option value="True">True (encrypt value)</option>
              <option value="False">False (plain text)</option>
            </select>
          : <input id={`${documentId}-prop-val`} className="property-input" type="text" maxLength={ssisLimits.description}
              value={editPropValue} onChange={event => patchDraft({ editPropValue: event.target.value })} />}
      </div>
    </CatalogPanel>}

    {panel.kind === 'deleteVar' && panelVar && <CatalogQuestion documentId={documentId} label="Delete Environment Variable" opened={opened}
      onClose={closePanel} onSubmit={() => void submitAction(preview.action, `Delete variable ${panelVar.name}`)} submitLabel="Delete Variable" submitDisabled={!canWrite}>
      <p><strong>Delete variable {displayText(panelVar.name)}?</strong></p>
      <p>Project or package parameters bound to this variable will fail at execution time unless another referenced environment defines it.</p>
    </CatalogQuestion>}

    <div className="ssis-properties-grid">
      <GrownGrid table={table} label={label} preset="page" fit maxRows={Infinity} empty={empty} suggestedName={suggestedName} state={gridState}
        stickyToolbar={barRef} rows={rows} rowKeys={rowKeys} selectRow={selectRow} onSelectRowConsumed={() => setSelectRow(undefined)}
        onActivateRow={row => openVariable('editValue', rowKeys[row], null)}
        onActiveRow={row => patchDraft({ selectedName: row === undefined ? undefined : rowKeys[row] })} />
    </div>
  </div>
  return children(tools, lead, variablesView)
}

/** Folder Properties actions: create a new SSISDB folder or a new environment inside the current folder. */
export function SsisFolderActions({ documentId, model }: { readonly documentId: string; readonly model: SsisFolderModel }) {
  const workbench = useOptionalWorkbench()
  if (!workbench) return null
  return <SsisFolderActionsInner documentId={documentId} model={model} />
}

function SsisFolderActionsInner({ documentId, model }: { readonly documentId: string; readonly model: SsisFolderModel }) {
  const { ssisProperties: service } = useWorkbench()
  const { documents } = useServiceSnapshot(service)
  const editor = documents[documentId]?.catalogEditor ?? idleCatalogEditor
  const readOnly = service.catalogReadOnly(documentId)
  const canWrite = service.canWriteCatalog(documentId)

  const [mode, setMode] = useState<'none' | 'folder' | 'environment'>('none')
  const [folderName, setFolderName] = useState('')
  const [envName, setEnvName] = useState('')
  const [envDesc, setEnvDesc] = useState('')

  // Counts the openings, so choosing the open panel's button again focuses it again, with what was typed.
  const [opened, setOpened] = useState(0)
  const { barRef, triggerRef, opener } = usePanelToolbar(mode !== 'none', canWrite)

  const openPanel = (next: 'folder' | 'environment', button: HTMLButtonElement | null) => {
    triggerRef.current = button
    if (mode !== next) {
      setFolderName('')
      setEnvName('')
      setEnvDesc('')
    }
    setMode(next)
    setOpened(count => count + 1)
  }

  useEffect(() => {
    if (editor.pendingPanel === 'newFolder') {
      service.consumePendingPanel(documentId)
      openPanel('folder', opener('newFolder'))
    } else if (editor.pendingPanel === 'newEnvironment') {
      service.consumePendingPanel(documentId)
      openPanel('environment', opener('newEnvironment'))
    }
  }, [editor.pendingPanel, service, documentId])

  const close = () => {
    setMode('none')
    service.setScriptPreview(documentId, undefined)
  }

  const previewAction = useMemo((): SsisAction | undefined => {
    if (mode === 'folder' && folderName.trim().length > 0) {
      return { verb: 'createFolder', folder: folderName.trim() }
    }
    if (mode === 'environment' && envName.trim().length > 0) {
      return {
        verb: 'createEnvironment',
        folder: model.name,
        environment: envName.trim(),
        ...envDesc.trim() ? { description: envDesc.trim() } : {}
      }
    }
    return undefined
  }, [mode, folderName, envName, envDesc, model.name])

  useEffect(() => {
    service.setScriptPreview(documentId, previewAction)
  }, [service, documentId, previewAction])
  useEffect(() => () => service.setScriptPreview(documentId, undefined), [service, documentId])

  const submit = async (title: string) => {
    if (!previewAction) return
    const result = await service.runCatalogAction(documentId, previewAction, title)
    if (result && !result.error) close()
  }

  return <div className="ssis-references ssis-folder-actions">
    <div className="ssis-references-bar" role="toolbar" aria-label="Folder actions" tabIndex={-1} ref={barRef} {...freshEnterOnly}>
      <button type="button" data-opens="newEnvironment" disabled={!canWrite} onClick={event => openPanel('environment', event.currentTarget)}><Icon name="add" />New Environment…</button>
      <button type="button" data-opens="newFolder" disabled={!canWrite} onClick={event => openPanel('folder', event.currentTarget)}><Icon name="folder-library" />New Folder…</button>
      <CatalogWriteStatus documentId={documentId} notice={editor.notice} writing={editor.writing} canWrite={canWrite} readOnly={readOnly} />
    </div>
    {mode === 'environment' && <CatalogPanel documentId={documentId} label="New environment" title={<>New environment in {displayText(model.name)}</>} opened={opened}
      onClose={close} onSubmit={() => void submit(`Create environment ${envName.trim()}`)} submitLabel="Create Environment" submitDisabled={!canWrite || envName.trim().length === 0}>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-new-env-name`}>Name</label>
        <input id={`${documentId}-new-env-name`} className="property-input" type="text" maxLength={ssisLimits.name} spellCheck={false}
          value={envName} onChange={event => setEnvName(event.target.value)} />
      </div>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-new-env-desc`}>Description</label>
        <input id={`${documentId}-new-env-desc`} className="property-input" type="text" maxLength={ssisLimits.description}
          value={envDesc} onChange={event => setEnvDesc(event.target.value)} />
      </div>
    </CatalogPanel>}
    {mode === 'folder' && <CatalogPanel documentId={documentId} label="New folder" title="New SSISDB folder" opened={opened}
      onClose={close} onSubmit={() => void submit(`Create folder ${folderName.trim()}`)} submitLabel="Create Folder" submitDisabled={!canWrite || folderName.trim().length === 0}>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-new-folder-name`}>Folder Name</label>
        <input id={`${documentId}-new-folder-name`} className="property-input" type="text" maxLength={ssisLimits.name} spellCheck={false}
          value={folderName} onChange={event => setFolderName(event.target.value)} />
      </div>
    </CatalogPanel>}
  </div>
}

export interface SsisParameterBindingsProps {
  readonly documentId: string
  readonly model: SsisProjectModel | SsisPackageModel
  readonly label: string
  readonly table: LocalTableData
  readonly empty: string
  readonly suggestedName: string
  readonly state: GridViewState
}

type BindingMode = 'default' | 'literal' | 'variable'

/** Holds a secret of its own, which can be neither read back nor typed again from what the page shows. A binding shows its variable. */
const storesSecret = (parameter: SsisParameter) => parameter.valueSet && parameter.sensitive && parameter.valueType !== 'R'

/**
 * Project & Package Properties › Parameters editor: binds parameters to design default (clear_object_parameter_value),
 * a literal value (set_object_parameter_value 'V'), or a referenced environment variable ('R'), with live T-SQL Script drawer preview.
 */
export function SsisParameterBindings({ documentId, model, label, table, empty, suggestedName, state: gridState }: SsisParameterBindingsProps) {
  const { ssisProperties: service } = useWorkbench()
  const { documents } = useServiceSnapshot(service)
  const editor = documents[documentId]?.catalogEditor ?? idleCatalogEditor
  const readOnly = service.catalogReadOnly(documentId)
  const canWrite = service.canWriteCatalog(documentId)

  const [selectedName, setSelectedName] = useState<string | undefined>(undefined)
  // Captured parameter name for the open editor panel (immune to grid selection changes).
  const [editingParamName, setEditingParamName] = useState<string | undefined>(undefined)
  const [bindingMode, setBindingMode] = useState<BindingMode>('default')
  const [literalValue, setLiteralValue] = useState('')
  const [variableName, setVariableName] = useState('')

  // The parameter whose stored secret the Reset question asks to erase, captured as the editor's is.
  const [resettingName, setResettingName] = useState<string | undefined>(undefined)
  // Counts the openings, so choosing the open panel's button again focuses it again, with what was typed.
  const [opened, setOpened] = useState(0)

  const selectedParam: SsisParameter | undefined = useMemo(
    () => selectedName === undefined ? undefined : model.parameters.find(item => item.name === selectedName),
    [model.parameters, selectedName]
  )
  const editingParam: SsisParameter | undefined = useMemo(
    () => editingParamName === undefined ? undefined : model.parameters.find(item => item.name === editingParamName),
    [model.parameters, editingParamName]
  )
  const resettingParam = useMemo(
    () => resettingName === undefined ? undefined : model.parameters.find(item => item.name === resettingName && item.valueSet),
    [model.parameters, resettingName]
  )

  useEffect(() => {
    if ((editingParamName !== undefined && !editingParam) || (resettingName !== undefined && !resettingParam)) {
      setEditingParamName(undefined)
      setResettingName(undefined)
      setLiteralValue('')
      service.setScriptPreview(documentId, undefined)
    }
  }, [editingParamName, editingParam, resettingName, resettingParam, service, documentId])

  const { barRef, triggerRef, opener } = usePanelToolbar(!!editingParam || !!resettingParam, canWrite)

  const variableSuggestions = useMemo(() => {
    if (model.view !== 'project') return []
    const names = new Set<string>()
    for (const item of model.bindingVariables) names.add(item.variable)
    for (const item of model.bindings) names.add(item.variable)
    return [...names].sort((a, b) => a.localeCompare(b))
  }, [model])

  const fillEditor = (target: SsisParameter) => {
    if (!target.valueSet) {
      setBindingMode('default')
      setLiteralValue(target.sensitive ? '' : (target.dataType === 'Boolean' ? normalizeBool(target.designDefault ?? '') : target.designDefault ?? ''))
      setVariableName('')
    } else if (target.valueType === 'R') {
      setBindingMode('variable')
      setVariableName(target.variable ?? '')
      setLiteralValue(target.dataType === 'Boolean' && !target.sensitive ? 'False' : '')
    } else {
      setBindingMode('literal')
      setLiteralValue(target.sensitive ? '' : (target.dataType === 'Boolean' ? normalizeBool(target.value ?? '') : target.value ?? ''))
      setVariableName('')
    }
  }

  const openEditorFor = (target: SsisParameter, button: HTMLButtonElement | null) => {
    triggerRef.current = button
    // The form already open for this parameter keeps what was typed.
    if (editingParamName !== target.name) fillEditor(target)
    setResettingName(undefined)
    setEditingParamName(target.name)
    setOpened(count => count + 1)
  }

  const openEditor = (button: HTMLButtonElement | null) => {
    if (!selectedParam) return
    openEditorFor(selectedParam, button)
  }

  useEffect(() => {
    if (editor.pendingPanel !== 'editBinding') return
    service.consumePendingPanel(documentId)
    const target = selectedParam ?? model.parameters[0]
    if (target) openEditorFor(target, opener('editBinding'))
  }, [editor.pendingPanel, selectedParam, model.parameters, service, documentId])

  const closeEditor = () => {
    setEditingParamName(undefined)
    setResettingName(undefined)
    setLiteralValue('')
    service.setScriptPreview(documentId, undefined)
  }

  const objectType: 20 | 30 = model.view === 'project' ? 20 : 30
  const projectName = model.view === 'project' ? model.name : model.project
  const packageName = model.view === 'package' ? model.name : undefined

  const previewAction = useMemo((): SsisAction | undefined => {
    const clear = (parameterName: string): SsisAction => ({
      verb: 'clearObjectParameterValue',
      objectType,
      folder: model.folder,
      project: projectName,
      ...packageName ? { package: packageName } : {},
      parameterName
    })
    if (resettingParam) return clear(resettingParam.name)
    if (!editingParam) return undefined
    if (bindingMode === 'default') return clear(editingParam.name)
    if (bindingMode === 'variable') {
      if (variableName.trim().length === 0) return undefined
      return {
        verb: 'setObjectParameterValue',
        objectType,
        folder: model.folder,
        project: projectName,
        ...packageName ? { package: packageName } : {},
        parameterName: editingParam.name,
        dataType: asParamDataType(editingParam.dataType),
        valueType: 'R',
        value: variableName.trim(),
        sensitive: editingParam.sensitive
      }
    }
    const effectiveValue = editingParam.dataType === 'Boolean' && !editingParam.sensitive ? normalizeBool(literalValue) : literalValue
    return {
      verb: 'setObjectParameterValue',
      objectType,
      folder: model.folder,
      project: projectName,
      ...packageName ? { package: packageName } : {},
      parameterName: editingParam.name,
      dataType: asParamDataType(editingParam.dataType),
      valueType: 'V',
      value: effectiveValue,
      sensitive: editingParam.sensitive
    }
  }, [editingParam, resettingParam, bindingMode, objectType, model.folder, projectName, packageName, variableName, literalValue])

  useEffect(() => {
    service.setScriptPreview(documentId, previewAction)
  }, [service, documentId, previewAction])
  useEffect(() => () => service.setScriptPreview(documentId, undefined), [service, documentId])

  const askReset = (parameter: SsisParameter) => {
    setEditingParamName(undefined)
    setLiteralValue('')
    setResettingName(parameter.name)
    setOpened(count => count + 1)
  }

  const submitBinding = async () => {
    if (!previewAction || !editingParam) return
    if (bindingMode === 'default' && storesSecret(editingParam)) return askReset(editingParam)
    const actionLabel = bindingMode === 'default'
      ? `Clear parameter ${editingParam.name}`
      : bindingMode === 'variable'
        ? `Bind parameter ${editingParam.name} to variable ${variableName.trim()}`
        : `Set literal value for ${editingParam.name}`
    const result = await service.runCatalogAction(documentId, previewAction, actionLabel)
    if (result && !result.error) closeEditor()
  }

  const resetToDefault = async (button: HTMLButtonElement) => {
    if (!selectedParam || !selectedParam.valueSet) return
    if (storesSecret(selectedParam)) {
      triggerRef.current = button
      return askReset(selectedParam)
    }
    const action: SsisAction = {
      verb: 'clearObjectParameterValue',
      objectType,
      folder: model.folder,
      project: projectName,
      ...packageName ? { package: packageName } : {},
      parameterName: selectedParam.name
    }
    await service.runCatalogAction(documentId, action, `Clear parameter ${selectedParam.name}`)
  }

  const confirmReset = async () => {
    if (!previewAction || !resettingParam) return
    const result = await service.runCatalogAction(documentId, previewAction, `Clear parameter ${resettingParam.name}`)
    if (result && !result.error) closeEditor()
  }

  const datalistId = `${documentId}-param-var-suggestions`
  const literalTyped = bindingMode === 'literal' && !!editingParam && !(editingParam.dataType === 'Boolean' && !editingParam.sensitive)
  const canSave = canWrite && !!previewAction && !(bindingMode === 'literal' && editingParam?.sensitive && literalValue.length === 0)
    && !(literalTyped && ssisValueProblem(editingParam.dataType, literalValue))

  return <div className="ssis-references ssis-param-bindings">
    <div className="ssis-references-bar" role="toolbar" aria-label="Parameter bindings" tabIndex={-1} ref={barRef} {...freshEnterOnly}>
      <button type="button" data-opens="editBinding" disabled={!canWrite || !selectedParam} onClick={event => openEditor(event.currentTarget)}><Icon name="edit" />Edit Binding…</button>
      <button type="button" disabled={!canWrite || !selectedParam?.valueSet} onClick={event => void resetToDefault(event.currentTarget)}><Icon name="discard" />Reset to Default</button>
      <CatalogWriteStatus documentId={documentId} notice={editor.notice} writing={editor.writing} canWrite={canWrite} readOnly={readOnly} />
    </div>

    {resettingParam && <CatalogQuestion documentId={documentId} label="Reset to Default" opened={opened}
      onClose={closeEditor} onSubmit={() => void confirmReset()} submitLabel="Erase Value and Reset" submitDisabled={!canWrite}>
      <p><strong>Reset {displayText(resettingParam.name)} to its default?</strong></p>
      <p>This erases the sensitive value stored in SSISDB. It cannot be read back, so you would have to enter it again.</p>
    </CatalogQuestion>}

    {editingParam && <CatalogPanel documentId={documentId} label="Edit parameter binding" title={<>Bind parameter: {displayText(editingParam.name)} ({editingParam.dataType})</>} opened={opened}
      onClose={closeEditor} onSubmit={() => void submitBinding()} submitLabel="Apply Binding" submitDisabled={!canSave}>
      <div className="ssis-references-field">
        <span className="ssis-references-label">Source</span>
        <div className="ssis-env-radios" role="radiogroup" aria-label="Parameter binding source">
          <label className="checkbox-label">
            <input type="radio" name={`${documentId}-bind-mode`} checked={bindingMode === 'default'} onChange={() => setBindingMode('default')} />
            <span>Design default ({editingParam.sensitive ? sensitiveMask : displayText(editingParam.designDefault ?? 'none')})</span>
          </label>
          <label className="checkbox-label">
            <input type="radio" name={`${documentId}-bind-mode`} checked={bindingMode === 'literal'} onChange={() => {
              setBindingMode('literal')
              if (editingParam.dataType === 'Boolean' && !editingParam.sensitive) setLiteralValue(prev => normalizeBool(prev))
            }} />
            <span>Literal value</span>
          </label>
          <label className="checkbox-label">
            <input type="radio" name={`${documentId}-bind-mode`} checked={bindingMode === 'variable'} onChange={() => setBindingMode('variable')} />
            <span>Environment variable</span>
          </label>
        </div>
      </div>

      {bindingMode === 'literal' && <div className="ssis-references-field">
        <label htmlFor={`${documentId}-bind-literal`}>Literal Value</label>
        {editingParam.dataType === 'Boolean' && !editingParam.sensitive
          ? <select id={`${documentId}-bind-literal`} className="property-input" value={normalizeBool(literalValue)} onChange={event => setLiteralValue(event.target.value)}>
              <option value="True">True</option>
              <option value="False">False</option>
            </select>
          : <input id={`${documentId}-bind-literal`} className="property-input" type={editingParam.sensitive ? 'password' : 'text'}
              autoComplete="off" spellCheck={false} maxLength={ssisLimits.value}
              placeholder={editingParam.sensitive ? 'Enter sensitive literal value (write-only)' : ''}
              {...valueAria(`${documentId}-bind-literal`, editingParam.dataType, literalValue)} value={literalValue} onChange={event => setLiteralValue(event.target.value)} />}
        <ValueRule id={`${documentId}-bind-literal`} dataType={editingParam.dataType} value={literalValue} listed={!literalTyped} />
      </div>}

      {bindingMode === 'variable' && <div className="ssis-references-field">
        <label htmlFor={`${documentId}-bind-var`}>Variable Name</label>
        <input id={`${documentId}-bind-var`} className="property-input" type="text" list={variableSuggestions.length > 0 ? datalistId : undefined}
          maxLength={ssisLimits.name} spellCheck={false} placeholder="Environment variable name"
          value={variableName} onChange={event => setVariableName(event.target.value)} />
        {variableSuggestions.length > 0 && <datalist id={datalistId}>
          {variableSuggestions.map(name => <option key={name} value={name} />)}
        </datalist>}
      </div>}

    </CatalogPanel>}

    <div className="ssis-properties-grid">
      <GrownGrid table={table} label={label} preset="page" fit maxRows={Infinity} empty={empty} suggestedName={suggestedName} state={gridState}
        onActiveRow={row => setSelectedName(row === undefined ? undefined : model.parameters[row]?.name)} />
    </div>
  </div>
}
