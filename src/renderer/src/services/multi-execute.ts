import type { ApiResult, MultiQueryMode, MultiQueryTarget, VariaApi } from '../../../shared/contracts'
import { targetServerName, type ConnectionTarget } from '../../../shared/connection-targets'
import { costPrompt, dryRunLimits, gibibytes, type BigQueryDryRunResult } from '../../../shared/bigquery/dry-run'
import { checkCrossEngineReadOnly, hasExecutableSql, type StatementClassification } from '../../../shared/multi-query'
import { filterFlaggedStatements, requiresTypedConfirmationTarget, resolveSafetyPolicy, type ClassifiedStatement, type SafetyPolicySettings } from '../../../shared/safety/guardrails'
import type { ProviderId } from '../../../shared/providers'
import type { SettingKey, SettingValue } from '../../../shared/settings/catalog'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { isQueryDocument } from '../documents'
import type { CostOptOut } from './bigquery-cost'
import { disableIncompleteWarning, isIncompleteWarningEnabled, type CostPromptService, type MultiProjectCostEntry } from './bigquery-cost-prompt'
import type { SafetyPromptService, SafetyTargetFlaggedGroup } from './safety-prompts'
import type { ConnectionService, LiveConnection } from './connections'
import type { DocumentService } from './documents'
import type { MultiExecuteRequest, ReadOnlyRefusalItem } from './queries'

/** Free BigQuery dry-run estimator (omits `sessionId` because multi-server runs use ephemeral per-run sessions). */
export type BigQueryDryRunEstimator = (request: {
  readonly connectionId: string
  readonly sql: string
  readonly dataset?: string
  readonly noDefaultDataset?: true
}) => Promise<ApiResult<BigQueryDryRunResult>>

/** Per-target display and cost metadata rendered inside MultiExecuteDialog. */
export interface MultiExecuteTargetItem {
  readonly targetKey: string
  readonly connectionId: string
  readonly provider: ProviderId
  readonly label: string
  readonly database?: string
  readonly dataset?: string
  readonly environment?: string
  readonly color?: string
  /** True when connected to the BigQuery emulator (sessions/transactions unavailable and dry runs are faked). */
  readonly emulator?: boolean
  /** Whether cost threshold warnings are active for this target (global setting && per-connection costPrompt !== false). */
  readonly costPrompt?: boolean
  /** Effective threshold in bytes (connection's own costThreshold if set, else global Options threshold). */
  readonly costThresholdBytes?: number
  /** True when `costThresholdBytes` came from the connection's Advanced Properties. */
  readonly ownCostThreshold?: boolean
  /** Effective maximumBytesBilled cap in bytes (connection's own, else global Options cap). */
  readonly maximumBytesBilled?: number
}

/** Input passed to MultiExecuteDialog for a same-engine multi-target run (`>= 2` enabled live targets). */
export interface MultiExecuteDialogRequest {
  readonly tabId: string
  readonly provider: ProviderId
  readonly sql: string
  /** 1-based starting line in the editor when executing a selection (offsets blocker line numbers in the dialog). */
  readonly startLine?: number
  readonly targets: readonly MultiExecuteTargetItem[]
  /** True when estimated on-demand dollars should be shown alongside bytes. */
  readonly prices: boolean
  /** Default state for SQL Server "Stop on first batch error per server" checkbox. */
  readonly defaultStopOnError?: boolean
  /** Effective run execution timeout in seconds (0 means unlimited; Coordinated Transaction defaults to 300 s). */
  readonly executionTimeoutSeconds?: number
  /** Whether incomplete BigQuery dry-run estimates should display a warning. */
  readonly warnIncomplete?: boolean
  /** Optional pre-computed classification; MultiExecuteDialog computes via classifyStatements when omitted. */
  readonly classification?: StatementClassification
}

/** User confirmation returned by MultiExecuteDialog. */
export interface MultiExecuteChoice {
  readonly mode: 'transaction' | 'fireAndForget'
  readonly sequential: boolean
  readonly preflightDryRun: boolean
  readonly stopOnError: boolean
  readonly autoCombine: boolean
}

export interface PendingMultiExecutePrompt {
  readonly id: number
  readonly request: MultiExecuteDialogRequest
}

interface QueuedMultiExecutePrompt extends PendingMultiExecutePrompt {
  readonly resolve: (choice: MultiExecuteChoice | undefined) => void
  readonly stillValid?: () => boolean
}

const safeCheck = (check: () => boolean) => { try { return check() } catch { return true } }

/**
 * FIFO modal queue for the same-engine Run Mode Prompt (`MultiExecuteDialog`), matching `CostPromptService` and
 * `DisconnectPromptService` so prompts from multiple tabs or popouts never overwrite one another.
 */
export class MultiExecutePromptService extends SnapshotStore<{ readonly pending?: PendingMultiExecutePrompt }> implements Disposable {
  private readonly queue: QueuedMultiExecutePrompt[] = []
  private next = 0
  private disposed = false

  constructor() { super({}) }

  ask(request: MultiExecuteDialogRequest, signal?: AbortSignal, stillValid?: () => boolean): Promise<MultiExecuteChoice | undefined> {
    if (this.disposed || signal?.aborted) return Promise.resolve(undefined)
    return new Promise(resolve => {
      const item: QueuedMultiExecutePrompt = { id: ++this.next, request, resolve, ...stillValid ? { stillValid } : {} }
      signal?.addEventListener('abort', () => this.settle(item, undefined), { once: true })
      this.queue.push(item)
      this.show()
    })
  }

  answer(id: number, choice: MultiExecuteChoice | undefined): boolean {
    const head = this.queue[0]
    if (!head || head.id !== id) return false
    this.settle(head, choice)
    return true
  }

  cancel(id: number): boolean {
    return this.answer(id, undefined)
  }

  /** True while the published head prompt still satisfies its `stillValid` predicate (e.g. before mounting after waiting on `PromptTurnLock`). */
  headStillValid(): boolean {
    const head = this.queue[0]
    return !!head && (!head.stillValid || safeCheck(head.stillValid))
  }

  /** Re-checks the head prompt's `stillValid` predicate, dropping stale queued prompts without flashing them on screen. */
  revalidate(): void {
    const head = this.queue[0]
    if (!head || !head.stillValid || safeCheck(head.stillValid)) return
    this.queue.shift()
    head.resolve(undefined)
    this.show()
  }

  private settle(item: QueuedMultiExecutePrompt, choice: MultiExecuteChoice | undefined): void {
    const index = this.queue.indexOf(item)
    if (index < 0) return
    this.queue.splice(index, 1)
    item.resolve(choice)
    this.show()
  }

  private show(): void {
    const shownId = this.getSnapshot().pending?.id
    if (shownId !== undefined && this.queue[0]?.id === shownId) return
    let head = this.queue[0]
    while (head && head.id !== shownId && head.stillValid && !safeCheck(head.stillValid)) {
      this.queue.shift()
      head.resolve(undefined)
      head = this.queue[0]
    }
    if (!head) {
      if (shownId !== undefined) this.publish({})
      return
    }
    if (head.id === shownId) return
    this.publish({ pending: { id: head.id, request: head.request } })
  }

  dispose(): void {
    this.disposed = true
    const items = this.queue.splice(0)
    this.publish({})
    for (const item of items) item.resolve(undefined)
    this.clearListeners()
  }
}

/** Whether a live BigQuery connection is running against the local emulator (anonymous principal). */
export function isBigQueryEmulatorConnection(connection: Pick<LiveConnection, 'providerId' | 'principalId'>): boolean {
  return connection.providerId === 'bigquery' && !!connection.principalId?.startsWith('bigquery:anonymous:')
}

/** Runs `worker` over `items` with bounded concurrency, short-circuiting new work if `signal` aborts. */
export async function runBoundedPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal
): Promise<(R | undefined)[]> {
  const results = new Array<R | undefined>(items.length)
  if (!items.length) return results
  let cursor = 0
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const run = async () => {
    while (!signal?.aborted) {
      const index = cursor++
      if (index >= items.length) return
      results[index] = await worker(items[index]!, index)
    }
  }
  await Promise.all(Array.from({ length: limit }, run))
  return results
}

const dryRunConcurrency = 4
const maxMultiTargets = 32
const maxTargetLabelChars = 128
const multiControlChars = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu

function stripControlChars(value: string | undefined): string {
  return (value ?? '').replace(multiControlChars, '').trim()
}

function trimSurrogateSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 0) return ''
  let end = maxChars
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end--
  return text.slice(0, end).trimEnd()
}

function fitDisambiguatedLabel(base: string, detail: string, maxChars = maxTargetLabelChars): string {
  const suffix = ` (${detail})`
  if (base.length + suffix.length <= maxChars) return `${base}${suffix}`
  const minBase = Math.min(base.length, 24)
  const maxDetail = maxChars - minBase - 3
  if (maxDetail >= 4 && detail.length > maxDetail) {
    const shortDetail = `${trimSurrogateSafe(detail, maxDetail - 1)}…`
    const shortSuffix = ` (${shortDetail})`
    const shortBase = trimSurrogateSafe(base, maxChars - shortSuffix.length) || 'Server'
    return `${shortBase}${shortSuffix}`
  }
  const baseBudget = maxChars - suffix.length
  if (baseBudget >= 1) {
    const shortBase = trimSurrogateSafe(base, baseBudget)
    if (shortBase.length > 0) return `${shortBase}${suffix}`
  }
  return trimSurrogateSafe(suffix.trim(), maxChars) || 'Server'
}

export interface TargetLabelInput {
  readonly baseLabel: string
  readonly qualifier?: string
  readonly login?: string
}

/** Disambiguates colliding target labels within the 128-char zod limit while leaving non-colliding labels untouched. */
export function disambiguateMultiTargetLabels(inputs: readonly TargetLabelInput[]): string[] {
  const baseLabels = inputs.map(input => trimSurrogateSafe(stripControlChars(input.baseLabel), maxTargetLabelChars) || 'Server')
  const labels = [...baseLabels]

  const groupCollisions = (current: readonly string[]): Map<string, number[]> => {
    const groups = new Map<string, number[]>()
    for (let i = 0; i < current.length; i++) {
      const key = current[i]!
      const list = groups.get(key)
      if (list) list.push(i)
      else groups.set(key, [i])
    }
    for (const [key, list] of groups) {
      if (list.length < 2) groups.delete(key)
    }
    return groups
  }

  // Tier 1: append (database || dataset) when it distinguishes colliding members.
  const qualified = new Map<number, string>()
  const tier1 = groupCollisions(labels)
  if (tier1.size === 0) return labels
  for (const indices of tier1.values()) {
    const qualifiers = indices.map(i => stripControlChars(inputs[i]!.qualifier))
    if (new Set(qualifiers).size < 2) continue
    for (let k = 0; k < indices.length; k++) {
      const idx = indices[k]!
      const q = qualifiers[k]!
      if (!q) continue
      labels[idx] = fitDisambiguatedLabel(baseLabels[idx]!, q)
      qualified.set(idx, q)
    }
  }

  // Tier 2: append (login) (or (qualifier, login)) when logins distinguish still-colliding members.
  const tier2 = groupCollisions(labels)
  for (const indices of tier2.values()) {
    const logins = indices.map(i => stripControlChars(inputs[i]!.login))
    if (new Set(logins).size < 2) continue
    for (let k = 0; k < indices.length; k++) {
      const idx = indices[k]!
      const login = logins[k]!
      if (!login) continue
      const existingQualifier = qualified.get(idx)
      const detail = existingQualifier ? `${existingQualifier}, ${login}` : login
      labels[idx] = fitDisambiguatedLabel(baseLabels[idx]!, detail)
    }
  }

  // Tier 3: fallback (#2), (#3), ... for any remaining collisions, never re-colliding with existing labels.
  const tier3 = groupCollisions(labels)
  if (tier3.size > 0) {
    const used = new Set<string>()
    const keptFirst = new Set<string>()
    const needsSuffix: number[] = []
    for (let i = 0; i < labels.length; i++) {
      const label = labels[i]!
      if (!tier3.has(label) || !keptFirst.has(label)) {
        keptFirst.add(label)
        used.add(label)
      } else {
        needsSuffix.push(i)
      }
    }
    const nextNum = new Map<string, number>()
    for (const idx of needsSuffix) {
      const base = labels[idx]!
      let n = nextNum.get(base) ?? 2
      let candidate = ''
      do {
        candidate = fitDisambiguatedLabel(base, `#${n}`)
        n++
      } while (used.has(candidate))
      nextNum.set(base, n)
      used.add(candidate)
      labels[idx] = candidate
    }
  }

  return labels
}

function effectiveMultiTimeoutSeconds(targets: readonly ResolvedTarget[], defaultTimeout: number): number {
  let merged: number | undefined
  for (const { connection } of targets) {
    const own = connection.options.provider !== 'bigquery'
      ? connection.options.advanced?.commandTimeout
      : undefined
    const timeout = own ?? defaultTimeout
    merged = merged === 0 || timeout === 0 ? 0 : Math.max(merged ?? 0, timeout)
  }
  return merged ?? defaultTimeout
}

export interface MultiExecuteDeps {
  readonly documents: Pick<DocumentService, 'get' | 'getExecuteText' | 'getCrossEngineScripts' | 'getSnapshot'> & Partial<Pick<DocumentService, 'revision'>>
  readonly connections: Pick<ConnectionService, 'get' | 'isLive'>
  /** Optional remembered connection targets so disconnected enabled targets resolve their display name or host. */
  readonly targets?: { getSnapshot(): readonly ConnectionTarget[] }
  readonly queries: {
    isRunning(id: string): boolean
    isGated?(id: string): boolean
    executeMulti(tabId: string, request: MultiExecuteRequest & { readonly stopOnError?: boolean }): Promise<void>
    refuseReadOnly(tabId: string, violations: readonly ReadOnlyRefusalItem[]): void
    setReadOnlyBlocked?(tabId: string, statements: readonly ClassifiedStatement[], summary: string): void
  }
  readonly settings: { get<K extends SettingKey>(key: K): SettingValue<K> }
  readonly api: Pick<VariaApi, 'bigQueryDryRun'> & Partial<Pick<VariaApi, 'classifySafety'>>
  readonly safetyPrompts?: Pick<SafetyPromptService, 'ask'>
  /** With `dontAskInTab` (BigQueryCostService.optOutForTab), the prompts offer Don't ask again in this tab, and `asks`
   *  counts that choice. */
  readonly optOut: Pick<CostOptOut, 'asks' | 'refresh' | 'dontAsk' | 'threshold'> & { readonly dontAskInTab?: (connections: readonly LiveConnection[]) => void }
  readonly costPrompts: Pick<CostPromptService, 'ask' | 'askMulti'>
  readonly multiExecutePrompts: Pick<MultiExecutePromptService, 'ask'>
  readonly notify: (message: string, severity?: 'info' | 'warning' | 'error') => void
  /** Persists "Don't warn me about incomplete estimates again" when checked in a cost prompt. */
  readonly disableIncompleteWarning?: () => Promise<void>
  /** Per-tab incomplete-estimate warning memory keyed by sorted BigQuery target signature (`connectionId:generation:dataset`). */
  readonly incompleteWarnings?: {
    has(tabId: string, signature: string): boolean
    mark(tabId: string, signature: string): void
  }
}

export type MultiExecuteOutcome =
  | { readonly status: 'executed'; readonly mode: MultiQueryMode; readonly targetCount: number; readonly skippedDialog?: true }
  | { readonly status: 'cancelled' }
  | { readonly status: 'refused'; readonly reason: 'notMultiTab' | 'busy' | 'noTargets' | 'disconnectedTargets' | 'tooManyTargets' | 'missingCrossEngineTarget' | 'malformedCrossFile' | 'emptySql' | 'readOnlyViolation' | 'targetsChanged' | 'sqlChanged' }

interface ResolvedTarget {
  readonly connection: LiveConnection
  readonly item: MultiExecuteTargetItem
  readonly queryTarget: MultiQueryTarget
}

function resolveLiveTargets(
  tabId: string,
  deps: Pick<MultiExecuteDeps, 'documents' | 'connections' | 'settings' | 'optOut'>
): ResolvedTarget[] {
  const document = deps.documents.get(tabId)
  if (!document || !isQueryDocument(document) || !document.multiMode) return []
  const defaultCap = gibibytes(deps.settings.get('queryExecution.bigQuery.maximumBytesBilled'))
  const globalCostPrompt = deps.settings.get('queryExecution.bigQuery.costPrompt')
  const globalThresholdGiB = deps.settings.get('queryExecution.bigQuery.costThreshold')
  const seenConnections = new Set<string>()
  const seenKeys = new Set<string>()
  const resolved: ResolvedTarget[] = []

  const drafts: {
    readonly connection: LiveConnection
    readonly targetKey: string
    readonly provider: ProviderId
    readonly baseLabel: string
    readonly environment: string | undefined
    readonly database: string | undefined
    readonly dataset: string | undefined
    readonly cap: number | undefined
    readonly costThresholdBytes: number | undefined
    readonly ownThresholdGiB: number | undefined
    readonly asks: boolean | undefined
    readonly emulator: boolean
  }[] = []

  for (const target of document.multiTargets ?? []) {
    if (!target.enabled || !target.connectionId || seenConnections.has(target.connectionId)) continue
    if (!deps.connections.isLive(target.connectionId)) continue
    const connection = deps.connections.get(target.connectionId)
    if (!connection) continue
    seenConnections.add(connection.id)
    const provider: ProviderId = connection.providerId === 'bigquery' ? 'bigquery' : 'sqlserver'
    let targetKey = target.targetId ?? connection.id
    if (seenKeys.has(targetKey)) targetKey = connection.id
    seenKeys.add(targetKey)
    const baseLabel = connection.displayName || connection.server
    const environment = connection.environment ?? connection.options.environment
    const database = provider === 'sqlserver' ? (target.database || connection.database || 'master') : undefined
    const dataset = provider === 'bigquery' && /^\w{1,1024}$/.test(target.database) ? target.database : undefined
    const ownCap = connection.options.provider === 'bigquery' ? connection.options.maximumBytesBilled : undefined
    const cap = provider === 'bigquery' ? (ownCap ?? defaultCap) : undefined
    const ownThresholdGiB = provider === 'bigquery' ? deps.optOut.threshold(connection) : undefined
    const costThresholdBytes = provider === 'bigquery' ? (gibibytes(ownThresholdGiB ?? globalThresholdGiB) ?? 0) : undefined
    const asks = provider === 'bigquery' ? (globalCostPrompt && deps.optOut.asks(connection)) : undefined
    const emulator = isBigQueryEmulatorConnection(connection)
    drafts.push({ connection, targetKey, provider, baseLabel, environment, database, dataset, cap, costThresholdBytes, ownThresholdGiB, asks, emulator })
  }

  const labels = disambiguateMultiTargetLabels(drafts.map(draft => {
    const qualifier = draft.database ?? draft.dataset
    const login = draft.connection.login ?? (draft.connection.options.provider !== 'bigquery' ? draft.connection.options.username : undefined)
    return {
      baseLabel: draft.baseLabel,
      ...qualifier ? { qualifier } : {},
      ...login ? { login } : {}
    }
  }))

  for (let i = 0; i < drafts.length; i++) {
    const { connection, targetKey, provider, environment, database, dataset, cap, costThresholdBytes, ownThresholdGiB, asks, emulator } = drafts[i]!
    const label = labels[i]!

    const item: MultiExecuteTargetItem = {
      targetKey,
      connectionId: connection.id,
      provider,
      label,
      ...database ? { database } : {},
      ...dataset ? { dataset } : {},
      ...environment ? { environment } : {},
      ...connection.color ? { color: connection.color } : {},
      ...emulator ? { emulator: true } : {},
      ...asks !== undefined ? { costPrompt: asks } : {},
      ...costThresholdBytes !== undefined ? { costThresholdBytes } : {},
      ...ownThresholdGiB !== undefined ? { ownCostThreshold: true } : {},
      ...cap !== undefined ? { maximumBytesBilled: cap } : {}
    }

    const queryTarget: MultiQueryTarget = {
      targetKey,
      connectionId: connection.id,
      label,
      ...environment ? { environment } : {},
      ...database ? { database } : {},
      ...provider === 'bigquery' ? (dataset ? { dataset } : { noDefaultDataset: true as const }) : {},
      ...cap !== undefined ? { maximumBytesBilled: cap } : {}
    }

    resolved.push({ connection, item, queryTarget })
  }

  return resolved
}

async function refreshBigQueryOptOut(targets: readonly ResolvedTarget[], optOut: Pick<CostOptOut, 'refresh'>): Promise<void> {
  const bq = targets.filter(target => target.item.provider === 'bigquery')
  if (!bq.length) return
  await Promise.all(bq.map(target => optOut.refresh(target.connection).catch(() => {})))
}

async function dryRunTarget(
  api: Pick<VariaApi, 'bigQueryDryRun'>,
  target: ResolvedTarget,
  sql: string
): Promise<BigQueryDryRunResult | undefined> {
  if (sql.length > dryRunLimits.characters) return undefined
  try {
    const response = await api.bigQueryDryRun({
      connectionId: target.connection.id,
      sql,
      ...target.item.dataset ? { dataset: target.item.dataset } : { noDefaultDataset: true as const }
    })
    return response.ok ? response.value : undefined
  } catch {
    return undefined
  }
}

/**
 * Orchestrates Execute (`F5` / Execute button) for both Same-Engine Multi-Server and Cross-Engine SELECT tabs.
 * Called by `contributions/query.ts` when `tab.multiMode` is set:
 * - Same-Engine (`multiMode === 'same'`):
 *   - 0 enabled live targets -> clear notice, zero IPC.
 *   - 1 enabled live target -> skips Run Mode Prompt (§1.3), applies single-project BigQuery cost prompt if applicable,
 *     and executes ephemerally via `queries.executeMulti`.
 *   - >= 2 enabled live targets -> opens `MultiExecuteDialog` (with unified inline BigQuery dry-run cost breakdown)
 *     and dispatches `queries.executeMulti` with the chosen mode & options.
 * - Cross-Engine (`multiMode === 'cross'`):
 *   - Verifies >= 1 enabled live SQL Server target and >= 1 enabled live BigQuery target.
 *   - Checks both dialect scripts via `hasExecutableSql` (refuses empty/comment-only pane with zero IPC).
 *   - Runs `checkCrossEngineReadOnly` on both scripts; any violation calls `queries.refuseReadOnly` (zero IPC).
 *   - Runs free dry runs across BigQuery targets and, if any project exceeds its own `costThreshold` (with `costPrompt !== false`)
 *     or has an incomplete estimate warning, opens one aggregated multi-project `BigQueryCostPrompt`.
 *   - Dispatches `queries.executeMulti` with `mode: 'crossEngineReadOnly'`.
 */
type DispatchValidation =
  | { readonly ok: true; readonly targets: readonly ResolvedTarget[] }
  | { readonly ok: false; readonly outcome: MultiExecuteOutcome }

function liveBigQueryCap(connection: LiveConnection, settings: MultiExecuteDeps['settings']): number | undefined {
  if (connection.providerId !== 'bigquery') return undefined
  const ownCap = connection.options.provider === 'bigquery' ? connection.options.maximumBytesBilled : undefined
  return ownCap ?? gibibytes(settings.get('queryExecution.bigQuery.maximumBytesBilled'))
}

function bigQueryTargetSignature(targets: readonly ResolvedTarget[]): string {
  return targets
    .map(target => `${target.connection.id}:${target.connection.generation}:${target.item.dataset ?? ''}`)
    .sort()
    .join('|')
}

function findDisconnectedEnabledTargets(
  tabId: string,
  deps: Pick<MultiExecuteDeps, 'documents' | 'connections' | 'targets'>
): string[] {
  const document = deps.documents.get(tabId)
  if (!document || !isQueryDocument(document) || !document.multiMode) return []
  const remembered = deps.targets?.getSnapshot()
  const names: string[] = []
  for (const target of document.multiTargets ?? []) {
    if (!target.enabled) continue
    const live = !!target.connectionId && deps.connections.isLive(target.connectionId) && !!deps.connections.get(target.connectionId)
    if (live) continue
    const conn = target.connectionId ? deps.connections.get(target.connectionId) : undefined
    const saved = target.targetId && remembered ? remembered.find(item => item.id === target.targetId) : undefined
    const raw = conn?.displayName
      || conn?.server
      || saved?.details.displayName
      || (saved ? targetServerName(saved.options) : undefined)
      || target.lastServer
      || (target.provider === 'bigquery' ? 'BigQuery project' : 'SQL Server')
    names.push(stripControlChars(raw) || (target.provider === 'bigquery' ? 'BigQuery project' : 'SQL Server'))
  }
  return names
}

export function formatDisconnectedTargetWarning(names: readonly string[]): string {
  const shown = names.slice(0, 3).join(', ')
  if (names.length === 1) {
    return `Cannot execute: ${shown} is enabled but disconnected. Reconnect or uncheck it before executing.`
  }
  const suffix = names.length > 3 ? ` and ${names.length - 3} more` : ''
  return `Cannot execute: ${shown}${suffix} are enabled but disconnected. Reconnect or uncheck them before executing.`
}

/** Re-verifies abort state, busy/running state, unchanged multiMode, unchanged SQL revision, and exact live enabled target set before dispatch. */
function validateBeforeDispatch(
  tabId: string,
  expectedMode: 'same' | 'cross',
  targets: readonly ResolvedTarget[],
  deps: Pick<MultiExecuteDeps, 'documents' | 'connections' | 'targets' | 'queries' | 'settings' | 'optOut' | 'notify'>,
  options: { readonly signal?: AbortSignal; readonly expectedProvider?: ProviderId; readonly expectedLock?: boolean; readonly capturedRevision?: number; readonly silent?: boolean } = {}
): DispatchValidation {
  if (options.signal?.aborted) return { ok: false, outcome: { status: 'cancelled' } }
  const current = deps.documents.get(tabId)
  if (!current || !isQueryDocument(current) || current.multiMode !== expectedMode) return { ok: false, outcome: { status: 'cancelled' } }
  const runningNonGated = deps.queries.isRunning(tabId) && !deps.queries.isGated?.(tabId)
  if (deps.documents.getSnapshot().busy || runningNonGated) return { ok: false, outcome: { status: 'refused', reason: 'busy' } }
  if (options.expectedLock !== undefined && !!current.readOnlyLock !== options.expectedLock) {
    if (!options.silent) deps.notify('Execution cancelled because the Read-Only lock changed. Review the query and try again.', 'warning')
    return { ok: false, outcome: { status: 'cancelled' } }
  }
  if (options.capturedRevision !== undefined && deps.documents.revision?.(tabId) !== options.capturedRevision) {
    if (!options.silent) deps.notify('Execution cancelled because the query text changed before dispatch. Review the query and try again.', 'warning')
    return { ok: false, outcome: { status: 'refused', reason: 'sqlChanged' } }
  }
  const allLive = resolveLiveTargets(tabId, deps)
  const currentResolved = expectedMode === 'cross'
    ? [...allLive.filter(target => target.item.provider === 'sqlserver'), ...allLive.filter(target => target.item.provider === 'bigquery')]
    : allLive.filter(target => !options.expectedProvider || target.item.provider === options.expectedProvider)
  const dropped = targets.filter(planned => !currentResolved.some(live => live.connection.id === planned.connection.id))
  if (dropped.length) {
    if (!options.silent) {
      const names = dropped.slice(0, 3).map(target => target.item.label).join(', ')
      const suffix = dropped.length > 3 ? ` and ${dropped.length - 3} more` : ''
      deps.notify(`Execution cancelled because target state changed (${names}${suffix} disconnected or disabled). Review the selected targets and try again.`, 'warning')
    }
    return { ok: false, outcome: { status: 'refused', reason: 'targetsChanged' } }
  }
  const unchanged = currentResolved.length === targets.length && currentResolved.every((live, index) => {
    const planned = targets[index]!
    return live.connection.id === planned.connection.id
      && live.item.database === planned.item.database
      && live.item.dataset === planned.item.dataset
  })
  if (!unchanged) {
    if (!options.silent) deps.notify('Execution cancelled because the selected targets, databases, or datasets changed before dispatch. Review the selected targets and try again.', 'warning')
    return { ok: false, outcome: { status: 'refused', reason: 'targetsChanged' } }
  }
  const disconnected = findDisconnectedEnabledTargets(tabId, deps)
  if (disconnected.length) {
    if (!options.silent) deps.notify(formatDisconnectedTargetWarning(disconnected), 'warning')
    return { ok: false, outcome: { status: 'refused', reason: 'targetsChanged' } }
  }
  return { ok: true, targets: currentResolved }
}

export async function executeMultiTab(tabId: string, deps: MultiExecuteDeps, signal?: AbortSignal): Promise<MultiExecuteOutcome> {
  if (signal?.aborted) return { status: 'cancelled' }
  const document = deps.documents.get(tabId)
  if (!document || !isQueryDocument(document) || !document.multiMode) return { status: 'refused', reason: 'notMultiTab' }
  const runningNonGated = deps.queries.isRunning(tabId) && !deps.queries.isGated?.(tabId)
  if (deps.documents.getSnapshot().busy || runningNonGated) return { status: 'refused', reason: 'busy' }

  if (document.multiMode === 'cross') return executeCrossEngine(tabId, deps, signal)
  return executeSameEngine(tabId, deps, signal)
}

async function executeSameEngine(tabId: string, deps: MultiExecuteDeps, signal?: AbortSignal): Promise<MultiExecuteOutcome> {
  const document = deps.documents.get(tabId)!
  const disconnected = findDisconnectedEnabledTargets(tabId, deps)
  if (disconnected.length) {
    deps.notify(formatDisconnectedTargetWarning(disconnected), 'warning')
    return { status: 'refused', reason: 'disconnectedTargets' }
  }
  const initialTargets = resolveLiveTargets(tabId, deps)
  const provider: ProviderId = document.provider
    ?? initialTargets[0]?.item.provider
    ?? document.multiTargets?.[0]?.provider
    ?? 'sqlserver'
  const engineTargets = initialTargets.filter(target => target.item.provider === provider)

  if (!engineTargets.length) {
    const noun = provider === 'bigquery' ? 'BigQuery project' : 'SQL Server'
    deps.notify(`No connected ${noun} targets are enabled. Connect or enable at least one target before executing.`, 'warning')
    return { status: 'refused', reason: 'noTargets' }
  }
  if (engineTargets.length > maxMultiTargets) {
    deps.notify(`Multi-Server queries support at most ${maxMultiTargets} enabled targets (${engineTargets.length} enabled). Disable extra targets before executing.`, 'warning')
    return { status: 'refused', reason: 'tooManyTargets' }
  }

  const capturedRevision = deps.documents.revision?.(tabId)
  const { sql, startLine, startColumn } = deps.documents.getExecuteText(tabId)
  if (!sql.trim()) {
    deps.notify('There is no SQL to execute.', 'warning')
    return { status: 'refused', reason: 'emptySql' }
  }

  const validation = { signal, expectedProvider: provider, expectedLock: !!document.readOnlyLock, capturedRevision }
  // Refresh saved BigQuery per-connection cost preferences before checking thresholds or opening the dialog.
  if (provider === 'bigquery') {
    await refreshBigQueryOptOut(engineTargets, deps.optOut)
    const afterRefresh = validateBeforeDispatch(tabId, 'same', engineTargets, deps, validation)
    if (!afterRefresh.ok) return afterRefresh.outcome
  }
  const targets = resolveLiveTargets(tabId, deps).filter(target => target.item.provider === provider)
  if (!targets.length) {
    deps.notify('No connected targets remain enabled for execution.', 'warning')
    return { status: 'refused', reason: 'noTargets' }
  }

  const safetySettings: SafetyPolicySettings = {
    'queryExecution.safety.enabled': deps.settings.get('queryExecution.safety.enabled'),
    'queryExecution.safety.productionPrompt': deps.settings.get('queryExecution.safety.productionPrompt'),
    'queryExecution.safety.stagingPrompt': deps.settings.get('queryExecution.safety.stagingPrompt'),
    'queryExecution.safety.nonProdPrompt': deps.settings.get('queryExecution.safety.nonProdPrompt'),
    'queryExecution.safety.customEnvironmentRules': deps.settings.get('queryExecution.safety.customEnvironmentRules'),
    'queryExecution.safety.exemptTempObjects': deps.settings.get('queryExecution.safety.exemptTempObjects'),
    'queryExecution.safety.confirmDatabaseNameOnProd': deps.settings.get('queryExecution.safety.confirmDatabaseNameOnProd'),
    'queryExecution.safety.allowDeclareInReadOnly': deps.settings.get('queryExecution.safety.allowDeclareInReadOnly')
  }
  const allowDeclareInReadOnly = safetySettings['queryExecution.safety.allowDeclareInReadOnly']
  const tabReadOnlyLock = !!document.readOnlyLock

  if (tabReadOnlyLock && deps.api.classifySafety) {
    const classified = await deps.api.classifySafety({ sql, dialect: provider, startLine, allowDeclareInReadOnly })
    const classifiedTab = validateBeforeDispatch(tabId, 'same', targets, deps, validation)
    if (!classifiedTab.ok) return classifiedTab.outcome
    if (!classified.ok) {
      deps.notify(`Read-Only check failed: ${classified.error}`, 'error')
      return { status: 'refused', reason: 'readOnlyViolation' }
    }
    const blocked = classified.value.statements.filter(stmt => !stmt.readOnlyAllowed)
    if (blocked.length > 0 || classified.value.hasSyntaxErrors) {
      const items = blocked.length > 0 ? blocked : classified.value.statements
      const summary = items[0]?.readOnlyReason ?? 'Tab is locked in Read-Only mode.'
      deps.queries.setReadOnlyBlocked?.(tabId, items, summary)
      deps.notify(`Blocked in Read-Only mode: ${summary}`, 'warning')
      return { status: 'refused', reason: 'readOnlyViolation' }
    }
  } else if (!tabReadOnlyLock && safetySettings['queryExecution.safety.enabled'] && deps.safetyPrompts && deps.api.classifySafety) {
    const targetPolicies = targets.map(target => ({
      target,
      policy: resolveSafetyPolicy(target.connection.environment, safetySettings)
    }))
    if (targetPolicies.some(entry => Object.values(entry.policy).some(Boolean))) {
      const classified = await deps.api.classifySafety({ sql, dialect: provider, startLine, allowDeclareInReadOnly })
      const classifiedTab = validateBeforeDispatch(tabId, 'same', targets, deps, validation)
      if (!classifiedTab.ok) return classifiedTab.outcome
      const groups: SafetyTargetFlaggedGroup[] = []
      let requireTypedName: string | undefined
      if (!classified.ok) {
        for (const { target, policy } of targetPolicies) {
          if (!policy.unparsed) continue
          groups.push({
            targetKey: target.item.targetKey,
            label: target.item.label,
            environment: target.connection.environment,
            database: provider === 'bigquery' ? target.connection.server : (target.item.database ?? target.connection.database),
            provider,
            statements: [{
              category: 'unparsed',
              kind: 'Unparsed',
              startLine,
              startColumn: 1,
              endLine: startLine,
              endColumn: 1,
              batchNumber: 1,
              tempOnly: false,
              readOnlyAllowed: false,
              summary: `Safety analysis unavailable: ${classified.error}`
            }]
          })
        }
      } else {
        for (const { target, policy } of targetPolicies) {
          let flagged = filterFlaggedStatements(classified.value.statements, policy, safetySettings['queryExecution.safety.exemptTempObjects'])
          if (flagged.length === 0 && classified.value.hasSyntaxErrors && policy.unparsed) {
            flagged = [{
              category: 'unparsed',
              kind: 'Syntax Error',
              startLine,
              startColumn: 1,
              endLine: startLine,
              endColumn: 1,
              batchNumber: 1,
              tempOnly: false,
              readOnlyAllowed: false,
              summary: 'Script contains syntax errors and cannot be fully verified.'
            }]
          }
          if (flagged.length === 0) continue
          groups.push({
            targetKey: target.item.targetKey,
            label: target.item.label,
            environment: target.connection.environment,
            database: provider === 'bigquery' ? target.connection.server : (target.item.database ?? target.connection.database),
            provider,
            statements: flagged
          })
          if (!requireTypedName && requiresTypedConfirmationTarget(flagged, target.connection.environment, safetySettings['queryExecution.safety.confirmDatabaseNameOnProd'])) {
            requireTypedName = provider === 'bigquery' ? target.connection.server : (target.item.database ?? target.connection.database)
          }
        }
      }
      if (groups.length > 0) {
        const proceed = await deps.safetyPrompts.ask({
          tabId,
          groups,
          ...requireTypedName ? { requireTypedName } : {}
        }, signal, () => validateBeforeDispatch(tabId, 'same', targets, deps, { ...validation, silent: true }).ok)
        if (signal?.aborted || !proceed) return { status: 'cancelled' }
      }
    }
  }

  const prices = deps.settings.get('queryExecution.bigQuery.showCost') !== 'bytes'
  const warnIncomplete = isIncompleteWarningEnabled(deps.settings)

  // Single-enabled-target shortcut (§1.3): skip MultiExecuteDialog; still apply BigQuery cost prompt if applicable.
  if (targets.length === 1) {
    const only = targets[0]!
    if (provider === 'bigquery') {
      const estimate = await dryRunTarget(deps.api, only, sql)
      const afterDryRun = validateBeforeDispatch(tabId, 'same', [only], deps, validation)
      if (!afterDryRun.ok) return afterDryRun.outcome
      if (estimate) {
        const signature = bigQueryTargetSignature([only])
        const thresholdBytes = () => gibibytes(deps.optOut.threshold(only.connection) ?? deps.settings.get('queryExecution.bigQuery.costThreshold')) ?? 0
        const currentPrompt = () => costPrompt(estimate, {
          askAboveThreshold: deps.settings.get('queryExecution.bigQuery.costPrompt') && deps.optOut.asks(only.connection),
          thresholdBytes: thresholdBytes(),
          warnIncomplete: isIncompleteWarningEnabled(deps.settings) && !(deps.incompleteWarnings?.has(tabId, signature) ?? false)
        })
        const isStillValid = () => validateBeforeDispatch(tabId, 'same', [only], deps, { ...validation, silent: true }).ok
        let prompt = currentPrompt()
        for (let turns = 0; prompt && turns < 16; turns++) {
          const kind = prompt.kind
          const threshold = thresholdBytes()
          const ownThreshold = deps.optOut.threshold(only.connection) !== undefined
          const cap = liveBigQueryCap(only.connection, deps.settings)
          const showPrices = deps.settings.get('queryExecution.bigQuery.showCost') !== 'bytes'
          let applied: Promise<unknown> | undefined
          const answer = await deps.costPrompts.ask({
            prompt,
            connection: only.item.label,
            connectionId: only.connection.id,
            thresholdBytes: threshold,
            ...ownThreshold ? { ownThreshold: true as const } : {},
            prices: showPrices,
            ...cap !== undefined ? { cap } : {},
            ...deps.optOut.dontAskInTab ? { tabScope: true as const } : {},
            tabId
          }, signal, onScreen => isStillValid()
            && currentPrompt()?.kind === kind
            // On screen it draws the live threshold, cap and prices: only whether it still asks matters.
            && (onScreen || thresholdBytes() === threshold
            && (deps.optOut.threshold(only.connection) !== undefined) === ownThreshold
            && liveBigQueryCap(only.connection, deps.settings) === cap
            && (deps.settings.get('queryExecution.bigQuery.showCost') !== 'bytes') === showPrices),
          given => {
            if (signal?.aborted || !given.run || !given.dontAskAgain || !isStillValid()) return
            if (kind === 'threshold') {
              if (given.scope === 'tab' && deps.optOut.dontAskInTab) deps.optOut.dontAskInTab([only.connection])
              else applied = deps.optOut.dontAsk(only.connection)
            }
            else if (deps.disableIncompleteWarning) applied = disableIncompleteWarning(deps.settings, deps.disableIncompleteWarning)
          })
          await applied?.catch(() => {})
          if (signal?.aborted) return { status: 'cancelled' }
          if (answer.moot) {
            const check = validateBeforeDispatch(tabId, 'same', [only], deps, validation)
            if (!check.ok) return check.outcome
            prompt = currentPrompt()
            continue
          }
          if (!answer.run) return { status: 'cancelled' }
          if (kind === 'incomplete' && isStillValid()) {
            deps.incompleteWarnings?.mark(tabId, signature)
          }
          prompt = undefined
          break
        }
        if (prompt) return { status: 'cancelled' }
      }
    }

    const validated = validateBeforeDispatch(tabId, 'same', [only], deps, validation)
    if (!validated.ok) return validated.outcome
    await deps.queries.executeMulti(tabId, {
      mode: 'fireAndForget',
      autoCombine: false,
      sql,
      ...startLine > 1 ? { startLine } : {},
      ...startColumn > 1 ? { startColumn } : {},
      targets: validated.targets.map(target => target.queryTarget),
      ...tabReadOnlyLock ? { readOnly: true, ...allowDeclareInReadOnly ? { allowDeclareInReadOnly: true } : {} } : {}
    })
    return { status: 'executed', mode: 'fireAndForget', targetCount: 1, skippedDialog: true }
  }

  // >= 2 enabled live targets: open MultiExecuteDialog (which handles unified BigQuery cost estimation inline).
  const executionTimeoutSeconds = effectiveMultiTimeoutSeconds(targets, deps.settings.get('queryExecution.executionTimeout'))
  const choice = await deps.multiExecutePrompts.ask({
    tabId,
    provider,
    sql,
    ...startLine > 1 ? { startLine } : {},
    targets: targets.map(target => target.item),
    prices,
    defaultStopOnError: deps.settings.get('queryExecution.stopOnError'),
    executionTimeoutSeconds,
    warnIncomplete
  }, signal, () => validateBeforeDispatch(tabId, 'same', targets, deps, { ...validation, silent: true }).ok)
  if (signal?.aborted) return { status: 'cancelled' }
  if (!choice) {
    const drifted = validateBeforeDispatch(tabId, 'same', targets, deps, validation)
    return drifted.ok ? { status: 'cancelled' } : drifted.outcome
  }
  const validated = validateBeforeDispatch(tabId, 'same', targets, deps, validation)
  if (!validated.ok) return validated.outcome

  await deps.queries.executeMulti(tabId, {
    mode: choice.mode,
    ...choice.mode === 'fireAndForget' && choice.sequential ? { sequential: true } : {},
    ...provider === 'bigquery' && choice.preflightDryRun ? { preflightDryRun: true } : {},
    ...choice.mode === 'fireAndForget' && provider === 'sqlserver' ? { stopOnError: choice.stopOnError } : {},
    autoCombine: choice.autoCombine,
    sql,
    ...startLine > 1 ? { startLine } : {},
    ...startColumn > 1 ? { startColumn } : {},
    targets: validated.targets.map(target => target.queryTarget),
    ...tabReadOnlyLock ? { readOnly: true, ...allowDeclareInReadOnly ? { allowDeclareInReadOnly: true } : {} } : {}
  })
  return { status: 'executed', mode: choice.mode, targetCount: validated.targets.length }
}

async function executeCrossEngine(tabId: string, deps: MultiExecuteDeps, signal?: AbortSignal): Promise<MultiExecuteOutcome> {
  const disconnected = findDisconnectedEnabledTargets(tabId, deps)
  if (disconnected.length) {
    deps.notify(formatDisconnectedTargetWarning(disconnected), 'warning')
    return { status: 'refused', reason: 'disconnectedTargets' }
  }
  const initialTargets = resolveLiveTargets(tabId, deps)
  const initialSqlTargets = initialTargets.filter(target => target.item.provider === 'sqlserver')
  const initialBqTargets = initialTargets.filter(target => target.item.provider === 'bigquery')

  if (!initialSqlTargets.length || !initialBqTargets.length) {
    const message = !initialSqlTargets.length && !initialBqTargets.length
      ? 'Cross-Engine SELECT requires at least one connected SQL Server target and one connected BigQuery target.'
      : !initialSqlTargets.length
        ? 'Cross-Engine SELECT requires at least one enabled, connected SQL Server target.'
        : 'Cross-Engine SELECT requires at least one enabled, connected BigQuery target.'
    deps.notify(message, 'warning')
    return { status: 'refused', reason: 'missingCrossEngineTarget' }
  }
  const totalCrossTargets = initialSqlTargets.length + initialBqTargets.length
  if (totalCrossTargets > maxMultiTargets) {
    deps.notify(`Cross-Engine queries support at most ${maxMultiTargets} enabled targets (${totalCrossTargets} enabled). Disable extra targets before executing.`, 'warning')
    return { status: 'refused', reason: 'tooManyTargets' }
  }

  const capturedRevision = deps.documents.revision?.(tabId)
  const parsed = deps.documents.getCrossEngineScripts(tabId)
  if (!parsed.ok) {
    deps.notify(parsed.reason, 'warning')
    return { status: 'refused', reason: 'malformedCrossFile' }
  }

  const hasSql = hasExecutableSql(parsed.sqlserver, 'sqlserver')
  const hasBq = hasExecutableSql(parsed.bigquery, 'bigquery')
  if (!hasSql || !hasBq) {
    const message = !hasSql && !hasBq
      ? 'Both the Transact-SQL and GoogleSQL panes are empty. Enter a SELECT query in each pane before executing.'
      : !hasSql
        ? 'The Transact-SQL pane has no executable SQL. Enter a SELECT query in both dialect panes before executing.'
        : 'The GoogleSQL pane has no executable SQL. Enter a SELECT query in both dialect panes before executing.'
    deps.notify(message, 'warning')
    return { status: 'refused', reason: 'emptySql' }
  }

  // Layer 2 pre-execute read-only guard on BOTH scripts (zero IPC).
  const sqlViolations = checkCrossEngineReadOnly(parsed.sqlserver, 'sqlserver')
  const bqViolations = checkCrossEngineReadOnly(parsed.bigquery, 'bigquery')
  const refusals: ReadOnlyRefusalItem[] = [
    ...sqlViolations.map(violation => ({
      line: violation.line + parsed.sqlServerStartLine - 1,
      column: violation.column,
      message: violation.message,
      dialect: 'sqlserver' as const
    })),
    ...bqViolations.map(violation => ({
      line: violation.line + parsed.bigQueryStartLine - 1,
      column: violation.column,
      message: violation.message,
      dialect: 'bigquery' as const
    }))
  ]
  if (refusals.length) {
    deps.queries.refuseReadOnly(tabId, refusals)
    return { status: 'refused', reason: 'readOnlyViolation' }
  }

  // Refresh BigQuery per-connection cost settings and run free dry runs across BigQuery targets.
  await refreshBigQueryOptOut(initialBqTargets, deps.optOut)
  const afterRefresh = validateBeforeDispatch(tabId, 'cross', [...initialSqlTargets, ...initialBqTargets], deps, { signal, capturedRevision })
  if (!afterRefresh.ok) return afterRefresh.outcome

  const refreshedTargets = afterRefresh.targets
  const sqlTargets = refreshedTargets.filter(target => target.item.provider === 'sqlserver')
  const bqTargets = refreshedTargets.filter(target => target.item.provider === 'bigquery')
  if (!sqlTargets.length || !bqTargets.length) {
    deps.notify('Cross-Engine SELECT requires at least one connected SQL Server target and one connected BigQuery target.', 'warning')
    return { status: 'refused', reason: 'missingCrossEngineTarget' }
  }

  const estimates = await runBoundedPool(bqTargets, dryRunConcurrency, target => dryRunTarget(deps.api, target, parsed.bigquery), signal)
  const plannedTargets = [...sqlTargets, ...bqTargets]
  const afterDryRun = validateBeforeDispatch(tabId, 'cross', plannedTargets, deps, { signal, capturedRevision })
  if (!afterDryRun.ok) return afterDryRun.outcome

  const bqSignature = bigQueryTargetSignature(bqTargets)
  const buildFlagged = () => {
    const warnIncompleteNow = isIncompleteWarningEnabled(deps.settings) && !(deps.incompleteWarnings?.has(tabId, bqSignature) ?? false)
    const globalCostPrompt = deps.settings.get('queryExecution.bigQuery.costPrompt')
    const globalThresholdGiB = deps.settings.get('queryExecution.bigQuery.costThreshold')
    const list: { readonly target: ResolvedTarget; readonly entry: MultiProjectCostEntry }[] = []
    for (let index = 0; index < bqTargets.length; index++) {
      const target = bqTargets[index]!
      const estimate = estimates[index]
      if (!estimate) continue
      const ownThresholdGiB = deps.optOut.threshold(target.connection)
      const thresholdBytes = gibibytes(ownThresholdGiB ?? globalThresholdGiB) ?? 0
      const prompt = costPrompt(estimate, {
        askAboveThreshold: globalCostPrompt && deps.optOut.asks(target.connection),
        thresholdBytes,
        warnIncomplete: warnIncompleteNow
      })
      if (!prompt) continue
      const cap = liveBigQueryCap(target.connection, deps.settings)
      list.push({
        target,
        entry: {
          connectionId: target.connection.id,
          label: target.item.label,
          ...target.item.dataset ? { dataset: target.item.dataset } : {},
          ...target.item.environment ? { environment: target.item.environment } : {},
          prompt,
          thresholdBytes,
          ...ownThresholdGiB !== undefined ? { ownThreshold: true as const } : {},
          ...cap !== undefined ? { cap } : {}
        }
      })
    }
    return list
  }

  const isCrossStillValid = () => validateBeforeDispatch(tabId, 'cross', plannedTargets, deps, { signal, capturedRevision, silent: true }).ok
  let flagged = buildFlagged()
  for (let turns = 0; flagged.length > 0 && turns < 16; turns++) {
    const snapshotFlagged = flagged
    const showPrices = deps.settings.get('queryExecution.bigQuery.showCost') !== 'bytes'
    const totalBytes = snapshotFlagged.reduce((sum, item) => sum + item.entry.prompt.bytes, 0)
    let applied: Promise<unknown> | undefined
    const answer = await deps.costPrompts.askMulti({
      kind: 'multi',
      projects: snapshotFlagged.map(item => item.entry),
      prices: showPrices,
      totalBytes,
      totalProjectCount: bqTargets.length,
      ...deps.optOut.dontAskInTab ? { tabScope: true as const } : {},
      tabId
    }, signal, onScreen => {
      if (!isCrossStillValid()) return false
      // On screen it draws the live thresholds, caps and prices: only which projects it asks about, and why, matter.
      if (!onScreen && (deps.settings.get('queryExecution.bigQuery.showCost') !== 'bytes') !== showPrices) return false
      const latest = buildFlagged()
      return latest.length === snapshotFlagged.length && latest.every((item, index) => {
        const snapshot = snapshotFlagged[index]!
        return item.entry.connectionId === snapshot.entry.connectionId
          && item.entry.prompt.kind === snapshot.entry.prompt.kind
          && (onScreen || (item.entry.thresholdBytes === snapshot.entry.thresholdBytes && item.entry.cap === snapshot.entry.cap))
      })
    },
    given => {
      if (signal?.aborted || !given.run || !given.dontAskAgain || !isCrossStillValid()) return
      const thresholdTargets = snapshotFlagged.filter(item => item.entry.prompt.kind === 'threshold')
      if (thresholdTargets.length) {
        if (given.scope === 'tab' && deps.optOut.dontAskInTab) deps.optOut.dontAskInTab(thresholdTargets.map(item => item.target.connection))
        else applied = Promise.all(thresholdTargets.map(item => deps.optOut.dontAsk(item.target.connection)))
      } else if (deps.disableIncompleteWarning) {
        applied = disableIncompleteWarning(deps.settings, deps.disableIncompleteWarning)
      }
    })
    await applied?.catch(() => {})
    if (signal?.aborted) return { status: 'cancelled' }
    if (answer.moot) {
      const check = validateBeforeDispatch(tabId, 'cross', plannedTargets, deps, { signal, capturedRevision })
      if (!check.ok) return check.outcome
      flagged = buildFlagged()
      continue
    }
    if (!answer.run) return { status: 'cancelled' }
    if (snapshotFlagged.some(item => item.entry.prompt.kind === 'incomplete') && isCrossStillValid()) {
      deps.incompleteWarnings?.mark(tabId, bqSignature)
    }
    flagged = []
    break
  }
  if (flagged.length > 0) return { status: 'cancelled' }

  const validated = validateBeforeDispatch(tabId, 'cross', plannedTargets, deps, { signal, capturedRevision })
  if (!validated.ok) return validated.outcome
  const combinedTargets = validated.targets.map(target => target.queryTarget)
  await deps.queries.executeMulti(tabId, {
    mode: 'crossEngineReadOnly',
    scripts: { sqlserver: parsed.sqlserver, bigquery: parsed.bigquery },
    ...parsed.sqlServerStartLine > 1 || parsed.bigQueryStartLine > 1
      ? { startLines: { sqlserver: parsed.sqlServerStartLine, bigquery: parsed.bigQueryStartLine } } : {},
    targets: combinedTargets,
    autoCombine: true
  })
  return { status: 'executed', mode: 'crossEngineReadOnly', targetCount: combinedTargets.length }
}
