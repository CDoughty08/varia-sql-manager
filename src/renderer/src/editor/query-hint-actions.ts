import type { CommandService } from '../core/commands'
import type { CommandArgs } from '../core/types'

export type QueryHintAction = () => void | Promise<void>
interface Grant {
  readonly current: () => boolean
  readonly run: QueryHintAction
}

const pending = new WeakMap<CommandArgs, Grant>()

/** Only the exact object made from a visible label can authorize one command. Tab IDs, JSON,
 * SQL, language responses and command replays do not carry grants. Check again after observers. */
export const queryHintActions = {
  async execute(commands: Pick<CommandService, 'execute'>, tabId: string, current: () => boolean, run: QueryHintAction) {
    if (!current()) return
    const args = Object.freeze({ tabId })
    pending.set(args, { current, run })
    try { await commands.execute('editor.activateQueryHint', args, 'toolbar') }
    finally { pending.delete(args) }
  },

  valid(args?: CommandArgs): boolean {
    return !!args && !!pending.get(args)?.current()
  },

  async accept(args?: CommandArgs) {
    if (!args) return
    const grant = pending.get(args)
    pending.delete(args)
    if (grant?.current()) await grant.run()
  }
}
