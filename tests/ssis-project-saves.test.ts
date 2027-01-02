import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisStudioApi, VariaApi } from '../src/shared/contracts'
import { actionPromptBox, actionPromptRequestSchema } from '../src/shared/actions/prompts'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'

const sessions: SsisStudioService[] = []
afterEach(() => { for (const studio of sessions.splice(0)) studio.dispose() })

const build = { projectId: 'alpha' }
const target = { ...build, connectionId: 'server', folderName: 'Sales', projectName: 'Alpha' }
const main = { id: 'pkg:main', projectId: 'alpha', name: 'Main.dtsx', revision: 1 }
function fixture() {
  const confirm = vi.fn<VariaApi['confirmAction']>().mockResolvedValue({ ok: true, value: 'save' })
  const buildIspac = vi.fn().mockResolvedValue({ ok: true, value: { projectId: 'alpha', artifactId: 'archive' } })
  const diffDeploy = vi.fn().mockResolvedValue({ ok: true, value: {} })
  const deployProject = vi.fn().mockResolvedValue({ ok: true, value: {} })
  const computeSemanticDiff = vi.fn().mockResolvedValue({ ok: true, value: {} })
  const studio = new SsisStudioService({
    platform: 'win32', confirmClose: vi.fn(), confirmAction: confirm,
    ssisStudio: {
      buildIspac, diffDeploy, deployProject, computeSemanticDiff, cancel: vi.fn().mockResolvedValue({ ok: true }),
      onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {}
    } as unknown as SsisStudioApi
  })
  sessions.push(studio)
  studio.openPackage({ id: 'main', projectId: 'alpha', name: main.name })
  const save = vi.fn().mockResolvedValue(true)
  return { studio, confirm, save, buildIspac, diffDeploy, deployProject, computeSemanticDiff }
}

describe('Saved SSIS project inputs (UI-737)', () => {
  it.each(['ispac', 'packageDeployment'] as const)('asks before building %s and saves only named project inputs', async mode => {
    const { studio, confirm, save, buildIspac } = fixture()
    const unrelated = vi.fn().mockResolvedValue(true)
    studio.registerDirtyDocument(main, save)
    studio.registerDirtyDocument({ ...main, id: 'ssis-params:alpha', name: 'Project.params' }, save)
    studio.registerDirtyDocument({ ...main, id: 'pkg:other', projectId: 'beta', name: 'Other.dtsx' }, unrelated)
    confirm.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    await expect(studio.buildIspac({ ...build, mode })).rejects.toThrow(/cancel/i)
    const request = actionPromptRequestSchema.parse(confirm.mock.calls[0][0])
    expect(request).toMatchObject({ facts: { count: 2, names: ['Main.dtsx', 'Project.params'] } })
    expect(actionPromptBox(request)).toMatchObject({ buttons: ['Save and Build', 'Cancel'], defaultId: 1, cancelId: 1 })
    expect(buildIspac).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    await studio.buildIspac({ ...build, mode })
    expect(save).toHaveBeenCalledTimes(2)
    expect(save.mock.invocationCallOrder[1]).toBeLessThan(buildIspac.mock.invocationCallOrder[0])
    expect(unrelated).not.toHaveBeenCalled()
    expect(studio.getSnapshot().dirtyDocuments.map(doc => doc.name)).toEqual(['Other.dtsx'])
  })

  it('stops on a failed save, a new edit during confirmation, or a stopped operation', async () => {
    const { studio, confirm, save, buildIspac } = fixture()
    studio.registerDirtyDocument(main, save)
    save.mockResolvedValueOnce(false)
    await expect(studio.buildIspac(build)).rejects.toThrow(/Main.dtsx/)
    confirm.mockImplementationOnce(async () => {
      studio.registerDirtyDocument({ ...main, revision: 2 }, save)
      return { ok: true, value: 'save' }
    })
    await expect(studio.buildIspac(build)).rejects.toThrow(/changed/i)
    confirm.mockImplementationOnce(async () => {
      await studio.cancelRequest('stop')
      return { ok: true, value: 'save' }
    })
    await expect(studio.buildIspac({ ...build, requestId: 'stop' })).rejects.toThrow(/cancel/i)
    expect(save).toHaveBeenCalledTimes(1)
    expect(buildIspac).not.toHaveBeenCalled()
    expect(studio.getSnapshot().dirtyDocuments[0]?.revision).toBe(2)
  })

  it('returns to the prepared editor after Cancel without applying or discarding its changes', async () => {
    const { studio, confirm, save, buildIspac } = fixture()
    const onPrepare = vi.fn(), onStay = vi.fn(), onCancel = vi.fn(), onLeave = vi.fn()
    const other = { onStay: vi.fn(), onCancel: vi.fn() }
    studio.registerDirtyDocument({ ...main, id: 'ssis-editor:main:exec:task', name: 'Task editor' }, save,
      { onPrepare, onStay, onCancel, onLeave })
    studio.registerDirtyDocument({ ...main, id: 'ssis-editor:main:exec:other', name: 'Other editor' }, save, other)
    confirm.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    await expect(studio.buildIspac(build)).rejects.toThrow(/cancel/i)
    expect(onPrepare).toHaveBeenCalledOnce()
    expect(onStay).toHaveBeenCalledOnce()
    expect(onCancel).toHaveBeenCalledOnce()
    expect(other.onStay).toHaveBeenCalledOnce()
    expect(other.onCancel).not.toHaveBeenCalled()
    expect(onLeave).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(buildIspac).not.toHaveBeenCalled()
    expect(studio.getSnapshot().dirtyDocuments.map(doc => doc.name)).toEqual(['Task editor', 'Other editor'])
  })

  it('leaves the failing editor in control of focus after Save', async () => {
    const { studio, save, buildIspac } = fixture()
    const onStay = vi.fn(), onCancel = vi.fn()
    studio.registerDirtyDocument({ ...main, id: 'ssis-editor:main:exec:task', name: 'Task editor' }, save, { onStay, onCancel })
    save.mockResolvedValueOnce(false)
    await expect(studio.buildIspac(build)).rejects.toThrow(/Task editor/)
    expect(onStay).toHaveBeenCalledOnce()
    expect(onCancel).not.toHaveBeenCalled()
    expect(buildIspac).not.toHaveBeenCalled()
  })

  it('collects an editor’s applied package before reading the file', async () => {
    const { studio, save, buildIspac } = fixture()
    studio.registerDirtyDocument({ ...main, id: 'ssis-editor:main:exec:task', name: 'Task editor' }, async () => {
      studio.registerDirtyDocument(main, save)
      return true
    })
    await studio.buildIspac(build)
    expect(save).toHaveBeenCalledOnce()
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(buildIspac.mock.invocationCallOrder[0])
  })

  it('includes a shared script edited in another project only when the selected project uses it', async () => {
    const { studio, confirm, save } = fixture()
    const read = studio.getSnapshot
    const projects = [{ id: 'alpha', packages: [{ id: 'main' }] }, { id: 'beta', packages: [] }]
    const sharedScripts = [
      { sourcePath: 'Shared/Used', usages: [{ projectId: 'alpha' }, { projectId: 'beta' }] },
      { sourcePath: 'Shared/Other', usages: [{ projectId: 'beta' }] }
    ]
    vi.spyOn(studio, 'getSnapshot').mockImplementation(() => ({
      ...read(), workspaces: [{ kind: 'solution', solutionId: 's1', projects }], sharedScriptsBySolution: { s1: sharedScripts }
    } as unknown as ReturnType<typeof read>))
    for (const name of ['Used', 'Other']) studio.registerDirtyDocument({
      id: `ssis-script:beta:${name}`, name, projectId: 'beta', revision: 1,
      scriptFile: { path: `Shared/${name}/Main.cs`, shared: true }
    }, save)
    await studio.buildIspac(build)
    expect(confirm).toHaveBeenCalledExactlyOnceWith({
      prompt: 'ssisSaveInputs', facts: { action: 'build', count: 1, names: ['Shared/Used/Main.cs'] }
    })
    expect(studio.getSnapshot().dirtyDocuments.map(doc => doc.name)).toEqual(['Other'])
  })

  it('keeps a clean build but never compares or deploys an artifact from before an edit', async () => {
    const { studio, confirm, save, diffDeploy, deployProject } = fixture()
    const { artifactId } = await studio.buildIspac(build)
    await studio.diffDeploy({ ...target, artifactId })
    expect(diffDeploy).toHaveBeenCalledWith({ ...target, artifactId })
    studio.registerDirtyDocument(main, save)
    confirm.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    await expect(studio.deployProject({ ...target, artifactId })).rejects.toThrow(/cancel/i)
    expect(deployProject).not.toHaveBeenCalled()
    await studio.diffDeploy({ ...target, artifactId })
    expect(diffDeploy).toHaveBeenLastCalledWith(target)
    await studio.deployProject({ ...target, artifactId })
    expect(deployProject).toHaveBeenCalledWith(target)
    studio.registerDirtyDocument({ ...main, revision: 2 }, save)
    await studio.deployProject(target)
    expect(save).toHaveBeenCalledTimes(2)
    expect(save.mock.invocationCallOrder[1]).toBeLessThan(deployProject.mock.invocationCallOrder[1])
  })

  it.each(['localFile', 'workingTree'] as const)('requires saved workspace inputs for %s', async mode => {
    const { studio, confirm, save, computeSemanticDiff } = fixture()
    const input = { mode, packageId: 'main', ...(mode === 'localFile' ? { beforeFileId: 'old' } : {}) }
    studio.registerDirtyDocument({ ...main, projectId: undefined }, save)
    confirm.mockResolvedValueOnce({ ok: true, value: 'cancel' })
    await expect(studio.computeSemanticDiff(input)).rejects.toThrow(/cancel/i)
    expect(computeSemanticDiff).not.toHaveBeenCalled()
    await studio.computeSemanticDiff(input)
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(computeSemanticDiff.mock.invocationCallOrder[0])
  })

  it('reads two chosen files or Git revisions without saving unrelated drafts', async () => {
    const { studio, confirm, save, computeSemanticDiff } = fixture()
    studio.registerDirtyDocument(main, save)
    await studio.computeSemanticDiff({ mode: 'localFile', beforeFileId: 'before', afterFileId: 'after' })
    await studio.computeSemanticDiff({ ...build, mode: 'branchToBranch', packageId: 'main' })
    await studio.computeSemanticDiff({ ...build, mode: 'prLink', packageId: 'main' })
    expect(computeSemanticDiff).toHaveBeenCalledTimes(3)
    expect(confirm).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })
})
