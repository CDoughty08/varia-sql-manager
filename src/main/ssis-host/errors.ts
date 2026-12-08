import type { SsisHostErrorCode, SsisHostLossReason } from '../../shared/ssis-host/methods'

export class SsisHostError extends Error {
  readonly code: SsisHostErrorCode
  constructor(code: SsisHostErrorCode, message: string) {
    super(message)
    this.name = 'SsisHostError'
    this.code = code
  }
}

export const ssisHostSentences = {
  lost: 'The Windows SSIS host stopped before answering. The request was not retried.',
  closing: 'The application is closing.',
  unavailable: 'The Windows SSIS host is not available.',
  unsupportedPlatform: 'The Windows SSIS host is only available on Windows.',
  crashLoop: 'The Windows SSIS host stopped repeatedly and was paused until restarted.',
  tooLarge: 'The request is too large to send to the Windows SSIS host.',
  tooMany: 'Too many pending requests for the Windows SSIS host.',
  invalid: 'The Windows SSIS host sent an invalid response. The request was cancelled.',
  staleGeneration: 'The Windows SSIS host generation ended before this request could run.',
  spawnDevelopment: 'Could not start the Windows SSIS host. Build Varia.SsisHost.slnx (npm run backend:build on Windows).',
  spawnPackaged: 'Could not start the Windows SSIS host. Reinstall Varia SQL Manager.',
  incompatible: (detail: string, packaged: boolean) =>
    `The Windows SSIS host is from a different build (${detail}). ${packaged ? 'Reinstall Varia SQL Manager.' : 'Rebuild Varia.SsisHost.slnx and retry.'}`,
  timeout: (seconds: number) => `The Windows SSIS host did not answer within ${seconds} seconds. The request was cancelled.`,
  bandBusy: (activeBand: string | undefined, requestedBand: string) =>
    `Cannot switch the local Windows SSIS host from SQL band ${activeBand ?? 'default'} to ${requestedBand} while a local SSIS execution or native WinForms editor is active. Wait for it to finish or close it first.`
} as const

export function ssisHostFailureMessage(loss: { readonly reason: SsisHostLossReason; readonly detail: string }, packaged: boolean): string | undefined {
  if (loss.reason === 'spawn') return packaged ? ssisHostSentences.spawnPackaged : ssisHostSentences.spawnDevelopment
  if (loss.reason === 'incompatible') return ssisHostSentences.incompatible(loss.detail, packaged)
  return undefined
}
