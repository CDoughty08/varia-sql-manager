// The Execute Package document (custom document kind 'ssisExecutePackage'): opens a package's parameters, connection
// managers, environment references, logging/Scale Out options and property overrides as a non-modal tab with a docked
// T-SQL ScriptDrawer. Executing runs catalog.create_execution, sets parameter/property overrides, calls
// catalog.start_execution, registers the new execution with the status bar watcher, and jumps into Operations' live run page.
import type { ErrorDetails, VariaApi } from '../../../shared/contracts'
import { displayText } from '../../../shared/explorer/refs.ts'
import type { ErrorCode } from '../../../shared/ipc/wire/protocol'
import type { ScriptDestination } from '../../../shared/scripting/catalog.ts'
import { catalogDatabase, ssisLimits } from '../../../shared/ssis/catalog.ts'
import { buildExecutePackageScript, isValidDumpEventCode, missingRequiredParameters, parameterOverrideKey } from '../../../shared/ssis/execute-script.ts'
import { preparePresetForSave, type SsisExecutePreset } from '../../../shared/ssis/presets.ts'
import type { SsisExecutePackage, SsisExecuteParameter, SsisPackageExecuteModel, SsisPropertyOverride } from '../../../shared/ssis/schema.ts'
import { onUnexpectedError } from '../core/errors'
import type { ToastInput } from '../core/notifications'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import { frameLimits } from '../kit/document-frame'
import { deliverScript, type DeliverScriptDeps } from '../scripting/deliver'
import type { LiveConnection } from '../services/connections'
import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'

export interface ExecutePackageTarget {
  readonly connectionId: string
  readonly folder: string
  readonly project: string
  readonly package: string
}

export interface ExecutePackagePrefill {
  readonly referenceId?: number | null
  readonly environmentFolder?: string
  readonly environment?: string
  readonly use32bit?: boolean
  readonly loggingLevel?: number
  readonly customizedLoggingLevel?: string
  readonly overrides?: Readonly<Record<string, string>>
}

export interface PropertyOverrideRow {
  readonly id: string
  readonly path: string
  readonly value: string
  readonly sensitive: boolean
}

export interface ExecutePackageDraft {
  readonly useEnvironment: boolean
  readonly referenceId: number | null
  readonly use32bit: boolean
  readonly runInScaleOut: boolean
  readonly useAnyWorker: boolean
  readonly retryCount: number
  readonly loggingLevel: number
  readonly customizedLoggingLevel: string
  readonly dumpOnError: boolean
  readonly dumpOnEvent: boolean
  readonly dumpEventCode: string
  /** Overridden parameter values keyed by `${objectType}:${name}`. */
  readonly overrides: Readonly<Record<string, string>>
  readonly propertyOverrides: readonly PropertyOverrideRow[]
  readonly openLiveMonitor: boolean
}

export interface SsisExecuteError {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly details?: ErrorDetails
}

export type ExecutePackageTab = 'parameters' | 'connections' | 'advanced'

export interface SsisExecutePackageState {
  readonly id: string
  readonly connectionId: string
  readonly server: string
  readonly serverLabel: string
  readonly folder: string
  readonly project: string
  readonly package: string
  readonly loading: boolean
  readonly model?: SsisPackageExecuteModel
  readonly error?: SsisExecuteError
  readonly gone: boolean
  readonly disconnected: boolean
  readonly loadedAt?: number
  readonly draft: ExecutePackageDraft
  readonly activeTab: ExecutePackageTab
  readonly executing: boolean
  readonly executeError?: SsisExecuteError
  readonly lastExecutionId?: number
  readonly scriptOpen: boolean
  readonly scriptSize: number
  readonly scriptNotice?: string
  readonly presets: readonly SsisExecutePreset[]
  readonly activePresetId?: string
  readonly presetNotice?: { readonly tone: 'info' | 'warning' | 'error'; readonly text: string }
  /** Environment name from a loaded preset that no longer matches any reference on this project (cleared on load). */
  readonly droppedPresetEnvironment?: string
  /** Parameter override keys (`${objectType}:${name.toLowerCase()}`) omitted/scrubbed on preset save that must be filled before Execute. */
  readonly pendingPresetSecrets: readonly string[]
  /** PropertyOverrideRow ids whose secret values were omitted/scrubbed on preset save and must be filled before Execute. */
  readonly pendingPresetPropertySecretIds: readonly string[]
}

export interface SsisExecutePackageSnapshot {
  readonly documents: Readonly<Record<string, SsisExecutePackageState>>
}

export interface StartedExecution {
  readonly connectionId: string
  readonly server: string
  readonly label: string
  readonly executionId: number
  readonly folder: string
  readonly project: string
  readonly package: string
}

export interface SsisExecutePackageServiceOptions extends CustomDocumentTargetOptions {
  readonly api: Pick<VariaApi, 'describeSsis' | 'executeSsis' | 'cancelSsis' | 'writeClipboardText'>
    & Partial<Pick<VariaApi, 'listSsisExecutePresets' | 'saveSsisExecutePreset' | 'deleteSsisExecutePreset'>>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'activate' | 'getSnapshot' | 'subscribe'> & DeliverScriptDeps['documents']
  readonly files: DeliverScriptDeps['files']
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly onStarted?: (started: StartedExecution) => void
  readonly onOpenMonitor?: (connectionId: string, executionId: number) => void
  readonly notify?: (toast: ToastInput) => void
  readonly focus?: (id: string) => void
  readonly newId?: () => string
  readonly now?: () => number
}

const goneCodes: ReadonlySet<string> = new Set(['NOT_FOUND', 'CATALOG_MISSING'])
const retryableCodes: ReadonlySet<ErrorCode> = new Set(['BACKEND_LOST', 'BACKEND_UNAVAILABLE', 'BACKEND_CRASH', 'CONNECTION_LOST', 'SESSION_LOST', 'TIMEOUT', 'BUSY', 'TOO_MANY_REQUESTS', 'DUPLICATE_REQUEST'])

export { parameterOverrideKey }

export function defaultExecuteDraft(prefill?: ExecutePackagePrefill): ExecutePackageDraft {
  return {
    useEnvironment: prefill?.referenceId !== undefined && prefill.referenceId !== null,
    referenceId: prefill?.referenceId ?? null,
    use32bit: prefill?.use32bit ?? false,
    runInScaleOut: false,
    useAnyWorker: true,
    retryCount: 0,
    loggingLevel: prefill?.loggingLevel ?? 1,
    customizedLoggingLevel: prefill?.customizedLoggingLevel ?? '',
    dumpOnError: false,
    dumpOnEvent: false,
    dumpEventCode: '0',
    overrides: prefill?.overrides ? { ...prefill.overrides } : {},
    propertyOverrides: [],
    openLiveMonitor: true
  }
}

/** Builds the SsisExecutePackage wire action from the document's state. */
export function buildExecuteAction(state: SsisExecutePackageState): SsisExecutePackage {
  const { draft, model } = state
  const referenceId = draft.useEnvironment ? (draft.referenceId ?? undefined) : undefined
  const parameters: SsisExecuteParameter[] = []
  if (model) {
    const collect = (objectType: 20 | 30, list: readonly { readonly name: string; readonly dataType: string; readonly sensitive: boolean }[]) => {
      for (const param of list) {
        const key = parameterOverrideKey(objectType, param.name)
        if (!Object.hasOwn(draft.overrides, key)) continue
        parameters.push({
          objectType,
          name: param.name,
          dataType: param.dataType,
          value: draft.overrides[key],
          sensitive: param.sensitive
        })
      }
    }
    collect(20, model.projectParameters)
    collect(30, model.packageParameters)
  }
  const propertyOverrides: SsisPropertyOverride[] = draft.propertyOverrides
    .filter(row => row.path.trim().length > 0)
    .map(row => ({ path: row.path.trim(), value: row.value, sensitive: row.sensitive }))
  const dumpEventCode = draft.dumpOnEvent && isValidDumpEventCode(draft.dumpEventCode) ? draft.dumpEventCode.trim() : undefined
  const customLevel = draft.loggingLevel === 100 ? draft.customizedLoggingLevel.trim() : ''
  return {
    verb: 'executePackage',
    folder: state.folder,
    project: state.project,
    package: state.package,
    ...referenceId !== undefined ? { referenceId } : {},
    use32bit: draft.use32bit,
    runInScaleOut: draft.runInScaleOut,
    useAnyWorker: draft.useAnyWorker,
    retryCount: draft.retryCount,
    loggingLevel: draft.loggingLevel,
    ...customLevel ? { customizedLoggingLevel: customLevel } : {},
    dumpOnError: draft.dumpOnError,
    dumpOnEvent: draft.dumpOnEvent,
    ...dumpEventCode !== undefined ? { dumpEventCode } : {},
    parameters,
    propertyOverrides
  }
}

const targetKey = (connectionId: string, folder: string, project: string, pkg: string) => `${connectionId}\u0000${folder}\u0000${project}\u0000${pkg}`

export class SsisExecutePackageService extends SnapshotStore<SsisExecutePackageSnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'ssisExecutePackage' as const
  readonly saves = false
  readonly inSaveAll = false
  private readonly newId: () => string
  private readonly now: () => number
  private readonly registration: Disposable
  private readonly unsubscribe: (() => void)[]
  private readonly readRequests = new Map<string, string>()
  private readonly execRequests = new Map<string, string>()
  private readonly pendingEnvironments = new Map<string, { readonly folder?: string; readonly environment: string }>()
  private readonly prefilledLogging = new Set<string>()
  private readonly targetBindings: CustomDocumentTargets
  private disposed = false

  constructor(private readonly options: SsisExecutePackageServiceOptions) {
    super({ documents: {} })
    this.targetBindings = new CustomDocumentTargets(options)
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.now = options.now ?? Date.now
    this.registration = options.documents.registerProvider(this)
    const guard = (action: () => void) => () => { try { action() } catch (failure) { onUnexpectedError(failure) } }
    this.unsubscribe = [
      options.connections.subscribe(guard(() => this.connectionsChanged())),
      options.documents.subscribe(guard(() => this.documentsChanged()))
    ]
  }

  get(id: string | undefined): SsisExecutePackageState | undefined {
    return id === undefined ? undefined : this.getSnapshot().documents[id]
  }

  /** Opens an Execute Package document tab for the target package (reusing an open tab for the same package). */
  open(target: ExecutePackageTarget, prefill?: ExecutePackagePrefill): string {
    if (this.disposed) throw new Error('Execute Package is not available.')
    const connection = this.live(target.connectionId)
    if (!connection) throw new Error('Connect to the server first.')
    const key = targetKey(target.connectionId, target.folder, target.project, target.package)
    const existing = Object.values(this.getSnapshot().documents).find(state => targetKey(state.connectionId, state.folder, state.project, state.package) === key)
    if (existing) {
      if (existing.executing) {
        this.options.documents.activate(existing.id)
        return existing.id
      }
      if (prefill) {
        let draft = defaultExecuteDraft(prefill)
        if (prefill.loggingLevel !== undefined) this.prefilledLogging.add(existing.id)
        else this.prefilledLogging.delete(existing.id)
        if (prefill.environment) {
          this.pendingEnvironments.set(existing.id, { ...prefill.environmentFolder ? { folder: prefill.environmentFolder } : {}, environment: prefill.environment })
        } else {
          this.pendingEnvironments.delete(existing.id)
        }
        if (existing.model) draft = this.reconcileDraft(existing.id, draft, existing.model, true)
        this.patch(existing.id, {
          draft,
          executeError: undefined,
          activePresetId: undefined,
          presetNotice: undefined,
          droppedPresetEnvironment: undefined,
          pendingPresetSecrets: [],
          pendingPresetPropertySecretIds: []
        })
      }
      this.options.documents.activate(existing.id)
      if (!existing.loading) this.refresh(existing.id)
      return existing.id
    }
    const document = this.options.documents.openCustom(this.kind, `Execute: ${displayText(target.package)}`, connection.id, catalogDatabase)
    this.targetBindings.bind(document.id, connection.id)
    if (prefill?.loggingLevel !== undefined) this.prefilledLogging.add(document.id)
    if (prefill?.environment) {
      this.pendingEnvironments.set(document.id, { ...prefill.environmentFolder ? { folder: prefill.environmentFolder } : {}, environment: prefill.environment })
    }
    this.put({
      id: document.id,
      connectionId: connection.id,
      server: connection.server,
      serverLabel: connection.displayName || connection.server,
      folder: target.folder,
      project: target.project,
      package: target.package,
      loading: false,
      gone: false,
      disconnected: false,
      draft: defaultExecuteDraft(prefill),
      activeTab: 'parameters',
      executing: false,
      scriptOpen: false,
      scriptSize: frameLimits.scriptDefault,
      presets: [],
      pendingPresetSecrets: [],
      pendingPresetPropertySecretIds: []
    })
    void this.describe(document.id)
    void this.loadPresets(document.id)
    return document.id
  }

  canRefresh(id: string | undefined): boolean {
    const state = this.get(id)
    return !!state && !state.loading && !state.executing && !this.disposed
      && this.targetBindings.matchesConnection(state.id, state.connectionId)
      && this.options.documents.get(state.id)?.connectionId === state.connectionId
      && !!this.live(state.connectionId)
  }

  refresh(id: string): void {
    if (this.canRefresh(id)) void this.describe(id)
  }

  canStop(id: string | undefined): boolean {
    const state = this.get(id)
    return !!state && state.executing && !this.disposed && this.execRequests.has(state.id)
  }

  /** Cancels the in-flight Execute Package request in SQL Server; the backend reports which steps completed. */
  stop(id: string): void {
    const requestId = this.execRequests.get(id)
    if (requestId && this.get(id)?.executing && !this.disposed) this.cancel([requestId])
  }

  /** Whether Execute can run now: loaded, connected, not executing, no missing required params, and custom logging name set when level is 100. */
  canExecute(id: string | undefined): boolean {
    const state = this.get(id)
    if (!state || !state.model || state.loading || state.executing || state.gone || state.disconnected || this.disposed) return false
    if (!this.live(state.connectionId) || !this.targetBindings.matchesConnection(state.id, state.connectionId)) return false
    const referenceId = state.draft.useEnvironment ? (state.draft.referenceId ?? undefined) : undefined
    if (missingRequiredParameters(state.model, referenceId, state.draft.overrides).length > 0) return false
    if (state.pendingPresetSecrets.length > 0 || state.pendingPresetPropertySecretIds.length > 0) return false
    if (state.draft.loggingLevel === 100 && state.draft.customizedLoggingLevel.trim().length === 0) return false
    if (state.draft.dumpOnEvent && !isValidDumpEventCode(state.draft.dumpEventCode)) return false
    const overrideValues = Object.values(state.draft.overrides)
    if (overrideValues.length > ssisLimits.executeParameters) return false
    if (overrideValues.some(value => value.length > ssisLimits.value)) return false
    if (state.draft.propertyOverrides.some(row => row.path.trim().length > ssisLimits.propertyPath || row.value.length > ssisLimits.value)) return false
    return true
  }

  updateDraft(id: string, patch: Partial<ExecutePackageDraft>): void {
    const state = this.get(id)
    if (!state || state.executing) return
    const next: ExecutePackageDraft = { ...state.draft, ...patch }
    const clearDroppedEnv = patch.useEnvironment !== undefined || patch.referenceId !== undefined
    // Turning on Environment selects the first available reference when none is picked yet.
    if (patch.useEnvironment && next.referenceId === null && state.model?.references.length) {
      this.patch(id, {
        draft: { ...next, referenceId: state.model.references[0].id },
        ...clearDroppedEnv ? { droppedPresetEnvironment: undefined } : {},
        executeError: undefined,
        scriptNotice: undefined
      })
      return
    }
    this.patch(id, {
      draft: next,
      ...clearDroppedEnv ? { droppedPresetEnvironment: undefined } : {},
      executeError: undefined,
      scriptNotice: undefined
    })
  }

  setOverride(id: string, key: string, value: string | undefined): void {
    const state = this.get(id)
    if (!state || state.executing) return
    const next = { ...state.draft.overrides }
    if (value === undefined) delete next[key]
    else next[key] = value
    const pendingPresetSecrets = value !== undefined && value.length > 0
      ? state.pendingPresetSecrets.filter(item => item !== key)
      : state.pendingPresetSecrets
    this.patch(id, { draft: { ...state.draft, overrides: next }, pendingPresetSecrets, executeError: undefined, scriptNotice: undefined })
  }

  addPropertyOverride(id: string): void {
    const state = this.get(id)
    if (!state || state.executing || state.draft.propertyOverrides.length >= ssisLimits.executePropertyOverrides) return
    const row: PropertyOverrideRow = { id: this.newId(), path: '', value: '', sensitive: false }
    this.patch(id, { draft: { ...state.draft, propertyOverrides: [...state.draft.propertyOverrides, row] }, executeError: undefined, scriptNotice: undefined })
  }

  updatePropertyOverride(id: string, rowId: string, patch: Partial<Omit<PropertyOverrideRow, 'id'>>): void {
    const state = this.get(id)
    if (!state || state.executing) return
    const propertyOverrides = state.draft.propertyOverrides.map(row => row.id === rowId ? { ...row, ...patch } : row)
    const updatedRow = propertyOverrides.find(row => row.id === rowId)
    const pendingPresetPropertySecretIds = updatedRow && updatedRow.value.length > 0
      ? state.pendingPresetPropertySecretIds.filter(item => item !== rowId)
      : state.pendingPresetPropertySecretIds
    this.patch(id, { draft: { ...state.draft, propertyOverrides }, pendingPresetPropertySecretIds, executeError: undefined, scriptNotice: undefined })
  }

  removePropertyOverride(id: string, rowId: string): void {
    const state = this.get(id)
    if (!state || state.executing) return
    const propertyOverrides = state.draft.propertyOverrides.filter(row => row.id !== rowId)
    const pendingPresetPropertySecretIds = state.pendingPresetPropertySecretIds.filter(item => item !== rowId)
    this.patch(id, { draft: { ...state.draft, propertyOverrides }, pendingPresetPropertySecretIds, executeError: undefined, scriptNotice: undefined })
  }

  // --- Saved Parameter Presets -----------------------------------------------------------------------------------------

  async loadPresets(id: string): Promise<void> {
    const state = this.get(id)
    if (!state || !this.options.api.listSsisExecutePresets) return
    let result: Awaited<ReturnType<VariaApi['listSsisExecutePresets']>>
    try {
      result = await this.options.api.listSsisExecutePresets({ folder: state.folder, project: state.project, package: state.package })
    } catch {
      return
    }
    if (this.disposed || !this.get(id) || !result.ok) return
    this.patch(id, { presets: result.value })
  }

  async savePreset(id: string, name: string): Promise<boolean> {
    const state = this.get(id)
    if (!state || !state.model || state.executing || !this.options.api.saveSsisExecutePreset) return false
    const trimmed = name.trim()
    if (!trimmed) {
      const message = 'Enter a name for the preset.'
      this.patch(id, { presetNotice: { tone: 'error', text: message } })
      this.options.notify?.({ severity: 'error', key: 'ssis.execute.preset', message })
      return false
    }
    const prepared = preparePresetForSave({
      name: trimmed,
      server: state.server,
      folder: state.folder,
      project: state.project,
      package: state.package,
      model: state.model,
      draft: state.draft,
      existingPendingSecrets: state.pendingPresetSecrets
    })
    let result: Awaited<ReturnType<VariaApi['saveSsisExecutePreset']>>
    try {
      result = await this.options.api.saveSsisExecutePreset(prepared.input)
    } catch (failure) {
      result = { ok: false, error: failure instanceof Error ? failure.message : 'Could not save preset.' }
    }
    if (this.disposed || !this.get(id)) return false
    if (!result.ok) {
      this.patch(id, { presetNotice: { tone: 'error', text: result.error } })
      this.options.notify?.({ severity: 'error', key: 'ssis.execute.preset', message: result.error })
      return false
    }
    const saved = result.value
    const current = this.get(id)!
    const nextPresets = [saved, ...current.presets.filter(item => item.id !== saved.id)]
    const scrubbedTotal = prepared.omittedSensitiveCount + prepared.scrubbedSecretCount
    const noticeText = scrubbedTotal > 0
      ? `Saved preset "${saved.name}". ${scrubbedTotal} sensitive or secret-bearing ${scrubbedTotal === 1 ? 'value was' : 'values were'} omitted and will be requested when loaded.`
      : `Saved preset "${saved.name}".`
    this.patch(id, {
      presets: nextPresets,
      activePresetId: saved.id,
      presetNotice: { tone: scrubbedTotal > 0 ? 'warning' : 'info', text: noticeText }
    })
    this.options.notify?.({ severity: scrubbedTotal > 0 ? 'warning' : 'success', key: 'ssis.execute.preset', message: noticeText })
    return true
  }

  applyPreset(id: string, presetId: string): void {
    const state = this.get(id)
    if (!state || !state.model || state.executing) return
    const preset = state.presets.find(item => item.id === presetId)
    if (!preset) return
    const model = state.model
    const modelParamKeys = new Set<string>([
      ...model.projectParameters.map(param => parameterOverrideKey(20, param.name)),
      ...model.packageParameters.map(param => parameterOverrideKey(30, param.name))
    ])
    let referenceId: number | null = null
    let droppedPresetEnvironment: string | undefined
    if (preset.useEnvironment && preset.environment) {
      const targetFolder = (preset.environmentFolder ?? model.folder).toLowerCase()
      const targetEnv = preset.environment.toLowerCase()
      const matched = model.references.find(ref => (ref.folder ?? model.folder).toLowerCase() === targetFolder && ref.environment.toLowerCase() === targetEnv)
      if (matched) referenceId = matched.id
      else droppedPresetEnvironment = `${preset.environmentFolder ?? model.folder}\\${preset.environment}`
    }
    const propertyOverrides: PropertyOverrideRow[] = []
    const pendingPresetPropertySecretIds: string[] = []
    for (const row of preset.propertyOverrides) {
      const rowId = this.newId()
      const requiresSecret = row.sensitive || row.requiresSecret === true
      propertyOverrides.push({ id: rowId, path: row.path, value: requiresSecret ? '' : (row.value ?? ''), sensitive: requiresSecret })
      if (requiresSecret) pendingPresetPropertySecretIds.push(rowId)
    }
    const allSecretKeys = [...new Set([...preset.sensitiveOverrides, ...preset.strippedSecretOverrides])]
    const pendingPresetSecrets = allSecretKeys.filter(key => modelParamKeys.has(key))
    const removedSecretKeys = allSecretKeys.filter(key => !modelParamKeys.has(key))
    const presetCustomLevel = preset.loggingLevel === 100 ? (preset.customizedLoggingLevel ?? '').trim() : ''
    const customLevelMissing = preset.loggingLevel === 100
      && presetCustomLevel.length > 0
      && !model.customizedLoggingLevels.some(level => level.name === presetCustomLevel)
    const rawDraft: ExecutePackageDraft = {
      useEnvironment: preset.useEnvironment && referenceId !== null,
      referenceId,
      use32bit: preset.use32bit,
      runInScaleOut: model.scaleOutSupported ? preset.runInScaleOut : false,
      useAnyWorker: preset.useAnyWorker,
      retryCount: preset.retryCount,
      loggingLevel: preset.loggingLevel,
      customizedLoggingLevel: presetCustomLevel,
      dumpOnError: preset.dumpOnError,
      dumpOnEvent: preset.dumpOnEvent,
      dumpEventCode: preset.dumpEventCode ?? '0',
      overrides: { ...preset.overrides },
      propertyOverrides,
      openLiveMonitor: preset.openLiveMonitor
    }
    const nextDraft = this.reconcileDraft(id, rawDraft, model, false)
    const missingSecretsCount = pendingPresetSecrets.length + pendingPresetPropertySecretIds.length
    const warnings: string[] = []
    if (missingSecretsCount > 0) {
      warnings.push(`Enter ${missingSecretsCount} missing sensitive/secret ${missingSecretsCount === 1 ? 'value' : 'values'} before executing.`)
    }
    if (droppedPresetEnvironment) {
      warnings.push(`Environment "${droppedPresetEnvironment}" was not found on this project and was cleared.`)
    }
    if (customLevelMissing) {
      warnings.push(model.customizedLoggingLevels.length > 0
        ? `Customized logging level "${presetCustomLevel}" was not found in SSISDB and was reset.`
        : `Customized logging level "${presetCustomLevel}" was not found in SSISDB (no customized logging levels are configured on this server).`)
    }
    if (removedSecretKeys.length > 0) {
      warnings.push(`Skipped ${removedSecretKeys.length} removed parameter${removedSecretKeys.length === 1 ? '' : 's'} not in this package.`)
    }
    const presetNotice = {
      tone: warnings.length > 0 ? 'warning' as const : 'info' as const,
      text: warnings.length > 0 ? `Loaded preset "${preset.name}". ${warnings.join(' ')}` : `Loaded preset "${preset.name}".`
    }
    this.patch(id, {
      draft: nextDraft,
      activePresetId: preset.id,
      droppedPresetEnvironment,
      pendingPresetSecrets,
      pendingPresetPropertySecretIds,
      presetNotice,
      executeError: undefined,
      scriptNotice: undefined
    })
    this.options.notify?.({ severity: presetNotice.tone === 'warning' ? 'warning' : 'info', key: 'ssis.execute.preset', message: presetNotice.text })
  }

  async deletePreset(id: string, presetId: string): Promise<boolean> {
    const state = this.get(id)
    if (!state || state.executing || !this.options.api.deleteSsisExecutePreset) return false
    const existing = state.presets.find(item => item.id === presetId)
    let result: Awaited<ReturnType<VariaApi['deleteSsisExecutePreset']>>
    try {
      result = await this.options.api.deleteSsisExecutePreset(presetId)
    } catch (failure) {
      result = { ok: false, error: failure instanceof Error ? failure.message : 'Could not delete preset.' }
    }
    if (this.disposed || !this.get(id)) return false
    if (!result.ok) {
      this.patch(id, { presetNotice: { tone: 'error', text: result.error } })
      this.options.notify?.({ severity: 'error', key: 'ssis.execute.preset', message: result.error })
      return false
    }
    const current = this.get(id)!
    const text = existing ? `Deleted preset "${existing.name}".` : 'Deleted preset.'
    this.patch(id, {
      presets: current.presets.filter(item => item.id !== presetId),
      ...current.activePresetId === presetId ? { activePresetId: undefined } : {},
      presetNotice: { tone: 'info', text }
    })
    this.options.notify?.({ severity: 'info', key: 'ssis.execute.preset', message: text })
    return true
  }

  dismissPendingPresetSecret(id: string, key: string): void {
    const state = this.get(id)
    if (!state) return
    this.patch(id, { pendingPresetSecrets: state.pendingPresetSecrets.filter(item => item !== key) })
  }

  clearPendingPresetSecrets(id: string, keys: readonly string[]): void {
    const state = this.get(id)
    if (!state || keys.length === 0) return
    const drop = new Set(keys)
    const next = state.pendingPresetSecrets.filter(item => !drop.has(item))
    if (next.length !== state.pendingPresetSecrets.length) this.patch(id, { pendingPresetSecrets: next })
  }

  dismissPresetNotice(id: string): void {
    if (this.get(id)) this.patch(id, { presetNotice: undefined })
  }

  setActiveTab(id: string, activeTab: ExecutePackageTab): void {
    const state = this.get(id)
    if (state && state.activeTab !== activeTab) this.patch(id, { activeTab })
  }

  toggleScript(id: string): void {
    const state = this.get(id)
    if (state) this.patch(id, { scriptOpen: !state.scriptOpen })
  }

  resizeScript(id: string, size: number): void {
    const state = this.get(id)
    if (!state) return
    const clamped = Math.min(frameLimits.scriptMaximum, Math.max(frameLimits.scriptMinimum, size))
    this.patch(id, { scriptSize: clamped })
  }

  scriptText(id: string): string {
    const state = this.get(id)
    if (!state?.model) return ''
    return buildExecutePackageScript(buildExecuteAction(state))
  }

  async deliverScript(id: string, destination: ScriptDestination): Promise<void> {
    const state = this.get(id)
    if (!state?.model) return
    const text = buildExecutePackageScript(buildExecuteAction(state))
    const safeName = state.package.replace(/\.dtsx$/i, '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'ExecutePackage'
    const notice = await deliverScript(
      { destination, text, database: catalogDatabase, connectionId: state.connectionId, fileName: `Execute-${safeName}.sql` },
      { documents: this.options.documents, files: this.options.files, api: this.options.api }
    )
    if (this.get(id)) this.patch(id, { scriptNotice: notice })
  }

  async execute(id: string): Promise<void> {
    if (!this.canExecute(id)) return
    const state = this.get(id)!
    const requestId = this.newId()
    const connectionId = state.connectionId
    const action = buildExecuteAction(state)
    this.execRequests.set(id, requestId)
    this.patch(id, { executing: true, executeError: undefined })
    let result: Awaited<ReturnType<VariaApi['executeSsis']>>
    try {
      result = await this.options.api.executeSsis({ connectionId, requestId, action })
    } catch (failure) {
      result = { ok: false, error: failure instanceof Error ? failure.message : 'Execute Package failed.' }
    }
    if (this.disposed || this.execRequests.get(id) !== requestId) return
    this.execRequests.delete(id)
    const current = this.get(id)
    if (!current || current.connectionId !== connectionId) return
    if (result.ok && !result.value.error && result.value.executionId !== undefined) {
      const executionId = result.value.executionId
      this.patch(id, { executing: false, executeError: undefined, lastExecutionId: executionId })
      this.options.onStarted?.({
        connectionId, server: current.server, label: current.serverLabel, executionId,
        folder: current.folder, project: current.project, package: current.package
      })
      if (current.draft.openLiveMonitor) this.options.onOpenMonitor?.(connectionId, executionId)
      return
    }
    const error: SsisExecuteError = result.ok
      ? result.value.error ?? { code: 'BACKEND_ERROR', message: 'The SSIS Catalog did not return an execution id.', retryable: false }
      : { code: result.code ?? 'BACKEND_ERROR', message: result.error, retryable: result.code !== undefined && retryableCodes.has(result.code), ...result.details ? { details: result.details } : {} }
    this.patch(id, { executing: false, executeError: error })
  }

  private async describe(id: string): Promise<void> {
    const state = this.get(id)
    if (!state) return
    const requestId = this.newId()
    this.readRequests.set(id, requestId)
    this.patch(id, { loading: true })
    let result: Awaited<ReturnType<VariaApi['describeSsis']>>
    try {
      result = await this.options.api.describeSsis({
        connectionId: state.connectionId,
        requestId,
        view: 'packageExecute',
        target: { kind: 'ssisPackage', name: state.package, ssisFolder: state.folder, ssisProject: state.project }
      })
    } catch (failure) {
      result = { ok: false, error: failure instanceof Error ? failure.message : 'The request failed.' }
    }
    if (this.disposed || this.readRequests.get(id) !== requestId) return
    this.readRequests.delete(id)
    const current = this.get(id)
    if (!current || this.options.documents.get(id)?.connectionId !== state.connectionId || !this.targetBindings.matchesConnection(id, state.connectionId) || !this.live(state.connectionId)) return
    const model = result.ok ? result.value.model : undefined
    if (model && model.view === 'packageExecute') {
      const firstLoad = !current.model
      const nextDraft = this.reconcileDraft(id, current.draft, model, firstLoad)
      const modelParamKeys = new Set<string>([
        ...model.projectParameters.map(param => parameterOverrideKey(20, param.name)),
        ...model.packageParameters.map(param => parameterOverrideKey(30, param.name))
      ])
      const pendingPresetSecrets = current.pendingPresetSecrets.filter(key => modelParamKeys.has(key))
      this.patch(id, { loading: false, model, error: undefined, gone: false, loadedAt: this.now(), draft: nextDraft, pendingPresetSecrets })
      return
    }
    const error: SsisExecuteError = result.ok
      ? result.value.error ?? { code: 'BACKEND_ERROR', message: 'The SSIS Catalog sent no package details.', retryable: true }
      : { code: result.code ?? 'BACKEND_ERROR', message: result.error, retryable: result.code !== undefined && retryableCodes.has(result.code), ...result.details ? { details: result.details } : {} }
    this.patch(id, { loading: false, error, gone: goneCodes.has(error.code) })
  }

  private reconcileDraft(id: string, draft: ExecutePackageDraft, model: SsisPackageExecuteModel, firstLoad: boolean): ExecutePackageDraft {
    let next = draft
    const prefilledLevel = this.prefilledLogging.delete(id)
    if (firstLoad && !prefilledLevel && model.defaultLoggingLevel !== undefined) {
      next = { ...next, loggingLevel: model.defaultLoggingLevel }
    }
    if (model.customizedLoggingLevels.length > 0 && !model.customizedLoggingLevels.some(level => level.name === next.customizedLoggingLevel)) {
      next = { ...next, customizedLoggingLevel: model.customizedLoggingLevels[0].name }
    }
    if (!model.scaleOutSupported && next.runInScaleOut) {
      next = { ...next, runInScaleOut: false }
    }
    const pendingEnv = this.pendingEnvironments.get(id)
    if (pendingEnv) {
      this.pendingEnvironments.delete(id)
      const targetFolder = (pendingEnv.folder ?? model.folder).toLowerCase()
      const targetEnv = pendingEnv.environment.toLowerCase()
      const matched = model.references.find(ref => (ref.folder ?? model.folder).toLowerCase() === targetFolder && ref.environment.toLowerCase() === targetEnv)
      if (matched) next = { ...next, useEnvironment: true, referenceId: matched.id }
    }
    if (next.referenceId !== null && !model.references.some(ref => ref.id === next.referenceId)) {
      next = { ...next, referenceId: model.references[0]?.id ?? null, ...model.references.length === 0 ? { useEnvironment: false } : {} }
    }
    return next
  }

  // --- CustomDocumentProvider ------------------------------------------------------------------------------------------

  save(): Promise<boolean> { return Promise.resolve(true) }
  canClose(): string | undefined { return undefined }
  revision(): number { return 0 }
  focus(id: string): void { this.options.focus?.(id) }
  follows(_id: string, _server: string): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId) }

  closed(id: string): void {
    const readId = this.readRequests.get(id)
    this.readRequests.delete(id)
    if (readId) this.cancel([readId])
    // An Execute Package request already sent to SQL Server is not cancelled when the tab closes; only its reply is ignored.
    this.execRequests.delete(id)
    this.pendingEnvironments.delete(id)
    this.prefilledLogging.delete(id)
    this.targetBindings.forget(id)
    const { [id]: _closed, ...rest } = this.getSnapshot().documents
    this.publish({ documents: rest })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const ids = [...this.readRequests.values()]
    this.readRequests.clear()
    this.execRequests.clear()
    this.pendingEnvironments.clear()
    this.prefilledLogging.clear()
    if (ids.length) this.cancel(ids)
    for (const stop of this.unsubscribe.splice(0)) stop()
    this.registration.dispose()
    this.targetBindings.clear()
    this.clearListeners()
  }

  // --- Connection lifecycle --------------------------------------------------------------------------------------------

  private readonly lostDuringExecute: SsisExecuteError = {
    code: 'CONNECTION_LOST',
    message: 'The connection was lost while starting the package. Check Operations to see whether an execution was created.',
    retryable: false
  }

  private connectionsChanged(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      const disconnected = !this.live(state.connectionId)
        || !this.targetBindings.matchesConnection(state.id, state.connectionId)
        || this.options.documents.get(state.id)?.connectionId !== state.connectionId
      if (disconnected) {
        const readId = this.readRequests.get(state.id)
        if (readId) {
          this.cancel([readId])
          this.readRequests.delete(state.id)
        }
        const orphanedExec = this.execRequests.delete(state.id) || state.executing
        if (readId || orphanedExec || !state.disconnected) {
          this.patch(state.id, {
            ...readId ? { loading: false } : {},
            ...orphanedExec ? { executing: false, executeError: this.lostDuringExecute } : {},
            disconnected: true
          })
        }
      } else if (state.disconnected) {
        this.patch(state.id, { disconnected: false })
      }
    }
  }

  private documentsChanged(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      const connectionId = this.options.documents.get(state.id)?.connectionId
      if (connectionId === undefined || !this.targetBindings.matchesConnection(state.id, connectionId) || connectionId === state.connectionId) {
        if ((connectionId === undefined || !this.targetBindings.matchesConnection(state.id, connectionId)) && (!state.disconnected || state.executing)) {
          const readId = this.readRequests.get(state.id)
          if (readId) { this.readRequests.delete(state.id); this.cancel([readId]) }
          const orphanedExec = this.execRequests.delete(state.id) || state.executing
          this.patch(state.id, {
            loading: false,
            disconnected: true,
            ...orphanedExec ? { executing: false, executeError: this.lostDuringExecute } : {}
          })
        }
        continue
      }
      const connection = this.live(connectionId)
      if (!connection) continue
      const orphanedExec = this.execRequests.delete(state.id) || state.executing
      this.patch(state.id, {
        connectionId,
        server: connection.server,
        serverLabel: connection.displayName || connection.server,
        disconnected: false,
        ...orphanedExec ? { executing: false, executeError: this.lostDuringExecute } : {}
      })
      void this.describe(state.id)
    }
  }

  private live(connectionId: string): LiveConnection | undefined {
    return this.options.connections.getSnapshot().find(connection => connection.id === connectionId && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected'))
  }

  private patch(id: string, patch: Partial<SsisExecutePackageState>): void {
    const state = this.get(id)
    if (!state || this.disposed) return
    const next = { ...state, ...patch } as SsisExecutePackageState & Record<string, unknown>
    for (const key of Object.keys(patch)) if (next[key] === undefined) delete next[key]
    this.put(next as SsisExecutePackageState)
  }

  private put(state: SsisExecutePackageState): void {
    this.publish({ documents: { ...this.getSnapshot().documents, [state.id]: state } })
  }

  private cancel(ids: readonly string[]): void {
    for (let start = 0; start < ids.length; start += ssisLimits.cancelIds) {
      try { void this.options.api.cancelSsis(ids.slice(start, start + ssisLimits.cancelIds)).then(result => { if (!result.ok) onUnexpectedError(new Error(result.error)) }, onUnexpectedError) } catch (failure) { onUnexpectedError(failure) }
    }
  }
}
