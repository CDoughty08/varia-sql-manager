import { useEffect, useState } from 'react'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import { documentUri } from './services/documents'
import type { EditorStatusService } from './services/editor-status'
import { measureQueryLengths, querySizeWarning, type QueryLengths, type QuerySizeWarningModel } from './editor/size-warning'
import Icon from './Icon'

/**
 * Shared reactive size-warning hook for both the query tab strip and the editor status bar, so Cross-Engine split
 * mode (summing primary + secondary panes for the save cap and taking the max pane for the execute cap) always agrees.
 */
export function useQuerySizeWarning(tabId: string | undefined, status?: EditorStatusService, fallbackLength?: number): QuerySizeWarningModel | undefined {
  const { documents, editorStatus } = useWorkbench()
  const multiMode = useServiceSelector(documents, snapshot => tabId ? snapshot.documents.find(document => document.id === tabId)?.multiMode : undefined)
  const crossView = useServiceSelector(documents, snapshot => tabId ? snapshot.documents.find(document => document.id === tabId)?.crossView : undefined)
  const caret = useServiceSnapshot(status ?? editorStatus)
  const isCross = multiMode === 'cross'
  const isCrossSplit = isCross && crossView !== 'file'

  const read = (): QueryLengths | undefined => tabId ? measureQueryLengths(documents, tabId, isCrossSplit, fallbackLength) : undefined
  const [lengths, setLengths] = useState<QueryLengths | undefined>(read)

  useEffect(() => {
    setLengths(read())
    if (!tabId || typeof documents.onDidChangeContent !== 'function') return
    let scheduled = false
    let frameId: number | undefined
    const subscription = documents.onDidChangeContent(tabId, () => {
      if (scheduled) return
      scheduled = true
      const id = requestAnimationFrame(() => {
        scheduled = false
        frameId = undefined
        const next = read()
        setLengths(current => current?.documentChars === next?.documentChars && current?.executeChars === next?.executeChars ? current : next)
      })
      if (scheduled) frameId = id
    })
    return () => {
      subscription.dispose()
      scheduled = false
      if (frameId !== undefined) cancelAnimationFrame(frameId)
    }
  }, [documents, tabId, isCrossSplit, fallbackLength])

  if (!tabId || !lengths) return undefined
  const selectionChars = !isCross && caret?.selection?.uri === documentUri(tabId) ? caret.selection.length : undefined
  return querySizeWarning({ documentChars: lengths.documentChars, executeChars: lengths.executeChars, selectionChars, crossEngine: isCross })
}

/**
 * Non-intrusive inline warning strip inside a SQL query tab when the document or active selection exceeds the
 * 1,000,000-character execute limit or approaches/exceeds the 5,000,000-character save limit. Screen readers receive
 * only state-level announcements (`warning.announcement`) so typing does not spam per-keystroke character counts.
 */
export default function QuerySizeWarning({ tabId, status }: { readonly tabId: string; readonly status?: EditorStatusService }) {
  const warning = useQuerySizeWarning(tabId, status)
  if (!warning) return null

  return <>
    <div className="query-size-warning" data-tone={warning.tone} data-kind={warning.kind}>
      <Icon name={warning.tone === 'error' ? 'error' : 'warning'} />
      <span className="query-size-warning-text">{warning.message}</span>
    </div>
    <span className="visually-hidden" role="status" aria-live="polite">{warning.announcement}</span>
  </>
}
