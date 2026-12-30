// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { modifiedPane } from './fixtures/diff-pane'
import { stylesheetRules } from './fixtures/css-rules'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { ExecutionOutputDock } from '../src/renderer/src/ssis-studio/RunBar'
import ExecutionOutputLog from '../src/renderer/src/ssis-studio/ExecutionOutputLog'
import DataViewerPanel from '../src/renderer/src/ssis-studio/DataViewerPanel'
import ConnectionManagersTray from '../src/renderer/src/ssis-studio/ConnectionManagersTray'
import SchemaPropagationDrawer from '../src/renderer/src/ssis-studio/SchemaPropagationDrawer'
import ScriptEditorTab from '../src/renderer/src/ssis-studio/ScriptEditorTab'
import SemanticDiffView from '../src/renderer/src/ssis-studio/SemanticDiffView'
import Toolbox from '../src/renderer/src/ssis-studio/canvas/Toolbox'
import DataFlowToolbox from '../src/renderer/src/ssis-studio/canvas/DataFlowToolbox'
import ColumnLineagePanel from '../src/renderer/src/ssis-studio/canvas/ColumnLineagePanel'
import PortabilityDrawer from '../src/renderer/src/ssis-studio/PortabilityDrawer'
import CanvasBindingDrawer from '../src/renderer/src/ssis-studio/layout/CanvasBindingDrawer'
import { useFlexPanes, type ManagedFlexPane } from '../src/renderer/src/ssis-studio/layout/useFlexPanes'
import JobStepsFlow from '../src/renderer/src/agent/JobStepsFlow'
import { SplitSash } from '../src/renderer/src/kit/ResizableSplit'
import type { SplitSizeBounds } from '../src/renderer/src/kit/resizable-split'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { newStepDraft } from '../src/shared/agent/steps'
import type { SsisSchemaPropagationPlanDto } from '../src/shared/ssis-studio/dataflow'
import type { SsisScriptEditorSession } from '../src/shared/ssis-studio/script-lang'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import type { SsisSemanticDiffResultDto } from '../src/shared/ssis-studio/diff'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  cleanups.splice(0).forEach(fn => fn())
})

function mount(element: ReturnType<typeof createElement>, parent: HTMLElement = document.body): {
  host: HTMLElement
  rerender: (next: ReturnType<typeof createElement>) => void
  unmount: () => void
} {
  const host = parent.ownerDocument.createElement('div')
  parent.append(host)
  const root: Root = createRoot(host)
  act(() => { root.render(element) })
  let unmounted = false
  const unmount = () => {
    if (unmounted) return
    unmounted = true
    act(() => { root.unmount() })
    host.remove()
  }
  cleanups.unshift(unmount)
  return {
    host,
    rerender: next => { act(() => { root.render(next) }) },
    unmount
  }
}

function setClientSize(el: Element, width: number, height: number): void {
  Object.defineProperty(el, 'clientWidth', { value: width, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: height, configurable: true })
}

function pressKey(el: Element, key: string, shiftKey = false): void {
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }))
  })
}

function dblClick(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
  })
}

const samplePlan: SsisSchemaPropagationPlanDto = {
  refreshedComponentId: 'comp-src',
  refreshedComponentName: 'OLE DB Source',
  safeCount: 1,
  warningCount: 0,
  breakingCount: 0,
  totalCount: 1,
  hasCycles: false,
  cycleComponentIds: [],
  warnings: [],
  changes: [
    {
      changeId: 'chg-1',
      hopOrder: 1,
      componentId: 'comp-dest',
      componentName: 'OLE DB Dest',
      componentKind: 'oledbDestination',
      componentRole: 'Destination',
      changeKind: 'syncInputColumn',
      severity: 'safe',
      lineageId: '1001',
      columnName: 'Amount',
      targetCollection: 'inputColumn',
      beforeType: 'DT_I4',
      afterType: 'DT_I8',
      summary: 'Update input column type',
      canApply: true,
      defaultSelected: true
    }
  ]
}

const sampleScriptSession: SsisScriptEditorSession = {
  sessionId: 'script-sess-1',
  projectId: 'proj-1',
  packageId: 'pkg-1',
  packageName: 'LoadSales.dtsx',
  targetId: 'exec-1',
  scriptName: 'ScriptTask_1',
  kind: 'scriptTask',
  sourcePath: 'Scripts/ScriptTask_1',
  tier: 'tierA',
  targetServerVersion: 'SQLServer2022',
  version: 1,
  trusted: true,
  isLinked: false,
  referenceCount: 4,
  referenceNames: [],
  sharedLibraries: [],
  files: [
    {
      projectId: 'primary',
      projectName: 'ScriptTask_1',
      relativePath: 'ScriptMain.cs',
      displayPath: 'Scripts/ScriptTask_1/ScriptMain.cs',
      language: 'csharp',
      readOnly: false,
      isSharedLibrary: false,
      content: 'public class ScriptMain { public void Main() {} }'
    }
  ]
}

const sampleWorkspace: SsisWorkspaceSnapshot = {
  kind: 'solution',
  solutionId: 'sol-1',
  name: 'Sales.sln',
  displayLocation: 'Sales',
  trusted: true,
  vaultAvailable: true,
  hostState: { status: 'ready', supported: true },
  projects: []
}

const sampleDiffResult: SsisSemanticDiffResultDto = {
  fileKind: 'dtsx',
  fileStatus: 'modified',
  relativePath: 'SalesEtl/LoadSales.dtsx',
  beforeLabel: 'HEAD',
  afterLabel: 'Working Tree',
  addedCount: 1,
  modifiedCount: 1,
  removedCount: 0,
  wasEncrypted: false,
  hintsLoaded: false,
  locked: false,
  lockedCode: null,
  lockedMessage: null,
  codeDocument: null,
  items: [
    {
      id: 'item-1',
      category: 'controlFlow',
      changeKind: 'modified',
      name: 'Prepare Staging',
      objectType: 'Execute SQL Task',
      summary: 'SqlStatementSource changed',
      canvasNodeId: 'exec-1',
      parentId: null,
      dataFlowTaskId: null,
      properties: [
        {
          path: 'SqlStatementSource',
          label: 'SqlStatementSource',
          changeKind: 'modified',
          beforeValue: 'TRUNCATE TABLE staging.Sales',
          afterValue: 'DELETE FROM staging.Sales',
          isSensitive: false,
          isCodeLike: true,
          language: 'sql'
        }
      ]
    }
  ],
  controlFlowCanvas: {
    nodes: [
      {
        id: 'exec-1',
        name: 'Prepare Staging',
        kind: 'executeSql',
        creationName: 'Microsoft.ExecuteSQLTask',
        isContainer: false,
        parentId: null,
        disabled: false,
        diffStatus: 'modified'
      }
    ],
    edges: [],
    overlays: { 'exec-1': 'modified' }
  },
  dataFlowCanvases: []
}

function makeFakeMonaco() {
  const createCalls: Array<{ readonly container: HTMLElement; readonly options: Record<string, unknown> }> = []
  const layoutSpy = vi.fn()
  const models = new Map<string, {
    uri: { toString(): string }
    getValue(): string
    setValue(v: string): void
    getVersionId(): number
    isDisposed(): boolean
    dispose(): void
    onDidChangeContent(cb: () => void): { dispose(): void }
    getWordUntilPosition(): { startColumn: number; endColumn: number }
  }>()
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
        const m = {
          uri,
          getValue: () => text,
          setValue: (v: string) => { text = v },
          getVersionId: () => 1,
          isDisposed: () => disposed,
          dispose: () => { disposed = true; models.delete(uri.toString()) },
          onDidChangeContent: () => ({ dispose: () => {} }),
          getWordUntilPosition: () => ({ startColumn: 1, endColumn: 1 })
        }
        models.set(uri.toString(), m)
        return m
      },
      setModelMarkers: () => {},
      create: (container: HTMLElement, options: Record<string, unknown>) => {
        createCalls.push({ container, options })
        let activeModel: unknown = options.model ?? null
        return {
          getModel: () => activeModel,
          setModel: (m: unknown) => { activeModel = m },
          updateOptions: () => {},
          layout: layoutSpy,
          getPosition: () => ({ lineNumber: 1, column: 1 }),
          setPosition: () => {},
          revealPositionInCenter: () => {},
          focus: () => {},
          onDidChangeCursorPosition: () => ({ dispose: () => {} }),
          addAction: () => ({ dispose: () => {} }),
          dispose: () => {}
        }
      },
      createDiffEditor: (_container: HTMLElement, options: Record<string, unknown>) => {
        createCalls.push({ container: _container, options })
        return {
          createViewModel: () => ({ dispose: () => {} }),
          getModifiedEditor: () => modifiedPane().editor,
          getOriginalEditor: () => ({ updateOptions: () => {} }),
          setModel: () => {},
          updateOptions: () => {},
          layout: layoutSpy,
          dispose: () => {}
        }
      }
    },
    languages: {
      registerCompletionItemProvider: () => ({ dispose: () => {} }),
      registerHoverProvider: () => ({ dispose: () => {} })
    }
  }
  return { monaco, createCalls, layoutSpy }
}

describe('SSIS Studio horizontal ResizableDock surfaces', () => {
  it('ExecutionOutputDock resizes via keyboard, persists under varia.split.ssis.pkg.outputDock, resets on dblclick, and keeps height across Output/Problems/Timeline tabs', () => {
    const parent = document.createElement('div')
    setClientSize(parent, 1200, 900)
    document.body.append(parent)
    cleanups.unshift(() => parent.remove())

    const { host } = mount(createElement(ExecutionOutputDock, {
      open: true,
      status: 'idle',
      packageName: 'LoadSales.dtsx',
      entries: [],
      errorCount: 0,
      warningCount: 0,
      droppedCount: 0,
      onClear: () => {},
      onClose: () => {}
    }), parent)

    const sash = host.querySelector<HTMLElement>('[role="separator"]')!
    const dock = host.querySelector<HTMLElement>('.ssis-exec-output-dock')!
    expect(sash).toBeTruthy()
    expect(sash.getAttribute('aria-orientation')).toBe('horizontal')
    expect(dock.classList.contains('varia-split-dock')).toBe(true)
    expect(dock.style.height).toBe('286px')

    pressKey(sash, 'ArrowUp', true) // +24 -> 310
    pressKey(sash, 'ArrowUp', true) // +24 -> 334
    expect(dock.style.height).toBe('334px')
    expect(localStorage.getItem('varia.split.ssis.pkg.outputDock')).toBe('334')

    // Switch to Timeline tab and back to Problems/Output — height must NOT jump.
    const timelineTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Timeline'))!
    const problemsTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent?.includes('Problems'))!
    act(() => { timelineTab.click() })
    expect(dock.classList.contains('is-timeline')).toBe(true)
    expect(dock.style.height).toBe('334px')

    act(() => { problemsTab.click() })
    expect(dock.style.height).toBe('334px')

    dblClick(sash)
    expect(dock.style.height).toBe('286px')
    expect(localStorage.getItem('varia.split.ssis.pkg.outputDock')).toBe('286')
  })

  it('ExecutionOutputLog observes resize via windowOf(el) and cancels rAF on the originating window', () => {
    const childDoc = document.implementation.createHTMLDocument('Popout')
    const observed: Element[] = []
    let disconnected = 0
    class ChildResizeObserver {
      observe(el: Element) { observed.push(el) }
      unobserve() {}
      disconnect() { if (observed.length) disconnected++ }
    }
    const raf = vi.fn(() => 42)
    const caf = vi.fn()
    const childWin: Record<string, unknown> = {
      document: childDoc,
      closed: false,
      ResizeObserver: ChildResizeObserver,
      HTMLElement: window.HTMLElement,
      HTMLIFrameElement: window.HTMLIFrameElement,
      Element: window.Element,
      Node: window.Node,
      Document: window.Document,
      ShadowRoot: window.ShadowRoot ?? class ShadowRoot {},
      Window: window.Window,
      Event: window.Event,
      CustomEvent: window.CustomEvent,
      getComputedStyle: window.getComputedStyle.bind(window),
      requestAnimationFrame: raf,
      cancelAnimationFrame: caf
    }
    Object.defineProperty(childDoc, 'defaultView', { value: childWin, configurable: true })

    const { rerender, unmount } = mount(createElement(ExecutionOutputLog, {
      status: 'running',
      packageName: 'LoadSales.dtsx',
      entries: [],
      errorCount: 0,
      warningCount: 0,
      droppedCount: 0,
      onClear: () => {}
    }), childDoc.body)

    // The log's body, and the toolbar and its buttons, which fold by its width.
    expect(observed.some(el => el.classList.contains('ssis-exec-output-body'))).toBe(true)
    expect(observed.some(el => el.classList.contains('ssis-exec-log-toolbar'))).toBe(true)

    rerender(createElement(ExecutionOutputLog, {
      status: 'running',
      packageName: 'LoadSales.dtsx',
      entries: [{ seq: 1, timestamp: '12:00:00', level: 'info', source: 'Pkg', message: 'Started' }],
      errorCount: 0,
      warningCount: 0,
      droppedCount: 0,
      onClear: () => {}
    }))
    expect(raf).toHaveBeenCalled()

    unmount()
    expect(disconnected).toBeGreaterThanOrEqual(2)
    expect(caf).toHaveBeenCalledWith(42)
  })

  it('DataViewerPanel resizes via keyboard and persists under varia.split.ssis.pkg.dataViewer', () => {
    const parent = document.createElement('div')
    setClientSize(parent, 1200, 900)
    document.body.append(parent)
    cleanups.unshift(() => parent.remove())

    const { host } = mount(createElement(DataViewerPanel, {
      open: true,
      packageName: 'LoadSales.dtsx',
      executionActive: false,
      attachedSpecs: [],
      liveViewers: {},
      onControl: async () => {},
      onExport: async () => null,
      onClose: () => {}
    }), parent)

    const sash = host.querySelector<HTMLElement>('[role="separator"]')!
    const panel = host.querySelector<HTMLElement>('.ssis-dv-panel')!
    expect(sash.getAttribute('aria-orientation')).toBe('horizontal')
    expect(panel.classList.contains('varia-split-dock')).toBe(true)
    expect(panel.style.height).toBe('310px')

    pressKey(sash, 'ArrowUp', true)
    expect(panel.style.height).toBe('334px')
    expect(localStorage.getItem('varia.split.ssis.pkg.dataViewer')).toBe('334')

    dblClick(sash)
    expect(panel.style.height).toBe('310px')
  })

  it('ConnectionManagersTray resizes when expanded and hides sash without mutating localStorage when collapsed', () => {
    const parent = document.createElement('div')
    setClientSize(parent, 1200, 900)
    document.body.append(parent)
    cleanups.unshift(() => parent.remove())

    const baseProps = {
      connections: [],
      testResults: {},
      testingIds: new Set<string>(),
      trusted: true,
      loading: false,
      onOpenStudioTab: () => {},
      onNewConnection: () => {},
      onEditConnection: () => {},
      onTestConnection: () => {},
      onTestAll: () => {},
      onOpenExpression: () => {},
      onOpenInSqlWorkbench: () => {}
    }

    const { host, rerender } = mount(createElement(ConnectionManagersTray, { ...baseProps, collapsed: false }), parent)
    const sash = host.querySelector<HTMLElement>('[role="separator"]')!
    const tray = host.querySelector<HTMLElement>('.ssis-conn-tray')!
    expect(tray.style.height).toBe('158px')

    pressKey(sash, 'ArrowUp', true) // 182
    pressKey(sash, 'ArrowUp', true) // 206
    expect(tray.style.height).toBe('206px')
    expect(localStorage.getItem('varia.split.ssis.connTray')).toBe('206')

    // Collapse -> sash hidden, inline height omitted, .is-collapsed active, localStorage untouched.
    rerender(createElement(ConnectionManagersTray, { ...baseProps, collapsed: true }))
    expect(host.querySelector('[role="separator"]')).toBeNull()
    expect(tray.classList.contains('is-collapsed')).toBe(true)
    expect(tray.style.height).toBe('')
    expect(localStorage.getItem('varia.split.ssis.connTray')).toBe('206')

    // Expand again -> restores 206px.
    rerender(createElement(ConnectionManagersTray, { ...baseProps, collapsed: false }))
    expect(host.querySelector('[role="separator"]')).toBeTruthy()
    expect(tray.style.height).toBe('206px')
  })

  it('SchemaPropagationDrawer resizes via ResizableDock with ssis-prop-drawer-sash and persists under varia.split.ssis.df.schemaProp', () => {
    const parent = document.createElement('div')
    setClientSize(parent, 1200, 900)
    document.body.append(parent)
    cleanups.unshift(() => parent.remove())

    const { host } = mount(createElement(SchemaPropagationDrawer, {
      plan: samplePlan,
      applying: false,
      error: '',
      onApply: () => {},
      onClose: () => {},
      onFocusComponent: () => {}
    }), parent)

    const sash = host.querySelector<HTMLElement>('[role="separator"]')!
    const drawer = host.querySelector<HTMLElement>('.ssis-prop-drawer')!
    expect(sash.classList.contains('ssis-prop-drawer-sash')).toBe(true)
    expect(sash.getAttribute('aria-orientation')).toBe('horizontal')
    expect(drawer.style.height).toBe('300px')

    pressKey(sash, 'ArrowUp', true)
    expect(drawer.style.height).toBe('324px')
    expect(localStorage.getItem('varia.split.ssis.df.schemaProp')).toBe('324')

    dblClick(sash)
    expect(drawer.style.height).toBe('300px')
  })
})

describe('SSIS Studio vertical rails, ScriptEditorTab, SemanticDiffView & scoped CanvasBindingDrawer', () => {
  it('ScriptEditorTab wires dual vertical rails, bottom ResizableDock, automaticLayout: false, and observeResize Monaco layout()', async () => {
    const { monaco, createCalls, layoutSpy } = makeFakeMonaco()
    const resizeCallbacks: Array<() => void> = []
    class MockRO {
      constructor(cb: () => void) { resizeCallbacks.push(cb) }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', MockRO)

    const studioSnap = { sharedScripts: [], workspace: sampleWorkspace }
    const fakeWorkbench = {
      monaco,
      editorOptions: undefined,
      settings: undefined,
      ssisStudio: {
        subscribe: () => () => {},
        getSnapshot: () => studioSnap
      },
      ssisScripts: undefined
    }

    const { host } = mount(createElement(
      WorkbenchProvider,
      {
        workbench: fakeWorkbench as never,
        children: createElement(ScriptEditorTab, {
          session: sampleScriptSession,
          api: {
            updateScriptDocument: async () => ({ ok: true, value: undefined }),
            saveScriptFile: async () => ({ ok: true, value: undefined }),
            scriptDiagnostics: async () => ({ ok: true, value: { items: [], truncated: false } }),
            scriptComplete: async () => ({ ok: true, value: { items: [], isIncomplete: false } }),
            scriptHover: async () => ({ ok: true, value: { found: false } }),
            scriptDefinition: async () => ({ ok: true, value: { found: false } }),
            buildScriptTierA: async () => ({ ok: true, value: { ok: true, durationMs: 10, diagnostics: [], warnings: [], stdout: '', stderr: '' } }),
            buildScriptTierB: async () => ({ ok: true, value: { ok: true, durationMs: 10, diagnostics: [], warnings: [], stdout: '', stderr: '' } }),
            setScriptTier: async () => ({ ok: true, value: sampleScriptSession }),
            closeScriptSession: async () => ({ ok: true, value: undefined }),
            scanScriptContract: async () => ({ ok: true, value: { isShared: false, variables: [], inputColumns: [], outputColumns: [] } as never }),
            updateScriptBindings: async () => ({ ok: true, value: undefined }),
            detachSharedScript: async () => ({ ok: true, value: undefined })
          } as never
        })
      }
    ))

    // Monaco created with automaticLayout: false and reacts to ResizeObserver via layout().
    await act(async () => { await Promise.resolve() })
    expect(createCalls.length).toBe(1)
    expect(createCalls[0]!.options.automaticLayout).toBe(false)
    layoutSpy.mockClear()
    act(() => { for (const cb of resizeCallbacks) cb() })
    expect(layoutSpy).toHaveBeenCalled()

    // Files rail sash (left), bottom output sash (horizontal), and inspector rail sash once toggled open.
    const filesSash = host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize Script project files"]')!
    const bottomSash = host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize Script diagnostics and build output"]')!
    expect(filesSash.getAttribute('aria-orientation')).toBe('vertical')
    expect(bottomSash.getAttribute('aria-orientation')).toBe('horizontal')

    const filesAside = host.querySelector<HTMLElement>('.ssis-script-files')!
    expect(filesAside.style.width).toBe('224px')
    pressKey(filesSash, 'ArrowRight', true)
    expect(filesAside.style.width).toBe('248px')
    expect(localStorage.getItem('varia.split.ssis.script.files')).toBe('248')

    const bottomDock = host.querySelector<HTMLElement>('.ssis-script-bottom')!
    expect(bottomDock.style.height).toBe('168px')
    pressKey(bottomSash, 'ArrowUp', true)
    expect(bottomDock.style.height).toBe('192px')
    expect(localStorage.getItem('varia.split.ssis.script.bottom')).toBe('192')

    // Inspector slot starts hidden (still mounted); opening it reveals the right vertical sash.
    const slot = host.querySelector<HTMLElement>('.ssis-script-inspector-slot')!
    expect(slot.hidden).toBe(true)
    expect(host.querySelector('[role="separator"][aria-label="Resize Script Binding Inspector"]')).toBeNull()

    const bindingsBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Bindings'))!
    act(() => { bindingsBtn.click() })
    expect(slot.hidden).toBe(false)
    expect(slot.style.width).toBe('304px')

    const inspSash = host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize Script Binding Inspector"]')!
    expect(inspSash.getAttribute('aria-orientation')).toBe('vertical')
    pressKey(inspSash, 'ArrowLeft', true) // right-edge rail grows on ArrowLeft
    expect(slot.style.width).toBe('328px')
    expect(localStorage.getItem('varia.split.ssis.script.bindingInspector')).toBe('328')
    await act(async () => { await Promise.resolve() })
  })

  it('CanvasBindingDrawer renders scoped left-edge sash with right-edge drag polarity and persists under varia.split.ssis.canvas.bindingDrawer', () => {
    const { host } = mount(createElement(CanvasBindingDrawer, {
      title: 'SharedScript.cs',
      containerWidth: 1100,
      getContainerWidth: () => 1100,
      onClose: () => {},
      children: createElement('div', null, 'Inspector Body')
    }))

    const drawer = host.querySelector<HTMLElement>('.ssis-bp-binding-drawer')!
    const inner = host.querySelector<HTMLElement>('.ssis-bp-binding-drawer-inner')!
    const sash = host.querySelector<HTMLElement>('.ssis-bp-binding-sash')!
    expect(drawer.getAttribute('role')).toBe('complementary')
    expect(inner).toBeTruthy()
    expect(sash.getAttribute('role')).toBe('separator')
    expect(sash.getAttribute('aria-orientation')).toBe('vertical')
    expect(drawer.style.width).toBe('360px')

    // side="right" means ArrowLeft grows the right-anchored overlay drawer.
    pressKey(sash, 'ArrowLeft', true)
    expect(drawer.style.width).toBe('384px')
    expect(localStorage.getItem('varia.split.ssis.canvas.bindingDrawer')).toBe('384')

    dblClick(sash)
    expect(drawer.style.width).toBe('360px')
  })

  it('SemanticDiffView mounts nested ResizableSplits and top ResizableDock preserving landmarks', () => {
    const { host } = mount(createElement(SemanticDiffView, {
      workspace: sampleWorkspace,
      initialResult: sampleDiffResult,
      initialContext: {
        trusted: true,
        isGitRepo: true,
        currentBranch: 'main',
        defaultBaseRef: 'HEAD',
        refs: ['main'],
        changedFiles: [
          { relativePath: 'SalesEtl/LoadSales.dtsx', fileName: 'LoadSales.dtsx', status: 'modified', fileKind: 'dtsx' }
        ]
      } as never
    }))

    const filesAside = host.querySelector<HTMLElement>('aside[aria-label="Changed SSIS files"]')!
    expect(filesAside).toBeTruthy()
    expect(filesAside.classList.contains('ssis-diff-files-pane')).toBe(true)
    expect(filesAside.style.width).toBe('248px')

    const filesSash = host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize Changed SSIS files"]')!
    expect(filesSash.getAttribute('aria-orientation')).toBe('vertical')
    pressKey(filesSash, 'ArrowRight', true)
    expect(filesAside.style.width).toBe('272px')
    expect(localStorage.getItem('varia.split.ssis.diff.files')).toBe('272')

    const canvasSection = host.querySelector<HTMLElement>('section.ssis-diff-canvas-section[aria-label="Visual package diff canvas"]')!
    expect(canvasSection).toBeTruthy()
    expect(canvasSection.classList.contains('varia-split-dock')).toBe(true)
    expect(canvasSection.style.height).toBe('230px')

    const canvasSash = host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize Visual package diff canvas"]')!
    expect(canvasSash.getAttribute('aria-orientation')).toBe('horizontal')
    // side="top": ArrowDown grows the top canvas preview.
    pressKey(canvasSash, 'ArrowDown', true)
    expect(canvasSection.style.height).toBe('254px')
    expect(localStorage.getItem('varia.split.ssis.diff.canvas')).toBe('254')

    const inspectorSection = host.querySelector<HTMLElement>('section.ssis-diff-inspector-split[aria-label="Semantic changes and property inspector"]')!
    expect(inspectorSection).toBeTruthy()
    const treePane = inspectorSection.querySelector<HTMLElement>('.ssis-diff-tree-pane')!
    expect(treePane.style.width).toBe('340px')

    const treeSash = inspectorSection.querySelector<HTMLElement>('[role="separator"][aria-label="Resize Semantic changes tree"]')!
    expect(treeSash.getAttribute('aria-orientation')).toBe('vertical')
    pressKey(treeSash, 'ArrowRight', true)
    expect(treePane.style.width).toBe('364px')
    expect(localStorage.getItem('varia.split.ssis.diff.tree')).toBe('364')
  })

  it('Toolbox, DataFlowToolbox, ColumnLineagePanel, and PortabilityDrawer apply controlled width inline to their <aside>', () => {
    const cf = mount(createElement(Toolbox, { width: 290, onInsert: () => {} }))
    expect(cf.host.querySelector<HTMLElement>('aside.ssis-toolbox')!.style.width).toBe('290px')

    const df = mount(createElement(DataFlowToolbox, { width: 276, onInsert: () => {} }))
    expect(df.host.querySelector<HTMLElement>('aside.ssis-toolbox')!.style.width).toBe('276px')

    const lineage = mount(createElement(ColumnLineagePanel, {
      width: 390,
      components: [],
      tracesByLineageId: {},
      diagnostics: [],
      activeLineageId: null,
      selectedComponentId: null,
      onSelectLineage: () => {},
      onFocusComponent: () => {}
    }))
    expect(lineage.host.querySelector<HTMLElement>('aside.ssis-lineage-panel')!.style.width).toBe('390px')

    const port = mount(createElement(PortabilityDrawer, {
      open: true,
      width: 470,
      report: null,
      loading: false,
      packageId: 'pkg-1',
      onReanalyze: () => {},
      onJumpToNode: () => {},
      onClose: () => {}
    }))
    expect(port.host.querySelector<HTMLElement>('aside.ssis-port-drawer')!.style.width).toBe('470px')
  })
})

describe('Single-pass stacked bottom docks & dual rails via useFlexPanes', () => {
  const dataViewerBounds: SplitSizeBounds = { defaultSize: 310, minSize: 160, maxSize: 760, minOtherSize: 160, maxShare: 0.72 }
  const outputDockBounds: SplitSizeBounds = { defaultSize: 286, minSize: 140, maxSize: 720, minOtherSize: 160, maxShare: 0.72 }
  const connTrayBounds: SplitSizeBounds = { defaultSize: 158, minSize: 96, maxSize: 420, minOtherSize: 160, maxShare: 0.45 }
  const toolboxBounds: SplitSizeBounds = { defaultSize: 224, minSize: 168, maxSize: 420, minOtherSize: 280, maxShare: 0.4 }
  const portabilityBounds: SplitSizeBounds = { defaultSize: 410, minSize: 280, maxSize: 680, minOtherSize: 280, maxShare: 0.55 }

  it('keeps primary PixiJS canvas >= 160 px when Data Viewer + Execution Output + Connection Managers Tray are all open, and preserves tray preference on collapse', () => {
    function StackedHarness({ containerHeight, headersHeight }: { readonly containerHeight: number; readonly headersHeight: number }) {
      const [trayCollapsed, setTrayCollapsed] = useState(false)
      const [dvOpen, setDvOpen] = useState(true)
      const panes: readonly ManagedFlexPane<'dataViewer' | 'outputDock' | 'connTray'>[] = [
        { id: 'dataViewer', storageKey: 'ssis.pkg.dataViewer', bounds: dataViewerBounds, open: dvOpen },
        { id: 'outputDock', storageKey: 'ssis.pkg.outputDock', bounds: outputDockBounds, open: true },
        { id: 'connTray', storageKey: 'ssis.connTray', bounds: connTrayBounds, open: true, collapsed: trayCollapsed, collapsedSize: 30 }
      ]
      const docks = useFlexPanes(containerHeight, headersHeight, 160, panes)
      const totalDockHeight = (dvOpen ? docks.dataViewer.size : 0) + docks.outputDock.size + docks.connTray.size
      const remainingCanvas = containerHeight - headersHeight - totalDockHeight
      return createElement('div', { 'data-canvas-height': String(remainingCanvas) },
        createElement('button', { type: 'button', 'data-toggle-tray': '', onClick: () => setTrayCollapsed(v => !v) }, 'Toggle Tray'),
        createElement('button', { type: 'button', 'data-toggle-dv': '', onClick: () => setDvOpen(v => !v) }, 'Toggle DV'),
        createElement(DataViewerPanel, {
          open: dvOpen,
          dockLayout: docks.dataViewer,
          packageName: 'LoadSales.dtsx',
          executionActive: false,
          attachedSpecs: [],
          liveViewers: {},
          onControl: async () => {},
          onExport: async () => null,
          onClose: () => setDvOpen(false)
        }),
        createElement(ExecutionOutputDock, {
          open: true,
          dockLayout: docks.outputDock,
          status: 'idle',
          packageName: 'LoadSales.dtsx',
          entries: [],
          errorCount: 0,
          warningCount: 0,
          droppedCount: 0,
          onClear: () => {},
          onClose: () => {}
        }),
        createElement(ConnectionManagersTray, {
          dockLayout: docks.connTray,
          collapsed: trayCollapsed,
          onToggleCollapse: () => setTrayCollapsed(v => !v),
          connections: [],
          testResults: {},
          testingIds: new Set<string>(),
          trusted: true,
          loading: false,
          onOpenStudioTab: () => {},
          onNewConnection: () => {},
          onEditConnection: () => {},
          onTestConnection: () => {},
          onTestAll: () => {},
          onOpenExpression: () => {},
          onOpenInSqlWorkbench: () => {}
        })
      )
    }

    // Short viewport: 680px total, 110px headers -> 570px available -> 410px dock budget (canvas must be >= 160px).
    const { host, rerender } = mount(createElement(StackedHarness, { containerHeight: 680, headersHeight: 110 }))
    const root = host.firstElementChild as HTMLElement
    expect(Number(root.dataset.canvasHeight)).toBeGreaterThanOrEqual(160)

    // Even in an extreme 420px viewport (sum(minSize) = 396 > 150 budget), short-viewport compression keeps canvas >= 160px.
    rerender(createElement(StackedHarness, { containerHeight: 420, headersHeight: 110 }))
    expect(Number(root.dataset.canvasHeight)).toBeGreaterThanOrEqual(160)

    // In a 900px viewport (790px available -> 630px dock budget), growing Output Dock sheds sibling slack monotonically without mutating siblings' localStorage.
    localStorage.setItem('varia.split.ssis.connTray', '210')
    rerender(createElement(StackedHarness, { containerHeight: 900, headersHeight: 110 }))
    const outputSash = host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize Build & Execution Output"]')!
    const outputDock = host.querySelector<HTMLElement>('.ssis-exec-output-dock')!
    const beforeH = parseInt(outputDock.style.height, 10)
    pressKey(outputSash, 'ArrowUp', true)
    const afterH = parseInt(outputDock.style.height, 10)
    expect(afterH).toBe(beforeH + 24)
    expect(Number(root.dataset.canvasHeight)).toBeGreaterThanOrEqual(160)
    expect(localStorage.getItem('varia.split.ssis.connTray')).toBe('210')

    // Collapsing Connection Managers Tray keeps its localStorage preference intact and frees height for open siblings.
    act(() => { host.querySelector<HTMLButtonElement>('[data-toggle-tray]')!.click() })
    expect(localStorage.getItem('varia.split.ssis.connTray')).toBe('210')
    expect(host.querySelector('.ssis-conn-tray')!.classList.contains('is-collapsed')).toBe(true)
    expect(Number(root.dataset.canvasHeight)).toBeGreaterThanOrEqual(160)
  })

  it('coordinates dual vertical side rails (Toolbox + PortabilityDrawer) keeping primary stage >= 280 px without mutating sibling preferences', () => {
    function DualRailHarness({ containerWidth }: { readonly containerWidth: number }) {
      const [portOpen, setPortOpen] = useState(true)
      const panes: readonly ManagedFlexPane<'cfToolbox' | 'portability'>[] = [
        { id: 'cfToolbox', storageKey: 'ssis.cf.toolbox', bounds: toolboxBounds, open: true },
        { id: 'portability', storageKey: 'ssis.pkg.portability', bounds: portabilityBounds, open: portOpen }
      ]
      const rails = useFlexPanes(containerWidth, 0, 280, panes)
      const stageWidth = containerWidth - rails.cfToolbox.size - (portOpen ? rails.portability.size : 0)
      return createElement('div', { 'data-stage-width': String(stageWidth) },
        createElement('button', { type: 'button', 'data-toggle-port': '', onClick: () => setPortOpen(v => !v) }, 'Toggle Port'),
        createElement(Toolbox, { width: rails.cfToolbox.size, onInsert: () => {} }),
        createElement(SplitSash, {
          side: 'left',
          label: 'Resize SSIS Toolbox',
          value: rails.cfToolbox.size,
          bounds: toolboxBounds,
          effectiveMin: rails.cfToolbox.effectiveMin,
          effectiveMax: rails.cfToolbox.effectiveMax,
          onDragPreview: rails.cfToolbox.onDragPreview,
          onCommit: rails.cfToolbox.onSizeChange,
          onReset: rails.cfToolbox.onSizeReset
        }),
        portOpen && createElement(SplitSash, {
          side: 'right',
          label: 'Resize Portability Report',
          value: rails.portability.size,
          bounds: portabilityBounds,
          effectiveMin: rails.portability.effectiveMin,
          effectiveMax: rails.portability.effectiveMax,
          onDragPreview: rails.portability.onDragPreview,
          onCommit: rails.portability.onSizeChange,
          onReset: rails.portability.onSizeReset
        }),
        createElement(PortabilityDrawer, {
          open: portOpen,
          width: rails.portability.size,
          report: null,
          loading: false,
          packageId: 'pkg-1',
          onReanalyze: () => {},
          onJumpToNode: () => {},
          onClose: () => setPortOpen(false)
        })
      )
    }

    localStorage.setItem('varia.split.ssis.pkg.portability', '450')
    const { host } = mount(createElement(DualRailHarness, { containerWidth: 860 }))
    const root = host.firstElementChild as HTMLElement
    expect(Number(root.dataset.stageWidth)).toBeGreaterThanOrEqual(280)

    const toolboxSash = host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize SSIS Toolbox"]')!
    const toolboxAside = host.querySelector<HTMLElement>('aside.ssis-toolbox')!
    const beforeW = parseInt(toolboxAside.style.width, 10)
    pressKey(toolboxSash, 'ArrowRight', true)
    expect(parseInt(toolboxAside.style.width, 10)).toBe(beforeW + 24)
    expect(Number(root.dataset.stageWidth)).toBeGreaterThanOrEqual(280)
    // Sibling's persisted localStorage preference must stay untouched.
    expect(localStorage.getItem('varia.split.ssis.pkg.portability')).toBe('450')
  })
})

describe('PR 10 CSS cleanup invariants', () => {
  const rules = stylesheetRules()
  const valuesOf = (selector: string, property: string) =>
    rules.filter(r => r.selector === selector && r.at.length === 0).flatMap(r => r.declarations).filter(d => d.property === property).map(d => d.value)

  it('removes fixed dimensions, timeline height overrides, and redundant edge borders on all 14 SSIS surfaces', () => {
    expect(valuesOf('.ssis-exec-output-dock', 'height')).toEqual([])
    expect(valuesOf('.ssis-exec-output-dock', 'border-top')).toEqual([])
    expect(valuesOf('.ssis-exec-output-dock.is-timeline', 'height')).toEqual([])

    expect(valuesOf('.ssis-dv-panel', 'height')).toEqual([])
    expect(valuesOf('.ssis-dv-panel', 'min-height')).toEqual([])
    expect(valuesOf('.ssis-dv-panel', 'max-height')).toEqual([])
    expect(valuesOf('.ssis-dv-panel', 'border-top')).toEqual([])

    expect(valuesOf('.ssis-conn-tray', 'height')).toEqual([])
    expect(valuesOf('.ssis-conn-tray', 'border-top')).toEqual([])
    expect(valuesOf('.ssis-conn-tray.is-collapsed', 'height')).toEqual(['30px'])
    expect(valuesOf('.ssis-conn-tray.is-collapsed', 'border-top')).toEqual(['1px solid var(--varia-panel-border)'])

    expect(valuesOf('.ssis-script-bottom', 'height')).toEqual([])
    expect(valuesOf('.ssis-script-bottom', 'border-top')).toEqual([])
    expect(valuesOf('.ssis-script-monaco', 'min-height')).toEqual(['130px'])
    expect(valuesOf('.ssis-script-split', 'display')).toEqual(['flex'])
    expect(valuesOf('.ssis-script-inspector-slot', 'display')).toEqual(['flex'])
    expect(valuesOf('.ssis-script-files', 'border-right')).toEqual([])
    expect(valuesOf('.ssis-binding-inspector', 'border-left')).toEqual([])

    expect(valuesOf('.ssis-prop-drawer', 'min-height')).toEqual([])
    expect(valuesOf('.ssis-prop-drawer', 'max-height')).toEqual([])
    expect(valuesOf('.ssis-prop-drawer', 'border-top')).toEqual([])
    expect(valuesOf('.ssis-prop-drawer', 'z-index')).toEqual(['2'])
    expect(valuesOf('.ssis-prop-drawer-sash', '--sash-border')).toEqual(['var(--varia-focusBorder)'])

    expect(valuesOf('.ssis-diff-canvas-section', 'height')).toEqual([])
    expect(valuesOf('.ssis-diff-canvas-section', 'min-height')).toEqual([])
    expect(valuesOf('.ssis-diff-canvas-section', 'max-height')).toEqual([])
    expect(valuesOf('.ssis-diff-canvas-section', 'border-bottom')).toEqual([])
    expect(valuesOf('.ssis-diff-surface-tabs', 'flex')).toEqual(['none'])
    expect(valuesOf('.ssis-diff-canvas-wrap', 'overflow')).toEqual(['hidden'])
    expect(valuesOf('.ssis-diff-canvas-host', 'overflow')).toEqual(['hidden'])
    expect(valuesOf('.ssis-diff-canvas-host > canvas', 'display')).toEqual(['block'])
    expect(valuesOf('.ssis-diff-canvas-fallback', 'flex')).toEqual(['1'])
    expect(valuesOf('.ssis-diff-files-pane', 'width')).toEqual([])
    expect(valuesOf('.ssis-diff-files-pane', 'border-right')).toEqual([])
    expect(valuesOf('.ssis-diff-tree-pane', 'width')).toEqual([])
    expect(valuesOf('.ssis-diff-tree-pane', 'border-right')).toEqual([])

    expect(valuesOf('.ssis-toolbox', 'width')).toEqual([])
    expect(valuesOf('.ssis-toolbox', 'border-right')).toEqual([])
    expect(valuesOf('.ssis-lineage-panel', 'width')).toEqual([])
    expect(valuesOf('.ssis-lineage-panel', 'border-left')).toEqual([])
    expect(valuesOf('.ssis-port-drawer', 'width')).toEqual([])
    expect(valuesOf('.ssis-port-drawer', 'border-left')).toEqual([])

    expect(valuesOf('.ssis-designer-headers', 'flex')).toEqual(['none'])
    expect(valuesOf('.ssis-designer-body', 'position')).toEqual(['relative'])
    expect(valuesOf('.ssis-df-body', 'position')).toEqual(['relative'])

    expect(valuesOf('.ssis-bp-binding-drawer', 'position')).toEqual(['absolute'])
    expect(valuesOf('.ssis-bp-binding-drawer', 'overflow')).toEqual(['visible'])
    expect(valuesOf('.ssis-bp-binding-drawer > .ssis-bp-binding-sash', 'left')).toEqual(['-3px'])
    expect(valuesOf('.ssis-bp-binding-drawer > .ssis-bp-binding-sash', '--sash-border')).toEqual(['transparent'])
  })
})

describe('SQL Server Agent JobStepsFlow resizable side panel', () => {
  it('persists summary and edit side widths independently and aligns content-box stacked disabling with @container agent-flow breakpoints', () => {
    const resizeCallbacks: Array<() => void> = []
    class MockRO {
      constructor(cb: () => void) { resizeCallbacks.push(cb) }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', MockRO)

    const step1 = { ...newStepDraft([]), key: 's1', from: 1, name: 'Check integrity', subsystem: 'TSQL', databaseName: 'master', onSuccess: 1 as const, onFail: 2 as const }
    const draft = {
      name: 'Nightly',
      enabled: true,
      description: '',
      ownerLoginName: '',
      categoryName: '',
      startStepId: 1,
      steps: { steps: [step1], startKey: 's1' },
      schedules: [],
      notifications: {}
    }
    const model = {
      job: { jobId: 'job-1', name: 'Nightly', enabled: true, startStepId: 1 },
      steps: [],
      stepsTruncated: false,
      proxies: []
    }
    const themeSnap = { active: { colors: resolveBuiltin('dark').colors } }
    const fakeWorkbench = {
      theme: { subscribe: () => () => {}, getSnapshot: () => themeSnap },
      commands: { execute: async () => {} },
      menuTargets: { register: () => () => {}, registerReveal: () => () => {} },
      platform: 'win32'
    }
    const historySnap = { documents: {} }
    const fakeService = {
      history: { subscribe: () => () => {}, getSnapshot: () => historySnap, attach: () => {}, followNewest: () => {} },
      selectedStep: () => step1,
      flowStep: () => step1,
      flowOverlayOf: () => 'targets',
      canStartAtStep: () => true,
      stepTypes: () => ['TSQL'],
      selectStep: () => {},
      openStepEditor: () => {},
      closeStepEditor: () => {},
      setStepAction: () => {},
      applyFlowFix: () => {},
      setFlowOverlay: () => {},
      addStepOf: () => {},
      startAtStep: async () => {},
      setStepsView: () => {},
      subscribe: () => () => {},
      getSnapshot: () => ({})
    }

    const renderFlow = (editing: boolean) => createElement(
      WorkbenchProvider,
      {
        workbench: fakeWorkbench as never,
        children: createElement(JobStepsFlow, {
          state: { id: 'tab-job-1', stepEditor: editing ? 's1' : undefined } as never,
          model: model as never,
          draft: draft as never,
          editable: true,
          service: fakeService as never,
          switcher: createElement('span', null, 'Switch'),
          editor: () => createElement('div', null, 'Step Editor')
        })
      }
    )

    const { host, rerender } = mount(renderFlow(false))
    const body = host.querySelector<HTMLElement>('.agent-flow-body')!
    let mockWidth = 1200
    Object.defineProperty(body, 'clientWidth', { get: () => mockWidth, configurable: true })
    vi.spyOn(body, 'getBoundingClientRect').mockImplementation(() => ({
      width: mockWidth, height: 600, top: 0, left: 0, right: mockWidth, bottom: 600, x: 0, y: 0, toJSON: () => ({})
    }))
    act(() => { for (const cb of resizeCallbacks) cb() })

    // Summary mode at 1200px: sash enabled, ArrowLeft grows right-side panel & persists under agent.jobFlow.side.
    const summarySash = host.querySelector<HTMLElement>('.agent-flow-sash')!
    expect(summarySash.getAttribute('aria-disabled')).toBeNull()
    expect(body.style.getPropertyValue('--agent-flow-side-width')).toBe('380px')
    pressKey(summarySash, 'ArrowLeft', true)
    expect(body.style.getPropertyValue('--agent-flow-side-width')).toBe('404px')
    expect(localStorage.getItem('varia.split.agent.jobFlow.side')).toBe('404')

    // At 900px (761..1040px): summary mode keeps sash enabled, while edit mode stacks & disables sash.
    mockWidth = 900
    act(() => { for (const cb of resizeCallbacks) cb() })
    expect(host.querySelector<HTMLElement>('.agent-flow-sash')!.getAttribute('aria-disabled')).toBeNull()

    rerender(renderFlow(true))
    expect(host.querySelector<HTMLElement>('.agent-flow-sash')!.getAttribute('aria-disabled')).toBe('true')

    // Back at 1200px in edit mode: sash enabled, independent persistence under agent.jobFlow.editSide.
    mockWidth = 1200
    act(() => { for (const cb of resizeCallbacks) cb() })
    const editSash = host.querySelector<HTMLElement>('.agent-flow-sash')!
    expect(editSash.getAttribute('aria-disabled')).toBeNull()
    expect(body.style.getPropertyValue('--agent-flow-edit-side-width')).toBe('560px')
    pressKey(editSash, 'ArrowLeft', true)
    expect(body.style.getPropertyValue('--agent-flow-edit-side-width')).toBe('584px')
    expect(localStorage.getItem('varia.split.agent.jobFlow.editSide')).toBe('584')
    expect(localStorage.getItem('varia.split.agent.jobFlow.side')).toBe('404')

    // At 720px (<= 760px): even summary mode stacks & disables sash.
    rerender(renderFlow(false))
    mockWidth = 720
    act(() => { for (const cb of resizeCallbacks) cb() })
    expect(host.querySelector<HTMLElement>('.agent-flow-sash')!.getAttribute('aria-disabled')).toBe('true')
  })
})
