import type { ScriptLangErrorCode } from '../../shared/ssis-lang-host/methods'
import type { ScriptLangLoss } from './connection'

export class ScriptLangError extends Error {
  readonly code: ScriptLangErrorCode

  constructor(code: ScriptLangErrorCode, message: string) {
    super(message)
    this.name = 'ScriptLangError'
    this.code = code
  }
}

export const scriptLangSentences = {
  lost: 'The C# script language host stopped while answering the request.',
  unavailable: 'The C# script language host is not ready.',
  closing: 'The C# script language host is shutting down.',
  staleGeneration: 'The C# script language host restarted before this request ran.',
  tooMany: 'Too many C# script language requests are already in flight.',
  tooLarge: 'The C# script payload exceeds the language host size limit.',
  invalid: 'The C# script language host sent an unexpected response.',
  crashLoop: 'The C# script language host stopped repeatedly. Restart it to try again.',
  timeout: (seconds: number) => `The C# script language operation did not finish within ${seconds} s.`
} as const

export function scriptLangFailureMessage(loss: ScriptLangLoss, packaged: boolean): string | undefined {
  if (loss.reason === 'spawn') {
    return packaged
      ? 'Could not start the bundled C# script language host (Varia.Ssis.ScriptLangHost).'
      : 'Could not start Varia.Ssis.ScriptLangHost. Run `npm run backend:build` first.'
  }
  if (loss.reason === 'incompatible') {
    return packaged
      ? `The bundled C# script language host is incompatible (${loss.detail}).`
      : `Varia.Ssis.ScriptLangHost is out of date (${loss.detail}). Run \`npm run backend:build\`.`
  }
  return undefined
}
