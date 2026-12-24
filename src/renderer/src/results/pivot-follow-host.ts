import type { QueryOutputService } from '../services/query-output'
import type { PivotFollowHost, ResultsLayout } from './PivotService'

interface Host {
  readonly output: Pick<QueryOutputService, 'get' | 'onScreen' | 'subscribe'>
  readonly settings: { get(key: 'queryResults.grid.layout'): ResultsLayout; subscribe(listener: () => void): () => void }
}

/** Follow each displayed Results view, including a stack of collapsed captions with no mounted grids. */
export function pivotFollowHost({ settings, output }: Host): PivotFollowHost {
  const layout = () => settings.get('queryResults.grid.layout')
  return {
    layout: tabId => output.get(tabId).grid?.layout ?? layout(),
    resultsShowing: tabId => output.onScreen(tabId, 'results'),
    onLayout: listener => {
      let mode = layout()
      const stopSettings = settings.subscribe(() => {
        const next = layout()
        if (next !== mode) { mode = next; listener() }
      })
      const stopOutput = output.subscribe(listener)
      return () => { stopSettings(); stopOutput() }
    }
  }
}
