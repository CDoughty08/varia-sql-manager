import type { PointerEvent } from 'react'
import { isElement } from './core/focus'
import { leftBehind } from './core/keep-focus'
import { useServiceSelector, useWorkbench } from './core/WorkbenchContext'
import { useCommandEnabled, useKeybindingLabel } from './core/useCommand'
import type { CommandArgs, CommandId } from './core/types'
import type { IconId } from '../../shared/icons'
import Icon from './Icon'
import { withKey } from './query-context'
import { mainWindowDocument, type EditorGroupSnapshot } from './services/editor-groups'

const emptyGroups: EditorGroupSnapshot = { groups: [], activeGroup: '' }
const noGroups = { subscribe: () => () => {}, getSnapshot: () => emptyGroups }
const keepFocus = (event: PointerEvent<HTMLButtonElement>) => {
  if (event.button !== 0) return
  const active = event.currentTarget.ownerDocument.activeElement
  // Inline editors (tab rename, designer cells) and popovers commit or dismiss on blur; let the click blur them first.
  if (isElement(active) && leftBehind(active)) return
  event.preventDefault()
}

/**
 * The header's search box (the command centre): it opens Search, which finds open queries, commands and the servers'
 * objects (Search Objects' search), in a widget that opens below it. Its key is SSMS's Ctrl+Q on Windows; F1 still opens
 * the command palette.
 */
export function CommandCentre() {
  const { commands } = useWorkbench()
  const key = useKeybindingLabel('workbench.search')
  return <button type="button" className="ui-button command-centre" aria-label="Search" aria-keyshortcuts={key?.aria} title={withKey('Search open queries, commands and objects', key)}
    onClick={event => void commands.execute('workbench.search', { anchor: event.currentTarget }, 'toolbar')}>
    <Icon name="search" /><span className="command-centre-text">Search commands, queries and objects</span><span className="command-centre-short">Search</span>{key && <kbd>{key.text}</kbd>}
  </button>
}

function ToolButton({ id, icon, name, title, className, args, dirty, fold }: { id: CommandId; icon: IconId; name: string; title: string; className?: string; args?: CommandArgs; dirty?: boolean; fold?: 1 | 2 }) {
  const { commands } = useWorkbench()
  const enabled = useCommandEnabled(id, args)
  const key = useKeybindingLabel(id)
  return <button type="button" className={className ? `ui-button icon-button ${className}` : 'ui-button icon-button'} aria-label={name} title={withKey(title, key)} disabled={!enabled} data-fold={fold}
    onPointerDown={keepFocus} onClick={() => void commands.execute(id, args, 'toolbar')}><Icon name={icon} />{dirty && <span className="save-dirty-dot" aria-hidden="true" />}</button>
}

/**
 * The Standard toolbar in the header: Connect, New query, the file commands and Activity Monitor as icon buttons. Each
 * query tab mounts its own QueryBar with Execute, Cancel, Plan and its server and database lists. Every button runs a
 * catalogue command, and those with `fold` give way in a narrow title bar, 1 first. `covered`, it only holds its place, for the toolbar of SSIS Studio over it.
 */
export default function StandardToolbar({ covered = false }: { readonly covered?: boolean }) {
  const { documents, editorGroups } = useWorkbench()
  const activeId = useServiceSelector(documents, snapshot => snapshot.activeId)
  const shownId = useServiceSelector(editorGroups ?? noGroups, snapshot => mainWindowDocument(snapshot, activeId))
  const dirty = useServiceSelector(documents, snapshot => !!shownId && !!snapshot.documents.find(doc => doc.id === shownId)?.dirty)

  return <div className="header-toolbar" role="toolbar" aria-label="Standard" inert={covered}>
    <ToolButton id="connection.connect" icon="plug" name="Connect" title="Connect to Server…" />
    <span className="toolbar-divider" aria-hidden="true" />
    <ToolButton id="file.new" icon="new-file" name="New query" title="New Query" />
    <ToolButton id="file.open" icon="folder-opened" name="Open" title="Open File…" fold={2} />
    <ToolButton id="file.save" icon="save" name="Save" title="Save" dirty={dirty} fold={2} />
    <ToolButton id="file.saveAll" icon="save-all" name="Save All" title="Save All" fold={1} />
    <span className="toolbar-divider" data-fold={1} aria-hidden="true" />
    {/* SSMS's toolbar button: the server of the active query, else the one selected in Object Explorer. */}
    <ToolButton id="activity.open" icon="pulse" name="Activity Monitor" title="Activity Monitor" fold={1} />
  </div>
}
