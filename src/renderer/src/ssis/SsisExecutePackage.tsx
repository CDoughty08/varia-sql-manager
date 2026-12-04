import { useMemo, useState } from 'react'
import { displayText } from '../../../shared/explorer/refs.ts'
import { catalogDatabase, loggingLevels, ssisLimits } from '../../../shared/ssis/catalog.ts'
import {
  isValidDumpEventCode, missingRequiredParameters, parameterOverrideKey, partitionExecuteParameters, resolveExecuteParameter,
  type ConnectionManagerGroup, type ExecuteParameterEntry
} from '../../../shared/ssis/execute-script.ts'
import type { SsisPackageExecuteModel, SsisParameter } from '../../../shared/ssis/schema.ts'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { Chip } from '../kit/Chip'
import type { FrameState } from '../kit/document-frame'
import DocumentFrame, { type Crumb, type Fact, type Verb } from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import InlineError, { type ErrorAction } from '../kit/InlineError'
import PropertyField from '../kit/PropertyField'
import Skeleton from '../kit/Skeleton'
import StatusPill from '../kit/StatusPill'
import { referenceFolder, sensitiveMask } from './properties-view'
import type { ExecutePackageDraft, ExecutePackageTab, SsisExecutePackageService, SsisExecutePackageState } from './SsisExecutePackageService'

function ParameterValueInput({ id, parameter, displayValue, overrideValue, missing, disabled, onChange }: {
  readonly id: string
  readonly parameter: SsisParameter
  readonly displayValue: string
  readonly overrideValue: string | undefined
  readonly missing: boolean
  readonly disabled: boolean
  readonly onChange: (value: string | undefined) => void
}) {
  const overridden = overrideValue !== undefined
  const value = overridden ? overrideValue : (parameter.sensitive ? '' : displayValue)
  if (parameter.dataType === 'Boolean' && !parameter.sensitive) {
    const normalized = value.trim().toLowerCase()
    return <select id={id} className="property-input ssis-exec-input"
      value={normalized === 'true' || normalized === '1' ? 'True' : normalized === 'false' || normalized === '0' ? 'False' : ''}
      disabled={disabled} aria-invalid={missing || undefined} onChange={event => onChange(event.target.value === '' ? undefined : event.target.value)}>
      <option value="">(Choose)</option>
      <option value="True">True</option>
      <option value="False">False</option>
    </select>
  }
  return <input id={id} className="property-input ssis-exec-input" type={parameter.sensitive ? 'password' : 'text'} spellCheck={false}
    autoComplete="off" maxLength={ssisLimits.value} value={value} disabled={disabled} aria-invalid={missing || undefined}
    placeholder={parameter.sensitive ? (overridden ? 'New sensitive value' : sensitiveMask) : (missing ? 'Required value' : '')}
    onChange={event => onChange(event.target.value)} />
}

function ParametersTab({ state, model, service, regular, reference }: {
  readonly state: SsisExecutePackageState
  readonly model: SsisPackageExecuteModel
  readonly service: SsisExecutePackageService
  readonly regular: readonly ExecuteParameterEntry[]
  readonly reference: { readonly folder?: string; readonly environment: string } | undefined
}) {
  const [search, setSearch] = useState('')
  const [overriddenOnly, setOverriddenOnly] = useState(false)
  const needle = search.trim().toLowerCase()
  const rows = useMemo(() => regular.filter(entry => {
    const key = parameterOverrideKey(entry.objectType, entry.parameter.name)
    if (overriddenOnly && !Object.hasOwn(state.draft.overrides, key)) return false
    if (!needle) return true
    return entry.parameter.name.toLowerCase().includes(needle)
      || entry.parameter.dataType.toLowerCase().includes(needle)
      || (entry.parameter.description ?? '').toLowerCase().includes(needle)
  }), [regular, overriddenOnly, needle, state.draft.overrides])
  const overrideCount = regular.filter(entry => Object.hasOwn(state.draft.overrides, parameterOverrideKey(entry.objectType, entry.parameter.name))).length
  const resetRegular = () => {
    for (const entry of regular) {
      const key = parameterOverrideKey(entry.objectType, entry.parameter.name)
      if (Object.hasOwn(state.draft.overrides, key)) service.setOverride(state.id, key, undefined)
    }
  }
  if (regular.length === 0) return <EmptyState icon="symbol-parameter" title="No parameters" detail="This package and its project declare no regular parameters." />
  return <div className="ssis-exec-panel">
    <div className="ssis-exec-toolbar">
      <input type="text" className="property-input ssis-exec-search" placeholder="Filter parameters…" aria-label="Filter parameters" spellCheck={false}
        value={search} onChange={event => setSearch(event.target.value)} />
      <Chip label="Overridden only" count={overrideCount} pressed={overriddenOnly} onToggle={() => setOverriddenOnly(!overriddenOnly)} />
      {overrideCount > 0 && <button type="button" className="ssis-tool" disabled={state.executing} onClick={resetRegular}><Icon name="discard" />Reset overrides</button>}
    </div>
    {rows.length === 0 ? <EmptyState icon="filter" title="No matching parameters" detail="Adjust the search text or clear Overridden only." />
      : <div className="properties-table ssis-exec-table-wrap" tabIndex={0}>
        <table className="object-dialog-grid ssis-exec-table" aria-label="Package and project parameters">
          <thead>
            <tr>
              <th scope="col" data-wrap="never">Scope</th>
              <th scope="col">Parameter</th>
              <th scope="col" data-wrap="never">Type</th>
              <th scope="col">Value</th>
              <th scope="col" data-wrap="never">Source</th>
              <th scope="col" data-wrap="never">Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(entry => {
              const { objectType, parameter } = entry
              const key = parameterOverrideKey(objectType, parameter.name)
              const overrideValue = Object.hasOwn(state.draft.overrides, key) ? state.draft.overrides[key] : undefined
              const resolved = resolveExecuteParameter(parameter, overrideValue, reference, model.folder, model.environmentVariables, model.truncated)
              const overridden = overrideValue !== undefined
              const inputId = `${state.id}-param-${objectType}-${parameter.name}`
              return <tr key={key} data-overridden={overridden ? '' : undefined} data-problem={resolved.missingRequired ? true : undefined}>
                <td data-wrap="never">{objectType === 20 ? 'Project' : 'Package'}</td>
                <td title={parameter.description ?? parameter.name}>
                  <label htmlFor={inputId} className="ssis-exec-param-name"><bdi>{displayText(parameter.name)}</bdi></label>
                  {parameter.required && <span className="ssis-exec-badge" data-tone={resolved.missingRequired ? 'critical' : undefined}>Required</span>}
                  {parameter.sensitive && <span className="ssis-exec-badge" title="Sensitive parameter"><Icon name="lock" />Sensitive</span>}
                </td>
                <td data-wrap="never">{parameter.dataType}</td>
                <td>
                  <ParameterValueInput id={inputId} parameter={parameter} displayValue={resolved.displayValue} overrideValue={overrideValue}
                    missing={resolved.missingRequired} disabled={state.executing} onChange={value => service.setOverride(state.id, key, value)} />
                </td>
                <td data-wrap="never">{displayText(resolved.sourceLabel)}</td>
                <td data-wrap="never">
                  <button type="button" className="ssis-tool" disabled={!overridden || state.executing} onClick={() => service.setOverride(state.id, key, undefined)}>Reset</button>
                </td>
              </tr>
            })}
          </tbody>
        </table>
      </div>}
  </div>
}

function ConnectionManagersTab({ state, model, service, groups, reference }: {
  readonly state: SsisExecutePackageState
  readonly model: SsisPackageExecuteModel
  readonly service: SsisExecutePackageService
  readonly groups: readonly ConnectionManagerGroup[]
  readonly reference: { readonly folder?: string; readonly environment: string } | undefined
}) {
  const [selectedKey, setSelectedKey] = useState<string>(groups[0] ? `${groups[0].objectType}:${groups[0].name}` : '')
  const active = groups.find(group => `${group.objectType}:${group.name}` === selectedKey) ?? groups[0]
  if (groups.length === 0) return <EmptyState icon="plug" title="No connection manager parameters" detail="This package and project expose no CM.* connection manager parameters." />
  return <div className="ssis-exec-cm">
    <div className="ssis-exec-cm-list" role="listbox" aria-label="Connection managers">
      {groups.map(group => {
        const groupKey = `${group.objectType}:${group.name}`
        const overridden = group.properties.filter(item => Object.hasOwn(state.draft.overrides, parameterOverrideKey(item.objectType, item.parameter.name))).length
        const selected = active && `${active.objectType}:${active.name}` === groupKey
        return <button key={groupKey} type="button" role="option" aria-selected={selected} className="ssis-exec-cm-item"
          onClick={() => setSelectedKey(groupKey)}>
          <Icon name="plug" />
          <span className="ssis-exec-cm-name" title={group.name}><bdi>{displayText(group.name)}</bdi></span>
          <span className="ssis-exec-cm-meta">{overridden > 0 ? `${overridden} edited` : `${group.properties.length}`}</span>
        </button>
      })}
    </div>
    {active && <div className="ssis-exec-cm-detail">
      <h3 className="properties-group-title">{displayText(active.name)}</h3>
      <div className="properties-table ssis-exec-table-wrap" tabIndex={0}>
        <table className="object-dialog-grid ssis-exec-table" aria-label={`${active.name} properties`}>
          <thead>
            <tr>
              <th scope="col">Property</th>
              <th scope="col" data-wrap="never">Scope</th>
              <th scope="col">Value</th>
              <th scope="col" data-wrap="never">Source</th>
              <th scope="col" data-wrap="never">Action</th>
            </tr>
          </thead>
          <tbody>
            {active.properties.map(item => {
              const { objectType, propertyName, parameter } = item
              const key = parameterOverrideKey(objectType, parameter.name)
              const overrideValue = Object.hasOwn(state.draft.overrides, key) ? state.draft.overrides[key] : undefined
              const resolved = resolveExecuteParameter(parameter, overrideValue, reference, model.folder, model.environmentVariables, model.truncated)
              const overridden = overrideValue !== undefined
              const inputId = `${state.id}-cm-${objectType}-${parameter.name}`
              return <tr key={key} data-overridden={overridden ? '' : undefined} data-problem={resolved.missingRequired ? true : undefined}>
                <td>
                  <label htmlFor={inputId} className="ssis-exec-param-name"><bdi>{displayText(propertyName)}</bdi></label>
                  {parameter.sensitive && <span className="ssis-exec-badge"><Icon name="lock" />Sensitive</span>}
                </td>
                <td data-wrap="never">{objectType === 20 ? 'Project' : 'Package'}</td>
                <td>
                  <ParameterValueInput id={inputId} parameter={parameter} displayValue={resolved.displayValue} overrideValue={overrideValue}
                    missing={resolved.missingRequired} disabled={state.executing} onChange={value => service.setOverride(state.id, key, value)} />
                </td>
                <td data-wrap="never">{displayText(resolved.sourceLabel)}</td>
                <td data-wrap="never">
                  <button type="button" className="ssis-tool" disabled={!overridden || state.executing} onClick={() => service.setOverride(state.id, key, undefined)}>Reset</button>
                </td>
              </tr>
            })}
          </tbody>
        </table>
      </div>
    </div>}
  </div>
}

function AdvancedTab({ state, model, service }: {
  readonly state: SsisExecutePackageState
  readonly model: SsisPackageExecuteModel
  readonly service: SsisExecutePackageService
}) {
  const { draft } = state
  const update = (patch: Partial<ExecutePackageDraft>) => service.updateDraft(state.id, patch)
  const loggingId = `${state.id}-logging`
  const customLoggingId = `${state.id}-custom-logging`
  const dumpCodeId = `${state.id}-dump-code`
  const retryId = `${state.id}-retry-count`
  const onlineWorkers = model.scaleOutWorkers
  const customLevels = model.customizedLoggingLevels
  const dumpCodeInvalid = draft.dumpOnEvent && !isValidDumpEventCode(draft.dumpEventCode)
  return <div className="ssis-exec-advanced">
    <section className="ssis-exec-section" aria-label="Logging">
      <h3 className="properties-group-title">Logging</h3>
      <div className="properties-fields">
        <PropertyField id={loggingId} label="Logging level:">
          <select id={loggingId} className="property-input" disabled={state.executing} value={draft.loggingLevel}
            onChange={event => update({ loggingLevel: Number(event.target.value) })}>
            {loggingLevels.map(level => <option key={level.code} value={level.code}>{level.label}</option>)}
          </select>
        </PropertyField>
        {draft.loggingLevel === 100 && <PropertyField id={customLoggingId} label="Customized level:"
          error={draft.customizedLoggingLevel.trim().length === 0 ? 'Choose or enter a customized logging level name.' : undefined}
          note={customLevels.length === 0 ? 'No customized logging levels were found in SSISDB.' : undefined}>
          {customLevels.length > 0
            ? <select id={customLoggingId} className="property-input" disabled={state.executing} value={draft.customizedLoggingLevel}
                onChange={event => update({ customizedLoggingLevel: event.target.value })}>
                {customLevels.map(level => <option key={level.name} value={level.name}>{displayText(level.name)}</option>)}
              </select>
            : <input id={customLoggingId} className="property-input" type="text" spellCheck={false} maxLength={ssisLimits.name} disabled={state.executing}
                value={draft.customizedLoggingLevel} onChange={event => update({ customizedLoggingLevel: event.target.value })} />}
        </PropertyField>}
      </div>
    </section>

    <section className="ssis-exec-section" aria-label="Dump options">
      <h3 className="properties-group-title">Memory dumps</h3>
      <label className="checkbox-label">
        <input type="checkbox" disabled={state.executing} checked={draft.dumpOnError} onChange={event => update({ dumpOnError: event.target.checked })} />
        Dump on errors
      </label>
      <label className="checkbox-label">
        <input type="checkbox" disabled={state.executing} checked={draft.dumpOnEvent} onChange={event => update({ dumpOnEvent: event.target.checked })} />
        Dump on events
      </label>
      {draft.dumpOnEvent && <div className="properties-fields">
        <PropertyField id={dumpCodeId} label="Event code:" error={dumpCodeInvalid ? 'Enter one or more hex (0x…) or integer event codes separated by semicolons.' : undefined}>
          <input id={dumpCodeId} className="property-input" type="text" maxLength={256} placeholder="0xC0010001;0x80040E4D" spellCheck={false} disabled={state.executing}
            value={draft.dumpEventCode} onChange={event => update({ dumpEventCode: event.target.value })} />
        </PropertyField>
      </div>}
    </section>

    <section className="ssis-exec-section" aria-label="Scale Out">
      <h3 className="properties-group-title">Scale Out</h3>
      <label className="checkbox-label" title={model.scaleOutSupported ? undefined : 'Scale Out is not configured on this SQL Server instance.'}>
        <input type="checkbox" disabled={state.executing || !model.scaleOutSupported} checked={draft.runInScaleOut}
          onChange={event => update({ runInScaleOut: event.target.checked })} />
        Run in Scale Out
      </label>
      {model.scaleOutSupported
        ? <p className="field-note">{onlineWorkers === undefined ? 'Scale Out is available on this server.' : `${onlineWorkers} Scale Out ${onlineWorkers === 1 ? 'worker' : 'workers'} online.`}</p>
        : <p className="field-note">Scale Out is not available on this server.</p>}
      {draft.runInScaleOut && <div className="properties-fields">
        <PropertyField id={retryId} label="Retry count:">
          <input id={retryId} className="property-input" type="number" min={0} max={100} disabled={state.executing} value={draft.retryCount}
            onChange={event => update({ retryCount: Math.max(0, Math.min(100, Number.parseInt(event.target.value || '0', 10) || 0)) })} />
        </PropertyField>
        <label className="checkbox-label">
          <input type="checkbox" disabled={state.executing} checked={draft.useAnyWorker} onChange={event => update({ useAnyWorker: event.target.checked })} />
          Use any available worker when selected workers are unavailable
        </label>
      </div>}
    </section>

    <section className="ssis-exec-section" aria-label="Property overrides">
      <div className="ssis-exec-section-head">
        <h3 className="properties-group-title">Property overrides</h3>
        <button type="button" className="ssis-tool" disabled={state.executing || draft.propertyOverrides.length >= ssisLimits.executePropertyOverrides}
          onClick={() => service.addPropertyOverride(state.id)}>
          <Icon name="add" />Add override
        </button>
      </div>
      {draft.propertyOverrides.length === 0
        ? <p className="field-note">Override a package property path at runtime (for example, \Package\Data Flow Task.Properties[DefaultBufferMaxRows]).</p>
        : <div className="properties-table ssis-exec-table-wrap" tabIndex={0}>
          <table className="object-dialog-grid ssis-exec-table" aria-label="Property overrides">
            <thead>
              <tr>
                <th scope="col">Property path</th>
                <th scope="col">Value</th>
                <th scope="col" data-wrap="never">Sensitive</th>
                <th scope="col" data-wrap="never">Action</th>
              </tr>
            </thead>
            <tbody>
              {draft.propertyOverrides.map(row => <tr key={row.id}>
                <td>
                  <input type="text" className="property-input ssis-exec-input" spellCheck={false} maxLength={ssisLimits.propertyPath} disabled={state.executing}
                    placeholder="\Package\..." aria-label="Property path" value={row.path}
                    onChange={event => service.updatePropertyOverride(state.id, row.id, { path: event.target.value })} />
                </td>
                <td>
                  <input type={row.sensitive ? 'password' : 'text'} className="property-input ssis-exec-input" spellCheck={false} autoComplete="off" maxLength={ssisLimits.value} disabled={state.executing}
                    aria-label="Override value" value={row.value}
                    onChange={event => service.updatePropertyOverride(state.id, row.id, { value: event.target.value })} />
                </td>
                <td data-wrap="never">
                  <input type="checkbox" aria-label="Sensitive value" disabled={state.executing} checked={row.sensitive}
                    onChange={event => service.updatePropertyOverride(state.id, row.id, { sensitive: event.target.checked })} />
                </td>
                <td data-wrap="never">
                  <button type="button" className="ssis-tool" disabled={state.executing} onClick={() => service.removePropertyOverride(state.id, row.id)}>
                    <Icon name="trash" />Remove
                  </button>
                </td>
              </tr>)}
            </tbody>
          </table>
        </div>}
    </section>
  </div>
}

/**
 * Execute Package document tab: configures environment, 32-bit runtime, parameters, connection managers, logging, Scale Out
 * and property overrides with a docked SSMS-style T-SQL ScriptDrawer.
 */
export default function SsisExecutePackage({ documentId }: { readonly documentId: string }) {
  const { ssisExecute: service, operations, commands } = useWorkbench()
  const { documents } = useServiceSnapshot(service)
  const state = documents[documentId]
  const model = state?.model
  const partitioned = useMemo(
    () => model ? partitionExecuteParameters(model.projectParameters, model.packageParameters) : { parameters: [], connectionManagers: [] },
    [model]
  )
  const referenceId = state?.draft.useEnvironment ? (state.draft.referenceId ?? undefined) : undefined
  const reference = useMemo(
    () => model && referenceId !== undefined ? model.references.find(item => item.id === referenceId) : undefined,
    [model, referenceId]
  )
  const missing = useMemo(() => model ? missingRequiredParameters(model, referenceId, state.draft.overrides) : [], [model, referenceId, state?.draft.overrides])
  const scriptText = useMemo(() => state?.model ? service.scriptText(documentId) : '', [service, documentId, state])

  if (!state) return null

  const crumbs: Crumb[] = [state.serverLabel, 'Integration Services Catalogs', catalogDatabase, state.folder, state.project]
    .map(label => ({ label: displayText(label), title: label }))

  const verbs: Verb[] = [
    { command: 'ssis.runExecutePackage', args: { tabId: documentId }, label: state.executing ? 'Starting…' : 'Execute', emphasis: 'primary' },
    { command: 'ssis.refreshExecutePackage', args: { tabId: documentId }, label: 'Refresh' }
  ]

  const headerState = state.executing ? <StatusPill tone="running" label="Starting" />
    : state.loading ? <StatusPill tone="running" label={model ? 'Refreshing' : 'Loading'} />
    : state.gone ? <StatusPill tone="critical" label={state.error?.code === 'CATALOG_MISSING' ? 'Catalog missing' : 'Not found'} title={state.error?.message} />
    : state.disconnected ? <StatusPill tone="warning" label="Disconnected" />
    : state.error ? <StatusPill tone="critical" label="Failed" title={state.error.message} />
    : missing.length > 0 ? <StatusPill tone="warning" label={`${missing.length} required`} title="Provide values for required parameters before executing." />
    : <StatusPill tone="neutral" label="Ready" />

  const overrideCount = Object.keys(state.draft.overrides).length
  const facts: Fact[] = model ? [
    { label: 'Parameters', value: `${partitioned.parameters.length}` },
    { label: 'Connection managers', value: `${partitioned.connectionManagers.length}` },
    ...overrideCount > 0 ? [{ label: 'Overrides', value: `${overrideCount}` }] : [],
    { label: 'Runtime', value: state.draft.use32bit ? '32-bit' : '64-bit' }
  ] : []

  const closeAction: ErrorAction = { label: 'Close', run: () => void commands.execute('file.close', { tabId: documentId }, 'toolbar') }
  const retryAction: ErrorAction = { label: 'Retry', run: () => service.refresh(documentId), disabled: state.loading }

  const banner = <>
    {state.error && <InlineError message={state.error.message} code={state.error.code} details={state.error.details}
      context={`Reading Execute Package details for ${state.package} on ${state.serverLabel}`}
      actions={state.gone ? [closeAction] : state.error.retryable && !state.disconnected ? [retryAction] : []} />}
    {state.executeError && <InlineError message={state.executeError.message} code={state.executeError.code} details={state.executeError.details}
      context={`Executing ${state.package} on ${state.serverLabel}`} />}
    {state.disconnected && !state.gone && <p className="ssis-properties-note" role="status">{state.serverLabel} is not connected. Reconnect to execute this package.</p>}
    {model && model.auth === 'sql' && !model.cloud && <div className="ssis-notice" role="status">
      <Icon name="warning" />
      <span className="ssis-notice-text">SQL Server SSISDB requires Windows authentication to execute packages (error 27123). Reconnect with Windows authentication, or use Script to run the T-SQL elsewhere.</span>
    </div>}
    {missing.length > 0 && <div className="ssis-notice" role="status">
      <Icon name="warning" />
      <span className="ssis-notice-text">Required parameter{missing.length === 1 ? '' : 's'} without a value: {missing.slice(0, 4).map(name => displayText(name)).join(', ')}{missing.length > 4 ? ` (+${missing.length - 4} more)` : ''}.</span>
    </div>}
    {state.lastExecutionId !== undefined && !state.executing && <div className="ssis-notice" role="status">
      <Icon name="pass" />
      <span className="ssis-notice-text">Started execution {state.lastExecutionId}.</span>
      <button type="button" className="ssis-tool" disabled={state.disconnected} onClick={() => {
        try {
          operations.openExecution(state.connectionId, state.lastExecutionId!)
        } catch (error) {
          commands.reportError(error instanceof Error ? error.message : 'Could not open SSIS execution.')
        }
      }}>Open live monitor</button>
    </div>}
  </>

  const frame: FrameState = { section: '', collapsed: [], scriptOpen: state.scriptOpen, scriptSize: state.scriptSize }
  const onFrame = (next: FrameState) => {
    if (next.scriptOpen !== state.scriptOpen) service.toggleScript(documentId)
    if (next.scriptSize !== state.scriptSize) service.resizeScript(documentId, next.scriptSize)
  }

  const tabs: readonly { readonly id: ExecutePackageTab; readonly label: string; readonly count?: number }[] = [
    { id: 'parameters', label: 'Parameters', count: partitioned.parameters.length },
    { id: 'connections', label: 'Connection Managers', count: partitioned.connectionManagers.length },
    { id: 'advanced', label: 'Advanced' }
  ]

  const envId = `${documentId}-env-select`
  const body = <div className="ssis-exec-body" data-ssis-execute={documentId}>
    {!model ? (state.loading ? <Skeleton rows={8} label={`Loading ${state.package}`} /> : <EmptyState icon="play" title="Package details unavailable" detail={state.error?.message ?? 'Refresh to load package parameters.'} />) : <>
      <div className="ssis-exec-quickbar" role="group" aria-label="Execution options">
        <label className="checkbox-label">
          <input type="checkbox" disabled={state.executing || model.references.length === 0} checked={state.draft.useEnvironment}
            onChange={event => service.updateDraft(documentId, { useEnvironment: event.target.checked })} />
          Environment
        </label>
        <select id={envId} className="property-input ssis-exec-env" aria-label="Environment reference"
          disabled={state.executing || !state.draft.useEnvironment || model.references.length === 0}
          value={state.draft.referenceId ?? ''}
          onChange={event => service.updateDraft(documentId, { referenceId: event.target.value ? Number(event.target.value) : null })}>
          {model.references.length === 0
            ? <option value="">No environment references</option>
            : model.references.map(ref => <option key={ref.id} value={ref.id}>{`${displayText(referenceFolder(ref.folder))}\\${displayText(ref.environment)}`}</option>)}
        </select>
        <label className="checkbox-label">
          <input type="checkbox" disabled={state.executing} checked={state.draft.use32bit}
            onChange={event => service.updateDraft(documentId, { use32bit: event.target.checked })} />
          32-bit runtime
        </label>
        <label className="checkbox-label">
          <input type="checkbox" disabled={state.executing} checked={state.draft.openLiveMonitor}
            onChange={event => service.updateDraft(documentId, { openLiveMonitor: event.target.checked })} />
          Open live run monitor after starting
        </label>
      </div>

      <div className="ssis-view-switch ssis-exec-tabs" role="tablist" aria-label="Execute Package sections">
        {tabs.map(tab => <button key={tab.id} type="button" role="tab" aria-selected={state.activeTab === tab.id}
          onClick={() => service.setActiveTab(documentId, tab.id)}>
          {tab.label}{tab.count !== undefined && <span className="chip-count">{tab.count}</span>}
        </button>)}
      </div>

      <div className="ssis-exec-tab-body" role="tabpanel">
        {state.activeTab === 'parameters' && <ParametersTab state={state} model={model} service={service} regular={partitioned.parameters} reference={reference} />}
        {state.activeTab === 'connections' && <ConnectionManagersTab state={state} model={model} service={service} groups={partitioned.connectionManagers} reference={reference} />}
        {state.activeTab === 'advanced' && <AdvancedTab state={state} model={model} service={service} />}
      </div>
    </>}
  </div>

  return <DocumentFrame id={`ssis-execute-${documentId}`} title={displayText(state.package)} subtitle="Execute Package"
    crumbs={crumbs} state={headerState} verbs={verbs} facts={facts} banner={banner} body={body}
    frame={frame} onFrame={onFrame} attributes={{ 'data-ssis-execute': documentId }}
    script={{
      content: model ? { state: 'ready', text: scriptText } : state.loading ? { state: 'loading' } : { state: 'idle', message: 'Load the package to generate the T-SQL execution script.' },
      onDeliver: destination => void service.deliverScript(documentId, destination),
      notice: state.scriptNotice
    }} />
}
