import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject, type UIEvent } from 'react'
import { createPortal } from 'react-dom'
import { displayText } from '../../../shared/explorer/refs.ts'
import { catalogDatabase, loggingLevels, ssisLimits } from '../../../shared/ssis/catalog.ts'
import {
  invalidParameterValues, isValidDumpEventCode, missingRequiredParameters, parameterOverrideKey, partitionExecuteParameters, resolveExecuteParameter,
  type ConnectionManagerGroup, type ExecuteParameterEntry, type MissingParameter
} from '../../../shared/ssis/execute-script.ts'
import { ssisPresetLimits } from '../../../shared/ssis/presets.ts'
import type { SsisPackageExecuteModel, SsisParameter } from '../../../shared/ssis/schema.ts'
import { ssisValueHint } from '../../../shared/ssis/values.ts'
import { watchCovered } from '../core/windows'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { Chip } from '../kit/Chip'
import type { FrameState } from '../kit/document-frame'
import DocumentFrame, { type Crumb, type Fact, type Verb } from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import InlineError, { type ErrorAction } from '../kit/InlineError'
import { StaleBadge } from '../kit/LivePill'
import PropertyField from '../kit/PropertyField'
import Skeleton from '../kit/Skeleton'
import StateChipPopover from '../kit/StateChipPopover'
import StatusPill from '../kit/StatusPill'
import SearchField from '../kit/SearchField'
import { useFocusNext } from '../kit/held-focus'
import TabLabel from '../kit/TabLabel'
import { formatCount } from '../results/status'
import { freshEnterOnly } from './CatalogPanel'
import CatalogProblem from './CatalogProblem'
import { samePackage, unconfirmedStartMessage } from './launch-outcome'
import { referenceFolder, sensitiveMask } from './properties-view'
import type { ExecutePackageDraft, ExecutePackageTab, SsisExecutePackageService, SsisExecutePackageState } from './SsisExecutePackageService'

function ParameterValueInput({ id, parameter, displayValue, masked, hasValue, overrideValue, missing, problem, disabled, onChange }: {
  readonly id: string
  readonly parameter: SsisParameter
  readonly displayValue: string
  /** The environment's value is withheld; the mask is only a placeholder, so typing never adds to it. */
  readonly masked: boolean | undefined
  /** Whether the catalog, environment or design default provides a value when not overridden. */
  readonly hasValue: boolean
  readonly overrideValue: string | undefined
  readonly missing: boolean
  /** What the value must be, when it cannot be one of the parameter's type; the Source column says it in the row, shorter. */
  readonly problem: string | undefined
  readonly disabled: boolean
  readonly onChange: (value: string | undefined) => void
}) {
  const overridden = overrideValue !== undefined
  const value = overridden ? overrideValue : (parameter.sensitive || masked ? '' : displayValue)
  const wrong = { 'aria-invalid': missing || !!problem || undefined, 'aria-errormessage': problem && `${id}-problem`, title: problem }
  if (parameter.dataType === 'Boolean' && !parameter.sensitive) {
    const normalized = value.trim().toLowerCase()
    return <select id={id} className="property-input ssis-exec-input"
      value={normalized === 'true' || normalized === '1' || normalized === '-1' ? 'True' : normalized === 'false' || normalized === '0' ? 'False' : ''}
      disabled={disabled} {...wrong} onChange={event => onChange(event.target.value === '' ? undefined : event.target.value)}>
      <option value="">{masked ? sensitiveMask : '(Choose)'}</option>
      <option value="True">True</option>
      <option value="False">False</option>
    </select>
  }
  return <input id={id} className="property-input ssis-exec-input" type={parameter.sensitive ? 'password' : 'text'} spellCheck={false}
    autoComplete="off" maxLength={ssisLimits.value} value={value} disabled={disabled} {...wrong}
    placeholder={parameter.sensitive ? (overridden ? 'New sensitive value' : hasValue ? sensitiveMask : (missing ? 'Required value' : '')) : (missing ? 'Required value' : masked ? sensitiveMask : '')}
    onChange={event => onChange(event.target.value)} />
}

/** Where a parameter's value comes from, or what it must be while the text set for this run does not fit its type: in the few
 *  words the column has room for, with the whole rule for a screen reader and the tooltip. */
function SourceCell({ id, label, problem, dataType, value }: { readonly id: string; readonly label: string; readonly problem: string | undefined; readonly dataType: string; readonly value: string | undefined }) {
  if (!problem) return <td data-column="source" title={label}>{displayText(label)}</td>
  return <td data-column="source" data-invalid="" title={problem}><span aria-hidden="true">{ssisValueHint(dataType, value ?? '')}</span><span className="visually-hidden" id={`${id}-problem`}>{problem}</span></td>
}

/** Marks a value the loaded preset leaves out. It stays once the value is typed or skipped, only losing its red, as Required does: a badge that went could take a line of the row with it. */
function PresetSecretBadge({ needed }: { readonly needed: boolean }) {
  return <span className="ssis-exec-badge" data-tone={needed ? 'critical' : undefined}
    title={needed ? 'The loaded preset left this secret out; enter it before executing, or use the default' : 'The loaded preset left this secret out'}>Preset secret</span>
}

/** A value the run still needs: a required parameter with none, a secret a loaded preset left out, or one that does not fit its type. */
interface NeededValue {
  readonly key: string
  readonly name: string
  readonly secret: boolean
  readonly invalid: boolean
  readonly tab: ExecutePackageTab
  readonly inputId: string
  /** The connection manager whose properties hold it. */
  readonly manager?: string
}
const parameterInputId = (documentId: string, objectType: 20 | 30, name: string) => `${documentId}-param-${objectType}-${name}`
const managerInputId = (documentId: string, objectType: 20 | 30, name: string) => `${documentId}-cm-${objectType}-${name}`
const overrideInputId = (documentId: string, rowId: string) => `${documentId}-override-${rowId}`
const customLoggingInputId = (documentId: string) => `${documentId}-custom-logging`
/** The field's label, by which the list of needed values names it too. */
const customLevelName = 'Customized Level'
const dumpCodeInputId = (documentId: string) => `${documentId}-dump-code`

/** What the run still needs, in the order its pages list it, each once: a required secret a preset left out is one entry. */
function neededValues(state: SsisExecutePackageState, missing: readonly MissingParameter[], invalid: ReadonlyMap<string, string>, parameters: readonly ExecuteParameterEntry[], groups: readonly ConnectionManagerGroup[]): readonly NeededValue[] {
  const required = new Set(missing.map(item => parameterOverrideKey(item.objectType, item.name))), secrets = new Set(state.pendingPresetSecrets)
  const needs = (key: string) => required.has(key) || secrets.has(key) || invalid.has(key)
  const advancedNeeded: NeededValue[] = []
  if (state.draft.loggingLevel === 100 && state.draft.customizedLoggingLevel.trim().length === 0) {
    advancedNeeded.push({ key: 'advanced:customLogging', name: customLevelName, secret: false, invalid: false, tab: 'advanced', inputId: customLoggingInputId(state.id) })
  }
  if (state.draft.dumpOnEvent && !isValidDumpEventCode(state.draft.dumpEventCode)) {
    advancedNeeded.push({ key: 'advanced:dumpEventCode', name: 'Event Code', secret: false, invalid: true, tab: 'advanced', inputId: dumpCodeInputId(state.id) })
  }
  return [
    ...[
      ...parameters.map(({ objectType, parameter }) => ({
        key: parameterOverrideKey(objectType, parameter.name), name: parameter.name, tab: 'parameters' as const, inputId: parameterInputId(state.id, objectType, parameter.name)
      })).filter(item => needs(item.key)),
      ...groups.flatMap(group => group.properties.map(({ objectType, parameter }) => ({
        key: parameterOverrideKey(objectType, parameter.name), name: parameter.name, tab: 'connections' as const, inputId: managerInputId(state.id, objectType, parameter.name), manager: `${group.objectType}:${group.name}`
      }))).filter(item => needs(item.key)),
      ...state.draft.propertyOverrides.filter(row => state.pendingPresetPropertySecretIds.includes(row.id))
        .map(row => ({ key: `override:${row.id}`, name: row.path || 'Property Override', tab: 'advanced' as const, inputId: overrideInputId(state.id, row.id) }))
    ].map(item => ({ ...item, secret: item.tab === 'advanced' || secrets.has(item.key), invalid: invalid.has(item.key) })),
    ...advancedNeeded
  ]
}

interface RevealProps {
  /** The value the user chose from the list of missing ones, until its field has focus. */
  readonly reveal: NeededValue | undefined
  readonly onRevealed: () => void
}
/** Focuses the chosen missing value's field, after whatever hides its row (a filter, another manager) is out of the way. */
function useRevealField(root: RefObject<HTMLElement | null>, { reveal, onRevealed }: RevealProps, hidden: boolean, show: () => void) {
  useEffect(() => {
    if (!reveal) return
    if (hidden) return show()
    root.current?.ownerDocument.getElementById(reveal.inputId)?.focus()
    onRevealed()
  })
}

function ParametersTab({ state, model, service, regular, invalid, reference, reveal, onRevealed }: RevealProps & {
  readonly invalid: ReadonlyMap<string, string>
  readonly state: SsisExecutePackageState
  readonly model: SsisPackageExecuteModel
  readonly service: SsisExecutePackageService
  readonly regular: readonly ExecuteParameterEntry[]
  readonly reference: { readonly folder?: string; readonly environment: string } | undefined
}) {
  const [search, setSearch] = useState('')
  const [overriddenOnly, setOverriddenOnly] = useState(false)
  const needle = search.trim().toLowerCase()
  const root = useRef<HTMLDivElement>(null)
  useRevealField(root, { reveal, onRevealed }, needle !== '' || overriddenOnly, () => { setSearch(''); setOverriddenOnly(false) })
  const rows = useMemo(() => regular.filter(entry => {
    const key = parameterOverrideKey(entry.objectType, entry.parameter.name)
    if (overriddenOnly && !Object.hasOwn(state.draft.overrides, key)) return false
    if (!needle) return true
    return entry.parameter.name.toLowerCase().includes(needle)
      || entry.parameter.dataType.toLowerCase().includes(needle)
      || (entry.parameter.description ?? '').toLowerCase().includes(needle)
  }), [regular, overriddenOnly, needle, state.draft.overrides])
  const overrideCount = regular.filter(entry => Object.hasOwn(state.draft.overrides, parameterOverrideKey(entry.objectType, entry.parameter.name))).length
  const regularPendingSecretKeys = regular.map(entry => parameterOverrideKey(entry.objectType, entry.parameter.name)).filter(key => state.pendingPresetSecrets.includes(key))
  const resetRegular = () => {
    for (const entry of regular) {
      const key = parameterOverrideKey(entry.objectType, entry.parameter.name)
      if (Object.hasOwn(state.draft.overrides, key)) service.setOverride(state.id, key, undefined)
    }
    if (regularPendingSecretKeys.length > 0) service.clearPendingPresetSecrets(state.id, regularPendingSecretKeys)
  }
  if (regular.length === 0) return <EmptyState icon="symbol-parameter" title="No parameters" detail="This package and its project declare no regular parameters." />
  return <div className="ssis-exec-panel" ref={root}>
    <div className="ssis-exec-toolbar" style={{ '--ssis-exec-count': `${formatCount(regular.length).length}ch` } as CSSProperties}>
      <SearchField className="ssis-exec-search" placeholder="Filter parameters" label="Filter Parameters" spellCheck={false} value={search} onChange={setSearch} />
      <Chip label="Overridden Only" count={overrideCount} pressed={overriddenOnly} onToggle={() => setOverriddenOnly(!overriddenOnly)} />
      <button type="button" className="ssis-tool" disabled={state.executing || (overrideCount === 0 && regularPendingSecretKeys.length === 0)} onClick={resetRegular}><Icon name="discard" />Reset Overrides</button>
    </div>
    {rows.length === 0 ? <EmptyState icon="filter" title="No matching parameters" detail="Adjust the search text or clear Overridden Only." />
      : <div className="properties-table ssis-exec-table-wrap" tabIndex={0}>
        <table className="object-dialog-grid ssis-exec-table" aria-label="Package and project parameters">
          <thead>
            <tr>
              <th scope="col" data-wrap="never" data-column="word">Scope</th>
              <th scope="col">Parameter</th>
              <th scope="col" data-wrap="never" data-column="word">Type</th>
              <th scope="col">Value</th>
              <th scope="col" data-column="source">Source</th>
              <th scope="col" data-wrap="never" data-column="action">Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(entry => {
              const { objectType, parameter } = entry
              const key = parameterOverrideKey(objectType, parameter.name)
              const overrideValue = Object.hasOwn(state.draft.overrides, key) ? state.draft.overrides[key] : undefined
              const resolved = resolveExecuteParameter(parameter, overrideValue, reference, model.folder, model.environmentVariables, model.truncated)
              const overridden = overrideValue !== undefined
              const needsSecret = state.pendingPresetSecrets.includes(key)
              const missingValue = resolved.missingRequired || needsSecret, problem = invalid.get(key)
              const inputId = parameterInputId(state.id, objectType, parameter.name)
              return <tr key={key} data-overridden={overridden ? '' : undefined} data-missing={missingValue || problem ? true : undefined}>
                <td data-wrap="never">{objectType === 20 ? 'Project' : 'Package'}</td>
                <td title={parameter.description ?? parameter.name}><div className="ssis-exec-name">
                  <label htmlFor={inputId} className="ssis-exec-param-name"><bdi>{displayText(parameter.name)}</bdi></label>
                  {parameter.required && <span className="ssis-exec-badge" data-tone={resolved.missingRequired ? 'critical' : undefined}>Required</span>}
                  {parameter.sensitive && <span className="ssis-exec-badge" title="Sensitive parameter"><Icon name="lock" />Sensitive</span>}
                  {state.presetSecrets.includes(key) && <PresetSecretBadge needed={needsSecret} />}
                </div></td>
                <td data-wrap="never">{parameter.dataType}</td>
                <td>
                  <ParameterValueInput id={inputId} parameter={parameter} displayValue={resolved.displayValue} masked={resolved.masked} hasValue={resolved.source !== 'none'} overrideValue={overrideValue}
                    missing={missingValue} problem={problem} disabled={state.executing} onChange={value => service.setOverride(state.id, key, value)} />
                </td>
                <SourceCell id={inputId} label={resolved.sourceLabel} problem={problem} dataType={parameter.dataType} value={overrideValue} />
                <td data-wrap="never">
                  {needsSecret
                    ? <button type="button" className="ssis-tool" disabled={state.executing}
                        title="Skip the preset's secret and keep the catalog or default value"
                        onClick={() => service.dismissPendingPresetSecret(state.id, key)}>Use Default</button>
                    : <button type="button" className="ssis-tool" disabled={!overridden || state.executing} onClick={() => service.setOverride(state.id, key, undefined)}>Reset</button>}
                </td>
              </tr>
            })}
          </tbody>
        </table>
      </div>}
  </div>
}

function ConnectionManagersTab({ state, model, service, groups, invalid, reference, reveal, onRevealed }: RevealProps & {
  readonly invalid: ReadonlyMap<string, string>
  readonly state: SsisExecutePackageState
  readonly model: SsisPackageExecuteModel
  readonly service: SsisExecutePackageService
  readonly groups: readonly ConnectionManagerGroup[]
  readonly reference: { readonly folder?: string; readonly environment: string } | undefined
}) {
  const [selectedKey, setSelectedKey] = useState<string>(groups[0] ? `${groups[0].objectType}:${groups[0].name}` : '')
  const active = groups.find(group => `${group.objectType}:${group.name}` === selectedKey) ?? groups[0]
  const root = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  useRevealField(root, { reveal, onRevealed }, !!reveal?.manager && reveal.manager !== selectedKey, () => { if (reveal?.manager) setSelectedKey(reveal.manager) })
  if (groups.length === 0) return <EmptyState icon="plug" title="No connection manager parameters" detail="This package and project expose no CM.* connection manager parameters." />
  const activeIndex = active ? groups.indexOf(active) : 0
  const listKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    const last = groups.length - 1
    const next = event.key === 'ArrowDown' ? Math.min(last, activeIndex + 1) : event.key === 'ArrowUp' ? Math.max(0, activeIndex - 1) : event.key === 'Home' ? 0 : event.key === 'End' ? last : undefined
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    const target = groups[next]!
    setSelectedKey(`${target.objectType}:${target.name}`)
    listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[next]?.focus()
  }
  return <div className="ssis-exec-cm" ref={root}>
    <div ref={listRef} className="ssis-exec-cm-list" role="listbox" aria-label="Connection managers" onKeyDown={listKeyDown}>
      {groups.map(group => {
        const groupKey = `${group.objectType}:${group.name}`
        const overridden = group.properties.filter(item => Object.hasOwn(state.draft.overrides, parameterOverrideKey(item.objectType, item.parameter.name))).length
        const selected = active && `${active.objectType}:${active.name}` === groupKey
        return <button key={groupKey} type="button" role="option" aria-selected={selected} tabIndex={selected ? 0 : -1} className="ssis-exec-cm-item"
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
              <th scope="col" data-wrap="never" data-column="word">Scope</th>
              <th scope="col">Value</th>
              <th scope="col" data-column="source">Source</th>
              <th scope="col" data-wrap="never" data-column="action">Action</th>
            </tr>
          </thead>
          <tbody>
            {active.properties.map(item => {
              const { objectType, propertyName, parameter } = item
              const key = parameterOverrideKey(objectType, parameter.name)
              const overrideValue = Object.hasOwn(state.draft.overrides, key) ? state.draft.overrides[key] : undefined
              const resolved = resolveExecuteParameter(parameter, overrideValue, reference, model.folder, model.environmentVariables, model.truncated)
              const overridden = overrideValue !== undefined
              const needsSecret = state.pendingPresetSecrets.includes(key)
              const missingValue = resolved.missingRequired || needsSecret, problem = invalid.get(key)
              const inputId = managerInputId(state.id, objectType, parameter.name)
              return <tr key={key} data-overridden={overridden ? '' : undefined} data-missing={missingValue || problem ? true : undefined}>
                <td><div className="ssis-exec-name">
                  <label htmlFor={inputId} className="ssis-exec-param-name"><bdi>{displayText(propertyName)}</bdi></label>
                  {parameter.sensitive && <span className="ssis-exec-badge"><Icon name="lock" />Sensitive</span>}
                  {state.presetSecrets.includes(key) && <PresetSecretBadge needed={needsSecret} />}
                </div></td>
                <td data-wrap="never">{objectType === 20 ? 'Project' : 'Package'}</td>
                <td>
                  <ParameterValueInput id={inputId} parameter={parameter} displayValue={resolved.displayValue} masked={resolved.masked} hasValue={resolved.source !== 'none'} overrideValue={overrideValue}
                    missing={missingValue} problem={problem} disabled={state.executing} onChange={value => service.setOverride(state.id, key, value)} />
                </td>
                <SourceCell id={inputId} label={resolved.sourceLabel} problem={problem} dataType={parameter.dataType} value={overrideValue} />
                <td data-wrap="never">
                  {needsSecret
                    ? <button type="button" className="ssis-tool" disabled={state.executing}
                        title="Skip the preset's secret and keep the catalog or default value"
                        onClick={() => service.dismissPendingPresetSecret(state.id, key)}>Use Default</button>
                    : <button type="button" className="ssis-tool" disabled={!overridden || state.executing} onClick={() => service.setOverride(state.id, key, undefined)}>Reset</button>}
                </td>
              </tr>
            })}
          </tbody>
        </table>
      </div>
    </div>}
  </div>
}

function AdvancedTab({ state, model, service, reveal, onRevealed }: RevealProps & {
  readonly state: SsisExecutePackageState
  readonly model: SsisPackageExecuteModel
  readonly service: SsisExecutePackageService
}) {
  const { draft } = state
  const update = (patch: Partial<ExecutePackageDraft>) => service.updateDraft(state.id, patch)
  const root = useRef<HTMLDivElement>(null)
  useRevealField(root, { reveal, onRevealed }, false, () => {})
  // A new override's row comes last, which may be below what the table shows.
  const adding = useRef(false)
  const addOverride = useRef<HTMLButtonElement>(null), focusNext = useFocusNext()
  useEffect(() => {
    if (!adding.current) return
    adding.current = false
    const row = root.current?.querySelector('.ssis-exec-table tbody tr:last-child')
    row?.scrollIntoView?.({ block: 'nearest' })
    row?.querySelector('input')?.focus({ preventScroll: true })
  }, [draft.propertyOverrides.length])
  const loggingId = `${state.id}-logging`
  const customLoggingId = customLoggingInputId(state.id)
  const dumpCodeId = dumpCodeInputId(state.id)
  const retryId = `${state.id}-retry-count`
  const onlineWorkers = model.scaleOutWorkers
  const customLevels = model.customizedLoggingLevels
  const dumpCodeInvalid = draft.dumpOnEvent && !isValidDumpEventCode(draft.dumpEventCode)
  return <div className="ssis-exec-advanced" ref={root}>
    <section className="ssis-exec-section" aria-label="Logging">
      <h3 className="properties-group-title">Logging</h3>
      <div className="properties-fields">
        <PropertyField id={loggingId} label="Logging Level:">
          <select id={loggingId} className="property-input" disabled={state.executing} value={draft.loggingLevel}
            onChange={event => update({ loggingLevel: Number(event.target.value) })}>
            {loggingLevels.map(level => <option key={level.code} value={level.code}>{level.label}</option>)}
          </select>
        </PropertyField>
        {draft.loggingLevel === 100 && <PropertyField id={customLoggingId} label={`${customLevelName}:`}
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
        <span>Dump on errors</span>
      </label>
      <label className="checkbox-label">
        <input type="checkbox" disabled={state.executing} checked={draft.dumpOnEvent} onChange={event => update({ dumpOnEvent: event.target.checked })} />
        <span>Dump on events</span>
      </label>
      {draft.dumpOnEvent && <div className="properties-fields">
        <PropertyField id={dumpCodeId} label="Event Code:" error={dumpCodeInvalid ? 'Enter one or more hex (0x…) or integer event codes separated by semicolons.' : undefined}>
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
        <span>Run in Scale Out</span>
      </label>
      {model.scaleOutSupported
        ? <p className="field-note">{onlineWorkers === undefined ? 'Scale Out is available on this server.' : `${onlineWorkers} Scale Out ${onlineWorkers === 1 ? 'worker' : 'workers'} online.`}</p>
        : <p className="field-note">Scale Out is not available on this server.</p>}
      {draft.runInScaleOut && <div className="properties-fields">
        <PropertyField id={retryId} label="Retry Count:">
          <input id={retryId} className="property-input" type="number" min={0} max={100} disabled={state.executing} value={draft.retryCount}
            onChange={event => update({ retryCount: Math.max(0, Math.min(100, Number.parseInt(event.target.value || '0', 10) || 0)) })} />
        </PropertyField>
        <p className="field-note">Runs on any available enabled Scale Out worker.</p>
      </div>}
    </section>

    <section className="ssis-exec-section" aria-label="Property overrides" {...freshEnterOnly}>
      <div className="ssis-exec-section-head">
        <h3 className="properties-group-title">Property overrides</h3>
        <button type="button" ref={addOverride} className="ssis-tool" disabled={state.executing || draft.propertyOverrides.length >= ssisLimits.executePropertyOverrides}
          onClick={() => { adding.current = true; service.addPropertyOverride(state.id) }}>
          <Icon name="add" />Add Override
        </button>
      </div>
      {draft.propertyOverrides.length === 0
        ? <p className="field-note">Override a package property path at runtime (for example, \Package\Data Flow Task.Properties[DefaultBufferMaxRows]).</p>
        : <div className="properties-table ssis-exec-table-wrap" tabIndex={0}>
          <table className="object-dialog-grid ssis-exec-table" aria-label="Property overrides">
            <thead>
              <tr>
                <th scope="col">Property Path</th>
                <th scope="col">Value</th>
                <th scope="col" data-wrap="never" data-column="word">Sensitive</th>
                <th scope="col" data-wrap="never" data-column="action">Action</th>
              </tr>
            </thead>
            <tbody>
              {draft.propertyOverrides.map((row, index) => {
                const needsSecret = state.pendingPresetPropertySecretIds.includes(row.id)
                return <tr key={row.id} data-missing={needsSecret ? true : undefined}>
                <td>
                  <input type="text" className="property-input ssis-exec-input" spellCheck={false} maxLength={ssisLimits.propertyPath} disabled={state.executing}
                    placeholder="\Package\…" aria-label="Property Path" value={row.path}
                    onChange={event => service.updatePropertyOverride(state.id, row.id, { path: event.target.value })} />
                </td>
                <td>
                  <input id={overrideInputId(state.id, row.id)} type={row.sensitive ? 'password' : 'text'} className="property-input ssis-exec-input" spellCheck={false} autoComplete="off" maxLength={ssisLimits.value} disabled={state.executing}
                    aria-label="Override Value" aria-invalid={needsSecret || undefined}
                    placeholder={needsSecret ? 'Secret required from preset' : undefined}
                    value={row.value}
                    onChange={event => service.updatePropertyOverride(state.id, row.id, { value: event.target.value })} />
                </td>
                <td data-wrap="never">
                  <input type="checkbox" aria-label="Sensitive value" disabled={state.executing} checked={row.sensitive}
                    onChange={event => service.updatePropertyOverride(state.id, row.id, { sensitive: event.target.checked })} />
                </td>
                <td data-wrap="never">
                  <button type="button" className="ssis-tool" disabled={state.executing} onClick={event => {
                    // At the row limit, Add override becomes available only after the removal is drawn.
                    if (event.currentTarget === event.currentTarget.ownerDocument.activeElement)
                      focusNext(() => root.current?.querySelectorAll<HTMLButtonElement>('.ssis-exec-table tbody button')[index] ?? addOverride.current)
                    service.removePropertyOverride(state.id, row.id)
                  }}>
                    <Icon name="trash" />Remove
                  </button>
                </td>
              </tr>
              })}
            </tbody>
          </table>
        </div>}
    </section>
  </div>
}

/**
 * The header's state while values are missing: a chip where the other states show a pill, whose popover lists each missing
 * value and goes to its field. The rows mark themselves too, so nothing in the page's flow comes or goes as the last value
 * is typed.
 */
function NeededValuesChip({ needed, open, onOpenChange, onChoose, focusLost }: {
  readonly needed: readonly NeededValue[]
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onChoose: (item: NeededValue) => void
  /** Set as this chip goes while it or its list has focus, for its own page to take it. */
  readonly focusLost: RefObject<boolean>
}) {
  const status = useRef<HTMLSpanElement>(null)
  // One lost server takes the chips of every package shown side by side at once: only the one that had focus hands it on.
  const id = useId(), own = { 'data-needed-values': id }
  useLayoutEffect(() => {
    const doc = status.current?.ownerDocument
    return () => { if (doc?.activeElement?.closest('[data-needed-values]')?.getAttribute('data-needed-values') === id) focusLost.current = true }
  }, [focusLost, id])
  // The chip goes with its state (a refresh, the last value typed); it does not come back open.
  const close = useRef(onOpenChange)
  close.current = onOpenChange
  useEffect(() => () => close.current(false), [])
  // The count is always the list's: a preset's secrets and other required parameters may be missing at once.
  const count = needed.length, plural = count === 1 ? '' : 's', secrets = needed.filter(item => item.secret && !item.invalid).length, wrong = needed.filter(item => item.invalid).length
  const label = wrong === count ? `${count} value${plural} to correct` : wrong ? `${count} value${plural} needed` : secrets === 0 ? `${count} required` : secrets === count ? `${count} preset secret${plural} needed` : `${count} value${plural} needed`
  const about = wrong ? 'The package can run once each of these has a valid value.'
    : secrets === 0 ? 'These values are needed before the package can run.'
    : `The loaded preset leaves out secrets. Enter them, or skip those that may use the default, before executing.${secrets === count ? '' : ' The required parameters need a value too.'}`
  return <>
    <span ref={status} className="visually-hidden" role="status">{label}</span>
    <StateChipPopover open={open} onOpenChange={onOpenChange} tone="warning" placement="below" align="start" autoFocusOnKeyboard
      triggerClassName="status-pill ssis-exec-needed-chip" triggerTitle="Show the values this package still needs" triggerDataAttributes={own} popoverDataAttributes={own}
      triggerContent={<><Icon name="warning" /><span className="status-pill-label">{label}</span><Icon name="chevron-down" /></>} popoverClassName="ssis-exec-needed-popover" popoverAriaLabel="Values needed">
      <p className="ssis-properties-note">{about}</p>
      <ul className="ssis-exec-needed" {...freshEnterOnly}>
        {needed.map(item => <li key={item.key}><button type="button" title={item.name} onClick={() => onChoose(item)}>
          <bdi>{displayText(item.name)}</bdi><span className="ssis-exec-needed-kind">{item.invalid ? 'Invalid' : item.secret ? 'Secret' : 'Required'}</span>
        </button></li>)}
      </ul>
    </StateChipPopover>
  </>
}

/**
 * Execute Package document tab: configures environment, 32-bit runtime, parameters, connection managers, logging, Scale Out
 * and property overrides with a docked SSMS-style T-SQL ScriptDrawer.
 */
export default function SsisExecutePackage({ documentId }: { readonly documentId: string }) {
  const { ssisExecute: service, operations, commands, ssisWatched } = useWorkbench()
  const { documents } = useServiceSnapshot(service)
  const state = documents[documentId]
  const running = useServiceSelector(ssisWatched, snapshot => state && snapshot.runs.find(run =>
    run.phase === 'running' && run.connectionId === state.connectionId && samePackage(run, state))?.executionId)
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
  const overrides = state?.draft.overrides
  const invalid = useMemo(() => model && overrides ? invalidParameterValues(model, overrides) : new Map<string, string>(), [model, overrides])
  const scriptText = useMemo(() => state?.model ? service.scriptText(documentId) : '', [service, documentId, state])
  const [presetsOpen, setPresetsOpen] = useState(false)
  const [presetAlertOpen, setPresetAlertOpen] = useState(false)
  const [neededOpen, setNeededOpen] = useState(false)
  const [reveal, setReveal] = useState<NeededValue>()
  const [presetNameInput, setPresetNameInput] = useState('')
  const [popoverPos, setPopoverPos] = useState<{ readonly top: number; readonly left: number } | null>(null)
  const presetsTriggerRef = useRef<HTMLButtonElement>(null)
  const presetsPopoverRef = useRef<HTMLDivElement>(null)
  const tabsRef = useRef<HTMLDivElement>(null)

  const closePresets = (restoreFocus = false) => {
    setPresetsOpen(false)
    if (restoreFocus) presetsTriggerRef.current?.focus()
  }

  useLayoutEffect(() => {
    if (!presetsOpen) { setPopoverPos(null); return }
    const trigger = presetsTriggerRef.current
    if (!trigger) return
    const updatePosition = () => {
      const rect = trigger.getBoundingClientRect()
      const win = trigger.ownerDocument.defaultView ?? window
      const width = 340
      const left = Math.max(8, Math.min(rect.left, Math.max(8, win.innerWidth - width - 8)))
      const top = Math.min(rect.bottom + 4, Math.max(8, win.innerHeight - 260))
      setPopoverPos(current => current?.top === top && current.left === left ? current : { top, left })
    }
    updatePosition()
    const win = trigger.ownerDocument.defaultView ?? window
    win.addEventListener('resize', updatePosition)
    win.addEventListener('scroll', updatePosition, true)
    return () => {
      win.removeEventListener('resize', updatePosition)
      win.removeEventListener('scroll', updatePosition, true)
    }
  }, [presetsOpen])

  useEffect(() => {
    if (!presetsOpen) return
    const ownerDoc = presetsTriggerRef.current?.ownerDocument ?? document
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (presetsPopoverRef.current?.contains(target) || presetsTriggerRef.current?.contains(target)) return
      setPresetsOpen(false)
    }
    ownerDoc.addEventListener('pointerdown', onPointerDown)
    const covered = watchCovered(presetsTriggerRef.current, () => setPresetsOpen(false))
    return () => { ownerDoc.removeEventListener('pointerdown', onPointerDown); covered.dispose() }
  }, [presetsOpen])

  // An option's popover follows its button as a short page scrolls, and goes once the button is out of the page.
  const onPageScroll = ({ currentTarget: page }: UIEvent<HTMLElement>) => {
    const view = page.getBoundingClientRect(), doc = page.ownerDocument
    for (const trigger of page.querySelectorAll<HTMLElement>('.ssis-exec-quickbar button[aria-expanded="true"]')) {
      const box = trigger.getBoundingClientRect()
      if (box.bottom > view.top && box.top < view.bottom) continue
      // Focus may be in another document's popover, which stays.
      if (doc.getElementById(trigger.getAttribute('aria-controls') ?? '')?.contains(doc.activeElement)) trigger.focus({ preventScroll: true })
      ;(trigger === presetsTriggerRef.current ? setPresetsOpen : setPresetAlertOpen)(false)
    }
  }

  const needed = useMemo(() => state ? neededValues(state, missing, invalid, partitioned.parameters, partitioned.connectionManagers) : [], [state, missing, invalid, partitioned])

  useEffect(() => {
    if (!state?.droppedPresetEnvironment) setPresetAlertOpen(false)
  }, [state?.droppedPresetEnvironment])

  const [warning, setWarning] = useState<string>()
  const status = useRef<HTMLSpanElement>(null)
  const pending = state?.unconfirmed
  useLayoutEffect(() => {
    if (state?.executing || state?.executeError || pending || state?.lastExecutionId) setPresetsOpen(false)
    setWarning(undefined)
  }, [service, documentId, state?.executing, state?.executeError, pending?.requestId, pending?.failed, state?.lastExecutionId])
  // When the available actions change, keep held Enter on an inert target in the foreground tab.
  useLayoutEffect(() => {
    if (status.current && service.foreground(documentId)) status.current.focus()
  }, [service, documentId, state?.executing, state?.executeError, state?.cancelRequested, pending?.requestId, pending?.failed, state?.lastExecutionId, warning])

  // The header's chip goes while a refresh or a lost connection has the header, and focus must not go with it.
  const page = useRef<HTMLDivElement>(null)
  const chipFocusLost = useRef(false)
  useLayoutEffect(() => {
    if (!chipFocusLost.current) return
    chipFocusLost.current = false
    const doc = page.current?.ownerDocument
    if (doc && (!doc.activeElement || doc.activeElement === doc.body)) page.current?.focus({ preventScroll: true })
  })

  if (!state) return null

  const activePreset = state.presets.find(item => item.id === state.activePresetId)

  const crumbs: Crumb[] = [state.serverLabel, 'Integration Services Catalogs', catalogDatabase, state.folder, state.project]
    .map(label => ({ label: displayText(label), title: label }))

  const openRun = (executionId?: number) => {
    try {
      if (executionId) operations.openExecution(state.connectionId, executionId)
      else operations.openPackage(state.connectionId, state.folder, state.project, state.package)
    } catch (error) {
      commands.reportError(error instanceof Error ? error.message : 'Could not open Operations.')
    }
  }

  if (state.executing || pending || state.lastExecutionId) {
    const title = pending?.failed ? `Execution #${pending.executionId} ended (Failed)`
      : pending ? 'Start unconfirmed' : state.executing ? state.cancelRequested ? 'Cancellation requested' : 'Starting package'
      : `Started execution #${state.lastExecutionId}`
    const warn = pending ? !pending.failed && warning === pending.requestId : warning === 'leave'
    const prepare = () => {
      if (!pending) return service.leaveUnconfirmed(documentId)
      service.prepareAnother(documentId, pending.requestId)
      service.focus(documentId)
    }
    return <DocumentFrame id={`ssis-execute-${documentId}`} title={displayText(state.package)} subtitle="Execute Package"
      crumbs={crumbs} attributes={{ 'data-ssis-execute': documentId }}>
      <div className="ssis-exec-launch">
        <Icon name={pending ? 'warning' : state.executing ? 'loading' : 'pass'} spin={state.executing} />
        <span ref={status} tabIndex={-1} role="status" data-launch-status="true">{title}</span>
        {state.executing && <p>{state.cancelRequested
          ? 'Waiting for SQL Server to confirm cancellation. The package may still start.'
          : 'Waiting for SQL Server. The package may still run if you cancel this request.'}</p>}
        {pending?.failed && <p>Review the execution before trying again. The package may have completed some work.</p>}
        {pending && !pending.failed && <p>{pending.checked
          ? 'The catalog could not confirm the start. Check Operations before starting the package again.'
          : 'The package may have started. Check its status before starting it again.'}</p>}
        {pending && !pending.failed && state.executeError && state.executeError.message !== unconfirmedStartMessage &&
          <p className="ssis-exec-launch-detail">{state.executeError.message}</p>}
        {state.disconnected && <p>Reconnect to the original server to check the run.</p>}
        {warn && <p role="alert">{pending
          ? 'Starting the package again may run it twice. Preparing a new form will discard the submitted values.'
          : 'SQL Server may continue processing this request. Check Operations before trying again.'}</p>}
        <div className="ssis-exec-launch-actions">
          {state.executing && !state.cancelRequested && <button type="button" className="ssis-tool" data-command="ssis.stopExecutePackage"
            onClick={() => void commands.execute('ssis.stopExecutePackage', { tabId: documentId }, 'toolbar')}>Cancel start request</button>}
          {state.cancelRequested && !warn && <button type="button" className="ssis-tool" onClick={() => setWarning('leave')}>Leave start unconfirmed…</button>}
          {pending?.failed && <>
            <button type="button" className="primary" disabled={state.disconnected} onClick={() => openRun(pending.executionId)}>View run</button>
            <button type="button" className="ssis-tool" disabled={state.disconnected} onClick={prepare}>Edit values</button>
          </>}
          {pending && !pending.failed && !warn && <>
            {pending.executionId && <button type="button" className="primary" disabled={state.disconnected || pending.checking}
              onClick={() => {
                status.current?.focus()
                void service.verifyStart(documentId)
              }}>{pending.checking ? 'Checking…' : `Check execution #${pending.executionId}`}</button>}
            <button type="button" className={pending.executionId ? 'ssis-tool' : 'primary'} disabled={state.disconnected} onClick={() => openRun()}>Check Operations</button>
            <button type="button" className="ssis-tool" disabled={state.disconnected || pending.checking}
              onClick={() => setWarning(pending.requestId)}>Prepare another execution…</button>
          </>}
          {warn && <>
            <button type="button" className="ssis-tool" disabled={state.disconnected} onClick={prepare}>
              {pending ? 'Discard values and prepare' : 'Leave start unconfirmed'}
            </button>
            <button type="button" className="ssis-tool" onClick={() => setWarning(undefined)}>Go back</button>
          </>}
          {state.lastExecutionId && <button type="button" className="primary" disabled={state.disconnected}
            onClick={() => openRun(state.lastExecutionId)}>View run</button>}
          {!state.executing && !warn && <button type="button" className="ssis-tool"
            onClick={() => void commands.execute('file.close', { tabId: documentId }, 'toolbar')}>Close</button>}
        </div>
      </div>
    </DocumentFrame>
  }

  const verbs: Verb[] = [
    { command: 'ssis.runExecutePackage', args: { tabId: documentId }, label: running ? 'Start Another Execution' : 'Execute', emphasis: 'primary' },
    { command: 'ssis.refreshExecutePackage', args: { tabId: documentId }, label: 'Refresh' }
  ]

  const cancelled = state.executeError?.cancelledByUser
  const headerState = state.executeError ? <span ref={status} role={cancelled ? 'status' : 'alert'} tabIndex={-1} data-launch-status="true">
    <StatusPill tone={cancelled ? 'neutral' : 'critical'} label={cancelled ? 'Start canceled' : 'Start failed'} title={state.executeError.message} /></span>
    : state.loading ? <StatusPill tone="running" label={model ? 'Refreshing' : 'Loading'} />
    : state.gone ? <StatusPill tone="critical" label={state.error?.code === 'CATALOG_MISSING' ? 'Catalog missing' : 'Not found'} title={state.error?.message} />
    : state.disconnected ? <StatusPill tone="warning" label="Disconnected" />
    : state.error ? model && state.loadedAt !== undefined ? <StaleBadge updatedAt={state.loadedAt} stale={{ since: state.loadedAt }} /> : <StatusPill tone="warning" label="Not loaded" title={state.error.message} />
    : state.stale && model && state.loadedAt !== undefined ? <StaleBadge updatedAt={state.loadedAt} stale={{ since: state.loadedAt }} />
    : state.draft.useEnvironment && !reference ? <StatusPill tone="warning" label="Choose or clear Environment" />
    : needed.length > 0 ? <NeededValuesChip needed={needed} open={neededOpen} onOpenChange={setNeededOpen} focusLost={chipFocusLost}
      onChoose={item => { setNeededOpen(false); service.setActiveTab(documentId, item.tab); setReveal(item) }} />
    // What else holds Execute (a file dialog) passes on its own, and does not render this page: it is no state of the form.
    : service.hasOtherStart(state) ? <StatusPill tone="warning" label="Previous start pending" />
    : <StatusPill tone="neutral" label="Ready" />

  const overrideCount = Object.keys(state.draft.overrides).length
  const facts: Fact[] = model ? [
    { label: 'Parameters', value: `${partitioned.parameters.length}` },
    { label: 'Connection Managers', value: `${partitioned.connectionManagers.length}` },
    { label: 'Runtime', value: state.draft.use32bit ? '32-bit' : '64-bit' },
    // Last, where the width its count may grow to is kept (styles.css) without showing.
    { label: 'Overrides', value: `${overrideCount}` }
  ] : []

  const closeAction: ErrorAction = { label: 'Close', run: () => void commands.execute('file.close', { tabId: documentId }, 'toolbar') }
  const retryAction: ErrorAction = { label: 'Retry', run: () => service.refresh(documentId), disabled: state.loading }
  const errorActions: ErrorAction[] = state.gone ? [closeAction] : state.error?.retryable && !state.disconnected ? [retryAction] : []
  const errorContext = `Reading Execute Package details for ${state.package} on ${state.serverLabel}`

  const banner = model ? <>
    {state.error && <InlineError message={state.error.message} code={state.error.code} details={state.error.details}
      context={errorContext} actions={errorActions} />}
    {state.disconnected && !state.gone && <p className="ssis-properties-note" role="status">{state.serverLabel} is not connected. Reconnect to execute this package.</p>}
    {model.auth === 'sql' && !model.cloud && <div className="ssis-notice" role="status">
      <Icon name="warning" />
      <span className="ssis-notice-text">SQL Server SSISDB requires Windows authentication to execute packages (error 27123). Reconnect with Windows authentication, or use Script to run the T-SQL elsewhere.</span>
    </div>}
  </> : undefined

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
  const tabsKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    const at = tabs.findIndex(tab => tab.id === state.activeTab), last = tabs.length - 1
    const next = event.key === 'ArrowRight' ? Math.min(last, at + 1) : event.key === 'ArrowLeft' ? Math.max(0, at - 1) : event.key === 'Home' ? 0 : event.key === 'End' ? last : undefined
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    service.setActiveTab(documentId, tabs[next]!.id)
    tabsRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus()
  }

  const missingEnvironment = state.draft.useEnvironment && !reference
  const onRevealed = () => setReveal(undefined)
  const envId = `${documentId}-env-select`, presetsId = `${documentId}-presets`
  const unreadProblem = state.error
    ? <CatalogProblem message={state.error.message} code={state.error.code} details={state.error.details} context={errorContext}
        role={state.error.code === 'CANCELLED' ? 'status' : 'alert'} actions={errorActions} />
    : state.disconnected
      ? <CatalogProblem role="status" icon="plug" copy={false} message={`${state.serverLabel} is not connected. Reconnect to execute this package.`} actions={[closeAction]} />
      : <CatalogProblem role="status" icon="info" copy={false} message="Refresh to load package parameters." actions={[retryAction]} />
  const body = <div ref={page} className="ssis-exec-body" tabIndex={-1} aria-label="Package settings" data-ssis-execute={documentId} onScroll={onPageScroll}>
    {!model ? (state.loading && !state.error ? <Skeleton rows={8} label={`Loading ${state.package}`} /> : unreadProblem) : <>
      <div className="ssis-exec-quickbar" role="group" aria-label="Execution options">
        <label className="checkbox-label">
          <input type="checkbox" disabled={state.executing || (!state.draft.useEnvironment && model.references.length === 0)} checked={state.draft.useEnvironment}
            onChange={event => service.updateDraft(documentId, { useEnvironment: event.target.checked })} />
          <span>Environment</span>
        </label>
        <select id={envId} className="property-input ssis-exec-env" aria-label="Environment Reference"
          disabled={state.executing || !state.draft.useEnvironment || model.references.length === 0}
          value={state.draft.referenceId ?? ''}
          onChange={event => service.updateDraft(documentId, { referenceId: event.target.value ? Number(event.target.value) : null })}>
          {state.draft.useEnvironment && !reference && model.references.length > 0 && <option value="" disabled>Choose an environment</option>}
          {model.references.length === 0
            ? <option value="">No environment references</option>
            : model.references.map(ref => <option key={ref.id} value={ref.id}>{`${displayText(referenceFolder(ref.folder))}\\${displayText(ref.environment)}`}</option>)}
        </select>
        <div className="ssis-exec-presets">
          <button ref={presetsTriggerRef} type="button" className="ssis-tool ssis-exec-presets-trigger" disabled={state.executing}
            aria-haspopup="true" aria-expanded={presetsOpen} aria-controls={presetsOpen ? presetsId : undefined} title={activePreset ? `Presets: ${activePreset.name}` : undefined}
            onClick={() => {
              const next = !presetsOpen
              setPresetsOpen(next)
              if (next) {
                setPresetNameInput(activePreset?.name ?? '')
                void service.loadPresets(documentId)
              }
            }}>
            <Icon name="bookmark" />
            <span>{activePreset ? `Presets: ${displayText(activePreset.name)}` : 'Presets'}</span>
            <Icon name="chevron-down" />
          </button>
          {presetsOpen && (() => {
            const portalTarget = presetsTriggerRef.current?.ownerDocument?.body ?? (typeof document !== 'undefined' ? document.body : null)
            const popover = <div ref={presetsPopoverRef} id={presetsId} className="state-chip-popover ssis-exec-presets-popover" role="dialog" aria-label="Parameter Presets"
              style={popoverPos ? { top: `${popoverPos.top}px`, left: `${popoverPos.left}px` } : undefined}
              onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePresets(true) } }}>
              <div className="ssis-exec-presets-save">
                <input type="text" className="property-input" maxLength={ssisPresetLimits.presetNameChars}
                  placeholder="Preset Name…" aria-label="Preset Name" value={presetNameInput}
                  onChange={event => setPresetNameInput(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !missingEnvironment && presetNameInput.trim().length > 0) {
                      event.preventDefault()
                      void service.savePreset(documentId, presetNameInput).then(ok => { if (ok) { setPresetNameInput(''); closePresets(true) } })
                    }
                  }} />
                <button type="button" className="primary" disabled={missingEnvironment || presetNameInput.trim().length === 0}
                  onClick={() => void service.savePreset(documentId, presetNameInput).then(ok => { if (ok) { setPresetNameInput(''); closePresets(true) } })}>
                  Save Preset
                </button>
              </div>
              <p className="field-note">{missingEnvironment ? 'Choose or clear Environment before saving.' : 'Sensitive values and connection secrets are never written to disk.'}</p>
              <div className="ssis-exec-presets-list" role="list" aria-label="Saved presets">
                {state.presets.length === 0
                  ? <p className="field-note">No saved presets for this package yet.</p>
                  : state.presets.map(preset => {
                      const secretCount = preset.sensitiveOverrides.length + preset.strippedSecretOverrides.length
                        + preset.propertyOverrides.filter(row => row.sensitive || row.requiresSecret).length
                      return <div key={preset.id} role="listitem" className={`ssis-exec-preset-row${preset.id === state.activePresetId ? ' is-active' : ''}`}>
                        <button type="button" className="ssis-exec-preset-load" onClick={() => { service.applyPreset(documentId, preset.id); closePresets(true) }}>
                          <span className="ssis-exec-preset-name"><bdi>{displayText(preset.name)}</bdi></span>
                          <span className="ssis-exec-preset-meta">
                            {Object.keys(preset.overrides).length} override{Object.keys(preset.overrides).length === 1 ? '' : 's'}
                            {secretCount > 0 ? ` · ${secretCount} secret${secretCount === 1 ? '' : 's'}` : ''}
                          </span>
                        </button>
                        <button type="button" className="ssis-tool" aria-label={`Delete Preset ${preset.name}`}
                          onClick={() => void service.deletePreset(documentId, preset.id)}>
                          <Icon name="trash" />
                        </button>
                      </div>
                    })}
              </div>
            </div>
            return portalTarget ? createPortal(popover, portalTarget) : popover
          })()}
        </div>
        {state.droppedPresetEnvironment && <StateChipPopover
          open={presetAlertOpen}
          onOpenChange={setPresetAlertOpen}
          tone="warning"
          placement="below"
          align="start"
          autoFocusOnKeyboard
          triggerClassName="ssis-tool ssis-exec-preset-alert-chip"
          triggerAriaLabel="Preset environment warning"
          triggerContent={<><Icon name="warning" /><span>Preset environment cleared</span></>}
          popoverAriaLabel="Loaded preset notices"
        >
          <p className="ssis-properties-note">
            Environment <code>{displayText(state.droppedPresetEnvironment)}</code> was not found on this project and was cleared. Choose an environment reference before executing if needed.
          </p>
        </StateChipPopover>}
        <label className="checkbox-label">
          <input type="checkbox" disabled={state.executing} checked={state.draft.use32bit}
            onChange={event => service.updateDraft(documentId, { use32bit: event.target.checked })} />
          <span>32-bit runtime</span>
        </label>
        <label className="checkbox-label">
          <input type="checkbox" disabled={state.executing} checked={state.draft.openLiveMonitor}
            onChange={event => service.updateDraft(documentId, { openLiveMonitor: event.target.checked })} />
          <span>Open live run monitor after starting</span>
        </label>
      </div>

      <div ref={tabsRef} className="ssis-exec-tabs" role="tablist" aria-label="Execute Package sections" onKeyDown={tabsKeyDown}>
        {tabs.map(tab => <button key={tab.id} type="button" role="tab" className="page-tab" aria-selected={state.activeTab === tab.id} tabIndex={state.activeTab === tab.id ? 0 : -1}
          onClick={() => service.setActiveTab(documentId, tab.id)}>
          <TabLabel text={tab.label} />{tab.count !== undefined && <span className="chip-count">{tab.count}</span>}
        </button>)}
      </div>

      <div className="ssis-exec-tab-body" role="tabpanel">
        {state.activeTab === 'parameters' && <ParametersTab state={state} model={model} service={service} regular={partitioned.parameters} invalid={invalid} reference={reference} reveal={reveal} onRevealed={onRevealed} />}
        {state.activeTab === 'connections' && <ConnectionManagersTab state={state} model={model} service={service} groups={partitioned.connectionManagers} invalid={invalid} reference={reference} reveal={reveal} onRevealed={onRevealed} />}
        {state.activeTab === 'advanced' && <AdvancedTab state={state} model={model} service={service} reveal={reveal} onRevealed={onRevealed} />}
      </div>
    </>}
  </div>

  return <DocumentFrame id={`ssis-execute-${documentId}`} title={displayText(state.package)} subtitle="Execute Package"
    tools={service.hasOtherStart(state)
      ? <button type="button" className="ssis-tool" onClick={() => service.open(state)}>Review Previous Start</button>
      : running && <button type="button" className="ssis-tool" onClick={() => openRun(running)}>Running #{running}</button>}
    crumbs={crumbs} state={<span className="ssis-exec-state">{headerState}</span>} verbs={verbs} facts={facts} banner={banner} body={body}
    frame={frame} onFrame={onFrame} attributes={{ 'data-ssis-execute': documentId }}
    script={{
      content: model && scriptText ? { state: 'ready', text: scriptText } : state.loading ? { state: 'loading' }
        : { state: 'idle', message: missingEnvironment ? 'Choose or clear Environment before generating a script.' : 'Load the package to generate the T-SQL execution script.' },
      onDeliver: destination => void service.deliverScript(documentId, destination),
      notice: state.scriptNotice
    }} />
}
