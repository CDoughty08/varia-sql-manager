import { useEffect, useRef, type RefObject } from 'react'
import type { RowsValidation, RowValidationIssue } from '../../../shared/ssis-studio/variable-validation'
import { nextFrame } from '../core/frame'

interface RefusedFieldActions {
  readonly clearFilters: () => void
  /** The field has had its focus: the request is done. */
  readonly shown: () => void
}

/**
 * Gives the focus to the field that a refused save names, clearing filters that hide its row. A pane behind another tab
 * or in the other workspace stays mounted but cannot take the focus: there the field gets it once the pane is `visible`.
 */
export function useRefusedField(
  section: RefObject<HTMLElement | null>,
  visible: boolean,
  refusal: RowValidationIssue | undefined,
  validation: RowsValidation,
  drawn: readonly { readonly localKey: string }[],
  { clearFilters, shown }: RefusedFieldActions
): void {
  const filtered = !!refusal && !drawn.some(row => row.localKey === refusal.localKey)
  const wasVisible = useRef(false)
  useEffect(() => {
    if (!refusal) return
    // A row edited while the save ran has no mark.
    if (!validation.byKey.get(refusal.localKey)?.[`${refusal.field}Error`]) { shown(); return }
    // This runs again once the row is drawn.
    if (filtered) { clearFilters(); return }
    if (!visible) return
    const focus = (): boolean => {
      const field = [...section.current?.querySelectorAll<HTMLElement>(`[data-row-field="${refusal.field}"]`) ?? []]
        .find(item => item.closest<HTMLElement>('[data-row-key]')?.dataset.rowKey === refusal.localKey)
      if (!field?.isConnected || field.checkVisibility?.({ visibilityProperty: true }) === false) return false
      field.focus()
      shown()
      return true
    }
    // A pane that has just come to the front is drawn, and the press on its tab has moved the focus, by the next frame.
    if (wasVisible.current && focus()) return
    return nextFrame(focus)
    // Only a refusal moves the focus, not a later edit.
  }, [refusal, filtered, visible])
  useEffect(() => { wasVisible.current = visible }, [visible])
}
