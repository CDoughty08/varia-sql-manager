import type { DatabaseInfo } from '../../../shared/contracts'
import { queryStoreViews, type QueryStoreView } from '../../../shared/query-store/catalog'
import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { explorerNodeOf } from '../menus/targets'
import type { QuickPickItem } from '../quickinput/QuickInputService'

function isQueryStoreView(value: string | undefined): value is QueryStoreView {
  return !!value && (queryStoreViews as readonly string[]).includes(value)
}

/** SQL Server forbids enabling Query Store on master and tempdb. */
function isQueryStoreDisallowedSystemDb(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === 'master' || lower === 'tempdb'
}

function queryStoreDatabaseItems(databases: readonly DatabaseInfo[]): QuickPickItem[] {
  return databases
    .filter(db => !isQueryStoreDisallowedSystemDb(db.name))
    .map(db => ({
      id: db.name,
      label: db.name,
      icon: 'database',
      group: db.isSnapshot ? 'database snapshots' : db.isSystem ? 'system databases' : 'databases'
    }))
}

export function queryStoreContribution({
  commands,
  queryStore,
  explorer,
  documents,
  connections,
  notifications,
  quickInput,
  databaseList
}: Pick<Workbench, 'commands' | 'queryStore' | 'explorer' | 'documents' | 'connections' | 'notifications' | 'quickInput' | 'databaseList'>): Disposable {
  const resolveTarget = (args?: CommandArgs): { readonly connectionId: string; readonly database: string; readonly view: QueryStoreView } | undefined => {
    const node = explorerNodeOf(args) ?? explorer.menuNode(explorer.getSnapshot().selected)
    if (node && node.connectionId && connections.isLiveSqlServer(node.connectionId)) {
      if (node.kind === 'queryStoreView' && node.ref.type === 'object' && node.ref.object.database) {
        const view = isQueryStoreView(node.ref.object.name) ? node.ref.object.name : 'regressed'
        return { connectionId: node.connectionId, database: node.ref.object.database, view }
      }
      if (node.kind === 'folder' && node.folder === 'queryStore' && node.ref.type === 'folder' && node.ref.owner.name) {
        return { connectionId: node.connectionId, database: node.ref.owner.name, view: 'regressed' }
      }
      if (node.kind === 'database' && node.ref.type === 'object' && node.ref.object.name && !isQueryStoreDisallowedSystemDb(node.ref.object.name)) {
        return { connectionId: node.connectionId, database: node.ref.object.name, view: 'regressed' }
      }
      if (node.ref.type === 'object' && node.ref.object.database && !isQueryStoreDisallowedSystemDb(node.ref.object.database)) {
        return { connectionId: node.connectionId, database: node.ref.object.database, view: 'regressed' }
      }
      if (node.ref.type === 'folder') {
        const db = node.ref.owner.database ?? (node.ref.owner.kind === 'database' ? node.ref.owner.name : undefined)
        if (db && !isQueryStoreDisallowedSystemDb(db)) {
          return { connectionId: node.connectionId, database: db, view: 'regressed' }
        }
      }
    }
    const active = documents.active
    if (active?.connectionId && active.database && !isQueryStoreDisallowedSystemDb(active.database) && connections.isLiveSqlServer(active.connectionId)) {
      return { connectionId: active.connectionId, database: active.database, view: 'regressed' }
    }
    return undefined
  }

  const resolveConnectionId = (args?: CommandArgs): string | undefined => {
    const node = explorerNodeOf(args) ?? explorer.menuNode(explorer.getSnapshot().selected)
    if (node?.connectionId && connections.isLiveSqlServer(node.connectionId)) return node.connectionId
    const active = documents.active
    if (active?.connectionId && connections.isLiveSqlServer(active.connectionId)) return active.connectionId
    return connections.getSnapshot().find(c => connections.isLiveSqlServer(c.id))?.id
  }

  const pickDatabase = (connectionId: string): void => {
    const cached = connections.isLive(connectionId) ? databaseList.getSnapshot().get(connectionId) : undefined
    const loadDatabases = async (signal: AbortSignal): Promise<QuickPickItem[]> => {
      if (signal.aborted) return []
      const databases = await databaseList.ensure(connectionId, signal)
      return signal.aborted ? [] : queryStoreDatabaseItems(databases)
    }
    quickInput.show({
      ariaLabel: 'Open Query Store',
      placeholder: 'Select a database to open Query Store',
      noun: 'databases',
      items: cached ? queryStoreDatabaseItems(cached) : loadDatabases,
      onDidAccept: item => {
        if (!connections.isLiveSqlServer(connectionId)) return
        queryStore.open(connectionId, item.id, 'regressed')
      }
    })
  }

  return commands.register('queryStore.open', {
    run: args => {
      const target = resolveTarget(args)
      if (target) {
        queryStore.open(target.connectionId, target.database, target.view)
        return
      }
      const connectionId = resolveConnectionId(args)
      if (!connectionId) {
        notifications.notify({ severity: 'info', key: 'queryStore.open.noTarget', message: 'Connect to a SQL Server database to open Query Store.' })
        return
      }
      pickDatabase(connectionId)
    }
  })
}
