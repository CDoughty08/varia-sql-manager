import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import { DockviewDefaultTab, themeDark, themeLight, type AddPanelPositionOptions, type DockviewApi, type IDockviewPanel, type IDockviewPanelHeaderProps, type IDockviewPanelProps } from 'dockview-react'
import type { ApiResult } from '../../../shared/contracts'
import type { GenericLayoutLoad, GenericLayoutState, GenericPopoutLayout, GenericWorkspaceLayout } from '../../../shared/dock-layout-schema'
import type { PaneId } from '../../../shared/layouts'
import type { SsisPaneId } from '../../../shared/ssis-studio/layouts'
import type { ThemeType } from '../../../shared/theme/types'
import type { WorkspaceId } from '../../../shared/workspace'
import type { DockSide } from '../contributions/shell'
import { paneTabTitle } from '../core/gestures'
import EmptyState from '../kit/EmptyState'
import { useMenuTarget } from '../menus/useMenuTarget'
import { placeHost } from '../popouts/place'
import type { PaneLocation } from '../services/panes'
import type { DockPopoutRecord } from './DockPopoutManager'

export interface ReturnLocation<TPaneId extends string> {
  readonly reference?: TPaneId
  readonly position: 'center' | 'left' | 'right' | 'top' | 'bottom'
  readonly index?: number
  readonly edge?: boolean
  readonly width: number
  readonly height: number
}

export interface PanelPlacementDefaults {
  readonly minimumWidth: number
  readonly minimumHeight: number
  readonly initialWidth?: number
  readonly initialHeight?: number
  readonly position?: AddPanelPositionOptions
  readonly afterAdd?: (panel: IDockviewPanel) => void
}

export interface WorkspaceShellHandle<TPaneId extends string> {
  manage(mode?: 'save' | 'load'): void
  reset(): void
  reveal(id: TPaneId, options?: { focus?: boolean; raise?: boolean; raiseInactive?: boolean }): void
  close(id: TPaneId): void
  /** Programmatic close bypassing `beforeClose` (used after a higher-level close/unload flow already confirmed dirty state). */
  forceClose(id: TPaneId): void
  location(id: TPaneId): PaneLocation
  moveToWindow(id: TPaneId): void
  moveToMainWindow(id: TPaneId): void
  dockAt(id: TPaneId, side: DockSide): void
  tabWith(id: TPaneId, other: TPaneId): void
  flush(closing?: boolean): Promise<void>
  closeCancelled(): void
  /** Internal escape hatches for workspace-specific wrappers (e.g. SQL output yield / toggle). */
  getApi(): DockviewApi | null
  isReady(): boolean
  isShowing(id: TPaneId): boolean
  popoutRecordOf(id: string): DockPopoutRecord<string> | undefined
  selectInPopout(windowId: string, pane: string): void
  publishVisibility(): void
  notifyChanged(source?: 'grid' | 'popout'): void
}

export interface DockShellProps<
  TPaneId extends string,
  TPopoutPaneId extends TPaneId,
  TLayout extends GenericWorkspaceLayout<TPopoutPaneId>,
  TState extends GenericLayoutState<TLayout>
> {
  readonly workspace: WorkspaceId
  readonly rootClass: string
  readonly dockClassName?: string
  readonly paneIds: readonly TPaneId[]
  readonly paneTitles: Readonly<Record<TPaneId, string>>
  readonly canPopOut: (id: string) => id is TPopoutPaneId
  readonly emptyActionLabel: string
  readonly emptyActionPane: TPaneId
  readonly layoutManagerTitle: string
  readonly layoutManagerPlaceholder: string
  readonly hidden?: boolean
  readonly panes: Readonly<Record<TPaneId, ReactNode>>
  readonly emptyState: () => TState
  readonly defaultLayout: (width: number, height: number) => TLayout
  readonly parseLayout: (value: unknown) => TLayout
  readonly withoutHeaderState: (layout: TLayout) => TLayout
  readonly mergeHiddenPopoutLayout: (current: TLayout, popped: readonly GenericPopoutLayout<TPopoutPaneId>[]) => TLayout
  readonly hidesHeader: (group: { readonly location: string; readonly panels: readonly string[] }, panelTabs: boolean) => boolean
  readonly dockReference: <T extends { readonly id: string; readonly location: string }>(id: TPaneId, panels: readonly T[]) => T | undefined
  readonly loadLayouts: () => Promise<ApiResult<GenericLayoutLoad<TState>>>
  readonly saveLayouts: (state: TState) => Promise<ApiResult<void>>
  readonly importLayout: () => Promise<ApiResult<TLayout | null>>
  readonly exportLayout: (layout: TLayout) => Promise<ApiResult<boolean>>
  readonly panelDefaults: (id: TPaneId, api: DockviewApi, previous?: ReturnLocation<TPaneId>) => PanelPlacementDefaults
  readonly tabIndexFor?: (id: TPaneId, targetPanels: readonly string[]) => number | undefined
  readonly onTabClick?: (id: TPaneId) => void
  readonly onPopoutSelect?: (id: TPopoutPaneId) => void
  readonly onPublishVisibility: (
    api: DockviewApi,
    helpers: {
      showing: (id: TPaneId) => boolean
      selected: (id: TPaneId) => boolean
      location: (id: TPaneId) => PaneLocation
      recordOf: (id: string) => DockPopoutRecord<TPopoutPaneId> | undefined
    }
  ) => void
  readonly beforeClose?: (id: TPaneId) => boolean | Promise<boolean>
  readonly beforeApply?: (api: DockviewApi) => void
  readonly afterApply?: (api: DockviewApi) => void
  readonly onSnapshot?: (layout: TLayout) => TLayout
  readonly onLayoutChange?: (api: DockviewApi) => void
  readonly onRevealPanel?: (panel: IDockviewPanel) => void
  readonly onRestored?: (api: DockviewApi) => void
}

export interface PaneHosts {
  readonly hosts: Record<string, HTMLElement>
  readonly parking: RefObject<HTMLDivElement | null>
}

export interface PaneShellContextValue {
  readonly workspace: WorkspaceId
  readonly paneTitles: Readonly<Record<string, string>>
  readonly emptyActionLabel: string
  readonly emptyActionPane: string
  close(id: string): void
  reveal(id: string): void
  onTabClick?(id: string): void
}

export const PaneContext = createContext<PaneHosts | null>(null)
export const PaneShellContext = createContext<PaneShellContextValue | null>(null)
export const RestoredContext = createContext(false)

function Pane({ api }: IDockviewPanelProps) {
  const content = useContext(PaneContext)!, slot = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const host = content.hosts[api.id], element = slot.current
    if (element && host) placeHost(host, element)
    return () => { const parking = content.parking.current; if (element && parking && host?.parentElement === element) placeHost(host, parking) }
  }, [api.id, content])
  return <div className="dock-slot" ref={slot} />
}

export const dockComponents = { workbench: Pane }

export const dockThemes = {
  dark: { ...themeDark, name: 'varia-dark', className: 'dockview-theme-dark varia-dock' },
  light: { ...themeLight, name: 'varia-light', className: 'dockview-theme-light varia-dock' }
} satisfies Record<ThemeType, typeof themeDark>

export function paneHost(id: string, workspace: WorkspaceId): HTMLDivElement {
  const host = document.createElement('div')
  host.className = 'dock-pane'
  host.dataset.pane = id
  host.dataset.paneWorkspace = workspace
  return host
}

export function EmptyWorkspace() {
  const shell = useContext(PaneShellContext)!, restored = useContext(RestoredContext)
  if (!restored) return null
  return <EmptyState className="dock-empty" icon="layout" title="All panels are closed." detail="Open a panel from the Window menu."
    actions={[{ label: shell.emptyActionLabel, run: () => shell.reveal(shell.emptyActionPane) }]} />
}

export function PaneTab(props: IDockviewPanelHeaderProps) {
  const shell = useContext(PaneShellContext)!, element = useRef<HTMLDivElement>(null)
  const menuTarget = useMenuTarget<HTMLDivElement>(() => ({
    kind: 'dockTab',
    pane: props.api.id as PaneId | SsisPaneId,
    popout: false,
    workspace: shell.workspace
  }))
  const ref = useCallback((node: HTMLDivElement | null) => { element.current = node; menuTarget(node) }, [menuTarget])
  const label = shell.paneTitles[props.api.id] ?? props.api.id
  useEffect(() => { element.current?.querySelector('button')?.setAttribute('aria-label', 'Close ' + label) }, [label])
  return <div ref={ref} className="pane-tab" data-pane-tab={props.api.id} data-pane-workspace={shell.workspace}
    onClick={event => { if (!(event.target as HTMLElement).closest('button')) shell.onTabClick?.(props.api.id) }}>
    <DockviewDefaultTab {...props} closeActionOverride={() => shell.close(props.api.id)} title={paneTabTitle()} />
  </div>
}

export function computeReturnLocation<TPaneId extends string>(
  api: DockviewApi | null,
  root: HTMLElement | null,
  id: TPaneId
): ReturnLocation<TPaneId> | undefined {
  const panel = api?.getPanel(id)
  if (!panel || panel.api.location.type !== 'grid' || !root) return undefined
  const box = panel.group.element.getBoundingClientRect(), sibling = panel.group.panels.find(item => item.id !== id)
  const reference = sibling ?? api?.panels.filter(item => item.group !== panel.group && item.api.location.type === 'grid').sort((a, b) => {
    const score = (item: typeof a) => {
      const other = item.group.element.getBoundingClientRect()
      const horizontalOverlap = Math.max(0, Math.min(box.right, other.right) - Math.max(box.x, other.x))
      const verticalOverlap = Math.max(0, Math.min(box.bottom, other.bottom) - Math.max(box.y, other.y))
      const gap = Math.min(Math.abs(box.right - other.x), Math.abs(box.x - other.right), Math.abs(box.bottom - other.y), Math.abs(box.y - other.bottom))
      return gap * 1000 - Math.max(horizontalOverlap, verticalOverlap)
    }
    return score(a) - score(b)
  })[0]
  const other = reference?.group.element.getBoundingClientRect()
  const position = sibling ? 'center' : other ? (box.right <= other.x + 2 ? 'left' : box.x >= other.right - 2 ? 'right' : box.bottom <= other.y + 2 ? 'top' : 'bottom') : 'right'
  const rect = root.getBoundingClientRect()
  const edge = position !== 'center' && (position === 'left' || position === 'right'
    ? Math.abs(box.y - rect.y) < 2 && Math.abs(box.bottom - rect.bottom) < 2
    : Math.abs(box.x - rect.x) < 2 && Math.abs(box.right - rect.right) < 2)
  return { reference: reference?.id as TPaneId | undefined, position, ...sibling ? { index: panel.group.panels.indexOf(panel) } : {}, edge, width: box.width, height: box.height }
}
