import { mkdir, mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BackendState } from '../src/shared/contracts'
import { usesProxyServer, type NetworkConfigureParams } from '../src/shared/network'
import { defaultSettings, settingDef, type SettingsValues } from '../src/shared/settings/catalog'
import { valueSchema } from '../src/shared/settings/schema'
import { mainOnlyMethods, methodPolicies } from '../src/shared/ipc/methods'
import {
  chromiumBypass, choiceFor, configureParams, ensureWaitMs, resolveWaitMs, signInApplies, usesNetworkRoutes, NetworkProxy, normalizeProxyServer, parseChromiumProxy, resolveReuseMs, resolveUrls, splitBypass, updaterProxyConfig
} from '../src/main/network-proxy'
import { networkConfigureSchema, proxySignInSaveSchema } from '../src/main/validation'
import { ProxyCredentialStore, proxySignInMessages } from '../src/main/proxy-credentials'
import { lockedCipher, testCipher } from '../src/main/secret-cipher'
import { setDraftValue, validateDraft, draftFrom } from '../src/renderer/src/settings/options-form'
import { keepsProxyPassword, proxySignInSave, proxySignInStatus } from '../src/renderer/src/settings/ProxySignInSection'

const values = (patch: Partial<Record<keyof SettingsValues, unknown>> = {}) => ({ ...defaultSettings, ...patch }) as SettingsValues
const ready = (generation: number): BackendState => ({ status: 'ready', generation, pid: 1, runtime: 'test', platform: 'test' })

describe('network routes (Options › Environment › Network)', () => {
  it('normalizes the proxy server as the backend and Chromium take it, refusing what is not a proxy address', () => {
    expect(normalizeProxyServer('proxy.example.com:8080')).toBe('http://proxy.example.com:8080')
    expect(normalizeProxyServer(' HTTPS://Proxy.Example.com:443/ ')).toBe('https://proxy.example.com')
    expect(normalizeProxyServer('proxy:80')).toBe(normalizeProxyServer('http://proxy'))
    expect(normalizeProxyServer('https://proxy:80')).toBe('https://proxy:80')
    expect(normalizeProxyServer('socks5://10.0.0.1:1080')).toBe('socks5://10.0.0.1:1080')
    expect(normalizeProxyServer('http://[fd00::1]:3128')).toBe('http://[fd00::1]:3128')
    expect(normalizeProxyServer('socks5://proxy:80')).toBe('socks5://proxy:80')
    expect(normalizeProxyServer('http://proxy:0')).toBeUndefined()
    for (const bad of ['', '   ', 'ftp://proxy', 'http://user:pw@proxy', 'http://proxy/path', 'http://proxy?x=1', 'http://' + 'a'.repeat(600)]) expect(normalizeProxyServer(bad), bad).toBeUndefined()
  })
  it('takes only hosts .NET and Chromium both take, never dropping a port', () => {
    for (const bad of ['a!b:8080', 'a$b', 'a,b', 'a"b', 'a{b}', 'a`b', 'a~b', 'proxy.corp:3128#', 'a%41b', 'http://proxy..corp', '-proxy', 'http://999.1.1.1:80'])
      expect(normalizeProxyServer(bad), bad).toBeUndefined()
    expect(normalizeProxyServer('10.0.0.1:3128')).toBe('http://10.0.0.1:3128')
    expect(normalizeProxyServer('Proxy-1.Corp.example')).toBe('http://proxy-1.corp.example')
  })
  it('saves the sign-in for Proxy server only when a backend route goes to it', () => {
    expect(usesProxyServer(values())).toBe(false)
    expect(usesProxyServer(values({ 'environment.network.proxyServer': 'proxy:3128' }))).toBe(false)
    expect(usesProxyServer(values({ 'environment.network.entra': 'manual', 'environment.network.proxyServer': 'proxy:3128' }))).toBe(true)
    expect(usesProxyServer(values({ 'environment.network.proxy': 'manual', 'environment.network.proxyServer': '' }))).toBe(false)
    expect(usesProxyServer(values({ 'environment.network.updates': 'manual', 'environment.network.proxyServer': 'proxy:3128' }))).toBe(false)
  })
  it('reads a SOCKS proxy without a port as 1080, as Chromium does', () => {
    expect(normalizeProxyServer('socks5://socks.corp')).toBe('socks5://socks.corp:1080')
    expect(normalizeProxyServer('socks4://socks.corp:9050')).toBe('socks4://socks.corp:9050')
    expect(normalizeProxyServer('proxy.corp')).toBe('http://proxy.corp')
  })
  it('sends the proxy sign-in only while no route names a proxy other than the one it was saved for', () => {
    const signIn = { user: 'ana', password: 'pw', proxy: 'http://proxy.corp:3128' }
    const manual = (server: string) => values({ 'environment.network.proxy': 'manual', 'environment.network.proxyServer': server })
    expect(configureParams(manual('proxy.corp:3128'), {}, signIn).credentials).toMatchObject({ user: 'ana', password: 'pw', proxy: 'http://proxy.corp:3128' })
    expect(networkConfigureSchema.safeParse(configureParams(manual('proxy.corp:3128'), {}, signIn)).success).toBe(true)
    const moved = configureParams(manual('attacker.example:8080'), {}, signIn)
    expect(moved.credentials).not.toHaveProperty('user')
    expect(moved.credentials).not.toHaveProperty('password')
    // On Automatic it goes with its proxy, which the backend answers alone, whatever Chromium names.
    expect(configureParams(values(), { bigQuery: { proxy: 'http://pac.corp:8080' } }, signIn).credentials).toMatchObject({ user: 'ana', proxy: 'http://proxy.corp:3128' })
    expect(signInApplies(configureParams(manual('proxy.corp:3128'), {}).routes, { user: 'ana', password: 'pw' })).toBe(false)
  })
  it('gives update checks the Bypass list as the backend reads it', () => {
    expect(chromiumBypass(['2001:db8::1', '::1', 'fe80::1:8080'])).toBe('2001:db8::1,::1,fe80::1:8080')
    expect(chromiumBypass(['*.corp.example', '.example.org', 'intranet:8443', '[fd00::1]:80', '<local>', '*.corp.example'])).toBe('*.corp.example,corp.example,*.example.org,example.org,intranet,[fd00::1],<local>')
    expect(updaterProxyConfig(values({ 'environment.network.proxy': 'manual', 'environment.network.proxyServer': 'proxy:3128', 'environment.network.proxyBypass': '*.github.com' }))).toEqual({ mode: 'fixed_servers', proxyRules: 'http://proxy:3128', proxyBypassRules: '*.github.com,github.com' })
  })
  it('refuses on OK a Bypass list the backend would cut short', () => {
    const bypass = settingDef('environment.network.proxyBypass')
    expect(valueSchema(bypass).safeParse('a'.repeat(254)).success).toBe(false)
    expect(valueSchema(bypass).safeParse('a'.repeat(253)).success).toBe(true)
  })
  it('makes only connections that go over a route wait for the routes', () => {
    expect(usesNetworkRoutes('bigquery.account', {})).toBe(true)
    expect(usesNetworkRoutes('bigquery.projects', {})).toBe(true)
    expect(usesNetworkRoutes('connections.connect', { provider: 'bigquery' })).toBe(true)
    expect(usesNetworkRoutes('connections.connect', { authentication: 'entraMfa' })).toBe(true)
    expect(usesNetworkRoutes('connections.databases', { authentication: 'entraPassword' })).toBe(true)
    expect(usesNetworkRoutes('connections.connect', { authentication: 'sql' })).toBe(false)
    expect(usesNetworkRoutes('connections.connect', { authentication: 'windows' })).toBe(false)
    expect(usesNetworkRoutes('connections.connect', null)).toBe(false)
    expect(usesNetworkRoutes('query.execute', { provider: 'bigquery' })).toBe(false)
  })
  it('marks network.configure sensitive and main-only, so its frames are zeroed and the renderer cannot send it', () => {
    expect(methodPolicies['network.configure'].sensitive).toBe(true)
    expect((mainOnlyMethods as readonly string[]).includes('network.configure')).toBe(true)
  })
  it('accepts in the setting exactly the addresses main can normalize', () => {
    const server = settingDef('environment.network.proxyServer')
    const accepted = ['', 'proxy:8080', 'http://proxy.example.com:8080', 'HTTP://proxy', 'https://proxy.example.com/', 'socks4://p:1', 'socks5://[::1]:1080']
    const refused = ['ftp://proxy', 'http://user@proxy', 'http://proxy/path', 'proxy name', 'http://proxy\n']
    for (const text of accepted) {
      expect(valueSchema(server).safeParse(text).success, text).toBe(true)
      if (text) expect(normalizeProxyServer(text), text).toBeDefined()
    }
    for (const text of refused) expect(valueSchema(server).safeParse(text).success, JSON.stringify(text)).toBe(false)
    const bypass = settingDef('environment.network.proxyBypass')
    expect(valueSchema(bypass).safeParse('*.corp.example; 10.0.0.1, <local> [::1]').success).toBe(true)
    expect(valueSchema(bypass).safeParse('host"; rm').success).toBe(false)
    expect(splitBypass('*.corp.example; 10.0.0.1, <local>  [::1];;')).toEqual(['*.corp.example', '10.0.0.1', '<local>', '[::1]'])
  })
  it('takes each use\'s override over Proxy, and treats Proxy server below without a server as Automatic', () => {
    expect(choiceFor(values(), 'bigQuery')).toBe('automatic')
    expect(choiceFor(values({ 'environment.network.proxy': 'none' }), 'entra')).toBe('none')
    expect(choiceFor(values({ 'environment.network.proxy': 'none', 'environment.network.bigQueryStorage': 'automatic' }), 'bigQueryStorage')).toBe('automatic')
    expect(choiceFor(values({ 'environment.network.proxy': 'manual' }), 'updates')).toBe('automatic')
    expect(choiceFor(values({ 'environment.network.proxy': 'manual', 'environment.network.proxyServer': 'proxy:3128' }), 'updates')).toBe('manual')
  })
  it('reads Chromium\'s answer: the first entry .NET can use, DIRECT as no proxy, nothing usable as undefined', () => {
    expect(parseChromiumProxy('DIRECT')).toEqual({})
    expect(parseChromiumProxy('PROXY proxy.corp:8080; DIRECT')).toEqual({ proxy: 'http://proxy.corp:8080' })
    expect(parseChromiumProxy('HTTPS secure.corp:443')).toEqual({ proxy: 'https://secure.corp' })
    expect(parseChromiumProxy('SOCKS5 10.0.0.1:1080')).toEqual({ proxy: 'socks5://10.0.0.1:1080' })
    expect(parseChromiumProxy('SOCKS 10.0.0.1:1080')).toEqual({ proxy: 'socks4://10.0.0.1:1080' })
    expect(parseChromiumProxy('QUIC q.corp:443; PROXY p.corp:80')).toEqual({ proxy: 'http://p.corp' })
    expect(parseChromiumProxy('')).toBeUndefined()
    expect(parseChromiumProxy('PROXY')).toBeUndefined()
  })
  it('builds network.configure within the backend\'s bounds, with the sign-in', () => {
    const manual = configureParams(values({ 'environment.network.proxy': 'manual', 'environment.network.proxyServer': 'proxy:3128', 'environment.network.proxyBypass': '*.corp; <local>', 'environment.network.entra': 'none', 'environment.network.bigQueryStorage': 'automatic' }),
      { bigQueryStorage: { proxy: 'http://pac.corp:8080' } }, { user: 'CORP\\ana', password: 'pa55', proxy: 'http://proxy:3128' })
    expect(manual).toEqual({
      routes: { bigQuery: { mode: 'manual', proxy: 'http://proxy:3128', bypass: ['*.corp', '<local>'] }, bigQueryStorage: { mode: 'automatic', proxy: 'http://pac.corp:8080' }, entra: { mode: 'direct' } },
      credentials: { integrated: true, user: 'CORP\\ana', password: 'pa55', proxy: 'http://proxy:3128' }
    })
    expect(networkConfigureSchema.safeParse(manual).success).toBe(true)
    const automatic = configureParams(values({ 'environment.network.proxyIntegratedSignIn': false }), { bigQuery: {}, entra: undefined })
    expect(automatic).toEqual({ routes: { bigQuery: { mode: 'automatic' }, bigQueryStorage: { mode: 'system' }, entra: { mode: 'system' } }, credentials: { integrated: false } })
    expect(networkConfigureSchema.safeParse({ ...automatic, routes: { ...automatic.routes, entra: { mode: 'manual', proxy: 'http://u:p@x', bypass: [] } } }).success).toBe(false)
    expect(networkConfigureSchema.safeParse({ ...automatic, extra: 1 }).success).toBe(false)
    expect(mainOnlyMethods).toContain('network.configure')
    expect(methodPolicies['network.configure']).toMatchObject({ kind: 'unary', lane: 'control', providers: ['sqlserver', 'bigquery'] })
  })
  it('sets update checks\' session proxy: Chromium\'s own system resolution, direct, or the proxy server with Chromium\'s bypass rules', () => {
    expect(updaterProxyConfig(values())).toEqual({ mode: 'system' })
    expect(updaterProxyConfig(values({ 'environment.network.updates': 'none' }))).toEqual({ mode: 'direct' })
    expect(updaterProxyConfig(values({ 'environment.network.proxy': 'manual', 'environment.network.proxyServer': 'socks5://p:1080', 'environment.network.proxyBypass': 'a.corp;<local>' })))
      .toEqual({ mode: 'fixed_servers', proxyRules: 'socks5://p:1080', proxyBypassRules: 'a.corp,<local>' })
  })
})

/** NetworkProxy with a hand-driven supervisor, resolver and clock. */
function harness(initial = values(), resolve?: (url: string) => Promise<string>) {
  let current = initial, clock = 0
  const listeners = new Set<(state: BackendState) => void>()
  const sent: { params: NetworkConfigureParams; generation: number }[] = []
  const resolved: string[] = []
  let fail = false
  const proxy = new NetworkProxy({
    request: async (params, generation) => { sent.push({ params, generation }); if (fail) throw new Error('lost') },
    onState: listener => { listeners.add(listener); return () => listeners.delete(listener) },
    read: () => current,
    resolve: async url => { resolved.push(url); return resolve ? resolve(url) : 'PROXY pac.corp:8080' },
    signIn: async () => undefined,
    now: () => clock
  })
  const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
  return {
    proxy, sent, resolved, flush,
    state: (state: BackendState) => { for (const listener of listeners) listener(state) },
    set: (next: SettingsValues) => { current = next },
    advance: (ms: number) => { clock += ms },
    failing: (value: boolean) => { fail = value }
  }
}

describe('NetworkProxy (network.configure sender)', () => {
  it('sends each ready generation its routes, again only when they change, and asks Chromium only for uses on Automatic', async () => {
    const h = harness()
    h.state(ready(1))
    await h.flush()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]).toMatchObject({ generation: 1, params: { routes: { bigQuery: { mode: 'automatic', proxy: 'http://pac.corp:8080' } } } })
    expect(h.resolved.sort()).toEqual(Object.values(resolveUrls).sort())
    h.proxy.settingsChanged()
    await h.flush()
    expect(h.sent).toHaveLength(1)
    h.set(values({ 'environment.network.proxy': 'none' }))
    h.resolved.length = 0
    h.proxy.settingsChanged()
    await h.flush()
    expect(h.sent).toHaveLength(2)
    expect(h.sent[1].params.routes).toEqual({ bigQuery: { mode: 'direct' }, bigQueryStorage: { mode: 'direct' }, entra: { mode: 'direct' } })
    expect(h.resolved).toEqual([])
    h.state(ready(2))
    await h.flush()
    expect(h.sent.map(item => item.generation)).toEqual([1, 1, 2])
  })
  it('makes a connection wait for a backend that is not ready yet, and asks Chromium again once its answers are stale', async () => {
    const h = harness()
    let done = false
    const waiting = h.proxy.ensure().then(() => { done = true })
    await h.flush()
    expect(done).toBe(false)
    h.state(ready(1))
    await waiting
    expect(h.sent).toHaveLength(1)
    const asked = h.resolved.length
    await h.proxy.ensure()
    expect(h.resolved.length).toBe(asked)
    h.advance(resolveReuseMs + 1)
    await h.proxy.ensure()
    expect(h.resolved.length).toBe(asked * 2)
    expect(ensureWaitMs).toBeGreaterThan(0)
  })
  it('retries a failed send on the next change or connection, never re-sending the same request by itself', async () => {
    const h = harness()
    h.failing(true)
    h.state(ready(1))
    await h.flush()
    expect(h.sent).toHaveLength(1)
    await h.flush()
    expect(h.sent).toHaveLength(1)
    h.failing(false)
    await h.proxy.ensure()
    expect(h.sent).toHaveLength(2)
  })
  it('asks Chromium again only when a network setting changes', async () => {
    const h = harness()
    h.state(ready(1))
    await h.flush()
    const asked = h.resolved.length
    h.set(values({ 'environment.fonts.editorFontSize': 18 }))
    h.proxy.settingsChanged()
    h.proxy.settingsChanged()
    await h.flush()
    expect(h.resolved.length).toBe(asked)
    h.set(values({ 'environment.fonts.editorFontSize': 18, 'environment.network.entra': 'none' }))
    h.proxy.settingsChanged()
    await h.flush()
    expect(h.sent).toHaveLength(2)
  })
  it('keeps a connection waiting while the latest routes fail, though older ones reached the backend', async () => {
    const h = harness()
    h.state(ready(1))
    await h.flush()
    h.failing(true)
    h.set(values({ 'environment.network.proxy': 'none' }))
    h.proxy.settingsChanged()
    await h.flush()
    const before = h.sent.length
    await h.proxy.ensure()
    // Each attempt sends anew; the connection does not take the older routes as applied.
    expect(h.sent.length - before).toBeGreaterThanOrEqual(2)
  })
  it('does not let a Chromium lookup that never answers hold the sender: the use falls back to the system route', async () => {
    vi.useFakeTimers()
    try {
      const h = harness(values(), () => new Promise<string>(() => {}))
      h.state(ready(1))
      await vi.advanceTimersByTimeAsync(resolveWaitMs + 1)
      expect(h.sent).toHaveLength(1)
      expect(h.sent[0].params.routes.bigQuery).toEqual({ mode: 'system' })
      h.set(values({ 'environment.network.proxy': 'none' }))
      h.proxy.settingsChanged()
      await vi.advanceTimersByTimeAsync(1)
      expect(h.sent).toHaveLength(2)
    } finally { vi.useRealTimers() }
  })
  it('does not hold a connection for a backend that failed or stopped', async () => {
    const h = harness()
    h.state({ status: 'failed', reason: 'spawn', message: 'gone', details: '' })
    await h.proxy.ensure()
    expect(h.sent).toHaveLength(0)
    let done = false
    h.state(ready(1))
    await h.flush()
    h.state({ status: 'starting', generation: 2 })
    const waiting = h.proxy.ensure().then(() => { done = true })
    await h.flush()
    expect(done).toBe(false)
    h.state({ status: 'stopped' })
    await waiting
    expect(done).toBe(true)
  })
  it('does not keep Chromium\'s answers from before a network change made while it was asked', async () => {
    const pending: ((answer: string) => void)[] = []
    const release = () => { for (const done of pending.splice(0)) done('PROXY pac.corp:8080') }
    const h = harness(values(), () => new Promise<string>(done => { pending.push(done) }))
    h.state(ready(1))
    await h.flush()
    expect(h.resolved).toHaveLength(3)
    h.proxy.networkChanged()
    release()
    await h.flush()
    // The answers in flight across the change were sent once, then Chromium was asked again.
    expect(h.sent).toHaveLength(1)
    expect(h.resolved).toHaveLength(6)
    release()
    await h.flush()
    await h.proxy.ensure()
    expect(h.resolved).toHaveLength(6)
  })
})

describe('proxy sign-in store', () => {
  const folders: string[] = []
  afterEach(async () => { for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true }) })
  const folder = async () => { const path = await mkdtemp(join(tmpdir(), 'varia-proxy-')); folders.push(path); return path }

  it('keeps the sign-in as OS-protected ciphertext, never the password in clear, and reads it back after a restart', async () => {
    const dir = await folder(), path = join(dir, 'proxy-credentials.json')
    const store = new ProxyCredentialStore(path, testCipher())
    expect(await store.state()).toMatchObject({ kept: 'none', user: '', hasPassword: false, canSave: true })
    let changed = 0
    store.onDidChange(() => { changed++ })
    expect(await store.save('CORP\\ana', 'pa55-w0rd')).toMatchObject({ kept: 'saved', user: 'CORP\\ana', hasPassword: true })
    const text = await readFile(path, 'utf8')
    expect(text).not.toContain('pa55-w0rd')
    expect(text).not.toContain('ana')
    const reopened = new ProxyCredentialStore(path, testCipher())
    expect(await reopened.current()).toEqual({ user: 'CORP\\ana', password: 'pa55-w0rd' })
    // Save without a password keeps the one held for the same user name, and not for another.
    expect(await reopened.save('CORP\\ana', undefined)).toMatchObject({ hasPassword: true })
    expect(await reopened.current()).toEqual({ user: 'CORP\\ana', password: 'pa55-w0rd' })
    await expect(reopened.save('bob', undefined)).rejects.toThrow(proxySignInMessages.newUser)
    await reopened.save('bob', '')
    expect(await reopened.current()).toEqual({ user: 'bob', password: '' })
    expect(await store.remove()).toMatchObject({ kept: 'none' })
    expect(await readdir(dir)).toEqual([])
    expect(changed).toBe(2)
  })
  it('keeps the sign-in for the session only without a key store, writing nothing', async () => {
    const dir = await folder(), path = join(dir, 'proxy-credentials.json')
    const store = new ProxyCredentialStore(path, lockedCipher('no-keyring'))
    expect(await store.save('ana', 'secret')).toMatchObject({ kept: 'session', canSave: false })
    expect(await store.current()).toEqual({ user: 'ana', password: 'secret' })
    expect(await readdir(dir)).toEqual([])
  })
  it('sets aside a file that does not decrypt to a sealed sign-in, and says so once', async () => {
    const dir = await folder(), path = join(dir, 'proxy-credentials.json')
    const cipher = testCipher()
    await writeFile(path, JSON.stringify({ version: 1, cipher: (await cipher.encrypt('not sealed')).toString('base64') }))
    const store = new ProxyCredentialStore(path, cipher)
    expect(await store.state()).toMatchObject({ kept: 'none', warning: proxySignInMessages.invalid })
    expect((await store.state()).warning).toBeUndefined()
    expect((await readdir(dir)).some(name => name !== 'proxy-credentials.json')).toBe(true)
  })
  it('ties the sign-in to its proxy: a kept password never moves to another proxy without being typed again', async () => {
    const dir = await folder(), path = join(dir, 'proxy-credentials.json')
    const store = new ProxyCredentialStore(path, testCipher())
    expect(await store.save('ana', 'pw', 'http://proxy.corp:3128')).toMatchObject({ proxy: 'http://proxy.corp:3128', hasPassword: true })
    await expect(store.save('ana', undefined, 'http://attacker.example:8080')).rejects.toThrow(proxySignInMessages.newProxy)
    expect(await store.current()).toEqual({ user: 'ana', password: 'pw', proxy: 'http://proxy.corp:3128' })
    expect(await store.save('ana', 'pw2', 'http://other.corp:8080')).toMatchObject({ proxy: 'http://other.corp:8080' })
    expect(await new ProxyCredentialStore(path, testCipher()).current()).toEqual({ user: 'ana', password: 'pw2', proxy: 'http://other.corp:8080' })
    expect(proxySignInSaveSchema.safeParse({ user: 'ana', proxy: 'http://other.corp:8080' }).success).toBe(true)
    expect(proxySignInSaveSchema.safeParse({ user: 'ana', proxy: 'other.corp:8080' }).success).toBe(false)
  })
  it('reads again later a sign-in file it could not read, without setting it aside or treating it as missing', async () => {
    const dir = await folder(), path = join(dir, 'proxy-credentials.json')
    await mkdir(path)
    const store = new ProxyCredentialStore(path, testCipher())
    expect(await store.state()).toMatchObject({ kept: 'none', warning: proxySignInMessages.unreadable })
    expect(await readdir(dir)).toEqual(['proxy-credentials.json'])
    await rm(path, { recursive: true })
    await new ProxyCredentialStore(path, testCipher()).save('ana', 'pw')
    expect(await store.current()).toEqual({ user: 'ana', password: 'pw' })
    expect((await store.state()).warning).toBeUndefined()
  })
  it('asks for the password when the user name changes, rather than saving none', async () => {
    const dir = await folder(), path = join(dir, 'proxy-credentials.json')
    const store = new ProxyCredentialStore(path, testCipher())
    await store.save('ana', 'pw')
    await expect(store.save('CORP\\ana', undefined)).rejects.toThrow(proxySignInMessages.newUser)
    expect(await store.current()).toEqual({ user: 'ana', password: 'pw' })
    expect(await store.save('CORP\\ana', 'pw')).toMatchObject({ user: 'CORP\\ana', hasPassword: true })
  })
  it('lets Options remove a saved sign-in the key store cannot open yet', async () => {
    const dir = await folder(), path = join(dir, 'proxy-credentials.json')
    await new ProxyCredentialStore(path, testCipher()).save('ana', 'pw')
    const store = new ProxyCredentialStore(path, lockedCipher('unavailable'))
    expect(await store.state()).toMatchObject({ kept: 'none', locked: true })
    await expect(store.save('ana', undefined)).rejects.toThrow(proxySignInMessages.lockedSave)
    expect(await readdir(dir)).toEqual(['proxy-credentials.json'])
    expect(await store.remove()).toMatchObject({ kept: 'none' })
    expect((await store.state()).locked).toBeUndefined()
    expect(await readdir(dir)).toEqual([])
  })
  it('sends on Save the proxy the routes use and a password only when one is typed', () => {
    expect(proxySignInSave(' ana ', '', undefined)).toEqual({ user: 'ana' })
    expect(proxySignInSave('ana', 'pw', 'http://proxy.corp:3128')).toEqual({ user: 'ana', password: 'pw', proxy: 'http://proxy.corp:3128' })
    const state = { user: 'ana', hasPassword: true, kept: 'saved' as const, proxy: 'http://proxy.corp:3128', canSave: true }
    expect(keepsProxyPassword(state, 'ana', '', 'http://proxy.corp:3128')).toBe(true)
    expect(keepsProxyPassword(state, 'ana', '', undefined)).toBe(false)
    expect(keepsProxyPassword(state, 'bob', '', 'http://proxy.corp:3128')).toBe(false)
  })
  it('says which proxy the sign-in is for, and when Proxy server names another', () => {
    const state = { user: 'ana', hasPassword: true, kept: 'saved' as const, proxy: 'http://proxy.corp:3128', canSave: true }
    expect(proxySignInStatus(state, 'http://proxy.corp:3128')).toBe('Saved for ana at http://proxy.corp:3128, protected by the operating system.')
    expect(proxySignInStatus(state, 'http://other:8080')).toMatch(/not sent to http:\/\/other:8080/)
    expect(proxySignInStatus({ user: '', hasPassword: false, kept: 'none', canSave: false, locked: true })).toMatch(/key store is unlocked/)
    expect(proxySignInStatus(state, undefined)).toMatch(/answers only http:\/\/proxy.corp:3128, which no route uses now/)
    expect(proxySignInStatus({ ...state, proxy: undefined }, undefined)).toBe('Saved for ana, protected by the operating system.')
  })
  it('keeps a sign-in in force when its file cannot be deleted, and says so', async () => {
    const dir = await folder(), path = join(dir, 'proxy-credentials.json')
    const store = new ProxyCredentialStore(path, testCipher())
    await store.save('ana', 'secret')
    let changed = 0
    store.onDidChange(() => { changed++ })
    // A folder where the file was: rm without recursive refuses it.
    await rm(path)
    await mkdir(join(path, 'held'), { recursive: true })
    await expect(store.remove()).rejects.toThrow(proxySignInMessages.notRemoved)
    expect(await store.current()).toEqual({ user: 'ana', password: 'secret' })
    expect(changed).toBe(1)
  })
  it('leaves proxy-credentials.json intact and retryable on transient Keychain/DPAPI decrypt denial even when cipher.state().available is true (UI-547)', async () => {
    const dir = await folder(), path = join(dir, 'proxy-credentials.json')
    const baseCipher = testCipher()
    await new ProxyCredentialStore(path, baseCipher).save('CORP\\ana', 's3cr3t', 'http://proxy.corp:3128')

    let denyDecrypt = true
    const flakyKeychainCipher = {
      state: async () => ({ available: true as const, backend: 'keychain' }),
      encrypt: (text: string) => baseCipher.encrypt(text),
      decrypt: async (buf: Buffer) => {
        if (denyDecrypt) throw new Error('User canceled macOS Keychain authorization prompt')
        return baseCipher.decrypt(buf)
      }
    }

    const store = new ProxyCredentialStore(path, flakyKeychainCipher)
    // Transient denial must NOT quarantine the file; it surfaces locked: true and keeps proxy-credentials.json untouched.
    expect(await store.state()).toMatchObject({ kept: 'none', locked: true, canSave: true })
    expect(await readdir(dir)).toEqual(['proxy-credentials.json'])
    await expect(store.save('CORP\\ana', undefined, 'http://proxy.corp:3128')).rejects.toThrow(proxySignInMessages.lockedSave)

    // Once the user allows Keychain access, the next read recovers the original saved credentials cleanly.
    denyDecrypt = false
    expect(await store.current()).toEqual({ user: 'CORP\\ana', password: 's3cr3t', proxy: 'http://proxy.corp:3128' })
    expect(await store.state()).toMatchObject({ kept: 'saved', user: 'CORP\\ana', hasPassword: true, proxy: 'http://proxy.corp:3128' })
    expect(await readdir(dir)).toEqual(['proxy-credentials.json'])

    // Genuinely malformed JSON is still quarantined and reports invalid.
    const badPath = join(dir, 'bad-proxy-credentials.json')
    await writeFile(badPath, '{ not valid json', 'utf8')
    const badStore = new ProxyCredentialStore(badPath, flakyKeychainCipher)
    expect(await badStore.state()).toMatchObject({ kept: 'none', warning: proxySignInMessages.invalid })
    expect((await readdir(dir)).some(name => name.startsWith('bad-proxy-credentials.json.invalid-'))).toBe(true)
  })
  it('validates what the renderer sends', () => {
    expect(proxySignInSaveSchema.safeParse({ user: 'ana', password: 'x' }).success).toBe(true)
    expect(proxySignInSaveSchema.safeParse({ user: '  ' }).success).toBe(false)
    expect(proxySignInSaveSchema.safeParse({ user: 'a\nb' }).success).toBe(false)
    expect(proxySignInSaveSchema.safeParse({ user: 'a'.repeat(257) }).success).toBe(false)
    expect(proxySignInSaveSchema.safeParse({ user: 'ana', password: 'p'.repeat(1025) }).success).toBe(false)
    expect(proxySignInSaveSchema.safeParse({ user: 'ana', extra: 1 }).success).toBe(false)
  })
})

describe('text settings in Options', () => {
  it('keeps what is typed and refuses on OK what the pattern does not accept, saying what it must be', () => {
    const draft = setDraftValue(draftFrom(defaultSettings), 'environment.network.proxyServer', 'http://user@proxy')
    expect(draft['environment.network.proxyServer']).toBe('http://user@proxy')
    const result = validateDraft(draft)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors[0]).toMatchObject({ key: 'environment.network.proxyServer', page: 'environment.network', message: expect.stringContaining('Must be a proxy address') })
    const fine = validateDraft(setDraftValue(draftFrom(defaultSettings), 'environment.network.proxyServer', 'proxy.corp:3128'))
    expect(fine.ok).toBe(true)
  })
})
