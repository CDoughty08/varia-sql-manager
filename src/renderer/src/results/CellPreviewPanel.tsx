import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { editor as MonacoEditor } from 'monaco-editor'
import type { PrettyCache, PreviewOptions, TargetCell } from './CellPreviews'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { isElement } from '../core/focus'
import { observeResize, windows } from '../core/windows'
import { createQueryEditor, type QueryEditorInstance } from '../editor/create-editor'
import { kindInfo } from '../documents'
import { peekEditorContextKey } from '../explorer/peek-editor'
import { gridLimits as g } from '../grid/constants'
import { sqlTypeLabel } from '../grid/measure'
import { beginCopy } from '../grid/copy-generation'
import type { GridSelection } from '../grid/selection'
import Icon from '../Icon'
import { SplitSash } from '../kit/ResizableSplit'
import { useMenuTarget } from '../menus/useMenuTarget'
import {
  cellPreviewRequests, cellPreviewWidthBounds, cellPreviewWidthIn, clipboardRawText,
  countPreviewLines, detectPreviewLanguage, formatPreviewBytes, formatPreviewContent,
  inspectPreviewText, previewChunkEnd, previewSource, previewWorkerThreshold, type CellPreviewRequest, type PreviewLanguage, type ResolvedPreviewLanguage
} from './cell-preview'
import type { CellValue } from './ResultClient'
import { entryOf, type EntryKey, type TabResults } from './ResultsService'
import { formatCount, plural, truncationLimitFor } from './status'

const widthSaveDelay = 300
const languageLabels: Readonly<Record<ResolvedPreviewLanguage, string>> = { json: 'JSON', xml: 'XML', sql: 'SQL', plaintext: 'Plain Text' }

interface LoadedCell {
  readonly key: string
  readonly raw: CellValue
  readonly pretty?: PrettyCache
  readonly loading: boolean
  readonly error?: string
}

function selectionSignature(entry: EntryKey | undefined, selection: GridSelection | undefined): string {
  if (!entry || !selection) return ''
  const blocks = selection.blocks ?? []
  const last = blocks.at(-1)
  const span = last ? `${last.kind}:${last.anchor.row},${last.anchor.column}-${last.focus.row},${last.focus.column}` : ''
  return `${entry}|${selection.active.row}:${selection.active.column}|${blocks.length}|${span}`
}

/**
 * Resizable, left/right-dockable side panel inside `.results-main` that inspects the active cell's full contents
 * (strings, JSON, XML, BigQuery ARRAY/STRUCT, numbers, binary) in a read-only Monaco editor.
 * Mirrors ColumnProfilePanel's anchoring (`queryResults.grid.cellPreviewPosition`) and width (`cellPreviewWidth`).
 */
export default function CellPreviewPanel({
  tabId, tab, shown: shownEntry, profileOpen = false, pivotOpen = false, paneVisible = true
}: { tabId: string; tab: TabResults; shown?: EntryKey; profileOpen?: boolean; pivotOpen?: boolean; paneVisible?: boolean }) {
  const workbench = useWorkbench()
  const { results, commands, settings, documents } = workbench
  useServiceSnapshot(results)
  const preferences = useServiceSnapshot(settings).values
  const docksLeft = preferences['queryResults.grid.cellPreviewPosition'] === 'left'
  const savedWidth = preferences['queryResults.grid.cellPreviewWidth']

  // Width resize with debounced persistence (exact mirror of ColumnProfilePanel).
  const [dragWidth, setDragWidth] = useState<number | undefined>(undefined)
  const pendingSave = useRef<{ width: number; timer: ReturnType<typeof setTimeout> } | undefined>(undefined)
  const flushWidth = useCallback(() => {
    const pending = pendingSave.current
    if (!pending) return
    clearTimeout(pending.timer)
    pendingSave.current = undefined
    void settings.choose('queryResults.grid.cellPreviewWidth', pending.width)
      .finally(() => setDragWidth(held => held === pending.width && !pendingSave.current ? undefined : held))
  }, [settings])
  const saveWidth = (next: number) => {
    setDragWidth(next)
    if (pendingSave.current) clearTimeout(pendingSave.current.timer)
    pendingSave.current = { width: next, timer: setTimeout(flushWidth, widthSaveDelay) }
  }
  useEffect(() => flushWidth, [flushWidth])
  const dragging = useRef(false)
  useEffect(() => { if (!pendingSave.current && !dragging.current) setDragWidth(undefined) }, [savedWidth])

  const panel = useRef<HTMLElement | null>(null)
  const [room, setRoom] = useState<{ results: number; beside: number } | undefined>(undefined)
  useLayoutEffect(() => {
    const host = panel.current?.parentElement
    if (!paneVisible || !host) return
    const measure = () => {
      const siblings = host.querySelectorAll<HTMLElement>(':scope > .column-profile, :scope > .pivot-panel')
      let beside = 0
      for (const sibling of siblings) beside += sibling.offsetWidth
      const next = host.clientWidth ? { results: host.clientWidth, beside } : undefined
      setRoom(last => last && next && last.results === next.results && last.beside === next.beside ? last : next)
    }
    measure()
    const targets: Element[] = [host, ...host.querySelectorAll(':scope > .column-profile, :scope > .pivot-panel')]
    const watch = observeResize(targets, measure)
    return () => watch.dispose()
  }, [profileOpen, pivotOpen, docksLeft, paneVisible])
  const containerWidth = room ? Math.max(0, room.results - room.beside) : undefined
  const width = cellPreviewWidthIn(dragWidth ?? savedWidth, room?.results, room?.beside)

  const editorHostRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<QueryEditorInstance | undefined>(undefined)
  const modelRef = useRef<MonacoEditor.ITextModel | undefined>(undefined)
  const lastTextRef = useRef<string | undefined>(undefined)
  const fillCancelRef = useRef<(() => void) | undefined>(undefined)
  const fillDoneRef = useRef(true)

  // Preserve scroll/focus (including Monaco's own scroll position) when docking side flips.
  const side = useRef(docksLeft)
  const restore = useRef<{ focus: HTMLElement | null; scrolls: [Element, number, number][]; editorScroll?: { top: number; left: number } } | undefined>(undefined)
  if (side.current !== docksLeft) {
    side.current = docksLeft
    const host = panel.current?.parentElement
    if (host && paneVisible) {
      const active = host.ownerDocument.activeElement
      const scrolls: [Element, number, number][] = []
      for (const element of host.querySelectorAll('.rg-scroll, .rs-stack, .rt-strip, .profile-cards')) if (element.scrollTop || element.scrollLeft) scrolls.push([element, element.scrollTop, element.scrollLeft])
      const inst = editorRef.current?.instance
      const editorScroll = inst ? { top: inst.getScrollTop(), left: inst.getScrollLeft() } : undefined
      restore.current = { focus: isElement(active) && host.contains(active) ? active : null, scrolls, editorScroll }
    }
  }
  useLayoutEffect(() => {
    const saved = restore.current
    restore.current = undefined
    if (!saved) return
    for (const [element, top, left] of saved.scrolls) if (element.isConnected && (element.scrollTop !== top || element.scrollLeft !== left)) { element.scrollTop = top; element.scrollLeft = left }
    const inst = editorRef.current?.instance
    if (inst) {
      inst.layout()
      if (saved.editorScroll) { inst.setScrollTop(saved.editorScroll.top); inst.setScrollLeft(saved.editorScroll.left) }
    }
    const element = saved.focus?.isConnected ? saved.focus : saved.focus?.classList.contains('profile-sash') ? panel.current?.querySelector<HTMLElement>(':scope > .profile-sash') : null
    if (element && element.ownerDocument.activeElement !== element) element.focus({ preventScroll: true })
  }, [docksLeft])

  const menuTarget = useMenuTarget<HTMLElement>(() => ({ kind: 'cellPreview', tabId }))
  const panelRef = useCallback((element: HTMLElement | null) => { panel.current = element; menuTarget(element) }, [menuTarget])

  // Follow the grid's active cell, or stay on a frozen pinned snapshot; explicit preview requests (link click / double-click / menu) unpin.
  useSyncExternalStore(results.selections.subscribe, results.selections.getSnapshot)
  const { previews } = results
  const { queryId } = tab
  const listen = useCallback((notify: () => void) => previews.subscribe(tabId, notify), [previews, tabId])
  const state = useSyncExternalStore(listen, () => previews.get(tabId, queryId))
  const { pinned } = state
  useLayoutEffect(() => paneVisible ? previews.show(tabId, queryId) : undefined, [previews, paneVisible, tabId, queryId])
  useEffect(() => {
    if (!paneVisible || !state.notice) return
    const notice = previews.takeNotice(tabId, queryId)
    if (!notice) return
    const name = documents.get(tabId)?.name || 'this query'
    workbench.notifications.notify({
      key: 'cell-preview:' + tabId,
      severity: notice === 'released' ? 'info' : 'warning',
      message: notice === 'released'
        ? `Varia released the Cell Preview pin in ${name} to free space. Preview now follows your selection.`
        : `There is not enough space to pin this value in ${name}. Unpin another cell and try again.`
    })
  }, [paneVisible, state.notice, previews, queryId, tabId, documents, workbench.notifications])
  const [copiedNote, setCopiedNote] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimer.current) clearTimeout(copyTimer.current)
    }
  }, [])

  // Active grid selection target for this tab.
  const activeEntry = entryOf(tab.sets, shownEntry) ?? entryOf(tab.sets, results.focusedEntry(tabId)?.key) ?? tab.sets[0]
  const activeSelection = activeEntry ? results.selection(tabId, activeEntry.key) : undefined
  const tabSelectionSig = selectionSignature(activeEntry?.key, activeSelection)
  const resolveRequest = useCallback((request?: CellPreviewRequest) => {
    if (!request) return
    const entry = entryOf(tab.sets, request.entry)
    if (!entry || !entry.descriptor.columns[request.column]) return
    const drawn = results.drawnViewOf(tabId, entry.key) ?? entry.handle
    const snapshot = drawn.getSnapshot()
    if (snapshot.state === 'lost' || snapshot.state === 'released' || request.row < 0 || request.row >= snapshot.rowsAvailable) return
    const source = previewSource(drawn)
    if (request.source !== undefined && request.source !== source) return
    return { entry, source }
  }, [tab.sets, results, tabId])
  const pendingRequest = !!resolveRequest(cellPreviewRequests.peek(tabId))
  useLayoutEffect(() => {
    const preview = (request: CellPreviewRequest) => {
      const resolved = resolveRequest(request)
      if (!resolved) return
      const { entry, source } = resolved
      const { row, column } = request
      const baseSig = selectionSignature(entry.key, results.selection(tabId, entry.key))
      previews.change(tabId, queryId, entry.key, entry.handle, entry.handle.getSnapshot().revision ?? 0, {
        explicit: { cell: { entry: entry.key, row, column }, baseSig, source }
      })
    }
    const initial = cellPreviewRequests.take(tabId)
    if (initial) preview(initial)
    return cellPreviewRequests.subscribe(preview, tabId)
  }, [previews, tabId, queryId, results, resolveRequest])

  const entry = pinned ? entryOf(tab.sets, pinned.cell.entry) : activeEntry
  const base = entry?.handle
  const revision = base?.getSnapshot().revision ?? 0
  const saved = entry && state.options.get(entry.key)
  const options = saved && saved.base === base && saved.revision === revision ? saved : undefined
  const change = (patch: PreviewOptions) => {
    if (entry && base) previews.change(tabId, queryId, entry.key, base, revision, patch)
  }
  const explicit = options?.explicit
  const validExplicit = explicit && explicit.baseSig === tabSelectionSig &&
    resolveRequest({ tabId, ...explicit.cell, source: explicit.source }) ? explicit.cell : undefined
  const target: TargetCell | undefined = pinned?.cell ?? validExplicit
    ?? (activeEntry && activeSelection ? { entry: activeEntry.key, row: activeSelection.active.row, column: activeSelection.active.column } : undefined)
  const { formatMode = 'pretty', wordWrap = true, showWhitespace = false, language } = options ?? {}
  // A prepared sort can be ahead of the grid. Read the same row order that received the click.
  const view = useSyncExternalStore(listen, () => entry && !pinned ? results.drawnViewOf(tabId, entry.key) : undefined)
  const handle = view ?? base
  const drawnSource = handle ? previewSource(handle) : ''
  const sameCell = language && target && language.row === target.row && language.column === target.column && (!!pinned || language.source === drawnSource)
  const languageChoice = sameCell ? language.choice : 'auto'
  useLayoutEffect(() => {
    if (!options || !entry || pinned || pendingRequest || previews.get(tabId, queryId) !== state) return
    const clearTarget = explicit && !validExplicit
    const clearLanguage = language && !sameCell
    if (clearTarget || clearLanguage) previews.change(tabId, queryId, entry.key, options.base, revision,
      { ...clearTarget ? { explicit: undefined } : {}, ...clearLanguage ? { language: undefined } : {} })
  }, [previews, tabId, queryId, entry, revision, state, options, pinned, pendingRequest, explicit, validExplicit, language, sameCell])

  // A pin belongs to the original result and survives sorting and filtering. A new Pivot, comparison or BigQuery
  // residence can keep the same entry key while replacing those rows, even while the panel is hidden.
  const snapshot = useSyncExternalStore(handle?.subscribe ?? noSubscribe, handle?.getSnapshot ?? noSnapshot)
  const held = !!snapshot && snapshot.state !== 'released' && snapshot.state !== 'lost'
  const pinnedMissing = !!pinned && (!held || pinned.base !== entry?.handle || pinned.revision !== (snapshot?.revision ?? 0))
  useEffect(() => {
    if (pinned && pinnedMissing) previews.unpin(tabId, pinned)
  }, [pinnedMissing, pinned, previews, tabId])
  const columnInfo = pinned ? (pinnedMissing ? undefined : pinned.column) : entry && target ? entry.descriptor.columns[target.column] : undefined
  const rowValid = pinned ? !pinnedMissing : (!!target && !!snapshot && target.row >= 0 && target.row < snapshot.rowsAvailable)

  // Load the cell's raw text from the results worker when unpinned, holding the view and cancelling stale requests on fast navigation.
  const liveCellKey = paneVisible && !pendingRequest && !pinned && entry && target && handle && held && rowValid ? `${queryId}|${entry.key}|${drawnSource}|${target.row}|${target.column}` : ''
  const cellKey = pinned && !pinnedMissing && held ? `pinned|${pinned.cell.entry}|${pinned.cell.row}|${pinned.cell.column}` : liveCellKey
  const [loaded, setLoaded] = useState<LoadedCell | undefined>(undefined)

  // Reset "Copied" visual indicator whenever the previewed cell changes.
  useEffect(() => {
    if (copyTimer.current) { clearTimeout(copyTimer.current); copyTimer.current = undefined }
    setCopiedNote(false)
  }, [cellKey])

  useEffect(() => {
    if (!liveCellKey || !handle || !target || !entry) { setLoaded(undefined); return }
    const abort = new AbortController()
    const release = view ? results.holdView?.(tabId, entry.key, view) : undefined
    setLoaded(prev => prev?.key === liveCellKey ? prev : { key: liveCellKey, raw: { text: '', isNull: false, truncated: false, error: false, formatted: false }, loading: true })
    void handle.getCell(target.row, target.column, { signal: abort.signal }).then(raw => {
      if (abort.signal.aborted) return
      setLoaded({ key: liveCellKey, raw, loading: false })
    }, error => {
      if (abort.signal.aborted) return
      setLoaded({ key: liveCellKey, raw: { text: '', isNull: false, truncated: false, error: true, formatted: false }, loading: false, error: error instanceof Error ? error.message : String(error) })
    }).finally(() => release?.())
    return () => { abort.abort(); release?.() }
  }, [liveCellKey, handle, view, entry?.key, results, tabId, target?.row, target?.column])

  const currentLoaded: LoadedCell | undefined = !paneVisible ? undefined : pinned && !pinnedMissing && held
    ? { key: cellKey, raw: pinned.raw, pretty: pinned.pretty, loading: false }
    : (loaded?.key === liveCellKey ? loaded : undefined)
  const rawText = currentLoaded && !currentLoaded.loading && !currentLoaded.raw.isNull && !currentLoaded.raw.error ? currentLoaded.raw.text : ''
  const autoLang = useMemo(() => detectPreviewLanguage(columnInfo, rawText), [columnInfo, rawText])
  const resolvedLang: ResolvedPreviewLanguage = languageChoice === 'auto' ? autoLang : languageChoice
  const stats = useMemo(() => inspectPreviewText(rawText), [rawText])

  // Format small/medium JSON/XML synchronously; offload large JSON/XML formatting to the results worker when unpinned.
  const needsWorkerFormat = !!(!pinned && currentLoaded && !currentLoaded.loading && !currentLoaded.raw.isNull && !currentLoaded.raw.error && !currentLoaded.raw.truncated
    && (resolvedLang === 'json' || resolvedLang === 'xml') && rawText.length > previewWorkerThreshold && rawText.length <= g.formattedChars)
  useEffect(() => {
    if (!needsWorkerFormat || !handle || !target || !entry || !currentLoaded || (currentLoaded.pretty?.lang === resolvedLang)) return
    const abort = new AbortController()
    const release = view ? results.holdView?.(tabId, entry.key, view) : undefined
    const format = resolvedLang as 'json' | 'xml'
    void handle.getCell(target.row, target.column, { format, signal: abort.signal }).then(res => {
      if (abort.signal.aborted) return
      setLoaded(prev => prev && prev.key === liveCellKey ? { ...prev, pretty: { lang: format, text: res.text, formatted: res.formatted } } : prev)
    }, () => {
      if (abort.signal.aborted) return
      setLoaded(prev => prev && prev.key === liveCellKey ? { ...prev, pretty: { lang: format, text: '', formatted: false } } : prev)
    }).finally(() => release?.())
    return () => { abort.abort(); release?.() }
  }, [needsWorkerFormat, handle, view, entry?.key, results, tabId, target?.row, target?.column, liveCellKey, resolvedLang, currentLoaded?.pretty?.lang])

  const formatted = useMemo(() => {
    if (!currentLoaded || currentLoaded.loading || currentLoaded.raw.isNull || currentLoaded.raw.error) return { text: '', formatted: false }
    if (resolvedLang !== 'json' && resolvedLang !== 'xml') return { text: rawText, formatted: false }
    if (currentLoaded.raw.truncated || rawText.length > g.formattedChars) return { text: rawText, formatted: false }
    if (currentLoaded.pretty?.lang === resolvedLang) {
      return { text: currentLoaded.pretty.text, formatted: currentLoaded.pretty.formatted }
    }
    if (rawText.length > previewWorkerThreshold) {
      return { text: rawText, formatted: false }
    }
    return formatPreviewContent(rawText, resolvedLang, currentLoaded.raw.truncated)
  }, [currentLoaded, rawText, resolvedLang])

  const formatPending = needsWorkerFormat && currentLoaded?.pretty?.lang !== resolvedLang
  const isFormattingCell = formatPending && formatMode === 'pretty'
  const canFormat = formatted.formatted
  const showingPretty = canFormat && formatMode === 'pretty'
  const displayText = isFormattingCell ? '' : (showingPretty ? formatted.text : rawText)
  const displayLines = useMemo(() => showingPretty ? countPreviewLines(displayText) : stats.lines, [showingPretty, displayText, stats.lines])
  const isLoadingCell = !!liveCellKey && (!currentLoaded || currentLoaded.loading)
  const showEditor = !!currentLoaded && !currentLoaded.loading && !isFormattingCell && !currentLoaded.error && !currentLoaded.raw.isNull && !currentLoaded.raw.error && rawText.length > 0
  const editorVisible = showEditor && paneVisible

  // Track the document owning this panel so popping Results out / docking back recreates Monaco in the new window.
  const [ownerDoc, setOwnerDoc] = useState<Document | null>(null)
  useLayoutEffect(() => {
    const syncDoc = () => {
      const next = editorHostRef.current?.ownerDocument ?? null
      setOwnerDoc(prev => prev === next ? prev : next)
    }
    syncDoc()
    const adopted = windows.onDidAdopt(syncDoc)
    return () => adopted.dispose()
  }, [])

  // Keep latest local options accessible so recreating Monaco or global EditorOptionsService updates never clobber them.
  const localOptionsRef = useRef({ wordWrap, showWhitespace, displayText, resolvedLang, editorVisible })
  localOptionsRef.current = { wordWrap, showWhitespace, displayText, resolvedLang, editorVisible }

  const cancelFill = useCallback(() => {
    fillCancelRef.current?.()
    fillCancelRef.current = undefined
  }, [])

  /** Loads `text` into Monaco without blocking the UI thread: disables bracket work above 64 KiB and fills >16 KiB a chunk a frame. */
  const loadModelText = useCallback((model: MonacoEditor.ITextModel, instance: MonacoEditor.IStandaloneCodeEditor, text: string, doc: Document) => {
    cancelFill()
    lastTextRef.current = text
    const large = text.length > g.documentBracketChars
    const hugeSingleLine = large && !text.slice(0, g.documentFirstChunk).includes('\n')
    model.updateOptions({ bracketColorizationOptions: { enabled: !large, independentColorPoolPerBracketType: false } })
    instance.updateOptions({
      wordWrap: localOptionsRef.current.wordWrap && !hugeSingleLine ? 'on' : 'off',
      matchBrackets: large ? 'never' : 'always',
      bracketPairColorization: { enabled: !large }
    })
    const first = previewChunkEnd(text, 0, g.documentFirstChunk)
    model.setValue(text.slice(0, first))
    instance.setScrollTop(0)
    instance.setScrollLeft(0)
    if (first >= text.length) {
      fillDoneRef.current = true
      return
    }
    fillDoneRef.current = false
    let at = first
    let cancelled = false
    let rafId: number | undefined
    const view = doc.defaultView
    const schedule = (fn: () => void) => {
      rafId = view && typeof view.requestAnimationFrame === 'function' ? view.requestAnimationFrame(fn) : requestAnimationFrame(fn)
    }
    const cancel = () => {
      cancelled = true
      if (rafId !== undefined) {
        if (view && typeof view.cancelAnimationFrame === 'function') view.cancelAnimationFrame(rafId)
        else cancelAnimationFrame(rafId)
        rafId = undefined
      }
    }
    fillCancelRef.current = cancel
    const step = () => {
      rafId = undefined
      if (cancelled || model.isDisposed()) return
      const end = previewChunkEnd(text, at)
      const line = model.getLineCount(), column = model.getLineMaxColumn(line)
      model.applyEdits([{ range: { startLineNumber: line, startColumn: column, endLineNumber: line, endColumn: column }, text: text.slice(at, end) }])
      at = end
      if (at < text.length) { schedule(step); return }
      fillDoneRef.current = true
      if (fillCancelRef.current === cancel) fillCancelRef.current = undefined
    }
    schedule(step)
  }, [cancelFill])

  // Detach the Monaco model and cancel pending fills on hide or transfer. Only a pin may keep a value off screen.
  useEffect(() => {
    const container = editorHostRef.current
    if (!paneVisible || !container || !ownerDoc || container.ownerDocument !== ownerDoc || !workbench.monaco) return
    const created = createQueryEditor(workbench, container, {
      readOnly: { message: 'Cell preview is read-only.' },
      compact: true,
      ariaLabel: 'Cell preview editor',
      contextKey: peekEditorContextKey,
      inEditorPane: false,
      definitionLinks: false
    })
    const applyLocalOptions = () => {
      const cur = localOptionsRef.current
      const large = cur.displayText.length > g.documentBracketChars
      const hugeSingleLine = large && !cur.displayText.slice(0, g.documentFirstChunk).includes('\n')
      created.instance.updateOptions({
        wordWrap: cur.wordWrap && !hugeSingleLine ? 'on' : 'off',
        renderWhitespace: cur.showWhitespace ? 'all' : 'none',
        folding: true,
        lineNumbersMinChars: 3,
        matchBrackets: large ? 'never' : 'always',
        bracketPairColorization: { enabled: !large }
      })
    }
    // Apply bracket limits BEFORE attaching the model so large JSON/XML payloads skip bracket work on mount.
    applyLocalOptions()
    const initial = localOptionsRef.current
    const model = workbench.monaco.editor.createModel('', initial.resolvedLang)
    created.instance.setModel(model)
    created.setVisible(initial.editorVisible)
    lastTextRef.current = ''
    fillDoneRef.current = true
    if (initial.editorVisible && initial.displayText.length > 0) {
      loadModelText(model, created.instance, initial.displayText, ownerDoc)
    }
    // Re-apply local wrap/whitespace if global EditorOptionsService pushes an update to bound editors.
    const unsubGlobal = workbench.editorOptions?.subscribe?.(() => applyLocalOptions())
    const watchResize = observeResize(container, () => created.instance.layout())
    editorRef.current = created
    modelRef.current = model
    return () => {
      cancelFill()
      watchResize.dispose()
      unsubGlobal?.()
      created.instance.setModel(null)
      model.dispose()
      created.dispose()
      editorRef.current = undefined
      modelRef.current = undefined
      lastTextRef.current = undefined
      fillDoneRef.current = true
    }
  }, [workbench, ownerDoc, loadModelText, cancelFill, paneVisible])

  // Sync text chunk-by-chunk while visible; pause background fills if the panel or Results pane hides so active tabs stay responsive.
  useEffect(() => {
    const model = modelRef.current, instance = editorRef.current?.instance
    if (!model || !instance || !ownerDoc) return
    if (!editorVisible) {
      cancelFill()
      if (!fillDoneRef.current) lastTextRef.current = undefined
      if (displayText === '' && lastTextRef.current !== '') {
        lastTextRef.current = ''
        fillDoneRef.current = true
        model.setValue('')
      }
      return
    }
    if (lastTextRef.current === displayText) return
    loadModelText(model, instance, displayText, ownerDoc)
  }, [displayText, editorVisible, ownerDoc, loadModelText, cancelFill])

  // Sync syntax language independently without touching text or scroll.
  useEffect(() => {
    const model = modelRef.current
    if (!model || !workbench.monaco) return
    if (model.getLanguageId() !== resolvedLang) workbench.monaco.editor.setModelLanguage(model, resolvedLang)
  }, [resolvedLang, workbench.monaco])

  // Sync local Word Wrap and Show White Space toggles without touching text or scroll.
  useEffect(() => {
    const instance = editorRef.current?.instance
    if (!instance) return
    const large = displayText.length > g.documentBracketChars
    const hugeSingleLine = large && !displayText.slice(0, g.documentFirstChunk).includes('\n')
    instance.updateOptions({
      wordWrap: wordWrap && !hugeSingleLine ? 'on' : 'off',
      renderWhitespace: showWhitespace ? 'all' : 'none'
    })
  }, [wordWrap, showWhitespace, displayText])

  useEffect(() => {
    editorRef.current?.setVisible(editorVisible)
    if (editorVisible) editorRef.current?.instance.layout()
  }, [editorVisible, width, docksLeft])

  const pinCurrent = () => {
    if (!entry || !target || !columnInfo || !currentLoaded || currentLoaded.loading) return
    if (view !== results.drawnViewOf(tabId, entry.key) || handle && previewSource(handle) !== drawnSource) return
    // A sorted remote view has its own revision. The pin must survive when that view is closed.
    previews.pin(tabId, queryId, { base: entry.handle, revision, cell: target, column: columnInfo,
      raw: currentLoaded.raw, pretty: currentLoaded.pretty, ...tab.cellCaps ? { cellCaps: tab.cellCaps } : {} })
  }

  const unpin = () => {
    if (pinned) {
      change({ language: undefined })
      previews.unpin(tabId, pinned)
    }
  }

  const copyRaw = () => {
    if (!currentLoaded || currentLoaded.loading || currentLoaded.raw.error) return
    // Always use the main renderer realm's preload bridge: popout child windows have no window.varia preload.
    const writer = typeof window !== 'undefined' ? window.varia?.writeClipboardText : undefined
    if (!writer) return
    beginCopy()
    const payload = currentLoaded.raw.isNull ? 'NULL' : clipboardRawText(currentLoaded.raw.text)
    void writer(payload).then(res => {
      if (!mountedRef.current) return
      if (!res.ok) { commands.reportError(res.error ?? 'Could not copy cell value.'); return }
      setCopiedNote(true)
      if (copyTimer.current) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => { if (mountedRef.current) setCopiedNote(false) }, 1600)
    }, error => {
      if (mountedRef.current) commands.reportError(error instanceof Error ? error.message : String(error))
    })
  }

  const truncCap = truncationLimitFor(columnInfo, pinned ? pinned.cellCaps : tab.cellCaps)
  const canOpenTab = !!entry && !!target && !!columnInfo && !!currentLoaded && !currentLoaded.loading && !currentLoaded.raw.isNull && !currentLoaded.raw.error
    && !pinnedMissing && (columnInfo.role === 'json' || columnInfo.role === 'xml' || columnInfo.role === 'plan' || resolvedLang === 'json' || resolvedLang === 'xml')

  const openInNewTab = () => {
    if (!entry || !target || !columnInfo || !canOpenTab) return
    if (pinned) {
      // Open the frozen pinned snapshot directly so sorting/filtering after pinning never opens a different row's value.
      const kind: 'sqlplan' | 'xml' | 'json' = columnInfo.role === 'plan' ? 'sqlplan'
        : columnInfo.role === 'xml' ? 'xml'
        : columnInfo.role === 'json' ? 'json'
        : resolvedLang === 'xml' ? 'xml' : 'json'
      const ext = kind === 'sqlplan' ? '.sqlplan' : kind === 'xml' ? '.xml' : '.json'
      const rawName = columnInfo.name.replace(/[\\/:*?"<>|\x00-\x1f\x7f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, '_').trim().slice(0, 100)
      const base = kind === 'sqlplan' ? 'ExecutionPlan' : (!rawName || /^\.+$/.test(rawName) ? (kind === 'xml' ? 'XML' : 'JSON') : rawName)
      const formatKind: 'json' | 'xml' = kind === 'json' ? 'json' : 'xml'
      const text = resolvedLang === formatKind && formatted.formatted ? formatted.text
        : pinned.pretty?.lang === formatKind && pinned.pretty.formatted ? pinned.pretty.text
        : !pinned.raw.truncated && pinned.raw.text.length <= previewWorkerThreshold
          ? formatPreviewContent(pinned.raw.text, formatKind, false).text
          : pinned.raw.text
      documents.openText({ name: `${base}${ext}`, text, kind })
      if (pinned.raw.truncated) {
        commands.reportError(`This ${kindInfo[kind].value} value was truncated at ${truncCap}, so it opened unformatted.`)
      }
      documents.focusActive()
      return
    }
    if (columnInfo.role === 'json' || columnInfo.role === 'xml' || columnInfo.role === 'plan') {
      void commands.execute('output.openValue', { tabId, outputQueryId: tab.queryId, outputEntry: { key: entry.key, result: entry.handle.key }, cell: { entry: entry.key, row: target.row, column: target.column, drawn: handle } }, 'toolbar')
      return
    }
    const kind = resolvedLang === 'xml' ? 'xml' : 'json'
    if (results.currentEntry(tabId, entry.key)?.handle !== entry.handle || (results.drawnViewOf(tabId, entry.key) ?? entry.handle) !== handle) return
    void results.openValue(tabId, entry.key, target.row, target.column, false, kind).then(({ opened, message }) => {
      if (message) commands.reportError(message)
      if (opened) documents.focusActive()
    }, error => commands.reportError(error instanceof Error ? error.message : String(error)))
  }

  const openFind = () => {
    const instance = editorRef.current?.instance
    if (!instance || !showEditor) return
    instance.focus()
    void instance.getAction('actions.find')?.run()
  }

  const moveTo = docksLeft ? 'Right' : 'Left'
  const findKey = workbench.platform === 'darwin' ? '⌘F' : 'Ctrl+F'
  const columnName = columnInfo ? (columnInfo.name || '(No column name)') : ''
  const canPin = !!pinned || (!!target && !!columnInfo && !!currentLoaded && !currentLoaded.loading && !currentLoaded.raw.error && !formatPending)
  const sash = <SplitSash className="profile-sash" side={docksLeft ? 'left' : 'right'} label="Resize cell preview" value={width} bounds={cellPreviewWidthBounds}
    containerWidth={containerWidth} step={16} shiftStep={48} revertOnCancel
    onDragPreview={next => { dragging.current = next !== undefined; setDragWidth(next ?? pendingSave.current?.width) }}
    onDragCancel={() => { dragging.current = false; setDragWidth(pendingSave.current?.width) }}
    onCommit={saveWidth}
    onReset={() => { if (pendingSave.current) { clearTimeout(pendingSave.current.timer); pendingSave.current = undefined } setDragWidth(undefined); void settings.choose('queryResults.grid.cellPreviewWidth', cellPreviewWidthBounds.defaultWidth) }} />

  return <aside ref={panelRef} className={'profile-panel cell-preview-panel' + (docksLeft ? ' left' : '')} style={{ flexBasis: width }} aria-label="Cell preview" aria-busy={(isLoadingCell || isFormattingCell) || undefined}>
    {!docksLeft && sash}
    <div className="profile-head">
      <span className="profile-title">Cell preview</span>
      <span className="profile-facts" title={target && columnInfo ? `${columnName} · Row ${formatCount(target.row + 1)}` : undefined}>
        {target && columnInfo ? <><strong>{columnName}</strong> · Row {formatCount(target.row + 1)}</> : pinnedMissing ? 'Pinned result closed' : 'Select a cell'}
      </span>
      <button type="button" className="icon-button" aria-label={pinned ? 'Unpin Cell Preview' : 'Pin Cell Preview'} title={pinned ? 'Unpin: follow the active grid cell' : 'Pin: keep showing this cell while navigating the grid'}
        aria-pressed={!!pinned} disabled={!canPin}
        onClick={() => pinned ? unpin() : pinCurrent()}><Icon name={pinned ? 'pinned' : 'pin'} /></button>
      <button type="button" className="icon-button" aria-label="Find in Cell Preview" title={`Find in Cell Preview (${findKey})`} disabled={!showEditor}
        onClick={openFind}><Icon name="search" /></button>
      <button type="button" className="icon-button" aria-label={'Move to ' + moveTo} title={`Move Cell Preview to the ${moveTo}`}
        onClick={() => void commands.execute('output.toggleCellPreviewLeft', undefined, 'toolbar')}><Icon name={docksLeft ? 'dock-right' : 'dock-left'} /></button>
      <button type="button" className="icon-button" aria-label="Open Value in New Tab" title={canOpenTab ? 'Open Value in New Tab' : 'Open in New Tab is available for JSON, XML and plan values'} disabled={!canOpenTab}
        onClick={openInNewTab}><Icon name="go-to-file" /></button>
      <button type="button" className="icon-button" aria-label="Close Cell Preview" title="Close Cell Preview"
        onClick={() => void commands.execute('output.closeCellPreview', undefined, 'toolbar')}><Icon name="close" /></button>
    </div>

    {columnInfo && held && rowValid && <div className="cell-preview-subbar">
      <span className="cell-preview-type" title={sqlTypeLabel(columnInfo)}>{sqlTypeLabel(columnInfo)}</span>
      {currentLoaded && !currentLoaded.loading && !currentLoaded.raw.isNull && !currentLoaded.raw.error && <>
        <span className="cell-preview-stat">{formatCount(displayLines)} {plural(displayLines, 'line')} · {formatPreviewBytes(stats.bytes)}</span>
        {stats.eol && <span className="cell-preview-eol" title="Line endings stored in this cell">{stats.eol}</span>}
      </>}
      <div className="cell-preview-actions">
        <div className="cell-preview-seg" role="group" aria-label="Display format">
          <button type="button" aria-pressed={showingPretty} disabled={!canFormat} title={canFormat ? 'Pretty-print JSON or XML' : 'Value cannot be pretty-printed'}
            onClick={() => change({ formatMode: 'pretty' })}>Pretty</button>
          <button type="button" aria-pressed={!showingPretty} title="Show exact stored characters"
            onClick={() => change({ formatMode: 'raw' })}>Raw</button>
        </div>
        <select className="cell-preview-lang" aria-label="Syntax language" value={languageChoice} onChange={event => target && change({ language: { row: target.row, column: target.column, source: pinned ? 'pinned' : drawnSource, choice: event.target.value as PreviewLanguage } })}>
          <option value="auto">Auto ({languageLabels[autoLang]})</option>
          <option value="json">JSON</option>
          <option value="xml">XML</option>
          <option value="sql">SQL</option>
          <option value="plaintext">Plain Text</option>
        </select>
        <button type="button" className="icon-button" aria-label="Word Wrap" title="Toggle Word Wrap" aria-pressed={wordWrap}
          onClick={() => change({ wordWrap: !wordWrap })}><Icon name="word-wrap" /></button>
        <button type="button" className="icon-button" aria-label="Show White Space" title="Show White Space" aria-pressed={showWhitespace}
          onClick={() => change({ showWhitespace: !showWhitespace })}><Icon name="whitespace" /></button>
        <button type="button" className="cell-preview-copy" disabled={!currentLoaded || currentLoaded.loading || currentLoaded.raw.error}
          title="Copy exact raw cell value (preserves line breaks and tabs)" onClick={copyRaw}>
          <Icon name={copiedNote ? 'check' : 'copy'} /><span>{copiedNote ? 'Copied' : 'Copy Raw'}</span>
        </button>
      </div>
    </div>}

    {pinned && <div className="profile-strip peek">
      <Icon name="pinned" /><span>{columnInfo ? `Pinned to ${columnName} · Row ${formatCount(pinned.cell.row + 1)}` : 'Pinned result was closed'}</span>
      <button type="button" className="profile-strip-action" onClick={unpin}>Follow selection</button>
    </div>}

    {currentLoaded && !currentLoaded.loading && currentLoaded.raw.truncated && <div className="cell-preview-banner warn" role="status">
      <Icon name="warning" /><span>Stored value truncated at {truncCap}; shown unformatted.</span>
    </div>}

    <div className="cell-preview-body">
      <div ref={editorHostRef} className="cell-preview-editor" hidden={!showEditor} />
      {!showEditor && <div className="cell-preview-empty">
        {pinnedMissing ? <span>The pinned result set was closed.</span>
          : !held ? <span>{snapshot?.state === 'lost' ? 'These results are no longer available.' : 'These results were closed.'}</span>
          : !target || !columnInfo || !rowValid ? <span>Select a cell in the grid to preview its contents here.</span>
          : !currentLoaded || currentLoaded.loading ? <span>Loading cell…</span>
          : isFormattingCell ? <span>Formatting…</span>
          : currentLoaded.error ? <span className="error" role="status">Could not read cell: {currentLoaded.error}</span>
          : currentLoaded.raw.error ? <span className="error">This value could not be read.</span>
          : currentLoaded.raw.isNull ? <><span className="cell-preview-badge">NULL</span><span>This cell holds SQL NULL.</span></>
          : <><span className="cell-preview-badge">&quot;&quot;</span><span>Empty string (0 bytes).</span></>}
      </div>}
    </div>
    {docksLeft && sash}
  </aside>
}

const noSubscribe = () => () => {}
const noSnapshot = () => undefined
