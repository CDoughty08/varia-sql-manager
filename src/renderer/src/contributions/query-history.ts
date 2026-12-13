import type { Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'

/** Opens Local Query Execution History from View › Query History, Command Palette, or Alt+Shift+H / Ctrl+Shift+H. */
export function queryHistoryContribution(
  { commands, queryHistory }: Pick<Workbench, 'commands'> & { readonly queryHistory: Pick<Workbench['queryHistory'], 'open'> }
): Disposable {
  const registration = commands.register('view.queryHistory', {
    run: () => queryHistory.open()
  })
  return { dispose: () => registration.dispose() }
}
