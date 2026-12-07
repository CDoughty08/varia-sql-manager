// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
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
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import ScriptEditorTab, { type ScriptEditorApi } from '../src/renderer/src/ssis-studio/ScriptEditorTab'
import ScriptBindingInspector from '../src/renderer/src/ssis-studio/ScriptBindingInspector'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'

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
    Uri: { parse: (s: string) => ({ toString: () => s }) },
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
    expect(container.textContent).toContain('Shared Libraries (1)')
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
    expect(container.textContent).toContain('Shared Library: SharedAnalytics')

    // Editing ScriptMain.cs registers a dirty document in SsisStudioService.
    const mainModel = [...fake.models.values()].find(m => m.uri.toString().includes('ScriptMain.cs'))!
    await act(async () => { mainModel.setValue('// modified\npublic class ScriptMain {}') })
    expect(registerDirtyDocument).toHaveBeenCalled()

    // Clicking Build Script saves dirty files, invokes Tier A build, and renders native-DLL warning banner.
    const buildBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Build Script'))!
    await act(async () => { buildBtn.click() })
    expect(api.saveScriptFile).toHaveBeenCalled()
    expect(api.buildScriptTierA).toHaveBeenCalled()
    expect(container.textContent).toContain('Native / Mixed-Mode DLL Warnings (1)')
    expect(container.textContent).toContain('e_sqlite3.dll')
  })

  it('disables Build Script in Restricted Mode and offers Trust Workspace button', async () => {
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
    const trustBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Trust Workspace'))!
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
    await act(async () => { tierBBtn.click() })
    expect(api.setScriptTier).toHaveBeenCalledWith({ sessionId: 'sess-1', tier: 'tierB', proxyDeliveryMode: 'proxyPath' })
    expect(container.textContent).toContain('$Project::ProxyPath')
    expect(container.textContent).toContain('ScriptSdk')
    expect(container.textContent).toContain(`${defaultTierBTargetFramework} · 10k batch`)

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
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Bind input variable Region"]')!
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
      const hostForTier = makeHost()
      const initial = await hostForTier.openScript({
        projectId: 'proj-1',
        sourcePath: 'scripts/AtomicSave',
        scriptName: 'AtomicSave'
      })
      expect(initial.runtimeDeployment).toBe('frameworkDependent')
      const switched = await hostForTier.setScriptTier({
        sessionId: initial.sessionId,
        tier: 'tierB',
        proxyDeliveryMode: 'verifiedCache',
        runtimeDeployment: 'selfContained'
      })
      expect(switched.tier).toBe('tierB')
      expect(switched.proxyDeliveryMode).toBe('verifiedCache')
      expect(switched.runtimeDeployment).toBe('selfContained')
      const savedManifest = JSON.parse(await readFile(join(validDir, 'varia.script.json'), 'utf8')) as Record<string, unknown>
      expect(savedManifest.runtimeDeployment).toBe('selfContained')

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
        sourcePath: 'scripts/LoadSales/EnrichRates/ScriptMain.cs',
        scriptName: 'EnrichRates'
      })
      expect(openedNested.sourcePath).toBe('SubProj/scripts/LoadSales/EnrichRates')
      expect(openedNested.files.some(f => f.relativePath === 'ScriptMain.cs')).toBe(true)
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {})
    }
  })
})
