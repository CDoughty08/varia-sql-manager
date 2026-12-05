import type { BackendState } from '../shared/contracts'
import { backendNetworkUses, bypassEntries, networkLimits, normalizeProxyServer, type BackendNetworkUse, type NetworkConfigureParams, type NetworkRoute } from '../shared/network'
import type { SettingsValues } from '../shared/settings/catalog'
import type { ProxySignIn } from './proxy-credentials'
import { networkConfigureSchema } from './validation'

export { normalizeProxyServer }

/** Every use Options › Environment › Network routes: the backend's, and main's own update checks. */
export type NetworkUse = BackendNetworkUse | 'updates'
type Choice = 'automatic' | 'none' | 'manual'

const settingFor = {
  bigQuery: 'environment.network.bigQuery', bigQueryStorage: 'environment.network.bigQueryStorage', entra: 'environment.network.entra', updates: 'environment.network.updates'
} as const satisfies Record<NetworkUse, keyof SettingsValues>

/** The endpoint whose proxy stands for each backend use's service hosts in Automatic (NetworkRoutes.InScope). */
export const resolveUrls: Readonly<Record<BackendNetworkUse, string>> = {
  bigQuery: 'https://bigquery.googleapis.com/', bigQueryStorage: 'https://bigquerystorage.googleapis.com/', entra: 'https://login.microsoftonline.com/'
}

/** Options' Bypass list as entries: split on semicolons, commas and spaces, each within the backend's bounds. */
export const splitBypass = (text: string): string[] =>
  bypassEntries(text).filter(entry => entry.length <= networkLimits.bypassEntryChars).slice(0, networkLimits.bypassEntries)

/** A use's route as Options holds it: its override, else Proxy; Proxy server below without a server is Automatic. */
export function choiceFor(values: SettingsValues, use: NetworkUse): Choice {
  const override = values[settingFor[use]]
  const choice: Choice = override === 'default' ? values['environment.network.proxy'] : override
  return choice === 'manual' && !normalizeProxyServer(values['environment.network.proxyServer']) ? 'automatic' : choice
}

const chromiumSchemes: Readonly<Record<string, string>> = { PROXY: 'http', HTTPS: 'https', SOCKS: 'socks4', SOCKS4: 'socks4', SOCKS5: 'socks5' }
/**
 * Chromium's answer for a URL (`session.resolveProxy`), such as `PROXY proxy:8080; DIRECT`: the first entry .NET can
 * use, as `{ proxy }`, `{}` for DIRECT, or undefined when no entry is usable (the use then keeps .NET's system proxy).
 * .NET has no fallback list, so later entries are not tried.
 */
export function parseChromiumProxy(answer: string): { proxy?: string } | undefined {
  for (const entry of answer.split(';')) {
    const [kind = '', server = ''] = entry.trim().split(/\s+/)
    if (kind.toUpperCase() === 'DIRECT') return {}
    const scheme = chromiumSchemes[kind.toUpperCase()]
    const proxy = scheme && server ? normalizeProxyServer(`${scheme}://${server}`) : undefined
    if (proxy) return { proxy }
  }
  return undefined
}

/** Chromium's resolver answers, per backend use: undefined when it failed or answered nothing usable. */
export type Resolved = Partial<Record<BackendNetworkUse, { proxy?: string } | undefined>>

/** Whether the sign-in may go with these routes: only while every route that names a proxy itself (Proxy server below)
 *  names the one it was saved for. Changing Proxy server, from Options or a hostile page, never sends it to another. */
export function signInApplies(routes: NetworkConfigureParams['routes'], signIn: ProxySignIn): boolean {
  return backendNetworkUses.every(use => { const route = routes[use]; return route.mode !== 'manual' || route.proxy === signIn.proxy })
}

/** network.configure's params for these values. */
export function configureParams(values: SettingsValues, resolved: Resolved, signIn?: ProxySignIn): NetworkConfigureParams {
  const route = (use: BackendNetworkUse): NetworkRoute => {
    const choice = choiceFor(values, use)
    if (choice === 'none') return { mode: 'direct' }
    if (choice === 'manual') return { mode: 'manual', proxy: normalizeProxyServer(values['environment.network.proxyServer'])!, bypass: splitBypass(values['environment.network.proxyBypass']) }
    const answer = resolved[use]
    return answer ? { mode: 'automatic', ...answer.proxy ? { proxy: answer.proxy } : {} } : { mode: 'system' }
  }
  const routes = { bigQuery: route('bigQuery'), bigQueryStorage: route('bigQueryStorage'), entra: route('entra') }
  return {
    routes,
    credentials: {
      integrated: values['environment.network.proxyIntegratedSignIn'],
      // The backend offers a bound sign-in only to its proxy, so a PAC script or the system proxy cannot redirect it either.
      ...signIn && signInApplies(routes, signIn) ? { user: signIn.user, password: signIn.password, ...signIn.proxy ? { proxy: signIn.proxy } : {} } : {}
    }
  }
}

/** Whether a renderer request opens a connection that goes over a route (BigQuery, or an Entra sign-in), so it waits
 *  for the routes first (`NetworkProxy.ensure`); other SQL Server connections are TCP to the server and never wait. */
export function usesNetworkRoutes(method: string, params: unknown): boolean {
  if (method === 'bigquery.account' || method === 'bigquery.projects') return true
  if (method !== 'connections.connect' && method !== 'connections.databases') return false
  const options = params as { provider?: unknown; authentication?: unknown } | null
  return options?.provider === 'bigquery' || (typeof options?.authentication === 'string' && options.authentication.startsWith('entra'))
}

/** Update checks' proxy, set on their own session: Chromium resolves Automatic itself (PAC, WPAD, the desktop's settings). */
export function updaterProxyConfig(values: SettingsValues): Electron.ProxyConfig {
  const choice = choiceFor(values, 'updates')
  if (choice === 'none') return { mode: 'direct' }
  if (choice === 'automatic') return { mode: 'system' }
  return { mode: 'fixed_servers', proxyRules: normalizeProxyServer(values['environment.network.proxyServer'])!, proxyBypassRules: chromiumBypass(splitBypass(values['environment.network.proxyBypass'])) }
}

/** Varia's Bypass list as Chromium's comma-separated rules, matching what the backend bypasses: a port on an entry is
 *  ignored, and *.domain and .domain cover the domain itself too, which Chromium's own reading of them does not. */
export function chromiumBypass(entries: readonly string[]): string {
  const rules: string[] = []
  for (const entry of entries) {
    // A port only after brackets or on a name with one colon: a bare IPv6 address keeps its own colons, as the backend reads it.
    const host = entry.startsWith('[') ? entry.slice(0, entry.indexOf(']') + 1 || undefined) : entry.indexOf(':') === entry.lastIndexOf(':') ? entry.replace(/:\d+$/, '') : entry
    if (host.startsWith('*.') || host.startsWith('.')) { const domain = host.slice(host.indexOf('.') + 1); rules.push(`*.${domain}`, domain) } else rules.push(host)
  }
  return [...new Set(rules)].join(',')
}

export interface NetworkProxyDeps {
  /** The supervisor's request, bound to one generation. */
  request(params: NetworkConfigureParams, generation: number): Promise<unknown>
  onState(listener: (state: BackendState) => void): () => void
  read(): SettingsValues
  /** Chromium's proxy for a URL on a session that follows the system's settings. */
  resolve(url: string): Promise<string>
  signIn(): Promise<ProxySignIn | undefined>
  now?(): number
}

/** How long Chromium's answers are reused before a connection asks again (a network or VPN change). */
export const resolveReuseMs = 30_000
/** The longest Chromium's answer for one endpoint is waited for. */
export const resolveWaitMs = 4_000
/** The longest a connection waits for the routes to reach the backend before it goes ahead. */
export const ensureWaitMs = 8_000

/**
 * Sends the backend its routes (network.configure) as each generation becomes ready, when the settings or the proxy sign-in
 * change, and before each connection when Chromium's answers are older than `resolveReuseMs`. One request is in flight at
 * a time and a value is sent again only when it differs from what the generation applied; a failure is a value, retried
 * by the next change, connection or generation (a new request each time; none is re-sent).
 */
export class NetworkProxy {
  private generation: number | undefined
  private applied: string | undefined
  private appliedGeneration: number | undefined
  private dirty = false
  private running: Promise<void> | undefined
  private resolved: { readonly at: number; readonly answers: Resolved; readonly key: string } | undefined
  private readyWaiters: (() => void)[] = []
  /** Counts what makes Chromium's answers stale, so a resolution in flight across one is not kept. */
  private epoch = 0
  /** The backend has failed or stopped: a connection does not wait for it. */
  private down = false
  private disposed = false
  /** The params last built, which a connection waits to see applied. */
  private built: string | undefined
  /** The network settings the last build read, so other settings changes do not ask Chromium again. */
  private networkSettings: string | undefined
  private readonly unsubscribe: () => void

  constructor(private readonly deps: NetworkProxyDeps) {
    this.unsubscribe = deps.onState(state => {
      this.down = state.status === 'failed' || state.status === 'stopped'
      if (this.down) for (const wake of this.readyWaiters.splice(0)) wake()
      if (state.status === 'ready') {
        if (state.generation !== this.generation) { this.generation = state.generation; this.applied = undefined; this.appliedGeneration = undefined }
        for (const wake of this.readyWaiters.splice(0)) wake()
        void this.flush()
      } else if (state.status !== 'unresponsive') this.generation = undefined
    })
  }

  private now(): number { return this.deps.now?.() ?? Date.now() }

  /** The settings changed: when the network settings did, Chromium is asked again, as the uses on Automatic may differ. */
  settingsChanged(): void {
    if (networkKey(this.deps.read()) === this.networkSettings) return
    this.stale()
    void this.flush()
  }
  /** The proxy sign-in changed. */
  credentialsChanged(): void { void this.flush() }
  /** The network may have changed (resume from sleep): Chromium is asked again. */
  networkChanged(): void { this.stale(); void this.flush() }

  private stale(): void { this.resolved = undefined; this.epoch++ }

  /**
   * Before a connection: the routes as they stand reach the ready backend first, asking Chromium again when its answers
   * are stale, for at most `ensureWaitMs`. A backend that is not ready yet is waited for, so the first connection after a
   * start never goes out on the routes from before the settings.
   */
  async ensure(): Promise<void> {
    if (this.resolved && this.now() - this.resolved.at > resolveReuseMs) this.stale()
    const deadline = this.now() + ensureWaitMs
    for (let attempt = 0; attempt < 3 && !this.disposed; attempt++) {
      const left = deadline - this.now()
      if (left <= 0 || this.down) return
      if (this.generation === undefined) {
        let wake: (() => void) | undefined
        try { await within(new Promise<void>(resolve => { wake = resolve; this.readyWaiters.push(resolve) }), left) }
        finally { const index = wake ? this.readyWaiters.indexOf(wake) : -1; if (index >= 0) this.readyWaiters.splice(index, 1) }
        continue
      }
      await within(this.flush(), left)
      if (this.generation !== undefined && this.appliedGeneration === this.generation && !this.dirty && this.built !== undefined && this.applied === this.built) return
    }
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribe()
    for (const wake of this.readyWaiters.splice(0)) wake()
  }

  private flush(): Promise<void> {
    this.dirty = true
    return this.running ??= this.loop()
  }

  private async loop(): Promise<void> {
    // After the caller has stored the promise, so `running` is never left set by a loop that ended at once.
    await Promise.resolve()
    try { await this.drain() } finally {
      this.running = undefined
      // A flush that joined as the drain finished still runs.
      if (this.dirty && !this.disposed && this.generation !== undefined) void this.flush()
    }
  }

  private async drain(): Promise<void> {
    while (this.dirty && !this.disposed) {
      this.dirty = false
      const generation = this.generation
      if (generation === undefined) return
      let params: NetworkConfigureParams
      try { params = networkConfigureSchema.parse(await this.build()) } catch {
        // A failure is a value: the next change, connection or generation tries again. Nothing about the values is logged.
        console.error('The network routes could not be built, so the backend keeps the ones it has.')
        this.built = undefined
        return
      }
      const key = JSON.stringify(params)
      this.built = key
      if (key === this.applied && generation === this.appliedGeneration) continue
      const sent = await this.deps.request(params, generation).then(() => true, () => false)
      if (this.generation !== generation) { this.dirty = true; continue }
      if (sent) { this.applied = key; this.appliedGeneration = generation } else console.error('The backend did not take the network routes, so it keeps the ones it has.')
    }
  }

  private async build(): Promise<NetworkConfigureParams> {
    const values = this.deps.read()
    this.networkSettings = networkKey(values)
    const automatic = backendNetworkUses.filter(use => choiceFor(values, use) === 'automatic')
    const key = automatic.join(',')
    if (!this.resolved || this.resolved.key !== key) {
      const epoch = this.epoch
      const answers: Resolved = {}
      await Promise.all(automatic.map(async use => {
        // A PAC or WPAD lookup that never answers falls back to the system route, rather than holding the sender.
        answers[use] = await bounded(this.deps.resolve(resolveUrls[use]), resolveWaitMs).then(answer => answer === undefined ? undefined : parseChromiumProxy(answer), () => undefined)
      }))
      // Answers from before a change are used for this send only; the next one asks again.
      if (epoch === this.epoch) this.resolved = { at: this.now(), answers, key }
      else this.dirty = true
      return configureParams(values, answers, await this.deps.signIn().catch(() => undefined))
    }
    return configureParams(values, this.resolved.answers, await this.deps.signIn().catch(() => undefined))
  }
}

const networkKey = (values: SettingsValues) => JSON.stringify(Object.entries(values).filter(([name]) => name.startsWith('environment.network.')))

/** The work's value, or undefined after `ms`. */
async function bounded<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); timer.unref?.() })])
  } finally { if (timer) clearTimeout(timer) }
}

async function within(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([work.catch(() => {}), new Promise<void>(resolve => { timer = setTimeout(resolve, ms); timer.unref?.() })])
  } finally { if (timer) clearTimeout(timer) }
}
