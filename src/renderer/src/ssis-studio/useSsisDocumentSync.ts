import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { SsisPaneId } from '../../../shared/ssis-studio/layouts'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import type { WorkspaceShellHandle } from '../dock/DockShell'
import { getSsisCanvasController } from './canvas/canvas-registry'
import type { PackageSubTab, SsisPackageNavigationRequest } from './canvas/PackageDesignerTab'
import { ssisPackageDocId } from './SsisDocumentService'
import type { SsisVariablesTarget } from './SsisOuterPanes'

export interface SsisDocumentSyncOptions {
  readonly outerShellRef: RefObject<WorkspaceShellHandle<SsisPaneId> | null>
  readonly variablesTargetRef: RefObject<SsisVariablesTarget | null>
  readonly setVariablesTarget: Dispatch<SetStateAction<SsisVariablesTarget | null>>
  readonly openConnections: (projectId?: string) => void
  readonly openProjectParams: (projectId: string) => void
  readonly openScriptTab: (projectId: string, input: {
    readonly sourcePath: string
    readonly scriptName?: string
    readonly packageName?: string
    readonly packageId?: string
  }) => void
  readonly openPackageVariables: (projectId: string | undefined, packageId: string, packageName: string) => void
}

/**
 * Bridges `SsisStudioService` navigation, package/connection/diff open intents, and solution transitions
 * into `SsisDocumentService` and the outer SSIS `DockShell` tool panes.
 */
export function useSsisDocumentSync({
  outerShellRef,
  variablesTargetRef,
  setVariablesTarget,
  openConnections,
  openProjectParams,
  openScriptTab,
  openPackageVariables
}: SsisDocumentSyncOptions): void {
  const { ssisStudio, ssisDocuments } = useWorkbench()
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const selectedNodeKey = useServiceSelector(ssisStudio, s => s.selectedNodeKey)
  const nodeActivationSeq = useServiceSelector(ssisStudio, s => s.nodeActivationSeq)
  const openPackages = useServiceSelector(ssisStudio, s => s.openPackages)
  const activePackageId = useServiceSelector(ssisStudio, s => s.activePackageId)
  const packageActivationSeq = useServiceSelector(ssisStudio, s => s.packageActivationSeq)
  const connectionsTabSeq = useServiceSelector(ssisStudio, s => s.connectionsTabSeq)
  const semanticDiffOpen = useServiceSelector(ssisStudio, s => s.semanticDiffOpen)
  const semanticDiffSeq = useServiceSelector(ssisStudio, s => s.semanticDiffSeq)
  const searchDockOpen = useServiceSelector(ssisStudio, s => s.searchDockOpen)
  const pendingNavigationTarget = useServiceSelector(ssisStudio, s => s.pendingNavigationTarget)
  const openVariablesRequest = useServiceSelector(ssisStudio, s => s.openVariablesRequest)

  const workspaceRef = useRef(workspace)
  workspaceRef.current = workspace
  const prevSolutionKeyRef = useRef('')
  const prevOpenPackageIdsRef = useRef<ReadonlySet<string>>(new Set())
  const lastHandledPackageActivationRef = useRef(0)
  const lastHandledActivationSeqRef = useRef(0)
  const lastHandledConnectionsSeqRef = useRef(0)
  const lastHandledSemanticDiffSeqRef = useRef(0)
  const lastNavSeqRef = useRef(0)
  const lastOpenVarsSeqRef = useRef(0)

  // Open initial Solution Overview tab when entering a new solution; prune outer Variables/Search on switch/close.
  useEffect(() => {
    const nextSolutionKey = workspace.kind === 'none' ? '' : `${workspace.kind}:${workspace.solutionId ?? ''}`
    const prevKey = prevSolutionKeyRef.current
    const leftOpenSolution = prevKey !== '' && prevKey !== nextSolutionKey
    const enteredNewSolution = nextSolutionKey !== '' && nextSolutionKey !== prevKey
    prevSolutionKeyRef.current = nextSolutionKey

    const validPackageIds = new Set<string>()
    if (workspace.standalonePackage) validPackageIds.add(workspace.standalonePackage.id)
    for (const p of workspace.projects) {
      if (p.state === 'loaded') for (const pkg of p.packages) validPackageIds.add(pkg.id)
    }

    if (leftOpenSolution) {
      outerShellRef.current?.forceClose('variables')
      setVariablesTarget(null)
      outerShellRef.current?.forceClose('search')
      if (ssisStudio.getSnapshot().searchDockOpen) ssisStudio.closeSearchDock()
    } else if (variablesTargetRef.current?.packageId && !validPackageIds.has(variablesTargetRef.current.packageId)) {
      outerShellRef.current?.forceClose('variables')
      setVariablesTarget(null)
    }

    if (enteredNewSolution) {
      ssisDocuments.openOverview(workspace.solutionId, 'Overview')
    }
  }, [workspace, outerShellRef, variablesTargetRef, setVariablesTarget, ssisDocuments, ssisStudio])

  // Sync package open/rename/close intents initiated through `SsisStudioService` into `SsisDocumentService`.
  useEffect(() => {
    const nextIds = new Set(openPackages.map(pkg => pkg.id))
    for (const prevId of prevOpenPackageIdsRef.current) {
      if (!nextIds.has(prevId)) {
        const docId = ssisPackageDocId(prevId)
        if (ssisDocuments.get(docId)) void ssisDocuments.close(docId, { force: true })
      }
    }
    const ws = workspaceRef.current
    const activationBumped = packageActivationSeq !== lastHandledPackageActivationRef.current
    lastHandledPackageActivationRef.current = packageActivationSeq
    for (const pkg of openPackages) {
      const docId = ssisPackageDocId(pkg.id)
      const existing = ssisDocuments.get(docId)
      const shouldActivate = pkg.id === activePackageId && (activationBumped || !existing)
      if (!existing || existing.name !== pkg.name || existing.projectId !== pkg.projectId || shouldActivate) {
        ssisDocuments.openPackage({
          id: pkg.id,
          name: pkg.name,
          ...(pkg.projectId ? { projectId: pkg.projectId } : {}),
          ...(ws.solutionId ? { solutionId: ws.solutionId } : {}),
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
    const ws = workspaceRef.current
    const target = ssisStudio.getSnapshot().semanticDiffTarget ?? undefined
    ssisDocuments.openSemanticDiff({
      ...(target ?? {}),
      ...(ws.kind === 'none' && !target?.initialMode ? { initialMode: 'localFile' as const } : {}),
      ...(ws.solutionId ? { solutionId: ws.solutionId } : {})
    })
  }, [semanticDiffOpen, semanticDiffSeq, ssisDocuments, ssisStudio])

  useEffect(() => {
    const key = selectedNodeKey
    if (!key) {
      lastHandledActivationSeqRef.current = nodeActivationSeq
      return
    }
    if (nodeActivationSeq === lastHandledActivationSeqRef.current) return
    lastHandledActivationSeqRef.current = nodeActivationSeq
    const ws = workspaceRef.current
    if (key.startsWith('params:')) {
      openProjectParams(key.slice('params:'.length))
    } else if (key.startsWith('folder:') && key.endsWith(':connections')) {
      const rest = key.slice('folder:'.length, -':connections'.length)
      openConnections(rest || undefined)
    } else if (key.startsWith('conn:')) {
      const rest = key.slice('conn:'.length)
      const sep = rest.indexOf(':')
      openConnections(sep > 0 ? rest.slice(0, sep) : undefined)
    } else if (key.startsWith('pkg:')) {
      const rest = key.slice('pkg:'.length)
      const sep = rest.indexOf(':')
      if (sep > 0) {
        const projectId = rest.slice(0, sep)
        const pkgId = rest.slice(sep + 1)
        const pkg = ws.projects.find(p => p.id === projectId)?.packages.find(p => p.id === pkgId)
        if (pkg) ssisStudio.openPackage({ id: pkg.id, name: pkg.name, projectId })
      } else if (ws.standalonePackage?.id === rest) {
        ssisStudio.openPackage({ id: rest, name: ws.standalonePackage.name })
      }
    } else if (key.startsWith('script:')) {
      const rest = key.slice('script:'.length)
      const sep = rest.indexOf(':')
      if (sep > 0) {
        const projectId = rest.slice(0, sep)
        const scriptId = rest.slice(sep + 1)
        const script = ws.projects.find(p => p.id === projectId)?.externalScripts.find(s => s.id === scriptId)
        if (script) {
          openScriptTab(projectId, {
            sourcePath: script.relativePath,
            scriptName: script.taskName || script.name,
            packageName: script.packageName
          })
        }
      }
    }
  }, [openConnections, openProjectParams, openScriptTab, ssisStudio, selectedNodeKey, nodeActivationSeq])

  useEffect(() => {
    const outer = outerShellRef.current
    if (!outer) return
    if (searchDockOpen) outer.reveal('search', { raise: true })
    else if (outer.location('search') !== 'closed') outer.forceClose('search')
  }, [outerShellRef, searchDockOpen])

  useEffect(() => {
    const nav = pendingNavigationTarget
    if (!nav || nav.seq === lastNavSeqRef.current) return
    lastNavSeqRef.current = nav.seq
    const ws = workspaceRef.current
    const { target, match } = nav

    if (target.surface === 'projectParams') {
      if (target.projectId) openProjectParams(target.projectId)
      return
    }
    if (target.surface === 'connections') {
      if (target.projectId) {
        const proj = ws.projects.find(p => p.id === target.projectId)
        const symbolNorm = (match?.symbolName ?? '').replace(/\.conmgr$/i, '').toLowerCase()
        const matchedConn = symbolNorm
          ? proj?.connectionManagers.find(c => c.name.replace(/\.conmgr$/i, '').toLowerCase() === symbolNorm)
          : undefined
        ssisStudio.selectNode(matchedConn ? `conn:${target.projectId}:${matchedConn.id}` : `folder:${target.projectId}:connections`)
      }
      openConnections(target.projectId)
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

    const ownerProject = target.projectId ? ws.projects.find(p => p.id === target.projectId) : undefined
    const pkg = target.packageId
      ? (ownerProject?.packages.find(p => p.id === target.packageId)
        ?? ws.projects.flatMap(p => p.packages).find(p => p.id === target.packageId)
        ?? (ws.standalonePackage?.id === target.packageId ? ws.standalonePackage : undefined))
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
        ...(target.nodeId ? { nodeId: target.nodeId } : {})
      }
      ssisStudio.openPackage({ id: pkg.id, name: pkg.name, ...(ownerProject ? { projectId: ownerProject.id } : {}) })
      ssisDocuments.openPackage({
        id: pkg.id,
        name: pkg.name,
        ...(ownerProject ? { projectId: ownerProject.id } : {}),
        ...(ws.solutionId ? { solutionId: ws.solutionId } : {}),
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
    openPackageVariables(openVariablesRequest.projectId, openVariablesRequest.packageId, openVariablesRequest.packageName)
  }, [openVariablesRequest, openPackageVariables])
}
