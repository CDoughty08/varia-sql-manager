import { remapEditorGroups, type EditorGroupsLayout } from '../../../../shared/editor-groups'
import type { RestoredSsisDocument, RestoredSsisWorkspace, SsisStudioApi } from '../../../../shared/contracts'
import { normalizeSsisRelativePath } from '../../../../shared/files/session'
import type { SsisProjectSummary, SsisWorkspaceSnapshot } from '../../../../shared/ssis-studio/contracts'
import { nextFrame } from '../../core/frame'
import type { EditorGroupService } from '../../services/editor-groups'
import type { SsisDocumentService } from '../SsisDocumentService'
import type { SsisStudioService } from '../SsisStudioService'
import { solutionKeyOf } from './workspace-collection'

export interface RestoredSsisSessionPayload {
  readonly ssisWorkspaces?: readonly RestoredSsisWorkspace[]
  readonly ssisActiveWorkspaceIndex?: number
  readonly ssisDocuments?: readonly RestoredSsisDocument[]
  readonly ssisActiveIndex?: number
  readonly ssisGroups?: EditorGroupsLayout
  /** Concise item labels for SSIS workspaces/tabs Main could not reopen, combined with renderer skips into one notice. */
  readonly ssisProblems?: readonly string[]
  /** Legacy singular token fallback when `ssisWorkspaces` is absent. */
  readonly ssisRestoreToken?: string
  readonly ssisRestoreName?: string
}

export interface RestoreSsisSessionDeps {
  readonly ssisStudio: Pick<
    SsisStudioService,
    | 'restoreSessionToken'
    | 'setRestoringWorkspaceName'
    | 'refreshSideLists'
    | 'setActiveSolution'
    | 'refreshConnections'
    | 'getRestoreSeq'
    | 'bumpRestoreSeq'
  > & Partial<Pick<SsisStudioService, 'showNotice' | 'inspectScriptTarget'>>
  readonly ssisDocuments: Pick<
    SsisDocumentService,
    | 'markAutoOverviewSuppressed'
    | 'openOverview'
    | 'openConnections'
    | 'openProjectParams'
    | 'openEnvMatrix'
    | 'openPackage'
    | 'openScript'
    | 'setPinned'
    | 'activate'
  >
  readonly ssisEditorGroups?: Pick<EditorGroupService, 'restore'>
  readonly discardToken?: SsisStudioApi['discardSessionRestore']
  readonly notify?: (message: string) => void
  readonly isSsisEnabled?: () => boolean
  readonly isDisposed?: () => boolean
}

function normalizeRelCmp(path: string): string {
  return path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').toLowerCase()
}

function findProjectByRelativePath(ws: SsisWorkspaceSnapshot, projectRelativePath: string | undefined): SsisProjectSummary | undefined {
  if (!projectRelativePath) return undefined
  const target = normalizeRelCmp(projectRelativePath)
  return ws.projects.find(proj => normalizeRelCmp(proj.relativePath) === target)
}

function pickOpenedSolution(snapshot: SsisWorkspaceSnapshot): SsisWorkspaceSnapshot {
  if (snapshot.workspaces?.length) {
    if (snapshot.activeSolutionId) {
      const matched = snapshot.workspaces.find(w => w.solutionId === snapshot.activeSolutionId)
      if (matched) return matched
    }
    return snapshot.workspaces[snapshot.workspaces.length - 1] ?? snapshot
  }
  return snapshot
}

function formatSkippedNotice(items: readonly string[]): string {
  const unique = [...new Set(items.filter(Boolean))]
  if (unique.length === 0) return ''
  const shown = unique.slice(0, 5)
  const extra = unique.length - shown.length
  const summary = extra > 0 ? `${shown.join(', ')} (+${extra} more)` : shown.join(', ')
  return `Some SSIS Studio items could not be restored: ${summary}.`
}

/**
 * Restores multiple SSIS Studio solutions and their open/pinned/split document tabs from Main-validated
 * Hot Exit v5 tokens without blocking first paint or switching away from an active SQL Workbench.
 */
export async function restoreSsisSession(
  payload: RestoredSsisSessionPayload,
  deps: RestoreSsisSessionDeps
): Promise<void> {
  const workspaces: readonly RestoredSsisWorkspace[] = payload.ssisWorkspaces?.length
    ? payload.ssisWorkspaces
    : (payload.ssisRestoreToken
        ? [{ token: payload.ssisRestoreToken, name: payload.ssisRestoreName?.trim() || 'SSIS workspace', kind: 'solution' }]
        : [])
  const skippedItems: string[] = [...(payload.ssisProblems ?? [])]
  const emitSkippedNotice = () => {
    const notice = formatSkippedNotice(skippedItems)
    if (!notice || deps.isDisposed?.()) return
    // Emit once on a single surface so Main and renderer skips never duplicate across banners/toasts.
    if (deps.notify) deps.notify(notice)
    else deps.ssisStudio.showNotice?.(notice)
  }

  if (workspaces.length === 0) {
    if (!deps.isDisposed?.() && deps.isSsisEnabled?.() !== false) emitSkippedNotice()
    return
  }

  const discardRemaining = (fromIndex: number) => {
    if (!deps.discardToken) return
    for (let i = fromIndex; i < workspaces.length; i++) {
      void deps.discardToken(workspaces[i]!.token).catch(() => {})
    }
  }

  if (deps.isDisposed?.() || deps.isSsisEnabled?.() === false) {
    discardRemaining(0)
    return
  }

  deps.ssisStudio.bumpRestoreSeq()
  const seq = deps.ssisStudio.getRestoreSeq()
  const bannerLabel = workspaces.length > 1
    ? `${workspaces[0]!.name} (+${workspaces.length - 1} more)`
    : workspaces[0]!.name
  deps.ssisStudio.setRestoringWorkspaceName(bannerLabel)

  const hasExplicitDocs = Boolean(payload.ssisDocuments && payload.ssisDocuments.length > 0)
  const restoredByIndex = new Map<number, SsisWorkspaceSnapshot>()
  let interruptedByUser = false

  try {
    // A hidden window can stop delivering animation frames while a close is waiting for restore.
    await new Promise<void>(resolve => nextFrame(resolve))
    if (deps.isDisposed?.() || deps.ssisStudio.getRestoreSeq() !== seq) {
      discardRemaining(0)
      return
    }

    for (let i = 0; i < workspaces.length; i++) {
      if (deps.isDisposed?.()) {
        discardRemaining(i)
        return
      }
      if (deps.ssisStudio.getRestoreSeq() !== seq) {
        discardRemaining(i)
        interruptedByUser = true
        break
      }
      const ws = workspaces[i]!
      const result = await deps.ssisStudio.restoreSessionToken(ws.token, {
        ...(hasExplicitDocs
          ? {
              beforeApply: snapshot => {
                const opened = pickOpenedSolution(snapshot)
                deps.ssisDocuments.markAutoOverviewSuppressed(solutionKeyOf(opened))
              }
            }
          : {})
      })
      if (deps.isDisposed?.()) {
        discardRemaining(i + 1)
        return
      }
      if (result.status === 'aborted') {
        discardRemaining(i + 1)
        interruptedByUser = true
        break
      }
      if (result.status === 'failed') {
        skippedItems.push(ws.name)
      } else {
        restoredByIndex.set(i, pickOpenedSolution(result.snapshot))
      }
      if (deps.ssisStudio.getRestoreSeq() !== seq) {
        discardRemaining(i + 1)
        interruptedByUser = true
        break
      }
    }

    if (deps.isDisposed?.()) return

    if (restoredByIndex.size > 0) {
      await deps.ssisStudio.refreshSideLists()
    }
    if (deps.isDisposed?.()) return
    if (deps.ssisStudio.getRestoreSeq() !== seq) interruptedByUser = true

    if (hasExplicitDocs && payload.ssisDocuments && restoredByIndex.size > 0) {
      const docIdByIndex: (string | undefined)[] = []
      let restoredActiveDocId: string | undefined

      for (let i = 0; i < payload.ssisDocuments.length; i++) {
        if (deps.isDisposed?.()) return
        if (deps.ssisStudio.getRestoreSeq() !== seq) interruptedByUser = true
        const doc = payload.ssisDocuments[i]!
        const ws = restoredByIndex.get(doc.workspaceIndex)
        if (!ws) continue

        const openedId = await restoreOneDocument(ws, doc, deps, skippedItems)
        if (deps.isDisposed?.()) return
        if (deps.ssisStudio.getRestoreSeq() !== seq) interruptedByUser = true
        if (!openedId) continue
        if (doc.pinned) deps.ssisDocuments.setPinned(openedId, true)
        docIdByIndex[i] = openedId
        if (i === payload.ssisActiveIndex) restoredActiveDocId = openedId
      }

      const keptIndices = new Map<number, number>()
      const keptIds: string[] = []
      for (let i = 0; i < docIdByIndex.length; i++) {
        const id = docIdByIndex[i]
        if (!id) continue
        keptIndices.set(i, keptIds.length)
        keptIds.push(id)
      }

      if (!interruptedByUser && deps.ssisStudio.getRestoreSeq() === seq) {
        if (payload.ssisGroups && deps.ssisEditorGroups && keptIds.length > 0) {
          const remapped = remapEditorGroups(payload.ssisGroups, index => keptIndices.get(index))
          if (remapped) deps.ssisEditorGroups.restore(remapped, place => keptIds[place])
        }
        if (restoredActiveDocId) {
          deps.ssisDocuments.activate(restoredActiveDocId)
        } else if (keptIds.length > 0) {
          deps.ssisDocuments.activate(keptIds[0]!)
        }
      }
    }

    if (!interruptedByUser && deps.ssisStudio.getRestoreSeq() === seq && payload.ssisActiveWorkspaceIndex !== undefined) {
      const activeWs = restoredByIndex.get(payload.ssisActiveWorkspaceIndex)
      if (activeWs?.solutionId) deps.ssisStudio.setActiveSolution(activeWs.solutionId)
    }

    emitSkippedNotice()
  } finally {
    if (!deps.isDisposed?.() && deps.ssisStudio.getRestoreSeq() === seq) {
      deps.ssisStudio.setRestoringWorkspaceName(null)
    }
  }
}

async function restoreOneDocument(
  ws: SsisWorkspaceSnapshot,
  doc: RestoredSsisDocument,
  deps: RestoreSsisSessionDeps,
  skippedItems: string[]
): Promise<string | undefined> {
  if (doc.kind === 'overview') {
    return deps.ssisDocuments.openOverview(ws.solutionId, 'Overview', false).id
  }
  if (doc.kind === 'connections') {
    if (ws.kind === 'standalone') {
      const id = ws.standalonePackage?.id ?? ws.solutionId ?? 'standalone'
      const opened = deps.ssisDocuments.openConnections(id, ws.standalonePackage?.name ?? ws.name, ws.solutionId, false)
      void deps.ssisStudio.refreshConnections(id)
      return opened.id
    }
    const proj = findProjectByRelativePath(ws, doc.projectRelativePath)
    if (!proj) { skippedItems.push(`Connections (${doc.projectRelativePath ?? ws.name})`); return undefined }
    if (proj.state !== 'loaded') {
      skippedItems.push(`Connections — ${proj.name} (${proj.state === 'locked' ? 'locked project' : 'unloaded project'})`)
      return undefined
    }
    const opened = deps.ssisDocuments.openConnections(proj.id, proj.name, ws.solutionId, false)
    void deps.ssisStudio.refreshConnections(proj.id)
    return opened.id
  }
  if (doc.kind === 'projectParams') {
    const proj = findProjectByRelativePath(ws, doc.projectRelativePath)
    if (!proj) { skippedItems.push(`Project.params (${doc.projectRelativePath ?? ws.name})`); return undefined }
    if (proj.state !== 'loaded') {
      skippedItems.push(`Project.params — ${proj.name} (${proj.state === 'locked' ? 'locked project' : 'unloaded project'})`)
      return undefined
    }
    return deps.ssisDocuments.openProjectParams(proj.id, proj.name, ws.solutionId, false).id
  }
  if (doc.kind === 'envMatrix') {
    const proj = findProjectByRelativePath(ws, doc.projectRelativePath)
    if (!proj) { skippedItems.push(`Env Matrix (${doc.projectRelativePath ?? ws.name})`); return undefined }
    if (proj.state !== 'loaded') {
      skippedItems.push(`Env Matrix — ${proj.name} (${proj.state === 'locked' ? 'locked project' : 'unloaded project'})`)
      return undefined
    }
    return deps.ssisDocuments.openEnvMatrix(proj.id, proj.name, ws.solutionId, false).id
  }
  if (doc.kind === 'package') {
    if (ws.kind === 'standalone') {
      if (!ws.standalonePackage) { skippedItems.push(doc.relativePath ?? ws.name); return undefined }
      return deps.ssisDocuments.openPackage({
        id: ws.standalonePackage.id,
        name: ws.standalonePackage.name,
        ...(ws.solutionId ? { solutionId: ws.solutionId } : {}),
        activate: false
      }).id
    }
    const proj = findProjectByRelativePath(ws, doc.projectRelativePath)
    if (!proj) { skippedItems.push(doc.relativePath ?? doc.projectRelativePath ?? ws.name); return undefined }
    if (proj.state !== 'loaded') {
      skippedItems.push(`${doc.relativePath ?? proj.name} (${proj.state === 'locked' ? 'locked project' : 'unloaded project'})`)
      return undefined
    }
    const targetRel = doc.relativePath ? normalizeRelCmp(doc.relativePath) : ''
    const pkg = proj.packages.find(item => normalizeRelCmp(item.relativePath) === targetRel)
    if (!pkg) { skippedItems.push(doc.relativePath ?? proj.name); return undefined }
    return deps.ssisDocuments.openPackage({
      id: pkg.id,
      name: pkg.name,
      projectId: proj.id,
      ...(ws.solutionId ? { solutionId: ws.solutionId } : {}),
      activate: false
    }).id
  }
  if (doc.kind === 'script') {
    const proj = findProjectByRelativePath(ws, doc.projectRelativePath)
    const standalone = ws.kind === 'standalone' ? ws.standalonePackage : undefined
    if (!proj && !standalone) { skippedItems.push(doc.relativePath ?? doc.projectRelativePath ?? ws.name); return undefined }
    if (proj && proj.state !== 'loaded') {
      skippedItems.push(`${doc.relativePath ?? proj.name} (${proj.state === 'locked' ? 'locked project' : 'unloaded project'})`)
      return undefined
    }
    if (!doc.relativePath) return undefined
    try {
      const project = proj ? { projectId: proj.id } : {}
      const owner = doc.scriptTarget
      const pkg = owner && (standalone ? [standalone] : proj?.packages)?.find(item =>
        normalizeSsisRelativePath(item.relativePath) === owner.packageRelativePath)
      // Inspector reads the current task/component name and binding without opening a designer or creating a script.
      // If the task has gone or now points at another source, restore only the original script.
      const target = owner && pkg && await deps.ssisStudio.inspectScriptTarget?.({
        ...project, packageId: pkg.id, targetId: owner.targetId
      }).catch(() => undefined)
      if (deps.isDisposed?.()) return undefined
      const opened = await deps.ssisDocuments.openScript({
        ...project,
        ...(standalone && { packageId: standalone.id }),
        ...(pkg && target?.externalized && normalizeSsisRelativePath(target.sourcePath) === doc.relativePath ? {
          packageId: pkg.id,
          packageName: pkg.name,
          scriptName: target.displayName,
          targetId: target.targetId,
          kind: target.kind
        } : {}),
        sourcePath: doc.relativePath,
        ...(ws.solutionId ? { solutionId: ws.solutionId } : {}),
        activate: false
      })
      if (!opened) { skippedItems.push(doc.relativePath); return undefined }
      return opened.id
    } catch {
      skippedItems.push(doc.relativePath)
      return undefined
    }
  }
  return undefined
}
