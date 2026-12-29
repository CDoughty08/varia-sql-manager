// Shared scripts list the Script Components that use them by their path in the package, which a saved rename changes.
import type { SsisDataFlowGraphDto } from '../../../../shared/ssis-studio/dataflow'
import type { SsisEventHandlerDto, SsisExecutableDto, SsisPackageGraphDto } from '../../../../shared/ssis-studio/graph'
import type { SsisServiceHost } from './types'
import { sharedScriptsForSolution } from './workspace-collection'

type IsGone = (targetId: string) => boolean

/** The components of this Data Flow Task that it no longer has. */
export const isMissingFrom = ({ taskRefId, components }: SsisDataFlowGraphDto): IsGone => targetId => targetId.startsWith(`${taskRefId}\\`) && !components.some(item => item.refId === targetId)

/** The components of a Data Flow Task that the package no longer has under this path. */
export function isOutsideDataFlows({ executables, eventHandlers }: Pick<SsisPackageGraphDto, 'executables' | 'eventHandlers'>): IsGone {
  const flows: string[] = []
  const visit = (items: readonly (SsisExecutableDto | SsisEventHandlerDto)[]): void => {
    for (const item of items) {
      if ('hasDataFlow' in item && item.hasDataFlow) flows.push(`${item.refId}\\`)
      visit([...item.executables, ...'eventHandlers' in item ? item.eventHandlers ?? [] : []])
    }
  }
  visit([...executables, ...eventHandlers])
  return targetId => !flows.some(flow => targetId.startsWith(flow))
}

export function refreshAfterRename(host: SsisServiceHost, packageId: string, isGone: IsGone): void {
  const solution = host.solutionForPackage(packageId)
  const saved = solution?.projects.flatMap(project => project.packages).find(item => item.id === packageId) ?? solution?.standalonePackage
  if (!solution || !saved) return
  const nameOf = (name: string) => name.toLowerCase().replace(/\.dtsx$/, '')
  const renamed = sharedScriptsForSolution(host.getSnapshot(), solution.solutionId).some(script => script.usages.some(usage =>
    usage.kind === 'scriptComponent' && nameOf(usage.packageName) === nameOf(saved.name) && isGone(usage.targetId)))
  if (renamed) void host.refreshSharedScripts(solution.solutionId)
}
