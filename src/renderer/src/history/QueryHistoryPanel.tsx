import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import { environmentTag } from '../../../shared/environments'
import { groupHistoryEntries, type QueryHistoryDialect, type QueryHistoryEntry, type QueryHistoryStatus } from '../../../shared/query-history'
import { typeScale } from '../../../shared/theme/metrics'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { observeResize, windowOf } from '../core/windows'
import { markWhenItFits, ownDiffEditor, updateDiffLayout } from '../diff/own-diff-editor'
import { editorFontFamily } from '../fonts'
import Icon from '../Icon'
import { Chip, ChipGroup } from '../kit/Chip'
import { DocumentHeader } from '../kit/DocumentFrame'
import ScrollStrip from '../kit/ScrollStrip'
import EmptyState from '../kit/EmptyState'
import { formatClock, formatDateClock } from '../kit/format'
import ResizableSplit from '../kit/ResizableSplit'
import StateChipPopover from '../kit/StateChipPopover'
import SearchField from '../kit/SearchField'
import Segmented from '../kit/Segmented'

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return `${mins}m ${secs}s`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`
}

function persistenceTooltip(reason?: string): string {
  if (reason === 'profile-refused') return 'Query history is kept in memory only for this isolated session.'
  if (reason === 'no-keyring') return 'No OS keyring is available. History stays in memory only and is never written in plaintext.'
  if (reason === 'unknown-backend') return 'OS credential storage backend is unsupported. History stays in memory only and is never written in plaintext.'
  return 'OS disk encryption is currently unavailable or locked. History stays in memory only and is never written in plaintext.'
}

function ReadOnlySqlPreview({ sql, dialect, ariaLabel }: {
  readonly sql: string
  readonly dialect: QueryHistoryDialect
  readonly ariaLabel: string
}) {
  const { monaco, editorOptions } = useWorkbench()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const modelRef = useRef<Monaco.editor.ITextModel | null>(null)
  const language = dialect === 'bigquery' ? 'googlesql' : 'sql'
  const canUseMonaco = !!monaco?.editor && typeof monaco.editor.create === 'function'

  useEffect(() => {
    const container = hostRef.current
    if (!container || !canUseMonaco) return
    const opts = editorOptions.getSnapshot()
    const model = monaco.editor.createModel(sql, language)
    modelRef.current = model
    const instance = monaco.editor.create(container, {
      model,
      readOnly: true,
      readOnlyMessage: { value: 'Query history preview is read-only. Use Open in New Tab or Insert at Caret to edit.' },
      automaticLayout: false,
      minimap: { enabled: false },
      lineNumbers: 'on',
      scrollBeyondLastLine: false,
      wordWrap: 'on',
      folding: false,
      contextmenu: false,
      selectionClipboard: false,
      renderLineHighlight: 'none',
      overviewRulerLanes: 0,
      fontFamily: editorFontFamily,
      fontSize: opts.fontSize ?? typeScale.md.size,
      ariaLabel
    })
    editorRef.current = instance
    const unsubOptions = editorOptions.subscribe(() => {
      const next = editorOptions.getSnapshot()
      instance.updateOptions({ fontSize: next.fontSize ?? typeScale.md.size })
    })
    const resize = observeResize(container, () => { instance.layout?.() })
    const view = windowOf(container)
    const raf = typeof view.requestAnimationFrame === 'function' ? view.requestAnimationFrame(() => instance.layout?.()) : null
    return () => {
      if (raf !== null && typeof view.cancelAnimationFrame === 'function') view.cancelAnimationFrame(raf)
      resize.dispose()
      unsubOptions()
      instance.setModel(null)
      instance.dispose()
      model.dispose()
      editorRef.current = null
      modelRef.current = null
    }
  }, [canUseMonaco, monaco, editorOptions, ariaLabel])

  useEffect(() => {
    const model = modelRef.current
    if (!model) return
    if (model.getValue() !== sql) model.setValue(sql)
    if (typeof monaco?.editor?.setModelLanguage === 'function') {
      monaco.editor.setModelLanguage(model, language)
    }
  }, [sql, language, monaco])

  if (!canUseMonaco) {
    return <pre className="qh-sql-fallback" aria-label={ariaLabel}>{sql}</pre>
  }
  return <div className="qh-monaco-host" ref={hostRef} />
}

/** M4: Keeps `IStandaloneDiffEditor` and its two models stable across entry switches and live active-tab edits. */
function SqlHistoryDiffPreview({ original, modified, dialect, activeTabName, sideBySide, onSideBySideChange }: {
  readonly original: string
  readonly modified: string
  readonly dialect: QueryHistoryDialect
  readonly activeTabName: string
  readonly sideBySide: boolean
  readonly onSideBySideChange: (next: boolean) => void
}) {
  const { monaco, editorOptions } = useWorkbench()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const diffRef = useRef<Monaco.editor.IStandaloneDiffEditor | null>(null)
  const modelsRef = useRef<ReturnType<typeof ownDiffEditor> | null>(null)
  const initialRef = useRef({ original, modified, language: dialect === 'bigquery' ? 'googlesql' : 'sql' })
  const sideBySideRef = useRef(sideBySide)
  sideBySideRef.current = sideBySide
  const layoutId = useId()
  const language = dialect === 'bigquery' ? 'googlesql' : 'sql'
  const canUseMonacoDiff = !!monaco?.editor && typeof monaco.editor.createDiffEditor === 'function'

  useEffect(() => {
    const container = hostRef.current
    if (!container || !canUseMonacoDiff) return
    const opts = editorOptions.getSnapshot()
    const diff = monaco.editor.createDiffEditor(container, {
      readOnly: true,
      renderSideBySide: sideBySideRef.current,
      // The switch says which view shows, so a narrow pane keeps the one chosen rather than going inline by itself.
      useInlineViewWhenSpaceIsLimited: false,
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      contextmenu: false,
      selectionClipboard: false,
      fontFamily: editorFontFamily,
      fontSize: opts.fontSize ?? typeScale.md.size,
      ariaLabel: 'Diff between history entry and active query tab'
    })
    const models = ownDiffEditor(
      diff,
      () => monaco.editor.createModel(initialRef.current.original, initialRef.current.language),
      () => monaco.editor.createModel(initialRef.current.modified, initialRef.current.language)
    )
    modelsRef.current = models
    diffRef.current = diff
    const overview = markWhenItFits(diff, container)
    const unsubOptions = editorOptions.subscribe(() => {
      const next = editorOptions.getSnapshot()
      diff.updateOptions({ fontSize: next.fontSize ?? typeScale.md.size })
    })
    return () => {
      unsubOptions()
      overview.dispose()
      models.dispose()
      diffRef.current = null
      modelsRef.current = null
    }
  }, [canUseMonacoDiff, monaco, editorOptions])

  useEffect(() => {
    const models = modelsRef.current
    if (!models) return
    models.replaceContents(original, modified)
    const { original: origModel, modified: modModel } = models
    if (typeof monaco?.editor?.setModelLanguage === 'function') {
      if (origModel.getLanguageId?.() !== language) monaco.editor.setModelLanguage(origModel, language)
      if (modModel.getLanguageId?.() !== language) monaco.editor.setModelLanguage(modModel, language)
    }
  }, [original, modified, language, monaco])

  useEffect(() => {
    if (diffRef.current) updateDiffLayout(diffRef.current, sideBySide)
  }, [sideBySide])

  return <div className="qh-diff-wrap">
    <div className="qh-diff-bar">
      <span className="qh-diff-label">History entry vs. <strong>{activeTabName}</strong></span>
      <Segmented id={layoutId} label="Diff Layout" value={sideBySide ? 'split' : 'inline'} onChange={value => onSideBySideChange(value === 'split')}
        segments={[{ value: 'split', label: 'Side by side' }, { value: 'inline', label: 'Inline' }]} />
    </div>
    {canUseMonacoDiff
      ? <div className="qh-monaco-host" ref={hostRef} />
      : <div className="qh-diff-fallback" aria-label={`Diff between history entry and ${activeTabName}`}>
          <div className="qh-diff-pane">
            <div className="qh-diff-pane-title">History entry</div>
            <pre className="qh-sql-fallback">{original}</pre>
          </div>
          <div className="qh-diff-pane">
            <div className="qh-diff-pane-title">{activeTabName}</div>
            <pre className="qh-sql-fallback">{modified}</pre>
          </div>
        </div>}
  </div>
}

interface HistoryRowProps {
  readonly entry: QueryHistoryEntry
  readonly selected: boolean
  readonly roving: boolean
  readonly onSelect: (entryId: string) => void
  readonly onOpen: (entryId: string) => void
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>, entryId: string) => void
  readonly onTogglePin: (entryId: string) => void
  readonly onDelete: (entryId: string) => void
}

const HistoryRow = memo(function HistoryRow({
  entry,
  selected,
  roving,
  onSelect,
  onOpen,
  onKeyDown,
  onTogglePin,
  onDelete
}: HistoryRowProps) {
  const env = environmentTag(entry.environment)
  return (
    <div className={'qh-item' + (selected ? ' is-selected' : '')}>
      {/* H3: Selectable option sits beside (never nesting) interactive Pin/Delete buttons. */}
      <div
        role="option"
        tabIndex={roving ? 0 : -1}
        aria-selected={selected}
        data-qh-option={entry.id}
        className="qh-item-select"
        onClick={() => onSelect(entry.id)}
        onDoubleClick={() => onOpen(entry.id)}
        onKeyDown={event => onKeyDown(event, entry.id)}
      >
        <div className="qh-item-top">
          <span className="qh-item-target">
            <Icon name={entry.dialect === 'bigquery' ? 'query-bigquery' : 'query-tsql'} />
            {env && <span className="status-pill" data-tone={env.tone} title={env.description}>{env.text}</span>}
            <strong className="qh-item-server">{entry.server}</strong>
            {entry.database && <span className="qh-item-db">· {entry.database}</span>}
          </span>
          <span className="qh-item-metrics">
            {entry.status === 'failed' && <span className="status-pill" data-tone="critical">Failed</span>}
            {entry.status === 'cancelled' && <span className="status-pill" data-tone="warning">Canceled</span>}
            {entry.status === 'detached' && <span className="status-pill" data-tone="info">Left running</span>}
            <span>{formatDuration(entry.durationMs)}</span>
            {entry.rowCount !== undefined && <span>· {entry.rowCount.toLocaleString()} {entry.rowCount === 1 ? 'row' : 'rows'}</span>}
            {entry.rowCount === undefined && entry.bytesProcessed !== undefined && <span>· {formatBytes(entry.bytesProcessed)}</span>}
          </span>
        </div>
        <div className="qh-item-preview">{entry.preview}</div>
      </div>
      <div className="qh-item-foot">
        <span className="qh-item-time">
          {formatClock(entry.executedAt)}
          {entry.redacted && <span className="status-pill" data-tone="info" title="Credential-bearing DDL literals were redacted before storage">Redacted</span>}
        </span>
        <div className="qh-item-actions">
          <button
            type="button"
            className={'qh-row-action' + (entry.pinned ? ' is-pinned' : '')}
            aria-label={entry.pinned ? 'Unpin Entry' : 'Pin Entry'}
            title={entry.pinned ? 'Unpin Favorite' : 'Pin Favorite'}
            onClick={() => onTogglePin(entry.id)}
          >
            <Icon name={entry.pinned ? 'pinned' : 'pin'} />
          </button>
          <button
            type="button"
            className="qh-row-action"
            aria-label="Delete Entry"
            title="Delete Entry"
            onClick={() => onDelete(entry.id)}
          >
            <Icon name="trash" />
          </button>
        </div>
      </div>
    </div>
  )
})

const diffEditDebounceMs = 180

export default function QueryHistoryPanel({ documentId }: { readonly documentId: string }) {
  const { queryHistory, documents, notifications } = useWorkbench()
  const state = useServiceSelector(queryHistory, snapshot => snapshot)
  // M4: Track document list so activeSqlDoc updates live when tabs open, close, or rename.
  const docsSnapshot = useServiceSelector(documents, snapshot => snapshot.documents)
  const [diffDocRevision, setDiffDocRevision] = useState(0)
  const [diffSideBySide, setDiffSideBySide] = useState(true)
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const [errorPopoverOpen, setErrorPopoverOpen] = useState(false)
  const [searchInput, setSearchInput] = useState(state.filters.search)
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const diffTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const listPaneRef = useRef<HTMLDivElement | null>(null)

  // L3 & visibility tracking: deduplicate initial load with `open()` and defer background refreshes while hidden.
  useEffect(() => {
    queryHistory.setPanelVisible(true)
    return () => { queryHistory.setPanelVisible(false) }
  }, [queryHistory])

  useEffect(() => {
    setSearchInput(state.filters.search)
    if (state.filters.entryId && searchTimerRef.current) clearTimeout(searchTimerRef.current)
  }, [state.filters.search, state.filters.entryId])

  // Close error details popover whenever selection changes.
  useEffect(() => {
    setErrorPopoverOpen(false)
  }, [state.selectedId])

  useEffect(() => () => {
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
    if (diffTimerRef.current) clearTimeout(diffTimerRef.current)
  }, [])

  const activeSqlDoc = useMemo(() => {
    void docsSnapshot
    void diffDocRevision
    return queryHistory.targetSqlDocument()
  }, [queryHistory, docsSnapshot, diffDocRevision, state.lastSqlDocumentId])

  // M4: Subscribe to live edits on the active SQL document while diffMode is open (debounced to avoid per-keystroke re-diff).
  useEffect(() => {
    if (!state.diffMode || !activeSqlDoc?.id) return
    const sub = documents.onDidChangeContent(activeSqlDoc.id, () => {
      if (diffTimerRef.current) clearTimeout(diffTimerRef.current)
      diffTimerRef.current = setTimeout(() => {
        diffTimerRef.current = null
        setDiffDocRevision(rev => rev + 1)
      }, diffEditDebounceMs)
    })
    return () => {
      if (diffTimerRef.current) {
        clearTimeout(diffTimerRef.current)
        diffTimerRef.current = null
      }
      sub.dispose()
    }
  }, [state.diffMode, activeSqlDoc?.id, documents])

  const groups = useMemo(() => groupHistoryEntries(state.entries), [state.entries])
  const selectedEntry: QueryHistoryEntry | undefined = useMemo(
    () => state.entries.find(entry => entry.id === state.selectedId),
    [state.entries, state.selectedId]
  )
  const hasFilters = Boolean(
    state.filters.entryId
    || state.filters.search.trim()
    || state.filters.dialect
    || state.filters.server
    || state.filters.environment
    || state.filters.status
    || state.filters.pinnedOnly
  )

  // The filter row scrolls sideways in a narrow pane: its start comes back with the focus, so the field and its caret show.
  const focusSearch = useCallback(() => {
    const field = searchInputRef.current
    const row = field?.closest<HTMLElement>('.scroll-strip-viewport')
    if (row) row.scrollLeft = 0
    field?.focus()
  }, [])

  const focusOptionById = useCallback((entryId: string | undefined) => {
    if (entryId) {
      const target = listPaneRef.current?.querySelector<HTMLElement>(`[data-qh-option="${CSS.escape(entryId)}"]`)
      if (target) { target.focus({ preventScroll: false }); return }
    }
    focusSearch()
  }, [focusSearch])

  const handleSelectEntry = useCallback((entryId: string) => {
    queryHistory.select(entryId)
  }, [queryHistory])

  const handleTogglePin = useCallback((entryId: string) => {
    void queryHistory.togglePin(entryId)
  }, [queryHistory])

  const handleOpenEntry = useCallback((entryId: string) => {
    void queryHistory.openInNewTab(entryId)
  }, [queryHistory])

  const handleDeleteEntry = useCallback((entryId: string) => {
    const doc = listPaneRef.current?.ownerDocument
    const origin = doc?.activeElement
    void queryHistory.deleteEntry(entryId).then(nextId => {
      const restore = () => {
        if (!listPaneRef.current || !doc || doc !== listPaneRef.current.ownerDocument) return
        if (doc.activeElement === origin || (!origin?.isConnected && doc.activeElement === doc.body)) focusOptionById(nextId)
      }
      const view = doc?.defaultView
      if (view?.requestAnimationFrame) view.requestAnimationFrame(restore)
      else restore()
    })
  }, [queryHistory, focusOptionById])

  // Row actions use the focused entry, without intercepting keys from other controls.
  const handleOptionKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>, entryId: string) => {
    if (event.target !== event.currentTarget) return
    const entries = queryHistory.getSnapshot().entries
    const idx = entries.findIndex(item => item.id === entryId)
    if (idx < 0) return
    let nextIdx: number | undefined
    if (event.key === 'ArrowDown') nextIdx = Math.min(entries.length - 1, idx + 1)
    else if (event.key === 'ArrowUp') nextIdx = Math.max(0, idx - 1)
    else if (event.key === 'Home') nextIdx = 0
    else if (event.key === 'End') nextIdx = entries.length - 1
    else if (event.key === 'Enter' || event.key === 'Delete') {
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) {
        if (event.key === 'Enter') handleOpenEntry(entryId)
        else handleDeleteEntry(entryId)
      }
      return
    } else if (event.key === ' ') {
      event.preventDefault()
      queryHistory.select(entryId)
      return
    }
    if (nextIdx !== undefined) {
      event.preventDefault()
      const nextId = entries[nextIdx]!.id
      queryHistory.select(nextId)
      focusOptionById(nextId)
    }
  }, [queryHistory, focusOptionById, handleOpenEntry, handleDeleteEntry])

  const handleClearHistory = useCallback(async (keepPinned: boolean) => {
    setClearConfirmOpen(false)
    await queryHistory.clearHistory(keepPinned)
    const nextId = queryHistory.getSnapshot().selectedId
    const view = listPaneRef.current ? windowOf(listPaneRef.current) : window
    if (typeof view.requestAnimationFrame === 'function') {
      view.requestAnimationFrame(() => focusOptionById(nextId))
    } else {
      focusOptionById(nextId)
    }
  }, [queryHistory, focusOptionById])

  const handleSearchChange = (value: string) => {
    setSearchInput(value)
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
    if (!value) { queryHistory.setFilter({ search: '' }); return }
    searchTimerRef.current = setTimeout(() => {
      queryHistory.setFilter({ search: value })
    }, 150)
  }

  const resetFilters = () => {
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
    setSearchInput('')
    queryHistory.resetFilters()
    focusSearch()
  }

  const resumeRecordingFromEmpty = () => {
    focusSearch()
    void queryHistory.toggleRecording()
  }

  const toggleStatus = (status: QueryHistoryStatus | undefined) => {
    queryHistory.setFilter({ status })
  }

  const statusInfo = state.status
  const isMemoryOnly = statusInfo?.persistenceMode === 'memory-only'
  const remainingCount = Math.max(0, state.total - state.entries.length)
  const rovingTargetId = state.selectedId ?? state.entries[0]?.id

  return <section className="qh-panel" data-query-history={documentId} aria-label="Local Query History">
    <DocumentHeader
      id={`query-history-${documentId}`}
      title="Query History"
      state={<ScrollStrip className="qh-header-left" label="Query History status" role="group" overlapSteps>
        <span
          className="status-pill"
          data-tone="neutral"
          title={statusInfo ? `Stored payload: ${formatBytes(statusInfo.totalPayloadBytes)} of ${formatBytes(statusInfo.maxPayloadBytes)}` : 'Loading query history storage usage'}
        >
          {statusInfo
            ? `${statusInfo.entryCount.toLocaleString()} / ${statusInfo.maxEntries.toLocaleString()} · ${formatBytes(statusInfo.totalPayloadBytes)}`
            : '— / —'}
        </span>
        <span
          className="status-pill"
          data-tone={isMemoryOnly ? 'warning' : 'neutral'}
          title={isMemoryOnly
            ? persistenceTooltip(statusInfo?.persistenceReason)
            : statusInfo
              ? 'Stored compressed and AES-256-GCM encrypted per entry using the OS key store'
              : 'Checking storage encryption mode'}
        >
          <Icon name={isMemoryOnly ? 'warning' : 'lock'} />
          <span>{isMemoryOnly ? 'Session only (no OS encryption)' : statusInfo ? 'Encrypted' : 'Checking…'}</span>
        </span>
        <span
          className="status-pill"
          data-tone={statusInfo?.pinnedBudgetFull ? 'warning' : 'neutral'}
          title={statusInfo?.pinnedBudgetFull
            ? 'Pinned entries fill the configured entry or payload limit. Unpin entries or raise limits in Tools › Options to record new queries.'
            : 'Pinned favorite entries protected from ring-buffer eviction'}
        >
          <Icon name={statusInfo?.pinnedBudgetFull ? 'pinned' : 'pin'} />
          <span>{statusInfo?.pinnedBudgetFull ? 'Pinned limit reached' : `${(statusInfo?.pinnedCount ?? 0).toLocaleString()} pinned`}</span>
        </span>
        {!state.recordingEnabled && (
          <span
            className="status-pill"
            data-tone="neutral"
            title="Query history recording is paused. Choose Resume Recording to capture future executions."
          >
            <Icon name="debug-pause" />
            <span>Paused</span>
          </span>
        )}
      </ScrollStrip>}
      tools={<div className="qh-header-actions">
        <button
          type="button"
          className="document-verb"
          onClick={() => void queryHistory.toggleRecording()}
          title={state.recordingEnabled ? 'Pause recording new query executions' : 'Resume recording query executions'}
        >
          <Icon name={state.recordingEnabled ? 'debug-pause' : 'play'} />
          <span className="document-verb-label">{state.recordingEnabled ? 'Pause Recording' : 'Resume Recording'}</span>
        </button>
        <button
          type="button"
          className="document-verb"
          disabled={state.loading}
          title="Refresh history"
          onClick={() => void queryHistory.refresh()}
        >
          <Icon name="refresh" /><span className="document-verb-label">Refresh</span>
        </button>
        {/* M1: Clear History confirmation uses StateChipPopover for Escape, outside-click, viewport clamping, and Cancel-first focus. */}
        <StateChipPopover
          open={clearConfirmOpen}
          onOpenChange={setClearConfirmOpen}
          tone="warning"
          placement="below"
          align="end"
          autoFocusPopover
          triggerButton="verb"
          triggerTitle="Clear History"
          triggerDisabled={!statusInfo || statusInfo.entryCount === 0}
          triggerContent={<><Icon name="trash" /><span className="document-verb-label">Clear History</span></>}
          popoverClassName="qh-clear-popover"
          popoverAriaLabel="Confirm clear query history"
        >
          <p className="qh-clear-copy">Remove recorded queries from local history? This cannot be undone.</p>
          <div className="qh-clear-buttons">
            {(statusInfo?.pinnedCount ?? 0) > 0 && (
              <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                onClick={() => void handleClearHistory(true)}
              >
                Keep Pinned
              </button>
            )}
            <button
              type="button"
              className="ui-button danger"
              onClick={() => void handleClearHistory(false)}
            >
              Clear All
            </button>
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              data-autofocus=""
              onClick={() => setClearConfirmOpen(false)}
            >
              Cancel
            </button>
          </div>
        </StateChipPopover>
      </div>}
    />

    <ScrollStrip className="qh-filters" label="Query History filters">
      <SearchField
        className="qh-search-box"
        inputRef={searchInputRef}
        data-query-history-search=""
        label="Filter Query History"
        placeholder="Filter SQL, server, database"
        value={searchInput}
        onChange={handleSearchChange}
      />

      <select
        className="qh-filter-select"
        aria-label="Filter by Engine"
        value={state.filters.dialect ?? ''}
        onChange={event => queryHistory.setFilter({ dialect: (event.target.value || undefined) as QueryHistoryDialect | undefined })}
      >
        <option value="">All engines</option>
        <option value="sqlserver">SQL Server</option>
        <option value="bigquery">BigQuery</option>
      </select>

      <ChipGroup label="Filter by status" dense>
        <Chip label="Any Status" pressed={!state.filters.status} onToggle={() => toggleStatus(undefined)} />
        <Chip label="Succeeded" pressed={state.filters.status === 'succeeded'} onToggle={() => toggleStatus('succeeded')} />
        <Chip label="Failed" pressed={state.filters.status === 'failed'} onToggle={() => toggleStatus('failed')} />
        <Chip label="Canceled" pressed={state.filters.status === 'cancelled'} onToggle={() => toggleStatus('cancelled')} />
        <Chip label="Left running" pressed={state.filters.status === 'detached'} onToggle={() => toggleStatus('detached')} />
      </ChipGroup>
      <Chip label="Pinned" icon="pin" pressed={state.filters.pinnedOnly} onToggle={() => queryHistory.setFilter({ pinnedOnly: !state.filters.pinnedOnly })} />

      <select
        className="qh-filter-select"
        aria-label="Filter by Server"
        disabled={state.servers.length === 0}
        title={state.filters.server}
        value={state.filters.server ?? ''}
        onChange={event => queryHistory.setFilter({ server: event.target.value || undefined })}
      >
        <option value="">All servers</option>
        {state.servers.map(server => <option key={server} value={server}>{server}</option>)}
      </select>

      <select
        className="qh-filter-select"
        aria-label="Filter by Environment"
        disabled={state.environments.length === 0}
        title={state.filters.environment}
        value={state.filters.environment ?? ''}
        onChange={event => queryHistory.setFilter({ environment: event.target.value || undefined })}
      >
        <option value="">All environments</option>
        {state.environments.map(env => <option key={env} value={env}>{env}</option>)}
      </select>

      <button
        type="button"
        className="chip"
        disabled={!hasFilters}
        onClick={resetFilters}
      >
        {state.filters.entryId ? 'Show All Entries' : 'Reset'}
      </button>
    </ScrollStrip>

    <div className="qh-body">
      <ResizableSplit
        className="qh-split"
        storageKey="varia.queryHistory.listWidth"
        side="left"
        label="Resize history list"
        defaultWidth={380}
        minWidth={280}
        maxWidth={620}
        minOtherWidth={460}
        rail={
          <div className="qh-list-pane" ref={listPaneRef} role="listbox" aria-label="Query history entries">
            {state.error ? (
              <EmptyState icon="error" title="Could not load query history" detail={state.error} actions={[{ label: 'Retry', run: () => void queryHistory.refresh() }]} />
            ) : groups.length === 0 && state.loading ? (
              <div className="qh-loading" role="status">Loading query history…</div>
            ) : groups.length === 0 ? (
              <EmptyState
                icon="history"
                title={hasFilters ? 'No matching history entries' : state.recordingEnabled ? 'No queries recorded yet' : 'Query history recording is paused'}
                detail={hasFilters
                  ? 'Adjust your search text or active filters to see more queries.'
                  : state.recordingEnabled
                    ? 'Executed SQL Server and BigQuery queries appear here automatically.'
                    : 'Resume recording to capture future executions.'}
                actions={hasFilters
                  ? [{ label: 'Reset filters', primary: true, run: resetFilters }]
                  : !state.recordingEnabled
                    ? [{ label: 'Resume Recording', primary: true, run: resumeRecordingFromEmpty }]
                    : []}
              />
            ) : (
              <>
                {groups.map(group => (
                  <div className="qh-group" key={group.label}>
                    <div className="qh-group-heading">{group.label}</div>
                    {group.entries.map(entry => (
                      <HistoryRow
                        key={entry.id}
                        entry={entry}
                        selected={entry.id === state.selectedId}
                        roving={entry.id === rovingTargetId}
                        onSelect={handleSelectEntry}
                        onOpen={handleOpenEntry}
                        onKeyDown={handleOptionKeyDown}
                        onTogglePin={handleTogglePin}
                        onDelete={handleDeleteEntry}
                      />
                    ))}
                  </div>
                ))}
                {remainingCount > 0 && (
                  <div className="qh-load-more">
                    <button
                      type="button"
                      className="ui-button"
                      data-control-variant="secondary"
                      disabled={state.loadingMore}
                      onClick={() => void queryHistory.loadMore()}
                    >
                      {state.loadingMore ? 'Loading…' : `Load More (${remainingCount.toLocaleString()} remaining)`}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        }
      >
        <div className="qh-detail-pane">
          {!selectedEntry ? (
            <EmptyState icon="file-code" title="No history entry selected" detail="Choose an executed query on the left to inspect, open, insert, copy, or diff its SQL." />
          ) : (
            <>
              <ScrollStrip className="qh-detail-toolbar" label="Query History actions">
                <button type="button" className="ui-button primary" onClick={() => void queryHistory.openInNewTab(selectedEntry.id)}>
                  <Icon name="new-file" />
                  <span>Open in New Tab</span>
                </button>
                <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => void queryHistory.insertAtCaret(selectedEntry.id)}>
                  <Icon name="insert" />
                  <span>Insert at Caret</span>
                </button>
                <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => void queryHistory.copySql(selectedEntry.id)}>
                  <Icon name="copy" />
                  <span>Copy SQL</span>
                </button>
                <button
                  type="button"
                  className="ui-button"
                  data-control-variant="secondary"
                  aria-pressed={state.diffMode}
                  disabled={!activeSqlDoc}
                  title={activeSqlDoc ? `Compare against ${activeSqlDoc.name}` : 'Open a SQL query tab to diff against'}
                  onClick={() => queryHistory.setDiffMode(!state.diffMode)}
                >
                  <Icon name="git-compare" />
                  <span>Diff with Active Tab</span>
                </button>
                <button
                  type="button"
                  className="ui-button"
                  data-control-variant="secondary"
                  aria-pressed={selectedEntry.pinned}
                  onClick={() => void queryHistory.togglePin(selectedEntry.id)}
                >
                  <Icon name={selectedEntry.pinned ? 'pinned' : 'pin'} />
                  <span>{selectedEntry.pinned ? 'Unpin' : 'Pin'}</span>
                </button>
                <button
                  type="button"
                  className="ui-button"
                  data-control-variant="secondary"
                  onClick={() => void handleDeleteEntry(selectedEntry.id)}
                >
                  <Icon name="trash" />
                  <span>Delete</span>
                </button>
              </ScrollStrip>

              <ScrollStrip className="qh-detail-meta" label="Query History details" role="group">
                <span className="qh-detail-target">
                  <strong title={selectedEntry.server}>{selectedEntry.server}</strong>
                  {selectedEntry.database && <> · <span title={selectedEntry.database}>{selectedEntry.database}</span></>}
                  {selectedEntry.finalDatabase && <> · Ended in <span title={selectedEntry.finalDatabase}>{selectedEntry.finalDatabase}</span></>}
                </span>
                <span>{selectedEntry.dialect === 'bigquery' ? 'BigQuery (GoogleSQL)' : 'SQL Server (T-SQL)'}</span>
                <span>{formatDateClock(selectedEntry.executedAt)}</span>
                <span>{formatDuration(selectedEntry.durationMs)}</span>
                <span>
                  {selectedEntry.rowCount !== undefined
                    ? `${selectedEntry.rowCount.toLocaleString()} ${selectedEntry.rowCount === 1 ? 'row' : 'rows'}`
                    : selectedEntry.bytesProcessed !== undefined
                      ? `${formatBytes(selectedEntry.bytesProcessed)} processed`
                      : '—'}
                </span>
                <span>{selectedEntry.charCount.toLocaleString()} chars</span>
                <span
                  className="status-pill"
                  data-tone={selectedEntry.redacted ? 'info' : 'neutral'}
                >
                  {selectedEntry.redacted ? 'Credentials redacted' : 'No redactions'}
                </span>
                {/* H2: Fixed zero-shift error chip inside metadata bar opening a floating StateChipPopover. */}
                <StateChipPopover
                  open={errorPopoverOpen && !!selectedEntry.errorSummary}
                  onOpenChange={open => setErrorPopoverOpen(open && !!selectedEntry.errorSummary)}
                  tone={selectedEntry.errorSummary ? 'error' : 'info'}
                  placement="below"
                  align="start"
                  autoFocusOnKeyboard
                  triggerClassName="qh-error-chip"
                  triggerDisabled={!selectedEntry.errorSummary}
                  triggerTitle={selectedEntry.errorSummary ?? 'No execution error'}
                  triggerContent={<><Icon name="error" /><span>Error details</span></>}
                  popoverClassName="qh-error-popover"
                  popoverAriaLabel="Execution error summary"
                >
                  <p className="qh-error-popover-text">{selectedEntry.errorSummary ?? ''}</p>
                  <div className="qh-clear-buttons">
                    <button
                      type="button"
                      className="ui-button"
                      data-control-variant="secondary"
                      onClick={() => {
                        if (selectedEntry.errorSummary) {
                          void window.varia?.writeClipboardText?.(selectedEntry.errorSummary).then(res => {
                            if (res?.ok) notifications.notify({ severity: 'info', message: 'Error summary copied.' })
                          })
                        }
                        setErrorPopoverOpen(false)
                      }}
                    >
                      Copy Error
                    </button>
                    <button
                      type="button"
                      className="ui-button"
                      data-control-variant="secondary"
                      onClick={() => setErrorPopoverOpen(false)}
                    >
                      Close
                    </button>
                  </div>
                </StateChipPopover>
              </ScrollStrip>

              <div className="qh-editor-slot">
                {state.selectedSqlError && !state.selectedSqlLoading ? (
                  <EmptyState icon="error" title="Could not read SQL" detail={state.selectedSqlError} />
                ) : state.diffMode && activeSqlDoc ? (
                  <SqlHistoryDiffPreview
                    original={state.selectedSql ?? ''}
                    modified={activeSqlDoc.text}
                    dialect={selectedEntry.dialect}
                    activeTabName={activeSqlDoc.name}
                    sideBySide={diffSideBySide}
                    onSideBySideChange={setDiffSideBySide}
                  />
                ) : (
                  <ReadOnlySqlPreview
                    sql={state.selectedSql ?? ''}
                    dialect={selectedEntry.dialect}
                    ariaLabel="Query history SQL preview"
                  />
                )}
                {state.selectedSqlLoading && (
                  <div
                    className="qh-loading"
                    role="status"
                    aria-live="polite"
                    style={{ position: 'absolute', inset: 0, zIndex: 1, background: 'var(--varia-editor-background)', opacity: 0.9 }}
                  >
                    Decrypting SQL…
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </ResizableSplit>
    </div>
  </section>
}
