/** Types for the tag release CI and main-ancestry gate (scripts/release-gate.mjs). */
export interface CheckRun {
  name?: string
  status?: string
  conclusion?: string | null
  app?: { slug?: string } | null
}
export function isPrerelease(tag: string): boolean
export function parseCompareStatus(stdout: string): string
export function isAncestorCompareStatus(status: string): boolean
export function parseCheckRuns(stdout: string): CheckRun[]
export function hasPassingCiResult(checkRuns: readonly CheckRun[]): boolean
export function verifyReleaseGate(options?: {
  tag?: string
  sha?: string
  repo?: string
  execGh?: (args: string[]) => string
}): void
