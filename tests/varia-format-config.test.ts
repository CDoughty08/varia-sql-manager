import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BEHAVIOR_OPTION_KEYS,
  CURRENT_FORMAT_SCHEMA_VERSION,
  defaultEnabledStyleClasses,
  defaultSqlFormatBehavior,
  defaultSqlFormatStyleOptions,
  FORMAT_RULES,
  formatProfileLimits,
  resolveDialectValue,
  resolveFolderConfigRequestSchema,
  resolveScopedProfile,
  revokeFolderTrustRequestSchema,
  sqlFormatProfileSchema,
  trustFolderRequestSchema,
  VARIA_FORMAT_CONFIG_FILENAME,
  VARIA_FORMAT_CONFIG_MAX_BYTES,
  VARIA_FORMAT_CONFIG_MAX_WALK_LEVELS,
  type DialectValue,
  type SqlFormatProfile
} from '../src/shared/formatting'
import { requestSchemas } from '../src/main/validation'
import { SqlFormatTrustStore } from '../src/main/sql-format-trust'
import { SqlFormattingProfileStore } from '../src/main/sql-formatting-profiles'
import { registerFormattingIpc } from '../src/main/formatting-ipc'
import {
  checkJsonComplexity,
  formatFolderProfileName,
  loadVariaFormatConfigForScriptPath,
  resolveFolderFormatConfigForFileId,
  trustFolderFormatConfigForFileId,
  type SessionFileResolver,
  type VariaFormatConfigDeps
} from '../src/main/varia-format-config'

/**
 * Creates a real OS temp sandbox with an isolated synthetic `tmpdir` injected via deps so tests
 * never write into the repository working tree and pass even when the checkout itself lives under `os.tmpdir()`.
 */
async function createProjectSandbox(name: string): Promise<{
  readonly dir: string
  readonly deps: VariaFormatConfigDeps
  readonly cleanup: () => Promise<void>
}> {
  const dir = await mkdtemp(join(tmpdir(), `varia-fmt-${name}-`))
  const fakeTmp = join(dir, '__isolated_tmpdir__')
  await mkdir(fakeTmp, { recursive: true })
  return {
    dir,
    deps: { tmpdir: () => fakeTmp, homedir: () => dir, includeDefaultPosixTempRoots: false },
    cleanup: async () => { await rm(dir, { recursive: true, force: true }) }
  }
}

describe('SqlFormatTrustStore & hardened .varia-format.json loader', () => {
  it('defaults folders to untrusted and ignores .varia-format.json without blocking user Rewrite rules', async () => {
    const sandbox = await createProjectSandbox('untrusted')
    try {
      const trustFile = join(sandbox.dir, 'sql-format-trust.json')
      const repoDir = join(sandbox.dir, 'repo')
      await mkdir(repoDir, { recursive: true })
      const sqlPath = join(repoDir, 'query.sql')
      await writeFile(sqlPath, 'SELECT 1;\n', 'utf8')
      await writeFile(join(repoDir, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({
        extends: 'varia-calm',
        overrides: { indentSize: 2, clauseAlign: 'river' }
      }), 'utf8')

      const trust = new SqlFormatTrustStore(trustFile, sandbox.deps)
      expect(await trust.isTrusted(repoDir)).toBe(false)

      const res = await loadVariaFormatConfigForScriptPath(sqlPath, trust, sandbox.deps)
      expect(res.found).toBe(true)
      expect(res.trusted).toBe(false)
      expect(res.ignoredReason).toBe('untrusted')
      expect(res.isAncestorDir).toBeUndefined()
      expect(res.inlineConfig).toBeUndefined()
      expect(res.profileId).toBeUndefined()

      // Untrusted folder ignores .varia-format.json ONLY: user's own Rewrite profile still resolves with rewrite enabled!
      const userRewriteProfile = {
        id: 'my-rewrite-profile',
        name: 'My Rewrite Profile',
        baseVersion: 1,
        extends: 'varia-calm',
        overrides: { whereAnchor: '1=1' as const }
      }
      const resolved = resolveScopedProfile({
        dialect: 'tsql',
        folderProfileId: res.trusted ? res.profileId : null,
        defaults: { global: 'my-rewrite-profile', dialect: { tsql: null, bigquery: null }, connections: {} },
        profiles: [userRewriteProfile]
      })
      expect(resolved.profileId).toBe('my-rewrite-profile')
      expect(resolved.resolved.enabledClasses.rewrite).toBe(true)
      expect(resolved.resolved.options.whereAnchor).toBe('1=1')
    } finally {
      await sandbox.cleanup()
    }
  })

  it('loads trusted .varia-format.json via SqlFileStore.sessionFile(fileId), marks ancestor dirs, and returns null cleanly for unsaved tabs', async () => {
    const sandbox = await createProjectSandbox('trusted-fileid')
    try {
      const trustFile = join(sandbox.dir, 'sql-format-trust.json')
      const repoDir = join(sandbox.dir, 'repo')
      const subDir = join(repoDir, 'queries', 'monthly')
      await mkdir(subDir, { recursive: true })
      const sqlPath = join(subDir, 'report.sql')
      await writeFile(sqlPath, 'SELECT 1;\n', 'utf8')
      await writeFile(join(repoDir, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({
        name: 'Analytics Repo',
        extends: 'varia-calm',
        overrides: { indentSize: 2, commaPos: 'leading' }
      }), 'utf8')

      const fileId = '11111111-1111-4111-8111-111111111111'
      const files: SessionFileResolver = {
        sessionFile: id => id === fileId ? { path: sqlPath } : undefined
      }
      const trust = new SqlFormatTrustStore(trustFile, sandbox.deps)

      // Unsaved tab (undefined or unknown fileId) returns null cleanly without throwing.
      expect(await resolveFolderFormatConfigForFileId(undefined, files, trust, sandbox.deps)).toBeNull()
      expect(await resolveFolderFormatConfigForFileId('22222222-2222-4222-8222-222222222222', files, trust, sandbox.deps)).toBeNull()

      // Before trust grant
      const before = await resolveFolderFormatConfigForFileId(fileId, files, trust, sandbox.deps)
      expect(before?.found).toBe(true)
      expect(before?.trusted).toBe(false)
      expect(before?.isAncestorDir).toBe(true)
      expect(before?.configDir).toBeTruthy()

      // Grant trust via fileId + displayed expectedConfigDir
      const after = await trustFolderFormatConfigForFileId(fileId, before!.configDir!, files, trust, sandbox.deps)
      expect(after?.found).toBe(true)
      expect(after?.trusted).toBe(true)
      expect(after?.isAncestorDir).toBe(true)
      expect(after?.inlineConfig?.name).toBe('Analytics Repo')
      expect(after?.inlineConfig?.overrides.indentSize).toBe(2)
      expect(after?.inlineConfig?.overrides.commaPos).toBe('leading')

      // Cache invalidation: editing .varia-format.json is reflected on the very next resolve call!
      await writeFile(join(repoDir, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({
        name: 'Analytics Repo v2',
        extends: 'varia-calm',
        overrides: { indentSize: 4, commaPos: 'trailing' }
      }), 'utf8')
      const updated = await resolveFolderFormatConfigForFileId(fileId, files, trust, sandbox.deps)
      expect(updated?.inlineConfig?.name).toBe('Analytics Repo v2')
      expect(updated?.inlineConfig?.overrides.indentSize).toBe(4)

      // Revoke removes trust and invalidates cache
      const list = await trust.list()
      expect(list).toHaveLength(1)
      expect(await trust.revoke(list[0].canonicalRoot)).toBe(true)
      expect(await trust.isTrusted(repoDir)).toBe(false)
      const afterRevoke = await resolveFolderFormatConfigForFileId(fileId, files, trust, sandbox.deps)
      expect(afterRevoke?.trusted).toBe(false)
      expect(afterRevoke?.ignoredReason).toBe('untrusted')
    } finally {
      await sandbox.cleanup()
    }
  })

  it('refuses trustFolder when expectedConfigDir mismatches (TOCTOU closer config), on unsafePath, and surfaces trusted-but-invalid configs', async () => {
    const sandbox = await createProjectSandbox('trust-bind')
    try {
      const trustFile = join(sandbox.dir, 'sql-format-trust.json')
      const outerDir = join(sandbox.dir, 'outer')
      const innerDir = join(outerDir, 'inner')
      await mkdir(innerDir, { recursive: true })
      const sqlPath = join(innerDir, 'q.sql')
      await writeFile(sqlPath, 'SELECT 1;\n', 'utf8')
      await writeFile(join(outerDir, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'river' }), 'utf8')

      const fileId = '33333333-3333-4333-8333-333333333333'
      const files: SessionFileResolver = { sessionFile: id => id === fileId ? { path: sqlPath } : undefined }
      const trust = new SqlFormatTrustStore(trustFile, sandbox.deps)

      const first = await resolveFolderFormatConfigForFileId(fileId, files, trust, sandbox.deps)
      expect(first?.ignoredReason).toBe('untrusted')
      const displayedOuterDir = first!.configDir!

      // TOCTOU race: a closer `.varia-format.json` is dropped in `innerDir` before the user clicks Trust Folder!
      await writeFile(join(innerDir, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'compact' }), 'utf8')

      // Refuses because freshly discovered configDir (`innerDir`) !== expectedConfigDir (`outerDir`)!
      const refused = await trustFolderFormatConfigForFileId(fileId, displayedOuterDir, files, trust, sandbox.deps)
      expect(refused?.trusted).toBe(false)
      expect(refused?.error).toMatch(/does not match expected/i)
      expect(await trust.list()).toEqual([])

      // unsafePath (e.g. symlinked .varia-format.json): trustFolder refuses and never trusts!
      const symlinkRefused = await trustFolderFormatConfigForFileId(fileId, innerDir, files, trust, {
        ...sandbox.deps,
        lstatBigInt: async () => ({
          dev: 1n,
          ino: 2n,
          mtimeNs: 0n,
          size: 10n,
          isSymbolicLink: () => true,
          isFile: () => false,
          isDirectory: () => false
        })
      })
      expect(symlinkRefused?.trusted).toBe(false)
      expect(symlinkRefused?.ignoredReason).toBe('unsafePath')
      expect(await trust.list()).toEqual([])

      // Trusted-but-invalid config: folder is trusted, then config becomes invalid JSON -> returns trusted=true, ignoredReason='invalid', error, and falls back to scoped defaults.
      const freshInner = await resolveFolderFormatConfigForFileId(fileId, files, trust, sandbox.deps)
      await trustFolderFormatConfigForFileId(fileId, freshInner!.configDir!, files, trust, sandbox.deps)
      await writeFile(join(innerDir, VARIA_FORMAT_CONFIG_FILENAME), '{ invalid json !!!', 'utf8')
      const invalidRes = await resolveFolderFormatConfigForFileId(fileId, files, trust, sandbox.deps)
      expect(invalidRes?.found).toBe(true)
      expect(invalidRes?.trusted).toBe(true)
      expect(invalidRes?.ignoredReason).toBe('invalid')
      expect(invalidRes?.error).toContain('invalid JSON')
      expect(invalidRes?.inlineConfig).toBeUndefined()
      expect(invalidRes?.profileId).toBeUndefined()
    } finally {
      await sandbox.cleanup()
    }
  })

  it('truncates auto-generated folder profile names >= 56 chars to <= 64 chars so formatSqlRequestSchema passes', async () => {
    const sandbox = await createProjectSandbox('long-folder')
    try {
      const trustFile = join(sandbox.dir, 'trust.json')
      const longFolderName = 'very_long_repository_directory_name_exceeding_sixty_four_characters_total'
      expect(longFolderName.length).toBeGreaterThan(64)
      const repoDir = join(sandbox.dir, longFolderName)
      await mkdir(repoDir, { recursive: true })
      const sqlPath = join(repoDir, 'q.sql')
      await writeFile(sqlPath, 'SELECT 1;\n', 'utf8')
      await writeFile(join(repoDir, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({
        extends: 'varia-calm',
        overrides: { indentSize: 2 }
      }), 'utf8')

      const trust = new SqlFormatTrustStore(trustFile, sandbox.deps)
      await trust.trust(repoDir)

      const res = await loadVariaFormatConfigForScriptPath(sqlPath, trust, sandbox.deps)
      expect(res.found).toBe(true)
      expect(res.trusted).toBe(true)
      expect(res.inlineConfig).toBeDefined()
      const generatedName = res.inlineConfig!.name
      expect(generatedName.length).toBeLessThanOrEqual(formatProfileLimits.maxProfileNameLength)
      expect(generatedName.startsWith('Folder (')).toBe(true)
      expect(generatedName.endsWith(')')).toBe(true)

      // Must pass main's strict `language.formatSql` request schema!
      const reqCheck = requestSchemas['language.formatSql'].safeParse({
        sql: 'SELECT 1;',
        dialect: 'sqlserver',
        enabledClasses: defaultEnabledStyleClasses,
        options: defaultSqlFormatStyleOptions,
        behavior: defaultSqlFormatBehavior,
        baseVersion: CURRENT_FORMAT_SCHEMA_VERSION,
        profileName: generatedName
      })
      expect(reqCheck.success).toBe(true)
    } finally {
      await sandbox.cleanup()
    }
  })

  it('forbids ALL [B] Engine Behavior keys in .varia-format.json', async () => {
    const sandbox = await createProjectSandbox('forbid-behavior')
    try {
      const trustFile = join(sandbox.dir, 'sql-format-trust.json')
      const repoDir = join(sandbox.dir, 'repo')
      await mkdir(repoDir, { recursive: true })
      const sqlPath = join(repoDir, 'q.sql')
      await writeFile(sqlPath, 'SELECT 1;', 'utf8')

      const trust = new SqlFormatTrustStore(trustFile, sandbox.deps)
      await trust.trust(repoDir)

      for (const key of BEHAVIOR_OPTION_KEYS) {
        await writeFile(join(repoDir, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({
          extends: 'varia-calm',
          [key]: key === 'parseFailurePolicy' ? 'abort' : key === 'lineEndings' ? 'lf' : true
        }), 'utf8')
        const res = await loadVariaFormatConfigForScriptPath(sqlPath, trust, sandbox.deps)
        expect(res.found, key).toBe(true)
        expect(res.ignoredReason, key).toBe('invalid')
        expect(res.error, key).toContain(key)
        expect(res.inlineConfig, key).toBeUndefined()
      }

      // Also reject nested `behavior: {}` block
      await writeFile(join(repoDir, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({
        extends: 'varia-calm',
        behavior: { verifyFormattingOutput: false }
      }), 'utf8')
      const nested = await loadVariaFormatConfigForScriptPath(sqlPath, trust, sandbox.deps)
      expect(nested.ignoredReason).toBe('invalid')
    } finally {
      await sandbox.cleanup()
    }
  })

  it('forbids URL and file-path extends values in .varia-format.json (named profiles only)', async () => {
    const sandbox = await createProjectSandbox('forbid-extends')
    try {
      const trustFile = join(sandbox.dir, 'sql-format-trust.json')
      const repoDir = join(sandbox.dir, 'repo')
      await mkdir(repoDir, { recursive: true })
      const sqlPath = join(repoDir, 'q.sql')
      await writeFile(sqlPath, 'SELECT 1;', 'utf8')
      const trust = new SqlFormatTrustStore(trustFile, sandbox.deps)
      await trust.trust(repoDir)

      for (const badExtends of [
        'https://evil.example/profile.json',
        'file:///etc/passwd',
        '../parent.json',
        './local.json',
        '\\\\attacker\\share\\fmt.json',
        'C:\\Users\\other\\fmt.json'
      ]) {
        await writeFile(join(repoDir, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({
          extends: badExtends,
          overrides: { indentSize: 2 }
        }), 'utf8')
        const res = await loadVariaFormatConfigForScriptPath(sqlPath, trust, sandbox.deps)
        expect(res.ignoredReason, badExtends).toBe('invalid')
        expect(res.inlineConfig, badExtends).toBeUndefined()
      }
    } finally {
      await sandbox.cleanup()
    }
  })

  it('rejects UNC shares, NT/device prefixes, NTFS ADS, and unsafe NTFS junctions BEFORE nativeRealpath', async () => {
    const realpathSpy = vi.fn(async (p: string) => p)
    const trust = { isTrusted: vi.fn(async () => true) }

    // UNC, device prefixes, and ADS must fail BEFORE realpath is ever invoked!
    for (const unsafe of [
      '\\\\attacker\\share\\query.sql',
      '//attacker/share/query.sql',
      '\\??\\C:\\repo\\query.sql',
      'C:\\repo\\query.sql:evilstream'
    ]) {
      realpathSpy.mockClear()
      const res = await loadVariaFormatConfigForScriptPath(unsafe, trust, {
        platform: 'win32',
        realpath: realpathSpy
      })
      expect(res.found, unsafe).toBe(false)
      expect(res.ignoredReason, unsafe).toBe('unsafePath')
      expect(realpathSpy, unsafe).not.toHaveBeenCalled()
    }

    // NTFS junction pointing to \\attacker\share must be blocked by verifyNoUnsafeSymlinksBeforeRealpath BEFORE realpath!
    realpathSpy.mockClear()
    const junctionRes = await loadVariaFormatConfigForScriptPath('C:\\work\\junction\\query.sql', trust, {
      platform: 'win32',
      realpath: realpathSpy,
      lstat: async p => ({
        isSymbolicLink: () => p.toLowerCase().endsWith('\\junction'),
        isDirectory: () => !p.endsWith('.sql')
      }),
      readlink: async () => '\\\\attacker\\share\\smb-capture'
    })
    expect(junctionRes.found).toBe(false)
    expect(junctionRes.ignoredReason).toBe('unsafePath')
    expect(realpathSpy).not.toHaveBeenCalled()
  })

  it('rejects os.tmpdir() and POSIX world-writable sticky directories (/tmp)', async () => {
    const tmpSub = await mkdtemp(join(tmpdir(), 'varia-fmt-tmp-'))
    try {
      const sqlPath = join(tmpSub, 'q.sql')
      await writeFile(sqlPath, 'SELECT 1;', 'utf8')
      await writeFile(join(tmpSub, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'river' }), 'utf8')

      const trust = new SqlFormatTrustStore(join(tmpSub, 'trust.json'))
      await expect(trust.trust(tmpSub)).rejects.toThrow(/Temporary and world-writable/i)

      const res = await loadVariaFormatConfigForScriptPath(sqlPath, { isTrusted: async () => true })
      expect(res.found).toBe(false)
      expect(res.ignoredReason).toBe('unsafePath')

      const posixRes = await loadVariaFormatConfigForScriptPath('/shared/sticky/q.sql', { isTrusted: async () => true }, {
        platform: 'linux',
        tmpdir: () => '/other/tmp',
        homedir: () => '/home/tester',
        realpath: async p => p,
        lstat: async () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
        stat: async () => ({ isDirectory: () => true, isFile: () => false }),
        statMode: async () => ({ isDirectory: () => true, mode: 0o041777 })
      })
      expect(posixRes.found).toBe(false)
      expect(posixRes.ignoredReason).toBe('unsafePath')

      // Production default (includeDefaultPosixTempRoots omitted) blocks /tmp even if mode is 0o755 and tmpdir points elsewhere.
      const defaultPosixTmp = await loadVariaFormatConfigForScriptPath('/tmp/project/q.sql', { isTrusted: async () => true }, {
        platform: 'linux',
        tmpdir: () => '/other/tmp',
        homedir: () => '/home/tester',
        realpath: async p => p,
        lstat: async () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
        stat: async () => ({ isDirectory: () => true, isFile: () => false }),
        statMode: async () => ({ isDirectory: () => true, mode: 0o040755 })
      })
      expect(defaultPosixTmp.found).toBe(false)
      expect(defaultPosixTmp.ignoredReason).toBe('unsafePath')
    } finally {
      await rm(tmpSub, { recursive: true, force: true })
    }
  })

  it('caps upward walk at 16 levels and stops at .git boundaries', async () => {
    const sandbox = await createProjectSandbox('walk-bounds')
    try {
      const trustFile = join(sandbox.dir, 'trust.json')
      const trust = new SqlFormatTrustStore(trustFile, sandbox.deps)

      const outer = join(sandbox.dir, 'outer')
      const repo = join(outer, 'repo')
      const nested = join(repo, 'src', 'sql')
      await mkdir(join(repo, '.git'), { recursive: true })
      await mkdir(nested, { recursive: true })
      await writeFile(join(outer, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'river' }), 'utf8')
      await trust.trust(outer)
      const gitStopRes = await loadVariaFormatConfigForScriptPath(join(nested, 'a.sql'), trust, sandbox.deps)
      expect(gitStopRes.found).toBe(false)

      const deepRoot = join(sandbox.dir, 'deep')
      let cursor = deepRoot
      for (let i = 0; i < VARIA_FORMAT_CONFIG_MAX_WALK_LEVELS + 2; i++) {
        cursor = join(cursor, `d${i}`)
      }
      await mkdir(cursor, { recursive: true })
      await writeFile(join(deepRoot, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'compact' }), 'utf8')
      await trust.trust(deepRoot)
      const deepRes = await loadVariaFormatConfigForScriptPath(join(cursor, 'leaf.sql'), trust, sandbox.deps)
      expect(deepRes.found).toBe(false)
    } finally {
      await sandbox.cleanup()
    }
  })

  it('enforces 64 KiB file size cap, JSON depth/key caps, TOCTOU dev/ino guard, and smoke profilePathsRefused', async () => {
    const sandbox = await createProjectSandbox('limits-toctou')
    try {
      const trustFile = join(sandbox.dir, 'trust.json')
      const repoDir = join(sandbox.dir, 'repo')
      await mkdir(repoDir, { recursive: true })
      const sqlPath = join(repoDir, 'q.sql')
      await writeFile(sqlPath, 'SELECT 1;', 'utf8')

      const trust = new SqlFormatTrustStore(trustFile, sandbox.deps)
      await trust.trust(repoDir)

      await writeFile(join(repoDir, VARIA_FORMAT_CONFIG_FILENAME), '{"name":"' + 'a'.repeat(VARIA_FORMAT_CONFIG_MAX_BYTES + 100) + '"}', 'utf8')
      const bigRes = await loadVariaFormatConfigForScriptPath(sqlPath, trust, sandbox.deps)
      expect(bigRes.ignoredReason).toBe('tooLarge')

      let nested: Record<string, unknown> = { a: 1 }
      for (let i = 0; i < 12; i++) nested = { wrap: nested }
      expect(checkJsonComplexity(nested).ok).toBe(false)

      const wide: Record<string, number> = {}
      for (let i = 0; i < 300; i++) wide[`k${i}`] = i
      expect(checkJsonComplexity(wide).ok).toBe(false)

      await writeFile(join(repoDir, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'river' }), 'utf8')
      const toctouRes = await loadVariaFormatConfigForScriptPath(sqlPath, trust, {
        ...sandbox.deps,
        readRegularFile: async () => undefined
      })
      expect(toctouRes.ignoredReason).toBe('unsafePath')
      expect(toctouRes.error).toContain('TOCTOU')

      const smokeTrust = new SqlFormatTrustStore(trustFile, { ...sandbox.deps, smokeProfile: '/tmp/smoke-profile' })
      expect(await smokeTrust.isTrusted(repoDir)).toBe(false)
      await expect(smokeTrust.trust(repoDir)).rejects.toThrow(/smoke/i)
      const smokeRes = await loadVariaFormatConfigForScriptPath(sqlPath, trust, { ...sandbox.deps, smokeProfile: '/tmp/smoke-profile' })
      expect(smokeRes.found).toBe(false)
      expect(smokeRes.ignoredReason).toBe('smokeRefused')
    } finally {
      await sandbox.cleanup()
    }
  })

  it('rejects symlinked .varia-format.json files', async () => {
    const sandbox = await createProjectSandbox('symlink-cfg')
    try {
      const trustFile = join(sandbox.dir, 'trust.json')
      const repoDir = join(sandbox.dir, 'repo')
      const outside = join(sandbox.dir, 'outside.json')
      await mkdir(repoDir, { recursive: true })
      await writeFile(outside, JSON.stringify({ defaultProfile: 'river' }), 'utf8')
      const sqlPath = join(repoDir, 'q.sql')
      await writeFile(sqlPath, 'SELECT 1;', 'utf8')

      const trust = new SqlFormatTrustStore(trustFile, sandbox.deps)
      await trust.trust(repoDir)

      let createdRealSymlink = false
      try {
        await symlink(outside, join(repoDir, VARIA_FORMAT_CONFIG_FILENAME))
        createdRealSymlink = true
      } catch {
        // Windows without Developer Mode may disallow unprivileged file symlinks.
      }

      const res = createdRealSymlink
        ? await loadVariaFormatConfigForScriptPath(sqlPath, trust, sandbox.deps)
        : await loadVariaFormatConfigForScriptPath(sqlPath, trust, {
            ...sandbox.deps,
            lstatBigInt: async () => ({
              dev: 1n,
              ino: 2n,
              mtimeNs: 0n,
              size: 10n,
              isSymbolicLink: () => true,
              isFile: () => false,
              isDirectory: () => false
            })
          })
      expect(res.found).toBe(true)
      expect(res.trusted).toBe(false)
      expect(res.ignoredReason).toBe('unsafePath')
    } finally {
      await sandbox.cleanup()
    }
  })

  it('hardens SqlFormatTrustStore against smoke canonicalization, unreadable stores, and non-sticky world-writable dirs (M2)', async () => {
    const sandbox = await createProjectSandbox('trust-hardening')
    try {
      const trustFile = join(sandbox.dir, 'trust.json')

      const realpathSpy = vi.fn(async (p: string) => p)
      const smokeTrust = new SqlFormatTrustStore(trustFile, {
        ...sandbox.deps,
        smokeProfile: '/tmp/smoke-profile',
        realpath: realpathSpy
      })
      await expect(smokeTrust.trust('\\\\attacker\\share\\repo')).rejects.toThrow(/smoke/i)
      expect(realpathSpy).not.toHaveBeenCalled()

      const unreadableTrustDir = join(sandbox.dir, 'unreadable-trust.json')
      await mkdir(unreadableTrustDir, { recursive: true })
      const repoDir = join(sandbox.dir, 'repo')
      await mkdir(repoDir, { recursive: true })
      const corruptTrust = new SqlFormatTrustStore(unreadableTrustDir, sandbox.deps)
      expect(await corruptTrust.list()).toEqual([])
      await expect(corruptTrust.trust(repoDir)).rejects.toThrow(/unreadable|could not be read/i)
      await expect(corruptTrust.revoke(repoDir)).rejects.toThrow(/unreadable|could not be read/i)

      const wwRes = await loadVariaFormatConfigForScriptPath('/shared/worldwrite/q.sql', { isTrusted: async () => true }, {
        platform: 'linux',
        tmpdir: () => '/other/tmp',
        homedir: () => '/home/tester',
        realpath: async p => p,
        lstat: async () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
        stat: async () => ({ isDirectory: () => true, isFile: () => false }),
        statMode: async () => ({ isDirectory: () => true, mode: 0o040777 })
      })
      expect(wwRes.found).toBe(false)
      expect(wwRes.ignoredReason).toBe('unsafePath')
    } finally {
      await sandbox.cleanup()
    }
  })

  it('SqlFormattingProfileStore exportProfileToFile & importProfileFromFile round-trip a maximal multi-split profile and enforce guards', async () => {
    const sandbox = await createProjectSandbox('profile-io')
    try {
      const storePath = join(sandbox.dir, 'sql-formatting-profiles.json')
      const store = new SqlFormattingProfileStore(storePath)
      const exportPath = join(sandbox.dir, 'team-profile.varia-profile.json')

      // Build a maximal profile with EVERY split-capable rule split into `{ tsql, bq }` + 64 kwCaseOverrides + 10 commaContexts (> 300 JSON keys!)
      const maximalOverrides: Record<string, unknown> = {}
      for (const meta of FORMAT_RULES) {
        const baseVal = defaultSqlFormatStyleOptions[meta.key] as DialectValue<unknown>
        if (meta.splitSupported) {
          maximalOverrides[meta.key] = {
            tsql: structuredClone(resolveDialectValue(baseVal, 'tsql')),
            bq: structuredClone(resolveDialectValue(baseVal, 'bigquery'))
          }
        } else {
          maximalOverrides[meta.key] = structuredClone(baseVal)
        }
      }
      const kwOverrides: Record<string, 'upper' | 'lower'> = {}
      for (let i = 0; i < 64; i++) kwOverrides[`kw_${String.fromCharCode(97 + (i % 26))}_${String.fromCharCode(97 + Math.floor(i / 26))}`] = i % 2 === 0 ? 'upper' : 'lower'
      maximalOverrides.kwCaseOverrides = kwOverrides

      const maximalProfile: SqlFormatProfile = sqlFormatProfileSchema.parse({
        id: 'team-maximal',
        name: 'Team Maximal Multi-Split',
        description: 'Exercises every split-capable rule and keyword override.',
        baseVersion: CURRENT_FORMAT_SCHEMA_VERSION,
        extends: 'varia-calm',
        enabledClasses: { layout: true, casing: true, normalize: true, rewrite: false },
        overrides: maximalOverrides
      })

      await store.exportProfileToFile(exportPath, maximalProfile)
      const imported = await store.importProfileFromFile(exportPath)
      expect(imported.id).toBe('team-maximal')
      expect(imported.name).toBe('Team Maximal Multi-Split')
      expect(Object.keys(imported.overrides)).toHaveLength(FORMAT_RULES.length)
      expect(Object.keys(imported.overrides.kwCaseOverrides ?? {})).toHaveLength(64)

      await expect(store.importProfileFromFile(sandbox.dir)).rejects.toThrow(/regular file|symlink/i)

      // Whatever is wrong with the content, the message says what the file is not, never a parser's words or a rule's.
      const wrong = join(sandbox.dir, 'wrong.json')
      for (const content of ['SELECT 1;', '', '{"name":"package"}', JSON.stringify({ ...maximalProfile, overrides: { noSuchRule: true } }), Buffer.from([0xff, 0xfe, 0x00]), 'x'.repeat(70 * 1024), '['.repeat(200) + ']'.repeat(200)]) {
        await writeFile(wrong, content)
        await expect(store.importProfileFromFile(wrong)).rejects.toThrow(/^This file is not a Varia formatting profile\. Nothing was changed\.$/)
      }
      await expect(store.importProfileFromFile(join(sandbox.dir, 'gone.json'))).rejects.toThrow(/^This file could not be read\. Nothing was changed\.$/)

      const linkPath = join(sandbox.dir, 'link-profile.json')
      let createdLink = false
      try {
        await symlink(exportPath, linkPath)
        createdLink = true
      } catch {
        // Windows without Developer Mode may disallow unprivileged symlinks.
      }
      if (createdLink) {
        await expect(store.importProfileFromFile(linkPath)).rejects.toThrow(/symlink/i)
      }

      const smokeStore = new SqlFormattingProfileStore(storePath, { smokeProfile: '/tmp/smoke' })
      await expect(smokeStore.exportProfileToFile(exportPath, maximalProfile)).rejects.toThrow(/smoke/i)
      await expect(smokeStore.importProfileFromFile(exportPath)).rejects.toThrow(/smoke/i)
    } finally {
      await sandbox.cleanup()
    }
  })

  it('validates all main formatting:* IPC request schemas strictly and exercises main handler dispatch', async () => {
    const sandbox = await createProjectSandbox('ipc-handlers')
    try {
      const store = new SqlFormattingProfileStore(join(sandbox.dir, 'profiles.json'))
      const trust = new SqlFormatTrustStore(join(sandbox.dir, 'trust.json'), sandbox.deps)
      const repoDir = join(sandbox.dir, 'repo')
      await mkdir(repoDir, { recursive: true })
      const sqlPath = join(repoDir, 'q.sql')
      await writeFile(sqlPath, 'SELECT 1;\n', 'utf8')
      await writeFile(join(repoDir, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'river' }), 'utf8')

      const fileId = '44444444-4444-4444-8444-444444444444'
      const files: SessionFileResolver = { sessionFile: id => id === fileId ? { path: sqlPath } : undefined }

      // Schema validation checks for all formatting IPC payloads
      // Nit 1: trustFolderRequestSchema preserves leading/trailing spaces in POSIX folder names while rejecting whitespace-only strings
      expect(resolveFolderConfigRequestSchema.safeParse({}).success).toBe(true)
      expect(resolveFolderConfigRequestSchema.safeParse({ fileId }).success).toBe(true)
      expect(resolveFolderConfigRequestSchema.safeParse({ fileId: 'not-a-uuid' }).success).toBe(false)
      expect(trustFolderRequestSchema.safeParse({ fileId, expectedConfigDir: repoDir }).success).toBe(true)
      const spacedParsed = trustFolderRequestSchema.parse({ fileId, expectedConfigDir: '/var/work/proj ' })
      expect(spacedParsed.expectedConfigDir).toBe('/var/work/proj ')
      expect(trustFolderRequestSchema.safeParse({ fileId }).success).toBe(false)
      expect(trustFolderRequestSchema.safeParse({ fileId, expectedConfigDir: '   ' }).success).toBe(false)
      expect(revokeFolderTrustRequestSchema.safeParse({ canonicalRoot: repoDir }).success).toBe(true)
      expect(revokeFolderTrustRequestSchema.safeParse({ canonicalRoot: '' }).success).toBe(false)

      // SF10: Register and invoke the REAL formatting:* IPC handlers via registerFormattingIpc with raw IPC payloads
      const handlers = new Map<string, (value: unknown) => unknown | Promise<unknown>>()
      const exportTarget = join(sandbox.dir, 'exported.varia-profile.json')
      let saveDialogNext: { canceled: boolean; filePath?: string } = { canceled: true }
      let openDialogNext: { canceled: boolean; filePaths: string[] } = { canceled: true, filePaths: [] }
      const saveDialogCalls: Array<{ defaultPath: string }> = []

      registerFormattingIpc(
        (channel, fn) => { handlers.set(channel, fn) },
        {
          formattingProfiles: store,
          formattingTrust: trust,
          getFiles: () => files,
          smokeProfile: null,
          folderDeps: sandbox.deps,
          documentsDir: () => sandbox.dir,
          showSaveDialog: async opts => { saveDialogCalls.push({ defaultPath: opts.defaultPath }); return saveDialogNext },
          showOpenDialog: async () => openDialogNext
        }
      )

      expect([...handlers.keys()].sort()).toEqual([
        'formatting:deleteProfile',
        'formatting:exportProfile',
        'formatting:importProfile',
        'formatting:listState',
        'formatting:listTrustedFolders',
        'formatting:resolveFolderConfig',
        'formatting:revokeFolderTrust',
        'formatting:saveProfile',
        'formatting:setScopedDefault',
        'formatting:trustFolder'
      ])

      const invoke = async <T>(channel: string, payload?: unknown): Promise<T> =>
        await handlers.get(channel)!(payload) as T

      const state0 = await invoke<{ customProfiles: unknown[] }>('formatting:listState')
      expect(state0.customProfiles).toEqual([])

      const rawProfile = { id: 'ipc-prof', name: 'IPC Profile', baseVersion: 1, extends: 'varia-calm', overrides: { indentSize: 2 } }
      const saved = await invoke<{ customProfiles: { id: string }[] }>('formatting:saveProfile', rawProfile)
      expect(saved.customProfiles.some(p => p.id === 'ipc-prof')).toBe(true)

      const scoped = await invoke<{ defaults: { dialect: { tsql: string | null } } }>('formatting:setScopedDefault', {
        scope: 'dialect', dialect: 'tsql', profileId: 'ipc-prof'
      })
      expect(scoped.defaults.dialect.tsql).toBe('ipc-prof')

      // Schema validation rejections through the real IPC closures
      await expect(invoke('formatting:resolveFolderConfig', { fileId: 'not-a-uuid' })).rejects.toThrow()
      await expect(invoke('formatting:trustFolder', { fileId })).rejects.toThrow()
      await expect(invoke('formatting:trustFolder', { fileId, expectedConfigDir: '   ' })).rejects.toThrow()
      await expect(invoke('formatting:revokeFolderTrust', { canonicalRoot: '' })).rejects.toThrow()
      await expect(invoke('formatting:exportProfile', { id: 'bad id with spaces' })).rejects.toThrow()

      // Resolve + expectedConfigDir binding verification through real IPC closures
      expect(await invoke<unknown>('formatting:resolveFolderConfig', undefined)).toBeNull()
      const resolved = await invoke<{ found: boolean; trusted: boolean; ignoredReason?: string; configDir?: string }>('formatting:resolveFolderConfig', { fileId })
      expect(resolved.found).toBe(true)
      expect(resolved.ignoredReason).toBe('untrusted')

      const wrongDir = await invoke<{ trusted: boolean; error?: string }>('formatting:trustFolder', {
        fileId,
        expectedConfigDir: join(sandbox.dir, 'other-dir')
      })
      expect(wrongDir.trusted).toBe(false)

      const trusted = await invoke<{ trusted: boolean; profileId?: string }>('formatting:trustFolder', {
        fileId,
        expectedConfigDir: resolved.configDir!
      })
      expect(trusted.trusted).toBe(true)
      expect(trusted.profileId).toBe('river')

      const listedTrust = await invoke<{ canonicalRoot: string }[]>('formatting:listTrustedFolders')
      expect(listedTrust).toHaveLength(1)

      const revoked = await invoke<{ revoked: boolean }>('formatting:revokeFolderTrust', { canonicalRoot: listedTrust[0]!.canonicalRoot })
      expect(revoked).toEqual({ revoked: true })

      // Export cancel + default `.varia-profile.json` path + export write + import cancel + import read
      saveDialogNext = { canceled: true }
      expect(await invoke<boolean>('formatting:exportProfile', rawProfile)).toBe(false)
      expect(saveDialogCalls[0]?.defaultPath).toBe(join(sandbox.dir, 'ipc-prof.varia-profile.json'))

      saveDialogNext = { canceled: false, filePath: exportTarget }
      expect(await invoke<boolean>('formatting:exportProfile', rawProfile)).toBe(true)

      openDialogNext = { canceled: true, filePaths: [] }
      expect(await invoke<unknown>('formatting:importProfile')).toBeNull()

      openDialogNext = { canceled: false, filePaths: [exportTarget] }
      const imported = await invoke<{ id: string; name: string }>('formatting:importProfile')
      expect(imported.id).toBe('ipc-prof')
      expect(imported.name).toBe('IPC Profile')

      const afterDelete = await invoke<{ customProfiles: unknown[]; defaults: { dialect: { tsql: string | null } } }>('formatting:deleteProfile', { profileId: 'ipc-prof' })
      expect(afterDelete.customProfiles).toEqual([])
      expect(afterDelete.defaults.dialect.tsql).toBeNull()
    } finally {
      await sandbox.cleanup()
    }
  })

  it('invalidates folder config cache when a closer .varia-format.json appears or a directory symlink/junction is repointed', async () => {
    const sandbox = await createProjectSandbox('cache-hardening')
    try {
      const trustFile = join(sandbox.dir, 'trust.json')
      const trust = new SqlFormatTrustStore(trustFile, sandbox.deps)

      // 1. Closer .varia-format.json appearing in a walked subdir after cache warm must invalidate the cache.
      const outer = join(sandbox.dir, 'outer')
      const inner = join(outer, 'inner')
      await mkdir(inner, { recursive: true })
      const sqlPath = join(inner, 'query.sql')
      await writeFile(sqlPath, 'SELECT 1;\n', 'utf8')
      await writeFile(join(outer, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'river' }), 'utf8')
      await trust.trust(outer)

      const warm = await loadVariaFormatConfigForScriptPath(sqlPath, trust, sandbox.deps)
      expect(warm.trusted).toBe(true)
      expect(warm.profileId).toBe('river')
      expect(warm.isAncestorDir).toBe(true)

      // Drop a closer untrusted config into `inner` — next call MUST detect it immediately (not return cached `river`!).
      await writeFile(join(inner, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'compact' }), 'utf8')
      const afterCloser = await loadVariaFormatConfigForScriptPath(sqlPath, trust, sandbox.deps)
      expect(afterCloser.found).toBe(true)
      expect(afterCloser.trusted).toBe(false)
      expect(afterCloser.ignoredReason).toBe('untrusted')
      expect(afterCloser.isAncestorDir).toBeUndefined()

      // 2. Repointed directory link (junction on Windows, dir symlink on POSIX) never serves stale cached trust!
      const repoTrusted = join(sandbox.dir, 'repo-trusted')
      const repoUntrusted = join(sandbox.dir, 'repo-untrusted')
      await mkdir(repoTrusted, { recursive: true })
      await mkdir(repoUntrusted, { recursive: true })
      await writeFile(join(repoTrusted, 'script.sql'), 'SELECT 1;\n', 'utf8')
      await writeFile(join(repoUntrusted, 'script.sql'), 'SELECT 1;\n', 'utf8')
      await writeFile(join(repoTrusted, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'river' }), 'utf8')
      await writeFile(join(repoUntrusted, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'compact' }), 'utf8')
      await trust.trust(repoTrusted)

      const linkDir = join(sandbox.dir, 'active-link')
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      await symlink(repoTrusted, linkDir, linkType)
      const linkedSql = join(linkDir, 'script.sql')

      const viaTrustedLink = await loadVariaFormatConfigForScriptPath(linkedSql, trust, sandbox.deps)
      expect(viaTrustedLink.trusted).toBe(true)
      expect(viaTrustedLink.profileId).toBe('river')

      // Repoint the exact same raw path `linkDir` to `repoUntrusted`
      await rm(linkDir, { recursive: true, force: true })
      await symlink(repoUntrusted, linkDir, linkType)

      const viaUntrustedLink = await loadVariaFormatConfigForScriptPath(linkedSql, trust, sandbox.deps)
      expect(viaUntrustedLink.found).toBe(true)
      expect(viaUntrustedLink.trusted).toBe(false)
      expect(viaUntrustedLink.ignoredReason).toBe('untrusted')
    } finally {
      await sandbox.cleanup()
    }
  })

  it('truncates folder profile names without splitting UTF-16 surrogate pairs, preserves isAncestorDir on trusted errors, and makes trustFolder idempotent', async () => {
    // 1. Surrogate pair (🚀 = \uD83D\uDE80) straddling index 53..54 (maxInner - 1 = 54)
    const folderWithBoundaryEmoji = 'a'.repeat(53) + '🚀' + 'tail'
    const formattedName = formatFolderProfileName(folderWithBoundaryEmoji)
    expect(formattedName.length).toBeLessThanOrEqual(formatProfileLimits.maxProfileNameLength)
    expect(formattedName.startsWith('Folder (')).toBe(true)
    expect(formattedName.endsWith('…)')).toBe(true)
    // Must not contain any unpaired high or low surrogate!
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(formattedName)).toBe(false)
    expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(formattedName)).toBe(false)
    expect(formattedName).toBe(`Folder (${'a'.repeat(53)}…)`)

    // 2. Preserves isAncestorDir on trusted-but-invalid ancestor config + idempotent trustFolder on already-trusted folder
    const sandbox = await createProjectSandbox('ancestor-idempotent')
    try {
      const trustFile = join(sandbox.dir, 'trust.json')
      const trust = new SqlFormatTrustStore(trustFile, sandbox.deps)
      const parent = join(sandbox.dir, 'parent')
      const child = join(parent, 'child')
      await mkdir(child, { recursive: true })
      const sqlPath = join(child, 'q.sql')
      await writeFile(sqlPath, 'SELECT 1;\n', 'utf8')
      await writeFile(join(parent, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'river' }), 'utf8')

      const fileId = '66666666-6666-4666-8666-666666666666'
      const files: SessionFileResolver = { sessionFile: id => id === fileId ? { path: sqlPath } : undefined }

      const before = await resolveFolderFormatConfigForFileId(fileId, files, trust, sandbox.deps)
      expect(before?.ignoredReason).toBe('untrusted')
      expect(before?.isAncestorDir).toBe(true)

      const firstTrust = await trustFolderFormatConfigForFileId(fileId, before!.configDir!, files, trust, sandbox.deps)
      expect(firstTrust?.trusted).toBe(true)
      expect(firstTrust?.profileId).toBe('river')
      expect(firstTrust?.isAncestorDir).toBe(true)

      // Calling trustFolder again on an already-trusted valid folder is idempotent (returns trusted: true, no error)
      const secondTrust = await trustFolderFormatConfigForFileId(fileId, before!.configDir!, files, trust, sandbox.deps)
      expect(secondTrust?.trusted).toBe(true)
      expect(secondTrust?.profileId).toBe('river')
      expect(secondTrust?.error).toBeUndefined()
      expect(secondTrust?.ignoredReason).toBeUndefined()

      // Break the trusted ancestor config -> isAncestorDir MUST still be preserved on the error return!
      await writeFile(join(parent, VARIA_FORMAT_CONFIG_FILENAME), '{ broken json', 'utf8')
      const broken = await resolveFolderFormatConfigForFileId(fileId, files, trust, sandbox.deps)
      expect(broken?.found).toBe(true)
      expect(broken?.trusted).toBe(true)
      expect(broken?.ignoredReason).toBe('invalid')
      expect(broken?.isAncestorDir).toBe(true)
    } finally {
      await sandbox.cleanup()
    }
  })

  it('resolves formatting:resolveFolderConfig and formatting:trustFolder against the current SqlFileStore after reload/recreate (UI-521)', async () => {
    const sandbox = await createProjectSandbox('reload-file-store')
    try {
      const profilesFile = join(sandbox.dir, 'profiles.json')
      const trustFile = join(sandbox.dir, 'trust.json')
      const store = new SqlFormattingProfileStore(profilesFile)
      const trust = new SqlFormatTrustStore(trustFile, sandbox.deps)

      const repo1 = join(sandbox.dir, 'repo-before-reload')
      const repo2 = join(sandbox.dir, 'repo-after-reload')
      await mkdir(repo1, { recursive: true })
      await mkdir(repo2, { recursive: true })
      const sql1 = join(repo1, 'first.sql')
      const sql2 = join(repo2, 'second.sql')
      await writeFile(sql1, 'SELECT 1;\n', 'utf8')
      await writeFile(sql2, 'SELECT 2;\n', 'utf8')
      await writeFile(join(repo1, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'compact' }), 'utf8')
      await writeFile(join(repo2, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'river' }), 'utf8')

      const fileId1 = '77777777-7777-4777-8777-777777777771'
      const fileId2 = '77777777-7777-4777-8777-777777777772'

      // Simulate `let files = new SqlFileStore(...)` in src/main/index.ts before and after resetRendererState().
      let liveFiles: SessionFileResolver = {
        sessionFile: id => (id === fileId1 ? { path: sql1 } : undefined)
      }

      const handlers = new Map<string, (value: unknown) => unknown | Promise<unknown>>()
      registerFormattingIpc(
        (channel, fn) => { handlers.set(channel, fn) },
        {
          formattingProfiles: store,
          formattingTrust: trust,
          getFiles: () => liveFiles,
          smokeProfile: null,
          folderDeps: sandbox.deps,
          documentsDir: () => sandbox.dir,
          showSaveDialog: async () => ({ canceled: true }),
          showOpenDialog: async () => ({ canceled: true, filePaths: [] })
        }
      )

      const invoke = async <T>(channel: string, payload?: unknown): Promise<T> =>
        await handlers.get(channel)!(payload) as T

      const beforeReload = await invoke<{ found: boolean; trusted: boolean; ignoredReason?: string; configDir?: string }>('formatting:resolveFolderConfig', { fileId: fileId1 })
      expect(beforeReload.found).toBe(true)
      expect(beforeReload.ignoredReason).toBe('untrusted')

      // Simulate renderer reload / crash recovery / macOS window reopen replacing `files = new SqlFileStore(...)`.
      liveFiles = {
        sessionFile: id => (id === fileId2 ? { path: sql2 } : undefined)
      }

      // Old fileId from the dead store must no longer resolve.
      expect(await invoke<unknown>('formatting:resolveFolderConfig', { fileId: fileId1 })).toBeNull()

      // New fileId registered in the live store must resolve and trust cleanly.
      const afterReload = await invoke<{ found: boolean; trusted: boolean; ignoredReason?: string; configDir?: string }>('formatting:resolveFolderConfig', { fileId: fileId2 })
      expect(afterReload.found).toBe(true)
      expect(afterReload.ignoredReason).toBe('untrusted')

      const trustedAfterReload = await invoke<{ trusted: boolean; profileId?: string }>('formatting:trustFolder', {
        fileId: fileId2,
        expectedConfigDir: afterReload.configDir!
      })
      expect(trustedAfterReload.trusted).toBe(true)
      expect(trustedAfterReload.profileId).toBe('river')

      const resolvedTrusted = await invoke<{ found: boolean; trusted: boolean; profileId?: string }>('formatting:resolveFolderConfig', { fileId: fileId2 })
      expect(resolvedTrusted.found).toBe(true)
      expect(resolvedTrusted.trusted).toBe(true)
      expect(resolvedTrusted.profileId).toBe('river')

      // Verify src/main/index.ts wires getFiles: () => files instead of capturing files by value.
      const { readFile } = await import('node:fs/promises')
      const mainSrc = await readFile(join(process.cwd(), 'src/main/index.ts'), 'utf8')
      expect(mainSrc).toMatch(/registerFormattingIpc\(handle,\s*\{[\s\S]*?getFiles:\s*\(\)\s*=>\s*files\b/)
    } finally {
      await sandbox.cleanup()
    }
  })
})

