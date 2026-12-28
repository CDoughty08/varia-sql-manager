import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ssisRunStatusLabels, type SsisExecutionStatus } from '../../../shared/ssis-studio/execution'
import { workspaceIds, type WorkspaceId } from '../../../shared/workspace'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { useKeybindingLabel } from '../core/useCommand'
import { isLiveConnection } from '../services/connection-availability'
import { withKey } from '../query-context'
import Icon from '../Icon'
import TabLabel from '../kit/TabLabel'
import { useLongEnough } from '../results/use-running-look'
import { isExecutionActive } from './services/types'

/**
 * What queries do while the main window shows SSIS Studio: `running` while any runs, also one in a window of its own, and
 * `finished` once one in SQL Workbench has ended unseen, until that is shown again. One in its own window ends in sight,
 * and one whose tab has closed left nothing to show.
 * A run still waiting at its own prompt or checks counts as neither: nothing of it has been sent. One that only just runs
 * is not shown yet (`useLongEnough`), so a quick query never flashes the mark; that it finished is.
 */
function useHiddenRun(hidden: boolean): 'running' | 'finished' | undefined {
  const { queries, documents, editorGroups } = useWorkbench()
  const running = useServiceSelector(queries, snapshot => Object.keys(snapshot).filter(id => { const run = snapshot[id]?.running; return run && !run.gated }).sort().join('\n'))
  // The longest one: from when it was sent (after its prompts) or, for a job that ran before, asked for here.
  const since = useServiceSelector(queries, snapshot => {
    const sent = Object.values(snapshot).flatMap(({ running: run }) => run && !run.gated ? [Math.max(run.requestedAt ?? 0, run.startedAt)] : [])
    return sent.length ? Math.min(...sent) : undefined
  })
  // Once shown it stays while anything runs: the next query need not be long enough itself.
  const shown = useRef(false), long = useLongEnough(since), seen = long || since !== undefined && shown.current
  useLayoutEffect(() => { shown.current = seen })
  const before = useRef<readonly string[]>([])
  const [finished, setFinished] = useState(false)
  useEffect(() => {
    const now = running ? running.split('\n') : []
    if (!hidden) setFinished(false)
    else if (before.current.some(id => !now.includes(id) && documents.get(id) && !editorGroups.windowOf(id))) setFinished(true)
    before.current = now
  }, [running, hidden, documents, editorGroups])
  return !hidden ? undefined : seen ? 'running' : finished ? 'finished' : undefined
}
const runLabels = { running: 'query running', finished: 'query finished' } as const

/**
 * The packages whose run ended unseen while the main window showed SQL Workbench, each with its result, until SSIS Studio
 * is shown again. As with queries, one in its own window ends in sight, and one whose tab has closed left nothing to show.
 */
function useHiddenPackageEnds(hidden: boolean): readonly string[] {
  const { ssisStudio, ssisDocuments, ssisEditorGroups } = useWorkbench()
  // A run publishes with every log event; only its state matters here.
  const states = useServiceSelector(ssisStudio, snapshot => JSON.stringify(Object.entries(snapshot.executionsByPackage).map(([id, exec]) => [id, exec.status])))
  const statuses = useMemo(() => new Map(JSON.parse(states) as [string, SsisExecutionStatus][]), [states])
  const before = useRef<readonly string[]>([])
  const [ended, setEnded] = useState<readonly { readonly id: string; readonly name: string }[]>([])
  useEffect(() => {
    const unseen = before.current.flatMap(id => {
      const tab = isExecutionActive({ status: statuses.get(id) ?? 'idle' }) ? undefined : ssisDocuments.getSnapshot().documents.find(item => item.kind === 'package' && item.packageId === id)
      return tab && !ssisEditorGroups.windowOf(tab.id) ? [{ id, name: tab.name }] : []
    })
    before.current = [...statuses].filter(([, status]) => isExecutionActive({ status })).map(([id]) => id)
    if (!hidden) setEnded(items => items.length ? [] : items)
    else if (unseen.length) setEnded(items => [...items.filter(item => !unseen.some(next => next.id === item.id)), ...unseen])
  }, [statuses, hidden, ssisDocuments, ssisEditorGroups])
  if (!hidden) return []
  return ended.flatMap(({ id, name }) => {
    const status = statuses.get(id)
    return status === 'succeeded' || status === 'failed' || status === 'cancelled' ? [`${name} ${ssisRunStatusLabels[status].toLowerCase()}`] : []
  })
}
/** The newest ends, for a tooltip: a long list says how many more there are. */
const endedLabel = (ended: readonly string[]) => [...ended.slice(-3).reverse(), ...(ended.length > 3 ? [`${ended.length - 3} more finished`] : [])].join(', ')

/**
 * Title-bar segmented switcher between SQL Workbench and SSIS Studio. Switching keeps both Dockview roots mounted
 * (`visibility: hidden; pointer-events: none` + `inert`) so live SQL connections, query tabs, and results stay intact.
 */
export default function WorkspaceSwitcher() {
  const { workspace, connections, ssisStudio } = useWorkbench()
  const { active, ssisEnabled } = useServiceSnapshot(workspace)
  const liveConnections = useServiceSnapshot(connections).filter(isLiveConnection).length
  const runningPackages = useServiceSelector(ssisStudio, snapshot => Object.values(snapshot.executionsByPackage).filter(isExecutionActive).length)
  const packagesLabel = runningPackages === 1 ? '1 package running' : `${runningPackages} packages running`
  const ended = useHiddenPackageEnds(active !== 'ssis')
  const packageNews = [...(runningPackages > 0 ? [packagesLabel] : []), ...(ended.length ? [endedLabel(ended)] : [])].join('; ')
  const run = useHiddenRun(active !== 'sql')
  const toggleKey = useKeybindingLabel('workspace.toggle')
  const tabRefs = useRef<Partial<Record<WorkspaceId, HTMLButtonElement | null>>>({})

  if (!ssisEnabled) return null

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
    event.preventDefault()
    const index = workspaceIds.indexOf(active)
    const next: WorkspaceId = event.key === 'Home' ? 'sql'
      : event.key === 'End' ? 'ssis'
        : workspaceIds[(index + (event.key === 'ArrowRight' ? 1 : -1) + workspaceIds.length) % workspaceIds.length]
    const focusTab = () => { const tab = tabRefs.current[next]; tab?.focus(); return !!tab && document.activeElement === tab }
    // The arrow keys stay on the tabs, as in any tab list; a click goes on into the workspace.
    if (next !== active) workspace.switchTo(next, { focus: focusTab })
    focusTab()
  }

  return <div className="workspace-switcher" role="tablist" aria-label="Workspace Switcher" onKeyDown={onKeyDown}>
    <button
      ref={node => { tabRefs.current.sql = node }}
      type="button"
      role="tab"
      id="workspace-tab-sql"
      aria-selected={active === 'sql'}
      tabIndex={active === 'sql' ? 0 : -1}
      className={active === 'sql' ? 'workspace-switch-btn active' : 'workspace-switch-btn'}
      title={withKey(`Switch to SQL Workbench (${run ? runLabels[run] : 'live SQL connections and tabs stay active'})`, toggleKey)}
      onClick={() => workspace.switchTo('sql')}
    >
      <span className={liveConnections > 0 ? 'status-dot online' : 'status-dot'} data-run={run} aria-hidden="true" />
      <span className="workspace-switch-name" data-short="SQL"><TabLabel text="SQL Workbench" /></span>{run && <span className="visually-hidden">({runLabels[run]})</span>}
      {/* Its room is kept while nothing is connected, so the first connection moves nothing. */}
      <span className="workspace-switch-count" data-empty={liveConnections ? undefined : ''} aria-label={liveConnections ? `${liveConnections} live connections` : undefined}>{liveConnections || ''}</span>
    </button>
    <button
      ref={node => { tabRefs.current.ssis = node }}
      type="button"
      role="tab"
      id="workspace-tab-ssis"
      aria-selected={active === 'ssis'}
      tabIndex={active === 'ssis' ? 0 : -1}
      className={active === 'ssis' ? 'workspace-switch-btn active' : 'workspace-switch-btn'}
      title={withKey(`Switch to SSIS Studio (${packageNews || 'author, script, build, and deploy SSIS solutions'})`, toggleKey)}
      onClick={() => workspace.switchTo('ssis')}
    >
      {/* In the icon's place, so a run never widens the title bar. */}
      {runningPackages > 0
        ? <Icon name="loading" spin label={packagesLabel} />
        : ended.length ? <span className="status-dot" data-run="finished" aria-hidden="true" /> : <Icon name="ssis-package" />}
      <span className="workspace-switch-name" data-short="SSIS"><TabLabel text="SSIS Studio" /></span>
      {runningPackages === 0 && ended.length > 0 && <span className="visually-hidden">({ended.length === 1 ? 'package' : 'packages'} finished)</span>}
    </button>
  </div>
}
