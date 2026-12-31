import type { ErrorDetails } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import type { Loss } from './connection'

/** A failed backend request. The code reaches the renderer as `ApiResult.code`, and a failed connection's details as
 *  `ApiResult.details`; the message is shown as is. */
export class BackendError extends Error {
  readonly code: ErrorCode
  readonly details?: ErrorDetails
  constructor(code: ErrorCode, message: string, details?: ErrorDetails) {
    super(message)
    this.name = 'BackendError'
    this.code = code
    if (details) this.details = details
  }
}

/** Fixed sentences (docs/ipc.md). None of them includes SQL text, server names, or anything the backend sent. */
export const sentences = {
  lost: 'The SQL backend stopped before answering. The request was not retried.',
  lostQuery: "The SQL backend stopped while this script was running. It was not re-run. Statements that finished before the failure may have taken effect; SQL Server rolls back the session's open transaction when it detects the closed connection.",
  lostBigQuery: 'The SQL backend stopped while this BigQuery query was running. A job still running carries on in BigQuery and is re-attached once the tab reconnects; a transaction open in its session stays open until the session ends.',
  lostMultiBigQuery: 'The SQL backend stopped while this multi-server BigQuery query was running. It was not re-run; running BigQuery jobs carry on in BigQuery until canceled, and any open transaction stays open until its session ends.',
  lostMultiMixed: 'The SQL backend stopped while this cross-engine query was running. It was not re-run; SQL Server rolls back any open transaction when it detects the closed connection, while running BigQuery jobs carry on in BigQuery.',
  lostLoad: 'The SQL backend stopped during a query over a BigQuery result (Load into memory, a sort, a filter, a value list, a sample or a re-run). It was not re-run, and the result is gone with the backend.',
  closing: 'The application is closing.',
  reloaded: 'The workbench was reloaded.',
  unsupportedProvider: 'This command is not available for this kind of connection.',
  unsupportedOptions: 'Stop on error, actual and live plans and client statistics are SQL Server options, and a dataset, maximum bytes billed and prices are BigQuery ones; turn off the options this connection does not have.',
  multiTargetMixedProviders: 'Transaction and Fire and Forget require all targets to use the same database engine; use Cross-Engine SELECT to run across SQL Server and BigQuery.',
  crossEngineNeedsBoth: 'Cross-Engine SELECT requires at least one SQL Server target and at least one BigQuery target.',
  connectionLost: 'This connection was lost because the SQL backend stopped. Reconnect to continue; its sessions, temporary tables, and open transactions are gone.',
  sessionEnded: 'The SQL session ended with the SQL backend, so SQL Server rolled back its transaction.',
  resultUnavailable: 'These results are no longer available because the SQL backend stopped.',
  unavailable: 'The SQL backend is not running. Use Restart SQL Backend from the command palette.',
  crashLoop: 'The SQL backend stopped repeatedly and was not restarted again.',
  tooLarge: 'The request is too large to send to the backend. Execute a smaller script or selection.',
  tooMany: 'Too many pending backend requests.',
  liveTooMany: 'Too many live views are open in this window. Close one and retry.',
  liveDuplicate: 'This live view is already open.',
  liveEnded: 'This live view has ended.',
  invalid: 'The SQL backend sent an invalid response. The operation may still be running.',
  spawnDevelopment: 'Could not start the .NET backend. Install .NET 11 and run npm run backend:build.',
  spawnPackaged: 'Could not start the SQL backend. Reinstall Varia SQL Manager.',
  incompatible: (detail: string, packaged: boolean) => `The SQL backend is from a different build (${detail}). ${packaged ? 'Reinstall Varia SQL Manager.' : 'Run npm run backend:build, then restart.'}`,
  timeout: (seconds: number) => `The SQL backend did not answer within ${seconds} seconds. The operation may still be running.`
} as const

/** Why a generation that ended this way never served anything, or undefined for an ordinary loss. */
export function failureMessage(loss: Pick<Loss, 'reason' | 'detail'>, packaged: boolean): string | undefined {
  if (loss.reason === 'spawn') return packaged ? sentences.spawnPackaged : sentences.spawnDevelopment
  if (loss.reason === 'incompatible') return sentences.incompatible(loss.detail, packaged)
  return undefined
}
