import { z } from 'zod'
import { connectionEnvironmentInputSchema, connectionKey, connectionProfileInputSchema, type ConnectionLibrary, type ConnectionLibraryView, type ConnectionSaveView, type SecretStorageState } from '../shared/connections'
import { forgetSavedPassword, rememberCheckedPassword, takeVerifiedPassword } from './connection-requests'
import type { ConnectionStore } from './connection-store'
import type { SavedPasswordStore } from './saved-passwords'
import { BigQueryConnectionStore } from './bigquery-connection-store'
import { bigQueryCostPromptInputSchema, bigQueryProfileInputSchema, type BigQueryLibraryView } from '../shared/bigquery-connections'

export interface ConnectionLibraryDeps {
  connections: Pick<ConnectionStore, 'load' | 'save' | 'saveEntry' | 'remove' | 'setEnvironment'>
  savedPasswords: Pick<SavedPasswordStore, 'reconcile' | 'forget' | 'forgetCredentials' | 'state' | 'set' | 'storageAvailable'> & Partial<Pick<SavedPasswordStore, 'reference' | 'getReferenced' | 'clearRejected'>>
  /** BigQuery's saved connections (`bigquery-connections.json`); absent in checks that cover SQL Server's alone. */
  bigQuery?: Pick<BigQueryConnectionStore, 'load' | 'upsert' | 'remove' | 'setEnvironment' | 'setCostPrompt'>
}
const isBigQueryInput = (value: unknown) => !!value && typeof value === 'object' && (value as { options?: { provider?: unknown } }).options?.provider === 'bigquery'

/**
 * The saved connection library as main hands it to the renderer: every change reconciles the remembered passwords, so an
 * entry removed, pruned, or moved by Save changes to another server or login loses its password at once.
 */
export function connectionLibrary(deps: ConnectionLibraryDeps) {
  // A library read since connections.json was quarantined is not the user's, so it prunes no remembered password.
  const current = async () => { const read = await deps.connections.load(); return read.trusted === false ? null : read.library }
  // The renderer learns only which entries have a remembered password (and which saved revisions were rejected). A file
  // that cannot be read hides them; it is not a reason to fail the library.
  const view = async (library: ConnectionLibrary): Promise<ConnectionLibraryView & { passwordWarning?: string }> => {
    const saved = await deps.savedPasswords.reconcile(current).catch(() => ({ ids: [] as string[], rejectedIds: undefined as string[] | undefined, warning: 'Saved passwords could not be read.' }))
    return { library, savedPasswords: saved.ids, ...(saved.rejectedIds?.length ? { rejectedPasswords: saved.rejectedIds } : {}), ...(saved.warning ? { passwordWarning: saved.warning } : {}) }
  }
  // BigQuery's library beside it: its key files by name only.
  const bigQueryView = async (): Promise<{ bigQuery: BigQueryLibraryView; bigQueryWarning?: string; bigQueryUnreadable?: true }> => {
    if (!deps.bigQuery) return { bigQuery: { profiles: [] } }
    // A BigQuery file that cannot be read (locked, a folder) never keeps SQL Server's library from loading.
    try {
      const { library, warning } = await deps.bigQuery.load()
      return { bigQuery: BigQueryConnectionStore.view(library), ...warning ? { bigQueryWarning: warning } : {} }
    } catch { return { bigQuery: { profiles: [] }, bigQueryWarning: 'The saved BigQuery connections could not be read.', bigQueryUnreadable: true } }
  }
  /** A BigQuery change answers with SQL Server's library as it is, so the renderer replaces both views at once. */
  const withSqlServer = async (bigQuery: BigQueryLibraryView) => {
    const { library } = await deps.connections.load()
    const { savedPasswords, rejectedPasswords } = await view(library)
    return { library, savedPasswords, ...(rejectedPasswords?.length ? { rejectedPasswords } : {}), bigQuery }
  }
  return {
    async load(): Promise<ConnectionLibraryView & { warning?: string; passwordStorage: SecretStorageState; passwordWarning?: string; bigQuery: BigQueryLibraryView; bigQueryUnreadable?: true }> {
      const [{ library, warning }, { bigQuery, bigQueryWarning, bigQueryUnreadable }, passwordStorage] = await Promise.all([
        deps.connections.load(),
        bigQueryView(),
        deps.savedPasswords.state()
      ])
      const warnings = [warning, bigQueryWarning].filter(Boolean).join(' ')
      return { ...await view(library), passwordStorage, bigQuery, ...(warnings ? { warning: warnings } : {}), ...bigQueryUnreadable ? { bigQueryUnreadable } : {} }
    },
    /**
     * Save. With `rememberPassword`, the typed password is remembered under the saved entry only when a check signed in
     * with it moments ago (the dialog checks it first); otherwise nothing is saved, so the settings and password agree.
     */
    async save(value: unknown): Promise<ConnectionSaveView & { bigQuery?: BigQueryLibraryView }> {
      if (isBigQueryInput(value)) {
        if (!deps.bigQuery) throw new Error('BigQuery connections cannot be saved here.')
        const saved = await deps.bigQuery.upsert(bigQueryProfileInputSchema.parse(value))
        return withSqlServer(BigQueryConnectionStore.view(saved.library))
      }
      const input = connectionProfileInputSchema.parse(value)
      if (input.forgetPassword) {
        const { forgetPassword: _forget, ...entry } = input
        const saved = await deps.connections.saveEntry(entry)
        // Unavailable storage forgets nothing, so it is reported rather than claimed, as Connect's Forget does.
        let passwordForgotten = false
        try { passwordForgotten = await forgetSavedPassword(deps.savedPasswords, saved.id, input.options) } catch { passwordForgotten = false }
        const { library, savedPasswords, rejectedPasswords } = await view(saved.library)
        return { library, savedPasswords, ...(rejectedPasswords?.length ? { rejectedPasswords } : {}), passwordForgotten }
      }
      if (!input.rememberPassword) {
        const { library, savedPasswords, rejectedPasswords } = await view(await deps.connections.save(input))
        return { library, savedPasswords, ...(rejectedPasswords?.length ? { rejectedPasswords } : {}) }
      }
      if (!takeVerifiedPassword(deps.savedPasswords, input.options)) throw new Error('The password was not checked with the server. Save again to check it.')
      const { rememberPassword: _remember, ...entry } = input
      const saved = await deps.connections.saveEntry(entry)
      let passwordSaved = true, passwordReplaced = false
      try { passwordReplaced = await rememberCheckedPassword(deps.savedPasswords, saved.id, input.options) } catch { passwordSaved = false }
      const { library, savedPasswords, rejectedPasswords } = await view(saved.library)
      return { library, savedPasswords, ...(rejectedPasswords?.length ? { rejectedPasswords } : {}), passwordSaved, passwordReplaced }
    },
    async setEnvironment(value: unknown): Promise<ConnectionLibraryView & { bigQuery?: BigQueryLibraryView }> {
      if (isBigQueryInput(value)) {
        if (!deps.bigQuery) throw new Error('BigQuery connections cannot be saved here.')
        return withSqlServer(BigQueryConnectionStore.view(await deps.bigQuery.setEnvironment(value)))
      }
      const { library, savedPasswords, rejectedPasswords } = await view(await deps.connections.setEnvironment(connectionEnvironmentInputSchema.parse(value)))
      return { library, savedPasswords, ...(rejectedPasswords?.length ? { rejectedPasswords } : {}) }
    },
    /** "Don't ask again for this connection": resolves whether the entry now holds the choice. */
    async setBigQueryCostPrompt(value: unknown): Promise<boolean> {
      if (!deps.bigQuery) throw new Error('BigQuery connections cannot be saved here.')
      const input = bigQueryCostPromptInputSchema.parse(value), key = connectionKey(input.options)
      const library = await deps.bigQuery.setCostPrompt(input)
      return library.profiles.some(profile => connectionKey(profile.options) === key && (profile.options.costPrompt !== false) === input.costPrompt)
    },
    // The password goes first, so a failure leaves the entry listed with it rather than an orphaned password.
    async remove(value: unknown): Promise<ConnectionLibraryView & { bigQuery?: BigQueryLibraryView }> {
      const id = z.uuid().parse(value)
      // Ids are unique across both libraries: one that BigQuery's library had is not SQL Server's.
      // An id SQL Server's library has is SQL Server's: its removal never waits on (or fails with) BigQuery's file.
      if (deps.bigQuery && !(await deps.connections.load()).library.profiles.some(profile => profile.id === id)) {
        const removed = await deps.bigQuery.remove(id)
        if (removed.removed) return withSqlServer(BigQueryConnectionStore.view(removed.library))
      }

      await deps.savedPasswords.forget(id)
      const { library, savedPasswords, rejectedPasswords } = await view(await deps.connections.remove(id))
      return { library, savedPasswords, ...(rejectedPasswords?.length ? { rejectedPasswords } : {}) }
    }
  }
}
