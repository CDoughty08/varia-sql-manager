import type { IconId } from '../../../shared/icons'
import type { SsisRecentView, SsisWorkspaceSnapshot } from '../../../shared/ssis-studio/contracts'

/** The icon of something that opens in Solution Explorer, open or in a list of recent ones. */
export function solutionIcon(kind: SsisWorkspaceSnapshot['kind'] | SsisRecentView['kind']): IconId {
  if (kind === 'standalone' || kind === 'dtsx') return 'ssis-package'
  return kind === 'project' || kind === 'dtproj' ? 'ssis-project' : 'ssis-solution'
}
