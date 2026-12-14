import type { SsisError, SsisExecuteResult } from '../shared/ssis/schema'
import { BackendError, sentences } from './backend/errors'

type Sent = (id: number, generation: number) => void

/** Track a single Execute Package from validation until the supervisor accepts its frame. */
export function ssisLaunch(method: string, params: unknown) {
  if (method !== 'ssis.execute' || (params as { action?: { verb?: unknown } } | null)?.action?.verb !== 'executePackage') return
  let phase: 'preflight' | 'waiting' | 'sent' = 'preflight'
  return {
    track(sent?: Sent): Sent | undefined {
      // Every accepted frame (including one queued for HELLO) gets onSent. If tracking is unavailable,
      // assume dispatch. Mark it before forwarding a pending cancellation, which itself could fail.
      phase = sent ? 'waiting' : 'sent'
      return sent && ((id, generation) => {
        phase = 'sent'
        sent(id, generation)
      })
    },
    refusal(error: unknown): SsisExecuteResult | undefined {
      // A duplicate can have a running original. A transport exception without proof of refusal is also ambiguous.
      if (phase === 'sent' || (phase === 'waiting' && !(error instanceof BackendError))) return
      if (error instanceof BackendError && error.code === 'DUPLICATE_REQUEST') return
      // Select text only after proving non-dispatch. Never echo raw validation errors or parameter values.
      const refused = (code: SsisError['code'], message: string, retryable = false): SsisExecuteResult =>
        ({ startDisposition: 'notStarted', steps: [], elapsedMs: 0, error: { code, message, retryable } })
      if (!(error instanceof BackendError)) return refused('INVALID_PARAMS', 'Check the package execution settings and parameter values.')
      switch (error.code) {
        case 'TOO_LARGE': return refused('INVALID_PARAMS', 'The execution request is too large. Reduce the size of the parameter values or property overrides.')
        case 'CANCELLED': return refused('CANCELLED', 'The start request was cancelled before it was sent.', true)
        case 'TOO_MANY_REQUESTS': return refused('BUSY', sentences.tooMany, true)
        case 'CONNECTION_LOST': return refused('CONNECTION_LOST', sentences.connectionLost, true)
        default: return refused('BACKEND_ERROR', 'The start request could not be sent. Check the SQL backend and connection.')
      }
    }
  }
}
