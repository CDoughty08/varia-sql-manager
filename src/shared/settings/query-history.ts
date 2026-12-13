import { queryHistoryLimits } from '../query-history'
import type { SettingDef } from './types'

/**
 * Tools › Options › Environment › Query History.
 */
export const queryHistorySettings = [
  {
    key: 'environment.queryHistory.enabled',
    page: 'environment.queryHistory',
    label: 'Record executed queries',
    type: 'boolean',
    default: false,
    keywords: ['history', 'query', 'record', 'pause', 'encrypted', 'log'],
    description: 'Records executed SQL Server and BigQuery queries in local encrypted history. Credential-bearing DDL literals are redacted before storage, and no connection passwords or result rows are stored. When OS disk encryption is unavailable, history stays strictly in memory for the current session.'
  },
  {
    key: 'environment.queryHistory.maxEntries',
    page: 'environment.queryHistory',
    label: 'Maximum history entries',
    type: 'integer',
    min: queryHistoryLimits.minEntries,
    max: queryHistoryLimits.maxEntries,
    default: queryHistoryLimits.defaultEntries,
    enabledBy: 'environment.queryHistory.enabled',
    keywords: ['history', 'entries', 'retention', 'limit', 'ring buffer'],
    description: 'Maximum number of executed queries kept in local query history. Oldest unpinned entries are evicted first when the limit is reached.'
  },
  {
    key: 'environment.queryHistory.maxPayloadMiB',
    page: 'environment.queryHistory',
    label: 'Maximum SQL payload size',
    type: 'integer',
    min: queryHistoryLimits.minPayloadMiB,
    max: queryHistoryLimits.maxPayloadMiB,
    default: queryHistoryLimits.defaultPayloadMiB,
    unit: 'MiB',
    enabledBy: 'environment.queryHistory.enabled',
    keywords: ['history', 'size', 'budget', 'memory', 'disk', 'storage', 'retention'],
    description: 'Maximum total uncompressed SQL text kept across local query history entries. Oldest unpinned entries are evicted first when this budget is exceeded.'
  },
  {
    key: 'environment.queryHistory.recordFailedQueries',
    page: 'environment.queryHistory',
    label: 'Record failed and cancelled queries',
    type: 'boolean',
    default: true,
    enabledBy: 'environment.queryHistory.enabled',
    keywords: ['history', 'failed', 'cancelled', 'error', 'record'],
    description: 'Includes queries that ended with an error or were cancelled in local query history alongside succeeded executions.'
  }
] as const satisfies readonly SettingDef[]
