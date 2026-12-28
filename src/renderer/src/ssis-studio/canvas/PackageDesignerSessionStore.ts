import type { SsisCanvasLayoutDto, SsisLayoutSidecarDto } from '../../../../shared/ssis-studio/graph'
import type { Disposable } from '../../core/types'
import { toComponentEdits, toPathEdits } from './DataFlowGraph'
import {
  createPackageDesignerSession,
  emptyCanvasLayout,
  type DataFlowTaskSession,
  type PackageDesignerSession,
  type PackageDesignerStoreHost,
  type PackageGraphMeta,
  type PackageSubTab
} from './package-designer-session-types'
import { saveFailureText } from '../services/changed-files'

export type {
  DataFlowTaskSession,
  PackageDesignerSession,
  PackageDesignerStoreHost,
  PackageGraphMeta,
  PackageSubTab
}

/**
 * Durable per-package Control Flow + Event Handlers + Data Flow session store owned by `SsisDocumentService`.
 * Preserves models, undo/redo stacks, cameras, selection, pending `.varia.json` layout saves, and
 * `registerDirtyDocument` save callbacks across React unmounts (tab switch / split / popout) until explicit close.
 */
export class PackageDesignerSessionStore implements Disposable {
  private readonly sessions = new Map<string, PackageDesignerSession>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private disposed = false

  constructor(private readonly host: PackageDesignerStoreHost) {}

  get(packageId: string): PackageDesignerSession | undefined {
    return this.sessions.get(packageId)
  }

  has(packageId: string): boolean {
    return this.sessions.has(packageId)
  }

  listPackageIds(): readonly string[] {
    return [...this.sessions.keys()]
  }

  ensure(packageId: string, packageName: string, projectId?: string, initialSubTab: PackageSubTab = 'controlFlow'): PackageDesignerSession {
    const existing = this.sessions.get(packageId)
    if (existing) {
      if (packageName) existing.packageName = packageName
      if (projectId !== undefined) existing.projectId = projectId
      return existing
    }
    const created = createPackageDesignerSession(packageId, packageName, projectId, initialSubTab)
    this.sessions.set(packageId, created)
    return created
  }

  subscribe(packageId: string, listener: () => void): () => void {
    let set = this.listeners.get(packageId)
    if (!set) {
      set = new Set()
      this.listeners.set(packageId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) this.listeners.delete(packageId)
    }
  }

  notify(packageId: string): void {
    const set = this.listeners.get(packageId)
    if (!set) return
    for (const listener of [...set]) listener()
  }

  getAuthoritativeSidecar(packageId: string): SsisLayoutSidecarDto {
    const session = this.sessions.get(packageId)
    return session?.authoritativeLayout ?? session?.history?.current.layout ?? {
      schemaVersion: 1,
      packageName: session?.graphMeta?.packageName || session?.packageName || '',
      seededFromDesignTime: false,
      controlFlow: emptyCanvasLayout,
      dataFlows: {},
      eventHandlers: {}
    }
  }

  mergeDataFlowSidecarLayout(
    packageId: string,
    taskKey: string,
    taskLayout: SsisCanvasLayoutDto,
    seededFromDesignTime?: boolean
  ): SsisLayoutSidecarDto {
    const session = this.sessions.get(packageId)
    const base = this.getAuthoritativeSidecar(packageId)
    const merged: SsisLayoutSidecarDto = {
      ...base,
      ...(seededFromDesignTime !== undefined ? { seededFromDesignTime } : {}),
      dataFlows: {
        ...base.dataFlows,
        [taskKey]: taskLayout
      }
    }
    if (session) {
      session.authoritativeLayout = merged
      if (session.history) {
        const curLayout = session.history.current.layout
        session.history.replaceLayoutInPlace({
          ...curLayout,
          ...(seededFromDesignTime !== undefined ? { seededFromDesignTime } : {}),
          dataFlows: merged.dataFlows
        })
      }
    }
    return merged
  }

  scheduleControlFlowLayoutSave(
    packageId: string,
    nextLayout: SsisLayoutSidecarDto,
    options?: { readonly replaceDataFlows?: boolean; readonly delayMs?: number }
  ): void {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed) return
    const auth = session.authoritativeLayout
    const merged: SsisLayoutSidecarDto = auth && !options?.replaceDataFlows
      ? { ...nextLayout, dataFlows: auth.dataFlows }
      : nextLayout
    session.authoritativeLayout = merged
    if (session.pendingLayoutTimer) clearTimeout(session.pendingLayoutTimer)
    session.pendingLayout = merged
    session.pendingLayoutTimer = setTimeout(() => {
      session.pendingLayoutTimer = null
      const pending = session.pendingLayout
      session.pendingLayout = null
      if (this.disposed || session.disposed || !pending) return
      const latestAuth = session.authoritativeLayout
      const payload = latestAuth ? { ...pending, dataFlows: latestAuth.dataFlows } : pending
      const savedLayoutRev = session.history?.layoutRevision
      session.layoutSaving = true
      this.notify(packageId)
      void this.host.savePackageLayout({ packageId, layout: payload }).then(() => {
        if (this.disposed || session.disposed) return
        if (session.history && savedLayoutRev !== undefined) {
          session.history.markLayoutSaved(savedLayoutRev)
        }
        session.layoutSaving = false
        this.notify(packageId)
      }).catch(error => {
        if (this.disposed || session.disposed) return
        session.layoutSaving = false
        session.saveError = error instanceof Error ? error.message : 'Could not save canvas layout sidecar.'
        this.notify(packageId)
      })
    }, options?.delayMs ?? 350)
  }

  scheduleDataFlowLayoutSave(
    packageId: string,
    taskKey: string,
    nextTaskLayout: SsisCanvasLayoutDto,
    options?: { readonly delayMs?: number; readonly taskId?: string }
  ): void {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed) return
    const nextSidecar = this.mergeDataFlowSidecarLayout(packageId, taskKey, nextTaskLayout)
    if (session.dfPendingLayoutTimer) clearTimeout(session.dfPendingLayoutTimer)
    session.dfPendingLayout = {
      ...nextSidecar,
      dataFlows: {
        ...(session.dfPendingLayout?.dataFlows ?? {}),
        [taskKey]: nextTaskLayout
      }
    }
    const targetTaskId = options?.taskId ?? session.activeDataFlowId
    session.dfPendingLayoutTimer = setTimeout(() => {
      session.dfPendingLayoutTimer = null
      const pending = session.dfPendingLayout
      session.dfPendingLayout = null
      if (this.disposed || session.disposed || !pending) return
      const latestAuth = this.getAuthoritativeSidecar(packageId)
      const payload: SsisLayoutSidecarDto = {
        ...latestAuth,
        dataFlows: { ...latestAuth.dataFlows, ...pending.dataFlows }
      }
      const taskSess = targetTaskId ? session.dataFlows.get(targetTaskId) : undefined
      const savedLayoutRev = taskSess?.history.layoutRevision
      session.dfLayoutSaving = true
      this.notify(packageId)
      void this.host.savePackageLayout({ packageId, layout: payload }).then(() => {
        if (this.disposed || session.disposed) return
        if (taskSess && savedLayoutRev !== undefined) {
          taskSess.history.markLayoutSaved(savedLayoutRev)
        }
        session.dfLayoutSaving = false
        this.notify(packageId)
      }).catch(error => {
        if (this.disposed || session.disposed) return
        session.dfLayoutSaving = false
        session.dfSaveError = error instanceof Error ? error.message : 'Could not save Data Flow layout sidecar.'
        this.notify(packageId)
      })
    }, options?.delayMs ?? 350)
  }

  cancelPendingControlFlowLayout(packageId: string): void {
    const session = this.sessions.get(packageId)
    if (!session) return
    if (session.pendingLayoutTimer) {
      clearTimeout(session.pendingLayoutTimer)
      session.pendingLayoutTimer = null
    }
    session.pendingLayout = null
  }

  cancelPendingDataFlowLayout(packageId: string): void {
    const session = this.sessions.get(packageId)
    if (!session) return
    if (session.dfPendingLayoutTimer) {
      clearTimeout(session.dfPendingLayoutTimer)
      session.dfPendingLayoutTimer = null
    }
    session.dfPendingLayout = null
  }

  flushPendingDataFlowLayout(packageId: string): Promise<void> {
    const session = this.sessions.get(packageId)
    if (!session) return Promise.resolve()
    if (session.dfPendingLayoutTimer) {
      clearTimeout(session.dfPendingLayoutTimer)
      session.dfPendingLayoutTimer = null
    }
    const pending = session.dfPendingLayout
    session.dfPendingLayout = null
    if (!pending || this.disposed || session.disposed) return Promise.resolve()
    const auth = this.getAuthoritativeSidecar(packageId)
    const merged: SsisLayoutSidecarDto = {
      ...auth,
      dataFlows: { ...auth.dataFlows, ...pending.dataFlows }
    }
    return this.host.savePackageLayout({ packageId, layout: merged }).then(() => undefined).catch(() => {})
  }

  syncControlFlowDirty(packageId: string): boolean {
    const session = this.sessions.get(packageId)
    const docId = `pkg:${packageId}`
    if (!session || session.disposed || !session.history?.isLogicalDirty) {
      if (session?.cfDirtyDisposer) {
        session.cfDirtyDisposer.dispose()
        session.cfDirtyDisposer = null
      }
      this.host.markDocumentClean(docId)
      return false
    }
    const rev = session.history.logicalRevision
    if (!session.cfDirtyDisposer || session.cfDirtyDisposer.revision !== rev) {
      session.cfDirtyDisposer?.dispose()
      const disp = this.host.registerDirtyDocument({
        id: docId,
        name: session.graphMeta?.packageName ? `${session.graphMeta.packageName}.dtsx` : session.packageName,
        ...(session.projectId ? { projectId: session.projectId } : {}),
        revision: rev
      }, () => this.saveLogicalPackage(packageId))
      session.cfDirtyDisposer = { revision: rev, dispose: () => disp.dispose() }
    }
    return true
  }

  syncDataFlowDirty(packageId: string): boolean {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed) return false
    const seenDocIds = new Set<string>()
    let anyDirty = false
    const pkgBaseName = session.graphMeta?.packageName || session.packageName.replace(/\.dtsx$/i, '')
    for (const [tid, taskSess] of session.dataFlows.entries()) {
      const docId = `df:${packageId}:${tid}`
      seenDocIds.add(docId)
      if (taskSess.history.isLogicalDirty) {
        anyDirty = true
        const rev = taskSess.history.logicalRevision
        const existing = session.dfDirtyDisposers.get(docId)
        if (!existing || existing.revision !== rev) {
          existing?.dispose()
          const disp = this.host.registerDirtyDocument({
            id: docId,
            name: `${pkgBaseName}.dtsx — ${taskSess.taskMeta.taskName}`,
            ...(session.projectId ? { projectId: session.projectId } : {}),
            revision: rev
          }, () => this.saveDataFlowTask(packageId, tid))
          session.dfDirtyDisposers.set(docId, { revision: rev, dispose: () => disp.dispose() })
        }
      } else {
        const existing = session.dfDirtyDisposers.get(docId)
        if (existing) {
          existing.dispose()
          session.dfDirtyDisposers.delete(docId)
        }
        this.host.markDocumentClean(docId)
      }
    }
    for (const [docId, entry] of [...session.dfDirtyDisposers.entries()]) {
      if (!seenDocIds.has(docId)) {
        entry.dispose()
        session.dfDirtyDisposers.delete(docId)
        this.host.markDocumentClean(docId)
      }
    }
    return anyDirty
  }

  isAnyDataFlowDirty(packageId: string): boolean {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed) return false
    for (const taskSess of session.dataFlows.values()) {
      if (taskSess.history.isLogicalDirty) return true
    }
    return false
  }

  isPackageDirty(packageId: string): boolean {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed) return false
    return Boolean(session.history?.isLogicalDirty) || this.isAnyDataFlowDirty(packageId)
  }

  saveLogicalPackage(packageId: string): Promise<boolean> {
    const session = this.sessions.get(packageId)
    const hist = session?.history
    if (!session || session.disposed || !hist) return Promise.resolve(true)
    const requestedLogicalRev = hist.logicalRevision
    const requestedLayoutRev = hist.layoutRevision
    const existing = session.inFlightSave
    if (existing && existing.logicalRev === requestedLogicalRev && existing.layoutRev === requestedLayoutRev) {
      return existing.promise
    }

    const runSave = async (): Promise<boolean> => {
      const liveHist = session.history
      if (this.disposed || session.disposed || !liveHist) return true
      this.cancelPendingControlFlowLayout(packageId)
      const cur = liveHist.current
      const latestAuth = session.authoritativeLayout
      const mergedLayout = latestAuth ? { ...cur.layout, dataFlows: latestAuth.dataFlows } : cur.layout
      session.authoritativeLayout = mergedLayout
      const savedLogicalRev = liveHist.logicalRevision
      const savedLayoutRev = liveHist.layoutRevision
      session.saving = true
      session.saveError = ''
      this.notify(packageId)
      try {
        const effectivePackageProps = cur.packageProperties ?? session.graphMeta?.packageProperties
        const savedResult = await this.host.savePackageGraph({
          packageId,
          ...(effectivePackageProps ? { packageProperties: effectivePackageProps } : {}),
          executables: cur.executables,
          precedenceConstraints: cur.precedenceConstraints,
          eventHandlers: cur.eventHandlers,
          layout: mergedLayout,
          cleanGitMode: !mergedLayout.seededFromDesignTime,
          ...(session.graphMeta?.fileSha256 ? { baseSha256: session.graphMeta.fileSha256 } : {})
        })
        if (this.disposed || session.disposed) return true
        if (session.graphMeta && savedResult.fileSha256) session.graphMeta = { ...session.graphMeta, fileSha256: savedResult.fileSha256 }
        if (session.graphMeta && effectivePackageProps) {
          const nextProtection = savedResult.protectionLevel ?? effectivePackageProps.protectionLevel
          session.graphMeta = {
            ...session.graphMeta,
            protectionLevel: nextProtection,
            packageProperties: { ...effectivePackageProps, protectionLevel: nextProtection }
          }
        }
        liveHist.markLogicalSaved(savedLogicalRev)
        liveHist.markLayoutSaved(savedLayoutRev)
        this.syncControlFlowDirty(packageId)
        session.saving = false
        this.notify(packageId)
        void this.host.lintPackage?.(packageId)
        void this.host.analyzePortability?.(packageId)
        return true
      } catch (error) {
        if (!this.disposed && !session.disposed) {
          session.saving = false
          session.saveError = saveFailureText(error, 'Could not save SSIS package.')
          this.notify(packageId)
        }
        return false
      }
    }

    const chained = session.saveChain.then(runSave, runSave)
    const entry = { logicalRev: requestedLogicalRev, layoutRev: requestedLayoutRev, promise: chained }
    session.inFlightSave = entry
    session.saveChain = chained.then(() => undefined, () => undefined)
    void chained.finally(() => {
      if (session.inFlightSave === entry) session.inFlightSave = null
    })
    return chained
  }

  saveDataFlowTask(packageId: string, targetTaskId: string): Promise<boolean> {
    const session = this.sessions.get(packageId)
    const taskSess = session?.dataFlows.get(targetTaskId)
    if (!session || session.disposed || !taskSess) return Promise.resolve(true)
    const hist = taskSess.history
    const requestedLogicalRev = hist.logicalRevision
    const requestedLayoutRev = hist.layoutRevision
    const existing = session.dfInFlightSave.get(targetTaskId)
    if (existing && existing.logicalRev === requestedLogicalRev && existing.layoutRev === requestedLayoutRev) {
      return existing.promise
    }

    const stripPendingKeys = (pending: SsisLayoutSidecarDto | null, keys: readonly string[]): SsisLayoutSidecarDto | null => {
      if (!pending) return null
      const drop = new Set(keys.filter(Boolean))
      if (!Object.keys(pending.dataFlows).some(k => drop.has(k))) return pending
      const remaining: Record<string, SsisCanvasLayoutDto> = {}
      let count = 0
      for (const [k, v] of Object.entries(pending.dataFlows)) {
        if (!drop.has(k)) {
          remaining[k] = v
          count++
        }
      }
      return count > 0 ? { ...pending, dataFlows: remaining } : null
    }

    const runSave = async (): Promise<boolean> => {
      const liveSess = session.dataFlows.get(targetTaskId)
      if (this.disposed || session.disposed || !liveSess) return true
      const liveHist = liveSess.history
      const initialKeys = [liveSess.taskMeta.taskRefId, targetTaskId]
      if (targetTaskId === session.activeDataFlowId && session.dfPendingLayoutTimer) {
        clearTimeout(session.dfPendingLayoutTimer)
        session.dfPendingLayoutTimer = null
      }
      session.dfPendingLayout = stripPendingKeys(session.dfPendingLayout, initialKeys)
      const cur = liveHist.current
      const savedLogicalRev = liveHist.logicalRevision
      const savedLayoutRev = liveHist.layoutRevision
      session.dfSaving = true
      if (!session.dfPendingLayout) session.dfSaveError = ''
      this.notify(packageId)
      try {
        if (liveSess.unsavedNewTask || session.history?.isLogicalDirty) {
          const pkgSaved = await this.saveLogicalPackage(packageId)
          if (!pkgSaved) {
            if (!this.disposed && !session.disposed) {
              session.dfSaving = false
              this.notify(packageId)
            }
            return false
          }
        }
        const auth = this.getAuthoritativeSidecar(packageId)
        const baseSha256 = liveSess.fileSha256 ?? session.graphMeta?.fileSha256
        const updated = await this.host.saveDataFlow({
          packageId,
          taskId: targetTaskId,
          components: toComponentEdits(cur.components),
          paths: toPathEdits(cur.paths),
          taskLayout: cur.layout,
          cleanGitMode: !auth.seededFromDesignTime,
          ...(baseSha256 ? { baseSha256 } : {})
        })
        if (this.disposed || session.disposed) return true
        liveSess.unsavedNewTask = false
        liveSess.fileSha256 = updated.dataFlow.fileSha256
        if (updated.dataFlow.taskRefId) {
          liveSess.taskMeta = {
            taskId: updated.dataFlow.taskId || liveSess.taskMeta.taskId,
            taskName: updated.dataFlow.taskName || liveSess.taskMeta.taskName,
            taskRefId: updated.dataFlow.taskRefId
          }
        }
        const layoutKey = updated.dataFlow.taskRefId || targetTaskId
        this.mergeDataFlowSidecarLayout(packageId, layoutKey, updated.dataFlow.taskLayout, updated.dataFlow.layout.seededFromDesignTime)
        liveHist.markLogicalSaved(savedLogicalRev)
        if (liveHist.logicalRevision === savedLogicalRev) {
          const layoutBefore = liveHist.current.layout
          liveHist.replaceCanonicalModelInPlace({
            components: updated.dataFlow.components,
            paths: updated.dataFlow.paths,
            tracesByLineageId: updated.dataFlow.tracesByLineageId,
            diagnostics: updated.dataFlow.diagnostics
          })
          liveSess.tracesByLineageId = updated.dataFlow.tracesByLineageId
          liveSess.diagnostics = updated.dataFlow.diagnostics
          if (liveHist.current.layout !== layoutBefore) {
            const settledLayoutRev = liveHist.layoutRevision
            if (targetTaskId === session.activeDataFlowId && session.dfPendingLayoutTimer) {
              clearTimeout(session.dfPendingLayoutTimer)
              session.dfPendingLayoutTimer = null
            }
            const strippedPending = stripPendingKeys(session.dfPendingLayout, [layoutKey, targetTaskId])
            session.dfPendingLayout = strippedPending
            const mergedSidecar = this.mergeDataFlowSidecarLayout(
              packageId,
              layoutKey,
              liveHist.current.layout,
              updated.dataFlow.layout.seededFromDesignTime
            )
            const payload: SsisLayoutSidecarDto = {
              ...mergedSidecar,
              dataFlows: {
                ...mergedSidecar.dataFlows,
                ...(strippedPending?.dataFlows ?? {}),
                [layoutKey]: liveHist.current.layout
              }
            }
            let layoutSaveError: unknown = null
            const layoutPersisted = await this.host.savePackageLayout({ packageId, layout: payload }).then(
              () => true,
              err => { layoutSaveError = err; return false }
            )
            if (this.disposed || session.disposed) return true
            if (layoutPersisted) {
              if (session.dfPendingLayout === strippedPending) {
                session.dfPendingLayout = null
                session.dfSaveError = ''
              }
              if (liveHist.layoutRevision === settledLayoutRev) {
                liveHist.markLayoutSaved(settledLayoutRev)
              }
            } else {
              liveHist.markLayoutDirty()
              session.dfSaveError = layoutSaveError instanceof Error ? layoutSaveError.message : 'Could not save Data Flow layout sidecar.'
              const failedDataFlows: Record<string, SsisCanvasLayoutDto> = {
                ...(strippedPending?.dataFlows ?? {}),
                ...(session.dfPendingLayout?.dataFlows ?? {}),
                ...(liveHist.layoutRevision === settledLayoutRev ? { [layoutKey]: liveHist.current.layout } : {})
              }
              if (Object.keys(failedDataFlows).length > 0) {
                session.dfPendingLayout = { ...mergedSidecar, dataFlows: failedDataFlows }
              }
            }
          } else {
            liveHist.markLayoutSaved(savedLayoutRev)
          }
        } else {
          liveHist.markLayoutSaved(savedLayoutRev)
        }
        this.syncDataFlowDirty(packageId)
        session.dfSaving = false
        this.notify(packageId)
        return true
      } catch (error) {
        if (!this.disposed && !session.disposed) {
          session.dfSaving = false
          session.dfSaveError = saveFailureText(error, 'Could not save Data Flow pipeline.')
          this.notify(packageId)
        }
        return false
      }
    }

    const chained = session.dfSaveChain.then(runSave, runSave)
    const entry = { logicalRev: requestedLogicalRev, layoutRev: requestedLayoutRev, promise: chained }
    session.dfInFlightSave.set(targetTaskId, entry)
    session.dfSaveChain = chained.then(() => undefined, () => undefined)
    void chained.finally(() => {
      if (session.dfInFlightSave.get(targetTaskId) === entry) {
        session.dfInFlightSave.delete(targetTaskId)
      }
    })
    return chained
  }

  async flushAllDirtyDataFlows(packageId: string): Promise<boolean> {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed) return true
    const dirtyTaskIds: string[] = []
    for (const [tid, taskSess] of session.dataFlows.entries()) {
      if (taskSess.history.isLogicalDirty) dirtyTaskIds.push(tid)
    }
    for (const tid of dirtyTaskIds) {
      const ok = await this.saveDataFlowTask(packageId, tid)
      if (!ok) return false
    }
    return true
  }

  async saveAllForPackage(packageId: string): Promise<boolean> {
    const session = this.sessions.get(packageId)
    if (!session || session.disposed) return true
    if (session.history?.isLogicalDirty) {
      const ok = await this.saveLogicalPackage(packageId)
      if (!ok) return false
    }
    return this.flushAllDirtyDataFlows(packageId)
  }

  /** The file versions the package's designer and data flows were read from or last wrote; none while it waits to be read again. */
  fileVersions(packageId: string): readonly string[] {
    const session = this.sessions.get(packageId)
    if (!session?.loaded) return []
    return [session.graphMeta?.fileSha256, ...[...session.dataFlows.values()].map(task => task.fileSha256)].filter(version => version !== undefined)
  }

  /** Forgets the package's model and unsaved edits, so its tab reads the file again now or when it is next shown. */
  discardEdits(packageId: string): void {
    const session = this.sessions.get(packageId)
    if (!session) return
    this.cancelPendingControlFlowLayout(packageId)
    this.cancelPendingDataFlowLayout(packageId)
    session.loaded = false
    session.history = null
    session.authoritativeLayout = null
    session.saveError = ''
    session.dfSaveError = ''
    session.dataFlows.clear()
    this.syncControlFlowDirty(packageId)
    this.syncDataFlowDirty(packageId)
    this.notify(packageId)
  }

  disposePackage(packageId: string): void {
    const session = this.sessions.get(packageId)
    if (!session) return
    session.disposed = true
    this.cancelPendingControlFlowLayout(packageId)
    this.cancelPendingDataFlowLayout(packageId)
    if (session.cfDirtyDisposer) {
      session.cfDirtyDisposer.dispose()
      session.cfDirtyDisposer = null
    }
    this.host.markDocumentClean(`pkg:${packageId}`)
    for (const [docId, entry] of session.dfDirtyDisposers.entries()) {
      entry.dispose()
      this.host.markDocumentClean(docId)
    }
    session.dfDirtyDisposers.clear()
    session.dfInFlightSave.clear()
    session.inFlightSave = null
    session.dataFlows.clear()
    session.cameras.clear()
    this.sessions.delete(packageId)
    this.listeners.delete(packageId)
    this.host.detachActiveDataViewers?.(packageId)
    this.host.scrubDataViewers?.(packageId)
  }

  disposeForProject(projectId: string): void {
    for (const [pkgId, session] of [...this.sessions.entries()]) {
      if (session.projectId === projectId) {
        this.disposePackage(pkgId)
      }
    }
  }

  disposeAll(): void {
    for (const pkgId of [...this.sessions.keys()]) {
      this.disposePackage(pkgId)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeAll()
    this.listeners.clear()
  }
}
