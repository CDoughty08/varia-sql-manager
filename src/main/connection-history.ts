import { connectionKey, type ConnectionLibrary, type ConnectionProfile } from '../shared/connections'
import type { BigQueryConnectionOptions, ConnectionOptions, ProviderConnectionOptions } from '../shared/contracts'
import type { BigQueryConnectionStore } from './bigquery-connection-store'
import type { ConnectionStore } from './connection-store'

/**
 * Where a connect records its history entry: SQL Server's library (`mssql-connections.json`) or BigQuery's
 * (`bigquery-connections.json`), by the options' provider. `load` is SQL Server's library, which remembered passwords are
 * reconciled against (BigQuery keeps no secret). Method syntax, so a plain ConnectionStore still fits where only SQL
 * Server's options reach it.
 */
export interface ConnectionHistory {
  rememberEntry(options: ProviderConnectionOptions, keepEnvironment?: boolean, autoReconnect?: ConnectionProfile['autoReconnect'], selectedProfileId?: string): Promise<{ id: string; environment?: string; readOnly?: boolean }>
  recordRecent(options: ProviderConnectionOptions, selectedProfileId?: string, autoReconnect?: ConnectionProfile['autoReconnect']): Promise<void>
  setAutoReconnect(options: ProviderConnectionOptions, value: NonNullable<ConnectionProfile['autoReconnect']>, selectedProfileId?: string): Promise<boolean>
  load(): Promise<{ library: ConnectionLibrary; warning?: string; trusted: boolean }>
  /** Saves a BigQuery connection's cost-prompt choice (docs/bigquery.md, Cost); resolves whether it holds. */
  setBigQueryCostPrompt?(options: BigQueryConnectionOptions, costPrompt: boolean): Promise<boolean>
  /** Claims legacy migrated `extraProjects` belonging to the originating profile/target into `principal`'s starred projects on BigQuery connect. */
  claimBigQueryMigratedProjects?(principal: string, match: { readonly profileId?: string; readonly options?: BigQueryConnectionOptions; readonly targetId?: string }): Promise<void>
  /** Saves a BigQuery connection's own cost-prompt threshold (0: Options'); resolves whether it holds. */
  setBigQueryCostThreshold?(options: BigQueryConnectionOptions, costThreshold: number): Promise<boolean>
}

export function connectionHistory(sqlServer: ConnectionStore, bigQuery: BigQueryConnectionStore): ConnectionHistory {
  return {
    rememberEntry: (options, keepEnvironment, autoReconnect, selectedProfileId) => options.provider === 'bigquery'
      ? bigQuery.rememberEntry(options, keepEnvironment, autoReconnect, selectedProfileId)
      : sqlServer.rememberEntry(options as ConnectionOptions, keepEnvironment, autoReconnect, selectedProfileId),
    recordRecent: (options, selectedProfileId, autoReconnect) => options.provider === 'bigquery'
      ? bigQuery.recordRecent(options, selectedProfileId, autoReconnect)
      : sqlServer.recordRecent(options as ConnectionOptions, selectedProfileId, autoReconnect),
    setAutoReconnect: (options, value, selectedProfileId) => options.provider === 'bigquery'
      ? bigQuery.setAutoReconnect(options, value, selectedProfileId)
      : sqlServer.setAutoReconnect(options as ConnectionOptions, value, selectedProfileId),
    load: () => sqlServer.load(),
    async setBigQueryCostPrompt(options, costPrompt) {
      const { costPrompt: _costPrompt, costThreshold: _costThreshold, ...rest } = options, key = connectionKey(rest)
      const library = await bigQuery.setCostPrompt({ options: rest, costPrompt })
      return library.profiles.some(profile => connectionKey(profile.options) === key && (profile.options.costPrompt !== false) === costPrompt)
    },
    async claimBigQueryMigratedProjects(principal, match) {
      await bigQuery.claimMigratedProjects(principal, match)
    },
    async setBigQueryCostThreshold(options, costThreshold) {
      const { costPrompt: _costPrompt, costThreshold: _costThreshold, ...rest } = options, key = connectionKey(rest)
      const library = await bigQuery.setCostThreshold({ options: rest, costThreshold })
      const same = library.profiles.filter(profile => connectionKey(profile.options) === key)
      // Cleared holds when no entry with these settings keeps one (there may be no entry at all).
      return costThreshold === 0 ? same.every(profile => !profile.options.costThreshold) : same.some(profile => profile.options.costThreshold === costThreshold)
    }
  }
}
