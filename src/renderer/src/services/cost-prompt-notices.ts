import type { NotificationService } from '../core/notifications'
import type { CostPromptService } from './bigquery-cost-prompt'
import type { DocumentService } from './documents'
import type { WorkspaceService } from './workspace'
import type { EditorGroupService } from './editor-groups'

/** A notice's Show: the query comes into view (the SQL workspace, unless it is in a query window of its own) and is
 *  focused, which puts focus on its prompt (`SqlEditorHost.focusText`). */
export function showWaitingQuery(
  { documents, editorGroups, workspace }: {
    readonly documents: Pick<DocumentService, 'activate' | 'focusActive'>
    readonly editorGroups: Pick<EditorGroupService, 'windowOf'>
    readonly workspace: Pick<WorkspaceService, 'active' | 'switchTo'>
  },
  tabId: string
): void {
  if (!editorGroups.windowOf(tabId) && workspace.active !== 'sql') workspace.switchTo('sql')
  documents.activate(tabId)
  documents.focusActive()
}

/** The key of the notice for this query's cost prompt, so it is replaced, not stacked, and goes when the prompt does. */
export const costPromptNoticeKey = (tabId: string): string => `bigquery-cost-prompt:${tabId}`

export interface CostPromptNoticeOptions {
  readonly costPrompts: Pick<CostPromptService, 'subscribe' | 'getSnapshot' | 'onScreen'>
  readonly notifications: Pick<NotificationService, 'notify' | 'dismissByKey'>
  /** The query's name as its tab and output show it. */
  readonly name: (tabId: string) => string
  /** Shows the query and focuses it, which puts focus on its prompt. */
  readonly show: (tabId: string) => void
}

/**
 * A query's cost prompt is drawn over its own editor (docs/bigquery.md, Where the prompt shows). One that opens out of
 * sight (its tab not in view, its window not the one the user is in, or the main window showing SSIS Studio) is told as a
 * warning toast in the window the user is in, whose Show goes to it; the toast goes when the prompt is answered or
 * cancelled, and when the user reaches it (`QueryCostPrompt` takes it down by key once the prompt has focus on screen). Returns the unsubscribe, which takes the toasts down too.
 */
export function watchCostPromptNotices({ costPrompts, notifications, name, show }: CostPromptNoticeOptions): () => void {
  // The prompt each tab's notice was decided for, so each prompt is considered once, when it shows.
  const decided = new Map<string, number>()
  const sync = () => {
    const { tabs } = costPrompts.getSnapshot()
    for (const [tabId, id] of [...decided]) {
      if (tabs.get(tabId)?.id === id) continue
      decided.delete(tabId)
      notifications.dismissByKey(costPromptNoticeKey(tabId), { silent: true })
    }
    for (const [tabId, item] of tabs) {
      if (decided.has(tabId)) continue
      decided.set(tabId, item.id)
      if (costPrompts.onScreen(tabId)) continue
      notifications.notify({
        key: costPromptNoticeKey(tabId), severity: 'warning', autoHide: false,
        message: `${name(tabId)} is waiting for cost confirmation.`,
        actions: [{ label: 'Show', run: () => show(tabId) }]
      })
    }
  }
  sync()
  const stop = costPrompts.subscribe(sync)
  return () => {
    stop()
    for (const tabId of decided.keys()) notifications.dismissByKey(costPromptNoticeKey(tabId), { silent: true })
    decided.clear()
  }
}
