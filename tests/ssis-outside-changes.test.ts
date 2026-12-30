import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiResult, ReloadAnswer } from '../src/shared/contracts'
import { registerExpressionEditorHook } from '../src/shared/ssis-studio/expression-hook'
import type { SsisConnectionManagerView } from '../src/shared/ssis-studio/connections'
import { ssisNotSavedMessage, type SsisCheckPackageFilesInput, type SsisFileOverwriteAnswer, type SsisOutsideChange, type SsisPackageFileCheck } from '../src/shared/ssis-studio/package-files'
import type { SsisRemoteWinFormsEvent } from '../src/shared/ssis-studio/remote-winforms'
import { WinFormsModalCoordinator } from '../src/main/ssis-host/winforms-modal'
import { SsisConnectionsService } from '../src/main/ssis-studio/connections'
import { loadSsisDataFlow, saveSsisDataFlow } from '../src/main/ssis-studio/dataflow'
import { loadSsisPackageGraph, saveSsisPackageGraph } from '../src/main/ssis-studio/graph'
import { SsisExecutionRouter, type ISsisExecutionProvider } from '../src/main/ssis-studio/execution-router'
import { SsisRemoteExtensionEditorService } from '../src/main/ssis-studio/remote-extension-editor'
import { RemoteWinFormsClient, type RdpProcessLike } from '../src/main/ssis-studio/remote-winforms-client'
import { SsisPackageOps } from '../src/main/ssis-studio/session/package-ops'
import { checkSsisPackageFiles, confirmSsisFileOverwrite } from '../src/main/ssis-studio/package-files'
import { savePackageXml } from '../src/main/ssis-studio/package-xml-save'
import { SsisWinFormsService } from '../src/main/ssis-studio/winforms'
import { SsisDocumentService } from '../src/renderer/src/ssis-studio/SsisDocumentService'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { ControlFlowHistory } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { DataFlowHistory } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'

const opened = 'a'.repeat(64), outside = 'b'.repeat(64), later = 'c'.repeat(64)
/** What Varia's own saves write, in order. */
const written = [...'def0123'].map(digit => digit.repeat(64))
const layout = { schemaVersion: 1, packageName: 'Sales', seededFromDesignTime: false, controlFlow: { nodes: {}, annotations: [] }, dataFlows: {}, eventHandlers: {} }
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

/**
 * The studio over a fake main whose file holds `disk`. Like the backend, it refuses a save based on anything but `disk` or,
 * while `disk` is Varia's own last write, a version from the same unbroken run of its writes (`own`).
 */
function studioOver(options: { detect?: boolean; autoReload?: boolean; native?: SsisFileOverwriteAnswer['answer'] } = {}) {
  let disk = opened, own: string[] = [], writes = 0
  const current = (known: string) => known === disk || own.at(-1) === disk && own.includes(known)
  const overwriteAnswers: SsisFileOverwriteAnswer['answer'][] = [], reloadAnswers: ReloadAnswer[] = []
  const saves: { method: string; baseSha256?: string }[] = []
  const save = <T>(method: string, value: (fileSha256: string) => T) => vi.fn(async (input: { baseSha256?: string }): Promise<ApiResult<T>> => {
    saves.push({ method, ...input.baseSha256 ? { baseSha256: input.baseSha256 } : {} })
    if (input.baseSha256 && !current(input.baseSha256)) return { ok: false, error: 'changed', code: 'SSIS_FILE_CHANGED' }
    const next = written[writes++]!
    own = [...own.at(-1) === disk ? own : [disk], next]
    disk = next
    return { ok: true, value: value(disk) }
  })
  const properties = { objectName: 'Sales', dtsId: '{P}', protectionLevel: 'DontSaveSensitive', delayValidation: false, disableEventHandlers: false, propertyExpressions: [] }
  const variables = { packageName: 'Sales', protectionLevel: 'DontSaveSensitive', scopes: [{ id: '{P}', name: 'Sales', kind: 'package' }], variables: [], systemVariables: [], projectParameters: [], packageParameters: [] }
  const connection = { id: 'proj:{C}', projectId: 'proj', projectName: 'Etl', scope: 'project', dtsId: '{C}', name: 'Warehouse', creationName: 'OLEDB', kind: 'oledb', delayValidation: false, retainSameConnection: false,
    sanitizedConnectionString: '', hasPassword: false, secretSlotOwnerId: 'o', parsedFields: {}, propertyExpressions: [], isSqlServerTarget: true, relativePath: 'Warehouse.conmgr', fileSha256: opened } as unknown as SsisConnectionManagerView
  const confirmFileOverwrite = vi.fn(async () => ({ ok: true as const, value: { answer: overwriteAnswers.shift() ?? 'cancel', fileSha256: disk } as SsisFileOverwriteAnswer }))
  const confirmPackageReload = vi.fn(async () => ({ ok: true as const, value: reloadAnswers.shift() ?? 'no' }))
  const checkPackageFiles = vi.fn(async (input: SsisCheckPackageFilesInput) => ({
    ok: true as const,
    value: input.packages.map(({ packageId, known }): SsisPackageFileCheck => disk ? { packageId, state: known.every(current) ? 'unchanged' : 'changed', fileSha256: disk } : { packageId, state: 'missing' })
  }))
  /** Main's save of a native editor's changes, which asks by itself. */
  const native = () => {
    const answer = options.native ?? 'reload', changed = answer === 'overwrite'
    if (changed) {
      own = [disk, written[writes++]!]
      disk = own[1]!
    }
    return { supported: true, changed, cancelled: false, dialogResult: 'OK', outsideChange: { answer, fileSha256: disk } satisfies SsisOutsideChange }
  }
  const getPackageVariables = vi.fn(async () => ({ ok: true as const, value: { ...variables, fileSha256: disk } }))
  const api = {
    platform: 'win32', confirmClose: vi.fn(),
    ssisStudio: {
      onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {},
      savePackageGraph: save('graph', fileSha256 => ({ saved: true, layoutSaved: true, executableCount: 0, fileSha256 })),
      saveDataFlow: save('dataFlow', fileSha256 => ({ saved: true, layoutSaved: true, componentCount: 0, dataFlow: { taskId: 'df', taskRefId: 'Package\\Load', taskName: 'Load', components: [], paths: [], tracesByLineageId: {}, diagnostics: [], taskLayout: layout.controlFlow, layout, fileSha256 } })),
      savePackageVariables: save('variables', fileSha256 => ({ ...variables, fileSha256 })),
      savePackageProperties: save('properties', fileSha256 => ({ saved: true, packageName: 'Sales', dtsId: '{P}', refId: 'Package', properties, fileSha256 })),
      saveConnection: save('connection', fileSha256 => ({ ...connection, fileSha256 })),
      savePackageLayout: vi.fn(async () => ({ ok: true, value: { saved: true } })), listConnections: vi.fn(async () => ({ ok: true, value: [connection] })),
      openWinFormsEditor: async () => ({ ok: true, value: native() }), openRemoteWinForms: async () => ({ ok: true, value: { ...native(), message: ssisNotSavedMessage } }),
      inspectRemoteExtension: async () => ({ ok: true, value: { supported: true, targetId: 'remote:etl', targetLabel: 'ETL', isRemote: true, remoteWinFormsModes: ['embedded-stream'], inspect: { targetName: 'Load' } } }),
      applyRemoteExtension: async () => {
        const { changed, outsideChange } = native()
        return { ok: true, value: { supported: true, targetId: 'remote:etl', apply: { ok: true, changed, message: 'Applied.', diagnostics: [] }, outsideChange } }
      },
      validatePackage: vi.fn(async ({ packageId }: { packageId: string }) => ({ ok: true, value: { supported: true, packageId, diagnostics: [{ code: 'V1', severity: 'error', message: 'No column.' }], truncated: false, status: 'failure', mode: 'full', elapsedMs: 1, ranAt: 1 } })),
      reapplyBlueprint: async () => ({ ok: true, value: { applied: true } }),
      saveProjectProperties: async () => ({ ok: true, value: { properties: {}, cascadedPackages: 5, cascadedConnections: 0, cascadedProjectParams: false } }),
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
    studio, documents, api, saves, notify, open, editGraph, draft, properties, connection, confirmFileOverwrite, confirmPackageReload, checkPackageFiles, getPackageVariables,
    answerOverwrite: (...answers: SsisFileOverwriteAnswer['answer'][]) => { overwriteAnswers.push(...answers) },
    answerReload: (...answers: ReloadAnswer[]) => { reloadAnswers.push(...answers) },
    change: (version: string) => { disk = version },
    disk: () => disk,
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
    for (const draft of [packageDraft, connectionDraft]) expect(h.documents.properties.draft(draft), draft).toMatchObject({ dirty: true, saving: false })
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

    // The data flow still holds the version opened first: it saves on top of what the overwriting save wrote.
    await h.documents.checkExternalChanges()
    expect(h.confirmPackageReload).not.toHaveBeenCalled()
    expect(await h.documents.packages.saveDataFlowTask('pkg', 'df')).toBe(true)
    expect(h.saves.map(save => save.baseSha256)).toEqual([opened, written[0]])
    expect(h.confirmFileOverwrite).toHaveBeenCalledTimes(2)
  })

  it.each(['designer', 'data flow'] as const)('asks again when the overwritten version is put back on disk, for the %s', async editor => {
    const h = studioOver()
    h.open()
    h.editGraph()
    h.change(outside)
    h.answerOverwrite('overwrite')
    expect(await h.documents.packages.saveLogicalPackage('pkg')).toBe(true)
    expect(h.dirty()).toEqual([])

    h.change(outside) // The user regrets it and restores the version from Git.
    await h.documents.checkExternalChanges()
    expect(h.confirmPackageReload.mock.calls).toEqual([[{ packageId: 'pkg', dirty: false, more: false }]])
    h.saves.length = 0
    expect(await (editor === 'designer' ? h.documents.packages.saveLogicalPackage('pkg') : h.documents.packages.saveDataFlowTask('pkg', 'df'))).toBe(false)
    expect(h.saves.map(save => save.baseSha256)).toEqual([editor === 'designer' ? written[0] : opened])
    expect(h.confirmFileOverwrite).toHaveBeenCalledTimes(2)
    expect(h.disk()).toBe(outside)
  })

  it('asks for an editor that read a version later than the one overwritten', async () => {
    const h = studioOver()
    h.open()
    h.change(outside)
    h.answerOverwrite('overwrite')
    expect(await h.documents.packages.saveLogicalPackage('pkg')).toBe(true)
    h.change(later)
    await h.documents.variables.load('proj', 'pkg', 'pkg.dtsx')
    h.change(written[0]!)
    expect(await h.documents.variables.save('pkg')).toBe(false)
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

  it.each([['project', 'reload'], ['package', 'reload'], ['project', 'cancel']] as const)('closes the editor of a %s connection manager only when the user picks Reload (%s)', async (scope, answer) => {
    const h = studioOver()
    const connection = { ...h.connection, scope, ...(scope === 'package' ? { packageId: 'pkg' } : {}) } as SsisConnectionManagerView
    h.studio.openConnectionEditor({ projectId: 'proj', connection } as never)
    h.change(outside)
    h.answerOverwrite(answer)
    await expect(h.studio.saveConnection({ projectId: 'proj', scope, ...(scope === 'package' ? { packageId: 'pkg' } : {}), originalId: connection.id, baseSha256: opened } as never)).rejects.toThrow(ssisNotSavedMessage)
    expect(h.studio.getSnapshot().connectionEditor === null).toBe(answer === 'reload')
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
  it('neither reads the package again nor saves in it while a shared script is linked there, but does so after that', async () => {
    const h = studioOver()
    h.open()
    let link!: () => void, closeNative!: (value: unknown) => void
    const turn = () => new Promise(resolve => { setImmediate(resolve) })
    ;(h.api.ssisStudio as Record<string, unknown>).openWinFormsEditor = () => new Promise(resolve => { closeNative = resolve })
    const native = h.studio.openWinFormsEditor({ packageId: 'pkg', targetId: '{T}', targetKind: 'task' } as never)
    await turn()
    const run = h.studio.packageLinks.run('pkg', () => new Promise<void>(resolve => { link = resolve }))
    h.change(outside)
    await h.documents.checkExternalChanges()
    expect(h.checkPackageFiles).not.toHaveBeenCalled()
    closeNative({ ok: true, value: { supported: true, changed: false, cancelled: false, dialogResult: 'OK', outsideChange: { answer: 'reload', fileSha256: outside } } })
    await native
    const saved = h.studio.savePackageProperties({ packageId: 'closed', properties: h.properties } as never), waiting = h.studio.savePackageVariables({ packageId: 'pkg', variables: [] } as never)
    await saved
    await turn()
    expect(h.studio.getSnapshot().packageReloadSeqByPackage).toEqual({})
    expect(h.saves.map(({ method }) => method)).toEqual(['properties'])
    link()
    await Promise.all([run, waiting])
    expect(h.saves.map(({ method }) => method)).toEqual(['properties', 'variables'])
    await vi.waitFor(() => expect(h.studio.getSnapshot().packageReloadSeqByPackage.pkg).toBe(1))
  })

  it('opens a native editor only once no shared script is linked in the package, nor the next one', async () => {
    const h = studioOver(), ends: (() => void)[] = []
    const during: boolean[] = [], opens = h.api.ssisStudio as Record<string, unknown>
    opens.openWinFormsEditor = async () => { during.push(h.studio.packageLinks.isLocked('pkg')); return { ok: true, value: { supported: true, changed: false, cancelled: true } } }
    const runs = [0, 1].map(() => h.studio.packageLinks.run('pkg', () => new Promise<void>(resolve => { ends.push(resolve) })))
    await vi.waitFor(() => expect(ends).toHaveLength(1))
    const native = h.studio.openWinFormsEditor({ packageId: 'pkg', targetId: '{T}', targetKind: 'task' } as never)
    ends[0]!()
    await vi.waitFor(() => expect(ends).toHaveLength(2))
    ends[1]!()
    await Promise.all([...runs, native])
    expect(during).toEqual([false])
  })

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
    // The version the editors hold, back on disk, is no change at all.
    h.change(opened)
    await h.documents.checkExternalChanges()
    h.change(outside)
    await h.documents.checkExternalChanges()
    expect(h.confirmPackageReload).toHaveBeenCalledTimes(1)
    // No keeps the edits, and the next save still asks before it replaces the change.
    expect(await h.documents.packages.saveLogicalPackage('pkg')).toBe(false)
    expect(h.confirmFileOverwrite).toHaveBeenCalledTimes(1)

    h.change(later)
    h.answerReload('yes')
    await h.documents.checkExternalChanges()
    expect(h.dirty()).toEqual([])
    expect(h.studio.getSnapshot().packageReloadSeqByPackage).toEqual({ pkg: 1 })
  })

  // Its results outlive the designer tab, so they have to go although no tab reads the package again.
  it.each<[string, (h: ReturnType<typeof studioOver>) => Promise<unknown>]>([
    ['it was reloaded for Package Variables', async h => {
      await h.documents.variables.load('proj', 'closed', 'closed.dtsx')
      h.change(outside)
      h.answerReload('yes')
      await h.documents.checkExternalChanges()
    }],
    ['a blueprint was applied to it again', h => h.studio.reapplyBlueprint({ packageId: 'closed', instanceId: 'b' } as never)],
    ['a custom extension editor changed it', async h => {
      await h.studio.openRemoteExtensionEditor({ packageId: 'closed', targetKind: 'task' } as never)
      await h.studio.applyRemoteExtensionUpdates([])
    }],
    ['the protection level of its project was applied to it', h => h.studio.saveProjectProperties({ projectId: 'proj', cascadeProtectionLevel: true } as never)]
  ])('forgets what Validate found in a package without an open designer once %s', async (_name, change) => {
    const h = studioOver({ native: 'overwrite' })
    await h.studio.validatePackage('closed')
    expect(h.studio.getSnapshot().diagnosticsByPackage.closed).toMatchObject({ validationStatus: 'failure', validationDiagnostics: [{ code: 'V1' }] })
    await change(h)
    expect(h.studio.getSnapshot().packageReloadSeqByPackage.closed).toBe(1)
    expect(h.studio.getSnapshot().diagnosticsByPackage.closed).toMatchObject({ validationStatus: 'idle', validationDiagnostics: [] })
    // What it finds from then on is of the new version.
    await h.studio.validatePackage('closed')
    h.open('closed')
    expect(h.studio.getSnapshot().diagnosticsByPackage.closed).toMatchObject({ validationStatus: 'failure' })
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
    await h.studio.checkExternalChanges(open, { autoReload: false, deleted: vi.fn(), again: vi.fn() })
    expect(h.checkPackageFiles.mock.calls.map(([input]) => input.packages.length)).toEqual([256, 1])
  })

  it('tells another program\'s change of a package from Varia\'s own later saves', async () => {
    const h = studioOver()
    h.open()
    h.editGraph()
    expect(await h.documents.packages.saveLogicalPackage('pkg')).toBe(true)
    expect(h.disk()).not.toBe(opened)
    expect(await h.studio.packageChangedOutside('pkg', opened)).toBe(false)
    h.change(outside)
    expect(await h.studio.packageChangedOutside('pkg', opened)).toBe(true)
    // Without an answer the file may hold anything.
    h.change(opened)
    h.checkPackageFiles.mockResolvedValueOnce({ ok: false, error: 'The backend is restarting.' } as never)
    expect(await h.studio.packageChangedOutside('pkg', opened)).toBe(true)
    expect(await h.studio.packageChangedOutside('pkg', undefined)).toBe(true)
  })

  it('asks again about an edit made in another window while the question was open', async () => {
    const h = studioOver()
    h.open()
    h.change(outside)
    h.confirmPackageReload.mockImplementationOnce(async () => {
      h.editGraph()
      return { ok: true, value: 'yes' }
    })
    await h.documents.checkExternalChanges()
    expect(h.confirmPackageReload.mock.calls).toEqual([[{ packageId: 'pkg', dirty: false, more: false }], [{ packageId: 'pkg', dirty: true, more: false }]])
    // The second question was answered No.
    expect(h.dirty()).toEqual(['pkg:pkg'])
    expect(h.studio.getSnapshot().packageReloadSeqByPackage).toEqual({})
  })

  it('runs one check at a time, and says when the files could not be checked', async () => {
    const h = studioOver()
    h.open()
    h.change(outside)
    await Promise.all([h.documents.checkExternalChanges(), h.documents.checkExternalChanges()])
    expect(h.checkPackageFiles).toHaveBeenCalledTimes(1)
    expect(h.confirmPackageReload).toHaveBeenCalledTimes(1)
    expect(h.notify).not.toHaveBeenCalled()

    h.checkPackageFiles.mockResolvedValueOnce({ ok: false, error: 'The backend is restarting.' } as never)
    await h.documents.checkExternalChanges()
    expect(h.notify.mock.calls).toEqual([[{ key: 'ssis:external-check', severity: 'error', message: 'The backend is restarting.' }]])
    await h.documents.checkExternalChanges()
    expect(h.checkPackageFiles).toHaveBeenCalledTimes(3)
  })

  it('does not ask about a version whose replacement the user has just cancelled', async () => {
    const h = studioOver()
    h.open()
    h.editGraph()
    await h.documents.variables.load('proj', 'pkg', 'pkg.dtsx')
    h.change(outside)
    h.answerOverwrite('cancel', 'cancel')
    expect(await h.documents.packages.saveLogicalPackage('pkg')).toBe(false)
    await h.documents.checkExternalChanges()
    expect(h.confirmPackageReload).not.toHaveBeenCalled()
    // Every later save still asks, and so does the next change.
    expect(await h.documents.variables.save('pkg')).toBe(false)
    expect(h.confirmFileOverwrite).toHaveBeenCalledTimes(2)
    h.change(later)
    await h.documents.checkExternalChanges()
    expect(h.confirmPackageReload.mock.calls).toEqual([[{ packageId: 'pkg', dirty: true, more: false }]])
  })

  /** Holds the next write of the package graph, before or after it reaches the file. */
  function holdGraphSave(h: ReturnType<typeof studioOver>, when: 'before the write' | 'after the write') {
    const write = h.api.ssisStudio.savePackageGraph, plain = write.getMockImplementation()!
    let release!: () => void
    const released = new Promise<void>(resolve => { release = resolve })
    let held = false
    write.mockImplementation(async input => {
      if (input.baseSha256 === opened || held) return plain(input)
      held = true
      if (when === 'before the write') await released
      const result = await plain(input)
      if (when === 'after the write') await released
      return result
    })
    return { release, held: () => held }
  }

  it.each(['before the write', 'after the write'] as const)('leaves a package out while its overwriting save runs, and checks it when that ends (%s)', async when => {
    const h = studioOver()
    for (const id of ['pkg', 'one']) h.open(id)
    h.editGraph()
    h.change(outside)
    h.answerOverwrite('overwrite')
    const write = holdGraphSave(h, when), save = h.documents.packages.saveLogicalPackage('pkg')
    await vi.waitFor(() => expect(write.held()).toBe(true))
    await h.documents.checkExternalChanges() // Closing the question gave the window focus.
    expect(h.checkPackageFiles.mock.calls.map(([input]) => input.packages.map(({ packageId }) => packageId))).toEqual([['one']])
    write.release()
    expect(await save).toBe(true)
    await vi.waitFor(() => expect(h.checkPackageFiles).toHaveBeenCalledTimes(2))
    await h.documents.checkExternalChanges()
    expect(h.confirmPackageReload.mock.calls.filter(([input]: [{ packageId: string }?]) => input?.packageId === 'pkg')).toEqual([])
    expect(h.dirty()).toEqual([])
  })

  it('checks a package again when a save of it began while the files were compared or the question was open', async () => {
    const h = studioOver()
    h.open()
    await h.documents.variables.load('proj', 'pkg', 'pkg.dtsx')
    h.editGraph()
    h.change(outside)
    h.checkPackageFiles.mockImplementationOnce(async () => {
      h.answerOverwrite('overwrite')
      expect(await h.documents.packages.saveLogicalPackage('pkg')).toBe(true)
      return { ok: true, value: [{ packageId: 'pkg', state: 'changed', fileSha256: outside }] }
    })
    await h.documents.checkExternalChanges()
    await vi.waitFor(() => expect(h.checkPackageFiles).toHaveBeenCalledTimes(2))
    await h.documents.checkExternalChanges()
    expect(h.confirmPackageReload).not.toHaveBeenCalled()

    // Saved over from another window while the question about it was open: No must not undo that Overwrite.
    h.change(later)
    h.confirmPackageReload.mockImplementationOnce(async () => {
      h.answerOverwrite('overwrite')
      expect(await h.documents.packages.saveLogicalPackage('pkg')).toBe(true)
      return { ok: true, value: 'no' }
    })
    await h.documents.checkExternalChanges()
    const questions = h.confirmFileOverwrite.mock.calls.length
    expect(await h.documents.variables.save('pkg')).toBe(true)
    expect(h.confirmFileOverwrite).toHaveBeenCalledTimes(questions)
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
  // The backend takes a save without a version as one that wants no check, so a version lost on the way loses the guard.
  const target = { packageId: 'pkg', projectId: 'proj', solutionSessionId: 'sol', projectKey: 'etl', canonicalRoot: '/etl', canonicalPath: '/etl/pkg.dtsx', relativePath: 'pkg.dtsx' }
  const answer = vi.fn(async (method: string, _params: { baseSha256?: string }) => {
    if (method.endsWith('Connection')) return { connection: connectionDto }
    if (method.endsWith('listConnections')) return { connections: [connectionDto] }
    if (method.endsWith('saveDataFlow')) return { saved: true, dataFlow: { fileSha256: opened } }
    return { saved: true, variables: [], properties: {}, fileSha256: opened }
  })
  const connectionDto = { scope: 'project', dtsId: '{C}', name: 'Warehouse', creationName: 'OLEDB', sanitizedConnectionString: '', propertyExpressions: [], secretSlotOwnerId: 'o', relativePath: 'Warehouse.conmgr', fileSha256: opened }
  const main = { resolvePackageTarget: () => target, resolveScopedPackageTarget: () => target, invokeBackend: answer, requestBackend: answer, requestTrackedBackend: answer, updatePackageMetadata: vi.fn(),
    secretStaging: { reconcilePackageVariableSecretsAfterSave: vi.fn() }, resolveConnectionProject: () => ({ projectId: 'proj', projectName: 'Etl', packages: [], isStandalone: true }) } as never
  const ops = new SsisPackageOps(main), connections = new SsisConnectionsService({ session: main } as never)
  const edit = (more: object = {}) => ({ packageId: 'pkg', projectId: 'proj', scope: 'project', connectionString: '', baseSha256: outside, ...more }) as never
  const version = (value: unknown) => value as { fileSha256?: string }

  it.each<[string, () => Promise<{ fileSha256?: string }>, () => Promise<{ fileSha256?: string }>]>([
    ['PackageGraph', () => loadSsisPackageGraph(main, 'pkg'), () => saveSsisPackageGraph(main, edit())],
    ['DataFlow', () => loadSsisDataFlow(main, edit()), async () => (await saveSsisDataFlow(main, edit())).dataFlow],
    ['PackageVariables', async () => version(await ops.getPackageVariables(edit())), async () => version(await ops.savePackageVariables(edit({ variables: [] })))],
    ['PackageProperties', async () => version(await ops.getPackageProperties('pkg')), async () => version(await ops.savePackageProperties(edit()))],
    ['Connection', async () => (await connections.listConnections('proj'))[0]!, () => connections.saveConnection(edit())]
  ])('passes the file version on, both ways, for %s', async (name, load, save) => {
    answer.mockClear()
    expect((await load()).fileSha256).toBe(opened)
    expect((await save()).fileSha256).toBe(opened)
    expect(answer.mock.calls.at(-1)).toEqual([`ssisStudio.save${name}`, expect.objectContaining({ baseSha256: outside }), undefined])
  })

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
      return { saved: true, executableCount: 3, protectionLevel: 'DontSaveSensitive', fileSha256: later }
    })
    const ask = vi.fn(async () => ({ answer, fileSha256: outside }))
    const save = (detect: boolean) => savePackageXml(
      { session: { invokeBackend, updatePackageMetadata: vi.fn() } as never, outsideChanges: { detect: async () => detect, ask } },
      { packageId: 'pkg', canonicalRoot: '/etl', canonicalPath: '/etl/pkg.dtsx', relativePath: 'pkg.dtsx' } as never, '<x/>', { baseSha256: opened, cleanGitMode: true }
    )
    expect(await save(true)).toEqual(answer === 'overwrite' ? { executableCount: 3, outsideChange: { answer, fileSha256: later } } : { outsideChange: { answer, fileSha256: outside } })
    expect(ask).toHaveBeenCalledWith('pkg')
    expect(bases.splice(0)).toEqual(answer === 'overwrite' ? [opened, outside] : [opened])
    // Tools › Options has detection off.
    expect(await save(false)).toEqual({ executableCount: 3 })
    expect(bases).toEqual([undefined])
    expect(ask).toHaveBeenCalledTimes(1)
  })

  /** A native editor over a package read as `opened`, whose file holds `outside` by the time the dialog returns its XML. */
  function nativeEditorOver(answer: SsisFileOverwriteAnswer['answer']) {
    const bases: unknown[] = [], events: SsisRemoteWinFormsEvent[] = []
    const invokeBackend = vi.fn(async (method: string, params: { baseSha256?: string }) => {
      if (method === 'ssisStudio.readPackageXml') return { packageName: 'pkg', protectionLevel: 'DontSaveSensitive', cleanGitMode: true, packageXml: '<x/>', fileSha256: opened }
      bases.push(params.baseSha256)
      if (params.baseSha256 && params.baseSha256 !== outside) throw Object.assign(new Error('changed'), { code: 'SSIS_FILE_CHANGED' })
      return { saved: true, executableCount: 3, protectionLevel: 'DontSaveSensitive', fileSha256: later }
    })
    const outcome = { changed: true, cancelled: false, dialogResult: 'OK', updatedXml: '<y/>' }
    const router = new SsisExecutionRouter()
    router.register({
      targetId: 'remote:etl', kind: 'remoteWindows', label: 'ETL', shortLabel: 'ETL', supported: true,
      getCapabilities: async () => ({ targetId: 'remote:etl', kind: 'remoteWindows', os: 'win32', arch: 'x64', supportsWindowsAuth: true, supportsMsdtc: false, supportsUnixOdbc: false, remoteWinFormsModes: ['embedded-stream', 'rdp-remoteapp'] }),
      openWinForms: async () => outcome,
      applyExtensionProperties: async () => ({ ok: true, changed: true, message: 'Applied.', diagnostics: [], updatedXml: '<y/>' })
    } as unknown as ISsisExecutionProvider)
    const shared = {
      session: { resolvePackageTarget: () => target, invokeBackend, updatePackageMetadata: vi.fn() } as never, trust: { isTrusted: async () => true }, router,
      outsideChanges: { detect: async () => true, ask: async () => ({ answer, fileSha256: outside }) }
    }
    const input = { packageId: 'pkg', targetKind: 'task', taskName: 'Load', targetId: 'remote:etl' } as const
    const remote = async (mode: 'embedded-stream' | 'rdp-remoteapp') => {
      const tempRootDir = await mkdtemp(join(tmpdir(), 'varia-native-'))
      const client = new RemoteWinFormsClient({
        ...shared, tempRootDir, platform: 'linux', onEvent: event => events.push(event), spawnRdpClient: () => new EventEmitter() as RdpProcessLike & EventEmitter,
        registry: {
          getProfileView: () => undefined, awaitRemoteAppSession: async () => outcome,
          createRemoteAppSession: async () => ({ sessionId: 'OpaqueRemoteAppSession_0001', expiresAtUtc: '2099-01-01T00:00:00Z', rdpHost: 'etl.example', rdpPort: 3389, remoteAppAlias: 'VariaSsisHost', pipeName: 'Varia.SsisRemoteHost.RemoteWinForms' })
        }
      })
      cleanups.push(async () => { await client.cleanupAll(); await rm(tempRootDir, { recursive: true, force: true }) })
      return client.open({ ...input, mode })
    }
    const editors = {
      'local dialog': () => new SsisWinFormsService({
        ...shared, router: undefined, hostSupported: () => true,
        coordinator: new WinFormsModalCoordinator({ host: { supported: true, probe: async () => ({ supported: true, bands: [{ band: '16.0', installed: true }] }), openWinForms: async () => outcome } as never })
      }).open({ ...input, targetTypeLabel: 'Data Flow Task' }),
      'streamed dialog': () => remote('embedded-stream'),
      'RemoteApp dialog': () => remote('rdp-remoteapp'),
      'extension editor': async () => {
        const { apply, ...result } = await new SsisRemoteExtensionEditorService(shared).apply({ ...input, updates: [{ name: 'Query', value: 'x' }] })
        return { ...result, changed: apply.changed }
      }
    }
    return { editors, bases, events }
  }

  it.each((['local dialog', 'streamed dialog', 'RemoteApp dialog', 'extension editor'] as const).flatMap(editor => (['cancel', 'reload', 'overwrite'] as const).map(answer => [editor, answer] as const)))(
    'saves the changes of the %s against the version it was given, and reports what the answer made of them (%s)', async (editor, answer) => {
      const { editors, bases, events } = nativeEditorOver(answer)
      const result = await editors[editor]() as { supported: boolean; changed: boolean; outsideChange?: SsisOutsideChange; executableCount?: number }
      const saved = answer === 'overwrite'
      expect(bases).toEqual(saved ? [opened, outside] : [opened])
      expect({ changed: result.changed, outsideChange: result.outsideChange, executableCount: result.executableCount })
        .toEqual(saved ? { changed: true, outsideChange: { answer, fileSha256: later }, executableCount: 3 } : { changed: false, outsideChange: { answer, fileSha256: outside }, executableCount: undefined })
      const closed = events.filter(event => event.type === 'winforms.sessionClosed')
      if (editor.startsWith('streamed') || editor.startsWith('RemoteApp')) expect(closed).toEqual([expect.objectContaining(saved ? { changed: true } : { changed: false, message: ssisNotSavedMessage })])
    })

  it('hands every native editor the check', () => {
    const main = readFileSync('src/main/index.ts', 'utf8')
    for (const service of ['SsisRemoteExtensionEditorService', 'RemoteWinFormsClient', 'SsisWinFormsService']) expect(main).toMatch(new RegExp(`new ${service}\\(\\{[^;]*?\\n    outsideChanges[,\\n]`))
  })

  const nativeInput = { packageId: 'pkg', targetKind: 'task', taskName: 'Load' } as const
  const inEditor = {
    'local dialog': (studio: SsisStudioService, _answer?: string) => studio.openWinFormsEditor({ ...nativeInput, targetTypeLabel: 'Data Flow Task' }),
    'remote dialog': async (studio: SsisStudioService, answer = 'cancel') => {
      await studio.openRemoteExtensionEditor(nativeInput)
      await studio.openRemoteWinFormsFromExtension('embedded-stream')
      expect(studio.getSnapshot().remoteWinFormsSession).toMatchObject({ status: 'completed', statusMessage: answer === 'overwrite' ? 'Saved changes from the Windows SSIS editor.' : ssisNotSavedMessage })
    },
    'extension editor': async (studio: SsisStudioService, answer = 'cancel') => {
      await studio.openRemoteExtensionEditor(nativeInput)
      expect(await studio.applyRemoteExtensionUpdates([{ name: 'Query', value: 'x' }])).toEqual(answer === 'overwrite' ? { ok: true, message: 'Applied.', diagnostics: [] } : { ok: false, message: ssisNotSavedMessage, diagnostics: [] })
    }
  }
  it.each((Object.keys(inEditor) as (keyof typeof inEditor)[]).flatMap(editor => (['overwrite', 'cancel'] as const).map(answer => [answer, editor] as const)))('counts %s over the changes of the %s as the answer for the package\'s other editors', async (answer, editor) => {
    const h = studioOver({ native: answer })
    h.open()
    await h.documents.variables.load('proj', 'pkg', 'pkg.dtsx')
    h.change(outside)
    await inEditor[editor](h.studio, answer)
    await h.documents.checkExternalChanges()
    expect(h.confirmPackageReload).not.toHaveBeenCalled()
    // Overwrite covers the Variables pane's save too; Cancel does not.
    expect(await h.documents.variables.save('pkg')).toBe(answer === 'overwrite')
    expect(h.confirmFileOverwrite).toHaveBeenCalledTimes(answer === 'overwrite' ? 0 : 1)
  })

  it.each(Object.keys(inEditor) as (keyof typeof inEditor)[])('reads the package again when the user picks Reload over the changes of the %s, and only then', async editor => {
    const cancelled = studioOver({ native: 'cancel' })
    cancelled.open()
    await inEditor[editor](cancelled.studio)
    expect(cancelled.documents.packages.get('pkg')!.loaded).toBe(true)
    expect(cancelled.studio.getSnapshot().packageReloadSeqByPackage).toEqual({})
    // The values typed in the extension editor are still there to apply again.
    if (editor === 'extension editor') expect(cancelled.studio.getSnapshot().remoteExtensionEditor).not.toBeNull()

    const h = studioOver({ native: 'reload' })
    h.open()
    await inEditor[editor](h.studio)
    expect(h.documents.packages.get('pkg')!.loaded).toBe(false)
    expect(h.studio.getSnapshot().packageReloadSeqByPackage).toEqual({ pkg: 1 })
    if (editor === 'extension editor') expect(h.studio.getSnapshot().remoteExtensionEditor).toBeNull()
  })
})
