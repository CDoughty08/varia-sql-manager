import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testCipher } from '../src/main/secret-cipher'
import { SsisProjectVault } from '../src/main/ssis-project-vault'
import { SsisPackageOps } from '../src/main/ssis-studio/session/package-ops'
import type { SsisPackagePropertiesDto } from '../src/shared/ssis-studio/graph'
import type { SsisProjectPropertiesDto } from '../src/shared/ssis-studio/properties'

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function makeProjectProps(projectKey: string, overrides: Partial<SsisProjectPropertiesDto> = {}): SsisProjectPropertiesDto {
  return {
    projectKey,
    name: projectKey,
    projectGuid: `{GUID-${projectKey}}`,
    productVersion: '16.0.5035.3',
    schemaVersion: '9.0.1.0',
    description: '',
    deploymentModel: 'Project',
    targetServerVersion: 'SQLServer2022',
    activeConfiguration: 'Development',
    configurations: [
      { name: 'Development', targetServerVersion: 'SQLServer2022', protectionLevel: 'DontSaveSensitive' }
    ],
    protectionLevel: 'DontSaveSensitive',
    requiresPassword: false,
    locked: false,
    packageCount: 1,
    connectionCount: 0,
    properties: {},
    ...overrides
  }
}

function makePackageProps(objectName: string, overrides: Partial<SsisPackagePropertiesDto> = {}): SsisPackagePropertiesDto {
  return {
    objectName,
    description: '',
    localeId: 1033,
    versionBuild: 1,
    dtsId: `{PKG-${objectName}}`,
    protectionLevel: 'DontSaveSensitive',
    delayValidation: false,
    disableEventHandlers: false,
    maxConcurrentExecutables: -1,
    propertyExpressions: [],
    ...overrides
  }
}

describe('SsisPackageOps Properties Multi-Solution Isolation & Vault Hygiene', () => {
  it('tells the backend when an expression may assign a variable', async () => {
    const requestBackend = vi.fn(async () => ({}))
    const ops = new SsisPackageOps({ requestBackend, getActiveSolutionSessionId: () => 'session' } as unknown as ConstructorParameters<typeof SsisPackageOps>[0])
    await ops.evaluateExpression({ expression: '@[User::X] = 1', allowAssignment: true, scopeId: 'Package\\Seq', parentScopeIds: ['Package'], removedVariables: ['User::Y'] })
    await ops.evaluateExpression({ expression: '@[User::X]' })
    expect(requestBackend.mock.calls.map(call => (call as unknown[])[1])).toEqual([
      { solutionSessionId: 'session', expression: '@[User::X] = 1', scopeId: 'Package\\Seq', parentScopeIds: ['Package'], removedVariables: ['User::Y'], allowAssignment: true }, { solutionSessionId: 'session', expression: '@[User::X]' }
    ])
  })

  it('routes project and package property RPCs cleanly across two concurrent open solutions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'varia-ssis-props-sess-'))
    tempDirs.push(dir)
    const vault = new SsisProjectVault(join(dir, 'vault.json'), testCipher(), { platform: 'win32' })

    const projects = new Map([
      ['proj-A', {
        solution: { solutionSessionId: 'sess-A' },
        record: {
          handle: { id: 'proj-A', canonicalRoot: '/ws/solA', canonicalPath: '/ws/solA/Alpha.dtproj' },
          projectKey: 'alpha-key',
          name: 'Alpha',
          summary: { state: 'loaded', packages: [] }
        }
      }],
      ['proj-B', {
        solution: { solutionSessionId: 'sess-B' },
        record: {
          handle: { id: 'proj-B', canonicalRoot: '/ws/solB', canonicalPath: '/ws/solB/Beta.dtproj' },
          projectKey: 'beta-key',
          name: 'Beta',
          summary: { state: 'loaded', packages: [] }
        }
      }]
    ])

    const packages = new Map([
      ['pkg-A', {
        solutionId: 'sol-A',
        solutionSessionId: 'sess-A',
        packageId: 'pkg-A',
        projectId: 'proj-A',
        projectKey: 'alpha-key',
        canonicalRoot: '/ws/solA',
        canonicalPath: '/ws/solA/AlphaPkg.dtsx',
        relativePath: 'AlphaPkg.dtsx'
      }],
      ['pkg-B', {
        solutionId: 'sol-B',
        solutionSessionId: 'sess-B',
        packageId: 'pkg-B',
        projectId: 'proj-B',
        projectKey: 'beta-key',
        canonicalRoot: '/ws/solB',
        canonicalPath: '/ws/solB/BetaPkg.dtsx',
        relativePath: 'BetaPkg.dtsx'
      }]
    ])

    const requestBackend = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'ssisStudio.getProjectProperties') {
        return makeProjectProps(String(params.projectKey))
      }
      if (method === 'ssisStudio.getPackageProperties') {
        const name = String(params.packagePath).includes('Alpha') ? 'AlphaPkg' : 'BetaPkg'
        return { packageName: name, dtsId: `{${name}}`, refId: 'Package', properties: makePackageProps(name) }
      }
      if (method === 'ssisStudio.savePackageProperties') {
        const props = params.packageProperties as SsisPackagePropertiesDto
        return {
          saved: true,
          packageName: props.objectName,
          dtsId: props.dtsId ?? '{PKG}',
          refId: 'Package',
          properties: props
        }
      }
      throw new Error(`Unexpected method: ${method}`)
    })

    const refreshProjectSummary = vi.fn(async () => {})
    const updatePackageMetadata = vi.fn()

    const ops = new SsisPackageOps({
      deps: { vault } as unknown as ConstructorParameters<typeof SsisPackageOps>[0]['deps'],
      requestBackend: requestBackend as unknown as ConstructorParameters<typeof SsisPackageOps>[0]['requestBackend'],
      secretStaging: {} as ConstructorParameters<typeof SsisPackageOps>[0]['secretStaging'],
      requireProjectWithSolution: (projectId: string) => {
        const found = projects.get(projectId)
        if (!found) throw new Error(`Unknown project ${projectId}`)
        return found as never
      },
      resolvePackageTarget: (packageId: string) => {
        const found = packages.get(packageId)
        if (!found) throw new Error(`Unknown package ${packageId}`)
        return found
      },
      resolveScopedPackageTarget: () => { throw new Error('unused') },
      getActiveSolutionSessionId: () => 'sess-A',
      refreshProjectSummary,
      updatePackageMetadata,
      buildSnapshot: async () => ({} as never),
      emitWorkspaceChanged: async () => ({} as never)
    })

    // Query both solutions concurrently and verify strict session/path isolation
    const [propsA, propsB, pkgA, pkgB] = await Promise.all([
      ops.getProjectProperties('proj-A'),
      ops.getProjectProperties('proj-B'),
      ops.getPackageProperties('pkg-A'),
      ops.getPackageProperties('pkg-B')
    ])

    expect(propsA.projectId).toBe('proj-A')
    expect(propsB.projectId).toBe('proj-B')
    expect(pkgA).toMatchObject({ packageId: 'pkg-A', projectId: 'proj-A', relativePath: 'AlphaPkg.dtsx' })
    expect(pkgB).toMatchObject({ packageId: 'pkg-B', projectId: 'proj-B', relativePath: 'BetaPkg.dtsx' })

    expect(requestBackend).toHaveBeenCalledWith('ssisStudio.getProjectProperties', {
      solutionSessionId: 'sess-A',
      rootPath: '/ws/solA',
      projectPath: '/ws/solA/Alpha.dtproj',
      projectKey: 'alpha-key'
    }, undefined)
    expect(requestBackend).toHaveBeenCalledWith('ssisStudio.getProjectProperties', {
      solutionSessionId: 'sess-B',
      rootPath: '/ws/solB',
      projectPath: '/ws/solB/Beta.dtproj',
      projectKey: 'beta-key'
    }, undefined)
    expect(requestBackend).toHaveBeenCalledWith('ssisStudio.getPackageProperties', {
      solutionSessionId: 'sess-B',
      projectKey: 'beta-key',
      rootPath: '/ws/solB',
      packagePath: '/ws/solB/BetaPkg.dtsx'
    }, undefined)

    // Saving closed package on solution B updates ONLY pkg-B metadata and passes sess-B
    await ops.savePackageProperties({
      packageId: 'pkg-B',
      packageProperties: makePackageProps('BetaPkg', { protectionLevel: 'EncryptSensitiveWithPassword' }),
      cleanGitMode: true
    })
    expect(requestBackend).toHaveBeenCalledWith('ssisStudio.savePackageProperties', expect.objectContaining({
      solutionSessionId: 'sess-B',
      projectKey: 'beta-key',
      packagePath: '/ws/solB/BetaPkg.dtsx',
      cleanGitMode: true
    }), undefined)
    expect(updatePackageMetadata).toHaveBeenCalledTimes(1)
    expect(updatePackageMetadata).toHaveBeenCalledWith('pkg-B', { protectionLevel: 'EncryptSensitiveWithPassword' })
  })

  it('updates vault on rememberInVault, clears stale vault entry on rotation without rememberInVault, and scrubs on downgrade', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'varia-ssis-props-vault-'))
    tempDirs.push(dir)
    const vault = new SsisProjectVault(join(dir, 'vault.json'), testCipher(), { platform: 'win32' })

    const projectRecord = {
      solution: { solutionSessionId: 'sess-1' },
      record: {
        handle: { id: 'proj-1', canonicalRoot: '/ws/p1', canonicalPath: '/ws/p1/Secure.dtproj' },
        projectKey: 'secure-key',
        name: 'Secure',
        summary: { state: 'loaded', packages: [] }
      }
    }
    const identity = {
      canonicalProjectPath: projectRecord.record.handle.canonicalPath,
      projectKey: projectRecord.record.projectKey
    }

    let nextProtection: 'DontSaveSensitive' | 'EncryptSensitiveWithPassword' = 'EncryptSensitiveWithPassword'
    let nextPasswordChanged = true
    let nextProtectionChanged = true
    const requestBackend = vi.fn(async (method: string) => {
      if (method === 'ssisStudio.saveProjectProperties') {
        return {
          properties: makeProjectProps('secure-key', {
            protectionLevel: nextProtection,
            requiresPassword: nextProtection === 'EncryptSensitiveWithPassword'
          }),
          cascadedPackages: 1,
          cascadedConnections: 1,
          cascadedProjectParams: true,
          passwordChanged: nextPasswordChanged,
          protectionChanged: nextProtectionChanged
        }
      }
      throw new Error(`Unexpected method: ${method}`)
    })
    const refreshProjectSummary = vi.fn(async () => {})

    const ops = new SsisPackageOps({
      deps: { vault } as unknown as ConstructorParameters<typeof SsisPackageOps>[0]['deps'],
      requestBackend: requestBackend as unknown as ConstructorParameters<typeof SsisPackageOps>[0]['requestBackend'],
      secretStaging: {} as ConstructorParameters<typeof SsisPackageOps>[0]['secretStaging'],
      requireProjectWithSolution: () => projectRecord as never,
      resolvePackageTarget: () => { throw new Error('unused') },
      resolveScopedPackageTarget: () => { throw new Error('unused') },
      getActiveSolutionSessionId: () => 'sess-1',
      refreshProjectSummary,
      updatePackageMetadata: vi.fn(),
      buildSnapshot: async () => ({} as never),
      emitWorkspaceChanged: async () => ({} as never)
    })

    // 1. Enable password encryption with rememberInVault: true -> stored in both session & vault
    const enabled = await ops.saveProjectProperties({
      projectId: 'proj-1',
      protectionLevel: 'EncryptSensitiveWithPassword',
      cascadeProtectionLevel: true,
      password: 'Password#1',
      includeSessionPasswords: true,
      rememberInVault: true
    })
    expect(requestBackend).toHaveBeenCalledWith('ssisStudio.saveProjectProperties', expect.objectContaining({ includeSessionPasswords: true }), undefined)
    expect(enabled.savedToVault).toBe(true)
    expect(enabled.staleVaultCleared).toBeUndefined()
    expect(vault.getSessionPassword('proj-1')).toBe('Password#1')
    expect(await vault.get(identity)).toBe('Password#1')

    // 2. Non-security metadata edit (no password arg) leaves vault and session password untouched
    nextPasswordChanged = false
    nextProtectionChanged = false
    const descOnly = await ops.saveProjectProperties({
      projectId: 'proj-1',
      description: 'Updated description'
    })
    expect(descOnly.savedToVault).toBeUndefined()
    expect(descOnly.staleVaultCleared).toBeUndefined()
    expect(vault.getSessionPassword('proj-1')).toBe('Password#1')
    expect(await vault.get(identity)).toBe('Password#1')

    // 2b. Re-submitting the SAME password without rememberInVault (passwordChanged: false) preserves the still-valid vault entry
    const samePassResave = await ops.saveProjectProperties({
      projectId: 'proj-1',
      protectionLevel: 'EncryptSensitiveWithPassword',
      cascadeProtectionLevel: true,
      password: 'Password#1',
      rememberInVault: false
    })
    expect(samePassResave.staleVaultCleared).toBeUndefined()
    expect(await vault.get(identity)).toBe('Password#1')

    // 3. Rotate password with rememberInVault: false (passwordChanged: true) -> updates session & removes stale vault entry!
    nextPasswordChanged = true
    const rotated = await ops.saveProjectProperties({
      projectId: 'proj-1',
      protectionLevel: 'EncryptSensitiveWithPassword',
      cascadeProtectionLevel: true,
      password: 'Password#2',
      rememberInVault: false
    })
    expect(rotated.savedToVault).toBeUndefined()
    expect(rotated.staleVaultCleared).toBe(true)
    expect(vault.getSessionPassword('proj-1')).toBe('Password#2')
    expect(await vault.get(identity)).toBeUndefined()

    // 4. Re-save to vault, then downgrade to DontSaveSensitive -> scrubs session password AND removes stale vault entry!
    await ops.saveProjectProperties({
      projectId: 'proj-1',
      protectionLevel: 'EncryptSensitiveWithPassword',
      cascadeProtectionLevel: true,
      password: 'Password#3',
      rememberInVault: true
    })
    expect(await vault.get(identity)).toBe('Password#3')

    nextProtection = 'DontSaveSensitive'
    nextPasswordChanged = false
    nextProtectionChanged = true
    const downgraded = await ops.saveProjectProperties({
      projectId: 'proj-1',
      protectionLevel: 'DontSaveSensitive',
      cascadeProtectionLevel: true
    })
    expect(downgraded.staleVaultCleared).toBe(true)
    expect(vault.getSessionPassword('proj-1')).toBeUndefined()
    expect(await vault.get(identity)).toBeUndefined()
    expect(refreshProjectSummary).toHaveBeenCalledTimes(6)
  })
})
