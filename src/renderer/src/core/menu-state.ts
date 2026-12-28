import type { CommandId } from '../../../shared/commands/catalog'
import type { ContextKeys } from '../../../shared/commands/context-keys'
import { menuCommandIds, toggleCommandIds, type MenuState } from '../../../shared/commands/menus'
import type { WorkspaceId } from '../../../shared/workspace'
import type { CommandService } from './commands'
import { onUnexpectedError } from './errors'
import { browserTimers, type Timers } from './timers'
import type { CommandArgs, Disposable } from './types'
import { windows } from './windows'

/** Which native menu commands are unavailable and which checkboxes are on. */
export function computeMenuState(
  commands: Pick<CommandService, 'isEnabled' | 'isToggled'>,
  state?: Partial<ContextKeys>,
  commandArgs?: (id: CommandId) => CommandArgs | undefined
): MenuState {
  const argsFor = (id: CommandId): CommandArgs | undefined => {
    const extra = commandArgs?.(id)
    if (!extra) return state ? { state } : undefined
    return state ? { ...extra, state: { ...state, ...extra.state } } : extra
  }
  return {
    disabled: menuCommandIds.filter(id => !commands.isEnabled(id, argsFor(id))),
    checked: toggleCommandIds.filter(id => commands.isToggled(id, argsFor(id)))
  }
}

export type { Timers } from './timers'
const delay = 50

/**
 * Sends the native menu's state to main: at once on start, then 50 ms after a context or handler change (later changes
 * join the pending send), and only when it differs from what was last sent. `flush` sends synchronously, before a menu opens.
 */
export class MenuStatePublisher implements Disposable {
  private timer: unknown
  private last = ''
  private stop?: () => void
  constructor(private readonly options: {
    commands: Pick<CommandService, 'isEnabled' | 'isToggled' | 'onDidChangeHandlers'>
    context: { subscribe(listener: () => void): () => void; getState?(workspace?: WorkspaceId): ContextKeys }
    mainWorkspace?: () => WorkspaceId
    commandArgs?: (id: CommandId, workspace: WorkspaceId | undefined) => CommandArgs | undefined
    send(state: MenuState): void
    timers?: Timers
  }) {}
  private get timers(): Timers { return this.options.timers ?? browserTimers }
  /** Starts publishing; the returned handle stops it (React effects start and stop it again in development). */
  start(): Disposable {
    this.stop?.()
    const unsubscribe = this.options.context.subscribe(() => this.schedule())
    const handlers = this.options.commands.onDidChangeHandlers(() => this.schedule())
    const stop = () => {
      unsubscribe(); handlers.dispose(); this.cancel()
      if (this.stop === stop) this.stop = undefined
    }
    this.stop = stop
    this.flush()
    return { dispose: stop }
  }
  flush(): void {
    this.cancel()
    try {
      const mainWs = this.options.mainWorkspace?.() ?? (windows.hasMainWorkspace() ? windows.workspaceOf(windows.main) : undefined)
      const mainState = this.options.context.getState?.(mainWs)
      const activeWorkspace = mainWs ?? mainState?.activeWorkspace
      const perCommand = this.options.commandArgs ? (id: CommandId) => this.options.commandArgs!(id, activeWorkspace) : undefined
      const state = computeMenuState(this.options.commands, activeWorkspace ? { activeWorkspace } : undefined, perCommand), text = JSON.stringify(state)
      if (text === this.last) return
      this.last = text
      this.options.send(state)
    } catch (error) { onUnexpectedError(error) }
  }
  // The first change starts the timer and later ones join it, so a stream of changes still publishes every 50 ms.
  private schedule(): void {
    if (this.timer !== undefined) return
    this.timer = this.timers.setTimeout(() => { this.timer = undefined; this.flush() }, delay)
  }
  private cancel(): void {
    if (this.timer === undefined) return
    this.timers.clearTimeout(this.timer)
    this.timer = undefined
  }
  dispose(): void { this.stop?.(); this.cancel() }
}
