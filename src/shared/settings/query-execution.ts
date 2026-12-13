import type { SettingDef } from './types'

/** Query Execution pages: what each `query.execute` request carries. */
export const queryExecutionSettings = [
  {
    key: 'queryExecution.executionTimeout', page: 'queryExecution.sqlServer.general', label: 'Execution time-out', type: 'integer', min: 0, max: 86_400, default: 0, unit: 'seconds',
    applies: 'nextExecution', keywords: ['timeout', 'command timeout'],
    description: 'The number of seconds to wait before cancelling a query. 0 waits indefinitely. A connection whose Advanced properties set a command timeout uses that instead.'
  },
  {
    key: 'queryExecution.stopOnError', page: 'queryExecution.sqlServer.advanced', label: 'Stop the script at the first batch that raises an error', type: 'boolean', default: false,
    applies: 'nextExecution', keywords: ['error', 'batch', 'abort'],
    description: 'Skips the remaining batches of a script after a batch fails. Otherwise every batch runs.'
  },
  {
    key: 'queryExecution.sqlServer.openTransactionWarningMinutes',
    page: 'queryExecution.sqlServer.general',
    label: 'Warn when an open transaction stays idle for',
    type: 'integer',
    min: 0,
    max: 240,
    default: 10,
    unit: 'minutes',
    hint: '0 = off',
    applies: 'immediately',
    keywords: ['transaction', 'trancount', 'open transaction', 'idle', 'warning', 'reminder'],
    description: 'Shows an advisory notification when a query tab holds an open transaction idle for this many minutes. Set to 0 to disable open-transaction reminders.'
  },
  {
    key: 'queryExecution.sqlServer.openTransactionFallbackProbe',
    page: 'queryExecution.sqlServer.advanced',
    label: 'Probe @@TRANCOUNT on the query session when DMV access is denied',
    type: 'boolean',
    default: false,
    applies: 'nextExecution',
    keywords: ['transaction', 'trancount', 'xact_state', 'dmv', 'permission', 'fallback'],
    description: 'When SQL Server denies permission for the out-of-band DMV observer, reads SELECT @@TRANCOUNT, XACT_STATE() directly on the tab session after each run. Off by default because running a post-batch probe resets @@ROWCOUNT and @@ERROR on the session.'
  },
  {
    key: 'queryExecution.statementAtCaret.withSelection',
    page: 'queryExecution.sqlServer.general',
    label: 'Execute Current Statement when text is selected',
    type: 'enum',
    default: 'runSelection',
    values: [
      { value: 'runSelection', label: 'Run selection' },
      { value: 'expandToStatement', label: 'Expand to enclosing statement' }
    ],
    applies: 'immediately',
    keywords: ['statement', 'caret', 'selection', 'execute', 'ctrl+shift+enter'],
    description: 'Controls what Execute Current Statement runs when the editor has a nonempty selection: run only the selected text (default), or expand to the full enclosing statement and its in-scope preamble.'
  },
  {
    key: 'queryExecution.statementAtCaret.includeBatchSetPreamble',
    page: 'queryExecution.sqlServer.general',
    label: 'Include preceding USE and session SET options with current statement',
    type: 'boolean',
    default: true,
    applies: 'immediately',
    keywords: ['statement', 'caret', 'preamble', 'set', 'use', 'declare', 'batch'],
    description: 'Automatically prepends preceding top-level USE and safe session SET options from the same batch (or session SET @@... options on BigQuery) when executing the statement at the caret.'
  }
] as const satisfies readonly SettingDef[]
