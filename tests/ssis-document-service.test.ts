// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import type { SsisScriptEditorSession } from '../src/shared/ssis-studio/script-lang'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import {
  SsisDocumentService,
  maxConcurrentScriptDocuments,
  ssisConnectionsDocId,
  ssisDiffDocId,
  ssisEnvMatrixDocId,
  ssisOverviewDocId,
  ssisPackageDocId,
  ssisParamsDocId,
  ssisScriptDocId
} from '../src/renderer/src/ssis-studio/SsisDocumentService'
import { ControlFlowHistory, addExecutableFromToolbox } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { scriptFileKey, scriptSessionKey } from '../src/renderer/src/ssis-studio/scripts/ScriptSessionStore'

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  vi.restoreAllMocks()
})

function createMockMonaco() {
  const models = new Map<string, {
    uri: { toString(): string }
    getValue(): string
    setValue(v: string): void
    isDisposed(): boolean
    dispose(): void
    onDidChangeContent(cb: () => void): { dispose(): void }
    updateOptions(): void
  }>()

  const monaco = {
    MarkerSeverity: { Error: 8, Warning: 4, Info: 2 },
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
          onDidChangeContent: (cb: () => void) => {
            listeners.push(cb)
            return {
              dispose: () => {
                const idx = listeners.indexOf(cb)
                if (idx >= 0) listeners.splice(idx, 1)
              }
            }
          },
          updateOptions: () => {}
        }
        models.set(uri.toString(), model)
        return model
      },
      setModelMarkers: vi.fn()
    }
  }
  return { monaco: monaco as unknown as typeof import('monaco-editor/editor/editor.api.js'), models }
}

function makeWorkspace(overrides: Partial<SsisWorkspaceSnapshot> = {}): SsisWorkspaceSnapshot {
  return {
    kind: overrides.kind ?? 'solution',
    solutionId: overrides.solutionId ?? 'sol-1',
    name: overrides.name ?? 'Sales.sln',
    displayLocation: overrides.displayLocation ?? 'C:/work/Sales.sln',
    trusted: overrides.trusted ?? true,
    vaultAvailable: false,
    hostState: { supported: true, status: 'ready' },
    standalonePackage: overrides.standalonePackage,
    projects: overrides.projects ?? [{
      id: 'proj-1',
      name: 'SalesEtl',
      projectKey: 'proj-1',
      relativePath: 'SalesEtl/SalesEtl.dtproj',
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
      packages: [
        { id: 'pkg-1', name: 'Main.dtsx', relativePath: 'Main.dtsx', protectionLevel: 'DontSaveSensitive', entryPoint: true, executableCount: 1, hasLayoutSidecar: false },
        { id: 'pkg-2', name: 'Child.dtsx', relativePath: 'Child.dtsx', protectionLevel: 'DontSaveSensitive', entryPoint: false, executableCount: 0, hasLayoutSidecar: false }
      ],
      connectionManagers: [],
      externalScripts: [],
      variaLayouts: []
    }]
  }
}

function makeScriptSession(projectId: string, sourcePath: string, sessionId: string, scriptName = 'Script1'): SsisScriptEditorSession {
  return {
    sessionId,
    projectId,
    sourcePath,
    scriptName,
    packageName: 'Main.dtsx',
    packageId: 'pkg-1',
    kind: 'scriptTask',
    tier: 'tierA',
    trusted: true,
    isLinked: false,
    targetFramework: 'net48',
    targetServerVersion: 'SQLServer2022',
    files: [{
      projectId,
      projectName: 'SalesEtl',
      relativePath: 'ScriptMain.cs',
      displayPath: 'ScriptMain.cs',
      language: 'csharp',
      content: 'class ScriptMain {}',
      readOnly: false,
      isSharedLibrary: false
    }],
    sharedLibraries: [],
    referenceCount: 2,
    referenceNames: ['System'],
    version: 1
  }
}

function createHarness(options: {
  initialWorkspace?: SsisWorkspaceSnapshot
  confirmAnswer?: 'save' | 'discard' | 'cancel'
} = {}) {
  let currentWs = options.initialWorkspace ?? makeWorkspace()
  let confirmAnswer = options.confirmAnswer ?? 'save'
  let scriptCounter = 0

  const apiMock = {
    getWorkspaceState: vi.fn(async () => ({ ok: true as const, value: currentWs })),
    savePackageGraph: vi.fn(async () => ({ ok: true as const, value: { saved: true, packageId: 'pkg-1', cleanGitMode: true, warnings: [] } })),
    savePackageLayout: vi.fn(async () => ({ ok: true as const, value: { saved: true, packageId: 'pkg-1', sidecarPath: '.varia/Main.dtsx.varia.json' } })),
    saveDataFlow: vi.fn(async () => ({ ok: true as const, value: { saved: true, packageId: 'pkg-1', taskId: 'df-1', dataFlow: {} } })),
    getProjectParams: vi.fn(async () => ({ ok: true as const, value: { projectId: 'proj-1', protectionLevel: 'DontSaveSensitive', requiresPassword: false, parameters: [] } })),
    saveProjectParams: vi.fn(async () => ({ ok: true as const, value: { saved: true, protectionLevel: 'DontSaveSensitive', parameterCount: 0, sensitiveCount: 0 } })),
    setSecret: vi.fn(async () => ({ ok: true as const, value: { stored: true } })),
    getPackageVariables: vi.fn(async () => ({ ok: true as const, value: { packageId: 'pkg-1', packageName: 'Main.dtsx', variables: [] } })),
    savePackageVariables: vi.fn(async () => ({ ok: true as const, value: { packageId: 'pkg-1', packageName: 'Main.dtsx', variables: [] } })),
    openScript: vi.fn(async (input: { projectId: string; sourcePath: string; scriptName?: string }) => {
      scriptCounter += 1
      await Promise.resolve()
      return {
        ok: true as const,
        value: makeScriptSession(input.projectId, input.sourcePath, `roslyn-${scriptCounter}`, input.scriptName ?? `Script${scriptCounter}`)
      }
    }),
    updateScriptDocument: vi.fn(async () => ({ ok: true as const, value: { version: 2 } })),
    saveScriptFile: vi.fn(async () => ({ ok: true as const, value: { saved: true, version: 2, byteLength: 20 } })),
    scriptDiagnostics: vi.fn(async () => ({ ok: true as const, value: { items: [], truncated: false } })),
    scriptComplete: vi.fn(async () => ({ ok: true as const, value: { items: [], isIncomplete: false } })),
    scriptHover: vi.fn(async () => ({ ok: true as const, value: null })),
    scriptDefinition: vi.fn(async () => ({ ok: true as const, value: [] })),
    buildScriptTierA: vi.fn(async () => ({ ok: true as const, value: { ok: true, tier: 'tierA' as const, diagnostics: [], summary: 'ok', durationMs: 1 } })),
    buildScriptTierB: vi.fn(async () => ({ ok: true as const, value: { ok: true, tier: 'tierB' as const, diagnostics: [], summary: 'ok', durationMs: 1 } })),
    setScriptTier: vi.fn(async () => ({ ok: true as const, value: makeScriptSession('proj-1', 'Scripts/S1', 'roslyn-tierb') })),
    closeScriptSession: vi.fn(async () => ({ ok: true as const, value: { closed: true } })),
    scanScriptContract: vi.fn(async () => ({ ok: true as const, value: { sourcePath: '', variables: [], connectionManagers: [], parameters: [], hasDtsUsage: false, parseWarnings: [] } })),
    updateScriptBindings: vi.fn(async () => ({ ok: true as const, value: { updated: true, readOnlyVariables: [], readWriteVariables: [] } })),
    detachSharedScript: vi.fn(async () => ({ ok: true as const, value: { newSourcePath: '', targetId: '', updatedPackage: true } })),
    confirmClose: vi.fn(async () => ({ ok: true as const, value: confirmAnswer })),
    listVault: vi.fn(async () => ({ ok: true as const, value: [] })),
    listRecent: vi.fn(async () => ({ ok: true as const, value: [] })),
    listSharedScripts: vi.fn(async () => ({ ok: true as const, value: [] })),
    listBlueprints: vi.fn(async () => ({ ok: true as const, value: [] })),
    listRemoteHosts: vi.fn(async () => ({ ok: true as const, value: { hosts: [] } })),
    listPlugins: vi.fn(async () => ({ ok: true as const, value: { plugins: [], warnings: [] } })),
    listConnections: vi.fn(async () => ({ ok: true as const, value: [] })),
    onWorkspaceChanged: vi.fn(() => () => {}),
    onRecentChanged: vi.fn(() => () => {})
  }

  const confirmClose = vi.fn(async () => ({ ok: true as const, value: confirmAnswer }))
  const studio = new SsisStudioService({
    platform: 'win32',
    confirmClose,
    ssisStudio: apiMock
  } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
  // Seed initial workspace synchronously via refreshWorkspace helper or private publish
  const pushWorkspace = (ws: SsisWorkspaceSnapshot) => {
    currentWs = ws
    const snap = studio.getSnapshot()
    ;(studio as unknown as { publish(next: typeof snap): void }).publish({ ...snap, workspace: ws })
  }
  pushWorkspace(currentWs)

  const { monaco, models } = createMockMonaco()
  const docs = new SsisDocumentService({
    ssisStudio: studio,
    monaco,
    scriptApi: apiMock as unknown as NonNullable<ConstructorParameters<typeof SsisDocumentService>[0]['scriptApi']>
  })
  cleanups.push(() => { docs.dispose(); studio.dispose() })

  return {
    studio,
    docs,
    apiMock,
    models,
    pushWorkspace,
    setConfirmAnswer: (next: 'save' | 'discard' | 'cancel') => { confirmAnswer = next }
  }
}

describe('PR 3 — SsisDocumentService', () => {
  it('lists the shared scripts again once a save has renamed a component that uses one', async () => {
    const { studio, apiMock } = createHarness()
    const usage = (targetId: string, packageName = 'Main') => ({ projectId: 'proj-1', packageName, targetId, kind: 'scriptComponent', isLinked: true })
    const shared = (...usages: object[]) => ({ ok: true, value: { sharedScripts: [{ name: 'Trim', kind: 'scriptComponent', sourcePath: 'shared-scripts/Trim', usages }] } } as never)
    const flow = { id: 'df-1', refId: 'Package\\Load', hasDataFlow: true, executables: [], eventHandlers: [] }
    const save = async (names: readonly string[]) => {
      apiMock.saveDataFlow.mockResolvedValueOnce({ ok: true, value: { saved: true, packageId: 'pkg-1', taskId: 'df-1', dataFlow: { taskRefId: flow.refId, components: names.map(name => ({ refId: `${flow.refId}\\${name}` })) } } })
      apiMock.listSharedScripts.mockClear()
      await studio.saveDataFlow({ packageId: 'pkg-1', taskId: 'df-1', components: [], paths: [] })
      return apiMock.listSharedScripts.mock.calls.length
    }
    const saveGraph = async (refId: string) => {
      apiMock.listSharedScripts.mockClear()
      await studio.savePackageGraph({ packageId: 'pkg-1', executables: [{ ...flow, refId: 'Package\\Seq', hasDataFlow: false, executables: [{ ...flow, refId }] }], precedenceConstraints: [], eventHandlers: [] } as unknown as Parameters<typeof studio.savePackageGraph>[0])
      return apiMock.listSharedScripts.mock.calls.length
    }
    // One of another package, or of another task of this one, says nothing about this save.
    apiMock.listSharedScripts.mockResolvedValue(shared(usage('Package\\Load\\Trim'), usage('Package\\Load\\Other', 'Child')))
    await studio.refreshSharedScripts('sol-1')
    expect(await save(['Trim', 'Source'])).toBe(0)
    expect(await save(['Trim names', 'Source'])).toBe(1)
    expect(await saveGraph('Package\\Load')).toBe(0)
    expect(await saveGraph('Package\\Seq\\Load')).toBe(1)
  })

  it('follows the solution for target selection on package open and close (UI-674)', async () => {
    const { docs, studio } = createHarness()
    const activate = vi.spyOn(studio, 'setActiveSolution')
    docs.openPackage({ id: 'pkg-1', name: 'First.dtsx', solutionId: 'sol-1' })
    const second = docs.openPackage({ id: 'pkg-2', name: 'Second.dtsx', solutionId: 'sol-2' })
    expect(activate).toHaveBeenLastCalledWith('sol-2')
    await docs.close(second.id)
    expect(activate).toHaveBeenLastCalledWith('sol-1')
  })

  it('keeps the Variables pane on the package whose tab is active', async () => {
    const { docs } = createHarness()
    const one = docs.openPackage({ id: 'pkg-1', name: 'Main.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    docs.openPackage({ id: 'pkg-2', name: 'Other.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    expect(docs.variables.boundTarget?.packageId).toBe('pkg-2')
    docs.activate(one.id)
    expect(docs.variables.boundTarget?.packageId).toBe('pkg-1')
    // Opened behind the active tab: the pane stays.
    docs.openPackage({ id: 'pkg-3', name: 'Third.dtsx', projectId: 'proj-1', solutionId: 'sol-1', activate: false })
    expect(docs.variables.boundTarget?.packageId).toBe('pkg-1')
    // Closing the active tab brings another one forward, and the pane goes with it.
    await docs.close(one.id)
    expect(docs.active?.kind).toBe('package')
    expect(docs.active?.packageId).not.toBe('pkg-1')
    expect(docs.variables.boundTarget?.packageId).toBe(docs.active?.packageId)
  })

  it('keeps the properties read from the file while the package opens', () => {
    const { docs } = createHarness()
    const properties = { packageName: 'Main', properties: {} }
    docs.properties.setDraft({ targetKey: 'package:pkg-1', target: { kind: 'package', packageId: 'pkg-1', packageName: 'Main.dtsx' }, label: 'Main.dtsx', base: properties, value: properties, dirty: false, saving: false })
    docs.openPackage({ id: 'pkg-1', name: 'Main.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    expect(docs.properties.draft('package:pkg-1')?.value).toBe(properties)
  })

  it('keeps the Variables pane on the active package when an unloaded project takes its tabs away', () => {
    const base = makeWorkspace().projects[0]!
    const second = { ...base, id: 'proj-2', projectKey: 'proj-2', name: 'OpsEtl', packages: [{ ...base.packages[0]!, id: 'ops-1', name: 'Ops.dtsx' }] }
    const { docs, pushWorkspace } = createHarness({ initialWorkspace: makeWorkspace({ projects: [base, second] }) })
    docs.openPackage({ id: 'pkg-1', name: 'Main.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    docs.openPackage({ id: 'pkg-2', name: 'Child.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    docs.openProjectParams('proj-2', 'OpsEtl', 'sol-1')
    expect(docs.variables.boundTarget?.packageId).toBe('pkg-2')
    pushWorkspace(makeWorkspace({ projects: [base, { ...second, state: 'unloaded' }] }))
    expect(docs.active?.packageId).toBe('pkg-1')
    expect(docs.variables.boundTarget?.packageId).toBe('pkg-1')
  })

  it.each(['closed', 'unloaded', 'open'] as const)('moves the Variables pane on after a save only to a package that still has a tab (%s)', async fate => {
    const base = makeWorkspace().projects[0]!
    const second = { ...base, id: 'proj-2', projectKey: 'proj-2', name: 'OpsEtl', packages: [{ ...base.packages[0]!, id: 'ops-1', name: 'Ops.dtsx' }] }
    const { docs, pushWorkspace } = createHarness({ initialWorkspace: makeWorkspace({ projects: [base, second] }) })
    docs.openPackage({ id: 'pkg-1', name: 'Main.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    await docs.variables.load('proj-1', 'pkg-1', 'Main.dtsx')
    docs.variables.removeVariable('pkg-1', 'none') // An unsaved edit.
    const ops = docs.openPackage({ id: 'ops-1', name: 'Ops.dtsx', projectId: 'proj-2', solutionId: 'sol-1' })
    expect(docs.variables.boundTarget?.packageId).toBe('pkg-1')
    docs.activate(docs.openOverview('sol-1', 'Sales.sln').id)
    if (fate === 'closed') await docs.close(ops.id)
    if (fate === 'unloaded') pushWorkspace(makeWorkspace({ projects: [base, { ...second, state: 'unloaded' }] }))
    expect(docs.active?.kind).toBe('overview')
    expect(await docs.variables.save('pkg-1')).toBe(true)
    expect(docs.variables.boundTarget?.packageId).toBe(fate === 'open' ? 'ops-1' : 'pkg-1')
  })

  it('saves and closes only what the Variables pane shows while another package has unsaved variables too', async () => {
    const { docs, studio, apiMock } = createHarness()
    const one = docs.openPackage({ id: 'pkg-1', name: 'Main.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    docs.openPackage({ id: 'pkg-2', name: 'Child.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    for (const id of ['pkg-1', 'pkg-2']) {
      await docs.variables.load('proj-1', id, id)
      docs.variables.removeVariable(id, 'none') // An unsaved edit.
    }
    docs.activate(one.id)
    expect(docs.variables.boundTarget?.packageId).toBe('pkg-2')
    // Whichever package was the last one in front.
    for (const packageId of ['pkg-1', 'pkg-2', undefined]) {
      ;(studio as unknown as { publish(next: object): void }).publish({ ...studio.getSnapshot(), activePackageId: packageId, activePanelId: 'ssis-variables-dock' })
      docs.variables.removeVariable('pkg-2', 'none')
      apiMock.savePackageVariables.mockClear()
      expect(await studio.saveActive()).toBe(true)
      expect(apiMock.savePackageVariables.mock.calls).toEqual([[expect.objectContaining({ packageId: 'pkg-2' })]])
      expect([docs.variables.isDirty('pkg-1'), docs.variables.isDirty('pkg-2')]).toEqual([true, false])
      // Nothing in the pane is unsaved now, so there is nothing to save or to ask about.
      await docs.variables.bindTarget({ projectId: 'proj-1', packageId: 'pkg-2', packageName: 'Child.dtsx' }, { skipConfirm: true })
      expect(studio.canSaveActive()).toBe(false)
      expect(await studio.closeActiveTab()).toBe(true)
      expect(docs.variables.isDirty('pkg-1')).toBe(true)
    }
  })

  it('opens a child script at a compiler location, only in its own session files', async () => {
    const { docs, apiMock } = createHarness()
    const script = { projectId: 'proj-1', packageId: 'pkg-2', sourcePath: 'Scripts/Child', scriptName: 'Child' }
    await docs.openScriptDiagnostic({ script, file: 'ScriptMain.cs', line: 13, column: 7 }, 'sol-1')
    const doc = docs.getSnapshot().documents.find(item => item.kind === 'script')!
    const session = docs.scripts.get(doc.scriptKey!)!
    expect(session.fileByKey.get(session.activeFileKey)?.relativePath).toBe('ScriptMain.cs')
    expect(session.pendingLocation).toEqual({ line: 13, column: 7 })
    await expect(docs.openScriptDiagnostic({ script, file: '../Bad.cs', line: 4, column: 2 })).rejects.toThrow('Could not identify')
    expect(apiMock.openScript).toHaveBeenCalledTimes(1)
    expect(session.pendingLocation).toEqual({ line: 13, column: 7 })
  })

  it('manages ordered documents across all 7 kinds, pinning, reordering, and close-successor delegation', async () => {
    const { docs } = createHarness()

    const ov = docs.openOverview('sol-1', 'Sales.sln')
    const conn = docs.openConnections('proj-1', 'SalesEtl', 'sol-1')
    const pkg = docs.openPackage({ id: 'pkg-1', name: 'Main.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    const params = docs.openProjectParams('proj-1', 'SalesEtl', 'sol-1')
    const matrix = docs.openEnvMatrix('proj-1', 'SalesEtl', 'sol-1')
    const diff = docs.openSemanticDiff({ id: 'd1', projectId: 'proj-1', solutionId: 'sol-1' })
    const script = await docs.openScript({ projectId: 'proj-1', sourcePath: 'Scripts/MainScript', scriptName: 'MainScript', solutionId: 'sol-1' })

    expect(script).toBeTruthy()
    expect(docs.getSnapshot().documents.map(d => d.id)).toEqual([
      ssisOverviewDocId('sol-1'),
      ssisConnectionsDocId('proj-1'),
      ssisPackageDocId('pkg-1'),
      ssisParamsDocId('proj-1'),
      ssisEnvMatrixDocId('proj-1'),
      ssisDiffDocId('d1'),
      ssisScriptDocId('proj-1', 'Scripts/MainScript')
    ])
    expect(docs.active?.id).toBe(script!.id)

    // Pin overview, move script to index 1, reorder explicitly
    docs.setPinned(ov.id, true)
    expect(docs.get(ov.id)?.pinned).toBe(true)
    docs.move(script!.id, 1)
    expect(docs.getSnapshot().documents[1]?.id).toBe(script!.id)
    docs.reorder([ov.id, pkg.id, params.id])
    expect(docs.getSnapshot().documents.slice(0, 3).map(d => d.id)).toEqual([ov.id, pkg.id, params.id])

    // Custom close successor (PR 4 EditorGroupService hook)
    const unreg = docs.useCloseSuccessor(closingId => (closingId === pkg.id ? diff.id : undefined))
    docs.activate(pkg.id)
    expect(await docs.close(pkg.id)).toBe(true)
    expect(docs.active?.id).toBe(diff.id)
    unreg.dispose()

    expect(await docs.closeIds([script!.id, params.id, diff.id, conn.id])).toBe(true)
    expect(docs.getSnapshot().documents.map(d => d.id)).toEqual([ov.id, matrix.id])
    expect(conn.kind).toBe('connections')
  })

  it('deduplicates concurrent openScript calls, enforces the 16-script cap, and updates sessionId in place on setScriptTier', async () => {
    const { docs, apiMock, models } = createHarness()

    const [a, b] = await Promise.all([
      docs.openScript({ projectId: 'proj-1', sourcePath: 'Scripts/S1', scriptName: 'S1' }),
      docs.openScript({ projectId: 'proj-1', sourcePath: 'scripts\\s1\\', scriptName: 'S1' })
    ])
    expect(a?.id).toBe(b?.id)
    expect(apiMock.openScript).toHaveBeenCalledTimes(1)

    // Update Tier A -> Tier B in place preserves tab id, order, and Monaco model
    const s1Key = scriptSessionKey('proj-1', 'Scripts/S1')
    const fKey = scriptFileKey('proj-1', 'ScriptMain.cs')
    const modelBefore = docs.scripts.get(s1Key)?.models.get(fKey)
    expect(modelBefore).toBeTruthy()
    docs.updateScriptSession(s1Key, makeScriptSession('proj-1', 'Scripts/S1', 'roslyn-tierb-1', 'S1 (Tier B)'))
    expect(docs.get(a!.id)?.name).toBe('S1 (Tier B)')
    expect(docs.scripts.get(s1Key)?.models.get(fKey)).toBe(modelBefore)

    // Fill up to maxConcurrentScriptDocuments (16)
    for (let i = 2; i <= maxConcurrentScriptDocuments; i += 1) {
      await docs.openScript({ projectId: 'proj-1', sourcePath: `Scripts/S${i}`, scriptName: `S${i}` })
    }
    expect(docs.scripts.size).toBe(maxConcurrentScriptDocuments)
    await expect(
      docs.openScript({ projectId: 'proj-1', sourcePath: `Scripts/S${maxConcurrentScriptDocuments + 1}`, scriptName: 'Overflow' })
    ).rejects.toThrow(/Maximum of 16 concurrent/i)

    // Closing a script frees its slot and disposes its Monaco model
    expect(await docs.close(a!.id)).toBe(true)
    expect(modelBefore!.isDisposed()).toBe(true)
    expect(docs.scripts.size).toBe(maxConcurrentScriptDocuments - 1)
    expect(models.size).toBe(maxConcurrentScriptDocuments - 1)
  })

  it('enforces unified dirty-close confirmation (Cancel / Save / Discard) and saves dirty docs while unmounted', async () => {
    const { docs, apiMock, setConfirmAnswer } = createHarness()

    const pkgDoc = docs.openPackage({ id: 'pkg-1', name: 'Main.dtsx', projectId: 'proj-1' })
    const pkgSess = docs.packages.get('pkg-1')!
    pkgSess.loaded = true
    pkgSess.history = new ControlFlowHistory({
      executables: [],
      precedenceConstraints: [],
      eventHandlers: [],
      layout: { schemaVersion: 1, packageName: 'Main', seededFromDesignTime: false, controlFlow: { nodes: {}, annotations: [] }, dataFlows: {}, eventHandlers: {} }
    })
    const edited = addExecutableFromToolbox(
      { executables: [], precedenceConstraints: [], layout: { nodes: {}, annotations: [] } },
      'ExecuteSql',
      { x: 50, y: 50 },
      null,
      'Package'
    )
    pkgSess.history.pushLogical({
      ...pkgSess.history.current,
      executables: edited.state.executables,
      layout: { ...pkgSess.history.current.layout, controlFlow: edited.state.layout }
    })
    docs.packages.syncControlFlowDirty('pkg-1')

    expect(docs.isDirty(pkgDoc.id)).toBe(true)
    expect(docs.get(pkgDoc.id)?.dirty).toBe(true)

    // Cancel keeps tab open and store intact
    setConfirmAnswer('cancel')
    expect(await docs.close(pkgDoc.id)).toBe(false)
    expect(docs.get(pkgDoc.id)).toBeTruthy()
    expect(docs.packages.has('pkg-1')).toBe(true)

    // Explicit save(id) works while unmounted
    expect(await docs.save(pkgDoc.id)).toBe(true)
    expect(apiMock.savePackageGraph).toHaveBeenCalledTimes(1)
    expect(docs.isDirty(pkgDoc.id)).toBe(false)

    // Dirty again -> Discard closes and disposes without saving
    pkgSess.history.pushLogical({ ...pkgSess.history.current, executables: [] })
    docs.packages.syncControlFlowDirty('pkg-1')
    setConfirmAnswer('discard')
    expect(await docs.close(pkgDoc.id)).toBe(true)
    expect(apiMock.savePackageGraph).toHaveBeenCalledTimes(1)
    expect(docs.get(pkgDoc.id)).toBeUndefined()
    expect(docs.packages.has('pkg-1')).toBe(false)
  })

  it('prunes orphaned sessions on package removal, project unload, workspace clear (preserving localFile diff), solution switch, and deactivate()', async () => {
    const { studio, docs, pushWorkspace } = createHarness()

    const pkg1 = docs.openPackage({ id: 'pkg-1', name: 'Main.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    const pkg2 = docs.openPackage({ id: 'pkg-2', name: 'Child.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    const script = await docs.openScript({ projectId: 'proj-1', sourcePath: 'Scripts/S1', scriptName: 'S1', solutionId: 'sol-1' })
    const params = docs.openProjectParams('proj-1', 'SalesEtl', 'sol-1')
    const matrix = docs.openEnvMatrix('proj-1', 'SalesEtl', 'sol-1')
    const projDiff = docs.openSemanticDiff({ id: 'proj-diff', projectId: 'proj-1', initialMode: 'workingTree' })
    const localDiff = docs.openSemanticDiff({ id: 'local-diff', initialMode: 'localFile' })

    // 1. Trust propagation into live ScriptSessionStore
    const untrustedWs = makeWorkspace({
      trusted: false,
      projects: [{ ...makeWorkspace().projects[0]!, trusted: false }]
    })
    pushWorkspace(untrustedWs)
    expect(docs.scripts.get(script!.scriptKey!)?.session.trusted).toBe(false)

    // 2. Removing pkg-2 prunes pkg-2 only
    const withoutPkg2 = makeWorkspace({
      projects: [{
        ...makeWorkspace().projects[0]!,
        packages: [makeWorkspace().projects[0]!.packages[0]!]
      }]
    })
    pushWorkspace(withoutPkg2)
    expect(docs.get(pkg2.id)).toBeUndefined()
    expect(docs.packages.has('pkg-2')).toBe(false)
    expect(docs.get(pkg1.id)).toBeTruthy()

    // 3. Unloading proj-1 prunes all project-scoped sessions & tabs, keeping offline localFile diff
    const unloadedWs = makeWorkspace({
      projects: [{ ...withoutPkg2.projects[0]!, state: 'unloaded', packages: [] }]
    })
    pushWorkspace(unloadedWs)
    expect(docs.get(pkg1.id)).toBeUndefined()
    expect(docs.get(script!.id)).toBeUndefined()
    expect(docs.get(params.id)).toBeUndefined()
    expect(docs.get(matrix.id)).toBeUndefined()
    expect(docs.get(projDiff.id)).toBeUndefined()
    expect(docs.scripts.size).toBe(0)
    expect(docs.projectParams.has('proj-1')).toBe(false)
    expect(docs.envMatrix.has('proj-1')).toBe(false)
    expect(docs.get(localDiff.id)).toBeTruthy()
    expect(docs.semanticDiff.has('local-diff')).toBe(true)

    // 4. Clearing workspace to 'none' still preserves offline localFile diff
    pushWorkspace({
      kind: 'none',
      name: '',
      displayLocation: '',
      trusted: false,
      vaultAvailable: false,
      hostState: { supported: false, status: 'stopped' },
      projects: []
    })
    expect(docs.get(localDiff.id)).toBeTruthy()
    expect(docs.semanticDiff.has('local-diff')).toBe(true)

    // 5. Solution A -> Solution B switch disposes everything including semanticDiff
    pushWorkspace(makeWorkspace({ solutionId: 'sol-A', name: 'A.sln' }))
    docs.openSemanticDiff({ id: 'diff-a', initialMode: 'localFile' })
    pushWorkspace(makeWorkspace({ solutionId: 'sol-B', name: 'B.sln' }))
    expect(docs.getSnapshot().documents).toHaveLength(0)
    expect(docs.semanticDiff.listIds()).toHaveLength(0)

    // 6. ssisStudio.deactivate() disposes all 6 stores cleanly
    docs.openPackage({ id: 'pkg-1', name: 'Main.dtsx', projectId: 'proj-1', solutionId: 'sol-B' })
    docs.openProjectParams('proj-1', 'SalesEtl', 'sol-B')
    expect(docs.packages.has('pkg-1')).toBe(true)
    expect(docs.projectParams.has('proj-1')).toBe(true)
    await studio.deactivate()
    expect(docs.packages.has('pkg-1')).toBe(false)
    expect(docs.projectParams.has('proj-1')).toBe(false)
    expect(docs.getSnapshot().documents).toHaveLength(0)
  })

  it('keeps busy=true across overlapping openScript calls and closes orphaned Roslyn sessions on mid-flight deactivate/unload/switch (#2)', async () => {
    const { studio, docs, apiMock, models, pushWorkspace } = createHarness()

    const pending = new Map<string, (val: { ok: true; value: SsisScriptEditorSession }) => void>()
    apiMock.openScript.mockImplementation((input: { projectId: string; sourcePath: string; scriptName?: string }) =>
      new Promise(res => { pending.set(input.sourcePath, res) })
    )

    // 1. Overlapping openScript calls keep busy=true until BOTH finish
    const p1 = docs.openScript({ projectId: 'proj-1', sourcePath: 'Scripts/One', scriptName: 'One' })
    const p2 = docs.openScript({ projectId: 'proj-1', sourcePath: 'Scripts/Two', scriptName: 'Two' })
    expect(docs.getSnapshot().busy).toBe(true)

    pending.get('Scripts/One')!({ ok: true, value: makeScriptSession('proj-1', 'Scripts/One', 'roslyn-1', 'One') })
    await p1
    expect(docs.getSnapshot().busy).toBe(true)

    pending.get('Scripts/Two')!({ ok: true, value: makeScriptSession('proj-1', 'Scripts/Two', 'roslyn-2', 'Two') })
    await p2
    expect(docs.getSnapshot().busy).toBe(false)
    expect(docs.getSnapshot().documents).toHaveLength(2)

    // 2. deactivate() while openScript is in flight closes the orphaned Roslyn session and creates zero ghost tabs
    const pDeact = docs.openScript({ projectId: 'proj-1', sourcePath: 'Scripts/Deact', scriptName: 'Deact' })
    await studio.deactivate()
    pending.get('Scripts/Deact')!({ ok: true, value: makeScriptSession('proj-1', 'Scripts/Deact', 'roslyn-orphan-deact', 'Deact') })
    expect(await pDeact).toBeUndefined()
    expect(apiMock.closeScriptSession).toHaveBeenCalledWith({ sessionId: 'roslyn-orphan-deact' })
    expect(docs.getSnapshot().documents).toHaveLength(0)
    expect(docs.scripts.size).toBe(0)
    expect(models.size).toBe(0)

    // 3. Project unload while openScript is in flight closes the orphaned Roslyn session
    pushWorkspace(makeWorkspace())
    const pUnload = docs.openScript({ projectId: 'proj-1', sourcePath: 'Scripts/Unload', scriptName: 'Unload' })
    pushWorkspace(makeWorkspace({
      projects: [{ ...makeWorkspace().projects[0]!, state: 'unloaded', packages: [] }]
    }))
    pending.get('Scripts/Unload')!({ ok: true, value: makeScriptSession('proj-1', 'Scripts/Unload', 'roslyn-orphan-unload', 'Unload') })
    expect(await pUnload).toBeUndefined()
    expect(apiMock.closeScriptSession).toHaveBeenCalledWith({ sessionId: 'roslyn-orphan-unload' })
    expect(docs.getSnapshot().documents).toHaveLength(0)
    expect(docs.scripts.size).toBe(0)
  })

  it('rekeyScriptDocument updates tab id, scriptKey, activeId, dirty tracking, save, and close disposal on detach (#5)', async () => {
    const { docs, apiMock, models } = createHarness()

    const orig = await docs.openScript({ projectId: 'proj-1', sourcePath: 'shared-scripts/SharedCalc', scriptName: 'SharedCalc' })
    expect(orig).toBeTruthy()
    docs.setPinned(orig!.id, true)
    const oldKey = orig!.scriptKey!

    const detachedSession = makeScriptSession('proj-1', 'scripts/Main/SharedCalc', 'roslyn-detached', 'SharedCalc')
    const rekeyed = docs.rekeyScriptDocument(oldKey, detachedSession)
    const newId = ssisScriptDocId('proj-1', 'scripts/Main/SharedCalc')
    const newKey = scriptSessionKey('proj-1', 'scripts/Main/SharedCalc')

    expect(rekeyed?.id).toBe(newId)
    expect(rekeyed?.scriptKey).toBe(newKey)
    expect(rekeyed?.pinned).toBe(true)
    expect(docs.active?.id).toBe(newId)
    expect(docs.get(orig!.id)).toBeUndefined()
    expect(docs.scripts.has(oldKey)).toBe(false)
    expect(docs.scripts.has(newKey)).toBe(true)

    // Edit detached model -> isDirty(), save(), and close() all target the detached copy cleanly
    const fKey = scriptFileKey('proj-1', 'ScriptMain.cs')
    const detachedModel = docs.scripts.get(newKey)!.models.get(fKey)!
    detachedModel.setValue('class ScriptMain { /* detached edit */ }')
    expect(docs.isDirty(newId)).toBe(true)
    expect(await docs.save(newId)).toBe(true)
    expect(apiMock.saveScriptFile).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'roslyn-detached' }))
    expect(docs.isDirty(newId)).toBe(false)

    expect(await docs.close(newId)).toBe(true)
    expect(detachedModel.isDisposed()).toBe(true)
    expect(models.size).toBe(0)
    expect(apiMock.closeScriptSession).toHaveBeenCalledWith({ sessionId: 'roslyn-detached' })
  })
})
