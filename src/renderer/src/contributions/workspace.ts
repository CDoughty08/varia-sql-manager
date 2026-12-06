import type { Disposable } from '../core/types'
import type { CommandService } from '../core/commands'
import type { WorkspaceService } from '../services/workspace'

/** Registers the workspace-switching commands (`workspace.switchSql`, `workspace.switchSsis`, `workspace.toggle`). */
export function workspaceContribution({ commands, workspace }: { readonly commands: Pick<CommandService, 'register'>; readonly workspace: WorkspaceService }): Disposable {
  const registrations = [
    commands.register('workspace.switchSql', { run: () => { workspace.switchTo('sql') } }),
    commands.register('workspace.switchSsis', { run: () => { workspace.switchTo('ssis') } }),
    commands.register('workspace.toggle', { run: () => { workspace.toggle() } })
  ]
  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}
