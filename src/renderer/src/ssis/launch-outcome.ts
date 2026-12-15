import type { ApiResult } from '../../../shared/contracts'
import { actionStepStatuses } from '../../../shared/actions/schema'
import { operationStatuses, ssisErrorCodes } from '../../../shared/ssis/catalog'
import type { SsisExecuteResult, SsisExecutionOverview } from '../../../shared/ssis/schema'
import type { ExecutePackageTarget, SsisExecuteError } from './SsisExecutePackageService'

export type LaunchOutcome =
  | { readonly kind: 'started'; readonly executionId: number }
  | { readonly kind: 'notStarted'; readonly error: SsisExecuteError }
  | { readonly kind: 'unknown'; readonly executionId?: number; readonly error: SsisExecuteError; readonly settled?: true }

export const samePackage = (a: Pick<ExecutePackageTarget, 'folder' | 'project' | 'package'>, b: typeof a) =>
  a.folder === b.folder && a.project === b.project && a.package === b.package

export const unconfirmedStartMessage = 'The server did not confirm the outcome of the start request.'

/** A created record can outlive a failed start. Only trust an explicit, consistent disposition. */
export function launchOutcome(reply: ApiResult<SsisExecuteResult>): LaunchOutcome {
  const result = reply?.ok === true ? reply.value : undefined
  const id = result?.executionId
  const executionId = id !== undefined && Number.isSafeInteger(id) && id > 0 ? id : undefined
  const steps = result?.steps
  const valid = result && Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0 && Array.isArray(steps)
    && steps.every(step => step && typeof step.title === 'string' && actionStepStatuses.includes(step.status))
  const failure = result?.error
  const validError = failure && ssisErrorCodes.includes(failure.code) && typeof failure.message === 'string'
    && failure.message.trim() && typeof failure.retryable === 'boolean'
  if (valid && result.startSettled === undefined && result.startDisposition === 'started' && failure === undefined && executionId !== undefined
    && steps.length > 0 && steps.every(step => step.status === 'done')) return { kind: 'started', executionId }
  // RunStepsAsync stops on its first failure. Any work after a refusal is contradictory evidence.
  const refused = valid && steps.findIndex(step => step.status !== 'done')
  if (valid && result.startSettled === undefined && result.startDisposition === 'notStarted' && validError && (id === undefined || executionId !== undefined)
    && (!steps.length || (typeof refused === 'number' && refused >= 0
      && (steps[refused].status === 'failed' || steps[refused].status === 'cancelled')
      && steps.slice(refused + 1).every(step => step.status === 'skipped')))) {
    return { kind: 'notStarted', error: failure }
  }
  const error = validError && result?.startDisposition === 'unknown' ? failure
    : { code: 'BACKEND_ERROR', message: unconfirmedStartMessage, retryable: false }
  // A lost or malformed reply is not proof that SQL Server has stopped processing the start.
  const settled = valid && validError && result.startDisposition === 'unknown' && result.startSettled === true
    && failure.retryable === false && failure.code !== 'CONNECTION_LOST' && failure.code !== 'TIMEOUT'
    && executionId !== undefined && typeof refused === 'number' && refused === steps.length - 1
    && refused > 0 && (steps[refused].status === 'failed' || steps[refused].status === 'cancelled')
  return { kind: 'unknown', executionId, error, ...settled ? { settled: true } : {} }
}

const catalogTime = (value?: string) => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
  ? Date.parse(value) : NaN

export function verifiedLaunch(target: ExecutePackageTarget, executionId: number, record?: SsisExecutionOverview): 'created' | 'failed' | 'started' | undefined {
  if (!record || record.id !== executionId || !samePackage(target, record)) return
  if (record.status === 1) return record.started === undefined && record.ended === undefined ? 'created' : undefined
  const started = catalogTime(record.started)
  if (!Number.isFinite(started) || record.status === 5 || !operationStatuses.some(item => item.code === record.status)) return
  // SSISDB writes start_time during prepare, before the package can fail to launch.
  if (record.status === 4) return catalogTime(record.ended) >= started ? 'failed' : undefined
  return 'started'
}
