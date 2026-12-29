import { useEffect, useRef, type RefObject } from 'react'
import type { RowsValidation, RowValidationIssue } from '../../../shared/ssis-studio/variable-validation'
import { nextFrame } from '../core/frame'

/**
 * Puts the cursor in the field that a refused save asks for, in view, whether a button, a key, a menu or a question asked for
 * the save. A pane behind another tab or in the other workspace stays mounted but cannot take the focus: there the field gets
 * it once the pane is `visible`. `shown` ends the request.
 */
export function useRefusedField(
  section: RefObject<HTMLElement | null>,
  visible: boolean,
  refusal: RowValidationIssue | undefined,
  validation: RowsValidation,
  shown: () => void
): void {
  const wasVisible = useRef(false)
  useEffect(() => {
    if (!refusal || !visible) return
    if (!validation.byKey.get(refusal.localKey)?.[`${refusal.field}Error`]) { shown(); return }
    const focus = (): boolean => {
      const field = [...section.current?.querySelectorAll<HTMLElement>(`[data-row-field="${refusal.field}"]`) ?? []]
        .find(item => item.closest<HTMLElement>('[data-row-key]')?.dataset.rowKey === refusal.localKey)
      if (!field?.isConnected || field.checkVisibility?.({ visibilityProperty: true }) === false) return false
      field.focus()
      // Focusing what has the focus already does not scroll to it.
      field.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      shown()
      return true
    }
    // A pane that has just come to the front is drawn, and the press on its tab has moved the focus, by the next frame.
    if (wasVisible.current && focus()) return
    return nextFrame(focus)
    // Only a refusal moves the focus, not a later edit.
  }, [refusal, visible])
  useEffect(() => { wasVisible.current = visible }, [visible])
}
