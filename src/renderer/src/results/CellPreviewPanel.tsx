import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import type { editor as MonacoEditor } from 'monaco-editor'
import type { IconId } from '../../../shared/icons'
import type { CellPreviews, PreviewOptions, PreviewViewState, TargetCell } from './CellPreviews'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { isElement } from '../core/focus'
import { observeResize, windows } from '../core/windows'
import { createQueryEditor, type QueryEditorInstance } from '../editor/create-editor'
import { lineNumberChars } from '../editor/text-ops'
import { kindInfo } from '../documents'
import { peekEditorContextKey } from '../explorer/peek-editor'
import { gridLimits as g } from '../grid/constants'
import { sqlTypeLabel } from '../grid/measure'
import { beginCopy } from '../grid/copy-generation'
import type { GridSelection } from '../grid/selection'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import InlineError from '../kit/InlineError'
import { SplitSash } from '../kit/ResizableSplit'
import Segmented from '../kit/Segmented'
import StateChipPopover from '../kit/StateChipPopover'
import { useMenuTarget } from '../menus/useMenuTarget'
import {
  cellPreviewRequests, cellPreviewWidthBounds, cellPreviewWidthIn, clipboardRawText,
  detectPreviewLanguage, formatPreviewContent,
  inspectPreviewText, isUnwrappablePreviewText, previewChunkEnd, previewSizeText, previewSource, previewWorkerThreshold, unformattedReason, wordWrapUnavailableReason, type CellPreviewRequest, type PreviewLanguage, type ResolvedPreviewLanguage
} from './cell-preview'
import { PreviewSlot } from './PreviewPool'
import { entryOf, type EntryKey, type TabResults } from './ResultsService'
import { formatCount, truncationLimitFor } from './status'
import { useGridSetting } from './useGridSetting'

const languageLabels: Readonly<Record<ResolvedPreviewLanguage, string>> = { json: 'JSON', xml: 'XML', sql: 'SQL', plaintext: 'Plain Text' }

function selectionSignature(entry: EntryKey | undefined, selection: GridSelection | undefined): string {
  if (!entry || !selection) return ''
  const blocks = selection.blocks ?? []
  const last = blocks.at(-1)
  const span = last ? `${last.kind}:${last.anchor.row},${last.anchor.column}-${last.focus.row},${last.focus.column}` : ''
  return `${entry}|${selection.active.row}:${selection.active.column}|${blocks.length}|${span}`
}

interface PanelProps { tabId: string; tab: TabResults; shown?: EntryKey; profileOpen?: boolean; pivotOpen?: boolean; paneVisible?: boolean }

/**
 * Resizable, left/right-dockable side panel inside `.results-main` that inspects the active cell's full contents
 * (strings, JSON, XML, BigQuery ARRAY/STRUCT, numbers, binary) in a read-only Monaco editor.
 * Mirrors ColumnProfilePanel's anchoring (`queryResults.grid.cellPreviewPosition`) and width (`cellPreviewWidth`).
 */
export default function CellPreviewPanel(props: PanelProps) {
  // A hidden drawer still receives explicit targets, but must not retain the previous pin after eviction.
  return <PreviewSession key={props.paneVisible === false ? 'hidden' : 'visible'} options={props} />
}

function PreviewSession({ options }: { options: PanelProps }) {
  const preview = usePreviewTarget(options)
  const paused = useSyncExternalStore(preview.slot.subscribe, preview.slot.isPaused)
  // A temporary gap in the selection must not replace the editor, sash or focused controls. If no
  // further cell arrives, also retire the previous render's hooks and handlers holding the old text.
  const hasTarget = !!preview.cellKey
  const hadTarget = useRef(false)
  const [, forgetPrevious] = useReducer((epoch: number) => epoch + 1, 0)
  useLayoutEffect(() => {
    if (hadTarget.current && !hasTarget) forgetPrevious()
    hadTarget.current = hasTarget
  }, [hasTarget])
  return <PreviewDrawer key={paused ? 'paused' : 'active'} preview={preview} profileOpen={options.profileOpen} pivotOpen={options.pivotOpen} />
}

// Subscriptions live across many selections. Keep them outside the scope that reads the current pin.
function usePreviewRequests(tabId: string, tab: TabResults) {
  const { results } = useWorkbench()
  const { previews } = results
  const { queryId } = tab
  const listen = useCallback((notify: () => void) => previews.subscribe(tabId, notify), [previews, tabId])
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
  return { listen, resolveRequest, pendingRequest }
}

function usePreviewTarget({ tabId, tab, shown: shownEntry, paneVisible = true }: PanelProps) {
  const workbench = useWorkbench()
  const { results, documents } = workbench
  useServiceSnapshot(results)

  // Follow the grid's active cell, or stay on a frozen pinned snapshot; explicit preview requests (link click / double-click / menu) unpin.
  useSyncExternalStore(results.selections.subscribe, results.selections.getSnapshot)
  const { previews } = results
  const { queryId } = tab
  const { listen, resolveRequest, pendingRequest } = usePreviewRequests(tabId, tab)
  const state = useSyncExternalStore(listen, () => paneVisible ? previews.get(tabId, queryId) : undefined)
  const pinned = state?.pinned
  useLayoutEffect(() => paneVisible ? previews.show(tabId, queryId) : undefined, [previews, paneVisible, tabId, queryId])
  useEffect(() => {
    if (!state?.notice) return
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
  }, [state?.notice, previews, queryId, tabId, documents, workbench.notifications])
  // Active grid selection target for this tab.
  const activeEntry = entryOf(tab.sets, shownEntry) ?? entryOf(tab.sets, results.focusedEntry(tabId)?.key) ?? tab.sets[0]
  const activeSelection = activeEntry ? results.selection(tabId, activeEntry.key) : undefined
  const tabSelectionSig = selectionSignature(activeEntry?.key, activeSelection)
  const entry = pinned ? entryOf(tab.sets, pinned.cell.entry) : activeEntry
  const base = entry?.handle
  const revision = base?.getSnapshot().revision ?? 0
  const saved = entry && state?.options.get(entry.key)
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
  useLayoutEffect(() => {
    if (!paneVisible || pinnedMissing) previews.validatePin(tabId, queryId, key => entryOf(tab.sets, key)?.handle)
  }, [paneVisible, pinnedMissing, previews, tabId, queryId, tab.sets, snapshot])
  const columnInfo = pinned ? (pinnedMissing ? undefined : pinned.column) : entry && target ? entry.descriptor.columns[target.column] : undefined
  const rowValid = pinned ? !pinnedMissing : (!!target && !!snapshot && target.row >= 0 && target.row < snapshot.rowsAvailable)

  // Load the cell's raw text from the results worker when unpinned, holding the view and cancelling stale requests on fast navigation.
  const liveCellKey = paneVisible && !pendingRequest && !pinned && entry && target && handle && held && rowValid ? `${queryId}|${entry.key}|${drawnSource}|${target.row}|${target.column}` : ''
  const cellKey = pinned && !pinnedMissing && held ? `pinned|${pinned.cell.entry}|${pinned.cell.row}|${pinned.cell.column}` : liveCellKey
  const slot = useMemo(() => new PreviewSlot(previews.pool, () => documents.getSnapshot().activeId === tabId),
    [previews, documents, tabId, queryId, cellKey, handle, pinned, paneVisible])
  useLayoutEffect(() => () => slot.clear(), [slot])
  return { tabId, tab, queryId, paneVisible, previews, pinned, pinnedMissing, pendingRequest, change,
    entry, revision, target, languageChoice, formatMode, wordWrap, showWhitespace, view, handle, drawnSource, snapshot,
    held, columnInfo, rowValid, liveCellKey, cellKey, slot }
}

// Menu focus restoration can keep a detached panel alive. Its provider must capture only the tab ID.
function usePreviewMenuTarget(tabId: string) {
  return useMenuTarget<HTMLElement>(() => ({ kind: 'cellPreview', tabId }))
}

// Observers and subscriptions can outlive the render that installs them. Keep their closures
// separate from the drawer's raw and formatted values, even when another panel opens mid-preview.
function usePreviewRoom(panel: { current: HTMLElement | null }, paneVisible: boolean, docksLeft: boolean, profileOpen?: boolean, pivotOpen?: boolean) {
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
  }, [panel, profileOpen, pivotOpen, docksLeft, paneVisible])
  return room
}

/** The narrow panel's line number column has room for three digits; a longer value widens it before it fills. */
const minNumberChars = 3

function restorePreviewView(instance: MonacoEditor.IStandaloneCodeEditor, saved: PreviewViewState): void {
  instance.layout?.()
  if (saved.viewState) instance.restoreViewState?.(saved.viewState)
  if (typeof instance.getScrollTop === 'function' && instance.getScrollTop() !== saved.scrollTop) instance.setScrollTop?.(saved.scrollTop)
  if (typeof instance.getScrollLeft === 'function' && instance.getScrollLeft() !== saved.scrollLeft) instance.setScrollLeft?.(saved.scrollLeft)
}

function usePreviewEditor(enabled: boolean, previews: CellPreviews, tabId: string, queryId: string) {
  const workbench = useWorkbench()
  const editorHostRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<QueryEditorInstance | undefined>(undefined)
  const modelRef = useRef<MonacoEditor.ITextModel | undefined>(undefined)
  const largeModel = useRef(false)
  const numberChars = useRef(minNumberChars)
  const lastTextRef = useRef<string | undefined>(undefined)
  const fillCancelRef = useRef<(() => void) | undefined>(undefined)
  const fillDoneRef = useRef(true)

  // Track the document owning this panel so moving the query to another window or docking it back recreates Monaco in the new window.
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

  const localOptionsRef = useRef({ wordWrap: true, showWhitespace: false, displayText: '', resolvedLang: 'plaintext' as ResolvedPreviewLanguage, editorVisible: false, entryKey: undefined as EntryKey | undefined, viewKey: '' })

  const cancelFill = useCallback(() => {
    fillCancelRef.current?.()
    fillCancelRef.current = undefined
  }, [])

  /** Loads `text` into Monaco without blocking the UI thread: disables bracket work above 64 KiB and fills >16 KiB a chunk a frame. */
  const loadModelText = useCallback((instance: MonacoEditor.IStandaloneCodeEditor, text: string, doc: Document, preserveCRLF: boolean, viewKey: string) => {
    if (!workbench.monaco) return
    cancelFill()
    lastTextRef.current = text
    const large = text.length > g.documentBracketChars
    const hugeSingleLine = isUnwrappablePreviewText(text)
    const saved = viewKey ? previews.getViewState(tabId, queryId, viewKey) : undefined
    if (viewKey && !saved) previews.clearViewState(tabId)
    // Once a model has requested a bracket tree Monaco keeps updating it. Start large values on a
    // model that has never requested one, even after a small cell in this same editor.
    if (!modelRef.current || large !== largeModel.current) {
      if (modelRef.current) {
        instance.setModel(null)
        modelRef.current.dispose()
      }
      instance.updateOptions({
        wordWrap: localOptionsRef.current.wordWrap && !hugeSingleLine ? 'on' : 'off',
        matchBrackets: large ? 'never' : 'always',
        guides: { bracketPairs: large ? false : workbench.editorOptions?.monacoOptions().guides.bracketPairs ?? false }
      })
      const next = workbench.monaco.editor.createModel('', localOptionsRef.current.resolvedLang)
      configurePreviewModel(next, large)
      modelRef.current = next
      largeModel.current = large
      instance.setModel(next)
    }
    const model = modelRef.current
    const first = previewChunkEnd(text, 0, g.documentFirstChunk)
    // Selection copy uses the model EOL on macOS and Linux. Preserve pure CRLF, but never let
    // Monaco expand lone CR or LF into two units. The first chunk may have no line break at all.
    const chunk = (start: number, end: number) => {
      const part = text.slice(start, end)
      return preserveCRLF ? part : part.replace(/\r\n?/g, '\n')
    }
    model.setValue(chunk(0, first))
    numberChars.current = first < text.length ? lineNumberChars(text, minNumberChars) : minNumberChars
    instance.updateOptions({ lineNumbersMinChars: numberChars.current })
    if (first < text.length && model.getEOL() !== (preserveCRLF ? '\r\n' : '\n')) model.setEOL(preserveCRLF ? 1 : 0)
    instance.setScrollTop(0)
    instance.setScrollLeft(0)
    if (first >= text.length) {
      fillDoneRef.current = true
      if (saved) restorePreviewView(instance, saved)
      return
    }
    fillDoneRef.current = false
    let at = first
    let cancelled = false
    // The user may scroll or put the caret somewhere before the rest is here: the saved position must not take them back.
    let moved = false
    const watches = saved ? [
      instance.onDidScrollChange?.(event => { if (event.scrollTopChanged || event.scrollLeftChanged) moved = true }),
      instance.onDidChangeCursorPosition?.(() => { moved = true })
    ] : []
    const unwatch = () => { for (const watch of watches.splice(0)) watch?.dispose() }
    let rafId: number | undefined
    const view = doc.defaultView
    const schedule = (fn: () => void) => {
      rafId = view && typeof view.requestAnimationFrame === 'function' ? view.requestAnimationFrame(fn) : requestAnimationFrame(fn)
    }
    const cancel = () => {
      cancelled = true
      unwatch()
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
      model.applyEdits([{ range: { startLineNumber: line, startColumn: column, endLineNumber: line, endColumn: column }, text: chunk(at, end) }])
      at = end
      if (at < text.length) { schedule(step); return }
      fillDoneRef.current = true
      if (fillCancelRef.current === cancel) fillCancelRef.current = undefined
      unwatch()
      if (saved && !moved && localOptionsRef.current.viewKey === viewKey) restorePreviewView(instance, saved)
    }
    schedule(step)
  }, [cancelFill, workbench.monaco, workbench.editorOptions, previews, tabId, queryId])

  // Detach the Monaco model and cancel pending fills on hide or transfer. Only a pin may keep a value off screen.
  useEffect(() => {
    const container = editorHostRef.current
    if (!enabled || !container || !ownerDoc || container.ownerDocument !== ownerDoc || !workbench.monaco) return
    const created = createQueryEditor(workbench, container, {
      readOnly: { message: 'Cell preview is read-only.' },
      compact: true,
      ariaLabel: 'Cell preview editor',
      contextKey: peekEditorContextKey,
      inEditorPane: false,
      definitionLinks: false,
      findAboveText: true
    })
    const applyLocalOptions = () => {
      const cur = localOptionsRef.current
      const large = (!!modelRef.current && largeModel.current) || cur.displayText.length > g.documentBracketChars
      const hugeSingleLine = isUnwrappablePreviewText(cur.displayText)
      created.instance.updateOptions({
        wordWrap: cur.wordWrap && !hugeSingleLine ? 'on' : 'off',
        renderWhitespace: cur.showWhitespace ? 'all' : 'none',
        folding: true,
        lineNumbersMinChars: numberChars.current,
        ...large ? { guides: { bracketPairs: false } } : {},
        matchBrackets: large ? 'never' : 'always'
      })
    }
    // Apply bracket limits BEFORE attaching the model so large JSON/XML payloads skip bracket work on mount.
    applyLocalOptions()
    created.setVisible(localOptionsRef.current.editorVisible)
    // Re-apply local wrap/whitespace if global EditorOptionsService pushes an update to bound editors.
    const unsubGlobal = workbench.editorOptions?.subscribe?.(() => applyLocalOptions())
    const watchResize = observeResize(container, () => created.instance.layout())
    editorRef.current = created
    return () => {
      const cur = localOptionsRef.current
      if (cur.editorVisible && cur.entryKey !== undefined && cur.viewKey && fillDoneRef.current && lastTextRef.current !== undefined) {
        previews.saveViewState(tabId, queryId, cur.entryKey, cur.viewKey, {
          viewState: created.instance.saveViewState?.() ?? null,
          scrollTop: created.instance.getScrollTop?.() ?? 0,
          scrollLeft: created.instance.getScrollLeft?.() ?? 0
        })
      }
      cancelFill()
      watchResize.dispose()
      unsubGlobal?.()
      created.instance.setModel(null)
      modelRef.current?.dispose()
      created.dispose()
      editorRef.current = undefined
      modelRef.current = undefined
      lastTextRef.current = undefined
      fillDoneRef.current = true
    }
  }, [workbench, ownerDoc, cancelFill, enabled, previews, tabId, queryId])

  return { editorHostRef, editorRef, modelRef, lastTextRef, fillDoneRef, ownerDoc, localOptionsRef, cancelFill, loadModelText }
}

function usePreviewPanel(tabId: string, paneVisible: boolean, profileOpen?: boolean, pivotOpen?: boolean) {
  const { output, settings } = useWorkbench()
  const preferences = useServiceSnapshot(settings).values
  const docksLeft = preferences['queryResults.grid.cellPreviewPosition'] === 'left'
  const preferredWidth = useGridSetting(tabId, 'cellPreviewWidth')
  const [dragWidth, setDragWidth] = useState<number | undefined>(undefined)

  const panel = useRef<HTMLElement | null>(null)
  const menuTarget = usePreviewMenuTarget(tabId)
  const panelRef = useCallback((element: HTMLElement | null) => { panel.current = element; menuTarget(element) }, [menuTarget])

  const room = usePreviewRoom(panel, paneVisible, docksLeft, profileOpen, pivotOpen)
  const containerWidth = room ? Math.max(0, room.results - room.beside) : undefined
  const bounds = { ...cellPreviewWidthBounds, defaultWidth: preferences['queryResults.grid.cellPreviewWidth'] }
  const width = cellPreviewWidthIn(dragWidth ?? preferredWidth, room?.results, room?.beside)

  const sash = <SplitSash className="profile-sash" side={docksLeft ? 'left' : 'right'} label="Resize cell preview" value={width} bounds={bounds}
    containerWidth={containerWidth} step={16} shiftStep={48} revertOnCancel
    onDragPreview={setDragWidth}
    onCommit={next => output.setGridSetting(tabId, 'cellPreviewWidth', next)}
    onReset={() => output.setGridSetting(tabId, 'cellPreviewWidth', undefined)} />

  return { panel, panelRef, docksLeft, width, sash }
}

function usePreviewHold(tabId: string, entryKey: EntryKey | undefined, view: ReturnType<typeof usePreviewTarget>['view']) {
  const { results } = useWorkbench()
  return useCallback(() => view && entryKey ? results.holdView(tabId, entryKey, view) : undefined,
    [results, tabId, view, entryKey])
}

// A delayed clipboard reply belongs to the selection that started it. Never retain that selection
// in the timer or let a late success change the button on a different cell.
function usePreviewCopy(slot: PreviewSlot) {
  const { commands } = useWorkbench()
  const [copiedNote, setCopiedNote] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const current = useRef(0)
  useLayoutEffect(() => {
    setCopiedNote(false)
    return () => {
      current.current++
      if (copyTimer.current) clearTimeout(copyTimer.current)
      copyTimer.current = undefined
    }
  }, [slot])

  const copy = (payload: string) => {
    // Popout child windows have no preload bridge. Always use the main renderer's bridge.
    const writer = typeof window !== 'undefined' ? window.varia?.writeClipboardText : undefined
    if (!writer) return
    const request = ++current.current
    beginCopy()
    void writer(payload).then(res => {
      if (current.current !== request) return
      if (!res.ok) { commands.reportError(res.error ?? 'Could not copy cell value.'); return }
      setCopiedNote(true)
      if (copyTimer.current) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopiedNote(false), 1600)
    }, error => {
      if (current.current === request) commands.reportError(error instanceof Error ? error.message : String(error))
    })
  }
  return { copy, copiedNote }
}

/** A state of the shown value as a chip beside its type, which opens the whole sentence: the editor below never moves. */
function PreviewChip({ tone, icon, label, text, action }: {
  readonly tone: 'info' | 'warning'; readonly icon: IconId; readonly label: string; readonly text: string
  readonly action?: { readonly label: string; run(): void }
}) {
  const [open, setOpen] = useState(false)
  return <StateChipPopover open={open} onOpenChange={setOpen} tone={tone} placement="below" autoFocusOnKeyboard tabCloses
    triggerClassName="cell-preview-chip" triggerTitle={text} triggerAriaLabel={label} triggerContent={<><Icon name={icon} /><span className="cell-preview-chip-label">{label}</span></>}
    popoverClassName="cell-preview-popover" popoverAriaLabel={label}>
    {dismiss => <>
      <span>{text}</span>
      {action && <button type="button" className="ui-button" data-control-size="dense" data-control-variant="secondary" onClick={() => { dismiss(); action.run() }}>{action.label}</button>}
    </>}
  </StateChipPopover>
}

function PreviewDrawer({ preview, profileOpen, pivotOpen }: {
  preview: ReturnType<typeof usePreviewTarget>
  profileOpen?: boolean
  pivotOpen?: boolean
}) {
  const { tabId, tab, queryId, paneVisible, previews, pinned, pinnedMissing, pendingRequest, change,
    entry, revision, target, languageChoice, formatMode, wordWrap, showWhitespace, view, handle, drawnSource, snapshot,
    held, columnInfo, rowValid, liveCellKey, cellKey, slot } = preview
  const workbench = useWorkbench()
  const { results, commands, documents } = workbench
  const visible = useSyncExternalStore(slot.subscribe, slot.getSnapshot)
  const paused = visible === 'paused'
  const currentLoaded = paused ? undefined : visible
  const { panel, panelRef, docksLeft, width, sash } = usePreviewPanel(tabId, paneVisible, profileOpen, pivotOpen)
  useLayoutEffect(() => {
    const element = panel.current
    const owner = element?.ownerDocument
    if (element && owner && slot.explicit && owner.activeElement === owner.body) element.focus({ preventScroll: true })
  }, [slot])
  const { editorHostRef, editorRef, modelRef, lastTextRef, fillDoneRef, ownerDoc, localOptionsRef, cancelFill, loadModelText } =
    usePreviewEditor(paneVisible && !paused, previews, tabId, queryId)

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

  const { copy, copiedNote } = usePreviewCopy(slot)

  const row = target?.row, column = target?.column, entryKey = entry?.key
  const hold = usePreviewHold(tabId, entryKey, view)
  useLayoutEffect(() => {
    if (paused || !paneVisible || !cellKey || pendingRequest) return
    if (pinned) {
      slot.accept({ raw: pinned.raw, pretty: pinned.pretty })
      return
    }
    if (handle && row !== undefined && column !== undefined) {
      return slot.read(signal => handle.getCell(row, column, { signal }), hold)
    }
  }, [slot, paused, paneVisible, cellKey, pendingRequest, pinned, handle, row, column, hold])

  const rawText = currentLoaded && !currentLoaded.raw.isNull && !currentLoaded.raw.error ? currentLoaded.raw.text : ''
  const autoLang = useMemo(() => detectPreviewLanguage(columnInfo, rawText), [columnInfo, rawText])
  const resolvedLang: ResolvedPreviewLanguage = languageChoice === 'auto' ? autoLang : languageChoice
  const stats = useMemo(() => inspectPreviewText(rawText), [rawText])

  // Format small values locally, but charge their expanded text just like a worker response.
  const format = (resolvedLang === 'json' || resolvedLang === 'xml') && rawText && !currentLoaded?.raw.truncated
    && rawText.length <= g.formattedChars && currentLoaded?.pretty?.lang !== resolvedLang
    && (!pinned || rawText.length <= previewWorkerThreshold) ? resolvedLang : undefined
  useLayoutEffect(() => {
    if (!format || !currentLoaded || !handle || row === undefined || column === undefined) return
    if (rawText.length <= previewWorkerThreshold) {
      const pretty = formatPreviewContent(rawText, format, false)
      slot.accept({ ...currentLoaded, pretty: { lang: format, text: pretty.formatted ? pretty.text : '', formatted: pretty.formatted, refused: pretty.refused } })
      return
    }
    return slot.read(signal => handle.getCell(row, column, { format, signal }), hold, format)
  }, [slot, format, currentLoaded, handle, row, column, rawText, hold])

  useLayoutEffect(() => {
    if (currentLoaded && !format) slot.finishLoad()
  }, [currentLoaded, format, slot])
  const formatPending = !!format
  const isFormattingCell = formatPending && formatMode === 'pretty'
  const pretty = currentLoaded?.pretty
  const canFormat = !!pretty?.formatted && pretty.lang === resolvedLang
  const formatId = useId()
  const showingPretty = canFormat && formatMode === 'pretty'
  const displayText = isFormattingCell ? '' : (showingPretty ? pretty.text : rawText)
  const displayed = useMemo(() => showingPretty ? inspectPreviewText(displayText) : stats, [showingPretty, displayText, stats])
  const displayLines = displayed.lines, crlf = displayed.eol === 'CRLF'
  const isLoadingCell = !!liveCellKey && !currentLoaded && !paused
  const showEditor = !!currentLoaded && !isFormattingCell && !currentLoaded.error && rawText.length > 0
  const editorVisible = showEditor && paneVisible
  const noCell = !pinnedMissing && held && (!target || !columnInfo || !rowValid)
  const wrapDisabled = isUnwrappablePreviewText(displayText)
  const viewKey = cellKey ? `${cellKey}|${showingPretty ? 'pretty' : 'raw'}|${resolvedLang}` : ''

  // Keep latest local options accessible so recreating Monaco or global EditorOptionsService updates never clobber them.
  localOptionsRef.current = { wordWrap, showWhitespace, displayText, resolvedLang, editorVisible, entryKey: entry?.key, viewKey }

  // Sync text chunk-by-chunk while visible; pause background fills if the panel or Results pane hides so active tabs stay responsive.
  useEffect(() => {
    const model = modelRef.current, instance = editorRef.current?.instance
    if (!instance || !ownerDoc) return
    if (!editorVisible) {
      cancelFill()
      if (!fillDoneRef.current) lastTextRef.current = undefined
      if (displayText === '' && lastTextRef.current !== '') {
        lastTextRef.current = ''
        fillDoneRef.current = true
        model?.setValue('')
      }
      return
    }
    if (lastTextRef.current === displayText) return
    loadModelText(instance, displayText, ownerDoc, crlf, viewKey)
  }, [displayText, crlf, editorVisible, ownerDoc, loadModelText, cancelFill, viewKey])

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
    instance.updateOptions({
      wordWrap: wordWrap && !wrapDisabled ? 'on' : 'off',
      renderWhitespace: showWhitespace ? 'all' : 'none'
    })
  }, [wordWrap, showWhitespace, wrapDisabled])

  useEffect(() => {
    editorRef.current?.setVisible(editorVisible)
    if (editorVisible) editorRef.current?.instance.layout()
  }, [editorVisible, width, docksLeft])

  const pinCurrent = () => {
    if (!entry || !target || !columnInfo || !currentLoaded) return
    if (view !== results.drawnViewOf(tabId, entry.key) || handle && previewSource(handle) !== drawnSource) return
    // A sorted remote view has its own revision. The pin must survive when that view is closed.
    previews.pin(tabId, queryId, { base: entry.handle, revision, cell: target, column: columnInfo,
      raw: currentLoaded.raw, pretty: rawText.length > previewWorkerThreshold ? currentLoaded.pretty : undefined, ...tab.cellCaps ? { cellCaps: tab.cellCaps } : {} })
  }

  const unpin = () => {
    if (pinned) {
      change({ language: undefined })
      previews.unpin(tabId, pinned)
    }
  }

  // Its chip goes with the pin, so the focus the popover gave back to it moves to the button that pins again.
  const pinButton = useRef<HTMLButtonElement>(null)
  const followSelection = () => {
    pinButton.current?.focus({ preventScroll: true })
    unpin()
  }

  const copyRaw = () => {
    if (!currentLoaded || currentLoaded.raw.error) return
    copy(currentLoaded.raw.isNull ? 'NULL' : clipboardRawText(currentLoaded.raw.text))
  }

  const truncCap = truncationLimitFor(columnInfo, pinned ? pinned.cellCaps : tab.cellCaps)
  const truncated = currentLoaded?.raw.truncated ? `Stored value truncated at ${truncCap}; shown unformatted.` : ''
  const canOpenTab = !!entry && !!target && !!columnInfo && !!currentLoaded && !currentLoaded.raw.isNull && !currentLoaded.raw.error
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
      const text = resolvedLang === formatKind && canFormat ? pretty.text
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

  const sizeText = columnInfo && currentLoaded && !currentLoaded.raw.isNull && !currentLoaded.raw.error ? previewSizeText(columnInfo, currentLoaded.raw, displayLines, stats.bytes) : ''
  const moveTo = docksLeft ? 'Right' : 'Left'
  const findKey = workbench.platform === 'darwin' ? '⌘F' : 'Ctrl+F'
  const columnName = columnInfo ? (columnInfo.name || '(No column name)') : ''
  const canPin = !!pinned || (!!target && !!columnInfo && !!currentLoaded && !currentLoaded.raw.error && !formatPending)
  return <aside ref={panelRef} tabIndex={-1} className={'profile-panel cell-preview-panel' + (docksLeft ? ' left' : '')} style={{ flexBasis: width }} aria-label="Cell preview" aria-busy={(isLoadingCell || isFormattingCell) || undefined}>
    {!docksLeft && sash}
    <div className="profile-head">
      <span className="profile-title">Cell preview</span>
      <span className="profile-facts" title={target && columnInfo ? `${columnName} · Row ${formatCount(target.row + 1)}` : undefined}>
        {target && columnInfo ? <><strong>{columnName}</strong> · Row {formatCount(target.row + 1)}</> : pinnedMissing ? 'Pinned result closed' : 'Select a cell'}
      </span>
      <button ref={pinButton} type="button" className="icon-button" aria-label={pinned ? 'Unpin Cell Preview' : 'Pin Cell Preview'} title={pinned ? 'Unpin: follow the active grid cell' : 'Pin: keep showing this cell while navigating the grid'}
        aria-pressed={!!pinned} disabled={!canPin}
        onClick={() => pinned ? unpin() : pinCurrent()}><Icon name={pinned ? 'pinned' : 'pin'} /></button>
      <button type="button" className="icon-button" aria-label="Find in Cell Preview" title={`Find in Cell Preview (${findKey})`} disabled={!showEditor}
        onClick={openFind}><Icon name="search" /></button>
      <button type="button" className="icon-button" aria-label={'Move to ' + moveTo} title={`Move Cell Preview to the ${moveTo}`}
        onClick={() => void commands.execute('output.toggleCellPreviewLeft', undefined, 'toolbar')}><Icon name={docksLeft ? 'dock-right' : 'dock-left'} /></button>
      <button type="button" className="icon-button" aria-label="Open Value in New Tab" title={canOpenTab ? 'Open Value in New Tab' : 'Open in New Tab is available for JSON, XML and plan values'} disabled={!canOpenTab}
        onClick={openInNewTab}><Icon name="go-to-file" /></button>
      <button type="button" className="icon-button" aria-label="Close Cell Preview" title="Close Cell Preview"
        onClick={() => void commands.execute('output.closeCellPreview', { tabId, outputQueryId: tab.queryId }, 'toolbar')}><Icon name="close" /></button>
    </div>

    {columnInfo && held && rowValid && <div className="cell-preview-subbar">
      <div className="cell-preview-facts">
        <span className="cell-preview-type" title={sqlTypeLabel(columnInfo)}>{sqlTypeLabel(columnInfo)}</span>
        {sizeText && <span className="cell-preview-stat" title={sizeText}>{sizeText}</span>}
        {sizeText && stats.eol && <span className="cell-preview-eol" title="Line endings stored in this cell">{stats.eol}</span>}
        {truncated && <PreviewChip tone="warning" icon="warning" label="Truncated" text={truncated} />}
        {pinned && <PreviewChip tone="info" icon="pinned" label="Pinned" text={`Pinned to ${columnName} · Row ${formatCount(pinned.cell.row + 1)}`} action={{ label: 'Follow selection', run: followSelection }} />}
      </div>
      <div className="cell-preview-actions">
        <Segmented id={formatId} label="Display Format" value={showingPretty || isFormattingCell ? 'pretty' : 'raw'} onChange={mode => change({ formatMode: mode as 'pretty' | 'raw' })} segments={[
          { value: 'pretty', label: 'Pretty', disabled: !canFormat, title: canFormat ? 'Pretty-print JSON or XML' : formatPending ? 'Formatting…' : currentLoaded ? unformattedReason(currentLoaded.raw, resolvedLang, pretty) : undefined },
          { value: 'raw', label: 'Raw', title: 'Show exact stored characters' }
        ]} />
        <select className="cell-preview-lang" aria-label="Syntax Language" title={languageChoice === 'auto' ? `Auto (${languageLabels[autoLang]})` : languageLabels[languageChoice]} value={languageChoice} onChange={event => target && change({ language: { row: target.row, column: target.column, source: pinned ? 'pinned' : drawnSource, choice: event.target.value as PreviewLanguage } })}>
          <option value="auto">Auto ({languageLabels[autoLang]})</option>
          <option value="json">JSON</option>
          <option value="xml">XML</option>
          <option value="sql">SQL</option>
          <option value="plaintext">Plain Text</option>
        </select>
        <button type="button" className="icon-button" aria-label="Word Wrap" title={wrapDisabled ? wordWrapUnavailableReason(canFormat ? pretty.text : undefined) : 'Toggle Word Wrap'} aria-pressed={wrapDisabled ? false : wordWrap} disabled={wrapDisabled}
          onClick={() => change({ wordWrap: !wordWrap })}><Icon name="word-wrap" /></button>
        <button type="button" className="icon-button" aria-label="Show White Space" title="Show White Space" aria-pressed={showWhitespace}
          onClick={() => change({ showWhitespace: !showWhitespace })}><Icon name="whitespace" /></button>
        <button type="button" className="cell-preview-copy" disabled={!currentLoaded || currentLoaded.raw.error}
          title="Copy exact raw cell value (preserves line breaks and tabs)" onClick={copyRaw}>
          <Icon name={copiedNote ? 'check' : 'copy'} /><span className="cell-preview-copy-label">{copiedNote ? 'Copied' : 'Copy Raw'}</span>
        </button>
      </div>
    </div>}

    <div className="visually-hidden" role="status">{truncated}</div>

    <div className="cell-preview-body">
      <div ref={editorHostRef} className="cell-preview-editor" hidden={!showEditor} />
      {!showEditor && (noCell ? <EmptyState icon="eye" title="No cell selected" detail="Select a cell in the grid to preview its contents here." /> : <div className={'cell-preview-empty' + (paused ? ' paused' : '')}>
        {pinnedMissing ? <span>The pinned result set was closed.</span>
          : !held ? <span>{snapshot?.state === 'lost' ? 'These results are no longer available.' : 'These results were closed.'}</span>
          : paused ? <><span role="status">Cell Preview paused to free memory. Loading this value may pause another preview.</span>
            <button type="button" className="primary" aria-label="Load Cell Preview" onClick={slot.load}>Load</button></>
          : !currentLoaded ? <span>Loading cell…</span>
          : isFormattingCell ? <span>Formatting…</span>
          : currentLoaded.error ? <InlineError role="status" message={`Could not read cell: ${currentLoaded.error}`} context={`Cell Preview - ${columnName}`} />
          : currentLoaded.raw.error ? <InlineError role="status" message="This value could not be read." context={`Cell Preview - ${columnName}`} />
          : currentLoaded.raw.isNull ? <><span className="cell-preview-badge">NULL</span><span>This cell holds SQL NULL.</span></>
          : <><span className="cell-preview-badge">&quot;&quot;</span><span>Empty string (0 bytes).</span></>}
      </div>)}
    </div>
    {docksLeft && sash}
  </aside>
}

// Standalone editor options affect other models too. Keep this limit local, even when another editor
// changes the shared defaults. The model owns the listener, which must not capture the initial text.
function configurePreviewModel(model: MonacoEditor.ITextModel, large: boolean): void {
  const bracketColorizationOptions = { enabled: !large, independentColorPoolPerBracketType: false }
  model.updateOptions({ bracketColorizationOptions })
  if (large) model.onDidChangeOptions(() => {
    if (model.getOptions().bracketPairColorizationOptions.enabled) model.updateOptions({ bracketColorizationOptions })
  })
}

const noSubscribe = () => () => {}
const noSnapshot = () => undefined
