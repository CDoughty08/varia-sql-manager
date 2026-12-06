import { DiagnosticsRing, diagnosticsLimits, sanitizeErrorForDiagnostics, type RendererDiagnosticEntry } from '../../../shared/diagnostics'

const unexpectedErrors = new DiagnosticsRing<RendererDiagnosticEntry>(diagnosticsLimits.maxEvents)

/** Reports a failure in a listener or contribution without interrupting the workbench operation that triggered it,
 *  and keeps a sanitized, bounded in-memory record (error name/code/stack only, never messages) for Help › Copy Diagnostics. */
export function onUnexpectedError(error: unknown): void {
  const sanitized = sanitizeErrorForDiagnostics(error)
  unexpectedErrors.push({ at: new Date().toISOString(), ...sanitized })
  console.error('Unexpected workbench error', error)
}

/** Snapshot of sanitized renderer unexpected errors kept in memory since the page loaded. */
export function getUnexpectedErrors(): { readonly entries: readonly RendererDiagnosticEntry[]; readonly dropped: number } {
  return { entries: unexpectedErrors.entries(), dropped: unexpectedErrors.dropped }
}

/** Resets the in-memory unexpected-error ring (tests). */
export function clearUnexpectedErrors(): void {
  unexpectedErrors.clear()
}
