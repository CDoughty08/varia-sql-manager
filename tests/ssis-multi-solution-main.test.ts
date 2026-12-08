import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BackendState } from '../src/shared/contracts'
import { ssisStudioLimits, type SsisStudioBackendMethod, type SsisStudioMainMethods } from '../src/shared/ssis-studio/contracts'
import { ssisUpdateSolutionMetaSchema } from '../src/shared/ssis-studio/schemas'
import { SsisHostSupervisor, type SsisHostSpawnSpec } from '../src/main/ssis-host'
import { SsisProjectVault } from '../src/main/ssis-project-vault'
import { SsisRecentStore } from '../src/main/ssis-recent'
import { SsisWorkspaceRegistry, SsisPathViolationError } from '../src/main/ssis-workspace-registry'
import { SsisWorkspaceTrustStore } from '../src/main/ssis-workspace-trust'
import {
  SsisStudioSessionService,
  SsisTooManySolutionsError,
  SsisWorkspaceOpenSupersededError,
  type SsisBackendClient,
  type SsisHostLifecycleClient
} from '../src/main/ssis-studio/session'
import { ScriptBuildRunner } from '../src/main/ssis-studio/script-build-runner'
import { SsisWinFormsService } from '../src/main/ssis-studio/winforms'
import { RemoteWinFormsClient } from '../src/main/ssis-studio/remote-winforms-client'
import { SsisDeployCoordinator } from '../src/main/ssis-studio/deploy-handlers'
import { SsisDiffService } from '../src/main/ssis-studio/diff'
import { SsisExtensionsService } from '../src/main/ssis-studio/extensions'
import { SsisPluginsService } from '../src/main/ssis-studio/plugins'
import { listSsisBlueprints } from '../src/main/ssis-studio/blueprints'
import { searchSsisSolution } from '../src/main/ssis-studio/search'

const tempDirs: string[] = []
const supervisors: SsisHostSupervisor[] = []

function makeTempDir(prefix = 'varia-ssis-multisln-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function makeFixtureSolution(
  root: string,
  name: string,
  options: {
    readonly projectName?: string
    readonly packageNames?: readonly string[]
    readonly locked?: boolean
    readonly targetServerVersion?: 'SQLServer2019' | 'SQLServer2022' | 'SQLServer2025'
  } = {}
): {
  readonly slnDir: string
  readonly slnPath: string
  readonly projDir: string
  readonly projPath: string
  readonly pkgPaths: readonly string[]
  readonly projectName: string
  readonly locked: boolean
  readonly targetServerVersion: 'SQLServer2019' | 'SQLServer2022' | 'SQLServer2025'
} {
  const slnDir = join(root, name)
  const projectName = options.projectName ?? `${name}Proj`
  const projDir = join(slnDir, projectName)
  mkdirSync(projDir, { recursive: true })
  const slnPath = join(slnDir, `${name}.sln`)
  const projPath = join(projDir, `${projectName}.dtproj`)
  writeFileSync(slnPath, 'Microsoft Visual Studio Solution File, Format Version 12.00\n')
  writeFileSync(projPath, '<Project />')
  const packageNames = options.packageNames ?? ['Main.dtsx']
  const pkgPaths = packageNames.map(pkg => {
    const p = join(projDir, pkg)
    writeFileSync(p, `<DTS:Executable DTS:ObjectName="${pkg.replace(/\.dtsx$/i, '')}" />`)
    return p
  })
  return {
    slnDir,
    slnPath,
    projDir,
    projPath,
    pkgPaths,
    projectName,
    locked: options.locked ?? false,
    targetServerVersion: options.targetServerVersion ?? 'SQLServer2022'
  }
}

function makeStandaloneDtsx(root: string, fileName: string): string {
  const dir = join(root, fileName.replace(/\.dtsx$/i, ''))
  mkdirSync(dir, { recursive: true })
  const p = join(dir, fileName)
  writeFileSync(p, `<DTS:Executable DTS:ObjectName="${fileName.replace(/\.dtsx$/i, '')}" />`)
  return p
}

interface MockBackendHarness {
  readonly backend: SsisBackendClient
  readonly calls: { readonly method: string; readonly params: Record<string, unknown> }[]
  readonly unlockedBySession: Map<string, Set<string>>
  emitState(state: BackendState): void
  setDelay(pathFragment: string, promise: Promise<void>): void
  setProjectSpec(projPath: string, spec: {
    readonly projectName: string
    readonly packages: readonly string[]
    readonly locked?: boolean
    readonly targetServerVersion?: 'SQLServer2019' | 'SQLServer2022' | 'SQLServer2025'
  }): void
  setSolutionSpec(slnPath: string, projects: readonly {
    readonly name: string
    readonly relativePath: string
    readonly projectPath: string
  }[]): void
}

function createMockBackend(): MockBackendHarness {
  const calls: { readonly method: string; readonly params: Record<string, unknown> }[] = []
  const stateListeners = new Set<(s: BackendState) => void>()
  const delays = new Map<string, Promise<void>>()
  const solutionSpecs = new Map<string, readonly { readonly name: string; readonly relativePath: string; readonly projectPath: string }[]>()
  const projectSpecs = new Map<string, {
    readonly projectName: string
    readonly packages: readonly string[]
    readonly locked?: boolean
    readonly targetServerVersion?: 'SQLServer2019' | 'SQLServer2022' | 'SQLServer2025'
  }>()
  const unlockedBySession = new Map<string, Set<string>>()
  let seq = 0

  const norm = (p: string): string => p.replaceAll('\\', '/').toLowerCase()

  const backend: SsisBackendClient = {
    async request<M extends SsisStudioBackendMethod>(
      method: M,
      params: SsisStudioMainMethods[M]['params'],
      options?: { onSent?: (id: number, generation: number) => void }
    ): Promise<SsisStudioMainMethods[M]['result']> {
      const id = ++seq
      options?.onSent?.(id, 1)
      const p = params as Record<string, unknown>
      calls.push({ method, params: p })

      const targetPath = String(p.solutionPath ?? p.projectPath ?? p.packagePath ?? p.path ?? '')
      for (const [frag, gate] of delays.entries()) {
        if (targetPath && norm(targetPath).includes(norm(frag))) {
          await gate
        }
      }

      if (method === 'ssisStudio.openSolution') {
        const slnPath = String(p.solutionPath)
        const projs = solutionSpecs.get(norm(slnPath)) ?? []
        return {
          solutionSessionId: `sess-${randomUUID()}`,
          format: 'sln',
          name: slnPath.split(/[\\/]/).pop() ?? 'Solution',
          projects: projs.map(item => ({
            name: item.name,
            relativePath: item.relativePath,
            projectGuid: `{${randomUUID()}}`
          }))
        } as unknown as SsisStudioMainMethods[M]['result']
      }

      if (method === 'ssisStudio.openProject') {
        const projPath = String(p.projectPath)
        const spec = projectSpecs.get(norm(projPath)) ?? {
          projectName: projPath.split(/[\\/]/).pop()?.replace(/\.dtproj$/i, '') ?? 'Proj',
          packages: ['Main.dtsx']
        }
        const sessionId = String(p.solutionSessionId)
        const projectKey = String(p.projectKey ?? `${spec.projectName}::key`)
        const isUnlocked = unlockedBySession.get(sessionId)?.has(projectKey) ?? false
        const locked = Boolean(spec.locked) && !isUnlocked
        return {
          projectKey,
          name: spec.projectName,
          deploymentModel: 'Project',
          targetServerVersion: spec.targetServerVersion ?? 'SQLServer2022',
          protectionLevel: spec.locked ? 'EncryptAllWithPassword' : 'DontSaveSensitive',
          requiresPassword: Boolean(spec.locked),
          locked,
          hasProjectParams: false,
          projectParamCount: 0,
          sensitiveParamCount: 0,
          packages: locked ? [] : spec.packages.map((pkg, idx) => ({
            name: pkg,
            relativePath: pkg,
            entryPoint: idx === 0,
            protectionLevel: spec.locked ? 'EncryptAllWithPassword' : 'DontSaveSensitive',
            executableCount: 1,
            hasLayoutSidecar: false
          })),
          connectionManagers: [],
          externalScripts: [],
          variaLayouts: []
        } as unknown as SsisStudioMainMethods[M]['result']
      }

      if (method === 'ssisStudio.unlockProject') {
        const sessionId = String(p.solutionSessionId)
        const projectKey = String(p.projectKey)
        const password = String(p.password)
        if (password !== 's3cr3t!') {
          return { unlocked: false, error: 'Wrong password.' } as unknown as SsisStudioMainMethods[M]['result']
        }
        let set = unlockedBySession.get(sessionId)
        if (!set) { set = new Set(); unlockedBySession.set(sessionId, set) }
        set.add(projectKey)
        const projPath = String(p.projectPath)
        const spec = projectSpecs.get(norm(projPath))
        return {
          projectKey,
          name: spec?.projectName ?? 'Proj',
          deploymentModel: 'Project',
          targetServerVersion: spec?.targetServerVersion ?? 'SQLServer2022',
          protectionLevel: 'EncryptAllWithPassword',
          requiresPassword: true,
          locked: false,
          hasProjectParams: false,
          projectParamCount: 0,
          sensitiveParamCount: 0,
          packages: (spec?.packages ?? ['Main.dtsx']).map((pkg, idx) => ({
            name: pkg,
            relativePath: pkg,
            entryPoint: idx === 0,
            protectionLevel: 'EncryptAllWithPassword',
            executableCount: 1,
            hasLayoutSidecar: false
          })),
          connectionManagers: [],
          externalScripts: [],
          variaLayouts: []
        } as unknown as SsisStudioMainMethods[M]['result']
      }

      if (method === 'ssisStudio.openStandalonePackage') {
        const pkgPath = String(p.packagePath)
        const pkgName = pkgPath.split(/[\\/]/).pop() ?? 'Standalone.dtsx'
        return {
          solutionSessionId: `sess-${randomUUID()}`,
          package: {
            name: pkgName,
            relativePath: pkgName,
            entryPoint: true,
            protectionLevel: 'DontSaveSensitive',
            executableCount: 2,
            hasLayoutSidecar: false
          }
        } as unknown as SsisStudioMainMethods[M]['result']
      }

      if (method === 'ssisStudio.setSecret') {
        return { stored: true } as unknown as SsisStudioMainMethods[M]['result']
      }

      if (method === 'ssisStudio.closeSolution' || method === 'ssisStudio.unloadProject') {
        return { ok: true } as unknown as SsisStudioMainMethods[M]['result']
      }

      if (method === 'ssisStudio.blueprints.list') {
        const rootPath = String(p.rootPath)
        const name = rootPath.includes('AlphaSln') ? 'Alpha Blueprint' : 'Beta Blueprint'
        return {
          blueprints: [{
            name,
            relativePath: `blueprints/${name}/blueprint.json`,
            description: `Blueprint in ${rootPath}`,
            kind: 'controlFlow',
            version: '1.0.0',
            nodeCount: 1,
            edgeCount: 0,
            slots: { connections: [], parameters: [], variables: [], inputColumns: [] },
            scripts: []
          }]
        } as unknown as SsisStudioMainMethods[M]['result']
      }

      if (method === 'ssisStudio.search.query') {
        const sessionId = String(p.solutionSessionId)
        const projects = Array.isArray(p.projects) ? p.projects as { projectKey: string; projectName: string }[] : []
        const firstProj = projects[0]
        return {
          matches: firstProj ? [{
            category: 'package',
            projectKey: firstProj.projectKey,
            projectName: firstProj.projectName,
            packageName: 'Main.dtsx',
            packageRelativePath: 'Main.dtsx',
            symbolName: `Match_${sessionId.slice(0, 6)}`,
            locationLabel: 'Main.dtsx',
            snippet: 'SELECT 1',
            matchStart: 0,
            matchLength: 6,
            surface: 'controlFlow',
            line: 1,
            column: 1
          }] : [],
          totalMatches: firstProj ? 1 : 0,
          truncated: false,
          timedOut: false,
          filesIndexed: 1,
          filesTruncated: false,
          fromCache: true,
          lockedProjectsSkipped: [],
          elapsedMs: 2
        } as unknown as SsisStudioMainMethods[M]['result']
      }

      throw new Error(`Unhandled mock backend method: ${method}`)
    },
    onState(listener) {
      stateListeners.add(listener)
      return () => { stateListeners.delete(listener) }
    }
  }

  return {
    backend,
    calls,
    unlockedBySession,
    emitState: state => { for (const l of stateListeners) l(state) },
    setDelay: (frag, promise) => { delays.set(frag, promise) },
    setProjectSpec: (projPath, spec) => { projectSpecs.set(norm(projPath), spec) },
    setSolutionSpec: (slnPath, projects) => { solutionSpecs.set(norm(slnPath), projects) }
  }
}

function createHarness(options: {
  readonly smokeProfile?: string | null
  readonly onSolutionClosed?: (solutionId: string, projectIds: readonly string[], packageIds: readonly string[], remainingSolutions: number) => void
  readonly onWorkspaceClosed?: () => void
} = {}) {
  const root = makeTempDir()
  const stateDir = join(root, '_state')
  mkdirSync(stateDir, { recursive: true })
  const mock = createMockBackend()
  const registry = new SsisWorkspaceRegistry()
  const trust = new SsisWorkspaceTrustStore(join(stateDir, 'trust.json'))
  const vault = new SsisProjectVault(join(stateDir, 'vault.json'), {
    state: async () => ({ available: true, backend: 'test' }),
    encrypt: async (text: string) => Buffer.from(`enc:${text}`, 'utf8'),
    decrypt: async (data: Buffer) => ({ text: data.toString('utf8').replace(/^enc:/, ''), reEncrypt: false })
  })
  const recent = new SsisRecentStore(join(stateDir, 'ssis-recent.json'), {
    smokeProfile: options.smokeProfile ?? null
  })
  const hostReset = vi.fn(async () => {})
  const host: SsisHostLifecycleClient = {
    supported: true,
    state: { status: 'standby' },
    probe: vi.fn(async () => ({ supported: true, bands: [{ band: '16.0' as const, installed: true }] })),
    reset: hostReset,
    onState: () => () => {}
  }
  const secretCleared: (string | undefined)[] = []
  const session = new SsisStudioSessionService({
    backend: mock.backend,
    registry,
    trust,
    vault,
    recent,
    host,
    authorizeExternalProject: async () => true,
    onProjectSecretsCleared: pid => { secretCleared.push(pid) },
    onSolutionClosed: options.onSolutionClosed,
    onWorkspaceClosed: options.onWorkspaceClosed
  })
  return { root, stateDir, mock, registry, trust, vault, recent, host, hostReset, secretCleared, session }
}

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map(s => s.stop()))
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('PR 6 — Multi-Solution Main Process, Scoped Teardown & Band Contention Guard', () => {
  it('opens multiple solutions/projects/standalone packages concurrently via mode: "add", deduplicates canonical paths, enforces maxOpenSolutions = 12, and defaults to mode: "replace"', async () => {
    const { root, mock, session } = createHarness()
    const solA = makeFixtureSolution(root, 'SolA', { projectName: 'ProjA', packageNames: ['A1.dtsx'] })
    const solB = makeFixtureSolution(root, 'SolB', { projectName: 'ProjB', packageNames: ['B1.dtsx'] })
    const standaloneC = makeStandaloneDtsx(root, 'AdHocC.dtsx')

    mock.setSolutionSpec(solA.slnPath, [{ name: 'ProjA', relativePath: 'ProjA/ProjA.dtproj', projectPath: solA.projPath }])
    mock.setProjectSpec(solA.projPath, { projectName: 'ProjA', packages: ['A1.dtsx'] })
    mock.setProjectSpec(solB.projPath, { projectName: 'ProjB', packages: ['B1.dtsx'] })

    // Gate SolA's backend open so SolB and StandaloneC queue concurrently while SolA is still in flight.
    let releaseA!: () => void
    mock.setDelay('SolA.sln', new Promise<void>(resolveDelay => { releaseA = resolveDelay }))

    const pA = session.openFromDialogPath(solA.slnPath, 'req-a', 'add')
    const pB = session.openFromDialogPath(solB.projPath, 'req-b', 'add')
    const pC = session.openStandaloneFromDialogPath(standaloneC, 'req-c', 'add')
    releaseA()

    const [snapA, snapB, snapC] = await Promise.all([pA, pB, pC])
    expect(snapA.kind).toBe('solution')
    expect(snapB.kind).toBe('project')
    expect(snapC.kind).toBe('standalone')
    const combined = await session.getWorkspace()
    expect(combined.workspaces).toHaveLength(3)
    expect(new Set(combined.workspaces?.map(w => w.kind))).toEqual(new Set(['solution', 'project', 'standalone']))

    // Reopening SolA via mode: 'add' deduplicates by canonical path and returns alreadyOpen: true.
    const dup = await session.openFromDialogPath(solA.slnPath, undefined, 'add')
    expect(dup.alreadyOpen).toBe(true)
    expect(dup.solutionId).toBe(snapA.solutionId)
    expect(dup.activeSolutionId).toBe(snapA.solutionId)
    expect(dup.workspaces).toHaveLength(3)

    // Fill up to maxOpenSolutions (12) and verify the 13th rejects with SsisTooManySolutionsError.
    for (let i = 4; i <= ssisStudioLimits.maxOpenSolutions; i++) {
      const p = makeStandaloneDtsx(root, `Extra${i}.dtsx`)
      await session.openStandaloneFromDialogPath(p, undefined, 'add')
    }
    expect((await session.getWorkspace()).workspaces).toHaveLength(ssisStudioLimits.maxOpenSolutions)

    const thirteenth = makeStandaloneDtsx(root, 'Overflow13.dtsx')
    await expect(session.openStandaloneFromDialogPath(thirteenth, undefined, 'add')).rejects.toBeInstanceOf(SsisTooManySolutionsError)

    // Default omitted mode preserves backward-compatible 'replace' behavior (drops prior 12 solutions).
    const replaced = await session.openStandaloneFromDialogPath(thirteenth)
    expect(replaced.kind).toBe('standalone')
    expect(replaced.workspaces).toHaveLength(1)
    expect(replaced.name).toBe('Overflow13.dtsx')
  })

  it('enforces replaceEpoch precedence and supports multi-solution batch Hot Exit restore with user-open abort', async () => {
    const { root, mock, session } = createHarness()
    const solA = makeFixtureSolution(root, 'Alpha', { projectName: 'AlphaP' })
    const solB = makeFixtureSolution(root, 'Beta', { projectName: 'BetaP' })
    const solC = makeFixtureSolution(root, 'Gamma', { projectName: 'GammaP' })
    mock.setSolutionSpec(solA.slnPath, [{ name: 'AlphaP', relativePath: 'AlphaP/AlphaP.dtproj', projectPath: solA.projPath }])
    mock.setSolutionSpec(solB.slnPath, [{ name: 'BetaP', relativePath: 'BetaP/BetaP.dtproj', projectPath: solB.projPath }])
    mock.setSolutionSpec(solC.slnPath, [{ name: 'GammaP', relativePath: 'GammaP/GammaP.dtproj', projectPath: solC.projPath }])

    // 1. Multi-solution batch restore under shared batchEpoch opens Solutions 1 & 2 with mode: 'add'.
    const batchEpoch = session.getReplaceEpoch()
    const hA = await session.prepareSessionRestoreHandle('solution', solA.slnPath)
    const hB = await session.prepareSessionRestoreHandle('solution', solB.slnPath)
    const r1 = await session.openPreparedRestoreHandle(hA, batchEpoch)
    const r2 = await session.openPreparedRestoreHandle(hB, batchEpoch)
    expect(r1?.workspaces).toHaveLength(1)
    expect(r2?.workspaces).toHaveLength(2)

    // 2. Intervening user open aborts remaining queued restore handles cleanly.
    const hC = await session.prepareSessionRestoreHandle('solution', solC.slnPath)
    let releaseUser!: () => void
    mock.setDelay('Gamma.sln', new Promise<void>(r => { releaseUser = r }))
    const userOpenPromise = session.openFromDialogPath(solC.slnPath, undefined, 'add')
    const abortedRestore = await session.openPreparedRestoreHandle(hC, batchEpoch)
    expect(abortedRestore).toBeNull()
    releaseUser()
    await userOpenPromise

    // 3. mode: 'replace' supersedes an in-flight mode: 'add' open.
    const solD = makeStandaloneDtsx(root, 'SlowAdd.dtsx')
    const solE = makeStandaloneDtsx(root, 'FastReplace.dtsx')
    let releaseSlow!: () => void
    mock.setDelay('SlowAdd.dtsx', new Promise<void>(r => { releaseSlow = r }))
    const slowAdd = session.openStandaloneFromDialogPath(solD, undefined, 'add')
    const fastReplace = session.openStandaloneFromDialogPath(solE, undefined, 'replace')
    releaseSlow()
    await expect(slowAdd).rejects.toBeInstanceOf(SsisWorkspaceOpenSupersededError)
    const finalSnap = await fastReplace
    expect(finalSnap.workspaces).toHaveLength(1)
    expect(finalSnap.name).toBe('FastReplace.dtsx')
  })

  it('isolates per-solution teardown, handle ownership (including direct .dtproj/.dtsx), trust, vault locks, and backend restart rehydration', async () => {
    const closedEvents: { readonly solutionId: string; readonly projectIds: readonly string[]; readonly packageIds: readonly string[]; readonly remaining: number }[] = []
    const { root, mock, registry, vault, hostReset, secretCleared, session } = createHarness({
      onSolutionClosed: (solutionId, projectIds, packageIds, remaining) => {
        closedEvents.push({ solutionId, projectIds, packageIds, remaining })
      }
    })

    const solA = makeFixtureSolution(root, 'DirectProjA', { projectName: 'DirectProjA', packageNames: ['A1.dtsx'], locked: true, targetServerVersion: 'SQLServer2019' })
    const solB = makeFixtureSolution(root, 'SolB', { projectName: 'ProjB', packageNames: ['B1.dtsx'], locked: true, targetServerVersion: 'SQLServer2025' })
    mock.setProjectSpec(solA.projPath, { projectName: 'DirectProjA', packages: ['A1.dtsx'], locked: true, targetServerVersion: 'SQLServer2019' })
    mock.setSolutionSpec(solB.slnPath, [{ name: 'ProjB', relativePath: 'ProjB/ProjB.dtproj', projectPath: solB.projPath }])
    mock.setProjectSpec(solB.projPath, { projectName: 'ProjB', packages: ['B1.dtsx'], locked: true, targetServerVersion: 'SQLServer2025' })

    // Open direct .dtproj (A) and .sln (B) concurrently.
    const snapA = await session.openFromDialogPath(solA.projPath, undefined, 'add')
    const snapB = await session.openFromDialogPath(solB.slnPath, undefined, 'add')
    const solAId = snapA.solutionId!
    const solBId = snapB.solutionId!
    const projAId = snapA.projects[0]!.id
    const projBId = snapB.projects[0]!.id

    // Independent Workspace Trust: trust SolA only; SolB remains untrusted.
    await session.trustWorkspace(undefined, solAId)
    expect((await session.getSolutionSnapshot(solAId))?.trusted).toBe(true)
    expect((await session.getSolutionSnapshot(solBId))?.trusted).toBe(false)

    // Unlock both projects and stage connection secrets on both.
    const uA = await session.unlockProject({ projectId: projAId, password: 's3cr3t!', rememberInVault: true, tryOtherLocked: false })
    const uB = await session.unlockProject({ projectId: projBId, password: 's3cr3t!', rememberInVault: true, tryOtherLocked: false })
    expect(uA.unlockedProjectIds).toContain(projAId)
    expect(uB.unlockedProjectIds).toContain(projBId)
    const pkgAId = (await session.getSolutionSnapshot(solAId))!.projects[0]!.packages[0]!.id
    const pkgBId = (await session.getSolutionSnapshot(solBId))!.projects[0]!.packages[0]!.id

    // Direct .dtproj child package handle must carry parentSolutionId === solAId.
    expect(registry.get(pkgAId)?.parentSolutionId).toBe(solAId)

    await session.setSecret({ projectId: projAId, slotKind: 'connectionPassword', ownerId: 'cm-a', secretName: 'Password', value: 'pw-a' })
    await session.setSecret({ projectId: projBId, slotKind: 'connectionPassword', ownerId: 'cm-b', secretName: 'Password', value: 'pw-b' })

    // Simulate backend restart (generation 1 -> 2): BOTH solutions rehydrate passwords + staged secrets.
    mock.emitState({ status: 'ready', generation: 1, pid: 1001, runtime: '.NET 10', platform: 'win32' })
    mock.calls.length = 0
    mock.emitState({ status: 'ready', generation: 2, pid: 1002, runtime: '.NET 10', platform: 'win32' })
    await session.invokeBackend('ssisStudio.setSecret', {
      solutionSessionId: 'sync-wait',
      projectKey: 'sync',
      slotKind: 'connectionPassword',
      ownerId: 'sync',
      secretName: 'Password',
      value: 'sync'
    })
    const rehydratedUnlocks = mock.calls.filter(c => c.method === 'ssisStudio.unlockProject').map(c => c.params.projectKey)
    const rehydratedSecrets = mock.calls.filter(c => c.method === 'ssisStudio.setSecret' && c.params.ownerId !== 'sync').map(c => c.params.ownerId)
    expect(rehydratedUnlocks).toContain(snapA.projects[0]!.projectKey)
    expect(rehydratedUnlocks).toContain(snapB.projects[0]!.projectKey)
    expect(rehydratedSecrets).toContain('cm-a')
    expect(rehydratedSecrets).toContain('cm-b')

    // Close Solution A: strictly scoped teardown leaves Solution B intact and unlocked; host.reset() NOT called.
    const afterCloseA = await session.closeSolution({ solutionId: solAId })
    expect(afterCloseA.workspaces).toHaveLength(1)
    expect(afterCloseA.solutionId).toBe(solBId)
    expect(closedEvents).toHaveLength(1)
    expect(closedEvents[0]).toEqual({
      solutionId: solAId,
      projectIds: [projAId],
      packageIds: [pkgAId],
      remaining: 1
    })
    expect(hostReset).not.toHaveBeenCalled()
    expect(registry.get(solAId)).toBeUndefined()
    expect(registry.get(pkgAId)).toBeUndefined()
    expect(registry.get(solBId)).toBeDefined()
    expect(registry.get(pkgBId)).toBeDefined()
    expect(vault.getSessionPassword(projAId)).toBeUndefined()
    expect(vault.getSessionPassword(projBId)).toBe('s3cr3t!')
    expect(secretCleared).toContain(projAId)
    expect(secretCleared).not.toContain(projBId)

    // clearVault locks remaining Solution B across all open solutions.
    const afterClearVault = await session.clearVault()
    expect(afterClearVault.projects[0]?.state).toBe('locked')

    // Closing the final solution runs global host.reset() with remaining === 0.
    const afterCloseB = await session.closeSolution({ solutionId: solBId })
    expect(afterCloseB.kind).toBe('none')
    expect(closedEvents[1]?.remaining).toBe(0)
    expect(hostReset).toHaveBeenCalledTimes(1)
  })

  it('scopes teardown helpers across ScriptBuildRunner, SsisWinFormsService, RemoteWinFormsClient, SsisDeployCoordinator, and SsisDiffService', async () => {
    // 1. ScriptBuildRunner.killForProjects kills ONLY projectA's running build and leaves projectB running.
    const dir = makeTempDir('varia-scoped-build-')
    const makeStage = (name: string) => {
      const stage = join(dir, name)
      const ws = join(dir, `${name}-ws`)
      mkdirSync(stage, { recursive: true })
      mkdirSync(ws, { recursive: true })
      const csproj = join(stage, `${name}.csproj`)
      const nuget = join(stage, 'NuGet.config')
      writeFileSync(csproj, '<Project />')
      writeFileSync(nuget, '<configuration />')
      return { workspaceRoot: ws, stagingDir: stage, projectFilePath: csproj, nuGetConfigPath: nuget }
    }
    const stageA = makeStage('BuildA')
    const stageB = makeStage('BuildB')
    const buildRunner = new ScriptBuildRunner({
      isWorkspaceTrusted: async () => true,
      resolveSpawn: (_kind, spec) => ({
        command: process.execPath,
        args: ['-e', spec.args.some(a => a.includes('BuildA')) ? 'setTimeout(() => process.exit(0), 15000)' : 'setTimeout(() => process.exit(0), 250)']
      })
    })
    const buildAPromise = buildRunner.runTierABuild({ buildId: randomUUID(), projectId: 'proj-A', ...stageA })
    const buildBPromise = buildRunner.runTierABuild({ buildId: randomUUID(), projectId: 'proj-B', ...stageB })
    // Wait until both builds are active.
    const deadline = Date.now() + 3000
    while (buildRunner.activeCount < 2 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    expect(buildRunner.activeCount).toBe(2)
    await buildRunner.killForProjects(['proj-A'])
    const [resA, resB] = await Promise.all([buildAPromise, buildBPromise])
    expect(resA.cancelled).toBe(true)
    expect(resB.ok).toBe(true)

    // 2. SsisWinFormsService.resetIfPackageIn ignores unrelated packageIds and resets matching ones.
    const wfReset = vi.fn(async () => {})
    const wfService = new SsisWinFormsService({
      coordinator: { activeSession: { packageId: 'pkg-B' }, reset: wfReset } as never,
      trust: { isTrusted: async () => true },
      session: {} as never
    })
    expect(await wfService.resetIfPackageIn(['pkg-A'])).toBe(false)
    expect(wfReset).not.toHaveBeenCalled()
    expect(await wfService.resetIfPackageIn(['pkg-B'])).toBe(true)
    expect(wfReset).toHaveBeenCalledTimes(1)

    // 3. RemoteWinFormsClient.cleanupForPackages cancels ONLY matching packageId sessions.
    const remoteClient = new RemoteWinFormsClient({
      session: {} as never,
      trust: { isTrusted: async () => true },
      resolveHostConfig: () => null
    } as never)
    const cancelA = vi.fn()
    const cancelB = vi.fn()
    const cleanupA = vi.fn(async () => {})
    const cleanupB = vi.fn(async () => {})
    const activeSessions = (remoteClient as unknown as {
      activeSessions: Map<string, {
        sessionId: string
        packageId: string
        mode: 'embedded-stream'
        provider: { cancel: (g: number, id: number, reason: number) => void }
        generation: number
        requestId: number
        cleanupTemp: () => Promise<void>
      }>
    }).activeSessions
    activeSessions.set('s-a', { sessionId: 's-a', packageId: 'pkg-A', mode: 'embedded-stream', provider: { cancel: cancelA }, generation: 1, requestId: 11, cleanupTemp: cleanupA })
    activeSessions.set('s-b', { sessionId: 's-b', packageId: 'pkg-B', mode: 'embedded-stream', provider: { cancel: cancelB }, generation: 1, requestId: 12, cleanupTemp: cleanupB })
    expect(await remoteClient.cleanupForPackages(['pkg-A'])).toBe(1)
    expect(cancelA).toHaveBeenCalledWith(1, 11, 4)
    expect(cleanupA).toHaveBeenCalledTimes(1)
    expect(cancelB).not.toHaveBeenCalled()
    expect(cleanupB).not.toHaveBeenCalled()
    expect(activeSessions.has('s-a')).toBe(false)
    expect(activeSessions.has('s-b')).toBe(true)

    // 4. SsisDeployCoordinator.clearForProjects drops ONLY proj-A's built artifacts and memoized script builds.
    const deploy = new SsisDeployCoordinator({
      session: {} as never,
      trust: { isTrusted: async () => true },
      providerOfConnection: () => undefined
    })
    const builtArtifacts = (deploy as unknown as { artifacts: Map<string, { projectId: string }> }).artifacts
    const scriptCache = (deploy as unknown as { scriptBuildCache: Map<string, { projectId: string }> }).scriptBuildCache
    builtArtifacts.set('art-a', { projectId: 'proj-A' })
    builtArtifacts.set('art-b', { projectId: 'proj-B' })
    scriptCache.set('k-a', { projectId: 'proj-A' })
    scriptCache.set('k-b', { projectId: 'proj-B' })
    deploy.clearForProjects(['proj-A'])
    expect(builtArtifacts.has('art-a')).toBe(false)
    expect(builtArtifacts.has('art-b')).toBe(true)
    expect(scriptCache.has('k-a')).toBe(false)
    expect(scriptCache.has('k-b')).toBe(true)

    // 5. SsisDiffService.resetForSolution clears ONLY sol-A's picked files.
    const diff = new SsisDiffService({
      session: {} as never,
      gitRunner: {} as never,
      getWindow: () => null
    })
    const picked = (diff as unknown as { pickedFiles: Map<string, { path: string; fileName: string; fileKind: string; solutionId?: string }> }).pickedFiles
    picked.set('file-a', { path: '/a/Main.dtsx', fileName: 'Main.dtsx', fileKind: 'package', solutionId: 'sol-A' })
    picked.set('file-b', { path: '/b/Main.dtsx', fileName: 'Main.dtsx', fileKind: 'package', solutionId: 'sol-B' })
    diff.resetForSolution('sol-A')
    expect(picked.has('file-a')).toBe(false)
    expect(picked.has('file-b')).toBe(true)
  })

  it('scopes search, blueprints, plugins, diff, extensions, and updateSolutionMeta across open solutions and rejects cross-solution mismatches', async () => {
    const { root, mock, trust, session } = createHarness()
    const solA = makeFixtureSolution(root, 'AlphaSln', { projectName: 'AlphaP', targetServerVersion: 'SQLServer2019' })
    const solB = makeFixtureSolution(root, 'BetaSln', { projectName: 'BetaP', targetServerVersion: 'SQLServer2025' })
    mock.setSolutionSpec(solA.slnPath, [{ name: 'AlphaP', relativePath: 'AlphaP/AlphaP.dtproj', projectPath: solA.projPath }])
    mock.setProjectSpec(solA.projPath, { projectName: 'AlphaP', packages: ['Main.dtsx'], targetServerVersion: 'SQLServer2019' })
    mock.setSolutionSpec(solB.slnPath, [{ name: 'BetaP', relativePath: 'BetaP/BetaP.dtproj', projectPath: solB.projPath }])
    mock.setProjectSpec(solB.projPath, { projectName: 'BetaP', packages: ['Main.dtsx'], targetServerVersion: 'SQLServer2025' })

    // Seed distinct blueprint files under AlphaSln vs BetaSln.
    mkdirSync(join(solA.slnDir, '.varia', 'blueprints'), { recursive: true })
    mkdirSync(join(solB.slnDir, '.varia', 'blueprints'), { recursive: true })
    writeFileSync(join(solA.slnDir, '.varia', 'blueprints', 'alpha-bp.varia-bp.json'), JSON.stringify({
      schemaVersion: 1,
      id: 'alpha-bp',
      name: 'Alpha Blueprint',
      scope: 'controlFlow',
      version: '1.0.0',
      description: 'Only in Alpha',
      tags: ['alpha'],
      parameters: [],
      fragment: { kind: 'controlFlow', executables: [], precedenceConstraints: [] }
    }))
    writeFileSync(join(solB.slnDir, '.varia', 'blueprints', 'beta-bp.varia-bp.json'), JSON.stringify({
      schemaVersion: 1,
      id: 'beta-bp',
      name: 'Beta Blueprint',
      scope: 'controlFlow',
      version: '1.0.0',
      description: 'Only in Beta',
      tags: ['beta'],
      parameters: [],
      fragment: { kind: 'controlFlow', executables: [], precedenceConstraints: [] }
    }))

    const snapA = await session.openFromDialogPath(solA.slnPath, undefined, 'add')
    const snapB = await session.openFromDialogPath(solB.slnPath, undefined, 'add')
    const solAId = snapA.solutionId!
    const solBId = snapB.solutionId!
    const projAId = snapA.projects[0]!.id
    const projBId = snapB.projects[0]!.id

    // 1. Search: single-solution vs multi-solution fan-out tagging target.solutionId.
    const singleSearch = await searchSsisSolution(session, { pattern: 'SELECT', solutionId: solAId })
    expect(singleSearch.matches).toHaveLength(1)
    expect(singleSearch.matches[0]?.target.solutionId).toBe(solAId)
    expect(singleSearch.matches[0]?.projectName).toBe('AlphaP')

    const allSearch = await searchSsisSolution(session, { pattern: 'SELECT' })
    expect(allSearch.matches).toHaveLength(2)
    expect(new Set(allSearch.matches.map(m => m.target.solutionId))).toEqual(new Set([solAId, solBId]))

    await expect(searchSsisSolution(session, { pattern: 'SELECT', solutionId: randomUUID() })).rejects.toBeInstanceOf(SsisPathViolationError)

    // 2. Blueprints: isolated strictly per solution root.
    const bpA = await listSsisBlueprints(session, solAId)
    const bpB = await listSsisBlueprints(session, solBId)
    expect(bpA.blueprints.map(b => b.name)).toEqual(['Alpha Blueprint'])
    expect(bpB.blueprints.map(b => b.name)).toEqual(['Beta Blueprint'])

    // 3. Plugins: workspace trust evaluated strictly against target solutionId's canonical root.
    await session.trustWorkspace(undefined, solAId)
    const pluginBackendCalls: Record<string, unknown>[] = []
    const plugins = new SsisPluginsService({
      session: {
        invokeBackend: async (_method, params) => {
          pluginBackendCalls.push(params as Record<string, unknown>)
          return { storeRoot: '/store', currentOs: 'linux', plugins: [] } as never
        },
        getWorkspaceRoot: id => session.getWorkspaceRoot(id)
      },
      trust,
      pickArchivePath: async () => null
    })
    const listA = await plugins.listPlugins({ solutionId: solAId })
    const listB = await plugins.listPlugins({ solutionId: solBId })
    expect(listA.workspaceTrusted).toBe(true)
    expect(listB.workspaceTrusted).toBe(false)
    expect(pluginBackendCalls[0]?.workspaceRoot).toBe(solA.slnDir)
    expect(pluginBackendCalls[1]?.workspaceRoot).toBe(solB.slnDir)
    await expect(plugins.pinPlugin({ id: 'acme-task', version: '1.0.0', solutionId: solBId })).rejects.toThrow(/Restricted/)

    // 4. Diff: rejects cross-solution solutionId + projectId mismatch.
    const diff = new SsisDiffService({
      session,
      gitRunner: {} as never,
      getWindow: () => null
    })
    await expect(diff.getContext(projBId, undefined, solAId)).rejects.toBeInstanceOf(SsisPathViolationError)

    // 5. Extensions: resolves targetServerVersion for non-active Solution A's project via findProjectSummary.
    const listExtMock = vi.fn(async (opts?: { targetBand?: string }) => ({
      supported: true as const,
      targetBand: (opts?.targetBand ?? '16.0') as '15.0' | '16.0' | '17.0',
      fromCache: false,
      extensions: []
    }))
    const extensions = new SsisExtensionsService({
      client: { supported: true, listExtensions: listExtMock as never, clearCache: vi.fn() },
      findProjectSummary: id => session.findProjectSummary(id)
    })
    await extensions.list({ projectId: projAId })
    expect(listExtMock).toHaveBeenCalledWith(expect.objectContaining({ targetBand: '15.0' }))
    expect(session.findProjectSummary(projBId)?.targetServerVersion).toBe('SQLServer2025')

    // 6. updateSolutionMeta: Zod validation + live snapshot propagation onto workspaces[].
    expect(() => ssisUpdateSolutionMetaSchema.parse({ solutionId: solAId, color: 'blue' })).toThrow()
    expect(() => ssisUpdateSolutionMetaSchema.parse({ solutionId: solAId, alias: 'bad\u0007alias' })).toThrow()
    expect(() => ssisUpdateSolutionMetaSchema.parse({ alias: 'missing-id' })).toThrow()

    const updated = await session.updateSolutionMeta(ssisUpdateSolutionMetaSchema.parse({
      solutionId: solAId,
      alias: 'Alpha Prod',
      color: '#3B82F6',
      favorite: true
    }))
    const alphaWs = updated.workspace.workspaces?.find(w => w.solutionId === solAId)
    expect(alphaWs).toMatchObject({ alias: 'Alpha Prod', color: '#3b82f6', favorite: true })
    expect(updated.recent.find(r => r.alias === 'Alpha Prod')).toMatchObject({ color: '#3b82f6', favorite: true, pinned: true })
  })

  it('fails closed with SSIS_HOST_BAND_BUSY when switching Varia.SsisHost targetBand during an active Windows execution and succeeds once idle', async () => {
    const mockScript = resolve('tests/fixtures/ssis-host-mock.mjs')
    const spec: SsisHostSpawnSpec = {
      command: process.execPath,
      args: ['--disable-warning=ExperimentalWarning', mockScript, 'ok'],
      cwd: process.cwd(),
      packaged: false
    }
    const supervisor = new SsisHostSupervisor(spec, { platform: 'win32' })
    supervisors.push(supervisor)

    // Start on band 15.0 and launch a paused execution so ssisHost.exec.run stays active in flight.
    const probe15 = await supervisor.probe('15.0')
    expect(probe15.supported).toBe(true)
    expect(supervisor.currentGeneration).toBe(1)

    const pkgXml = '<DTS:Executable DTS:ObjectName="BandPkg" DTS:DTSID="{11111111-1111-1111-1111-111111111111}"><DTS:Executable DTS:ObjectName="Task1" DTS:DTSID="{22222222-2222-2222-2222-222222222222}"/></DTS:Executable>'
    let onPaused!: () => void
    const pausedPromise = new Promise<void>(r => { onPaused = r })
    const runId = 'run-band-15'

    const runPromise = supervisor.request('ssisHost.exec.run', {
      runId,
      scope: 'package',
      packageXmlBase64: Buffer.from(pkgXml, 'utf8').toString('base64'),
      trusted: true,
      pauseAtStart: true,
      targetBand: '15.0'
    }, {
      targetBand: '15.0',
      onEvent: payload => {
        if ((payload as { type?: string })?.type === 'execution.paused') onPaused()
      }
    })

    await pausedPromise
    expect(supervisor.hasActiveExecution).toBe(true)

    // Cross-band request to 17.0 while 15.0 execution is active MUST fail closed with SSIS_HOST_BAND_BUSY
    // without retiring or killing generation 1.
    await expect(supervisor.probe('17.0')).rejects.toMatchObject({ code: 'SSIS_HOST_BAND_BUSY' })
    expect(supervisor.currentGeneration).toBe(1)
    expect(supervisor.hasActiveExecution).toBe(true)

    // Stop the active 15.0 run cleanly.
    const stopRes = await supervisor.request('ssisHost.exec.stop', { runId }, { targetBand: '15.0' })
    expect(stopRes.stopped).toBe(true)
    const runRes = await runPromise
    expect(runRes.status).toBe('cancelled')
    expect(supervisor.hasActiveExecution).toBe(false)

    // Now that the host is idle, switching to band 17.0 retires generation 1 and succeeds cleanly.
    const probe17 = await supervisor.probe('17.0')
    expect(probe17.supported && probe17.runtime.includes('17.0')).toBe(true)
    expect(supervisor.currentGeneration).toBe(2)
  })

  it('honors pathsRefused (smokeProfile) on ssis-recent.json v2 when opening solutions in SsisStudioSessionService', async () => {
    const dir = makeTempDir('varia-smoke-recent-')
    const recentPath = join(dir, 'ssis-recent.json')
    const planted = JSON.stringify({
      version: 1,
      entries: [{ path: '/victim/secret.sln', kind: 'sln', openedAt: '2026-12-01T00:00:00.000Z', pinned: true }]
    })
    await writeFile(recentPath, planted, 'utf8')

    const store = new SsisRecentStore(recentPath, { smokeProfile: '/tmp/varia-smoke-profile' })
    await store.load()
    expect(store.list()).toEqual([])
    await store.add({ path: '/tmp/smoke.dtsx', kind: 'dtsx' })
    expect(store.list()).toHaveLength(1)
    expect(await readFile(recentPath, 'utf8')).toBe(planted)
  })
})
