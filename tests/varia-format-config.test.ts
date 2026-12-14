import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  BEHAVIOR_OPTION_KEYS,
  VARIA_FORMAT_CONFIG_FILENAME,
  VARIA_FORMAT_CONFIG_MAX_BYTES,
  VARIA_FORMAT_CONFIG_MAX_WALK_LEVELS,
  resolveScopedProfile
} from '../src/shared/formatting'
import { SqlFormatTrustStore } from '../src/main/sql-format-trust'
import { SqlFormattingProfileStore } from '../src/main/sql-formatting-profiles'
import {
  checkJsonComplexity,
  loadVariaFormatConfigForScriptPath,
  resolveFolderFormatConfigForFileId,
  trustFolderFormatConfigForFileId,
  type SessionFileResolver
} from '../src/main/varia-format-config'

/** Creates a local scratch directory inside the worktree (outside `os.tmpdir()`) so real FS tests aren't rejected by the tmpdir guard. */
async function createProjectSandbox(name: string): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const root = resolve('scratch', 'test-format-trust')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, `${name}-`))
  return {
    dir,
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

      const trust = new SqlFormatTrustStore(trustFile)
      expect(await trust.isTrusted(repoDir)).toBe(false)

      const res = await loadVariaFormatConfigForScriptPath(sqlPath, trust)
      expect(res.found).toBe(true)
      expect(res.trusted).toBe(false)
      expect(res.ignoredReason).toBe('untrusted')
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

  it('loads trusted .varia-format.json via SqlFileStore.sessionFile(fileId) and returns null cleanly for unsaved tabs', async () => {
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
      const trust = new SqlFormatTrustStore(trustFile)

      // Unsaved tab (undefined or unknown fileId) returns null cleanly without throwing.
      expect(await resolveFolderFormatConfigForFileId(undefined, files, trust)).toBeNull()
      expect(await resolveFolderFormatConfigForFileId('22222222-2222-4222-8222-222222222222', files, trust)).toBeNull()

      // Before trust grant
      const before = await resolveFolderFormatConfigForFileId(fileId, files, trust)
      expect(before?.found).toBe(true)
      expect(before?.trusted).toBe(false)

      // Grant trust via fileId (never accepting raw paths from renderer)
      const after = await trustFolderFormatConfigForFileId(fileId, files, trust)
      expect(after?.found).toBe(true)
      expect(after?.trusted).toBe(true)
      expect(after?.inlineConfig?.name).toBe('Analytics Repo')
      expect(after?.inlineConfig?.overrides.indentSize).toBe(2)
      expect(after?.inlineConfig?.overrides.commaPos).toBe('leading')

      // Revoke removes trust
      const list = await trust.list()
      expect(list).toHaveLength(1)
      expect(await trust.revoke(list[0].canonicalRoot)).toBe(true)
      expect(await trust.isTrusted(repoDir)).toBe(false)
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

      const trust = new SqlFormatTrustStore(trustFile)
      await trust.trust(repoDir)

      for (const key of BEHAVIOR_OPTION_KEYS) {
        await writeFile(join(repoDir, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({
          extends: 'varia-calm',
          [key]: key === 'parseFailurePolicy' ? 'abort' : key === 'lineEndings' ? 'lf' : true
        }), 'utf8')
        const res = await loadVariaFormatConfigForScriptPath(sqlPath, trust)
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
      const nested = await loadVariaFormatConfigForScriptPath(sqlPath, trust)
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
      const trust = new SqlFormatTrustStore(trustFile)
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
        const res = await loadVariaFormatConfigForScriptPath(sqlPath, trust)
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
      // Trusting a directory inside os.tmpdir() must throw
      await expect(trust.trust(tmpSub)).rejects.toThrow(/Temporary and world-writable/i)

      // Loading from os.tmpdir() must refuse
      const res = await loadVariaFormatConfigForScriptPath(sqlPath, { isTrusted: async () => true })
      expect(res.found).toBe(false)
      expect(res.ignoredReason).toBe('unsafePath')

      // Simulated POSIX sticky world-writable directory (/tmp, mode 0o1777)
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
    } finally {
      await rm(tmpSub, { recursive: true, force: true })
    }
  })

  it('caps upward walk at 16 levels and stops at .git boundaries', async () => {
    const sandbox = await createProjectSandbox('walk-bounds')
    try {
      const trustFile = join(sandbox.dir, 'trust.json')
      const trust = new SqlFormatTrustStore(trustFile)

      // 1. Stop at .git boundary: config ABOVE .git must NOT be loaded.
      const outer = join(sandbox.dir, 'outer')
      const repo = join(outer, 'repo')
      const nested = join(repo, 'src', 'sql')
      await mkdir(join(repo, '.git'), { recursive: true })
      await mkdir(nested, { recursive: true })
      await writeFile(join(outer, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'river' }), 'utf8')
      await trust.trust(outer)
      const gitStopRes = await loadVariaFormatConfigForScriptPath(join(nested, 'a.sql'), trust)
      expect(gitStopRes.found).toBe(false)

      // 2. 16-level walk cap: config 18 levels above script must NOT be reached.
      const deepRoot = join(sandbox.dir, 'deep')
      let cursor = deepRoot
      for (let i = 0; i < VARIA_FORMAT_CONFIG_MAX_WALK_LEVELS + 2; i++) {
        cursor = join(cursor, `d${i}`)
      }
      await mkdir(cursor, { recursive: true })
      await writeFile(join(deepRoot, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'compact' }), 'utf8')
      await trust.trust(deepRoot)
      const deepRes = await loadVariaFormatConfigForScriptPath(join(cursor, 'leaf.sql'), trust)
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

      const trust = new SqlFormatTrustStore(trustFile)
      await trust.trust(repoDir)

      // Over 64 KiB file
      await writeFile(join(repoDir, VARIA_FORMAT_CONFIG_FILENAME), '{"name":"' + 'a'.repeat(VARIA_FORMAT_CONFIG_MAX_BYTES + 100) + '"}', 'utf8')
      const bigRes = await loadVariaFormatConfigForScriptPath(sqlPath, trust)
      expect(bigRes.ignoredReason).toBe('tooLarge')

      // JSON depth / key limit check
      let nested: Record<string, unknown> = { a: 1 }
      for (let i = 0; i < 12; i++) nested = { wrap: nested }
      expect(checkJsonComplexity(nested).ok).toBe(false)

      const wide: Record<string, number> = {}
      for (let i = 0; i < 300; i++) wide[`k${i}`] = i
      expect(checkJsonComplexity(wide).ok).toBe(false)

      // TOCTOU swap: readRegularFile returning undefined (dev/ino mismatch) fails closed
      await writeFile(join(repoDir, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'river' }), 'utf8')
      const toctouRes = await loadVariaFormatConfigForScriptPath(sqlPath, trust, {
        readRegularFile: async () => undefined
      })
      expect(toctouRes.ignoredReason).toBe('unsafePath')
      expect(toctouRes.error).toContain('TOCTOU')

      // Smoke profilePathsRefused disables both trust store and config loading
      const smokeTrust = new SqlFormatTrustStore(trustFile, { smokeProfile: '/tmp/smoke-profile' })
      expect(await smokeTrust.isTrusted(repoDir)).toBe(false)
      await expect(smokeTrust.trust(repoDir)).rejects.toThrow(/smoke/i)
      const smokeRes = await loadVariaFormatConfigForScriptPath(sqlPath, trust, { smokeProfile: '/tmp/smoke-profile' })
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

      const trust = new SqlFormatTrustStore(trustFile)
      await trust.trust(repoDir)

      // Use real symlink if permitted by OS, otherwise simulate via lstatBigInt
      let createdRealSymlink = false
      try {
        await symlink(outside, join(repoDir, VARIA_FORMAT_CONFIG_FILENAME))
        createdRealSymlink = true
      } catch {
        // Windows without Developer Mode may disallow unprivileged file symlinks.
      }

      const res = createdRealSymlink
        ? await loadVariaFormatConfigForScriptPath(sqlPath, trust)
        : await loadVariaFormatConfigForScriptPath(sqlPath, trust, {
            lstatBigInt: async () => ({
              dev: 1n,
              ino: 2n,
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

      // 1. Smoke mode refuses BEFORE calling canonicalization / realpath
      const realpathSpy = vi.fn(async (p: string) => p)
      const smokeTrust = new SqlFormatTrustStore(trustFile, {
        smokeProfile: '/tmp/smoke-profile',
        realpath: realpathSpy
      })
      await expect(smokeTrust.trust('\\\\attacker\\share\\repo')).rejects.toThrow(/smoke/i)
      expect(realpathSpy).not.toHaveBeenCalled()

      // 2. Unreadable trust store (e.g., store path is a directory -> EISDIR -> unreadable = true) throws in BOTH trust() and revoke()
      const unreadableTrustDir = join(sandbox.dir, 'unreadable-trust.json')
      await mkdir(unreadableTrustDir, { recursive: true })
      const repoDir = join(sandbox.dir, 'repo')
      await mkdir(repoDir, { recursive: true })
      const corruptTrust = new SqlFormatTrustStore(unreadableTrustDir)
      expect(await corruptTrust.list()).toEqual([])
      await expect(corruptTrust.trust(repoDir)).rejects.toThrow(/unreadable|could not be read/i)
      await expect(corruptTrust.revoke(repoDir)).rejects.toThrow(/unreadable|could not be read/i)

      // 3. POSIX world-writable NON-sticky directory (mode 0o040777) must also be rejected!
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

  it('SqlFormattingProfileStore exportProfileToFile & importProfileFromFile enforce regular-file, symlink, and smoke guards (M1)', async () => {
    const sandbox = await createProjectSandbox('profile-io')
    try {
      const storePath = join(sandbox.dir, 'sql-formatting-profiles.json')
      const store = new SqlFormattingProfileStore(storePath)
      const exportPath = join(sandbox.dir, 'team-profile.json')

      const sampleProfile = {
        id: 'team-custom',
        name: 'Team Custom',
        baseVersion: 1,
        extends: 'varia-calm',
        overrides: { indentSize: 2 }
      }

      // Export writes valid JSON and import reads it back
      await store.exportProfileToFile(exportPath, sampleProfile)
      const imported = await store.importProfileFromFile(exportPath)
      expect(imported.id).toBe('team-custom')
      expect(imported.name).toBe('Team Custom')
      expect(imported.overrides.indentSize).toBe(2)

      // Reject directory path (non-file)
      await expect(store.importProfileFromFile(sandbox.dir)).rejects.toThrow(/regular file|symlink/i)

      // Reject symlink if OS allows creating one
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

      // Smoke mode refuses both export and import
      const smokeStore = new SqlFormattingProfileStore(storePath, { smokeProfile: '/tmp/smoke' })
      await expect(smokeStore.exportProfileToFile(exportPath, sampleProfile)).rejects.toThrow(/smoke/i)
      await expect(smokeStore.importProfileFromFile(exportPath)).rejects.toThrow(/smoke/i)
    } finally {
      await sandbox.cleanup()
    }
  })
})
