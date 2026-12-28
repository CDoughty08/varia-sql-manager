import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { parseDeadlockXml } from '../../../shared/deadlocks/parser'
import { deadlockLimits } from '../../../shared/deadlocks/schema'
import { useWorkbench } from '../core/WorkbenchContext'
import { measureShownEditor } from '../editor/shown-editor'
import EmptyState from '../kit/EmptyState'
import InlineError from '../kit/InlineError'
import Segmented from '../kit/Segmented'
import DeadlockViewer from './DeadlockViewer'

/**
 * Document view for `.xdl` (and sniffed deadlock `.xml`) text tabs.
 * Keeps the original Monaco text model for Save, AutoRecover, Hot Exit, and XML source editing.
 */
export default function DeadlockDocument({
  documentId,
  place,
  source,
  onSource
}: {
  readonly documentId: string
  /** The editor group whose editor shows the XML source. */
  readonly place?: string
  readonly source: boolean
  readonly onSource: (value: boolean) => void
}) {
  const { documents } = useWorkbench()
  const model = documents.getModel(documentId)
  /** Undefined until the whole file is in the model: a part of it is no graph, nor an error. */
  const [version, setVersion] = useState<number | undefined>(() => documents.isFilling(documentId) ? undefined : model?.getVersionId() ?? 0)
  const [deadlockIndex, setDeadlockIndex] = useState<number>(0)

  useEffect(() => {
    if (!model) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const subscription = model.onDidChangeContent(() => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (!documents.isFilling(documentId)) setVersion(model.getVersionId())
      }, 150)
    })
    if (!documents.isFilling(documentId)) setVersion(model.getVersionId())
    return () => {
      clearTimeout(timer)
      subscription.dispose()
    }
  }, [documents, documentId, model])

  useLayoutEffect(() => { if (source) measureShownEditor(documents.editorOf?.(documentId)) }, [source, documents, documentId, place])

  // A button that shows the XML goes away with the graph or error it sits in, so the XML takes its focus.
  const focusXml = useRef(false)
  const openXml = () => { focusXml.current = true; onSource(true) }
  useLayoutEffect(() => {
    if (!source || !focusXml.current) return
    focusXml.current = false
    documents.focusActive()
  }, [source, documents])

  const tooLarge = useMemo(() => {
    if (!model || documents.isFilling(documentId)) return false
    return model.getValueLength() > deadlockLimits.xmlChars
  }, [model, documents, documentId, version])

  useEffect(() => {
    if (tooLarge && !source) onSource(true)
  }, [tooLarge, source, onSource])

  // The file's focus waited for the graph, or for the XML of a file too large for one.
  useLayoutEffect(() => { if (version !== undefined) documents.focusWaiting(documentId) }, [documents, documentId, version, source])

  const xmlText = useMemo(() => {
    if (source || tooLarge || !model || version === undefined) return ''
    return model.getValue()
  }, [source, tooLarge, model, documents, documentId, version])

  const parsed = useMemo(() => {
    if (source || tooLarge || !xmlText.trim()) return undefined
    return parseDeadlockXml(xmlText, deadlockIndex)
  }, [source, tooLarge, xmlText, deadlockIndex])

  const deadlockCount = parsed?.ok ? (parsed.deadlockCount ?? 1) : 1
  const activeDeadlockIndex = parsed?.ok ? (parsed.deadlockIndex ?? 0) : 0

  useEffect(() => {
    if (parsed?.ok && deadlockIndex >= deadlockCount) setDeadlockIndex(0)
  }, [parsed, deadlockIndex, deadlockCount])

  const viewId = useId()
  return <>
    <div className="plan-document-tools" role="group" aria-label="Deadlock graph document views">
      <Segmented id={viewId} label="View" manual value={source || tooLarge ? 'xml' : 'graph'} onChange={view => {
        if (view === 'graph' && !documents.isFilling(documentId)) setVersion(model?.getVersionId() ?? 0)
        onSource(view === 'xml')
      }} segments={[
        { value: 'graph', label: 'Graph', disabled: tooLarge || documents.isFilling(documentId),
          title: tooLarge ? 'Deadlock XML exceeds the 4 MiB graph viewer limit; showing XML source.' : undefined },
        { value: 'xml', label: 'XML source' }
      ]} />
      {!source && !tooLarge && deadlockCount > 1 && (
        <label className="deadlock-list-picker">
          <span>Deadlock</span>
          <select
            aria-label="Select deadlock graph"
            value={activeDeadlockIndex}
            onChange={event => setDeadlockIndex(Number(event.target.value))}>
            {Array.from({ length: deadlockCount }, (_, i) => (
              <option key={i} value={i}>{`${i + 1} of ${deadlockCount}`}</option>
            ))}
          </select>
        </label>
      )}
    </div>
    {!source && !tooLarge && (
      parsed?.ok ? (
        <DeadlockViewer
          graph={parsed.graph}
          sourceLabel=".xdl file"
          onOpenXml={openXml}
        />
      ) : version === undefined ? (
        <div className="deadlock-viewer" aria-busy="true">
          <EmptyState icon="loading" title="Loading deadlock graph…" />
        </div>
      ) : (
        <div className="deadlock-viewer">
          <InlineError
            className="deadlock-parse-error"
            message={parsed ? parsed.error : 'This document does not contain a deadlock graph yet.'}
            actions={[{ label: 'View XML source', run: openXml }]}
          />
        </div>
      )
    )}
  </>
}
