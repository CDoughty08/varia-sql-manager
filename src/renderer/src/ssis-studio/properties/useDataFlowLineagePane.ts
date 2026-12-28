// Entering a Data Flow, or choosing a column in it, brings the Column Lineage pane to the front of its dock group; leaving it
// brings back the pane that was there, unless the user has chosen a tab in that group since.
import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { useServiceSelector } from '../../core/WorkbenchContext'
import type { WorkspaceShellHandle } from '../../dock/dock-chrome'
import type { SsisPaneId } from '../../../../shared/ssis-studio/layouts'
import type { ColumnLineageStore } from './column-lineage-store'

export interface DataFlowLineagePane {
  /** Call on every dock layout change: another tab in front of the group is the user's choice, so nothing is restored. */
  readonly layoutChanged: () => void
  /** Call when the user asks for the pane themselves: it then stays when the Data Flow is left. */
  readonly chosen: () => void
}

export function useDataFlowLineagePane(shell: RefObject<WorkspaceShellHandle<SsisPaneId> | null>, store: ColumnLineageStore): DataFlowLineagePane {
  const showSeq = useServiceSelector(store, s => s.showSeq)
  const shown = useServiceSelector(store, s => s.shownFor.length > 0)
  const lastShow = useRef(showSeq)
  const covered = useRef<string | undefined>(undefined)

  useEffect(() => {
    const handle = shell.current, api = handle?.getApi()
    if (showSeq !== lastShow.current) {
      lastShow.current = showSeq
      const before = new Map(api?.groups.map(group => [group, group.activePanel?.id]))
      // Not `raise`: the user asked for the Data Flow, so neither the keyboard nor the window in use goes to this pane.
      handle?.reveal('columnLineage', { raiseInactive: true })
      const group = api?.getPanel('columnLineage')?.group
      const front = group && before.get(group)
      if (front && front !== 'columnLineage') covered.current = front
    }
    if (shown || !covered.current) return
    const lineage = api?.getPanel('columnLineage'), peer = api?.getPanel(covered.current)
    covered.current = undefined
    // Without making the group active: the user is working in the designer.
    if (lineage && peer && peer.group === lineage.group && lineage.group.activePanel === lineage) lineage.group.model.openPanel(peer, { skipSetGroupActive: true })
  }, [showSeq, shown, shell])

  const chosen = useCallback(() => { covered.current = undefined }, [])
  const layoutChanged = useCallback(() => {
    const lineage = covered.current && shell.current?.getApi()?.getPanel('columnLineage')
    if (!lineage || lineage.group.activePanel !== lineage) covered.current = undefined
  }, [shell])
  return { layoutChanged, chosen }
}
