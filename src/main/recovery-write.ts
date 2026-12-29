import { isBigQueryTarget, type ConnectionTargetOptions, type ExpectedConnectionPrincipal } from '../shared/connection-targets'
import type { RecoveryTarget, RecoveryWrite } from '../shared/files/recovery'
import { isKeptCustomKind } from '../shared/files/session'
import type { RecoveryStore } from './recovery-store'

export interface PageRecoveryContext {
  readonly pageGeneration: () => number
  readonly pageFiles: () => { sessionFile(fileId: string): { path: string; fileSha256?: string } | undefined }
  readonly autoRecoverEnabled: () => Promise<boolean>
  readonly closeApproved: () => boolean
}

export interface AuthoritativeRecoveryTarget {
  readonly options: ConnectionTargetOptions
  readonly expectedPrincipal?: ExpectedConnectionPrincipal
}

/**
 * Enforces main's trust boundary on `RecoveryWrite.target`:
 * - A BigQuery pin refuses any SQL Server target metadata.
 * - What main itself knows of the target (ConnectionAuthenticationGuard.evidence) supplies `options` and `expectedPrincipal`,
 *   preserving only non-secret `details` and `profileId` from the renderer.
 * - When main holds no authoritative record for `targetId`, strips untrusted renderer-supplied `expectedPrincipal` so a
 *   compromised renderer cannot forge verified account evidence on disk.
 */
export function sanitizeRecoveryWriteTarget(
  request: RecoveryWrite,
  authoritative: AuthoritativeRecoveryTarget | undefined
): RecoveryWrite {
  if (!isKeptCustomKind(request.kind)) return request
  if (authoritative) {
    if (isBigQueryTarget(authoritative.options)) {
      if (request.target === undefined) return request
      const { target: _dropped, ...rest } = request
      return rest
    }
    const target: RecoveryTarget = {
      ...request.target?.details ? { details: request.target.details } : {},
      ...request.target?.profileId ? { profileId: request.target.profileId } : {},
      options: authoritative.options,
      ...authoritative.expectedPrincipal ? { expectedPrincipal: authoritative.expectedPrincipal } : {}
    }
    return { ...request, target }
  }
  if (!request.target) return request
  const { expectedPrincipal: _untrustedPrincipal, ...restTarget } = request.target
  return { ...request, target: restTarget }
}

/**
 * Writes an AutoRecover copy for the active page: captures the outgoing page's file registration and generation
 * synchronously before awaiting settings, and skips the write if closing or if a replacement page committed meanwhile.
 */
export async function writePageRecovery(
  recovery: Pick<RecoveryStore, 'write'>,
  request: RecoveryWrite,
  context: PageRecoveryContext
): Promise<boolean> {
  const generation = context.pageGeneration()
  const file = request.fileId ? context.pageFiles().sessionFile(request.fileId) : undefined
  if (!await context.autoRecoverEnabled() || context.closeApproved() || generation !== context.pageGeneration()) return false
  await recovery.write({ ...request, ...file }, generation)
  return true
}
