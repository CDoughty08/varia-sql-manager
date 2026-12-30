import { agentLimits } from '../../../shared/agent/catalog'
import { isFleetEligibleConnection } from '../../../shared/agent/fleet'
import { agentBulkCommands, agentBulkFormVerbs, agentBulkVerbs, bulkUnavailable, type AgentBulkFormVerb } from '../../../shared/agent/jobs'
import { snapshotMatchesServer, snapshotServerDisplay } from '../../../shared/agent/suspend-snapshot'
import { serverEngineOf } from '../../../shared/explorer/catalog'
import { fleetSelectedJob } from '../agent/FleetJobActivityService'
import type { LogViewerOpen } from '../agent/LogViewerService'
import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { windows } from '../core/windows'
import { agentStepOf, explorerNodeOf } from '../menus/targets'
import { stepTypeShort } from '../../../shared/agent/steps'
import { stepActionChoices } from '../agent/step-menus'
import { serverItems } from './query'

/**
 * SQL Server Agent's Job Activity Monitor commands (AG-3, docs/sql-server-agent.md). Job Activity Monitor opens one per connection: the
 * server of the Object Explorer node its menu (or Enter on the Job Activity Monitor node) runs it on, else the active
 * document's, else the selected node's, else the one live connection or the one picked from several. Refresh and the bulk
 * verbs act on the monitor whose header or bar runs them (`tabId`), else the active document. View History (AG-5a) opens the Log
 * File Viewer, one per connection, on the same server: a job's menu checks that job, Job Activity Monitor (its tab active or its
 * bar's button) the jobs selected there, the Fleet monitor its jobs of one server, and the Agent node, the Jobs folder and the palette every job. Refresh History and
 * Delete History act on the viewer whose header runs them, else the active document. The Error Logs folder's and its logs' View Agent Log
 * (AG-5b) opens the viewer on that log (Current from the folder) with no job checked, and their Recycle opens it on Current with Recycle's
 * confirmation; Recycle from the palette or the viewer's header asks in the viewer it runs on.
 */
export function agentContribution({ commands, jobActivity, fleetJobActivity, suspendSnapshots, notifications, logViewer, documents, connections, explorer, quickInput, jobDocuments, jobDiff, schedules, scripting, agentOverview }: Pick<Workbench, 'commands' | 'jobActivity' | 'fleetJobActivity' | 'suspendSnapshots' | 'notifications' | 'logViewer' | 'documents' | 'connections' | 'explorer' | 'quickInput' | 'jobDocuments' | 'jobDiff' | 'schedules' | 'agentOverview'> & Partial<Pick<Workbench, 'scripting'>>): Disposable {
  const live = (id: string | undefined) => id !== undefined && connections.isLiveSqlServer(id) ? id : undefined
  const target = (args?: CommandArgs): string | undefined => {
    const node = explorerNodeOf(args)
    if (node) return node.lost ? undefined : live(node.connectionId)
    return live(documents.active?.connectionId) ?? live(explorer.menuNode(explorer.getSnapshot().selected)?.connectionId)
  }
  // Each opened document takes the focus on its main control, so its keys work at once.
  const open = (connectionId: string) => {
    try { jobActivity.open(connectionId); documents.focusActive() } catch (error) { commands.reportError(error instanceof Error ? error.message : 'Job Activity Monitor could not open.') }
  }
  const openHistory = (connectionId: string, where: LogViewerOpen) => {
    try { logViewer.show(connectionId, where) } catch (error) { commands.reportError(error instanceof Error ? error.message : 'The Log File Viewer could not open.') }
  }
  /** The jobs picked in a monitor, or every job when none is picked or the palette is run with more than the viewer checks one by one. */
  const pickedJobs = (ids: readonly string[]): LogViewerOpen => ids.length && ids.length <= agentLimits.historyJobs ? { jobs: ids } : {}
  /** Which jobs View History checks: a job node's, else the jobs picked in the monitor (its tab given or active), else all. */
  const historyWhere = async (args?: CommandArgs): Promise<LogViewerOpen> => {
    const node = explorerNodeOf(args)
    if (node) return node.kind === 'agentJob' ? { jobName: node.label } : {}
    const monitor = monitorOf(args)
    const fleet = node || monitor ? undefined : fleetOf(args)
    const group = fleet && fleetJobActivity.selectedServer()
    if (group) return pickedJobs(group.jobs.map(job => job.jobId))
    // The rows a click just before selected (a right-click on another job) are read first.
    const selected = monitor ? await jobActivity.settledSelection(monitor) : []
    return pickedJobs(selected.map(job => job.id))
  }
  /** From a monitor's own bar and row menu (which name its tab), View History needs its selection: one job up to as many as the viewer
   *  checks. The palette keeps opening every job when none is selected. */
  const historyUnavailable = (args?: CommandArgs): string | undefined => {
    if (explorerNodeOf(args) || !args?.tabId) return undefined
    const id = monitorOf(args), fleet = id ? undefined : fleetOf(args)
    if (!id && !fleet) return undefined
    if (id && !jobActivity.isLive(id)) return 'Reconnect to the server to view its history.'
    const count = id ? jobActivity.selectedCount(id) : fleet!.selectedRows.length
    if (fleet && count > 0 && !fleetJobActivity.selectedServer()) return 'Select jobs from one server to view their history.'
    return count === 0 ? 'Select one or more jobs to view their history.' : count > agentLimits.historyJobs ? `Select at most ${agentLimits.historyJobs} jobs to view their history.` : undefined
  }
  const fleetFormUnavailable = (verb: AgentBulkFormVerb): string | undefined => {
    const count = fleetJobActivity.getSnapshot().selectedRows.length
    return bulkUnavailable(count, verb) ?? (fleetJobActivity.selectedServer() ? undefined : 'Select jobs from one server to change them.')
  }
  const viewerOf = (args?: CommandArgs): string | undefined => { const id = args?.tabId ?? documents.getSnapshot().activeId; return logViewer.get(id) ? id : undefined }
  /** The error log an Error Logs menu names: a log node's archive number, else Current (the folder). */
  const errorLogOf = (args?: CommandArgs): number => {
    const node = explorerNodeOf(args)
    const archive = (node?.kind === 'agentErrorLog' || node?.kind === 'serverErrorLog') && node.ref.type === 'object' ? Number(node.ref.object.name) : 0
    return Number.isInteger(archive) && archive >= 0 ? archive : 0
  }
  const monitorOf = (args?: CommandArgs): string | undefined => { const id = args?.tabId ?? documents.getSnapshot().activeId; return jobActivity.get(id) ? id : undefined }
  /** The Fleet monitor a command is run from: its bar's or row menu's tab, else the active one. */
  const fleetOf = (args?: CommandArgs) => explorerNodeOf(args) ? undefined : fleetJobActivity.get(args?.tabId ?? documents.getSnapshot().activeId)
  // Run from Job Activity Monitor, a one-job verb (Open, Create Job Like This) needs exactly one job selected there (AG-10, its row menu).
  // So it does from the Fleet monitor's bar and row menu, which name its tab; the palette there still asks for a server and a job.
  const oneInMonitor = (args?: CommandArgs): boolean => {
    const id = explorerNodeOf(args) ? undefined : monitorOf(args)
    if (id) return jobActivity.selectedCount(id) === 1
    const fleet = args?.tabId ? fleetOf(args) : undefined
    return !fleet || fleet.selectedRows.length === 1
  }
  /** Compare Job also takes two of the Fleet monitor's jobs, one against the other. */
  const comparableInMonitor = (args?: CommandArgs): boolean => oneInMonitor(args) || fleetOf(args)?.selectedRows.length === 2
  /** The one job selected in the Fleet monitor, on its own server's connection. */
  const oneInFleet = (args?: CommandArgs) => { const rows = fleetOf(args)?.selectedRows; return rows?.length === 1 ? rows[0] : undefined }
  // The job document (AG-6a): Open Job and New Job on a server picked as Job Activity Monitor's is, and the document's verbs on the
  // job document whose header runs them, else the active one.
  const withServer = (args: CommandArgs | undefined, title: string, then: (connectionId: string) => void) => {
    const connectionId = target(args)
    if (connectionId) return then(connectionId)
    const choices = connections.liveSqlServer()
    if (choices.length === 1) return then(choices[0].id)
    if (!choices.length) { commands.reportError('Connect to a SQL Server first.'); return }
    quickInput.show({ ariaLabel: title, placeholder: 'Select a server', noun: 'servers', items: serverItems(choices), onDidAccept: item => then(item.id) })
  }
  const engineOf = (id: string | undefined) => {
    const item = id ? connections.getSnapshot().find(connection => connection.id === id) : undefined
    return item ? serverEngineOf(item.engineEdition) : undefined
  }
  const liveNonCloud = () => connections.liveSqlServer().filter(connection => serverEngineOf(connection.engineEdition) !== 'cloud')
  const liveBox = () => connections.liveSqlServer().filter(connection => serverEngineOf(connection.engineEdition) === 'box')
  const withFilteredServer = (
    args: CommandArgs | undefined,
    title: string,
    accepts: (engine: ReturnType<typeof serverEngineOf>) => boolean,
    choicesOf: () => ReturnType<typeof connections.liveSqlServer>,
    refused: string,
    then: (connectionId: string) => void
  ) => {
    const node = explorerNodeOf(args)
    if (node) {
      if (node.lost || !connections.isLiveSqlServer(node.connectionId)) return
      const engine = node.engine ?? engineOf(node.connectionId)
      if (engine && !accepts(engine)) { commands.reportError(refused); return }
      return then(node.connectionId)
    }
    const preferred = target(args)
    const preferredEngine = engineOf(preferred)
    if (preferred && preferredEngine && accepts(preferredEngine)) return then(preferred)
    const choices = choicesOf()
    if (choices.length === 1) return then(choices[0].id)
    if (!choices.length) { commands.reportError(connections.liveSqlServer().length > 0 ? refused : 'Connect to a SQL Server first.'); return }
    quickInput.show({ ariaLabel: title, placeholder: 'Select a server', noun: 'servers', items: serverItems(choices), onDidAccept: item => then(item.id) })
  }
  const report = (run: () => void, fallback: string) => { try { run(); documents.focusActive() } catch (error) { commands.reportError(error instanceof Error ? error.message : fallback) } }
  const openJob = (connectionId: string, name: string) => report(() => jobDocuments.openJob(connectionId, name), 'The job could not be opened.')
  const pickJob = (connectionId: string) => quickInput.show({
    ariaLabel: 'Open Job', placeholder: 'Select a job', noun: 'jobs',
    items: async signal => (await jobDocuments.jobNames(connectionId, signal)).map(name => ({ id: name, label: name, icon: 'agent-job' as const })),
    onDidAccept: item => openJob(connectionId, item.id)
  })
  const jobOf = (args?: CommandArgs): string | undefined => { const id = args?.tabId ?? documents.getSnapshot().activeId; return jobDocuments.get(id) ? id : undefined }
  const onJob = (when: (id: string) => boolean, run: (id: string, args?: CommandArgs) => unknown) => ({
    when: (args?: CommandArgs) => { const id = jobOf(args); return !!id && when(id) },
    run: async (args?: CommandArgs) => { const id = jobOf(args); if (id && when(id)) await run(id, args) }
  })
  // A Steps › Flow step menu's step (right-click selected it), else the step the job document's list or graph stands on (Enter and Delete on the graph).
  const stepOf = (args?: CommandArgs): { readonly id: string; readonly key: string } | undefined => {
    const menu = agentStepOf(args)
    if (menu) return jobDocuments.get(menu.tabId)?.draft?.steps.steps.some(step => step.key === menu.key) ? { id: menu.tabId, key: menu.key } : undefined
    const id = jobOf(args), key = id ? jobDocuments.flowStep(id)?.key : undefined
    return id && key ? { id, key } : undefined
  }
  const onStep = (when: (id: string, key: string, args?: CommandArgs) => boolean, run: (id: string, key: string, args?: CommandArgs) => unknown) => ({
    when: (args?: CommandArgs) => { const step = stepOf(args); return !!step && when(step.id, step.key, args) },
    run: async (args?: CommandArgs) => { const step = stepOf(args); if (step && when(step.id, step.key, args)) await run(step.id, step.key, args) }
  })
  // macOS's pickers for On success…, On failure… and Add step after… (and a Flow port dropped on empty space): the submenus' lists.
  const pickAction = (which: 'success' | 'fail') => onStep(id => jobDocuments.canEditSteps(id), (id, key, args) => {
    const draft = jobDocuments.get(id)?.draft?.steps
    if (!draft) return
    const choices = stepActionChoices(draft, key, which), at = draft.steps.findIndex(step => step.key === key) + 1
    const title = `Step ${at}: ${which === 'success' ? 'On Success' : 'On Failure'}`
    quickInput.show({
      ariaLabel: title, title, placeholder: 'Select what the step does next', noun: 'actions', sort: 'none', ...args?.anchor ? { anchor: args.anchor } : {},
      items: choices.map(choice => ({ id: choice.id, label: choice.label, ...choice.checked ? { description: 'Current' } : {} })),
      onDidAccept: item => { const choice = choices.find(entry => entry.id === item.id); if (choice) jobDocuments.setStepAction(id, key, which, choice.action, choice.target) }
    })
  })
  // The Schedules document (AG-6c): Manage Schedules and New Schedule… on a server picked as New Job's is; its verbs on the Schedules
  // document whose toolbar runs them, else the active one.
  const schedulesOf = (args?: CommandArgs): string | undefined => { const id = args?.tabId ?? documents.getSnapshot().activeId; return schedules.get(id) ? id : undefined }
  const onSchedules = (when: (id: string) => boolean, run: (id: string) => unknown) => ({
    when: (args?: CommandArgs) => { const id = schedulesOf(args); return !!id && when(id) },
    run: async (args?: CommandArgs) => { const id = schedulesOf(args); if (id && when(id)) await run(id) }
  })
  // The Agent overview (AG-15): on a server picked as Job Activity Monitor's is; Check again on the overview whose header runs it, else the active one.
  const overviewOf = (args?: CommandArgs): string | undefined => { const id = args?.tabId ?? documents.getSnapshot().activeId; return agentOverview.get(id) ? id : undefined }
  const registrations = [
    commands.register('agent.overview', {
      when: args => { const node = explorerNodeOf(args); return !node || (!node.lost && connections.isLiveSqlServer(node.connectionId)) },
      run: args => withServer(args, 'Agent Overview', connectionId => report(() => agentOverview.open(connectionId), 'The Agent overview could not open.'))
    }),
    commands.register('agent.refreshOverview', {
      when: args => { const id = overviewOf(args); return !!id && agentOverview.isLive(id) },
      run: args => { const id = overviewOf(args); if (id) agentOverview.refresh(id) }
    }),
    commands.register('agent.schedules', {
      when: args => { const node = explorerNodeOf(args); return !node || (!node.lost && connections.isLiveSqlServer(node.connectionId)) },
      run: args => withServer(args, 'Manage Schedules', connectionId => report(() => schedules.open(connectionId), 'The Schedules document could not open.'))
    }),
    commands.register('agent.newSchedule', {
      when: args => { const node = explorerNodeOf(args); return !node || (!node.lost && connections.isLiveSqlServer(node.connectionId)) },
      run: args => withServer(args, 'New Schedule', connectionId => report(() => schedules.open(connectionId, true), 'New Schedule could not open.'))
    }),
    commands.register('agentSchedules.save', onSchedules(id => schedules.canSaveAll(id), id => schedules.save(id))),
    commands.register('agentSchedules.refresh', onSchedules(id => schedules.canRefresh(id), id => schedules.refresh(id))),
    commands.register('agentSchedules.delete', onSchedules(id => schedules.canDelete(id), id => schedules.askDelete(id))),
    commands.register('agent.jobActivity', {
      when: args => { const node = explorerNodeOf(args); return !node || (!node.lost && connections.isLiveSqlServer(node.connectionId)) },
      run: args => {
        const connectionId = target(args)
        if (connectionId) return open(connectionId)
        const choices = connections.liveSqlServer()
        if (choices.length === 1) return open(choices[0].id)
        if (!choices.length) { commands.reportError('Connect to a SQL Server first.'); return }
        quickInput.show({ ariaLabel: 'Job Activity Monitor', placeholder: 'Select a server', noun: 'servers', items: serverItems(choices), onDidAccept: item => open(item.id) })
      }
    }),
    commands.register('agent.fleetJobActivity', {
      when: args => {
        const node = explorerNodeOf(args)
        if (node) {
          const multi = explorer.multiSelectedTargets()
          if (multi.length >= 2) {
            return multi.some(item => {
              const conn = connections.get(item.connectionId)
              return !!conn && isFleetEligibleConnection(conn)
            })
          }
          const conn = connections.get(node.connectionId)
          return !node.lost && !!conn && isFleetEligibleConnection(conn)
        }
        return connections.live().some(isFleetEligibleConnection)
      },
      unavailable: args => {
        const node = explorerNodeOf(args)
        if (node) {
          const multi = explorer.multiSelectedTargets()
          if (multi.length >= 2) {
            const anyEligible = multi.some(item => {
              const conn = connections.get(item.connectionId)
              return !!conn && isFleetEligibleConnection(conn)
            })
            if (!anyEligible) return 'None of the selected servers support SQL Server Agent (Express, Azure SQL Database, and BigQuery do not run Agent).'
          } else {
            const conn = connections.get(node.connectionId)
            if (node.lost || !conn || !isFleetEligibleConnection(conn)) {
              return 'This server does not support SQL Server Agent (Express, Azure SQL Database, and BigQuery do not run Agent).'
            }
          }
        }
        return connections.live().some(isFleetEligibleConnection)
          ? undefined
          : 'Connect to one or more Agent-capable SQL Servers (Standard, Enterprise, Developer, or Managed Instance) first.'
      },
      run: args => {
        const node = explorerNodeOf(args)
        if (node) {
          const multi = explorer.multiSelectedTargets()
          if (multi.length >= 2) {
            const eligibleIds = multi
              .map(item => connections.get(item.connectionId))
              .filter((conn): conn is NonNullable<typeof conn> => !!conn && isFleetEligibleConnection(conn))
              .map(conn => conn.id)
            if (eligibleIds.length === 0) {
              commands.reportError('None of the selected servers support SQL Server Agent (Express, Azure SQL Database, and BigQuery do not run Agent).')
              return
            }
            report(() => fleetJobActivity.open({ connectionIds: eligibleIds }), 'Fleet Job Activity Monitor could not open.')
            return
          }
        }
        if (!connections.live().some(isFleetEligibleConnection)) {
          commands.reportError('Connect to one or more Agent-capable SQL Servers first.')
          return
        }
        report(() => fleetJobActivity.open(), 'Fleet Job Activity Monitor could not open.')
      }
    }),
    commands.register('agent.refreshFleetJobs', {
      when: args => { const id = args?.tabId ?? documents.getSnapshot().activeId; return !!fleetJobActivity.get(id) },
      run: () => fleetJobActivity.refreshAll()
    }),
    commands.register('agent.suspendJobs', {
      when: args => { const id = monitorOf(args); return id ? jobActivity.canBulk(id, 'disable') : !!fleetOf(args) && !fleetJobActivity.suspendUnavailable() },
      unavailable: args => { const id = monitorOf(args); return id ? jobActivity.bulkUnavailable(id, 'disable') : fleetOf(args) ? fleetJobActivity.suspendUnavailable() : undefined },
      run: args => { const id = monitorOf(args); if (id) return jobActivity.askSuspend(id); if (fleetOf(args)) fleetJobActivity.askSuspend() }
    }),
    commands.register('agent.manageSuspendSnapshots', {
      run: async () => {
        const ok = await suspendSnapshots.ensureLoaded()
        if (!ok) {
          commands.reportError(suspendSnapshots.getSnapshot().unreadable ?? 'Agent suspend snapshots could not be loaded.')
          return
        }
        const list = suspendSnapshots.getSnapshot().snapshots
        if (list.length === 0) {
          notifications.notify({ severity: 'info', message: 'No active Maintenance Suspend snapshots.' })
          return
        }
        const matchConn = (snapshot: typeof list[number]) => connections.liveSqlServer().find(conn =>
          snapshotMatchesServer(snapshot, { server: conn.server, targetId: conn.targetId })
        )
        quickInput.show({
          ariaLabel: 'Maintenance Suspend Snapshots',
          title: 'Maintenance Suspend Snapshots',
          placeholder: 'Select a snapshot to restore or dismiss',
          noun: 'snapshots',
          items: list.map(snap => {
            const conn = matchConn(snap)
            const serverName = conn?.displayName || conn?.server || snapshotServerDisplay(snap)
            const count = snap.originallyEnabledJobIds.length
            return {
              id: snap.id,
              label: `${snap.label} (${count} ${count === 1 ? 'job' : 'jobs'})`,
              description: `${serverName} · ${conn ? 'Connected' : 'Disconnected'}`,
              icon: 'warning' as const
            }
          }),
          onDidAccept: picked => {
            const targetSnap = suspendSnapshots.getSnapshot().snapshots.find(item => item.id === picked.id)
            if (!targetSnap) return
            const conn = matchConn(targetSnap)
            const actions: { id: 'open' | 'dismiss'; label: string; description: string }[] = []
            if (conn) {
              actions.push({ id: 'open', label: 'Open Job Activity Monitor to Restore…', description: `Review live diff and restore on ${conn.displayName || conn.server}` })
            }
            actions.push({ id: 'dismiss', label: 'Dismiss Snapshot', description: 'Remove snapshot without re-enabling jobs' })
            quickInput.show({
              ariaLabel: targetSnap.label,
              title: `${targetSnap.label} — ${conn?.displayName || conn?.server || snapshotServerDisplay(targetSnap)}`,
              placeholder: 'Choose an action',
              noun: 'actions',
              sort: 'none',
              items: actions,
              onDidAccept: async action => {
                if (action.id === 'open' && conn) {
                  open(conn.id)
                  return
                }
                if (action.id === 'dismiss') {
                  const removed = await suspendSnapshots.remove(targetSnap.id)
                  if (!removed.ok) notifications.notify({ severity: 'error', message: removed.error })
                  else notifications.notify({ severity: 'info', message: `Dismissed maintenance snapshot "${targetSnap.label}".` })
                }
              }
            })
          }
        })
      }
    }),
    commands.register('agent.viewHistory', {
      when: args => { const node = explorerNodeOf(args); return (!node || (!node.lost && connections.isLiveSqlServer(node.connectionId))) && !historyUnavailable(args) },
      unavailable: historyUnavailable,
      run: async args => {
        const where = await historyWhere(args)
        const connectionId = (monitorOf(args) || !fleetOf(args) ? undefined : fleetJobActivity.selectedServer()?.connectionId) ?? target(args)
        if (connectionId) return openHistory(connectionId, where)
        const choices = connections.liveSqlServer()
        if (choices.length === 1) return openHistory(choices[0].id, where)
        if (!choices.length) { commands.reportError('Connect to a SQL Server first.'); return }
        quickInput.show({ ariaLabel: 'View History', placeholder: 'Select a server', noun: 'servers', items: serverItems(choices), onDidAccept: item => openHistory(item.id, where) })
      }
    }),
    commands.register('agent.viewAgentLog', {
      when: args => { const node = explorerNodeOf(args); return !node || (!node.lost && connections.isLiveSqlServer(node.connectionId)) },
      run: args => withServer(args, 'View Agent Log', connectionId => openHistory(connectionId, { errorLog: errorLogOf(args) }))
    }),
    commands.register('agent.recycleErrorLog', {
      when: args => {
        const node = explorerNodeOf(args)
        if (node) return !node.lost && node.engine === 'box' && connections.isLiveSqlServer(node.connectionId)
        const id = viewerOf(args)
        return id ? logViewer.canRecycle(id) : connections.liveSqlServer().length > 0
      },
      unavailable: args => { const id = explorerNodeOf(args) ? undefined : viewerOf(args); return id ? logViewer.recycleUnavailable(id) : undefined },
      run: args => {
        const id = explorerNodeOf(args) ? undefined : viewerOf(args)
        if (id) return logViewer.askRecycle(id)
        withServer(args, 'Recycle Agent Error Log', connectionId => openHistory(connectionId, { errorLog: 0, recycle: true }))
      }
    }),
    commands.register('server.viewErrorLog', {
      when: args => {
        const node = explorerNodeOf(args)
        if (node) return !node.lost && node.engine !== 'cloud' && connections.isLiveSqlServer(node.connectionId)
        return liveNonCloud().length > 0
      },
      run: args => withFilteredServer(args, 'View SQL Server Log', engine => engine !== 'cloud', liveNonCloud,
        'SQL Server error logs are not available on Azure SQL Database.',
        connectionId => openHistory(connectionId, { serverLog: errorLogOf(args) }))
    }),
    commands.register('server.recycleErrorLog', {
      when: args => {
        const node = explorerNodeOf(args)
        if (node) return !node.lost && node.engine === 'box' && connections.isLiveSqlServer(node.connectionId)
        const id = viewerOf(args)
        return id ? logViewer.canServerRecycle(id) : liveBox().length > 0
      },
      unavailable: args => { const id = explorerNodeOf(args) ? undefined : viewerOf(args); return id ? logViewer.serverRecycleUnavailable(id) : undefined },
      run: args => {
        const id = explorerNodeOf(args) ? undefined : viewerOf(args)
        if (id) return logViewer.askServerRecycle(id)
        withFilteredServer(args, 'Recycle SQL Server Error Log', engine => engine === 'box', liveBox,
          'Recycle SQL Server Error Log is available only on box SQL Server.',
          connectionId => openHistory(connectionId, { serverLog: 0, recycleServer: true }))
      }
    }),
    commands.register('agent.refreshHistory', {
      when: args => { const id = viewerOf(args); return !!id && logViewer.isLive(id) },
      run: args => { const id = viewerOf(args); if (id) logViewer.refresh(id) }
    }),
    commands.register('agent.deleteHistory', {
      when: args => { const id = viewerOf(args); return !!id && logViewer.canDelete(id) },
      unavailable: args => { const id = viewerOf(args); return id ? logViewer.deleteUnavailable(id) : undefined },
      run: args => { const id = viewerOf(args); if (id) logViewer.askDelete(id) }
    }),
    commands.register('agent.refreshJobs', {
      when: args => { const id = monitorOf(args); return !!id && jobActivity.isLive(id) },
      run: args => { const id = monitorOf(args); if (id) jobActivity.refresh(id) }
    }),
    ...agentBulkVerbs.map(verb => commands.register(agentBulkCommands[verb], {
      when: args => { const id = monitorOf(args); return id ? jobActivity.canBulk(id) : !!fleetOf(args) && !fleetJobActivity.bulkUnavailable(verb) },
      unavailable: args => { const id = monitorOf(args); return id ? jobActivity.bulkUnavailable(id) : fleetOf(args) ? fleetJobActivity.bulkUnavailable(verb) : undefined },
      run: async args => { const id = monitorOf(args); if (id) await jobActivity.runBulk(id, verb); else if (fleetOf(args)) await fleetJobActivity.askBulk(verb) }
    })),
    // AG-3b: Change owner and Attach schedule open their form for the selected jobs.
    ...agentBulkFormVerbs.map(verb => commands.register(agentBulkCommands[verb], {
      when: args => { const id = monitorOf(args); return id ? jobActivity.canBulk(id, verb) : !!fleetOf(args) && !fleetFormUnavailable(verb) },
      unavailable: args => { const id = monitorOf(args); return id ? jobActivity.bulkUnavailable(id, verb) : fleetOf(args) ? fleetFormUnavailable(verb) : undefined },
      run: async args => {
        const id = monitorOf(args)
        if (id) { await jobActivity.openForm(id, verb); return }
        // From the Fleet monitor, as from Object Explorer: the form opens in the Job Activity Monitor of the jobs' server.
        const group = fleetOf(args) ? fleetJobActivity.selectedServer() : undefined
        if (!group) return
        try {
          const opened = jobActivity.open(group.connectionId)
          documents.focusActive()
          const refused = await jobActivity.openForm(opened, verb, group.jobs.map(fleetSelectedJob))
          if (refused) commands.reportError(refused)
        } catch (error) { commands.reportError(error instanceof Error ? error.message : 'Job Activity Monitor could not open.') }
      }
    }))
    ,
    commands.register('agent.openJob', {
      when: args => { const node = explorerNodeOf(args); return (!node || (!node.lost && connections.isLiveSqlServer(node.connectionId))) && oneInMonitor(args) },
      unavailable: args => oneInMonitor(args) ? undefined : 'Select one job to open it.',
      run: async args => {
        // From Job Activity Monitor (its Open, a double-click or Enter): the one job selected there.
        const monitor = monitorOf(args)
        if (monitor) {
          // Enter in the Last run grid below the list is about a history row, not the job.
          if (typeof document !== 'undefined' && windows.activeElement()?.closest('[data-live-table]:not([data-live-table="0"])')) return
          const selected = await jobActivity.settledSelection(monitor)
          const state = jobActivity.get(monitor), job = selected.length === 1 ? selected[0] : undefined
          if (!state?.connectionId || !job) { commands.reportError('Select one job to open it.'); return }
          return openJob(state.connectionId, job.name)
        }
        const picked = oneInFleet(args)
        if (picked) return openJob(picked.connectionId, picked.name)
        const node = explorerNodeOf(args)
        if (node?.ref.type === 'object' && node.ref.object.kind === 'agentJob' && node.ref.object.name !== undefined) return openJob(node.connectionId, node.ref.object.name)
        withServer(args, 'Open Job', pickJob)
      }
    }),
    // Script Job as CREATE (AG-10, the monitor's row menu): the one job selected there, through Object Explorer's Script As (ScriptingService), which
    // need not have loaded the job's node; it opens a new query window, as Script Job as › CREATE To › New Query Editor Window does.
    commands.register('agent.scriptJob', {
      when: args => { const id = monitorOf(args), state = id ? jobActivity.get(id) : undefined; if (!id && fleetOf(args)) { const picked = oneInFleet(args); return !!scripting && !!picked && connections.isLiveSqlServer(picked.connectionId) } return !!scripting && !!state?.connectionId && connections.isLiveSqlServer(state.connectionId) && !!id && jobActivity.selectedCount(id) === 1 },
      unavailable: args => { const id = monitorOf(args), state = id ? jobActivity.get(id) : undefined; return (id ? state && jobActivity.selectedCount(id) !== 1 : fleetOf(args) && !oneInFleet(args)) ? 'Select one job to script it.' : undefined },
      run: async args => {
        const monitor = monitorOf(args), picked = monitor ? undefined : oneInFleet(args)
        if (picked && scripting) { await scripting.run('create', 'newQuery', explorer.objectNode(picked.connectionId, { kind: 'agentJob', name: picked.name }, picked.name)); return }
        if (!monitor || !scripting) return
        const selected = await jobActivity.settledSelection(monitor)
        const state = jobActivity.get(monitor), job = selected.length === 1 ? selected[0] : undefined
        if (!state?.connectionId || !job) { commands.reportError('Select one job to script it.'); return }
        await scripting.run('create', 'newQuery', explorer.objectNode(state.connectionId, { kind: 'agentJob', name: job.name }, job.name))
      }
    }),
    ...(['agent.newJob', 'agent.newJobOnAgent'] as const).map(id => commands.register(id, {
      when: args => { const node = explorerNodeOf(args); return !node || (!node.lost && connections.isLiveSqlServer(node.connectionId)) },
      run: args => withServer(args, 'New Job', connectionId => report(() => jobDocuments.newJob(connectionId), 'New Job could not open.'))
    })),
    // Create Job Like This (AG-6e): the job of the menu's node, of Job Activity Monitor's one selected row, or of the active job document;
    // else the palette asks for a server and a job.
    commands.register('agent.createJobLike', {
      when: args => { const node = explorerNodeOf(args); return (!node || (!node.lost && connections.isLiveSqlServer(node.connectionId))) && oneInMonitor(args) },
      unavailable: args => oneInMonitor(args) ? undefined : 'Select one job to create a job like it.',
      run: async args => {
        const like = (connectionId: string, name: string) => report(() => jobDocuments.createLike(connectionId, name), 'Create Job Like This could not open.')
        // A job's menu names its job, whichever document is active.
        const node = explorerNodeOf(args)
        if (node?.ref.type === 'object' && node.ref.object.kind === 'agentJob' && node.ref.object.name !== undefined) return like(node.connectionId, node.ref.object.name)
        const monitor = node ? undefined : monitorOf(args)
        if (monitor) {
          const selected = await jobActivity.settledSelection(monitor)
          const state = jobActivity.get(monitor), job = selected.length === 1 ? selected[0] : undefined
          if (!state?.connectionId || !job) { commands.reportError('Select one job to create a job like it.'); return }
          return like(state.connectionId, job.name)
        }
        const picked = oneInFleet(args)
        if (picked) return like(picked.connectionId, picked.name)
        const open = jobOf(args), job = open ? jobDocuments.get(open)?.model?.job : undefined, openConnection = open ? jobDocuments.connectionId(open) : undefined
        if (job && openConnection && connections.isLiveSqlServer(openConnection)) return like(openConnection, job.name)
        withServer(args, 'Create Job Like This', connectionId => quickInput.show({
          ariaLabel: 'Create Job Like This', placeholder: 'Select the job to copy', noun: 'jobs',
          items: async signal => (await jobDocuments.jobNames(connectionId, signal)).map(name => ({ id: name, label: name, icon: 'agent-job' as const })),
          onDidAccept: item => like(connectionId, item.id)
        }))
      }
    }),
    // Cross-Server Job Compare (QOL-20): Object Explorer job node, Job Activity Monitor, Fleet JAM (1 or 2 jobs), active Job document, or palette.
    commands.register('agent.compareJob', {
      when: args => {
        const node = explorerNodeOf(args)
        if (node) {
          const conn = connections.get(node.connectionId)
          return !node.lost && !!conn && isFleetEligibleConnection(conn)
        }
        if (monitorOf(args)) return oneInMonitor(args)
        if (!comparableInMonitor(args)) return false
        return connections.live().some(isFleetEligibleConnection)
      },
      unavailable: args => {
        if (!comparableInMonitor(args)) return monitorOf(args) ? 'Select one job to compare it across servers.' : 'Select one job to compare across servers, or two to compare with each other.'
        if (!connections.live().some(isFleetEligibleConnection)) return 'Connect to an Agent-capable SQL Server first.'
        return undefined
      },
      run: async args => {
        const node = explorerNodeOf(args)
        if (node?.ref.type === 'object' && node.ref.object.kind === 'agentJob' && node.ref.object.name !== undefined) {
          jobDiff.pickAndCompare({ connectionId: node.connectionId, jobName: node.ref.object.name })
          return
        }
        const monitor = node ? undefined : monitorOf(args)
        if (monitor) {
          const selected = await jobActivity.settledSelection(monitor)
          const state = jobActivity.get(monitor), job = selected.length === 1 ? selected[0] : undefined
          if (!state?.connectionId || !job) { commands.reportError('Select one job to compare it across servers.'); return }
          jobDiff.pickAndCompare({ connectionId: state.connectionId, jobName: job.name })
          return
        }
        const fleet = fleetOf(args)
        if (fleet) {
          if (fleet.selectedRows.length === 2) {
            const [first, second] = fleet.selectedRows
            report(() => jobDiff.openDiff(
              { connectionId: first!.connectionId, jobName: first!.name },
              { connectionId: second!.connectionId, jobName: second!.name }
            ), 'Job comparison could not open.')
            return
          }
          if (fleet.selectedRows.length === 1) {
            const picked = fleet.selectedRows[0]!
            jobDiff.pickAndCompare({ connectionId: picked.connectionId, jobName: picked.name })
            return
          }
        }
        const open = jobOf(args), openState = open ? jobDocuments.get(open) : undefined, openConnection = open ? jobDocuments.connectionId(open) : undefined
        if (openState?.model?.job && openConnection && connections.isLiveSqlServer(openConnection)) {
          jobDiff.pickAndCompare({ connectionId: openConnection, jobName: openState.model.job.name })
          return
        }
        const eligible = jobDiff.eligibleConnections()
        if (eligible.length === 0) { commands.reportError('Connect to an Agent-capable SQL Server first.'); return }
        const pickSourceJob = (connectionId: string) => quickInput.show({
          ariaLabel: 'Compare Job Across Servers',
          title: 'Select Source Job to Compare',
          placeholder: 'Select the job to compare',
          noun: 'jobs',
          items: async signal => (await jobDocuments.jobNames(connectionId, signal)).map(name => ({ id: name, label: name, icon: 'agent-job' as const })),
          onDidAccept: item => jobDiff.pickAndCompare({ connectionId, jobName: item.id })
        })
        if (eligible.length === 1) { pickSourceJob(eligible[0]!.id); return }
        quickInput.show({
          ariaLabel: 'Select Source Server for Job Comparison',
          title: 'Select Source Server',
          placeholder: 'Select an Agent-capable server',
          noun: 'servers',
          items: serverItems(eligible),
          onDidAccept: item => pickSourceJob(item.id)
        })
      }
    }),
    // Copy Job to Server (QOL-20): opens a New Job draft bound to a destination Agent server with Destination Preflight.
    commands.register('agent.copyJobToServer', {
      when: args => {
        const node = explorerNodeOf(args)
        if (node) {
          const conn = connections.get(node.connectionId)
          return !node.lost && !!conn && isFleetEligibleConnection(conn)
        }
        if (monitorOf(args)) return oneInMonitor(args)
        if (!oneInMonitor(args)) return false
        return connections.live().some(isFleetEligibleConnection)
      },
      unavailable: args => {
        if (!oneInMonitor(args)) return 'Select one job to copy to another server.'
        if (!connections.live().some(isFleetEligibleConnection)) return 'Connect to an Agent-capable SQL Server first.'
        return undefined
      },
      run: async args => {
        const pickDestination = (sourceConnectionId: string, sourceJobName: string, preloadedModel?: ReturnType<typeof jobDocuments.get> extends infer S ? S extends { model?: infer M } ? M : never : never) => {
          const eligible = jobDiff.eligibleConnections()
          const otherServers = eligible.filter(conn => conn.id !== sourceConnectionId)
          const choices = otherServers.length > 0 ? otherServers : eligible
          if (choices.length === 0) {
            commands.reportError('Connect to a destination Agent-capable SQL Server first.')
            return
          }
          quickInput.show({
            ariaLabel: `Copy ${sourceJobName} to Destination Server`,
            title: `Copy "${sourceJobName}" to Server…`,
            placeholder: otherServers.length > 0 ? 'Select the destination SQL Server' : 'No other Agent server connected — select destination server',
            noun: 'servers',
            items: serverItems(choices),
            onDidAccept: dest => report(() => jobDocuments.promoteJob(sourceConnectionId, sourceJobName, dest.id, preloadedModel), 'Copy Job to Server could not open.')
          })
        }

        const node = explorerNodeOf(args)
        if (node?.ref.type === 'object' && node.ref.object.kind === 'agentJob' && node.ref.object.name !== undefined) {
          pickDestination(node.connectionId, node.ref.object.name)
          return
        }
        const monitor = node ? undefined : monitorOf(args)
        if (monitor) {
          const selected = await jobActivity.settledSelection(monitor)
          const state = jobActivity.get(monitor), job = selected.length === 1 ? selected[0] : undefined
          if (!state?.connectionId || !job) { commands.reportError('Select one job to copy to another server.'); return }
          pickDestination(state.connectionId, job.name)
          return
        }
        const picked = oneInFleet(args)
        if (picked) {
          pickDestination(picked.connectionId, picked.name)
          return
        }
        const open = jobOf(args), openState = open ? jobDocuments.get(open) : undefined, openConnection = open ? jobDocuments.connectionId(open) : undefined
        if (openState?.model?.job && openConnection && connections.isLiveSqlServer(openConnection)) {
          pickDestination(openConnection, openState.model.job.name, openState.model)
          return
        }
        const eligible = jobDiff.eligibleConnections()
        if (eligible.length === 0) { commands.reportError('Connect to an Agent-capable SQL Server first.'); return }
        const pickSourceJob = (connectionId: string) => quickInput.show({
          ariaLabel: 'Copy Job to Server',
          title: 'Select Source Job to Copy',
          placeholder: 'Select the job to copy',
          noun: 'jobs',
          items: async signal => (await jobDocuments.jobNames(connectionId, signal)).map(name => ({ id: name, label: name, icon: 'agent-job' as const })),
          onDidAccept: item => pickDestination(connectionId, item.id)
        })
        if (eligible.length === 1) { pickSourceJob(eligible[0]!.id); return }
        quickInput.show({
          ariaLabel: 'Select Source Server for Copy Job to Server',
          title: 'Select Source Server',
          placeholder: 'Select an Agent-capable server',
          noun: 'servers',
          items: serverItems(eligible),
          onDidAccept: item => pickSourceJob(item.id)
        })
      }
    }),
    commands.register('agentJob.save', onJob(id => jobDocuments.canSave(id), id => jobDocuments.save(id))),
    commands.register('agentJob.start', onJob(id => jobDocuments.canStart(id), id => jobDocuments.start(id))),
    commands.register('agentJob.startAtStep', onJob(id => jobDocuments.canStart(id) && jobDocuments.steps(id).length > 0, (id, args) => {
      const steps = jobDocuments.steps(id)
      quickInput.show({
        ariaLabel: 'Start Once at Step', title: 'Start Once at Step', placeholder: 'Select the step to start at (the Start step is not changed)', noun: 'steps', sort: 'none',
        items: steps.map(step => ({ id: String(step.id), label: `${step.id}. ${step.name}`, description: step.subsystem })), ...args?.anchor ? { anchor: args.anchor } : {},
        onDidAccept: item => { const step = steps.find(entry => String(entry.id) === item.id); if (step) void jobDocuments.start(id, step.name) }
      })
    })),
    commands.register('agentJob.stop', onJob(id => jobDocuments.canStop(id), id => jobDocuments.stop(id))),
    commands.register('agentJob.reload', onJob(id => jobDocuments.canReload(id), id => jobDocuments.reload(id))),
    commands.register('agentJob.moveStepUp', onStep((id, key) => jobDocuments.canMoveStep(id, key, -1), (id, key) => jobDocuments.moveStepBy(id, key, -1))),
    commands.register('agentJob.moveStepDown', onStep((id, key) => jobDocuments.canMoveStep(id, key, 1), (id, key) => jobDocuments.moveStepBy(id, key, 1))),
    commands.register('agentJob.editStep', onStep(() => true, (id, key) => jobDocuments.openStepEditor(id, key))),
    commands.register('agentJob.startAtThisStep', onStep((id, key) => jobDocuments.canStartAtStep(id, key), (id, key) => jobDocuments.startAtStep(id, key))),
    commands.register('agentJob.makeStartStep', onStep((id, key) => jobDocuments.canEditSteps(id) && jobDocuments.get(id)?.draft?.steps.startKey !== key, (id, key) => jobDocuments.setStartStep(id, key))),
    commands.register('agentJob.setStepAction', onStep((id, _key, args) => jobDocuments.canEditSteps(id) && !!args?.agentStep?.which && !!args.agentStep.action, (id, key, args) => {
      const choice = args!.agentStep!
      jobDocuments.setStepAction(id, key, choice.which!, choice.action!, choice.target)
    })),
    commands.register('agentJob.pickStepOnSuccess', pickAction('success')),
    commands.register('agentJob.pickStepOnFailure', pickAction('fail')),
    commands.register('agentJob.addStepAfter', onStep((id, _key, args) => jobDocuments.canAddStep(id) && !!args?.agentStep?.subsystem, (id, key, args) => jobDocuments.addStepAfter(id, key, args!.agentStep!.subsystem!))),
    commands.register('agentJob.pickStepToAdd', onStep(id => jobDocuments.canAddStep(id), (id, key, args) => {
      const at = (jobDocuments.get(id)?.draft?.steps.steps.findIndex(step => step.key === key) ?? 0) + 1
      quickInput.show({
        ariaLabel: `Add a Step After Step ${at}`, title: `Add a Step After Step ${at}`, placeholder: 'Select the type of the new step', noun: 'step types', sort: 'none', ...args?.anchor ? { anchor: args.anchor } : {},
        items: jobDocuments.stepTypes(id).map(subsystem => ({ id: subsystem, label: stepTypeShort(subsystem) })),
        onDidAccept: item => jobDocuments.addStepAfter(id, key, item.id)
      })
    })),
    commands.register('agentJob.deleteStep', onStep(id => jobDocuments.canEditSteps(id), (id, key) => jobDocuments.deleteStepOf(id, key)))
  ]
  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}
