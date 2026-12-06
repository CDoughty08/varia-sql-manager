/** Types for the NuGet dependency audit (scripts/audit-nuget.mjs). */
export const nugetProjects: string[]
export const nugetRestoreTargets: string[]
export const attemptBudgetSeconds: number
export const retryAfterSeconds: number[]
export interface NugetAdvisoryEntry {
  id: string
  version: string
  severity: 'critical' | 'high' | 'moderate' | 'low'
  advisory: string
}
export interface NugetAuditReport {
  kind: 'report'
  counts: { critical: number; high: number; moderate: number; low: number; total: number }
  entries: NugetAdvisoryEntry[]
  failing: NugetAdvisoryEntry[]
  failed: boolean
}
export interface NugetAuditUnavailable { kind: 'unavailable' | 'broken'; reason: string }
export function classifyRestoreFailure(result: { error?: NodeJS.ErrnoException; stdout?: string; stderr?: string; status?: number | null }): NugetAuditUnavailable
export function readNugetAudit(stdout: string, stderr?: string, status?: number): NugetAuditReport | NugetAuditUnavailable
export function combineNugetReports(reports: readonly NugetAuditReport[]): NugetAuditReport
export function runNugetAuditAttempt(
  state: { restored: boolean },
  options?: {
    execDotnet?: (args: string[], timeoutMs: number) => { error?: NodeJS.ErrnoException; stdout?: string; stderr?: string; status?: number | null }
    now?: () => number
    budgetMs?: number
  }
): NugetAuditReport | NugetAuditUnavailable
