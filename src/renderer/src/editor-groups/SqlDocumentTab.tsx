import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { IDockviewPanelHeaderProps } from 'dockview-react'
import { targetServerName, type ConnectionTarget } from '../../../shared/connection-targets'
import { pageTitleSeparator } from '../../../shared/page-title'
import { environmentPreset, environmentTag } from '../../../shared/environments'
import { ssisDocumentKinds } from '../../../shared/ssis/catalog'
import { connectionPresets } from '../../../shared/theme/connection-colors'
import { isElement } from '../core/focus'
import { nextFrame } from '../core/frame'
import { focusWhenDrawn } from '../core/modal'
import { observeResize, windowOf } from '../core/windows'
import type { Workbench } from '../core/workbench'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { documentInfo, documentProvider, isQueryDocument, isTextDocument, marksLostServer, type QueryTab } from '../documents'
import EnvironmentTag from '../EnvironmentTag'
import Icon from '../Icon'
import { useMenuTarget } from '../menus/useMenuTarget'
import { useQueryPromptWaiting, useUnsentRunWaiting } from '../query-prompts'
import { useCanceling } from '../results/use-canceling'
import { checkingRun } from '../results/query-status'
import { useRunLook } from '../results/use-running-look'
import { multiTargetTriggerSummary, resolveMultiTargets } from '../MultiTargetPopover'
import { queryConnectionLabels, queryConnectionPresentation } from '../query-connection'
import type { LiveConnection } from '../services/connections'
import { liveQuerySession } from '../services/queries'
import TabRenameBox from '../TabRenameBox'
import type { TabDialect, TabMarks } from './tab-document-host'
import TabCloseButton, { tabMiddleClick } from './TabCloseButton'
import { PaneWindowContext } from './WorkbenchEditorArea'

const redPresetColor = connectionPresets.find(preset => preset.name === 'red')!.stored
const purplePresetColor = connectionPresets.find(preset => preset.name === 'purple')!.stored
const emptySwatches: readonly string[] = []
const accentVariable = (accent: string | undefined): Record<string, string> => accent ? { '--tab-accent': accent } : {}

const tabConnectionKey = (conn: LiveConnection) =>
  `${conn.id}:${conn.generation}:${conn.targetId ?? ''}:${conn.lost ? 1 : 0}:${conn.lifecycle?.state ?? ''}:${conn.displayName ?? ''}:${conn.server}:${conn.color ?? ''}:${conn.environment ?? conn.options.environment ?? ''}:${conn.providerId ?? conn.options.provider ?? ''}`

const tabTargetKey = (target: ConnectionTarget) => {
  const lifecycle = target.lifecycle
  const lc = lifecycle ? `${lifecycle.state}:${'handle' in lifecycle && lifecycle.handle ? `${lifecycle.handle.id}:${lifecycle.handle.generation}` : ''}` : ''
  return `${target.id}:${lc}:${target.details.displayName ?? ''}:${targetServerName(target.options)}:${target.details.color ?? ''}:${target.details.environment ?? ''}`
}

/** A renamed tab keeps its path or original name below the full name shown on the tab. */
export function tabTooltip(tab: QueryTab): string {
  const source = tab.file?.path ?? tab.baseName ?? tab.name
  const custom = tab.name === source || tab.name === tab.file?.name ? '' : `${tab.name}\n`
  return `${custom}${source}${tab.file?.readOnly ? ' (read-only)' : ''}${tab.dirty ? ' (unsaved changes)' : ''}${tab.lastServer ? `\nLast connected to ${tab.lastServer}` : ''}`
}

const pageFirstKinds: readonly QueryTab['kind'][] = ['activityMonitor', 'deadlocks', 'queryStore', 'agentOverview', 'agentJobActivity', 'agentLogViewer', 'agentSchedules', 'agentOperators', 'ssisOperations', 'bigQueryJobs',
  'tableDesigner', 'databaseProperties', 'tableProperties', 'restoreDatabase', 'objectDiff', 'agentJob', 'agentJobDiff', 'agentAlert', 'agentOperator', 'agentProxy', 'credential', 'ssisCatalogProperties', ...ssisDocumentKinds]
/** The tab name of a server's or an object's own page (monitoring, Agent, properties, a designer, a comparison) as its page and what the page is on
 *  ("Query Store", " - AppData - server"; "Diff:", " dbo.Orders"); undefined for any other name. */
export function tabNameParts(tab: Pick<QueryTab, 'kind' | 'name'>): readonly [page: string, on: string] | undefined {
  if (!pageFirstKinds.includes(tab.kind)) return undefined
  const separator = tab.name.indexOf(pageTitleSeparator), colon = tab.name.indexOf(': ')
  const end = colon > 0 && (separator < 0 || colon < separator) ? colon + 1 : separator
  if (end <= 0 || tab.name.slice(0, end).includes('·')) return undefined
  return [tab.name.slice(0, end), tab.name.slice(end)]
}
function TabName({ tab }: { readonly tab: QueryTab }) {
  const parts = tabNameParts(tab)
  return parts ? <span className="tab-name" data-page-first=""><span>{parts[0]}</span><span>{parts[1]}</span></span> : <span className="tab-name">{tab.name}</span>
}

/** The connection a tab shows: its own server's, or its enabled targets' when it runs on several. */
function useTabConnection(workbench: Workbench, tab: QueryTab | undefined) {
  const isMulti = !!tab?.multiMode
  // Subscribe only to connections and remembered targets referenced by this tab so unrelated connection updates skip re-renders.
  const connRev = useServiceSelector(workbench.connections, list => {
    if (!tab) return ''
    if (!isMulti) {
      const conn = list.find(value => tab.connectionId ? value.id === tab.connectionId : tab.targetId && value.targetId === tab.targetId)
      return conn ? tabConnectionKey(conn) + queryConnectionLabels(list).get(conn.id)?.shortLabel : ''
    }
    const multiTargets = tab.multiTargets ?? []
    const connIds = new Set(multiTargets.map(target => target.connectionId).filter((value): value is string => !!value))
    const targetIds = new Set(multiTargets.map(target => target.targetId).filter((value): value is string => !!value))
    return list
      .filter(conn => connIds.has(conn.id) || (!!conn.targetId && targetIds.has(conn.targetId)))
      .map(conn => tabConnectionKey(conn) + queryConnectionLabels(list).get(conn.id)?.shortLabel)
      .join('|')
  })
  const targetRev = useServiceSelector(workbench.targets, list => {
    if (!tab) return ''
    if (!isMulti) {
      const target = tab.targetId ? list.find(value => value.id === tab.targetId) : undefined
      return target ? tabTargetKey(target) : ''
    }
    const targetIds = new Set((tab.multiTargets ?? []).map(target => target.targetId).filter((value): value is string => !!value))
    return list.filter(target => targetIds.has(target.id)).map(tabTargetKey).join('|')
  })
  return useMemo(() => {
    const connections = workbench.connections.getSnapshot()
    const rememberedTargets = workbench.targets.getSnapshot()
    const conn = tab?.connectionId ? connections.find(value => value.id === tab.connectionId) : undefined
    const pres = queryConnectionPresentation(tab ?? {}, conn, tab?.targetId ? rememberedTargets.find(target => target.id === tab.targetId) : undefined, connections)
    const summary = isMulti && tab ? multiTargetTriggerSummary(tab, connections, rememberedTargets) : undefined
    const resolved = isMulti && tab ? resolveMultiTargets(tab, connections, rememberedTargets).filter(item => item.target.enabled) : []
    return { connection: conn, presentation: pres, multiSummary: summary, multiResolved: resolved }
  }, [tab, isMulti, connRev, targetRev, workbench.connections, workbench.targets])
}

/** What the tab's run is doing: executing, or waiting at its own prompt (safety, Run Mode or cost), which shows over this query's editor
 *  and is marked here too, for a tab not in view (`asking`). Until it is sent, the checks around the prompt are not execution either. */
function useTabRun(workbench: Workbench, id: string) {
  const running = useServiceSelector(workbench.queries, snapshot => !!snapshot[id]?.running)
  const canceling = useCanceling(id)
  const prompt = useQueryPromptWaiting(id), unsent = useUnsentRunWaiting(id), look = useRunLook(id)
  return { executing: running && !unsent, asking: !!prompt || look.waiting !== undefined && look.waiting !== checkingRun, state: prompt ?? look.waiting ?? (look.running ? canceling ? 'Canceling' : 'Executing' : undefined) }
}

/** The language that tints a query tab's icon; undefined for any other document. */
export const tabDialect = (tab: QueryTab): TabDialect | undefined =>
  !isQueryDocument(tab) ? undefined : tab.multiMode === 'cross' ? 'cross' : documentProvider(tab) === 'bigquery' ? 'bigquery' : 'tsql'

/** The environment and run a query tab keeps in its strip's overflow list. */
export function useSqlTabMarks(id: string): TabMarks {
  const workbench = useWorkbench()
  const tab = useServiceSelector(workbench.documents, snapshot => snapshot.documents.find(document => document.id === id))
  const { state, asking } = useTabRun(workbench, id)
  const { presentation, multiSummary } = useTabConnection(workbench, tab)
  const production = multiSummary?.prodCount
  return {
    ...tab?.multiMode ? production ? { environment: 'Production', environmentAbout: `${production} Production` } : {} : { environment: presentation.environment },
    ...state ? { run: state, waiting: asking } : {}
  }
}

/** SQL Workbench's document tab: kind, name, environment, multi-server swatches, SID, read-only, running (or being checked, or waiting at its own prompt) and unsaved marks, Pin, Close, and inline rename. */
export function DocumentTab({ api, containerApi }: IDockviewPanelHeaderProps) {
  const workbench = useWorkbench(), id = api.id
  const { windowId, focusShown = () => workbench.documents.focusActive() } = useContext(PaneWindowContext)
  const tab = useServiceSelector(workbench.documents, snapshot => snapshot.documents.find(document => document.id === id))
  const busy = useServiceSelector(workbench.documents, snapshot => snapshot.busy)
  const query = useServiceSelector(workbench.queries, snapshot => snapshot[id])
  const { executing, asking, state: runState } = useTabRun(workbench, id)
  const renaming = useServiceSelector(workbench.tabRename, snapshot => snapshot.id === id)
  const isMulti = !!tab?.multiMode
  const isCross = tab?.multiMode === 'cross'
  const { connection, presentation, multiSummary, multiResolved } = useTabConnection(workbench, tab)
  const environment = presentation.environment
  const prodTarget = isMulti ? multiResolved.find(item => environmentPreset(item.environment) === 'Production') : undefined
  const multiAccentColor = isMulti ? (prodTarget ? (prodTarget.color ?? redPresetColor) : isCross ? purplePresetColor : multiResolved.find(item => item.color)?.color) : undefined
  const accentColorInput = isMulti ? multiAccentColor : presentation.color
  const swatchColorInputs = isMulti && multiSummary ? multiSummary.colors.slice(0, 4) : emptySwatches
  const tabAccent = useServiceSelector(workbench.theme, () => workbench.theme.accent(accentColorInput))
  const tabSwatchesKey = useServiceSelector(workbench.theme, () =>
    swatchColorInputs.map(color => workbench.theme.accent(color) ?? 'var(--varia-connection-default)').join('|')
  )
  const tabSwatches = tabSwatchesKey ? tabSwatchesKey.split('|') : emptySwatches
  const element = useRef<HTMLDivElement | null>(null)
  const [selected, setSelected] = useState(api.isVisible)
  useEffect(() => { setSelected(api.isVisible); const visibility = api.onDidVisibilityChange(event => setSelected(event.isVisible)); return () => visibility.dispose() }, [api])
  const menuTarget = useMenuTarget<HTMLDivElement>(() => workbench.documents.get(id) ? { kind: 'documentTab', tabId: id, workspace: 'sql', ...windowId ? { popout: true } : {} } : null)
  const ref = useCallback((node: HTMLDivElement | null) => { element.current = node; menuTarget(node) }, [menuTarget])
  const spid = tab && isQueryDocument(tab) && !isMulti && !presentation.disconnected ? liveQuerySession(query, connection)?.spid : undefined
  const session = `SQL session ID ${spid}`
  const multiNames = multiResolved.map(item => item.name).join(', ')
  const description = isMulti && multiSummary
    ? [multiSummary.label, isCross && 'Cross-Engine read-only', tab?.pinned && 'Pinned', tab?.file?.readOnly && 'Read-only', runState].filter(Boolean).join('. ') || undefined
    : [presentation.disconnected && presentation.server && presentation.label, environmentTag(environment)?.description, tab?.pinned && 'Pinned', tab?.file?.readOnly && 'Read-only', runState, spid !== undefined && session].filter(Boolean).join('. ') || undefined
  const tooltip = tab
    ? isMulti && multiSummary
      ? [tabTooltip(tab), multiSummary.label, multiNames, isCross && 'Cross-Engine SELECT (read-only)', runState].filter(Boolean).join('\n')
      : [tabTooltip(tab), presentation.disconnected && presentation.server && presentation.label, environmentTag(environment)?.description, runState].filter(Boolean).join('\n')
    : ''
  useEffect(() => {
    const update = () => {
      const host = element.current?.closest<HTMLElement>('.dv-tab')
      if (!host) return
      host.dataset.documentTab = ''
      host.title = tooltip
      if (description) host.setAttribute('aria-description', description)
      else host.removeAttribute('aria-description')
    }
    update()
    const layout = containerApi.onDidLayoutChange(update)
    return () => layout.dispose()
  }, [containerApi, description, tooltip])
  const name = tab?.name
  const rememberedServer = tab && !isMulti && isQueryDocument(tab) && presentation.disconnected ? presentation.shortLabel : undefined
  // On the only line such a tab has, so its name stays where it is.
  const lostPage = tab && marksLostServer(tab) && presentation.disconnected
  const sidText = tab && isQueryDocument(tab) ? String(spid ?? '') : undefined
  useLayoutEffect(() => {
    const host = element.current, boxes = [...host?.querySelectorAll<HTMLElement>('.tab-sid') ?? []]
    if (!host || !boxes.length) return
    const owner = host.ownerDocument, view = windowOf(host)
    const snap = () => {
      for (const box of boxes) {
        if (!box.getClientRects().length) continue
        const text = owner.createRange(), style = view.getComputedStyle(box)
        text.selectNodeContents(box)
        const width = text.getBoundingClientRect().width
        if (width > 0) box.style.width = `${Math.ceil(width + (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0) - 0.01)}px`
      }
    }
    snap()
    let current = true
    void owner.fonts?.ready.then(() => { if (current) snap() })
    const shown = observeResize(host, snap)
    return () => { current = false; shown.dispose() }
  }, [name, sidText, renaming])
  useEffect(() => {
    const node = element.current
    if (!node) return
    const own = (event: PointerEvent) => { if (isElement(event.target) && event.target.closest('.tab-close, .tab-pin, .tab-rename')) event.stopPropagation() }
    node.addEventListener('pointerdown', own)
    return () => node.removeEventListener('pointerdown', own)
  }, [])
  if (!tab) return null
  const kind = documentInfo(tab), pin = `${tab.pinned ? 'Unpin' : 'Pin'} ${tab.name}`
  const isQuery = isQueryDocument(tab)
  const tabIcon = isMulti ? (isCross ? 'query-cross-engine' : tab.provider === 'bigquery' ? 'query-bigquery' : 'query-tsql') : kind.icon
  const tabIconLabel = isMulti ? (isCross ? 'Cross-Engine SELECT' : tab.provider === 'bigquery' ? 'Multi-Project BigQuery' : 'Multi-Server SQL') : kind.label
  const sid = !isMulti && isQuery && spid !== undefined && <span className="tab-sid" title={session} aria-hidden="true">{`SID ${spid}`}</span>
  const metadata = isMulti ? true : !!(sid || rememberedServer || environmentTag(environment))
  const closing = { disabled: busy, focusShown, close: () => void workbench.commands.execute('file.close', { tabId: id }, 'toolbar') }
  return <div
    className={selected ? 'query-tab active' : 'query-tab'}
    ref={ref}
    data-tab-id={id}
    data-dirty={tab.dirty || undefined}
    data-pinned={tab.pinned || undefined}
    data-query={isQuery || undefined}
    data-dialect={tabDialect(tab)}
    data-multi-server={isMulti || undefined}
    data-cross-engine={isCross || undefined}
    data-tab-accent={tabAccent ? '' : undefined}
    style={accentVariable(tabAccent)}
    {...tabMiddleClick(workbench.gestures, closing)}
    onDoubleClick={event => {
      if (isElement(event.target) && event.target.closest('.tab-close, .tab-pin')) return
      if (windowId && workbench.gestures.matches('popout.returnToMain', event)) { workbench.editorGroups.moveToMainWindow(id); return }
      if (workbench.gestures.matches('documentTabs.rename', event)) workbench.tabRename.start(id, event.currentTarget.closest<HTMLElement>('.dv-tab'))
    }}>
    <div className={renaming ? 'tab-select tab-renaming' : 'tab-select'}>
      <Icon name={tabIcon} className="tab-icon" label={tabIconLabel} />
      <div className="tab-content">
        <div className="tab-title">{renaming ? <TabRenameBox tabId={id} name={tab.name} service={workbench.tabRename} /> : <>
          <TabName tab={tab} />{tab.file?.readOnly && <Icon name="lock" className="tab-readonly" label="Read-only" />}{runState && asking ? <Icon name="warning" className="tab-running tab-prompt-waiting" label={runState} /> : runState && <Icon name="loading" spin className="tab-running" label={runState} />}
          {lostPage && <span className="tab-disconnected" title={presentation.label} aria-hidden="true"><Icon name="debug-disconnect" /></span>}
        </>}</div>
        {metadata && <div className="tab-metadata">
          {isMulti && multiSummary ? <>
            {tabSwatches.length > 0 && <span className="tab-swatch-stack" aria-hidden="true">
              {tabSwatches.map((bg, index) => <span key={index} className="tab-swatch" style={{ background: bg }} />)}
            </span>}
            {multiSummary.prodCount > 0 && <EnvironmentTag environment="Production" place="tab" about={`${multiSummary.prodCount} Production`} />}
            <span className="tab-multi-summary" aria-hidden="true">{isCross ? `${multiSummary.sqlCount} SQL + ${multiSummary.bqCount} BQ` : multiSummary.shortLabel}</span>
          </> : <>
            <EnvironmentTag environment={environment} place="tab" />{rememberedServer && <>
              <span className="tab-remembered-server" aria-hidden="true">{rememberedServer}</span>
              <span className="tab-disconnected" title={presentation.label} aria-hidden="true"><Icon name="debug-disconnect" /></span>
            </>}{sid}
          </>}
        </div>}
      </div>
      {tab.dirty && <span className="dirty-dot" role="img" aria-label="Unsaved changes" />}
    </div>
    {isTextDocument(tab) && <button type="button" className="tab-pin" tabIndex={-1} aria-label={pin} title={pin} disabled={busy || workbench.documents.isFilling(id)}
      onMouseDown={event => {
        const page = event.currentTarget.ownerDocument, active = page.activeElement
        if (active && active !== page.body && !active.closest('.editor-groups .dv-tab')) event.preventDefault()
      }}
      onClick={() => {
        const page = element.current?.ownerDocument ?? document
        const active = page.activeElement
        const keepOnTab = !active || active === page.body || !!active.closest('.editor-groups .dv-tab')
        if (!workbench.documents.setPinned(id, !tab.pinned) || !keepOnTab) return
        const scopeRoot = element.current?.closest<HTMLElement>('.editor-groups-root') ?? page
        focusWhenDrawn(nextFrame, () => scopeRoot.querySelector<HTMLElement>(`.editor-groups .dv-tab [data-tab-id="${CSS.escape(id)}"]`)?.closest<HTMLElement>('.dv-tab')?.focus(), { preserveUserInput: true })
      }}>
      <Icon name={tab.pinned ? 'pinned' : 'pin'} />
    </button>}
    <TabCloseButton name={tab.name} title={executing ? `Close ${tab.name} (its query is executing)` : undefined} {...closing} />
  </div>
}
