import type {
  SsisExecutionEvent,
  SsisNodeExecutionStatus
} from '../../../../shared/ssis-studio/execution'
import { ssisPerfLimits } from '../../../../shared/ssis-studio/perf'
import {
  deriveLiveParentPath,
  inferLiveKind,
  type LiveNodeMeta,
  type LivePerfRunTracker,
  type MutableLiveSpan
} from './perf-tracker'

type SsisNodeStatusUpdate = Extract<SsisExecutionEvent, { readonly type: 'nodeStatus' }>['updates'][number]

function closeOpenSpans(
  openStack: MutableLiveSpan[] | undefined,
  closeAtMs: number,
  syntheticEnd: boolean
): MutableLiveSpan | undefined {
  if (!openStack || openStack.length === 0) return undefined
  let lastClosed: MutableLiveSpan | undefined
  for (const open of openStack) {
    open.status = 'succeeded'
    open.endedAtMs = Math.max(open.startedAtMs, closeAtMs)
    open.durationMs = Math.max(0, open.endedAtMs - open.startedAtMs)
    open.syntheticEnd = syntheticEnd
    lastClosed = open
  }
  openStack.length = 0
  return lastClosed
}

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return Math.max(a, b)
}

function recordHostClosedEnd(tracker: LivePerfRunTracker, nodeKey: string, endMs: number): void {
  const prev = tracker.lastHostClosedEndByNodeKey.get(nodeKey)
  if (prev === undefined || endMs > prev) tracker.lastHostClosedEndByNodeKey.set(nodeKey, endMs)
}

function recordSyntheticClosedSpan(tracker: LivePerfRunTracker, nodeKey: string, span: MutableLiveSpan): void {
  if (!span.syntheticEnd || span.endedAtMs === null) return
  if (!span.hasHostStart) {
    const prev = tracker.maxRendererClosedEndByNodeKey.get(nodeKey)
    if (prev === undefined || span.endedAtMs > prev) tracker.maxRendererClosedEndByNodeKey.set(nodeKey, span.endedAtMs)
  }
  if (span.endedAtMs <= span.startedAtMs) return
  const existing = tracker.lastSyntheticSpanByNodeKey.get(nodeKey)
  if (existing?.syntheticEnd && existing.hasHostStart && !span.hasHostStart) return
  tracker.lastSyntheticSpanByNodeKey.set(nodeKey, span)
}

function trimSyntheticClosedSpan(
  tracker: LivePerfRunTracker,
  nodeKey: string,
  nextHostStartMs: number
): void {
  const span = tracker.lastSyntheticSpanByNodeKey.get(nodeKey)
  if (!span?.syntheticEnd || span.endedAtMs === null) return
  if (span.endedAtMs > nextHostStartMs && span.startedAtMs <= nextHostStartMs) {
    span.endedAtMs = nextHostStartMs
    span.durationMs = Math.max(0, nextHostStartMs - span.startedAtMs)
    span.syntheticEnd = false
    tracker.lastSyntheticSpanByNodeKey.delete(nodeKey)
    recordHostClosedEnd(tracker, nodeKey, nextHostStartMs)
  }
}

function writeNodeStatusKeys(
  target: Record<string, SsisNodeExecutionStatus>,
  u: { readonly executableId?: string; readonly refId?: string; readonly name?: string; readonly status: SsisNodeExecutionStatus }
): void {
  for (const key of [u.executableId, u.refId, u.name]) {
    if (key) { target[key] = u.status; target[key.toLowerCase()] = u.status }
  }
}

export function reduceNodeStatusUpdates(
  updates: readonly SsisNodeStatusUpdate[],
  baseNodeStatuses: Readonly<Record<string, SsisNodeExecutionStatus>>,
  tracker: LivePerfRunTracker,
  resolveLiveNodeMeta: (keys: readonly (string | undefined)[]) => LiveNodeMeta | undefined
): Readonly<Record<string, SsisNodeExecutionStatus>> {
  const updated: Record<string, SsisNodeExecutionStatus> = { ...baseNodeStatuses }
  const nowRelMs = Math.max(0, Math.round(Date.now() - tracker.startedAtMs))
  for (const u of updates) {
    if (u.status === 'pending') {
      writeNodeStatusKeys(updated, u)
      continue
    }
    const meta = resolveLiveNodeMeta([u.executableId, u.refId, u.name])
    const canonicalNodeId = (meta?.nodeId ?? u.executableId ?? u.refId ?? u.name ?? '').trim()
    if (!canonicalNodeId) {
      writeNodeStatusKeys(updated, u)
      continue
    }
    const nodeKey = canonicalNodeId.toLowerCase()
    if (u.status === 'skipped') {
      writeNodeStatusKeys(updated, u)
      const closed = closeOpenSpans(tracker.activeByNodeKey.get(nodeKey), nowRelMs, true)
      if (closed) {
        tracker.lastClosedSpanByNodeKey.set(nodeKey, closed)
        recordSyntheticClosedSpan(tracker, nodeKey, closed)
      }
      continue
    }
    const execName = meta?.executableName ?? (u.name?.trim() || canonicalNodeId)
    const execPath = meta?.executablePath ?? (u.refId?.trim() || null)
    const parentNodeId = meta?.parentNodeId ?? deriveLiveParentPath(execPath)
    const kind = meta?.kind ?? inferLiveKind(execPath, execName)
    const lastClosed = tracker.lastClosedSpanByNodeKey.get(nodeKey)
    const lastHostClosedEnd = tracker.lastHostClosedEndByNodeKey.get(nodeKey)

    if (u.status === 'running') {
      let stack = tracker.activeByNodeKey.get(nodeKey)
      const top = stack && stack.length > 0 ? stack[stack.length - 1] : undefined
      const hasHostStart = u.startedAtMs !== undefined
      const rendererFloor = maxDefined(lastHostClosedEnd, maxDefined(tracker.maxRendererClosedEndByNodeKey.get(nodeKey), lastClosed?.endedAtMs ?? undefined))
      const startedAtMs = hasHostStart
        ? Math.max(0, Math.round(u.startedAtMs!))
        : Math.max(rendererFloor ?? 0, nowRelMs)
      if (top) {
        if (hasHostStart && !top.hasHostStart && startedAtMs <= top.startedAtMs) {
          if (lastHostClosedEnd !== undefined && startedAtMs < lastHostClosedEnd) continue
          trimSyntheticClosedSpan(tracker, nodeKey, startedAtMs)
          const hostFloor = tracker.lastHostClosedEndByNodeKey.get(nodeKey)
          top.startedAtMs = hostFloor !== undefined ? Math.max(hostFloor, startedAtMs) : startedAtMs
          top.hasHostStart = true
          writeNodeStatusKeys(updated, u)
          continue
        }
        if (startedAtMs <= top.startedAtMs) {
          writeNodeStatusKeys(updated, u)
          continue
        }
        // One executable cannot run twice at once inside its package; if status coalescing hid a completion,
        // close the prior open span at the new start before opening the next.
        const closed = closeOpenSpans(stack, startedAtMs, !hasHostStart)
        if (closed) {
          tracker.lastClosedSpanByNodeKey.set(nodeKey, closed)
          if (hasHostStart && closed.endedAtMs !== null) recordHostClosedEnd(tracker, nodeKey, closed.endedAtMs)
          else recordSyntheticClosedSpan(tracker, nodeKey, closed)
        }
      } else if (hasHostStart) {
        if (lastHostClosedEnd !== undefined && startedAtMs < lastHostClosedEnd) continue
        trimSyntheticClosedSpan(tracker, nodeKey, startedAtMs)
      }
      writeNodeStatusKeys(updated, u)
      const iter = (tracker.iterCountByNodeKey.get(nodeKey) ?? 0) + 1
      tracker.iterCountByNodeKey.set(nodeKey, iter)
      const span: MutableLiveSpan = {
        spanId: `${canonicalNodeId}#${iter}`,
        nodeId: canonicalNodeId,
        parentNodeId,
        executableId: meta?.executableId ?? (u.executableId?.trim() || null),
        executableName: execName,
        executablePath: execPath,
        kind,
        status: 'running',
        startedAtMs,
        endedAtMs: null,
        durationMs: null,
        iterationIndex: iter,
        rowsProcessed: null,
        hostOrigin: u.hostOrigin ?? null,
        hasHostStart
      }
      if (!stack) { stack = []; tracker.activeByNodeKey.set(nodeKey, stack) }
      stack.push(span)
      tracker.totalSpanCount += 1
      if (tracker.spans.length < ssisPerfLimits.maxSpans) tracker.spans.push(span)
      else tracker.spansTruncated = true
    } else {
      const stack = tracker.activeByNodeKey.get(nodeKey)
      const top = stack && stack.length > 0 ? stack[stack.length - 1] : undefined
      const rawStart = u.startedAtMs !== undefined ? Math.max(0, Math.round(u.startedAtMs)) : undefined
      const rawEnd = u.endedAtMs !== undefined ? Math.max(0, Math.round(u.endedAtMs)) : undefined
      const rawDurInput = u.durationMs !== undefined ? Math.max(0, Math.round(u.durationMs)) : undefined
      const effectiveEnd = rawEnd ?? (rawStart !== undefined && rawDurInput !== undefined ? rawStart + rawDurInput : undefined)
      if (top) {
        if (
          effectiveEnd !== undefined
          && (
            (top.hasHostStart === true
              && effectiveEnd < top.startedAtMs
              && (rawStart === undefined || rawStart < top.startedAtMs))
            || (lastHostClosedEnd !== undefined
              && effectiveEnd <= lastHostClosedEnd
              && (rawStart !== undefined
                ? rawStart < lastHostClosedEnd
                : Math.max(0, effectiveEnd - (rawDurInput ?? 0)) < lastHostClosedEnd))
          )
        ) {
          continue
        }
        writeNodeStatusKeys(updated, u)
        const popped = stack!.pop()!
        popped.status = u.status
        if (rawStart !== undefined) {
          trimSyntheticClosedSpan(tracker, nodeKey, rawStart)
          const hostFloor = tracker.lastHostClosedEndByNodeKey.get(nodeKey)
          popped.startedAtMs = hostFloor !== undefined ? Math.max(hostFloor, rawStart) : rawStart
          popped.hasHostStart = true
        } else if (rawEnd !== undefined && !popped.hasHostStart) {
          const derivedStart = Math.max(0, rawEnd - (rawDurInput ?? 0))
          trimSyntheticClosedSpan(tracker, nodeKey, derivedStart)
          const hostFloor = tracker.lastHostClosedEndByNodeKey.get(nodeKey)
          popped.startedAtMs = hostFloor !== undefined ? Math.max(hostFloor, derivedStart) : derivedStart
          popped.hasHostStart = true
        }
        const endIsHost = rawEnd !== undefined || (rawDurInput !== undefined && popped.hasHostStart === true)
        const end = effectiveEnd !== undefined
          ? Math.max(popped.startedAtMs, effectiveEnd)
          : rawDurInput !== undefined
            ? popped.startedAtMs + rawDurInput
            : Math.max(popped.startedAtMs, nowRelMs)
        popped.endedAtMs = end
        popped.syntheticEnd = !endIsHost
        const wallDur = Math.max(0, end - popped.startedAtMs)
        const rawDur = rawDurInput ?? wallDur
        popped.durationMs = effectiveEnd !== undefined ? Math.min(rawDur, wallDur) : rawDur
        if (u.hostOrigin) popped.hostOrigin = u.hostOrigin
        tracker.lastClosedSpanByNodeKey.set(nodeKey, popped)
        if (endIsHost) recordHostClosedEnd(tracker, nodeKey, end)
        else recordSyntheticClosedSpan(tracker, nodeKey, popped)
      } else {
        // Deduplicate repeated terminal notifications for the same invocation (e.g. OnTaskFailed + OnPostExecute).
        if (
          lastClosed
          && !lastClosed.syntheticEnd
          && rawStart !== undefined
          && rawStart === lastClosed.startedAtMs
          && (rawEnd !== undefined || rawDurInput !== undefined)
        ) {
          writeNodeStatusKeys(updated, u)
          lastClosed.status = u.status
          const prevEnd = lastClosed.endedAtMs ?? lastClosed.startedAtMs
          const end = rawEnd !== undefined
            ? Math.max(prevEnd, rawEnd)
            : Math.max(prevEnd, lastClosed.startedAtMs + rawDurInput!)
          lastClosed.endedAtMs = end
          const wallDur = Math.max(0, end - lastClosed.startedAtMs)
          const rawDur = rawDurInput ?? wallDur
          lastClosed.durationMs = Math.min(Math.max(lastClosed.durationMs ?? 0, rawDur), wallDur)
          if (u.hostOrigin) lastClosed.hostOrigin = u.hostOrigin
          recordHostClosedEnd(tracker, nodeKey, end)
          continue
        }
        // Ignore stale out-of-order terminal updates that ended inside or before the last host-closed span.
        if (
          lastHostClosedEnd !== undefined
          && effectiveEnd !== undefined
          && effectiveEnd <= lastHostClosedEnd
          && (rawStart === undefined || rawStart < lastHostClosedEnd)
        ) {
          continue
        }
        writeNodeStatusKeys(updated, u)
        const iter = (tracker.iterCountByNodeKey.get(nodeKey) ?? 0) + 1
        tracker.iterCountByNodeKey.set(nodeKey, iter)
        const rawDur = rawDurInput !== undefined
          ? rawDurInput
          : (rawStart !== undefined && rawEnd !== undefined ? Math.max(0, rawEnd - rawStart) : 0)
        const hostCandidateStart = rawStart ?? (rawEnd !== undefined ? Math.max(0, rawEnd - rawDur) : undefined)
        if (hostCandidateStart !== undefined) trimSyntheticClosedSpan(tracker, nodeKey, hostCandidateStart)
        const hostFloor = tracker.lastHostClosedEndByNodeKey.get(nodeKey)
        const rendererFloor = maxDefined(hostFloor, maxDefined(tracker.maxRendererClosedEndByNodeKey.get(nodeKey), lastClosed?.endedAtMs ?? undefined))
        let start: number
        let end: number
        let endIsHost: boolean
        let usedHostStart = rawStart !== undefined
        if (rawEnd === undefined && rawDurInput === undefined) {
          usedHostStart = rawStart !== undefined && (hostFloor === undefined || rawStart >= hostFloor)
          const point = usedHostStart ? rawStart! : Math.max(rendererFloor ?? 0, nowRelMs)
          start = point
          end = point
          endIsHost = false
        } else {
          endIsHost = effectiveEnd !== undefined
          const unclampedEnd = effectiveEnd ?? nowRelMs
          const unclampedStart = rawStart !== undefined ? rawStart : Math.max(0, unclampedEnd - rawDur)
          const floor = endIsHost ? hostFloor : rendererFloor
          start = floor !== undefined ? Math.max(floor, unclampedStart) : unclampedStart
          end = Math.max(start, unclampedEnd)
        }
        const dur = Math.min(rawDur, Math.max(0, end - start))
        const span: MutableLiveSpan = {
          spanId: `${canonicalNodeId}#${iter}`,
          nodeId: canonicalNodeId,
          parentNodeId,
          executableId: meta?.executableId ?? (u.executableId?.trim() || null),
          executableName: execName,
          executablePath: execPath,
          kind,
          status: u.status,
          startedAtMs: start,
          endedAtMs: end,
          durationMs: dur,
          iterationIndex: iter,
          rowsProcessed: null,
          hostOrigin: u.hostOrigin ?? null,
          hasHostStart: usedHostStart,
          syntheticEnd: !endIsHost
        }
        tracker.lastClosedSpanByNodeKey.set(nodeKey, span)
        if (endIsHost) recordHostClosedEnd(tracker, nodeKey, end)
        else recordSyntheticClosedSpan(tracker, nodeKey, span)
        tracker.totalSpanCount += 1
        if (tracker.spans.length < ssisPerfLimits.maxSpans) tracker.spans.push(span)
        else tracker.spansTruncated = true
      }
    }
  }
  return updated
}
