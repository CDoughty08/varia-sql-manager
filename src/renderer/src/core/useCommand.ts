import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { KeybindingLabel } from '../../../shared/commands/keybindings'
import type { CommandArgs, CommandId } from './types'
import type { WorkspaceId } from '../../../shared/workspace'
import { useWorkbench, useWorkspaceScope } from './WorkbenchContext'

/** A button's command is judged in the button's own workspace: a query window keeps its commands while the main window shows SSIS Studio. */
export const scoped = (args: CommandArgs | undefined, workspace: WorkspaceId | undefined): CommandArgs | undefined =>
  workspace ? { ...args, state: { activeWorkspace: workspace, ...args?.state } } : args

/**
 * Whether the command can run now (with `args`, when a button acts on something); buttons use it so the toolbar, menus,
 * and keys agree. It is read again whenever the component renders, so arguments from its own state stay current.
 */
export function useCommandEnabled(id: CommandId, args?: CommandArgs): boolean {
  const { commands } = useWorkbench(), workspace = useWorkspaceScope()
  const snapshot = () => commands.isEnabled(id, scoped(args, workspace))
  // These hooks give the same snapshot to server rendering, so the markup tests can draw what uses them.
  return useSyncExternalStore(useEnablementChanges(args !== undefined), snapshot, snapshot)
}

/** `useCommandEnabled` for several commands at once, such as a toolbar's buttons, in their order. */
export function useCommandsEnabled(items: readonly { readonly id: CommandId; readonly args?: CommandArgs }[]): readonly boolean[] {
  const { commands } = useWorkbench(), workspace = useWorkspaceScope()
  const targeted = items.some(item => item.args !== undefined)
  // A string is a snapshot React can compare; a new array each time would never settle.
  const snapshot = () => items.map(item => commands.isEnabled(item.id, scoped(item.args, workspace)) ? '1' : '0').join('')
  const mask = useSyncExternalStore(useEnablementChanges(targeted), snapshot, snapshot)
  return useMemo(() => Array.from(mask, flag => flag === '1'), [mask])
}

/** Whether each command's `toggled` condition holds, for buttons that show it (`aria-pressed`), in their order. */
export function useCommandsToggled(items: readonly { readonly id: CommandId; readonly args?: CommandArgs }[]): readonly boolean[] {
  const { commands } = useWorkbench(), workspace = useWorkspaceScope()
  const snapshot = () => items.map(item => commands.isToggled(item.id, scoped(item.args, workspace)) ? '1' : '0').join('')
  const mask = useSyncExternalStore(useEnablementChanges(items.some(item => item.args !== undefined)), snapshot, snapshot)
  return useMemo(() => Array.from(mask, flag => flag === '1'), [mask])
}

function useEnablementChanges(targeted: boolean): (listener: () => void) => () => void {
  const { commands, context } = useWorkbench(), workspace = useWorkspaceScope()
  return useCallback((listener: () => void) => {
    // ContextKeys tracks active document/connection state; targeted commands (`args !== undefined`) may inspect background tabs or connections.
    const unsubscribe = !targeted && typeof context.subscribeKeys === 'function'
      ? context.subscribeKeys(listener, workspace)
      : context.subscribe(listener)
    const handlers = commands.onDidChangeHandlers(listener)
    return () => { unsubscribe(); handlers.dispose() }
  }, [commands, context, targeted, workspace])
}

/**
 * Re-renders the component whenever the keybinding rules change (a remap on the Shortcuts page), so labels and tooltips
 * it reads from `keybindings.lookup` follow. Returns the rules' revision.
 */
export function useKeybindingsRevision(): number {
  const { keybindings } = useWorkbench()
  const revision = () => keybindings.getRevision()
  return useSyncExternalStore(keybindings.subscribe, revision, revision)
}

/** The command's primary keybinding as shown on this platform, for tooltips and hints; it follows remaps. */
export function useKeybindingLabel(id: CommandId): KeybindingLabel | undefined {
  useKeybindingsRevision()
  return useWorkbench().keybindings.lookup(id)
}
