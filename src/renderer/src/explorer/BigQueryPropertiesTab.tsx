import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent, type ReactNode, type Ref
} from 'react'
import { formatBytes } from '../../../shared/bigquery/cost'
import { bigQueryMaxDefinition, type BigQueryLabel, type BigQueryProperties } from '../../../shared/bigquery/objects'
import { maxClipboardText } from '../../../shared/contracts'
import { displayText, insertTextFor, type ObjectRef } from '../../../shared/explorer/refs'
import { onUnexpectedError } from '../core/errors'
import type { CommandArgs } from '../core/types'
import { requestFrame } from '../core/windows'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { createQueryEditor, type QueryEditorInstance } from '../editor/create-editor'
import { LocalGrid, type LocalGridPreset } from '../grid/LocalGrid'
import ResultsStack from '../grid/ResultsStack'
import Icon from '../Icon'
import CapabilityChips from '../kit/CapabilityChips'
import type { HeaderVerb, Verb } from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import FactGrid from '../kit/FactGrid'
import InlineError from '../kit/InlineError'
import ObjectInspectorFrame, { ObjectInspectorFrameView, type InspectorTab } from '../kit/ObjectInspectorFrame'
import type { InspectorSurface } from '../kit/object-inspector'
import RatioBar from '../kit/RatioBar'
import Skeleton from '../kit/Skeleton'
import StateChipPopover from '../kit/StateChipPopover'
import StatusPill from '../kit/StatusPill'
import SearchField from '../kit/SearchField'
import { googleSqlLanguageId } from '../languages/googlesql'
import type { ExplorerMenuNode } from '../menus/targets'
import type { GridViewState } from '../results/ResultsService'
import { formatCount, plural } from '../results/status'
import { isLiveConnection } from '../services/connection-availability'
import type { LiveConnection } from '../services/connections'
import { settingsDocumentOptions } from '../services/documents'
import {
  allStructPaths, awaitedBigQueryKpis, bigQueryCapabilities, bigQueryHeaderPills, bigQueryKpis, bigQueryLifecycleFacts,
  bigQueryOverviewFacts, bigQueryShowCreateLabel, bigQueryStorageFacts, bigQueryVitalsStorageFacts, countSchemaStats, flatColumnsToLocalTable,
  flattenSchemaRows, formatBigQuerySubtitle, hasColumnsTab, hasDefinitionTab, hasParametersTab, isBigQueryTabAvailable,
  routineArgumentsToLocalTable, schemaRowsToLocalTable, storageRatioSegments, storageLeads, supportsPreviewTab,
  type BigQueryPropertiesTabId
} from './bigquery-properties-format'
import { bigQueryPreviewReadFailure, type BigQueryPropertiesView } from './BigQueryPropertiesService'
import { selectionContextOf } from './ExplorerService'
import { editorIdAttribute, peekEditorAttribute, peekEditorContextKey } from './peek-editor'

const copiedResetMs = 1500

const readOnlyGoogleSqlUse = (inEditorPane: boolean) => ({
  readOnly: { message: 'BigQuery Properties is read-only. Open in New Query to edit or run this SQL.' },
  compact: true,
  ariaLabel: 'Definition SQL',
  contextKey: peekEditorContextKey,
  inEditorPane,
  widgetHostAttribute: peekEditorAttribute
} as const)

/** Read-only Monaco GoogleSQL editor mounted edge-to-edge inside a fill pane. */
function GoogleSqlReadOnlyEditor({ text, inEditorPane = true }: { readonly text: string; readonly inEditorPane?: boolean }) {
  const workbench = useWorkbench()
  const slotRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<{ readonly element: HTMLElement; readonly editor: QueryEditorInstance; readonly ownerDoc: Document; readonly inEditorPane: boolean } | undefined>(undefined)
  const modelRef = useRef<{ readonly text: string; readonly model: import('monaco-editor').editor.ITextModel } | undefined>(undefined)

  useLayoutEffect(() => {
    const slot = slotRef.current
    if (!slot || !workbench.monaco) return
    if (hostRef.current && (hostRef.current.ownerDoc !== slot.ownerDocument || hostRef.current.inEditorPane !== inEditorPane)) {
      hostRef.current.editor.dispose()
      hostRef.current.element.remove()
      hostRef.current = undefined
    }
    let host = hostRef.current
    if (!host) {
      const element = slot.ownerDocument.createElement('div')
      element.className = 'peek-editor-host'
      element.setAttribute(peekEditorAttribute, '')
      slot.append(element)
      try {
        const editor = createQueryEditor(workbench, element, readOnlyGoogleSqlUse(inEditorPane))
        element.setAttribute(editorIdAttribute, editor.instance.getId())
        host = hostRef.current = { element, editor, ownerDoc: slot.ownerDocument, inEditorPane }
      } catch (error) {
        element.remove()
        onUnexpectedError(error)
        return
      }
    } else if (host.element.parentElement !== slot) {
      slot.append(host.element)
    }

    if (modelRef.current && modelRef.current.text === text) {
      if (host.editor.instance.getModel() !== modelRef.current.model) {
        host.editor.instance.setModel(modelRef.current.model)
      }
      return
    }
    const previous = modelRef.current
    let model: import('monaco-editor').editor.ITextModel | undefined
    try {
      const id = crypto.randomUUID()
      const uri = workbench.monaco.Uri.parse(`varia-googlesql://bq-properties/${id}`)
      model = workbench.monaco.editor.createModel(text, googleSqlLanguageId, uri)
      model.updateOptions(settingsDocumentOptions(() => workbench.settings.getSnapshot().values).modelOptions())
      host.editor.instance.setModel(model)
      modelRef.current = { text, model }
      previous?.model.dispose()
    } catch (error) {
      model?.dispose()
      onUnexpectedError(error)
    }
  }, [text, workbench, inEditorPane])

  useEffect(() => {
    const unsubscribe = workbench.settings?.subscribe?.(() => {
      const model = modelRef.current?.model
      if (model && !model.isDisposed?.()) model.updateOptions(settingsDocumentOptions(() => workbench.settings.getSnapshot().values).modelOptions())
    })
    return () => { unsubscribe?.() }
  }, [workbench])

  useEffect(() => () => {
    const host = hostRef.current
    hostRef.current = undefined
    if (host) {
      host.editor.instance.setModel(null)
      host.editor.dispose()
      host.element.remove()
    }
    modelRef.current?.model.dispose()
    modelRef.current = undefined
  }, [])

  return <div ref={slotRef} className="peek-editor" data-bq-definition-editor="" />
}

function useCopyFeedback() {
  const [copiedId, setCopiedId] = useState<string | undefined>(undefined)
  const [announcement, setAnnouncement] = useState('')
  const seq = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => {
    seq.current++
    if (timer.current !== undefined) clearTimeout(timer.current)
  }, [])

  const copy = useCallback((id: string, label: string, text: string) => {
    const writer = typeof window !== 'undefined' ? window.varia?.writeClipboardText : undefined
    if (!writer || !text || text.length > maxClipboardText) return
    const token = ++seq.current
    let pending: Promise<{ ok: boolean }> | undefined
    try {
      pending = Promise.resolve(writer(text))
    } catch {
      return
    }
    void pending.then(result => {
      if (seq.current !== token || !result?.ok) return
      setCopiedId(id)
      setAnnouncement(token % 2 === 0 ? `Copied ${label}` : `Copied ${label}\u200B`)
      if (timer.current !== undefined) clearTimeout(timer.current)
      timer.current = setTimeout(() => {
        timer.current = undefined
        if (seq.current === token) setCopiedId(undefined)
      }, copiedResetMs)
    }, () => {})
  }, [])

  return { copiedId, announcement, copy }
}

export interface BigQueryInspectorController {
  readonly view: BigQueryPropertiesView
  readonly selectTab: (tab: BigQueryPropertiesTabId) => void
  /** `keepDdl` keeps a loaded CREATE statement unless the object changed since. */
  readonly refresh: (options?: { readonly keepDdl?: boolean }) => void
  readonly canLoadDdl: () => boolean
  readonly loadDdl: () => void
  readonly cancelDdl: () => void
  readonly reloadPreview: () => void
  readonly cancelPreview: () => void
  readonly onFollow?: (target: ObjectRef, label: string) => void
}

/** A read that failed over properties that were read before, as a chip in the header: the tabs and the page below keep their place. */
function RefreshFailedChip({ message, context, retry }: { readonly message: string; readonly context: string; readonly retry?: () => void }) {
  const [open, setOpen] = useState(false)
  return <StateChipPopover open={open} onOpenChange={setOpen} tone="warning" placement="below" triggerClassName="document-kept-chip" triggerTitle={message}
    popoverAriaLabel="Refresh failed" autoFocusOnKeyboard triggerContent={<><Icon name="warning" /><span>Refresh failed</span></>}>
    {dismiss => <InlineError role="status" message={message} context={context} actions={retry ? [{ label: 'Retry', run: () => { dismiss(); retry() } }] : []} />}
  </StateChipPopover>
}

/** A tab whose properties have not arrived, or could not be read. */
function AwaitedPane({ view }: { readonly view: BigQueryPropertiesView }) {
  return view.loading ? <Skeleton rows={6} label="Loading BigQuery properties" /> : <p className="bq-props-muted">Properties could not be loaded for this object.</p>
}

function OverviewPane({ view, onFollow }: { readonly view: BigQueryPropertiesView; readonly onFollow?: (target: ObjectRef, label: string) => void }) {
  const idBase = useId()
  const { value } = view
  if (!value) return <AwaitedPane view={view} />
  const hasStructured = value.fullName !== undefined || value.location !== undefined || value.createdUtc !== undefined
    || value.modifiedUtc !== undefined || value.storage !== undefined || value.layout !== undefined || value.schema !== undefined
    || value.labels !== undefined || value.definition !== undefined || value.description !== undefined
    || value.routine !== undefined || value.dataset !== undefined
  const overviewFacts = bigQueryOverviewFacts(view, value, onFollow)
  const capabilities = bigQueryCapabilities(view.kind, value, view.subtype)
  const legacyGroups = !hasStructured ? value.groups : []

  const identityId = `${idBase}-identity`
  const capabilitiesId = `${idBase}-capabilities`
  const descriptionId = `${idBase}-description`

  return <div className="bq-props-flow">
    <section aria-labelledby={identityId}>
      <h2 id={identityId} className="bq-props-subhead">Identity &amp; Lifecycle</h2>
      <FactGrid facts={overviewFacts} />
    </section>

    {capabilities.length > 0 && <section aria-labelledby={capabilitiesId}>
      <h2 id={capabilitiesId} className="bq-props-subhead">Capabilities &amp; Flags</h2>
      <CapabilityChips items={capabilities} label="Capabilities and flags" />
    </section>}

    {value.description && <section aria-labelledby={descriptionId}>
      <h2 id={descriptionId} className="bq-props-subhead">Description</h2>
      <p className="bq-props-description">{value.description}</p>
    </section>}

    {legacyGroups.map(group => <section key={group.title} aria-label={group.title}>
      <h2 className="bq-props-subhead">{group.title}</h2>
      <FactGrid facts={group.facts.map((fact, idx) => ({ id: `${group.title}-${idx}`, label: fact.label, value: fact.value }))} />
    </section>)}
  </div>
}

function DefinitionPane({ controller, connection, live, inEditorPane, beforeOpenQuery }: {
  readonly controller: BigQueryInspectorController
  readonly connection: LiveConnection | undefined
  readonly live: boolean
  readonly inEditorPane: boolean
  readonly beforeOpenQuery?: () => void
}) {
  const { documents } = useWorkbench()
  const { view } = controller
  const { copiedId, announcement, copy } = useCopyFeedback()
  const freeSql = view.value?.definition
  const ddl = view.ddl
  const sqlText = freeSql ?? (ddl?.status === 'ready' ? ddl.text : undefined)
  const truncated = freeSql !== undefined && !!(view.value?.definitionTruncated || view.value?.definitionCut)
  const canCopy = sqlText !== undefined && sqlText.length > 0 && sqlText.length <= maxClipboardText
  const canOpenQuery = sqlText !== undefined && sqlText.length > 0 && live

  const openInNewQuery = () => {
    if (!sqlText || !live) return
    beforeOpenQuery?.()
    const dataset = view.project === connection?.server && !view.dataset.startsWith('_') ? view.dataset : (connection?.database ?? '')
    documents.newQuery(sqlText, undefined, view.connectionId, dataset, false)
    requestFrame(() => documents.boundEditor?.focus())
  }

  const metadataPending = !view.value && view.loading
  const metadataFailed = !view.value && !!view.error
  const isRoutine = view.kind === 'bqRoutine'
  // Until the metadata says otherwise, a view's, materialized view's or routine's definition is expected free from it.
  const freeKind = isRoutine || view.kind === 'bqView' || view.kind === 'bqMaterializedView'
  const sourceLabel = freeSql !== undefined
    ? (isRoutine ? 'Free · routines.get' : 'Free · tables.get')
    : metadataPending
      ? 'Loading metadata…'
      : metadataFailed
        ? 'Metadata unavailable'
        : (isRoutine ? 'On-demand · INFORMATION_SCHEMA.ROUTINES' : 'On-demand · INFORMATION_SCHEMA.TABLES')
  const titleLabel = freeSql !== undefined || (!view.value && freeKind) ? 'GoogleSQL Definition' : 'GoogleSQL DDL'
  const emptyDetail = isRoutine
    ? "This routine has no stored body in routines.get. BigQuery bills INFORMATION_SCHEMA.ROUTINES to read a routine's CREATE statement (typically at the 10 MiB minimum). Varia runs a free dry-run estimate first and applies your cost prompts before running."
    : "BigQuery bills INFORMATION_SCHEMA.TABLES to read a table's CREATE statement (typically at the 10 MiB minimum). Varia runs a free dry-run estimate first and applies your cost prompts before running."

  return <>
    <div className="bq-props-fill-toolbar">
      <span className="bq-props-toolbar-title">{titleLabel}</span>
      <StatusPill tone="neutral" size="small" icon={null} label={sourceLabel} />
      <span className="bq-props-toolbar-spacer" />
      <button type="button" className="bq-props-tool-btn" disabled={!canCopy}
        title={sqlText && sqlText.length > maxClipboardText ? 'The definition is too long for the clipboard.' : 'Copy SQL to clipboard'}
        onClick={() => { if (sqlText) copy('definition', 'definition SQL', sqlText) }}>
        <Icon name={copiedId === 'definition' ? 'check' : 'copy'} />
        <span>{copiedId === 'definition' ? 'Copied' : 'Copy'}</span>
      </button>
      <button type="button" className="bq-props-tool-btn outline" disabled={!canOpenQuery}
        title={live ? 'Open SQL in a new GoogleSQL query tab' : 'Reconnect to open in a query tab'}
        onClick={openInNewQuery}>
        <Icon name="file-code" />
        <span>Open in New Query</span>
      </button>
      <span className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
    </div>

    {truncated && <div className="bq-props-notice" role="status">
      <Icon name="info" />
      <span>This definition was truncated at {formatCount(bigQueryMaxDefinition)} characters. Use Script As › CREATE to read the complete statement.</span>
    </div>}

    {ddl?.status === 'ready' && ddl.warnings.length > 0 && <div className="bq-props-notice" role="status">
      <Icon name="warning" />
      <span>{ddl.warnings.join(' ')}</span>
    </div>}

    {sqlText !== undefined
      ? <GoogleSqlReadOnlyEditor text={sqlText} inEditorPane={inEditorPane} />
      : metadataPending
        ? <div className="bq-props-center" role="status">
          <p className="bq-props-loading-row"><Icon name="loading" spin /><span>Loading object metadata…</span></p>
        </div>
        : metadataFailed
          // The inspector's banner already shows the error with Retry: the pane says only what it means here.
          ? <div className="bq-props-center">
            <p className="bq-props-muted" data-bq-definition-unavailable="">{`The ${isRoutine ? 'routine' : 'object'}'s definition cannot be shown because its metadata could not be read.`}</p>
          </div>
          : ddl?.status === 'loading'
            ? <div className="bq-props-center" role="status">
              <p className="bq-props-loading-row"><Icon name="loading" spin /><span>{ddl.phase === 'estimating' ? 'Estimating CREATE statement query…' : 'Loading CREATE statement…'}</span></p>
              <button type="button" className="bq-props-tool-btn outline" onClick={() => controller.cancelDdl()}>Cancel</button>
            </div>
            : ddl?.status === 'error'
              ? <div className="bq-props-center">
                <InlineError message={ddl.message} context={`${bigQueryShowCreateLabel} - ${view.project}.${view.dataset}.${view.name}`}
                  actions={live ? [{ label: 'Retry', run: () => controller.loadDdl() }] : []} />
              </div>
              : <div className="bq-props-center">
                <EmptyState icon="file-code" title="Load CREATE statement on demand"
                  detail={emptyDetail}
                  actions={[{
                    label: bigQueryShowCreateLabel,
                    primary: true,
                    disabled: !controller.canLoadDdl(),
                    run: () => controller.loadDdl()
                  }]} />
              </div>}
  </>
}

function StoragePane({ value }: { readonly value: BigQueryProperties }) {
  const detailsId = `${useId()}-storage-details`
  const ratio = storageRatioSegments(value.storage)
  const facts = bigQueryStorageFacts(value)
  return <div className="bq-props-flow">
    {ratio.length > 0 && value.storage?.logicalBytes !== undefined && (
      <RatioBar title="Active vs. Long-Term Logical Storage" totalLabel={formatBytes(value.storage.logicalBytes)} segments={ratio} />
    )}
    {facts.length > 0 && <section aria-labelledby={detailsId}>
      <h2 id={detailsId} className="bq-props-subhead">Storage &amp; Layout</h2>
      <FactGrid facts={facts} />
    </section>}
  </div>
}

function ColumnsPane({ view, value, preset }: { readonly view: BigQueryPropertiesView; readonly value: BigQueryProperties; readonly preset: LocalGridPreset }) {
  const [filter, setFilter] = useState('')
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [activePath, setActivePath] = useState<string | undefined>(undefined)
  const gridState = useMemo<GridViewState>(() => ({ topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false }), [])

  const schema = value.schema?.length ? value.schema : undefined
  const structPaths = useMemo(() => allStructPaths(schema), [schema])
  const filtering = filter.trim().length > 0
  const flattened = useMemo(
    () => schema ? flattenSchemaRows(schema, { filter, expanded, partitioning: value.layout?.partitioning, clustering: value.layout?.clustering }) : undefined,
    [schema, filter, expanded, value.layout?.partitioning, value.layout?.clustering]
  )
  const table = useMemo(
    () => flattened ? schemaRowsToLocalTable(flattened, filtering) : flatColumnsToLocalTable(value.columns ?? [], filter),
    [flattened, filtering, value.columns, filter]
  )

  const toggleStruct = useCallback((path: string) => {
    setExpanded(current => {
      const next = new Set(current)
      if (!next.delete(path)) next.add(path)
      return next
    })
  }, [])

  const allExpanded = structPaths.length > 0 && structPaths.every(path => expanded.has(path))
  const anyExpanded = structPaths.some(path => expanded.has(path))
  const toggleAllStructs = () => setExpanded(allExpanded ? new Set() : new Set(structPaths))

  const handleActiveRow = useCallback((rowIndex: number | undefined) => {
    setActivePath(rowIndex !== undefined && flattened ? flattened[rowIndex]?.path : undefined)
  }, [flattened])
  const activeSchemaRow = !filtering && flattened && activePath !== undefined
    ? flattened.find(row => row.path === activePath)
    : undefined
  const handleActivateRow = useCallback((rowIndex: number) => {
    if (filtering || !flattened) return false
    const row = flattened[rowIndex]
    if (!row?.hasChildren) return false
    toggleStruct(row.path)
    return true
  }, [filtering, flattened, toggleStruct])

  const stats = useMemo(() => countSchemaStats(schema), [schema])
  const totalCount = schema ? stats.topLevel : (value.columns?.length ?? 0)
  const shownCount = table.rows.length
  const countText = filtering
    ? `${formatCount(shownCount)} shown`
    : schema && anyExpanded
      ? `${formatCount(shownCount)} rows (${formatCount(totalCount)} top-level)`
      : `${formatCount(totalCount)} ${plural(totalCount, 'column')}`
  const truncated = schema ? !!value.schemaTruncated : !!value.columnsCut

  return <>
    <div className="bq-props-fill-toolbar">
      <SearchField className="bq-props-search" label="Filter columns" placeholder="Filter columns or types" value={filter} onChange={setFilter} />
      <span className="bq-props-toolbar-meta">{countText}</span>
      <span className="bq-props-toolbar-spacer" />
      {structPaths.length > 0 && !filtering && <>
        {activeSchemaRow?.hasChildren && (
          <button type="button" className="bq-props-tool-btn" onClick={() => toggleStruct(activeSchemaRow.path)}>
            <Icon name={activeSchemaRow.expanded ? 'chevron-down' : 'chevron-right'} />
            <span>{activeSchemaRow.expanded ? `Collapse ${activeSchemaRow.name}` : `Expand ${activeSchemaRow.name}`}</span>
          </button>
        )}
        <button type="button" className="bq-props-tool-btn" onClick={toggleAllStructs}
          title={allExpanded ? 'Collapse all nested STRUCT fields' : 'Expand all nested STRUCT fields'}>
          <Icon name={allExpanded ? 'collapse-all' : 'list-tree'} />
          <span>{allExpanded ? 'Collapse all' : 'Expand all'}</span>
        </button>
      </>}
    </div>

    {truncated && <div className="bq-props-notice" role="status">
      <Icon name="info" />
      <span>Some deeply nested fields or columns past the display limit were omitted.</span>
    </div>}

    <LocalGrid table={table} label="Columns" preset={preset} fill={preset === 'card'} empty={filtering ? 'No columns match the filter.' : 'This object has no columns.'}
      suggestedName={`${view.name} Columns`} sortable={structPaths.length === 0} state={gridState}
      onActiveRow={handleActiveRow} onActivateRow={handleActivateRow} />
  </>
}

function ParametersPane({ view, value, preset }: { readonly view: BigQueryPropertiesView; readonly value: BigQueryProperties; readonly preset: LocalGridPreset }) {
  const [filter, setFilter] = useState('')
  const gridState = useMemo<GridViewState>(() => ({ topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false }), [])
  const args = value.routine?.arguments ?? []
  const filtering = filter.trim().length > 0
  const table = useMemo(() => routineArgumentsToLocalTable(args, filter), [args, filter])
  const countText = filtering
    ? `${formatCount(table.rows.length)} shown`
    : `${formatCount(args.length)}${value.routine?.argumentsTruncated ? '+' : ''} ${plural(args.length, 'parameter')}`

  return <>
    <div className="bq-props-fill-toolbar">
      <SearchField className="bq-props-search" label="Filter parameters" placeholder="Filter parameters or types" value={filter} onChange={setFilter} />
      <span className="bq-props-toolbar-meta">{countText}</span>
    </div>

    {value.routine?.argumentsTruncated && <div className="bq-props-notice" role="status">
      <Icon name="info" />
      <span>Additional parameters past the display limit were omitted.</span>
    </div>}

    <LocalGrid table={table} label="Parameters" preset={preset} fill={preset === 'card'} empty={filtering ? 'No parameters match the filter.' : 'This routine has no parameters.'}
      suggestedName={`${view.name} Parameters`} sortable state={gridState} />
  </>
}

function LabelsPane({ labels }: { readonly labels: readonly BigQueryLabel[] }) {
  const { copiedId, announcement, copy } = useCopyFeedback()
  const allText = useMemo(() => labels.map(label => `${label.key}=${label.value}`).join('\n'), [labels])

  return <div className="bq-props-flow">
    <div className="bq-props-labels-head">
      <h2 className="bq-props-subhead">Labels ({formatCount(labels.length)})</h2>
      <button type="button" className="bq-props-tool-btn" onClick={() => copy('all-labels', 'all labels', allText)}>
        <Icon name={copiedId === 'all-labels' ? 'check' : 'copy'} />
        <span>{copiedId === 'all-labels' ? 'Copied' : 'Copy all'}</span>
      </button>
    </div>
    <ul className="bq-label-chips" aria-label="Labels">
      {labels.map(label => {
        const pair = `${label.key}=${label.value}`
        const isCopied = copiedId === label.key
        return <li key={label.key} className="bq-label-chip" title={pair}>
          <span className="bq-label-key">{label.key}</span>
          <span className="bq-label-val">{label.value || '—'}</span>
          <button type="button" className={isCopied ? 'bq-label-copy copied' : 'bq-label-copy'}
            aria-label={isCopied ? `Copied label ${label.key}` : `Copy label ${label.key}`}
            title={isCopied ? 'Copied' : `Copy ${pair}`}
            onClick={() => copy(label.key, `label ${label.key}`, pair)}>
            <Icon name={isCopied ? 'check' : 'copy'} />
          </button>
        </li>
      })}
    </ul>
    <span className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
  </div>
}

function PreviewPane({ controller, live }: { readonly controller: BigQueryInspectorController; readonly live: boolean }) {
  const { results } = useWorkbench()
  const { view } = controller
  const preview = view.preview
  const key = preview?.status === 'ready' ? preview.key : undefined
  const tab = useServiceSelector(results, all => key === undefined ? undefined : all[key])
  // The full schema comes from tables.get, which needs only bigquery.tables.get: offered when reading rows failed.
  const showColumns = !!view.value && hasColumnsTab(view.value) && bigQueryPreviewReadFailure(preview)
  // Counted only from a whole schema: the flattened column list includes nested paths and stops at 1,000.
  const counted = showColumns && view.value?.schema?.length && !view.value.schemaTruncated ? view.value.schema.length : undefined
  const columnsNote = !showColumns ? undefined : counted === undefined ? "The table's columns are listed on the Columns tab, from its metadata."
    : `The table's ${formatCount(counted)} ${plural(counted, 'column')} are listed on the Columns tab, from its metadata.`

  return <>
    <div className="bq-props-fill-toolbar">
      <span className="bq-props-toolbar-title">Preview Rows</span>
      <StatusPill tone="success" size="small" icon={null} label="Free preview (0 B billed)" />
      <span className="bq-props-toolbar-spacer" />
      <button type="button" className="bq-props-tool-btn" disabled={!live || preview?.status === 'loading'}
        onClick={() => controller.reloadPreview()}>
        <Icon name="refresh" />
        <span>Reload</span>
      </button>
    </div>

    {!preview || preview.status === 'loading'
      ? <div className="bq-props-center" role="status">
        <p className="bq-props-loading-row"><Icon name="loading" spin /><span>Reading preview rows…</span></p>
        {preview?.status === 'loading' && <button type="button" className="bq-props-tool-btn outline" onClick={() => controller.cancelPreview()}>Cancel</button>}
      </div>
      : preview.status === 'error'
        ? <div className="bq-props-center">
          <InlineError message={preview.message} context={`Preview Rows - ${view.project}.${view.dataset}.${view.name}`} {...columnsNote ? { note: columnsNote } : {}}
            actions={[
              ...live ? [{ label: 'Retry', run: () => controller.reloadPreview() }] : [],
              ...showColumns ? [{ label: 'Show Columns', run: () => controller.selectTab('columns') }] : []
            ]} />
        </div>
        : !tab?.sets.length
          ? <div className="bq-props-center"><p className="bq-props-muted">Preview rows are no longer available.</p></div>
          : <div className="peek-rows" data-bq-preview-rows="">
            {preview.failure !== undefined && <div className="bq-props-notice" role="status">
              <Icon name="warning" />
              <span>{preview.failure}</span>
            </div>}
            <ResultsStack tabId={preview.key} tab={tab} incompleteNoted={preview.failure !== undefined} />
            {preview.rowsRead === 0 && <p className="bq-props-empty-note">This table has no rows.</p>}
          </div>}
  </>
}

function VitalsRail({ kind, value }: { readonly kind: BigQueryPropertiesView['kind']; readonly value: BigQueryProperties }) {
  const ratio = storageRatioSegments(value.storage)
  const storageFacts = bigQueryVitalsStorageFacts(value)
  const lifecycleFacts = bigQueryLifecycleFacts(value)
  const detailsTitle = kind === 'bqRoutine' ? 'Routine' : kind === 'bqDataset' ? 'Dataset' : 'Storage & Layout'
  return <>
    {ratio.length > 0 && value.storage?.logicalBytes !== undefined && (
      <div className="vitals-block">
        <h3 className="vitals-block-title">Logical Storage</h3>
        <RatioBar flat title="Active vs. Long-Term" totalLabel={formatBytes(value.storage.logicalBytes)} segments={ratio} />
      </div>
    )}
    {storageFacts.length > 0 && (
      <div className="vitals-block">
        <h3 className="vitals-block-title">{detailsTitle}</h3>
        <FactGrid compact facts={storageFacts} />
      </div>
    )}
    {lifecycleFacts.length > 0 && (
      <div className="vitals-block">
        <h3 className="vitals-block-title">Lifecycle</h3>
        <FactGrid compact facts={lifecycleFacts} />
      </div>
    )}
  </>
}

function explorerNodeFor(view: BigQueryPropertiesView, live: boolean): ExplorerMenuNode {
  const rawType = view.value?.type?.trim().toLowerCase()
  const subtype = view.subtype ?? (
    rawType === 'snapshot' ? 'snapshot'
      : rawType === 'clone' ? 'clone'
        : view.kind === 'bqRoutine' && rawType === 'procedure' ? 'procedure'
          : view.kind === 'bqRoutine' && rawType === 'table function' ? 'tableValued'
            : undefined
  )
  const object: ObjectRef = view.kind === 'bqDataset'
    ? { kind: 'bqDataset', project: view.project, name: view.name }
    : { kind: view.kind, project: view.project, dataset: view.dataset, name: view.name }
  return {
    id: 0,
    connectionId: view.connectionId,
    lost: !live,
    provider: 'bigquery',
    kind: view.kind,
    ...(subtype ? { subtype } : {}),
    label: view.name,
    ref: { type: 'object', object }
  }
}

export interface BigQueryInspectorBodyProps {
  readonly controller: BigQueryInspectorController
  readonly idPrefix: string
  readonly surface: InspectorSurface
  readonly tools?: ReactNode
  readonly extraVerbs?: readonly HeaderVerb[]
  readonly beforeScript?: () => void
  readonly attributes?: Readonly<Record<`data-${string}`, string>>
  readonly className?: string
  readonly style?: CSSProperties
  readonly role?: 'region' | 'dialog'
  readonly ariaLabel?: string
  readonly ariaModal?: boolean
  readonly tabIndex?: number
  readonly onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
  readonly rootRef?: Ref<HTMLDivElement>
}

/**
 * Shared BigQuery inspector body rendered by both `BigQueryPropertiesTab` (`surface="full"`) and floating
 * `PeekCard` (`surface="peek"`). Zero billed SQL runs automatically.
 */
export function BigQueryInspectorBody({
  controller, idPrefix, surface, tools, extraVerbs, beforeScript, attributes, className, style,
  role, ariaLabel, ariaModal, tabIndex, onKeyDown, rootRef
}: BigQueryInspectorBodyProps) {
  const workbench = useWorkbench()
  const connectionList = useServiceSnapshot(workbench.connections)
  const { view } = controller
  const connection = connectionList.find(item => item.id === view.connectionId)
  const live = isLiveConnection(connection)
  const value = view.value
  const crumbs = surface === 'full'
    ? (view.kind === 'bqDataset'
      ? [{ label: connection?.displayName || connection?.server || 'Not connected' }, { label: view.project }]
      : [{ label: connection?.displayName || connection?.server || 'Not connected' }, { label: view.project }, { label: view.dataset }])
    : undefined
  const subtitle = formatBigQuerySubtitle(view.kind, value?.type, view.subtype)
  const pills = bigQueryHeaderPills(view.kind, value, view.subtype)
  const errorContext = view.kind === 'bqDataset'
    ? `BigQuery Properties - ${view.project}.${view.dataset}`
    : `BigQuery Properties - ${view.project}.${view.dataset}.${view.name}`
  const retry = live ? () => controller.refresh({ keepDdl: true }) : undefined
  const refreshFailed = value && view.error
  // In a document the kind stands with the pills, so a failed refresh's chip finds its room among them and the path and the name keep theirs.
  const full = surface === 'full'
  const state = <>
    <span className="bq-props-state" style={{ '--bq-props-more-pills': pills.length } as CSSProperties}>
      {full && <span className="document-subtitle">{subtitle}</span>}
      <span className="bq-props-pills">
        <StatusPill tone="neutral" variant="tag" size="small" label="BigQuery" />
        {pills.map(pill => <StatusPill key={pill.id} tone={pill.tone} size="small" icon={null} label={pill.label} title={pill.title} />)}
      </span>
      {refreshFailed && <span className="bq-props-failed"><RefreshFailedChip message={refreshFailed} context={errorContext} retry={retry} /></span>}
    </span>
    {/* There before the failure is, or a screen reader would not announce it. */}
    <span className="visually-hidden" role="status">{refreshFailed ? `Refresh failed. ${refreshFailed}` : ''}</span>
  </>

  const anonymousTemp = view.kind === 'bqTable' && view.dataset.startsWith('_')
  const node = explorerNodeFor(view, live)
  const scriptArgs: CommandArgs = {
    target: { kind: 'explorer', node },
    state: selectionContextOf(live ? node : undefined, { insertable: insertTextFor(node.ref) !== undefined })
  }
  const verbs: Verb[] | undefined = surface === 'full' && view.kind !== 'bqDataset' && !anonymousTemp
    ? [{ command: 'explorer.scriptAs', args: scriptArgs, label: 'Script As…' }]
    : undefined
  const leadingVerbs: HeaderVerb[] | undefined = surface === 'full' ? [{
    key: 'refresh',
    label: 'Refresh',
    title: 'Refresh',
    icon: 'refresh',
    disabled: !live || view.loading,
    run: () => controller.refresh()
  }] : undefined

  const kpis = surface !== 'full' ? [] : value || !view.loading ? bigQueryKpis(value) : awaitedBigQueryKpis(view.kind)
  const schemaStats = countSchemaStats(value?.schema)
  const columnCount = value?.schema?.length ? schemaStats.topLevel : value?.columns?.length
  const paramCount = value?.routine?.arguments?.length
  const labelCount = value?.labels?.length ?? 0
  const gridPreset: LocalGridPreset = surface === 'full' ? 'page' : 'card'
  const objectKey = `${view.connectionId}:${view.kind}:${view.project}:${view.dataset}:${view.name}`

  const storage: InspectorTab[] = isBigQueryTabAvailable('storage', view.kind, value) ? [{ id: 'storage', title: 'Storage & Layout', layout: 'flow', content: value ? <StoragePane key={objectKey} value={value} /> : <AwaitedPane view={view} /> }] : []
  const tabs: InspectorTab[] = [
    { id: 'overview', title: 'Overview', layout: 'flow', content: <OverviewPane key={objectKey} view={view} onFollow={live ? controller.onFollow : undefined} /> },
    ...!anonymousTemp && hasDefinitionTab(view.kind) ? [{
      id: 'definition',
      title: 'Definition',
      layout: 'fill' as const,
      content: <DefinitionPane key={objectKey} controller={controller} connection={connection} live={live} inEditorPane={surface === 'full'} beforeOpenQuery={beforeScript} />
    }] : [],
    ...storageLeads(view.kind) ? storage : [],
    ...isBigQueryTabAvailable('columns', view.kind, value) ? [{
      id: 'columns',
      title: 'Columns',
      layout: value ? 'fill' as const : 'flow' as const,
      countRoom: true,
      count: columnCount,
      countLabel: columnCount !== undefined ? `${formatCount(columnCount)} ${plural(columnCount, 'column')}` : undefined,
      content: value ? <ColumnsPane key={objectKey} view={view} value={value} preset={gridPreset} /> : <AwaitedPane view={view} />
    }] : [],
    ...storageLeads(view.kind) ? [] : storage,
    ...value && hasParametersTab(value) ? [{
      id: 'parameters',
      title: 'Parameters',
      layout: 'fill' as const,
      count: value.routine?.argumentsTruncated ? `${formatCount(paramCount!)}+` : paramCount,
      countLabel: paramCount !== undefined ? `${formatCount(paramCount)} ${plural(paramCount, 'parameter')}` : undefined,
      content: <ParametersPane key={objectKey} view={view} value={value} preset={gridPreset} />
    }] : [],
    ...supportsPreviewTab(view.kind) ? [{ id: 'preview', title: 'Preview Rows', layout: 'fill' as const, content: <PreviewPane key={objectKey} controller={controller} live={live} /> }] : [],
    // Last: whether an object has any is known only once it is read, and nothing after it can move.
    ...value && labelCount > 0 ? [{
      id: 'labels',
      title: 'Labels',
      layout: 'flow' as const,
      count: labelCount,
      countLabel: `${formatCount(labelCount)} ${plural(labelCount, 'label')}`,
      content: <LabelsPane key={objectKey} labels={value.labels!} />
    }] : []
  ]

  const hasVitals = !!value && (
    storageRatioSegments(value.storage).length > 0
    || bigQueryVitalsStorageFacts(value).length > 0
    || bigQueryLifecycleFacts(value).length > 0
  )

  // Only over a page with nothing on it: once there are properties, a failed read is the header's chip.
  const banner = view.error && !value
    ? <InlineError message={view.error} context={errorContext} actions={retry ? [{ label: 'Retry', run: retry }] : []} />
    : undefined

  const frameProps = {
    id: idPrefix,
    title: displayText(view.name),
    subtitle: full ? undefined : subtitle,
    crumbs,
    state,
    tools,
    surface,
    leadingShortcuts: true,
    kpis,
    banner,
    tabs,
    activeTab: view.activeTab,
    onSelectTab: (id: string) => controller.selectTab(id as BigQueryPropertiesTabId),
    vitals: hasVitals ? <VitalsRail kind={view.kind} value={value} /> : undefined,
    attributes,
    className,
    style,
    role,
    ariaLabel,
    ariaModal,
    tabIndex,
    onKeyDown,
    rootRef
  }

  return workbench.inspector
    ? <ObjectInspectorFrame {...frameProps} leadingVerbs={leadingVerbs} verbs={verbs} extraVerbs={extraVerbs} />
    : <ObjectInspectorFrameView {...frameProps} verbs={[...(leadingVerbs ?? []), ...(extraVerbs ?? [])]} />
}

/**
 * BigQuery's Properties tab: unified `ObjectInspectorFrame` (`surface="full"`) presenting structured free metadata
 * across canonical tabs (Overview, Definition, Storage & Layout, Columns, Parameters, Preview Rows, Labels; Storage & Layout after Columns on views
 * and external tables),
 * Hero KPIs, and a collapsible/resizable Vitals rail. Zero billed SQL runs automatically.
 */
export default function BigQueryPropertiesTab({ documentId }: { readonly documentId: string }) {
  const { bigQueryProperties } = useWorkbench()
  const view = useServiceSnapshot(bigQueryProperties).views[documentId]
  const controller = useMemo<BigQueryInspectorController | undefined>(() => view ? {
    view,
    selectTab: tab => bigQueryProperties.selectTab(documentId, tab),
    refresh: options => { void bigQueryProperties.refresh(documentId, options) },
    canLoadDdl: () => bigQueryProperties.canLoadDdl(documentId),
    loadDdl: () => { void bigQueryProperties.loadDdl(documentId) },
    cancelDdl: () => bigQueryProperties.cancelDdl(documentId),
    reloadPreview: () => { void bigQueryProperties.reloadPreview(documentId) },
    cancelPreview: () => bigQueryProperties.cancelPreview(documentId)
  } : undefined, [bigQueryProperties, documentId, view])
  if (!controller) return null
  return <BigQueryInspectorBody
    controller={controller}
    idPrefix={`bq-properties-${documentId}`}
    surface="full"
    attributes={{ 'data-bigquery-properties': documentId }}
  />
}
