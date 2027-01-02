import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { ApiResult, SsisStudioApi } from '../../../../shared/contracts'
import type {
  ScriptLangDiagnosticItem,
  SsisScriptEditorFile,
  SsisScriptEditorSession,
  SsisScriptTierABuildOutcome
} from '../../../../shared/ssis-studio/script-lang'
import type { SsisScriptContract, SsisScriptScanContractView } from '../../../../shared/ssis-studio/scripts'
import type { Disposable } from '../../core/types'
import type { SsisDirtyDocument } from '../../services/files'

export type ScriptStoreApi = Pick<
  SsisStudioApi,
  | 'updateScriptDocument'
  | 'saveScriptFile'
  | 'scriptDiagnostics'
  | 'scriptComplete'
  | 'scriptHover'
  | 'scriptDefinition'
  | 'buildScriptTierA'
  | 'buildScriptTierB'
  | 'setScriptTier'
  | 'closeScriptSession'
  | 'scanScriptContract'
  | 'updateScriptBindings'
  | 'detachSharedScript'
> & {
  readonly openScript?: SsisStudioApi['openScript']
  readonly confirmClose?: (name: string) => Promise<ApiResult<'save' | 'discard' | 'cancel'>>
}

export interface ScriptSessionStoreHost {
  readonly monaco: typeof Monaco
  readonly api?: ScriptStoreApi
  readonly registerDirtyDocument: (doc: SsisDirtyDocument, onSave: () => Promise<boolean>) => Disposable
  readonly markDocumentClean?: (id: string) => void
  readonly getModelOptions?: () => Monaco.editor.ITextModelUpdateOptions
}

export interface DurableScriptSession {
  /** Display only. An Explorer source folder does not authorize package operations. */
  observedPackageId?: string | null
  readonly key: string
  session: SsisScriptEditorSession
  api?: ScriptStoreApi
  readonly models: Map<string, Monaco.editor.ITextModel>
  readonly viewStates: Map<string, Monaco.editor.ICodeEditorViewState | null>
  readonly fileByKey: Map<string, SsisScriptEditorFile>
  readonly savedText: Map<string, string>
  readonly syncedText: Map<string, string>
  readonly fileSyncSeq: Map<string, number>
  readonly lastSyncedSeq: Map<string, number>
  readonly dirtyKeys: Set<string>
  readonly dirtyRevisions: Map<string, number>
  readonly dirtyDisposers: Map<string, Disposable>
  readonly contentListeners: Map<string, Monaco.IDisposable>
  readonly debounceTimers: Map<string, ReturnType<typeof setTimeout>>
  readonly fileOpChains: Map<string, Promise<void>>
  activeFileKey: string
  diagnostics: readonly ScriptLangDiagnosticItem[]
  diagnosticsTruncated: boolean
  diagnosticsLoading: boolean
  diagnosticsLoaded: boolean
  diagEpoch: number
  buildOutcome: SsisScriptTierABuildOutcome | null
  contractScan: SsisScriptScanContractView | null
  inspectorOpen: boolean
  bottomTab: 'problems' | 'build'
  statusMessage: string
  savingCount: number
  disposed: boolean
}

export interface EnsureScriptSessionOptions {
  readonly api?: ScriptStoreApi
  readonly initialDiagnostics?: readonly ScriptLangDiagnosticItem[]
  readonly initialBuildOutcome?: SsisScriptTierABuildOutcome | null
  readonly initialActiveFileKey?: string
  readonly initialContractScan?: SsisScriptScanContractView | null
  readonly inspectorOpen?: boolean
  readonly silent?: boolean
}

export const scriptDiagnosticsOwner = 'varia-ssis-roslyn'

export function normalizeScriptSourcePath(sourcePath: string): string {
  return sourcePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

export function scriptSessionKey(projectId: string, sourcePath: string): string {
  return `${projectId}::${normalizeScriptSourcePath(sourcePath).toLowerCase()}`
}

export function scriptFileKey(projectId: string, relativePath: string): string {
  return `${projectId}::${relativePath}`
}

export function scriptModelUriString(scriptKey: string, projectId: string, relativePath: string): string {
  const safePath = relativePath.replace(/^\/+/, '')
  return `inmemory://ssis-script/${encodeURIComponent(scriptKey)}/${encodeURIComponent(projectId)}/${safePath}`
}

export function scriptModelUriPrefix(scriptKey: string): string {
  return `inmemory://ssis-script/${encodeURIComponent(scriptKey)}/`
}

export function mapMarkerSeverity(
  monaco: typeof Monaco,
  severity: ScriptLangDiagnosticItem['severity']
): Monaco.MarkerSeverity {
  if (severity === 'error') return monaco.MarkerSeverity.Error
  if (severity === 'warning') return monaco.MarkerSeverity.Warning
  return monaco.MarkerSeverity.Info
}

export function defaultFileKeyFor(session: SsisScriptEditorSession, initialActiveFileKey?: string): string {
  if (initialActiveFileKey) {
    const match = session.files.find(f => scriptFileKey(f.projectId, f.relativePath) === initialActiveFileKey)
    if (match) return scriptFileKey(match.projectId, match.relativePath)
  }
  const preferred = session.files.find(f => !f.isSharedLibrary && !f.readOnly && f.language === 'csharp')
    ?? session.files[0]
  return preferred ? scriptFileKey(preferred.projectId, preferred.relativePath) : ''
}

/** Whether the Binding Contract panel has anything to show; it opens by itself only then, because it takes half the code's width. */
export function contractHasSlots(contract: SsisScriptContract | undefined): boolean {
  return !!contract && [contract.inputs, contract.outputs, contract.inputColumns, contract.outputColumns].some(slots => slots.length > 0)
}

export function createDurableScriptSession(
  key: string,
  session: SsisScriptEditorSession,
  options?: EnsureScriptSessionOptions
): DurableScriptSession {
  return {
    key,
    session,
    ...(options?.api ? { api: options.api } : {}),
    models: new Map(),
    viewStates: new Map(),
    fileByKey: new Map(),
    savedText: new Map(),
    syncedText: new Map(),
    fileSyncSeq: new Map(),
    lastSyncedSeq: new Map(),
    dirtyKeys: new Set(),
    dirtyRevisions: new Map(),
    dirtyDisposers: new Map(),
    contentListeners: new Map(),
    debounceTimers: new Map(),
    fileOpChains: new Map(),
    activeFileKey: defaultFileKeyFor(session, options?.initialActiveFileKey),
    diagnostics: options?.initialDiagnostics ?? [],
    diagnosticsTruncated: false,
    diagnosticsLoading: false,
    diagnosticsLoaded: Boolean(options?.initialDiagnostics && options.initialDiagnostics.length > 0),
    diagEpoch: 0,
    buildOutcome: options?.initialBuildOutcome ?? null,
    contractScan: options?.initialContractScan ?? null,
    inspectorOpen: Boolean(options?.inspectorOpen ?? contractHasSlots(options?.initialContractScan?.contract)),
    bottomTab: options?.initialBuildOutcome ? 'build' : 'problems',
    statusMessage: '',
    savingCount: 0,
    disposed: false
  }
}

export function applyScriptDiagnosticMarkers(
  monaco: typeof Monaco,
  models: ReadonlyMap<string, Monaco.editor.ITextModel>,
  items: readonly ScriptLangDiagnosticItem[]
): void {
  const grouped = new Map<string, Monaco.editor.IMarkerData[]>()
  for (const item of items) {
    const fKey = scriptFileKey(item.projectId, item.relativePath)
    const list = grouped.get(fKey) ?? []
    list.push({
      severity: mapMarkerSeverity(monaco, item.severity),
      code: item.id,
      message: item.message,
      startLineNumber: Math.max(1, item.startLine),
      startColumn: Math.max(1, item.startColumn),
      endLineNumber: Math.max(1, item.endLine),
      endColumn: Math.max(1, item.endColumn)
    })
    grouped.set(fKey, list)
  }
  for (const [fKey, model] of models.entries()) {
    if (model.isDisposed?.()) continue
    monaco.editor.setModelMarkers(model, scriptDiagnosticsOwner, grouped.get(fKey) ?? [])
  }
}

export function disposeRemovedScriptModel(
  monaco: typeof Monaco,
  record: DurableScriptSession,
  fKey: string,
  model: Monaco.editor.ITextModel,
  sessionId: string,
  markDocumentClean?: (id: string) => void
): void {
  const timer = record.debounceTimers.get(fKey)
  if (timer !== undefined) {
    clearTimeout(timer)
    record.debounceTimers.delete(fKey)
  }
  record.contentListeners.get(fKey)?.dispose()
  record.contentListeners.delete(fKey)
  record.dirtyDisposers.get(fKey)?.dispose()
  record.dirtyDisposers.delete(fKey)
  record.dirtyKeys.delete(fKey)
  markDocumentClean?.(`ssis-script:${sessionId}:${fKey}`)
  if (!model.isDisposed?.()) {
    monaco.editor.setModelMarkers(model, scriptDiagnosticsOwner, [])
    model.dispose()
  }
  record.models.delete(fKey)
  record.viewStates.delete(fKey)
  record.savedText.delete(fKey)
  record.syncedText.delete(fKey)
  record.fileSyncSeq.delete(fKey)
  record.lastSyncedSeq.delete(fKey)
  record.dirtyRevisions.delete(fKey)
}

export function disposeAllScriptRecordResources(
  monaco: typeof Monaco,
  record: DurableScriptSession,
  markDocumentClean?: (id: string) => void
): void {
  const sessionId = record.session.sessionId
  for (const timer of record.debounceTimers.values()) clearTimeout(timer)
  record.debounceTimers.clear()
  record.fileOpChains.clear()
  for (const listener of record.contentListeners.values()) listener.dispose()
  record.contentListeners.clear()
  for (const [fKey, disposer] of record.dirtyDisposers.entries()) {
    disposer.dispose()
    markDocumentClean?.(`ssis-script:${sessionId}:${fKey}`)
  }
  record.dirtyDisposers.clear()
  record.dirtyKeys.clear()
  for (const model of record.models.values()) {
    if (!model.isDisposed?.()) {
      monaco.editor.setModelMarkers(model, scriptDiagnosticsOwner, [])
      model.dispose()
    }
  }
  record.models.clear()
  record.viewStates.clear()
}

export function enqueueScriptFileOp<T>(
  record: DurableScriptSession,
  fKey: string,
  fn: () => Promise<T>
): Promise<T> {
  const prev = record.fileOpChains.get(fKey) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(fn)
  const tail = run.then(() => undefined, () => undefined)
  record.fileOpChains.set(fKey, tail)
  void tail.finally(() => {
    if (record.fileOpChains.get(fKey) === tail) {
      record.fileOpChains.delete(fKey)
    }
  })
  return run
}
