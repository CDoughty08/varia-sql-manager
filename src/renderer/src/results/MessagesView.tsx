import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { editor as MonacoEditor } from 'monaco-editor'
import type { MessageEntry } from '../../../shared/contracts'
import { hasMultiSummary, type TabResults } from './ResultsService'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import type { Workbench } from '../core/workbench'
import { observeResize } from '../core/windows'
import { createQueryEditor, type QueryEditorInstance } from '../editor/create-editor'
import { peekEditorContextKey } from '../explorer/peek-editor'
import Icon from '../Icon'
import BigQueryJobCard, { jobLinkConnection } from './BigQueryJobCard'
import { buildMessagesDocument, findErrorSpanAtLine, visibleErrorSpansWithLine, type MessageLineSpan, type MessagesDocument } from './messages-document'
import { registerMessagesEditor } from './messages-editor-registry'
import { endedStatus } from './status'

export { jobLinkConnection }

const coordinatorFilter = '__coordinator__'
const exactContentWidgetPreference = 0 // monaco.editor.ContentWidgetPositionPreference.EXACT
const rightOverviewRulerLane = 4 // monaco.editor.OverviewRulerLane.Right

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
      title={canReveal ? `Go to line ${entry.line}` : 'The query text has changed since execution, or this source is no longer open.'} onClick={reveal}>
      <Icon name="go-to-file" /><span>Go to line {entry.line}</span>
    </button>}
  </div>
})

/** What Messages show after the last message: SSMS's line when SQL Server sent nothing (Varia's own notices do not
 *  count), then the completion time. */
export function messageTail(tab: Pick<TabResults, 'status' | 'messages' | 'notices' | 'summary'> & Partial<Pick<TabResults, 'multiSummary'>>): string[] {
  if (tab.status === 'running') return []
  const lines = tab.messages.length - tab.notices === 0 && (tab.status === 'completed' || tab.status === 'closed') ? ['Commands completed successfully.'] : []
  const completedAt = tab.summary?.completedAt ?? tab.multiSummary?.completedAt
  if (completedAt) lines.push('', 'Completion time: ' + completedAt)
  return lines
}

interface ModelSyncState {
  readonly model: MonacoEditor.ITextModel
  readonly runKey: string
  filter: string
  entryCount: number
  tailCount: number
  text: string
  firstEntry?: MessageEntry
  lastEntry?: MessageEntry
}

interface ActiveWidget {
  readonly key: number
  span: MessageLineSpan
  readonly domNode: HTMLDivElement
  readonly widget: MonacoEditor.IContentWidget
}

interface PortalWidget {
  readonly key: number
  readonly span: MessageLineSpan
  readonly domNode: HTMLDivElement
}

function buildDecorations(
  doc: MessagesDocument,
  model: MonacoEditor.ITextModel,
  errorColor: string | undefined
): MonacoEditor.IModelDeltaDecoration[] {
  const decorations: MonacoEditor.IModelDeltaDecoration[] = []
  const maxLines = model.getLineCount()
  for (const span of doc.spans) {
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
        options: { inlineClassName: 'messages-target-tag-inline' }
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
          inlineClassName: 'messages-error-text',
          linesDecorationsClassName: 'messages-error-gutter',
          ...errorColor ? { overviewRuler: { color: errorColor, position: rightOverviewRulerLane } } : {}
        }
      })
    } else if (span.isTruncationNotice) {
      decorations.push({
        range: {
          startLineNumber: span.startLine,
          startColumn: 1,
          endLineNumber: endLine,
          endColumn
        },
        options: { inlineClassName: 'messages-notice-text' }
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
export default function MessagesView({ id, tabId, tab, firstError, visible = true }: {
  id?: string; tabId: string; tab: TabResults; firstError?: boolean; visible?: boolean
}) {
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
  const liveTargetConnections = useMemo(
    () => new Map((tabDoc?.multiTargets ?? []).map(target => [target.targetId, target.connectionId])),
    [tabDoc?.multiTargets]
  )

  const multi = hasMultiSummary(tab)
  const targets = multi ? tab.multi!.targets : []
  const runKey = `${tabId}\u0000${tab.queryId}`
  const [filterState, setFilterState] = useState<{ readonly runKey: string; readonly value: string }>({ runKey, value: 'all' })
  const setFilter = useCallback((value: string) => setFilterState({ runKey, value }), [runKey])
  const filter = filterState.runKey === runKey ? filterState.value : 'all'
  const hasCoordinatorLines = useMemo(() => multi && tab.messages.some(entry => entry.targetKey === undefined), [multi, tab.messages])
  const validFilter = filter === 'all'
    || (filter === coordinatorFilter && hasCoordinatorLines)
    || targets.some(target => target.targetKey === filter)
    ? filter
    : 'all'

  const targetLabels = useMemo(() => new Map(targets.map(target => [target.targetKey, target.label])), [targets])
  const errorCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const entry of tab.messages) {
      if (entry.kind !== 'error') continue
      const key = entry.targetKey ?? coordinatorFilter
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [tab.messages])
  const filtered = useMemo(() => {
    const indexed = tab.messages.map((entry, originalIndex) => ({ entry, originalIndex }))
    if (!multi || validFilter === 'all') return indexed
    if (validFilter === coordinatorFilter) return indexed.filter(item => item.entry.targetKey === undefined)
    return indexed.filter(item => item.entry.targetKey === validFilter)
  }, [tab.messages, multi, validFilter])

  const multiJobs = useMemo(() => {
    if (!multi || tab.status === 'running') return []
    return targets.filter(target => target.job && (validFilter === 'all' || validFilter === target.targetKey))
  }, [multi, tab.status, targets, validFilter])
  const hasSingleJob = tab.status !== 'running' && !!tab.summary?.job
  const hasJobs = hasSingleJob || multiJobs.length > 0

  const tail = useMemo(() => messageTail(tab), [tab.status, tab.messages.length, tab.notices, tab.summary?.completedAt, tab.multiSummary?.completedAt])
  const showTargetLabels = multi && validFilter === 'all'
  const messageDoc = useMemo(
    () => hasMonaco ? buildMessagesDocument(filtered, tail, showTargetLabels ? targetLabels : undefined) : undefined,
    [hasMonaco, filtered, tail, showTargetLabels, targetLabels]
  )

  // Track ownerDocument so popout/dock-back recreates the Monaco instance in the new window's document.
  const logElementRef = useRef<HTMLDivElement | null>(null)
  const editorHostRef = useRef<HTMLDivElement | null>(null)
  const [ownerDoc, setOwnerDoc] = useState<Document | null>(null)
  const setLogRef = useCallback((element: HTMLDivElement | null) => {
    logElementRef.current = element
    const nextDoc = element?.ownerDocument ?? null
    setOwnerDoc(current => current === nextDoc ? current : nextDoc)
  }, [])

  const editorRef = useRef<QueryEditorInstance | undefined>(undefined)
  const [editorVersion, setEditorVersion] = useState(0)
  const modelStateRef = useRef<ModelSyncState | undefined>(undefined)
  const decorationsRef = useRef<MonacoEditor.IEditorDecorationsCollection | undefined>(undefined)
  const decorationIdsRef = useRef<string[]>([])
  const widgetsRef = useRef<Map<number, ActiveWidget>>(new Map())
  const [portalWidgets, setPortalWidgets] = useState<readonly PortalWidget[]>([])

  const atBottom = useRef(true)
  const shownError = useRef(-1)
  const lastRun = useRef(runKey)
  const lastFilter = useRef(validFilter)

  // Latest state refs read by Monaco event callbacks without tearing down the editor instance.
  const latestRef = useRef({
    tabId, queryId: tab.queryId, firstError: !!firstError, visible, doc: messageDoc,
    commands, queries, gestures
  })
  latestRef.current = {
    tabId, queryId: tab.queryId, firstError: !!firstError, visible, doc: messageDoc,
    commands, queries, gestures
  }

  const clearDecorations = useCallback(() => {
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

  const syncVisibleWidgets = useCallback(() => {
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
        instance.layoutContentWidget?.(existing.widget)
        if (lineChanged) changed = true
        continue
      }
      const domNode = hostDoc.createElement('div')
      domNode.className = 'monaco-message-link-widget'
      const active: ActiveWidget = {
        key: span.originalIndex,
        span,
        domNode,
        widget: {
          getId: () => `varia.messages.goToLine.${span.originalIndex}`,
          getDomNode: () => domNode,
          getPosition: () => {
            const currentModel = modelStateRef.current?.model
            if (!currentModel || currentModel.isDisposed()) return null
            const lineNumber = Math.min(active.span.startLine, currentModel.getLineCount())
            if (lineNumber < 1) return null
            return {
              position: { lineNumber, column: currentModel.getLineMaxColumn(lineNumber) },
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
    const decorations = buildDecorations(doc, state.model, resolveErrorColor(ownerDoc))
    if (typeof instance.createDecorationsCollection === 'function') {
      if (!decorationsRef.current) decorationsRef.current = instance.createDecorationsCollection(decorations)
      else decorationsRef.current.set(decorations)
    } else if (typeof instance.deltaDecorations === 'function') {
      decorationIdsRef.current = instance.deltaDecorations(decorationIdsRef.current, decorations)
    }
  }, [ownerDoc, clearDecorations])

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
        padding: { top: compact ? 4 : 10, bottom: compact ? 6 : 10 },
        scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, alwaysConsumeMouseWheel: false }
      })
    }
    applyLocalOptions()
    const unsubOptions = workbench.editorOptions?.subscribe?.(() => applyLocalOptions())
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
      atBottom.current = event.scrollTop + height >= event.scrollHeight - 6
      syncVisibleWidgets()
    })
    const onLayout = instance.onDidLayoutChange?.(() => syncVisibleWidgets())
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
  }, [hasMonaco, visible, workbench, ownerDoc, applyDecorations, clearDecorations, clearWidgets, syncVisibleWidgets])

  // Sync padding when toggling compact strip vs full pane.
  useEffect(() => {
    editorRef.current?.instance.updateOptions({ padding: { top: firstError ? 4 : 10, bottom: firstError ? 6 : 10 } })
  }, [firstError])

  // Re-layout Monaco when BigQuery job dock mounts, unmounts, or changes card count.
  useLayoutEffect(() => {
    if (!hasMonaco || !visible) return
    editorRef.current?.instance.layout()
    syncVisibleWidgets()
  }, [hasMonaco, visible, hasJobs, multiJobs.length, syncVisibleWidgets])

  // Sync message text, error decorations, scroll position, and strict model disposal on run change / hide (including Close Results).
  useLayoutEffect(() => {
    if (!hasMonaco) return
    const created = editorRef.current
    if (!created) return
    const instance = created.instance

    if (!visible) {
      created.setVisible(false)
      clearWidgets(instance)
      clearDecorations()
      const prev = modelStateRef.current
      if (prev) {
        modelStateRef.current = undefined
        instance.setModel(null)
        if (!prev.model.isDisposed()) prev.model.dispose()
      }
      return
    }

    created.setVisible(true)
    const doc = messageDoc
    if (!doc) return

    if (lastRun.current !== runKey) {
      lastRun.current = runKey
      shownError.current = -1
      atBottom.current = tab.status === 'running'
    }
    if (lastFilter.current !== validFilter) {
      lastFilter.current = validFilter
      shownError.current = -1
    }

    let state = modelStateRef.current
    const needsNewModel = !state || state.model.isDisposed() || state.runKey !== runKey
    if (needsNewModel) {
      if (tab.status !== 'running') atBottom.current = false
      clearWidgets(instance)
      clearDecorations()
      if (state) {
        modelStateRef.current = undefined
        instance.setModel(null)
        if (!state.model.isDisposed()) state.model.dispose()
      }
      const model = workbench.monaco.editor.createModel(doc.text, 'plaintext')
      instance.setModel(model)
      state = {
        model,
        runKey,
        filter: validFilter,
        entryCount: filtered.length,
        tailCount: tail.length,
        text: doc.text,
        firstEntry: filtered[0]?.entry,
        lastEntry: filtered.at(-1)?.entry
      }
      modelStateRef.current = state
    } else if (state && state.text !== doc.text) {
      const canAppend = state.filter === validFilter
        && state.tailCount === 0
        && state.entryCount > 0
        && filtered.length >= state.entryCount
        && filtered[0]?.entry === state.firstEntry
        && filtered[state.entryCount - 1]?.entry === state.lastEntry
        && doc.text.length > state.text.length
        && doc.text.charCodeAt(state.text.length) === 10
        && doc.text.startsWith(state.text)
        && typeof state.model.applyEdits === 'function'
      if (canAppend) {
        const lastLine = state.model.getLineCount()
        const lastCol = state.model.getLineMaxColumn(lastLine)
        state.model.applyEdits([{
          range: { startLineNumber: lastLine, startColumn: lastCol, endLineNumber: lastLine, endColumn: lastCol },
          text: doc.text.slice(state.text.length)
        }])
      } else {
        state.model.setValue(doc.text)
      }
      state.filter = validFilter
      state.entryCount = filtered.length
      state.tailCount = tail.length
      state.text = doc.text
      state.firstEntry = filtered[0]?.entry
      state.lastEntry = filtered.at(-1)?.entry
    }

    applyDecorations()
    instance.layout()
    if (firstError && doc.firstErrorLine !== undefined) {
      if (shownError.current !== doc.firstErrorLine) {
        shownError.current = doc.firstErrorLine
        instance.revealLineNearTop?.(doc.firstErrorLine)
      }
    } else if (atBottom.current && doc.lineCount > 0) {
      const scrollHeight = instance.getScrollHeight?.()
      const layoutHeight = instance.getLayoutInfo?.()?.height ?? 0
      if (scrollHeight !== undefined && scrollHeight > layoutHeight) instance.setScrollTop?.(scrollHeight - layoutHeight)
    }
    syncVisibleWidgets()
  }, [hasMonaco, editorVersion, visible, messageDoc, filtered, tail.length, runKey, validFilter, firstError, tab.status, workbench.monaco, ownerDoc, applyDecorations, clearDecorations, clearWidgets, syncVisibleWidgets])

  // Fallback DOM scrolling when Monaco is unavailable (SSR / minimal test doubles).
  useLayoutEffect(() => {
    if (hasMonaco) return
    if (lastRun.current !== runKey) {
      lastRun.current = runKey
      shownError.current = -1
      atBottom.current = tab.status === 'running'
    }
    if (lastFilter.current !== validFilter) {
      lastFilter.current = validFilter
      shownError.current = -1
    }
    const element = logElementRef.current
    if (!element) return
    const error = firstError ? filtered.findIndex(item => item.entry.kind === 'error') : -1
    if (error >= 0) {
      if (shownError.current === error) return
      shownError.current = error
      const line = element.children[error]
      if (line) element.scrollTop += line.getBoundingClientRect().top - element.getBoundingClientRect().top - element.clientTop
      return
    }
    if (atBottom.current) element.scrollTop = element.scrollHeight
  }, [hasMonaco, filtered, tail.length, tab.summary?.job, multiJobs.length, firstError, runKey, validFilter, tab.status])

  const resolvedStatus = endedStatus(tab.status, tab.closedFrom)
  const jobCards = hasJobs ? <>
    {hasSingleJob && <BigQueryJobCard key={`${tabId}:${tab.queryId}:${tab.summary!.job!.jobId}`}
      job={tab.summary!.job!} tabId={tabId} connectionId={tabConnectionId}
      status={resolvedStatus} elapsedMs={tab.summary!.elapsedMs} compact={!!firstError} />}
    {multiJobs.map(target => {
      const liveConnectionId = liveTargetConnections.has(target.targetKey)
        ? (liveTargetConnections.get(target.targetKey) || undefined)
        : (target.connectionId || undefined)
      return <BigQueryJobCard key={`${tabId}:${tab.queryId}:${target.targetKey}:${target.job!.jobId}`}
        job={target.job!} tabId={tabId} connectionId={liveConnectionId}
        targetLabel={validFilter === 'all' ? target.label : undefined} status={target.phase}
        elapsedMs={target.elapsedMs} compact={!!firstError} />
    })}
  </> : null

  const log = hasMonaco
    ? <div ref={setLogRef} id={id} className="messages messages-monaco" role="log" aria-label="Messages" tabIndex={-1}
        data-output-view="messages" data-tab-id={tabId} data-pane-focus="messages" data-has-jobs={hasJobs || undefined}
        onFocus={event => { if (event.target === event.currentTarget) editorRef.current?.instance.focus() }}>
        <div ref={editorHostRef} className="messages-editor-host" data-messages-editor="" />
        {portalWidgets.map(({ key, span, domNode }) => {
          const canReveal = span.line !== undefined && queries.sourceLine(tabId, tab.queryId, span.line, span.dialect) !== undefined
          const reveal = () => {
            if (canReveal && span.line !== undefined) {
              void commands.execute('output.revealError', { tabId, message: { queryId: tab.queryId, index: span.originalIndex, line: span.line } }, 'toolbar')
            }
          }
          return createPortal(
            <button type="button" className="message-source-link monaco-message-source-link" disabled={!canReveal}
              title={canReveal ? `Go to line ${span.line}` : 'The query text has changed since execution, or this source is no longer open.'}
              onClick={reveal}>
              <Icon name="go-to-file" /><span>Go to line {span.line}</span>
            </button>,
            domNode,
            `msg-link-${runKey}-${key}`
          )
        })}
        {jobCards && <div className="messages-job-dock" data-compact={firstError || undefined}>{jobCards}</div>}
      </div>
    : <div ref={setLogRef} id={id} className="messages" role="log" aria-label="Messages" tabIndex={0} data-output-view="messages" data-tab-id={tabId} data-pane-focus="messages"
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
    <div className="messages-filter-bar" role="region" aria-label="Filter messages by server">
      {useSelect
        ? <select className="messages-filter-select" aria-label="Filter messages by server" value={validFilter} onChange={event => setFilter(event.target.value)}>
            <option value="all">All servers ({tab.messages.length})</option>
            {hasCoordinatorLines && <option value={coordinatorFilter}>Coordinator{coordErrs > 0 ? ` (${coordErrs} ${coordErrs === 1 ? 'error' : 'errors'})` : ''}</option>}
            {targets.map(target => {
              const errs = errorCounts.get(target.targetKey) ?? 0
              return <option key={target.targetKey} value={target.targetKey}>{target.label}{errs > 0 ? ` (${errs} ${errs === 1 ? 'error' : 'errors'})` : ''}</option>
            })}
          </select>
        : <div className="messages-filter-pills" role="group" aria-label="Filter messages by server">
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
