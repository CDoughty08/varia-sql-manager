import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { highlightColors } from '../grid/highlights'
import { outputRun } from './output-target'

/**
 * Highlight Rows (its key and each colour of the grid menu's Highlight submenu), Clear Highlight and Clear All Highlights
 * (HighlightsService). They act on the menu's grid, else the focused one, and only once its result has every row.
 */
export function highlightsContribution({ commands, highlights, menuTargets, results, documents }: Pick<Workbench, 'commands' | 'highlights' | 'menuTargets' | 'results' | 'documents'>): Disposable {
  /** The colour Highlight Rows applies: the last one picked from the submenu. */
  let last = 1
  const targetOf = (args?: CommandArgs) => {
    const grid = outputRun({ results, documents, menuTargets }, args)?.grid
    return grid && highlights.canHighlight(grid.tabId, grid.key) ? grid : undefined
  }
  const canClear = (args?: CommandArgs) => {
    const target = targetOf(args)
    return !!target && highlights.hasHighlights(target.tabId, target.key)
  }
  const highlight = (color: () => number) => ({
    when: (args?: CommandArgs) => !!targetOf(args),
    run: async (args?: CommandArgs) => { const target = targetOf(args); if (target) await highlights.highlight(target.tabId, target.key, color()) }
  })
  const registrations = [
    commands.register('output.highlightRows', highlight(() => last)),
    ...highlightColors.map((color, index) => commands.register(`output.highlight${color[0].toUpperCase()}${color.slice(1)}` as 'output.highlightYellow', highlight(() => (last = index + 1)))),
    commands.register('output.clearHighlight', { ...highlight(() => 0), when: canClear }),
    commands.register('output.clearAllHighlights', {
      when: canClear,
      run: args => { const target = targetOf(args); if (target) highlights.clear(target.tabId, target.key) }
    })
  ]
  return { dispose: () => { for (const registration of registrations) registration.dispose() } }
}
