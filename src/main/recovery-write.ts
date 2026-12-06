import type { RecoveryWrite } from '../shared/files/recovery'
import type { RecoveryStore } from './recovery-store'

export interface PageRecoveryContext {
  readonly pageGeneration: () => number
  readonly pageFiles: () => { sessionFile(fileId: string): { path: string; fileSha256?: string } | undefined }
  readonly autoRecoverEnabled: () => Promise<boolean>
  readonly closeApproved: () => boolean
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
