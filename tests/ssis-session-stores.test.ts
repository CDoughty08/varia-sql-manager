// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { actionPromptBox, actionPromptRequestSchema } from '../src/shared/actions/prompts'
import type { SsisStudioApi, VariaApi } from '../src/shared/contracts'
import type { SsisEnvMatrixLoadView } from '../src/shared/ssis-studio/env-matrix'
import type { SsisPackageGraphDto, SsisSavePackageGraphResult, SsisSavePackageLayoutResult } from '../src/shared/ssis-studio/graph'
import type { SsisScriptEditorSession } from '../src/shared/ssis-studio/script-lang'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import { SsisScriptEditorHost, maxScriptSessions } from '../src/main/ssis-studio/script-lang-ipc'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { packageLinks } from './fixtures/package-links'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { createSsisSessionStores } from '../src/renderer/src/ssis-studio/ssis-document-types'
import { PackageDesignerSessionStore } from '../src/renderer/src/ssis-studio/canvas/PackageDesignerSessionStore'
import { ControlFlowHistory, addExecutableFromToolbox } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { DataFlowHistory, addDataFlowComponentFromToolbox, buildDataFlowScene } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import {
  ScriptSessionStore,
  scriptFileKey,
  scriptSessionKey,
  type ScriptStoreApi
} from '../src/renderer/src/ssis-studio/scripts/ScriptSessionStore'
import ScriptEditorTab from '../src/renderer/src/ssis-studio/ScriptEditorTab'
import { ProjectParamsSessionStore } from '../src/renderer/src/ssis-studio/params/ProjectParamsSessionStore'
import ProjectParamsTab from '../src/renderer/src/ssis-studio/ProjectParamsTab'
import { EnvMatrixSessionStore } from '../src/renderer/src/ssis-studio/env-matrix/EnvMatrixSessionStore'
import EnvMatrixTab from '../src/renderer/src/ssis-studio/EnvMatrixTab'
import { SemanticDiffSessionStore } from '../src/renderer/src/ssis-studio/diff/SemanticDiffSessionStore'
import SemanticDiffView from '../src/renderer/src/ssis-studio/SemanticDiffView'
import { VariablesSessionStore } from '../src/renderer/src/ssis-studio/variables/VariablesSessionStore'
import VariablesDock from '../src/renderer/src/ssis-studio/VariablesDock'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function mountReact(element: ReturnType<typeof createElement>): { host: HTMLDivElement; root: Root; unmount: () => void } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  let unmounted = false
  act(() => { root.render(element) })
  const unmount = () => {
    if (unmounted) return
    unmounted = true
    act(() => { root.unmount() })
    host.remove()
  }
  cleanups.push(unmount)
  return { host, root, unmount }
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

function createFakeMonaco() {
  interface FakeModel {
    uri: { toString(): string }
    getValue(): string
    setValue(v: string): void
    pushUndoEdit(nextText: string): void
    undo(): void
    redo(): void
    getVersionId(): number
    isDisposed(): boolean
    dispose(): void
    onDidChangeContent(cb: () => void): { dispose(): void }
    getWordUntilPosition(): { startColumn: number; endColumn: number }
    updateOptions(opts: unknown): void
  }
  const models = new Map<string, FakeModel>()
  const markers = new Map<string, unknown[]>()
  const editors: {
    activeModel: FakeModel | null
    viewState: unknown
    focused: boolean
    container: HTMLElement
    disposed: boolean
  }[] = []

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
        const undoStack: string[] = []
        const redoStack: string[] = []
        let versionId = 1
        let disposed = false
        const listeners: (() => void)[] = []
        const fire = () => { versionId += 1; listeners.forEach(fn => fn()) }
        const model: FakeModel = {
          uri,
          getValue: () => text,
          setValue: (v: string) => {
            undoStack.push(text)
            redoStack.length = 0
            text = v
            fire()
          },
          pushUndoEdit: (nextText: string) => {
            undoStack.push(text)
            redoStack.length = 0
            text = nextText
            fire()
          },
          undo: () => {
            const prev = undoStack.pop()
            if (prev === undefined) return
            redoStack.push(text)
            text = prev
            fire()
          },
          redo: () => {
            const next = redoStack.pop()
            if (next === undefined) return
            undoStack.push(text)
            text = next
            fire()
          },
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
          updateOptions: () => {}
        }
        models.set(uri.toString(), model)
        return model
      },
      setModelMarkers: (model: { uri: { toString(): string } }, _owner: string, list: unknown[]) => {
        markers.set(model.uri.toString(), list)
      },
      create: (container: HTMLElement, options: { model?: FakeModel }) => {
        const state = {
          activeModel: options.model ?? null,
          viewState: { cursorState: [{ position: { lineNumber: 1, column: 1 } }] } as unknown,
          focused: false,
          container,
          disposed: false
        }
        editors.push(state)
        return {
          getModel: () => state.activeModel,
          setModel: (m: FakeModel | null) => { state.activeModel = m },
          saveViewState: () => state.viewState,
          restoreViewState: (vs: unknown) => { state.viewState = vs },
          getContainerDomNode: () => state.container,
          hasTextFocus: () => !state.disposed && state.focused,
          updateOptions: () => {},
          getPosition: () => ({ lineNumber: 1, column: 1 }),
          setPosition: () => {},
          revealPositionInCenter: () => {},
          focus: () => { state.focused = true },
          onDidChangeCursorPosition: () => ({ dispose: () => {} }),
          addAction: () => ({ dispose: () => {} }),
          dispose: () => { state.disposed = true }
        }
      }
    },
    languages: {
      registerCompletionItemProvider: () => ({ dispose: () => {} }),
      registerHoverProvider: () => ({ dispose: () => {} })
    }
  }

  return { monaco, models, markers, editors }
}

function makeScriptSession(overrides: Partial<SsisScriptEditorSession> = {}): SsisScriptEditorSession {
  const projectId = overrides.projectId ?? 'proj-1'
  const sourcePath = overrides.sourcePath ?? 'Scripts/ScriptA'
  return {
    sessionId: overrides.sessionId ?? 'sess-a-1',
    projectId,
    sourcePath,
    scriptName: overrides.scriptName ?? 'ScriptA',
    packageName: overrides.packageName ?? 'Main.dtsx',
    packageId: overrides.packageId ?? 'pkg-1',
    kind: overrides.kind ?? 'scriptTask',
    tier: overrides.tier ?? 'tierA',
    trusted: overrides.trusted ?? true,
    isLinked: overrides.isLinked ?? false,
    targetFramework: overrides.targetFramework ?? 'net48',
    targetServerVersion: overrides.targetServerVersion ?? 'SQLServer2022',
    files: overrides.files ?? [
      {
        projectId,
        projectName: 'SalesEtl',
        relativePath: 'ScriptMain.cs',
        displayPath: 'ScriptMain.cs',
        language: 'csharp',
        content: 'class ScriptMain { void Main() {} }',
        readOnly: false,
        isSharedLibrary: false
      }
    ],
    sharedLibraries: overrides.sharedLibraries ?? [],
    referenceCount: overrides.referenceCount ?? 3,
    referenceNames: overrides.referenceNames ?? ['System'],
    version: overrides.version ?? 1
  }
}

function createScriptApiMock(overrides: Partial<ScriptStoreApi> = {}): ScriptStoreApi {
  return {
    updateScriptDocument: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-a', version: 2, fileCount: 1 } })),
    saveScriptFile: vi.fn(async () => ({ ok: true as const, value: { saved: true as const, version: 2 } })),
    scriptDiagnostics: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-a', version: 1, items: [], truncated: false } })),
    scriptComplete: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-a', version: 1, items: [], isIncomplete: false } })),
    scriptHover: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-a', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
    scriptDefinition: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-a', version: 1, found: false, startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } })),
    buildScriptTierA: vi.fn(async () => ({ ok: true as const, value: { ok: true, buildId: 'b1', durationMs: 5, stdout: '', stderr: '', outputTruncated: false, diagnostics: [], warnings: [] } })),
    buildScriptTierB: vi.fn(async () => ({ ok: true as const, value: { ok: true, buildId: 'b2', durationMs: 10, stdout: '', stderr: '', outputTruncated: false, diagnostics: [], warnings: [] } })),
    setScriptTier: vi.fn(async () => ({ ok: true as const, value: makeScriptSession({ sessionId: 'sess-a-tierb', tier: 'tierB' }) })),
    closeScriptSession: vi.fn(async () => ({ ok: true as const, value: { sessionId: 'sess-a', closed: true } })),
    scanScriptContract: vi.fn(async () => ({ ok: true as const, value: { sourcePath: 'Scripts/ScriptA', variables: [], connectionManagers: [], parameters: [], hasDtsUsage: false, parseWarnings: [], readOnlyVariables: [], readWriteVariables: [] } })),
    updateScriptBindings: vi.fn(async () => ({ ok: true as const, value: { updated: true, readOnlyVariables: [], readWriteVariables: [] } })),
    detachSharedScript: vi.fn(async () => ({ ok: true as const, value: { newSourcePath: 'Scripts/LocalCopy', previousSourcePath: 'Scripts/ScriptA', newVstaProjectName: 'ST_Local', copiedFiles: ['ScriptMain.cs'] } })),
    ...overrides
  } as unknown as ScriptStoreApi
}

function createStudio(confirmAnswer: 'save' | 'discard' | 'cancel' = 'save'): SsisStudioService {
  return new SsisStudioService({
    platform: 'win32',
    confirmClose: vi.fn(async () => ({ ok: true as const, value: confirmAnswer })),
    ssisStudio: {
      onWorkspaceChanged: vi.fn(() => () => {}),
      onRecentChanged: vi.fn(() => () => {})
    }
  } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
}

describe('PR 3 — Durable SSIS Session Stores', () => {
  describe('PackageDesignerSessionStore (Control Flow + Data Flow)', () => {
    it('survives unmount/remount with CF & DF edits, undo/redo stacks, cameras, and dirty save callbacks', async () => {
      const studio = createStudio()
      const saveOrder: string[] = []
      const savePackageGraph = vi.fn(async (): Promise<SsisSavePackageGraphResult> => {
        saveOrder.push('cf')
        return { saved: true, layoutSaved: true, executableCount: 1 }
      })
      const savePackageLayout = vi.fn(async (): Promise<SsisSavePackageLayoutResult> => ({
        saved: true
      }))
      const saveDataFlow = vi.fn(async (): Promise<import('../src/shared/ssis-studio/dataflow').SsisSaveDataFlowResult> => {
        saveOrder.push('df')
        return {
          saved: true,
          layoutSaved: true,
          componentCount: 0,
          dataFlow: {
            packageId: 'pkg-1',
            packageName: 'Main',
            protectionLevel: 'DontSaveSensitive',
            taskId: 'df-task-1',
            taskName: 'Load Customers',
            taskRefId: 'Package\\Load Customers',
            components: [],
            paths: [],
            hasCycles: false,
            cycleComponentIds: [],
            taskLayout: { nodes: {}, annotations: [] },
            layout: { schemaVersion: 1, packageName: 'Main', seededFromDesignTime: false, controlFlow: { nodes: {}, annotations: [] }, dataFlows: {}, eventHandlers: {} },
            tracesByLineageId: {},
            diagnostics: []
          }
        }
      })
      const detachActiveDataViewers = vi.fn()
      const scrubDataViewers = vi.fn()

      const store = new PackageDesignerSessionStore({
        savePackageGraph,
        savePackageLayout,
        saveDataFlow,
        registerDirtyDocument: (doc, onSave) => studio.registerDirtyDocument(doc, onSave),
        markDocumentClean: id => studio.markDocumentClean(id),
        isLinking: id => studio.packageLinks.isLocked(id),
        afterLink: (id, write) => studio.packageLinks.after(id, write),
        detachActiveDataViewers,
        scrubDataViewers
      })
      cleanups.push(() => { store.dispose(); studio.dispose() })

      const initialGraph: SsisPackageGraphDto = {
        packageId: 'pkg-1',
        packageName: 'Main',
        relativePath: 'Main.dtsx',
        dtsId: '{PKG-1}',
        refId: 'Package',
        protectionLevel: 'DontSaveSensitive',
        packageProperties: {
          objectName: 'Main',
          dtsId: '{PKG-1}',
          protectionLevel: 'DontSaveSensitive',
          delayValidation: false,
          disableEventHandlers: false,
          propertyExpressions: []
        },
        executables: [],
        precedenceConstraints: [],
        eventHandlers: [],
        layout: {
          schemaVersion: 1,
          packageName: 'Main',
          seededFromDesignTime: false,
          controlFlow: { nodes: {}, annotations: [] },
          dataFlows: {},
          eventHandlers: {}
        }
      }

      const session = store.ensure('pkg-1', 'Main.dtsx', 'proj-1')
      session.loaded = true
      session.graphMeta = {
        packageName: initialGraph.packageName,
        relativePath: initialGraph.relativePath,
        dtsId: initialGraph.dtsId,
        refId: initialGraph.refId,
        protectionLevel: initialGraph.protectionLevel,
        packageProperties: initialGraph.packageProperties
      }
      session.authoritativeLayout = initialGraph.layout
      session.history = new ControlFlowHistory({
        executables: initialGraph.executables,
        precedenceConstraints: initialGraph.precedenceConstraints,
        eventHandlers: initialGraph.eventHandlers,
        layout: initialGraph.layout
      })

      // Push a Control Flow logical edit and record camera
      const cfEdited = addExecutableFromToolbox(
        {
          executables: session.history.current.executables,
          precedenceConstraints: session.history.current.precedenceConstraints,
          layout: session.history.current.layout.controlFlow
        },
        'DataFlow',
        { x: 120, y: 80 },
        null,
        'Package'
      )
      session.history.pushLogical({
        ...session.history.current,
        executables: cfEdited.state.executables,
        precedenceConstraints: cfEdited.state.precedenceConstraints,
        layout: { ...session.history.current.layout, controlFlow: cfEdited.state.layout }
      })
      session.cameras.set('Package', { x: -45, y: 120, scale: 1.35 })
      session.subTab = 'dataFlow'
      session.activeDataFlowId = 'df-task-1'
      store.syncControlFlowDirty('pkg-1')

      // Push a Data Flow logical edit with unsavedNewTask=true and DF camera
      const dfHist = new DataFlowHistory({
        components: [],
        paths: [],
        layout: { nodes: {}, annotations: [] },
        tracesByLineageId: {},
        diagnostics: []
      })
      const dfEdited = addDataFlowComponentFromToolbox(dfHist.current, 'OleDbSource', { x: 40, y: 60 }, 'Package\\Load Customers')
      dfHist.pushLogical(dfEdited.state)
      session.dataFlows.set('df-task-1', {
        history: dfHist,
        taskMeta: { taskId: 'df-task-1', taskName: 'Load Customers', taskRefId: 'Package\\Load Customers' },
        tracesByLineageId: {},
        diagnostics: [],
        selectedComponents: new Set([dfEdited.created.id]),
        selectedPaths: new Set(),
        activeLineageId: null,
        propagationPlan: null,
        propagationPrevCols: [],
        camera: { x: 88, y: -32, scale: 0.9 },
        unsavedNewTask: true
      })
      store.syncDataFlowDirty('pkg-1')

      // Simulate React unmount (store is NOT disposed on unmount!)
      const remounted = store.get('pkg-1')!
      expect(remounted.subTab).toBe('dataFlow')
      expect(remounted.history?.canUndo).toBe(true)
      expect(remounted.history?.current.executables).toHaveLength(1)
      expect(remounted.cameras.get('Package')).toEqual({ x: -45, y: 120, scale: 1.35 })
      expect(remounted.dataFlows.get('df-task-1')?.history.canUndo).toBe(true)
      expect(remounted.dataFlows.get('df-task-1')?.history.current.components).toHaveLength(1)
      expect(remounted.dataFlows.get('df-task-1')?.camera).toEqual({ x: 88, y: -32, scale: 0.9 })

      // Verify dirty documents remain registered and saveAllDirty saves CF before DF while unmounted
      expect(studio.getSnapshot().dirtyDocuments.map(d => d.id).sort()).toEqual(['df:pkg-1:df-task-1', 'pkg:pkg-1'])
      const savedAll = await studio.saveAllDirty()
      expect(savedAll).toBe(true)
      expect(saveOrder[0]).toBe('cf')
      expect(saveOrder).toContain('df')
      expect(studio.getSnapshot().dirtyDocuments).toHaveLength(0)

      // Explicit disposePackage cleans up everything and scrubs Data Viewers
      store.disposePackage('pkg-1')
      expect(store.has('pkg-1')).toBe(false)
      expect(detachActiveDataViewers).toHaveBeenCalledWith('pkg-1')
      expect(scrubDataViewers).toHaveBeenCalledWith('pkg-1')
    })

    it('writes no layout while a shared script is linked, and all of it once the link has ended', async () => {
      const links = packageLinks(), locked: boolean[] = [], taskRef = 'Package\\Load'
      const savePackageLayout = vi.fn(async (_input: import('../src/shared/ssis-studio/graph').SsisSavePackageLayoutInput): Promise<SsisSavePackageLayoutResult> => { locked.push(links.isLocked('pkg')); return { saved: true } })
      const layout = { schemaVersion: 1, packageName: 'Load', seededFromDesignTime: false, controlFlow: { nodes: {}, annotations: [] }, dataFlows: {}, eventHandlers: {} }
      const saveDataFlow = vi.fn(async (input: import('../src/shared/ssis-studio/dataflow').SsisSaveDataFlowInput) => ({
        saved: true, layoutSaved: true, componentCount: 2, dataFlow: {
          packageId: 'pkg', packageName: 'Load', protectionLevel: 'DontSaveSensitive', taskId: 'load', taskName: 'Load', taskRefId: taskRef, paths: [], hasCycles: false, cycleComponentIds: [], taskLayout: input.taskLayout!, layout,
          tracesByLineageId: {}, diagnostics: [],
          components: history.current.components.map((comp, index) => index === 0 ? comp : { ...comp, columns: ['A', 'B', 'C', 'D'].map(name => ({
            lineageId: name, name, formattedType: 'i4', componentId: comp.id, componentName: comp.name, originComponentId: comp.id, originComponentName: comp.name, isErrorColumn: false, isRenamed: false, hasBrokenLineage: false
          })) })
        }
      }) as unknown as import('../src/shared/ssis-studio/dataflow').SsisSaveDataFlowResult)
      const store = new PackageDesignerSessionStore({
        savePackageGraph: vi.fn(), savePackageLayout, saveDataFlow, registerDirtyDocument: () => ({ dispose() {} }), markDocumentClean() {},
        isLinking: id => links.isLocked(id), afterLink: (id, write) => links.after(id, write)
      })
      cleanups.push(() => { store.dispose() })
      const session = store.ensure('pkg', 'Load.dtsx')
      session.loaded = true
      session.authoritativeLayout = layout
      const below = addDataFlowComponentFromToolbox({ components: [], paths: [], layout: { nodes: {}, annotations: [] } }, 'Sort', { x: 400, y: 200 }, taskRef)
      const history = new DataFlowHistory(below.state)
      const grows = addDataFlowComponentFromToolbox(below.state, 'Sort', { x: 400, y: 100 }, taskRef)
      history.pushLogical(grows.state)
      session.dataFlows.set('load', {
        history, taskMeta: { taskId: 'load', taskName: 'Load', taskRefId: taskRef }, tracesByLineageId: {}, diagnostics: [], selectedComponents: new Set(), selectedPaths: new Set(), activeLineageId: null, propagationPlan: null,
        propagationPrevCols: [], unsavedNewTask: false
      })
      const settled = () => history.current.layout.nodes[grows.created.refId]
      const first = settled()

      // The save is a step of the link itself, so waiting for the link in it would never end.
      await links.run('pkg', async () => {
        expect(await store.saveDataFlowTask('pkg', 'load')).toBe(true)
        expect(settled()).not.toEqual(first)
        store.scheduleControlFlowLayoutSave('pkg', { ...layout, controlFlow: { nodes: { 'Package\\Load': { x: 5, y: 5, width: 228, height: 64 } }, annotations: [] } }, { delayMs: 0 })
        await new Promise(resolve => setTimeout(resolve, 5))
        expect(savePackageLayout).not.toHaveBeenCalled()
      })
      await links.whenFree('pkg')
      await vi.waitFor(() => expect(savePackageLayout).toHaveBeenCalledTimes(2))
      expect(locked).toEqual([false, false])
      const last = savePackageLayout.mock.lastCall![0].layout
      expect(last.dataFlows[taskRef]!.nodes[grows.created.refId]).toEqual(settled())
      expect(last.controlFlow.nodes['Package\\Load']).toMatchObject({ x: 5, y: 5 })
      expect(session.dfLayoutUnwritten).toBe(false)

      // A move of the user waits in the same way.
      const dragged = { ...history.current.layout, nodes: { ...history.current.layout.nodes, [grows.created.refId]: { x: 900, y: 40, width: 246, height: 56 } } }
      await links.run('pkg', async () => {
        store.scheduleDataFlowLayoutSave('pkg', taskRef, dragged, { taskId: 'load', delayMs: 0 })
        await vi.waitFor(() => expect(session.dfPendingLayoutTimer).toBeNull())
        await new Promise(resolve => setTimeout(resolve))
        expect(savePackageLayout).toHaveBeenCalledTimes(2)
      })
      await vi.waitFor(() => expect(savePackageLayout).toHaveBeenCalledTimes(3))
      expect(locked).toEqual([false, false, false])
      expect(savePackageLayout.mock.lastCall![0].layout.dataFlows[taskRef]).toEqual(dragged)

      // Nobody waits for the write that comes after the link, so it says itself that it failed.
      savePackageLayout.mockRejectedValueOnce(new Error('disk full'))
      const notified = vi.fn()
      store.subscribe('pkg', notified)
      await links.run('pkg', async () => { expect(await store.saveSettledDataFlowLayout('pkg', 'load', taskRef, dragged)).toBe('') })
      expect(session.dfSaveError).toBe('')
      await vi.waitFor(() => expect(session.dfSaveError).toBe('disk full'))
      expect(notified).toHaveBeenCalled()
      expect(session.dfLayoutUnwritten).toBe(true)
    })

    it('waits for the studio\'s own link lock in the stores that the app makes', async () => {
      const studio = createStudio(), written: boolean[] = [], layout = { nodes: { 'Package\\Load\\Sort': { x: 5, y: 5, width: 246, height: 56 } }, annotations: [] }
      const savePackageLayout = vi.spyOn(studio, 'savePackageLayout').mockImplementation(async () => { written.push(studio.packageLinks.isLocked('pkg')); return { saved: true } })
      const { packages } = createSsisSessionStores({ ssisStudio: studio, monaco: {} as never }, () => true)
      cleanups.push(() => { packages.dispose(); studio.dispose() })
      packages.ensure('pkg', 'Load.dtsx')
      await studio.packageLinks.run('pkg', async () => {
        // As a step of the link does: the answer comes at once, and the write waits.
        expect(await packages.saveSettledDataFlowLayout('pkg', 'load', 'Package\\Load', layout)).toBe('')
        await new Promise(resolve => setTimeout(resolve))
        expect(savePackageLayout).not.toHaveBeenCalled()
      })
      await vi.waitFor(() => expect(savePackageLayout).toHaveBeenCalledTimes(1))
      expect(written).toEqual([false])
      expect(savePackageLayout.mock.lastCall![0].layout.dataFlows['Package\\Load']).toEqual(layout)
    })

    it('UI-018: keeps neighbour positions stable and persists adjusted layout when canonical save grows a component (Save Data Flow and package Save)', async () => {
      const studio = createStudio()
      const taskRef = 'Package\\LoadSales'
      const savePackageLayout = vi.fn(async (_input: import('../src/shared/ssis-studio/graph').SsisSavePackageLayoutInput): Promise<SsisSavePackageLayoutResult> => ({ saved: true }))
      let canonicalComponents: readonly import('../src/shared/ssis-studio/dataflow').SsisDataFlowComponentDto[] = []
      const task2Ref = 'Package\\LoadSummary'
      let task2Components: readonly import('../src/shared/ssis-studio/dataflow').SsisDataFlowComponentDto[] = []
      const saveDataFlow = vi.fn(async (input: import('../src/shared/ssis-studio/dataflow').SsisSaveDataFlowInput): Promise<import('../src/shared/ssis-studio/dataflow').SsisSaveDataFlowResult> => {
        const isTask2 = input.taskId === 'df-load-summary'
        const resolvedRef = isTask2 ? task2Ref : taskRef
        const resolvedComps = isTask2 ? task2Components : canonicalComponents
        return {
          saved: true,
          layoutSaved: true,
          componentCount: resolvedComps.length,
          dataFlow: {
            packageId: input.packageId,
            packageName: 'LoadSales',
            protectionLevel: 'DontSaveSensitive',
            taskId: input.taskId,
            taskName: isTask2 ? 'LoadSummary' : 'LoadSales',
            taskRefId: resolvedRef,
            components: resolvedComps,
            paths: [],
            hasCycles: false,
            cycleComponentIds: [],
            taskLayout: input.taskLayout ?? { nodes: {}, annotations: [] },
            layout: {
              schemaVersion: 1,
              packageName: 'LoadSales',
              seededFromDesignTime: false,
              controlFlow: { nodes: {}, annotations: [] },
              dataFlows: { [resolvedRef]: input.taskLayout ?? { nodes: {}, annotations: [] } },
              eventHandlers: {}
            },
            tracesByLineageId: {},
            diagnostics: []
          }
        }
      })

      const store = new PackageDesignerSessionStore({
        savePackageGraph: vi.fn(async () => ({ saved: true, layoutSaved: true, executableCount: 1 })),
        savePackageLayout,
        saveDataFlow,
        registerDirtyDocument: (doc, onSave) => studio.registerDirtyDocument(doc, onSave),
        markDocumentClean: id => studio.markDocumentClean(id),
        isLinking: id => studio.packageLinks.isLocked(id),
        afterLink: (id, write) => studio.packageLinks.after(id, write),
        detachActiveDataViewers: vi.fn(),
        scrubDataViewers: vi.fn()
      })
      cleanups.push(() => { store.dispose(); studio.dispose() })

      const session = store.ensure('pkg-sales', 'LoadSales.dtsx', 'proj-1')
      session.loaded = true
      session.authoritativeLayout = {
        schemaVersion: 1,
        packageName: 'LoadSales',
        seededFromDesignTime: false,
        controlFlow: { nodes: {}, annotations: [] },
        dataFlows: {},
        eventHandlers: {}
      }

      // Place Dst FactSales at (400, 200) and Script Source (56 px tall, no error output yet) at (400, 100) right above it.
      const base = addDataFlowComponentFromToolbox({ components: [], paths: [], layout: { nodes: {}, annotations: [] } }, 'OleDbDestination', { x: 400, y: 200 }, taskRef)
      const dfHist = new DataFlowHistory(base.state)
      const added = addDataFlowComponentFromToolbox(dfHist.current, 'ScriptComponent', { x: 400, y: 100 }, taskRef, {
        scriptRole: 'Source',
        nameOverride: 'Script Source'
      })
      dfHist.pushLogical(added.state)

      // Backend save adds ErrorCode & ErrorColumn to Script Source (+30 px height), which would otherwise push Dst FactSales down.
      canonicalComponents = dfHist.current.components.map(c => c.id === added.created.id
        ? {
            ...c,
            columns: [
              {
                lineageId: `${c.refId}.Outputs[Err].Columns[ErrorCode]`, name: 'ErrorCode', dataType: 'i4', formattedType: 'i4',
                componentId: c.id, componentName: c.name, originComponentId: c.id, originComponentName: c.name,
                isErrorColumn: true, isRenamed: false, hasBrokenLineage: false
              },
              {
                lineageId: `${c.refId}.Outputs[Err].Columns[ErrorColumn]`, name: 'ErrorColumn', dataType: 'i4', formattedType: 'i4',
                componentId: c.id, componentName: c.name, originComponentId: c.id, originComponentName: c.name,
                isErrorColumn: true, isRenamed: false, hasBrokenLineage: false
              }
            ]
          }
        : c)

      session.dataFlows.set('df-load-sales', {
        history: dfHist,
        taskMeta: { taskId: 'df-load-sales', taskName: 'LoadSales', taskRefId: taskRef },
        tracesByLineageId: {},
        diagnostics: [],
        selectedComponents: new Set([added.created.id]),
        selectedPaths: new Set(),
        activeLineageId: null,
        propagationPlan: null,
        propagationPrevCols: [],
        camera: { x: 0, y: 0, scale: 0.58 },
        unsavedNewTask: false
      })
      // Add a second dirty Data Flow task (active) to verify saving Task 1 persists its settled layout
      // immediately and is not cancelled when Task 2 saves or when the package tab closes immediately afterward.
      const task2Hist = new DataFlowHistory({ components: [], paths: [], layout: { nodes: {}, annotations: [] } })
      const task2Added = addDataFlowComponentFromToolbox(task2Hist.current, 'Sort', { x: 80, y: 80 }, task2Ref)
      task2Hist.pushLogical(task2Added.state)
      task2Components = task2Hist.current.components
      session.activeDataFlowId = 'df-load-summary'
      session.dataFlows.set('df-load-summary', {
        history: task2Hist,
        taskMeta: { taskId: 'df-load-summary', taskName: 'LoadSummary', taskRefId: task2Ref },
        tracesByLineageId: {},
        diagnostics: [],
        selectedComponents: new Set([task2Added.created.id]),
        selectedPaths: new Set(),
        activeLineageId: null,
        propagationPlan: null,
        propagationPrevCols: [],
        camera: { x: 0, y: 0, scale: 1 },
        unsavedNewTask: false
      })
      store.syncDataFlowDirty('pkg-sales')

      // Flush via package Save path (flushAllDirtyDataFlows -> saveDataFlowTask -> replaceCanonicalModelInPlace)
      const ok = await store.flushAllDirtyDataFlows('pkg-sales')
      expect(ok).toBe(true)
      expect(dfHist.isLogicalDirty).toBe(false)

      const afterScene = buildDataFlowScene(dfHist.current.components, dfHist.current.paths, dfHist.current.layout)
      const dstAfter = afterScene.componentById.get(base.created.id)!
      const srcAfter = afterScene.componentById.get(added.created.id)!
      expect([dstAfter.x, dstAfter.y]).toEqual([400, 200])
      expect(srcAfter.height).toBe(86)
      expect(srcAfter.y).toBe(200 - 44 - 86)

      // Settled layout was persisted BEFORE flushAllDirtyDataFlows resolved (no timer flush needed) and survives immediate close!
      expect(savePackageLayout).toHaveBeenCalledTimes(1)
      const persistedTaskLayout = savePackageLayout.mock.calls[0]?.[0]?.layout.dataFlows[taskRef]
      // The place only: the height its columns give it is not kept.
      expect(persistedTaskLayout?.nodes[added.created.refId]).toMatchObject({ x: srcAfter.x, y: srcAfter.y, height: 56 })

      // A layout that could not be written is reported, and written by the next save, here that of the other Data Flow.
      const growAgain = (name: string, x: number) => {
        const below = addDataFlowComponentFromToolbox(dfHist.current, 'Sort', { x, y: 200 }, taskRef)
        const more = addDataFlowComponentFromToolbox(below.state, 'ScriptComponent', { x, y: 100 }, taskRef, { scriptRole: 'Source', nameOverride: name })
        dfHist.pushLogical(more.state)
        const columns = canonicalComponents.find(c => c.id === added.created.id)!.columns
        canonicalComponents = dfHist.current.components.map(c => c.id === more.created.id
          ? { ...c, columns: columns.map(col => ({ ...col, lineageId: `${c.refId}.${col.name}`, componentId: c.id, componentName: c.name, originComponentId: c.id, originComponentName: c.name })) }
          : c)
        return more.created.refId
      }
      const editTask2 = (x: number) => {
        task2Hist.pushLogical(addDataFlowComponentFromToolbox(task2Hist.current, 'Sort', { x, y: 80 }, task2Ref).state)
        task2Components = task2Hist.current.components
      }
      const second = growAgain('Script Source 2', 1_000)
      savePackageLayout.mockRejectedValueOnce(new Error('disk full'))
      expect(await store.saveDataFlowTask('pkg-sales', 'df-load-sales')).toBe(true)
      expect(session.dfSaveError).toBe('disk full')
      // The save after it fails for a reason of its own, and the one after that says nothing any more.
      editTask2(480)
      saveDataFlow.mockRejectedValueOnce(new Error('locked'))
      expect(await store.saveDataFlowTask('pkg-sales', 'df-load-summary')).toBe(false)
      expect(session.dfSaveError).toContain('locked')
      expect(await store.saveDataFlowTask('pkg-sales', 'df-load-summary')).toBe(true)
      expect(session.dfSaveError).toBe('')
      expect(savePackageLayout).toHaveBeenCalledTimes(3)
      const retried = savePackageLayout.mock.lastCall![0].layout.dataFlows
      expect(retried[taskRef]).toEqual(dfHist.current.layout)
      expect(retried[taskRef]!.nodes[second]!.height).toBe(56)
      expect(retried[task2Ref]).toEqual(task2Hist.current.layout)
      editTask2(880)
      expect(await store.saveDataFlowTask('pkg-sales', 'df-load-summary')).toBe(true)
      expect(savePackageLayout).toHaveBeenCalledTimes(3)

      // A drag while the layout is written is still to be saved after it.
      growAgain('Script Source 3', 1_600)
      session.activeDataFlowId = 'df-load-sales'
      let written = () => {}
      savePackageLayout.mockImplementationOnce(() => new Promise(resolve => { written = () => resolve({ saved: true }) }))
      const saving = store.saveDataFlowTask('pkg-sales', 'df-load-sales')
      await vi.waitFor(() => expect(savePackageLayout).toHaveBeenCalledTimes(4))
      const dragged = { ...dfHist.current.layout, nodes: { ...dfHist.current.layout.nodes, [second]: { x: 2_000, y: 80, width: 246, height: 86 } } }
      dfHist.pushLayout({ ...dfHist.current, layout: dragged })
      store.scheduleDataFlowLayoutSave('pkg-sales', taskRef, dragged, { taskId: 'df-load-sales' })
      written()
      expect(await saving).toBe(true)
      expect(dfHist.isLayoutDirty).toBe(true)
      await store.flushPendingDataFlowLayout('pkg-sales')
      expect(savePackageLayout.mock.lastCall![0].layout.dataFlows[taskRef]).toEqual(dragged)

      store.disposePackage('pkg-sales')
      expect(savePackageLayout).toHaveBeenCalledTimes(5)
    })
  })

  describe('ScriptSessionStore + ScriptEditorTab + Main SsisScriptEditorHost', () => {
    function scriptPreparation(kind: SsisScriptEditorSession['kind'] = 'scriptTask', executionScriptSources?: SsisStudioApi['executionScriptSources']) {
      const confirmAction = vi.fn<VariaApi['confirmAction']>().mockResolvedValue({ ok: true, value: 'save' })
      const startExecution = vi.fn(), validatePackage = vi.fn()
      const studio = new SsisStudioService({
        platform: 'win32', confirmClose: vi.fn(), confirmAction,
        ssisStudio: {
          startExecution, validatePackage, executionScriptSources,
          onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {}
        } as unknown as SsisStudioApi
      })
      studio.openPackage({ id: 'pkg-1', name: 'Main.dtsx', projectId: 'proj-1' })
      const api = createScriptApiMock()
      const store = new ScriptSessionStore({
        monaco: createFakeMonaco().monaco as unknown as typeof import('monaco-editor/editor/editor.api.js'),
        api,
        registerDirtyDocument: (doc, onSave) => studio.registerDirtyDocument(doc, onSave),
        markDocumentClean: id => studio.markDocumentClean(id)
      })
      cleanups.push(() => { store.dispose(); studio.dispose() })
      const rec = store.ensureSession(makeScriptSession({ kind }))
      const model = rec.models.get(scriptFileKey('proj-1', 'ScriptMain.cs'))!
      const original = model.getValue()
      model.setValue('edited script')
      return { studio, store, confirmAction, startExecution, validatePackage, save: vi.mocked(api.saveScriptFile!), model, original }
    }

    it.each([
      ['scriptTask', 'run', 'Save and Run'],
      ['scriptComponent', 'validate', 'Save and Validate']
    ] as const)('asks before saving a %s for %s and respects Cancel', async (kind, action, label) => {
      const { studio, confirmAction, save } = scriptPreparation(kind)
      confirmAction.mockResolvedValueOnce({ ok: true, value: 'cancel' })
      expect(await studio.confirmScriptSaves('pkg-1', action, () => true)).toBe(false)
      const request = actionPromptRequestSchema.parse(confirmAction.mock.calls[0]![0])
      expect(request).toEqual({ prompt: 'ssisSaveScripts', facts: { action, count: 1, names: ['Scripts/ScriptA/ScriptMain.cs'] } })
      expect(actionPromptBox(request)).toMatchObject({ buttons: [label, 'Cancel'], defaultId: 1, cancelId: 1 })
      expect(save).not.toHaveBeenCalled()
      expect(studio.getSnapshot().dirtyDocuments).toHaveLength(1)
      expect(await studio.confirmScriptSaves('pkg-1', action, () => true)).toBe(true)
      expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: 'edited script' }))
      expect(studio.getSnapshot().dirtyDocuments).toHaveLength(0)
    })

    it('blocks a failed script save, and both dispatches if another edit lands after confirmation', async () => {
      const { studio, save, model, startExecution, validatePackage } = scriptPreparation()
      save.mockResolvedValueOnce({ ok: false, error: 'Access denied' })
      await expect(studio.confirmScriptSaves('pkg-1', 'run', () => true)).rejects.toThrow('Could not save')
      expect(studio.getSnapshot().dirtyDocuments).toHaveLength(1)
      expect(await studio.confirmScriptSaves('pkg-1', 'run', () => true)).toBe(true)
      model.setValue('newer edit')
      await expect(studio.startLocalExecution({ packageId: 'pkg-1', scope: 'subset', selectedExecutableIds: ['selected'] }, 'Main.dtsx')).rejects.toThrow('Script files changed')
      await expect(studio.validatePackage('pkg-1')).rejects.toThrow('Script files changed')
      expect(startExecution).not.toHaveBeenCalled()
      expect(validatePackage).not.toHaveBeenCalled()
    })

    it('does not authorize a newer edit or lose an undo made while the script save is pending', async () => {
      const { studio, confirmAction, save, model, original } = scriptPreparation()
      confirmAction.mockImplementationOnce(async () => {
        model.setValue('newer edit')
        return { ok: true, value: 'save' }
      })
      await expect(studio.confirmScriptSaves('pkg-1', 'run', () => true)).rejects.toThrow('Script files changed')
      expect(save).not.toHaveBeenCalled()
      save.mockImplementationOnce(async () => {
        model.setValue(original)
        return { ok: true, value: { saved: true, version: 2 } }
      })
      await expect(studio.confirmScriptSaves('pkg-1', 'run', () => true)).rejects.toThrow('Script files changed')
      expect(studio.getSnapshot().dirtyDocuments).toHaveLength(1)
    })

    it.each(['run', 'validate'] as const)('limits %s save prompts and final checks to reachable scripts and libraries', async action => {
      const sources = vi.fn().mockResolvedValue({ ok: true, value: ['Scripts/Child', 'Shared/Utilities'] })
      const { studio, store, save, confirmAction, startExecution, validatePackage } = scriptPreparation('scriptTask', sources)
      for (const path of ['Scripts/Child', 'Shared/Utilities', 'Scripts/ChildOther']) {
        const session = makeScriptSession({ sourcePath: path, packageId: 'pkg-2', sessionId: path })
        store.ensureSession(session).models.get(scriptFileKey('proj-1', 'ScriptMain.cs'))!.setValue(path)
      }
      expect(await studio.confirmScriptSaves('pkg-1', action, () => true)).toBe(true)
      expect(save.mock.calls.map(([input]) => input.content)).toEqual(['Scripts/Child', 'Shared/Utilities'])
      expect(studio.getSnapshot().dirtyDocuments).toHaveLength(2)
      expect(await studio.confirmScriptSaves('pkg-1', action, () => true)).toBe(true)
      expect(confirmAction).toHaveBeenCalledTimes(1)
      const api = action === 'run' ? startExecution : validatePackage
      api.mockResolvedValue({ ok: true, value: { supported: false, reason: 'host-unavailable', message: 'Test host' } })
      const dispatch = () => action === 'run' ? studio.startLocalExecution({ packageId: 'pkg-1', scope: 'package' }, 'Main.dtsx') : studio.validatePackage('pkg-1')
      await dispatch()
      expect(api).toHaveBeenCalledTimes(1)
      sources.mockResolvedValue({ ok: true, value: ['Scripts/ScriptA'] })
      await expect(dispatch()).rejects.toThrow('Script files changed')
      expect(api).toHaveBeenCalledTimes(1)
    })

    it.each(['run', 'validate'] as const)('retains the compiler errors from %s until the next attempt', async action => {
      const { studio, startExecution, validatePackage } = scriptPreparation('scriptTask', vi.fn().mockResolvedValue({ ok: true, value: [] }))
      const api = action === 'run' ? startExecution : validatePackage
      const previous = { runId: 'old', packageId: 'pkg-1' }
      studio.applyExecutionEvent({ type: 'started', ...previous, packageName: 'Main.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] })
      studio.applyExecutionEvent({ type: 'log', ...previous, entries: [{ seq: 1, timestamp: '2026-12-06T03:00:01.000Z', level: 'info', source: 'Task', message: 'Previous run' }] })
      studio.applyExecutionEvent({ type: 'completed', ...previous, status: 'succeeded', elapsedMs: 5, errorCount: 0, warningCount: 0, droppedEvents: 0, message: 'Done' })
      const diagnostic = { source: 'build', severity: 'error', code: 'CS1002', message: 'Bad.cs(8,3) Semicolon expected.' }
      api.mockResolvedValueOnce({ ok: false, error: 'Compile failed', details: { scriptDiagnostics: [diagnostic] } })
        .mockResolvedValueOnce({ ok: true, value: { supported: false, reason: 'host-unavailable', message: 'Test host' } })
      const dispatch = () => action === 'run' ? studio.startLocalExecution({ packageId: 'pkg-1', scope: 'package' }, 'Main.dtsx') : studio.validatePackage('pkg-1')
      await expect(dispatch()).rejects.toThrow('Compile failed')
      expect(studio.getSnapshot().diagnosticsByPackage['pkg-1']?.buildFailure?.items).toEqual([diagnostic])
      studio.clearExecutionOutput('pkg-1')
      expect(studio.getSnapshot().diagnosticsByPackage['pkg-1']?.buildFailure).toMatchObject({ outputCleared: true, items: [diagnostic] })
      // Failed starts already reset prior executions. Validation leaves the last run intact.
      if (action === 'validate') expect(studio.getSnapshot().executionsByPackage['pkg-1']?.logs.some(entry => entry.message === 'Previous run')).toBe(true)
      await dispatch()
      expect(studio.getSnapshot().diagnosticsByPackage['pkg-1']?.buildFailure).toBeUndefined()
    })

    it('includes linked sources used by this project, excluding private files, other links and other solutions', async () => {
      const { studio, store, confirmAction, save } = scriptPreparation()
      const read = studio.getSnapshot
      const workspace = {
        kind: 'solution', solutionId: 's1', projects: [
          { id: 'proj-1', packages: [{ id: 'pkg-1' }] },
          { id: 'proj-2', packages: [{ id: 'pkg-2' }] }
        ]
      } as unknown as SsisWorkspaceSnapshot
      const sharedScripts = [
        { sourcePath: 'Shared/Used', usages: [{ projectId: 'proj-1' }, { projectId: 'proj-2' }] },
        { sourcePath: 'Shared/Other', usages: [{ projectId: 'proj-2' }] }
      ] as unknown as ReturnType<typeof read>['sharedScripts']
      vi.spyOn(studio, 'getSnapshot').mockImplementation(() => ({
        ...read(), workspaces: [workspace], sharedScriptsBySolution: { s1: sharedScripts }
      }))
      function edit(projectId: string, sourcePath: string, isLinked: boolean) {
        const session = makeScriptSession({ projectId, sourcePath, isLinked, sessionId: projectId + sourcePath })
        store.ensureSession(session).models.get(scriptFileKey(projectId, 'ScriptMain.cs'))!.setValue(sourcePath)
      }
      edit('proj-2', 'Shared/Used', true)
      edit('proj-2', 'Shared/Other', true)
      edit('proj-2', 'Scripts/Private', false)
      edit('outside', 'Shared/Used', true)
      expect(await studio.confirmScriptSaves('pkg-1', 'run', () => true)).toBe(true)
      expect(confirmAction).toHaveBeenCalledExactlyOnceWith({
        prompt: 'ssisSaveScripts',
        facts: { action: 'run', count: 2, names: ['Scripts/ScriptA/ScriptMain.cs', 'Shared/Used/ScriptMain.cs'] }
      })
      expect(save.mock.calls.map(([input]) => input.content)).toEqual(['edited script', 'Shared/Used'])
      expect(studio.getSnapshot().dirtyDocuments).toHaveLength(3)
    })

    it('does not write after cancellation or overwrite a second dirty copy of a shared file', async () => {
      const { studio, confirmAction, save } = scriptPreparation()
      let active = true
      confirmAction.mockImplementationOnce(async () => {
        active = false
        return { ok: true, value: 'save' }
      })
      expect(await studio.confirmScriptSaves('pkg-1', 'run', () => active)).toBe(false)
      studio.registerDirtyDocument({
        id: 'ssis-script:second:lib', name: 'ScriptMain.cs', revision: 1, projectId: 'proj-1',
        scriptFile: { path: 'scripts/ScriptA/ScriptMain.cs', shared: true }
      }, async () => true)
      await expect(studio.confirmScriptSaves('pkg-1', 'validate', () => true)).rejects.toThrow('Two editors')
      expect(save).not.toHaveBeenCalled()
      expect(studio.getSnapshot().dirtyDocuments).toHaveLength(2)
    })

    it('preserves multiple concurrent script ITextModels, undo stacks, viewStates, and diagnostics across unmount -> remount and setScriptTier', async () => {
      const fake = createFakeMonaco()
      const studio = createStudio()
      const api = createScriptApiMock({
        scriptDiagnostics: vi.fn(async ({ sessionId }) => ({
          ok: true as const,
          value: {
            sessionId,
            version: 1,
            items: [{
              id: 'CS0103',
              severity: 'warning' as const,
              message: `Diag for ${sessionId}`,
              projectId: 'proj-1',
              relativePath: 'ScriptMain.cs',
              startLine: 1,
              startColumn: 1,
              endLine: 1,
              endColumn: 5
            }],
            truncated: false
          }
        }))
      })
      const store = new ScriptSessionStore({
        monaco: fake.monaco as unknown as typeof import('monaco-editor/editor/editor.api.js'),
        api,
        registerDirtyDocument: (doc, onSave) => studio.registerDirtyDocument(doc, onSave),
        markDocumentClean: id => studio.markDocumentClean(id)
      })
      cleanups.push(() => { store.dispose(); studio.dispose() })

      const sessA = makeScriptSession({ sessionId: 'sess-a', sourcePath: 'Scripts/ScriptA', scriptName: 'ScriptA' })
      const sessB = makeScriptSession({ sessionId: 'sess-b', sourcePath: 'Scripts/ScriptB', scriptName: 'ScriptB' })

      const workbenchStub = {
        monaco: fake.monaco,
        ssisStudio: studio,
        ssisDocuments: { scripts: store },
        theme: { getSnapshot: () => ({ active: { id: 'dark' } }), subscribe: () => () => {} },
        settings: { getSnapshot: () => ({}), subscribe: () => () => {} },
        editorOptions: () => ({})
      } as unknown as import('../src/renderer/src/core/workbench').Workbench

      // Mount Script A, edit its model, set custom viewState, load diagnostics
      const mountedA = mountReact(createElement(
        WorkbenchProvider,
        {
          workbench: workbenchStub,
          children: createElement(ScriptEditorTab, {
            session: sessA,
            sessionStore: store,
            api,
            onTrustWorkspace: () => {}
          })
        }
      ))
      await flushMicrotasks(6)

      const keyA = scriptSessionKey('proj-1', 'Scripts/ScriptA')
      const fKey = scriptFileKey('proj-1', 'ScriptMain.cs')
      const recA = store.get(keyA)!
      const modelA = recA.models.get(fKey)! as unknown as { pushUndoEdit(s: string): void; undo(): void; getValue(): string; isDisposed(): boolean }
      expect(modelA).toBeTruthy()

      // Register second concurrent Script B in parallel
      const recB = store.ensureSession(sessB, { api })
      const modelB = recB.models.get(fKey)! as unknown as { pushUndoEdit(s: string): void; getValue(): string; isDisposed(): boolean }
      act(() => {
        modelA.pushUndoEdit('class ScriptMain { void Main() { /* edited A */ } }')
        modelB.pushUndoEdit('class ScriptMain { void Main() { /* edited B */ } }')
      })
      fake.editors[0]!.viewState = { cursorState: [{ position: { lineNumber: 42, column: 7 } }] }
      fake.editors[0]!.focused = true
      expect(store.hasEditorTextFocus(document)).toBe(true)
      expect(store.containsTarget(fake.editors[0]!.container)).toBe(true)

      // Unmount Script A (simulating tab switch / split / popout)
      mountedA.unmount()

      // Verify modelA was NOT disposed, undo history + viewState + diagnostics + dirty callback survived!
      expect(modelA.isDisposed()).toBe(false)
      expect(modelB.isDisposed()).toBe(false)
      expect(modelA.getValue()).toContain('edited A')
      expect(store.getViewState(keyA, fKey)).toEqual({ cursorState: [{ position: { lineNumber: 42, column: 7 } }] })
      expect(recA.diagnostics).toHaveLength(1)
      expect(studio.getSnapshot().dirtyDocuments.some(d => d.id === `ssis-script:sess-a:${fKey}`)).toBe(true)

      // Switch Script A Tier A -> Tier B in place (new sessionId, same stable key!)
      const sessATierB = makeScriptSession({ sessionId: 'sess-a-tierb', sourcePath: 'Scripts/ScriptA', scriptName: 'ScriptA', tier: 'tierB' })
      store.updateSessionInPlace(keyA, sessATierB)
      await flushMicrotasks(4)
      expect(store.get(keyA)?.models.get(fKey)).toBe(modelA)
      expect(modelA.getValue()).toContain('edited A')
      expect(studio.getSnapshot().dirtyDocuments.some(d => d.id === `ssis-script:sess-a-tierb:${fKey}`)).toBe(true)
      expect(studio.getSnapshot().dirtyDocuments.some(d => d.id === `ssis-script:sess-a:${fKey}`)).toBe(false)

      // Undo still works on the preserved model!
      modelA.undo()
      expect(modelA.getValue()).toBe('class ScriptMain { void Main() {} }')

      // Remount Script A -> reuses same ITextModel and restores saved viewState
      const remountedA = mountReact(createElement(
        WorkbenchProvider,
        {
          workbench: workbenchStub,
          children: createElement(ScriptEditorTab, {
            session: sessATierB,
            sessionStore: store,
            api,
            onTrustWorkspace: () => {}
          })
        }
      ))
      await flushMicrotasks(6)
      expect(fake.editors[fake.editors.length - 1]!.activeModel).toBe(modelA)
      expect(fake.editors[fake.editors.length - 1]!.viewState).toEqual({ cursorState: [{ position: { lineNumber: 42, column: 7 } }] })
      remountedA.unmount()

      // Explicit disposeSession disposes Monaco models and notifies Main
      store.disposeSession(keyA, { closeMainSession: true })
      expect(modelA.isDisposed()).toBe(true)
      expect(modelB.isDisposed()).toBe(false)
      expect(api.closeScriptSession).toHaveBeenCalledWith({ sessionId: 'sess-a-tierb' })
    })

    it('Main SsisScriptEditorHost deduplicates sequential/concurrent openScript and enforces maxScriptSessions (16) cap', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'varia-pr3-scripts-'))
      cleanups.push(() => rm(workDir, { recursive: true, force: true }))
      const canonicalRoot = realpathSync.native(workDir)

      for (let i = 1; i <= maxScriptSessions + 1; i += 1) {
        const dir = join(canonicalRoot, `Script${i}`)
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'ScriptMain.cs'), `class Script${i} { void Main() {} }\n`, 'utf8')
      }

      let openCalls = 0
      const request = vi.fn(async (method: string) => {
        if (method === 'scriptLang.openSession') {
          openCalls += 1
          await Promise.resolve()
          return {
            sessionId: `roslyn-${openCalls}`,
            version: 1,
            fileCount: 1,
            sharedLibraryCount: 0,
            referenceCount: 2,
            referenceNames: ['System']
          }
        }
        return { closed: true }
      })

      const host = new SsisScriptEditorHost({
        scriptLang: {
          state: { status: 'ready', generation: 1, pid: 100, runtime: '.NET 11', platform: 'win' },
          request: request as never
        },
        registry: {
          get: () => ({ id: 'proj-1', canonicalRoot, name: 'Test', kind: 'solution' } as never)
        },
        trust: {
          isTrusted: async () => true
        }
      })
      cleanups.push(() => { host.reset() })

      // Concurrent + path-variant deduplication (POSIX-safe path variant that resolves on case-sensitive Linux too)
      const [first, second] = await Promise.all([
        host.openScript({ projectId: 'proj-1', sourcePath: 'Script1', scriptName: 'Script1' }),
        host.openScript({ projectId: 'proj-1', sourcePath: './Script1/', scriptName: 'Script1' })
      ])
      expect(first.sessionId).toBe(second.sessionId)
      expect(openCalls).toBe(1)

      // Open up to maxScriptSessions (16)
      for (let i = 2; i <= maxScriptSessions; i += 1) {
        await host.openScript({ projectId: 'proj-1', sourcePath: `Script${i}`, scriptName: `Script${i}` })
      }
      expect(openCalls).toBe(maxScriptSessions)

      // 17th distinct script rejects with clear cap message
      await expect(
        host.openScript({ projectId: 'proj-1', sourcePath: `Script${maxScriptSessions + 1}`, scriptName: 'Overflow' })
      ).rejects.toThrow(/Maximum of 16 concurrent/i)

      // Re-opening an already-open script still succeeds even at the cap!
      const reopened = await host.openScript({ projectId: 'proj-1', sourcePath: 'Script1', scriptName: 'Script1' })
      expect(reopened.sessionId).toBe(first.sessionId)
    })
  })

  describe('ProjectParamsSessionStore + ProjectParamsTab', () => {
    it('preserves unsaved edits & staged secret slot across unmount -> remount without plaintext retention or premature discard', async () => {
      const studio = createStudio()
      const loadParams = vi.fn(async () => ({
        projectId: 'proj-1',
        projectKey: 'proj-1',
        locked: false,
        protectionLevel: 'EncryptSensitiveWithPassword' as const,
        requiresPassword: true,
        parameters: [
          { id: '{P1}', name: 'ApiKey', dataType: 18, dataTypeName: 'String', value: null, sensitive: true, required: true, hasValue: true, description: '' },
          { id: '{P2}', name: 'BatchSize', dataType: 9, dataTypeName: 'Int32', value: '100', sensitive: false, required: false, hasValue: true, description: '' }
        ]
      }))
      const saveParams = vi.fn(async () => ({
        projectId: 'proj-1',
        projectKey: 'proj-1',
        locked: false,
        protectionLevel: 'EncryptSensitiveWithPassword' as const,
        requiresPassword: true,
        parameters: [
          { id: '{P1}', name: 'ApiKey', dataType: 18, dataTypeName: 'String', value: null, sensitive: true, required: true, hasValue: true, description: '' },
          { id: '{P2}', name: 'BatchSize', dataType: 9, dataTypeName: 'Int32', value: '100', sensitive: false, required: false, hasValue: true, description: '' }
        ]
      }))
      const setSecret = vi.fn(async () => true)

      const store = new ProjectParamsSessionStore({
        loadParams,
        saveParams,
        setSecret,
        registerDirtyDocument: (doc, onSave) => studio.registerDirtyDocument(doc, onSave),
        markDocumentClean: id => studio.markDocumentClean(id)
      })
      cleanups.push(() => { store.dispose(); studio.dispose() })

      const first = mountReact(createElement(ProjectParamsTab, {
        projectId: 'proj-1',
        projectName: 'SalesEtl',
        sessionStore: store,
        loadParams,
        saveParams,
        setSecret
      }))
      await flushMicrotasks(6)
      expect(loadParams).toHaveBeenCalledTimes(1)

      // Stage a secret write-only
      const setSecretBtn = [...first.host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Replace') as HTMLButtonElement
      expect(setSecretBtn).toBeTruthy()
      act(() => { setSecretBtn.click() })
      const secretInput = first.host.querySelector('input[aria-label="New Secret Value for ApiKey"]') as HTMLInputElement
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
        setter.call(secretInput, 'super-secret-plaintext-xyz')
        secretInput.dispatchEvent(new Event('input', { bubbles: true }))
        secretInput.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const stageBtn = [...first.host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Set')!
      await act(async () => { stageBtn.click() })
      await flushMicrotasks(4)

      expect(setSecret).toHaveBeenCalledWith(expect.objectContaining({
        projectId: 'proj-1',
        ownerId: 'Project.params',
        secretName: 'ApiKey',
        value: 'super-secret-plaintext-xyz'
      }))

      // Verify zero plaintext secret stored in ProjectParamsSessionStore!
      const session = store.get('proj-1')!
      expect(JSON.stringify({ rows: session.rows, protectionLevel: session.protectionLevel })).not.toContain('super-secret-plaintext-xyz')
      expect(session.rows.find(r => r.name === 'ApiKey')?.secretStaged).toBe(true)

      // Unmount ProjectParamsTab (simulating tab switch / split / popout)
      first.unmount()

      // Must NOT discard staged secret on unmount, and dirty callback remains registered!
      expect(setSecret).toHaveBeenCalledTimes(1)
      expect(studio.getSnapshot().dirtyDocuments.map(d => d.id)).toEqual(['ssis-params:proj-1'])

      // Remount ProjectParamsTab -> hydrates from store with ZERO redundant loadParams call
      const second = mountReact(createElement(ProjectParamsTab, {
        projectId: 'proj-1',
        projectName: 'SalesEtl',
        sessionStore: store,
        loadParams,
        saveParams,
        setSecret
      }))
      await flushMicrotasks(4)
      expect(loadParams).toHaveBeenCalledTimes(1)
      expect(second.host.textContent).toContain('Staged (write-only)')
      second.unmount()

      // Save while unmounted via SsisStudioService.saveAllDirty()!
      const saved = await studio.saveAllDirty()
      expect(saved).toBe(true)
      expect(saveParams).toHaveBeenCalledTimes(1)
      expect(studio.getSnapshot().dirtyDocuments).toHaveLength(0)

      // Re-stage secret and explicitly disposeProject -> MUST scrub staged secret via setSecret(..., value: '')
      const apiKeyRow = store.get('proj-1')!.rows.find(r => r.name === 'ApiKey')!
      await store.stageSecret('proj-1', apiKeyRow.localKey, 'another-secret')
      store.disposeProject('proj-1')
      expect(setSecret).toHaveBeenLastCalledWith(expect.objectContaining({
        projectId: 'proj-1',
        ownerId: 'Project.params',
        secretName: 'ApiKey',
        value: ''
      }))
    })
  })

  describe('EnvMatrixSessionStore + EnvMatrixTab', () => {
    it('preserves columns, queued syncs, and in-flight apply results across unmount -> remount without storing sensitiveDrafts', async () => {
      const connId = '11111111-1111-4111-8111-111111111111'
      const connections: LiveConnection[] = [{
        id: connId,
        targetId: 'target-dev',
        name: 'DevSql',
        server: 'sql-dev.local',
        database: 'SSISDB',
        status: 'connected',
        options: {
          provider: 'mssql',
          server: 'sql-dev.local',
          database: 'SSISDB',
          authType: 'windows'
        }
      } as unknown as LiveConnection]

      const matrixView: SsisEnvMatrixLoadView = {
        catalogAvailable: true,
        catalogDatabase: 'SSISDB',
        localProjectName: 'SalesEtl',
        localLocked: false,
        authMode: 'windows',
        engineEdition: 3,
        windowsAuthBlocked: false,
        windowsAuthMessage: null,
        catalogError: null,
        catalogErrorCode: null,
        folderName: 'Finance',
        projectName: 'SalesEtl',
        projectDeployed: true,
        folders: [{ folderId: 1, name: 'Finance', projects: [{ projectId: 10, name: 'SalesEtl' }] }],
        environments: [{ folderName: 'Finance', environmentId: 101, environmentName: 'Dev', description: 'Dev', variableCount: 1 }],
        warnings: [],
        summary: {
          totalParameterRows: 1,
          totalOrphanRows: 0,
          matchedCells: 0,
          overrideActiveCells: 0,
          missingRequiredCells: 1,
          typeMismatchCells: 0,
          sensitivityMismatchCells: 0,
          unreferencedLocalParamCells: 0,
          orphanEnvVariableCells: 0
        },
        columns: [{ columnId: 'Finance/Dev', folderName: 'Finance', environmentName: 'Dev', displayLabel: 'Dev', isReferenced: true, referenceType: 'R', referenceId: 1, existsInCatalog: true, variableCount: 1 }],
        rows: [{
          rowId: '20:SalesEtl:BatchSize',
          rowKind: 'parameter',
          objectType: 20,
          objectName: 'SalesEtl',
          parameterName: 'BatchSize',
          dataType: 'Int32',
          isSupportedType: true,
          sensitive: false,
          required: false,
          hasLocalDefinition: true,
          hasRemoteDefinition: true,
          localDisplayValue: '1000',
          referencedVariableName: 'BatchSize',
          remoteValueType: 'R',
          cells: [{
            columnId: 'Finance/Dev',
            folderName: 'Finance',
            environmentName: 'Dev',
            status: 'MissingRequired',
            variableName: 'BatchSize',
            variableDataType: 'Int32',
            variableSensitive: false,
            displayValue: null, valueMasked: false,
            isBoundReference: false,
            hasVariable: false,
            needsBinding: true,
            detail: 'Missing in Dev'
          }]
        }]
      }

      const store = new EnvMatrixSessionStore()
      cleanups.push(() => store.dispose())

      let resolveApply!: (val: { ok: boolean; appliedCount: number; message: string; errors: readonly string[] }) => void
      const onLoadMatrix = vi.fn(async () => matrixView)
      const onApplySync = vi.fn(() => new Promise<{ ok: boolean; appliedCount: number; message: string; errors: readonly string[] }>(res => {
        resolveApply = res
      })) as unknown as import('../src/renderer/src/ssis-studio/EnvMatrixTab').EnvMatrixTabProps['onApplySync']
      const onGenerateSyncScript = vi.fn(async () => ({
        script: 'SELECT 1',
        operationCount: 1,
        sensitivePlaceholderCount: 0,
        catalogDatabase: 'SSISDB',
        refusals: [],
        warnings: []
      }))

      const first = mountReact(createElement(EnvMatrixTab, {
        projectId: 'proj-1',
        projectName: 'SalesEtl',
        sessionStore: store,
        trusted: true,
        connections,
        onLoadMatrix,
        onGenerateSyncScript,
        onApplySync,
        onOpenSqlScript: vi.fn(),
        onTrustWorkspace: vi.fn(),
        onPinEnvPreview: vi.fn()
      }))
      await flushMicrotasks(6)

      // Queue the missing cell via real UI, type a draft override, then unmount before debounce completes
      const sess = store.get('proj-1')!
      expect(sess.columnSpecs.length).toBeGreaterThan(0)
      const queueAllBtn = [...first.host.querySelectorAll('button')].find(b => b.textContent?.includes('Select Syncable')) as HTMLButtonElement | undefined
      expect(queueAllBtn).toBeTruthy()
      act(() => { queueAllBtn!.click() })
      await flushMicrotasks(2)
      const draftInput = first.host.querySelector('input.ssis-env-draft-input') as HTMLInputElement | null
      expect(draftInput).toBeTruthy()
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
        setter.call(draftInput!, '9999')
        draftInput!.dispatchEvent(new Event('input', { bubbles: true }))
        draftInput!.dispatchEvent(new Event('change', { bubbles: true }))
      })

      // Unmount EnvMatrixTab before debounce completes -> draftOverrides flushes into queuedMap in store!
      first.unmount()

      const survived = store.get('proj-1')!
      expect(Object.keys(survived.queuedMap).length).toBe(1)
      expect(Object.values(survived.queuedMap)[0]?.draftValue).toBe('9999')
      expect(JSON.stringify(survived)).not.toContain('sensitiveDrafts')

      // Remount, click Apply Sync -> confirm Apply Ready, unmount while in-flight, resolve apply while unmounted
      const second = mountReact(createElement(EnvMatrixTab, {
        projectId: 'proj-1',
        projectName: 'SalesEtl',
        sessionStore: store,
        trusted: true,
        connections,
        onLoadMatrix,
        onGenerateSyncScript,
        onApplySync,
        onOpenSqlScript: vi.fn(),
        onTrustWorkspace: vi.fn(),
        onPinEnvPreview: vi.fn()
      }))
      await flushMicrotasks(4)
      const openModalBtn = [...second.host.querySelectorAll('button')].find(b => b.textContent?.includes('Apply Sync')) as HTMLButtonElement | undefined
      expect(openModalBtn).toBeTruthy()
      act(() => { openModalBtn!.click() })
      await flushMicrotasks(2)
      const applyReadyBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Apply Ready')) as HTMLButtonElement | undefined
      expect(applyReadyBtn).toBeTruthy()
      act(() => { applyReadyBtn!.click() })
      await flushMicrotasks(2)
      second.unmount()

      // Resolve in-flight apply while unmounted -> persists into EnvMatrixSessionStore!
      await act(async () => {
        resolveApply({ ok: true, appliedCount: 1, message: 'Applied 1 environment sync change.', errors: [] })
      })
      await flushMicrotasks(6)
      expect(store.get('proj-1')?.applyResultsByConn[connId]?.ok).toBe(true)
      expect(Object.keys(store.get('proj-1')?.queuedMap ?? {})).toHaveLength(0)

      // Explicit close disposes cleanly
      store.disposeProject('proj-1')
      expect(store.has('proj-1')).toBe(false)
    })
  })

  describe('SemanticDiffSessionStore + SemanticDiffView', () => {
    it('preserves diff mode, context, comparison result, and langOverrides across unmount -> remount without redundant reloads', async () => {
      const store = new SemanticDiffSessionStore()
      cleanups.push(() => store.dispose())

      const contextView = {
        isGitRepo: true,
        trusted: true,
        gitAvailable: true,
        ghAvailable: false,
        repoRoot: '/repo',
        currentBranch: 'feature/pr3',
        defaultBaseBranch: 'main',
        refs: [
          { refName: 'refs/heads/main', shortName: 'main', kind: 'local' as const, isCurrent: false },
          { refName: 'refs/heads/feature/pr3', shortName: 'feature/pr3', kind: 'local' as const, isCurrent: true }
        ],
        remotes: [],
        changedFiles: [{
          relativePath: 'Pkg/Main.dtsx',
          repoRelativePath: 'Pkg/Main.dtsx',
          status: 'modified' as const,
          fileKind: 'dtsx' as const
        }]
      }
      const diffResult = {
        fileKind: 'dtsx' as const,
        fileStatus: 'modified' as const,
        hintsLoaded: false,
        wasEncrypted: false,
        locked: false,
        addedCount: 1,
        modifiedCount: 0,
        removedCount: 0,
        items: [{
          id: 'item-1',
          section: 'controlFlow' as const,
          changeKind: 'added' as const,
          displayName: 'Execute SQL Task',
          objectPath: 'Package\\Execute SQL Task',
          summary: 'Added Execute SQL Task',
          properties: [],
          sensitive: false
        }],
        controlFlowCanvas: null,
        dataFlowCanvases: [],
        codeDocument: null
      }

      const onGetContext = vi.fn(async () => contextView)
      const onCompare = vi.fn(async () => diffResult)
      const workspace: SsisWorkspaceSnapshot = {
        kind: 'solution',
        solutionId: 'sol-1',
        name: 'Sales.sln',
        displayLocation: '/repo/Sales.sln',
        trusted: true,
        vaultAvailable: false,
        hostState: { supported: false, status: 'stopped' },
        projects: []
      }

      const onListBranchFiles = vi.fn(async () => ({ baseBranch: 'main', targetBranch: 'feature/pr3', mergeBaseSha: 'abc', files: [] })) as unknown as NonNullable<import('../src/renderer/src/ssis-studio/SemanticDiffView').SemanticDiffViewProps['onListBranchFiles']>
      const onLoadPr = vi.fn(async () => ({ provider: 'github' as const, host: 'github.com', owner: 'o', repo: 'r', number: 1, title: 'PR', baseRef: 'main', headRef: 'feat', baseSha: '1', headSha: '2', files: [] })) as unknown as NonNullable<import('../src/renderer/src/ssis-studio/SemanticDiffView').SemanticDiffViewProps['onLoadPr']>

      const first = mountReact(createElement(SemanticDiffView, {
        diffId: 'diff-1',
        sessionStore: store,
        workspace,
        visible: true,
        initialTarget: { relativePath: 'Pkg/Main.dtsx' },
        onGetContext: onGetContext as never,
        onListBranchFiles,
        onLoadPr,
        onPickLocalFile: vi.fn(async () => null),
        onCompare: onCompare as never,
        onTrustWorkspace: vi.fn(),
        onUnlockProject: vi.fn()
      }))
      await flushMicrotasks(8)
      expect(onGetContext).toHaveBeenCalledTimes(1)
      expect(onCompare).toHaveBeenCalledTimes(1)

      // Persist an explicit language override in the session
      store.get('diff-1')!.langOverrides = { 'Pkg/Main.dtsx::item-1::Sql': 'sql' }

      // Unmount & remount
      first.unmount()
      const second = mountReact(createElement(SemanticDiffView, {
        diffId: 'diff-1',
        sessionStore: store,
        workspace,
        visible: true,
        onGetContext: onGetContext as never,
        onListBranchFiles,
        onLoadPr,
        onPickLocalFile: vi.fn(async () => null),
        onCompare: onCompare as never,
        onTrustWorkspace: vi.fn(),
        onUnlockProject: vi.fn()
      }))
      await flushMicrotasks(6)

      // Must NOT re-invoke onGetContext or lose comparison result / overrides!
      expect(onGetContext).toHaveBeenCalledTimes(1)
      expect(second.host.textContent).toContain('Execute SQL Task')
      expect(store.get('diff-1')?.langOverrides).toEqual({ 'Pkg/Main.dtsx::item-1::Sql': 'sql' })
      second.unmount()

      // Explicit dispose clears session
      store.disposeDiff('diff-1')
      expect(store.has('diff-1')).toBe(false)
    })
  })

  describe('VariablesSessionStore + VariablesDock', () => {
    it('preserves unsaved drafts & dirty save callbacks across unmount -> remount and guards followActivePackage when dirty', async () => {
      const studio = createStudio()
      const loadVariables = vi.fn(async (_projId: string | undefined, pkgId: string) => ({
        packageId: pkgId,
        packageName: `${pkgId}.dtsx`,
        protectionLevel: 'DontSaveSensitive' as const,
        scopes: [{ id: 'Package', name: 'Package', path: 'Package', kind: 'package' as const }],
        systemVariables: [],
        projectParameters: [],
        packageParameters: [],
        variables: [{
          id: 'v1',
          dtsId: '{V1}',
          scopeId: 'Package',
          scopeName: 'Package',
          scopeKind: 'package' as const,
          namespace: 'User',
          name: 'RowCount',
          dataType: 3,
          dataTypeName: 'Int32',
          ssisType: 'DT_I4',
          value: '10',
          expression: '',
          evaluateAsExpression: false,
          readOnly: false,
          raiseChangedEvent: false,
          sensitive: false,
          hasValue: true,
          evaluatedPreview: null,
          evaluationError: null
        }]
      }))
      const saveVariables = vi.fn(async () => ({
        packageId: 'pkg-1',
        packageName: 'Main.dtsx',
        protectionLevel: 'DontSaveSensitive' as const,
        scopes: [{ id: 'Package', name: 'Package', path: 'Package', kind: 'package' as const }],
        systemVariables: [],
        projectParameters: [],
        packageParameters: [],
        variables: [{
          id: 'v1',
          dtsId: '{V1}',
          scopeId: 'Package',
          scopeName: 'Package',
          scopeKind: 'package' as const,
          namespace: 'User',
          name: 'RowCount',
          dataType: 3,
          dataTypeName: 'Int32',
          ssisType: 'DT_I4',
          value: '250',
          expression: '',
          evaluateAsExpression: false,
          readOnly: false,
          raiseChangedEvent: false,
          sensitive: false,
          hasValue: true,
          evaluatedPreview: null,
          evaluationError: null
        }]
      }))
      const evaluateExpression = vi.fn(async () => ({
        valid: true,
        resultType: 'Int32',
        resultValue: '10',
        isNull: false,
        diagnostics: [],
        tokens: [],
        referencedVariables: []
      }))

      const store = new VariablesSessionStore({
        loadVariables,
        saveVariables,
        registerDirtyDocument: (doc, onSave) => studio.registerDirtyDocument(doc, onSave),
        markDocumentClean: id => studio.markDocumentClean(id),
        confirmDirtyDocument: id => studio.confirmDirtyDocument(id)
      })
      cleanups.push(() => { store.dispose(); studio.dispose() })

      // Follow active package when clean
      expect(store.followActivePackage({ projectId: 'proj-1', packageId: 'pkg-1', packageName: 'Main.dtsx' })).toBe(true)

      const first = mountReact(createElement(VariablesDock, {
        projectId: 'proj-1',
        packageId: 'pkg-1',
        packageName: 'Main.dtsx',
        sessionStore: store,
        loadVariables,
        saveVariables,
        evaluateExpression,
        onClose: vi.fn()
      }))
      await flushMicrotasks(6)
      expect(loadVariables).toHaveBeenCalledTimes(1)

      // Edit variable value in UI
      const valInput = first.host.querySelector('input[aria-label="Value for RowCount"]') as HTMLInputElement
      expect(valInput).toBeTruthy()
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
        setter.call(valInput, '250')
        valInput.dispatchEvent(new Event('input', { bubbles: true }))
        valInput.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await flushMicrotasks(2)

      // Dirty variables refuse silent followActivePackage rebind!
      expect(store.isDirty('pkg-1')).toBe(true)
      expect(store.followActivePackage({ projectId: 'proj-1', packageId: 'pkg-2', packageName: 'Other.dtsx' })).toBe(false)
      expect(store.boundTarget?.packageId).toBe('pkg-1')
      // The name of a package other than the open one stands out and says why it stays.
      expect(first.host.querySelector('.ssis-dock-pkg-name.warn')).toBeNull()
      // A pill in both states, so standing out does not push the toolbar aside.
      expect(first.host.querySelector('.ssis-dock-pkg-name')?.className).toBe('ssis-pill ssis-dock-pkg-name')

      // Unmount VariablesDock -> drafts & dirty callback survive!
      first.unmount()
      expect(studio.getSnapshot().dirtyDocuments.map(d => d.id)).toEqual(['ssis-vars:pkg-1'])

      // Remount VariablesDock -> hydrates edited value with ZERO redundant loadVariables call
      const second = mountReact(createElement(VariablesDock, {
        projectId: 'proj-1',
        packageId: 'pkg-1',
        packageName: 'Main.dtsx',
        activePackageName: 'Other.dtsx',
        sessionStore: store,
        loadVariables,
        saveVariables,
        evaluateExpression,
        onClose: vi.fn()
      }))
      await flushMicrotasks(4)
      const heldName = second.host.querySelector('.ssis-dock-pkg-name.warn')
      expect(heldName?.textContent).toBe('Main.dtsx')
      expect(heldName?.getAttribute('title')).toContain('Main.dtsx')
      expect(heldName?.getAttribute('title')).toContain('Other.dtsx')
      expect(second.host.querySelector('.ssis-dock-title')?.textContent).toBe('Variables')
      expect(loadVariables).toHaveBeenCalledTimes(1)
      const remountedInput = second.host.querySelector('input[aria-label="Value for RowCount"]') as HTMLInputElement
      expect(remountedInput.value).toBe('250')
      second.unmount()

      // Save while unmounted via studio.saveAllDirty()
      expect(await studio.saveAllDirty()).toBe(true)
      expect(saveVariables).toHaveBeenCalledTimes(1)
      expect(store.isDirty('pkg-1')).toBe(false)

      // Saved, so the pane shows the package that became active meanwhile without another tab change.
      expect(store.boundTarget?.packageId).toBe('pkg-2')

      // The designer may save the package while the pane is elsewhere, so coming back reads it again.
      expect(store.followActivePackage({ projectId: 'proj-1', packageId: 'pkg-1', packageName: 'Main.dtsx' })).toBe(true)
      expect(store.get('pkg-1')?.loaded).toBe(false)
      expect(store.followActivePackage({ projectId: 'proj-1', packageId: 'pkg-2', packageName: 'Other.dtsx' })).toBe(true)

      // Explicit dispose cleans up
      store.disposePackage('pkg-1')
      expect(store.has('pkg-1')).toBe(false)
    })

    it('guards VariablesSessionStore.bindTarget against concurrent rebinds while confirmDirtyDocument is in flight (#8)', async () => {
      const studio = createStudio()
      let resolveConfirm!: (ok: boolean) => void
      const confirmDirtyDocument = vi.fn(() => new Promise<boolean>(res => { resolveConfirm = res }))
      const store = new VariablesSessionStore({
        loadVariables: vi.fn(async (_projId, pkgId) => ({
          packageId: pkgId,
          packageName: `${pkgId}.dtsx`,
          protectionLevel: 'DontSaveSensitive' as const,
          scopes: [{ id: 'Package', name: 'Package', path: 'Package', kind: 'package' as const }],
          systemVariables: [],
          projectParameters: [],
          packageParameters: [],
          variables: []
        })),
        saveVariables: vi.fn(async () => ({
          packageId: 'pkg-1',
          packageName: 'Main.dtsx',
          protectionLevel: 'DontSaveSensitive' as const,
          scopes: [{ id: 'Package', name: 'Package', path: 'Package', kind: 'package' as const }],
          systemVariables: [],
          projectParameters: [],
          packageParameters: [],
          variables: []
        })),
        registerDirtyDocument: (doc, onSave) => studio.registerDirtyDocument(doc, onSave),
        markDocumentClean: id => studio.markDocumentClean(id),
        confirmDirtyDocument
      })
      cleanups.push(() => { store.dispose(); studio.dispose() })

      await store.bindTarget({ projectId: 'proj-1', packageId: 'pkg-1', packageName: 'Main.dtsx' }, { skipConfirm: true })
      await store.load('proj-1', 'pkg-1', 'Main.dtsx')
      store.addVariable('pkg-1')
      expect(store.isDirty('pkg-1')).toBe(true)

      // Start binding to pkg-2 (awaits confirmDirtyDocument)
      const slowBind = store.bindTarget({ projectId: 'proj-1', packageId: 'pkg-2', packageName: 'Second.dtsx' })
      // Concurrently rebind directly to pkg-3 (skipConfirm)
      expect(await store.bindTarget({ projectId: 'proj-1', packageId: 'pkg-3', packageName: 'Third.dtsx' }, { skipConfirm: true })).toBe(true)
      expect(store.boundTarget?.packageId).toBe('pkg-3')

      // Resolving the stale first confirmation must NOT overwrite pkg-3!
      resolveConfirm(true)
      expect(await slowBind).toBe(false)
      expect(store.boundTarget?.packageId).toBe('pkg-3')
    })

    it.each(['save', 'discard', 'cancel', 'switch'] as const)('shows the package asked for over the open one that unsaved edits held back (%s)', async answer => {
      const studio = createStudio()
      const target = (packageId: string) => ({ projectId: 'proj-1', packageId, packageName: `${packageId}.dtsx` })
      const read = vi.fn(async () => ({
        packageId: '', packageName: '', protectionLevel: 'DontSaveSensitive' as const, scopes: [{ id: 'Package', name: 'Package', path: 'Package', kind: 'package' as const }],
        systemVariables: [], projectParameters: [], packageParameters: [], variables: []
      }))
      const store: VariablesSessionStore = new VariablesSessionStore({
        loadVariables: read, saveVariables: read, registerDirtyDocument: (doc, onSave) => studio.registerDirtyDocument(doc, onSave), markDocumentClean: id => studio.markDocumentClean(id),
        confirmDirtyDocument: async () => {
          if (answer === 'cancel') return false
          if (answer === 'switch') store.followActivePackage(target('D'))
          return answer === 'discard' || store.save('A')
        }
      })
      cleanups.push(() => { store.dispose(); studio.dispose() })
      store.followActivePackage(target('A'))
      await store.load('proj-1', 'A', 'A.dtsx')
      store.addVariable('A')
      expect(store.followActivePackage(target('B'))).toBe(false)

      const shown = { save: 'C', discard: 'C', cancel: 'A', switch: 'D' }[answer]
      expect(await store.bindTarget(target('C'))).toBe(shown === 'C')
      expect(store.boundTarget?.packageId).toBe(shown)
      if (answer !== 'cancel') return
      // The question put nothing aside for good: once the edits are saved, the pane follows the open package.
      await store.save('A')
      expect(store.boundTarget?.packageId).toBe('B')
    })
  })

  describe('Round 1 review regressions (secrets, races, unmount survival, silent hydration, clean removal)', () => {
    it('ProjectParamsSessionStore scrubs staged secret slots on clearRowSecret, removeRow, sensitive->false, rename+restage, and mid-flight dispose (#1)', async () => {
      const studio = createStudio()
      const setSecretCalls: { secretName: string; value: string }[] = []
      let holdNextSecret: (() => void) | null = null
      const setSecret = vi.fn(async (input: { readonly secretName: string; readonly value: string }) => {
        setSecretCalls.push({ secretName: input.secretName, value: input.value })
        if (holdNextSecret) {
          await new Promise<void>(res => {
            const done = holdNextSecret!
            holdNextSecret = null
            setTimeout(() => { done(); res() }, 0)
          })
        }
        return true
      })
      const loadParams = vi.fn(async () => ({
        projectKey: 'proj-1',
        protectionLevel: 'EncryptSensitiveWithPassword' as const,
        requiresPassword: true,
        locked: false,
        parameters: [
          { id: '{P1}', name: 'SecretA', dataType: 18, dataTypeName: 'String', value: null, sensitive: true, required: false, hasValue: false, description: '' },
          { id: '{P2}', name: 'SecretB', dataType: 18, dataTypeName: 'String', value: null, sensitive: true, required: false, hasValue: false, description: '' },
          { id: '{P3}', name: 'SecretC', dataType: 18, dataTypeName: 'String', value: null, sensitive: true, required: false, hasValue: false, description: '' },
          { id: '{P4}', name: 'SecretD', dataType: 18, dataTypeName: 'String', value: null, sensitive: true, required: false, hasValue: false, description: '' }
        ]
      }))
      const store = new ProjectParamsSessionStore({
        loadParams,
        saveParams: vi.fn(async () => loadParams()),
        setSecret,
        registerDirtyDocument: (doc, onSave) => studio.registerDirtyDocument(doc, onSave),
        markDocumentClean: id => studio.markDocumentClean(id)
      })
      cleanups.push(() => { store.dispose(); studio.dispose() })

      await store.load('proj-1', 'SalesEtl')
      const rows = store.get('proj-1')!.rows

      // 1. clearRowSecret scrubs staged slot
      await store.stageSecret('proj-1', rows[0]!.localKey, 'val-a')
      store.clearRowSecret('proj-1', rows[0]!.localKey)
      expect(setSecretCalls).toContainEqual({ secretName: 'SecretA', value: '' })

      // 2. removeRow scrubs staged slot
      await store.stageSecret('proj-1', rows[1]!.localKey, 'val-b')
      store.removeRow('proj-1', rows[1]!.localKey)
      expect(setSecretCalls).toContainEqual({ secretName: 'SecretB', value: '' })

      // 3. updateRow sensitive: true -> false scrubs staged slot
      await store.stageSecret('proj-1', rows[2]!.localKey, 'val-c')
      store.updateRow('proj-1', rows[2]!.localKey, { sensitive: false })
      expect(setSecretCalls).toContainEqual({ secretName: 'SecretC', value: '' })
      expect(store.get('proj-1')!.rows.find(r => r.localKey === rows[2]!.localKey)?.secretStaged).toBe(false)

      // 4. rename + re-stage scrubs previous stagedSecretName
      await store.stageSecret('proj-1', rows[3]!.localKey, 'val-d1')
      store.updateRow('proj-1', rows[3]!.localKey, { name: 'SecretD_Renamed' })
      await store.stageSecret('proj-1', rows[3]!.localKey, 'val-d2')
      expect(setSecretCalls).toContainEqual({ secretName: 'SecretD', value: '' })

      // A value goes into the slot of the name, which a parameter renamed since the last save still has.
      const added = store.addRow('proj-1')!
      const staged = setSecretCalls.length
      for (const [name, error] of [
        ['secretd', 'secretd still belongs to SecretD_Renamed until Project.params is saved. Save it first, then set the secret value.'],
        ['SecretD_Renamed', 'Another parameter has the name SecretD_Renamed. Rename one of them before setting the secret value.']
      ] as const) {
        store.updateRow('proj-1', added, { name, sensitive: true })
        expect(await store.stageSecret('proj-1', added, 'val-new')).toBe(false)
        expect(store.get('proj-1')!.error).toBe(error)
      }
      expect(setSecretCalls).toHaveLength(staged)
      store.removeRow('proj-1', added)

      // 5. disposeProject while stageSecret is in flight scrubs the newly staged slot immediately on resolve
      let resolveInFlight!: (v: boolean) => void
      const blockingSetter = vi.fn(() => new Promise<boolean>(res => { resolveInFlight = res }))
      const inFlightPromise = store.stageSecret('proj-1', rows[3]!.localKey, 'val-inflight', { setSecret: blockingSetter })
      store.disposeProject('proj-1')
      resolveInFlight(true)
      expect(await inFlightPromise).toBe(false)
      expect(blockingSetter).toHaveBeenLastCalledWith(expect.objectContaining({
        projectId: 'proj-1',
        secretName: 'SecretD_Renamed',
        value: ''
      }))
    })

    it('ScriptEditorTab.handleSetTier updates ScriptSessionStore even if unmounted mid-flight, and closes orphaned session if disposed (#3, #6, #9)', async () => {
      const fake = createFakeMonaco()
      const studio = createStudio()
      let resolveTier!: (val: { ok: true; value: SsisScriptEditorSession }) => void
      const api = createScriptApiMock({
        setScriptTier: vi.fn(() => new Promise<{ ok: true; value: SsisScriptEditorSession }>(res => {
          resolveTier = res
        }))
      })
      const store = new ScriptSessionStore({
        monaco: fake.monaco as unknown as typeof import('monaco-editor/editor/editor.api.js'),
        api,
        registerDirtyDocument: (doc, onSave) => studio.registerDirtyDocument(doc, onSave),
        markDocumentClean: id => studio.markDocumentClean(id)
      })
      cleanups.push(() => { store.dispose(); studio.dispose() })

      const sessA = makeScriptSession({ sessionId: 'sess-tier-a', sourcePath: 'Scripts/TierRace', scriptName: 'TierRace', tier: 'tierA' })
      const key = scriptSessionKey('proj-1', 'Scripts/TierRace')

      // #6: silent ensureSession does not notify subscribers synchronously during render
      store.ensureSession(sessA, { api })
      const sub = vi.fn()
      store.subscribe(key, sub)
      store.ensureSession(sessA, { api, silent: true })
      expect(sub).not.toHaveBeenCalled()

      // #9: removing a dirty file from session.files calls markDocumentClean
      const extraFile = {
        projectId: 'proj-1',
        projectName: 'SalesEtl',
        relativePath: 'Helper.cs',
        displayPath: 'Helper.cs',
        language: 'csharp' as const,
        content: 'class Helper {}',
        readOnly: false,
        isSharedLibrary: false
      }
      store.updateSessionInPlace(key, { ...sessA, files: [...sessA.files, extraFile] })
      const helperKey = scriptFileKey('proj-1', 'Helper.cs')
      const helperModel = store.get(key)!.models.get(helperKey)! as unknown as { pushUndoEdit(s: string): void }
      helperModel.pushUndoEdit('class Helper { int x; }')
      expect(studio.getSnapshot().dirtyDocuments.some(d => d.id === `ssis-script:sess-tier-a:${helperKey}`)).toBe(true)
      store.updateSessionInPlace(key, sessA)
      expect(studio.getSnapshot().dirtyDocuments.some(d => d.id === `ssis-script:sess-tier-a:${helperKey}`)).toBe(false)

      // #3: Unmount ScriptEditorTab while setScriptTier is in flight -> store still updates in place!
      const workbenchStub = {
        monaco: fake.monaco,
        ssisStudio: studio,
        ssisDocuments: { scripts: store, updateScriptSession: vi.fn((k: string, next: SsisScriptEditorSession) => store.updateSessionInPlace(k, next)) },
        theme: { getSnapshot: () => ({ active: { id: 'dark' } }), subscribe: () => () => {} },
        settings: { getSnapshot: () => ({}), subscribe: () => () => {} },
        editorOptions: () => ({})
      } as unknown as import('../src/renderer/src/core/workbench').Workbench

      const mounted = mountReact(createElement(WorkbenchProvider, {
        workbench: workbenchStub,
        children: createElement(ScriptEditorTab, { session: sessA, sessionStore: store, api, onTrustWorkspace: () => {} })
      }))
      await flushMicrotasks(4)

      const tierBBtn = [...mounted.host.querySelectorAll('button')].find(b => b.textContent?.includes('Tier B')) as HTMLButtonElement
      expect(tierBBtn).toBeTruthy()
      act(() => { tierBBtn.click() })
      await flushMicrotasks(2)
      mounted.unmount()

      const nextTierB = makeScriptSession({ sessionId: 'sess-tier-b-new', sourcePath: 'Scripts/TierRace', scriptName: 'TierRace', tier: 'tierB' })
      await act(async () => { resolveTier({ ok: true, value: nextTierB }) })
      await flushMicrotasks(4)
      expect(store.get(key)?.session.sessionId).toBe('sess-tier-b-new')
      expect(store.get(key)?.session.tier).toBe('tierB')

      // And if explicitly disposed while setScriptTier is in flight, closeScriptSession cleans up the newly minted session!
      const mounted2 = mountReact(createElement(WorkbenchProvider, {
        workbench: workbenchStub,
        children: createElement(ScriptEditorTab, { session: nextTierB, sessionStore: store, api, onTrustWorkspace: () => {} })
      }))
      await flushMicrotasks(4)
      const tierABtn = [...mounted2.host.querySelectorAll('button')].find(b => b.textContent?.includes('Tier A')) as HTMLButtonElement
      act(() => { tierABtn.click() })
      await flushMicrotasks(2)
      mounted2.unmount()
      store.disposeSession(key, { closeMainSession: false })

      const orphanTierA = makeScriptSession({ sessionId: 'sess-orphan-a', sourcePath: 'Scripts/TierRace', scriptName: 'TierRace', tier: 'tierA' })
      await act(async () => { resolveTier({ ok: true, value: orphanTierA }) })
      await flushMicrotasks(4)
      expect(api.closeScriptSession).toHaveBeenCalledWith({ sessionId: 'sess-orphan-a' })
    })

    it('SemanticDiffView commits context & initialTarget diff to store even when unmounted mid-flight so remount never blanks (#4)', async () => {
      const store = new SemanticDiffSessionStore()
      cleanups.push(() => store.dispose())

      let resolveCtx!: (val: unknown) => void
      let resolveCompare!: (val: unknown) => void
      const onGetContext = vi.fn(() => new Promise(res => { resolveCtx = res }))
      const onCompare = vi.fn(() => new Promise(res => { resolveCompare = res }))
      const workspace: SsisWorkspaceSnapshot = {
        kind: 'solution',
        solutionId: 'sol-1',
        name: 'Sales.sln',
        displayLocation: '/repo/Sales.sln',
        trusted: true,
        vaultAvailable: false,
        hostState: { supported: false, status: 'stopped' },
        projects: []
      }
      const onListBranchFiles = vi.fn(async () => ({ baseBranch: 'main', targetBranch: 'feat', mergeBaseSha: 'abc', files: [] })) as never
      const onLoadPr = vi.fn(async () => ({})) as never

      // Mount and unmount BEFORE onGetContext resolves!
      const first = mountReact(createElement(SemanticDiffView, {
        diffId: 'diff-race',
        sessionStore: store,
        workspace,
        visible: true,
        initialTarget: { relativePath: 'Pkg/Main.dtsx' },
        onGetContext: onGetContext as never,
        onListBranchFiles,
        onLoadPr,
        onPickLocalFile: vi.fn(async () => null),
        onCompare: onCompare as never,
        onTrustWorkspace: vi.fn(),
        onUnlockProject: vi.fn()
      }))
      await flushMicrotasks(2)
      expect(onGetContext).toHaveBeenCalledTimes(1)
      first.unmount()

      // Resolve context while unmounted -> persists into store
      await act(async () => {
        resolveCtx({
          isGitRepo: true,
          trusted: true,
          gitAvailable: true,
          ghAvailable: false,
          repoRoot: '/repo',
          currentBranch: 'feat',
          defaultBaseBranch: 'main',
          refs: [{ refName: 'refs/heads/main', shortName: 'main', kind: 'local', isCurrent: false }],
          remotes: [],
          changedFiles: [{ relativePath: 'Pkg/Main.dtsx', repoRelativePath: 'Pkg/Main.dtsx', fileName: 'Main.dtsx', status: 'modified', fileKind: 'dtsx' }]
        })
      })
      await flushMicrotasks(4)
      expect(store.get('diff-race')?.context?.isGitRepo).toBe(true)

      // Remount -> does NOT re-call onGetContext, triggers initialTarget onCompare, unmount mid-compare!
      const second = mountReact(createElement(SemanticDiffView, {
        diffId: 'diff-race',
        sessionStore: store,
        workspace,
        visible: true,
        initialTarget: { relativePath: 'Pkg/Main.dtsx' },
        onGetContext: onGetContext as never,
        onListBranchFiles,
        onLoadPr,
        onPickLocalFile: vi.fn(async () => null),
        onCompare: onCompare as never,
        onTrustWorkspace: vi.fn(),
        onUnlockProject: vi.fn()
      }))
      await flushMicrotasks(4)
      expect(onGetContext).toHaveBeenCalledTimes(1)
      expect(onCompare).toHaveBeenCalledTimes(1)
      second.unmount()

      // Resolve compare while unmounted -> persists diffResult into store
      await act(async () => {
        resolveCompare({
          fileKind: 'dtsx',
          fileStatus: 'modified',
          hintsLoaded: false,
          wasEncrypted: false,
          locked: false,
          addedCount: 1,
          modifiedCount: 0,
          removedCount: 0,
          items: [{ id: 'i1', category: 'controlFlow', name: 'MidFlight Task', changeKind: 'added', objectType: 'ExecuteSql', parentId: null, canvasNodeId: null, summary: 'Added', properties: [] }],
          controlFlowCanvas: null,
          dataFlowCanvases: [],
          codeDocument: null
        })
      })
      await flushMicrotasks(4)
      expect(store.get('diff-race')?.diffResult?.items[0]?.name).toBe('MidFlight Task')

      // Third remount immediately renders the persisted result with ZERO extra calls!
      const third = mountReact(createElement(SemanticDiffView, {
        diffId: 'diff-race',
        sessionStore: store,
        workspace,
        visible: true,
        initialTarget: { relativePath: 'Pkg/Main.dtsx' },
        onGetContext: onGetContext as never,
        onListBranchFiles,
        onLoadPr,
        onPickLocalFile: vi.fn(async () => null),
        onCompare: onCompare as never,
        onTrustWorkspace: vi.fn(),
        onUnlockProject: vi.fn()
      }))
      await flushMicrotasks(4)
      expect(third.host.textContent).toContain('MidFlight Task')
      expect(onGetContext).toHaveBeenCalledTimes(1)
      expect(onCompare).toHaveBeenCalledTimes(1)
      third.unmount()
    })

    it('SsisScriptEditorHost.openScript captures epochs before first await and aborts if closeSessionsForProject runs during stat/realpath (#7)', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'varia-pr3-epoch-'))
      cleanups.push(() => rm(workDir, { recursive: true, force: true }))
      const canonicalRoot = realpathSync.native(workDir)
      const dir = join(canonicalRoot, 'ScriptEpoch')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'ScriptMain.cs'), 'class ScriptEpoch {}\n', 'utf8')

      const request = vi.fn(async () => ({ sessionId: 'should-never-open', version: 1, fileCount: 1, sharedLibraryCount: 0, referenceCount: 0, referenceNames: [] }))
      const host = new SsisScriptEditorHost({
        scriptLang: {
          state: { status: 'ready', generation: 1, pid: 100, runtime: '.NET 11', platform: 'win' },
          request: request as never
        },
        registry: { get: () => ({ id: 'proj-1', canonicalRoot, name: 'Test', kind: 'solution' } as never) },
        trust: { isTrusted: async () => true }
      })
      cleanups.push(() => { host.reset() })

      // Start openScript and immediately call closeSessionsForProject synchronously (while canonicalizeWorkspaceRoot/stat awaits!)
      const opening = host.openScript({ projectId: 'proj-1', sourcePath: 'ScriptEpoch', scriptName: 'ScriptEpoch' })
      host.closeSessionsForProject('proj-1')
      await expect(opening).rejects.toThrow(/closed while opening/i)
      expect(request).not.toHaveBeenCalled()
    })
  })
})
