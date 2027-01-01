import { dirname } from 'node:path'
import { ssisStudioLimits } from '../../../shared/ssis-studio/contracts'
import { remapEditorGroups, type EditorGroupsLayout } from '../../../shared/editor-groups'
import {
  isValidSsisRelativePath,
  normalizeSsisRelativePath,
  sessionLimits,
  type SessionWrite,
  type SsisSessionDocumentKind,
  type SsisSessionKind
} from '../../../shared/files/session'
import type { SessionRecordSsisDocument, SessionRecordSsisWorkspace } from '../../session-store'
import { resolveContainedPath, type RegisteredSsisHandle } from '../../ssis-workspace-registry'
import type { OpenSolutionRecord } from './types'

export interface ScriptSessionSourceInfo {
  readonly projectId: string
  readonly sourcePath: string
  readonly packageId?: string
  readonly targetId?: string
}

export interface ResolvedSsisSessionWrite {
  readonly ssisWorkspaces?: readonly SessionRecordSsisWorkspace[]
  readonly ssisActiveWorkspaceIndex?: number
  readonly ssisDocuments?: readonly SessionRecordSsisDocument[]
  readonly ssisActiveIndex?: number
  readonly ssisGroups?: EditorGroupsLayout
}

interface PendingResolvedDoc {
  readonly origIndex: number
  readonly solutionId: string
  readonly kind: SsisSessionDocumentKind
  readonly projectRelativePath?: string
  readonly relativePath?: string
  readonly scriptTarget?: SessionRecordSsisDocument['scriptTarget']
  readonly pinned?: boolean
}

/**
 * Synchronously resolves renderer-supplied opaque SSIS handles (`solutionId`, `projectId`, `packageId`, `scriptSessionId`)
 * into canonical solution entries and strictly validated relative-path document entries for `session.json` v5.
 *
 * Fail-closed rules:
 * - `keepAllSsisWorkspaces !== true` restricts persistence strictly to pinned `ssisDocuments` and their owning solutions.
 * - Script paths come exclusively from Main's `TrackedScriptSession.sourcePath` (never a renderer path string).
 * - External sibling projects (`..`), stale/closed handles, and ephemeral views drop cleanly while remapping
 *   both `ssisGroups` and `ssisActiveIndex` before `recordSchema.parse`.
 */
export function resolveSsisSessionWrite(
  sessions: ReadonlyMap<string, OpenSolutionRecord>,
  activeSolutionId: string | null,
  request: Pick<SessionWrite, 'ssisActiveSolutionId' | 'ssisDocuments' | 'ssisActiveIndex' | 'ssisGroups' | 'keepAllSsisWorkspaces'>,
  resolveScriptSession?: (sessionId: string) => ScriptSessionSourceInfo | undefined
): ResolvedSsisSessionWrite {
  if (sessions.size === 0) return {}
  const keepAll = request.keepAllSsisWorkspaces === true
  const rawDocs = request.ssisDocuments ?? []

  const pendingDocs: PendingResolvedDoc[] = []
  for (let origIndex = 0; origIndex < rawDocs.length && pendingDocs.length < sessionLimits.ssisDocuments; origIndex++) {
    const doc = rawDocs[origIndex]!
    if (!keepAll && !doc.pinned) continue
    const sol = sessions.get(doc.solutionId)
    if (!sol || sol.canonicalPath.length > sessionLimits.pathChars) continue

    const resolved = resolveOneDocument(sol, doc, resolveScriptSession)
    if (!resolved) continue
    pendingDocs.push({ origIndex, solutionId: sol.solutionId, ...resolved })
  }

  const referencedSolutions = keepAll ? undefined : new Set(pendingDocs.map(doc => doc.solutionId))
  const ssisWorkspaces: SessionRecordSsisWorkspace[] = []
  const workspaceIndexBySolutionId = new Map<string, number>()

  for (const sol of sessions.values()) {
    if (ssisWorkspaces.length >= sessionLimits.ssisWorkspaces) break
    if (sol.canonicalPath.length > sessionLimits.pathChars) continue
    if (referencedSolutions && !referencedSolutions.has(sol.solutionId)) continue
    workspaceIndexBySolutionId.set(sol.solutionId, ssisWorkspaces.length)
    ssisWorkspaces.push({ kind: sol.kind as SsisSessionKind, path: sol.canonicalPath })
  }

  if (ssisWorkspaces.length === 0) return {}

  const ssisDocuments: SessionRecordSsisDocument[] = []
  const docPlaces = new Map<number, number>()
  for (const doc of pendingDocs) {
    const workspaceIndex = workspaceIndexBySolutionId.get(doc.solutionId)
    if (workspaceIndex === undefined) continue
    docPlaces.set(doc.origIndex, ssisDocuments.length)
    ssisDocuments.push({
      workspaceIndex,
      kind: doc.kind,
      ...(doc.projectRelativePath !== undefined ? { projectRelativePath: doc.projectRelativePath } : {}),
      ...(doc.relativePath !== undefined ? { relativePath: doc.relativePath } : {}),
      ...(doc.scriptTarget ? { scriptTarget: doc.scriptTarget } : {}),
      ...(doc.pinned ? { pinned: true } : {})
    })
  }

  const ssisGroups = request.ssisGroups && ssisDocuments.length > 0
    ? remapEditorGroups(request.ssisGroups, index => docPlaces.get(index))
    : undefined
  const ssisActiveIndex = ssisDocuments.length > 0
    ? (request.ssisActiveIndex !== undefined ? (docPlaces.get(request.ssisActiveIndex) ?? -1) : -1)
    : undefined

  // Prefer the renderer's active solution UUID, then the active resolved document's solution, then Main's last active solution, else 0.
  const requestedActiveWs = request.ssisActiveSolutionId
    ? workspaceIndexBySolutionId.get(request.ssisActiveSolutionId)
    : undefined
  const activeDocWs = ssisActiveIndex !== undefined && ssisActiveIndex >= 0
    ? ssisDocuments[ssisActiveIndex]?.workspaceIndex
    : undefined
  const mainActiveWs = activeSolutionId ? workspaceIndexBySolutionId.get(activeSolutionId) : undefined
  const ssisActiveWorkspaceIndex = requestedActiveWs ?? activeDocWs ?? mainActiveWs ?? 0

  return {
    ssisWorkspaces,
    ssisActiveWorkspaceIndex,
    ...(ssisDocuments.length > 0 ? { ssisDocuments } : {}),
    ...(ssisActiveIndex !== undefined ? { ssisActiveIndex } : {}),
    ...(ssisGroups ? { ssisGroups } : {})
  }
}

function resolveOneDocument(
  sol: OpenSolutionRecord,
  doc: NonNullable<SessionWrite['ssisDocuments']>[number],
  resolveScriptSession?: (sessionId: string) => ScriptSessionSourceInfo | undefined
): Omit<PendingResolvedDoc, 'origIndex' | 'solutionId'> | null {
  const pinned = doc.pinned ? true : undefined
  if (doc.kind === 'overview') {
    return { kind: 'overview', ...(pinned ? { pinned } : {}) }
  }
  if (doc.kind === 'connections') {
    if (sol.kind === 'standalone') {
      if (doc.projectId !== undefined && doc.projectId !== sol.solutionId && doc.projectId !== sol.standalonePackage?.id) {
        return null
      }
      return { kind: 'connections', ...(pinned ? { pinned } : {}) }
    }
    if (!doc.projectId) return null
    const proj = sol.projects.get(doc.projectId)
    if (!proj || proj.handle.isExternal) return null
    const projectRelativePath = normalizeSsisRelativePath(proj.relativePath)
    if (!isValidSsisRelativePath(projectRelativePath)) return null
    return { kind: 'connections', projectRelativePath, ...(pinned ? { pinned } : {}) }
  }
  if (doc.kind === 'projectParams' || doc.kind === 'envMatrix') {
    if (!doc.projectId) return null
    const proj = sol.projects.get(doc.projectId)
    if (!proj || proj.handle.isExternal) return null
    const projectRelativePath = normalizeSsisRelativePath(proj.relativePath)
    if (!isValidSsisRelativePath(projectRelativePath)) return null
    return { kind: doc.kind, projectRelativePath, ...(pinned ? { pinned } : {}) }
  }
  if (doc.kind === 'package') {
    if (!doc.packageId) return null
    if (sol.kind === 'standalone') {
      if (sol.standalonePackage?.id !== doc.packageId) return null
      const relativePath = normalizeSsisRelativePath(sol.standalonePackage.relativePath)
      if (!isValidSsisRelativePath(relativePath)) return null
      return { kind: 'package', relativePath, ...(pinned ? { pinned } : {}) }
    }
    const proj = doc.projectId
      ? sol.projects.get(doc.projectId)
      : [...sol.projects.values()].find(rec => rec.summary.packages.some(p => p.id === doc.packageId))
    if (!proj || proj.handle.isExternal) return null
    const pkg = proj.summary.packages.find(p => p.id === doc.packageId)
    if (!pkg) return null
    const projectRelativePath = normalizeSsisRelativePath(proj.relativePath)
    const relativePath = normalizeSsisRelativePath(pkg.relativePath)
    if (!isValidSsisRelativePath(projectRelativePath) || !isValidSsisRelativePath(relativePath)) return null
    return { kind: 'package', projectRelativePath, relativePath, ...(pinned ? { pinned } : {}) }
  }
  if (doc.kind === 'script') {
    if (!doc.projectId || !doc.scriptSessionId || !resolveScriptSession) return null
    const info = resolveScriptSession(doc.scriptSessionId)
    if (!info || info.projectId !== doc.projectId) return null
    const standalone = sol.kind === 'standalone' && sol.standalonePackage?.id === info.projectId
    const proj = sol.projects.get(doc.projectId)
    if (!standalone && (!proj || proj.handle.isExternal)) return null
    const projectRelativePath = proj && normalizeSsisRelativePath(proj.relativePath)
    const relativePath = normalizeSsisRelativePath(info.sourcePath)
    if ((projectRelativePath !== undefined && !isValidSsisRelativePath(projectRelativePath)) || !isValidSsisRelativePath(relativePath)) return null
    const pkg = standalone ? sol.standalonePackage : proj?.summary.packages.find(item => item.id === info.packageId)
    const packageRelativePath = pkg && normalizeSsisRelativePath(pkg.relativePath)
    const scriptTarget = packageRelativePath && isValidSsisRelativePath(packageRelativePath)
      && info.targetId && info.targetId.length <= ssisStudioLimits.maxNameChars
      ? { packageRelativePath, targetId: info.targetId } : undefined
    if (standalone && !scriptTarget) return null
    return { kind: 'script', projectRelativePath, relativePath, scriptTarget, ...(pinned ? { pinned } : {}) }
  }
  return null
}

/**
 * Validates that a restored SSIS document entry's relative paths remain strictly contained within the
 * validated workspace root (refusing symlink/junction escapes, traversal, ADS, and `.git` segments).
 */
export async function validateRestoredSsisDocument(
  wsHandle: Pick<RegisteredSsisHandle, 'canonicalRoot' | 'kind'>,
  doc: Pick<SessionRecordSsisDocument, 'kind' | 'projectRelativePath' | 'relativePath' | 'scriptTarget'>
): Promise<boolean> {
  try {
    let projectDir = wsHandle.canonicalRoot
    if (doc.projectRelativePath !== undefined) {
      if (!isValidSsisRelativePath(doc.projectRelativePath)) return false
      const projCanonical = await resolveContainedPath(wsHandle.canonicalRoot, doc.projectRelativePath)
      projectDir = dirname(projCanonical)
    }
    if (doc.relativePath !== undefined) {
      if (!isValidSsisRelativePath(doc.relativePath)) return false
      if (doc.kind === 'script') {
        if ((wsHandle.kind === 'standalone') !== (doc.projectRelativePath === undefined)) return false
        if (doc.scriptTarget) {
          if (!isValidSsisRelativePath(doc.scriptTarget.packageRelativePath)) return false
          await resolveContainedPath(projectDir, doc.scriptTarget.packageRelativePath)
        }
        await resolveContainedPath(wsHandle.canonicalRoot, doc.relativePath)
      } else {
        const pkgCanonical = await resolveContainedPath(projectDir, doc.relativePath)
        // Double-check containment against the workspace root as well.
        await resolveContainedPath(wsHandle.canonicalRoot, pkgCanonical)
      }
    }
    return true
  } catch {
    return false
  }
}
