import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { registerExpressionEditorHook, type SsisExpressionEditorOwner, type SsisExpressionEditorRequest, type SsisExpressionEditorResult } from '../../../shared/ssis-studio/expression-hook'
import type { SsisEvaluateExpressionInput } from '../../../shared/ssis-studio/expressions'
import type { SsisWinFormsActiveSession } from '../../../shared/ssis-studio/winforms'
import { focusToReturn, returnFocusTo } from '../core/focus'
import DialogFooter from '../kit/DialogFooter'
import { isBackdropPress } from '../kit/backdrop'
import ModalPortal from '../kit/ModalPortal'
import { SnapshotStore } from '../core/store'
import { windows } from '../core/windows'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import BlueprintUpdateModal from './BlueprintUpdateModal'
import ConnectionManagerEditor from './ConnectionManagerEditor'
import DeployModal from './DeployModal'
import ExpressionEditorModal from './ExpressionEditorModal'
import ImportSsisdbModal from './ImportSsisdbModal'
import NewProjectModal from './NewProjectModal'
import PackageNameModal from './PackageNameModal'
import { liveSourceKeyForPackage } from './properties/properties-store'
import PluginManagerModal from './PluginManagerModal'
import RemoteExtensionEditorModal from './RemoteExtensionEditorModal'
import RemoteHostsModal from './RemoteHostsModal'
import RemoteWinFormsModal from './RemoteWinFormsModal'
import SolutionAppearanceDialog from './SolutionAppearanceDialog'
import {
  activeWorkspacesFromSnapshot,
  allProjectsOf,
  projectByIdInWorkspaces,
  solutionById,
  solutionDisplayName,
  solutionForProject
} from './services/workspace-collection'
import UnlockModal from './UnlockModal'
import VaultModal from './VaultModal'
import WinFormsOverlay from './WinFormsOverlay'
import { trapFocus } from '../trap-focus'

export interface SsisStudioModalsProps {
  readonly liveConnections: ReturnType<ReturnType<typeof useWorkbench>['connections']['getSnapshot']>
}

/**
 * Renders the non-blocking `WinFormsOverlay` status chip & session popover outside the hidden/inert
 * `[data-workspace="ssis"]` layer into the active invoking window's `document.body` (falling back to Main Window's
 * `document.body` if that popout closes), so users retain per-session Bring to Front / Force-Close controls even when
 * Main Window switches to SQL Workbench.
 */
export function WinFormsOverlayPortal({
  sessions,
  session,
  onBringToFront,
  onForceClose,
  defaultExpanded
}: {
  readonly sessions?: readonly SsisWinFormsActiveSession[]
  readonly session?: SsisWinFormsActiveSession
  readonly onBringToFront: (sessionId?: string) => ReturnType<ReturnType<typeof useWorkbench>['ssisStudio']['bringWinFormsToFront']>
  readonly onForceClose: (sessionId?: string) => ReturnType<ReturnType<typeof useWorkbench>['ssisStudio']['forceCloseWinFormsHost']>
  readonly defaultExpanded?: boolean
}) {
  const activeSessions = sessions && sessions.length > 0 ? sessions : session ? [session] : []
  const sessionKey = activeSessions.map(s => s.sessionId).join(',')
  const resolveTargetWindow = (): Window | undefined => {
    const active = windows.active?.()
    if (active && !active.closed && active.document?.body) return active
    return typeof window !== 'undefined' ? window : undefined
  }
  const [targetWindow, setTargetWindow] = useState<Window | undefined>(() => resolveTargetWindow())

  useEffect(() => {
    setTargetWindow(resolveTargetWindow())
  }, [sessionKey])

  useEffect(() => {
    if (!targetWindow || targetWindow === window) return
    const fallback = () => { setTargetWindow(typeof window !== 'undefined' ? window : undefined) }
    targetWindow.addEventListener('pagehide', fallback)
    return () => { targetWindow.removeEventListener('pagehide', fallback) }
  }, [targetWindow])

  if (activeSessions.length === 0) return null

  const targetBody = (targetWindow && !targetWindow.closed ? targetWindow.document?.body : undefined)
    ?? (typeof document !== 'undefined' ? document.body : null)

  const overlay = <WinFormsOverlay
    sessions={activeSessions}
    onBringToFront={onBringToFront}
    onForceClose={onForceClose}
    defaultExpanded={defaultExpanded}
  />
  return targetBody ? createPortal(overlay, targetBody) : overlay
}

const defaultSsisWorkspace = new SnapshotStore<{ readonly active: 'sql' | 'ssis' }>({ active: 'ssis' })

/**
 * Hosts all SSIS Studio modal dialogs and OS DialogWindows (Unlock, Vault, New Project, Package Name,
 * Delete Confirmation, Connection Manager Editor, Expression Editor, WinForms Overlay, Deploy, Import SSISDB,
 * Blueprint Updates, Remote Hosts, Plugins, Remote Extension Editor, and Remote WinForms).
 */
export default function SsisStudioModals({ liveConnections }: SsisStudioModalsProps) {
  const { ssisStudio, ssisDocuments, workspace: workbenchWorkspace, operations, longRuns } = useWorkbench()
  const activeWorkspace = useServiceSelector(workbenchWorkspace ?? defaultSsisWorkspace, s => s.active)
  const inSsisWorkspace = activeWorkspace === 'ssis'
  const workspaces = useServiceSelector(ssisStudio, activeWorkspacesFromSnapshot)
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const busy = useServiceSelector(ssisStudio, s => s.busy)
  const unlockModalProjectId = useServiceSelector(ssisStudio, s => s.unlockModalProjectId)
  const vaultModalOpen = useServiceSelector(ssisStudio, s => s.vaultModalOpen)
  const vault = useServiceSelector(ssisStudio, s => s.vault)
  const newProjectModalOpen = useServiceSelector(ssisStudio, s => s.newProjectModalOpen)
  const newProjectMode = useServiceSelector(ssisStudio, s => s.newProjectMode)
  const newProjectSolutionId = useServiceSelector(ssisStudio, s => s.newProjectSolutionId)
  const solutionAppearanceModal = useServiceSelector(ssisStudio, s => s.solutionAppearanceModal)
  const pluginsSolutionId = useServiceSelector(ssisStudio, s => s.pluginsSolutionId)
  const packageNameModal = useServiceSelector(ssisStudio, s => s.packageNameModal)
  const deleteConfirmModal = useServiceSelector(ssisStudio, s => s.deleteConfirmModal)
  const error = useServiceSelector(ssisStudio, s => s.error)
  const connectionEditor = useServiceSelector(ssisStudio, s => s.connectionEditor)
  const winFormsSession = useServiceSelector(ssisStudio, s => s.winFormsSession)
  const winFormsSessions = useServiceSelector(ssisStudio, s => s.winFormsSessions)
  const deployModalOpen = useServiceSelector(ssisStudio, s => s.deployModalOpen)
  const deployModalProjectId = useServiceSelector(ssisStudio, s => s.deployModalProjectId)
  const importModalOpen = useServiceSelector(ssisStudio, s => s.importModalOpen)
  const blueprintUpdateModalOpen = useServiceSelector(ssisStudio, s => s.blueprintUpdateModalOpen)
  const blueprintUpdateFilter = useServiceSelector(ssisStudio, s => s.blueprintUpdateFilter)
  const connectionsByProject = useServiceSelector(ssisStudio, s => s.connectionsByProject)
  const remoteHostsModalOpen = useServiceSelector(ssisStudio, s => s.remoteHostsModalOpen)
  const remoteHosts = useServiceSelector(ssisStudio, s => s.remoteHosts)
  const pluginsModalOpen = useServiceSelector(ssisStudio, s => s.pluginsModalOpen)
  const plugins = useServiceSelector(ssisStudio, s => s.plugins)
  const remoteExtensionEditor = useServiceSelector(ssisStudio, s => s.remoteExtensionEditor)
  const remoteWinFormsSession = useServiceSelector(ssisStudio, s => s.remoteWinFormsSession)
  const [exprModalState, setExprModalState] = useState<{
    readonly request: SsisExpressionEditorRequest
    readonly resolve: (result: SsisExpressionEditorResult) => void
    readonly owner?: SsisExpressionEditorOwner
    readonly seq: number
    readonly raise: number
  } | null>(null)
  const loadExpressionScope = useCallback((request: SsisExpressionEditorRequest) => {
    const open = request.packageId ? ssisDocuments?.properties.liveSource(liveSourceKeyForPackage(request.packageId)) : undefined
    return ssisStudio.getExpressionScope(request, open?.scopeItems?.(request.scopeId))
  }, [ssisStudio, ssisDocuments])
  const evaluateExpression = useCallback((input: SsisEvaluateExpressionInput) => ssisStudio.evaluateExpression(input), [ssisStudio])
  const exprModalStateRef = useRef(exprModalState)
  const exprChangedRef = useRef(false)
  const showExpression = useCallback((next: typeof exprModalState) => {
    exprModalStateRef.current = next
    setExprModalState(next)
  }, [])
  const closeExpression = useCallback((expression?: string) => {
    const current = exprModalStateRef.current
    if (!current) return
    showExpression(null)
    current.resolve(expression === undefined ? { accepted: false, expression: current.request.initialExpression } : { accepted: true, expression })
  }, [showExpression])

  useEffect(() => {
    if (!workbenchWorkspace) return
    let previous = workbenchWorkspace.getSnapshot().active
    return workbenchWorkspace.subscribe(() => {
      const active = workbenchWorkspace.getSnapshot().active
      if (previous === 'ssis' && active !== 'ssis') {
        const current = ssisStudio.getSnapshot()
        if (current.solutionAppearanceModal) ssisStudio.closeSolutionAppearanceModal()
        if (current.packageNameModal) ssisStudio.closePackageNameModal()
        if (current.deleteConfirmModal) ssisStudio.closeDeleteConfirmModal()
        if (current.unlockModalProjectId) ssisStudio.closeUnlockModal()
        if (current.vaultModalOpen) ssisStudio.closeVaultModal()
        if (current.newProjectModalOpen) ssisStudio.closeNewProjectModal()
        if (current.blueprintUpdateModalOpen) ssisStudio.closeBlueprintUpdateModal()
      }
      previous = active
    })
  }, [workbenchWorkspace, ssisStudio])

  useEffect(() => {
    let seq = 0
    const raise = () => {
      const current = exprModalStateRef.current
      if (current) showExpression({ ...current, raise: current.raise + 1 })
    }
    const disposeHook = registerExpressionEditorHook((request, owner) => new Promise<SsisExpressionEditorResult>(resolve => {
      // One expression is edited at a time, and text typed in it does not make way for the next one.
      if (exprModalStateRef.current && exprChangedRef.current) {
        raise()
        resolve({ accepted: false, expression: request.initialExpression })
        return
      }
      closeExpression()
      const mine = ++seq
      const whileOpen = (act: () => void) => () => { if (exprModalStateRef.current?.seq === mine) act() }
      exprChangedRef.current = false
      showExpression({ request, resolve, owner, seq: mine, raise: 0 })
      owner?.opened({ raise: whileOpen(raise), close: whileOpen(closeExpression) })
    }))
    return () => {
      disposeHook()
      const pending = exprModalStateRef.current
      if (pending) {
        exprModalStateRef.current = null
        pending.resolve({ accepted: false, expression: pending.request.initialExpression })
      }
    }
  }, [closeExpression, showExpression])

  const allProjects = allProjectsOf(workspaces)
  const unlockProject = unlockModalProjectId
    ? projectByIdInWorkspaces(workspaces, unlockModalProjectId)
    : undefined
  const unlockOwner = unlockProject ? (solutionForProject(workspaces, unlockProject.id) ?? workspace) : workspace
  const otherLockedCount = unlockProject
    ? unlockOwner.projects.filter(project => project.id !== unlockProject.id && project.state === 'locked').length
    : 0
  const newProjectTargetSolution = (newProjectSolutionId ? solutionById(workspaces, newProjectSolutionId) : undefined)
    ?? (workspace.kind === 'solution' ? workspace : workspaces.find(w => w.kind === 'solution'))

  return <>
    {inSsisWorkspace && solutionAppearanceModal && <ModalPortal><SolutionAppearanceDialog
      key={`${solutionAppearanceModal.solutionId ?? ''}:${solutionAppearanceModal.recentId ?? ''}`}
      target={solutionAppearanceModal}
      busy={busy}
      onSave={async input => {
        const res = await ssisStudio.updateSolutionMeta({
          ...(solutionAppearanceModal.solutionId ? { solutionId: solutionAppearanceModal.solutionId } : {}),
          ...(solutionAppearanceModal.recentId ? { recentId: solutionAppearanceModal.recentId } : {}),
          ...input
        })
        if (!res) {
          throw new Error(ssisStudio.getSnapshot().error || 'Could not save solution appearance.')
        }
        ssisStudio.closeSolutionAppearanceModal()
      }}
      onClose={() => ssisStudio.closeSolutionAppearanceModal()}
    /></ModalPortal>}
    {inSsisWorkspace && unlockProject && <ModalPortal><UnlockModal
      key={unlockProject.id}
      project={unlockProject}
      otherLockedCount={otherLockedCount}
      vaultAvailable={unlockOwner.vaultAvailable}
      vaultReason={unlockOwner.vaultReason}
      onUnlock={async (password, rememberInVault, tryOtherLocked) => {
        await ssisStudio.unlockProject({
          projectId: unlockProject.id,
          password,
          rememberInVault,
          tryOtherLocked
        })
      }}
      onUnloadInstead={() => ssisStudio.unloadProject(unlockProject.id)}
      onClose={() => ssisStudio.closeUnlockModal()}
    /></ModalPortal>}
    {inSsisWorkspace && vaultModalOpen && <ModalPortal><VaultModal
      vault={vault}
      busy={busy}
      onForget={entryId => ssisStudio.forgetProjectPassword(entryId)}
      onForgetAll={() => ssisStudio.clearVault()}
      onClose={() => ssisStudio.closeVaultModal()}
    /></ModalPortal>}
    {inSsisWorkspace && newProjectModalOpen && <ModalPortal><NewProjectModal
      initialMode={newProjectMode}
      canAddToSolution={newProjectTargetSolution?.kind === 'solution'}
      openSolutionName={newProjectTargetSolution?.kind === 'solution' ? solutionDisplayName(newProjectTargetSolution) : undefined}
      vaultAvailable={workspace.vaultAvailable}
      onPickFolder={() => ssisStudio.pickProjectFolder()}
      onCreate={async input => {
        await ssisStudio.createProject({
          ...input,
          ...(input.mode === 'newSolution' ? { openMode: 'add' } : {}),
          ...(input.mode === 'addToSolution' && newProjectTargetSolution?.solutionId ? { solutionId: newProjectTargetSolution.solutionId } : {})
        })
      }}
      onClose={() => ssisStudio.closeNewProjectModal()}
    /></ModalPortal>}
    {inSsisWorkspace && packageNameModal && <ModalPortal><PackageNameModal
      open
      mode={packageNameModal.mode}
      projectName={projectByIdInWorkspaces(workspaces, packageNameModal.projectId)?.name ?? 'Project'}
      initialName={packageNameModal.initialName}
      busy={busy}
      error={error}
      onSubmit={name => {
        if (packageNameModal.mode === 'create') {
          void ssisStudio.createPackage({ projectId: packageNameModal.projectId, packageName: name })
        } else if (packageNameModal.packageId) {
          void ssisStudio.renamePackage({
            projectId: packageNameModal.projectId,
            packageId: packageNameModal.packageId,
            newName: name
          })
        }
      }}
      onNameChange={() => { if (ssisStudio.getSnapshot().error) ssisStudio.clearError() }}
      onClose={() => ssisStudio.closePackageNameModal()}
    /></ModalPortal>}
    {inSsisWorkspace && deleteConfirmModal && <ModalPortal><DeleteConfirmModal
      kind={deleteConfirmModal.kind}
      name={deleteConfirmModal.name}
      busy={busy}
      onCancel={() => ssisStudio.closeDeleteConfirmModal()}
      onConfirm={() => { void ssisStudio.confirmDeleteModal() }}
    /></ModalPortal>}
    {connectionEditor && (() => {
      const editor = connectionEditor
      const ownerSol = solutionForProject(workspaces, editor.projectId)
        ?? workspaces.find(w => w.standalonePackage?.id === editor.projectId || w.solutionId === editor.projectId)
        ?? workspace
      const isStandalone = ownerSol.kind === 'standalone'
      const editorProject = projectByIdInWorkspaces(workspaces, editor.projectId) ?? {
        id: editor.projectId,
        name: ownerSol.name,
        projectKey: editor.projectId,
        relativePath: ownerSol.standalonePackage?.relativePath ?? '',
        isExternal: false,
        trusted: ownerSol.trusted,
        state: 'loaded' as const,
        vaultUnlocked: false,
        startup: true,
        deploymentModel: 'Package' as const,
        targetServerVersion: 'SQLServer2022' as const,
        protectionLevel: ownerSol.standalonePackage?.protectionLevel ?? 'DontSaveSensitive',
        requiresPassword: false,
        hasProjectParams: false,
        projectParamCount: 0,
        sensitiveParamCount: 0,
        packages: ownerSol.standalonePackage ? [ownerSol.standalonePackage] : [],
        connectionManagers: [],
        externalScripts: [],
        variaLayouts: []
      }
      const editorKey = `${editor.mode}:${editor.projectId}:${editor.connection?.id ?? 'new'}:${editor.initialScope ?? ''}`
      return <ConnectionManagerEditor
        key={editorKey}
        mode={editor.mode}
        project={editorProject}
        isStandalone={isStandalone}
        standalonePackage={ownerSol.standalonePackage}
        initialScope={editor.initialScope}
        initialPackageId={editor.initialPackageId}
        initialConnection={editor.connection}
        trusted={isStandalone ? ownerSol.trusted : editorProject.trusted}
        onSave={(input, pendingPassword) => ssisStudio.saveConnection(input, pendingPassword).then(() => {})}
        onTest={(input, pendingPassword) => ssisStudio.testConnection(input, pendingPassword)}
        onDiscardDraftSecret={(projectId, ownerId) => { void ssisStudio.discardDraftConnectionSecret(projectId, ownerId) }}
        onTrustWorkspace={projectId => ssisStudio.trustWorkspace(projectId)}
        onClose={() => ssisStudio.closeConnectionEditor()}
      />
    })()}
    {exprModalState && <ExpressionEditorModal
      key={exprModalState.seq}
      request={exprModalState.request}
      loadScope={loadExpressionScope}
      evaluate={evaluateExpression}
      raise={exprModalState.raise}
      onEdited={changed => {
        exprChangedRef.current = changed
        exprModalState.owner?.edited(changed)
      }}
      onApply={closeExpression}
      onCancel={() => closeExpression()}
    />}
    {((winFormsSessions && winFormsSessions.length > 0) || winFormsSession) && <WinFormsOverlayPortal
      sessions={winFormsSessions && winFormsSessions.length > 0 ? winFormsSessions : (winFormsSession ? [winFormsSession] : [])}
      onBringToFront={sessionId => ssisStudio.bringWinFormsToFront(sessionId)}
      onForceClose={sessionId => ssisStudio.forceCloseWinFormsHost(sessionId)}
    />}
    {deployModalOpen && <DeployModal
      projects={allProjects}
      initialProjectId={deployModalProjectId ?? undefined}
      connections={liveConnections}
      onTrustWorkspace={projectId => ssisStudio.trustWorkspace(projectId)}
      onBuild={input => ssisStudio.buildIspac(input)}
      onListCatalog={input => ssisStudio.listCatalog(input)}
      onDiff={input => ssisStudio.diffDeploy(input)}
      onDeploy={input => ssisStudio.deployProject(input)}
      onCancelRequest={reqId => ssisStudio.cancelRequest(reqId)}
      onBeginLongRun={(connectionId, server, onRefused) => longRuns.begin({
        kind: 'ssis.deploy',
        connectionId,
        server,
        scope: 'server',
        refused: onRefused
      })}
      onWatchOperations={connectionId => {
        workbenchWorkspace.switchTo('sql')
        try { operations.open(connectionId, 'operations') } catch { /* connection closed */ }
      }}
      onClose={() => ssisStudio.closeDeployModal()}
    />}
    {importModalOpen && <ImportSsisdbModal
      connections={liveConnections}
      onListCatalog={input => ssisStudio.listCatalog(input)}
      onPickIspacFile={() => ssisStudio.pickIspacFile()}
      onPickFolder={() => ssisStudio.pickProjectFolder()}
      onImport={input => ssisStudio.importProject(input)}
      onCancelRequest={reqId => ssisStudio.cancelRequest(reqId)}
      onClose={() => ssisStudio.closeImportModal()}
    />}
    {inSsisWorkspace && blueprintUpdateModalOpen && <ModalPortal><BlueprintUpdateModal
      initialFilter={blueprintUpdateFilter ?? undefined}
      connectionsByProject={connectionsByProject}
      onCheckUpdates={input => ssisStudio.checkBlueprintUpdates(input)}
      onPreviewReapply={input => ssisStudio.previewBlueprintReapply(input)}
      onReapply={input => ssisStudio.reapplyBlueprint(input)}
      onClose={() => ssisStudio.closeBlueprintUpdateModal()}
    /></ModalPortal>}
    {remoteHostsModalOpen && <RemoteHostsModal
      snapshot={remoteHosts}
      busy={busy}
      onRefresh={() => ssisStudio.refreshRemoteHosts().then(() => {})}
      onPair={input => ssisStudio.pairRemoteHost(input)}
      onTest={hostId => ssisStudio.testRemoteHost(hostId)}
      onProbe={hostId => ssisStudio.probeRemoteHost(hostId)}
      onRenew={hostId => ssisStudio.renewRemoteHostCert(hostId)}
      onRemove={hostId => ssisStudio.removeRemoteHost(hostId)}
      onClose={() => ssisStudio.closeRemoteHostsModal()}
    />}
    {pluginsModalOpen && <PluginManagerModal
      solutionName={solutionDisplayName((pluginsSolutionId ? solutionById(workspaces, pluginsSolutionId) : undefined) ?? workspace)}
      snapshot={plugins}
      busy={busy}
      onRefresh={() => ssisStudio.refreshPlugins({ throwOnError: true }).then(() => {})}
      onInstall={input => ssisStudio.installPlugin(input)}
      onPin={input => ssisStudio.pinPlugin(input)}
      onRemove={input => ssisStudio.removePlugin(input)}
      onProbeTools={input => ssisStudio.probePluginTools(input)}
      onTrustWorkspace={() => {
        void ssisStudio.trustWorkspace(pluginsSolutionId ? { solutionId: pluginsSolutionId } : undefined).then(() => ssisStudio.refreshPlugins())
      }}
      onClose={() => ssisStudio.closePluginsModal()}
    />}
    {remoteExtensionEditor && <RemoteExtensionEditorModal
      key={`${remoteExtensionEditor.data.targetId}:${remoteExtensionEditor.data.inspect.targetKind}:${remoteExtensionEditor.data.inspect.targetName}`}
      data={remoteExtensionEditor.data}
      busy={busy}
      onApply={updates => ssisStudio.applyRemoteExtensionUpdates(updates)}
      onOpenNativeWinForms={mode => { void ssisStudio.openRemoteWinFormsFromExtension(mode) }}
      onClose={() => ssisStudio.closeRemoteExtensionEditor()}
    />}
    {remoteWinFormsSession && <RemoteWinFormsModal
      session={remoteWinFormsSession}
      onSendInput={cmd => ssisStudio.sendRemoteWinFormsInput(cmd)}
      onClipboard={input => ssisStudio.remoteWinFormsClipboard(input)}
      onResize={input => ssisStudio.resizeRemoteWinForms(input)}
      onSwitchMode={mode => { void ssisStudio.switchRemoteWinFormsMode(mode) }}
      onCancel={() => ssisStudio.cancelRemoteWinFormsSession()}
      onClose={() => ssisStudio.closeRemoteWinFormsModal()}
    />}
  </>
}

/**
 * Confirms deleting a package or connection manager. Focus starts on Cancel (the safe choice), stays in the dialog and
 * returns where it was when the dialog closes, as in the other SSIS dialogs.
 */
export function DeleteConfirmModal({ kind, name, busy, onCancel, onConfirm }: {
  readonly kind: 'package' | 'connection' | 'blueprint'
  readonly name: string
  readonly busy: boolean
  readonly onCancel: () => void
  readonly onConfirm: () => void
}) {
  const [returnFocus] = useState(focusToReturn)
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const noteId = useId()
  useEffect(() => () => returnFocusTo(returnFocus), [returnFocus])
  // Cancel is disabled while SSIS is busy: hold focus on the dialog itself until it can move to Cancel.
  useEffect(() => {
    const dialog = dialogRef.current
    const active = dialog?.ownerDocument.activeElement
    if (busy) { if (!dialog?.contains(active ?? null)) dialog?.focus(); return }
    if (!active || active === dialog || !dialog?.contains(active)) cancelRef.current?.focus()
  }, [busy])
  return <div
    className="modal-backdrop"
    role="presentation"
    onMouseDown={event => { if (isBackdropPress(event) && !busy) onCancel() }}
    onKeyDown={event => { trapFocus(event); if (event.key === 'Escape' && !busy) onCancel() }}
  >
    <div
      ref={dialogRef}
      className="connection-modal ssis-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-del-confirm-title"
      aria-describedby={noteId}
      tabIndex={-1}
      data-ssis-delete-confirm-modal=""
    >
      <div className="connection-heading">
        <div className="ssis-modal-heading-group">
          <span className="ssis-modal-heading-icon" aria-hidden="true"><Icon name="trash" /></span>
          <h2 id="ssis-del-confirm-title">{kind === 'package' ? 'Delete SSIS Package' : kind === 'connection' ? 'Delete Connection Manager' : 'Delete Blueprint'}</h2>
        </div>
        <button type="button" className="ui-button icon-button" aria-label="Close Dialog" disabled={busy} onClick={onCancel}>
          <Icon name="close" />
        </button>
      </div>
      <div className="connection-scroll ssis-modal-body">
        <p id={noteId} className="field-note">
          {kind === 'package'
            ? <>Delete <strong>{name}</strong> from disk and remove it from the project? This permanently removes the <code>.dtsx</code> file and any <code>.varia</code> layout sidecar.</>
            : kind === 'connection'
              ? <>Delete connection manager <strong>{name}</strong> from the project?</>
              : <>Delete blueprint <strong>{name}</strong> from the solution? This permanently removes its files. Packages it was inserted into keep their tasks.</>}
        </p>
      </div>
      <DialogFooter trailing={<>
        <button type="button" className="ui-button ssis-cm-danger-btn" disabled={busy} onClick={onConfirm}>
          Delete
        </button>
        <button ref={cancelRef} type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </>} />
    </div>
  </div>
}
