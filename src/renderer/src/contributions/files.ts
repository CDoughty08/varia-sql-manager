import type { CommandId } from '../../../shared/commands/catalog'
import type { ApiResult, RecentFile, VariaApi } from '../../../shared/contracts'
import type { ProviderId } from '../../../shared/providers'
import { parentDirectory, pathFolderKeywords, shortenPath } from '../../../shared/files/recent'
import { browserTimers, type Timers } from '../core/timers'
import { focusOpened } from '../core/focus-opened'
import { focusHeld } from '../core/modal'
import { windows } from '../core/windows'
import type { CommandArgs, Disposable, ExternalStore } from '../core/types'
import type { Workbench } from '../core/workbench'
import type { FileService } from '../services/files'
import { isQueryDocument, type QueryDocument } from '../documents'
import { isBigQueryConnection } from '../services/connection-availability'

const unwrap = <T>(result: ApiResult<T>): T => { if (!result.ok) throw new Error(result.error); return result.value }

/** The text each SSMS query-shortcut command opens (Alt+F1, Ctrl+1 and Ctrl+2 in SSMS). */
export const procedureQueries = { 'query.newSpHelp': 'EXEC sp_help;', 'query.newSpWho': 'EXEC sp_who;', 'query.newSpLock': 'EXEC sp_lock;' } as const satisfies Partial<Record<CommandId, string>>

/**
 * File commands act on the tab a toolbar button or query tab menu names (`tabId`), otherwise on the active query. New
 * Query with Object Explorer focused opens on the selected node's server and database, as in SSMS. With no tab
 * open, or on one that belongs to no server (Getting Started, an XML value), it uses the selected node wherever the focus
 * is, or the only live connection if no server is selected. An unavailable selection opens disconnected. A page whose
 * server is disconnected keeps that server's engine.
 */
export function filesContribution({ files, commands, documents, context, explorer, connections, recentFiles, quickInput, recovery, editorGroups, ssisStudio, ssisDocuments, ssisEditorGroups }: Pick<Workbench, 'files' | 'commands' | 'documents'> & {
  readonly context: Pick<Workbench['context'], 'get'>; readonly explorer: Pick<Workbench['explorer'], 'queryTarget' | 'target'>; readonly connections: Pick<Workbench['connections'], 'get' | 'live'>
  readonly recentFiles?: ExternalStore<readonly RecentFile[]>; readonly quickInput?: Pick<Workbench['quickInput'], 'pick'>
  readonly recovery?: Pick<Workbench['recovery'], 'getSnapshot' | 'refresh' | 'openDialog' | 'flush'>
  readonly editorGroups?: Pick<Workbench['editorGroups'], 'getSnapshot'> & Partial<Pick<Workbench['editorGroups'], 'withTargetGroup' | 'groupOf' | 'windowOf'>>
  readonly ssisStudio?: Pick<Workbench['ssisStudio'], 'canSaveActive' | 'saveActive' | 'hasDirtyDocuments' | 'saveAllDirty' | 'canCloseActive' | 'closeActiveTab'> & Partial<Pick<Workbench['ssisStudio'], 'getSnapshot'>>
  readonly ssisDocuments?: Pick<Workbench['ssisDocuments'], 'getSnapshot' | 'get' | 'isDirty' | 'save' | 'saveAll' | 'close' | 'closeIds' | 'closeAll'>
  readonly ssisEditorGroups?: Pick<Workbench['ssisEditorGroups'], 'groupOf'>
}, api: Pick<VariaApi, 'writeClipboardText' | 'revealSqlFile'> & Partial<Pick<VariaApi, 'clearRecentFiles'>>): Disposable {
  // The tab menu, or a key pressed on a focused tab (Delete, Ctrl+W), names its tab; otherwise the active document.
  const tabOf = (context?: CommandArgs) => context?.tabId ?? documents.getSnapshot().activeId
  const ssisTabOf = (context?: CommandArgs) => context?.tabId ?? ssisDocuments?.getSnapshot().activeId ?? ''
  const fileOf = (context?: CommandArgs) => documents.get(tabOf(context))?.file
  const inSsis = (args?: CommandArgs) => (typeof commands.effectiveWorkspace === 'function' ? commands.effectiveWorkspace(args) : (args?.state?.activeWorkspace ?? context.get().activeWorkspace)) === 'ssis'
  // Close All But This and Close to the Right act on the strip `keepId` is in: its editor group's, in its own window. Pinned tabs stay.
  const sqlStrip = (keepId: string): readonly string[] => editorGroups?.groupOf?.(keepId)?.documents ?? documents.getSnapshot().documents.map(document => document.id)
  const ssisStrip = (keepId: string): readonly string[] => ssisEditorGroups?.groupOf?.(keepId)?.documents ?? ssisDocuments?.getSnapshot().documents.map(document => document.id) ?? []
  const tabsToRight = (strip: readonly string[], keepId: string) => strip.includes(keepId) ? strip.slice(strip.indexOf(keepId) + 1) : []
  const sqlTabsToRight = (keepId: string): string[] => tabsToRight(sqlStrip(keepId), keepId).filter(id => !documents.get(id)?.pinned)
  const sqlTabsBeside = (keepId: string): string[] => sqlStrip(keepId).filter(id => id !== keepId && !documents.get(id)?.pinned)
  const ssisTabsToRight = (keepId: string): string[] => tabsToRight(ssisStrip(keepId), keepId).filter(id => !ssisDocuments?.get(id)?.pinned)
  const ssisTabsBeside = (keepId: string): string[] => ssisStrip(keepId).filter(id => id !== keepId && !ssisDocuments?.get(id)?.pinned)
  const preferStudioDockSave = (args?: CommandArgs): boolean => {
    if (args?.tabId) return false
    const panelId = ssisStudio?.getSnapshot?.().activePanelId
    return panelId === 'ssis-properties-dock' || panelId === 'ssis-variables-dock'
  }
  const canSaveSsis = (args?: CommandArgs): boolean => {
    if (preferStudioDockSave(args) && ssisStudio?.canSaveActive()) return true
    if (ssisDocuments) {
      const id = ssisTabOf(args)
      if (args?.tabId) return !!id && ssisDocuments.isDirty(id)
      if (id && ssisDocuments.isDirty(id)) return true
    }
    return !args?.tabId && !!ssisStudio?.canSaveActive()
  }
  const saveSsis = async (args?: CommandArgs): Promise<void> => {
    if (preferStudioDockSave(args) && ssisStudio?.canSaveActive()) {
      await ssisStudio.saveActive()
      return
    }
    if (ssisDocuments) {
      const id = ssisTabOf(args)
      if (args?.tabId) { if (id) await ssisDocuments.save(id); return }
      if (id && ssisDocuments.isDirty(id)) { await ssisDocuments.save(id); return }
    }
    if (!args?.tabId) await ssisStudio?.saveActive()
  }
  const canCloseSsis = (args?: CommandArgs): boolean => {
    if (ssisDocuments) {
      const id = ssisTabOf(args)
      return !!id && !!ssisDocuments.get(id) && !ssisDocuments.getSnapshot().busy
    }
    return !args?.tabId && !!ssisStudio?.canCloseActive()
  }
  const closeSsis = async (args?: CommandArgs): Promise<void> => {
    if (ssisDocuments) {
      const id = ssisTabOf(args)
      if (id) await ssisDocuments.close(id)
      return
    }
    if (!args?.tabId) await ssisStudio?.closeActiveTab()
  }
  // SSMS's procedure shortcuts are T-SQL: never opened on a BigQuery connection.
  const refused = (sqlServer: boolean, connectionId: string | null | undefined, provider?: ProviderId) => {
    if (!sqlServer) return false
    const connection = connectionId ? connections.get(connectionId) : undefined
    if (provider !== 'bigquery' && (!connection || !isBigQueryConnection(connection))) return false
    commands.reportError('This is a SQL Server command. Select a SQL Server connection first.')
    return true
  }
  /** A query, or a page of a server: New Query copies it, connected or not. */
  const hasTargetSource = (document: QueryDocument | undefined): boolean =>
    !!document && (isQueryDocument(document) || !!document.connectionId || !!document.targetId)
  type NewQueryTarget = { connectionId: string | null; database?: string; provider?: ProviderId }
  const selectedTarget = (): NewQueryTarget | undefined => {
    const selected = explorer.queryTarget()
    if (selected && connections.get(selected.connectionId)?.inExplorer !== false) return selected
    const id = selected?.connectionId ?? explorer.target()?.connectionId
    if (!id) return undefined
    // null explicitly suppresses both active-tab inheritance and the sole-live-server fallback.
    const connection = connections.get(id)
    return { connectionId: null, provider: connection && isBigQueryConnection(connection) ? 'bigquery' : undefined }
  }
  const fallbackTarget = (): NewQueryTarget | undefined => {
    const selected = selectedTarget()
    if (selected) return selected
    const live = connections.live().filter(connection => connection.inExplorer !== false)
    return live.length === 1 ? { connectionId: live[0].id, database: live[0].database || undefined } : undefined
  }
  const targetDatabase = (target: NewQueryTarget): string =>
    target.database ?? documents.defaultDatabase(target.connectionId ?? undefined, target.provider)
  // The workspace shown now, not a menu's captured args.state: opening an SSIS file switches it.
  const focusFile = () => focusOpened(documents, () => inSsis())
  const newQuery = (args?: CommandArgs, sql = '', sqlServer = false) => {
    const shortcutProvider = sqlServer ? 'sqlserver' : undefined
    if (args?.editorGroup && editorGroups) {
      const group = editorGroups.getSnapshot().groups.find(group => group.id === args.editorGroup)
      if (!group) return
      const source = group.active ? documents.get(group.active) : documents.active
      const fallback = hasTargetSource(source) ? undefined : fallbackTarget()
      const connectionId = fallback ? fallback.connectionId : source?.connectionId ?? null
      if (refused(sqlServer, connectionId, fallback?.provider)) return
      const provider = shortcutProvider ?? (fallback ? fallback.provider : documents.inheritedProvider(source))
      const database = fallback ? targetDatabase(fallback) : documents.inheritedDatabase(source, connectionId ?? undefined, provider)
      const create = () => files.newFile(connectionId, database, sql, provider)
      const created = editorGroups.withTargetGroup ? editorGroups.withTargetGroup(args.editorGroup, create) : create()
      if (created) documents.focusActive()
      return
    }
    const target = !hasTargetSource(documents.active) ? fallbackTarget() : context.get().activePanel === 'explorer' ? selectedTarget() : undefined
    if (refused(sqlServer, target ? target.connectionId : documents.active?.connectionId, target?.provider)) return
    const created = target ? files.newFile(target.connectionId, targetDatabase(target), sql, target.provider) : files.newFile(undefined, undefined, sql, shortcutProvider)
    if (!created) return
    focusOpened(documents)
  }
  const openFile = async () => {
    const onToolbar = (element: Element | null) => !!element?.closest('.header-toolbar')
    const fromToolbar = onToolbar(windows.activeElement()), input = windows.inputRevision
    if (await files.open()) { focusFile(); return }
    // Cancelled. The press left the keyboard on the toolbar's button, or nowhere, as the button is disabled while the dialog
    // is open: back to the query, unless that is in another window, which would come forward.
    const id = documents.active?.id
    if (!fromToolbar || !id || inSsis() || focusHeld() || input !== windows.inputRevision || editorGroups?.windowOf?.(id)) return
    const now = windows.activeElement()
    if (!now || now === now.ownerDocument.body || onToolbar(now)) focusFile()
  }
  const listed = (id: string) => !!recentFiles?.getSnapshot().some(file => file.id === id)
  /** Open Recent File… from the palette: the list, newest first, filtered by name or path. */
  const pickRecent = async () => {
    const list = recentFiles?.getSnapshot() ?? []
    const item = await quickInput?.pick({
      ariaLabel: 'Open Recent File', title: 'Open Recent File', placeholder: 'Type to filter recently opened files', noun: 'files', sort: 'none', matchOnDescription: true,
      items: list.map(file => {
        const dir = parentDirectory(file.path)
        const keywords = pathFolderKeywords(file.path)
        return {
          id: file.id,
          label: file.name,
          description: dir ? shortenPath(dir, 70) : '',
          tooltip: file.path,
          icon: 'history' as const,
          ...keywords.length ? { keywords } : {}
        }
      })
    })
    if (item && await files.openRecent(item.id)) focusFile()
  }
  const registrations = [
    commands.register('file.new', { when: () => files.canRun(), run: newQuery }),
    // SSMS's default query shortcuts as palette commands: a New Query holding the call, left for the user to run.
    ...Object.entries(procedureQueries).map(([id, sql]) => commands.register(id as keyof typeof procedureQueries, { when: () => files.canRun(), run: args => newQuery(args, sql, true) })),
    commands.register('file.reopenClosed', { when: () => files.canRun() && documents.canReopenClosed(), run: () => { documents.reopenClosed() } }),
    commands.register('file.open', { when: () => files.canRun(), run: openFile }),
    commands.register('file.save', {
      when: args => inSsis(args) ? canSaveSsis(args) : files.canSave(args?.tabId),
      run: async args => { if (inSsis(args)) { await saveSsis(args); return } await files.save(args?.tabId) }
    }),
    commands.register('file.saveAs', { when: context => files.canSave(context?.tabId), run: context => files.save(context?.tabId, true) }),
    commands.register('file.saveAll', {
      when: args => inSsis(args) ? !!(ssisStudio?.hasDirtyDocuments() || ssisDocuments?.getSnapshot().documents.some(d => d.dirty)) : files.canSaveAll(),
      run: async args => { if (inSsis(args)) { await (ssisDocuments ? ssisDocuments.saveAll() : ssisStudio?.saveAllDirty()); return } await files.saveAll() }
    }),
    // A Recent Files item names its entry; the palette picks one.
    commands.register('file.openRecent', {
      when: context => files.canRun() && (context?.recentFile ? listed(context.recentFile) : !!recentFiles?.getSnapshot().length),
      run: async args => {
        if (args?.recentFile) {
          if (await files.openRecent(args.recentFile)) focusFile()
          return
        }
        await pickRecent()
      }
    }),
    commands.register('file.clearRecent', {
      when: () => !!recentFiles?.getSnapshot().length,
      run: async () => { if (api.clearRecentFiles) unwrap(await api.clearRecentFiles()) }
    }),
    // Asks main again first: the dialog lists what is there now.
    commands.register('file.recoverUnsaved', {
      when: () => !!recovery?.getSnapshot().entries.length,
      run: async () => {
        if (!recovery) return
        if (!(await recovery.refresh()).length) throw new Error('AutoRecover has nothing to recover.')
        recovery.openDialog()
      }
    }),
    // AutoRecover's copies at once, whatever its interval (main asks as Windows ends the session); nothing while AutoRecover is off.
    commands.register('file.autoRecoverNow', { run: () => recovery?.flush() }),
    commands.register('file.close', {
      title: args => inSsis(args) ? 'Close Tab' : undefined,
      when: args => inSsis(args) ? canCloseSsis(args) : files.canClose(tabOf(args)),
      run: async args => { if (inSsis(args)) { await closeSsis(args); return } await files.close(tabOf(args)) }
    }),
    commands.register('file.closeOthers', {
      when: args => {
        if (inSsis(args)) {
          if (!ssisDocuments || ssisDocuments.getSnapshot().busy) return false
          const keep = ssisTabOf(args)
          return !!keep && !!ssisDocuments.get(keep) && ssisTabsBeside(keep).length > 0
        }
        return files.canRun() && !!documents.get(tabOf(args)) && sqlTabsBeside(tabOf(args)).length > 0
      },
      run: async args => {
        if (inSsis(args)) {
          const keep = ssisTabOf(args)
          if (keep && ssisDocuments) await ssisDocuments.closeIds(ssisTabsBeside(keep))
          return
        }
        await files.closeMany(sqlTabsBeside(tabOf(args)))
      }
    }),
    commands.register('file.closeToRight', {
      when: args => {
        if (inSsis(args)) {
          if (!ssisDocuments || ssisDocuments.getSnapshot().busy) return false
          const keep = ssisTabOf(args)
          return !!keep && !!ssisDocuments.get(keep) && ssisTabsToRight(keep).length > 0
        }
        const keep = tabOf(args)
        return files.canRun() && !!documents.get(keep) && sqlTabsToRight(keep).length > 0
      },
      run: async args => {
        if (inSsis(args)) {
          const keep = ssisTabOf(args)
          if (keep && ssisDocuments) await ssisDocuments.closeIds(ssisTabsToRight(keep))
          return
        }
        const keep = tabOf(args)
        await files.closeMany(sqlTabsToRight(keep))
      }
    }),
    commands.register('file.closeAll', {
      when: args => inSsis(args) ? !!(ssisDocuments && !ssisDocuments.getSnapshot().busy && ssisDocuments.getSnapshot().documents.length > 0) : files.canRun(),
      run: async args => {
        if (inSsis(args)) { await ssisDocuments?.closeAll(); return }
        await files.closeMany(documents.getSnapshot().documents.map(document => document.id))
      }
    }),
    // Main writes the clipboard: navigator.clipboard rejects while the window is not focused.
    commands.register('file.copyPath', { when: context => !!fileOf(context), run: async context => { const file = fileOf(context); if (file) unwrap(await api.writeClipboardText(file.path)) } }),
    // Main looks the path up by the file's id, so the renderer never names a path to show.
    commands.register('file.revealInFolder', { when: context => !!fileOf(context), run: async context => { const file = fileOf(context); if (file) unwrap(await api.revealSqlFile(file.id)) } })
  ]
  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}

/** How long focus must settle before files are checked: switching windows quickly checks once. */
export const externalCheckDelayMs = 500
/**
 * Checks open files for changes made outside when the window gets focus (Visual Studio checks on activation), while
 * Tools › Options › Environment › Documents › Detect when file is changed outside the environment is on.
 */
export function watchExternalChanges(target: Pick<Window, 'addEventListener' | 'removeEventListener'>, files: Pick<FileService, 'checkExternalChanges'>, enabled: () => boolean, timers: Timers = browserTimers): Disposable {
  let timer: unknown
  const focused = () => {
    if (timer !== undefined) timers.clearTimeout(timer)
    timer = timers.setTimeout(() => { timer = undefined; if (enabled()) void files.checkExternalChanges() }, externalCheckDelayMs)
  }
  target.addEventListener('focus', focused)
  return { dispose: () => { target.removeEventListener('focus', focused); if (timer !== undefined) timers.clearTimeout(timer) } }
}
