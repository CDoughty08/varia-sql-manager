import type { WorkspaceId } from '../../../shared/workspace'
import type { Disposable } from './types'
import { windows } from './windows'

export interface PixiSurfaceHooks {
  pause(): void
  resume(): void
}

export interface PixiSurfaceHandle extends Disposable {
  /** Re-evaluates whether `root` sits inside a hidden workspace layer (e.g. after popout adoption) and pauses/resumes. */
  sync(): void
}

interface RegisteredSurface {
  readonly root: HTMLElement
  readonly hooks: PixiSurfaceHooks
  paused: boolean
}

const hiddenWorkspaces = new Set<WorkspaceId>()
const surfaces = new Set<RegisteredSurface>()

/** Resolves the main-window workspace root containing `root`, or undefined for popout windows / unattached roots. */
function workspaceOf(root: HTMLElement): WorkspaceId | undefined {
  const host = root.closest?.('[data-workspace]')
  const value = host?.getAttribute('data-workspace')
  return value === 'sql' || value === 'ssis' ? value : undefined
}

/** Whether `root` lives inside a main-window workspace layer that is currently hidden behind another workspace. */
export function isSurfaceWorkspaceHidden(root: HTMLElement): boolean {
  const workspace = workspaceOf(root)
  if (workspace !== undefined && hiddenWorkspaces.has(workspace)) return true
  return !!root.closest?.('[data-workspace-hidden="true"]')
}

function syncEntry(entry: RegisteredSurface): void {
  const hidden = isSurfaceWorkspaceHidden(entry.root)
  if (hidden && !entry.paused) {
    entry.paused = true
    entry.hooks.pause()
  } else if (!hidden && entry.paused) {
    entry.paused = false
    entry.hooks.resume()
  }
}

/**
 * Registers a PixiJS canvas surface so switching workspaces immediately releases/pauses hidden surfaces and resumes
 * them when their workspace returns to view. Surfaces in popout windows (`data-workspace="ssis-popout"` or no
 * `[data-workspace]` ancestor) stay active independently of Main Window's active workspace.
 */
export function registerPixiSurface(root: HTMLElement, hooks: PixiSurfaceHooks): PixiSurfaceHandle {
  const entry: RegisteredSurface = { root, hooks, paused: isSurfaceWorkspaceHidden(root) }
  surfaces.add(entry)
  if (entry.paused) hooks.pause()
  return {
    sync: () => { if (surfaces.has(entry)) syncEntry(entry) },
    dispose: () => { surfaces.delete(entry) }
  }
}

/** Resyncs any registered PixiJS surface mounted on `root` after DOM reparenting (e.g. popout adoption or re-docking). */
export function syncPixiSurface(root: HTMLElement): void {
  for (const entry of [...surfaces]) {
    if (entry.root === root) syncEntry(entry)
  }
}

/** Marks `workspace` hidden or visible and pauses/resumes every PixiJS surface mounted inside that workspace layer. */
export function setWorkspaceHidden(workspace: WorkspaceId, hidden: boolean): void {
  const wasHidden = hiddenWorkspaces.has(workspace)
  if (hidden) hiddenWorkspaces.add(workspace)
  else hiddenWorkspaces.delete(workspace)
  if (wasHidden === hidden) return
  for (const entry of [...surfaces]) syncEntry(entry)
}

// ---------------------------------------------------------------------------------------------------------------------
// Shared Path A WebGLContextBudget (Release-When-Inactive + 3-Tier Focus-Prioritized LRU)
// ---------------------------------------------------------------------------------------------------------------------

/** Process-wide ceiling across all PixiJS canvases (SsisCanvasEngine, PlanCanvas, FlowCanvas), well below Chromium's ~16-context cap. */
export const MAX_LIVE_WEBGL_CONTEXTS = 10

export type WebGLSlotState = 'none' | 'inFlight' | 'live'
export type WebGLBudgetTier = 1 | 2 | 3

export interface WebGLBudgetParticipant {
  readonly root: HTMLElement
  getOwnerWindow(): Window
  getOwnerDocument(): Document
  isFocused(): boolean
  isDragging(): boolean
  hasLiveTelemetry(): boolean
  shouldBeLive(): boolean
  /** Synchronously captures 2D snapshot, releases WebGL context, and updates budget state to `'none'`. */
  evictSync(): void
  /** Invoked when a queued surface may attempt rehydration after a slot opens or an in-flight init settles. */
  rehydrateFromQueue(autoRehydrate: boolean): void
}

interface BudgetRecord {
  readonly participant: WebGLBudgetParticipant
  slot: WebGLSlotState
  lastUsedSeq: number
  pending: boolean
  pendingAuto: boolean
}

export interface WebGLBudgetStats {
  readonly maxLiveContexts: number
  readonly liveCount: number
  readonly inFlightInitCount: number
  readonly totalRegistered: number
  readonly pendingQueueLength: number
}

export class WebGLContextBudget {
  private readonly records = new Map<WebGLBudgetParticipant, BudgetRecord>()
  private readonly lastInteractedByWindow = new WeakMap<Window, WebGLBudgetParticipant>()
  private seq = 0
  private liveCount = 0
  private inFlightInitCount = 0
  private evictingForAcquire = false
  private drainScheduled = false
  private activeWindowSub?: Disposable

  constructor(private readonly maxLive: number = MAX_LIVE_WEBGL_CONTEXTS) {}

  private ensureActiveWindowSubscription(): void {
    if (this.activeWindowSub || typeof windows.onDidChangeActive !== 'function') return
    this.activeWindowSub = windows.onDidChangeActive(() => {
      const activeWin = this.activeWindow()
      if (!activeWin) return
      const mru = this.lastInteractedByWindow.get(activeWin)
      if (mru) {
        const rec = this.records.get(mru)
        if (rec && rec.slot === 'none' && mru.shouldBeLive()) {
          mru.rehydrateFromQueue(false)
        }
      }
      for (const rec of [...this.records.values()]) {
        if (rec.slot === 'none' && rec.participant.getOwnerWindow() === activeWin && rec.participant.isFocused() && rec.participant.shouldBeLive()) {
          rec.participant.rehydrateFromQueue(false)
          break
        }
      }
    })
  }

  private activeWindow(): Window | undefined {
    return windows.active?.() ?? (typeof window !== 'undefined' ? window : undefined)
  }

  register(participant: WebGLBudgetParticipant): Disposable {
    this.ensureActiveWindowSubscription()
    const record: BudgetRecord = {
      participant,
      slot: 'none',
      lastUsedSeq: ++this.seq,
      pending: false,
      pendingAuto: false
    }
    this.records.set(participant, record)
    return {
      dispose: () => {
        const existing = this.records.get(participant)
        if (!existing) return
        this.setSlot(existing, 'none')
        existing.pending = false
        this.records.delete(participant)
        if (this.records.size === 0) {
          this.activeWindowSub?.dispose()
          this.activeWindowSub = undefined
        } else {
          this.scheduleDrain()
        }
      }
    }
  }

  touch(participant: WebGLBudgetParticipant, markWindowMru = true): void {
    const rec = this.records.get(participant)
    if (!rec) return
    rec.lastUsedSeq = ++this.seq
    if (markWindowMru) {
      this.lastInteractedByWindow.set(participant.getOwnerWindow(), participant)
    }
  }

  tierOf(participant: WebGLBudgetParticipant): WebGLBudgetTier {
    const activeWin = this.activeWindow()
    if (participant.isFocused() || participant.isDragging()) return 1
    if (activeWin && this.lastInteractedByWindow.get(activeWin) === participant) return 1
    if (participant.hasLiveTelemetry()) return 2
    return 3
  }

  private setSlot(rec: BudgetRecord, next: WebGLSlotState): void {
    if (rec.slot === next) return
    if (rec.slot === 'live') this.liveCount = Math.max(0, this.liveCount - 1)
    else if (rec.slot === 'inFlight') this.inFlightInitCount = Math.max(0, this.inFlightInitCount - 1)
    rec.slot = next
    if (next === 'live') this.liveCount++
    else if (next === 'inFlight') this.inFlightInitCount++
  }

  private pickVictim(requester: BudgetRecord, reqTier: WebGLBudgetTier, autoRehydrate: boolean): BudgetRecord | undefined {
    let bestTier3: BudgetRecord | undefined
    let bestTier2: BudgetRecord | undefined
    let bestTier1: BudgetRecord | undefined

    for (const cand of this.records.values()) {
      if (cand === requester || cand.slot !== 'live') continue
      const tier = this.tierOf(cand.participant)
      if (tier === 3) {
        if (!bestTier3 || cand.lastUsedSeq < bestTier3.lastUsedSeq) bestTier3 = cand
      } else if (tier === 2) {
        if (!bestTier2 || cand.lastUsedSeq < bestTier2.lastUsedSeq) bestTier2 = cand
      } else if (!cand.participant.isFocused() && !cand.participant.isDragging()) {
        if (!bestTier1 || cand.lastUsedSeq < bestTier1.lastUsedSeq) bestTier1 = cand
      }
    }

    // 1. Always evict LRU Tier 3 first.
    if (bestTier3) return bestTier3
    // 2. Auto-rehydrate (hover/resize) for a Tier 3 surface never evicts Tier 1 or Tier 2.
    if (reqTier === 3) return undefined
    // 3. Tier 1 (or a newer non-auto Tier 2) may evict LRU Tier 2.
    if (bestTier2) {
      if (reqTier === 1) return bestTier2
      if (!autoRehydrate && requester.lastUsedSeq >= bestTier2.lastUsedSeq) return bestTier2
    }
    // 4. If all live slots are Tier 1, only a Tier 1 requester may evict an unfocused, non-dragging LRU Tier 1.
    if (reqTier === 1 && !autoRehydrate && bestTier1) return bestTier1
    return undefined
  }

  /**
   * Synchronously reserves a WebGL init slot (`liveCount + inFlightInitCount <= maxLive`).
   * At capacity, evicts a single eligible `'live'` victim synchronously, enqueues while `'inFlight'`
   * inits are settling, or refuses cleanly without firing `onFailed()`.
   */
  acquire(participant: WebGLBudgetParticipant, options?: { readonly autoRehydrate?: boolean }): 'granted' | 'queued' | 'refused' {
    const rec = this.records.get(participant)
    if (!rec) return 'refused'
    if (rec.slot === 'live') return 'granted'

    const autoRehydrate = Boolean(options?.autoRehydrate)
    if (rec.slot === 'inFlight') {
      if (!autoRehydrate) rec.lastUsedSeq = ++this.seq
      rec.pendingAuto = rec.pending ? (rec.pendingAuto && autoRehydrate) : autoRehydrate
      rec.pending = true
      return 'queued'
    }
    rec.pending = false
    rec.pendingAuto = false
    if (!autoRehydrate) rec.lastUsedSeq = ++this.seq

    if (this.liveCount + this.inFlightInitCount < this.maxLive) {
      this.setSlot(rec, 'inFlight')
      return 'granted'
    }

    const reqTier = this.tierOf(participant)
    const victim = this.pickVictim(rec, reqTier, autoRehydrate)
    if (victim) {
      const prevEvicting = this.evictingForAcquire
      this.evictingForAcquire = true
      try {
        victim.participant.evictSync()
      } finally {
        this.evictingForAcquire = prevEvicting
      }
      if (this.liveCount + this.inFlightInitCount < this.maxLive) {
        this.setSlot(rec, 'inFlight')
        return 'granted'
      }
    }

    if (this.inFlightInitCount > 0) {
      rec.pending = true
      rec.pendingAuto = autoRehydrate
      return 'queued'
    }
    return 'refused'
  }

  markLive(participant: WebGLBudgetParticipant): void {
    const rec = this.records.get(participant)
    if (!rec) return
    rec.pending = false
    rec.pendingAuto = false
    this.setSlot(rec, 'live')
    if (!this.evictingForAcquire) this.scheduleDrain()
  }

  markReleased(participant: WebGLBudgetParticipant, options?: { readonly preservePending?: boolean }): void {
    const rec = this.records.get(participant)
    if (!rec) return
    if (!options?.preservePending) {
      rec.pending = false
      rec.pendingAuto = false
    }
    this.setSlot(rec, 'none')
    if (!this.evictingForAcquire) this.scheduleDrain()
  }

  cancelPending(participant: WebGLBudgetParticipant): void {
    const rec = this.records.get(participant)
    if (!rec) return
    rec.pending = false
    rec.pendingAuto = false
  }

  hasActiveContexts(): boolean {
    return this.liveCount > 0 || this.inFlightInitCount > 0
  }

  stats(): WebGLBudgetStats {
    let pendingQueueLength = 0
    for (const rec of this.records.values()) {
      if (rec.pending) pendingQueueLength++
    }
    return {
      maxLiveContexts: this.maxLive,
      liveCount: this.liveCount,
      inFlightInitCount: this.inFlightInitCount,
      totalRegistered: this.records.size,
      pendingQueueLength
    }
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) return
    let hasPending = false
    for (const rec of this.records.values()) {
      if (rec.pending) { hasPending = true; break }
    }
    if (!hasPending) return
    this.drainScheduled = true
    queueMicrotask(() => {
      this.drainScheduled = false
      this.drainPending()
    })
  }

  private drainPending(): void {
    const queued: BudgetRecord[] = []
    for (const rec of this.records.values()) {
      if (!rec.pending) continue
      if (rec.slot !== 'none' || !rec.participant.shouldBeLive()) {
        rec.pending = false
        rec.pendingAuto = false
        continue
      }
      queued.push(rec)
    }
    if (queued.length === 0) return

    queued.sort((a, b) => {
      const tierDiff = this.tierOf(a.participant) - this.tierOf(b.participant)
      if (tierDiff !== 0) return tierDiff
      if (a.pendingAuto !== b.pendingAuto) return a.pendingAuto ? 1 : -1
      return b.lastUsedSeq - a.lastUsedSeq
    })

    for (const rec of queued) {
      if (!this.records.has(rec.participant) || rec.slot !== 'none' || !rec.participant.shouldBeLive()) {
        rec.pending = false
        continue
      }
      const reqTier = this.tierOf(rec.participant)
      const hasFreeSlot = this.liveCount + this.inFlightInitCount < this.maxLive
      const canEvict = !hasFreeSlot && this.pickVictim(rec, reqTier, rec.pendingAuto) !== undefined
      if (!hasFreeSlot && !canEvict) {
        // Keep queued only while in-flight inits remain; otherwise drop cleanly.
        if (this.inFlightInitCount === 0) {
          rec.pending = false
          rec.pendingAuto = false
        }
        continue
      }
      const auto = rec.pendingAuto
      rec.pending = false
      rec.pendingAuto = false
      rec.participant.rehydrateFromQueue(auto)
    }
  }

  reset(): void {
    this.activeWindowSub?.dispose()
    this.activeWindowSub = undefined
    this.records.clear()
    this.seq = 0
    this.liveCount = 0
    this.inFlightInitCount = 0
    this.evictingForAcquire = false
    this.drainScheduled = false
  }
}

export const webglContextBudget = new WebGLContextBudget(MAX_LIVE_WEBGL_CONTEXTS)

export function hasActiveWebGLContexts(): boolean {
  return webglContextBudget.hasActiveContexts()
}

export function getWebGLBudgetStats(): WebGLBudgetStats {
  return webglContextBudget.stats()
}

/** Test helper: resets tracked WebGL budget state. */
export function resetWebGLBudgetForTests(): void {
  webglContextBudget.reset()
}

/** Test helper: resets tracked workspace visibility and WebGL budget state. */
export function resetPixiWorkspaceState(): void {
  hiddenWorkspaces.clear()
  for (const entry of [...surfaces]) entry.paused = false
  webglContextBudget.reset()
}
