import { useServiceSelector, useWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import { activeWorkspacesFromSnapshot, allProjectsOf } from '../services/workspace-collection'
import { usePanePackagePlace } from './pane-package'

/** Names the package a pane describes: always, or with `onlyElsewhere` when it is not the one in front beside the pane. With `icon`, a narrow pane shows only that and names the package in its tooltip. */
export default function PanePackageName({ pane, packageId, onlyElsewhere = false, icon = false }: {
  readonly pane: 'properties' | 'columnLineage'
  readonly packageId: string
  readonly onlyElsewhere?: boolean
  readonly icon?: boolean
}) {
  const { ssisStudio } = useWorkbench()
  const place = usePanePackagePlace(pane, packageId)
  const name = useServiceSelector(ssisStudio, snapshot => {
    const workspaces = activeWorkspacesFromSnapshot(snapshot)
    return [...allProjectsOf(workspaces).flatMap(project => project.packages), ...workspaces.flatMap(ws => ws.standalonePackage ?? [])]
      .find(pkg => pkg.id === packageId)?.name
  })
  if (!name || (onlyElsewhere && place === 'front')) return null
  const text = place === 'otherWindow' ? `${name}, in another window` : name
  return <span className="ssis-pane-package" title={text}>{icon ? <><Icon name="ssis-package" /><span>{text}</span></> : text}</span>
}
