import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { toolGrid } from './output-target'

function loadingTarget(sources: Pick<Workbench, 'results' | 'documents' | 'menuTargets'>, available: (tabId: string, key: string) => boolean) {
  const targetOf = (args?: CommandArgs) => {
    const grid = toolGrid(sources, args)
    return grid && available(grid.tabId, grid.key) ? grid : undefined
  }
  const targetState = (args?: CommandArgs) => {
    // A windowed result belongs to BigQuery even when the SQL Server editor of a Cross-Engine query has focus.
    const grid = toolGrid(sources, args)
    return grid?.set.handle.getSnapshot().residence === 'remote' ? { activeDocumentProvider: 'bigquery' as const } : {}
  }
  return { targetOf, targetState }
}

/**
 * Load Result into Memory: reads a windowed BigQuery result of a finished run into result memory, in place
 * (ResultsService.loadIntoMemory). It acts on the menu's grid, else the focused one, else (from the toolbar's ⋯ or the
 * palette) the grid that last had the focus in the named or active query tab. Run while that result loads, it does nothing:
 * the grid's strip offers Stop.
 */
export function loadIntoMemoryContribution({ commands, results, documents, menuTargets }: Pick<Workbench, 'commands' | 'results' | 'documents' | 'menuTargets'>): Disposable {
  const { targetOf, targetState } = loadingTarget({ results, documents, menuTargets }, (tabId, key) => results.canLoadIntoMemory(tabId, key))
  return commands.register('output.loadIntoMemory', {
    targetState,
    when: (args?: CommandArgs) => !!targetOf(args),
    run: async (args?: CommandArgs) => {
      const target = targetOf(args)
      if (!target) return
      const refused = await results.loadIntoMemory(target.tabId, target.key)
      if (refused && results.currentEntry(target.tabId, target.key)?.handle === target.set.handle) results.announce(target.tabId, refused)
    }
  })
}

/**
 * Load Sample…: opens Load sample's dialog (docs/bigquery.md, Load a sample) for a windowed BigQuery result of a finished run,
 * the same target Load Result into Memory takes. Its grid's strip offers it too when the result is too large to load.
 */
export function loadSampleContribution({ commands, results, documents, menuTargets, sampleDialog }: Pick<Workbench, 'commands' | 'results' | 'documents' | 'menuTargets' | 'sampleDialog'>): Disposable {
  const { targetOf, targetState } = loadingTarget({ results, documents, menuTargets }, (tabId, key) => results.canLoadSample(tabId, key))
  return commands.register('output.loadSample', {
    targetState,
    when: (args?: CommandArgs) => !!targetOf(args),
    run: (args?: CommandArgs) => {
      const target = targetOf(args)
      if (target) sampleDialog.open(target.tabId, target.key)
    }
  })
}
