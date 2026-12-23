import SsisExecutionLink from './SsisExecutionLink'
// Job Activity Monitor (AG-3, docs/sql-server-agent.md): the header (where, the live pill and Refresh), Agent's banner while it
// cannot run jobs, slim 52px clickable KPI tiles, the single grouped toolbar (FilterBox, Clear filters, selection count, Start, Stop,
// Enable / Disable ▾, More actions ▾, and right-pinned Last run), the live grid of jobs, the split Last Run drawer with inline
// step message preview, and bulk forms / result lines. JobActivityService keeps every state; this only draws it.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { agentLimits } from '../../../shared/agent/catalog'
import { isHistoryMessageCut, parseHistoryRunDate } from '../../../shared/agent/history'
import {
  agentBanner, agentBulkCommands, agentBulkTitles, agentJobFilterColumns, agentJobFilterLimits, agentJobTiles, agentJobsProbe, agentServiceProbe,
  agentStatusOverride, jobActivityTitle, tileValue, type AgentJobColumnFilter
} from '../../../shared/agent/jobs'
import type { IconId } from '../../../shared/icons'
import { liveProbes, type LiveTone } from '../../../shared/live/catalog'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { gridTarget } from '../grid/anchor'
import Icon from '../Icon'
import DocumentFrame from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import InlineError from '../kit/InlineError'
import { LivePill, StaleBadge } from '../kit/LivePill'
import ResizableSplit from '../kit/ResizableSplit'
import Tile, { failureTone, tileName } from '../kit/Tile'
import SearchField from '../kit/SearchField'
import TabLabel from '../kit/TabLabel'
import { LocalGrid } from '../grid/LocalGrid'
import { gridLimits } from '../grid/constants'
import { isHiddenColumn } from '../grid/hidden-columns'
import { select } from '../grid/selection'
import type { GridViewState } from '../results/ResultsService'
import type { LocalTableData } from '../../../shared/results/local-table'
import { sameRun, type JobHistoryStep } from '../../../shared/agent/job-history'
import { lastRunPreview, watchRunPreview, type DrawerPreview } from './AgentRunPreview'
import { LiveGridPane, type LiveFilters } from '../live/LiveGridPane'
import { useMenuTarget } from '../menus/useMenuTarget'
import type { LiveSnapshot, LiveTable } from '../live/LiveService'
import { probePillStatus } from '../live/status'
import { formatCount, plural } from '../results/status'
import { AgentBulkResults } from './AgentBulkResults'
import { activeFilters, listProblems, pillNote, type ExpandedJob, type JobActivityService } from './JobActivityService'
import JobBulkForm from './JobBulkForms'
import { SuspendJobsDialog, SuspendSnapshotChip } from './SuspendSnapshotChip'

declare const CloseWatcher: (new () => EventTarget & { destroy(): void }) | undefined

const listSpec = liveProbes[agentJobsProbe]
const lastRunColumns = listSpec.tables![1]!.columns
const noSteps: readonly JobHistoryStep[] = []
const noSubscribe = () => () => {}
const noLive: LiveSnapshot = { status: 'connecting', probes: {}, connectionId: '' }
const noLiveSnapshot = () => noLive
/** What a screen reader hears for a toned row. */
const toneWords: Partial<Record<LiveTone, string>> = { error: 'last run failed', running: 'running', warning: 'between retries', muted: 'disabled' }
const toneLabel = (tone: LiveTone): string | undefined => toneWords[tone]

interface JamMenuItem {
  readonly id: string
  readonly label: string
  readonly icon?: IconId
  readonly disabled?: boolean
  readonly title?: string
  readonly separatorBefore?: boolean
  readonly onSelect: () => void
}

function JamToolbarMenu({ label, disabled, title, items }: {
  readonly label: string
  readonly disabled?: boolean
  readonly title?: string
  readonly items: readonly JamMenuItem[]
}) {
  const menuId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState<{ readonly top: number; readonly left: number }>()
  const openedByKeyboard = useRef(false)
  const focusTarget = useRef<'first' | 'last'>(undefined)

  const placed = !!coords
  const focusMenuItem = (target: 'first' | 'last') => {
    const popover = menu.current
    if (!popover) return
    const choices = [...popover.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    const chosen = target === 'last' ? choices.at(-1) : choices[0]
    chosen?.focus({ preventScroll: true })
  }

  const close = (returnFocus: boolean) => {
    setOpen(false)
    setCoords(undefined)
    if (returnFocus) trigger.current?.focus({ preventScroll: true })
    openedByKeyboard.current = false
  }
  const openMenu = (keyboard: 'first' | 'last' | false) => {
    if (disabled) return
    openedByKeyboard.current = keyboard !== false
    if (open && placed && keyboard && menu.current) {
      focusTarget.current = undefined
      focusMenuItem(keyboard)
      return
    }
    focusTarget.current = keyboard || undefined
    setOpen(true)
  }

  useEffect(() => {
    if (disabled && open) { setOpen(false); setCoords(undefined) }
  }, [disabled, open])

  useLayoutEffect(() => {
    if (!open || !placed) return
    const target = focusTarget.current
    if (!target || !menu.current) return
    focusTarget.current = undefined
    focusMenuItem(target)
  }, [open, placed])

  useLayoutEffect(() => {
    if (!open) return
    const button = trigger.current, popover = menu.current
    if (!button || !popover) return
    const place = () => {
      const own = button.ownerDocument, view = own.defaultView ?? window, box = button.getBoundingClientRect()
      const inset = 8, gap = 4
      const width = popover.offsetWidth || 200, height = popover.offsetHeight || 120
      const left = Math.max(inset, Math.min(box.left, view.innerWidth - width - inset))
      const below = view.innerHeight - box.bottom - gap - inset, above = box.top - gap - inset
      const up = height > below && above > below
      const top = up ? Math.max(inset, box.top - gap - height) : box.bottom + gap
      setCoords(current => current && current.top === top && current.left === left ? current : { top, left })
    }
    place()
    const own = button.ownerDocument, view = own.defaultView ?? window
    const onOutside = (event: globalThis.PointerEvent) => {
      const path = event.composedPath()
      if (!path.includes(button) && !path.includes(popover)) close(false)
    }
    const onCloseRequest = () => close(openedByKeyboard.current || popover.contains(own.activeElement))
    const onBlur = () => close(false)
    own.addEventListener('pointerdown', onOutside, true)
    const watcher = typeof CloseWatcher === 'function' ? new CloseWatcher() : undefined
    watcher?.addEventListener('close', onCloseRequest)
    view.addEventListener('resize', place)
    own.addEventListener('scroll', place, true)
    view.addEventListener('blur', onBlur)
    return () => {
      own.removeEventListener('pointerdown', onOutside, true)
      watcher?.destroy()
      view.removeEventListener('resize', place)
      own.removeEventListener('scroll', place, true)
      view.removeEventListener('blur', onBlur)
    }
  }, [open])

  const triggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key === 'ArrowDown') { event.preventDefault(); openMenu('first') }
    else if (event.key === 'ArrowUp') { event.preventDefault(); openMenu('last') }
    else if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); close(true) }
  }

  const menuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return }
    if (event.key === 'Tab') { event.stopPropagation(); close(true); return }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const choices = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    if (!choices.length) return
    const at = choices.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
      : event.key === 'ArrowDown' ? (at + 1) % choices.length : (at <= 0 ? choices.length - 1 : at - 1)
    event.preventDefault()
    event.stopPropagation()
    choices[next]?.focus({ preventScroll: true })
  }

  const host = open ? trigger.current?.ownerDocument.body : undefined
  return <>
    <button ref={trigger} type="button" className="activity-tool" aria-label={label} aria-haspopup="menu" aria-expanded={open}
      aria-controls={open ? menuId : undefined} disabled={disabled} title={title} onKeyDown={triggerKeyDown}
      onClick={event => {
        if (open) close(event.detail === 0)
        else openMenu(event.detail === 0 ? 'first' : false)
      }}>
      {label}<Icon name="chevron-down" />
    </button>
    {open && host && createPortal(
      <div ref={menu} id={menuId} className="agent-jobs-menu" role="menu" aria-label={label}
        style={coords ? { top: `${coords.top}px`, left: `${coords.left}px` } : { visibility: 'hidden' }}
        onKeyDown={menuKeyDown}>
        {items.map(item => <div key={item.id}>
          {item.separatorBefore && <div className="agent-jobs-menu-sep" role="separator" />}
          <button type="button" role="menuitem" className="agent-jobs-menu-item" disabled={item.disabled} title={item.title}
            onClick={event => { close(event.detail === 0); item.onSelect() }}>
            {item.icon && <Icon name={item.icon} />}<span>{item.label}</span>
          </button>
        </div>)}
      </div>,
      host
    )}
  </>
}

/** Category ▾'s label: the filter named while on ("Category: Report Server", "Category: not 3 categories"). */
export function categoryButtonLabel(filter: AgentJobColumnFilter | undefined): string {
  if (!filter) return 'Category'
  if (filter.nonBlanks && !filter.values?.length) return 'Category: (Non-blanks)'
  const values = filter.values ?? [], one = values.length === 1 && !filter.blanks ? values[0] : `${values.length + (filter.blanks ? 1 : 0)} categories`
  return `Category: ${filter.exclude ? 'not ' : ''}${one}`
}
/** Category ▾: the Category column's value filter. The label says the state (no aria-pressed: activating it opens the funnel, it does not toggle). */
function CategoryButton({ filter, disabled, onOpen }: { readonly filter: AgentJobColumnFilter | undefined; readonly disabled: boolean; readonly onOpen: () => void }) {
  const values = filter?.values ?? []
  const label = categoryButtonLabel(filter)
  return <button type="button" className="activity-tool agent-category-tool" aria-haspopup="dialog" data-filtered={filter ? '' : undefined} disabled={disabled}
    title={filter ? `Filtered by category: ${filter.exclude ? 'not ' : ''}${[...values, ...filter.blanks ? ['(Blanks)'] : [], ...filter.nonBlanks ? ['(Non-blanks)'] : []].join(', ')}` : 'Show only the jobs of some categories'} onClick={onOpen}>
    <Icon name="tag" /><span className="agent-category-tool-label">{label}</span><Icon name="chevron-down" />
  </button>
}

/** The filter box: sent when typing pauses, on Enter, or on leaving it; Escape clears it. */
function FilterBox({ id, value, clearSeq, onCommit, onDraft }: {
  readonly id: string
  readonly value: string
  readonly clearSeq: number
  readonly onCommit: (text: string) => void
  readonly onDraft: (drafting: boolean) => void
}) {
  const [draft, setDraft] = useState(value)
  const commit = useRef(onCommit)
  commit.current = onCommit
  useEffect(() => setDraft(value), [value, clearSeq])
  useEffect(() => onDraft(draft !== value), [draft, value, onDraft])
  // Typing settles before a filter goes out, so each keystroke is not a live.update of its own.
  useEffect(() => {
    if (draft === value) return
    const timer = window.setTimeout(() => commit.current(draft), 300)
    return () => window.clearTimeout(timer)
  }, [draft, value])
  const change = (next: string) => {
    setDraft(next)
    if (next === '' && value !== '') onCommit('')
  }
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') { event.preventDefault(); onCommit(draft) }
  }
  return <SearchField id={`agent-jobs-${id}-filter`} className="activity-filter-box" label="Filter jobs" spellCheck={false} placeholder="Filter jobs" value={draft} maxLength={128}
    onChange={change} onKeyDown={keyDown} onBlur={() => { if (draft !== value) onCommit(draft) }} />
}

/** Mount only with a sample. A returning drawer resolves the selected instance in the fresh rows.
 * Subsequent samples swap into this grid by row key, preserving selection and the user's sort. */
function DrawerStepGrid({ label, rows, selected, onSelect }: {
  readonly label: string
  readonly rows: readonly JobHistoryStep[]
  readonly selected?: number
  readonly onSelect: (instance: number) => void
}) {
  const [state] = useState<GridViewState>(() => {
    const row = rows.findIndex(step => step.instance === selected)
    const topRow = Math.max(0, row - 1)
    return {
      topRow, virtualTop: topRow * gridLimits.rowHeight, scrollLeft: 0, sized: false,
      selection: row < 0 ? undefined : select(undefined, { kind: 'cell', row, column: 0 }, { entry: 'local', extend: false, add: false })
    }
  })
  const table = useMemo<LocalTableData>(() => ({
    columns: lastRunColumns.map(column => ({
      name: column.name, kind: column.dataType === 'int' ? 'number' : 'text', role: isHiddenColumn(column) ? 'tone' : undefined
    })),
    rows: rows.map(step => [String(step.instance), String(step.stepId), step.name, step.outcome, step.started, step.duration, step.message, step.tone])
  }), [rows])
  const rowKeys = useMemo(() => rows.map(row => String(row.instance)), [rows])
  return <LocalGrid label={label} table={table} state={state} preset="page" rowKeys={rowKeys}
    toneLabel={tone => tone === 'error' ? 'failed' : tone === 'running' ? 'in progress' : undefined}
    onActiveRow={index => {
      const row = index !== undefined ? rows[index] : undefined
      if (row && row.instance !== selected) onSelect(row.instance)
    }} />
}

function LastRunDrawer({ connectionId, connectionGeneration, expanded, lastRun, problem, waiting, errorCode, service, documentId, onRefresh, onOpenJob, onOpenHistory, onHide }: {
  readonly connectionId?: string
  readonly connectionGeneration?: number
  readonly expanded: ExpandedJob
  readonly lastRun: LiveTable | undefined
  readonly problem?: string
  readonly waiting?: { readonly text: string; readonly failed: boolean }
  readonly errorCode?: string
  readonly service: JobActivityService
  readonly documentId: string
  readonly onRefresh: () => void
  readonly onOpenJob: () => void
  readonly onOpenHistory: () => void
  readonly onHide: () => void
}) {
  const { agentRuns, commands, notifications } = useWorkbench()
  const [latest, setLatest] = useState<DrawerPreview>()
  const [shown, setShown] = useState<DrawerPreview>()
  const [candidate, setCandidate] = useState(expanded.run)
  const [summaryStep, setSummaryStep] = useState<number>()
  const releasePreview = useRef<(() => void) | undefined>(undefined)
  const [retry, setRetry] = useState(0)
  const [fullMessage, setFullMessage] = useState<{ readonly key: string; readonly text: string }>()
  const [copied, setCopied] = useState(false)
  const current = !!expanded.current
  const pinned = expanded.run
  const job = expanded.id
  const unread = !connectionId || !!waiting || !!problem
  // Retain one inspected snapshot, even if another outcome arrives. Keep a moving summary clearly
  // labelled until Agent supplies a usable outcome key.
  useEffect(() => {
    if (current || unread || !lastRun) return
    let cancelled = false
    void lastRunPreview(lastRun, job).then(next => {
      if (cancelled) return
      setLatest(next)
      if (!candidate || sameRun(candidate, next.run)) setShown(previous => previous?.run ? previous : next)
    }, () => { if (!cancelled) setLatest({ steps: [], error: 'The last run could not be read.' }) })
    return () => { cancelled = true }
  }, [current, unread, lastRun, job, candidate])

  const run = shown?.run
  const owner = useServiceSelector(agentRuns, () => {
    if (!connectionId || (!current && waiting)) return undefined
    const identity = run ?? pinned ?? candidate
    return (identity && agentRuns.find(connectionId, identity)) ?? (candidate && agentRuns.find(connectionId, candidate))
  })
  const needsHistory = !owner && (current || (!!pinned && !!latest && !run && !sameRun(pinned, latest.run)))
  useEffect(() => {
    if (!needsHistory || !connectionId) return
    const requested = service.get(documentId)?.expanded?.run ?? candidate
    const history = service.openRunPreview(documentId, job, requested)
    if (!history) { setShown({ steps: [], error: 'Connect to the server to read this run.' }); return }
    setShown(previous => previous?.run && sameRun(previous.run, requested) ? previous : undefined)
    const release = watchRunPreview(history, job, requested, setCandidate, setShown)
    releasePreview.current = release
    return () => { releasePreview.current = undefined; release() }
  }, [needsHistory, documentId, service, job, candidate, connectionId, retry])

  // An explicit selection is an instance id. A sort, step retry or arriving outcome cannot change it.
  const rows = shown?.steps ?? noSteps
  const selectedStep = run ? expanded.step : summaryStep
  const activeRow = selectedStep === undefined
    ? rows.find(row => row.stepId > 0 && (row.tone === 'error' || row.outcome === 'Failed'))
      ?? rows.find(row => row.tone === 'error' || row.outcome === 'Failed') ?? rows[0]
    : rows.find(row => row.instance === selectedStep)
  useLayoutEffect(() => {
    if (run && !sameRun(pinned, run)) service.inspectRun(documentId, expanded, run, expanded.step ?? activeRow?.instance)
  }, [service, documentId, expanded, pinned, run, activeRow?.instance])
  const instance = activeRow?.instance, stepId = activeRow?.stepId, started = activeRow?.started, message = activeRow?.message
  const cacheKey = JSON.stringify([connectionId, connectionGeneration, job, run?.instance, instance, stepId, started, message])
  const cached = cacheKey === fullMessage?.key
  useEffect(() => {
    if (!instance || stepId === undefined || !started || !message || !connectionId || owner || cached || !isHistoryMessageCut(message)) return
    const runDate = parseHistoryRunDate(started)
    if (!runDate) return
    const controller = new AbortController()
    void service.readLastRunMessage(connectionId, job, instance, { stepId, runDate }, controller.signal).then(text => {
      if (!controller.signal.aborted && text?.startsWith(message.slice(0, -1))) setFullMessage({ key: cacheKey, text })
    }, () => {})
    return () => controller.abort()
  }, [instance, stepId, started, message, cacheKey, connectionId, job, service, owner, cached])
  const previewText = activeRow ? (cached ? fullMessage.text : activeRow.message) : ''
  useEffect(() => { setCopied(false) }, [cacheKey, previewText])
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])

  const stepTitle = !activeRow ? 'Step message' : activeRow.stepId === 0 ? (activeRow.name || '(Job outcome)') : `Step ${activeRow.stepId} · ${activeRow.name}`
  const moved = !current && !!pinned && !!latest && !sameRun(pinned, latest.run)
  const label = current ? shown?.running === false ? 'Finished run' : 'Current run' : moved ? 'Inspected run' : 'Last run'
  const error = shown?.error ?? (current ? undefined : problem ?? latest?.error ?? (waiting?.failed ? waiting.text : undefined))
  const finished = current && shown?.running === false
  const notice = [
    moved && 'Showing the inspected run. The latest history has changed.',
    finished && 'The inspected run has finished.',
    !run && rows.length > 0 && 'Latest summary · A complete history row is required to open this run.',
    shown?.truncated && "Only this run's newest steps are shown."
  ].filter(Boolean).join(' ')
  const newer = moved && !!latest?.run && latest.run.job === pinned.job && latest.run.instance > pinned.instance
  useEffect(() => {
    const event = finished ? 'finished' : newer ? 'newer' : undefined
    const inspected = finished ? run : pinned
    if (!event || !inspected) return
    const key = service.claimRunNotice(documentId, inspected, event)
    if (key) notifications.notify({ key, severity: 'info', message: `${expanded.name} · ${finished ? 'The inspected run has finished.' : 'Newer run available.'}` })
  }, [documentId, service, expanded.name, finished, newer, run, pinned, notifications])
  const missingStep = !!run && !!shown && selectedStep !== undefined && !activeRow
  const note = !connectionId ? 'Reconnect to read job activity.'
    : missingStep ? 'The selected step is no longer available. Choose Current run or Last run to inspect another step.'
    : current ? shown?.note ?? (!shown ? 'Reading current activity…' : undefined)
    : waiting?.text ?? (moved && !shown ? 'Reading the inspected run…' : undefined)
  const refresh = () => {
    if (needsHistory) setRetry(n => n + 1)
    else onRefresh()
  }
  const cannotOpen = !connectionId || (!owner && (!run || !!error || !!note))
  const sourceCurrent = () => {
    const source = service.get(documentId)
    return !!source && service.isLive(documentId) && source.connectionId === connectionId && source.connectionGeneration === connectionGeneration
      && source.expanded?.id === job && source.expanded.revision === expanded.revision && (current || !source.lastRunPending)
  }
  const open = (beside: boolean) => {
    const key = owner?.run ?? run
    if (cannotOpen || !connectionId || !key || !sourceCurrent()) return
    try {
      releasePreview.current?.()
      if (beside) agentRuns.openBeside(documentId, connectionId, key, expanded.name,
        () => sourceCurrent() && sameRun(service.get(documentId)?.expanded?.run, key), instance)
      else agentRuns.open(connectionId, key, expanded.name, instance)
    } catch (failure) {
      commands.reportError(failure instanceof Error ? failure.message : 'This run could not be opened.')
      if (needsHistory && shown?.running) setRetry(n => n + 1)
    }
  }

  return <section className="agent-last-run" aria-label={`${label} of ${expanded.name}`}>
    <div className="agent-last-run-head">
      <div className="agent-run-switch" role="group" aria-label="Job run">
        <button type="button" className="activity-tool" aria-pressed={current && shown?.running !== false} onClick={() => service.showRun(documentId, true)}><TabLabel text="Current run" /></button>
        <button type="button" className="activity-tool" aria-pressed={!current && !moved} onClick={() => service.showRun(documentId, false)}><TabLabel text="Last run" /></button>
      </div>
      <strong title={`${expanded.name} · ${label}${run ? ' #' + run.instance : ''}`}>{expanded.name}{run && <span className="agent-mono"> · #{run.instance}</span>}</strong>
      <div className="agent-last-run-actions">
        <button type="button" className="activity-tool" disabled={cannotOpen} onClick={() => void open(false)}>
          <Icon name="go-to-file" />{owner ? 'Focus run' : 'Open in tab'}
        </button>
        {!owner && <button type="button" className="activity-tool" disabled={cannotOpen} onClick={() => void open(true)}>
          <Icon name="split-horizontal" />Open beside
        </button>}
        <button type="button" className="activity-tool" disabled={!connectionId} title={`Open ${expanded.name}`} onClick={onOpenJob}>
          <Icon name="go-to-file" />Open Job
        </button>
        <button type="button" className="activity-tool" disabled={!connectionId} title={`Open Log File Viewer for ${expanded.name}`} onClick={onOpenHistory}>
          <Icon name="history" />Log File Viewer
        </button>
      </div>
      <button type="button" aria-label={current ? 'Hide run details' : 'Hide the last run'} title="Hide run details" onClick={onHide}><Icon name="close" /></button>
    </div>
    <div className="agent-last-run-status">
      <span role="status" title={notice || label}>{notice || label}</span>
      {moved && <button type="button" className="link-button" onClick={() => service.showRun(documentId, false)}>View latest</button>}
      {current && (run || owner || shown?.error) && <button type="button" className="link-button" onClick={() => service.showRun(documentId, true)}>View current run</button>}
    </div>
    {owner ? <p className="agent-last-run-empty" role="status">Run #{owner.run.instance} is open in its own tab.</p>
      : error ? <InlineError role="status" message={error} code={!current ? errorCode : undefined} actions={[{ label: 'Retry', run: refresh }]} />
      : note ? <p className="agent-last-run-empty" role="status">{note}</p>
      : !current && shown && !rows.length ? <p className="agent-last-run-empty">{shown.truncated
        ? 'The newest history rows hold no finished run (the run in progress wrote them all), so the last run is not shown.'
        : 'This job has no finished run in its history.'}</p>
      : <ResizableSplit className="agent-last-run-split" storageKey="agent.jam.lastRunMessage" side="right" defaultWidth={440} minWidth={260} maxWidth={720} minOtherWidth={320}
        label="Resize last run message" railLabel="Step message preview"
        rail={<div className="agent-last-run-preview">
          <div className="agent-last-run-preview-head">
            <span className="agent-last-run-preview-title" title={stepTitle}>{stepTitle}</span>
            {activeRow && (activeRow.duration || activeRow.outcome) && <span className="agent-last-run-preview-meta agent-mono">{activeRow.duration || activeRow.outcome}</span>}
            <button type="button" className="activity-tool agent-last-run-copy" disabled={!previewText} onClick={() => { void service.copyText(previewText).then(ok => { if (ok) setCopied(true) }) }}>
              <Icon name="copy" />{copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          {run && activeRow && activeRow.stepId > 0 && previewText && <SsisExecutionLink key={cacheKey} sourceId={documentId}
            message={previewText} complete={!error && !isHistoryMessageCut(previewText)}
            stillSelected={() => {
              const current = service.get(documentId)?.expanded
              return sourceCurrent() && current?.step === instance && sameRun(current?.run, run)
            }} />}
          <pre className="agent-last-run-message agent-mono">{previewText || 'No message recorded for this step.'}</pre>
        </div>}>
        <div className="agent-last-run-grid">
          {rows.length > 0 && <DrawerStepGrid label={`${current ? 'Run steps' : label} of ${expanded.name}`} rows={rows} selected={instance}
            onSelect={step => {
              if (run) service.inspectRun(documentId, expanded, run, step)
              else setSummaryStep(step)
            }} />}
        </div>
      </ResizableSplit>}
  </section>
}


/** A Job Activity Monitor document. */
type StartAgentWorkbench = Pick<ReturnType<typeof useWorkbench>, 'explorer' | 'explorerStatus' | 'longRuns' | 'dialogs' | 'commands' | 'jobActivity'>
/** Start Agent's state in a monitor's banner, as a string that changes only when the button would (AG-10). */
function startAgentKey(workbench: StartAgentWorkbench, documentId: string): string {
  const start = workbench.jobActivity.startAgentTarget(documentId)
  return start ? `${workbench.commands.isEnabled('explorer.startAgent', start.args)}|${start.reason ?? ''}|${!!workbench.dialogs.current}` : ''
}
/** Followed only while the banner offers Start (`offered`): otherwise the tree's and the status's publishes cost nothing here. */
function useStartAgentButton(workbench: StartAgentWorkbench, documentId: string, offered: boolean): string {
  const subscribe = useCallback((listener: () => void) => {
    if (!offered) return () => {}
    const stops = [workbench.explorer.subscribe(listener), workbench.explorerStatus.subscribe(listener), workbench.longRuns.subscribe(listener), workbench.dialogs.subscribe(listener)]
    return () => stops.forEach(stop => stop())
  }, [workbench, offered])
  const snapshot = () => offered ? startAgentKey(workbench, documentId) : ''
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

export default function JobActivityMonitor({ documentId }: { readonly documentId: string }) {
  const workbench = useWorkbench()
  const service = workbench.jobActivity
  const { documents } = useServiceSnapshot(service)
  const state = documents[documentId]
  const handle = service.handle(documentId)
  const live = useSyncExternalStore(handle?.subscribe ?? noSubscribe, handle?.getSnapshot ?? noLiveSnapshot, handle?.getSnapshot ?? noLiveSnapshot)
  // The list's row menu (AG-10, agent.jobs.context through MenuService): the job verbs on the jobs selected there.
  const menuTarget = useMenuTarget<HTMLDivElement>(() => ({ kind: 'jobActivity', tabId: documentId }))
  // Category ▾ opens the grid's own Category funnel (the same column filter as Alt+Down on the column), once the grid is there.
  const openFunnel = useRef<((columnId: string) => void) | undefined>(undefined)
  const [funnelReady, setFunnelReady] = useState(false)
  const [drafting, setDrafting] = useState(false)
  const [clearSeq, setClearSeq] = useState(0)
  // Start in the Agent-stopped banner (AG-10) follows the Agent node's service verb and its rules (a Linux server, Varia off Windows, a cluster).
  // A start, stop or restart beginning or ending, a status sample or a dialog opening changes it without changing the monitor's own
  // state: the monitor redraws when the button's enabled state or reason changes, not on every tree or status publish.
  const offered = service.startAgentOffered(documentId)
  useStartAgentButton(workbench, documentId, offered)
  const drawerOwner = useMemo(() => service.drawerOwner(documentId), [service, documentId])
  const drawerVisible = useSyncExternalStore(drawerOwner.subscribe, drawerOwner.visible, drawerOwner.visible)
  const drawerConnection = useServiceSelector(workbench.connections, () => service.isLive(documentId) ? state?.connectionId : undefined)
  if (!state || !handle) return <EmptyState className="workspace-empty" icon="agent-activity" title={jobActivityTitle} detail="This document has closed." />
  const probe = live.probes[agentJobsProbe]
  const table = handle.table(agentJobsProbe, 0)
  const lastRun = handle.table(agentJobsProbe, 1)
  const rows = table?.descriptor.rowsAvailable
  const end = service.ended(documentId)
  // Tiles and the Status note keep the last reading while lost (it is what the grid shows); the banner and pill wait.
  const availability = service.availability(documentId), shown = service.shownAvailability(documentId)
  const start = offered ? service.startAgentTarget(documentId) : undefined
  const canStart = !!start && workbench.commands.isEnabled('explorer.startAgent', start.args)
  const startWhy = canStart ? undefined : start?.reason ?? (workbench.dialogs.current ? 'Close the open dialog first.' : 'Start SQL Server Agent is not available right now.')
  const banner = agentBanner(shown, state.service, !!start, state.linux)
  const override = agentStatusOverride(availability)
  const problems = listProblems(probe)
  const waiting = service.lastRunWaiting(documentId)
  const failure = !end ? problems.failure : undefined
  const unavailable = probe?.state === 'unavailable' ? probe.note ?? 'Job Activity Monitor is not available on this server.' : undefined
  const stale = !end && problems.stale ? { since: probe?.lastSampleAt ?? Date.now() } : undefined
  const filtersOn = activeFilters(state)
  const selected = state.selected
  const bulkWhy = service.bulkUnavailable(documentId)
  const categoryWhy = service.bulkUnavailable(documentId, 'changeCategory')
  // Past the kept jobs the count comes from the grid's selection (to one over Change category's cap), not from the jobs read.
  const overCount = state.overCap ? state.selectionCount ?? selected.length : 0
  const one = selected.length === 1 ? selected[0] : undefined
  const expandedHere = !!one && state.expanded?.id === one.id
  const filters: LiveFilters = {
    columns: agentJobFilterColumns,
    filters: state.columnFilters,
    facet: column => state.facets[column],
    apply: (column, next) => service.setColumnFilter(documentId, column as typeof agentJobFilterColumns[number], next),
    clear: () => service.clearColumnFilters(documentId),
    maxValues: agentJobFilterLimits.values
  }
  const verbs = [{ command: 'agent.refreshJobs' as const, args: { tabId: documentId }, label: 'Refresh' }]
  const pillProbe = live.probes[agentJobsProbe] ? agentJobsProbe : agentServiceProbe
  // While Agent cannot run jobs the pill says so in place of the interval: the list's rows are msdb's last reading.
  const note = pillNote(shown, end)
  const pill = note ? <span className="live-pill" data-state="paused"><Icon name={end?.denied ? 'lock' : 'warning'} /><span>{note}</span></span>
    : <LivePill {...probePillStatus(live, pillProbe, listSpec.intervalMs.default)} />
  const enableMenuItems: JamMenuItem[] = [
    {
      id: 'enable', label: agentBulkTitles.enable.button, icon: 'check', disabled: !!bulkWhy, title: bulkWhy ?? agentBulkTitles.enable.dialog,
      onSelect: () => void workbench.commands.execute(agentBulkCommands.enable, { tabId: documentId }, 'toolbar')
    },
    {
      id: 'disable', label: agentBulkTitles.disable.button, icon: 'circle-slash', disabled: !!bulkWhy, title: bulkWhy ?? agentBulkTitles.disable.dialog,
      onSelect: () => void workbench.commands.execute(agentBulkCommands.disable, { tabId: documentId }, 'toolbar')
    }
  ]
  const moreMenuItems: JamMenuItem[] = [
    {
      id: 'changeOwner', label: agentBulkTitles.changeOwner.button, icon: 'person', disabled: !!bulkWhy, title: bulkWhy ?? agentBulkTitles.changeOwner.dialog,
      onSelect: () => void workbench.commands.execute(agentBulkCommands.changeOwner, { tabId: documentId }, 'toolbar')
    },
    {
      id: 'attachSchedule', label: agentBulkTitles.attachSchedule.button, icon: 'agent-schedule', disabled: !!bulkWhy, title: bulkWhy ?? agentBulkTitles.attachSchedule.dialog,
      onSelect: () => void workbench.commands.execute(agentBulkCommands.attachSchedule, { tabId: documentId }, 'toolbar')
    },
    {
      id: 'changeCategory', label: agentBulkTitles.changeCategory.button, icon: 'tag', disabled: !!categoryWhy, title: categoryWhy ?? agentBulkTitles.changeCategory.dialog,
      onSelect: () => void workbench.commands.execute(agentBulkCommands.changeCategory, { tabId: documentId }, 'toolbar')
    },
    {
      id: 'viewHistory', label: 'View history', icon: 'history', separatorBefore: true, disabled: !selected.length || state.overCap,
      title: selected.length ? 'Open the Log File Viewer with the selected jobs checked' : 'Select one or more jobs to view their history',
      onSelect: () => void workbench.commands.execute('agent.viewHistory', { tabId: documentId }, 'toolbar')
    },
    {
      id: 'createJobLike', label: 'Create Job Like This…', icon: 'copy', disabled: !one,
      title: one ? `Create a job like ${one.name}` : 'Select one job to create a job like it',
      onSelect: () => void workbench.commands.execute('agent.createJobLike', { tabId: documentId }, 'toolbar')
    },
    {
      id: 'compareJob', label: 'Compare Job…', icon: 'git-compare', disabled: !one,
      title: one ? `Compare ${one.name} across connected Agent servers` : 'Select one job to compare it across servers',
      onSelect: () => void workbench.commands.execute('agent.compareJob', { tabId: documentId }, 'toolbar')
    },
    {
      id: 'copyJobToServer', label: 'Copy Job to Server…', icon: 'export', disabled: !one,
      title: one ? `Copy ${one.name} to another Agent server with destination preflight` : 'Select one job to copy to another server',
      onSelect: () => void workbench.commands.execute('agent.copyJobToServer', { tabId: documentId }, 'toolbar')
    }
  ]
  return <DocumentFrame id={`agent-jobs-${documentId}`} title={jobActivityTitle} subtitle="SQL Server Agent"
    crumbs={[{ label: state.label }, { label: 'SQL Server Agent' }]}
    state={pill}
    tools={stale && <StaleBadge updatedAt={probe?.lastSampleAt} stale={stale} />} verbs={verbs} attributes={{ 'data-agent-jobs': documentId }}>
    <div className="agent-jobs">
      {banner && <div className="agent-banner" role="status"><Icon name="warning" /><span>{banner.text}</span>
        {banner.start && start && <button type="button" className="agent-banner-start" disabled={!canStart} title={startWhy ?? 'Start SQL Server Agent'}
          onClick={() => void workbench.commands.execute('explorer.startAgent', start.args, 'toolbar')}><Icon name="play" />Start Agent…</button>}
      </div>}
      {end ? <div className="agent-jobs-ended">
        {end.denied ? <div role="status"><EmptyState icon="lock" title="No access to SQL Server Agent" detail={end.message} /></div>
          : <InlineError role="status" message={end.message} code={end.code} actions={[{ label: 'Retry', run: () => service.refresh(documentId) }]} />}
      </div> : <>
        {failure && <InlineError role="status" message={failure.message} code={failure.code} actions={[{ label: 'Retry', run: () => service.refresh(documentId) }]} />}
        <div className="agent-tiles" role="group" aria-label="Job counts">
          {agentJobTiles.map(tile => {
            const raw = tileValue(tile, state.counts?.[tile.series], availability)
            const value = raw === undefined ? undefined : raw === '—' ? '—' : formatCount(raw)
            const pressed = service.tilePressed(documentId, tile.applies)
            // A colour says something is there to look at, so a zero has none.
            const counted = typeof raw === 'number' && raw > 0, tone = tile.id === 'failed' && counted ? failureTone(raw) : {}
            return <button key={tile.id} type="button" className="agent-tile" data-tone={counted ? tile.tone : undefined} aria-pressed={pressed} aria-label={tileName({ caption: tile.label, value, ...tone })}
              title={pressed ? 'Show every job' : `Show only ${tile.label.toLowerCase()} jobs`} onClick={() => service.applyTile(documentId, tile.applies)}>
              <Tile caption={tile.label} value={value} {...tone} />
            </button>
          })}
        </div>
        <div className="agent-jobs-toolbar" role="toolbar" aria-label="Job actions">
          <FilterBox id={documentId} value={state.text} clearSeq={clearSeq} onCommit={text => service.setText(documentId, text)} onDraft={setDrafting} />
          <button type="button" className="activity-tool icon-only" disabled={filtersOn === 0 && !drafting}
            onMouseDown={event => event.preventDefault()}
            onClick={() => { setClearSeq(seq => seq + 1); service.clearFilters(documentId) }}
            aria-label="Clear filters" title="Clear filters: the view, the filter box and the column filters"><Icon name="clear-all" /></button>
          <CategoryButton filter={state.columnFilters.find(filter => filter.column === 'category')} disabled={!!unavailable || !funnelReady} onOpen={() => openFunnel.current?.('category')} />
          <span className="agent-jobs-toolbar-sep" aria-hidden="true" />
          <span className="agent-bulk-count">{state.overCap ? `${overCount > agentLimits.listRows ? `More than ${formatCount(agentLimits.listRows)}` : formatCount(overCount)} jobs selected: only Change category takes more than ${formatCount(agentLimits.startJobs)}` : selected.length ? `${formatCount(selected.length)} ${plural(selected.length, 'job')} selected` : 'Select a job'}</span>
          <button type="button" className="activity-tool" disabled={!!bulkWhy} title={bulkWhy ?? agentBulkTitles.startJob.dialog}
            onClick={() => void workbench.commands.execute(agentBulkCommands.startJob, { tabId: documentId }, 'toolbar')}><Icon name="play" />{agentBulkTitles.startJob.button}</button>
          <button type="button" className="activity-tool" disabled={!!bulkWhy} title={bulkWhy ?? agentBulkTitles.stopJob.dialog}
            onClick={() => void workbench.commands.execute(agentBulkCommands.stopJob, { tabId: documentId }, 'toolbar')}><Icon name="debug-stop" />{agentBulkTitles.stopJob.button}</button>
          <JamToolbarMenu label="Enable / Disable" disabled={!!bulkWhy} title={bulkWhy ?? 'Enable or disable selected jobs'} items={enableMenuItems} />
          <button type="button" className="activity-tool" disabled={!!bulkWhy} title={bulkWhy ?? 'Suspend enabled jobs for maintenance and record a restore snapshot'}
            onClick={() => void workbench.commands.execute('agent.suspendJobs', { tabId: documentId }, 'toolbar')}>
            <Icon name="circle-slash" />Suspend Jobs…
          </button>
          <JamToolbarMenu label="More actions" disabled={!selected.length} title={selected.length ? 'More actions for the selected jobs' : 'Select one or more jobs'} items={moreMenuItems} />
          <SuspendSnapshotChip documentId={documentId} service={service} />
          <button type="button" className="activity-tool agent-chevron" aria-expanded={expandedHere} disabled={!one} title={one ? 'Show the last run of the selected job below the list' : 'Select one job to see its last run'}
            onClick={() => service.toggleExpanded(documentId, one)}><Icon name={expandedHere ? 'chevron-down' : 'chevron-right'} />Last run</button>
        </div>
        <JobBulkForm id={documentId} service={service} form={state.form} />
        <div className="agent-jobs-grid" ref={menuTarget} onDoubleClick={event => {
          // Only on a job's row (GridView's own hit test): a header's border fits its column, and the area below the rows is no job.
          // The grid's pointer layer lies over its rows, so every element under the pointer is asked, not just the event's target.
          const root = (event.target as Element).closest('[role="grid"]')
          const onRow = !!root && root.ownerDocument.elementsFromPoint(event.clientX, event.clientY).some(element => root.contains(element) && gridTarget(root, element).target?.row !== undefined)
          if (onRow) void workbench.commands.execute('agent.openJob', { tabId: documentId }, 'toolbar')
        }}>
          {unavailable ? <EmptyState icon="agent-activity" title="Job Activity Monitor is not available" detail={unavailable} />
            : <>
              <LiveGridPane live={handle} probe={agentJobsProbe} label="Jobs" toneLabel={toneLabel} filters={filters} state={service.gridState(documentId)} onGrid={grid => service.attachGrid(documentId, grid)}
                onFunnelOpener={open => { openFunnel.current = open; setFunnelReady(!!open) }} />
              {rows === 0 && <EmptyState className="agent-jobs-empty" icon="agent-activity"
                title={filtersOn ? 'No jobs match the filters' : 'No jobs'}
                detail={filtersOn ? 'Clear the filters to see every job this login can see.' : 'msdb shows this login no SQL Server Agent jobs: a SQLAgentUserRole member sees only the jobs it owns.'}
                actions={filtersOn ? [{ label: 'Clear filters', run: () => { setClearSeq(seq => seq + 1); service.clearFilters(documentId) }, primary: true }] : []} />}
            </>}
        </div>
        {override && <p className="agent-jobs-note" role="note">Status: {override}. The Status column shows msdb's last reading.</p>}
        {drawerVisible && state.expanded && <LastRunDrawer
          key={`${drawerConnection}:${state.connectionGeneration}:${state.expanded.id}:${state.expanded.revision ?? 0}`}
          connectionId={drawerConnection}
          connectionGeneration={state.connectionGeneration}
          expanded={state.expanded}
          lastRun={lastRun}
          problem={problems.lastRun}
          waiting={waiting}
          errorCode={probe?.error?.code}
          service={service}
          documentId={documentId}
          onRefresh={() => service.refresh(documentId)}
          onOpenJob={() => { if (drawerConnection && state.expanded && service.isLive(documentId)) workbench.jobDocuments.viewJob(drawerConnection, state.expanded, false) }}
          onOpenHistory={() => { if (drawerConnection && state.expanded && service.isLive(documentId)) workbench.logViewer.open(drawerConnection, { jobs: [state.expanded.id] }) }}
          onHide={() => { service.toggleExpanded(documentId, undefined); service.focus(documentId) }}
        />}
      </>}
      <AgentBulkResults bulk={state.bulk} onStop={() => service.stopBulk(documentId)} onClose={() => service.closeBulk(documentId)} />
      <SuspendJobsDialog
        open={!!state.suspendOpen}
        serverLabel={state.label}
        isProduction={service.isProduction(documentId)}
        selected={selected}
        onCancel={() => { service.setSuspendOpen(documentId, false); service.focus(documentId) }}
        onConfirm={async label => {
          service.setSuspendOpen(documentId, false)
          try {
            const outcome = await service.suspendSelected(documentId, { label, jobs: selected })
            if (outcome.error) {
              workbench.notifications.notify({ severity: outcome.disabledCount > 0 || outcome.uncertainCount > 0 ? 'warning' : 'error', message: outcome.error })
            } else if (outcome.failedCount > 0 || outcome.skippedCount > 0 || outcome.uncertainCount > 0) {
              const parts: string[] = [`Suspended ${outcome.disabledCount} ${plural(outcome.disabledCount, 'job')} in snapshot "${outcome.snapshot?.label ?? label}"`]
              if (outcome.uncertainCount > 0) parts.push(`${outcome.uncertainCount} uncertain (recorded for restore check)`)
              if (outcome.failedCount > 0) parts.push(`${outcome.failedCount} failed`)
              if (outcome.skippedCount > 0) parts.push(`${outcome.skippedCount} not sent`)
              workbench.notifications.notify({ severity: 'warning', message: `${parts.join('; ')}.` })
            } else {
              const extra = outcome.alreadyDisabledCount > 0 ? ` (${outcome.alreadyDisabledCount} already disabled, untouched)` : ''
              workbench.notifications.notify({ severity: 'info', message: `Suspended ${outcome.disabledCount} ${plural(outcome.disabledCount, 'job')} in snapshot "${outcome.snapshot?.label ?? label}"${extra}.` })
            }
          } catch (error) {
            workbench.notifications.notify({ severity: 'error', message: error instanceof Error ? error.message : 'Could not suspend selected jobs.' })
          } finally {
            service.focus(documentId)
          }
        }}
      />
    </div>
  </DocumentFrame>
}
