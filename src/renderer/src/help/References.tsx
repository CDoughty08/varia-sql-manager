import { commandDescriptor, type CommandId } from '../../../shared/commands/catalog'
import { gestureAvailable, gestureDescriptor, type GestureId } from '../../../shared/commands/gestures'
import type { LessonContext } from '../../../shared/help/catalog'
import { lessonCommand, lessonContexts, lessonShortcut, settingValueLabel } from '../../../shared/help/references'
import { pagePath, settingDef, settingTitle, type SettingKey } from '../../../shared/settings/catalog'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { useCommandEnabled, useKeybindingsRevision } from '../core/useCommand'

export function CommandRef({ id, context }: { readonly id: CommandId; readonly context: LessonContext }) {
  const { platform, keybindings, settings } = useWorkbench()
  const { values } = useServiceSnapshot(settings)
  useKeybindingsRevision()
  const command = lessonCommand(id, platform, values), shortcut = lessonShortcut(id, context, platform, keybindings.getRules())
  return <span className="help-reference" data-help-command={id} data-help-context={context}>
    <strong>{command.path ?? command.title}</strong>{shortcut && ' '}
    {/* The context says where the key works, so a command without one shows neither. */}
    {shortcut && <><kbd>{shortcut}</kbd>{' '}<span className="help-muted">({lessonContexts[context].title})</span></>}
  </span>
}

/** A setting's name and applied value. In a sentence they are the link to its Options page; `ownLine` is for a setting that is a line of its own, which has room for the page's path and a button. */
export function SettingRef({ id, ownLine }: { readonly id: SettingKey; readonly ownLine?: boolean }) {
  const { settings, commands } = useWorkbench(), { values } = useServiceSnapshot(settings), def = settingDef(id)
  const path = pagePath(def.page).map(page => page.title).join(' › '), open = () => { void commands.execute('preferences.options', { settingsPage: def.page, setting: id }, 'toolbar') }
  if (!ownLine) return <span className="help-reference" data-help-setting={id}><button type="button" className="link-button" title={`Open Options › ${path}`} onClick={open}>{settingTitle(id)}: {settingValueLabel(id, values)}</button></span>
  return <span className="help-reference" data-help-setting={id}><strong>{settingTitle(id)}: {settingValueLabel(id, values)}</strong>{' '}
    <span className="help-muted">{path}</span>{' '}
    {/* Named by its setting too: a guide section can show several of these, and each must be told apart by ear. */}
    <button type="button" aria-label={`Open This Options Page for ${settingTitle(id)}`} onClick={open}>Open This Options Page</button>
  </span>
}

export function GestureRef({ id }: { readonly id: GestureId }) {
  const { gestures, platform, commands } = useWorkbench()
  useServiceSnapshot(gestures)
  return <span className="help-reference" data-help-gesture={id}><button type="button" className="link-button" title={`Open Options › ${pagePath('environment.shortcuts').map(page => page.title).join(' › ')}`}
    onClick={() => { void commands.execute('preferences.options', { settingsPage: 'environment.shortcuts', gesture: id }, 'toolbar') }}>{gestureDescriptor(id).title}</button>{' '}
    <span>{gestureAvailable(id, platform) ? gestures.label(id) : 'Unavailable on this platform'}</span></span>
}

/** Only explicit, non-executing entry points. Sample controls never dispatch application commands. */
export function GuideAction({ command, label }: { readonly command: 'connection.connect' | 'file.new'; readonly label: string }) {
  const { commands } = useWorkbench(), enabled = useCommandEnabled(command)
  const reason = enabled ? undefined : commands.unavailableReason(command) ?? commandDescriptor(command).unavailableHint
  return <button type="button" className="document-verb outline" data-help-action={command} disabled={!enabled} title={reason} onClick={() => { void commands.execute(command, undefined, 'toolbar') }}>{label}</button>
}
