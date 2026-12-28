import type { ApiResult, BigQueryProject, VariaApi } from '../../../shared/contracts'
import { usesPassword } from '../../../shared/auth'
import { bigQueryProjectSchema } from '../../../shared/connections'
import { connectionFolderMemberKey } from '../../../shared/connection-folders'
import type { ConnectionTarget } from '../../../shared/connection-targets'
import { explorerPinsLimits } from '../../../shared/explorer/pins.ts'
import { insertTextFor } from '../../../shared/explorer/refs.ts'
import { bigQueryPath } from '../../../shared/bigquery/names.ts'
import { bigQueryPreviewRows } from '../../../shared/bigquery/objects'
import { mergeProjects } from '../bigquery-connect-form'
import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import type { MultiDocumentTarget } from '../documents'
import { explorerNodeOf, filterable, objectNodeOf, peekPropertiesOf, type ExplorerMenuNode } from '../menus/targets'
import type { QuickPickItem } from '../quickinput/QuickInputService'
import { connectSavedProfile, type SavedProfileConnectTarget } from '../services/connect-profile'
import type { LiveConnection } from '../services/connections'
import { folderConnectInterrupted, folderConnectKey, folderConnectNotice, signInSuffix, type FolderConnectOutcome } from '../services/folder-connect'
import { windows } from '../core/windows'
import { serverItems } from './query'

const unwrap = <T>(result: ApiResult<T>): T => { if (!result.ok) throw new Error(result.error); return result.value }
const frame = (callback: () => void) => { if (typeof requestAnimationFrame === 'function') requestAnimationFrame(callback); else callback() }
const maxProjectPages = 10
const bigQueryPrincipalOf = (connection: LiveConnection | undefined): string | undefined => {
  if (!connection || connection.options.provider !== 'bigquery') return undefined
  if (connection.authentication?.principal.provider === 'bigquery') return connection.authentication.principal.principal
  return connection.principalId?.startsWith('bigquery:') ? connection.principalId : undefined
}

/**
 * Object Explorer's commands (Script As's are in contributions/scripting.ts, Select Top, Rename and Delete in contributions/actions.ts). Each acts on the node its context menu was opened for (`CommandArgs.target`; none for the
 * empty area), otherwise on the selected node, so F5, the toolbar, and the palette act on the selection. Nodes must be
 * on a server that is still connected (not lost with a backend restart, even when the backend restarted while the menu
 * was open or the command was waiting).
 */
export function explorerContribution({ commands, documents, connections, explorer, explorerPins, connectionFolders, explorerStatus, settings, peek, peekTabs, dependencies, queries, bigQueryProperties, bigQueryTimeTravel, objectDiff, objectSearch, quickInput, bigQueryStarred, disconnectCoordinator, startupReconnect, backend, notifications, targets }: Pick<Workbench, 'commands' | 'documents' | 'connections' | 'explorer'>
  & { explorerPins?: Pick<Workbench['explorerPins'], 'pin' | 'unpin' | 'clearServer' | 'isPinned' | 'pinsFor'>; connectionFolders?: Pick<Workbench['connectionFolders'], 'getSnapshot'> }
  & { queries?: Pick<Workbench['queries'], 'execute'>; bigQueryProperties?: Pick<Workbench['bigQueryProperties'], 'canOpen' | 'open'>; bigQueryTimeTravel?: Pick<Workbench['bigQueryTimeTravel'], 'open'>; objectDiff?: Pick<Workbench['objectDiff'], 'canCompare' | 'pickAndCompare'> }
  & { objectSearch?: Pick<Workbench['objectSearch'], 'refreshNode'> & Partial<Pick<Workbench['objectSearch'], 'refreshBigQuery'>> }
  & { quickInput?: Pick<Workbench['quickInput'], 'show' | 'setAnswer' | 'hide' | 'setMessage'>; bigQueryStarred?: Pick<Workbench['bigQueryStarred'], 'starredFor' | 'isStarred' | 'setStarred'> }
  & { disconnectCoordinator?: Pick<Workbench['disconnectCoordinator'], 'disconnectMany'>; startupReconnect?: Pick<Workbench['startupReconnect'], 'reconnectTargets' | 'isUnderWay' | 'cancel'>; backend?: Pick<Workbench['backend'], 'getSnapshot'>; notifications?: Pick<Workbench['notifications'], 'notify' | 'dismissByKey'>; targets?: Pick<Workbench['targets'], 'rememberConnection' | 'attachTarget' | 'coalesceTarget'> }
  & { explorerStatus?: Pick<Workbench['explorerStatus'], 'refresh'>; settings?: Pick<Workbench['settings'], 'toggle'>; peek?: Pick<Workbench['peek'], 'canPeek' | 'peek' | 'getSnapshot' | 'close' | 'refresh'>
    peekTabs?: Pick<Workbench['peekTabs'], 'canOpen' | 'open' | 'view'>; dependencies?: Pick<Workbench['dependencies'], 'canOpen' | 'open'> },
  api: Pick<VariaApi, 'writeClipboardText'> & Partial<Pick<VariaApi, 'bigQueryConnectionProjects' | 'explorerChildren' | 'explorerCancel' | 'loadConnectionLibrary' | 'connect' | 'acceptConnectionRequest' | 'cancelConnectionRequests'>>): Disposable {
  const nodeOf = (args?: CommandArgs): ExplorerMenuNode | undefined => args?.target && args.target.kind !== 'explorerTools' ? explorerNodeOf(args) : explorer.menuNode(explorer.getSnapshot().selected)
  const live = (node: ExplorerMenuNode | undefined): node is ExplorerMenuNode => !!node && !node.lost && connections.isLive(node.connectionId)
  const comparedNode = (args?: CommandArgs) => args?.target?.kind === 'searchHit' ? objectNodeOf(args) : nodeOf(args)
  const isAgentJob = (node: Pick<ExplorerMenuNode, 'kind'> | undefined): boolean => node?.kind === 'agentJob'
  const queryNode = (args?: CommandArgs) => { const node = nodeOf(args); return live(node) && (node.kind === 'server' || node.kind === 'database') ? node : undefined }
  // A BigQuery Search Objects result: New Query opens on its connection.
  const bigQueryHit = (args?: CommandArgs) => {
    const node = args?.target?.kind === 'searchHit' ? objectNodeOf(args) : undefined
    return node && !node.lost && connections.isLive(node.connectionId) && node.ref.type === 'object' && node.ref.object.project !== undefined ? node : undefined
  }
  // From the node's identity, so it works while the node is being reloaded; only a Columns folder needs its loaded rows.
  const copyText = (args?: CommandArgs) => {
    const node = nodeOf(args)
    if (!live(node)) return undefined
    if (node.kind === 'server') return connections.get(node.connectionId)?.server
    return node.kind === 'folder' ? explorer.insertText(node.id) : insertTextFor(node.ref)
  }
  // A BigQuery table (or snapshot, or clone), including Search Objects results.
  const bigQueryTableNode = (args?: CommandArgs) => {
    const node = args?.target?.kind === 'searchHit' ? objectNodeOf(args) : nodeOf(args)
    return node && !node.lost && connections.isLive(node.connectionId) && node.ref.type === 'object' && node.ref.object.kind === 'bqTable' ? node : undefined
  }
  const previewNode = (args?: CommandArgs) => queries ? bigQueryTableNode(args) : undefined
  const filterNode = (args?: CommandArgs) => { const node = nodeOf(args); return live(node) && filterable(node) ? node : undefined }
  let disposed = false
  /** A folder's Connect Folder still under way: the saved profiles it is opening, how many connections have yet to end, and
   *  how the others ended (by member key or target id). Choosing it again meanwhile adds to the same run. `announced` while
   *  "Connecting…" is up. */
  interface FolderRun { readonly controller: AbortController; readonly inFlight: Set<string>; readonly outcomes: Map<string, FolderConnectOutcome>; pending: number; signIns: number; announced: boolean }
  const folderConnectRuns = new Map<string, FolderRun>()
  const keyOfTarget = (target: ConnectionTarget) => {
    const { autoReconnect: _autoReconnect, ...presentation } = target.details
    return connectionFolderMemberKey({ options: { ...target.options, ...presentation }, targetId: target.id })
  }
  /** Says that the run is under way, which stays until the result replaces it, with those an earlier Connect Folder still has under way. */
  const announceFolderRun = (folderId: string, folderName: string, run: FolderRun, connecting: number) => {
    run.announced = true
    notifications?.notify({ severity: 'info', key: folderConnectKey(folderId), autoHide: false, message: `Connecting ${connecting} connection${connecting === 1 ? '' : 's'} in ${folderName}…${signInSuffix(run.signIns)}` })
  }
  /** One connection of the run ended; the last one replaces "Connecting…" with the result, or takes it away when there is none. */
  const settleFolderRun = (folderId: string, folderName: string, run: FolderRun) => {
    run.pending--
    if (run.pending > 0 || disposed || folderConnectRuns.get(folderId) !== run) return
    folderConnectRuns.delete(folderId)
    if (!run.outcomes.size) {
      // Every one was removed from Object Explorer meanwhile.
      if (run.announced) notifications?.dismissByKey(folderConnectKey(folderId))
      return
    }
    // One the user connected by hand meanwhile (from Connect, say) is connected, whatever became of the run's own attempt.
    const online = new Set(connections.connectionTargets.getSnapshot().filter(target => target.lifecycle.state === 'connected').flatMap(target => [target.id, keyOfTarget(target)]))
    const outcomes = [...run.outcomes].map(([key, outcome]) => outcome.connected || !online.has(key) ? outcome : { name: outcome.name, connected: true })
    notifications?.notify({ ...folderConnectNotice(folderName, outcomes, run.signIns), key: folderConnectKey(folderId) })
  }
  /** The offline servers of Object Explorer each folder's Connect Folder asked to reconnect, however often it ran. */
  const folderReconnects = new Map<string, readonly string[]>()
  const cancelFolderConnect = (folderId: string) => {
    // The run goes first: what it cancels below is then no result of its own.
    const run = folderConnectRuns.get(folderId)
    folderConnectRuns.delete(folderId)
    // One moved out of the folder since is no longer the folder's to end.
    const members = new Set(explorer.folderServerNodes(folderId).map(server => server.targetId))
    for (const id of folderReconnects.get(folderId) ?? []) if (members.has(id) && connections.connectionTargets.get(id)?.lifecycle.state !== 'connected') startupReconnect?.cancel(id)
    folderReconnects.delete(folderId)
    if (!run) return
    run.controller.abort()
    notifications?.dismissByKey(folderConnectKey(folderId))
  }
  /** What Connect Folder has left to connect: the folder's offline servers in Object Explorer that do not wait for their turn already, and the members assigned to it
   *  that are neither there nor connected or connecting elsewhere (their saved profiles are looked up when it runs). */
  const folderOffline = (folderId: string) => {
    const servers = explorer.folderServerNodes(folderId)
    const offlineTargets = servers
      .filter(server => server.lost && !!server.targetId && !startupReconnect?.isUnderWay(server.targetId)
        && (!server.connectionLifecycle || server.connectionLifecycle.state === 'disconnected' || server.connectionLifecycle.state === 'lost'))
      .map(server => server.targetId!)
    const existingKeys = new Set(servers.map(server => explorer.folderMemberKeyFor(server.connectionId)).filter((key): key is string => !!key))
    const inFlightKeys = new Set<string>(folderConnectRuns.get(folderId)?.inFlight ?? [])
    for (const target of connections.connectionTargets.getSnapshot()) {
      if (target.lifecycle.state !== 'connecting' && target.lifecycle.state !== 'connected' && target.lifecycle.state !== 'disconnecting') continue
      const key = keyOfTarget(target)
      if (key) inFlightKeys.add(key)
    }
    const assignments = connectionFolders?.getSnapshot().assignments ?? {}
    const unopenedKeys = new Set(Object.keys(assignments).filter(key => assignments[key] === folderId && !existingKeys.has(key) && !inFlightKeys.has(key)))
    return { servers, offlineTargets, unopenedKeys }
  }
  const registrations = [
    // Refresh also samples the server's live status at once, so its chips match the reloaded rows.
    // A BigQuery node's Refresh also re-reads its project or dataset in the Search Objects index.
    commands.register('explorer.refresh', { run: args => { const node = nodeOf(args); explorer.refresh(node?.id); explorerStatus?.refresh(node?.connectionId); if (live(node)) objectSearch?.refreshNode(node.connectionId, node.ref) } }),
    commands.register('explorer.stop', { run: () => explorer.stop() }),
    commands.register('explorer.filter', { when: args => !!filterNode(args), run: args => { const node = filterNode(args); if (node) explorer.openFilter(node.id) } }),
    commands.register('explorer.removeFilter', {
      when: args => !!filterNode(args)?.filtered,
      run: args => { const node = filterNode(args); if (node) explorer.setFilter(node.id, undefined) }
    }),
    commands.register('explorer.collapseAll', { run: () => explorer.collapseAll() }),
    // Lost servers move too: the order is the workspace's, not the connection's.
    ...([['explorer.moveServerUp', -1], ['explorer.moveServerDown', 1]] as const).map(([id, step]) => {
      const place = (args?: CommandArgs) => { const node = nodeOf(args); const at = node && explorer.serverPlace(node.id); return node && at && at.index + step >= 0 && at.index + step < at.count ? { node, to: at.index + step } : undefined }
      return commands.register(id, { when: args => !!place(args), run: args => { const move = place(args); if (move) explorer.moveServer(move.node.id, move.to) } })
    }),
    // The setting is the state: ExplorerService follows it, and its context key checks the button and the palette entry.
    commands.register('explorer.groupBySchema', { when: () => !!settings, run: () => settings?.toggle('objectExplorer.groupBySchema') }),
    commands.register('explorer.groupConnectionsByFolder', { when: () => !!settings, run: () => settings?.toggle('objectExplorer.groupConnectionsByFolder') }),
    commands.register('explorer.pinObject', {
      when: args => {
        if (!explorerPins) return false
        const node = nodeOf(args)
        const info = node && live(node) ? explorer.pinNodeInfo(node.id) : undefined
        return !!info && !explorerPins.isPinned(info.serverKey, info.pinKey)
      },
      run: args => {
        if (!explorerPins) return
        const node = nodeOf(args)
        const info = node && live(node) ? explorer.pinNodeInfo(node.id) : undefined
        if (!info) return
        const outcome = explorerPins.pin(info.serverKey, info.input)
        if (outcome.limitReached) {
          const message = outcome.limitReason === 'maxServers'
            ? `At most ${explorerPinsLimits.maxServers} servers can store pinned objects.`
            : outcome.limitReason === 'fileBytes'
              ? `Pinned objects reached their storage limit of ${explorerPinsLimits.fileBytes / (1024 * 1024)} MiB.`
              : `At most ${explorerPinsLimits.maxPinsPerServer} pinned objects are supported per server.`
          notifications?.notify({ severity: 'warning', key: 'explorer.pins.limit', message })
        }
      }
    }),
    commands.register('explorer.unpinObject', {
      when: args => {
        if (!explorerPins) return false
        const node = nodeOf(args)
        const info = node && live(node) ? explorer.pinNodeInfo(node.id) : undefined
        return !!info && explorerPins.isPinned(info.serverKey, info.pinKey)
      },
      run: args => {
        if (!explorerPins) return
        const node = nodeOf(args)
        const info = node && live(node) ? explorer.pinNodeInfo(node.id) : undefined
        if (!info) return
        explorerPins.unpin(info.serverKey, info.pinKey)
      }
    }),
    commands.register('explorer.clearPinnedObjects', {
      when: args => {
        if (!explorerPins) return false
        const node = nodeOf(args)
        const key = node && !node.lost ? explorer.serverKeyOf(node.id) : undefined
        return !!key && explorerPins.pinsFor(key).length > 0
      },
      run: args => {
        if (!explorerPins) return
        const node = nodeOf(args)
        const key = node && !node.lost ? explorer.serverKeyOf(node.id) : undefined
        if (!key) return
        explorerPins.clearServer(key)
      }
    }),
    commands.register('explorer.connectFolder', {
      when: args => {
        const node = nodeOf(args)
        if (!node?.connectionFolder || !node.connectionFolderId) return false
        const { offlineTargets, unopenedKeys } = folderOffline(node.connectionFolderId)
        return offlineTargets.length > 0 || unopenedKeys.size > 0
      },
      unavailable: args => {
        const folderId = nodeOf(args)?.connectionFolderId
        return folderId ? explorer.folderServerNodes(folderId).length ? 'Every connection in this folder is already connected or connecting.' : 'This folder has no connections.' : undefined
      },
      run: async args => {
        const node = nodeOf(args)
        if (!node?.connectionFolderId) return
        const folderId = node.connectionFolderId
        const folderState = connectionFolders?.getSnapshot()
        const folderName = folderState?.folders.find(folder => folder.id === folderId)?.name ?? node.label
        const { servers, offlineTargets, unopenedKeys: assignedUnopenedKeys } = folderOffline(folderId)
        const connectableProfiles: { readonly key: string; readonly entry: SavedProfileConnectTarget }[] = []
        let interactiveProfiles = 0
        if (assignedUnopenedKeys.size > 0 && api.loadConnectionLibrary) {
          const loaded = await api.loadConnectionLibrary().catch(() => undefined)
          if (disposed) return
          if (loaded?.ok) {
            const savedPasswords = new Set(loaded.value.savedPasswords)
            const matchedByKey = new Map<string, SavedProfileConnectTarget>()
            for (const profile of loaded.value.library.profiles) {
              const key = connectionFolderMemberKey({ options: profile.options })
              if (!assignedUnopenedKeys.has(key) || matchedByKey.has(key)) continue
              matchedByKey.set(key, { kind: 'sql', profile, hasSavedPassword: savedPasswords.has(profile.id) })
            }
            for (const profile of loaded.value.bigQuery.profiles) {
              const key = connectionFolderMemberKey({ options: profile.options })
              if (!assignedUnopenedKeys.has(key) || matchedByKey.has(key)) continue
              matchedByKey.set(key, { kind: 'bigquery', profile })
            }
            const order = folderState?.itemOrder?.[folderId] ?? []
            const orderedKeys = [...order.filter(key => matchedByKey.has(key)), ...[...matchedByKey.keys()].filter(key => !order.includes(key))]
            for (const key of orderedKeys) {
              // Re-check live in-flight set after the async library load to avoid duplicate starts from rapid clicks.
              if (folderConnectRuns.get(folderId)?.inFlight.has(key)) continue
              const entry = matchedByKey.get(key)!
              if (entry.kind === 'sql' && (entry.profile.options.authentication === 'entraMfa' || (usesPassword(entry.profile.options.authentication) && !entry.hasSavedPassword))) {
                interactiveProfiles++
              } else {
                connectableProfiles.push({ key, entry })
              }
            }
          }
        }

        if (!offlineTargets.length && !connectableProfiles.length && interactiveProfiles === 0) {
          // Chosen twice before the first had anything under way: that one's notice stays, or is shown again.
          const running = folderConnectRuns.get(folderId)
          if (running) return announceFolderRun(folderId, folderName, running, running.pending)
          const inFlight = servers.some(server => server.connectionLifecycle?.state === 'connecting' || server.connectionLifecycle?.state === 'disconnecting' || !!server.targetId && !!startupReconnect?.isUnderWay(server.targetId))
          const message = !servers.length && !inFlight
            ? `No connections are in ${folderName}.`
            : inFlight
              ? `Connections in ${folderName} are already connected or connecting.`
              : `All connections in ${folderName} are already connected.`
          notifications?.notify({ severity: 'info', key: folderConnectKey(folderId), message })
          return
        }
        const state = backend?.getSnapshot().state
        if (state?.status !== 'ready') {
          notifications?.notify({ severity: 'warning', key: folderConnectKey(folderId), message: 'Wait for the SQL backend to be ready before connecting.' })
          return
        }
        let run = folderConnectRuns.get(folderId)
        if (!run || run.controller.signal.aborted) {
          run = { controller: new AbortController(), inFlight: new Set(), outcomes: new Map(), pending: 0, signIns: 0, announced: false }
          folderConnectRuns.set(folderId, run)
        }
        const activeRun = run
        // Held until everything is started and "Connecting…" is up, so the result always comes after it.
        activeRun.pending++
        // Taken now: one that connects onto a server that is open already leaves Object Explorer with its name.
        const names = new Map(connections.connectionTargets.getSnapshot().map(target => [target.id, target.details.displayName || (target.options.provider === 'bigquery' ? target.options.project : target.options.server)]))
        const startedOffline = offlineTargets.length && startupReconnect ? startupReconnect.reconnectTargets(state.generation, offlineTargets, (id, result) => {
          const name = names.get(id)!, target = connections.connectionTargets.get(id)
          if (result?.connectionId || target?.lifecycle.state === 'connected') activeRun.outcomes.set(id, { name, connected: true })
          else if (!result?.cancelled) activeRun.outcomes.set(id, { name, connected: false, error: result?.failure && !result.interrupted ? result.failure.error : folderConnectInterrupted })
          else if (target?.inExplorer) activeRun.outcomes.set(id, { name, connected: false })
          settleFolderRun(folderId, folderName, activeRun)
        }) : 0
        activeRun.pending += startedOffline
        if (startedOffline) {
          // One an earlier Connect Folder still has under way is not offline now, but Disconnect Folder ends it too.
          const pending = (folderReconnects.get(folderId) ?? []).filter(id => { const state = connections.connectionTargets.get(id)?.lifecycle.state; return !!state && state !== 'connected' })
          folderReconnects.set(folderId, [...new Set([...pending, ...offlineTargets])])
        }
        const canOpenSaved = connectableProfiles.length > 0 && !!api.connect && !!api.acceptConnectionRequest && !!api.cancelConnectionRequests
        const startedProfiles = canOpenSaved ? connectableProfiles.length : 0
        if (canOpenSaved) {
          const queue = connectableProfiles.filter(item => !activeRun.inFlight.has(item.key))
          for (const item of queue) activeRun.inFlight.add(item.key)
          activeRun.pending += queue.length
          const connectApi = {
            connect: api.connect!,
            acceptConnectionRequest: api.acceptConnectionRequest!,
            cancelConnectionRequests: api.cancelConnectionRequests!
          }
          const runWorker = async () => {
            while (queue.length) {
              const item = queue.shift()!
              if (disposed || activeRun.controller.signal.aborted) {
                activeRun.inFlight.delete(item.key)
                continue
              }
              try {
                const outcome = await connectSavedProfile({
                  api: connectApi,
                  connections,
                  targets,
                  backend: backend!,
                  documents,
                  startupReconnect,
                  signal: activeRun.controller.signal,
                  pauseStartup: false
                }, item.entry)
                const name = item.entry.kind === 'bigquery'
                  ? item.entry.profile.options.displayName || item.entry.profile.options.project
                  : item.entry.profile.options.displayName || item.entry.profile.options.server
                activeRun.outcomes.set(item.key, { name, connected: outcome.ok, ...!outcome.ok && !outcome.cancelled ? { error: outcome.error } : {} })
              } finally {
                activeRun.inFlight.delete(item.key)
                settleFolderRun(folderId, folderName, activeRun)
              }
            }
          }
          const workers = Math.min(2, queue.length)
          for (let i = 0; i < workers; i++) void runWorker()
        }
        const totalStarted = startedOffline + startedProfiles
        const totalSkipped = (offlineTargets.length - startedOffline) + interactiveProfiles
        const connecting = activeRun.pending - 1
        // Also with nothing new to start while an earlier Connect Folder is under way: its notice stays until the result.
        if (totalStarted > 0 || connecting > 0) {
          activeRun.signIns = totalSkipped
          announceFolderRun(folderId, folderName, activeRun, connecting)
        } else {
          activeRun.announced = false
          const message = servers.length
            ? `Connections in ${folderName} require interactive sign-in. Select a server and choose Reconnect….`
            : `Connections in ${folderName} require interactive sign-in. Open Connect to sign in.`
          notifications?.notify({ severity: 'info', key: folderConnectKey(folderId), message })
        }
        settleFolderRun(folderId, folderName, activeRun)
      }
    }),
    commands.register('explorer.disconnectFolder', {
      when: args => {
        if (!disconnectCoordinator) return false
        const node = nodeOf(args)
        if (!node?.connectionFolder || !node.connectionFolderId) return false
        return explorer.folderServerNodes(node.connectionFolderId).some(server => !server.lost && !!server.targetId)
      },
      run: async args => {
        if (!disconnectCoordinator) return
        const node = nodeOf(args)
        if (!node?.connectionFolderId) return
        const folderId = node.connectionFolderId
        const targetIds = explorer.folderServerNodes(folderId)
          .filter(server => !server.lost && !!server.targetId)
          .map(server => server.targetId!)
        if (!targetIds.length) { cancelFolderConnect(folderId); return }
        const outcomes = await disconnectCoordinator.disconnectMany(targetIds, {
          folder: connectionFolders?.getSnapshot().folders.find(folder => folder.id === folderId)?.name ?? node.label,
          // Only a Disconnect that goes ahead ends a running Connect Folder: Cancel, a refusal, or a tab that changed during the question disconnects nothing.
          leaving: () => cancelFolderConnect(folderId)
        })
        let firstError: string | undefined
        let firstWarning: string | undefined
        for (const outcome of outcomes.values()) {
          if ('error' in outcome && outcome.error) { firstError = outcome.error; break }
          if (!firstWarning && 'warning' in outcome && outcome.warning) firstWarning = outcome.warning
        }
        if (firstError) commands.reportError(firstError)
        else if (firstWarning) commands.reportWarning(firstWarning)
      }
    }),
    commands.register('explorer.newQuery', {
      when: args => args?.target?.kind === 'searchHit' ? !!bigQueryHit(args) : !!queryNode(args),
      run: args => {
        const hit = bigQueryHit(args)
        const node = hit ?? (args?.target?.kind === 'searchHit' ? undefined : queryNode(args)), connection = node && connections.get(node.connectionId)
        if (!node || !connection || node.ref.type !== 'object') return
        const object = node.ref.object
        // A BigQuery object's dataset is the new query's when it is in the billing project, as Preview Rows' is.
        const dataset = object.kind === 'bqDataset' ? object.name : object.dataset
        const database = hit ? (object.project === connection.server && dataset !== undefined ? dataset : connection.database)
          : object.kind === 'database' ? object.name : undefined
        documents.newQuery('', undefined, connection.id, database ?? connection.database)
        // The menu returned focus to the tree; the new query's editor may mount only on a later frame.
        frame(() => documents.boundEditor?.focus())
      }
    }),
    // The context menu's Peek focuses the card; Alt+F12 and the palette open it on the selection, focused too.
    commands.register('explorer.peek', {
      when: args => !!peek?.canPeek(nodeOf(args)),
      run: args => peek?.peek(nodeOf(args), args?.target ? 'menu' : 'keyboard')
    }),
    // Open Peek as Tab: the open card's object (on the tab it shows, and the card closes), otherwise the node a menu, a Ctrl+click
    // or the selection names.
    commands.register('explorer.openPeekTab', {
      when: args => !args?.target && !!peek?.getSnapshot().open || !!peekTabs?.canOpen(nodeOf(args)),
      run: args => {
        const card = args?.target ? undefined : peek?.getSnapshot().open
        if (card) { peek?.close(); peekTabs?.open(card.node, card.tab) } else peekTabs?.open(nodeOf(args))
      }
    }),
    // View Dependencies on the menu's node or the selection; the dialog takes focus.
    commands.register('explorer.viewDependencies', {
      when: args => !!dependencies?.canOpen(nodeOf(args)),
      run: args => { peek?.close(); dependencies?.open(nodeOf(args)) }
    }),
    // F5 in the card refreshes the card; elsewhere it refreshes the active Peek tab. A tab's own button names its tab.
    commands.register('peek.refresh', {
      when: args => args?.tabId !== undefined ? !!peekTabs?.view(args.tabId) : !!peek?.getSnapshot().open || !!peekTabs?.view(documents.getSnapshot().activeId),
      run: args => {
        if (args?.tabId !== undefined) { peekTabs?.view(args.tabId)?.refresh(); return }
        const inCard = typeof document !== 'undefined' && !!windows.activeElement()?.closest('[data-peek-card]')
        if (inCard || !peekTabs?.view(documents.getSnapshot().activeId)) peek?.refresh()
        else peekTabs.view(documents.getSnapshot().activeId)?.refresh()
      }
    }),
    // Preview Rows (docs/bigquery.md): a new query tab whose text is the SELECT the preview stands for, filled through tabledata.list,
    // which is free. Its dataset is the table's when the table is in the billing project.
    commands.register('explorer.previewRows', {
      when: args => !!previewNode(args),
      run: async args => {
        const node = previewNode(args), connection = node && connections.get(node.connectionId)
        if (!node || !connection || node.ref.type !== 'object') return
        const { project, dataset, name } = node.ref.object
        if (project === undefined || dataset === undefined || name === undefined) return
        const sql = `-- Preview Rows read the first ${bigQueryPreviewRows.toLocaleString('en-US')} rows, which is free and runs no job.\n`
          + `-- Execute runs this query instead, which BigQuery bills.\nSELECT *\nFROM ${bigQueryPath(project, dataset, name)}\nLIMIT ${bigQueryPreviewRows};\n`
        const document = documents.newQuery(sql, undefined, connection.id, project === connection.server ? dataset : connection.database)
        frame(() => documents.boundEditor?.focus())
        await queries?.execute(document.id, { project, dataset, table: name })
      }
    }),
    commands.register('explorer.bigQueryTimeTravelQuery', {
      when: args => !!bigQueryTableNode(args) && !!bigQueryTimeTravel,
      run: args => {
        const node = bigQueryTableNode(args)
        if (!node || node.ref.type !== 'object' || !bigQueryTimeTravel) return
        const { project, dataset, name } = node.ref.object
        if (!project || !dataset || !name) return
        bigQueryTimeTravel.open({ connectionId: node.connectionId, project, dataset, table: name, initialMode: 'query' })
      }
    }),
    commands.register('explorer.bigQueryTimeTravelClone', {
      when: args => !!bigQueryTableNode(args) && !!bigQueryTimeTravel,
      run: args => {
        const node = bigQueryTableNode(args)
        if (!node || node.ref.type !== 'object' || !bigQueryTimeTravel) return
        const { project, dataset, name } = node.ref.object
        if (!project || !dataset || !name) return
        bigQueryTimeTravel.open({ connectionId: node.connectionId, project, dataset, table: name, initialMode: 'clone' })
      }
    }),
    commands.register('explorer.bigQueryProperties', {
      when: args => !!bigQueryProperties?.canOpen(nodeOf(args)) && live(nodeOf(args)),
      run: args => { bigQueryProperties?.open(nodeOf(args)) }
    }),
    // 1-Click Object / Schema Diff across connected servers/databases (QOL-14).
    commands.register('explorer.compareWith', {
      when: args => !isAgentJob(comparedNode(args)) && !!objectDiff?.canCompare(comparedNode(args)),
      // A job has a comparison of its own, Compare Job…, so a second entry with the same icon is left out.
      unavailable: args => isAgentJob(comparedNode(args)) ? 'Choose Compare Job… to compare a SQL Server Agent job.' : undefined,
      run: args => { objectDiff?.pickAndCompare(comparedNode(args)) }
    }),
    // Star a Project…: lists accessible projects on the BigQuery handle AND accepts typing any valid project ID (e.g. bigquery-public-data).
    commands.register('bigquery.starProjectPrompt', {
      when: args => {
        if (!quickInput || !bigQueryStarred) return false
        if (args?.target && args.target.kind !== 'explorerTools') {
          const node = explorerNodeOf(args)
          return live(node) && connections.isLiveBigQuery(node.connectionId)
        }
        return connections.liveBigQuery().length > 0
      },
      run: args => {
        if (!quickInput || !bigQueryStarred) return
        const openPicker = (connection: LiveConnection) => {
          const principal = bigQueryPrincipalOf(connection)
          const billing = connection.options.provider === 'bigquery' ? connection.options.project : connection.server
          if (!principal) { commands.reportError('The BigQuery account could not be verified.'); return }
          const loadedIds = new Set<string>()
          let currentValue = ''
          let loadNote: string | undefined
          let closed = false
          let verifySeq = 0
          let activeVerify: { readonly project: string; readonly requestId: string } | undefined
          const cancelVerify = () => {
            verifySeq++
            if (activeVerify) {
              const id = activeVerify.requestId
              activeVerify = undefined
              void api.explorerCancel?.([id]).catch(() => {})
            }
          }
          const updateAnswer = (value: string, busy = false) => {
            currentValue = value
            const trimmed = value.trim()
            if (trimmed && bigQueryProjectSchema.safeParse(trimmed).success && !loadedIds.has(trimmed)) {
              const item: QuickPickItem = trimmed === billing
                ? {
                    id: trimmed, label: trimmed, icon: 'project', disabled: true, group: 'By project ID',
                    description: 'Billing project', disabledHint: 'The billing project is always shown in Object Explorer.'
                  }
                : bigQueryStarred.isStarred(principal, trimmed)
                  ? {
                      id: trimmed, label: trimmed, icon: 'star-full', disabled: true, group: 'By project ID',
                      description: 'Already starred', disabledHint: 'This project is already starred.'
                    }
                  : { id: trimmed, label: trimmed, description: 'Star project by ID', icon: 'star-empty', group: 'By project ID' }
              quickInput.setAnswer({ items: [item], ...busy ? { busy: true } : {} })
              return
            }
            quickInput.setAnswer({ items: [], ...busy ? { busy: true } : {}, ...loadNote && !trimmed ? { message: { text: loadNote, severity: 'info' } } : {} })
          }
          const refreshPrincipalProject = (projectId: string) => {
            if (!objectSearch?.refreshBigQuery) return
            for (const candidate of connections.liveBigQuery()) {
              if (bigQueryPrincipalOf(candidate) === principal && (candidate.options.provider !== 'bigquery' || candidate.options.project !== projectId)) {
                objectSearch.refreshBigQuery(candidate.id, { scope: { project: projectId } })
              }
            }
          }
          const starAndRefresh = async (projectId: string) => {
            const result = await bigQueryStarred.setStarred(connection.id, principal, projectId, true)
            if (!result.ok) commands.reportError(result.error)
            else refreshPrincipalProject(projectId)
          }
          quickInput.show<QuickPickItem>({
            ariaLabel: 'Star a BigQuery project',
            title: `Star a Project — ${connection.displayName || connection.server}`,
            placeholder: 'Select a project or type a project ID (e.g., bigquery-public-data)',
            noun: 'projects',
            matchOnDescription: true,
            hideOnAccept: false,
            items: async signal => {
              if (!api.bigQueryConnectionProjects) return []
              let listed: BigQueryProject[] = [], pageToken: string | undefined, pages = 0
              do {
                if (signal.aborted) return []
                const result = await api.bigQueryConnectionProjects({ connectionId: connection.id, ...pageToken ? { pageToken } : {} })
                if (signal.aborted) return []
                if (!result.ok) {
                  loadNote = `Could not list projects: ${result.error} Type a project ID to star it.`
                  updateAnswer(currentValue, !!activeVerify)
                  return []
                }
                listed = mergeProjects(listed, result.value.projects)
                pageToken = result.value.nextPageToken
              } while (pageToken && ++pages < maxProjectPages)
              for (const project of listed) loadedIds.add(project.id)
              if (pageToken) loadNote = `Showing the first ${listed.length.toLocaleString('en-US')} projects. Type a project ID to star another.`
              updateAnswer(currentValue, !!activeVerify)
              return listed.map((project): QuickPickItem => {
                if (project.id === billing) {
                  return {
                    id: project.id, label: project.id, icon: 'project', disabled: true,
                    description: project.friendlyName ? `${project.friendlyName} · Billing project` : 'Billing project',
                    disabledHint: 'The billing project is always shown in Object Explorer.'
                  }
                }
                if (bigQueryStarred.isStarred(principal, project.id)) {
                  return {
                    id: project.id, label: project.id, icon: 'star-full', disabled: true,
                    description: project.friendlyName ? `${project.friendlyName} · Already starred` : 'Already starred',
                    disabledHint: 'This project is already starred.'
                  }
                }
                return { id: project.id, label: project.id, icon: 'star-empty', ...project.friendlyName ? { description: project.friendlyName } : {} }
              })
            },
            onDidChangeValue: value => {
              cancelVerify()
              updateAnswer(value)
            },
            onDidHide: () => {
              closed = true
              cancelVerify()
            },
            onDidAccept: async item => {
              if (loadedIds.has(item.id)) {
                quickInput.hide('accept')
                await starAndRefresh(item.id)
                return
              }
              if (activeVerify?.project === item.id) return
              if (!api.explorerChildren) {
                quickInput.setMessage({ text: `Could not verify “${item.id}”.`, severity: 'error' })
                return
              }
              cancelVerify()
              const seq = verifySeq
              const requestId = crypto.randomUUID()
              activeVerify = { project: item.id, requestId }
              updateAnswer(currentValue, true)
              quickInput.setMessage({ text: `Checking access to “${item.id}”…`, severity: 'info' })
              let check: ApiResult<Awaited<ReturnType<NonNullable<typeof api.explorerChildren>>> extends ApiResult<infer T> ? T : never>
              try {
                check = await api.explorerChildren({
                  connectionId: connection.id,
                  requestId,
                  node: { type: 'object', object: { kind: 'bqProject', name: item.id } },
                  pageSize: 1
                })
              } catch (error) {
                check = { ok: false, error: error instanceof Error ? error.message : 'The verification request failed.' }
              } finally {
                if (activeVerify?.requestId === requestId) activeVerify = undefined
              }
              if (closed || seq !== verifySeq) return
              updateAnswer(currentValue, false)
              if (!check.ok) {
                quickInput.setMessage({ text: `Could not verify “${item.id}”: ${check.error}`, severity: 'error' })
                return
              }
              if (check.value.error) {
                quickInput.setMessage({ text: `Could not star “${item.id}”: ${check.value.error.message}`, severity: 'error' })
                return
              }
              quickInput.hide('accept')
              await starAndRefresh(item.id)
            }
          })
        }
        const targetNode = nodeOf(args)
        const targetConnection = live(targetNode) && connections.isLiveBigQuery(targetNode.connectionId) ? connections.get(targetNode.connectionId) : undefined
        if (targetConnection) { openPicker(targetConnection); return }
        const choices = connections.liveBigQuery()
        if (choices.length === 1) { openPicker(choices[0]); return }
        if (!choices.length) { commands.reportError('Connect to BigQuery first.'); return }
        quickInput.show({
          ariaLabel: 'Star a Project', placeholder: 'Select a BigQuery connection', noun: 'connections', items: serverItems(choices),
          onDidAccept: item => {
            if (!connections.isLiveBigQuery(item.id)) { commands.reportError('That BigQuery connection is no longer open.'); return }
            const chosen = connections.get(item.id)
            if (chosen) openPicker(chosen)
          }
        })
      }
    }),
    ...([['bigquery.starProject', true, 'session'], ['bigquery.unstarProject', false, 'starred']] as const).map(([id, wantStarred, requiredRole]) =>
      commands.register(id, {
        when: args => {
          const node = nodeOf(args)
          return live(node) && node.kind === 'bqProject' && node.bigQueryProjectRole === requiredRole && !!bigQueryStarred
        },
        run: async args => {
          const node = nodeOf(args)
          if (!live(node) || node.kind !== 'bqProject' || node.ref.type !== 'object' || !node.ref.object.name || !bigQueryStarred) return
          const connection = connections.get(node.connectionId), principal = bigQueryPrincipalOf(connection), project = node.ref.object.name
          if (explorer.isBigQueryProjectBilling(node.connectionId, project)) return
          if (!principal) { commands.reportError('The BigQuery account could not be verified.'); return }
          if (!wantStarred) explorer.removeBigQuerySessionProject(node.connectionId, project)
          const result = await bigQueryStarred.setStarred(node.connectionId, principal, project, wantStarred)
          if (!result.ok) commands.reportError(result.error)
          else if (wantStarred && objectSearch?.refreshBigQuery) {
            for (const candidate of connections.liveBigQuery()) {
              if (bigQueryPrincipalOf(candidate) === principal && (candidate.options.provider !== 'bigquery' || candidate.options.project !== project)) {
                objectSearch.refreshBigQuery(candidate.id, { scope: { project } })
              }
            }
          }
        }
      })
    ),
    commands.register('bigquery.removeSessionProject', {
      when: args => {
        const node = nodeOf(args)
        return live(node) && node.kind === 'bqProject' && node.bigQueryProjectRole === 'session'
      },
      run: args => {
        const node = nodeOf(args)
        if (!live(node) || node.kind !== 'bqProject' || node.ref.type !== 'object' || !node.ref.object.name) return
        explorer.removeBigQuerySessionProject(node.connectionId, node.ref.object.name)
      }
    }),
    // A server's name as connected to, or the quoted object name.
    commands.register('explorer.copyName', {
      when: args => copyText(args) !== undefined,
      run: async args => { const text = copyText(args); if (text !== undefined) unwrap(await api.writeClipboardText(text)) }
    }),
    // Peek's Properties menu: the facts it read when it opened (the selected ones, else all).
    commands.register('peek.copyProperties', {
      when: args => !!peekPropertiesOf(args)?.text,
      run: async args => { const text = peekPropertiesOf(args)?.text; if (text) unwrap(await api.writeClipboardText(text)) }
    }),
    // Multi-server selection & Cross-Engine query commands.
    commands.register('explorer.toggleMultiSelect', {
      when: args => { const node = nodeOf(args); return live(node) && node.kind === 'server' },
      run: args => {
        const node = nodeOf(args)
        if (!live(node) || node.kind !== 'server') return
        const outcome = explorer.toggleMultiSelect(node.id, { silentNotice: !!notifications })
        if (outcome.notice) notifications?.notify({ severity: 'info', key: 'explorer.multiSelect.engineLock', message: outcome.notice })
      }
    }),
    commands.register('explorer.newMultiServerQuery', {
      when: () => explorer.multiSelectedTargets().length >= 2,
      unavailable: () => !explorer.getSnapshot().canMultiSelect
        ? 'Connect two or more servers of the same engine first.'
        : 'Select two or more servers of the same engine in Object Explorer.',
      run: () => {
        const selected = explorer.multiSelectedTargets()
        if (selected.length < 2) return
        const limited = selected.slice(0, 32)
        if (selected.length > 32) {
          const noun = limited[0]!.provider === 'bigquery' ? 'BigQuery projects' : 'SQL Servers'
          notifications?.notify({
            severity: 'info',
            key: 'explorer.multiSelect.engineLock',
            message: `Multi-Server queries support at most 32 targets. Opened with the first 32 of ${selected.length} selected ${noun}.`
          })
        }
        const provider = limited[0]!.provider
        const targets: MultiDocumentTarget[] = limited.map(target => ({
          ...target.targetId ? { targetId: target.targetId, attachWanted: true } : {},
          connectionId: target.connectionId,
          database: target.database,
          enabled: true,
          provider: target.provider,
          lastServer: target.label
        }))
        documents.openMultiQuery({ mode: 'same', provider, targets })
        frame(() => documents.boundEditor?.focus())
      }
    }),
    commands.register('explorer.newCrossEngineQuery', {
      when: args => {
        const node = nodeOf(args)
        if (args?.target && args.target.kind !== 'explorerTools') return live(node) && node.kind === 'server'
        return explorer.multiSelectedTargets().length > 0 || (live(node) && node.kind === 'server') || connections.live().length > 0
      },
      unavailable: () => connections.live().length === 0 ? 'Connect to a server first.' : undefined,
      run: args => {
        const node = nodeOf(args)
        const multi = explorer.multiSelectedTargets()
        const liveConnections = connections.live()
        const providerOf = (connection: LiveConnection) => connection.providerId === 'bigquery' ? 'bigquery' as const : 'sqlserver' as const
        const hasLiveSql = liveConnections.some(connection => providerOf(connection) === 'sqlserver')
        const hasLiveBq = liveConnections.some(connection => providerOf(connection) === 'bigquery')
        const seeded: MultiDocumentTarget[] = []
        const seen = new Set<string>()
        const addConnection = (connection: LiveConnection, max = 32) => {
          if (seen.has(connection.id) || seeded.length >= max) return
          seen.add(connection.id)
          const provider = providerOf(connection)
          seeded.push({
            ...connection.targetId ? { targetId: connection.targetId, attachWanted: true } : {},
            connectionId: connection.id,
            database: connection.database,
            enabled: true,
            provider,
            lastServer: connection.displayName || connection.server
          })
        }
        const useMulti = multi.length >= 2 && (!node || multi.some(item => item.rowId === node.id))
        if (useMulti) {
          const multiProvider = multi[0]!.provider
          const hasOppositeLive = multiProvider === 'bigquery' ? hasLiveSql : hasLiveBq
          const primaryCap = hasOppositeLive ? 31 : 32
          for (const target of multi) {
            const connection = connections.get(target.connectionId)
            if (connection && connections.isLive(connection.id)) addConnection(connection, primaryCap)
          }
        } else if (live(node) && node.kind === 'server') {
          const connection = connections.get(node.connectionId)
          if (connection) addConnection(connection)
        }
        // Also include connected live server(s) of the other engine (or all connected servers if invoked from the palette).
        const seededProviders = new Set(seeded.map(item => item.provider))
        if (seededProviders.size === 0 && hasLiveSql && hasLiveBq) {
          const firstSql = liveConnections.find(connection => providerOf(connection) === 'sqlserver')
          const firstBq = liveConnections.find(connection => providerOf(connection) === 'bigquery')
          if (firstSql) addConnection(firstSql)
          if (firstBq) addConnection(firstBq)
        }
        for (const connection of liveConnections) {
          const provider = providerOf(connection)
          if (seededProviders.size === 0 || !seededProviders.has(provider)) addConnection(connection)
        }
        if (!seeded.length) return
        documents.openMultiQuery({ mode: 'cross', targets: seeded })
        frame(() => documents.boundEditor?.focus())
      }
    }),
    commands.register('explorer.refreshSelected', {
      when: () => explorer.multiSelectedTargets().length >= 2,
      unavailable: () => connections.live().length === 0
        ? 'Connect to a server first.'
        : 'Select two or more servers in Object Explorer to refresh together.',
      run: () => {
        for (const target of explorer.multiSelectedTargets()) {
          explorer.refresh(target.rowId)
          explorerStatus?.refresh(target.connectionId)
          objectSearch?.refreshNode(target.connectionId, { type: 'object', object: { kind: 'server' } })
        }
      }
    }),
    commands.register('explorer.clearMultiSelect', {
      when: () => explorer.getSnapshot().multiSelected.length > 0,
      unavailable: () => connections.live().length === 0
        ? 'Connect to a server first.'
        : 'No servers are currently selected in Object Explorer.',
      run: () => explorer.clearMultiSelect()
    }),
    commands.register('explorer.disconnectSelected', {
      when: () => {
        if (!disconnectCoordinator) return false
        const selected = explorer.multiSelectedTargets()
        return selected.length >= 2 && selected.some(target => !!target.targetId)
      },
      unavailable: () => connections.live().length === 0
        ? 'Connect to a server first.'
        : 'Select two or more servers in Object Explorer to disconnect together.',
      run: async () => {
        const selected = explorer.multiSelectedTargets()
        if (selected.length < 2 || !disconnectCoordinator) return
        const targetIds = selected.map(target => target.targetId).filter((id): id is string => !!id)
        if (!targetIds.length) return
        const outcomes = await disconnectCoordinator.disconnectMany(targetIds)
        let firstError: string | undefined
        let firstWarning: string | undefined
        for (const outcome of outcomes.values()) {
          if ('error' in outcome && outcome.error) { firstError = outcome.error; break }
          if (!firstWarning && 'warning' in outcome && outcome.warning) firstWarning = outcome.warning
        }
        if (firstError) commands.reportError(firstError)
        else if (firstWarning) commands.reportWarning(firstWarning)
      }
    }),
    commands.register('explorer.selectAllSqlServers', {
      when: () => explorer.rootIds.filter(id => explorer.serverProvider(id) === 'sqlserver' && !explorer.node(id)?.lost && connections.isLive(explorer.node(id)?.connectionId ?? '')).length >= 2,
      unavailable: () => 'Connect two or more SQL Servers to select all.',
      run: () => {
        explorer.selectAllServersByProvider('sqlserver', { silentNotice: !!notifications })
        const notice = explorer.getSnapshot().multiSelectNotice
        if (notice) notifications?.notify({ severity: 'info', key: 'explorer.multiSelect.engineLock', message: notice })
      }
    }),
    commands.register('explorer.selectAllBigQueryProjects', {
      when: () => explorer.rootIds.filter(id => explorer.serverProvider(id) === 'bigquery' && !explorer.node(id)?.lost && connections.isLive(explorer.node(id)?.connectionId ?? '')).length >= 2,
      unavailable: () => 'Connect two or more BigQuery projects to select all.',
      run: () => {
        explorer.selectAllServersByProvider('bigquery', { silentNotice: !!notifications })
        const notice = explorer.getSnapshot().multiSelectNotice
        if (notice) notifications?.notify({ severity: 'info', key: 'explorer.multiSelect.engineLock', message: notice })
      }
    })
  ]
  return {
    dispose: () => {
      disposed = true
      for (const run of folderConnectRuns.values()) run.controller.abort()
      folderConnectRuns.clear()
      registrations.forEach(registration => registration.dispose())
    }
  }
}
