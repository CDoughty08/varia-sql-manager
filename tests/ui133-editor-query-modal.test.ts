// @vitest-environment happy-dom
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../src/renderer/src/core/events'
import { domFocusAdapter, returnFocusBeside } from '../src/renderer/src/core/focus'
import { modalOpen, openModal } from '../src/renderer/src/core/modal'
import { guardModals, syncModalInert } from '../src/renderer/src/core/modal-guard'
import { watchModals } from '../src/renderer/src/core/windows'
import { WorkbenchProvider, useServiceSnapshot } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import QueryBar from '../src/renderer/src/QueryBar'
import UnsavedDocumentsDialog from '../src/renderer/src/UnsavedDocumentsDialog'
import { QueryService } from '../src/renderer/src/services/queries'
import { SafetyGuardService } from '../src/renderer/src/services/safety-guard'
import { SafetyPromptService } from '../src/renderer/src/services/safety-prompts'
import { UnsavedReviewService } from '../src/renderer/src/services/unsaved-review'
import { WorkspaceService } from '../src/renderer/src/services/workspace'
import SsisStudioModals from '../src/renderer/src/ssis-studio/SsisStudioModals'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { serializeCrossEngineSql } from '../src/shared/multi-query'
import { defaultSettings } from '../src/shared/settings/catalog'
import type { ClassifiedStatement } from '../src/shared/safety/guardrails'
import { deferred, documentFixture, TestModel } from './fixtures/documents'
import { connectionInfo, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(cleanup => cleanup())
  vi.restoreAllMocks()
})

const makeStatement = (overrides: Partial<ClassifiedStatement> = {}): ClassifiedStatement => ({
  category: 'dmlUnscoped',
  kind: 'DELETE (no WHERE)',
  startLine: 1,
  startColumn: 1,
  endLine: 1,
  endColumn: 24,
  batchNumber: 1,
  tempOnly: false,
  readOnlyAllowed: false,
  summary: 'DELETE FROM dbo.Orders',
  readOnlyReason: 'DELETE is not allowed in Read-Only mode.',
  ...overrides
})

describe('UI-504 (#1732): Cross-Engine Split <-> File undo safety, edits counter, and dirty baseline', () => {
  it('preserves GoogleSQL on Ctrl+Z after Split -> File and prevents dialect dump on Ctrl+Z after File -> Split', () => {
    const f = documentFixture()
    const doc = f.documents.openMultiQuery({
      mode: 'cross',
      targets: [],
      sql: 'SELECT 1 AS tsql',
      bigQuerySql: 'SELECT 2 AS bq',
      eol: 'crlf'
    })
    const primary = f.documents.getModel(doc.id) as unknown as TestModel
    const secondary = f.documents.getSecondaryModel(doc.id) as unknown as TestModel
    primary.edit('SELECT 10 AS tsql')
    secondary.edit('SELECT 20 AS bq')
    expect(f.documents.get(doc.id)?.dirty).toBe(true)

    const editsBeforeFile = f.documents.editRevision(doc.id)
    expect(f.documents.setCrossView(doc.id, 'file')).toEqual({ ok: true })
    expect(f.documents.editRevision(doc.id)).toBe(editsBeforeFile + 1)
    expect(primary.getEOL()).toBe('\r\n')
    const expectedCombined = serializeCrossEngineSql('SELECT 10 AS tsql', 'SELECT 20 AS bq', '\r\n')
    expect(primary.getValue()).toBe(expectedCombined)

    // Ctrl+Z right after Split -> File must NOT undo the merge or delete GoogleSQL.
    primary.undo()
    expect(primary.getValue()).toBe(expectedCombined)
    expect(f.documents.getCrossEngineScripts(doc.id)).toMatchObject({
      ok: true,
      sqlserver: 'SELECT 10 AS tsql',
      bigquery: 'SELECT 20 AS bq'
    })

    // Typing after the switch and undoing only reverts the post-switch edit, never the view switch.
    primary.edit(`${expectedCombined}\r\nSELECT 30`)
    primary.undo()
    expect(primary.getValue()).toBe(expectedCombined)

    // File -> Split preserves CRLF on single-line text, increments edits, and Ctrl+Z does not dump -- #Dialect into primary.
    const editsBeforeSplit = f.documents.editRevision(doc.id)
    expect(f.documents.setCrossView(doc.id, 'split')).toEqual({ ok: true })
    expect(f.documents.editRevision(doc.id)).toBe(editsBeforeSplit + 1)
    expect(primary.getValue()).toBe('SELECT 10 AS tsql')
    expect(primary.getEOL()).toBe('\r\n')
    const newSecondary = f.documents.getSecondaryModel(doc.id) as unknown as TestModel
    expect(newSecondary.getValue()).toBe('SELECT 20 AS bq')
    expect(newSecondary.getEOL()).toBe('\r\n')
    primary.undo()
    expect(primary.getValue()).toBe('SELECT 10 AS tsql')

    f.documents.dispose()
  })

  it('recomputes saved version baselines so dirty flags clear cleanly after switching views on clean or partially-dirty files', async () => {
    const f = documentFixture()
    const file = { id: 'f-cross', name: 'cross.sql', path: 'C:/cross.sql', encoding: 'utf8' as const, readOnly: false }
    const doc = f.documents.openMultiQuery({
      mode: 'cross',
      targets: [],
      sql: 'SELECT 1',
      bigQuerySql: 'SELECT 2',
      file
    })
    expect(f.documents.get(doc.id)?.dirty).toBe(false)

    // Edit only T-SQL so the document is dirty, switch Split -> File -> Split:
    // secondary still matches its saved baseline, and reverting primary clears dirty.
    const primary = f.documents.getModel(doc.id) as unknown as TestModel
    primary.edit('SELECT 99')
    expect(f.documents.get(doc.id)?.dirty).toBe(true)

    expect(f.documents.setCrossView(doc.id, 'file')).toEqual({ ok: true })
    expect(f.documents.get(doc.id)?.dirty).toBe(true)

    expect(f.documents.setCrossView(doc.id, 'split')).toEqual({ ok: true })
    expect(f.documents.get(doc.id)?.dirty).toBe(true)

    // Editing secondary and undoing preserves its clean baseline; reverting primary clears dirty completely.
    const sec = f.documents.getSecondaryModel(doc.id) as unknown as TestModel
    sec.edit('SELECT 222')
    sec.undo()
    expect(sec.getValue()).toBe('SELECT 2')
    expect(f.documents.get(doc.id)?.dirty).toBe(true)

    primary.edit('SELECT 1')
    expect(f.documents.get(doc.id)?.dirty).toBe(false)

    // Clean document switched Split -> File -> edit -> Undo clears dirty via savedVersionId.
    expect(f.documents.setCrossView(doc.id, 'file')).toEqual({ ok: true })
    expect(f.documents.get(doc.id)?.dirty).toBe(false)
    primary.edit(serializeCrossEngineSql('SELECT 5', 'SELECT 2'))
    expect(f.documents.get(doc.id)?.dirty).toBe(true)
    primary.undo()
    expect(f.documents.get(doc.id)?.dirty).toBe(false)

    f.documents.dispose()
  })
})

describe('UI-506 (#1734): hidden workspace modal guard and portaled SSIS modals on workspace switch', () => {
  it('ignores [aria-modal="true"] inside [data-workspace-hidden="true"] in modal-guard, modalOpen, openModal, watchModals, and focus restoration', async () => {
    const app = document.createElement('div')
    app.className = 'app'
    const header = document.createElement('header')
    const stack = document.createElement('div')
    stack.className = 'workspace-stack'
    const sqlLayer = document.createElement('div')
    sqlLayer.className = 'workspace-layer'
    sqlLayer.dataset.workspace = 'sql'
    sqlLayer.dataset.workspaceHidden = 'true'
    sqlLayer.inert = true
    sqlLayer.setAttribute('inert', '')

    const ssisLayer = document.createElement('div')
    ssisLayer.className = 'workspace-layer'
    ssisLayer.dataset.workspace = 'ssis'
    const inlineBackdrop = document.createElement('div')
    inlineBackdrop.className = 'modal-backdrop'
    const inlineDialog = document.createElement('div')
    inlineDialog.setAttribute('role', 'dialog')
    inlineDialog.setAttribute('aria-modal', 'true')
    inlineBackdrop.append(inlineDialog)
    ssisLayer.append(inlineBackdrop)

    const footer = document.createElement('footer')
    stack.append(sqlLayer, ssisLayer)
    app.append(header, stack, footer)
    document.body.append(app)
    cleanups.push(() => app.remove())

    const guard = guardModals(document, {
      directRoots: [document.body, app, sqlLayer],
      subtreeRoots: [ssisLayer]
    })
    cleanups.push(() => guard.dispose())

    expect(modalOpen()).toBe(true)
    expect(openModal()).toBe(inlineDialog)
    expect(header.hasAttribute('inert')).toBe(true)
    expect(footer.hasAttribute('inert')).toBe(true)

    // Programmatic SSIS -> SQL workspace switch hides ssisLayer and reveals sqlLayer.
    ssisLayer.dataset.workspaceHidden = 'true'
    ssisLayer.inert = true
    ssisLayer.setAttribute('inert', '')
    delete sqlLayer.dataset.workspaceHidden
    sqlLayer.inert = false
    sqlLayer.removeAttribute('inert')
    guard.setRoots({ directRoots: [document.body, app, sqlLayer], subtreeRoots: [] })
    syncModalInert(document)

    expect(modalOpen()).toBe(false)
    expect(openModal()).toBeUndefined()
    expect(sqlLayer.hasAttribute('inert')).toBe(false)
    expect(header.hasAttribute('inert')).toBe(false)
    expect(footer.hasAttribute('inert')).toBe(false)

    // watchModals must treat a hidden-workspace modal as closed so opening a real main-window modal triggers opened().
    const opened = vi.fn()
    const stopWatching = watchModals(document, opened)
    cleanups.push(() => stopWatching.dispose())
    const visibleModal = document.createElement('div')
    visibleModal.setAttribute('role', 'dialog')
    visibleModal.setAttribute('aria-modal', 'true')
    document.body.append(visibleModal)
    cleanups.push(() => visibleModal.remove())
    await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(1))
    visibleModal.remove()

    // domFocusAdapter.restore and returnFocusBeside must ignore hidden-workspace modals and restore focus to SQL workspace.
    const focusActive = vi.fn()
    const adapter = domFocusAdapter({
      getSnapshot: () => ({ documents: [{ id: 'doc-1' }], activeId: 'doc-1' } as never),
      focusActive
    })
    adapter.restore(undefined)
    expect(focusActive).toHaveBeenCalledTimes(1)

    const sqlButton = document.createElement('button')
    sqlButton.textContent = 'SQL Target'
    sqlLayer.append(sqlButton)
    const otherwise = vi.fn()
    returnFocusBeside(sqlButton, '.closing-dialog', otherwise)
    expect(document.activeElement).toBe(sqlButton)
    expect(otherwise).not.toHaveBeenCalled()

    returnFocusBeside(null, '.closing-dialog', otherwise)
    expect(otherwise).toHaveBeenCalledTimes(1)
  })

  it('portals all 7 workspace-scoped SSIS modals to document.body and dismisses them on programmatic SSIS -> SQL switch', async () => {
    const workspace = new WorkspaceService({ initial: 'ssis' })
    const studio = new SsisStudioService({ platform: 'win32', workspace } as unknown as ConstructorParameters<typeof SsisStudioService>[0])
    vi.spyOn(studio, 'checkBlueprintUpdates').mockResolvedValue({ instances: [] } as never)
    const publish = (next: object) => (studio as unknown as { publish(next: unknown): void }).publish({ ...studio.getSnapshot(), ...next })
    cleanups.push(() => { studio.dispose(); workspace.dispose() })

    const ssisLayer = document.createElement('div')
    ssisLayer.dataset.workspace = 'ssis'
    document.body.append(ssisLayer)
    const root = createRoot(ssisLayer)
    cleanups.push(() => { act(() => root.unmount()); ssisLayer.remove() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { ssisStudio: studio, workspace, dialogWindows: false, platform: 'win32' } as unknown as Workbench,
        children: createElement(SsisStudioModals, { liveConnections: [] as never })
      }))
    })

    const lockedProject = {
      id: 'proj-locked',
      name: 'LockedProj',
      projectKey: 'proj-locked',
      relativePath: 'LockedProj/LockedProj.dtproj',
      isExternal: false,
      trusted: true,
      state: 'locked' as const,
      vaultUnlocked: false,
      startup: true,
      deploymentModel: 'Project' as const,
      targetServerVersion: 'SQLServer2022' as const,
      protectionLevel: 'EncryptSensitiveWithPassword' as const,
      requiresPassword: true,
      hasProjectParams: false,
      projectParamCount: 0,
      sensitiveParamCount: 0,
      packages: [],
      connectionManagers: [],
      externalScripts: [],
      variaLayouts: []
    }
    await act(async () => {
      publish({
        workspace: {
          ...studio.getSnapshot().workspace,
          kind: 'solution',
          solutionId: 'sln-1',
          name: 'Contoso',
          projects: [lockedProject]
        },
        workspaces: [{
          ...studio.getSnapshot().workspace,
          kind: 'solution',
          solutionId: 'sln-1',
          name: 'Contoso',
          projects: [lockedProject]
        }]
      })
    })

    const cases: readonly { name: string; open: () => void; isOpen: () => boolean }[] = [
      {
        name: 'SolutionAppearanceDialog',
        open: () => studio.openSolutionAppearanceModal({ solutionId: 'sln-1', name: 'Contoso', favorite: false }),
        isOpen: () => !!studio.getSnapshot().solutionAppearanceModal
      },
      {
        name: 'PackageNameModal',
        open: () => studio.openNewPackageModal('proj-locked'),
        isOpen: () => !!studio.getSnapshot().packageNameModal
      },
      {
        name: 'DeleteConfirmModal',
        open: () => studio.requestDeletePackage('proj-locked', 'pkg-1', 'Load.dtsx'),
        isOpen: () => !!studio.getSnapshot().deleteConfirmModal
      },
      {
        name: 'UnlockModal',
        open: () => studio.openUnlockModal('proj-locked'),
        isOpen: () => !!studio.getSnapshot().unlockModalProjectId
      },
      {
        name: 'VaultModal',
        open: () => studio.openVaultModal(),
        isOpen: () => studio.getSnapshot().vaultModalOpen
      },
      {
        name: 'NewProjectModal',
        open: () => studio.openNewProjectModal('newSolution'),
        isOpen: () => studio.getSnapshot().newProjectModalOpen
      },
      {
        name: 'BlueprintUpdateModal',
        open: () => studio.openBlueprintUpdateModal(),
        isOpen: () => studio.getSnapshot().blueprintUpdateModalOpen
      }
    ]

    for (const item of cases) {
      await act(async () => {
        workspace.switchTo('ssis')
        item.open()
      })
      expect(item.isOpen(), `${item.name} should be open`).toBe(true)
      const dialog = document.querySelector('[aria-modal="true"]')
      expect(dialog, `${item.name} should render [aria-modal="true"]`).not.toBeNull()
      // Must be portaled into document.body (.modal-portal), never inline inside ssisLayer.
      expect(ssisLayer.contains(dialog!), `${item.name} must not render inline inside ssisLayer`).toBe(false)
      expect(dialog!.closest('.modal-portal')?.parentElement).toBe(document.body)

      // Programmatic SSIS -> SQL switch must dismiss the modal cleanly.
      await act(async () => { workspace.switchTo('sql') })
      expect(item.isOpen(), `${item.name} should dismiss on SSIS -> SQL switch`).toBe(false)
      expect(document.querySelector('[aria-modal="true"]'), `${item.name} modal should unmount`).toBeNull()
    }
  })
})

describe('UI-526 (#1754): onShellFault settles UnsavedReviewService and UnsavedDocumentsDialog cleans up on unmount', () => {
  it('settles pending unsavedReview in onShellFault so files.closeWindow never deadlocks on documents.busy', async () => {
    const workbenchSrc = readFileSync(join('src', 'renderer', 'src', 'core', 'workbench.ts'), 'utf8')
    expect(workbenchSrc).toMatch(/onShellFault:\s*\(\)\s*=>\s*\{[\s\S]*?unsavedReview\.dispose\(\)/)

    const fx = workbenchFixture()
    cleanups.push(() => fx.dispose())
    fx.api.hotExit = true
    fx.documents.create('a.sql', 'SELECT 1', 'master', undefined, true)
    fx.documents.create('b.sql', 'SELECT 2', 'master', undefined, true)

    // Start a document task waiting on unsavedReview.ask(...) (as Close All does), leaving documents.busy === true.
    let reviewResolved = false
    const closeAllTask = fx.documents.runTask(async () => {
      const answer = await fx.unsavedReview.ask([
        { id: 'a', name: 'a.sql', place: 'Not saved to a file' },
        { id: 'b', name: 'b.sql', place: 'Not saved to a file' }
      ])
      expect(answer).toBeUndefined()
      reviewResolved = true
    })
    expect(fx.documents.getSnapshot().busy).toBe(true)

    // Start window close while documents.busy is true.
    const closing = fx.files.closeWindow(async () => {})

    // Simulate onShellFault settling unsavedReview via dispose().
    fx.unsavedReview.dispose()
    await closeAllTask
    expect(reviewResolved).toBe(true)

    // window.close unblocks immediately and finishes cleanly instead of hanging forever on idle().
    await closing
    expect(fx.documents.getSnapshot().busy).toBe(false)
    expect(fx.api.closeWindow).toHaveBeenCalledTimes(1)

    // Subsequent ask() calls after dispose() settle immediately to undefined without hanging.
    await expect(fx.unsavedReview.ask([{ id: 'c', name: 'c.sql', place: 'Not saved to a file' }])).resolves.toBeUndefined()
  })

  it('settles pending prompt on unexpected UnsavedDocumentsDialog unmount while surviving StrictMode replay', async () => {
    const unsavedReview = new UnsavedReviewService()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); unsavedReview.dispose(); host.remove() })

    function Host() {
      const docs = useServiceSnapshot(unsavedReview)
      return docs ? createElement(UnsavedDocumentsDialog, { documents: docs }) : null
    }

    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(WorkbenchProvider, {
        workbench: { unsavedReview } as unknown as Workbench,
        children: createElement(Host)
      })))
    })

    let settled = false
    let pending!: Promise<ReadonlySet<string> | undefined>
    await act(async () => {
      pending = unsavedReview.ask([{ id: 'a', name: 'a.sql', place: 'C:/a.sql' }])
      void pending.then(() => { settled = true })
    })
    // Flush microtasks: StrictMode's double-mount must NOT cancel the open prompt.
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()

    // Unexpected unmount (e.g. error boundary) must settle the pending promise to undefined.
    await act(async () => { root.unmount() })
    await expect(pending).resolves.toBeUndefined()
    expect(unsavedReview.getSnapshot()).toBeUndefined()
  })
})

describe('UI-527 (#1755): QueryService.run post-gate drift checks, SafetyGuardService revision capture, and ReadOnlyLockChip', () => {
  function queryGateHarness(provider: 'sqlserver' | 'bigquery' = 'sqlserver') {
    const events = new EventBus()
    const docFx = documentFixture()
    const connection = {
      id: '11111111-1111-4111-8111-111111111111',
      server: provider === 'bigquery' ? 'bq-proj' : 'prod-sql',
      database: provider === 'bigquery' ? 'analytics' : 'Sales',
      serverVersion: '16.0',
      generation: 1,
      providerId: provider,
      environment: 'Production' as string,
      lost: false
    }
    let liveConnection: typeof connection | undefined = connection
    const api = {
      execute: vi.fn().mockResolvedValue({
        ok: true,
        value: { status: 'completed', rowsAffected: 0, elapsedMs: 1, resultSets: [], messages: [], messagesTruncated: false, discardedResultSets: 0, completedAt: '' }
      }),
      cancel: vi.fn(),
      confirmSessions: vi.fn(),
      querySessionState: vi.fn(),
      classifySafety: vi.fn()
    }
    const results = { begin: vi.fn(), finish: vi.fn().mockResolvedValue(undefined) }
    const queries = new QueryService(
      docFx.documents,
      api as never,
      id => (liveConnection && id === liveConnection.id ? liveConnection : undefined) as never,
      events,
      results as never,
      undefined,
      undefined,
      () => defaultSettings
    )
    const tab = docFx.documents.newQuery('DELETE FROM dbo.Orders;', 'Test.sql', connection.id, connection.database)
    cleanups.push(() => { queries.dispose(); docFx.documents.dispose() })
    return {
      events,
      documents: docFx.documents,
      model: () => docFx.model(tab.id),
      connection,
      setConnection: (next: typeof connection | undefined) => { liveConnection = next },
      api,
      results,
      queries,
      tab
    }
  }

  it.each(['database', 'disconnect', 'lost', 'generation', 'environment', 'lockOn', 'lockOff'] as const)(
    'aborts before api.execute if %s drifts during async safetyGate',
    async drift => {
      const h = queryGateHarness('sqlserver')
      if (drift === 'lockOff') h.documents.update(h.tab.id, { readOnlyLock: true })
      if (drift === 'environment') h.connection.environment = 'Development'
      const gate = deferred<{ allowed: boolean }>()
      h.queries.setSafetyGate(() => gate.promise)

      const run = h.queries.execute(h.tab.id)
      expect(h.queries.isRunning(h.tab.id)).toBe(true)

      if (drift === 'database') h.documents.update(h.tab.id, { database: 'Archive' })
      if (drift === 'disconnect') h.setConnection(undefined)
      if (drift === 'lost') h.connection.lost = true
      if (drift === 'generation') h.connection.generation = 2
      if (drift === 'environment') h.connection.environment = 'Production'
      if (drift === 'lockOn') h.documents.update(h.tab.id, { readOnlyLock: true })
      if (drift === 'lockOff') h.documents.update(h.tab.id, { readOnlyLock: false })

      gate.resolve({ allowed: true })
      await run

      expect(h.api.execute).not.toHaveBeenCalled()
      expect(h.results.begin).not.toHaveBeenCalled()
      expect(h.queries.isRunning(h.tab.id)).toBe(false)
    }
  )

  it.each(['dataset', 'disconnect', 'lockOn'] as const)(
    'aborts before api.execute if %s drifts during async BigQuery costGate',
    async drift => {
      const h = queryGateHarness('bigquery')
      const gate = deferred<boolean>()
      h.queries.setCostGate(() => gate.promise)

      const run = h.queries.execute(h.tab.id)
      expect(h.queries.isRunning(h.tab.id)).toBe(true)

      if (drift === 'dataset') h.documents.update(h.tab.id, { database: 'other_dataset' })
      if (drift === 'disconnect') h.setConnection(undefined)
      if (drift === 'lockOn') h.documents.update(h.tab.id, { readOnlyLock: true })

      gate.resolve(true)
      await run

      expect(h.api.execute).not.toHaveBeenCalled()
      expect(h.results.begin).not.toHaveBeenCalled()
      expect(h.queries.isRunning(h.tab.id)).toBe(false)
    }
  )

  it('captures revision before classifySafety() and rejects edits, DB switches, or lock flips during classifySafety()', async () => {
    const h = queryGateHarness('sqlserver')
    const safetyPrompts = new SafetyPromptService()
    const monaco = { MarkerSeverity: { Error: 8 }, editor: { setModelMarkers: vi.fn() } } as never
    const safetyGuard = new SafetyGuardService({
      api: h.api,
      monaco,
      documents: h.documents,
      connections: { get: id => (id === h.connection.id && !h.connection.lost ? h.connection : undefined) as never },
      queries: h.queries,
      settings: { getSnapshot: () => ({ values: defaultSettings }) },
      safetyPrompts,
      events: h.events
    })
    cleanups.push(() => { safetyGuard.dispose(); safetyPrompts.dispose() })
    h.queries.setSafetyGate((tabId, sql, origin, signal, map, guard) => safetyGuard.beforeExecute(tabId, sql, origin, signal, map, guard))

    // 1. Editing SQL while classifySafety() is in flight must reject before even opening the safety prompt.
    const classify1 = deferred<{ ok: true; value: { dialect: 'sqlserver'; statements: ClassifiedStatement[]; hasSyntaxErrors: boolean; readOnlySafe: boolean } }>()
    h.api.classifySafety.mockReturnValueOnce(classify1.promise)
    const run1 = h.queries.execute(h.tab.id)
    h.model().edit('DROP TABLE dbo.Orders;')
    classify1.resolve({ ok: true, value: { dialect: 'sqlserver', statements: [makeStatement()], hasSyntaxErrors: false, readOnlySafe: false } })
    await run1
    expect(safetyPrompts.shownFor(h.tab.id)).toBeUndefined()
    expect(safetyPrompts.getSnapshot().tabs.size).toBe(0)
    expect(h.api.execute).not.toHaveBeenCalled()

    // 2. Flipping readOnlyLock OFF while classifySafety() is in flight in Read-Only mode must reject cleanly.
    h.documents.update(h.tab.id, { readOnlyLock: true })
    const classify2 = deferred<{ ok: true; value: { dialect: 'sqlserver'; statements: ClassifiedStatement[]; hasSyntaxErrors: boolean; readOnlySafe: boolean } }>()
    h.api.classifySafety.mockReturnValueOnce(classify2.promise)
    const run2 = h.queries.execute(h.tab.id)
    h.documents.update(h.tab.id, { readOnlyLock: false })
    classify2.resolve({ ok: true, value: { dialect: 'sqlserver', statements: [makeStatement({ category: 'readOnly', readOnlyAllowed: true })], hasSyntaxErrors: false, readOnlySafe: true } })
    await run2
    expect(h.api.execute).not.toHaveBeenCalled()
    expect(h.queries.getSnapshot()[h.tab.id]?.readOnlyBlocked).toBeUndefined()
  })

  it('disables ReadOnlyLockChip while a query is running (including async gates) and re-enables once finished', async () => {
    const fx = workbenchFixture()
    cleanups.push(() => fx.dispose())
    const info = connectionInfo('srv-ro')
    fx.connect(info)
    const q = fx.documents.create('ro.sql', 'SELECT 1', 'master', info.id)
    const gate = deferred<{ allowed: boolean }>()
    fx.queries.setSafetyGate(() => gate.promise)

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: () => undefined }
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: { ...fx, theme } as unknown as Workbench,
        children: createElement(QueryBar, { tabId: q.id })
      }))
    })

    const lockButton = () => host.querySelector<HTMLButtonElement>('button.query-lock-button')!
    expect(lockButton().disabled).toBe(false)

    let run!: Promise<void>
    await act(async () => { run = fx.queries.execute(q.id) })
    expect(fx.queries.isRunning(q.id)).toBe(true)
    expect(lockButton().disabled).toBe(true)

    // Clicking the disabled chip cannot flip readOnlyLock mid-gate.
    await act(async () => { lockButton().click() })
    expect(fx.documents.get(q.id)?.readOnlyLock).toBeFalsy()

    await act(async () => {
      gate.resolve({ allowed: false })
      await run
    })
    expect(fx.queries.isRunning(q.id)).toBe(false)
    expect(lockButton().disabled).toBe(false)
  })
})
