import { useId, useMemo } from 'react'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import DocumentFrame from '../kit/DocumentFrame'
import SearchPanel from './SearchPanel'
import ServerPicker, { allServersValue, serverPickerOptions } from './ServerPicker'
import { isLiveConnection } from '../services/connection-availability'

export { indexSummary, searchHitPath, unindexedServers } from './SearchPanel'

/** Search Objects: a server's object index searched by name and inside module definitions, with Match Case, Whole Word and Regex,
 *  as Object Explorer's box searches it, in a tab of its own with a server picker, which can also search all connected servers. */
export default function ObjectSearch({ documentId }: { readonly documentId: string }) {
  const { objectSearch, connections } = useWorkbench()
  const state = useServiceSelector(objectSearch, snapshot => snapshot.documents[documentId])
  const connectionKey = useServiceSelector(connections, list => list
    .map(item => `${item.id}:${isLiveConnection(item) ? 1 : 0}:${item.displayName ?? ''}:${item.server}:${item.serverVersion ?? ''}:${item.color ?? ''}:${item.options.environment ?? ''}`)
    .join('|'))
  const labelId = useId(), pickerId = useId()
  const connectionList = useMemo(() => connections.getSnapshot(), [connections, connectionKey])
  const picker = useMemo(() => {
    if (!state) return false
    const live = connectionList.filter(isLiveConnection)
    return (live.length > 1 || state.allServers) && <div className="object-search-server"><span id={labelId}>Server</span>
      <ServerPicker id={pickerId} labelledBy={labelId} options={serverPickerOptions(state, live)} value={state.allServers ? allServersValue : state.connectionId}
        onChange={value => { if (value === allServersValue) objectSearch.setAllServers(documentId); else objectSearch.setConnection(documentId, value) }} />
    </div>
  }, [state, connectionList, labelId, pickerId, objectSearch, documentId])
  if (!state) return null
  const connection = connectionList.find(item => item.id === state.connectionId)
  const live = connectionList.filter(isLiveConnection)
  const server = state.allServers ? 'All servers' : connection?.displayName || connection?.server || 'Disconnected'
  const crumb = state.allServers ? { label: server, title: live.map(item => item.displayName || item.server).join(', ') } : { label: server, ...connection ? { title: `${connection.server} · ${connection.serverVersion}` } : {} }
  return <DocumentFrame id={`object-search-${documentId}`} title="Search Objects" crumbs={[crumb]}
    verbs={[{ command: 'explorer.rebuildIndex' }]} attributes={{ 'data-object-search': documentId }}>
    <SearchPanel searchId={documentId} layout="tab" options={picker} />
  </DocumentFrame>
}
