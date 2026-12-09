import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import {
  ssisFindReferencesSchema,
  ssisSearchLimits,
  ssisSearchQuerySchema,
  type BackendSsisSearchMatch,
  type BackendSsisSearchResult,
  type SsisFindReferencesInput,
  type SsisSolutionSearchInput,
  type SsisSolutionSearchMatch,
  type SsisSolutionSearchResult
} from '../../shared/ssis-studio/search.ts'
import { SsisPathViolationError } from '../ssis-workspace-registry'
import type { SsisResolvedSearchWorkspace, SsisStudioSessionService } from './session'

export type SsisSearchSessionLike = Pick<SsisStudioSessionService, 'resolveSearchWorkspace' | 'requestTrackedBackend'>
  & Partial<Pick<SsisStudioSessionService, 'resolveSearchWorkspaces'>>

export interface SsisStudioSearchIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly session: SsisSearchSessionLike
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

function resolveTargetWorkspaces(
  session: SsisSearchSessionLike,
  solutionId?: string,
  projectId?: string
): { readonly workspaces: readonly SsisResolvedSearchWorkspace[]; readonly projectKeyBySolution: Map<string, string> } {
  const all: readonly SsisResolvedSearchWorkspace[] = typeof session.resolveSearchWorkspaces === 'function'
    ? session.resolveSearchWorkspaces(solutionId)
    : (() => {
        const single = session.resolveSearchWorkspace(solutionId)
        return single ? [single] : []
      })()

  const projectKeyBySolution = new Map<string, string>()
  if (all.length === 0) return { workspaces: [], projectKeyBySolution }

  if (projectId) {
    const matched: SsisResolvedSearchWorkspace[] = []
    for (const ws of all) {
      const found = ws.projects.find(p => p.projectId === projectId)
      if (found) {
        matched.push(ws)
        projectKeyBySolution.set(ws.solutionSessionId, found.projectKey)
      }
    }
    if (matched.length === 0) {
      throw new SsisPathViolationError('Project handle is not registered in the active workspace.')
    }
    return { workspaces: matched, projectKeyBySolution }
  }

  return { workspaces: all, projectKeyBySolution }
}

function mapBackendResult(
  workspace: SsisResolvedSearchWorkspace,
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
        ...(workspace.solutionId ? { solutionId: workspace.solutionId } : {}),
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

async function runAcrossWorkspaces(
  workspaces: readonly SsisResolvedSearchWorkspace[],
  maxMatches: number,
  runOne: (workspace: SsisResolvedSearchWorkspace, remainingMatches: number) => Promise<BackendSsisSearchResult>,
  fallbackSymbol?: string,
  fallbackKind?: SsisSolutionSearchResult['symbolKind']
): Promise<SsisSolutionSearchResult> {
  if (workspaces.length === 0) return emptySearchResult(fallbackSymbol, fallbackKind)
  if (workspaces.length === 1) {
    const ws = workspaces[0]!
    const res = await runOne(ws, maxMatches)
    return mapBackendResult(ws, res)
  }

  const startedAt = Date.now()
  const allMatches: SsisSolutionSearchMatch[] = []
  let totalMatches = 0
  let truncated = false
  let timedOut = false
  let filesIndexed = 0
  let filesTruncated = false
  let fromCache = true
  const lockedSet = new Set<string>()
  let normalizedSymbol = fallbackSymbol
  let symbolKind = fallbackKind

  for (let i = 0; i < workspaces.length; i++) {
    const remainingMatches = maxMatches - allMatches.length
    if (remainingMatches <= 0) {
      truncated = true
      break
    }
    if (filesIndexed >= ssisSearchLimits.maxFiles) {
      filesTruncated = true
      truncated = true
      break
    }
    if (i > 0 && Date.now() - startedAt >= ssisSearchLimits.regexTimeoutMs) {
      timedOut = true
      truncated = true
      break
    }

    const ws = workspaces[i]!
    const raw = await runOne(ws, remainingMatches)
    const mapped = mapBackendResult(ws, raw)
    const slice = mapped.matches.slice(0, remainingMatches)
    allMatches.push(...slice)
    totalMatches += mapped.totalMatches
    if (mapped.truncated || slice.length < mapped.matches.length) truncated = true
    if (mapped.timedOut) timedOut = true
    filesIndexed += mapped.filesIndexed
    if (filesIndexed > ssisSearchLimits.maxFiles) {
      filesIndexed = ssisSearchLimits.maxFiles
      filesTruncated = true
    }
    if (mapped.filesTruncated) filesTruncated = true
    if (!mapped.fromCache) fromCache = false
    for (const locked of mapped.lockedProjectsSkipped) lockedSet.add(locked)
    if (mapped.normalizedSymbol !== undefined) normalizedSymbol = mapped.normalizedSymbol
    if (mapped.symbolKind !== undefined) symbolKind = mapped.symbolKind
  }

  return {
    matches: allMatches,
    totalMatches,
    truncated,
    timedOut,
    filesIndexed,
    filesTruncated,
    fromCache,
    lockedProjectsSkipped: [...lockedSet],
    elapsedMs: Date.now() - startedAt,
    ...(normalizedSymbol !== undefined ? { normalizedSymbol } : {}),
    ...(symbolKind !== undefined ? { symbolKind } : {})
  }
}

export async function searchSsisSolution(
  session: SsisSearchSessionLike,
  input: SsisSolutionSearchInput
): Promise<SsisSolutionSearchResult> {
  const { workspaces, projectKeyBySolution } = resolveTargetWorkspaces(session, input.solutionId, input.projectId)
  const cap = input.maxMatches ?? ssisSearchLimits.maxMatches

  return runAcrossWorkspaces(workspaces, cap, (workspace, remainingMatches) => {
    const projectKeyFilter = projectKeyBySolution.get(workspace.solutionSessionId)
    return session.requestTrackedBackend('ssisStudio.search.query', {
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
      maxMatches: remainingMatches,
      ...(input.forceRefresh !== undefined ? { forceRefresh: input.forceRefresh } : {})
    }, input.requestId)
  })
}

export async function findSsisReferences(
  session: SsisSearchSessionLike,
  input: SsisFindReferencesInput
): Promise<SsisSolutionSearchResult> {
  const { workspaces, projectKeyBySolution } = resolveTargetWorkspaces(session, input.solutionId, input.projectId)
  const cap = input.maxMatches ?? ssisSearchLimits.maxMatches

  return runAcrossWorkspaces(workspaces, cap, (workspace, remainingMatches) => {
    const projectKeyFilter = projectKeyBySolution.get(workspace.solutionSessionId)
    return session.requestTrackedBackend('ssisStudio.search.references', {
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
      maxMatches: remainingMatches,
      ...(input.forceRefresh !== undefined ? { forceRefresh: input.forceRefresh } : {})
    }, input.requestId)
  }, input.symbolName, input.symbolKind ?? 'auto')
}

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

/** Registers opaque-handle IPC handlers for SSIS Solution Search & Find All References (PR 7C / PR 6 multi-solution). */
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
