import { queryStoreViews, type QueryStoreView } from '../../../shared/query-store/catalog'
import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { explorerNodeOf } from '../menus/targets'

function isQueryStoreView(value: string | undefined): value is QueryStoreView {
  return !!value && (queryStoreViews as readonly string[]).includes(value)
}

export function queryStoreContribution({
  commands,
  queryStore,
  explorer,
  documents,
  connections,
  notifications
}: Pick<Workbench, 'commands' | 'queryStore' | 'explorer' | 'documents' | 'connections' | 'notifications'>): Disposable {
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
      if (node.kind === 'database' && node.ref.type === 'object' && node.ref.object.name) {
        return { connectionId: node.connectionId, database: node.ref.object.name, view: 'regressed' }
      }
    }
    const active = documents.active
    if (active?.connectionId && active.database && connections.isLiveSqlServer(active.connectionId)) {
      return { connectionId: active.connectionId, database: active.database, view: 'regressed' }
    }
    const firstSql = connections.getSnapshot().find(c => connections.isLiveSqlServer(c.id))
    if (firstSql) {
      return { connectionId: firstSql.id, database: firstSql.database || 'master', view: 'regressed' }
    }
    return undefined
  }

  return commands.register('queryStore.open', {
    run: args => {
      const target = resolveTarget(args)
      if (!target) {
        notifications.notify({ severity: 'info', key: 'queryStore.open.noTarget', message: 'Connect to a SQL Server database to open Query Store.' })
        return
      }
      queryStore.open(target.connectionId, target.database, target.view)
    }
  })
}
