// The Execute Package document (custom document kind 'ssisExecutePackage'): opens a package's parameters, connection
// managers, environment references, logging/Scale Out options and property overrides as a non-modal tab with a docked
// T-SQL ScriptDrawer. Executing runs catalog.create_execution, sets parameter/property overrides, calls
// catalog.start_execution, registers the new execution with the status bar watcher, and jumps into Operations' live run page.
import { LaunchCapacity, type LaunchReview } from '../services/launch-capacity'
import type { FileService } from '../services/files'
import type { TargetService } from '../services/targets'
import type { WorkspaceService } from '../services/workspace'
import { launchOutcome, samePackage, verifiedLaunch } from './launch-outcome'
import type { ErrorDetails, VariaApi } from '../../../shared/contracts'
import { displayText } from '../../../shared/explorer/refs.ts'
import type { ErrorCode } from '../../../shared/ipc/wire/protocol'
import type { ScriptDestination } from '../../../shared/scripting/catalog.ts'
import { catalogDatabase, ssisLimits } from '../../../shared/ssis/catalog.ts'
import { buildExecutePackageScript, invalidParameterValues, isValidDumpEventCode, missingRequiredParameters, parameterOverrideKey } from '../../../shared/ssis/execute-script.ts'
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
  readonly cancelledByUser?: true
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
  readonly stale?: boolean
  readonly draft: ExecutePackageDraft
  readonly activeTab: ExecutePackageTab
  readonly executing: boolean
  readonly edited?: boolean
  readonly cancelRequested?: boolean
  readonly unconfirmed?: { readonly requestId: string; readonly executionId?: number; readonly checking?: boolean; readonly checked?: boolean; readonly failed?: true }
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
  /** Every key the loaded preset leaves out, entered since or not: what its rows are marked by. */
  readonly presetSecrets: readonly string[]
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
  readonly launchCapacity?: LaunchCapacity
  readonly workspace: Pick<WorkspaceService, 'switchTo' | 'active'>
  readonly api: Pick<VariaApi, 'describeSsis' | 'executionSsis' | 'executeSsis' | 'cancelSsis' | 'writeClipboardText'>
    & Partial<Pick<VariaApi, 'listSsisExecutePresets' | 'saveSsisExecutePreset' | 'deleteSsisExecutePreset'>>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'get' | 'activate' | 'getSnapshot' | 'subscribe'> & DeliverScriptDeps['documents']
  readonly files: DeliverScriptDeps['files'] & Pick<FileService, 'windowClosing' | 'close'>
  readonly targets: Pick<TargetService, 'onCoalesced'>
  readonly foreground?: (id: string) => boolean
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly onStarted?: (started: StartedExecution) => void
  readonly onOpenMonitor?: (connectionId: string, executionId: number, fromNotification?: boolean) => void
  readonly notify?: (toast: ToastInput) => void
  readonly dismissNotice?: (key: string) => void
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

interface Launch extends ExecutePackageTarget {
  readonly requestId: string
  readonly serverLabel: string
  readonly generation: number
  readonly openLiveMonitor: boolean
  targetId?: string
  executionId?: number
  settled?: true
  failed?: true
  cancelRequested?: true
}

const locked = (state: SsisExecutePackageState) => state.executing || !!state.unconfirmed || state.lastExecutionId !== undefined
const environmentReady = (state: SsisExecutePackageState) =>
  !state.draft.useEnvironment || state.model?.references.some(item => item.id === state.draft.referenceId)

export class SsisExecutePackageService extends SnapshotStore<SsisExecutePackageSnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'ssisExecutePackage' as const
  readonly saves = false
  readonly inSaveAll = false
  private readonly newId: () => string
  private readonly now: () => number
  private readonly registration: Disposable
  private readonly unsubscribe: (() => void)[]
  private readonly readRequests = new Map<string, string>()
  // Receipts outlive a closed form. Never retain the draft, action or error text here.
  private readonly launches = new Map<string, Launch>()
  private readonly capacity: LaunchCapacity
  private readonly revisions = new Map<string, number>()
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
    this.capacity = options.launchCapacity ?? new LaunchCapacity()
    const guard = (action: () => void) => () => { try { action() } catch (failure) { onUnexpectedError(failure) } }
    this.unsubscribe = [
      this.capacity.register({ size: () => this.launches.size, review: () => this.reviewPending() }),
      options.targets.onCoalesced((from, to) => {
        for (const launch of this.launches.values()) if (launch.targetId === from) launch.targetId = to
        this.publish({ ...this.getSnapshot() })
      }),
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
    const pending = this.pending(target)
    const forms = Object.values(this.getSnapshot().documents).filter(state =>
      state.connectionId === connection.id && samePackage(state, target) && this.targetBindings.matchesConnection(state.id, connection.id))
    const existing = pending
      ? forms.find(form => form.unconfirmed?.requestId === pending.requestId || this.execRequests.get(form.id) === pending.requestId)
      : forms.find(form => !locked(form))
    if (prefill && (pending || existing?.edited)) {
      this.options.notify?.({ severity: 'warning', message: pending
        ? 'Check the previous start first. Re-run settings were not applied.'
        : 'This package already has edits. Your current settings are unchanged. Close this form before using Re-run to load different settings.' })
    }
    if (existing) {
      if (locked(existing) || existing.edited) {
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
          pendingPresetSecrets: [], presetSecrets: [],
          pendingPresetPropertySecretIds: []
        })
      }
      this.options.documents.activate(existing.id)
      if (!existing.loading) this.refresh(existing.id)
      return existing.id
    }
    const document = this.options.documents.openCustom(this.kind, `Execute: ${displayText(target.package)}`, connection.id, catalogDatabase)
    this.targetBindings.bind(document.id, connection.id)
    if (!pending && prefill?.loggingLevel !== undefined) this.prefilledLogging.add(document.id)
    if (!pending && prefill?.environment) {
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
      draft: defaultExecuteDraft(pending ? undefined : prefill),
      unconfirmed: pending && { requestId: pending.requestId, executionId: pending.executionId, failed: pending.failed },
      activeTab: 'parameters',
      executing: false,
      scriptOpen: false,
      scriptSize: frameLimits.scriptDefault,
      presets: [],
      pendingPresetSecrets: [], presetSecrets: [],
      pendingPresetPropertySecretIds: []
    })
    if (!pending) void this.describe(document.id)
    void this.loadPresets(document.id)
    return document.id
  }

  canRefresh(id: string | undefined): boolean {
    const state = this.get(id)
    return !!state && !state.loading && !locked(state) && !this.disposed
      && this.targetBindings.matchesConnection(state.id, state.connectionId)
      && this.options.documents.get(state.id)?.connectionId === state.connectionId
      && !!this.live(state.connectionId)
  }

  refresh(id: string): void {
    if (this.canRefresh(id)) void this.describe(id)
  }

  canStop(id: string | undefined): boolean {
    const state = this.get(id)
    return !!state && state.executing && !state.cancelRequested && !this.disposed && this.execRequests.has(state.id)
  }

  /** Cancels the in-flight Execute Package request in SQL Server; the backend reports which steps completed. */
  stop(id: string): void {
    const requestId = this.execRequests.get(id)
    if (requestId && this.canStop(id)) {
      const launch = this.launches.get(requestId)
      if (launch) launch.cancelRequested = true
      this.patch(id, { cancelRequested: true })
      this.cancel([requestId])
    }
  }

  leaveUnconfirmed(id: string): void {
    const requestId = this.execRequests.get(id)
    if (!requestId || !this.get(id)?.cancelRequested) return
    this.execRequests.delete(id)
    this.patch(id, { executing: false, cancelRequested: undefined, unconfirmed: { requestId } })
  }

  /** Whether Execute can run now: loaded, connected, not executing, no missing required params, no value its parameter's type refuses, and custom logging name set when level is 100. */
  canExecute(id: string | undefined): boolean {
    const state = this.get(id)
    if (!state || !state.model || state.loading || state.error || state.stale || locked(state) || state.gone || state.disconnected || this.disposed) return false
    if (!this.bound(state) || this.options.documents.getSnapshot().busy || this.pending(state)) return false
    const referenceId = state.draft.useEnvironment ? (state.draft.referenceId ?? undefined) : undefined
    if (!environmentReady(state)) return false
    if (missingRequiredParameters(state.model, referenceId, state.draft.overrides).length > 0) return false
    if (invalidParameterValues(state.model, state.draft.overrides).size > 0) return false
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
    if (!state || locked(state)) return
    const next: ExecutePackageDraft = { ...state.draft, ...patch }
    const clearDroppedEnv = patch.useEnvironment !== undefined || patch.referenceId !== undefined
    // Turning on Environment selects the first available reference when none is picked yet.
    if (patch.useEnvironment && next.referenceId === null && state.model?.references.length) {
      this.edit(id, {
        draft: { ...next, referenceId: state.model.references[0].id },
        ...clearDroppedEnv ? { droppedPresetEnvironment: undefined } : {},
        executeError: undefined,
        scriptNotice: undefined
      })
      return
    }
    this.edit(id, {
      draft: next,
      ...clearDroppedEnv ? { droppedPresetEnvironment: undefined } : {},
      executeError: undefined,
      scriptNotice: undefined
    })
  }

  setOverride(id: string, key: string, value: string | undefined): void {
    const state = this.get(id)
    if (!state || locked(state)) return
    const next = { ...state.draft.overrides }
    if (value === undefined) delete next[key]
    else next[key] = value
    const pendingPresetSecrets = value !== undefined && value.length > 0
      ? state.pendingPresetSecrets.filter(item => item !== key)
      : state.pendingPresetSecrets
    this.edit(id, { draft: { ...state.draft, overrides: next }, pendingPresetSecrets, executeError: undefined, scriptNotice: undefined })
  }

  addPropertyOverride(id: string): void {
    const state = this.get(id)
    if (!state || locked(state) || state.draft.propertyOverrides.length >= ssisLimits.executePropertyOverrides) return
    const row: PropertyOverrideRow = { id: this.newId(), path: '', value: '', sensitive: false }
    this.edit(id, { draft: { ...state.draft, propertyOverrides: [...state.draft.propertyOverrides, row] }, executeError: undefined, scriptNotice: undefined })
  }

  updatePropertyOverride(id: string, rowId: string, patch: Partial<Omit<PropertyOverrideRow, 'id'>>): void {
    const state = this.get(id)
    if (!state || locked(state)) return
    const propertyOverrides = state.draft.propertyOverrides.map(row => row.id === rowId ? { ...row, ...patch } : row)
    const updatedRow = propertyOverrides.find(row => row.id === rowId)
    const pendingPresetPropertySecretIds = updatedRow && updatedRow.value.length > 0
      ? state.pendingPresetPropertySecretIds.filter(item => item !== rowId)
      : state.pendingPresetPropertySecretIds
    this.edit(id, { draft: { ...state.draft, propertyOverrides }, pendingPresetPropertySecretIds, executeError: undefined, scriptNotice: undefined })
  }

  removePropertyOverride(id: string, rowId: string): void {
    const state = this.get(id)
    if (!state || locked(state)) return
    const propertyOverrides = state.draft.propertyOverrides.filter(row => row.id !== rowId)
    const pendingPresetPropertySecretIds = state.pendingPresetPropertySecretIds.filter(item => item !== rowId)
    this.edit(id, { draft: { ...state.draft, propertyOverrides }, pendingPresetPropertySecretIds, executeError: undefined, scriptNotice: undefined })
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
    if (!state || !state.model || locked(state) || !environmentReady(state) || !this.options.api.saveSsisExecutePreset) return false
    const revision = this.revision(id)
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
    if (revision !== this.revision(id) || locked(current) || state.draft !== current.draft || current.disconnected || state.connectionId !== current.connectionId) {
      this.patch(id, { presets: nextPresets })
      return false
    }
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
    if (!state || !state.model || locked(state)) return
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
    this.edit(id, {
      draft: nextDraft,
      activePresetId: preset.id,
      droppedPresetEnvironment,
      pendingPresetSecrets,
      presetSecrets: pendingPresetSecrets,
      pendingPresetPropertySecretIds,
      presetNotice,
      executeError: undefined,
      scriptNotice: undefined
    })
    this.options.notify?.({ severity: presetNotice.tone === 'warning' ? 'warning' : 'info', key: 'ssis.execute.preset', message: presetNotice.text })
  }

  async deletePreset(id: string, presetId: string): Promise<boolean> {
    const state = this.get(id)
    if (!state || locked(state) || !this.options.api.deleteSsisExecutePreset) return false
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
      // A secret already answered loses its mark with the preset; one still asked for keeps it, so typing it moves nothing.
      ...current.activePresetId === presetId ? { activePresetId: undefined, presetSecrets: current.pendingPresetSecrets } : {},
      presetNotice: { tone: 'info', text }
    })
    this.options.notify?.({ severity: 'info', key: 'ssis.execute.preset', message: text })
    return true
  }

  dismissPendingPresetSecret(id: string, key: string): void {
    const state = this.get(id)
    if (!state || locked(state)) return
    if (state.pendingPresetSecrets.includes(key)) this.edit(id, { pendingPresetSecrets: state.pendingPresetSecrets.filter(item => item !== key) })
  }

  clearPendingPresetSecrets(id: string, keys: readonly string[]): void {
    const state = this.get(id)
    if (!state || locked(state) || keys.length === 0) return
    const drop = new Set(keys)
    const next = state.pendingPresetSecrets.filter(item => !drop.has(item))
    if (next.length !== state.pendingPresetSecrets.length) this.edit(id, { pendingPresetSecrets: next })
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
    if (state && !locked(state)) this.patch(id, { scriptOpen: !state.scriptOpen })
  }

  resizeScript(id: string, size: number): void {
    const state = this.get(id)
    if (!state || locked(state)) return
    const clamped = Math.min(frameLimits.scriptMaximum, Math.max(frameLimits.scriptMinimum, size))
    this.patch(id, { scriptSize: clamped })
  }

  scriptText(id: string): string {
    const state = this.get(id)
    if (!state?.model || locked(state) || this.pending(state) || !environmentReady(state)) return ''
    return buildExecutePackageScript(buildExecuteAction(state))
  }

  async deliverScript(id: string, destination: ScriptDestination): Promise<void> {
    const state = this.get(id)
    if (!state?.model || locked(state) || this.pending(state) || !environmentReady(state)) return
    const text = buildExecutePackageScript(buildExecuteAction(state))
    const safeName = state.package.replace(/\.dtsx$/i, '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'ExecutePackage'
    const notice = await deliverScript(
      { destination, text, database: catalogDatabase, connectionId: state.connectionId, fileName: `Execute-${safeName}.sql` },
      { documents: this.options.documents, files: this.options.files, api: this.options.api }
    )
    if (this.get(id)) this.patch(id, { scriptNotice: notice })
  }

  private blocked(): boolean {
    return this.options.documents.getSnapshot().busy || this.options.files.windowClosing
  }

  private bound(state: SsisExecutePackageState): boolean {
    return !!this.live(state.connectionId) && this.targetBindings.matchesConnection(state.id, state.connectionId)
      && this.options.documents.get(state.id)?.connectionId === state.connectionId
  }

  hasOtherStart(form: SsisExecutePackageState): boolean {
    return !locked(form) && !!this.pending(form)
  }

  private matches(launch: Launch, target: ExecutePackageTarget): boolean {
    return samePackage(target, launch) && (launch.targetId
      ? launch.targetId === this.options.targetIdOf?.(target.connectionId) : launch.connectionId === target.connectionId)
  }

  private reviewPending(): LaunchReview | undefined {
    const active = new Set(this.execRequests.values())
    const pending = [...this.launches.values()]
    if (!pending.length) return
    const live = this.options.connections.getSnapshot().filter(item => this.live(item.id))
    const byId = new Map(live.map(item => [item.id, item]))
    const byTarget = new Map(live.map(item => [this.options.targetIdOf?.(item.id), item]))
    const find = (item: Launch) => item.targetId ? byTarget.get(item.targetId) : byId.get(item.connectionId)
    const launch = pending.find(item => !active.has(item.requestId) && find(item)) ?? pending.find(find) ?? pending[0]
    const connection = find(launch)
    const name = displayText(`${launch.folder}/${launch.project}/${launch.package}`)
    return {
      target: `${name} on ${connection ? displayText(connection.displayName || connection.server) : launch.serverLabel}`,
      blocked: !connection ? 'offline' : active.has(launch.requestId) ? 'pending' : undefined,
      run: () => {
        if (this.disposed) return
        const { workspace, notify } = this.options
        if (!workspace.switchTo('sql') || workspace.active !== 'sql') {
          notify?.({ severity: 'warning', message: 'Switch to SQL Workbench to review starts.' })
          return
        }
        if (this.launches.get(launch.requestId) !== launch) {
          notify?.({ severity: 'info', message: 'This start was already resolved.' })
          return
        }
        const current = this.options.connections.getSnapshot().find(item => this.live(item.id) && this.matches(launch, { ...launch, connectionId: item.id }))
        if (current) this.open({ ...launch, connectionId: current.id })
        else notify?.({ severity: 'warning', message: `Reconnect to ${launch.serverLabel} with the original login to review this package start.` })
      }
    }
  }

  private notifyUnconfirmed(launch: Launch): void {
    const { requestId, executionId } = launch
    if (this.launches.get(requestId) !== launch || this.receipts(requestId).some(form => this.foreground(form.id))) return
    this.options.notify?.({
      key: `ssis.start.${requestId}`, severity: 'warning', priority: 'high',
      message: `Start unconfirmed for ${displayText(launch.package)}${executionId ? ` (#${executionId})` : ''}. Check its status before starting another execution.`,
      actions: [{ label: 'Review start', run: () => this.reviewStart(requestId) }]
    })
  }

  private reviewStart(requestId: string): void {
    if (this.disposed) return
    this.options.workspace.switchTo('sql')
    const launch = this.launches.get(requestId)
    if (!launch) {
      this.options.notify?.({ severity: 'info', message: 'This start is no longer awaiting review.' })
      return
    }
    const forms = this.receipts(requestId)
    const current = forms.find(form => this.bound(form))
    const live = this.options.connections.getSnapshot().find(connection => this.live(connection.id)
      && this.matches(launch, { ...launch, connectionId: connection.id }))
    if (current) this.options.documents.activate(current.id)
    else if (live) this.open({ ...launch, connectionId: live.id })
    else if (forms.length) this.options.documents.activate(forms[0].id)
    else this.options.notify?.({ severity: 'warning', message: 'Reconnect to the original server to review this package start.' })
  }

  private pending(target: ExecutePackageTarget): Launch | undefined {
    for (const launch of this.launches.values()) if (this.matches(launch, target)) return launch
    return undefined
  }

  foreground(id: string): boolean {
    return this.options.documents.getSnapshot().activeId === id && (this.options.foreground?.(id) ?? true)
  }

  execute(id: string): Promise<void> {
    return this.reserveAndSend(id) ?? Promise.resolve()
  }

  private reserveAndSend(id: string): Promise<void> | undefined {
    if (this.blocked() || !this.canExecute(id)) return
    const state = this.get(id)!
    const { connectionId, folder, project } = state
    const requestId = this.newId()
    const launch: Launch = {
      requestId, connectionId, generation: this.live(connectionId)!.generation, targetId: this.options.targetIdOf?.(connectionId),
      folder, project, package: state.package, serverLabel: displayText(state.serverLabel || state.server), openLiveMonitor: state.draft.openLiveMonitor
    }
    if (!this.capacity.reserve(1, () => {
      this.launches.set(requestId, launch)
      this.execRequests.set(id, requestId)
    })) {
      const review = this.capacity.review()
      this.options.notify?.({
        severity: 'warning', message: review ? `Review unresolved starts before starting more. Check ${review.target}.` : 'Wait for pending starts to complete.',
        ...review ? { actions: [{ label: 'Review starts', run: review.run }] } : {}
      })
      return
    }
    if (this.get(id) !== state || this.execRequests.get(id) !== requestId) {
      this.finishRefusal(launch, { code: 'CANCELLED', message: 'The start request changed before sending.', retryable: true })
      return
    }
    this.patch(id, { executing: true, executeError: undefined, cancelRequested: undefined })
    // Publishing can synchronously trigger a disconnect, cancellation or window close.
    if (this.blocked() || !this.bound(state) || this.execRequests.get(id) !== requestId || this.get(id)?.cancelRequested
      || this.live(connectionId)?.generation !== launch.generation) {
      this.finishRefusal(launch, { code: 'CANCELLED', message: 'The start request was canceled before sending.', retryable: true })
      return
    }
    try {
      const reply = this.options.api.executeSsis({ connectionId, requestId, action: buildExecuteAction(state) })
      return this.settle(id, launch, Promise.resolve(reply))
    } catch {
      return this.settle(id, launch, Promise.resolve({ ok: false, error: 'The request did not return a result.' }))
    }
  }

  private async settle(id: string, launch: Launch, reply: ReturnType<VariaApi['executeSsis']>): Promise<void> {
    const { requestId, connectionId } = launch
    const result = await reply.catch(() => ({ ok: false as const, error: 'No confirmation was received from SQL Server.' }))
    if (this.disposed) return
    const outcome = launchOutcome(result)
    // Prepare another releases the guard, not the in-flight reply. The promise retains only this value-free
    // launch identity. Never resolve, close or navigate away from a replacement draft.
    if (this.launches.get(requestId) !== launch) {
      if (outcome.kind === 'notStarted') {
        this.options.notify?.({ key: `ssis.start.${requestId}`, severity: 'info', message: `The earlier request did not start ${displayText(launch.package)}.` })
      } else this.reportDetached(launch, outcome.executionId, outcome.kind === 'started')
      return
    }
    if (outcome.kind === 'notStarted') {
      this.finishRefusal(launch, outcome.error)
      return
    }
    launch.executionId = outcome.executionId
    if (outcome.kind === 'started') {
      const state = this.get(id)
      const owner = state && this.execRequests.get(id) === requestId && this.bound(state) && this.live(connectionId)?.generation === launch.generation
      await this.confirm(launch, outcome.executionId, owner ? id : undefined)
      return
    }
    launch.settled = outcome.settled
    for (const form of this.receipts(requestId)) {
      this.execRequests.delete(form.id)
      this.patch(form.id, {
        executing: false, cancelRequested: undefined, executeError: outcome.error,
        unconfirmed: { requestId, executionId: launch.executionId }
      })
    }
    this.notifyUnconfirmed(launch)
  }

  private receipts(requestId: string): SsisExecutePackageState[] {
    return Object.values(this.getSnapshot().documents).filter(form =>
      this.execRequests.get(form.id) === requestId || form.unconfirmed?.requestId === requestId)
  }

  private finishRefusal(launch: Launch, error?: SsisExecuteError): void {
    this.launches.delete(launch.requestId)
    const cancelled = launch.cancelRequested && error?.code === 'CANCELLED'
    const executeError = error && cancelled ? { ...error, cancelledByUser: true as const } : error
    for (const form of this.receipts(launch.requestId)) {
      this.execRequests.delete(form.id)
      this.patch(form.id, { executing: false, cancelRequested: undefined, unconfirmed: undefined, executeError })
      if ((!form.model || form.stale) && this.canRefresh(form.id)) this.refresh(form.id)
    }
    const key = `ssis.start.${launch.requestId}`
    if (error && !cancelled) this.options.notify?.({ key, severity: 'error', message: error.message, report: { code: error.code, details: error.details } })
    else this.options.notify?.({ key, severity: 'info', message: error?.message ?? `Execution #${launch.executionId} was created but did not start. You can edit the values and try again.` })
  }

  /** Keep submitted values only for a verified terminal failure. Neither path submits another request. */
  prepareAnother(id: string, requestId: string): void {
    const state = this.get(id)
    if (!state || state.unconfirmed?.requestId !== requestId || state.unconfirmed.checking || this.blocked()
      || !this.bound(state) || [...this.execRequests.values()].includes(requestId)) return
    this.launches.delete(requestId)
    this.options.dismissNotice?.(`ssis.start.${requestId}`)
    for (const form of this.receipts(requestId)) {
      if (form.unconfirmed?.failed) {
        this.patch(form.id, { unconfirmed: undefined, executeError: undefined })
        if (!form.model || form.stale) this.refresh(form.id)
        continue
      }
      this.prefilledLogging.delete(form.id)
      this.pendingEnvironments.delete(form.id)
      this.patch(form.id, {
        unconfirmed: undefined, executeError: undefined, draft: defaultExecuteDraft(), model: undefined, edited: false,
        pendingPresetSecrets: [], presetSecrets: [], pendingPresetPropertySecretIds: [], activePresetId: undefined, presetNotice: undefined,
        droppedPresetEnvironment: undefined, scriptOpen: false, scriptNotice: undefined, activeTab: 'parameters'
      })
      if (this.canRefresh(form.id)) this.refresh(form.id)
    }
  }

  async verifyStart(id: string): Promise<void> {
    const current = this.get(id)
    const pending = current?.unconfirmed
    const launch = pending && this.launches.get(pending.requestId)
    if (!current || !pending?.executionId || pending.checking || !launch || launch.failed || !this.bound(current) || !this.matches(launch, current)) return
    const { connectionId } = current
    const generation = this.live(connectionId)!.generation
    const requestId = this.newId()
    const executionId = pending.executionId
    this.readRequests.set(id, requestId)
    this.patch(id, { unconfirmed: { ...pending, checking: true } })
    let reply: Awaited<ReturnType<VariaApi['executionSsis']>> | undefined
    try { reply = await this.options.api.executionSsis({ connectionId, requestId, executionId, verifyStart: true }) }
    catch { /* Missing evidence keeps the receipt unconfirmed. */ }
    if (this.disposed || this.readRequests.get(id) !== requestId) return
    this.readRequests.delete(id)
    const form = this.get(id)
    if (form?.unconfirmed?.requestId !== pending.requestId || this.launches.get(pending.requestId) !== launch || launch.failed) return
    if (form.connectionId === connectionId && this.bound(form) && generation === this.live(connectionId)?.generation && this.matches(launch, form)
      && reply?.ok === true && reply.value && reply.value.error === undefined && !reply.value.model) {
      const evidence = verifiedLaunch(form, executionId, reply.value.verification)
      if (evidence === 'started') {
        await this.confirm(launch, executionId, id)
        return
      }
      if (evidence === 'failed') {
        launch.failed = true
        this.options.dismissNotice?.(`ssis.start.${launch.requestId}`)
        for (const receipt of this.receipts(launch.requestId)) {
          this.patch(receipt.id, { unconfirmed: { requestId: launch.requestId, executionId, failed: true }, executeError: undefined })
        }
        return
      }
      // Created alone is insufficient. The sidecar must also have observed the start statement settle.
      if (evidence === 'created' && launch.settled && launch.executionId === executionId && ![...this.execRequests.values()].includes(launch.requestId)) {
        this.finishRefusal(launch)
        return
      }
    }
    this.patch(id, { unconfirmed: { ...pending, checked: true, checking: false } })
  }

  private async confirm(launch: Launch, executionId: number, owner?: string): Promise<void> {
    const origin = owner ? this.get(owner) : undefined
    const receipts = this.receipts(launch.requestId)
    for (const form of receipts) {
      this.execRequests.delete(form.id)
      this.patch(form.id, {
        executing: false, cancelRequested: undefined, executeError: undefined, unconfirmed: undefined,
        lastExecutionId: executionId, draft: defaultExecuteDraft(), model: undefined, scriptOpen: false
      })
    }
    this.launches.delete(launch.requestId)
    // A detached completion can update its own receipt, never a replacement draft or the user's current view.
    if (!origin || !this.bound(origin)) return this.reportDetached(launch, executionId, true)
    const { connectionId, server, serverLabel: label, folder, project } = origin
    const generation = this.live(connectionId)!.generation
    const started = { connectionId, executionId, server, label, folder, project, package: origin.package }
    try { this.options.onStarted?.(started) } catch (error) { onUnexpectedError(error) }
    let opened = false
    if (launch.openLiveMonitor && this.foreground(origin.id) && this.bound(origin) && this.options.onOpenMonitor) {
      try {
        this.options.onOpenMonitor(connectionId, executionId)
        opened = true
      } catch (error) { onUnexpectedError(error) }
    }
    if (!opened) this.notifyExecution(started, generation, launch.requestId, true)
    else this.options.dismissNotice?.(`ssis.start.${launch.requestId}`)
    if (this.get(origin.id)?.lastExecutionId === executionId) {
      try { await this.options.files.close(origin.id) } catch (error) { onUnexpectedError(error) }
    }
  }

  private reportDetached(launch: Launch, executionId: number | undefined, confirmed: boolean): void {
    const connection = this.live(launch.connectionId)
    if (executionId && connection && connection.generation === launch.generation && this.matches(launch, launch)) {
      const started = {
        connectionId: connection.id, server: connection.server, label: connection.displayName || connection.server,
        folder: launch.folder, project: launch.project, package: launch.package, executionId
      }
      if (confirmed) {
        try { this.options.onStarted?.(started) } catch (error) { onUnexpectedError(error) }
      }
      this.notifyExecution(started, launch.generation, launch.requestId, confirmed)
    } else {
      const name = displayText(launch.package)
      const outcome = confirmed ? `${name} started as execution #${executionId}.`
        : `Start unconfirmed for ${name}${executionId ? ` (#${executionId})` : ''}.`
      this.options.notify?.({ key: `ssis.start.${launch.requestId}`, severity: confirmed ? 'info' : 'warning', message: `${outcome} Check Operations on the original server.` })
    }
  }

  private notifyExecution(started: StartedExecution, generation: number, requestId: string, confirmed: boolean): void {
    const { connectionId, executionId } = started
    const targetId = this.options.targetIdOf?.(connectionId)
    this.options.notify?.({
      key: `ssis.start.${requestId}`, severity: confirmed ? 'success' : 'warning',
      message: confirmed ? `${displayText(started.package)} started as execution #${executionId} on ${displayText(started.label)}.`
        : `Start unconfirmed for ${displayText(started.package)} (#${executionId}) on ${displayText(started.label)}. Check the earlier request before starting again.`,
      actions: [{ label: 'View run', run: () => {
        if (this.disposed || this.live(connectionId)?.generation !== generation || targetId !== this.options.targetIdOf?.(connectionId)) {
          this.options.notify?.({ severity: 'warning', message: 'Reconnect to the original server and check Operations.' })
          return
        }
        this.options.onOpenMonitor?.(connectionId, executionId, true)
      } }]
    })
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
      this.patch(id, { loading: false, model, stale: false, error: undefined, gone: false, loadedAt: this.now(), draft: nextDraft, pendingPresetSecrets })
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
      next = { ...next, useEnvironment: true, referenceId: matched?.id ?? null }
    }
    if (next.referenceId !== null && !model.references.some(ref => ref.id === next.referenceId)) {
      // A refresh must never substitute a different environment, even when only one remains.
      next = { ...next, referenceId: null }
    }
    return next
  }

  // --- CustomDocumentProvider ------------------------------------------------------------------------------------------

  save(): Promise<boolean> { return Promise.resolve(true) }
  canClose(id: string): string | undefined {
    return this.get(id)?.executing ? 'A package start is pending. Wait for the result or cancel the start request first.' : undefined
  }
  revision(id: string): number { return this.revisions.get(id) ?? 0 }
  focus(id: string): void { this.options.focus?.(id) }
  follows(_id: string, _server: string): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId) }

  closed(id: string): void {
    const readId = this.readRequests.get(id)
    this.readRequests.delete(id)
    if (readId) this.cancel([readId])
    this.revisions.delete(id)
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
    this.launches.clear()
    this.revisions.clear()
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
    this.documentsChanged()
  }

  private documentsChanged(): void {
    for (const state of Object.values(this.getSnapshot().documents)) {
      const { id } = state
      const next = this.options.documents.get(id)?.connectionId
      const connection = next && this.targetBindings.matchesConnection(id, next) ? this.live(next) : undefined
      const requestId = this.execRequests.get(id)
      const launch = requestId && this.launches.get(requestId)
      const rebound = connection && connection.id !== state.connectionId
      const lost = launch && connection?.generation !== launch.generation
      if (!rebound && !lost && !!connection === !state.disconnected) continue
      const read = this.readRequests.get(id)
      this.readRequests.delete(id)
      if (read) this.cancel([read])
      this.execRequests.delete(id)
      this.patch(id, {
        loading: false, disconnected: !connection, stale: true,
        ...connection ? { connectionId: connection.id, server: connection.server, serverLabel: connection.displayName || connection.server } : {},
        ...requestId ? {
          executing: false, cancelRequested: undefined, executeError: this.lostDuringExecute, unconfirmed: { requestId }
        } : state.unconfirmed ? { unconfirmed: { ...state.unconfirmed, checking: false } } : {}
      })
      if (launch) this.notifyUnconfirmed(launch)
      if (connection && this.canRefresh(id)) this.refresh(id)
    }
  }

  private live(connectionId: string): LiveConnection | undefined {
    return this.options.connections.getSnapshot().find(connection => connection.id === connectionId && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected'))
  }

  /** Only direct changes to form values make a draft user-edited. Describe and Re-run populate untouched drafts. */
  private edit(id: string, patch: Partial<SsisExecutePackageState>): void {
    this.patch(id, { ...patch, edited: true })
  }

  private patch(id: string, patch: Partial<SsisExecutePackageState>): void {
    const state = this.get(id)
    if (!state || this.disposed) return
    const next = { ...state, ...patch } as SsisExecutePackageState & Record<string, unknown>
    for (const key of Object.keys(patch)) if (next[key] === undefined) delete next[key]
    this.put(next as SsisExecutePackageState, patch.edited === true)
  }

  private put(state: SsisExecutePackageState, userEdit = false): void {
    const old = this.get(state.id)
    if (userEdit || old?.executing !== state.executing || old.unconfirmed?.requestId !== state.unconfirmed?.requestId
      || old.unconfirmed?.executionId !== state.unconfirmed?.executionId || old.unconfirmed?.failed !== state.unconfirmed?.failed
      || old.lastExecutionId !== state.lastExecutionId) {
      this.revisions.set(state.id, this.revision(state.id) + 1)
    }
    this.publish({ documents: { ...this.getSnapshot().documents, [state.id]: state } })
  }

  private cancel(ids: readonly string[]): void {
    for (let start = 0; start < ids.length; start += ssisLimits.cancelIds) {
      try { void this.options.api.cancelSsis(ids.slice(start, start + ssisLimits.cancelIds)).then(result => { if (!result.ok) onUnexpectedError(new Error(result.error)) }, onUnexpectedError) } catch (failure) { onUnexpectedError(failure) }
    }
  }
}
