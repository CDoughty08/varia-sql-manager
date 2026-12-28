import { nextFrame } from '../core/frame'
import { focusHeld, focusWhenDrawn } from '../core/modal'
import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { explorerNodeOf } from '../menus/targets'
import { isBigQueryConnection } from '../services/connection-availability'
import { serverItems } from './query'

/**
 * Registers the Deadlock Graph Viewer commands (`deadlocks.recent` and `deadlocks.openFile`):
 * - `View Recent Deadlocks…`: opens the Recent Deadlocks tab for the targeted SQL Server connection
 *   (from Activity Monitor's Memory Grants Pending tile, Object Explorer server menu, active document,
 *   selected Explorer node, or server picker).
 * - `Open Deadlock Graph…`: opens the file dialog to open one or more `.xdl` (or SQL/plan/XML) files.
 */
export function deadlocksContribution({
  commands,
  deadlocks,
  documents,
  connections,
  explorer,
  files,
  quickInput
}: Pick<Workbench, 'commands' | 'deadlocks' | 'documents' | 'connections' | 'explorer' | 'files' | 'quickInput'>): Disposable {
  const live = (id: string | undefined) => id !== undefined && connections.isLiveSqlServer(id) ? id : undefined

  const targetOf = (args?: CommandArgs): string | undefined => {
    const node = explorerNodeOf(args)
    if (node) return node.kind === 'server' && !node.lost ? live(node.connectionId) : undefined
    return live(documents.active?.connectionId) ?? live(explorer.menuNode(explorer.getSnapshot().selected)?.connectionId)
  }

  const openFor = (connectionId: string) => {
    try {
      deadlocks.open(connectionId)
      documents.focusActive()
    } catch (error) {
      commands.reportError(error instanceof Error ? error.message : 'The Deadlock Graph Viewer could not open.')
    }
  }

  const registrations = [
    commands.register('deadlocks.recent', {
      when: args => {
        // A named connection (Activity Monitor's tile) says itself why it cannot be read.
        if (args?.connectionId) return true
        const node = explorerNodeOf(args)
        return node ? node.kind === 'server' && !node.lost && connections.isLiveSqlServer(node.connectionId) : connections.liveSqlServer().length > 0
      },
      unavailable: () => connections.liveSqlServer().length ? undefined : 'Connect to a SQL Server first.',
      run: args => {
        if (args?.connectionId) {
          const explicit = live(args.connectionId)
          if (explicit) return openFor(explicit)
          const existing = connections.get(args.connectionId)
          if (existing && isBigQueryConnection(existing)) {
            commands.reportError('Recent deadlocks are only available on SQL Server connections.')
            return
          }
          const label = existing?.displayName || existing?.server || 'this server'
          commands.reportError(`Reconnect to ${label} to view its recent deadlocks.`)
          return
        }
        const connectionId = targetOf(args)
        if (connectionId) return openFor(connectionId)
        const choices = connections.liveSqlServer()
        if (choices.length === 1) return openFor(choices[0].id)
        quickInput.show({
          ariaLabel: 'View Recent Deadlocks',
          placeholder: 'Select a SQL Server to inspect recent deadlocks',
          noun: 'servers',
          items: serverItems(choices),
          onDidAccept: item => openFor(item.id)
        })
      }
    }),
    commands.register('deadlocks.openFile', {
      when: () => files.canRun(),
      run: async () => {
        if (!await files.open('xdl')) return
        const inSsis = () => typeof commands.effectiveWorkspace === 'function' && commands.effectiveWorkspace() === 'ssis'
        if (inSsis()) return
        if (!focusHeld()) documents.focusActive()
        focusWhenDrawn(nextFrame, () => { if (!inSsis()) documents.focusActive() }, { preserveUserInput: true })
      }
    })
  ]

  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}
