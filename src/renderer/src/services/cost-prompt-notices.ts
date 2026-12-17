import type { NotificationService } from '../core/notifications'
import { focusQueryPrompt, waitingQuery } from '../core/focus'
import type { CostPromptService } from './bigquery-cost-prompt'
import type { DocumentService } from './documents'
import type { WorkspaceService } from './workspace'
import type { EditorGroupService } from './editor-groups'

/** A notice's Show: the query comes into view (the SQL workspace, unless it is in a query window of its own, and the main
 *  window restored if it was minimized) and is focused, which puts focus on its prompt (`SqlEditorHost.focusText`). Back
 *  from SSIS Studio, the prompt takes focus once the SQL workspace shows (App), not what was focused there before. */
export function showWaitingQuery(
  { documents, editorGroups, workspace, raiseMain }: {
    readonly documents: Pick<DocumentService, 'activate' | 'focusActive'>
    readonly editorGroups: Pick<EditorGroupService, 'windowOf'>
    readonly workspace: Pick<WorkspaceService, 'active' | 'switchTo'>
    /** Brings the main window back if it is minimized or hidden: a page's own focus cannot. */
    readonly raiseMain?: () => void
  },
  tabId: string
): void {
  const inMain = !editorGroups.windowOf(tabId)
  if (inMain && workspace.active !== 'sql') workspace.switchTo('sql', { focus: () => focusQueryPrompt(waitingQuery(tabId)) })
  if (inMain) raiseMain?.()
  documents.activate(tabId)
  documents.focusActive()
}

/** The key of the notice for this query's cost prompt, so it is replaced, not stacked, and goes when the prompt does. */
export const costPromptNoticeKey = (tabId: string): string => `bigquery-cost-prompt:${tabId}`
/** The key of the notice for this query's safety confirmation. */
export const safetyPromptNoticeKey = (tabId: string): string => `safety-prompt:${tabId}`
/** The key of the notice for this query's Run Mode prompt. */
export const runModePromptNoticeKey = (tabId: string): string => `run-mode-prompt:${tabId}`

/** A query prompt queue as its notices read it (`CostPromptService`, `TabPromptQueue`). */
export interface NoticedPrompts {
  subscribe(listener: () => void): () => void
  getSnapshot(): { readonly tabs: ReadonlyMap<string, { readonly id: number }> }
  onScreen(tabId: string): boolean
}

export interface PromptNoticeOptions {
  readonly prompts: NoticedPrompts
  readonly notifications: Pick<NotificationService, 'notify' | 'dismissByKey'>
  /** The notice's key for a query (`costPromptNoticeKey`, ...). */
  readonly key: (tabId: string) => string
  /** What the query waits for: `${name} is waiting for ${waitingFor}.` */
  readonly waitingFor: string
  /** The query's name as its tab and output show it. */
  readonly name: (tabId: string) => string
  /** Shows the query and focuses it, which puts focus on its prompt. */
  readonly show: (tabId: string) => void
}

/**
 * A query's own prompt (its cost, safety or Run Mode prompt) is drawn over its own editor (docs/popout-windows.md, Query
 * output travels with its tab). One that opens out of sight (its tab not in view, its window not the one the user is in or
 * minimized, or the main window showing SSIS Studio) is told as a warning toast in the window the user is in, whose Show
 * goes to it; the toast goes when the prompt is answered or cancelled, and when the user reaches it (`useQueryPromptFocus` takes it
 * down by key once the prompt has focus on screen, in the window the user is in). Returns the unsubscribe, which
 * takes the toasts down too.
 */
export function watchPromptNotices({ prompts, notifications, key, waitingFor, name, show }: PromptNoticeOptions): () => void {
  // The prompt each tab's notice was decided for, so each prompt is considered once, when it shows.
  const decided = new Map<string, number>()
  const sync = () => {
    const { tabs } = prompts.getSnapshot()
    for (const [tabId, id] of [...decided]) {
      if (tabs.get(tabId)?.id === id) continue
      decided.delete(tabId)
      notifications.dismissByKey(key(tabId), { silent: true })
    }
    for (const [tabId, item] of tabs) {
      if (decided.has(tabId)) continue
      decided.set(tabId, item.id)
      if (prompts.onScreen(tabId)) continue
      notifications.notify({
        key: key(tabId), severity: 'warning', autoHide: false,
        message: `${name(tabId)} is waiting for ${waitingFor}.`,
        actions: [{ label: 'Show', run: () => show(tabId) }]
      })
    }
  }
  sync()
  const stop = prompts.subscribe(sync)
  return () => {
    stop()
    for (const tabId of decided.keys()) notifications.dismissByKey(key(tabId), { silent: true })
    decided.clear()
  }
}

export interface CostPromptNoticeOptions extends Omit<PromptNoticeOptions, 'prompts' | 'key' | 'waitingFor'> {
  readonly costPrompts: Pick<CostPromptService, 'subscribe' | 'getSnapshot' | 'onScreen'>
}

/** The notices of out-of-sight BigQuery cost prompts (`watchPromptNotices`; docs/bigquery.md, Where the prompt shows). */
export function watchCostPromptNotices({ costPrompts, ...options }: CostPromptNoticeOptions): () => void {
  return watchPromptNotices({ ...options, prompts: costPrompts, key: costPromptNoticeKey, waitingFor: 'cost confirmation' })
}
