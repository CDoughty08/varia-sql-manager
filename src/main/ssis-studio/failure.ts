import { z } from 'zod'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import { BackendError } from '../backend/errors'
import type { SsisDiagnosticItem } from '../../shared/ssis-studio/diagnostics'

export class ScriptBuildFailure extends Error {
  constructor(readonly code: string, message: string, readonly diagnostics: readonly SsisDiagnosticItem[]) {
    super(message)
  }
}

/**
 * What a failed SSIS Studio request answers: the error's own message and code, or `fallback`. A schema error's message is the
 * JSON list of its issues: a request that its schema refused gets the reason one of the schema's own rules gives, else `fallback`,
 * because zod's built-in reasons are no sentences for the user.
 */
export function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const reason = error instanceof z.ZodError ? error.issues.find(issue => issue.code === 'custom')?.message
    : error instanceof Error ? error.message : undefined
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  if (error instanceof ScriptBuildFailure) {
    return { ok: false, error: error.message, code, details: { scriptDiagnostics: error.diagnostics } }
  }
  // Which row and field of a save was refused, for the editor to mark. Other details stay here.
  const { row, field } = error instanceof BackendError ? error.details ?? {} : {}
  return { ok: false, error: reason || fallback, ...(code ? { code } : {}), ...(row !== undefined ? { details: { row, ...(field ? { field } : {}) } } : {}) }
}
