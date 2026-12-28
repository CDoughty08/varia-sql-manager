import { z } from 'zod'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'

/**
 * What a failed SSIS Studio request answers: the error's own message and code, or `fallback`. A request that its schema
 * refused always gets `fallback`, because a schema error's message is the JSON list of its issues.
 */
export function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && !(error instanceof z.ZodError) && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}
