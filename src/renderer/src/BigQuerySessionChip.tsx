import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import type { BigQuerySessionInfo } from '../../shared/contracts'
import { useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import { modalOpen } from './core/modal'
import { watchCovered, watchModals, windows } from './core/windows'
import { documentProvider, runsFresh, type BigQueryMode, type QueryTab } from './documents'
import Icon from './Icon'
import Segmented from './kit/Segmented'
import type { CommandArgs } from './core/types'
import { isLiveConnection } from './services/connection-availability'
import { liveBigQuerySession } from './services/queries'

/**
 * What a BigQuery tab's session sets in place of its connection (docs/bigquery.md, Session defaults): a default project other
 * than the billing project (`project`; `unread` when SET to a value Varia could not read back) and a default dataset, which wins
 * over the Dataset box. `dataset` is the effective default dataset: the session's, else none while the session holds another
 * project (Varia then sends no default dataset), else the Dataset box's.
 */
export interface DatasetOverride { readonly project?: string; readonly unread?: true; readonly dataset?: string; readonly text: string; readonly title: string }
export function datasetOverride(info: BigQuerySessionInfo | undefined, billing: string | undefined, tabDataset: string): DatasetOverride | undefined {
  if (!info) return undefined
  const unread = info.defaultProjectSet && !info.defaultProject
  const project = info.defaultProjectSet && info.defaultProject && info.defaultProject !== billing ? info.defaultProject : undefined
  if (!project && !unread && !info.defaultDataset) return undefined
  const dataset = info.defaultDataset ?? (project || unread ? undefined : tabDataset || undefined)
  const where = project ?? (unread ? 'a session project' : billing)
  const text = project || unread ? `${project ?? 'session project'}.${dataset ?? '<no default dataset>'}` : dataset!
  const title = [
    project ? `This tab's BigQuery session resolves unqualified names in ${project} (SET @@dataset_project_id).` : unread ? 'This tab\'s BigQuery session sets @@dataset_project_id to a project Varia could not read back.' : '',
    info.defaultDataset ? `Its default dataset is ${info.defaultDataset} (SET @@dataset_id), which wins over the Dataset box.` : `It sends no default dataset, so name tables with their dataset or SET @@dataset_id.`,
    billing ? `Jobs still bill to ${billing}.` : '',
    `Reset sets both back to NULL, so ${where === billing ? 'the Dataset box' : `the Dataset box and ${billing ?? 'the connection\'s project'}`} apply again.`
  ].filter(Boolean).join('\n')
  return { ...project ? { project } : {}, ...unread ? { unread: true as const } : {}, ...dataset ? { dataset } : {}, text, title }
}

/** The Session chip's words: Fresh each run, or Session with how many things its session holds that a fresh run would not. */
export function sessionChipModel(info: BigQuerySessionInfo | undefined, fresh: boolean, billing: string | undefined): { readonly label: string; readonly count: number; readonly changed: boolean; readonly title: string } {
  if (fresh) return { label: 'Fresh each run', count: 0, changed: false, title: 'Fresh each run: every Execute starts clean, with no session kept between runs. Click for the mode switch.' }
  const override = datasetOverride(info, billing, '')
  const count = (override?.project || override?.unread ? 1 : 0) + (info?.defaultDataset ? 1 : 0) + (info?.tempTableCount ?? 0) + (info && info.transaction !== 'none' ? 1 : 0)
  return { label: 'Session', count, changed: count > 0,
    title: count ? `This tab's BigQuery session holds ${count === 1 ? '1 thing' : `${count} things`} a fresh run would not. Click for details and the mode switch.`
      : info ? 'This tab runs in a BigQuery session: temp tables, SET and transactions carry over between Executes. Click for the mode switch.'
        : 'This tab runs in a BigQuery session, opened by its next Execute. Click for the mode switch.' }
}

/** The command arguments for this bar's own tab, as QueryBar passes them: a bar in another group or a popout is checked
 *  against its tab, not the active one. */
export const sessionCommandArgs = (tabId: string, live: boolean, running: boolean): CommandArgs =>
  ({ tabId, state: { activeDocumentIsQuery: true, activeDocumentProvider: 'bigquery', activeDocumentConnected: live, activeDocumentIsMultiServer: false, queryRunning: running } })

const keepFocus = (event: PointerEvent<HTMLElement>) => { if (event.button === 0) event.preventDefault() }
declare const CloseWatcher: (new () => EventTarget & { destroy(): void }) | undefined

/** The tab, its session as last reported on its live connection, its billing project and its mode. */
function useTabSession(tabId: string | undefined) {
  const { documents, queries, connections, settings } = useWorkbench()
  const { documents: tabs, busy } = useServiceSnapshot(documents)
  const states = useServiceSnapshot(queries), live = useServiceSnapshot(connections), values = useServiceSnapshot(settings).values
  const tab = tabs.find(value => value.id === tabId) as QueryTab | undefined
  const connection = tab?.connectionId ? live.find(value => value.id === tab.connectionId) : undefined
  const bigQuery = !!tab && !tab.kind && !tab.multiMode && documentProvider(tab) === 'bigquery'
  const fresh = bigQuery && runsFresh(tab, values['queryExecution.bigQuery.queryMode'])
  // A Fresh each run tab's jobs carry no session, so no session's defaults apply to it.
  const info = bigQuery && !fresh ? liveBigQuerySession(tabId ? states[tabId] : undefined, connection) : undefined
  const billing = connection?.options?.provider === 'bigquery' ? connection.options.project : undefined
  const running = !!tabId && !!states[tabId]?.running
  const resetting = !!tabId && !!states[tabId]?.resettingBigQuery
  const args = tabId ? sessionCommandArgs(tabId, isLiveConnection(connection), running) : undefined
  return { tab, bigQuery, connection, info, billing, fresh, running, resetting, busy, args }
}

/** The tab's Dataset box override, while its session sets a default project or dataset. */
export function useDatasetOverride(tabId: string | undefined): DatasetOverride | undefined {
  const { tab, bigQuery, info, billing } = useTabSession(tabId)
  return bigQuery && tab ? datasetOverride(info, billing, tab.database) : undefined
}

/** The Dataset box while the session overrides it (option A): the effective default, and Reset, which sets the session's
 *  default project and dataset back to NULL so the box applies again. */
export function DatasetOverridePill({ tabId }: { tabId: string | undefined }) {
  const { commands } = useWorkbench()
  const { tab, bigQuery, info, billing, running, resetting, args } = useTabSession(tabId)
  const override = bigQuery && tab ? datasetOverride(info, billing, tab.database) : undefined
  if (!override) return null
  return <>
    <span className="query-session-override" role="note" aria-label={`Session default: ${override.text}`} title={override.title}>
      <Icon name="history" />
      {(override.project || override.unread) && <><bdi className="query-session-override-project">{override.project ?? 'session project'}</bdi><span aria-hidden="true">.</span></>}
      <bdi className="query-session-override-dataset">{override.dataset ?? '<no default dataset>'}</bdi>
    </span>
    <button type="button" className="ui-button query-session-reset" aria-label={`Reset session default project and dataset (${override.text})`} disabled={running} aria-busy={resetting || undefined}
      title={running ? 'Wait for the query to finish, then reset.' : `Reset to ${billing ?? 'the connection\'s project'}: runs SET @@dataset_project_id = NULL and SET @@dataset_id = NULL in this tab's session.`}
      onPointerDown={keepFocus} onClick={event => {
        // A Reset that works unmounts this button: the keyboard goes on from the Dataset box that comes back.
        const bar = event.currentTarget.closest<HTMLElement>('[role="toolbar"]'), keyboard = event.detail === 0
        void commands.execute('query.resetBigQuerySessionDefaults', args, 'toolbar').then(() => {
          if (keyboard && bar && !bar.contains(bar.ownerDocument.activeElement)) bar.querySelector<HTMLSelectElement>('select[aria-label="Query dataset"]')?.focus({ preventScroll: true })
        })
      }}>
      <Icon name="discard" />
    </button>
  </>
}

/** The popover's tab stops: the mode switch has one, on the chosen mode, and the list of temp tables is one while it scrolls. */
const tabStops = ':is(button, [tabindex="0"]):not(:disabled, [tabindex="-1"])'

/**
 * The Session chip beside the estimate (option B): Fresh each run, or Session with a count of what the session holds. Its
 * popover lists the session's default project and dataset, temp tables and transaction, with the per-tab mode switch.
 */
export default function BigQuerySessionChip({ tabId }: { tabId: string | undefined }) {
  const { commands, targets, menus } = useWorkbench()
  const { tab, bigQuery, info, billing, fresh, running, busy, args } = useTabSession(tabId)
  const popoverId = useId()
  const trigger = useRef<HTMLButtonElement>(null), popover = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false), [coords, setCoords] = useState<{ top: number; left: number; maxHeight: number; scrolls: boolean } | undefined>()
  const tempList = useRef<HTMLDivElement>(null), placeAgain = useRef<() => void>(undefined)
  const keyboard = useRef(false)
  /** The focus also goes back to the chip when it is in the popover, which goes with it: a key opened that one, a click closes it. */
  const closeFrom = (byKey: boolean) => close(byKey || !!popover.current?.contains(popover.current.ownerDocument.activeElement))
  const close = (returnFocus = false) => {
    setOpen(false); setCoords(undefined)
    if (returnFocus) trigger.current?.focus({ preventScroll: true })
  }
  useEffect(() => { if (!bigQuery && open) close() }, [bigQuery, open])
  useLayoutEffect(() => {
    if (!open) return
    const button = trigger.current, panel = popover.current
    if (!button || !panel) return
    const own = button.ownerDocument, view = own.defaultView ?? window
    const place = () => {
      const box = button.getBoundingClientRect(), inset = 8, gap = 4
      // The height it would have with its list of temp tables in full, however much of it is cut off now.
      const cut = (element: HTMLElement | null) => element ? element.scrollHeight - element.clientHeight : 0
      const width = panel.offsetWidth || 320, height = (panel.offsetHeight || 240) + cut(tempList.current) + cut(panel)
      const left = Math.max(inset, Math.min(box.left, view.innerWidth - width - inset))
      const below = view.innerHeight - box.bottom - gap - inset, above = box.top - gap - inset
      const up = height > below && above > below, maxHeight = Math.max(0, up ? above : below)
      const top = up ? Math.max(inset, box.top - gap - height) : box.bottom + gap, scrolls = height > maxHeight
      setCoords(current => current && current.top === top && current.left === left && current.maxHeight === maxHeight && current.scrolls === scrolls ? current : { top, left, maxHeight, scrolls })
    }
    place()
    placeAgain.current = place
    const onOutside = (event: globalThis.PointerEvent) => { const path = event.composedPath(); if (!path.includes(button) && !path.includes(panel)) close(false) }
    const ViewCloseWatcher = (view as unknown as { CloseWatcher?: typeof CloseWatcher }).CloseWatcher
    const watcher = typeof ViewCloseWatcher === 'function' ? new ViewCloseWatcher() : undefined
    const onCloseRequest = () => close(keyboard.current || panel.contains(own.activeElement))
    const onBlur = () => close(false)
    own.addEventListener('pointerdown', onOutside, true)
    watcher?.addEventListener('close', onCloseRequest)
    view.addEventListener('resize', place)
    own.addEventListener('scroll', place, true)
    view.addEventListener('blur', onBlur)
    const modals = watchModals(own, () => close(false))
    const mainModals = own !== document ? watchModals(document, () => close(false)) : undefined
    const adoption = windows.onDidAdopt(() => close(false))
    const covered = watchCovered(button, () => close(false))
    const stopMenus = menus?.controller?.subscribe?.(() => { if (menus.ownsKeyboard()) close(false) })
    return () => {
      placeAgain.current = undefined
      own.removeEventListener('pointerdown', onOutside, true)
      watcher?.destroy()
      view.removeEventListener('resize', place)
      own.removeEventListener('scroll', place, true)
      view.removeEventListener('blur', onBlur)
      modals.dispose(); mainModals?.dispose(); adoption.dispose(); covered.dispose(); stopMenus?.()
    }
  }, [menus, open])
  // A run that ends while it is open can change the list.
  useLayoutEffect(() => { placeAgain.current?.() }, [info])
  const placed = !!coords
  useLayoutEffect(() => {
    if (open && placed && keyboard.current) popover.current?.querySelector<HTMLButtonElement>('button:not(:disabled):not([tabindex="-1"])')?.focus()
  }, [open, placed])
  if (!bigQuery || !tab) return null
  const chip = sessionChipModel(info, fresh, billing)
  const override = datasetOverride(info, billing, tab.database)
  const setMode = (mode: BigQueryMode, keyboardUsed: boolean) => {
    if (mode === (fresh ? 'fresh' : 'session')) return
    closeFrom(keyboardUsed)
    void targets.setBigQueryMode(tab.id, mode)
  }
  const popoverKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return }
    if (event.key !== 'Tab') return
    // Tab cycles inside the popover; it is a small dialog, not a menu.
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(tabStops)]
    if (!items.length) return
    const at = items.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLElement)
    const next = event.shiftKey ? (at <= 0 ? items.length - 1 : at - 1) : (at + 1) % items.length
    event.preventDefault(); event.stopPropagation()
    // In a very short window the whole popover scrolls, and the focus brings its control into view.
    items[next]?.focus()
  }
  const temps = info?.tempTables ?? [], more = (info?.tempTableCount ?? 0) - temps.length
  const host = open ? trigger.current?.ownerDocument.body : undefined
  return <>
    <button ref={trigger} type="button" className="ui-button bigquery-session-chip" data-changed={chip.changed ? '' : undefined} data-fresh={fresh ? '' : undefined}
      aria-label={chip.count ? `${chip.label}: ${chip.count} kept` : chip.label} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? popoverId : undefined}
      title={chip.title} onPointerDown={keepFocus}
      onKeyDown={event => { if (event.key === 'ArrowDown' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !open) { event.preventDefault(); keyboard.current = true; setOpen(true) } }}
      onClick={event => {
        if (open) { close(event.detail === 0); return }
        if (modalOpen() || menus?.ownsKeyboard?.()) return
        keyboard.current = event.detail === 0
        setOpen(true)
      }}>
      {/* The count stands in the icon's place, so a session that begins or ends moves nothing after it in the bar. */}
      {chip.count > 0 ? <span className="bigquery-session-chip-count" aria-hidden="true">{chip.count}</span> : <Icon name={fresh ? 'refresh' : 'history'} />}
      <span className="bigquery-session-chip-label">{chip.label}</span>
    </button>
    {open && host && createPortal(
      <div ref={popover} id={popoverId} className="bigquery-session-popover" role="dialog" aria-label={fresh ? 'Fresh each run' : 'Tab session'}
        style={coords ? { top: `${coords.top}px`, left: `${coords.left}px`, maxHeight: `${coords.maxHeight}px` } : { visibility: 'hidden' }} onPointerDown={keepFocus} onKeyDown={popoverKeyDown}>
        <div className="bigquery-session-head"><strong>{fresh ? 'Fresh each run' : 'Tab session'}</strong>
          <span>{fresh ? 'No session kept' : info ? 'Kept between Executes' : 'Opens at the next Execute'}</span></div>
        {fresh ? <div className="bigquery-session-row">
          <Icon name="info" /><div><div className="bigquery-session-key">Every Execute starts clean</div>
            <div className="bigquery-session-value">SET, temp tables, variables and transactions last for one run, as in the BigQuery console.</div></div>
        </div> : <>
          <div className="bigquery-session-row" data-changed={override?.project || override?.unread ? '' : undefined}>
            <Icon name="project" /><div><div className="bigquery-session-key">Default project</div>
              <div className="bigquery-session-value">{override?.project ? <><bdi className="mono">{override.project}</bdi> (SET @@dataset_project_id) · jobs bill to <bdi className="mono">{billing}</bdi></>
                : override?.unread ? 'Set by SET @@dataset_project_id; Varia could not read it back'
                  : <><bdi className="mono">{billing ?? 'The connection\'s project'}</bdi> (the connection&apos;s)</>}</div></div>
          </div>
          <div className="bigquery-session-row" data-changed={info?.defaultDataset ? '' : undefined}>
            <Icon name="database" /><div><div className="bigquery-session-key">Default dataset</div>
              <div className="bigquery-session-value">{info?.defaultDataset ? <><bdi className="mono">{info.defaultDataset}</bdi> (SET @@dataset_id, wins over the Dataset box)</>
                : override?.project || override?.unread ? 'None: the Dataset box is not sent while the session holds another project'
                  : <>{tab.database ? <bdi className="mono">{tab.database}</bdi> : 'None'} (Dataset box)</>}</div></div>
          </div>
          <div className="bigquery-session-row bigquery-session-temps" data-changed={temps.length || more > 0 ? '' : undefined} data-scrolls={coords?.scrolls && temps.length ? '' : undefined}>
            <Icon name="table" /><div><div className="bigquery-session-key" id={`${popoverId}-temps`}>Temp tables</div>
              <div ref={tempList} className="bigquery-session-value" role="group" aria-labelledby={`${popoverId}-temps`} tabIndex={coords?.scrolls && temps.length ? 0 : undefined}>{temps.length || more > 0 ? <>{temps.map((name, index) => <span key={name}>{index ? ', ' : ''}<bdi className="mono">{name}</bdi></span>)}{more > 0 ? `${temps.length ? ' and ' : ''}${more} more` : ''} · billed as storage until the session ends</> : 'None'}</div></div>
          </div>
          <div className="bigquery-session-row" data-changed={info && info.transaction !== 'none' ? '' : undefined}>
            <Icon name="lock" /><div><div className="bigquery-session-key">Transaction</div>
              <div className="bigquery-session-value">{info?.transaction === 'open' ? 'Open: COMMIT or ROLLBACK it, or closing asks' : info?.transaction === 'unknown' ? 'May be open (a statement inside it failed)' : 'None open'}</div></div>
          </div>
        </>}
        <div className="bigquery-session-mode">
          <div className="bigquery-session-mode-row">
            <span className="bigquery-session-key" id={`${popoverId}-mode`}>Mode for this tab</span>
            <Segmented id={`${popoverId}-modes`} labelledBy={`${popoverId}-mode`} manual value={fresh ? 'fresh' : 'session'} disabled={busy} onChange={(mode, byKey) => setMode(mode as BigQueryMode, byKey)}
              segments={[{ value: 'session', label: 'Session' }, { value: 'fresh', label: 'Fresh each run' }]} />
          </div>
          <p>{fresh ? 'Session keeps temp tables, SET and transactions between Executes. New tabs follow Options › BigQuery › Sessions.' : 'Fresh each run ends this session now, asking first about a running query or an open transaction.'}</p>
        </div>
        <div className="bigquery-session-foot">
          {/* Offered whenever a session is open: a procedure or a stopped run may have set the defaults unseen. */}
          {!fresh && info && <button type="button" className="ui-button" disabled={running}
            onClick={event => { closeFrom(event.detail === 0); void commands.execute('query.resetBigQuerySessionDefaults', args, 'toolbar') }}>Reset Project and Dataset</button>}
          <button type="button" className="ui-button" onClick={event => closeFrom(event.detail === 0)}>Close</button>
        </div>
      </div>,
      host
    )}
  </>
}
