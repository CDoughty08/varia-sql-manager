import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { basename, extname, relative } from 'node:path'
import { dialog, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { SsisWorkspaceSnapshot } from '../../shared/ssis-studio/contracts.ts'
import { methodAllows } from '../../shared/ipc/methods'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import type { ProviderId } from '../../shared/providers'
import {
  ssisBuildIspacSchema,
  ssisDeployProjectSchema,
  ssisDiffDeploySchema,
  ssisImportProjectSchema,
  ssisListCatalogSchema,
  type SsisBuildIspacInput,
  type SsisBuildIspacView,
  type SsisDeployProjectInput,
  type SsisDeployProjectView,
  type SsisDiffDeployInput,
  type SsisDiffDeployView,
  type SsisImportProjectInput,
  type SsisImportProjectView,
  type SsisListCatalogInput,
  type SsisPickedIspacFile
} from '../../shared/ssis-studio/deploy.ts'
import { displayLocationOf, SsisPathViolationError } from '../ssis-workspace-registry'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import type { SsisStudioSessionService } from './session'

const MAX_ISPAC_PICK_BYTES = 256 * 1024 * 1024
const MAX_TRACKED_HANDLES = 128

interface RegisteredBuiltArtifact {
  readonly artifactId: string
  readonly projectId: string
  readonly canonicalRoot: string
  readonly ispacPath: string
  readonly configuration: string
  readonly protectionLevel: string
  readonly passwordDigest: string | null
  readonly tierBScripts: SsisBuildIspacView['tierBScripts']
  readonly warnings: readonly string[]
}

function digestBuildPassword(password: string | undefined): string | null {
  if (!password) return null
  return createHash('sha256').update(password, 'utf8').digest('hex')
}

interface RegisteredIspacFile {
  readonly fileId: string
  readonly canonicalPath: string
  readonly displayName: string
  readonly sizeBytes: number
}

export interface SsisStudioDeployIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly getWindow: () => BrowserWindow | null
  readonly session: SsisStudioSessionService
  readonly trust?: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly providerOfConnection?: (connectionId: string) => ProviderId | undefined
}

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

function makeCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function relativeDisplay(root: string, target: string): string {
  const rel = relative(root, target).replace(/\\/g, '/')
  return rel && !rel.startsWith('..') ? rel : basename(target)
}

/**
 * Main-process coordinator for PR 5A:
 * - Translates opaque renderer `projectId`, `artifactId`, `ispacFileId`, and `locationId` handles into
 *   canonical paths (renderer never sends or receives raw filesystem paths).
 * - Enforces Workspace Trust in Main BEFORE calling `Varia.Backend` for build/export/deploy.
 * - Enforces `Providers.cs` / `methodAllows` SQL-Server-only parity for every `connectionId`.
 * - Wires every long-running RPC through `session.invokeBackend(..., requestId)` so `varia:ssis-studio-cancel`
 *   cancels active builds, diffs, deployments, and imports cleanly.
 */
export class SsisDeployCoordinator {
  private readonly artifacts = new Map<string, RegisteredBuiltArtifact>()
  private readonly pickedFiles = new Map<string, RegisteredIspacFile>()

  constructor(
    private readonly deps: Pick<SsisStudioDeployIpcDeps, 'session' | 'trust' | 'providerOfConnection'>
  ) {}

  clear(): void {
    this.artifacts.clear()
    this.pickedFiles.clear()
  }

  async registerPickedIspacFile(rawPath: string): Promise<SsisPickedIspacFile> {
    if (!rawPath || rawPath.startsWith('\\\\') || rawPath.startsWith('//') || rawPath.includes('\0')) {
      throw new SsisPathViolationError('Selected .ispac path is not a valid local file.')
    }
    if (extname(rawPath).toLowerCase() !== '.ispac') {
      throw new SsisPathViolationError('Selected file must have a .ispac extension.')
    }
    const canonicalPath = await realpath(rawPath)
    if (canonicalPath.startsWith('\\\\') || canonicalPath.startsWith('//')) {
      throw new SsisPathViolationError('Network/UNC .ispac paths are prohibited.')
    }
    const info = await stat(canonicalPath)
    if (!info.isFile()) {
      throw new SsisPathViolationError('Selected .ispac path is not a regular file.')
    }
    if (info.size > MAX_ISPAC_PICK_BYTES) {
      throw makeCodedError('SSIS_ARCHIVE_TOO_LARGE', 'Selected .ispac archive exceeds the 256 MiB maximum limit.')
    }

    const fileId = randomUUID()
    const record: RegisteredIspacFile = {
      fileId,
      canonicalPath,
      displayName: basename(canonicalPath),
      sizeBytes: info.size
    }
    this.rememberEntry(this.pickedFiles, fileId, record)
    return {
      fileId: record.fileId,
      displayName: record.displayName,
      sizeBytes: record.sizeBytes
    }
  }

  async buildIspac(input: SsisBuildIspacInput): Promise<SsisBuildIspacView> {
    const project = this.deps.session.resolveConnectionProject(input.projectId)
    if (project.isStandalone) {
      throw makeCodedError('INVALID_PARAMS', 'Building an .ispac requires an open .dtproj project.')
    }

    const isTrusted = this.deps.trust ? await this.deps.trust.isTrusted(project.canonicalRoot) : false
    if (!isTrusted) {
      throw makeCodedError(
        'SSIS_UNTRUSTED_WORKSPACE',
        'Building an .ispac or Package Deployment bundle is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.'
      )
    }

    const res = await this.deps.session.invokeBackend('ssisStudio.buildIspac', {
      rootPath: project.canonicalRoot,
      projectPath: project.canonicalPath,
      trusted: true,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.configuration ? { configuration: input.configuration } : {}),
      ...(input.protectionLevel ? { protectionLevel: input.protectionLevel } : {}),
      ...(input.password !== undefined ? { password: input.password } : {}),
      ...(input.msdbFolderPath ? { msdbFolderPath: input.msdbFolderPath } : {}),
      ...(input.cleanGitStripDesignTime !== undefined ? { cleanGitStripDesignTime: input.cleanGitStripDesignTime } : {}),
      solutionSessionId: project.solutionSessionId,
      projectKey: project.projectKey
    }, input.requestId)

    const effectiveConfiguration = input.configuration?.trim() || 'Development'
    let artifactId: string | undefined
    if (res.ispacPath) {
      artifactId = randomUUID()
      this.rememberEntry(this.artifacts, artifactId, {
        artifactId,
        projectId: input.projectId,
        canonicalRoot: project.canonicalRoot,
        ispacPath: res.ispacPath,
        configuration: effectiveConfiguration,
        protectionLevel: res.protectionLevel,
        passwordDigest: digestBuildPassword(input.password),
        tierBScripts: res.tierBScripts,
        warnings: res.warnings
      })
    }

    return {
      mode: res.mode,
      projectId: input.projectId,
      projectName: res.projectName,
      ...(artifactId ? { artifactId } : {}),
      displayOutput: res.ispacPath
        ? relativeDisplay(project.canonicalRoot, res.ispacPath)
        : relativeDisplay(project.canonicalRoot, res.exportDirectory ?? res.stagedBinDirectory),
      ...(res.dtsConfigPath ? { displayDtsConfig: relativeDisplay(project.canonicalRoot, res.dtsConfigPath) } : {}),
      ...(res.msdbManifestPath ? { displayMsdbManifest: relativeDisplay(project.canonicalRoot, res.msdbManifestPath) } : {}),
      sizeBytes: res.sizeBytes,
      ...(res.sha256Hex ? { sha256Hex: res.sha256Hex } : {}),
      protectionLevel: res.protectionLevel,
      targetServerVersion: res.targetServerVersion,
      packageNames: res.packageNames,
      connectionManagerNames: res.connectionManagerNames,
      projectParameterCount: res.projectParameterCount,
      injectedScriptCount: res.injectedScriptCount,
      tierBScripts: res.tierBScripts,
      hasProxyPathParameter: res.hasProxyPathParameter,
      warnings: res.warnings
    }
  }

  async listCatalog(input: SsisListCatalogInput): Promise<SsisDiffDeployView> {
    this.assertSqlServerConnection('ssisStudio.diffDeploy', input.connectionId)
    const res = await this.deps.session.invokeBackend('ssisStudio.diffDeploy', {
      connectionId: input.connectionId,
      listCatalogOnly: true,
      includeCatalogList: true
    }, input.requestId)
    return res
  }

  async diffDeploy(input: SsisDiffDeployInput): Promise<SsisDiffDeployView> {
    this.assertSqlServerConnection('ssisStudio.diffDeploy', input.connectionId)
    const project = this.deps.session.resolveConnectionProject(input.projectId)
    if (project.isStandalone) {
      throw makeCodedError('INVALID_PARAMS', 'Pre-Deploy Diff requires an open .dtproj project.')
    }

    let ispacPath: string | undefined
    if (input.artifactId) {
      const artifact = this.artifacts.get(input.artifactId)
      if (artifact && artifact.projectId === input.projectId) {
        ispacPath = artifact.ispacPath
      }
    }

    return this.deps.session.invokeBackend('ssisStudio.diffDeploy', {
      connectionId: input.connectionId,
      listCatalogOnly: false,
      includeCatalogList: true,
      rootPath: project.canonicalRoot,
      projectPath: project.canonicalPath,
      ...(ispacPath ? { ispacPath } : {}),
      ...(input.configuration ? { configuration: input.configuration } : {}),
      folderName: input.folderName,
      projectName: input.projectName,
      solutionSessionId: project.solutionSessionId,
      projectKey: project.projectKey
    }, input.requestId)
  }

  async deployProject(input: SsisDeployProjectInput): Promise<SsisDeployProjectView> {
    this.assertSqlServerConnection('ssisStudio.deployProject', input.connectionId)
    const project = this.deps.session.resolveConnectionProject(input.projectId)
    if (project.isStandalone) {
      throw makeCodedError('INVALID_PARAMS', 'SSISDB deployment requires an open .dtproj project.')
    }

    // 1. Main-process Workspace Trust Gate (hard refusal in Restricted Mode).
    const isTrusted = this.deps.trust ? await this.deps.trust.isTrusted(project.canonicalRoot) : false
    if (!isTrusted) {
      return {
        ok: false,
        folderName: input.folderName,
        projectName: input.projectName,
        folderCreated: false,
        ispacSizeBytes: 0,
        elapsedMs: 0,
        errorCode: 'SSIS_UNTRUSTED_WORKSPACE',
        errorMessage: 'Deploying to SSISDB is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.'
      }
    }

    // 2. Reuse matching built .ispac artifact (same project, configuration, protection level, password digest, and file present on disk)
    // or build a fresh .ispac into bin/ before streaming to SSISDB.
    const requestedConfiguration = input.configuration?.trim() || 'Development'
    const requestedPasswordDigest = digestBuildPassword(input.password)
    const candidate = input.artifactId ? this.artifacts.get(input.artifactId) : undefined
    const artifactMatches = !!candidate
      && candidate.projectId === input.projectId
      && candidate.configuration === requestedConfiguration
      && (!input.protectionLevel || candidate.protectionLevel === input.protectionLevel)
      && candidate.passwordDigest === requestedPasswordDigest
      && existsSync(candidate.ispacPath)

    let artifact = artifactMatches ? candidate : undefined
    let tierBScripts: SsisBuildIspacView['tierBScripts'] | undefined = artifact?.tierBScripts
    let buildWarnings: readonly string[] | undefined = artifact?.warnings
    if (!artifact) {
      const built = await this.buildIspac({
        projectId: input.projectId,
        mode: 'ispac',
        ...(input.configuration ? { configuration: input.configuration } : {}),
        ...(input.protectionLevel ? { protectionLevel: input.protectionLevel } : {}),
        ...(input.password !== undefined ? { password: input.password } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {})
      })
      if (!built.artifactId) {
        throw new Error('Build completed without producing an .ispac archive.')
      }
      artifact = this.artifacts.get(built.artifactId)
      tierBScripts = built.tierBScripts
      buildWarnings = built.warnings
    }

    if (!artifact) {
      throw new Error('Built .ispac artifact is no longer available. Build again before deploying.')
    }

    // 3. Dedicated streaming RPC ssisStudio.deployProject (NEVER ssis.execute!).
    const deployed = await this.deps.session.invokeBackend('ssisStudio.deployProject', {
      connectionId: input.connectionId,
      rootPath: project.canonicalRoot,
      ispacPath: artifact.ispacPath,
      folderName: input.folderName,
      projectName: input.projectName,
      trusted: true,
      ...(input.createFolderIfMissing ? { createFolderIfMissing: true } : {})
    }, input.requestId)

    return {
      ...deployed,
      ...(tierBScripts ? { tierBScripts } : {}),
      ...(buildWarnings ? { warnings: buildWarnings } : {})
    }
  }

  async importProject(input: SsisImportProjectInput): Promise<SsisImportProjectView> {
    const destinationRoot = this.deps.session.resolvePickedFolder(input.locationId)
    if (!destinationRoot) {
      throw new SsisPathViolationError('Selected destination folder is no longer registered. Choose a folder again.')
    }

    let ispacPath: string | undefined
    if (input.source === 'ssisdb') {
      if (!input.connectionId) {
        throw makeCodedError('INVALID_PARAMS', 'A SQL Server connection is required for SSISDB import.')
      }
      this.assertSqlServerConnection('ssisStudio.importProject', input.connectionId)
    } else {
      const picked = input.ispacFileId ? this.pickedFiles.get(input.ispacFileId) : undefined
      if (!picked) {
        throw new SsisPathViolationError('Selected .ispac file is no longer registered. Choose a file again.')
      }
      ispacPath = picked.canonicalPath
    }

    const res = await this.deps.session.invokeBackend('ssisStudio.importProject', {
      source: input.source,
      destinationRoot,
      ...(input.connectionId ? { connectionId: input.connectionId } : {}),
      ...(input.folderName ? { folderName: input.folderName } : {}),
      ...(input.projectName ? { projectName: input.projectName } : {}),
      ...(ispacPath ? { ispacPath } : {}),
      ...(input.projectNameOverride ? { projectNameOverride: input.projectNameOverride } : {}),
      ...(input.password !== undefined ? { password: input.password } : {}),
      cleanGitMode: input.cleanGitMode ?? true,
      extractScripts: input.extractScripts ?? true,
      createSolution: input.createSolution ?? true
    }, input.requestId)

    let workspace: SsisWorkspaceSnapshot | undefined
    if (res.ok && input.openAfterImport !== false) {
      const toOpen = res.solutionPath || res.projectFilePath
      if (toOpen) {
        workspace = await this.deps.session.openFromDialogPath(toOpen)
      }
    }

    return {
      ok: res.ok,
      projectName: res.projectName,
      displayDestination: displayLocationOf(res.destinationRoot),
      protectionLevel: res.protectionLevel,
      targetServerVersion: res.targetServerVersion,
      importedPackages: res.importedPackages,
      importedConnectionManagers: res.importedConnectionManagers,
      projectParameterCount: res.projectParameterCount,
      extractedScriptCount: res.extractedScriptCount,
      totalUncompressedBytes: res.totalUncompressedBytes,
      elapsedMs: res.elapsedMs,
      warnings: res.warnings,
      ...(workspace ? { workspace } : {})
    }
  }

  private assertSqlServerConnection(
    method: 'ssisStudio.diffDeploy' | 'ssisStudio.deployProject' | 'ssisStudio.importProject',
    connectionId: string
  ): void {
    const provider = this.deps.providerOfConnection?.(connectionId)
    if (!methodAllows(method, provider)) {
      throw makeCodedError('UNSUPPORTED_PROVIDER', 'SSISDB deployment and import are only supported on SQL Server connections.')
    }
  }

  private rememberEntry<T>(map: Map<string, T>, key: string, value: T): void {
    map.set(key, value)
    if (map.size > MAX_TRACKED_HANDLES) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
  }
}

/** Registers PR 5A Build, Pre-Deploy Diff, Deploy, and Import IPC channels (`varia:ssis-studio-*`). */
export function registerSsisStudioDeployIpc(deps: SsisStudioDeployIpcDeps): SsisDeployCoordinator {
  const { ipcMain, trusted, getWindow } = deps
  const coordinator = new SsisDeployCoordinator(deps)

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

  register('varia:ssis-studio-build-ispac', async arg => {
    const input = ssisBuildIspacSchema.parse(arg)
    return coordinator.buildIspac(input)
  }, 'Could not build SSIS .ispac archive.')

  register('varia:ssis-studio-list-catalog', async arg => {
    const input = ssisListCatalogSchema.parse(arg)
    return coordinator.listCatalog(input)
  }, 'Could not list SSISDB catalog folders and projects.')

  register('varia:ssis-studio-diff-deploy', async arg => {
    const input = ssisDiffDeploySchema.parse(arg)
    return coordinator.diffDeploy(input)
  }, 'Could not compute Pre-Deploy Diff against SSISDB.')

  register('varia:ssis-studio-deploy-project', async arg => {
    const input = ssisDeployProjectSchema.parse(arg)
    return coordinator.deployProject(input)
  }, 'Could not deploy SSIS project to SSISDB.')

  register('varia:ssis-studio-pick-ispac-file', async () => {
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: 'Select SSIS .ispac Archive to Import',
      properties: ['openFile'],
      filters: [{ name: 'SSIS Project Deployment Archives', extensions: ['ispac'] }]
    }
    const picked = win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (picked.canceled || picked.filePaths.length === 0) return null
    return coordinator.registerPickedIspacFile(picked.filePaths[0])
  }, 'Could not select .ispac archive.')

  register('varia:ssis-studio-import-project', async arg => {
    const input = ssisImportProjectSchema.parse(arg)
    return coordinator.importProject(input)
  }, 'Could not import SSIS project.')

  return coordinator
}
