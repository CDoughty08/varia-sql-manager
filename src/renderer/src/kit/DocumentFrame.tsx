import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { commandDescriptor } from '../../../shared/commands/catalog'
import type { Platform } from '../../../shared/commands/keybindings'
import { menuTitle } from '../../../shared/commands/menus'
import type { IconId } from '../../../shared/icons'
import { nameEnds } from '../../../shared/server-name'
import { commandTitle, type SettingsValues } from '../../../shared/settings/catalog'
import { nextFrame } from '../core/frame'
import type { CommandArgs, CommandId } from '../core/types'
import { useCommandsEnabled, useCommandsToggled, useKeybindingsRevision } from '../core/useCommand'
import { observeResize } from '../core/windows'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { connectionLabels } from '../connection-labels'
import { isLiveConnection } from '../services/connection-availability'
import Icon from '../Icon'
import { frameLimits, pendingReveal, restoredSection, revealBy, scrolledTo, sectionKey, sectionLabel, selectSection, setScriptOpen, spySection, toggleSection, resizeScript, verbTooltip, type FrameState, type SectionInfo } from './document-frame'
import { useHeldFocus } from './held-focus'
import MiddleEllipsis from './MiddleEllipsis'
import ScriptDrawer, { type ScriptDrawerProps } from './ScriptDrawer'
import { PillTooltips } from './StatusPill'

/** One step of the path to the document's object: the server (connection), a folder, a database. Its tooltip is `title`, or the label, which may be cut. */
export interface Crumb { readonly label: string; readonly title?: string }

const ServerCrumb = createContext<{ server: string; displayName?: string; crumb: Crumb } | undefined>(undefined)

/** Resolve a page's server by its own document ID, including in split groups and popouts. */
export function DocumentConnection({ documentId, children }: { documentId: string; children: ReactNode }) {
  const { documents, connections } = useWorkbench()
  const connectionId = useServiceSelector(documents, state => state.documents.find(item => item.id === documentId)?.connectionId)
  const list = useServiceSnapshot(connections)
  const current = connectionId && list.find(item => item.id === connectionId)
  const name = current && isLiveConnection(current) && connectionLabels(list.filter(isLiveConnection)).get(current.id)
  const value = current && name && name.shortLabel !== (current.displayName || current.server)
    ? { server: current.server, displayName: current.displayName, crumb: { label: name.shortLabel, title: name.label } } : undefined
  return <ServerCrumb.Provider value={value}>{children}</ServerCrumb.Provider>
}
/** A fact in the line under the header ("Folder Warehouse", "Started 22:41:07 +01:00"). Its tooltip is `title`, or the fact itself, whose value may be cut. */
export interface Fact {
  readonly label: string; readonly value: string; readonly title?: string
  /** The longest value it usually shows: it keeps room for that, so a value that arrives later moves none of the ones after it. */
  readonly reserve?: string
}
/**
 * A header button, always a catalogue command, so the palette, menus and keys offer the same verb. Verbs are borderless
 * by default; `primary` is the document's one filled button (Save, Execute), `outline` gives a secondary verb a border,
 * and `danger` draws its words in the error colour inside that border (Stop execution, Kill session…).
 */
export interface Verb {
  readonly command: CommandId
  readonly args?: CommandArgs
  /** The words on the button; by default the command's title as the menus and palette give it on this platform. */
  readonly label?: string
  readonly icon?: IconId
  readonly emphasis?: 'primary' | 'outline' | 'danger'
  /** The start of `label`, where the button draws only that (Save's count): the rest stays in its name and its tooltip. */
  readonly short?: string
  /** The longest words the button may show: it keeps room for them, so a label that changes (Save's count) moves nothing beside it. */
  readonly reserve?: string
  /** `label` names what the next press does (Resume while paused), so the button is not a pressed toggle as well: "Resume, pressed" reads as resumed. */
  readonly labelSaysState?: boolean
  /** Why the verb cannot run now (what a Create still needs): added to its tooltip while it is unavailable. */
  readonly reason?: string
  /** For the header of a part of a document (Operations' preview), which the command does not see until the part has focus:
   *  whether the verb can run there, whether it is on, and what runs it. The command's own by default. */
  readonly disabled?: boolean
  readonly pressed?: boolean
  readonly run?: () => void
}
/**
 * A verb as the header draws it, with its state and its key worked out. `pressed` is set for a command with a `toggled`
 * condition (Split View), whose button then says whether it is on (`aria-pressed`), unless its label says so.
 */
export interface HeaderVerb { readonly key: string; readonly command?: CommandId; readonly label: string; readonly title: string; readonly reason?: string; readonly icon?: IconId; readonly emphasis?: Verb['emphasis']; readonly short?: string; readonly reserve?: string; readonly disabled: boolean; readonly pressed?: boolean; readonly run: () => void }
export interface FrameSection extends SectionInfo {
  readonly content: ReactNode
  /** Its heading opens and closes it; a collapsed section's content is not rendered. */
  readonly collapsible?: boolean
  /**
   * How many items the section lists, drawn right after its title ("Packages 2") and named in words for assistive
   * technology ("Packages (2 packages)"), as Object Explorer names a folder's count.
   */
  readonly count?: { readonly text: string; readonly label: string }
  /** At the far end of the heading row: a StaleBadge, a section's own actions. */
  readonly aside?: ReactNode
}

interface HeaderProps {
  readonly id: string
  readonly title: string
  readonly crumbs?: readonly Crumb[]
  /** Muted words after the title ("Execution 48213"); left out where they only repeat it (an unnamed New Alert) or a step of the path. */
  readonly subtitle?: string
  /** A StatusPill or LivePill: what the document is doing. */
  readonly state?: ReactNode
  /** Document controls before the verbs: a segmented control, an interval picker, an overflow button. */
  readonly tools?: ReactNode
  readonly verbs?: readonly HeaderVerb[]
}

/** The room a narrow path has left after the last step it shows, as `--document-path-gap` on the heading: what follows the path moves up by it, and
 *  as that is no layout of theirs, the path's own width stays as it was. */
export function placeAfterPath(path: HTMLElement): void {
  const box = path.getBoundingClientRect()
  let end = box.left
  for (const step of path.querySelectorAll('li')) {
    const at = step.getBoundingClientRect()
    if (at.top < box.bottom - 1) end = at.right
  }
  path.parentElement?.style.setProperty('--document-path-gap', `${Math.max(0, box.right - end)}px`)
}

/** The header row: where the object is (connection and path), its name, its state, then its controls and verbs. */
export function DocumentHeader({ id, title, crumbs = [], subtitle, state, tools, verbs = [] }: HeaderProps) {
  const server = useContext(ServerCrumb)
  if (server && crumbs.length && (crumbs[0].label === server.server || crumbs[0].label === server.displayName)) {
    const title = [...new Set([server.crumb.title, crumbs[0].title])].filter(Boolean).join('\n')
    crumbs = [{ label: server.crumb.label, title }, ...crumbs.slice(1)]
  }
  // Only the first primary verb is filled, so a document never offers two equal calls to action.
  const primary = verbs.findIndex(verb => verb.emphasis === 'primary')
  const connection = crumbs[0] && nameEnds(crumbs[0].label)
  const detail = subtitle && subtitle !== title && !crumbs.some(crumb => crumb.label === subtitle) ? subtitle : undefined
  // The subtitle and even the path can give up their entire width. Keep their context on the title.
  const headingTitle = [title, detail, crumbs[0]?.title ?? crumbs[0]?.label].filter(Boolean).join('\n')
  const path = useRef<HTMLElement>(null), steps = crumbs.map(crumb => crumb.label).join('\n')
  useLayoutEffect(() => {
    const shown = path.current
    if (!shown) return
    placeAfterPath(shown)
    const watch = observeResize(shown, () => placeAfterPath(shown))
    return () => watch.dispose()
  }, [steps])
  // A run takes the button that began it away for Stop, and Stop for the buttons it had: the focus goes on to what stands in its place, so
  // Enter and the document's own keys still work. That is the same command where it was only drawn anew, else the primary verb or the only one.
  const actions = useRef<HTMLDivElement>(null), left = useRef<string>(undefined)
  const [waiting, setWaiting] = useState<string>()
  // After the document's own controls.
  const verbButtons = () => [...actions.current?.children ?? []].filter((el): el is HTMLElement => el.matches('button.document-verb')).slice(-verbs.length)
  const held = useHeldFocus(actions, () => {
    const next = verbs.find(verb => verb.command !== undefined && verb.command === left.current) ?? verbs[primary] ?? (verbs.length === 1 ? verbs[0] : undefined)
    if (!next) return undefined
    const button = verbButtons()[verbs.indexOf(next)] as HTMLButtonElement | undefined
    // Apply has nothing to apply once it has run: it takes the focus all the same, as a verb that is turned off under it keeps it. It can at
    // once, before the frame around the header looks for another place.
    if (next.disabled && button) {
      setWaiting(next.key)
      button.disabled = false
    }
    return button
  })
  const focused = (event: FocusEvent<HTMLElement>) => {
    const verb = verbs[verbButtons().indexOf(event.target as HTMLElement)]
    if (!verb) return
    left.current = verb.command
    setWaiting(undefined)
    held.onFocusCapture(event)
  }
  return <header className="document-header">
    <div className="document-heading">
      {crumbs.length > 0 && <nav ref={path} className="document-crumbs" aria-label="Location">
        <ol>{crumbs.map((crumb, index) => {
          const split = index === 0 && connection?.end ? connection : undefined
          return <li key={index} title={crumb.title ?? crumb.label} aria-label={split ? crumb.label : undefined}>
            <span className="document-crumb" aria-hidden={split ? true : undefined}>{split ? <MiddleEllipsis {...split} /> : crumb.label}</span><Icon name="chevron-right" />
          </li>
        })}</ol>
      </nav>}
      <h1 className="document-title" id={`${id}-title`} title={headingTitle}>{title}</h1>
      {detail && <span className="document-subtitle" title={detail}>{detail}</span>}
      {state && <PillTooltips.Provider value={true}>{state}</PillTooltips.Provider>}
    </div>
    {(tools || verbs.length > 0) && <div ref={actions} className="document-actions" role="group" aria-label={`${title} actions`} onFocusCapture={focused} onBlurCapture={held.onBlurCapture}>
      {tools}
      {verbs.map((verb, index) => <VerbButton key={verb.key} verb={verb} waiting={verb.key === waiting} className={index === primary ? 'document-verb primary' : verb.emphasis && verb.emphasis !== 'primary' ? `document-verb ${verb.emphasis}` : 'document-verb'} />)}
    </div>}
  </header>
}

/**
 * One verb's button. A verb that stops being available while it has the focus (Save as it saves, and after) stays focusable until the focus
 * leaves it: disabled for real, it would drop the focus to the page and the document's keys with it. `waiting` for the focus, it can take it too.
 */
export function VerbButton({ verb, className, waiting = false }: { readonly verb: Omit<HeaderVerb, 'key'>; readonly className: string; readonly waiting?: boolean }) {
  const [focused, setFocused] = useState(false)
  const reasonId = useId()
  const held = verb.disabled && (focused || waiting)
  const reasonText = verb.disabled ? (verb.reason || (verb.title?.includes('\n') ? verb.title.split('\n').slice(1).join(' ') : undefined)) : undefined
  const words = verb.short === undefined ? verb.label : <>{verb.short}<span className="visually-hidden">{verb.label.slice(verb.short.length)}</span></>
  return <>
    <button type="button" className={className} data-command={verb.command} data-reserve={verb.reserve} title={verb.title} aria-pressed={verb.pressed}
      aria-describedby={reasonText ? reasonId : undefined}
      disabled={verb.disabled && !held} aria-disabled={held || undefined}
      // A verb that replaces the one just pressed (New Database's OK, then Stop) can appear under the pointer: the second press of a double-click is not for it.
      onClick={event => { if (!verb.disabled && !(verb.emphasis === 'danger' && event.detail > 1)) verb.run() }}
      // Enter still down from the button before this one (OK, then Stop in its place) does not press it.
      onKeyDown={event => { if (event.repeat && event.key === 'Enter') event.preventDefault() }}
      onFocus={() => setFocused(true)}
      onBlur={event => { if (event.currentTarget.ownerDocument.activeElement !== event.currentTarget) setFocused(false) /* else its window lost the focus */ }}>
      {/* A verb with an icon holds its words apart, so a narrow document can show the icon alone (they stay its name). */}
      {verb.icon ? <><Icon name={verb.icon} /><span className="document-verb-label">{words}</span></> : words}
    </button>
    {reasonText && <span id={reasonId} className="visually-hidden">{reasonText}</span>}
  </>
}

/** The Stop that a frame's header has alone while a run goes on. */
export function runStop(frame: HTMLElement | null): HTMLElement | undefined {
  const verbs = frame?.querySelectorAll<HTMLElement>('.document-header > .document-actions > .document-verb[data-command]')
  return verbs?.length === 1 && verbs[0].classList.contains('danger') ? verbs[0] : undefined
}

/** The fact line under the header, label and value pairs that wrap; a long value is cut, so each pair has a tooltip. */
export function FactLine({ facts }: { readonly facts: readonly Fact[] }) {
  return <dl className="document-facts">
    {facts.map((fact, index) => <div key={index} title={fact.title ?? `${fact.label} ${fact.value}`}><dt>{fact.label}</dt><dd data-reserve={fact.reserve}>{fact.value}</dd></div>)}
  </dl>
}

interface NavProps {
  readonly id: string
  readonly sections: readonly SectionInfo[]
  readonly current: string
  readonly onChoose: (id: string) => void
}

/**
 * The section list beside the content: each section is a button, the current one marked (`aria-current`). The list is
 * one tab stop, on the current section; the keys move from the focused one, wherever the scroll has taken the current.
 */
export function SectionNav({ id, sections, current, onChoose }: NavProps) {
  const nav = useRef<HTMLElement>(null)
  const item = (section: string) => nav.current?.querySelector<HTMLElement>(`[data-section="${CSS.escape(section)}"]`)
  // The list follows the scroll, so the current section stays in view where the list is longer than its box.
  useLayoutEffect(() => {
    const list = nav.current, marked = item(current)
    if (!list || !marked) return
    const view = list.getBoundingClientRect(), box = marked.getBoundingClientRect()
    const top = view.top + list.clientTop, left = view.left + list.clientLeft
    list.scrollTop += revealBy(box.top, box.bottom, top, top + list.clientHeight)
    list.scrollLeft += revealBy(box.left, box.right, left, left + list.clientWidth)
  }, [current])
  const keyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    if (event.key === 'Tab') {
      // Tab goes into the section the list shows, as SSMS's page list tabs into its page: every section is in one column,
      // so the browser's stops after the column's own would start at the first section, scrolling away from the one
      // chosen. A section with nothing to focus leaves Tab to the browser, which stops at the column (PageDown pages it).
      const target = firstTabbable(nav.current?.ownerDocument.getElementById(sectionDomId(id, current)))
      if (!target) return
      event.preventDefault()
      event.stopPropagation()
      target.focus()
      return
    }
    const from = (event.target as HTMLElement).closest<HTMLElement>('[data-section]')?.dataset.section ?? current
    const next = sectionKey(event.key, sections.map(section => section.id), from)
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    if (next !== from || next !== current) onChoose(next)
    // The layout effect above shows it inside the list; focus alone would scroll whatever holds the document too.
    item(next)?.focus({ preventScroll: true })
  }
  const stop = sections.some(section => section.id === current) ? current : sections[0]?.id
  return <nav ref={nav} className="document-nav" aria-label="Sections" onKeyDown={keyDown}>
    {sections.map(section => <button key={section.id} type="button" className="document-nav-item" data-section={section.id} tabIndex={section.id === stop ? 0 : -1} aria-current={section.id === current ? 'location' : undefined}
      aria-label={section.problem ? sectionLabel(section) : undefined} title={sectionLabel(section)} aria-controls={sectionDomId(id, section.id)} onClick={() => onChoose(section.id)}>
      {/* A long title is cut to the list's width (Transaction Log Shipping), so the tooltip carries it whole. */}
      <span className="document-nav-title">{section.title}</span>
      {section.problem && <Icon name="error" />}
    </button>)}
  </nav>
}

export const sectionDomId = (id: string, section: string) => `${id}-section-${section}`
const tabbableSelector = 'button, input, select, textarea, a[href], [tabindex], [contenteditable="true"]'
/** The first element Tab would stop at inside `root`: enabled, in the tab order, and rendered. */
function firstTabbable(root: HTMLElement | null | undefined): HTMLElement | undefined {
  for (const element of root?.querySelectorAll<HTMLElement>(tabbableSelector) ?? []) {
    if (element.tabIndex < 0 || (element as HTMLButtonElement).disabled || (element instanceof HTMLInputElement && element.type === 'hidden')) continue
    if (element.closest('[inert]') || element.getClientRects().length === 0) continue
    return element
  }
  return undefined
}

/**
 * A section of the content: its heading (a disclosure button when it collapses), what sits beside it, and its body. A
 * named group, not a region: a document of ten pages would otherwise add ten landmarks, where its headings and the list
 * already lead to each one.
 */
export function FrameSectionView({ id, section, collapsed, onToggle }: { readonly id: string; readonly section: FrameSection; readonly collapsed: boolean; readonly onToggle: () => void }) {
  const domId = sectionDomId(id, section.id), headingId = `${domId}-heading`, bodyId = `${domId}-body`
  const open = !section.collapsible || !collapsed
  const count = section.count && <span className="document-section-count"><span aria-hidden="true">{section.count.text}</span><span className="visually-hidden"> ({section.count.label})</span></span>
  return <section className="document-section" id={domId} role="group" aria-labelledby={headingId} data-section={section.id}>
    <div className="document-section-head">
      <h2 className="document-section-title" id={headingId}>
        {section.collapsible
          ? <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={onToggle}><Icon name={open ? 'chevron-down' : 'chevron-right'} />{section.title}{count}</button>
          : <>{section.title}{count}</>}
      </h2>
      {section.aside}
    </div>
    {open && <div className="document-section-body" id={bodyId}>{section.content}</div>}
  </section>
}

export interface DocumentFrameViewProps extends Omit<HeaderProps, 'verbs'> {
  readonly verbs?: readonly HeaderVerb[]
  readonly facts?: readonly Fact[]
  /** At the far end of the fact line, which stays one line and as high as it was: why what is shown has stopped, and what to do. */
  readonly factsEnd?: ReactNode
  /** What the document says about its last action, between the header and the content: an InlineError, a notice. */
  readonly banner?: ReactNode
  /** A header action's panel that scrolls with the sections, above the first one. */
  readonly lead?: ReactNode
  /** Sections with a list beside them; without them the frame shows `children` under the header. */
  readonly sections?: readonly FrameSection[]
  /** The sections stand in for themselves with a line each (Restore while it runs): the list keeps its section, and the column goes back to it once they are whole. */
  readonly brief?: boolean
  /** Content with its own scrolling structure (for example lazy sections), keeping the header mounted while it loads. */
  readonly body?: ReactNode
  readonly children?: ReactNode
  /** What the last action left (a failure with its actions, the steps of the run) or what holds the document back, in a strip under the content, so that it moves nothing above it. */
  readonly outcome?: ReactNode
  /** Between the content and the Script drawer: a property sheet's FieldHintStrip. */
  readonly hint?: ReactNode
  /** The document's frame state (its service keeps it); needed with sections or a Script drawer. */
  readonly frame?: FrameState
  readonly onFrame?: (next: FrameState) => void
  readonly script?: Omit<ScriptDrawerProps, 'id' | 'open' | 'size' | 'onToggle' | 'onResize'>
  /** Marks the document for focus facts and menus (`data-designer`, say); the frame adds `data-document-frame`. */
  readonly attributes?: Readonly<Record<`data-${string}`, string>>
  /** The document's own keys, as a dialog's (New Database's Enter and Escape). It leaves a key a control already handled (`defaultPrevented`). */
  readonly onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
}

/**
 * Every non-query document's chrome (Activity Monitor, SSIS documents, properties as documents): the header row, an
 * optional fact line, the content (one scrolling column of sections with their list on the left, or the document's
 * own body), and an optional Script drawer under it. It holds no state of its own: `frame` comes from the document's
 * service, and every change goes back through `onFrame`.
 */
export function DocumentFrameView(props: DocumentFrameViewProps) {
  const { id, title, crumbs, subtitle, state, tools, verbs, facts = [], factsEnd, banner, sections, brief, body, children, outcome, hint, frame, onFrame, script, attributes, onKeyDown } = props
  const change = onFrame ?? (() => {})
  // A run begun from a field (Enter in New Database, Ctrl+S) turns the fields off: Stop has the focus until the field can take it back.
  const root = useRef<HTMLDivElement>(null), heldFocus = useHeldFocus(root, () => undefined, () => runStop(root.current))
  return <div ref={root} className="document-frame" role="region" aria-labelledby={`${id}-title`} data-document-frame={id} {...attributes} onKeyDown={onKeyDown} {...heldFocus}>
    <DocumentHeader id={id} title={title} crumbs={crumbs} subtitle={subtitle} state={state} tools={tools} verbs={verbs} />
    {factsEnd ? <div className="document-facts-row"><FactLine facts={facts} />{factsEnd}</div> : facts.length > 0 && <FactLine facts={facts} />}
    {banner && <div className="document-banner">{banner}</div>}
    {body ?? (sections && frame ? <DocumentSections id={id} title={title} lead={props.lead} sections={sections} brief={brief} frame={frame} onFrame={change} /> : <div className="document-content">{children}</div>)}
    {outcome && <div className="document-outcome">{outcome}</div>}
    {!body && hint}
    {script && frame && <ScriptDrawer id={id} open={frame.scriptOpen} size={frame.scriptSize} {...script}
      onToggle={() => change(setScriptOpen(frame, !frame.scriptOpen))} onResize={size => change(resizeScript(frame, size))} />}
  </div>
}

/**
 * The sections in one scrolling column. Choosing one in the list scrolls its heading to the top; scrolling marks the
 * section in view, checked once a frame. Near the end, where the last sections cannot reach the top, the one chosen
 * stays marked (`spySection`). `lead` is an introduction above the first section, which scrolls with it: going to the
 * first section shows both.
 */
export function DocumentSections({ id, title, lead, sections, brief = false, frame, onFrame }: { readonly id: string; readonly title: string; readonly lead?: ReactNode; readonly sections: readonly FrameSection[]; readonly brief?: boolean; readonly frame: FrameState; readonly onFrame: (next: FrameState) => void }) {
  const content = useRef<HTMLDivElement>(null)
  // The latest frame and handler for the scroll callback, which runs a frame after the render that set it up.
  const latest = useRef({ frame, onFrame, sections, brief })
  latest.current = { frame, onFrame, sections, brief }
  // A tab switched back to remounts its frame: the column starts at the top, so it scrolls to the section its list marks
  // (the effect below), which counts as chosen so the end of the scroll keeps it marked.
  // A section the owner showed before it was listed (a job's History while the job loads) is scrolled to once it is.
  const restored = useRef(restoredSection(frame, sections) ?? pendingReveal(frame, sections)).current
  const holding = useRef(restored !== undefined)
  const chosen = useRef<string | undefined>(restored)
  const reveal = useRef<string | undefined>(restored)
  const pending = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => pending.current?.(), [])
  // The owner showed a section itself (revealSection): it scrolls there once it has rendered open, as a choice in the list does.
  const revealed = useRef(frame.reveal)
  if (frame.reveal !== revealed.current) {
    revealed.current = frame.reveal
    holding.current = true
    chosen.current = frame.section
    reveal.current = frame.section
  }
  // Sections cut to a line each lose the column its scroll, so once they are whole again it goes back to the section the list marks.
  const wasBrief = useRef(brief)
  if (wasBrief.current !== brief) {
    wasBrief.current = brief
    const marked = brief ? undefined : restoredSection(frame, sections)
    if (marked) {
      holding.current = true
      chosen.current = marked
      reveal.current = marked
    }
  }
  const topOf = (section: string, element: HTMLElement) => lead !== undefined && section === sections[0].id ? 0 : element.offsetTop
  // After a choice has rendered (a collapsed section opens first), its heading goes to the top of the column.
  useLayoutEffect(() => {
    const target = reveal.current, column = content.current
    if (!target || !column || !sections.some(section => section.id === target)) return
    reveal.current = undefined
    const element = column.querySelector<HTMLElement>(`#${CSS.escape(sectionDomId(id, target))}`)
    if (element) column.scrollTop = topOf(target, element)
  })
  const choose = (section: string) => {
    holding.current = true
    chosen.current = section
    const element = content.current?.querySelector<HTMLElement>(`#${CSS.escape(sectionDomId(id, section))}`)
    // An open section scrolls now; a collapsed one once it has opened (the render that opens it runs the effect above).
    if (element && content.current && !frame.collapsed.includes(section)) content.current.scrollTop = topOf(section, element)
    else reveal.current = section
    onFrame(selectSection(frame, sections, section))
  }
  const scrollInput = () => {
    if (!holding.current && chosen.current === undefined && reveal.current === undefined) return
    holding.current = false
    chosen.current = undefined
    reveal.current = undefined
  }
  const interactiveControl = 'button, input, select, textarea, a[href], label, [role="button"], [role="option"], [role="combobox"], [role="listbox"], [role="grid"], [role="row"], [role="gridcell"], [role="tab"], [role="checkbox"], [role="switch"]'
  const insideChosenControl = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || chosen.current === undefined) return false
    const target = event.target as HTMLElement | null
    if (!target || target === content.current) return false
    const section = target.closest<HTMLElement>('section[data-section]')?.dataset.section
    return section === chosen.current && !!target.closest(interactiveControl)
  }
  const onSectionFocus = (event: FocusEvent<HTMLDivElement>) => {
    const section = (event.target as HTMLElement).closest<HTMLElement>('section[data-section]')?.dataset.section
    if (section && chosen.current !== undefined && section !== chosen.current) scrollInput()
  }
  const scrollKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement
    if (event.defaultPrevented) return
    if (target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
    if (event.key === ' ' && target.closest('button, summary, [role="button"]')) return
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) scrollInput()
  }
  const scrolled = () => {
    pending.current?.()
    pending.current = nextFrame(() => {
      pending.current = undefined
      const column = content.current
      // Dockview can hide a tab before React unmounts it; zero-size sections must not replace its reading position.
      if (!column || column.clientHeight === 0) return
      const { frame, onFrame, sections, brief } = latest.current
      // Short sections all show at once, so where the column stands says nothing about the one being read.
      if (brief) return
      const tops = sections.map(section => column.querySelector<HTMLElement>(`#${CSS.escape(sectionDomId(id, section.id))}`)?.offsetTop ?? 0)
      const chosenIndex = chosen.current === undefined ? undefined : sections.findIndex(section => section.id === chosen.current)
      const index = spySection(tops, column, chosenIndex, holding.current)
      if (holding.current && index !== chosenIndex) {
        holding.current = false
        chosen.current = undefined
      } else if (!holding.current && column.scrollTop + column.clientHeight < column.scrollHeight - 1) {
        chosen.current = undefined
      }
      if (index >= 0) onFrame(scrolledTo(frame, sections[index].id))
    })
  }
  return <div className="document-body" onKeyDownCapture={event => {
    if (event.defaultPrevented || event.key !== 'Tab') return
    const target = event.target as HTMLElement | null
    if (chosen.current !== undefined) {
      if (target?.closest<HTMLElement>('section[data-section]')?.dataset.section === chosen.current) return
      if (target?.closest('.document-nav')) {
        const column = content.current
        const sectionEl = column?.querySelector<HTMLElement>(`#${CSS.escape(sectionDomId(id, chosen.current))}`)
        if (column && sectionEl && sectionEl.offsetTop > column.scrollTop + frameLimits.spyOffset) return
      }
    }
    scrollInput()
  }}>
    {sections.length > 1 && <SectionNav id={id} sections={sections} current={frame.section} onChoose={choose} />}
    {/* A tab stop of its own, so PageDown, PageUp and Space page through a section taller than the view; the list's keys
        only go from heading to heading. */}
    <div className="document-content document-sections" ref={content} onScroll={scrolled} onWheel={scrollInput} onTouchMove={scrollInput}
      onPointerDownCapture={event => { if (!insideChosenControl(event)) scrollInput() }}
      onFocusCapture={onSectionFocus}
      onKeyDown={scrollKey}
      role="region" aria-label={`${title} sections`} tabIndex={0}>
      {lead}
      {sections.map(section => <FrameSectionView key={section.id} id={id} section={section} collapsed={frame.collapsed.includes(section.id)} onToggle={() => onFrame(toggleSection(frame, section.id))} />)}
    </div>
  </div>
}

/** What a header needs of the workbench to draw its verbs: each verb's state, in order, and the platform and settings that word them. */
export interface VerbState {
  readonly platform: Platform
  readonly settings: SettingsValues
  readonly enabled: readonly boolean[]
  readonly toggled: readonly boolean[]
  readonly keyOf: (id: CommandId) => { readonly text: string } | undefined
  readonly execute: (id: CommandId, args: CommandArgs | undefined) => void
}

/**
 * Header verbs from catalogue commands: the title the menus and palette give the command on this platform (with its
 * setting filled in, "Select Top 500 Rows") and its icon, unless the document names its own; whether each can run now,
 * its key in the tooltip, and running it as the toolbar does.
 */
export function headerVerbs(verbs: readonly Verb[], { platform, settings, enabled, toggled, keyOf, execute }: VerbState): HeaderVerb[] {
  return verbs.map((verb, index) => {
    const descriptor = commandDescriptor(verb.command), label = verb.label ?? commandTitle(verb.command, settings, menuTitle(verb.command, platform))
    const disabled = verb.disabled ?? !enabled[index]
    return {
      key: `${verb.command}-${index}`, command: verb.command, label, title: verbTooltip(label, keyOf(verb.command), disabled ? verb.reason : undefined), ...(disabled && verb.reason ? { reason: verb.reason } : {}), icon: verb.icon ?? descriptor.icon, emphasis: verb.emphasis, ...(verb.short === undefined ? {} : { short: verb.short }), ...(verb.reserve === undefined ? {} : { reserve: verb.reserve }),
      disabled, ...(verb.labelSaysState ? {} : verb.pressed !== undefined ? { pressed: verb.pressed } : descriptor.toggled === undefined ? {} : { pressed: !!toggled[index] }), run: verb.run ?? (() => execute(verb.command, verb.args))
    }
  })
}

/** `headerVerbs` for a rendered header, kept current as commands become available and toggles change. */
export function useHeaderVerbs(verbs: readonly Verb[]): readonly HeaderVerb[] {
  const workbench = useWorkbench()
  // A page's buttons say what works on that page, also while a document in another group is the active one.
  const own = verbs.map(({ command, args }) => ({ id: command, args: args?.tabId === undefined ? args : { ...args, judgedBy: args.tabId } }))
  const enabled = useCommandsEnabled(own), toggled = useCommandsToggled(own)
  const { values } = useServiceSnapshot(workbench.settings)
  // Tooltips name each verb's key, which the Shortcuts page can change.
  useKeybindingsRevision()
  return headerVerbs(verbs, { platform: workbench.platform, settings: values, enabled, toggled, keyOf: id => workbench.keybindings.lookup(id), execute: (id, args) => void workbench.commands.execute(id, args?.tabId === undefined ? args : { ...args, judgedBy: args.tabId }, 'toolbar') })
}

export interface DocumentFrameProps extends Omit<DocumentFrameViewProps, 'verbs'> { readonly verbs?: readonly Verb[] }

/** The document frame with its verbs taken from the command catalogue. */
export default function DocumentFrame({ verbs = [], ...props }: DocumentFrameProps) {
  return <DocumentFrameView {...props} verbs={useHeaderVerbs(verbs)} />
}
