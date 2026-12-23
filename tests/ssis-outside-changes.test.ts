import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiResult, ReloadAnswer } from '../src/shared/contracts'
import { registerExpressionEditorHook } from '../src/shared/ssis-studio/expression-hook'
import type { SsisConnectionManagerView } from '../src/shared/ssis-studio/connections'
import type { SsisCheckPackageFilesInput, SsisFileOverwriteAnswer, SsisPackageFileCheck } from '../src/shared/ssis-studio/package-files'
import { checkSsisPackageFiles, confirmSsisFileOverwrite } from '../src/main/ssis-studio/package-files'
import { savePackageXml } from '../src/main/ssis-studio/package-xml-save'
import { SsisDocumentService } from '../src/renderer/src/ssis-studio/SsisDocumentService'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { ControlFlowHistory } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { DataFlowHistory } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'

const opened = 'a'.repeat(64), outside = 'b'.repeat(64), later = 'c'.repeat(64), written = 'd'.repeat(64)
const layout = { schemaVersion: 1, packageName: 'Sales', seededFromDesignTime: false, controlFlow: { nodes: {}, annotations: [] }, dataFlows: {}, eventHandlers: {} }
const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

/** The studio over a fake main whose file holds `disk`: a save with a base other than it is refused, like the backend's. */
function studioOver(options: { detect?: boolean; autoReload?: boolean } = {}) {
  let disk = opened
  const overwriteAnswers: SsisFileOverwriteAnswer['answer'][] = [], reloadAnswers: ReloadAnswer[] = []
  const saves: { method: string; baseSha256?: string }[] = []
  const save = <T>(method: string, value: T) => vi.fn(async (input: { baseSha256?: string }): Promise<ApiResult<T>> => {
    saves.push({ method, ...input.baseSha256 ? { baseSha256: input.baseSha256 } : {} })
    if (input.baseSha256 && input.baseSha256 !== disk && disk !== written) return { ok: false, error: 'changed', code: 'SSIS_FILE_CHANGED' }
    disk = written
    return { ok: true, value }
  })
  const properties = { objectName: 'Sales', dtsId: '{P}', protectionLevel: 'DontSaveSensitive', delayValidation: false, disableEventHandlers: false, propertyExpressions: [] }
  const variables = { packageName: 'Sales', protectionLevel: 'DontSaveSensitive', scopes: [{ id: '{P}', name: 'Sales', kind: 'package' }], variables: [], systemVariables: [], projectParameters: [], packageParameters: [] }
  const connection = { id: 'proj:{C}', projectId: 'proj', projectName: 'Etl', scope: 'project', dtsId: '{C}', name: 'Warehouse', creationName: 'OLEDB', kind: 'oledb', delayValidation: false, retainSameConnection: false,
    sanitizedConnectionString: '', hasPassword: false, secretSlotOwnerId: 'o', parsedFields: {}, propertyExpressions: [], isSqlServerTarget: true, relativePath: 'Warehouse.conmgr', fileSha256: opened } as unknown as SsisConnectionManagerView
  const confirmFileOverwrite = vi.fn(async () => ({ ok: true as const, value: { answer: overwriteAnswers.shift() ?? 'cancel', fileSha256: disk } as SsisFileOverwriteAnswer }))
  const confirmPackageReload = vi.fn(async () => ({ ok: true as const, value: reloadAnswers.shift() ?? 'no' }))
  const checkPackageFiles = vi.fn(async (input: SsisCheckPackageFilesInput) => ({
    ok: true as const,
    value: input.packages.map(({ packageId, known }): SsisPackageFileCheck => disk ? { packageId, state: known.every(version => version === disk) ? 'unchanged' : 'changed', fileSha256: disk } : { packageId, state: 'missing' })
  }))
  const getPackageVariables = vi.fn(async () => ({ ok: true as const, value: { ...variables, fileSha256: disk } }))
  const api = {
    platform: 'win32', confirmClose: vi.fn(),
    ssisStudio: {
      onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {},
      savePackageGraph: save('graph', { saved: true, layoutSaved: true, executableCount: 0, fileSha256: written }),
      saveDataFlow: save('dataFlow', { saved: true, layoutSaved: true, componentCount: 0, dataFlow: { taskId: 'df', taskRefId: 'Package\\Load', taskName: 'Load', components: [], paths: [], tracesByLineageId: {}, diagnostics: [], taskLayout: layout.controlFlow, layout, fileSha256: written } }),
      savePackageVariables: save('variables', { ...variables, fileSha256: written }),
      savePackageProperties: save('properties', { saved: true, packageName: 'Sales', dtsId: '{P}', refId: 'Package', properties, fileSha256: written }),
      saveConnection: save('connection', { ...connection, fileSha256: written }),
      savePackageLayout: vi.fn(async () => ({ ok: true, value: { saved: true } })), listConnections: vi.fn(async () => ({ ok: true, value: [connection] })),
      openWinFormsEditor: async () => ({ ok: true, value: { supported: true, changed: false, cancelled: false, dialogResult: 'OK', outsideChange: 'reload' } }),
      getPackageVariables, confirmFileOverwrite, confirmPackageReload, checkPackageFiles
    }
  }
  const studio = new SsisStudioService(api as unknown as ConstructorParameters<typeof SsisStudioService>[0], undefined, undefined, { detectExternalChanges: () => options.detect ?? true })
  const node = (id: string) => ({ id, name: `${id}.dtsx`, relativePath: `${id}.dtsx`, protectionLevel: 'DontSaveSensitive', entryPoint: false, executableCount: 0, hasLayoutSidecar: false })
  const workspace = { solutionId: 'sol', kind: 'project', name: 'Etl', trusted: true, projects: [{ id: 'proj', name: 'Etl', state: 'loaded', trusted: true, packages: ['pkg', 'closed', 'clean', 'one', 'two'].map(node), connectionManagers: [], externalScripts: [], variaLayouts: [] }] }
  const publisher = studio as unknown as { publish(next: unknown): void }
  publisher.publish({ ...studio.getSnapshot(), workspace, workspaces: [workspace] })
  const notify = vi.fn()
  const documents = new SsisDocumentService({ ssisStudio: studio, monaco: {} as never, autoReload: () => options.autoReload ?? false, notify })
  cleanups.push(() => { documents.dispose(); studio.dispose() })

  /** Opens the package's designer with one data flow, both read from the version on disk. */
  const open = (id = 'pkg') => {
    documents.openPackage({ id, name: `${id}.dtsx`, projectId: 'proj' })
    const session = documents.packages.get(id)!
    session.loaded = true
    session.authoritativeLayout = layout
    session.graphMeta = { packageName: id, relativePath: `${id}.dtsx`, dtsId: '{P}', refId: 'Package', protectionLevel: 'DontSaveSensitive', packageProperties: properties, fileSha256: disk } as never
    session.history = new ControlFlowHistory({ executables: [], precedenceConstraints: [], eventHandlers: [], layout })
    session.dataFlows.set('df', { history: new DataFlowHistory({ components: [], paths: [], layout: layout.controlFlow, tracesByLineageId: {}, diagnostics: [] }), taskMeta: { taskId: 'df', taskName: 'Load', taskRefId: 'Package\\Load' },
      tracesByLineageId: {}, diagnostics: [], selectedComponents: new Set(), selectedPaths: new Set(), activeLineageId: null, propagationPlan: null, propagationPrevCols: [], unsavedNewTask: false, fileSha256: disk })
    return session
  }
  const editGraph = (id = 'pkg') => {
    const { history } = documents.packages.get(id)!
    history!.pushLogical({ ...history!.current, packageProperties: { ...properties, description: 'Nightly' } as never })
    documents.packages.syncControlFlowDirty(id)
  }
  const draft = (key: string, target: unknown, value: unknown) => {
    documents.properties.setDraft({ targetKey: key, target, label: key, base: value, value, dirty: true, saving: false } as never)
    return key
  }
  return {
    studio, documents, saves, notify, open, editGraph, draft, properties, connection, confirmFileOverwrite, confirmPackageReload, checkPackageFiles, getPackageVariables,
    answerOverwrite: (...answers: SsisFileOverwriteAnswer['answer'][]) => { overwriteAnswers.push(...answers) },
    answerReload: (...answers: ReloadAnswer[]) => { reloadAnswers.push(...answers) },
    change: (version: string) => { disk = version },
    dirty: () => studio.getSnapshot().dirtyDocuments.map(doc => doc.id)
  }
}

describe('saving over a change another program made', () => {
  it('sends the version each editor was read from and asks once the file holds another', async () => {
    const h = studioOver()
    h.open()
    await h.documents.variables.load('proj', 'pkg', 'pkg.dtsx')
    const packageDraft = h.draft('package:closed', { kind: 'package', packageId: 'closed', packageName: 'Closed' }, { packageName: 'Closed', dtsId: '{P}', refId: 'Package', properties: h.properties, fileSha256: opened })
    const connectionDraft = h.draft('conn:proj:proj:{C}', { kind: 'connection', projectId: 'proj', connectionId: 'proj:{C}', connectionName: 'Warehouse' }, h.connection)
    const attempts: [string, () => Promise<boolean>][] = [
      ['graph', () => h.documents.packages.saveLogicalPackage('pkg')], ['dataFlow', () => h.documents.packages.saveDataFlowTask('pkg', 'df')],
      ['variables', () => h.documents.variables.save('pkg')], ['properties', () => h.documents.properties.saveDraft(packageDraft)],
      ['connection', () => h.documents.properties.saveDraft(connectionDraft)]
    ]
    h.change(outside)
    for (const [method, attempt] of attempts) {
      expect(await attempt(), method).toBe(false)
      expect(h.saves.splice(0), method).toEqual([{ method, baseSha256: opened }])
    }
    expect(h.confirmFileOverwrite.mock.calls).toEqual([[{ packageId: 'pkg' }], [{ packageId: 'pkg' }], [{ packageId: 'pkg' }], [{ packageId: 'closed' }], [{ projectId: 'proj', connectionManagerId: 'proj:{C}' }]])
    // Cancel is the user's choice, not a failure to report.
    const session = h.documents.packages.get('pkg')!
    expect([session.saveError, session.dfSaveError, h.documents.variables.get('pkg')!.error]).toEqual(['', '', ''])
    expect(h.notify).not.toHaveBeenCalled()
  })

  it('overwrites only the version asked about, and answers for the package\'s other editors too', async () => {
    const h = studioOver()
    h.open()
    h.editGraph()
    h.change(outside)
    h.confirmFileOverwrite.mockImplementationOnce(async () => {
      h.change(later) // Changed again while the question was open.
      return { ok: true, value: { answer: 'overwrite', fileSha256: outside } }
    })
    h.answerOverwrite('overwrite')
    expect(await h.documents.packages.saveLogicalPackage('pkg')).toBe(true)
    expect(h.saves.splice(0).map(save => save.baseSha256)).toEqual([opened, outside, later])
    expect(h.confirmFileOverwrite).toHaveBeenCalledTimes(2)
    expect(h.dirty()).toEqual([])

    h.change(later)
    expect(await h.documents.packages.saveDataFlowTask('pkg', 'df')).toBe(true)
    expect(h.saves.map(save => save.baseSha256)).toEqual([opened, later])
    expect(h.confirmFileOverwrite).toHaveBeenCalledTimes(2)
  })

  it('reloads every editor of the package and drops their edits', async () => {
    const h = studioOver()
    h.open()
    h.editGraph()
    await h.documents.variables.load('proj', 'pkg', 'pkg.dtsx')
    h.documents.variables.addVariable('pkg')
    expect(h.dirty()).toEqual(['pkg:pkg', 'ssis-vars:pkg'])
    h.change(outside)
    h.answerOverwrite('reload')
    expect(await h.documents.packages.saveLogicalPackage('pkg')).toBe(false)
    expect(h.dirty()).toEqual([])
    expect(h.documents.packages.get('pkg')).toMatchObject({ loaded: false, history: null, saveError: '' })
    expect(h.studio.getSnapshot().packageReloadSeqByPackage).toEqual({ pkg: 1 })
    await vi.waitFor(() => expect(h.documents.variables.fileVersion('pkg')).toBe(outside))
  })

  // Solution Explorer lists a project connection manager under an id of its own; the tray uses the one of the listing.
  it.each([['project', '3e8f1a05'], ['project', 'proj:{C}'], ['package', 'proj:{C}']])('drops the Properties edits to a %s connection manager selected as %s', async (scope, connectionId) => {
    const h = studioOver()
    const view = { ...h.connection, scope, ...(scope === 'package' ? { packageId: 'closed' } : {}) }
    const key = h.draft(`conn:proj:${connectionId}`, { kind: 'connection', projectId: 'proj', connectionId, connectionName: 'Warehouse' }, view)
    h.draft('conn:proj:other', { kind: 'connection', projectId: 'proj', connectionId: 'other', connectionName: 'Other' }, { ...h.connection, id: 'other' })
    h.change(outside)
    h.answerOverwrite('reload')
    expect(await h.documents.properties.saveDraft(key)).toBe(false)
    expect(h.dirty()).toEqual(['ssis-props:conn:proj:other'])
    expect(h.documents.properties.draft(key)).toMatchObject({ dirty: false, saving: false })
  })

  it('checks a connection expression saved from the tray, and stays quiet when the user declines', async () => {
    const h = studioOver()
    cleanups.push(registerExpressionEditorHook(async () => ({ accepted: true, expression: '@[User::Server]' })))
    h.change(outside)
    await h.studio.editConnectionExpression(h.connection, 'ServerName', '')
    expect(h.saves).toEqual([{ method: 'connection', baseSha256: opened }])
    expect(h.studio.getSnapshot().error).toBe('')
  })

  it('does not check while Tools › Options has detection off', async () => {
    const h = studioOver({ detect: false })
    h.open()
    h.change(outside)
    expect(await h.documents.packages.saveLogicalPackage('pkg')).toBe(true)
    expect(h.saves).toEqual([{ method: 'graph' }])
  })
})

describe('checking open packages when the window gets focus', () => {
  it('asks about a changed package once per change, and Yes reloads it', async () => {
    const h = studioOver()
    h.open()
    h.editGraph()
    await h.documents.checkExternalChanges()
    expect(h.checkPackageFiles).toHaveBeenLastCalledWith({ packages: [{ packageId: 'pkg', known: [opened] }] })
    expect(h.confirmPackageReload).not.toHaveBeenCalled()

    h.change(outside)
    await h.documents.checkExternalChanges()
    await h.documents.checkExternalChanges()
    expect(h.confirmPackageReload.mock.calls).toEqual([[{ packageId: 'pkg', dirty: true, more: false }]])
    // No keeps the edits, and the next save still asks before it replaces the change.
    expect(await h.documents.packages.saveLogicalPackage('pkg')).toBe(false)
    expect(h.confirmFileOverwrite).toHaveBeenCalledTimes(1)

    h.change(later)
    h.answerReload('yes')
    await h.documents.checkExternalChanges()
    expect(h.dirty()).toEqual([])
    expect(h.studio.getSnapshot().packageReloadSeqByPackage).toEqual({ pkg: 1 })
  })

  it('reloads clean packages silently with Reload modified files on, and lets Yes to All answer for the rest', async () => {
    const h = studioOver({ autoReload: true })
    for (const id of ['clean', 'one', 'two']) h.open(id)
    h.editGraph('one')
    h.editGraph('two')
    h.change(outside)
    h.answerReload('yesToAll')
    await h.documents.checkExternalChanges()
    expect(h.confirmPackageReload.mock.calls).toEqual([[{ packageId: 'one', dirty: true, more: true }]])
    expect(h.studio.getSnapshot().packageReloadSeqByPackage).toEqual({ clean: 1, one: 1, two: 1 })
  })

  it('does not ask again about a reloaded package whose hidden tab has not read the file yet', async () => {
    const h = studioOver()
    for (const id of ['one', 'two']) h.open(id)
    await h.documents.variables.load('proj', 'two', 'two.dtsx')
    h.change(outside)
    h.answerReload('yes', 'yes')
    await h.documents.checkExternalChanges()
    h.open('one') // Only the tab in front reads its package again.
    await h.documents.checkExternalChanges()
    await h.documents.checkExternalChanges()
    expect(h.confirmPackageReload).toHaveBeenCalledTimes(2)
  })

  it('counts edits to a connection manager inside the package as unsaved changes to it', async () => {
    const h = studioOver({ autoReload: true })
    h.open('clean')
    h.draft('conn:proj:proj:{C}', { kind: 'connection', projectId: 'proj', connectionId: 'proj:{C}', connectionName: 'Files' }, { ...h.connection, scope: 'package', packageId: 'clean' })
    h.change(outside)
    await h.documents.checkExternalChanges()
    expect(h.confirmPackageReload.mock.calls).toEqual([[{ packageId: 'clean', dirty: true, more: false }]])
    expect(h.dirty()).toEqual(['ssis-props:conn:proj:proj:{C}'])
  })

  it('checks more open packages than one request may name', async () => {
    const h = studioOver()
    const open = Array.from({ length: 257 }, (_, index) => ({ packageId: `p${index}`, name: `p${index}`, known: [opened] }))
    await h.studio.checkExternalChanges(open, { autoReload: false, deleted: vi.fn() })
    expect(h.checkPackageFiles.mock.calls.map(([input]) => input.packages.length)).toEqual([256, 1])
  })

  it('reports a deleted package once and keeps its tab', async () => {
    const h = studioOver()
    h.open()
    h.change('')
    await h.documents.checkExternalChanges()
    await h.documents.checkExternalChanges()
    expect(h.notify.mock.calls.map(([notice]) => notice.message)).toEqual(['pkg.dtsx was deleted or moved outside Varia SQL Manager. Its tab shows the version that was open.'])
    expect(h.documents.getSnapshot().documents).toHaveLength(1)
  })
})

describe('main\'s side of the check', () => {
  const session = (files: { state: string; fileSha256?: string }[]) => ({
    resolvePackageTarget: (id: string) => {
      if (id === 'closed') throw new Error('Unknown package.')
      return { canonicalRoot: 'C:\\etl', canonicalPath: `C:\\etl\\${id}.dtsx` }
    },
    resolveConnectionProject: () => ({ canonicalPath: '/etl/Etl.dtproj' }),
    requestTrackedBackend: vi.fn(async () => ({ files }))
  }) as never

  it('names packages by main\'s own paths and leaves out one closed meanwhile', async () => {
    const target = session([{ state: 'changed', fileSha256: outside }])
    expect(await checkSsisPackageFiles(target, { packages: [{ packageId: 'closed', known: [opened] }, { packageId: 'pkg', known: [opened] }] }))
      .toEqual([{ packageId: 'pkg', state: 'changed', fileSha256: outside }])
    expect((target as { requestTrackedBackend: ReturnType<typeof vi.fn> }).requestTrackedBackend).toHaveBeenCalledWith('ssisStudio.checkPackageFiles', { files: [{ rootPath: 'C:\\etl', packagePath: 'C:\\etl\\pkg.dtsx', known: [opened] }] })
  })

  it('returns the version on disk before the question, for a package and for a connection manager file', async () => {
    const overwrite = vi.fn(async () => 'overwrite' as const)
    const deps = { session: session([{ state: 'unchanged', fileSha256: outside }]), connections: { connectionFile: (_project: string, id: string) => id === 'known' ? 'Warehouse.conmgr' : undefined }, fileChangePrompts: { overwrite, reload: vi.fn() } }
    expect(await confirmSsisFileOverwrite(deps, { packageId: 'pkg' })).toEqual({ answer: 'overwrite', fileSha256: outside })
    expect(await confirmSsisFileOverwrite(deps, { projectId: 'proj', connectionManagerId: 'known' })).toEqual({ answer: 'overwrite', fileSha256: outside })
    expect(overwrite.mock.calls.map(([path]: string[]) => path!.replaceAll('\\', '/'))).toEqual(['C:/etl/pkg.dtsx', '/etl/Warehouse.conmgr'])
    expect(await confirmSsisFileOverwrite(deps, { projectId: 'proj', connectionManagerId: 'gone' })).toEqual({ answer: 'cancel' })
    await expect(confirmSsisFileOverwrite({ ...deps, session: session([{ state: 'unreadable' }]) }, { packageId: 'pkg' })).rejects.toThrow('pkg.dtsx could not be read')
    expect(overwrite).toHaveBeenCalledTimes(2)
  })

  it.each(['overwrite', 'reload', 'cancel'] as const)('asks before a native editor replaces an outside change, and answers %s', async answer => {
    const bases: unknown[] = []
    const invokeBackend = vi.fn(async (_method: string, params: { baseSha256?: string }) => {
      bases.push(params.baseSha256)
      if (params.baseSha256 && params.baseSha256 !== outside) throw Object.assign(new Error('changed'), { code: 'SSIS_FILE_CHANGED' })
      return { saved: true, executableCount: 3, protectionLevel: 'DontSaveSensitive' }
    })
    const ask = vi.fn(async () => ({ answer, fileSha256: outside }))
    const save = (detect: boolean) => savePackageXml(
      { session: { invokeBackend, updatePackageMetadata: vi.fn() } as never, outsideChanges: { detect: async () => detect, ask } },
      { packageId: 'pkg', canonicalRoot: '/etl', canonicalPath: '/etl/pkg.dtsx', relativePath: 'pkg.dtsx' } as never, '<x/>', { baseSha256: opened, cleanGitMode: true }
    )
    expect(await save(true)).toEqual(answer === 'overwrite' ? { executableCount: 3 } : { outsideChange: answer })
    expect(ask).toHaveBeenCalledWith('pkg')
    expect(bases.splice(0)).toEqual(answer === 'overwrite' ? [opened, outside] : [opened])
    // Tools › Options has detection off.
    expect(await save(false)).toEqual({ executableCount: 3 })
    expect(bases).toEqual([undefined])
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('reads the package again when the user keeps the outside version over a native editor\'s changes', async () => {
    const h = studioOver()
    h.open()
    await h.studio.openWinFormsEditor({ packageId: 'pkg', targetKind: 'task', taskName: 'Load', targetTypeLabel: 'Data Flow Task' })
    expect(h.documents.packages.get('pkg')!.loaded).toBe(false)
    expect(h.studio.getSnapshot().packageReloadSeqByPackage).toEqual({ pkg: 1 })
  })
})
