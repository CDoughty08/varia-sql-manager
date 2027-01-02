import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type {
  ScriptLangDiagnosticItem,
  SsisScriptEditorFile,
  SsisScriptEditorSession,
  SsisScriptTierABuildOutcome
} from '../../../../shared/ssis-studio/script-lang'
import type { SsisScriptScanContractView } from '../../../../shared/ssis-studio/scripts'
import type { Disposable } from '../../core/types'
import {
  applyScriptDiagnosticMarkers,
  createDurableScriptSession,
  defaultFileKeyFor,
  disposeAllScriptRecordResources,
  disposeRemovedScriptModel,
  enqueueScriptFileOp,
  normalizeScriptSourcePath,
  scriptDiagnosticsOwner,
  scriptFileKey,
  scriptModelUriPrefix,
  scriptModelUriString,
  scriptSessionKey,
  type DurableScriptSession,
  type EnsureScriptSessionOptions,
  type ScriptSessionStoreHost,
  type ScriptStoreApi
} from './script-session-types'

export {
  normalizeScriptSourcePath,
  scriptDiagnosticsOwner,
  scriptFileKey,
  scriptModelUriPrefix,
  scriptModelUriString,
  scriptSessionKey,
  type DurableScriptSession,
  type EnsureScriptSessionOptions,
  type ScriptSessionStoreHost,
  type ScriptStoreApi
}

const editDebounceMs = 180

/**
 * Durable multi-script session store keyed by stable `(projectId, normalizedSourcePath)`.
 * Owns Monaco `ITextModel` instances, view states, diagnostics, build outcomes, dirty save callbacks,
 * and active Monaco editor registration (`workbench.ts` Ctrl+K chord recognition) across React unmounts.
 * Switching Tier A <-> Tier B updates `sessionId` in place without losing the tab, models, or undo stack.
 */
export class ScriptSessionStore implements Disposable {
  private readonly sessions = new Map<string, DurableScriptSession>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly activeEditors = new Set<Monaco.editor.IStandaloneCodeEditor>()
  private disposed = false

  constructor(private readonly host: ScriptSessionStoreHost) {}

  get size(): number {
    return this.sessions.size
  }

  get(key: string): DurableScriptSession | undefined {
    return this.sessions.get(key)
  }

  has(key: string): boolean {
    return this.sessions.has(key)
  }

  listKeys(): readonly string[] {
    return [...this.sessions.keys()]
  }

  findBySessionId(sessionId: string): DurableScriptSession | undefined {
    for (const record of this.sessions.values()) {
      if (record.session.sessionId === sessionId) return record
    }
    return undefined
  }

  subscribe(key: string, listener: () => void): () => void {
    let set = this.listeners.get(key)
    if (!set) {
      set = new Set()
      this.listeners.set(key, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) this.listeners.delete(key)
    }
  }

  notify(key: string): void {
    const set = this.listeners.get(key)
    if (!set) return
    for (const listener of [...set]) listener()
  }

  registerEditor(editor: Monaco.editor.IStandaloneCodeEditor): Disposable {
    this.activeEditors.add(editor)
    return {
      dispose: () => {
        this.activeEditors.delete(editor)
      }
    }
  }

  hasEditorTextFocus(activeDoc?: Document | null): boolean {
    for (const editor of this.activeEditors) {
      const containerDoc = editor.getContainerDomNode?.()?.ownerDocument
      if (activeDoc && containerDoc && containerDoc !== activeDoc) continue
      if (editor.hasTextFocus?.()) return true
    }
    return false
  }

  containsTarget(target: Node): boolean {
    for (const editor of this.activeEditors) {
      if (editor.getContainerDomNode?.()?.contains(target)) return true
    }
    return false
  }

  focusEditorIn(container: Element): boolean {
    for (const editor of this.activeEditors) {
      const node = editor.getContainerDomNode?.()
      if (node && container.contains(node)) {
        editor.focus?.()
        return true
      }
    }
    return false
  }

  private resolveApi(record: DurableScriptSession, override?: ScriptStoreApi): ScriptStoreApi | undefined {
    return override ?? record.api ?? this.host.api
  }

  private applyModelSettings(model: Monaco.editor.ITextModel): void {
    if (!this.host.getModelOptions || model.isDisposed?.() || typeof model.updateOptions !== 'function') return
    model.updateOptions(this.host.getModelOptions())
  }

  applyModelSettingsAll(): void {
    for (const record of this.sessions.values()) {
      for (const model of record.models.values()) {
        this.applyModelSettings(model)
      }
    }
  }

  private attachContentListener(record: DurableScriptSession, fKey: string, file: SsisScriptEditorFile, model: Monaco.editor.ITextModel): void {
    record.contentListeners.get(fKey)?.dispose()
    record.contentListeners.delete(fKey)
    if (file.readOnly) return
    const disposable = model.onDidChangeContent(() => {
      if (this.disposed || record.disposed) return
      const text = model.getValue()
      const isDirty = text !== (record.savedText.get(fKey) ?? '')
      this.setFileDirtyState(record, fKey, isDirty)
      if (file.language !== 'csharp') return
      const existingTimer = record.debounceTimers.get(fKey)
      if (existingTimer !== undefined) clearTimeout(existingTimer)
      if (!isDirty && record.syncedText.get(fKey) === text) return
      record.debounceTimers.set(fKey, setTimeout(() => {
        record.debounceTimers.delete(fKey)
        void this.flushPendingUpdate(record.key, fKey, true)
      }, editDebounceMs))
    })
    record.contentListeners.set(fKey, disposable)
  }

  private dirtyDocId(record: DurableScriptSession, fKey: string): string {
    return `ssis-script:${record.session.sessionId}:${fKey}`
  }

  private setFileDirtyState(record: DurableScriptSession, fKey: string, dirty: boolean): void {
    const file = record.fileByKey.get(fKey)
    const had = record.dirtyKeys.has(fKey)
    if (dirty) record.dirtyKeys.add(fKey)
    else record.dirtyKeys.delete(fKey)

    if (dirty && file) {
      const rev = (record.dirtyRevisions.get(fKey) ?? 0) + 1
      record.dirtyRevisions.set(fKey, rev)
      record.dirtyDisposers.get(fKey)?.dispose()
      const docId = this.dirtyDocId(record, fKey)
      const disposer = this.host.registerDirtyDocument(
        {
          id: docId,
          projectId: record.session.projectId,
          scriptFile: {
            path: file.isSharedLibrary ? file.displayPath : `${record.session.sourcePath}/${file.relativePath}`,
            shared: file.isSharedLibrary || !!record.session.isLinked
          },
          name: `${record.session.scriptName}/${file.relativePath}`,
          revision: rev
        },
        () => this.saveFile(record.key, fKey, undefined, rev)
      )
      record.dirtyDisposers.set(fKey, disposer)
    } else {
      record.dirtyDisposers.get(fKey)?.dispose()
      record.dirtyDisposers.delete(fKey)
      this.host.markDocumentClean?.(this.dirtyDocId(record, fKey))
    }

    if (had !== dirty || dirty) {
      this.notify(record.key)
    }
  }

  private reconcileModels(record: DurableScriptSession, session: SsisScriptEditorSession, previousSessionId?: string): void {
    const monaco = this.host.monaco
    const nextFileMap = new Map<string, SsisScriptEditorFile>()
    for (const file of session.files) {
      nextFileMap.set(scriptFileKey(file.projectId, file.relativePath), file)
    }
    record.fileByKey.clear()
    for (const [k, f] of nextFileMap.entries()) record.fileByKey.set(k, f)

    // Dispose models removed from session.files.
    const cleanSessionId = previousSessionId ?? record.session.sessionId
    for (const [fKey, model] of [...record.models.entries()]) {
      if (!nextFileMap.has(fKey)) {
        disposeRemovedScriptModel(monaco, record, fKey, model, cleanSessionId, this.host.markDocumentClean)
      }
    }

    // Create missing models or update clean existing models in place (preserving Monaco undo stack).
    for (const file of session.files) {
      const fKey = scriptFileKey(file.projectId, file.relativePath)
      let model = record.models.get(fKey)
      if (!model || model.isDisposed?.()) {
        const uri = monaco.Uri.parse(scriptModelUriString(record.key, file.projectId, file.relativePath))
        const existing = monaco.editor.getModel(uri)
        model = existing ?? monaco.editor.createModel(file.content, file.language, uri)
        if (existing && existing.getValue() !== file.content) existing.setValue(file.content)
        this.applyModelSettings(model)
        record.models.set(fKey, model)
        record.savedText.set(fKey, file.content)
        record.syncedText.set(fKey, file.content)
        this.attachContentListener(record, fKey, file, model)
      } else {
        if (!record.dirtyKeys.has(fKey) && model.getValue() !== file.content) {
          record.savedText.set(fKey, file.content)
          record.syncedText.set(fKey, file.content)
          model.setValue(file.content)
        }
        this.attachContentListener(record, fKey, file, model)
      }
    }

    // Re-key dirty registrations and resync dirty buffers if sessionId changed (e.g., Tier A <-> Tier B switch).
    if (previousSessionId && previousSessionId !== session.sessionId) {
      // A new Roslyn project has different references and generated files. Invalidate even an
      // in-flight clean result before the editor asks for diagnostics on this session.
      record.diagEpoch++
      record.diagnostics = []
      record.diagnosticsLoaded = false
      record.diagnosticsLoading = false
      record.diagnosticsTruncated = false
      this.applyDiagnosticsMarkers(record.key, [])
      for (const fKey of [...record.dirtyKeys]) {
        const file = record.fileByKey.get(fKey)
        record.dirtyDisposers.get(fKey)?.dispose()
        record.dirtyDisposers.delete(fKey)
        this.host.markDocumentClean?.(`ssis-script:${previousSessionId}:${fKey}`)
        if (file) {
          this.setFileDirtyState(record, fKey, true)
          if (file.language === 'csharp' && !file.readOnly) {
            record.syncedText.set(fKey, file.content)
            void this.flushPendingUpdate(record.key, fKey, true)
          }
        }
      }
    }

    if (!nextFileMap.has(record.activeFileKey)) {
      record.activeFileKey = defaultFileKeyFor(session)
    }
  }

  ensureSession(session: SsisScriptEditorSession, options?: EnsureScriptSessionOptions): DurableScriptSession {
    const key = scriptSessionKey(session.projectId, session.sourcePath)
    const existing = this.sessions.get(key)
    if (existing && !existing.disposed) {
      if (options?.api) existing.api = options.api
      const prevSessionId = existing.session.sessionId
      if (existing.session !== session) {
        existing.session = session
        this.reconcileModels(existing, session, prevSessionId)
      }
      if (options?.initialDiagnostics && options.initialDiagnostics.length > 0 && existing.diagnostics.length === 0) {
        existing.diagnostics = options.initialDiagnostics
        existing.diagnosticsLoaded = true
        this.applyDiagnosticsMarkers(key, options.initialDiagnostics)
      }
      if (options?.initialBuildOutcome !== undefined && options.initialBuildOutcome !== null && existing.buildOutcome === null) {
        existing.buildOutcome = options.initialBuildOutcome
      }
      if (options?.initialContractScan && !existing.contractScan) {
        existing.contractScan = options.initialContractScan
      }
      if (!options?.silent) this.notify(key)
      return existing
    }

    const record = createDurableScriptSession(key, session, options)
    this.sessions.set(key, record)
    this.reconcileModels(record, session)
    if (record.diagnostics.length > 0) {
      this.applyDiagnosticsMarkers(key, record.diagnostics)
    }
    return record
  }

  /**
   * Updates an open script session in place (e.g., Tier A <-> Tier B switch minting a new Roslyn `sessionId`)
   * without changing its stable `(projectId, normalizedSourcePath)` key or disposing its Monaco `ITextModel`s.
   */
  updateSessionInPlace(key: string, nextSession: SsisScriptEditorSession, options?: { readonly api?: ScriptStoreApi }): DurableScriptSession {
    const existing = this.sessions.get(key)
    if (!existing || existing.disposed) {
      return this.ensureSession(nextSession, options)
    }
    if (options?.api) existing.api = options.api
    const prevSessionId = existing.session.sessionId
    existing.session = nextSession
    this.reconcileModels(existing, nextSession, prevSessionId)
    this.notify(key)
    return existing
  }

  /**
   * Re-keys a session in place when a linked shared script detaches to a new package-local `sourcePath`.
   * Preserves existing entry cleanly while disposing old models/dirty state before hydrating the detached copy.
   */
  rekeyDetachedSession(oldKey: string, nextSession: SsisScriptEditorSession): DurableScriptSession {
    const oldRecord = this.sessions.get(oldKey)
    const api = oldRecord?.api
    if (oldRecord) {
      this.disposeSession(oldKey, { closeMainSession: false })
    }
    return this.ensureSession(nextSession, { ...(api ? { api } : {}) })
  }

  updateTrustForProject(projectId: string, trusted: boolean): void {
    for (const record of this.sessions.values()) {
      if (record.session.projectId === projectId && record.session.trusted !== trusted) {
        record.session = { ...record.session, trusted }
        this.notify(record.key)
      }
    }
  }

  getDirtyDocIds(key: string): readonly string[] {
    const record = this.sessions.get(key)
    if (!record || record.disposed) return []
    return [...record.dirtyKeys].map(fKey => this.dirtyDocId(record, fKey))
  }

  isDirty(key: string): boolean {
    const record = this.sessions.get(key)
    return Boolean(record && !record.disposed && record.dirtyKeys.size > 0)
  }

  applyDiagnosticsMarkers(key: string, items: readonly ScriptLangDiagnosticItem[]): void {
    const record = this.sessions.get(key)
    if (!record || record.disposed) return
    applyScriptDiagnosticMarkers(this.host.monaco, record.models, items)
  }

  async refreshDiagnostics(key: string, apiOverride?: ScriptStoreApi): Promise<void> {
    const record = this.sessions.get(key)
    if (!record || record.disposed) return
    const api = this.resolveApi(record, apiOverride)
    if (!api?.scriptDiagnostics) return
    const epoch = ++record.diagEpoch
    record.diagnosticsLoading = true
    this.notify(key)
    try {
      const result = await api.scriptDiagnostics({ sessionId: record.session.sessionId })
      if (this.disposed || record.disposed || epoch !== record.diagEpoch) return
      if (result.ok) {
        record.diagnostics = result.value.items
        record.diagnosticsTruncated = result.value.truncated
        record.diagnosticsLoaded = true
        this.applyDiagnosticsMarkers(key, result.value.items)
      }
    } finally {
      if (!this.disposed && !record.disposed && epoch === record.diagEpoch) {
        record.diagnosticsLoading = false
        this.notify(key)
      }
    }
  }

  private enqueueFileOp<T>(record: DurableScriptSession, fKey: string, fn: () => Promise<T>): Promise<T> {
    return enqueueScriptFileOp(record, fKey, fn)
  }

  async flushPendingUpdate(key: string, fKey: string, triggerDiagnostics = false, apiOverride?: ScriptStoreApi): Promise<void> {
    const record = this.sessions.get(key)
    if (!record || record.disposed) return
    const timer = record.debounceTimers.get(fKey)
    if (timer !== undefined) {
      clearTimeout(timer)
      record.debounceTimers.delete(fKey)
    }
    await this.enqueueFileOp(record, fKey, async () => {
      if (this.disposed || record.disposed) return
      const file = record.fileByKey.get(fKey)
      const model = record.models.get(fKey)
      const updateScriptDocument = this.resolveApi(record, apiOverride)?.updateScriptDocument
      if (!file || file.readOnly || file.language !== 'csharp' || !model || model.isDisposed?.() || !updateScriptDocument) {
        return
      }
      const currentText = model.getValue()
      if (record.syncedText.get(fKey) === currentText) return
      const opSeq = (record.fileSyncSeq.get(fKey) ?? 0) + 1
      record.fileSyncSeq.set(fKey, opSeq)
      const updated = await updateScriptDocument({
        sessionId: record.session.sessionId,
        projectId: file.projectId,
        relativePath: file.relativePath,
        content: currentText
      })
      if (this.disposed || record.disposed) return
      if (updated.ok) {
        if ((record.lastSyncedSeq.get(fKey) ?? 0) < opSeq) {
          record.lastSyncedSeq.set(fKey, opSeq)
          record.syncedText.set(fKey, currentText)
        }
        if (triggerDiagnostics) {
          await this.refreshDiagnostics(key, apiOverride)
        }
      }
    })
  }

  async saveFile(key: string, fKey: string, apiOverride?: ScriptStoreApi, expectedRevision?: number): Promise<boolean> {
    const record = this.sessions.get(key)
    if (!record || record.disposed) return expectedRevision === undefined
    const timer = record.debounceTimers.get(fKey)
    if (timer !== undefined) {
      clearTimeout(timer)
      record.debounceTimers.delete(fKey)
    }
    return this.enqueueFileOp(record, fKey, async () => {
      if (this.disposed || record.disposed) return expectedRevision === undefined
      const file = record.fileByKey.get(fKey)
      const model = record.models.get(fKey)
      const saveScriptFile = this.resolveApi(record, apiOverride)?.saveScriptFile
      if (!file || file.readOnly || !model || model.isDisposed?.() || !saveScriptFile) return !record.dirtyKeys.has(fKey)
      // A confirmation may have been followed by another edit while an earlier file operation drained.
      if (expectedRevision !== undefined && (!record.dirtyKeys.has(fKey) || record.dirtyRevisions.get(fKey) !== expectedRevision)) return false
      record.savingCount += 1
      this.notify(key)
      try {
        const content = model.getValue()
        const opSeq = (record.fileSyncSeq.get(fKey) ?? 0) + 1
        record.fileSyncSeq.set(fKey, opSeq)
        const res = await saveScriptFile({
          sessionId: record.session.sessionId,
          projectId: file.projectId,
          relativePath: file.relativePath,
          content
        })
        if (this.disposed || record.disposed) return expectedRevision === undefined && res.ok
        if (!res.ok) {
          record.statusMessage = res.error
          this.notify(key)
          return false
        }
        record.savedText.set(fKey, content)
        if ((record.lastSyncedSeq.get(fKey) ?? 0) < opSeq) {
          record.lastSyncedSeq.set(fKey, opSeq)
          record.syncedText.set(fKey, content)
        }
        if (!model.isDisposed?.() && model.getValue() === content) {
          record.dirtyKeys.delete(fKey)
          record.dirtyDisposers.get(fKey)?.dispose()
          record.dirtyDisposers.delete(fKey)
          this.host.markDocumentClean?.(this.dirtyDocId(record, fKey))
        } else if (!model.isDisposed?.() && !record.dirtyKeys.has(fKey)) {
          // Undo to the old saved text during the write leaves it different from what was just saved.
          this.setFileDirtyState(record, fKey, true)
        }
        record.statusMessage = `Saved ${file.relativePath}`
        this.notify(key)
        void this.refreshDiagnostics(key, apiOverride)
        return true
      } finally {
        record.savingCount = Math.max(0, record.savingCount - 1)
        if (!this.disposed && !record.disposed) this.notify(key)
      }
    })
  }

  async saveAllDirty(key: string, apiOverride?: ScriptStoreApi): Promise<boolean> {
    const record = this.sessions.get(key)
    if (!record || record.disposed) return true
    for (const fKey of [...record.dirtyKeys]) {
      const ok = await this.saveFile(key, fKey, apiOverride)
      if (!ok) return false
    }
    return true
  }

  saveViewState(key: string, fKey: string, viewState: Monaco.editor.ICodeEditorViewState | null): void {
    const record = this.sessions.get(key)
    if (!record || record.disposed || !fKey) return
    record.viewStates.set(fKey, viewState)
  }

  getViewState(key: string, fKey: string): Monaco.editor.ICodeEditorViewState | null {
    return this.sessions.get(key)?.viewStates.get(fKey) ?? null
  }

  setActiveFileKey(key: string, fKey: string): void {
    const record = this.sessions.get(key)
    if (!record || record.disposed || record.activeFileKey === fKey) return
    record.activeFileKey = fKey
    this.notify(key)
  }

  setBuildOutcome(key: string, outcome: SsisScriptTierABuildOutcome | null): void {
    const record = this.sessions.get(key)
    if (!record || record.disposed) return
    record.buildOutcome = outcome
    this.notify(key)
  }

  setContractScan(key: string, scan: SsisScriptScanContractView | null): void {
    const record = this.sessions.get(key)
    if (!record || record.disposed) return
    record.contractScan = scan
    this.notify(key)
  }

  setInspectorOpen(key: string, open: boolean): void {
    const record = this.sessions.get(key)
    if (!record || record.disposed || record.inspectorOpen === open) return
    record.inspectorOpen = open
    this.notify(key)
  }

  setBottomTab(key: string, tab: 'problems' | 'build'): void {
    const record = this.sessions.get(key)
    if (!record || record.disposed || record.bottomTab === tab) return
    record.bottomTab = tab
    this.notify(key)
  }

  setStatusMessage(key: string, message: string): void {
    const record = this.sessions.get(key)
    if (!record || record.disposed || record.statusMessage === message) return
    record.statusMessage = message
    this.notify(key)
  }

  disposeSession(
    key: string,
    options?: { readonly closeMainSession?: boolean; readonly apiOverride?: ScriptStoreApi }
  ): void {
    const record = this.sessions.get(key)
    if (!record) return
    record.disposed = true
    const sessionId = record.session.sessionId
    const closeMain = options?.closeMainSession ?? true
    const closeFn = closeMain ? this.resolveApi(record, options?.apiOverride)?.closeScriptSession : undefined

    disposeAllScriptRecordResources(this.host.monaco, record, this.host.markDocumentClean)
    this.sessions.delete(key)
    this.listeners.delete(key)

    if (closeFn) {
      void closeFn({ sessionId }).catch(() => {})
    }
  }

  disposeBySessionId(sessionId: string, options?: { readonly closeMainSession?: boolean; readonly apiOverride?: ScriptStoreApi }): void {
    const found = this.findBySessionId(sessionId)
    if (found) this.disposeSession(found.key, options)
  }

  disposeForProject(projectId: string, options?: { readonly closeMainSession?: boolean }): void {
    for (const [key, record] of [...this.sessions.entries()]) {
      if (record.session.projectId === projectId) {
        this.disposeSession(key, options)
      }
    }
  }

  disposeAll(options?: { readonly closeMainSession?: boolean }): void {
    for (const key of [...this.sessions.keys()]) {
      this.disposeSession(key, options)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeAll({ closeMainSession: false })
    this.activeEditors.clear()
    this.listeners.clear()
  }
}
