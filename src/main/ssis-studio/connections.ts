import { basename } from 'node:path'
import type { ConnectionLibrary, ConnectionProfile } from '../../shared/connections'
import type { ConnectionOptions } from '../../shared/contracts'
import { methodAllows } from '../../shared/ipc/methods'
import type { ProviderId } from '../../shared/providers'
import type { SsisHostMethods, SsisHostTargetBand } from '../../shared/ssis-host/methods'
import {
  classifySsisConnectionKind,
  isSqlServerConnectionManager,
  normalizeSsisServerName,
  parseSsisConnectionFields,
  sanitizeSsisConnectionString,
  type BackendSsisConnectionDetailDto,
  type SsisConnectionManagerView,
  type SsisDeleteConnectionManagerInput,
  type SsisMoveConnectionScopeInput,
  type SsisOpenInSqlWorkbenchInput,
  type SsisSaveConnectionManagerInput,
  type SsisSqlWorkbenchBridgePlan,
  type SsisStudioConnectionMainMethods,
  type SsisTestConnectionInput,
  type SsisTestConnectionResult
} from '../../shared/ssis-studio/connections.ts'
import type { SsisPackageNode, SsisTargetServerVersion } from '../../shared/ssis-studio/contracts.ts'
import {
  ssisDeleteConnectionSchema,
  ssisListConnectionsSchema,
  ssisMoveConnectionScopeSchema,
  ssisOpenInSqlWorkbenchSchema,
  ssisSaveConnectionSchema,
  ssisTestConnectionSchema
} from '../../shared/ssis-studio/connection-schemas.ts'
import { BackendError } from '../backend/errors'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import type { SsisBackendClient, SsisStudioSessionService } from './session'

export interface SsisResolvedConnectionProject {
  readonly solutionSessionId: string
  readonly projectId: string
  readonly projectName: string
  readonly projectKey: string
  readonly canonicalRoot: string
  readonly canonicalPath: string
  readonly isStandalone: boolean
  readonly targetServerVersion?: SsisTargetServerVersion
  readonly packages: readonly SsisPackageNode[]
}

export interface SsisHostConnectionTestClient {
  readonly supported: boolean
  testConnection(
    params: SsisHostMethods['ssisHost.connection.test']['params']
  ): Promise<SsisHostMethods['ssisHost.connection.test']['result']>
}

export interface SsisSqlProfileStore {
  load(): Promise<{ readonly library: ConnectionLibrary; readonly warning?: string; readonly trusted: boolean }>
}

export interface SsisSavedPasswordLookup {
  load(): Promise<{ readonly ids: readonly string[]; readonly warning?: string }>
}

export interface SsisConnectionsServiceDeps {
  readonly session: Pick<SsisStudioSessionService, 'resolveConnectionProject' | 'refreshProjectSummary'> & {
    readonly requestTrackedBackend?: SsisStudioSessionService['requestTrackedBackend']
    readonly clearStagedSecret?: SsisStudioSessionService['clearStagedSecret']
    readonly rekeyStagedSecret?: SsisStudioSessionService['rekeyStagedSecret']
  }
  readonly backend: SsisBackendClient
  readonly trust: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly host?: SsisHostConnectionTestClient
  readonly sqlConnections?: SsisSqlProfileStore
  readonly savedPasswords?: SsisSavedPasswordLookup
  readonly providerOfConnection?: (connectionId: string) => ProviderId | undefined
}

interface CachedConnectionEntry {
  readonly view: SsisConnectionManagerView
  readonly packageRelativePath?: string
}

function targetBandFor(version: SsisTargetServerVersion | undefined): SsisHostTargetBand | undefined {
  if (version === 'SQLServer2019') return '15.0'
  if (version === 'SQLServer2022') return '16.0'
  if (version === 'SQLServer2025') return '17.0'
  return undefined
}

function quoteIfNeeded(value: string): string {
  return /[;="']/.test(value) || /^\s|\s$/.test(value)
    ? `"${value.replaceAll('"', '""')}"`
    : value
}

function mergePasswordForSensitiveHostFrame(sanitizedConnectionString: string, password: string | undefined): string {
  const clean = sanitizeSsisConnectionString(sanitizedConnectionString).sanitized
  if (!password) return clean
  const quoted = quoteIfNeeded(password)
  if (!clean.trim()) return `Password=${quoted};`
  const prefix = clean.trimEnd()
  return prefix.endsWith(';') ? `${prefix}Password=${quoted};` : `${prefix};Password=${quoted};`
}

function buildConnectionId(scope: 'project' | 'package', dto: BackendSsisConnectionDetailDto, packageId?: string): string {
  const key = dto.dtsId || dto.relativePath || dto.name
  return scope === 'package' ? `pkg:${packageId ?? dto.packageRelativePath ?? ''}:${key}` : `proj:${key}`
}

/**
 * Main-process service for SSIS Connection Managers Studio & SQL Workbench bridges (PR 2C).
 * - Enforces Workspace Trust on Test Connection in main before any backend/host call.
 * - Routes SQL Server connection tests cross-platform to Varia.Backend (`Microsoft.Data.SqlClient`),
 *   enforcing `Providers.cs` SQL-Server-only parity if `connectionId` is referenced.
 * - Delegates non-SQL providers (OLE DB / Flat File / Excel / HTTP / SMTP / File / custom) on Windows
 *   to `Varia.SsisHost` (`ssisHost.connection.test` sensitive frame), returning a clean unsupported-platform
 *   diagnostic on Linux/macOS.
 * - Matches saved SQL Workbench profiles in `mssql-connections.json` and reports `hasSavedPassword` without
 *   ever returning raw decrypted passwords to the renderer.
 */
export class SsisConnectionsService {
  /** Cache of non-secret connection manager metadata keyed by projectId -> connectionManagerId. */
  private readonly cache = new Map<string, Map<string, CachedConnectionEntry>>()
  /**
   * Transient zeroable UTF-8 password buffers mirrored only when the user stages a `connectionPassword`
   * write-only secret, strictly so Windows `Varia.SsisHost` can test non-SQL providers via its sensitive frame.
   * Zeroed immediately on clear, delete, unload, close, reset, or dispose.
   */
  private readonly sessionSecretBuffers = new Map<string, Buffer>()

  constructor(private readonly deps: SsisConnectionsServiceDeps) {}

  rememberSessionSecret(projectId: string, ownerId: string, value: string): void {
    const key = `${projectId}\0${ownerId}`
    this.scrubSecretKey(key)
    if (value.length > 0) {
      this.sessionSecretBuffers.set(key, Buffer.from(value, 'utf8'))
    }
  }

  scrubProjectSecrets(projectId: string): void {
    const prefix = `${projectId}\0`
    for (const key of [...this.sessionSecretBuffers.keys()]) {
      if (key.startsWith(prefix)) this.scrubSecretKey(key)
    }
    this.cache.delete(projectId)
  }

  scrubAllSecrets(): void {
    for (const buf of this.sessionSecretBuffers.values()) buf.fill(0)
    this.sessionSecretBuffers.clear()
    this.cache.clear()
  }

  /** Returns all currently staged connection password entries for main-process backend restart replay (never sent to renderer). */
  sessionSecretEntries(): Array<readonly [projectId: string, ownerId: string, value: string]> {
    const entries: Array<readonly [string, string, string]> = []
    for (const [key, buf] of this.sessionSecretBuffers.entries()) {
      if (buf.byteLength === 0) continue
      const sep = key.indexOf('\0')
      if (sep <= 0) continue
      entries.push([key.slice(0, sep), key.slice(sep + 1), buf.toString('utf8')])
    }
    return entries
  }

  private scrubSecretKey(key: string): void {
    const existing = this.sessionSecretBuffers.get(key)
    if (existing) {
      existing.fill(0)
      this.sessionSecretBuffers.delete(key)
    }
  }

  private readSessionSecret(projectId: string, ownerId: string | undefined): string | undefined {
    if (!ownerId) return undefined
    const buf = this.sessionSecretBuffers.get(`${projectId}\0${ownerId}`)
    return buf && buf.byteLength > 0 ? buf.toString('utf8') : undefined
  }

  private requestBackend<M extends keyof SsisStudioConnectionMainMethods>(
    method: M,
    params: SsisStudioConnectionMainMethods[M]['params'],
    requestId?: string
  ): Promise<SsisStudioConnectionMainMethods[M]['result']> {
    if (this.deps.session.requestTrackedBackend) {
      return this.deps.session.requestTrackedBackend(method, params, requestId)
    }
    return this.deps.backend.request(method, params)
  }

  async listConnections(projectId: string, requestId?: string): Promise<readonly SsisConnectionManagerView[]> {
    const ctx = this.deps.session.resolveConnectionProject(projectId)
    const response = await this.requestBackend('ssisStudio.listConnections', {
      solutionSessionId: ctx.solutionSessionId,
      rootPath: ctx.canonicalRoot,
      projectPath: ctx.canonicalPath,
      projectKey: ctx.projectKey,
      ...(ctx.isStandalone ? { isStandalone: true } : {})
    }, requestId)

    const projectCache = new Map<string, CachedConnectionEntry>()
    const views: SsisConnectionManagerView[] = []
    for (const dto of response.connections) {
      const entry = this.mapDto(ctx, dto)
      projectCache.set(entry.view.id, entry)
      views.push(entry.view)
    }
    this.cache.set(projectId, projectCache)
    return views
  }

  async saveConnection(input: SsisSaveConnectionManagerInput, confirmedPasswordRemoval?: string): Promise<SsisConnectionManagerView> {
    const ctx = this.deps.session.resolveConnectionProject(input.projectId)
    const pkgNode = input.scope === 'package'
      ? this.requirePackage(ctx, input.packageId)
      : undefined
    const existing = input.originalId ? this.cache.get(input.projectId)?.get(input.originalId) : undefined

    const sanitizedConnectionString = sanitizeSsisConnectionString(input.connectionString).sanitized
    const result = await this.requestBackend('ssisStudio.saveConnection', {
      ...(confirmedPasswordRemoval ? { confirmedPasswordRemoval } : {}),
      solutionSessionId: ctx.solutionSessionId,
      rootPath: ctx.canonicalRoot,
      projectPath: ctx.canonicalPath,
      projectKey: ctx.projectKey,
      ...(ctx.isStandalone ? { isStandalone: true } : {}),
      scope: input.scope,
      ...(pkgNode ? { packageRelativePath: pkgNode.relativePath } : {}),
      ...(existing?.view.dtsId ? { originalDtsId: existing.view.dtsId } : {}),
      ...(existing?.view.relativePath ? { originalRelativePath: existing.view.relativePath } : {}),
      name: input.name,
      creationName: input.creationName,
      ...(input.description !== undefined ? { description: input.description } : {}),
      delayValidation: input.delayValidation,
      retainSameConnection: input.retainSameConnection,
      connectionString: sanitizedConnectionString,
      ...(input.httpServerUserName !== undefined ? { httpServerUserName: input.httpServerUserName } : {}),
      ...(input.clearPassword ? { clearPassword: true } : {}),
      ...(input.secretSlotOwnerId ? { secretSlotOwnerId: input.secretSlotOwnerId } : {}),
      propertyExpressions: input.propertyExpressions,
      ...(input.baseSha256 ? { baseSha256: input.baseSha256 } : {})
    }, input.requestId)

    const mapped = this.mapDto(ctx, result.connection)
    if (input.clearPassword) {
      this.scrubSecretKey(`${input.projectId}\0${mapped.view.secretSlotOwnerId}`)
      this.deps.session.clearStagedSecret?.(ctx.projectId, 'connectionPassword', mapped.view.secretSlotOwnerId)
      if (input.secretSlotOwnerId) {
        this.scrubSecretKey(`${input.projectId}\0${input.secretSlotOwnerId}`)
        this.deps.session.clearStagedSecret?.(ctx.projectId, 'connectionPassword', input.secretSlotOwnerId)
      }
    } else if (input.secretSlotOwnerId && input.secretSlotOwnerId !== mapped.view.secretSlotOwnerId) {
      const staged = this.readSessionSecret(input.projectId, input.secretSlotOwnerId)
      if (staged) {
        this.rememberSessionSecret(input.projectId, mapped.view.secretSlotOwnerId, staged)
        this.scrubSecretKey(`${input.projectId}\0${input.secretSlotOwnerId}`)
      }
      this.deps.session.rekeyStagedSecret?.(ctx.projectId, 'connectionPassword', input.secretSlotOwnerId, mapped.view.secretSlotOwnerId)
    }

    const projectCache = this.cache.get(input.projectId) ?? new Map<string, CachedConnectionEntry>()
    if (input.originalId && input.originalId !== mapped.view.id) projectCache.delete(input.originalId)
    projectCache.set(mapped.view.id, mapped)
    this.cache.set(input.projectId, projectCache)

    if (!ctx.isStandalone) {
      await this.deps.session.refreshProjectSummary(input.projectId).catch(() => {})
    }
    return mapped.view
  }

  /** A project connection manager's own `.conmgr`, relative to its project folder. */
  connectionFile(projectId: string, connectionManagerId: string): string | undefined {
    return this.cache.get(projectId)?.get(connectionManagerId)?.view.relativePath
  }

  async deleteConnection(input: SsisDeleteConnectionManagerInput, confirmedPasswordRemoval?: string): Promise<{ readonly deleted: boolean }> {
    const ctx = this.deps.session.resolveConnectionProject(input.projectId)
    const entry = await this.resolveCachedEntry(input.projectId, input.connectionManagerId)
    const pkgNode = input.scope === 'package' ? this.requirePackage(ctx, input.packageId) : undefined

    const res = await this.requestBackend('ssisStudio.deleteConnection', {
      ...(confirmedPasswordRemoval ? { confirmedPasswordRemoval } : {}),
      solutionSessionId: ctx.solutionSessionId,
      rootPath: ctx.canonicalRoot,
      projectPath: ctx.canonicalPath,
      projectKey: ctx.projectKey,
      ...(ctx.isStandalone ? { isStandalone: true } : {}),
      scope: input.scope,
      ...(pkgNode ? { packageRelativePath: pkgNode.relativePath } : {}),
      ...(entry?.view.dtsId ? { dtsId: entry.view.dtsId } : {}),
      ...(entry?.view.relativePath ? { relativePath: entry.view.relativePath } : {})
    }, input.requestId)

    if (entry) {
      this.scrubSecretKey(`${input.projectId}\0${entry.view.secretSlotOwnerId}`)
      this.deps.session.clearStagedSecret?.(ctx.projectId, 'connectionPassword', entry.view.secretSlotOwnerId)
      this.cache.get(input.projectId)?.delete(input.connectionManagerId)
    }
    if (res.deleted && !ctx.isStandalone) {
      await this.deps.session.refreshProjectSummary(input.projectId).catch(() => {})
    }
    return res
  }

  async moveConnectionScope(input: SsisMoveConnectionScopeInput, confirmedPasswordRemoval?: string): Promise<SsisConnectionManagerView> {
    const ctx = this.deps.session.resolveConnectionProject(input.projectId)
    if (ctx.isStandalone) {
      throw new Error('Standalone packages cannot promote connection managers to project scope.')
    }
    const entry = await this.resolveCachedEntry(input.projectId, input.connectionManagerId)
    if (!entry) throw new Error('Connection manager could not be found.')
    const srcPkg = input.sourceScope === 'package' ? this.requirePackage(ctx, input.packageId) : undefined
    const dstPkg = input.targetScope === 'package' ? this.requirePackage(ctx, input.targetPackageId) : undefined

    const res = await this.requestBackend('ssisStudio.moveConnectionScope', {
      ...(confirmedPasswordRemoval ? { confirmedPasswordRemoval } : {}),
      solutionSessionId: ctx.solutionSessionId,
      rootPath: ctx.canonicalRoot,
      projectPath: ctx.canonicalPath,
      projectKey: ctx.projectKey,
      sourceScope: input.sourceScope,
      ...(srcPkg ? { sourcePackageRelativePath: srcPkg.relativePath } : {}),
      targetScope: input.targetScope,
      ...(dstPkg ? { targetPackageRelativePath: dstPkg.relativePath } : {}),
      ...(entry.view.dtsId ? { dtsId: entry.view.dtsId } : {}),
      ...(entry.view.relativePath ? { relativePath: entry.view.relativePath } : {})
    }, input.requestId)

    const mapped = this.mapDto(ctx, res.connection)
    const oldSecret = this.readSessionSecret(input.projectId, entry.view.secretSlotOwnerId)
    if (oldSecret) {
      this.rememberSessionSecret(input.projectId, mapped.view.secretSlotOwnerId, oldSecret)
      this.scrubSecretKey(`${input.projectId}\0${entry.view.secretSlotOwnerId}`)
    }
    this.deps.session.rekeyStagedSecret?.(ctx.projectId, 'connectionPassword', entry.view.secretSlotOwnerId, mapped.view.secretSlotOwnerId)
    const projectCache = this.cache.get(input.projectId) ?? new Map<string, CachedConnectionEntry>()
    projectCache.delete(input.connectionManagerId)
    projectCache.set(mapped.view.id, mapped)
    this.cache.set(input.projectId, projectCache)

    await this.deps.session.refreshProjectSummary(input.projectId).catch(() => {})
    return mapped.view
  }

  async testConnection(input: SsisTestConnectionInput): Promise<SsisTestConnectionResult> {
    const ctx = this.deps.session.resolveConnectionProject(input.projectId)

    // 1. Main-process Workspace Trust Gate: block Test Connection completely in Restricted (Untrusted) Mode.
    const trusted = await this.deps.trust.isTrusted(ctx.canonicalRoot)
    if (!trusted) {
      return {
        ok: false,
        status: 'untrusted',
        engine: 'none',
        elapsedMs: 0,
        code: 'SSIS_UNTRUSTED_WORKSPACE',
        message: 'Test Connection is blocked in Restricted (Untrusted) Mode. Trust this workspace folder to test connections.'
      }
    }

    // 2. Main-process Providers.cs SQL-Server-only parity check when connectionId is referenced.
    if (input.connectionId) {
      const provider = this.deps.providerOfConnection?.(input.connectionId)
      if (!methodAllows('ssisStudio.testConnection', provider)) {
        return {
          ok: false,
          status: 'failed',
          engine: 'none',
          elapsedMs: 0,
          code: 'UNSUPPORTED_PROVIDER',
          message: 'This method is not available for this kind of connection.'
        }
      }
    }

    const entry = input.connectionManagerId
      ? await this.resolveCachedEntry(input.projectId, input.connectionManagerId)
      : undefined
    const pkgNode = input.scope === 'package' && input.packageId
      ? this.requirePackage(ctx, input.packageId)
      : undefined

    const backendResult = await this.requestBackend('ssisStudio.testConnection', {
      solutionSessionId: ctx.solutionSessionId,
      rootPath: ctx.canonicalRoot,
      projectPath: ctx.canonicalPath,
      projectKey: ctx.projectKey,
      ...(ctx.isStandalone ? { isStandalone: true } : {}),
      trusted: true,
      scope: input.scope,
      ...(pkgNode ? { packageRelativePath: pkgNode.relativePath } : {}),
      ...(entry?.view.dtsId ? { dtsId: entry.view.dtsId } : {}),
      ...(entry?.view.relativePath ? { relativePath: entry.view.relativePath } : {}),
      ...(input.draft ? {
        draft: {
          creationName: input.draft.creationName,
          connectionString: sanitizeSsisConnectionString(input.draft.connectionString).sanitized,
          ...(input.draft.secretSlotOwnerId ? { secretSlotOwnerId: input.draft.secretSlotOwnerId } : {}),
          ...(input.draft.clearPassword ? { clearPassword: true } : {})
        }
      } : {}),
      ...(input.connectionId ? { connectionId: input.connectionId } : {}),
      ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {})
    }, input.requestId)

    if (backendResult.status !== 'requires_host') {
      return {
        ok: backendResult.ok,
        status: backendResult.status,
        engine: backendResult.engine,
        elapsedMs: backendResult.elapsedMs,
        message: backendResult.message,
        ...(backendResult.details ? { details: backendResult.details } : {}),
        ...(backendResult.code ? { code: backendResult.code } : {})
      }
    }

    // 3. Non-SQL providers (OLE DB / Flat File / Excel / HTTP / SMTP / File / custom):
    //    delegate to Windows Varia.SsisHost, or return a clean unsupported-platform diagnostic on Linux/macOS.
    if (!this.deps.host || !this.deps.host.supported) {
      return {
        ok: false,
        status: 'unsupported',
        engine: 'none',
        elapsedMs: backendResult.elapsedMs,
        code: 'UNSUPPORTED_PLATFORM',
        message: `Testing ${backendResult.hostCreationName ?? 'non-SQL'} connection managers requires the Windows Varia.SsisHost runtime.`,
        details: 'On Linux and macOS, SQL Server OLE DB and ADO.NET connections test cross-platform via Microsoft.Data.SqlClient; non-SQL providers require Windows.'
      }
    }

    const sanitizedForHost = backendResult.hostSanitizedConnectionString ?? ''
    const secretOwner = input.draft?.clearPassword
      ? undefined
      : (backendResult.hostSecretSlotOwnerId ?? input.draft?.secretSlotOwnerId ?? entry?.view.secretSlotOwnerId)
    const sessionSecret = this.readSessionSecret(input.projectId, secretOwner)
    if (backendResult.hostRequiresSessionPassword && !sessionSecret) {
      return {
        ok: false,
        status: 'failed',
        engine: 'ssishost',
        elapsedMs: backendResult.elapsedMs,
        code: 'SESSION_PASSWORD_REQUIRED',
        message: 'Password is stored encrypted on disk and cannot be forwarded over backend stdout.',
        details: 'Open Edit on this connection manager and re-enter the password for this session to test it via Varia.SsisHost.'
      }
    }
    const connStrForSensitiveHost = mergePasswordForSensitiveHostFrame(sanitizedForHost, sessionSecret)
    const targetBand = targetBandFor(ctx.targetServerVersion)

    try {
      const hostResult = await this.deps.host.testConnection({
        creationName: backendResult.hostCreationName ?? input.draft?.creationName ?? 'OLEDB',
        connectionString: connStrForSensitiveHost,
        ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {}),
        ...(targetBand ? { targetBand } : {}),
        workspaceRoot: ctx.canonicalRoot
      })
      return {
        ok: hostResult.ok,
        status: hostResult.status,
        engine: 'ssishost',
        elapsedMs: hostResult.elapsedMs,
        message: hostResult.message,
        ...(hostResult.details ? { details: hostResult.details } : {}),
        ...(hostResult.code ? { code: hostResult.code } : {})
      }
    } catch (error) {
      return {
        ok: false,
        status: 'failed',
        engine: 'ssishost',
        elapsedMs: backendResult.elapsedMs,
        code: 'HOST_UNAVAILABLE',
        message: error instanceof Error ? error.message : 'Varia.SsisHost failed to test the connection.'
      }
    }
  }

  /**
   * Matches an SSIS SQL Server connection manager against saved SQL Workbench profiles in main
   * WITHOUT ever returning raw decrypted passwords to the renderer.
   */
  async openInSqlWorkbench(input: SsisOpenInSqlWorkbenchInput): Promise<SsisSqlWorkbenchBridgePlan> {
    const entry = await this.resolveCachedEntry(input.projectId, input.connectionManagerId)
    if (!entry) throw new Error('Connection manager could not be found.')
    const view = entry.view
    if (!view.isSqlServerTarget) {
      throw new Error(`"${view.name}" (${view.creationName}) is not a SQL Server connection manager.`)
    }

    const server = (view.parsedFields.server ?? '').trim()
    if (!server) {
      throw new Error(`"${view.name}" does not specify a SQL Server host name.`)
    }

    const database = (view.parsedFields.database ?? '').trim()
    const user = view.parsedFields.userId?.trim() || undefined
    const integrated = view.parsedFields.integratedSecurity === true || !user
    const authentication: ConnectionOptions['authentication'] = integrated ? 'windows' : 'sql'
    const encrypt = view.parsedFields.encrypt ?? true
    const trustServerCertificate = view.parsedFields.trustServerCertificate ?? false

    // Match saved SQL Workbench profiles solely inside Main (never exposing passwords).
    let matchedProfile: ConnectionProfile | undefined
    let hasSavedPassword = false
    if (this.deps.sqlConnections) {
      try {
        const { library } = await this.deps.sqlConnections.load()
        matchedProfile = findMatchingSqlProfile(library.profiles, server, authentication, user)
        if (matchedProfile && this.deps.savedPasswords) {
          const { ids } = await this.deps.savedPasswords.load()
          hasSavedPassword = ids.includes(matchedProfile.id)
        }
      } catch {
        matchedProfile = undefined
        hasSavedPassword = false
      }
    }

    const encryptMode: NonNullable<ConnectionOptions['encrypt']> = encrypt === 'strict' ? 'strict' : encrypt ? 'mandatory' : 'optional'

    const options: Omit<ConnectionOptions, 'password'> = matchedProfile
      ? {
          ...matchedProfile.options,
          provider: 'sqlserver',
          database: database || matchedProfile.options.database
        }
      : {
          provider: 'sqlserver',
          server,
          database,
          authentication,
          ...(user && authentication === 'sql' ? { username: user } : {}),
          encrypt: encryptMode,
          trustServerCertificate,
          ...(view.name ? { displayName: view.name } : {})
        }

    return {
      connectionName: view.name,
      server: options.server,
      database: options.database,
      authentication: options.authentication,
      ...(options.username ? { user: options.username } : {}),
      encrypt: options.encrypt !== 'optional',
      trustServerCertificate: !!options.trustServerCertificate,
      ...(matchedProfile ? { matchedProfileId: matchedProfile.id, matchedProfileName: matchedProfile.options.displayName || matchedProfile.options.server } : {}),
      hasSavedPassword,
      options,
      ...(input.initialSql !== undefined ? { initialSql: input.initialSql } : {})
    }
  }

  private async resolveCachedEntry(projectId: string, connectionManagerId: string): Promise<CachedConnectionEntry | undefined> {
    let entry = this.cache.get(projectId)?.get(connectionManagerId)
    if (!entry) {
      await this.listConnections(projectId)
      entry = this.cache.get(projectId)?.get(connectionManagerId)
    }
    return entry
  }

  private requirePackage(ctx: SsisResolvedConnectionProject, packageId: string | undefined): SsisPackageNode {
    if (!packageId) throw new Error('Package id is required for package-scoped connection managers.')
    const found = ctx.packages.find(pkg => pkg.id === packageId)
    if (!found) throw new Error('Package handle is not registered in the active SSIS project.')
    return found
  }

  private mapDto(ctx: SsisResolvedConnectionProject, dto: BackendSsisConnectionDetailDto): CachedConnectionEntry {
    const pkgMatch = dto.scope === 'package' && dto.packageRelativePath
      ? ctx.packages.find(p => p.relativePath.replaceAll('\\', '/').toLowerCase() === dto.packageRelativePath!.replaceAll('\\', '/').toLowerCase())
      : undefined
    const sanitized = sanitizeSsisConnectionString(dto.sanitizedConnectionString).sanitized
    const kind = classifySsisConnectionKind(dto.creationName, sanitized)
    const parsedFields = {
      ...parseSsisConnectionFields(dto.creationName, sanitized),
      ...(kind === 'http' && dto.httpServerUserName != null ? { userId: dto.httpServerUserName } : {})
    }
    const isSqlServerTarget = isSqlServerConnectionManager(dto.creationName, sanitized)
    const id = buildConnectionId(dto.scope, dto, pkgMatch?.id)
    const packageName = pkgMatch?.name ?? (dto.packageRelativePath ? basename(dto.packageRelativePath) : undefined)

    const view: SsisConnectionManagerView = {
      id,
      projectId: ctx.projectId,
      projectName: ctx.projectName,
      scope: dto.scope,
      ...(pkgMatch ? { packageId: pkgMatch.id } : {}),
      ...(packageName ? { packageName } : {}),
      dtsId: dto.dtsId,
      name: dto.name,
      creationName: dto.creationName,
      kind,
      ...(dto.description ? { description: dto.description } : {}),
      delayValidation: dto.delayValidation,
      retainSameConnection: dto.retainSameConnection,
      sanitizedConnectionString: sanitized,
      hasPassword: dto.hasPassword,
      secretSlotOwnerId: dto.secretSlotOwnerId,
      parsedFields,
      propertyExpressions: dto.propertyExpressions,
      isSqlServerTarget,
      ...(dto.relativePath ? { relativePath: dto.relativePath } : {}),
      ...(dto.fileSha256 ? { fileSha256: dto.fileSha256 } : {})
    }
    return {
      view,
      ...(dto.packageRelativePath ? { packageRelativePath: dto.packageRelativePath } : {})
    }
  }
}

export function findMatchingSqlProfile(
  profiles: readonly ConnectionProfile[],
  server: string,
  authentication: ConnectionOptions['authentication'],
  user?: string
): ConnectionProfile | undefined {
  const normServer = normalizeSsisServerName(server)
  const normUser = user?.trim().toLowerCase()
  const serverMatches = profiles.filter(p => normalizeSsisServerName(p.options.server) === normServer)
  if (serverMatches.length === 0) return undefined

  // Prefer exact auth + user match, then same auth, then favorite/most recent on same server.
  if (normUser) {
    const exact = serverMatches.find(p => p.options.authentication === authentication && p.options.username?.trim().toLowerCase() === normUser)
    if (exact) return exact
  }
  const sameAuth = serverMatches.find(p => p.options.authentication === authentication)
  if (sameAuth) return sameAuth
  return serverMatches.find(p => p.favorite) ?? serverMatches[0]
}

export interface RegisterSsisConnectionsIpcDeps {
  readonly register: <T>(channel: string, action: (arg: unknown) => Promise<T> | T, fallback: string) => void
  readonly connections: SsisConnectionsService
  readonly confirmPasswordRemoval?: (names: string) => Promise<boolean>
}

/** Main alone supplies consent. The first refusal is before any writes. Retry once for the same names only. */
export async function withPasswordRemovalConfirmation<T>(
  ask: RegisterSsisConnectionsIpcDeps['confirmPasswordRemoval'],
  save: (confirmed?: string) => Promise<T>
): Promise<T> {
  try {
    return await save()
  } catch (error) {
    if (!(error instanceof BackendError) || error.code !== 'SSIS_PASSWORD_REMOVAL') throw error
    if (!ask || !await ask(error.message)) throw new BackendError('CANCELLED', 'Save canceled. No passwords were removed.')
    return save(error.message)
  }
}

/** Registers PR 2C connection manager & SQL Workbench bridge channels into the modular `varia:ssis-studio-*` IPC seam. */
export function registerSsisConnectionsIpc({ register, connections, confirmPasswordRemoval }: RegisterSsisConnectionsIpcDeps): void {
  register('varia:ssis-studio-list-connections', async arg => {
    const { projectId, requestId } = ssisListConnectionsSchema.parse(arg)
    return connections.listConnections(projectId, requestId)
  }, 'Could not list SSIS connection managers.')

  register('varia:ssis-studio-save-connection', async arg => {
    const input = ssisSaveConnectionSchema.parse(arg)
    return withPasswordRemovalConfirmation(confirmPasswordRemoval, names => connections.saveConnection(input, names))
  }, 'Could not save SSIS connection manager.')

  register('varia:ssis-studio-delete-connection', async arg => {
    const input = ssisDeleteConnectionSchema.parse(arg)
    return withPasswordRemovalConfirmation(confirmPasswordRemoval, names => connections.deleteConnection(input, names))
  }, 'Could not delete SSIS connection manager.')

  register('varia:ssis-studio-move-connection-scope', async arg => {
    const input = ssisMoveConnectionScopeSchema.parse(arg)
    return withPasswordRemovalConfirmation(confirmPasswordRemoval, names => connections.moveConnectionScope(input, names))
  }, 'Could not change SSIS connection manager scope.')

  register('varia:ssis-studio-test-connection', async arg => {
    const input = ssisTestConnectionSchema.parse(arg)
    return connections.testConnection(input)
  }, 'Could not test SSIS connection manager.')

  register('varia:ssis-studio-open-in-sql-workbench', async arg => {
    const input = ssisOpenInSqlWorkbenchSchema.parse(arg)
    return connections.openInSqlWorkbench(input)
  }, 'Could not prepare SQL Workbench connection handoff.')
}
