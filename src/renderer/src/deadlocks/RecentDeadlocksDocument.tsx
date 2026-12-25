import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { grantStatement, serverStatePermission } from '../../../shared/activity/catalog'
import { parseDeadlockXml } from '../../../shared/deadlocks/parser'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { windows } from '../core/windows'
import Icon from '../Icon'
import DocumentFrame from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import InlineError, { type ErrorAction } from '../kit/InlineError'
import StateChipPopover from '../kit/StateChipPopover'
import StatusPill from '../kit/StatusPill'
import DeadlockViewer from './DeadlockViewer'

function formatTimestamp(iso: string): string {
  if (!iso) return 'Unknown time'
  return iso.replace('T', ' ').replace(/\.\d+Z$/, ' UTC').replace('Z', ' UTC')
}

export default function RecentDeadlocksDocument({ documentId }: { readonly documentId: string }) {
  const { deadlocks, connections, documents, files, notifications } = useWorkbench()
  const state = useServiceSelector(deadlocks, snapshot => snapshot.tabs[documentId])
  const connection = useServiceSelector(connections, list => state ? list.find(c => c.id === state.connectionId) : undefined)
  const [noteOpen, setNoteOpen] = useState(false)
  const itemRefs = useRef(new Map<string, HTMLButtonElement>())

  const handleOpenXml = useCallback((xml: string, deadlockId: string) => {
    const safeId = deadlockId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32)
    documents.openText({
      name: `Deadlock-${safeId}.xml`,
      text: xml,
      kind: 'xml'
    })
    documents.focusActive()
  }, [documents])

  const handleSaveXdl = useCallback((xml: string, deadlockId: string) => {
    const safeId = deadlockId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32)
    void files.saveCopy(`Deadlock-${safeId}.xdl`, xml, 'xdl')
  }, [files])

  const entries = state?.listResult?.entries ?? []
  // The tab opens before its events are read, with the focus on a header button: they take it as they arrive, unless the
  // user has pressed something meanwhile.
  const waiting = useRef<number | undefined>(state?.listResult ? undefined : windows.inputRevision)
  const read = !!state?.listResult
  useLayoutEffect(() => {
    if (!read || waiting.current === undefined) return
    const untouched = waiting.current === windows.inputRevision
    waiting.current = undefined
    if (untouched && documents.getSnapshot().activeId === documentId) documents.focusActive()
  }, [documentId, documents, read])
  const handleListKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!state || !entries.length) return
    const index = entries.findIndex(e => e.id === state.selectedId)
    let next: number | undefined
    if (event.key === 'ArrowDown') next = Math.min(entries.length - 1, (index < 0 ? -1 : index) + 1)
    else if (event.key === 'ArrowUp') next = Math.max(0, (index < 0 ? 1 : index) - 1)
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = entries.length - 1
    if (next === undefined) return
    event.preventDefault()
    const target = entries[next]
    if (target) {
      void deadlocks.select(documentId, target.id, target)
      itemRefs.current.get(target.id)?.focus()
    }
  }, [deadlocks, documentId, entries, state])

  const facts = useMemo(() => {
    if (!state) return []
    const items = [{ label: 'Server', value: connection?.server ?? state.server }]
    if (state.listResult?.sourceUsed) {
      const label = state.listResult.sourceUsed === 'both' ? 'ring_buffer + .xel' : state.listResult.sourceUsed === 'xel' ? 'Latest .xel' : 'ring_buffer'
      items.push({ label: 'Source', value: label })
    }
    return items
  }, [connection?.server, state])

  const detailResult = state?.detail?.result
  const parsedDetail = useMemo(() => {
    if (detailResult?.state !== 'present') return undefined
    if (detailResult.graph) return { ok: true as const, graph: detailResult.graph }
    if (detailResult.xml) return parseDeadlockXml(detailResult.xml)
    return undefined
  }, [detailResult])

  if (!state) return null

  const listResult = state.listResult
  const listState = listResult?.state
  const major = connection?.productVersion ? Number.parseInt(connection.productVersion, 10) : undefined
  const permission = serverStatePermission(Number.isFinite(major) ? major : undefined, connection?.engineEdition)

  // Show warning tone only when actual deadlock coverage was lost (backend coverageLost: .xel failed/timed out/
  // unavailable on a truncated ring_buffer, or read/cache budget cap hit — never merely > limit pagination or a
  // healthy non-truncated ring_buffer).
  const coverageLost = Boolean(
    listResult && (
      listResult.coverageLost
      || (listResult.ringBufferTruncated && listResult.sourceUsed !== 'both')
    )
  )
  const noteTone = coverageLost ? 'warning' : 'info'
  const noteIcon = coverageLost ? 'warning' : 'info'
  const noteLabel = listResult?.ringBufferTruncated
    ? coverageLost ? 'Ring Buffer Truncated' : 'Ring Buffer Supplemented'
    : coverageLost ? 'Partial Results' : 'Note'

  const headerTools = <>
    {listResult?.note && (listState === 'ok' || listState === 'empty') && (
      <StateChipPopover
        open={noteOpen}
        onOpenChange={setNoteOpen}
        tone={noteTone}
        placement="below"
        triggerAriaLabel="Deadlock collection note"
        triggerContent={<><Icon name={noteIcon} /><span>{noteLabel}</span></>}
        popoverAriaLabel="Deadlock collection details">
        <p className="deadlock-popover-text">{listResult.note}</p>
      </StateChipPopover>
    )}
    <button type="button" className="document-verb" disabled={state.loading} onClick={() => void deadlocks.refresh(documentId)}>
      <Icon name="refresh" /><span>Refresh</span>
    </button>
    <button type="button" className="document-verb" onClick={() => void files.open('xdl')}>
      <Icon name="folder-opened" /><span>Open .xdl…</span>
    </button>
  </>

  const renderBody = () => {
    if (state.loading && !state.listResult) {
      return <EmptyState icon="loading" title="Reading recent deadlocks…" detail="Querying system_health Extended Events with OPTION (MAXDOP 1)." />
    }
    if (state.error && (!state.listResult || state.listResult.state === 'error')) {
      return <InlineError className="deadlock-parse-error" message={state.error} actions={[{ label: 'Retry', run: () => void deadlocks.refresh(documentId) }]} />
    }
    if (listState === 'unsupported') {
      return <EmptyState
        icon="info"
        title="Server-level system_health is unavailable here"
        detail={state.listResult?.note ?? 'This SQL Server edition does not expose server-level system_health Extended Events.'}
        actions={[{ label: 'Open .xdl file…', primary: true, run: () => void files.open('xdl') }]}
      />
    }
    if (listState === 'permissionDenied') {
      const actions: ErrorAction[] = []
      if (connection?.login) {
        actions.push({
          label: 'Copy GRANT statement',
          run: () => {
            void window.varia.writeClipboardText(grantStatement(connection.login!, major, connection.engineEdition)).then(res => {
              notifications.notify({ severity: res.ok ? 'info' : 'warning', message: res.ok ? 'GRANT statement copied. Varia never runs it.' : res.error })
            })
          }
        })
      }
      actions.push({ label: 'Retry', run: () => void deadlocks.refresh(documentId) })
      return <InlineError
        className="deadlock-parse-error"
        code="PERMISSION_DENIED"
        message={state.listResult?.note ?? `Viewing system_health deadlocks requires ${permission}.`}
        actions={actions}
      />
    }
    if (listState === 'unavailable') {
      return <EmptyState
        icon="warning"
        title="system_health session unavailable"
        detail={state.listResult?.note ?? 'No active system_health Extended Events target was found on this server.'}
        actions={[{ label: 'Retry', run: () => void deadlocks.refresh(documentId) }, { label: 'Open .xdl file…', run: () => void files.open('xdl') }]}
      />
    }
    if (listState === 'error') {
      return <InlineError
        className="deadlock-parse-error"
        code={state.listResult?.error?.code}
        message={state.listResult?.error?.message ?? 'Could not read system_health deadlocks.'}
        actions={[{ label: 'Retry', run: () => void deadlocks.refresh(documentId) }]}
      />
    }
    if (entries.length === 0) {
      const searched = state.listResult?.sourceUsed === 'ring_buffer'
        ? state.listResult.ringBufferTruncated
          ? 'the truncated system_health ring buffer (its newest events were omitted and the event_file target was not read)'
          : 'the system_health ring buffer (the event_file target was not read)'
        : state.listResult?.sourceUsed === 'xel'
          ? 'the current system_health rollover .xel file'
          : 'the system_health ring buffer or the current system_health rollover .xel file'
      return <EmptyState
        icon="pass"
        title="No recent deadlocks found"
        detail={`No xml_deadlock_report events were found in ${searched}. Older rolled-over system_health*.xel files on the server were not searched; you can open a saved .xdl file directly.`}
        actions={[{ label: 'Refresh', run: () => void deadlocks.refresh(documentId) }, { label: 'Open .xdl file…', run: () => void files.open('xdl') }]}
      />
    }

    const detail = state.detail

    return <div className="deadlock-recent-layout">
      <aside className="deadlock-recent-list" aria-label="Recent deadlocks">
        <div className="deadlock-recent-list-head">
          <span>Recent Deadlocks ({entries.length}{state.listResult?.truncated ? '+' : ''})</span>
        </div>
        <div className="deadlock-recent-items" role="listbox" aria-label="Deadlock events" onKeyDown={handleListKeyDown}>
          {entries.map((entry, index) => {
            const active = state.selectedId ? entry.id === state.selectedId : index === 0
            return <button
              key={entry.id}
              ref={el => { if (el) itemRefs.current.set(entry.id, el); else itemRefs.current.delete(entry.id) }}
              type="button"
              role="option"
              tabIndex={active ? 0 : -1}
              aria-selected={entry.id === state.selectedId}
              className="deadlock-recent-item"
              onClick={() => void deadlocks.select(documentId, entry.id, entry)}>
              <div className="deadlock-recent-item-top">
                <span className="deadlock-recent-time" title={formatTimestamp(entry.timestampUtc)}>{formatTimestamp(entry.timestampUtc)}</span>
                <StatusPill tone="neutral" size="small" icon={null} label={entry.source === 'xel' ? '.xel' : 'ring_buffer'} />
              </div>
              <div className="deadlock-recent-summary" title={entry.summary}>{entry.summary}</div>
              <div className="deadlock-recent-meta">
                {entry.victimSpid !== undefined && <span className="deadlock-victim-tag">Victim SPID {entry.victimSpid}</span>}
                {entry.database && <span title={entry.database}>{entry.database}</span>}
                {entry.victimLogin && <span title={entry.victimLogin}>{entry.victimLogin}</span>}
              </div>
            </button>
          })}
        </div>
      </aside>

      <div className="deadlock-recent-detail">
        {detail?.loading ? (
          <EmptyState icon="loading" title="Loading deadlock graph…" detail="Fetching and parsing xml_deadlock_report payload." />
        ) : detail?.error ? (
          <InlineError className="deadlock-parse-error" message={detail.error} />
        ) : detailResult?.state === 'present' && parsedDetail?.ok ? (
          <DeadlockViewer
            graph={parsedDetail.graph}
            timestampUtc={detailResult.timestampUtc}
            sourceLabel={detailResult.source === 'xel' ? 'system_health (.xel)' : 'system_health (ring_buffer)'}
            onOpenXml={detailResult.xml ? () => handleOpenXml(detailResult.xml!, detailResult.deadlockId) : undefined}
            onSaveXdl={detailResult.xml ? () => handleSaveXdl(detailResult.xml!, detailResult.deadlockId) : undefined}
          />
        ) : detailResult?.state === 'present' && parsedDetail && !parsedDetail.ok ? (
          <InlineError
            className="deadlock-parse-error"
            message={parsedDetail.error}
            actions={detailResult.xml ? [{ label: 'Open XML', run: () => handleOpenXml(detailResult.xml!, detailResult.deadlockId) }] : []}
          />
        ) : detailResult ? (
          <InlineError
            className="deadlock-parse-error"
            code={detailResult.error?.code}
            message={detailResult.note ?? detailResult.error?.message ?? 'Could not load the selected deadlock graph.'}
            actions={[{ label: 'Refresh list', run: () => void deadlocks.refresh(documentId) }]}
          />
        ) : (
          <EmptyState icon="deadlock" title="No deadlock selected" detail="Choose an event from the list to inspect its deadlock graph." />
        )}
      </div>
    </div>
  }

  return <DocumentFrame
    id={`deadlocks-${documentId}`}
    title="Deadlock Graph Viewer"
    crumbs={[{ label: connection?.displayName || connection?.server || state.server }]}
    tools={headerTools}
    facts={facts}
    attributes={{ 'data-deadlocks-document': documentId }}
    body={<div className="document-body deadlock-recent-body">{renderBody()}</div>}
  />
}
