import { useEffect, useRef, type RefObject } from 'react'
import type { SsisPaneId } from '../../../shared/ssis-studio/layouts'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import type { WorkspaceShellHandle } from '../dock/DockShell'
import { getSsisCanvasController } from './canvas/canvas-registry'
import type { PackageSubTab, SsisPackageNavigationRequest } from './canvas/PackageDesignerTab'
import {
  activeWorkspacesFromSnapshot,
  allProjectsOf,
  sharedScriptForNodeKey,
  sharedScriptOpenRequest,
  solutionForPackage,
  solutionForProject,
  solutionKeyOf
} from './services/workspace-collection'
import { ssisPackageDocId } from './SsisDocumentService'

export interface SsisDocumentSyncOptions {
  readonly outerShellRef: RefObject<WorkspaceShellHandle<SsisPaneId> | null>
  readonly openConnections: (projectId?: string, solutionId?: string) => void
  readonly openProjectParams: (projectId: string) => void
  readonly openScriptTab: (projectId: string, input: {
    readonly sourcePath: string
    readonly scriptName?: string
    readonly packageName?: string
    readonly packageId?: string
  }) => void
  readonly openPackageVariables: (projectId: string | undefined, packageId: string, packageName: string, variable?: string) => void
}

/**
 * Bridges `SsisStudioService` navigation, package/connection/diff open intents, and solution transitions
 * into `SsisDocumentService` and the outer SSIS `DockShell` tool panes.
 */
export function useSsisDocumentSync({
  outerShellRef,
  openConnections,
  openProjectParams,
  openScriptTab,
  openPackageVariables
}: SsisDocumentSyncOptions): void {
  const { ssisStudio, ssisDocuments } = useWorkbench()
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const workspaces = useServiceSelector(ssisStudio, s => activeWorkspacesFromSnapshot(s))
  const selectedNodeKey = useServiceSelector(ssisStudio, s => s.selectedNodeKey)
  const nodeActivationSeq = useServiceSelector(ssisStudio, s => s.nodeActivationSeq)
  const nodeOpenSeq = useServiceSelector(ssisStudio, s => s.nodeOpenSeq)
  const openPackages = useServiceSelector(ssisStudio, s => s.openPackages)
  const activePackageId = useServiceSelector(ssisStudio, s => s.activePackageId)
  const packageActivationSeq = useServiceSelector(ssisStudio, s => s.packageActivationSeq)
  const connectionsTabSeq = useServiceSelector(ssisStudio, s => s.connectionsTabSeq)
  const semanticDiffOpen = useServiceSelector(ssisStudio, s => s.semanticDiffOpen)
  const semanticDiffSeq = useServiceSelector(ssisStudio, s => s.semanticDiffSeq)
  const searchDockOpen = useServiceSelector(ssisStudio, s => s.searchDockOpen)
  const searchFocusToken = useServiceSelector(ssisStudio, s => s.searchFocusToken)
  const wasSearchOpen = useRef(searchDockOpen)
  const pendingNavigationTarget = useServiceSelector(ssisStudio, s => s.pendingNavigationTarget)
  const openVariablesRequest = useServiceSelector(ssisStudio, s => s.openVariablesRequest)

  const workspaceRef = useRef(workspace)
  workspaceRef.current = workspace
  const workspacesRef = useRef(workspaces)
  workspacesRef.current = workspaces
  const prevSolutionIdsRef = useRef<ReadonlySet<string>>(new Set())
  const prevOpenPackageIdsRef = useRef<ReadonlySet<string>>(new Set())
  const lastHandledPackageActivationRef = useRef(0)
  const lastHandledActivationSeqRef = useRef(0)
  const lastHandledOpenSeqRef = useRef(0)
  const lastHandledConnectionsSeqRef = useRef(0)
  const lastHandledSemanticDiffSeqRef = useRef(0)
  const lastNavSeqRef = useRef(0)
  const lastOpenVarsSeqRef = useRef(0)

  // Open an Overview tab whenever a brand-new solution joins; prune Variables/Search only when targets close or all solutions close.
  useEffect(() => {
    const nextIds = new Set(workspaces.map(solutionKeyOf).filter(Boolean))
    const prevIds = prevSolutionIdsRef.current
    const addedSolutions = workspaces.filter(ws => {
      const key = solutionKeyOf(ws)
      return key !== '' && !prevIds.has(key)
    })
    const allClosed = prevIds.size > 0 && nextIds.size === 0
    prevSolutionIdsRef.current = nextIds

    if (allClosed) {
      outerShellRef.current?.forceClose('variables')
      outerShellRef.current?.forceClose('search')
      if (ssisStudio.getSnapshot().searchDockOpen) ssisStudio.closeSearchDock()
    }

    for (const added of addedSolutions) {
      const key = solutionKeyOf(added)
      if (ssisDocuments.consumeAutoOverviewSuppressed(key)) continue
      ssisDocuments.openOverview(added.solutionId, 'Overview')
    }
  }, [workspaces, outerShellRef, ssisDocuments, ssisStudio])

  // Sync package open/rename/close intents initiated through `SsisStudioService` into `SsisDocumentService`.
  useEffect(() => {
    const nextIds = new Set(openPackages.map(pkg => pkg.id))
    for (const prevId of prevOpenPackageIdsRef.current) {
      if (!nextIds.has(prevId)) {
        const docId = ssisPackageDocId(prevId)
        if (ssisDocuments.get(docId)) void ssisDocuments.close(docId, { force: true })
      }
    }
    const openWorkspaces = workspacesRef.current
    const activationBumped = packageActivationSeq !== lastHandledPackageActivationRef.current
    lastHandledPackageActivationRef.current = packageActivationSeq
    for (const pkg of openPackages) {
      const docId = ssisPackageDocId(pkg.id)
      const existing = ssisDocuments.get(docId)
      const ownerSol = (pkg.projectId ? solutionForProject(openWorkspaces, pkg.projectId) : undefined)
        ?? solutionForPackage(openWorkspaces, pkg.id)
        ?? workspaceRef.current
      const solId = pkg.solutionId ?? ownerSol?.solutionId
      const shouldActivate = pkg.id === activePackageId && (activationBumped || !existing)
      if (!existing || existing.name !== pkg.name || existing.projectId !== pkg.projectId || existing.solutionId !== solId || shouldActivate) {
        ssisDocuments.openPackage({
          id: pkg.id,
          name: pkg.name,
          ...(pkg.projectId ? { projectId: pkg.projectId } : {}),
          ...(solId ? { solutionId: solId } : {}),
          activate: shouldActivate
        })
      }
    }
    prevOpenPackageIdsRef.current = nextIds
  }, [openPackages, activePackageId, packageActivationSeq, ssisDocuments])

  useEffect(() => {
    if (connectionsTabSeq === lastHandledConnectionsSeqRef.current) return
    lastHandledConnectionsSeqRef.current = connectionsTabSeq
    openConnections()
  }, [connectionsTabSeq, openConnections])

  useEffect(() => {
    if (semanticDiffSeq === lastHandledSemanticDiffSeqRef.current) return
    lastHandledSemanticDiffSeqRef.current = semanticDiffSeq
    if (!semanticDiffOpen) return
    const openWorkspaces = workspacesRef.current
    const ws = workspaceRef.current
    const target = ssisStudio.getSnapshot().semanticDiffTarget ?? undefined
    const targetSolId = target?.solutionId
      ?? (target?.projectId ? solutionForProject(openWorkspaces, target.projectId)?.solutionId : undefined)
      ?? (target?.packageId ? solutionForPackage(openWorkspaces, target.packageId)?.solutionId : undefined)
      ?? ws.solutionId
    ssisDocuments.openSemanticDiff({
      ...(target ?? {}),
      ...(ws.kind === 'none' && !target?.initialMode ? { initialMode: 'localFile' as const } : {}),
      ...(targetSolId ? { solutionId: targetSolId } : {})
    })
  }, [semanticDiffOpen, semanticDiffSeq, ssisDocuments, ssisStudio])

  // A selection only shows the node in Properties; a document opens when the node itself was opened.
  useEffect(() => {
    const key = selectedNodeKey
    const opens = nodeOpenSeq !== lastHandledOpenSeqRef.current
    lastHandledOpenSeqRef.current = nodeOpenSeq
    if (!key) {
      lastHandledActivationSeqRef.current = nodeActivationSeq
      return
    }
    if (nodeActivationSeq === lastHandledActivationSeqRef.current) return
    lastHandledActivationSeqRef.current = nodeActivationSeq
    const openWorkspaces = workspacesRef.current
    const allProjects = allProjectsOf(openWorkspaces)
    if (key.startsWith('project:')) {
      const rest = key.slice('project:'.length)
      const sep = rest.indexOf(':')
      const projectId = sep >= 0 ? rest.slice(0, sep) : rest
      const proj = allProjects.find(p => p.id === projectId)
      if (proj && (proj.state === 'loaded' || proj.state === 'locked')) {
        ssisDocuments.properties.select({ kind: 'project', projectId: proj.id, projectName: proj.name })
      }
    } else if (key.startsWith('params:')) {
      if (opens) openProjectParams(key.slice('params:'.length))
    } else if (key.startsWith('folder:') && key.endsWith(':connections')) {
      const rest = key.slice('folder:'.length, -':connections'.length)
      if (opens) openConnections(rest || undefined)
    } else if (key.startsWith('conn:')) {
      const rest = key.slice('conn:'.length)
      const sep = rest.indexOf(':')
      const projectId = sep > 0 ? rest.slice(0, sep) : undefined
      const connId = sep > 0 ? rest.slice(sep + 1) : ''
      if (opens) openConnections(projectId)
      if (projectId && connId) {
        const summary = allProjects.find(p => p.id === projectId)?.connectionManagers.find(c => c.id === connId)
        const cached = ssisStudio.getSnapshot().connectionsByProject[projectId]?.find(c => c.id === connId)
        ssisDocuments.properties.select({
          kind: 'connection',
          projectId,
          connectionId: connId,
          connectionName: cached?.name ?? summary?.name ?? connId,
          ...(cached?.packageId ? { packageId: cached.packageId } : {})
        })
      }
    } else if (key.startsWith('pkg:')) {
      const rest = key.slice('pkg:'.length)
      const sep = rest.indexOf(':')
      if (sep > 0) {
        const projectId = rest.slice(0, sep)
        const pkgId = rest.slice(sep + 1)
        const pkg = allProjects.find(p => p.id === projectId)?.packages.find(p => p.id === pkgId)
        const ownerSol = solutionForProject(openWorkspaces, projectId)
        if (pkg) {
          if (opens) ssisStudio.openPackage({ id: pkg.id, name: pkg.name, projectId, ...(ownerSol?.solutionId ? { solutionId: ownerSol.solutionId } : {}) })
          ssisDocuments.properties.select({ kind: 'package', packageId: pkg.id, projectId, packageName: pkg.name })
        }
      } else {
        const ownerSol = solutionForPackage(openWorkspaces, rest)
        if (ownerSol?.standalonePackage?.id === rest) {
          if (opens) ssisStudio.openPackage({ id: rest, name: ownerSol.standalonePackage.name, ...(ownerSol.solutionId ? { solutionId: ownerSol.solutionId } : {}) })
          ssisDocuments.properties.select({ kind: 'package', packageId: rest, packageName: ownerSol.standalonePackage.name })
        }
      }
    } else if (key.startsWith('script:') && opens) {
      const rest = key.slice('script:'.length)
      const sep = rest.indexOf(':')
      if (sep > 0) {
        const projectId = rest.slice(0, sep)
        const scriptId = rest.slice(sep + 1)
        const script = allProjects.find(p => p.id === projectId)?.externalScripts.find(s => s.id === scriptId)
        if (script) {
          openScriptTab(projectId, {
            sourcePath: script.relativePath,
            scriptName: script.taskName || script.name,
            packageName: script.packageName
          })
        }
      }
    } else if (key.startsWith('shared-script:') && opens) {
      const found = sharedScriptForNodeKey(openWorkspaces, ssisStudio.getSnapshot().sharedScriptsBySolution, key)
      const request = found && sharedScriptOpenRequest(found.workspace, found.entry)
      if (request) openScriptTab(request.projectId, request)
    }
  }, [openConnections, openProjectParams, openScriptTab, ssisDocuments, ssisStudio, selectedNodeKey, nodeActivationSeq, nodeOpenSeq])

  useEffect(() => {
    const outer = outerShellRef.current
    if (!outer) return
    // A saved layout owns its active tab. Only explicit searches should select the pane or raise its window.
    if (searchDockOpen && searchFocusToken > 0) outer.reveal('search', { focus: true })
    else if (!searchDockOpen && wasSearchOpen.current && outer.location('search') !== 'closed') outer.forceClose('search')
    wasSearchOpen.current = searchDockOpen
  }, [outerShellRef, searchDockOpen, searchFocusToken])

  useEffect(() => {
    const nav = pendingNavigationTarget
    if (!nav || nav.seq === lastNavSeqRef.current) return
    lastNavSeqRef.current = nav.seq
    const openWorkspaces = workspacesRef.current
    const allProjects = allProjectsOf(openWorkspaces)
    const { target, match } = nav

    if (target.surface === 'projectParams') {
      if (target.projectId) openProjectParams(target.projectId)
      return
    }
    if (target.surface === 'connections') {
      if (target.projectId) {
        const proj = allProjects.find(p => p.id === target.projectId)
        const symbolNorm = (match?.symbolName ?? '').replace(/\.conmgr$/i, '').toLowerCase()
        const matchedConn = symbolNorm
          ? proj?.connectionManagers.find(c => c.name.replace(/\.conmgr$/i, '').toLowerCase() === symbolNorm)
          : undefined
        ssisStudio.selectNode(matchedConn ? `conn:${target.projectId}:${matchedConn.id}` : `folder:${target.projectId}:connections`)
      }
      openConnections(target.projectId, target.solutionId)
      return
    }
    if (target.surface === 'script') {
      if (target.projectId && target.scriptPath) {
        openScriptTab(target.projectId, {
          sourcePath: target.scriptPath,
          scriptName: match?.symbolName || target.scriptPath,
          ...(match?.packageName ? { packageName: match.packageName } : {})
        })
      }
      return
    }

    const ownerProject = target.projectId ? allProjects.find(p => p.id === target.projectId) : undefined
    const ownerSol = (target.projectId ? solutionForProject(openWorkspaces, target.projectId) : undefined)
      ?? (target.packageId ? solutionForPackage(openWorkspaces, target.packageId) : undefined)
    const pkg = target.packageId
      ? (ownerProject?.packages.find(p => p.id === target.packageId)
        ?? allProjects.flatMap(p => p.packages).find(p => p.id === target.packageId)
        ?? (ownerSol?.standalonePackage?.id === target.packageId ? ownerSol.standalonePackage : undefined))
      : undefined

    if (target.surface === 'variables') {
      if (pkg) openPackageVariables(ownerProject?.id, pkg.id, pkg.name)
      return
    }
    if (pkg) {
      const desiredSubTab: PackageSubTab = target.surface === 'dataFlow'
        ? 'dataFlow'
        : target.surface === 'eventHandlers' ? 'eventHandlers' : 'controlFlow'
      const navigationRequest: SsisPackageNavigationRequest = {
        seq: nav.seq,
        subTab: desiredSubTab,
        ...(target.parentTaskId ? { dataFlowTaskId: target.parentTaskId } : {}),
        ...(target.parentTaskCandidates?.length ? { dataFlowTaskCandidates: target.parentTaskCandidates } : {}),
        ...(target.nodeId ? { nodeId: target.nodeId } : {}),
        ...(target.nodeCandidates?.length ? { nodeCandidates: target.nodeCandidates } : {}),
        ...(nav.openEditor ? { openEditor: true } : {}),
        ...(nav.openTimeline ? { openTimeline: true } : {})
      }
      const solId = target.solutionId ?? ownerSol?.solutionId ?? workspaceRef.current.solutionId
      ssisStudio.openPackage({
        id: pkg.id,
        name: pkg.name,
        ...(ownerProject ? { projectId: ownerProject.id } : {}),
        ...(solId ? { solutionId: solId } : {})
      })
      ssisDocuments.openPackage({
        id: pkg.id,
        name: pkg.name,
        ...(ownerProject ? { projectId: ownerProject.id } : {}),
        ...(solId ? { solutionId: solId } : {}),
        initialSubTab: desiredSubTab,
        navigationRequest
      })
      if (target.surface === 'eventHandlers') {
        const ctrl = getSsisCanvasController(pkg.id)
        if (ctrl?.packageId === pkg.id) ctrl.openEventHandlers(target.nodeId)
      }
    }
  }, [openConnections, openPackageVariables, openProjectParams, openScriptTab, ssisDocuments, ssisStudio, pendingNavigationTarget])

  useEffect(() => {
    if (!openVariablesRequest || openVariablesRequest.seq === lastOpenVarsSeqRef.current) return
    lastOpenVarsSeqRef.current = openVariablesRequest.seq
    openPackageVariables(openVariablesRequest.projectId, openVariablesRequest.packageId, openVariablesRequest.packageName, openVariablesRequest.variable)
  }, [openVariablesRequest, openPackageVariables])
}
