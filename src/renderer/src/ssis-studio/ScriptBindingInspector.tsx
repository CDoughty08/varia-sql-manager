import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type {
  SsisScriptContract,
  SsisScriptContractDiagnostic,
  SsisScriptKind,
  SsisScriptScanContractView,
  SsisSharedScriptUsage
} from '../../../shared/ssis-studio/scripts'
import Icon from '../Icon'

export interface ScriptBindingInspectorProps {
  readonly scriptName: string
  readonly sourcePath: string
  readonly kind: SsisScriptKind
  readonly isLinked: boolean
  /** True when opened from a linked package task/component rather than directly from Shared Scripts. */
  readonly linkedFromPackage?: boolean
  readonly trusted: boolean
  readonly usageSummary?: string
  readonly usages?: readonly SsisSharedScriptUsage[]
  readonly contractScan: SsisScriptScanContractView | null
  readonly loading?: boolean
  readonly saving?: boolean
  readonly detaching?: boolean
  readonly canEditBindings: boolean
  readonly canDetach: boolean
  readonly onSaveBindings?: (next: {
    readonly variableBindings: Readonly<Record<string, string>>
    readonly inputColumnBindings: Readonly<Record<string, string>>
    readonly outputColumnBindings: Readonly<Record<string, string>>
  }) => Promise<boolean | void> | boolean | void
  readonly onDetach?: () => Promise<void> | void
  readonly onOpenPackage?: (pkg: { readonly projectId: string; readonly packageName: string; readonly packageRelativePath: string }) => void
}

const emptyContract: SsisScriptContract = {
  inputs: [],
  outputs: [],
  inputColumns: [],
  outputColumns: []
}

function slotDiagnosticMap(diagnostics: readonly SsisScriptContractDiagnostic[]): Map<string, SsisScriptContractDiagnostic> {
  const map = new Map<string, SsisScriptContractDiagnostic>()
  for (const diag of diagnostics) {
    const key = diag.slotName.toLowerCase()
    const existing = map.get(key)
    if (!existing || (existing.severity !== 'error' && diag.severity === 'error')) {
      map.set(key, diag)
    }
  }
  return map
}

/**
 * Calm Pro inspector for linked shared scripts and declared binding contracts
 * (`[SsisInput]`, `[SsisOutput]`, `[InputColumn]`, `[OutputColumn]`).
 * Displays live cross-package/cross-project usage ("Used by N packages across M projects"),
 * per-package variable and column slot bindings, and the one-click Detach to Local Copy escape hatch.
 */
export default function ScriptBindingInspector({
  sourcePath,
  kind,
  isLinked,
  linkedFromPackage,
  trusted,
  usageSummary,
  usages = [],
  contractScan,
  loading = false,
  saving = false,
  detaching = false,
  canEditBindings,
  canDetach,
  onSaveBindings,
  onDetach,
  onOpenPackage
}: ScriptBindingInspectorProps) {
  const contract = contractScan?.contract ?? emptyContract
  const diagnostics = contractScan?.diagnostics ?? []
  const availableVars = contractScan?.availableVariables ?? []
  const availableInCols = contractScan?.availableInputColumns ?? []
  const availableOutCols = contractScan?.availableOutputColumns ?? []

  const [varDraft, setVarDraft] = useState<Record<string, string>>({})
  const [inColDraft, setInColDraft] = useState<Record<string, string>>({})
  const [outColDraft, setOutColDraft] = useState<Record<string, string>>({})
  const [dirty, setDirty] = useState(false)
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty
  const draftRevRef = useRef(0)
  const lastSavedRevRef = useRef(0)
  const lastSourcePathRef = useRef<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    const sourceChanged = lastSourcePathRef.current !== sourcePath
    lastSourcePathRef.current = sourcePath
    if (!sourceChanged && dirtyRef.current && draftRevRef.current !== lastSavedRevRef.current) {
      return
    }
    setVarDraft({ ...(contractScan?.variableBindings ?? {}) })
    setInColDraft({ ...(contractScan?.inputColumnBindings ?? {}) })
    setOutColDraft({ ...(contractScan?.outputColumnBindings ?? {}) })
    if (sourceChanged) {
      draftRevRef.current += 1
      lastSavedRevRef.current = draftRevRef.current
    }
    setDirty(false)
  }, [contractScan?.bindingHash, sourcePath])

  const diagBySlot = useMemo(() => slotDiagnosticMap(diagnostics), [diagnostics])
  const errorCount = useMemo(() => diagnostics.filter(d => d.severity === 'error').length, [diagnostics])
  const hasAnySlots = contract.inputs.length > 0
    || contract.outputs.length > 0
    || contract.inputColumns.length > 0
    || contract.outputColumns.length > 0

  const baseId = useId()
  const varListId = `${baseId}-vars`
  const inColListId = `${baseId}-incols`
  const outColListId = `${baseId}-outcols`

  const updateVar = (slot: string, value: string) => {
    draftRevRef.current += 1
    setVarDraft(prev => ({ ...prev, [slot]: value }))
    setDirty(true)
  }

  const updateInCol = (slot: string, value: string) => {
    draftRevRef.current += 1
    setInColDraft(prev => ({ ...prev, [slot]: value }))
    setDirty(true)
  }

  const updateOutCol = (slot: string, value: string) => {
    draftRevRef.current += 1
    setOutColDraft(prev => ({ ...prev, [slot]: value }))
    setDirty(true)
  }

  const handleSave = () => {
    if (!onSaveBindings || !canEditBindings) return
    const saveRev = draftRevRef.current
    lastSavedRevRef.current = saveRev
    void Promise.resolve(onSaveBindings({
      variableBindings: varDraft,
      inputColumnBindings: inColDraft,
      outputColumnBindings: outColDraft
    })).then(saved => {
      if (!mountedRef.current) return
      if (saved !== false && draftRevRef.current === saveRev) {
        setDirty(false)
      }
    }).catch(() => {})
  }

  const showLinkedBadge = linkedFromPackage ?? isLinked
  const showFooterStatus = errorCount > 0 || !trusted || hasAnySlots
  const showFooterSave = canEditBindings && hasAnySlots

  return <aside className="ssis-binding-inspector" aria-label="Script Binding Contract Inspector">
    <div className="ssis-binding-header">
      <div className="ssis-binding-header-title">
        <Icon name="plug" />
        <span>Binding Contract</span>
      </div>
      <span className={`ssis-pill ${isLinked ? 'info' : 'neutral'}`}>
        <Icon name={isLinked ? 'link' : 'file-code'} />
        <span>{isLinked ? (showLinkedBadge ? 'Linked' : 'Shared') : 'Local'}</span>
      </span>
    </div>

    <div className="ssis-binding-scroll">
      {isLinked && <section className="ssis-usage-card" aria-label="Shared script references">
        <div className="ssis-usage-card-head">
          <Icon name="references" />
          <strong className="ssis-usage-summary">
            {usageSummary || (usages.length > 0 ? `Used by ${usages.length} ${usages.length === 1 ? 'package' : 'packages'}` : 'Shared script')}
          </strong>
        </div>
        <div className="ssis-usage-source" title={sourcePath}>{sourcePath}</div>

        {usages.length > 0 && <ul className="ssis-usage-list">
          {usages.map(u => <li key={`${u.projectId}:${u.packageRelativePath}:${u.targetId}`}>
            <button
              type="button"
              className="ssis-usage-row"
              title={`${u.projectName} / ${u.packageName} (${u.vstaProjectName})`}
              onClick={() => onOpenPackage?.({ projectId: u.projectId, packageName: u.packageName, packageRelativePath: u.packageRelativePath })}
            >
              <Icon name="ssis-package" />
              <span className="ssis-usage-pkg">{u.packageName}</span>
              <span className="ssis-usage-proj">{u.projectName}</span>
            </button>
          </li>)}
        </ul>}

        {canDetach && onDetach && <div className="ssis-usage-actions">
          <button
            type="button"
            className="ui-button ssis-detach-btn"
            data-control-variant="secondary"
            disabled={detaching}
            title="Copy this shared script into a package-local folder (scripts/<Package>/<Task>/) with a fresh VSTAProjectName, leaving other packages untouched"
            onClick={() => { void onDetach() }}
          >
            <Icon name="debug-disconnect" />
            <span>{detaching ? 'Detaching…' : 'Detach to Local Copy'}</span>
          </button>
        </div>}
      </section>}

      {loading && <div className="ssis-binding-empty">
        <span>Scanning declared binding contract…</span>
      </div>}

      {!loading && !hasAnySlots && <div className="ssis-binding-empty">
        <Icon name="info" />
        <span>
          No declared binding contract slots found. Annotate public properties with <code>[SsisInput]</code>, <code>[SsisOutput]</code>, <code>[InputColumn]</code>, or <code>[OutputColumn]</code>, or define <code>contract</code> in <code>varia.script.json</code>.
        </span>
      </div>}

      {!loading && contract.inputs.length > 0 && <section className="ssis-binding-section" aria-label="Input variable bindings">
        <div className="ssis-binding-section-head">
          <Icon name="symbol-variable" />
          <span>Input Variables ({contract.inputs.length})</span>
        </div>
        {contract.inputs.map(slot => {
          const val = varDraft[slot.name] ?? ''
          const diag = diagBySlot.get(slot.name.toLowerCase())
          return <div key={`in:${slot.name}`} className={`ssis-binding-slot${diag ? ` is-${diag.severity}` : ''}`}>
            <div className="ssis-binding-slot-head">
              <code className="ssis-binding-slot-name">{slot.name}</code>
              <span className="ssis-binding-slot-type">{slot.clrType}</span>
              {slot.required && <span className="ssis-binding-req">req</span>}
            </div>
            <input
              type="text"
              className="ui-field ssis-binding-input"
              list={varListId}
              aria-label={`Bind input variable ${slot.name}`}
              placeholder="User::Variable or $Project::Param"
              disabled={!canEditBindings || saving}
              value={val}
              onChange={ev => updateVar(slot.name, ev.target.value)}
            />
            {diag && <div className="ssis-binding-slot-diag">{diag.message}</div>}
          </div>
        })}
      </section>}

      {!loading && contract.outputs.length > 0 && <section className="ssis-binding-section" aria-label="Output variable bindings">
        <div className="ssis-binding-section-head">
          <Icon name="symbol-variable" />
          <span>Output Variables ({contract.outputs.length})</span>
        </div>
        {contract.outputs.map(slot => {
          const val = varDraft[slot.name] ?? ''
          const diag = diagBySlot.get(slot.name.toLowerCase())
          return <div key={`out:${slot.name}`} className={`ssis-binding-slot${diag ? ` is-${diag.severity}` : ''}`}>
            <div className="ssis-binding-slot-head">
              <code className="ssis-binding-slot-name">{slot.name}</code>
              <span className="ssis-binding-slot-type">{slot.clrType}</span>
              {slot.required && <span className="ssis-binding-req">req</span>}
            </div>
            <input
              type="text"
              className="ui-field ssis-binding-input"
              list={varListId}
              aria-label={`Bind output variable ${slot.name}`}
              placeholder="User::OutputVariable"
              disabled={!canEditBindings || saving}
              value={val}
              onChange={ev => updateVar(slot.name, ev.target.value)}
            />
            {diag && <div className="ssis-binding-slot-diag">{diag.message}</div>}
          </div>
        })}
      </section>}

      {!loading && (kind === 'scriptComponent' || contract.inputColumns.length > 0) && contract.inputColumns.length > 0 && <section className="ssis-binding-section" aria-label="Input column bindings">
        <div className="ssis-binding-section-head">
          <Icon name="symbol-field" />
          <span>Input Columns ({contract.inputColumns.length})</span>
        </div>
        {contract.inputColumns.map(col => {
          const val = inColDraft[col.name] ?? ''
          const diag = diagBySlot.get(col.name.toLowerCase())
          return <div key={`incol:${col.name}`} className={`ssis-binding-slot${diag ? ` is-${diag.severity}` : ''}`}>
            <div className="ssis-binding-slot-head">
              <code className="ssis-binding-slot-name">{col.name}</code>
              <span className="ssis-binding-slot-type">{col.clrType}</span>
              {col.required && <span className="ssis-binding-req">req</span>}
            </div>
            <input
              type="text"
              className="ui-field ssis-binding-input"
              list={inColListId}
              aria-label={`Bind input column ${col.name}`}
              placeholder="Column name or lineageId"
              disabled={!canEditBindings || saving}
              value={val}
              onChange={ev => updateInCol(col.name, ev.target.value)}
            />
            {diag && <div className="ssis-binding-slot-diag">{diag.message}</div>}
          </div>
        })}
      </section>}

      {!loading && (kind === 'scriptComponent' || contract.outputColumns.length > 0) && contract.outputColumns.length > 0 && <section className="ssis-binding-section" aria-label="Output column bindings">
        <div className="ssis-binding-section-head">
          <Icon name="symbol-field" />
          <span>Output Columns ({contract.outputColumns.length})</span>
        </div>
        {contract.outputColumns.map(col => {
          const val = outColDraft[col.name] ?? ''
          const diag = diagBySlot.get(col.name.toLowerCase())
          return <div key={`outcol:${col.name}`} className={`ssis-binding-slot${diag ? ` is-${diag.severity}` : ''}`}>
            <div className="ssis-binding-slot-head">
              <code className="ssis-binding-slot-name">{col.name}</code>
              <span className="ssis-binding-slot-type">{col.clrType}</span>
              {col.required && <span className="ssis-binding-req">req</span>}
            </div>
            <input
              type="text"
              className="ui-field ssis-binding-input"
              list={outColListId}
              aria-label={`Bind output column ${col.name}`}
              placeholder="Output column name or lineageId"
              disabled={!canEditBindings || saving}
              value={val}
              onChange={ev => updateOutCol(col.name, ev.target.value)}
            />
            {diag && <div className="ssis-binding-slot-diag">{diag.message}</div>}
          </div>
        })}
      </section>}

      <datalist id={varListId}>
        {availableVars.map(v => <option key={v} value={v} />)}
      </datalist>
      <datalist id={inColListId}>
        {availableInCols.map(c => <option key={c} value={c} />)}
      </datalist>
      <datalist id={outColListId}>
        {availableOutCols.map(c => <option key={c} value={c} />)}
      </datalist>
    </div>

    {(showFooterStatus || showFooterSave) && <div className="ssis-binding-footer">
      {showFooterStatus && <span className={`ssis-binding-status${errorCount > 0 ? ' is-error' : ''}`}>
        <Icon name={errorCount > 0 ? 'error' : 'pass'} />
        <span>{errorCount > 0 ? `${errorCount} missing or invalid` : (trusted ? 'Contract ready' : 'Restricted Mode')}</span>
      </span>}
      {showFooterSave && <button
        type="button"
        className="ui-button primary ssis-mini-btn"
        disabled={!dirty || saving}
        onClick={handleSave}
      >
        <Icon name="save" />
        <span>{saving ? 'Saving…' : 'Save Bindings'}</span>
      </button>}
    </div>}
  </aside>
}
