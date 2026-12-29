// What a server dragged from Object Explorer shows over the editor area: the card under a query's tab, the overlay on its
// editor (or Cross-Engine dialect pane), the chip that flies into the tab on a drop, and the tab's swap once the query has
// moved. ServerDropService holds the state; bindServerDrop turns the native drag events into it.
import { useEffect, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { ProviderId } from '../../../shared/providers'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { focusWindowOf, isElement } from '../core/focus'
import type { Disposable } from '../core/types'
import { isBigQueryConnection } from '../services/connection-availability'
import Icon from '../Icon'
import { useUnsentRunWaiting } from '../query-prompts'
import { checkingRun } from '../results/query-status'
import EnvironmentTag from '../EnvironmentTag'
import { dragMembers, explorerTargetDragType, listNames, type DropHover, type DropLanding, type DropPlace, type DropRect, type DropVerdict, type ServerDrag, type ServerDropService } from './server-drop'

/** Whether motion is reduced (the Options setting that follows the system, when it is on). */
const reducedMotion = (doc: Document = document): boolean => doc.documentElement.classList.contains('varia-reduced-motion')
const rectOf = (element: Element): DropRect => { const box = element.getBoundingClientRect(); return { left: box.left, top: box.top, width: box.width, height: box.height } }
const pointRect = (event: DragEvent): DropRect => ({ left: event.clientX - 40, top: event.clientY - 12, width: 80, height: 24 })

interface Place { readonly place: DropPlace; readonly tabId?: string; readonly dialect?: ProviderId; readonly element: HTMLElement }
/** The tab, strip, Cross-Engine dialect pane, or query editor under a drag event inside the editor area. */
export function placeOf(root: HTMLElement, target: EventTarget | null): Place | undefined {
  if (!isElement(target) || !root.contains(target)) return undefined
  const tab = target.closest<HTMLElement>('.dv-tab')
  if (tab) {
    const tabId = tab.querySelector<HTMLElement>('[data-tab-id]')?.dataset.tabId
    return tabId ? { place: 'tab', tabId, element: tab } : undefined
  }
  const strip = target.closest<HTMLElement>('.dv-tabs-and-actions-container')
  if (strip) return target.closest('button, a, input, [role="menu"]') ? undefined : { place: 'strip', element: strip }
  const crossPane = target.closest<HTMLElement>('[data-cross-dialect]')
  if (crossPane) {
    const raw = crossPane.dataset.crossDialect
    const dialect: ProviderId | undefined = raw === 'sqlserver' || raw === 'bigquery' ? raw : undefined
    const tabId = crossPane.dataset.documentId ?? crossPane.closest<HTMLElement>('[data-document-id]')?.dataset.documentId
    if (tabId && dialect) return { place: 'editor', tabId, dialect, element: crossPane }
  }
  const editor = target.closest<HTMLElement>('[data-document-id]')
  return editor?.dataset.documentId ? { place: 'editor', tabId: editor.dataset.documentId, element: editor } : undefined
}

export interface ServerDropBindings {
  /** Whether the drag holds the modifier that inserts the name instead (the explorer.dropServerName gesture). */
  insertHeld(event: DragEvent): boolean
  /** Whether the drag holds the modifier that keeps a single-server query's server and adds the dragged ones (explorer.dropServersAdd). */
  addHeld?(event: DragEvent): boolean
  /** Makes the group a strip belongs to the active one, so a new query opens there. */
  activateGroupOf(element: Element): void
  /** Optional window/group-scoped wrapper when opening a new query onto a strip (routes into popout groups too). */
  openInGroupOf?(element: Element, run: () => void): void
  reportError(error: unknown): void
}
/**
 * Listens on the editor area, in the capture phase so a move never reaches Monaco's own drop (which would insert the
 * name): over a query's tab or editor the drop moves (or adds to) the query; with the insert modifier over the editor it
 * passes through, and Monaco with bindExplorerDrop inserts the name. Over a strip's empty space it opens a new query.
 */
export function bindServerDrop(root: HTMLElement, service: ServerDropService, bindings: ServerDropBindings, windowId = 'main'): Disposable {
  const carried = (event: DragEvent): ServerDrag | undefined => event.dataTransfer && Array.from(event.dataTransfer.types).includes(explorerTargetDragType) ? service.drag : undefined
  const resolve = (event: DragEvent): (DropHover & { element: HTMLElement }) | undefined => {
    const at = placeOf(root, event.target)
    if (!at) return undefined
    const shift = bindings.addHeld?.(event) ?? false
    const verdict: DropVerdict = at.place === 'strip' ? service.stripVerdict() : service.verdict(at.tabId, undefined, at.dialect, shift)
    const box = rectOf(at.element)
    const rect = at.place === 'strip'
      ? { left: Math.max(box.left, Math.min(event.clientX, box.left + box.width)), top: box.top, width: 0, height: box.height }
      : box
    return { place: at.place, tabId: at.tabId, ...at.dialect ? { dialect: at.dialect } : {}, verdict, insert: at.place === 'editor' && bindings.insertHeld(event), shift, rect, windowId, ownerDocument: root.ownerDocument, element: at.element }
  }
  const clearOwnHover = () => {
    const active = service.getSnapshot().hover
    const matchesWindow = !active?.windowId || active.windowId === windowId
    const matchesDoc = !active?.ownerDocument || active.ownerDocument === root.ownerDocument
    if (matchesWindow && matchesDoc) service.hover(undefined)
  }
  const over = (event: DragEvent) => {
    if (!carried(event)) return
    const at = resolve(event)
    if (!at) { clearOwnHover(); return }
    const { element: _element, ...hover } = at
    service.hover(hover)
    if (at.insert) return
    event.stopPropagation()
    if (at.verdict.accept) { event.preventDefault(); event.dataTransfer!.dropEffect = at.verdict.action === 'addTarget' || at.verdict.action === 'upgrade' ? 'copy' : 'move' }
  }
  // Chromium's dragleave rarely names where the pointer went, so only a pointer outside the area clears what is shown.
  const leave = (event: DragEvent) => {
    if (!carried(event)) return
    const box = root.getBoundingClientRect()
    if (event.clientX <= box.left || event.clientY <= box.top || event.clientX >= box.right || event.clientY >= box.bottom) clearOwnHover()
  }
  const drop = (event: DragEvent) => {
    const drag = carried(event)
    if (!drag) return
    const at = resolve(event)
    if (!at || at.insert) return
    event.stopPropagation()
    event.preventDefault()
    if (!at.verdict.accept) { service.end(); return }
    if (at.place === 'strip') {
      if (bindings.openInGroupOf) bindings.openInGroupOf(at.element, () => service.openQuery(drag))
      else { bindings.activateGroupOf(at.element); service.openQuery(drag) }
      return
    }
    const plate = at.place === 'editor' ? root.ownerDocument.querySelector('.server-drop-plate') : null
    focusWindowOf(root)
    service.moveQuery(at.tabId!, plate ? rectOf(plate) : pointRect(event), drag, at.dialect, windowId, !!at.shift).catch(bindings.reportError)
  }
  root.addEventListener('dragover', over, true)
  root.addEventListener('dragleave', leave, true)
  root.addEventListener('drop', drop, true)
  return { dispose: () => { root.removeEventListener('dragover', over, true); root.removeEventListener('dragleave', leave, true); root.removeEventListener('drop', drop, true) } }
}

/** Marks the tabs while a drag is in flight (`data-server-drag` on the area, `data-server-drop` on the tab under it). */
function useTabMarks(root: HTMLElement | null, dragging: boolean, hover: DropHover | undefined): void {
  useEffect(() => {
    if (!root) return
    if (dragging) root.dataset.serverDrag = ''
    else delete root.dataset.serverDrag
  }, [root, dragging])
  const tabId = hover?.place === 'tab' ? hover.tabId : undefined, accept = hover?.verdict.accept
  useEffect(() => {
    const tab = tabId && root ? root.querySelector(`[data-tab-id="${CSS.escape(tabId)}"]`)?.closest<HTMLElement>('.dv-tab') : undefined
    if (!tab) return
    tab.dataset.serverDrop = accept ? 'accept' : 'refuse'
    return () => { delete tab.dataset.serverDrop }
  }, [root, tabId, accept])
}

/** The card under a tab, the plate on an editor/pane and the line under a strip: what the drop will do. */
function DropCard({ hover, drag, mode }: { hover: DropHover; drag: ServerDrag; mode: 'card' | 'plate' }) {
  const { documents, connections, gestures, serverDrop } = useWorkbench()
  const all = useServiceSnapshot(connections)
  const waiting = useUnsentRunWaiting(hover.tabId ?? '')
  const document = hover.tabId ? documents.get(hover.tabId) : undefined
  const from = all.find(connection => connection.id === document?.connectionId), to = all.find(connection => connection.id === drag.connectionId)
  const toName = drag.server, fromName = from ? from.displayName ?? from.server : 'Disconnected'
  const dragProvider: ProviderId = to && isBigQueryConnection(to) ? 'bigquery' : 'sqlserver'
  const environment = to?.options.environment
  const docName = document?.name ?? 'this query'
  const isMulti = !!document?.multiMode
  const members = dragMembers(drag), several = members.length > 1
  const nameOf = (connectionId: string) => { const connection = all.find(item => item.id === connectionId); return connection ? connection.displayName ?? connection.server : connectionId }
  const noun = (count: number) => dragProvider === 'bigquery' ? count === 1 ? 'BigQuery project' : 'BigQuery projects' : count === 1 ? 'SQL Server' : 'SQL Servers'
  const servers = (count: number) => count === 1 ? 'server' : 'servers'
  const plan = hover.place !== 'strip' && hover.verdict.accept && ((several && hover.verdict.action === 'addTarget') || hover.verdict.action === 'replace' || hover.verdict.action === 'upgrade')
    ? serverDrop.plan(hover.tabId, drag, hover.dialect, !!hover.shift).merge : undefined
  const added = plan?.added ?? []
  const skippedNote = plan && (plan.duplicate.length || plan.overLimit.length) ? [
    plan.duplicate.length ? `${listNames(plan.duplicate.map(nameOf))} ${plan.duplicate.length === 1 ? 'is' : 'are'} already targeted.` : '',
    plan.overLimit.length ? `${listNames(plan.overLimit.map(nameOf))} would pass the limit of 32 servers.` : ''
  ].filter(Boolean).join(' ') : ''
  // Shift swaps what a drop on a single-server query does: keep its server and add (a plain drop moves or replaces).
  // Offer it only when the drop with the opposite Shift state would actually be accepted.
  const add = gestures.modifiers('explorer.dropServersAdd') ? gestures.phrase('explorer.dropServersAdd') : undefined
  const canToggleShift = hover.place !== 'strip' && (typeof serverDrop.verdict === 'function' ? serverDrop.verdict(hover.tabId, drag, hover.dialect, !hover.shift).accept : hover.verdict.accept)
  const shiftHint = add && !isMulti && canToggleShift && from && document?.connectionId && (document.provider ?? 'sqlserver') === dragProvider && (several || document.connectionId !== drag.connectionId)
    ? hover.shift ? `Release the key to ${several ? `replace ${fromName} with these` : `move the query to ${toName}`}.` : `${add[0]!.toUpperCase()}${add.slice(1)} to keep ${fromName} and add ${several ? 'these' : toName} instead.`
    : undefined
  let title: string, body: React.ReactNode = null
  if (hover.place === 'strip') {
    title = several ? `Open a new multi-server query on ${members.length} ${noun(members.length)}` : `Open a new query on ${toName}${drag.database ? ` · ${drag.database}` : ''}`
    if (several) body = <div className="server-drop-note">{listNames(members.map(member => member.server))}</div>
  } else if (!hover.verdict.accept) {
    switch (hover.verdict.reason) {
      case 'notQuery':
        title = 'Only a query can move to another server; this document keeps the server it was opened for.'
        break
      case 'running':
        title = waiting === checkingRun ? `${document?.name ?? 'This query'} is being checked. Cancel the run to change its servers.`
          : waiting ? `${document?.name ?? 'This query'} is waiting for your answer. Answer or cancel its prompt to change its servers.`
            : `${document?.name ?? 'This query'} is executing. Stop the query to change its servers.`
        break
      case 'same':
        title = several
          ? `These ${noun(2)} are already targeted by ${docName}.`
          : isMulti
            ? `${toName} is already targeted by ${docName}.`
            : `This query is already on ${toName}; its session is kept.`
        break
      case 'disconnected':
        title = `${toName} is not connected.`
        break
      case 'busy':
        title = 'Wait for the current operation to finish.'
        break
      case 'wrongEngine':
        title = `${several ? `These ${noun(2)} use` : `${toName} uses`} a different engine than ${docName}. Use New Cross-Engine SELECT… to combine SQL Server and BigQuery.`
        break
      case 'wrongDialectPane':
        title = `Drop ${dragProvider === 'bigquery' ? 'BigQuery' : 'SQL Server'} connections onto the ${dragProvider === 'bigquery' ? 'GoogleSQL' : 'Transact-SQL'} pane.`
        break
      case 'targetLimit':
        title = 'A multi-server query can target at most 32 servers.'
        break
    }
  } else if (hover.verdict.action === 'database') {
    title = `Change ${docName}'s database to ${drag.database}`
  } else if (hover.verdict.action === 'updateTargetDatabase') {
    title = `Change ${toName}'s ${dragProvider === 'bigquery' ? 'dataset' : 'database'} to ${drag.database} in ${docName}`
  } else if (hover.verdict.action === 'replace' || hover.verdict.action === 'upgrade') {
    const count = plan?.targets.length ?? members.length
    const replacing = hover.verdict.action === 'replace'
    title = replacing
      ? `Run ${docName} on ${added.length} ${servers(added.length)}${from ? ` instead of ${fromName}` : ''}`
      : `Add ${several ? `${added.length} ${servers(added.length)}` : toName} to ${docName}`
    body = <>
      <div className="server-drop-move">
        {replacing && from && <><span className="server-drop-from">{fromName}</span><Icon name="arrow-right" /></>}
        {!replacing && <Icon name="add" />}
        <span className="server-drop-to">{listNames(added.map(nameOf))}</span>
      </div>
      <div className="server-drop-note">{`Becomes a multi-server query on ${count} ${noun(count)}.${from ? ` Its session on ${fromName} ends and its results close.` : ''}${skippedNote ? ` ${skippedNote}` : ''}`}</div>
    </>
  } else if (hover.verdict.action === 'addTarget') {
    title = several ? `Add ${added.length} ${servers(added.length)} to ${docName}` : `Add ${toName} to ${docName}`
    const targets = document?.multiTargets ?? []
    const existing = targets.find(item => item.connectionId === drag.connectionId)
      ?? (to?.targetId ? targets.find(item => item.targetId === to.targetId) : undefined)
    const previewDb = drag.database ?? existing?.database ?? to?.database
    const dbText = several ? '' : `${dragProvider === 'bigquery' ? 'Default dataset' : 'Database'}: ${previewDb || (dragProvider === 'bigquery' ? 'none' : 'master')}.`
    const paneNote = document?.multiMode === 'cross'
      ? ` Targets the ${dragProvider === 'bigquery' ? 'GoogleSQL' : 'Transact-SQL'} pane.`
      : ''
    body = <>
      <div className="server-drop-move"><Icon name="add" /><span className="server-drop-to">{several ? listNames(added.map(nameOf)) : toName}</span>{!several && environment && <EnvironmentTag environment={environment} place="list" />}</div>
      <div className="server-drop-note">{[dbText, paneNote.trim(), skippedNote].filter(Boolean).join(' ')}</div>
    </>
  } else {
    title = `Move ${docName} to ${toName}`
    body = <>
      <div className="server-drop-move"><span className="server-drop-from">{fromName}</span><Icon name="arrow-right" /><span className="server-drop-to">{toName}</span>{environment && <EnvironmentTag environment={environment} place="list" />}</div>
      <div className="server-drop-note">{drag.database ? `Database: ${drag.database}.` : `Database: ${to?.database ?? 'the server\'s default'} (its default).`}{from ? ` The query's session on ${fromName} ends.` : ''}</div>
    </>
  }
  const insert = gestures.modifiers('explorer.dropServerName') ? gestures.phrase('explorer.dropServerName') : undefined
  const insertHint = mode === 'plate' && insert ? `${insert[0].toUpperCase()}${insert.slice(1)} to insert the name instead.` : undefined
  const hints = [shiftHint, insertHint].filter(Boolean)
  return <div className={mode === 'plate' ? 'server-drop-plate' : 'server-drop-card'} role="status" aria-label="Server drop" data-refused={!hover.verdict.accept || undefined}>
    {mode === 'plate' && <span className="server-drop-plug" aria-hidden="true"><Icon name={!hover.verdict.accept ? 'circle-slash' : drag.database ? 'database' : dragProvider === 'bigquery' ? 'bigquery' : 'server'} /></span>}
    <div className="server-drop-title">{title}</div>
    {body}
    {hints.length > 0 && <div className="server-drop-hint">{hints.join(' ')}</div>}
  </div>
}

/** The chip that flies from the drop point into the tab; then the tab plays its swap. */
function Landing({ landing, root, service }: { landing: DropLanding; root: HTMLElement; service: ServerDropService }) {
  const chip = useRef<HTMLDivElement>(null)
  const activeEffect = useRef(false)
  const tabOf = () => root.querySelector(`[data-tab-id="${CSS.escape(landing.tabId)}"]`)?.closest<HTMLElement>('.dv-tab') ?? undefined
  useLayoutEffect(() => {
    const element = chip.current, tab = tabOf()
    if (!element || !tab || reducedMotion(root.ownerDocument)) { if (element) element.hidden = true; return }
    const to = tab.getBoundingClientRect(), from = landing.from
    const dx = to.left + to.width / 2 - (from.left + from.width / 2), dy = to.top + to.height / 2 - (from.top + from.height / 2)
    // A slight arc: it rises faster than it moves across, shrinking as it goes, and fades as it reaches the tab.
    const flight = element.animate([
      { transform: 'translate(0, 0) scale(1)', opacity: 1, easing: 'cubic-bezier(0.3, 0, 0.6, 1)' },
      { transform: `translate(${dx * 0.5}px, ${dy * 0.78}px) scale(0.45)`, opacity: 1, offset: 0.55, easing: 'cubic-bezier(0.3, 0, 0.2, 1)' },
      { transform: `translate(${dx}px, ${dy}px) scale(0.1)`, opacity: 0 }
    ], { duration: 460, fill: 'forwards' })
    return () => flight.cancel()
    // The flight runs once per drop.
  }, [landing.seq])
  useEffect(() => {
    if (!landing.arrived) return
    const tab = tabOf()
    if (!tab || reducedMotion(root.ownerDocument)) { service.finishLanding(landing.seq); return }
    activeEffect.current = true
    tab.dataset.serverLanding = ''
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      clearTimeout(safetyTimer)
      service.finishLanding(landing.seq)
    }
    // Bounded fallback if the tab is detached/closed mid-wash so animationend never fires.
    const safetyTimer = setTimeout(finish, 2000)
    // The swap's last animation (the wash) ends the landing.
    const ended = (event: AnimationEvent) => { if (event.animationName === 'server-drop-wash') finish() }
    tab.addEventListener('animationend', ended)
    return () => {
      activeEffect.current = false
      clearTimeout(safetyTimer)
      tab.removeEventListener('animationend', ended)
      delete tab.dataset.serverLanding
      // Defer cleanup fallback by a microtask so React StrictMode's synchronous unmount+remount restores activeEffect.current.
      queueMicrotask(() => { if (!activeEffect.current && !finished) service.finishLanding(landing.seq) })
    }
  }, [landing.seq, landing.arrived])
  const { left, top, width, height } = landing.from
  return <div ref={chip} className="server-drop-chip" aria-hidden="true" style={{ left: left + width / 2, top: top + height / 2 }}><Icon name="server" />{landing.label}</div>
}

/** The editor area's drop layer. */
export default function ServerDropLayer({ root, windowId }: { root: HTMLElement | null; windowId?: string }) {
  const { serverDrop, documents, editorGroups } = useWorkbench()
  const { drag, hover, landing } = useServiceSnapshot(serverDrop)
  const ownWindowId = windowId ?? 'main'
  const ownHover = hover && (hover.windowId ? hover.windowId === ownWindowId : (!hover.ownerDocument || hover.ownerDocument === root?.ownerDocument)) ? hover : undefined
  const ownsLanding = !!(landing && (!landing.windowId || landing.windowId === ownWindowId) && root?.querySelector(`[data-tab-id="${CSS.escape(landing.tabId)}"]`))
  useTabMarks(root, !!drag, drag ? ownHover : undefined)
  useEffect(() => {
    if (!landing?.arrived) return
    if (landing.windowId === ownWindowId && !ownsLanding) serverDrop.finishLanding(landing.seq)
    else if (!windowId && landing.windowId && landing.windowId !== 'main' && editorGroups?.windowOf && editorGroups.windowOf(landing.tabId) !== landing.windowId) serverDrop.finishLanding(landing.seq)
    else if (!landing.windowId && root?.ownerDocument === document && !documents.get(landing.tabId)) serverDrop.finishLanding(landing.seq)
  }, [landing?.seq, landing?.arrived, landing?.tabId, landing?.windowId, windowId, ownWindowId, ownsLanding, root, documents, editorGroups, serverDrop])
  if (!root || !root.ownerDocument.body) return null
  const show = drag && ownHover && !ownHover.insert ? ownHover : undefined
  const isMultiInsert = !!(ownHover?.insert && ownHover.tabId && documents.get(ownHover.tabId)?.multiMode)
  const viewportWidth = root.ownerDocument.documentElement.clientWidth
  const cardLeft = show && show.place === 'strip' && viewportWidth > 0
    ? Math.max(4, Math.min(show.rect.left, Math.max(4, viewportWidth - 348)))
    : Math.max(4, show ? show.rect.left : 4)
  return createPortal(<>
    {show && show.place !== 'editor' && <div className="server-drop-anchor" style={{ left: cardLeft, top: show.rect.top + show.rect.height + 6 }}><DropCard hover={show} drag={drag!} mode="card" /></div>}
    {show && show.place === 'editor' && <div className="server-drop-overlay" data-refused={!show.verdict.accept || undefined} data-cross-dialect={show.dialect || undefined} style={{ left: show.rect.left, top: show.rect.top, width: show.rect.width, height: show.rect.height }}>
      <DropCard hover={show} drag={drag!} mode="plate" />
    </div>}
    {drag && ownHover?.insert && <div className="server-drop-anchor server-drop-insert" style={{ left: ownHover.rect.left + ownHover.rect.width / 2, top: ownHover.rect.top + ownHover.rect.height - 48 }}>
      <div className="server-drop-card" role="status" aria-label="Server drop">{isMultiInsert ? 'Insert the name at the caret · release the key to add this target instead' : 'Insert the name at the caret · release the key to move the query instead'}</div>
    </div>}
    {landing && ownsLanding && <Landing key={landing.seq} landing={landing} root={root} service={serverDrop} />}
  </>, root.ownerDocument.body)
}
