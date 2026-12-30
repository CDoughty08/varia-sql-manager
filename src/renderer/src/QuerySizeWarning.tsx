import { useEffect, useRef, useState } from 'react'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import { documentUri } from './services/documents'
import type { EditorStatusService } from './services/editor-status'
import { measureQueryLengths, querySizeWarning, type QueryLengths, type QuerySizeWarningModel } from './editor/size-warning'
import Icon from './Icon'
import StateChipPopover from './kit/StateChipPopover'

/**
 * Shared reactive size-warning hook for the editor status bar, so Cross-Engine split mode (summing primary + secondary
 * panes for the save cap and taking the max pane for the execute cap) always agrees.
 */
export function useQuerySizeWarning(tabId: string | undefined, status?: EditorStatusService, fallbackLength?: number): QuerySizeWarningModel | undefined {
  const { documents, editorStatus } = useWorkbench()
  const multiMode = useServiceSelector(documents, snapshot => tabId ? snapshot.documents.find(document => document.id === tabId)?.multiMode : undefined)
  const crossView = useServiceSelector(documents, snapshot => tabId ? snapshot.documents.find(document => document.id === tabId)?.crossView : undefined)
  const caret = useServiceSnapshot(status ?? editorStatus)
  const isCross = multiMode === 'cross'
  const isCrossSplit = isCross && crossView !== 'file'
  const effectiveFallback = fallbackLength ?? caret?.documentLength

  const read = (): QueryLengths | undefined => tabId ? measureQueryLengths(documents, tabId, isCrossSplit, effectiveFallback) : undefined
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
  }, [documents, tabId, isCrossSplit, effectiveFallback])

  if (!tabId || !lengths) return undefined
  const selectionChars = !isCross && caret?.selection?.uri === documentUri(tabId) ? caret.selection.length : undefined
  return querySizeWarning({ documentChars: lengths.documentChars, executeChars: lengths.executeChars, selectionChars, crossEngine: isCross })
}

export interface QuerySizeWarningProps {
  readonly tabId: string
  readonly status?: EditorStatusService
}

const seenWarningsByDocs = new WeakMap<object, Map<string, Set<string>>>()

function sizeWarningSeenMap(documents: { subscribe?(listener: () => void): () => void; getSnapshot?(): { readonly documents?: readonly { readonly id: string }[] } }): Map<string, Set<string>> {
  let map = seenWarningsByDocs.get(documents)
  if (!map) {
    map = new Map()
    seenWarningsByDocs.set(documents, map)
    documents.subscribe?.(() => {
      if (map!.size === 0 || typeof documents.getSnapshot !== 'function') return
      const docs = documents.getSnapshot()?.documents
      if (!Array.isArray(docs)) return
      const openIds = new Set(docs.map(doc => doc.id))
      for (const id of [...map!.keys()]) {
        if (!openIds.has(id)) map!.delete(id)
      }
    })
  }
  return map
}

/**
 * Zero-shift Tier 2 status-bar chip + transient anchored popover when a SQL query document or active selection exceeds
 * the 1,000,000-character execute limit or approaches/exceeds the 5,000,000-character save limit. Returns `null` when
 * healthy so no phantom flex gap appears in `EditorStatus`.
 */
export default function QuerySizeWarning({ tabId, status }: QuerySizeWarningProps) {
  const { documents } = useWorkbench()
  const warning = useQuerySizeWarning(tabId, status)
  const [open, setOpen] = useState(false)
  const prevTabIdRef = useRef(tabId)

  useEffect(() => {
    const seenByTab = sizeWarningSeenMap(documents)
    if (prevTabIdRef.current !== tabId) {
      prevTabIdRef.current = tabId
      setOpen(false)
    }
    if (!warning) {
      seenByTab.delete(tabId)
      setOpen(false)
      return
    }
    let seen = seenByTab.get(tabId)
    if (!seen) {
      seen = new Set()
      seenByTab.set(tabId, seen)
    }
    if (!seen.has(warning.kind)) {
      seen.add(warning.kind)
      setOpen(true)
    }
  }, [documents, tabId, warning?.kind])

  if (!warning) return null

  const tone = warning.tone === 'error' ? 'error' : 'warning'
  const icon = tone === 'error' ? 'error' : 'warning'
  return <span className="editor-status-group editor-status-size-group">
    <StateChipPopover
      open={open}
      onOpenChange={setOpen}
      tone={tone}
      placement="above"
      align="end"
      dismissOnOutsideClick
      dismissOnModal
      triggerClassName="editor-status-action editor-status-size-warning"
      triggerTitle={warning.message}
      triggerAriaLabel={`${warning.label}. ${warning.message}`}
      triggerDataAttributes={{ 'data-kind': warning.kind }}
      triggerContent={<><Icon name={icon} /><span>{warning.label}</span></>}
      popoverClassName="query-size-warning"
      popoverRole="dialog"
      popoverAriaLabel={warning.label}
      popoverDataAttributes={{ 'data-kind': warning.kind }}
    >
      <Icon name={icon} className="state-chip-popover-icon" />
      <span className="query-size-warning-text">{warning.message}</span>
    </StateChipPopover>
    <span className="visually-hidden" role="status" aria-live="polite">{warning.announcement}</span>
  </span>
}
