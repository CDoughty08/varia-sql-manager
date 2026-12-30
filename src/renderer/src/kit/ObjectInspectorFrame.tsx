import {
  useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore,
  type CSSProperties, type FocusEvent, type KeyboardEvent, type ReactNode, type Ref, type WheelEvent
} from 'react'
import type { Platform } from '../../../shared/commands/keybindings'
import { reducedMotionClass } from '../../../shared/theme/metrics'
import type { GestureService } from '../core/gestures'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { observeResize, requestFrame } from '../core/windows'
import Icon from '../Icon'
import { formatCount } from '../results/status'
import { DocumentHeader, runStop, useHeaderVerbs, type Crumb, type HeaderVerb, type Verb } from './DocumentFrame'
import type { ProblemSeverity } from './document-frame'
import { useHeldFocus } from './held-focus'
import {
  defaultInspectorVitals, inspectorStripFade, inspectorTabKey, measureStripTabs, offEdgeTabIds,
  resolveTabShortcutTarget, revealSelectedTab, stepScrollDelta, stripClipState, tabInView, tabShortcutDigit, tabShortcutLabel,
  vitalsLimits, type InspectorSurface
} from './object-inspector'
import { useClearFieldHints } from './PropertyField'
import RatioBar, { type RatioSegment } from './RatioBar'
import ResizableSplit from './ResizableSplit'
import ScriptDrawer, { type ScriptDrawerProps } from './ScriptDrawer'

export interface InspectorKpi {
  readonly id: string
  readonly label: string
  readonly value: string
  readonly sub?: string
  readonly title?: string
  readonly ratio?: readonly RatioSegment[]
  /** The longest value (and `sub`) it usually shows: it keeps room for them, so one that arrives later moves none of the ones after it. Several,
   *  one a line, where the font decides which is longest. */
  readonly reserve?: string
  /** For a last fact of any length (an owner's name): it takes the room its row has left and is cut there, its tooltip being the whole of it, so
   *  its length neither starts a row nor saves one. */
  readonly fill?: boolean
  /** Its value is still being read: a placeholder bar stands in for it. */
  readonly pending?: boolean
}

export interface InspectorTab {
  readonly id: string
  readonly title: string
  /** `flow` owns vertical scrolling for prose/fact/form content; `fill` delegates scrolling to a full-bleed grid or Monaco editor. */
  readonly layout: 'flow' | 'fill'
  readonly content: ReactNode
  readonly count?: number | string
  readonly countLabel?: string
  /** Keeps room for a count that is read later, so the tabs after it stay in place. */
  readonly countRoom?: boolean
  readonly modified?: boolean
  /** The worst problem in the tab: a red error, or an amber warning. */
  readonly problem?: ProblemSeverity
  readonly disabled?: boolean
  /** Keep mounted while inactive (hidden) so uncontrolled inputs such as PasswordField retain their DOM value across tab switches. */
  readonly keepMounted?: boolean
}

export interface ObjectInspectorFrameViewProps {
  readonly id: string
  readonly title: string
  readonly crumbs?: readonly Crumb[]
  readonly subtitle?: string
  readonly state?: ReactNode
  readonly tools?: ReactNode
  readonly verbs?: readonly HeaderVerb[]
  /** `full` (Properties / Peek Tab) renders optional Hero KPIs and uses the `full` Vitals width; `peek` (Peek Card) omits KPIs and shows numeric tab badges. */
  readonly surface?: InspectorSurface
  /** Headline KPIs rendered inside the header band on `surface="full"` only. */
  readonly kpis?: readonly InspectorKpi[]
  readonly banner?: ReactNode
  readonly tabs: readonly InspectorTab[]
  readonly activeTab: string
  readonly onSelectTab: (id: string) => void
  /** Right-docked Vitals rail content; omitted when undefined. */
  readonly vitals?: ReactNode
  readonly vitalsTitle?: string
  readonly vitalsOpen?: boolean
  readonly vitalsWidth?: number
  /** Below this container width (above `vitalsLimits.narrowHideWidth`), Vitals hides from inline split flow and its button opens it as a floating overlay. */
  readonly vitalsOverlayWidth?: number
  readonly onVitalsOpenChange?: (open: boolean) => void
  readonly onVitalsWidthChange?: (width: number) => void
  readonly onVitalsWidthReset?: () => void
  /** Between the content and the Script drawer: a property sheet's FieldHintStrip. */
  readonly hint?: ReactNode
  readonly script?: Omit<ScriptDrawerProps, 'id' | 'open' | 'size' | 'onToggle' | 'onResize'>
  readonly scriptOpen?: boolean
  readonly scriptSize?: number
  readonly onScriptToggle?: () => void
  readonly onScriptResize?: (size: number) => void
  /** Shows `1`–`9` tab shortcut cues on `surface="full"` while the platform modifier key is held and this frame holds focus. */
  readonly modHeld?: boolean
  /** In Peek, the label separates the shortcut digit from the trailing count, even on promotion to a full tab. */
  readonly leadingShortcuts?: boolean
  /** Marks this frame as a registered `Ctrl+1`–`9` inspector scope (`data-object-inspector`); enabled automatically by connected `ObjectInspectorFrame`. */
  readonly shortcutScope?: boolean
  readonly platform?: Platform
  readonly gestures?: Pick<GestureService, 'matches'>
  readonly attributes?: Readonly<Record<`data-${string}`, string>>
  readonly className?: string
  readonly style?: CSSProperties
  /** Defaults to `region`; Peek Card passes `dialog` with `ariaLabel` so the floating card is the inspector root itself. */
  readonly role?: 'region' | 'dialog'
  readonly ariaLabel?: string
  readonly ariaModal?: boolean
  readonly tabIndex?: number
  readonly onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
  readonly rootRef?: Ref<HTMLDivElement>
}

const problemWords: Readonly<Record<ProblemSeverity, { readonly name: string; readonly tooltip: string }>> = {
  error: { name: 'needs attention', tooltip: 'Needs attention' },
  warning: { name: 'has a warning', tooltip: 'Has a warning' }
}

const tabDomId = (frameId: string, tabId: string) => `${frameId}-tab-${tabId}`

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return
  if (typeof ref === 'function') ref(value)
  else (ref as { current: T | null }).current = value
}

function formatTabCount(count: number | string): string {
  return typeof count === 'number' ? formatCount(count) : count
}

/**
 * Pure, props-driven unified object inspector shell shared across Peek Card, Peek Tab, SQL Server Properties and
 * BigQuery Properties: composes `DocumentHeader`, optional Full-only Hero KPIs, horizontal overflow-aware tabs
 * (edge fade, `‹`/`›` steppers, `+N ▾` jump menu, wheel scroll, roving focus with Enter/Space selection),
 * single-scroller `flow`/`fill` panes, resizable right Vitals rail (hides below 680 px), FieldHintStrip in a place of
 * its own, and optional ScriptDrawer.
 */
export function ObjectInspectorFrameView(props: ObjectInspectorFrameViewProps) {
  const {
    id, title, crumbs, subtitle, state, tools, verbs = [], surface = 'full', kpis = [], banner,
    tabs, activeTab, onSelectTab, vitals, vitalsTitle = 'Vitals', vitalsOpen = true, vitalsWidth, vitalsOverlayWidth,
    onVitalsOpenChange, onVitalsWidthChange, onVitalsWidthReset, hint, script, scriptOpen = false,
    scriptSize = 0.35, onScriptToggle, onScriptResize, modHeld = false, shortcutScope = false, platform = 'win32',
    gestures, attributes, className, style, role = 'region', ariaLabel, ariaModal, tabIndex, onKeyDown, rootRef
  } = props

  const localRootRef = useRef<HTMLDivElement | null>(null)
  const setRoot = useCallback((node: HTMLDivElement | null) => {
    localRootRef.current = node
    assignRef(rootRef, node)
  }, [rootRef])

  const currentTab = tabs.find(tab => tab.id === activeTab) ?? tabs[0]
  const currentId = currentTab?.id ?? ''
  const hasTabs = tabs.length > 0
  const selectableIds = tabs.filter(tab => !tab.disabled).map(tab => tab.id)

  // Track whether focus resides inside this inspector so unmounting a tab panel on Ctrl+1..9 keeps focus inside the frame,
  // and Full-surface shortcut badges only show while this frame holds focus.
  const hadFocusRef = useRef(false)
  const [hasFocus, setHasFocus] = useState(false)
  useEffect(() => {
    const root = localRootRef.current
    const active = root?.ownerDocument.activeElement
    if (root && active && root.contains(active)) {
      hadFocusRef.current = true
      setHasFocus(true)
    }
  }, [])
  // Saving turns the fields off, or empties a password field by drawing it anew: the focus is back once it can be, else on the section's tab.
  // Meanwhile a run's Stop has it.
  const heldFocus = useHeldFocus(localRootRef, () => selectedTabButton(), () => runStop(localRootRef.current))
  const handleRootFocus = (event: FocusEvent<HTMLDivElement>) => {
    heldFocus.onFocusCapture(event)
    hadFocusRef.current = true
    setHasFocus(true)
  }
  const handleRootBlur = (event: FocusEvent<HTMLDivElement>) => {
    heldFocus.onBlurCapture(event)
    const next = event.relatedTarget as Node | null
    if (next && event.currentTarget.contains(next)) return
    if (next) hadFocusRef.current = false
    setHasFocus(false)
  }

  // Clear FieldHintStrip immediately on tab switches as well as pointer leave / blur.
  const clearHints = useClearFieldHints()
  useEffect(() => { clearHints?.() }, [currentId, clearHints])

  // Roving tabindex within the horizontal tab strip: ArrowLeft/ArrowRight/Home/End move focus only; Enter/Space selects.
  const [focusedTabId, setFocusedTabId] = useState(currentId)
  useEffect(() => { setFocusedTabId(currentId) }, [currentId])
  const rovingId = tabs.some(tab => tab.id === focusedTabId && !tab.disabled) ? focusedTabId : currentId

  const stripRef = useRef<HTMLDivElement>(null)
  const tabBarRef = useRef<HTMLDivElement>(null)
  const moreButtonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const pendingFrameRef = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => { pendingFrameRef.current?.(); pendingFrameRef.current = undefined }, [])

  const [clip, setClip] = useState<{ start: boolean; end: boolean; overflow: boolean }>({ start: false, end: false, overflow: false })
  const [offEdge, setOffEdge] = useState<ReadonlySet<string>>(() => new Set())
  const [menuOpen, setMenuOpen] = useState(false)
  // Whether the selected tab was in view when the strip was last read: a resize then keeps it there, and leaves a strip the user scrolled away.
  const selectedInView = useRef(true)
  // The strip's width when a resize last placed it: at another one, a tab out of view is the resize's doing, not the user's.
  const placedWidth = useRef<number | undefined>(undefined)
  const selectedTabButton = () => stripRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')

  const focusTabButton = useCallback((tabId: string, preventScroll = false) => {
    const button = stripRef.current?.querySelector<HTMLElement>(`[role="tab"][data-inspector-tab="${CSS.escape(tabId)}"]`)
    button?.focus(preventScroll ? { preventScroll: true } : undefined)
  }, [])

  const syncStrip = useCallback((reveal: boolean) => {
    const strip = stripRef.current
    if (!strip) return
    if (reveal) revealSelectedTab(strip)
    const metrics = { scrollLeft: strip.scrollLeft, clientWidth: strip.clientWidth, scrollWidth: strip.scrollWidth }
    const boxes = measureStripTabs(strip)
    // Against the whole row: the arrows and +N, once there, narrow the strip, and must leave as soon as the tabs fit without them.
    const nextClip = stripClipState(metrics, tabBarRef.current?.clientWidth)
    const nextOff = offEdgeTabIds(metrics, boxes)
    const selected = strip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.dataset.inspectorTab
    const box = boxes.find(item => item.id === selected)
    // A strip in a hidden document has no width to say; one just resized (by the arrows and +N coming in beside it, too) is placed again first.
    if (box && metrics.clientWidth > 0 && (reveal || metrics.clientWidth === placedWidth.current)) selectedInView.current = tabInView(metrics, box)
    setClip(prev => prev.start === nextClip.start && prev.end === nextClip.end && prev.overflow === nextClip.overflow ? prev : nextClip)
    setOffEdge(prev => {
      if (prev.size === nextOff.size && [...prev].every(key => nextOff.has(key))) return prev
      return nextOff
    })
  }, [])

  // Include content that affects tab width (title, count, modified, problem) so lazy badge arrival updates overflow.
  const tabSignature = tabs.map(tab => `${tab.id}\x01${tab.title}\x01${tab.count ?? ''}\x01${tab.modified ? 1 : 0}\x01${tab.problem ?? ''}`).join('\0')
  const prevTabRef = useRef<string>(currentId)
  useLayoutEffect(() => {
    const changed = prevTabRef.current !== currentId
    prevTabRef.current = currentId
    // Reveal instantly when the selected tab changes, or when a count or mark on another one pushes it out, never scrolling an already-visible tab.
    syncStrip(changed || selectedInView.current)
    if (!changed || !hadFocusRef.current || !currentId) return
    const root = localRootRef.current, doc = root?.ownerDocument, active = doc?.activeElement
    // Switching tabs can unmount the focused control inside the previous panel, dropping focus to body/null.
    if (!active || active === doc?.body) focusTabButton(currentId, true)
  }, [currentId, tabSignature, syncStrip, focusTabButton])

  useEffect(() => {
    const strip = stripRef.current
    if (!hasTabs || !strip) return
    placedWidth.current = strip.clientWidth
    syncStrip(true)
    const observer = observeResize(strip, () => {
      placedWidth.current = strip.clientWidth
      syncStrip(selectedInView.current && strip.clientWidth > 0)
    })
    return () => observer.dispose()
  }, [hasTabs, syncStrip])

  // If the container widens so overflow disappears while the +N menu is open, close it and rescue focus if it was inside.
  useEffect(() => {
    if (clip.overflow || !menuOpen) return
    const active = localRootRef.current?.ownerDocument.activeElement
    const wasInMenu = !!(active && menuRef.current?.contains(active))
    setMenuOpen(false)
    if (wasInMenu && currentId) focusTabButton(currentId, true)
  }, [clip.overflow, menuOpen, currentId, focusTabButton])

  // Close the overflow menu on outside pointerdown.
  useEffect(() => {
    if (!menuOpen) return
    const doc = localRootRef.current?.ownerDocument ?? document
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null
      if (!target) return
      if (menuRef.current?.contains(target) || moreButtonRef.current?.contains(target)) return
      setMenuOpen(false)
    }
    doc.addEventListener('pointerdown', onPointerDown, true)
    return () => doc.removeEventListener('pointerdown', onPointerDown, true)
  }, [menuOpen])

  // Move focus into the overflow menu when opened.
  useEffect(() => {
    if (!menuOpen) return
    const selectedItem = menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')
      ?? menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"]:not(:disabled)')
    selectedItem?.focus({ preventScroll: true })
  }, [menuOpen])

  const handleTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const target = event.target as HTMLElement
    const from = target.closest<HTMLElement>('[role="tab"][data-inspector-tab]')?.dataset.inspectorTab
    if (!from) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      event.stopPropagation()
      if (from !== currentId) onSelectTab(from)
      return
    }
    const next = inspectorTabKey(event.key, selectableIds, from)
    if (!next) return
    event.preventDefault()
    event.stopPropagation()
    setFocusedTabId(next)
    focusTabButton(next)
  }

  const handleTabListBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusedTabId(currentId)
  }

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (gestures?.matches('global.wheelZoom', event)) return
    const strip = event.currentTarget
    if (strip.scrollWidth <= strip.clientWidth) return
    // Native Shift+wheel or horizontal trackpad supplies deltaX; map plain vertical wheel deltaY to horizontal scroll.
    // React's onWheel is passive, so scrollLeft updates directly without calling preventDefault (matching ResultsTabs).
    if (event.deltaX !== 0 || event.deltaY === 0) return
    const unit = event.deltaMode === 2 ? strip.clientWidth : event.deltaMode === 1 ? inspectorStripFade : 1
    strip.scrollLeft += event.deltaY * unit
    syncStrip(false)
  }

  const stepScroll = (direction: -1 | 1) => {
    const strip = stripRef.current
    if (!strip) return
    const delta = stepScrollDelta(strip.clientWidth, direction)
    const reduced = strip.ownerDocument.documentElement.classList.contains(reducedMotionClass)
    if (typeof strip.scrollBy === 'function') {
      strip.scrollBy({ left: delta, behavior: reduced ? 'instant' : 'smooth' })
    } else {
      strip.scrollLeft += delta
    }
    syncStrip(false)
  }

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setMenuOpen(false)
      moreButtonRef.current?.focus({ preventScroll: true })
      return
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') ?? [])]
    if (!items.length) return
    const active = event.currentTarget.ownerDocument.activeElement as HTMLButtonElement | null
    const index = active ? items.indexOf(active) : -1
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[(index + 1 + items.length) % items.length].focus({ preventScroll: true })
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      items[(index - 1 + items.length) % items.length].focus({ preventScroll: true })
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0].focus({ preventScroll: true })
    } else if (event.key === 'End') {
      event.preventDefault()
      items[items.length - 1].focus({ preventScroll: true })
    }
  }

  const handleMenuBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null
    if (next && (event.currentTarget.contains(next) || moreButtonRef.current?.contains(next))) return
    setMenuOpen(false)
  }

  const chooseFromMenu = (tabId: string) => {
    setMenuOpen(false)
    if (tabId !== currentId) onSelectTab(tabId)
    setFocusedTabId(tabId)
    // Popout-safe frame callback with unmount cleanup to reveal and focus the chosen tab once rendered.
    pendingFrameRef.current?.()
    let cancelled = false
    pendingFrameRef.current = () => { cancelled = true }
    requestFrame(() => {
      if (cancelled) return
      pendingFrameRef.current = undefined
      syncStrip(true)
      focusTabButton(tabId, true)
    })
  }

  const [containerWidth, setContainerWidth] = useState<number | undefined>(undefined)
  // The tab the overlay was opened over: another one closes it, so it never covers the page it led to.
  const [overlayTab, setOverlayTab] = useState<string>()
  const vitalsToggleRef = useRef<HTMLButtonElement>(null)
  const vitalsOverlayRef = useRef<HTMLElement>(null)

  const showShortcutCues = surface === 'peek' || (modHeld && hasFocus)
  const hiddenCount = offEdge.size
  const selectedHidden = offEdge.has(currentId) ? currentTab?.title : undefined
  const narrow = containerWidth !== undefined && containerWidth <= vitalsLimits.narrowHideWidth
  const overlayMode = !!vitals && !narrow && vitalsOverlayWidth !== undefined && containerWidth !== undefined && containerWidth <= vitalsOverlayWidth
  const showOverlay = overlayMode && overlayTab !== undefined && overlayTab === currentId
  useEffect(() => { if (!showOverlay) setOverlayTab(undefined) }, [showOverlay])
  // A link in it, or a wider frame, closes it under the focus, which then goes to the page's tab.
  const overlayShown = useRef(false)
  useLayoutEffect(() => {
    const closed = overlayShown.current && !showOverlay
    overlayShown.current = showOverlay
    if (!closed || !hadFocusRef.current) return
    const doc = localRootRef.current?.ownerDocument, active = doc?.activeElement
    if (!active || active === doc?.body) focusTabButton(currentId, true)
  }, [showOverlay, currentId, focusTabButton])
  const showVitals = !!vitals && vitalsOpen && !narrow && !overlayMode
  const vitalsVisible = showVitals || showOverlay
  useEffect(() => {
    if (!showOverlay) return
    const doc = localRootRef.current?.ownerDocument ?? document
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null
      if (!target) return
      if (vitalsOverlayRef.current?.contains(target) || vitalsToggleRef.current?.contains(target)) return
      setOverlayTab(undefined)
    }
    doc.addEventListener('pointerdown', onPointerDown, true)
    return () => doc.removeEventListener('pointerdown', onPointerDown, true)
  }, [showOverlay])
  const toggleVitals = () => {
    if (overlayMode) setOverlayTab(showOverlay ? undefined : currentId)
    else onVitalsOpenChange?.(!vitalsOpen)
  }
  const hideOverlay = () => {
    setOverlayTab(undefined)
    vitalsToggleRef.current?.focus({ preventScroll: true })
  }
  const handleRootKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (showOverlay && event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      event.stopPropagation()
      hideOverlay()
      return
    }
    onKeyDown?.(event)
  }
  const vitalsToggle = vitals && (onVitalsOpenChange || overlayMode) && !narrow ? (
    <button ref={vitalsToggleRef} type="button" className="document-verb inspector-vitals-toggle" aria-pressed={vitalsVisible}
      aria-controls={`${id}-vitals`} aria-label={vitalsVisible ? `Hide ${vitalsTitle} Panel` : `Show ${vitalsTitle} Panel`}
      title={vitalsVisible ? `Hide ${vitalsTitle}` : `Show ${vitalsTitle}`}
      onClick={toggleVitals}>
      <Icon name="layout" /><span className="document-verb-label">{vitalsTitle}</span>
    </button>
  ) : undefined

  const headerTools = tools || vitalsToggle ? <>{tools}{vitalsToggle}</> : undefined

  return <div ref={setRoot} className={['document-frame inspector-frame', className].filter(Boolean).join(' ')} role={role}
    aria-modal={ariaModal} aria-label={ariaLabel} aria-labelledby={ariaLabel ? undefined : `${id}-title`}
    tabIndex={tabIndex} style={style}
    data-document-frame={id} data-object-inspector={shortcutScope ? id : undefined} data-inspector-surface={surface}
    data-mod-held={showShortcutCues || undefined} {...attributes}
    onFocusCapture={handleRootFocus} onBlurCapture={handleRootBlur} onKeyDown={handleRootKeyDown}>
    <DocumentHeader id={id} title={title} crumbs={crumbs} subtitle={subtitle} state={state} tools={headerTools} verbs={verbs} />
    {surface === 'full' && kpis.length > 0 && <dl className="inspector-kpi-strip" aria-label="Key metrics">
      {kpis.map(kpi => (
        <div key={kpi.id} className="inspector-kpi-item" data-fill={kpi.fill || undefined} title={kpi.pending ? undefined : kpi.title ?? `${kpi.label}: ${kpi.value}`}>
          <dt className="inspector-kpi-label">{kpi.label}</dt>
          <dd className="inspector-kpi-value" data-reserve={kpi.reserve}>
            {kpi.pending ? <span className="inspector-kpi-wait"><span className="visually-hidden">Loading…</span>{'\u00a0'}</span> : <span>{kpi.value}</span>}
            {kpi.sub && <span className="inspector-kpi-sub">{kpi.sub}</span>}
            {kpi.ratio && kpi.ratio.length > 0 && <RatioBar mini segments={kpi.ratio} ariaLabel={`${kpi.label}: ${kpi.value}`} />}
          </dd>
        </div>
      ))}
    </dl>}
    {banner && <div className="document-banner">{banner}</div>}
    {hasTabs && <div ref={tabBarRef} className="inspector-tab-bar"
      data-clip-start={clip.start || undefined} data-clip-end={clip.end || undefined} data-overflow={clip.overflow || undefined}>
      <div className="inspector-tab-strip-wrap">
        <div ref={stripRef} className="inspector-tab-strip" role="tablist" aria-label="Object sections"
          onKeyDown={handleTabListKeyDown} onBlur={handleTabListBlur} onScroll={() => syncStrip(false)} onWheel={handleWheel}>
          {tabs.map((tab, index) => {
            const selected = tab.id === currentId
            const digit = tabShortcutDigit(index, tabs.length)
            const shortcut = digit !== undefined ? tabShortcutLabel(digit, platform) : undefined
            const tooltip = [tab.title, tab.modified ? 'Modified' : undefined, tab.problem && problemWords[tab.problem].tooltip, shortcut].filter(Boolean).join(' · ')
            return <button key={tab.id} type="button" role="tab" className="inspector-tab page-tab"
              id={tabDomId(id, tab.id)} data-inspector-tab={tab.id}
              aria-selected={selected} aria-controls={`${id}-panel`}
              tabIndex={tab.id === rovingId ? 0 : -1} disabled={tab.disabled} title={tooltip}
              onClick={() => { if (!tab.disabled && tab.id !== currentId) onSelectTab(tab.id) }}>
              {props.leadingShortcuts && digit !== undefined && <span className="inspector-tab-idx" aria-hidden="true">{digit}</span>}
              {/* Property sheets share the trailing space between the digit and the problem mark. Peek leaves it for the mark. */}
              <span className="inspector-tab-mark" data-problem={tab.problem} aria-hidden="true">
                {!props.leadingShortcuts && digit !== undefined && <span className="inspector-tab-idx">{digit}</span>}
                {tab.problem && <Icon name={tab.problem} />}
              </span>
              <span className="inspector-tab-label tab-label" data-label={tab.title}>{tab.title}</span>
              {tab.count === undefined && tab.countRoom && <span className="inspector-tab-count" data-room="" aria-hidden="true" />}
              {tab.count !== undefined && <span className="inspector-tab-count" data-room={tab.countRoom ? '' : undefined}>
                {tab.countLabel
                  ? <><span aria-hidden="true">{formatTabCount(tab.count)}</span><span className="visually-hidden"> ({tab.countLabel})</span></>
                  : <span>{formatTabCount(tab.count)}</span>}
              </span>}
              {tab.modified && <><span className="inspector-tab-dot" aria-hidden="true" /><span className="visually-hidden"> (modified)</span></>}
              {tab.problem && <span className="visually-hidden"> ({problemWords[tab.problem].name})</span>}
            </button>
          })}
        </div>
      </div>
      {clip.overflow && <div className="inspector-tab-overflow">
        <button type="button" className="inspector-tab-nav" aria-label="Scroll Tabs Left" title="Scroll Tabs Left"
          disabled={!clip.start} onClick={() => stepScroll(-1)}>
          <Icon name="chevron-left" />
        </button>
        <button type="button" className="inspector-tab-nav" aria-label="Scroll Tabs Right" title="Scroll Tabs Right"
          disabled={!clip.end} onClick={() => stepScroll(1)}>
          <Icon name="chevron-right" />
        </button>
        <button ref={moreButtonRef} type="button" className="inspector-tab-more"
          aria-haspopup="menu" aria-expanded={menuOpen} data-holds-selected={selectedHidden !== undefined || undefined}
          aria-label={hiddenCount > 0 ? `More Tabs (${formatCount(hiddenCount)} hidden${selectedHidden ? `, with the current one, ${selectedHidden}` : ''})` : 'All Tabs'}
          title={hiddenCount > 0 ? `All sections (${formatCount(hiddenCount)} hidden${selectedHidden ? `, with the current one, ${selectedHidden}` : ''})` : 'All sections'}
          onClick={() => setMenuOpen(open => !open)}>
          <span>{hiddenCount > 0 ? `+${formatCount(hiddenCount)}` : 'All'}</span>
          <Icon name="chevron-down" />
        </button>
      </div>}
      {menuOpen && clip.overflow && <div ref={menuRef} className="inspector-tab-menu" role="menu" aria-label="Object sections"
        onKeyDown={handleMenuKeyDown} onBlur={handleMenuBlur}>
        {tabs.map((tab, index) => {
          const selected = tab.id === currentId
          const digit = tabShortcutDigit(index, tabs.length)
          const shortcut = digit !== undefined ? tabShortcutLabel(digit, platform) : undefined
          return <button key={tab.id} type="button" role="menuitemradio" className="inspector-tab-menu-item"
            aria-checked={selected} disabled={tab.disabled} onClick={() => chooseFromMenu(tab.id)}>
            <span className="inspector-tab-menu-label">{tab.title}</span>
            {tab.count !== undefined && <span className="inspector-tab-menu-count">
              {tab.countLabel
                ? <><span aria-hidden="true">{formatTabCount(tab.count)}</span><span className="visually-hidden"> ({tab.countLabel})</span></>
                : <span>{formatTabCount(tab.count)}</span>}
            </span>}
            {tab.modified && <><span className="inspector-tab-dot" aria-hidden="true" /><span className="visually-hidden"> (modified)</span></>}
            {tab.problem && <span className="inspector-tab-menu-problem" data-problem={tab.problem}><Icon name={tab.problem} /><span className="visually-hidden"> ({problemWords[tab.problem].name})</span></span>}
            {shortcut && <span className="inspector-tab-menu-key">{shortcut}</span>}
          </button>
        })}
      </div>}
    </div>}
    <ResizableSplit
      className="inspector-split"
      sashClassName="inspector-vitals-sash"
      railClassName="inspector-vitals-rail"
      railAs="aside"
      railId={`${id}-vitals`}
      railLabel={vitalsTitle}
      side="right"
      defaultWidth={defaultInspectorVitals[surface].width}
      minWidth={vitalsLimits.minWidth}
      maxWidth={vitalsLimits.maxWidth}
      minOtherWidth={0}
      maxShare={vitalsLimits.maxShare}
      step={vitalsLimits.step}
      shiftStep={vitalsLimits.step * 2}
      railOpen={showVitals}
      label={`Resize ${vitalsTitle} panel`}
      width={vitalsWidth ?? defaultInspectorVitals[surface].width}
      onWidthChange={onVitalsWidthChange}
      onWidthReset={onVitalsWidthReset}
      onContainerWidthChange={setContainerWidth}
      onPointerLeave={() => clearHints?.('hovered')}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) clearHints?.('focused') }}
      rail={<>
        <div className="inspector-vitals-head">
          <span className="inspector-vitals-title">{vitalsTitle}</span>
          {/* Peek's own Close is right above it, and the header's toggle hides the rail there. */}
          {surface === 'full' && onVitalsOpenChange && <button type="button" className="icon-button inspector-vitals-close"
            aria-label={`Hide ${vitalsTitle} Panel`} title={`Hide ${vitalsTitle}`}
            onClick={() => onVitalsOpenChange(false)}>
            <Icon name="close" />
          </button>}
        </div>
        <div className="inspector-vitals-body">{vitals}</div>
      </>}
    >
      {tabs.map(tab => {
        const selected = tab.id === currentId
        if (!selected && !tab.keepMounted) return null
        return <div key={tab.id} id={selected ? `${id}-panel` : undefined} role="tabpanel" aria-labelledby={tabDomId(id, tab.id)}
          hidden={!selected}
          className={tab.layout === 'fill' ? 'inspector-pane-fill' : 'inspector-pane-flow'}>
          {tab.content}
        </div>
      })}
      {showOverlay && <aside ref={vitalsOverlayRef} id={`${id}-vitals`} aria-label={vitalsTitle} className="inspector-vitals-rail inspector-vitals-overlay"
        style={{ '--inspector-vitals-width': `${vitalsWidth ?? defaultInspectorVitals[surface].width}px` } as CSSProperties}
        onClick={event => { if ((event.target as Element).closest('[data-vitals-link]')) setOverlayTab(undefined) }}
        onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); hideOverlay() } }}>
        <div className="inspector-vitals-head">
          <span className="inspector-vitals-title">{vitalsTitle}</span>
          <button type="button" className="icon-button inspector-vitals-close" aria-label={`Hide ${vitalsTitle} Panel`} title={`Hide ${vitalsTitle}`} onClick={hideOverlay}>
            <Icon name="close" />
          </button>
        </div>
        <div className="inspector-vitals-body">{vitals}</div>
      </aside>}
    </ResizableSplit>
    {hint}
    {script && <ScriptDrawer id={id} open={scriptOpen} size={scriptSize} {...script}
      onToggle={onScriptToggle ?? (() => {})} onResize={onScriptResize ?? (() => {})} />}
  </div>
}

export interface ObjectInspectorFrameProps extends Omit<ObjectInspectorFrameViewProps, 'verbs'> {
  /** Optional leading non-catalogue header verbs placed right after the Vitals toggle and before catalogue verbs. */
  readonly leadingVerbs?: readonly HeaderVerb[]
  readonly verbs?: readonly Verb[]
  /** Optional trailing non-catalogue header verbs (for example Peek Card's Close button). */
  readonly extraVerbs?: readonly HeaderVerb[]
}

/**
 * Connected `ObjectInspectorFrame`: resolves header verbs from the command catalogue, connects Vitals rail state to
 * `workbench.inspector` (persisted separately for `full` vs `peek`), follows modifier-hold state for shortcut badges,
 * and registers the frame for focus-scoped `Ctrl+1`–`9` tab switching.
 */
export default function ObjectInspectorFrame({ leadingVerbs, verbs = [], extraVerbs, surface = 'full', ...props }: ObjectInspectorFrameProps) {
  const workbench = useWorkbench()
  const resolvedVerbs = useHeaderVerbs(verbs)
  const allVerbs = leadingVerbs?.length || extraVerbs?.length
    ? [...(leadingVerbs ?? []), ...resolvedVerbs, ...(extraVerbs ?? [])]
    : resolvedVerbs
  const surfacePrefs = useServiceSelector(workbench.inspector.vitals, vitals => vitals[surface])
  const frameRef = useRef<HTMLDivElement | null>(null)
  const [focusWithin, setFocusWithin] = useState(false)
  const watchModHeld = surface === 'full' && props.modHeld === undefined && focusWithin
  const subscribeModHeld = useCallback((listener: () => void) => watchModHeld ? workbench.inspector.modHeld.subscribe(listener) : () => {}, [watchModHeld, workbench.inspector.modHeld])
  const readModHeld = useCallback(() => watchModHeld ? workbench.inspector.modHeld.getSnapshot() : false, [watchModHeld, workbench.inspector.modHeld])
  const modHeld = useSyncExternalStore(subscribeModHeld, readModHeld, () => false)
  const latest = useRef({ tabs: props.tabs, activeTab: props.activeTab, onSelectTab: props.onSelectTab })
  latest.current = { tabs: props.tabs, activeTab: props.activeTab, onSelectTab: props.onSelectTab }

  const combinedRef = useCallback((node: HTMLDivElement | null) => {
    frameRef.current = node
    assignRef(props.rootRef, node)
  }, [props.rootRef])

  useEffect(() => {
    const element = frameRef.current
    if (!element) return
    const registration = workbench.inspector.registerFrame(element, target => {
      const { tabs, activeTab, onSelectTab } = latest.current
      const index = resolveTabShortcutTarget(target, tabs.length)
      if (index === undefined) return false
      const tab = tabs[index]
      if (!tab || tab.disabled) return false
      if (tab.id !== activeTab) onSelectTab(tab.id)
      return true
    })
    if (surface !== 'full' || props.modHeld !== undefined) {
      setFocusWithin(false)
      return () => registration.dispose()
    }
    const ownerDoc = element.ownerDocument
    setFocusWithin(element.contains(ownerDoc.activeElement))
    const onFocusIn = () => setFocusWithin(true)
    const onFocusOut = (event: globalThis.FocusEvent) => {
      const next = event.relatedTarget as Node | null
      if (!next || !element.contains(next)) setFocusWithin(false)
    }
    element.addEventListener('focusin', onFocusIn)
    element.addEventListener('focusout', onFocusOut)
    return () => {
      element.removeEventListener('focusin', onFocusIn)
      element.removeEventListener('focusout', onFocusOut)
      registration.dispose()
    }
  }, [workbench.inspector, surface, props.modHeld])

  return <ObjectInspectorFrameView
    {...props}
    rootRef={combinedRef}
    surface={surface}
    verbs={allVerbs}
    platform={props.platform ?? workbench.platform}
    gestures={props.gestures ?? workbench.gestures}
    modHeld={props.modHeld ?? modHeld}
    shortcutScope={props.shortcutScope ?? true}
    vitalsOpen={props.vitalsOpen ?? surfacePrefs.open}
    vitalsWidth={props.vitalsWidth ?? surfacePrefs.width}
    onVitalsOpenChange={props.onVitalsOpenChange ?? (open => workbench.inspector.setVitals(surface, { open }))}
    onVitalsWidthChange={props.onVitalsWidthChange ?? (width => workbench.inspector.setVitals(surface, { width }))}
    onVitalsWidthReset={props.onVitalsWidthReset ?? (() => workbench.inspector.resetVitalsWidth(surface))}
  />
}
