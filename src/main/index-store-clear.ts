import type { MessageBoxOptions } from 'electron'
import type { IndexStoreCleared } from '../shared/contracts'

/** Clear Saved Search Indexes' confirmation (docs/object-search.md, Saved index). Cancel is the default: a large BigQuery
 *  project's rebuild makes many calls. */
export const clearSavedIndexesPrompt = {
  type: 'warning', title: 'Clear Saved Search Indexes', message: 'Clear the saved search indexes?',
  detail: 'Saved indexes are deleted. Indexes in memory are rebuilt from the server, as on a first connect; a large BigQuery project makes many calls.',
  buttons: ['Clear', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true
} as const satisfies MessageBoxOptions

/** Asks, then has the backend clear the saved index. Resolves to null when the user cancels; a backend that cannot be
 *  reached fails as a value. */
export async function clearSavedIndexes(deps: { confirm(): Promise<boolean>; clear(): Promise<IndexStoreCleared> }): Promise<IndexStoreCleared | null> {
  if (!await deps.confirm()) return null
  return deps.clear()
}
