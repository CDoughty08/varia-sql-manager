import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  canonicalizeWorkspaceRoot,
  canonicalPathHash,
  normalizeProjectKey,
  resolveContainedPath,
  SsisPathViolationError,
  SsisWorkspaceRegistry,
  validatePathSegment,
  validateRawPathSyntax
} from '../src/main/ssis-workspace-registry'

const tempDirs: string[] = []
function makeTempDir(prefix = 'varia-ssis-reg-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('SSIS workspace path guard & opaque handle registry', () => {
  it('refuses path traversal, UNC shares, NT device paths, ADS streams, reserved Windows device names, NUL bytes, and .git', () => {
    const forbiddenRaw = [
      '',
      '   ',
      'a\u0000b.dtsx',
      '\\\\server\\share\\etl.sln',
      '//server/share/etl.sln',
      '\\\\?\\C:\\temp\\etl.sln',
      '\\\\.\\C:\\temp\\etl.sln',
      'C:\\repo\\pkg.dtsx:secretstream',
      'pkg.dtsx:Zone.Identifier'
    ]
    for (const candidate of forbiddenRaw) {
      expect(() => validateRawPathSyntax(candidate, false, 'win32'), candidate).toThrow(SsisPathViolationError)
    }
    const forbiddenSegments = [
      '..',
      '.git',
      'CON',
      'NUL.dtsx',
      'COM1.dtproj',
      'LPT9.sln',
      'AUX',
      'PRN.conmgr',
      'trailing-dot.',
      'trailing-space '
    ]
    for (const seg of forbiddenSegments) {
      expect(() => validatePathSegment(seg), seg).toThrow(SsisPathViolationError)
    }
    for (const rootTraversal of ['../outside.dtproj', 'sub/../../outside.dtproj', 'sub\\..\\.git\\config']) {
      expect(() => validateRawPathSyntax(rootTraversal, true, 'win32'), rootTraversal).toThrow(SsisPathViolationError)
    }
    expect(() => validateRawPathSyntax('C:\\repo\\Project\\Package.dtsx', true, 'win32')).not.toThrow()
    expect(() => validatePathSegment('Package.dtsx')).not.toThrow()
  })

  it('enforces realpath containment and refuses symlink escapes and dangling symlinks', async () => {
    const base = makeTempDir()
    const root = join(base, 'workspace')
    const outside = join(base, 'outside')
    mkdirSync(join(root, 'ProjectA'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(root, 'ProjectA', 'Load.dtsx'), '<DTS:Executable/>')
    writeFileSync(join(outside, 'secret.dtsx'), '<DTS:Executable/>')

    const canonicalRoot = await canonicalizeWorkspaceRoot(root)
    const contained = await resolveContainedPath(canonicalRoot, join('ProjectA', 'Load.dtsx'))
    expect(contained).toBe(realpathSync.native(join(root, 'ProjectA', 'Load.dtsx')))

    // Traversal escape
    await expect(resolveContainedPath(canonicalRoot, join('..', 'outside', 'secret.dtsx'))).rejects.toThrow(SsisPathViolationError)
    // .git inside workspace
    mkdirSync(join(root, '.git'), { recursive: true })
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await expect(resolveContainedPath(canonicalRoot, join('.git', 'HEAD'))).rejects.toThrow(SsisPathViolationError)

    // Symlink escape & dangling symlink (use mocked realpath/lstat if OS lacks symlink privilege)
    const linkPath = join(root, 'escape.dtsx')
    let createdRealSymlink = false
    try {
      symlinkSync(join(outside, 'secret.dtsx'), linkPath)
      createdRealSymlink = true
    } catch {
      // Unprivileged Windows without Developer Mode: verify with injected realpath/lstat deps.
    }
    if (createdRealSymlink) {
      await expect(resolveContainedPath(canonicalRoot, 'escape.dtsx')).rejects.toThrow(SsisPathViolationError)
    } else {
      const outsideCanonical = realpathSync.native(join(outside, 'secret.dtsx'))
      await expect(resolveContainedPath(canonicalRoot, 'escape.dtsx', {
        realpath: async p => p.endsWith('escape.dtsx') ? outsideCanonical : realpathSync.native(p),
        lstat: async () => ({ isSymbolicLink: () => true, isDirectory: () => false, isFile: () => true })
      })).rejects.toThrow(SsisPathViolationError)
    }

    // Dangling symlink (injected)
    await expect(resolveContainedPath(canonicalRoot, 'dangling.dtsx', {
      lstat: async p => {
        if (p.endsWith('dangling.dtsx')) return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false }
        return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false }
      },
      realpath: async p => {
        if (p.endsWith('dangling.dtsx')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return realpathSync.native(p)
      }
    })).rejects.toThrow(SsisPathViolationError)
  })

  it('registers opaque handles from OS dialogs, refuses recent entries in smokeProfile, and gates external sibling .dtproj behind explicit authorization', async () => {
    const base = makeTempDir()
    const solDir = join(base, 'SolutionRoot')
    const extDir = join(base, 'SharedSibling')
    mkdirSync(join(solDir, 'InsideProj'), { recursive: true })
    mkdirSync(extDir, { recursive: true })
    const slnPath = join(solDir, 'Suite.sln')
    const insideProj = join(solDir, 'InsideProj', 'InsideProj.dtproj')
    const extProj = join(extDir, 'Shared.dtproj')
    writeFileSync(slnPath, '')
    writeFileSync(insideProj, '<Project/>')
    writeFileSync(extProj, '<Project/>')

    // Smoke profile refuses recent entries.
    const smokeReg = new SsisWorkspaceRegistry({ smokeProfile: 'packaged' })
    await expect(smokeReg.registerFromRecent('solution', slnPath)).rejects.toThrow(SsisPathViolationError)

    const reg = new SsisWorkspaceRegistry()
    const solHandle = await reg.registerFromDialog('solution', slnPath)
    expect(solHandle.id).toMatch(/^[0-9a-f-]{36}$/i)
    expect(solHandle.kind).toBe('solution')
    expect(reg.get(solHandle.id)?.canonicalPath).toBe(realpathSync.native(slnPath))

    // Contained project registers without prompting.
    const promptFn = vi.fn(async () => false)
    const insideHandle = await reg.registerSolutionProject(
      solHandle.id,
      'InsideProj',
      join('InsideProj', 'InsideProj.dtproj'),
      '{11111111-1111-1111-1111-111111111111}',
      promptFn
    )
    expect(insideHandle).not.toBeNull()
    expect(insideHandle!.isExternal).toBe(false)
    expect(insideHandle!.projectKey).toBe('11111111-1111-1111-1111-111111111111')
    expect(promptFn).not.toHaveBeenCalled()

    // External sibling .dtproj prompts; denial returns null and does not register.
    const denied = await reg.registerSolutionProject(
      solHandle.id,
      'Shared',
      join('..', 'SharedSibling', 'Shared.dtproj'),
      '{22222222-2222-2222-2222-222222222222}',
      promptFn
    )
    expect(promptFn).toHaveBeenCalledOnce()
    expect(denied).toBeNull()

    // Explicit acceptance grants a separate canonical root with isExternal = true.
    const approved = await reg.registerSolutionProject(
      solHandle.id,
      'Shared',
      join('..', 'SharedSibling', 'Shared.dtproj'),
      '{22222222-2222-2222-2222-222222222222}',
      async () => true
    )
    expect(approved).not.toBeNull()
    expect(approved!.isExternal).toBe(true)
    expect(approved!.canonicalRoot).toBe(realpathSync.native(extDir))
    expect(approved!.canonicalRoot).not.toBe(solHandle.canonicalRoot)

    // Standalone key derivation when no GUID is provided.
    const standaloneKey = normalizeProjectKey(undefined, realpathSync.native(insideProj))
    expect(standaloneKey).toBe(`standalone:${canonicalPathHash(realpathSync.native(insideProj))}`)
  })

  it('allows benign ancestor segments above canonicalRoot while refusing them inside canonicalRoot', async () => {
    const dir = makeTempDir()
    const workspaceRoot = join(dir, '.git', 'workspace')
    mkdirSync(workspaceRoot, { recursive: true })
    const dtproj = join(workspaceRoot, 'Valid.dtproj')
    writeFileSync(dtproj, '<Project />', 'utf8')

    // Ancestor `.git` above canonicalRoot is permitted (matches SsisPathGuard.cs).
    const resolved = await resolveContainedPath(workspaceRoot, 'Valid.dtproj')
    expect(resolved).toBe(realpathSync.native(dtproj))

    // Segment `.git` or Windows reserved name INSIDE canonicalRoot is still refused.
    await expect(resolveContainedPath(workspaceRoot, '.git/config')).rejects.toThrow(SsisPathViolationError)
    await expect(resolveContainedPath(workspaceRoot, 'AUX/bad.dtsx')).rejects.toThrow(SsisPathViolationError)
  })

  it('refuses external .dtproj directories and symlinks to UNC shares before realpath', async () => {
    const dir = makeTempDir()
    const solDir = join(dir, 'Sol')
    const extDir = join(dir, 'External')
    mkdirSync(solDir, { recursive: true })
    mkdirSync(join(extDir, 'Folder.dtproj'), { recursive: true })
    const slnPath = join(solDir, 'App.sln')
    writeFileSync(slnPath, 'Microsoft Visual Studio Solution File', 'utf8')

    // 1. Directory named Folder.dtproj is rejected as non-regular file.
    const reg = new SsisWorkspaceRegistry()
    const solHandle = await reg.registerFromDialog('solution', slnPath)
    await expect(
      reg.registerSolutionProject(solHandle.id, 'DirProj', join('..', 'External', 'Folder.dtproj'), '', async () => true)
    ).rejects.toThrow(/regular file/i)

    // 2. External symlink targeting a UNC share is rejected BEFORE realpath is invoked.
    const realpathCalls: string[] = []
    const symlinkPath = join(extDir, 'SmbLink.dtproj')
    const guarded = new SsisWorkspaceRegistry({
      platform: 'win32',
      lstat: async p => {
        if (p.toLowerCase() === symlinkPath.toLowerCase()) {
          return { isSymbolicLink: () => true, isDirectory: () => false }
        }
        return { isSymbolicLink: () => false, isDirectory: () => true }
      },
      readlink: async p => {
        if (p.toLowerCase() === symlinkPath.toLowerCase()) return '\\\\attacker\\share\\evil.dtproj'
        return p
      },
      realpath: async p => {
        realpathCalls.push(p)
        return p
      },
      stat: async p => ({
        isDirectory: () => !p.endsWith('.sln') && !p.endsWith('.dtproj'),
        isFile: () => p.endsWith('.sln') || p.endsWith('.dtproj')
      })
    })
    const sol2 = await guarded.registerFromDialog('solution', slnPath)
    realpathCalls.length = 0
    await expect(
      guarded.registerSolutionProject(sol2.id, 'SmbProj', join('..', 'External', 'SmbLink.dtproj'), '', async () => true)
    ).rejects.toThrow(SsisPathViolationError)
    expect(realpathCalls).toEqual([])
  })

  it('canonicalizes Windows 8.3 short paths and mixed separators consistently with native realpath', async () => {
    const shortRoot = 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\varia-ws'
    const longRoot = 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\varia-ws'
    const shortCandidate = `${shortRoot}\\ProjectA\\Load.dtsx`
    const longCandidate = `${longRoot}\\ProjectA\\Load.dtsx`
    const expandShort = (p: string): string => p.replace(/RUNNER~1/gi, 'runneradmin').replace(/[\\/]+/g, '\\')

    const deps = {
      platform: 'win32' as const,
      realpath: async (p: string) => expandShort(p),
      lstat: async (p: string) => ({ isSymbolicLink: () => false, isDirectory: () => !p.endsWith('.dtsx') }),
      stat: async (p: string) => ({ isDirectory: () => !p.endsWith('.dtsx'), isFile: () => p.endsWith('.dtsx') })
    }

    const canonicalRoot = await canonicalizeWorkspaceRoot(shortRoot, deps)
    expect(canonicalRoot).toBe(longRoot)

    const resolvedFromShort = await resolveContainedPath(shortRoot, shortCandidate, deps)
    const resolvedFromLong = await resolveContainedPath(longRoot, longCandidate, deps)
    const resolvedFromForwardSlashes = await resolveContainedPath(shortRoot, 'C:/Users/RUNNER~1/AppData/Local/Temp/varia-ws/ProjectA/Load.dtsx', deps)
    expect(resolvedFromShort).toBe(longCandidate)
    expect(resolvedFromLong).toBe(longCandidate)
    expect(resolvedFromForwardSlashes).toBe(longCandidate)
    expect(canonicalPathHash(resolvedFromShort, 'win32')).toBe(canonicalPathHash(longCandidate.replace(/\\/g, '/'), 'win32'))
  })
})
