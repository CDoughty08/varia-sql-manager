import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { formatDeadlockSummary, resourceKindLabel } from '../../../shared/deadlocks/parser'
import type { DeadlockGraph, DeadlockProcess, DeadlockResource } from '../../../shared/deadlocks/schema'
import { resolveBuiltin } from '../../../shared/theme/resolve'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import StateChipPopover from '../kit/StateChipPopover'
import StatusPill from '../kit/StatusPill'
import { DeadlockCanvas, deadlockCanvasColors, type DeadlockCanvasColors } from './DeadlockCanvas'
import { layoutDeadlockGraph } from './layout'

export interface DeadlockViewerProps {
  readonly graph: DeadlockGraph
  readonly timestampUtc?: string
  readonly sourceLabel?: string
  readonly onOpenXml?: () => void
  readonly onSaveXdl?: () => void
}

const fallbackColors: DeadlockCanvasColors = deadlockCanvasColors(resolveBuiltin('dark').colors)

function formatZoom(scale: number): string {
  const pct = scale * 100
  return pct > 0 && pct < 1 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`
}

function formatProcessTitle(proc: DeadlockProcess): string {
  return proc.spid !== undefined ? `SPID ${proc.spid}` : proc.id
}

export default function DeadlockViewer({ graph, timestampUtc, sourceLabel, onOpenXml, onSaveXdl }: DeadlockViewerProps) {
  const workbench = useOptionalWorkbench()
  const themeService = workbench?.theme
  const themeState = themeService?.getSnapshot?.()
  const [themeColors, setThemeColors] = useState<DeadlockCanvasColors>(() =>
    themeState ? deadlockCanvasColors(themeState.active.colors) : fallbackColors
  )

  useEffect(() => {
    if (!themeService?.getSnapshot || !themeService?.subscribe) return
    const sync = () => setThemeColors(deadlockCanvasColors(themeService.getSnapshot().active.colors))
    sync()
    return themeService.subscribe(sync)
  }, [themeService])

  const layout = useMemo(() => layoutDeadlockGraph(graph), [graph])
  const defaultSelected = useMemo(() => {
    const victim = graph.processes.find(p => p.isVictim)
    return victim?.id ?? graph.processes[0]?.id ?? graph.resources[0]?.id ?? ''
  }, [graph])

  const [selectedId, setSelectedId] = useState<string>(defaultSelected)
  const [inspectorTab, setInspectorTab] = useState<'details' | 'matrix'>('details')
  const [zoom, setZoom] = useState<number>(1)
  const [webglFailed, setWebglFailed] = useState(false)
  const [noticesOpen, setNoticesOpen] = useState(false)
  const isEmpty = graph.processes.length === 0 && graph.resources.length === 0

  useEffect(() => {
    setSelectedId(current => {
      if (current && (graph.processes.some(p => p.id === current) || graph.resources.some(r => r.id === current))) {
        return current
      }
      return defaultSelected
    })
  }, [graph, defaultSelected])

  const canvasHostRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<DeadlockCanvas | null>(null)
  const canvasGraphRef = useRef(graph)
  const canvasLayoutRef = useRef(layout)
  const canvasSelectedRef = useRef(selectedId)
  const themeColorsRef = useRef(themeColors)
  const optionRefs = useRef(new Map<string, HTMLButtonElement>())
  themeColorsRef.current = themeColors
  canvasGraphRef.current = graph
  canvasLayoutRef.current = layout
  canvasSelectedRef.current = selectedId
  const mountedGraphRef = useRef<DeadlockGraph | null>(null)

  useEffect(() => {
    const root = canvasHostRef.current
    if (!root || webglFailed || isEmpty) return
    const initialGraph = canvasGraphRef.current
    const initialLayout = canvasLayoutRef.current
    const canvas = new DeadlockCanvas({
      root,
      graph: initialGraph,
      layout: initialLayout,
      colors: themeColorsRef.current,
      selectedId: canvasSelectedRef.current,
      select: id => setSelectedId(id),
      cameraChanged: cam => setZoom(cam.scale),
      failed: () => setWebglFailed(true)
    })
    canvasRef.current = canvas
    mountedGraphRef.current = initialGraph
    return () => {
      canvas.dispose()
      if (canvasRef.current === canvas) canvasRef.current = null
      mountedGraphRef.current = null
    }
  }, [webglFailed, isEmpty])

  useEffect(() => {
    if (!canvasRef.current || mountedGraphRef.current === graph) return
    mountedGraphRef.current = graph
    const current = canvasSelectedRef.current
    const preserved = current && (graph.processes.some(p => p.id === current) || graph.resources.some(r => r.id === current))
      ? current
      : defaultSelected
    canvasRef.current.setData(graph, layout, preserved)
  }, [graph, layout, defaultSelected])

  useEffect(() => {
    canvasRef.current?.setColors(themeColors)
  }, [themeColors])

  useEffect(() => {
    if (selectedId) canvasRef.current?.select(selectedId, false)
  }, [selectedId])

  const selectAndReveal = useCallback((id: string) => {
    setSelectedId(id)
    canvasRef.current?.select(id, true)
  }, [])

  const selectableIds = useMemo(
    () => [...graph.processes.map(p => p.id), ...graph.resources.map(r => r.id)],
    [graph.processes, graph.resources]
  )
  const handleNodeListKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (!selectableIds.length) return
    const index = selectableIds.indexOf(selectedId)
    let next: number | undefined
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1 + selectableIds.length) % selectableIds.length
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + selectableIds.length) % selectableIds.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = selectableIds.length - 1
    if (next === undefined) return
    event.preventDefault()
    const nextId = selectableIds[next]
    selectAndReveal(nextId)
    optionRefs.current.get(nextId)?.focus()
  }, [selectableIds, selectedId, selectAndReveal])

  const copyText = useCallback(async (text: string, label: string) => {
    try {
      const result = await window.varia.writeClipboardText(text)
      if (result.ok) workbench?.notifications.notify({ severity: 'info', message: `${label} copied to clipboard.` })
      else workbench?.notifications.notify({ severity: 'warning', message: result.error })
    } catch {
      workbench?.notifications.notify({ severity: 'warning', message: `Could not copy ${label.toLowerCase()}.` })
    }
  }, [workbench])

  const handleCopySummary = useCallback(() => {
    void copyText(formatDeadlockSummary(graph, timestampUtc), 'Deadlock graph summary')
  }, [copyText, graph, timestampUtc])

  const procById = useMemo(() => new Map(graph.processes.map(p => [p.id, p])), [graph.processes])
  const resById = useMemo(() => new Map(graph.resources.map(r => [r.id, r])), [graph.resources])
  const selectedProcess = procById.get(selectedId)
  const selectedResource = resById.get(selectedId)
  const victimCount = useMemo(() => graph.processes.filter(p => p.isVictim).length, [graph.processes])

  if (isEmpty) {
    return <div className="deadlock-viewer">
      <EmptyState icon="graph" title="Empty deadlock graph" detail="This deadlock XML contains no processes or lock resources."
        actions={onOpenXml ? [{ label: 'Open XML', run: onOpenXml }] : []} />
    </div>
  }

  return <div className="deadlock-viewer" data-deadlock-viewer="">
    <div className="deadlock-toolbar" role="toolbar" aria-label="Deadlock graph controls">
      <div className="deadlock-toolbar-group">
        <button type="button" className="icon-button" aria-label="Zoom out" title="Zoom out" disabled={webglFailed} onClick={() => canvasRef.current?.zoom(1 / 1.2)}>
          <Icon name="zoom-out" />
        </button>
        <button type="button" className="deadlock-zoom-btn" aria-label="Reset zoom to 100%" title="Reset zoom to 100%" disabled={webglFailed} onClick={() => canvasRef.current?.actualSize()}>
          {formatZoom(zoom)}
        </button>
        <button type="button" className="icon-button" aria-label="Zoom in" title="Zoom in" disabled={webglFailed} onClick={() => canvasRef.current?.zoom(1.2)}>
          <Icon name="zoom-in" />
        </button>
        <button type="button" className="deadlock-tool-btn" title="Fit graph to view" disabled={webglFailed} onClick={() => canvasRef.current?.fit()}>
          <Icon name="screen-full" /><span>Fit</span>
        </button>
      </div>

      <div className="deadlock-toolbar-summary" aria-label="Deadlock summary">
        <StatusPill tone="critical" size="small" icon="error" label={`${victimCount} ${victimCount === 1 ? 'Victim' : 'Victims'}`} />
        <span className="deadlock-toolbar-stat">{graph.processes.length} {graph.processes.length === 1 ? 'Process' : 'Processes'}</span>
        <span className="deadlock-toolbar-stat">{graph.resources.length} {graph.resources.length === 1 ? 'Resource' : 'Resources'}</span>
        {sourceLabel && <span className="deadlock-toolbar-stat">{sourceLabel}</span>}
        {timestampUtc && <span className="deadlock-toolbar-stat" title={timestampUtc}>{timestampUtc.replace('T', ' ').replace('Z', ' UTC')}</span>}
        {graph.notices.length > 0 && (
          <StateChipPopover
            open={noticesOpen}
            onOpenChange={setNoticesOpen}
            tone="warning"
            placement="below"
            triggerAriaLabel={`${graph.notices.length} parser notices`}
            triggerContent={<><Icon name="warning" /><span>{graph.notices.length} {graph.notices.length === 1 ? 'Notice' : 'Notices'}</span></>}
            popoverAriaLabel="Deadlock parser notices">
            <ul className="deadlock-notice-list">
              {graph.notices.map((notice, idx) => <li key={idx}>{notice}</li>)}
            </ul>
          </StateChipPopover>
        )}
      </div>

      <div className="deadlock-toolbar-actions">
        <button type="button" className="deadlock-tool-btn" onClick={handleCopySummary} title="Copy structured deadlock summary">
          <Icon name="copy" /><span>Copy Summary</span>
        </button>
        {onOpenXml && (
          <button type="button" className="deadlock-tool-btn" onClick={onOpenXml} title="Open raw deadlock XML">
            <Icon name="code" /><span>Open XML</span>
          </button>
        )}
        {onSaveXdl && (
          <button type="button" className="deadlock-tool-btn" onClick={onSaveXdl} title="Save deadlock graph as .xdl">
            <Icon name="save" /><span>Save .xdl…</span>
          </button>
        )}
      </div>
    </div>

    <div className="deadlock-workspace">
      <div className="deadlock-canvas-pane">
        <div className="deadlock-node-strip" role="listbox" aria-label="Deadlock graph nodes" onKeyDown={handleNodeListKeyDown}>
          {graph.processes.map((proc, index) => {
            const active = selectedId ? selectedId === proc.id : index === 0
            return <button
              key={proc.id}
              ref={el => { if (el) optionRefs.current.set(proc.id, el); else optionRefs.current.delete(proc.id) }}
              type="button"
              role="option"
              tabIndex={active ? 0 : -1}
              aria-selected={selectedId === proc.id}
              className="deadlock-node-chip"
              data-kind="process"
              data-victim={proc.isVictim ? '' : undefined}
              onClick={() => selectAndReveal(proc.id)}>
              <span className="deadlock-node-chip-label">{formatProcessTitle(proc)}</span>
              {proc.isVictim && <span className="deadlock-victim-tag">VICTIM</span>}
            </button>
          })}
          {graph.resources.map((res, index) => {
            const active = selectedId ? selectedId === res.id : graph.processes.length === 0 && index === 0
            return <button
              key={res.id}
              ref={el => { if (el) optionRefs.current.set(res.id, el); else optionRefs.current.delete(res.id) }}
              type="button"
              role="option"
              tabIndex={active ? 0 : -1}
              aria-selected={selectedId === res.id}
              className="deadlock-node-chip"
              data-kind="resource"
              onClick={() => selectAndReveal(res.id)}>
              <span className="deadlock-node-chip-label">{res.displayName}</span>
            </button>
          })}
        </div>

        {webglFailed ? (
          <div className="deadlock-fallback" role="region" aria-label="Deadlock graph fallback view">
            <div className="deadlock-fallback-grid">
              {graph.processes.map(proc => (
                <button
                  key={proc.id}
                  type="button"
                  className="deadlock-fallback-card"
                  data-selected={selectedId === proc.id ? '' : undefined}
                  data-victim={proc.isVictim ? '' : undefined}
                  onClick={() => setSelectedId(proc.id)}>
                  <div className="deadlock-fallback-head">
                    <strong>{formatProcessTitle(proc)}</strong>
                    <StatusPill tone={proc.isVictim ? 'critical' : 'info'} size="small" icon={null} label={proc.isVictim ? 'VICTIM' : 'SURVIVOR'} />
                  </div>
                  <div className="deadlock-fallback-meta">{[proc.loginName, proc.hostName, proc.clientApp].filter(Boolean).join(' · ')}</div>
                </button>
              ))}
              {graph.resources.map(res => (
                <button
                  key={res.id}
                  type="button"
                  className="deadlock-fallback-card"
                  data-kind="resource"
                  data-selected={selectedId === res.id ? '' : undefined}
                  onClick={() => setSelectedId(res.id)}>
                  <div className="deadlock-fallback-head">
                    <strong>{res.displayName}</strong>
                    <StatusPill tone="neutral" size="small" icon={null} label={resourceKindLabel(res.kind, res.rawKind)} />
                  </div>
                  {res.detail && <div className="deadlock-fallback-meta">{res.detail}</div>}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="deadlock-canvas-host" ref={canvasHostRef} data-deadlock-canvas="" aria-label="Deadlock graph canvas" />
        )}

        <div className="deadlock-legend" aria-hidden="true">
          <span className="deadlock-legend-item"><span className="deadlock-legend-line" data-kind="owner" />Owner (Resource <Icon name="arrow-right" /> Process)</span>
          <span className="deadlock-legend-item"><span className="deadlock-legend-line" data-kind="waiter" />Waiter (Process <Icon name="arrow-right" /> Resource)</span>
        </div>
      </div>

      <aside className="deadlock-inspector" aria-label="Deadlock inspector">
        <div className="deadlock-inspector-tabs" role="tablist" aria-label="Inspector sections">
          <button type="button" role="tab" aria-selected={inspectorTab === 'details'} onClick={() => setInspectorTab('details')}>
            Inspector
          </button>
          <button type="button" role="tab" aria-selected={inspectorTab === 'matrix'} onClick={() => setInspectorTab('matrix')}>
            Lock Matrix ({graph.edges.length})
          </button>
        </div>

        <div className="deadlock-inspector-body">
          {inspectorTab === 'details' ? (
            selectedProcess ? (
              <ProcessInspector
                process={selectedProcess}
                graph={graph}
                resById={resById}
                onSelectResource={selectAndReveal}
                onCopySql={sql => void copyText(sql, 'SQL input buffer')}
              />
            ) : selectedResource ? (
              <ResourceInspector
                resource={selectedResource}
                graph={graph}
                procById={procById}
                onSelectProcess={selectAndReveal}
              />
            ) : (
              <EmptyState icon="info" title="Select a node" detail="Click a process or resource on the canvas to inspect its SQL, execution stack, and locks." />
            )
          ) : (
            <LockMatrix graph={graph} procById={procById} resById={resById} selectedId={selectedId} onSelect={selectAndReveal} />
          )}
        </div>
      </aside>
    </div>
  </div>
}

function ProcessInspector({
  process,
  graph,
  resById,
  onSelectResource,
  onCopySql
}: {
  readonly process: DeadlockProcess
  readonly graph: DeadlockGraph
  readonly resById: ReadonlyMap<string, DeadlockResource>
  readonly onSelectResource: (id: string) => void
  readonly onCopySql: (sql: string) => void
}) {
  const procEdges = useMemo(() => graph.edges.filter(e => e.processId === process.id), [graph.edges, process.id])
  const facts: readonly [string, string | undefined][] = [
    ['SPID', process.spid !== undefined ? `${process.spid}${process.ecid ? ` (ECID ${process.ecid})` : ''}` : undefined],
    ['Login', process.loginName],
    ['Host', process.hostName ? `${process.hostName}${process.hostPid ? ` (PID ${process.hostPid})` : ''}` : undefined],
    ['Application', process.clientApp],
    ['Database', process.currentDbName ?? (process.currentDb !== undefined ? `DB ID ${process.currentDb}` : undefined)],
    ['Isolation Level', process.isolationLevel],
    ['Transaction', process.transactionName],
    ['Open Trans', process.tranCount !== undefined ? String(process.tranCount) : undefined],
    ['Wait Time', process.waitTimeMs !== undefined ? `${process.waitTimeMs.toLocaleString('en-US')} ms` : undefined],
    ['Wait Resource', process.waitResource],
    ['Lock Mode', process.lockMode],
    ['Log Used', process.logUsed !== undefined ? `${process.logUsed.toLocaleString('en-US')} bytes` : undefined],
    ['Status', process.status],
    ['Priority', process.priority !== undefined ? String(process.priority) : undefined],
    ['Last Tran Started', process.lastTranStarted],
    ['Last Batch Started', process.lastBatchStarted]
  ]

  return <div className="deadlock-inspector-section">
    <div className="deadlock-inspector-header">
      <div className="deadlock-inspector-title">
        <strong>{formatProcessTitle(process)}</strong>
        <StatusPill tone={process.isVictim ? 'critical' : 'info'} size="small" icon={process.isVictim ? 'error' : null} label={process.isVictim ? 'VICTIM' : 'SURVIVOR'} />
      </div>
      <span className="deadlock-inspector-id">{process.id}</span>
    </div>

    <dl className="deadlock-facts">
      {facts.filter(([, v]) => v !== undefined && v !== '').map(([label, value]) => (
        <div key={label} className="deadlock-fact-row">
          <dt>{label}</dt>
          <dd title={value}>{value}</dd>
        </div>
      ))}
    </dl>

    {process.inputBuffer && (
      <div className="deadlock-block">
        <div className="deadlock-block-head">
          <h4>SQL Input Buffer</h4>
          <button type="button" className="deadlock-mini-btn" onClick={() => onCopySql(process.inputBuffer!)}>
            <Icon name="copy" /><span>Copy SQL</span>
          </button>
        </div>
        <pre className="deadlock-sql">{process.inputBuffer}</pre>
      </div>
    )}

    {process.frames.length > 0 && (
      <div className="deadlock-block">
        <div className="deadlock-block-head">
          <h4>Execution Stack ({process.frames.length})</h4>
        </div>
        <ol className="deadlock-stack">
          {process.frames.map((frame, i) => (
            <li key={i} className="deadlock-frame">
              <div className="deadlock-frame-head">
                <span className="deadlock-frame-proc">{frame.procName || 'adhoc'}</span>
                {frame.line !== undefined && <span className="deadlock-frame-line">line {frame.line}</span>}
              </div>
              {frame.text && <pre className="deadlock-sql">{frame.text}</pre>}
            </li>
          ))}
        </ol>
      </div>
    )}

    {procEdges.length > 0 && (
      <div className="deadlock-block">
        <div className="deadlock-block-head">
          <h4>Locks ({procEdges.length})</h4>
        </div>
        <ul className="deadlock-edge-list">
          {procEdges.map(edge => {
            const res = resById.get(edge.resourceId)
            return <li key={edge.id}>
              <button type="button" className="deadlock-edge-link" onClick={() => onSelectResource(edge.resourceId)}>
                <StatusPill tone={edge.kind === 'waiter' ? 'warning' : 'info'} size="small" icon={null} label={`${edge.kind === 'waiter' ? 'WAITS' : 'OWNS'} ${edge.mode}`} />
                <span className="deadlock-edge-target">{res?.displayName ?? edge.resourceId}</span>
              </button>
            </li>
          })}
        </ul>
      </div>
    )}
  </div>
}

function ResourceInspector({
  resource,
  graph,
  procById,
  onSelectProcess
}: {
  readonly resource: DeadlockResource
  readonly graph: DeadlockGraph
  readonly procById: ReadonlyMap<string, DeadlockProcess>
  readonly onSelectProcess: (id: string) => void
}) {
  const resEdges = useMemo(() => graph.edges.filter(e => e.resourceId === resource.id), [graph.edges, resource.id])
  const facts: readonly [string, string | undefined][] = [
    ['Lock Type', resourceKindLabel(resource.kind, resource.rawKind)],
    ['Object', resource.objectName],
    ['Index', resource.indexName],
    ['Mode', resource.mode],
    ['Database ID', resource.dbId !== undefined ? String(resource.dbId) : undefined],
    ['HoBT ID', resource.hobtId],
    ['Associated Object', resource.associatedObjectId],
    ['File : Page', resource.fileId && resource.pageId ? `${resource.fileId}:${resource.pageId}` : undefined],
    ['Subresource', resource.subresource],
    ['Lock Partition', resource.lockPartition]
  ]

  return <div className="deadlock-inspector-section">
    <div className="deadlock-inspector-header">
      <div className="deadlock-inspector-title">
        <strong>{resource.displayName}</strong>
        <StatusPill tone="neutral" size="small" icon={null} label={resourceKindLabel(resource.kind, resource.rawKind)} />
      </div>
      {resource.detail && <span className="deadlock-inspector-id">{resource.detail}</span>}
    </div>

    <dl className="deadlock-facts">
      {facts.filter(([, v]) => v !== undefined && v !== '').map(([label, value]) => (
        <div key={label} className="deadlock-fact-row">
          <dt>{label}</dt>
          <dd title={value}>{value}</dd>
        </div>
      ))}
    </dl>

    <div className="deadlock-block">
      <div className="deadlock-block-head">
        <h4>Owners &amp; Waiters ({resEdges.length})</h4>
      </div>
      <ul className="deadlock-edge-list">
        {resEdges.map(edge => {
          const proc = procById.get(edge.processId)
          const label = proc ? formatProcessTitle(proc) : edge.processId
          return <li key={edge.id}>
            <button type="button" className="deadlock-edge-link" onClick={() => onSelectProcess(edge.processId)}>
              <StatusPill tone={edge.kind === 'waiter' ? 'warning' : 'info'} size="small" icon={null} label={`${edge.kind === 'waiter' ? 'WAITS' : 'OWNS'} ${edge.mode}`} />
              <span className="deadlock-edge-target">{label}{proc?.isVictim ? ' (VICTIM)' : ''}</span>
            </button>
          </li>
        })}
      </ul>
    </div>
  </div>
}

function LockMatrix({
  graph,
  procById,
  resById,
  selectedId,
  onSelect
}: {
  readonly graph: DeadlockGraph
  readonly procById: ReadonlyMap<string, DeadlockProcess>
  readonly resById: ReadonlyMap<string, DeadlockResource>
  readonly selectedId: string
  readonly onSelect: (id: string) => void
}) {
  if (graph.edges.length === 0) {
    return <EmptyState icon="lock" title="No lock edges" detail="No owner or waiter lock relationships were recorded in this deadlock graph." />
  }
  return <div className="deadlock-matrix-wrap">
    <table className="deadlock-matrix" aria-label="Deadlock lock matrix">
      <thead>
        <tr>
          <th>Process</th>
          <th>Role</th>
          <th>Mode</th>
          <th>Resource</th>
        </tr>
      </thead>
      <tbody>
        {graph.edges.map(edge => {
          const proc = procById.get(edge.processId)
          const res = resById.get(edge.resourceId)
          const active = selectedId === edge.processId || selectedId === edge.resourceId
          return <tr key={edge.id} data-selected={active ? '' : undefined} onClick={() => onSelect(edge.processId)}>
            <td>
              <button type="button" className="deadlock-matrix-link" onClick={e => { e.stopPropagation(); onSelect(edge.processId) }}>
                {proc ? formatProcessTitle(proc) : edge.processId}
                {proc?.isVictim && <span className="deadlock-victim-tag">VICTIM</span>}
              </button>
            </td>
            <td>
              <StatusPill tone={edge.kind === 'waiter' ? 'warning' : 'info'} size="small" icon={null} label={edge.kind === 'waiter' ? 'Waiter' : 'Owner'} />
            </td>
            <td className="deadlock-mode-cell">{edge.mode}</td>
            <td>
              <button type="button" className="deadlock-matrix-link" onClick={e => { e.stopPropagation(); onSelect(edge.resourceId) }}>
                {res?.displayName ?? edge.resourceId}
              </button>
            </td>
          </tr>
        })}
      </tbody>
    </table>
  </div>
}
