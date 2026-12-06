import { languageLimits } from '../../shared/language-service'
import { RendererRequests, type CancelTarget } from './renderer-requests'

export type { CancelTarget } from './renderer-requests'

export const languageRequestLimits = { tombstones: 256, tombstoneMs: 60_000, running: 64, cancelBatch: languageLimits.cancelIds } as const

/** Waiting language completions, hovers and lookups, cancelled through varia:language-cancel (see RendererRequests). */
export class LanguageRequests extends RendererRequests {
  constructor(backend: CancelTarget, now: () => number = Date.now) {
    super(backend, languageRequestLimits, 'language', now)
  }
}
