// SQL Server Agent job categories (docs/sql-server-agent.md › Job categories): the `agentJobCategories` describe's model, Change Category…'s
// request for one job (`changeJobCategory`: AG-2's identity guard, then sp_update_job @category_name as a parameter; C# re-checks it in
// ActionService.ValidateAgent), the plan for each selected job, and Object Explorer's Filter by category rules. No React here.
import { z } from 'zod'
import type { ObjectRef } from '../explorer/refs.ts'
import type { ExplorerFilter } from '../explorer/refs.ts'
import { ident } from '../explorer/schema.ts'
import type { BulkJobPlan } from './bulk.ts'

/** The describe that lists the categories (src/shared/actions/catalog.ts factDescribeSpecs). */
export const jobCategoriesDescribe = 'agentJobCategories' as const

/** One job category as msdb names it, with the jobs the login may see in it (sysjobs_view filters by role). */
export interface AgentJobCategory { readonly name: string; readonly jobs: number }
/** `agentJobCategories`' answer: every job category by name; `truncated` when the read stopped at its cap. */
export interface AgentJobCategoriesModel { readonly categories: readonly AgentJobCategory[]; readonly truncated?: true }

/** actions.execute's Change Category of one job: the job by name and the identity its list read, and the category's name. */
export interface ChangeJobCategoryRequest {
  readonly action: 'changeJobCategory'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef
  readonly agentIdentity: { readonly jobId: string }
  readonly jobCategory: string
}
export const changeJobCategoryRequestSchema = z.object({
  action: z.literal('changeJobCategory'), connectionId: z.uuid(), requestId: z.uuid(),
  target: z.object({ kind: z.literal('agentJob'), name: ident }).strict(),
  agentIdentity: z.object({ jobId: z.guid() }).strict(),
  jobCategory: ident
}).strict() satisfies z.ZodType<ChangeJobCategoryRequest>

export const jobCategoryText = {
  title: (jobs: number) => `Change the category of ${jobs} ${jobs === 1 ? 'job' : 'jobs'}`,
  hint: 'Check each job below before you change it: nothing is sent until you press Change. One request per job; a refusal stops only that job.',
  empty: 'Choose a category.',
  noChange: 'Every selected job is already in this category.',
  same: (category: string) => `Already in ${category}`,
  skipped: 'Already in this category: skipped',
  done: (category: string) => `Category set to ${category}`,
  apply: (jobs: number) => `Change ${jobs} ${jobs === 1 ? 'job' : 'jobs'}`,
  unknown: 'Not read',
  allCategories: 'All categories',
  reading: 'Reading categories…',
  none: 'No job categories',
  truncated: 'More categories than shown: use Filter Settings…'
} as const

/** Change Category for one job: nothing to send when its list already shows exactly that category. */
export function categoryPlan(job: { readonly category?: string }, category: string): BulkJobPlan<string> {
  if (job.category === category) return { state: 'done', message: jobCategoryText.same(category) }
  return { send: category }
}

/** How many of `jobs` Change would send a request for. */
export const categoryChanges = (jobs: readonly { readonly category?: string }[], category: string): number =>
  category ? jobs.filter(job => job.category !== category).length : 0

/** Why Change is not offered, or undefined when it is. */
export function categoryUnavailable(jobs: readonly { readonly category?: string }[], category: string): string | undefined {
  if (!category) return jobCategoryText.empty
  if (!categoryChanges(jobs, category)) return jobCategoryText.noChange
  return undefined
}

/** The category a Jobs folder's filter picks (Equals), which Filter by category marks; undefined for none or another operator. */
export const filteredCategory = (filter: ExplorerFilter | undefined): string | undefined =>
  filter?.category?.op === 'equals' ? filter.category.value : undefined

/** The folder's filter with its category part set to `category` (Equals), or removed (All categories), keeping every other part. */
export function withCategory(filter: ExplorerFilter | undefined, category: string | undefined): ExplorerFilter | undefined {
  const { category: _dropped, ...rest } = filter ?? {}
  const next: ExplorerFilter = category === undefined ? rest : { ...rest, category: { op: 'equals', value: category } }
  return Object.keys(next).length ? next : undefined
}

// --- Commands -----------------------------------------------------------------------------------------------------

export type JobCategoryCommandId = 'agent.changeJobCategory' | 'explorer.changeJobCategory' | 'explorer.setJobCategoryFilter' | 'explorer.filterJobsByCategory'
/** A command catalogue entry, in the shape of `CommandDescriptor`. */
export interface JobCategoryCommandEntry {
  readonly title: string
  readonly category: 'SQL Server Agent' | 'Object Explorer'
  readonly icon: 'tag' | 'filter'
  readonly keywords: readonly string[]
  readonly precondition: string
  readonly unavailableHint: string
  readonly palette?: false
  readonly menus?: readonly { readonly menu: 'explorer.context' | 'agent.jobs.context'; readonly title?: string; readonly group: string; readonly order: number; readonly mnemonic?: string; readonly when?: string; readonly platforms?: readonly ('win32' | 'linux' | 'darwin')[] }[]
}
const jobsFolder = "explorerNode == 'folder' && explorerFolder == 'agentJobs' && !explorerServerLost"
/**
 * Change Category… on a job row and on the Jobs folder (every job it lists) in Object Explorer, which opens Job Activity Monitor's form for
 * those jobs, and on the monitor's selected jobs; Filter by category ›'s items (src/renderer/src/agent/job-categories.ts) and macOS's
 * Filter by Category…, whose native menu cannot list the categories when it opens.
 */
export function jobCategoryCommandEntries(): { readonly [K in JobCategoryCommandId]: JobCategoryCommandEntry } {
  return {
    'agent.changeJobCategory': {
      title: 'Change Job Category…', category: 'SQL Server Agent', icon: 'tag', keywords: ['agent', 'job', 'jobs', 'category', 'categories', 'change', 'move', 'bulk'],
      precondition: 'backendReady && activeDocumentIsJobActivity', unavailableHint: 'Select jobs in Job Activity Monitor first.',
      menus: [{ menu: 'agent.jobs.context', group: '3_state', order: 3, title: 'Change Category…', mnemonic: 'g' }]
    },
    'explorer.changeJobCategory': {
      title: 'Change Category…', category: 'SQL Server Agent', icon: 'tag', palette: false, keywords: ['agent', 'job', 'jobs', 'category', 'change', 'move'],
      precondition: 'backendReady && hasConnection', unavailableHint: 'Select a job, or a Jobs folder that has listed its jobs, in Object Explorer.',
      menus: [{ menu: 'explorer.context', group: '2_job', order: 9, mnemonic: 'g', when: "(explorerNode == 'agentJob' || (explorerNode == 'folder' && explorerFolder == 'agentJobs')) && !explorerServerLost && !explorerMultiSelected" }]
    },
    'explorer.setJobCategoryFilter': {
      title: 'Filter Jobs by Category', category: 'Object Explorer', icon: 'filter', palette: false, keywords: ['agent', 'job', 'category', 'filter'],
      precondition: 'hasConnection', unavailableHint: 'Select a Jobs folder in Object Explorer.'
    },
    'explorer.filterJobsByCategory': {
      title: 'Filter Jobs by Category…', category: 'Object Explorer', icon: 'filter', keywords: ['agent', 'job', 'jobs', 'category', 'categories', 'filter', 'narrow'],
      precondition: 'hasConnection', unavailableHint: 'Select a Jobs folder in Object Explorer.',
      menus: [{ menu: 'explorer.context', group: '3_filter', order: 2, title: 'Filter by Category…', mnemonic: 'c', platforms: ['darwin'], when: `${jobsFolder} && !explorerMultiSelected` }]
    }
  }
}
