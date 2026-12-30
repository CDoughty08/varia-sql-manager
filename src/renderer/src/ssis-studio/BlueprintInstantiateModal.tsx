// Calm Pro modal to bind Connection, Parameter, Variable, and Data Flow Input Column slots
// before inserting a Cross-Project Blueprint as a single undoable canvas operation (PR 6B).
// Zero inline <svg>, zero Unicode arrows (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type {
  SsisBlueprintConnectionBindingInput,
  SsisBlueprintInputColumnBindingInput,
  SsisBlueprintSummaryView
} from '../../../shared/ssis-studio/blueprints'
import type { SsisConnectionManagerView } from '../../../shared/ssis-studio/connections'
import { formatDfConnectionManagerId } from '../../../shared/ssis-studio/editor-codecs'
import { focusToReturn, returnFocusTo } from '../core/focus'
import DialogFooter from '../kit/DialogFooter'
import { isBackdropPress } from '../kit/backdrop'
import Icon from '../Icon'
import { trapFocus } from '../trap-focus'

export interface UpstreamColumnOption {
  readonly key: string
  readonly componentId: string
  readonly componentName: string
  readonly outputId: string
  readonly outputName: string
  readonly lineageId: string
  readonly columnName: string
  readonly dataType?: string
  readonly length?: number
  readonly precision?: number
  readonly scale?: number
  readonly codePage?: number
}

export interface BlueprintInstantiateModalProps {
  readonly blueprint: SsisBlueprintSummaryView
  readonly availableBlueprints?: readonly SsisBlueprintSummaryView[]
  readonly onSelectBlueprint?: (name: string) => void
  readonly connections: readonly SsisConnectionManagerView[]
  readonly availableParameters?: readonly string[]
  readonly availableVariables?: readonly string[]
  readonly upstreamColumns?: readonly UpstreamColumnOption[]
  readonly onInstantiate: (bindings: {
    readonly blueprintName: string
    readonly namePrefix?: string
    readonly connectionBindings: Readonly<Record<string, SsisBlueprintConnectionBindingInput>>
    readonly parameterBindings: Readonly<Record<string, string>>
    readonly variableBindings: Readonly<Record<string, string>>
    readonly inputColumnBindings: Readonly<Record<string, SsisBlueprintInputColumnBindingInput>>
  }) => Promise<void>
  readonly onClose: () => void
}

const emptyStrings: readonly string[] = []
const emptyUpstreamColumns: readonly UpstreamColumnOption[] = []

function buildConnectionRefId(conn: SsisConnectionManagerView): string {
  const scopePrefix = conn.scope === 'project' ? 'Project' : 'Package'
  return `${scopePrefix}.ConnectionManagers[${conn.name}]`
}

function defaultConnectionForSlot(
  slotName: string,
  originalRefId: string | null | undefined,
  connections: readonly SsisConnectionManagerView[]
): SsisConnectionManagerView | undefined {
  if (connections.length === 0) return undefined
  const byName = connections.find(c => c.name.toLowerCase() === slotName.toLowerCase())
  if (byName) return byName
  if (originalRefId) {
    const byRef = connections.find(c => buildConnectionRefId(c).toLowerCase() === originalRefId.toLowerCase())
    if (byRef) return byRef
  }
  return connections[0]
}

export default function BlueprintInstantiateModal({
  blueprint,
  availableBlueprints,
  onSelectBlueprint,
  connections,
  availableParameters = emptyStrings,
  availableVariables = emptyStrings,
  upstreamColumns = emptyUpstreamColumns,
  onInstantiate,
  onClose
}: BlueprintInstantiateModalProps) {
  const [namePrefix, setNamePrefix] = useState('')
  const [connSelection, setConnSelection] = useState<Readonly<Record<string, string>>>({})
  const [paramSelection, setParamSelection] = useState<Readonly<Record<string, string>>>({})
  const [varSelection, setVarSelection] = useState<Readonly<Record<string, string>>>({})
  const [colSelection, setColSelection] = useState<Readonly<Record<string, string>>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [returnFocus] = useState(focusToReturn)
  const formRef = useRef<HTMLFormElement | null>(null)
  const aliveRef = useRef(true)
  const initDepsRef = useRef({ blueprint, connections, availableParameters, availableVariables, upstreamColumns })
  initDepsRef.current = { blueprint, connections, availableParameters, availableVariables, upstreamColumns }

  useEffect(() => {
    aliveRef.current = true
    formRef.current?.focus()
    return () => { aliveRef.current = false }
  }, [])

  // Pre-populate sensible slot defaults ONLY when blueprint identity (name/version) changes so parent re-renders never wipe user edits.
  const blueprintIdentity = `${blueprint.name}::${blueprint.version}`
  useEffect(() => {
    const {
      blueprint: bp,
      connections: conns,
      availableParameters: params,
      availableVariables: vars,
      upstreamColumns: cols
    } = initDepsRef.current

    const nextConns: Record<string, string> = {}
    for (const slot of bp.slots.connections) {
      const match = defaultConnectionForSlot(slot.name, slot.originalRefId, conns)
      if (match) nextConns[slot.name] = match.id
    }
    setConnSelection(nextConns)

    const nextParams: Record<string, string> = {}
    for (const slot of bp.slots.parameters) {
      const bareName = slot.name.includes('::') ? slot.name.slice(slot.name.lastIndexOf('::') + 2) : slot.name
      const preferred = (slot.originalRef
        ? params.find(p => p.toLowerCase() === slot.originalRef!.toLowerCase())
        : undefined)
        ?? params.find(p => p.toLowerCase().endsWith(`::${bareName.toLowerCase()}`))
      nextParams[slot.name] = preferred ?? slot.defaultValue ?? slot.originalRef ?? `$Project::${bareName}`
    }
    setParamSelection(nextParams)

    const nextVars: Record<string, string> = {}
    for (const slot of bp.slots.variables) {
      const preferred = vars.find(v => v.toLowerCase().endsWith(`::${slot.name.toLowerCase()}`))
      nextVars[slot.name] = preferred ?? slot.defaultValue ?? slot.originalRef ?? `User::${slot.name}`
    }
    setVarSelection(nextVars)

    const nextCols: Record<string, string> = {}
    for (const slot of bp.slots.inputColumns) {
      const match = cols.find(c => c.columnName.toLowerCase() === slot.name.toLowerCase())
        ?? cols[0]
      if (match) nextCols[slot.name] = match.key
    }
    setColSelection(nextCols)
    setError('')
    setSubmitted(false)
  }, [blueprintIdentity])

  const connById = useMemo(
    () => new Map(connections.map(c => [c.id, c])),
    [connections]
  )
  const colByKey = useMemo(
    () => new Map(upstreamColumns.map(c => [c.key, c])),
    [upstreamColumns]
  )

  const missingRequired = useMemo(() => {
    const missing: string[] = []
    for (const slot of blueprint.slots.connections) {
      if (slot.required && !connById.has(connSelection[slot.name] ?? '')) {
        missing.push(`Connection "${slot.name}"`)
      }
    }
    for (const slot of blueprint.slots.parameters) {
      if (slot.required && !(paramSelection[slot.name] ?? '').trim()) {
        missing.push(`Parameter "${slot.name}"`)
      }
    }
    for (const slot of blueprint.slots.variables) {
      if (slot.required && !(varSelection[slot.name] ?? '').trim()) {
        missing.push(`Variable "${slot.name}"`)
      }
    }
    if (blueprint.kind === 'dataFlow') {
      for (const slot of blueprint.slots.inputColumns) {
        if (slot.required && !colByKey.has(colSelection[slot.name] ?? '')) {
          missing.push(`Input Column "${slot.name}"`)
        }
      }
    }
    return missing
  }, [blueprint, connById, connSelection, paramSelection, varSelection, colByKey, colSelection])

  const close = () => {
    if (busy) return
    onClose()
    returnFocusTo(returnFocus)
  }

  const handleSubmit = async () => {
    if (busy) return
    setSubmitted(true)
    if (missingRequired.length > 0) {
      setError(`Bind all required slots before inserting: ${missingRequired.join(', ')}.`)
      return
    }

    const connectionBindings: Record<string, SsisBlueprintConnectionBindingInput> = {}
    for (const slot of blueprint.slots.connections) {
      const conn = connById.get(connSelection[slot.name] ?? '')
      if (conn) {
        connectionBindings[slot.name] = {
          connectionManagerId: blueprint.kind === 'dataFlow'
            ? formatDfConnectionManagerId(conn)
            : (conn.dtsId || conn.id),
          connectionManagerRefId: buildConnectionRefId(conn)
        }
      }
    }

    const parameterBindings: Record<string, string> = {}
    for (const slot of blueprint.slots.parameters) {
      const val = (paramSelection[slot.name] ?? '').trim()
      if (val) parameterBindings[slot.name] = val
    }

    const variableBindings: Record<string, string> = {}
    for (const slot of blueprint.slots.variables) {
      const val = (varSelection[slot.name] ?? '').trim()
      if (val) variableBindings[slot.name] = val
    }

    const inputColumnBindings: Record<string, SsisBlueprintInputColumnBindingInput> = {}
    if (blueprint.kind === 'dataFlow') {
      for (const slot of blueprint.slots.inputColumns) {
        const col = colByKey.get(colSelection[slot.name] ?? '')
        if (col) {
          inputColumnBindings[slot.name] = {
            upstreamComponentId: col.componentId,
            upstreamOutputId: col.outputId,
            lineageId: col.lineageId,
            columnName: col.columnName,
            ...(col.dataType ? { dataType: col.dataType } : {}),
            ...(col.length !== undefined ? { length: col.length } : {}),
            ...(col.precision !== undefined ? { precision: col.precision } : {}),
            ...(col.scale !== undefined ? { scale: col.scale } : {}),
            ...(col.codePage !== undefined ? { codePage: col.codePage } : {})
          }
        }
      }
    }

    setBusy(true)
    setError('')
    try {
      await onInstantiate({
        blueprintName: blueprint.name,
        ...(namePrefix.trim() ? { namePrefix: namePrefix.trim() } : {}),
        connectionBindings,
        parameterBindings,
        variableBindings,
        inputColumnBindings
      })
      if (!aliveRef.current) return
      onClose()
      returnFocusTo(returnFocus)
    } catch (err) {
      if (!aliveRef.current) return
      setError(err instanceof Error ? err.message : 'Could not instantiate blueprint.')
      setBusy(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    trapFocus(event)
    if (event.key === 'Escape' && !busy) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  const totalSlots = blueprint.slots.connections.length
    + blueprint.slots.parameters.length
    + blueprint.slots.variables.length
    + blueprint.slots.inputColumns.length
  const kindLabel = blueprint.kind === 'controlFlow' ? 'Control Flow' : 'Data Flow'

  return <div className="ssis-bp-backdrop" onClick={event => { if (isBackdropPress(event)) close() }}>
    <form
      ref={formRef}
      tabIndex={-1}
      className="connection-modal ssis-modal ssis-bp-modal is-wide"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-inst-bp-title"
      aria-describedby="ssis-inst-bp-desc"
      noValidate
      onSubmit={event => { event.preventDefault(); void handleSubmit() }}
      onKeyDown={onKeyDown}
    >
      <div className="ssis-bp-header">
        <div className="ssis-bp-header-left">
          <span className="ssis-bp-header-icon" aria-hidden="true">
            <Icon name="layers" />
          </span>
          <div>
            <h2 id="ssis-inst-bp-title" className="ssis-bp-title">Insert Blueprint</h2>
            <p id="ssis-inst-bp-desc" className="ssis-bp-subtitle">
              Bind slots to expand <strong>{blueprint.name}</strong> (v{blueprint.version}) into standard SSIS XML as a single undoable operation.
            </p>
          </div>
        </div>
        <button
          type="button"
          className="ui-button icon-button"
          aria-label="Close Insert Blueprint"
          disabled={busy}
          onClick={close}
        >
          <Icon name="close" />
        </button>
      </div>

      <div className="ssis-bp-body">
        {availableBlueprints && availableBlueprints.length > 1 && onSelectBlueprint && (
          <div className="ssis-form-field">
            <label htmlFor="ssis-inst-bp-picker">Blueprint Template</label>
            <select
              id="ssis-inst-bp-picker"
              className="ui-field"
              value={blueprint.name}
              disabled={busy}
              onChange={event => onSelectBlueprint(event.target.value)}
            >
              {availableBlueprints.map(bp => (
                <option key={bp.name} value={bp.name}>
                  {bp.name} (v{bp.version}) - {bp.nodeCount} {bp.nodeCount === 1 ? 'node' : 'nodes'}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="ssis-bp-summary-card">
          <div className="ssis-bp-summary-top">
            <span className="ssis-bp-summary-name">{blueprint.name}</span>
            <span className={`ssis-pill ${blueprint.kind === 'controlFlow' ? 'info' : 'ok'}`}>{kindLabel}</span>
            <span className="ssis-bp-meta-pill">v{blueprint.version}</span>
            <span className="ssis-bp-meta-pill">
              {blueprint.nodeCount} {blueprint.nodeCount === 1 ? 'node' : 'nodes'}
              {blueprint.edgeCount > 0 ? ` · ${blueprint.edgeCount} ${blueprint.edgeCount === 1 ? 'edge' : 'edges'}` : ''}
            </span>
          </div>
          {blueprint.description && <p className="ssis-bp-summary-desc">{blueprint.description}</p>}
          {blueprint.scripts.length > 0 && (
            <div className="ssis-bp-script-note">
              <Icon name="ssis-script" />
              <span>
                Includes {blueprint.scripts.length} script {blueprint.scripts.length === 1 ? 'project' : 'projects'} (fresh unique VSTAProjectName allocated per insertion).
              </span>
            </div>
          )}
        </div>

        <div className="ssis-form-field">
          <label htmlFor="ssis-inst-bp-prefix">Optional Instance Name Prefix</label>
          <input
            id="ssis-inst-bp-prefix"
            type="text"
            className="ui-field"
            value={namePrefix}
            disabled={busy}
            maxLength={64}
            placeholder="Leave empty to keep blueprint names (auto-numbered on collision)"
            onChange={event => setNamePrefix(event.target.value)}
          />
        </div>

        {totalSlots === 0 && (
          <div className="ssis-bp-empty-slots">
            <Icon name="pass" />
            <span>This blueprint requires no slot bindings and is ready to insert immediately.</span>
          </div>
        )}

        {blueprint.slots.connections.length > 0 && (
          <section className="ssis-bp-slot-section" aria-label="Connection Manager slots">
            <div className="ssis-bp-slot-heading">
              <Icon name="plug" />
              <span>Connection Managers ({blueprint.slots.connections.length})</span>
            </div>
            {blueprint.slots.connections.map(slot => (
              <div key={`conn:${slot.name}`} className="ssis-bp-slot-row">
                <div className="ssis-bp-slot-label">
                  <code>{slot.name}</code>
                  {slot.creationName && <span className="ssis-bp-slot-type">{slot.creationName}</span>}
                  {slot.required && <span className="ssis-binding-req">req</span>}
                </div>
                {connections.length > 0 ? (
                  <select
                    className="ui-field"
                    aria-label={`Bind connection ${slot.name}`}
                    aria-invalid={submitted && slot.required && !connById.has(connSelection[slot.name] ?? '') ? true : undefined}
                    value={connSelection[slot.name] ?? ''}
                    disabled={busy}
                    onChange={event => {
                      const val = event.target.value
                      setConnSelection(prev => ({ ...prev, [slot.name]: val }))
                      setError('')
                    }}
                  >
                    <option value="">Select Connection Manager…</option>
                    {connections.map(c => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.scope === 'project' ? 'Project' : 'Package'} · {c.creationName})
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="ssis-bp-slot-warn">
                    No Connection Managers found in this project or package.
                  </div>
                )}
              </div>
            ))}
          </section>
        )}

        {blueprint.slots.parameters.length > 0 && (
          <section className="ssis-bp-slot-section" aria-label="Parameter slots">
            <div className="ssis-bp-slot-heading">
              <Icon name="ssis-parameters" />
              <span>Parameters ({blueprint.slots.parameters.length})</span>
            </div>
            <datalist id="ssis-bp-param-list">
              {availableParameters.map(p => <option key={p} value={p} />)}
            </datalist>
            {blueprint.slots.parameters.map(slot => (
              <div key={`param:${slot.originalRef || slot.name}`} className="ssis-bp-slot-row">
                <div className="ssis-bp-slot-label">
                  <code>{slot.originalRef || `$Project::${slot.name}`}</code>
                  {slot.required && <span className="ssis-binding-req">req</span>}
                </div>
                <input
                  type="text"
                  className="ui-field"
                  list="ssis-bp-param-list"
                  aria-label={`Bind parameter ${slot.name}`}
                  aria-invalid={submitted && slot.required && !(paramSelection[slot.name] ?? '').trim() ? true : undefined}
                  value={paramSelection[slot.name] ?? ''}
                  disabled={busy}
                  placeholder="$Project::ParameterName"
                  onChange={event => {
                    const val = event.target.value
                    setParamSelection(prev => ({ ...prev, [slot.name]: val }))
                    setError('')
                  }}
                />
              </div>
            ))}
          </section>
        )}

        {blueprint.slots.variables.length > 0 && (
          <section className="ssis-bp-slot-section" aria-label="Variable slots">
            <div className="ssis-bp-slot-heading">
              <Icon name="symbol-variable" />
              <span>Variables ({blueprint.slots.variables.length})</span>
            </div>
            <datalist id="ssis-bp-var-list">
              {availableVariables.map(v => <option key={v} value={v} />)}
            </datalist>
            {blueprint.slots.variables.map(slot => (
              <div key={`var:${slot.name}`} className="ssis-bp-slot-row">
                <div className="ssis-bp-slot-label">
                  <code>{slot.originalRef || `User::${slot.name}`}</code>
                  {slot.required && <span className="ssis-binding-req">req</span>}
                </div>
                <input
                  type="text"
                  className="ui-field"
                  list="ssis-bp-var-list"
                  aria-label={`Bind variable ${slot.name}`}
                  aria-invalid={submitted && slot.required && !(varSelection[slot.name] ?? '').trim() ? true : undefined}
                  value={varSelection[slot.name] ?? ''}
                  disabled={busy}
                  placeholder="User::VariableName"
                  onChange={event => {
                    const val = event.target.value
                    setVarSelection(prev => ({ ...prev, [slot.name]: val }))
                    setError('')
                  }}
                />
              </div>
            ))}
          </section>
        )}

        {blueprint.kind === 'dataFlow' && blueprint.slots.inputColumns.length > 0 && (
          <section className="ssis-bp-slot-section" aria-label="Data Flow Input Column slots">
            <div className="ssis-bp-slot-heading">
              <Icon name="ssis-dataflow" />
              <span>Input Columns ({blueprint.slots.inputColumns.length})</span>
            </div>
            {blueprint.slots.inputColumns.map(slot => (
              <div key={`col:${slot.name}`} className="ssis-bp-slot-row">
                <div className="ssis-bp-slot-label">
                  <code>{slot.name}</code>
                  {slot.dataType && <span className="ssis-bp-slot-type">{slot.dataType}</span>}
                  {slot.required && <span className="ssis-binding-req">req</span>}
                </div>
                {upstreamColumns.length > 0 ? (
                  <select
                    className="ui-field"
                    aria-label={`Bind input column ${slot.name}`}
                    aria-invalid={submitted && slot.required && !colByKey.has(colSelection[slot.name] ?? '') ? true : undefined}
                    value={colSelection[slot.name] ?? ''}
                    disabled={busy}
                    onChange={event => {
                      const val = event.target.value
                      setColSelection(prev => ({ ...prev, [slot.name]: val }))
                      setError('')
                    }}
                  >
                    <option value="">Select Upstream Output Column…</option>
                    {upstreamColumns.map(col => (
                      <option key={col.key} value={col.key}>
                        {col.componentName}.{col.columnName}{col.dataType ? ` (${col.dataType})` : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="ssis-bp-slot-warn">
                    Add an upstream Source or Transform with output columns before wiring this blueprint.
                  </div>
                )}
              </div>
            ))}
          </section>
        )}

        {error ? <div className="ssis-bp-error" role="alert">
          <Icon name="warning" />
          <span>{error}</span>
        </div> : missingRequired.length > 0 && <div className="ssis-bp-error" role="status">
          <Icon name="warning" />
          <span>Bind all required slots before inserting: {missingRequired.join(', ')}.</span>
        </div>}
      </div>

      <DialogFooter trailing={<>
        <button
          type="submit"
          className="ui-button primary"
          disabled={busy}
        >
          <Icon name={busy ? 'loading' : 'insert'} spin={busy} />
          <span>{busy ? 'Inserting…' : 'Insert Blueprint'}</span>
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={close}>
          Cancel
        </button>
      </>} />
    </form>
  </div>
}
