import { useCallback, useLayoutEffect, useRef, type KeyboardEvent } from 'react'
import { paneTitles as sqlPaneTitles, type PaneId } from '../../../shared/layouts'
import type { SsisPaneId } from '../../../shared/ssis-studio/layouts'
import type { WorkspaceId } from '../../../shared/workspace'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { popoutTabTitle } from '../core/gestures'
import { useMenuTarget } from '../menus/useMenuTarget'
import Icon from '../Icon'
import { paneDrag } from './drag'
import { placeHost } from './place'

export interface PopoutView<TPopoutPaneId extends string = string> {
  readonly id: string
  readonly panes: readonly TPopoutPaneId[]
  readonly active: TPopoutPaneId
}
export interface PopoutCommands<TPopoutPaneId extends string = string> {
  select(windowId: string, pane: TPopoutPaneId): void
  /** Docks a panel back in the main window, where it was before it popped out. */
  moveToMain(pane: TPopoutPaneId): void
  close(pane: TPopoutPaneId): void
  /** A tab's drag ended (dropped anywhere, or cancelled): the main window's compass goes. */
  dragEnded(): void
}

/** A panel's slot in its popout window: its content (the pane host) moves in while the slot is mounted. */
function PopoutSlot({ host, parking, hidden }: { host: HTMLElement; parking: HTMLElement | null; hidden: boolean }) {
  const slot = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = slot.current
    if (!element) return
    placeHost(host, element)
    // Back to the main window's parking only if it is still here: it may already be docked again.
    return () => { if (host.parentElement === element && parking) placeHost(host, parking) }
  }, [host, parking])
  return <div className="popout-slot dock-slot" ref={slot} hidden={hidden} />
}

function PopoutTab<TPopoutPaneId extends string>({
  view,
  pane,
  commands,
  workspace,
  titles
}: {
  view: PopoutView<TPopoutPaneId>
  pane: TPopoutPaneId
  commands: PopoutCommands<TPopoutPaneId>
  workspace: WorkspaceId
  titles: Readonly<Record<string, string>>
}) {
  const { menus, gestures } = useWorkbench()
  const menuFor = useServiceSnapshot(menus.menuFor)
  // The tooltip names Move Back into Main Window's gesture: a remap re-renders it.
  useServiceSnapshot(gestures)
  const element = useRef<HTMLDivElement | null>(null)
  const register = useMenuTarget<HTMLDivElement>(() => ({
    kind: 'dockTab',
    pane: pane as PaneId | SsisPaneId,
    popout: true,
    workspace
  }))
  const ref = useCallback((node: HTMLDivElement | null) => { element.current = node; register(node) }, [register])
  const selected = view.active === pane
  const choose = () => commands.select(view.id, pane)
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const at = view.panes.indexOf(pane)
    const next = event.key === 'ArrowRight' ? view.panes[(at + 1) % view.panes.length] : event.key === 'ArrowLeft' ? view.panes[(at + view.panes.length - 1) % view.panes.length]
      : event.key === 'Home' ? view.panes[0] : event.key === 'End' ? view.panes.at(-1) : undefined
    if (next) {
      event.preventDefault()
      commands.select(view.id, next)
      element.current?.parentElement?.querySelector<HTMLElement>(`[data-popout-tab="${next}"]`)?.focus()
    } else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose() }
  }
  const title = titles[pane] ?? pane
  return <div ref={ref} className={`popout-tab${selected ? ' active' : ''}`} role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1} data-popout-tab={pane}
    aria-haspopup="menu" aria-expanded={!!menuFor && menuFor === element.current} draggable title={popoutTabTitle(gestures)}
    onClick={event => { if (!(event.target as Element).closest('button')) choose() }} onKeyDown={key}
    onDoubleClick={event => { if (gestures.matches('popout.returnToMain', event) && !(event.target as Element).closest('button')) commands.moveToMain(pane) }}
    onDragStart={event => paneDrag.start(pane, event.dataTransfer, workspace)} onDragEnd={() => { paneDrag.end(); commands.dragEnded() }}>
    <span className="popout-tab-title">{title}</span>
    <button type="button" className="icon-button popout-tab-close" tabIndex={-1} aria-label={'Close ' + title} title="Close"
      onClick={() => commands.close(pane)}><Icon name="close" /></button>
  </div>
}

/**
 * A popout window's frame: its panels' tabs (dragged onto the main window, they dock there), the button that moves them
 * all back, and the panels themselves, the selected one showing. The OS draws the window's title bar.
 */
export default function PopoutFrame<TPopoutPaneId extends string>({
  view,
  hosts,
  parking,
  commands,
  workspace = 'sql',
  paneTitles = sqlPaneTitles
}: {
  view: PopoutView<TPopoutPaneId>
  hosts: Readonly<Record<string, HTMLElement>>
  parking: HTMLElement | null
  commands: PopoutCommands<TPopoutPaneId>
  workspace?: WorkspaceId
  paneTitles?: Readonly<Record<string, string>>
}) {
  const label = view.panes.map(pane => paneTitles[pane] ?? pane).join(', ')
  return <div className="popout-window" data-popout={view.id} data-workspace={workspace === 'ssis' ? 'ssis-popout' : undefined}>
    <div className="popout-header">
      <div className="popout-tabs" role="tablist" aria-label={'Panels in this window: ' + label}>
        {view.panes.map(pane => <PopoutTab key={pane} view={view} pane={pane} commands={commands} workspace={workspace} titles={paneTitles} />)}
      </div>
      <button type="button" className="icon-button popout-dock" aria-label="Move Back into Main Window" title="Move Back into Main Window"
        onClick={() => {
          const ordered = view.panes.includes(view.active)
            ? [...view.panes.filter(pane => pane !== view.active), view.active]
            : [...view.panes]
          ordered.forEach(pane => commands.moveToMain(pane))
        }}><Icon name="window-return" /></button>
    </div>
    <div className="popout-content">
      {view.panes.map(pane => <PopoutSlot key={pane} host={hosts[pane]} parking={parking} hidden={pane !== view.active} />)}
    </div>
  </div>
}
