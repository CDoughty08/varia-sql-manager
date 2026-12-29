// Tools › Options › Environment › Network (docs/network.md): what main sends the backend, and the proxy sign-in's state.

/** The backend's bounds (NetworkRoutes' constants in backend/Varia.Backend/Network/NetworkRoutes.cs). */
export const networkLimits = { proxyChars: 512, bypassEntries: 1024, bypassEntryChars: 253 } as const
export const proxySignInLimits = { userChars: 256, passwordChars: 1024 } as const

/** What the backend reaches, each with its own route; update checks are main's own (src/main/network-proxy.ts). */
export const backendNetworkUses = ['bigQuery', 'bigQueryStorage', 'entra'] as const
export type BackendNetworkUse = typeof backendNetworkUses[number]
/** Every use routed by Environment › Network, including main's update checks. */
export const allNetworkUses = [...backendNetworkUses, 'updates'] as const
export type NetworkRouteUse = typeof allNetworkUses[number]

/** One use's route: system (.NET's own proxy), direct, manual (a proxy and its bypass list) or automatic (Chromium's
 *  answer for the use's endpoint, no proxy for DIRECT). */
export type NetworkRoute =
  | { readonly mode: 'system' }
  | { readonly mode: 'direct' }
  | { readonly mode: 'manual'; readonly proxy: string; readonly bypass: readonly string[] }
  | { readonly mode: 'automatic'; readonly proxy?: string }

export interface NetworkConfigureParams {
  readonly routes: { readonly [U in BackendNetworkUse]: NetworkRoute }
  /** `proxy`: the one proxy the sign-in may answer (the one it was saved for). */
  readonly credentials: { readonly integrated: boolean; readonly user?: string; readonly password?: string; readonly proxy?: string }
}

/** The proxy sign-in as Options shows it: never the password itself. `kept` is where it lives: protected on disk, in
 *  memory until Varia quits (no key store, or saving failed), or nowhere. */
export interface ProxySignInState {
  readonly user: string
  readonly hasPassword: boolean
  readonly kept: 'saved' | 'session' | 'none'
  /** The Proxy server it was saved for; absent for the proxies the system names. */
  readonly proxy?: string
  /** A saved sign-in that cannot be read until the operating system's key store is reachable. */
  readonly locked?: boolean
  /** Whether the operating system can protect a saved sign-in now. */
  readonly canSave: boolean
  readonly warning?: string
}

/** Whether a route goes to Options' Proxy server: some backend use on Proxy server below, with a server. The proxy
 *  sign-in is saved for that server only then; otherwise it is for the proxies the system names. */
export function usesProxyServer(values: { readonly [key: string]: unknown }): boolean {
  const base = values['environment.network.proxy']
  const manual = backendNetworkUses.some(use => { const override = values[`environment.network.${use}`]; return (override === 'default' ? base : override) === 'manual' })
  return manual && normalizeProxyServer(String(values['environment.network.proxyServer'] ?? '')) !== undefined
}

/** Options' Bypass list as entries: split on semicolons, commas and spaces. */
export const bypassEntries = (text: string): string[] => text.split(/[;,\s]+/).filter(entry => entry.length > 0)
/** Whether every entry is within the backend's bounds, so none is dropped. */
export const bypassWithinLimits = (text: string): boolean => {
  const entries = bypassEntries(text)
  return entries.length <= networkLimits.bypassEntries && entries.every(entry => entry.length <= networkLimits.bypassEntryChars)
}

const schemes = new Set(['http', 'https', 'socks4', 'socks5'])
const hostAndPort = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/
/**
 * Options' Proxy server as the backend and Chromium take it: `scheme://host[:port]` with the scheme lower-cased (http
 * when none is typed), or undefined when it is empty or not a proxy address. The setting accepts only values this accepts
 * (`format: 'proxyServer'`), so Options refuses on OK what main could not use.
 */
export function normalizeProxyServer(text: string): string | undefined {
  const trimmed = text.trim().replace(/\/$/, '')
  if (!trimmed) return undefined
  const match = /^(?:([A-Za-z0-9]+):\/\/)?(.+)$/.exec(trimmed)
  const scheme = (match?.[1] ?? 'http').toLowerCase()
  // A DNS name or an address (a bracketed IPv6 one), and an optional port: what .NET's Uri and Chromium both take.
  if (!match || !schemes.has(scheme) || !hostAndPort.test(match[2])) return undefined
  let url: URL
  try { url = new URL(`http://${match[2]}`) } catch { return undefined }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || !url.hostname) return undefined
  // The port as typed: URL drops http's default 80, which a socks or https proxy does not share.
  const port = /:(\d{1,5})$/.exec(match[2])?.[1]
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return undefined
  // A SOCKS proxy without a port is on 1080, as Chromium reads it; .NET has no default for it. http's 80 and https's 443
  // are left out, so one proxy has one spelling (the sign-in is bound to it).
  const typedPort = port !== undefined ? Number(port) : undefined
  const shownPort = typedPort === undefined ? (scheme.startsWith('socks') ? 1080 : undefined)
    : (scheme === 'http' && typedPort === 80) || (scheme === 'https' && typedPort === 443) ? undefined : typedPort
  const normalized = `${scheme}://${url.hostname}${shownPort !== undefined ? ':' + shownPort : ''}`
  return normalized.length <= networkLimits.proxyChars ? normalized : undefined
}
