/** Types for the tag release CI and main-ancestry gate (scripts/release-gate.mjs). */
export interface CheckRun {
  name?: string
  status?: string
  conclusion?: string | null
  app?: { slug?: string } | null
}
export function isPrerelease(tag: string): boolean
export function parseCheckRuns(stdout: string): CheckRun[]
export function hasPassingCiResult(checkRuns: readonly CheckRun[]): boolean
export function verifyReleaseGate(options?: {
  tag?: string
  sha?: string
  repo?: string
  execGit?: (args: string[]) => string
  execGh?: (args: string[]) => string
}): void
