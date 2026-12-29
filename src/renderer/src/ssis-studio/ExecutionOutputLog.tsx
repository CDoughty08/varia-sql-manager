// Calm Pro Build & Execution Output log viewer (PR 8F).
// Grouped/foldable task & iteration tree + Flat chronological mode + Auto-Scroll Follow lock + Click-to-Pan + Copy Output.
// Zero inline <svg>, zero Unicode symbol/arrow glyphs (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts),
// zero navigator.clipboard calls (uses window.varia.writeClipboardText via preload, tests/keyboard-lint.test.ts).
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  ssisExecutionLimits,
  ssisRunIsOver,
  ssisRunStatusLabels,
  type SsisExecutionLogEntry,
  type SsisExecutionLogLevel,
  type SsisExecutionStatus,
  type SsisNodeExecutionStatus
} from '../../../shared/ssis-studio/execution'
import {
  formatPerfDuration,
  type SsisPerfNodeMetricView,
  type SsisPerfSnapshot
} from '../../../shared/ssis-studio/perf'
import type { IconId } from '../../../shared/icons'
import { observeResize, windowOf } from '../core/windows'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import ReservedLabel from '../kit/ReservedLabel'
import SearchField from '../kit/SearchField'
import Segmented from '../kit/Segmented'
import BarChoice from './BarChoice'
import ToolbarOverflow, { overflowItem, overflowLabel } from './ToolbarOverflow'

export type OutputFilter = 'all' | 'error' | 'warning' | 'info' | 'rows'
export type OutputViewMode = 'grouped' | 'flat'
export type OutputGroupStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'info'

export type ExecutionOutputLogEntry = SsisExecutionLogEntry & {
  readonly nodeId?: string
}

export interface ExecutionOutputKnownNode {
  readonly id: string
  readonly objectName: string
  readonly dtsId?: string
  readonly refId?: string
}

export interface ExecutionOutputJumpTarget {
  readonly nodeId: string
  readonly surface: 'controlFlow' | 'dataFlow'
  readonly dataFlowTaskId?: string
}

export interface ExecutionOutputGroup {
  readonly key: string
  readonly label: string
  readonly nodeId?: string
  readonly status: OutputGroupStatus
  readonly hostOrigin?: string
  readonly durationMs?: number
  readonly rowsProcessed?: number
  readonly executionCount?: number
  readonly errorCount: number
  readonly warningCount: number
  readonly totalErrorCount: number
  readonly totalWarningCount: number
  readonly totalEntryCount: number
  readonly entries: readonly ExecutionOutputLogEntry[]
  readonly jumpTarget: ExecutionOutputJumpTarget | null
}

export interface ExecutionOutputLogProps {
  readonly status: SsisExecutionStatus
  readonly packageName: string
  readonly entries: readonly ExecutionOutputLogEntry[]
  readonly errorCount: number
  readonly warningCount: number
  readonly droppedCount: number
  readonly trimmedCount?: number
  readonly summary?: string
  readonly nodeStatuses?: Readonly<Record<string, SsisNodeExecutionStatus>>
  readonly perfSnapshot?: SsisPerfSnapshot | null
  readonly knownNodes?: readonly ExecutionOutputKnownNode[]
  readonly defaultViewMode?: OutputViewMode
  readonly onJumpToNode?: (nodeId: string, surface: 'controlFlow' | 'dataFlow', dataFlowTaskId?: string) => void
  readonly onCopyText?: (text: string) => Promise<void> | void
  readonly onClear: () => void
}

export function formatLogTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '--:--:--'
  const pad2 = (n: number) => (n < 10 ? `0${n}` : `${n}`)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

export function isRemoteHostOrigin(origin: string | null | undefined): boolean {
  return typeof origin === 'string' && origin.trim().toLowerCase().startsWith('remote:')
}

export function formatHostOriginBadge(origin: string): string {
  const trimmed = origin.trim()
  if (isRemoteHostOrigin(trimmed)) return `[${trimmed}]`
  return trimmed
}

const countRows = (rows: number) => `${rows.toLocaleString()} ${rows === 1 ? 'row' : 'rows'}`

/** An entry's row count, unless its message says it already, in whatever way the host groups digits. */
export function logEntryRows({ rows, message }: SsisExecutionLogEntry): string | undefined {
  if (rows === undefined) return undefined
  const said = [...message.matchAll(/(\d[\d.,'\u2019\u00a0\u202f]*) rows?\b/gi)].some(match => match[1]!.replace(/\D/g, '') === String(rows))
  return said ? undefined : countRows(rows)
}

export function formatLogEntryForCopy(entry: SsisExecutionLogEntry): string {
  const rows = logEntryRows(entry), rowsSuffix = rows ? ` (${rows})` : ''
  const originPrefix = entry.hostOrigin ? `${formatHostOriginBadge(entry.hostOrigin)} ` : ''
  return `${formatLogTime(entry.timestamp)}\t${entry.level.toUpperCase()}\t${entry.source}\t${originPrefix}${entry.message}${rowsSuffix}`
}

export function formatVisibleOutputForCopy(entries: readonly SsisExecutionLogEntry[]): string {
  return entries.map(formatLogEntryForCopy).join('\n')
}

function normalizeAlias(value: string | null | undefined): string {
  if (!value) return ''
  return value.trim().replace(/^\{|\}$/g, '').toLowerCase()
}

function tailSegment(path: string | null | undefined): string {
  if (!path) return ''
  const trimmed = path.trim().replace(/^\\+|\\+$/g, '')
  const idx = trimmed.lastIndexOf('\\')
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed
}

function matchesFilter(level: SsisExecutionLogLevel, filter: OutputFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'info') return level === 'info' || level === 'progress'
  return level === filter
}

function matchesSearch(entry: ExecutionOutputLogEntry, queryLower: string, groupLabel?: string): boolean {
  if (!queryLower) return true
  if (entry.source.toLowerCase().includes(queryLower)) return true
  if (entry.message.toLowerCase().includes(queryLower)) return true
  if (entry.hostOrigin && entry.hostOrigin.toLowerCase().includes(queryLower)) return true
  if (groupLabel && groupLabel.toLowerCase().includes(queryLower)) return true
  return false
}

function lookupNodeStatus(
  nodeStatuses: Readonly<Record<string, SsisNodeExecutionStatus>> | undefined,
  candidates: readonly (string | null | undefined)[]
): SsisNodeExecutionStatus | undefined {
  if (!nodeStatuses) return undefined
  for (const raw of candidates) {
    if (!raw) continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    const direct = nodeStatuses[trimmed]
    if (direct) return direct
    const lower = trimmed.toLowerCase()
    const byLower = nodeStatuses[lower]
    if (byLower) return byLower
    const norm = normalizeAlias(trimmed)
    if (norm && nodeStatuses[norm]) return nodeStatuses[norm]
    const withBraces = `{${norm}}`
    if (nodeStatuses[withBraces]) return nodeStatuses[withBraces]
  }
  return undefined
}

export interface ExecutionOutputBaseBucket {
  readonly key: string
  readonly label: string
  readonly nodeId?: string
  readonly explicitNodeId: boolean
  readonly known?: ExecutionOutputKnownNode
  readonly rawSources: readonly string[]
  readonly rawSourceNorms: readonly string[]
  readonly totalEntryCount: number
  readonly totalErrorCount: number
  readonly totalWarningCount: number
  readonly visibleErrorCount: number
  readonly visibleWarningCount: number
  readonly maxRows: number
  readonly hasRows: boolean
  readonly hostOrigin?: string
  readonly entries: readonly ExecutionOutputLogEntry[]
  readonly entryKeys: readonly string[]
  readonly isSystemSource: boolean
  readonly isPackageSource: boolean
}

export interface ExecutionOutputBaseResult {
  readonly buckets: readonly ExecutionOutputBaseBucket[]
  readonly visibleEntries: readonly ExecutionOutputLogEntry[]
  readonly visibleEntryKeys: readonly string[]
  readonly rowKeyByEntry: ReadonlyMap<ExecutionOutputLogEntry, string>
  readonly bucketKeyByEntryKey: ReadonlyMap<string, string>
  readonly hasKnownCatalog: boolean
  readonly packageName: string
}

interface MetricCorrelationContext {
  readonly metricByAlias: Map<string, SsisPerfNodeMetricView>
  readonly dfCompByAlias: Map<string, { readonly name: string; readonly rows: number; readonly taskId?: string }>
}

function createMetricCorrelationContext(
  perfSnapshot: SsisPerfSnapshot | null | undefined
): MetricCorrelationContext {
  const metricByAlias = new Map<string, SsisPerfNodeMetricView>()
  const addMetricAlias = (raw: string | null | undefined, metric: SsisPerfNodeMetricView) => {
    const key = normalizeAlias(raw)
    if (key && !metricByAlias.has(key)) metricByAlias.set(key, metric)
  }
  if (perfSnapshot) {
    for (const m of perfSnapshot.nodeMetrics) {
      addMetricAlias(m.matchedNodeId, m)
      addMetricAlias(m.nodeId, m)
      addMetricAlias(m.executablePath, m)
      addMetricAlias(m.executableName, m)
      addMetricAlias(tailSegment(m.executablePath), m)
    }
  }

  const dfCompByAlias = new Map<string, { readonly name: string; readonly rows: number; readonly taskId?: string }>()
  if (perfSnapshot) {
    for (const p of perfSnapshot.dataFlowPaths) {
      const registerComp = (name: string) => {
        const key = normalizeAlias(name)
        if (!key) return
        const prev = dfCompByAlias.get(key)
        const rows = Math.max(prev?.rows ?? 0, p.rowsSent)
        dfCompByAlias.set(key, {
          name: prev?.name ?? name,
          rows,
          ...(prev?.taskId ?? p.matchedTaskId ? { taskId: (prev?.taskId ?? p.matchedTaskId) ?? undefined } : {})
        })
      }
      if (p.sourceComponent) registerComp(p.sourceComponent)
      if (p.destinationComponent) registerComp(p.destinationComponent)
    }
  }

  return { metricByAlias, dfCompByAlias }
}

/**
 * Stage 1 grouping: scans log entries once per [entries, filter, search, packageName, knownNodes],
 * completely decoupled from high-frequency perfSnapshot / nodeStatuses ticks.
 */
export function buildBaseExecutionOutputGroups(input: {
  readonly entries: readonly ExecutionOutputLogEntry[]
  readonly filter: OutputFilter
  readonly search: string
  readonly packageName: string
  readonly knownNodes?: readonly ExecutionOutputKnownNode[]
}): ExecutionOutputBaseResult {
  const knownByAlias = new Map<string, ExecutionOutputKnownNode>()
  const addKnownAlias = (raw: string | null | undefined, node: ExecutionOutputKnownNode) => {
    const key = normalizeAlias(raw)
    if (key && !knownByAlias.has(key)) knownByAlias.set(key, node)
  }
  if (input.knownNodes) {
    for (const node of input.knownNodes) {
      addKnownAlias(node.id, node)
      addKnownAlias(node.dtsId, node)
      addKnownAlias(node.refId, node)
      addKnownAlias(node.objectName, node)
      addKnownAlias(tailSegment(node.refId), node)
    }
  }

  const hasKnownCatalog = input.knownNodes !== undefined
  const packageNameNorm = normalizeAlias(input.packageName)
  const queryLower = input.search.trim().toLowerCase()

  interface MutableBucket {
    readonly key: string
    readonly label: string
    readonly nodeId?: string
    readonly explicitNodeId: boolean
    readonly known?: ExecutionOutputKnownNode
    readonly rawSources: Set<string>
    readonly rawSourceNorms: Set<string>
    totalEntryCount: number
    totalErrorCount: number
    totalWarningCount: number
    visibleErrorCount: number
    visibleWarningCount: number
    maxRows: number
    hasRows: boolean
    hostOrigin?: string
    readonly entries: ExecutionOutputLogEntry[]
    readonly entryKeys: string[]
    isSystemSource: boolean
    isPackageSource: boolean
  }

  const buckets = new Map<string, MutableBucket>()
  const visibleEntries: ExecutionOutputLogEntry[] = []
  const visibleEntryKeys: string[] = []
  const rowKeyByEntry = new Map<ExecutionOutputLogEntry, string>()
  const bucketKeyByEntryKey = new Map<string, string>()
  const seenKeyCounts = new Map<string, number>()

  for (const entry of input.entries) {
    const baseKey = `${entry.hostOrigin ?? ''}:${entry.seq}:${entry.timestamp}`
    const dupCount = seenKeyCounts.get(baseKey) ?? 0
    seenKeyCounts.set(baseKey, dupCount + 1)
    const rowKey = dupCount === 0 ? baseKey : `${baseKey}#${dupCount}`
    rowKeyByEntry.set(entry, rowKey)

    const entryNodeNorm = normalizeAlias(entry.nodeId)
    const sourceTrimmed = entry.source.trim()
    const sourceNorm = normalizeAlias(sourceTrimmed)
    const sourceTailNorm = normalizeAlias(tailSegment(sourceTrimmed))

    const known = (entryNodeNorm ? knownByAlias.get(entryNodeNorm) : undefined)
      ?? (sourceNorm ? knownByAlias.get(sourceNorm) : undefined)
      ?? (sourceTailNorm ? knownByAlias.get(sourceTailNorm) : undefined)

    const resolvedNodeId = entry.nodeId?.trim() || known?.id || undefined
    const key = known
      ? `node:${normalizeAlias(known.id)}`
      : entryNodeNorm
        ? `node:${entryNodeNorm}`
        : `src:${sourceTailNorm || sourceNorm || packageNameNorm || 'package'}`

    const label = known?.objectName || sourceTrimmed || input.packageName || 'Package'
    const isSystemSource = sourceNorm === 'varia.ssishost' || sourceNorm === ''
    const isPackageSource = sourceNorm === packageNameNorm || sourceNorm === 'package'

    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = {
        key,
        label,
        ...(resolvedNodeId ? { nodeId: resolvedNodeId } : {}),
        explicitNodeId: Boolean(entry.nodeId?.trim()),
        ...(known ? { known } : {}),
        rawSources: new Set<string>(),
        rawSourceNorms: new Set<string>(),
        totalEntryCount: 0,
        totalErrorCount: 0,
        totalWarningCount: 0,
        visibleErrorCount: 0,
        visibleWarningCount: 0,
        maxRows: 0,
        hasRows: false,
        entries: [],
        entryKeys: [],
        isSystemSource,
        isPackageSource
      }
      buckets.set(key, bucket)
    }

    if (entry.hostOrigin) {
      if (!bucket.hostOrigin || isRemoteHostOrigin(entry.hostOrigin)) {
        bucket.hostOrigin = entry.hostOrigin
      }
    }

    if (sourceTrimmed) {
      bucket.rawSources.add(sourceTrimmed)
      if (sourceNorm) bucket.rawSourceNorms.add(sourceNorm)
      if (sourceTailNorm) bucket.rawSourceNorms.add(sourceTailNorm)
    }
    bucket.totalEntryCount++
    if (entry.level === 'error') bucket.totalErrorCount++
    else if (entry.level === 'warning') bucket.totalWarningCount++

    if (entry.rows !== undefined && Number.isFinite(entry.rows) && entry.rows >= 0) {
      bucket.hasRows = true
      if (entry.rows > bucket.maxRows) bucket.maxRows = entry.rows
    }

    bucketKeyByEntryKey.set(rowKey, key)

    if (matchesFilter(entry.level, input.filter) && matchesSearch(entry, queryLower, bucket.label)) {
      bucket.entries.push(entry)
      bucket.entryKeys.push(rowKey)
      visibleEntries.push(entry)
      visibleEntryKeys.push(rowKey)
      if (entry.level === 'error') bucket.visibleErrorCount++
      else if (entry.level === 'warning') bucket.visibleWarningCount++
    }
  }

  const outBuckets: ExecutionOutputBaseBucket[] = []
  for (const b of buckets.values()) {
    if (b.entries.length === 0) continue
    outBuckets.push({
      key: b.key,
      label: b.label,
      ...(b.nodeId ? { nodeId: b.nodeId } : {}),
      explicitNodeId: b.explicitNodeId,
      ...(b.known ? { known: b.known } : {}),
      rawSources: [...b.rawSources],
      rawSourceNorms: [...b.rawSourceNorms],
      totalEntryCount: b.totalEntryCount,
      totalErrorCount: b.totalErrorCount,
      totalWarningCount: b.totalWarningCount,
      visibleErrorCount: b.visibleErrorCount,
      visibleWarningCount: b.visibleWarningCount,
      maxRows: b.maxRows,
      hasRows: b.hasRows,
      ...(b.hostOrigin ? { hostOrigin: b.hostOrigin } : {}),
      entries: b.entries,
      entryKeys: b.entryKeys,
      isSystemSource: b.isSystemSource,
      isPackageSource: b.isPackageSource
    })
  }

  return {
    buckets: outBuckets,
    visibleEntries,
    visibleEntryKeys,
    rowKeyByEntry,
    bucketKeyByEntryKey,
    hasKnownCatalog,
    packageName: input.packageName
  }
}

/**
 * Stage 2 enrichment: O(groups) pass that overlays live nodeStatuses & perfSnapshot metrics
 * onto pre-grouped buckets without re-scanning log entries.
 */
export function enrichExecutionOutputGroups(
  base: ExecutionOutputBaseResult,
  input: {
    readonly status: SsisExecutionStatus
    readonly nodeStatuses?: Readonly<Record<string, SsisNodeExecutionStatus>>
    readonly perfSnapshot?: SsisPerfSnapshot | null
  }
): {
  readonly groups: readonly ExecutionOutputGroup[]
  readonly visibleEntries: readonly ExecutionOutputLogEntry[]
  readonly jumpTargetByBucketKey: ReadonlyMap<string, ExecutionOutputJumpTarget>
} {
  const ctx = createMetricCorrelationContext(input.perfSnapshot)
  const groups: ExecutionOutputGroup[] = []
  const jumpTargetByBucketKey = new Map<string, ExecutionOutputJumpTarget>()

  for (const b of base.buckets) {
    let metric: SsisPerfNodeMetricView | undefined
    if (b.nodeId) {
      metric = ctx.metricByAlias.get(normalizeAlias(b.nodeId))
    }
    if (!metric) {
      for (const norm of b.rawSourceNorms) {
        const hit = ctx.metricByAlias.get(norm)
        if (hit) {
          metric = hit
          break
        }
      }
    }

    const dataFlowMetric = metric?.surface === 'dataFlow' ? metric : undefined
    let dfComp: { readonly name: string; readonly rows: number; readonly taskId?: string } | undefined
    for (const norm of b.rawSourceNorms) {
      const hit = ctx.dfCompByAlias.get(norm)
      if (hit) {
        dfComp = hit
        break
      }
    }

    const resolvedNodeId = dataFlowMetric
      ? (dataFlowMetric.matchedNodeId ?? dataFlowMetric.nodeId)
      : (b.nodeId || (metric && metric.kind !== 'Package' ? (metric.matchedNodeId ?? metric.nodeId) : undefined))

    const effectiveKey = dataFlowMetric
      ? `src:${normalizeAlias(dataFlowMetric.matchedNodeId ?? dataFlowMetric.nodeId)}`
      : b.key

    const effectiveLabel = dataFlowMetric
      ? (dataFlowMetric.executableName || b.label)
      : (b.known?.objectName || metric?.executableName || b.label)

    const liveStatus = lookupNodeStatus(input.nodeStatuses, [
      resolvedNodeId,
      b.known?.id,
      b.known?.dtsId,
      b.known?.refId,
      b.known?.objectName,
      metric?.matchedNodeId,
      metric?.nodeId,
      metric?.executablePath,
      metric?.executableName,
      effectiveLabel,
      ...b.rawSources
    ])

    let jumpTarget: ExecutionOutputJumpTarget | null = null
    if (metric && metric.kind !== 'Package') {
      jumpTarget = {
        nodeId: dataFlowMetric ? (dataFlowMetric.matchedNodeId ?? dataFlowMetric.nodeId) : (b.known?.id ?? metric.matchedNodeId ?? metric.nodeId),
        surface: metric.surface,
        ...(metric.dataFlowTaskId ? { dataFlowTaskId: metric.dataFlowTaskId } : {})
      }
    } else if (b.known && !dataFlowMetric) {
      jumpTarget = { nodeId: b.known.id, surface: 'controlFlow' }
    } else if (dfComp) {
      jumpTarget = {
        nodeId: dfComp.name,
        surface: 'dataFlow',
        ...(dfComp.taskId ? { dataFlowTaskId: dfComp.taskId } : {})
      }
    } else if (b.explicitNodeId && b.nodeId) {
      jumpTarget = { nodeId: b.nodeId, surface: 'controlFlow' }
    } else if (!b.isSystemSource && b.rawSources[0] && lookupNodeStatus(input.nodeStatuses, b.rawSources)) {
      jumpTarget = { nodeId: b.rawSources[0], surface: 'controlFlow' }
    } else if (!base.hasKnownCatalog && !b.isSystemSource && !b.isPackageSource && b.rawSources[0]) {
      jumpTarget = { nodeId: b.rawSources[0], surface: 'controlFlow' }
    }

    if (jumpTarget) {
      jumpTargetByBucketKey.set(b.key, jumpTarget)
    }

    const groupStatus = resolveGroupStatus(liveStatus, metric?.status, b.totalErrorCount, input.status)

    const metricRows = metric?.rowsProcessed ?? undefined
    const dfRows = dfComp?.rows
    const resolvedRows = Math.max(
      b.hasRows ? b.maxRows : -1,
      metricRows !== undefined && metricRows !== null && metricRows > 0 ? metricRows : -1,
      dfRows !== undefined && dfRows > 0 ? dfRows : -1
    )

    const durationMs = metric && metric.totalDurationMs > 0 ? metric.totalDurationMs : undefined
    const executionCount = metric && metric.executionCount > 1 ? metric.executionCount : undefined
    const hostOrigin = b.hostOrigin ?? metric?.hostOrigin ?? undefined

    groups.push({
      key: effectiveKey,
      label: effectiveLabel,
      ...(resolvedNodeId ? { nodeId: resolvedNodeId } : {}),
      status: groupStatus,
      ...(hostOrigin ? { hostOrigin } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(resolvedRows >= 0 ? { rowsProcessed: resolvedRows } : {}),
      ...(executionCount !== undefined ? { executionCount } : {}),
      errorCount: b.visibleErrorCount,
      warningCount: b.visibleWarningCount,
      totalErrorCount: b.totalErrorCount,
      totalWarningCount: b.totalWarningCount,
      totalEntryCount: b.totalEntryCount,
      entries: b.entries,
      jumpTarget
    })
  }

  return { groups, visibleEntries: base.visibleEntries, jumpTargetByBucketKey }
}

function resolveGroupStatus(
  liveNodeStatus: SsisNodeExecutionStatus | undefined,
  metricStatus: string | undefined,
  totalErrorCount: number,
  runStatus: SsisExecutionStatus
): OutputGroupStatus {
  const effective = liveNodeStatus ?? metricStatus
  if (effective === 'running') return 'running'
  if (effective === 'failed') return 'failed'
  if (effective === 'cancelled') return 'cancelled'
  if (effective === 'succeeded') return totalErrorCount > 0 ? 'failed' : 'succeeded'
  if (totalErrorCount > 0) return 'failed'
  if (runStatus === 'cancelled') return 'cancelled'
  return 'info'
}

export function buildExecutionOutputGroups(input: {
  readonly entries: readonly ExecutionOutputLogEntry[]
  readonly filter: OutputFilter
  readonly search: string
  readonly status: SsisExecutionStatus
  readonly packageName: string
  readonly nodeStatuses?: Readonly<Record<string, SsisNodeExecutionStatus>>
  readonly perfSnapshot?: SsisPerfSnapshot | null
  readonly knownNodes?: readonly ExecutionOutputKnownNode[]
}): {
  readonly groups: readonly ExecutionOutputGroup[]
  readonly visibleEntries: readonly ExecutionOutputLogEntry[]
  readonly jumpTargetBySeq: ReadonlyMap<string, ExecutionOutputJumpTarget>
} {
  const base = buildBaseExecutionOutputGroups({
    entries: input.entries,
    filter: input.filter,
    search: input.search,
    packageName: input.packageName,
    knownNodes: input.knownNodes
  })
  const enriched = enrichExecutionOutputGroups(base, {
    status: input.status,
    nodeStatuses: input.nodeStatuses,
    perfSnapshot: input.perfSnapshot
  })
  const jumpTargetBySeq = new Map<string, ExecutionOutputJumpTarget>()
  for (const [entryKey, bucketKey] of base.bucketKeyByEntryKey) {
    const target = enriched.jumpTargetByBucketKey.get(bucketKey)
    if (target) jumpTargetBySeq.set(entryKey, target)
  }
  return { groups: enriched.groups, visibleEntries: enriched.visibleEntries, jumpTargetBySeq }
}

function groupStatusMeta(status: OutputGroupStatus): {
  readonly icon: IconId
  readonly spin?: boolean
  readonly label: string
  readonly cls: string
} {
  switch (status) {
    case 'running': return { icon: 'loading', spin: true, label: ssisRunStatusLabels.running, cls: 'is-running' }
    case 'succeeded': return { icon: 'pass', label: ssisRunStatusLabels.succeeded, cls: 'is-succeeded' }
    case 'failed': return { icon: 'error', label: ssisRunStatusLabels.failed, cls: 'is-failed' }
    case 'cancelled': return { icon: 'circle-slash', label: ssisRunStatusLabels.cancelled, cls: 'is-cancelled' }
    default: return { icon: 'info', label: 'Info', cls: 'is-info' }
  }
}

async function copyTextViaBridge(text: string, onCopyText?: (text: string) => Promise<void> | void): Promise<boolean> {
  try {
    if (onCopyText) {
      await onCopyText(text)
      return true
    }
    if (typeof window !== 'undefined' && window.varia?.writeClipboardText) {
      const result = await window.varia.writeClipboardText(text)
      return result.ok
    }
  } catch {
    // Clipboard write unavailable; ignore cleanly.
  }
  return false
}

const SCROLL_PAUSE_THRESHOLD_PX = 24
const SCROLL_RESUME_THRESHOLD_PX = 8
const VIRTUAL_ROW_HEIGHT_PX = 24
const GROUP_HEADER_HEIGHT_PX = 28
const VIRTUAL_OVERSCAN_ROWS = 20
const VIRTUALIZE_THRESHOLD_ROWS = 80

const viewModes = [
  { value: 'grouped', label: 'Grouped', title: 'Group streaming events by Executable / Task with status, duration, and row counts' },
  { value: 'flat', label: 'Flat', title: 'Show flat chronological event stream' }
] as const satisfies readonly { readonly value: OutputViewMode; readonly label: string; readonly title: string }[]

export default function ExecutionOutputLog({
  status,
  packageName,
  entries,
  errorCount,
  warningCount,
  droppedCount,
  trimmedCount = 0,
  summary,
  nodeStatuses,
  perfSnapshot = null,
  knownNodes,
  defaultViewMode = 'grouped',
  onJumpToNode,
  onCopyText,
  onClear
}: ExecutionOutputLogProps) {
  const modeId = useId()
  const [viewMode, setViewMode] = useState<OutputViewMode>(defaultViewMode)
  const [filter, setFilter] = useState<OutputFilter>('all')
  const [search, setSearch] = useState('')
  const [follow, setFollow] = useState(true)
  const [manualOverrides, setManualOverrides] = useState<Readonly<Record<string, boolean>>>({})
  const [searchOverrides, setSearchOverrides] = useState<Readonly<Record<string, boolean>>>({})
  const [openedKeys, setOpenedKeys] = useState<ReadonlySet<string>>(new Set())
  const [copiedAll, setCopiedAll] = useState(false)
  const [copiedRowKey, setCopiedRowKey] = useState<string | null>(null)
  const [scrollState, setScrollState] = useState<{ readonly top: number; readonly height: number }>({ top: 0, height: 0 })

  const lastEntry = entries.length > 0 ? entries[entries.length - 1] : undefined
  const lastEntryKey = lastEntry
    ? `${lastEntry.hostOrigin ?? ''}:${lastEntry.seq}:${lastEntry.timestamp}:${entries.length}`
    : ''

  const bodyRef = useRef<HTMLDivElement | null>(null)
  const mountedRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const lastScrollHeightRef = useRef(0)
  const programmaticScrollRef = useRef(false)
  const scrollingDownRef = useRef(false)
  const draggingRef = useRef(false)
  const scrollRafRef = useRef<number | null>(null)
  const scrollRafViewRef = useRef<(Window & typeof globalThis) | null>(null)
  const prevLastEntryKeyRef = useRef(lastEntryKey)
  const prevViewModeRef = useRef(viewMode)
  const copyAllTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyRowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    mountedRef.current = true
    const el = bodyRef.current
    let resizeObs: { dispose: () => void } | undefined
    if (el) {
      const h = el.clientHeight
      if (h > 0) setScrollState(prev => (prev.height === h ? prev : { top: el.scrollTop, height: h }))
      resizeObs = observeResize(el, () => {
        const cur = bodyRef.current
        if (!cur) return
        const nextH = cur.clientHeight
        setScrollState(prev => (prev.height === nextH ? prev : { top: cur.scrollTop, height: nextH }))
      })
    }
    return () => {
      mountedRef.current = false
      resizeObs?.dispose()
      if (copyAllTimerRef.current) clearTimeout(copyAllTimerRef.current)
      if (copyRowTimerRef.current) clearTimeout(copyRowTimerRef.current)
      if (scrollRafRef.current !== null) {
        scrollRafViewRef.current?.cancelAnimationFrame?.(scrollRafRef.current)
        scrollRafRef.current = null
        scrollRafViewRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (entries.length === 0) {
      setManualOverrides({})
      setSearchOverrides({})
      setFollow(true)
    }
  }, [entries.length])

  useEffect(() => {
    setSearchOverrides({})
  }, [search])

  // Derive tab counts directly from buffered entries so counts always match rows displayed on click,
  // even after Clear or 2,000-entry ring buffer eviction.
  const bufferedCounts = useMemo(() => {
    let errors = 0
    let warnings = 0
    let info = 0
    let rows = 0
    for (let i = 0; i < entries.length; i++) {
      const level = entries[i]!.level
      if (level === 'error') errors++
      else if (level === 'warning') warnings++
      else if (level === 'rows') rows++
      else if (level === 'info' || level === 'progress') info++
    }
    return { errors, warnings, info, rows }
  }, [entries])
  const more = (shown: number, total: number, noun: string) => total > shown ? `${shown.toLocaleString()} buffered ${noun} (${total.toLocaleString()} total observed)` : undefined
  // Each has room for the count of a full log, so the bar and what folds in it stay the same while the log fills.
  const counted = (value: OutputFilter, name: string, count: number, title?: string) => ({ value, title, label: `${name} (${count})`, widest: `${name} (${ssisExecutionLimits.maxLogEntries})` })
  const filters = [
    counted('all', 'All', entries.length),
    counted('error', 'Errors', bufferedCounts.errors, more(bufferedCounts.errors, errorCount, 'errors')),
    counted('warning', 'Warnings', bufferedCounts.warnings, more(bufferedCounts.warnings, warningCount, 'warnings')),
    counted('info', 'Info', bufferedCounts.info),
    counted('rows', 'Row Counts', bufferedCounts.rows)
  ]

  // Stage 1: O(entries) grouping decoupled from live perfSnapshot & nodeStatuses ticks.
  const baseGrouped = useMemo(
    () => buildBaseExecutionOutputGroups({
      entries,
      filter,
      search,
      packageName,
      knownNodes
    }),
    [entries, filter, search, packageName, knownNodes]
  )

  // Stage 2: O(groups) enrichment overlaying live nodeStatuses & perfSnapshot metrics.
  const { groups, visibleEntries, jumpTargetByBucketKey } = useMemo(
    () => enrichExecutionOutputGroups(baseGrouped, {
      status,
      nodeStatuses,
      perfSnapshot
    }),
    [baseGrouped, status, nodeStatuses, perfSnapshot]
  )

  const hasHybridOrigins = useMemo(
    () => entries.some(e => Boolean(e.hostOrigin)) || Boolean(perfSnapshot?.spans.some(s => Boolean(s.hostOrigin))),
    [entries, perfSnapshot]
  )

  // A group opened because its task runs stays open until the run ends: the tasks of a loop start and end many times a
  // second, and closing their groups each time would throw the view about.
  if (ssisRunIsOver(status)) {
    if (openedKeys.size > 0) setOpenedKeys(new Set())
  } else {
    const started = groups.filter(group => group.status === 'running' && !openedKeys.has(group.key))
    if (started.length > 0) setOpenedKeys(new Set([...openedKeys, ...started.map(group => group.key)]))
  }

  const searchActive = search.trim().length > 0
  const filterActive = filter !== 'all'

  const isGroupExpanded = useCallback((group: ExecutionOutputGroup): boolean => {
    if (searchActive) {
      return Object.hasOwn(searchOverrides, group.key) ? searchOverrides[group.key]! : true
    }
    if (Object.hasOwn(manualOverrides, group.key)) {
      return manualOverrides[group.key]!
    }
    return group.status === 'running'
      || openedKeys.has(group.key)
      || group.totalErrorCount > 0
      || group.totalWarningCount > 0
      || filterActive
  }, [searchActive, searchOverrides, manualOverrides, openedKeys, filterActive])

  const toggleGroup = useCallback((group: ExecutionOutputGroup) => {
    const next = !isGroupExpanded(group)
    if (searchActive) {
      setSearchOverrides(prev => ({ ...prev, [group.key]: next }))
    } else {
      setManualOverrides(prev => ({ ...prev, [group.key]: next }))
    }
  }, [isGroupExpanded, searchActive])

  const handleExpandAll = useCallback(() => {
    const patch: Record<string, boolean> = {}
    for (const g of groups) patch[g.key] = true
    if (searchActive) setSearchOverrides(prev => ({ ...prev, ...patch }))
    else setManualOverrides(prev => ({ ...prev, ...patch }))
  }, [groups, searchActive])

  const handleCollapseAll = useCallback(() => {
    const patch: Record<string, boolean> = {}
    for (const g of groups) patch[g.key] = false
    if (searchActive) setSearchOverrides(prev => ({ ...prev, ...patch }))
    else setManualOverrides(prev => ({ ...prev, ...patch }))
  }, [groups, searchActive])

  const scrollToLatest = useCallback(() => {
    const el = bodyRef.current
    if (!el) return
    programmaticScrollRef.current = true
    el.scrollTop = el.scrollHeight
    lastScrollTopRef.current = el.scrollTop
    lastScrollHeightRef.current = el.scrollHeight
    if (el.clientHeight > 0) {
      setScrollState(prev => (prev.top === el.scrollTop && prev.height === el.clientHeight
        ? prev
        : { top: el.scrollTop, height: el.clientHeight }))
    }
    if (scrollRafRef.current !== null) {
      scrollRafViewRef.current?.cancelAnimationFrame?.(scrollRafRef.current)
      scrollRafRef.current = null
      scrollRafViewRef.current = null
    }
    const view = windowOf(el)
    if (typeof view.requestAnimationFrame === 'function') {
      scrollRafViewRef.current = view
      scrollRafRef.current = view.requestAnimationFrame(() => {
        scrollRafRef.current = null
        scrollRafViewRef.current = null
        programmaticScrollRef.current = false
      })
    } else {
      programmaticScrollRef.current = false
    }
  }, [])

  // Auto-scroll to latest entries ONLY when new entries actually arrive or viewMode switches
  // (never yank scroll when typing in search/filter or receiving perfSnapshot-only updates).
  useEffect(() => {
    const entryAdvanced = lastEntryKey !== prevLastEntryKeyRef.current
    const viewSwitched = viewMode !== prevViewModeRef.current
    prevLastEntryKeyRef.current = lastEntryKey
    prevViewModeRef.current = viewMode
    if (follow && (entryAdvanced || viewSwitched)) {
      scrollToLatest()
    }
  }, [lastEntryKey, viewMode, follow, scrollToLatest])

  const handleBodyScroll = useCallback(() => {
    const el = bodyRef.current
    if (!el) return
    if (el.clientHeight > 0) {
      setScrollState(prev => (prev.top === el.scrollTop && prev.height === el.clientHeight
        ? prev
        : { top: el.scrollTop, height: el.clientHeight }))
    }
    if (programmaticScrollRef.current) {
      // Ignore the async scroll event caused by our own scrollTop assignment,
      // while immediately honoring a real user scroll that moves scrollTop away.
      if (el.scrollTop === lastScrollTopRef.current) return
      programmaticScrollRef.current = false
      if (scrollRafRef.current !== null) {
        scrollRafViewRef.current?.cancelAnimationFrame?.(scrollRafRef.current)
        scrollRafRef.current = null
        scrollRafViewRef.current = null
      }
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const scrolledDown = el.scrollTop > lastScrollTopRef.current
    const scrolledUp = el.scrollTop < lastScrollTopRef.current - 1
    lastScrollTopRef.current = el.scrollTop
    // A group that opens or closes moves the view too; that is not the user scrolling away, who is noticed by the wheel,
    // a key or the press on the scroll bar. In a full log the lines above come and go at the same height, which can take
    // the view to its end, so only the user's own move there resumes.
    const resized = lastScrollHeightRef.current > 0 && el.scrollHeight !== lastScrollHeightRef.current
    lastScrollHeightRef.current = el.scrollHeight
    if (follow && !resized && ((scrolledUp && distanceFromBottom > 4) || distanceFromBottom > SCROLL_PAUSE_THRESHOLD_PX)) {
      setFollow(false)
    } else if (!follow && scrolledDown && (scrollingDownRef.current || draggingRef.current) && distanceFromBottom <= SCROLL_RESUME_THRESHOLD_PX && el.scrollHeight > el.clientHeight) {
      setFollow(true)
    }
  }, [follow])

  const handleToggleFollow = useCallback(() => {
    const next = !follow
    setFollow(next)
    if (next) scrollToLatest()
  }, [follow, scrollToLatest])

  const handleCopyVisible = useCallback(async () => {
    if (visibleEntries.length === 0) return
    const text = formatVisibleOutputForCopy(visibleEntries)
    const ok = await copyTextViaBridge(text, onCopyText)
    if (!ok || !mountedRef.current) return
    setCopiedAll(true)
    if (copyAllTimerRef.current) clearTimeout(copyAllTimerRef.current)
    copyAllTimerRef.current = setTimeout(() => {
      copyAllTimerRef.current = null
      if (mountedRef.current) setCopiedAll(false)
    }, 2000)
  }, [visibleEntries, onCopyText])

  const handleCopyRow = useCallback(async (entry: ExecutionOutputLogEntry, rowKey: string) => {
    const text = formatLogEntryForCopy(entry)
    const ok = await copyTextViaBridge(text, onCopyText)
    if (!ok || !mountedRef.current) return
    setCopiedRowKey(rowKey)
    if (copyRowTimerRef.current) clearTimeout(copyRowTimerRef.current)
    copyRowTimerRef.current = setTimeout(() => {
      copyRowTimerRef.current = null
      if (mountedRef.current) setCopiedRowKey(null)
    }, 1500)
  }, [onCopyText])

  return <div className="ssis-exec-log-view">
    <div className="ssis-exec-log-toolbar" role="toolbar" aria-label="Execution output controls">
      <BarChoice label="Output view mode" value={viewMode} options={viewModes} onChange={next => setViewMode(next as OutputViewMode)}>
        <Segmented id={modeId} label="Output view mode" value={viewMode} onChange={next => setViewMode(next as OutputViewMode)} segments={viewModes} />
      </BarChoice>

      {viewMode === 'grouped' && <>
        <button
          type="button"
          {...overflowItem}
          className="ui-button icon-button ssis-exec-tool-icon"
          title="Expand all task groups"
          aria-label="Expand all groups"
          disabled={groups.length === 0}
          onClick={handleExpandAll}
        >
          <Icon name="chevron-down" />
        </button>
        <button
          type="button"
          {...overflowItem}
          className="ui-button icon-button ssis-exec-tool-icon"
          title="Collapse all task groups"
          aria-label="Collapse all groups"
          disabled={groups.length === 0}
          onClick={handleCollapseAll}
        >
          <Icon name="collapse-all" />
        </button>
      </>}

      <span {...overflowLabel(1)} className="ssis-bar-sep" aria-hidden="true" />

      <BarChoice label="Output event filters" value={filter} options={filters} onChange={next => setFilter(next as OutputFilter)}>
        <div className="ssis-exec-filter-group" role="tablist" aria-label="Output event filters">
          {filters.map(({ value, label, widest, title }) => <button
            key={value}
            type="button"
            role="tab"
            aria-selected={filter === value}
            className={`ssis-exec-filter-btn${filter === value ? ' is-active' : ''}`}
            title={title}
            onClick={() => setFilter(value)}
          >
            <ReservedLabel text={label} options={[widest]} />
          </button>)}
        </div>
      </BarChoice>

      <div className="ssis-bar-spacer" />

      <SearchField className="ssis-exec-search-box" label="Filter execution output" placeholder="Filter events…" value={search} onChange={setSearch} />

      <button
        type="button"
        className={`ssis-exec-action-btn ssis-exec-follow-btn${follow ? ' is-following' : ' is-paused'}`}
        aria-pressed={follow}
        aria-label={follow ? 'Follow' : 'Jump to latest'}
        title={follow
          ? 'Auto-scroll follow active — click to pause auto-scroll'
          : 'Auto-scroll paused — click to jump to latest events and resume following'}
        onClick={handleToggleFollow}
      >
        <Icon name={follow ? 'pinned' : 'arrow-down'} />
        <span {...overflowLabel(1)}><ReservedLabel text={follow ? 'Follow' : 'Jump to latest'} options={['Follow', 'Jump to latest']} /></span>
      </button>

      <button
        type="button"
        {...overflowItem}
        className={`ssis-exec-action-btn${copiedAll ? ' is-copied' : ''}`}
        title="Copy all visible execution output (tab-separated)"
        aria-label={copiedAll ? 'Copied visible execution output' : 'Copy visible execution output'}
        disabled={visibleEntries.length === 0}
        onClick={() => { void handleCopyVisible() }}
      >
        <Icon name={copiedAll ? 'check' : 'copy'} />
        <ReservedLabel text={copiedAll ? 'Copied' : 'Copy'} options={['Copied', 'Copy']} />
      </button>

      <button
        type="button"
        {...overflowItem}
        className="ui-button icon-button ssis-exec-tool-icon"
        title="Clear execution output"
        aria-label="Clear execution output"
        disabled={entries.length === 0}
        onClick={onClear}
      >
        <Icon name="clear-all" />
      </button>
      <ToolbarOverflow />
    </div>

    <div
      ref={bodyRef}
      className="ssis-exec-output-body"
      role="log"
      aria-live="polite"
      onScroll={handleBodyScroll}
      onWheel={ev => {
        if (ev.deltaY !== 0) scrollingDownRef.current = ev.deltaY > 0
        if (ev.deltaY < 0 && ev.currentTarget.scrollTop > 0) setFollow(false)
      }}
      // The scroll event of the key tells whether it moved the view: a height that changed before the key is not its doing.
      onKeyDown={ev => {
        if (['ArrowUp', 'PageUp', 'Home'].includes(ev.key) || ev.shiftKey && (ev.key === 'Tab' || ev.key === ' ')) {
          scrollingDownRef.current = false
          lastScrollHeightRef.current = ev.currentTarget.scrollHeight
        } else if (['ArrowDown', 'PageDown', 'End', 'Tab', ' '].includes(ev.key)) scrollingDownRef.current = true
      }}
      // The scroll bar takes the release of the button, so the next move without a button tells of it.
      onPointerMove={ev => { if (ev.buttons === 0) draggingRef.current = false }}
      onPointerDown={ev => {
        draggingRef.current = true
        scrollingDownRef.current = false
        if (ev.target === ev.currentTarget && ev.nativeEvent.offsetX >= ev.currentTarget.clientWidth) setFollow(false)
      }}
    >
      {droppedCount > 0 && <div className="ssis-exec-log-note is-warning">Bounded event queue throttled {droppedCount.toLocaleString()} burst info/progress events.</div>}
      {trimmedCount > 0 && <div className="ssis-exec-log-note" aria-live="off">{trimmedCount.toLocaleString()} older {trimmedCount === 1 ? 'message' : 'messages'} left out.</div>}

      {visibleEntries.length === 0 ? entries.length > 0
        ? <EmptyState icon="filter" title="No matching events" detail="No event of this run matches the filter." />
        : status === 'idle'
          ? <EmptyState icon="output" title="No output yet" detail="Run the package or selected tasks to see their messages and row counts here." />
          // Also after Clear, so neither says that the run had no events.
          : <EmptyState icon="output" title={ssisRunIsOver(status) ? 'No messages to show' : status === 'starting' ? 'Starting the package…' : 'Waiting for events…'} detail={summary} /> : viewMode === 'grouped' ? <div className="ssis-exec-groups" data-testid="ssis-exec-grouped-list">
        {(() => {
          let totalExpandedRows = 0
          const expandedFlags = groups.map(group => {
            const exp = isGroupExpanded(group)
            if (exp) totalExpandedRows += group.entries.length
            return exp
          })
          const virtualizeGrouped = scrollState.height > 0 && totalExpandedRows > VIRTUALIZE_THRESHOLD_ROWS
          let cursorY = 0
          return groups.map((group, groupIndex) => {
            const expanded = expandedFlags[groupIndex]!
            const entriesTopPx = cursorY + GROUP_HEADER_HEIGHT_PX
            const entriesHeightPx = expanded ? group.entries.length * VIRTUAL_ROW_HEIGHT_PX : 0
            cursorY = entriesTopPx + entriesHeightPx
            const meta = groupStatusMeta(group.status)
            const filteredSubset = group.entries.length < group.totalEntryCount
            const eventCountText = filteredSubset
              ? `${group.entries.length}/${group.totalEntryCount} ${group.totalEntryCount === 1 ? 'event' : 'events'}`
              : `${group.entries.length} ${group.entries.length === 1 ? 'event' : 'events'}`
            const canJump = !!(onJumpToNode && group.jumpTarget)

            return <div
              key={group.key}
              className={`ssis-exec-group ${meta.cls}${expanded ? ' is-expanded' : ' is-collapsed'}`}
              data-group-status={group.status}
            >
              <div className="ssis-exec-group-header">
                <button
                  type="button"
                  className="ssis-exec-group-toggle"
                  aria-expanded={expanded}
                  onClick={() => toggleGroup(group)}
                >
                  <span className="ssis-exec-group-chevron" aria-hidden="true">
                    <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
                  </span>
                  <span className={`ssis-exec-group-status ${meta.cls}`} title={meta.label} aria-label={meta.label}>
                    <Icon name={meta.icon} spin={meta.spin} />
                  </span>
                  <span className="ssis-exec-group-name" title={group.label}>{group.label}</span>
                  <span className="ssis-exec-group-badges">
                    {group.hostOrigin && (hasHybridOrigins || isRemoteHostOrigin(group.hostOrigin)) && <span
                      className={`ssis-exec-group-pill ${isRemoteHostOrigin(group.hostOrigin) ? 'is-host-remote' : 'is-host-local'}`}
                      data-testid="ssis-exec-host-origin-badge"
                      title={isRemoteHostOrigin(group.hostOrigin)
                        ? `Executed on remote Windows host (${group.hostOrigin})`
                        : 'Executed locally on cross-platform .NET engine'}
                    >
                      {formatHostOriginBadge(group.hostOrigin)}
                    </span>}
                    {group.durationMs !== undefined && <span className="ssis-exec-group-pill is-duration" title="Task duration">
                      {formatPerfDuration(group.durationMs)}
                    </span>}
                    {group.rowsProcessed !== undefined && <span className="ssis-exec-group-pill is-rows" title="Rows processed">
                      {countRows(group.rowsProcessed)}
                    </span>}
                    {group.executionCount !== undefined && <span className="ssis-exec-group-pill is-iter" title={`${group.executionCount} loop iterations`}>
                      {group.executionCount} runs
                    </span>}
                    {group.errorCount > 0 && <span className="ssis-exec-group-pill is-err">
                      {group.errorCount} err
                    </span>}
                    {group.warningCount > 0 && <span className="ssis-exec-group-pill is-warn">
                      {group.warningCount} warn
                    </span>}
                    <span className="ssis-exec-group-pill is-count">{eventCountText}</span>
                  </span>
                </button>

                {canJump && group.jumpTarget && <button
                  type="button"
                  className="ui-button icon-button ssis-exec-jump-btn"
                  title={`Jump to ${group.label} on ${group.jumpTarget.surface === 'dataFlow' ? 'Data Flow' : 'Control Flow'} canvas`}
                  aria-label={`Jump to ${group.label} on canvas`}
                  onClick={() => onJumpToNode!(group.jumpTarget!.nodeId, group.jumpTarget!.surface, group.jumpTarget!.dataFlowTaskId)}
                >
                  <Icon name="references" />
                </button>}
              </div>

              {expanded && <div className="ssis-exec-group-entries">
                {(() => {
                  const localTop = scrollState.top - entriesTopPx
                  const localBottom = scrollState.top + scrollState.height - entriesTopPx
                  const overscanPx = VIRTUAL_OVERSCAN_ROWS * VIRTUAL_ROW_HEIGHT_PX
                  if (virtualizeGrouped && (localBottom < -overscanPx || localTop > entriesHeightPx + overscanPx)) {
                    return <div className="ssis-exec-virtual-spacer" style={{ height: `${entriesHeightPx}px` }} aria-hidden="true" />
                  }
                  const startIdx = virtualizeGrouped
                    ? Math.max(0, Math.floor(Math.max(0, localTop) / VIRTUAL_ROW_HEIGHT_PX) - VIRTUAL_OVERSCAN_ROWS)
                    : 0
                  const endIdx = virtualizeGrouped
                    ? Math.min(group.entries.length, Math.ceil(Math.max(0, localBottom) / VIRTUAL_ROW_HEIGHT_PX) + VIRTUAL_OVERSCAN_ROWS)
                    : group.entries.length
                  const slice = virtualizeGrouped ? group.entries.slice(startIdx, endIdx) : group.entries
                  const topPad = virtualizeGrouped ? startIdx * VIRTUAL_ROW_HEIGHT_PX : 0
                  const bottomPad = virtualizeGrouped ? Math.max(0, (group.entries.length - endIdx) * VIRTUAL_ROW_HEIGHT_PX) : 0
                  return <>
                    {topPad > 0 && <div className="ssis-exec-virtual-spacer" style={{ height: `${topPad}px` }} aria-hidden="true" />}
                    {slice.map((entry, offset) => {
                      const rowKey = baseGrouped.rowKeyByEntry.get(entry) ?? `${entry.hostOrigin ?? ''}:${entry.seq}:${entry.timestamp}:${startIdx + offset}`
                      const isCopied = copiedRowKey === rowKey
                      return <div
                        key={rowKey}
                        className={`ssis-exec-log-row is-grouped-entry is-${entry.level}`}
                      >
                        <span className="ssis-exec-log-ts">{formatLogTime(entry.timestamp)}</span>
                        <span className="ssis-exec-log-lvl">{entry.level.toUpperCase()}</span>
                        <span className="ssis-exec-log-msg">
                          {entry.hostOrigin && isRemoteHostOrigin(entry.hostOrigin) && <span
                            className="ssis-exec-log-origin is-remote"
                            data-testid="ssis-exec-entry-host-origin"
                          >
                            {formatHostOriginBadge(entry.hostOrigin)}
                          </span>}
                          {entry.message}
                          {logEntryRows(entry) && <span className="ssis-exec-log-rows">{logEntryRows(entry)}</span>}
                        </span>
                        <button
                          type="button"
                          className={`ui-button icon-button ssis-exec-row-copy${isCopied ? ' is-copied' : ''}`}
                          title={isCopied ? 'Copied' : 'Copy log entry'}
                          aria-label={isCopied ? 'Copied log entry' : `Copy log entry from ${entry.source}`}
                          onClick={() => { void handleCopyRow(entry, rowKey) }}
                        >
                          <Icon name={isCopied ? 'check' : 'copy'} />
                        </button>
                      </div>
                    })}
                    {bottomPad > 0 && <div className="ssis-exec-virtual-spacer" style={{ height: `${bottomPad}px` }} aria-hidden="true" />}
                  </>
                })()}
              </div>}
            </div>
          })
        })()}
      </div> : <div className="ssis-exec-flat-list" data-testid="ssis-exec-flat-list">
        {(() => {
          const useVirtual = scrollState.height > 0 && visibleEntries.length > VIRTUALIZE_THRESHOLD_ROWS
          const startIdx = useVirtual
            ? Math.max(0, Math.floor(scrollState.top / VIRTUAL_ROW_HEIGHT_PX) - VIRTUAL_OVERSCAN_ROWS)
            : 0
          const visibleSpan = useVirtual
            ? Math.ceil(scrollState.height / VIRTUAL_ROW_HEIGHT_PX) + VIRTUAL_OVERSCAN_ROWS * 2
            : visibleEntries.length
          const endIdx = useVirtual
            ? Math.min(visibleEntries.length, startIdx + visibleSpan)
            : visibleEntries.length
          const slice = useVirtual ? visibleEntries.slice(startIdx, endIdx) : visibleEntries
          const topPad = useVirtual ? startIdx * VIRTUAL_ROW_HEIGHT_PX : 0
          const bottomPad = useVirtual ? Math.max(0, (visibleEntries.length - endIdx) * VIRTUAL_ROW_HEIGHT_PX) : 0
          return <>
            {topPad > 0 && <div className="ssis-exec-virtual-spacer" style={{ height: `${topPad}px` }} aria-hidden="true" />}
            {slice.map((entry, offset) => {
              const rowKey = baseGrouped.rowKeyByEntry.get(entry) ?? `${entry.hostOrigin ?? ''}:${entry.seq}:${entry.timestamp}:${startIdx + offset}`
              const bucketKey = baseGrouped.bucketKeyByEntryKey.get(rowKey)
              const jumpTarget = bucketKey ? (jumpTargetByBucketKey.get(bucketKey) ?? null) : null
              const isCopied = copiedRowKey === rowKey
              return <div
                key={rowKey}
                className={`ssis-exec-log-row is-flat-entry is-${entry.level}`}
              >
                <span className="ssis-exec-log-ts">{formatLogTime(entry.timestamp)}</span>
                <span className="ssis-exec-log-lvl">{entry.level.toUpperCase()}</span>
                {onJumpToNode && jumpTarget ? <button
                  type="button"
                  className="ssis-exec-log-src is-jumpable"
                  title={`Jump to ${entry.source} on ${jumpTarget.surface === 'dataFlow' ? 'Data Flow' : 'Control Flow'} canvas`}
                  onClick={() => onJumpToNode(jumpTarget.nodeId, jumpTarget.surface, jumpTarget.dataFlowTaskId)}
                >
                  {entry.source}
                </button> : <span className="ssis-exec-log-src" title={entry.source}>{entry.source}</span>}
                <span className="ssis-exec-log-msg">
                  {entry.hostOrigin && (hasHybridOrigins || isRemoteHostOrigin(entry.hostOrigin)) && <span
                    className={`ssis-exec-log-origin ${isRemoteHostOrigin(entry.hostOrigin) ? 'is-remote' : 'is-local'}`}
                    data-testid="ssis-exec-entry-host-origin"
                  >
                    {formatHostOriginBadge(entry.hostOrigin)}
                  </span>}
                  {entry.message}
                  {logEntryRows(entry) && <span className="ssis-exec-log-rows">{logEntryRows(entry)}</span>}
                </span>
                <button
                  type="button"
                  className={`ui-button icon-button ssis-exec-row-copy${isCopied ? ' is-copied' : ''}`}
                  title={isCopied ? 'Copied' : 'Copy log entry'}
                  aria-label={isCopied ? 'Copied log entry' : `Copy log entry from ${entry.source}`}
                  onClick={() => { void handleCopyRow(entry, rowKey) }}
                >
                  <Icon name={isCopied ? 'check' : 'copy'} />
                </button>
              </div>
            })}
            {bottomPad > 0 && <div className="ssis-exec-virtual-spacer" style={{ height: `${bottomPad}px` }} aria-hidden="true" />}
          </>
        })()}
      </div>}
    </div>
  </div>
}
