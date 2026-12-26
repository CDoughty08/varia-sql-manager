import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { panelShown, type GridSetting, type GridSettingValue } from '../services/query-output'
import type { PanelRequest } from './ResultsService'

/** Subscribe only to this query's choice and its default, even with several grids on screen. */
export function useGridSetting<K extends GridSetting>(tabId: string, key: K): GridSettingValue<K> {
  const { output, settings } = useWorkbench()
  const choice = useServiceSelector(output, () => output.get(tabId).grid?.[key])
  return useServiceSelector(settings, snapshot => choice ?? snapshot.values[`queryResults.grid.${key}`])
}

/** Whether a side panel that is on can be seen: one folded away behind the rail's buttons cannot. */
export function usePanelShown(tabId: string, panel: PanelRequest['panel'], on: boolean): boolean {
  const { output } = useWorkbench()
  return useServiceSelector(output, () => panelShown(output.get(tabId).folded, panel, on))
}
