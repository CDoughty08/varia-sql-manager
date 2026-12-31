// @vitest-environment happy-dom
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisProjectSummary, SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import type { SsisScriptEditorSession } from '../src/shared/ssis-studio/script-lang'
import type { SsisScriptScanContractView, SsisSharedScriptIndexEntry } from '../src/shared/ssis-studio/scripts'
import {
  computeScriptBuildMemoKey,
  hashScriptSourceTree,
  type ScriptBuildRunner
} from '../src/main/ssis-studio/script-build-runner'
import { SsisDeployCoordinator } from '../src/main/ssis-studio/deploy-handlers'
import type { SsisStudioSessionService } from '../src/main/ssis-studio/session'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import ScriptBindingInspector from '../src/renderer/src/ssis-studio/ScriptBindingInspector'
import ScriptEditorTab, { type ScriptEditorApi } from '../src/renderer/src/ssis-studio/ScriptEditorTab'
import Toolbox from '../src/renderer/src/ssis-studio/canvas/Toolbox'
import DataFlowToolbox from '../src/renderer/src/ssis-studio/canvas/DataFlowToolbox'
import SolutionExplorer from '../src/renderer/src/ssis-studio/SolutionExplorer'
import { workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const tempDirs: string[] = []
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  vi.restoreAllMocks()
})

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function mount(element: ReturnType<typeof createElement>): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  return host
}

describe('PR 6A composite script build memoization & source tree hashing', () => {
  it('changes computeScriptBuildMemoKey when any of the 8 composite key fields change', () => {
    const base = {
      sourcePath: 'shared-scripts/AuditLogger',
      sourceContentHash: 'src-hash-1',
      sharedLibsContentHash: 'libs-hash-1',
      vstaProjectName: 'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      bindingHash: 'bind-hash-1',
      targetServerVersion: 'SQLServer2022',
      tier: 'tierA',
      runtimeDeployment: 'frameworkDependent'
    } as const

    const baseKey = computeScriptBuildMemoKey(base)
    expect(baseKey).toMatch(/^[0-9a-f]{64}$/)
    expect(computeScriptBuildMemoKey({ ...base })).toBe(baseKey)

    // Every single one of the 8 key dimensions MUST produce a distinct memo key.
    expect(computeScriptBuildMemoKey({ ...base, sourcePath: 'shared-scripts/Other' })).not.toBe(baseKey)
    expect(computeScriptBuildMemoKey({ ...base, sourceContentHash: 'src-hash-2' })).not.toBe(baseKey)
    expect(computeScriptBuildMemoKey({ ...base, sharedLibsContentHash: 'libs-hash-2' })).not.toBe(baseKey)
    expect(computeScriptBuildMemoKey({ ...base, vstaProjectName: 'ST_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' })).not.toBe(baseKey)
    expect(computeScriptBuildMemoKey({ ...base, bindingHash: 'bind-hash-2' })).not.toBe(baseKey)
    expect(computeScriptBuildMemoKey({ ...base, targetServerVersion: 'SQLServer2025' })).not.toBe(baseKey)
    expect(computeScriptBuildMemoKey({ ...base, tier: 'tierB' })).not.toBe(baseKey)
    expect(computeScriptBuildMemoKey({ ...base, runtimeDeployment: 'selfContained' })).not.toBe(baseKey)
  })

  it('hashes 512 sources alongside the manifest and ignores unrelated trailing files', async () => {
    const root = makeTempDir('varia-script-limit-')
    const folder = join(root, 'script')
    mkdirSync(folder)
    writeFileSync(join(folder, 'varia.script.json'), '{}')
    for (let i = 0; i < 512; i++) writeFileSync(join(folder, i + '.cs'), '// source')
    writeFileSync(join(folder, 'z.txt'), 'ignored')
    await expect(hashScriptSourceTree(root, 'script', false)).resolves.toHaveProperty('sourceContentHash')
    writeFileSync(join(folder, 'z.cs'), '// one too many')
    await expect(hashScriptSourceTree(root, 'script', false)).rejects.toThrow(/file hashing limit/)
  }, 30000)

  it('hashes script sources while skipping stray *.g.cs and reacts to shared library edits', async () => {
    const root = makeTempDir('varia-pr6a-hash-')
    const sharedDir = join(root, 'shared-scripts', 'AuditLogger')
    const sharedLibDir = join(root, 'shared-libs', 'CommonCrypto')
    mkdirSync(sharedDir, { recursive: true })
    mkdirSync(sharedLibDir, { recursive: true })

    writeFileSync(join(sharedDir, 'AuditLogger.cs'), 'public class AuditLogger { public void Run() {} }\n')
    // Manifests written by Windows tools can start with a UTF-8 BOM.
    writeFileSync(join(sharedDir, 'varia.script.json'), '\uFEFF' + JSON.stringify({
      isShared: true,
      kind: 'scriptTask',
      tier: 'tierA',
      sharedLibraries: [{ path: 'shared-libs/CommonCrypto/CommonCrypto.csproj' }]
    }) + '\n')
    writeFileSync(join(sharedLibDir, 'CommonCrypto.csproj'), '<Project Sdk="Microsoft.NET.Sdk" />\n')
    writeFileSync(join(sharedLibDir, 'HashHelper.cs'), 'public static class HashHelper { public static int V => 1; }\n')

    const h1 = await hashScriptSourceTree(root, 'shared-scripts/AuditLogger')
    // Dropping a stray *.g.cs inside shared-scripts/ MUST NOT alter the content hash.
    writeFileSync(join(sharedDir, 'StaleWrapper.g.cs'), '// stray generated file\n')
    const h2 = await hashScriptSourceTree(root, 'shared-scripts/AuditLogger')
    expect(h2.sourceContentHash).toBe(h1.sourceContentHash)
    const local = await hashScriptSourceTree(root, 'shared-scripts/AuditLogger', false)
    expect(local.sourceContentHash).not.toBe(h1.sourceContentHash)
    expect(h2.sharedLibsContentHash).toBe(h1.sharedLibsContentHash)

    // Editing the actual C# source MUST alter sourceContentHash.
    writeFileSync(join(sharedDir, 'AuditLogger.cs'), 'public class AuditLogger { public void Run() { /* v2 */ } }\n')
    const h3 = await hashScriptSourceTree(root, 'shared-scripts/AuditLogger')
    expect(h3.sourceContentHash).not.toBe(h1.sourceContentHash)
    expect(h3.sharedLibsContentHash).toBe(h1.sharedLibsContentHash)

    // Editing a referenced shared library file MUST alter sharedLibsContentHash.
    writeFileSync(join(sharedLibDir, 'HashHelper.cs'), 'public static class HashHelper { public static int V => 2; }\n')
    const h4 = await hashScriptSourceTree(root, 'shared-scripts/AuditLogger')
    expect(h4.sourceContentHash).toBe(h3.sourceContentHash)
    expect(h4.sharedLibsContentHash).not.toBe(h3.sharedLibsContentHash)

    // Oversized source file (> 2 MiB) MUST fail closed before buffering into memory.
    writeFileSync(join(sharedDir, 'HugeFile.cs'), 'a'.repeat(2 * 1024 * 1024 + 64))
    await expect(hashScriptSourceTree(root, 'shared-scripts/AuditLogger')).rejects.toThrow(/hashing limit|budget/i)
  })

  it('canonicalizes symlinked or junction-aliased workspace roots without false parent-traversal violations', async () => {
    const parent = makeTempDir('varia-pr6a-alias-')
    const realRoot = join(parent, 'real-workspace')
    const aliasRoot = join(parent, 'alias-workspace')
    const projDir = join(realRoot, 'RetailDW')
    const sharedDir = join(realRoot, 'shared-scripts', 'AuditLogger')
    mkdirSync(projDir, { recursive: true })
    mkdirSync(sharedDir, { recursive: true })
    writeFileSync(join(projDir, 'RetailDW.dtproj'), '<Project />')
    writeFileSync(join(projDir, 'LoadOrders.dtsx'), '<Executable />')
    writeFileSync(join(sharedDir, 'AuditLogger.cs'), 'public class AuditLogger { public int V => 1; }\n')
    writeFileSync(join(sharedDir, 'varia.script.json'), JSON.stringify({
      schemaVersion: 1,
      kind: 'scriptTask',
      isShared: true,
      tier: 'tierA'
    }) + '\n')

    symlinkSync(realRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir')

    const canonicalHashes = await hashScriptSourceTree(realRoot, 'shared-scripts/AuditLogger')
    const aliasedHashes = await hashScriptSourceTree(aliasRoot, 'shared-scripts/AuditLogger')
    expect(aliasedHashes).toEqual(canonicalHashes)

    const fakeRunner = {
      runTierABuild: vi.fn(async (req: { stagingDir: string }) => {
        const binDir = join(req.stagingDir, 'bin', 'Release', 'net472')
        mkdirSync(binDir, { recursive: true })
        const dllPath = join(binDir, 'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.dll')
        writeFileSync(dllPath, Buffer.from('MZ-alias'))
        return {
          ok: true,
          assemblyPath: dllPath,
          assemblyName: 'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.dll',
          diagnostics: [],
          warnings: [],
          elapsedMs: 5
        }
      })
    } as unknown as ScriptBuildRunner

    const fakeSession = {
      resolveConnectionProject: vi.fn(() => ({
        solutionSessionId: 'sess-alias',
        projectId: 'proj-alias',
        projectName: 'RetailDW',
        projectKey: '22222222-2222-2222-2222-222222222222',
        canonicalRoot: aliasRoot,
        canonicalPath: join(aliasRoot, 'RetailDW', 'RetailDW.dtproj'),
        targetServerVersion: 'SQLServer2022',
        isStandalone: false,
        packages: [{ id: 'pkg-1', name: 'LoadOrders.dtsx', relativePath: 'LoadOrders.dtsx' }]
      })),
      invokeBackend: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === 'ssisStudio.scripts.inspect') {
          return {
            scripts: [{
              kind: 'scriptTask',
              targetId: '{TASK-ALIAS}',
              displayName: 'Audit Alias',
              vstaProjectName: 'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              language: 'CSharp',
              externalized: true,
              hasBinary: false,
              isLinked: true,
              sourcePath: 'shared-scripts/AuditLogger',
              tier: 'tierA',
              bindingHash: 'bind-alias',
              readOnlyVariables: [],
              readWriteVariables: [],
              sharedLibraries: []
            }]
          }
        }
        if (method === 'ssisStudio.scripts.stageTierA') {
          const stageDir = join(String(params.stagingRoot), 'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
          mkdirSync(stageDir, { recursive: true })
          const csproj = join(stageDir, 'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.csproj')
          const nuget = join(stageDir, 'NuGet.config')
          writeFileSync(csproj, '<Project />')
          writeFileSync(nuget, '<configuration />')
          return {
            stagingDir: stageDir,
            projectFilePath: csproj,
            nuGetConfigPath: nuget,
            outputDir: join(stageDir, 'bin', 'Release', 'net472'),
            vstaProjectName: 'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            targetBand: '16.0',
            warnings: []
          }
        }
        if (method === 'ssisStudio.scripts.finalizeTierA') {
          return {
            assemblyPath: join(String(params.outputDir), 'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.dll'),
            assemblyName: 'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.dll',
            sizeBytes: 64,
            warnings: []
          }
        }
        if (method === 'ssisStudio.buildIspac') {
          return {
            mode: 'ispac',
            projectName: 'RetailDW',
            ispacPath: join(projDir, 'bin', 'Development', 'RetailDW.ispac'),
            stagedBinDirectory: join(projDir, 'bin', 'Development'),
            sizeBytes: 1024,
            sha256Hex: 'b'.repeat(64),
            protectionLevel: 'DontSaveSensitive',
            targetServerVersion: 'SQLServer2022',
            packageNames: ['LoadOrders.dtsx'],
            connectionManagerNames: [],
            projectParameterCount: 0,
            injectedScriptCount: 1,
            tierBScripts: [],
            hasProxyPathParameter: false,
            warnings: []
          }
        }
        throw new Error(`Unexpected method: ${method}`)
      })
    } as unknown as SsisStudioSessionService

    const coord = new SsisDeployCoordinator({
      session: fakeSession,
      trust: { isTrusted: vi.fn().mockResolvedValue(true) },
      buildRunner: fakeRunner,
      providerOfConnection: () => 'sqlserver'
    })

    const built = await coord.buildIspac({ projectId: 'proj-alias' })
    expect(built.injectedScriptCount).toBe(1)
    expect(fakeRunner.runTierABuild).toHaveBeenCalledTimes(1)
  })
})

describe('PR 6A SsisDeployCoordinator.buildIspac multi-package memoized build orchestration', () => {
  it('stages inside .varia/build-staging/<buildId>/, memoizes across builds, invalidates on shared-lib or binding edits, and cleans up in finally', async () => {
    // A staging UUID or workspace path can contain the same letters as the second task's name.
    const root = makeTempDir('varia-pr6a-build-bbbb-')
    const projDir = join(root, 'RetailDW')
    const sharedDir = join(root, 'shared-scripts', 'AuditLogger')
    const sharedLibDir = join(root, 'shared-libs', 'CommonUtils')
    mkdirSync(projDir, { recursive: true })
    mkdirSync(sharedDir, { recursive: true })
    mkdirSync(sharedLibDir, { recursive: true })

    writeFileSync(join(projDir, 'RetailDW.dtproj'), '<Project />')
    writeFileSync(join(projDir, 'LoadOrders.dtsx'), '<Executable />')
    writeFileSync(join(sharedDir, 'AuditLogger.cs'), 'public class AuditLogger {}\n')
    writeFileSync(join(sharedDir, 'varia.script.json'), JSON.stringify({
      schemaVersion: 1,
      kind: 'scriptTask',
      isShared: true,
      vstaProjectName: null,
      tier: 'tierA',
      sharedLibraries: [{ path: 'shared-libs/CommonUtils/CommonUtils.csproj' }]
    }))
    writeFileSync(join(sharedLibDir, 'CommonUtils.csproj'), '<Project Sdk="Microsoft.NET.Sdk" />')
    writeFileSync(join(sharedLibDir, 'Helper.cs'), 'public static class Helper { public const int V = 1; }\n')

    let currentBindingHashA = 'bind-A-v1'
    let currentTargetVersion = 'SQLServer2022'
    const capturedBuildCalls: Array<{ stagingDir: string; vstaName: string }> = []
    const capturedCompiledScripts: Array<readonly unknown[]> = []

    const fakeRunner = {
      runTierABuild: vi.fn(async (req: { stagingDir: string; projectFilePath: string }) => {
        // Verify stagingDir is strictly contained inside <root>/.varia/build-staging/
        expect(req.stagingDir.replace(/\\/g, '/')).toContain('/.varia/build-staging/')
        const binDir = join(req.stagingDir, 'bin', 'Release', 'net472')
        mkdirSync(binDir, { recursive: true })
        const vstaName = basename(req.projectFilePath, '.csproj')
        capturedBuildCalls.push({ stagingDir: req.stagingDir, vstaName })
        const dllPath = join(binDir, `${vstaName}.dll`)
        writeFileSync(dllPath, Buffer.from(`MZ-${vstaName}`))
        return {
          ok: true,
          assemblyPath: dllPath,
          assemblyName: `${vstaName}.dll`,
          diagnostics: [],
          warnings: [],
          elapsedMs: 12
        }
      }),
      runTierBBuild: vi.fn()
    } as unknown as ScriptBuildRunner

    const invokeBackend = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'ssisStudio.scripts.inspect') {
        return {
          scripts: [
            {
              kind: 'scriptTask',
              targetId: '{TASK-A}',
              displayName: 'Audit Start',
              vstaProjectName: 'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              language: 'CSharp',
              externalized: true,
              hasBinary: false,
              isLinked: true,
              sourcePath: 'shared-scripts/AuditLogger',
              tier: 'tierA',
              bindingHash: currentBindingHashA,
              readOnlyVariables: [],
              readWriteVariables: [],
              sharedLibraries: ['shared-libs/CommonUtils']
            },
            {
              kind: 'scriptTask',
              targetId: '{TASK-B}',
              displayName: 'Audit End',
              vstaProjectName: 'ST_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              language: 'CSharp',
              externalized: true,
              hasBinary: false,
              isLinked: true,
              sourcePath: 'shared-scripts/AuditLogger',
              tier: 'tierA',
              bindingHash: 'bind-B-v1',
              readOnlyVariables: [],
              readWriteVariables: [],
              sharedLibraries: ['shared-libs/CommonUtils']
            }
          ]
        }
      }
      if (method === 'ssisStudio.scripts.stageTierA') {
        const stagingRoot = String(params.stagingRoot)
        const vsta = String(params.vstaProjectNameOverride)
        const stageDir = join(stagingRoot, vsta)
        mkdirSync(stageDir, { recursive: true })
        const csproj = join(stageDir, `${vsta}.csproj`)
        const nuget = join(stageDir, 'NuGet.config')
        writeFileSync(csproj, '<Project />')
        writeFileSync(nuget, '<configuration />')
        return {
          stagingDir: stageDir,
          projectFilePath: csproj,
          nuGetConfigPath: nuget,
          outputDir: join(stageDir, 'bin', 'Release', 'net472'),
          vstaProjectName: vsta,
          targetBand: '16.0',
          warnings: []
        }
      }
      if (method === 'ssisStudio.scripts.finalizeTierA') {
        const outputDir = String(params.outputDir)
        const vsta = String(params.vstaProjectName)
        const dllPath = join(outputDir, `${vsta}.dll`)
        return {
          assemblyPath: dllPath,
          assemblyName: `${vsta}.dll`,
          sizeBytes: 128,
          warnings: []
        }
      }
      if (method === 'ssisStudio.buildIspac') {
        capturedCompiledScripts.push((params.compiledScripts as unknown[]) ?? [])
        return {
          mode: 'ispac',
          projectName: 'RetailDW',
          ispacPath: join(projDir, 'bin', 'Development', 'RetailDW.ispac'),
          stagedBinDirectory: join(projDir, 'bin', 'Development'),
          sizeBytes: 4096,
          sha256Hex: 'a'.repeat(64),
          protectionLevel: 'DontSaveSensitive',
          targetServerVersion: currentTargetVersion,
          packageNames: ['LoadOrders.dtsx'],
          connectionManagerNames: [],
          projectParameterCount: 0,
          injectedScriptCount: 2,
          tierBScripts: [],
          hasProxyPathParameter: false,
          warnings: []
        }
      }
      throw new Error(`Unexpected backend method: ${method}`)
    })

    const fakeSession = {
      resolveConnectionProject: vi.fn(() => ({
        solutionSessionId: 'sess-1',
        projectId: 'proj-retail',
        projectName: 'RetailDW',
        projectKey: '11111111-1111-1111-1111-111111111111',
        canonicalRoot: root,
        canonicalPath: join(projDir, 'RetailDW.dtproj'),
        targetServerVersion: currentTargetVersion,
        isStandalone: false,
        packages: [{ id: 'pkg-1', name: 'LoadOrders.dtsx', relativePath: 'LoadOrders.dtsx' }]
      })),
      invokeBackend
    } as unknown as SsisStudioSessionService

    const coord = new SsisDeployCoordinator({
      session: fakeSession,
      trust: { isTrusted: vi.fn().mockResolvedValue(true) },
      buildRunner: fakeRunner,
      providerOfConnection: () => 'sqlserver'
    })

    // Build #1: compiles BOTH tasks with distinct VstaProjectNames and cleans up .varia/build-staging/<buildId>/
    const res1 = await coord.buildIspac({ projectId: 'proj-retail' })
    expect(res1.injectedScriptCount).toBe(2)
    expect(capturedBuildCalls.length).toBe(2)
    expect(capturedBuildCalls.map(c => c.vstaName).sort()).toEqual([
      'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'ST_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    ])
    expect(capturedCompiledScripts[0]).toHaveLength(2)
    const stagingParent = join(root, '.varia', 'build-staging')
    expect(existsSync(stagingParent) ? readdirSync(stagingParent) : []).toHaveLength(0)

    // Build #2 (identical): hits composite memoization cache — ZERO new runTierABuild invocations!
    await coord.buildIspac({ projectId: 'proj-retail' })
    expect(capturedBuildCalls.length).toBe(2)

    // Build #3: changing bindingHash on Task A invalidates ONLY Task A (1 rebuild, not 2!)
    currentBindingHashA = 'bind-A-v2'
    await coord.buildIspac({ projectId: 'proj-retail' })
    expect(capturedBuildCalls.length).toBe(3)
    expect(capturedBuildCalls[2].vstaName).toBe('ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')

    // Build #4: editing shared library file invalidates BOTH tasks (+2 rebuilds)
    writeFileSync(join(sharedLibDir, 'Helper.cs'), 'public static class Helper { public const int V = 2; }\n')
    await coord.buildIspac({ projectId: 'proj-retail' })
    expect(capturedBuildCalls.length).toBe(5)

    // Build #5: changing targetServerVersion invalidates BOTH tasks (+2 rebuilds)
    currentTargetVersion = 'SQLServer2025'
    await coord.buildIspac({ projectId: 'proj-retail' })
    expect(capturedBuildCalls.length).toBe(7)
    expect(existsSync(stagingParent) ? readdirSync(stagingParent) : []).toHaveLength(0)
  })

  it('cleans up .varia/build-staging/<buildId>/ in finally even when a script build fails', async () => {
    const root = makeTempDir('varia-pr6a-fail-')
    const projDir = join(root, 'RetailDW')
    const sharedDir = join(root, 'shared-scripts', 'BrokenScript')
    mkdirSync(projDir, { recursive: true })
    mkdirSync(sharedDir, { recursive: true })
    writeFileSync(join(projDir, 'RetailDW.dtproj'), '<Project />')
    writeFileSync(join(projDir, 'LoadOrders.dtsx'), '<Executable />')
    writeFileSync(join(sharedDir, 'Broken.cs'), 'invalid c#')

    const fakeRunner = {
      runTierABuild: vi.fn(async () => ({
        ok: false,
        code: 'BUILD_FAILED',
        error: 'CS1002: ; expected',
        diagnostics: [{ severity: 'error', code: 'CS1002', message: '; expected', file: 'Broken.cs', line: 1, column: 1 }],
        warnings: [],
        elapsedMs: 5
      }))
    } as unknown as ScriptBuildRunner

    const fakeSession = {
      resolveConnectionProject: vi.fn(() => ({
        solutionSessionId: 'sess-1',
        projectId: 'proj-retail',
        projectName: 'RetailDW',
        projectKey: '11111111-1111-1111-1111-111111111111',
        canonicalRoot: root,
        canonicalPath: join(projDir, 'RetailDW.dtproj'),
        targetServerVersion: 'SQLServer2022',
        isStandalone: false,
        packages: [{ id: 'pkg-1', name: 'LoadOrders.dtsx', relativePath: 'LoadOrders.dtsx' }]
      })),
      invokeBackend: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === 'ssisStudio.scripts.inspect') {
          return {
            scripts: [{
              kind: 'scriptTask',
              targetId: '{TASK-BROKEN}',
              displayName: 'Broken Task',
              vstaProjectName: 'ST_cccccccccccccccccccccccccccccccc',
              language: 'CSharp',
              externalized: true,
              hasBinary: false,
              isLinked: true,
              sourcePath: 'shared-scripts/BrokenScript',
              tier: 'tierA',
              bindingHash: 'bind-1',
              readOnlyVariables: [],
              readWriteVariables: [],
              sharedLibraries: []
            }]
          }
        }
        if (method === 'ssisStudio.scripts.stageTierA') {
          const stageDir = join(String(params.stagingRoot), 'ST_cccccccccccccccccccccccccccccccc')
          mkdirSync(stageDir, { recursive: true })
          const csproj = join(stageDir, 'ST_cccccccccccccccccccccccccccccccc.csproj')
          const nuget = join(stageDir, 'NuGet.config')
          writeFileSync(csproj, '<Project />')
          writeFileSync(nuget, '<configuration />')
          return { stagingDir: stageDir, projectFilePath: csproj, nuGetConfigPath: nuget, vstaProjectName: 'ST_cccccccccccccccccccccccccccccccc', targetBand: '16.0', warnings: [] }
        }
        throw new Error(`Unexpected method: ${method}`)
      })
    } as unknown as SsisStudioSessionService

    const coord = new SsisDeployCoordinator({
      session: fakeSession,
      trust: { isTrusted: vi.fn().mockResolvedValue(true) },
      buildRunner: fakeRunner,
      providerOfConnection: () => 'sqlserver'
    })

    await expect(coord.buildIspac({ projectId: 'proj-retail' })).rejects.toThrow(/CS1002|failed/i)
    const stagingParent = join(root, '.varia', 'build-staging')
    expect(existsSync(stagingParent) ? readdirSync(stagingParent) : []).toHaveLength(0)
  })

  it('memoizes Tier B self-contained builds and refuses Restricted Mode before running scripts', async () => {
    const root = makeTempDir('varia-pr6a-tierb-')
    const projDir = join(root, 'RetailDW')
    const sharedDir = join(root, 'shared-scripts', 'ModernHttp')
    const sdkDir = join(root, 'fake-sdk')
    mkdirSync(projDir, { recursive: true })
    mkdirSync(sharedDir, { recursive: true })
    mkdirSync(sdkDir, { recursive: true })
    writeFileSync(join(projDir, 'RetailDW.dtproj'), '<Project />')
    writeFileSync(join(projDir, 'LoadOrders.dtsx'), '<Executable />')
    writeFileSync(join(sharedDir, 'ModernHttpTask.cs'), 'public class ModernHttpTask {}\n')
    writeFileSync(join(sharedDir, 'varia.script.json'), JSON.stringify({
      schemaVersion: 1,
      kind: 'scriptTask',
      isShared: true,
      vstaProjectName: null,
      tier: 'tierB',
      runtimeDeployment: 'selfContained'
    }))

    const runTierBBuild = vi.fn(async (req: { stagingDir: string; projectFilePath: string }) => {
      const pubDir = join(req.stagingDir, 'publish')
      mkdirSync(pubDir, { recursive: true })
      const workerExe = join(pubDir, 'ST_dddddddddddddddddddddddddddddddd.Worker.exe')
      writeFileSync(workerExe, Buffer.from('MZ-SELFCONTAINED-WORKER'))
      return {
        ok: true,
        workerPath: workerExe,
        workerFileName: 'ST_dddddddddddddddddddddddddddddddd.Worker.exe',
        diagnostics: [],
        warnings: [],
        elapsedMs: 20
      }
    })
    const fakeRunner = { runTierABuild: vi.fn(), runTierBBuild } as unknown as ScriptBuildRunner
    const capturedCompiled: Array<readonly Record<string, unknown>[]> = []

    const fakeSession = {
      resolveConnectionProject: vi.fn(() => ({
        solutionSessionId: 'sess-1',
        projectId: 'proj-retail',
        projectName: 'RetailDW',
        projectKey: '11111111-1111-1111-1111-111111111111',
        canonicalRoot: root,
        canonicalPath: join(projDir, 'RetailDW.dtproj'),
        targetServerVersion: 'SQLServer2022',
        isStandalone: false,
        packages: [{ id: 'pkg-1', name: 'LoadOrders.dtsx', relativePath: 'LoadOrders.dtsx' }]
      })),
      invokeBackend: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === 'ssisStudio.scripts.inspect') {
          return {
            scripts: [{
              kind: 'scriptTask',
              targetId: '{TASK-TIERB}',
              displayName: 'Modern Http',
              vstaProjectName: 'ST_dddddddddddddddddddddddddddddddd',
              language: 'CSharp',
              externalized: true,
              hasBinary: false,
              isLinked: true,
              sourcePath: 'shared-scripts/ModernHttp',
              tier: 'tierB',
              runtimeDeployment: 'selfContained',
              proxyDeliveryMode: 'verifiedCache',
              bindingHash: 'bind-tb-1',
              readOnlyVariables: [],
              readWriteVariables: [],
              sharedLibraries: []
            }]
          }
        }
        if (method === 'ssisStudio.scripts.stageTierB') {
          const stageDir = join(String(params.stagingRoot), 'ST_dddddddddddddddddddddddddddddddd')
          const shimDir = join(stageDir, 'shim')
          const pubDir = join(stageDir, 'publish')
          mkdirSync(shimDir, { recursive: true })
          mkdirSync(pubDir, { recursive: true })
          const workerCsproj = join(stageDir, 'ST_dddddddddddddddddddddddddddddddd.Worker.csproj')
          const shimCsproj = join(stageDir, 'ST_dddddddddddddddddddddddddddddddd.csproj')
          const nuget = join(stageDir, 'NuGet.config')
          const shimDll = join(shimDir, 'ST_dddddddddddddddddddddddddddddddd.dll')
          writeFileSync(workerCsproj, '<Project />')
          writeFileSync(shimCsproj, '<Project />')
          writeFileSync(nuget, '<configuration />')
          writeFileSync(shimDll, Buffer.from('MZ-SHIM'))
          return {
            stagingDir: stageDir,
            workerProjectFilePath: workerCsproj,
            shimProjectFilePath: shimCsproj,
            nuGetConfigPath: nuget,
            workerOutputDir: pubDir,
            shimOutputDir: shimDir,
            vstaProjectName: 'ST_dddddddddddddddddddddddddddddddd',
            targetFramework: 'net11.0',
            runtimeDeployment: 'selfContained',
            deliveryMode: 'verifiedCache',
            missingReferences: [],
            warnings: []
          }
        }
        if (method === 'ssisStudio.scripts.finalizeTierB') {
          return {
            workerAssemblyName: 'ST_dddddddddddddddddddddddddddddddd.Worker',
            shimCompiled: true,
            deliveryMode: 'verifiedCache',
            warnings: []
          }
        }
        if (method === 'ssisStudio.buildIspac') {
          capturedCompiled.push((params.compiledScripts as Record<string, unknown>[]) ?? [])
          return {
            mode: 'ispac',
            projectName: 'RetailDW',
            ispacPath: join(projDir, 'bin', 'Development', 'RetailDW.ispac'),
            stagedBinDirectory: join(projDir, 'bin', 'Development'),
            sizeBytes: 8192,
            sha256Hex: 'b'.repeat(64),
            protectionLevel: 'DontSaveSensitive',
            targetServerVersion: 'SQLServer2022',
            packageNames: ['LoadOrders.dtsx'],
            connectionManagerNames: [],
            projectParameterCount: 0,
            injectedScriptCount: 1,
            tierBScripts: [],
            hasProxyPathParameter: false,
            warnings: []
          }
        }
        throw new Error(`Unexpected method: ${method}`)
      })
    } as unknown as SsisStudioSessionService

    // Restricted Mode MUST refuse before calling ScriptBuildRunner
    const untrustedCoord = new SsisDeployCoordinator({
      session: fakeSession,
      trust: { isTrusted: vi.fn().mockResolvedValue(false) },
      buildRunner: fakeRunner,
      bundledSdkDir: sdkDir,
      providerOfConnection: () => 'sqlserver'
    })
    await expect(untrustedCoord.buildIspac({ projectId: 'proj-retail' })).rejects.toThrow(/Restricted \(Untrusted\) Mode/i)
    expect(runTierBBuild).not.toHaveBeenCalled()

    // Trusted build #1 compiles Tier B self-contained worker; build #2 hits memoization cache
    const trustedCoord = new SsisDeployCoordinator({
      session: fakeSession,
      trust: { isTrusted: vi.fn().mockResolvedValue(true) },
      buildRunner: fakeRunner,
      bundledSdkDir: sdkDir,
      providerOfConnection: () => 'sqlserver'
    })
    await trustedCoord.buildIspac({ projectId: 'proj-retail' })
    expect(runTierBBuild).toHaveBeenCalledTimes(1)
    expect(capturedCompiled[0]).toHaveLength(1)
    expect(capturedCompiled[0][0].tier).toBe('TierB')
    expect(capturedCompiled[0][0].tierBWorkerFileName).toBe('ST_dddddddddddddddddddddddddddddddd.Worker.exe')

    await trustedCoord.buildIspac({ projectId: 'proj-retail' })
    expect(runTierBBuild).toHaveBeenCalledTimes(1)
  })

  it('isolates scriptBuildCache strictly per canonicalRoot so cross-root projects never share cached assemblies', async () => {
    const rootA = makeTempDir('varia-pr6a-rootA-')
    const rootB = makeTempDir('varia-pr6a-rootB-')
    for (const root of [rootA, rootB]) {
      mkdirSync(join(root, 'Proj'), { recursive: true })
      mkdirSync(join(root, 'shared-scripts', 'Audit'), { recursive: true })
      writeFileSync(join(root, 'Proj', 'Proj.dtproj'), '<Project />')
      writeFileSync(join(root, 'Proj', 'Pkg.dtsx'), '<Executable />')
      writeFileSync(join(root, 'shared-scripts', 'Audit', 'Audit.cs'), 'public class Audit {}\n')
    }

    const builtRoots: string[] = []
    const fakeRunner = {
      runTierABuild: vi.fn(async (req: { workspaceRoot: string; stagingDir: string }) => {
        builtRoots.push(req.workspaceRoot)
        const binDir = join(req.stagingDir, 'bin', 'Release', 'net472')
        mkdirSync(binDir, { recursive: true })
        const dll = join(binDir, 'ST_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.dll')
        writeFileSync(dll, Buffer.from('MZ'))
        return { ok: true, assemblyPath: dll, assemblyName: 'ST_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.dll', diagnostics: [], warnings: [], elapsedMs: 5 }
      })
    } as unknown as ScriptBuildRunner

    const compiledRoots: string[] = []
    const fakeSession = {
      resolveConnectionProject: vi.fn((projectId: string) => {
        const root = projectId === 'proj-A' ? rootA : rootB
        return {
          solutionSessionId: 'sess-1',
          projectId,
          projectName: 'Proj',
          projectKey: '11111111-1111-1111-1111-111111111111',
          canonicalRoot: root,
          canonicalPath: join(root, 'Proj', 'Proj.dtproj'),
          targetServerVersion: 'SQLServer2022',
          isStandalone: false,
          packages: [{ id: 'pkg-1', name: 'Pkg.dtsx', relativePath: 'Pkg.dtsx' }]
        }
      }),
      invokeBackend: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === 'ssisStudio.scripts.inspect') {
          return {
            scripts: [{
              kind: 'scriptTask',
              targetId: '{T}',
              displayName: 'Audit',
              vstaProjectName: 'ST_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
              language: 'CSharp',
              externalized: true,
              hasBinary: false,
              isLinked: true,
              sourcePath: 'shared-scripts/Audit',
              tier: 'tierA',
              bindingHash: 'same-hash',
              readOnlyVariables: [],
              readWriteVariables: [],
              sharedLibraries: []
            }]
          }
        }
        if (method === 'ssisStudio.scripts.stageTierA') {
          const stageDir = join(String(params.stagingRoot), 'ST_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee')
          mkdirSync(stageDir, { recursive: true })
          const csproj = join(stageDir, 'ST_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.csproj')
          const nuget = join(stageDir, 'NuGet.config')
          writeFileSync(csproj, '<Project />')
          writeFileSync(nuget, '<configuration />')
          return { stagingDir: stageDir, projectFilePath: csproj, nuGetConfigPath: nuget, outputDir: join(stageDir, 'bin', 'Release', 'net472'), vstaProjectName: 'ST_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', targetBand: '16.0', warnings: [] }
        }
        if (method === 'ssisStudio.scripts.finalizeTierA') {
          return { assemblyPath: join(String(params.outputDir), 'ST_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.dll'), assemblyName: 'ST_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.dll', sizeBytes: 2, warnings: [] }
        }
        if (method === 'ssisStudio.buildIspac') {
          const compiled = (params.compiledScripts as Array<{ assemblyPath: string }>) ?? []
          compiledRoots.push(compiled[0]?.assemblyPath ?? '')
          return {
            mode: 'ispac',
            projectName: 'Proj',
            ispacPath: join(String(params.rootPath), 'Proj', 'bin', 'Proj.ispac'),
            stagedBinDirectory: join(String(params.rootPath), 'Proj', 'bin'),
            sizeBytes: 128,
            sha256Hex: 'c'.repeat(64),
            protectionLevel: 'DontSaveSensitive',
            targetServerVersion: 'SQLServer2022',
            packageNames: ['Pkg.dtsx'],
            connectionManagerNames: [],
            projectParameterCount: 0,
            injectedScriptCount: 1,
            tierBScripts: [],
            hasProxyPathParameter: false,
            warnings: []
          }
        }
        throw new Error(`Unexpected method: ${method}`)
      })
    } as unknown as SsisStudioSessionService

    const coord = new SsisDeployCoordinator({
      session: fakeSession,
      trust: { isTrusted: vi.fn().mockResolvedValue(true) },
      buildRunner: fakeRunner,
      providerOfConnection: () => 'sqlserver'
    })

    await coord.buildIspac({ projectId: 'proj-A' })
    await coord.buildIspac({ projectId: 'proj-B' })
    expect(builtRoots).toEqual([rootA, rootB])
    expect(compiledRoots[0].startsWith(rootA)).toBe(true)
    expect(compiledRoots[1].startsWith(rootB)).toBe(true)
  })
})

describe('PR 6A UI — SolutionExplorer, ScriptBindingInspector & ScriptEditorTab', () => {
  const sampleSharedEntries: readonly SsisSharedScriptIndexEntry[] = [
    {
      name: 'AuditLogger',
      sourcePath: 'shared-scripts/AuditLogger',
      kind: 'scriptTask',
      tier: 'tierA',
      manifestIsShared: true,
      packageCount: 3,
      projectCount: 2,
      usageSummary: 'Used by 3 packages across 2 projects',
      contract: { inputs: [], outputs: [], inputColumns: [], outputColumns: [] },
      usages: [
        { projectId: 'proj-1', projectName: 'RetailDW', packageName: 'LoadOrders.dtsx', packageRelativePath: 'RetailDW/LoadOrders.dtsx', targetId: '{T1}', targetName: 'Audit Start', vstaProjectName: 'ST_11111111111111111111111111111111', kind: 'scriptTask', isLinked: true, variableBindings: {}, inputColumnBindings: {}, outputColumnBindings: {} },
        { projectId: 'proj-1', projectName: 'RetailDW', packageName: 'LoadCustomers.dtsx', packageRelativePath: 'RetailDW/LoadCustomers.dtsx', targetId: '{T2}', targetName: 'Audit Customer', vstaProjectName: 'ST_22222222222222222222222222222222', kind: 'scriptTask', isLinked: true, variableBindings: {}, inputColumnBindings: {}, outputColumnBindings: {} },
        { projectId: 'proj-2', projectName: 'FinanceDW', packageName: 'PostLedger.dtsx', packageRelativePath: 'FinanceDW/PostLedger.dtsx', targetId: '{T3}', targetName: 'Audit Ledger', vstaProjectName: 'ST_33333333333333333333333333333333', kind: 'scriptTask', isLinked: true, variableBindings: {}, inputColumnBindings: {}, outputColumnBindings: {} }
      ]
    }
  ]

  const sampleContractScan: SsisScriptScanContractView = {
    isShared: true,
    kind: 'scriptTask',
    tier: 'tierA',
    bindingHash: 'a1b2c3d4e5f67890',
    contract: {
      inputs: [
        { name: 'BatchId', clrType: 'int', required: true, description: 'Active ETL batch identifier' },
        { name: 'Environment', clrType: 'string', required: false }
      ],
      outputs: [
        { name: 'AuditSummary', clrType: 'string', required: true, description: 'Audit message written back to SSIS' }
      ],
      inputColumns: [
        { name: 'EmailRaw', clrType: 'string', required: true, readWrite: false }
      ],
      outputColumns: [
        { name: 'EmailNormalized', clrType: 'string', required: true, readWrite: true }
      ]
    },
    variableBindings: {
      BatchId: 'User::CurrentBatchId',
      AuditSummary: ''
    },
    inputColumnBindings: {
      EmailRaw: 'CustomerEmail'
    },
    outputColumnBindings: {
      EmailNormalized: 'CleanEmail'
    },
    availableVariables: ['User::CurrentBatchId', 'User::EnvName', 'User::RunSummary'],
    availableInputColumns: ['CustomerEmail', 'BackupEmail'],
    availableOutputColumns: ['CleanEmail'],
    diagnostics: [
      {
        code: 'VARIA_CONTRACT_001',
        severity: 'error',
        slotName: 'AuditSummary',
        message: 'Required [SsisOutput("AuditSummary")] slot is not bound to a package variable.',
        line: 5
      }
    ]
  }

  it('renders Shared Scripts section with usage count badges and Linked tags in SolutionExplorer', () => {
    const project: SsisProjectSummary = {
      id: 'proj-1',
      name: 'RetailDW',
      projectKey: '11111111-1111-1111-1111-111111111111',
      relativePath: 'RetailDW/RetailDW.dtproj',
      isExternal: false,
      trusted: true,
      state: 'loaded',
      vaultUnlocked: false,
      startup: true,
      deploymentModel: 'Project',
      targetServerVersion: 'SQLServer2022',
      protectionLevel: 'DontSaveSensitive',
      requiresPassword: false,
      hasProjectParams: true,
      projectParamCount: 1,
      sensitiveParamCount: 0,
      packages: [{ id: 'pkg-1', name: 'LoadOrders.dtsx', relativePath: 'LoadOrders.dtsx', entryPoint: true, protectionLevel: 'DontSaveSensitive', executableCount: 2, hasLayoutSidecar: true }],
      connectionManagers: [],
      externalScripts: [{ id: 'sc-1', name: 'AuditLogger', relativePath: 'shared-scripts/AuditLogger', packageName: 'LoadOrders.dtsx', taskName: 'Audit Start', isLinked: true }],
      variaLayouts: []
    }

    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)

    const workspace: SsisWorkspaceSnapshot = {
      kind: 'solution',
      solutionId: 'sol-1',
      name: 'EnterpriseETL',
      displayLocation: 'EnterpriseETL.sln',
      format: 'sln',
      trusted: true,
      startupProjectId: 'proj-1',
      projects: [project],
      vaultAvailable: false,
      hostState: { supported: true, status: 'standby', installedBands: ['16.0'] }
    }

    const onOpenSharedScript = vi.fn()
    const host = mount(
      createElement(
        WorkbenchProvider,
        {
          workbench: fixture as unknown as Workbench,
          children: createElement(SolutionExplorer, {
            workspace,
            recent: [],
            vault: { available: false, entries: [] },
            filter: '',
            selectedNodeKey: null,
            busy: false,
            onFilterChange: () => {},
            onSelectNode: () => {},
            onOpenSolution: () => {},
            onNewProject: () => {},
            onImportSsisdb: () => {},
            onOpenRecent: () => {},
            onCloseSolution: () => {},
            onLoadProject: () => {},
            onUnloadProject: () => {},
            onUnlockProject: () => {},
            onTrustWorkspace: () => {},
            onManageVault: () => {},
            sharedScripts: sampleSharedEntries,
            onOpenSharedScript
          })
        }
      )
    )

    const sharedSection = host.querySelector('.ssis-shared-scripts-group')
    expect(sharedSection).not.toBeNull()
    expect(sharedSection?.textContent).toContain('Shared Scripts')
    expect(sharedSection?.textContent).toContain('AuditLogger')
    expect(sharedSection?.textContent).toContain('3 pkgs / 2 projs')

    const sharedRow = host.querySelector<HTMLElement>('.ssis-shared-script-row')
    expect(sharedRow?.getAttribute('title')).toContain('Used by 3 packages across 2 projects')

    const editBtn = sharedRow?.querySelector<HTMLButtonElement>('button')
    act(() => { editBtn?.click() })
    expect(onOpenSharedScript).toHaveBeenCalledTimes(1)
    expect(onOpenSharedScript.mock.calls[0][0].sourcePath).toBe('shared-scripts/AuditLogger')

    // Linked project script row shows Linked tag when Scripts folder is expanded
    const scriptsFolder = Array.from(host.querySelectorAll<HTMLElement>('.ssis-tree-row')).find(el => el.textContent?.includes('Scripts') && !el.textContent?.includes('Shared Scripts'))
    act(() => { scriptsFolder?.click() })
    expect(host.textContent).toContain('Linked')
  })

  it('renders declared contract slots, validation diagnostics, Save Bindings, and Detach to Local Copy in ScriptBindingInspector', async () => {
    const onSaveBindings = vi.fn()
    const onDetach = vi.fn()
    const onOpenPackage = vi.fn()

    const host = mount(
      createElement(ScriptBindingInspector, {
        scriptName: 'AuditLogger',
        sourcePath: 'shared-scripts/AuditLogger',
        kind: 'scriptTask',
        isLinked: true,
        trusted: true,
        usageSummary: 'Used by 3 packages across 2 projects',
        usages: sampleSharedEntries[0].usages,
        contractScan: sampleContractScan,
        canEditBindings: true,
        canDetach: true,
        onSaveBindings,
        onDetach,
        onOpenPackage
      })
    )

    const inspector = host.querySelector('aside[aria-label="Script Binding Contract Inspector"]')
    expect(inspector).not.toBeNull()
    expect(inspector?.textContent).toContain('Used by 3 packages across 2 projects')
    expect(inspector?.textContent).toContain('BatchId')
    expect(inspector?.textContent).toContain('AuditSummary')
    expect(inspector?.textContent).toContain('EmailRaw')
    expect(inspector?.textContent).toContain('EmailNormalized')
    expect(inspector?.textContent).toContain('1 missing or invalid')

    // Bind missing AuditSummary output slot and click Save Bindings
    const outputInput = host.querySelector<HTMLInputElement>('input[aria-label="Bind Output Variable AuditSummary"]')
    expect(outputInput).not.toBeNull()
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(outputInput, 'User::RunSummary')
      outputInput!.dispatchEvent(new Event('input', { bubbles: true }))
      outputInput!.dispatchEvent(new Event('change', { bubbles: true }))
    })

    const saveBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Save Bindings'))
    expect(saveBtn).toBeDefined()
    expect(saveBtn?.disabled).toBe(false)
    await act(async () => { saveBtn?.click() })
    expect(onSaveBindings).toHaveBeenCalledTimes(1)
    expect(onSaveBindings.mock.calls[0][0].variableBindings.AuditSummary).toBe('User::RunSummary')

    // Click Detach to Local Copy
    const detachBtn = host.querySelector<HTMLButtonElement>('.ssis-detach-btn')
    expect(detachBtn?.textContent).toContain('Detach to Local Copy')
    await act(async () => { detachBtn?.click() })
    expect(onDetach).toHaveBeenCalledTimes(1)

    // Clicking a usage entry invokes onOpenPackage
    const firstUsage = host.querySelector<HTMLButtonElement>('.ssis-usage-row')
    act(() => { firstUsage?.click() })
    expect(onOpenPackage).toHaveBeenCalledWith({
      projectId: 'proj-1',
      packageName: 'LoadOrders.dtsx',
      packageRelativePath: 'RetailDW/LoadOrders.dtsx'
    })

    // If onSaveBindings fails (returns false), dirty stays true so Save Bindings stays enabled for retry.
    const onSaveFails = vi.fn().mockResolvedValue(false)
    const retryHost = mount(
      createElement(ScriptBindingInspector, {
        scriptName: 'AuditLogger',
        sourcePath: 'shared-scripts/AuditLogger',
        kind: 'scriptTask',
        isLinked: true,
        trusted: true,
        usageSummary: 'Used by 3 packages across 2 projects',
        usages: sampleSharedEntries[0].usages,
        contractScan: sampleContractScan,
        canEditBindings: true,
        canDetach: true,
        onSaveBindings: onSaveFails
      })
    )
    const retryInput = retryHost.querySelector<HTMLInputElement>('input[aria-label="Bind Output Variable AuditSummary"]')!
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(retryInput, 'User::RetryVar')
      retryInput.dispatchEvent(new Event('input', { bubbles: true }))
      retryInput.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const retrySaveBtn = Array.from(retryHost.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Save Bindings'))!
    await act(async () => { retrySaveBtn.click() })
    expect(onSaveFails).toHaveBeenCalledTimes(1)
    expect(retrySaveBtn.disabled).toBe(false)
  })

  const models = new Map<string, unknown>()
  const fakeMonaco = {
    MarkerSeverity: { Error: 8, Warning: 4, Info: 2 },
    KeyCode: { F12: 70, KeyS: 49 },
    KeyMod: { CtrlCmd: 2048 },
    CompletionItemKind: { Method: 0, Property: 9, Field: 3, Constant: 14, Event: 10, Variable: 4, Module: 8, Interface: 7, Enum: 15, Struct: 6, Class: 5, Keyword: 17, Text: 18 },
    Uri: { parse: (s: string) => ({ toString: () => s }) },
    editor: {
      getModel: (uri: { toString(): string }) => models.get(uri.toString()) ?? null,
      createModel: (value: string, _lang: string, uri: { toString(): string }) => {
        let text = value
        const model = {
          uri,
          getValue: () => text,
          setValue: (v: string) => { text = v },
          isDisposed: () => false,
          dispose: () => { models.delete(uri.toString()) },
          onDidChangeContent: () => ({ dispose: () => {} }),
          getWordUntilPosition: () => ({ startColumn: 1, endColumn: 1 })
        }
        models.set(uri.toString(), model)
        return model
      },
      setModelMarkers: () => {},
      create: () => ({
        getModel: () => null,
        setModel: () => {},
        updateOptions: () => {},
        getPosition: () => ({ lineNumber: 1, column: 1 }),
        setPosition: () => {},
        revealPositionInCenter: () => {},
        focus: () => {},
        onDidChangeCursorPosition: () => ({ dispose: () => {} }),
        addAction: () => ({ dispose: () => {} }),
        dispose: () => {}
      })
    },
    languages: {
      registerCompletionItemProvider: () => ({ dispose: () => {} }),
      registerHoverProvider: () => ({ dispose: () => {} })
    }
  }
  const workbench = {
    monaco: fakeMonaco,
    api: {},
    ssisStudio: {
      registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })),
      subscribe: vi.fn(() => () => {}),
      snapshot: vi.fn(() => ({ sharedScripts: sampleSharedEntries }))
    }
  } as unknown as Workbench
  const linkedSession: SsisScriptEditorSession = {
    sessionId: 'sess-linked-1',
    projectId: 'proj-1',
    packageId: 'pkg-1',
    packageName: 'LoadOrders.dtsx',
    targetId: '{T1}',
    scriptName: 'AuditLogger',
    kind: 'scriptTask',
    tier: 'tierA',
    targetServerVersion: 'SQLServer2022',
    sourcePath: 'shared-scripts/AuditLogger',
    isLinked: true,
    trusted: true,
    version: 1,
    files: [
      {
        projectId: 'primary',
        projectName: 'AuditLogger',
        isSharedLibrary: false,
        relativePath: 'AuditLogger.cs',
        displayPath: 'shared-scripts/AuditLogger/AuditLogger.cs',
        language: 'csharp',
        content: 'using Varia.Ssis.Contracts;\npublic class AuditLogger { [SsisInput("BatchId")] public int BatchId { get; set; } }\n',
        readOnly: false
      }
    ],
    sharedLibraries: [],
    referenceCount: 0,
    referenceNames: []
  }

  it('displays linked script pill, Detach to Local Copy action, and ScriptBindingInspector inside ScriptEditorTab', async () => {
    const detachSharedScript = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        newSourcePath: 'scripts/LoadOrders/AuditLogger',
        newVstaProjectName: 'ST_99999999999999999999999999999999',
        copiedFiles: ['AuditLogger.cs', 'varia.script.json']
      }
    })

    const closeScriptSession = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    const openScript = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        ...linkedSession,
        sessionId: 'sess-detached-local-2',
        sourcePath: 'scripts/LoadOrders/AuditLogger',
        isLinked: false,
        files: [
          {
            projectId: 'primary',
            projectName: 'AuditLogger',
            isSharedLibrary: false,
            relativePath: 'AuditLogger.cs',
            displayPath: 'scripts/LoadOrders/AuditLogger/AuditLogger.cs',
            language: 'csharp',
            content: 'using Varia.Ssis.Contracts;\npublic class AuditLogger { [SsisInput("BatchId")] public int BatchId { get; set; } }\n',
            readOnly: false
          }
        ]
      }
    })
    const onSessionChange = vi.fn()

    const api: ScriptEditorApi = {
      openScript,
      updateScriptDocument: vi.fn().mockResolvedValue({ ok: true, value: { sessionId: 'sess-linked-1', version: 2, fileCount: 1 } }),
      saveScriptFile: vi.fn().mockResolvedValue({ ok: true, value: { saved: true, version: 2 } }),
      scriptDiagnostics: vi.fn().mockResolvedValue({ ok: true, value: { sessionId: 'sess-linked-1', version: 1, items: [] } }),
      scriptComplete: vi.fn().mockResolvedValue({ ok: true, value: { items: [], isIncomplete: false } }),
      scriptHover: vi.fn().mockResolvedValue({ ok: true, value: null }),
      scriptDefinition: vi.fn().mockResolvedValue({ ok: true, value: null }),
      buildScriptTierA: vi.fn().mockResolvedValue({ ok: true, value: { ok: true, diagnostics: [], warnings: [], elapsedMs: 1 } }),
      buildScriptTierB: vi.fn().mockResolvedValue({ ok: true, value: { ok: true, diagnostics: [], warnings: [], elapsedMs: 1 } }),
      setScriptTier: vi.fn().mockResolvedValue({ ok: true, value: { tier: 'tierA', targetFramework: 'net472', runtimeDeployment: 'frameworkDependent', proxyDeliveryMode: 'verifiedCache' } }),
      closeScriptSession,
      scanScriptContract: vi.fn().mockResolvedValue({ ok: true, value: sampleContractScan }),
      updateScriptBindings: vi.fn().mockResolvedValue({ ok: true, value: sampleContractScan }),
      detachSharedScript
    }

    const host = mount(
      createElement(
        WorkbenchProvider,
        {
          workbench,
          children: createElement(ScriptEditorTab, {
            session: linkedSession,
            api,
            onSessionChange,
            initialContractScan: sampleContractScan,
            sharedUsageSummary: 'Used by 3 packages across 2 projects',
            sharedUsages: sampleSharedEntries[0].usages
          })
        }
      )
    )
    await act(async () => { await Promise.resolve() })

    expect(host.textContent).toContain('Used by 3 packages across 2 projects')
    expect(host.textContent).toContain('Detach to Local Copy')

    const inspector = host.querySelector('aside[aria-label="Script Binding Contract Inspector"]')
    expect(inspector).not.toBeNull()
    expect(inspector?.textContent).toContain('AuditSummary')
    expect(inspector?.closest('.ssis-script-inspector-slot')?.hasAttribute('hidden')).toBe(false)

    // Clicking Detach to Local Copy MUST reopen a fresh session on newSourcePath and close the old shared sessionId!
    // Exactly one Detach button (in the toolbar, not duplicated inside ScriptBindingInspector).
    const detachBtns = [...host.querySelectorAll<HTMLButtonElement>('button')].filter(b => b.textContent?.includes('Detach to Local Copy'))
    expect(detachBtns).toHaveLength(1)
    expect(detachBtns[0]?.closest('.ssis-script-actions')).not.toBeNull()
    expect(inspector?.textContent).not.toContain('Detach to Local Copy')
    await act(async () => { detachBtns[0]!.click() })
    expect(detachSharedScript).toHaveBeenCalledTimes(1)
    expect(openScript).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'proj-1',
      sourcePath: 'scripts/LoadOrders/AuditLogger',
      packageId: 'pkg-1',
      targetId: '{T1}'
    }))
    expect(closeScriptSession).toHaveBeenCalledWith({ sessionId: 'sess-linked-1' })
    expect(onSessionChange).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess-detached-local-2',
      sourcePath: 'scripts/LoadOrders/AuditLogger',
      isLinked: false
    }))
  })

  it('leaves the width to the code of a shared script without contract slots, until Bindings is pressed', async () => {
    const empty: SsisScriptScanContractView = { ...sampleContractScan, contract: { inputs: [], outputs: [], inputColumns: [], outputColumns: [] }, variableBindings: {}, inputColumnBindings: {}, outputColumnBindings: {}, diagnostics: [] }
    const open = async (scanScriptContract: () => Promise<unknown>) => {
      const api = {
        scriptDiagnostics: async () => ({ ok: true, value: { sessionId: linkedSession.sessionId, version: 1, items: [] } }),
        closeScriptSession: async () => ({ ok: true, value: undefined }),
        scanScriptContract
      } as unknown as ScriptEditorApi
      const host = mount(createElement(WorkbenchProvider, { workbench, children: createElement(ScriptEditorTab, { session: linkedSession, api }) }))
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      return { host, panelOpen: () => !host.querySelector('.ssis-script-inspector-slot')!.hasAttribute('hidden') }
    }

    const scan = vi.fn(async () => ({ ok: true, value: empty })), bare = await open(scan)
    expect(scan).toHaveBeenCalled()
    expect(bare.panelOpen()).toBe(false)
    act(() => { [...bare.host.querySelectorAll('button')].find(button => button.textContent?.trim().startsWith('Bindings'))!.click() })
    expect(bare.panelOpen()).toBe(true)

    // The scan finds slots: there is something to bind, so the panel opens by itself.
    expect((await open(async () => ({ ok: true, value: sampleContractScan }))).panelOpen()).toBe(true)
  })

  it('labels a standalone shared script as Shared, omits Detach buttons and omits Contract ready when there are no slots (UI-270)', async () => {
    const emptyContract: SsisScriptScanContractView = {
      ...sampleContractScan,
      contract: { inputs: [], outputs: [], inputColumns: [], outputColumns: [] },
      variableBindings: {},
      inputColumnBindings: {},
      outputColumnBindings: {},
      diagnostics: []
    }
    const standaloneSession: SsisScriptEditorSession = {
      ...linkedSession,
      sessionId: 'sess-shared-unused',
      packageId: undefined,
      packageName: '',
      targetId: undefined,
      scriptName: 'SharedAuditHelper',
      sourcePath: 'shared-scripts/SharedAuditHelper',
      isLinked: true,
      sharedUsageSummary: 'Unused shared script',
      sharedUsages: []
    }
    const api: ScriptEditorApi = {
      updateScriptDocument: vi.fn().mockResolvedValue({ ok: true, value: { sessionId: standaloneSession.sessionId, version: 1, fileCount: 1 } }),
      saveScriptFile: vi.fn().mockResolvedValue({ ok: true, value: { saved: true, version: 1 } }),
      scriptDiagnostics: vi.fn().mockResolvedValue({ ok: true, value: { sessionId: standaloneSession.sessionId, version: 1, items: [] } }),
      scriptComplete: vi.fn().mockResolvedValue({ ok: true, value: { items: [], isIncomplete: false } }),
      scriptHover: vi.fn().mockResolvedValue({ ok: true, value: null }),
      scriptDefinition: vi.fn().mockResolvedValue({ ok: true, value: null }),
      buildScriptTierA: vi.fn().mockResolvedValue({ ok: true, value: { ok: true, diagnostics: [], warnings: [], elapsedMs: 1 } }),
      buildScriptTierB: vi.fn().mockResolvedValue({ ok: true, value: { ok: true, diagnostics: [], warnings: [], elapsedMs: 1 } }),
      setScriptTier: vi.fn().mockResolvedValue({ ok: true, value: { tier: 'tierA', targetFramework: 'net472', runtimeDeployment: 'frameworkDependent', proxyDeliveryMode: 'verifiedCache' } }),
      closeScriptSession: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
      scanScriptContract: vi.fn().mockResolvedValue({ ok: true, value: emptyContract }),
      updateScriptBindings: vi.fn().mockResolvedValue({ ok: true, value: emptyContract }),
      detachSharedScript: vi.fn().mockResolvedValue({ ok: true, value: { newSourcePath: '', newVstaProjectName: '', copiedFiles: [] } })
    }

    const host = mount(
      createElement(WorkbenchProvider, {
        workbench,
        children: createElement(ScriptEditorTab, {
          session: standaloneSession,
          api,
          initialContractScan: emptyContract,
          sharedUsageSummary: 'Unused shared script',
          sharedUsages: []
        })
      })
    )
    await act(async () => { await Promise.resolve() })

    // Open Bindings explicitly to inspect its wording.
    const bindingsBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Bindings')!
    act(() => { bindingsBtn.click() })

    const inspector = host.querySelector('aside[aria-label="Script Binding Contract Inspector"]')!
    expect(host.textContent).toContain('Unused shared script')
    expect(inspector.querySelector('.ssis-binding-header .ssis-pill')?.textContent).toContain('Shared')
    expect(inspector.querySelector('.ssis-binding-header .ssis-pill')?.textContent).not.toContain('Linked')
    expect(inspector.textContent).not.toContain('Contract ready')
    expect(host.textContent).not.toContain('Detach to Local Copy')

    // Standalone shared script that IS used by packages still shows Shared and offers no Detach.
    const usedStandaloneHost = mount(
      createElement(WorkbenchProvider, {
        workbench,
        children: createElement(ScriptEditorTab, {
          session: { ...standaloneSession, sessionId: 'sess-shared-used', sourcePath: 'shared-scripts/UsedHelper' },
          api,
          initialContractScan: sampleContractScan,
          sharedUsageSummary: 'Used by 3 packages across 2 projects',
          sharedUsages: sampleSharedEntries[0].usages
        })
      })
    )
    await act(async () => { await Promise.resolve() })
    expect(usedStandaloneHost.querySelector('.ssis-binding-header .ssis-pill')?.textContent).toContain('Shared')
    expect(usedStandaloneHost.textContent).not.toContain('Detach to Local Copy')

    // Toolboxes also label Solution Library shared scripts as Shared (not Linked).
    const unusedEntry: SsisSharedScriptIndexEntry = {
      ...sampleSharedEntries[0],
      name: 'SharedAuditHelper',
      sourcePath: 'shared-scripts/SharedAuditHelper',
      packageCount: 0,
      projectCount: 0,
      usageSummary: 'Unused shared script',
      usages: []
    }
    const cfHost = mount(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(Toolbox, {
        sharedScripts: [unusedEntry],
        onInsert: () => {},
        onInsertSharedScript: () => {}
      })
    }))
    const cfBadge = cfHost.querySelector('[data-ssis-toolbox-shared-script] .ssis-toolbox-vendor-badge')
    expect(cfBadge?.textContent).toBe('Shared')

    const dfHost = mount(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(DataFlowToolbox, {
        sharedScripts: [{ ...unusedEntry, kind: 'scriptComponent' }],
        onInsert: () => {},
        onInsertSharedScript: () => {}
      })
    }))
    const dfBadge = dfHost.querySelector('[data-ssis-df-toolbox-shared-script] .ssis-toolbox-vendor-badge')
    expect(dfBadge?.textContent).toBe('Shared')
  })
})
