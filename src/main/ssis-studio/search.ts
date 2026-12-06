import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import {
  ssisFindReferencesSchema,
  ssisSearchQuerySchema,
  type BackendSsisSearchMatch,
  type BackendSsisSearchResult,
  type SsisFindReferencesInput,
  type SsisSolutionSearchInput,
  type SsisSolutionSearchMatch,
  type SsisSolutionSearchResult
} from '../../shared/ssis-studio/search.ts'
import { SsisPathViolationError } from '../ssis-workspace-registry'
import type { SsisStudioSessionService } from './session'

export interface SsisStudioSearchIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly session: Pick<SsisStudioSessionService, 'resolveSearchWorkspace' | 'requestTrackedBackend'>
}

function emptySearchResult(normalizedSymbol?: string, symbolKind?: SsisSolutionSearchResult['symbolKind']): SsisSolutionSearchResult {
  return {
    matches: [],
    totalMatches: 0,
    truncated: false,
    timedOut: false,
    filesIndexed: 0,
    filesTruncated: false,
    fromCache: false,
    lockedProjectsSkipped: [],
    elapsedMs: 0,
    ...(normalizedSymbol !== undefined ? { normalizedSymbol } : {}),
    ...(symbolKind !== undefined ? { symbolKind } : {})
  }
}

function normalizeRel(rel: string): string {
  return rel.replaceAll('\\', '/').toLowerCase()
}

function mapBackendResult(
  workspace: NonNullable<ReturnType<SsisStudioSessionService['resolveSearchWorkspace']>>,
  backend: BackendSsisSearchResult
): SsisSolutionSearchResult {
  const projectByKey = new Map(workspace.projects.map(p => [p.projectKey.toLowerCase(), p]))
  const matches: SsisSolutionSearchMatch[] = backend.matches.map((m: BackendSsisSearchMatch) => {
    const proj = projectByKey.get(m.projectKey.toLowerCase())
    let projectId: string | undefined = proj?.projectId
    let packageId: string | undefined
    let scriptPath: string | undefined

    if (proj) {
      if (m.packageRelativePath) {
        const key = normalizeRel(m.packageRelativePath)
        packageId = proj.packages.find(p => normalizeRel(p.relativePath) === key)?.id
      }
      if (m.scriptRelativePath) {
        const key = normalizeRel(m.scriptRelativePath)
        scriptPath = proj.externalScripts.find(s => normalizeRel(s.relativePath) === key)?.relativePath
          ?? m.scriptRelativePath.replaceAll('\\', '/')
      }
    } else if (workspace.standalonePackage) {
      packageId = workspace.standalonePackage.packageId
      projectId = undefined
    }

    return {
      category: m.category,
      projectName: m.projectName,
      ...(m.packageName ? { packageName: m.packageName } : {}),
      symbolName: m.symbolName,
      locationLabel: m.locationLabel,
      snippet: m.snippet,
      matchStart: m.matchStart,
      matchLength: m.matchLength,
      ...(m.referenceKind ? { referenceKind: m.referenceKind } : {}),
      target: {
        ...(projectId ? { projectId } : {}),
        ...(packageId ? { packageId } : {}),
        surface: m.surface,
        ...(m.nodeId ? { nodeId: m.nodeId } : {}),
        ...(m.parentTaskId ? { parentTaskId: m.parentTaskId } : {}),
        ...(scriptPath ? { scriptPath } : {}),
        ...(m.line > 0 ? { line: m.line } : {}),
        ...(m.column > 0 ? { column: m.column } : {})
      }
    }
  })

  return {
    matches,
    totalMatches: backend.totalMatches,
    truncated: backend.truncated,
    timedOut: backend.timedOut,
    filesIndexed: backend.filesIndexed,
    filesTruncated: backend.filesTruncated,
    fromCache: backend.fromCache,
    lockedProjectsSkipped: backend.lockedProjectsSkipped,
    elapsedMs: backend.elapsedMs,
    ...(backend.normalizedSymbol !== undefined ? { normalizedSymbol: backend.normalizedSymbol } : {}),
    ...(backend.symbolKind !== undefined ? { symbolKind: backend.symbolKind } : {})
  }
}

export async function searchSsisSolution(
  session: Pick<SsisStudioSessionService, 'resolveSearchWorkspace' | 'requestTrackedBackend'>,
  input: SsisSolutionSearchInput
): Promise<SsisSolutionSearchResult> {
  const workspace = session.resolveSearchWorkspace()
  if (!workspace) return emptySearchResult()

  let projectKeyFilter: string | undefined
  if (input.projectId) {
    const found = workspace.projects.find(p => p.projectId === input.projectId)
    if (!found) {
      throw new SsisPathViolationError('Project handle is not registered in the active workspace.')
    }
    projectKeyFilter = found.projectKey
  }

  const backend = await session.requestTrackedBackend('ssisStudio.search.query', {
    solutionSessionId: workspace.solutionSessionId,
    pattern: input.pattern,
    projects: workspace.projects.map(p => ({
      projectKey: p.projectKey,
      projectName: p.projectName,
      rootPath: p.rootPath,
      projectPath: p.projectPath,
      locked: p.locked,
      unloaded: p.unloaded
    })),
    ...(workspace.standalonePackage ? {
      standalonePackage: {
        rootPath: workspace.standalonePackage.rootPath,
        packagePath: workspace.standalonePackage.packagePath,
        packageName: workspace.standalonePackage.packageName,
        locked: workspace.standalonePackage.locked
      }
    } : {}),
    ...(input.categories && input.categories.length > 0 ? { categories: input.categories } : {}),
    ...(projectKeyFilter ? { projectKey: projectKeyFilter } : {}),
    ...(input.caseSensitive !== undefined ? { caseSensitive: input.caseSensitive } : {}),
    ...(input.wholeWord !== undefined ? { wholeWord: input.wholeWord } : {}),
    ...(input.useRegex !== undefined ? { useRegex: input.useRegex } : {}),
    ...(input.maxMatches !== undefined ? { maxMatches: input.maxMatches } : {}),
    ...(input.forceRefresh !== undefined ? { forceRefresh: input.forceRefresh } : {})
  }, input.requestId)

  return mapBackendResult(workspace, backend)
}

export async function findSsisReferences(
  session: Pick<SsisStudioSessionService, 'resolveSearchWorkspace' | 'requestTrackedBackend'>,
  input: SsisFindReferencesInput
): Promise<SsisSolutionSearchResult> {
  const workspace = session.resolveSearchWorkspace()
  if (!workspace) return emptySearchResult(input.symbolName, input.symbolKind ?? 'auto')

  let projectKeyFilter: string | undefined
  if (input.projectId) {
    const found = workspace.projects.find(p => p.projectId === input.projectId)
    if (!found) {
      throw new SsisPathViolationError('Project handle is not registered in the active workspace.')
    }
    projectKeyFilter = found.projectKey
  }

  const backend = await session.requestTrackedBackend('ssisStudio.search.references', {
    solutionSessionId: workspace.solutionSessionId,
    symbolName: input.symbolName,
    ...(input.symbolKind ? { symbolKind: input.symbolKind } : {}),
    projects: workspace.projects.map(p => ({
      projectKey: p.projectKey,
      projectName: p.projectName,
      rootPath: p.rootPath,
      projectPath: p.projectPath,
      locked: p.locked,
      unloaded: p.unloaded
    })),
    ...(workspace.standalonePackage ? {
      standalonePackage: {
        rootPath: workspace.standalonePackage.rootPath,
        packagePath: workspace.standalonePackage.packagePath,
        packageName: workspace.standalonePackage.packageName,
        locked: workspace.standalonePackage.locked
      }
    } : {}),
    ...(projectKeyFilter ? { projectKey: projectKeyFilter } : {}),
    ...(input.maxMatches !== undefined ? { maxMatches: input.maxMatches } : {}),
    ...(input.forceRefresh !== undefined ? { forceRefresh: input.forceRefresh } : {})
  }, input.requestId)

  return mapBackendResult(workspace, backend)
}

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

/** Registers opaque-handle IPC handlers for SSIS Solution Search & Find All References (PR 7C). */
export function registerSsisStudioSearchIpc(deps: SsisStudioSearchIpcDeps): void {
  const { ipcMain, trusted, session } = deps

  ipcMain.handle('varia:ssis-studio-search', async (event, arg): Promise<ApiResult<SsisSolutionSearchResult>> => {
    if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
    try {
      const input = ssisSearchQuerySchema.parse(arg)
      return { ok: true, value: await searchSsisSolution(session, input) }
    } catch (error) {
      return asFailure(error, 'Could not search SSIS solution.')
    }
  })

  ipcMain.handle('varia:ssis-studio-find-references', async (event, arg): Promise<ApiResult<SsisSolutionSearchResult>> => {
    if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
    try {
      const input = ssisFindReferencesSchema.parse(arg)
      return { ok: true, value: await findSsisReferences(session, input) }
    } catch (error) {
      return asFailure(error, 'Could not find SSIS references.')
    }
  })
}
