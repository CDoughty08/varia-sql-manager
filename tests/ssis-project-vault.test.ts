import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { lockedCipher, testCipher, type SecretCipher } from '../src/main/secret-cipher'
import { SsisProjectVault, ssisProjectVaultMessages } from '../src/main/ssis-project-vault'
import { SsisRecentStore } from '../src/main/ssis-recent'
import { SsisStudioSessionService } from '../src/main/ssis-studio/session'
import { SsisWorkspaceRegistry } from '../src/main/ssis-workspace-registry'
import { SsisWorkspaceTrustStore } from '../src/main/ssis-workspace-trust'

const tempDirs: string[] = []
function makeTempDir(prefix = 'varia-ssis-vault-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('SsisProjectVault', () => {
  it('stores encrypted passwords via SecretCipher with zero plaintext on disk and metadata-only list()', async () => {
    const dir = makeTempDir()
    const file = join(dir, 'ssis-project-passwords.json')
    const cipher = testCipher()
    const vault = new SsisProjectVault(file, cipher, { platform: 'win32' })

    const secret = 'SuperSecret!SsisPass#2026'
    const identity = {
      canonicalProjectPath: 'C:\\Work\\Suite\\Finance\\Finance.dtproj',
      projectKey: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE',
      projectName: 'Finance'
    }
    const entryId = await vault.set(identity, secret)
    expect(entryId).toMatch(/^[0-9a-f-]{36}$/i)

    // Plaintext password must NEVER appear on disk.
    const rawDisk = readFileSync(file, 'utf8')
    expect(rawDisk).not.toContain(secret)

    // Metadata-only listing never contains ciphertext or plaintext.
    const listed = await vault.list()
    expect(listed.available).toBe(true)
    expect(listed.entries).toHaveLength(1)
    expect(listed.entries[0]).toMatchObject({
      id: entryId,
      projectName: 'Finance',
      projectKey: identity.projectKey
    })
    expect(JSON.stringify(listed)).not.toContain(secret)
    expect('cipher' in listed.entries[0]).toBe(false)

    // Main-process decrypt recovers exact password.
    expect(await vault.get(identity)).toBe(secret)
  })

  it('rejects tampered ciphertexts and cross-entry swaps via the authenticated SHA-256 inner seal', async () => {
    const dir = makeTempDir()
    const file = join(dir, 'ssis-project-passwords.json')
    const cipher = testCipher()
    const vault = new SsisProjectVault(file, cipher, { platform: 'win32' })

    const projA = {
      canonicalProjectPath: 'C:\\Work\\Suite\\ProjA\\ProjA.dtproj',
      projectKey: '11111111-1111-1111-1111-111111111111',
      projectName: 'ProjA'
    }
    const projB = {
      canonicalProjectPath: 'C:\\Work\\Suite\\ProjB\\ProjB.dtproj',
      projectKey: '22222222-2222-2222-2222-222222222222',
      projectName: 'ProjB'
    }
    await vault.set(projA, 'PasswordA')
    await vault.set(projB, 'PasswordB')

    // Swap projA's ciphertext into projB's slot on disk — inner SHA-256 seal must reject!
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const entryA = parsed.entries.find((e: { projectKey: string }) => e.projectKey === projA.projectKey)
    const entryB = parsed.entries.find((e: { projectKey: string }) => e.projectKey === projB.projectKey)
    entryB.cipher = entryA.cipher
    writeFileSync(file, JSON.stringify(parsed, null, 2), 'utf8')

    await expect(vault.get(projB)).rejects.toThrow(ssisProjectVaultMessages.unreadable)
    // Unmodified projA still decrypts cleanly.
    expect(await vault.get(projA)).toBe('PasswordA')

    // Flipping a character in the ciphertext payload also fails.
    const buf = Buffer.from(entryA.cipher, 'base64')
    buf[buf.length - 1] ^= 0xff
    entryA.cipher = buf.toString('base64')
    writeFileSync(file, JSON.stringify(parsed, null, 2), 'utf8')
    await expect(vault.get(projA)).rejects.toThrow(ssisProjectVaultMessages.unreadable)
  })

  it('auto-re-encrypts when SecretCipher.decrypt returns reEncrypt: true', async () => {
    const dir = makeTempDir()
    const file = join(dir, 'ssis-project-passwords.json')
    let version = 1
    const rotatingCipher: SecretCipher = {
      state: async () => ({ available: true }),
      encrypt: async text => Buffer.from(`v${version}:${text}`, 'utf8'),
      decrypt: async data => {
        const raw = data.toString('utf8')
        const idx = raw.indexOf(':')
        const v = raw.slice(0, idx)
        return { text: raw.slice(idx + 1), reEncrypt: v === 'v1' }
      }
    }

    const vault = new SsisProjectVault(file, rotatingCipher, { platform: 'win32' })
    const id = {
      canonicalProjectPath: 'C:\\Work\\Rotate\\Rotate.dtproj',
      projectKey: '33333333-3333-3333-3333-333333333333',
      projectName: 'Rotate'
    }
    await vault.set(id, 'RotateSecret!')
    const beforeCipher = JSON.parse(readFileSync(file, 'utf8')).entries[0].cipher

    version = 2
    expect(await vault.get(id)).toBe('RotateSecret!')
    const afterCipher = JSON.parse(readFileSync(file, 'utf8')).entries[0].cipher
    expect(afterCipher).not.toBe(beforeCipher)
    expect(Buffer.from(afterCipher, 'base64').toString('utf8').startsWith('v2:')).toBe(true)
  })

  it('honors VARIA_TEST_SAFE_STORAGE=none and smokeProfile lockedCipher without losing existing disk entries', async () => {
    const dir = makeTempDir()
    const file = join(dir, 'ssis-project-passwords.json')
    const id = {
      canonicalProjectPath: 'C:\\Work\\Suite\\Locked\\Locked.dtproj',
      projectKey: '44444444-4444-4444-4444-444444444444',
      projectName: 'Locked'
    }

    const active = new SsisProjectVault(file, testCipher(), { platform: 'win32' })
    await active.set(id, 'KeepMeSafe')

    const noneVault = new SsisProjectVault(file, lockedCipher('no-keyring'), { platform: 'win32' })
    expect((await noneVault.list()).available).toBe(false)
    expect((await noneVault.list()).reason).toBe('no-keyring')
    expect(await noneVault.get(id)).toBeUndefined()
    await expect(noneVault.set(id, 'New')).rejects.toThrow(ssisProjectVaultMessages.notSaved)

    const smokeVault = new SsisProjectVault(file, lockedCipher(), { platform: 'win32' })
    expect((await smokeVault.list()).available).toBe(false)
    expect(await smokeVault.get(id)).toBeUndefined()

    // Existing disk entry remained intact while unavailable.
    expect(await active.get(id)).toBe('KeepMeSafe')
  })

  it('quarantines corrupt vault files and scrubs in-memory session passwords on unload/close', async () => {
    const dir = makeTempDir()
    const file = join(dir, 'ssis-project-passwords.json')
    writeFileSync(file, '{"version": 1, "entries": "bad"}', 'utf8')

    const vault = new SsisProjectVault(file, testCipher(), { platform: 'win32' })
    const listed = await vault.list()
    expect(listed.warning).toBe(ssisProjectVaultMessages.invalid)
    expect(listed.entries).toEqual([])
    expect(readdirSync(dir).some(name => name.includes('.invalid-'))).toBe(true)

    vault.rememberSessionPassword('p1', 'Secret1')
    vault.rememberSessionPassword('p2', 'Secret2')
    expect(vault.getSessionPassword('p1')).toBe('Secret1')
    vault.scrubProjectSession('p1')
    expect(vault.hasSessionPassword('p1')).toBe(false)
    expect(vault.hasSessionPassword('p2')).toBe(true)
    vault.scrubAllSessions()
    expect(vault.sessionPasswordEntries()).toEqual([])
  })

  it('auto-unlocks a vaulted project during multi-project openSolution without exposing secrets to the renderer', async () => {
    const dir = makeTempDir()
    const solDir = join(dir, 'DemoSol')
    const projDir = join(solDir, 'FinanceSecure')
    mkdirSync(projDir, { recursive: true })
    const slnPath = join(solDir, 'DemoSol.sln')
    const projPath = join(projDir, 'FinanceSecure.dtproj')
    const projectGuid = '22222222-2222-2222-2222-222222222222'
    writeFileSync(slnPath, 'Microsoft Visual Studio Solution File\r\n', 'utf8')
    writeFileSync(projPath, '<Project />', 'utf8')

    const vault = new SsisProjectVault(join(dir, 'ssis-project-passwords.json'), testCipher())
    const secretPassword = 'AutoUnlockVaultPassword!42'
    await vault.set({
      canonicalProjectPath: realpathSync.native(projPath),
      projectKey: projectGuid,
      projectName: 'FinanceSecure'
    }, secretPassword)

    const registry = new SsisWorkspaceRegistry()
    const trust = new SsisWorkspaceTrustStore(join(dir, 'ssis-workspace-trust.json'))
    const recent = new SsisRecentStore(join(dir, 'ssis-recent.json'))
    await recent.add({ path: realpathSync.native(slnPath), kind: 'sln' })

    const backendCalls: Array<{ method: string; params: unknown }> = []
    const session = new SsisStudioSessionService({
      registry,
      trust,
      vault,
      recent,
      backend: {
        async request(method, params) {
          backendCalls.push({ method, params })
          if (method === 'ssisStudio.openSolution') {
            return {
              solutionSessionId: 'sol-session-1',
              name: 'DemoSol',
              format: 'sln',
              projects: [{ name: 'FinanceSecure', relativePath: 'FinanceSecure\\FinanceSecure.dtproj', projectGuid }]
            } as never
          }
          if (method === 'ssisStudio.openProject') {
            return {
              solutionSessionId: 'sol-session-1',
              projectKey: projectGuid,
              name: 'FinanceSecure',
              deploymentModel: 'Project',
              targetServerVersion: 'SQLServer2022',
              protectionLevel: 'EncryptSensitiveWithPassword',
              requiresPassword: true,
              locked: true,
              hasProjectParams: false,
              projectParamCount: 0,
              sensitiveParamCount: 0,
              packages: [],
              connectionManagers: [],
              externalScripts: [],
              variaLayouts: []
            } as never
          }
          if (method === 'ssisStudio.unlockProject') {
            const req = params as { solutionSessionId: string; password: string }
            expect(req.solutionSessionId).toBe('sol-session-1')
            expect(req.password).toBe(secretPassword)
            return {
              solutionSessionId: 'sol-session-1',
              projectKey: projectGuid,
              name: 'FinanceSecure',
              deploymentModel: 'Project',
              targetServerVersion: 'SQLServer2022',
              protectionLevel: 'EncryptSensitiveWithPassword',
              requiresPassword: true,
              locked: false,
              hasProjectParams: false,
              projectParamCount: 0,
              sensitiveParamCount: 0,
              packages: [{ name: 'PostLedger', relativePath: 'PostLedger.dtsx', entryPoint: true, protectionLevel: 'EncryptSensitiveWithPassword', executableCount: 2, hasLayoutSidecar: false }],
              connectionManagers: [],
              externalScripts: [],
              variaLayouts: []
            } as never
          }
          throw new Error(`Unexpected backend RPC: ${method}`)
        }
      },
      onWorkspaceChanged: vi.fn(),
      authorizeExternalProject: vi.fn(async () => false)
    })

    const recentList = await session.listRecent()
    const snapshot = await session.openRecent(recentList[0]!.id)
    expect(backendCalls.map(c => c.method)).toEqual([
      'ssisStudio.openSolution',
      'ssisStudio.openProject',
      'ssisStudio.unlockProject'
    ])
    expect(snapshot).not.toBeNull()
    expect(snapshot!.projects).toHaveLength(1)
    expect(snapshot!.projects[0]?.state).toBe('loaded')
    expect(snapshot!.projects[0]?.vaultUnlocked).toBe(true)
    expect(JSON.stringify(snapshot)).not.toContain(secretPassword)
  })

  it('clears stale handles on switch, preserves session passwords on addToSolution, skips invalid file paths, and cancels in-flight RPCs', async () => {
    const dir = makeTempDir()
    const sol1Dir = join(dir, 'Sol1')
    const sol2Dir = join(dir, 'Sol2')
    const p1Dir = join(sol1Dir, 'SecureOne')
    const p2Dir = join(sol1Dir, 'AddedTwo')
    const s2ProjDir = join(sol2Dir, 'OtherProj')
    mkdirSync(p1Dir, { recursive: true })
    mkdirSync(p2Dir, { recursive: true })
    mkdirSync(s2ProjDir, { recursive: true })
    const sln1 = join(sol1Dir, 'Sol1.sln')
    const sln2 = join(sol2Dir, 'Sol2.sln')
    const p1Path = join(p1Dir, 'SecureOne.dtproj')
    const p2Path = join(p2Dir, 'AddedTwo.dtproj')
    const s2ProjPath = join(s2ProjDir, 'OtherProj.dtproj')
    writeFileSync(sln1, 'sln1', 'utf8')
    writeFileSync(sln2, 'sln2', 'utf8')
    writeFileSync(p1Path, '<Project />', 'utf8')
    writeFileSync(p2Path, '<Project />', 'utf8')
    writeFileSync(s2ProjPath, '<Project />', 'utf8')

    const vault = new SsisProjectVault(join(dir, 'ssis-project-passwords.json'), testCipher())
    const registry = new SsisWorkspaceRegistry()
    const trust = new SsisWorkspaceTrustStore(join(dir, 'ssis-workspace-trust.json'))
    const recent = new SsisRecentStore(join(dir, 'ssis-recent.json'))
    const cancelSpy = vi.fn()
    let releasePendingLoad: (() => void) | undefined
    const createCalls: Array<Record<string, unknown>> = []

    const session = new SsisStudioSessionService({
      registry,
      trust,
      vault,
      recent,
      backend: {
        cancel: cancelSpy,
        async request(method, params, options) {
          options?.onSent?.(77, 3)
          if (method === 'ssisStudio.openSolution') {
            const p = params as { solutionPath: string }
            if (p.solutionPath === realpathSync.native(sln1)) {
              return {
                solutionSessionId: 'sess-1',
                name: 'Sol1',
                format: 'sln',
                projects: [{ name: 'SecureOne', relativePath: 'SecureOne\\SecureOne.dtproj', projectGuid: '11111111-1111-1111-1111-111111111111' }]
              } as never
            }
            return {
              solutionSessionId: 'sess-2',
              name: 'Sol2',
              format: 'sln',
              projects: [{ name: 'OtherProj', relativePath: 'OtherProj\\OtherProj.dtproj', projectGuid: '33333333-3333-3333-3333-333333333333' }]
            } as never
          }
          if (method === 'ssisStudio.openProject') {
            const p = params as { projectKey: string; solutionSessionId?: string }
            return {
              solutionSessionId: p.solutionSessionId ?? 'sess-1',
              projectKey: p.projectKey,
              name: p.projectKey.startsWith('1111') ? 'SecureOne' : 'OtherProj',
              deploymentModel: 'Project',
              targetServerVersion: 'SQLServer2022',
              protectionLevel: p.projectKey.startsWith('1111') ? 'EncryptSensitiveWithPassword' : 'DontSaveSensitive',
              requiresPassword: p.projectKey.startsWith('1111'),
              locked: p.projectKey.startsWith('1111'),
              hasProjectParams: false,
              projectParamCount: 0,
              sensitiveParamCount: 0,
              // Include an escaped package path that MUST be skipped by projectResultToSummary!
              packages: [
                { name: 'Valid.dtsx', relativePath: 'Valid.dtsx', entryPoint: true, protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false },
                { name: 'Escape.dtsx', relativePath: '../outside.dtsx', entryPoint: false, protectionLevel: 'DontSaveSensitive', executableCount: 0, hasLayoutSidecar: false }
              ],
              connectionManagers: [],
              externalScripts: [],
              variaLayouts: []
            } as never
          }
          if (method === 'ssisStudio.unlockProject') {
            return {
              solutionSessionId: 'sess-1',
              projectKey: '11111111-1111-1111-1111-111111111111',
              name: 'SecureOne',
              deploymentModel: 'Project',
              targetServerVersion: 'SQLServer2022',
              protectionLevel: 'EncryptSensitiveWithPassword',
              requiresPassword: true,
              locked: false,
              hasProjectParams: false,
              projectParamCount: 0,
              sensitiveParamCount: 0,
              packages: [
                { name: 'Valid.dtsx', relativePath: 'Valid.dtsx', entryPoint: true, protectionLevel: 'EncryptSensitiveWithPassword', executableCount: 1, hasLayoutSidecar: false },
                { name: 'Escape.dtsx', relativePath: '../outside.dtsx', entryPoint: false, protectionLevel: 'EncryptSensitiveWithPassword', executableCount: 0, hasLayoutSidecar: false }
              ],
              connectionManagers: [],
              externalScripts: [],
              variaLayouts: []
            } as never
          }
          if (method === 'ssisStudio.createProject') {
            createCalls.push(params as Record<string, unknown>)
            return {
              solutionSessionId: 'sess-1',
              solutionPath: realpathSync.native(sln1),
              projectPath: realpathSync.native(p2Path),
              projectGuid: '22222222-2222-2222-2222-222222222222',
              project: {
                solutionSessionId: 'sess-1',
                projectKey: '22222222-2222-2222-2222-222222222222',
                name: 'AddedTwo',
                deploymentModel: 'Project',
                targetServerVersion: 'SQLServer2022',
                protectionLevel: 'DontSaveSensitive',
                requiresPassword: false,
                locked: false,
                hasProjectParams: false,
                projectParamCount: 0,
                sensitiveParamCount: 0,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: []
              }
            } as never
          }
          if (method === 'ssisStudio.loadProject') {
            await new Promise<void>(resolve => { releasePendingLoad = resolve })
            throw new Error('Cancelled')
          }
          if (method === 'ssisStudio.closeSolution') return { closed: true } as never
          throw new Error(`Unexpected RPC: ${method}`)
        }
      },
      authorizeExternalProject: vi.fn(async () => false)
    })

    // 1. Open Sol1 and unlock SecureOne in session memory (NOT saved to vault).
    const opened1 = await session.openFromDialogPath(sln1)
    const oldSolId = opened1.solutionId!
    const p1Id = opened1.projects[0]!.id
    const unlocked = await session.unlockProject({
      projectId: p1Id,
      password: 'SessionOnlyPassword!',
      rememberInVault: false,
      tryOtherLocked: false
    })
    // Escaped package '../outside.dtsx' MUST be skipped (never emitted with a fake UUID).
    expect(unlocked.workspace.projects[0]!.packages.map(p => p.name)).toEqual(['Valid.dtsx'])
    expect(vault.hasSessionPassword(p1Id)).toBe(true)

    // 2. addToSolution reuses 'sess-1' and preserves SecureOne's session-only unlocked password!
    const afterAdd = await session.createProject({
      mode: 'addToSolution',
      projectName: 'AddedTwo',
      deploymentModel: 'Project',
      targetServerVersion: 'SQLServer2022',
      protectionLevel: 'DontSaveSensitive',
      cleanGitMode: true
    })
    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]!.solutionSessionId).toBe('sess-1')
    expect(afterAdd.projects).toHaveLength(2)
    expect(afterAdd.projects.find(p => p.id === p1Id)?.state).toBe('loaded')
    expect(vault.hasSessionPassword(p1Id)).toBe(true)

    // 3. cancel(requestIds) forwards to backend.cancel for tracked in-flight request!
    const cancelReqId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const pendingLoad = session.loadProject(p1Id, cancelReqId).catch(() => null)
    const cancelResult = session.cancel([cancelReqId])
    expect(cancelResult.cancelled).toBe(1)
    expect(cancelSpy).toHaveBeenCalledWith(3, 77)
    releasePendingLoad?.()
    await pendingLoad

    // 4. Opening Sol2 purges stale handles from Sol1 (no handle leak).
    const opened2 = await session.openFromDialogPath(sln2)
    expect(registry.get(oldSolId)).toBeUndefined()
    expect(registry.get(p1Id)).toBeUndefined()
    expect(registry.get(opened2.solutionId!)).toBeDefined()
  })
})
