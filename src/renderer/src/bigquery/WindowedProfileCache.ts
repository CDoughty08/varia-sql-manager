// Module-level LRU cache and in-flight run tracker for windowed BigQuery push-down column profiles (docs/bigquery.md).
// Kept separate from WindowedProfileView.tsx so workbench.ts can cancel in-flight billed runs on result release,
// re-execute, tab close, or backend generation change without importing React.
import type { BigQueryWindowedProfileResult } from '../../../shared/bigquery/windowed-profile'

export interface WindowedProfileCacheEntry {
  readonly estimate?: { readonly columnsKey: string; readonly value: BigQueryWindowedProfileResult }
  readonly result?: { readonly columns: readonly number[]; readonly value: BigQueryWindowedProfileResult }
  readonly error?: { readonly columnsKey: string; readonly message: string }
}

export interface InFlightWindowedProfile {
  readonly requestId: string
  readonly cancel?: (requestIds: readonly string[]) => Promise<unknown>
  released?: boolean
  stopping?: boolean
}

const MAX_CACHE_ENTRIES = 32
const profileCache = new Map<string, WindowedProfileCacheEntry>()
const inFlightBilled = new Map<string, InFlightWindowedProfile>()
const inFlightListeners = new Set<() => void>()
const mountedSubscribers = new Map<string, Set<() => string>>()

export function windowedProfileCacheKey(generation: number, resultId: number): string {
  return `${generation}:${resultId}`
}

export function readWindowedProfileCache(key: string): WindowedProfileCacheEntry | undefined {
  const entry = profileCache.get(key)
  if (!entry) return undefined
  profileCache.delete(key)
  profileCache.set(key, entry)
  return entry
}

export function writeWindowedProfileCache(key: string, patch: Partial<WindowedProfileCacheEntry>): void {
  const prev = profileCache.get(key) ?? {}
  const next: WindowedProfileCacheEntry = { ...prev, ...patch }
  profileCache.delete(key)
  profileCache.set(key, next)
  while (profileCache.size > MAX_CACHE_ENTRIES) {
    const oldest = profileCache.keys().next().value
    if (oldest !== undefined) profileCache.delete(oldest)
  }
}

export function getInFlightWindowedProfile(key: string): InFlightWindowedProfile | undefined {
  return inFlightBilled.get(key)
}

export function hasInFlightWindowedProfile(key: string): boolean {
  return inFlightBilled.has(key)
}

export function setInFlightWindowedProfile(key: string, entry: InFlightWindowedProfile): void {
  inFlightBilled.set(key, entry)
  notifyWindowedProfileListeners()
}

export function markInFlightWindowedProfileStopping(key: string): string | undefined {
  const active = inFlightBilled.get(key)
  if (!active) return undefined
  active.stopping = true
  notifyWindowedProfileListeners()
  return active.requestId
}

export function clearInFlightWindowedProfile(key: string, requestId: string): void {
  if (inFlightBilled.get(key)?.requestId === requestId) {
    inFlightBilled.delete(key)
    notifyWindowedProfileListeners()
  }
}

export function subscribeWindowedProfileInFlight(key: string, getColumnsKey: () => string, listener: () => void): () => void {
  let getters = mountedSubscribers.get(key)
  if (!getters) {
    getters = new Set()
    mountedSubscribers.set(key, getters)
  }
  getters.add(getColumnsKey)
  inFlightListeners.add(listener)
  return () => {
    getters.delete(getColumnsKey)
    if (getters.size === 0) mountedSubscribers.delete(key)
    inFlightListeners.delete(listener)
  }
}

export function hasMountedWindowedProfile(key: string, columnsKey: string): boolean {
  const getters = mountedSubscribers.get(key)
  if (!getters) return false
  for (const getCols of getters) {
    if (getCols() === columnsKey) return true
  }
  return false
}

/** True when at least one mounted view for `key` is visible on columns that are not covered by `coveredColumns`. */
export function hasMountedWindowedProfileOutside(key: string, coveredColumns: readonly number[]): boolean {
  const getters = mountedSubscribers.get(key)
  if (!getters || getters.size === 0) return false
  const set = new Set(coveredColumns)
  let anyVisible = false
  for (const getCols of getters) {
    anyVisible = true
    const currentKey = getCols()
    const current = currentKey ? currentKey.split(',').map(Number) : []
    if (current.length > 0 && current.every(c => set.has(c))) return false
  }
  return anyVisible
}

function notifyWindowedProfileListeners(): void {
  for (const listener of inFlightListeners) listener()
}

/** Cancels any in-flight billed profile and drops cache entries for released results (re-execute, Close Results, tab close). */
export function releaseWindowedProfiles(
  keys: readonly { readonly generation: number; readonly resultId: number }[],
  cancel?: (requestIds: readonly string[]) => Promise<unknown>
): void {
  const cancelByFn = new Map<(requestIds: readonly string[]) => Promise<unknown>, string[]>()
  let changed = false
  for (const { generation, resultId } of keys) {
    const key = windowedProfileCacheKey(generation, resultId)
    profileCache.delete(key)
    const active = inFlightBilled.get(key)
    if (active) {
      active.released = true
      inFlightBilled.delete(key)
      changed = true
      const fn = active.cancel ?? cancel
      if (fn) {
        const list = cancelByFn.get(fn) ?? []
        list.push(active.requestId)
        cancelByFn.set(fn, list)
      }
    }
  }
  for (const [fn, ids] of cancelByFn) {
    void fn(ids).catch(() => {})
  }
  if (changed) notifyWindowedProfileListeners()
}

/** Clears cached windowed profile estimates/results and optionally cancels in-flight tracking (for tests, reset, or backend generation change). */
export function clearWindowedProfileCache(cancel?: (requestIds: readonly string[]) => Promise<unknown>): void {
  const ids: string[] = []
  for (const active of inFlightBilled.values()) {
    active.released = true
    ids.push(active.requestId)
  }
  profileCache.clear()
  inFlightBilled.clear()
  if (cancel && ids.length > 0) {
    void cancel(ids).catch(() => {})
  }
  notifyWindowedProfileListeners()
}
