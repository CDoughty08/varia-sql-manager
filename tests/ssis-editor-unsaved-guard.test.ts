// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'
import type { SsisDataFlowComponentDto } from '../src/shared/ssis-studio/dataflow'
import type { SsisExecutableDto, SsisPrecedenceConstraintDto } from '../src/shared/ssis-studio/graph'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { DocumentService } from '../src/renderer/src/services/documents'
import { FileService } from '../src/renderer/src/services/files'
import SsisEditorModal, { type SsisEditorModalProps } from '../src/renderer/src/ssis-studio/editors/SsisEditorModal'
import { createSsisTabAdapter } from '../src/renderer/src/ssis-studio/SsisDocumentPanels'
import { SsisDocumentService, ssisPackageDocId } from '../src/renderer/src/ssis-studio/SsisDocumentService'
import SsisStudioModals from '../src/renderer/src/ssis-studio/SsisStudioModals'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function setInputValue(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  el.focus()
  const proto = el instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype
    : el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

function makeExec(overrides: Partial<SsisExecutableDto> = {}): SsisExecutableDto {
  return {
    id: 'exec-1',
    refId: 'Package\\ExecSql',
    dtsId: '{11111111-1111-1111-1111-111111111111}',
    objectName: 'Load Staging',
    creationName: 'Microsoft.ExecuteSQLTask',
    executableType: 'Microsoft.ExecuteSQLTask',
    kind: 'ExecuteSql',
    isContainer: false,
    disabled: false,
    delayValidation: false,
    hasDataFlow: false,
    dataFlowComponentCount: 0,
    propertyExpressions: [],
    executables: [],
    precedenceConstraints: [],
    eventHandlers: [],
    ...overrides
  }
}

function makeComponent(overrides: Partial<SsisDataFlowComponentDto> = {}): SsisDataFlowComponentDto {
  return {
    id: 'comp-1',
    refId: 'Package\\DFT\\Derived',
    name: 'Derived Column',
    componentClassId: 'Microsoft.DerivedColumn',
    kind: 'DerivedColumn',
    role: 'Transform',
    displayLabel: 'Derived Column',
    inputs: [{ id: 'in-1', refId: 'in-1', name: 'Input', isErrorOut: false, columnCount: 0 }],
    outputs: [{ id: 'out-1', refId: 'out-1', name: 'Output', isErrorOut: false, columnCount: 0 }],
    columns: [],
    ...overrides
  }
}

function makeConstraint(overrides: Partial<SsisPrecedenceConstraintDto> = {}): SsisPrecedenceConstraintDto {
  return {
    id: 'pc-1',
    refId: 'Package.PrecedenceConstraints[Constraint]',
    dtsId: '{22222222-2222-2222-2222-222222222222}',
    objectName: 'Constraint',
    fromRefId: 'Package\\TaskA',
    toRefId: 'Package\\TaskB',
    value: 'Success',
    evalOp: 'Constraint',
    expression: '',
    logicalAnd: true,
    disabled: false,
    ...overrides
  }
}

function makeSolution(overrides: Partial<SsisWorkspaceSnapshot> = {}): SsisWorkspaceSnapshot {
  const pkg = {
    id: 'pkg-1',
    name: 'LoadSales.dtsx',
    relativePath: 'LoadSales.dtsx',
    protectionLevel: 'DontSaveSensitive',
    entryPoint: false,
    executableCount: 1,
    hasLayoutSidecar: false
  }
  const project = {
    id: 'proj-1',
    name: 'SalesEtl',
    relativePath: 'SalesEtl/SalesEtl.dtproj',
    state: 'loaded' as const,
    trusted: true,
    packages: [pkg],
    connectionManagers: [],
    parameters: []
  } as unknown as SsisWorkspaceSnapshot['projects'][number]
  const sol: SsisWorkspaceSnapshot = {
    solutionId: 'sol-1',
    kind: 'solution',
    name: 'Sales.sln',
    displayLocation: '/repo/Sales.sln',
    trusted: true,
    projects: [project],
    vaultAvailable: false,
    hostState: { supported: false, status: 'unsupported' },
    ...overrides
  }
  return { ...sol, workspaces: overrides.workspaces ?? [sol] }
}

function createFakeDialogChild() {
  const doc = document.implementation.createHTMLDocument('')
  const listeners = new Map<string, ((event?: Event) => void)[]>()
  const child = {
    document: doc,
    closed: false,
    innerWidth: 1000,
    innerHeight: 700,
    addEventListener: (event: string, listener: (event?: Event) => void) => {
      listeners.set(event, [...listeners.get(event) ?? [], listener])
    },
    removeEventListener: (event: string, listener: (event?: Event) => void) => {
      listeners.set(event, (listeners.get(event) ?? []).filter(item => item !== listener))
    },
    close: vi.fn(() => { child.closed = true }),
    focus: vi.fn()
  }
  return { child }
}

function baseSsisStudioApi(overrides: Record<string, unknown> = {}) {
  const noop = () => () => {}
  return {
    onWorkspaceChanged: noop,
    onRecentChanged: noop,
    onWinFormsChanged: noop,
    onExecutionEvent: noop,
    onExecutionTargetsChanged: noop,
    onRemoteHostsChanged: noop,
    getWorkspace: async () => ({ ok: false as const, error: 'noop' }),
    getRecent: async () => ({ ok: false as const, error: 'noop' }),
    getVaultStatus: async () => ({ ok: false as const, error: 'noop' }),
    getWinFormsStatus: async () => ({ ok: false as const, error: 'noop' }),
    listActiveExecutions: async () => ({ ok: false as const, error: 'noop' }),
    listExecutionTargets: async () => ({ ok: false as const, error: 'noop' }),
    listRemoteHosts: async () => ({ ok: false as const, error: 'noop' }),
    ...overrides
  }
}

function createStudioHarness(options: {
  confirmClose?: (name: string) => Promise<{ ok: true; value: 'save' | 'discard' | 'cancel' }>
  workspaces?: SsisWorkspaceSnapshot
  closeSolution?: ReturnType<typeof vi.fn>
} = {}) {
  const confirmClose = vi.fn(options.confirmClose ?? (async () => ({ ok: true as const, value: 'cancel' as const })))
  const closeSolution = options.closeSolution ?? vi.fn(async () => ({
    ok: true as const,
    value: {
      kind: 'none' as const,
      name: '',
      displayLocation: '',
      trusted: false,
      projects: [],
      vaultAvailable: false,
      hostState: { supported: false, status: 'unsupported' as const },
      workspaces: []
    }
  }))
  const studio = new SsisStudioService({
    confirmClose,
    platform: 'linux',
    ssisStudio: baseSsisStudioApi({ closeSolution }) as never
  })
  cleanups.push(() => studio.dispose())

  if (options.workspaces) {
    ;(studio as unknown as { applyWorkspace: (ws: SsisWorkspaceSnapshot) => void }).applyWorkspace(options.workspaces)
  }

  const docs = new SsisDocumentService({
    ssisStudio: studio,
    monaco: {} as never
  })
  cleanups.push(() => docs.dispose())

  return { studio, docs, confirmClose, closeSolution }
}

async function mountModal(
  studio: SsisStudioService,
  props: SsisEditorModalProps,
  options: { dialogWindows?: boolean } = {}
) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const fake = options.dialogWindows ? createFakeDialogChild() : undefined
  if (fake) {
    vi.spyOn(window, 'open').mockImplementation(() => fake.child as unknown as Window)
  }
  const workbench = {
    platform: 'linux',
    ssisStudio: studio,
    attachWindow: vi.fn(() => ({ dispose: vi.fn() })),
    ...(options.dialogWindows ? { dialogWindows: true } : {})
  } as unknown as Workbench

  const renderModal = async (nextProps: SsisEditorModalProps | null) => {
    await act(async () => {
      root.render(
        nextProps
          ? createElement(WorkbenchProvider, {
            workbench,
            children: createElement(SsisEditorModal, nextProps)
          })
          : null
      )
      await Promise.resolve()
    })
  }

  await renderModal(props)
  cleanups.push(() => {
    act(() => { root.unmount() })
    host.remove()
  })
  return {
    host,
    container: fake ? fake.child.document.body : host,
    fake,
    rerender: renderModal,
    unmountModal: () => renderModal(null)
  }
}

describe('UI-002: SsisEditorModal unsaved close guard across package close, solution close, and quit', () => {
  it('registers every editor kind (task, constraint, component, generic grid) when dirty and applies via dirtyCloseGuard.saveDocument', async () => {
    const cases: readonly {
      readonly label: string
      readonly target: (onApply: (updated: unknown) => void) => SsisEditorModalProps['target']
      readonly edit: (root: HTMLElement) => void
      readonly verifyApplied: (arg: unknown) => void
    }[] = [
      {
        label: 'ExecuteSqlEditor',
        target: onApply => ({ kind: 'executable', executable: makeExec(), onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Renamed SQL Task'),
        verifyApplied: arg => expect((arg as SsisExecutableDto).objectName).toBe('Renamed SQL Task')
      },
      {
        label: 'ForLoopEditor',
        target: onApply => ({ kind: 'executable', executable: makeExec({ id: 'loop-1', kind: 'ForLoop', creationName: 'STOCK:FORLOOP', isContainer: true, objectName: 'Loop A', attributes: { EvalExpression: '@[User::Rows] > 0' } }), onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="For Loop Container Name"]')!, 'Loop B'),
        verifyApplied: arg => expect((arg as SsisExecutableDto).objectName).toBe('Loop B')
      },
      {
        label: 'ForEachLoopEditor',
        target: onApply => ({ kind: 'executable', executable: makeExec({ id: 'fe-1', kind: 'ForEachLoop', creationName: 'STOCK:FOREACHLOOP', isContainer: true, objectName: 'FE A' }), onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="Foreach Loop Container Name"]')!, 'FE B'),
        verifyApplied: arg => expect((arg as SsisExecutableDto).objectName).toBe('FE B')
      },
      {
        label: 'GenericPropertyGrid (executable)',
        target: onApply => ({ kind: 'executable', executable: makeExec({ id: 'sm-1', kind: 'SendMail', creationName: 'Microsoft.SendMailTask', objectName: 'Notify' }), onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, 'Notify Ops'),
        verifyApplied: arg => expect((arg as SsisExecutableDto).objectName).toBe('Notify Ops')
      },
      {
        label: 'ConstraintEditor',
        target: onApply => ({ kind: 'constraint', constraint: makeConstraint(), fromLabel: 'TaskA', toLabel: 'TaskB', onApply }),
        edit: root => setInputValue(root.querySelector<HTMLSelectElement>('select[aria-label="Constraint Outcome Value"]')!, 'Completion'),
        verifyApplied: arg => expect((arg as SsisPrecedenceConstraintDto).value).toBe('Completion')
      },
      {
        label: 'DerivedColumnEditor',
        target: onApply => ({ kind: 'component', component: makeComponent(), upstreamColumns: [], onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="Derived Column Name"]')!, 'Compute Total'),
        verifyApplied: arg => expect((arg as SsisDataFlowComponentDto).name).toBe('Compute Total')
      },
      {
        label: 'LookupEditor',
        target: onApply => ({ kind: 'component', component: makeComponent({ id: 'lkp-1', kind: 'Lookup', componentClassId: 'Microsoft.Lookup', name: 'Lookup Customer' }), upstreamColumns: [], onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="Lookup Component Name"]')!, 'Lookup DimCustomer'),
        verifyApplied: arg => expect((arg as SsisDataFlowComponentDto).name).toBe('Lookup DimCustomer')
      },
      {
        label: 'ConditionalSplitEditor',
        target: onApply => ({ kind: 'component', component: makeComponent({ id: 'cs-1', kind: 'ConditionalSplit', componentClassId: 'Microsoft.ConditionalSplit', name: 'Split Rows' }), upstreamColumns: [], onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="Conditional Split Name"]')!, 'Split Active'),
        verifyApplied: arg => expect((arg as SsisDataFlowComponentDto).name).toBe('Split Active')
      },
      {
        label: 'OleDbEditor (Source)',
        target: onApply => ({ kind: 'component', component: makeComponent({ id: 'src-1', kind: 'OleDbSource', role: 'Source', componentClassId: 'Microsoft.OLEDBSource', name: 'OLE DB Source' }), upstreamColumns: [], onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="OLE DB Source Name"]')!, 'Read Orders'),
        verifyApplied: arg => expect((arg as SsisDataFlowComponentDto).name).toBe('Read Orders')
      },
      {
        label: 'OleDbEditor (Destination)',
        target: onApply => ({ kind: 'component', component: makeComponent({ id: 'dst-1', kind: 'OleDbDestination', role: 'Destination', componentClassId: 'Microsoft.OLEDBDestination', name: 'OLE DB Destination' }), upstreamColumns: [], onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="OLE DB Destination Name"]')!, 'Write Orders'),
        verifyApplied: arg => expect((arg as SsisDataFlowComponentDto).name).toBe('Write Orders')
      },
      {
        label: 'FlatFileEditor (Source)',
        target: onApply => ({ kind: 'component', component: makeComponent({ id: 'ff-s', kind: 'FlatFileSource', role: 'Source', componentClassId: 'Microsoft.FlatFileSource', name: 'Flat File Source' }), upstreamColumns: [], onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="Flat File Source Name"]')!, 'CSV Input'),
        verifyApplied: arg => expect((arg as SsisDataFlowComponentDto).name).toBe('CSV Input')
      },
      {
        label: 'FlatFileEditor (Destination)',
        target: onApply => ({ kind: 'component', component: makeComponent({ id: 'ff-d', kind: 'FlatFileDestination', role: 'Destination', componentClassId: 'Microsoft.FlatFileDestination', name: 'Flat File Destination' }), upstreamColumns: [], onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="Flat File Destination Name"]')!, 'CSV Output'),
        verifyApplied: arg => expect((arg as SsisDataFlowComponentDto).name).toBe('CSV Output')
      },
      {
        label: 'GenericPropertyGrid (component)',
        target: onApply => ({ kind: 'component', component: makeComponent({ id: 'sort-1', kind: 'Sort', componentClassId: 'Microsoft.Sort', name: 'Sort Rows' }), upstreamColumns: [], onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, 'Sort By Date'),
        verifyApplied: arg => expect((arg as SsisDataFlowComponentDto).name).toBe('Sort By Date')
      },
      {
        label: 'ScriptTaskEditor',
        target: onApply => ({ kind: 'executable', executable: makeExec({ id: 'st-1', kind: 'ScriptTask', creationName: 'Microsoft.ScriptTask', objectName: 'Script A' }), onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="Script Task Name"]')!, 'Script B'),
        verifyApplied: arg => expect((arg as SsisExecutableDto).objectName).toBe('Script B')
      },
      {
        label: 'ScriptComponentEditor',
        target: onApply => ({ kind: 'component', component: makeComponent({ id: 'sc-1', kind: 'ScriptComponent', componentClassId: 'Microsoft.ManagedComponentHost', name: 'Script Comp A' }), upstreamColumns: [], onApply }),
        edit: root => setInputValue(root.querySelector<HTMLInputElement>('input[aria-label="Script Component Name"]')!, 'Script Comp B'),
        verifyApplied: arg => expect((arg as SsisDataFlowComponentDto).name).toBe('Script Comp B')
      }
    ]

    for (const c of cases) {
      const { studio } = createStudioHarness()
      const onApply = vi.fn()
      const onClose = vi.fn()
      const mounted = await mountModal(studio, {
        target: c.target(onApply),
        projectId: 'proj-1',
        packageId: 'pkg-1',
        connections: [],
        onClose
      })

      expect(studio.getSnapshot().dirtyDocuments, `${c.label} starts clean`).toEqual([])

      act(() => { c.edit(mounted.container) })
      const dirtyDocs = studio.getSnapshot().dirtyDocuments
      expect(dirtyDocs, `${c.label} registers dirty doc`).toHaveLength(1)
      expect(dirtyDocs[0]!.id.startsWith('ssis-editor:pkg-1:')).toBe(true)
      expect(dirtyDocs[0]!.projectId).toBe('proj-1')
      expect(dirtyDocs[0]!.packageId).toBe('pkg-1')

      let saved = false
      await act(async () => {
        saved = await studio.dirtyCloseGuard.saveDocument(dirtyDocs[0]!.id)
      })
      expect(saved, `${c.label} saveDocument succeeds`).toBe(true)
      expect(onApply, `${c.label} calls onApply`).toHaveBeenCalledTimes(1)
      c.verifyApplied(onApply.mock.calls[0]![0])
      expect(onClose, `${c.label} closes modal after apply`).toHaveBeenCalledTimes(1)
      expect(studio.getSnapshot().dirtyDocuments, `${c.label} clears dirty doc`).toEqual([])

      await mounted.unmountModal()
    }
  })

  it('guards clean package close (Ctrl+F4): Cancel raises the editor window, Discard closes cleanly, Save applies then saves package', async () => {
    const prompts: string[] = []
    const answers: ('save' | 'discard' | 'cancel')[] = ['cancel', 'save', 'save']
    const { studio, docs } = createStudioHarness({
      workspaces: makeSolution(),
      confirmClose: async name => {
        prompts.push(name)
        return { ok: true, value: answers.shift() ?? 'cancel' }
      }
    })

    docs.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    const savedNames: string[] = []
    let latestTaskName = 'Load Staging'
    let pkgRev = 0
    const onClose = vi.fn()

    const mounted = await mountModal(studio, {
      target: {
        kind: 'executable',
        executable: makeExec(),
        onApply: updated => {
          latestTaskName = updated.objectName
          pkgRev += 1
          studio.registerDirtyDocument(
            { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: pkgRev },
            async () => { savedNames.push(latestTaskName); return true }
          )
        }
      },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose: () => { onClose(); void mounted.unmountModal() }
    }, { dialogWindows: true })

    act(() => {
      setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Load Staging v2')
    })

    // Package tab shows dirty while the task editor has unsaved edits.
    expect(docs.isDirty(ssisPackageDocId('pkg-1'))).toBe(true)

    // 1. Cancel: prompts for the editor, brings its OS dialog window forward, keeps package and editor open.
    mounted.fake!.child.focus.mockClear()
    const cancelled = await act(async () => docs.close(ssisPackageDocId('pkg-1')))
    expect(cancelled).toBe(false)
    expect(prompts).toEqual(['Load Staging (Execute SQL Task Editor)'])
    expect(mounted.fake!.child.focus).toHaveBeenCalledTimes(1)
    expect(docs.get(ssisPackageDocId('pkg-1'))).toBeDefined()
    expect(onClose).not.toHaveBeenCalled()

    // 2. Save (Apply) -> Save (Package): applies edit to package, then prompts to save LoadSales.dtsx, writes applied name, closes package.
    const closed = await act(async () => docs.close(ssisPackageDocId('pkg-1')))
    expect(closed).toBe(true)
    expect(prompts).toEqual([
      'Load Staging (Execute SQL Task Editor)',
      'Load Staging (Execute SQL Task Editor)',
      'LoadSales.dtsx'
    ])
    expect(savedNames).toEqual(['Load Staging v2'])
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(docs.get(ssisPackageDocId('pkg-1'))).toBeUndefined()
  })

  it('clean package close with Discard skips package prompt and does not apply editor edits', async () => {
    const prompts: string[] = []
    const { studio, docs } = createStudioHarness({
      workspaces: makeSolution(),
      confirmClose: async name => {
        prompts.push(name)
        return { ok: true, value: 'discard' }
      }
    })
    docs.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })

    const onApply = vi.fn()
    const onClose = vi.fn()
    const mounted = await mountModal(studio, {
      target: { kind: 'executable', executable: makeExec(), onApply },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose
    })

    act(() => {
      setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Discarded Name')
    })

    const closed = await act(async () => docs.close(ssisPackageDocId('pkg-1')))
    expect(closed).toBe(true)
    expect(prompts).toEqual(['Load Staging (Execute SQL Task Editor)'])
    expect(onApply).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(docs.get(ssisPackageDocId('pkg-1'))).toBeUndefined()
  })

  it('dirty package + dirty editor: asks editor FIRST, applies into dirty package, and saves package WITH editor edits (and handles Discard without false revision mismatch)', async () => {
    // Subcase A: Dirty package (registered first!) + dirty editor -> Save, Save
    {
      const prompts: string[] = []
      const { studio, docs } = createStudioHarness({
        workspaces: makeSolution(),
        confirmClose: async name => {
          prompts.push(name)
          return { ok: true, value: 'save' }
        }
      })
      docs.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })

      let packageState = { priorEdit: true, taskName: 'Load Staging' }
      const savedPayloads: { priorEdit: boolean; taskName: string }[] = []
      studio.registerDirtyDocument(
        { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 },
        async () => { savedPayloads.push({ ...packageState }); return true }
      )

      const mounted = await mountModal(studio, {
        target: {
          kind: 'executable',
          executable: makeExec(),
          onApply: updated => {
            packageState = { ...packageState, taskName: updated.objectName }
            studio.registerDirtyDocument(
              { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 2 },
              async () => { savedPayloads.push({ ...packageState }); return true }
            )
          }
        },
        projectId: 'proj-1',
        packageId: 'pkg-1',
        connections: [],
        onClose: () => { void mounted.unmountModal() }
      })

      act(() => {
        setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Combined Save')
      })

      // Editor MUST be ordered before pkg:pkg-1 even though pkg:pkg-1 was dirtied first.
      expect(studio.getSnapshot().dirtyDocuments.map(d => d.id)).toEqual([
        'ssis-editor:pkg-1:exec:exec-1',
        'pkg:pkg-1'
      ])

      const closed = await act(async () => docs.close(ssisPackageDocId('pkg-1')))
      expect(closed).toBe(true)
      expect(prompts).toEqual(['Load Staging (Execute SQL Task Editor)', 'LoadSales.dtsx'])
      expect(savedPayloads).toEqual([{ priorEdit: true, taskName: 'Combined Save' }])
    }

    // Subcase B: Dirty package (rev 1) + dirty editor -> Save (bumps pkg to rev 2), Don't Save (pkg)
    {
      const prompts: string[] = []
      const answers: ('save' | 'discard')[] = ['save', 'discard']
      const { studio, docs } = createStudioHarness({
        workspaces: makeSolution(),
        confirmClose: async name => {
          prompts.push(name)
          return { ok: true, value: answers.shift()! }
        }
      })
      docs.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })

      studio.registerDirtyDocument(
        { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 },
        async () => true
      )
      const mounted = await mountModal(studio, {
        target: {
          kind: 'executable',
          executable: makeExec(),
          onApply: () => {
            studio.registerDirtyDocument(
              { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 2 },
              async () => true
            )
          }
        },
        projectId: 'proj-1',
        packageId: 'pkg-1',
        connections: [],
        onClose: () => { void mounted.unmountModal() }
      })

      act(() => {
        setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Bumped Rev')
      })

      const closed = await act(async () => docs.close(ssisPackageDocId('pkg-1')))
      expect(closed).toBe(true)
      expect(studio.getSnapshot().error).toBe('')
      expect(prompts).toEqual(['Load Staging (Execute SQL Task Editor)', 'LoadSales.dtsx'])
    }

    // Subcase C: Dirty package + dirty editor -> Don't Save (editor), Cancel (package) keeps editor open and dirty
    {
      const answers: ('discard' | 'cancel')[] = ['discard', 'cancel']
      const { studio, docs } = createStudioHarness({
        workspaces: makeSolution(),
        confirmClose: async () => ({ ok: true, value: answers.shift()! })
      })
      docs.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
      studio.registerDirtyDocument(
        { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 },
        async () => true
      )
      const onClose = vi.fn()
      const mounted = await mountModal(studio, {
        target: { kind: 'executable', executable: makeExec(), onApply: vi.fn() },
        projectId: 'proj-1',
        packageId: 'pkg-1',
        connections: [],
        onClose
      })

      act(() => {
        setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Still Open')
      })

      const closed = await act(async () => docs.close(ssisPackageDocId('pkg-1')))
      expect(closed).toBe(false)
      expect(onClose).not.toHaveBeenCalled()
      expect(studio.getSnapshot().dirtyDocuments.map(d => d.id)).toContain('ssis-editor:pkg-1:exec:exec-1')
    }
  })

  it('guards Data Flow component editor (Derived Column) on package close and saves newly-dirtied df:<pkg>:<task>', async () => {
    const prompts: string[] = []
    const { studio, docs } = createStudioHarness({
      workspaces: makeSolution(),
      confirmClose: async name => {
        prompts.push(name)
        return { ok: true, value: 'save' }
      }
    })
    docs.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })

    const savedDfNames: string[] = []
    let latestCompName = 'Derived Column'
    const mounted = await mountModal(studio, {
      target: {
        kind: 'component',
        component: makeComponent(),
        upstreamColumns: [],
        onApply: updated => {
          latestCompName = updated.name
          studio.registerDirtyDocument(
            { id: 'df:pkg-1:dft-1', name: 'LoadSales.dtsx — Data Flow Task', projectId: 'proj-1', revision: 1 },
            async () => { savedDfNames.push(latestCompName); return true }
          )
        }
      },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose: () => { void mounted.unmountModal() }
    })

    act(() => {
      setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Derived Column Name"]')!, 'Calc Revenue')
    })

    const closed = await act(async () => docs.close(ssisPackageDocId('pkg-1')))
    expect(closed).toBe(true)
    expect(prompts).toEqual(['Derived Column Editor', 'LoadSales.dtsx — Data Flow Task'])
    expect(savedDfNames).toEqual(['Calc Revenue'])
  })

  it('guards Close Solution (cancel raises editor; save applies and saves package before closing)', async () => {
    const prompts: string[] = []
    const answers: ('cancel' | 'save')[] = ['cancel', 'save', 'save']
    const { studio, closeSolution } = createStudioHarness({
      workspaces: makeSolution(),
      confirmClose: async name => {
        prompts.push(name)
        return { ok: true, value: answers.shift() ?? 'cancel' }
      }
    })

    const savedNames: string[] = []
    let latestName = 'Load Staging'
    const mounted = await mountModal(studio, {
      target: {
        kind: 'executable',
        executable: makeExec(),
        onApply: updated => {
          latestName = updated.objectName
          studio.registerDirtyDocument(
            { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 },
            async () => { savedNames.push(latestName); return true }
          )
        }
      },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose: () => { void mounted.unmountModal() }
    }, { dialogWindows: true })

    act(() => {
      setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Saved Before Solution Close')
    })

    // 1. Cancel aborts Close Solution and raises editor window.
    mounted.fake!.child.focus.mockClear()
    await act(async () => { await studio.closeSolution() })
    expect(closeSolution).not.toHaveBeenCalled()
    expect(mounted.fake!.child.focus).toHaveBeenCalledTimes(1)

    // 2. Save (editor) -> Save (package) saves package with applied name then closes solution.
    await act(async () => { await studio.closeSolution() })
    expect(savedNames).toEqual(['Saved Before Solution Close'])
    expect(closeSolution).toHaveBeenCalledTimes(1)
    expect(prompts).toEqual([
      'Load Staging (Execute SQL Task Editor)',
      'Load Staging (Execute SQL Task Editor)',
      'LoadSales.dtsx'
    ])
  })

  it('guards Quit Varia (FileService.closeWindow): Cancel raises editor, Save applies & prompts newly-dirtied package, Discard quits cleanly', async () => {
    const prompts: string[] = []
    const answers: ('cancel' | 'save' | 'discard')[] = ['cancel', 'save', 'save']
    const confirmClose = vi.fn(async (name: string) => {
      prompts.push(name)
      return { ok: true as const, value: answers.shift() ?? 'cancel' }
    })
    const closeWindow = vi.fn(async () => {})
    const closeWindowCancelled = vi.fn()

    const { studio } = createStudioHarness({
      workspaces: makeSolution(),
      confirmClose
    })

    const documents = new DocumentService(
      (() => ({})) as never,
      {
        saveSqlFile: vi.fn(async () => ({ ok: true as const, value: null })),
        releaseSqlFile: vi.fn(async () => ({ ok: true as const, value: undefined }))
      } as never,
      { emit: vi.fn(), on: () => ({ dispose: () => {} }) } as never
    )
    cleanups.push(() => documents.dispose())

    const files = new FileService(
      documents,
      {
        isRunning: () => false,
        mayHaveTransaction: async () => false,
        confirmSessions: async () => new Map()
      },
      {
        openSqlFiles: vi.fn(async () => ({ ok: true as const, value: { files: [], errors: [] } })),
        saveSqlFile: vi.fn(async () => ({ ok: true as const, value: null })),
        releaseSqlFile: vi.fn(async () => ({ ok: true as const, value: undefined })),
        confirmClose,
        closeWindow,
        closeWindowCancelled
      },
      { ssisDirty: studio.dirtyCloseGuard }
    )
    cleanups.push(() => files.dispose())

    const savedNames: string[] = []
    let latestName = 'Load Staging'
    const mounted = await mountModal(studio, {
      target: {
        kind: 'executable',
        executable: makeExec(),
        onApply: updated => {
          latestName = updated.objectName
          studio.registerDirtyDocument(
            { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 },
            async () => { savedNames.push(latestName); return true }
          )
        }
      },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose: () => { void mounted.unmountModal() }
    }, { dialogWindows: true })

    act(() => {
      setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Saved Before Quit')
    })

    // 1. Quit -> Cancel raises editor window and cancels close.
    mounted.fake!.child.focus.mockClear()
    await act(async () => { await files.closeWindow(async () => {}) })
    expect(closeWindow).not.toHaveBeenCalled()
    expect(closeWindowCancelled).toHaveBeenCalledTimes(1)
    expect(mounted.fake!.child.focus).toHaveBeenCalledTimes(1)

    // 2. Quit -> Save (editor) -> Save (package) saves package with applied name and quits cleanly.
    await act(async () => { await files.closeWindow(async () => {}) })
    expect(savedNames).toEqual(['Saved Before Quit'])
    expect(closeWindow).toHaveBeenCalledTimes(1)
    expect(files.getSnapshot().error).toBe('')
    expect(prompts).toEqual([
      'Load Staging (Execute SQL Task Editor)',
      'Load Staging (Execute SQL Task Editor)',
      'LoadSales.dtsx'
    ])
  })

  it('Quit Varia with dirty package (rev 1) + dirty editor -> Save (editor bumps pkg to rev 2) -> Discard (pkg) quits without false revision error', async () => {
    const prompts: string[] = []
    const answers: ('save' | 'discard')[] = ['save', 'discard']
    const confirmClose = vi.fn(async (name: string) => {
      prompts.push(name)
      return { ok: true as const, value: answers.shift()! }
    })
    const closeWindow = vi.fn(async () => {})

    const { studio } = createStudioHarness({ workspaces: makeSolution(), confirmClose })
    const documents = new DocumentService(
      (() => ({})) as never,
      {
        saveSqlFile: vi.fn(async () => ({ ok: true as const, value: null })),
        releaseSqlFile: vi.fn(async () => ({ ok: true as const, value: undefined }))
      } as never,
      { emit: vi.fn(), on: () => ({ dispose: () => {} }) } as never
    )
    cleanups.push(() => documents.dispose())

    const files = new FileService(
      documents,
      { isRunning: () => false, mayHaveTransaction: async () => false, confirmSessions: async () => new Map() },
      {
        openSqlFiles: vi.fn(async () => ({ ok: true as const, value: { files: [], errors: [] } })),
        saveSqlFile: vi.fn(async () => ({ ok: true as const, value: null })),
        releaseSqlFile: vi.fn(async () => ({ ok: true as const, value: undefined })),
        confirmClose,
        closeWindow,
        closeWindowCancelled: vi.fn()
      },
      { ssisDirty: studio.dirtyCloseGuard }
    )
    cleanups.push(() => files.dispose())

    studio.registerDirtyDocument(
      { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 },
      async () => true
    )
    const mounted = await mountModal(studio, {
      target: {
        kind: 'executable',
        executable: makeExec(),
        onApply: () => {
          studio.registerDirtyDocument(
            { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 2 },
            async () => true
          )
        }
      },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose: () => { void mounted.unmountModal() }
    })

    act(() => {
      setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Quit Rev 2')
    })

    const prepare = vi.spyOn(studio.dirtyCloseGuard, 'prepareClose')
    await act(async () => { await files.closeWindow(async () => {}) })
    expect(files.getSnapshot().error).toBe('')
    expect(closeWindow).toHaveBeenCalledTimes(1)
    expect(prompts).toEqual(['Load Staging (Execute SQL Task Editor)', 'LoadSales.dtsx'])
    // A field still being typed in is committed before the question, not during it.
    expect(prepare.mock.calls).toEqual([['ssis-editor:pkg-1:exec:exec-1'], ['pkg:pkg-1']])
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(confirmClose.mock.invocationCallOrder[0]!)
  })

  it('aborts close and raises editor window when async ScriptTaskEditor Apply fails', async () => {
    const confirmClose = vi.fn(async () => ({ ok: true as const, value: 'save' as const }))
    const updateScriptManifestReferences = vi.fn(async () => ({ ok: false as const, error: 'Manifest locked on disk.' }))
    const inspectScriptTarget = vi.fn(async () => ({
      ok: true as const,
      value: {
        externalized: true,
        tier: 'TierB' as const,
        sourcePath: 'scripts/LoadSales/ScriptA',
        packages: [],
        sharedLibraries: []
      }
    }))
    const prevVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia?: unknown }).varia = {
      ssisStudio: {
        inspectScriptTarget,
        updateScriptManifestReferences
      }
    }
    cleanups.push(() => { ;(window as unknown as { varia?: unknown }).varia = prevVaria })

    const studio = new SsisStudioService({
      confirmClose,
      platform: 'linux',
      ssisStudio: baseSsisStudioApi({
        inspectScriptTarget,
        updateScriptManifestReferences
      }) as never
    })
    cleanups.push(() => studio.dispose())

    const onApply = vi.fn()
    const onClose = vi.fn()
    const mounted = await mountModal(studio, {
      target: {
        kind: 'executable',
        executable: makeExec({ id: 'st-err', kind: 'ScriptTask', creationName: 'Microsoft.ScriptTask', objectName: 'ScriptA' }),
        onApply
      },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      trusted: true,
      onClose
    }, { dialogWindows: true })

    // Wait for inspectScriptTarget effect to settle.
    await act(async () => { await Promise.resolve() })

    // Switch to References tab and add a NuGet package so persistExternalizedRefsIfNeeded runs on Apply.
    const refsTab = [...mounted.container.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.includes('References')) as HTMLButtonElement
    act(() => { refsTab.click() })
    const pkgIdInput = mounted.container.querySelector<HTMLInputElement>('input[aria-label="NuGet Package ID"]')!
    const pkgVerInput = mounted.container.querySelector<HTMLInputElement>('input[aria-label="NuGet Package Version"]')!
    act(() => {
      setInputValue(pkgIdInput, 'Newtonsoft.Json')
      setInputValue(pkgVerInput, '13.0.3')
    })
    const addPkgBtn = [...mounted.container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Add') as HTMLButtonElement
    act(() => { addPkgBtn.click() })

    mounted.fake!.child.focus.mockClear()
    const closed = await act(async () => studio.closePackageGuarded('pkg-1'))
    expect(updateScriptManifestReferences).toHaveBeenCalledTimes(1)
    expect(closed).toBe(false)
    expect(onApply).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(mounted.fake!.child.focus).toHaveBeenCalledTimes(1)
    expect(mounted.container.textContent).toContain('Manifest locked on disk.')
  })

  it('closes SsisEditorModal when its dirty document is discarded externally (e.g. package reload)', async () => {
    const { studio } = createStudioHarness({ workspaces: makeSolution() })
    const onClose = vi.fn()
    const mounted = await mountModal(studio, {
      target: { kind: 'executable', executable: makeExec(), onApply: vi.fn() },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose
    })

    act(() => {
      setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Stale Edit')
    })
    expect(studio.getSnapshot().dirtyDocuments).toHaveLength(1)

    act(() => {
      ;(studio as unknown as { dirtyPanelsCtrl: { discardDirtyDocument: (id: string) => void } }).dirtyPanelsCtrl.discardDirtyDocument('ssis-editor:pkg-1:exec:exec-1')
    })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(studio.getSnapshot().dirtyDocuments).toEqual([])
  })

  it('Ctrl+S (SsisDocumentService.save), saveActive, and saveAllDirty apply open editor first and then save the newly-dirtied package', async () => {
    const { studio, docs } = createStudioHarness({ workspaces: makeSolution() })
    docs.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })

    const savedNames: string[] = []
    let latestName = 'Load Staging'
    const mountForSave = async (nextName: string) => {
      const mounted = await mountModal(studio, {
        target: {
          kind: 'executable',
          executable: makeExec(),
          onApply: updated => {
            latestName = updated.objectName
            studio.registerDirtyDocument(
              { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: savedNames.length + 1 },
              async () => { savedNames.push(latestName); return true }
            )
          }
        },
        projectId: 'proj-1',
        packageId: 'pkg-1',
        connections: [],
        onClose: () => { void mounted.unmountModal() }
      })
      act(() => {
        setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, nextName)
      })
      return mounted
    }

    // 1. SsisDocumentService.save (Ctrl+S)
    await mountForSave('Ctrl+S Saved')
    expect(await act(async () => docs.save(ssisPackageDocId('pkg-1')))).toBe(true)
    expect(savedNames).toEqual(['Ctrl+S Saved'])
    expect(studio.getSnapshot().dirtyDocuments).toEqual([])

    // 2. SsisStudioService.saveActive
    studio.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    await mountForSave('SaveActive Saved')
    expect(studio.canSaveActive()).toBe(true)
    expect(await act(async () => studio.saveActive())).toBe(true)
    expect(savedNames).toEqual(['Ctrl+S Saved', 'SaveActive Saved'])
    expect(studio.getSnapshot().dirtyDocuments).toEqual([])

    // 3. SsisStudioService.saveAllDirty
    await mountForSave('SaveAll Saved')
    expect(await act(async () => studio.saveAllDirty())).toBe(true)
    expect(savedNames).toEqual(['Ctrl+S Saved', 'SaveActive Saved', 'SaveAll Saved'])
    expect(studio.getSnapshot().dirtyDocuments).toEqual([])
  })

  it('Save All and Save leave a package alone whose open editor could not apply its changes, and save the others', async () => {
    const { studio } = createStudioHarness({ workspaces: makeSolution() })
    const saved: string[] = []
    let applies = false
    const register = (id: string, packageId?: string) => studio.registerDirtyDocument({ id, name: id, projectId: 'proj-1', revision: 1, ...(packageId ? { packageId } : {}) }, async () => {
      if (packageId && !applies) return false
      saved.push(id)
      return true
    })
    for (const id of ['pkg:pkg-1', 'df:pkg-1:task', 'pkg:pkg-2']) register(id)
    register('ssis-editor:pkg-1:exec:exec-1', 'pkg-1')

    studio.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    expect(await studio.saveActive()).toBe(false)
    expect(saved).toEqual([])
    expect(await studio.saveAllDirty()).toBe(false)
    expect(saved).toEqual(['pkg:pkg-2'])

    applies = true
    expect(await studio.saveAllDirty()).toBe(true)
    expect(saved).toEqual(['pkg:pkg-2', 'ssis-editor:pkg-1:exec:exec-1', 'pkg:pkg-1', 'df:pkg-1:task'])
  })

  it('guards both a Control Flow task editor and a Data Flow component editor dirty simultaneously on the same package', async () => {
    const prompts: string[] = []
    const { studio, docs } = createStudioHarness({
      workspaces: makeSolution(),
      confirmClose: async name => {
        prompts.push(name)
        return { ok: true, value: 'save' }
      }
    })
    docs.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })

    const savedLog: string[] = []
    const cfModal = await mountModal(studio, {
      target: {
        kind: 'executable',
        executable: makeExec(),
        onApply: updated => {
          studio.registerDirtyDocument(
            { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 },
            async () => { savedLog.push(`cf:${updated.objectName}`); return true }
          )
        }
      },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose: () => { void cfModal.unmountModal() }
    })

    const dfModal = await mountModal(studio, {
      target: {
        kind: 'component',
        component: makeComponent(),
        upstreamColumns: [],
        onApply: updated => {
          studio.registerDirtyDocument(
            { id: 'df:pkg-1:dft-1', name: 'LoadSales.dtsx — Data Flow Task', projectId: 'proj-1', revision: 1 },
            async () => { savedLog.push(`df:${updated.name}`); return true }
          )
        }
      },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose: () => { void dfModal.unmountModal() }
    })

    act(() => {
      setInputValue(cfModal.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'CF Renamed')
      setInputValue(dfModal.container.querySelector<HTMLInputElement>('input[aria-label="Derived Column Name"]')!, 'DF Renamed')
    })

    const closed = await act(async () => docs.close(ssisPackageDocId('pkg-1')))
    expect(closed).toBe(true)
    expect(prompts).toEqual([
      'Load Staging (Execute SQL Task Editor)',
      'Derived Column Editor',
      'LoadSales.dtsx',
      'LoadSales.dtsx — Data Flow Task'
    ])
    expect(savedLog).toEqual(['cf:CF Renamed', 'df:DF Renamed'])
  })

  it('scopes multi-solution closeSolution, unloadProject, saveProjectProperties cascade, reapplyBlueprint, and autoReload external check to dirty modal editors', async () => {
    const sol1 = makeSolution({ solutionId: 'sol-1', name: 'One.sln' })
    const sol2: SsisWorkspaceSnapshot = makeSolution({
      solutionId: 'sol-2',
      name: 'Two.sln',
      displayLocation: '/repo/Two.sln',
      projects: [{
        id: 'proj-2',
        name: 'OtherEtl',
        relativePath: 'OtherEtl/OtherEtl.dtproj',
        state: 'loaded',
        trusted: true,
        packages: [{ id: 'pkg-2', name: 'Other.dtsx', relativePath: 'Other.dtsx', protectionLevel: 'DontSaveSensitive', entryPoint: false, executableCount: 1, hasLayoutSidecar: false }],
        connectionManagers: [],
        parameters: []
      } as unknown as SsisWorkspaceSnapshot['projects'][number]]
    })
    const combined: SsisWorkspaceSnapshot = { ...sol1, workspaces: [sol1, sol2] }

    const prompts: string[] = []
    const answers: ('save' | 'discard' | 'cancel')[] = ['cancel', 'discard', 'cancel']
    const confirmClose = vi.fn(async (name: string) => {
      prompts.push(name)
      return { ok: true as const, value: answers.shift() ?? 'cancel' }
    })
    const closeSolution = vi.fn(async () => ({ ok: true as const, value: { ...sol2, workspaces: [sol2] } }))
    const unloadProject = vi.fn(async () => ({ ok: true as const, value: combined }))
    const saveProjectProperties = vi.fn(async () => ({ ok: true as const, value: { cascadedPackages: 0, cascadedConnections: 0 } }))
    const reapplyBlueprint = vi.fn(async () => ({ ok: true as const, value: { applied: true } }))
    const checkPackageFiles = vi.fn(async () => ({ ok: true as const, value: [{ packageId: 'pkg-2', state: 'changed', fileSha256: 'sha-new' }] }))
    const confirmPackageReload = vi.fn(async () => ({ ok: true as const, value: 'no' as const }))

    const studio = new SsisStudioService({
      confirmClose,
      platform: 'linux',
      ssisStudio: baseSsisStudioApi({
        closeSolution,
        unloadProject,
        saveProjectProperties,
        reapplyBlueprint,
        checkPackageFiles,
        confirmPackageReload
      }) as never
    })
    cleanups.push(() => studio.dispose())
    ;(studio as unknown as { applyWorkspace: (ws: SsisWorkspaceSnapshot) => void }).applyWorkspace(combined)

    const modal1 = await mountModal(studio, {
      target: { kind: 'executable', executable: makeExec({ id: 'e1', objectName: 'Task Sol 1' }), onApply: vi.fn() },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose: () => { void modal1.unmountModal() }
    })
    const modal2 = await mountModal(studio, {
      target: { kind: 'executable', executable: makeExec({ id: 'e2', objectName: 'Task Sol 2' }), onApply: vi.fn() },
      projectId: 'proj-2',
      packageId: 'pkg-2',
      connections: [],
      onClose: () => { void modal2.unmountModal() }
    })

    act(() => {
      setInputValue(modal1.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Sol 1 Edit')
      setInputValue(modal2.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Sol 2 Edit')
    })

    // 1. reapplyBlueprint refuses when pkg-1 has an open dirty editor.
    await expect(studio.reapplyBlueprint({ packageId: 'pkg-1' } as never)).rejects.toThrow(/unsaved changes/i)
    expect(reapplyBlueprint).not.toHaveBeenCalled()

    // 2. unloadProject(proj-1) prompts for Task Sol 1 and aborts on Cancel.
    await act(async () => { await studio.unloadProject('proj-1') })
    expect(unloadProject).not.toHaveBeenCalled()
    expect(prompts).toEqual(['Task Sol 1 (Execute SQL Task Editor)'])

    // 3. closeSolution({ solutionId: 'sol-1' }) prompts ONLY for sol-1's editor and leaves sol-2's editor dirty.
    await act(async () => { await studio.closeSolution({ solutionId: 'sol-1' }) })
    expect(closeSolution).toHaveBeenCalledTimes(1)
    expect(prompts).toEqual([
      'Task Sol 1 (Execute SQL Task Editor)',
      'Task Sol 1 (Execute SQL Task Editor)'
    ])
    expect(studio.getSnapshot().dirtyDocuments.map(d => d.id)).toEqual(['ssis-editor:pkg-2:exec:e2'])

    // 4. saveProjectProperties cascade on proj-2 prompts for Task Sol 2 and rejects on Cancel.
    await act(async () => {
      await expect(
        studio.saveProjectProperties({ projectId: 'proj-2', cascadeProtectionLevel: true } as never)
      ).rejects.toThrow(/unsaved member packages/i)
    })
    expect(saveProjectProperties).not.toHaveBeenCalled()

    // 5. External change check with autoReload: true must NOT silently reload pkg-2 while Task Sol 2 editor is dirty.
    await studio.checkExternalChanges(
      [{ packageId: 'pkg-2', name: 'Other.dtsx', known: ['sha-old'] }],
      { autoReload: true, deleted: vi.fn(), again: vi.fn() }
    )
    expect(confirmPackageReload).toHaveBeenCalledWith(expect.objectContaining({ packageId: 'pkg-2', dirty: true }))
  })

  it('never transiently registers a new target as dirty when SsisEditorModal retargets in place, deduplicates Properties Grid title, and blocks close-guard Save on invalid fields', async () => {
    const { studio } = createStudioHarness({ workspaces: makeSolution() })
    const seenDirtySnapshots: string[][] = []
    const unsub = studio.subscribe(() => {
      seenDirtySnapshots.push(studio.getSnapshot().dirtyDocuments.map(d => `${d.id}:${d.name}`))
    })
    cleanups.push(unsub)

    const onApplyA = vi.fn()
    const onApplyB = vi.fn()
    const onClose = vi.fn()
    const execA = makeExec({ id: 'exec-a', objectName: 'Task A' })
    const execB = makeExec({ id: 'exec-b', objectName: 'Task B' })

    const mounted = await mountModal(studio, {
      target: { kind: 'executable', executable: execA, onApply: onApplyA },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose
    }, { dialogWindows: true })

    act(() => {
      setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Task A Edited')
    })

    // The designers ask before they retarget a dirty editor (ssis-canvas-wiring.test.ts); if one still did, execB must NEVER appear in dirtyDocuments.
    await mounted.rerender({
      target: { kind: 'executable', executable: execB, forceGeneric: true, onApply: onApplyB },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose
    })
    expect(seenDirtySnapshots.flat().some(entry => entry.startsWith('ssis-editor:pkg-1:exec:exec-b'))).toBe(false)
    expect(studio.getSnapshot().dirtyDocuments).toEqual([])

    const header = mounted.container.querySelector('.ssis-editor-header')!
    expect(header.querySelector('h2')?.textContent).toBe('Properties - Task B')
    expect(header.textContent?.match(/Task B/g)).toHaveLength(1)
    // The dirty name uses the same title.
    act(() => {
      setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, 'Task B Edited')
    })
    expect(studio.getSnapshot().dirtyDocuments[0]?.name).toBe('Properties - Task B')

    // Type an invalid integer into a numeric property (e.g. MaximumErrorCount) -> close-guard Save must abort & raise window.
    const maxErrInput = mounted.container.querySelector<HTMLInputElement>('input[aria-label="MaximumErrorCount"]')!
    act(() => { setInputValue(maxErrInput, 'not-a-number') })
    expect(maxErrInput.getAttribute('aria-invalid')).toBe('true')

    mounted.fake!.child.focus.mockClear()
    let saved = true
    await act(async () => {
      saved = await studio.dirtyCloseGuard.saveDocument('ssis-editor:pkg-1:exec:exec-b')
    })
    expect(saved).toBe(false)
    expect(onApplyB).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(mounted.fake!.child.focus).toHaveBeenCalledTimes(1)
  })

  it('confirmPackageEditorsDirty confirms multiple open editors atomically without discarding an earlier editor when a later editor is cancelled', async () => {
    const prompts: string[] = []
    const answers: ('discard' | 'cancel' | 'save')[] = ['discard', 'cancel', 'discard', 'discard']
    const { studio } = createStudioHarness({
      workspaces: makeSolution(),
      confirmClose: async name => {
        prompts.push(name)
        return { ok: true, value: answers.shift() ?? 'cancel' }
      }
    })

    // Package itself is already dirty; confirmPackageEditorsDirty must only confirm open editors.
    studio.registerDirtyDocument(
      { id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 },
      async () => true
    )

    const onCloseCf = vi.fn()
    const onCloseDf = vi.fn()
    const cfModal = await mountModal(studio, {
      target: { kind: 'executable', executable: makeExec(), onApply: vi.fn() },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose: onCloseCf
    })
    const dfModal = await mountModal(studio, {
      target: { kind: 'component', component: makeComponent(), upstreamColumns: [], onApply: vi.fn() },
      projectId: 'proj-1',
      packageId: 'pkg-1',
      connections: [],
      onClose: onCloseDf
    }, { dialogWindows: true })

    act(() => {
      setInputValue(cfModal.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Keep Me')
      setInputValue(dfModal.container.querySelector<HTMLInputElement>('input[aria-label="Derived Column Name"]')!, 'Keep Me Too')
    })

    // 1. Discard on Editor 1, then Cancel on Editor 2 -> Editor 1 MUST stay open & dirty, Editor 2 window raised!
    dfModal.fake!.child.focus.mockClear()
    const firstTry = await act(async () => studio.confirmPackageEditorsDirty('pkg-1'))
    expect(firstTry).toBe(false)
    expect(onCloseCf).not.toHaveBeenCalled()
    expect(onCloseDf).not.toHaveBeenCalled()
    expect(dfModal.fake!.child.focus).toHaveBeenCalledTimes(1)
    expect(studio.getSnapshot().dirtyDocuments.map(d => d.id)).toEqual([
      'ssis-editor:pkg-1:exec:exec-1',
      'ssis-editor:pkg-1:comp:comp-1',
      'pkg:pkg-1'
    ])

    // 2. Discard on both editors -> both close cleanly, while pkg:pkg-1 remains dirty for ensureAllPackageChangesSaved().
    const secondTry = await act(async () => studio.confirmPackageEditorsDirty('pkg-1'))
    expect(secondTry).toBe(true)
    expect(onCloseCf).toHaveBeenCalledTimes(1)
    expect(onCloseDf).toHaveBeenCalledTimes(1)
    expect(studio.getSnapshot().dirtyDocuments.map(d => d.id)).toEqual(['pkg:pkg-1'])
    expect(prompts).toEqual([
      'Load Staging (Execute SQL Task Editor)',
      'Derived Column Editor',
      'Load Staging (Execute SQL Task Editor)',
      'Derived Column Editor'
    ])
  })

  it('Don\'t Save closes while a Properties Grid field still has the focus, which Cancel gives back', async () => {
    const answers: ('cancel' | 'discard')[] = ['cancel', 'discard', 'discard']
    const blurs: (() => void)[] = []
    const { studio, docs } = createStudioHarness({
      workspaces: makeSolution(),
      confirmClose: async () => { act(() => { blurs.at(-1)!() }); return { ok: true, value: answers.shift()! } }
    })
    docs.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    const mount = async (packageId: string) => {
      const onClose = vi.fn()
      const { container } = await mountModal(studio, { target: { kind: 'executable', executable: makeExec(), forceGeneric: true, onApply: vi.fn() }, projectId: 'proj-1', packageId, connections: [], onClose })
      const field = [...container.querySelectorAll<HTMLInputElement>('input[aria-label="Name"]')].at(-1)!
      act(() => { setInputValue(field, 'Typed') })
      // What the native question does to the field in the window under it.
      blurs.push(() => field.blur())
      return { field, onClose }
    }
    const first = await mount('pkg-1')
    expect(document.activeElement).toBe(first.field)
    expect(await act(async () => docs.close(ssisPackageDocId('pkg-1')))).toBe(false)
    expect(first.field.value).toBe('Typed')
    expect(document.activeElement).toBe(first.field)
    expect(await act(async () => docs.close(ssisPackageDocId('pkg-1')))).toBe(true)
    expect(first.onClose).toHaveBeenCalledTimes(1)
    expect(studio.getSnapshot().error).toBeFalsy()

    // Alone too, as the changed files of a reload are asked about.
    const second = await mount('pkg-2')
    expect(await act(async () => studio.confirmDirtyDocument('ssis-editor:pkg-2:exec:exec-1'))).toBe(true)
    expect(second.onClose).toHaveBeenCalledTimes(1)
  })

  it.each(['package', 'quit', 'later quit question'] as const)('gives an editor answered Don\'t Save its focus back when a later question is canceled (%s)', async way => {
    const later = way === 'later quit question'
    const answers: ('discard' | 'cancel')[] = ['discard', later ? 'discard' : 'cancel']
    const { studio, confirmClose } = createStudioHarness({ workspaces: makeSolution(), confirmClose: async () => ({ ok: true, value: answers.shift()! }) })
    studio.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 }, async () => true)
    const { container, fake } = await mountModal(studio, { target: { kind: 'executable', executable: makeExec(), onApply: vi.fn() }, projectId: 'proj-1', packageId: 'pkg-1', connections: [], onClose: vi.fn() }, { dialogWindows: true })
    const field = container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    act(() => { setInputValue(field, 'Typed') })
    fake!.child.focus.mockClear()
    if (way === 'package') expect(await act(async () => studio.confirmPackageDirty('pkg-1'))).toBe(false)
    else {
      const documents = new DocumentService((() => ({})) as never, {} as never, { emit: vi.fn(), on: () => ({ dispose: () => {} }) } as never)
      // No plan is Cancel on the question about open transactions.
      const files = new FileService(documents, { isRunning: () => false, mayHaveTransaction: async () => false, confirmSessions: async () => undefined }, { confirmClose, closeWindow: vi.fn(), closeWindowCancelled: vi.fn() } as never)
      cleanups.push(() => documents.dispose())
      cleanups.push(() => files.dispose())
      await act(async () => { await files.closeWindow(async () => {}, undefined, studio.dirtyCloseGuard) })
    }
    expect(confirmClose).toHaveBeenCalledTimes(2)
    // The package has no window of its own, so its editor's comes forward; the other question is the main window's.
    expect(fake!.child.focus).toHaveBeenCalledTimes(later ? 0 : 1)
    expect(field.ownerDocument.activeElement).toBe(field)
    expect(field.value).toBe('Typed')
  })

  it('Cancel gives the field its focus back when the dialog itself has taken it meanwhile', async () => {
    let dialog: HTMLElement | undefined
    const { studio } = createStudioHarness({ workspaces: makeSolution(), confirmClose: async () => { act(() => { dialog!.focus() }); return { ok: true, value: 'cancel' } } })
    const { container } = await mountModal(studio, { target: { kind: 'executable', executable: makeExec(), onApply: vi.fn() }, projectId: 'proj-1', packageId: 'pkg-1', connections: [], onClose: vi.fn() })
    dialog = container.querySelector<HTMLElement>('.ssis-editor-modal')!
    const field = container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    act(() => { setInputValue(field, 'Typed') })
    expect(await act(async () => studio.confirmPackageDirty('pkg-1'))).toBe(false)
    expect(document.activeElement).toBe(field)
  })

  it('is asked about, with the package\'s own changes, before the package is renamed', async () => {
    const answers: ('cancel' | 'save' | 'discard')[] = ['cancel', 'save', 'discard'], asked: string[] = []
    const renamed = makeSolution({ projects: [{ ...makeSolution().projects[0]!, packages: [{ ...makeSolution().projects[0]!.packages[0]!, id: 'pkg-2', name: 'Renamed.dtsx', relativePath: 'Renamed.dtsx' }] }] })
    const renamePackage = vi.fn(async () => ({ ok: true as const, value: { workspace: renamed, packageId: 'pkg-2', packageName: 'Renamed.dtsx', oldPackageId: 'pkg-1' } }))
    const studio = new SsisStudioService({ confirmClose: async name => { asked.push(name); return { ok: true, value: answers.shift()! } }, platform: 'linux', ssisStudio: baseSsisStudioApi({ renamePackage }) as never })
    cleanups.push(() => studio.dispose())
    ;(studio as unknown as { applyWorkspace: (ws: SsisWorkspaceSnapshot) => void }).applyWorkspace(makeSolution())
    studio.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    const savePackage = vi.fn(async () => true)
    const onApply = vi.fn(() => { studio.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 }, savePackage) })
    const mounted = await mountModal(studio, { target: { kind: 'executable', executable: makeExec(), onApply }, projectId: 'proj-1', packageId: 'pkg-1', connections: [], onClose: () => { void mounted.unmountModal() } })
    act(() => { setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Typed') })
    const rename = () => act(async () => { await studio.renamePackage({ projectId: 'proj-1', packageId: 'pkg-1', newName: 'Renamed' }) })
    await rename()
    expect(asked).toEqual(['Load Staging (Execute SQL Task Editor)'])
    expect(renamePackage).not.toHaveBeenCalled()
    expect(studio.getSnapshot().dirtyDocuments).toHaveLength(1)
    await rename()
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(asked.slice(1)).toEqual(['Load Staging (Execute SQL Task Editor)', 'LoadSales.dtsx'])
    expect(savePackage).not.toHaveBeenCalled()
    expect(renamePackage).toHaveBeenCalledTimes(1)
    expect(studio.getSnapshot().dirtyDocuments).toEqual([])
    expect(studio.getSnapshot().openPackages.map(item => item.id)).toEqual(['pkg-2'])
  })

  it('refuses the close when a document already answered Don\'t Save is edited during a later question', async () => {
    let asked = 0
    const { studio } = createStudioHarness({
      workspaces: makeSolution(),
      confirmClose: async () => {
        if (++asked === 2) studio.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 2 }, async () => true)
        return { ok: true, value: 'discard' }
      }
    })
    studio.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 }, async () => true)
    studio.registerDirtyDocument({ id: 'df:pkg-1:t', name: 'Load', projectId: 'proj-1', revision: 1 }, async () => true)
    expect(await studio.confirmPackageDirty('pkg-1')).toBe(false)
    expect(asked).toBe(2)
    expect(studio.getSnapshot().error).toContain('changed while confirming close')
    expect(studio.getSnapshot().dirtyDocuments.map(doc => doc.id)).toEqual(['pkg:pkg-1', 'df:pkg-1:t'])
  })

  it('Cancel puts the focus in an editor shown over the main window', async () => {
    const { studio } = createStudioHarness({ workspaces: makeSolution() })
    const { container } = await mountModal(studio, { target: { kind: 'executable', executable: makeExec(), onApply: vi.fn() }, projectId: 'proj-1', packageId: 'pkg-1', connections: [], onClose: vi.fn() })
    act(() => { setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Typed') })
    const outside = document.body.appendChild(document.createElement('button'))
    outside.focus()
    expect(await act(async () => studio.confirmPackageEditorsDirty('pkg-1'))).toBe(false)
    expect(container.querySelector('.ssis-editor-modal')!.contains(document.activeElement)).toBe(true)
  })

  it('is asked about before its package\'s tab moves to another window, and applied when that window is gone', async () => {
    const answers: ('cancel' | 'save')[] = ['cancel', 'save']
    const { studio, docs, confirmClose } = createStudioHarness({ workspaces: makeSolution(), confirmClose: async () => ({ ok: true, value: answers.shift()! }) })
    docs.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    const adapter = createSsisTabAdapter({ ssisDocuments: docs, ssisStudio: studio, ssisEditorGroups: {} } as unknown as Workbench)
    const id = ssisPackageDocId('pkg-1'), onApply = vi.fn()
    const edit = async () => {
      const mounted = await mountModal(studio, { target: { kind: 'executable', executable: makeExec(), onApply }, projectId: 'proj-1', packageId: 'pkg-1', connections: [], onClose: () => { void mounted.unmountModal() } })
      act(() => { setInputValue(mounted.container.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Typed') })
    }
    // Unsaved changes of the package itself come along, so they are no reason to ask.
    studio.registerDirtyDocument({ id: 'pkg:pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', revision: 1 }, async () => true)
    expect(adapter.confirmMoveToWindow!([id])).toBeUndefined()
    await edit()
    expect(await act(async () => adapter.confirmMoveToWindow!([id]))).toBe(false)
    expect(onApply).not.toHaveBeenCalled()
    expect(await act(async () => adapter.confirmMoveToWindow!([id]))).toBe(true)
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(confirmClose).toHaveBeenCalledTimes(2)

    await edit()
    await act(async () => { await adapter.confirmMoveToWindow!([id], true) })
    expect(onApply).toHaveBeenCalledTimes(2)
    expect(confirmClose).toHaveBeenCalledTimes(2)
  })

  describe('whose changes the package cannot take', () => {
    const nameProblem = (name: string) => name === 'Taken' ? 'An item named "Taken" already exists in this scope.' : null
    const field = (root: HTMLElement, label: string) => root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    const tab = (root: HTMLElement, name: string) => act(() => { [...root.querySelectorAll<HTMLElement>('[role="tab"]')].find(item => item.textContent?.includes(name))!.click() })
    it.each([
      ['a name that is taken, on another tab', makeExec(), 'Execute SQL Task Name', 'already exists in this scope.', (root: HTMLElement) => {
        act(() => { setInputValue(field(root, 'Execute SQL Task Name'), 'Taken') })
        tab(root, 'Parameter Mapping')
      }],
      ['a name that is taken in the property grid', makeExec({ kind: 'SendMail', creationName: 'Microsoft.SendMailTask', objectName: 'Taken' }), 'Name', 'already exists in this scope.', (root: HTMLElement) => {
        const text = field(root, 'Description')
        act(() => { text.focus() })
        act(() => { setInputValue(text, 'Changed') })
        act(() => { text.blur() })
      }],
      ['a loop without a condition', makeExec({ kind: 'ForLoop', creationName: 'STOCK:FORLOOP', isContainer: true }), 'EvalExpression', 'Enter the condition that keeps the loop running.', (root: HTMLElement) => {
        act(() => { setInputValue(field(root, 'For Loop Container Name'), 'Loop') })
      }],
      ['a parameter without a variable, on another tab', makeExec(), 'Parameter variable name', 'Choose a variable, or remove this row.', (root: HTMLElement) => {
        tab(root, 'Parameter Mapping')
        act(() => { [...root.querySelectorAll('button')].find(button => button.textContent?.includes('Add Parameter'))!.click() })
        tab(root, 'General')
      }]
    ] as const)('stays open for a save, a close and Save All with %s, and leads to it', async (_case, executable, label, message, change) => {
      const { studio, docs, confirmClose } = createStudioHarness({ workspaces: makeSolution(), confirmClose: async () => ({ ok: true, value: 'save' }) })
      docs.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
      const onApply = vi.fn(), onClose = vi.fn(), id = ssisPackageDocId('pkg-1')
      const { container, fake } = await mountModal(studio, { target: { kind: 'executable', executable, nameProblem, onApply }, projectId: 'proj-1', packageId: 'pkg-1', connections: [], onClose }, { dialogWindows: true })
      change(container)
      for (const attempt of [() => docs.save(id), () => docs.close(id), () => studio.saveAllDirty()]) {
        fake!.child.focus.mockClear()
        container.querySelector<HTMLElement>('.ssis-editor-header button')!.focus()
        expect(await act(async () => attempt())).toBe(false)
        const active = container.ownerDocument.activeElement!
        expect(active.getAttribute('aria-label')).toContain(label)
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(message)
        expect(fake!.child.focus).toHaveBeenCalled()
      }
      expect(confirmClose).toHaveBeenCalledTimes(1)
      expect([onApply.mock.calls.length, onClose.mock.calls.length]).toEqual([0, 0])
      expect(studio.getSnapshot().dirtyDocuments).toHaveLength(1)
    })
  })

  describe('in the property grid, whose refused value can stay after all', () => {
    const field = (root: HTMLElement, label: string) => root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    const type = (input: HTMLInputElement, text: string) => { act(() => { input.focus() }); act(() => { setInputValue(input, text) }); act(() => { input.blur() }) }
    it.each(['task', 'component'] as const)('is saved once the name of the %s is free again', async kind => {
      const { studio } = createStudioHarness({ workspaces: makeSolution() })
      let taken: string | null = 'Taken.'
      const nameProblem = () => taken, onApply = vi.fn()
      const target = (kind === 'task'
        ? { kind: 'executable', executable: makeExec({ kind: 'SendMail', creationName: 'Microsoft.SendMailTask' }), nameProblem, onApply }
        : { kind: 'component', component: { ...makeComponent(), kind: 'Generic', componentClassID: 'Vendor.Custom' }, nameProblem, onApply }) as SsisEditorModalProps['target']
      const props = { target, projectId: 'proj-1', packageId: 'pkg-1', connections: [], onClose: vi.fn() } as SsisEditorModalProps
      const { container, rerender } = await mountModal(studio, props)
      type(field(container, 'Description'), 'Changed')
      const save = () => act(async () => studio.dirtyCloseGuard.saveDocument(studio.getSnapshot().dirtyDocuments![0]!.id))
      expect(await save()).toBe(false)
      expect(field(container, 'Name').getAttribute('aria-invalid')).toBe('true')
      expect(onApply).not.toHaveBeenCalled()
      taken = null
      await rerender({ ...props })
      expect(field(container, 'Name').hasAttribute('aria-invalid')).toBe(false)
      expect(container.textContent).not.toContain('Taken.')
      expect(await save()).toBe(true)
      expect(onApply).toHaveBeenCalledTimes(1)
    })
  })

  describe('with an Expression Editor open from it', () => {
    const open = async (answers: ('save' | 'discard' | 'cancel')[] = [], props: Partial<SsisEditorModalProps> = {}, reach?: (root: HTMLElement) => Promise<void>) => {
      const { studio, docs, confirmClose } = createStudioHarness({ workspaces: makeSolution(), confirmClose: async () => ({ ok: true, value: answers.shift()! }) })
      docs.openPackage({ id: 'pkg-1', name: 'LoadSales.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
      const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
      const workbench = { platform: 'linux', ssisStudio: studio, ssisDocuments: { properties: { liveSource: () => undefined } } } as unknown as Workbench
      await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(SsisStudioModals, { liveConnections: [] }) })) })
      cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
      const onApply = vi.fn()
      const mounted = await mountModal(studio, { target: { kind: 'executable', executable: makeExec(), onApply }, projectId: 'proj-1', packageId: 'pkg-1', connections: [], onClose: () => { void mounted.unmountModal() }, ...props })
      const editor = () => mounted.container.querySelector<HTMLElement>('.ssis-editor-modal')
      const expression = () => document.querySelector<HTMLElement>('.ssis-expr-modal')
      const press = (inside: HTMLElement, name: string) => act(async () => { [...inside.querySelectorAll('button')].find(button => button.textContent?.trim() === name || button.getAttribute('aria-label') === name)!.click() })
      const write = (text: string) => act(async () => { setInputValue(expression()!.querySelector('textarea')!, text) })
      const id = ssisPackageDocId('pkg-1')
      await reach?.(editor()!)
      await act(async () => { editor()!.querySelector<HTMLButtonElement>('.ssis-ed-fx-btn')!.click() })
      expect(expression()).not.toBeNull()
      return { studio, docs, confirmClose, onApply, editor, expression, press, write, id }
    }

    it('is not saved without the expression, which comes forward and can still be applied', async () => {
      const { studio, docs, onApply, editor, expression, press, write, id } = await open()
      act(() => { setInputValue(editor()!.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!, 'Typed') })
      await write('1 + 1')
      editor()!.querySelector<HTMLInputElement>('input')!.focus()
      expect(await act(async () => docs.save(id))).toBe(false)
      expect(document.activeElement).toBe(expression()!.querySelector('textarea'))
      expect(expression()!.textContent).toContain('Apply or cancel this expression first')
      await press(editor()!, 'Apply Changes')
      expect(onApply).not.toHaveBeenCalled()

      await press(expression()!, 'Apply Expression')
      expect(expression()).toBeNull()
      expect(await act(async () => docs.save(id))).toBe(true)
      expect(onApply.mock.calls[0]![0]).toMatchObject({ objectName: 'Typed', propertyExpressions: [{ expression: '1 + 1' }] })
      expect(studio.getSnapshot().dirtyDocuments).toEqual([])
    })

    it('links no shared script while the expression is not applied, as that would save the package', async () => {
      const onApply = vi.fn(), onLinkSharedTaskScript = vi.fn(async () => makeExec({ kind: 'ScriptTask' }))
      const sharedScripts = [{ name: 'Audit', kind: 'scriptTask', sourcePath: 'shared-scripts/Audit', tier: 'tierA', usageSummary: '', usages: [] }] as unknown as SsisEditorModalProps['sharedScripts']
      const { docs, editor, expression, press, write, id } = await open([], {
        target: { kind: 'executable', executable: makeExec({ kind: 'ScriptTask', creationName: 'Microsoft.ScriptTask', propertyExpressions: [{ name: 'Disable', expression: '1 == 1' }] }), onApply }, sharedScripts, onLinkSharedTaskScript
      }, async root => {
        await act(async () => { [...root.querySelectorAll<HTMLElement>('[role="radio"]')].find(card => card.textContent?.includes('Link Shared Script'))!.click() })
        await act(async () => { [...root.querySelectorAll<HTMLElement>('[role="tab"]')].find(item => item.textContent?.includes('Expressions'))!.click() })
      })
      await write('1 + 1')
      await press(editor()!, 'Apply')
      expect(await act(async () => docs.save(id))).toBe(false)
      expect(document.activeElement).toBe(expression()!.querySelector('textarea'))
      expect(onLinkSharedTaskScript).not.toHaveBeenCalled()
      await press(expression()!, 'Apply Expression')
      expect(await act(async () => docs.save(id))).toBe(true)
      expect(onLinkSharedTaskScript).toHaveBeenCalledTimes(1)
      expect(onApply.mock.calls[0]![0].propertyExpressions).toMatchObject([{ expression: '1 + 1' }])
    })

    it('counts the expression as a change of its own, asks on close, and takes it along', async () => {
      const { studio, docs, confirmClose, editor, expression, write, id } = await open(['cancel', 'save', 'discard'])
      expect(studio.getSnapshot().dirtyDocuments).toEqual([])
      await write('1 + 1')
      expect(studio.getSnapshot().dirtyDocuments).toHaveLength(1)
      await write('')
      expect(studio.getSnapshot().dirtyDocuments).toEqual([])
      await write('1 + 1')
      for (const asked of [1, 2]) {
        expect(await act(async () => docs.close(id))).toBe(false)
        expect(confirmClose).toHaveBeenCalledTimes(asked)
        expect(expression()!.querySelector('textarea')!.value).toBe('1 + 1')
        expect(document.activeElement).toBe(expression()!.querySelector('textarea'))
      }
      expect(await act(async () => docs.close(id))).toBe(true)
      expect(editor()).toBeNull()
      expect(expression()).toBeNull()
    })

    it('closes an unchanged one with it, and keeps a changed one when another is asked for', async () => {
      const { onApply, editor, expression, press, write } = await open()
      await write('1 + 1')
      await act(async () => { editor()!.querySelector<HTMLButtonElement>('.ssis-ed-fx-btn')!.click() })
      expect(expression()!.querySelector('textarea')!.value).toBe('1 + 1')
      await write('')
      await press(editor()!, 'Apply Changes')
      expect(onApply).toHaveBeenCalledTimes(1)
      expect(expression()).toBeNull()
    })
  })
})
