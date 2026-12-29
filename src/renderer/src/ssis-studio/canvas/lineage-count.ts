import type { SsisColumnTraceDto } from '../../../../shared/ssis-studio/dataflow'
import { formatCount, plural } from '../../results/status'

export function componentCount(trace: SsisColumnTraceDto): string {
  const count = trace.highlightedComponentIds.length
  return `${formatCount(count)} ${plural(count, 'component')}`
}
