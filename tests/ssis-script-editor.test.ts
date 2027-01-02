// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { URI } from 'monaco-editor/base/common/uri.js'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SsisScriptEditorSession, SsisScriptTierABuildOutcome } from '../src/shared/ssis-studio/script-lang'
import { defaultTierBDisplayName, defaultTierBTargetFramework } from '../src/shared/ssis-studio/scripts'
import { scriptLangLimits } from '../src/shared/ssis-lang-host/methods'
import { SsisScriptEditorHost } from '../src/main/ssis-studio/script-lang-ipc'
import { registerSsisStudioIpc } from '../src/main/ssis-studio/ipc'
import { SsisStudioSessionService } from '../src/main/ssis-studio/session'
import { SsisWorkspaceRegistry } from '../src/main/ssis-workspace-registry'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import ScriptEditorTab, { scriptCheckText, widestScriptChecks, type ScriptEditorApi } from '../src/renderer/src/ssis-studio/ScriptEditorTab'
import ScriptBindingInspector from '../src/renderer/src/ssis-studio/ScriptBindingInspector'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { heavyTimeout } from './fixtures/work-meter'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function createFakeMonaco() {
  const models = new Map<string, {
    uri: { toString(): string }
    getValue(): string
    setValue(v: string): void
    getVersionId(): number
    isDisposed(): boolean
    dispose(): void
    onDidChangeContent(cb: () => void): { dispose(): void }
    getWordUntilPosition(): { startColumn: number; endColumn: number }
    _fireChange(): void
  }>()
  const markers = new Map<string, unknown[]>()
  let activeModel: unknown = null
  let currentReadOnly = false
  let completionProvider: { provideCompletionItems: (model: unknown, position: { lineNumber: number; column: number }, context: { triggerCharacter?: string }, token?: { isCancellationRequested: boolean }) => Promise<unknown> } | null = null
  let hoverProvider: { provideHover: (model: unknown, position: { lineNumber: number; column: number }, token?: { isCancellationRequested: boolean }) => Promise<unknown> } | null = null

  const monaco = {
    MarkerSeverity: { Error: 8, Warning: 4, Info: 2 },
    KeyCode: { F12: 70, KeyS: 49 },
    KeyMod: { CtrlCmd: 2048 },
    CompletionItemKind: { Method: 0, Property: 9, Field: 3, Constant: 14, Event: 10, Variable: 4, Module: 8, Interface: 7, Enum: 15, Struct: 6, Class: 5, Keyword: 17, Text: 18 },
    Uri: URI,
    editor: {
      getModel: (uri: { toString(): string }) => models.get(uri.toString()) ?? null,
      createModel: (value: string, _lang: string, uri: { toString(): string }) => {
        let text = value
        let versionId = 1
        let disposed = false
        const listeners: (() => void)[] = []
        const model = {
          uri,
          getValue: () => text,
          setValue: (v: string) => { text = v; versionId += 1; listeners.forEach(fn => fn()) },
          getVersionId: () => versionId,
          isDisposed: () => disposed,
          dispose: () => { disposed = true; models.delete(uri.toString()) },
          onDidChangeContent: (cb: () => void) => {
            listeners.push(cb)
            return {
              dispose: () => {
                const idx = listeners.indexOf(cb)
                if (idx >= 0) listeners.splice(idx, 1)
              }
            }
          },
          getWordUntilPosition: () => ({ startColumn: 1, endColumn: 1 }),
          _fireChange: () => { versionId += 1; listeners.forEach(fn => fn()) }
        }
        models.set(uri.toString(), model)
        return model
      },
      setModelMarkers: (model: { uri: { toString(): string } }, _owner: string, list: unknown[]) => {
        markers.set(model.uri.toString(), list)
      },
      create: (_container: HTMLElement, options: { model?: unknown; readOnly?: boolean }) => {
        activeModel = options.model ?? null
        currentReadOnly = !!options.readOnly
        return {
          getModel: () => activeModel,
          setModel: (m: unknown) => { activeModel = m },
          updateOptions: (patch: { readOnly?: boolean }) => { if (patch.readOnly !== undefined) currentReadOnly = patch.readOnly },
          getPosition: () => ({ lineNumber: 6, column: 18 }),
          setPosition: () => {},
          revealPositionInCenter: () => {},
          focus: () => {},
          onDidChangeCursorPosition: () => ({ dispose: () => {} }),
          addAction: () => ({ dispose: () => {} }),
          dispose: () => {}
        }
      }
    },
    languages: {
      registerCompletionItemProvider: (_lang: string, provider: typeof completionProvider) => {
        completionProvider = provider
        return { dispose: () => { if (completionProvider === provider) completionProvider = null } }
      },
      registerHoverProvider: (_lang: string, provider: typeof hoverProvider) => {
        hoverProvider = provider
        return { dispose: () => { if (hoverProvider === provider) hoverProvider = null } }
      }
    }
  }

  return {
    monaco,
    models,
    markers,
    isReadOnly: () => currentReadOnly,
    getCompletionProvider: () => completionProvider,
    getHoverProvider: () => hoverProvider
  }
}

const sampleSession = (trusted = true): SsisScriptEditorSession => ({
  sessionId: 'sess-1',
  projectId: 'proj-1',
  packageName: 'DailyWarehouseLoad.dtsx',
  scriptName: 'FetchPartnerCsv',
  kind: 'scriptTask',
  tier: 'tierA',
  targetServerVersion: 'SQLServer2022',
  sourcePath: 'scripts/DailyWarehouseLoad/FetchPartnerCsv',
  trusted,
  version: 1,
  files: [
    {
      projectId: 'primary',
      projectName: 'FetchPartnerCsv',
      isSharedLibrary: false,
      relativePath: 'ScriptMain.cs',
      displayPath: 'scripts/DailyWarehouseLoad/FetchPartnerCsv/ScriptMain.cs',
      content: 'using SharedAnalytics;\npublic class ScriptMain { public decimal Run() => TaxCalculator.ComputeTax(100m); }',
      readOnly: false,
      language: 'csharp'
    },
    {
      projectId: 'primary',
      projectName: 'FetchPartnerCsv',
      isSharedLibrary: false,
      relativePath: 'DtsVariables.g.cs',
      displayPath: 'scripts/DailyWarehouseLoad/FetchPartnerCsv/DtsVariables.g.cs',
      content: '// auto-generated\npublic sealed class DtsVariables { public string Region { get; set; } = "TX"; }',
      readOnly: true,
      language: 'csharp'
    },
    {
      projectId: 'lib_SharedAnalytics',
      projectName: 'SharedAnalytics',
      isSharedLibrary: true,
      relativePath: 'TaxCalculator.cs',
      displayPath: 'shared/SharedAnalytics/TaxCalculator.cs',
      content: 'namespace SharedAnalytics;\npublic static class TaxCalculator { public static decimal ComputeTax(decimal amount) => amount * 0.0825m; }',
      readOnly: false,
      language: 'csharp'
    }
  ],
  sharedLibraries: [
    { projectId: 'lib_SharedAnalytics', name: 'SharedAnalytics', rootRelativePath: 'shared/SharedAnalytics', fileCount: 1 }
  ],
  referenceCount: 24,
  referenceNames: ['System.Private.CoreLib.dll', 'System.Runtime.dll']
})

let container: HTMLDivElement | undefined
let root: Root | undefined

afterEach(async () => {
  if (root) {
    await act(async () => { root!.unmount() })
    root = undefined
  }
  container?.remove()
  container = undefined
})

describe('ScriptEditorTab', () => {
  it('renders primary script files, read-only generated wrappers, shared C# libraries, Roslyn problems, and native-DLL build warnings', async () => {
    const fake = createFakeMonaco()
    const registerDirtyDocument = vi.fn(() => ({ dispose: vi.fn() }))
    const workbench = {
      monaco: fake.monaco,
      api: {},
      ssisStudio: { registerDirtyDocument }
    }

    const api: ScriptEditorApi = {
      updateScriptDocument: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 2, fileCount: 3 } })),
      saveScriptFile: vi.fn(async () => ({ ok: true as const, value: { saved: true as const, version: 2 } })),
      scriptDiagnostics: vi.fn(async () => ({
        ok: true as const,
        value: {
          sessionId: 'sess-1',
          version: 1,
          items: [
            {
              projectId: 'primary',
              relativePath: 'ScriptMain.cs',
              id: 'CS0103',
              severity: 'error' as const,
              message: "The name 'badVar' does not exist in the current context",
              startLine: 2,
              startColumn: 10,
              endLine: 2,
              endColumn: 16
            }
          ],
          truncated: false
        }
      })),
      scriptComplete: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, items: [], isIncomplete: false } })),
      scriptHover: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      scriptDefinition: vi.fn(async () => ({
        ok: true as const,
        value: {
          sessionId: 'sess-1',
          version: 1,
          found: true,
          projectId: 'lib_SharedAnalytics',
          relativePath: 'TaxCalculator.cs',
          symbolName: 'ComputeTax',
          startLine: 2,
          startColumn: 42,
          endLine: 2,
          endColumn: 52
        }
      })),
      buildScriptTierA: vi.fn(async () => ({
        ok: true as const,
        value: {
          ok: true,
          buildId: '00000000-0000-4000-8000-000000000001',
          durationMs: 120,
          stdout: 'Build succeeded.',
          stderr: '',
          outputTruncated: false,
          diagnostics: [],
          referenceNote: 'SSIS 16.0 references for SQL Server 2022 were unavailable. This local build uses SSIS 17.0 references.',
          warnings: [
            {
              code: 'NATIVE_DLL_DETECTED',
              kind: 'native',
              assemblyName: 'e_sqlite3.dll',
              relativePath: 'e_sqlite3.dll',
              message: 'Native DLL requires Tier B or server deployment.'
            }
          ],
          assemblyName: 'ST_FetchPartnerCsv',
          assemblyByteLength: 8192
        } satisfies SsisScriptTierABuildOutcome
      })),
      closeScriptSession: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', closed: true } }))
    }

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root!.render(
        createElement(WorkbenchProvider, {
          workbench: workbench as never,
          children: createElement(ScriptEditorTab, { session: sampleSession(true), api })
        })
      )
    })

    // File tree renders primary ScriptMain.cs, read-only DtsVariables.g.cs, and SharedAnalytics/TaxCalculator.cs.
    expect(container.textContent).toContain('ScriptMain.cs')
    expect(container.textContent).toContain('DtsVariables.g.cs')
    expect(container.textContent).toContain('Shared libraries (1)')
    expect(container.textContent).toContain('TaxCalculator.cs')
    expect(container.textContent).toContain('CS0103')

    // Switching to read-only DtsVariables.g.cs updates Monaco readOnly option.
    const dtsBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('DtsVariables.g.cs'))!
    await act(async () => { dtsBtn.click() })
    expect(fake.isReadOnly()).toBe(true)
    expect(container.textContent).toContain('Read-only generated')

    // Clicking Go to Definition navigates across projects to SharedAnalytics/TaxCalculator.cs.
    const scriptBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('ScriptMain.cs'))!
    await act(async () => { scriptBtn.click() })
    const defBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Definition'))!
    await act(async () => { defBtn.click() })
    expect(container.textContent).toContain('Shared library: SharedAnalytics')

    // Editing ScriptMain.cs registers a dirty document in SsisStudioService.
    const mainModel = [...fake.models.values()].find(m => m.uri.toString().includes('ScriptMain.cs'))!
    await act(async () => { mainModel.setValue('// modified\npublic class ScriptMain {}') })
    expect(registerDirtyDocument).toHaveBeenCalled()

    // Clicking Build Script saves dirty files, invokes Tier A build, and renders native-DLL warning banner.
    const buildBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Build Script'))!
    await act(async () => { buildBtn.click() })
    expect(api.saveScriptFile).toHaveBeenCalled()
    expect(api.buildScriptTierA).toHaveBeenCalled()
    expect(container.textContent).toContain('This local build uses SSIS 17.0 references.')
    expect(container.textContent).toContain('Native / mixed-mode DLL warnings (1)')
    expect(container.textContent).toContain('e_sqlite3.dll')
  })

  it('disables Build Script in Restricted Mode and offers Trust Folder button', async () => {
    const fake = createFakeMonaco()
    const onTrust = vi.fn()
    const workbench = { monaco: fake.monaco, api: {}, ssisStudio: { registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })) } }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root!.render(
        createElement(WorkbenchProvider, {
          workbench: workbench as never,
          children: createElement(ScriptEditorTab, { session: sampleSession(false), onTrustWorkspace: onTrust })
        })
      )
    })

    const buildBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Build Script')) as HTMLButtonElement
    expect(buildBtn.disabled).toBe(true)
    const trustBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Trust Folder'))!
    await act(async () => { trustBtn.click() })
    expect(onTrust).toHaveBeenCalledTimes(1)
  })

  it('guards dirty script close via confirmClose and syncs activeScriptSession trust on trustWorkspace', async () => {
    const closeScriptSession = vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', closed: true } }))
    const confirmClose = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: 'cancel' as const })
      .mockResolvedValueOnce({ ok: true as const, value: 'discard' as const })
    const trustedWorkspace = {
      kind: 'solution' as const,
      name: 'Analytics.sln',
      displayLocation: 'C:/repo/Analytics.sln',
      format: 'sln' as const,
      trusted: true,
      vaultAvailable: false,
      hostState: { status: 'stopped' as const, pid: null, message: '' },
      projects: [{
        id: 'proj-1',
        name: 'WarehouseEtl',
        relativePath: 'WarehouseEtl.dtproj',
        state: 'loaded' as const,
        startup: true,
        trusted: true,
        isExternal: false,
        vaultUnlocked: false,
        protectionLevel: 'DontSaveSensitive',
        deploymentModel: 'Project' as const,
        targetServerVersion: 'SQLServer2022' as const,
        packages: [],
        connectionManagers: [],
        projectParamCount: 0
      }]
    }
    let currentWorkspace = {
      ...trustedWorkspace,
      trusted: false,
      projects: [{ ...trustedWorkspace.projects[0]!, trusted: false }]
    }
    const api = {
      confirmClose,
      ssisStudio: {
        getWorkspace: vi.fn(async () => ({ ok: true as const, value: currentWorkspace })),
        listRecent: vi.fn(async () => ({ ok: true as const, value: [] })),
        listVault: vi.fn(async () => ({ ok: true as const, value: { available: false, entries: [] } })),
        onWorkspaceChanged: vi.fn(() => () => {}),
        onRecentChanged: vi.fn(() => () => {}),
        trustWorkspace: vi.fn(async () => {
          currentWorkspace = trustedWorkspace
          return { ok: true as const, value: trustedWorkspace }
        }),
        closeScriptSession
      }
    }
    const service = new SsisStudioService(api as never)
    await Promise.resolve()
    await Promise.resolve()
    service.setActiveScriptSession(sampleSession(false))
    expect(service.getSnapshot().activeScriptSession?.trusted).toBe(false)

    // Trusting the workspace updates the active script session's trusted flag immediately.
    await service.trustWorkspace('proj-1')
    expect(service.getSnapshot().activeScriptSession?.trusted).toBe(true)

    // Register a dirty script file; first close cancels and keeps session open, second discards and closes.
    service.registerDirtyDocument({
      id: 'ssis-script:sess-1:primary::ScriptMain.cs',
      projectId: 'proj-1',
      name: 'FetchPartnerCsv/ScriptMain.cs',
      revision: 1
    }, async () => true)

    await service.closeScript()
    expect(confirmClose).toHaveBeenCalledTimes(1)
    expect(service.getSnapshot().activeScriptSession?.sessionId).toBe('sess-1')
    expect(closeScriptSession).not.toHaveBeenCalled()

    await service.closeScript()
    expect(confirmClose).toHaveBeenCalledTimes(2)
    expect(service.getSnapshot().activeScriptSession).toBeNull()
    expect(closeScriptSession).toHaveBeenCalledWith({ sessionId: 'sess-1' })

    service.dispose()
  })

  it('flushes pending document edits before completion/hover/F12 and keeps per-file debounce timers isolated', async () => {
    vi.useFakeTimers()
    try {
      const fake = createFakeMonaco()
      const callOrder: string[] = []
      const updatedFiles: string[] = []
      const workbench = {
        monaco: fake.monaco,
        api: {},
        ssisStudio: { registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })) }
      }

      const api: ScriptEditorApi = {
        updateScriptDocument: vi.fn(async input => {
          callOrder.push(`update:${input.relativePath}`)
          updatedFiles.push(input.relativePath)
          return { ok: true as const, value: { sessionId: 'sess-1', version: updatedFiles.length + 1, fileCount: 3 } }
        }),
        saveScriptFile: vi.fn(async input => {
          callOrder.push(`save:${input.relativePath}`)
          return { ok: true as const, value: { saved: true as const, version: 5 } }
        }),
        scriptDiagnostics: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, items: [], truncated: false } })),
        scriptComplete: vi.fn(async input => {
          callOrder.push(`complete:${input.relativePath}`)
          return { ok: true as const, value: { sessionId: 'sess-1', version: 2, items: [], isIncomplete: false } }
        }),
        scriptHover: vi.fn(async input => {
          callOrder.push(`hover:${input.relativePath}`)
          return { ok: true as const, value: { sessionId: 'sess-1', version: 2, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } }
        }),
        scriptDefinition: vi.fn(async input => {
          callOrder.push(`definition:${input.relativePath}`)
          return { ok: true as const, value: { sessionId: 'sess-1', version: 2, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } }
        }),
        buildScriptTierA: vi.fn(async () => ({ ok: false as const, error: 'unused' })),
        closeScriptSession: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', closed: true } }))
      }

      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)
      await act(async () => {
        root!.render(
          createElement(WorkbenchProvider, {
            workbench: workbench as never,
            children: createElement(ScriptEditorTab, { session: sampleSession(true), api })
          })
        )
      })

      const mainModel = [...fake.models.values()].find(m => m.uri.toString().includes('ScriptMain.cs'))!
      const libModel = [...fake.models.values()].find(m => m.uri.toString().includes('TaxCalculator.cs'))!

      // 1. Typing '.' and immediately triggering Monaco completion flushes updateScriptDocument BEFORE scriptComplete.
      await act(async () => { mainModel.setValue('using SharedAnalytics;\npublic class ScriptMain { void M() { TaxCalculator. } }') })
      await act(async () => {
        await fake.getCompletionProvider()!.provideCompletionItems(mainModel, { lineNumber: 2, column: 52 }, { triggerCharacter: '.' })
      })
      expect(callOrder.slice(0, 2)).toEqual(['update:ScriptMain.cs', 'complete:ScriptMain.cs'])
      expect(mainModel.uri.toString()).not.toMatch(/%2f/i)
      const position = { lineNumber: 2, column: 42 }
      await fake.getHoverProvider()!.provideHover(mainModel, position)
      expect(callOrder).toContain('hover:ScriptMain.cs')

      // Even reusing an identical URI must not give a stale model access to this session.
      const stale = { ...mainModel }
      const before = [...callOrder]
      expect(await fake.getCompletionProvider()!.provideCompletionItems(stale, position, {})).toEqual({ suggestions: [] })
      expect(await fake.getHoverProvider()!.provideHover(stale, position)).toBeNull()
      expect(callOrder).toEqual(before)

      // 2. Editing ScriptMain.cs and immediately editing + saving TaxCalculator.cs within 180 ms
      //    must NOT cancel ScriptMain.cs's pending debounce timer.
      callOrder.length = 0
      await act(async () => { mainModel.setValue('using SharedAnalytics;\npublic class ScriptMain { int x = 1; }') })
      await act(async () => { libModel.setValue('namespace SharedAnalytics;\npublic static class TaxCalculator { public static decimal ComputeTax(decimal a) => a; }') })
      const libBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('TaxCalculator.cs'))!
      await act(async () => { libBtn.click() })
      const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Save'))!
      await act(async () => { saveBtn.click() })
      expect(callOrder).toContain('save:TaxCalculator.cs')

      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(callOrder).toContain('update:ScriptMain.cs')
    } finally {
      vi.useRealTimers()
    }
  })

  it('switches between Tier A (net472) and Tier B (.NET 11 Proxy), toggles delivery mode, and dispatches Tier B build', async () => {
    const fake = createFakeMonaco()
    const workbench = {
      monaco: fake.monaco,
      api: {},
      ssisStudio: { registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })), setActiveScriptSession: vi.fn() }
    }

    const tierBSession = (delivery: 'proxyPath' | 'verifiedCache' = 'proxyPath'): SsisScriptEditorSession => ({
      ...sampleSession(true),
      packageId: 'daily',
      targetId: 'script',
      files: sampleSession(true).files.filter(f => f.relativePath !== 'DtsVariables.g.cs'),
      sessionId: `sess-tierb-${delivery}`,
      tier: 'tierB',
      proxyDeliveryMode: delivery,
      targetFramework: defaultTierBTargetFramework,
      batchSize: 10_000,
      referenceNames: ['System.Private.CoreLib.dll', 'Varia.Ssis.ScriptSdk.dll']
    })

    const api: ScriptEditorApi = {
      updateScriptDocument: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 2, fileCount: 3 } })),
      saveScriptFile: vi.fn(async () => ({ ok: true as const, value: { saved: true as const, version: 2 } })),
      scriptDiagnostics: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, items: [], truncated: false } })),
      scriptComplete: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, items: [], isIncomplete: false } })),
      scriptHover: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      scriptDefinition: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      buildScriptTierA: vi.fn(async () => ({ ok: false as const, error: 'unused' })),
      setScriptTier: vi.fn(async input => ({ ok: true as const, value: tierBSession(input.proxyDeliveryMode ?? 'proxyPath') })),
      syncScriptWrappers: vi.fn(),
      buildScriptTierB: vi.fn(async () => ({
        ok: true as const,
        value: {
          ok: true,
          buildId: '00000000-0000-4000-8000-000000000002',
          durationMs: 95,
          stdout: 'Tier B worker built.',
          stderr: '',
          outputTruncated: false,
          diagnostics: [],
          warnings: [],
          assemblyName: 'ST_FetchPartnerCsv.Worker',
          assemblyByteLength: 12_288,
          tier: 'tierB',
          workerSha256Hex: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
          deliveryMode: 'verifiedCache',
          shimCompiled: true
        } satisfies SsisScriptTierABuildOutcome
      })),
      closeScriptSession: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', closed: true } }))
    }

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root!.render(
        createElement(WorkbenchProvider, {
          workbench: workbench as never,
          children: createElement(ScriptEditorTab, { session: sampleSession(true), api })
        })
      )
    })

    // Click Tier B (.NET 11 Proxy) selector button.
    const tierBBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes(`Tier B · ${defaultTierBDisplayName} Proxy`))!
    expect(tierBBtn).toBeDefined()
    expect(container.textContent).toContain('Roslyn: 0 errors')
    vi.mocked(api.scriptDiagnostics!).mockResolvedValueOnce({
      ok: true,
      value: {
        sessionId: 'sess-tierb-proxyPath', version: 1, truncated: false,
        items: [{ projectId: 'primary', relativePath: 'ScriptMain.cs', id: 'CS0103', severity: 'error',
          message: 'Dts is unavailable', startLine: 2, startColumn: 1, endLine: 2, endColumn: 4 }]
      }
    })
    await act(async () => { tierBBtn.click() })
    expect(api.scriptDiagnostics).toHaveBeenLastCalledWith({ sessionId: 'sess-tierb-proxyPath' })
    expect(container.textContent).toContain('Roslyn: 1 error')
    expect(container.textContent).not.toContain('DtsVariables.g.cs')
    expect([...container.querySelectorAll('button')].find(b => b.textContent?.includes('Sync Wrappers'))?.disabled).toBe(true)
    expect(api.setScriptTier).toHaveBeenCalledWith({ sessionId: 'sess-1', tier: 'tierB', proxyDeliveryMode: 'proxyPath' })
    expect(container.textContent).toContain('$Project::ProxyPath')
    expect(container.textContent).toContain('ScriptSdk')
    expect(container.textContent).toContain(`${defaultTierBTargetFramework} · 10k batch`)

    // An arrow key only moves between the tiers: nothing is saved or switched until Enter, Space or a click.
    const tiers = () => [...container!.querySelectorAll<HTMLButtonElement>('[aria-label="Script Execution Tier"] [role="radio"]')]
    const calls = vi.mocked(api.setScriptTier!).mock.calls.length, saves = vi.mocked(api.saveScriptFile!).mock.calls.length
    tiers()[1]!.focus()
    await act(async () => { tiers()[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })) })
    expect(document.activeElement).toBe(tiers()[0])
    expect([vi.mocked(api.setScriptTier!).mock.calls.length, vi.mocked(api.saveScriptFile!).mock.calls.length]).toEqual([calls, saves])
    expect(tiers().map(tier => tier.getAttribute('aria-checked'))).toEqual(['false', 'true'])

    // While a switch runs, the chosen tier keeps focus and takes no second pick.
    let finish!: () => void
    vi.mocked(api.setScriptTier!).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: false, error: 'The project is read-only.' }) }))
    await act(async () => { tiers()[0]!.click() })
    expect(api.setScriptTier).toHaveBeenCalledTimes(calls + 1)
    expect([tiers()[0]!.disabled, tiers()[0]!.getAttribute('aria-disabled'), document.activeElement === tiers()[0]]).toEqual([false, 'true', true])
    await act(async () => { tiers()[0]!.click() })
    expect(api.setScriptTier).toHaveBeenCalledTimes(calls + 1)
    await act(async () => { finish() })
    expect([tiers()[0]!.getAttribute('aria-disabled'), document.activeElement === tiers()[0]]).toEqual([null, true])

    // Click Delivery Mode pill to toggle to Verified Cache (SHA-256).
    const deliveryBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('$Project::ProxyPath'))!
    await act(async () => { deliveryBtn.click() })
    expect(api.setScriptTier).toHaveBeenLastCalledWith({ sessionId: 'sess-tierb-proxyPath', tier: 'tierB', proxyDeliveryMode: 'verifiedCache' })
    expect(container.textContent).toContain('Verified Cache (SHA-256)')

    // Click Build Proxy to dispatch buildScriptTierB and display SHA-256 digest & delivery mode.
    const buildBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Build Proxy'))!
    await act(async () => { buildBtn.click() })
    expect(api.buildScriptTierB).toHaveBeenCalledWith({ sessionId: 'sess-tierb-verifiedCache', proxyDeliveryMode: 'verifiedCache' })
    expect(container.textContent).toContain('SHA-256: abcdef012345')
    expect(container.textContent).toContain('Delivery: Verified Cache')
  })

  it('toggles Tier B Self-Contained (win-x64) mode, updates breadcrumb, and persists runtimeDeployment in varia.script.json', async () => {
    const fake = createFakeMonaco()
    const workbench = {
      monaco: fake.monaco,
      api: {},
      ssisStudio: { registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })), setActiveScriptSession: vi.fn() }
    }

    const baseTierB: SsisScriptEditorSession = {
      ...sampleSession(true),
      sessionId: 'sess-tierb-fd',
      tier: 'tierB',
      proxyDeliveryMode: 'proxyPath',
      runtimeDeployment: 'frameworkDependent',
      targetFramework: defaultTierBTargetFramework,
      batchSize: 10_000,
      referenceNames: ['System.Private.CoreLib.dll', 'Varia.Ssis.ScriptSdk.dll']
    }
    const selfContainedTierB: SsisScriptEditorSession = {
      ...baseTierB,
      sessionId: 'sess-tierb-sc',
      runtimeDeployment: 'selfContained'
    }

    const api: ScriptEditorApi = {
      updateScriptDocument: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-tierb-fd', version: 2, fileCount: 3 } })),
      saveScriptFile: vi.fn(async () => ({ ok: true as const, value: { saved: true as const, version: 2 } })),
      scriptDiagnostics: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-tierb-fd', version: 1, items: [], truncated: false } })),
      scriptComplete: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-tierb-fd', version: 1, items: [], isIncomplete: false } })),
      scriptHover: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-tierb-fd', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      scriptDefinition: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-tierb-fd', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      buildScriptTierA: vi.fn(async () => ({ ok: false as const, error: 'unused' })),
      setScriptTier: vi.fn(async input => ({
        ok: true as const,
        value: input.runtimeDeployment === 'selfContained' ? selfContainedTierB : baseTierB
      })),
      buildScriptTierB: vi.fn(async () => ({
        ok: true as const,
        value: {
          ok: true,
          buildId: '00000000-0000-4000-8000-000000000003',
          durationMs: 140,
          stdout: 'Published self-contained win-x64 worker.',
          stderr: '',
          outputTruncated: false,
          diagnostics: [],
          warnings: [],
          assemblyName: 'ST_FetchPartnerCsv.Worker',
          assemblyByteLength: 68_000_000,
          tier: 'tierB',
          workerSha256Hex: '1122334455667788112233445566778811223344556677881122334455667788',
          deliveryMode: 'proxyPath',
          runtimeDeployment: 'selfContained',
          shimCompiled: true
        } satisfies SsisScriptTierABuildOutcome
      })),
      closeScriptSession: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-tierb-sc', closed: true } }))
    }

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(
        createElement(WorkbenchProvider, {
          workbench: workbench as never,
          children: createElement(ScriptEditorTab, { session: baseTierB, api })
        })
      )
    })

    expect(container.textContent).toContain('Framework-Dependent')
    expect(container.textContent).toContain('Self-Contained (win-x64)')
    expect(container.textContent).not.toContain('win-x64 self-contained')

    // Toggle to Self-Contained (win-x64) -> calls setScriptTier and updates breadcrumb.
    const scBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Self-Contained (win-x64)'))!
    await act(async () => { scBtn.click() })
    expect(api.setScriptTier).toHaveBeenCalledWith({
      sessionId: 'sess-tierb-fd',
      tier: 'tierB',
      proxyDeliveryMode: 'proxyPath',
      runtimeDeployment: 'selfContained'
    })
    expect(container.textContent).toContain(`${defaultTierBTargetFramework} · win-x64 self-contained · 10k batch`)

    // Building in Self-Contained mode forwards runtimeDeployment='selfContained' and shows summary badge.
    const buildBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Build Proxy'))!
    await act(async () => { buildBtn.click() })
    expect(api.buildScriptTierB).toHaveBeenCalledWith({
      sessionId: 'sess-tierb-sc',
      proxyDeliveryMode: 'proxyPath',
      runtimeDeployment: 'selfContained'
    })
    expect(container.textContent).toContain('Runtime: Self-Contained (win-x64)')
  })

  it('preserves dirty state if edited mid-save, serializes update/save per file, and re-scans contract on save (P0-16 & P1-21)', async () => {
    vi.useFakeTimers()
    try {
      const fake = createFakeMonaco()
      const dirtyDisposeSpies: ReturnType<typeof vi.fn>[] = []
      const registerDirtyDocument = vi.fn(() => {
        const dispose = vi.fn()
        dirtyDisposeSpies.push(dispose)
        return { dispose }
      })
      const workbench = {
        monaco: fake.monaco,
        api: {},
        ssisStudio: { registerDirtyDocument, setActiveScriptSession: vi.fn() }
      }

      const callOrder: string[] = []
      let resolveSave: ((v: { ok: true; value: { saved: true; version: number } }) => void) | null = null
      let scanCalls = 0

      const api: ScriptEditorApi = {
        updateScriptDocument: vi.fn(async input => {
          callOrder.push(`update:${input.content}`)
          return { ok: true as const, value: { sessionId: 'sess-1', version: 2, fileCount: 3 } }
        }),
        saveScriptFile: vi.fn(input => {
          callOrder.push(`save-start:${input.content}`)
          return new Promise<{ ok: true; value: { saved: true; version: number } }>(resolve => {
            resolveSave = res => {
              callOrder.push(`save-end:${input.content}`)
              resolve(res)
            }
          })
        }),
        scriptDiagnostics: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, items: [], truncated: false } })),
        scriptComplete: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, items: [], isIncomplete: false } })),
        scriptHover: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
        scriptDefinition: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
        buildScriptTierA: vi.fn(async () => ({ ok: false as const, error: 'unused' })),
        closeScriptSession: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', closed: true } })),
        scanScriptContract: vi.fn(async () => {
          scanCalls += 1
          return {
            ok: true as const,
            value: {
              isShared: false,
              kind: 'scriptTask' as const,
              tier: 'tierA' as const,
              bindingHash: `hash-${scanCalls}`,
              contract: {
                inputs: scanCalls >= 2 ? [{ name: 'BatchDate', clrType: 'string', required: true }] : [],
                outputs: [],
                inputColumns: [],
                outputColumns: []
              },
              variableBindings: {},
              inputColumnBindings: {},
              outputColumnBindings: {},
              diagnostics: [],
              availableVariables: ['User::BatchDate'],
              availableInputColumns: [],
              availableOutputColumns: []
            }
          }
        })
      }

      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)
      await act(async () => {
        root!.render(createElement(WorkbenchProvider, {
          workbench: workbench as never,
          children: createElement(ScriptEditorTab, { session: sampleSession(true), api })
        }))
      })
      expect(scanCalls).toBe(1)

      const mainModel = [...fake.models.values()].find(m => m.uri.toString().includes('ScriptMain.cs'))!
      await act(async () => { mainModel.setValue('v1') })

      // Click Save while v1 is in model
      const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Save'))!
      act(() => { saveBtn.click() })
      await act(async () => { await Promise.resolve() })
      expect(resolveSave).not.toBeNull()

      // User keeps typing v2 while save(v1) is in flight & debounce timer fires (> 180ms)
      await act(async () => { mainModel.setValue('v2') })
      const latestDirtyDispose = dirtyDisposeSpies[dirtyDisposeSpies.length - 1]!
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })

      // Serialized per-file promise chain: update(v2) must NOT run before save(v1) completes
      expect(callOrder).toEqual(['save-start:v1'])

      // Now finish save(v1)
      await act(async () => {
        resolveSave!({ ok: true, value: { saved: true, version: 2 } })
        await Promise.resolve()
        await Promise.resolve()
      })

      // Dirty state stays active (v2 !== v1), dirty guard was NOT disposed, update(v2) ran AFTER save(v1), and contract was re-scanned
      expect(latestDirtyDispose).not.toHaveBeenCalled()
      expect(container.textContent).toContain('Save*')
      expect(callOrder).toEqual(['save-start:v1', 'save-end:v1', 'update:v2'])
      expect(scanCalls).toBeGreaterThanOrEqual(2)
      expect(container.textContent).toContain('BatchDate')
    } finally {
      vi.useRealTimers()
    }
  })

  it('guards dirty edits on detach, syncs setActiveScriptSession, reconciles models on session.files updates, and honors cancellation/version in completions & hovers (P1-21)', async () => {
    const fake = createFakeMonaco()
    const confirmClose = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: 'cancel' as const })
      .mockResolvedValueOnce({ ok: true as const, value: 'save' as const })
    const setActiveScriptSession = vi.fn()
    const workbench = {
      monaco: fake.monaco,
      ssisStudio: {
        registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })),
        setActiveScriptSession,
        refreshSharedScripts: vi.fn()
      }
    }

    const linkedSession: SsisScriptEditorSession = {
      ...sampleSession(true),
      packageId: 'pkg-1',
      targetId: 'task-1',
      isLinked: true,
      sourcePath: 'shared-scripts/FetchPartnerCsv'
    }
    const detachedSession: SsisScriptEditorSession = {
      ...linkedSession,
      sessionId: 'sess-detached',
      isLinked: false,
      sourcePath: 'scripts/DailyWarehouseLoad/FetchPartnerCsv'
    }

    let resolveComplete: ((res: { ok: true; value: { sessionId: string; version: number; items: { label: string; kind: string; sortOrder: number }[]; isIncomplete: boolean } }) => void) | null = null
    const api: ScriptEditorApi = {
      updateScriptDocument: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 2, fileCount: 3 } })),
      saveScriptFile: vi.fn(async () => ({ ok: true as const, value: { saved: true as const, version: 2 } })),
      scriptDiagnostics: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, items: [], truncated: false } })),
      scriptComplete: vi.fn(() => new Promise<{ ok: true; value: { sessionId: string; version: number; items: { label: string; kind: string; sortOrder: number }[]; isIncomplete: boolean } }>(resolve => { resolveComplete = resolve })),
      confirmClose,
      scriptHover: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, found: true, signature: 'void Foo()', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4 } })),
      scriptDefinition: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      buildScriptTierA: vi.fn(async () => ({ ok: false as const, error: 'unused' })),
      closeScriptSession: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', closed: true } })),
      detachSharedScript: vi.fn(async () => ({
        ok: true as const,
        value: {
          newSourcePath: 'scripts/DailyWarehouseLoad/FetchPartnerCsv',
          previousSourcePath: 'shared-scripts/FetchPartnerCsv',
          newVstaProjectName: 'ST_Local',
          copiedFiles: ['ScriptMain.cs']
        }
      })),
      openScript: vi.fn(async () => ({ ok: true as const, value: detachedSession }))
    }

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(WorkbenchProvider, {
        workbench: workbench as never,
        children: createElement(ScriptEditorTab, { session: linkedSession, api })
      }))
    })

    // 1. CancellationToken & model.getVersionId() checks in completion & hover providers
    const mainModel = [...fake.models.values()].find(m => m.uri.toString().includes('ScriptMain.cs'))!
    const cancelledComp = await fake.getCompletionProvider()!.provideCompletionItems(mainModel, { lineNumber: 1, column: 1 }, {}, { isCancellationRequested: true }) as { suggestions: unknown[] }
    expect(cancelledComp.suggestions).toEqual([])
    const cancelledHover = await fake.getHoverProvider()!.provideHover(mainModel, { lineNumber: 1, column: 1 }, { isCancellationRequested: true })
    expect(cancelledHover).toBeNull()

    // Mutating model while scriptComplete is in flight drops stale suggestions via getVersionId()
    const pendingCompPromise = fake.getCompletionProvider()!.provideCompletionItems(mainModel, { lineNumber: 1, column: 1 }, {}, { isCancellationRequested: false })
    await act(async () => { await Promise.resolve() })
    await act(async () => { mainModel.setValue('// changed mid-completion') })
    resolveComplete!({ ok: true, value: { sessionId: 'sess-1', version: 1, items: [{ label: 'StaleItem', kind: 'method', sortOrder: 1 }], isIncomplete: false } })
    const staleComp = await pendingCompPromise as { suggestions: unknown[] }
    expect(staleComp.suggestions).toEqual([])

    // 2. Reconcile Monaco models when session.files updates under the same sessionId
    const updatedSession: SsisScriptEditorSession = {
      ...linkedSession,
      files: [
        linkedSession.files[0]!,
        {
          projectId: 'primary',
          projectName: 'FetchPartnerCsv',
          isSharedLibrary: false,
          relativePath: 'Helper.cs',
          displayPath: 'scripts/DailyWarehouseLoad/FetchPartnerCsv/Helper.cs',
          content: 'public static class Helper {}',
          readOnly: false,
          language: 'csharp'
        }
      ]
    }
    await act(async () => {
      root!.render(createElement(WorkbenchProvider, {
        workbench: workbench as never,
        children: createElement(ScriptEditorTab, { session: updatedSession, api })
      }))
    })
    expect([...fake.models.keys()].some(u => u.includes('Helper.cs'))).toBe(true)
    expect([...fake.models.keys()].some(u => u.includes('TaxCalculator.cs'))).toBe(false)
    // Dirty ScriptMain.cs preserved its edits
    expect(mainModel.getValue()).toBe('// changed mid-completion')

    // 3. Detach prompts when dirty: Cancel aborts detach; Save persists and calls setActiveScriptSession(nextSession)
    const detachBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Detach to Local Copy'))!
    await act(async () => { detachBtn.click() })
    expect(confirmClose).toHaveBeenCalledTimes(1)
    expect(api.detachSharedScript).not.toHaveBeenCalled()

    await act(async () => { detachBtn.click() })
    expect(confirmClose).toHaveBeenCalledTimes(2)
    expect(api.saveScriptFile).toHaveBeenCalledTimes(1)
    expect(api.detachSharedScript).toHaveBeenCalledTimes(1)
    expect(setActiveScriptSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-detached', isLinked: false }))
  })

  it('ScriptBindingInspector generates unique useId() datalist IDs and preserves dirty state across concurrent saves (P1-21)', async () => {
    let resolveSave: ((ok: boolean) => void) | null = null
    const onSaveBindings = vi.fn(() => new Promise<boolean>(resolve => { resolveSave = resolve }))
    const scan = {
      isShared: false,
      kind: 'scriptTask' as const,
      tier: 'tierA' as const,
      bindingHash: 'h1',
      contract: {
        inputs: [{ name: 'Region', clrType: 'string', required: true }],
        outputs: [],
        inputColumns: [],
        outputColumns: []
      },
      variableBindings: { Region: 'User::OldRegion' },
      inputColumnBindings: {},
      outputColumnBindings: {},
      diagnostics: [],
      availableVariables: ['User::OldRegion', 'User::NewRegion'],
      availableInputColumns: [],
      availableOutputColumns: []
    }

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement('div', null,
        createElement(ScriptBindingInspector, {
          scriptName: 'SameScript',
          sourcePath: 'scripts/Pkg/TaskA',
          kind: 'scriptTask',
          isLinked: false,
          trusted: true,
          contractScan: scan,
          canEditBindings: true,
          canDetach: false,
          onSaveBindings
        }),
        createElement(ScriptBindingInspector, {
          scriptName: 'SameScript',
          sourcePath: 'scripts/Pkg/TaskA',
          kind: 'scriptTask',
          isLinked: false,
          trusted: true,
          contractScan: scan,
          canEditBindings: true,
          canDetach: false
        })
      ))
    })

    // Unique datalist IDs across multiple mounted inspectors with identical scriptName
    const datalists = [...container.querySelectorAll('datalist')]
    const ids = datalists.map(d => d.id)
    expect(new Set(ids).size).toBe(ids.length)

    // Edit input -> Save -> edit again while save is in flight -> dirty remains true when save resolves
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Bind Input Variable Region"]')!
    const setVal = (v: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, v)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    act(() => { setVal('User::NewRegion') })
    const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Save Bindings')) as HTMLButtonElement
    expect(saveBtn.disabled).toBe(false)

    act(() => { saveBtn.click() })
    expect(resolveSave).not.toBeNull()

    // Newer edit while save is in flight
    act(() => { setVal('User::NewerRegion') })
    await act(async () => {
      resolveSave!(true)
      await Promise.resolve()
    })
    expect(saveBtn.disabled).toBe(false)
    expect(input.value).toBe('User::NewerRegion')
  })
})

describe('SsisScriptEditorHost bounds & atomic validation', () => {
  it('opens Tier A with the Build Script references for the manifest version, keeping paths out of the renderer', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'varia-script-host-refs-'))
    try {
      const canonicalRoot = realpathSync.native(temp)
      const sourcePath = 'scripts/Task'
      const folder = join(canonicalRoot, sourcePath)
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'ScriptMain.cs'), 'public class ScriptMain {}')
      const manifest = join(folder, 'varia.script.json')
      await writeFile(manifest, JSON.stringify({
        tier: 'tierA', targetServerVersion: 'SQLServer2025',
        configuredRefDir: 'untrusted', allowlistedReferencePaths: ['untrusted/Microsoft.SqlServer.ScriptTask.dll']
      }))
      const names = ['Microsoft.SqlServer.ManagedDTS.dll', 'Microsoft.SqlServer.ScriptTask.dll']
      const paths = names.map(name => join(canonicalRoot, 'installed', name))
      const discover = vi.fn(async () => ({ complete: false, resolved: paths.map(filePath => ({ filePath })) }))
      const open = vi.fn(async () => ({ sessionId: 'sess-ref', version: 1, referenceCount: 2, referenceNames: names }))
      const host = new SsisScriptEditorHost({
        backend: { request: discover as never },
        scriptLang: { state: { status: 'standby' }, request: open as never },
        registry: { get: () => ({ id: 'project', canonicalRoot, kind: 'project' } as never) },
        trust: { isTrusted: async () => false }
      })
      const input = { projectId: 'project', sourcePath }
      const view = await host.openScript(input)
      expect(discover).toHaveBeenCalledExactlyOnceWith('ssisStudio.scripts.discoverRefs', { targetServerVersion: 'SQLServer2025', allowInstalledFallback: true })
      expect(open).toHaveBeenCalledWith('scriptLang.openSession', expect.objectContaining({
        tier: 'tierA', targetServerVersion: 'SQLServer2025', allowlistedReferencePaths: paths, optionalReferences: true
      }), expect.anything())
      expect(view.referenceNames).toEqual(names)
      expect(JSON.stringify(view)).not.toContain('installed')
      await host.closeSession({ sessionId: view.sessionId })
      open.mockClear()
      await writeFile(manifest, JSON.stringify({ tier: 'tierB' }))
      const tierB = await host.openScript(input)
      expect(discover).toHaveBeenCalledTimes(1)
      expect(open).toHaveBeenCalledWith('scriptLang.openSession', expect.not.objectContaining({
        allowlistedReferencePaths: expect.anything()
      }), expect.anything())
      await host.closeSession({ sessionId: tierB.sessionId })
      await writeFile(manifest, JSON.stringify({ tier: 'tierA' }))
      discover.mockRejectedValueOnce(new Error('Discovery unavailable'))
      open.mockClear()
      const fallback = await host.openScript(input)
      expect(discover).toHaveBeenLastCalledWith('ssisStudio.scripts.discoverRefs', { targetServerVersion: 'SQLServer2022', allowInstalledFallback: true })
      expect(open).toHaveBeenCalledWith('scriptLang.openSession', expect.not.objectContaining({
        allowlistedReferencePaths: expect.anything()
      }), expect.anything())
      await host.closeSession({ sessionId: fallback.sessionId })
      open.mockClear()
      discover.mockImplementationOnce(async () => {
        host.closeSessionsForProject(input.projectId)
        return { complete: false, resolved: [] }
      })
      await expect(host.openScript(input)).rejects.toThrow(/closed while opening/)
      expect(open).not.toHaveBeenCalled()
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  })

  it('enforces pre-read byte cap, enumeration file cap, baseDir containment, and validates before writing disk on saveFile', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'varia-script-host-bounds-'))
    try {
      const canonicalRoot = realpathSync.native(temp)
      const scriptDir = join(canonicalRoot, 'scripts', 'TaskA')
      const siblingDir = join(canonicalRoot, 'secrets')
      await mkdir(scriptDir, { recursive: true })
      await mkdir(siblingDir, { recursive: true })
      await writeFile(join(siblingDir, 'Secret.cs'), 'class Secret {}', 'utf8')

      const makeHost = (updateResult: 'ok' | 'reject' = 'ok') => new SsisScriptEditorHost({
        scriptLang: {
          state: { status: 'ready', generation: 1, pid: 100, runtime: '.NET 11', platform: 'win' },
          request: vi.fn(async (method: string) => {
            if (method === 'scriptLang.openSession') {
              return { sessionId: 'sess-bound', version: 1, fileCount: 1, sharedLibraryCount: 0, referenceCount: 1, referenceNames: [] }
            }
            if (method === 'scriptLang.updateDocument') {
              if (updateResult === 'reject') {
                throw new Error('C# scripting directives (#r / #load) are forbidden.')
              }
              return { sessionId: 'sess-bound', version: 2, fileCount: 1 }
            }
            return { sessionId: 'sess-bound', closed: true }
          }) as never
        },
        registry: {
          get: () => ({ id: 'proj-1', canonicalRoot, name: 'Test', kind: 'solution' } as never)
        },
        trust: {
          isTrusted: async () => true
        }
      })

      // 1. Pre-read byte cap rejects huge .cs files before readFile (using sparse truncate so disk I/O is instant).
      const hugeFile = join(scriptDir, 'Huge.cs')
      await writeFile(hugeFile, '', 'utf8')
      await truncate(hugeFile, scriptLangLimits.maxFileChars * 4 + 16)
      await expect(makeHost().openScript({
        projectId: 'proj-1',
        sourcePath: 'scripts/TaskA',
        scriptName: 'TaskA'
      })).rejects.toThrow(/exceeds maximum size limit/)
      await rm(hugeFile, { force: true })

      // 2. Enumeration file-count cap rejects > maxFilesPerSession files before reading them all.
      const manyDir = join(canonicalRoot, 'scripts', 'TooMany')
      await mkdir(manyDir, { recursive: true })
      for (let i = 0; i <= scriptLangLimits.maxFilesPerSession; i++) {
        await writeFile(join(manyDir, `F${i}.cs`), `class F${i} {}`, 'utf8')
      }
      await expect(makeHost().openScript({
        projectId: 'proj-1',
        sourcePath: 'scripts/TooMany',
        scriptName: 'TooMany'
      })).rejects.toThrow(/exceeds maximum of .* source files/)

      // 3. Intra-root directory junction/symlink escaping scriptDir into sibling folder inside canonicalRoot is refused.
      const escapeDir = join(canonicalRoot, 'scripts', 'Escape')
      await mkdir(escapeDir, { recursive: true })
      await writeFile(join(escapeDir, 'ScriptMain.cs'), 'class ScriptMain {}', 'utf8')
      let linkCreated = false
      try {
        await symlink(siblingDir, join(escapeDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
        linkCreated = true
      } catch {
        // Skip only if OS forbids link creation.
      }
      if (linkCreated) {
        await expect(makeHost().openScript({
          projectId: 'proj-1',
          sourcePath: 'scripts/Escape',
          scriptName: 'Escape'
        })).rejects.toThrow(/escapes its containing script or shared library directory|symlink|reparse|escapes/i)
      }

      // 4. saveFile validates with scriptLang.updateDocument BEFORE mutating disk.
      const validDir = join(canonicalRoot, 'scripts', 'AtomicSave')
      await mkdir(validDir, { recursive: true })
      const mainPath = join(validDir, 'ScriptMain.cs')
      await writeFile(mainPath, 'public class Original {}\n', 'utf8')
      const rejectingHost = makeHost('reject')
      const opened = await rejectingHost.openScript({
        projectId: 'proj-1',
        sourcePath: 'scripts/AtomicSave',
        scriptName: 'AtomicSave'
      })
      await expect(rejectingHost.saveFile({
        sessionId: opened.sessionId,
        projectId: 'primary',
        relativePath: 'ScriptMain.cs',
        content: '#r "evil.dll"\npublic class Mutated {}\n'
      })).rejects.toThrow(/forbidden/)
      expect(await readFile(mainPath, 'utf8')).toBe('public class Original {}\n')

      // 5. Opening via a contained .cs file path (as Solution Explorer script nodes provide) resolves its containing folder cleanly.
      const openedFromFile = await makeHost().openScript({
        projectId: 'proj-1',
        sourcePath: 'scripts/AtomicSave/ScriptMain.cs',
        scriptName: 'AtomicSave'
      })
      expect(openedFromFile.sourcePath).toBe('scripts/AtomicSave')
      expect(openedFromFile.files.some(f => f.relativePath === 'ScriptMain.cs')).toBe(true)

      // 6. setScriptTier persists runtimeDeployment='selfContained' to varia.script.json and reloads it on openScript.
      const wrappers = ['BufferWrapper.cs', 'ComponentWrapper.cs', 'BufferWrapper.g.cs', 'ComponentWrapper.g.cs', 'DtsVariables.g.cs']
      for (const wrapper of [...wrappers, 'UserHelper.g.cs']) await writeFile(join(validDir, wrapper), '// generated', 'utf8')
      const hostForTier = makeHost()
      const initial = await hostForTier.openScript({
        projectId: 'proj-1',
        sourcePath: 'scripts/AtomicSave',
        scriptName: 'AtomicSave'
      })
      expect(initial.runtimeDeployment).toBe('frameworkDependent')
      expect(initial.files.map(f => f.relativePath)).toEqual(expect.arrayContaining(wrappers))
      const switched = await hostForTier.setScriptTier({
        sessionId: initial.sessionId,
        tier: 'tierB',
        proxyDeliveryMode: 'verifiedCache',
        runtimeDeployment: 'selfContained'
      })
      expect(switched.tier).toBe('tierB')
      expect(switched.proxyDeliveryMode).toBe('verifiedCache')
      expect(switched.runtimeDeployment).toBe('selfContained')
      const tierBFiles = switched.files.map(f => f.relativePath)
      for (const wrapper of wrappers) expect(tierBFiles).not.toContain(wrapper)
      expect(tierBFiles).toEqual(expect.arrayContaining(['ScriptMain.cs', 'UserHelper.g.cs']))
      const savedManifest = JSON.parse(await readFile(join(validDir, 'varia.script.json'), 'utf8')) as Record<string, unknown>
      expect(savedManifest.runtimeDeployment).toBe('selfContained')
      const backToA = await hostForTier.setScriptTier({ sessionId: switched.sessionId, tier: 'tierA' })
      expect(backToA.files.map(f => f.relativePath)).toEqual(expect.arrayContaining(wrappers))

      // 7. Opening a project-relative script path inside a nested multi-project .sln resolves cleanly within canonicalRoot.
      const nestedScriptDir = join(canonicalRoot, 'SubProj', 'scripts', 'LoadSales', 'EnrichRates')
      await mkdir(nestedScriptDir, { recursive: true })
      await writeFile(join(nestedScriptDir, 'ScriptMain.cs'), 'public class Enrich {}\n', 'utf8')
      const nestedHost = new SsisScriptEditorHost({
        scriptLang: {
          state: { status: 'ready', generation: 1, pid: 1001, runtime: '.NET 11', platform: process.platform },
          request: vi.fn(async (method: string) => {
            if (method === 'scriptLang.open') return { sessionId: 'sess-nested', version: 1, fileCount: 1, referenceCount: 4 }
            return { sessionId: 'sess-nested', version: 1, items: [], truncated: false }
          }) as never
        },
        registry: {
          get: (id: string) => id === 'proj-sub'
            ? { id, kind: 'project', canonicalRoot, canonicalPath: join(canonicalRoot, 'SubProj', 'SubProj.dtproj'), isExternal: false }
            : undefined
        },
        trust: { isTrusted: async () => true }
      })
      const openedNested = await nestedHost.openScript({
        projectId: 'proj-sub',
        packageId: 'pkg-sales',
        targetId: '{LOAD-RATES}',
        sourcePath: 'scripts/LoadSales/EnrichRates/ScriptMain.cs',
        scriptName: 'EnrichRates'
      })
      expect(openedNested.sourcePath).toBe('SubProj/scripts/LoadSales/EnrichRates')
      expect(nestedHost.getSessionSourceInfo(openedNested.sessionId)).toEqual({
        projectId: 'proj-sub', sourcePath: openedNested.sourcePath, packageId: 'pkg-sales', targetId: '{LOAD-RATES}'
      })
      expect(openedNested.files.some(f => f.relativePath === 'ScriptMain.cs')).toBe(true)
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {})
    }
  })
})

describe('SsisScriptEditorHost Phase 2 manifest refs, file creation, library discovery, NuGet verify & standalone support', () => {
  it('updates varia.script.json references atomically, reloads Roslyn without leaking NuGet packages, preserves shared-script cleanliness, and blocks traversal/overlaps', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'varia-script-refs-'))
    try {
      const canonicalRoot = realpathSync.native(temp)
      const scriptDir = join(canonicalRoot, 'scripts', 'PkgA', 'TransformTask')
      const sharedScriptDir = join(canonicalRoot, 'shared-scripts', 'CommonAudit')
      const libDir = join(canonicalRoot, 'libs', 'CommonUtils')
      const nestedInsideScript = join(scriptDir, 'NestedLib')
      await mkdir(scriptDir, { recursive: true })
      await mkdir(sharedScriptDir, { recursive: true })
      await mkdir(libDir, { recursive: true })
      await mkdir(nestedInsideScript, { recursive: true })

      await writeFile(join(scriptDir, 'ScriptMain.cs'), 'public class ScriptMain {}\n', 'utf8')
      await writeFile(join(scriptDir, 'varia.script.json'), JSON.stringify({
        schemaVersion: 1,
        kind: 'scriptTask',
        vstaProjectName: 'ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        language: 'CSharp',
        targetServerVersion: 'SQLServer2022',
        tier: 'tierA',
        entryPoint: 'Main',
        readOnlyVariables: ['User::Region'],
        packages: [{ id: 'OldPkg', version: '1.0.0' }],
        sharedLibraries: []
      }, null, 2) + '\n', 'utf8')

      await writeFile(join(sharedScriptDir, 'AuditMain.cs'), 'public class AuditMain {}\n', 'utf8')
      await writeFile(join(sharedScriptDir, 'varia.script.json'), JSON.stringify({
        schemaVersion: 1,
        kind: 'scriptTask',
        isShared: true,
        language: 'CSharp',
        tier: 'tierB',
        entryPoint: 'Main'
      }, null, 2) + '\n', 'utf8')

      await writeFile(join(libDir, 'CommonUtils.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>netstandard2.0</TargetFramework></PropertyGroup></Project>\n', 'utf8')
      await writeFile(join(libDir, 'Helpers.cs'), 'namespace CommonUtils; public static class Helpers {}\n', 'utf8')

      const openCalls: Record<string, unknown>[] = []
      let sessionCounter = 0
      const host = new SsisScriptEditorHost({
        scriptLang: {
          state: { status: 'ready', generation: 1, pid: 200, runtime: '.NET 11', platform: process.platform },
          request: vi.fn(async (method: string, params: Record<string, unknown>) => {
            if (method === 'scriptLang.openSession') {
              openCalls.push(params)
              return { sessionId: `sess-${++sessionCounter}`, version: 1, fileCount: 1, sharedLibraryCount: 0, referenceCount: 2, referenceNames: ['System.Runtime.dll'] }
            }
            return { sessionId: params.sessionId, closed: true }
          }) as never
        },
        registry: {
          get: (id: string) => id === 'proj-1'
            ? { id, kind: 'solution', canonicalRoot, canonicalPath: join(canonicalRoot, 'Demo.sln'), isExternal: false }
            : undefined
        },
        trust: { isTrusted: async () => true }
      })

      const opened = await host.openScript({ projectId: 'proj-1', sourcePath: 'scripts/PkgA/TransformTask', scriptName: 'TransformTask' })
      expect(opened.packages).toEqual([{ id: 'OldPkg', version: '1.0.0' }])

      // Update packages + sharedLibraries on open session -> persists atomically, preserves readOnlyVariables, reloads Roslyn.
      const updated = await host.updateScriptManifestReferences({
        sessionId: opened.sessionId,
        packages: [
          { id: 'Newtonsoft.Json', version: '13.0.3' },
          { id: 'newtonsoft.json', version: '12.0.0' }, // duplicate id ignored
          { id: 'CsvHelper', version: '33.0.1' }
        ],
        sharedLibraries: [{ path: 'libs/CommonUtils/CommonUtils.csproj', targetFramework: 'netstandard2.0' }]
      })
      expect(updated.packages).toEqual([
        { id: 'Newtonsoft.Json', version: '13.0.3' },
        { id: 'CsvHelper', version: '33.0.1' }
      ])
      expect(updated.sharedLibraries).toEqual([
        { path: 'libs/CommonUtils/CommonUtils.csproj', targetFramework: 'netstandard2.0' }
      ])
      expect(updated.reloadedSession).toBeDefined()
      expect(updated.reloadedSession!.packages).toEqual(updated.packages)
      expect(updated.reloadedSession!.sharedLibraries).toHaveLength(1)
      expect(updated.reloadedSession!.sharedLibraries[0]!.manifestPath).toBe('libs/CommonUtils/CommonUtils.csproj')

      // Roslyn openSession received sharedLibraries ONLY — never NuGet packages!
      const lastOpenParams = openCalls[openCalls.length - 1]!
      expect('packages' in lastOpenParams).toBe(false)
      expect(Array.isArray(lastOpenParams.sharedLibraries)).toBe(true)

      const persisted = JSON.parse(await readFile(join(scriptDir, 'varia.script.json'), 'utf8')) as Record<string, unknown>
      expect(persisted.readOnlyVariables).toEqual(['User::Region'])
      expect(persisted.vstaProjectName).toBe('ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
      expect(persisted.packages).toEqual(updated.packages)

      // Shared script stays strictly free of vstaProjectName & targetServerVersion (headless update without open session).
      // Also verify malformed/duplicate sharedLibraries entries in raw manifest are normalized cleanly on read-back.
      await writeFile(join(sharedScriptDir, 'varia.script.json'), JSON.stringify({
        schemaVersion: 1,
        kind: 'scriptTask',
        isShared: true,
        language: 'CSharp',
        tier: 'tierB',
        entryPoint: 'Main',
        sharedLibraries: [
          null,
          123,
          { path: '' },
          { path: 'libs/CommonUtils/CommonUtils.csproj', targetFramework: 'netstandard2.0' },
          { path: 'libs/commonutils/commonutils.csproj' }
        ]
      }, null, 2) + '\n', 'utf8')
      const sharedRes = await host.updateScriptManifestReferences({
        projectId: 'proj-1',
        sourcePath: 'shared-scripts/CommonAudit',
        packages: [{ id: 'Dapper', version: '2.1.35' }]
      })
      expect(sharedRes.reloadedSession).toBeUndefined()
      expect(sharedRes.sharedLibraries).toEqual([
        { path: 'libs/CommonUtils/CommonUtils.csproj', targetFramework: 'netstandard2.0' }
      ])
      const persistedShared = JSON.parse(await readFile(join(sharedScriptDir, 'varia.script.json'), 'utf8')) as Record<string, unknown>
      expect(persistedShared.isShared).toBe(true)
      expect(persistedShared.vstaProjectName).toBeUndefined()
      expect(persistedShared.targetServerVersion).toBeUndefined()
      expect(persistedShared.tier).toBe('tierB')

      // Security rejections: traversal, non-existent lib, and overlapping scriptDir (same, parent, child).
      await expect(host.updateScriptManifestReferences({
        sessionId: updated.reloadedSession!.sessionId,
        sharedLibraries: [{ path: '../outside/Evil.csproj' }]
      })).rejects.toThrow(/traversal|escapes|prohibited/i)

      await expect(host.updateScriptManifestReferences({
        sessionId: updated.reloadedSession!.sessionId,
        sharedLibraries: [{ path: 'libs/DoesNotExist.csproj' }]
      })).rejects.toThrow(/does not exist/i)

      await expect(host.updateScriptManifestReferences({
        sessionId: updated.reloadedSession!.sessionId,
        sharedLibraries: [{ path: 'scripts/PkgA/TransformTask' }]
      })).rejects.toThrow(/overlaps/i)

      await expect(host.updateScriptManifestReferences({
        sessionId: updated.reloadedSession!.sessionId,
        sharedLibraries: [{ path: 'scripts/PkgA' }]
      })).rejects.toThrow(/overlaps/i)

      await expect(host.updateScriptManifestReferences({
        sessionId: updated.reloadedSession!.sessionId,
        sharedLibraries: [{ path: 'scripts/PkgA/TransformTask/NestedLib' }]
      })).rejects.toThrow(/overlaps/i)
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('creates C# files atomically in createScriptFile and rejects generated/reserved/traversal/duplicate names and file-count overflow', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'varia-script-create-file-'))
    try {
      const canonicalRoot = realpathSync.native(temp)
      const scriptDir = join(canonicalRoot, 'scripts', 'PkgA', 'MyTask')
      await mkdir(scriptDir, { recursive: true })
      await writeFile(join(scriptDir, 'ScriptMain.cs'), 'public class ScriptMain {}\n', 'utf8')

      let sessionCounter = 0
      const host = new SsisScriptEditorHost({
        scriptLang: {
          state: { status: 'ready', generation: 1, pid: 201, runtime: '.NET 11', platform: process.platform },
          request: vi.fn(async (method: string, params: Record<string, unknown>) => {
            if (method === 'scriptLang.openSession') {
              return { sessionId: `sess-cf-${++sessionCounter}`, version: 1, fileCount: 1, sharedLibraryCount: 0, referenceCount: 1, referenceNames: [] }
            }
            return { sessionId: params.sessionId, closed: true }
          }) as never
        },
        registry: {
          get: (id: string) => id === 'proj-1'
            ? { id, kind: 'solution', canonicalRoot, canonicalPath: join(canonicalRoot, 'Demo.sln'), isExternal: false }
            : undefined
        },
        trust: { isTrusted: async () => true }
      })

      const opened = await host.openScript({ projectId: 'proj-1', sourcePath: 'scripts/PkgA/MyTask' })

      // Valid creation
      const created = await host.createScriptFile({ sessionId: opened.sessionId, fileName: 'RowParser.cs' })
      expect(created.createdRelativePath).toBe('RowParser.cs')
      expect(created.session.files.some(f => f.relativePath === 'RowParser.cs')).toBe(true)
      const diskText = await readFile(join(scriptDir, 'RowParser.cs'), 'utf8')
      expect(diskText).toContain('public sealed class RowParser')

      const activeId = created.session.sessionId

      // Rejections: generated suffixes, legacy wrappers, Windows reserved names, case-insensitive duplicates, traversal
      for (const badName of [
        'DtsVariables.g.cs',
        'BufferWrapper.cs',
        'ComponentWrapper.cs',
        'CON.cs',
        'NUL.helper.cs',
        'COM1.cs',
        'LPT9.cs',
        'scriptmain.cs',
        'rowparser.cs',
        '../Escape.cs',
        'sub/Nested.cs'
      ]) {
        await expect(host.createScriptFile({ sessionId: activeId, fileName: badName }), badName).rejects.toThrow()
      }

      // Enforce scriptLangLimits.maxFilesPerSession
      const fullDir = join(canonicalRoot, 'scripts', 'PkgA', 'FullTask')
      await mkdir(fullDir, { recursive: true })
      await Promise.all(Array.from({ length: scriptLangLimits.maxFilesPerSession }, (_, i) =>
        writeFile(join(fullDir, `File${i}.cs`), `public class File${i} {}\n`, 'utf8')))
      const fullSession = await host.openScript({ projectId: 'proj-1', sourcePath: 'scripts/PkgA/FullTask' })
      await expect(host.createScriptFile({ sessionId: fullSession.sessionId, fileName: 'OneTooMany.cs' })).rejects.toThrow(/exceeds maximum/)
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {})
    }
  }, heavyTimeout) // Hundreds of small file operations, which a shared Windows runner's disk can hold up past the default.

  it('lists solution C# libraries inside canonicalRoot while skipping excluded folders and rejecting DTDs/escaped symlinks', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'varia-script-list-libs-'))
    const outside = await mkdtemp(join(tmpdir(), 'varia-script-outside-'))
    try {
      const canonicalRoot = realpathSync.native(temp)
      const outsideRoot = realpathSync.native(outside)

      await mkdir(join(canonicalRoot, 'libs', 'Finance'), { recursive: true })
      await mkdir(join(canonicalRoot, 'libs', 'MultiTfm'), { recursive: true })
      await mkdir(join(canonicalRoot, 'libs', 'BadDtd'), { recursive: true })
      await mkdir(join(canonicalRoot, 'scripts', 'PkgA', 'Task1'), { recursive: true })
      await mkdir(join(canonicalRoot, 'shared-scripts', 'Shared1'), { recursive: true })
      await mkdir(join(canonicalRoot, 'blueprints', 'Bp1'), { recursive: true })
      await mkdir(join(canonicalRoot, 'bin', 'Debug'), { recursive: true })
      await mkdir(join(canonicalRoot, '.varia'), { recursive: true })
      await mkdir(join(outsideRoot, 'SecretLib'), { recursive: true })

      await writeFile(join(canonicalRoot, 'libs', 'Finance', 'Finance.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>netstandard2.0</TargetFramework></PropertyGroup></Project>\n', 'utf8')
      await writeFile(join(canonicalRoot, 'libs', 'MultiTfm', 'MultiTfm.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFrameworks>net472;net11.0</TargetFrameworks></PropertyGroup></Project>\n', 'utf8')
      await writeFile(join(canonicalRoot, 'libs', 'BadDtd', 'BadDtd.csproj'), '<!DOCTYPE foo [<!ENTITY xxe "evil">]><Project><PropertyGroup><TargetFramework>net472</TargetFramework></PropertyGroup></Project>\n', 'utf8')
      // Excluded folders should NEVER be enumerated
      await writeFile(join(canonicalRoot, 'scripts', 'PkgA', 'Task1', 'Ignored1.csproj'), '<Project />', 'utf8')
      await writeFile(join(canonicalRoot, 'shared-scripts', 'Shared1', 'Ignored2.csproj'), '<Project />', 'utf8')
      await writeFile(join(canonicalRoot, 'blueprints', 'Bp1', 'Ignored3.csproj'), '<Project />', 'utf8')
      await writeFile(join(canonicalRoot, 'bin', 'Debug', 'Ignored4.csproj'), '<Project />', 'utf8')
      await writeFile(join(canonicalRoot, '.varia', 'Ignored5.csproj'), '<Project />', 'utf8')
      await writeFile(join(outsideRoot, 'SecretLib', 'SecretLib.csproj'), '<Project />', 'utf8')

      try {
        await symlink(join(outsideRoot, 'SecretLib'), join(canonicalRoot, 'libs', 'LinkedOutside'), process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        // Ignore if OS denies symlink creation
      }

      const host = new SsisScriptEditorHost({
        scriptLang: { state: { status: 'stopped' }, request: vi.fn() as never },
        registry: {
          get: (id: string) => id === 'proj-1'
            ? { id, kind: 'solution', canonicalRoot, canonicalPath: join(canonicalRoot, 'Demo.sln'), isExternal: false }
            : undefined
        },
        trust: { isTrusted: async () => true }
      })

      const listed = await host.listSolutionCSharpLibraries({ projectId: 'proj-1' })
      expect(listed.truncated).toBe(false)
      const paths = listed.libraries.map(l => l.relativePath)
      expect(paths).toEqual([
        'libs/BadDtd/BadDtd.csproj',
        'libs/Finance/Finance.csproj',
        'libs/MultiTfm/MultiTfm.csproj'
      ])
      expect(listed.libraries.find(l => l.name === 'Finance')?.targetFramework).toBe('netstandard2.0')
      expect(listed.libraries.find(l => l.name === 'MultiTfm')?.targetFrameworks).toEqual(['net472', 'net11.0'])
      // DTD-bearing .csproj metadata was NOT parsed
      expect(listed.libraries.find(l => l.name === 'BadDtd')?.targetFramework).toBeUndefined()
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {})
      await rm(outside, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('verifies NuGet packages offline via injectable fetchImpl with Trusted Mode gating, TFM compatibility, redirect refusal, 1 MiB cap, timeout, and DTD refusal', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'varia-script-nuget-'))
    try {
      const canonicalRoot = realpathSync.native(temp)
      const makeHost = (opts: { trusted: boolean; fetchImpl: typeof fetch; timeoutMs?: number }) => new SsisScriptEditorHost({
        scriptLang: { state: { status: 'stopped' }, request: vi.fn() as never },
        registry: {
          get: (id: string) => id === 'proj-1'
            ? { id, kind: 'solution', canonicalRoot, canonicalPath: join(canonicalRoot, 'Demo.sln'), isExternal: false }
            : undefined
        },
        trust: { isTrusted: async () => opts.trusted },
        fetchImpl: opts.fetchImpl,
        ...(opts.timeoutMs !== undefined ? { nugetVerifyTimeoutMs: opts.timeoutMs } : {})
      })

      // 1. Restricted Mode fails closed with WORKSPACE_UNTRUSTED and ZERO network calls.
      const spyRestricted = vi.fn()
      const untrustedHost = makeHost({ trusted: false, fetchImpl: spyRestricted as unknown as typeof fetch })
      const restrictedRes = await untrustedHost.verifyNuGetPackage({ projectId: 'proj-1', packageId: 'Newtonsoft.Json', version: '13.0.3' })
      expect(restrictedRes).toMatchObject({ ok: false, code: 'WORKSPACE_UNTRUSTED', exists: false })
      expect(spyRestricted).not.toHaveBeenCalled()

      // 2. Trusted Mode 200 + .nuspec dependency TFMs (net472 + net8.0 + netstandard2.0).
      const fetchedUrls: string[] = []
      const fetchedRedirects: (RequestRedirect | undefined)[] = []
      const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        fetchedUrls.push(url)
        fetchedRedirects.push(init?.redirect)
        if (url.endsWith('/index.json')) {
          return new Response(JSON.stringify({ versions: ['12.0.3', '13.0.3', '13.0.4-beta1'] }), { status: 200 })
        }
        return new Response(
          `<?xml version="1.0" encoding="utf-8"?>
          <package><metadata>
            <dependencies>
              <group targetFramework=".NETFramework4.7.2" />
              <group targetFramework="net8.0" />
              <group targetFramework=".NETStandard2.0" />
            </dependencies>
          </metadata></package>`,
          { status: 200 }
        )
      }) as typeof fetch

      const okHost = makeHost({ trusted: true, fetchImpl: okFetch })
      const okRes = await okHost.verifyNuGetPackage({ projectId: 'proj-1', packageId: 'Newtonsoft.Json', version: '13.0.3' })
      expect(okRes).toMatchObject({
        ok: true,
        exists: true,
        latestStableVersion: '13.0.3',
        tierACompatible: true,
        tierBCompatible: true
      })
      expect(okRes.targetFrameworks).toEqual(['.NETFramework4.7.2', 'net8.0', '.NETStandard2.0'])
      expect(fetchedUrls).toEqual([
        'https://api.nuget.org/v3-flatcontainer/newtonsoft.json/index.json',
        'https://api.nuget.org/v3-flatcontainer/newtonsoft.json/13.0.3/newtonsoft.json.nuspec'
      ])
      expect(fetchedRedirects).toEqual(['error', 'error'])

      // 3. Version missing suggests latest stable (skipping prerelease 13.0.4-beta1).
      const missingVer = await okHost.verifyNuGetPackage({ projectId: 'proj-1', packageId: 'Newtonsoft.Json', version: '99.0.0' })
      expect(missingVer).toMatchObject({ ok: false, code: 'VERSION_NOT_FOUND', exists: false, latestStableVersion: '13.0.3' })

      // 4. 404 package not found.
      const notFoundHost = makeHost({ trusted: true, fetchImpl: (async () => new Response('Not Found', { status: 404 })) as typeof fetch })
      const notFoundRes = await notFoundHost.verifyNuGetPackage({ projectId: 'proj-1', packageId: 'No.Such.Pkg', version: '1.0.0' })
      expect(notFoundRes).toMatchObject({ ok: false, code: 'NOT_FOUND', exists: false })

      // 5. Redirect refusal (both 302 response and fetch TypeError redirect error).
      const redirect302Host = makeHost({ trusted: true, fetchImpl: (async () => new Response('', { status: 302, headers: { location: 'https://evil.example/' } })) as typeof fetch })
      expect(await redirect302Host.verifyNuGetPackage({ projectId: 'proj-1', packageId: 'Foo', version: '1.0.0' })).toMatchObject({ ok: false, code: 'REDIRECT_REFUSED' })

      const redirectErrHost = makeHost({
        trusted: true,
        fetchImpl: (async () => { throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') }) }) as typeof fetch
      })
      expect(await redirectErrHost.verifyNuGetPackage({ projectId: 'proj-1', packageId: 'Foo', version: '1.0.0' })).toMatchObject({ ok: false, code: 'REDIRECT_REFUSED' })

      // 6. 1 MiB streaming byte ceiling (without Content-Length header).
      const oversizedStreamHost = makeHost({
        trusted: true,
        fetchImpl: (async () => {
          const chunk = new Uint8Array(300 * 1024)
          let sent = 0
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent >= 5) { controller.close(); return }
              sent++
              controller.enqueue(chunk)
            }
          })
          return new Response(stream, { status: 200 })
        }) as typeof fetch
      })
      expect(await oversizedStreamHost.verifyNuGetPackage({ projectId: 'proj-1', packageId: 'HugePkg', version: '1.0.0' })).toMatchObject({ ok: false, code: 'RESPONSE_TOO_LARGE' })

      // 7. AbortController timeout.
      const timeoutHost = makeHost({
        trusted: true,
        timeoutMs: 25,
        fetchImpl: ((_url: RequestInfo | URL, init?: RequestInit) => new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          })
        })) as typeof fetch
      })
      expect(await timeoutHost.verifyNuGetPackage({ projectId: 'proj-1', packageId: 'SlowPkg', version: '1.0.0' })).toMatchObject({ ok: false, code: 'TIMEOUT' })

      // 8. DTD/ENTITY in .nuspec fails closed.
      const dtdHost = makeHost({
        trusted: true,
        fetchImpl: (async (input: RequestInfo | URL) => {
          if (String(input).endsWith('/index.json')) return new Response(JSON.stringify({ versions: ['1.0.0'] }), { status: 200 })
          return new Response('<!DOCTYPE package [<!ENTITY xxe "bad">]><package><metadata /></package>', { status: 200 })
        }) as typeof fetch
      })
      expect(await dtdHost.verifyNuGetPackage({ projectId: 'proj-1', packageId: 'EvilNuspec', version: '1.0.0' })).toMatchObject({ ok: false, code: 'INVALID_RESPONSE' })

      // 9. Dot-segment / leading-trailing-dot packageId & version rejected before network.
      for (const bad of ['.', '..', '.foo', 'foo.', 'foo..bar']) {
        await expect(okHost.verifyNuGetPackage({ projectId: 'proj-1', packageId: bad, version: '1.0.0' }), `id=${bad}`).rejects.toThrow()
      }
      for (const badVer of ['.', '..', '.1.0', '1.0.', '1..0']) {
        await expect(okHost.verifyNuGetPackage({ projectId: 'proj-1', packageId: 'ValidPkg', version: badVer }), `ver=${badVer}`).rejects.toThrow()
      }
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('supports standalone .dtsx packages across openScript, IPC handlers, and workspace refresh', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'varia-script-standalone-'))
    try {
      const canonicalRoot = realpathSync.native(temp)
      const pkgPath = join(canonicalRoot, 'Standalone.dtsx')
      const scriptDir = join(canonicalRoot, 'scripts', 'Standalone', 'RunScript')
      const standaloneLibDir = join(canonicalRoot, 'libs', 'StandaloneLib')
      await mkdir(scriptDir, { recursive: true })
      await mkdir(standaloneLibDir, { recursive: true })
      await writeFile(pkgPath, '<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" />', 'utf8')
      await writeFile(join(standaloneLibDir, 'StandaloneLib.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>netstandard2.0</TargetFramework></PropertyGroup></Project>\n', 'utf8')
      await writeFile(join(scriptDir, 'ScriptMain.cs'), 'public class ScriptMain {}\n', 'utf8')
      await writeFile(join(scriptDir, 'varia.script.json'), JSON.stringify({
        schemaVersion: 1,
        kind: 'scriptTask',
        vstaProjectName: 'ST_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        language: 'CSharp',
        tier: 'tierA',
        packages: [{ id: 'Serilog', version: '4.1.0' }]
      }, null, 2) + '\n', 'utf8')

      const registry = new SsisWorkspaceRegistry()
      const backendCalls: Array<{ method: string; params: Record<string, unknown> }> = []
      const workspaceSnapshots: unknown[] = []
      const session = new SsisStudioSessionService({
        backend: {
          request: vi.fn(async (method: string, params: Record<string, unknown>) => {
            backendCalls.push({ method, params })
            if (method === 'ssisStudio.openStandalonePackage') {
              return {
                solutionSessionId: 'sol-standalone',
                requiresPassword: false,
                locked: false,
                package: {
                  name: 'Standalone.dtsx',
                  relativePath: 'Standalone.dtsx',
                  entryPoint: true,
                  protectionLevel: 'DontSaveSensitive',
                  executableCount: 1,
                  hasLayoutSidecar: false
                }
              }
            }
            if (method === 'ssisStudio.scripts.inspectTarget') {
              return {
                kind: 'scriptTask',
                targetId: 'task-1',
                displayName: 'RunScript',
                vstaProjectName: 'ST_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                language: 'CSharp',
                entryPoint: 'Main',
                sourcePath: 'scripts/Standalone/RunScript',
                externalized: true,
                hasBinary: false,
                isLinked: false,
                tier: 'tierA',
                readOnlyVariables: [],
                readWriteVariables: [],
                packages: [{ id: 'Serilog', version: '4.1.0' }],
                sharedLibraries: [],
                initialized: true
              }
            }
            if (method === 'ssisStudio.scripts.ensureExternalized') {
              return {
                sourcePath: 'scripts/Standalone/RunScript',
                vstaProjectName: 'ST_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                created: false,
                extracted: false,
                writtenFiles: ['DtsVariables.g.cs'],
                strippedSourceBinary: false,
                tier: 'tierA',
                kind: 'scriptTask',
                isLinked: false
              }
            }
            if (method === 'ssisStudio.scripts.promoteToShared') {
              return {
                targetId: 'task-1',
                vstaProjectName: 'ST_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                newSourcePath: 'shared-scripts/SharedRun',
                previousSourcePath: 'scripts/Standalone/RunScript',
                copiedFiles: ['ScriptMain.cs'],
                removedLocalFolder: true,
                tier: 'tierA'
              }
            }
            return { sharedScripts: [], totalUsages: 0, truncated: false }
          }) as never
        },
        registry,
        trust: { isTrusted: async () => true, trust: async () => {}, revoke: async () => {} } as never,
        vault: {
          state: async () => ({ available: false }),
          list: async () => ({ available: false, entries: [] }),
          scrubAllSessions: () => {},
          scrubProjectSession: () => {},
          sessionPasswordEntries: () => []
        } as never,
        recent: {
          load: async () => {},
          list: () => [],
          add: async () => {},
          onDidChange: () => () => {}
        } as never,
        authorizeExternalProject: async () => false,
        onWorkspaceChanged: snap => { workspaceSnapshots.push(snap) }
      })

      const ws = await session.openStandaloneFromDialogPath(pkgPath)
      expect(ws.kind).toBe('standalone')
      const pkgId = ws.standalonePackage!.id

      // openScript, listSolutionCSharpLibraries, and verifyNuGetPackage work for standalone .dtsx without projectId.
      const scriptHost = new SsisScriptEditorHost({
        scriptLang: {
          state: { status: 'ready', generation: 1, pid: 202, runtime: '.NET 11', platform: process.platform },
          request: vi.fn(async (method: string) => {
            if (method === 'scriptLang.openSession') {
              return { sessionId: 'sess-sa', version: 1, fileCount: 1, sharedLibraryCount: 0, referenceCount: 1, referenceNames: [] }
            }
            return { sessionId: 'sess-sa', closed: true }
          }) as never
        },
        registry,
        trust: { isTrusted: async () => true },
        fetchImpl: (async (input: RequestInfo | URL) => {
          if (String(input).endsWith('/index.json')) {
            return new Response(JSON.stringify({ versions: ['4.1.0'] }), { status: 200 })
          }
          return new Response('<package><metadata><dependencies><group targetFramework="netstandard2.0" /></dependencies></metadata></package>', { status: 200 })
        }) as typeof fetch
      })
      const openedStandalone = await scriptHost.openScript({ packageId: pkgId, sourcePath: 'scripts/Standalone/RunScript' })
      expect(openedStandalone.projectId).toBe(pkgId)
      expect(openedStandalone.packageId).toBe(pkgId)
      expect(openedStandalone.packages).toEqual([{ id: 'Serilog', version: '4.1.0' }])

      const standaloneLibs = await scriptHost.listSolutionCSharpLibraries({ packageId: pkgId })
      expect(standaloneLibs.libraries.map(l => l.relativePath)).toEqual(['libs/StandaloneLib/StandaloneLib.csproj'])

      const standaloneVerify = await scriptHost.verifyNuGetPackage({ ssisPackageId: pkgId, packageId: 'Serilog', version: '4.1.0' })
      expect(standaloneVerify).toMatchObject({ ok: true, exists: true, tierACompatible: true, tierBCompatible: true })

      // Register IPC and invoke new script handlers in standalone mode (projectId omitted).
      const handlers = new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>()
      registerSsisStudioIpc({
        ipcMain: {
          handle: (channel: string, listener: (event: unknown, arg: unknown) => Promise<unknown>) => {
            handlers.set(channel, listener)
          }
        } as never,
        trusted: (e: unknown) => e === 'trusted-event',
        getWindow: () => null,
        session
      })

      // Untrusted sender rejected
      const untrustedInspect = await handlers.get('varia:ssis-studio-scripts-inspect-target')!('untrusted', { packageId: pkgId, targetId: 'task-1' }) as { ok: boolean }
      expect(untrustedInspect.ok).toBe(false)

      // Trusted inspectTarget works without projectId
      const inspectRes = await handlers.get('varia:ssis-studio-scripts-inspect-target')!('trusted-event', { packageId: pkgId, targetId: 'task-1' }) as { ok: boolean; value?: { vstaProjectName: string } }
      expect(inspectRes.ok).toBe(true)
      expect(inspectRes.value?.vstaProjectName).toBe('ST_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')

      // ensureExternalized & promoteToShared trigger workspace changed notification
      const snapCountBefore = workspaceSnapshots.length
      const ensureRes = await handlers.get('varia:ssis-studio-scripts-ensure-externalized')!('trusted-event', { packageId: pkgId, targetId: 'task-1', tier: 'tierA' }) as { ok: boolean }
      expect(ensureRes.ok).toBe(true)
      expect(workspaceSnapshots.length).toBeGreaterThan(snapCountBefore)

      const snapCountBeforePromote = workspaceSnapshots.length
      const promoteRes = await handlers.get('varia:ssis-studio-scripts-promote-to-shared')!('trusted-event', { packageId: pkgId, targetId: 'task-1', sharedName: 'SharedRun', removeLocalFolder: true }) as { ok: boolean }
      expect(promoteRes.ok).toBe(true)
      expect(workspaceSnapshots.length).toBeGreaterThan(snapCountBeforePromote)

      // indexShared works in standalone mode
      const indexRes = await handlers.get('varia:ssis-studio-scripts-index-shared')!('trusted-event', undefined) as { ok: boolean }
      expect(indexRes.ok).toBe(true)
      expect(backendCalls.some(c => c.method === 'ssisStudio.scripts.indexShared' && c.params.rootPath === canonicalRoot)).toBe(true)

      session.dispose()
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {})
    }
  })
})

describe('ScriptEditorTab Wave 2 sidebar (+ File, + NuGet + Verify, + Lib), header actions & dirty-buffer preservation', () => {
  function setInputVal(input: HTMLInputElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  function makeBoundSession(overrides: Partial<SsisScriptEditorSession> = {}): SsisScriptEditorSession {
    return {
      ...sampleSession(true),
      packageId: 'pkg-1',
      targetId: 'task-1',
      packages: [{ id: 'Newtonsoft.Json', version: '13.0.3' }],
      ...overrides
    }
  }

  it.each([
    { source: 'task', folder: '', file: 'DailyWarehouseLoad', sibling: 'Other', removed: true },
    { source: 'explorer', folder: 'Load_v2', file: 'Load.v2.dtsx', sibling: 'Other', removed: true },
    { source: 'explorer with a surrogate pair', folder: 'Load__', file: 'Load\u{1F600}.dtsx', sibling: 'Load_', removed: true },
    { source: 'explorer with a case expansion', folder: 'Load_\u0130', file: 'Load.\u0130.dtsx', sibling: 'Other', removed: true },
    { source: 'custom folder', folder: 'Load_v2', file: 'Load.v2.dtsx', sibling: 'Other', removed: false },
    { source: 'ambiguous folder', folder: 'Load_v2', file: 'Load.v2.dtsx', sibling: 'Load_v2', removed: false }
  ])('tracks package removal without dropping dirty script edits from $source', async ({ source, folder, file, sibling, removed }) => {
    const fake = createFakeMonaco()
    const session = source === 'task' ? makeBoundSession() : { ...sampleSession(), packageName: folder }
    const owner = { id: 'pkg-1', name: file }
    const other = { id: 'pkg-2', name: sibling }
    const snapshot = (packages: typeof owner[]) => ({
      workspace: { name: 'Analytics.sln', projects: [{ id: 'proj-1', state: 'loaded', packages }] },
      sharedScripts: []
    })
    let current = snapshot(source === 'custom folder' ? [other] : [owner, other])
    const listeners = new Set<() => void>()
    const workbench = {
      monaco: fake.monaco,
      api: {},
      ssisStudio: {
        registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })),
        getSnapshot: () => current,
        subscribe: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb) } }
      }
    }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(WorkbenchProvider, {
        workbench: workbench as never,
        children: createElement(ScriptEditorTab, { session })
      }))
    })
    const model = [...fake.models.values()].find(m => m.uri.toString().includes('ScriptMain.cs'))!
    expect(container.textContent).not.toContain('Package removed')
    await act(async () => { model.setValue('// unsaved work') })
    await act(async () => { current = snapshot([owner]); listeners.forEach(cb => cb()) })
    expect(container.textContent).not.toContain('Package removed')
    await act(async () => { current = snapshot([]); listeners.forEach(cb => cb()) })
    expect(container.textContent?.includes('Package removed')).toBe(removed)
    expect(container.textContent?.includes('Package removed (folder match)')).toBe(removed && source !== 'task')
    expect(container.textContent).not.toContain('Task Settings…')
    expect(model.getValue()).toBe('// unsaved work')
    expect(container.textContent).toContain('Save*')
  })

  it('validates + File names, creates a new C# file, and preserves dirty Monaco buffers across session reload', async () => {
    const fake = createFakeMonaco()
    const setActiveScriptSession = vi.fn()
    const workbench = {
      monaco: fake.monaco,
      api: {},
      ssisStudio: {
        registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })),
        setActiveScriptSession,
        refreshSharedScripts: vi.fn()
      }
    }

    const base = makeBoundSession()
    const reloadedAfterCreate: SsisScriptEditorSession = {
      ...base,
      sessionId: 'sess-after-create',
      version: 2,
      files: [
        ...base.files,
        {
          projectId: 'primary',
          projectName: 'FetchPartnerCsv',
          isSharedLibrary: false,
          relativePath: 'Helper.cs',
          displayPath: 'scripts/DailyWarehouseLoad/FetchPartnerCsv/Helper.cs',
          content: 'public static class Helper {}',
          readOnly: false,
          language: 'csharp'
        }
      ]
    }

    const updateScriptDocument = vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-after-create', version: 3, fileCount: 4 } }))
    const createScriptFile = vi.fn(async () => ({
      ok: true as const,
      value: { createdRelativePath: 'Helper.cs', session: reloadedAfterCreate }
    }))

    const api: ScriptEditorApi = {
      updateScriptDocument,
      saveScriptFile: vi.fn(async () => ({ ok: true as const, value: { saved: true as const, version: 2 } })),
      scriptDiagnostics: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, items: [], truncated: false } })),
      scriptComplete: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, items: [], isIncomplete: false } })),
      scriptHover: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      scriptDefinition: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      buildScriptTierA: vi.fn(async () => ({ ok: false as const, error: 'unused' })),
      closeScriptSession: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', closed: true } })),
      createScriptFile
    }

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(WorkbenchProvider, {
        workbench: workbench as never,
        children: createElement(ScriptEditorTab, { session: base, api })
      }))
    })

    // Dirty ScriptMain.cs in Monaco BEFORE creating a new file
    const mainModelBefore = [...fake.models.values()].find(m => m.uri.toString().includes('ScriptMain.cs'))!
    const unsavedEdit = '// UNSAVED EDIT\npublic class ScriptMain {}'
    await act(async () => { mainModelBefore.setValue(unsavedEdit) })

    // Open + File inline form
    const addFileBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Add C# File"]')!
    await act(async () => { addFileBtn.click() })
    const fileInput = container.querySelector<HTMLInputElement>('input[aria-label="New C# File Name"]')!
    const createBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Create') as HTMLButtonElement

    // Rejects generated wrapper extension (.g.cs), Windows reserved name (CON.cs), and duplicate (ScriptMain.cs)
    for (const bad of ['Custom.g.cs', 'CON.cs', 'scriptmain.cs', '../Escape.cs']) {
      await act(async () => { setInputVal(fileInput, bad) })
      await act(async () => { createBtn.click() })
      expect(createScriptFile).not.toHaveBeenCalled()
      expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy()
    }

    // Valid name succeeds and reloads session while preserving dirty ScriptMain.cs buffer + re-syncing to new sessionId
    await act(async () => { setInputVal(fileInput, 'Helper.cs') })
    await act(async () => { createBtn.click() })
    expect(createScriptFile).toHaveBeenCalledWith({ sessionId: 'sess-1', fileName: 'Helper.cs' })
    expect(container.textContent).toContain('Helper.cs')
    const mainModelAfter = [...fake.models.values()].find(m => m.uri.toString().includes('ScriptMain.cs'))!
    expect(mainModelAfter.getValue()).toBe(unsavedEdit)
    expect(updateScriptDocument).toHaveBeenCalledWith({
      sessionId: 'sess-after-create',
      projectId: 'primary',
      relativePath: 'ScriptMain.cs',
      content: unsavedEdit
    })
  })

  it('supports + NuGet (Verify in Trusted Mode, disabled in Restricted Mode without blocking Add), + Lib, and remove with dirty preservation', async () => {
    const fake = createFakeMonaco()
    const workbench = {
      monaco: fake.monaco,
      api: {},
      ssisStudio: {
        registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })),
        setActiveScriptSession: vi.fn(),
        refreshSharedScripts: vi.fn()
      }
    }

    const base = makeBoundSession({ trusted: true })
    const reloadedWithLib: SsisScriptEditorSession = {
      ...base,
      sessionId: 'sess-with-lib',
      packages: [
        { id: 'Newtonsoft.Json', version: '13.0.3' },
        { id: 'CsvHelper', version: '33.0.1' }
      ],
      sharedLibraries: [
        ...base.sharedLibraries,
        { projectId: 'lib_DomainModels', name: 'Domain.Models', rootRelativePath: 'src/Domain.Models', manifestPath: 'src/Domain.Models/Domain.Models.csproj', fileCount: 2, targetFramework: 'netstandard2.0' }
      ]
    }

    const updateScriptDocument = vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-with-lib', version: 3, fileCount: 4 } }))
    const verifyNuGetPackage = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true,
        packageId: 'CsvHelper',
        version: '33.0.1',
        exists: true,
        targetFrameworks: ['netstandard2.0', 'net8.0'],
        tierACompatible: true,
        tierBCompatible: true
      }
    }))
    const listSolutionCSharpLibraries = vi.fn(async () => ({
      ok: true as const,
      value: {
        libraries: [
          { name: 'Domain.Models', relativePath: 'src/Domain.Models/Domain.Models.csproj', directoryRelativePath: 'src/Domain.Models', targetFramework: 'netstandard2.0' }
        ],
        truncated: false
      }
    }))
    const updateScriptManifestReferences = vi.fn(async input => {
      if (input.sharedLibraries) {
        return {
          ok: true as const,
          value: {
            sourcePath: base.sourcePath,
            packages: reloadedWithLib.packages ?? [],
            sharedLibraries: input.sharedLibraries,
            reloadedSession: reloadedWithLib
          }
        }
      }
      return {
        ok: true as const,
        value: {
          sourcePath: base.sourcePath,
          packages: input.packages ?? [],
          sharedLibraries: [{ path: 'shared/SharedAnalytics' }]
        }
      }
    })

    const api: ScriptEditorApi = {
      updateScriptDocument,
      saveScriptFile: vi.fn(async () => ({ ok: true as const, value: { saved: true as const, version: 2 } })),
      scriptDiagnostics: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, items: [], truncated: false } })),
      scriptComplete: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, items: [], isIncomplete: false } })),
      scriptHover: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      scriptDefinition: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      buildScriptTierA: vi.fn(async () => ({ ok: false as const, error: 'unused' })),
      closeScriptSession: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', closed: true } })),
      verifyNuGetPackage,
      listSolutionCSharpLibraries,
      updateScriptManifestReferences
    }

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(WorkbenchProvider, {
        workbench: workbench as never,
        children: createElement(ScriptEditorTab, { session: base, api })
      }))
    })

    // Dirty ScriptMain.cs
    const mainModel = [...fake.models.values()].find(m => m.uri.toString().includes('ScriptMain.cs'))!
    const dirtyCode = '// keep me across lib reload\npublic class ScriptMain {}'
    await act(async () => { mainModel.setValue(dirtyCode) })

    // Open + NuGet, Verify, then Add
    await act(async () => { container!.querySelector<HTMLButtonElement>('button[aria-label="Add NuGet Package"]')!.click() })
    const idInput = container.querySelector<HTMLInputElement>('input[aria-label="NuGet Package ID"]')!
    const verInput = container.querySelector<HTMLInputElement>('input[aria-label="NuGet Package Version"]')!
    await act(async () => { setInputVal(idInput, 'CsvHelper'); setInputVal(verInput, '33.0.1') })

    const verifyBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Verify') as HTMLButtonElement
    expect(verifyBtn.disabled).toBe(false)
    await act(async () => { verifyBtn.click() })
    expect(verifyNuGetPackage).toHaveBeenCalledWith(expect.objectContaining({ packageId: 'CsvHelper', version: '33.0.1' }))
    expect(container.textContent).toContain('Verified CsvHelper 33.0.1')

    const addBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Add') as HTMLButtonElement
    await act(async () => { addBtn.click() })
    expect(updateScriptManifestReferences).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess-1',
      packages: [
        { id: 'Newtonsoft.Json', version: '13.0.3' },
        { id: 'CsvHelper', version: '33.0.1' }
      ]
    }))
    expect(container.textContent).toContain('CsvHelper')

    // Open + Lib, select Domain.Models, Link -> reloads Roslyn AND preserves dirty Monaco buffer!
    await act(async () => { container!.querySelector<HTMLButtonElement>('button[aria-label="Link Shared Library"]')!.click() })
    expect(listSolutionCSharpLibraries).toHaveBeenCalled()
    const linkBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Link') as HTMLButtonElement
    await act(async () => { linkBtn.click() })
    expect(updateScriptManifestReferences).toHaveBeenLastCalledWith(expect.objectContaining({
      sharedLibraries: expect.arrayContaining([
        expect.objectContaining({ path: 'src/Domain.Models/Domain.Models.csproj' })
      ])
    }))
    const reloadedMain = [...fake.models.values()].find(m => m.uri.toString().includes('ScriptMain.cs'))!
    expect(reloadedMain.getValue()).toBe(dirtyCode)
    expect(updateScriptDocument).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess-with-lib',
      relativePath: 'ScriptMain.cs',
      content: dirtyCode
    }))

    // Restricted Mode disables Verify but still allows offline Add!
    await act(async () => {
      root!.render(createElement(WorkbenchProvider, {
        workbench: workbench as never,
        children: createElement(ScriptEditorTab, { session: makeBoundSession({ trusted: false }), api })
      }))
    })
    await act(async () => { container!.querySelector<HTMLButtonElement>('button[aria-label="Add NuGet Package"]')!.click() })
    const rId = container.querySelector<HTMLInputElement>('input[aria-label="NuGet Package ID"]')!
    const rVer = container.querySelector<HTMLInputElement>('input[aria-label="NuGet Package Version"]')!
    await act(async () => { setInputVal(rId, 'Dapper'); setInputVal(rVer, '2.1.35') })
    const rVerify = [...container.querySelectorAll('button')].find(b => b.textContent === 'Verify') as HTMLButtonElement
    const rAdd = [...container.querySelectorAll('button')].find(b => b.textContent === 'Add') as HTMLButtonElement
    expect(rVerify.disabled).toBe(true)
    expect(rAdd.disabled).toBe(false)
  })

  it('preserves dirty buffers on Sync Wrappers, flushes & saves dirty files before Promote to Shared, and invokes Task Settings…', async () => {
    const fake = createFakeMonaco()
    const setActiveScriptSession = vi.fn()
    const refreshSharedScripts = vi.fn()
    const onOpenScriptSettings = vi.fn()
    const cachedSnap = { workspace: { name: 'SalesEtl.sln', projects: [] }, sharedScripts: [] }
    const workbench = {
      monaco: fake.monaco,
      api: {},
      ssisStudio: {
        registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })),
        setActiveScriptSession,
        refreshSharedScripts,
        getSnapshot: () => cachedSnap
      }
    }

    const base = makeBoundSession()
    const syncedSession: SsisScriptEditorSession = {
      ...base,
      sessionId: 'sess-synced',
      files: base.files.map(f => f.relativePath === 'DtsVariables.g.cs'
        ? { ...f, content: '// regenerated wrapper\npublic sealed class DtsVariables { public int BatchId { get; set; } }' }
        : f)
    }
    const promotedSession: SsisScriptEditorSession = {
      ...base,
      sessionId: 'sess-promoted',
      scriptName: 'SharedAudit',
      sourcePath: 'shared-scripts/SharedAudit',
      isLinked: true
    }

    const callOrder: string[] = []
    const updateScriptDocument = vi.fn(async input => {
      callOrder.push(`update:${input.sessionId}:${input.relativePath}`)
      return { ok: true as const, value: { sessionId: input.sessionId, version: 2, fileCount: 3 } }
    })
    const saveScriptFile = vi.fn(async input => {
      callOrder.push(`save:${input.sessionId}:${input.relativePath}`)
      return { ok: true as const, value: { saved: true as const, version: 3 } }
    })
    const syncScriptWrappers = vi.fn(async () => ({
      ok: true as const,
      value: { sourcePath: base.sourcePath, writtenFiles: ['DtsVariables.g.cs'] }
    }))
    const promoteScriptToShared = vi.fn(async () => {
      callOrder.push('promote')
      return {
        ok: true as const,
        value: {
          targetId: 'task-1',
          vstaProjectName: 'ST_1',
          newSourcePath: 'shared-scripts/SharedAudit',
          previousSourcePath: base.sourcePath,
          copiedFiles: ['ScriptMain.cs'],
          removedLocalFolder: true,
          tier: 'tierA' as const
        }
      }
    })
    let openCalls = 0
    const openScript = vi.fn(async () => {
      openCalls += 1
      return { ok: true as const, value: openCalls === 1 ? syncedSession : promotedSession }
    })

    const api: ScriptEditorApi = {
      updateScriptDocument,
      saveScriptFile,
      scriptDiagnostics: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, items: [], truncated: false } })),
      scriptComplete: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, items: [], isIncomplete: false } })),
      scriptHover: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      scriptDefinition: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
      buildScriptTierA: vi.fn(async () => ({ ok: false as const, error: 'unused' })),
      closeScriptSession: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-1', closed: true } })),
      syncScriptWrappers,
      promoteScriptToShared,
      openScript
    }

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(WorkbenchProvider, {
        workbench: workbench as never,
        children: createElement(ScriptEditorTab, { session: base, api, onOpenScriptSettings })
      }))
    })

    // 1. Task Settings… jumps back with binding target
    const settingsBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Task Settings'))!
    await act(async () => { settingsBtn.click() })
    expect(onOpenScriptSettings).toHaveBeenCalledWith({
      projectId: 'proj-1',
      packageId: 'pkg-1',
      targetId: 'task-1',
      kind: 'scriptTask'
    })

    // 2. Sync Wrappers refreshes generated DtsVariables.g.cs while preserving dirty ScriptMain.cs in memory!
    const mainModel = [...fake.models.values()].find(m => m.uri.toString().includes('ScriptMain.cs'))!
    const dirtyEdit = '// unsaved edit preserved across sync\npublic class ScriptMain {}'
    await act(async () => { mainModel.setValue(dirtyEdit) })

    const syncBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Sync Wrappers'))!
    await act(async () => { syncBtn.click() })
    expect(syncScriptWrappers).toHaveBeenCalledWith({ projectId: 'proj-1', packageId: 'pkg-1', targetId: 'task-1' })
    const syncedMain = [...fake.models.values()].find(m => m.uri.toString().includes('ScriptMain.cs'))!
    expect(syncedMain.getValue()).toBe(dirtyEdit)
    expect(callOrder).toContain('update:sess-synced:ScriptMain.cs')

    // 3. Promote… flushes & saves dirty ScriptMain.cs BEFORE calling promoteScriptToShared, then reopens shared session!
    callOrder.length = 0
    const promoteBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Promote…'))!
    await act(async () => { promoteBtn.click() })
    const nameInput = document.querySelector<HTMLInputElement>('input[aria-label="Shared Script Name"]')!
    expect(nameInput).toBeTruthy()
    // Over the whole window, not inside the dock pane.
    expect(nameInput.closest('.modal-portal')?.parentElement).toBe(document.body)
    await act(async () => { setInputVal(nameInput, 'SharedAudit') })
    const confirmPromoteBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Promote & Link Script')) as HTMLButtonElement
    await act(async () => { confirmPromoteBtn.click() })

    expect(callOrder.slice(0, 2)).toEqual(['save:sess-synced:ScriptMain.cs', 'promote'])
    expect(promoteScriptToShared).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'proj-1',
      packageId: 'pkg-1',
      targetId: 'task-1',
      sharedName: 'SharedAudit',
      removeLocalFolder: true
    }))
    expect(setActiveScriptSession).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 'sess-promoted',
      sourcePath: 'shared-scripts/SharedAudit',
      isLinked: true
    }))
    expect(refreshSharedScripts).toHaveBeenCalled()
  })

  it('focuses + File, + NuGet and + Lib forms on open and closes all three on Escape, returning focus to opener buttons (UI-184)', async () => {
    const fake = createFakeMonaco()
    const workbench = {
      monaco: fake.monaco,
      api: {},
      ssisStudio: {
        registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })),
        setActiveScriptSession: vi.fn(),
        refreshSharedScripts: vi.fn()
      }
    }
    const libsRes = {
      ok: true as const,
      value: {
        libraries: [
          { name: 'SharedHelpers', relativePath: 'libs/SharedHelpers/SharedHelpers.csproj', directoryRelativePath: 'libs/SharedHelpers', targetFramework: 'netstandard2.0' }
        ],
        truncated: false
      }
    }
    let libsToReturn: { readonly libraries: readonly { readonly name: string; readonly relativePath: string; readonly directoryRelativePath: string; readonly targetFramework?: string }[]; readonly truncated: boolean } = libsRes.value
    const api: ScriptEditorApi = {
      updateScriptDocument: vi.fn().mockResolvedValue({ ok: true, value: { sessionId: 'sess-kb', version: 1, fileCount: 1 } }),
      saveScriptFile: vi.fn().mockResolvedValue({ ok: true, value: { saved: true, version: 1 } }),
      scriptDiagnostics: vi.fn().mockResolvedValue({ ok: true, value: { sessionId: 'sess-kb', version: 1, items: [] } }),
      scriptComplete: vi.fn().mockResolvedValue({ ok: true, value: { items: [], isIncomplete: false } }),
      scriptHover: vi.fn().mockResolvedValue({ ok: true, value: null }),
      scriptDefinition: vi.fn().mockResolvedValue({ ok: true, value: null }),
      buildScriptTierA: vi.fn().mockResolvedValue({ ok: true, value: { ok: true, diagnostics: [], warnings: [], elapsedMs: 1 } }),
      buildScriptTierB: vi.fn().mockResolvedValue({ ok: true, value: { ok: true, diagnostics: [], warnings: [], elapsedMs: 1 } }),
      setScriptTier: vi.fn().mockResolvedValue({ ok: true, value: { tier: 'tierA', targetFramework: 'net472', runtimeDeployment: 'frameworkDependent', proxyDeliveryMode: 'verifiedCache' } }),
      closeScriptSession: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
      scanScriptContract: vi.fn().mockResolvedValue({ ok: true, value: { isShared: false, kind: 'scriptTask', tier: 'tierA', bindingHash: 'h', contract: { inputs: [], outputs: [], inputColumns: [], outputColumns: [] }, variableBindings: {}, inputColumnBindings: {}, outputColumnBindings: {}, diagnostics: [], availableVariables: [], availableInputColumns: [], availableOutputColumns: [] } }),
      updateScriptBindings: vi.fn().mockResolvedValue({ ok: true, value: null }),
      detachSharedScript: vi.fn().mockResolvedValue({ ok: true, value: null }),
      createScriptFile: vi.fn().mockResolvedValue({ ok: true, value: null }),
      updateScriptManifestReferences: vi.fn().mockResolvedValue({ ok: true, value: { packages: [] } }),
      listSolutionCSharpLibraries: vi.fn(async () => ({ ok: true as const, value: libsToReturn }))
    }

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(WorkbenchProvider, {
        workbench: workbench as never,
        children: createElement(ScriptEditorTab, { session: makeBoundSession({ sessionId: 'sess-kb' }), api })
      }))
    })

    // 1. + File: focuses name input; Escape closes, clears draft, returns focus to + File button.
    const addFileBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Add C# File"]')!
    await act(async () => { addFileBtn.click() })
    const fileInput = container.querySelector<HTMLInputElement>('input[aria-label="New C# File Name"]')!
    expect(document.activeElement).toBe(fileInput)
    await act(async () => { setInputVal(fileInput, 'Temp.cs') })
    await act(async () => { fileInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(container.querySelector('input[aria-label="New C# File Name"]')).toBeNull()
    expect(document.activeElement).toBe(addFileBtn)
    await act(async () => { addFileBtn.click() })
    expect(container.querySelector<HTMLInputElement>('input[aria-label="New C# File Name"]')?.value).toBe('')
    await act(async () => { container!.querySelector('input[aria-label="New C# File Name"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })

    // 2. + NuGet: focuses Package ID input; Escape closes from either field and returns focus to + NuGet button.
    const addNugetBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Add NuGet Package"]')!
    await act(async () => { addNugetBtn.click() })
    const pkgIdInput = container.querySelector<HTMLInputElement>('input[aria-label="NuGet Package ID"]')!
    expect(document.activeElement).toBe(pkgIdInput)
    const verInput = container.querySelector<HTMLInputElement>('input[aria-label="NuGet Package Version"]')!
    verInput.focus()
    await act(async () => { verInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(container.querySelector('input[aria-label="NuGet Package ID"]')).toBeNull()
    expect(document.activeElement).toBe(addNugetBtn)

    // 3. + Lib (with libraries): focuses library <select>; Escape closes and returns focus to + Lib button.
    const addLibBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Link Shared Library"]')!
    await act(async () => { addLibBtn.click() })
    const libSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Shared C# Library"]')!
    expect(document.activeElement).toBe(libSelect)
    await act(async () => { libSelect.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(container.querySelector('select[aria-label="Shared C# Library"]')).toBeNull()
    expect(document.activeElement).toBe(addLibBtn)

    // 4. + Lib (empty): focuses Cancel button; Escape closes and returns focus to + Lib button.
    libsToReturn = { libraries: [], truncated: false }
    await act(async () => { addLibBtn.click() })
    const cancelBtn = [...container.querySelectorAll<HTMLButtonElement>('.ssis-script-inline-card button')].find(b => b.textContent?.trim() === 'Cancel')!
    expect(document.activeElement).toBe(cancelBtn)
    await act(async () => { cancelBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(container.querySelector('.ssis-script-inline-card')).toBeNull()
    expect(document.activeElement).toBe(addLibBtn)

    // The list takes the focus from Cancel when it comes, but not from where the user went meanwhile.
    for (const stays of [false, true]) {
      let answerLibs!: (value: typeof libsRes) => void
      ;(api.listSolutionCSharpLibraries as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise(resolve => { answerLibs = resolve }))
      await act(async () => { addLibBtn.click() })
      if (stays) addNugetBtn.focus()
      await act(async () => { answerLibs(libsRes) })
      const select = container.querySelector<HTMLSelectElement>('select[aria-label="Shared C# Library"]')!
      expect(document.activeElement).toBe(stays ? addNugetBtn : select)
      await act(async () => { select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    }

    // 5. Switching from + NuGet (with draft text) to + Lib clears the stale NuGet draft, and Escape while busy does not close the form.
    await act(async () => { addNugetBtn.click() })
    await act(async () => { setInputVal(container!.querySelector<HTMLInputElement>('input[aria-label="NuGet Package ID"]')!, 'CsvHelper') })
    await act(async () => { addLibBtn.click() })
    await act(async () => { addNugetBtn.click() })
    expect(container.querySelector<HTMLInputElement>('input[aria-label="NuGet Package ID"]')?.value).toBe('')
    await act(async () => { container!.querySelector('input[aria-label="NuGet Package ID"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })

    let resolveCreate!: (res: unknown) => void
    ;(api.createScriptFile as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise(resolve => { resolveCreate = resolve }))
    await act(async () => { addFileBtn.click() })
    const busyInput = container.querySelector<HTMLInputElement>('input[aria-label="New C# File Name"]')!
    await act(async () => { setInputVal(busyInput, 'Pending.cs') })
    const createBtn = [...container.querySelectorAll<HTMLButtonElement>('.ssis-script-inline-card button[type="submit"]')][0]!
    act(() => { createBtn.click() })
    // While creatingFile is true, Escape must not close the form or drop focus.
    await act(async () => { busyInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(container.querySelector('input[aria-label="New C# File Name"]')).not.toBeNull()
    await act(async () => { resolveCreate({ ok: false, error: 'cancelled' }) })
    await act(async () => { container!.querySelector('input[aria-label="New C# File Name"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(container.querySelector('input[aria-label="New C# File Name"]')).toBeNull()
  })

  it('keeps Roslyn status in front of free space and reserves Save* width so toolbar buttons do not shift (UI-239)', async () => {
    const fake = createFakeMonaco()
    const workbench = {
      monaco: fake.monaco,
      api: {},
      ssisStudio: {
        registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })),
        setActiveScriptSession: vi.fn(),
        refreshSharedScripts: vi.fn()
      }
    }
    const api: ScriptEditorApi = {
      updateScriptDocument: vi.fn().mockResolvedValue({ ok: true, value: { sessionId: 'sess-bar', version: 1, fileCount: 1 } }),
      saveScriptFile: vi.fn().mockResolvedValue({ ok: true, value: { saved: true, version: 1 } }),
      scriptDiagnostics: vi.fn().mockResolvedValue({ ok: true, value: { sessionId: 'sess-bar', version: 1, items: [] } }),
      scriptComplete: vi.fn().mockResolvedValue({ ok: true, value: { items: [], isIncomplete: false } }),
      scriptHover: vi.fn().mockResolvedValue({ ok: true, value: null }),
      scriptDefinition: vi.fn().mockResolvedValue({ ok: true, value: null }),
      buildScriptTierA: vi.fn().mockResolvedValue({ ok: true, value: { ok: true, diagnostics: [], warnings: [], elapsedMs: 1 } }),
      buildScriptTierB: vi.fn().mockResolvedValue({ ok: true, value: { ok: true, diagnostics: [], warnings: [], elapsedMs: 1 } }),
      setScriptTier: vi.fn().mockResolvedValue({ ok: true, value: { tier: 'tierA', targetFramework: 'net472', runtimeDeployment: 'frameworkDependent', proxyDeliveryMode: 'verifiedCache' } }),
      closeScriptSession: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
      scanScriptContract: vi.fn().mockResolvedValue({ ok: true, value: { isShared: false, kind: 'scriptTask', tier: 'tierA', bindingHash: 'h', contract: { inputs: [], outputs: [], inputColumns: [], outputColumns: [] }, variableBindings: {}, inputColumnBindings: {}, outputColumnBindings: {}, diagnostics: [], availableVariables: [], availableInputColumns: [], availableOutputColumns: [] } }),
      updateScriptBindings: vi.fn().mockResolvedValue({ ok: true, value: null }),
      detachSharedScript: vi.fn().mockResolvedValue({ ok: true, value: null })
    }

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(WorkbenchProvider, {
        workbench: workbench as never,
        children: createElement(ScriptEditorTab, { session: makeBoundSession({ sessionId: 'sess-bar' }), api })
      }))
    })

    const roslynPill = container.querySelector('.ssis-script-bar [role="status"]')!
    expect(roslynPill.closest('.ssis-script-title-group')).not.toBeNull()
    expect(roslynPill.closest('.ssis-script-actions')).toBeNull()

    const saveBtn = [...container.querySelectorAll<HTMLButtonElement>('.ssis-script-actions button')].find(b => b.getAttribute('title') === 'Save active script file (Ctrl+S)')!
    const reserved = [...saveBtn.querySelectorAll<HTMLElement>('.reserved-label [data-reserve]')].map(el => el.dataset.reserve)
    expect(reserved).toContain('Save*')
    expect(reserved).toContain('Saving…')

    // The status keeps the room of its widest text, so its place in the wrapping bar is the same for every other one.
    const room = [...container.querySelectorAll<HTMLElement>('.ssis-script-check > [data-reserve]')].map(el => el.dataset.reserve!)
    expect(room).toEqual([...widestScriptChecks])
    const widest = Math.max(...room.map(text => text.length))
    for (const analyzing of [true, false]) for (const errors of [0, 1, 12, 5_000]) for (const warnings of [0, 1, 12, 5_000]) expect(scriptCheckText(analyzing, errors, warnings).length).toBeLessThanOrEqual(widest)
  })

  it('drops Binding Contract column below 680 px so file list stays readable, overlays on Bindings click, and returns at 680 px (UI-214)', async () => {
    const fake = createFakeMonaco()
    const workbench = {
      monaco: fake.monaco,
      api: {},
      ssisStudio: {
        registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })),
        setActiveScriptSession: vi.fn(),
        refreshSharedScripts: vi.fn()
      }
    }
    let splitClientWidth = 412
    const resizeCallbacks: Array<() => void> = []
    class MockResizeObserver {
      constructor(private readonly cb: ResizeObserverCallback) {
        resizeCallbacks.push(() => this.cb([], this as unknown as ResizeObserver))
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver)

    const scanWithSlots = {
      isShared: true,
      kind: 'scriptTask' as const,
      tier: 'tierA' as const,
      bindingHash: 'slots-1',
      contract: {
        inputs: [{ name: 'BatchId', clrType: 'int', required: true }],
        outputs: [],
        inputColumns: [],
        outputColumns: []
      },
      variableBindings: { BatchId: 'User::BatchId' },
      inputColumnBindings: {},
      outputColumnBindings: {},
      diagnostics: [],
      availableVariables: ['User::BatchId'],
      availableInputColumns: [],
      availableOutputColumns: []
    }
    const api: ScriptEditorApi = {
      updateScriptDocument: vi.fn().mockResolvedValue({ ok: true, value: { sessionId: 'sess-narrow', version: 1, fileCount: 1 } }),
      saveScriptFile: vi.fn().mockResolvedValue({ ok: true, value: { saved: true, version: 1 } }),
      scriptDiagnostics: vi.fn().mockResolvedValue({ ok: true, value: { sessionId: 'sess-narrow', version: 1, items: [] } }),
      scriptComplete: vi.fn().mockResolvedValue({ ok: true, value: { items: [], isIncomplete: false } }),
      scriptHover: vi.fn().mockResolvedValue({ ok: true, value: null }),
      scriptDefinition: vi.fn().mockResolvedValue({ ok: true, value: null }),
      buildScriptTierA: vi.fn().mockResolvedValue({ ok: true, value: { ok: true, diagnostics: [], warnings: [], elapsedMs: 1 } }),
      buildScriptTierB: vi.fn().mockResolvedValue({ ok: true, value: { ok: true, diagnostics: [], warnings: [], elapsedMs: 1 } }),
      setScriptTier: vi.fn().mockResolvedValue({ ok: true, value: { tier: 'tierA', targetFramework: 'net472', runtimeDeployment: 'frameworkDependent', proxyDeliveryMode: 'verifiedCache' } }),
      closeScriptSession: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
      scanScriptContract: vi.fn().mockResolvedValue({ ok: true, value: scanWithSlots }),
      updateScriptBindings: vi.fn().mockResolvedValue({ ok: true, value: scanWithSlots }),
      detachSharedScript: vi.fn().mockResolvedValue({ ok: true, value: null })
    }

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(WorkbenchProvider, {
        workbench: workbench as never,
        children: createElement(ScriptEditorTab, {
          session: makeBoundSession({ sessionId: 'sess-narrow', isLinked: true }),
          api,
          initialContractScan: scanWithSlots
        })
      }))
    })

    const split = container.querySelector<HTMLElement>('.ssis-script-split')!
    Object.defineProperty(split, 'clientWidth', { get: () => splitClientWidth, configurable: true })
    await act(async () => { for (const cb of resizeCallbacks) cb() })

    const files = container.querySelector<HTMLElement>('.ssis-script-files')!
    const slot = container.querySelector<HTMLElement>('.ssis-script-inspector-slot')!
    const bindingsBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Bindings')!

    // At 412 px (< 680 px): Binding Contract takes no column, Bindings button is unpressed, file list gets 132 px (not 59 px).
    expect(slot.hasAttribute('hidden')).toBe(true)
    expect(slot.classList.contains('is-overlay')).toBe(false)
    expect(bindingsBtn.getAttribute('aria-pressed')).toBe('false')
    expect(Number.parseInt(files.style.width, 10)).toBeGreaterThanOrEqual(130)

    // Clicking Bindings opens the panel as an overlay >= 240 px without shrinking the file list.
    bindingsBtn.focus()
    await act(async () => { bindingsBtn.click() })
    expect(slot.hasAttribute('hidden')).toBe(false)
    expect(slot.classList.contains('is-overlay')).toBe(true)
    expect(Number.parseInt(slot.style.width, 10)).toBeGreaterThanOrEqual(240)
    expect(bindingsBtn.getAttribute('aria-pressed')).toBe('true')
    expect(Number.parseInt(files.style.width, 10)).toBeGreaterThanOrEqual(130)

    // Pressing Escape while focus is still on the Bindings button dismisses the overlay and keeps focus on Bindings.
    await act(async () => { bindingsBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(slot.hasAttribute('hidden')).toBe(true)
    expect(bindingsBtn.getAttribute('aria-pressed')).toBe('false')
    expect(document.activeElement).toBe(bindingsBtn)

    // Reopen and verify an outside pointerdown (e.g. clicking the file list) dismisses the overlay.
    await act(async () => { bindingsBtn.click() })
    expect(slot.classList.contains('is-overlay')).toBe(true)
    await act(async () => { files.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    expect(slot.hasAttribute('hidden')).toBe(true)
    expect(bindingsBtn.getAttribute('aria-pressed')).toBe('false')

    // A hidden tab has no width. The panel is still over the code when the tab shows again.
    await act(async () => { bindingsBtn.click() })
    splitClientWidth = 0
    await act(async () => { for (const cb of resizeCallbacks) cb() })
    splitClientWidth = 412
    await act(async () => { for (const cb of resizeCallbacks) cb() })
    expect(slot.classList.contains('is-overlay')).toBe(true)
    await act(async () => { files.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })

    // Reopen and verify switching to another script (record.key change) resets the overlay cleanly.
    await act(async () => { bindingsBtn.click() })
    expect(slot.classList.contains('is-overlay')).toBe(true)
    await act(async () => {
      root!.render(createElement(WorkbenchProvider, {
        workbench: workbench as never,
        children: createElement(ScriptEditorTab, {
          session: makeBoundSession({ sessionId: 'sess-narrow-2', sourcePath: 'shared-scripts/OtherScript', isLinked: true }),
          api,
          initialContractScan: scanWithSlots
        })
      }))
    })
    expect(slot.hasAttribute('hidden')).toBe(true)
    expect(bindingsBtn.getAttribute('aria-pressed')).toBe('false')

    // Resizing to 680 px restores the docked column cleanly.
    splitClientWidth = 680
    await act(async () => { for (const cb of resizeCallbacks) cb() })
    expect(slot.hasAttribute('hidden')).toBe(false)
    expect(slot.classList.contains('is-overlay')).toBe(false)
    expect(bindingsBtn.getAttribute('aria-pressed')).toBe('true')
    expect(Number.parseInt(files.style.width, 10)).toBeGreaterThanOrEqual(160)
    expect(Number.parseInt(slot.style.width, 10)).toBeGreaterThanOrEqual(240)
  })
})
