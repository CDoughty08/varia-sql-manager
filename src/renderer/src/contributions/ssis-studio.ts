import type { CommandService } from '../core/commands'
import type { CommandArgs, Disposable } from '../core/types'
import { ssisCanvasOf, ssisExplorerOf } from '../menus/targets'
import { getSsisCanvasController, triggerSsisDataViewerFind } from '../ssis-studio/canvas/canvas-registry'
import type { SsisStudioService } from '../ssis-studio/SsisStudioService'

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
    const pkgId = selected.slice('pkg:'.length)
    return ssisStudio.getSnapshot().workspace.projects.find(p => p.packages.some(pkg => pkg.id === pkgId))?.id
  }
  return undefined
}

/** Registers SSIS Studio Solution Explorer, Vault, and Workspace Trust commands. */
export function ssisStudioContribution({ commands, ssisStudio }: { readonly commands: Pick<CommandService, 'register'>; readonly ssisStudio: SsisStudioService }): Disposable {
  const registrations = [
    commands.register('ssisStudio.openSolution', { run: () => ssisStudio.openSolution().then(() => {}) }),
    commands.register('ssisStudio.newProject', {
      run: args => {
        const target = ssisExplorerOf(args)
        ssisStudio.openNewProjectModal(target?.nodeKind === 'solution' ? 'addToSolution' : undefined)
      }
    }),
    commands.register('ssisStudio.openStandalone', { run: () => ssisStudio.openStandalone().then(() => {}) }),
    commands.register('ssisStudio.closeSolution', { run: () => ssisStudio.closeSolution() }),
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
        return ssisStudio.trustWorkspace(target?.nodeKind === 'project' ? target.projectId : undefined)
      }
    }),
    commands.register('ssisStudio.revokeTrust', {
      run: args => {
        const target = ssisExplorerOf(args)
        return ssisStudio.revokeTrust(target?.nodeKind === 'project' ? target.projectId : undefined)
      }
    }),
    // SSIS Studio Control Flow & Event Handlers Canvas commands (PR 3A)
    commands.register('ssisCanvas.undo', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.undo() }
    }),
    commands.register('ssisCanvas.redo', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.redo() }
    }),
    commands.register('ssisCanvas.save', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.save() }
    }),
    commands.register('ssisCanvas.delete', {
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.deleteSelection(target?.nodeId, target?.constraintId)
      }
    }),
    commands.register('ssisCanvas.selectAll', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.selectAll() }
    }),
    commands.register('ssisCanvas.zoomFit', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.zoomFit() }
    }),
    commands.register('ssisCanvas.zoomIn', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.zoomIn() }
    }),
    commands.register('ssisCanvas.zoomOut', {
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.zoomOut() }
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
        if (ctrl?.setDisabled) ctrl.setDisabled(true, target?.nodeId)
        else ctrl?.toggleDisable(target?.nodeId)
      }
    }),
    commands.register('ssisCanvas.enable', {
      run: args => {
        const target = ssisCanvasOf(args)
        const ctrl = getSsisCanvasController(target?.packageId)
        if (ctrl?.setDisabled) ctrl.setDisabled(false, target?.nodeId)
        else ctrl?.toggleDisable(target?.nodeId)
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
      run: args => { getSsisCanvasController(ssisCanvasOf(args)?.packageId)?.autoLayout() }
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
    commands.register('ssisCanvas.edit', {
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.editSelected?.(target?.nodeId, target?.constraintId)
      }
    }),
    commands.register('ssisCanvas.openWinFormsEditor', {
      when: args => {
        const snap = ssisStudio.getSnapshot()
        if (!snap.workspace.hostState.supported || snap.winFormsSession !== null) return false
        const target = ssisCanvasOf(args)
        const pkgId = target?.packageId
        if (pkgId) {
          const ownerProject = snap.workspace.projects.find(p => p.packages.some(pkg => pkg.id === pkgId))
          if (ownerProject) return ownerProject.trusted
        }
        return snap.workspace.trusted
      },
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.openWinFormsEditor?.(target?.nodeId)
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
        const canvasTarget = ssisCanvasOf(args)
        if (canvasTarget?.nodeId) {
          void ssisStudio.runFindAllReferences(canvasTarget.nodeId, 'auto')
          return
        }
        const selected = snap.selectedNodeKey
        if (selected?.startsWith('conn:')) {
          const rest = selected.slice('conn:'.length)
          const sep = rest.indexOf(':')
          if (sep > 0) {
            const projId = rest.slice(0, sep)
            const connId = rest.slice(sep + 1)
            const conn = snap.workspace.projects.find(p => p.id === projId)?.connectionManagers.find(c => c.id === connId)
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
      when: args => {
        const target = ssisCanvasOf(args)
        if (target?.scopeKey?.includes('.EventHandlers[')) return false
        const ctrl = getSsisCanvasController(target?.packageId)
        return !!ctrl?.saveAsBlueprint && !ctrl.isEventHandlerScope?.()
      },
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.saveAsBlueprint?.(target?.nodeId)
      }
    }),
    commands.register('ssisCanvas.insertBlueprint', {
      when: args => {
        const target = ssisCanvasOf(args)
        if (target?.scopeKey?.includes('.EventHandlers[')) return false
        const ctrl = getSsisCanvasController(target?.packageId)
        return !!ctrl?.insertBlueprint && !ctrl.isEventHandlerScope?.()
      },
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.insertBlueprint?.()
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
    // SSIS Studio Interactive Live Data Viewers commands (PR 7B)
    commands.register('ssisCanvas.attachDataViewer', {
      run: args => {
        const target = ssisCanvasOf(args)
        getSsisCanvasController(target?.packageId)?.attachDataViewer?.(target?.constraintId)
      }
    }),
    commands.register('ssisDataViewer.find', {
      run: () => {
        triggerSsisDataViewerFind()
      }
    }),
    // SSIS Studio Semantic Git Diff (PR 7E)
    commands.register('ssisStudio.compareGitDiff', {
      run: args => {
        const target = ssisExplorerOf(args)
        ssisStudio.openSemanticDiff(target ? {
          ...(target.projectId ? { projectId: target.projectId } : {}),
          ...(target.packageId ? { packageId: target.packageId } : {}),
          ...(target.relativePath ? { relativePath: target.relativePath } : {})
        } : undefined)
      }
    }),
    // SSIS Studio Opt-in Blueprint Update Check & Semantic Diff Preview (PR 8D)
    commands.register('ssisStudio.checkBlueprintUpdates', {
      run: args => {
        const target = ssisExplorerOf(args)
        ssisStudio.openBlueprintUpdateModal(target ? {
          ...(target.packageId ? { packageId: target.packageId } : {}),
          ...(target.blueprintName ? { blueprintName: target.blueprintName } : {})
        } : undefined)
      }
    })
  ]
  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}
