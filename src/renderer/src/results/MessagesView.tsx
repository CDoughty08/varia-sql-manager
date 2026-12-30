import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import type { editor as MonacoEditor } from 'monaco-editor'
import { formatBytes } from '../../../shared/bigquery/cost'
import type { BigQueryJobSummary, MessageEntry } from '../../../shared/contracts'
import { hasMultiSummary, type TabResults } from './ResultsService'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import type { Workbench } from '../core/workbench'
import { observeResize, windows } from '../core/windows'
import { createQueryEditor, type QueryEditorInstance } from '../editor/create-editor'
import { peekEditorContextKey } from '../explorer/peek-editor'
import Icon from '../Icon'
import { followPointerDrag } from '../kit/pointer-drag'
import BigQueryJobCard, { jobLinkConnection } from './BigQueryJobCard'
import { findErrorSpanAtLine, MessagesDocumentBuilder, visibleErrorSpansWithLine, type IndexedMessage, type MessageLineSpan, type MessagesDocumentView } from './messages-document'
import type { MessagesViewState, MessagePosition } from './messages-view-state'
import { registerMessagesEditor } from './messages-editor-registry'
import { endedStatus, formatCount, isRunError, plural } from './status'

export { jobLinkConnection }

const coordinatorFilter = '__coordinator__'
const exactContentWidgetPreference = 0 // monaco.editor.ContentWidgetPositionPreference.EXACT
const belowContentWidgetPreference = 2 // monaco.editor.ContentWidgetPositionPreference.BELOW
const noInjectedCursorStops = 0 // monaco.editor.InjectedTextCursorStops.None
const rightOverviewRulerLane = 4 // monaco.editor.OverviewRulerLane.Right
/** monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges: a line appended after a message is not part of it. */
const neverGrowsWhenTypingAtEdges = 1
/** What the log keeps of a pane `height` high beside its jobs (`--dock-log` in styles.css). */
export const logKeepsPx = (height: number) => Math.min(96, Math.max(56, height * 0.25))
const minDockHeightPx = 110
const compactChildDockThreshold = 5
const fullPaddingBottomPx = 10
const compactPaddingBottomPx = 6

/** Fallback DOM message row used only when full Monaco is unavailable (SSR and minimal unit-test doubles). */
const Message = memo(function Message({ entry, tabId, queryId, index, targetLabel, canReveal, commands, gestures }: {
  entry: MessageEntry; tabId: string; queryId: string; index: number; targetLabel?: string; canReveal: boolean
} & Pick<Workbench, 'commands' | 'gestures'>) {
  const args = entry.line === undefined ? undefined : { tabId, message: { queryId, index, line: entry.line } }
  const reveal = () => { if (canReveal) void commands.execute('output.revealError', args, 'toolbar') }
  return <div className="message-entry" data-target-key={entry.targetKey} onDoubleClick={event => {
    if (!(event.target as Element).closest('button') && gestures.matches('messages.revealError', event)) reveal()
  }}>
    {targetLabel && <span className="message-target-tag">[{targetLabel}]</span>}
    <pre className={entry.kind === 'error' ? 'msg error' : 'msg'}>{entry.text}</pre>
    {entry.kind === 'error' && entry.line !== undefined && <button type="button" className="message-source-link" disabled={!canReveal}
      title={canReveal ? `Go to Line ${entry.line}` : 'The query text has changed since execution, or this source is no longer open.'} onClick={reveal}>
      <Icon name="go-to-file" /><span>Go to Line {entry.line}</span>
    </button>}
  </div>
})

/** What Messages show after the last message: SSMS's line when SQL Server sent nothing (Varia's own notices do not
 *  count), then the completion time. */
export function messageTail(tab: Pick<TabResults, 'status' | 'messages' | 'notices' | 'summary'> & Partial<Pick<TabResults, 'multiSummary' | 'parseSummary'>>): string[] {
  if (tab.status === 'running') return []
  const lines = tab.messages.length - tab.notices === 0 && (tab.status === 'completed' || tab.status === 'closed') ? ['Commands completed successfully.'] : []
  const completedAt = tab.summary?.completedAt ?? tab.multiSummary?.completedAt ?? tab.parseSummary?.completedAt
  if (completedAt) lines.push('', 'Completion time: ' + completedAt)
  return lines
}

function positionOf(instance: MonacoEditor.IStandaloneCodeEditor, following: boolean, shownError: number, automaticStrip: boolean): MessagePosition {
  return { top: instance.getScrollTop(), selection: instance.getSelection() ?? undefined, following, shownError, automaticStrip }
}

/** Show the last visual line without cutting the first one, even in a wrapped message. */
function stripEnd(instance: MonacoEditor.IStandaloneCodeEditor): number {
  const height = instance.getLayoutInfo().height
  const scrollHeight = instance.getScrollHeight()
  const limit = scrollHeight - height
  const padding = instance.getRawOptions().padding?.bottom ?? compactPaddingBottomPx
  if (limit <= padding) return 0
  const first = instance.getTopForLineNumber(1)
  const line = instance.getLineHeightForPosition({ lineNumber: 1, column: 1 })
  // Even when the strip is shorter than one line, stop at the start of the last visual line.
  const content = scrollHeight - padding - first
  const end = first + Math.ceil((content - Math.max(height, line)) / line) * line
  // Monaco clamps the requested scroll. Leave just enough space for the final error to fit.
  if (end > limit) instance.updateOptions({ padding: { top: first, bottom: padding + end - limit } })
  return end
}

interface ModelSyncState {
  readonly view: MessagesViewState
  readonly model: MonacoEditor.ITextModel
  filter: string
  tailKey: string
  targetLabels: ReadonlyMap<string, string> | undefined
  sourceLength: number
  firstSource?: MessageEntry
  lastSource?: MessageEntry
  builder: MessagesDocumentBuilder
}

interface ActiveWidget {
  readonly key: number
  span: MessageLineSpan
  readonly domNode: HTMLDivElement
  readonly widget: MonacoEditor.IContentWidget
  measuredWidth?: number
  wrapped: boolean
  needsLayout: boolean
}

interface PortalWidget {
  readonly key: number
  readonly span: MessageLineSpan
  readonly domNode: HTMLDivElement
}

interface DockFact {
  readonly text: string
  readonly tone?: 'error' | 'warning'
}

function estimatedLinkWidthPx(line: number): number {
  return Math.ceil(`Go to Line ${line}`.length * 6.2) + 26
}

function editorWrapMetrics(instance: MonacoEditor.IStandaloneCodeEditor | undefined): { readonly charWidth: number; readonly viewportColumn: number } {
  const layout = instance?.getLayoutInfo?.()
  if (layout && layout.viewportColumn > 0) {
    const usable = layout.contentWidth - layout.verticalScrollbarWidth
    if (usable > 0) return { charWidth: usable / layout.viewportColumn, viewportColumn: layout.viewportColumn }
    return { charWidth: 8, viewportColumn: layout.viewportColumn }
  }
  return { charWidth: 8, viewportColumn: 0 }
}

/** Messages are sentences, so a line breaks at a space, not after a price's decimal point or a name's dot. Monaco's other break
 *  characters (Chinese and Japanese punctuation) stay; a word longer than the line still breaks. */
function sentenceWrap(monaco: Workbench['monaco']): Pick<MonacoEditor.IEditorOptions, 'wordWrapBreakAfterCharacters' | 'wordWrapBreakBeforeCharacters'> {
  const { wordWrapBreakAfterCharacters: after, wordWrapBreakBeforeCharacters: before } = monaco.editor.EditorOptions
  const words = (characters: string) => characters.replace(/[!-~]/g, '')
  return { wordWrapBreakAfterCharacters: words(after.defaultValue), wordWrapBreakBeforeCharacters: words(before.defaultValue) }
}

function sameTargetLabels(a: ReadonlyMap<string, string> | undefined, b: ReadonlyMap<string, string> | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.size !== b.size) return false
  for (const [key, value] of a) if (b.get(key) !== value) return false
  return true
}

function buildDecorationsForSpans(
  spans: readonly MessageLineSpan[],
  model: MonacoEditor.ITextModel,
  errorColor: string | undefined,
  charWidth: number,
  viewportColumn: number
): MonacoEditor.IModelDeltaDecoration[] {
  const decorations: MonacoEditor.IModelDeltaDecoration[] = []
  const maxLines = model.getLineCount()
  for (const span of spans) {
    if (span.startLine > maxLines) break
    const endLine = Math.min(span.endLine, maxLines)
    const endColumn = model.getLineMaxColumn(endLine)
    if (span.targetPrefixLength > 0) {
      decorations.push({
        range: {
          startLineNumber: span.startLine,
          startColumn: 1,
          endLineNumber: span.startLine,
          endColumn: Math.min(span.targetPrefixLength + 1, model.getLineMaxColumn(span.startLine))
        },
        options: { stickiness: neverGrowsWhenTypingAtEdges, inlineClassName: 'messages-target-tag-inline' }
      })
    }
    if (span.kind === 'error') {
      decorations.push({
        range: {
          startLineNumber: span.startLine,
          startColumn: 1,
          endLineNumber: endLine,
          endColumn
        },
        options: {
          stickiness: neverGrowsWhenTypingAtEdges,
          inlineClassName: 'messages-error-text',
          linesDecorationsClassName: 'messages-error-gutter',
          ...errorColor ? { overviewRuler: { color: errorColor, position: rightOverviewRulerLane } } : {}
        }
      })
      if (span.line !== undefined) {
        const headerEndColumn = model.getLineMaxColumn(span.startLine)
        const headerLength = headerEndColumn - 1
        const spacerChars = Math.max(8, Math.ceil(estimatedLinkWidthPx(span.line) / Math.max(4, charWidth)))
        // Only inject the wrap spacer when the error header line actually approaches or exceeds the viewport width,
        // keeping short error lines' rendered DOM text clean (no trailing spaces).
        if (viewportColumn > 0 && headerLength + spacerChars + 2 > viewportColumn) {
          decorations.push({
            range: {
              startLineNumber: span.startLine,
              startColumn: Math.max(1, headerEndColumn - 1),
              endLineNumber: span.startLine,
              endColumn: headerEndColumn
            },
            options: {
              stickiness: neverGrowsWhenTypingAtEdges,
              after: {
                content: ' ' + '\u00A0'.repeat(spacerChars),
                inlineClassName: 'messages-link-spacer',
                cursorStops: noInjectedCursorStops
              }
            }
          })
        }
      }
    } else if (span.isTruncationNotice) {
      decorations.push({
        range: {
          startLineNumber: span.startLine,
          startColumn: 1,
          endLineNumber: endLine,
          endColumn
        },
        options: { stickiness: neverGrowsWhenTypingAtEdges, inlineClassName: 'messages-notice-text' }
      })
    }
  }
  return decorations
}

function resolveErrorColor(ownerDoc: Document): string | undefined {
  try {
    const value = ownerDoc.defaultView?.getComputedStyle(ownerDoc.documentElement).getPropertyValue('--varia-errorForeground').trim()
    return value || undefined
  } catch {
    return undefined
  }
}

/**
 * The Messages view, and the Messages strip's open part: a virtualized read-only Monaco editor rendering streamed SQL
 * messages (with Ctrl+F find, red error decorations, overview-ruler error ticks, and virtualized Go to line buttons /
 * double-click navigation), paired with a bottom-docked BigQueryJobCard area when BigQuery job summaries are present.
 * On multi-server runs a server filter bar mounts as a sibling OUTSIDE `[data-output-view="messages"]` so `Ctrl+A`
 * selects only messages; each entry preserves its unfiltered index in `tab.messages`.
 */
export default function MessagesView(props: MessagesProps) {
  // A server filter wraps the log in another element. Rebind Monaco and the menu controller to the new host.
  return <MessageLog key={hasMultiSummary(props.tab) ? 'multi' : 'single'} {...props} />
}

interface MessagesProps { name?: string; id?: string; tabId: string; tab: TabResults; firstError?: boolean; visible?: boolean }

function MessageLog({ id, tabId, tab, name, firstError, visible = true }: MessagesProps) {
  const workbench = useWorkbench()
  const { commands, documents, queries, gestures } = workbench
  const hasMonaco = typeof workbench.monaco?.editor?.create === 'function'
    && typeof workbench.monaco?.editor?.createModel === 'function'

  const subscribe = useCallback((listener: () => void) => {
    const content = documents.onDidChangeContent?.(tabId, listener) ?? documents.getModel(tabId)?.onDidChangeContent(listener)
    const changed = documents.subscribe(listener)
    return () => { content?.dispose(); changed() }
  }, [documents, tabId])
  const revision = () => documents.revision(tabId)
  useSyncExternalStore(subscribe, revision, revision)
  const tabDoc = useServiceSelector(documents, snapshot => snapshot.documents.find(doc => doc.id === tabId))
  const tabConnectionId = tabDoc?.connectionId
  const provenanceSub = useCallback((listener: () => void) => typeof queries?.subscribe === 'function' ? queries.subscribe(listener) : () => {}, [queries])
  const readProvenance = () => {
    const run = typeof queries?.getSnapshot === 'function' ? queries.getSnapshot()[tabId]?.provenance : undefined
    return run && run.queryId === tab.queryId ? run.connectionId : undefined
  }
  const provenanceConnectionId = useSyncExternalStore(provenanceSub, readProvenance, readProvenance)
  const connectionsSub = useCallback((listener: () => void) => typeof workbench.connections?.subscribe === 'function' ? workbench.connections.subscribe(listener) : () => {}, [workbench.connections])
  const readSingleConnectionId = () => {
    const list = typeof workbench.connections?.getSnapshot === 'function' ? workbench.connections.getSnapshot() : undefined
    const isLiveBigQuery = (id: string | undefined) => {
      if (!id || !list) return false
      const conn = list.find(item => item.id === id)
      return !!conn && !conn.lost && (!conn.lifecycle || conn.lifecycle.state === 'connected') && conn.providerId === 'bigquery'
    }
    return (isLiveBigQuery(provenanceConnectionId) ? provenanceConnectionId : undefined)
      ?? (isLiveBigQuery(tabConnectionId) ? tabConnectionId : undefined)
      ?? provenanceConnectionId
      ?? tabConnectionId
  }
  const singleConnectionId = useSyncExternalStore(connectionsSub, readSingleConnectionId, readSingleConnectionId)
  const liveTargetConnections = useMemo(
    () => new Map((tabDoc?.multiTargets ?? []).map(target => [target.targetId, target.connectionId])),
    [tabDoc?.multiTargets]
  )

  const multi = hasMultiSummary(tab)
  const targets = multi ? tab.multi!.targets : []
  const runKey = JSON.stringify([tabId, tab.queryId, !!firstError])
  const view = useMemo(() => workbench.results.messagesState(tabId, tab.queryId, !!firstError),
    [workbench.results, tabId, tab.queryId, firstError])
  const [, redraw] = useReducer(n => n + 1, 0)
  const filter = view.filter
  const setFilter = (value: string) => {
    if (view.filter === value) return
    view.filter = value
    view.position = undefined
    view.dockTop = 0
    redraw()
  }
  const hasCoordinatorLines = useMemo(() => multi && tab.messages.some(entry => entry.targetKey === undefined), [multi, tab.messages])
  const validFilter = filter === 'all'
    || (filter === coordinatorFilter && hasCoordinatorLines)
    || targets.some(target => target.targetKey === filter)
    ? filter
    : 'all'

  // Do not revive an obsolete target if it later reappears.
  useLayoutEffect(() => {
    if (filter !== validFilter) {
      view.filter = validFilter
      view.position = undefined
      view.dockTop = 0
    }
  }, [view, filter, validFilter])

  const targetLabels = useMemo(() => new Map(targets.map(target => [target.targetKey, target.label])), [targets])
  const errorCounts = useMemo(() => {
    const counts = new Map<string, number>()
    if (!multi) return counts
    for (const entry of tab.messages) {
      if (!isRunError(entry)) continue
      const key = entry.targetKey ?? coordinatorFilter
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [multi, tab.messages])
  const filtered = useMemo(() => {
    if (hasMonaco) return [] as IndexedMessage[]
    const indexed = tab.messages.map((entry, originalIndex) => ({ entry, originalIndex }))
    if (!multi || validFilter === 'all') return indexed
    if (validFilter === coordinatorFilter) return indexed.filter(item => item.entry.targetKey === undefined)
    return indexed.filter(item => item.entry.targetKey === validFilter)
  }, [hasMonaco, tab.messages, multi, validFilter])

  const multiJobs = useMemo(() => {
    if (!multi || tab.status === 'running') return []
    return targets.filter(target => target.job && (validFilter === 'all' || validFilter === target.targetKey))
  }, [multi, tab.status, targets, validFilter])
  const hasSingleJob = tab.status !== 'running' && !!tab.summary?.job
  const hasJobs = hasSingleJob || multiJobs.length > 0
  const totalJobs = (hasSingleJob ? 1 : 0) + multiJobs.length
  const totalChildTables = (hasSingleJob && !tab.summary!.job!.destination ? (tab.summary!.job!.childTables?.length ?? 0) : 0)
    + multiJobs.reduce((sum, target) => sum + (!target.job?.destination ? (target.job?.childTables?.length ?? 0) : 0), 0)
  const showDockBar = hasJobs && (!firstError || totalJobs > 1 || totalChildTables > compactChildDockThreshold)
  const defaultDockCollapsed = !!firstError && showDockBar
  const dockBodyId = useId()
  const dockRef = useRef<HTMLDivElement | null>(null)
  const dockCollapsed = view.collapsed ?? defaultDockCollapsed
  const dockHeight = view.height
  const dockBody = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (dockBody.current) dockBody.current.scrollTop = view.dockTop
  }, [view, hasJobs, dockCollapsed, validFilter, visible])
  const [dockAria, setDockAria] = useState<{ readonly now: number; readonly min: number; readonly max: number }>({ now: 240, min: minDockHeightPx, max: 400 })
  const toggleDock = () => {
    view.collapsed = !dockCollapsed
    redraw()
  }
  const setDockHeight = useCallback((height: number | undefined) => {
    view.height = height
    redraw()
  }, [view])
  const dockRange = useCallback((fallbackMax = 400) => {
    const containerHeight = logElementRef.current?.getBoundingClientRect().height ?? 0
    const maxHeight = containerHeight > 0 ? Math.max(0, Math.floor(containerHeight - logKeepsPx(containerHeight))) : fallbackMax
    const minHeight = Math.min(minDockHeightPx, maxHeight)
    return { minHeight, maxHeight }
  }, [])
  const clampDockHeight = useCallback((requested: number) => {
    const { minHeight, maxHeight } = dockRange(requested)
    return Math.round(Math.max(minHeight, Math.min(maxHeight, requested)))
  }, [dockRange])
  const syncDockAria = useCallback(() => {
    const dock = dockRef.current
    if (!dock) return
    const { minHeight, maxHeight } = dockRange()
    const rawNow = Math.round(dock.getBoundingClientRect().height)
    const now = rawNow > 0 ? Math.max(minHeight, Math.min(maxHeight, rawNow)) : minHeight
    setDockAria(current => current.now === now && current.min === minHeight && current.max === maxHeight
      ? current
      : { now, min: minHeight, max: maxHeight })
  }, [dockRange])
  const onDockSplitterDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const dock = dockRef.current
    if (!dock) return
    event.preventDefault()
    const startY = event.clientY
    const startHeight = dock.getBoundingClientRect().height
    const splitter = event.currentTarget, owner = splitter.ownerDocument
    followPointerDrag(splitter, event.pointerId, moved => {
      if (!splitter.isConnected || splitter.ownerDocument !== owner) return
      setDockHeight(clampDockHeight(startHeight + (startY - moved.clientY)))
    })
  }, [clampDockHeight, setDockHeight])
  const onDockSplitterKey = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const renderedHeight = Math.round(dockRef.current?.getBoundingClientRect().height ?? 0)
    const currentHeight = renderedHeight > 0 ? renderedHeight : (dockHeight ?? 240)
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setDockHeight(clampDockHeight(currentHeight + 32))
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      setDockHeight(clampDockHeight(currentHeight - 32))
    } else if (event.key === 'Home') {
      event.preventDefault()
      setDockHeight(undefined)
    }
  }, [clampDockHeight, dockHeight, setDockHeight])

  const tail = useMemo(() => messageTail(tab), [tab.status, tab.messages.length, tab.notices, tab.summary?.completedAt, tab.multiSummary?.completedAt, tab.parseSummary?.completedAt])
  const showTargetLabels = multi && validFilter === 'all'

  const logElementRef = useRef<HTMLDivElement | null>(null)
  const editorHostRef = useRef<HTMLDivElement | null>(null)
  // Adopting a DOM node changes its document but keeps the old window's HTMLElement prototype.
  // Give Monaco a fresh container on each move so its focus tracker recognizes the element.
  const [{ ownerDoc, hostVersion }, setOwner] = useState<{ ownerDoc: Document | null; hostVersion: number }>({ ownerDoc: null, hostVersion: 0 })
  useLayoutEffect(() => {
    if (!hasMonaco) return
    const syncDoc = () => {
      const next = editorHostRef.current?.ownerDocument ?? null
      setOwner(current => current.ownerDoc === next ? current : { ownerDoc: next, hostVersion: current.ownerDoc ? current.hostVersion + 1 : current.hostVersion })
    }
    syncDoc()
    const adoption = windows.onDidAdopt(syncDoc)
    return () => adoption.dispose()
  }, [hasMonaco])

  const editorRef = useRef<QueryEditorInstance | undefined>(undefined)
  const [editorVersion, setEditorVersion] = useState(0)
  const modelStateRef = useRef<ModelSyncState | undefined>(undefined)
  const decorationsRef = useRef<MonacoEditor.IEditorDecorationsCollection | undefined>(undefined)
  const decorationIdsRef = useRef<string[]>([])
  const appliedDecorationsRef = useRef<MonacoEditor.IModelDeltaDecoration[]>([])
  const errorColorRef = useRef<string | undefined>(undefined)
  const lastWrapMetricsRef = useRef<{ readonly charWidth: number; readonly viewportColumn: number }>({ charWidth: 8, viewportColumn: 0 })
  const widgetsRef = useRef<Map<number, ActiveWidget>>(new Map())
  const [portalWidgets, setPortalWidgets] = useState<readonly PortalWidget[]>([])

  const atBottom = useRef(true)
  const shownError = useRef(-1)
  const autoStripTop = useRef<number | undefined>(undefined)
  const revealStrip = useCallback((instance: MonacoEditor.IStandaloneCodeEditor, line?: number) => {
    autoStripTop.current = undefined
    const end = stripEnd(instance)
    autoStripTop.current = line === undefined ? end : Math.min(instance.getTopForLineNumber(line), end)
    instance.setScrollTop(autoStripTop.current)
  }, [])

  // Latest state refs read by Monaco event callbacks without tearing down the editor instance.
  const latestRef = useRef<{
    tabId: string; queryId: string; firstError: boolean; visible: boolean; doc: MessagesDocumentView | undefined
    commands: Workbench['commands']; queries: Workbench['queries']; gestures: Workbench['gestures']
  }>({
    tabId, queryId: tab.queryId, firstError: !!firstError, visible, doc: undefined,
    commands, queries, gestures
  })
  latestRef.current.tabId = tabId
  latestRef.current.queryId = tab.queryId
  latestRef.current.firstError = !!firstError
  latestRef.current.visible = visible
  latestRef.current.commands = commands
  latestRef.current.queries = queries
  latestRef.current.gestures = gestures

  const clearDecorations = useCallback(() => {
    appliedDecorationsRef.current = []
    if (decorationsRef.current) {
      decorationsRef.current.clear()
      decorationsRef.current = undefined
    } else if (decorationIdsRef.current.length > 0) {
      const instance = editorRef.current?.instance
      if (instance && typeof instance.deltaDecorations === 'function') {
        decorationIdsRef.current = instance.deltaDecorations(decorationIdsRef.current, [])
      } else {
        decorationIdsRef.current = []
      }
    }
  }, [])

  const clearWidgets = useCallback((instance?: MonacoEditor.IStandaloneCodeEditor) => {
    const target = instance ?? editorRef.current?.instance
    if (widgetsRef.current.size === 0) return
    for (const active of widgetsRef.current.values()) {
      target?.removeContentWidget?.(active.widget)
    }
    widgetsRef.current.clear()
    setPortalWidgets(current => current.length === 0 ? current : [])
  }, [])

  const syncVisibleWidgets = useCallback((relayoutExisting = false) => {
    const instance = editorRef.current?.instance
    const state = modelStateRef.current
    const doc = latestRef.current.doc
    const hostDoc = ownerDoc
    if (!instance || !state || state.model.isDisposed() || !doc || !hostDoc || !latestRef.current.visible) {
      clearWidgets(instance)
      return
    }
    const ranges = typeof instance.getVisibleRanges === 'function'
      ? instance.getVisibleRanges()
      : doc.lineCount > 0 ? [{ startLineNumber: 1, endLineNumber: Math.min(doc.lineCount, 40) }] : []
    const nextSpans = visibleErrorSpansWithLine(doc.errorSpans, ranges)
    const nextKeys = new Set(nextSpans.map(span => span.originalIndex))
    let changed = false

    for (const [key, active] of widgetsRef.current) {
      if (!nextKeys.has(key)) {
        instance.removeContentWidget?.(active.widget)
        widgetsRef.current.delete(key)
        changed = true
      }
    }

    const maxLines = state.model.getLineCount()
    for (const span of nextSpans) {
      if (span.startLine > maxLines) continue
      const existing = widgetsRef.current.get(span.originalIndex)
      if (existing) {
        const lineChanged = existing.span.startLine !== span.startLine || existing.span.line !== span.line || existing.span.dialect !== span.dialect
        existing.span = span
        if (lineChanged) {
          existing.measuredWidth = undefined
          existing.needsLayout = true
          instance.layoutContentWidget?.(existing.widget)
          changed = true
        } else if (relayoutExisting) {
          instance.layoutContentWidget?.(existing.widget)
        }
        continue
      }
      const domNode = hostDoc.createElement('div')
      domNode.className = 'monaco-message-link-widget'
      const active: ActiveWidget = {
        key: span.originalIndex,
        span,
        domNode,
        measuredWidth: undefined,
        wrapped: false,
        needsLayout: true,
        widget: {
          getId: () => `varia.messages.goToLine.${span.originalIndex}`,
          getDomNode: () => domNode,
          getPosition: () => {
            const currentModel = modelStateRef.current?.model
            if (!currentModel || currentModel.isDisposed()) return null
            const lineNumber = Math.min(active.span.startLine, currentModel.getLineCount())
            if (lineNumber < 1) return null
            const column = currentModel.getLineMaxColumn(lineNumber)
            const layout = instance.getLayoutInfo?.()
            const pos = instance.getScrolledVisiblePosition?.({ lineNumber, column })
            const fallbackWidth = estimatedLinkWidthPx(active.span.line ?? 0)
            // Use the cached width measured once after portal mount (never read offsetWidth during scroll ticks).
            const widgetWidth = active.measuredWidth !== undefined ? active.measuredWidth + 10 : fallbackWidth
            const usableRight = layout ? layout.contentLeft + layout.contentWidth - layout.verticalScrollbarWidth : undefined
            const overflowsRight = !!pos && usableRight !== undefined && pos.left + widgetWidth > usableRight
            // Only move BELOW when Monaco actually wrapped the spacer onto a blank visual line inside `lineNumber`,
            // guaranteeing the pill never floats over lineNumber + 1.
            let hasWrappedLineBelow = true
            if (overflowsRight && pos && typeof instance.getTopForLineNumber === 'function' && typeof instance.getScrollTop === 'function') {
              const posBottom = instance.getScrollTop() + pos.top + pos.height
              if (lineNumber < currentModel.getLineCount()) {
                hasWrappedLineBelow = posBottom + 1 < instance.getTopForLineNumber(lineNumber + 1)
              } else {
                const scrollHeight = instance.getScrollHeight?.()
                const bottomPadding = latestRef.current.firstError ? instance.getRawOptions().padding?.bottom ?? compactPaddingBottomPx : fullPaddingBottomPx
                hasWrappedLineBelow = scrollHeight === undefined || posBottom + 1 < scrollHeight - bottomPadding
              }
            }
            const shouldWrap = overflowsRight && hasWrappedLineBelow
            if (shouldWrap !== active.wrapped) {
              active.wrapped = shouldWrap
              if (shouldWrap) domNode.dataset.wrapped = 'true'
              else delete domNode.dataset.wrapped
            }
            if (shouldWrap) {
              return {
                position: { lineNumber, column },
                preference: [belowContentWidgetPreference]
              }
            }
            return {
              position: { lineNumber, column },
              preference: [exactContentWidgetPreference]
            }
          }
        }
      }
      widgetsRef.current.set(span.originalIndex, active)
      instance.addContentWidget?.(active.widget)
      changed = true
    }

    if (changed) {
      setPortalWidgets(nextSpans
        .map(span => {
          const active = widgetsRef.current.get(span.originalIndex)
          return active ? { key: active.key, span: active.span, domNode: active.domNode } : undefined
        })
        .filter((item): item is PortalWidget => item !== undefined))
    }
  }, [ownerDoc, clearWidgets])

  const applyDecorations = useCallback(() => {
    const instance = editorRef.current?.instance
    const state = modelStateRef.current
    const doc = latestRef.current.doc
    if (!instance || !state || state.model.isDisposed() || !doc || !ownerDoc) {
      clearDecorations()
      return
    }
    const { charWidth, viewportColumn } = editorWrapMetrics(instance)
    lastWrapMetricsRef.current = { charWidth, viewportColumn }
    errorColorRef.current = resolveErrorColor(ownerDoc)
    const decorations = buildDecorationsForSpans(doc.spans, state.model, errorColorRef.current, charWidth, viewportColumn)
    appliedDecorationsRef.current = decorations
    if (typeof instance.createDecorationsCollection === 'function') {
      if (!decorationsRef.current) decorationsRef.current = instance.createDecorationsCollection(decorations)
      else decorationsRef.current.set(decorations)
    } else if (typeof instance.deltaDecorations === 'function') {
      decorationIdsRef.current = instance.deltaDecorations(decorationIdsRef.current, decorations)
    }
  }, [ownerDoc, clearDecorations])

  const appendDecorations = useCallback((addedSpans: readonly MessageLineSpan[]) => {
    if (addedSpans.length === 0) return
    const instance = editorRef.current?.instance
    const state = modelStateRef.current
    if (!instance || !state || state.model.isDisposed() || !ownerDoc) return
    const { charWidth, viewportColumn } = editorWrapMetrics(instance)
    if (Math.abs(charWidth - lastWrapMetricsRef.current.charWidth) > 0.25 || viewportColumn !== lastWrapMetricsRef.current.viewportColumn) {
      applyDecorations()
      return
    }
    const delta = buildDecorationsForSpans(addedSpans, state.model, errorColorRef.current, charWidth, viewportColumn)
    if (delta.length === 0) return
    if (typeof instance.createDecorationsCollection === 'function') {
      if (!decorationsRef.current) {
        appliedDecorationsRef.current = delta
        decorationsRef.current = instance.createDecorationsCollection(delta)
      } else if (typeof decorationsRef.current.append === 'function') {
        decorationsRef.current.append(delta)
      } else {
        appliedDecorationsRef.current.push(...delta)
        decorationsRef.current.set(appliedDecorationsRef.current)
      }
    } else if (typeof instance.deltaDecorations === 'function') {
      const addedIds = instance.deltaDecorations([], delta)
      decorationIdsRef.current.push(...addedIds)
    }
  }, [ownerDoc, applyDecorations])

  // Single read-only Monaco instance while Messages is visible; disposed on hide (including Close Results), unmount, or window change.
  useEffect(() => {
    if (!hasMonaco || !visible) return
    const host = editorHostRef.current
    const logEl = logElementRef.current
    if (!host || !logEl || !ownerDoc || host.ownerDocument !== ownerDoc) return

    const created = createQueryEditor(workbench, host, {
      readOnly: { message: 'Messages are read-only.' },
      compact: true,
      ariaLabel: 'Messages',
      contextKey: peekEditorContextKey,
      inEditorPane: false,
      definitionLinks: false
    })
    const instance = created.instance

    const applyLocalOptions = () => {
      const compact = latestRef.current.firstError
      instance.updateOptions({
        lineNumbers: 'off',
        lineDecorationsWidth: 14,
        lineNumbersMinChars: 0,
        glyphMargin: false,
        folding: false,
        minimap: { enabled: false },
        stickyScroll: { enabled: false },
        wordWrap: 'on',
        wrappingIndent: 'none',
        ...sentenceWrap(workbench.monaco),
        renderWhitespace: 'none',
        renderLineHighlight: 'none',
        guides: { indentation: false, bracketPairs: false, highlightActiveIndentation: false },
        matchBrackets: 'never',
        bracketPairColorization: { enabled: false },
        occurrencesHighlight: 'off',
        selectionHighlight: true,
        scrollBeyondLastLine: false,
        overviewRulerLanes: 2,
        hideCursorInOverviewRuler: true,
        overviewRulerBorder: false,
        cursorStyle: 'line-thin',
        links: false,
        hover: { enabled: 'off' },
        quickSuggestions: false,
        parameterHints: { enabled: false },
        codeLens: false,
        padding: { top: compact ? 4 : 10, bottom: compact ? compactPaddingBottomPx : fullPaddingBottomPx },
        scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, alwaysConsumeMouseWheel: false }
      })
    }
    applyLocalOptions()
    const unsubOptions = workbench.editorOptions?.subscribe?.(() => {
      applyLocalOptions()
      applyDecorations()
      for (const active of widgetsRef.current.values()) {
        const width = active.domNode.offsetWidth
        active.measuredWidth = width > 0 ? width : undefined
      }
      syncVisibleWidgets(true)
    })
    const unsubTheme = workbench.theme?.subscribe?.(() => applyDecorations())

    const unregisterController = registerMessagesEditor(logEl, {
      selectedText: () => {
        const model = modelStateRef.current?.model
        const selection = instance.getSelection?.()
        if (!model || model.isDisposed() || !selection || selection.isEmpty()) return ''
        return model.getValueInRange(selection)
      },
      hasText: () => {
        const model = modelStateRef.current?.model
        return !!model && !model.isDisposed() && model.getValueLength() > 0
      },
      selectAll: () => {
        const model = modelStateRef.current?.model
        if (!model || model.isDisposed()) return
        instance.setSelection?.(model.getFullModelRange())
        instance.focus()
      },
      focus: () => { instance.focus() }
    })

    const onScroll = instance.onDidScrollChange?.(event => {
      const layout = instance.getLayoutInfo?.()
      const height = layout?.height ?? 0
      // Appending lines changes scrollHeight without a scroll by the reader.
      if (event.scrollTopChanged !== false) {
        // Resizing can clamp the automatic position. Any other scroll gives control to the reader.
        const target = autoStripTop.current
        if (target !== undefined && event.scrollTop !== Math.min(target, Math.max(0, event.scrollHeight - height))) autoStripTop.current = undefined
        atBottom.current = event.scrollTop + height >= event.scrollHeight - 6
        if (!latestRef.current.firstError && !atBottom.current && shownError.current === -1) shownError.current = 0
      }
      syncVisibleWidgets(!!event.scrollLeftChanged)
    })
    const onLayout = instance.onDidLayoutChange?.(() => {
      const { doc, firstError, visible } = latestRef.current
      if (firstError && visible && doc && autoStripTop.current !== undefined && instance.getModel() && instance.getLayoutInfo().height > 0) revealStrip(instance, doc.firstErrorLine)
      const next = editorWrapMetrics(instance)
      if (Math.abs(next.charWidth - lastWrapMetricsRef.current.charWidth) > 0.25 || next.viewportColumn !== lastWrapMetricsRef.current.viewportColumn) {
        applyDecorations()
      }
      syncVisibleWidgets(true)
      syncDockAria()
    })
    const onMouseDown = instance.onMouseDown?.(event => {
      if (!event.event.leftButton || event.event.detail !== 2) return
      const targetEl = event.event.browserEvent.target as Element | null
      if (targetEl?.closest?.('button')) return
      const lineNumber = event.target.position?.lineNumber
      if (!lineNumber) return
      const { doc, tabId: activeTabId, queryId, commands: cmds, queries: qs, gestures: gs } = latestRef.current
      if (!doc || !gs.matches('messages.revealError', event.event.browserEvent)) return
      const span = findErrorSpanAtLine(doc.errorSpans, lineNumber)
      if (!span || span.line === undefined) return
      if (qs.sourceLine(activeTabId, queryId, span.line, span.dialect) === undefined) return
      void cmds.execute('output.revealError', { tabId: activeTabId, message: { queryId, index: span.originalIndex, line: span.line } }, 'toolbar')
    })

    const watchResize = observeResize(host, () => instance.layout())
    editorRef.current = created
    setEditorVersion(v => v + 1)

    return () => {
      watchResize.dispose()
      onMouseDown?.dispose()
      onLayout?.dispose()
      onScroll?.dispose()
      unregisterController()
      unsubTheme?.()
      unsubOptions?.()
      clearWidgets(instance)
      clearDecorations()
      const state = modelStateRef.current
      modelStateRef.current = undefined
      instance.setModel(null)
      if (state && !state.model.isDisposed()) state.model.dispose()
      created.dispose()
      editorRef.current = undefined
    }
  }, [hasMonaco, visible, workbench, ownerDoc, hostVersion, applyDecorations, clearDecorations, clearWidgets, syncVisibleWidgets, revealStrip])

  // Sync padding when toggling compact strip vs full pane.
  useEffect(() => {
    editorRef.current?.instance.updateOptions({ padding: { top: firstError ? 4 : 10, bottom: firstError ? compactPaddingBottomPx : fullPaddingBottomPx } })
  }, [firstError])

  // Re-layout content widgets once React portals mount the button DOM inside each widget container.
  // Batch all offsetWidth reads before any layoutContentWidget writes to prevent interleaved layout thrash.
  useLayoutEffect(() => {
    const instance = editorRef.current?.instance
    if (!instance || typeof instance.layoutContentWidget !== 'function') return
    const toLayout: ActiveWidget[] = []
    for (const active of widgetsRef.current.values()) {
      if (active.measuredWidth === undefined) {
        const width = active.domNode.offsetWidth
        if (width > 0) active.measuredWidth = width
      }
      if (active.needsLayout) toLayout.push(active)
    }
    for (const active of toLayout) {
      active.needsLayout = false
      instance.layoutContentWidget(active.widget)
    }
  }, [portalWidgets])

  // Re-layout Monaco when BigQuery job dock mounts, unmounts, collapses, resizes, or changes card count.
  useLayoutEffect(() => {
    if (!hasMonaco || !visible) return
    editorRef.current?.instance.layout()
    syncVisibleWidgets(true)
    syncDockAria()
  }, [hasMonaco, visible, hasJobs, multiJobs.length, showDockBar, dockCollapsed, dockHeight, syncVisibleWidgets, syncDockAria])

  // Capture the outgoing binding before a layout effect detaches the model or a passive effect disposes
  // the editor. A filter change deliberately starts a different document within the same view.
  useLayoutEffect(() => {
    if (!visible) return
    const log = logElementRef.current
    return () => {
      const state = modelStateRef.current, instance = editorRef.current?.instance
      if (state?.view === view && state.filter === view.filter && instance && !state.model.isDisposed()) {
        view.position = positionOf(instance, atBottom.current, shownError.current, autoStripTop.current !== undefined)
      } else if (!hasMonaco && log && validFilter === view.filter) {
        view.position = { top: log.scrollTop, following: atBottom.current, shownError: shownError.current }
      }
    }
  }, [visible, ownerDoc, view, validFilter, hasMonaco, workbench])

  // The full log jumps to the first error once, the first time it is shown for a finished run. Read while its run ended, it
  // stays where the reader has it: at the end, or where they scrolled to. Before the effects below, which scroll.
  const readWhileRunning = useRef<object | undefined>(undefined)
  useLayoutEffect(() => {
    const running = tab.status === 'running'
    if (!firstError && visible && !running && readWhileRunning.current === view && shownError.current === -1) shownError.current = 0
    readWhileRunning.current = visible && running ? view : undefined
  }, [visible, view, firstError, tab.status])
  const jumpsToError = (line: number) => firstError ? shownError.current !== line : tab.status !== 'running' && shownError.current === -1

  // Sync text and decorations. Dispose the old model even when its lightweight view state survives.
  useLayoutEffect(() => {
    if (!hasMonaco) return
    const created = editorRef.current
    if (!created) return
    const instance = created.instance

    if (!visible) {
      created.setVisible(false)
      clearWidgets(instance)
      clearDecorations()
      latestRef.current.doc = undefined
      const prev = modelStateRef.current
      if (prev) {
        modelStateRef.current = undefined
        instance.setModel(null)
        if (!prev.model.isDisposed()) prev.model.dispose()
      }
      return
    }

    created.setVisible(true)
    const labelsMap = showTargetLabels ? targetLabels : undefined
    const tailKey = tail.length === 0 ? '' : tail.join('\u0000')
    const matchesFilter = (entry: MessageEntry): boolean => !multi || validFilter === 'all'
      || (validFilter === coordinatorFilter ? entry.targetKey === undefined : entry.targetKey === validFilter)

    let state = modelStateRef.current
    const needsNewModel = !state || state.model.isDisposed() || state.view !== view
    if (needsNewModel || state?.filter !== validFilter) autoStripTop.current = undefined
    let fullSync = needsNewModel
    let restore: MessagePosition | undefined
    if (needsNewModel) {
      restore = view.position
      clearWidgets(instance)
      clearDecorations()
      if (state) {
        modelStateRef.current = undefined
        instance.setModel(null)
        if (!state.model.isDisposed()) state.model.dispose()
      }
      const builder = new MessagesDocumentBuilder()
      const items: IndexedMessage[] = []
      for (let i = 0; i < tab.messages.length; i++) {
        const entry = tab.messages[i]
        if (matchesFilter(entry)) items.push({ entry, originalIndex: i })
      }
      builder.append(items, labelsMap)
      builder.appendTail(tail)
      const model = workbench.monaco.editor.createModel(builder.getText(), 'plaintext')
      instance.setModel(model)
      state = {
        model,
        view,
        filter: validFilter,
        tailKey,
        targetLabels: labelsMap,
        sourceLength: tab.messages.length,
        firstSource: tab.messages[0],
        lastSource: tab.messages.at(-1),
        builder
      }
      modelStateRef.current = state
      latestRef.current.doc = builder
      applyDecorations()
      instance.layout()
    } else if (state) {
      const labelsMatch = sameTargetLabels(state.targetLabels, labelsMap)
      const sameSourcePrefix = state.sourceLength === 0
        || (tab.messages.length >= state.sourceLength
          && tab.messages[0] === state.firstSource
          && tab.messages[state.sourceLength - 1] === state.lastSource)
      const unchanged = state.filter === validFilter
        && state.tailKey === tailKey
        && labelsMatch
        && tab.messages.length === state.sourceLength
        && sameSourcePrefix
      if (!unchanged) {
        const canAppend = state.filter === validFilter
          && state.tailKey === ''
          && labelsMatch
          && state.sourceLength > 0
          && tab.messages.length >= state.sourceLength
          && sameSourcePrefix
          && typeof state.model.applyEdits === 'function'
        if (canAppend) {
          const added: IndexedMessage[] = []
          for (let i = state.sourceLength; i < tab.messages.length; i++) {
            const entry = tab.messages[i]
            if (matchesFilter(entry)) added.push({ entry, originalIndex: i })
          }
          const delta = state.builder.append(added, labelsMap)
          const tailText = tail.length > 0 ? state.builder.appendTail(tail) : ''
          const appendText = delta.text + tailText
          if (appendText.length > 0) {
            const lastLine = state.model.getLineCount()
            const lastCol = state.model.getLineMaxColumn(lastLine)
            state.model.applyEdits([{
              range: { startLineNumber: lastLine, startColumn: lastCol, endLineNumber: lastLine, endColumn: lastCol },
              text: appendText
            }])
          }
          state.sourceLength = tab.messages.length
          state.lastSource = tab.messages.at(-1)
          state.tailKey = tailKey
          state.targetLabels = labelsMap
          latestRef.current.doc = state.builder
          appendDecorations(delta.spans)
        } else {
          const builder = new MessagesDocumentBuilder()
          const items: IndexedMessage[] = []
          for (let i = 0; i < tab.messages.length; i++) {
            const entry = tab.messages[i]
            if (matchesFilter(entry)) items.push({ entry, originalIndex: i })
          }
          builder.append(items, labelsMap)
          builder.appendTail(tail)
          const nextText = builder.getText()
          if (state.model.getValue() !== nextText) {
            if (state.filter === validFilter) restore = positionOf(instance, atBottom.current, shownError.current, autoStripTop.current !== undefined)
            state.model.setValue(nextText)
          }
          // Two servers can print identical lines. Their selections still belong to different filters.
          if (state.filter !== validFilter) {
            instance.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 })
            instance.setScrollTop(0)
            atBottom.current = tab.status === 'running'
            shownError.current = -1
          }
          state.filter = validFilter
          state.tailKey = tailKey
          state.targetLabels = labelsMap
          state.sourceLength = tab.messages.length
          state.firstSource = tab.messages[0]
          state.lastSource = tab.messages.at(-1)
          state.builder = builder
          latestRef.current.doc = builder
          fullSync = true
          applyDecorations()
          instance.layout()
        }
      }
    }

    const doc = latestRef.current.doc
    if (!doc) return
    const errorLine = doc.firstErrorLine
    if (restore) {
      if (restore.selection) instance.setSelection(restore.selection)
      if (firstError && restore.automaticStrip) revealStrip(instance, errorLine)
      else {
        // A reader can scroll back into the space reserved by the earlier reveal.
        if (firstError && (errorLine !== undefined || tab.status === 'cancelled')) stripEnd(instance)
        instance.setScrollTop(restore.top)
      }
      atBottom.current = restore.following
      shownError.current = restore.shownError
    } else if (needsNewModel) {
      atBottom.current = tab.status === 'running'
      shownError.current = -1
    }
    if (errorLine !== undefined && jumpsToError(errorLine)) {
      shownError.current = errorLine
      atBottom.current = false
      // At the very top: the line is the error's heading, and the strip is only a few lines tall for the text under it.
      if (firstError) revealStrip(instance, errorLine)
      else {
        const top = instance.getTopForLineNumber?.(errorLine)
        if (top !== undefined) instance.setScrollTop?.(top)
      }
    } else if (firstError && errorLine === undefined && tab.status === 'cancelled' && atBottom.current && doc.lineCount > 0) {
      revealStrip(instance)
    } else if (!(firstError && errorLine !== undefined) && atBottom.current && doc.lineCount > 0) {
      const scrollHeight = instance.getScrollHeight?.()
      const layoutHeight = instance.getLayoutInfo?.()?.height ?? 0
      if (scrollHeight !== undefined && scrollHeight > layoutHeight) instance.setScrollTop?.(scrollHeight - layoutHeight)
    }
    syncVisibleWidgets(fullSync)
  }, [hasMonaco, editorVersion, visible, tab.messages, tail, multi, showTargetLabels, targetLabels, runKey, view, validFilter, firstError, tab.status, workbench.monaco, ownerDoc, applyDecorations, appendDecorations, clearDecorations, clearWidgets, syncVisibleWidgets, revealStrip])

  // Fallback DOM scrolling when Monaco is unavailable (SSR / minimal test doubles).
  useLayoutEffect(() => {
    if (hasMonaco || !visible || !logElementRef.current) return
    const position = view.position
    atBottom.current = position?.following ?? tab.status === 'running'
    shownError.current = position?.shownError ?? -1
    logElementRef.current.scrollTop = position?.top ?? 0
  }, [hasMonaco, visible, view, runKey, validFilter])

  useLayoutEffect(() => {
    if (hasMonaco || !visible) return
    const element = logElementRef.current
    if (!element) return
    const error = firstError || tab.status !== 'running' ? filtered.findIndex(item => isRunError(item.entry)) : -1
    if (error >= 0 && jumpsToError(error)) {
      shownError.current = error
      atBottom.current = false
      const line = element.children[error]
      if (line) element.scrollTop += line.getBoundingClientRect().top - element.getBoundingClientRect().top - element.clientTop
    } else if (!(firstError && error >= 0) && atBottom.current) element.scrollTop = element.scrollHeight
  }, [hasMonaco, visible, filtered, tail.length, tab.summary?.job, multiJobs.length, firstError, runKey, validFilter, tab.status])

  const resolvedStatus = endedStatus(tab.status, tab.closedFrom)
  const dockSummary = useMemo(() => {
    if (!hasJobs) return undefined
    if (multiJobs.length > 1) {
      let okCount = 0
      let failCount = 0
      let otherCount = 0
      let totalBytes = 0
      let anyBytes = false
      for (const target of multiJobs) {
        if (target.phase === 'succeeded' || target.phase === 'committed') okCount++
        else if (target.phase === 'failed' || target.phase === 'timedOut' || target.phase === 'commitInDoubt') failCount++
        else otherCount++
        if (target.job?.bytesProcessed !== undefined) {
          totalBytes += target.job.bytesProcessed
          anyBytes = true
        }
      }
      const facts: DockFact[] = []
      if (okCount < multiJobs.length) facts.push({ text: `${formatCount(okCount)}/${formatCount(multiJobs.length)} succeeded` })
      else facts.push({ text: `${formatCount(okCount)} succeeded` })
      if (failCount > 0) facts.push({ text: `${formatCount(failCount)} failed`, tone: 'error' })
      if (otherCount > 0) facts.push({ text: `${formatCount(otherCount)} stopped`, tone: 'warning' })
      if (totalChildTables > 0) facts.push({ text: `${formatCount(totalChildTables)} script ${plural(totalChildTables, 'table')}` })
      if (anyBytes) facts.push({ text: `${formatBytes(totalBytes)} processed` })
      return { title: `BigQuery jobs (${formatCount(multiJobs.length)})`, facts }
    }
    const singleJob = hasSingleJob ? tab.summary!.job! : multiJobs[0]?.job
    const singleTargetLabel = !hasSingleJob && multiJobs.length === 1 && validFilter === 'all' ? multiJobs[0]?.label : undefined
    const singleStatus = hasSingleJob ? resolvedStatus : multiJobs[0]?.phase
    const facts: DockFact[] = []
    if (singleStatus === 'failed' || singleStatus === 'timedOut' || singleStatus === 'commitInDoubt' || singleStatus === 'lost') {
      facts.push({ text: singleStatus === 'timedOut' ? 'timed out' : 'failed', tone: 'error' })
    } else if (singleStatus === 'completedWithErrors') {
      facts.push({ text: 'completed with errors', tone: 'warning' })
    } else if (singleStatus === 'cancelled' || singleStatus === 'rolledBack' || singleStatus === 'detached') {
      facts.push({ text: singleStatus === 'detached' ? 'left running' : singleStatus === 'rolledBack' ? 'rolled back' : 'canceled', tone: 'warning' })
    }
    if (totalChildTables > 0) facts.push({ text: `${formatCount(totalChildTables)} script ${plural(totalChildTables, 'table')}` })
    if (singleJob?.bytesProcessed !== undefined) facts.push({ text: `${formatBytes(singleJob.bytesProcessed)} processed` })
    const title = singleTargetLabel ? `BigQuery job · ${singleTargetLabel}` : 'BigQuery job'
    return { title, facts }
  }, [hasJobs, hasSingleJob, multiJobs, tab.summary?.job, totalChildTables, validFilter, resolvedStatus])
  const dockStyle: CSSProperties | undefined = !dockCollapsed && !firstError && dockHeight !== undefined
    ? { height: dockHeight, maxHeight: 'calc(100% - var(--dock-log))' }
    : undefined

  const cardProps = (job: BigQueryJobSummary, targetKey?: string) => {
    const key = JSON.stringify([runKey, targetKey, job.project, job.location, job.jobId])
    return { key, state: view.card(key) }
  }
  const singleCard = hasSingleJob ? cardProps(tab.summary!.job!) : undefined
  const jobCards = hasJobs ? <>
    {singleCard && <BigQueryJobCard key={singleCard.key} state={singleCard.state}
      job={tab.summary!.job!} tabId={tabId} connectionId={singleConnectionId}
      status={resolvedStatus} elapsedMs={tab.summary!.elapsedMs} compact={!!firstError} />}
    {multiJobs.map(target => {
      const liveConnectionId = liveTargetConnections.has(target.targetKey)
        ? (liveTargetConnections.get(target.targetKey) || undefined)
        : (target.connectionId || undefined)
      const card = cardProps(target.job!, target.targetKey)
      return <BigQueryJobCard key={card.key} state={card.state}
        job={target.job!} tabId={tabId} connectionId={liveConnectionId}
        targetLabel={validFilter === 'all' ? target.label : undefined} status={target.phase}
        elapsedMs={target.elapsedMs} compact={!!firstError} />
    })}
  </> : null

  const log = hasMonaco
    ? <div ref={logElementRef} id={id} className="messages messages-monaco" role="log" aria-label={name ? 'Messages — ' + name : 'Messages'} tabIndex={-1}
        data-output-view="messages" data-tab-id={tabId} data-pane-focus="messages" data-has-jobs={hasJobs || undefined}
        onFocus={event => { if (event.target === event.currentTarget) editorRef.current?.instance.focus() }}>
        <div key={hostVersion} ref={editorHostRef} className="messages-editor-host" data-messages-editor="" />
        {portalWidgets.map(({ key, span, domNode }) => {
          const canReveal = span.line !== undefined && queries.sourceLine(tabId, tab.queryId, span.line, span.dialect) !== undefined
          const reveal = () => {
            if (canReveal && span.line !== undefined) {
              void commands.execute('output.revealError', { tabId, message: { queryId: tab.queryId, index: span.originalIndex, line: span.line } }, 'toolbar')
            }
          }
          return createPortal(
            <button type="button" className="message-source-link monaco-message-source-link" disabled={!canReveal}
              title={canReveal ? `Go to Line ${span.line}` : 'The query text has changed since execution, or this source is no longer open.'}
              onClick={reveal}>
              <Icon name="go-to-file" /><span>Go to Line {span.line}</span>
            </button>,
            domNode,
            `msg-link-${runKey}-${key}`
          )
        })}
        {jobCards && <div ref={dockRef} className="messages-job-dock" data-compact={firstError || undefined}
          data-collapsed={(showDockBar && dockCollapsed) || undefined} data-job-count={totalJobs} style={dockStyle}>
          {!firstError && !dockCollapsed && <div key={runKey + visible} className="messages-job-dock-splitter" role="separator" aria-orientation="horizontal"
            aria-label="Resize BigQuery jobs pane" aria-controls={dockBodyId}
            aria-valuenow={dockAria.now} aria-valuemin={dockAria.min} aria-valuemax={dockAria.max} tabIndex={0}
            title="Drag to resize BigQuery jobs pane (double-click to reset)"
            onPointerDown={onDockSplitterDown} onDoubleClick={() => setDockHeight(undefined)} onKeyDown={onDockSplitterKey} />}
          {showDockBar && dockSummary && <div className="messages-job-dock-bar">
            <button type="button" className="messages-job-dock-toggle" aria-expanded={!dockCollapsed} aria-controls={dockBodyId}
              onClick={toggleDock}>
              <Icon name={dockCollapsed ? 'chevron-right' : 'chevron-down'} />
              <span className="messages-job-dock-title">{dockSummary.title}</span>
              {dockSummary.facts.length > 0 && <span className="messages-job-dock-facts">
                {dockSummary.facts.map((fact, index) => <span key={index}>
                  <span aria-hidden="true"> · </span>
                  <span className="messages-job-dock-fact" data-tone={fact.tone}>{fact.text}</span>
                </span>)}
              </span>}
            </button>
          </div>}
          {(!showDockBar || !dockCollapsed) && <div id={dockBodyId} ref={dockBody} className="messages-job-dock-body"
            onScroll={event => { view.dockTop = event.currentTarget.scrollTop }}>{jobCards}</div>}
        </div>}
      </div>
    : <div ref={logElementRef} id={id} className="messages" role="log" aria-label={name ? 'Messages — ' + name : 'Messages'} tabIndex={0} data-output-view="messages" data-tab-id={tabId} data-pane-focus="messages"
        onScroll={event => { const element = event.currentTarget; atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 4 }}>
        {filtered.map(({ entry, originalIndex }) => <Message key={originalIndex} entry={entry} index={originalIndex} tabId={tabId} queryId={tab.queryId}
          targetLabel={showTargetLabels && entry.targetKey ? targetLabels.get(entry.targetKey) ?? entry.targetKey : undefined}
          commands={commands} gestures={gestures}
          canReveal={entry.kind === 'error' && queries.sourceLine(tabId, tab.queryId, entry.line, entry.dialect) !== undefined} />)}
        {tail.map((line, index) => <pre key={'tail' + index} className="msg">{line || ' '}</pre>)}
        {jobCards}
      </div>

  if (!multi) return log

  // Compact <select> when targets > 6 or inside MessagesStrip (`firstError`) so pills never wrap and crowd the strip.
  const useSelect = targets.length > 6 || !!firstError
  const coordErrs = errorCounts.get(coordinatorFilter) ?? 0
  return <div className="messages-container" data-compact={firstError || undefined}>
    <div className="messages-filter-bar" role="region" aria-label="Filter Messages by Server">
      {useSelect
        ? <select className="messages-filter-select" aria-label="Filter Messages by Server" value={validFilter} onChange={event => setFilter(event.target.value)}>
            <option value="all">All servers ({tab.messages.length})</option>
            {hasCoordinatorLines && <option value={coordinatorFilter}>Coordinator{coordErrs > 0 ? ` (${coordErrs} ${coordErrs === 1 ? 'error' : 'errors'})` : ''}</option>}
            {targets.map(target => {
              const errs = errorCounts.get(target.targetKey) ?? 0
              return <option key={target.targetKey} value={target.targetKey}>{target.label}{errs > 0 ? ` (${errs} ${errs === 1 ? 'error' : 'errors'})` : ''}</option>
            })}
          </select>
        : <div className="messages-filter-pills" role="group" aria-label="Filter Messages by Server">
            <button type="button" className="messages-filter-pill" aria-pressed={validFilter === 'all'} onClick={() => setFilter('all')}>All</button>
            {hasCoordinatorLines && <button type="button" className="messages-filter-pill" aria-pressed={validFilter === coordinatorFilter} data-has-error={coordErrs > 0 || undefined}
              aria-label={coordErrs > 0 ? `Coordinator, ${coordErrs} ${coordErrs === 1 ? 'error' : 'errors'}` : undefined}
              onClick={() => setFilter(coordinatorFilter)}>
              <span>Coordinator</span>
              {coordErrs > 0 && <span className="messages-filter-err" aria-hidden="true">!</span>}
            </button>}
            {targets.map(target => {
              const errs = errorCounts.get(target.targetKey) ?? 0
              return <button key={target.targetKey} type="button" className="messages-filter-pill" aria-pressed={validFilter === target.targetKey} data-has-error={errs > 0 || undefined}
                aria-label={errs > 0 ? `${target.label}, ${errs} ${errs === 1 ? 'error' : 'errors'}` : undefined}
                onClick={() => setFilter(target.targetKey)}>
                <span>{target.label}</span>
                {errs > 0 && <span className="messages-filter-err" aria-hidden="true">!</span>}
              </button>
            })}
          </div>}
    </div>
    {log}
  </div>
}
