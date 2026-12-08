import { randomUUID } from 'node:crypto'
import { open as fsOpen, stat as fsStat } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { dialog, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import {
  ssisDiffCompareInputSchema,
  ssisDiffContextInputSchema,
  ssisDiffLimits,
  ssisDiffListBranchFilesSchema,
  ssisDiffLoadPrSchema,
  type BackendSsisDiffSide,
  type SsisBranchDiffListResult,
  type SsisDiffCompareInput,
  type SsisDiffFileKind,
  type SsisDiffPickedFile,
  type SsisGitChangedFile,
  type SsisGitDiffContextResult,
  type SsisPrDiffResolution,
  type SsisSemanticDiffResultDto
} from '../../shared/ssis-studio/diff.ts'
import {
  canonicalizeWorkspaceRoot,
  isRootedSyntax,
  nativeRealpath,
  resolveContainedPath,
  SsisPathViolationError,
  validateRawPathSyntax,
  verifyNoUnsafeSymlinksBeforeRealpath
} from '../ssis-workspace-registry'
import {
  GitDiffRunner,
  inferSsisDiffFileKind,
  normalizeGitRelativePath
} from './git-diff-runner'
import type { SsisStudioSessionService } from './session'

export interface SsisDiffServiceDeps {
  readonly session: Pick<SsisStudioSessionService, 'getWorkspace' | 'resolveConnectionProject' | 'invokeBackend'>
    & Partial<Pick<SsisStudioSessionService, 'getSolutionSnapshot' | 'resolvePackageTarget'>>
  readonly gitRunner: GitDiffRunner
  readonly getWindow: () => BrowserWindow | null
}

interface ResolvedWorkspaceTarget {
  readonly solutionId?: string
  readonly solutionSessionId: string
  readonly canonicalRoot: string
  readonly projectId?: string
  readonly projectKey?: string
  readonly projectDirectory?: string
  readonly trusted: boolean
  readonly snapshot?: import('../../shared/ssis-studio/contracts.ts').SsisWorkspaceSnapshot
}

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

const MAX_PICKED_FILES = 64

async function readBoundedLocalFile(filePath: string, maxBytes: number): Promise<Buffer> {
  const handle = await fsOpen(filePath, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile()) {
      throw new Error('Selected file is not a regular file.')
    }
    if (info.size > maxBytes) {
      throw new Error(`Selected file exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB diff limit.`)
    }
    const buf = Buffer.alloc(info.size)
    try {
      let offset = 0
      while (offset < info.size) {
        const { bytesRead } = await handle.read(buf, offset, info.size - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      if (offset === info.size) return buf
      const trimmed = Buffer.from(buf.subarray(0, offset))
      buf.fill(0)
      return trimmed
    } catch (err) {
      buf.fill(0)
      throw err
    }
  } finally {
    await handle.close()
  }
}

function resolveFileKind(explicit?: SsisDiffFileKind, relPath?: string, fileName?: string): SsisDiffFileKind {
  if (explicit) return explicit
  if (relPath) {
    const inferred = inferSsisDiffFileKind(relPath)
    if (inferred) return inferred
  }
  if (fileName) {
    const inferred = inferSsisDiffFileKind(fileName)
    if (inferred) return inferred
  }
  return 'script'
}

/**
 * Coordinates Semantic SSIS Git Diff in Electron Main:
 * - Bridges `GitDiffRunner` (plumbing-only local Git + verified GitHub/GHE PR resolution)
 * - Supports offline Local File Diff (via OS open dialog, opaque `fileId`s, zero git/gh spawn)
 * - Uses symmetric inline fast path (`before + after <= 1.5 MiB`) OR zero-temp-file chunked upload
 *   to `DiffBlobStageStore` (`<= 2 MiB` chunks, `stageAbort` in `finally`, buffer zeroing)
 */
export class SsisDiffService {
  private readonly pickedFiles = new Map<string, { readonly path: string; readonly fileName: string; readonly fileKind: SsisDiffFileKind; readonly solutionId?: string }>()

  constructor(private readonly deps: SsisDiffServiceDeps) {}

  reset(): void {
    this.pickedFiles.clear()
  }

  /** Clears any diff state associated with a closing solution while keeping offline local picks and sibling solutions intact. */
  resetForSolution(solutionId: string): void {
    for (const [fileId, entry] of [...this.pickedFiles.entries()]) {
      if (entry.solutionId === solutionId) {
        this.pickedFiles.delete(fileId)
      }
    }
  }

  private async getSolutionSnapshotOrActive(solutionId?: string): Promise<import('../../shared/ssis-studio/contracts.ts').SsisWorkspaceSnapshot | null> {
    if (typeof this.deps.session.getSolutionSnapshot === 'function') {
      return this.deps.session.getSolutionSnapshot(solutionId)
    }
    const ws = await this.deps.session.getWorkspace()
    if (solutionId && ws.solutionId !== solutionId) {
      throw new SsisPathViolationError('Solution handle is not open in the active workspace.')
    }
    return ws.kind === 'none' ? null : ws
  }

  private async resolveWorkspaceTarget(projectId?: string, packageId?: string, solutionId?: string): Promise<ResolvedWorkspaceTarget | null> {
    if (packageId && typeof this.deps.session.resolvePackageTarget === 'function') {
      const pkgTarget = this.deps.session.resolvePackageTarget(packageId)
      if (solutionId && pkgTarget.solutionId && pkgTarget.solutionId !== solutionId) {
        throw new SsisPathViolationError('Package handle does not belong to the specified SSIS solution.')
      }
      if (projectId && (pkgTarget.projectId
        ? pkgTarget.projectId !== projectId
        : (projectId !== pkgTarget.packageId && projectId !== pkgTarget.solutionId))) {
        throw new SsisPathViolationError('Package handle does not belong to the specified SSIS project.')
      }
      const ws = await this.getSolutionSnapshotOrActive(pkgTarget.solutionId)
      const ownerProjectId = pkgTarget.projectId ?? (ws?.standalonePackage?.id === packageId ? ws.standalonePackage.id : undefined)
      if (ownerProjectId) {
        const ctx = this.deps.session.resolveConnectionProject(ownerProjectId)
        const projMeta = ws?.projects.find(p => p.id === ownerProjectId)
        return {
          solutionId: pkgTarget.solutionId,
          solutionSessionId: ctx.solutionSessionId,
          canonicalRoot: ctx.canonicalRoot,
          projectId: ctx.projectId,
          projectKey: ctx.projectKey,
          projectDirectory: dirname(ctx.canonicalPath),
          trusted: projMeta?.trusted ?? ws?.trusted ?? false,
          ...(ws ? { snapshot: ws } : {})
        }
      }
    }

    if (projectId) {
      const ctx = this.deps.session.resolveConnectionProject(projectId)
      if (solutionId && ctx.solutionId && ctx.solutionId !== solutionId) {
        throw new SsisPathViolationError('Project handle does not belong to the specified SSIS solution.')
      }
      const ws = await this.getSolutionSnapshotOrActive(ctx.solutionId ?? solutionId)
      const projMeta = ws?.projects.find(p => p.id === projectId)
      return {
        ...(ctx.solutionId ? { solutionId: ctx.solutionId } : {}),
        solutionSessionId: ctx.solutionSessionId,
        canonicalRoot: ctx.canonicalRoot,
        projectId: ctx.projectId,
        projectKey: ctx.projectKey,
        projectDirectory: dirname(ctx.canonicalPath),
        trusted: projMeta?.trusted ?? ws?.trusted ?? false,
        ...(ws ? { snapshot: ws } : {})
      }
    }

    const ws = await this.getSolutionSnapshotOrActive(solutionId)
    if (!ws || ws.kind === 'none') return null

    if (ws.kind === 'standalone' && ws.standalonePackage) {
      const ctx = this.deps.session.resolveConnectionProject(ws.standalonePackage.id)
      return {
        ...(ws.solutionId ? { solutionId: ws.solutionId } : {}),
        solutionSessionId: ctx.solutionSessionId,
        canonicalRoot: ctx.canonicalRoot,
        projectId: ctx.projectId,
        projectKey: ctx.projectKey,
        projectDirectory: dirname(ctx.canonicalPath),
        trusted: ws.trusted,
        snapshot: ws
      }
    }

    const chosen = ws.projects.find(p => p.startup && p.state !== 'unloaded')
      ?? ws.projects.find(p => p.state === 'loaded')
      ?? ws.projects[0]
    if (!chosen) return null

    const ctx = this.deps.session.resolveConnectionProject(chosen.id)
    return {
      ...(ws.solutionId ? { solutionId: ws.solutionId } : {}),
      solutionSessionId: ctx.solutionSessionId,
      canonicalRoot: ctx.canonicalRoot,
      projectId: ctx.projectId,
      projectKey: ctx.projectKey,
      projectDirectory: dirname(ctx.canonicalPath),
      trusted: chosen.trusted,
      snapshot: ws
    }
  }

  /** Infers the owning SSIS project for a workspace-relative path using the longest matching project-directory prefix. */
  private async inferOwningProjectForRelPath(
    canonicalRoot: string,
    cleanRel: string,
    fallback?: ResolvedWorkspaceTarget
  ): Promise<{ readonly projectId?: string; readonly projectKey?: string; readonly projectDirectory?: string }> {
    const ws = fallback?.snapshot ?? await this.getSolutionSnapshotOrActive(fallback?.solutionId)
    if (!ws || (ws.kind !== 'solution' && ws.kind !== 'project')) {
      return {
        projectId: fallback?.projectId,
        projectKey: fallback?.projectKey,
        projectDirectory: fallback?.projectDirectory
      }
    }

    const normRel = cleanRel.replace(/\\/g, '/').toLowerCase()
    let bestLen = -1
    let bestMatch: { readonly projectId: string; readonly projectKey: string; readonly projectDirectory: string } | null = null

    for (const proj of ws.projects) {
      if (proj.state === 'unloaded') continue
      try {
        const ctx = this.deps.session.resolveConnectionProject(proj.id)
        const projDir = dirname(ctx.canonicalPath)
        const rawPrefix = relative(canonicalRoot, projDir).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase()
        if (rawPrefix.length === 0) {
          if (bestLen < 0) {
            bestLen = 0
            bestMatch = { projectId: ctx.projectId, projectKey: ctx.projectKey, projectDirectory: projDir }
          }
          continue
        }
        if (normRel === rawPrefix || normRel.startsWith(`${rawPrefix}/`)) {
          if (rawPrefix.length > bestLen) {
            bestLen = rawPrefix.length
            bestMatch = { projectId: ctx.projectId, projectKey: ctx.projectKey, projectDirectory: projDir }
          }
        }
      } catch {
        // Ignore unresolvable projects.
      }
    }

    if (bestMatch) return bestMatch
    return {
      projectId: fallback?.projectId,
      projectKey: fallback?.projectKey,
      projectDirectory: fallback?.projectDirectory
    }
  }

  private async enrichChangedFiles(
    canonicalRoot: string,
    files: readonly SsisGitChangedFile[],
    target?: ResolvedWorkspaceTarget
  ): Promise<SsisGitChangedFile[]> {
    const ws = target?.snapshot ?? await this.getSolutionSnapshotOrActive(target?.solutionId)
    if (!ws || ws.kind === 'none') return [...files]

    const pathToMeta = new Map<string, { projectId: string; packageId?: string }>()
    const dirPrefixes: Array<{ prefix: string; projectId: string }> = []
    for (const proj of ws.projects) {
      if (proj.state === 'unloaded') continue
      try {
        const ctx = this.deps.session.resolveConnectionProject(proj.id)
        const projDir = dirname(ctx.canonicalPath)
        const rawPrefix = relative(canonicalRoot, projDir).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase()
        dirPrefixes.push({ prefix: rawPrefix, projectId: proj.id })
        const projRel = relative(canonicalRoot, ctx.canonicalPath).replace(/\\/g, '/').toLowerCase()
        pathToMeta.set(projRel, { projectId: proj.id })
        for (const pkg of proj.packages) {
          const pkgRel = relative(canonicalRoot, join(projDir, pkg.relativePath)).replace(/\\/g, '/').toLowerCase()
          pathToMeta.set(pkgRel, { projectId: proj.id, packageId: pkg.id })
        }
        for (const cm of proj.connectionManagers) {
          const cmRel = relative(canonicalRoot, join(projDir, cm.relativePath)).replace(/\\/g, '/').toLowerCase()
          pathToMeta.set(cmRel, { projectId: proj.id })
        }
      } catch {
        // Ignore unloaded/unresolvable projects.
      }
    }
    dirPrefixes.sort((a, b) => b.prefix.length - a.prefix.length)

    return files.map(f => {
      const lowerRel = f.relativePath.toLowerCase()
      const hit = pathToMeta.get(lowerRel)
      if (hit) {
        return { ...f, projectId: hit.projectId, ...(hit.packageId ? { packageId: hit.packageId } : {}) }
      }
      const dirHit = dirPrefixes.find(p => p.prefix === '' || lowerRel === p.prefix || lowerRel.startsWith(`${p.prefix}/`))
      return dirHit ? { ...f, projectId: dirHit.projectId } : f
    })
  }

  async getContext(projectId?: string, baseRef?: string, solutionId?: string): Promise<SsisGitDiffContextResult> {
    const target = await this.resolveWorkspaceTarget(projectId, undefined, solutionId)
    if (!target) {
      return {
        isGitRepo: false,
        trusted: false,
        gitAvailable: false,
        ghAvailable: false,
        refs: [],
        remotes: [],
        changedFiles: [],
        notice: 'Open an SSIS solution or package to compare against Git, or pick local files to diff offline.'
      }
    }

    const ctx = await this.deps.gitRunner.getContext(target.canonicalRoot, baseRef)
    const enriched = await this.enrichChangedFiles(target.canonicalRoot, ctx.changedFiles, target)
    return { ...ctx, changedFiles: enriched }
  }

  async listBranchFiles(
    projectId: string | undefined,
    baseRef: string,
    headRef: string,
    useMergeBase = true,
    solutionId?: string
  ): Promise<SsisBranchDiffListResult> {
    const target = await this.resolveWorkspaceTarget(projectId, undefined, solutionId)
    if (!target) throw new Error('Open an SSIS solution or package before comparing Git branches.')

    const res = await this.deps.gitRunner.listBranchDiffFiles(target.canonicalRoot, baseRef, headRef, useMergeBase)
    const enriched = await this.enrichChangedFiles(target.canonicalRoot, res.changedFiles, target)
    return { ...res, changedFiles: enriched }
  }

  async loadPullRequest(
    projectId: string | undefined,
    prInput: string,
    baseRefOverride?: string,
    solutionId?: string
  ): Promise<SsisPrDiffResolution> {
    const target = await this.resolveWorkspaceTarget(projectId, undefined, solutionId)
    if (!target) throw new Error('Open an SSIS solution or package before loading a Pull Request diff.')

    const res = await this.deps.gitRunner.resolvePullRequestDiff(target.canonicalRoot, prInput, baseRefOverride)
    const enriched = await this.enrichChangedFiles(target.canonicalRoot, res.changedFiles, target)
    return { ...res, changedFiles: enriched }
  }

  /** Registers a picked local file from an OS Open dialog for offline diffing (works in Restricted Mode / non-Git folders). */
  async pickLocalFile(selectedPath?: string): Promise<SsisDiffPickedFile | null> {
    let chosenPath = selectedPath
    if (!chosenPath) {
      const win = this.deps.getWindow()
      const options: Electron.OpenDialogOptions = {
        title: 'Choose SSIS File to Compare',
        properties: ['openFile'],
        filters: [
          { name: 'SSIS & Script Files', extensions: ['dtsx', 'dtproj', 'params', 'conmgr', 'cs', 'sql', 'json', 'xml'] },
          { name: 'All Files', extensions: ['*'] }
        ]
      }
      const picked = win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options)
      if (picked.canceled || picked.filePaths.length === 0) return null
      chosenPath = picked.filePaths[0]!
    }

    validateRawPathSyntax(chosenPath, true)
    if (!isRootedSyntax(chosenPath)) {
      throw new SsisPathViolationError('Selected file path must be fully qualified.')
    }
    await verifyNoUnsafeSymlinksBeforeRealpath(chosenPath, {})
    const real = await nativeRealpath(chosenPath)
    validateRawPathSyntax(real, true)
    const info = await fsStat(real)
    if (!info.isFile()) throw new Error('Selected path is not a regular file.')
    if (info.size > ssisDiffLimits.maxBlobBytes) {
      throw new Error(`Selected file exceeds the ${Math.floor(ssisDiffLimits.maxBlobBytes / (1024 * 1024))} MiB diff limit.`)
    }

    const fileId = randomUUID()
    const fileName = basename(real)
    const fileKind = resolveFileKind(undefined, fileName, fileName)
    if (this.pickedFiles.size >= MAX_PICKED_FILES) {
      const oldestKey = this.pickedFiles.keys().next().value
      if (oldestKey !== undefined) this.pickedFiles.delete(oldestKey)
    }
    this.pickedFiles.set(fileId, { path: real, fileName, fileKind })
    return { fileId, fileName, fileKind, sizeBytes: info.size }
  }

  /** Stages a large buffer (> 1.5 MiB combined budget) into backend `DiffBlobStageStore` in `<= 2 MiB` chunks. */
  private async stageBlobInBackend(solutionSessionId: string, buf: Buffer): Promise<string> {
    const chunkSize = ssisDiffLimits.maxChunkBytes
    const expectedChunks = Math.max(1, Math.ceil(buf.length / chunkSize))
    const { stageId } = await this.deps.session.invokeBackend('ssisStudio.diff.stageBegin', {
      solutionSessionId,
      totalBytes: buf.length,
      expectedChunks
    })

    try {
      for (let i = 0; i < expectedChunks; i++) {
        const start = i * chunkSize
        const end = Math.min(buf.length, start + chunkSize)
        const slice = buf.subarray(start, end)
        await this.deps.session.invokeBackend('ssisStudio.diff.stageChunk', {
          solutionSessionId,
          stageId,
          index: i,
          dataBase64: slice.toString('base64')
        })
      }
      return stageId
    } catch (error) {
      await this.deps.session.invokeBackend('ssisStudio.diff.stageAbort', {
        solutionSessionId,
        stageId
      }).catch(() => {})
      throw error
    }
  }

  /** Resolves a packageId or relativePath to a workspace-relative POSIX path and contained absolute path. */
  private async resolveWorkspaceRelativePath(
    target: ResolvedWorkspaceTarget,
    input: SsisDiffCompareInput
  ): Promise<{ readonly relPath: string; readonly absPath: string; readonly projectKey?: string; readonly projectId?: string; readonly projectDir?: string }> {
    if (input.packageId && target.projectId) {
      const ctx = this.deps.session.resolveConnectionProject(target.projectId)
      if (ctx.isStandalone) {
        const canonicalRoot = await canonicalizeWorkspaceRoot(ctx.canonicalRoot)
        const canonicalPath = await nativeRealpath(ctx.canonicalPath)
        const rel = normalizeGitRelativePath(relative(canonicalRoot, canonicalPath).replace(/\\/g, '/'))
        return {
          relPath: rel,
          absPath: canonicalPath,
          projectKey: ctx.projectKey,
          projectId: ctx.projectId,
          projectDir: dirname(canonicalPath)
        }
      }
      const pkg = ctx.packages.find(p => p.id === input.packageId)
      if (!pkg) throw new Error('Selected SSIS package handle was not found in this project.')
      const canonicalRoot = await canonicalizeWorkspaceRoot(ctx.canonicalRoot)
      const projDir = await canonicalizeWorkspaceRoot(dirname(ctx.canonicalPath))
      const rel = normalizeGitRelativePath(relative(canonicalRoot, join(projDir, pkg.relativePath)).replace(/\\/g, '/'))
      const abs = await resolveContainedPath(canonicalRoot, rel)
      return {
        relPath: rel,
        absPath: abs,
        projectKey: ctx.projectKey,
        projectId: ctx.projectId,
        projectDir: projDir
      }
    }

    if (input.relativePath) {
      const cleanRel = normalizeGitRelativePath(input.relativePath)
      const absPath = await resolveContainedPath(target.canonicalRoot, cleanRel)
      const owner = input.projectId
        ? { projectId: target.projectId, projectKey: target.projectKey, projectDirectory: target.projectDirectory }
        : await this.inferOwningProjectForRelPath(target.canonicalRoot, cleanRel, target)
      return {
        relPath: cleanRel,
        absPath,
        projectKey: owner.projectKey,
        projectId: owner.projectId,
        projectDir: owner.projectDirectory
      }
    }

    throw new Error('Specify a file path or SSIS package to compare.')
  }

  /** Runs a 4-layer semantic diff across any of the 4 comparison modes with symmetric inline/chunked staging. */
  async compare(input: SsisDiffCompareInput): Promise<SsisSemanticDiffResultDto> {
    const target = input.mode === 'localFile' && !input.projectId && !input.packageId && !input.solutionId && !input.relativePath
      ? null
      : await this.resolveWorkspaceTarget(input.projectId, input.packageId, input.solutionId)
    const sessionId = target?.solutionSessionId ?? `local-diff-${randomUUID()}`

    let beforeBuf: Buffer | null = null
    let afterBuf: Buffer | null = null
    let afterWorkspacePath: string | undefined
    let relPath = input.relativePath
    let fileNameHint: string | undefined
    let beforeLabel = input.beforeLabel
    let afterLabel = input.afterLabel
    let effectiveProjectKey = target?.projectKey
    let effectiveProjectId = target?.projectId
    let effectiveProjectDir = target?.projectDirectory

    const stagedIds: string[] = []

    try {
      if (input.mode === 'workingTree') {
        if (!target) throw new Error('Open an SSIS workspace before comparing against Git.')
        const resolved = await this.resolveWorkspaceRelativePath(target, input)
        relPath = resolved.relPath
        effectiveProjectKey = resolved.projectKey
        effectiveProjectId = resolved.projectId
        effectiveProjectDir = resolved.projectDir

        const baseRev = input.baseRef ?? 'HEAD'
        const beforeRel = input.oldRelativePath ? normalizeGitRelativePath(input.oldRelativePath) : resolved.relPath
        beforeBuf = await this.deps.gitRunner.readBlobAtRev(target.canonicalRoot, baseRev, beforeRel)
        afterWorkspacePath = resolved.absPath
        beforeLabel ??= `${baseRev}:${beforeRel}`
        afterLabel ??= `Working Tree (${resolved.relPath})`
      } else if (input.mode === 'branchToBranch' || input.mode === 'prLink') {
        if (!target) throw new Error('Open an SSIS workspace before comparing Git branches or Pull Requests.')
        if (!input.baseRef || !input.headRef) {
          throw new Error('Both base and head revisions are required.')
        }
        let cleanRel: string
        if (input.packageId && target.projectId) {
          const resolved = await this.resolveWorkspaceRelativePath(target, input)
          cleanRel = resolved.relPath
          effectiveProjectKey = resolved.projectKey
          effectiveProjectId = resolved.projectId
          effectiveProjectDir = resolved.projectDir
        } else if (input.relativePath) {
          cleanRel = normalizeGitRelativePath(input.relativePath)
          if (!input.projectId) {
            const owner = await this.inferOwningProjectForRelPath(target.canonicalRoot, cleanRel, target)
            effectiveProjectKey = owner.projectKey
            effectiveProjectId = owner.projectId
            effectiveProjectDir = owner.projectDirectory
          }
        } else {
          const resolved = await this.resolveWorkspaceRelativePath(target, input)
          cleanRel = resolved.relPath
          effectiveProjectKey = resolved.projectKey
          effectiveProjectId = resolved.projectId
          effectiveProjectDir = resolved.projectDir
        }
        relPath = cleanRel
        const beforeRel = input.oldRelativePath ? normalizeGitRelativePath(input.oldRelativePath) : cleanRel

        beforeBuf = await this.deps.gitRunner.readBlobAtRev(target.canonicalRoot, input.baseRef, beforeRel)
        afterBuf = await this.deps.gitRunner.readBlobAtRev(target.canonicalRoot, input.headRef, cleanRel)
        beforeLabel ??= `${input.baseRef}:${beforeRel}`
        afterLabel ??= `${input.headRef}:${cleanRel}`
      } else if (input.mode === 'localFile') {
        if (!input.beforeFileId) {
          throw new Error('Choose a baseline local file to compare.')
        }
        const beforeEntry = this.pickedFiles.get(input.beforeFileId)
        if (!beforeEntry) {
          throw new Error('Baseline file handle expired. Choose the file again.')
        }
        beforeBuf = await readBoundedLocalFile(beforeEntry.path, ssisDiffLimits.maxBlobBytes)
        fileNameHint = beforeEntry.fileName
        beforeLabel ??= beforeEntry.fileName

        if (input.afterFileId) {
          const afterEntry = this.pickedFiles.get(input.afterFileId)
          if (!afterEntry) {
            throw new Error('Comparison target file handle expired. Choose the file again.')
          }
          afterBuf = await readBoundedLocalFile(afterEntry.path, ssisDiffLimits.maxBlobBytes)
          fileNameHint = afterEntry.fileName
          afterLabel ??= afterEntry.fileName
        } else if (target && (input.relativePath || input.packageId)) {
          const resolved = await this.resolveWorkspaceRelativePath(target, input)
          relPath = resolved.relPath
          afterWorkspacePath = resolved.absPath
          effectiveProjectKey = resolved.projectKey
          effectiveProjectId = resolved.projectId
          effectiveProjectDir = resolved.projectDir
          afterLabel ??= resolved.relPath
        } else {
          throw new Error('Choose a target workspace package or a second local file to compare against.')
        }
      }

      const fileKind = resolveFileKind(input.fileKind, relPath, fileNameHint)

      // Symmetric inline fast path ONLY when total inline payload (`before + after`) <= 1.5 MiB!
      const totalBufBytes = (beforeBuf?.length ?? 0) + (afterBuf?.length ?? 0)
      const useInline = totalBufBytes <= ssisDiffLimits.maxInlineTotalBytes

      let beforeSide: BackendSsisDiffSide
      if (beforeBuf === null) {
        beforeSide = { kind: 'absent' }
      } else if (useInline) {
        beforeSide = { kind: 'inline', inlineBase64: beforeBuf.toString('base64') }
      } else {
        const stageId = await this.stageBlobInBackend(sessionId, beforeBuf)
        stagedIds.push(stageId)
        beforeSide = { kind: 'staged', stageId }
      }

      let afterSide: BackendSsisDiffSide
      if (afterWorkspacePath !== undefined) {
        // Check if file still exists in working tree; deleted files become 'absent'
        const exists = await fsStat(afterWorkspacePath).then(s => s.isFile(), () => false)
        afterSide = exists ? { kind: 'workspacePath', path: afterWorkspacePath } : { kind: 'absent' }
      } else if (afterBuf === null) {
        afterSide = { kind: 'absent' }
      } else if (useInline) {
        afterSide = { kind: 'inline', inlineBase64: afterBuf.toString('base64') }
      } else {
        const stageId = await this.stageBlobInBackend(sessionId, afterBuf)
        stagedIds.push(stageId)
        afterSide = { kind: 'staged', stageId }
      }

      const result = await this.deps.session.invokeBackend('ssisStudio.diff.semantic', {
        fileKind,
        before: beforeSide,
        after: afterSide,
        solutionSessionId: sessionId,
        ...(target?.canonicalRoot ? { rootPath: target.canonicalRoot } : {}),
        ...(effectiveProjectDir ? { projectDirectory: effectiveProjectDir } : {}),
        ...(effectiveProjectKey ? { projectKey: effectiveProjectKey } : {}),
        ...(relPath ? { relativePath: relPath } : {})
      })

      // Consumed by backend on success; clear tracking so finally doesn't issue redundant aborts.
      stagedIds.length = 0

      return {
        ...result,
        ...(relPath ? { relativePath: relPath } : {}),
        ...(beforeLabel ? { beforeLabel } : {}),
        ...(afterLabel ? { afterLabel } : {}),
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {})
      }
    } finally {
      if (beforeBuf) beforeBuf.fill(0)
      if (afterBuf) afterBuf.fill(0)
      for (const stageId of stagedIds) {
        await this.deps.session.invokeBackend('ssisStudio.diff.stageAbort', {
          solutionSessionId: sessionId,
          stageId
        }).catch(() => {})
      }
    }
  }
}

export interface SsisStudioDiffIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly diff: SsisDiffService
}

export function registerSsisStudioDiffIpc(deps: SsisStudioDiffIpcDeps): void {
  const { ipcMain, trusted, diff } = deps

  const register = <T>(channel: string, action: (arg: unknown) => Promise<T> | T, fallback: string): void => {
    ipcMain.handle(channel, async (event, arg): Promise<ApiResult<T>> => {
      if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
      try {
        return { ok: true, value: await action(arg) }
      } catch (error) {
        return asFailure(error, fallback)
      }
    })
  }

  register('varia:ssis-studio-diff-context', async arg => {
    const input = ssisDiffContextInputSchema.parse(arg ?? {})
    return diff.getContext(input.projectId, input.baseRef, input.solutionId)
  }, 'Could not inspect Git diff status for this SSIS workspace.')

  register('varia:ssis-studio-diff-list-branch-files', async arg => {
    const input = ssisDiffListBranchFilesSchema.parse(arg)
    return diff.listBranchFiles(input.projectId, input.baseRef, input.headRef, input.useMergeBase ?? true, input.solutionId)
  }, 'Could not list changed SSIS files between Git branches.')

  register('varia:ssis-studio-diff-load-pr', async arg => {
    const input = ssisDiffLoadPrSchema.parse(arg)
    return diff.loadPullRequest(input.projectId, input.prInput, input.baseRefOverride, input.solutionId)
  }, 'Could not load Pull Request diff.')

  register('varia:ssis-studio-diff-pick-file', async () => {
    return diff.pickLocalFile()
  }, 'Could not open local SSIS file for diffing.')

  register('varia:ssis-studio-diff-compare', async arg => {
    const input = ssisDiffCompareInputSchema.parse(arg)
    return diff.compare(input)
  }, 'Could not compute semantic SSIS diff.')
}
