import { hasRemoteWinFormsSupport } from '../../../shared/ssis-studio/winforms'
import type { CommandService } from '../core/commands'
import type { CommandArgs, Disposable } from '../core/types'
import { ssisCanvasOf, ssisExplorerOf } from '../menus/targets'
import type { QuickInputService } from '../quickinput/QuickInputService'
import { getSsisCanvasController, hasSsisDataViewerFindHandler, packageCanvas, triggerSsisDataViewerFind } from '../ssis-studio/canvas/canvas-registry'
import type { SsisDocumentService } from '../ssis-studio/SsisDocumentService'
import type { SsisStudioService } from '../ssis-studio/SsisStudioService'
import { activePackageRun } from '../ssis-studio/explorer/solution-tree-model'
import { solutionIcon } from '../ssis-studio/solution-icon'
import { activeWorkspacesFromSnapshot, allProjectsOf, librariesAvailable, sharedScriptForNodeKey, sharedScriptOpenRequest } from '../ssis-studio/services/workspace-collection'

function projectIdFrom(args: CommandArgs | undefined, ssisStudio: SsisStudioService): string | undefined {
  const target = ssisExplorerOf(args)
  if (target?.projectId) return target.projectId
  const selected = ssisStudio.getSnapshot().selectedNodeKey
  if (!selected) return undefined
  if (selected.startsWith('project:')) {
    const rest = selected.slice('project:'.length)
    const sep = rest.indexOf(':')
    return sep >= 0 ? rest.slice(0, sep) : rest
  }
  if (selected.startsWith('params:')) return selected.slice('params:'.length)
  if (selected.startsWith('folder:')) {
    const rest = selected.slice('folder:'.length)
    const sep = rest.indexOf(':')
    if (sep > 0) {
      const candidate = rest.slice(0, sep)
      if (ssisStudio.projectById(candidate)) return candidate
    }
    return undefined
  }
  if (selected.startsWith('conn:')) {
    const rest = selected.slice('conn:'.length)
    const sep = rest.indexOf(':')
    return sep > 0 ? rest.slice(0, sep) : undefined
  }
  if (selected.startsWith('pkg:')) {
    const rest = selected.slice('pkg:'.length)
    const sep = rest.indexOf(':')
    const pkgId = sep > 0 ? rest.slice(sep + 1) : rest
    const owner = allProjectsOf(activeWorkspacesFromSnapshot(ssisStudio.getSnapshot()))
      .find(p => p.packages.some(pkg => pkg.id === pkgId))
    return owner?.id
  }
  return undefined
}

function solutionIdFrom(args: CommandArgs | undefined, ssisStudio: SsisStudioService): string | undefined {
  const target = ssisExplorerOf(args)
  if (target?.rootId && target.rootId !== 'workspace') return target.rootId
  if (target?.projectId) return ssisStudio.solutionForProject(target.projectId)?.solutionId
  if (target?.packageId) return ssisStudio.solutionForPackage(target.packageId)?.solutionId
  return ssisStudio.getSnapshot().activeSolutionId ?? ssisStudio.getSnapshot().workspace.solutionId
}

/** Whether the blueprint or Blueprints folder a menu was opened for can be used: its solution has a loaded project. */
function blueprintsUsable(args: CommandArgs | undefined, ssisStudio: SsisStudioService): boolean {
  const target = ssisExplorerOf(args)
  const solution = target && ssisStudio.solutionById(target.rootId)
  return !solution || librariesAvailable(solution)
}

/** The Solution Explorer key of the script a menu was opened for; undefined when no loaded project can open it. */
function scriptNodeKeyFrom(args: CommandArgs | undefined, ssisStudio: SsisStudioService): string | undefined {
  const target = ssisExplorerOf(args)
  if (target?.nodeKind !== 'script' || !target.relativePath) return undefined
  if (target.projectId) {
    const script = ssisStudio.projectById(target.projectId)?.externalScripts.find(s => s.relativePath === target.relativePath)
    return script && `script:${target.projectId}:${script.id}`
  }
  const key = `shared-script:${target.rootId}:${target.relativePath}`
  const snap = ssisStudio.getSnapshot()
  const found = sharedScriptForNodeKey(activeWorkspacesFromSnapshot(snap), snap.sharedScriptsBySolution, key)
  return found && sharedScriptOpenRequest(found.workspace, found.entry) ? key : undefined
}

/** Registers SSIS Studio Solution Explorer, Vault, Favorites, Appearance, and Workspace Trust commands. */
export function ssisStudioContribution({
  commands,
  ssisStudio,
  ssisDocuments,
  quickInput
}: {
  readonly commands: Pick<CommandService, 'register'>
  readonly ssisStudio: SsisStudioService
  readonly ssisDocuments?: SsisDocumentService
  readonly quickInput?: Pick<QuickInputService, 'show'>
}): Disposable {
  const canChangePackage = (args?: CommandArgs) => {
    const target = ssisExplorerOf(args)
    return !!target?.projectId && !!target.packageId && ssisStudio.canChangePackageIdentity(target.packageId)
  }
  // A context menu names its own canvas. The palette has taken the keyboard, so follow the active document
  // instead of the last controller to have focus (possibly in a different group or window).
  const canvas = (args?: CommandArgs) => {
    const target = ssisCanvasOf(args)
    if (target) return getSsisCanvasController(target.packageId)
    const active = ssisDocuments?.active
    return active?.kind === 'package' && active.packageId ? packageCanvas(active.packageId) : undefined
  }
  const canvasAvailability = {
    targetState: (args?: CommandArgs) => {
      const controller = canvas(args)
      return { ssisPackageShown: !!controller && controller.isReady?.() !== false, ssisActivePackageRunning: !!controller?.isRunning?.() }
    },
    unavailable: (args?: CommandArgs) => {
      const controller = canvas(args)
      if (!controller) return 'Open a package first.'
      return controller.isReady?.() === false ? 'The package designer is unavailable.' : undefined
    }
  }
  const registrations = [
    commands.register('ssisStudio.openSolution', { run: () => ssisStudio.openSolution('add').then(() => {}) }),
    commands.register('ssisStudio.newProject', {
      run: args => {
        const target = ssisExplorerOf(args)
        const solId = target?.nodeKind === 'solution' ? solutionIdFrom(args, ssisStudio) : undefined
        ssisStudio.openNewProjectModal(target?.nodeKind === 'solution' ? 'addToSolution' : undefined, solId)
      }
    }),
    commands.register('ssisStudio.openStandalone', { run: () => ssisStudio.openStandalone('add').then(() => {}) }),
    commands.register('ssisStudio.openOverview', {
      run: args => {
        const solId = solutionIdFrom(args, ssisStudio)
        const sol = ssisStudio.solutionById(solId) ?? ssisStudio.getSnapshot().workspace
        if (sol.kind === 'none') return
        if (sol.solutionId) ssisStudio.setActiveSolution(sol.solutionId)
        ssisDocuments?.openOverview(sol.solutionId, 'Overview')
      }
    }),
    commands.register('ssisStudio.openFavoriteItem', {
      run: args => {
        const target = ssisExplorerOf(args)
        if (target?.recentId) return ssisStudio.openRecent(target.recentId, 'add').then(() => {})
      }
    }),
    commands.register('ssisStudio.setSolutionAppearance', {
      when: args => {
        const target = ssisExplorerOf(args)
        if (target?.nodeKind === 'favorite' && target.recentId) return true
        return ssisStudio.getSnapshot().workspace.kind !== 'none'
      },
      run: args => {
        const target = ssisExplorerOf(args)
        if (target?.nodeKind === 'favorite' && target.recentId) {
          const entry = ssisStudio.getSnapshot().recent.find(r => r.id === target.recentId)
          if (!entry) return
          ssisStudio.openSolutionAppearanceModal({
            recentId: entry.id,
            name: entry.name,
            displayLocation: entry.displayPath,
            alias: entry.alias,
            color: entry.color,
            favorite: Boolean(entry.favorite ?? entry.pinned)
          })
          return
        }
        const sol = ssisStudio.solutionById(solutionIdFrom(args, ssisStudio)) ?? ssisStudio.getSnapshot().workspace
        if (sol.kind === 'none') return
        ssisStudio.openSolutionAppearanceModal({
          solutionId: sol.solutionId,
          name: sol.name,
          displayLocation: sol.displayLocation,
          alias: sol.alias,
          color: sol.color,
          favorite: Boolean(sol.favorite)
        })
      }
    }),
    commands.register('ssisStudio.addSolutionFavorite', {
      run: args => {
        const solId = solutionIdFrom(args, ssisStudio)
        if (!solId) return
        return ssisStudio.updateSolutionMeta({ solutionId: solId, favorite: true }).then(() => {})
      }
    }),
    commands.register('ssisStudio.removeSolutionFavorite', {
      run: args => {
        const target = ssisExplorerOf(args)
        if (target?.nodeKind === 'favorite' && target.recentId) {
          return ssisStudio.updateSolutionMeta({ recentId: target.recentId, favorite: false }).then(() => {})
        }
        const solId = solutionIdFrom(args, ssisStudio)
        if (!solId) return
        return ssisStudio.updateSolutionMeta({ solutionId: solId, favorite: false }).then(() => {})
      }
    }),
    commands.register('ssisStudio.openFavoriteSolution', {
      run: () => {
        const favorites = ssisStudio.getSnapshot().recent.filter(r => r.favorite || r.pinned)
        if (!quickInput) {
          if (favorites[0]) return ssisStudio.openRecent(favorites[0].id, 'add').then(() => {})
          return
        }
        if (favorites.length === 0) {
          ssisStudio.showNotice('No favorite SSIS solutions saved yet. Star a solution in Solution Explorer or Start Page to add it.')
          return
        }
        quickInput.show({
          ariaLabel: 'Open Favorite SSIS Solution',
          placeholder: 'Pick a favorite SSIS solution to open…',
          title: 'Open Favorite Solution',
          noun: 'favorite solutions',
          matchOnDescription: true,
          items: favorites.map(entry => ({
            id: entry.id,
            label: entry.alias?.trim() || entry.name,
            description: entry.alias?.trim() ? `${entry.name} · ${entry.displayPath}` : entry.displayPath,
            tooltip: entry.displayPath,
            icon: solutionIcon(entry.kind)
          })),
          onDidAccept: item => { void ssisStudio.openRecent(item.id, 'add') }
        })
      }
    }),
    commands.register('ssisStudio.buildDeploy', {
      run: args => {
        const target = ssisExplorerOf(args)
        const solId = target?.nodeKind === 'solution' ? solutionIdFrom(args, ssisStudio) : undefined
        const projId = target?.nodeKind === 'project' ? target.projectId : undefined
        ssisStudio.openDeployModal(projId, solId)
      }
    }),
    commands.register('ssisStudio.closeSolution', {
      run: args => {
        const target = ssisExplorerOf(args)
        const solId = target?.nodeKind === 'solution' ? solutionIdFrom(args, ssisStudio) : undefined
        return ssisStudio.closeSolution(solId ? { solutionId: solId } : undefined)
      }
    }),
    commands.register('ssisStudio.manageVault', { run: () => { ssisStudio.openVaultModal() } }),
    commands.register('ssisStudio.manageRemoteHosts', { run: () => { ssisStudio.openRemoteHostsModal() } }),
    commands.register('ssisStudio.loadProject', {
      when: args => {
        const id = projectIdFrom(args, ssisStudio)
        return !!id && ssisStudio.projectById(id)?.state === 'unloaded'
      },
      run: args => {
        const id = projectIdFrom(args, ssisStudio)
        if (id) return ssisStudio.loadProject(id)
      }
    }),
    commands.register('ssisStudio.unloadProject', {
      when: args => {
        const id = projectIdFrom(args, ssisStudio)
        const state = id ? ssisStudio.projectById(id)?.state : undefined
        return !!state && state !== 'unloaded'
      },
      run: args => {
        const id = projectIdFrom(args, ssisStudio)
        if (id) return ssisStudio.unloadProject(id)
      }
    }),
    commands.register('ssisStudio.unlockProject', {
      when: args => {
        const id = projectIdFrom(args, ssisStudio)
        return !!id && ssisStudio.projectById(id)?.state === 'locked'
      },
      run: args => {
        const id = projectIdFrom(args, ssisStudio)
        if (id) ssisStudio.openUnlockModal(id)
      }
    }),
    commands.register('ssisStudio.setStartupProject', {
      when: args => {
        const id = projectIdFrom(args, ssisStudio)
        const project = id ? ssisStudio.projectById(id) : undefined
        return !!project && !project.startup && project.state !== 'unloaded'
      },
      run: args => {
        const id = projectIdFrom(args, ssisStudio)
        if (id) return ssisStudio.setStartupProject(id)
      }
    }),
    commands.register('ssisStudio.trustFolder', {
      run: args => {
        const target = ssisExplorerOf(args)
        if (target?.nodeKind === 'project' && target.projectId) return ssisStudio.trustWorkspace({ projectId: target.projectId })
        const solId = solutionIdFrom(args, ssisStudio)
        return ssisStudio.trustWorkspace(solId ? { solutionId: solId } : undefined)
      }
    }),
    commands.register('ssisStudio.revokeTrust', {
      run: args => {
        const target = ssisExplorerOf(args)
        if (target?.nodeKind === 'project' && target.projectId) return ssisStudio.revokeTrust({ projectId: target.projectId })
        const solId = solutionIdFrom(args, ssisStudio)
        return ssisStudio.revokeTrust(solId ? { solutionId: solId } : undefined)
      }
    }),
    commands.register('ssisStudio.newPackage', {
      when: args => {
        const id = projectIdFrom(args, ssisStudio) ?? ssisStudio.activeProjectId()
        return !!id && ssisStudio.projectById(id)?.state === 'loaded'
      },
      run: args => {
        const id = projectIdFrom(args, ssisStudio) ?? ssisStudio.activeProjectId()
        if (id) ssisStudio.openNewPackageModal(id)
      }
    }),
    commands.register('ssisStudio.addExistingPackage', {
      when: args => {
        const id = projectIdFrom(args, ssisStudio) ?? ssisStudio.activeProjectId()
        return !!id && ssisStudio.projectById(id)?.state === 'loaded'
      },
      run: args => {
        const id = projectIdFrom(args, ssisStudio) ?? ssisStudio.activeProjectId()
        if (id) return ssisStudio.addExistingPackage(id)
      }
    }),
    commands.register('ssisStudio.importSsisdb', {
      run: () => { ssisStudio.openImportModal() }
    }),
    commands.register('ssisStudio.refreshProject', {
      when: args => {
        const id = projectIdFrom(args, ssisStudio) ?? ssisStudio.activeProjectId()
        return !!id && ssisStudio.projectById(id)?.state === 'loaded'
      },
      run: args => {
        const id = projectIdFrom(args, ssisStudio) ?? ssisStudio.activeProjectId()
        if (id) return ssisStudio.refreshProject(id)
      }
    }),
    commands.register('ssisStudio.expandFolder', {
      run: args => {
        const target = ssisExplorerOf(args)
        if (target?.folderKey && !target.folderExpanded) {
          ssisStudio.requestToggleFolder(target.folderKey)
        }
      }
    }),
    commands.register('ssisStudio.collapseFolder', {
      run: args => {
        const target = ssisExplorerOf(args)
        if (target?.folderKey && target.folderExpanded) {
          ssisStudio.requestToggleFolder(target.folderKey)
        }
      }
    }),
    commands.register('ssisStudio.newConnectionManager', {
      when: args => {
        const id = projectIdFrom(args, ssisStudio) ?? ssisStudio.activeProjectId()
        return !!id && ssisStudio.projectById(id)?.state === 'loaded'
      },
      run: args => {
        const id = projectIdFrom(args, ssisStudio) ?? ssisStudio.activeProjectId()
        if (id) ssisStudio.openConnectionEditor({ mode: 'create', projectId: id, initialScope: 'project' })
      }
    }),
    commands.register('ssisStudio.openConnectionManagers', {
      run: args => {
        const id = projectIdFrom(args, ssisStudio)
        if (id) ssisStudio.openNode(`folder:${id}:connections`)
        ssisStudio.openConnectionsTab()
      }
    }),
    commands.register('ssisStudio.openPackage', {
      run: args => {
        const target = ssisExplorerOf(args)
        const pkgId = target?.packageId
        if (!pkgId) return
        const ownerSol = ssisStudio.solutionForPackage(pkgId)
        if (ownerSol?.standalonePackage?.id === pkgId) {
          ssisStudio.openPackage({
            id: pkgId,
            name: ownerSol.standalonePackage.name,
            ...(ownerSol.solutionId ? { solutionId: ownerSol.solutionId } : {})
          })
          return
        }
        const project = target.projectId ? ssisStudio.projectById(target.projectId) : undefined
        const pkg = project?.packages.find(p => p.id === pkgId)
        if (pkg) {
          ssisStudio.openPackage({
            id: pkg.id,
            name: pkg.name,
            projectId: project!.id,
            ...(ownerSol?.solutionId ? { solutionId: ownerSol.solutionId } : {})
          })
        }
      }
    }),
    commands.register('ssisStudio.openPackageVariables', {
      run: args => {
        const target = ssisExplorerOf(args)
        const pkgId = target?.packageId
        if (!pkgId) return
        const ownerSol = ssisStudio.solutionForPackage(pkgId)
        if (ownerSol?.standalonePackage?.id === pkgId) {
          ssisStudio.requestOpenPackageVariables(undefined, pkgId, ownerSol.standalonePackage.name)
          return
        }
        const project = target.projectId ? ssisStudio.projectById(target.projectId) : undefined
        const pkg = project?.packages.find(p => p.id === pkgId)
        if (pkg) ssisStudio.requestOpenPackageVariables(project!.id, pkg.id, pkg.name)
      }
    }),
    commands.register('ssisStudio.stopPackage', {
      when: args => {
        const target = ssisExplorerOf(args)
        if (target?.nodeKind !== 'package' || !target.packageId || !target.packageRunId) return false
        return activePackageRun(ssisStudio.getSnapshot().executionsByPackage[target.packageId])?.runId === target.packageRunId
      },
      run: async args => {
        const target = ssisExplorerOf(args)
        if (target?.packageId && target.packageRunId) await ssisStudio.stopPackageRun(target.packageId, target.packageRunId)
      }
    }),
    commands.register('ssisStudio.renamePackage', {
      when: canChangePackage,
      run: args => {
        const target = ssisExplorerOf(args)
        if (!target?.projectId || !target.packageId) return
        const pkg = ssisStudio.projectById(target.projectId)?.packages.find(p => p.id === target.packageId)
        if (pkg) ssisStudio.openRenamePackageModal(target.projectId, pkg.id, pkg.name)
      }
    }),
    commands.register('ssisStudio.duplicatePackage', {
      run: args => {
        const target = ssisExplorerOf(args)
        if (!target?.projectId || !target.packageId) return
        return ssisStudio.duplicatePackage({ projectId: target.projectId, packageId: target.packageId })
      }
    }),
    commands.register('ssisStudio.deletePackage', {
      when: canChangePackage,
      run: args => {
        const target = ssisExplorerOf(args)
        if (!target?.projectId || !target.packageId) return
        const pkg = ssisStudio.projectById(target.projectId)?.packages.find(p => p.id === target.packageId)
        if (pkg) ssisStudio.requestDeletePackage(target.projectId, pkg.id, pkg.name)
      }
    }),
    commands.register('ssisStudio.setEntryPointPackage', {
      run: args => {
        const target = ssisExplorerOf(args)
        if (!target?.projectId || !target.packageId) return
        const pkg = ssisStudio.projectById(target.projectId)?.packages.find(p => p.id === target.packageId)
        return ssisStudio.setEntryPointPackage(target.projectId, target.packageId, pkg?.name)
      }
    }),
    commands.register('ssisStudio.editConnectionManager', {
      run: async args => {
        const target = ssisExplorerOf(args)
        if (!target?.projectId || !target.connectionId) return
        const conn = await ssisStudio.resolveConnectionView(target.projectId, target.connectionId)
        if (conn) ssisStudio.openConnectionEditor({ mode: 'edit', projectId: conn.projectId, connection: conn })
      }
    }),
    commands.register('ssisStudio.testConnectionManager', {
      when: args => {
        const target = ssisExplorerOf(args)
        return !!target?.projectId && ssisStudio.projectById(target.projectId)?.trusted === true
      },
      run: async args => {
        const target = ssisExplorerOf(args)
        if (!target?.projectId || !target.connectionId) return
        const conn = await ssisStudio.resolveConnectionView(target.projectId, target.connectionId)
        if (!conn) return
        ssisStudio.openConnectionsTab()
        await ssisStudio.testConnection({
          projectId: conn.projectId,
          scope: conn.scope,
          ...(conn.packageId ? { packageId: conn.packageId } : {}),
          connectionManagerId: conn.id
        })
      }
    }),
    commands.register('ssisStudio.openConnectionInSqlWorkbench', {
      run: async args => {
        const target = ssisExplorerOf(args)
        if (!target?.projectId || !target.connectionId) return
        const conn = await ssisStudio.resolveConnectionView(target.projectId, target.connectionId)
        if (!conn) return
        await ssisStudio.openInSqlWorkbench({
          projectId: conn.projectId,
          scope: conn.scope,
          ...(conn.packageId ? { packageId: conn.packageId } : {}),
          connectionManagerId: conn.id
        })
      }
    }),
    commands.register('ssisStudio.deleteConnectionManager', {
      run: async args => {
        const target = ssisExplorerOf(args)
        if (!target?.projectId || !target.connectionId) return
        const conn = await ssisStudio.resolveConnectionView(target.projectId, target.connectionId)
        if (!conn) return
        ssisStudio.requestDeleteConnection({
          projectId: conn.projectId,
          scope: conn.scope,
          ...(conn.packageId ? { packageId: conn.packageId } : {}),
          connectionManagerId: conn.id
        }, conn.name)
      }
    }),
    commands.register('ssisStudio.openScript', {
      when: args => scriptNodeKeyFrom(args, ssisStudio) !== undefined,
      run: args => {
        const key = scriptNodeKeyFrom(args, ssisStudio)
        if (key) ssisStudio.openNode(key)
      }
    }),
    commands.register('ssisStudio.insertBlueprint', {
      when: args => {
        const ctrl = getSsisCanvasController()
        return !!ctrl?.insertBlueprint && !ctrl.isEventHandlerScope?.() && blueprintsUsable(args, ssisStudio)
      },
      run: args => {
        const name = ssisExplorerOf(args)?.blueprintName
        if (name) getSsisCanvasController()?.insertBlueprint?.(name)
      }
    }),
    commands.register('ssisStudio.deleteBlueprint', {
      when: args => blueprintsUsable(args, ssisStudio),
      run: args => {
        const name = ssisExplorerOf(args)?.blueprintName
        const solutionId = solutionIdFrom(args, ssisStudio)
        if (name) ssisStudio.requestDeleteBlueprint({ name, ...(solutionId ? { solutionId } : {}) })
      }
    }),
    commands.register('ssisStudio.openProjectParams', {
      run: args => {
        const id = projectIdFrom(args, ssisStudio)
        if (id) ssisStudio.openNode(`params:${id}`)
      }
    }),
    commands.register('ssisStudio.openProperties', {
      run: args => {
        const target = ssisExplorerOf(args)
        if (!target) return
        if (target.nodeKind === 'project' && target.projectId) {
          const project = ssisStudio.projectById(target.projectId)
          if (!project) return
          ssisDocuments?.properties.open({
            kind: 'project',
            projectId: project.id,
            projectName: project.name
          })
          return
        }
        if (target.nodeKind === 'package' && target.packageId) {
          const pkgId = target.packageId
          const ownerSol = ssisStudio.solutionForPackage(pkgId)
          if (ownerSol?.standalonePackage?.id === pkgId) {
            ssisDocuments?.properties.open({
              kind: 'package',
              packageId: pkgId,
              packageName: ownerSol.standalonePackage.name
            })
            return
          }
          const project = target.projectId
            ? ssisStudio.projectById(target.projectId)
            : ownerSol?.projects.find(p => p.packages.some(pkg => pkg.id === pkgId))
          const pkg = project?.packages.find(p => p.id === pkgId)
          if (pkg && project) {
            ssisDocuments?.properties.open({
              kind: 'package',
              packageId: pkg.id,
              projectId: project.id,
              packageName: pkg.name
            })
          }
          return
        }
        if (target.nodeKind === 'connection' && target.projectId && target.connectionId) {
          const project = ssisStudio.projectById(target.projectId)
          const conn = project?.connectionManagers.find(c => c.id === target.connectionId)
          ssisDocuments?.properties.open({
            kind: 'connection',
            projectId: target.projectId,
            connectionId: target.connectionId,
            connectionName: conn?.name ?? target.connectionId
          })
        }
      }
    }),
    // SSIS Studio Control Flow & Event Handlers Canvas commands (PR 3A)
    commands.register('ssisCanvas.undo', {
      ...canvasAvailability,
      run: args => { canvas(args)?.undo() }
    }),
    commands.register('ssisCanvas.redo', {
      ...canvasAvailability,
      run: args => { canvas(args)?.redo() }
    }),
    commands.register('ssisCanvas.save', {
      ...canvasAvailability,
      run: args => { canvas(args)?.save() }
    }),
    commands.register('ssisCanvas.delete', {
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.deleteSelection(target?.nodeId, target?.constraintId)
      }
    }),
    commands.register('ssisCanvas.selectAll', {
      ...canvasAvailability,
      run: args => { canvas(args)?.selectAll() }
    }),
    commands.register('ssisCanvas.zoomFit', {
      ...canvasAvailability,
      run: args => { canvas(args)?.zoomFit() }
    }),
    commands.register('ssisCanvas.zoomIn', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.zoomIn() }
    }),
    commands.register('ssisCanvas.zoomOut', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.zoomOut() }
    }),
    commands.register('ssisCanvas.resetZoom', {
      ...canvasAvailability,
      run: args => { canvas(args)?.resetZoom?.() }
    }),
    commands.register('ssisCanvas.runPackage', {
      ...canvasAvailability,
      run: args => { canvas(args)?.runPackage?.() }
    }),
    commands.register('ssisCanvas.stopExecution', {
      ...canvasAvailability,
      run: args => { canvas(args)?.stopExecution?.() }
    }),
    commands.register('ssisCanvas.nudgeUp', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.nudgeSelection?.(0, -8, args?.repeat) }
    }),
    commands.register('ssisCanvas.nudgeDown', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.nudgeSelection?.(0, 8, args?.repeat) }
    }),
    commands.register('ssisCanvas.nudgeLeft', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.nudgeSelection?.(-8, 0, args?.repeat) }
    }),
    commands.register('ssisCanvas.nudgeRight', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.nudgeSelection?.(8, 0, args?.repeat) }
    }),
    commands.register('ssisCanvas.nudgeUpLarge', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.nudgeSelection?.(0, -32, args?.repeat) }
    }),
    commands.register('ssisCanvas.nudgeDownLarge', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.nudgeSelection?.(0, 32, args?.repeat) }
    }),
    commands.register('ssisCanvas.nudgeLeftLarge', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.nudgeSelection?.(-32, 0, args?.repeat) }
    }),
    commands.register('ssisCanvas.nudgeRightLarge', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.nudgeSelection?.(32, 0, args?.repeat) }
    }),
    commands.register('ssisCanvas.selectNext', {
      ...canvasAvailability,
      run: args => { canvas(args)?.selectBeside?.(1) }
    }),
    commands.register('ssisCanvas.selectPrevious', {
      ...canvasAvailability,
      run: args => { canvas(args)?.selectBeside?.(-1) }
    }),
    commands.register('ssisCanvas.rename', {
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.renameSelected(target?.nodeId)
      }
    }),
    commands.register('ssisCanvas.disable', {
      run: args => {
        const target = ssisCanvasOf(args)
        const ctrl = getSsisCanvasController(target?.packageId)
        if (ctrl?.setDisabled) {
          if (target?.constraintId) ctrl.setDisabled(true, target.nodeId, target.constraintId)
          else ctrl.setDisabled(true, target?.nodeId)
        } else if (target?.constraintId) {
          ctrl?.toggleDisable(target.nodeId, target.constraintId)
        } else {
          ctrl?.toggleDisable(target?.nodeId)
        }
      }
    }),
    commands.register('ssisCanvas.enable', {
      run: args => {
        const target = ssisCanvasOf(args)
        const ctrl = getSsisCanvasController(target?.packageId)
        if (ctrl?.setDisabled) {
          if (target?.constraintId) ctrl.setDisabled(false, target.nodeId, target.constraintId)
          else ctrl.setDisabled(false, target?.nodeId)
        } else if (target?.constraintId) {
          ctrl?.toggleDisable(target.nodeId, target.constraintId)
        } else {
          ctrl?.toggleDisable(target?.nodeId)
        }
      }
    }),
    commands.register('ssisCanvas.collapseContainer', {
      run: args => {
        const target = ssisCanvasOf(args)
        const ctrl = getSsisCanvasController(target?.packageId)
        if (ctrl?.setCollapsed) ctrl.setCollapsed(true, target?.nodeId)
        else ctrl?.toggleCollapse(target?.nodeId)
      }
    }),
    commands.register('ssisCanvas.expandContainer', {
      run: args => {
        const target = ssisCanvasOf(args)
        const ctrl = getSsisCanvasController(target?.packageId)
        if (ctrl?.setCollapsed) ctrl.setCollapsed(false, target?.nodeId)
        else ctrl?.toggleCollapse(target?.nodeId)
      }
    }),
    commands.register('ssisCanvas.openEventHandlers', {
      when: args => {
        const target = ssisCanvasOf(args)
        if (target?.scopeKey?.includes('.EventHandlers[')) return false
        const ctrl = getSsisCanvasController(target?.packageId)
        return !!ctrl && !ctrl.isEventHandlerScope?.()
      },
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.openEventHandlers(target?.nodeId)
      }
    }),
    commands.register('ssisCanvas.autoLayout', {
      ...canvasAvailability,
      run: args => { canvas(args)?.autoLayout() }
    }),
    commands.register('ssisCanvas.constraintSuccess', {
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.setConstraintValue('Success', target?.constraintId)
      }
    }),
    commands.register('ssisCanvas.constraintFailure', {
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.setConstraintValue('Failure', target?.constraintId)
      }
    }),
    commands.register('ssisCanvas.constraintCompletion', {
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.setConstraintValue('Completion', target?.constraintId)
      }
    }),
    commands.register('ssisCanvas.constraintLogicalOr', {
      run: args => {
        const target = ssisCanvasOf(args)
        const ctrl = getSsisCanvasController(target?.packageId)
        if (ctrl?.setConstraintLogicalAnd) ctrl.setConstraintLogicalAnd(false, target?.constraintId)
        else ctrl?.toggleConstraintLogicalAnd(target?.constraintId)
      }
    }),
    commands.register('ssisCanvas.constraintLogicalAnd', {
      run: args => {
        const target = ssisCanvasOf(args)
        const ctrl = getSsisCanvasController(target?.packageId)
        if (ctrl?.setConstraintLogicalAnd) ctrl.setConstraintLogicalAnd(true, target?.constraintId)
        else ctrl?.toggleConstraintLogicalAnd(target?.constraintId)
      }
    }),
    commands.register('ssisCanvas.editScript', {
      ...canvasAvailability,
      run: args => {
        const target = ssisCanvasOf(args)
        canvas(args)?.editScript?.(target?.nodeId)
      }
    }),
    commands.register('ssisCanvas.edit', {
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.editSelected?.(target?.nodeId, target?.constraintId)
      }
    }),
    commands.register('ssisCanvas.openWinFormsEditor', {
      when: args => {
        const snap = ssisStudio.getSnapshot()
        const supported = snap.workspace.hostState.supported
          || hasRemoteWinFormsSupport(snap.executionTargets, snap.remoteHosts)
        if (!supported) return false
        const target = ssisCanvasOf(args)
        const rawPkgId = target?.packageId
        const pkgId = rawPkgId?.startsWith('df:') ? rawPkgId.slice(3) : rawPkgId
        const activeSessions = snap.winFormsSessions ?? (snap.winFormsSession ? [snap.winFormsSession] : [])
        if (pkgId ? activeSessions.some(s => s.packageId === pkgId) : activeSessions.length > 0) return false
        if (pkgId) {
          const allProjects = allProjectsOf(activeWorkspacesFromSnapshot(snap))
          const ownerProject = allProjects.find(p => p.packages.some(pkg => pkg.id === pkgId))
          if (ownerProject) return ownerProject.trusted
          const ownerSol = ssisStudio.solutionForPackage(pkgId)
          if (ownerSol) return ownerSol.trusted
        }
        return snap.workspace.trusted
      },
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.openWinFormsEditor?.(target?.nodeId)
      }
    }),
    commands.register('ssisCanvas.openProperties', {
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.openProperties?.(target?.nodeId, target?.constraintId)
      }
    }),
    // SSIS Studio Solution-Wide Impact Analysis & Find All References (PR 7C)
    commands.register('ssis.findInSolution', {
      run: () => {
        ssisStudio.openSearchDock({ mode: 'search' })
      }
    }),
    commands.register('ssis.findAllReferences', {
      run: args => {
        const snap = ssisStudio.getSnapshot()
        const allProjects = allProjectsOf(activeWorkspacesFromSnapshot(snap))
        const canvasTarget = ssisCanvasOf(args)
        if (canvasTarget?.nodeId) {
          void ssisStudio.runFindAllReferences(canvasTarget.nodeId, 'auto')
          return
        }
        const explorerTarget = ssisExplorerOf(args)
        if (explorerTarget?.nodeKind === 'connection' && explorerTarget.projectId && explorerTarget.connectionId) {
          const conn = allProjects
            .find(p => p.id === explorerTarget.projectId)
            ?.connectionManagers.find(c => c.id === explorerTarget.connectionId)
          if (conn) {
            void ssisStudio.runFindAllReferences(conn.name, 'connection')
            return
          }
        }
        if (explorerTarget?.nodeKind === 'script' && explorerTarget.projectId) {
          // A script is found through the task or component it belongs to.
          const script = allProjects.find(p => p.id === explorerTarget.projectId)?.externalScripts.find(s => s.relativePath === explorerTarget.relativePath)
          if (script) {
            void ssisStudio.runFindAllReferences(script.taskName || script.name, 'component')
            return
          }
        }
        const selected = snap.selectedNodeKey
        if (selected?.startsWith('conn:')) {
          const rest = selected.slice('conn:'.length)
          const sep = rest.indexOf(':')
          if (sep > 0) {
            const projId = rest.slice(0, sep)
            const connId = rest.slice(sep + 1)
            const conn = allProjects.find(p => p.id === projId)?.connectionManagers.find(c => c.id === connId)
            if (conn) {
              void ssisStudio.runFindAllReferences(conn.name, 'connection')
              return
            }
          }
        }
        ssisStudio.openSearchDock({ mode: 'references' })
      }
    }),
    // SSIS Studio Solution Library & Cross-Project Blueprints commands (PR 6B)
    commands.register('ssisCanvas.saveAsBlueprint', {
      ...canvasAvailability,
      when: args => {
        const target = ssisCanvasOf(args)
        if (target?.scopeKey?.includes('.EventHandlers[')) return false
        const ctrl = canvas(args)
        return !!ctrl?.saveAsBlueprint && !ctrl.isEventHandlerScope?.()
      },
      run: args => {
        const target = ssisCanvasOf(args)
        canvas(args)?.saveAsBlueprint?.(target?.nodeId)
      }
    }),
    commands.register('ssisCanvas.insertBlueprint', {
      ...canvasAvailability,
      when: args => {
        const target = ssisCanvasOf(args)
        if (target?.scopeKey?.includes('.EventHandlers[')) return false
        const ctrl = canvas(args)
        return !!ctrl?.insertBlueprint && !ctrl.isEventHandlerScope?.()
      },
      run: args => {
        canvas(args)?.insertBlueprint?.()
      }
    }),
    commands.register('ssisCanvas.detachScriptToLocalCopy', {
      when: args => {
        const target = ssisCanvasOf(args)
        const ctrl = getSsisCanvasController(target?.packageId)
        if (!ctrl?.detachScriptToLocalCopy) return false
        return ctrl.canDetachScript ? ctrl.canDetachScript(target?.nodeId) : true
      },
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.detachScriptToLocalCopy?.(target?.nodeId)
      }
    }),
    commands.register('ssisCanvas.linkSharedScript', {
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.linkSharedScript?.(target?.nodeId)
      }
    }),
    commands.register('ssisCanvas.promoteScriptToShared', {
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.promoteScriptToShared?.(target?.nodeId)
      }
    }),
    // SSIS Studio Interactive Live Data Viewers commands (PR 7B)
    commands.register('ssisCanvas.attachDataViewer', {
      ...canvasAvailability,
      when: args => !!canvas(args)?.attachDataViewer,
      run: args => {
        const target = ssisCanvasOf(args)
        canvas(args)?.attachDataViewer?.(target?.constraintId)
      }
    }),
    commands.register('ssisDataViewer.find', {
      when: hasSsisDataViewerFindHandler,
      run: () => {
        triggerSsisDataViewerFind()
      }
    }),
    // SSIS Studio Semantic Git Diff (PR 7E)
    commands.register('ssisStudio.compareGitDiff', {
      run: args => {
        const target = ssisExplorerOf(args)
        const solId = target ? solutionIdFrom(args, ssisStudio) : undefined
        ssisStudio.openSemanticDiff(target ? {
          ...(solId ? { solutionId: solId } : {}),
          ...(target.projectId ? { projectId: target.projectId } : {}),
          ...(target.packageId ? { packageId: target.packageId } : {}),
          ...(target.relativePath ? { relativePath: target.relativePath } : {})
        } : undefined)
      }
    }),
    // SSIS Studio Opt-in Blueprint Update Check & Semantic Diff Preview (PR 8D)
    commands.register('ssisStudio.checkBlueprintUpdates', {
      when: args => blueprintsUsable(args, ssisStudio),
      run: args => {
        const target = ssisExplorerOf(args)
        const solId = target ? solutionIdFrom(args, ssisStudio) : undefined
        ssisStudio.openBlueprintUpdateModal(target ? {
          ...(solId ? { solutionId: solId } : {}),
          ...(target.packageId ? { packageId: target.packageId } : {}),
          ...(target.blueprintName ? { blueprintName: target.blueprintName } : {})
        } : undefined)
      }
    })
  ]
  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}
