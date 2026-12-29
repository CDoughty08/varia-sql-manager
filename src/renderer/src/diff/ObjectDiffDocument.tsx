import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { editor } from 'monaco-editor'
import { onUnexpectedError } from '../core/errors'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { queryLanguages } from '../documents'
import EnvironmentTag from '../EnvironmentTag'
import { editorFontFamily } from '../fonts'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import InlineError from '../kit/InlineError'
import ScrollStrip from '../kit/ScrollStrip'
import StatusPill from '../kit/StatusPill'
import { settingsDocumentOptions } from '../services/documents'
import { markWhenItFits, ownDiffEditor, updateDiffLayout } from './own-diff-editor'
import type { DiffSideState, ObjectDiffView } from './ObjectDiffService'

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
        {side.stale && (
          <StatusPill
            size="small"
            tone="warning"
            label="Stale"
            title={side.error ? `Refresh failed — showing previous definition: ${side.error}` : 'Refresh failed — showing previous definition'}
          />
        )}
        {side.warnings && side.warnings.length > 0 && (
          <StatusPill
            size="small"
            tone="warning"
            label={side.warnings.length === 1 ? 'Warning' : `${side.warnings.length} warnings`}
            title={side.warnings.join('\n')}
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

function MonacoDiffViewport({ view, onDiffSummary, onSplit }: {
  readonly view: ObjectDiffView
  readonly onDiffSummary: (summary: DiffSummary | undefined) => void
  /** The left editor's width whenever it changes, and undefined once there is no editor. */
  readonly onSplit: (left: number | undefined) => void
}) {
  const workbench = useWorkbench()
  const slotRef = useRef<HTMLDivElement>(null)
  const diffRef = useRef<editor.IStandaloneDiffEditor | undefined>(undefined)
  const modelsRef = useRef<ReturnType<typeof ownDiffEditor> | undefined>(undefined)
  const langsRef = useRef<{ left: string; right: string } | undefined>(undefined)
  const onDiffSummaryRef = useRef(onDiffSummary)
  onDiffSummaryRef.current = onDiffSummary
  const onSplitRef = useRef(onSplit)
  onSplitRef.current = onSplit
  const leftLang = queryLanguages[view.left.target.provider]
  const rightLang = queryLanguages[view.right.target.provider]
  const latestRef = useRef({
    leftText: view.left.text,
    rightText: view.right.text,
    leftLang,
    rightLang,
    sideBySide: view.sideBySide,
    ignoreWhitespace: view.ignoreWhitespace,
    ariaLabel: `Schema diff: ${view.left.target.displayName} vs ${view.right.target.displayName}`
  })
  latestRef.current = {
    leftText: view.left.text,
    rightText: view.right.text,
    leftLang,
    rightLang,
    sideBySide: view.sideBySide,
    ignoreWhitespace: view.ignoreWhitespace,
    ariaLabel: `Schema diff: ${view.left.target.displayName} vs ${view.right.target.displayName}`
  }

  useLayoutEffect(() => {
    const slot = slotRef.current
    const monaco = workbench.monaco
    if (!slot || !monaco) return
    let disposed = false
    const host = slot.ownerDocument.createElement('div')
    host.className = 'object-diff-monaco-host'
    slot.append(host)

    const snapshot = latestRef.current
    const initialOptions = workbench.editorOptions.monacoOptions()
    const modelOptions = settingsDocumentOptions(() => workbench.settings.getSnapshot().values).modelOptions()
    const stamp = crypto.randomUUID()
    const diffEditor = monaco.editor.createDiffEditor(host, {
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
      renderSideBySide: snapshot.sideBySide,
      // The switch and the headers say which view shows, so a narrow pane keeps the one chosen rather than going inline by itself.
      useInlineViewWhenSpaceIsLimited: false,
      ignoreTrimWhitespace: snapshot.ignoreWhitespace,
      renderIndicators: true,
      enableSplitViewResizing: true,
      ariaLabel: snapshot.ariaLabel
    })
    let models: ReturnType<typeof ownDiffEditor>
    try {
      models = ownDiffEditor(
        diffEditor,
        () => monaco.editor.createModel(snapshot.leftText, snapshot.leftLang, monaco.Uri.parse(`varia-diff://left/${stamp}`)),
        () => monaco.editor.createModel(snapshot.rightText, snapshot.rightLang, monaco.Uri.parse(`varia-diff://right/${stamp}`)),
        modelOptions
      )
    } catch (error) {
      host.remove()
      onUnexpectedError(error)
      return
    }
    modelsRef.current = models
    langsRef.current = { left: snapshot.leftLang, right: snapshot.rightLang }
    diffRef.current = diffEditor

    const updateSummary = () => {
      if (disposed) return
      try {
        onDiffSummaryRef.current(summarizeLineChanges(diffEditor.getLineChanges?.() ?? null))
      } catch (error) {
        onUnexpectedError(error)
      }
    }
    const diffListener = diffEditor.onDidUpdateDiff?.(updateSummary)

    // The headers follow the divider without a render.
    const original = diffEditor.getOriginalEditor()
    const followSplit = () => { onSplitRef.current(original.getLayoutInfo().width) }
    const splitListener = original.onDidLayoutChange(followSplit)
    followSplit()
    const overview = markWhenItFits(diffEditor, host)

    const unsubOptions = workbench.editorOptions.subscribe(() => {
      if (disposed) return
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

    updateSummary()

    return () => {
      disposed = true
      diffListener?.dispose()
      splitListener.dispose()
      overview.dispose()
      onSplitRef.current(undefined)
      unsubOptions()
      modelsRef.current = undefined
      langsRef.current = undefined
      diffRef.current = undefined
      models.dispose()
      host.remove()
    }
  }, [workbench])

  useLayoutEffect(() => {
    const current = modelsRef.current
    if (!current || !workbench.monaco) return
    try {
      current.replaceContents(view.left.text, view.right.text)
      const prevLangs = langsRef.current
      if (workbench.monaco.editor.setModelLanguage) {
        if (!current.original.isDisposed() && prevLangs?.left !== leftLang) {
          workbench.monaco.editor.setModelLanguage(current.original, leftLang)
        }
        if (!current.modified.isDisposed() && prevLangs?.right !== rightLang) {
          workbench.monaco.editor.setModelLanguage(current.modified, rightLang)
        }
      }
      langsRef.current = { left: leftLang, right: rightLang }
    } catch (error) {
      onUnexpectedError(error)
    }
  }, [workbench, view.left.text, view.right.text, leftLang, rightLang, view.version])

  useEffect(() => {
    if (diffRef.current) updateDiffLayout(diffRef.current, view.sideBySide, {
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
  const [summary, setSummary] = useState<DiffSummary | undefined>(undefined)
  const headersRef = useRef<HTMLDivElement>(null)
  const followSplit = useCallback((left: number | undefined) => {
    if (left) headersRef.current?.style.setProperty('--object-diff-left', `${left}px`)
    else headersRef.current?.style.removeProperty('--object-diff-left')
  }, [])

  useEffect(() => {
    if (view?.status !== 'ready') setSummary(undefined)
  }, [view?.status])

  if (!view) {
    return (
      <div className="object-diff-document" data-object-diff={documentId}>
        <EmptyState icon="git-compare" title="Comparison unavailable" detail="This object comparison is no longer open." />
      </div>
    )
  }

  const busy = view.status === 'loading' || view.refreshing
  const hasDiff = view.status === 'ready'
  const hasErrorSide = view.left.status === 'error' || view.right.status === 'error'
  const canOpenLeft = hasDiff && !!view.left.text
  const canOpenRight = hasDiff && !!view.right.text
  const canCopyDiff = hasDiff && !hasErrorSide

  return (
    <div className="object-diff-document" data-object-diff={documentId}>
      <ScrollStrip className="object-diff-toolbar" label="Object diff actions">
        <div className="object-diff-toolbar-status">
          {busy && <StatusPill size="small" tone="running" label={view.refreshing ? 'Refreshing…' : 'Loading…'} />}
          {!busy && view.status === 'cancelled' && <StatusPill size="small" tone="neutral" label="Canceled" />}
          {!busy && view.status === 'error' && <StatusPill size="small" tone="critical" label="Failed" />}
          {!busy && !hasErrorSide && summary && (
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
            <span className="object-diff-wide">Swap Sides</span>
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
            <span><span className="object-diff-wide">Open </span>Left<span className="object-diff-wide"> in Query</span></span>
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
            <span><span className="object-diff-wide">Open </span>Right<span className="object-diff-wide"> in Query</span></span>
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
            <span className="object-diff-wide">Ignore Whitespace</span>
          </button>
          <button
            type="button"
            className={view.sideBySide ? 'object-diff-btn' : 'object-diff-btn object-diff-btn-active'}
            aria-pressed={!view.sideBySide}
            onClick={() => objectDiff.toggleSideBySide(documentId)}
            title="Show both sides in one column instead of side by side"
            aria-label="Inline"
          >
            <Icon name="list-flat" />
            <span className="object-diff-wide">Inline</span>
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
            <span className="object-diff-wide">Refresh</span>
          </button>
          <button
            type="button"
            className="object-diff-btn"
            disabled={!canCopyDiff}
            onClick={() => void objectDiff.copyDiff(documentId)}
            title={hasErrorSide ? 'Cannot copy diff while one side failed to load' : 'Copy unified diff to clipboard'}
            aria-label="Copy Diff"
          >
            <Icon name="copy" />
            <span className="object-diff-wide">Copy Diff</span>
          </button>
        </div>
      </ScrollStrip>

      <div className="object-diff-headers" data-layout={view.sideBySide ? 'split' : 'inline'} ref={headersRef}>
        <SideMetadataHeader side={view.left} roleLabel="Left" />
        <SideMetadataHeader side={view.right} roleLabel="Right" />
      </div>

      <div className="object-diff-body">
        {view.status === 'loading' && (
          <div className="object-diff-empty">
            <EmptyState icon="loading" title="Scripting objects…" detail="Fetching definitions from both targets." />
          </div>
        )}

        {view.status === 'cancelled' && (
          <div className="object-diff-empty">
            <EmptyState
              icon="git-compare"
              title="Canceled — no bytes billed"
              detail="No billed BigQuery queries were executed. You can retry when ready."
              actions={[{ label: 'Retry', primary: true, run: () => void objectDiff.refresh(documentId) }]}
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

        {hasDiff && <MonacoDiffViewport view={view} onDiffSummary={setSummary} onSplit={followSplit} />}
      </div>
    </div>
  )
}
