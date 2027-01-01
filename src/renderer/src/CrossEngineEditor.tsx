import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { editor } from 'monaco-editor'
import { checkCrossEngineReadOnly, parseCrossEngineSql, type ReadOnlyViolation } from '../../shared/multi-query'
import type { ProviderId } from '../../shared/providers'
import { useServiceSelector, useWorkbench } from './core/WorkbenchContext'
import { observeResize, windowOf } from './core/windows'
import { createQueryEditor, type QueryEditorInstance } from './editor/create-editor'
import { AreaContext } from './editor-groups/EditorArea'
import Icon from './Icon'
import { useRunStarting } from './results/use-running-look'
import { requestMultiTargetPopover, resolveMultiTargets, type ResolvedTargetVisual } from './MultiTargetPopover'

/** Dedicated Monaco marker owner for the live Cross-Engine read-only guard. */
export const crossEngineGuardOwner = 'varia-cross-engine-guard'
/** Debounce delay (ms) before re-evaluating live read-only diagnostics on typing. */
export const crossEngineGuardDebounceMs = 150
/** Container width (px) at or below which Dual-Dialect Split auto-stacks Transact-SQL above GoogleSQL. */
export const crossEngineStackBreakpointPx = 680
/** The least a target chip with a longer name shrinks to, wider for one that keeps the word Disconnected whole beside its name. */
const chipMin = 104, offlineChipMin = 184
/** Comfortable width for a chip showing both server and database before shortening "+ Add / Change" to an icon button. */
const comfyChip = 168, comfyOfflineChip = 228
/** Minimum readable width (px) for a truncated database suffix inside a target chip before omitting it. */
export const targetChipMinDbWidth = 40
/** Room for "+99", the picker button (full or compact icon) after the chips, and the gap between two of them. */
const moreRoom = 36, addRoom = 104, compactAddRoom = 26, chipGap = 4

/** Whether the target chip row is tight enough to shorten "+ Add / Change" to a compact icon button. */
export function isTargetRowTight(offline: readonly boolean[], width: number): boolean {
  if (width <= 0 || offline.length === 0) return false
  let needed = addRoom
  for (const lost of offline) needed += (lost ? comfyOfflineChip : comfyChip) + chipGap
  return width < needed
}

/** How many of a pane's target chips fit on its one row of `width` px; the rest fold into "+N". All of them before a width is known. */
export function visibleTargetChips(offline: readonly boolean[], width: number): number {
  if (width <= 0) return offline.length
  const fits = (room: number) => {
    let used = 0, count = 0
    for (const lost of offline) {
      used += (lost ? offlineChipMin : chipMin) + chipGap
      if (used > room) break
      count++
    }
    return count
  }
  const pickerRoom = isTargetRowTight(offline, width) ? compactAddRoom : addRoom
  const all = fits(width - pickerRoom)
  return all === offline.length ? all : fits(width - pickerRoom - moreRoom - chipGap)
}

/** A chip's parts at their full width: the server name, the database, and the rest (dot, buttons, padding, border). */
export interface TargetChipSize { readonly name: number; readonly database: number; readonly rest: number; readonly offline: boolean }
export interface TargetChipFit { readonly width: number; readonly database: boolean }

const sum = (widths: readonly number[]) => widths.reduce((all, width) => all + width, 0)

/** The most `size` can be, from `from` to `to`, while `total` stays within `room`. `total` grows with it. */
function largestWithin(from: number, to: number, room: number, total: (size: number) => number): number {
  let low = from, high = to
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (total(middle) <= room) low = middle
    else high = middle - 1
  }
  return low
}

/** Shares `room` between parts that want their `whole` width and must get their `least`: the widest shorten to one width, and no pixel is left over. */
function shareRoom(whole: readonly number[], least: readonly number[], room: number): number[] {
  const at = (size: number) => whole.map((width, index) => Math.max(least[index]!, Math.min(width, size)))
  const widths = at(largestWithin(0, Math.max(0, ...whole), room, size => sum(at(size))))
  let spare = room - sum(widths)
  return widths.map((width, index) => width < whole[index]! && spare-- > 0 ? width + 1 : width)
}

/**
 * Shares a row's `room` between its chips. Server names come first: a database shows only once every name is whole, and only where
 * it can be read (whole, or `targetChipMinDbWidth` of it). With too little room for the names, the longest give way first; with too
 * little for the databases, the ones that need least are whole first.
 */
export function fitTargetChips(chips: readonly TargetChipSize[], room: number): readonly TargetChipFit[] {
  const bare = chips.map(chip => Math.ceil(chip.name + chip.rest))
  if (sum(bare) > room) {
    // A chip never needs more than its whole name, so a short one leaves its room to the others.
    const least = chips.map((chip, index) => Math.min(bare[index]!, chip.offline ? offlineChipMin : chipMin))
    return shareRoom(bare, least, room).map(width => ({ width, database: false }))
  }
  const spare = room - sum(bare)
  /** What a chip grows by to show `size` px of its database. */
  const growth = (index: number, size: number) => Math.ceil(chips[index]!.name + chips[index]!.rest + chipGap + Math.min(chips[index]!.database, size)) - bare[index]!
  const least = chips.map(() => 0), whole = chips.map(() => 0)
  const grow = (index: number, to: number) => {
    if (sum(least) - least[index]! + to > spare) return false
    least[index] = to
    return true
  }
  const shown = chips.map((_, index) => grow(index, growth(index, targetChipMinDbWidth)))
  const byNeed = [...chips.keys()].filter(index => shown[index]).sort((a, b) => chips[a]!.database - chips[b]!.database)
  for (const index of byNeed) {
    whole[index] = growth(index, Infinity)
    grow(index, whole[index]!)
  }
  return shareRoom(whole, least, spare).map((width, index) => ({ width: bare[index]! + width, database: shown[index]! }))
}

export interface CrossEngineViolation extends ReadOnlyViolation {
  readonly dialect: ProviderId
}

export interface CrossEngineGuardState {
  readonly sqlViolations: readonly CrossEngineViolation[]
  readonly bqViolations: readonly CrossEngineViolation[]
  readonly parseError?: string
}

const offsetViolation = (violation: ReadOnlyViolation, startLine: number, dialect: ProviderId): CrossEngineViolation => ({
  ...violation,
  line: violation.line + startLine - 1,
  endLine: violation.endLine + startLine - 1,
  dialect
})

/** Evaluates read-only guard violations for a Cross-Engine tab in either Split or canonical `-- #Dialect` File mode. */
export function evaluateCrossEngineGuard(input: {
  readonly crossView: 'split' | 'file'
  readonly primaryText: string
  readonly secondaryText?: string
}): CrossEngineGuardState {
  if (input.crossView === 'file') {
    const parsed = parseCrossEngineSql(input.primaryText)
    if (!parsed.ok) return { sqlViolations: [], bqViolations: [], parseError: parsed.reason }
    const sqlViolations = checkCrossEngineReadOnly(parsed.sqlserver, 'sqlserver')
      .map(violation => offsetViolation(violation, parsed.sqlServerStartLine, 'sqlserver'))
    const bqViolations = checkCrossEngineReadOnly(parsed.bigquery, 'bigquery')
      .map(violation => offsetViolation(violation, parsed.bigQueryStartLine, 'bigquery'))
    return { sqlViolations, bqViolations }
  }
  const sqlViolations = checkCrossEngineReadOnly(input.primaryText, 'sqlserver')
    .map(violation => ({ ...violation, dialect: 'sqlserver' as const }))
  const bqViolations = checkCrossEngineReadOnly(input.secondaryText ?? '', 'bigquery')
    .map(violation => ({ ...violation, dialect: 'bigquery' as const }))
  return { sqlViolations, bqViolations }
}

/** Converts read-only guard violations to Monaco marker data under `crossEngineGuardOwner`. */
export function toGuardMarkers(violations: readonly ReadOnlyViolation[], severity = 8): editor.IMarkerData[] {
  return violations.map(violation => ({
    severity,
    message: violation.message,
    startLineNumber: violation.line,
    startColumn: violation.column,
    endLineNumber: violation.endLine,
    endColumn: violation.endLine === violation.line
      ? Math.max(violation.endColumn, violation.column + 1)
      : Math.max(violation.endColumn, 1),
    source: 'Cross-Engine Read-Only Guard',
    code: 'READ_ONLY_VIOLATION'
  }))
}

/** Collapses one or more violations in a pane into one calm summary sentence. */
export function formatGuardSummary(violations: readonly ReadOnlyViolation[]): string {
  if (!violations.length) return ''
  const first = violations[0]!
  const count = violations.length
  return `Read-only guard (${count} blocked, first on Line ${first.line}): ${first.message}`
}

export interface CrossEngineEditorProps {
  readonly tabId: string
  readonly visible: boolean
  /** Slot ref owned by EditorArea's DocumentPanel for mounting the group's primary Monaco editor. */
  readonly primarySlotRef: RefObject<HTMLDivElement | null>
  /** Called when focus enters either pane so inactive split groups activate cleanly. */
  readonly onActivate?: () => void
  /** Optional hook invoked when the user clicks "Open in SQL Server tab" or "Open in BigQuery tab" in a guard strip. */
  readonly onOpenInSingleEngine?: (dialect: ProviderId, sql: string) => void
}

/** Lays the editor out in the room it now has. A strip that came under it takes its last lines: the caret's line, if it was in
 *  view, is brought back just above the strip, so what is typed is never typed out of sight. */
export function layoutKeepingCaret(instance: editor.IStandaloneCodeEditor | undefined): void {
  if (!instance?.layout) return
  /** How far the caret's line runs past the last one drawn whole; undefined with the line out of view. */
  const past = () => {
    const position = instance.getPosition?.(), place = position && instance.getScrolledVisiblePosition?.(position)
    if (!place || place.top < 0) return undefined
    // The scrollbar's height is what one would take: only lines too long for the pane bring it.
    const { height, contentWidth, horizontalScrollbarHeight } = instance.getLayoutInfo()
    return place.top + place.height - (height - (instance.getScrollWidth() > contentWidth ? horizontalScrollbarHeight : 0))
  }
  const before = past()
  instance.layout()
  if (before === undefined || before > 0) return
  const covered = past()
  if (covered !== undefined && covered > 0) instance.setScrollTop(instance.getScrollTop() + covered, 1)
}

/** Moves a persistent Monaco slot element without detaching it when Chromium's atomic `moveBefore` is available. */
function moveSlotElement(target: HTMLElement, slot: HTMLElement): void {
  if (slot.parentElement === target && target.lastElementChild === slot) return
  const move = (target as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void }).moveBefore
  if (typeof move === 'function' && slot.isConnected && target.isConnected && slot.ownerDocument === target.ownerDocument) {
    try { move.call(target, slot, null); return } catch { /* Fall back to append when moveBefore cannot cross a boundary. */ }
  }
  target.append(slot)
}

/**
 * Dual-Dialect Split (`Transact-SQL` | `GoogleSQL`) and canonical `-- #Dialect` File editor for Cross-Engine SELECT
 * tabs. Keeps one stable primary Monaco slot DOM element across visibility and Split/File transitions so tab switches
 * never detach the group's primary Monaco instance, while hidden tabs unmount the body (disposing the secondary Monaco
 * editor and holding zero store subscriptions).
 */
export default function CrossEngineEditor(props: CrossEngineEditorProps) {
  const [manualStacked, setManualStacked] = useState<boolean | undefined>(undefined)
  const rootRef = useRef<HTMLDivElement>(null)
  const parkRef = useRef<HTMLDivElement>(null)
  const stableSlotRef = useRef<HTMLDivElement | null>(null)

  const ensureSlot = useCallback((doc: Document): HTMLDivElement => {
    let node = stableSlotRef.current
    if (!node || node.ownerDocument !== doc) {
      node = doc.createElement('div')
      node.className = 'editor-container cross-engine-editor-slot'
      stableSlotRef.current = node
    }
    node.dataset.documentId = props.tabId
    return node
  }, [props.tabId])

  const parkSlot = useCallback(() => {
    const park = parkRef.current, slot = stableSlotRef.current
    if (park && slot && slot.parentElement !== park) {
      delete slot.dataset.crossDialect
      moveSlotElement(park, slot)
    }
  }, [])

  // Create and park the persistent primary slot once on mount; leave `primarySlotRef.current` null while hidden so
  // Dockview's synchronous `onDidVisibilityChange` cannot mount Monaco into a hidden 0×0 slot before React commits.
  useLayoutEffect(() => {
    const park = parkRef.current
    if (!park) return
    const slot = ensureSlot(park.ownerDocument)
    if (!slot.parentElement) park.append(slot)
    return () => {
      if (props.primarySlotRef.current === slot) props.primarySlotRef.current = null
      slot.remove()
      if (stableSlotRef.current === slot) stableSlotRef.current = null
    }
    // `tabId` updates `dataset.documentId` in the effect below without recreating the slot DOM node.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.primarySlotRef])

  useLayoutEffect(() => {
    if (stableSlotRef.current) stableSlotRef.current.dataset.documentId = props.tabId
  }, [props.tabId])

  useLayoutEffect(() => {
    if (!props.visible) {
      parkSlot()
      if (props.primarySlotRef.current === stableSlotRef.current) props.primarySlotRef.current = null
      if (rootRef.current) delete rootRef.current.dataset.crossView
    }
  }, [props.visible, parkSlot, props.primarySlotRef])

  return <div className="cross-engine-editor" ref={rootRef} data-tab-id={props.tabId} hidden={!props.visible}>
    <div ref={parkRef} hidden />
    {props.visible && <CrossEngineEditorBody
      {...props}
      rootRef={rootRef}
      ensureSlot={ensureSlot}
      parkSlot={parkSlot}
      manualStacked={manualStacked}
      setManualStacked={setManualStacked}
    />}
  </div>
}

function CrossEngineEditorBody({
  tabId, visible, primarySlotRef, rootRef, ensureSlot, parkSlot, onActivate, onOpenInSingleEngine, manualStacked, setManualStacked
}: CrossEngineEditorProps & {
  readonly rootRef: RefObject<HTMLDivElement | null>
  readonly ensureSlot: (doc: Document) => HTMLDivElement
  readonly parkSlot: () => void
  readonly manualStacked: boolean | undefined
  readonly setManualStacked: (value: boolean | undefined) => void
}) {
  const area = useContext(AreaContext)
  const areaRef = useRef(area)
  areaRef.current = area
  const onActivateRef = useRef(onActivate)
  onActivateRef.current = onActivate
  const workbench = useWorkbench()
  const { documents, connections: connectionService, targets: targetService, queries, theme, monaco } = workbench
  const tab = useServiceSelector(documents, snapshot => snapshot.documents.find(doc => doc.id === tabId))
  const busy = useServiceSelector(documents, snapshot => snapshot.busy)
  const running = useServiceSelector(queries, snapshot => !!snapshot[tabId]?.running)
  useServiceSelector(theme, snapshot => snapshot.active)
  const targetConnIds = useMemo(
    () => new Set((tab?.multiTargets ?? []).map(target => target.connectionId).filter((id): id is string => !!id)),
    [tab?.multiTargets]
  )
  const targetIds = useMemo(
    () => new Set((tab?.multiTargets ?? []).map(target => target.targetId).filter((id): id is string => !!id)),
    [tab?.multiTargets]
  )
  const connRev = useServiceSelector(connectionService, list =>
    list.filter(conn => targetConnIds.has(conn.id) || (!!conn.targetId && targetIds.has(conn.targetId)))
      .map(conn => `${conn.id}:${conn.targetId ?? ''}:${conn.lost ? 1 : 0}:${conn.lifecycle?.state ?? ''}:${conn.displayName ?? ''}:${conn.server}:${conn.database}:${conn.color ?? ''}:${conn.environment ?? conn.options.environment ?? ''}`)
      .join('|')
  )
  const rememberedRev = useServiceSelector(targetService, list =>
    list.filter(item => targetIds.has(item.id))
      .map(item => `${item.id}:${item.details.displayName ?? ''}:${item.options.provider === 'bigquery' ? item.options.project : item.options.server}:${item.details.color ?? ''}:${item.details.environment ?? ''}`)
      .join('|')
  )

  const crossView: 'split' | 'file' = tab?.crossView === 'file' ? 'file' : 'split'
  const activePane: 'primary' | 'secondary' = tab?.activePane === 'secondary' ? 'secondary' : 'primary'
  const locked = running || busy
  const starting = useRunStarting(tabId)

  const barRef = useRef<HTMLDivElement>(null)
  const primaryHostRef = useRef<HTMLDivElement>(null)
  const fileHostRef = useRef<HTMLDivElement>(null)
  const secondarySlotRef = useRef<HTMLDivElement>(null)
  const secondaryEditorRef = useRef<QueryEditorInstance | null>(null)
  const [containerWidth, setContainerWidth] = useState(0)
  const [switchError, setSwitchError] = useState<{ readonly target: 'split' | 'file'; readonly reason: string } | undefined>(undefined)
  const [guard, setGuard] = useState<CrossEngineGuardState>({ sqlViolations: [], bqViolations: [] })
  const nextIndexRef = useRef<{ sqlserver: number; bigquery: number; file: number }>({ sqlserver: 0, bigquery: 0, file: 0 })

  const autoStacked = containerWidth > 0 && containerWidth <= crossEngineStackBreakpointPx
  const stacked = manualStacked ?? autoStacked

  const hasTab = !!tab
  useLayoutEffect(() => {
    const node = rootRef.current ?? barRef.current?.parentElement ?? null
    if (node) node.dataset.crossView = crossView
  }, [crossView, rootRef])

  // Move the persistent primary slot element into the dedicated Split or File host without colliding with React siblings.
  useLayoutEffect(() => {
    if (!hasTab) return
    const target = crossView === 'split' ? primaryHostRef.current : fileHostRef.current
    if (!target) return
    const slot = ensureSlot(target.ownerDocument)
    primarySlotRef.current = slot
    if (crossView === 'split') slot.dataset.crossDialect = 'sqlserver'
    else delete slot.dataset.crossDialect
    moveSlotElement(target, slot)
    documents.editorOf(tabId, 'primary')?.layout?.()
    return () => { parkSlot() }
  }, [crossView, tabId, hasTab, ensureSlot, parkSlot, primarySlotRef, documents])

  // Observe container width for responsive auto-stacking <= 680 px.
  useLayoutEffect(() => {
    const node = rootRef.current ?? barRef.current?.parentElement ?? null
    if (!node) return
    const update = () => {
      const width = node.clientWidth
      if (width > 0) setContainerWidth(width)
    }
    update()
    const resize = observeResize(node, update)
    return () => resize.dispose()
  }, [rootRef, hasTab])

  // Mount, bind, and dispose the secondary Monaco editor in Split mode while this tab is visible.
  useLayoutEffect(() => {
    if (crossView !== 'split') return
    const slot = secondarySlotRef.current
    if (!slot || !monaco?.editor?.create) return
    const element = slot.ownerDocument.createElement('div')
    element.className = 'editor-host'
    slot.append(element)
    const created = createQueryEditor(workbench, element, { ariaLabel: 'GoogleSQL query editor' })
    secondaryEditorRef.current = created
    const binding = documents.bindSecondaryEditor(created.instance, tabId)
    documents.showIn(created.instance, tabId, 'secondary')
    created.instance.layout?.()
    areaRef.current?.syncStatus()
    const focusSub = created.instance.onDidFocusEditorWidget(() => {
      documents.setActivePane(tabId, 'secondary')
      onActivateRef.current?.()
      areaRef.current?.syncStatus()
    })
    created.setVisible(visible)
    return () => {
      focusSub.dispose()
      binding.dispose()
      documents.unbindSecondaryEditor(created.instance)
      created.dispose()
      element.remove()
      if (secondaryEditorRef.current === created) secondaryEditorRef.current = null
      areaRef.current?.syncStatus()
    }
    // `visible` and `onActivate` are synchronized below without recreating the Monaco instance.
  }, [crossView, tabId, workbench, documents, monaco])

  // Lay out mounted Monaco instances synchronously on Split <-> File or horizontal <-> vertical stack changes, and when a
  // strip under them comes, goes or may wrap to another line: on a tab just shown it takes its height from a slot after the editors were
  // measured (docs/architecture.md, "A shown tab's editor finds its slot at its final size").
  const strips = [formatGuardSummary(guard.sqlViolations), formatGuardSummary(guard.bqViolations), guard.parseError, switchError?.reason].join('|')
  useLayoutEffect(() => {
    layoutKeepingCaret(documents.editorOf(tabId, 'primary'))
    layoutKeepingCaret(secondaryEditorRef.current?.instance)
  }, [crossView, stacked, strips, tabId, documents])

  useEffect(() => {
    secondaryEditorRef.current?.setVisible(visible)
    if (visible && crossView === 'split' && secondaryEditorRef.current) {
      documents.showIn(secondaryEditorRef.current.instance, tabId, 'secondary')
    }
  }, [visible, crossView, tabId, documents])

  // Live Cross-Engine read-only guard: immediate on mount/view switch, debounced 150 ms on content changes.
  const runGuard = useCallback(() => {
    const primaryModel = documents.getModel(tabId)
    const secondaryModel = documents.getSecondaryModel(tabId)
    if (!primaryModel) return
    const evaluated = evaluateCrossEngineGuard({
      crossView,
      primaryText: primaryModel.getValue(),
      secondaryText: secondaryModel?.getValue()
    })
    setGuard(evaluated)
    nextIndexRef.current = { sqlserver: 0, bigquery: 0, file: 0 }
    const setMarkers = monaco?.editor?.setModelMarkers
    if (!setMarkers) return
    const severity = monaco.MarkerSeverity?.Error ?? 8
    if (crossView === 'file') {
      const combined = [...evaluated.sqlViolations, ...evaluated.bqViolations].sort((a, b) => a.line - b.line || a.column - b.column)
      setMarkers(primaryModel, crossEngineGuardOwner, toGuardMarkers(combined, severity))
    } else {
      setMarkers(primaryModel, crossEngineGuardOwner, toGuardMarkers(evaluated.sqlViolations, severity))
      if (secondaryModel) {
        setMarkers(secondaryModel, crossEngineGuardOwner, toGuardMarkers(evaluated.bqViolations, severity))
      }
    }
  }, [documents, tabId, crossView, monaco])

  useEffect(() => {
    runGuard()
    let timer: ReturnType<typeof setTimeout> | undefined
    const subscription = documents.onDidChangeContent(tabId, () => {
      setSwitchError(undefined)
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        runGuard()
      }, crossEngineGuardDebounceMs)
    })
    return () => {
      if (timer) clearTimeout(timer)
      subscription.dispose()
      const setMarkers = monaco?.editor?.setModelMarkers
      if (!setMarkers) return
      const primaryModel = documents.getModel(tabId)
      const secondaryModel = documents.getSecondaryModel(tabId)
      if (primaryModel && !primaryModel.isDisposed?.()) setMarkers(primaryModel, crossEngineGuardOwner, [])
      if (secondaryModel && !secondaryModel.isDisposed?.()) setMarkers(secondaryModel, crossEngineGuardOwner, [])
    }
  }, [runGuard, documents, tabId, monaco])

  useEffect(() => {
    setSwitchError(undefined)
  }, [crossView, tabId])

  const resolvedTargets = useMemo(
    () => tab ? resolveMultiTargets(tab, connectionService.getSnapshot(), targetService.getSnapshot()) : [],
    [tab, connRev, rememberedRev, connectionService, targetService]
  )
  const enabledSql = useMemo(() => resolvedTargets.filter(item => item.target.enabled && item.target.provider === 'sqlserver'), [resolvedTargets])
  const enabledBq = useMemo(() => resolvedTargets.filter(item => item.target.enabled && item.target.provider === 'bigquery'), [resolvedTargets])

  if (!tab) return null

  const switchView = (nextView: 'split' | 'file') => {
    if (nextView === crossView || busy) return
    const result = documents.setCrossView(tabId, nextView)
    if (!result.ok) {
      setSwitchError({ target: nextView, reason: result.reason })
      return
    }
    setSwitchError(undefined)
  }

  const removeTarget = (targetIndex: number, button: HTMLButtonElement) => {
    if (locked) return
    const chips = button.closest<HTMLElement>('.cross-engine-chips')
    const removedPos = chips ? [...chips.querySelectorAll<HTMLButtonElement>('.cross-engine-chip-remove')].indexOf(button) : -1
    documents.setMultiTargets(tabId, (tab.multiTargets ?? []).filter((_, index) => index !== targetIndex))
    if (!chips) return
    const restoreFocus = () => {
      if (!chips.isConnected) return
      const remaining = [...chips.querySelectorAll<HTMLButtonElement>('.cross-engine-chip-remove:not(:disabled)')]
      const next = remaining.length > 0
        ? remaining[Math.max(0, Math.min(removedPos >= 0 ? removedPos : 0, remaining.length - 1))]
        : chips.querySelector<HTMLButtonElement>('.cross-engine-add-btn:not(:disabled)') ?? chips.querySelector<HTMLButtonElement>('.cross-engine-add-btn')
      next?.focus({ preventScroll: true })
    }
    const view = windowOf(chips)
    if (typeof view.requestAnimationFrame === 'function') view.requestAnimationFrame(restoreFocus)
    else restoreFocus()
  }

  const jumpToNextBlocked = (scope: 'sqlserver' | 'bigquery' | 'file', violations: readonly CrossEngineViolation[]) => {
    if (!violations.length) return
    const index = nextIndexRef.current[scope] % violations.length
    nextIndexRef.current[scope] = (index + 1) % violations.length
    const hit = violations[index]!
    const pane: 'primary' | 'secondary' = scope === 'bigquery' ? 'secondary' : 'primary'
    if (crossView === 'split') documents.setActivePane(tabId, pane)
    onActivate?.()
    const instance = documents.editorOf(tabId, pane) ?? (pane === 'secondary' ? secondaryEditorRef.current?.instance : undefined) ?? documents.boundEditor
    if (!instance) return
    instance.setPosition({ lineNumber: hit.line, column: hit.column })
    instance.revealLineInCenter(hit.line)
    instance.focus()
  }

  const openInSingleEngine = (dialect: ProviderId) => {
    if (busy) return
    const scripts = documents.getCrossEngineScripts(tabId)
    const sql = scripts.ok
      ? (dialect === 'bigquery' ? scripts.bigquery : scripts.sqlserver)
      : (dialect === 'bigquery' ? (documents.getSecondaryModel(tabId)?.getValue() ?? '') : (documents.getModel(tabId)?.getValue() ?? ''))
    if (onOpenInSingleEngine) {
      onOpenInSingleEngine(dialect, sql)
      return
    }
    const matching = (tab.multiTargets ?? []).filter(target => target.enabled && target.provider === dialect)
    const baseName = tab.name.replace(/\.sql$/i, '')
    const name = `${baseName}_${dialect === 'bigquery' ? 'BigQuery' : 'SqlServer'}.sql`
    const eol = documents.getModel(tabId)?.getEOL() === '\r\n' ? 'crlf' : 'lf'
    if (matching.length >= 2) {
      documents.openMultiQuery({ mode: 'same', targets: matching, name, sql, provider: dialect, unsaved: sql.length > 0, eol })
      return
    }
    const first = matching[0]
    if (first?.connectionId && connectionService.isLive(first.connectionId)) {
      documents.create(name, sql, first.database || (dialect === 'bigquery' ? '' : 'master'), first.connectionId, sql.length > 0, undefined, eol)
      return
    }
    const opened = documents.reopen({
      name,
      kind: 'sql',
      text: sql,
      eol,
      dirty: sql.length > 0,
      database: first?.database || (dialect === 'bigquery' ? '' : 'master'),
      provider: dialect,
      ...first?.lastServer ? { server: first.lastServer } : {},
      ...first?.targetId ? { targetId: first.targetId, ...first.attachWanted !== undefined ? { attachWanted: first.attachWanted } : {} } : {}
    })
    if (opened.sessionNotice) documents.update(opened.id, { sessionNotice: undefined })
  }

  const renderTargetChips = (dialect: ProviderId, items: typeof resolvedTargets, emptyLabel: string) => <TargetChips
    items={items} emptyLabel={emptyLabel} locked={locked} starting={starting} accent={color => theme.accent(color)}
    onRemove={(item, button) => { const index = (tab.multiTargets ?? []).indexOf(item.target); if (index >= 0) removeTarget(index, button) }}
    onPick={owner => { onActivate?.(); requestMultiTargetPopover(tabId, dialect, owner) }} />

  const renderGuardStrip = (scope: 'sqlserver' | 'bigquery' | 'file', violations: readonly CrossEngineViolation[], openDialect: ProviderId) => {
    if (!violations.length) return null
    const openLabel = openDialect === 'bigquery' ? 'Open in BigQuery tab' : 'Open in SQL Server tab'
    return <div className="cross-engine-guard-strip" role="status" data-guard-scope={scope}>
      <Icon name="error" className="cross-engine-guard-icon" />
      <span className="cross-engine-guard-text">{formatGuardSummary(violations)}</span>
      <div className="cross-engine-guard-actions">
        <button type="button" className="ui-button cross-engine-guard-next" onClick={() => jumpToNextBlocked(scope, violations)}>Next blocked</button>
        <button type="button" className="ui-button cross-engine-guard-open" disabled={busy} onClick={() => openInSingleEngine(openDialect)}>{openLabel}</button>
      </div>
    </div>
  }

  const fileViolations = crossView === 'file'
    ? [...guard.sqlViolations, ...guard.bqViolations].sort((a, b) => a.line - b.line || a.column - b.column)
    : []
  const firstFileDialect: ProviderId = fileViolations[0]?.dialect ?? 'sqlserver'

  return <>
    <div ref={barRef} className="cross-engine-bar" role="toolbar" aria-label="Cross-Engine editor layout">
      <div className="cross-engine-view-toggle" role="group" aria-label="Cross-Engine editor view">
        <button
          type="button"
          className="ui-button cross-engine-view-btn"
          aria-pressed={crossView === 'split'}
          disabled={busy}
          onClick={() => switchView('split')}>
          <Icon name="split-horizontal" /><span>Dual-Dialect Split</span>
        </button>
        <button
          type="button"
          className="ui-button cross-engine-view-btn"
          aria-pressed={crossView === 'file'}
          disabled={busy}
          onClick={() => switchView('file')}>
          <Icon name="file-code" /><span>-- #Dialect File</span>
        </button>
      </div>
      {crossView === 'split' && <button
        type="button"
        className="ui-button cross-engine-stack-btn"
        aria-pressed={stacked}
        title={stacked ? 'Switch to side-by-side panes' : 'Stack Transact-SQL above GoogleSQL'}
        onClick={() => setManualStacked(!stacked)}>
        <Icon name="layout" /><span>Stack Vertically</span>
      </button>}
      <span className="cross-engine-bar-counts" aria-hidden="true">
        {`${enabledSql.length} SQL · ${enabledBq.length} BigQuery`}
      </span>
    </div>

    {crossView === 'split' ? (
      <div className="cross-engine-panes" data-layout={stacked ? 'vertical' : 'horizontal'}>
        <div
          className={activePane === 'primary' ? 'cross-engine-pane is-active' : 'cross-engine-pane'}
          data-cross-dialect="sqlserver"
          data-document-id={tabId}
          onFocusCapture={() => { documents.setActivePane(tabId, 'primary'); onActivate?.(); areaRef.current?.syncStatus() }}>
          <div className="cross-engine-pane-header">
            {renderTargetChips('sqlserver', enabledSql, '+ Pick SQL Server…')}
            <span className="cross-engine-dialect-tag">Transact-SQL</span>
          </div>
          <div ref={primaryHostRef} className="cross-engine-editor-host" />
          {renderGuardStrip('sqlserver', guard.sqlViolations, 'sqlserver')}
        </div>

        <div
          className={activePane === 'secondary' ? 'cross-engine-pane is-active' : 'cross-engine-pane'}
          data-cross-dialect="bigquery"
          data-document-id={tabId}
          onFocusCapture={() => { documents.setActivePane(tabId, 'secondary'); onActivate?.(); areaRef.current?.syncStatus() }}>
          <div className="cross-engine-pane-header">
            {renderTargetChips('bigquery', enabledBq, '+ Pick BigQuery…')}
            <span className="cross-engine-dialect-tag">GoogleSQL</span>
          </div>
          <div className="editor-container cross-engine-editor-slot" ref={secondarySlotRef} data-document-id={tabId} data-cross-dialect="bigquery" />
          {renderGuardStrip('bigquery', guard.bqViolations, 'bigquery')}
        </div>
      </div>
    ) : (
      <div className="cross-engine-file-wrap" data-document-id={tabId}>
        <div className="cross-engine-info-strip" role="status">
          <Icon name="info" />
          <span>Split view has per-dialect IntelliSense and syntax checking.</span>
          <button type="button" className="ui-button cross-engine-switch-btn" disabled={busy} onClick={() => switchView('split')}>Switch to Split View</button>
        </div>
        <div ref={fileHostRef} className="cross-engine-editor-host" />
        {guard.parseError && <div className="cross-engine-info-strip is-warning" role="status">
          <Icon name="warning" />
          <span>{guard.parseError}</span>
        </div>}
        {renderGuardStrip('file', fileViolations, firstFileDialect)}
      </div>
    )}

    {/* What comes and goes while typing stands under the editors, which keep their first line where it is. */}
    {switchError && <div className="cross-engine-info-strip is-warning" role="alert">
      <Icon name="warning" />
      <span>{`Cannot switch to ${switchError.target === 'file' ? 'File' : 'Split'} view: ${switchError.reason}`}</span>
      <button type="button" className="icon-button cross-engine-strip-dismiss" aria-label="Dismiss notice" onClick={() => setSwitchError(undefined)}>
        <Icon name="close" />
      </button>
    </div>}
  </>
}

/** A pane's servers on one row, so both editors start on the same line however many each has: databases give way first, then names
 *  (`fitTargetChips`), and the ones with no room fold into "+N", which opens the same picker as Add / Change. */
function TargetChips({ items, emptyLabel, locked, starting, accent, onRemove, onPick }: {
  readonly items: readonly ResolvedTargetVisual[]
  readonly emptyLabel: string
  readonly locked: boolean
  readonly starting: boolean
  readonly accent: (color: string | undefined) => string | undefined
  readonly onRemove: (item: ResolvedTargetVisual, button: HTMLButtonElement) => void
  readonly onPick: (owner: Document) => void
}) {
  const row = useRef<HTMLDivElement>(null)
  const picker = useRef<HTMLButtonElement>(null)
  const held = useRef(false)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const element = row.current!
    const measure = () => {
      held.current = element.contains(element.ownerDocument.activeElement)
      setWidth(element.clientWidth)
    }
    measure()
    const observer = observeResize(element, measure)
    return () => observer.dispose()
  }, [])
  const offline = items.map(item => !item.live)
  const compactAdd = isTargetRowTight(offline, width)
  const count = visibleTargetChips(offline, width)
  // A narrower pane may fold the chip that has the focus, and a wider one takes "+N" away.
  useLayoutEffect(() => {
    const element = row.current!
    const chips = element.querySelectorAll<HTMLElement>('.cross-engine-chip')
    const widthOf = (part: Element | null) => part?.getBoundingClientRect().width ?? 0
    element.dataset.measuring = ''
    for (const chip of chips) { delete chip.dataset.hideDb; chip.style.width = '' }
    const sizes = [...chips].map((chip): TargetChipSize => {
      const name = widthOf(chip.querySelector('.cross-engine-chip-name')), database = widthOf(chip.querySelector('.cross-engine-chip-db'))
      return { name, database, rest: widthOf(chip) - name - database - chipGap, offline: !('live' in chip.dataset) }
    })
    delete element.dataset.measuring
    let room = Math.floor(widthOf(element)) - (element.children.length - 1) * chipGap
    for (const button of element.querySelectorAll(':scope > button')) room -= Math.ceil(widthOf(button))
    fitTargetChips(sizes, room).forEach((fit, index) => {
      const chip = chips[index]!
      chip.style.width = `${fit.width}px`
      if (!fit.database) chip.dataset.hideDb = ''
    })
    const active = element.ownerDocument.activeElement
    if (held.current && (!active || active === element.ownerDocument.body)) picker.current?.focus({ preventScroll: true })
    held.current = false
  }, [width, items, count])
  const target = (item: ResolvedTargetVisual) => item.target.database || (item.target.provider === 'bigquery' ? 'no default dataset' : 'master')
  const folded = items.slice(count).map(item => `${item.name} · ${target(item)}${item.live ? '' : ' (disconnected)'}`)
  return <div className="cross-engine-chips" data-run-starting={starting ? '' : undefined} ref={row}>
    {items.slice(0, count).map((item, index) => {
      return <span key={`${item.target.connectionId ?? item.target.targetId ?? item.name}-${index}`} className="cross-engine-chip" data-live={item.live || undefined} title={`${item.name} · ${target(item)}`}>
        <span className="cross-engine-chip-dot" style={{ background: accent(item.color) ?? 'var(--varia-connection-default)' }} aria-hidden="true" />
        <span className="cross-engine-chip-name">{item.name}</span>
        <span className="cross-engine-chip-db">{`· ${target(item)}`}</span>
        {!item.live && <span className="cross-engine-chip-offline">Disconnected</span>}
        <button type="button" className="cross-engine-chip-remove" aria-label={`Remove ${item.name}`} disabled={locked} onClick={event => onRemove(item, event.currentTarget)}>
          <Icon name="close" />
        </button>
      </span>
    })}
    {folded.length > 0 && <button type="button" className="cross-engine-add-btn cross-engine-more-btn" disabled={locked} title={folded.join('\n')}
      aria-label={`${folded.length} more: ${folded.join(', ')}`} onClick={event => onPick(event.currentTarget.ownerDocument)}>{`+${folded.length}`}</button>}
    <button ref={picker} type="button" className={items.length ? (compactAdd ? 'cross-engine-add-btn is-compact' : 'cross-engine-add-btn') : 'cross-engine-add-btn is-empty'} disabled={locked}
      aria-label={compactAdd ? 'Add or Change Targets' : undefined}
      title={compactAdd ? 'Add or Change Targets' : undefined}
      onClick={event => onPick(event.currentTarget.ownerDocument)}>
      {!items.length ? emptyLabel : compactAdd ? <Icon name="add" /> : '+ Add / Change'}
    </button>
  </div>
}
