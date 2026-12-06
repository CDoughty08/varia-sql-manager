import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { KeybindingLabel } from '../../../shared/commands/keybindings'
import type { CommandArgs, CommandId } from './types'
import { useWorkbench } from './WorkbenchContext'

/**
 * Whether the command can run now (with `args`, when a button acts on something); buttons use it so the toolbar, menus,
 * and keys agree. It is read again whenever the component renders, so arguments from its own state stay current.
 */
export function useCommandEnabled(id: CommandId, args?: CommandArgs): boolean {
  const { commands } = useWorkbench()
  const snapshot = () => commands.isEnabled(id, args)
  // These hooks give the same snapshot to server rendering, so the markup tests can draw what uses them.
  return useSyncExternalStore(useEnablementChanges(args !== undefined), snapshot, snapshot)
}

/** `useCommandEnabled` for several commands at once, such as a toolbar's buttons, in their order. */
export function useCommandsEnabled(items: readonly { readonly id: CommandId; readonly args?: CommandArgs }[]): readonly boolean[] {
  const { commands } = useWorkbench()
  const targeted = items.some(item => item.args !== undefined)
  // A string is a snapshot React can compare; a new array each time would never settle.
  const snapshot = () => items.map(item => commands.isEnabled(item.id, item.args) ? '1' : '0').join('')
  const mask = useSyncExternalStore(useEnablementChanges(targeted), snapshot, snapshot)
  return useMemo(() => Array.from(mask, flag => flag === '1'), [mask])
}

/** Whether each command's `toggled` condition holds, for buttons that show it (`aria-pressed`), in their order. */
export function useCommandsToggled(ids: readonly CommandId[], args?: CommandArgs): readonly boolean[] {
  const { commands } = useWorkbench()
  const snapshot = () => ids.map(id => commands.isToggled(id, args) ? '1' : '0').join('')
  const mask = useSyncExternalStore(useEnablementChanges(args !== undefined), snapshot, snapshot)
  return useMemo(() => Array.from(mask, flag => flag === '1'), [mask])
}

function useEnablementChanges(targeted: boolean): (listener: () => void) => () => void {
  const { commands, context } = useWorkbench()
  return useCallback((listener: () => void) => {
    // ContextKeys tracks active document/connection state; targeted commands (`args !== undefined`) may inspect background tabs or connections.
    const unsubscribe = !targeted && typeof context.subscribeKeys === 'function'
      ? context.subscribeKeys(listener)
      : context.subscribe(listener)
    const handlers = commands.onDidChangeHandlers(listener)
    return () => { unsubscribe(); handlers.dispose() }
  }, [commands, context, targeted])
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
