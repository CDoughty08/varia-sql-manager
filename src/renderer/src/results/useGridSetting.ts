import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import type { GridSetting, GridSettingValue } from '../services/query-output'

/** Subscribe only to this query's choice and its default, even with several grids on screen. */
export function useGridSetting<K extends GridSetting>(tabId: string, key: K): GridSettingValue<K> {
  const { output, settings } = useWorkbench()
  const choice = useServiceSelector(output, () => output.get(tabId).grid?.[key])
  return useServiceSelector(settings, snapshot => choice ?? snapshot.values[`queryResults.grid.${key}`])
}
