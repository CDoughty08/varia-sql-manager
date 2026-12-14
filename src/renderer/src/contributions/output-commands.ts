import type { CommandArgs } from '../core/types'
import type { Workbench } from '../core/workbench'
import { isQueryDocument, documentProvider } from '../documents'
import { isSummaryActive, type OutputViewName } from '../results/ResultsService'
import { dismissOutput, focusOutput, focusQuery, focusedOutputOwner } from './output-focus'
import { currentGrid } from './output-target'

type Host = Pick<Workbench, 'commands' | 'documents' | 'queries' | 'results' | 'output' | 'notifications'> & Partial<Pick<Workbench, 'editorGroups'>>
type Action = OutputViewName | 'toggle' | 'position' | 'switch'

/** Window menu, palette and keyboard commands resolve an owner even on a fresh query or isolated estimate. */
export function outputCommands(host: Host) {
  const { commands, documents, output, results, notifications } = host
  const query = (args?: CommandArgs) => {
    const grid = args?.target?.kind === 'output' ? args.target : undefined
    if (args?.target && !grid && !args.tabId) return undefined
    const explicit = args?.tabId ?? grid?.tabId ?? args?.savedResult?.tabId
    if (explicit === undefined && (args?.outputQueryId !== undefined || args?.outputEntry !== undefined)) return undefined
    const tabId = explicit ?? focusedOutputOwner() ?? documents.getSnapshot().activeId
    const tab = documents.get(tabId)
    if (!tab || !isQueryDocument(tab) || grid && tabId !== grid.tabId || args?.savedResult && tabId !== args.savedResult.tabId) return undefined
    for (const queryId of [args?.outputQueryId, grid?.queryId]) {
      if (queryId !== undefined && queryId !== results.getSnapshot()[tabId]?.queryId) return undefined
    }
    if (grid?.view === 'grid' && (!grid.entry || !currentGrid(results, tabId, grid.entry, grid))) return undefined
    if (args?.outputEntry === null && (grid?.view === 'grid' || !isSummaryActive(results.getSnapshot()[tabId]))) return undefined
    if (args?.outputEntry && (grid?.view === 'grid' && grid.entry !== args.outputEntry.key || !currentGrid(results, tabId, args.outputEntry.key, args.outputEntry))) return undefined
    return tab
  }
  const targetState = (args?: CommandArgs) => {
    const tab = query(args), state = tab && output.get(tab.id)
    return {
      activeDocumentIsQuery: !!tab, activeDocumentProvider: documentProvider(tab), outputPaneVisible: !!state?.shown,
      hasExecutionPlan: !!state?.available.includes('plan'), hasClientStatistics: !!state?.available.includes('statistics')
    }
  }
  const unavailable = (action: Action, args?: CommandArgs) => {
    const tab = query(args)
    if (!tab) return 'Open a query first.'
    if (action === 'position' && tab.multiMode === 'cross') return 'Cross-Engine queries always show output below both editors.'
    if ((action === 'plan' || action === 'statistics') && !output.get(tab.id).available.includes(action)) {
      const unsupported = tab.multiMode === 'cross' ? 'Cross-Engine' : tab.multiMode ? 'Multi-Server' : documentProvider(tab) === 'bigquery' ? 'BigQuery' : undefined
      if (unsupported) return unsupported + (action === 'plan'
        ? ' queries cannot capture or estimate execution plans.'
        : ' queries cannot collect client statistics.')
      return action === 'plan'
        ? 'Use Include Actual Execution Plan, Include Live Execution Plan or Display Estimated Execution Plan.'
        : 'Execute a query with Include Client Statistics enabled.'
    }
    return undefined
  }
  const command = (action: Action) => ({
    capture: (args?: CommandArgs) => {
      const tab = query(args)
      return tab ? { ...args, tabId: tab.id } : args
    },
    targetState,
    when: (args?: CommandArgs) => !unavailable(action, args),
    unavailable: (args?: CommandArgs) => unavailable(action, args),
    run: (args?: CommandArgs) => {
      const tab = query(args)
      if (!tab || unavailable(action, args)) return
      const tabId = tab.id, inside = focusedOutputOwner() === tabId
      if (action === 'position') { output.togglePosition(tabId); return }
      if (action === 'toggle' && output.get(tabId).shown) {
        dismissOutput(output.root(tabId))
        output.hide(tabId)
        if (inside) focusQuery(host, tabId)
        return
      }
      if (action === 'switch' && inside) {
        dismissOutput(output.root(tabId))
        focusQuery(host, tabId)
        return
      }
      const source = args?.savedResult
      const current = () => query(args)?.id === tabId && (!source || results.hasSaveSource(source))
      const view = action === 'toggle' || action === 'switch' ? undefined : action
      if (!current() || !output.reveal(tabId, view, current)) {
        if (source && !current()) notifications.notify({ severity: 'info', message: 'The original result is no longer available.' })
        return
      }
      if (action === 'switch') focusOutput(host, tabId)
      else if (inside) focusOutput(host, tabId, 'fallback')
    }
  })
  return [
    commands.register('window.results', command('results')),
    commands.register('window.messages', command('messages')),
    commands.register('window.plan', command('plan')),
    commands.register('window.statistics', command('statistics')),
    commands.register('view.toggleResultsPane', command('toggle')),
    commands.register('view.toggleOutputPosition', command('position')),
    commands.register('window.switchPane', command('switch'))
  ]
}
