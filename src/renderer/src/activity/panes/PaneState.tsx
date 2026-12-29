// A pane's own state around its grid (docs/activity-monitor.md, Panes): loading until its first sample, its probe's
// failure (the last rows stay where they are, dimmed, with the reason in the status line, as each probe fails alone), or
// its table refused or unavailable.
// The document-level banners (permission, backend lost, server not covered) stay ActivityMonitor's.
import { useRef, type ReactNode } from 'react'
import Icon from '../../Icon'
import { useFocusLost } from '../../kit/focus-lost'
import InlineError from '../../kit/InlineError'
import ScrollStrip from '../../kit/ScrollStrip'
import Skeleton from '../../kit/Skeleton'
import type { LiveHandle, LiveProbeSnapshot, LiveSnapshot, LiveTable } from '../../live/LiveService'

export interface PaneProblem {
  /** failing: the last sample failed and the probe retries by itself; refused: this table cannot be read here. */
  readonly kind: 'failing' | 'refused'
  readonly code?: string
  readonly message: string
}

/** What stops a pane's table, from its probe's state: an error that names other tables only leaves this one alone. */
export function paneProblem(probe: LiveProbeSnapshot | undefined, table: number): PaneProblem | undefined {
  if (!probe) return undefined
  if (probe.state === 'unavailable') return { kind: 'refused', code: probe.reason, message: probe.note ?? 'This pane is not available on this server.' }
  const error = probe.error
  if (!error || (error.tables && !error.tables.includes(table))) return undefined
  if (error.terminal || error.code === 'PERMISSION_DENIED' || error.code === 'NOT_SUPPORTED') return { kind: 'refused', code: error.code, message: error.message }
  return probe.state === 'failing' || probe.state === 'stale' ? { kind: 'failing', code: error.code, message: error.message } : undefined
}

/**
 * Why a pane has no rows yet when nothing failed: loading while samples can still come, paused while its probe is paused
 * (the monitor's Pause, or Retry while paused), stopped once the view ended or was lost (the document's banner says why).
 */
export type PaneWaiting = 'loading' | 'paused' | 'stopped'
export function paneWaiting(snapshot: LiveSnapshot, probe: string): PaneWaiting {
  if (snapshot.status === 'ended' || snapshot.status === 'lost') return 'stopped'
  return snapshot.status === 'paused' || snapshot.probes[probe]?.state === 'paused' ? 'paused' : 'loading'
}
/** The status line's words then. The pane's body says the rest (a skeleton, or paneWaitingNote), so neither repeats the other. */
export const paneWaitingStatus: Readonly<Record<PaneWaiting, string>> = { loading: 'Waiting for the first sample…', paused: 'Paused', stopped: 'Stopped' }
const paneWaitingNote: Readonly<Record<Exclude<PaneWaiting, 'loading'>, string>> = {
  paused: 'Paused: rows arrive when sampling resumes.',
  stopped: 'No rows: the monitor stopped sampling.'
}

/** A pane's table while its rows can be read. A view that stopped still names its last table, whose rows went with it, so a
 *  pane neither counts nor offers them. */
export function paneTable(handle: Pick<LiveHandle, 'table'>, snapshot: LiveSnapshot, probe: LiveTable['probe'], index: number): LiveTable | undefined {
  return paneWaiting(snapshot, probe) === 'stopped' && snapshot.ended?.ended !== 'sourceEnded' ? undefined : handle.table(probe, index)
}

/** A pane's toolbar: one row at any width. What does not fit scrolls behind arrows, and the choice that shapes the rows
 *  (`chosen`, a selector) stays in view; `end` never scrolls away. */
export function PaneTools({ label, chosen = '[aria-checked="true"], [aria-pressed="true"]', end, children }: { readonly label: string; readonly chosen?: string; readonly end?: ReactNode; readonly children?: ReactNode }) {
  return <ScrollStrip className="activity-pane-strip" label={label} chosen={chosen} end={end}>{children}</ScrollStrip>
}

/** The pane's grid. When it goes by itself (the monitor stopped, a table was refused) with the focus in it, `onFocusLost` places that. */
function PaneRows({ onFocusLost, children }: { readonly onFocusLost: () => void; readonly children: ReactNode }) {
  return <div ref={useFocusLost<HTMLDivElement>(onFocusLost)} className="activity-pane-live">{children}</div>
}

/** `empty`: what the pane says over its grid's header when the table is there but has no rows (no blocking, nothing running). */
export default function PaneState({ problem, hasRows, waiting, empty, emptyAction, children }: {
  readonly problem: PaneProblem | undefined; readonly hasRows: boolean; readonly waiting: PaneWaiting
  readonly empty?: string; readonly emptyAction?: { readonly label: string; readonly run: () => void }; readonly children: ReactNode
}) {
  const pane = useRef<HTMLDivElement>(null)
  // To the pane's tab, which is always in view and reaches the other panes.
  const toTab = () => {
    const tab = pane.current?.closest('[role="tabpanel"]')?.getAttribute('aria-labelledby')
    if (tab) pane.current!.ownerDocument.getElementById(tab)?.focus()
  }
  if (problem?.kind === 'refused' && !hasRows) return <div ref={pane} className="activity-pane-grid"><InlineError className="activity-pane-notice" role="status" code={problem.code} message={problem.message} copy={false} /></div>
  return <div ref={pane} className="activity-pane-grid" data-stale={problem && hasRows ? '' : undefined}>
    {problem && !hasRows && <InlineError className="activity-pane-notice" role="status" code={problem.code} message={problem.message} copy={false} />}
    {/* The grid is mounted and laid out from the start, so its first sample lands in a grid that is already sized; until
        then the placeholder rows cover it. A stopped view's rows are gone, so its grid goes too: under the note it would
        still be focusable, count them and offer its menu. */}
    <div className="activity-pane-rows">
      {(hasRows || waiting !== 'stopped') && <PaneRows onFocusLost={toTab}>{children}</PaneRows>}
      {!hasRows && !problem && (waiting === 'loading'
        ? <div className="activity-pane-loading"><Skeleton rows={6} label="Waiting for the first sample" /></div>
        : <p className="activity-pane-loading activity-note">{paneWaitingNote[waiting]}</p>)}
      {hasRows && !problem && empty && (emptyAction
        ? <div className="activity-pane-empty"><p className="activity-note">{empty}</p><button type="button" className="ui-button" data-control-variant="secondary" onClick={emptyAction.run}>{emptyAction.label}</button></div>
        : <p className="activity-pane-empty activity-note">{empty}</p>)}
    </div>
  </div>
}

/** A pane's status line. With rows on screen, why they are old goes first here, so a failed sample moves no row. */
export function PaneStatus({ problem, hasRows, labelledBy, children }: { readonly problem: PaneProblem | undefined; readonly hasRows: boolean; readonly labelledBy?: string; readonly children: string }) {
  const why = problem && hasRows ? `Rows from the last good sample: ${problem.message}` : undefined
  return <p className="activity-pane-status" aria-labelledby={labelledBy} title={why}>
    {/* The live region is the reason alone: the counts change with every sample. */}
    <span role="status">{why && <span className="activity-pane-problem"><Icon name="warning" />{why}</span>}</span>
    {why ? ` · ${children}` : children}
  </p>
}
