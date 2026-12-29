import type { ReactNode } from 'react'
import type { DockviewApi, DockviewGroupPanel, IDockviewPanelHeaderProps, IDockviewPanelProps, IWatermarkPanelProps, SerializedDockview } from 'dockview-react'
import type { EditorPopoutBounds } from '../../../shared/editor-groups'
import type { IconId } from '../../../shared/icons'
import type { WorkspaceId } from '../../../shared/workspace'
import type { Disposable } from '../core/types'
import type { KeptLength } from '../popouts/kept-length'
import type { MenuTarget } from '../menus/targets'
import type { EditorGroupService } from '../services/editor-groups'
import type { EditorStatusService } from '../services/editor-status'

/** Minimal reactive external store contract accepted by shared editor-group surfaces. */
export interface ExternalStore<TSnapshot> {
  getSnapshot(): TSnapshot
  subscribe(listener: () => void): () => void
}

/** Optional inline tab-rename store (used by SQL Workbench; omitted by workspaces without inline tab rename). */
export interface TabRenameHost extends ExternalStore<{ readonly id: string; readonly returnTo?: HTMLElement | null }> {
  start(id: string, returnTo?: HTMLElement | null): void
}

export type TabDialect = 'tsql' | 'bigquery' | 'cross'

/** Generic metadata for one document tab shown in `TabShelves` and `GenericDocumentTab`. */
export interface TabDocumentItem {
  readonly id: string
  readonly name: string
  /** First line only when the subtitle carries part of the name. Lists and accessible labels keep the full name. */
  readonly tabLabel?: string
  readonly dirty: boolean
  readonly pinned?: boolean
  readonly icon: IconId
  readonly iconLabel: string
  /** A query's language, which tints its icon. */
  readonly dialect?: TabDialect
  readonly accentColor?: string
  readonly subtitle?: string
  readonly tooltip: string
  /** Optional override for the overflow popover item tooltip (defaults to `tooltip`). */
  readonly overflowTooltip?: string
  /** Signature string for overflow popover change detection (defaults to `overflowTooltip ?? tooltip`). */
  readonly overflowKey?: string
  /** Optional badge marker carried onto overflow popover buttons (e.g. SQL multi-server mode). */
  readonly overflowBadge?: string
  readonly ariaDescription?: string
  readonly canPin: boolean
  readonly canRename: boolean
  readonly canPopOut: boolean
  readonly busy?: boolean
  readonly pinDisabled?: boolean
  readonly closeTitle?: string
  readonly readOnly?: boolean
}

/** What a tab shows of its connection and its run, for a list row that stands for the tab. */
export interface TabMarks {
  readonly environment?: string
  /** What the environment labels, where that is not the document's own server ("2 Production"). */
  readonly environmentAbout?: string
  /** The run's state in words; `waiting` when it waits for an answer. */
  readonly run?: string
  readonly waiting?: boolean
}

export interface TabDocumentSnapshot {
  readonly documents: readonly TabDocumentItem[]
  readonly activeId: string
  readonly busy?: boolean
}

export interface TabPanelContext {
  readonly api: IDockviewPanelProps['api']
  readonly windowId?: string
  readonly status?: EditorStatusService
}

export interface TabHeaderContext {
  readonly props: IDockviewPanelHeaderProps
  readonly api: IDockviewPanelHeaderProps['api']
  readonly containerApi: IDockviewPanelHeaderProps['containerApi']
  readonly windowId?: string
}

export interface WatermarkContext {
  readonly group?: IWatermarkPanelProps['group']
  readonly windowId?: string
  readonly restored: boolean
}

export interface TabPaneRuntimeInfo {
  readonly key: string
  readonly windowId?: string
  readonly api: DockviewApi
  readonly root: HTMLElement
  readonly localStatus?: EditorStatusService
}

/** An open OS editor popout window holding a full Dockview `EditorAreaPane`. */
export interface EditorPopoutRecord {
  readonly id: string
  readonly name: string
  readonly window: Window
  readonly root: HTMLElement
  readonly status: EditorStatusService
  bounds: EditorPopoutBounds
  /** The screen-DIP content size it opened with, until the user resizes it. */
  readonly keptSize: { readonly width: KeptLength; readonly height: KeptLength }
  /** Documents (and optional full split-tree JSON for Hot Exit restore) waiting for `<DockviewReact onReady>`. */
  pendingInit?: { readonly documents: readonly string[]; readonly active?: string; readonly layout?: SerializedDockview }
  /** Suppresses synthetic OS focus on restored non-active popouts so they do not steal activeId at startup. */
  suppressInitialFocus?: boolean
  /** When true, synthetic OS focus on this restored popout hands OS focus back to Main Window. */
  refocusMainOnInitialFocus?: boolean
  title(value: string): void
  dispose(): void
}

/** Minimal controller callbacks needed by popout window renderers without circular type imports. */
export interface EditorPopoutWindowActions {
  activateWindow(windowId: string | undefined, target?: EventTarget | null, options?: { readonly reveal?: boolean }): void
  moveWindowToMain(windowId: string): void
  clearExternalDragGuides(): void
}

/**
 * Workspace adapter plugging a domain's document service and views (SQL Workbench or SSIS Studio) into the shared
 * `WorkbenchEditorArea`, `TabShelves`, `EditorAreaController`, and `EditorPopoutCoordinator` engine.
 */
export interface TabDocumentAdapter {
  readonly workspace: WorkspaceId
  readonly tablistLabel: string
  readonly overflowNoun: string
  readonly editorGroups: EditorGroupService
  readonly store: ExternalStore<TabDocumentSnapshot>
  readonly tabRename?: TabRenameHost
  get(id: string): TabDocumentItem | undefined
  activate(id: string, options?: { readonly reveal?: boolean }): void
  reorder(ids: readonly string[]): void
  close(id: string, source: 'toolbar' | 'keybinding'): void
  setPinned(id: string, pinned: boolean): boolean
  focusDocument(id: string): void
  dropPendingFocus?(): void
  canPopOut(id: string): boolean
  /** Whether a brand-new document may open in a focused popout window (defaults to `canPopOut(id)`). */
  canOpenInPopout?(id: string): boolean
  /** True for main-window elements inside panes that follow the active document (e.g. SSIS Variables, Properties, Column Lineage), so input or menu commands there do not switch to main's shown tab. */
  keepsActiveDocument?(target: Element, event?: Event): boolean
  contextMenuTarget(id: string, popout: boolean): MenuTarget | null
  onStripDoubleClick?(groupId: string): void
  /**
   * Asks about edits that moving `ids` to another window would drop, and resolves to whether to go on; undefined when there
   * are none. With `gone` the window has closed already, so nothing can be refused: the edits are applied without asking.
   */
  confirmMoveToWindow?(ids: readonly string[], gone?: boolean): Promise<boolean> | undefined
  /** Runs before documents move across OS windows (e.g. detaching SQL Monaco view states before unmount). */
  onBeforeMoveToWindow?(ids: readonly string[]): void
  /** Runs when a popout window is closing (e.g. SQL closing a Go To Line dialog anchored in that popout). */
  onPopoutRecordClosing?(record: EditorPopoutRecord, ownedIds: readonly string[] | undefined, ownerOf: (id: string) => string | undefined): void
  /** Runs when a Dockview pane mounts inside Main Window or an OS popout. */
  onPaneMounted?(pane: TabPaneRuntimeInfo): Disposable | void
  /** Runs when a Dockview pane unmounts. */
  onPaneUnmounted?(windowId: string | undefined): void
  /** Runs when a split group is removed from a pane. */
  onGroupRemoved?(windowId: string | undefined, groupId: string): void
  /** Runs after panel/group/window state changes (e.g. SQL syncing caret status bars). */
  onPaneStateChanged?(): void
  /** Runs after restoring a pane's Dockview layout so hosts can prune removed groups. */
  onRestorePrunePane?(windowId: string | undefined, api: DockviewApi): void
  popoutWindowTitle(activeDoc: TabDocumentItem | undefined): string
  popoutRootAttributes?(windowId: string): Readonly<Record<string, string>>
  renderPanel(id: string, ctx: TabPanelContext): ReactNode
  /** Optional custom tab renderer; when omitted, `WorkbenchEditorArea` renders `GenericDocumentTab`. */
  renderTab?(id: string, ctx: TabHeaderContext): ReactNode
  /** Optional metadata slot rendered inside `GenericDocumentTab` below the tab title. */
  renderTabContent?(item: TabDocumentItem, ctx: TabHeaderContext): ReactNode
  /** A hook with the marks a tab outside its strip keeps in the overflow list, beyond those `TabDocumentItem` has. */
  readonly useTabMarks?: (id: string) => TabMarks
  renderGroupActions?(group: DockviewGroupPanel, windowId?: string): ReactNode
  renderWatermark(ctx: WatermarkContext): ReactNode
  renderPaneOverlay?(root: HTMLDivElement | null, windowId?: string): ReactNode
  renderPopoutWindow?(record: EditorPopoutRecord, actions: EditorPopoutWindowActions, pane: ReactNode): ReactNode
  renderPopoutFooter?(record: EditorPopoutRecord): ReactNode
  groupCapWarning?(scope: 'window' | 'total'): string
  popoutErrorWarning?(docName: string): string
}
