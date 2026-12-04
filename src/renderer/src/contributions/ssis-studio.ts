import type { CommandService } from '../core/commands'
import type { CommandArgs, Disposable } from '../core/types'
import { ssisExplorerOf } from '../menus/targets'
import type { SsisStudioService } from '../ssis-studio/SsisStudioService'

function projectIdFrom(args: CommandArgs | undefined, ssisStudio: SsisStudioService): string | undefined {
  const target = ssisExplorerOf(args)
  if (target?.projectId) return target.projectId
  const selected = ssisStudio.getSnapshot().selectedNodeKey
  if (selected?.startsWith('project:')) return selected.slice('project:'.length)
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
    })
  ]
  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}
