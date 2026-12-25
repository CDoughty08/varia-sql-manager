import type { editor } from 'monaco-editor'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { planLimits } from '../../../shared/plans'
import { useWorkbench } from '../core/WorkbenchContext'
import { measureShownEditor } from '../editor/shown-editor'
import Segmented from '../kit/Segmented'
import PlanHistoryButton from './PlanHistoryButton'
import PlanViewer from './PlanViewer'
import type { PlanMissingIndexTarget } from './PlanProperties'
import { isPlanSqlConnection, resolvePlanSqlConnectionId } from './missing-index-script'
import { documentXmlLocations, locateXml, targetAtXmlOffset, type PlanXmlTarget } from './navigation'
import type { ExternalStore } from '../core/types'

function useOptionalSelector<T, R>(store: ExternalStore<T> | undefined, select: (snapshot: T) => R, fallback: R): R {
  const subscribe = store?.subscribe ?? (() => () => {})
  const read = () => store?.getSnapshot ? select(store.getSnapshot()) : fallback
  return useSyncExternalStore(subscribe, read, read)
}

/** How many characters of a line Monaco draws unless told otherwise, and the most a plan's XML element makes it draw. */
const monacoLineLimit = 10_000, longestDrawnLine = 250_000

interface SourceBookkeeping { entry?: { offset: number; revision: number }; preserve: boolean }
// The editor area unmounts a plan document whose tab is not showing, so the XML entry position that keeps the
// caret independent of graph selection is kept with the document's text model, for the document's lifetime.
const bookkeeping = new WeakMap<object, SourceBookkeeping>()

/** Keep the original text model for Save, recovery and an editable XML source view. `place` names the editor group whose editor shows it. */
export default function PlanDocument({ documentId, place: group, source, onSource, openQueryTab }: { documentId: string; place?: string; source: boolean; onSource(value: boolean): void; openQueryTab?(sql: string, target: PlanMissingIndexTarget): void }) {
  const { documents, planPreparation, connections } = useWorkbench()
  const docContext = useOptionalSelector(documents, snapshot => {
    const item = snapshot.documents.find(entry => entry.id === documentId)
    return item ? `${item.connectionId ?? ''}\0${item.database}` : ''
  }, (() => {
    const item = documents.get?.(documentId)
    return item ? `${item.connectionId ?? ''}\0${item.database}` : ''
  })())
  const [rawConnectionId, docDatabase] = docContext ? docContext.split('\0') : ['', '']
  const connectionId = useOptionalSelector(connections, list => {
    if (!rawConnectionId) return undefined
    const conn = list.find(item => item.id === rawConnectionId)
    return isPlanSqlConnection(conn) ? rawConnectionId : undefined
  }, rawConnectionId ? resolvePlanSqlConnectionId(rawConnectionId, connections) : undefined)
  const model = documents.getModel(documentId)
  const locations = useMemo(() => model && documentXmlLocations(model), [model])
  const [xmlTarget, setXmlTarget] = useState(() => planPreparation.takeXml(documentId))
  const [navigation, setNavigation] = useState<PlanXmlTarget>()
  const detached = useRef<SourceBookkeeping>({ preserve: false })
  const kept = (model ? bookkeeping.get(model) : undefined) ?? detached.current
  if (model && kept === detached.current) bookkeeping.set(model, kept)
  const xmlPosition = () => {
    const editor = documents.editorOf(documentId), selection = editor?.getSelection()
    const position = selection && !selection.isEmpty() ? { lineNumber: selection.startLineNumber, column: selection.startColumn } : editor?.getPosition()
    return model && position ? { offset: model.getOffsetAt(position), revision: model.getVersionId() } : undefined
  }
  const [version, setVersion] = useState<number | undefined>(() => documents.isFilling(documentId) ? undefined : model?.getVersionId() ?? 0)
  // Showplan XML above plans.parse's 8 MiB character cap (e.g., 8–16 MiB Activity Monitor plan peeks) opens in XML
  // source view cleanly instead of firing an invalid plans.parse request.
  const tooLargeForGraph = useMemo(() => {
    const length = typeof model?.getValueLength === 'function' ? model.getValueLength() : 0
    return length > planLimits.characters
  }, [model, version])
  useEffect(() => { if (tooLargeForGraph && !source) onSource(true) }, [tooLargeForGraph, source, onSource])
  // An explicit XML target handed to a remounting document is a navigation, like Go to XML: it replaces kept bookkeeping.
  useEffect(() => { if (xmlTarget) { kept.preserve = false; kept.entry = undefined; onSource(true) } }, [])
  useEffect(() => { if (source && kept.preserve && !kept.entry) kept.entry = xmlPosition() }, [source])
  // The editor belongs to the group, whose other documents keep Monaco's own limit.
  const longLines = useRef<editor.IStandaloneCodeEditor | undefined>(undefined)
  /** A saved plan is often one long line, and Monaco draws only its start. Draws as far as `column`, within reason; false when Monaco does already. */
  const drawAsFarAs = (view: editor.IStandaloneCodeEditor, column: number) => {
    if (column <= monacoLineLimit) return false
    view.updateOptions({ stopRenderingLineAfter: Math.min(column + 1_000, longestDrawnLine) })
    longLines.current = view
    return true
  }
  useLayoutEffect(() => {
    const view = source ? documents.editorOf(documentId) : undefined
    measureShownEditor(view)
    // Back from the graph or another tab, or in another group's editor, the kept caret can be past what Monaco draws by itself.
    const place = view?.getSelection()
    if (view && place && drawAsFarAs(view, Math.max(place.startColumn, place.endColumn))) view.revealRangeInCenter(place)
  }, [source, documents, documentId, group])
  useLayoutEffect(() => () => {
    longLines.current?.updateOptions({ stopRenderingLineAfter: monacoLineLimit })
    longLines.current = undefined
  }, [source, documentId, group])
  useLayoutEffect(() => {
    if (!source || !xmlTarget || !model || !locations || version === undefined || documents.isFilling(documentId) || xmlTarget.revision !== undefined && xmlTarget.revision !== model.getVersionId()) return
    const location = locateXml(locations(), xmlTarget), editor = documents.editorOf(documentId)
    if (!location || !editor) return
    const start = model.getPositionAt(location.start), end = model.getPositionAt(location.openEnd)
    const range = { startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column }
    drawAsFarAs(editor, range.endColumn)
    editor.setSelection(range); editor.revealRangeInCenter(range); editor.focus()
    setXmlTarget(undefined)
  }, [source, xmlTarget, version, model, locations, documents, documentId])
  useEffect(() => {
    if (model) planPreparation.watchDocument(documentId, changed => model.onDidChangeContent(changed))
    let timer: ReturnType<typeof setTimeout> | undefined
    const changed = model?.onDidChangeContent(() => { clearTimeout(timer); timer = setTimeout(() => { if (!documents.isFilling(documentId)) setVersion(model.getVersionId()) }, 150) })
    if (model && !documents.isFilling(documentId)) setVersion(model.getVersionId())
    return () => { clearTimeout(timer); changed?.dispose() }
  }, [documents, documentId, model, planPreparation])
  const sources = useMemo(() => version === undefined ? [] : [{ key: documentId, revision: version, label: 'Execution plan', read: async () => model?.getValue() ?? '' }], [documentId, model, version])
  const viewId = useId()
  const showGraph = () => {
    if (source && locations) {
      const position = xmlPosition(), previous = kept.preserve ? kept.entry : undefined
      // A view switch preserves independent editor and graph positions. Moving the XML caret,
      // editing XML, or explicitly navigating to XML supplies a new graph target.
      const moved = !previous || position?.offset !== previous.offset || position?.revision !== previous.revision
      setNavigation(moved && position ? targetAtXmlOffset(locations(), position.offset) : undefined)
    }
    if (!documents.isFilling(documentId)) setVersion(model?.getVersionId() ?? 0)
    onSource(false)
  }
  const showXml = () => {
    if (!source) { kept.preserve = true; kept.entry = xmlPosition() }
    onSource(true)
  }
  return <>
    <div className="plan-document-tools" role="group" aria-label="Execution plan document views">
      <Segmented id={viewId} label="View" manual value={source || tooLargeForGraph ? 'xml' : 'graph'} onChange={view => { if (view === 'graph') showGraph(); else showXml() }} segments={[
        { value: 'graph', label: 'Graph', disabled: tooLargeForGraph || version === undefined || documents.isFilling(documentId),
          title: tooLargeForGraph ? 'Showplan XML exceeds the 8 MiB graph parser limit; showing XML source.' : undefined },
        { value: 'xml', label: 'XML source' }
      ]} />
      <PlanHistoryButton />
    </div>
    {!source && !tooLargeForGraph && <PlanViewer key={documentId} sources={sources} identity={'document:' + documentId} scope={documentId} xmlNavigation={navigation}
      connectionId={connectionId} database={docDatabase || undefined}
      openQueryTab={openQueryTab ?? (documents.newQuery ? (sql, target) => {
        const boundConn = resolvePlanSqlConnectionId(target.connectionId, connections) ?? null
        documents.newQuery(sql, target.title, boundConn, target.database, false)
        documents.focusActive?.()
      } : undefined)}
      navigateXml={target => { kept.preserve = false; kept.entry = undefined; setXmlTarget(target); onSource(true) }} />}
  </>
}
