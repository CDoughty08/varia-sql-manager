import { allNetworkUses } from '../network'
import type { SettingDef } from './types'

/** A proxy address: http, https, socks4 or socks5 (http when no scheme is given), a host or bracketed IPv6 address, an
 *  optional port, and nothing else; a user name goes in the proxy sign-in, not here. */
export const proxyServerPattern = '(?:(?:[Hh][Tt][Tt][Pp][Ss]?|[Ss][Oo][Cc][Kk][Ss][45])://)?(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|\\[[0-9A-Fa-f:.]+\\])(?::[0-9]{1,5})?/?|'
/** Hosts, *.domain or .domain suffixes, addresses and <local>, separated by semicolons, commas or spaces. */
export const proxyBypassPattern = '[A-Za-z0-9.*:\\[\\]<>_\\-;, ]*'

const route = <K extends string>(key: K, label: string, keywords: readonly string[], what: string) => ({
  key, page: 'environment.network', group: 'Per use', label, type: 'enum', default: 'default', keywords: ['proxy', 'network', ...keywords],
  values: [{ value: 'default', label: 'Use the Proxy setting' }, { value: 'automatic', label: 'Automatic (system settings)' }, { value: 'none', label: 'None (connect directly)' }, { value: 'manual', label: 'Proxy server below' }],
  description: `How Varia reaches the network for ${what}. Use the Proxy setting follows Proxy above; the other choices override it for ${what} alone. Proxy server below uses the Proxy server and Bypass settings.`
}) as const

const proxyServerEnabledBy = {
  defaultKey: 'environment.network.proxy',
  routes: allNetworkUses.map(use => `environment.network.${use}`),
  value: 'manual'
} as const

/**
 * Environment › Network: how Varia reaches services on the internet (docs/network.md). Main resolves the routes
 * (src/main/network-proxy.ts) and sends them to the backend; update checks follow them in main's own session.
 */
export const networkSettings = [
  {
    key: 'environment.network.proxy', page: 'environment.network', group: 'Default route', label: 'Proxy', type: 'enum', default: 'automatic',
    keywords: ['proxy', 'network', 'pac', 'wpad', 'firewall', 'direct', 'http_proxy', 'https_proxy'],
    values: [{ value: 'automatic', label: 'Automatic (system settings)' }, { value: 'none', label: 'None (connect directly)' }, { value: 'manual', label: 'Proxy server below' }],
    description: 'How BigQuery, Microsoft Entra sign-in and update checks reach the internet. Automatic follows the operating system\'s proxy settings, including a proxy auto-configuration (PAC) script; on Linux, the desktop\'s settings or the HTTPS_PROXY and NO_PROXY variables. None connects directly. Proxy server below uses the Proxy server and Bypass settings. Instance metadata and this computer are always reached directly. SQL Server connections never use a proxy.'
  },
  {
    key: 'environment.network.proxyServer', page: 'environment.network', group: 'Default route', label: 'Proxy server', type: 'text', default: '', maxLength: 512,
    enabledBy: proxyServerEnabledBy,
    pattern: proxyServerPattern, format: 'proxyServer', patternHint: 'must be a proxy address such as http://proxy.example.com:8080 (http, https, socks4 or socks5, a port from 1 to 65535), without a user name or path',
    placeholder: 'http://proxy.example.com:8080', keywords: ['proxy', 'server', 'address', 'host', 'port', 'socks'],
    description: 'The proxy that Proxy server below uses: http://, https:// (TLS to the proxy), socks4:// or socks5://, a host and a port, such as http://proxy.example.com:8080. Without a scheme it is http. A proxy that asks for a user name and password signs in with Proxy sign-in below. While it is empty, Proxy server below behaves as Automatic.'
  },
  {
    key: 'environment.network.proxyBypass', page: 'environment.network', group: 'Default route', label: 'Bypass proxy for', type: 'text', default: '', maxLength: 2048,
    enabledBy: proxyServerEnabledBy,
    pattern: proxyBypassPattern, format: 'proxyBypass', patternHint: 'may hold only host names, addresses, * and <local>, separated by semicolons: at most 1,024 entries of at most 253 characters each',
    placeholder: '*.corp.example; 10.0.0.1; <local>', keywords: ['proxy', 'bypass', 'exceptions', 'no_proxy', 'exclude'],
    description: 'Hosts Proxy server below reaches directly, separated by semicolons: a host name, *.domain or .domain for a domain and its subdomains, an address, or <local> for names without a dot. Automatic uses the system\'s own exceptions instead.'
  },
  {
    key: 'environment.network.proxyIntegratedSignIn', page: 'environment.network', group: 'Default route', label: 'Sign in to the proxy as the signed-in user', type: 'boolean', default: true,
    keywords: ['proxy', 'authentication', 'ntlm', 'kerberos', 'negotiate', 'windows', '407', 'credentials'],
    description: 'When a proxy asks who you are, answers as the user signed in to the computer (Windows sign-in, or a Kerberos ticket on macOS and Linux) for BigQuery and Microsoft Entra sign-in. It answers only Negotiate, Kerberos and NTLM challenges, never sending a password. A Proxy sign-in below is used instead for the proxies the routes name. Update checks always answer such challenges as Chromium does.'
  },
  route('environment.network.bigQuery', 'BigQuery', ['bigquery', 'google', 'rest', 'oauth'], 'BigQuery (its API, and Google sign-in and token requests)'),
  route('environment.network.bigQueryStorage', 'BigQuery Storage Read', ['bigquery', 'storage', 'grpc', 'http2', 'read api'], 'BigQuery Storage Read (the fast gRPC result reader over HTTP/2)'),
  route('environment.network.entra', 'Microsoft Entra sign-in', ['entra', 'azure', 'msal', 'login.microsoftonline.com', 'mfa'], 'Microsoft Entra sign-in'),
  route('environment.network.updates', 'Update checks', ['update', 'github', 'release'], 'update checks and downloads')
] as const satisfies readonly SettingDef[]
