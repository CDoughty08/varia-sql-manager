// Calm Pro Build & Execution Output log viewer (PR 8F).
// Grouped/foldable task & iteration tree + Flat chronological mode + Auto-Scroll Follow lock + Click-to-Pan + Copy Output.
// Zero inline <svg>, zero Unicode symbol/arrow glyphs (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts),
// zero navigator.clipboard calls (uses window.varia.writeClipboardText via preload, tests/keyboard-lint.test.ts).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  SsisExecutionLogEntry,
  SsisExecutionLogLevel,
  SsisExecutionStatus,
  SsisNodeExecutionStatus
} from '../../../shared/ssis-studio/execution'
import {
  formatPerfDuration,
  type SsisPerfNodeMetricView,
  type SsisPerfSnapshot
} from '../../../shared/ssis-studio/perf'
import type { IconId } from '../../../shared/icons'
import Icon from '../Icon'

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

export function formatLogEntryForCopy(entry: SsisExecutionLogEntry): string {
  const rowsSuffix = entry.rows !== undefined ? ` (${entry.rows.toLocaleString()} rows)` : ''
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

interface CorrelationContext {
  readonly metricByAlias: Map<string, SsisPerfNodeMetricView>
  readonly knownByAlias: Map<string, ExecutionOutputKnownNode>
  readonly dfCompByAlias: Map<string, { readonly name: string; readonly rows: number; readonly taskId?: string }>
  readonly hasKnownCatalog: boolean
  readonly packageNameNorm: string
}

function createCorrelationContext(
  packageName: string,
  perfSnapshot: SsisPerfSnapshot | null | undefined,
  knownNodes: readonly ExecutionOutputKnownNode[] | undefined
): CorrelationContext {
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

  const knownByAlias = new Map<string, ExecutionOutputKnownNode>()
  const addKnownAlias = (raw: string | null | undefined, node: ExecutionOutputKnownNode) => {
    const key = normalizeAlias(raw)
    if (key && !knownByAlias.has(key)) knownByAlias.set(key, node)
  }
  if (knownNodes) {
    for (const node of knownNodes) {
      addKnownAlias(node.id, node)
      addKnownAlias(node.dtsId, node)
      addKnownAlias(node.refId, node)
      addKnownAlias(node.objectName, node)
      addKnownAlias(tailSegment(node.refId), node)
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

  return {
    metricByAlias,
    knownByAlias,
    dfCompByAlias,
    hasKnownCatalog: knownNodes !== undefined,
    packageNameNorm: normalizeAlias(packageName)
  }
}

function resolveEntryCorrelation(
  entry: ExecutionOutputLogEntry,
  ctx: CorrelationContext,
  nodeStatuses: Readonly<Record<string, SsisNodeExecutionStatus>> | undefined,
  packageName: string
): {
  readonly key: string
  readonly label: string
  readonly nodeId?: string
  readonly metric?: SsisPerfNodeMetricView
  readonly known?: ExecutionOutputKnownNode
  readonly dfComp?: { readonly name: string; readonly rows: number; readonly taskId?: string }
  readonly jumpTarget: ExecutionOutputJumpTarget | null
} {
  const entryNodeNorm = normalizeAlias(entry.nodeId)
  const sourceTrimmed = entry.source.trim()
  const sourceNorm = normalizeAlias(sourceTrimmed)
  const sourceTailNorm = normalizeAlias(tailSegment(sourceTrimmed))

  const metric = (entryNodeNorm ? ctx.metricByAlias.get(entryNodeNorm) : undefined)
    ?? (sourceNorm ? ctx.metricByAlias.get(sourceNorm) : undefined)
    ?? (sourceTailNorm ? ctx.metricByAlias.get(sourceTailNorm) : undefined)

  const isDataFlowMetric = metric?.surface === 'dataFlow'

  // Never let a Control Flow executable with a colliding name shadow a Data Flow component metric.
  const known = isDataFlowMetric
    ? undefined
    : ((entryNodeNorm ? ctx.knownByAlias.get(entryNodeNorm) : undefined)
      ?? (metric?.matchedNodeId ? ctx.knownByAlias.get(normalizeAlias(metric.matchedNodeId)) : undefined)
      ?? (metric?.nodeId ? ctx.knownByAlias.get(normalizeAlias(metric.nodeId)) : undefined)
      ?? (sourceNorm ? ctx.knownByAlias.get(sourceNorm) : undefined)
      ?? (sourceTailNorm ? ctx.knownByAlias.get(sourceTailNorm) : undefined))

  const dfComp = (sourceNorm ? ctx.dfCompByAlias.get(sourceNorm) : undefined)
    ?? (sourceTailNorm ? ctx.dfCompByAlias.get(sourceTailNorm) : undefined)

  const resolvedNodeId = isDataFlowMetric
    ? (metric.matchedNodeId ?? metric.nodeId)
    : (entry.nodeId?.trim()
      || known?.id
      || (metric && metric.kind !== 'Package' ? (metric.matchedNodeId ?? metric.nodeId) : undefined)
      || undefined)

  // Use a single stable canonical key that does not churn when perfSnapshot arrives mid-run:
  // Control Flow nodes key on known.id (when catalog is present), explicit entry.nodeId, or normalized source;
  // Data Flow component metrics stay on src:<id> so they neither churn on perfSnapshot arrival nor collide with Control Flow node:<id>.
  const key = isDataFlowMetric
    ? `src:${normalizeAlias(metric.matchedNodeId ?? metric.nodeId)}`
    : known
      ? `node:${normalizeAlias(known.id)}`
      : entryNodeNorm
        ? `node:${entryNodeNorm}`
        : `src:${sourceTailNorm || sourceNorm || ctx.packageNameNorm || 'package'}`

  const label = isDataFlowMetric
    ? (metric.executableName || sourceTrimmed || packageName || 'Package')
    : (known?.objectName
      || metric?.executableName
      || sourceTrimmed
      || packageName
      || 'Package')

  let jumpTarget: ExecutionOutputJumpTarget | null = null
  const isSystemSource = sourceNorm === 'varia.ssishost' || sourceNorm === ''
  const isPackageSource = sourceNorm === ctx.packageNameNorm || sourceNorm === 'package'

  if (metric && metric.kind !== 'Package') {
    jumpTarget = {
      nodeId: isDataFlowMetric ? (metric.matchedNodeId ?? metric.nodeId) : (known?.id ?? metric.matchedNodeId ?? metric.nodeId),
      surface: metric.surface,
      ...(metric.dataFlowTaskId ? { dataFlowTaskId: metric.dataFlowTaskId } : {})
    }
  } else if (known) {
    jumpTarget = { nodeId: known.id, surface: 'controlFlow' }
  } else if (dfComp) {
    jumpTarget = {
      nodeId: dfComp.name,
      surface: 'dataFlow',
      ...(dfComp.taskId ? { dataFlowTaskId: dfComp.taskId } : {})
    }
  } else if (entry.nodeId?.trim()) {
    jumpTarget = { nodeId: entry.nodeId.trim(), surface: 'controlFlow' }
  } else if (!isSystemSource && lookupNodeStatus(nodeStatuses, [sourceTrimmed])) {
    jumpTarget = { nodeId: sourceTrimmed, surface: 'controlFlow' }
  } else if (!ctx.hasKnownCatalog && !isSystemSource && !isPackageSource) {
    jumpTarget = { nodeId: sourceTrimmed, surface: 'controlFlow' }
  }

  return {
    key,
    label,
    ...(resolvedNodeId ? { nodeId: resolvedNodeId } : {}),
    ...(metric ? { metric } : {}),
    ...(known ? { known } : {}),
    ...(dfComp ? { dfComp } : {}),
    jumpTarget
  }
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
  const ctx = createCorrelationContext(input.packageName, input.perfSnapshot, input.knownNodes)
  const queryLower = input.search.trim().toLowerCase()

  interface MutableBucket {
    readonly key: string
    readonly label: string
    readonly nodeId?: string
    readonly metric?: SsisPerfNodeMetricView
    readonly known?: ExecutionOutputKnownNode
    readonly dfComp?: { readonly name: string; readonly rows: number; readonly taskId?: string }
    jumpTarget: ExecutionOutputJumpTarget | null
    readonly rawSources: Set<string>
    totalEntryCount: number
    totalErrorCount: number
    totalWarningCount: number
    visibleErrorCount: number
    visibleWarningCount: number
    maxRows: number
    hasRows: boolean
    hostOrigin?: string
    readonly entries: ExecutionOutputLogEntry[]
  }

  const buckets = new Map<string, MutableBucket>()
  const visibleEntries: ExecutionOutputLogEntry[] = []
  const jumpTargetBySeq = new Map<string, ExecutionOutputJumpTarget>()

  for (const entry of input.entries) {
    const corr = resolveEntryCorrelation(entry, ctx, input.nodeStatuses, input.packageName)
    let bucket = buckets.get(corr.key)
    if (!bucket) {
      bucket = {
        key: corr.key,
        label: corr.label,
        ...(corr.nodeId ? { nodeId: corr.nodeId } : {}),
        ...(corr.metric ? { metric: corr.metric } : {}),
        ...(corr.known ? { known: corr.known } : {}),
        ...(corr.dfComp ? { dfComp: corr.dfComp } : {}),
        jumpTarget: corr.jumpTarget,
        rawSources: new Set<string>(),
        totalEntryCount: 0,
        totalErrorCount: 0,
        totalWarningCount: 0,
        visibleErrorCount: 0,
        visibleWarningCount: 0,
        maxRows: 0,
        hasRows: false,
        ...(corr.metric?.hostOrigin ? { hostOrigin: corr.metric.hostOrigin } : {}),
        entries: []
      }
      buckets.set(corr.key, bucket)
    } else if (!bucket.jumpTarget && corr.jumpTarget) {
      bucket.jumpTarget = corr.jumpTarget
    }

    if (entry.hostOrigin) {
      if (!bucket.hostOrigin || isRemoteHostOrigin(entry.hostOrigin)) {
        bucket.hostOrigin = entry.hostOrigin
      }
    }

    if (entry.source.trim()) bucket.rawSources.add(entry.source.trim())
    bucket.totalEntryCount++
    if (entry.level === 'error') bucket.totalErrorCount++
    else if (entry.level === 'warning') bucket.totalWarningCount++

    if (entry.rows !== undefined && Number.isFinite(entry.rows) && entry.rows >= 0) {
      bucket.hasRows = true
      if (entry.rows > bucket.maxRows) bucket.maxRows = entry.rows
    }

    if (corr.jumpTarget) {
      jumpTargetBySeq.set(`${entry.seq}:${entry.timestamp}`, corr.jumpTarget)
    }

    if (matchesFilter(entry.level, input.filter) && matchesSearch(entry, queryLower, bucket.label)) {
      bucket.entries.push(entry)
      visibleEntries.push(entry)
      if (entry.level === 'error') bucket.visibleErrorCount++
      else if (entry.level === 'warning') bucket.visibleWarningCount++
    }
  }

  const groups: ExecutionOutputGroup[] = []
  for (const b of buckets.values()) {
    if (b.entries.length === 0) continue

    const liveStatus = lookupNodeStatus(input.nodeStatuses, [
      b.nodeId,
      b.known?.id,
      b.known?.dtsId,
      b.known?.refId,
      b.known?.objectName,
      b.metric?.matchedNodeId,
      b.metric?.nodeId,
      b.metric?.executablePath,
      b.metric?.executableName,
      b.label,
      ...b.rawSources
    ])

    const groupStatus = resolveGroupStatus(liveStatus, b.metric?.status, b.totalErrorCount, input.status)

    const metricRows = b.metric?.rowsProcessed ?? undefined
    const dfRows = b.dfComp?.rows
    const resolvedRows = Math.max(
      b.hasRows ? b.maxRows : -1,
      metricRows !== undefined && metricRows !== null && metricRows > 0 ? metricRows : -1,
      dfRows !== undefined && dfRows > 0 ? dfRows : -1
    )

    const durationMs = b.metric && b.metric.totalDurationMs > 0 ? b.metric.totalDurationMs : undefined
    const executionCount = b.metric && b.metric.executionCount > 1 ? b.metric.executionCount : undefined

    groups.push({
      key: b.key,
      label: b.label,
      ...(b.nodeId ? { nodeId: b.nodeId } : {}),
      status: groupStatus,
      ...(b.hostOrigin ? { hostOrigin: b.hostOrigin } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(resolvedRows >= 0 ? { rowsProcessed: resolvedRows } : {}),
      ...(executionCount !== undefined ? { executionCount } : {}),
      errorCount: b.visibleErrorCount,
      warningCount: b.visibleWarningCount,
      totalErrorCount: b.totalErrorCount,
      totalWarningCount: b.totalWarningCount,
      totalEntryCount: b.totalEntryCount,
      entries: b.entries,
      jumpTarget: b.jumpTarget
    })
  }

  return { groups, visibleEntries, jumpTargetBySeq }
}

function groupStatusMeta(status: OutputGroupStatus): {
  readonly icon: IconId
  readonly spin?: boolean
  readonly label: string
  readonly cls: string
} {
  switch (status) {
    case 'running': return { icon: 'loading', spin: true, label: 'Running', cls: 'is-running' }
    case 'succeeded': return { icon: 'pass', label: 'Succeeded', cls: 'is-succeeded' }
    case 'failed': return { icon: 'error', label: 'Failed', cls: 'is-failed' }
    case 'cancelled': return { icon: 'circle-slash', label: 'Cancelled', cls: 'is-cancelled' }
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

export default function ExecutionOutputLog({
  status,
  packageName,
  entries,
  errorCount,
  warningCount,
  droppedCount,
  summary,
  nodeStatuses,
  perfSnapshot = null,
  knownNodes,
  defaultViewMode = 'grouped',
  onJumpToNode,
  onCopyText,
  onClear
}: ExecutionOutputLogProps) {
  const [viewMode, setViewMode] = useState<OutputViewMode>(defaultViewMode)
  const [filter, setFilter] = useState<OutputFilter>('all')
  const [search, setSearch] = useState('')
  const [follow, setFollow] = useState(true)
  const [manualOverrides, setManualOverrides] = useState<Readonly<Record<string, boolean>>>({})
  const [searchOverrides, setSearchOverrides] = useState<Readonly<Record<string, boolean>>>({})
  const [copiedAll, setCopiedAll] = useState(false)
  const [copiedRowKey, setCopiedRowKey] = useState<string | null>(null)

  const lastEntryKey = entries.length > 0
    ? `${entries[entries.length - 1]!.seq}:${entries[entries.length - 1]!.timestamp}`
    : ''

  const bodyRef = useRef<HTMLDivElement | null>(null)
  const mountedRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const programmaticScrollRef = useRef(false)
  const scrollRafRef = useRef<number | null>(null)
  const prevLastEntryKeyRef = useRef(lastEntryKey)
  const prevViewModeRef = useRef(viewMode)
  const copyAllTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyRowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyAllTimerRef.current) clearTimeout(copyAllTimerRef.current)
      if (copyRowTimerRef.current) clearTimeout(copyRowTimerRef.current)
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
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

  const rowEventCount = useMemo(
    () => entries.reduce((acc, e) => acc + (e.level === 'rows' ? 1 : 0), 0),
    [entries]
  )
  const infoEventCount = useMemo(
    () => entries.reduce((acc, e) => acc + (e.level === 'info' || e.level === 'progress' ? 1 : 0), 0),
    [entries]
  )

  const { groups, visibleEntries, jumpTargetBySeq } = useMemo(
    () => buildExecutionOutputGroups({
      entries,
      filter,
      search,
      status,
      packageName,
      nodeStatuses,
      perfSnapshot,
      knownNodes
    }),
    [entries, filter, search, status, packageName, nodeStatuses, perfSnapshot, knownNodes]
  )

  const hasHybridOrigins = useMemo(
    () => entries.some(e => Boolean(e.hostOrigin)) || Boolean(perfSnapshot?.spans.some(s => Boolean(s.hostOrigin))),
    [entries, perfSnapshot]
  )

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
      || group.totalErrorCount > 0
      || group.totalWarningCount > 0
      || filterActive
  }, [searchActive, searchOverrides, manualOverrides, filterActive])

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
    if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = null
    }
    if (typeof requestAnimationFrame === 'function') {
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null
        programmaticScrollRef.current = false
      })
    } else {
      programmaticScrollRef.current = false
    }
  }, [])

  // Auto-scroll to latest entries while Follow is locked on during active streaming,
  // including when the 2,000-entry ring buffer slides at constant length or when switching viewMode.
  useEffect(() => {
    const entryAdvanced = lastEntryKey !== prevLastEntryKeyRef.current
    const viewSwitched = viewMode !== prevViewModeRef.current
    prevLastEntryKeyRef.current = lastEntryKey
    prevViewModeRef.current = viewMode
    const isLive = status === 'running' || status === 'starting' || status === 'paused'
    if (follow && (isLive || entryAdvanced || viewSwitched)) {
      scrollToLatest()
    }
  }, [lastEntryKey, visibleEntries.length, viewMode, follow, status, scrollToLatest])

  const handleBodyScroll = useCallback(() => {
    const el = bodyRef.current
    if (!el) return
    if (programmaticScrollRef.current) {
      // Ignore the async scroll event caused by our own scrollTop assignment,
      // while immediately honoring a real user scroll that moves scrollTop away.
      if (el.scrollTop === lastScrollTopRef.current) return
      programmaticScrollRef.current = false
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const scrolledDown = el.scrollTop > lastScrollTopRef.current
    lastScrollTopRef.current = el.scrollTop
    if (follow && distanceFromBottom > SCROLL_PAUSE_THRESHOLD_PX) {
      setFollow(false)
    } else if (!follow && scrolledDown && distanceFromBottom <= SCROLL_RESUME_THRESHOLD_PX && el.scrollHeight > el.clientHeight) {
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
      <div className="ssis-exec-mode-group" role="tablist" aria-label="Output view mode">
        <button
          type="button"
          role="tab"
          aria-selected={viewMode === 'grouped'}
          className={`ssis-exec-mode-btn${viewMode === 'grouped' ? ' is-active' : ''}`}
          title="Group streaming events by Executable / Task with status, duration, and row counts"
          onClick={() => setViewMode('grouped')}
        >
          <Icon name="list-tree" />
          <span>Grouped</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={viewMode === 'flat'}
          className={`ssis-exec-mode-btn${viewMode === 'flat' ? ' is-active' : ''}`}
          title="Show flat chronological event stream"
          onClick={() => setViewMode('flat')}
        >
          <Icon name="list-flat" />
          <span>Flat</span>
        </button>
      </div>

      {viewMode === 'grouped' && <>
        <button
          type="button"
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
          className="ui-button icon-button ssis-exec-tool-icon"
          title="Collapse all task groups"
          aria-label="Collapse all groups"
          disabled={groups.length === 0}
          onClick={handleCollapseAll}
        >
          <Icon name="collapse-all" />
        </button>
      </>}

      <span className="ssis-bar-sep" aria-hidden="true" />

      <div className="ssis-exec-filter-group" role="tablist" aria-label="Output event filters">
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'all'}
          className={`ssis-exec-filter-btn${filter === 'all' ? ' is-active' : ''}`}
          onClick={() => setFilter('all')}
        >
          All ({entries.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'error'}
          className={`ssis-exec-filter-btn${filter === 'error' ? ' is-active' : ''}`}
          onClick={() => setFilter('error')}
        >
          Errors ({errorCount})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'warning'}
          className={`ssis-exec-filter-btn${filter === 'warning' ? ' is-active' : ''}`}
          onClick={() => setFilter('warning')}
        >
          Warnings ({warningCount})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'info'}
          className={`ssis-exec-filter-btn${filter === 'info' ? ' is-active' : ''}`}
          onClick={() => setFilter('info')}
        >
          Info ({infoEventCount})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'rows'}
          className={`ssis-exec-filter-btn${filter === 'rows' ? ' is-active' : ''}`}
          onClick={() => setFilter('rows')}
        >
          Row Counts ({rowEventCount})
        </button>
      </div>

      <div className="ssis-bar-spacer" />

      <div className="ssis-exec-search-box">
        <Icon name="filter" />
        <input
          type="search"
          aria-label="Filter execution output"
          placeholder="Filter events…"
          value={search}
          onChange={event => setSearch(event.target.value)}
        />
      </div>

      <button
        type="button"
        className={`ssis-exec-action-btn ssis-exec-follow-btn${follow ? ' is-following' : ' is-paused'}`}
        aria-pressed={follow}
        title={follow
          ? 'Auto-scroll follow active — click to pause auto-scroll'
          : 'Auto-scroll paused — click to jump to latest events and resume following'}
        onClick={handleToggleFollow}
      >
        <Icon name={follow ? 'pinned' : 'arrow-down'} />
        <span>{follow ? 'Follow' : 'Jump to latest'}</span>
      </button>

      <button
        type="button"
        className={`ssis-exec-action-btn${copiedAll ? ' is-copied' : ''}`}
        title="Copy all visible execution output (tab-separated)"
        aria-label={copiedAll ? 'Copied visible execution output' : 'Copy visible execution output'}
        disabled={visibleEntries.length === 0}
        onClick={() => { void handleCopyVisible() }}
      >
        <Icon name={copiedAll ? 'check' : 'copy'} />
        <span>{copiedAll ? 'Copied' : 'Copy'}</span>
      </button>

      <button
        type="button"
        className="ui-button icon-button ssis-exec-tool-icon"
        title="Clear execution output"
        aria-label="Clear execution output"
        disabled={entries.length === 0}
        onClick={onClear}
      >
        <Icon name="clear-all" />
      </button>
    </div>

    <div
      ref={bodyRef}
      className="ssis-exec-output-body"
      role="log"
      aria-live="polite"
      onScroll={handleBodyScroll}
    >
      {droppedCount > 0 && <div className="ssis-exec-log-row is-warning">
        <span className="ssis-exec-log-ts">--:--:--</span>
        <span className="ssis-exec-log-lvl">WARN</span>
        <span className="ssis-exec-log-src">Varia.SsisHost</span>
        <span className="ssis-exec-log-msg">Bounded event queue throttled {droppedCount.toLocaleString()} burst info/progress events.</span>
      </div>}

      {visibleEntries.length === 0 ? <div className="ssis-exec-output-empty">
        {entries.length === 0
          ? (summary || (status === 'idle' ? 'Run the package or selected tasks to stream live IDTSEvents and Data Flow row counts here.' : 'Waiting for execution events…'))
          : 'No execution events match the active filter.'}
      </div> : viewMode === 'grouped' ? <div className="ssis-exec-groups" data-testid="ssis-exec-grouped-list">
        {groups.map(group => {
          const expanded = isGroupExpanded(group)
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
                    {group.rowsProcessed.toLocaleString()} rows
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
              {group.entries.map(entry => {
                const rowKey = `${entry.seq}:${entry.timestamp}`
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
                    {entry.rows !== undefined && <span className="ssis-exec-log-rows">{entry.rows.toLocaleString()} rows</span>}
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
            </div>}
          </div>
        })}
      </div> : <div className="ssis-exec-flat-list" data-testid="ssis-exec-flat-list">
        {visibleEntries.map(entry => {
          const rowKey = `${entry.seq}:${entry.timestamp}`
          const jumpTarget = jumpTargetBySeq.get(rowKey) ?? null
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
              {entry.rows !== undefined && <span className="ssis-exec-log-rows">{entry.rows.toLocaleString()} rows</span>}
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
      </div>}
    </div>
  </div>
}
