import { z } from 'zod'
import { ssisStudioLimits } from '../shared/ssis-studio/contracts.ts'
import { quarantine, readJsonFile, writeJsonAtomic } from './json-file'
import { profilePathsRefused } from './sandbox-guard'
import { canonicalizeWorkspaceRoot, normalizeCanonicalComparison, type SsisPathGuardDeps } from './ssis-workspace-registry'

const trustFileLimit = 512 * 1024
const maxTrustedRoots = 500

const trustEntrySchema = z.object({
  canonicalRoot: z.string().min(1).max(ssisStudioLimits.maxPathChars),
  trustedAt: z.iso.datetime().max(40)
}).strict()

export const ssisWorkspaceTrustFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(trustEntrySchema).max(maxTrustedRoots)
}).strict()

type TrustEntry = z.infer<typeof trustEntrySchema>
type TrustFile = z.infer<typeof ssisWorkspaceTrustFileSchema>

export interface SsisWorkspaceTrustStoreOptions extends SsisPathGuardDeps {
  readonly now?: () => Date
  readonly smokeProfile?: string | null
  readonly pathsRefused?: boolean
}

/**
 * `<userData>/ssis-workspace-trust.json`: exact canonical `realpath` trust store for SSIS Studio.
 * - Newly opened roots default to Restricted (Untrusted) Mode.
 * - Trust is keyed strictly by the exact canonical `realpath` (NEVER inherited by parent folders,
 *   child folders, or external sibling `.dtproj` roots).
 * - Honors `profilePathsRefused(smokeProfile)` so packaged smoke runs neither read planted trust
 *   entries nor write trust decisions to disk.
 * - Corrupt or schema-invalid files are quarantined and never silently overwritten.
 */
export class SsisWorkspaceTrustStore {
  private queue: Promise<void> = Promise.resolve()
  private loading?: Promise<void>
  private entries: TrustEntry[] = []
  private unreadable = false
  private readonly refused: boolean
  private readonly deps: SsisPathGuardDeps

  constructor(private readonly filePath: string, private readonly options: SsisWorkspaceTrustStoreOptions = {}) {
    this.refused = options.pathsRefused ?? profilePathsRefused(options.smokeProfile ?? null)
    this.deps = {
      platform: options.platform,
      realpath: options.realpath,
      lstat: options.lstat,
      stat: options.stat,
      readlink: options.readlink
    }
  }

  private get platform(): NodeJS.Platform { return this.deps.platform ?? process.platform }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.then(() => {}, () => {})
    return next
  }

  /** Loads `ssis-workspace-trust.json` once; subsequent calls share the same load promise. */
  load(): Promise<void> {
    this.loading ??= this.serial(async () => {
      if (this.refused) {
        this.unreadable = true
        return
      }
      let read
      try { read = await readJsonFile(this.filePath, trustFileLimit) }
      catch { this.unreadable = true; return }
      if (read.kind === 'missing') return
      const parsed = read.kind === 'ok' ? ssisWorkspaceTrustFileSchema.safeParse(read.value) : undefined
      if (parsed?.success) {
        this.entries = this.dedupe(parsed.data.entries)
        return
      }
      await quarantine(this.filePath).catch(() => { this.unreadable = true })
    })
    return this.loading
  }

  /** Exact canonical-root match ONLY. Parent folders and external sibling roots are never inherited. */
  async isTrusted(rootPath: string): Promise<boolean> {
    await this.load()
    if (this.refused) return false
    let canonical: string
    try {
      canonical = await canonicalizeWorkspaceRoot(rootPath, this.deps)
    } catch {
      return false
    }
    const targetKey = normalizeCanonicalComparison(canonical, this.platform)
    return this.entries.some(entry => normalizeCanonicalComparison(entry.canonicalRoot, this.platform) === targetKey)
  }

  /** Explicitly marks the exact canonical `realpath` root as trusted. */
  async trust(rootPath: string): Promise<string> {
    const canonical = await canonicalizeWorkspaceRoot(rootPath, this.deps)
    if (this.refused) {
      throw new Error('Workspace trust changes are disabled in smoke profile mode.')
    }
    await this.load()
    await this.serial(async () => {
      const targetKey = normalizeCanonicalComparison(canonical, this.platform)
      const now = (this.options.now?.() ?? new Date()).toISOString()
      const filtered = this.entries.filter(entry => normalizeCanonicalComparison(entry.canonicalRoot, this.platform) !== targetKey)
      const next: TrustEntry[] = [{ canonicalRoot: canonical, trustedAt: now }, ...filtered].slice(0, maxTrustedRoots)
      this.entries = next
      if (this.unreadable) return
      const payload: TrustFile = { version: 1, entries: this.entries }
      await writeJsonAtomic(this.filePath, payload, trustFileLimit, 'Too many trusted workspaces.')
    })
    return canonical
  }

  /** Revokes trust for the exact canonical `realpath` root. */
  async revoke(rootPath: string): Promise<void> {
    const canonical = await canonicalizeWorkspaceRoot(rootPath, this.deps)
    if (this.refused) return
    await this.load()
    await this.serial(async () => {
      const targetKey = normalizeCanonicalComparison(canonical, this.platform)
      const next = this.entries.filter(entry => normalizeCanonicalComparison(entry.canonicalRoot, this.platform) !== targetKey)
      if (next.length === this.entries.length) return
      this.entries = next
      if (this.unreadable) return
      const payload: TrustFile = { version: 1, entries: this.entries }
      await writeJsonAtomic(this.filePath, payload, trustFileLimit, 'Too many trusted workspaces.')
    })
  }

  async list(): Promise<readonly TrustEntry[]> {
    await this.load()
    return this.entries.map(entry => ({ ...entry }))
  }

  private dedupe(entries: readonly TrustEntry[]): TrustEntry[] {
    const seen = new Set<string>()
    const result: TrustEntry[] = []
    for (const entry of entries) {
      const key = normalizeCanonicalComparison(entry.canonicalRoot, this.platform)
      if (seen.has(key)) continue
      seen.add(key)
      result.push(entry)
    }
    return result
  }
}
