import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { editor as MonacoEditor } from 'monaco-editor'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { observeResize } from '../core/windows'
import { createQueryEditor, type QueryEditorInstance } from '../editor/create-editor'
import { gridLimits as g } from '../grid/constants'
import { sqlTypeLabel } from '../grid/measure'
import { beginCopy } from '../grid/copy-generation'
import Icon from '../Icon'
import { SplitSash } from '../kit/ResizableSplit'
import { useMenuTarget } from '../menus/useMenuTarget'
import {
  cellPreviewRequests, cellPreviewWidthBounds, cellPreviewWidthIn, clipboardRawText,
  detectPreviewLanguage, formatPreviewBytes, formatPreviewContent, inspectPreviewText,
  type PreviewLanguage, type ResolvedPreviewLanguage
} from './cell-preview'
import type { CellValue } from './ResultClient'
import { entryOf, type EntryKey, type TabResults } from './ResultsService'
import { formatCount, plural } from './status'

const widthSaveDelay = 300
const workerFormatThreshold = 32_768
const languageLabels: Readonly<Record<ResolvedPreviewLanguage, string>> = { json: 'JSON', xml: 'XML', sql: 'SQL', plaintext: 'Plain Text' }

interface TargetCell { readonly entry: EntryKey; readonly row: number; readonly column: number }
interface LoadedCell {
  readonly key: string
  readonly raw: CellValue
  readonly pretty?: { readonly lang: 'json' | 'xml'; readonly text: string; readonly formatted: boolean }
  readonly loading: boolean
  readonly error?: string
}

/**
 * Resizable, left/right-dockable side panel inside `.results-main` that inspects the active cell's full contents
 * (strings, JSON, XML, BigQuery ARRAY/STRUCT, numbers, binary) in a read-only Monaco editor.
 * Mirrors ColumnProfilePanel's anchoring (`queryResults.grid.cellPreviewPosition`) and width (`cellPreviewWidth`).
 */
export default function CellPreviewPanel({
  tabId, tab, shown: shownEntry, profileOpen = false, pivotOpen = false
}: { tabId: string; tab: TabResults; shown?: EntryKey; profileOpen?: boolean; pivotOpen?: boolean }) {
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
    if (!host) return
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
  }, [profileOpen, pivotOpen, docksLeft])
  const containerWidth = room ? Math.max(0, room.results - room.beside) : undefined
  const width = cellPreviewWidthIn(dragWidth ?? savedWidth, room?.results, room?.beside)

  // Preserve scroll/focus when docking side flips (same pattern as ColumnProfilePanel).
  const side = useRef(docksLeft)
  const restore = useRef<{ focus: HTMLElement | null; scrolls: [Element, number, number][] } | undefined>(undefined)
  if (side.current !== docksLeft) {
    side.current = docksLeft
    const host = panel.current?.parentElement
    if (host) {
      const active = host.ownerDocument.activeElement
      const scrolls: [Element, number, number][] = []
      for (const element of host.querySelectorAll('.rg-scroll, .rs-stack, .rt-strip, .profile-cards')) if (element.scrollTop || element.scrollLeft) scrolls.push([element, element.scrollTop, element.scrollLeft])
      restore.current = { focus: active instanceof HTMLElement && host.contains(active) ? active : null, scrolls }
    }
  }
  useLayoutEffect(() => {
    const saved = restore.current
    restore.current = undefined
    if (!saved) return
    for (const [element, top, left] of saved.scrolls) if (element.isConnected && (element.scrollTop !== top || element.scrollLeft !== left)) { element.scrollTop = top; element.scrollLeft = left }
    const element = saved.focus?.isConnected ? saved.focus : saved.focus?.classList.contains('profile-sash') ? panel.current?.querySelector<HTMLElement>(':scope > .profile-sash') : null
    if (element && element.ownerDocument.activeElement !== element) element.focus({ preventScroll: true })
  }, [docksLeft])

  const menuTarget = useMenuTarget<HTMLElement>(() => ({ kind: 'cellPreview', tabId }))
  const panelRef = useCallback((element: HTMLElement | null) => { panel.current = element; menuTarget(element) }, [menuTarget])

  // Follow the grid's active cell, or stay on a pinned cell; explicit preview requests (link click / double-click / menu) unpin.
  useSyncExternalStore(results.selections.subscribe, results.selections.getSnapshot)
  const [pinned, setPinned] = useState<TargetCell | undefined>(undefined)
  const [explicit, setExplicit] = useState<TargetCell | undefined>(() => {
    const initial = cellPreviewRequests.take(tabId)
    return initial ? { entry: initial.entry, row: initial.row, column: initial.column } : undefined
  })
  const [languageChoice, setLanguageChoice] = useState<PreviewLanguage>('auto')
  const [formatMode, setFormatMode] = useState<'pretty' | 'raw'>('pretty')
  const [wordWrap, setWordWrap] = useState(true)
  const [showWhitespace, setShowWhitespace] = useState(false)
  const [copiedNote, setCopiedNote] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current) }, [])

  useEffect(() => cellPreviewRequests.subscribe(request => {
    if (request.tabId !== tabId) return
    setPinned(undefined)
    setLanguageChoice('auto')
    setExplicit({ entry: request.entry, row: request.row, column: request.column })
  }), [tabId])

  // Active grid selection target.
  const activeEntry = entryOf(tab.sets, shownEntry) ?? entryOf(tab.sets, results.focusedEntry(tabId)?.key) ?? tab.sets[0]
  const activeSelection = activeEntry ? results.selection(tabId, activeEntry.key) : undefined
  // Clear explicit override once the selection itself moves to another cell.
  const selectionKey = activeEntry && activeSelection ? `${activeEntry.key}:${activeSelection.active.row}:${activeSelection.active.column}` : ''
  const lastSelectionKey = useRef(selectionKey)
  if (lastSelectionKey.current !== selectionKey) {
    lastSelectionKey.current = selectionKey
    if (explicit) setExplicit(undefined)
    if (!pinned && languageChoice !== 'auto') setLanguageChoice('auto')
  }

  const target: TargetCell | undefined = pinned
    ?? explicit
    ?? (activeEntry && activeSelection ? { entry: activeEntry.key, row: activeSelection.active.row, column: activeSelection.active.column } : undefined)
  const entry = target ? entryOf(tab.sets, target.entry) : activeEntry
  const view = entry ? results.sortOf(tabId, entry.key)?.view : undefined
  const handle = view ?? entry?.handle
  const snapshot = useSyncExternalStore(handle?.subscribe ?? noSubscribe, handle?.getSnapshot ?? noSnapshot)
  const held = !!snapshot && snapshot.state !== 'released' && snapshot.state !== 'lost'
  const columnInfo = entry && target ? entry.descriptor.columns[target.column] : undefined
  const rowValid = !!target && !!snapshot && target.row >= 0 && target.row < snapshot.rowsAvailable

  // Load the cell's raw text from the results worker, cancelling stale requests when navigating quickly.
  const cellKey = entry && target && handle && held && rowValid ? `${entry.key}|${handle === view ? 'v' : 'b'}|${snapshot.revision ?? 0}|${target.row}|${target.column}` : ''
  const [loaded, setLoaded] = useState<LoadedCell | undefined>(undefined)
  useEffect(() => {
    if (!cellKey || !handle || !target) { setLoaded(undefined); return }
    const abort = new AbortController()
    setLoaded(prev => prev?.key === cellKey ? prev : { key: cellKey, raw: { text: '', isNull: false, truncated: false, error: false, formatted: false }, loading: true })
    void handle.getCell(target.row, target.column, { signal: abort.signal }).then(raw => {
      if (abort.signal.aborted) return
      setLoaded({ key: cellKey, raw, loading: false })
    }, error => {
      if (abort.signal.aborted) return
      setLoaded({ key: cellKey, raw: { text: '', isNull: false, truncated: false, error: true, formatted: false }, loading: false, error: error instanceof Error ? error.message : String(error) })
    })
    return () => abort.abort()
  }, [cellKey, handle, target?.row, target?.column])

  const currentLoaded = loaded?.key === cellKey ? loaded : undefined
  const rawText = currentLoaded && !currentLoaded.loading && !currentLoaded.raw.isNull && !currentLoaded.raw.error ? currentLoaded.raw.text : ''
  const autoLang = useMemo(() => detectPreviewLanguage(columnInfo, rawText), [columnInfo, rawText])
  const resolvedLang: ResolvedPreviewLanguage = languageChoice === 'auto' ? autoLang : languageChoice
  const stats = useMemo(() => inspectPreviewText(rawText), [rawText])

  // Format small/medium JSON/XML synchronously; offload large JSON/XML formatting to the results worker.
  const needsWorkerFormat = !!(currentLoaded && !currentLoaded.loading && !currentLoaded.raw.isNull && !currentLoaded.raw.error && !currentLoaded.raw.truncated
    && (resolvedLang === 'json' || resolvedLang === 'xml') && rawText.length > workerFormatThreshold && rawText.length <= g.formattedChars)
  useEffect(() => {
    if (!needsWorkerFormat || !handle || !target || !currentLoaded || (currentLoaded.pretty?.lang === resolvedLang)) return
    const abort = new AbortController()
    const format = resolvedLang as 'json' | 'xml'
    void handle.getCell(target.row, target.column, { format, signal: abort.signal }).then(res => {
      if (abort.signal.aborted) return
      setLoaded(prev => prev && prev.key === cellKey ? { ...prev, pretty: { lang: format, text: res.text, formatted: res.formatted } } : prev)
    }, () => {})
    return () => abort.abort()
  }, [needsWorkerFormat, handle, target?.row, target?.column, cellKey, resolvedLang, currentLoaded?.pretty?.lang])

  const formatted = useMemo(() => {
    if (!currentLoaded || currentLoaded.loading || currentLoaded.raw.isNull || currentLoaded.raw.error) return { text: '', formatted: false }
    if (resolvedLang !== 'json' && resolvedLang !== 'xml') return { text: rawText, formatted: false }
    if (currentLoaded.raw.truncated || rawText.length > g.formattedChars) return { text: rawText, formatted: false }
    if (rawText.length > workerFormatThreshold) {
      return currentLoaded.pretty?.lang === resolvedLang
        ? { text: currentLoaded.pretty.text, formatted: currentLoaded.pretty.formatted }
        : { text: rawText, formatted: false }
    }
    return formatPreviewContent(rawText, resolvedLang, currentLoaded.raw.truncated)
  }, [currentLoaded, rawText, resolvedLang])

  const canFormat = formatted.formatted
  const showingPretty = canFormat && formatMode === 'pretty'
  const displayText = showingPretty ? formatted.text : rawText
  const displayLines = useMemo(() => showingPretty ? inspectPreviewText(displayText).lines : stats.lines, [showingPretty, displayText, stats.lines])
  const showEditor = !!currentLoaded && !currentLoaded.loading && !currentLoaded.error && !currentLoaded.raw.isNull && !currentLoaded.raw.error && rawText.length > 0

  // Single read-only Monaco instance owned by this panel (kept mounted across cell moves to avoid churn).
  const editorHostRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<QueryEditorInstance | undefined>(undefined)
  const modelRef = useRef<MonacoEditor.ITextModel | undefined>(undefined)
  useEffect(() => {
    const container = editorHostRef.current
    if (!container || !workbench.monaco) return
    const created = createQueryEditor(workbench, container, {
      readOnly: { message: 'Cell preview is read-only.' },
      compact: true,
      ariaLabel: 'Cell preview editor',
      contextKey: 'cellPreviewEditor',
      inEditorPane: false
    })
    const model = workbench.monaco.editor.createModel('', 'plaintext')
    created.instance.setModel(model)
    created.instance.updateOptions({
      wordWrap: 'on',
      renderWhitespace: 'none',
      folding: true,
      lineNumbersMinChars: 3
    })
    editorRef.current = created
    modelRef.current = model
    return () => {
      created.instance.setModel(null)
      model.dispose()
      created.dispose()
      editorRef.current = undefined
      modelRef.current = undefined
    }
  }, [workbench])

  // Sync text, language, wrap, whitespace and large-doc bracket limits to Monaco.
  useEffect(() => {
    const model = modelRef.current, instance = editorRef.current?.instance
    if (!model || !instance) return
    if (model.getValue() !== displayText) {
      model.setValue(displayText)
      instance.setScrollTop(0)
      instance.setScrollLeft(0)
    }
    const monacoLang = resolvedLang === 'sql' ? 'sql' : resolvedLang
    if (model.getLanguageId() !== monacoLang) workbench.monaco.editor.setModelLanguage(model, monacoLang)
    const large = displayText.length > g.documentBracketChars
    instance.updateOptions({
      wordWrap: wordWrap ? 'on' : 'off',
      renderWhitespace: showWhitespace ? 'all' : 'none',
      matchBrackets: large ? 'never' : 'always',
      bracketPairColorization: { enabled: !large }
    })
  }, [displayText, resolvedLang, wordWrap, showWhitespace, workbench.monaco])

  useEffect(() => {
    if (showEditor) editorRef.current?.instance.layout()
  }, [showEditor, width, docksLeft])

  const copyRaw = () => {
    if (!currentLoaded || currentLoaded.loading || currentLoaded.raw.error) return
    const writer = typeof window !== 'undefined' ? window.varia?.writeClipboardText : undefined
    if (!writer) return
    beginCopy()
    const payload = currentLoaded.raw.isNull ? 'NULL' : clipboardRawText(currentLoaded.raw.text)
    void writer(payload).then(res => {
      if (!res.ok) { commands.reportError(res.error); return }
      setCopiedNote(true)
      if (copyTimer.current) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopiedNote(false), 1600)
    })
  }

  const canOpenTab = !!entry && !!target && !!columnInfo && !!currentLoaded && !currentLoaded.loading && !currentLoaded.raw.isNull && !currentLoaded.raw.error
    && (columnInfo.role === 'json' || columnInfo.role === 'xml' || columnInfo.role === 'plan' || resolvedLang === 'json' || resolvedLang === 'xml')

  const openInNewTab = () => {
    if (!entry || !target || !columnInfo || !canOpenTab) return
    if (columnInfo.role === 'json' || columnInfo.role === 'xml' || columnInfo.role === 'plan') {
      void commands.execute('output.openValue', { tabId, cell: { entry: entry.key, row: target.row, column: target.column } }, 'toolbar')
      return
    }
    const kind = resolvedLang === 'xml' ? 'xml' : 'json'
    const base = columnInfo.name.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_').trim().slice(0, 100) || (kind === 'xml' ? 'XML' : 'JSON')
    documents.openText({ name: `${base}.${kind}`, text: displayText, kind })
    documents.focusActive()
  }

  const openFind = () => {
    const instance = editorRef.current?.instance
    if (!instance || !showEditor) return
    instance.focus()
    void instance.getAction('actions.find')?.run()
  }

  const moveTo = docksLeft ? 'Right' : 'Left'
  const columnName = columnInfo ? (columnInfo.name || '(No column name)') : ''
  const truncCap = columnInfo?.wire === 'binary' ? '32,766 bytes' : (columnInfo?.role === 'xml' || columnInfo?.role === 'json' || columnInfo?.role === 'plan') ? '2,097,152 characters' : '65,535 characters'
  const sash = <SplitSash className="profile-sash" side={docksLeft ? 'left' : 'right'} label="Resize cell preview" value={width} bounds={cellPreviewWidthBounds}
    containerWidth={containerWidth} step={16} shiftStep={48} revertOnCancel
    onDragPreview={next => { dragging.current = next !== undefined; setDragWidth(next ?? pendingSave.current?.width) }}
    onDragCancel={() => { dragging.current = false; setDragWidth(pendingSave.current?.width) }}
    onCommit={saveWidth}
    onReset={() => { if (pendingSave.current) { clearTimeout(pendingSave.current.timer); pendingSave.current = undefined } setDragWidth(undefined); void settings.choose('queryResults.grid.cellPreviewWidth', cellPreviewWidthBounds.defaultWidth) }} />

  return <aside ref={panelRef} className={'profile-panel cell-preview-panel' + (docksLeft ? ' left' : '')} style={{ flexBasis: width }} aria-label="Cell preview" aria-busy={currentLoaded?.loading || undefined}>
    {!docksLeft && sash}
    <div className="profile-head">
      <span className="profile-title">Cell preview</span>
      <span className="profile-facts" title={target && columnInfo ? `${columnName} · Row ${formatCount(target.row + 1)}` : undefined}>
        {target && columnInfo ? <><strong>{columnName}</strong> · Row {formatCount(target.row + 1)}</> : 'Select a cell'}
      </span>
      <button type="button" className="icon-button" aria-label={pinned ? 'Unpin Cell Preview' : 'Pin Cell Preview'} title={pinned ? 'Unpin: follow the active grid cell' : 'Pin: keep showing this cell while navigating the grid'}
        aria-pressed={!!pinned} disabled={!target}
        onClick={() => setPinned(current => current ? undefined : target)}><Icon name={pinned ? 'pinned' : 'pin'} /></button>
      <button type="button" className="icon-button" aria-label="Find in Cell Preview" title="Find in Cell Preview (Ctrl+F)" disabled={!showEditor}
        onClick={openFind}><Icon name="search" /></button>
      <button type="button" className="icon-button" aria-label={'Move to ' + moveTo} title={`Move Cell Preview to the ${moveTo}`}
        onClick={() => void commands.execute('output.toggleCellPreviewLeft', undefined, 'toolbar')}><Icon name={docksLeft ? 'dock-right' : 'dock-left'} /></button>
      <button type="button" className="icon-button" aria-label="Open Value in New Tab" title={canOpenTab ? 'Open Value in New Tab' : 'Open in New Tab is available for JSON, XML and plan values'} disabled={!canOpenTab}
        onClick={openInNewTab}><Icon name="go-to-file" /></button>
      <button type="button" className="icon-button" aria-label="Close Cell Preview" title="Close Cell Preview"
        onClick={() => void commands.execute('output.closeCellPreview', undefined, 'toolbar')}><Icon name="close" /></button>
    </div>

    {columnInfo && held && <div className="cell-preview-subbar">
      <span className="cell-preview-type" title={sqlTypeLabel(columnInfo)}>{sqlTypeLabel(columnInfo)}</span>
      {currentLoaded && !currentLoaded.loading && !currentLoaded.raw.isNull && !currentLoaded.raw.error && <>
        <span className="cell-preview-stat">{formatCount(displayLines)} {plural(displayLines, 'line')} · {formatPreviewBytes(stats.bytes)}</span>
        {stats.eol && <span className="cell-preview-eol" title="Line endings stored in this cell">{stats.eol}</span>}
      </>}
      <div className="cell-preview-actions">
        <div className="cell-preview-seg" role="group" aria-label="Display format">
          <button type="button" aria-pressed={showingPretty} disabled={!canFormat} title={canFormat ? 'Pretty-print JSON or XML' : 'Value cannot be pretty-printed'}
            onClick={() => setFormatMode('pretty')}>Pretty</button>
          <button type="button" aria-pressed={!showingPretty} title="Show exact stored characters"
            onClick={() => setFormatMode('raw')}>Raw</button>
        </div>
        <select className="cell-preview-lang" aria-label="Syntax language" value={languageChoice} onChange={event => setLanguageChoice(event.target.value as PreviewLanguage)}>
          <option value="auto">Auto ({languageLabels[autoLang]})</option>
          <option value="json">JSON</option>
          <option value="xml">XML</option>
          <option value="sql">SQL</option>
          <option value="plaintext">Plain Text</option>
        </select>
        <button type="button" className="icon-button" aria-label="Word Wrap" title="Toggle Word Wrap" aria-pressed={wordWrap}
          onClick={() => setWordWrap(value => !value)}><Icon name="word-wrap" /></button>
        <button type="button" className="icon-button" aria-label="Show White Space" title="Show White Space" aria-pressed={showWhitespace}
          onClick={() => setShowWhitespace(value => !value)}><Icon name="whitespace" /></button>
        <button type="button" className="cell-preview-copy" disabled={!currentLoaded || currentLoaded.loading || currentLoaded.raw.error}
          title="Copy exact raw cell value (preserves line breaks and tabs)" onClick={copyRaw}>
          <Icon name={copiedNote ? 'check' : 'copy'} /><span>{copiedNote ? 'Copied' : 'Copy Raw'}</span>
        </button>
      </div>
    </div>}

    {pinned && columnInfo && <div className="profile-strip peek">
      <Icon name="pinned" /><span>Pinned to {columnName} · Row {formatCount(pinned.row + 1)}</span>
      <button type="button" className="profile-strip-action" onClick={() => setPinned(undefined)}>Follow selection</button>
    </div>}

    {currentLoaded && !currentLoaded.loading && currentLoaded.raw.truncated && <div className="cell-preview-banner warn" role="status">
      <Icon name="warning" /><span>Stored value truncated at {truncCap}; shown unformatted.</span>
    </div>}

    <div className="cell-preview-body">
      <div ref={editorHostRef} className="cell-preview-editor" hidden={!showEditor} />
      {!showEditor && <div className="cell-preview-empty">
        {!held ? <span>{snapshot?.state === 'lost' ? 'These results are no longer available.' : 'These results were closed.'}</span>
          : !target || !columnInfo || !rowValid ? <span>Select a cell in the grid to preview its contents here.</span>
          : currentLoaded?.loading ? <span>Loading cell…</span>
          : currentLoaded?.error ? <span className="error" role="status">Could not read cell: {currentLoaded.error}</span>
          : currentLoaded?.raw.error ? <span className="error">This value could not be read.</span>
          : currentLoaded?.raw.isNull ? <><span className="cell-preview-badge">NULL</span><span>This cell holds SQL NULL.</span></>
          : <><span className="cell-preview-badge">&quot;&quot;</span><span>Empty string (0 bytes).</span></>}
      </div>}
    </div>
    {docksLeft && sash}
  </aside>
}

const noSubscribe = () => () => {}
const noSnapshot = () => undefined
