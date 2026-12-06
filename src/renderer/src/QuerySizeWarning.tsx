import { useEffect, useState } from 'react'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import { documentUri } from './services/documents'
import type { EditorStatusService } from './services/editor-status'
import { querySizeWarning } from './editor/size-warning'
import Icon from './Icon'

// Serialized Cross-Engine split files add two `-- #Dialect: ...` header lines (~48 chars).
const crossHeaderOverhead = 48

interface LengthSnapshot {
  readonly documentChars: number
  readonly executeChars: number
}

/**
 * Non-intrusive inline warning strip inside a SQL query tab when the document or active selection exceeds the
 * 1,000,000-character execute limit or approaches/exceeds the 5,000,000-character save limit. Reads Monaco's O(1)
 * `getValueLength()` on animation frames so typing in large scripts stays fast.
 */
export default function QuerySizeWarning({ tabId, status }: { readonly tabId: string; readonly status?: EditorStatusService }) {
  const { documents, editorStatus } = useWorkbench()
  const multiMode = useServiceSelector(documents, snapshot => snapshot.documents.find(document => document.id === tabId)?.multiMode)
  const crossView = useServiceSelector(documents, snapshot => snapshot.documents.find(document => document.id === tabId)?.crossView)
  const caret = useServiceSnapshot(status ?? editorStatus)
  const isCross = multiMode === 'cross'
  const isCrossSplit = isCross && crossView !== 'file'

  const measure = (): LengthSnapshot => {
    const primary = documents.getModel(tabId)
    const primaryLen = primary && typeof primary.getValueLength === 'function' ? primary.getValueLength() : 0
    if (!isCrossSplit) return { documentChars: primaryLen, executeChars: primaryLen }
    const secondary = documents.getSecondaryModel(tabId)
    const secondaryLen = secondary && typeof secondary.getValueLength === 'function' ? secondary.getValueLength() : 0
    return {
      documentChars: primaryLen + secondaryLen + (secondary ? crossHeaderOverhead : 0),
      executeChars: Math.max(primaryLen, secondaryLen)
    }
  }

  const [lengths, setLengths] = useState<LengthSnapshot>(measure)

  useEffect(() => {
    setLengths(measure())
    let scheduled = false
    let frameId: number | undefined
    const subscription = documents.onDidChangeContent(tabId, () => {
      if (scheduled) return
      scheduled = true
      const id = requestAnimationFrame(() => {
        scheduled = false
        frameId = undefined
        const next = measure()
        setLengths(current => current.documentChars === next.documentChars && current.executeChars === next.executeChars ? current : next)
      })
      if (scheduled) frameId = id
    })
    return () => {
      subscription.dispose()
      scheduled = false
      if (frameId !== undefined) cancelAnimationFrame(frameId)
    }
  }, [documents, tabId, isCrossSplit])

  const selectionChars = !isCross && caret?.selection?.uri === documentUri(tabId) ? caret.selection.length : undefined
  const warning = querySizeWarning({ documentChars: lengths.documentChars, executeChars: lengths.executeChars, selectionChars, crossEngine: isCross })
  if (!warning) return null

  return <div className="query-size-warning" role="status" aria-live="polite" data-tone={warning.tone} data-kind={warning.kind}>
    <Icon name={warning.tone === 'error' ? 'error' : 'warning'} />
    <span className="query-size-warning-text">{warning.message}</span>
  </div>
}
