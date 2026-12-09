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
  readonly suppressAutoOpen?: boolean
  readonly suppressAnnouncement?: boolean
}

/**
 * Zero-shift Tier 2 status-bar chip + transient anchored popover when a SQL query document or active selection exceeds
 * the 1,000,000-character execute limit or approaches/exceeds the 5,000,000-character save limit. Returns `null` when
 * healthy so no phantom flex gap appears in `EditorStatus`.
 */
export default function QuerySizeWarning({ tabId, status, suppressAutoOpen = false, suppressAnnouncement = false }: QuerySizeWarningProps) {
  const warning = useQuerySizeWarning(tabId, status)
  const [open, setOpen] = useState(false)
  const seenByTabRef = useRef<Map<string, Set<string>>>(new Map())
  const prevTabIdRef = useRef(tabId)

  useEffect(() => {
    if (prevTabIdRef.current !== tabId) {
      prevTabIdRef.current = tabId
      setOpen(false)
    }
    if (!warning) {
      seenByTabRef.current.delete(tabId)
      setOpen(false)
      return
    }
    if (suppressAutoOpen) {
      setOpen(false)
      return
    }
    let seen = seenByTabRef.current.get(tabId)
    if (!seen) {
      seen = new Set()
      seenByTabRef.current.set(tabId, seen)
    }
    if (!seen.has(warning.kind)) {
      seen.add(warning.kind)
      setOpen(true)
    }
  }, [tabId, warning?.kind, suppressAutoOpen])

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
    {!suppressAnnouncement && <span className="visually-hidden" role="status" aria-live="polite">{warning.announcement}</span>}
  </span>
}
