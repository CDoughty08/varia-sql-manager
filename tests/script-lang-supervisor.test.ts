import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn as nodeSpawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ScriptLangSupervisor, scriptLangSpawnSpec, type ScriptLangSpawnSpec } from '../src/main/ssis-lang-host'
import { runWillQuitShutdown } from '../src/main/ssis-host/shutdown'
import { SsisScriptEditorHost } from '../src/main/ssis-studio/script-lang-ipc'
import { SsisWorkspaceRegistry } from '../src/main/ssis-workspace-registry'
import { classifyVitestIsolation, classifyVitestOsScope } from '../scripts/vitest-scope.mjs'
import { needsBackend } from '../scripts/check.mjs'

const mockScript = resolve('tests/fixtures/script-lang-mock.mjs')

function mockSpec(mode = 'ok'): ScriptLangSpawnSpec {
  return {
    command: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', mockScript, mode],
    cwd: process.cwd(),
    packaged: false
  }
}

const supervisors: ScriptLangSupervisor[] = []
const tempDirs: string[] = []

function track(supervisor: ScriptLangSupervisor): ScriptLangSupervisor {
  supervisors.push(supervisor)
  return supervisor
}

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map(s => s.stop()))
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('ScriptLangSupervisor (Node mock sidecar)', () => {
  it('starts in Standby (0 MB) with zero spawned processes until first C# script edit', async () => {
    let spawns = 0
    const supervisor = track(new ScriptLangSupervisor(mockSpec('ok'), {
      spawn: ((...args: Parameters<typeof nodeSpawn>) => {
        spawns++
        return nodeSpawn(...args)
      }) as typeof nodeSpawn
    }))
    expect(supervisor.state).toEqual({ status: 'standby' })
    expect(supervisor.current).toBeUndefined()
    expect(spawns).toBe(0)

    await supervisor.stop()
    expect(spawns).toBe(0)
    expect(supervisor.state).toEqual({ status: 'stopped' })
  })

  it('speaks Protocol v2 lazily, supports full Roslyn session lifecycle, and enforces generation fencing', async () => {
    const supervisor = track(new ScriptLangSupervisor(mockSpec('ok')))
    const health = await supervisor.request('scriptLang.health', {})
    expect(health.analyzersEnabled).toBe(false)
    expect(supervisor.currentGeneration).toBe(1)

    const opened = await supervisor.request('scriptLang.openSession', {
      projectName: 'FetchPartnerCsv',
      files: [{ relativePath: 'ScriptMain.cs', content: 'public class ScriptMain {}' }],
      sharedLibraries: [
        {
          projectId: 'lib_SharedTax',
          name: 'SharedTax',
          rootRelativePath: 'shared/SharedTax',
          files: [{ relativePath: 'TaxCalculator.cs', content: 'public static class TaxCalculator {}' }]
        }
      ]
    })
    expect(opened.fileCount).toBe(2)
    expect(opened.sharedLibraryCount).toBe(1)

    const updated = await supervisor.request('scriptLang.updateDocument', {
      sessionId: opened.sessionId,
      projectId: 'primary',
      relativePath: 'ScriptMain.cs',
      content: 'class ScriptMain { void M() { _ = undefinedSymbol; } }'
    }, { generation: 1 })
    expect(updated.version).toBe(2)

    const diags = await supervisor.request('scriptLang.diagnostics', { sessionId: opened.sessionId }, { generation: 1 })
    expect(diags.items.some(d => d.id === 'CS0103')).toBe(true)

    const complete = await supervisor.request('scriptLang.complete', {
      sessionId: opened.sessionId,
      projectId: 'primary',
      relativePath: 'ScriptMain.cs',
      line: 1,
      column: 5
    }, { generation: 1 })
    expect(complete.items.some(i => i.label === 'ComputeTax')).toBe(true)

    const hover = await supervisor.request('scriptLang.hover', {
      sessionId: opened.sessionId,
      projectId: 'primary',
      relativePath: 'ScriptMain.cs',
      line: 1,
      column: 5
    }, { generation: 1 })
    expect(hover.found).toBe(true)
    expect(hover.signature).toContain('ComputeTax')

    const def = await supervisor.request('scriptLang.definition', {
      sessionId: opened.sessionId,
      projectId: 'primary',
      relativePath: 'ScriptMain.cs',
      line: 1,
      column: 5
    }, { generation: 1 })
    expect(def.found).toBe(true)
    expect(def.projectId).toBe('lib_SharedTax')
    expect(def.relativePath).toBe('TaxCalculator.cs')

    // Stale generation fence must reject immediately.
    await expect(supervisor.request('scriptLang.health', {}, { generation: 99 })).rejects.toMatchObject({ code: 'HOST_LOST' })

    const closed = await supervisor.request('scriptLang.closeSession', { sessionId: opened.sessionId }, { generation: 1 })
    expect(closed.closed).toBe(true)

    const migrated = await supervisor.request('scriptLang.migrateTierB', {
      kind: 'scriptTask',
      files: [{ relativePath: 'ScriptMain.cs', content: 'public class ScriptMain : VSTARTScriptObjectModelBase {}' }]
    }, { generation: 1 })
    expect(migrated.canMigrate).toBe(true)
    expect(migrated.files[0]?.changed).toBe(true)
    expect(migrated.files[0]?.migratedContent).toContain('VariaScriptTask')
  })

  it('recovers cleanly from crashes via standby and trips crash-loop circuit breaker after repeated losses', async () => {
    const supervisor = track(new ScriptLangSupervisor(mockSpec('crash-on-request'), {
      policy: { breakerLosses: 2, breakerWindowMs: 60_000, resetAfterMs: 60_000 }
    }))

    await expect(supervisor.request('scriptLang.health', {})).rejects.toMatchObject({ code: 'HOST_LOST' })
    expect(supervisor.state).toEqual({ status: 'standby' })

    await expect(supervisor.request('scriptLang.health', {})).rejects.toMatchObject({ code: 'HOST_LOST' })
    expect(supervisor.state.status).toBe('failed')
    if (supervisor.state.status === 'failed') expect(supervisor.state.reason).toBe('crashLoop')

    await supervisor.restart()
    expect(supervisor.state).toEqual({ status: 'standby' })
  })

  it('fails closed as incompatible when sidecar HELLO misses a required scriptLang method', async () => {
    const supervisor = track(new ScriptLangSupervisor(mockSpec('missing-method')))
    await expect(supervisor.request('scriptLang.health', {})).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE' })
    expect(supervisor.state.status).toBe('failed')
    if (supervisor.state.status === 'failed') expect(supervisor.state.reason).toBe('incompatible')
  })

  it('stops ScriptLangSupervisor unconditionally in runWillQuitShutdown even when backend is absent', async () => {
    const events: string[] = []
    const shutdown = runWillQuitShutdown({
      stopBackend: undefined,
      stopSsisHost: undefined,
      stopScriptLang: async () => { events.push('stopScriptLang') },
      stopScriptBuilds: undefined,
      preventDefault: () => events.push('preventDefault'),
      releaseSingleInstanceLock: () => events.push('releaseLock'),
      flushWindowTracker: async () => { events.push('flushWindowTracker') },
      markStopped: () => events.push('markStopped'),
      installArmedUpdate: async () => { events.push('installArmedUpdate') },
      exit: code => events.push(`exit:${code}`)
    })
    expect(shutdown).toBeDefined()
    await shutdown
    expect(events).toContain('stopScriptLang')
    expect(events.indexOf('stopScriptLang')).toBeLessThan(events.indexOf('installArmedUpdate'))
    expect(events.at(-1)).toBe('exit:0')
  })

  it('scrubs SQL/Entra/BigQuery secrets from ScriptLangHost environment and resolves packaged vs dev paths', () => {
    const devSpec = scriptLangSpawnSpec({
      packaged: false,
      root: '/repo',
      resourcesPath: '/res',
      platform: 'linux',
      smokeTest: false,
      env: {
        PATH: '/usr/bin',
        VARIA_TEST_SQL_PASSWORD: 'secret',
        AZURE_CLIENT_SECRET: 'secret2',
        GOOGLE_APPLICATION_CREDENTIALS: '/tmp/key.json'
      }
    })
    expect(devSpec.command).toBe('dotnet')
    expect(devSpec.env?.PATH).toBe('/usr/bin')
    expect(devSpec.env?.VARIA_TEST_SQL_PASSWORD).toBeUndefined()
    expect(devSpec.env?.AZURE_CLIENT_SECRET).toBeUndefined()
    expect(devSpec.env?.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()

    const winPackaged = scriptLangSpawnSpec({ packaged: true, root: '/repo', resourcesPath: '/res', platform: 'win32', smokeTest: false })
    expect(winPackaged.command).toBe(join('/res', 'backend', 'Varia.Ssis.ScriptLangHost.exe'))
    const macPackaged = scriptLangSpawnSpec({ packaged: true, root: '/repo', resourcesPath: '/res', platform: 'darwin', smokeTest: false })
    expect(macPackaged.command).toBe(join('/res', 'backend', 'Varia.Ssis.ScriptLangHost'))
  })

  it('stays .NET-free in Vitest (isolated + OS-scoped, never in needsBackend)', () => {
    const file = 'tests/script-lang-supervisor.test.ts'
    expect(needsBackend).not.toContain(file)
    expect(classifyVitestIsolation().isolated).toContain(file)
    expect(classifyVitestOsScope().osSensitive).toContain(file)
  })
})

describe('SsisScriptEditorHost (Main script session, shared libs & Trust-gated Tier A build)', () => {
  it('loads primary files + generated wrappers + shared C# libraries, enforces read-only & Trust gates, and surfaces native DLL warnings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'varia-script-host-'))
    tempDirs.push(root)

    await writeFile(join(root, 'Demo.dtproj'), '<Project />', 'utf8')
    await mkdir(join(root, 'scripts', 'DailyLoad', 'FetchCsv'), { recursive: true })
    await mkdir(join(root, 'shared', 'SharedTax'), { recursive: true })
    await writeFile(join(root, 'scripts', 'DailyLoad', 'FetchCsv', 'ScriptMain.cs'), 'public class ScriptMain {}', 'utf8')
    await writeFile(join(root, 'scripts', 'DailyLoad', 'FetchCsv', 'DtsVariables.g.cs'), '// generated\npublic class DtsVariables {}', 'utf8')
    await writeFile(join(root, 'scripts', 'DailyLoad', 'FetchCsv', 'varia.script.json'), JSON.stringify({
      schemaVersion: 1,
      kind: 'scriptTask',
      vstaProjectName: 'ST_FetchCsv',
      language: 'CSharp',
      targetServerVersion: 'SQLServer2022',
      tier: 'tierA',
      sharedLibraries: [{ path: 'shared/SharedTax', targetFramework: 'netstandard2.0' }]
    }), 'utf8')
    await writeFile(join(root, 'shared', 'SharedTax', 'TaxCalculator.cs'), 'public static class TaxCalculator {}', 'utf8')

    const registry = new SsisWorkspaceRegistry()
    const projectHandle = await registry.registerFromDialog('project', join(root, 'Demo.dtproj'))
    let trusted = false
    let installed = true
    const supervisor = track(new ScriptLangSupervisor(mockSpec('ok')))

    const backendMock = {
      request: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === 'ssisStudio.scripts.stageTierA') {
          return {
            stagingDir: params.stagingRoot as string,
            projectFilePath: join(params.stagingRoot as string, 'ST_FetchCsv.csproj'),
            nuGetConfigPath: join(params.stagingRoot as string, 'NuGet.config'),
            outputDir: join(params.stagingRoot as string, 'out'),
            vstaProjectName: 'ST_FetchCsv',
            targetBand: installed ? '17.0' : '16.0',
            referenceSourceKind: installed ? 'windowsGac' : 'none',
            missingReferences: installed ? [] : ['Microsoft.SqlServer.ScriptTask'],
            sharedLibraries: [],
            usesILRepack: false,
            warnings: []
          }
        }
        return {
          assemblyName: 'ST_FetchCsv',
          assemblyByteLength: 4096,
          embeddedDependencies: ['SharedTax.dll'],
          warnings: [
            {
              code: 'NATIVE_DLL_DETECTED',
              kind: 'native',
              assemblyName: 'e_sqlite3.dll',
              relativePath: 'e_sqlite3.dll',
              message: 'Native DLL detected; Tier A embedded-resource bundling cannot load native libraries. Use Tier B or deploy on server.'
            }
          ],
          injected: false
        }
      })
    }

    const buildRunnerMock = {
      runTierABuild: vi.fn(async () => ({
        ok: installed,
        error: installed ? undefined : 'CS0234',
        buildId: '00000000-0000-4000-8000-000000000001',
        exitCode: 0,
        durationMs: 42,
        stdout: 'Build succeeded.',
        stderr: '',
        outputTruncated: false,
        diagnostics: []
      }))
    }

    const host = new SsisScriptEditorHost({
      scriptLang: supervisor,
      registry,
      trust: { isTrusted: async () => trusted },
      buildRunner: buildRunnerMock,
      backend: backendMock as never
    })

    const session = await host.openScript({
      projectId: projectHandle.id,
      sourcePath: 'scripts/DailyLoad/FetchCsv',
      scriptName: 'FetchCsv',
      packageName: 'DailyLoad.dtsx'
    })

    expect(session.trusted).toBe(false)
    expect(session.files.map(f => `${f.projectId}:${f.relativePath}:${f.readOnly}`)).toEqual([
      'primary:DtsVariables.g.cs:true',
      'primary:ScriptMain.cs:false',
      'primary:varia.script.json:true',
      'lib_SharedTax:TaxCalculator.cs:false'
    ])
    expect(session.sharedLibraries).toHaveLength(1)

    // Read-only generated file cannot be saved.
    await expect(host.saveFile({
      sessionId: session.sessionId,
      projectId: 'primary',
      relativePath: 'DtsVariables.g.cs',
      content: '// tampered'
    })).rejects.toThrow(/read-only/i)

    // Editable ScriptMain.cs saves atomically to disk.
    await host.saveFile({
      sessionId: session.sessionId,
      projectId: 'primary',
      relativePath: 'ScriptMain.cs',
      content: 'public class ScriptMain { public int X => 42; }'
    })
    expect(await readFile(join(root, 'scripts', 'DailyLoad', 'FetchCsv', 'ScriptMain.cs'), 'utf8')).toContain('X => 42')

    // Restricted Mode refuses Tier A build without touching backend or buildRunner.
    const blocked = await host.buildTierA({ sessionId: session.sessionId })
    expect(blocked.ok).toBe(false)
    expect(blocked.code).toBe('WORKSPACE_UNTRUSTED')
    expect(buildRunnerMock.runTierABuild).not.toHaveBeenCalled()

    // Trusted Mode executes Stage -> Main ScriptBuildRunner -> Finalize and surfaces PEReader native-DLL warnings.
    trusted = true
    const built = await host.buildTierA({ sessionId: session.sessionId })
    expect(built.ok).toBe(true)
    expect(built.assemblyName).toBe('ST_FetchCsv')
    expect(built.warnings).toHaveLength(1)
    expect(built.warnings[0].assemblyName).toBe('e_sqlite3.dll')
    expect(buildRunnerMock.runTierABuild).toHaveBeenCalledTimes(1)
    expect(backendMock.request).toHaveBeenCalledWith('ssisStudio.scripts.stageTierA', expect.objectContaining({
      targetServerVersion: 'SQLServer2022', allowInstalledFallback: true
    }))
    expect(built.referenceNote).toContain('SSIS 17.0')
    expect(built.referenceNote).toContain('SSIS 16.0 references for SQL Server 2022 were unavailable')
    expect(JSON.parse(await readFile(join(root, 'scripts', 'DailyLoad', 'FetchCsv', 'varia.script.json'), 'utf8')).targetServerVersion).toBe('SQLServer2022')

    installed = false
    const unavailable = await host.buildTierA({ sessionId: session.sessionId })
    expect(unavailable).toMatchObject({ ok: false, error: 'CS0234' })
    expect(unavailable.referenceNote).toContain('Microsoft.SqlServer.ScriptTask')
    expect(unavailable.referenceNote).toContain('Install SQL Server 2022 Integration Services')
  })
})
