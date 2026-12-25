// BigQuery Query Plan Stages & Slot Timeline (docs/bigquery.md, Query Plan Stages & Slot Timeline): dedicated on-demand RPC `bigquery.jobs.plan`
// bounds, schemas, badge detectors (Skew, Shuffle Spill, Wait Contention), and pure stage/timeline formatting helpers.
// C# holds the same bounds in BigQueryJobPlanLimits (backend/Varia.Backend/BigQuery/BigQueryJobPlan.cs). No React here.
import { z } from 'zod'
import { formatBytes } from './cost'
import { jobIdSchema, jobLocationSchema, jobProjectSchema } from './jobs'
import { jobHistoryLimits, jobHistoryStates } from './history-catalog'

export const bigQueryPlanLimits = {
  maxStages: 1000,
  maxStepsPerStage: 64,
  maxSubstepsPerStep: 64,
  maxInputStages: 64,
  maxTimelineSamples: 2000,
  maxChildJobs: 200,
  stageIdChars: 64,
  stageNameChars: 256,
  statusChars: 64,
  stepKindChars: 64,
  substepChars: 1024,
  sqlPreviewChars: jobHistoryLimits.previewChars,
  errorReasonChars: 64,
  errorMessageChars: 16_384,
  /** Threshold above which a stage's max/avg timing ratio triggers a Skew badge (4x). */
  skewRatioThreshold: 4,
  /** Wait phase ratio thresholds triggering a Wait Contention badge. */
  waitAvgThreshold: 0.35,
  waitMaxThreshold: 0.6
} as const

export const planStatements = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE'] as const
export type PlanStatement = typeof planStatements[number]
export const bigQueryJobPlanParamsSchema = z.object({
  connectionId: z.uuid(),
  jobId: jobIdSchema,
  location: jobLocationSchema.optional(),
  allUsers: z.boolean().optional(),
  /** Only a verified own top-level statement. Require an explicit matching response on this route. */
  statement: z.enum(planStatements).optional()
}).strict().refine(args => !args.statement || !!args.location && !args.allUsers)
export type BigQueryJobPlanParams = z.infer<typeof bigQueryJobPlanParamsSchema>

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const ratio = z.number().min(0).max(1_000_000)
const line = (max: number) => z.string().max(max)
const statementSchema = z.string().min(1).max(jobHistoryLimits.statementChars).regex(/^[A-Z_]+$/)
const stateSchema = z.enum(jobHistoryStates)

export const bigQueryPlanStepSchema = z.object({
  kind: line(bigQueryPlanLimits.stepKindChars),
  substeps: z.array(line(bigQueryPlanLimits.substepChars)).max(bigQueryPlanLimits.maxSubstepsPerStep),
  substepsTruncated: z.boolean().optional()
}).strict()
export type BigQueryPlanStep = z.infer<typeof bigQueryPlanStepSchema>

export const bigQueryPlanStageSchema = z.object({
  id: line(bigQueryPlanLimits.stageIdChars),
  name: line(bigQueryPlanLimits.stageNameChars),
  status: line(bigQueryPlanLimits.statusChars).optional(),
  slotMs: count.optional(),
  startMs: count.optional(),
  endMs: count.optional(),
  waitMsAvg: count.optional(),
  waitMsMax: count.optional(),
  waitRatioAvg: ratio.optional(),
  waitRatioMax: ratio.optional(),
  readMsAvg: count.optional(),
  readMsMax: count.optional(),
  readRatioAvg: ratio.optional(),
  readRatioMax: ratio.optional(),
  computeMsAvg: count.optional(),
  computeMsMax: count.optional(),
  computeRatioAvg: ratio.optional(),
  computeRatioMax: ratio.optional(),
  writeMsAvg: count.optional(),
  writeMsMax: count.optional(),
  writeRatioAvg: ratio.optional(),
  writeRatioMax: ratio.optional(),
  recordsRead: count.optional(),
  recordsWritten: count.optional(),
  shuffleOutputBytes: count.optional(),
  shuffleOutputBytesSpilled: count.optional(),
  parallelInputs: count.optional(),
  completedParallelInputs: count.optional(),
  inputStages: z.array(line(bigQueryPlanLimits.stageIdChars)).max(bigQueryPlanLimits.maxInputStages),
  steps: z.array(bigQueryPlanStepSchema).max(bigQueryPlanLimits.maxStepsPerStage),
  stepsTruncated: z.boolean().optional()
}).strict()
export type BigQueryPlanStage = z.infer<typeof bigQueryPlanStageSchema>

export const bigQueryTimelineSampleSchema = z.object({
  elapsedMs: count,
  totalSlotMs: count.optional(),
  activeUnits: count.optional(),
  pendingUnits: count.optional(),
  completedUnits: count.optional(),
  estimatedRunnableUnits: count.optional()
}).strict()
export type BigQueryTimelineSample = z.infer<typeof bigQueryTimelineSampleSchema>

export const bigQueryPlanChildJobSchema = z.object({
  jobId: jobIdSchema,
  location: jobLocationSchema.optional(),
  state: stateSchema,
  statement: statementSchema.optional(),
  slotMs: count.optional(),
  bytesProcessed: count.optional(),
  sql: line(bigQueryPlanLimits.sqlPreviewChars).optional()
}).strict()
export type BigQueryPlanChildJob = z.infer<typeof bigQueryPlanChildJobSchema>

export const bigQueryJobPlanErrorSchema = z.object({
  reason: line(bigQueryPlanLimits.errorReasonChars).optional(),
  message: line(bigQueryPlanLimits.errorMessageChars)
}).strict()

export const bigQueryJobPlanResultSchema = z.object({
  jobId: jobIdSchema,
  project: jobProjectSchema,
  location: jobLocationSchema.optional(),
  state: stateSchema,
  statementType: statementSchema.optional(),
  totalSlotMs: count.optional(),
  totalBytesProcessed: count.optional(),
  totalBytesBilled: count.optional(),
  cacheHit: z.boolean().optional(),
  numChildJobs: count.optional(),
  error: bigQueryJobPlanErrorSchema.optional(),
  stages: z.array(bigQueryPlanStageSchema).max(bigQueryPlanLimits.maxStages),
  stagesTruncated: z.boolean().optional(),
  timeline: z.array(bigQueryTimelineSampleSchema).max(bigQueryPlanLimits.maxTimelineSamples),
  timelineTruncated: z.boolean().optional(),
  childJobs: z.array(bigQueryPlanChildJobSchema).max(bigQueryPlanLimits.maxChildJobs).optional(),
  childJobsTruncated: z.boolean().optional()
}).strict()
export type BigQueryJobPlan = z.infer<typeof bigQueryJobPlanResultSchema>

export type BigQueryStageBadgeKind = 'skew' | 'spill' | 'wait'
export interface BigQueryStageBadge {
  readonly kind: BigQueryStageBadgeKind
  readonly label: string
  readonly detail: string
}

/** Computes max/avg skew factor across wait/read/compute/write timings (using ms when available, else ratios). */
export function stageSkewFactor(stage: BigQueryPlanStage): { readonly factor: number; readonly phase: string } | undefined {
  const pairs: readonly [string, number | undefined, number | undefined][] = [
    ['Compute', stage.computeMsAvg, stage.computeMsMax],
    ['Read', stage.readMsAvg, stage.readMsMax],
    ['Write', stage.writeMsAvg, stage.writeMsMax],
    ['Wait', stage.waitMsAvg, stage.waitMsMax],
    ['Compute', stage.computeRatioAvg, stage.computeRatioMax],
    ['Read', stage.readRatioAvg, stage.readRatioMax],
    ['Write', stage.writeRatioAvg, stage.writeRatioMax],
    ['Wait', stage.waitRatioAvg, stage.waitRatioMax]
  ]
  let worst: { factor: number; phase: string } | undefined
  for (const [phase, avg, max] of pairs) {
    if (avg !== undefined && max !== undefined && avg > 0 && max > avg) {
      const factor = max / avg
      if (!worst || factor > worst.factor) worst = { factor, phase }
    }
  }
  return worst
}

/** Automatic diagnostic badges for a BigQuery stage: Skew (max/avg > 4x), Shuffle Spill (> 0 bytes), and Wait Contention. */
export function stageBadges(stage: BigQueryPlanStage): BigQueryStageBadge[] {
  const badges: BigQueryStageBadge[] = []
  const skew = stageSkewFactor(stage)
  if (skew && skew.factor > bigQueryPlanLimits.skewRatioThreshold) {
    const label = skew.factor >= 10 ? `Skew ${Math.round(skew.factor)}×` : `Skew ${skew.factor.toFixed(1)}×`
    badges.push({ kind: 'skew', label, detail: `${skew.phase} max/avg ratio is ${skew.factor.toFixed(1)}× (> ${bigQueryPlanLimits.skewRatioThreshold}×).` })
  }
  if ((stage.shuffleOutputBytesSpilled ?? 0) > 0) {
    badges.push({ kind: 'spill', label: 'Shuffle Spill', detail: `Spilled ${formatBytes(stage.shuffleOutputBytesSpilled!)} of shuffle output to disk.` })
  }
  const waitAvg = stage.waitRatioAvg ?? 0
  const waitMax = stage.waitRatioMax ?? 0
  if (waitAvg >= bigQueryPlanLimits.waitAvgThreshold || waitMax >= bigQueryPlanLimits.waitMaxThreshold) {
    badges.push({
      kind: 'wait',
      label: 'Wait Contention',
      detail: `High wait phase ratio (avg ${Math.round(waitAvg * 100)}%, max ${Math.round(waitMax * 100)}%).`
    })
  }
  return badges
}

/** Normalized Wait / Read / Compute / Write stacked bar shares (0..1, summing to 1 when any timing exists). */
export interface StagePhaseShares {
  readonly wait: number
  readonly read: number
  readonly compute: number
  readonly write: number
  readonly hasData: boolean
}

const positiveFinite = (value: number | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

export function stagePhaseShares(stage: BigQueryPlanStage): StagePhaseShares {
  const rw = positiveFinite(stage.waitRatioAvg)
  const rr = positiveFinite(stage.readRatioAvg)
  const rc = positiveFinite(stage.computeRatioAvg)
  const rwr = positiveFinite(stage.writeRatioAvg)
  const ratioTotal = rw + rr + rc + rwr
  if (ratioTotal > 0) {
    return { wait: rw / ratioTotal, read: rr / ratioTotal, compute: rc / ratioTotal, write: rwr / ratioTotal, hasData: true }
  }
  const mw = positiveFinite(stage.waitMsAvg)
  const mr = positiveFinite(stage.readMsAvg)
  const mc = positiveFinite(stage.computeMsAvg)
  const mwr = positiveFinite(stage.writeMsAvg)
  const msTotal = mw + mr + mc + mwr
  if (msTotal <= 0) return { wait: 0, read: 0, compute: 0, write: 0, hasData: false }
  return { wait: mw / msTotal, read: mr / msTotal, compute: mc / msTotal, write: mwr / msTotal, hasData: true }
}

/** Human-readable compact record/row count for plan stage cards (e.g. "1.2M", "42.5K", "850"). */
export function formatPlanCount(value: number | undefined): string {
  if (value === undefined) return '—'
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`
  return value.toLocaleString('en-US')
}

/** Formats milliseconds into a compact stage duration or slot time string. */
export function formatPlanMs(ms: number | undefined): string {
  if (ms === undefined) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)} s`
  const m = Math.floor(s / 60)
  const rem = Math.round(s % 60)
  return rem ? `${m}m ${rem}s` : `${m}m`
}
