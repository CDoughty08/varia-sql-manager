// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SsisScriptEditorSession, SsisScriptTierABuildOutcome } from '../src/shared/ssis-studio/script-lang'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import ScriptEditorTab, { type ScriptEditorApi } from '../src/renderer/src/ssis-studio/ScriptEditorTab'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function createFakeMonaco() {
  const models = new Map<string, {
    uri: { toString(): string }
    getValue(): string
    setValue(v: string): void
    isDisposed(): boolean
    dispose(): void
    onDidChangeContent(cb: () => void): { dispose(): void }
    getWordUntilPosition(): { startColumn: number; endColumn: number }
    _fireChange(): void
  }>()
  const markers = new Map<string, unknown[]>()
  let activeModel: unknown = null
  let currentReadOnly = false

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
        let disposed = false
        const listeners: (() => void)[] = []
        const model = {
          uri,
          getValue: () => text,
          setValue: (v: string) => { text = v; listeners.forEach(fn => fn()) },
          isDisposed: () => disposed,
          dispose: () => { disposed = true; models.delete(uri.toString()) },
          onDidChangeContent: (cb: () => void) => { listeners.push(cb); return { dispose: () => {} } },
          getWordUntilPosition: () => ({ startColumn: 1, endColumn: 1 }),
          _fireChange: () => { listeners.forEach(fn => fn()) }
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
      registerCompletionItemProvider: () => ({ dispose: () => {} }),
      registerHoverProvider: () => ({ dispose: () => {} })
    }
  }

  return { monaco, models, markers, isReadOnly: () => currentReadOnly }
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
})
