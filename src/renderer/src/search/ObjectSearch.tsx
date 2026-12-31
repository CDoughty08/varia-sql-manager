import { useId, useMemo } from 'react'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { connectionLabels } from '../connection-labels'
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
  const connectionList = useServiceSnapshot(connections)
  const labelId = useId(), pickerId = useId()
  const live = useMemo(() => connectionList.filter(isLiveConnection), [connectionList])
  const labels = useMemo(() => connectionLabels(live), [live])
  const picker = useMemo(() => {
    if (!state) return false
    return (live.length > 1 || state.allServers) && <div className="object-search-server"><span id={labelId}>Server</span>
      <ServerPicker id={pickerId} labelledBy={labelId} options={serverPickerOptions(state, live)} value={state.allServers ? allServersValue : state.connectionId}
        onChange={value => { if (value === allServersValue) objectSearch.setAllServers(documentId); else objectSearch.setConnection(documentId, value) }} />
    </div>
  }, [state, live, labelId, pickerId, objectSearch, documentId])
  if (!state) return null
  const connection = connectionList.find(item => item.id === state.connectionId)
  const name = labels.get(state.connectionId)
  const server = name?.shortLabel ?? connection?.displayName ?? connection?.server ?? 'Disconnected'
  const crumb = state.allServers
    ? { label: 'All servers', title: live.map(item => labels.get(item.id)!.shortLabel).join(', ') }
    : { label: server, ...connection ? { title: [name?.label ?? connection.server, connection.serverVersion, name?.detail].filter(Boolean).join(' · ') } : {} }
  return <DocumentFrame id={`object-search-${documentId}`} title="Search Objects" crumbs={[crumb]}
    verbs={[{ command: 'explorer.rebuildIndex' }]} attributes={{ 'data-object-search': documentId }}>
    <SearchPanel searchId={documentId} layout="tab" options={picker} />
  </DocumentFrame>
}
