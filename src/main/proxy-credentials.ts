import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { networkLimits, proxySignInLimits, type ProxySignInState } from '../shared/network'
import { quarantine, readJsonFile, writeJsonAtomic } from './json-file'
import type { SecretCipher } from './secret-cipher'
import { rm } from 'node:fs/promises'

/** In the user-data folder, shared across workbench versions. */
export const proxyCredentialsFile = 'proxy-credentials.json'
const fileLimit = 16 * 1024
const maxCipherBytes = 8192
const fileSchema = z.object({ version: z.literal(1), cipher: z.base64().max(Math.ceil(maxCipherBytes / 3) * 4) }).strict()
const checkLength = 64
const check = (text: string) => createHash('sha256').update('varia-proxy-sign-in\0' + text).digest('hex')
const signInSchema = z.object({ user: z.string().min(1).max(proxySignInLimits.userChars), password: z.string().max(proxySignInLimits.passwordChars), proxy: z.string().max(networkLimits.proxyChars).optional() }).strict()

/** `proxy` is the Proxy server it was saved for (none: only the proxies the system names); network.configure carries it
 *  only while no route names another proxy (`signInApplies`), so changing Proxy server never sends it elsewhere. */
export interface ProxySignIn { readonly user: string; readonly password: string; readonly proxy?: string }

export const proxySignInMessages = {
  invalid: 'The saved proxy sign-in could not be read, so it was set aside. Enter it again.',
  notSaved: 'The proxy sign-in could not be saved.',
  notRemoved: 'The proxy sign-in could not be removed, so it stays in force.',
  unreadable: 'The saved proxy sign-in could not be read just now; Varia SQL Manager tries again on the next connection.',
  newProxy: 'Type the password again: the sign-in was saved for another proxy.',
  newUser: 'Type the password for this user name.',
  lockedSave: 'Type the password, or unlock the operating system\'s key store to keep the saved one.'
} as const

/**
 * Options › Environment › Network's proxy sign-in: a user name and password for a proxy that asks for them. Only main
 * reads it. Both are OS-protected ciphertext in `proxy-credentials.json` (never settings.json), sealed with a check over
 * the plaintext, as saved connection passwords are, because the Keychain's and the Linux keyring's encryption has no
 * integrity check of its own. Without a key store the sign-in is kept in memory until Varia quits and nothing is written.
 * The file is decrypted once, on first use.
 */
export class ProxyCredentialStore {
  private queue: Promise<unknown> = Promise.resolve()
  private loaded?: Promise<void>
  private value?: ProxySignIn
  private saved = false
  /** A saved sign-in waits for a key store that is not reachable yet: Options can still remove it. */
  private locked = false
  private warning?: string
  private listeners = new Set<() => void>()
  constructor(private readonly path: string, private readonly cipher: SecretCipher) {}

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.catch(() => {})
    return next
  }

  private load(): Promise<void> {
    return this.loaded ??= this.serial(async () => {
      const read = await readJsonFile(this.path, fileLimit).catch(() => undefined)
      // A file that could not be read now (held by another program) is neither missing nor set aside: read again later.
      if (!read) { this.loaded = undefined; this.warning = proxySignInMessages.unreadable; return }
      if (this.warning === proxySignInMessages.unreadable) this.warning = undefined
      if (read.kind === 'missing') { this.locked = false; return }
      let file: z.infer<typeof fileSchema>
      try {
        if (read.kind !== 'ok') throw new Error('invalid')
        file = fileSchema.parse(read.value)
      } catch {
        await quarantine(this.path).catch(() => {})
        this.locked = false
        this.warning = proxySignInMessages.invalid
        return
      }
      let text: string
      try {
        ({ text } = await this.cipher.decrypt(Buffer.from(file.cipher, 'base64')))
      } catch {
        // A key store denial (e.g. canceled macOS Keychain prompt or locked keyring/DPAPI) leaves the valid ciphertext
        // file untouched so a later connection or Options open can retry cleanly.
        this.locked = true
        this.loaded = undefined
        return
      }
      try {
        const sealed = Buffer.from(text.slice(0, checkLength)), body = text.slice(checkLength), expected = Buffer.from(check(body))
        if (sealed.length !== expected.length || !timingSafeEqual(sealed, expected)) throw new Error('invalid')
        this.value = signInSchema.parse(JSON.parse(body))
        this.saved = true
        this.locked = false
      } catch {
        await quarantine(this.path).catch(() => {})
        this.locked = false
        this.warning = proxySignInMessages.invalid
      }
    })
  }

  /** The sign-in the backend uses, or undefined. */
  async current(): Promise<ProxySignIn | undefined> {
    await this.load().catch(() => {})
    return this.value
  }

  async state(): Promise<ProxySignInState> {
    await this.load().catch(() => {})
    const storage = await this.cipher.state()
    const warning = this.warning
    this.warning = undefined
    return {
      user: this.value?.user ?? '', hasPassword: !!this.value?.password, kept: this.value ? (this.saved ? 'saved' : 'session') : 'none',
      ...this.value?.proxy ? { proxy: this.value.proxy } : {}, ...this.locked && !this.value ? { locked: true } : {}, canSave: storage.available, ...warning ? { warning } : {}
    }
  }

  /** Saves a user name and password for a proxy; an absent password keeps the one held for the same user name and proxy,
   *  and is refused for another proxy, so a password is never moved to a proxy it was not typed for. */
  async save(user: string, password: string | undefined, proxy?: string): Promise<ProxySignInState> {
    await this.load().catch(() => {})
    await this.serial(async () => {
      const held = this.value?.user === user ? this.value : undefined
      if (password === undefined && held?.password && held.proxy !== proxy) throw new Error(proxySignInMessages.newProxy)
      if (password === undefined && !held && this.value?.password) throw new Error(proxySignInMessages.newUser)
      // A saved sign-in the key store cannot open yet is not replaced by one without a password.
      if (password === undefined && this.locked && !this.value) throw new Error(proxySignInMessages.lockedSave)
      const next = signInSchema.parse({ user, password: password ?? held?.password ?? '', ...proxy ? { proxy } : {} })
      // Where it can be kept is decided before anything changes, so a failure here leaves the sign-in as it was.
      const available = (await this.cipher.state()).available
      this.value = next
      this.saved = false
      this.locked = false
      this.loaded = Promise.resolve()
      if (available) {
        const body = JSON.stringify(next)
        try {
          const cipher = await this.cipher.encrypt(check(body) + body)
          await writeJsonAtomic(this.path, { version: 1, cipher: cipher.toString('base64') }, fileLimit, proxySignInMessages.notSaved, { mode: 0o600 })
          this.saved = true
        } catch {
          // Held for this session: the backend still signs in with it.
          await rm(this.path, { force: true }).catch(() => {})
        }
      } else await rm(this.path, { force: true }).catch(() => {})
    })
    this.changed()
    return this.state()
  }

  async remove(): Promise<ProxySignInState> {
    await this.load().catch(() => {})
    try {
      // The file goes first: a sign-in that could not be deleted stays in force, as it would come back at the next start.
      await this.serial(async () => {
        await rm(this.path, { force: true }).catch(() => { throw new Error(proxySignInMessages.notRemoved) })
        this.value = undefined
        this.saved = false
        this.locked = false
        this.loaded = Promise.resolve()
      })
    } finally { this.changed() }
    return this.state()
  }

  private changed(): void {
    for (const listener of [...this.listeners]) { try { listener() } catch (error) { console.error(error) } }
  }
}
