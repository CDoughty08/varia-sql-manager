import type { SsisHostTargetBand } from '../../shared/ssis-host/methods'
import {
  maxTotalExtensionIconDataUrlChars,
  sanitizeExtensionIconDataUrl,
  type SsisExtensionComponentView,
  type SsisExtensionConnectionView,
  type SsisExtensionsCatalogResult,
  type SsisExtensionTaskView
} from '../../shared/ssis-studio/extensions.ts'
import { SsisHostError } from './errors'
import type { SsisHostSupervisor } from './supervisor'

export interface SsisHostExtensionsClientDeps {
  readonly host: Pick<SsisHostSupervisor, 'supported' | 'request'> & {
    readonly activeTargetId?: string
    readonly supportsListExtensions?: boolean
  }
  readonly getActiveTargetId?: () => string | undefined
  readonly now?: () => number
}

export interface HostListExtensionsOptions {
  readonly targetBand?: SsisHostTargetBand
  readonly forceRefresh?: boolean
  readonly includeBuiltIn?: boolean
}

/**
 * Main-process client for discovering installed 3rd-party / Feature Pack SSIS components via `Varia.SsisHost`.
 * - Returns a clean non-Windows `{ supported: false, installed: false, tasks: [], components: [], connections: [] }` result.
 * - Caches scan results per `(targetBand, includeBuiltIn)` for the session and deduplicates concurrent requests.
 * - Does NOT start `Varia.SsisHost` eagerly; `Varia.SsisHost` stays at 0 MB Standby until `listExtensions` is invoked.
 */
export class SsisHostExtensionsClient {
  private readonly cache = new Map<string, SsisExtensionsCatalogResult>()
  private readonly inflight = new Map<string, Promise<SsisExtensionsCatalogResult>>()
  private readonly now: () => number
  private cacheEpoch = 0

  constructor(private readonly deps: SsisHostExtensionsClientDeps) {
    this.now = deps.now ?? Date.now
  }

  get supported(): boolean {
    return this.deps.host.supported && this.deps.host.supportsListExtensions !== false
  }

  clearCache(): void {
    this.cacheEpoch++
    this.cache.clear()
    this.inflight.clear()
  }

  async listExtensions(options: HostListExtensionsOptions = {}): Promise<SsisExtensionsCatalogResult> {
    if (!this.supported) {
      return {
        supported: false,
        installed: false,
        tasks: [],
        components: [],
        connections: [],
        truncated: false,
        cached: false,
        reason: 'windows-only',
        message: 'Installed SSIS component discovery requires Windows with a local SQL Server Integration Services runtime or a paired Remote Windows host.'
      }
    }

    const activeTargetId = this.deps.getActiveTargetId?.() ?? this.deps.host.activeTargetId ?? 'default'
    const cacheKey = `${activeTargetId}:${options.targetBand ?? 'auto'}:${options.includeBuiltIn ? 'all' : 'ext'}`
    if (!options.forceRefresh) {
      const hit = this.cache.get(cacheKey)
      if (hit) {
        return { ...hit, cached: true }
      }
    }

    const existing = this.inflight.get(cacheKey)
    if (existing) {
      return existing
    }

    const epoch = this.cacheEpoch
    const pending = this.fetchFresh(options, cacheKey, epoch).finally(() => {
      if (this.inflight.get(cacheKey) === pending) {
        this.inflight.delete(cacheKey)
      }
    })
    this.inflight.set(cacheKey, pending)
    return pending
  }

  private async fetchFresh(options: HostListExtensionsOptions, cacheKey: string, epoch: number): Promise<SsisExtensionsCatalogResult> {
    try {
      const raw = await this.deps.host.request('ssisHost.extensions.list', {
        ...(options.targetBand ? { targetBand: options.targetBand } : {}),
        ...(options.includeBuiltIn !== undefined ? { includeBuiltIn: options.includeBuiltIn } : {})
      }, {
        ...(options.targetBand ? { targetBand: options.targetBand } : {})
      })

      const iconBudget = { remaining: maxTotalExtensionIconDataUrlChars }
      const sanitizeIcon = <T extends { readonly iconDataUrl?: string }>(item: T): T => {
        const valid = sanitizeExtensionIconDataUrl(item.iconDataUrl)
        if (valid && valid.length <= iconBudget.remaining) {
          iconBudget.remaining -= valid.length
          return { ...item, iconDataUrl: valid }
        }
        if (item.iconDataUrl === undefined) return item
        const { iconDataUrl: _dropped, ...rest } = item
        return rest as T
      }

      const tasks: readonly SsisExtensionTaskView[] = (raw.tasks ?? []).map(sanitizeIcon)
      const components: readonly SsisExtensionComponentView[] = (raw.components ?? []).map(sanitizeIcon)
      const connections: readonly SsisExtensionConnectionView[] = (raw.connections ?? []).map(sanitizeIcon)

      const result: SsisExtensionsCatalogResult = {
        supported: true,
        installed: raw.installed,
        ...(raw.band ? { band: raw.band } : {}),
        ...(raw.sqlVersion ? { sqlVersion: raw.sqlVersion } : {}),
        tasks,
        components,
        connections,
        truncated: raw.truncated === true,
        cached: false,
        scannedAtMs: this.now(),
        ...(raw.message ? { message: raw.message } : {}),
        ...(!raw.installed ? { reason: 'not-installed' as const } : {})
      }

      if (result.installed && epoch === this.cacheEpoch) {
        this.cache.set(cacheKey, result)
      }
      return result
    } catch (error) {
      if (error instanceof SsisHostError && error.code === 'SSIS_HOST_BAND_BUSY') {
        throw error
      }
      return {
        supported: true,
        installed: false,
        tasks: [],
        components: [],
        connections: [],
        truncated: false,
        cached: false,
        reason: 'host-unavailable',
        message: error instanceof Error && error.message
          ? error.message
          : 'Could not query installed SSIS extensions from Varia.SsisHost.'
      }
    }
  }
}
