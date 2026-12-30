// Shared controlled SSIS Property Grid for the docked Properties pane and SsisEditorModal.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { flushSync } from 'react-dom'
import {
  MULTI_VALUE_PLACEHOLDER,
  canResetProperty,
  countPropertyBadges,
  filterPropertyDescriptors,
  groupAndSortPropertyDescriptors,
  hasActiveExpression,
  isPropertyModified,
  parseStrictInt,
  type SsisPropertyDescriptor,
  type SsisPropertyFilterMode,
  type SsisPropertyGroup,
  type SsisPropertySortMode
} from '../../../../shared/ssis-studio/properties'
import Icon from '../../Icon'
import SearchField from '../../kit/SearchField'
import Segmented from '../../kit/Segmented'
import type { SsisPropertyGridProps } from './grid-types'
import './ssis-properties.css'

/** A longer name does not fit the usual name column. */
const longNameChars = 26

// Keep the category keys used for sorting, filtering and collapse state separate from their headings.
const categoryHeadings: Partial<Record<SsisPropertyGroup['category'], string>> = {
  'Build & Target': 'Build & target',
  'Task Properties': 'Task properties',
  'Component Properties': 'Component properties',
  'Input & Output Properties': 'Input & output properties',
  'Custom Attributes': 'Custom attributes',
  'Custom Project Properties': 'Custom project properties'
}

export default function SsisPropertyGrid({
  descriptors,
  targetKey,
  ariaLabel = 'Properties',
  readOnly = false,
  onChange: applyValue,
  checkValue,
  refuseEdit,
  onTypedLost,
  asked,
  onEditExpression,
  onAddCustom,
  onRemoveCustom,
  addCustomLabel,
  variant = 'pane',
  onFocusDescriptor
}: SsisPropertyGridProps) {
  const [sortMode, setSortMode] = useState<SsisPropertySortMode>('categorized')
  const filterId = useId()
  const [filterMode, setFilterMode] = useState<SsisPropertyFilterMode>('all')
  const [query, setQuery] = useState('')
  const [collapsedCategories, setCollapsedCategories] = useState<ReadonlySet<string>>(() => new Set())
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const [descCollapsed, setDescCollapsed] = useState(false)
  const [newCustomKey, setNewCustomKey] = useState('')
  const [newCustomValue, setNewCustomValue] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  // The last value that is not taken, until the next one is or the property gets another value elsewhere, such as in the task's editor.
  const [refused, setRefused] = useState<{ readonly id: string; readonly text: string; readonly kept?: string; /** The value that is there cannot stay. */ readonly asked?: boolean } | null>(null)
  const refusedDescriptor = refused ? descriptors.find(item => item.id === refused.id) : undefined
  const problem = refused && refused.kept === refusedDescriptor?.value ? refused : null
  const setProblem = (next: { readonly id: string; readonly text: string; readonly asked?: boolean } | null) => setRefused(next && { ...next, kept: descriptors.find(item => item.id === next.id)?.value })
  const problemId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const [shownRequest, setShownRequest] = useState(asked)
  if (asked !== shownRequest) {
    setShownRequest(asked)
    if (asked) {
      setProblem({ ...asked, asked: true })
      setQuery('')
      setFilterMode('all')
      setCollapsedCategories(new Set())
    } else setRefused(last => last?.asked ? null : last)
  }
  useEffect(() => {
    if (asked) rootRef.current?.querySelector<HTMLElement>(`[data-descriptor-id="${CSS.escape(asked.id)}"] .ssis-props-val :is(input, select, textarea)`)?.focus()
  }, [asked])

  const prevTargetKeyRef = useRef(targetKey)
  const onFocusDescriptorRef = useRef(onFocusDescriptor)
  onFocusDescriptorRef.current = onFocusDescriptor

  useEffect(() => {
    if (prevTargetKeyRef.current === targetKey) return
    prevTargetKeyRef.current = targetKey
    setFocusedId(null)
    setNewCustomKey('')
    setNewCustomValue('')
    setAddError(null)
    setRefused(null)
    onFocusDescriptorRef.current?.(null)
  }, [targetKey])

  const badges = useMemo(() => countPropertyBadges(descriptors), [descriptors])
  const filtered = useMemo(
    () => filterPropertyDescriptors(descriptors, { query, filter: filterMode }),
    [descriptors, query, filterMode]
  )
  const groups = useMemo(
    () => groupAndSortPropertyDescriptors(filtered, { sort: sortMode }),
    [filtered, sortMode]
  )

  const focusedDescriptor = useMemo(
    () => (focusedId ? descriptors.find(d => d.id === focusedId) ?? null : null),
    [descriptors, focusedId]
  )

  const isProjectCustom = useMemo(
    () => descriptors.some(d => d.category === 'Custom Project Properties')
      || Boolean(addCustomLabel && addCustomLabel.toLowerCase().includes('property')),
    [descriptors, addCustomLabel]
  )
  const customCategoryName = isProjectCustom ? 'Custom Project Properties' : 'Custom Attributes'
  // Counted over all rows, so filtering moves nothing.
  const longNames = useMemo(() => descriptors.some(d => !d.isCustom && d.label.length > longNameChars), [descriptors])
  const canAddCustom = Boolean(addCustomLabel && onAddCustom && !readOnly)
  const trimmedQuery = query.trim().toLowerCase()
  const showEmptyCustomCategory = Boolean(addCustomLabel && onAddCustom)
    && sortMode === 'categorized'
    && filterMode === 'all'
    && !groups.some(g => g.category === customCategoryName)
    && (!trimmedQuery || customCategoryName.toLowerCase().includes(trimmedQuery))
  const showFlatCustomForm = Boolean(addCustomLabel && onAddCustom)
    && sortMode === 'alphabetical'
    && filterMode === 'all'
    && !trimmedQuery

  const handleFocusRow = (descriptor: SsisPropertyDescriptor) => {
    if (focusedId !== descriptor.id) {
      setFocusedId(descriptor.id)
    }
    onFocusDescriptor?.(descriptor)
  }

  const check = (descriptorId: string, nextValue: string | undefined): boolean => {
    const text = checkValue?.(descriptorId, nextValue) ?? null
    setProblem(text === null ? null : { id: descriptorId, text })
    return text === null
  }
  const onChange = (descriptorId: string, nextValue: string | undefined, typed = false): boolean | Promise<unknown> => {
    if (!check(descriptorId, nextValue)) return false
    const later = refuseEdit?.(typed)
    if (later) return later
    applyValue(descriptorId, nextValue)
    return true
  }
  const editExpression = async (descriptor: SsisPropertyDescriptor) => {
    const text = await onEditExpression?.(descriptor)
    if (text !== undefined) setProblem(text === null ? null : { id: descriptor.id, text })
  }
  const problemLabel = refusedDescriptor?.label
  const descShown = !descCollapsed || problem !== null

  const toggleCategory = (category: string) => {
    setCollapsedCategories(prev => {
      const next = new Set(prev)
      if (next.has(category)) next.delete(category)
      else next.add(category)
      return next
    })
  }

  const handleAddCustom = () => {
    if (!onAddCustom || readOnly || refuseEdit?.()) return
    const error = onAddCustom(newCustomKey, newCustomValue)
    if (error) {
      setAddError(error)
      return
    }
    setNewCustomKey('')
    setNewCustomValue('')
    setAddError(null)
  }

  const renderAddCustomForm = () => {
    if (!addCustomLabel || !onAddCustom) return null
    return <div className="ssis-props-add-form">
      <div className="ssis-props-add-row">
        <input
          type="text"
          className="ssis-props-add-input"
          aria-label={isProjectCustom ? 'New Property Name' : 'New Attribute Name'}
          data-ssis-non-dirty="true"
          placeholder={isProjectCustom ? 'PropertyName' : 'DTS:CustomAttr'}
          disabled={readOnly}
          value={newCustomKey}
          onChange={event => {
            setNewCustomKey(event.target.value)
            if (addError) setAddError(null)
          }}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              handleAddCustom()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setNewCustomKey('')
              setNewCustomValue('')
              setAddError(null)
            }
          }}
        />
        <input
          type="text"
          className="ssis-props-add-input"
          aria-label={isProjectCustom ? 'New Property Value' : 'New Attribute Value'}
          data-ssis-non-dirty="true"
          placeholder="Value"
          disabled={readOnly}
          value={newCustomValue}
          onChange={event => {
            setNewCustomValue(event.target.value)
            if (addError) setAddError(null)
          }}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              handleAddCustom()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setNewCustomKey('')
              setNewCustomValue('')
              setAddError(null)
            }
          }}
        />
        <button
          type="button"
          className="ui-button ssis-props-add-btn"
          data-control-variant="secondary"
          disabled={!canAddCustom}
          onClick={handleAddCustom}
        >
          <Icon name="add" />
          <span>{addCustomLabel}</span>
        </button>
      </div>
      <div className="ssis-props-add-error" role={addError ? 'alert' : undefined}>
        {addError ? <>
          <Icon name="error" />
          <span>{addError}</span>
        </> : null}
      </div>
    </div>
  }

  const renderRow = (descriptor: SsisPropertyDescriptor) => {
    const modified = isPropertyModified(descriptor)
    const exprActive = hasActiveExpression(descriptor)
    const focused = focusedId === descriptor.id
    const showRemove = Boolean(descriptor.isCustom && onRemoveCustom && !readOnly)
    const showReset = !showRemove && !readOnly && canResetProperty(descriptor)

    return <div
      key={descriptor.id}
      className={`ssis-props-row${modified ? ' is-modified' : ''}${focused ? ' is-focused' : ''}${descriptor.isCustom ? ' is-custom' : ''}`}
      data-descriptor-id={descriptor.id}
      onMouseDown={() => handleFocusRow(descriptor)}
      onFocusCapture={() => handleFocusRow(descriptor)}
    >
      <div className="ssis-props-row-main">
        <div className="ssis-props-key">
          {modified && <span className="ssis-props-mod-dot" aria-hidden="true" />}
          <span className="ssis-props-label" title={descriptor.label}>{descriptor.label}</span>
          {descriptor.badge && <span className="ssis-props-badge">{descriptor.badge}</span>}
          {descriptor.warning && <span className="ssis-props-warn-icon" title={descriptor.warning}>
            <Icon name="warning" />
          </span>}
          {(descriptor.supportsExpression || descriptor.expressionEditor) && onEditExpression && <button
            type="button"
            className={`ssis-props-fx-btn${exprActive || descriptor.expressionMixed || (descriptor.expressionEditor && descriptor.value.trim().length > 0) ? ' has-expr' : ''}`}
            aria-label={`Edit Expression for ${descriptor.label}`}
            title={exprActive ? `Edit Expression: ${descriptor.expression}` : `Edit Expression for ${descriptor.label}`}
            disabled={readOnly}
            onClick={() => { void editExpression(descriptor) }}
          >
            fx
          </button>}
        </div>

        <div className="ssis-props-val">
          <PropertyValueEditor
            descriptor={descriptor}
            targetKey={targetKey}
            gridReadOnly={readOnly}
            exprActive={exprActive}
            problemId={problem?.id === descriptor.id ? problemId : undefined}
            valueRefused={problem?.id === descriptor.id && problem.asked}
            onCheck={check}
            onCommit={(id, value) => onChange(id, value, true)}
            onChange={onChange}
            onTypedLost={onTypedLost}
          />
          {showReset && <button
            type="button"
            className="ssis-props-action-btn"
            aria-label={`Reset ${descriptor.label}`}
            title={`Reset ${descriptor.label} to default`}
            onClick={() => onChange(descriptor.id, undefined)}
          >
            <Icon name="discard" />
          </button>}
          {showRemove && <button
            type="button"
            className="ssis-props-action-btn"
            aria-label={`Remove ${descriptor.label}`}
            title={`Remove ${descriptor.label}`}
            onClick={() => { if (!refuseEdit?.()) onRemoveCustom?.(descriptor) }}
          >
            <Icon name="trash" />
          </button>}
        </div>
      </div>

      {exprActive && <button
        type="button"
        className="ssis-props-fx-strip"
        disabled={readOnly || !onEditExpression}
        title={`Edit Expression for ${descriptor.label}`}
        onClick={() => { void editExpression(descriptor) }}
      >
        <code className="ssis-props-fx-strip-code">{`fx = ${descriptor.expression}`}</code>
      </button>}
    </div>
  }

  return <div ref={rootRef} className={`ssis-props-root is-${variant}${longNames ? ' has-long-names' : ''}`} aria-label={ariaLabel}>
    <div className="ssis-props-toolbar">
      <div className="ssis-props-sort-group" role="group" aria-label="Sort properties">
        <button
          type="button"
          className={`ssis-props-sort-btn${sortMode === 'categorized' ? ' is-active' : ''}`}
          aria-label="Categorized"
          aria-pressed={sortMode === 'categorized'}
          title="Categorized"
          onClick={() => setSortMode('categorized')}
        >
          <Icon name="list-tree" />
        </button>
        <button
          type="button"
          className={`ssis-props-sort-btn${sortMode === 'alphabetical' ? ' is-active' : ''}`}
          aria-label="Alphabetical"
          aria-pressed={sortMode === 'alphabetical'}
          title="Alphabetical"
          onClick={() => setSortMode('alphabetical')}
        >
          <Icon name="list-flat" />
        </button>
      </div>

      <SearchField className="ssis-props-search" label="Filter Properties" placeholder="Filter properties" value={query} onChange={setQuery} data-ssis-non-dirty="true" />

      <Segmented id={filterId} label="Filter Properties" value={filterMode} onChange={next => setFilterMode(next as SsisPropertyFilterMode)} segments={[
        { value: 'all', label: `All ${badges.total}` },
        { value: 'modified', label: `Modified ${badges.modified}` },
        { value: 'fx', label: `fx ${badges.fx}`, name: `Expressions (${badges.fx})`, title: 'Show properties with expressions' }
      ]} />
    </div>

    <div className="ssis-props-scroll">
      {groups.length === 0 && !showEmptyCustomCategory && !showFlatCustomForm && (
        <div className="ssis-props-empty">
          {descriptors.length === 0 ? 'No properties available.' : 'No matching properties.'}
        </div>
      )}

      {sortMode === 'alphabetical' ? (
        <>
          {groups.flatMap(g => g.items).map(renderRow)}
          {showFlatCustomForm && renderAddCustomForm()}
        </>
      ) : (
        <>
          {groups.map(group => {
            const collapsed = collapsedCategories.has(group.category)
            const isCustomGroup = group.category === customCategoryName
            return <section key={group.category} className="ssis-props-category">
              <button
                type="button"
                className="ssis-props-cat-hdr"
                aria-expanded={!collapsed}
                onClick={() => toggleCategory(group.category)}
              >
                <span className="ssis-props-cat-chevron">
                  <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} />
                </span>
                <span className="ssis-props-cat-title">{categoryHeadings[group.category] ?? group.category}</span>
                <span className="ssis-props-cat-count">{group.items.length}</span>
              </button>
              {!collapsed && <>
                {group.items.map(renderRow)}
                {isCustomGroup && renderAddCustomForm()}
              </>}
            </section>
          })}

          {showEmptyCustomCategory && (() => {
            const collapsed = collapsedCategories.has(customCategoryName)
            return <section className="ssis-props-category">
              <button
                type="button"
                className="ssis-props-cat-hdr"
                aria-expanded={!collapsed}
                onClick={() => toggleCategory(customCategoryName)}
              >
                <span className="ssis-props-cat-chevron">
                  <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} />
                </span>
                <span className="ssis-props-cat-title">{categoryHeadings[customCategoryName] ?? customCategoryName}</span>
                <span className="ssis-props-cat-count">0</span>
              </button>
              {!collapsed && renderAddCustomForm()}
            </section>
          })()}
        </>
      )}
    </div>

    <section className="ssis-props-desc" aria-label="Property description">
      <div className="ssis-props-desc-header">
        <button
          type="button"
          className="ssis-props-desc-toggle"
          aria-expanded={descShown}
          onClick={() => { setDescCollapsed(descShown); setProblem(null) }}
        >
          <Icon name={descShown ? 'chevron-down' : 'chevron-right'} />
          <span className="ssis-props-desc-toggle-label">
            {focusedDescriptor ? focusedDescriptor.label : 'Property description'}
          </span>
        </button>
        {focusedDescriptor && <code className="ssis-props-desc-xml" title={focusedDescriptor.xmlKey}>
          {focusedDescriptor.xmlKey}
        </code>}
        {focusedDescriptor && focusedDescriptor.defaultValue !== undefined && (
          <span className="ssis-props-desc-default">
            {`Default: ${focusedDescriptor.defaultValue === '' ? '(empty)' : focusedDescriptor.defaultValue}`}
          </span>
        )}
      </div>

      {descShown && <div className="ssis-props-desc-body">
        {problem && <p id={problemId} className="ssis-props-desc-warn is-error" role="alert">
          <Icon name="error" />
          <span>{problemLabel && !problem.text.startsWith(`${problemLabel} `) ? `${problemLabel}: ${problem.text}` : problem.text}</span>
        </p>}
        {focusedDescriptor ? <>
          <p className="ssis-props-desc-text">{focusedDescriptor.description}</p>
          {focusedDescriptor.warning && <p className="ssis-props-desc-warn">
            <Icon name="warning" />
            <span>{focusedDescriptor.warning}</span>
          </p>}
        </> : (
          <p className="ssis-props-desc-empty">Select a property to inspect its XML key, default value, and description.</p>
        )}
      </div>}
    </section>
  </div>
}

const unixLines = (text: string) => text.replace(/\r\n?/g, '\n')

interface PropertyValueEditorProps {
  readonly descriptor: SsisPropertyDescriptor
  readonly targetKey: string
  readonly gridReadOnly: boolean
  readonly exprActive: boolean
  /** The message about this property's last value, when that is not taken. */
  readonly problemId?: string
  /** The message is about the value the property has, not about one that was typed and given up. */
  readonly valueRefused?: boolean
  readonly onCheck: (descriptorId: string, nextValue: string | undefined) => boolean
  readonly onChange: (descriptorId: string, nextValue: string | undefined) => void
  /** Whether the typed value was taken, or when to try again: its field keeps it until then. */
  readonly onCommit: (descriptorId: string, nextValue: string) => boolean | Promise<unknown>
  readonly onTypedLost?: (descriptor: SsisPropertyDescriptor) => void
}

function PropertyValueEditor({
  descriptor,
  targetKey,
  gridReadOnly,
  exprActive,
  problemId,
  valueRefused,
  onCheck,
  onChange,
  onCommit,
  onTypedLost
}: PropertyValueEditorProps) {
  const locked = Boolean(gridReadOnly || descriptor.readOnly || exprActive)
  const committedText = descriptor.isMixed ? '' : descriptor.value
  const [draft, setDraft] = useState(committedText)
  const [edited, setEdited] = useState(false)
  const [secretDraft, setSecretDraft] = useState('')
  // Typed text that is committed once it can be. Typing on, or Escape, takes that back.
  const heldRef = useRef<{ readonly text: string; lost(): void } | null>(null)
  const [due, setDue] = useState<object | null>(null)
  const commitRef = useRef(() => {})
  const holdUntil = (free: Promise<unknown>, text: string) => {
    const held = heldRef.current = { text, lost: () => onTypedLost?.(descriptor) }
    // Drawn at once, so that a save that waits as well comes after the commit.
    void free.then(() => { if (heldRef.current === held) flushSync(() => setDue(held)) })
  }
  const loseHeld = (shown?: string) => {
    const held = heldRef.current
    heldRef.current = null
    if (held && held.text !== shown) held.lost()
  }

  useEffect(() => {
    loseHeld(committedText)
    setDraft(committedText)
    setEdited(false)
  }, [committedText, targetKey, descriptor.id])

  useEffect(() => {
    setSecretDraft('')
  }, [targetKey, descriptor.id])

  // In an effect, so with the property and the object as they are after the wait.
  useEffect(() => {
    if (!due || heldRef.current !== due) return
    if (locked) {
      loseHeld()
      setDraft(committedText)
      setEdited(false)
      setSecretDraft('')
      return
    }
    heldRef.current = null
    commitRef.current()
  }, [due])

  useEffect(() => () => loseHeld(), [])

  if (descriptor.type === 'readonly') {
    const display = descriptor.isMixed ? MULTI_VALUE_PLACEHOLDER : descriptor.value
    return <span className="ssis-props-readonly" tabIndex={0} aria-label={descriptor.label} title={display}>
      {display}
    </span>
  }

  if (descriptor.type === 'secret') {
    const secretLocked = Boolean(gridReadOnly || descriptor.readOnly || exprActive)
    const commitSecret = () => {
      if (secretLocked || !secretDraft) return
      const taken = onCommit(descriptor.id, secretDraft)
      if (typeof taken === 'boolean') setSecretDraft('')
      else holdUntil(taken, secretDraft)
    }
    commitRef.current = commitSecret
    return <input
      type="password"
      className="ssis-props-input"
      aria-label={descriptor.label}
      autoComplete="new-password"
      placeholder={descriptor.hasSecret ? '(Set)' : '(Not set)'}
      disabled={secretLocked}
      value={secretDraft}
      onChange={event => { heldRef.current = null; setSecretDraft(event.target.value) }}
      onBlur={commitSecret}
      onKeyDown={event => {
        if (event.key === 'Enter') {
          event.preventDefault()
          commitSecret()
        } else if (event.key === 'Escape' && secretDraft.length > 0) {
          event.preventDefault()
          event.stopPropagation()
          heldRef.current = null
          setSecretDraft('')
        }
      }}
    />
  }

  if (descriptor.type === 'boolean') {
    const val = descriptor.isMixed ? '' : (descriptor.value === 'True' ? 'True' : 'False')
    return <select
      className="ssis-props-select"
      aria-label={descriptor.label}
      disabled={locked}
      value={val}
      onChange={event => {
        if (locked || !event.target.value) return
        onChange(descriptor.id, event.target.value)
      }}
    >
      {descriptor.isMixed && <option value="" disabled>{MULTI_VALUE_PLACEHOLDER}</option>}
      <option value="False">False</option>
      <option value="True">True</option>
    </select>
  }

  if (descriptor.type === 'enum') {
    const options = descriptor.options ?? []
    const current = descriptor.isMixed ? '' : descriptor.value
    const selected = options.find(opt => opt.value === current)
    return <select
      className="ssis-props-select"
      aria-label={descriptor.label}
      title={selected?.label}
      disabled={locked}
      value={current}
      onChange={event => {
        if (locked) return
        onChange(descriptor.id, event.target.value)
      }}
    >
      {descriptor.isMixed && <option value="" disabled>{MULTI_VALUE_PLACEHOLDER}</option>}
      {options.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
      {current && !selected && <option value={current}>{current}</option>}
    </select>
  }

  if (descriptor.type === 'number') {
    const liveInvalid = edited && parseStrictInt(draft, descriptor.min, descriptor.max) === null
    const commitNumber = () => {
      if (locked || !edited) return
      const parsed = parseStrictInt(draft, descriptor.min, descriptor.max)
      if (parsed === null) {
        setDraft(committedText)
        setEdited(false)
        return
      }
      const canonical = String(parsed)
      const taken = (!descriptor.isMixed && canonical === descriptor.value) || onCommit(descriptor.id, canonical)
      if (typeof taken !== 'boolean') return holdUntil(taken, canonical)
      setEdited(false)
      setDraft(canonical)
    }
    commitRef.current = commitNumber
    return <input
      type="text"
      inputMode="numeric"
      className="ssis-props-input ssis-props-mono"
      aria-label={descriptor.label}
      aria-invalid={liveInvalid ? 'true' : undefined}
      placeholder={descriptor.isMixed ? MULTI_VALUE_PLACEHOLDER : undefined}
      readOnly={locked}
      value={draft}
      onChange={event => {
        if (locked) return
        heldRef.current = null
        setDraft(event.target.value)
        setEdited(true)
      }}
      onBlur={commitNumber}
      onKeyDown={event => {
        if (event.key === 'Enter') {
          event.preventDefault()
          commitNumber()
        } else if (event.key === 'Escape') {
          const hadEdits = edited
          heldRef.current = null
          setDraft(committedText)
          setEdited(false)
          if (hadEdits) {
            event.preventDefault()
            event.stopPropagation()
          }
        }
      }}
    />
  }

  // A one-line field drops the line breaks of its value. A text area reads every line break as \n; the value keeps its own kind.
  const multiline = Boolean(descriptor.multiline || /[\r\n]/.test(committedText))
  const valueOf = (text: string) => multiline && !/(?:^|[^\r])\n/.test(descriptor.value) ? unixLines(text).replaceAll('\n', '\r\n') : text
  const editString = (text: string) => {
    if (locked) return
    heldRef.current = null
    setDraft(text)
    setEdited(true)
    onCheck(descriptor.id, valueOf(text))
  }
  const commitString = () => {
    if (locked || !edited) return
    const same = !descriptor.isMixed && draft === (multiline ? unixLines(descriptor.value) : descriptor.value)
    const taken = same || onCommit(descriptor.id, valueOf(draft))
    if (typeof taken !== 'boolean') return holdUntil(taken, valueOf(draft))
    setEdited(false)
    if (!taken) setDraft(committedText)
  }
  commitRef.current = commitString
  const revertOnEscape = (event: KeyboardEvent) => {
    const hadEdits = edited
    heldRef.current = null
    setDraft(committedText)
    setEdited(false)
    if (hadEdits) {
      onCheck(descriptor.id, descriptor.value)
      event.preventDefault()
      event.stopPropagation()
    }
  }
  // A tooltip over text being typed would cover it.
  const text = { title: edited ? undefined : committedText || undefined, spellCheck: false }
  const shown = multiline ? unixLines(draft) : draft
  const invalid = { 'aria-invalid': problemId && (edited || valueRefused) ? true : undefined, 'aria-describedby': problemId }

  // One line high until it has the focus, then it lies over the rows below, so nothing moves.
  if (multiline) return <>
    {/* A text area at rest would show its first line alone, as if that were all. */}
    {shown.includes('\n') && <span className="ssis-props-lines" aria-hidden="true">{shown}</span>}
    <textarea
      className="ssis-props-input ssis-props-textarea"
      aria-label={descriptor.label}
      placeholder={descriptor.isMixed ? MULTI_VALUE_PLACEHOLDER : undefined}
      readOnly={locked}
      rows={1}
      value={shown}
      onFocus={event => event.currentTarget.scrollIntoView?.({ block: 'nearest' })}
      {...text}
      {...invalid}
      onChange={event => editString(event.target.value)}
      onBlur={event => {
        event.currentTarget.scrollTop = 0
        commitString()
      }}
      onKeyDown={event => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault()
          commitString()
        } else if (event.key === 'Escape') revertOnEscape(event)
      }}
    />
  </>

  return <input
    type="text"
    className={`ssis-props-input${descriptor.isCustom ? ' ssis-props-mono' : ''}`}
    aria-label={descriptor.label}
    placeholder={descriptor.isMixed ? MULTI_VALUE_PLACEHOLDER : undefined}
    readOnly={locked}
    value={shown}
    {...text}
    {...invalid}
    onChange={event => editString(event.target.value)}
    onBlur={commitString}
    onKeyDown={event => {
      if (event.key === 'Enter') {
        event.preventDefault()
        commitString()
      } else if (event.key === 'Escape') revertOnEscape(event)
    }}
  />
}
