import type { SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import { validateCanvasInlineRename } from './CanvasInlineRename'

/** Why an item cannot have this name, in words for the user; null when it can. The name it already has is never refused. */
export function changedNameProblem(current: string, next: string, siblingNames: ReadonlySet<string>): string | null {
  return next.trim() === current.trim() ? null : validateCanvasInlineRename(next, siblingNames)
}

/**
 * The component as the open Data Flow has it now. A rename gives it another RefId and leaves its id, which is the RefId it was
 * saved with, and the next save brings the id up to date, so the RefId is what an editor opened in between still knows it by.
 */
export function currentComponent(components: readonly SsisDataFlowComponentDto[], known: { readonly id: string; readonly refId?: string }): SsisDataFlowComponentDto | undefined {
  return (known.refId ? components.find(item => item.refId === known.refId) : undefined) ?? components.find(item => item.id === known.id)
}

export function componentNameProblem(components: readonly SsisDataFlowComponentDto[], known: { readonly id: string; readonly refId?: string }, next: string): string | null {
  const component = currentComponent(components, known)
  return component ? changedNameProblem(component.name, next, new Set(components.filter(item => item !== component).map(item => item.name.toLowerCase()))) : null
}
