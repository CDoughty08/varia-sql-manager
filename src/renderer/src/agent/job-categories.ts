// SQL Server Agent job categories in the renderer (docs/sql-server-agent.md › Job categories): the categories each connection's last
// `agentJobCategories` read found, Object Explorer's Filter by category › items (built when the menu opens, so the read runs as the Jobs
// folder is selected and again on each open), macOS's Filter by Category… picker, and Change Category…, which opens Job Activity Monitor's
// form for one job row (several jobs change from the monitor itself). Failures are values; nothing throws into the menus.
import { filteredCategory, jobCategoriesDescribe, jobCategoryText, withCategory, type AgentJobCategory } from '../../../shared/agent/categories'
import type { VariaApi } from '../../../shared/contracts'
import type { DynamicSubmenu } from '../../../shared/commands/menus'
import type { CommandService } from '../core/commands'
import type { CommandArgs, Disposable } from '../core/types'
import type { ExplorerService } from '../explorer/ExplorerService'
import type { VisibleRows } from '../explorer/tree-model'
import type { ConnectionService } from '../services/connections'
import type { QuickInputService } from '../quickinput/QuickInputService'
import type { DocumentService } from '../services/documents'
import type { DynamicMenuItem } from '../menus/resolve'
import { explorerNodeOf, type ExplorerMenuNode } from '../menus/targets'
import type { JobActivityService } from './JobActivityService'

/** One connection's categories: still reading, read (with when), or why the read failed. */
export type CategoriesEntry =
  | { readonly state: 'reading'; readonly categories?: readonly AgentJobCategory[] }
  | { readonly state: 'ready'; readonly categories: readonly AgentJobCategory[]; readonly truncated?: true; readonly at: number }
  | { readonly state: 'failed'; readonly error: string; readonly categories?: readonly AgentJobCategory[] }

/** How long a read stands before a menu opening reads again: the folder's own live view relists jobs, not categories. */
export const categoriesFreshMs = 2_000

export class JobCategoriesService {
  private readonly entries = new Map<string, CategoriesEntry>()
  private readonly reads = new Map<string, Promise<CategoriesEntry>>()
  /** Each read's own token: one forgotten (its connection closed) or replaced does not write its entry back. */
  private readonly tokens = new Map<string, object>()
  constructor(private readonly options: {
    readonly api: Pick<VariaApi, 'describeObject'>
    readonly newId?: () => string
    readonly now?: () => number
  }) {}

  get(connectionId: string): CategoriesEntry | undefined { return this.entries.get(connectionId) }

  /** Reads the categories again unless a read is on its way or one finished within `categoriesFreshMs`. */
  ensure(connectionId: string): Promise<CategoriesEntry> {
    const entry = this.entries.get(connectionId), now = (this.options.now ?? Date.now)()
    if (entry?.state === 'ready' && now - entry.at < categoriesFreshMs) return Promise.resolve(entry)
    return this.read(connectionId)
  }

  /** Reads the categories; a read already on its way is shared. */
  read(connectionId: string): Promise<CategoriesEntry> {
    const pending = this.reads.get(connectionId)
    if (pending) return pending
    const before = this.entries.get(connectionId)
    this.entries.set(connectionId, { state: 'reading', ...before?.categories ? { categories: before.categories } : {} })
    const token = {}
    this.tokens.set(connectionId, token)
    const run = (async (): Promise<CategoriesEntry> => {
      let entry: CategoriesEntry
      try {
        const result = await this.options.api.describeObject({ connectionId, requestId: (this.options.newId ?? (() => crypto.randomUUID()))(), dialog: jobCategoriesDescribe, target: { kind: 'agent' } })
        const model = result.ok ? result.value.agentJobCategories : undefined
        const error = !result.ok ? result.error : result.value.error?.message
        entry = model && !error
          ? { state: 'ready', categories: model.categories, ...model.truncated ? { truncated: true as const } : {}, at: (this.options.now ?? Date.now)() }
          : { state: 'failed', error: error ?? 'The job categories could not be read.', ...before?.categories ? { categories: before.categories } : {} }
      } catch (thrown) {
        entry = { state: 'failed', error: thrown instanceof Error ? thrown.message : String(thrown), ...before?.categories ? { categories: before.categories } : {} }
      }
      // A connection forgotten while its read was on its way stays forgotten.
      if (this.tokens.get(connectionId) === token) {
        this.entries.set(connectionId, entry)
        this.reads.delete(connectionId)
        this.tokens.delete(connectionId)
      }
      return entry
    })()
    this.reads.set(connectionId, run)
    return run
  }

  /** A connection that closed: its categories are not kept. */
  forget(connectionId: string): void { this.entries.delete(connectionId); this.reads.delete(connectionId); this.tokens.delete(connectionId) }
  /** Forgets every connection `open` no longer knows. */
  forgetClosed(open: (connectionId: string) => boolean): void { for (const id of [...this.entries.keys()]) if (!open(id)) this.forget(id) }
}

/** After Change category: Object Explorer's Jobs folder, if listed, reloads with the new categories, and Filter by category reads its counts again. */
export function categoriesChanged(explorer: Pick<ExplorerService, 'folderNode' | 'reconcile'>, categories: JobCategoriesService, connectionId: string): void {
  const folder = explorer.folderNode(connectionId, { kind: 'agent' }, 'agentJobs')
  if (folder !== undefined) explorer.reconcile(folder, { background: true })
  void categories.read(connectionId)
}

/** The connections whose Jobs folder is a row in the tree now (not lost), each once. */
export function shownJobsFolders(rows: Pick<VisibleRows, 'count' | 'nodes'>): string[] {
  const shown = new Set<string>()
  for (let at = 0; at < rows.count; at++) {
    const node = rows.nodes[at]
    if (node && node.kind === 'folder' && node.folder === 'agentJobs' && !node.lost) shown.add(node.connectionId)
  }
  return [...shown]
}

/** Reads a connection's categories once as its Jobs folder first shows in the tree, and again (when stale) as the folder is selected, so Filter
 *  by category › lists them when it opens: a menu is resolved as it opens and an open one is not resolved again. A closed connection's are forgotten. */
export function followJobCategories(
  explorer: Pick<ExplorerService, 'subscribe' | 'getSnapshot' | 'menuNode'>,
  connections: Pick<ConnectionService, 'subscribe' | 'get' | 'isLiveSqlServer'>,
  categories: JobCategoriesService
): Disposable {
  let selected: number | undefined, rows: VisibleRows | undefined
  const shown = new Set<string>()
  const stops = [
    explorer.subscribe(() => {
      const snapshot = explorer.getSnapshot()
      if (snapshot.rows !== rows) {
        rows = snapshot.rows
        for (const connectionId of shownJobsFolders(snapshot.rows)) {
          if (shown.has(connectionId) || !connections.isLiveSqlServer(connectionId)) continue
          shown.add(connectionId)
          void categories.ensure(connectionId)
        }
      }
      if (snapshot.selected === selected) return
      selected = snapshot.selected
      const node = explorer.menuNode(snapshot.selected)
      if (node && !node.lost && node.kind === 'folder' && node.folder === 'agentJobs' && connections.isLiveSqlServer(node.connectionId)) void categories.ensure(node.connectionId)
    }),
    connections.subscribe(() => {
      const open = (id: string) => !!connections.get(id)
      categories.forgetClosed(open)
      for (const id of [...shown]) if (!open(id)) shown.delete(id)
    })
  ]
  return { dispose: () => stops.forEach(stop => stop()) }
}

/** A picker row's description: how many jobs, and whether it is the folder's filter now. */
const countText = (jobs: number, current: boolean) => `${jobs} ${jobs === 1 ? 'job' : 'jobs'}${current ? ' · current' : ''}`
/** All categories' picker id: U+0000 cannot be in a category name (sysname, and `ident` refuses it). */
const allId = '\u0000all'

/** The Jobs folder a menu's node is, if it is a live one. */
const jobsFolderOf = (args: CommandArgs | undefined): ExplorerMenuNode | undefined => {
  const node = explorerNodeOf(args)
  return node && !node.lost && node.kind === 'folder' && node.folder === 'agentJobs' ? node : undefined
}

/** Filter by category ›'s items: All categories, then each category with its job count, the filtered one checked; while there is no read
 *  yet one disabled item says so. Opening the menu reads the categories again for its next opening. */
export function filterByCategoryItems(entry: CategoriesEntry | undefined, current: string | undefined, args: CommandArgs | undefined, custom = false): readonly DynamicMenuItem[] {
  const item = (key: string, title: string, name: string | null, checked: boolean, enabled = true): DynamicMenuItem => ({
    kind: 'command', key, id: 'explorer.setJobCategoryFilter', title, mnemonic: null, icon: null, radio: true, checked, enabled, args: { ...args, jobCategory: { name } }
  })
  const note = (key: string, title: string): DynamicMenuItem => ({ kind: 'command', key, id: 'explorer.setJobCategoryFilter', title, mnemonic: null, icon: null, enabled: false })
  const categories = entry?.categories
  if (!categories) return [note('state', entry?.state === 'failed' ? entry.error : jobCategoryText.reading)]
  const total = categories.reduce((sum, category) => sum + category.jobs, 0)
  // A Contains or Does not contain filter from Filter Settings checks no item: choosing one replaces it.
  const items: DynamicMenuItem[] = [item('all', `${jobCategoryText.allCategories} (${total})`, null, current === undefined && !custom), ...custom ? [note('custom', jobCategoryText.customFilter)] : [], { kind: 'separator' }]
  if (!categories.length) items.push(note('none', jobCategoryText.none))
  // A filter on a category the read does not list (dropped since, or typed in Filter Settings) still shows, checked.
  if (current !== undefined && !categories.some(category => category.name === current)) items.push(item(`c:${current}`, `${current} (0)`, current, true))
  for (const category of categories) items.push(item(`c:${category.name}`, `${category.name} (${category.jobs})`, category.name, category.name === current))
  if (entry.state === 'ready' && entry.truncated) items.push({ kind: 'separator' }, note('truncated', jobCategoryText.truncated))
  // The last categories read stay listed through a failed read, which says so.
  if (entry.state === 'failed') items.push({ kind: 'separator' }, note('failed', entry.error))
  return items
}

/** The dynamic submenu's provider, for MenuService. */
export function jobCategoryMenuProviders(categories: JobCategoriesService, explorer: Pick<ExplorerService, 'filter'>): { readonly [K in DynamicSubmenu]?: (args?: CommandArgs) => readonly DynamicMenuItem[] } {
  return {
    agentJobCategories: args => {
      const folder = jobsFolderOf(args)
      if (!folder) return []
      const entry = categories.get(folder.connectionId)
      void categories.ensure(folder.connectionId)
      const filter = explorer.filter(folder.id)
      return filterByCategoryItems(entry, filteredCategory(filter), args, !!filter?.category && filter.category.op !== 'equals')
    }
  }
}

/** The job Change Category… acts on from Object Explorer (one job row), or why it cannot: several jobs change from Job Activity Monitor. */
export function explorerJobFor(explorer: Pick<ExplorerService, 'listedJob'>, node: ExplorerMenuNode | undefined): { readonly job: { readonly id: string; readonly name: string; readonly category?: string } } | { readonly why: string } {
  const job = node && !node.lost ? explorer.listedJob(node.id) : undefined
  return job ? { job } : { why: 'Select a job in Object Explorer, or select several in Job Activity Monitor.' }
}

export interface JobCategoryContributionDeps {
  readonly commands: CommandService
  readonly documents: Pick<DocumentService, 'focusActive'>
  readonly explorer: Pick<ExplorerService, 'filter' | 'setFilter' | 'listedJob'>
  readonly jobActivity: Pick<JobActivityService, 'open' | 'openForm'>
  readonly quickInput: Pick<QuickInputService, 'show'>
  readonly categories: JobCategoriesService
}

/** Filter by category's item command, macOS's (and the palette's) Filter Jobs by Category…, and Object Explorer's Change Category…. */
export function jobCategoryContribution({ commands, documents, explorer, jobActivity, quickInput, categories }: JobCategoryContributionDeps): Disposable {
  const folderFor = (args?: CommandArgs): ExplorerMenuNode | undefined => jobsFolderOf(args)
  const apply = (folder: ExplorerMenuNode, name: string | null) => {
    try { explorer.setFilter(folder.id, withCategory(explorer.filter(folder.id), name ?? undefined)) }
    catch (error) { commands.reportError(error instanceof Error ? error.message : 'The filter could not be set.') }
  }
  const registrations = [
    commands.register('explorer.setJobCategoryFilter', {
      when: args => !!folderFor(args) && args?.jobCategory !== undefined,
      run: args => { const folder = folderFor(args); if (folder && args?.jobCategory) apply(folder, args.jobCategory.name) }
    }),
    commands.register('explorer.filterJobsByCategory', {
      when: args => !!folderFor(args),
      run: args => {
        const folder = folderFor(args)
        if (!folder) return
        const current = filteredCategory(explorer.filter(folder.id))
        quickInput.show({
          ariaLabel: 'Filter Jobs by Category', title: 'Filter Jobs by Category', placeholder: 'Select a job category', noun: 'categories', sort: 'none',
          items: async () => {
            const entry = await categories.ensure(folder.connectionId)
            if (entry.state === 'failed') throw new Error(entry.error)
            const list = entry.categories ?? []
            const total = list.reduce((sum, category) => sum + category.jobs, 0)
            return [
              { id: allId, label: jobCategoryText.allCategories, description: countText(total, current === undefined) },
              ...list.map(category => ({ id: category.name, label: category.name, description: countText(category.jobs, category.name === current) }))
            ]
          },
          onDidAccept: item => apply(folder, item.id === allId ? null : item.id)
        })
      }
    }),
    commands.register('explorer.changeJobCategory', {
      when: args => { const node = explorerNodeOf(args); return !!node && !node.lost && node.kind === 'agentJob' },
      unavailable: args => { const found = explorerJobFor(explorer, explorerNodeOf(args)); return 'why' in found ? found.why : undefined },
      run: async args => {
        const node = explorerNodeOf(args), found = explorerJobFor(explorer, node)
        if (!node || 'why' in found) { commands.reportError('why' in found ? found.why : 'Select a job in Object Explorer.'); return }
        const { job } = found
        const id = jobActivity.open(node.connectionId)
        documents.focusActive()
        const refused = await jobActivity.openForm(id, 'changeCategory', [{ id: job.id, name: job.name, status: '', lastRun: '', ...job.category !== undefined ? { category: job.category } : {} }])
        if (refused) commands.reportError(refused)
      }
    })
  ]
  return { dispose: () => { for (const registration of registrations) registration.dispose() } }
}
