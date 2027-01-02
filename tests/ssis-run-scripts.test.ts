import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SsisDeployCoordinator } from '../src/main/ssis-studio/deploy-handlers'
import { asFailure } from '../src/main/ssis-studio/failure'
import { SsisDiagnosticsService } from '../src/main/ssis-studio/diagnostics'
import { SsisExecutionService } from '../src/main/ssis-studio/execution'
import type { SsisStudioSessionService } from '../src/main/ssis-studio/session'
import { SsisBackendRequestTracker } from '../src/main/ssis-studio/session/request-tracker'
import type { SsisTargetServerVersion } from '../src/shared/ssis-studio/contracts'
import type { SsisStudioCompiledScriptRef } from '../src/shared/ssis-studio/deploy'
import type { SsisScriptBuildResult } from '../src/shared/ssis-studio/scripts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function setup(standalone: boolean, tier: 'tierA' | 'tierB' = 'tierA', targetServerVersion?: SsisTargetServerVersion) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'varia-run-')))
  roots.push(root)
  const dir = join(root, 'ETL')
  const sourcePath = 'scripts/Task'
  const source = join(root, sourcePath, 'ScriptMain.cs')
  const vstaProjectName = 'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  mkdirSync(dir)
  mkdirSync(join(root, sourcePath), { recursive: true })
  writeFileSync(source, 'first')
  const packageName = 'Daily.dtsx'
  const packagePath = join(dir, packageName)
  writeFileSync(packagePath, '<Executable />')
  const projectPath = join(dir, 'ETL.dtproj')
  if (!standalone) writeFileSync(projectPath, '<Project />')
  const target = {
    canonicalRoot: root, canonicalPath: packagePath, packageId: 'daily', solutionSessionId: 'session',
    relativePath: standalone ? 'ETL/Daily.dtsx' : packageName,
    ...(!standalone ? { projectId: 'etl', projectKey: 'etl-key' } : {})
  }
  const projectKey = target.projectKey ?? 'standalone:daily'
  const packages = [{ id: target.packageId, name: packageName, relativePath: target.relativePath }]
  const calls = new Map<string, string[] | null>([[packageName, []]])
  const addPackage = (name: string, children: string[]) => {
    packages.unshift({ id: name, name, relativePath: name })
    calls.set(name, children)
    writeFileSync(join(dir, name), '<Executable />')
  }
  const resolveConnectionProject = (projectId: string) => {
    expect(projectId).toBe(standalone ? target.packageId : target.projectId)
    return {
      ...target, canonicalPath: standalone ? packagePath : projectPath, isStandalone: standalone,
      projectId, projectKey,
      packages
    }
  }
  const scripts = [{ targetId: 'task', displayName: 'Audit', externalized: true, isLinked: false, sourcePath, vstaProjectName, tier, targetServerVersion }]
  const onStage = vi.fn()
  const workerAssemblyName = vstaProjectName + '.Worker'
  const references = { available: tier === 'tierA' }
  const build = vi.fn(async (request: { stagingDir: string; buildId: string; buildShim?: boolean }): Promise<SsisScriptBuildResult> => {
    const { stagingDir, buildId, buildShim } = request
    const text = readFileSync(source, 'utf8')
    const result = { buildId, durationMs: 1, stdout: '', stderr: '', outputTruncated: false, diagnostics: [] }
    if (text === 'broken') return { ...result, ok: false, error: 'CS1002' }
    const assembly = scripts.find(s => s.targetId === basename(stagingDir))!.vstaProjectName
    writeFileSync(join(stagingDir, (tier === 'tierB' ? workerAssemblyName : assembly) + '.dll'), text)
    if (buildShim) writeFileSync(join(stagingDir, vstaProjectName + '.dll'), 'proxy')
    return { ...result, ok: true }
  })
  const materialize = vi.fn((refs: readonly SsisStudioCompiledScriptRef[]) => {
    expect(refs).toMatchObject(scripts.map(s => ({ packageName, targetId: s.targetId, assemblyName: s.vstaProjectName })))
    return Buffer.concat(refs.map(ref => readFileSync(ref.assemblyPath)))
  })
  const invokeBackend = vi.fn(async (method: string, params: Record<string, unknown>, _requestId?: string) => {
    if (method === 'ssisStudio.scripts.inspect' && params.packagePath !== packagePath) {
      const file = basename(String(params.packagePath))
      if (file === 'Broken.dtsx') throw new Error('Unbuildable sibling')
      return { scripts: [], projectCalls: calls.get(file) }
    }
    if (method === 'ssisStudio.scripts.inspect' || method.startsWith('ssisStudio.scripts.stage')) {
      expect(params).toMatchObject({ packagePath, projectKey, solutionSessionId: target.solutionSessionId })
    }
    switch (method) {
      case 'ssisStudio.portability.analyze': return { summary: { hybridEligible: true, hybridLeafNodeIds: ['windows-only'] } }
      case 'ssisStudio.scripts.inspect':
        return { scripts: scripts.map(script => ({ ...script, kind: 'scriptTask', sharedLibraries: [] })),
          projectCalls: calls.get(packageName), fileSha256: createHash('sha256').update(readFileSync(packagePath)).digest('hex') }
      case 'ssisStudio.scripts.stageTierA':
      case 'ssisStudio.scripts.stageTierB': {
        const stagingDir = join(String(params.stagingRoot), String(params.targetId))
        mkdirSync(stagingDir)
        onStage()
        return {
          stagingDir, outputDir: stagingDir, workerOutputDir: stagingDir, shimOutputDir: stagingDir,
          vstaProjectName: params.vstaProjectNameOverride,
          missingReferences: references.available ? [] : ['ScriptTask']
        }
      }
      case 'ssisStudio.scripts.finalizeTierA': return { assemblyName: params.vstaProjectName }
      case 'ssisStudio.scripts.finalizeTierB': return { workerAssemblyName, shimCompiled: Boolean(params.shimOutputDir) }
      case 'ssisStudio.buildIspac': return { stagedBinDirectory: dir }
      case 'ssisStudio.readPackageXml':
        expect(params).toMatchObject({ packagePath, projectKey, solutionSessionId: target.solutionSessionId, useConnectionPasswords: true })
        return { packageName, packageXml: materialize(params.compiledScripts as SsisStudioCompiledScriptRef[]).toString() }
      case 'ssisStudio.diagnostics.buildValidationProjectStream': {
        expect(params).toMatchObject({ packagePath, projectKey, solutionSessionId: target.solutionSessionId, useConnectionPasswords: true })
        const bytes = materialize(params.compiledScripts as SsisStudioCompiledScriptRef[])
        return {
          packageEntryName: packageName, chunked: false, totalBytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'), ispacBase64: bytes.toString('base64')
        }
      }
      default: throw new Error('Unexpected call ' + method)
    }
  })
  const requests = new SsisBackendRequestTracker({ request: vi.fn() })
  const cancelBuild = vi.fn(async (_buildId: string) => true)
  const resolvePackageTarget = vi.fn(() => target)
  const session = {
    resolvePackageTarget, resolveConnectionProject, invokeBackend,
    isRequestCancelled: requests.isRequestCancelled.bind(requests),
    registerCancelHook: requests.registerCancelHook.bind(requests)
  } as unknown as SsisStudioSessionService
  const trust = { isTrusted: vi.fn().mockResolvedValue(true) }
  const coordinator = new SsisDeployCoordinator({
    session, trust, bundledSdkDir: dir, buildRunner: { runTierABuild: build, runTierBBuild: build, cancel: cancelBuild }
  })
  const compileScripts = vi.fn(coordinator.compileForExecution.bind(coordinator))
  const provider = vi.fn().mockReturnValue({ kind: 'localWindows', targetId: 'local' })
  const router = { resolveExecutableProvider: provider, resolveProvider: provider }
  // Capture what the host receives before the main process zeroes the project bytes.
  const received: string[] = []
  const send = vi.fn().mockImplementation(async ({ ispacBytes, packageXml }: { ispacBytes?: Buffer; packageXml?: string }) => {
    received.push(ispacBytes?.toString() ?? packageXml ?? '')
    return { supported: true }
  })
  const execution = new SsisExecutionService({
    session, trust, compileScripts, router,
    client: { supported: true, start: send, getActiveRuns: () => [], stop: vi.fn(), resume: vi.fn(), reset: vi.fn() }
  })
  const diagnostics = new SsisDiagnosticsService({
    session, trust, compileScripts, router,
    validateClient: { supported: true, validateProject: send, validateStandalone: send }
  })
  const run = () => execution.start({ packageId: target.packageId, scope: 'package' })
  const validate = () => diagnostics.validatePackage({ packageId: target.packageId, requestId: 'validation' })
  return {
    buildProject: () => coordinator.buildIspac({ projectId: 'etl' }),
    run, validate, provider, build, source, root, materialize, received, invokeBackend, compileScripts, target, trust,
    requests, cancelBuild, references, scripts, onStage, resolvePackageTarget, send, coordinator, calls, addPackage
  }
}

describe('SSIS Run and Validate script builds', () => {
  it.each(['localWindows', 'localCrossPlatform'])('builds only called packages for Run and Validate on %s', async kind => {
    const f = setup(false)
    f.provider.mockReturnValue({ kind, targetId: 'local' })
    f.addPackage('Broken.dtsx', [])
    f.addPackage('Child.dtsx', ['Leaf.dtsx'])
    f.addPackage('Leaf.dtsx', ['Daily.dtsx'])
    f.calls.set('Daily.dtsx', ['CHILD.dtsx', 'Child.dtsx'])
    await f.run()
    await f.validate()
    expect(f.send).toHaveBeenCalledTimes(2)
    expect(f.invokeBackend.mock.calls.filter(([m, p]) =>
      m === 'ssisStudio.scripts.inspect' && basename(String(p.packagePath)) === 'Leaf.dtsx')).toHaveLength(2)
    expect(await f.coordinator.executionScriptSources('daily')).toEqual(['scripts/Task'])
    f.calls.set('Leaf.dtsx', ['Broken.dtsx'])
    await expect(f.run()).rejects.toThrow('Unbuildable sibling')
    f.calls.set('Daily.dtsx', null)
    await expect(f.validate()).rejects.toThrow('Unbuildable sibling')
    expect(f.send).toHaveBeenCalledTimes(2)
  })

  it.each(['tierA', 'tierB'] as const)('returns compiler diagnostics for a failed %s build before Run or Validate', async tier => {
    const f = setup(false, tier)
    f.references.available = false
    f.build.mockImplementation(async ({ buildId, stagingDir }) => ({
      ok: false, buildId, code: 'BUILD_FAILED', error: 'Exit code 1', durationMs: 1, stdout: 'private log',
      stderr: '', outputTruncated: false, diagnostics: [
        { severity: 'warning', code: 'CS0168', message: 'Unused variable.' },
        { severity: 'error', code: 'CS1002', file: join(stagingDir, tier === 'tierB' ? 'worker' : '', 'src', 'Nested', 'src', 'Bad.cs'), line: 13, column: 7, message: 'Semicolon expected.' },
        { severity: 'error', code: 'CS1002', file: 'src/src/Bad.cs', line: 1, message: 'Expected.' },
        { severity: 'error', code: 'CS1002', file: 'shared/lib0_name/src/src/Lib.cs', line: 5, message: 'Expected.' }
      ]
    }))
    for (const action of [f.run, f.validate]) {
      const reply = await action().then(() => { throw new Error('Expected a build failure') }, error => asFailure(error, 'Failed'))
      expect(reply).toMatchObject({
        ok: false, error: expect.stringMatching(/CS1002.*Nested\/src\/Bad.cs.*13,7.*Semicolon expected/),
        details: { scriptDiagnostics: [{ severity: 'warning' }, {
          source: 'build', severity: 'error', code: 'CS1002', scriptLocation: {
            file: 'Nested/src/Bad.cs', line: 13, column: 7,
            script: { packageId: 'daily', projectId: 'etl', sourcePath: 'scripts/Task', targetId: 'task' }
          }
        }, { scriptLocation: { file: 'src/Bad.cs' } }, { scriptLocation: { file: 'src/Lib.cs' } }] }
      })
      if (tier === 'tierB') expect(reply).toMatchObject({ error: expect.stringContaining("local Tier B script 'Audit'") })
      expect(JSON.stringify(reply)).not.toMatch(/private log|build-staging|Install SQL Server|Exit code/)
    }
    expect(f.send).not.toHaveBeenCalled()
  })

  it('allows local Windows fallback without sharing those DLLs with an exact-target build', async () => {
    const f = setup(false)
    await f.run()
    await f.validate()
    expect(f.build).toHaveBeenCalledTimes(1)
    f.provider.mockReturnValue({ kind: 'remoteWindows', targetId: 'remote' })
    await f.run()
    expect(f.send.mock.calls.at(-1)?.[0]).toMatchObject({ isolateWindowsHost: false })
    const stages = f.invokeBackend.mock.calls.filter(([method]) => method === 'ssisStudio.scripts.stageTierA')
    expect(stages.map(([, params]) => params.allowInstalledFallback)).toEqual([true, undefined])
    expect(f.build).toHaveBeenCalledTimes(2)
    f.references.available = false
    writeFileSync(f.source, 'broken')
    await expect(f.validate()).rejects.toThrow(/Install SQL Server 2022 Integration Services.*CS1002/)
  })

  it.each(['project', 'standalone'])('passes current compiled scripts to the %s snapshot and reuses unchanged builds', async kind => {
    const f = setup(kind === 'standalone')
    await f.run()
    await f.validate()
    expect(f.compileScripts).toHaveBeenCalledWith(f.target, 'localWindows')
    expect(f.compileScripts).toHaveBeenCalledWith(f.target, 'localWindows', 'validation')
    expect(f.build).toHaveBeenCalledTimes(1)
    expect(f.received).toEqual(['first', 'first'])
    writeFileSync(f.source, 'edited')
    await f.validate()
    await f.run()
    expect(f.build).toHaveBeenCalledTimes(2)
    expect(f.received).toEqual(['first', 'first', 'edited', 'edited'])
    expect(f.send.mock.calls[0]?.[0]).toMatchObject({ isolateWindowsHost: true })
    expect(f.send.mock.calls[3]?.[0]).toMatchObject({ isolateWindowsHost: true })
    const snapshot = kind === 'project' ? 'ssisStudio.diagnostics.buildValidationProjectStream' : 'ssisStudio.readPackageXml'
    expect(f.invokeBackend.mock.calls.filter(([method]) => method === snapshot)).toHaveLength(4)
    expect(readdirSync(join(f.root, '.varia', 'build-staging'))).toEqual([])

    writeFileSync(f.source, 'broken')
    await expect(f.run()).rejects.toThrow(/CS1002/)
    await expect(f.validate()).rejects.toThrow(/CS1002/)
    expect(f.materialize).toHaveBeenCalledTimes(4)
    expect(f.received).toHaveLength(4)
    expect(readdirSync(join(f.root, '.varia', 'build-staging'))).toEqual([])
  })

  it('uses the inspected target version for both the standalone build and the Run and Validate hosts', async () => {
    const f = setup(true, 'tierA', 'SQLServer2025')
    await f.run()
    await f.validate()
    const stages = f.invokeBackend.mock.calls.filter(([method]) => method === 'ssisStudio.scripts.stageTierA')
    expect(stages.map(([, params]) => params)).toMatchObject([{
      targetServerVersion: 'SQLServer2025', targetServerVersionOverride: 'SQLServer2025'
    }])
    expect(f.send.mock.calls.map(([input]) => input.targetBand)).toEqual(['17.0', '17.0'])
  })

  it('does not run a stale binary substituted in the cache', async () => {
    const f = setup(false)
    await f.run()
    const cache = join(f.root, '.varia', 'script-cache')
    const folder = join(cache, readdirSync(cache)[0])
    writeFileSync(join(folder, readdirSync(folder)[0]), 'old binary')
    await f.run()
    expect(f.received).toEqual(['first', 'first'])
    expect(f.build).toHaveBeenCalledTimes(2)
  })

  it('uses the standalone package version even for a shared script listed before the local script', async () => {
    const f = setup(true, 'tierA', 'SQLServer2025')
    f.scripts.unshift({ ...f.scripts[0], targetId: 'shared', targetServerVersion: undefined, vstaProjectName: 'ST_' + 'b'.repeat(32) })
    await f.run()
    const stages = f.invokeBackend.mock.calls.filter(([method]) => method === 'ssisStudio.scripts.stageTierA')
    expect(stages.map(([, params]) => params.targetServerVersion)).toEqual(['SQLServer2025', 'SQLServer2025'])
    f.scripts[0].targetServerVersion = 'SQLServer2019'
    await expect(f.validate()).rejects.toThrow(/different versions/)
    expect(f.send).toHaveBeenCalledTimes(1)
  })

  it('refuses stale manifest options if a later script changed during an earlier build', async () => {
    const f = setup(false)
    f.scripts.push({ ...f.scripts[0], targetId: 'second', vstaProjectName: 'ST_' + 'c'.repeat(32) })
    f.onStage.mockImplementationOnce(() => { f.scripts[1].targetServerVersion = 'SQLServer2025' })
    await expect(f.run()).rejects.toThrow(/changed/i)
    expect(f.materialize).not.toHaveBeenCalled()
  })

  it('rebuilds an unchanged source when only its package metadata changes', async () => {
    const f = setup(false)
    await f.run()
    writeFileSync(f.target.canonicalPath, '<Executable Description="updated" />')
    await f.validate()
    await f.run()
    const paths = f.materialize.mock.calls.map(([refs]) => refs[0].assemblyPath)
    expect(paths[1]).not.toBe(paths[0])
    expect(paths[2]).toBe(paths[1])
    expect(f.build).toHaveBeenCalledTimes(2)
    expect(f.received).toEqual(['first', 'first', 'first'])
  })

  it('rejects a source edit during staging and never serves that DLL for the original source', async () => {
    const f = setup(false)
    f.onStage.mockImplementationOnce(() => writeFileSync(f.source, 'changed during staging'))
    await expect(f.run()).rejects.toThrow(/changed/i)
    expect(f.materialize).not.toHaveBeenCalled()
    expect(f.received).toEqual([])
    expect(readdirSync(join(f.root, '.varia', 'build-staging'))).toEqual([])
    writeFileSync(f.source, 'first')
    await f.validate()
    expect(f.onStage).toHaveBeenCalledTimes(2)
    expect(f.received).toEqual(['first'])
  })

  it('keeps every DLL readable until the project snapshot is built, then prunes to the cache limit', async () => {
    const f = setup(false)
    for (let i = 1; i < 68; i++) {
      f.scripts.push({ ...f.scripts[0], targetId: 'task' + i, vstaProjectName: 'ST_' + String(i).padStart(32, '0') })
    }
    await f.run()
    expect(f.build).toHaveBeenCalledTimes(68)
    expect(f.received).toEqual(['first'.repeat(68)])
    await vi.waitFor(() => expect(readdirSync(join(f.root, '.varia', 'script-cache'))).toHaveLength(64))
  })

  it('refuses a validation snapshot when the workspace is replaced while staging', async () => {
    const f = setup(true)
    f.onStage.mockImplementationOnce(() => f.resolvePackageTarget.mockReturnValue({ ...f.target, solutionSessionId: 'reopened' }))
    await expect(f.validate()).rejects.toMatchObject({ code: 'BUILD_CANCELLED' })
    expect(f.materialize).not.toHaveBeenCalled()
    expect(f.received).toEqual([])
  })

  it('retries a cached Tier B worker on Windows and blocks Run and Validate until its proxy builds', async () => {
    const f = setup(false, 'tierB')
    f.provider.mockReturnValue({ kind: 'localCrossPlatform', targetId: 'dotnet' })
    await f.run()
    expect(f.received).toEqual(['first'])
    f.provider.mockReturnValue({ kind: 'localWindows', targetId: 'win' })
    await expect(f.run()).rejects.toThrow(/proxy/i)
    await expect(f.validate()).rejects.toThrow(/proxy/i)
    const stages = f.invokeBackend.mock.calls.filter(([method]) => method === 'ssisStudio.scripts.stageTierB')
    expect(stages.map(([, params]) => params.allowUserKeyForLocalHost)).toEqual([undefined, true, true])
    expect(stages.map(([, params]) => params.bundleWorker)).toEqual([undefined, true, true])
    expect(stages.map(([, params]) => params.allowInstalledFallback)).toEqual([undefined, true, true])
    expect(f.build).toHaveBeenCalledTimes(3)
    expect(f.materialize).toHaveBeenCalledTimes(1)
    expect(f.received).toEqual(['first'])

    f.references.available = true
    await f.run()
    await f.validate()
    expect(f.build).toHaveBeenCalledTimes(4)
    expect(f.build).toHaveBeenLastCalledWith(expect.objectContaining({ buildShim: true }))
    expect(f.received).toEqual(['first', 'proxy', 'proxy'])
  })

  it.each(['project', 'standalone'])('isolates the %s Hybrid Split proxy from deployment, remote and fallback builds', async kind => {
    const f = setup(kind === 'standalone', 'tierB')
    f.references.available = true
    f.provider.mockReturnValue({ kind: 'remoteWindows', targetId: 'remote' })
    await f.run()
    f.provider.mockReturnValue({ kind: 'hybridSplit', targetId: 'hybrid', remoteHostLabel: 'Windows' })
    await f.run()
    await f.validate()
    f.provider.mockReturnValue({ kind: 'localWindows', targetId: 'win' })
    await f.run()
    if (kind === 'project') await f.buildProject()
    const stages = f.invokeBackend.mock.calls.filter(([method]) => method === 'ssisStudio.scripts.stageTierB')
    expect(stages.map(([, params]) => params.bundleWorker)).toEqual([undefined, true, true])
    expect(stages.map(([, params]) => params.allowInstalledFallback)).toEqual([undefined, undefined, true])
    expect(stages.map(([, params]) => params.allowUserKeyForLocalHost)).toEqual([undefined, undefined, true])
    expect(f.build.mock.calls.map(([request]) => request.buildShim)).toEqual([true, true, true])
    expect(f.received).toEqual(['proxy', 'proxy', 'proxy', 'proxy'])
    const paths = f.materialize.mock.calls.map(([refs]) => refs[0].assemblyPath)
    expect(new Set(paths).size).toBe(3)
    expect(paths[2]).toBe(paths[1])
    if (kind === 'project') {
      const project = f.invokeBackend.mock.calls.find(([method]) => method === 'ssisStudio.buildIspac')![1]
      expect((project.compiledScripts as SsisStudioCompiledScriptRef[])[0].assemblyPath).toBe(paths[0])
    }
  })

  it('requires exact references and a framework-dependent worker before sending a Hybrid Split snapshot', async () => {
    const f = setup(false, 'tierB')
    f.provider.mockReturnValue({ kind: 'hybridSplit', targetId: 'hybrid', remoteHostLabel: 'Windows' })
    await expect(f.run()).rejects.toThrow(/matching SSIS references/)
    f.references.available = true
    Object.assign(f.scripts[0], { runtimeDeployment: 'selfContained' })
    await expect(f.run()).rejects.toThrow(/framework-dependent/)
    await expect(f.validate()).rejects.toThrow(/framework-dependent/)
    expect(f.build).not.toHaveBeenCalled()
    expect(f.materialize).not.toHaveBeenCalled()
    expect(f.received).toHaveLength(0)
  })

  it('runs the Tier B worker directly on Local .NET even with SSIS installed', async () => {
    const f = setup(false, 'tierB')
    f.references.available = true
    f.provider.mockReturnValue({ kind: 'localCrossPlatform', targetId: 'dotnet' })
    await f.run()
    await f.validate()
    expect(f.build).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ buildShim: false }))
    expect(f.received).toEqual(['first', 'first'])
    await f.buildProject()
    expect(f.build).toHaveBeenCalledTimes(2)
    expect(f.build).toHaveBeenLastCalledWith(expect.objectContaining({ buildShim: true }))
    const project = f.invokeBackend.mock.calls.find(([method]) => method === 'ssisStudio.buildIspac')![1]
    expect(f.materialize(project.compiledScripts as SsisStudioCompiledScriptRef[]).toString()).toBe('proxy')
    f.provider.mockReturnValue({ kind: 'localWindows', targetId: 'win' })
    await f.run()
    expect(f.build).toHaveBeenCalledTimes(3)
    expect(f.build).toHaveBeenLastCalledWith(expect.objectContaining({ buildShim: true }))
    expect(f.received.at(-1)).toBe('proxy')
  })

  it('describes Tier B build failures as local or linked according to the inspected binding', async () => {
    const f = setup(false, 'tierB')
    f.provider.mockReturnValue({ kind: 'localCrossPlatform', targetId: 'dotnet' })
    writeFileSync(f.source, 'broken')
    await expect(f.run()).rejects.toThrow(/local Tier B script 'Audit'/)
    f.scripts[0].isLinked = true
    await expect(f.run()).rejects.toThrow(/linked Tier B script 'Audit'/)
    expect(f.received).toEqual([])
  })

  it('checks trust and validation cancellation before inspecting sources or starting a build', async () => {
    const f = setup(true)
    f.trust.isTrusted.mockResolvedValue(false)
    await expect(f.run()).rejects.toThrow(/trust/i)
    await expect(f.validate()).rejects.toThrow(/trust/i)
    expect(f.compileScripts).not.toHaveBeenCalled()
    f.trust.isTrusted.mockResolvedValue(true)
    f.requests.cancel(['validation'])
    await expect(f.validate()).rejects.toMatchObject({ code: 'BUILD_CANCELLED' })
    expect(f.invokeBackend).not.toHaveBeenCalled()
    expect(f.build).not.toHaveBeenCalled()
    expect(f.received).toEqual([])
  })

  it('stops before creating a snapshot if workspace trust was revoked during compilation', async () => {
    const f = setup(false)
    f.trust.isTrusted.mockImplementation(async () => f.build.mock.calls.length === 0)
    await expect(f.run()).rejects.toMatchObject({ code: 'BUILD_CANCELLED' })
    expect(f.build).toHaveBeenCalledTimes(1)
    expect(f.materialize).not.toHaveBeenCalled()
    expect(f.received).toEqual([])
  })

  it('cancels the running compiler for the validation request and removes its staging files', async () => {
    const f = setup(false)
    f.build.mockImplementationOnce(async ({ buildId }) => {
      f.requests.cancel(['validation'])
      expect(f.cancelBuild).toHaveBeenCalledWith(buildId)
      return {
        buildId, ok: false, code: 'BUILD_CANCELLED', error: 'Canceled', durationMs: 1,
        stdout: '', stderr: '', outputTruncated: false, diagnostics: []
      }
    })
    await expect(f.validate()).rejects.toMatchObject({ code: 'BUILD_CANCELLED' })
    expect(f.materialize).not.toHaveBeenCalled()
    expect(f.received).toEqual([])
    expect(readdirSync(join(f.root, '.varia', 'build-staging'))).toEqual([])
  })
})
