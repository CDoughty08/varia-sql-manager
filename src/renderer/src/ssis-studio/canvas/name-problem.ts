import type { SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import { validateCanvasInlineRename } from './CanvasInlineRename'

/** Why an item cannot have this name, in words for the user; null when it can. The name it already has is never refused. */
export function changedNameProblem(current: string, next: string, siblingNames: ReadonlySet<string>): string | null {
  return next.trim() === current.trim() ? null : validateCanvasInlineRename(next, siblingNames)
}

export function componentNameProblem(components: readonly SsisDataFlowComponentDto[], componentId: string, next: string): string | null {
  const component = components.find(item => item.id === componentId)
  return component ? changedNameProblem(component.name, next, new Set(components.filter(item => item !== component).map(item => item.name.toLowerCase()))) : null
}
