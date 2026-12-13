import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { editor } from 'monaco-editor'
import { onUnexpectedError } from '../core/errors'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import SubDialog from '../dialogs/SubDialog'
import { queryLanguages } from '../documents'
import EnvironmentTag from '../EnvironmentTag'
import { editorFontFamily } from '../fonts'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import InlineError from '../kit/InlineError'
import StatusPill from '../kit/StatusPill'
import { settingsDocumentOptions } from '../services/documents'
import type { DiffCostConfirmation, DiffSideState, ObjectDiffView } from './ObjectDiffService'

interface DiffSummary {
  readonly identical: boolean
  readonly added: number
  readonly removed: number
}

function summarizeLineChanges(changes: readonly editor.ILineChange[] | null): DiffSummary | undefined {
  if (!changes) return undefined
  let added = 0
  let removed = 0
  for (const change of changes) {
    if (change.originalEndLineNumber > 0) {
      removed += change.originalEndLineNumber - change.originalStartLineNumber + 1
    }
    if (change.modifiedEndLineNumber > 0) {
      added += change.modifiedEndLineNumber - change.modifiedStartLineNumber + 1
    }
  }
  return { identical: added === 0 && removed === 0, added, removed }
}

function SideMetadataHeader({ side, roleLabel }: { readonly side: DiffSideState; readonly roleLabel: 'Left' | 'Right' }) {
  const { target } = side
  return (
    <div className="object-diff-side-header" data-diff-side={roleLabel.toLowerCase()}>
      <div className="object-diff-side-top">
        <span className="object-diff-side-role">{roleLabel}</span>
        <span className="object-diff-side-server" title={target.serverLabel}>{target.serverLabel}</span>
        <EnvironmentTag environment={target.environment} place="query" about={target.serverLabel} />
        {target.database && <span className="object-diff-side-db" title={target.database}>{target.database}</span>}
        {side.source === 'bigQueryProperties' && (
          <StatusPill
            size="small"
            tone="neutral"
            label="Free metadata"
            title="Definition loaded via BigQuery metadata API (0 bytes billed)"
          />
        )}
        {side.truncated && (
          <StatusPill
            size="small"
            tone="warning"
            label="Truncated"
            title="Definition exceeded BigQuery metadata character limit and was truncated"
          />
        )}
        {side.status === 'notFound' && (
          <StatusPill
            size="small"
            tone="warning"
            label="Not found"
            title={side.error ?? 'Object does not exist on this target'}
          />
        )}
        {side.status === 'error' && (
          <StatusPill
            size="small"
            tone="critical"
            label="Error"
            title={side.error ?? 'Failed to script object'}
          />
        )}
      </div>
      <div className="object-diff-side-object" title={target.displayName}>{target.displayName}</div>
    </div>
  )
}

function CostConfirmationDetails({ confirmation }: { readonly confirmation: DiffCostConfirmation }) {
  return (
    <div className="object-diff-cost-details">
      <p className="object-diff-cost-lead">
        Scripting BigQuery table DDL runs a billed <code>INFORMATION_SCHEMA</code> query. Confirm before executing:
      </p>
      <ul className="object-diff-cost-list">
        {confirmation.items.map(item => (
          <li key={`${item.side}:${item.target.connectionId}:${item.target.displayName}`} className="object-diff-cost-item">
            <span className="object-diff-cost-target">
              <strong>{item.side === 'left' ? 'Left' : 'Right'}:</strong> {item.target.serverLabel} · {item.target.displayName}
            </span>
            <span className="object-diff-cost-bytes">
              {item.estimateText}
              {item.costText ? ` (${item.costText})` : ''}
              {item.incomplete ? ' · estimate may be incomplete' : ''}
            </span>
          </li>
        ))}
      </ul>
      <p className="object-diff-cost-note">
        Total estimated scan: <strong>{confirmation.totalBytesText}</strong>
        {confirmation.totalCostText ? ` (${confirmation.totalCostText})` : ''}
        {confirmation.hasUnknownEstimate ? ' — at least one target had no dry-run byte estimate' : ''}. BigQuery views, materialized views, and routines use free metadata reads and are never billed.
      </p>
    </div>
  )
}

function MonacoDiffViewport({ view, onDiffSummary }: { readonly view: ObjectDiffView; readonly onDiffSummary: (summary: DiffSummary | undefined) => void }) {
  const workbench = useWorkbench()
  const slotRef = useRef<HTMLDivElement>(null)
  const diffRef = useRef<editor.IStandaloneDiffEditor | undefined>(undefined)
  const modelsRef = useRef<{ readonly original: editor.ITextModel; readonly modified: editor.ITextModel } | undefined>(undefined)
  const onDiffSummaryRef = useRef(onDiffSummary)
  onDiffSummaryRef.current = onDiffSummary
  const leftLang = queryLanguages[view.left.target.provider]
  const rightLang = queryLanguages[view.right.target.provider]

  const disposeModels = () => {
    const current = modelsRef.current
    if (!current) return
    modelsRef.current = undefined
    try { diffRef.current?.setModel(null) } catch (error) { onUnexpectedError(error) }
    try { if (!current.original.isDisposed()) current.original.dispose() } catch (error) { onUnexpectedError(error) }
    try { if (!current.modified.isDisposed()) current.modified.dispose() } catch (error) { onUnexpectedError(error) }
  }

  useLayoutEffect(() => {
    const slot = slotRef.current
    if (!slot || !workbench.monaco) return
    const host = slot.ownerDocument.createElement('div')
    host.className = 'object-diff-monaco-host'
    slot.append(host)

    const initialOptions = workbench.editorOptions.monacoOptions()
    const diffEditor = workbench.monaco.editor.createDiffEditor(host, {
      ...initialOptions,
      theme: 'varia',
      fontFamily: editorFontFamily,
      automaticLayout: true,
      readOnly: true,
      originalEditable: false,
      contextmenu: false,
      selectionClipboard: false,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      renderSideBySide: view.sideBySide,
      ignoreTrimWhitespace: view.ignoreWhitespace,
      renderIndicators: true,
      enableSplitViewResizing: true,
      ariaLabel: `Schema diff: ${view.left.target.displayName} vs ${view.right.target.displayName}`
    })
    diffRef.current = diffEditor

    const diffListener = diffEditor.onDidUpdateDiff?.(() => {
      onDiffSummaryRef.current(summarizeLineChanges(diffEditor.getLineChanges?.() ?? null))
    })

    const unsubOptions = workbench.editorOptions.subscribe(() => {
      const next = workbench.editorOptions.monacoOptions()
      diffEditor.updateOptions({
        ...next,
        readOnly: true,
        originalEditable: false,
        contextmenu: false,
        selectionClipboard: false,
        minimap: { enabled: false },
        scrollBeyondLastLine: false
      })
    })

    return () => {
      diffListener?.dispose()
      unsubOptions()
      disposeModels()
      diffRef.current = undefined
      try { diffEditor.dispose() } catch (error) { onUnexpectedError(error) }
      host.remove()
    }
  }, [workbench])

  useLayoutEffect(() => {
    const diffEditor = diffRef.current
    if (!diffEditor || !workbench.monaco) return
    const modelOptions = settingsDocumentOptions(() => workbench.settings.getSnapshot().values).modelOptions()
    const stamp = crypto.randomUUID()
    let original: editor.ITextModel | undefined
    let modified: editor.ITextModel | undefined
    const previous = modelsRef.current
    let attached = false
    try {
      original = workbench.monaco.editor.createModel(view.left.text, leftLang, workbench.monaco.Uri.parse(`varia-diff://left/${stamp}`))
      modified = workbench.monaco.editor.createModel(view.right.text, rightLang, workbench.monaco.Uri.parse(`varia-diff://right/${stamp}`))
      original.updateOptions(modelOptions)
      modified.updateOptions(modelOptions)
      diffEditor.setModel({ original, modified })
      modelsRef.current = { original, modified }
      attached = true
      const changes = diffEditor.getLineChanges?.() ?? null
      if (changes) onDiffSummaryRef.current(summarizeLineChanges(changes))
    } catch (error) {
      if (!attached) {
        try { original?.dispose() } catch { /* ignore cleanup error */ }
        try { modified?.dispose() } catch { /* ignore cleanup error */ }
      }
      onUnexpectedError(error)
    }
    if (attached && previous) {
      try { if (!previous.original.isDisposed()) previous.original.dispose() } catch (error) { onUnexpectedError(error) }
      try { if (!previous.modified.isDisposed()) previous.modified.dispose() } catch (error) { onUnexpectedError(error) }
    }
  }, [workbench, view.left.text, view.right.text, leftLang, rightLang, view.version])

  useEffect(() => {
    diffRef.current?.updateOptions({
      renderSideBySide: view.sideBySide,
      ignoreTrimWhitespace: view.ignoreWhitespace,
      ariaLabel: `Schema diff: ${view.left.target.displayName} vs ${view.right.target.displayName}`
    })
  }, [view.sideBySide, view.ignoreWhitespace, view.left.target.displayName, view.right.target.displayName])

  useEffect(() => {
    const unsubscribe = workbench.settings?.subscribe?.(() => {
      const current = modelsRef.current
      if (!current) return
      const modelOptions = settingsDocumentOptions(() => workbench.settings.getSnapshot().values).modelOptions()
      if (!current.original.isDisposed()) current.original.updateOptions(modelOptions)
      if (!current.modified.isDisposed()) current.modified.updateOptions(modelOptions)
    })
    return () => { unsubscribe?.() }
  }, [workbench])

  return <div className="object-diff-editor-slot" ref={slotRef} />
}

/**
 * In-workbench Object / Schema Diff document (QOL-14).
 * Zero-shift layout: fixed-height toolbar and metadata header strip above the Monaco Diff Editor viewport.
 */
export default function ObjectDiffDocument({ documentId }: { readonly documentId: string }) {
  const { objectDiff } = useWorkbench()
  const view = useServiceSelector(objectDiff, snapshot => snapshot.views[documentId])
  const costDescId = useId()
  const cancelInitialRef = useRef<HTMLButtonElement>(null)
  const [summary, setSummary] = useState<DiffSummary | undefined>(undefined)

  useEffect(() => {
    if (view?.status !== 'ready') setSummary(undefined)
  }, [view?.status])

  useEffect(() => {
    if (view?.costConfirmation?.mode === 'initial') {
      cancelInitialRef.current?.focus()
    }
  }, [view?.costConfirmation?.mode])

  if (!view) {
    return (
      <div className="object-diff-document" data-object-diff={documentId}>
        <EmptyState icon="git-compare" title="Comparison unavailable" detail="This object comparison is no longer open." />
      </div>
    )
  }

  const busy = view.status === 'loading' || view.refreshing
  const hasDiff = view.status === 'ready'
  const canOpenLeft = hasDiff && !!view.left.text
  const canOpenRight = hasDiff && !!view.right.text

  return (
    <div className="object-diff-document" data-object-diff={documentId}>
      <div className="object-diff-toolbar" role="toolbar" aria-label="Object diff actions">
        <div className="object-diff-toolbar-status">
          {busy && <StatusPill size="small" tone="running" label={view.refreshing ? 'Refreshing…' : 'Loading…'} />}
          {!busy && view.status === 'confirming' && <StatusPill size="small" tone="warning" label="Cost confirmation required" />}
          {!busy && view.status === 'cancelled' && <StatusPill size="small" tone="neutral" label="Cancelled" />}
          {!busy && view.status === 'error' && <StatusPill size="small" tone="critical" label="Failed" />}
          {!busy && summary && (
            summary.identical
              ? <StatusPill size="small" tone="success" label="Identical" />
              : <StatusPill size="small" tone="info" label={`+${summary.added} −${summary.removed}`} title={`${summary.added} added, ${summary.removed} removed`} />
          )}
        </div>
        <div className="object-diff-toolbar-actions">
          <button
            type="button"
            className="object-diff-btn"
            disabled={busy}
            onClick={() => objectDiff.swapSides(documentId)}
            title="Swap left and right sides"
            aria-label="Swap Sides"
          >
            <Icon name="arrow-swap" />
            <span>Swap Sides</span>
          </button>
          <button
            type="button"
            className="object-diff-btn"
            disabled={!canOpenLeft}
            onClick={() => objectDiff.openInQuery(documentId, 'left')}
            title="Open left object DDL in a new query tab"
            aria-label="Open Left in Query"
          >
            <Icon name="file-code" />
            <span>Open Left in Query</span>
          </button>
          <button
            type="button"
            className="object-diff-btn"
            disabled={!canOpenRight}
            onClick={() => objectDiff.openInQuery(documentId, 'right')}
            title="Open right object DDL in a new query tab"
            aria-label="Open Right in Query"
          >
            <Icon name="file-code" />
            <span>Open Right in Query</span>
          </button>
          <span className="object-diff-sep" aria-hidden="true" />
          <button
            type="button"
            className={view.ignoreWhitespace ? 'object-diff-btn object-diff-btn-active' : 'object-diff-btn'}
            aria-pressed={view.ignoreWhitespace}
            onClick={() => objectDiff.toggleIgnoreWhitespace(documentId)}
            title="Ignore leading and trailing whitespace differences"
            aria-label="Ignore Whitespace"
          >
            <Icon name="whitespace" />
            <span>Ignore Whitespace</span>
          </button>
          <button
            type="button"
            className="object-diff-btn"
            aria-pressed={!view.sideBySide}
            onClick={() => objectDiff.toggleSideBySide(documentId)}
            title={view.sideBySide ? 'Switch to inline diff view' : 'Switch to side-by-side diff view'}
            aria-label={view.sideBySide ? 'Inline View' : 'Side-by-Side View'}
          >
            <Icon name={view.sideBySide ? 'list-flat' : 'split-horizontal'} />
            <span>{view.sideBySide ? 'Inline' : 'Side-by-Side'}</span>
          </button>
          <span className="object-diff-sep" aria-hidden="true" />
          <button
            type="button"
            className="object-diff-btn"
            disabled={busy}
            onClick={() => void objectDiff.refresh(documentId)}
            title="Re-script both objects and refresh diff"
            aria-label="Refresh"
          >
            <Icon name="refresh" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            className="object-diff-btn"
            disabled={!hasDiff}
            onClick={() => void objectDiff.copyDiff(documentId)}
            title="Copy unified diff to clipboard"
            aria-label="Copy Diff"
          >
            <Icon name="copy" />
            <span>Copy Diff</span>
          </button>
        </div>
      </div>

      <div className="object-diff-headers">
        <SideMetadataHeader side={view.left} roleLabel="Left" />
        <SideMetadataHeader side={view.right} roleLabel="Right" />
      </div>

      <div className="object-diff-body">
        {view.status === 'loading' && (
          <div className="object-diff-empty">
            <EmptyState icon="loading" title="Scripting objects…" detail="Fetching definitions from both targets." />
          </div>
        )}

        {view.status === 'confirming' && view.costConfirmation?.mode === 'initial' && (
          <div className="object-diff-empty">
            <div className="object-diff-cost-card" role="region" aria-label="BigQuery DDL cost confirmation">
              <div className="object-diff-cost-heading">
                <Icon name="warning" />
                <h3>Confirm Billed BigQuery Table DDL Query</h3>
              </div>
              <CostConfirmationDetails confirmation={view.costConfirmation} />
              <div className="object-diff-cost-actions">
                <button
                  type="button"
                  className="primary"
                  onClick={() => void objectDiff.confirmBilledDdl(documentId)}
                >
                  Fetch Billed DDL
                </button>
                <button
                  type="button"
                  ref={cancelInitialRef}
                  onClick={() => objectDiff.cancelBilledDdl(documentId)}
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}

        {view.status === 'cancelled' && (
          <div className="object-diff-empty">
            <EmptyState
              icon="git-compare"
              title="BigQuery DDL query cancelled"
              detail="No billed BigQuery queries were executed. You can retry when ready."
              actions={[{ label: 'Fetch Billed DDL…', primary: true, run: () => void objectDiff.refresh(documentId) }]}
            />
          </div>
        )}

        {view.status === 'error' && (
          <div className="object-diff-empty">
            <InlineError
              message={view.error ?? 'Failed to fetch object definitions.'}
              actions={[{ label: 'Retry', run: () => void objectDiff.refresh(documentId) }]}
            />
          </div>
        )}

        {hasDiff && <MonacoDiffViewport view={view} onDiffSummary={setSummary} />}
      </div>

      {view.costConfirmation?.mode === 'refresh' && (
        <SubDialog
          title="Confirm Billed BigQuery Table DDL Query"
          okLabel="Fetch Billed DDL"
          cancelLabel="Cancel"
          alert
          describedBy={costDescId}
          onOk={() => void objectDiff.confirmBilledDdl(documentId)}
          onCancel={() => objectDiff.cancelBilledDdl(documentId)}
        >
          <div id={costDescId}>
            <CostConfirmationDetails confirmation={view.costConfirmation} />
          </div>
        </SubDialog>
      )}
    </div>
  )
}
