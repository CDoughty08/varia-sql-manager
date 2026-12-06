import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ScriptBuildRunner,
  buildCompileArgs,
  buildHardenedMsBuildFlags,
  buildRestoreArgs,
  buildScrubbedBuildEnv,
  buildSelfContainedPublishArgs,
  parseMsBuildDiagnostics
} from '../src/main/ssis-studio/script-build-runner'
import { runWillQuitShutdown } from '../src/main/ssis-host/shutdown'
import { ssisScriptBuildLimits } from '../src/shared/ssis-studio/scripts'

const tempDirs: string[] = []

function makeTempStage(): { workspaceRoot: string; stagingDir: string; projectFilePath: string; nuGetConfigPath: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'varia-script-runner-')))
  tempDirs.push(root)
  const stagingDir = join(root, 'stage')
  const workspaceRoot = join(root, 'workspace')
  const projectFilePath = join(stagingDir, 'ST_Test.csproj')
  const nuGetConfigPath = join(stagingDir, 'NuGet.config')
  mkdirSync(stagingDir, { recursive: true })
  mkdirSync(workspaceRoot, { recursive: true })
  writeFileSync(projectFilePath, '<Project />')
  writeFileSync(nuGetConfigPath, '<configuration />')
  return { workspaceRoot, stagingDir, projectFilePath, nuGetConfigPath }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('ScriptBuildRunner', () => {
  it('refuses builds in Restricted (Untrusted) Mode without spawning any process', async () => {
    const { workspaceRoot, stagingDir, projectFilePath, nuGetConfigPath } = makeTempStage()
    let spawned = 0
    const runner = new ScriptBuildRunner({
      isWorkspaceTrusted: async () => false,
      resolveSpawn: () => {
        spawned++
        return { command: process.execPath, args: ['-e', 'process.exit(0)'] }
      }
    })

    const result = await runner.runTierABuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      projectFilePath,
      nuGetConfigPath
    })

    expect(result.ok).toBe(false)
    expect(result.code).toBe('WORKSPACE_UNTRUSTED')
    expect(result.error).toContain('Restricted (Untrusted) Mode')
    expect(spawned).toBe(0)
    expect(runner.activeCount).toBe(0)
  })

  it('refuses projectFilePath or nuGetConfigPath that escapes stagingDir', async () => {
    const { workspaceRoot, stagingDir, nuGetConfigPath } = makeTempStage()
    const outsideProject = join(workspaceRoot, 'Evil.csproj')
    writeFileSync(outsideProject, '<Project />')

    let spawned = 0
    const runner = new ScriptBuildRunner({
      isWorkspaceTrusted: async () => true,
      resolveSpawn: () => {
        spawned++
        return { command: process.execPath, args: ['-e', 'process.exit(0)'] }
      }
    })

    const result = await runner.runTierABuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      projectFilePath: outsideProject,
      nuGetConfigPath
    })

    expect(result.ok).toBe(false)
    expect(result.code).toBe('BUILD_FAILED')
    expect(result.error).toContain('escapes')
    expect(spawned).toBe(0)

    // Regression #2: missing staged file must fail closed (never fall back to lexical resolve).
    const missingResult = await runner.runTierABuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      projectFilePath: join(stagingDir, 'DoesNotExist.csproj'),
      nuGetConfigPath
    })
    expect(missingResult.ok).toBe(false)
    expect(missingResult.code).toBe('BUILD_FAILED')
    expect(spawned).toBe(0)

    // Regression #2: directory passed as projectFilePath must fail closed.
    const dirResult = await runner.runTierABuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      projectFilePath: stagingDir,
      nuGetConfigPath
    })
    expect(dirResult.ok).toBe(false)
    expect(dirResult.code).toBe('BUILD_FAILED')
    expect(spawned).toBe(0)
  })

  it('refuses spawning when killAll(true) races during async workspace-trust check', async () => {
    const { workspaceRoot, stagingDir, projectFilePath, nuGetConfigPath } = makeTempStage()
    let releaseTrust!: () => void
    let spawned = 0
    const runner = new ScriptBuildRunner({
      isWorkspaceTrusted: () => new Promise<boolean>(resolveTrust => {
        releaseTrust = () => resolveTrust(true)
      }),
      resolveSpawn: () => {
        spawned++
        return { command: process.execPath, args: ['-e', 'process.exit(0)'] }
      }
    })

    const buildPromise = runner.runTierABuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      projectFilePath,
      nuGetConfigPath
    })

    await vi.waitFor(() => expect(releaseTrust).toBeDefined(), { timeout: 5000 })
    await runner.killAll(true)
    releaseTrust()

    const result = await buildPromise
    expect(result.ok).toBe(false)
    expect(result.code).toBe('BUILD_CANCELLED')
    expect(spawned).toBe(0)
    expect(runner.activeCount).toBe(0)
  })

  it('scrubs secrets and injection variables while forcing safe dotnet/MSBuild env flags', () => {
    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/home/dev',
      TEMP: '/tmp',
      DOTNET_ROOT: '/opt/dotnet',
      NUGET_PACKAGES: '/home/dev/.nuget/packages',
      AWS_SECRET_ACCESS_KEY: 'super-secret-aws',
      AZURE_CLIENT_SECRET: 'super-secret-azure',
      GOOGLE_APPLICATION_CREDENTIALS: '/secrets/gcp.json',
      GITHUB_TOKEN: 'ghp_secret',
      VARIA_TEST_SQL_PASSWORD: 'db-password',
      MSSQL_SA_PASSWORD: 'sa-password',
      DOTNET_STARTUP_HOOKS: '/evil/hook.dll',
      DOTNET_ADDITIONAL_DEPS: '/evil/deps.json',
      COR_ENABLE_PROFILING: '1',
      CORECLR_ENABLE_PROFILING: '1',
      LD_PRELOAD: '/evil/lib.so',
      DYLD_INSERT_LIBRARIES: '/evil/lib.dylib',
      NODE_OPTIONS: '--require=/evil/preload.js'
    }

    const linuxScrubbed = buildScrubbedBuildEnv(dirtyEnv, 'linux')
    expect(linuxScrubbed.PATH).toBe('/usr/bin')
    expect(linuxScrubbed.DOTNET_ROOT).toBe('/opt/dotnet')
    expect(linuxScrubbed.NUGET_PACKAGES).toBe('/home/dev/.nuget/packages')
    for (const forbidden of [
      'AWS_SECRET_ACCESS_KEY', 'AZURE_CLIENT_SECRET', 'GOOGLE_APPLICATION_CREDENTIALS',
      'GITHUB_TOKEN', 'VARIA_TEST_SQL_PASSWORD', 'MSSQL_SA_PASSWORD',
      'DOTNET_STARTUP_HOOKS', 'DOTNET_ADDITIONAL_DEPS', 'COR_ENABLE_PROFILING',
      'CORECLR_ENABLE_PROFILING', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS'
    ]) {
      expect(linuxScrubbed[forbidden], forbidden).toBeUndefined()
    }
    expect(linuxScrubbed.DOTNET_CLI_TELEMETRY_OPTOUT).toBe('1')
    expect(linuxScrubbed.DOTNET_NOLOGO).toBe('1')
    expect(linuxScrubbed.MSBUILDDISABLENODEREUSE).toBe('1')
    expect(linuxScrubbed.DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER).toBe('1')
  })

  it('passes MSBuild hardening flags on restore and build and delivers scrubbed env to child', async () => {
    const { workspaceRoot, stagingDir, projectFilePath, nuGetConfigPath } = makeTempStage()
    const capturedPhases: Array<{ phase: string; args: readonly string[] }> = []

    const runner = new ScriptBuildRunner({
      isWorkspaceTrusted: async () => true,
      baseEnv: {
        ...process.env,
        VARIA_TEST_SQL_PASSWORD: 'never-leak-password',
        AWS_SECRET_ACCESS_KEY: 'never-leak-aws',
        DOTNET_STARTUP_HOOKS: 'never-leak-hook'
      },
      resolveSpawn: (phase, spec) => {
        capturedPhases.push({ phase, args: [...spec.args] })
        const script = phase === 'restore'
          ? 'process.stdout.write(JSON.stringify({ phase: "restore", hasSecret: Boolean(process.env.VARIA_TEST_SQL_PASSWORD || process.env.AWS_SECRET_ACCESS_KEY || process.env.DOTNET_STARTUP_HOOKS), noReuse: process.env.MSBUILDDISABLENODEREUSE }) + "\\n")'
          : 'process.stdout.write("src/ScriptMain.cs(12,5): warning CS0219: The variable x is assigned but never used [ST_Test.csproj]\\n")'
        return { command: process.execPath, args: ['-e', script] }
      }
    })

    const result = await runner.runTierABuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      projectFilePath,
      nuGetConfigPath
    })

    expect(result.ok).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(capturedPhases.map(p => p.phase)).toEqual(['restore', 'build'])

    const restoreArgs = capturedPhases[0].args
    expect(restoreArgs).toEqual(buildRestoreArgs(projectFilePath, nuGetConfigPath, false))
    expect(restoreArgs).toContain('--configfile')
    expect(restoreArgs).toContain(nuGetConfigPath)
    expect(restoreArgs).toContain('/p:ImportDirectoryBuildProps=false')
    expect(restoreArgs).toContain('/p:ImportDirectoryBuildTargets=false')
    expect(restoreArgs).toContain('/p:ImportDirectoryPackagesProps=false')
    expect(restoreArgs).toContain('/p:RunAnalyzers=false')
    expect(restoreArgs).toContain('/p:UseSharedCompilation=false')
    expect(restoreArgs).toContain('-nodeReuse:false')

    const buildArgs = capturedPhases[1].args
    expect(buildArgs).toEqual(buildCompileArgs(projectFilePath, false))
    expect(buildArgs).toContain('--no-restore')
    expect(buildArgs).toContain('/p:ImportDirectoryBuildProps=false')
    expect(buildArgs).toContain('/p:ImportDirectoryBuildTargets=false')
    expect(buildArgs).toContain('/p:ImportDirectoryPackagesProps=false')
    expect(buildArgs).toContain('/p:RunAnalyzers=false')
    expect(buildArgs).toContain('/p:RunAnalyzersDuringBuild=false')

    // Confirm scrubbed env reached the child process.
    const restoreLine = result.stdout.split('\n')[0]
    expect(JSON.parse(restoreLine)).toEqual({ phase: 'restore', hasSecret: false, noReuse: '1' })

    // Confirm MSBuild warning diagnostic was parsed cleanly.
    expect(result.diagnostics).toEqual([{
      severity: 'warning',
      code: 'CS0219',
      file: 'src/ScriptMain.cs',
      line: 12,
      column: 5,
      message: 'The variable x is assigned but never used'
    }])

    // Opting into allowCustomTargets omits only Directory.Build props/targets suppression while keeping analyzer/nodeReuse hardening.
    const customFlags = buildHardenedMsBuildFlags(true)
    expect(customFlags).not.toContain('/p:ImportDirectoryBuildProps=false')
    expect(customFlags).not.toContain('/p:ImportDirectoryPackagesProps=false')
    expect(customFlags).toContain('/p:RunAnalyzers=false')
    expect(customFlags).toContain('-nodeReuse:false')
  })

  it('bounds stdout/stderr output with explicit truncation and parses MSBuild errors', async () => {
    const { workspaceRoot, stagingDir, projectFilePath, nuGetConfigPath } = makeTempStage()
    const runner = new ScriptBuildRunner({
      isWorkspaceTrusted: async () => true,
      resolveSpawn: () => ({
        command: process.execPath,
        // Set exitCode instead of calling process.exit(1) immediately so POSIX pipes drain the full >512 KiB write before exit.
        args: ['-e', `process.exitCode = 1; process.stdout.write('ScriptMain.cs(4,9): error CS1002: ; expected\\n' + 'A'.repeat(${ssisScriptBuildLimits.maxOutputBytes + 4096}))`]
      })
    })

    const result = await runner.runTierABuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      projectFilePath,
      nuGetConfigPath,
      skipRestore: true
    })

    expect(result.ok).toBe(false)
    expect(result.code).toBe('BUILD_FAILED')
    expect(result.outputTruncated).toBe(true)
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(ssisScriptBuildLimits.maxOutputBytes)
    expect(result.diagnostics).toContainEqual({
      severity: 'error',
      code: 'CS1002',
      file: 'ScriptMain.cs',
      line: 4,
      column: 9,
      message: '; expected'
    })

    // Direct parser test for MSBUILD-level errors without file/line.
    expect(parseMsBuildDiagnostics('MSBUILD : error MSB1009: Project file does not exist.\n')).toEqual([{
      severity: 'error',
      code: 'MSB1009',
      message: 'Project file does not exist.'
    }])

    // Multi-phase restore + build shares the total maxOutputBytes budget across phases.
    const halfPlus = Math.floor(ssisScriptBuildLimits.maxOutputBytes / 2) + 2048
    const multiPhaseRunner = new ScriptBuildRunner({
      isWorkspaceTrusted: async () => true,
      resolveSpawn: () => ({
        command: process.execPath,
        args: ['-e', `process.stdout.write('B'.repeat(${halfPlus}))`]
      })
    })
    const multiResult = await multiPhaseRunner.runTierABuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      projectFilePath,
      nuGetConfigPath
    })
    expect(multiResult.ok).toBe(true)
    expect(multiResult.outputTruncated).toBe(true)
    expect(Buffer.byteLength(multiResult.stdout, 'utf8')).toBeLessThanOrEqual(ssisScriptBuildLimits.maxOutputBytes)
  })

  it('enforces bounded timeout and kills hung child processes', async () => {
    const { workspaceRoot, stagingDir, projectFilePath, nuGetConfigPath } = makeTempStage()
    const runner = new ScriptBuildRunner({
      isWorkspaceTrusted: async () => true,
      posixKillGraceMs: 50,
      resolveSpawn: () => ({
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)']
      })
    })

    const result = await runner.runTierABuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      projectFilePath,
      nuGetConfigPath,
      skipRestore: true,
      timeoutMs: 150
    })

    expect(result.ok).toBe(false)
    expect(result.code).toBe('BUILD_TIMEOUT')
    expect(result.timedOut).toBe(true)
    expect(runner.activeCount).toBe(0)
  })

  it('cancels an active build and kills its full descendant process tree (parent + grandchild)', async () => {
    const { workspaceRoot, stagingDir, projectFilePath, nuGetConfigPath } = makeTempStage()
    const pidFile = join(stagingDir, 'grandchild.pid')

    const runner = new ScriptBuildRunner({
      isWorkspaceTrusted: async () => true,
      posixKillGraceMs: 50,
      resolveSpawn: () => ({
        command: process.execPath,
        args: [
          '-e',
          `const { spawn } = require('node:child_process'); const fs = require('node:fs');
           const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
           fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid));
           setInterval(() => {}, 1000);`
        ]
      })
    })

    const buildId = randomUUID()
    const buildPromise = runner.runTierABuild({
      buildId,
      workspaceRoot,
      stagingDir,
      projectFilePath,
      nuGetConfigPath,
      skipRestore: true,
      timeoutMs: 30_000
    })

    // Wait for the grandchild process PID to be recorded (condition wait, never fixed sleep).
    let grandchildPid = 0
    await vi.waitFor(() => {
      const text = readFileSync(pidFile, 'utf8').trim()
      grandchildPid = Number.parseInt(text, 10)
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true)
      expect(isPidAlive(grandchildPid)).toBe(true)
    }, { timeout: 10_000, interval: 20 })

    const cancelled = await runner.cancel(buildId)
    expect(cancelled).toBe(true)

    const result = await buildPromise
    expect(result.ok).toBe(false)
    expect(result.code).toBe('BUILD_CANCELLED')
    expect(result.cancelled).toBe(true)
    expect(runner.activeCount).toBe(0)

    // Confirm the grandchild process was genuinely killed by tree-kill (taskkill /T /F or POSIX process group kill).
    await vi.waitFor(() => {
      expect(isPidAlive(grandchildPid)).toBe(false)
    }, { timeout: 5_000, interval: 20 })
  })

  it('kills active ScriptBuildRunner trees unconditionally during will-quit even when backend and ssisHost are absent', async () => {
    const { workspaceRoot, stagingDir, projectFilePath, nuGetConfigPath } = makeTempStage()
    const pidFile = join(stagingDir, 'quit-grandchild.pid')

    const runner = new ScriptBuildRunner({
      isWorkspaceTrusted: async () => true,
      posixKillGraceMs: 50,
      resolveSpawn: () => ({
        command: process.execPath,
        args: [
          '-e',
          `const { spawn } = require('node:child_process'); const fs = require('node:fs');
           const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
           fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid));
           setInterval(() => {}, 1000);`
        ]
      })
    })

    const buildPromise = runner.runTierABuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      projectFilePath,
      nuGetConfigPath,
      skipRestore: true,
      timeoutMs: 30_000
    })

    let grandchildPid = 0
    await vi.waitFor(() => {
      grandchildPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
      expect(grandchildPid).toBeGreaterThan(0)
      expect(isPidAlive(grandchildPid)).toBe(true)
    }, { timeout: 10_000, interval: 20 })

    const events: string[] = []
    const shutdown = runWillQuitShutdown({
      stopBackend: undefined,
      stopSsisHost: undefined,
      stopScriptBuilds: async () => {
        events.push('stopScriptBuilds:start')
        await runner.killAll(true)
        events.push('stopScriptBuilds:done')
      },
      preventDefault: () => events.push('preventDefault'),
      releaseSingleInstanceLock: () => events.push('releaseLock'),
      flushWindowTracker: async () => { events.push('flush') },
      markStopped: () => events.push('markStopped'),
      installArmedUpdate: async () => { events.push('installArmedUpdate') },
      exit: code => events.push(`exit:${code}`)
    })

    expect(shutdown).toBeDefined()
    await shutdown

    const buildResult = await buildPromise
    expect(buildResult.ok).toBe(false)
    expect(buildResult.code).toBe('BUILD_CANCELLED')
    expect(events.indexOf('stopScriptBuilds:done')).toBeLessThan(events.indexOf('installArmedUpdate'))
    expect(events).toContain('exit:0')

    await vi.waitFor(() => {
      expect(isPidAlive(grandchildPid)).toBe(false)
    }, { timeout: 5_000, interval: 20 })

    // After killAll(true), further builds are refused cleanly.
    const afterQuit = await runner.runTierABuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      projectFilePath,
      nuGetConfigPath
    })
    expect(afterQuit.ok).toBe(false)
    expect(afterQuit.code).toBe('BUILD_CANCELLED')
  })

  it('dispatches Tier B (.NET 11 Proxy) worker & shim builds under Workspace Trust, staging containment, scrubbed env, and MSBuild hardening', async () => {
    const { workspaceRoot, stagingDir, nuGetConfigPath } = makeTempStage()
    const workerProj = join(stagingDir, 'worker.csproj')
    const shimProj = join(stagingDir, 'shim.csproj')
    writeFileSync(workerProj, '<Project />')
    writeFileSync(shimProj, '<Project />')

    // 1. Untrusted workspace is refused without spawning any process.
    let spawned = 0
    const untrustedRunner = new ScriptBuildRunner({
      isWorkspaceTrusted: async () => false,
      resolveSpawn: () => {
        spawned++
        return { command: process.execPath, args: ['-e', 'process.exit(0)'] }
      }
    })
    const blocked = await untrustedRunner.runTierBBuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      workerProjectFilePath: workerProj,
      shimProjectFilePath: shimProj,
      nuGetConfigPath,
      buildShim: true
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.code).toBe('WORKSPACE_UNTRUSTED')
    expect(spawned).toBe(0)

    // 2. Escaping shimProjectFilePath is refused.
    const outsideShim = join(workspaceRoot, 'OutsideShim.csproj')
    writeFileSync(outsideShim, '<Project />')
    const trustedRunner = new ScriptBuildRunner({
      isWorkspaceTrusted: async () => true,
      resolveSpawn: () => {
        spawned++
        return { command: process.execPath, args: ['-e', 'process.exit(0)'] }
      }
    })
    const escaped = await trustedRunner.runTierBBuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      workerProjectFilePath: workerProj,
      shimProjectFilePath: outsideShim,
      nuGetConfigPath,
      buildShim: true
    })
    expect(escaped.ok).toBe(false)
    expect(escaped.code).toBe('BUILD_FAILED')
    expect(escaped.error).toContain('escapes')
    expect(spawned).toBe(0)

    // 3. Trusted Tier B build runs hardened restore + build on worker (and shim when buildShim=true).
    const recorded: Array<{ phase: string; args: readonly string[] }> = []
    const buildRunner = new ScriptBuildRunner({
      isWorkspaceTrusted: async () => true,
      resolveSpawn: (phase, spec) => {
        recorded.push({ phase, args: [...spec.args] })
        return { command: process.execPath, args: ['-e', 'process.stdout.write("Build succeeded.\\n")'] }
      }
    })
    const ok = await buildRunner.runTierBBuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      workerProjectFilePath: workerProj,
      shimProjectFilePath: shimProj,
      nuGetConfigPath,
      buildShim: true
    })
    expect(ok.ok).toBe(true)
    expect(recorded.map(r => r.phase)).toEqual(['restore', 'build', 'restore', 'build'])
    for (const entry of recorded) {
      expect(entry.args).toContain('/p:ImportDirectoryBuildProps=false')
      expect(entry.args).toContain('/p:ImportDirectoryBuildTargets=false')
      expect(entry.args).toContain('/p:ImportDirectoryPackagesProps=false')
      expect(entry.args).toContain('/p:RunAnalyzers=false')
    }
  })

  it('runs hardened dotnet publish for Self-Contained (win-x64) Tier B worker while keeping net472 shim on standard build', async () => {
    const { workspaceRoot, stagingDir, nuGetConfigPath } = makeTempStage()
    const workerProj = join(stagingDir, 'worker.csproj')
    const shimProj = join(stagingDir, 'shim.csproj')
    writeFileSync(workerProj, '<Project />')
    writeFileSync(shimProj, '<Project />')

    const recorded: Array<{ phase: string; args: readonly string[] }> = []
    const runner = new ScriptBuildRunner({
      isWorkspaceTrusted: async () => true,
      resolveSpawn: (phase, spec) => {
        recorded.push({ phase, args: [...spec.args] })
        return { command: process.execPath, args: ['-e', 'process.stdout.write("Published.\\n")'] }
      }
    })

    const res = await runner.runTierBBuild({
      buildId: randomUUID(),
      workspaceRoot,
      stagingDir,
      workerProjectFilePath: workerProj,
      shimProjectFilePath: shimProj,
      nuGetConfigPath,
      buildShim: true,
      runtimeDeployment: 'selfContained'
    })

    expect(res.ok).toBe(true)
    expect(recorded.map(r => r.phase)).toEqual(['restore', 'publish', 'restore', 'build'])

    // Worker restore targets win-x64 and keeps all MSBuild hardening flags.
    const workerRestore = recorded[0]!.args
    expect(workerRestore).toEqual(buildRestoreArgs(workerProj, nuGetConfigPath, false, 'win-x64'))
    expect(workerRestore).toContain('--runtime')
    expect(workerRestore).toContain('win-x64')
    expect(workerRestore).toContain('/p:ImportDirectoryBuildProps=false')
    expect(workerRestore).toContain('/p:ImportDirectoryBuildTargets=false')
    expect(workerRestore).toContain('/p:ImportDirectoryPackagesProps=false')
    expect(workerRestore).toContain('/p:RunAnalyzers=false')

    // Worker publish uses single-file win-x64 self-contained flags + full MSBuild hardening.
    const workerPublish = recorded[1]!.args
    expect(workerPublish).toEqual(buildSelfContainedPublishArgs(workerProj, false))
    expect(workerPublish[0]).toBe('publish')
    expect(workerPublish).toContain('--runtime')
    expect(workerPublish).toContain('win-x64')
    expect(workerPublish).toContain('--self-contained')
    expect(workerPublish).toContain('true')
    expect(workerPublish).toContain('/p:PublishSingleFile=true')
    expect(workerPublish).toContain('/p:IncludeNativeLibrariesForSelfExtract=true')
    expect(workerPublish).toContain('/p:ImportDirectoryBuildProps=false')
    expect(workerPublish).toContain('/p:ImportDirectoryBuildTargets=false')
    expect(workerPublish).toContain('/p:ImportDirectoryPackagesProps=false')
    expect(workerPublish).toContain('/p:RunAnalyzers=false')

    // Shim project stays on standard net472 restore + build (NOT publish --runtime win-x64).
    expect(recorded[2]!.args).toEqual(buildRestoreArgs(shimProj, nuGetConfigPath, false))
    expect(recorded[3]!.args).toEqual(buildCompileArgs(shimProj, false))
  })
})
