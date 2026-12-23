import { useEffect, useMemo, useRef, useState } from 'react'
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
import { useOptionalWorkbench, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { LocalGrid } from '../grid/LocalGrid'
import Icon from '../Icon'
import StateChipPopover from '../kit/StateChipPopover'
import { stepWords } from '../kit/StepList'
import type { GridViewState } from '../results/ResultsService'
import { sensitiveMask } from './properties-view'
import { idleCatalogEditor, type CatalogWriteNotice } from './SsisPropertiesService'

const normalizeBool = (value: string): 'True' | 'False' =>
  /^(true|1|-1)$/i.test(value.trim()) ? 'True' : 'False'

const asEnvDataType = (value: string): SsisEnvironmentVariableDataType =>
  (ssisEnvironmentVariableDataTypes as readonly string[]).includes(value) ? value as SsisEnvironmentVariableDataType : 'String'

const asParamDataType = (value: string): SsisParameterDataType =>
  (ssisParameterDataTypes as readonly string[]).includes(value) ? value as SsisParameterDataType : 'String'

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

/**
 * Zero-shift toolbar status chip + floating popover for in-flight catalog writes (with Stop) and multi-step Clone
 * Environment per-step summaries (with optional cleanup of a partial clone target). Outcomes themselves go to
 * NotificationService toasts only, never in-flow above the toolbar or grid.
 */
function CatalogWriteStatusChip({ documentId, notice, writing, canWrite }: {
  readonly documentId: string
  readonly notice?: CatalogWriteNotice
  readonly writing?: { readonly requestId: string; readonly text: string; readonly stopping?: boolean }
  readonly canWrite: boolean
}) {
  const { ssisProperties: service } = useWorkbench()
  const [open, setOpen] = useState(false)
  const hasSteps = (notice?.steps?.length ?? 0) > 1 || !!notice?.partialCloneTarget
  useEffect(() => {
    if (!writing && !hasSteps) setOpen(false)
  }, [writing, hasSteps])

  if (writing) {
    return <>
      <StateChipPopover
        open={open}
        onOpenChange={setOpen}
        tone="info"
        placement="below"
        align="end"
        autoFocusOnKeyboard
        triggerClassName="ssis-tool ssis-env-status-chip"
        triggerAriaLabel={`Catalog write in progress: ${writing.text}`}
        triggerContent={<><Icon name="loading" spin /><span>{writing.stopping ? 'Stopping…' : `${writing.text}…`}</span></>}
        popoverAriaLabel="Catalog write status"
      >
        <div className="ssis-env-status-popover">
          <p className="ssis-properties-note">{writing.stopping ? 'Canceling request in SQL Server…' : `${writing.text}…`}</p>
        </div>
      </StateChipPopover>
      <button type="button" className="danger" disabled={writing.stopping} onClick={() => service.stopCatalogAction(documentId)}>
        <Icon name="debug-stop" />Stop
      </button>
    </>
  }

  if (!notice || !hasSteps) return null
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
    triggerContent={<><Icon name={notice.tone === 'error' ? 'error' : 'pass'} /><span>{label}</span></>}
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

type EnvPanel =
  | { readonly kind: 'none' }
  | { readonly kind: 'addVar' }
  | { readonly kind: 'editValue'; readonly variableName: string }
  | { readonly kind: 'editProperty'; readonly variableName: string }
  | { readonly kind: 'deleteVar'; readonly variableName: string }
  | { readonly kind: 'cloneEnv' }
  | { readonly kind: 'deleteEnv' }

interface CloneVarDraft {
  readonly name: string
  readonly dataType: SsisEnvironmentVariableDataType
  readonly sensitive: boolean
  readonly description?: string
  readonly include: boolean
  readonly skipSensitive: boolean
  readonly value: string
}

export interface SsisEnvironmentEditorProps {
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
export default function SsisEnvironmentEditor({ documentId, model, label, table, empty, suggestedName, state: gridState }: SsisEnvironmentEditorProps) {
  const { ssisProperties: service } = useWorkbench()
  const { documents } = useServiceSnapshot(service)
  const doc = documents[documentId]
  const editor = doc?.catalogEditor ?? idleCatalogEditor
  const readOnly = service.catalogReadOnly(documentId)
  const canWrite = service.canWriteCatalog(documentId)

  const [selectedName, setSelectedName] = useState<string | undefined>(undefined)
  const [panel, setPanel] = useState<EnvPanel>({ kind: 'none' })

  // Add variable form state
  const [newName, setNewName] = useState('')
  const [newType, setNewType] = useState<SsisEnvironmentVariableDataType>('String')
  const [newValue, setNewValue] = useState('')
  const [newSensitive, setNewSensitive] = useState(false)
  const [newDescription, setNewDescription] = useState('')

  // Edit value form state
  const [editValue, setEditValue] = useState('')

  // Edit property / protection form state
  const [editPropName, setEditPropName] = useState<'Description' | 'Sensitive'>('Description')
  const [editPropValue, setEditPropValue] = useState('')

  // Clone environment form state
  const [cloneFolder, setCloneFolder] = useState(model.folder)
  const [cloneName, setCloneName] = useState(`${model.name}_Copy`)
  const [cloneDescription, setCloneDescription] = useState(model.description ?? '')
  const [cloneVars, setCloneVars] = useState<readonly CloneVarDraft[]>([])

  const barRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const cancelDeleteRef = useRef<HTMLButtonElement>(null)

  const selectedVar = useMemo(
    () => selectedName === undefined ? undefined : model.variables.find(item => item.name === selectedName),
    [model.variables, selectedName]
  )

  // Panels targeting a specific variable are strictly bound to panel.variableName (never live grid selection).
  const panelVar = useMemo(
    () => (panel.kind === 'editValue' || panel.kind === 'editProperty' || panel.kind === 'deleteVar')
      ? model.variables.find(item => item.name === panel.variableName)
      : undefined,
    [model.variables, panel]
  )

  const panelOpen = panel.kind !== 'none'
  const wasOpen = useRef(panelOpen)
  useEffect(() => {
    if (panel.kind === 'deleteVar' || panel.kind === 'deleteEnv') cancelDeleteRef.current?.focus()
  }, [panel])

  // Close variable-bound panel if its variable was removed on refresh.
  useEffect(() => {
    if ((panel.kind === 'editValue' || panel.kind === 'editProperty' || panel.kind === 'deleteVar') && !panelVar) {
      setPanel({ kind: 'none' })
      setEditValue('')
      service.setScriptPreview(documentId, undefined)
    }
  }, [panel, panelVar, service, documentId])

  // Restore focus to triggering toolbar control when a panel closes (matching SsisReferences.tsx).
  useEffect(() => {
    const host = barRef.current?.ownerDocument ?? window.document
    const active = host.activeElement
    const lost = !active || active === host.body || !active.isConnected
    if (wasOpen.current && !panelOpen && lost) {
      const target = triggerRef.current && !triggerRef.current.disabled ? triggerRef.current : barRef.current
      target?.focus()
    }
    wasOpen.current = panelOpen
  }, [panelOpen, canWrite])

  const closePanel = () => {
    setPanel({ kind: 'none' })
    setNewValue('')
    setEditValue('')
    setCloneVars([])
    service.setScriptPreview(documentId, undefined)
  }

  const openAddVar = (button: HTMLButtonElement | null) => {
    triggerRef.current = button
    setNewName('')
    setNewType('String')
    setNewValue('')
    setNewSensitive(false)
    setNewDescription('')
    setPanel({ kind: 'addVar' })
  }

  const openEditValue = (button: HTMLButtonElement | null) => {
    if (!selectedVar) return
    triggerRef.current = button
    // Write-only for sensitive variables: never prefill or display sensitive values.
    if (selectedVar.sensitive) setEditValue('')
    else if (selectedVar.type === 'Boolean') setEditValue(normalizeBool(selectedVar.value ?? ''))
    else setEditValue(selectedVar.value ?? '')
    setPanel({ kind: 'editValue', variableName: selectedVar.name })
  }

  const openEditProperty = (button: HTMLButtonElement | null) => {
    if (!selectedVar) return
    triggerRef.current = button
    setEditPropName('Description')
    setEditPropValue(selectedVar.description ?? '')
    setPanel({ kind: 'editProperty', variableName: selectedVar.name })
  }

  const openClone = (button: HTMLButtonElement | null) => {
    triggerRef.current = button
    setCloneFolder(model.folder)
    setCloneName(`${model.name}_Copy`.slice(0, ssisLimits.name))
    setCloneDescription(model.description ?? '')
    setCloneVars(model.variables.map((item, idx) => ({
      name: item.name,
      dataType: asEnvDataType(item.type),
      sensitive: item.sensitive,
      description: item.description,
      include: idx < ssisLimits.cloneVariables,
      skipSensitive: item.sensitive && idx >= ssisLimits.cloneVariables,
      value: item.sensitive ? '' : (item.type === 'Boolean' ? normalizeBool(item.value ?? '') : item.value ?? '')
    })))
    setPanel({ kind: 'cloneEnv' })
  }

  useEffect(() => {
    if (editor.pendingPanel !== 'cloneEnv') return
    service.consumePendingPanel(documentId)
    openClone(null)
  }, [editor.pendingPanel, service, documentId])

  const includedCloneCount = cloneVars.filter(item => item.include && !(item.sensitive && item.skipSensitive)).length
  const overCloneCap = includedCloneCount > ssisLimits.cloneVariables

  // Build current preview action for the live Script drawer.
  const preview = useMemo((): { readonly action?: SsisAction; readonly skipped?: readonly string[] } => {
    if (panel.kind === 'addVar' && newName.trim().length > 0) {
      const effectiveValue = newType === 'Boolean' && !newSensitive ? normalizeBool(newValue) : newValue
      return {
        action: {
          verb: 'createEnvironmentVariable',
          folder: model.folder,
          environment: model.name,
          variableName: newName.trim(),
          dataType: newType,
          sensitive: newSensitive,
          value: effectiveValue,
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

  const sensitiveCloneItems = cloneVars.filter(item => item.sensitive)
  const missingSensitiveClone = sensitiveCloneItems.filter(item => item.include && !item.skipSensitive && item.value.length === 0)
  const skippedSensitiveClone = sensitiveCloneItems.filter(item => item.skipSensitive || !item.include)
  const estimatedCloneBytes = useMemo(
    () => preview.action?.verb === 'cloneEnvironment' ? estimateCloneEnvironmentBytes(preview.action) : 0,
    [preview.action]
  )
  const overClonePayloadLimit = estimatedCloneBytes > cloneEnvironmentMaxPayloadBytes

  const submitAction = async (action: SsisAction | undefined, title: string) => {
    if (!action) return
    const result = await service.runCatalogAction(documentId, action, title)
    if (result && !result.error) closePanel()
  }

  return <div className="ssis-references ssis-env-editor">
    <div className="ssis-references-bar" role="toolbar" aria-label="Environment actions" tabIndex={-1} ref={barRef}>
      <button type="button" disabled={!canWrite} onClick={event => openAddVar(event.currentTarget)}><Icon name="add" />Add variable</button>
      <button type="button" disabled={!canWrite || !selectedVar} onClick={event => openEditValue(event.currentTarget)}><Icon name="edit" />Edit value</button>
      <button type="button" disabled={!canWrite || !selectedVar} onClick={event => openEditProperty(event.currentTarget)}><Icon name="settings-gear" />Edit property</button>
      <button type="button" disabled={!canWrite || !selectedVar} onClick={event => {
        if (!selectedVar) return
        triggerRef.current = event.currentTarget
        setPanel({ kind: 'deleteVar', variableName: selectedVar.name })
      }}><Icon name="trash" />Delete variable</button>
      <button type="button" disabled={!canWrite} onClick={event => openClone(event.currentTarget)}><Icon name="copy" />Clone Environment…</button>
      <button type="button" className="danger" disabled={!canWrite} onClick={event => {
        triggerRef.current = event.currentTarget
        setPanel({ kind: 'deleteEnv' })
      }}><Icon name="trash" />Delete environment</button>
      <CatalogWriteStatusChip documentId={documentId} notice={editor.notice} writing={editor.writing} canWrite={canWrite} />
      {readOnly && <span className="ssis-properties-note">{readOnly}</span>}
    </div>

    {panel.kind === 'addVar' && <div className="ssis-references-panel" role="group" aria-label="Add environment variable"
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePanel() } }}>
      <h3>Add environment variable</h3>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-var-name`}>Name</label>
        <input id={`${documentId}-var-name`} className="property-input" type="text" maxLength={ssisLimits.name} spellCheck={false}
          value={newName} onChange={event => setNewName(event.target.value)} />
      </div>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-var-type`}>Data type</label>
        <select id={`${documentId}-var-type`} className="property-input" value={newType}
          onChange={event => {
            const next = event.target.value as SsisEnvironmentVariableDataType
            setNewType(next)
            if (next === 'Boolean' && !newSensitive) setNewValue(prev => normalizeBool(prev))
          }}>
          {ssisEnvironmentVariableDataTypes.map(type => <option key={type} value={type}>{type}</option>)}
        </select>
      </div>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-var-value`}>Value</label>
        {newType === 'Boolean' && !newSensitive
          ? <select id={`${documentId}-var-value`} className="property-input" value={normalizeBool(newValue)} onChange={event => setNewValue(event.target.value)}>
              <option value="True">True</option>
              <option value="False">False</option>
            </select>
          : <input id={`${documentId}-var-value`} className="property-input" type={newSensitive ? 'password' : 'text'}
              autoComplete="off" spellCheck={false} maxLength={ssisLimits.value}
              placeholder={newSensitive ? 'Enter sensitive value (write-only)' : ''}
              value={newValue} onChange={event => setNewValue(event.target.value)} />}
      </div>
      <div className="ssis-references-field">
        <span className="ssis-references-label">Sensitive</span>
        <label className="checkbox-label">
          <input type="checkbox" checked={newSensitive} onChange={event => {
            const nextSensitive = event.target.checked
            setNewSensitive(nextSensitive)
            if (!nextSensitive && newType === 'Boolean') setNewValue(prev => normalizeBool(prev))
          }} />
          <span>Encrypt value in SSISDB (write-only; never read back or echoed in scripts)</span>
        </label>
      </div>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-var-desc`}>Description</label>
        <input id={`${documentId}-var-desc`} className="property-input" type="text" maxLength={ssisLimits.description}
          value={newDescription} onChange={event => setNewDescription(event.target.value)} />
      </div>
      <div className="ssis-references-actions">
        <button type="button" className="primary" disabled={!canWrite || newName.trim().length === 0}
          onClick={() => void submitAction(preview.action, `Create variable ${newName.trim()}`)}>Create variable</button>
        <button type="button" onClick={closePanel}>Cancel</button>
      </div>
    </div>}

    {panel.kind === 'editValue' && panelVar && <div className="ssis-references-panel" role="group" aria-label="Edit variable value"
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePanel() } }}>
      <h3>Edit value: {displayText(panelVar.name)} ({panelVar.type})</h3>
      {panelVar.sensitive && <p className="ssis-properties-note">This variable is sensitive. SSISDB never returns its current value; entering a new value replaces it without echoing it into scripts or logs.</p>}
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-edit-val`}>New value</label>
        {panelVar.type === 'Boolean' && !panelVar.sensitive
          ? <select id={`${documentId}-edit-val`} className="property-input" value={normalizeBool(editValue)} onChange={event => setEditValue(event.target.value)}>
              <option value="True">True</option>
              <option value="False">False</option>
            </select>
          : <input id={`${documentId}-edit-val`} className="property-input" type={panelVar.sensitive ? 'password' : 'text'}
              autoComplete="off" spellCheck={false} maxLength={ssisLimits.value}
              placeholder={panelVar.sensitive ? 'Enter replacement sensitive value' : ''}
              value={editValue} onChange={event => setEditValue(event.target.value)} />}
      </div>
      <div className="ssis-references-actions">
        <button type="button" className="primary" disabled={!canWrite || (panelVar.sensitive && editValue.length === 0)}
          onClick={() => void submitAction(preview.action, `Set value of ${panelVar.name}`)}>Save value</button>
        <button type="button" onClick={closePanel}>Cancel</button>
      </div>
    </div>}

    {panel.kind === 'editProperty' && panelVar && <div className="ssis-references-panel" role="group" aria-label="Edit variable property"
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePanel() } }}>
      <h3>Edit property: {displayText(panelVar.name)}</h3>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-prop-name`}>Property</label>
        <select id={`${documentId}-prop-name`} className="property-input" value={editPropName}
          onChange={event => {
            const next = event.target.value as 'Description' | 'Sensitive'
            setEditPropName(next)
            setEditPropValue(next === 'Sensitive' ? (panelVar.sensitive ? 'True' : 'False') : (panelVar.description ?? ''))
          }}>
          <option value="Description">Description</option>
          <option value="Sensitive">Sensitive</option>
        </select>
      </div>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-prop-val`}>Value</label>
        {editPropName === 'Sensitive'
          ? <select id={`${documentId}-prop-val`} className="property-input" value={editPropValue === 'True' ? 'True' : 'False'}
              onChange={event => setEditPropValue(event.target.value)}>
              <option value="True">True (encrypt value)</option>
              <option value="False">False (plain text)</option>
            </select>
          : <input id={`${documentId}-prop-val`} className="property-input" type="text" maxLength={ssisLimits.description}
              value={editPropValue} onChange={event => setEditPropValue(event.target.value)} />}
      </div>
      <div className="ssis-references-actions">
        <button type="button" className="primary" disabled={!canWrite}
          onClick={() => void submitAction(preview.action, `Update ${editPropName} on ${panelVar.name}`)}>Save property</button>
        <button type="button" onClick={closePanel}>Cancel</button>
      </div>
    </div>}

    {panel.kind === 'deleteVar' && panelVar && <div className="ssis-confirm" role="alertdialog" aria-label="Delete environment variable"
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePanel() } }}>
      <div>
        <p><strong>Delete variable {displayText(panelVar.name)}?</strong></p>
        <p>Project or package parameters bound to this variable will fail at execution time unless another referenced environment defines it.</p>
      </div>
      <button type="button" className="danger" disabled={!canWrite}
        onClick={() => void submitAction(preview.action, `Delete variable ${panelVar.name}`)}>Delete variable</button>
      <button type="button" ref={cancelDeleteRef} onClick={closePanel}>Cancel</button>
    </div>}

    {panel.kind === 'deleteEnv' && <div className="ssis-confirm" role="alertdialog" aria-label="Delete environment"
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePanel() } }}>
      <div>
        <p><strong>Delete environment {displayText(model.folder)}\{displayText(model.name)}?</strong></p>
        <p>This permanently deletes the environment and all {model.variables.length} of its variables from SSISDB.</p>
      </div>
      <button type="button" className="danger" disabled={!canWrite}
        onClick={() => void submitAction(preview.action, `Delete environment ${model.name}`)}>Delete environment</button>
      <button type="button" ref={cancelDeleteRef} onClick={closePanel}>Cancel</button>
    </div>}

    {panel.kind === 'cloneEnv' && <div className="ssis-references-panel" role="group" aria-label="Clone environment"
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePanel() } }}>
      <h3>Clone Environment</h3>
      <p className="ssis-properties-note">Creates a new environment and copies variables step by step without an outer transaction; per-step outcomes are reported after execution.</p>
      {model.truncated && <p className="ssis-properties-note">
        This environment has more than {ssisLimits.rows.toLocaleString('en-US')} variables and was truncated on read; only the loaded variables can be cloned from this tab.
      </p>}
      {sensitiveCloneItems.length > 0 && <p className="ssis-properties-note">
        SSISDB never returns sensitive variable values (<code>sensitive = 1</code>). Provide a new value for each sensitive variable below, or choose Skip to omit it from the clone.
      </p>}
      {model.variables.length > ssisLimits.cloneVariables && <p className="ssis-properties-note">
        At most {ssisLimits.cloneVariables} variables can be copied in one Clone Environment operation ({includedCloneCount} / {ssisLimits.cloneVariables} selected).
      </p>}
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-clone-folder`}>Target folder</label>
        <input id={`${documentId}-clone-folder`} className="property-input" type="text" maxLength={ssisLimits.name} spellCheck={false}
          value={cloneFolder} onChange={event => setCloneFolder(event.target.value)} />
      </div>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-clone-name`}>Target environment</label>
        <input id={`${documentId}-clone-name`} className="property-input" type="text" maxLength={ssisLimits.name} spellCheck={false}
          value={cloneName} onChange={event => setCloneName(event.target.value)} />
      </div>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-clone-desc`}>Description</label>
        <input id={`${documentId}-clone-desc`} className="property-input" type="text" maxLength={ssisLimits.description}
          value={cloneDescription} onChange={event => setCloneDescription(event.target.value)} />
      </div>
      {cloneVars.length > 0 && <div className="properties-table ssis-exec-table-wrap">
        <table className="object-dialog-grid ssis-exec-table" aria-label="Variables to clone">
          <thead>
            <tr>
              <th scope="col" data-wrap="never">Copy</th>
              <th scope="col">Variable</th>
              <th scope="col" data-wrap="never">Type</th>
              <th scope="col">Value</th>
              <th scope="col" data-wrap="never">Sensitive handling</th>
            </tr>
          </thead>
          <tbody>
            {cloneVars.map((item, idx) => <tr key={item.name}>
              <td data-wrap="never">
                <input type="checkbox" aria-label={`Copy ${item.name}`} checked={item.include && !item.skipSensitive}
                  onChange={event => {
                    const checked = event.target.checked
                    setCloneVars(prev => prev.map((v, i) => i === idx ? { ...v, include: checked, skipSensitive: item.sensitive ? !checked : false } : v))
                  }} />
              </td>
              <td><bdi>{displayText(item.name)}</bdi>{item.sensitive && <span className="ssis-exec-badge"><Icon name="lock" />Sensitive</span>}</td>
              <td data-wrap="never">{item.dataType}</td>
              <td>
                {item.sensitive
                  ? (item.skipSensitive || !item.include
                      ? <span className="ssis-properties-note">Skipped (not created in clone)</span>
                      : <input type="password" className="property-input ssis-exec-input" autoComplete="off" spellCheck={false}
                          maxLength={ssisLimits.value} aria-label={`Sensitive value for ${item.name}`}
                          placeholder="Enter sensitive value" value={item.value}
                          onChange={event => {
                            const val = event.target.value
                            setCloneVars(prev => prev.map((v, i) => i === idx ? { ...v, value: val } : v))
                          }} />)
                  : <span className="ssis-properties-note">{displayText(item.value)}</span>}
              </td>
              <td data-wrap="never">
                {item.sensitive
                  ? <label className="checkbox-label">
                      <input type="checkbox" checked={item.skipSensitive}
                        onChange={event => {
                          const skip = event.target.checked
                          setCloneVars(prev => prev.map((v, i) => i === idx ? { ...v, skipSensitive: skip, include: !skip } : v))
                        }} />
                      <span>Skip</span>
                    </label>
                  : '—'}
              </td>
            </tr>)}
          </tbody>
        </table>
      </div>}
      {overCloneCap && <p className="ssis-properties-note">Select at most {ssisLimits.cloneVariables} variables before cloning (currently {includedCloneCount}).</p>}
      {overClonePayloadLimit && <p className="ssis-properties-note">
        Estimated request payload ({(estimatedCloneBytes / (1024 * 1024)).toFixed(2)} MiB) exceeds the 4 MiB request frame limit; deselect variables or shorten values before cloning.
      </p>}
      {skippedSensitiveClone.length > 0 && <p className="ssis-properties-note">Warning: {skippedSensitiveClone.length} sensitive variable{skippedSensitiveClone.length === 1 ? '' : 's'} will be skipped ({skippedSensitiveClone.map(v => displayText(v.name)).join(', ')}).</p>}
      {missingSensitiveClone.length > 0 && <p className="ssis-properties-note">Enter values for {missingSensitiveClone.length} sensitive variable{missingSensitiveClone.length === 1 ? '' : 's'} or mark them Skip before cloning.</p>}
      <div className="ssis-references-actions">
        <button type="button" className="primary"
          disabled={!canWrite || cloneFolder.trim().length === 0 || cloneName.trim().length === 0 || missingSensitiveClone.length > 0 || overCloneCap || overClonePayloadLimit}
          onClick={() => void submitAction(preview.action, `Clone environment to ${cloneFolder.trim()}\\${cloneName.trim()}`)}>
          Clone environment
        </button>
        <button type="button" onClick={closePanel}>Cancel</button>
      </div>
    </div>}

    <div className="ssis-properties-grid">
      <LocalGrid table={table} label={label} preset="page" fit maxRows={Infinity} empty={empty} suggestedName={suggestedName} state={gridState}
        onActiveRow={row => setSelectedName(row === undefined ? undefined : model.variables[row]?.name)} />
    </div>
  </div>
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

  const barRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const wasOpen = useRef(false)
  useEffect(() => {
    const open = mode !== 'none'
    const host = barRef.current?.ownerDocument ?? window.document
    const active = host.activeElement
    const lost = !active || active === host.body || !active.isConnected
    if (wasOpen.current && !open && lost) {
      const target = triggerRef.current && !triggerRef.current.disabled ? triggerRef.current : barRef.current
      target?.focus()
    }
    wasOpen.current = open
  }, [mode, canWrite])

  useEffect(() => {
    if (editor.pendingPanel === 'newFolder') {
      service.consumePendingPanel(documentId)
      setFolderName('')
      setMode('folder')
    } else if (editor.pendingPanel === 'newEnvironment') {
      service.consumePendingPanel(documentId)
      setEnvName('')
      setEnvDesc('')
      setMode('environment')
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

  const submit = async (title: string) => {
    if (!previewAction) return
    const result = await service.runCatalogAction(documentId, previewAction, title)
    if (result && !result.error) close()
  }

  return <div className="ssis-references ssis-folder-actions">
    <div className="ssis-references-bar" role="toolbar" aria-label="Folder actions" tabIndex={-1} ref={barRef}>
      <button type="button" disabled={!canWrite} onClick={event => { triggerRef.current = event.currentTarget; setEnvName(''); setEnvDesc(''); setMode('environment') }}><Icon name="add" />New environment…</button>
      <button type="button" disabled={!canWrite} onClick={event => { triggerRef.current = event.currentTarget; setFolderName(''); setMode('folder') }}><Icon name="folder-library" />New folder…</button>
      <CatalogWriteStatusChip documentId={documentId} notice={editor.notice} writing={editor.writing} canWrite={canWrite} />
      {readOnly && <span className="ssis-properties-note">{readOnly}</span>}
    </div>
    {mode === 'environment' && <div className="ssis-references-panel" role="group" aria-label="New environment"
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() } }}>
      <h3>New environment in {displayText(model.name)}</h3>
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
      <div className="ssis-references-actions">
        <button type="button" className="primary" disabled={!canWrite || envName.trim().length === 0}
          onClick={() => void submit(`Create environment ${envName.trim()}`)}>Create environment</button>
        <button type="button" onClick={close}>Cancel</button>
      </div>
    </div>}
    {mode === 'folder' && <div className="ssis-references-panel" role="group" aria-label="New folder"
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() } }}>
      <h3>New SSISDB folder</h3>
      <div className="ssis-references-field">
        <label htmlFor={`${documentId}-new-folder-name`}>Folder name</label>
        <input id={`${documentId}-new-folder-name`} className="property-input" type="text" maxLength={ssisLimits.name} spellCheck={false}
          value={folderName} onChange={event => setFolderName(event.target.value)} />
      </div>
      <div className="ssis-references-actions">
        <button type="button" className="primary" disabled={!canWrite || folderName.trim().length === 0}
          onClick={() => void submit(`Create folder ${folderName.trim()}`)}>Create folder</button>
        <button type="button" onClick={close}>Cancel</button>
      </div>
    </div>}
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

  const barRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const selectedParam: SsisParameter | undefined = useMemo(
    () => selectedName === undefined ? undefined : model.parameters.find(item => item.name === selectedName),
    [model.parameters, selectedName]
  )
  const editingParam: SsisParameter | undefined = useMemo(
    () => editingParamName === undefined ? undefined : model.parameters.find(item => item.name === editingParamName),
    [model.parameters, editingParamName]
  )

  useEffect(() => {
    if (editingParamName !== undefined && !editingParam) {
      setEditingParamName(undefined)
      setLiteralValue('')
      service.setScriptPreview(documentId, undefined)
    }
  }, [editingParamName, editingParam, service, documentId])

  const open = editingParam !== undefined
  const wasOpen = useRef(open)
  useEffect(() => {
    const host = barRef.current?.ownerDocument ?? window.document
    const active = host.activeElement
    const lost = !active || active === host.body || !active.isConnected
    if (wasOpen.current && !open && lost) {
      const target = triggerRef.current && !triggerRef.current.disabled ? triggerRef.current : barRef.current
      target?.focus()
    }
    wasOpen.current = open
  }, [open, canWrite])

  const variableSuggestions = useMemo(() => {
    if (model.view !== 'project') return []
    const names = new Set<string>()
    for (const item of model.bindingVariables) names.add(item.variable)
    for (const item of model.bindings) names.add(item.variable)
    return [...names].sort((a, b) => a.localeCompare(b))
  }, [model])

  const openEditorFor = (target: SsisParameter, button: HTMLButtonElement | null) => {
    triggerRef.current = button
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
    setEditingParamName(target.name)
  }

  const openEditor = (button: HTMLButtonElement | null) => {
    if (!selectedParam) return
    openEditorFor(selectedParam, button)
  }

  useEffect(() => {
    if (editor.pendingPanel !== 'editBinding') return
    service.consumePendingPanel(documentId)
    const target = selectedParam ?? model.parameters[0]
    if (target) openEditorFor(target, null)
  }, [editor.pendingPanel, selectedParam, model.parameters, service, documentId])

  const closeEditor = () => {
    setEditingParamName(undefined)
    setLiteralValue('')
    service.setScriptPreview(documentId, undefined)
  }

  const objectType: 20 | 30 = model.view === 'project' ? 20 : 30
  const projectName = model.view === 'project' ? model.name : model.project
  const packageName = model.view === 'package' ? model.name : undefined

  const previewAction = useMemo((): SsisAction | undefined => {
    if (!editingParam) return undefined
    if (bindingMode === 'default') {
      return {
        verb: 'clearObjectParameterValue',
        objectType,
        folder: model.folder,
        project: projectName,
        ...packageName ? { package: packageName } : {},
        parameterName: editingParam.name
      }
    }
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
  }, [editingParam, bindingMode, objectType, model.folder, projectName, packageName, variableName, literalValue])

  useEffect(() => {
    service.setScriptPreview(documentId, previewAction)
  }, [service, documentId, previewAction])

  const submitBinding = async () => {
    if (!previewAction || !editingParam) return
    const actionLabel = bindingMode === 'default'
      ? `Clear parameter ${editingParam.name}`
      : bindingMode === 'variable'
        ? `Bind parameter ${editingParam.name} to variable ${variableName.trim()}`
        : `Set literal value for ${editingParam.name}`
    const result = await service.runCatalogAction(documentId, previewAction, actionLabel)
    if (result && !result.error) closeEditor()
  }

  const quickClear = async () => {
    if (!selectedParam || !selectedParam.valueSet) return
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

  const datalistId = `${documentId}-param-var-suggestions`
  const canSave = canWrite && !!previewAction && !(bindingMode === 'literal' && editingParam?.sensitive && literalValue.length === 0)

  return <div className="ssis-references ssis-param-bindings">
    <div className="ssis-references-bar" role="toolbar" aria-label="Parameter bindings" tabIndex={-1} ref={barRef}>
      <button type="button" disabled={!canWrite || !selectedParam} onClick={event => openEditor(event.currentTarget)}><Icon name="edit" />Edit binding…</button>
      <button type="button" disabled={!canWrite || !selectedParam?.valueSet} onClick={() => void quickClear()}><Icon name="discard" />Reset to default</button>
      <CatalogWriteStatusChip documentId={documentId} notice={editor.notice} writing={editor.writing} canWrite={canWrite} />
      {readOnly && <span className="ssis-properties-note">{readOnly}</span>}
    </div>

    {editingParam && <div className="ssis-references-panel" role="group" aria-label="Edit parameter binding"
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeEditor() } }}>
      <h3>Bind parameter: {displayText(editingParam.name)} ({editingParam.dataType})</h3>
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
        <label htmlFor={`${documentId}-bind-literal`}>Literal value</label>
        {editingParam.dataType === 'Boolean' && !editingParam.sensitive
          ? <select id={`${documentId}-bind-literal`} className="property-input" value={normalizeBool(literalValue)} onChange={event => setLiteralValue(event.target.value)}>
              <option value="True">True</option>
              <option value="False">False</option>
            </select>
          : <input id={`${documentId}-bind-literal`} className="property-input" type={editingParam.sensitive ? 'password' : 'text'}
              autoComplete="off" spellCheck={false} maxLength={ssisLimits.value}
              placeholder={editingParam.sensitive ? 'Enter sensitive literal value (write-only)' : ''}
              value={literalValue} onChange={event => setLiteralValue(event.target.value)} />}
      </div>}

      {bindingMode === 'variable' && <div className="ssis-references-field">
        <label htmlFor={`${documentId}-bind-var`}>Variable name</label>
        <input id={`${documentId}-bind-var`} className="property-input" type="text" list={variableSuggestions.length > 0 ? datalistId : undefined}
          maxLength={ssisLimits.name} spellCheck={false} placeholder="Environment variable name"
          value={variableName} onChange={event => setVariableName(event.target.value)} />
        {variableSuggestions.length > 0 && <datalist id={datalistId}>
          {variableSuggestions.map(name => <option key={name} value={name} />)}
        </datalist>}
      </div>}

      <div className="ssis-references-actions">
        <button type="button" className="primary" disabled={!canSave} onClick={() => void submitBinding()}>Apply binding</button>
        <button type="button" onClick={closeEditor}>Cancel</button>
      </div>
    </div>}

    <div className="ssis-properties-grid">
      <LocalGrid table={table} label={label} preset="page" fit maxRows={Infinity} empty={empty} suggestedName={suggestedName} state={gridState}
        onActiveRow={row => setSelectedName(row === undefined ? undefined : model.parameters[row]?.name)} />
    </div>
  </div>
}
