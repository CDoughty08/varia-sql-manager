import { createContext, useCallback, useContext, useEffect, useMemo, useState, type FocusEvent, type ReactNode } from 'react'
import Icon from '../Icon'

/** The parts of a field besides its control: what it does, why it is greyed, and what is wrong with its value. */
export interface FieldText { readonly description?: string; readonly note?: string; readonly error?: string }

/**
 * The ARIA a field's control carries: whether it changed, its description and its note as its description, and its error
 * as its error message. The Changed mark and the description stay in the DOM while they are hidden, so they are read
 * whether or not they show.
 */
export function fieldAria(id: string, { description, note, error, changed }: FieldText & { readonly changed?: boolean }): { 'aria-describedby'?: string; 'aria-invalid'?: true; 'aria-errormessage'?: string } {
  const described = [changed && `${id}-changed`, description && `${id}-description`, note && `${id}-note`].filter(Boolean).join(' ')
  return { ...described ? { 'aria-describedby': described } : {}, ...error ? { 'aria-invalid': true, 'aria-errormessage': `${id}-error` } : {} }
}

/** A field's description as the document's hint strip shows it. */
export interface FieldHint { readonly id: string; readonly label: string; readonly description: string }
type HintSource = 'hovered' | 'focused'
/** The hovered and the focused field's hints, and which of them came last. */
export interface Hints { readonly hovered?: FieldHint; readonly focused?: FieldHint; readonly last?: HintSource }
type HintSetter = (source: HintSource, id: string, hint: FieldHint | undefined) => void
type HintClear = (source?: HintSource) => void
const HintSetterContext = createContext<HintSetter | undefined>(undefined)
const HintContext = createContext<FieldHint | undefined>(undefined)
const HintClearContext = createContext<HintClear | undefined>(undefined)

/** The hint state after a field is entered (`hint`) or left (undefined): leaving clears only that field's own hint. */
export function nextHints(current: Hints, source: HintSource, id: string, hint: FieldHint | undefined): Hints {
  if (!hint) return current[source]?.id === id ? { ...current, [source]: undefined } : current
  return current[source] === hint && current.last === source ? current : { ...current, [source]: hint, last: source }
}
/**
 * The hint the strip shows: the one that came last (a row the pointer entered, or a control that took focus), else the
 * other, so a pointer resting on a row never hides the description of the control the keyboard moved to.
 */
export function shownHint({ hovered, focused, last }: Hints): FieldHint | undefined {
  return last === 'focused' ? focused ?? hovered : hovered ?? focused
}

/** Clears hovered, focused, or both hints inside the enclosing `FieldHints` provider (for example on pointer leave or tab change). */
export function useClearFieldHints(): HintClear | undefined {
  return useContext(HintClearContext)
}

/**
 * Holds which field's description the hint strip shows (shownHint). The fields only set it (a context that never
 * changes), so hovering re-renders the strip and nothing else. Passing `resetKey` (such as an active tab id) clears
 * stale hover/focus hints immediately whenever it changes.
 */
export function FieldHints({ children, resetKey }: { readonly children: ReactNode; readonly resetKey?: string | number }) {
  const [hints, setHints] = useState<Hints>({})
  const set = useCallback<HintSetter>((source, id, hint) => setHints(current => nextHints(current, source, id, hint)), [])
  const clear = useCallback<HintClear>(source => setHints(current => {
    if (source === 'hovered') return current.hovered ? { ...current, hovered: undefined } : current
    if (source === 'focused') return current.focused ? { ...current, focused: undefined } : current
    return current.hovered || current.focused ? {} : current
  }), [])
  useEffect(() => {
    setHints(current => {
      if (!current.hovered && !current.focused) return current
      // Always clear hovered on tab/section change; preserve focused only if the browser's activeElement still sits inside that field (e.g. scroll-spy updating the active section while focusing a control at a section boundary).
      const activeField = typeof document !== 'undefined' ? document.activeElement?.closest<HTMLElement>('[data-field]')?.dataset.field : undefined
      const keepFocused = current.focused !== undefined && activeField === current.focused.id
      if (!keepFocused) return {}
      return current.hovered ? { focused: current.focused, last: 'focused' } : current
    })
  }, [resetKey])
  return <HintSetterContext.Provider value={set}><HintClearContext.Provider value={clear}><HintContext.Provider value={shownHint(hints)}>{children}</HintContext.Provider></HintClearContext.Provider></HintSetterContext.Provider>
}

/**
 * The strip that shows the hovered or focused field's whole description. Its place is its own, between the document's
 * content and the Script drawer, and as tall whether or not it has something to say: showing a description never moves a
 * row under the pointer and never covers the field it describes. A page or tab without a described field has no strip. Screen
 * readers have each description as its control's description already, so the strip is hidden from them.
 */
export function FieldHintStrip(props: { readonly hint?: FieldHint }) {
  const shown = useContext(HintContext), hint = props.hint ?? shown
  return <div className="field-hint-dock" aria-hidden="true">
    <div className="field-hint" data-field={hint?.id}>{hint && <><span className="field-hint-label">{hint.label}</span> {hint.description}</>}</div>
  </div>
}

interface Props extends FieldText {
  /** The control's id; the label points at it, and the texts take ids from it. */
  readonly id: string
  readonly label: string
  /** Bold label and a "Changed" mark: the value differs from what was read. */
  readonly changed?: boolean
  /** A control that a `<label for>` cannot name (a radio group) takes `${id}-label` as its aria-labelledby instead. */
  readonly labelFor?: boolean
  /** The focus left the row (not when only its window lost it): a new object then says that the field is still empty. */
  readonly onLeave?: () => void
  /** The error the row may come to show when it is left: it keeps the room for it, so no row moves under a click that leaves it. */
  readonly reserve?: string
  readonly children: ReactNode
}

/**
 * One row of a property sheet: the label and the control, then its note and error. Its description shows in the
 * document's hint strip (FieldHintStrip) while the row is hovered or holds focus, and as the label's tooltip (no empty
 * description well, U1 D2); a note (why it is greyed) and an error always show, under the control.
 */
export default function PropertyField({ id, label, changed, labelFor = true, description, note, error, onLeave, reserve, children }: Props) {
  const setHint = useContext(HintSetterContext)
  const hint = useMemo(() => description ? { id, label, description } : undefined, [id, label, description])
  // Unmounting while hovered or focused (for example when switching inspector tabs) must clear this field's hint.
  useEffect(() => () => {
    if (!setHint) return
    setHint('hovered', id, undefined)
    setHint('focused', id, undefined)
  }, [setHint, id])
  const hints = setHint && hint ? {
    onMouseEnter: () => setHint('hovered', id, hint),
    onMouseLeave: () => setHint('hovered', id, undefined),
    onPointerLeave: () => setHint('hovered', id, undefined),
    onFocus: () => setHint('focused', id, hint)
  } : {}
  const blurred = (event: FocusEvent<HTMLDivElement>) => {
    const row = event.currentTarget
    if (row.contains(event.relatedTarget as Node | null)) return
    if (hint) setHint?.('focused', id, undefined)
    if (!row.contains(row.ownerDocument.activeElement)) onLeave?.()
  }
  return <div className="property-field" data-changed={changed || undefined} data-field={id} {...hints} onBlur={blurred}>
    {/* The Changed mark sits beside the label, not in it, so the control's name stays the label's words; the control's
        description carries it (fieldAria). */}
    <div className="property-field-label">
      <label id={`${id}-label`} htmlFor={labelFor ? id : undefined} title={description}>{label}</label>
      {changed && <span className="property-field-changed" id={`${id}-changed`} aria-hidden="true">Changed</span>}
    </div>
    <div className="property-field-control">{children}</div>
    {description && <p className="property-field-description" id={`${id}-description`} hidden>{description}</p>}
    {note && <p className="property-field-note" id={`${id}-note`}><Icon name="info" />{note}</p>}
    {error && <p className="property-field-error" id={`${id}-error`}><Icon name="error" />{error}</p>}
    {!error && reserve && <p className="property-field-note property-field-reserve" data-reserve={reserve} aria-hidden="true" />}
  </div>
}

/** Read-only facts as text, label and value pairs (General's backups, size and owner), never as greyed inputs. */
export function FactList({ facts }: { readonly facts: readonly { readonly label: string; readonly value: string; readonly title?: string }[] }) {
  return <dl className="property-facts">
    {facts.map(fact => <div key={fact.label} className="property-fact" title={fact.title}><dt>{fact.label}</dt><dd>{fact.value || '—'}</dd></div>)}
  </dl>
}
