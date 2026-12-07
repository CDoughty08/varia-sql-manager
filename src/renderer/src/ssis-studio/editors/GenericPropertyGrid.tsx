// Universal cross-platform Calm Pro Property Grid fallback for ANY Control Flow executable or Data Flow component (PR 3C-1).
// Searchable categorized properties, <DTS:PropertyExpression> fx overrides, lossless XML preservation, and PR 3C-2 WinForms escape hatch.
import { useMemo, useState } from 'react'
import type {
  SsisDataFlowComponentDto,
  SsisDataFlowPropertyDto
} from '../../../../shared/ssis-studio/dataflow'
import {
  applyGenericExecutableState,
  extractGenericExecutableState,
  standardExecutableAttributes
} from '../../../../shared/ssis-studio/editor-codecs'
import { openExpressionEditor } from '../../../../shared/ssis-studio/expression-hook'
import type { SsisExecutableDto, SsisPropertyExpressionDto } from '../../../../shared/ssis-studio/graph'
import Icon from '../../Icon'

export interface GenericExecutablePropertyGridProps {
  readonly mode: 'executable'
  readonly executable: SsisExecutableDto
  readonly projectId?: string
  readonly packageId: string
  readonly onApply: (updated: SsisExecutableDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
  readonly onOpenWinForms?: () => void
  readonly winFormsDisabledReason?: string
}

export interface GenericDataFlowPropertyGridProps {
  readonly mode: 'component'
  readonly component: SsisDataFlowComponentDto
  readonly onApply: (updated: SsisDataFlowComponentDto) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
}

export type GenericPropertyGridProps = GenericExecutablePropertyGridProps | GenericDataFlowPropertyGridProps

export default function GenericPropertyGrid(props: GenericPropertyGridProps) {
  if (props.mode === 'component') {
    return <GenericDataFlowGrid {...props} />
  }
  return <GenericExecutableGrid {...props} />
}

const reservedExecutableAttrLocals = new Set([
  'refid',
  'creationname',
  'description',
  'dtsid',
  'executabletype',
  'objectname',
  'disabled',
  'delayvalidation'
])

function isReservedExecutableAttrKey(key: string): boolean {
  const trimmed = key.trim()
  if (!trimmed) return true
  if (trimmed.toLowerCase().startsWith('xmlns')) return true
  const colonIdx = trimmed.indexOf(':')
  const prefix = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : ''
  const local = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed
  if (prefix && prefix !== 'DTS') return false
  return reservedExecutableAttrLocals.has(local.toLowerCase())
}

const xmlNamePattern = /^(?:DTS:)?[A-Za-z_][A-Za-z0-9_.-]*$/

function normalizeBooleanAttr(raw: string, fallback: string): string {
  const norm = raw.trim().toLowerCase()
  if (!norm) return fallback
  if (norm === 'true' || norm === '-1' || norm === '1') return 'True'
  if (norm === 'false' || norm === '0') return 'False'
  return raw
}

function normalizeEnumAttr(raw: string, options: readonly string[]): { readonly value: string; readonly isCustom: boolean } {
  const trimmed = raw.trim()
  if (!trimmed) return { value: '', isCustom: false }
  const lower = trimmed.toLowerCase()
  for (const opt of options) {
    const val = opt.split(' ')[0]!
    const labelMatch = /\(([^)]+)\)/.exec(opt)?.[1]
    if (val.toLowerCase() === lower || opt.toLowerCase() === lower || (labelMatch && labelMatch.toLowerCase() === lower)) {
      return { value: val, isCustom: false }
    }
  }
  return { value: trimmed, isCustom: true }
}

function GenericExecutableGrid({
  executable,
  projectId,
  packageId,
  onApply,
  onCancel,
  onDirtyChange,
  onOpenWinForms,
  winFormsDisabledReason
}: GenericExecutablePropertyGridProps) {
  const initial = useMemo(() => extractGenericExecutableState(executable), [executable])
  const [objectName, setObjectName] = useState(initial.objectName)
  const [description, setDescription] = useState(initial.description)
  const [disabled, setDisabled] = useState(initial.disabled)
  const [delayValidation, setDelayValidation] = useState(initial.delayValidation)
  const [attributes, setAttributes] = useState<Readonly<Record<string, string>>>(initial.attributes)
  const [propertyExpressions, setPropertyExpressions] = useState<readonly SsisPropertyExpressionDto[]>(initial.propertyExpressions)
  const [search, setSearch] = useState('')
  const [newAttrKey, setNewAttrKey] = useState('')
  const [newAttrVal, setNewAttrVal] = useState('')
  const [attrError, setAttrError] = useState('')
  const [newExprProp, setNewExprProp] = useState('')

  const q = search.trim().toLowerCase()

  const standardKeys = useMemo(() => new Set(standardExecutableAttributes.map(a => a.key)), [])
  const standardKeysLower = useMemo(() => new Set(standardExecutableAttributes.map(a => a.key.toLowerCase())), [])
  const customAttrs = useMemo(
    () => Object.entries(attributes)
      .filter(([k]) => !standardKeys.has(k) && !standardKeysLower.has(k.toLowerCase()) && !isReservedExecutableAttrKey(k))
      .sort(([a], [b]) => a.localeCompare(b)),
    [attributes, standardKeys, standardKeysLower]
  )

  const filteredStandard = useMemo(
    () => standardExecutableAttributes.filter(a => {
      if (!q) return true
      const cur = (attributes[a.key] ?? a.defaultValue).toLowerCase()
      return a.label.toLowerCase().includes(q)
        || a.key.toLowerCase().includes(q)
        || a.category.toLowerCase().includes(q)
        || a.description.toLowerCase().includes(q)
        || cur.includes(q)
    }),
    [attributes, q]
  )
  const filteredCustom = useMemo(
    () => customAttrs.filter(([k, v]) => !q || k.toLowerCase().includes(q) || v.toLowerCase().includes(q) || 'custom xml attributes'.includes(q)),
    [customAttrs, q]
  )
  const filteredExpressions = useMemo(
    () => propertyExpressions.filter(pe => !q || pe.name.toLowerCase().includes(q) || pe.expression.toLowerCase().includes(q) || 'property expressions'.includes(q)),
    [propertyExpressions, q]
  )

  const setAttr = (key: string, value: string) => {
    onDirtyChange?.(true)
    setAttributes(prev => ({ ...prev, [key]: value }))
  }

  const removeAttr = (key: string) => {
    onDirtyChange?.(true)
    setAttributes(prev => {
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const addCustomAttribute = () => {
    const k = newAttrKey.trim()
    if (!k) {
      setAttrError('Attribute name is required.')
      return
    }
    if (isReservedExecutableAttrKey(k)) {
      setAttrError(`'${k}' is a reserved SSIS executable attribute and cannot be added here.`)
      return
    }
    if (!xmlNamePattern.test(k)) {
      setAttrError(`'${k}' is not a valid XML attribute name (use letters, digits, _, ., -, or optional DTS: prefix).`)
      return
    }
    const lower = k.toLowerCase()
    const normalizeDts = (name: string) => {
      const n = name.trim().toLowerCase()
      return n.startsWith('dts:') ? n.slice(4) : n
    }
    const canonicalLocal = normalizeDts(k)
    const collidesStandard = standardExecutableAttributes.some(a =>
      a.key.toLowerCase() === lower || normalizeDts(a.key) === canonicalLocal
    )
    if (collidesStandard) {
      setAttrError(`'${k}' is already managed as a standard attribute above.`)
      return
    }
    const existingDuplicate = Object.keys(attributes).find(existingKey =>
      existingKey.toLowerCase() === lower || normalizeDts(existingKey) === canonicalLocal
    )
    if (existingDuplicate) {
      setAttrError(`Attribute '${existingDuplicate}' already exists (attribute names cannot differ only by case or DTS: prefix).`)
      return
    }
    setAttrError('')
    setAttr(k, newAttrVal)
    setNewAttrKey('')
    setNewAttrVal('')
  }

  const exprFor = (name: string) =>
    propertyExpressions.find(pe => pe.name.toLowerCase() === name.toLowerCase())?.expression ?? ''

  const setExprFor = (name: string, expression: string) => {
    const trimmed = expression.trim()
    onDirtyChange?.(true)
    setPropertyExpressions(prev => {
      const rest = prev.filter(pe => pe.name.toLowerCase() !== name.toLowerCase())
      return trimmed ? [...rest, { name, expression: trimmed }] : rest
    })
  }

  const openFx = async (propName: string) => {
    const clean = propName.trim()
    if (!clean) return
    const res = await openExpressionEditor({
      projectId: projectId ?? packageId,
      packageId,
      targetLabel: objectName.trim() || executable.objectName,
      propertyName: clean,
      initialExpression: exprFor(clean)
    })
    if (res.accepted) setExprFor(clean, res.expression)
  }

  const handleSave = () => {
    onApply(applyGenericExecutableState(executable, {
      objectName,
      description,
      disabled,
      delayValidation,
      attributes,
      propertyExpressions
    }))
  }

  const generalMatches = {
    name: !q || 'general name objectname'.includes(q) || objectName.toLowerCase().includes(q),
    description: !q || 'general description'.includes(q) || description.toLowerCase().includes(q),
    disabled: !q || 'general disabled'.includes(q) || (disabled ? 'true' : 'false').includes(q),
    delayValidation: !q || 'general delayvalidation'.includes(q) || (delayValidation ? 'true' : 'false').includes(q),
    creationName: !q || 'general creationname'.includes(q) || executable.creationName.toLowerCase().includes(q)
  }
  const showGeneral = Object.values(generalMatches).some(Boolean)
  const showExpressions = !q || filteredExpressions.length > 0 || 'property expressions'.includes(q)
  const showCustom = !q || filteredCustom.length > 0 || 'custom xml attributes'.includes(q)
  const noSearchMatches = Boolean(q) && !showGeneral && filteredStandard.length === 0 && filteredCustom.length === 0 && filteredExpressions.length === 0

  return <div className="ssis-ed-shell">
    <div className="ssis-ed-search-bar">
      <Icon name="search" />
      <input
        type="search"
        className="ui-field ssis-ed-search-input"
        aria-label="Filter properties"
        placeholder="Search properties, attributes, or categories…"
        value={search}
        onChange={event => setSearch(event.target.value)}
      />
      <span className="ssis-pill neutral">{executable.creationName}</span>
    </div>

    <div className="ssis-ed-body">
      <div className="ssis-ed-stack">
        {executable.hasProtectedObjectData && <div className="ssis-ed-banner warn" role="status">
          <Icon name="lock" />
          <span>Protected &lt;DTS:ObjectData&gt; payload is withheld from display and preserved losslessly on save.</span>
        </div>}

        {!executable.hasProtectedObjectData && executable.objectDataXml && <div className="ssis-ed-banner info" role="status">
          <Icon name="info" />
          <span>Custom &lt;DTS:ObjectData&gt; XML ({executable.objectDataXml.length} chars) is preserved losslessly on save.</span>
        </div>}

        {noSearchMatches && <div className="ssis-ed-empty-cell">No properties match &ldquo;{search.trim()}&rdquo;.</div>}

        {showGeneral && <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">General</div>
          <div className="ssis-ed-prop-list">
            {generalMatches.name && <div className="ssis-ed-prop-row">
              <span className="ssis-ed-prop-key">Name</span>
              <input type="text" className="ui-field" aria-label="ObjectName" maxLength={260} value={objectName} onChange={e => setObjectName(e.target.value)} />
            </div>}
            {generalMatches.description && <div className="ssis-ed-prop-row">
              <span className="ssis-ed-prop-key">Description</span>
              <input type="text" className="ui-field" aria-label="Description" maxLength={4096} value={description} onChange={e => setDescription(e.target.value)} />
            </div>}
            {generalMatches.disabled && <div className="ssis-ed-prop-row">
              <span className="ssis-ed-prop-key">Disabled</span>
              <label className="ssis-ed-check">
                <input type="checkbox" checked={disabled} onChange={e => setDisabled(e.target.checked)} />
                <span>{disabled ? 'True' : 'False'}</span>
              </label>
            </div>}
            {generalMatches.delayValidation && <div className="ssis-ed-prop-row">
              <span className="ssis-ed-prop-key">DelayValidation</span>
              <label className="ssis-ed-check">
                <input type="checkbox" checked={delayValidation} onChange={e => setDelayValidation(e.target.checked)} />
                <span>{delayValidation ? 'True' : 'False'}</span>
              </label>
            </div>}
            {generalMatches.creationName && <div className="ssis-ed-prop-row">
              <span className="ssis-ed-prop-key">CreationName</span>
              <code className="ssis-ed-readonly-val">{executable.creationName}</code>
            </div>}
          </div>
        </div>}

        {filteredStandard.length > 0 && <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">Execution &amp; Transactions</div>
          <div className="ssis-ed-prop-list">
            {filteredStandard.map(spec => {
              const cur = attributes[spec.key] ?? ''
              const boolVal = spec.type === 'boolean' ? normalizeBooleanAttr(cur, spec.defaultValue) : ''
              const enumNorm = spec.type === 'enum' && spec.options ? normalizeEnumAttr(cur, spec.options) : undefined
              return <div key={spec.key} className="ssis-ed-prop-row">
                <span className="ssis-ed-prop-key" title={spec.description}>
                  <span>{spec.label}</span>
                  <button
                    type="button"
                    className={`ssis-ed-fx-btn${exprFor(spec.label) ? ' has-expr' : ''}`}
                    aria-label={`Edit ${spec.label} expression`}
                    title={`Edit ${spec.label} expression`}
                    onClick={() => { void openFx(spec.label) }}
                  >
                    <Icon name="ssis-expression" />
                  </button>
                </span>
                {spec.type === 'boolean' ? <select
                  className="ui-field"
                  aria-label={spec.label}
                  value={boolVal}
                  onChange={e => setAttr(spec.key, e.target.value)}
                >
                  <option value="False">False</option>
                  <option value="True">True</option>
                  {boolVal !== 'False' && boolVal !== 'True' && <option value={boolVal}>{boolVal}</option>}
                </select> : spec.type === 'enum' && spec.options && enumNorm ? <select
                  className="ui-field"
                  aria-label={spec.label}
                  value={enumNorm.value}
                  onChange={e => {
                    if (!e.target.value) removeAttr(spec.key)
                    else setAttr(spec.key, e.target.value)
                  }}
                >
                  <option value="">(Default: {spec.defaultValue})</option>
                  {spec.options.map(opt => {
                    const val = opt.split(' ')[0]!
                    return <option key={opt} value={val}>{opt}</option>
                  })}
                  {enumNorm.isCustom && <option value={enumNorm.value}>{enumNorm.value}</option>}
                </select> : <input
                  type="text"
                  inputMode={spec.type === 'number' ? 'numeric' : undefined}
                  className="ui-field ssis-ed-mono"
                  aria-label={spec.label}
                  placeholder={spec.defaultValue}
                  value={cur}
                  onChange={e => {
                    if (e.target.value === '') removeAttr(spec.key)
                    else setAttr(spec.key, e.target.value)
                  }}
                />}
              </div>
            })}
          </div>
        </div>}

        {showCustom && <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">Custom XML Attributes ({filteredCustom.length})</div>
          <div className="ssis-ed-prop-list">
            {filteredCustom.map(([key, val]) => <div key={key} className="ssis-ed-prop-row">
              <span className="ssis-ed-prop-key ssis-ed-mono">{key}</span>
              <div className="ssis-ed-inline-val">
                <input
                  type="text"
                  className="ui-field ssis-ed-mono"
                  aria-label={`Attribute ${key}`}
                  value={val}
                  onChange={e => setAttr(key, e.target.value)}
                />
                <button type="button" className="ui-button icon-button" aria-label={`Remove ${key}`} onClick={() => removeAttr(key)}>
                  <Icon name="trash" />
                </button>
              </div>
            </div>)}
            <div className="ssis-ed-inline-add">
              <input
                type="text"
                className="ui-field ssis-ed-mono"
                aria-label="New attribute name"
                data-ssis-non-dirty="true"
                placeholder="DTS:CustomAttr"
                value={newAttrKey}
                onChange={e => { setNewAttrKey(e.target.value); if (attrError) setAttrError('') }}
              />
              <input
                type="text"
                className="ui-field ssis-ed-mono"
                aria-label="New attribute value"
                data-ssis-non-dirty="true"
                placeholder="Value"
                value={newAttrVal}
                onChange={e => setNewAttrVal(e.target.value)}
              />
              <button type="button" className="ui-button" data-control-variant="secondary" onClick={addCustomAttribute}>
                <Icon name="add" />
                <span>Add</span>
              </button>
            </div>
            {attrError && <div className="ssis-ed-banner err" role="alert">
              <Icon name="error" />
              <span>{attrError}</span>
            </div>}
          </div>
        </div>}

        {showExpressions && <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">Property Expressions (&lt;DTS:PropertyExpression&gt;) ({filteredExpressions.length})</div>
          <div className="ssis-ed-prop-list">
            {filteredExpressions.map(pe => <div key={pe.name} className="ssis-ed-prop-row">
              <span className="ssis-ed-prop-key ssis-ed-mono">{pe.name}</span>
              <div className="ssis-ed-inline-val">
                <code className="ssis-ed-readonly-val">{pe.expression}</code>
                <button type="button" className="ssis-ed-fx-btn has-expr" aria-label={`Edit ${pe.name} expression`} title={`Edit ${pe.name} expression`} onClick={() => { void openFx(pe.name) }}>
                  <Icon name="ssis-expression" />
                </button>
                <button type="button" className="ui-button icon-button" aria-label={`Remove ${pe.name} expression`} onClick={() => setExprFor(pe.name, '')}>
                  <Icon name="trash" />
                </button>
              </div>
            </div>)}
            <div className="ssis-ed-inline-add">
              <input
                type="text"
                className="ui-field ssis-ed-mono"
                aria-label="Property name for expression override"
                data-ssis-non-dirty="true"
                placeholder="Property name (e.g. Description)"
                value={newExprProp}
                onChange={e => setNewExprProp(e.target.value)}
              />
              <button type="button" className="ui-button" data-control-variant="secondary" disabled={!newExprProp.trim()} onClick={() => {
                const target = newExprProp.trim()
                if (target) {
                  void openFx(target)
                  setNewExprProp('')
                }
              }}>
                <Icon name="ssis-expression" />
                <span>Add Expression…</span>
              </button>
            </div>
          </div>
        </div>}
      </div>
    </div>

    <div className="ssis-ed-footer">
      {!executable.isContainer && onOpenWinForms && <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        disabled={!!winFormsDisabledReason}
        title={winFormsDisabledReason ?? 'Open native Windows SSIS WinForms editor (IDtsTaskUI)'}
        onClick={onOpenWinForms}
      >
        <Icon name="ssis-host" />
        <span>Open Native SSIS Editor (WinForms)…</span>
      </button>}
      <div className="ssis-ed-spacer" />
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
      <button type="button" className="ui-button primary" onClick={handleSave}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
    </div>
  </div>
}

function GenericDataFlowGrid({
  component,
  onApply,
  onCancel,
  onDirtyChange
}: GenericDataFlowPropertyGridProps) {
  const [name, setName] = useState(component.name)
  const [description, setDescription] = useState(component.description ?? '')
  const [properties, setProperties] = useState<readonly SsisDataFlowPropertyDto[]>(component.properties ?? [])
  const [search, setSearch] = useState('')
  const [newPropName, setNewPropName] = useState('')
  const [newPropValue, setNewPropValue] = useState('')
  const [propError, setPropError] = useState('')

  const q = search.trim().toLowerCase()
  const filteredProps = useMemo(
    () => properties.filter(p =>
      !q
      || p.name.toLowerCase().includes(q)
      || (p.value ?? '').toLowerCase().includes(q)
      || (p.description ?? '').toLowerCase().includes(q)
    ),
    [properties, q]
  )

  const generalMatches = {
    name: !q || 'general name'.includes(q) || name.toLowerCase().includes(q),
    description: !q || 'general description'.includes(q) || description.toLowerCase().includes(q),
    componentClassId: !q || 'general component class componentclassid'.includes(q) || component.componentClassId.toLowerCase().includes(q)
  }
  const showGeneral = Object.values(generalMatches).some(Boolean)

  const updateProp = (propName: string, value: string) => {
    onDirtyChange?.(true)
    setProperties(prev => prev.map(p => (p.name === propName && !p.isSensitive && !p.isReadOnly) ? { ...p, value } : p))
  }

  const addProp = () => {
    const clean = newPropName.trim()
    if (!clean) {
      setPropError('Property name is required.')
      return
    }
    if (properties.some(p => p.name.toLowerCase() === clean.toLowerCase())) {
      setPropError(`Property '${clean}' already exists on this component.`)
      return
    }
    setPropError('')
    onDirtyChange?.(true)
    setProperties(prev => [...prev, { name: clean, value: newPropValue, dataType: 'System.String' }])
    setNewPropName('')
    setNewPropValue('')
  }

  const handleSave = () => {
    const sqlProp = properties.find(p => p.name.toLowerCase() === 'sqlcommand')
    const rowsetProp = properties.find(p => p.name.toLowerCase() === 'openrowset')
    const nextSqlCommand = sqlProp ? (sqlProp.value?.trim() || undefined) : component.sqlCommand
    const nextOpenRowset = rowsetProp ? (rowsetProp.value?.trim() || undefined) : component.openRowset
    onApply({
      ...component,
      name: name.trim() || component.name,
      ...(description ? { description } : { description: undefined }),
      sqlCommand: nextSqlCommand,
      openRowset: nextOpenRowset,
      properties
    })
  }

  return <div className="ssis-ed-shell">
    <div className="ssis-ed-search-bar">
      <Icon name="search" />
      <input
        type="search"
        className="ui-field ssis-ed-search-input"
        aria-label="Filter component properties"
        placeholder="Search component properties…"
        value={search}
        onChange={event => setSearch(event.target.value)}
      />
      <span className="ssis-pill neutral">{component.componentClassId}</span>
    </div>

    <div className="ssis-ed-body">
      <div className="ssis-ed-stack">
        {showGeneral && <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">General</div>
          <div className="ssis-ed-prop-list">
            {generalMatches.name && <div className="ssis-ed-prop-row">
              <span className="ssis-ed-prop-key">Name</span>
              <input type="text" className="ui-field" aria-label="Component Name" maxLength={260} value={name} onChange={e => setName(e.target.value)} />
            </div>}
            {generalMatches.description && <div className="ssis-ed-prop-row">
              <span className="ssis-ed-prop-key">Description</span>
              <input type="text" className="ui-field" aria-label="Component Description" maxLength={4096} value={description} onChange={e => setDescription(e.target.value)} />
            </div>}
            {generalMatches.componentClassId && <div className="ssis-ed-prop-row">
              <span className="ssis-ed-prop-key">Component Class</span>
              <code className="ssis-ed-readonly-val">{component.componentClassId}</code>
            </div>}
          </div>
        </div>}

        <div className="ssis-ed-card">
          <div className="ssis-ed-card-title">Component Properties ({filteredProps.length})</div>
          <div className="ssis-ed-prop-list">
            {filteredProps.length === 0 && <div className="ssis-ed-empty-cell">No matching component properties.</div>}
            {filteredProps.map(prop => <div key={prop.name} className="ssis-ed-prop-row">
              <span className="ssis-ed-prop-key ssis-ed-mono" title={prop.description || prop.dataType}>{prop.name}</span>
              {prop.isSensitive ? <span className="ssis-pill warn">
                <Icon name="lock" />
                <span>Sensitive (preserved in backend)</span>
              </span> : prop.isReadOnly ? <span className="ssis-pill neutral">Structured XML (preserved)</span>
                : <input
                  type="text"
                  className="ui-field ssis-ed-mono"
                  aria-label={`Property ${prop.name}`}
                  value={prop.value ?? ''}
                  onChange={e => updateProp(prop.name, e.target.value)}
                />}
            </div>)}
            <div className="ssis-ed-inline-add">
              <input
                type="text"
                className="ui-field ssis-ed-mono"
                aria-label="New component property name"
                data-ssis-non-dirty="true"
                placeholder="PropertyName"
                value={newPropName}
                onChange={e => { setNewPropName(e.target.value); if (propError) setPropError('') }}
              />
              <input
                type="text"
                className="ui-field ssis-ed-mono"
                aria-label="New component property value"
                data-ssis-non-dirty="true"
                placeholder="Value"
                value={newPropValue}
                onChange={e => setNewPropValue(e.target.value)}
              />
              <button type="button" className="ui-button" data-control-variant="secondary" onClick={addProp}>
                <Icon name="add" />
                <span>Add</span>
              </button>
            </div>
            {propError && <div className="ssis-ed-banner err" role="alert">
              <Icon name="error" />
              <span>{propError}</span>
            </div>}
          </div>
        </div>
      </div>
    </div>

    <div className="ssis-ed-footer">
      <div className="ssis-ed-spacer" />
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
      <button type="button" className="ui-button primary" onClick={handleSave}>
        <Icon name="check" />
        <span>Apply Changes</span>
      </button>
    </div>
  </div>
}
