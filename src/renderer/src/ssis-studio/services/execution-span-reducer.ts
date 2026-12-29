import type {
  SsisExecutionEvent,
  SsisNodeExecutionStatus
} from '../../../../shared/ssis-studio/execution'
import { ssisPerfLimits } from '../../../../shared/ssis-studio/perf'
import {
  addHiddenRun,
  deriveLiveParentPath,
  inferLiveKind,
  type LiveNodeMeta,
  type LivePerfRunTracker,
  type MutableLiveSpan
} from './perf-tracker'

type StatusKeys = { readonly executableId?: string; readonly refId?: string; readonly name?: string; readonly status: SsisNodeExecutionStatus }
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
  if (span.hostStartMs === undefined) {
    const prev = tracker.maxRendererClosedEndByNodeKey.get(nodeKey)
    if (prev === undefined || span.endedAtMs > prev) tracker.maxRendererClosedEndByNodeKey.set(nodeKey, span.endedAtMs)
  }
  if (span.endedAtMs <= span.startedAtMs) return
  const existing = tracker.lastSyntheticSpanByNodeKey.get(nodeKey)
  if (existing?.syntheticEnd && existing.hostStartMs !== undefined && span.hostStartMs === undefined) return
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

const maxRecentHiddenRuns = 16

/** Keeps a run that leaves the live view in its node's figures, so that they never go down. */
function hideRun(tracker: LivePerfRunTracker, nodeKey: string, span: MutableLiveSpan): void {
  let hidden = tracker.hiddenRunsByNodeKey.get(nodeKey)
  if (!hidden) { hidden = { recent: [], total: undefined }; tracker.hiddenRunsByNodeKey.set(nodeKey, hidden) }
  hidden.recent.push(span)
  if (hidden.recent.length <= maxRecentHiddenRuns) return
  const last = tracker.lastClosedSpanByNodeKey.get(nodeKey), lastSynthetic = tracker.lastSyntheticSpanByNodeKey.get(nodeKey)
  const [settled] = hidden.recent.splice(hidden.recent.findIndex(s => s !== last && s !== lastSynthetic), 1)
  hidden.total = addHiddenRun(hidden.total, settled!)
}

/**
 * Hides one closed pass of the task with the most of them, so that a loop never keeps what runs later out of the live view.
 * The latest pass goes first, a failed one last, and a task loses its only span just to its own next pass.
 */
function hideRepeatedPass(tracker: LivePerfRunTracker, nextNodeKey: string): boolean {
  const repeated = [...tracker.keptSpansByNodeKey].filter(([nodeKey, kept]) => kept > 1 || (kept === 1 && nodeKey === nextNodeKey)).sort((a, b) => b[1] - a[1])
  for (const [nodeKey, kept] of repeated) {
    let at = -1
    for (let i = tracker.spans.length - 1; i >= 0; i--) {
      const span = tracker.spans[i]!
      if (span.endedAtMs === null || span.nodeId.toLowerCase() !== nodeKey) continue
      if (at < 0 || span.status !== 'failed') at = i
      if (span.status !== 'failed') break
    }
    if (at < 0) continue
    hideRun(tracker, nodeKey, tracker.spans.splice(at, 1)[0]!)
    tracker.keptSpansByNodeKey.set(nodeKey, kept - 1)
    return true
  }
  return false
}

function addSpan(tracker: LivePerfRunTracker, nodeKey: string, span: MutableLiveSpan): void {
  tracker.totalSpanCount += 1
  if (tracker.spans.length >= ssisPerfLimits.maxSpans) {
    tracker.spansTruncated = true
    if (!hideRepeatedPass(tracker, nodeKey)) return
  }
  tracker.spans.push(span)
  tracker.keptSpansByNodeKey.set(nodeKey, (tracker.keptSpansByNodeKey.get(nodeKey) ?? 0) + 1)
}

/** The closed span of the run that the host said started at `hostStartMs`. */
function findClosedRun(tracker: LivePerfRunTracker, nodeKey: string, hostStartMs: number): MutableLiveSpan | undefined {
  for (let i = tracker.spans.length - 1; i >= 0; i--) {
    const span = tracker.spans[i]!
    if (span.nodeId.toLowerCase() === nodeKey && span.hostStartMs === hostStartMs && span.endedAtMs !== null) return span
  }
  return tracker.hiddenRunsByNodeKey.get(nodeKey)?.recent.find(span => span.hostStartMs === hostStartMs)
}

const bracedId = (id: string | null | undefined): string | undefined => {
  const trimmed = id?.trim().toLowerCase()
  return trimmed && /^\{.+\}$/.test(trimmed) ? trimmed : undefined
}

/**
 * The node an update belongs to. A child package reports into its caller's run, and its paths and names repeat the caller's
 * (every package is `Package`), so a path or a name counts only when the ids do not say that it is another executable.
 */
function resolveUpdateNode(
  u: SsisNodeStatusUpdate,
  resolve: (keys: readonly (string | undefined)[]) => LiveNodeMeta | undefined
): { readonly meta?: LiveNodeMeta; readonly statusKeys: StatusKeys; readonly sharedPath: boolean } {
  if (u.nodeId) {
    // The engine says that it runs in a child package. The canvas shows the caller, so none of the caller's keys take its status.
    const own = (key: string | undefined): string | undefined => resolve([key]) ? undefined : key
    return { statusKeys: { status: u.status, executableId: own(u.executableId), name: own(u.name) }, sharedPath: true }
  }
  const byId = resolve([u.executableId])
  const id = bracedId(u.executableId)
  if (byId || !id) return { meta: byId ?? resolve([u.refId, u.name]), statusKeys: u, sharedPath: false }
  const isOther = (meta: LiveNodeMeta | undefined): boolean => {
    const otherId = bracedId(meta?.executableId)
    return otherId !== undefined && otherId !== id
  }
  const byPath = resolve([u.refId]), byName = resolve([u.name])
  const sharedPath = isOther(byPath), sharedName = isOther(byName)
  if (!sharedPath && !sharedName) return { meta: byPath ?? byName, statusKeys: u, sharedPath: false }
  return {
    meta: sharedPath ? undefined : byPath,
    statusKeys: { ...u, refId: sharedPath ? undefined : u.refId, name: sharedName ? undefined : u.name },
    sharedPath
  }
}

function writeNodeStatusKeys(
  target: Record<string, SsisNodeExecutionStatus>,
  u: StatusKeys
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
    const { meta, statusKeys, sharedPath } = resolveUpdateNode(u, resolveLiveNodeMeta)
    if (u.status === 'pending') {
      writeNodeStatusKeys(updated, statusKeys)
      continue
    }
    const canonicalNodeId = (u.nodeId ?? meta?.nodeId ?? u.executableId ?? u.refId ?? u.name ?? '').trim()
    if (!canonicalNodeId) {
      writeNodeStatusKeys(updated, statusKeys)
      continue
    }
    const nodeKey = canonicalNodeId.toLowerCase()
    if (u.status === 'skipped') {
      writeNodeStatusKeys(updated, statusKeys)
      const closed = closeOpenSpans(tracker.activeByNodeKey.get(nodeKey), nowRelMs, true)
      if (closed) {
        tracker.lastClosedSpanByNodeKey.set(nodeKey, closed)
        recordSyntheticClosedSpan(tracker, nodeKey, closed)
      }
      continue
    }
    const execName = meta?.executableName ?? (u.name?.trim() || canonicalNodeId)
    const reportedPath = meta?.executablePath ?? (u.refId?.trim() || null)
    const parentNodeId = meta ? meta.parentNodeId ?? deriveLiveParentPath(reportedPath) : u.parentNodeId ?? (u.nodeId ? null : deriveLiveParentPath(reportedPath))
    const kind = meta?.kind ?? u.kind ?? inferLiveKind(reportedPath, execName)
    // The snapshot finds parents and heat by path, so a path that is another executable's stays with that one.
    const execPath = sharedPath ? null : reportedPath
    const lastClosed = tracker.lastClosedSpanByNodeKey.get(nodeKey)
    const lastHostClosedEnd = tracker.lastHostClosedEndByNodeKey.get(nodeKey)

    if (u.status === 'running') {
      let stack = tracker.activeByNodeKey.get(nodeKey)
      const top = stack && stack.length > 0 ? stack[stack.length - 1] : undefined
      const hasHostStart = u.startedAtMs !== undefined
      const rendererFloor = maxDefined(lastHostClosedEnd, maxDefined(tracker.maxRendererClosedEndByNodeKey.get(nodeKey), lastClosed?.endedAtMs ?? undefined))
      const hostStartMs = hasHostStart ? Math.max(0, Math.round(u.startedAtMs!)) : undefined
      let startedAtMs = hostStartMs ?? Math.max(rendererFloor ?? 0, nowRelMs)
      if (top) {
        if (hasHostStart && top.hostStartMs === undefined && startedAtMs <= top.startedAtMs) {
          trimSyntheticClosedSpan(tracker, nodeKey, startedAtMs)
          const hostFloor = tracker.lastHostClosedEndByNodeKey.get(nodeKey)
          top.startedAtMs = hostFloor !== undefined ? Math.max(hostFloor, startedAtMs) : startedAtMs
          top.hostStartMs = hostStartMs
          writeNodeStatusKeys(updated, statusKeys)
          continue
        }
        if (startedAtMs <= (hasHostStart ? top.hostStartMs ?? top.startedAtMs : top.startedAtMs)) {
          writeNodeStatusKeys(updated, statusKeys)
          continue
        }
        // An executable of the package's own control flow never runs twice at once, so a new start means that status
        // coalescing hid the completion: close the open span there. The open package itself starts once, so its second
        // start is a call of itself, and it keeps running. Runs that overlap otherwise are those of an event handler that
        // parallel tasks raise and, on a Windows host, which reports a child package without node ids, those of a package
        // that parallel tasks call and those of a copied or recursive package's containers inside the container of the same
        // id. Nothing tells them apart until one completes; its true end is then set below.
        const callsItself = meta?.kind === 'Package' && !meta.parentNodeId && hasHostStart && top.hostStartMs !== undefined
        const closed = callsItself ? undefined : closeOpenSpans(stack, startedAtMs, !hasHostStart)
        if (closed) {
          tracker.lastClosedSpanByNodeKey.set(nodeKey, closed)
          if (hasHostStart && closed.endedAtMs !== null) recordHostClosedEnd(tracker, nodeKey, closed.endedAtMs)
          else recordSyntheticClosedSpan(tracker, nodeKey, closed)
        }
      } else if (hasHostStart) {
        trimSyntheticClosedSpan(tracker, nodeKey, startedAtMs)
      }
      // A run can report a start before the last recorded end (rounding, or an overlapping event handler). It is still a
      // run, so it is shown from that end on instead of being dropped.
      if (hasHostStart) startedAtMs = Math.max(startedAtMs, tracker.lastHostClosedEndByNodeKey.get(nodeKey) ?? 0)
      writeNodeStatusKeys(updated, statusKeys)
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
        ...(hostStartMs !== undefined ? { hostStartMs } : {})
      }
      if (!stack) { stack = []; tracker.activeByNodeKey.set(nodeKey, stack) }
      stack.push(span)
      addSpan(tracker, nodeKey, span)
    } else {
      const stack = tracker.activeByNodeKey.get(nodeKey)
      const top = stack && stack.length > 0 ? stack[stack.length - 1] : undefined
      const rawStart = u.startedAtMs !== undefined ? Math.max(0, Math.round(u.startedAtMs)) : undefined
      const rawEnd = u.endedAtMs !== undefined ? Math.max(0, Math.round(u.endedAtMs)) : undefined
      const rawDurInput = u.durationMs !== undefined ? Math.max(0, Math.round(u.durationMs)) : undefined
      const effectiveEnd = rawEnd ?? (rawStart !== undefined && rawDurInput !== undefined ? rawStart + rawDurInput : undefined)
      const latestHostStart = (top ?? lastClosed)?.hostStartMs
      if (
        rawStart !== undefined && effectiveEnd !== undefined && latestHostStart !== undefined
        && rawStart < latestHostStart && effectiveEnd > latestHostStart
      ) {
        // This run started before the latest one and ended after that one's start, so the two overlapped. Its span was
        // closed too early, or its start was never sent.
        const overlapped = findClosedRun(tracker, nodeKey, rawStart)
        if (overlapped) {
          overlapped.endedAtMs = Math.max(overlapped.endedAtMs!, effectiveEnd)
          overlapped.durationMs = overlapped.endedAtMs - overlapped.startedAtMs
          if (overlapped.status !== 'failed') overlapped.status = u.status
        } else if (tracker.spans.length < ssisPerfLimits.maxSpans) {
          const iter = (tracker.iterCountByNodeKey.get(nodeKey) ?? 0) + 1
          tracker.iterCountByNodeKey.set(nodeKey, iter)
          addSpan(tracker, nodeKey, {
            spanId: `${canonicalNodeId}#${iter}`,
            nodeId: canonicalNodeId,
            parentNodeId,
            executableId: meta?.executableId ?? (u.executableId?.trim() || null),
            executableName: execName,
            executablePath: execPath,
            kind,
            status: u.status,
            startedAtMs: rawStart,
            endedAtMs: effectiveEnd,
            durationMs: effectiveEnd - rawStart,
            iterationIndex: iter,
            rowsProcessed: null,
            hostOrigin: u.hostOrigin ?? null,
            hostStartMs: rawStart
          })
        } else {
          tracker.spansTruncated = true
        }
        if (!top) writeNodeStatusKeys(updated, statusKeys)
        continue
      }
      if (top) {
        if (
          effectiveEnd !== undefined
          && (rawStart === undefined || rawStart !== top.hostStartMs)
          && (
            (top.hostStartMs !== undefined
              && effectiveEnd < top.startedAtMs
              && (rawStart === undefined || rawStart < top.startedAtMs))
            || (lastHostClosedEnd !== undefined
              && effectiveEnd <= lastHostClosedEnd
              && (rawStart !== undefined
                ? rawStart < lastHostClosedEnd
                : Math.max(0, effectiveEnd - (rawDurInput ?? 0)) < lastHostClosedEnd))
          )
        ) {
          // An earlier run's completion: the run that is open stays open, and a failure still shows on its own span.
          const earlier = u.status === 'failed' && rawStart !== undefined ? findClosedRun(tracker, nodeKey, rawStart) : undefined
          if (earlier) earlier.status = 'failed'
          continue
        }
        writeNodeStatusKeys(updated, statusKeys)
        const popped = stack!.pop()!
        popped.status = u.status
        if (rawStart !== undefined && rawStart !== popped.hostStartMs) {
          trimSyntheticClosedSpan(tracker, nodeKey, rawStart)
          const hostFloor = tracker.lastHostClosedEndByNodeKey.get(nodeKey)
          popped.startedAtMs = hostFloor !== undefined ? Math.max(hostFloor, rawStart) : rawStart
          popped.hostStartMs = Math.max(popped.hostStartMs ?? 0, rawStart)
        } else if (rawEnd !== undefined && popped.hostStartMs === undefined) {
          const derivedStart = Math.max(0, rawEnd - (rawDurInput ?? 0))
          trimSyntheticClosedSpan(tracker, nodeKey, derivedStart)
          const hostFloor = tracker.lastHostClosedEndByNodeKey.get(nodeKey)
          popped.startedAtMs = hostFloor !== undefined ? Math.max(hostFloor, derivedStart) : derivedStart
          popped.hostStartMs = derivedStart
        }
        const endIsHost = rawEnd !== undefined || (rawDurInput !== undefined && popped.hostStartMs !== undefined)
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
        // A second completion of the last closed run (e.g. OnTaskFailed + OnPostExecute) updates its span.
        if (
          lastClosed
          && !lastClosed.syntheticEnd
          && rawStart !== undefined
          && rawStart === lastClosed.hostStartMs
          && (rawEnd !== undefined || rawDurInput !== undefined)
        ) {
          writeNodeStatusKeys(updated, statusKeys)
          if (lastClosed.status !== 'failed') lastClosed.status = u.status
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
        writeNodeStatusKeys(updated, statusKeys)
        // The completion of a run whose span a later start already closed: it is counted, only its outcome is new.
        if (effectiveEnd !== undefined && rawStart !== undefined && lastHostClosedEnd !== undefined && rawStart < lastHostClosedEnd) {
          const earlier = findClosedRun(tracker, nodeKey, rawStart)
          if (earlier) {
            if (earlier.status !== 'failed') earlier.status = u.status
            continue
          }
        }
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
          ...(usedHostStart ? { hostStartMs: rawStart } : {}),
          syntheticEnd: !endIsHost
        }
        tracker.lastClosedSpanByNodeKey.set(nodeKey, span)
        if (endIsHost) recordHostClosedEnd(tracker, nodeKey, end)
        else recordSyntheticClosedSpan(tracker, nodeKey, span)
        addSpan(tracker, nodeKey, span)
      }
    }
  }
  return updated
}
