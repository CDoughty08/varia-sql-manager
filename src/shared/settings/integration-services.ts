import { liveProbes } from '../live/catalog'
import { ssisLimits, ssisRunHistoryCounts } from '../ssis/catalog'
import type { SettingDef } from './types'

/** The tree probe's and the Operations view's interval bounds come from their live catalogue entries, so the settings can
 *  never ask for what they refuse. */
const tree = liveProbes['ssis.catalogProbe'].intervalMs
const operations = liveProbes['ssis.operations.list'].intervalMs

/**
 * SQL Server Integration Services: how Varia follows the SSIS Catalog. SSMS has no such page; its Object Explorer shows
 * catalog changes made elsewhere only after Refresh, and its Active Operations dialog and catalog reports show new operations
 * only after Refresh.
 */
export const integrationServicesSettings = [
  {
    key: 'integrationServices.treeLive', page: 'integrationServices', group: 'Object Explorer', label: 'Update the SSIS Catalog in Object Explorer as it changes', type: 'boolean', default: true, varia: true,
    keywords: ['ssis', 'ssisdb', 'catalog', 'live', 'refresh', 'deploy', 'object explorer', 'tree'],
    description: 'While a connection\'s SSISDB node is open in Object Explorer, Varia checks the catalog for changes made elsewhere, such as a deployment or a new folder, project or environment, and updates only the folders that changed, keeping what is expanded and selected. The check is one small query that pauses while Object Explorer is hidden. While it is False, the tree changes only on Refresh (F5) and after Varia\'s own changes.'
  },
  {
    key: 'integrationServices.treeRefreshSeconds', page: 'integrationServices', group: 'Object Explorer', label: 'Check the catalog for changes every', type: 'integer',
    min: tree.min / 1000, max: tree.max / 1000, default: tree.default / 1000, unit: 'seconds', varia: true, enabledBy: 'integrationServices.treeLive',
    keywords: ['ssis', 'ssisdb', 'catalog', 'interval', 'seconds', 'refresh'],
    description: 'How often an open SSISDB node checks the catalog for changes. Each check reads every catalog folder, project, package, environment, variable, reference and parameter the login may see, so a large catalog on a busy server may want a longer interval.'
  },
  {
    key: 'integrationServices.operationsRefreshSeconds', page: 'integrationServices', group: 'Operations', label: 'Update Operations every', type: 'integer',
    min: operations.min / 1000, max: operations.max / 1000, default: operations.default / 1000, unit: 'seconds', varia: true,
    keywords: ['ssis', 'ssisdb', 'operations', 'active operations', 'executions', 'interval', 'refresh', 'live'],
    description: 'How often an open Integration Services Operations document reads the catalog for new operations and the open ones\' status. It pauses while the document is hidden. A busy catalog on a busy server may want a longer interval.'
  },
  {
    key: 'integrationServices.operationsWindowHours', page: 'integrationServices', group: 'Operations', label: 'Show operations created in the last', type: 'integer',
    min: 1, max: ssisLimits.operationsWindowHours, default: ssisLimits.operationsDefaultWindowHours, unit: 'hours', varia: true,
    keywords: ['ssis', 'operations', 'window', 'hours', 'history', 'executions'],
    description: 'The window a new Operations document opens on. Its Window filter changes it for that document only. The catalog keeps operations for its own retention period (365 days by default), so a longer window shows nothing older than that.'
  },
  {
    key: 'integrationServices.operationsLimit', page: 'integrationServices', group: 'Operations', label: 'Show at most', type: 'integer',
    min: 100, max: ssisLimits.operationsRows, default: ssisLimits.operationsDefaultRows, unit: 'operations', varia: true,
    keywords: ['ssis', 'operations', 'rows', 'limit', 'maximum'],
    description: 'The most operations an Operations document holds: the newest ones of its window that pass its filters, open ones first. Open documents read their window again with the new limit. The tiles count every operation the login may see, whatever this limit and the filters are.'
  },
  {
    key: 'integrationServices.confirmStop', page: 'integrationServices', group: 'Operations', label: 'Ask before Stop Operation', type: 'boolean', default: true, varia: true,
    keywords: ['ssis', 'stop', 'operation', 'confirm', 'cancel', 'package'],
    description: 'Asks before Stop Operation ends a running package or validation. The package stops after its current work; the catalog then lists it as Stopping, and Canceled once it has ended. While it is False, Stop Operation stops at once.'
  },
  {
    key: 'integrationServices.runHistoryRuns', page: 'integrationServices', group: 'Run history', label: 'Runs a package\'s run history shows', type: 'enum', varia: true,
    values: ssisRunHistoryCounts.map(value => ({ value, label: value === 'all' ? 'All' : value })), default: '50',
    keywords: ['ssis', 'package', 'runs', 'executions', 'history', 'chart', 'bars', 'last'],
    description: `How many of a package\'s newest runs its run history chart and tiles cover. All is every run the package page lists (at most ${ssisLimits.packageRuns.toLocaleString('en-US')}). The chart\'s Runs control changes it too. A run\'s page always compares the run with the package\'s ${ssisLimits.executionRuns - 1} runs before it.`
  },
  {
    key: 'integrationServices.runPageLayout', page: 'integrationServices', group: 'Run history', label: 'Run page layout', type: 'enum', varia: true,
    values: [{ value: 'auto', label: 'Auto' }, { value: 'side', label: 'Side by side' }, { value: 'stacked', label: 'Stacked' }], default: 'auto',
    keywords: ['ssis', 'execution', 'run', 'tasks', 'timeline', 'waterfall', 'layout', 'stacked', 'side by side'],
    description: 'Where a run\'s page puts the run history and the task timeline: side by side, or stacked so long task names get the whole width. Auto stacks them when the document is narrow. The Layout control on a run\'s page changes it too.'
  },
  {
    key: 'integrationServices.runHistoryExpanded', page: 'integrationServices', group: 'Run history', label: 'Expand the run history on a run\'s page', type: 'boolean', default: true, varia: true,
    keywords: ['ssis', 'execution', 'run', 'history', 'chart', 'collapse', 'expand', 'fold'],
    description: 'Whether a run\'s page shows the run history chart, or folds it to one line with the run\'s outcome against the median. Its chevron changes it for every run page.'
  },
  {
    key: 'integrationServices.runTasksExpanded', page: 'integrationServices', group: 'Run history', label: 'Expand the tasks on a run\'s page', type: 'boolean', default: true, varia: true,
    keywords: ['ssis', 'execution', 'run', 'tasks', 'timeline', 'waterfall', 'collapse', 'expand', 'fold'],
    description: 'Whether a run\'s page shows the task timeline, or folds it to one line with where the run failed. Its chevron changes it for every run page.'
  }
] as const satisfies readonly SettingDef[]
